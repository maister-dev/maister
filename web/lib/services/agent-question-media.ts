import "server-only";

import type { AgentTurn } from "@/lib/db/schema";
import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";
import { and, asc, eq, isNotNull, isNull, or, sql } from "drizzle-orm";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";

import { assignedAgentQuestionAnswerBlock } from "@/lib/agents/launch-contract";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { isAssignedQuestionResumable } from "@/lib/services/hitl/assigned-question-state";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";
import {
  agentTurns,
  domainEvents,
  executionCommands,
  executionHosts,
  executionRuntimeObjects,
  hitlMediaUses,
  hitlRequests,
  mediaPublications,
  runs,
  taskClarifications,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { agentPermissionResumeSchema } from "@/lib/execution-host/agent-permission-handoff";
import { isHostGrantedToCompany } from "@/lib/execution-host/company-grants";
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

async function readCheckpointedQuestion(tx: Db, turn: AgentTurn) {
  const [entry] = await tx.select({ question: hitlRequests, run: runs })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .where(and(
      eq(runs.id, turn.runId),
      or(
        eq(runs.agentKind, "operational"),
        and(
          eq(runs.executionRole, "primary"),
          isNotNull(hitlRequests.assignedQuestionVersion),
        ),
      ),
      eq(hitlRequests.kind, "agent_question"),
      isNull(hitlRequests.supersededAt),
      sql`${hitlRequests.response}->'_agentResume'->>'turnId' = ${turn.id}`,
    )).limit(1);
  if (entry && !isAssignedQuestionResumable(entry.question)) return undefined;
  return entry;
}

async function readApprovedSuccessorQuestion(tx: Db, turn: AgentTurn) {
  const [run] = await tx
    .select()
    .from(runs)
    .where(and(eq(runs.id, turn.runId), eq(runs.runKind, "agent"), eq(runs.executionRole, "primary")))
    .limit(1);
  const handoff = run?.executionWitness?.predecessorHandoff;
  if (
    !run ||
    handoff?.kind !== "question_new_attempt" ||
    !handoff.hitlRequestId ||
    !handoff.acceptedAnswerId ||
    !run.taskId
  ) {
    return undefined;
  }
  const [question] = await tx
    .select()
    .from(hitlRequests)
    .where(and(
      eq(hitlRequests.id, handoff.hitlRequestId),
      eq(hitlRequests.runId, handoff.predecessorRunId),
      eq(hitlRequests.taskId, run.taskId),
      eq(hitlRequests.kind, "agent_question"),
      isNotNull(hitlRequests.assignedQuestionVersion),
      eq(hitlRequests.activationState, "active"),
      eq(hitlRequests.chosenDisposition, "new_attempt"),
      eq(hitlRequests.acceptedId, handoff.acceptedAnswerId),
      isNotNull(hitlRequests.respondedAt),
      isNull(hitlRequests.supersededAt),
    ))
    .limit(1);
  if (!question || (question.successorRunId !== null && question.successorRunId !== run.id)) {
    return undefined;
  }
  return { question, run };
}

/**
 * Load and reauthorize the predecessor question & confirmed human answer for
 * an approved `question_new_attempt` successor Run before prompt assembly.
 */
export async function loadApprovedSuccessorQuestionPromptBlock(
  db: Db,
  run: Pick<typeof runs.$inferSelect, "id" | "projectId" | "taskId" | "executionWitness">,
): Promise<string | null> {
  const handoff = run.executionWitness?.predecessorHandoff;

  if (
    handoff?.kind !== "question_new_attempt" ||
    !handoff.hitlRequestId ||
    !handoff.acceptedAnswerId ||
    !run.projectId ||
    !run.taskId
  ) {
    return null;
  }

  return db.transaction(async (tx) => {
    const [question] = await tx
      .select()
      .from(hitlRequests)
      .where(and(
        eq(hitlRequests.id, handoff.hitlRequestId!),
        eq(hitlRequests.runId, handoff.predecessorRunId),
        eq(hitlRequests.taskId, run.taskId!),
        eq(hitlRequests.kind, "agent_question"),
        isNotNull(hitlRequests.assignedQuestionVersion),
        eq(hitlRequests.chosenDisposition, "new_attempt"),
        eq(hitlRequests.acceptedId, handoff.acceptedAnswerId!),
        isNotNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ))
      .limit(1);
    if (!question || (question.successorRunId !== null && question.successorRunId !== run.id)) {
      throw new MaisterError("PRECONDITION", "Approved successor question answer is no longer valid", {
        details: { reason: "successor_answer_source_invalid" },
      });
    }
    const responderId = question.answerAttribution?.ownerUserId;
    if (!responderId || !(await lockProjectWriteGrant(tx, run.projectId!, responderId, ["answerHitl"]))) {
      throw new MaisterError("UNAUTHORIZED", "Original responder no longer holds project clarification authority", {
        details: { reason: "successor_answer_unauthorized" },
      });
    }
    await authorizeRunsKnowledgeDisclosure(tx, { kind: "user", userId: responderId }, [
      ...new Set([run.id, question.runId]),
    ]);
    return assignedAgentQuestionAnswerBlock(question);
  });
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

function answerObjectId(runId: string, questionId: string, turnId: string, assignmentId: string, publicationId: string, sha256: string) {
  return deterministicRuntimeObjectId({
    runId, sourceKey: `agent-answer:${questionId}:${turnId}:${assignmentId}:${publicationId}`, sha256,
  });
}

/** Materialization alone is insufficient. Require every file on the same accepted consumer command. */
export async function agentAnswerFileDelivery(db: Db, questionId: string, runId: string) {
  const files = await db.select({ id: mediaPublications.id, sha: mediaPublications.sha256 }).from(hitlMediaUses)
    .innerJoin(mediaPublications, eq(mediaPublications.id, hitlMediaUses.publicationId))
    .where(and(eq(hitlMediaUses.requestId, questionId), eq(hitlMediaUses.role, "answer")));
  if (!files.length) return "unknown";
  const commands = await db.select({
    id: executionCommands.id, turn: agentTurns.id, assignment: executionCommands.executionAssignmentId,
  }).from(agentTurns).innerJoin(executionCommands, and(
    eq(executionCommands.id, agentTurns.commandId), eq(executionCommands.runId, agentTurns.runId),
    eq(executionCommands.executionAssignmentId, agentTurns.executionAssignmentId),
    eq(executionCommands.kind, "session.prompt"), eq(executionCommands.state, "succeeded"),
  )).innerJoin(hitlRequests, eq(hitlRequests.id, questionId))
    .where(and(eq(agentTurns.runId, runId), sql`(
      (${hitlRequests.runId} = ${agentTurns.runId} AND ${agentTurns.variant} = 'resume'
        AND ${hitlRequests.response}->'_agentResume'->>'turnId' = ${agentTurns.id})
      OR (${hitlRequests.runId} <> ${agentTurns.runId} AND ${agentTurns.variant} = 'initial'
        AND ${agentTurns.ordinal} = 0)
    )`)).limit(1);
  for (const command of commands) {
    const proofs = files.map(({ id, sha }) => {
      if (!sha) return sql`false`;
      const objectId = answerObjectId(runId, questionId, command.turn, command.assignment, id, sha);
      const digest = createHash("sha256").update(objectId).digest("hex");
      return sql`(${executionCommands.payload}->'deliveredResourceDigests' @> jsonb_build_array(${digest}::text)
        OR (${executionCommands.requestCanonicalJson}::jsonb #> '{payload,contentBlocks}')
          @> jsonb_build_array(jsonb_build_object('type','runtime_object','objectId',${objectId}::text)))`;
    });
    const [proof] = await db.select({ id: executionCommands.id }).from(executionCommands)
      .where(and(eq(executionCommands.id, command.id), ...proofs));
    if (proof) return "delivered";
  }
  const [run] = await db.select({ status: runs.status }).from(runs).where(eq(runs.id, runId));
  return !run || isSettledRunStatus(run.status) ? "refused" : "pending";
}

async function answerMedia(tx: Db, { turn, client }: Recipient) {
  const entry = turn.variant === "resume" ? await readCheckpointedQuestion(tx, turn)
    : turn.variant === "initial" && turn.ordinal === 0
      ? (await readApprovedSuccessorQuestion(tx, turn)) ?? (await readDirectedQuestion(tx, turn))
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
    !responderId || !question.respondedAt || (!run.projectId && !run.companyId)
  ) unavailable();
  if (run.projectId !== null) {
    if (
      !(await lockProjectWriteGrant(tx, run.projectId, responderId, [
        "answerHitl",
        "readRepoFiles",
      ]))
    )
      unavailable();
  } else if (run.companyId !== null) {
    try {
      await authorizeCompanyUserAction(
        tx,
        responderId,
        run.companyId,
        "assignments:answer",
      );
    } catch {
      unavailable();
    }
    const [assignedHost] = await tx
      .select({ id: executionHosts.id, kind: executionHosts.kind })
      .from(executionHosts)
      .where(eq(executionHosts.id, assignment.executionHostId))
      .limit(1);
    if (
      assignedHost?.kind === "outbound" &&
      !(await isHostGrantedToCompany(tx, run.companyId, assignedHost.id))
    )
      unavailable();
  }
  await authorizeRunsKnowledgeDisclosure(tx, { kind: "user", userId: responderId },
    [...new Set([run.id, question.runId])]);
  if (question.specialistAssignmentId)
    await assertSpecialistQuestionMediaInput(
      tx,
      question,
      run.projectId !== null
        ? { kind: "project", projectId: run.projectId }
        : { kind: "company", companyId: run.companyId! },
      null,
    );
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
      objectId: answerObjectId(run.id, question.id, turn.id, assignment.id, publication.id, object.sha256),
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
