import "server-only";

import type { SessionPolicy, WorkspacePolicy } from "@/lib/config.schema";
import type { MaisterErrorCode } from "@/lib/errors";
import type { AgentExecution } from "../../runner-agent";
import type { CompiledNode } from "../compile";
import type { DecideVerdict } from "../decide-eval";
import type { StructuredOutputOutcome } from "../node-output";
import type { Db } from "../runner-core";
import type { TerminalFailureReason } from "../transition-target";
import type { AttemptActionStageOutcome } from "./attempt-lifecycle";
import type { RunnerGraphEnv, RunnerTraversalState } from "./admission";

import { and, eq } from "drizzle-orm";

import { FlowWorkloadContinuationPending } from "../../addressed-workload";
import { resolveTransition } from "../compile";
import { computeDecideOutcome } from "../decide-eval";
import { isFlowDriverClaimLost } from "../driver-claim";
import { assertEvidenceReady } from "../evidence-readiness";
import {
  persistFinishContinuation,
  type FlowPrConflictHandoff,
} from "../finish-continuation";
import {
  latestAttemptForNode,
  markDownstreamStale,
  markNodeNeedsInput,
  markNodeReworked,
  resetReworkBaseline,
} from "../ledger";
import {
  effectiveAttempts,
  nonCorrectionAttemptCount,
} from "../rework-baseline";
import { asError, isCompanyFlowRun } from "../runner-core";
import { resolveSessionPolicy } from "../session-policy";
import {
  transitionFailureReason,
  transitionNodeId,
} from "../transition-target";

import {
  applyGraphWorkspacePolicy,
  recordActionFailure,
} from "./attempt-lifecycle";
import {
  downstreamOf,
  planReviewSettingsForNode,
  resolveForwardShipOutcome,
} from "./graph-utils";
import {
  findLatestRespondedHitl,
  recordComposedCommentsEvidence,
  runReviewHuman,
} from "./hitl";
import {
  closeCoordinatorDelegation,
  closeNodeCompletion,
  finishWaitApplication,
  parkNodeForInput,
  runPostActionValidationAndOnMismatch,
  runPreFinishGates,
} from "./post-action";
import {
  captureAndRecordNodeArtifacts,
  createOutputArtifactRecorder,
  failNodeAndBreak,
} from "./post-action-artifacts";
import {
  appliedWorkspacePolicy,
  emitNeedsInputStreamEvent,
  emitProjectFlowWebhook,
  refusalReason,
  type MaterializedNodeCapabilities,
  type NodeAttemptContext,
  type NodeResult,
  type OutputRepairLoopOutcome,
  type RunGraphOptions,
} from "./types";

import { cleanupNodeMaterialization } from "@/lib/capabilities/cleanup";
import { workspacePolicySchema } from "@/lib/config.schema";
import { artifactInstances, runs } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isFencedError, releaseAssignmentForRun } from "@/lib/execution-host";
import { requireFlowWorktree } from "@/lib/execution-host/legacy-workspace";
import { verifiedAttemptCheckpoint } from "@/lib/execution-host/workspace-checkpoint";
import { isReviewSchema } from "@/lib/flows/hitl-validate";
import { buildReviewFeedbackPacket } from "@/lib/review-comments/feedback-packet";
import {
  assertSucceededAttemptResult,
  closeSucceededAttemptWithResult,
} from "@/lib/run-results/close-attempt";
import { logExecPolicyAction } from "@/lib/runs/exec-policy-audit";
import { reworkExhaustionFromSnapshot } from "@/lib/runs/execution-policy";
import { resolveRunnerReworkSessionPolicy } from "@/lib/runs/rework-session-eligibility";

export type NodeTransitionOutcome =
  | {
      kind: "continue";
      nextNodeId: string | null;
      pendingInjectedVars?: Record<string, unknown>;
      pendingSessionPolicy?: { nodeId: string; policy: SessionPolicy };
      pendingFreshAttemptExcludeNodeId?: string | null;
      classifiedFailure?: {
        nodeAttemptId: string;
        reason: TerminalFailureReason;
      };
    }
  | {
      kind: "break";
      needsInput?: boolean;
      failed?: boolean;
      errorCode?: MaisterErrorCode;
      errorReason?: string;
    }
  | { kind: "driver_yielded" }
  | { kind: "pr_conflict" };

export type SettleNodeTransitionArgs = {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  attempt: NodeAttemptContext;
  materialized: MaterializedNodeCapabilities | undefined;
  result: NodeResult;
  structuredOutput: StructuredOutputOutcome;
  decideVerdict: DecideVerdict | undefined;
  opts: RunGraphOptions;
  getExecution: () => AgentExecution | null;
  ensureExecution: () => Promise<AgentExecution>;
  safeProject: () => Promise<void>;
};

export async function assertReviewEvidenceReady(args: {
  db: Db;
  runId: string;
  nodeId: string;
  nodeAttemptId: string;
  acpSessionId?: string;
  failureSite: string;
  logMessage: string;
  log: RunnerGraphEnv["log"];
}): Promise<{ ready: true } | { ready: false; errorCode: MaisterErrorCode }> {
  const readiness = await assertEvidenceReady(args.runId, "review", args.db);

  if (readiness.ready) {
    return { ready: true };
  }

  const msg = `review refused: evidence not ready — ${readiness.reasons.join("; ")}`;

  await failNodeAndBreak({
    db: args.db,
    runId: args.runId,
    nodeId: args.nodeId,
    nodeAttemptId: args.nodeAttemptId,
    acpSessionId: args.acpSessionId,
    failureSite: args.failureSite,
    patch: { errorCode: "PRECONDITION", stdout: msg },
    log: args.log,
  });
  args.log.info(
    { runId: args.runId, blockedBy: readiness.reasons },
    args.logMessage,
  );

  return { ready: false, errorCode: "PRECONDITION" };
}

async function parkCoordinatorDelegation(
  args: SettleNodeTransitionArgs,
): Promise<NodeTransitionOutcome> {
  const { env, attempt, result, opts, getExecution, ensureExecution } = args;
  const { loaded, db, rootDb, runtimeRoot, runId, log: log2 } = env;
  const { node, nodeAttemptId, nodeAttemptNumber, nodeSession } = attempt;

  const parked = await parkNodeForInput({
    result: { ...result, needsInput: true, waitsForChildren: true },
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

  if (parked === "driver_yielded") {
    return { kind: "driver_yielded" };
  }

  return { kind: "break", needsInput: true };
}

async function handleOnExhaustionRoute(
  args: SettleNodeTransitionArgs,
): Promise<NodeTransitionOutcome> {
  const {
    env,
    state,
    attempt,
    materialized,
    result,
    structuredOutput,
    opts,
    safeProject,
  } = args;
  const { loaded, db, runId, worktreePath, waitAssignmentId, log: log2 } = env;
  const { node, nodeAttemptId, nodeAttemptNumber, nodeReworkBaseline } =
    attempt;
  const onExhaustion = node.rework!.onExhaustion!;

  if (!(onExhaustion in node.transitions)) {
    const msg = `node "${node.id}" rework.onExhaustion "${onExhaustion}" is not a declared transition (run ${runId})`;

    await failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "rework_exhaustion_unknown",
      patch: { errorCode: "CONFIG", stdout: msg },
      log: log2,
    });

    return { kind: "break", failed: true, errorCode: "CONFIG" };
  }

  const next = resolveTransition(node, onExhaustion);
  const exhaustionFailure = transitionFailureReason(
    node.transitions[onExhaustion],
  );

  if (next === null && !exhaustionFailure) {
    const check = await assertReviewEvidenceReady({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "rework_exhaustion_review_refusal",
      logMessage: "review refusal (evidence not ready) — onExhaustion terminal",
      log: log2,
    });

    if (!check.ready) {
      return { kind: "break", failed: true, errorCode: check.errorCode };
    }
  }

  const closeOutcome = await closeNodeCompletion(
    db,
    { nodeType: node.nodeType, runId },
    async (tx: Db) => {
      const attemptClose = await closeSucceededAttemptWithResultForNode(
        tx,
        loaded,
        node,
        nodeAttemptId,
        {
          stdout: result.stdout,
          vars: result.vars as Record<string, unknown>,
          exitCode: result.exitCode,
          decision: onExhaustion,
          acpSessionId: result.acpSessionId,
        },
        structuredOutput,
      );

      if (attemptClose.kind === "succeeded" && opts.driver) {
        await persistFinishContinuation(tx, runId, nodeAttemptId, {
          version: 1,
          targetNodeId: next,
          ...(exhaustionFailure
            ? { classifiedFailure: exhaustionFailure }
            : {}),
          injectedVars: {},
          sessionPolicy: null,
          autoRetry: false,
        });
      }

      if (attemptClose.kind === "succeeded") {
        await finishWaitApplication(tx, {
          waitContinuation: state.waitContinuation,
          nodeAttemptId,
          waitAssignmentId,
        });
      }

      return attemptClose;
    },
  );

  if (!closeOutcome) {
    return parkCoordinatorDelegation(args);
  }
  assertSucceededAttemptResult(closeOutcome.value);

  if (materialized && worktreePath && !isCompanyFlowRun(loaded)) {
    await cleanupNodeMaterialization({
      nodeAttemptId,
      runId: loaded.run.id,
      worktreePath,
      db,
    });
  }

  log2.info(
    {
      from: node.id,
      onExhaustion,
      to: next ?? "(terminal)",
      attempt: nodeAttemptNumber,
      baseline: nodeReworkBaseline,
    },
    "[rework.onExhaustion] routed past exhausted loop",
  );
  await safeProject();

  return {
    kind: "continue",
    nextNodeId: next,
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

async function closeSucceededAttemptWithResultForNode(
  tx: Db,
  loaded: RunnerGraphEnv["loaded"],
  node: CompiledNode,
  nodeAttemptId: string,
  patch: {
    stdout: string | undefined;
    vars: Record<string, unknown>;
    exitCode: number | undefined;
    decision: string | undefined;
    acpSessionId: string | undefined;
  },
  structuredOutput: StructuredOutputOutcome,
) {
  return closeSucceededAttemptWithResult({
    db: tx,
    runId: loaded.run.id,
    nodeId: node.id,
    nodeAttemptId,
    patch,
    resultContract: loaded.run.resultContract ?? null,
    knowledgeAccess: loaded.run.knowledgeAccess,
    structuredOutput,
  });
}

async function handleReworkExhaustion(
  args: SettleNodeTransitionArgs,
): Promise<NodeTransitionOutcome> {
  const {
    env,
    state,
    attempt,
    materialized,
    result,
    structuredOutput,
    opts,
    safeProject,
  } = args;
  const {
    loaded,
    db,
    runtimeRoot,
    runId,
    worktreePath,
    waitAssignmentId,
    log: log2,
  } = env;
  const { node, nodeAttemptId, nodeAttemptNumber } = attempt;
  const rework = node.rework!;

  if (rework.onExhaustion !== undefined) {
    return handleOnExhaustionRoute(args);
  }

  const action = reworkExhaustionFromSnapshot(
    loaded.run.executionPolicy ?? null,
  );

  logExecPolicyAction({
    runId,
    kind: "rework_exhausted",
    detail: {
      nodeId: node.id,
      action,
      maxLoops: rework.maxLoops,
      attempt: nodeAttemptNumber,
    },
  });
  log2.info(
    { runId, nodeId: node.id, attempts: nodeAttemptNumber, action },
    "[rework.exhausted]",
  );

  if (action === "fail") {
    const msg = `node "${node.id}" exhausted rework.maxLoops (${rework.maxLoops}) for run ${runId} (execution-policy reworkExhaustion=fail)`;

    await failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "rework_exhausted_fail",
      patch: { errorCode: "CONFIG", stdout: msg },
      log: log2,
    });

    return { kind: "break", failed: true, errorCode: "CONFIG" };
  }

  if (action === "escalate") {
    logExecPolicyAction({
      runId,
      kind: "escalated",
      detail: { nodeId: node.id, reason: "rework_exhausted" },
    });
    await runReviewHuman(
      node,
      loaded,
      `Rework limit (${rework.maxLoops}) reached for "${node.id}". A human must approve or end the run.`,
      {
        runtimeRoot,
        db,
        gateAttempt: nodeAttemptNumber,
        forcePause: true,
      },
    );
    await db.transaction(async (tx: Db) => {
      await markNodeNeedsInput(nodeAttemptId, tx);
      const flipped = await tx
        .update(runs)
        .set({ status: "NeedsInput", currentStepId: node.id })
        .where(eq(runs.id, runId))
        .returning({ projectId: runs.projectId });

      if (flipped.length > 0) {
        await emitProjectFlowWebhook({
          db: tx,
          type: "run.needs_input",
          projectId: flipped[0].projectId,
          runId,
          data: { reason: "human", nodeId: node.id },
        });
      }
    });
    await emitNeedsInputStreamEvent(
      db,
      runtimeRoot,
      loaded.projectSlug,
      runId,
      node.id,
      "human",
    );
    log2.info(
      { nodeId: node.id },
      "rework exhausted → escalated to human (NeedsInput)",
    );

    return { kind: "break", needsInput: true };
  }

  const reworkMaxLoops = rework.maxLoops;
  const forwardOutcome = resolveForwardShipOutcome(node);

  const closeOutcome = await closeNodeCompletion(
    db,
    { nodeType: node.nodeType, runId },
    async (tx: Db) => {
      const attemptClose = await closeSucceededAttemptWithResultForNode(
        tx,
        loaded,
        node,
        nodeAttemptId,
        {
          stdout: result.stdout,
          vars: {
            ...(result.vars as Record<string, unknown>),
            execPolicyWarning: `shipped past rework cap (${reworkMaxLoops}) without resolving the review`,
          },
          exitCode: result.exitCode,
          decision: forwardOutcome,
          acpSessionId: result.acpSessionId,
        },
        structuredOutput,
      );

      if (attemptClose.kind === "succeeded" && opts.driver) {
        await persistFinishContinuation(tx, runId, nodeAttemptId, {
          version: 1,
          targetNodeId:
            forwardOutcome === undefined
              ? null
              : resolveTransition(node, forwardOutcome),
          injectedVars: {},
          sessionPolicy: null,
          autoRetry: false,
        });
      }

      if (attemptClose.kind === "succeeded") {
        await finishWaitApplication(tx, {
          waitContinuation: state.waitContinuation,
          nodeAttemptId,
          waitAssignmentId,
        });
      }

      return attemptClose;
    },
  );

  if (!closeOutcome) {
    return parkCoordinatorDelegation(args);
  }
  assertSucceededAttemptResult(closeOutcome.value);

  if (materialized && worktreePath && !isCompanyFlowRun(loaded)) {
    await cleanupNodeMaterialization({
      nodeAttemptId,
      runId: loaded.run.id,
      worktreePath,
      db,
    });
  }

  const next = forwardOutcome ? resolveTransition(node, forwardOutcome) : null;

  log2.info(
    {
      from: node.id,
      outcome: forwardOutcome ?? "(terminal)",
      to: next ?? "(terminal)",
      shipWithWarning: true,
    },
    "rework exhausted → ship_with_warning (forward transition)",
  );
  await safeProject();

  return { kind: "continue", nextNodeId: next };
}

async function applyReworkWorkspacePolicy(
  args: SettleNodeTransitionArgs,
  chosenPolicy: WorkspacePolicy,
  target: string | undefined,
): Promise<
  | { kind: "ok"; degradedToKeep: boolean }
  | { kind: "outcome"; outcome: NodeTransitionOutcome }
> {
  const { env, attempt, result } = args;
  const { db, runId, addressedProject, worktreePath, log: log2 } = env;
  const { node, nodeAttemptId } = attempt;

  if (chosenPolicy === "keep") {
    return { kind: "ok", degradedToKeep: false };
  }

  const targetAttempt = target
    ? await latestAttemptForNode(runId, target, db)
    : null;
  const checkpointRef =
    addressedProject && target
      ? await verifiedAttemptCheckpoint(db, runId, target)
          .then((v) => v.ref)
          .catch(() => targetAttempt?.checkpointRef ?? null)
      : (targetAttempt?.checkpointRef ?? null);

  if (!checkpointRef && !addressedProject) {
    requireFlowWorktree(worktreePath);
    log2.warn(
      {
        nodeId: node.id,
        reworkTarget: target,
        requestedWorkspacePolicy: chosenPolicy,
        appliedWorkspacePolicy: "keep",
        reason: "checkpoint_ref_missing",
      },
      "[checkpoint] no checkpoint_ref on rework target's latest attempt — policy degraded to keep",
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
    return { kind: "outcome", outcome: await parkCoordinatorDelegation(args) };
  }

  try {
    await applyGraphWorkspacePolicy(
      env,
      chosenPolicy,
      checkpointRef,
      `review:${nodeAttemptId}:${target}`,
      target,
    );
    log2.info(
      {
        nodeId: node.id,
        reworkTarget: target,
        workspacePolicy: chosenPolicy,
        checkpointRef,
      },
      "[checkpoint] apply policy",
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
      "[checkpoint] git failed — workspacePolicy apply aborted, review attempt Failed",
    );
    await failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "rework_workspace_policy_failed",
      patch: { errorCode: e.code, stdout: e.message },
      log: log2,
    });

    return {
      kind: "outcome",
      outcome: {
        kind: "break",
        failed: true,
        errorCode: e.code,
        errorReason: refusalReason(e),
      },
    };
  }
}

async function resolveReworkInjectedComments(args: {
  tx: Db;
  runId: string;
  node: CompiledNode;
  nodeAttemptId: string;
  nodeAttemptNumber: number;
  result: NodeResult;
  log: RunnerGraphEnv["log"];
}): Promise<Record<string, unknown> | undefined> {
  const {
    tx,
    runId,
    node,
    nodeAttemptId,
    nodeAttemptNumber,
    result,
    log: log2,
  } = args;
  const planReview = planReviewSettingsForNode(node);
  const vars = result.vars as Record<string, unknown>;

  if (planReview) {
    const comments = vars[planReview.comments_var];
    const answers = vars[planReview.answers_var];
    const serializedAnswers =
      answers === undefined
        ? undefined
        : typeof answers === "string"
          ? answers
          : JSON.stringify(answers);
    const injectedComments =
      typeof comments === "string" ? comments : undefined;
    const injected =
      injectedComments !== undefined || serializedAnswers !== undefined
        ? {
            ...(injectedComments !== undefined
              ? { [planReview.comments_var]: injectedComments }
              : {}),
            ...(serializedAnswers !== undefined
              ? { [planReview.answers_var]: serializedAnswers }
              : {}),
          }
        : undefined;

    if (injectedComments !== undefined) {
      await recordComposedCommentsEvidence(
        {
          runId,
          nodeId: node.id,
          nodeAttemptId,
          attempt: nodeAttemptNumber,
          composed: injectedComments,
          threadIds: [],
        },
        tx,
        log2,
      );
    }

    return injected;
  }

  const hitl = await findLatestRespondedHitl(runId, node.id, tx);

  if (hitl && isReviewSchema(hitl.schema)) {
    const feedback = await buildReviewFeedbackPacket({
      db: tx,
      runId,
      hitlRequestId: hitl.id,
      response: result.vars,
    });

    await recordComposedCommentsEvidence(
      {
        runId,
        nodeId: node.id,
        nodeAttemptId,
        attempt: nodeAttemptNumber,
        composed: feedback.payload,
        feedbackFingerprint: feedback.fingerprint,
        hitlRequestId: hitl.id,
        threadIds: feedback.openThreadIds,
      },
      tx,
      log2,
    );

    log2.info(
      {
        runId,
        hitlRequestId: hitl.id,
        nodeId: node.id,
        targetNodeId: feedback.target.nodeId,
        commentsVar: feedback.target.commentsVar,
        openThreadCount: feedback.openThreadIds.length,
        resolvedThreadCount: feedback.resolvedThreadCount,
        gateChatMessageCount: feedback.gateChatMessageCount,
        feedbackFingerprint: feedback.fingerprint,
      },
      "review feedback packet delivered to rework target",
    );

    return { [feedback.target.commentsVar]: feedback.payload };
  }

  const commentsVar = node.rework?.commentsVar ?? node.finishHuman?.commentsVar;
  const comments = commentsVar
    ? (vars[commentsVar] ??
      vars.comments ??
      (node.source.node.type === "wait" && node.source.node.on.kind === "ci"
        ? vars.ciFailureSummary
        : undefined))
    : undefined;

  if (commentsVar && typeof comments === "string") {
    await recordComposedCommentsEvidence(
      {
        runId,
        nodeId: node.id,
        nodeAttemptId,
        attempt: nodeAttemptNumber,
        composed: comments,
        threadIds: [],
      },
      tx,
      log2,
    );

    return { [commentsVar]: comments };
  }

  return undefined;
}

async function handleReworkTransition(
  args: SettleNodeTransitionArgs,
  outcome: string | undefined,
  target: string | undefined,
  selectedFailure: TerminalFailureReason | null,
): Promise<NodeTransitionOutcome> {
  const { env, state, attempt, result, opts, safeProject } = args;
  const { loaded, db, graph, runId, waitAssignmentId, log: log2 } = env;
  const { node, nodeAttemptId, nodeAttemptNumber } = attempt;

  const policyParse = workspacePolicySchema.safeParse(result.workspacePolicy);
  const chosenPolicy: WorkspacePolicy = policyParse.success
    ? policyParse.data
    : "keep";
  const prConflict: FlowPrConflictHandoff | null =
    chosenPolicy === "keep" &&
    !isCompanyFlowRun(loaded) &&
    loaded.manifest.autonomous_completion &&
    loaded.run.deliveryPolicySnapshot?.strategy === "pull_request" &&
    node.source.node.type === "wait" &&
    node.source.node.on.kind === "pr" &&
    outcome === "conflict" &&
    state.waitContinuation?.result?.source === "provider" &&
    state.waitContinuation.nodeAttemptId === nodeAttemptId &&
    state.waitContinuation.publicationId &&
    state.waitContinuation.deadlineAt &&
    waitAssignmentId &&
    target
      ? {
          waitId: state.waitContinuation.id,
          publicationId: state.waitContinuation.publicationId,
          assignmentId: waitAssignmentId,
          expiresAt: state.waitContinuation.deadlineAt.toISOString(),
        }
      : null;

  const policyApply = await applyReworkWorkspacePolicy(
    args,
    chosenPolicy,
    target,
  );

  if (policyApply.kind === "outcome") {
    return policyApply.outcome;
  }

  const chosenPolicyDegradedToKeep = policyApply.degradedToKeep;
  let nextPendingSessionPolicy:
    { nodeId: string; policy: SessionPolicy } | undefined;
  let nextPendingFreshAttemptExcludeNodeId: string | undefined;
  let nextPendingInjectedVars: Record<string, unknown> | undefined;

  const closed = await closeNodeCompletion(
    db,
    { nodeType: node.nodeType, runId },
    async (tx: Db) => {
      await markNodeReworked(
        nodeAttemptId,
        {
          decision: outcome!,
          workspacePolicy: appliedWorkspacePolicy(
            chosenPolicy,
            chosenPolicyDegradedToKeep,
          ),
        },
        tx,
      );

      if (node.rework?.resetTargets) {
        for (const resetTargetId of node.rework.resetTargets) {
          await resetReworkBaseline(runId, resetTargetId, tx);
        }
      }

      const effectiveWorkspacePolicy = appliedWorkspacePolicy(
        chosenPolicy,
        chosenPolicyDegradedToKeep,
      );

      if (target) {
        const targetDef = graph.nodes.get(target)?.source.node as
          { session_policy?: SessionPolicy } | undefined;
        const resolved = resolveSessionPolicy({
          reworkPolicy: node.rework?.session_policy,
          nodePolicy: targetDef?.session_policy,
          flowDefault: (
            loaded.manifest as {
              defaults?: { session_policy?: SessionPolicy };
            }
          ).defaults?.session_policy,
        });
        const latestGateHitl = await findLatestRespondedHitl(
          runId,
          node.id,
          tx,
        );
        const persistedSessionPolicy =
          latestGateHitl?.sessionPolicy ?? result.sessionPolicy ?? null;
        const effective = resolveRunnerReworkSessionPolicy({
          persistedSessionPolicy,
          workspacePolicy: effectiveWorkspacePolicy,
          resolved,
          engineMin: loaded.manifest.compat?.engine_min ?? null,
        });

        nextPendingSessionPolicy = { nodeId: target, policy: effective.policy };
        if (effectiveWorkspacePolicy === "fresh-attempt") {
          nextPendingFreshAttemptExcludeNodeId = target;
          await tx
            .update(artifactInstances)
            .set({ validity: "stale" })
            .where(
              and(
                eq(artifactInstances.runId, runId),
                eq(artifactInstances.nodeId, target),
                eq(artifactInstances.validity, "current"),
              ),
            );
        }
        log2.info(
          {
            runId,
            hitlRequestId: latestGateHitl?.id ?? null,
            targetNodeId: target,
            workspacePolicy: effectiveWorkspacePolicy,
            sessionPolicy: effective.policy,
            policySource: effective.source,
            fullRework: effectiveWorkspacePolicy === "fresh-attempt",
          },
          "hitl.rework_session_selected",
        );

        const downstream = downstreamOf(graph, target);

        if (downstream.length > 0) {
          await markDownstreamStale(runId, downstream, tx);
          log2.info(
            { from: node.id, reworkTarget: target, downstream },
            "rework: downstream nodes staled",
          );
        }
      }

      nextPendingInjectedVars = await resolveReworkInjectedComments({
        tx,
        runId,
        node,
        nodeAttemptId,
        nodeAttemptNumber,
        result,
        log: log2,
      });

      if (opts.driver) {
        await persistFinishContinuation(tx, runId, nodeAttemptId, {
          version: 1,
          targetNodeId: target ?? null,
          injectedVars: nextPendingInjectedVars ?? {},
          sessionPolicy: nextPendingSessionPolicy?.policy ?? null,
          ...(nextPendingFreshAttemptExcludeNodeId
            ? {
                freshAttemptExcludeNodeId: nextPendingFreshAttemptExcludeNodeId,
              }
            : {}),
          autoRetry: false,
          ...(prConflict ? { prConflict } : {}),
        });
      }
      await finishWaitApplication(tx, {
        waitContinuation: state.waitContinuation,
        nodeAttemptId,
        waitAssignmentId,
      });

      if (prConflict) {
        const [parked] = await tx
          .update(runs)
          .set({
            status: "Review",
            reviewEnteredAt: null,
            keepaliveUntil: null,
          })
          .where(
            and(
              eq(runs.id, runId),
              eq(runs.status, "Running"),
              eq(runs.executionAssignmentId, prConflict.assignmentId),
            ),
          )
          .returning({ id: runs.id });

        if (!parked) {
          throw new MaisterError(
            "CONFLICT",
            "Flow conflict handoff lost its run",
          );
        }
        await releaseAssignmentForRun(tx, runId, "waiting_condition");
      }
    },
  );

  if (!closed) {
    return parkCoordinatorDelegation(args);
  }
  if (prConflict) {
    await safeProject();

    return { kind: "pr_conflict" };
  }

  const next = outcome === undefined ? null : resolveTransition(node, outcome);

  log2.info(
    {
      from: node.id,
      outcome: outcome ?? "(no-match → terminal)",
      to: next ?? "(terminal)",
      rework: true,
    },
    "node transition",
  );
  await safeProject();

  return {
    kind: "continue",
    nextNodeId: next,
    ...(nextPendingInjectedVars !== undefined
      ? { pendingInjectedVars: nextPendingInjectedVars }
      : {}),
    ...(nextPendingSessionPolicy !== undefined
      ? { pendingSessionPolicy: nextPendingSessionPolicy }
      : {}),
    ...(nextPendingFreshAttemptExcludeNodeId !== undefined
      ? {
          pendingFreshAttemptExcludeNodeId:
            nextPendingFreshAttemptExcludeNodeId,
        }
      : {}),
    ...(selectedFailure
      ? {
          classifiedFailure: {
            nodeAttemptId,
            reason: selectedFailure,
          },
        }
      : {}),
  };
}

async function handleForwardTransition(
  args: SettleNodeTransitionArgs,
  outcome: string | undefined,
  selectedFailure: TerminalFailureReason | null,
): Promise<NodeTransitionOutcome> {
  const {
    env,
    state,
    attempt,
    materialized,
    result,
    structuredOutput,
    opts,
    safeProject,
  } = args;
  const { loaded, db, runId, worktreePath, waitAssignmentId, log: log2 } = env;
  const { node, nodeAttemptId } = attempt;

  const closeOutcome = await closeNodeCompletion(
    db,
    { nodeType: node.nodeType, runId },
    async (tx: Db) => {
      const attemptClose = await closeSucceededAttemptWithResultForNode(
        tx,
        loaded,
        node,
        nodeAttemptId,
        {
          stdout: result.stdout,
          vars: result.vars,
          exitCode: result.exitCode,
          decision:
            outcome === "success" && node.source.node.type !== "wait"
              ? undefined
              : outcome,
          acpSessionId: result.acpSessionId,
        },
        structuredOutput,
      );

      if (attemptClose.kind === "succeeded" && opts.driver) {
        await persistFinishContinuation(tx, runId, nodeAttemptId, {
          version: 1,
          targetNodeId:
            outcome === undefined ? null : resolveTransition(node, outcome),
          ...(selectedFailure ? { classifiedFailure: selectedFailure } : {}),
          injectedVars: {},
          sessionPolicy: null,
          autoRetry: false,
        });
      }

      if (attemptClose.kind === "succeeded") {
        await finishWaitApplication(tx, {
          waitContinuation: state.waitContinuation,
          nodeAttemptId,
          waitAssignmentId,
        });
      }

      return attemptClose;
    },
  );

  if (!closeOutcome) {
    return parkCoordinatorDelegation(args);
  }
  assertSucceededAttemptResult(closeOutcome.value);

  if (materialized && worktreePath && !isCompanyFlowRun(loaded)) {
    await cleanupNodeMaterialization({
      nodeAttemptId,
      runId: loaded.run.id,
      worktreePath,
      db,
    });
  }

  const next = outcome === undefined ? null : resolveTransition(node, outcome);

  log2.info(
    {
      from: node.id,
      outcome: outcome ?? "(no-match → terminal)",
      to: next ?? "(terminal)",
      rework: false,
    },
    "node transition",
  );
  await safeProject();

  return {
    kind: "continue",
    nextNodeId: next,
    ...(selectedFailure
      ? {
          classifiedFailure: {
            nodeAttemptId,
            reason: selectedFailure,
          },
        }
      : {}),
  };
}

export async function settleNodeTransition(
  args: SettleNodeTransitionArgs,
): Promise<NodeTransitionOutcome> {
  const { env, state, attempt, result, decideVerdict } = args;
  const { db, runId, log: log2 } = env;
  const {
    node,
    attempts,
    nodeAttemptId,
    nodeAttemptNumber,
    nodeReworkBaseline,
  } = attempt;

  const legacyOutcome =
    node.source.node.type === "wait" &&
    state.waitContinuation?.nodeAttemptId === nodeAttemptId
      ? state.waitContinuation.result!.outcome
      : node.source.node.type === "human"
        ? (result.decision ?? "success")
        : "success";
  const outcome = computeDecideOutcome({
    decide: node.decide,
    vars: (result.vars ?? {}) as Record<string, unknown>,
    verdict: decideVerdict,
    legacy: legacyOutcome,
  });

  if (node.decide !== undefined) {
    log2.debug(
      {
        nodeId: node.id,
        from: node.decide.from,
        confidence: decideVerdict?.confidence,
        chosenOutcome: outcome ?? "(no-match → terminal)",
      },
      "[decide] outcome computed",
    );
  }

  if (
    node.decide !== undefined &&
    outcome !== undefined &&
    !Object.hasOwn(node.transitions, outcome)
  ) {
    const msg = `node "${node.id}" decide produced outcome "${outcome}" with no declared transition (keys: ${Object.keys(node.transitions).join(", ") || "(none)"})`;

    log2.warn(
      { nodeId: node.id, outcome },
      "[decide] outcome not in transitions — CONFIG",
    );
    await failNodeAndBreak({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "decide_outcome_unknown",
      patch: { errorCode: "CONFIG", stdout: msg },
      log: log2,
    });

    return { kind: "break", failed: true, errorCode: "CONFIG" };
  }

  const selectedTarget =
    outcome === undefined ? undefined : node.transitions[outcome];
  const target = transitionNodeId(selectedTarget) ?? undefined;
  const selectedFailure = transitionFailureReason(selectedTarget);
  const isRework =
    node.rework !== undefined &&
    target !== undefined &&
    node.rework.allowedTargets.includes(target);

  if (
    !isRework &&
    !selectedFailure &&
    (outcome === undefined || resolveTransition(node, outcome) === null)
  ) {
    const check = await assertReviewEvidenceReady({
      db,
      runId,
      nodeId: node.id,
      nodeAttemptId,
      acpSessionId: result.acpSessionId,
      failureSite: "review_evidence_not_ready",
      logMessage: "review refusal (evidence not ready)",
      log: log2,
    });

    if (!check.ready) {
      return { kind: "break", failed: true, errorCode: check.errorCode };
    }
  }

  if (
    isRework &&
    node.rework !== undefined &&
    effectiveAttempts(
      nodeAttemptNumber,
      nodeReworkBaseline,
      nonCorrectionAttemptCount(attempts, node.id),
    ) > node.rework.maxLoops
  ) {
    return handleReworkExhaustion(args);
  }

  if (isRework) {
    return handleReworkTransition(args, outcome, target, selectedFailure);
  }

  return handleForwardTransition(args, outcome, selectedFailure);
}

export type PostActionAndGateStageOutcome =
  | {
      kind: "ready";
      structuredOutput: StructuredOutputOutcome;
      decideVerdict: DecideVerdict | undefined;
    }
  | { kind: "retry"; pendingAutoRetryNodeId: string }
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
      kind: "break";
      needsInput?: boolean;
      checkpointed?: boolean;
      failed?: boolean;
      errorCode?: MaisterErrorCode;
      errorReason?: string;
    }
  | { kind: "return" };

export async function runPostActionAndGateStage(args: {
  env: RunnerGraphEnv;
  attempt: NodeAttemptContext;
  actionStage: Extract<AttemptActionStageOutcome, { kind: "executed" }>;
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
  repairFailure:
    | {
        failureSite: string;
        errorCode: MaisterErrorCode;
        message: string;
      }
    | undefined;
  opts: RunGraphOptions;
  getExecution: () => AgentExecution | null;
  ensureExecution: () => Promise<AgentExecution>;
  parkOrYield: (
    nodeAttemptId: string,
    commandId: string | null,
  ) => Promise<void>;
  safeProject: () => Promise<void>;
}): Promise<PostActionAndGateStageOutcome> {
  const {
    env,
    attempt,
    actionStage,
    repairOutcomeKind,
    result,
    initialStructuredOutput,
    initialAiFilesPromoted,
    repairFailure,
    opts,
    getExecution,
    ensureExecution,
    parkOrYield,
    safeProject,
  } = args;
  const {
    context,
    materialized,
    humanReworkRestrictionPaths,
    planReviewCaptureTarget,
    planReviewState,
    declaredAiFiles,
    failTerminalOutputContract,
  } = actionStage;
  const {
    loaded,
    graph,
    db,
    rootDb,
    runtimeRoot,
    runId,
    artifactEnforcementActive,
    addressedProject,
    worktreePath,
    log: log2,
  } = env;
  const {
    node,
    nodeAttemptId,
    nodeAttemptNumber,
    nodeReworkBaseline,
    attempts,
    reusesCurrentAttempt,
    attemptCheckpointRef,
    completedAction,
    nodeSession,
  } = attempt;

  let aiFilesPromoted = initialAiFilesPromoted;
  const recorder = createOutputArtifactRecorder({
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    artifactEnforcementActive,
    declaredAiFiles,
    sealedArtifacts: result.sealedArtifacts,
    isAiFilesPromoted: () => aiFilesPromoted,
    db,
    rootDb,
    opts,
    log: log2,
  });

  const postActionOutcome = await runPostActionValidationAndOnMismatch({
    loaded,
    graph,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    nodeReworkBaseline,
    attempts,
    reusesCurrentAttempt,
    attemptCheckpointRef,
    completedAction,
    nodeSession,
    addressedProject,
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
    initialAiFilesPromoted,
    declaredAiFiles,
    repairFailure,
    failTerminalOutputContract,
    recorder,
    parkOrYield,
    applyGraphWorkspacePolicy: (policy, ckRef, opKey, targetId) =>
      applyGraphWorkspacePolicy(env, policy, ckRef, opKey, targetId),
    recordActionFailure: (n, id, failure, st) =>
      recordActionFailure(env, n, id, failure, st),
    safeProject,
  });

  if (postActionOutcome.kind !== "proceed") {
    return postActionOutcome;
  }

  aiFilesPromoted = postActionOutcome.aiFilesPromoted;

  const gatesOutcome = await runPreFinishGates({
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
  });

  if (gatesOutcome.kind === "driver_yielded") {
    return { kind: "return" };
  }
  if (gatesOutcome.kind === "fail") {
    return {
      kind: "break",
      failed: true,
      errorCode: gatesOutcome.errorCode,
      errorReason: gatesOutcome.errorReason,
    };
  }

  const artifactsOutcome = await captureAndRecordNodeArtifacts({
    loaded,
    node,
    runId,
    nodeAttemptId,
    nodeAttemptNumber,
    artifactEnforcementActive,
    planReviewCaptureTarget,
    planReviewState,
    result,
    recorder,
    aiFilesPromoted,
    runtimeRoot,
    db,
    rootDb,
    opts,
    log: log2,
  });

  if (artifactsOutcome.kind === "fail") {
    return {
      kind: "break",
      failed: true,
      errorCode: artifactsOutcome.errorCode,
      errorReason: artifactsOutcome.errorReason,
    };
  }

  return {
    kind: "ready",
    structuredOutput: postActionOutcome.structuredOutput,
    decideVerdict: gatesOutcome.decideVerdict,
  };
}

export function applyLoopStageOutcome(
  state: RunnerTraversalState,
  outcome:
    | Exclude<PostActionAndGateStageOutcome, { kind: "ready" }>
    | NodeTransitionOutcome,
): "continue" | "break" | "return" | "pr_conflict" {
  switch (outcome.kind) {
    case "return":
    case "driver_yielded":
      return "return";
    case "pr_conflict":
      return "pr_conflict";
    case "retry":
      state.pendingAutoRetryNodeId = outcome.pendingAutoRetryNodeId;

      return "continue";
    case "break":
      if (outcome.needsInput) state.needsInput = true;
      if ("checkpointed" in outcome && outcome.checkpointed) {
        state.checkpointed = true;
      }
      if (outcome.failed) state.failed = true;
      if (outcome.errorCode !== undefined)
        state.runErrorCode = outcome.errorCode;
      if (outcome.errorReason !== undefined) {
        state.runErrorReason = outcome.errorReason;
      }

      return "break";
    case "rework_continue":
    case "continue":
      if (outcome.pendingInjectedVars !== undefined) {
        state.pendingInjectedVars = outcome.pendingInjectedVars;
      }
      if (outcome.pendingSessionPolicy !== undefined) {
        state.pendingSessionPolicy = outcome.pendingSessionPolicy;
      }
      if (
        "pendingFreshAttemptExcludeNodeId" in outcome &&
        outcome.pendingFreshAttemptExcludeNodeId !== undefined
      ) {
        state.pendingFreshAttemptExcludeNodeId =
          outcome.pendingFreshAttemptExcludeNodeId;
      }
      if (outcome.classifiedFailure !== undefined) {
        state.classifiedFailure = outcome.classifiedFailure;
      }
      state.currentNodeId = outcome.nextNodeId;

      return "continue";
  }
}
