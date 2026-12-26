import "server-only";

import type { AcpContextFailureReason } from "../../../../../runtime/acp-context-failure";
import type {
  PlanReviewSettings,
  RetryPolicy,
  SessionPolicy,
} from "@/lib/config.schema";
import type { NodeAttempt, Run as RunRow } from "@/lib/db/schema";
import type { MaisterErrorCode } from "@/lib/errors";
import type { PlanReviewV1 } from "../../plan-review-contract";
import type { CompiledNode, compileManifest } from "../compile";
import type {
  OutputRepairDispatchMode,
  OutputRepairSessionUnavailablePolicy,
} from "../output-repair";
import type { PlanReviewCarriedAnswer } from "../plan-review-decisions";

import {
  transitionFailureReason,
  transitionNodeId,
  type TerminalFailureReason,
} from "../transition-target";

import {
  isRecord,
  type AutoRetryDecision,
  type PlanReviewAnsweredRound,
  type PlanReviewCaptureTarget,
  type PlanReviewParentHistory,
} from "./types";

import { resolveAutoRetryPolicy } from "@/lib/runs/execution-policy";

export function planReviewSettingsForNode(
  node: CompiledNode,
): PlanReviewSettings | undefined {
  if (node.nodeType !== "human" || !isRecord(node.settings)) {
    return undefined;
  }

  const settings = node.settings as { plan_review?: PlanReviewSettings };

  return settings.plan_review;
}

export function planReviewCaptureTargetForProducer(
  graph: ReturnType<typeof compileManifest>,
  producerNodeId: string,
): PlanReviewCaptureTarget | undefined {
  const producerNode = graph.nodes.get(producerNodeId);

  if (!producerNode) {
    return undefined;
  }

  for (const reviewNode of graph.nodes.values()) {
    const settings = planReviewSettingsForNode(reviewNode);

    if (!settings) continue;

    const isDirectPredecessor = Object.values(
      producerNode.source.node.transitions ?? {},
    ).includes(reviewNode.id);

    if (isDirectPredecessor) {
      return { reviewNode, settings };
    }
  }

  return undefined;
}

export function planReviewRoundAnswers(
  parent: PlanReviewParentHistory,
  nodeId: string,
): { planReview: Record<string, unknown>; answers: unknown[] } | null {
  if (
    parent.stepId !== nodeId ||
    !isRecord(parent.schema) ||
    !isRecord(parent.response)
  ) {
    return null;
  }
  const planReview = parent.schema.planReview;

  if (!isRecord(planReview)) return null;
  const answersVar = planReview.answersVar;

  if (typeof answersVar !== "string") return null;
  const answerEnvelope = parent.response[answersVar];

  if (!isRecord(answerEnvelope) || !Array.isArray(answerEnvelope.answers)) {
    return null;
  }

  return { planReview, answers: answerEnvelope.answers };
}

export function answerDecisionId(answer: unknown): string | null {
  return isRecord(answer) && typeof answer.decisionId === "string"
    ? answer.decisionId
    : null;
}

/**
 * Decision cycles this review node already spent. An approval is not a rework,
 * and a round whose every answer was carried forward asked nothing new.
 */
export function countPlanReviewDecisionReworks(
  parents: readonly PlanReviewParentHistory[],
  nodeId: string,
): number {
  return parents.filter((parent) => {
    const round = planReviewRoundAnswers(parent, nodeId);

    if (
      !round ||
      (parent.response as { decision?: unknown }).decision === "approve"
    ) {
      return false;
    }
    const carried = new Set(
      (Array.isArray(round.planReview.carriedAnswers)
        ? round.planReview.carriedAnswers
        : []
      ).map(answerDecisionId),
    );

    return round.answers.some((answer) => {
      const decisionId = answerDecisionId(answer);

      return decisionId !== null && !carried.has(decisionId);
    });
  }).length;
}

export function latestAnsweredPlanReviewRound(
  parents: readonly PlanReviewParentHistory[],
  nodeId: string,
): PlanReviewAnsweredRound | null {
  const time = (parent: PlanReviewParentHistory): number =>
    parent.createdAt ? new Date(parent.createdAt).getTime() : 0;
  const ordered = [...parents].sort((left, right) => time(right) - time(left));

  for (const parent of ordered) {
    const round = planReviewRoundAnswers(parent, nodeId);

    if (!round || typeof parent.id !== "string") continue;
    if (typeof round.planReview.sourceArtifactId !== "string") continue;
    const answers = new Map<string, string>();

    for (const answer of round.answers) {
      if (
        isRecord(answer) &&
        typeof answer.decisionId === "string" &&
        typeof answer.optionId === "string"
      ) {
        answers.set(answer.decisionId, answer.optionId);
      }
    }

    return {
      hitlRequestId: parent.id,
      sourceArtifactId: round.planReview.sourceArtifactId,
      answers,
    };
  }

  return null;
}

/**
 * A rework that re-emits a decision the reviewer already answered (same
 * decision id, the chosen option still offered) keeps that answer instead of
 * asking again. Only the latest answered round of this node counts: its
 * envelope already includes whatever it carried itself.
 */
export function carryPlanReviewAnswers(
  parents: readonly PlanReviewParentHistory[],
  nodeId: string,
  decisions: PlanReviewV1["decisions"],
): PlanReviewCarriedAnswer[] {
  const previous = latestAnsweredPlanReviewRound(parents, nodeId);

  if (!previous) return [];

  return decisions.flatMap((decision) => {
    const optionId = previous.answers.get(decision.id);

    if (
      optionId === undefined ||
      !decision.options.some((option) => option.id === optionId)
    ) {
      return [];
    }

    return [
      {
        decisionId: decision.id,
        optionId,
        fromHitlRequestId: previous.hitlRequestId,
        fromSourceArtifactId: previous.sourceArtifactId,
      },
    ];
  });
}

// Forward-reachable node ids from `startNodeId` in the graph, excluding the
// start node itself. Used to compute which downstream nodes go stale on rework.
// M11b (ADR-030) / ADR-228: exported so takeover/rework return can stale
// `[reentryNode, ...downstreamOf(graph, reentryNode)]` — the start node is
// excluded by design. When `excludeNodeId` is provided (ADR-228 `complete_node`),
// traversal stops at `excludeNodeId` so rework/failure edges back to the
// completed anchor node never stale its freshly captured artifacts.
export function downstreamOf(
  graph: ReturnType<typeof compileManifest>,
  startNodeId: string,
  excludeNodeId?: string,
): string[] {
  const visited = new Set<string>();
  const queue: string[] = [startNodeId];

  while (queue.length > 0) {
    const current = queue.shift()!;

    if (visited.has(current)) continue;
    visited.add(current);

    const node = graph.nodes.get(current);

    if (!node) continue;

    for (const target of Object.values(node.transitions)) {
      const next = transitionNodeId(target);

      if (next && next !== excludeNodeId && !visited.has(next)) {
        queue.push(next);
      }
    }
  }

  // Exclude the start node itself — it is the rework target, not downstream.
  visited.delete(startNodeId);
  if (excludeNodeId) visited.delete(excludeNodeId);

  return [...visited];
}

// Every `commentsVar` declared anywhere in the graph (on a node's `rework` or
// `finish.human`), seeded to "". A rework jump injects the reviewer's actual
// comments under this key (pendingInjectedVars), but a node that references
// `{{ <commentsVar> }}` can ALSO run on its initial (non-rework) visit — e.g. a
// flow whose entry node is also a rework target (aif-bugfix `fix`) — or after a
// rework with no comments. Strict templating throws on a missing top-level var,
// so without this seed such a prompt would crash the run. The seed makes a
// declared commentsVar always renderable (empty outside a rework); the
// per-rework injection overlays the real comments on the attempt it targets.
export function collectDeclaredCommentsVars(
  nodes: Iterable<CompiledNode>,
): Record<string, string> {
  const seeded: Record<string, string> = {};

  for (const node of nodes) {
    const commentsVar =
      node.rework?.commentsVar ?? node.finishHuman?.commentsVar;

    if (commentsVar) seeded[commentsVar] = "";

    const planReview = planReviewSettingsForNode(node);

    if (planReview) seeded[planReview.answers_var] = "";
  }

  return seeded;
}

/**
 * Select the forward (non-failure, non-rework) transition outcome when
 * `reworkExhaustion = ship_with_warning` ships past a maxed-out rework loop.
 */
export function resolveForwardShipOutcome(
  node: CompiledNode,
): string | undefined {
  const reworkTargets = node.rework?.allowedTargets ?? [];

  return "success" in node.transitions
    ? "success"
    : Object.keys(node.transitions).find(
        (o) =>
          !transitionFailureReason(node.transitions[o]) &&
          !reworkTargets.some(
            (target) => target === transitionNodeId(node.transitions[o]),
          ),
      );
}

export type ResumeModeInput = {
  runStatus: RunRow["status"];
  currentStepId: string | null;
  hasDriver: boolean;
  hasOpenNodePrompt: boolean;
  hasOpenGatePrompt: boolean;
  hasPendingTakeover: boolean;
  priorAttemptsCount: number;
  completedResumeTargetStepId?: string | null;
  crashResume?: { targetStepId: string; freshSession?: true } | null;
  orchestratorResume?: { targetStepId: string } | null;
  consensusResume?: { targetStepId: string } | null;
};

export type ResumeModes = {
  isInFlightNodePermissionContinuation: boolean;
  isInFlightPermissionContinuation: boolean;
  isNeedsInputResume: boolean;
  isExternallyCompletedResume: boolean;
  isCrashResume: boolean;
  isFailedNodeRestart: boolean;
  isOrchestratorResume: boolean;
  isConsensusResume: boolean;
  isTakeoverResume: boolean;
  isDurableContinuation: boolean;
  isResume: boolean;
  resumeNodeId: string | null;
};

export function classifyResumeModes(input: ResumeModeInput): ResumeModes {
  const isInFlightNodePermissionContinuation =
    input.hasDriver &&
    input.runStatus === "NeedsInput" &&
    input.hasOpenNodePrompt;
  const isInFlightPermissionContinuation =
    isInFlightNodePermissionContinuation ||
    (input.hasDriver &&
      input.runStatus === "NeedsInput" &&
      input.hasOpenGatePrompt);
  const isNeedsInputResume =
    !isInFlightPermissionContinuation &&
    input.runStatus === "NeedsInput" &&
    input.currentStepId !== null;
  const isExternallyCompletedResume =
    isNeedsInputResume &&
    input.completedResumeTargetStepId === input.currentStepId;
  const isCrashResume =
    Boolean(input.crashResume) &&
    !isNeedsInputResume &&
    input.runStatus === "Running" &&
    input.currentStepId !== null;
  const isFailedNodeRestart = Boolean(
    isCrashResume && input.crashResume?.freshSession,
  );
  const isOrchestratorResume =
    Boolean(input.orchestratorResume) &&
    !isNeedsInputResume &&
    !isCrashResume &&
    input.runStatus === "Running" &&
    input.currentStepId !== null;
  const isConsensusResume =
    Boolean(input.consensusResume) &&
    !isNeedsInputResume &&
    !isCrashResume &&
    !isOrchestratorResume &&
    input.runStatus === "Running" &&
    input.currentStepId !== null;
  const isTakeoverResume =
    !isNeedsInputResume &&
    !isCrashResume &&
    !isOrchestratorResume &&
    !isConsensusResume &&
    input.runStatus === "Running" &&
    input.currentStepId !== null &&
    input.hasPendingTakeover;
  const isDurableContinuation =
    input.hasDriver &&
    !isNeedsInputResume &&
    !isTakeoverResume &&
    !isCrashResume &&
    !isOrchestratorResume &&
    !isConsensusResume &&
    input.priorAttemptsCount > 0;
  const isResume =
    isNeedsInputResume ||
    isTakeoverResume ||
    isCrashResume ||
    isOrchestratorResume ||
    isConsensusResume ||
    isDurableContinuation;
  const resumeNodeId = isResume ? (input.currentStepId as string) : null;

  return {
    isInFlightNodePermissionContinuation,
    isInFlightPermissionContinuation,
    isNeedsInputResume,
    isExternallyCompletedResume,
    isCrashResume,
    isFailedNodeRestart,
    isOrchestratorResume,
    isConsensusResume,
    isTakeoverResume,
    isDurableContinuation,
    isResume,
    resumeNodeId,
  };
}

export type ContinuationAttemptInput = Pick<
  NodeAttempt,
  "id" | "nodeId" | "status" | "finishContinuation"
>;

export type RestoredContinuationState = {
  pendingInjectedVars: Record<string, unknown> | undefined;
  classifiedFailure: {
    nodeAttemptId: string;
    reason: TerminalFailureReason;
  } | null;
  pendingCompletedResumeNodeId: string | null;
  pendingDurableResumeNodeId: string | null;
  currentNodeId: string | null;
  pendingAutoRetryNodeId: string | null;
  pendingFreshAttemptExcludeNodeId: string | null;
  pendingSessionPolicy: { nodeId: string; policy: SessionPolicy } | null;
};

export function restoreContinuationState(args: {
  priorAttempts: readonly ContinuationAttemptInput[];
  isDurableContinuation: boolean;
  isCrashResume: boolean;
  isFailedNodeRestart: boolean;
  isExternallyCompletedResume: boolean;
  hasWaitContinuation: boolean;
  resumeNodeId: string | null;
  currentStepId: string | null;
  graphEntry: string;
}): RestoredContinuationState {
  const {
    priorAttempts,
    isDurableContinuation,
    isCrashResume,
    isFailedNodeRestart,
    isExternallyCompletedResume,
    hasWaitContinuation,
    resumeNodeId,
    currentStepId,
    graphEntry,
  } = args;

  const latestFinishAttempt = isDurableContinuation
    ? [...priorAttempts].reverse().find((attempt) => attempt.finishContinuation)
    : null;
  const latestFinish = latestFinishAttempt?.finishContinuation;
  const restoredFinish =
    latestFinish?.targetNodeId === currentStepId ? latestFinish : null;
  const pendingInjectedVars = restoredFinish
    ? { ...restoredFinish.injectedVars }
    : undefined;
  const classifiedFailure =
    restoredFinish?.classifiedFailure && latestFinishAttempt
      ? {
          nodeAttemptId: latestFinishAttempt.id,
          reason: restoredFinish.classifiedFailure,
        }
      : null;

  const pendingCompletedResumeNodeId =
    isExternallyCompletedResume || hasWaitContinuation ? resumeNodeId : null;
  const pendingDurableResumeNodeId = isDurableContinuation
    ? resumeNodeId
    : null;
  const currentNodeId = isDurableContinuation
    ? currentStepId
    : (resumeNodeId ?? graphEntry);
  const pendingAutoRetryNodeId = restoredFinish?.autoRetry
    ? restoredFinish.targetNodeId
    : null;

  const latestFinishWithFreshAttempt =
    isDurableContinuation || isCrashResume
      ? [...priorAttempts]
          .reverse()
          .find(
            (attempt) => attempt.finishContinuation?.freshAttemptExcludeNodeId,
          )
      : null;
  const freshAttemptFinishIdx = latestFinishWithFreshAttempt
    ? priorAttempts.indexOf(latestFinishWithFreshAttempt)
    : -1;
  const freshAttemptTarget =
    latestFinishWithFreshAttempt?.finishContinuation
      ?.freshAttemptExcludeNodeId ?? null;
  const freshAttemptAlreadySucceeded =
    freshAttemptTarget !== null && freshAttemptFinishIdx >= 0
      ? priorAttempts
          .slice(freshAttemptFinishIdx + 1)
          .some(
            (attempt) =>
              attempt.nodeId === freshAttemptTarget &&
              attempt.status === "Succeeded",
          )
      : false;
  const pendingFreshAttemptExcludeNodeId =
    restoredFinish?.freshAttemptExcludeNodeId ??
    (freshAttemptTarget &&
    freshAttemptTarget === currentStepId &&
    !freshAttemptAlreadySucceeded
      ? freshAttemptTarget
      : null);
  const pendingSessionPolicy =
    restoredFinish?.sessionPolicy && restoredFinish.targetNodeId
      ? {
          nodeId: restoredFinish.targetNodeId,
          policy: restoredFinish.sessionPolicy,
        }
      : isCrashResume && resumeNodeId
        ? {
            nodeId: resumeNodeId,
            policy: isFailedNodeRestart
              ? ("new_session" as const)
              : ("resume" as const),
          }
        : null;

  return {
    pendingInjectedVars,
    classifiedFailure,
    pendingCompletedResumeNodeId,
    pendingDurableResumeNodeId,
    currentNodeId,
    pendingAutoRetryNodeId,
    pendingFreshAttemptExcludeNodeId,
    pendingSessionPolicy,
  };
}

export type EvaluateAutoRetryArgs = {
  nodeType: CompiledNode["nodeType"];
  retrySafe: boolean;
  explicitRetryPolicy?: RetryPolicy;
  executionPolicy: unknown;
  maxAutoRetryAttempts: number;
  code: MaisterErrorCode;
  nodeAttemptNumber: number;
  errorReason?: AcpContextFailureReason;
};

export type AutoRetryEligibility =
  | {
      eligible: true;
      retryPolicy: RetryPolicy;
      isExplicitPolicy: boolean;
    }
  | {
      eligible: false;
      decision: Exclude<AutoRetryDecision, "retry">;
      exhausted: boolean;
      attempts?: number;
    };

export function evaluateAutoRetryEligibility(
  args: EvaluateAutoRetryArgs,
): AutoRetryEligibility {
  if (args.nodeType !== "ai_coding" && args.nodeType !== "cli") {
    return { eligible: false, decision: "fail", exhausted: false };
  }

  const retryPolicy =
    args.explicitRetryPolicy ??
    resolveAutoRetryPolicy({
      retrySafe: args.retrySafe,
      executionPolicy: args.executionPolicy,
      maxAttempts: args.maxAutoRetryAttempts,
    });

  if (!retryPolicy) {
    return { eligible: false, decision: "fail", exhausted: false };
  }

  const codeSelected = retryPolicy.on_errors?.some(
    (candidate) => candidate === args.code,
  );
  const reasonSelected =
    args.code === "ACP_PROTOCOL" &&
    args.errorReason !== undefined &&
    retryPolicy.on_reasons?.includes(args.errorReason);

  if (!codeSelected && !reasonSelected) {
    return { eligible: false, decision: "fail", exhausted: false };
  }

  if (args.nodeAttemptNumber >= retryPolicy.attempts) {
    return {
      eligible: false,
      decision: args.explicitRetryPolicy ? "fail" : "escalate",
      exhausted: true,
      attempts: retryPolicy.attempts,
    };
  }

  return {
    eligible: true,
    retryPolicy,
    isExplicitPolicy: Boolean(args.explicitRetryPolicy),
  };
}

export type SelectRepairFallbackArgs = {
  dispatchMode: OutputRepairDispatchMode;
  adapterSupportsRepairResume: boolean;
  resumeSessionId: string;
  onSessionUnavailable: OutputRepairSessionUnavailablePolicy;
  fallbackPromptSha256?: string;
};

export function selectNextRepairFallbackMode(
  args: SelectRepairFallbackArgs,
): "session_resume" | "fresh_fallback" | null {
  if (
    args.dispatchMode === "live_reuse" &&
    args.adapterSupportsRepairResume &&
    args.resumeSessionId.length > 0
  ) {
    return "session_resume";
  }
  if (
    args.dispatchMode !== "fresh_fallback" &&
    args.onSessionUnavailable === "new_session" &&
    args.fallbackPromptSha256
  ) {
    return "fresh_fallback";
  }

  return null;
}
