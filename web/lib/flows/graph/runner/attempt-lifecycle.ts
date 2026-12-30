import "server-only";

import { readRetainedIsolationDemand, requiresIsolation } from "@/lib/execution-host/operation-demand";
import { resolveSessionPolicy } from "../session-policy";

import type {
  RetryPolicy,
  SessionPolicy,
  WorkspacePolicy,
} from "@/lib/config.schema";
import type { NodeAttempt, NodeAttemptOutputContract } from "@/lib/db/schema";
import type { MaisterErrorCode } from "@/lib/errors";
import type { DeclaredAiWorkspaceFile } from "@/lib/execution-host/workspace-output-verification-control";
import type { ExecutionFlowContext } from "../../types";
import type { AgentExecution } from "../../runner-agent";
import type { CompiledNode } from "../compile";
import type { RestrictionPathSet } from "../mutation-check";
import type { ResolvedPlanReviewObjectIds } from "../plan-review-artifact";
import type { Db } from "@/lib/execution-host/db";
import type {
  ResumeClassification,
  RunnerGraphEnv,
  RunnerTraversalState,
} from "./admission";

import { and, eq } from "drizzle-orm";

import { WORKSPACE_GIT_CHECKPOINT_PREFIX } from "../../../../../runtime/workspace-prepare";
import {
  FlowWorkloadContinuationPending,
  runAddressedGitOperation,
} from "../../addressed-workload";
import {
  applyFreshAttemptContextFilter,
  buildCompanyContext,
  buildContext,
} from "../../context";
import { getArtifactsForRun, getCurrentArtifact } from "../artifact-store";
import {
  assertFlowDriverClaim,
  assertFlowDriverCommit,
  FlowDriverClaimLost,
  isFlowDriverClaimLost,
} from "../driver-claim";
import { persistFinishContinuation } from "../finish-continuation";
import {
  appendNodeAttempt,
  getNodeAttemptsForRun,
  latestAttemptForNode,
  markCoordinatorResumedRunning,
  markNodeFailed,
  markNodeRunning,
  setCheckpointRef,
  setSessionFallback,
} from "../ledger";
import { captureNodeStartHead, runDirPath } from "../mutation-check";
import { isAiOutputNodeType } from "../output-repair";
import { planReviewOutputBindings } from "../plan-review-artifact";
import { FlowPromptContinuationPending } from "../prompt-owner";
import {
  effectiveAttempts,
  nonCorrectionAttemptCount,
} from "../rework-baseline";
import { writeRunContext } from "../run-context";
import {
  asError,
  executorFromRunnerSnapshot,
  isCompanyFlowRun,
  requireProjectFlowRun,
} from "../runner-core";
import {
  applyWorkspacePolicy,
  captureCheckpoint,
} from "../workspace-checkpoint";

import { prepareNodeCapabilitiesAndEnforcement } from "./capabilities";
import {
  evaluateAutoRetryEligibility,
  planReviewCaptureTargetForProducer,
} from "./graph-utils";
import { resolveNodeArtifactContents } from "./node-action";
import {
  executeNodeWithOutputRepair,
  type OutputRepairPlanReviewState,
} from "./output-repair-loop";
import {
  HARD_NODE_EXECUTION_CEILING,
  refusalReason,
  type AutoRetryDecision,
  type GatePermissionContinuation,
  type MaterializedNodeCapabilities,
  type NodeAttemptContext,
  type OutputRepairLoopOutcome,
  type PlanReviewCaptureTarget,
  type RunGraphOptions,
} from "./types";

import { getAmbientBrainProjection } from "@/lib/brain/ambient";
import { materializeProjectBundlesIntoWorktree } from "@/lib/capabilities/materialize-bundle";
import { sessionNameForPackageNode } from "@/lib/capabilities/package-delivery";
import { artifactInstances, nodeAttempts, runs } from "@/lib/db/schema";
import { clearFailedCoordinatorWake } from "@/lib/domain-events/coordinator-wake-intent";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { settleFlowNodeQuestionWait } from "@/lib/services/flow-node-question";
import { isFencedError } from "@/lib/execution-host";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { requireFlowWorktree } from "@/lib/execution-host/legacy-workspace";
import { staleSessionBinding } from "@/lib/execution-host/session-binding";
import {
  attemptCheckpointKey,
  verifiedAttemptCheckpoint,
} from "@/lib/execution-host/workspace-checkpoint";
import { declaredAiWorkspaceFiles } from "@/lib/execution-host/workspace-output-verification-control";
import { autoRetryMaxAttempts } from "@/lib/instance-config";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import { checksFromSnapshot } from "@/lib/runs/execution-policy";
import { resolveNodeResumeSessionId } from "@/lib/runs/node-resume-session";
import { evaluateTargetSessionEligibility } from "@/lib/runs/rework-session-eligibility";
import { releaseSlotOnIdle } from "@/lib/scheduler";
import {
  commitConditionWaitPark,
  finishConditionWaitResume,
  prepareConditionWait,
} from "@/lib/waits/lifecycle";
import { maximumWaitSeconds } from "@/lib/waits/config";
import { resolveRefSha } from "@/lib/worktree";

export function isAgentNodeType(nodeType: string): boolean {
  return (
    nodeType === "ai_coding" ||
    nodeType === "judge" ||
    nodeType === "orchestrator" ||
    nodeType === "consensus"
  );
}

export function addressedGitOwner(env: RunnerGraphEnv) {
  const driver = env.driver;

  if (
    driver?.claim.scope !== "assignment" ||
    driver.claim.assignmentId !== env.loaded.run.executionAssignmentId
  ) {
    throw new MaisterError(
      "CHECKPOINT",
      "An assigned Flow driver is required for the workspace Git operation",
    );
  }

  return {
    runId: env.runId,
    assignmentId: driver.claim.assignmentId,
    signal: driver.signal,
    assertDriver: (tx: Db) => assertFlowDriverClaim(tx, driver.claim),
    assertCommit: (tx: Db) => assertFlowDriverCommit(tx, driver.claim),
  };
}

export async function applyGraphWorkspacePolicy(
  env: RunnerGraphEnv,
  policy: Exclude<WorkspacePolicy, "keep">,
  checkpointRef: string | null,
  operationKey: string,
  targetNodeId: string | null | undefined,
): Promise<void> {
  const {
    loaded,
    db,
    rootDb,
    runId,
    addressedProject,
    worktreePath,
    log: log2,
  } = env;

  if (addressedProject) {
    const verified = targetNodeId
      ? await verifiedAttemptCheckpoint(db, runId, targetNodeId)
      : null;

    if (!verified || verified.ref !== checkpointRef) {
      throw new MaisterError(
        "PRECONDITION",
        "The selected workspace requires a retained checkpoint for this policy",
        { details: { reason: "workspace_checkpoint_unknown" } },
      );
    }
    const owner = addressedGitOwner(env);

    await runAddressedGitOperation(
      rootDb,
      {
        ...owner,
        kind: "workspace.restore",
        operationKey,
        checkpointId: verified.id,
        ...(policy === "fresh-attempt" ? { policy } : {}),
      },
      owner.signal,
    );
    log2.debug(
      {
        runId,
        targetNodeId,
        workspacePolicy: policy,
        checkpointId: verified.id,
      },
      "verified workspace restore for graph re-entry",
    );

    return;
  }

  const checkpointWorktree = requireFlowWorktree(worktreePath);

  if (!checkpointRef) {
    throw new MaisterError(
      "CHECKPOINT",
      "The workspace checkpoint is unavailable",
    );
  }
  const project = requireProjectFlowRun(loaded);

  await applyWorkspacePolicy({
    policy,
    worktreePath: checkpointWorktree,
    checkpointRef,
    rematerialize:
      policy === "fresh-attempt"
        ? () =>
            materializeProjectBundlesIntoWorktree({
              runId,
              projectId: project.run.projectId,
              delivery: project.run.resolvedCapabilitySet?.delivery,
              worktreePath: checkpointWorktree,
              baseBranch: project.workspace.baseBranch ?? "main",
              db,
            })
        : undefined,
  });
}

export async function scheduleAutoRetry(
  env: RunnerGraphEnv,
  node: CompiledNode,
  code: MaisterErrorCode,
  state: {
    nodeAttemptNumber: number;
    attemptCheckpointRef: string | null;
    errorReason?: Parameters<
      typeof evaluateAutoRetryEligibility
    >[0]["errorReason"];
  },
): Promise<AutoRetryDecision> {
  const { loaded, runId, addressedProject, worktreePath, log: log2 } = env;
  const explicit = (node.source.node as { retry_policy?: RetryPolicy })
    .retry_policy;
  const eligibility = evaluateAutoRetryEligibility({
    nodeType: node.nodeType,
    retrySafe: node.retrySafe,
    explicitRetryPolicy: explicit,
    executionPolicy: loaded.run.executionPolicy ?? null,
    maxAutoRetryAttempts: autoRetryMaxAttempts(),
    code,
    nodeAttemptNumber: state.nodeAttemptNumber,
    errorReason: state.errorReason,
  });

  if (!eligibility.eligible) {
    if (eligibility.exhausted) {
      log2.warn(
        { nodeId: node.id, code, attempts: eligibility.attempts },
        "[retry] exhausted",
      );
    }

    return eligibility.decision;
  }

  const { retryPolicy } = eligibility;

  if (retryPolicy.workspace !== "keep") {
    if (!state.attemptCheckpointRef && !addressedProject) {
      requireFlowWorktree(worktreePath);
      log2.warn(
        { nodeId: node.id, workspacePolicy: retryPolicy.workspace },
        "[retry] no checkpoint_ref — workspace policy degraded to keep",
      );
    } else {
      try {
        await applyGraphWorkspacePolicy(
          env,
          retryPolicy.workspace,
          state.attemptCheckpointRef,
          `rewind:${state.attemptCheckpointRef}`,
          node.id,
        );
      } catch (err) {
        if (
          err instanceof FlowWorkloadContinuationPending ||
          isFencedError(err) ||
          isFlowDriverClaimLost(err)
        ) {
          throw err;
        }
        log2.error(
          { nodeId: node.id, err: asError(err).message },
          "[retry] workspace apply failed — retry abandoned (normal failure)",
        );

        return "fail";
      }
    }
  }

  // Funnel the policy-driven retry (no explicit author retry_policy) through
  // the exec-policy audit boundary; an author retry_policy is ADR-080's own
  // mechanism and is not an execution-policy autonomy action.
  if (!eligibility.isExplicitPolicy) {
    logExecPolicyAction({
      runId,
      kind: "auto_retried",
      detail: {
        nodeId: node.id,
        code,
        attempt: state.nodeAttemptNumber,
        maxAttempts: retryPolicy.attempts,
      },
    });
  }

  log2.info(
    {
      nodeId: node.id,
      code,
      attempt: state.nodeAttemptNumber,
      maxAttempts: retryPolicy.attempts,
      workspacePolicy: retryPolicy.workspace,
    },
    "[retry] scheduling auto-retry",
  );

  return "retry";
}

export async function recordActionFailure(
  env: RunnerGraphEnv,
  node: CompiledNode,
  nodeAttemptId: string,
  failure: Parameters<typeof markNodeFailed>[1],
  state: { nodeAttemptNumber: number; attemptCheckpointRef: string | null },
): Promise<AutoRetryDecision> {
  const decision = await scheduleAutoRetry(env, node, failure.errorCode, {
    ...state,
    errorReason: failure.errorReason,
  });

  if (decision === "retry" && env.driver) {
    await env.db.transaction(async (tx: Db) => {
      await markNodeFailed(nodeAttemptId, failure, tx);
      await persistFinishContinuation(tx, env.runId, nodeAttemptId, {
        version: 1,
        targetNodeId: node.id,
        injectedVars: {},
        sessionPolicy: "new_session",
        autoRetry: true,
      });
    });
  } else {
    await markNodeFailed(nodeAttemptId, failure, env.db);
  }

  return decision;
}

export type PrepareNodeAttemptOutcome =
  | { kind: "ready"; attempt: NodeAttemptContext }
  | { kind: "break"; needsInput: boolean; checkpointed: boolean };

async function writePreNodeRunContext(
  env: RunnerGraphEnv,
  state: RunnerTraversalState,
  currentNodeId: string,
): Promise<void> {
  const {
    loaded,
    db,
    runId,
    worktreePath,
    clarificationContext,
    log: log2,
  } = env;

  if (!env.runContextWriteSafe || !worktreePath || isCompanyFlowRun(loaded)) {
    return;
  }

  // ADR-122 ambient P7: recall the run-level brain projection HERE (this
  // scope has db + policy) and pass it INTO writeRunContext as plain data
  // so buildRunContext stays pure. Best-effort — never throws (a failure
  // inside returns undefined), never fails the run.
  state.lastBrain = await getAmbientBrainProjection({
    db,
    projectId: loaded.run.projectId,
    brainContext: loaded.run.brainContext ?? null,
    taskTitle: loaded.task.title,
    taskPrompt: loaded.task.prompt,
    runId,
    nodeAttemptId: null,
  });

  await writeRunContext({
    resultContract: loaded.run.resultContract,
    knowledgeAccess: loaded.run.knowledgeAccess,
    runId,
    worktreePath,
    taskPrompt: loaded.task.prompt,
    effectivePrompt: clarificationContext?.effectivePrompt,
    clarifications: clarificationContext?.clarifications,
    db,
    brain: state.lastBrain,
    excludeNodeId:
      state.pendingFreshAttemptExcludeNodeId === currentNodeId
        ? currentNodeId
        : null,
  }).catch((err) =>
    log2.debug({ err: asError(err).message }, "[run-context] write skipped"),
  );
}

type AppendAttemptArgs = {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  node: CompiledNode;
  declaredSessionName: string;
  nodeSessionName: string;
  nodeSession: NodeAttemptContext["nodeSession"];
  usesNamedSession: boolean;
  nodeRunnerSnapshot: NodeAttemptContext["nodeRunnerSnapshot"];
  nodeExecutor: NodeAttemptContext["nodeExecutor"];
  startsFresh: boolean;
  isCrashResume: boolean;
  isFailedNodeRestart: boolean;
  resumeNodeId: string | null;
  crashResumeCheckpoint: NonNullable<
    RunGraphOptions["crashResume"]
  >["checkpoint"];
  getExecution: () => AgentExecution | null;
};

async function appendFreshNodeAttempt(args: AppendAttemptArgs): Promise<{
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  attemptCheckpointRef: string | null;
  attemptResumeSessionId: string | undefined;
  startsFresh: boolean;
}> {
  const {
    env,
    state,
    node,
    declaredSessionName,
    nodeSessionName,
    nodeSession,
    usesNamedSession,
    nodeRunnerSnapshot,
    nodeExecutor,
    isCrashResume,
    isFailedNodeRestart,
    resumeNodeId,
    crashResumeCheckpoint,
    getExecution,
  } = args;
  const {
    loaded,
    db,
    runId,
    worktreePath,
    driver,
    waitAssignmentId,
    log: log2,
  } = env;

  let startsFresh = args.startsFresh;
  let attemptResumeSessionId: string | undefined;
  let attemptCheckpointRef: string | null = null;
  let appendSessionPolicy: SessionPolicy | undefined = startsFresh
    ? "new_session"
    : undefined;
  let exhaustedSessionFallback = false;

  const claimsFailedNodeRestart =
    isFailedNodeRestart && state.pendingSessionPolicy?.nodeId === node.id;

  if (
    state.pendingSessionPolicy &&
    state.pendingSessionPolicy.nodeId === node.id
  ) {
    appendSessionPolicy = state.pendingSessionPolicy.policy;
    state.pendingSessionPolicy = null;

    const prior =
      appendSessionPolicy === "resume"
        ? await latestAttemptForNode(runId, node.id, db)
        : null;

    if (appendSessionPolicy === "resume" && !isCrashResume) {
      const eligibility = await evaluateTargetSessionEligibility(db, {
        runId,
        targetNodeId: node.id,
        declaredSessionName,
        delivery: isCompanyFlowRun(loaded)
          ? undefined
          : loaded.run.resolvedCapabilitySet?.delivery,
        targetRunner: nodeRunnerSnapshot,
        targetFallbackAgent: nodeExecutor.agent,
      });

      if (!eligibility.eligible && eligibility.reason !== "no_prior_session") {
        exhaustedSessionFallback = true;
        appendSessionPolicy = "new_session";
        log2.warn(
          {
            runId,
            targetNodeId: node.id,
            reason: eligibility.reason,
            sessionFallback: true,
          },
          "rework target session lost eligibility at execution time — falling back to new_session",
        );
      }
    }
    if (
      prior?.errorReason === "context_exhausted" &&
      prior.acpSessionId &&
      appendSessionPolicy === "resume"
    ) {
      exhaustedSessionFallback = true;
      appendSessionPolicy = "new_session";
    }
    startsFresh ||= appendSessionPolicy === "new_session";
    if (appendSessionPolicy === "resume") {
      attemptResumeSessionId = prior?.acpSessionId ?? undefined;
      if (
        !attemptResumeSessionId &&
        isCrashResume &&
        node.id === resumeNodeId
      ) {
        attemptResumeSessionId =
          (await resolveNodeResumeSessionId(db, {
            runId,
            nodeId: node.id,
            sessionName: nodeSessionName,
          })) ?? undefined;
      }
    }
  }

  const execution = getExecution();
  const appended = await db.transaction(async (tx: Db) => {
    if (claimsFailedNodeRestart && crashResumeCheckpoint) {
      await tx
        .update(artifactInstances)
        .set({ validity: "stale" })
        .where(
          and(
            eq(artifactInstances.runId, runId),
            eq(
              artifactInstances.nodeAttemptId,
              crashResumeCheckpoint.attemptId,
            ),
            eq(artifactInstances.validity, "current"),
          ),
        );
    }
    const row = await appendNodeAttempt({
      runId,
      nodeId: node.id,
      nodeType: node.nodeType,
      // M30 (ADR-080): the prior iteration scheduled this re-entry.
      autoRetry: state.pendingAutoRetryNodeId === node.id,
      sessionPolicy: appendSessionPolicy,
      executionAssignmentId:
        (claimsFailedNodeRestart || worktreePath === undefined) &&
        driver?.claim.scope === "assignment"
          ? driver.claim.assignmentId
          : driver || isAgentNodeType(node.nodeType)
            ? (execution?.client.assignment.id ?? null)
            : null,
      db: tx,
    });

    const hasSharedNamedHandle =
      !startsFresh &&
      nodeSessionName === declaredSessionName &&
      usesNamedSession &&
      Boolean(nodeSession?.acpSessionId);

    if (
      exhaustedSessionFallback ||
      (appendSessionPolicy === "resume" &&
        !attemptResumeSessionId &&
        !hasSharedNamedHandle)
    ) {
      await setSessionFallback(row.id, tx);
    }

    // Keep the restart intent until its new attempt is durable.
    if (driver) {
      await tx
        .update(runs)
        .set({
          currentStepId: node.id,
          failedChildWakeAt: null,
          ...(claimsFailedNodeRestart ? { resumeStartedAt: null } : {}),
        })
        .where(eq(runs.id, runId));
    }

    if (
      state.recoveredConflict?.continuation?.targetNodeId === node.id &&
      waitAssignmentId
    ) {
      await finishConditionWaitResume(
        tx,
        state.recoveredConflict.id,
        waitAssignmentId,
      );
    }

    return row;
  });

  if (state.recoveredConflict?.continuation?.targetNodeId === node.id) {
    state.recoveredConflict = null;
  }
  if (state.pendingAutoRetryNodeId === node.id) {
    state.pendingAutoRetryNodeId = null;
  }

  const nodeAttemptId = appended.id;

  state.currentAttemptId = nodeAttemptId;
  const nodeAttemptNumber = appended.attempt;

  if (
    worktreePath &&
    !isCompanyFlowRun(loaded) &&
    (node.nodeType === "ai_coding" || node.nodeType === "cli")
  ) {
    try {
      const ck = await captureCheckpoint({
        worktreePath,
        namespace: "checkpoints",
        runId,
        id: nodeAttemptId,
      });

      await setCheckpointRef(nodeAttemptId, ck.ref, db);
      attemptCheckpointRef = ck.ref;
      log2.debug(
        { nodeId: node.id, nodeAttemptId, checkpointRef: ck.ref },
        "[checkpoint] pre-attempt checkpoint captured",
      );
    } catch (err) {
      log2.warn(
        { nodeId: node.id, nodeAttemptId, err: asError(err).message },
        "[checkpoint] capture failed — checkpoint_ref null, policies degrade to keep",
      );
    }
  }

  return {
    nodeAttemptId,
    nodeAttemptNumber,
    attemptCheckpointRef,
    attemptResumeSessionId,
    startsFresh,
  };
}

async function syncAttemptBaselineAndStartHead(args: {
  env: RunnerGraphEnv;
  node: CompiledNode;
  attempts: NodeAttempt[];
  lastForNode: NodeAttempt | undefined;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  resumingThisNode: boolean;
  isHumanReworkGatesResume: boolean;
  attemptCheckpointRef: string | null;
}): Promise<string | null> {
  const {
    env,
    node,
    attempts,
    lastForNode,
    nodeAttemptId,
    nodeAttemptNumber,
    resumingThisNode,
    isHumanReworkGatesResume,
  } = args;
  const {
    loaded,
    db,
    rootDb,
    runtimeRoot,
    runId,
    addressedProject,
    worktreePath,
    checkpointTargets,
    log: log2,
  } = env;
  let attemptCheckpointRef = args.attemptCheckpointRef;

  if (!addressedProject && isHumanReworkGatesResume && !attemptCheckpointRef) {
    const priorWithCheckpoint = [...attempts]
      .reverse()
      .find(
        (row) =>
          row.nodeId === node.id &&
          row.ownerUserId === null &&
          row.id !== nodeAttemptId &&
          row.checkpointRef != null,
      );

    if (priorWithCheckpoint?.checkpointRef) {
      attemptCheckpointRef = priorWithCheckpoint.checkpointRef;
    }
  }

  if (addressedProject && checkpointTargets.has(node.id)) {
    const owner = addressedGitOwner(env);
    // An action that already ran cannot establish its own pre-action baseline.
    const capture =
      !isHumanReworkGatesResume &&
      !attemptCheckpointRef &&
      (!resumingThisNode || lastForNode?.status === "Pending");
    const verified = capture
      ? await runAddressedGitOperation(
          rootDb,
          {
            ...owner,
            kind: "workspace.checkpoint",
            operationKey: attemptCheckpointKey(nodeAttemptId),
          },
          owner.signal,
        ).then(
          ({ checkpointId }) => WORKSPACE_GIT_CHECKPOINT_PREFIX + checkpointId,
        )
      : (await verifiedAttemptCheckpoint(db, runId, node.id)).ref;

    if (attemptCheckpointRef && attemptCheckpointRef !== verified) {
      throw new MaisterError(
        "PRECONDITION",
        "Workspace checkpoint does not match this attempt",
        { details: { reason: "workspace_checkpoint_unknown", nodeAttemptId } },
      );
    }
    if (!attemptCheckpointRef) {
      await db.transaction(async (tx: Db) => {
        await owner.assertDriver(tx);
        await setCheckpointRef(nodeAttemptId, verified, tx);
        await owner.assertCommit(tx);
      });
      attemptCheckpointRef = verified;
    }
    log2.debug(
      {
        nodeId: node.id,
        nodeAttemptId,
        attempt: nodeAttemptNumber,
        source: capture
          ? "capture"
          : isHumanReworkGatesResume
            ? "human_rework"
            : "resume",
        verified: true,
      },
      "verified pre-attempt workspace checkpoint",
    );
  }

  // M29 (ADR-074, D-C3): capture HEAD at this node's FIRST attempt start.
  if (worktreePath && !isCompanyFlowRun(loaded) && !isHumanReworkGatesResume) {
    try {
      const startHead = await resolveRefSha(worktreePath, "HEAD");

      await captureNodeStartHead(
        runDirPath(runtimeRoot, loaded.projectSlug, runId),
        node.id,
        startHead,
      );
    } catch {
      // no real git repo at node start — cumulative fallback at gate time
    }
  }

  return attemptCheckpointRef;
}

export async function prepareNodeAttempt(args: {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  currentNodeId: string;
  resume: ResumeClassification;
  gatePermissionContinuation: GatePermissionContinuation;
  gateParentAttempt: NodeAttempt | undefined;
  opts: RunGraphOptions;
  getExecution: () => AgentExecution | null;
}): Promise<PrepareNodeAttemptOutcome> {
  const {
    env,
    state,
    currentNodeId,
    resume,
    gatePermissionContinuation,
    gateParentAttempt,
    opts,
    getExecution,
  } = args;
  const {
    isResume,
    isDurableContinuation,
    isCrashResume,
    isFailedNodeRestart,
    isOrchestratorResume,
    isConsensusResume,
    resumeNodeId,
  } = resume;
  const crashResumeCheckpoint = opts.crashResume?.checkpoint;
  const { loaded, db, runId, graph, log: log2 } = env;

  await writePreNodeRunContext(env, state, currentNodeId);

  const node = graph.nodes.get(currentNodeId);

  if (!node) {
    throw new MaisterError(
      "CONFIG",
      `graph traversal reached unknown node "${currentNodeId}"`,
    );
  }

  const attempts = await getNodeAttemptsForRun(runId, db);
  const totalExecutions = attempts.length;
  const nodeAttemptCount = attempts.filter((a) => a.nodeId === node.id).length;
  const lastForNode = [...attempts].reverse().find((a) => a.nodeId === node.id);

  if (
    state.pendingCompletedResumeNodeId === node.id &&
    lastForNode?.status !== "Succeeded"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `completed resume for node "${node.id}" requires a succeeded attempt on run ${runId}`,
    );
  }

  const reusesCompletedAttempt =
    lastForNode?.status === "Succeeded" &&
    (state.pendingCompletedResumeNodeId === node.id ||
      (state.pendingDurableResumeNodeId === node.id &&
        gatePermissionContinuation !== null));

  if (reusesCompletedAttempt) state.pendingCompletedResumeNodeId = null;

  const nodeReworkBaseline = lastForNode?.reworkBaseline ?? 0;

  const resumingThisNode =
    isResume &&
    node.id === resumeNodeId &&
    (lastForNode?.status === "NeedsInput" ||
      reusesCompletedAttempt ||
      (state.pendingDurableResumeNodeId === node.id &&
        (lastForNode?.status === "Running" ||
          lastForNode?.status === "Pending" ||
          (lastForNode?.status === "Failed" &&
            lastForNode.actionCompletion !== null &&
            lastForNode.finishContinuation === null))));

  if (
    !resumingThisNode &&
    lastForNode?.actionResume?.kind === "node_question" &&
    lastForNode.status === "NeedsInput"
  ) {
    if (env.driver?.claim.scope !== "assignment") {
      throw new MaisterError(
        "CONFLICT",
        "Parked node requires its current driver",
      );
    }
    const assignmentId = env.driver.claim.assignmentId;
    const isCheckpointed = await db.transaction((tx: Db) =>
      settleFlowNodeQuestionWait(tx, runId, assignmentId),
    );

    return {
      kind: "break",
      checkpointed: isCheckpointed,
      needsInput: !isCheckpointed,
    };
  }
  if (state.pendingDurableResumeNodeId === node.id) {
    state.pendingDurableResumeNodeId = null;
  }

  if (
    isDurableContinuation &&
    resumingThisNode &&
    env.driver &&
    !(
      reusesCompletedAttempt &&
      state.waitContinuation?.nodeAttemptId === lastForNode?.id
    ) &&
    lastForNode?.executionAssignmentId !== env.driver.claim.assignmentId
  ) {
    if (env.driver.claim.scope === "unplaced_sessionless") {
      throw new FlowDriverClaimLost(env.driver.claim);
    }
    throw staleSessionBinding(
      runId,
      lastForNode?.executionAssignmentId ?? env.driver.claim.assignmentId,
    );
  }

  const completedAction =
    resumingThisNode && !env.isInFlightNodePermissionContinuation
      ? lastForNode?.actionCompletion
      : null;
  const reusesCurrentAttempt =
    (state.claimedTakeoverAttemptId !== null && node.id === resumeNodeId) ||
    resumingThisNode;

  if (!reusesCurrentAttempt && totalExecutions >= HARD_NODE_EXECUTION_CEILING) {
    throw new MaisterError(
      "CONFIG",
      `graph exceeded hard node-execution ceiling (${HARD_NODE_EXECUTION_CEILING}) for run ${runId}`,
    );
  }

  const nodeNonCorrections = nonCorrectionAttemptCount(attempts, node.id);

  if (
    node.rework &&
    !reusesCurrentAttempt &&
    !(isFailedNodeRestart && state.pendingSessionPolicy?.nodeId === node.id) &&
    effectiveAttempts(
      nodeAttemptCount,
      nodeReworkBaseline,
      nodeNonCorrections,
    ) > node.rework.maxLoops
  ) {
    throw new MaisterError(
      "CONFIG",
      `node "${node.id}" exceeded rework.maxLoops (${node.rework.maxLoops}) for run ${runId}`,
    );
  }

  const declaredSessionName = node.session ?? "default";
  const delivery = isCompanyFlowRun(loaded)
    ? undefined
    : loaded.run.resolvedCapabilitySet?.delivery;
  const nodeSessionName = sessionNameForPackageNode(
    delivery,
    node.id,
    declaredSessionName,
  );
  const nodeSession = loaded.sessions.get(nodeSessionName);
  const usesNamedSession =
    nodeSession !== undefined && nodeSessionName !== "default";
  const nodeRunnerSnapshot = usesNamedSession
    ? nodeSession.runner
    : loaded.runner;
  const nodeExecutor = usesNamedSession
    ? executorFromRunnerSnapshot(nodeRunnerSnapshot)
    : loaded.executor;

  let nodeAttemptId: string;
  let nodeAttemptNumber: number;
  let attemptCheckpointRef: string | null = null;
  let attemptResumeSessionId: string | undefined;
  let startsFresh = state.pendingAutoRetryNodeId === node.id;

  if (state.claimedTakeoverAttemptId && node.id === resumeNodeId) {
    nodeAttemptId = state.claimedTakeoverAttemptId;
    state.claimedTakeoverAttemptId = null;
    nodeAttemptNumber = lastForNode?.attempt ?? nodeAttemptCount;
    log2.info(
      { nodeAttemptId, nodeId: node.id },
      "resuming returned takeover — reusing claimed re-entry attempt",
    );
  } else if (resumingThisNode && lastForNode) {
    nodeAttemptId = lastForNode.id;
    nodeAttemptNumber = lastForNode.attempt;
    state.pendingAutoRetryNodeId = null;
    state.pendingSessionPolicy = null;
    startsFresh ||= lastForNode.sessionPolicy === "new_session";
    attemptCheckpointRef = lastForNode.checkpointRef;

    if (
      lastForNode.actionResume &&
      lastForNode.actionResume.assignmentId ===
        env.driver?.claim.assignmentId &&
      lastForNode.actionResume.promptOrdinal === lastForNode.actionPromptOrdinal
    ) {
      if (
        lastForNode.actionResume.kind === "output_repair" &&
        lastForNode.actionResume.dispatchMode === "fresh_fallback"
      ) {
        attemptResumeSessionId = undefined;
        startsFresh = true;
      } else {
        attemptResumeSessionId = lastForNode.actionResume.resumeSessionId;
      }
    } else if (isOrchestratorResume && node.id === resumeNodeId) {
      attemptResumeSessionId = nodeSession?.acpSessionId ?? undefined;
    }
    log2.info(
      { nodeAttemptId, nodeId: node.id },
      reusesCompletedAttempt
        ? "resuming completed node attempt through finish pipeline"
        : "resuming existing node attempt from NeedsInput",
    );
  } else {
    const appended = await appendFreshNodeAttempt({
      env,
      state,
      node,
      declaredSessionName,
      nodeSessionName,
      nodeSession,
      usesNamedSession,
      nodeRunnerSnapshot,
      nodeExecutor,
      startsFresh,
      isCrashResume,
      isFailedNodeRestart,
      resumeNodeId,
      crashResumeCheckpoint,
      getExecution,
    });

    nodeAttemptId = appended.nodeAttemptId;
    nodeAttemptNumber = appended.nodeAttemptNumber;
    attemptCheckpointRef = appended.attemptCheckpointRef;
    attemptResumeSessionId = appended.attemptResumeSessionId;
    startsFresh = appended.startsFresh;
  }

  const isHumanReworkGatesResume = completedAction?.source === "human_rework";

  attemptCheckpointRef = await syncAttemptBaselineAndStartHead({
    env,
    node,
    attempts,
    lastForNode,
    nodeAttemptId,
    nodeAttemptNumber,
    resumingThisNode,
    isHumanReworkGatesResume,
    attemptCheckpointRef,
  });

  state.currentAttemptId = nodeAttemptId;

  if (
    !startsFresh &&
    !attemptResumeSessionId &&
    nodeSessionName === declaredSessionName &&
    usesNamedSession &&
    nodeSession?.acpSessionId
  ) {
    const [exhausted] = await db
      .select({ id: nodeAttempts.id })
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, runId),
          eq(nodeAttempts.acpSessionId, nodeSession.acpSessionId),
          eq(nodeAttempts.errorReason, "context_exhausted"),
        ),
      )
      .limit(1);

    if (!exhausted) attemptResumeSessionId = nodeSession.acpSessionId;
  }

  await db
    .update(runs)
    .set({ currentStepId: node.id })
    .where(eq(runs.id, runId));

  if (!reusesCompletedAttempt) {
    if (
      resumingThisNode &&
      (isConsensusResume || isOrchestratorResume) &&
      env.driver
    ) {
      if (env.driver.claim.scope !== "assignment") {
        throw new FlowDriverClaimLost(env.driver.claim);
      }
      await markCoordinatorResumedRunning(
        nodeAttemptId,
        env.driver.claim.assignmentId,
        db,
      );
    } else {
      await markNodeRunning(nodeAttemptId, db);
    }
    if (resumingThisNode && isOrchestratorResume) {
      await clearFailedCoordinatorWake(db, runId);
    }
  }

  return {
    kind: "ready",
    attempt: {
      node,
      attempts,
      lastForNode,
      nodeAttemptId,
      nodeAttemptNumber,
      nodeReworkBaseline,
      reusesCurrentAttempt,
      reusesCompletedAttempt,
      resumingThisNode,
      completedAction,
      attemptCheckpointRef,
      attemptResumeSessionId,
      startsFresh,
      nodeSessionName,
      nodeSession,
      nodeRunnerSnapshot,
      nodeExecutor,
      isHumanReworkGatesResume,
      gateParentAttempt,
      gatePermissionContinuation,
    },
  };
}

export async function parkConditionWaitNode(args: {
  env: RunnerGraphEnv;
  attempt: NodeAttemptContext;
  ensureExecution: () => Promise<AgentExecution>;
}): Promise<"parked" | "not_wait"> {
  const { env, attempt, ensureExecution } = args;
  const { node, nodeAttemptId, reusesCompletedAttempt } = attempt;

  if (node.source.node.type !== "wait" || reusesCompletedAttempt) {
    return "not_wait";
  }

  const waitNode = node.source.node;
  const { loaded, db, rootDb, runId, waitAssignmentId } = env;

  if (!waitAssignmentId || !loaded.run.projectId) {
    throw new MaisterError(
      "PRECONDITION",
      "A Flow wait requires a project-owned execution assignment",
    );
  }
  const maximumSeconds = maximumWaitSeconds();

  if (waitNode.timeout > maximumSeconds) {
    throw new MaisterError(
      "CONFIG",
      "Wait timeout exceeds MAISTER_MAX_WAIT_SECONDS",
    );
  }
  const parkOwner = {
    projectId: loaded.run.projectId,
    runId,
    nodeAttemptId,
    assignmentId: waitAssignmentId,
  };
  const intent = await db.transaction((tx: Db) =>
    prepareConditionWait(tx, {
      ...parkOwner,
      condition: waitNode.on,
      timeoutSeconds: waitNode.timeout,
    }),
  );
  const bound = await ensureExecution();
  let headSha: string | undefined;

  try {
    const sessions = await bound.client.sessionsForRun();

    for (const session of sessions) {
      if (session.status === "live") {
        await bound.client.checkpoint(session.sessionId);
      }
    }
    const confirmed = await bound.client.sessionsForRun();

    if (confirmed.some((session) => session.status === "live")) {
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Wait predecessor session has not stopped",
      );
    }
    if (waitNode.on.kind === "signal" && waitNode.on.bind === "head_sha") {
      ({ headSha } = await bound.client.registerWaitWorkspaceHead(intent.id));
    }
  } catch (err: unknown) {
    if (isFencedError(err)) throw err;
    // The parking row remains recoverable under the original driver.
    throw new FlowPromptContinuationPending(null, err);
  }

  await db.transaction((tx: Db) =>
    commitConditionWaitPark(tx, {
      ...parkOwner,
      waitId: intent.id,
      maximumSeconds,
      headSha,
    }),
  );
  await releaseSlotOnIdle({ runId, db: rootDb });

  return "parked";
}

export async function resolveNodeContextAndInputs(args: {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  attempt: NodeAttemptContext;
}): Promise<
  | { ok: true; context: ExecutionFlowContext }
  | { ok: false; errorCode: MaisterErrorCode; errorReason?: string }
> {
  const { env, state, attempt } = args;
  const {
    loaded,
    db,
    runtimeRoot,
    runId,
    artifactEnforcementActive,
    worktreePath,
    declaredCommentsVars,
    clarificationContext,
    log: log2,
  } = env;
  const { node, nodeAttemptId, attempts, nodeExecutor } = attempt;

  const currentArtifacts = await getArtifactsForRun(runId, db);
  let artifactContents: Record<string, { text: string; truncated: boolean }>;

  try {
    artifactContents = await resolveNodeArtifactContents(
      node,
      currentArtifacts,
      checksFromSnapshot(loaded.run.executionPolicy ?? null),
      {
        worktreePath,
        projectSlug: loaded.projectSlug,
        runId,
        runtimeRoot,
        db,
      },
    );
  } catch (err) {
    if (isProjectionTransactionUnavailable(err)) throw err;
    const e = isMaisterError(err)
      ? err
      : new MaisterError("CRASH", asError(err).message, {
          cause: asError(err),
        });

    log2.warn(
      { nodeId: node.id, code: e.code },
      "artifact content resolution failed — Failed (no agent spawned)",
    );
    await markNodeFailed(nodeAttemptId, { errorCode: e.code }, db);

    return {
      ok: false,
      errorCode: e.code,
      errorReason: refusalReason(e),
    };
  }

  const contextAttempts = applyFreshAttemptContextFilter(
    attempts,
    state.pendingFreshAttemptExcludeNodeId === node.id ? node.id : null,
  );

  if (state.pendingFreshAttemptExcludeNodeId === node.id) {
    state.pendingFreshAttemptExcludeNodeId = null;
  }

  const context: ExecutionFlowContext = isCompanyFlowRun(loaded)
    ? buildCompanyContext({
        run: loaded.run,
        owner: loaded.companyContext.owner.snapshot.owner,
        assignment: {
          id: loaded.companyContext.input.assignmentId,
          inputRevision: loaded.companyContext.input.revision,
          inputSha256: loaded.companyContext.input.digest,
          objectiveInput:
            loaded.companyContext.owner.delegated?.definition.objectiveInput ??
            loaded.companyContext.input.snapshot.objectiveInput,
        },
        executor: nodeExecutor,
        nodeAttempts: contextAttempts,
        extraVars: {
          ...declaredCommentsVars,
          ...(state.pendingInjectedVars ?? {}),
        },
        artifacts: currentArtifacts,
        artifactContents,
      })
    : buildContext({
        task: loaded.task,
        effectivePrompt: clarificationContext?.effectivePrompt,
        clarifications: clarificationContext?.clarifications,
        run: loaded.run,
        executor: nodeExecutor,
        nodeAttempts: contextAttempts,
        projectSlug: loaded.projectSlug,
        extraVars: {
          ...declaredCommentsVars,
          ...(state.pendingInjectedVars ?? {}),
        },
        artifacts: currentArtifacts,
        artifactContents,
      });

  state.pendingInjectedVars = undefined;

  if (artifactEnforcementActive && node.input?.requires) {
    for (const req of node.input.requires) {
      const artifactId =
        typeof req === "string"
          ? req.match(/^steps\./)
            ? null
            : req
          : (req as { artifact: string }).artifact;

      if (!artifactId) continue;

      const existing = await getCurrentArtifact(runId, artifactId, db);

      if (!existing) {
        const msg = `required input artifact ${artifactId} missing or not current`;

        log2.warn({ nodeId: node.id, artifactId }, msg);
        await markNodeFailed(
          nodeAttemptId,
          {
            errorCode: "PRECONDITION",
            stdout: msg,
          },
          db,
        );

        return {
          ok: false,
          errorCode: "PRECONDITION",
        };
      }
    }
  }

  return { ok: true, context };
}

export type AttemptActionStageOutcome =
  | {
      kind: "cap_failed";
      errorCode: MaisterErrorCode;
      errorReason?: string;
    }
  | {
      kind: "executed";
      context: ExecutionFlowContext;
      materialized: MaterializedNodeCapabilities | undefined;
      humanReworkRestrictionPaths: RestrictionPathSet[] | undefined;
      planReviewCaptureTarget: PlanReviewCaptureTarget | undefined;
      planReviewState: OutputRepairPlanReviewState;
      declaredAiFiles: DeclaredAiWorkspaceFile[];
      failTerminalOutputContract: NodeAttemptOutputContract | undefined;
      repairOutcome: OutputRepairLoopOutcome;
    };

export async function runAttemptActionStage(args: {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  attempt: NodeAttemptContext;
  opts: RunGraphOptions;
  getExecution: () => AgentExecution | null;
  ensureExecution: () => Promise<AgentExecution>;
  parkOrYield: (
    nodeAttemptId: string,
    commandId: string | null,
  ) => Promise<void>;
}): Promise<AttemptActionStageOutcome> {
  const {
    env,
    state,
    attempt,
    opts,
    getExecution,
    ensureExecution,
    parkOrYield,
  } = args;
  const {
    loaded,
    db,
    rootDb,
    runtimeRoot,
    runId,
    graph,
    addressedCompany,
    worktreePath,
    catalog,
    log: log2,
  } = env;
  const {
    node,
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
  } = attempt;

  const capOutcome = await prepareNodeCapabilitiesAndEnforcement({
    node,
    loaded,
    isResume: Boolean(attemptResumeSessionId),
    nodeAttemptId,
    completedAction,
    nodeExecutor,
    nodeRunnerSnapshot,
    worktreePath,
    addressedCompany,
    catalog,
    engineMin: loaded.manifest.compat?.engine_min ?? null,
    db,
    log: log2,
    ensureExecution,
    resolveContextAndInputs: () =>
      resolveNodeContextAndInputs({ env, state, attempt }),
  });

  if (!capOutcome.ok) {
    return {
      kind: "cap_failed",
      errorCode: capOutcome.errorCode,
      errorReason: capOutcome.errorReason,
    };
  }

  if (capOutcome.nativeTokenFamilyNeedsCleanup) {
    state.nativeTokenFamilyNeedsCleanup = true;
  }

  const planReviewCaptureTarget = planReviewCaptureTargetForProducer(
    graph,
    node.id,
  );
  const basePlanReviewBindings = planReviewCaptureTarget
    ? planReviewOutputBindings({
        runId,
        nodeAttemptId,
        assignmentId:
          reusesCompletedAttempt && lastForNode?.executionAssignmentId
            ? lastForNode.executionAssignmentId
            : (await ensureExecution()).client.assignment.id,
      })
    : undefined;
  const planReviewState: OutputRepairPlanReviewState = {
    bindings: basePlanReviewBindings,
    resolvedObjectIds: {} as ResolvedPlanReviewObjectIds,
  };
  const declaredAiFiles =
    isAiOutputNodeType(node.nodeType) && !reusesCompletedAttempt
      ? declaredAiWorkspaceFiles(node.source.node)
      : [];
  let failTerminalOutputContract: NodeAttemptOutputContract | undefined;

  let checkpointOnComplete = false;
  if (node.nodeType === "ai_coding") {
    const nodePolicy = (
      node.source.node as { session_policy?: SessionPolicy } | undefined
    )?.session_policy;
    const flowDefault = (
      loaded.manifest as { defaults?: { session_policy?: SessionPolicy } }
    ).defaults?.session_policy;
    const mayResumeViaNamedSession =
      nodeSession !== undefined && nodeSessionName !== "default" &&
      nodeSessionName === (node.session ?? "default");
    const mayResumeViaHumanRework = loaded.manifest.nodes.some(
      (candidate) => {
        if (candidate.type !== "human" || !candidate.rework) return false;
        const rework = candidate.rework;
        if (!rework.allowedTargets.includes(node.id)) return false;
        if (
          rework.workspacePolicies?.length &&
          !rework.workspacePolicies.some(
            (policy) => policy !== "fresh-attempt",
          )
        ) {
          return false;
        }

        return (
          rework.allow_session_override === true ||
          resolveSessionPolicy({
            reworkPolicy: rework.session_policy,
            nodePolicy,
            flowDefault,
          }).policy === "resume"
        );
      },
    );

    if (mayResumeViaNamedSession || mayResumeViaHumanRework) {
      const { isolation } = await readRetainedIsolationDemand(db, runId);

      checkpointOnComplete = requiresIsolation(isolation);
    }
  }

  const repairOutcome = await executeNodeWithOutputRepair({
    checkpointOnComplete,
    loaded,
    graph,
    node,
    context: capOutcome.context,
    db,
    rootDb,
    runtimeRoot,
    worktreePath,
    log: log2,
    opts,
    getExecution,
    ensureExecution,
    materialized: capOutcome.materialized,
    prepareSessionCapabilities: capOutcome.prepareSessionCapabilities,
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
    recordActionFailure: (n, id, failure, st) =>
      recordActionFailure(env, n, id, failure, st),
    onAutoRetryScheduled: (nodeId) => {
      state.pendingAutoRetryNodeId = nodeId;
    },
    onRequiresSynthesisRecovery: (required) => {
      state.requiresSynthesisRecovery = required;
    },
    onFailTerminalOutputContract: (contract) => {
      failTerminalOutputContract = contract;
    },
  });

  return {
    kind: "executed",
    context: capOutcome.context,
    materialized: capOutcome.materialized,
    humanReworkRestrictionPaths: capOutcome.humanReworkRestrictionPaths,
    planReviewCaptureTarget,
    planReviewState,
    declaredAiFiles,
    failTerminalOutputContract,
    repairOutcome,
  };
}

export async function writePostLoopRunContext(
  env: RunnerGraphEnv,
  state: RunnerTraversalState,
): Promise<void> {
  const {
    loaded,
    db,
    runId,
    worktreePath,
    runContextWriteSafe,
    clarificationContext,
    log: log2,
  } = env;

  if (!runContextWriteSafe || !worktreePath || isCompanyFlowRun(loaded)) return;

  await writeRunContext({
    resultContract: loaded.run.resultContract,
    knowledgeAccess: loaded.run.knowledgeAccess,
    runId,
    worktreePath,
    taskPrompt: loaded.task.prompt,
    effectivePrompt: clarificationContext?.effectivePrompt,
    clarifications: clarificationContext?.clarifications,
    db,
    brain: state.lastBrain,
  }).catch((err) =>
    log2.debug({ err: asError(err).message }, "[run-context] write skipped"),
  );
}
