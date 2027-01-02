import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { RecoveryIdentity } from "./hitl-delivery-recovery";
import type {
  HandlerArgs,
  HitlActor,
  HitlDb,
  RespondInput,
} from "./hitl/types";

import { and, eq } from "drizzle-orm";
import { NextResponse } from "next/server";

import {
  dispatchFlowOrSpecialistAgentQuestion,
  handleAgentQuestionResponse,
} from "./hitl/agent-question";
import { handleBudgetBreachResponse } from "./hitl/budget-breach";
import { handleFormHumanResponse } from "./hitl/form-human";
import { handleNodeInterruptResponse } from "./hitl/node-interrupt";
import { handlePermissionResponse } from "./hitl/permission";
import {
  handlePlanReviewDecisionResponse,
  handlePlanReviewParentResponse,
  planReviewParentState,
} from "./hitl/plan-review";
import {
  handleHookTripResponse,
  handleInfraRecoveryResponse,
} from "./hitl/recovery-and-hooks";
import {
  authorizeRespondToHitlRequest,
  authorizeRespondToHitlRunAccess,
  handleScratchQuestionResponse,
  log,
} from "./hitl/shared";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { hitlRequests, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { STRUCTURED_ASK_RESPONSE_MAX_BYTES } from "@/lib/hitl-response-contract";
import { structuredAskDeclaration } from "@/lib/structured-ask";
import {
  createExecutionHosts,
  type ExecutionHosts,
} from "@/lib/execution-host";
import { unavailableScratchRun } from "@/lib/scratch-runs/visibility";

export type {
  AgentResumeClaim,
  HitlActor,
  HostPausedInterruptSummary,
  NodeInterruptResumeClaim,
  RespondInput,
} from "./hitl/types";
export { PENDING_HITL_RUN_STATUS } from "./hitl/types";
export { claimAgentResumeSlot } from "./hitl/resume-slots";
export { reconcilePlanReviewDecisionHandoffs } from "./hitl/plan-review";
export {
  HOST_PRESSURE_RESUME_BATCH,
  applyNodeInterruptResume,
  claimNodeInterruptResume,
  resumeHostPausedInterrupts,
} from "./hitl/node-interrupt";

export async function respondToHitl(
  input: RespondInput,
  actor: HitlActor,
  deps: {
    db: HitlDb;
    recordSuccessAudit?: (db: Db, statusCode: number) => Promise<void>;
    onAcceptanceAuditCommitted?: () => void;
    executionHosts?: ExecutionHosts;
    wakeFlowQueue?: () => void;
    restartPrincipal?: InteractiveTaskLaunchPrincipal;
    recovery?: RecoveryIdentity;
  },
): Promise<NextResponse> {
  const db = deps.db as Db;
  const { recordSuccessAudit } = deps;
  const executionHosts = deps.executionHosts ?? createExecutionHosts({ db });
  const { runId, hitlRequestId, body } = input;
  const bodyKeys = input.bodyKeys ?? Object.keys(body);
  const startedAt = Date.now();

  const runRows = await db.select().from(runs).where(sharedRunById(runId));
  const runRow = runRows[0];

  if (!runRow) throw unavailableScratchRun();
  await authorizeRespondToHitlRunAccess(db, runRow, runId, actor);
  log.info({ runId, hitlRequestId, actorKind: actor.kind }, "respondToHitl");

  const hitlRows = await db
    .select()
    .from(hitlRequests)
    .where(and(eq(hitlRequests.runId, runId), eq(hitlRequests.id, hitlRequestId)));
  const hitlRow = hitlRows[0];

  if (!hitlRow || hitlRow.runId !== runId) {
    throw new MaisterError(
      "PRECONDITION",
      `hitl request not found: ${hitlRequestId}`,
    );
  }
  if (input.bodyBytes !== undefined && input.bodyBytes > STRUCTURED_ASK_RESPONSE_MAX_BYTES &&
      structuredAskDeclaration(hitlRow.schema) !== undefined)
    throw new MaisterError("CONFIG", "Structured answer exceeds its byte limit", {
      details: { reason: "json_body_too_large" },
    });
  const { retryStoredStructuredAnswer } = authorizeRespondToHitlRequest({
    hitlRow,
    actor,
    bodyKeys,
    body,
    recovery: deps.recovery,
  });
  const baseArgs: HandlerArgs = {
    db,
    recovery: deps.recovery,
    hitlRow,
    runRow,
    bodyKeys,
    body,
    runId,
    hitlRequestId,
    startedAt,
    actor,
    recordSuccessAudit,
    onAcceptanceAuditCommitted: deps.onAcceptanceAuditCommitted,
    executionHosts,
  };

  if (hitlRow.kind === "permission") {
    log.debug({ runId, hitlRequestId, branch: "permission" }, "dispatch");

    return handlePermissionResponse(baseArgs);
  }

  if (hitlRow.scratchQuestionSource) {
    return handleScratchQuestionResponse({
      db,
      runId,
      hitlRequestId,
      actor,
      bodyKeys,
      body,
      executionHosts,
      recordSuccessAudit,
    });
  }

  if (hitlRow.kind === "agent_question") {
    const delegated = await dispatchFlowOrSpecialistAgentQuestion({
      db,
      hitlRow,
      runRow,
      bodyKeys,
      body,
      runId,
      hitlRequestId,
      actor,
      recordSuccessAudit,
      wakeFlowQueue: deps.wakeFlowQueue,
    });

    if (delegated) return delegated;
    log.debug({ runId, hitlRequestId, branch: "agent_question" }, "dispatch");

    return handleAgentQuestionResponse(baseArgs);
  }

  if (hitlRow.kind === "infra_recovery") {
    log.debug({ runId, hitlRequestId, branch: "infra_recovery" }, "dispatch");

    return handleInfraRecoveryResponse(baseArgs);
  }

  if (hitlRow.kind === "budget_breach") {
    log.debug({ runId, hitlRequestId, branch: "budget_breach" }, "dispatch");

    return handleBudgetBreachResponse({
      ...baseArgs,
      restartPrincipal: deps.restartPrincipal,
    });
  }

  if (hitlRow.kind === "hook_trip") {
    log.debug({ runId, hitlRequestId, branch: "hook_trip" }, "dispatch");

    return handleHookTripResponse(baseArgs);
  }

  if (hitlRow.kind === "node_interrupt") {
    log.debug({ runId, hitlRequestId, branch: "node_interrupt" }, "dispatch");

    return handleNodeInterruptResponse(baseArgs);
  }

  if (hitlRow.kind === "decision_request") {
    log.debug({ runId, hitlRequestId, branch: "decision_request" }, "dispatch");

    return handlePlanReviewDecisionResponse(baseArgs);
  }

  if (hitlRow.kind === "human" && planReviewParentState(hitlRow.schema)) {
    log.debug(
      { runId, hitlRequestId, branch: "plan_review_parent" },
      "dispatch",
    );

    return handlePlanReviewParentResponse(baseArgs);
  }

  log.debug({ runId, hitlRequestId, branch: "form/human" }, "dispatch");

  if (retryStoredStructuredAnswer && hitlRow.response == null)
    throw new MaisterError(
      "CONFLICT",
      "No accepted Structured Ask answer is available",
    );

  return handleFormHumanResponse({
    ...baseArgs,
    body: retryStoredStructuredAnswer
      ? {
          response: hitlRow.response,
          additionalNote: hitlRow.additionalNote ?? undefined,
        }
      : body,
    ...(retryStoredStructuredAnswer
      ? { retryStoredStructuredAnswer: true }
      : {}),
  });
}
