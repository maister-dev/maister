import "server-only";

import { outputVerificationCommandId } from "@/lib/execution-host/workspace-output-verification-control";
import { releaseKeptSession } from "../../runner-agent";

import type { MaisterErrorCode } from "@/lib/errors";
import type { KeptAgentSession, RepairPromptOverride } from "../../runner-agent";
import type {
  NodeAttemptOutputRepairSnapshot,
  OutputRepairDeficiencyInput,
} from "../output-repair";
import type { RepairPreservedOutput } from "../repair-feedback";
import type { Db } from "@/lib/execution-host/db";
import type { RepairLoopContext } from "./output-repair-state";
import type { NodeResult } from "./types";

import { eq } from "drizzle-orm";

import { acpContextFailureReason } from "../../../../../runtime/acp-context-failure";
import { persistLocalActionCompletion } from "../action-completion";
import { authorizeOutputRepair } from "../action-resume";
import { isFlowDriverClaimLost } from "../driver-claim";
import { toOriginalFailureSummary } from "../output-repair";
import {
  commandFailedPreAcceptSessionLoss,
  diffRoundDeficiencyCodes,
  dispatchAiWorkspaceVerification,
  emitOutputRepairStreamEvent,
  evaluateAiAttemptOutputs,
  evaluatePlanReviewOutputs,
  isPreAcceptSessionLossError,
  lookupSourceTurnBinding,
  persistOutputRepairState,
  promptCommandRequiresReattach,
  reconcileArtifactCandidates,
  recoverKeptSessionForIncarnation,
  recoverOutputVerificationSession,
} from "../output-repair-runtime";
import { planReviewOutputBindings } from "../plan-review-artifact";
import { FlowPromptContinuationPending } from "../prompt-owner";
import {
  closeAppliedFlowPromptSession,
  recoverCheckpointablePromptSession,
} from "../prompt-session-cleanup";
import { buildCorrectivePrompt } from "../repair-feedback";
import { asError, isCompanyFlowRun } from "../runner-core";
import { FlowWorkloadContinuationPending, ProtectedFlowWorkloadRefused } from "../../addressed-workload";
import { ConsensusGenerationPending } from "../consensus/prompt-owner";

import { escalateAutoRetryExhaustion } from "./hitl";
import { executeNodeAction, runOrchestratorStep } from "./node-action";
import {
  closeAndEmitRepairState,
  closeRepairCancelled,
  closeRepairUnavailable,
  dropKeptSession,
  handlePreAcceptSessionLossPromotion,
  handleRepairExhausted,
  mustYieldWorkspaceVerification,
  nextFallbackModeFor,
} from "./output-repair-state";
import { refusalReason } from "./types";

import { nodeAttempts } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host/deliverer-policy";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { isHostPressuredError } from "@/lib/execution-host/host-pressure";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import { observeCompletedChildLaunchPrompt } from "@/lib/orchestrator/child-obligations";
import {
  clearWorktreeProvenanceNode,
  hasManagedWorktreeProvenance,
  setWorktreeProvenanceNode,
} from "@/lib/worktree-provenance";

export type RepairLoopStepControl = "continue" | "break";

type ResolvedTurnInputs =
  | { kind: "control"; control: RepairLoopStepControl }
  | {
      kind: "ready";
      reuseKept: KeptAgentSession | undefined;
      repairOverride: RepairPromptOverride | undefined;
      resumeSessionId: string | undefined;
    };

async function resolveTurnExecutionInputs(
  ctx: RepairLoopContext,
): Promise<ResolvedTurnInputs> {
  const {
    db,
    node,
    nodeAttemptId,
    attemptResumeSessionId,
    ensureExecution,
    log: log2,
  } = ctx.args;
  const resume = ctx.state.repairPendingResume;

  if (!resume) {
    return {
      kind: "ready",
      reuseKept: undefined,
      repairOverride: undefined,
      resumeSessionId: attemptResumeSessionId,
    };
  }

  const pendingPrompt = ctx.state.currentOutputRepairSnapshot?.pendingPrompt;

  if (!pendingPrompt) {
    throw new MaisterError(
      "CRASH",
      `output_repair pendingPrompt missing for attempt ${nodeAttemptId}`,
    );
  }

  if (resume.dispatchMode === "live_reuse") {
    if (!ctx.state.keptSession) {
      const boundExec = await ensureExecution();

      ctx.state.keptSession = await recoverKeptSessionForIncarnation(db, {
        runId: ctx.runId,
        assignmentId: resume.assignmentId,
        sourceIncarnationId: resume.sourceIncarnationId,
        sourceCommandId: resume.sourceCommandId,
        requireConfirmedTeardown: ctx.isHostOwnedForRepair,
        execution: boundExec,
      });
    }
    if (!ctx.state.keptSession) {
      // ADR-252 (S24): if an execution_commands row for this ordinal
      // already exists and was NOT proved pre-accept failed (e.g.
      // accepted/applied/unknown before Web restart), proceed into
      // executeNodeAction so reattachNodePrompt can settle it.
      const mustReattach = await promptCommandRequiresReattach(
        db,
        ctx.runId,
        nodeAttemptId,
        resume.promptOrdinal,
      );

      if (mustReattach) {
        log2.debug(
          {
            runId: ctx.runId,
            nodeId: node.id,
            nodeAttemptId,
            promptOrdinal: resume.promptOrdinal,
          },
          "output repair live_reuse command already exists — reattaching instead of failing",
        );

        return {
          kind: "ready",
          reuseKept: undefined,
          resumeSessionId: undefined,
          repairOverride: {
            text: pendingPrompt.deltaText,
            sha256: pendingPrompt.deltaSha256,
            round: resume.round,
            dispatchMode: "live_reuse",
          },
        };
      }

      const nextMode = nextFallbackModeFor(ctx, resume);
      const control = await handlePreAcceptSessionLossPromotion(
        ctx,
        resume,
        nextMode,
        true,
        "source_session_exited",
      );

      return { kind: "control", control };
    }

    return {
      kind: "ready",
      reuseKept: ctx.state.keptSession,
      resumeSessionId: undefined,
      repairOverride: {
        text: pendingPrompt.deltaText,
        sha256: pendingPrompt.deltaSha256,
        round: resume.round,
        dispatchMode: "live_reuse",
      },
    };
  }

  if (resume.dispatchMode === "session_resume") {
    await dropKeptSession(ctx);

    return {
      kind: "ready",
      reuseKept: undefined,
      resumeSessionId: resume.resumeSessionId,
      repairOverride: {
        text: pendingPrompt.deltaText,
        sha256: pendingPrompt.deltaSha256,
        round: resume.round,
        dispatchMode: "session_resume",
      },
    };
  }

  await dropKeptSession(ctx);

  return {
    kind: "ready",
    reuseKept: undefined,
    resumeSessionId: undefined,
    repairOverride: {
      text: pendingPrompt.fallbackText ?? pendingPrompt.deltaText,
      sha256: pendingPrompt.fallbackSha256 ?? pendingPrompt.deltaSha256,
      round: resume.round,
      dispatchMode: "fresh_fallback",
    },
  };
}

async function handleNodeActionThrownError(
  ctx: RepairLoopContext,
  err: unknown,
): Promise<RepairLoopStepControl> {
  const {
    loaded,
    node,
    db,
    runtimeRoot,
    log: log2,
    getExecution,
    nodeAttemptId,
    nodeAttemptNumber,
    attemptCheckpointRef,
    parkOrYield,
    recordActionFailure,
    onAutoRetryScheduled,
    onRequiresSynthesisRecovery,
  } = ctx.args;

  if (
    ctx.state.repairPendingResume?.dispatchMode === "live_reuse" &&
    isPreAcceptSessionLossError(err)
  ) {
    ctx.state.keptSession = null;
    const nextMode = nextFallbackModeFor(ctx, ctx.state.repairPendingResume);

    return handlePreAcceptSessionLossPromotion(
      ctx,
      ctx.state.repairPendingResume,
      nextMode,
      true,
      "session_not_found_pre_accept",
    );
  }
  if (
    ctx.state.repairPendingResume?.dispatchMode === "session_resume" &&
    isMaisterError(err) &&
    err.code === "CHECKPOINT"
  ) {
    ctx.state.keptSession = null;
    const checkpointNextMode = nextFallbackModeFor(
      ctx,
      ctx.state.repairPendingResume,
    );

    return handlePreAcceptSessionLossPromotion(
      ctx,
      ctx.state.repairPendingResume,
      checkpointNextMode,
      true,
      "checkpoint_resume_failed",
    );
  }

  if (
    err instanceof FlowPromptContinuationPending ||
    err instanceof FlowWorkloadContinuationPending ||
    err instanceof ConsensusGenerationPending ||
    isProjectionTransactionUnavailable(err) ||
    isFlowDriverClaimLost(err)
  ) {
    ctx.state.keptSession = null;
    throw err;
  }
  if (isFencedError(err)) {
    ctx.state.keptSession = null;
    const currentExec = getExecution();

    log2.warn(
      {
        nodeId: node.id,
        nodeAttemptId,
        assignmentId: currentExec?.client.assignment.id,
        assignmentEpoch: currentExec?.client.assignment.epoch,
      },
      "driver-yielded",
    );
    ctx.outcome.kind = "return";

    return "break";
  }

  await dropKeptSession(ctx);
  // ADR-183 D-M1: the host refused this node's create or first prompt
  // because its outbox is behind. The node parks, it has not failed;
  // its durable evidence is the refused command on this assignment.
  if (isHostPressuredError(err)) {
    await parkOrYield(nodeAttemptId, null);
    ctx.outcome.breakPayload = {
      kind: "break",
      needsInput: true,
      failed: false,
    };
    ctx.outcome.kind = "break";

    return "break";
  }

  const e = isMaisterError(err)
    ? err
    : new MaisterError("CRASH", asError(err).message, {
        cause: asError(err),
      });

  log2.error(
    { nodeId: node.id, code: e.code, err: e.message },
    "node action threw — Failed",
  );
  const errorReason = acpContextFailureReason(e);

  onRequiresSynthesisRecovery(
    errorReason !== undefined &&
      node.nodeType === "consensus" &&
      e.details?.recovery === "consensus_synthesis_incomplete",
  );
  const threwRetry = await recordActionFailure(
    node,
    nodeAttemptId,
    { errorCode: e.code, errorReason },
    { nodeAttemptNumber, attemptCheckpointRef },
  );

  if (threwRetry === "retry") {
    onAutoRetryScheduled(node.id);
    ctx.outcome.kind = "continue";

    return "break";
  }
  if (threwRetry === "escalate") {
    await escalateAutoRetryExhaustion({
      db,
      loaded,
      node,
      code: e.code,
      nodeAttemptId,
      attemptNumber: nodeAttemptNumber,
      runtimeRoot,
    });
    ctx.outcome.breakPayload = {
      kind: "break",
      needsInput: true,
      failed: false,
    };
    ctx.outcome.kind = "break";

    return "break";
  }
  ctx.outcome.breakPayload = {
    kind: "break",
    needsInput: false,
    failed: true,
    errorCode: e.code,
    errorReason: refusalReason(e),
  };
  ctx.outcome.kind = "break";

  return "break";
}

export async function executeRepairLoopTurn(
  ctx: RepairLoopContext,
): Promise<{ kind: "control"; control: RepairLoopStepControl } | { kind: "result"; result: NodeResult }> {
  const {
    loaded,
    graph,
    node,
    context,
    db,
    rootDb,
    runtimeRoot,
    worktreePath,
    log: log2,
    opts,
    getExecution,
    ensureExecution,
    materialized,
    prepareSessionCapabilities,
    nodeAttemptId,
    nodeAttemptNumber,
    nodeSessionName,
    nodeSession,
    nodeExecutor,
    nodeRunnerSnapshot,
    reusesCompletedAttempt,
    lastForNode,
    completedAction,
    gatePermissionContinuation,
    gateParentAttempt,
    planReviewCaptureTarget,
    planReviewState,
  } = ctx.args;

  let result: NodeResult;

  if (!ctx.state.repairDispatchedOnce && completedAction) {
    const inheritedGateAction =
      gatePermissionContinuation !== null &&
      nodeAttemptId === gateParentAttempt?.id;

    if (completedAction.commandId && !inheritedGateAction) {
      const pending = ctx.state.currentOutputRepairSnapshot?.pendingVerification;

      if (ctx.isHostOwnedForRepair && pending) {
        if (
          pending.mode !== "verify" ||
          pending.promptOrdinal !== completedAction.promptOrdinal ||
          pending.commandId !==
            outputVerificationCommandId({
              nodeAttemptId,
              mode: "verify",
              promptOrdinal: completedAction.promptOrdinal,
            })
        ) {
          log2.warn(
            { runId: ctx.runId, nodeAttemptId, commandId: pending.commandId },
            "driver-yielded because output verification does not match the completed turn",
          );

          ctx.outcome.kind = "return";

          return { kind: "control", control: "break" };
        }
        // Defer teardown until the receipt shows whether a correction
        // still needs this exact prompt's live session.
        const retained = await recoverOutputVerificationSession(db, {
          nodeAttemptId,
          promptOrdinal: completedAction.promptOrdinal,
          commandId: completedAction.commandId,
          execution: await ensureExecution(),
        });

        if (!retained) {
          log2.warn(
            {
              runId: ctx.runId,
              nodeAttemptId,
              commandId: completedAction.commandId,
            },
            "driver-yielded because output verification lost its original prompt owner",
          );

          ctx.outcome.kind = "return";

          return { kind: "control", control: "break" };
        }
        ctx.state.keptSession = retained.session && {
          ...retained.session,
          checkpointOnComplete: ctx.args.checkpointOnComplete,
        };
      } else if (completedAction.result.ok && ctx.args.checkpointOnComplete) {
        const session = await recoverCheckpointablePromptSession(
          db,
          await ensureExecution(),
          completedAction.commandId,
          { nodeAttemptId, promptOrdinal: completedAction.promptOrdinal },
        );

        if (ctx.repairLoopActive) {
          ctx.state.keptSession = session;
        } else {
          await releaseKeptSession(
            session,
            { runId: ctx.runId, nodeId: node.id, nodeAttemptId },
            opts.driver,
          );
        }
      } else {
        await closeAppliedFlowPromptSession(
          db,
          (await ensureExecution()).client,
          completedAction.commandId,
          opts.driver?.claim,
          opts.driver?.signal,
        );
      }
    }
    result = {
      ...completedAction.result,
      originalOutput: completedAction.originalOutput,
      appliedCommandId: completedAction.commandId,
    };
    ctx.state.activePromptOrdinal = completedAction.promptOrdinal;
    if (node.nodeType === "orchestrator" && !inheritedGateAction) {
      await observeCompletedChildLaunchPrompt(db, {
        parentRunId: ctx.runId,
        nodeAttemptId,
        promptOrdinal: completedAction.promptOrdinal,
      });
      result = await runOrchestratorStep(result, db, ctx.runId, log2);
    }
    ctx.state.repairDispatchedOnce = true;
    log2.info(
      {
        nodeId: node.id,
        nodeAttemptId,
        commandId: completedAction.commandId,
      },
      "node-action-completion-reused",
    );
  } else if (
    !ctx.state.repairDispatchedOnce &&
    reusesCompletedAttempt &&
    lastForNode
  ) {
    if (
      node.nodeType === "wait" &&
      !isCompanyFlowRun(loaded) &&
      loaded.run.autonomousCompletionGrant
    ) {
      await (await ensureExecution()).client.ensureWorkspace();
    }
    result = {
      ok: true,
      stdout: lastForNode.stdout ?? "",
      vars: lastForNode.vars,
      exitCode: lastForNode.exitCode ?? undefined,
      acpSessionId: lastForNode.acpSessionId ?? undefined,
    };
    ctx.state.repairDispatchedOnce = true;
  } else {
    const turnInputs = await resolveTurnExecutionInputs(ctx);

    if (turnInputs.kind === "control") return turnInputs;

    try {
      const usesManagedProvenance =
        worktreePath && (await hasManagedWorktreeProvenance(worktreePath));

      if (worktreePath && usesManagedProvenance) {
        await setWorktreeProvenanceNode({
          worktreePath,
          nodeId: node.id,
        });
      }
      try {
        const turnBindings = planReviewCaptureTarget
          ? planReviewOutputBindings({
              runId: ctx.runId,
              nodeAttemptId,
              assignmentId: (await ensureExecution()).client.assignment.id,
              promptOrdinal:
                ctx.state.repairPendingResume &&
                ctx.state.repairPendingResume.dispatchMode !== "live_reuse"
                  ? ctx.state.activePromptOrdinal
                  : 0,
            })
          : undefined;

        if (turnBindings) {
          ctx.state.planReviewBindings = turnBindings;
          planReviewState.bindings = turnBindings;
        }
        const currentExec = getExecution();

        result = await executeNodeAction(node, loaded, context, {
          graph,
          runtimeRoot,
          worktreePath,
          execution: currentExec ?? undefined,
          flowDriverClaim: opts.driver?.claim,
          signal: opts.driver?.signal,
          bindExecution: ensureExecution,
          rootDb,
          selectedPackageSkills: materialized?.selectedPackageSkills,
          packageSkillView: materialized?.packageSkillView,
          addressedPackageSkills: materialized?.addressedPackageSkills,
          capabilityProfilePath: materialized?.capabilityProfilePath,
          capabilityInstructionsPath: materialized?.capabilityInstructionsPath,
          capabilityContent: materialized?.capabilityContent,
          claudePermissions: materialized?.claudePermissions,
          adapterLaunch: materialized?.adapterLaunch,
          mcpServers: materialized?.mcpServers,
          prepareSessionCapabilities,
          profileDigest: materialized?.plan.profileDigest,
          enforcementProfile: materialized?.enforcementProfile,
          nodeAttemptId,
          nodeAttemptNumber,
          attempt: nodeAttemptNumber,
          resumeSessionId: turnInputs.resumeSessionId,
          sessionName: nodeSessionName,
          sessionExecutor: nodeExecutor,
          sessionRunner: nodeRunnerSnapshot,
          planReviewOutputBindings: ctx.state.planReviewBindings,
          ...(planReviewCaptureTarget && ctx.repairPolicy.enabled
            ? { sealMode: "report_all" as const }
            : {}),
          keepOpenForRepair:
            ctx.isRepairEligibleAiNode &&
            (ctx.repairPolicy.enabled ||
              ctx.state.repairPendingResume !== null),
          checkpointOnComplete: ctx.args.checkpointOnComplete,
          reuseKeptSession: turnInputs.reuseKept,
          repairPromptOverride: turnInputs.repairOverride,
          db,
        });
      } finally {
        if (worktreePath && usesManagedProvenance) {
          await clearWorktreeProvenanceNode(worktreePath);
        }
      }

      ctx.state.repairDispatchedOnce = true;

      // ADR-166 E-EH-11 (driver yield rule): a newer driver generation
      // owns this run — write NOTHING (no ledger, status, or projection)
      // and leave the traversal to the incarnation that fenced us.
      if (result.fenced) {
        ctx.state.keptSession = null;
        const currentExec = getExecution();

        log2.warn(
          {
            nodeId: node.id,
            nodeAttemptId,
            assignmentId: currentExec?.client.assignment.id,
            assignmentEpoch: currentExec?.client.assignment.epoch,
          },
          "driver-yielded",
        );
        ctx.outcome.kind = "return";

        return { kind: "control", control: "break" };
      }
      ctx.state.keptSession = result.keptSession ?? null;
    } catch (err) {
      if (err instanceof ProtectedFlowWorkloadRefused) throw err;
      const control = await handleNodeActionThrownError(ctx, err);

      return { kind: "control", control };
    }
  }

  // Local actions preceding an owned gate also need a durable boundary:
  // losing the gate's caller must not re-run an already finished command.
  if (
    opts.driver &&
    !completedAction &&
    (node.nodeType === "cli" || node.nodeType === "check")
  ) {
    result = await persistLocalActionCompletion({
      db,
      runId: ctx.runId,
      nodeAttemptId,
      node,
      result,
      runtimeRoot,
      projectSlug: loaded.projectSlug,
      attempt: nodeAttemptNumber,
    });
  }

  // M42 (ADR-114) / ADR-166 E-EH-07: refresh in-memory mirror only.
  if (result.acpSessionId && nodeSession) {
    nodeSession.acpSessionId = result.acpSessionId;
  }

  ctx.outcome.result = result;

  return { kind: "result", result };
}

export async function handleNonOkOrPausedRepairTurn(
  ctx: RepairLoopContext,
  result: NodeResult,
): Promise<RepairLoopStepControl | null> {
  if (
    result.needsInput ||
    result.errorCode === "STEP_CHECKPOINTED" ||
    (!result.ok && result.reason === "host_pressured")
  ) {
    await dropKeptSession(ctx);
    ctx.outcome.kind = "proceed_raw";

    return "break";
  }

  if (result.ok) return null;

  if (
    ctx.state.repairPendingResume?.dispatchMode === "live_reuse" &&
    (await commandFailedPreAcceptSessionLoss(
      ctx.args.db,
      ctx.runId,
      ctx.args.nodeAttemptId,
      ctx.state.repairPendingResume.promptOrdinal,
    ))
  ) {
    ctx.state.keptSession = null;
    const nextMode = nextFallbackModeFor(ctx, ctx.state.repairPendingResume);

    return handlePreAcceptSessionLossPromotion(
      ctx,
      ctx.state.repairPendingResume,
      nextMode,
      true,
      "session_not_found_pre_accept",
    );
  }

  // ADR-215: context_exhausted / max_output_tokens / protocol errors
  // never enter auto-repair; close any active repair record cleanly before
  // dropping the kept session so a fenced driver cannot tear down a takeover.
  if (ctx.state.currentOutputRepair) {
    const now = new Date();
    const isContextLimit =
      result.errorReason === "context_exhausted" ||
      result.errorReason === "max_output_tokens";
    const stopDisposition = isContextLimit ? "non_recoverable" : "failed";
    const stopReason =
      result.errorReason ?? result.errorCode ?? "turn_failed";

    await closeAndEmitRepairState(ctx, {
      status: "non_recoverable",
      disposition: stopReason,
      roundOutcome: "failed",
      now,
      commandId: result.appliedCommandId ?? null,
      maxTurns: ctx.state.currentOutputRepair.maxTurns,
      snapshotBase: ctx.state.currentOutputRepairSnapshot,
      clearTransientSnapshot: true,
      clearActionResume: ctx.state.repairPendingResume !== null,
      terminalEvent: {
        kind: "stopped",
        disposition: stopDisposition,
        reason: stopReason,
        logEvent: "output_repair.stopped",
      },
    });
  }
  await dropKeptSession(ctx);
  ctx.outcome.kind = "proceed_raw";

  return "break";
}

async function verifyDeclaredAiFilesAfterTurn(
  ctx: RepairLoopContext,
): Promise<
  | { kind: "fenced" }
  | {
      kind: "ok";
      deficiencies: OutputRepairDeficiencyInput[];
      preserved: RepairPreservedOutput[];
    }
> {
  const {
    loaded,
    node,
    db,
    rootDb,
    opts,
    getExecution,
    ensureExecution,
    nodeAttemptId,
    declaredAiFiles,
    log: log2,
  } = ctx.args;

  if (
    declaredAiFiles.length === 0 ||
    !ctx.isHostOwnedForRepair ||
    isCompanyFlowRun(loaded)
  ) {
    return { kind: "ok", deficiencies: [], preserved: [] };
  }

  const ws = loaded.workspace;

  if (
    !ws?.executionHostId ||
    !ws.executionWorkspaceId ||
    !ws.workspaceGeneration
  ) {
    return { kind: "ok", deficiencies: [], preserved: [] };
  }

  const priorMap = new Map(
    ctx.state.stagedVerifiedArtifacts.map((a) => [a.id, a]),
  );

  try {
    const boundExec = await ensureExecution();
    const verified = await dispatchAiWorkspaceVerification({
      db,
      rootDb,
      runId: ctx.runId,
      nodeId: node.id,
      nodeAttemptId,
      assignmentId: boundExec.client.assignment.id,
      assignmentEpoch: boundExec.client.assignment.epoch,
      mode: "verify",
      promptOrdinal: ctx.state.activePromptOrdinal,
      declared: declaredAiFiles,
      workspace: {
        ...ws,
        executionHostId: ws.executionHostId,
        executionWorkspaceId: ws.executionWorkspaceId,
        workspaceGeneration: ws.workspaceGeneration,
      },
      snapshot: ctx.state.currentOutputRepairSnapshot,
      priorCandidates: priorMap,
      driverClaim: ctx.repairDriverClaim,
      defaultHostTransport: opts.executionHosts?.transport,
    });

    ctx.state.currentOutputRepairSnapshot = verified.snapshot;
    const reconciled = reconcileArtifactCandidates({
      declared: declaredAiFiles,
      response: verified.response,
      priorCandidates: priorMap,
      round: ctx.state.currentOutputRepair?.usedTurns ?? 0,
      runId: ctx.runId,
      nodeAttemptId,
    });

    ctx.state.stagedVerifiedArtifacts = reconciled.verifiedArtifacts;

    return {
      kind: "ok",
      deficiencies: reconciled.deficiencies,
      preserved: reconciled.preservedOutputs,
    };
  } catch (error) {
    if (isProjectionTransactionUnavailable(error)) throw error;
    const reason = isMaisterError(error)
      ? refusalReason(error)
      : "verification_failed";

    // ADR-166 E-EH-11: a fenced driver MUST yield immediately with
    // zero Run/attempt/repair writes so it cannot corrupt the newer
    // driver generation.
    if (mustYieldWorkspaceVerification(error)) {
      ctx.state.keptSession = null;
      const currentExec = getExecution();

      log2.warn(
        {
          runId: ctx.runId,
          nodeId: node.id,
          nodeAttemptId,
          reason,
          assignmentId: currentExec?.client.assignment.id,
          assignmentEpoch: currentExec?.client.assignment.epoch,
        },
        "driver-yielded during post-turn output verification",
      );
      ctx.outcome.kind = "return";

      return { kind: "fenced" };
    }
    const unavailable =
      isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE";
    const rootUnverified = reason === "workspace_root_unverified";

    return {
      kind: "ok",
      deficiencies: [
        {
          code: unavailable
            ? "evidence_storage_unavailable"
            : rootUnverified
              ? "workspace_root_unverified"
              : "file_unreadable",
          summary: isMaisterError(error)
            ? error.message
            : "Host-authoritative output verification failed",
          errorCode: unavailable ? "EXECUTOR_UNAVAILABLE" : "PRECONDITION",
        },
      ],
      preserved: [],
    };
  }
}

async function authorizeNextRepairRound(
  ctx: RepairLoopContext,
  params: {
    result: NodeResult;
    evaluated: Awaited<ReturnType<typeof evaluateAiAttemptOutputs>>;
    origFailure: ReturnType<typeof toOriginalFailureSummary>;
    summaryMsg: string;
    snapshotBase: NodeAttemptOutputRepairSnapshot;
    effectiveMaxTurns: number;
    usedTurns: number;
    now: Date;
  },
): Promise<RepairLoopStepControl> {
  const {
    db,
    node,
    worktreePath,
    nodeAttemptId,
    getExecution,
    ensureExecution,
    declaredAiFiles,
  } = ctx.args;
  const {
    result,
    evaluated,
    origFailure,
    summaryMsg,
    snapshotBase,
    effectiveMaxTurns,
    usedTurns,
    now,
  } = params;

  const nextRound = usedTurns + 1;
  let attemptResolvedPrompt: string | null = null;

  if (ctx.repairPolicy.onSessionUnavailable === "new_session") {
    const [promptRow] = await db
      .select({ resolvedPrompt: nodeAttempts.resolvedPrompt })
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, nodeAttemptId))
      .limit(1);

    attemptResolvedPrompt = promptRow?.resolvedPrompt ?? null;
  }
  const assignmentId =
    getExecution()?.client.assignment.id ??
    (await ensureExecution()).client.assignment.id;
  const sourceBinding = await lookupSourceTurnBinding(db, {
    runId: ctx.runId,
    nodeAttemptId,
    assignmentId,
    promptOrdinal: ctx.state.activePromptOrdinal,
    fallbackCommandId: result.appliedCommandId ?? null,
    fallbackIncarnationId:
      ctx.state.keptSession?.incarnationId ??
      ctx.state.repairPendingResume?.sourceIncarnationId ??
      null,
  });

  if (!sourceBinding.commandId || !sourceBinding.incarnationId) {
    await closeRepairUnavailable(ctx, "source_binding_missing", now, origFailure);

    return "break";
  }

  const built = buildCorrectivePrompt({
    attemptId: nodeAttemptId,
    nodeId: node.id,
    round: nextRound,
    maxTurns: effectiveMaxTurns,
    deficiencies: evaluated.classified.deficiencies,
    preservedOutputs: evaluated.preservedOutputs,
    expectedContract: evaluated.expectedContract,
    includeFallbackRecap:
      ctx.repairPolicy.onSessionUnavailable === "new_session",
    resolvedPrompt: attemptResolvedPrompt,
    hostPaths: worktreePath ? [worktreePath] : undefined,
  });
  const pendingPrompt = {
    round: nextRound,
    deltaText: built.deltaText,
    deltaSha256: built.deltaSha256,
    ...(built.fallbackText && built.fallbackSha256
      ? {
          fallbackText: built.fallbackText,
          fallbackSha256: built.fallbackSha256,
        }
      : {}),
  };
  const auth = await db.transaction((tx: Db) =>
    authorizeOutputRepair(tx, {
      runId: ctx.runId,
      assignmentId,
      nodeAttemptId,
      expectedPromptOrdinal: ctx.state.activePromptOrdinal,
      expectedUsedTurns: usedTurns,
      maxTurns: effectiveMaxTurns,
      sourceCommandId: sourceBinding.commandId!,
      sourceIncarnationId: sourceBinding.incarnationId!,
      resumeSessionId:
        result.acpSessionId ?? sourceBinding.acpSessionId ?? "",
      hasLiveHostSession: ctx.state.keptSession !== null,
      adapterSupportsResume: ctx.adapterSupportsRepairResume,
      onSessionUnavailable: ctx.repairPolicy.onSessionUnavailable,
      originalFailure: origFailure,
      deficiencies: evaluated.classified.deficiencies,
      truncated: evaluated.truncated || built.truncated,
      ...(declaredAiFiles.length > 0
        ? { verifiedArtifacts: ctx.state.stagedVerifiedArtifacts }
        : {}),
      pendingPrompt,
      driverClaim: ctx.repairDriverClaim,
      now,
    }),
  );

  if (auth.outcome === "authorized") {
    if (auth.dispatchMode !== "live_reuse") {
      await dropKeptSession(ctx);
    }
    await emitOutputRepairStreamEvent(
      db,
      ctx.runId,
      `output-repair:${nodeAttemptId}:started:${auth.round}`,
      "node.output_repair.started",
      {
        runId: ctx.runId,
        nodeId: node.id,
        nodeAttemptId,
        round: auth.round,
        maxTurns: effectiveMaxTurns,
        promptOrdinal: auth.promptOrdinal,
        deficiencyCodes: evaluated.classified.deficiencyCodes,
        dispatchMode: auth.dispatchMode,
      },
    );
    ctx.state.repairPendingResume = auth.actionResume;
    ctx.state.activePromptOrdinal = auth.promptOrdinal;
    ctx.state.currentOutputRepair = auth.outputRepair;
    ctx.state.currentOutputRepairSnapshot = { ...snapshotBase, pendingPrompt };

    return "continue";
  }
  if (auth.outcome === "already_advanced") {
    const [latest] = await db
      .select({
        actionPromptOrdinal: nodeAttempts.actionPromptOrdinal,
        actionCompletion: nodeAttempts.actionCompletion,
        actionResume: nodeAttempts.actionResume,
        outputRepair: nodeAttempts.outputRepair,
        outputRepairSnapshot: nodeAttempts.outputRepairSnapshot,
      })
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, nodeAttemptId))
      .limit(1);

    if (
      latest?.actionResume?.kind === "output_repair" &&
      latest.actionResume.assignmentId === assignmentId &&
      latest.actionCompletion === null &&
      latest.outputRepairSnapshot?.pendingPrompt
    ) {
      ctx.state.repairPendingResume = latest.actionResume;
      ctx.state.activePromptOrdinal = latest.actionPromptOrdinal;
      ctx.state.currentOutputRepair = latest.outputRepair;
      ctx.state.currentOutputRepairSnapshot = latest.outputRepairSnapshot;

      return "continue";
    }
    ctx.state.keptSession = null;
    ctx.outcome.kind = "return";

    return "break";
  }
  if (auth.outcome === "stopped") {
    await closeRepairCancelled(ctx, auth.reason, now, {
      originalFailure: origFailure,
      snapshotBase,
    });

    return "break";
  }
  if (auth.outcome === "session_unavailable") {
    await closeRepairUnavailable(ctx, "session_unavailable", now, origFailure);

    return "break";
  }
  await handleRepairExhausted(
    ctx,
    evaluated,
    origFailure,
    summaryMsg,
    snapshotBase,
    now,
  );

  return "break";
}

export async function evaluateAndDecideRepairTurn(
  ctx: RepairLoopContext,
  result: NodeResult,
): Promise<RepairLoopStepControl> {
  const {
    loaded,
    node,
    db,
    rootDb,
    runtimeRoot,
    worktreePath,
    log: log2,
    opts,
    getExecution,
    ensureExecution,
    nodeAttemptId,
    nodeAttemptNumber,
    attemptCheckpointRef,
    planReviewCaptureTarget,
    basePlanReviewBindings,
    planReviewState,
  } = ctx.args;

  const fileCheck = await verifyDeclaredAiFilesAfterTurn(ctx);

  if (fileCheck.kind === "fenced") return "break";

  let fileExtraDeficiencies = fileCheck.deficiencies;
  let fileExtraPreserved = fileCheck.preserved;
  let planReviewExpected:
    { documentArtifactId: string; reviewArtifactId: string } | undefined;

  if (
    planReviewCaptureTarget &&
    (ctx.repairPolicy.enabled ||
      ctx.state.currentOutputRepair !== null ||
      ctx.initialRepairResume !== null) &&
    ctx.state.planReviewBindings &&
    basePlanReviewBindings
  ) {
    planReviewExpected = {
      documentArtifactId:
        planReviewCaptureTarget.settings.plan_document_artifact,
      reviewArtifactId: planReviewCaptureTarget.settings.plan_review_artifact,
    };
    const planReviewTransportForHost = opts.executionHosts?.transport
      ? async () => opts.executionHosts!.transport!
      : undefined;
    const currentExec = getExecution();
    const prEval = await evaluatePlanReviewOutputs({
      db,
      runId: ctx.runId,
      nodeId: node.id,
      nodeAttemptId,
      assignmentId:
        currentExec?.client.assignment.id ??
        loaded.run.executionAssignmentId ??
        undefined,
      bindings: ctx.state.planReviewBindings,
      baseBindings: basePlanReviewBindings,
      commandId: result.appliedCommandId ?? null,
      priorResolved: ctx.state.resolvedPlanReviewObjectIds,
      priorRounds: ctx.state.currentOutputRepair?.rounds,
      documentArtifactId: planReviewExpected.documentArtifactId,
      reviewArtifactId: planReviewExpected.reviewArtifactId,
      maxBytes: nodeOutputMaxBytes(),
      signal: opts.driver?.signal,
      transportForHost: planReviewTransportForHost,
    });

    ctx.state.resolvedPlanReviewObjectIds = prEval.resolvedObjectIds;
    planReviewState.resolvedObjectIds = prEval.resolvedObjectIds;
    fileExtraDeficiencies = [...fileExtraDeficiencies, ...prEval.deficiencies];
    fileExtraPreserved = [...fileExtraPreserved, ...prEval.preservedOutputs];
  }

  const evaluated = await evaluateAiAttemptOutputs({
    node,
    result,
    attempt: nodeAttemptNumber,
    nodeAttemptId,
    promptOrdinal: ctx.state.activePromptOrdinal,
    runId: ctx.runId,
    loaded,
    runtimeRoot,
    worktreePath,
    attemptCheckpointRef,
    execution: getExecution() ?? undefined,
    bindExecution: ensureExecution,
    driverClaim: opts.driver?.claim,
    signal: opts.driver?.signal,
    rootDb,
    db,
    priorRepair: ctx.state.currentOutputRepair,
    priorSnapshot: ctx.state.currentOutputRepairSnapshot,
    extraDeficiencies: fileExtraDeficiencies,
    extraPreservedOutputs: fileExtraPreserved,
    planReviewExpected,
  });

  ctx.outcome.structuredOutput = evaluated.structuredOutput;
  const now = new Date();
  const snapshotBase: NodeAttemptOutputRepairSnapshot = {
    schemaVersion: 1,
    validStructuredOutput: evaluated.retainedStructuredOutput,
    workspaceFileBaseline:
      ctx.state.currentOutputRepairSnapshot?.workspaceFileBaseline ?? null,
    pendingPrompt: ctx.state.currentOutputRepairSnapshot?.pendingPrompt ?? null,
    pendingVerification:
      ctx.state.currentOutputRepairSnapshot?.pendingVerification ?? null,
  };

  if (evaluated.classified.ok) {
    if (ctx.state.currentOutputRepair) {
      const { resolvedCodes } = diffRoundDeficiencyCodes(
        ctx.state.currentOutputRepair.rounds[
          ctx.state.currentOutputRepair.rounds.length - 1
        ],
        [],
      );

      await closeAndEmitRepairState(ctx, {
        status: "repaired",
        disposition: "repaired",
        roundOutcome: "repaired",
        now,
        commandId: result.appliedCommandId ?? null,
        resolvedCodes,
        remainingCodes: [],
        maxTurns: ctx.state.currentOutputRepair.maxTurns,
        snapshotBase,
        clearTransientSnapshot: true,
        clearActionResume: ctx.state.repairPendingResume !== null,
        emitRoundCompleted: true,
        terminalEvent: { kind: "resolved" },
      });
    } else if (
      ctx.state.currentOutputRepairSnapshot?.pendingPrompt ||
      ctx.state.currentOutputRepairSnapshot?.pendingVerification ||
      ctx.state.repairPendingResume
    ) {
      await persistOutputRepairState(db, {
        runId: ctx.runId,
        nodeAttemptId,
        outputRepairSnapshot: {
          ...snapshotBase,
          pendingPrompt: null,
          pendingVerification: null,
        },
        clearActionResume: ctx.state.repairPendingResume !== null,
        driverClaim: ctx.repairDriverClaim,
      });
    }
    const toRelease = ctx.state.keptSession;

    ctx.state.keptSession = null;
    await releaseKeptSession(
      toRelease,
      { runId: ctx.runId, nodeId: ctx.args.node.id, nodeAttemptId },
      opts.driver,
    );
    ctx.outcome.kind = "proceed_validated";

    return "break";
  }

  const origFailure =
    ctx.state.currentOutputRepair?.originalFailure ??
    toOriginalFailureSummary(evaluated.classified, now.toISOString());
  const summaryMsg = evaluated.classified.deficiencies
    .map((d) => `${d.code}: ${d.summary}`)
    .join("; ");

  if (!evaluated.classified.recoverable) {
    if (ctx.repairPolicy.enabled || ctx.state.currentOutputRepair !== null) {
      const { resolvedCodes, remainingCodes } = diffRoundDeficiencyCodes(
        ctx.state.currentOutputRepair?.rounds[
          ctx.state.currentOutputRepair.rounds.length - 1
        ],
        evaluated.classified.deficiencyCodes,
      );
      const nonRecoverableDisposition =
        evaluated.classified.deficiencies[0]?.code ?? "non_recoverable";

      await closeAndEmitRepairState(ctx, {
        status: "non_recoverable",
        disposition: nonRecoverableDisposition,
        roundOutcome:
          ctx.state.currentOutputRepair &&
          ctx.state.currentOutputRepair.rounds.length > 0
            ? "non_recoverable"
            : undefined,
        now,
        commandId: result.appliedCommandId ?? null,
        resolvedCodes,
        remainingCodes,
        originalFailure: origFailure,
        maxTurns: ctx.repairPolicy.maxTurns,
        snapshotBase,
        clearTransientSnapshot: true,
        clearActionResume: ctx.state.repairPendingResume !== null,
        emitRoundCompleted: true,
        terminalEvent: {
          kind: "stopped",
          disposition: "non_recoverable",
          reason: nonRecoverableDisposition,
          logEvent: "output_repair.non_recoverable",
          logReason: false,
          deficiencyCodes: evaluated.classified.deficiencyCodes,
        },
      });
    } else {
      log2.info(
        {
          runId: ctx.runId,
          nodeId: node.id,
          nodeAttemptId,
          deficiencyCodes: evaluated.classified.deficiencyCodes,
        },
        "output validation non_recoverable failure with output.repair disabled",
      );
    }
    await dropKeptSession(ctx);
    ctx.outcome.failureSite = "output_repair_non_recoverable";
    ctx.outcome.failureCode = (evaluated.classified.primaryErrorCode ??
      "CONFIG") as MaisterErrorCode;
    ctx.outcome.failureMessage = summaryMsg;
    ctx.outcome.kind = "fail_terminal";

    return "break";
  }

  // Close the just-finished repair round as still_deficient before deciding next step.
  const latestRound =
    ctx.state.currentOutputRepair?.rounds[
      ctx.state.currentOutputRepair.rounds.length - 1
    ];

  if (ctx.state.currentOutputRepair && latestRound && !latestRound.outcome) {
    const { resolvedCodes, remainingCodes } = diffRoundDeficiencyCodes(
      latestRound,
      evaluated.classified.deficiencyCodes,
    );
    const { closed: updated } = await closeAndEmitRepairState(ctx, {
      status: "running",
      roundOutcome: "still_deficient",
      now,
      commandId: result.appliedCommandId ?? null,
      resolvedCodes,
      remainingCodes,
      maxTurns: ctx.state.currentOutputRepair.maxTurns,
      snapshotBase,
      clearTransientSnapshot: false,
      clearActionResume: false,
      emitRoundCompleted: true,
    });

    ctx.state.currentOutputRepair = updated;
  } else if (
    evaluated.retainedStructuredOutput &&
    ctx.state.currentOutputRepairSnapshot?.validStructuredOutput
      ?.capturedAtOrdinal !==
      evaluated.retainedStructuredOutput.capturedAtOrdinal
  ) {
    await persistOutputRepairState(db, {
      runId: ctx.runId,
      nodeAttemptId,
      outputRepairSnapshot: snapshotBase,
      driverClaim: ctx.repairDriverClaim,
    });
  }
  ctx.state.currentOutputRepairSnapshot = snapshotBase;

  const effectiveMaxTurns = ctx.repairPolicy.enabled
    ? ctx.repairPolicy.maxTurns
    : (ctx.state.currentOutputRepair?.maxTurns ?? 0);
  const usedTurns = ctx.state.currentOutputRepair?.usedTurns ?? 0;

  if (!ctx.repairPolicy.enabled || usedTurns >= effectiveMaxTurns) {
    await handleRepairExhausted(
      ctx,
      evaluated,
      origFailure,
      summaryMsg,
      snapshotBase,
      now,
    );

    return "break";
  }

  return authorizeNextRepairRound(ctx, {
    result,
    evaluated,
    origFailure,
    summaryMsg,
    snapshotBase,
    effectiveMaxTurns,
    usedTurns,
    now,
  });
}
