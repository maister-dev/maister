import "server-only";

import type {
  NodeAttempt,
  NodeAttemptOutputContract,
  RunnerSnapshot,
} from "@/lib/db/schema";
import type { MaisterErrorCode } from "@/lib/errors";
import type { DeclaredAiWorkspaceFile } from "@/lib/execution-host/workspace-output-verification-control";
import type { ExecutionFlowContext } from "../../types";
import type {
  AgentExecution,
  AgentSessionCapabilities,
  KeptAgentSession,
  RepairPromptOverride,
} from "../../runner-agent";
import type { CompiledNode, FlowGraph } from "../compile";
import type { FlowOutputRepairResume } from "../action-resume";
import type { StructuredOutputOutcome } from "../node-output";
import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
  OutputDeficiencyCode,
  OutputRepairDeficiencyInput,
  OutputRepairRound,
  OutputRepairStatus,
} from "../output-repair";
import type {
  PlanReviewOutputBindings,
  ResolvedPlanReviewObjectIds,
} from "../plan-review-artifact";
import type { RepairPreservedOutput } from "../repair-feedback";
import type {
  Db,
  LoadedRun,
  LoadedRunSession,
  RunnerExecutor,
} from "../runner-core";

import { eq } from "drizzle-orm";

import { acpContextFailureReason } from "../../../../../runtime/acp-context-failure";
import { persistLocalActionCompletion } from "../action-completion";
import {
  authorizeOutputRepair,
  promoteRepairOrdinalOnPreAcceptSessionLoss,
} from "../action-resume";
import { resolveTransition } from "../compile";
import { isFlowDriverClaimLost } from "../driver-claim";
import { markNodeFailed } from "../ledger";
import {
  isAiOutputNodeType,
  resolveEffectiveRepairPolicy,
  toOriginalFailureSummary,
} from "../output-repair";
import {
  buildClosedRepairRecord,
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
  totalRepairDurationMs,
} from "../output-repair-runtime";
import { planReviewOutputBindings } from "../plan-review-artifact";
import { FlowPromptContinuationPending } from "../prompt-owner";
import { closeAppliedFlowPromptSession } from "../prompt-session-cleanup";
import { buildCorrectivePrompt } from "../repair-feedback";
import { asError, isCompanyFlowRun } from "../runner-core";
import { FlowWorkloadContinuationPending } from "../../addressed-workload";
import { releaseKeptSession } from "../../runner-agent";
import { ConsensusGenerationPending } from "../consensus/prompt-owner";

import { selectNextRepairFallbackMode } from "./graph-utils";
import { escalateAutoRetryExhaustion } from "./hitl";
import { executeNodeAction, runOrchestratorStep } from "./node-action";
import {
  graphLog,
  refusalReason,
  type AutoRetryDecision,
  type GatePermissionContinuation,
  type MaterializedNodeCapabilities,
  type NodeResult,
  type OutputRepairLoopOutcome,
  type OutputRepairLoopState,
  type PlanReviewCaptureTarget,
  type RunGraphOptions,
} from "./types";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { nodeAttempts } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError } from "@/lib/execution-host";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { isHostPressuredError } from "@/lib/execution-host/host-pressure";
import { latestVerifiedArtifactsMap } from "@/lib/execution-host/workspace-output-verification-control";
import {
  maxOutputRepairTurns,
  nodeOutputMaxBytes,
} from "@/lib/instance-config";
import { observeCompletedChildLaunchPrompt } from "@/lib/orchestrator/child-obligations";
import {
  clearWorktreeProvenanceNode,
  hasManagedWorktreeProvenance,
  setWorktreeProvenanceNode,
} from "@/lib/worktree-provenance";

export type OutputRepairPlanReviewState = {
  bindings: PlanReviewOutputBindings | undefined;
  resolvedObjectIds: ResolvedPlanReviewObjectIds;
};

export type ExecuteNodeWithOutputRepairArgs = {
  loaded: LoadedRun;
  graph: FlowGraph;
  node: CompiledNode;
  context: ExecutionFlowContext;
  db: Db;
  rootDb: Db;
  runtimeRoot: string;
  worktreePath: string | undefined;
  log: typeof graphLog;
  opts: RunGraphOptions;
  getExecution: () => AgentExecution | null;
  ensureExecution: () => Promise<AgentExecution>;
  materialized: MaterializedNodeCapabilities | undefined;
  prepareSessionCapabilities:
    (() => Promise<AgentSessionCapabilities>) | undefined;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  attemptCheckpointRef: string | null;
  attemptResumeSessionId: string | undefined;
  nodeSessionName: string;
  nodeSession: LoadedRunSession | undefined;
  nodeExecutor: RunnerExecutor;
  nodeRunnerSnapshot: RunnerSnapshot;
  resumingThisNode: boolean;
  reusesCompletedAttempt: boolean;
  lastForNode: NodeAttempt | undefined;
  completedAction: NodeAttempt["actionCompletion"];
  gatePermissionContinuation: GatePermissionContinuation;
  gateParentAttempt: NodeAttempt | undefined;
  declaredAiFiles: readonly DeclaredAiWorkspaceFile[];
  planReviewCaptureTarget: PlanReviewCaptureTarget | undefined;
  basePlanReviewBindings: PlanReviewOutputBindings | undefined;
  planReviewState: OutputRepairPlanReviewState;
  parkOrYield: (
    nodeAttemptId: string,
    commandId: string | null,
  ) => Promise<void>;
  recordActionFailure: (
    node: CompiledNode,
    nodeAttemptId: string,
    failure: Parameters<typeof markNodeFailed>[1],
    state: {
      nodeAttemptNumber: number;
      attemptCheckpointRef: string | null;
    },
  ) => Promise<AutoRetryDecision>;
  onAutoRetryScheduled: (nodeId: string) => void;
  onRequiresSynthesisRecovery: (required: boolean) => void;
  onFailTerminalOutputContract: (
    contract: NodeAttemptOutputContract | undefined,
  ) => void;
};

function isFencedOrContinuationPendingError(err: unknown): boolean {
  return (
    err instanceof FlowPromptContinuationPending ||
    err instanceof FlowWorkloadContinuationPending ||
    err instanceof ConsensusGenerationPending ||
    isProjectionTransactionUnavailable(err) ||
    isFlowDriverClaimLost(err) ||
    isFencedError(err)
  );
}

function attachSealedArtifacts(
  result: NodeResult | undefined,
  declaredAiFiles: readonly DeclaredAiWorkspaceFile[],
  stagedVerifiedArtifacts: OutputRepairLoopState["stagedVerifiedArtifacts"],
): NodeResult | undefined {
  if (
    declaredAiFiles.length > 0 &&
    stagedVerifiedArtifacts.length > 0 &&
    result
  ) {
    return {
      ...result,
      sealedArtifacts: stagedVerifiedArtifacts.map((art) => ({
        id: art.id,
        objectId: art.objectId,
        sha256: art.sha256,
        sizeBytes: art.sizeBytes,
      })),
    };
  }

  return result;
}

/**
 * ADR-252: Execute a graph node's action together with bounded same-attempt
 * output repair, host-authoritative file verification, Tier 1/2/3 recovery,
 * and structured diagnostic event emission.
 */
export async function executeNodeWithOutputRepair(
  args: ExecuteNodeWithOutputRepairArgs,
): Promise<OutputRepairLoopOutcome> {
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
    attemptCheckpointRef,
    attemptResumeSessionId,
    nodeSessionName,
    nodeSession,
    nodeExecutor,
    nodeRunnerSnapshot,
    resumingThisNode,
    reusesCompletedAttempt,
    lastForNode,
    completedAction,
    gatePermissionContinuation,
    gateParentAttempt,
    declaredAiFiles,
    planReviewCaptureTarget,
    basePlanReviewBindings,
    planReviewState,
    parkOrYield,
    recordActionFailure,
    onAutoRetryScheduled,
    onRequiresSynthesisRecovery,
    onFailTerminalOutputContract,
  } = args;

  const runId = loaded.run.id;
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
    aiFilesPromoted: false,
    resolvedPlanReviewObjectIds: planReviewState.resolvedObjectIds,
    planReviewBindings: planReviewState.bindings,
  };

  let result: NodeResult | undefined;
  let structuredOutput: StructuredOutputOutcome = { ok: true };
  const outcomeRef: { kind: OutputRepairLoopOutcome["kind"] } = {
    kind: "proceed",
  };
  let repairBreakPayload: Extract<OutputRepairLoopOutcome, { kind: "break" }> =
    {
      kind: "break",
      needsInput: false,
      failed: false,
    };
  let repairFailureSite = "output_repair_failed";
  let repairFailureCode: MaisterErrorCode = "CONFIG";
  let repairFailureMessage = "";

  const dropKeptSession = async (): Promise<void> => {
    const toClose = state.keptSession;

    state.keptSession = null;
    await releaseKeptSession(toClose, {
      runId,
      nodeId: node.id,
      nodeAttemptId,
    });
  };

  const closeAndEmitRepairState = async (params: {
    status: OutputRepairStatus;
    disposition?: string;
    roundOutcome?: OutputRepairRound["outcome"];
    now: Date;
    commandId?: string | null;
    resolvedCodes?: OutputDeficiencyCode[];
    remainingCodes?: OutputDeficiencyCode[];
    originalFailure?: ReturnType<typeof toOriginalFailureSummary>;
    maxTurns: number;
    snapshotBase: NodeAttemptOutputRepairSnapshot | null;
    clearTransientSnapshot: boolean;
    clearActionResume: boolean;
    catchFencedPersist?: boolean;
    emitRoundCompleted?: boolean;
    terminalEvent?:
      | { kind: "resolved" }
      | {
          kind: "stopped";
          disposition: string;
          reason: string;
          logEvent:
            | "output_repair.stopped"
            | "output_repair.non_recoverable"
            | "output_repair.exhausted";
          logReason?: boolean;
          deficiencyCodes?: OutputDeficiencyCode[];
        };
  }): Promise<{
    closed: NodeAttemptOutputRepair | null;
    fencedYielded: boolean;
  }> => {
    const closed = buildClosedRepairRecord({
      existing: state.currentOutputRepair,
      status: params.status,
      ...(params.disposition !== undefined
        ? { disposition: params.disposition }
        : {}),
      ...(params.roundOutcome !== undefined
        ? { roundOutcome: params.roundOutcome }
        : {}),
      completedAt: params.now,
      ...(params.commandId !== undefined
        ? { commandId: params.commandId }
        : {}),
      ...(params.resolvedCodes !== undefined
        ? { resolvedCodes: params.resolvedCodes }
        : {}),
      ...(params.remainingCodes !== undefined
        ? { remainingCodes: params.remainingCodes }
        : {}),
      ...(params.originalFailure !== undefined
        ? { originalFailure: params.originalFailure }
        : {}),
      maxTurns: params.maxTurns,
    });

    const snapshotToPersist = params.snapshotBase
      ? params.clearTransientSnapshot
        ? {
            ...params.snapshotBase,
            pendingPrompt: null,
            pendingVerification: null,
          }
        : params.snapshotBase
      : null;

    try {
      await persistOutputRepairState(db, {
        runId,
        nodeAttemptId,
        ...(closed ? { outputRepair: closed } : {}),
        outputRepairSnapshot: snapshotToPersist,
        ...(params.clearActionResume ? { clearActionResume: true } : {}),
        driverClaim: repairDriverClaim,
      });
    } catch (err) {
      if (
        params.catchFencedPersist &&
        (isFlowDriverClaimLost(err) || isFencedError(err))
      ) {
        state.keptSession = null;
        log2.warn(
          {
            runId,
            nodeId: node.id,
            nodeAttemptId,
            reason:
              params.terminalEvent?.kind === "stopped"
                ? params.terminalEvent.reason
                : params.disposition,
          },
          "driver-yielded while persisting stopped output repair",
        );

        return { closed: null, fencedYielded: true };
      }
      throw err;
    }

    if (params.emitRoundCompleted && closed && closed.rounds.length > 0) {
      const round = closed.rounds[closed.rounds.length - 1];

      if (round && round.outcome) {
        await emitOutputRepairStreamEvent(
          db,
          runId,
          `output-repair:${nodeAttemptId}:round:${round.round}`,
          "node.output_repair.round_completed",
          {
            runId,
            nodeId: node.id,
            nodeAttemptId,
            round: round.round,
            promptOrdinal: round.promptOrdinal,
            outcome: round.outcome,
            resolvedCodes: params.resolvedCodes ?? [],
            remainingCodes: params.remainingCodes ?? [],
            durationMs: round.durationMs ?? 0,
          },
        );
      }
    }

    if (params.terminalEvent?.kind === "resolved") {
      await emitOutputRepairStreamEvent(
        db,
        runId,
        `output-repair:${nodeAttemptId}:resolved`,
        "node.output_repair.resolved",
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          usedTurns: closed?.usedTurns ?? 0,
          totalDurationMs: totalRepairDurationMs(closed),
        },
      );
      log2.info(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          usedTurns: closed?.usedTurns ?? 0,
          durationMs: totalRepairDurationMs(closed),
          disposition: "repaired",
        },
        "output_repair.resolved",
      );
    } else if (params.terminalEvent?.kind === "stopped") {
      await emitOutputRepairStreamEvent(
        db,
        runId,
        `output-repair:${nodeAttemptId}:stopped`,
        "node.output_repair.stopped",
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          usedTurns: closed?.usedTurns ?? 0,
          disposition: params.terminalEvent.disposition,
          reason: params.terminalEvent.reason,
        },
      );
      log2.info(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          usedTurns: closed?.usedTurns ?? 0,
          durationMs: totalRepairDurationMs(closed),
          disposition: params.terminalEvent.disposition,
          ...(params.terminalEvent.logReason !== false
            ? { reason: params.terminalEvent.reason }
            : {}),
          ...(params.terminalEvent.deficiencyCodes !== undefined
            ? { deficiencyCodes: params.terminalEvent.deficiencyCodes }
            : {}),
        },
        params.terminalEvent.logEvent,
      );
    }

    return { closed, fencedYielded: false };
  };

  const closeRepairUnavailable = async (
    reason: string,
    now: Date,
    originalFailure?: ReturnType<typeof toOriginalFailureSummary>,
  ): Promise<void> => {
    await dropKeptSession();
    await closeAndEmitRepairState({
      status: "session_unavailable",
      disposition: reason,
      roundOutcome:
        state.currentOutputRepair && state.currentOutputRepair.rounds.length > 0
          ? "session_unavailable"
          : undefined,
      now,
      originalFailure,
      maxTurns: repairPolicy.maxTurns,
      snapshotBase: state.currentOutputRepairSnapshot,
      clearTransientSnapshot: true,
      clearActionResume: state.repairPendingResume !== null,
      terminalEvent: {
        kind: "stopped",
        disposition: "session_unavailable",
        reason,
        logEvent: "output_repair.stopped",
      },
    });
    repairFailureSite = "output_repair_session_unavailable";
    repairFailureCode = "PRECONDITION";
    repairFailureMessage = `output repair session unavailable (${reason})`;
    outcomeRef.kind = "fail_terminal";
  };

  const closeRepairCancelled = async (
    reason: string,
    now: Date,
    cancelOpts?: {
      originalFailure?: ReturnType<typeof toOriginalFailureSummary>;
      snapshotBase?: NodeAttemptOutputRepairSnapshot;
    },
  ): Promise<void> => {
    await dropKeptSession();
    const { fencedYielded } = await closeAndEmitRepairState({
      status: "cancelled",
      disposition: reason,
      roundOutcome:
        state.currentOutputRepair && state.currentOutputRepair.rounds.length > 0
          ? "cancelled"
          : undefined,
      now,
      originalFailure: cancelOpts?.originalFailure,
      maxTurns: repairPolicy.maxTurns,
      snapshotBase:
        cancelOpts?.snapshotBase ?? state.currentOutputRepairSnapshot,
      clearTransientSnapshot: true,
      clearActionResume: state.repairPendingResume !== null,
      catchFencedPersist: true,
      terminalEvent: {
        kind: "stopped",
        disposition: "cancelled",
        reason,
        logEvent: "output_repair.stopped",
      },
    });

    if (fencedYielded) {
      outcomeRef.kind = "return";

      return;
    }
    outcomeRef.kind = "return";
  };

  const tryPromotePreAcceptLoss = async (
    resume: FlowOutputRepairResume,
    nextMode: "session_resume" | "fresh_fallback",
    advanceOrdinal: boolean,
  ): Promise<
    | { outcome: "promoted" }
    | { outcome: "already_advanced" }
    | { outcome: "not_promotable"; reason: string }
  > => {
    const promoted = await db.transaction((tx: Db) =>
      promoteRepairOrdinalOnPreAcceptSessionLoss(tx, {
        runId,
        assignmentId: resume.assignmentId,
        nodeAttemptId,
        expectedPromptOrdinal: resume.promptOrdinal,
        nextDispatchMode: nextMode,
        advanceOrdinal,
        driverClaim: repairDriverClaim,
      }),
    );

    if (promoted.outcome === "promoted") {
      state.repairPendingResume = promoted.actionResume;
      state.activePromptOrdinal = promoted.promptOrdinal;
      const [refreshed] = await db
        .select({
          outputRepair: nodeAttempts.outputRepair,
          outputRepairSnapshot: nodeAttempts.outputRepairSnapshot,
        })
        .from(nodeAttempts)
        .where(eq(nodeAttempts.id, nodeAttemptId))
        .limit(1);

      if (refreshed?.outputRepair) {
        state.currentOutputRepair = refreshed.outputRepair;
      }
      if (refreshed?.outputRepairSnapshot) {
        state.currentOutputRepairSnapshot = refreshed.outputRepairSnapshot;
      }
      log2.debug(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          promptOrdinal: promoted.promptOrdinal,
          nextDispatchMode: promoted.dispatchMode,
        },
        "output repair dispatch mode promoted after pre-accept session loss",
      );

      return { outcome: "promoted" };
    }
    if (promoted.outcome === "already_advanced") {
      return { outcome: "already_advanced" };
    }

    return { outcome: "not_promotable", reason: promoted.reason };
  };

  const handlePreAcceptSessionLossPromotion = async (
    resume: FlowOutputRepairResume,
    nextMode: "session_resume" | "fresh_fallback" | null,
    advanceOrdinal: boolean,
    unavailableReason: string,
  ): Promise<"continue" | "break"> => {
    if (nextMode) {
      const promo = await tryPromotePreAcceptLoss(
        resume,
        nextMode,
        advanceOrdinal,
      );

      if (promo.outcome === "promoted") return "continue";
      if (promo.outcome === "already_advanced") {
        outcomeRef.kind = "return";

        return "break";
      }
      if (promo.reason === "cancelled") {
        await closeRepairCancelled(promo.reason, new Date());

        return "break";
      }
      if (promo.reason === "accepted_or_unknown") {
        log2.warn(
          {
            runId,
            nodeId: node.id,
            nodeAttemptId,
            promptOrdinal: resume.promptOrdinal,
            nextMode,
          },
          "output repair pre-accept promotion refused because command is accepted or unknown — yielding for reattach",
        );
        throw new FlowPromptContinuationPending(
          null,
          new Error(
            `output repair pre-accept promotion refused (${promo.reason})`,
          ),
        );
      }
    }
    await closeRepairUnavailable(unavailableReason, new Date());

    return "break";
  };

  const nextFallbackModeFor = (
    resume: FlowOutputRepairResume,
  ): "session_resume" | "fresh_fallback" | null =>
    selectNextRepairFallbackMode({
      dispatchMode: resume.dispatchMode,
      adapterSupportsRepairResume,
      resumeSessionId: resume.resumeSessionId,
      onSessionUnavailable: resume.onSessionUnavailable,
      fallbackPromptSha256: resume.fallbackPromptSha256,
    });

  const handleRepairExhausted = async (
    evaluated: Awaited<ReturnType<typeof evaluateAiAttemptOutputs>>,
    origFailure: ReturnType<typeof toOriginalFailureSummary>,
    summaryMsg: string,
    snapshotBase: NodeAttemptOutputRepairSnapshot,
    now: Date,
  ): Promise<void> => {
    await dropKeptSession();
    const shouldCloseRecord =
      repairPolicy.enabled || state.currentOutputRepair !== null;
    let closed: NodeAttemptOutputRepair | null = null;

    if (shouldCloseRecord) {
      ({ closed } = await closeAndEmitRepairState({
        status: "exhausted",
        disposition: "exhausted",
        now,
        originalFailure: origFailure,
        maxTurns: repairPolicy.maxTurns,
        snapshotBase,
        clearTransientSnapshot: true,
        clearActionResume: state.repairPendingResume !== null,
        terminalEvent: {
          kind: "stopped",
          disposition: "exhausted",
          reason: "budget_exhausted",
          logEvent: "output_repair.exhausted",
          logReason: false,
        },
      }));
    } else if (state.currentOutputRepairSnapshot || state.repairPendingResume) {
      await persistOutputRepairState(db, {
        runId,
        nodeAttemptId,
        outputRepairSnapshot: {
          ...snapshotBase,
          pendingPrompt: null,
          pendingVerification: null,
        },
        clearActionResume: state.repairPendingResume !== null,
        driverClaim: repairDriverClaim,
      });
    }

    const onMismatch = node.output?.result?.on_mismatch;
    // ADR-252 (AOR-01): when output.repair is disabled/omitted on a node
    // that also declares output.changes or AI produces[].path, preserve
    // legacy output.result.on_mismatch routing (including "retry").
    const canRouteLegacyOnMismatch =
      !repairPolicy.enabled &&
      state.currentOutputRepair === null &&
      !evaluated.structuredOutput.ok &&
      onMismatch !== undefined &&
      node.rework !== undefined &&
      (onMismatch === "retry" ||
        (resolveTransition(node, onMismatch) !== undefined &&
          resolveTransition(node, onMismatch) !== node.id));
    const canRouteOnMismatch =
      canRouteLegacyOnMismatch ||
      (repairPolicy.onExhaustion === "on_mismatch" &&
        onMismatch !== undefined &&
        onMismatch !== "retry" &&
        node.rework !== undefined &&
        resolveTransition(node, onMismatch) !== undefined &&
        resolveTransition(node, onMismatch) !== node.id);

    if (canRouteOnMismatch) {
      structuredOutput = canRouteLegacyOnMismatch
        ? evaluated.structuredOutput
        : { ok: false, reason: summaryMsg };
      outcomeRef.kind = "on_mismatch";
    } else {
      repairFailureSite =
        closed !== null ? "output_repair_exhausted" : "output_contract_failed";
      repairFailureCode = (evaluated.classified.primaryErrorCode ??
        "CONFIG") as MaisterErrorCode;
      repairFailureMessage = summaryMsg;
      outcomeRef.kind = "fail_terminal";
    }
  };

  // ADR-252 (T20, AOV-05, EDGE-AOV-05): fail closed on legacy non-host_owned
  // workspaces for AI produces[].path (zero Web fs reads), and capture the
  // host-authoritative baseline strictly BEFORE turn 0 starts.
  if (declaredAiFiles.length > 0) {
    const ws = !isCompanyFlowRun(loaded) ? loaded.workspace : null;

    if (
      !isHostOwnedForRepair ||
      !ws ||
      !ws.executionHostId ||
      !ws.executionWorkspaceId ||
      !ws.workspaceGeneration
    ) {
      const msg =
        "Declared AI output.produces[].path requires a host-owned execution workspace (workspace_host_owned_required)";

      log2.error(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          errorCode: "workspace_host_owned_required",
        },
        "ai declared output verification refused — non-host_owned workspace",
      );
      await markNodeFailed(
        nodeAttemptId,
        { errorCode: "PRECONDITION", stdout: msg },
        db,
      );

      return {
        kind: "break",
        needsInput: false,
        failed: true,
        errorCode: "PRECONDITION",
        errorReason: "workspace_host_owned_required",
      };
    }
    const canCaptureBaseline =
      state.currentOutputRepairSnapshot?.workspaceFileBaseline == null &&
      (!resumingThisNode ||
        (state.activePromptOrdinal === 0 &&
          !completedAction &&
          !state.repairPendingResume));

    if (canCaptureBaseline) {
      try {
        const boundExec = await ensureExecution();
        const base = await dispatchAiWorkspaceVerification({
          db,
          rootDb,
          runId,
          nodeId: node.id,
          nodeAttemptId,
          assignmentId: boundExec.client.assignment.id,
          assignmentEpoch: boundExec.client.assignment.epoch,
          mode: "baseline",
          promptOrdinal: 0,
          declared: declaredAiFiles,
          workspace: {
            ...ws,
            executionHostId: ws.executionHostId,
            executionWorkspaceId: ws.executionWorkspaceId,
            workspaceGeneration: ws.workspaceGeneration,
          },
          snapshot: state.currentOutputRepairSnapshot,
          priorCandidates: new Map(),
          driverClaim: repairDriverClaim,
          defaultHostTransport: opts.executionHosts?.transport,
        });

        state.currentOutputRepairSnapshot = base.snapshot;
      } catch (error) {
        if (isFlowDriverClaimLost(error) || isFencedError(error)) {
          log2.warn(
            { runId, nodeId: node.id, nodeAttemptId },
            "baseline verification fenced — yielding",
          );

          return { kind: "return" };
        }
        const errCode: MaisterErrorCode = isMaisterError(error)
          ? error.code
          : "PRECONDITION";
        const errReason = isMaisterError(error)
          ? refusalReason(error)
          : "baseline_verification_failed";

        log2.error(
          {
            runId,
            nodeId: node.id,
            nodeAttemptId,
            errorCode: errCode,
            reason: errReason,
          },
          "ai declared output baseline capture failed",
        );
        await markNodeFailed(
          nodeAttemptId,
          {
            errorCode: errCode,
            stdout: isMaisterError(error)
              ? error.message
              : "Workspace output baseline verification failed",
          },
          db,
        );

        return {
          kind: "break",
          needsInput: false,
          failed: true,
          errorCode: errCode,
          errorReason: errReason,
        };
      }
    }
  }

  try {
    repairTurnLoop: for (;;) {
      if (!state.repairDispatchedOnce && completedAction) {
        const inheritedGateAction =
          gatePermissionContinuation !== null &&
          nodeAttemptId === gateParentAttempt?.id;

        if (completedAction.commandId && !inheritedGateAction) {
          await closeAppliedFlowPromptSession(
            db,
            (await ensureExecution()).client,
            completedAction.commandId,
          );
        }
        result = {
          ...completedAction.result,
          originalOutput: completedAction.originalOutput,
          appliedCommandId: completedAction.commandId,
        };
        state.activePromptOrdinal = completedAction.promptOrdinal;
        if (node.nodeType === "orchestrator" && !inheritedGateAction) {
          await observeCompletedChildLaunchPrompt(db, {
            parentRunId: runId,
            nodeAttemptId,
            promptOrdinal: completedAction.promptOrdinal,
          });
          result = await runOrchestratorStep(result, db, runId, log2);
        }
        state.repairDispatchedOnce = true;
        log2.info(
          {
            nodeId: node.id,
            nodeAttemptId,
            commandId: completedAction.commandId,
          },
          "node-action-completion-reused",
        );
      } else if (
        !state.repairDispatchedOnce &&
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
        state.repairDispatchedOnce = true;
      } else {
        let turnReuseKept: KeptAgentSession | undefined;
        let turnRepairOverride: RepairPromptOverride | undefined;
        let turnResumeSessionId = attemptResumeSessionId;

        if (state.repairPendingResume) {
          const pendingPrompt =
            state.currentOutputRepairSnapshot?.pendingPrompt;

          if (!pendingPrompt) {
            throw new MaisterError(
              "CRASH",
              `output_repair pendingPrompt missing for attempt ${nodeAttemptId}`,
            );
          }
          if (state.repairPendingResume.dispatchMode === "live_reuse") {
            if (!state.keptSession) {
              const boundExec = await ensureExecution();

              state.keptSession = await recoverKeptSessionForIncarnation(db, {
                runId,
                assignmentId: state.repairPendingResume.assignmentId,
                sourceIncarnationId:
                  state.repairPendingResume.sourceIncarnationId,
                sourceCommandId: state.repairPendingResume.sourceCommandId,
                requireConfirmedTeardown: isHostOwnedForRepair,
                execution: boundExec,
              });
            }
            if (!state.keptSession) {
              // ADR-252 (S24): if an execution_commands row for this ordinal
              // already exists and was NOT proved pre-accept failed (e.g.
              // accepted/applied/unknown before Web restart), proceed into
              // executeNodeAction so reattachNodePrompt can settle it.
              const mustReattach = await promptCommandRequiresReattach(
                db,
                runId,
                nodeAttemptId,
                state.repairPendingResume.promptOrdinal,
              );

              if (mustReattach) {
                log2.debug(
                  {
                    runId,
                    nodeId: node.id,
                    nodeAttemptId,
                    promptOrdinal: state.repairPendingResume.promptOrdinal,
                  },
                  "output repair live_reuse command already exists — reattaching instead of failing",
                );
                turnResumeSessionId = undefined;
                turnRepairOverride = {
                  text: pendingPrompt.deltaText,
                  sha256: pendingPrompt.deltaSha256,
                  round: state.repairPendingResume.round,
                  dispatchMode: "live_reuse",
                };
              } else {
                const nextMode = nextFallbackModeFor(state.repairPendingResume);
                const disposition = await handlePreAcceptSessionLossPromotion(
                  state.repairPendingResume,
                  nextMode,
                  true,
                  "source_session_exited",
                );

                if (disposition === "continue") continue repairTurnLoop;
                break repairTurnLoop;
              }
            } else {
              turnReuseKept = state.keptSession;
              turnResumeSessionId = undefined;
              turnRepairOverride = {
                text: pendingPrompt.deltaText,
                sha256: pendingPrompt.deltaSha256,
                round: state.repairPendingResume.round,
                dispatchMode: "live_reuse",
              };
            }
          } else if (
            state.repairPendingResume.dispatchMode === "session_resume"
          ) {
            await dropKeptSession();
            turnResumeSessionId = state.repairPendingResume.resumeSessionId;
            turnRepairOverride = {
              text: pendingPrompt.deltaText,
              sha256: pendingPrompt.deltaSha256,
              round: state.repairPendingResume.round,
              dispatchMode: "session_resume",
            };
          } else {
            await dropKeptSession();
            turnResumeSessionId = undefined;
            turnRepairOverride = {
              text: pendingPrompt.fallbackText ?? pendingPrompt.deltaText,
              sha256: pendingPrompt.fallbackSha256 ?? pendingPrompt.deltaSha256,
              round: state.repairPendingResume.round,
              dispatchMode: "fresh_fallback",
            };
          }
        }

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
                  runId,
                  nodeAttemptId,
                  assignmentId: (await ensureExecution()).client.assignment.id,
                  promptOrdinal:
                    state.repairPendingResume &&
                    state.repairPendingResume.dispatchMode !== "live_reuse"
                      ? state.activePromptOrdinal
                      : 0,
                })
              : undefined;

            if (turnBindings) {
              state.planReviewBindings = turnBindings;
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
              packageSkillView: materialized?.packageSkillView,
              addressedPackageSkills: materialized?.addressedPackageSkills,
              capabilityProfilePath: materialized?.capabilityProfilePath,
              capabilityInstructionsPath:
                materialized?.capabilityInstructionsPath,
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
              resumeSessionId: turnResumeSessionId,
              sessionName: nodeSessionName,
              sessionExecutor: nodeExecutor,
              sessionRunner: nodeRunnerSnapshot,
              planReviewOutputBindings: state.planReviewBindings,
              ...(planReviewCaptureTarget && repairPolicy.enabled
                ? { sealMode: "report_all" as const }
                : {}),
              keepOpenForRepair:
                isRepairEligibleAiNode &&
                (repairPolicy.enabled || state.repairPendingResume !== null),
              reuseKeptSession: turnReuseKept,
              repairPromptOverride: turnRepairOverride,
              db,
            });
          } finally {
            if (worktreePath && usesManagedProvenance) {
              await clearWorktreeProvenanceNode(worktreePath);
            }
          }

          state.repairDispatchedOnce = true;

          // ADR-166 E-EH-11 (driver yield rule): a newer driver generation
          // owns this run — write NOTHING (no ledger, status, or projection)
          // and leave the traversal to the incarnation that fenced us.
          if (result.fenced) {
            state.keptSession = null;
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
            outcomeRef.kind = "return";
            break repairTurnLoop;
          }
          state.keptSession = result.keptSession ?? null;
        } catch (err) {
          if (
            state.repairPendingResume?.dispatchMode === "live_reuse" &&
            isPreAcceptSessionLossError(err)
          ) {
            state.keptSession = null;
            const nextMode = nextFallbackModeFor(state.repairPendingResume);
            const disposition = await handlePreAcceptSessionLossPromotion(
              state.repairPendingResume,
              nextMode,
              true,
              "session_not_found_pre_accept",
            );

            if (disposition === "continue") continue repairTurnLoop;
            break repairTurnLoop;
          }
          if (
            state.repairPendingResume?.dispatchMode === "session_resume" &&
            isMaisterError(err) &&
            err.code === "CHECKPOINT"
          ) {
            state.keptSession = null;
            const checkpointNextMode = nextFallbackModeFor(
              state.repairPendingResume,
            );
            const disposition = await handlePreAcceptSessionLossPromotion(
              state.repairPendingResume,
              checkpointNextMode,
              true,
              "checkpoint_resume_failed",
            );

            if (disposition === "continue") continue repairTurnLoop;
            break repairTurnLoop;
          }

          if (
            err instanceof FlowPromptContinuationPending ||
            err instanceof FlowWorkloadContinuationPending ||
            err instanceof ConsensusGenerationPending ||
            isProjectionTransactionUnavailable(err) ||
            isFlowDriverClaimLost(err)
          ) {
            state.keptSession = null;
            throw err;
          }
          if (isFencedError(err)) {
            state.keptSession = null;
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
            outcomeRef.kind = "return";
            break repairTurnLoop;
          }

          await dropKeptSession();
          // ADR-183 D-M1: the host refused this node's create or first prompt
          // because its outbox is behind. The node parks, it has not failed;
          // its durable evidence is the refused command on this assignment.
          if (isHostPressuredError(err)) {
            await parkOrYield(nodeAttemptId, null);
            repairBreakPayload = {
              kind: "break",
              needsInput: true,
              failed: false,
            };
            outcomeRef.kind = "break";
            break repairTurnLoop;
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
            outcomeRef.kind = "continue";
            break repairTurnLoop;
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
            repairBreakPayload = {
              kind: "break",
              needsInput: true,
              failed: false,
            };
            outcomeRef.kind = "break";
            break repairTurnLoop;
          }
          repairBreakPayload = {
            kind: "break",
            needsInput: false,
            failed: true,
            errorCode: e.code,
            errorReason: refusalReason(e),
          };
          outcomeRef.kind = "break";
          break repairTurnLoop;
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
          runId,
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

      if (!repairLoopActive) {
        break repairTurnLoop;
      }

      if (
        result.needsInput ||
        result.errorCode === "STEP_CHECKPOINTED" ||
        (!result.ok && result.reason === "host_pressured")
      ) {
        await dropKeptSession();
        outcomeRef.kind = "proceed_raw";
        break repairTurnLoop;
      }

      if (!result.ok) {
        if (
          state.repairPendingResume?.dispatchMode === "live_reuse" &&
          (await commandFailedPreAcceptSessionLoss(
            db,
            runId,
            nodeAttemptId,
            state.repairPendingResume.promptOrdinal,
          ))
        ) {
          state.keptSession = null;
          const nextMode = nextFallbackModeFor(state.repairPendingResume);
          const disposition = await handlePreAcceptSessionLossPromotion(
            state.repairPendingResume,
            nextMode,
            true,
            "session_not_found_pre_accept",
          );

          if (disposition === "continue") continue repairTurnLoop;
          break repairTurnLoop;
        }
        await dropKeptSession();
        // ADR-215: context_exhausted / max_output_tokens / protocol errors
        // never enter auto-repair; close any active repair record cleanly.
        if (state.currentOutputRepair) {
          const now = new Date();
          const isContextLimit =
            result.errorReason === "context_exhausted" ||
            result.errorReason === "max_output_tokens";
          const stopDisposition = isContextLimit ? "non_recoverable" : "failed";
          const stopReason =
            result.errorReason ?? result.errorCode ?? "turn_failed";

          await closeAndEmitRepairState({
            status: "non_recoverable",
            disposition: stopReason,
            roundOutcome: "failed",
            now,
            commandId: result.appliedCommandId ?? null,
            maxTurns: state.currentOutputRepair.maxTurns,
            snapshotBase: state.currentOutputRepairSnapshot,
            clearTransientSnapshot: true,
            clearActionResume: state.repairPendingResume !== null,
            terminalEvent: {
              kind: "stopped",
              disposition: stopDisposition,
              reason: stopReason,
              logEvent: "output_repair.stopped",
            },
          });
        }
        outcomeRef.kind = "proceed_raw";
        break repairTurnLoop;
      }

      let fileExtraDeficiencies: OutputRepairDeficiencyInput[] = [];
      let fileExtraPreserved: RepairPreservedOutput[] = [];

      if (
        declaredAiFiles.length > 0 &&
        isHostOwnedForRepair &&
        !isCompanyFlowRun(loaded)
      ) {
        const ws = loaded.workspace;

        if (
          ws?.executionHostId &&
          ws.executionWorkspaceId &&
          ws.workspaceGeneration
        ) {
          const priorMap = new Map(
            state.stagedVerifiedArtifacts.map((a) => [a.id, a]),
          );

          try {
            const boundExec = await ensureExecution();
            const verified = await dispatchAiWorkspaceVerification({
              db,
              rootDb,
              runId,
              nodeId: node.id,
              nodeAttemptId,
              assignmentId: boundExec.client.assignment.id,
              assignmentEpoch: boundExec.client.assignment.epoch,
              mode: "verify",
              promptOrdinal: state.activePromptOrdinal,
              declared: declaredAiFiles,
              workspace: {
                ...ws,
                executionHostId: ws.executionHostId,
                executionWorkspaceId: ws.executionWorkspaceId,
                workspaceGeneration: ws.workspaceGeneration,
              },
              snapshot: state.currentOutputRepairSnapshot,
              priorCandidates: priorMap,
              driverClaim: repairDriverClaim,
              defaultHostTransport: opts.executionHosts?.transport,
            });

            state.currentOutputRepairSnapshot = verified.snapshot;
            const reconciled = reconcileArtifactCandidates({
              declared: declaredAiFiles,
              response: verified.response,
              priorCandidates: priorMap,
              round: state.currentOutputRepair?.usedTurns ?? 0,
              runId,
              nodeAttemptId,
            });

            state.stagedVerifiedArtifacts = reconciled.verifiedArtifacts;
            fileExtraDeficiencies = reconciled.deficiencies;
            fileExtraPreserved = reconciled.preservedOutputs;
          } catch (error) {
            const reason = isMaisterError(error)
              ? refusalReason(error)
              : "verification_failed";
            const fenced =
              isFencedError(error) ||
              reason === "stale_assignment_epoch" ||
              reason === "stale_workspace_claim" ||
              reason === "workspace_generation_mismatch";

            // ADR-166 E-EH-11: a fenced driver MUST yield immediately with
            // zero Run/attempt/repair writes so it cannot corrupt the newer
            // driver generation.
            if (isFlowDriverClaimLost(error) || fenced) {
              state.keptSession = null;
              const currentExec = getExecution();

              log2.warn(
                {
                  runId,
                  nodeId: node.id,
                  nodeAttemptId,
                  reason,
                  assignmentId: currentExec?.client.assignment.id,
                  assignmentEpoch: currentExec?.client.assignment.epoch,
                },
                "driver-yielded during post-turn output verification",
              );
              outcomeRef.kind = "return";
              break repairTurnLoop;
            }
            const unavailable =
              isMaisterError(error) && error.code === "EXECUTOR_UNAVAILABLE";
            const rootUnverified = reason === "workspace_root_unverified";

            fileExtraDeficiencies = [
              {
                code: unavailable
                  ? "evidence_storage_unavailable"
                  : rootUnverified
                    ? "workspace_root_unverified"
                    : "file_unreadable",
                summary: isMaisterError(error)
                  ? error.message
                  : "Host-authoritative output verification failed",
                errorCode: unavailable
                  ? "EXECUTOR_UNAVAILABLE"
                  : "PRECONDITION",
              },
            ];
          }
        }
      }

      let planReviewExpected:
        { documentArtifactId: string; reviewArtifactId: string } | undefined;

      if (
        planReviewCaptureTarget &&
        (repairPolicy.enabled ||
          state.currentOutputRepair !== null ||
          initialRepairResume !== null) &&
        state.planReviewBindings &&
        basePlanReviewBindings
      ) {
        planReviewExpected = {
          documentArtifactId:
            planReviewCaptureTarget.settings.plan_document_artifact,
          reviewArtifactId:
            planReviewCaptureTarget.settings.plan_review_artifact,
        };
        const planReviewTransportForHost = opts.executionHosts?.transport
          ? async () => opts.executionHosts!.transport!
          : undefined;
        const currentExec = getExecution();
        const prEval = await evaluatePlanReviewOutputs({
          db,
          runId,
          nodeId: node.id,
          nodeAttemptId,
          assignmentId:
            currentExec?.client.assignment.id ??
            loaded.run.executionAssignmentId ??
            undefined,
          bindings: state.planReviewBindings,
          baseBindings: basePlanReviewBindings,
          commandId: result.appliedCommandId ?? null,
          priorResolved: state.resolvedPlanReviewObjectIds,
          priorRounds: state.currentOutputRepair?.rounds,
          documentArtifactId: planReviewExpected.documentArtifactId,
          reviewArtifactId: planReviewExpected.reviewArtifactId,
          maxBytes: nodeOutputMaxBytes(),
          signal: opts.driver?.signal,
          transportForHost: planReviewTransportForHost,
        });

        state.resolvedPlanReviewObjectIds = prEval.resolvedObjectIds;
        planReviewState.resolvedObjectIds = prEval.resolvedObjectIds;
        fileExtraDeficiencies = [
          ...fileExtraDeficiencies,
          ...prEval.deficiencies,
        ];
        fileExtraPreserved = [
          ...fileExtraPreserved,
          ...prEval.preservedOutputs,
        ];
      }

      const evaluated = await evaluateAiAttemptOutputs({
        node,
        result,
        attempt: nodeAttemptNumber,
        nodeAttemptId,
        promptOrdinal: state.activePromptOrdinal,
        runId,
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
        priorRepair: state.currentOutputRepair,
        priorSnapshot: state.currentOutputRepairSnapshot,
        extraDeficiencies: fileExtraDeficiencies,
        extraPreservedOutputs: fileExtraPreserved,
        planReviewExpected,
      });

      structuredOutput = evaluated.structuredOutput;
      const now = new Date();
      const snapshotBase: NodeAttemptOutputRepairSnapshot = {
        schemaVersion: 1,
        validStructuredOutput: evaluated.retainedStructuredOutput,
        workspaceFileBaseline:
          state.currentOutputRepairSnapshot?.workspaceFileBaseline ?? null,
        pendingPrompt: state.currentOutputRepairSnapshot?.pendingPrompt ?? null,
        pendingVerification:
          state.currentOutputRepairSnapshot?.pendingVerification ?? null,
      };

      if (evaluated.classified.ok) {
        await dropKeptSession();
        if (state.currentOutputRepair) {
          const { resolvedCodes } = diffRoundDeficiencyCodes(
            state.currentOutputRepair.rounds[
              state.currentOutputRepair.rounds.length - 1
            ],
            [],
          );

          await closeAndEmitRepairState({
            status: "repaired",
            disposition: "repaired",
            roundOutcome: "repaired",
            now,
            commandId: result.appliedCommandId ?? null,
            resolvedCodes,
            remainingCodes: [],
            maxTurns: state.currentOutputRepair.maxTurns,
            snapshotBase,
            clearTransientSnapshot: true,
            clearActionResume: state.repairPendingResume !== null,
            emitRoundCompleted: true,
            terminalEvent: { kind: "resolved" },
          });
        } else if (
          state.currentOutputRepairSnapshot?.pendingPrompt ||
          state.currentOutputRepairSnapshot?.pendingVerification ||
          state.repairPendingResume
        ) {
          await persistOutputRepairState(db, {
            runId,
            nodeAttemptId,
            outputRepairSnapshot: {
              ...snapshotBase,
              pendingPrompt: null,
              pendingVerification: null,
            },
            clearActionResume: state.repairPendingResume !== null,
            driverClaim: repairDriverClaim,
          });
        }
        outcomeRef.kind = "proceed_validated";
        break repairTurnLoop;
      }

      const origFailure =
        state.currentOutputRepair?.originalFailure ??
        toOriginalFailureSummary(evaluated.classified, now.toISOString());
      const summaryMsg = evaluated.classified.deficiencies
        .map((d) => `${d.code}: ${d.summary}`)
        .join("; ");

      if (!evaluated.classified.recoverable) {
        await dropKeptSession();
        if (repairPolicy.enabled || state.currentOutputRepair !== null) {
          const { resolvedCodes, remainingCodes } = diffRoundDeficiencyCodes(
            state.currentOutputRepair?.rounds[
              state.currentOutputRepair.rounds.length - 1
            ],
            evaluated.classified.deficiencyCodes,
          );
          const nonRecoverableDisposition =
            evaluated.classified.deficiencies[0]?.code ?? "non_recoverable";

          await closeAndEmitRepairState({
            status: "non_recoverable",
            disposition: nonRecoverableDisposition,
            roundOutcome:
              state.currentOutputRepair &&
              state.currentOutputRepair.rounds.length > 0
                ? "non_recoverable"
                : undefined,
            now,
            commandId: result.appliedCommandId ?? null,
            resolvedCodes,
            remainingCodes,
            originalFailure: origFailure,
            maxTurns: repairPolicy.maxTurns,
            snapshotBase,
            clearTransientSnapshot: true,
            clearActionResume: state.repairPendingResume !== null,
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
              runId,
              nodeId: node.id,
              nodeAttemptId,
              deficiencyCodes: evaluated.classified.deficiencyCodes,
            },
            "output validation non_recoverable failure with output.repair disabled",
          );
        }
        repairFailureSite = "output_repair_non_recoverable";
        repairFailureCode = (evaluated.classified.primaryErrorCode ??
          "CONFIG") as MaisterErrorCode;
        repairFailureMessage = summaryMsg;
        outcomeRef.kind = "fail_terminal";
        break repairTurnLoop;
      }

      // Close the just-finished repair round as still_deficient before deciding next step.
      const latestRound =
        state.currentOutputRepair?.rounds[
          state.currentOutputRepair.rounds.length - 1
        ];

      if (state.currentOutputRepair && latestRound && !latestRound.outcome) {
        const { resolvedCodes, remainingCodes } = diffRoundDeficiencyCodes(
          latestRound,
          evaluated.classified.deficiencyCodes,
        );
        const { closed: updated } = await closeAndEmitRepairState({
          status: "running",
          roundOutcome: "still_deficient",
          now,
          commandId: result.appliedCommandId ?? null,
          resolvedCodes,
          remainingCodes,
          maxTurns: state.currentOutputRepair.maxTurns,
          snapshotBase,
          clearTransientSnapshot: false,
          clearActionResume: false,
          emitRoundCompleted: true,
        });

        state.currentOutputRepair = updated;
      } else if (
        evaluated.retainedStructuredOutput &&
        state.currentOutputRepairSnapshot?.validStructuredOutput
          ?.capturedAtOrdinal !==
          evaluated.retainedStructuredOutput.capturedAtOrdinal
      ) {
        await persistOutputRepairState(db, {
          runId,
          nodeAttemptId,
          outputRepairSnapshot: snapshotBase,
          driverClaim: repairDriverClaim,
        });
      }
      state.currentOutputRepairSnapshot = snapshotBase;

      const effectiveMaxTurns = repairPolicy.enabled
        ? repairPolicy.maxTurns
        : (state.currentOutputRepair?.maxTurns ?? 0);
      const usedTurns = state.currentOutputRepair?.usedTurns ?? 0;

      if (!repairPolicy.enabled || usedTurns >= effectiveMaxTurns) {
        await handleRepairExhausted(
          evaluated,
          origFailure,
          summaryMsg,
          snapshotBase,
          now,
        );
        break repairTurnLoop;
      }

      const nextRound = usedTurns + 1;
      let attemptResolvedPrompt: string | null = null;

      if (repairPolicy.onSessionUnavailable === "new_session") {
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
        runId,
        nodeAttemptId,
        assignmentId,
        promptOrdinal: state.activePromptOrdinal,
        fallbackCommandId: result.appliedCommandId ?? null,
        fallbackIncarnationId:
          state.keptSession?.incarnationId ??
          state.repairPendingResume?.sourceIncarnationId ??
          null,
      });

      if (!sourceBinding.commandId || !sourceBinding.incarnationId) {
        await closeRepairUnavailable(
          "source_binding_missing",
          now,
          origFailure,
        );
        break repairTurnLoop;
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
          repairPolicy.onSessionUnavailable === "new_session",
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
          runId,
          assignmentId,
          nodeAttemptId,
          expectedPromptOrdinal: state.activePromptOrdinal,
          expectedUsedTurns: usedTurns,
          maxTurns: effectiveMaxTurns,
          sourceCommandId: sourceBinding.commandId!,
          sourceIncarnationId: sourceBinding.incarnationId!,
          resumeSessionId:
            result?.acpSessionId ?? sourceBinding.acpSessionId ?? "",
          hasLiveHostSession: state.keptSession !== null,
          adapterSupportsResume: adapterSupportsRepairResume,
          onSessionUnavailable: repairPolicy.onSessionUnavailable,
          originalFailure: origFailure,
          deficiencies: evaluated.classified.deficiencies,
          truncated: evaluated.truncated || built.truncated,
          ...(declaredAiFiles.length > 0
            ? { verifiedArtifacts: state.stagedVerifiedArtifacts }
            : {}),
          pendingPrompt,
          driverClaim: repairDriverClaim,
          now,
        }),
      );

      if (auth.outcome === "authorized") {
        if (auth.dispatchMode !== "live_reuse") {
          await dropKeptSession();
        }
        await emitOutputRepairStreamEvent(
          db,
          runId,
          `output-repair:${nodeAttemptId}:started:${auth.round}`,
          "node.output_repair.started",
          {
            runId,
            nodeId: node.id,
            nodeAttemptId,
            round: auth.round,
            maxTurns: effectiveMaxTurns,
            promptOrdinal: auth.promptOrdinal,
            deficiencyCodes: evaluated.classified.deficiencyCodes,
            dispatchMode: auth.dispatchMode,
          },
        );
        state.repairPendingResume = auth.actionResume;
        state.activePromptOrdinal = auth.promptOrdinal;
        state.currentOutputRepair = auth.outputRepair;
        state.currentOutputRepairSnapshot = { ...snapshotBase, pendingPrompt };
        continue repairTurnLoop;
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
          state.repairPendingResume = latest.actionResume;
          state.activePromptOrdinal = latest.actionPromptOrdinal;
          state.currentOutputRepair = latest.outputRepair;
          state.currentOutputRepairSnapshot = latest.outputRepairSnapshot;
          continue repairTurnLoop;
        }
        state.keptSession = null;
        outcomeRef.kind = "return";
        break repairTurnLoop;
      }
      if (auth.outcome === "stopped") {
        await closeRepairCancelled(auth.reason, now, {
          originalFailure: origFailure,
          snapshotBase,
        });
        break repairTurnLoop;
      }
      if (auth.outcome === "session_unavailable") {
        await closeRepairUnavailable("session_unavailable", now, origFailure);
        break repairTurnLoop;
      }
      await handleRepairExhausted(
        evaluated,
        origFailure,
        summaryMsg,
        snapshotBase,
        now,
      );
      break repairTurnLoop;
    }
  } catch (err) {
    if (isFencedOrContinuationPendingError(err)) {
      state.keptSession = null;
    }
    throw err;
  } finally {
    await dropKeptSession();
  }

  result = attachSealedArtifacts(
    result,
    declaredAiFiles,
    state.stagedVerifiedArtifacts,
  );

  switch (outcomeRef.kind) {
    case "return":
      return { kind: "return" };
    case "continue":
      return { kind: "continue" };
    case "break":
      return repairBreakPayload;
    case "fail_terminal":
      onFailTerminalOutputContract(structuredOutput.contract);

      return {
        kind: "fail_terminal",
        result: result ?? { ok: true, stdout: "", vars: {} },
        failureSite: repairFailureSite,
        errorCode: repairFailureCode,
        message: repairFailureMessage,
        aiFilesPromoted: state.aiFilesPromoted,
      };
    case "proceed":
      return {
        kind: "proceed",
        result: result!,
        structuredOutput,
        aiFilesPromoted: state.aiFilesPromoted,
      };
    case "proceed_raw":
      return {
        kind: "proceed_raw",
        result: result!,
        structuredOutput,
        aiFilesPromoted: state.aiFilesPromoted,
      };
    case "proceed_validated":
      return {
        kind: "proceed_validated",
        result: result!,
        structuredOutput,
        aiFilesPromoted: state.aiFilesPromoted,
      };
    case "on_mismatch":
      return {
        kind: "on_mismatch",
        result: result!,
        structuredOutput,
        aiFilesPromoted: state.aiFilesPromoted,
      };
  }
}
