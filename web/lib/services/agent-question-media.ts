import "server-only";

import type { AgentTurn } from "@/lib/db/schema";
import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, isNull, sql } from "drizzle-orm";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";

import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  domainEvents,
  executionRuntimeObjects,
  hitlMediaUses,
  hitlRequests,
  mediaPublications,
  runs,
  taskClarifications,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { agentPermissionResumeSchema } from "@/lib/execution-host/agent-permission-handoff";
import {
  deterministicRuntimeObjectId,
  publishRuntimeObject,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { assertSpecialistQuestionMediaInput } from "@/lib/specialist-assignments/question-authority";

type Recipient = Readonly<{
  turn: AgentTurn;
  client: BoundClient;
}>;

function unavailable(): never {
  throw new MaisterError("PRECONDITION", "The clarification's file is unavailable to this recipient", {
    details: { reason: "answer_media_delivery_unavailable" },
  });
}

async function readOperationalQuestion(tx: Db, turn: AgentTurn) {
  const [entry] = await tx.select({ question: hitlRequests, run: runs })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .where(and(
      eq(runs.id, turn.runId),
      eq(runs.agentKind, "operational"),
      eq(hitlRequests.kind, "agent_question"),
      isNull(hitlRequests.supersededAt),
      sql`${hitlRequests.response}->'_agentResume'->>'turnId' = ${turn.id}`,
    )).limit(1);
  return entry;
}

async function readDirectedQuestion(tx: Db, turn: AgentTurn) {
  const [entry] = await tx.select({ question: hitlRequests, run: runs })
    .from(runs)
    .innerJoin(domainEvents, and(
      eq(domainEvents.id, runs.triggerEventId),
      eq(domainEvents.projectId, runs.projectId),
      eq(domainEvents.taskId, runs.taskId),
    ))
    .innerJoin(hitlRequests, and(
      sql`${hitlRequests.id} = ${domainEvents.payload}->>'hitlRequestId'`,
      eq(hitlRequests.runId, domainEvents.runId),
      eq(hitlRequests.taskId, runs.taskId),
    ))
    .innerJoin(taskClarifications, and(
      eq(taskClarifications.sourceHitlRequestId, hitlRequests.id),
      eq(taskClarifications.originRunId, hitlRequests.runId),
      eq(taskClarifications.taskId, runs.taskId),
      eq(taskClarifications.status, "answered"),
    ))
    .where(and(
      eq(runs.id, turn.runId),
      eq(runs.runKind, "agent"),
      eq(runs.triggerSource, "domain_event"),
      isNull(runs.companyId),
      isNull(runs.retryOfRunId),
      eq(hitlRequests.kind, "agent_question"),
      eq(hitlRequests.activationState, "active"),
      isNull(hitlRequests.supersededAt),
      sql`(
        (${domainEvents.kind} = 'task.clarification_answered' AND ${hitlRequests.reTriggerMode} = 'agent'
          AND ${domainEvents.payload}->>'continuesSourceRun' IS DISTINCT FROM 'true'
          AND ${domainEvents.payload}->>'requestingAgentId' = ${runs.agentId}
          AND ${taskClarifications.originAgentId} = ${runs.agentId})
        OR (${domainEvents.kind} = 'task.triage_requeued' AND ${hitlRequests.reTriggerMode} = 'triage'
          AND ${runs.agentId} = 'core:triager' AND ${taskClarifications.originAgentId} = 'core:triager')
      )`,
    )).limit(1);
  return entry;
}

async function answerMedia(tx: Db, { turn, client }: Recipient) {
  const entry = turn.variant === "resume" ? await readOperationalQuestion(tx, turn)
    : turn.variant === "initial" && turn.ordinal === 0 ? await readDirectedQuestion(tx, turn)
    : undefined;
  if (!entry) return [];
  const { question, run } = entry;
  const rows = await tx.select({
    publication: mediaPublications, object: executionRuntimeObjects,
  }).from(hitlMediaUses)
    .leftJoin(mediaPublications, and(
      eq(mediaPublications.id, hitlMediaUses.publicationId),
      eq(mediaPublications.runId, question.runId),
    ))
    .leftJoin(executionRuntimeObjects, and(
      eq(executionRuntimeObjects.id, mediaPublications.objectId),
      eq(executionRuntimeObjects.generation, mediaPublications.generation),
      eq(executionRuntimeObjects.runId, question.runId),
    ))
    .where(and(eq(hitlMediaUses.requestId, question.id), eq(hitlMediaUses.role, "answer")))
    .orderBy(asc(hitlMediaUses.fieldId));
  if (!rows.length) return [];
  const response = question.response;
  const grant = agentPermissionResumeSchema.safeParse(
    response && typeof response === "object" && "_agentResume" in response
      ? response._agentResume
      : undefined,
  );
  const responderId = question.answerAttribution?.ownerUserId;
  const assignment = await lockCurrentSessionAssignment(tx, { runId: run.id, assignmentId: client.assignment.id });
  if (
    !assignment ||
    (turn.variant === "resume" && (
      !grant.success || grant.data.pause?.kind !== "agent_question" ||
      grant.data.assignmentId !== assignment.id
    )) ||
    turn.executionAssignmentId !== assignment.id || turn.assignmentEpoch !== assignment.epoch ||
    !responderId || !question.respondedAt || !run.projectId ||
    !(await lockProjectWriteGrant(tx, run.projectId, responderId, ["answerHitl", "readRepoFiles"]))
  ) unavailable();
  await authorizeRunsKnowledgeDisclosure(tx, { kind: "user", userId: responderId },
    [...new Set([run.id, question.runId])]);
  if (question.specialistAssignmentId)
    await assertSpecialistQuestionMediaInput(tx, question, run.projectId, null);
  return rows.map(({ publication, object }) => {
    if (
      !publication?.verifiedMediaType || publication.state !== "available" ||
      publication.sourceKind !== "responder_upload" ||
      publication.sourceWitness.responderId !== responderId ||
      typeof publication.sourceWitness.name !== "string" ||
      !object?.sha256 || !object.sourceEventId || object.state !== "available" ||
      object.kind !== "attachment" || object.logicalName !== STRUCTURED_ASK_UPLOAD_OBJECT_NAME ||
      object.sha256 !== publication.sha256 || object.sizeBytes !== publication.sizeBytes
    ) unavailable();
    return {
      sourceRunId: question.runId,
      sourceId: object.id,
      sha256: object.sha256,
      name: publication.sourceWitness.name,
      mimeType: publication.verifiedMediaType,
      objectId: deterministicRuntimeObjectId({
        runId: run.id,
        sourceKey: `agent-answer:${question.id}:${turn.id}:${assignment.id}:${publication.id}`,
        sha256: object.sha256,
      }),
    };
  });
}

export async function prepareAgentQuestionMedia(db: Db, recipient: Recipient, signal?: AbortSignal) {
  const resources = await db.transaction((tx) => answerMedia(tx, recipient));
  if (!resources.length) return undefined;
  for (const entry of resources) {
    signal?.throwIfAborted();
    const { object, content } = await readRuntimeObjectContent({
      db, runId: entry.sourceRunId, objectId: entry.sourceId, signal,
    });
    if (object.sha256 !== entry.sha256) unavailable();
    await db.transaction((tx) => assertAgentQuestionMedia(tx, recipient, resources));
    await publishRuntimeObject({
      client: recipient.client, objectId: entry.objectId,
      kind: "attachment", logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
      mimeType: entry.mimeType, retentionClass: "run", bytes: content.bytes,
    });
  }
  return resources;
}

export async function assertAgentQuestionMedia(
  tx: Db,
  recipient: Recipient,
  expected: readonly Readonly<{ objectId: string; sha256: string }>[],
): Promise<void> {
  const current = await answerMedia(tx, recipient);
  if (current.length !== expected.length || current.some(({ objectId, sha256 }, index) =>
    expected[index]?.objectId !== objectId || expected[index]?.sha256 !== sha256)) unavailable();
}
