import "server-only";

import type { MaisterErrorCode } from "@/lib/errors";
import type { AgentExecution } from "../runner-agent";
import type { StructuredOutputOutcome } from "./node-output";
import type { LoadedRun } from "./runner-core";
import type { NodeResult, RunGraphOptions } from "./runner/types";

import { FlowWorkloadContinuationPending } from "../addressed-workload";
import { bindExecution } from "../runner-agent";

import { ConsensusGenerationPending } from "./consensus/prompt-owner";
import { isFlowDriverClaimLost } from "./driver-claim";
import { FlowPromptContinuationPending } from "./prompt-owner";
import { asError } from "./runner-core";
import {
  admitGraphTraversal,
  prepareTraversalWorkspace,
} from "./runner/admission";
import {
  parkConditionWaitNode,
  prepareNodeAttempt,
  runAttemptActionStage,
  writePostLoopRunContext,
} from "./runner/attempt-lifecycle";
import { promoteAfterExit, settleTerminalRun } from "./runner/terminal";
import {
  applyLoopStageOutcome,
  runPostActionAndGateStage,
  settleNodeTransition,
} from "./runner/transitions";
import { assertNever, refusalReason } from "./runner/types";

import { readWorkspaceIntegrityLimit } from "@/lib/agents/operational-diagnostics";
import { redactQueryError } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { projectRunEvents } from "@/lib/projector/artifact-projector";
import { parkNodeForHostPressure } from "@/lib/runs/node-interrupt";

export {
  carryPlanReviewAnswers,
  collectDeclaredCommentsVars,
  countPlanReviewDecisionReworks,
  downstreamOf,
  planReviewCaptureTargetForProducer,
} from "./runner/graph-utils";
export { runFormCollect, runReviewHuman } from "./runner/hitl";

export async function runGraph(
  loaded: LoadedRun,
  opts: RunGraphOptions = {},
): Promise<void> {
  const admitted = await admitGraphTraversal(loaded, opts);

  if (admitted.kind === "exit") return;

  const { env, state, resume, gateParentAttempt, gatePermissionContinuation } =
    admitted;
  const { db, rootDb, runId, log: log2 } = env;

  const safeProject = async () => {
    try {
      await projectRunEvents(runId, { db: rootDb });
    } catch (err) {
      log2.warn(
        { runId, err: (err as Error).message },
        "projector sync-point failed",
      );
    }
  };

  let execution: AgentExecution | null = env.execution;
  const ensureExecution = async (): Promise<AgentExecution> => {
    if (!execution) {
      execution = await bindExecution(
        opts.executionHosts ?? createExecutionHosts({ db: rootDb }),
        runId,
        { assignmentId: loaded.run.executionAssignmentId },
      );
      env.execution = execution;
    }

    return execution;
  };

  const parkOrYield = async (
    nodeAttemptId: string,
    commandId: string | null,
  ): Promise<void> => {
    try {
      await parkNodeForHostPressure({ db, runId, nodeAttemptId });
    } catch (err) {
      throw new FlowPromptContinuationPending(commandId, err);
    }
  };

  try {
    const workspaceStatus = await prepareTraversalWorkspace({
      env,
      state,
      resume,
      opts,
    });

    if (workspaceStatus === "deferred") return;

    while (state.currentNodeId !== null) {
      state.currentAttemptId = null;
      const prep = await prepareNodeAttempt({
        env,
        state,
        currentNodeId: state.currentNodeId,
        resume,
        gatePermissionContinuation,
        gateParentAttempt,
        opts,
        getExecution: () => execution,
      });

      if (prep.kind === "break") {
        state.checkpointed = prep.checkpointed;
        state.needsInput = prep.needsInput;
        break;
      }

      const attempt = prep.attempt;

      if (
        (await parkConditionWaitNode({ env, attempt, ensureExecution })) ===
        "parked"
      ) {
        return;
      }

      const actionStage = await runAttemptActionStage({
        env,
        state,
        attempt,
        opts,
        getExecution: () => execution,
        ensureExecution,
        parkOrYield,
      });

      if (actionStage.kind === "cap_failed") {
        state.failed = true;
        state.runErrorCode = actionStage.errorCode;
        state.runErrorReason = actionStage.errorReason;
        break;
      }

      const { repairOutcome } = actionStage;
      let result!: NodeResult;
      let structuredOutput: StructuredOutputOutcome = { ok: true };
      let aiFilesPromoted = false;
      let repairFailure:
        | { failureSite: string; errorCode: MaisterErrorCode; message: string }
        | undefined;

      switch (repairOutcome.kind) {
        case "return":
          return;
        case "continue":
          continue;
        case "break":
          state.needsInput = repairOutcome.needsInput;
          state.failed = repairOutcome.failed;
          if (repairOutcome.errorCode !== undefined) {
            state.runErrorCode = repairOutcome.errorCode;
          }
          if (repairOutcome.errorReason !== undefined) {
            state.runErrorReason = repairOutcome.errorReason;
          }
          break;
        case "proceed":
        case "proceed_raw":
        case "proceed_validated":
        case "on_mismatch":
          result = repairOutcome.result;
          structuredOutput = repairOutcome.structuredOutput;
          aiFilesPromoted = repairOutcome.aiFilesPromoted;
          break;
        case "fail_terminal":
          result = repairOutcome.result;
          aiFilesPromoted = repairOutcome.aiFilesPromoted;
          repairFailure = {
            failureSite: repairOutcome.failureSite,
            errorCode: repairOutcome.errorCode,
            message: repairOutcome.message,
          };
          break;
        default:
          assertNever(repairOutcome, "Unexpected OutputRepairLoopOutcome");
      }

      if (repairOutcome.kind === "break") break;

      const postStage = await runPostActionAndGateStage({
        env,
        attempt,
        actionStage,
        repairOutcomeKind: repairOutcome.kind,
        result,
        initialStructuredOutput: structuredOutput,
        initialAiFilesPromoted: aiFilesPromoted,
        repairFailure,
        opts,
        getExecution: () => execution,
        ensureExecution,
        parkOrYield,
        safeProject,
      });

      if (postStage.kind !== "ready") {
        const flow = applyLoopStageOutcome(state, postStage);

        if (flow === "return") return;
        if (flow === "continue") continue;
        break;
      }

      const transitionOutcome = await settleNodeTransition({
        env,
        state,
        attempt,
        materialized: actionStage.materialized,
        result,
        structuredOutput: postStage.structuredOutput,
        decideVerdict: postStage.decideVerdict,
        opts,
        getExecution: () => execution,
        ensureExecution,
        safeProject,
      });

      const flow = applyLoopStageOutcome(state, transitionOutcome);

      if (flow === "return") return;
      if (flow === "pr_conflict") {
        await promoteAfterExit(rootDb, { ...opts, db: rootDb }, log2);

        return;
      }
      if (flow === "break") break;
    }

    await writePostLoopRunContext(env, state);
  } catch (err) {
    if (isProjectionTransactionUnavailable(err)) {
      log2.warn(
        { nodeId: state.currentNodeId },
        "driver-yielded after projection transaction unavailable",
      );

      return;
    }
    if (
      err instanceof FlowPromptContinuationPending ||
      err instanceof FlowWorkloadContinuationPending ||
      err instanceof ConsensusGenerationPending ||
      isFencedError(err) ||
      isFlowDriverClaimLost(err)
    ) {
      log2.warn(
        isMaisterError(err) ? { code: err.code, details: err.details } : {},
        "driver-yielded awaiting durable command continuation",
      );

      return;
    }
    const safeError = redactQueryError(err);
    const e = isMaisterError(safeError)
      ? safeError
      : new MaisterError("CRASH", asError(safeError).message, {
          cause: asError(safeError),
        });

    log2.error(
      { err: e.message, code: e.code, details: e.details },
      "runGraph top-level error",
    );
    state.failed = true;
    state.runErrorCode = e.code;
    state.runErrorReason = refusalReason(e);
    state.integrityLimit = readWorkspaceIntegrityLimit(e);
  }

  await settleTerminalRun({
    env,
    state,
    resumeNodeId: resume.resumeNodeId,
    opts,
    safeProject,
  });
}
