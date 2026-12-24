import "server-only";

import type {
  NodeOutput,
  SessionPolicy,
  WorkspacePolicy,
} from "@/lib/config.schema";
import type { NodeAttempt, NodeAttemptOutputContract } from "@/lib/db/schema";
import type { DeclaredAiWorkspaceFile } from "@/lib/execution-host/workspace-output-verification-control";
import type { ExecutionFlowContext } from "../../types";
import type { AgentExecution } from "../../runner-agent";
import type { CompiledNode, FlowGraph } from "../compile";
import type { DecideVerdict } from "../decide-eval";
import type { RestrictionPathSet } from "../mutation-check";
import type { StructuredOutputOutcome } from "../node-output";
import type {
  PlanReviewOutputBindings,
  ResolvedPlanReviewObjectIds,
} from "../plan-review-artifact";
import type { Db, LoadedRun, LoadedRunSession } from "../runner-core";
import type { TerminalFailureReason } from "../transition-target";

import { stat } from "node:fs/promises";
import path from "node:path";

import { and, eq, inArray } from "drizzle-orm";

import { FlowWorkloadContinuationPending } from "../../addressed-workload";
import { captureExternalArtifactText } from "../artifact-content";
import {
  failArtifact,
  getCurrentArtifact,
  recordArtifact,
  recordCurrentArtifact,
} from "../artifact-store";
import { resolveTransition } from "../compile";
import { recordDefaultArtifacts } from "../default-artifacts";
import {
  assertFlowDriverClaim,
  assertFlowDriverCommit,
  isFlowDriverClaimLost,
} from "../driver-claim";
import { assertEvidenceReady } from "../evidence-readiness";
import { persistFinishContinuation } from "../finish-continuation";
import { runNodeGates } from "../gates-exec";
import {
  latestAttemptForNode,
  markDownstreamStale,
  markNodeFailed,
  markNodeNeedsInput,
  markNodeReworked,
  setSessionFallback,
} from "../ledger";
import { resolveDiffRange, runDirPath } from "../mutation-check";
import { validateNodeStructuredOutput } from "../node-output";
import { waitForProjectedRuntimeObjects } from "../output-repair-runtime";
import { capturePlanReviewArtifacts } from "../plan-review-artifact";
import {
  effectiveAttempts,
  nonCorrectionAttemptCount,
} from "../rework-baseline";
import {
  asError,
  isCompanyFlowRun,
  requireProjectFlowRun,
  requireRepositoryFlowRun,
} from "../runner-core";
import { resolveSessionPolicy } from "../session-policy";
import { transitionFailureReason } from "../transition-target";
import { retainAddressedVisualOutput } from "../visual-output";
import { deleteRunCheckpointRefs } from "../workspace-checkpoint";

import { downstreamOf } from "./graph-utils";
import { escalateAutoRetryExhaustion } from "./hitl";
import { checkpointCoordinatorSession } from "./node-action";
import {
  appliedWorkspacePolicy,
  emitNeedsInputStreamEvent,
  emitProjectFlowWebhook,
  graphLog,
  refusalReason,
  type AdmittedWait,
  type AutoRetryDecision,
  type MaterializedNodeCapabilities,
  type NodeResult,
  type OutputRepairLoopOutcome,
  type PlanReviewCaptureTarget,
  type RunGraphOptions,
} from "./types";

import { revokeOrchestratorRunTokensForRun } from "@/lib/agents/tokens";
import {
  captureGateEvidence,
  confirmGateEvidence,
} from "@/lib/auto-promotion/gate-evidence";
import { executionRuntimeObjects, runs } from "@/lib/db/schema";
import { hasFailedCoordinatorWake } from "@/lib/domain-events/coordinator-wake-intent";
import {
  isMaisterError,
  MaisterError,
  type MaisterErrorCode,
} from "@/lib/errors";
import { isFencedError, releaseAssignmentForRun } from "@/lib/execution-host";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { requireFlowWorktree } from "@/lib/execution-host/legacy-workspace";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import {
  readAddressedHeadCommitSet,
  readAddressedWorkspacePatch,
} from "@/lib/execution-host/workspace-review";
import { nodeOutputMaxBytes } from "@/lib/instance-config";
import {
  childObligationCounts,
  hasUnobservedChildOutcome,
} from "@/lib/orchestrator/child-obligations";
import { releaseSlotOnIdle } from "@/lib/scheduler";
import { finishConditionWaitResume } from "@/lib/waits/lifecycle";
import { resolveBaseRef, resolveRefSha } from "@/lib/worktree";

export type OutputDeclaration = NonNullable<NodeOutput["produces"]>[number];
export type VisualOutputDeclaration = OutputDeclaration & { path: string };

export type PostActionPlanReviewState = {
  bindings: PlanReviewOutputBindings | undefined;
  resolvedObjectIds: ResolvedPlanReviewObjectIds;
};

export type PostActionFailOutcome = {
  kind: "fail";
  errorCode: MaisterErrorCode;
  errorReason?: string;
};

export type OutputArtifactRecorder = {
  addressedVisualOutputs: VisualOutputDeclaration[];
  fileOutputs: OutputDeclaration[];
  files: Map<string, NonNullable<NodeResult["sealedArtifacts"]>[number]>;
  recordSealedArtifact: (
    tx: Db,
    produces: OutputDeclaration,
    seal: {
      objectId: string;
      sha256: string;
      sizeBytes: number;
      name?: string;
    },
    validity: "current" | "failed",
  ) => Promise<void>;
  recordFiles: (validity: "current" | "failed") => Promise<void>;
  recordVisualArtifact: (
    produces: VisualOutputDeclaration,
    validity: "current" | "failed",
  ) => Promise<void>;
  retainFailedOutputs: () => Promise<void>;
};

export type ApplyGraphWorkspacePolicyFn = (
  policy: Exclude<WorkspacePolicy, "keep">,
  checkpointRef: string | null,
  operationKey: string,
  targetNodeId: string | null | undefined,
) => Promise<void>;

export type RecordActionFailureFn = (
  node: CompiledNode,
  nodeAttemptId: string,
  failure: Parameters<typeof markNodeFailed>[1],
  state: { nodeAttemptNumber: number; attemptCheckpointRef: string | null },
) => Promise<AutoRetryDecision>;

export type PostActionValidationOutcome =
  | {
      kind: "proceed";
      structuredOutput: StructuredOutputOutcome;
      aiFilesPromoted: boolean;
    }
  | {
      kind: "rework_continue";
      nextNodeId: string | null;
      pendingInjectedVars?: Record<string, unknown>;
      pendingSessionPolicy?: { nodeId: string; policy: SessionPolicy };
      classifiedFailure?: {
        nodeAttemptId: string;
        reason: TerminalFailureReason;
      };
    }
  | {
      kind: "retry";
      pendingAutoRetryNodeId: string;
    }
  | {
      kind: "break";
      needsInput?: boolean;
      checkpointed?: boolean;
      failed?: boolean;
      errorCode?: MaisterErrorCode;
      errorReason?: string;
    }
  | { kind: "return" };

export type PreFinishGatesOutcome =
  | {
      kind: "ok";
      decideVerdict: DecideVerdict | undefined;
    }
  | { kind: "driver_yielded" }
  | PostActionFailOutcome;

export type CaptureArtifactsOutcome = { kind: "ok" } | PostActionFailOutcome;

/**
 * Shared post-action node failure helper: optionally retains failed outputs,
 * emits the structured `post-action markNodeFailed` debug log with
 * `acpSessionId` preserved for rework/inspection (ADR-252 T06), and returns a
 * typed `PostActionFailOutcome`.
 */
export async function failNodeAndBreak(args: {
  db: Db;
  runId: string;
  nodeId: string;
  nodeAttemptId: string;
  acpSessionId?: string;
  failureSite: string;
  patch: Parameters<typeof markNodeFailed>[1];
  errorReason?: string;
  retainFailedOutputs?: () => Promise<void>;
  log: typeof graphLog;
}): Promise<PostActionFailOutcome> {
  if (args.retainFailedOutputs) {
    await args.retainFailedOutputs();
  }

  const acpSessionId = args.patch.acpSessionId ?? args.acpSessionId;

  args.log.debug(
    {
      runId: args.runId,
      nodeId: args.nodeId,
      nodeAttemptId: args.nodeAttemptId,
      hasAcpSessionId: Boolean(acpSessionId),
      failureSite: args.failureSite,
    },
    "post-action markNodeFailed",
  );
  await markNodeFailed(
    args.nodeAttemptId,
    { ...args.patch, acpSessionId },
    args.db,
  );

  return {
    kind: "fail",
    errorCode: args.patch.errorCode,
    ...(args.errorReason !== undefined
      ? { errorReason: args.errorReason }
      : {}),
  };
}

export async function parkNodeForInput(args: {
  result: NodeResult;
  node: CompiledNode;
  loaded: LoadedRun;
  runId: string;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  nodeSession: LoadedRunSession | undefined;
  runtimeRoot: string;
  db: Db;
  rootDb: Db;
  opts: RunGraphOptions;
  log: typeof graphLog;
  getExecution: () => AgentExecution | null;
  ensureExecution: () => Promise<AgentExecution>;
}): Promise<"parked" | "driver_yielded"> {
  const {
    result,
    node,
    loaded,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    nodeSession,
    runtimeRoot,
    db,
    rootDb,
    opts,
    log: log2,
    getExecution,
    ensureExecution,
  } = args;

  // Coordinator nodes park on WaitingOnChildren (they yield awaiting child
  // runs), NOT NeedsInput (a HITL signal). The ledger NeedsInput mark is
  // kept either way — the attempt is paused — but the RUN status and the
  // outbox diverge: no run.needs_input webhook fires for a coordinator.
  const isCoordinatorNode =
    result.waitsForChildren ??
    (node.nodeType === "orchestrator" || node.nodeType === "consensus");
  const parkStatus = isCoordinatorNode ? "WaitingOnChildren" : "NeedsInput";

  if (isCoordinatorNode) {
    try {
      await checkpointCoordinatorSession(
        runId,
        await ensureExecution(),
        nodeSession?.hostSessionId ?? null,
        node.nodeType as "orchestrator" | "consensus",
        log2,
      );
    } catch (err) {
      if (!isFencedError(err)) throw err;
      const execution = getExecution();

      // ADR-166 E-EH-11: a newer generation owns the run — no default
      // artifacts, no slot release, no further writes from this driver.
      log2.warn(
        {
          nodeId: node.id,
          nodeAttemptId,
          assignmentId: execution?.client.assignment.id,
          assignmentEpoch: execution?.client.assignment.epoch,
        },
        "driver-yielded",
      );

      return "driver_yielded";
    }
  }

  // M12 (T3.3): record defaults at pause so HITL/diff evidence exists for
  // the paused node even when it hasn't finished yet.
  await recordDefaultArtifacts(
    {
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      workspace: loaded.workspace,
      sourceDb: rootDb,
      signal: opts.driver?.signal,
    },
    db,
  ).catch((err) => {
    log2.warn(
      { nodeId: node.id, err: (err as Error).message },
      "recordDefaultArtifacts (NeedsInput) failed (non-fatal)",
    );
  });

  // Ledger mark + status flip + run.needs_input outbox row are one
  // logical transition — they commit atomically or not at all.
  await db.transaction(async (tx: Db) => {
    await markNodeNeedsInput(nodeAttemptId, tx);
    const flipped = await tx
      .update(runs)
      .set({ status: parkStatus, currentStepId: node.id })
      .where(eq(runs.id, runId))
      .returning({ projectId: runs.projectId });

    if (flipped.length > 0 && isCoordinatorNode) {
      await releaseAssignmentForRun(tx, runId, "waiting_on_children");
    }
    if (flipped.length > 0 && !isCoordinatorNode) {
      await emitProjectFlowWebhook({
        db: tx,
        type: "run.needs_input",
        projectId: flipped[0].projectId,
        runId,
        data: {
          reason: node.nodeType as "human" | "form",
          nodeId: node.id,
        },
      });
    }
  });

  if (!isCoordinatorNode) {
    await emitNeedsInputStreamEvent(
      db,
      runtimeRoot,
      loaded.projectSlug,
      runId,
      node.id,
      node.nodeType,
    );
  }

  // M37 (ADR-098) T5.1: an orchestrator park checkpoints its (usually
  // already-exited) supervisor session and releases its scheduler slot —
  // WaitingOnChildren is not cap-counted, so the parked coordinator must
  // not keep a slot. A human/form NeedsInput keeps its slot (an operator
  // is actively expected), so only the orchestrator parks the slot.
  // Like the run-bound facade token, the node's capability materialization
  // is INTENTIONALLY left on disk across the park (every NeedsInput pause
  // does the same) so the resumed coordinator reuses it; run-level GC
  // reclaims it at termination.
  if (isCoordinatorNode) {
    await releaseSlotOnIdle({ runId, db: rootDb }).catch((error: unknown) => {
      log2.warn(
        {
          runId,
          nodeId: node.id,
          code: isMaisterError(error) ? error.code : "UNKNOWN",
        },
        "coordinator park — slot promotion failed",
      );
    });
  }

  log2.info({ nodeId: node.id }, "node requested NeedsInput");

  return "parked";
}

/**
 * Commit orchestrator token revocation BEFORE Git rewind so an open
 * coordinator delegation cannot outlive the transaction that closes it.
 */
export async function closeCoordinatorDelegation(
  tx: Db,
  args: { nodeType: string; runId: string },
): Promise<boolean> {
  if (args.nodeType !== "orchestrator") return true;

  // Acceptance holds this row FOR SHARE through its intent INSERT.
  // Commit credential retirement before checkout effects; Git runs after this transaction.
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.id, args.runId))
    .for("update");
  if (
    (await childObligationCounts(tx, args.runId)).pending > 0 ||
    (await hasFailedCoordinatorWake(tx, args.runId)) ||
    (await hasUnobservedChildOutcome(tx, args.runId))
  ) {
    return false;
  }
  await revokeOrchestratorRunTokensForRun(args.runId, tx);

  return true;
}

export async function closeNodeCompletion<Completion>(
  db: Db,
  args: { nodeType: string; runId: string },
  writeCompletion: (tx: Db) => Promise<Completion>,
): Promise<Readonly<{ value: Completion }> | null> {
  return db.transaction(async (tx: Db) => {
    if (!(await closeCoordinatorDelegation(tx, args))) return null;

    return { value: await writeCompletion(tx) };
  });
}

export async function finishWaitApplication(
  tx: Db,
  args: {
    waitContinuation: AdmittedWait | null;
    nodeAttemptId: string;
    waitAssignmentId: string | null;
  },
): Promise<void> {
  if (
    args.waitContinuation?.nodeAttemptId === args.nodeAttemptId &&
    args.waitAssignmentId
  ) {
    await finishConditionWaitResume(
      tx,
      args.waitContinuation.id,
      args.waitAssignmentId,
    );
  }
}

async function resolveRecordableFileObjectIds(
  tx: Db,
  runId: string,
  seals: readonly { objectId: string }[],
  filterProjectedFailed: boolean,
): Promise<string[]> {
  if (!filterProjectedFailed) {
    return seals.map((seal) => seal.objectId);
  }

  const rows = await tx
    .select({ id: executionRuntimeObjects.id })
    .from(executionRuntimeObjects)
    .where(
      and(
        eq(executionRuntimeObjects.runId, runId),
        inArray(
          executionRuntimeObjects.id,
          seals.length > 0
            ? seals.map((s) => s.objectId)
            : ["00000000-0000-0000-0000-000000000000"],
        ),
      ),
    );

  return rows.map((r: { id: string }) => r.id);
}

export function createOutputArtifactRecorder(args: {
  loaded: LoadedRun;
  node: CompiledNode;
  runId: string;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  artifactEnforcementActive: boolean;
  declaredAiFiles: readonly DeclaredAiWorkspaceFile[];
  sealedArtifacts: NodeResult["sealedArtifacts"];
  isAiFilesPromoted: () => boolean;
  db: Db;
  rootDb: Db;
  opts: RunGraphOptions;
  log: typeof graphLog;
}): OutputArtifactRecorder {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    artifactEnforcementActive,
    declaredAiFiles,
    sealedArtifacts,
    isAiFilesPromoted,
    db,
    rootDb,
    opts,
    log: log2,
  } = args;

  const addressedVisualOutputs: VisualOutputDeclaration[] =
    artifactEnforcementActive &&
    loaded.workspace?.ownershipKind === "host_owned"
      ? (node.output?.produces ?? []).flatMap((item) =>
          item.path && item.visual_evidence
            ? [{ ...item, path: item.path }]
            : [],
        )
      : [];

  const recordSealedArtifact = async (
    tx: Db,
    produces: OutputDeclaration,
    seal: {
      objectId: string;
      sha256: string;
      sizeBytes: number;
      name?: string;
    },
    validity: "current" | "failed",
  ): Promise<void> => {
    const artifact = {
      id: `run:${nodeAttemptId}:${produces.id}`,
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      artifactDefId: produces.id,
      kind: produces.kind,
      producer: "runner" as const,
      locator: {
        kind: "execution-object" as const,
        objectId: seal.objectId,
        ...(seal.name && { mediaName: seal.name }),
      },
      hash: seal.sha256,
      sizeBytes: seal.sizeBytes,
      validity,
      visibility: produces.visibility ?? "internal",
      retention: produces.retention ?? "run",
    };

    if (validity === "failed") await recordArtifact(artifact, tx);
    else {
      await recordCurrentArtifact(
        { ...artifact, requiredFor: produces.requiredFor },
        tx,
      );
    }
    log2.info(
      {
        nodeAttemptId,
        artifactId: produces.id,
        objectId: seal.objectId,
        byteCount: seal.sizeBytes,
        validity,
      },
      "workload-artifact-recorded",
    );
  };

  const fileOutputs =
    artifactEnforcementActive &&
    loaded.workspace?.ownershipKind === "host_owned"
      ? (node.output?.produces ?? []).filter(
          (item) => item.path !== undefined && !item.visual_evidence,
        )
      : [];
  const files = new Map(sealedArtifacts?.map((seal) => [seal.id, seal]));

  const recordFiles = async (validity: "current" | "failed"): Promise<void> => {
    if (!fileOutputs.length) return;
    const seals = [...files.values()];

    if (declaredAiFiles.length > 0 && seals.length > 0) {
      if (validity === "current") {
        await waitForProjectedRuntimeObjects({
          db,
          runId,
          objectIds: seals.map((seal) => seal.objectId),
          signal: opts.driver?.signal,
        });
      } else {
        await waitForProjectedRuntimeObjects({
          db,
          runId,
          objectIds: seals.map((seal) => seal.objectId),
          signal: opts.driver?.signal,
          timeoutMs: 2_000,
        }).catch(() => {});
      }
    }

    await db.transaction(async (tx: Db) => {
      if (opts.driver) {
        if (
          validity === "current" &&
          opts.driver.claim.scope === "assignment"
        ) {
          await assertFlowDriverCommit(tx, opts.driver.claim);
        } else {
          await assertFlowDriverClaim(tx, opts.driver.claim);
        }
      }
      const idsToRecord = await resolveRecordableFileObjectIds(
        tx,
        runId,
        seals,
        validity === "failed" && declaredAiFiles.length > 0,
      );
      const idSet = new Set(idsToRecord);

      await assertRuntimeObjectsReferenceable(tx, idsToRecord);
      for (const output of fileOutputs) {
        if (validity === "failed") {
          const prior = await getCurrentArtifact(runId, output.id, tx);

          if (
            prior?.nodeId === node.id &&
            (prior.nodeAttemptId !== nodeAttemptId || isAiFilesPromoted())
          ) {
            await failArtifact(prior.id, tx);
          }
        }
        const seal = files.get(output.id);

        if (seal && idSet.has(seal.objectId)) {
          await recordSealedArtifact(tx, output, seal, validity);
        }
      }
    });
    if (declaredAiFiles.length > 0) {
      log2.info(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          count: seals.length,
          validity,
        },
        validity === "current"
          ? "output_repair.artifacts_promoted"
          : "output_repair.artifacts_retained_failed",
      );
    }
  };

  const recordVisualArtifact = async (
    produces: VisualOutputDeclaration,
    validity: "current" | "failed",
  ): Promise<void> => {
    const claim = opts.driver?.claim;
    const media = await retainAddressedVisualOutput(rootDb, {
      runId,
      nodeAttemptId,
      id: produces.id,
      path: produces.path,
      signal: opts.driver?.signal,
      driverClaim: claim,
    });

    await db.transaction(async (tx: Db) => {
      await media.authorize(tx);
      await recordSealedArtifact(tx, produces, media, validity);
    });
  };

  const retainFailedOutputs = async (): Promise<void> => {
    await recordFiles("failed");
    for (const produces of addressedVisualOutputs) {
      try {
        await recordVisualArtifact(produces, "failed");
      } catch (error) {
        if (
          isFlowDriverClaimLost(error) ||
          isFencedError(error) ||
          isProjectionTransactionUnavailable(error)
        ) {
          throw error;
        }
        log2.warn(
          {
            nodeAttemptId,
            artifactId: produces.id,
            ...(isMaisterError(error)
              ? { code: error.code, reason: refusalReason(error) }
              : { code: "CRASH" }),
          },
          "failed-node-visual-output-unavailable",
        );
      }
    }
  };

  return {
    addressedVisualOutputs,
    fileOutputs,
    files,
    recordSealedArtifact,
    recordFiles,
    recordVisualArtifact,
    retainFailedOutputs,
  };
}

type PostActionValidationArgs = {
  loaded: LoadedRun;
  graph: FlowGraph;
  node: CompiledNode;
  runId: string;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  nodeReworkBaseline: number;
  attempts: NodeAttempt[];
  reusesCurrentAttempt: boolean;
  attemptCheckpointRef: string | null;
  completedAction: NodeAttempt["actionCompletion"];
  nodeSession: LoadedRunSession | undefined;
  addressedProject: boolean;
  worktreePath: string | undefined;
  runtimeRoot: string;
  db: Db;
  rootDb: Db;
  opts: RunGraphOptions;
  log: typeof graphLog;
  getExecution: () => AgentExecution | null;
  ensureExecution: () => Promise<AgentExecution>;
  repairOutcomeKind: Extract<
    OutputRepairLoopOutcome["kind"],
    | "proceed"
    | "proceed_raw"
    | "proceed_validated"
    | "on_mismatch"
    | "fail_terminal"
  >;
  result: NodeResult;
  initialStructuredOutput: StructuredOutputOutcome;
  initialAiFilesPromoted: boolean;
  declaredAiFiles: readonly DeclaredAiWorkspaceFile[];
  repairFailure:
    | {
        failureSite: string;
        errorCode: MaisterErrorCode;
        message: string;
      }
    | undefined;
  failTerminalOutputContract: NodeAttemptOutputContract | undefined;
  recorder: OutputArtifactRecorder;
  parkOrYield: (
    nodeAttemptId: string,
    commandId: string | null,
  ) => Promise<void>;
  applyGraphWorkspacePolicy: ApplyGraphWorkspacePolicyFn;
  recordActionFailure: RecordActionFailureFn;
  safeProject: () => Promise<void>;
};

async function handleNonOkNodeResult(
  args: PostActionValidationArgs,
): Promise<PostActionValidationOutcome> {
  const {
    loaded,
    node,
    nodeAttemptId,
    nodeAttemptNumber,
    attemptCheckpointRef,
    completedAction,
    runtimeRoot,
    db,
    log: log2,
    result,
    recorder,
    parkOrYield,
    recordActionFailure,
  } = args;

  if (result.reason === "host_pressured") {
    // ADR-183 D-M1/D-M2: live and replayed alike — the host parked this
    // turn under outbox pressure. `not_parked` means another owner (a
    // pending permission) already holds the run; either way nothing fails.
    await parkOrYield(nodeAttemptId, completedAction?.commandId ?? null);

    return { kind: "break", needsInput: true };
  }

  const code = (result.errorCode ?? "PRECONDITION") as MaisterErrorCode;

  await recorder.retainFailedOutputs();

  const failRetry = await recordActionFailure(
    node,
    nodeAttemptId,
    {
      errorCode: code,
      errorReason: result.errorReason,
      acpSessionId: result.acpSessionId,
      exitCode: result.exitCode,
      stdout: result.stdout,
    },
    { nodeAttemptNumber, attemptCheckpointRef },
  );

  if (failRetry === "retry") {
    return { kind: "retry", pendingAutoRetryNodeId: node.id };
  }
  if (failRetry === "escalate") {
    await escalateAutoRetryExhaustion({
      db,
      loaded,
      node,
      code,
      nodeAttemptId,
      attemptNumber: nodeAttemptNumber,
      runtimeRoot,
    });

    return { kind: "break", needsInput: true };
  }

  log2.warn(
    { nodeId: node.id, errorCode: code, reason: result.errorReason },
    "node failed",
  );

  return {
    kind: "break",
    failed: true,
    errorCode: code,
    errorReason: result.errorReason,
  };
}

async function handleOutputRepairFailure(
  args: PostActionValidationArgs,
  repairFailure: NonNullable<PostActionValidationArgs["repairFailure"]>,
): Promise<PostActionValidationOutcome> {
  const {
    db,
    runId,
    node,
    nodeAttemptId,
    result,
    failTerminalOutputContract,
    recorder,
    log: log2,
  } = args;

  const base = result.stdout ?? "";
  const stdout = `${base}${base.length > 0 && !base.endsWith("\n") ? "\n" : ""}[output repair] ${repairFailure.message}`;

  const failedOutcome = await failNodeAndBreak({
    db,
    runId,
    nodeId: node.id,
    nodeAttemptId,
    acpSessionId: result.acpSessionId,
    failureSite: repairFailure.failureSite,
    patch: {
      errorCode: repairFailure.errorCode,
      stdout,
      ...(failTerminalOutputContract
        ? { outputContract: failTerminalOutputContract }
        : {}),
    },
    retainFailedOutputs: recorder.retainFailedOutputs,
    log: log2,
  });

  return {
    kind: "break",
    failed: true,
    errorCode: failedOutcome.errorCode,
  };
}

async function handleOnMismatchExhaustion(
  args: PostActionValidationArgs,
  mismatchReason: string,
  effectiveAttempt: number,
  parkInput: (parkResult: NodeResult) => Promise<PostActionValidationOutcome>,
): Promise<PostActionValidationOutcome> {
  const {
    node,
    runId,
    nodeAttemptId,
    result,
    db,
    opts,
    log: log2,
    safeProject,
  } = args;
  const rework = node.rework!;
  const onExhaustion = rework.onExhaustion!;

  log2.info(
    {
      runId,
      nodeId: node.id,
      effectiveAttempt,
      maxLoops: rework.maxLoops,
      onExhaustion,
    },
    "output_repair.on_mismatch_exhausted",
  );
  if (!Object.hasOwn(node.transitions, onExhaustion)) {
    const msg = `node "${node.id}" rework.onExhaustion "${onExhaustion}" is not a declared transition (run ${runId})`;
    const failedOutcome = await failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "on_mismatch_exhaustion_unknown",
      patch: { errorCode: "CONFIG", stdout: msg },
      log: log2,
    });

    return {
      kind: "break",
      failed: true,
      errorCode: failedOutcome.errorCode,
    };
  }

  const next = resolveTransition(node, onExhaustion);
  const exhaustionFailure = transitionFailureReason(
    node.transitions[onExhaustion],
  );

  if (next === null && !exhaustionFailure) {
    const readiness = await assertEvidenceReady(runId, "review", db);

    if (!readiness.ready) {
      const msg = `review refused: evidence not ready — ${readiness.reasons.join("; ")}`;
      const failedOutcome = await failNodeAndBreak({
        db,
        runId,
        nodeId: node.id,
        nodeAttemptId,
        acpSessionId: result.acpSessionId,
        failureSite: "on_mismatch_exhaustion_review_refusal",
        patch: { errorCode: "PRECONDITION", stdout: msg },
        log: log2,
      });

      return {
        kind: "break",
        failed: true,
        errorCode: failedOutcome.errorCode,
      };
    }
  }

  const commentsVar = rework.commentsVar;
  let nextPendingInjectedVars: Record<string, unknown> | undefined;
  const exhaustionClosed = await closeNodeCompletion(
    db,
    { nodeType: node.nodeType, runId },
    async (tx: Db) => {
      await markNodeReworked(
        nodeAttemptId,
        { decision: onExhaustion, workspacePolicy: "keep" },
        tx,
      );
      if (commentsVar) {
        nextPendingInjectedVars = {
          [commentsVar]: mismatchReason,
        };
      }
      if (opts.driver) {
        await persistFinishContinuation(tx, runId, nodeAttemptId, {
          version: 1,
          targetNodeId: next,
          ...(exhaustionFailure
            ? { classifiedFailure: exhaustionFailure }
            : {}),
          injectedVars: commentsVar ? { [commentsVar]: mismatchReason } : {},
          sessionPolicy: null,
          autoRetry: false,
        });
      }
    },
  );

  if (!exhaustionClosed) {
    return parkInput({
      ...result,
      needsInput: true,
      waitsForChildren: true,
    });
  }
  await safeProject();

  return {
    kind: "rework_continue",
    nextNodeId: next,
    ...(nextPendingInjectedVars !== undefined
      ? { pendingInjectedVars: nextPendingInjectedVars }
      : {}),
    ...(exhaustionFailure
      ? {
          classifiedFailure: {
            nodeAttemptId,
            reason: exhaustionFailure,
          },
        }
      : {}),
  };
}

async function applyOnMismatchWorkspacePolicy(
  args: PostActionValidationArgs,
  onMismatchPolicy: WorkspacePolicy,
  reworkTarget: string,
): Promise<
  | { kind: "ok"; degradedToKeep: boolean }
  | { kind: "park" }
  | { kind: "outcome"; outcome: PostActionValidationOutcome }
> {
  const {
    node,
    runId,
    nodeAttemptId,
    addressedProject,
    worktreePath,
    db,
    log: log2,
    result,
    applyGraphWorkspacePolicy,
  } = args;

  if (onMismatchPolicy === "keep") {
    return { kind: "ok", degradedToKeep: false };
  }

  const targetAttempt = await latestAttemptForNode(runId, reworkTarget, db);
  const checkpointRef = targetAttempt?.checkpointRef ?? null;

  if (!checkpointRef && !addressedProject) {
    requireFlowWorktree(worktreePath);
    log2.warn(
      {
        nodeId: node.id,
        reworkTarget,
        requestedWorkspacePolicy: onMismatchPolicy,
        appliedWorkspacePolicy: "keep",
        reason: "checkpoint_ref_missing",
      },
      "[checkpoint] no checkpoint_ref on on_mismatch rework target — policy degraded to keep",
    );

    return { kind: "ok", degradedToKeep: true };
  }

  if (
    node.nodeType === "orchestrator" &&
    !(await db.transaction((tx: Db) =>
      closeCoordinatorDelegation(tx, {
        nodeType: node.nodeType,
        runId,
      }),
    ))
  ) {
    return { kind: "park" };
  }

  try {
    await applyGraphWorkspacePolicy(
      onMismatchPolicy,
      checkpointRef,
      `mismatch:${nodeAttemptId}:${reworkTarget}`,
      reworkTarget,
    );
    log2.info(
      {
        nodeId: node.id,
        reworkTarget,
        workspacePolicy: onMismatchPolicy,
        checkpointRef,
      },
      "[checkpoint] on_mismatch apply policy",
    );

    return { kind: "ok", degradedToKeep: false };
  } catch (err) {
    if (
      err instanceof FlowWorkloadContinuationPending ||
      isFencedError(err) ||
      isFlowDriverClaimLost(err)
    ) {
      throw err;
    }
    const e = isMaisterError(err)
      ? err
      : new MaisterError("CHECKPOINT", asError(err).message, {
          cause: asError(err),
        });

    log2.error(
      { nodeId: node.id, code: e.code, err: e.message },
      "[checkpoint] git failed — on_mismatch workspacePolicy apply aborted, node Failed",
    );
    const failedOutcome = await failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "on_mismatch_workspace_policy",
      patch: { errorCode: e.code, stdout: e.message },
      errorReason: refusalReason(e),
      log: log2,
    });

    return {
      kind: "outcome",
      outcome: {
        kind: "break",
        failed: true,
        errorCode: failedOutcome.errorCode,
        errorReason: failedOutcome.errorReason,
      },
    };
  }
}

async function handleOnMismatchRework(
  args: PostActionValidationArgs,
  structuredOutput: Extract<StructuredOutputOutcome, { ok: false }>,
  parkInput: (parkResult: NodeResult) => Promise<PostActionValidationOutcome>,
): Promise<PostActionValidationOutcome> {
  const {
    loaded,
    graph,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    nodeReworkBaseline,
    attempts,
    db,
    opts,
    log: log2,
    result,
    recorder,
    safeProject,
  } = args;

  await recorder.recordFiles("failed");
  // M38 (ADR-103): engine-initiated rework on malformed structured output.
  // `on_mismatch: retry` re-runs THIS node (self-target); any other value
  // routes via transitions[onMismatch] to a rework target (∈
  // rework.allowedTargets, compile-enforced). The validation-error text is
  // injected into the node's commentsVar so the next attempt's prompt shows
  // what to fix. Reuses the human-rework write sequence (markNodeReworked →
  // session-policy → markDownstreamStale → pendingInjectedVars), bounded by
  // the loop-top rework.maxLoops backstop — an infinite-mismatch node halts
  // at maxLoops (CONFIG). Default-absent on_mismatch → today's hard CONFIG.
  const onMismatch = node.output?.result?.on_mismatch;
  const reworkTarget =
    onMismatch === undefined
      ? undefined
      : onMismatch === "retry"
        ? node.id
        : (resolveTransition(node, onMismatch) ?? undefined);

  if (structuredOutput.nonCorrectable && onMismatch !== undefined) {
    log2.warn(
      {
        runId,
        nodeId: node.id,
        reasonCode: structuredOutput.reasonCode ?? "non_correctable",
        on_mismatch: onMismatch,
      },
      "[on_mismatch] bypassed for non-correctable structured output error",
    );
  }

  if (
    structuredOutput.nonCorrectable ||
    onMismatch === undefined ||
    node.rework === undefined ||
    reworkTarget === undefined
  ) {
    log2.warn(
      { nodeId: node.id, reason: structuredOutput.reason },
      "structured output validation failed — node Failed",
    );

    return {
      kind: "break",
      failed: true,
      errorCode: "CONFIG",
    };
  }

  const effectiveAttempt = effectiveAttempts(
    nodeAttemptNumber,
    nodeReworkBaseline,
    nonCorrectionAttemptCount(attempts, node.id),
  );

  // ADR-252 (T07): honor rework.onExhaustion before looping past
  // maxLoops on on_mismatch rework (keeping the loop-top CONFIG
  // backstop unchanged when onExhaustion is unset).
  if (
    effectiveAttempt > node.rework.maxLoops &&
    node.rework.onExhaustion !== undefined
  ) {
    return handleOnMismatchExhaustion(
      args,
      structuredOutput.reason,
      effectiveAttempt,
      parkInput,
    );
  }

  // M38 (ADR-103): honor the author's declared rework.workspacePolicies
  // instead of hardcoding "keep". workspacePolicies is min(1) (schema),
  // so [0] is the engine's default choice — the same fallback the
  // human-rework path uses when no operator choice applies. Apply it for
  // real against the rework TARGET's pre-attempt checkpoint BEFORE the
  // ledger writes (X-ATOMIC: a crash after the git mutation leaves the
  // workspace rewound with this attempt still open — re-running the node
  // re-applies idempotently). "keep" is a no-op; a non-keep policy with
  // no captured checkpoint degrades to keep with a WARN (pre-M30 rows /
  // non-git fixtures); a git failure fails the node (CHECKPOINT), same
  // as the human-review and auto-retry apply paths.
  const onMismatchPolicy: WorkspacePolicy =
    node.rework.workspacePolicies[0] ?? "keep";
  const mismatchRework = node.rework;
  const policyApply = await applyOnMismatchWorkspacePolicy(
    args,
    onMismatchPolicy,
    reworkTarget,
  );

  if (policyApply.kind === "park") {
    return parkInput({
      ...result,
      needsInput: true,
      waitsForChildren: true,
    });
  }
  if (policyApply.kind === "outcome") {
    return policyApply.outcome;
  }

  const mismatchReason = structuredOutput.reason;
  let nextPendingSessionPolicy:
    { nodeId: string; policy: SessionPolicy } | undefined;
  let nextPendingInjectedVars: Record<string, unknown> | undefined;

  const closed = await closeNodeCompletion(
    db,
    { nodeType: node.nodeType, runId },
    async (tx: Db) => {
      await markNodeReworked(
        nodeAttemptId,
        {
          decision: onMismatch,
          workspacePolicy: appliedWorkspacePolicy(
            onMismatchPolicy,
            policyApply.degradedToKeep,
          ),
        },
        tx,
      );

      const targetDef = graph.nodes.get(reworkTarget)?.source.node as
        { session_policy?: SessionPolicy } | undefined;
      const resolved = resolveSessionPolicy({
        reworkPolicy: mismatchRework.session_policy,
        nodePolicy: targetDef?.session_policy,
        flowDefault: (
          loaded.manifest as {
            defaults?: { session_policy?: SessionPolicy };
          }
        ).defaults?.session_policy,
      });

      nextPendingSessionPolicy = {
        nodeId: reworkTarget,
        policy: resolved.policy,
      };

      const downstream = downstreamOf(graph, reworkTarget);

      if (downstream.length > 0) {
        await markDownstreamStale(runId, downstream, tx);
      }

      const commentsVar = mismatchRework.commentsVar;

      if (commentsVar) {
        nextPendingInjectedVars = { [commentsVar]: mismatchReason };
      }

      if (opts.driver) {
        await persistFinishContinuation(tx, runId, nodeAttemptId, {
          version: 1,
          targetNodeId: reworkTarget,
          injectedVars: nextPendingInjectedVars ?? {},
          sessionPolicy: resolved.policy,
          autoRetry: false,
        });
      }
    },
  );

  if (!closed) {
    return parkInput({
      ...result,
      needsInput: true,
      waitsForChildren: true,
    });
  }

  log2.debug(
    {
      nodeId: node.id,
      reason: structuredOutput.reason,
      on_mismatch: onMismatch,
      target: reworkTarget,
      attempt: nodeAttemptNumber,
    },
    "[on_mismatch] engine-initiated rework",
  );
  await safeProject();

  return {
    kind: "rework_continue",
    nextNodeId: reworkTarget,
    ...(nextPendingInjectedVars !== undefined
      ? { pendingInjectedVars: nextPendingInjectedVars }
      : {}),
    ...(nextPendingSessionPolicy !== undefined
      ? { pendingSessionPolicy: nextPendingSessionPolicy }
      : {}),
  };
}

export async function runPostActionValidationAndOnMismatch(
  args: PostActionValidationArgs,
): Promise<PostActionValidationOutcome> {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    reusesCurrentAttempt,
    nodeSession,
    worktreePath,
    runtimeRoot,
    db,
    rootDb,
    opts,
    log: log2,
    getExecution,
    ensureExecution,
    repairOutcomeKind,
    result,
    initialStructuredOutput,
    declaredAiFiles,
    repairFailure,
    recorder,
  } = args;

  let structuredOutput = initialStructuredOutput;
  let aiFilesPromoted = args.initialAiFilesPromoted;

  const parkInput = async (
    parkResult: NodeResult,
  ): Promise<PostActionValidationOutcome> => {
    const parked = await parkNodeForInput({
      result: parkResult,
      node,
      loaded,
      runId,
      nodeAttemptId,
      nodeAttemptNumber,
      nodeSession,
      runtimeRoot,
      db,
      rootDb,
      opts,
      log: log2,
      getExecution,
      ensureExecution,
    });

    if (parked === "driver_yielded") return { kind: "return" };

    return { kind: "break", needsInput: true };
  };

  if (result.needsInput) {
    return parkInput(result);
  }

  if (result.errorCode === "STEP_CHECKPOINTED") {
    await markNodeNeedsInput(nodeAttemptId, db);
    log2.info({ nodeId: node.id }, "node paused by supervisor checkpoint");

    return { kind: "break", checkpointed: true };
  }

  // M30 (ADR-078 DD11): this node was resumed from a pause and is now
  // past it (success, failure, or rework — all leave the pause), so the
  // gate-chat L3 baseline refs for the run are stale — GC them. Bounded
  // at 1 per hitlRequest; best-effort (non-git fixtures / no refs).
  if (worktreePath && reusesCurrentAttempt && !isCompanyFlowRun(loaded)) {
    try {
      await deleteRunCheckpointRefs(worktreePath, runId, ["chat-checkpoints"]);
    } catch {
      log2.debug(
        { nodeId: node.id },
        "[checkpoint] chat baseline GC skipped (no git worktree)",
      );
    }
  }

  // M30 (ADR-081): the dispatch requested a resume but the session was
  // gone/unresumable — runner-agent fell back to a fresh session; record
  // it on the attempt row (observable, never silent).
  if (result.sessionFallback) {
    await setSessionFallback(nodeAttemptId, db);
  }

  if (!result.ok) {
    return handleNonOkNodeResult(args);
  }

  if (repairFailure) {
    return handleOutputRepairFailure(args, repairFailure);
  }

  // M26 P1 (ADR-063): structured-output validate seam — post-action,
  // pre-gates. A failure marks the attempt Failed (CONFIG) inside the
  // seam and aborts the finish exactly like the action-failure path
  // above; gates MUST NOT run after a seam failure. On success the seam
  // mutates result.vars in place — markNodeSucceeded below persists it.
  if (repairOutcomeKind === "proceed" || repairOutcomeKind === "proceed_raw") {
    structuredOutput = await validateNodeStructuredOutput({
      node,
      result,
      attempt: nodeAttemptNumber,
      nodeAttemptId,
      runId,
      projectSlug: loaded.projectSlug,
      runtimeRoot,
      flowInstallPath: loaded.flowInstallPath,
      // ADR-165: a producer of the run's public result is judged by the
      // LAUNCH snapshot, not by a fresh read of the pinned revision.
      resultContract: loaded.run.resultContract ?? null,
      knowledgeAccess: loaded.run.knowledgeAccess,
      db,
    });
  }

  if (!structuredOutput.ok) {
    return handleOnMismatchRework(args, structuredOutput, parkInput);
  }

  // ADR-252 (T21, AOV-08): promote verified AI file outputs atomically before
  // pre_finish.gates once every declared deterministic output has passed.
  if (
    declaredAiFiles.length > 0 &&
    !aiFilesPromoted &&
    (repairOutcomeKind === "proceed" ||
      repairOutcomeKind === "proceed_validated")
  ) {
    await recorder.recordFiles("current");
    aiFilesPromoted = true;
  }

  return {
    kind: "proceed",
    structuredOutput,
    aiFilesPromoted,
  };
}

export async function runPreFinishGates(args: {
  loaded: LoadedRun;
  node: CompiledNode;
  runId: string;
  nodeAttemptId: string;
  attemptCheckpointRef: string | null;
  context: ExecutionFlowContext;
  runtimeRoot: string;
  worktreePath: string | undefined;
  db: Db;
  rootDb: Db;
  opts: RunGraphOptions;
  log: typeof graphLog;
  getExecution: () => AgentExecution | null;
  ensureExecution: () => Promise<AgentExecution>;
  materialized: MaterializedNodeCapabilities | undefined;
  humanReworkRestrictionPaths: RestrictionPathSet[] | undefined;
  result: NodeResult;
  recorder: OutputArtifactRecorder;
}): Promise<PreFinishGatesOutcome> {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    attemptCheckpointRef,
    context,
    runtimeRoot,
    worktreePath,
    db,
    rootDb,
    opts,
    log: log2,
    getExecution,
    ensureExecution,
    materialized,
    humanReworkRestrictionPaths,
    result,
    recorder,
  } = args;

  // Run pre_finish.gates after the action succeeds, before the node
  // finishes (ADR-028). Each gate writes a gate_results row for THIS
  // attempt, so a re-run node (after rework) re-executes its gates — the
  // prior attempt's gates were flipped stale by markDownstreamStale. A
  // blocking gate failure aborts the finish: the node goes Failed -> run
  // Failed. Advisory gates record + continue. M11a gate results FEED but do
  // NOT gate promotion (M15/M18).
  // M38 (ADR-103): the verdict a `decide:{from:verdict}` node routes on,
  // surfaced by the verdict-producing gate below (undefined otherwise).
  let decideVerdict: DecideVerdict | undefined;

  if (node.gates.length > 0) {
    const grant = !isCompanyFlowRun(loaded)
      ? loaded.run.autonomousCompletionGrant
      : null;
    const publicationGrant = !isCompanyFlowRun(loaded)
      ? loaded.run.flowPublicationGrant
      : null;
    const gateEvidence =
      grant &&
      publicationGrant &&
      [grant.declaration.review, ...grant.declaration.gates].some(
        (reference) => reference.node === node.id,
      )
        ? {
            db,
            client: (await ensureExecution()).client,
            nodeAttemptId,
            targetBranch: publicationGrant.targetBranch,
            repoIdentity: publicationGrant.repoIdentity,
          }
        : null;

    if (gateEvidence) await captureGateEvidence(gateEvidence);
    const gateOutcome = await runNodeGates(
      node,
      nodeAttemptId,
      requireRepositoryFlowRun(loaded),
      context,
      {
        runtimeRoot,
        worktreePath,
        execution: getExecution() ?? undefined,
        bindExecution: ensureExecution,
        flowDriverClaim: opts.driver?.claim,
        signal: opts.driver?.signal,
        rootDb,
        // M29 (ADR-074): the node's resolved restriction path sets for
        // must_not_touch — undefined for capability-less nodes.
        restrictionPaths:
          materialized?.restrictionPaths ?? humanReworkRestrictionPaths,
        workspaceCheckpointRef: attemptCheckpointRef,
        db,
      },
    );

    // ADR-166 E-EH-11: a gate's agent turn was fenced — a newer generation
    // owns the run; record no verdict, fail no node, leave the traversal.
    if (gateOutcome.fenced) {
      const execution = getExecution();

      log2.warn(
        {
          nodeId: node.id,
          nodeAttemptId,
          assignmentId: execution?.client.assignment.id,
          assignmentEpoch: execution?.client.assignment.epoch,
        },
        "driver-yielded",
      );

      return { kind: "driver_yielded" };
    }

    if (!gateOutcome.ok) {
      const errorReason = gateOutcome.blockingFailureReason;
      const errorCode = errorReason ? "ACP_PROTOCOL" : "PRECONDITION";
      const failedOutcome = await failNodeAndBreak({
        db,
        runId,
        nodeId: node.id,
        nodeAttemptId,
        acpSessionId: result.acpSessionId,
        failureSite: "blocking_gate_failed",
        patch: { errorCode },
        errorReason,
        retainFailedOutputs: recorder.retainFailedOutputs,
        log: log2,
      });

      log2.warn(
        {
          nodeId: node.id,
          gateId: gateOutcome.blockingFailedGateId,
          reason: errorReason,
        },
        "blocking gate failed — node Failed",
      );

      return failedOutcome;
    }
    if (gateEvidence) await confirmGateEvidence(gateEvidence);

    decideVerdict = gateOutcome.verdict as DecideVerdict | undefined;
  }

  return { kind: "ok", decideVerdict };
}

type CaptureArtifactsArgs = {
  loaded: LoadedRun;
  node: CompiledNode;
  runId: string;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  artifactEnforcementActive: boolean;
  planReviewCaptureTarget: PlanReviewCaptureTarget | undefined;
  planReviewState: PostActionPlanReviewState;
  result: NodeResult;
  recorder: OutputArtifactRecorder;
  aiFilesPromoted: boolean;
  runtimeRoot: string;
  db: Db;
  rootDb: Db;
  opts: RunGraphOptions;
  log: typeof graphLog;
};

async function capturePlanReviewNodeArtifacts(
  args: CaptureArtifactsArgs,
  planReviewCapturedArtifactIds: Set<string>,
): Promise<CaptureArtifactsOutcome> {
  const {
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    planReviewCaptureTarget,
    planReviewState,
    result,
    db,
    opts,
    log: log2,
  } = args;

  if (!planReviewCaptureTarget || !planReviewState.bindings) {
    return { kind: "ok" };
  }

  try {
    const captured = await capturePlanReviewArtifacts({
      db,
      runId,
      bindings: planReviewState.bindings,
      resolvedObjectIds: planReviewState.resolvedObjectIds,
      maxBytes: nodeOutputMaxBytes(),
      transportForHost: opts.executionHosts?.transport
        ? async () => opts.executionHosts!.transport!
        : undefined,
    });
    const definitions = new Map(
      (node.output?.produces ?? []).map((produces) => [produces.id, produces]),
    );
    const planDocumentDefinition = definitions.get(
      planReviewCaptureTarget.settings.plan_document_artifact,
    );
    const planReviewDefinition = definitions.get(
      planReviewCaptureTarget.settings.plan_review_artifact,
    );

    if (!planDocumentDefinition || !planReviewDefinition) {
      throw new MaisterError(
        "CONFIG",
        `Plan-review artifacts are not declared on producer ${node.id}`,
      );
    }

    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${planDocumentDefinition.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: planDocumentDefinition.id,
        kind: "plan",
        producer: "runner",
        locator: {
          kind: "execution-object",
          objectId: captured.planDocument.objectId,
        },
        hash: captured.planDocument.hash,
        sizeBytes: captured.planDocument.bytes,
        validity: "current",
        requiredFor: planDocumentDefinition.requiredFor,
        visibility: planDocumentDefinition.visibility ?? "internal",
        retention: planDocumentDefinition.retention ?? "run",
      },
      db,
    );
    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${planReviewDefinition.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: planReviewDefinition.id,
        kind: "plan",
        producer: "runner",
        locator: {
          kind: "execution-object",
          objectId: captured.planReview.objectId,
        },
        hash: captured.planReview.hash,
        sizeBytes: captured.planReview.bytes,
        validity: "current",
        requiredFor: planReviewDefinition.requiredFor,
        visibility: planReviewDefinition.visibility ?? "internal",
        retention: planReviewDefinition.retention ?? "run",
      },
      db,
    );
    planReviewCapturedArtifactIds.add(planDocumentDefinition.id);
    planReviewCapturedArtifactIds.add(planReviewDefinition.id);
    log2.info(
      {
        nodeId: node.id,
        reviewNodeId: planReviewCaptureTarget.reviewNode.id,
        nodeAttemptId,
        planDocumentArtifactId: planDocumentDefinition.id,
        planDocumentHash: captured.planDocument.hash,
        planDocumentBytes: captured.planDocument.bytes,
        planReviewArtifactId: planReviewDefinition.id,
        planReviewHash: captured.planReview.hash,
        planReviewBytes: captured.planReview.bytes,
      },
      "plan-review output artifacts captured",
    );

    return { kind: "ok" };
  } catch (err) {
    if (isProjectionTransactionUnavailable(err)) throw err;
    const error = isMaisterError(err)
      ? err
      : new MaisterError("CRASH", asError(err).message, {
          cause: asError(err),
        });

    log2.warn(
      { nodeId: node.id, nodeAttemptId, code: error.code },
      "plan-review output capture failed — node Failed",
    );

    return failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "plan_review_capture_failed",
      patch: { errorCode: error.code, stdout: error.message },
      errorReason: refusalReason(error),
      log: log2,
    });
  }
}

async function captureSingleDeclaredArtifact(
  args: CaptureArtifactsArgs,
  produces: OutputDeclaration,
  nodeRunDir: string,
): Promise<CaptureArtifactsOutcome> {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    result,
    recorder,
    runtimeRoot,
    db,
    rootDb,
    opts,
    log: log2,
  } = args;

  const visual = recorder.addressedVisualOutputs.find(
    ({ id }) => id === produces.id,
  );

  if (visual) {
    try {
      await recorder.recordVisualArtifact(visual, "current");

      return { kind: "ok" };
    } catch (error) {
      if (
        isFlowDriverClaimLost(error) ||
        isFencedError(error) ||
        isProjectionTransactionUnavailable(error)
      ) {
        throw error;
      }
      const refusal = isMaisterError(error)
        ? error
        : new MaisterError("CRASH", "Visual output capture failed", {
            cause: error,
          });
      const reason = refusalReason(refusal);
      const failedOutcome = await failNodeAndBreak({
        db,
        runId,
        nodeId: node.id,
        nodeAttemptId,
        acpSessionId: result.acpSessionId,
        failureSite: "visual_output_capture_refused",
        patch: {
          errorCode: refusal.code,
          stdout: "Visual output could not be retained",
        },
        errorReason: reason,
        retainFailedOutputs: () => recorder.recordFiles("failed"),
        log: log2,
      });

      log2.warn(
        {
          nodeAttemptId,
          artifactId: visual.id,
          code: refusal.code,
          reason,
        },
        "visual-output-capture-refused",
      );

      return failedOutcome;
    }
  }

  if (produces.path !== undefined) {
    // File kind: verify a regular file exists under the run dir.
    // stat().isFile() (not access()) so an empty/dot path resolving to
    // the run directory is rejected, never recorded as a file artifact.
    const filePath = path.join(nodeRunDir, produces.path);
    let fileOk = false;

    try {
      fileOk = (await stat(filePath)).isFile();
    } catch {
      fileOk = false;
    }

    if (!fileOk) {
      const msg = `produced output file ${produces.path} not found for artifact ${produces.id}`;

      log2.warn({ nodeId: node.id, artifactId: produces.id }, msg);

      return failNodeAndBreak({
        db,
        runId,
        nodeId: node.id,
        nodeAttemptId,
        acpSessionId: result.acpSessionId,
        failureSite: "declared_file_missing",
        patch: { errorCode: "PRECONDITION", stdout: msg },
        log: log2,
      });
    }

    const preview =
      produces.visibility === "shared"
        ? await captureExternalArtifactText({
            locatorPath: produces.path,
            projectSlug: loaded.projectSlug,
            runId,
            runtimeRoot,
          })
        : undefined;

    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${produces.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: produces.id,
        kind: produces.kind,
        producer: "runner",
        locator: {
          kind: "file",
          path: produces.path,
          ...(preview ? { externalTextPreview: preview } : {}),
        },
        validity: "current",
        requiredFor: produces.requiredFor,
        visibility: produces.visibility ?? "internal",
        retention: produces.retention ?? "run",
      },
      db,
    );

    return { kind: "ok" };
  }

  if (
    loaded.workspace?.ownershipKind === "host_owned" &&
    (produces.kind === "diff" || produces.kind === "commit_set")
  ) {
    const workspace = loaded.workspace;
    const current = await getCurrentArtifact(runId, produces.id, db);

    if (
      current?.nodeAttemptId === nodeAttemptId &&
      current.locator.kind === "execution-object"
    ) {
      return { kind: "ok" };
    }
    if (!workspace.baseCommit) {
      throw new MaisterError(
        "PRECONDITION",
        "The assigned workspace has no pinned base for a Git artifact",
      );
    }
    const source = {
      db: rootDb,
      workspace,
      signal: opts.driver?.signal ?? AbortSignal.timeout(12_000),
    };
    const { reference, sizeBytes } =
      produces.kind === "diff"
        ? await readAddressedWorkspacePatch({
            ...source,
            range: { base: workspace.baseCommit },
          })
        : await readAddressedHeadCommitSet({
            ...source,
            base: workspace.baseCommit,
          });

    await recorder.recordSealedArtifact(
      db,
      produces,
      { ...reference, sizeBytes },
      "current",
    );

    return { kind: "ok" };
  }

  if (produces.kind === "diff") {
    // Diff kind: always record with git-range locator. The range
    // (merge-base vs main → immutable head SHA, EMPTY_TREE /
    // branch-name fallbacks) is shared with the M29 mutation sensor
    // via resolveDiffRange (ADR-074) — recording and gates must
    // compute byte-identical locators.
    const range = await resolveDiffRange({
      worktreePath: requireProjectFlowRun(loaded).workspace.worktreePath,
      branch: requireProjectFlowRun(loaded).workspace.branch,
    });

    if (range.headError !== undefined) {
      // no real git repo — keep the branch name
      log2.warn(
        {
          nodeId: node.id,
          branch: requireProjectFlowRun(loaded).workspace.branch,
          err: range.headError,
        },
        "resolveRefSha failed — storing mutable branch headRef",
      );
    }

    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${produces.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: produces.id,
        kind: "diff",
        producer: "runner",
        locator: {
          kind: "git-range",
          baseCommit: range.base,
          headRef: range.head,
        },
        validity: "current",
        requiredFor: produces.requiredFor,
        visibility: produces.visibility ?? "internal",
        retention: produces.retention ?? "run",
      },
      db,
    );

    return { kind: "ok" };
  }

  if (produces.kind === "commit_set") {
    // Commit set kind: always record with git-log locator. baseRef is
    // the merge-base against main (same resolution as the diff kind) so
    // the payload renders `git log baseRef..headRef` = the branch's own
    // commits. Storing the branch name as baseRef (as before) resolved
    // baseRef == headRef → an empty/wrong log. Branch-name fallback only
    // when git is unavailable (synthetic-flow test envs).
    let baseRef = requireProjectFlowRun(loaded).workspace.branch;

    try {
      baseRef = await resolveBaseRef({
        worktreePath: requireProjectFlowRun(loaded).workspace.worktreePath,
        branch: requireProjectFlowRun(loaded).workspace.branch,
        mainBranch: "main",
      });
    } catch (err) {
      log2.warn(
        {
          nodeId: node.id,
          branch: requireProjectFlowRun(loaded).workspace.branch,
          err: (err as Error).message,
        },
        "resolveBaseRef failed — storing mutable branch baseRef for commit_set",
      );
    }

    // F3: store the immutable head SHA; branch-name fallback when git
    // is unavailable (synthetic-flow test envs).
    let headRef = requireProjectFlowRun(loaded).workspace.branch;

    try {
      headRef = await resolveRefSha(
        requireProjectFlowRun(loaded).workspace.worktreePath,
        requireProjectFlowRun(loaded).workspace.branch,
      );
    } catch (err) {
      // no real git repo — keep the branch name
      log2.warn(
        {
          nodeId: node.id,
          branch: requireProjectFlowRun(loaded).workspace.branch,
          err: (err as Error).message,
        },
        "resolveRefSha failed — storing mutable branch headRef",
      );
    }

    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${produces.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: produces.id,
        kind: "commit_set",
        producer: "runner",
        locator: {
          kind: "git-log",
          baseRef,
          headRef,
        },
        validity: "current",
        requiredFor: produces.requiredFor,
        visibility: produces.visibility ?? "internal",
        retention: produces.retention ?? "run",
      },
      db,
    );

    return { kind: "ok" };
  }

  // F1 catch-all: any other declared kind with no `path` and not
  // diff/commit_set (lint_report, ai_judgment, human_note,
  // test_report, …). The canonical event consumer already captures
  // the host transcript; persist the bounded projection inline and
  // never probe an execution host's run directory.
  const stdoutText = result.stdout ?? "";

  if (stdoutText.trim().length > 0) {
    await recordCurrentArtifact(
      {
        id: `run:${nodeAttemptId}:${produces.id}`,
        runId,
        nodeAttemptId,
        nodeId: node.id,
        attempt: nodeAttemptNumber,
        artifactDefId: produces.id,
        kind: produces.kind,
        producer: "runner",
        locator: {
          kind: "inline",
          // Cap inline payload to match the ledger's 1 MB stdout
          // cap (runner-cli buffers up to 4 MB) — bound the row.
          text: stdoutText.slice(0, 1024 * 1024),
        },
        validity: "current",
        requiredFor: produces.requiredFor,
        visibility: produces.visibility ?? "internal",
        retention: produces.retention ?? "run",
      },
      db,
    );
  }

  return { kind: "ok" };
}

async function verifyProducedArtifactsPresent(
  args: CaptureArtifactsArgs,
): Promise<CaptureArtifactsOutcome> {
  const { node, runId, nodeAttemptId, result, db, log: log2 } = args;

  if (!node.output?.produces) {
    return { kind: "ok" };
  }

  let missingId: string | undefined;

  for (const produces of node.output.produces) {
    const current = await getCurrentArtifact(runId, produces.id, db);

    if (!current) {
      missingId = produces.id;
      break;
    }

    // A current row exists but from a PRIOR attempt — THIS attempt did not
    // re-produce the declared output (e.g. empty stdout on a rework run).
    // Leaving the prior row current would let stale evidence satisfy
    // review/merge readiness, so retire it (FSM current → failed) and fail
    // the node just as a never-produced output would.
    if (current.nodeAttemptId !== nodeAttemptId) {
      await failArtifact(current.id, db);
      missingId = produces.id;
      break;
    }
  }

  if (!missingId) {
    return { kind: "ok" };
  }

  const msg = `${missingId} declared but not produced`;
  const failedOutcome = await failNodeAndBreak({
    db,
    runId,
    nodeId: node.id,
    nodeAttemptId,
    acpSessionId: result.acpSessionId,
    failureSite: "declared_artifact_not_produced",
    patch: { errorCode: "PRECONDITION", stdout: msg },
    log: log2,
  });

  log2.warn({ nodeId: node.id, artifactId: missingId }, msg);

  return failedOutcome;
}

export async function captureAndRecordNodeArtifacts(
  args: CaptureArtifactsArgs,
): Promise<CaptureArtifactsOutcome> {
  const {
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    artifactEnforcementActive,
    result,
    recorder,
    aiFilesPromoted,
    runtimeRoot,
    db,
    rootDb,
    opts,
    log: log2,
  } = args;

  const planReviewCapturedArtifactIds = new Set<string>();
  const planReviewOutcome = await capturePlanReviewNodeArtifacts(
    args,
    planReviewCapturedArtifactIds,
  );

  if (planReviewOutcome.kind === "fail") {
    return planReviewOutcome;
  }

  // M12 (T3.2): output artifact recording — path/diff/commit_set kinds plus
  // the F1 catch-all inline producer for every OTHER declared kind
  // (lint_report/ai_judgment/etc.), sourced from the node's captured output.
  // Only active when engine_min >= 1.2.0. Runs AFTER action success AND
  // gates pass, BEFORE markNodeSucceeded.
  if (artifactEnforcementActive && node.output?.produces) {
    const nodeRunDir = runDirPath(runtimeRoot, loaded.projectSlug, runId);

    const missing = recorder.fileOutputs.find(
      (file) =>
        !planReviewCapturedArtifactIds.has(file.id) &&
        !recorder.files.has(file.id),
    );

    if (missing) {
      const failedOutcome = await failNodeAndBreak({
        db,
        runId,
        nodeId: node.id,
        nodeAttemptId,
        acpSessionId: result.acpSessionId,
        failureSite: "workload_artifact_unavailable",
        patch: {
          errorCode: "PRECONDITION",
          stdout: `Missing or invalid declared file for artifact ${missing.id}`,
        },
        retainFailedOutputs: () => recorder.recordFiles("failed"),
        log: log2,
      });

      log2.warn(
        { nodeAttemptId, artifactId: missing.id },
        "workload-artifact-unavailable",
      );

      return failedOutcome;
    }

    for (const produces of node.output.produces) {
      if (
        planReviewCapturedArtifactIds.has(produces.id) ||
        recorder.files.has(produces.id)
      ) {
        continue;
      }

      const outcome = await captureSingleDeclaredArtifact(
        args,
        produces,
        nodeRunDir,
      );

      if (outcome.kind === "fail") {
        return outcome;
      }
    }

    if (!aiFilesPromoted) await recorder.recordFiles("current");
  }

  // F1 §3.6 backstop: every declared output MUST have a current artifact by
  // node finish, else the node fails. Catches kinds the producers above
  // could not source (for example, empty canonical stdout) so a `requiredFor`
  // output is never silently skipped while the run reaches Review.
  if (artifactEnforcementActive) {
    const backstopOutcome = await verifyProducedArtifactsPresent(args);

    if (backstopOutcome.kind === "fail") {
      return backstopOutcome;
    }
  }

  // M12 (T3.3): record default artifacts at node finish.
  await recordDefaultArtifacts(
    {
      runId,
      nodeAttemptId,
      nodeId: node.id,
      attempt: nodeAttemptNumber,
      workspace: loaded.workspace,
      sourceDb: rootDb,
      signal: opts.driver?.signal,
    },
    db,
  ).catch((err) => {
    log2.warn(
      { nodeId: node.id, err: (err as Error).message },
      "recordDefaultArtifacts failed (non-fatal)",
    );
  });

  return { kind: "ok" };
}
