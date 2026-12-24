import "server-only";

import type { FlowOutputRepairResume } from "../action-resume";
import type { OutputRepairLoopOutcome, OutputRepairLoopState } from "./types";

import { isAiOutputNodeType, resolveEffectiveRepairPolicy } from "../output-repair";
import { isCompanyFlowRun } from "../runner-core";

import {
  attachSealedArtifacts,
  captureAiWorkspaceBaselineIfNeeded,
  dropKeptSession,
  isFencedOrContinuationPendingError,
  type ExecuteNodeWithOutputRepairArgs,
  type OutputRepairPlanReviewState,
  type RepairLoopContext,
} from "./output-repair-state";
import {
  evaluateAndDecideRepairTurn,
  executeRepairLoopTurn,
  handleNonOkOrPausedRepairTurn,
} from "./output-repair-turn";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { latestVerifiedArtifactsMap } from "@/lib/execution-host/workspace-output-verification-control";
import { maxOutputRepairTurns } from "@/lib/instance-config";

export type {
  ExecuteNodeWithOutputRepairArgs,
  OutputRepairPlanReviewState,
};

function createRepairLoopContext(
  args: ExecuteNodeWithOutputRepairArgs,
): RepairLoopContext {
  const {
    loaded,
    node,
    opts,
    nodeExecutor,
    resumingThisNode,
    reusesCompletedAttempt,
    lastForNode,
    declaredAiFiles,
    planReviewCaptureTarget,
    planReviewState,
  } = args;

  const isRepairEligibleAiNode = isAiOutputNodeType(node.nodeType);
  const hasVerifiableOutput =
    node.output?.result !== undefined ||
    node.output?.changes?.required === true ||
    declaredAiFiles.length > 0 ||
    planReviewCaptureTarget !== undefined ||
    (node.decide?.from.startsWith("output.") ?? false);
  const repairPolicy = resolveEffectiveRepairPolicy({
    isAiNode: isRepairEligibleAiNode && !reusesCompletedAttempt,
    hasVerifiableOutput,
    nodePolicy: node.output?.repair,
    defaultsPolicy: loaded.manifest.defaults?.output_repair,
    envCeiling: maxOutputRepairTurns(),
  });
  const initialRepairResume: FlowOutputRepairResume | null =
    resumingThisNode && lastForNode?.actionResume?.kind === "output_repair"
      ? lastForNode.actionResume
      : null;
  const repairLoopActive =
    isRepairEligibleAiNode &&
    !reusesCompletedAttempt &&
    (repairPolicy.enabled ||
      initialRepairResume !== null ||
      node.output?.changes?.required === true ||
      declaredAiFiles.length > 0);
  const adapterSupportsRepairResume =
    getAdapterSupportById(nodeExecutor.agent)?.resumeStrategy !==
    "load_session_pending_smoke";
  const repairDriverClaim =
    opts.driver?.claim.scope === "assignment" ? opts.driver.claim : undefined;
  const isHostOwnedForRepair =
    !isCompanyFlowRun(loaded) &&
    loaded.workspace?.ownershipKind === "host_owned";

  const initialOutputRepair = resumingThisNode
    ? (lastForNode?.outputRepair ?? null)
    : null;
  const state: OutputRepairLoopState = {
    repairPendingResume: initialRepairResume,
    currentOutputRepair: initialOutputRepair,
    currentOutputRepairSnapshot: resumingThisNode
      ? (lastForNode?.outputRepairSnapshot ?? null)
      : null,
    activePromptOrdinal: resumingThisNode
      ? (lastForNode?.actionPromptOrdinal ?? 0)
      : 0,
    repairDispatchedOnce: false,
    keptSession: null,
    stagedVerifiedArtifacts: [
      ...latestVerifiedArtifactsMap(initialOutputRepair).values(),
    ],
    resolvedPlanReviewObjectIds: planReviewState.resolvedObjectIds,
    planReviewBindings: planReviewState.bindings,
  };

  return {
    args,
    runId: loaded.run.id,
    isRepairEligibleAiNode,
    repairPolicy,
    initialRepairResume,
    repairLoopActive,
    adapterSupportsRepairResume,
    repairDriverClaim,
    isHostOwnedForRepair,
    state,
    outcome: {
      kind: "proceed",
      result: undefined,
      structuredOutput: { ok: true },
      breakPayload: {
        kind: "break",
        needsInput: false,
        failed: false,
      },
      failureSite: "output_repair_failed",
      failureCode: "CONFIG",
      failureMessage: "",
    },
  };
}

/**
 * ADR-252: Execute a graph node's action together with bounded same-attempt
 * output repair, host-authoritative file verification, Tier 1/2/3 recovery,
 * and structured diagnostic event emission.
 */
export async function executeNodeWithOutputRepair(
  args: ExecuteNodeWithOutputRepairArgs,
): Promise<OutputRepairLoopOutcome> {
  const ctx = createRepairLoopContext(args);

  const baselineOutcome = await captureAiWorkspaceBaselineIfNeeded(ctx);

  if (baselineOutcome !== null) return baselineOutcome;

  try {
    repairTurnLoop: for (;;) {
      const turn = await executeRepairLoopTurn(ctx);

      if (turn.kind === "control") {
        if (turn.control === "continue") continue repairTurnLoop;
        break repairTurnLoop;
      }

      if (!ctx.repairLoopActive) {
        break repairTurnLoop;
      }

      const nonOkControl = await handleNonOkOrPausedRepairTurn(
        ctx,
        turn.result,
      );

      if (nonOkControl !== null) {
        if (nonOkControl === "continue") continue repairTurnLoop;
        break repairTurnLoop;
      }

      const evalControl = await evaluateAndDecideRepairTurn(ctx, turn.result);

      if (evalControl === "continue") continue repairTurnLoop;
      break repairTurnLoop;
    }
  } catch (err) {
    if (isFencedOrContinuationPendingError(err)) {
      ctx.state.keptSession = null;
    }
    throw err;
  } finally {
    await dropKeptSession(ctx);
  }

  const result = attachSealedArtifacts(
    ctx.outcome.result,
    args.declaredAiFiles,
    ctx.state.stagedVerifiedArtifacts,
  );

  switch (ctx.outcome.kind) {
    case "return":
      return { kind: "return" };
    case "continue":
      return { kind: "continue" };
    case "break":
      return ctx.outcome.breakPayload;
    case "fail_terminal":
      args.onFailTerminalOutputContract(ctx.outcome.structuredOutput.contract);

      return {
        kind: "fail_terminal",
        result: result ?? { ok: true, stdout: "", vars: {} },
        failureSite: ctx.outcome.failureSite,
        errorCode: ctx.outcome.failureCode,
        message: ctx.outcome.failureMessage,
      };
    case "proceed":
      return {
        kind: "proceed",
        result: result!,
        structuredOutput: ctx.outcome.structuredOutput,
      };
    case "proceed_raw":
      return {
        kind: "proceed_raw",
        result: result!,
        structuredOutput: ctx.outcome.structuredOutput,
      };
    case "proceed_validated":
      return {
        kind: "proceed_validated",
        result: result!,
        structuredOutput: ctx.outcome.structuredOutput,
      };
    case "on_mismatch":
      return {
        kind: "on_mismatch",
        result: result!,
        structuredOutput: ctx.outcome.structuredOutput,
      };
  }
}
