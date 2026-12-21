import "server-only";

import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";
import type { PromptContentBlock } from "@/lib/execution-host";
import type { FormAnswerBinding } from "@/lib/config.schema";
import type { PackageAnswerDelivery } from "@/lib/structured-ask";

import { createHash } from "node:crypto";

import { and, asc, eq, inArray, isNotNull, isNull, or, sql } from "drizzle-orm";

import { STRUCTURED_ASK_UPLOAD_OBJECT_NAME } from "../../../runtime/object-integrity";

import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionRuntimeObjects,
  hitlMediaUses,
  hitlRequests,
  mediaPublications,
  nodeAttempts,
  runs,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { isHostGrantedToCompany } from "@/lib/execution-host/company-grants";
import { latestFlowQuestionAttempt } from "@/lib/execution-host/flow-question-source";
import {
  deterministicRuntimeObjectId,
  publishRuntimeObject,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { lockCurrentSessionAssignment } from "@/lib/execution-host/session-binding";
import { workspaceWorkloadCommandId } from "@/lib/execution-host/workspace-workloads";
import { resolveManifest } from "@/lib/flows/graph/current-node-kind";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { isSettledRunStatus } from "@/lib/runs/run-status-sets";
import { assertSpecialistQuestionMediaInput } from "@/lib/specialist-assignments/question-authority";
import {
  readStoredStructuredAskResponse,
  structuredAskDeclaration,
  structuredAskResponseSchema,
  versionedStructuredAskSchema,
} from "@/lib/structured-ask";

import { currentFlowNodeAnswer } from "./flow-node-answer";
import { assertDataPlaneMediaAssignment, assertMediaQuestionAssignment } from "./structured-ask-media";

type Recipient = Readonly<{
  client: BoundClient;
  runId: string;
  attemptId: string;
  promptOrdinal: number;
  runner: { adapter: string; model: string };
}>;
type PackageRecipient = Omit<Recipient, "promptOrdinal" | "runner"> & {
  bindings: readonly FormAnswerBinding[];
  runner: Recipient["runner"] | null;
};
type Resource = {
  original: string;
  objectId: string;
  sha256: string;
  mimeType: string;
  name: string;
};

function packageAnswerObjectId(
  runId: string,
  attemptId: string,
  assignmentId: string,
  alias: string,
  publicationId: string,
  sha256: string,
): string {
  return deterministicRuntimeObjectId({
    runId,
    sourceKey: `form-answer:${attemptId}:${assignmentId}:${alias}:${publicationId}`,
    sha256,
  });
}

function unavailable(): never {
  throw new MaisterError(
    "PRECONDITION",
    "Answer media is unavailable to the resumed Flow node",
    {
      details: { reason: "answer_media_delivery_unavailable" },
    },
  );
}

async function currentSpecialistAnswer(tx: Db, { runId, attemptId }: Recipient) {
  const [entry] = await tx.select({ attempt: nodeAttempts, run: runs })
    .from(nodeAttempts).innerJoin(runs, eq(runs.id, nodeAttempts.runId))
    .where(and(eq(runs.id, runId), eq(nodeAttempts.id, attemptId), latestFlowQuestionAttempt()));
  const resume = entry?.attempt.actionResume;
  if (resume?.kind !== "clarification") return null;
  const [question] = await tx.select().from(hitlRequests).where(eq(hitlRequests.id, resume.questionId));
  const form = versionedStructuredAskSchema.safeParse(structuredAskDeclaration(question?.schema));
  if (!form.success || form.data.version !== 2) return null;
  if ((!entry.run.projectId && !entry.run.companyId) || entry.run.status !== "Running" ||
      !question?.respondedAt || question.runId !== runId || question.stepId !== entry.attempt.nodeId ||
      question.activationState !== "active" || question.supersededAt || !resume.answer ||
      resume.assignmentId !== entry.attempt.executionAssignmentId || !question.answerAttribution?.ownerUserId)
    unavailable();
  const responderId = question.answerAttribution.ownerUserId;
  if (entry.run.projectId !== null) {
    if (!(await lockProjectWriteGrant(tx, entry.run.projectId, responderId, ["answerHitl", "readRepoFiles"])))
      unavailable();
  } else if (entry.run.companyId !== null) {
    try {
      await authorizeCompanyUserAction(tx, responderId, entry.run.companyId, "assignments:answer");
    } catch {
      unavailable();
    }
    if (entry.run.executionAssignmentId) {
      const [assigned] = await tx
        .select({ hostId: executionHosts.id, hostKind: executionHosts.kind })
        .from(executionAssignments)
        .innerJoin(executionHosts, eq(executionHosts.id, executionAssignments.executionHostId))
        .where(and(eq(executionAssignments.id, entry.run.executionAssignmentId), eq(executionAssignments.runId, runId)))
        .limit(1);
      if (assigned?.hostKind === "outbound" && !(await isHostGrantedToCompany(tx, entry.run.companyId, assigned.hostId)))
        unavailable();
    }
  }
  await authorizeRunsKnowledgeDisclosure(tx, { kind: "user", userId: responderId }, [runId]);
  const answer = await assertSpecialistQuestionMediaInput(
    tx,
    question,
    entry.run.projectId !== null
      ? { kind: "project", projectId: entry.run.projectId }
      : { kind: "company", companyId: entry.run.companyId! },
    attemptId,
  );
  if (resume.answer.inputRevision !== answer.answeredInputRevision ||
      resume.answer.inputSha256 !== answer.inputSha256 ||
      resume.answer.receiptSha256 !== contentDigest(answer))
    unavailable();
  return { question, attempt: entry.attempt };
}

async function verifiedAnswerMedia(tx: Db, input: Recipient) {
  const { client, runId, attemptId, promptOrdinal } = input;
  const flowAnswer = await currentFlowNodeAnswer(tx, runId, attemptId);
  const answer = flowAnswer ?? await currentSpecialistAnswer(tx, input);
  if (!answer) return [];
  const { question, attempt } = answer;
  if (attempt.actionPromptOrdinal !== promptOrdinal) unavailable();
  const rows = await tx
    .select({ publication: mediaPublications, object: executionRuntimeObjects })
    .from(hitlMediaUses)
    .leftJoin(
      mediaPublications,
      and(
        eq(mediaPublications.id, hitlMediaUses.publicationId),
        eq(mediaPublications.runId, runId),
      ),
    )
    .leftJoin(
      executionRuntimeObjects,
      and(
        eq(executionRuntimeObjects.id, mediaPublications.objectId),
        eq(executionRuntimeObjects.generation, mediaPublications.generation),
        eq(executionRuntimeObjects.runId, runId),
      ),
    )
    .where(
      and(
        eq(hitlMediaUses.requestId, question.id),
        eq(hitlMediaUses.role, "answer"),
      ),
    )
    .orderBy(asc(hitlMediaUses.fieldId));
  if (!rows.length) return [];
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId: client.assignment.id,
  });
  if (
    !assignment ||
    assignment.epoch !== client.assignment.epoch ||
    attempt.executionAssignmentId !== assignment.id
  )
    unavailable();
  await assertMediaQuestionAssignment(tx, assignment.id, input.runner, {
    domain: flowAnswer ? "flow" : "specialist",
  });

  return rows.map(({ publication, object }) => {
    const name = publication?.sourceWitness.name;
    const mimeType = publication?.verifiedMediaType;
    if (
      typeof name !== "string" ||
      !mimeType ||
      !object?.sha256 ||
      !object.sourceEventId ||
      object.sizeBytes === null ||
      publication?.sourceKind !== "responder_upload" ||
      publication.sha256 !== object.sha256 ||
      publication.sizeBytes !== object.sizeBytes ||
      object.state !== "available" ||
      object.kind !== "attachment" ||
      object.executionHostId !== assignment.executionHostId
    )
      unavailable();
    const objectId =
      object.executionAssignmentId === assignment.id &&
      object.assignmentEpoch === assignment.epoch
        ? object.id
        : deterministicRuntimeObjectId({
            runId,
            sourceKey: `flow-answer:${attemptId}:${promptOrdinal}:${assignment.id}:${publication.id}`,
            sha256: object.sha256,
          });

    return {
      original: object.id,
      objectId,
      sha256: object.sha256,
      mimeType,
      name,
    };
  });
}

async function materializeFiles<T extends Resource>(
  db: Db,
  input: Pick<Recipient, "client" | "runId">,
  resolve: (tx: Db) => Promise<T[]>,
  signal?: AbortSignal,
): Promise<T[]> {
  const resources = await db.transaction(resolve);
  for (const { original, objectId, sha256, mimeType } of resources) {
    signal?.throwIfAborted();
    if (original !== objectId) {
      const copy = await readRuntimeObjectContent({
        db,
        runId: input.runId,
        objectId: original,
        signal,
      });
      if (copy.object.sha256 !== sha256) unavailable();
      const current = await db.transaction(resolve);
      if (
        !current.some(
          (resource) =>
            resource.original === original && resource.objectId === objectId,
        )
      )
        unavailable();
      await publishRuntimeObject({
        client: input.client,
        objectId,
        kind: "attachment",
        retentionClass: "run",
        logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
        mimeType,
        bytes: copy.content.bytes,
      });
    }
  }

  return resources;
}

function promptResources(resources: readonly Resource[]): PromptContentBlock[] {
  return resources.map(({ objectId, mimeType, name }) => ({
    type: "runtime_object",
    objectId,
    mimeType,
    name,
  }));
}

/** Materialize an exact answer file on the recipient assignment, without an open SQL transaction. */
export async function prepareFlowQuestionMedia(
  db: Db,
  input: Recipient,
  signal?: AbortSignal,
): Promise<PromptContentBlock[]> {
  return promptResources(
    await materializeFiles(
      db,
      input,
      (tx) => verifiedAnswerMedia(tx, input),
      signal,
    ),
  );
}

export async function assertFlowQuestionMedia(
  tx: Db,
  input: Recipient,
  blocks: readonly PromptContentBlock[],
): Promise<void> {
  const resources = await verifiedAnswerMedia(tx, input);
  if (
    resources.length !== blocks.length ||
    resources.some((item, index) => {
      const block = blocks[index];

      return (
        block.type !== "runtime_object" || block.objectId !== item.objectId
      );
    })
  )
    unavailable();
}

async function verifiedPackageMedia(
  tx: Db,
  input: PackageRecipient,
): Promise<Array<Resource & { alias: string }>> {
  const { runId, attemptId, client, bindings } = input;
  const assignment = await lockCurrentSessionAssignment(tx, {
    runId,
    assignmentId: client.assignment.id,
  });
  const [recipient] = await tx
    .select({ nodeType: nodeAttempts.nodeType, projectId: runs.projectId })
    .from(nodeAttempts)
    .innerJoin(runs, eq(runs.id, nodeAttempts.runId))
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.status, "Running"),
        eq(nodeAttempts.id, attemptId),
        eq(nodeAttempts.status, "Running"),
        eq(nodeAttempts.executionAssignmentId, client.assignment.id),
        latestFlowQuestionAttempt(),
      ),
    );
  if (
    !recipient?.projectId ||
    !assignment ||
    assignment.epoch !== client.assignment.epoch
  )
    unavailable();
  const resources: Array<Resource & { alias: string }> = [];
  for (const binding of bindings) {
    const accepted = await tx
      .select({
        question: hitlRequests,
        vars: nodeAttempts.vars,
      })
      .from(hitlRequests)
      .innerJoin(
        nodeAttempts,
        and(
          eq(nodeAttempts.runId, hitlRequests.runId),
          sql`${nodeAttempts.id} = ${hitlRequests.schema}->>'formNodeAttemptId'`,
        ),
      )
      .where(
        and(
          eq(hitlRequests.runId, runId),
          eq(hitlRequests.kind, "form"),
          eq(nodeAttempts.nodeId, binding.form),
          eq(nodeAttempts.status, "Succeeded"),
          latestFlowQuestionAttempt(),
          isNotNull(hitlRequests.respondedAt),
          isNull(hitlRequests.supersededAt),
        ),
      )
      .limit(2);
    if (accepted.length !== 1) unavailable();
    const { question, vars } = accepted[0];
    const declaration = versionedStructuredAskSchema.safeParse(
      structuredAskDeclaration(question.schema),
    );
    const field =
      declaration.success && declaration.data.version === 2
        ? declaration.data.sections
            .flatMap(({ questions }) => questions)
            .find(({ id }) => id === binding.field)
        : undefined;
    if (field?.type !== "file" && field?.type !== "image") unavailable();
    const response = structuredAskResponseSchema.safeParse(question.response);
    const output = readStoredStructuredAskResponse(vars);
    if (!response.success || !output.success) unavailable();
    const value = response.data.answers[binding.field];
    const emitted = output.data.answers[binding.field];
    if (value === undefined && emitted === undefined && !field.required)
      continue;
    if (
      typeof value !== "object" ||
      value === null ||
      !("attachmentId" in value) ||
      typeof value.attachmentId !== "string" ||
      typeof emitted !== "object" ||
      emitted === null ||
      !("attachmentId" in emitted) ||
      value.attachmentId !== emitted.attachmentId
    )
      unavailable();
    const responderId = question.answerAttribution?.ownerUserId;
    if (
      !responderId ||
      !(await lockProjectWriteGrant(tx, recipient.projectId, responderId, [
        "answerHitl",
      ]))
    )
      unavailable();
    await authorizeRunsKnowledgeDisclosure(
      tx,
      { kind: "user", userId: responderId },
      [runId],
    );
    const [source] = await tx
      .select({
        publication: mediaPublications,
        object: executionRuntimeObjects,
      })
      .from(hitlMediaUses)
      .innerJoin(
        mediaPublications,
        and(
          eq(mediaPublications.id, hitlMediaUses.publicationId),
          eq(mediaPublications.runId, runId),
        ),
      )
      .innerJoin(
        executionRuntimeObjects,
        and(
          eq(executionRuntimeObjects.id, mediaPublications.objectId),
          eq(executionRuntimeObjects.generation, mediaPublications.generation),
          eq(executionRuntimeObjects.runId, runId),
        ),
      )
      .where(
        and(
          eq(hitlMediaUses.requestId, question.id),
          eq(hitlMediaUses.fieldId, binding.field),
          eq(hitlMediaUses.role, "answer"),
          eq(hitlMediaUses.publicationId, value.attachmentId),
        ),
      );
    if (!source) unavailable();
    const { publication, object } = source;
    if (
      publication.state !== "available" ||
      publication.sourceKind !== "responder_upload" ||
      publication.sourceWitness.responderId !== responderId ||
      !publication.verifiedMediaType ||
      !object.sourceEventId ||
      !object.sha256 ||
      object.sha256 !== publication.sha256 ||
      object.sizeBytes !== publication.sizeBytes ||
      object.state !== "available" ||
      object.kind !== "attachment" ||
      object.executionHostId !== assignment.executionHostId
    )
      unavailable();
    resources.push({
      alias: binding.as,
      original: object.id,
      objectId: packageAnswerObjectId(runId, attemptId, assignment.id, binding.as, publication.id, object.sha256),
      sha256: object.sha256,
      mimeType: publication.verifiedMediaType,
      name: binding.as,
    });
  }
  // A host can lose support between opening the form and delivering its
  // answer. This verifier runs before copying and again at command admission.
  if (resources.length) {
    if (recipient.nodeType === "cli" || recipient.nodeType === "check")
      await assertDataPlaneMediaAssignment(tx, assignment.id);
    else
      await assertMediaQuestionAssignment(tx, assignment.id, input.runner, { domain: "flow" });
  }
  return resources;
}

/** Project delivery from a completed native command for every visible submitted file. */
export async function readPackageAnswerDelivery(
  db: Db,
  scope: Readonly<{
    runId: string;
    requestId: string;
    kind: string;
    formId: string;
    storedSchema: unknown;
  }>,
  visibleAnswers: Readonly<Record<string, unknown>>,
): Promise<PackageAnswerDelivery | undefined> {
  const { runId, requestId, kind, formId, storedSchema } = scope;
  if (
    kind !== "form" ||
    !storedSchema ||
    typeof storedSchema !== "object" ||
    !("formNodeAttemptId" in storedSchema)
  )
    return undefined;

  const rows = await db
    .select({
      field: hitlMediaUses.fieldId,
      publicationId: mediaPublications.id,
      sha256: mediaPublications.sha256,
    })
    .from(hitlMediaUses)
    .innerJoin(
      mediaPublications,
      and(
        eq(mediaPublications.id, hitlMediaUses.publicationId),
        eq(mediaPublications.runId, runId),
      ),
    )
    .where(
      and(
        eq(hitlMediaUses.requestId, requestId),
        eq(hitlMediaUses.role, "answer"),
      ),
    );
  const files = new Map(
    rows.flatMap((file) => {
      const answer = visibleAnswers[file.field];
      return typeof answer === "object" &&
        answer !== null &&
        "attachmentId" in answer &&
        answer.attachmentId === file.publicationId &&
        file.sha256
        ? [[file.field, { ...file, sha256: file.sha256 }] as const]
        : [];
    }),
  );
  if (!files.size) return undefined;

  const [run] = await db
    .select({
      flowRevisionId: runs.flowRevisionId,
      flowId: runs.flowId,
      status: runs.status,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  if (!run) return "refused";
  const manifest = await resolveManifest(db, run);
  const recipients = new Map(
    (manifest?.nodes ?? []).flatMap((node) => {
      const bindings = node.input?.form_answers?.filter(
        ({ form, field }) => form === formId && files.has(field),
      );
      return bindings?.length
        ? [[node.id, { type: node.type, bindings }] as const]
        : [];
    }),
  );
  const inProgress = isSettledRunStatus(run.status) ? "refused" : "pending";
  if (!recipients.size) return inProgress;
  const expected = new Set([...recipients].flatMap(([node, recipient]) =>
    recipient.bindings.map(({ field, as }) => JSON.stringify([node, field, as]))));

  const commands = await db
    .select({
      attemptId: nodeAttempts.id,
      nodeId: nodeAttempts.nodeId,
      assignmentId: executionCommands.executionAssignmentId,
      commandId: executionCommands.id,
    })
    .from(nodeAttempts)
    // A later gate or continuation can rebind the node attempt. Derive the
    // resource identity from the command's immutable assignment instead.
    .innerJoin(executionCommands, and(
      eq(executionCommands.runId, nodeAttempts.runId),
      eq(executionCommands.state, "succeeded"),
      or(
        and(
          eq(executionCommands.kind, "session.prompt"),
          eq(executionCommands.ownerKind, "flow_node_attempt"),
          sql`${executionCommands.ownerRef}->>'nodeAttemptId' = ${nodeAttempts.id}`,
        ),
        and(
          eq(executionCommands.kind, "workspace.run"),
          inArray(nodeAttempts.nodeType, ["cli", "check"]),
          sql`${executionCommands.payload} ?| array['answerFiles', 'deliveredResourceDigests']`,
        ),
      ),
    ))
    .where(
      and(
        eq(nodeAttempts.runId, runId),
        inArray(nodeAttempts.nodeId, [...recipients.keys()]),
      ),
    );
  const candidates = commands.flatMap(({ attemptId, nodeId, assignmentId, commandId }) => {
    const recipient = recipients.get(nodeId);
    if (!recipient) return [];
    const workload = recipient.type === "cli" || recipient.type === "check";
    if (workload && commandId !== workspaceWorkloadCommandId({ runId, assignmentId, operationKey: `node:${attemptId}` }))
      return [];
    return recipient.bindings.flatMap(({ as: alias, field }) => {
      const file = files.get(field);
      if (!file) return [];
      const objectId = packageAnswerObjectId(
        runId,
        attemptId,
        assignmentId,
        alias,
        file.publicationId,
        file.sha256,
      );
      return [
        sql`(${JSON.stringify([nodeId, field, alias])}, ${commandId}, ${objectId}, ${createHash("sha256").update(objectId).digest("hex")})`,
      ];
    });
  });
  if (!candidates.length) return inProgress;

  const delivered = await db.execute<{ binding: string }>(sql`
    WITH answer_targets(binding, command_id, object_id, object_digest) AS (VALUES ${sql.join(candidates, sql`, `)})
    SELECT DISTINCT target.binding FROM answer_targets target
    JOIN ${executionCommands} ON ${executionCommands.id} = target.command_id
    WHERE ${executionCommands.runId} = ${runId} AND ${executionCommands.state} = 'succeeded'
      AND (${executionCommands.payload}->'deliveredResourceDigests' @> jsonb_build_array(target.object_digest)
        OR ${executionCommands.payload}->'answerFiles' @> jsonb_build_array(jsonb_build_object('objectId', target.object_id))
        OR (${executionCommands.requestCanonicalJson}::jsonb #> '{payload,contentBlocks}')
          @> jsonb_build_array(jsonb_build_object('type', 'runtime_object', 'objectId', target.object_id)))
  `);
  return delivered.rows.length === expected.size ? "delivered" : inProgress;
}

export async function preparePackageAnswerMedia(
  db: Db,
  input: PackageRecipient,
  signal?: AbortSignal,
) {
  return materializeFiles(
    db,
    input,
    (tx) => verifiedPackageMedia(tx, input),
    signal,
  );
}

export async function assertPackageAnswerMedia(
  tx: Db,
  input: PackageRecipient,
  objectIds: readonly string[],
): Promise<void> {
  const current = await verifiedPackageMedia(tx, input);
  if (
    current.length !== objectIds.length ||
    current.some(({ objectId }, index) => objectId !== objectIds[index])
  )
    unavailable();
}
