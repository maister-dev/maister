import "server-only";

import type { TerminalCause } from "@/lib/domain-events/taxonomy";
import type { HitlRequest, Run } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type { HitlClosedReason } from "@/lib/hitl-closed-answer";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";
import type { RecoveryIdentity } from "../hitl-delivery-recovery";
import type {
  HandlerArgs,
  HitlActor,
  RespondInput,
  ResponseAssignmentClaim,
} from "./types";

import { and, desc, eq, inArray, isNull } from "drizzle-orm";
import { NextResponse } from "next/server";
import pino from "pino";

import {
  lockPersonalHumanAnswer,
  requiresPersonalHumanGrant,
} from "../human-hitl-authority";
import { isSpecialPlanReview } from "../personal-hitl-review";
import {
  settleSourceQuestionContinuations,
  supersedeOpenAssignedQuestions,
} from "./assigned-question-state";

import { assertCompanyRunReadAccess } from "@/lib/agents/company-run-read-access";
import { revokeAgentRunTokensForRun } from "@/lib/agents/tokens";
import { humanWorkOwner } from "@/lib/assignments/company-ownership";
import {
  claimAssignment,
  completeAssignment,
  ensureApiTokenActor,
  ensureCompanyUserActor,
  ensureUserActor,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import { requireProjectAction } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { authorizeCompanyUserAction } from "@/lib/company/authority";
import { assignments, hitlRequests, runs } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { isHostPressuredError } from "@/lib/execution-host/host-pressure";
import { isConsensusResolutionSchema } from "@/lib/flows/hitl-validate";
import { closedAnswerResponse } from "@/lib/hitl-closed-answer";
import { ownsStructuredAskFileDelivery } from "@/lib/hitl-response-contract";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { canonicalizeJson } from "@/lib/run-results/retained-result-digest";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import {
  assertScratchRunVisibleForActor,
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

export const log = pino({
  name: "hitl-service",
  level: process.env.LOG_LEVEL ?? "info",
});

export function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function assertHumanHitlActor(
  actor: HitlActor,
  message: string,
): asserts actor is Extract<HitlActor, { kind: "user" }> {
  if (actor.kind !== "user") {
    throw new MaisterError("UNAUTHORIZED", message);
  }
}

export function assertStructuredAskBodyKeys(
  bodyKeys: readonly string[],
  message: string,
  extraAllowedKeys: readonly string[] = [],
): void {
  if (
    !bodyKeys.includes("response") ||
    bodyKeys.some(
      (key) =>
        key !== "response" &&
        key !== "additionalNote" &&
        !extraAllowedKeys.includes(key),
    )
  ) {
    throw new MaisterError("CONFIG", message);
  }
}

/** Lock the Run before the request. Assignment event inserts still need FK
 * KEY SHARE while the responder waits for a public assignment claim to finish. */
export async function lockHitlRunForAssignmentClose(
  tx: Db,
  runId: string,
): Promise<Run["status"]> {
  const [run] = await tx
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");

  if (!run) throw new MaisterError("PRECONDITION", `Run not found: ${runId}`);
  log.debug(
    { runId, status: run.status },
    "[FIX] locked HITL Run before assignment close",
  );

  return run.status;
}

// Acquire a row-level lock on the HITL request row inside a transaction.
export async function lockHitlRow(
  tx: Db,
  hitlRequestId: string,
): Promise<HitlRequest | undefined> {
  const rows = await tx
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, hitlRequestId))
    .for("update");

  return rows[0];
}

/**
 * R08 / F12: Refuse stale/superseded HITL actions (hook_trip, budget_breach,
 * infra_recovery) so a delayed abort/abandon from an earlier turn can never
 * terminate a newer parked turn on the same Run.
 */
export async function assertHitlOwnsCurrentParkedTurnInTx(
  tx: Db,
  args: Readonly<{
    runId: string;
    runStatus: Run["status"] | string | undefined;
    locked: HitlRequest;
  }>,
): Promise<void> {
  if (
    args.runStatus !== "NeedsInput" &&
    args.runStatus !== "NeedsInputIdle"
  ) {
    throw new MaisterError(
      "CONFLICT",
      `Run is no longer waiting on this HITL checkpoint (${String(args.runStatus ?? "unknown")})`,
      { details: { reason: "stale_checkpoint_question" } },
    );
  }
  await assertLatestHitlInTx(tx, args.runId, args.locked);
}

export async function assertLatestHitlInTx(
  tx: Db,
  runId: string,
  locked: HitlRequest,
): Promise<void> {
  const [latest] = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, runId),
        isNull(hitlRequests.supersededAt),
      ),
    )
    .orderBy(desc(hitlRequests.createdAt), desc(hitlRequests.id))
    .limit(1);

  if (locked.supersededAt || latest?.id !== locked.id) {
    throw new MaisterError(
      "CONFLICT",
      "A newer HITL request owns the current parked turn on this run",
      { details: { reason: "stale_checkpoint_question" } },
    );
  }
}

export function payloadsEqual(a: unknown, b: unknown): boolean {
  try {
    return (
      JSON.stringify(canonicalizeJson(a)) ===
      JSON.stringify(canonicalizeJson(b))
    );
  } catch {
    return false;
  }
}

// ADR-183 D-M6: the host refused the answer at its HARD outbox bound. The
// operator is told the host is behind — not merely that delivery stalled —
// and the answer stays retryable (its refused input is withdrawn on retry).
export function deliveryUnavailableReason(
  err: unknown,
): "delivery_unavailable" | "event_outbox_backpressure" {
  return isHostPressuredError(err)
    ? "event_outbox_backpressure"
    : "delivery_unavailable";
}

export function retryableDeliveryResponse(
  args: {
    code?: string;
    reason?: "delivery_unavailable" | "event_outbox_backpressure";
    includeTerminal?: boolean;
  } = {},
): NextResponse {
  return NextResponse.json(
    {
      code: args.code ?? "EXECUTOR_UNAVAILABLE",
      message:
        "Your answer is saved; delivery is pending. Retry delivery to send it.",
      details: { reason: args.reason ?? "delivery_unavailable" },
      ...(args.includeTerminal ? { terminal: false } : {}),
    },
    { status: 503 },
  );
}

export type TerminalizedHitlRunRow = {
  projectId: string | null;
  taskId: string | null;
  flowId: string | null;
  runKind: string;
  parentRunId: string | null;
};

export async function closeTerminalHitlRunStateInTx(args: {
  tx: Db;
  runId: string;
  runKind: string;
  endedAt: Date;
  flowQuestionCloseReason: string;
}): Promise<void> {
  await args.tx
    .update(hitlRequests)
    .set({
      respondedAt: args.endedAt,
      response: closedAnswerResponse("session_ended", args.endedAt),
    })
    .where(
      and(
        eq(hitlRequests.runId, args.runId),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.flowNodeAttemptId),
        isNull(hitlRequests.assignedQuestionVersion),
      ),
    );
  if (args.runKind === "flow") {
    await closeFlowNodeQuestions(
      args.tx,
      args.runId,
      args.flowQuestionCloseReason,
    );
  }
  if (args.runKind === "agent") {
    await settleSourceQuestionContinuations(args.tx, args.runId);
    await supersedeOpenAssignedQuestions(args.tx, args.runId, args.endedAt);
    await revokeAgentRunTokensForRun(args.runId, args.tx);
  }
}

export async function terminalizeHitlRunFailedInTx(args: {
  tx: Db;
  runId: string;
  flowQuestionCloseReason: string;
  assignmentCloseReason: string;
  webhookData: Record<string, unknown>;
  domainCause: TerminalCause;
  domainReason: string;
  domainPayloadExtra?: Record<string, unknown>;
}): Promise<TerminalizedHitlRunRow | null> {
  const endedAt = new Date();
  const terminal = await args.tx
    .update(runs)
    .set({
      status: "Failed",
      endedAt,
      currentStepId: null,
      resumeRequestedAt: null,
    })
    .where(
      and(
        eq(runs.id, args.runId),
        inArray(runs.status, ["NeedsInput", "NeedsInputIdle"]),
      ),
    )
    .returning({
      projectId: runs.projectId,
      taskId: runs.taskId,
      flowId: runs.flowId,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
    });
  const row = terminal[0] ?? null;

  if (row) {
    await closeTerminalHitlRunStateInTx({
      tx: args.tx,
      runId: args.runId,
      runKind: row.runKind,
      endedAt,
      flowQuestionCloseReason: args.flowQuestionCloseReason,
    });
    await releaseAssignmentForRun(args.tx, args.runId, "failed");
  }

  if (row?.projectId) {
    await emitWebhookEvent({
      db: args.tx,
      type: "run.failed",
      projectId: row.projectId,
      runId: args.runId,
      data: args.webhookData,
    });
    await emitDomainEvent({
      db: args.tx,
      kind: "run.failed",
      projectId: row.projectId,
      runId: args.runId,
      taskId: row.taskId,
      actor: { type: "system", id: null },
      parentRunId: row.parentRunId,
      cause: args.domainCause,
      payload: {
        runId: args.runId,
        taskId: row.taskId,
        flowId: row.flowId,
        runKind: row.runKind,
        ...args.domainPayloadExtra,
        reason: args.domainReason,
      },
    });
  }

  await systemCloseActiveAssignmentsForRun({
    db: args.tx,
    runId: args.runId,
    reason: args.assignmentCloseReason,
  });

  return row;
}

export function assignmentResponsePayload(
  hitlSchema: unknown,
  response: unknown,
): Record<string, unknown> {
  if (
    isConsensusResolutionSchema(hitlSchema) &&
    response &&
    typeof response === "object" &&
    !Array.isArray(response)
  ) {
    const r = response as Record<string, unknown>;

    return {
      response: {
        decision: r.decision,
        resolutionPresent:
          typeof r.resolution === "string" && r.resolution.length > 0,
      },
    };
  }

  return { response: response as Record<string, unknown> };
}

export async function resolveAnswerAttribution(
  tx: Pick<Db, "execute">,
  actor: HitlActor,
  projectId: string | null,
  companyId?: string | null,
): Promise<HumanAnswerAttribution | null> {
  if (actor.kind !== "user") return null;
  if (!actor.personalTokenId)
    return { version: 1, answeredVia: "session", ownerUserId: actor.userId };
  const identity = await lockPersonalHumanAnswer(tx, actor.personalTokenId);

  if (
    identity.ownerUserId !== actor.userId ||
    (projectId
      ? !(await lockProjectWriteGrant(tx, projectId, actor.userId, [
          "answerHitl",
        ]))
      : !companyId)
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Current project and responder authority are required",
    );

  return identity;
}

export function retainCompanyPermissionConsent(
  actor: HitlActor,
  claim: ResponseAssignmentClaim,
): Readonly<{ version: 1; userId: string; actorId: string }> {
  if (actor.kind !== "user" || claim === null)
    throw new MaisterError(
      "UNAUTHORIZED",
      "Company permission requires its retained responding human assignment",
      { details: { reason: "company_permission_consent_missing" } },
    );

  return { version: 1, userId: actor.userId, actorId: claim.actorId };
}

export async function claimAssignmentForResponse(args: {
  db: Db;
  hitlRequestId: string;
  projectId: string | null;
  actor: HitlActor;
}): Promise<ResponseAssignmentClaim> {
  const [assignment] = await args.db
    .select()
    .from(assignments)
    .where(eq(assignments.hitlRequestId, args.hitlRequestId));

  if (!assignment) return null;

  const owner = humanWorkOwner(assignment);
  let actor: Awaited<ReturnType<typeof ensureUserActor>>;

  if (owner.projectId === null) {
    if (args.actor.kind !== "user")
      throw new MaisterError(
        "UNAUTHORIZED",
        "Company human work requires a current human responder",
      );
    actor = await ensureCompanyUserActor({
      db: args.db,
      companyId: owner.companyId,
      userId: args.actor.userId,
      label: args.actor.label,
    });
  } else {
    actor =
      args.actor.kind === "user"
        ? await ensureUserActor({
            db: args.db,
            projectId: owner.projectId,
            userId: args.actor.userId,
            label: args.actor.label,
          })
        : await ensureApiTokenActor({
            db: args.db,
            projectId: owner.projectId,
            tokenId: args.actor.tokenId,
            ownerUserId: args.actor.ownerUserId ?? null,
            label: args.actor.label,
          });
  }

  if (
    assignment.status === "claimed" &&
    assignment.assigneeActorId !== actor.id
  ) {
    throw new MaisterError(
      "CONFLICT",
      `assignment is claimed by another actor: assignmentId=${assignment.id}`,
    );
  }

  if (assignment.status === "open") {
    await claimAssignment({
      db: args.db,
      assignmentId: assignment.id,
      actorId: actor.id,
    });
  } else if (
    assignment.status !== "claimed" &&
    assignment.status !== "completed"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `assignment is not respondable: assignmentId=${assignment.id} status=${assignment.status}`,
    );
  }

  return { assignmentId: assignment.id, actorId: actor.id };
}

export async function completeResponseAssignment(
  db: Db,
  claim: ResponseAssignmentClaim,
  payload: Record<string, unknown> = {},
): Promise<void> {
  if (claim === null) return;

  await completeAssignment({
    db,
    assignmentId: claim.assignmentId,
    actorId: claim.actorId,
    eventKind: "responded",
    payload,
  });
}

export async function recordSuccessAuditInTransaction(
  args: HandlerArgs,
  statusCode: number,
): Promise<void> {
  if (!args.recordSuccessAudit) return;

  await args.db.transaction(async (tx) => {
    await args.recordSuccessAudit?.(tx, statusCode);
  });
}

// Closed before anyone answered it (its session ended, or a resume retired
// it): nothing was delivered, and nothing can be now.
export function closedUnansweredRefusal(): MaisterError {
  return new MaisterError("CONFLICT", "hitl request is no longer pending", {
    details: { reason: "not_awaiting_input" },
  });
}

// The refusal an answer earns when its request closed without the answer
// reaching the agent — the same bodies the live 409/410 arms answer.
export function closedAnswerRefusal(reason: HitlClosedReason): NextResponse {
  if (reason === "permission_not_pending")
    return NextResponse.json(
      {
        code: "HITL_TIMEOUT",
        message: "This request is no longer pending; the run has moved on.",
        details: { reason: "permission_not_pending" },
      },
      { status: 410 },
    );
  if (reason === "delivery_rejected")
    return NextResponse.json(
      {
        code: "HITL_TIMEOUT",
        message:
          "The checkpointed permission could not accept your answer. Relaunch the run.",
        details: { reason: "permission_delivery_rejected" },
        terminal: true,
      },
      { status: 410 },
    );
  if (reason === "session_ended")
    return NextResponse.json(
      {
        code: "CONFLICT",
        message:
          "The agent session ended before your answer arrived, so it was not delivered.",
        details: { reason: "session_ended" },
      },
      { status: 409 },
    );

  return NextResponse.json(
    {
      code: "CONFLICT",
      message: "This request is no longer pending; the run has moved on.",
      details: { reason: "not_awaiting_input" },
    },
    { status: 409 },
  );
}

/** Company human consent never inherits project or administrator authority. */
export async function authorizeCompanyHitlResponder(
  db: Db,
  userId: string,
  runId: string,
  companyId: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    await authorizeCompanyUserAction(
      tx,
      userId,
      companyId,
      "assignments:answer",
    );
    await assertCompanyRunReadAccess(tx, userId, runId);
  });
}

export async function authorizeRespondToHitlRunAccess(
  db: Db,
  runRow: Run,
  runId: string,
  actor: HitlActor,
): Promise<void> {
  if (runRow.runKind === "scratch") {
    if (actor.kind === "user") {
      if (runRow.projectId) {
        if (actor.preauthorizedProjectId === runRow.projectId) {
          await assertScratchRunVisibleForActor(db, runId, actor.userId);
        } else {
          await authorizeProjectScratchRun(
            db,
            runId,
            actor.userId,
            "answerHitl",
            { authMode: "session" },
          );
        }
      } else if (
        !runRow.localPackageId &&
        !runRow.companyId &&
        runRow.createdByUserId !== actor.userId
      ) {
        throw unavailableScratchRun();
      }
    } else if (!runRow.localPackageId) {
      await assertScratchRunVisibleForActor(
        db,
        runId,
        actor.ownerUserId ?? null,
      );
    }
  }

  // AUTHZ before loading or validating HITL request details so unauthorized
  // callers never learn whether a request belongs to the run or its schema kind.
  if (actor.kind === "user") {
    if (typeof runRow.companyId === "string") {
      await authorizeCompanyHitlResponder(
        db,
        actor.userId,
        runId,
        runRow.companyId,
      );
    } else if (
      runRow.projectId &&
      actor.preauthorizedProjectId !== runRow.projectId &&
      runRow.runKind !== "scratch"
    ) {
      await requireProjectAction(runRow.projectId, "answerHitl");
    }
  } else if (actor.projectId !== runRow.projectId) {
    throw new MaisterError("UNAUTHORIZED", "actor project mismatch");
  }

  if (typeof runRow.companyId !== "string" && runRow.projectId) {
    const recipient =
      actor.kind === "user"
        ? actor.personalTokenId
          ? ({ kind: "token", tokenId: actor.personalTokenId } as const)
          : ({ kind: "user", userId: actor.userId } as const)
        : ({ kind: "token", tokenId: actor.tokenId } as const);

    await assertRunKnowledgeDisclosure(db, recipient, runId);
  }
}

export function authorizeRespondToHitlRequest(args: {
  hitlRow: HitlRequest;
  actor: HitlActor;
  bodyKeys: readonly string[];
  body: RespondInput["body"];
  recovery?: RecoveryIdentity;
}): { retryStoredStructuredAnswer: boolean } {
  const { hitlRow, actor, bodyKeys, body, recovery } = args;

  // Request-kind authority gates before body shape validation.
  if (
    actor.kind === "user" &&
    actor.personalTokenId &&
    isSpecialPlanReview(hitlRow.schema)
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Plan review requires a browser session",
    );

  if (actor.kind !== "user") {
    if (
      requiresPersonalHumanGrant(hitlRow.kind, hitlRow.schema) ||
      hitlRow.kind === "decision_request" ||
      hitlRow.kind === "infra_recovery" ||
      hitlRow.kind === "budget_breach" ||
      hitlRow.kind === "hook_trip" ||
      hitlRow.kind === "node_interrupt"
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        `a ${hitlRow.kind}-kind HITL request requires a human actor`,
      );
    }
  }

  const structured = structuredAskDeclaration(hitlRow.schema) !== undefined;
  const retryStoredStructuredAnswer = body.retryDelivery === true;

  if (
    retryStoredStructuredAnswer &&
    (!structured ||
      bodyKeys.length !== 1 ||
      bodyKeys[0] !== "retryDelivery" ||
      !ownsStructuredAskFileDelivery({
        kind: hitlRow.kind,
        flowNodeAttemptId: hitlRow.flowNodeAttemptId,
        scratchQuestionSource: hitlRow.scratchQuestionSource,
      }) ||
      actor.kind !== "user" ||
      (actor.personalTokenId && !recovery))
  )
    throw new MaisterError(
      "CONFIG",
      "This request does not accept a stored delivery retry",
    );

  if (structured && !retryStoredStructuredAnswer) {
    const extraKeys =
      hitlRow.kind === "agent_question" &&
      hitlRow.assignedQuestionVersion !== null
        ? ["chosenDisposition"]
        : [];
    assertStructuredAskBodyKeys(
      bodyKeys,
      "A Structured Ask accepts response and an optional additional note",
      extraKeys,
    );
  }

  return { retryStoredStructuredAnswer };
}

export async function handleScratchQuestionResponse(params: {
  db: Db;
  runId: string;
  hitlRequestId: string;
  actor: HitlActor;
  bodyKeys: readonly string[];
  body: { response?: unknown; additionalNote?: unknown };
  executionHosts: ExecutionHosts;
  recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
}): Promise<NextResponse> {
  const {
    db,
    runId,
    hitlRequestId,
    actor,
    bodyKeys,
    body,
    executionHosts,
    recordSuccessAudit,
  } = params;

  assertHumanHitlActor(
    actor,
    "Scratch questions require a current Human responder",
  );
  assertStructuredAskBodyKeys(
    bodyKeys,
    "Submit response with an optional additional note",
  );
  const { answerScratchQuestion } =
    await import("@/lib/scratch-runs/structured-question");
  const result = await answerScratchQuestion(db, {
    runId,
    questionId: hitlRequestId,
    userId: actor.userId,
    personalTokenId: actor.personalTokenId,
    response: body.response,
    additionalNote: body.additionalNote,
    audit: recordSuccessAudit,
  });

  runEventWakeBus.wake(runId);
  if (result.status === 202) {
    const { wakeQueuedScratchDispatch } =
      await import("@/lib/scratch-runs/service");

    wakeQueuedScratchDispatch(db, runId, executionHosts);
  }

  return NextResponse.json(
    { ok: true, state: result.state, runStatus: result.runStatus },
    { status: result.status },
  );
}
