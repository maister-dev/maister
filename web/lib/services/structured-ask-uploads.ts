import "server-only";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import type { Db } from "@/lib/execution-host/db";
import type {
  ExecutionAssignment,
  HitlRequest,
  Run,
  ScratchRun,
} from "@/lib/db/schema";

import { createHash, randomUUID } from "node:crypto";

import { and, eq, gt, inArray, isNull, lte, ne, notExists, or, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  parseObjectDigest,
  STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
} from "../../../runtime/object-integrity";

import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import {
  executionHosts,
  executionRuntimeObjects,
  executionAssignments,
  actorIdentities,
  assignments,
  hitlMediaDrafts,
  hitlMediaUploads,
  hitlRequests,
  mediaPublications,
  nodeAttempts,
  runs,
  scratchRuns,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  createExecutionHosts,
  type ExecutionHosts,
} from "@/lib/execution-host/client";
import { isHostGrantedToCompany } from "@/lib/execution-host/company-grants";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { agentPauseEnvelopeSchema } from "@/lib/execution-host/agent-pause-source";
import { latestFlowQuestionAttempt } from "@/lib/execution-host/flow-question-source";
import {
  bindMediaPublicationSeal,
  reserveMediaPublication,
} from "@/lib/execution-host/media-publication-evidence";
import {
  passiveMediaProfile,
  retainedPassiveMediaType,
  validatePassiveMedia,
} from "@/lib/execution-host/media-representation";
import { publishRuntimeObject } from "@/lib/execution-host/runtime-objects";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { assertParkedAssignmentQuestionNode } from "@/lib/specialist-assignments/flow-question";
import { readAuthorizedAssignmentInput } from "@/lib/specialist-assignments/context";
import {
  decodeAssignmentQuestionSubject,
  selectAssignmentQuestionRun,
} from "@/lib/specialist-assignments/question-authority";
import {
  structuredAskDeclaration,
  versionedStructuredAskSchema,
} from "@/lib/structured-ask";

import { assertFlowNodeQuestionOwner } from "./flow-node-answer";
import { lockPersonalMediaGrant, PERSONAL_ANSWER_UPLOAD_SCOPE } from "./human-hitl-authority";

const draftLifetimeMs = 86_400_000;
const principalLimit = 32 * 1024 * 1024;
const projectLimit = 256 * 1024 * 1024;
const liveUploadStates = ["reserved", "uploading", "sealed"] as const;
const ingressLeaseMs = 300_000;
const bodyDeadlineMs = 30_000;
const log = pino({ name: "structured-ask-uploads", level: process.env.LOG_LEVEL ?? "info" });

export const questionUploadDraftInput = z.strictObject({
  intentKey: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]*$/u),
  expectedDraftVersion: z.int().nonnegative().max(2_147_483_646),
  name: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[^\x00-\x1f\x7f/\\]+$/u),
  byteSize: z.int().min(0).max(MAX_OBJECT_RESPONSE_BYTES),
  sha256: z.string().regex(/^[a-f0-9]{64}$/u),
  declaredMediaType: z
    .string()
    .max(128)
    .regex(/^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/u),
});
type DraftInput = z.infer<typeof questionUploadDraftInput>;
type FieldUploadSource = Readonly<{
  assignmentId: string;
  assignmentEpoch: number | null;
  open: boolean;
  releasedReason: string | null;
}>;
export type QuestionUploadOwner = Readonly<{
  runId: string;
  requestId: string;
  fieldId: string;
  userId: string;
  personalTokenId?: string;
  lockConversation?: (tx: Db) => Promise<Readonly<{
    run: Run;
    question: Pick<HitlRequest, "schema" | "response">;
    source: FieldUploadSource;
  }>>;
}>;
type DraftStage = typeof hitlMediaUploads.$inferSelect;

function unavailable(): never {
  throw new MaisterError("PRECONDITION", "The upload draft is unavailable", {
    details: { reason: "upload_unavailable" },
  });
}

function draftConflict(
  reason: "intent_conflict" | "stale_draft" | "answer_already_accepted",
): never {
  throw new MaisterError("CONFLICT", "The upload draft has changed", {
    details: { reason },
  });
}

function expiredUploadDraft(): never {
  throw new MaisterError("PRECONDITION", "Upload draft expired", {
    details: { reason: "stage_expired" },
  });
}

function ownedDraft(owner: QuestionUploadOwner) {
  return and(
    eq(hitlMediaDrafts.requestId, owner.requestId),
    eq(hitlMediaDrafts.fieldId, owner.fieldId),
    eq(hitlMediaDrafts.responderId, owner.userId),
  );
}

function ownedStage(owner: QuestionUploadOwner) {
  return and(
    eq(hitlMediaUploads.runId, owner.runId),
    eq(hitlMediaUploads.requestId, owner.requestId),
    eq(hitlMediaUploads.fieldId, owner.fieldId),
    eq(hitlMediaUploads.responderId, owner.userId),
  );
}

function lockUploadQuestion(tx: Db, owner: QuestionUploadOwner) {
  return tx
    .select()
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.id, owner.requestId),
        eq(hitlRequests.runId, owner.runId),
      ),
    )
    .for("update");
}

function openScratchOwner(
  run: Run,
  question: HitlRequest,
  scratch: ScratchRun,
  userId: string,
) {
  if (
    run.localPackageId ||
    scratch.createdByUserId !== userId ||
    !question.scratchQuestionSource ||
    !question.scratchQuestionReadyAt
  )
    unavailable();
  return {
    assignmentId: question.scratchQuestionSource.assignmentId,
    assignmentEpoch: question.scratchQuestionSource.assignmentEpoch,
    open: run.status === "NeedsInput" && scratch.dialogStatus === "NeedsInput",
    releasedReason: null,
  };
}

async function openFlowOwner(
  tx: Db,
  run: Run,
  question: HitlRequest,
  userId: string,
) {
  const work = await lockQuestionWork(tx, run.id, question.id, userId);
  const [attempt] = await tx
    .select()
    .from(nodeAttempts)
    .where(
      and(
        eq(nodeAttempts.runId, run.id),
        eq(nodeAttempts.nodeId, question.stepId),
        latestFlowQuestionAttempt(),
        question.flowNodeAttemptId
          ? eq(nodeAttempts.id, question.flowNodeAttemptId)
          : undefined,
      ),
    );
  if (!attempt || !run.executionAssignmentId) unavailable();
  const direct = question.flowNodeAttemptId !== null;
  if (direct) {
    if (question.activationState !== "active") unavailable();
    assertFlowNodeQuestionOwner(attempt, question);
  } else if (
    question.kind !== "form" ||
    attempt.nodeType !== "form" ||
    !question.schema ||
    typeof question.schema !== "object" ||
    !("formNodeAttemptId" in question.schema) ||
    question.schema.formNodeAttemptId !== attempt.id
  )
    unavailable();
  const open =
    ((direct && run.status === "Running") ||
      run.status === "NeedsInput" ||
      run.status === "NeedsInputIdle") &&
    attempt.status === "NeedsInput" &&
    ["open", "claimed"].includes(work.status);

  return {
    assignmentId: run.executionAssignmentId,
    assignmentEpoch: null,
    open,
    releasedReason: "checkpointed",
  };
}

async function lockQuestionWork(tx: Db, runId: string, questionId: string, userId: string) {
  const [work] = await tx
    .select({
      status: assignments.status,
      assigneeActorId: assignments.assigneeActorId,
      assigneeUserId: actorIdentities.userId,
    })
    .from(assignments)
    .leftJoin(
      actorIdentities,
      eq(actorIdentities.id, assignments.assigneeActorId),
    )
    .where(
      and(
        eq(assignments.hitlRequestId, questionId),
        eq(assignments.runId, runId),
      ),
    )
    .for("share", { of: assignments });
  if (!work || (work.assigneeActorId && work.assigneeUserId !== userId))
    unavailable();
  return work;
}

async function openTaskOwner(tx: Db, run: Run, question: HitlRequest, userId: string) {
  const proof = agentPauseEnvelopeSchema.safeParse(question.schema);
  if (
    question.kind !== "agent_question" ||
    question.activationState !== "active" ||
    question.taskId === null ||
    question.taskId !== run.taskId ||
    !run.executionAssignmentId
  ) unavailable();
  const operational = run.agentKind === "operational";
  const checkpointedPrimary =
    run.executionRole === "primary" &&
    question.assignedQuestionVersion !== null;
  if (operational || checkpointedPrimary) {
    if (run.status !== "NeedsInputIdle" || !proof.success ||
        proof.data.kind !== "agent_question" || proof.data.agentPrompt.assignmentId !== run.executionAssignmentId)
      unavailable();
  } else {
    const media = question.schema;
    if (run.status !== "Done" || !media || typeof media !== "object" ||
        !("taskQuestionMediaAssignmentId" in media) || media.taskQuestionMediaAssignmentId !== run.executionAssignmentId)
      unavailable();
  }
  const work = await lockQuestionWork(tx, run.id, question.id, userId);
  return {
    assignmentId: run.executionAssignmentId,
    assignmentEpoch: null,
    open: work.status === "open" || work.status === "claimed",
    releasedReason: operational || checkpointedPrimary ? "checkpointed" : "run_terminal",
  };
}

async function openSpecialistOwner(tx: Db, run: Run, question: HitlRequest, userId: string) {
  if (!question.specialistAssignmentId || question.kind !== "agent_question" ||
      question.activationState !== "active" || run.status !== "NeedsInputIdle" ||
      !run.executionAssignmentId || question.taskId !== null)
    unavailable();

  const subject = decodeAssignmentQuestionSubject(question.schema);
  const ownerFilter =
    run.projectId !== null
      ? sql`project_id=${run.projectId}`
      : run.companyId !== null
        ? sql`company_id=${run.companyId} AND project_id IS NULL`
        : null;
  if (!ownerFilter) unavailable();
  const result = await tx.execute(sql`
    SELECT id FROM specialist_assignments
    WHERE id=${subject.assignmentId} AND ${ownerFilter}
      AND input_revision=${subject.inputRevision} AND status='waiting_input'
    FOR SHARE
  `);
  if (!result.rows.length || subject.assignmentId !== question.specialistAssignmentId ||
      subject.inputRevision !== question.specialistInputRevision ||
      await selectAssignmentQuestionRun(tx, subject.assignmentId) !== run.id)
    unavailable();

  const input = await readAuthorizedAssignmentInput(tx, { kind: "user", userId },
    subject.assignmentId, subject.inputRevision);
  if (input.digest !== subject.inputSha256) unavailable();
  if (run.runKind === "flow") {
    await assertParkedAssignmentQuestionNode(tx, question);
  } else {
    const proof = agentPauseEnvelopeSchema.safeParse(question.schema);
    if (run.runKind !== "agent" || run.agentKind !== "operational" || !proof.success ||
        proof.data.kind !== "agent_question" || proof.data.agentPrompt.assignmentId !== run.executionAssignmentId)
      unavailable();
  }
  const work = await lockQuestionWork(tx, run.id, question.id, userId);
  return {
    assignmentId: run.executionAssignmentId,
    assignmentEpoch: null,
    open: work.status === "open" || work.status === "claimed",
    releasedReason: "checkpointed",
  };
}

async function lockUploadAssignment(
  tx: Db,
  run: Run,
  source: {
    assignmentId: string;
    assignmentEpoch: number | null;
    releasedReason: string | null;
  },
): Promise<ExecutionAssignment> {
  const [assignment] = await tx
    .select()
    .from(executionAssignments)
    .where(
      and(
        eq(executionAssignments.runId, run.id),
        eq(executionAssignments.id, source.assignmentId),
        notExists(sql`(SELECT 1 FROM execution_assignments newer
      WHERE newer.run_id = ${run.id} AND newer.epoch > ${executionAssignments.epoch})`),
      ),
    )
    .for("no key update");
  if (
    !assignment ||
    run.executionAssignmentId !== assignment.id ||
    (source.assignmentEpoch !== null &&
      assignment.epoch !== source.assignmentEpoch) ||
    (assignment.state !== "active" &&
      !(
        source.releasedReason !== null &&
        assignment.state === "released" &&
        assignment.releasedReason === source.releasedReason
      ))
  )
    unavailable();
  return assignment;
}

async function lockQuestionUploadOwner(tx: Db, owner: QuestionUploadOwner) {
  if (owner.lockConversation) {
    const entry = await owner.lockConversation(tx);
    if (entry.run.id !== owner.runId) unavailable();
    return { ...entry, projectId: null, companyId: null, field: uploadField(entry.question.schema, owner.fieldId) };
  }
  await lockScratchRunRows(tx, owner.runId);
  if (owner.personalTokenId &&
      await lockPersonalMediaGrant(tx, owner.personalTokenId, PERSONAL_ANSWER_UPLOAD_SCOPE) !== owner.userId)
    unavailable();
  const [run] = await tx.select().from(runs).where(sharedRunById(owner.runId));
  if (
    !run ||
    (run.runKind !== "scratch" && run.runKind !== "flow" && run.runKind !== "agent")
  )
    unavailable();
  if (run.projectId !== null) {
    if (
      !(await lockProjectWriteGrant(
        tx,
        run.projectId,
        owner.userId,
        run.runKind === "scratch"
          ? ["operateScratchRun", "answerHitl"]
          : ["answerHitl"],
      ))
    )
      unavailable();
  } else if (
    run.companyId !== null &&
    (run.runKind === "agent" || run.runKind === "flow")
  ) {
    try {
      await authorizeCompanyUserAction(
        tx,
        owner.userId,
        run.companyId,
        "assignments:answer",
      );
    } catch {
      unavailable();
    }
    if (run.executionAssignmentId) {
      const [assigned] = await tx
        .select({
          hostId: executionHosts.id,
          hostKind: executionHosts.kind,
        })
        .from(executionAssignments)
        .innerJoin(
          executionHosts,
          eq(executionHosts.id, executionAssignments.executionHostId),
        )
        .where(
          and(
            eq(executionAssignments.id, run.executionAssignmentId),
            eq(executionAssignments.runId, run.id),
          ),
        )
        .limit(1);
      if (
        assigned?.hostKind === "outbound" &&
        !(await isHostGrantedToCompany(tx, run.companyId, assigned.hostId))
      )
        unavailable();
    }
  } else {
    unavailable();
  }
  const [question] = await lockUploadQuestion(tx, owner);
  if (!question || question.supersededAt) unavailable();
  const field = uploadField(question.schema, owner.fieldId);
  const [scratch] =
    run.runKind === "scratch"
      ? await tx
          .select()
          .from(scratchRuns)
          .where(eq(scratchRuns.runId, owner.runId))
      : [];
  if (run.runKind === "scratch" && !scratch) unavailable();
  const source = scratch
    ? openScratchOwner(run, question, scratch, owner.userId)
    : question.specialistAssignmentId
      ? await openSpecialistOwner(tx, run, question, owner.userId)
      : run.runKind === "agent"
      ? await openTaskOwner(tx, run, question, owner.userId)
      : await openFlowOwner(tx, run, question, owner.userId);
  await authorizeRunsKnowledgeDisclosure(
    tx,
    owner.personalTokenId ? { kind: "token", tokenId: owner.personalTokenId } : { kind: "user", userId: owner.userId },
    [owner.runId],
  );

  return {
    question,
    run,
    projectId: run.projectId,
    companyId: run.companyId,
    source,
    field,
  };
}

function uploadField(schema: unknown, fieldId: string) {
  const form = versionedStructuredAskSchema.safeParse(structuredAskDeclaration(schema));
  if (!form.success || form.data.version !== 2) unavailable();
  const field = form.data.sections.flatMap(({ questions }) => questions).find(({ id }) => id === fieldId);
  if (field?.type !== "file" && field?.type !== "image") unavailable();
  return field;
}

function assertOpen(
  entry: Awaited<ReturnType<typeof lockQuestionUploadOwner>>,
): void {
  if (entry.question.response !== null)
    draftConflict("answer_already_accepted");
  if (!entry.source.open) unavailable();
}

async function assertStageQuota(
  tx: Db,
  owner: QuestionUploadOwner,
  projectId: string | null,
  companyId: string | null,
  added: number,
  replaced?: string,
) {
  if (projectId)
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"hitl-media-project:" + projectId}, 631570))`);
  else if (companyId)
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${"hitl-media-company:" + companyId}, 631570))`);
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${"hitl-media-user:" + owner.userId}, 631570))`,
  );
  const receiving = gt(hitlMediaUploads.ingressUntil, sql`clock_timestamp()`);
  const scopeFilter =
    projectId !== null
      ? sql`${runs.projectId}=${projectId}`
      : companyId !== null
        ? sql`${runs.companyId}=${companyId}`
        : sql`false`;
  const [totals] = await tx
    .select({
      user: sql<number>`coalesce(sum(${hitlMediaUploads.sizeBytes}) filter (where ${hitlMediaUploads.responderId}=${owner.userId}), 0)`.mapWith(
        Number,
      ),
      project:
        sql<number>`coalesce(sum(${hitlMediaUploads.sizeBytes}) filter (where ${scopeFilter}), 0)`.mapWith(
          Number,
        ),
    })
    .from(hitlMediaUploads)
    .innerJoin(runs, eq(runs.id, hitlMediaUploads.runId))
    .where(
      and(
        or(
          receiving,
          and(
            inArray(hitlMediaUploads.state, liveUploadStates),
            gt(hitlMediaUploads.expiresAt, sql`now()`),
            replaced ? ne(hitlMediaUploads.id, replaced) : undefined,
          ),
        ),
        sql`(${scopeFilter} OR ${hitlMediaUploads.responderId}=${owner.userId})`,
      ),
    );
  if (
    totals.user + added > principalLimit ||
    totals.project + added > projectLimit
  )
    throw new MaisterError("PRECONDITION", "Media draft quota is exhausted", {
      details: { reason: "upload_quota" },
    });
}

function draftReceipt(stage: DraftStage, draftVersion: number) {
  const state =
    stage.expiresAt.getTime() < Date.now() &&
    liveUploadStates.some((active) => active === stage.state)
      ? ("expired" as const)
      : stage.state;

  return {
    uploadId: stage.id,
    draftVersion,
    state,
    ...(state === "sealed" || state === "claimed"
      ? { attachmentId: stage.publicationId }
      : {}),
  };
}

export async function reserveStructuredAskUpload(
  db: Db,
  owner: QuestionUploadOwner,
  declaration: DraftInput,
) {
  return db.transaction(async (tx) => {
    const account = await lockQuestionUploadOwner(tx, owner);
    const [draft] = await tx
      .select()
      .from(hitlMediaDrafts)
      .where(ownedDraft(owner));
    const requestDigest = contentDigest(declaration);
    const [previous] = await tx
      .select()
      .from(hitlMediaUploads)
      .where(
        and(
          ownedStage(owner),
          eq(hitlMediaUploads.intentKey, declaration.intentKey),
        ),
      );
    if (previous) {
      if (previous.requestDigest !== requestDigest)
        draftConflict("intent_conflict");

      return {
        replayed: true,
        receipt: draftReceipt(previous, draft?.version ?? 0),
      };
    }
    assertOpen(account);
    const assignment = await lockUploadAssignment(
      tx,
      account.run,
      account.source,
    );
    const version = draft?.version ?? 0;
    if (version !== declaration.expectedDraftVersion)
      draftConflict("stale_draft");
    await assertStageQuota(
      tx,
      owner,
      account.projectId,
      account.companyId,
      declaration.byteSize,
      draft?.uploadId ?? undefined,
    );
    if (draft?.uploadId)
      await tx
        .update(hitlMediaUploads)
        .set({ state: "superseded" })
        .where(
          and(
            eq(hitlMediaUploads.id, draft.uploadId),
            inArray(hitlMediaUploads.state, liveUploadStates),
          ),
        );

    const { userId, requestId, fieldId, runId } = owner;
    const publication = await reserveMediaPublication(tx, {
      runId,
      producerScope: `responder:${requestId}:${fieldId}:${userId}`,
      intentKey: declaration.intentKey,
      requestDigest,
      source: {
        kind: "responder_upload",
        requestId,
        fieldId,
        responderId: userId,
        name: declaration.name,
        declaredMediaType: declaration.declaredMediaType,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
      },
    });
    const [created] = await tx
      .insert(hitlMediaUploads)
      .values({
        id: randomUUID(),
        runId,
        requestId,
        fieldId,
        responderId: userId,
        publicationId: publication.id,
        intentKey: declaration.intentKey,
        requestDigest,
        sizeBytes: declaration.byteSize,
        sha256: declaration.sha256,
        state: "reserved",
        expiresAt: new Date(Date.now() + draftLifetimeMs),
      })
      .returning();
    await tx
      .insert(hitlMediaDrafts)
      .values({
        requestId,
        fieldId,
        responderId: userId,
        uploadId: created.id,
        version: version + 1,
      })
      .onConflictDoUpdate({
        target: [
          hitlMediaDrafts.requestId,
          hitlMediaDrafts.fieldId,
          hitlMediaDrafts.responderId,
        ],
        set: { uploadId: created.id, version: version + 1 },
      });

    return { replayed: false, receipt: draftReceipt(created, version + 1) };
  });
}

export async function readStructuredAskUpload(
  db: Db,
  owner: QuestionUploadOwner,
  uploadId?: string,
) {
  return db.transaction(async (tx) => {
    await lockQuestionUploadOwner(tx, owner);
    const [draft] = await tx
      .select()
      .from(hitlMediaDrafts)
      .where(ownedDraft(owner));
    const id = uploadId ?? draft?.uploadId;
    if (!id)
      return {
        uploadId: null,
        draftVersion: draft?.version ?? 0,
        state: "empty" as const,
      };
    const [stage] = await tx
      .select()
      .from(hitlMediaUploads)
      .where(and(ownedStage(owner), eq(hitlMediaUploads.id, id)));
    if (!stage) unavailable();
    const settled =
      draft?.uploadId === stage.id
        ? await settleQuestionUpload(tx, owner, stage)
        : stage;

    return draftReceipt(settled, draft?.version ?? 0);
  });
}

/** Cross the seal boundary only from the canonical runtime object event. */
async function settleQuestionUpload(
  tx: Db,
  owner: QuestionUploadOwner,
  stage: DraftStage,
): Promise<DraftStage> {
  if (stage.state !== "uploading" || stage.expiresAt.getTime() <= Date.now())
    return stage;
  const [record] = await tx
    .select({ publication: mediaPublications, object: executionRuntimeObjects })
    .from(mediaPublications)
    .innerJoin(
      executionRuntimeObjects,
      and(
        eq(executionRuntimeObjects.id, mediaPublications.reservedObjectId),
        eq(executionRuntimeObjects.runId, owner.runId),
      ),
    )
    .where(eq(mediaPublications.id, stage.publicationId));
  if (record?.object.state !== "available" || !record.object.sourceEventId)
    return stage;
  const { object, publication } = record;
  if (
    object.kind !== "attachment" ||
    object.logicalName !== STRUCTURED_ASK_UPLOAD_OBJECT_NAME ||
    object.sha256 !== stage.sha256 ||
    object.sizeBytes !== BigInt(stage.sizeBytes) ||
    object.executionAssignmentId !== publication.sourceWitness.assignmentId ||
    object.assignmentEpoch !== publication.sourceWitness.assignmentEpoch
  )
    throw new MaisterError("CONFLICT", "Upload seal conflicts with its draft", {
      details: { reason: "seal_conflict" },
    });
  await bindMediaPublicationSeal(tx, publication, {
    generation: object.generation,
    sha256: stage.sha256,
    sizeBytes: object.sizeBytes,
    verifiedMediaType: object.mimeType,
  });
  const [sealed] = await tx
    .update(hitlMediaUploads)
    .set({ state: "sealed" })
    .where(
      and(
        eq(hitlMediaUploads.id, stage.id),
        eq(hitlMediaUploads.state, "uploading"),
        gt(hitlMediaUploads.expiresAt, sql`clock_timestamp()`),
      ),
    )
    .returning();
  if (!sealed)
    throw new MaisterError(
      "PRECONDITION",
      "Upload draft expired before its seal",
      { details: { reason: "stage_expired" } },
    );

  return sealed;
}

function uploadIntegrityConflict(): never {
  throw new MaisterError(
    "CONFLICT",
    "Upload does not match the reserved bytes",
    { details: { reason: "upload_digest_mismatch" } },
  );
}

async function readReservedUpload(
  request: Request,
  { sha256, sizeBytes }: DraftStage,
): Promise<Buffer> {
  if (
    request.headers.get("content-type") !== "application/octet-stream" ||
    !request.body
  )
    throw new MaisterError(
      "CONFIG",
      "Upload body must be application/octet-stream",
      { details: { reason: "invalid_request" } },
    );
  if (parseObjectDigest(request.headers.get("content-digest")) !== sha256)
    uploadIntegrityConflict();
  const deadline = AbortSignal.timeout(bodyDeadlineMs);
  const signal = streamAbortSignal(request, deadline);
  signal.throwIfAborted();
  const reader = request.body.getReader();
  const abort = () => {
    void reader.cancel(signal.reason).catch(() => {
      log.debug({ reason: "cancel_failed" }, "upload-body-cancel-failed");
    });
  };
  signal.addEventListener("abort", abort, { once: true });
  const chunks: Uint8Array[] = [];
  const digest = createHash("sha256");
  let read = 0;
  let complete = false;
  try {
    for (;;) {
      signal.throwIfAborted();
      const next = await reader.read();
      signal.throwIfAborted();
      if (next.done) {
        complete = true;
        break;
      }
      read += next.value.byteLength;
      if (read > MAX_OBJECT_RESPONSE_BYTES)
        throw new MaisterError(
          "PRECONDITION",
          "Upload exceeds its byte limit",
          { details: { reason: "too_large" } },
        );
      if (read > sizeBytes) uploadIntegrityConflict();
      digest.update(next.value);
      chunks.push(next.value);
    }
  } catch (error) {
    if (error === deadline.reason)
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "The upload body did not arrive before its deadline", {
        cause: error, details: { reason: "upload_timeout" },
      });
    throw error;
  } finally {
    signal.removeEventListener("abort", abort);
    try {
      if (!complete) await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
  if (read !== sizeBytes || digest.digest("hex") !== sha256)
    uploadIntegrityConflict();

  return Buffer.concat(chunks, read);
}

export async function uploadStructuredAskMedia(
  db: Db,
  owner: QuestionUploadOwner,
  uploadId: string,
  request: Request,
  hosts: ExecutionHosts = createExecutionHosts({ db }),
) {
  const admitted = await db.transaction(async (tx) => {
    const account = await lockQuestionUploadOwner(tx, owner);
    assertOpen(account);
    const [draft] = await tx
      .select()
      .from(hitlMediaDrafts)
      .where(ownedDraft(owner));
    const [stage] = await tx
      .select()
      .from(hitlMediaUploads)
      .where(and(ownedStage(owner), eq(hitlMediaUploads.id, uploadId)));
    if (!stage || !draft) unavailable();
    if (draft.uploadId !== stage.id) draftConflict("stale_draft");
    if (stage.state === "expired" || stage.expiresAt.getTime() <= Date.now())
      expiredUploadDraft();
    if (!liveUploadStates.some((state) => state === stage.state))
      draftConflict("stale_draft");
    const [publication] = await tx
      .select()
      .from(mediaPublications)
      .where(eq(mediaPublications.id, stage.publicationId));
    if (!publication) unavailable();
    const assignment = await lockUploadAssignment(
      tx,
      account.run,
      account.source,
    );
    if (
      publication.sourceWitness.assignmentId !== assignment.id ||
      publication.sourceWitness.assignmentEpoch !== assignment.epoch
    )
      unavailable();
    const [lease] = await tx.update(hitlMediaUploads).set({
      state: stage.state === "reserved" ? "uploading" : stage.state,
      ingressUntil: sql`date_trunc('milliseconds', clock_timestamp()) + ${ingressLeaseMs} * interval '1 millisecond'`,
    }).where(and(
      eq(hitlMediaUploads.id, uploadId),
      eq(hitlMediaUploads.state, stage.state),
      gt(hitlMediaUploads.expiresAt, sql`clock_timestamp()`),
      or(isNull(hitlMediaUploads.ingressUntil), lte(hitlMediaUploads.ingressUntil, sql`clock_timestamp()`)),
    )).returning({ until: hitlMediaUploads.ingressUntil });
    if (!lease?.until) {
      const [current] = await tx.select({
        state: hitlMediaUploads.state,
        expired: sql<boolean>`${hitlMediaUploads.expiresAt} <= clock_timestamp()`,
      }).from(hitlMediaUploads).where(eq(hitlMediaUploads.id, uploadId));
      if (!current) unavailable();
      if (current.state === "expired" || current.expired) expiredUploadDraft();
      if (stage.state !== current.state) draftConflict("stale_draft");
      log.debug({ runId: owner.runId, uploadId }, "upload-ingress-busy");
      throw new MaisterError("CONFLICT", "This upload is already in progress", {
        details: { reason: "upload_in_progress" },
      });
    }

    return { assignment, stage, publication, field: account.field, until: lease.until };
  });
  const { assignment, stage, publication, field, until } = admitted;
  let failure: unknown;
  try {
    const bytes = await readReservedUpload(request, stage);
    const mimeType = await verifiedUploadType(publication.sourceWitness, field.type, bytes);
    const current = await readStructuredAskUpload(db, owner);
    if (current.uploadId !== uploadId) draftConflict("stale_draft");
    if (current.state === "expired") expiredUploadDraft();
    if (!liveUploadStates.some((state) => state === current.state))
      draftConflict("stale_draft");
    if (current.state !== "sealed") {
      const client = await hosts.forAssignment(assignment);
      await publishRuntimeObject({
        client,
        objectId: publication.reservedObjectId,
        kind: "attachment",
        logicalName: STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
        mimeType,
        retentionClass: "run",
        bytes,
      });
    }
    let settled = await readStructuredAskUpload(db, owner);
    if (settled.uploadId === uploadId && settled.state === "uploading") {
      await runEventWakeBus.wait(owner.runId, 2_500, request.signal);
      settled = await readStructuredAskUpload(db, owner);
    }
    if (settled.uploadId !== uploadId) draftConflict("stale_draft");
    if (settled.state === "expired") expiredUploadDraft();

    return settled;
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      await db.update(hitlMediaUploads).set({ ingressUntil: null }).where(and(
        eq(hitlMediaUploads.id, uploadId),
        eq(hitlMediaUploads.ingressUntil, until),
      ));
    } catch (error) {
      log.warn({ runId: owner.runId, uploadId, reason: "ingress_release_failed" }, "upload-lease-release-deferred");
      if (!failure) throw error;
    }
  }
}

async function verifiedUploadType(
  witness: Record<string, unknown>,
  fieldType: "file" | "image",
  bytes: Buffer,
): Promise<string> {
  const { name, declaredMediaType } = witness;
  if (typeof name !== "string" || typeof declaredMediaType !== "string")
    unavailable();
  if (fieldType === "file") return retainedPassiveMediaType(name, bytes);

  const profile = passiveMediaProfile(name, bytes);
  if (
    (profile !== "image/png" && profile !== "image/jpeg") ||
    declaredMediaType !== profile
  )
    throw new MaisterError("PRECONDITION", "Image upload is invalid", {
      details: { reason: "invalid_media" },
    });
  await validatePassiveMedia(bytes, profile);
  return profile;
}

export async function abandonStructuredAskUpload(
  db: Db,
  owner: QuestionUploadOwner,
  uploadId: string,
  expectedVersion: number,
) {
  return db.transaction(async (tx) => {
    await lockQuestionUploadOwner(tx, owner);
    const [draft] = await tx
      .select()
      .from(hitlMediaDrafts)
      .where(ownedDraft(owner));
    const [stage] = await tx
      .select()
      .from(hitlMediaUploads)
      .where(and(ownedStage(owner), eq(hitlMediaUploads.id, uploadId)));
    if (!stage || !draft) unavailable();
    if (stage.state === "released") return;
    if (stage.state === "claimed") draftConflict("answer_already_accepted");
    if (draft.version !== expectedVersion || draft.uploadId !== uploadId)
      draftConflict("stale_draft");
    await tx
      .update(hitlMediaDrafts)
      .set({ uploadId: null, version: draft.version + 1 })
      .where(ownedDraft(owner));
    await tx
      .update(hitlMediaUploads)
      .set({ state: "released" })
      .where(eq(hitlMediaUploads.id, uploadId));
  });
}
