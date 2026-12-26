import "server-only";

import type { Db } from "@/lib/execution-host/db";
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
} from "../../runner-agent";
import type { CompiledNode, FlowGraph } from "../compile";
import type { FlowOutputRepairResume } from "../action-resume";
import type { StructuredOutputOutcome } from "../node-output";
import type {
  EffectiveOutputRepairPolicy,
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
  OutputDeficiencyCode,
  OutputRepairRound,
  OutputRepairStatus,
} from "../output-repair";
import type {
  PlanReviewOutputBindings,
  ResolvedPlanReviewObjectIds,
} from "../plan-review-artifact";
import type {
  LoadedRun,
  LoadedRunSession,
  RunnerExecutor,
} from "../runner-core";

import { eq } from "drizzle-orm";

import { promoteRepairOrdinalOnPreAcceptSessionLoss } from "../action-resume";
import { resolveTransition } from "../compile";
import { isFlowDriverClaimLost, type FlowDriverClaim } from "../driver-claim";
import { markNodeFailed } from "../ledger";
import { toOriginalFailureSummary } from "../output-repair";
import {
  buildClosedRepairRecord,
  dispatchAiWorkspaceVerification,
  emitOutputRepairStreamEvent,
  evaluateAiAttemptOutputs,
  persistOutputRepairState,
  totalRepairDurationMs,
} from "../output-repair-runtime";
import { FlowPromptContinuationPending } from "../prompt-owner";
import { isCompanyFlowRun } from "../runner-core";
import { FlowWorkloadContinuationPending } from "../../addressed-workload";
import { releaseKeptSession } from "../../runner-agent";
import { ConsensusGenerationPending } from "../consensus/prompt-owner";

import { selectNextRepairFallbackMode } from "./graph-utils";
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

import { nodeAttempts } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { isFencedError, isUnknownOutcome } from "@/lib/execution-host/deliverer-policy";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";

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
  checkpointOnComplete: boolean;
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

export type RepairLoopOutcomeState = {
  kind: OutputRepairLoopOutcome["kind"];
  result: NodeResult | undefined;
  structuredOutput: StructuredOutputOutcome;
  breakPayload: Extract<OutputRepairLoopOutcome, { kind: "break" }>;
  failureSite: string;
  failureCode: MaisterErrorCode;
  failureMessage: string;
};

export type RepairLoopContext = Readonly<{
  args: ExecuteNodeWithOutputRepairArgs;
  runId: string;
  isRepairEligibleAiNode: boolean;
  repairPolicy: EffectiveOutputRepairPolicy;
  initialRepairResume: FlowOutputRepairResume | null;
  repairLoopActive: boolean;
  adapterSupportsRepairResume: boolean;
  repairDriverClaim: Extract<FlowDriverClaim, { scope: "assignment" }> | undefined;
  isHostOwnedForRepair: boolean;
  state: OutputRepairLoopState;
  outcome: RepairLoopOutcomeState;
}>;

export function isFencedOrContinuationPendingError(err: unknown): boolean {
  return (
    err instanceof FlowPromptContinuationPending ||
    err instanceof FlowWorkloadContinuationPending ||
    err instanceof ConsensusGenerationPending ||
    isProjectionTransactionUnavailable(err) ||
    isFlowDriverClaimLost(err) ||
    isFencedError(err)
  );
}

export function attachSealedArtifacts(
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

export async function dropKeptSession(ctx: RepairLoopContext): Promise<void> {
  const toClose = ctx.state.keptSession;

  ctx.state.keptSession = null;
  if (!toClose) return;
  await releaseKeptSession(
    toClose,
    {
      runId: ctx.runId,
      nodeId: ctx.args.node.id,
      nodeAttemptId: ctx.args.nodeAttemptId,
    },
    { ...ctx.args.opts.driver, deleteOnly: true },
  );
}

export async function closeAndEmitRepairState(
  ctx: RepairLoopContext,
  params: {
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
  },
): Promise<{
  closed: NodeAttemptOutputRepair | null;
  fencedYielded: boolean;
}> {
  const { db, node, nodeAttemptId, log: log2 } = ctx.args;
  const closed = buildClosedRepairRecord({
    existing: ctx.state.currentOutputRepair,
    status: params.status,
    ...(params.disposition !== undefined
      ? { disposition: params.disposition }
      : {}),
    ...(params.roundOutcome !== undefined
      ? { roundOutcome: params.roundOutcome }
      : {}),
    completedAt: params.now,
    ...(params.commandId !== undefined ? { commandId: params.commandId } : {}),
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
      runId: ctx.runId,
      nodeAttemptId,
      ...(closed ? { outputRepair: closed } : {}),
      outputRepairSnapshot: snapshotToPersist,
      ...(params.clearActionResume ? { clearActionResume: true } : {}),
      driverClaim: ctx.repairDriverClaim,
    });
  } catch (err) {
    if (
      params.catchFencedPersist &&
      (isFlowDriverClaimLost(err) || isFencedError(err))
    ) {
      ctx.state.keptSession = null;
      log2.warn(
        {
          runId: ctx.runId,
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
        ctx.runId,
        `output-repair:${nodeAttemptId}:round:${round.round}`,
        "node.output_repair.round_completed",
        {
          runId: ctx.runId,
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
      ctx.runId,
      `output-repair:${nodeAttemptId}:resolved`,
      "node.output_repair.resolved",
      {
        runId: ctx.runId,
        nodeId: node.id,
        nodeAttemptId,
        usedTurns: closed?.usedTurns ?? 0,
        totalDurationMs: totalRepairDurationMs(closed),
      },
    );
    log2.info(
      {
        runId: ctx.runId,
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
      ctx.runId,
      `output-repair:${nodeAttemptId}:stopped`,
      "node.output_repair.stopped",
      {
        runId: ctx.runId,
        nodeId: node.id,
        nodeAttemptId,
        usedTurns: closed?.usedTurns ?? 0,
        disposition: params.terminalEvent.disposition,
        reason: params.terminalEvent.reason,
      },
    );
    log2.info(
      {
        runId: ctx.runId,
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
}

export async function closeRepairUnavailable(
  ctx: RepairLoopContext,
  reason: string,
  now: Date,
  originalFailure?: ReturnType<typeof toOriginalFailureSummary>,
): Promise<void> {
  await closeAndEmitRepairState(ctx, {
    status: "session_unavailable",
    disposition: reason,
    roundOutcome:
      ctx.state.currentOutputRepair &&
      ctx.state.currentOutputRepair.rounds.length > 0
        ? "session_unavailable"
        : undefined,
    now,
    originalFailure,
    maxTurns: ctx.repairPolicy.maxTurns,
    snapshotBase: ctx.state.currentOutputRepairSnapshot,
    clearTransientSnapshot: true,
    clearActionResume: ctx.state.repairPendingResume !== null,
    terminalEvent: {
      kind: "stopped",
      disposition: "session_unavailable",
      reason,
      logEvent: "output_repair.stopped",
    },
  });
  await dropKeptSession(ctx);
  ctx.outcome.failureSite = "output_repair_session_unavailable";
  ctx.outcome.failureCode = "PRECONDITION";
  ctx.outcome.failureMessage = `output repair session unavailable (${reason})`;
  ctx.outcome.kind = "fail_terminal";
}

export async function closeRepairCancelled(
  ctx: RepairLoopContext,
  reason: string,
  now: Date,
  cancelOpts?: {
    originalFailure?: ReturnType<typeof toOriginalFailureSummary>;
    snapshotBase?: NodeAttemptOutputRepairSnapshot;
  },
): Promise<void> {
  const { fencedYielded } = await closeAndEmitRepairState(ctx, {
    status: "cancelled",
    disposition: reason,
    roundOutcome:
      ctx.state.currentOutputRepair &&
      ctx.state.currentOutputRepair.rounds.length > 0
        ? "cancelled"
        : undefined,
    now,
    originalFailure: cancelOpts?.originalFailure,
    maxTurns: ctx.repairPolicy.maxTurns,
    snapshotBase:
      cancelOpts?.snapshotBase ?? ctx.state.currentOutputRepairSnapshot,
    clearTransientSnapshot: true,
    clearActionResume: ctx.state.repairPendingResume !== null,
    catchFencedPersist: true,
    terminalEvent: {
      kind: "stopped",
      disposition: "cancelled",
      reason,
      logEvent: "output_repair.stopped",
    },
  });

  if (!fencedYielded) {
    await dropKeptSession(ctx);
  }
  ctx.outcome.kind = "return";
}

async function tryPromotePreAcceptLoss(
  ctx: RepairLoopContext,
  resume: FlowOutputRepairResume,
  nextMode: "session_resume" | "fresh_fallback",
  advanceOrdinal: boolean,
): Promise<
  | { outcome: "promoted" }
  | { outcome: "already_advanced" }
  | { outcome: "not_promotable"; reason: string }
> {
  const { db, node, nodeAttemptId, log: log2 } = ctx.args;
  const promoted = await db.transaction((tx: Db) =>
    promoteRepairOrdinalOnPreAcceptSessionLoss(tx, {
      runId: ctx.runId,
      assignmentId: resume.assignmentId,
      nodeAttemptId,
      expectedPromptOrdinal: resume.promptOrdinal,
      nextDispatchMode: nextMode,
      advanceOrdinal,
      driverClaim: ctx.repairDriverClaim,
    }),
  );

  if (promoted.outcome === "promoted") {
    ctx.state.repairPendingResume = promoted.actionResume;
    ctx.state.activePromptOrdinal = promoted.promptOrdinal;
    const [refreshed] = await db
      .select({
        outputRepair: nodeAttempts.outputRepair,
        outputRepairSnapshot: nodeAttempts.outputRepairSnapshot,
      })
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, nodeAttemptId))
      .limit(1);

    if (refreshed?.outputRepair) {
      ctx.state.currentOutputRepair = refreshed.outputRepair;
    }
    if (refreshed?.outputRepairSnapshot) {
      ctx.state.currentOutputRepairSnapshot = refreshed.outputRepairSnapshot;
    }
    log2.debug(
      {
        runId: ctx.runId,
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
}

export async function handlePreAcceptSessionLossPromotion(
  ctx: RepairLoopContext,
  resume: FlowOutputRepairResume,
  nextMode: "session_resume" | "fresh_fallback" | null,
  advanceOrdinal: boolean,
  unavailableReason: string,
): Promise<"continue" | "break"> {
  if (nextMode) {
    const promo = await tryPromotePreAcceptLoss(
      ctx,
      resume,
      nextMode,
      advanceOrdinal,
    );

    if (promo.outcome === "promoted") return "continue";
    if (promo.outcome === "already_advanced") {
      ctx.outcome.kind = "return";

      return "break";
    }
    if (promo.reason === "cancelled") {
      await closeRepairCancelled(ctx, promo.reason, new Date());

      return "break";
    }
    if (promo.reason === "accepted_or_unknown") {
      ctx.args.log.warn(
        {
          runId: ctx.runId,
          nodeId: ctx.args.node.id,
          nodeAttemptId: ctx.args.nodeAttemptId,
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
  await closeRepairUnavailable(ctx, unavailableReason, new Date());

  return "break";
}

export function nextFallbackModeFor(
  ctx: RepairLoopContext,
  resume: FlowOutputRepairResume,
): "session_resume" | "fresh_fallback" | null {
  return selectNextRepairFallbackMode({
    dispatchMode: resume.dispatchMode,
    adapterSupportsRepairResume: ctx.adapterSupportsRepairResume,
    resumeSessionId: resume.resumeSessionId,
    onSessionUnavailable: resume.onSessionUnavailable,
    fallbackPromptSha256: resume.fallbackPromptSha256,
  });
}

export async function handleRepairExhausted(
  ctx: RepairLoopContext,
  evaluated: Awaited<ReturnType<typeof evaluateAiAttemptOutputs>>,
  origFailure: ReturnType<typeof toOriginalFailureSummary>,
  summaryMsg: string,
  snapshotBase: NodeAttemptOutputRepairSnapshot,
  now: Date,
): Promise<void> {
  const { db, node, nodeAttemptId } = ctx.args;
  const shouldCloseRecord =
    ctx.repairPolicy.enabled || ctx.state.currentOutputRepair !== null;
  let closed: NodeAttemptOutputRepair | null = null;

  if (shouldCloseRecord) {
    ({ closed } = await closeAndEmitRepairState(ctx, {
      status: "exhausted",
      disposition: "exhausted",
      now,
      originalFailure: origFailure,
      maxTurns: ctx.repairPolicy.maxTurns,
      snapshotBase,
      clearTransientSnapshot: true,
      clearActionResume: ctx.state.repairPendingResume !== null,
      terminalEvent: {
        kind: "stopped",
        disposition: "exhausted",
        reason: "budget_exhausted",
        logEvent: "output_repair.exhausted",
        logReason: false,
      },
    }));
  } else if (
    ctx.state.currentOutputRepairSnapshot ||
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

  await dropKeptSession(ctx);

  const onMismatch = node.output?.result?.on_mismatch;
  // ADR-252 (AOR-01): when output.repair is disabled/omitted on a node
  // that also declares output.changes or AI produces[].path, preserve
  // legacy output.result.on_mismatch routing (including "retry").
  const canRouteLegacyOnMismatch =
    !ctx.repairPolicy.enabled &&
    ctx.state.currentOutputRepair === null &&
    !evaluated.structuredOutput.ok &&
    onMismatch !== undefined &&
    node.rework !== undefined &&
    (onMismatch === "retry" ||
      (resolveTransition(node, onMismatch) !== undefined &&
        resolveTransition(node, onMismatch) !== node.id));
  const canRouteOnMismatch =
    canRouteLegacyOnMismatch ||
    (ctx.repairPolicy.onExhaustion === "on_mismatch" &&
      onMismatch !== undefined &&
      onMismatch !== "retry" &&
      node.rework !== undefined &&
      resolveTransition(node, onMismatch) !== undefined &&
      resolveTransition(node, onMismatch) !== node.id);

  if (canRouteOnMismatch) {
    ctx.outcome.structuredOutput = canRouteLegacyOnMismatch
      ? evaluated.structuredOutput
      : { ok: false, reason: summaryMsg };
    ctx.outcome.kind = "on_mismatch";
  } else {
    ctx.outcome.failureSite =
      closed !== null ? "output_repair_exhausted" : "output_contract_failed";
    ctx.outcome.failureCode = (evaluated.classified.primaryErrorCode ??
      "CONFIG") as MaisterErrorCode;
    ctx.outcome.failureMessage = summaryMsg;
    ctx.outcome.kind = "fail_terminal";
  }
}

/**
 * ADR-252 (T20, AOV-05, EDGE-AOV-05): fail closed on legacy non-host_owned
 * workspaces for AI produces[].path (zero Web fs reads), and capture the
 * host-authoritative baseline strictly BEFORE turn 0 starts.
 */
export function mustYieldWorkspaceVerification(error: unknown): boolean {
  if (isUnknownOutcome(error) || isFlowDriverClaimLost(error) || isFencedError(error)) return true;
  if (!isMaisterError(error)) return false;
  const reason = refusalReason(error);

  return (
    reason === "stale_assignment_epoch" ||
    reason === "stale_workspace_claim" ||
    reason === "workspace_generation_mismatch"
  );
}

export async function captureAiWorkspaceBaselineIfNeeded(
  ctx: RepairLoopContext,
): Promise<OutputRepairLoopOutcome | null> {
  const {
    loaded,
    node,
    db,
    rootDb,
    log: log2,
    opts,
    ensureExecution,
    nodeAttemptId,
    resumingThisNode,
    completedAction,
    declaredAiFiles,
  } = ctx.args;

  if (declaredAiFiles.length === 0) return null;

  const ws = !isCompanyFlowRun(loaded) ? loaded.workspace : null;

  if (
    !ctx.isHostOwnedForRepair ||
    !ws ||
    !ws.executionHostId ||
    !ws.executionWorkspaceId ||
    !ws.workspaceGeneration
  ) {
    const msg =
      "Declared AI output.produces[].path requires a host-owned execution workspace (workspace_host_owned_required)";

    log2.error(
      {
        runId: ctx.runId,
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
    ctx.state.currentOutputRepairSnapshot?.workspaceFileBaseline == null &&
    (!resumingThisNode ||
      (ctx.state.activePromptOrdinal === 0 &&
        !completedAction &&
        !ctx.state.repairPendingResume));

  if (!canCaptureBaseline) return null;

  try {
    const boundExec = await ensureExecution();
    const base = await dispatchAiWorkspaceVerification({
      db,
      rootDb,
      runId: ctx.runId,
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
      snapshot: ctx.state.currentOutputRepairSnapshot,
      priorCandidates: new Map(),
      driverClaim: ctx.repairDriverClaim,
      defaultHostTransport: opts.executionHosts?.transport,
    });

    ctx.state.currentOutputRepairSnapshot = base.snapshot;

    return null;
  } catch (error) {
    if (isProjectionTransactionUnavailable(error)) throw error;
    if (mustYieldWorkspaceVerification(error)) {
      log2.warn(
        {
          runId: ctx.runId,
          nodeId: node.id,
          nodeAttemptId,
          reason: isMaisterError(error) ? refusalReason(error) : undefined,
        },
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
        runId: ctx.runId,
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
