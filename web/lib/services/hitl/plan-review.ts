import "server-only";

import type { HitlRequest } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type {
  HandlerArgs,
  HitlDb,
  PlanReviewHandoff,
  PlanReviewParentState,
  ResponseAssignmentClaim,
} from "./types";

import path from "node:path";

import { and, asc, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { NextResponse } from "next/server";

import { claimGraphResumeSlot, scheduleResume } from "./resume-slots";
import {
  claimAssignmentForResponse,
  completeResponseAssignment,
  lockHitlRow,
  log,
  payloadsEqual,
  retryableDeliveryResponse,
} from "./shared";
import { PENDING_HITL_RUN_STATUS, PENDING_HITL_RUN_STATUSES } from "./types";

import { systemCloseActiveAssignmentsForHitlRequest } from "@/lib/assignments/service";
import { atomicWriteJson } from "@/lib/atomic";
import {
  artifactInstances,
  hitlRequests,
  projects,
  runs,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertReviewDecision } from "@/lib/flows/hitl-validate";
import { isPlanReviewDecisionRequestSchema } from "@/lib/flows/graph/plan-review-decisions";
import { runtimeRoot } from "@/lib/runtime-root";
import { requireNoLiveGateChatTurn } from "@/lib/services/gate-chat";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

// A Plan-review parent is the serialization boundary for both child answers and
// direct parent rework. Acquire one transaction-scoped key before row locks so
// a child-assignment claim cannot invert the parent/child lock order under
// concurrent responses.
async function lockPlanReviewParent(
  tx: Db,
  parentHitlRequestId: string,
): Promise<HitlRequest | undefined> {
  const [source] = await tx
    .select({ runId: hitlRequests.runId })
    .from(hitlRequests)
    .where(eq(hitlRequests.id, parentHitlRequestId));

  if (!source) return undefined;
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.id, source.runId))
    .for("update");
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${parentHitlRequestId}))`,
  );

  const parent = await lockHitlRow(tx, parentHitlRequestId);

  if (parent && parent.runId !== source.runId)
    throw new MaisterError("CONFLICT", "plan-review parent binding changed");

  return parent;
}

export function planReviewParentState(
  schema: unknown,
): PlanReviewParentState | null {
  if (!schema || typeof schema !== "object") return null;
  const planReview = (schema as { planReview?: unknown }).planReview;

  if (!planReview || typeof planReview !== "object") return null;
  const value = planReview as Record<string, unknown>;

  if (
    typeof value.sourceArtifactId !== "string" ||
    typeof value.answersVar !== "string" ||
    !Array.isArray(value.decisions) ||
    !Array.isArray(value.assumptions)
  ) {
    return null;
  }

  const decisions = value.decisions
    .map((decision) => {
      if (!decision || typeof decision !== "object") return null;
      const id = (decision as { id?: unknown }).id;

      return typeof id === "string" ? { id } : null;
    })
    .filter((decision): decision is { id: string } => decision !== null);
  const assumptions = value.assumptions
    .map((assumption) => {
      if (!assumption || typeof assumption !== "object") return null;
      const record = assumption as {
        id?: unknown;
        defaultDecision?: { id?: unknown; label?: unknown };
      };

      if (
        typeof record.id !== "string" ||
        typeof record.defaultDecision?.id !== "string" ||
        typeof record.defaultDecision.label !== "string"
      ) {
        return null;
      }

      return {
        id: record.id,
        defaultDecision: {
          id: record.defaultDecision.id,
          label: record.defaultDecision.label,
        },
      };
    })
    .filter(
      (
        assumption,
      ): assumption is {
        id: string;
        defaultDecision: { id: string; label: string };
      } => assumption !== null,
    );

  if (
    decisions.length !== value.decisions.length ||
    assumptions.length !== value.assumptions.length
  ) {
    return null;
  }

  return {
    sourceArtifactId: value.sourceArtifactId,
    answersVar: value.answersVar,
    decisions,
    assumptions,
  };
}

function planReviewCommentsVar(schema: unknown): string | undefined {
  if (!schema || typeof schema !== "object") return undefined;
  const value = (schema as { commentsVar?: unknown }).commentsVar;

  return typeof value === "string" ? value : undefined;
}

function planReviewParentInput({
  decision,
  workspacePolicy,
  comments,
  commentsVar,
  answersVar,
  sourceArtifactId,
  answers,
  assumptions,
}: {
  decision: "approve" | "rework";
  workspacePolicy: string;
  comments: string;
  commentsVar?: string;
  answersVar: string;
  sourceArtifactId: string;
  answers: Array<{ decisionId: string; optionId: string }>;
  assumptions: Array<{
    id: string;
    defaultDecision: { id: string; label: string };
  }>;
}): Record<string, unknown> {
  const answerEnvelope = {
    schemaVersion: 1,
    sourceArtifactId,
    answers,
  };

  return {
    decision,
    workspacePolicy,
    comments,
    ...(commentsVar ? { [commentsVar]: comments } : {}),
    [answersVar]: answerEnvelope,
    ...(decision === "approve"
      ? {
          acceptedAssumptions: assumptions.map((assumption) => ({
            assumptionId: assumption.id,
            defaultDecision: assumption.defaultDecision,
          })),
        }
      : {}),
  };
}

async function planReviewInputPath(
  db: Db,
  projectId: string,
  runId: string,
  stepId: string,
): Promise<string> {
  const projectRows = await db
    .select({ slug: projects.slug })
    .from(projects)
    .where(eq(projects.id, projectId));
  const projectSlug = projectRows[0]?.slug;

  if (!projectSlug) {
    throw new MaisterError("PRECONDITION", "project slug not found");
  }

  return path.join(
    runtimeRoot(),
    ".maister",
    projectSlug,
    "runs",
    runId,
    `input-${stepId}.json`,
  );
}

async function assertCurrentPlanReviewArtifact(
  tx: Db,
  sourceArtifactId: string,
  runId: string,
): Promise<void> {
  const [artifact] = await tx
    .select({
      id: artifactInstances.id,
      runId: artifactInstances.runId,
      validity: artifactInstances.validity,
    })
    .from(artifactInstances)
    .where(eq(artifactInstances.id, sourceArtifactId));

  if (
    !artifact ||
    artifact.runId !== runId ||
    artifact.validity !== "current"
  ) {
    throw new MaisterError(
      "CONFLICT",
      "plan review artifact is no longer current; open the replacement review",
    );
  }
}

function decisionAnswerFromResponse(
  response: unknown,
): { optionId: string } | null {
  if (!response || typeof response !== "object") return null;
  const optionId = (response as { optionId?: unknown }).optionId;

  return typeof optionId === "string" ? { optionId } : null;
}

async function completePlanReviewResponse(args: {
  db: Db;
  runId: string;
  projectId: string;
  parentHitlRequestId: string;
  childHitlRequestId?: string;
  parentAssignmentClaim?: ResponseAssignmentClaim;
  childAssignmentClaim?: ResponseAssignmentClaim;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
}): Promise<void> {
  await args.db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const now = new Date();

    if (args.childHitlRequestId) {
      await tx
        .update(hitlRequests)
        .set({ respondedAt: now })
        .where(
          and(
            eq(hitlRequests.id, args.childHitlRequestId),
            isNull(hitlRequests.respondedAt),
          ),
        );
      await completeResponseAssignment(tx, args.childAssignmentClaim ?? null);
    }

    const stamped = await tx
      .update(hitlRequests)
      .set({ respondedAt: now })
      .where(
        and(
          eq(hitlRequests.id, args.parentHitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    await completeResponseAssignment(tx, args.parentAssignmentClaim ?? null);
    await systemCloseActiveAssignmentsForHitlRequest({
      db: tx,
      hitlRequestId: args.parentHitlRequestId,
      projectId: args.projectId,
      reason: "plan-review rework delivered",
    });
    await args.recordSuccessAudit?.(tx, 202);

    if (stamped.length > 0) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId: args.projectId,
        runId: args.runId,
        data: {
          hitlRequestId: args.parentHitlRequestId,
          kind: "human",
          via: "user",
          planReview: {
            parentHitlRequestId: args.parentHitlRequestId,
            state: "rework-scheduled",
          },
        },
      });
    }
  });
}

async function loadPlanReviewHandoff(
  db: Db,
  parentHitlRequestId: string,
): Promise<PlanReviewHandoff> {
  return db.transaction(async (tx) => {
    const parent = await lockPlanReviewParent(tx, parentHitlRequestId);

    if (
      !parent ||
      parent.kind !== "human" ||
      parent.response === null ||
      parent.response === undefined
    ) {
      return { kind: "not-ready" as const };
    }
    const parentState = planReviewParentState(parent.schema);

    if (!parentState) return { kind: "not-ready" as const };

    const runRows = await tx
      .select({
        currentStepId: runs.currentStepId,
        projectId: runs.projectId,
        status: runs.status,
      })
      .from(runs)
      .where(eq(runs.id, parent.runId))
      .for("update");
    const run = runRows[0];

    if (
      !run ||
      run.projectId === null ||
      run.currentStepId !== parent.stepId ||
      !PENDING_HITL_RUN_STATUS.has(run.status)
    ) {
      return { kind: "not-ready" as const };
    }

    await assertCurrentPlanReviewArtifact(
      tx,
      parentState.sourceArtifactId,
      parent.runId,
    );

    if (parent.respondedAt) {
      return { kind: "already-delivered" as const, runId: parent.runId };
    }

    const children = await tx
      .select({
        id: hitlRequests.id,
        kind: hitlRequests.kind,
        respondedAt: hitlRequests.respondedAt,
        response: hitlRequests.response,
      })
      .from(hitlRequests)
      .where(eq(hitlRequests.parentHitlRequestId, parent.id))
      .orderBy(asc(hitlRequests.id))
      .for("update");
    const childHitlRequestIds = children
      .filter(
        (child: {
          id: string;
          kind: string;
          respondedAt: Date | null;
          response: unknown;
        }) =>
          child.kind === "decision_request" &&
          child.respondedAt === null &&
          decisionAnswerFromResponse(child.response) !== null,
      )
      .map((child: { id: string }) => child.id);

    return {
      kind: "pending-delivery" as const,
      childHitlRequestIds,
      parentDecision: parent.decision === "approve" ? "approve" : "rework",
      parentHitlRequestId: parent.id,
      parentResponse: parent.response,
      parentStepId: parent.stepId,
      projectId: run.projectId,
      runId: parent.runId,
    };
  });
}

async function completeRecoveredPlanReviewHandoff(
  args: Extract<PlanReviewHandoff, { kind: "pending-delivery" }> & {
    db: Db;
  },
): Promise<boolean> {
  return args.db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const now = new Date();

    if (args.childHitlRequestIds.length > 0) {
      await tx
        .update(hitlRequests)
        .set({ respondedAt: now })
        .where(
          and(
            inArray(hitlRequests.id, args.childHitlRequestIds),
            isNull(hitlRequests.respondedAt),
          ),
        );

      for (const hitlRequestId of args.childHitlRequestIds) {
        await systemCloseActiveAssignmentsForHitlRequest({
          db: tx,
          hitlRequestId,
          projectId: args.projectId,
          reason: "plan-review response recovered after restart",
        });
      }
    }

    const stamped = await tx
      .update(hitlRequests)
      .set({ respondedAt: now })
      .where(
        and(
          eq(hitlRequests.id, args.parentHitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    if (stamped.length === 0) return false;

    await systemCloseActiveAssignmentsForHitlRequest({
      db: tx,
      hitlRequestId: args.parentHitlRequestId,
      projectId: args.projectId,
      reason: "plan-review response recovered after restart",
    });
    await emitWebhookEvent({
      db: tx,
      type: "hitl.responded",
      projectId: args.projectId,
      runId: args.runId,
      data: {
        hitlRequestId: args.parentHitlRequestId,
        kind: "human",
        via: "reconciliation",
        planReview: {
          parentHitlRequestId: args.parentHitlRequestId,
          state:
            args.parentDecision === "approve" ? "approved" : "rework-scheduled",
        },
      },
    });

    return true;
  });
}

export async function reconcilePlanReviewDecisionHandoffs(args: {
  db: HitlDb;
  limit?: number;
}): Promise<number> {
  const db = args.db as Db;
  const candidates = await db
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .innerJoin(
      artifactInstances,
      sql`${artifactInstances.id} = ${hitlRequests.schema} -> 'planReview' ->> 'sourceArtifactId'`,
    )
    .where(
      and(
        eq(hitlRequests.kind, "human"),
        isNotNull(hitlRequests.response),
        inArray(runs.status, [...PENDING_HITL_RUN_STATUSES]),
        eq(runs.currentStepId, hitlRequests.stepId),
        sql`${hitlRequests.schema} @> '{"planReview": {}}'::jsonb`,
        eq(artifactInstances.runId, runs.id),
        eq(artifactInstances.validity, "current"),
      ),
    )
    .orderBy(asc(hitlRequests.createdAt), asc(hitlRequests.id))
    .limit(args.limit ?? 50);
  let resumed = 0;

  for (const candidate of candidates) {
    try {
      const handoff = await loadPlanReviewHandoff(db, candidate.id);

      if (handoff.kind === "not-ready") continue;

      if (handoff.kind === "pending-delivery") {
        const inputPath = await planReviewInputPath(
          db,
          handoff.projectId,
          handoff.runId,
          handoff.parentStepId,
        );

        await atomicWriteJson(inputPath, handoff.parentResponse);

        const delivered = await completeRecoveredPlanReviewHandoff({
          ...handoff,
          db,
        });

        if (!delivered) continue;
      }

      const resume = await claimGraphResumeSlot(db, handoff.runId);

      if (resume === "ready") scheduleResume(handoff.runId);
      if (resume !== "noop") resumed += 1;

      log.info(
        {
          runId: handoff.runId,
          parentHitlRequestId: candidate.id,
          resume,
        },
        "[FIX:plan-review-handoff] reconciled durable response",
      );
    } catch (err) {
      log.warn(
        {
          parentHitlRequestId: candidate.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:plan-review-handoff] reconciliation failed; retaining intent for retry",
      );
    }
  }

  return resumed;
}

async function claimPlanReviewDecisionInTx(params: {
  args: HandlerArgs;
  parentHitlRequestId: string;
  childSchema: { sourceArtifactId: string; decisionId: string };
  response: { optionId: string };
  assignmentClaim: ResponseAssignmentClaim;
}) {
  const { args, parentHitlRequestId, childSchema, response, assignmentClaim } =
    params;
  const { db, runRow, runId, hitlRequestId } = args;

  return db.transaction(async (tx) => {
    const parent = await lockPlanReviewParent(tx, parentHitlRequestId);
    const child = await lockHitlRow(tx, hitlRequestId);

    if (
      !child ||
      child.kind !== "decision_request" ||
      child.parentHitlRequestId !== parentHitlRequestId
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "plan decision request disappeared",
      );
    }
    if (!parent || parent.kind !== "human" || parent.runId !== runId) {
      throw new MaisterError("CONFLICT", "plan decision parent is invalid");
    }
    const parentState = planReviewParentState(parent.schema);

    if (
      !parentState ||
      parentState.sourceArtifactId !== child.sourceArtifactId
    ) {
      throw new MaisterError(
        "CONFLICT",
        "plan decision parent provenance changed",
      );
    }
    await assertCurrentPlanReviewArtifact(
      tx,
      parentState.sourceArtifactId,
      runId,
    );

    const runRows = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const lockedRun = runRows[0];

    if (!lockedRun || !PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError("CONFLICT", "run is not awaiting plan decisions");
    }
    if (child.respondedAt) {
      if (payloadsEqual(child.response, response)) {
        if (parent.respondedAt) {
          return {
            kind: "already-delivered" as const,
            parentHitlRequestId: parent.id,
          };
        }
      } else {
        throw new MaisterError("CONFLICT", "plan decision already answered");
      }
    }
    if (parent.respondedAt) {
      throw new MaisterError("CONFLICT", "parent review is already closed");
    }
    if (child.response !== null && child.response !== undefined) {
      if (!payloadsEqual(child.response, response)) {
        throw new MaisterError("CONFLICT", "plan decision answer conflicts");
      }
    } else {
      await tx
        .update(hitlRequests)
        .set({ response })
        .where(
          and(
            eq(hitlRequests.id, child.id),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.response),
          ),
        );
    }

    const siblings = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.parentHitlRequestId, parent.id))
      .orderBy(asc(hitlRequests.id))
      .for("update");
    const answers = new Map<string, string>();

    for (const sibling of siblings) {
      const siblingAnswer =
        sibling.id === child.id
          ? response
          : decisionAnswerFromResponse(sibling.response);

      if (siblingAnswer && sibling.decisionId)
        answers.set(sibling.decisionId, siblingAnswer.optionId);
    }

    const remaining = parentState.decisions.filter(
      (decision) => !answers.has(decision.id),
    );

    if (remaining.length > 0) {
      if (parent.response !== null && parent.response !== undefined) {
        throw new MaisterError("CONFLICT", "parent review is closing");
      }

      const stamped = await tx
        .update(hitlRequests)
        .set({ respondedAt: new Date() })
        .where(
          and(
            eq(hitlRequests.id, hitlRequestId),
            isNull(hitlRequests.respondedAt),
          ),
        )
        .returning({ id: hitlRequests.id });

      if (stamped.length > 0) {
        await completeResponseAssignment(tx, assignmentClaim, { response });
        await args.recordSuccessAudit?.(tx, 200);
        if (runRow.projectId) {
          await emitWebhookEvent({
            db: tx,
            type: "hitl.responded",
            projectId: runRow.projectId,
            runId,
            data: {
              hitlRequestId,
              kind: "decision_request",
              via: "user",
              planReview: {
                parentHitlRequestId: parent.id,
                sourceArtifactId: childSchema.sourceArtifactId,
                decisionId: childSchema.decisionId,
                remainingDecisionCount: remaining.length,
                state: "awaiting-decisions",
              },
            },
          });
        }
      }

      return {
        kind: "awaiting-decisions" as const,
        remainingDecisionCount: remaining.length,
        parentHitlRequestId: parent.id,
      };
    }

    const orderedAnswers = parentState.decisions.map((decision) => ({
      decisionId: decision.id,
      optionId: answers.get(decision.id)!,
    }));
    const parentResponse = planReviewParentInput({
      decision: "rework",
      workspacePolicy: "keep",
      comments: "",
      commentsVar: planReviewCommentsVar(parent.schema),
      answersVar: parentState.answersVar,
      sourceArtifactId: parentState.sourceArtifactId,
      answers: orderedAnswers,
      assumptions: parentState.assumptions,
    });

    if (parent.response !== null && parent.response !== undefined) {
      if (!payloadsEqual(parent.response, parentResponse)) {
        throw new MaisterError("CONFLICT", "parent review is closing");
      }
    } else {
      await requireNoLiveGateChatTurn(tx, parent.id);
      await tx
        .update(hitlRequests)
        .set({
          response: parentResponse,
          decision: "rework",
          workspacePolicy: "keep",
        })
        .where(
          and(
            eq(hitlRequests.id, parent.id),
            isNull(hitlRequests.respondedAt),
            isNull(hitlRequests.response),
          ),
        );
    }

    return {
      kind: "rework-pending" as const,
      parentHitlRequestId: parent.id,
      parentStepId: parent.stepId,
      parentResponse,
    };
  });
}

export async function handlePlanReviewDecisionResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, bodyKeys, runId, hitlRequestId, actor } =
    args;
  const optionId = body.optionId;
  const parentHitlRequestId = hitlRow.parentHitlRequestId;

  if (
    bodyKeys.length !== 1 ||
    bodyKeys[0] !== "optionId" ||
    typeof optionId !== "string" ||
    body.response !== undefined ||
    body.confidence !== undefined ||
    body.raiseTo !== undefined ||
    body.dropWorkspace !== undefined
  ) {
    throw new MaisterError(
      "CONFIG",
      "decision_request requires exactly an optionId response",
    );
  }

  const childSchema = isPlanReviewDecisionRequestSchema(hitlRow.schema)
    ? hitlRow.schema
    : null;

  if (
    !childSchema ||
    !childSchema.options.some(
      (option: { id: string }) => option.id === optionId,
    )
  ) {
    throw new MaisterError(
      "NEEDS_INPUT",
      "optionId is not declared by this plan decision",
    );
  }
  if (typeof parentHitlRequestId !== "string") {
    throw new MaisterError(
      "PRECONDITION",
      "plan decision request has no parent review",
    );
  }
  const projectId = runRow.projectId;

  if (!projectId) {
    throw new MaisterError("PRECONDITION", "project slug not found");
  }

  const assignmentClaim = await claimAssignmentForResponse({
    db,
    hitlRequestId,
    projectId,
    actor,
  });
  const response = { optionId };
  const outcome = await claimPlanReviewDecisionInTx({
    args,
    parentHitlRequestId,
    childSchema,
    response,
    assignmentClaim,
  });

  if (outcome.kind === "already-delivered") {
    const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

    if (resume === "ready") scheduleResume(runId);

    return NextResponse.json(
      {
        ok: true,
        state: resume === "queued" ? "resume-queued" : "rework-scheduled",
        remainingDecisionCount: 0,
      },
      { status: 202 },
    );
  }

  if (outcome.kind === "awaiting-decisions") {
    return NextResponse.json(
      {
        ok: true,
        state: "awaiting-decisions",
        remainingDecisionCount: outcome.remainingDecisionCount,
      },
      { status: 200 },
    );
  }

  const inputPath = await planReviewInputPath(
    db,
    projectId,
    runId,
    outcome.parentStepId,
  );

  try {
    await atomicWriteJson(inputPath, outcome.parentResponse);
  } catch (err) {
    log.warn(
      {
        runId,
        hitlRequestId,
        details: { reason: "delivery_unavailable" },
        err: err instanceof Error ? err.message : String(err),
      },
      "plan-review final answer input write failed — retryable",
    );

    return retryableDeliveryResponse();
  }

  await completePlanReviewResponse({
    db,
    runId,
    projectId,
    parentHitlRequestId: outcome.parentHitlRequestId,
    childHitlRequestId: hitlRequestId,
    childAssignmentClaim: assignmentClaim,
    recordSuccessAudit: args.recordSuccessAudit,
  });
  const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

  if (resume === "ready") scheduleResume(runId);

  return NextResponse.json(
    {
      ok: true,
      state: resume === "queued" ? "resume-queued" : "rework-scheduled",
      remainingDecisionCount: 0,
    },
    { status: 202 },
  );
}

export async function handlePlanReviewParentResponse(
  args: HandlerArgs,
): Promise<NextResponse> {
  const { db, hitlRow, runRow, body, runId, hitlRequestId, actor } = args;
  const parentState = planReviewParentState(hitlRow.schema);

  if (!parentState) {
    throw new MaisterError("CONFIG", "plan-review parent schema is malformed");
  }
  if (body.response === undefined) {
    throw new MaisterError("CONFIG", "plan-review response is required");
  }

  const resolved = assertReviewDecision(body.response, hitlRow.schema);

  if (resolved.decision !== "approve" && resolved.decision !== "rework") {
    throw new MaisterError(
      "NEEDS_INPUT",
      "plan-review requires approve or rework",
    );
  }
  const planDecision: "approve" | "rework" = resolved.decision;

  const submitted = body.response as { comments?: unknown };
  const comments =
    typeof submitted.comments === "string" ? submitted.comments : "";
  const projectId = runRow.projectId;

  if (!projectId) {
    throw new MaisterError("PRECONDITION", "project slug not found");
  }
  const assignmentClaim = await claimAssignmentForResponse({
    db,
    hitlRequestId,
    projectId,
    actor,
  });
  const phaseOne = await db.transaction(async (tx) => {
    const parent = await lockPlanReviewParent(tx, hitlRequestId);

    if (!parent || parent.kind !== "human") {
      throw new MaisterError("PRECONDITION", "plan-review parent disappeared");
    }
    const lockedState = planReviewParentState(parent.schema);

    if (!lockedState) {
      throw new MaisterError("CONFLICT", "plan-review parent contract changed");
    }
    await assertCurrentPlanReviewArtifact(
      tx,
      lockedState.sourceArtifactId,
      runId,
    );

    const runRows = await tx
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const lockedRun = runRows[0];

    if (!lockedRun || !PENDING_HITL_RUN_STATUS.has(lockedRun.status)) {
      throw new MaisterError("CONFLICT", "run is not awaiting plan review");
    }
    const siblings = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.parentHitlRequestId, parent.id))
      .orderBy(asc(hitlRequests.id))
      .for("update");
    const openChildren = siblings.filter(
      (child: { respondedAt: Date | null }) => child.respondedAt === null,
    );

    const answers = new Map<string, string>();

    for (const child of siblings) {
      const answer = decisionAnswerFromResponse(child.response);

      if (answer && child.decisionId)
        answers.set(child.decisionId, answer.optionId);
    }
    const orderedAnswers = lockedState.decisions
      .map((decision) => {
        const optionId = answers.get(decision.id);

        return optionId ? { decisionId: decision.id, optionId } : null;
      })
      .filter(
        (answer): answer is { decisionId: string; optionId: string } =>
          answer !== null,
      );
    const parentResponse = planReviewParentInput({
      decision: planDecision,
      workspacePolicy: resolved.workspacePolicy ?? "keep",
      comments,
      commentsVar: planReviewCommentsVar(parent.schema),
      answersVar: lockedState.answersVar,
      sourceArtifactId: lockedState.sourceArtifactId,
      answers: orderedAnswers,
      assumptions: lockedState.assumptions,
    });

    if (parent.respondedAt) {
      if (
        (parent.decision !== null &&
          parent.decision !== undefined &&
          parent.decision !== planDecision) ||
        (parent.response !== null &&
          parent.response !== undefined &&
          !payloadsEqual(parent.response, parentResponse))
      ) {
        throw new MaisterError(
          "CONFLICT",
          "plan-review parent was already answered with a different decision",
        );
      }

      return { kind: "already-delivered" as const, parent };
    }
    if (planDecision === "approve" && openChildren.length > 0) {
      throw new MaisterError(
        "PRECONDITION",
        "all blocking plan decisions must be answered before approval",
      );
    }

    if (parent.response !== null && parent.response !== undefined) {
      if (!payloadsEqual(parent.response, parentResponse)) {
        throw new MaisterError(
          "CONFLICT",
          "plan-review response is already pending delivery",
        );
      }

      return {
        kind: "pending-delivery" as const,
        parent,
        parentResponse,
        closedChildCount: 0,
      };
    }

    await requireNoLiveGateChatTurn(tx, parent.id);

    if (planDecision === "rework") {
      const now = new Date();

      for (const child of openChildren) {
        await tx
          .update(hitlRequests)
          .set({
            response: {
              kind: "parent_reworked",
              parentHitlRequestId: parent.id,
            },
            respondedAt: now,
          })
          .where(
            and(
              eq(hitlRequests.id, child.id),
              isNull(hitlRequests.respondedAt),
            ),
          );
        await systemCloseActiveAssignmentsForHitlRequest({
          db: tx,
          hitlRequestId: child.id,
          projectId,
          reason: "parent review reworked",
        });
      }
    }

    await tx
      .update(hitlRequests)
      .set({
        response: parentResponse,
        decision: planDecision,
        workspacePolicy: resolved.workspacePolicy ?? "keep",
        reworkTarget: resolved.reworkTarget ?? null,
      })
      .where(
        and(
          eq(hitlRequests.id, parent.id),
          isNull(hitlRequests.respondedAt),
          isNull(hitlRequests.response),
        ),
      );

    return {
      kind: "pending-delivery" as const,
      parent,
      parentResponse,
      closedChildCount: planDecision === "rework" ? openChildren.length : 0,
    };
  });

  if (phaseOne.kind === "already-delivered") {
    const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

    if (resume === "ready") scheduleResume(runId);

    return NextResponse.json(
      { ok: true, runStatus: "NeedsInput" },
      { status: 200 },
    );
  }

  const inputPath = await planReviewInputPath(
    db,
    projectId,
    runId,
    phaseOne.parent.stepId,
  );

  try {
    await atomicWriteJson(inputPath, phaseOne.parentResponse);
  } catch (err) {
    log.warn(
      {
        runId,
        hitlRequestId,
        details: { reason: "delivery_unavailable" },
        err: err instanceof Error ? err.message : String(err),
      },
      "plan-review parent input write failed — retryable",
    );

    return retryableDeliveryResponse();
  }

  await db.transaction(async (tx) => {
    const stamped = await tx
      .update(hitlRequests)
      .set({ respondedAt: new Date() })
      .where(
        and(
          eq(hitlRequests.id, hitlRequestId),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .returning({ id: hitlRequests.id });

    await completeResponseAssignment(tx, assignmentClaim);
    await args.recordSuccessAudit?.(tx, 200);

    if (stamped.length > 0) {
      await emitWebhookEvent({
        db: tx,
        type: "hitl.responded",
        projectId,
        runId,
        data: {
          hitlRequestId,
          kind: "human",
          via: "user",
          planReview: {
            parentHitlRequestId: hitlRequestId,
            remainingDecisionCount: 0,
            state: planDecision === "rework" ? "rework-scheduled" : "approved",
          },
        },
      });
    }
  });

  const resume = await claimGraphResumeSlot(db, runId, args.executionHosts);

  if (resume === "ready") scheduleResume(runId);

  log.info(
    {
      runId,
      hitlRequestId,
      decision: planDecision,
      closedChildCount: phaseOne.closedChildCount,
      resume,
    },
    "plan-review parent response delivered",
  );

  return NextResponse.json(
    { ok: true, runStatus: "NeedsInput" },
    { status: 200 },
  );
}
