import "server-only";

import type { NodeAttempt, Run as RunRow } from "@/lib/db/schema";
import type { CompiledNode, FlowGraph } from "../compile";
import type { Db, LoadedRun } from "../runner-core";

import { and, eq, isNotNull } from "drizzle-orm";

import { compileManifest } from "../compile";
import {
  appendNodeAttempt,
  getNodeAttemptsForRun,
  hasPendingTakeoverResume,
} from "../ledger";
import { hasOpenGatePrompt, hasOpenNodePrompt } from "../prompt-permission";
import { ensureRunContextExcluded } from "../run-context";
import {
  asError,
  isAddressedCompanyFlow,
  isCompanyFlowRun,
  requireProjectFlowRun,
  resolveFlowRuntimeRoot,
} from "../runner-core";
import { workspaceCheckpointTargets } from "../traversal-requirements";
import { loadGatePermissionContinuation } from "../gate-permission-resume";

import {
  classifyResumeModes,
  collectDeclaredCommentsVars,
  restoreContinuationState,
} from "./graph-utils";
import {
  emitProjectFlowWebhook,
  graphDomainEventScope,
  graphLog,
  type AdmittedWait,
  type ClarificationContext,
  type GatePermissionContinuation,
  type GraphRunEnv,
  type GraphTraversalState,
  type RunGraphOptions,
} from "./types";

import { companyAgentWorkdirPath } from "@/lib/agents/workspace-paths";
import { prepareCompanyFlowWorkspace } from "@/lib/agents/company-flow-workspace";
import {
  loadSelectableCapabilities,
  pinCatalogToSnapshot,
} from "@/lib/capabilities/resolver";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import { semverGte } from "@/lib/flows/engine-version";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { restoreInterruptedWorkspace } from "@/lib/runs/interrupt-workspace";
import { applyNodeRestartCheckpoint } from "@/lib/runs/node-restart-checkpoint";
import { assertTaskAdmissionForDispatch } from "@/lib/tasks/qualification-admission";
import { taskLaunchClarificationsForRun } from "@/lib/tasks/launch-execution-input";
import { admittedConditionWait } from "@/lib/waits/lifecycle";

export type ResumeClassification = ReturnType<typeof classifyResumeModes>;

export type RunnerGraphEnv = Omit<
  GraphRunEnv,
  "clarificationContext" | "checkpointTargets"
> & {
  clarificationContext: ClarificationContext | null;
  checkpointTargets: ReadonlySet<string>;
};

export type RunnerTraversalState = Omit<
  GraphTraversalState,
  "recoveredConflict" | "waitContinuation"
> & {
  recoveredConflict: AdmittedWait | null;
  waitContinuation: AdmittedWait | null;
};

export type AdmittedGraphTraversal =
  | {
      kind: "admitted";
      env: RunnerGraphEnv;
      state: RunnerTraversalState;
      resume: ResumeClassification;
      gateParentAttempt: NodeAttempt | undefined;
      gatePermissionContinuation: GatePermissionContinuation;
    }
  | { kind: "exit" };

type WaitInspectionResult = {
  waitAssignmentId: string | null;
  recoveredConflict: AdmittedWait | null;
  waitContinuation: AdmittedWait | null;
};

async function inspectWaitContinuation(
  db: Db,
  loaded: LoadedRun,
  opts: RunGraphOptions,
): Promise<WaitInspectionResult> {
  const waitAssignmentId =
    opts.driver?.claim.scope === "assignment"
      ? opts.driver.claim.assignmentId
      : null;
  const admittedWait = waitAssignmentId
    ? await admittedConditionWait(db, loaded.run.id, waitAssignmentId)
    : null;

  const recoveredConflict =
    admittedWait?.continuation?.prConflict?.waitId === admittedWait?.id &&
    admittedWait?.continuation?.targetNodeId === loaded.run.currentStepId &&
    admittedWait?.continuation?.prConflict?.assignmentId !== waitAssignmentId
      ? admittedWait
      : null;
  const waitContinuation = recoveredConflict ? null : admittedWait;

  if (
    admittedWait &&
    (!admittedWait.result ||
      admittedWait.flowRevision !== loaded.run.flowRevision)
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Wait continuation no longer matches the pinned graph revision",
    );
  }

  return { waitAssignmentId, recoveredConflict, waitContinuation };
}

async function claimNeedsInputResume(
  db: Db,
  loaded: LoadedRun,
  resumeNodeId: string,
  log2: typeof graphLog,
): Promise<boolean> {
  const runId = loaded.run.id;
  // Atomic resume claim (ported from runFlow): only ONE concurrent runGraph
  // call may flip this NeedsInput row to Running and continue.
  const acquired = await db.transaction(async (tx: Db) => {
    const rows: RunRow[] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId));
    const fresh = rows[0];

    if (!fresh || fresh.status !== "NeedsInput") return false;
    if (fresh.currentStepId !== resumeNodeId) return false;

    await tx
      .update(runs)
      .set({ status: "Running" })
      .where(
        and(
          eq(runs.id, runId),
          eq(runs.status, "NeedsInput"),
          eq(runs.currentStepId, resumeNodeId),
        ),
      );

    return true;
  });

  if (!acquired) {
    log2.info(
      { currentStepId: resumeNodeId },
      "runGraph resume claim lost — another invocation owns this resume",
    );

    return false;
  }

  loaded.run.status = "Running";

  return true;
}

async function claimCrashResume(
  db: Db,
  runId: string,
  resumeNodeId: string | null,
  log2: typeof graphLog,
): Promise<boolean> {
  // M19 crash-recover claim: the run is already Running (driveResume flipped
  // it). Single-winner guard = CAS-clear resume_started_at (set by recover /
  // scheduler-promote). The winner clears it and traverses from resumeNodeId
  // (re-running the crashed node as a fresh attempt); a concurrent loser sees
  // it already null → 0 rows → bails. No status change (already Running).
  const claimed = await db
    .update(runs)
    .set({ resumeStartedAt: null })
    .where(and(eq(runs.id, runId), isNotNull(runs.resumeStartedAt)))
    .returning({ id: runs.id });

  if (claimed.length === 0) {
    log2.info(
      { currentStepId: resumeNodeId },
      "runGraph crash-resume claim lost — another invocation owns this resume",
    );

    return false;
  }

  log2.info(
    { currentStepId: resumeNodeId },
    "runGraph crash-resume claim acquired — re-dispatching retry_safe node",
  );

  return true;
}

async function claimTakeoverResume(
  db: Db,
  loaded: LoadedRun,
  graph: FlowGraph,
  resumeNodeId: string | null,
  opts: RunGraphOptions,
  log2: typeof graphLog,
): Promise<{ claimed: true; attemptId: string } | { claimed: false }> {
  const runId = loaded.run.id;
  // Takeover-return resume claim. Under a row lock, re-verify the recorded
  // return is still un-resumed (no fresh re-entry attempt), then append the
  // first re-entry attempt as the OBSERVABLE claim marker. A concurrent
  // loser's FOR UPDATE blocks until commit, re-checks
  // hasPendingTakeoverResume → now false (this attempt exists) → bails.
  const result = await db.transaction(async (tx: Db) => {
    const locked: RunRow[] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");
    const fresh = locked[0];

    if (!fresh || fresh.status !== "Running") return null;
    if (fresh.currentStepId !== resumeNodeId) return null;

    const stillPending = await hasPendingTakeoverResume(
      runId,
      resumeNodeId as string,
      tx,
    );

    if (!stillPending) return null;

    const reentryNode: CompiledNode | undefined = graph.nodes.get(
      resumeNodeId as string,
    );

    if (!reentryNode) return null;

    const appended = await appendNodeAttempt({
      runId,
      nodeId: resumeNodeId as string,
      nodeType: reentryNode.nodeType,
      // ADR-228 (REQ-FC14): stamp the active execution assignment across all
      // node types (ai_coding, cli, check) so durable continuations and
      // restart_node claims remain pinned to the active generation.
      executionAssignmentId:
        opts.driver?.claim.scope === "assignment"
          ? opts.driver.claim.assignmentId
          : (opts.execution?.client.assignment.id ??
            loaded.run.executionAssignmentId ??
            null),
      db: tx,
    });

    return appended.id;
  });

  if (!result) {
    log2.info(
      { currentStepId: resumeNodeId },
      "runGraph takeover-return resume claim lost — another invocation owns this resume",
    );

    return { claimed: false };
  }

  log2.info(
    { currentStepId: resumeNodeId, nodeAttemptId: result },
    "runGraph resuming returned takeover at transitions.takeover re-entry",
  );

  return { claimed: true, attemptId: result };
}

async function claimResumeOwnership(args: {
  db: Db;
  loaded: LoadedRun;
  graph: FlowGraph;
  resume: ResumeClassification;
  opts: RunGraphOptions;
  log2: typeof graphLog;
}): Promise<
  { won: true; claimedTakeoverAttemptId: string | null } | { won: false }
> {
  const { db, loaded, graph, resume, opts, log2 } = args;
  const {
    isNeedsInputResume,
    isCrashResume,
    isFailedNodeRestart,
    isTakeoverResume,
    resumeNodeId,
  } = resume;

  if (isNeedsInputResume && resumeNodeId !== null) {
    const won = await claimNeedsInputResume(db, loaded, resumeNodeId, log2);

    return won ? { won: true, claimedTakeoverAttemptId: null } : { won: false };
  }

  if (isCrashResume && !isFailedNodeRestart) {
    const won = await claimCrashResume(db, loaded.run.id, resumeNodeId, log2);

    return won ? { won: true, claimedTakeoverAttemptId: null } : { won: false };
  }

  if (isTakeoverResume) {
    const res = await claimTakeoverResume(
      db,
      loaded,
      graph,
      resumeNodeId,
      opts,
      log2,
    );

    return res.claimed
      ? { won: true, claimedTakeoverAttemptId: res.attemptId }
      : { won: false };
  }

  return { won: true, claimedTakeoverAttemptId: null };
}

async function failClosedStaleResumePointer(
  db: Db,
  loaded: LoadedRun,
  resumeNodeId: string,
  log2: typeof graphLog,
): Promise<never> {
  const runId = loaded.run.id;

  log2.error(
    { currentStepId: resumeNodeId, flowRevision: loaded.run.flowRevision },
    "stale resume pointer — node id not in compiled graph; failing closed",
  );
  await db.transaction(async (tx: Db) => {
    const rows = await tx
      .update(runs)
      .set({ status: "Crashed", endedAt: new Date(), currentStepId: null })
      .where(eq(runs.id, runId))
      .returning({
        projectId: runs.projectId,
        taskId: runs.taskId,
        flowId: runs.flowId,
        runKind: runs.runKind,
        parentRunId: runs.parentRunId,
      });

    if (rows.length > 0) {
      await closeFlowNodeQuestions(tx, runId, "stale graph resume pointer");
      await releaseAssignmentForRun(tx, runId, "run_terminal");
      await emitProjectFlowWebhook({
        db: tx,
        type: "run.crashed",
        projectId: rows[0].projectId,
        runId,
        data: { errorCode: "CONFIG" },
      });
      await emitDomainEvent({
        db: tx,
        kind: "run.crashed",
        ...graphDomainEventScope(loaded),
        runId,
        taskId: rows[0].taskId,
        actor: { type: "system", id: null },
        parentRunId: rows[0].parentRunId,
        cause: {
          code: "CONFIG",
          reason: "stale_resume_pointer",
          source: "graph",
        },
        payload: {
          runId,
          taskId: rows[0].taskId,
          flowId: rows[0].flowId,
          runKind: rows[0].runKind,
          reason: "CONFIG",
        },
      });
    }
  });

  throw new MaisterError(
    "CONFIG",
    `currentStepId="${resumeNodeId}" not found in graph for run ${runId}`,
  );
}

export async function admitGraphTraversal(
  loaded: LoadedRun,
  opts: RunGraphOptions,
): Promise<AdmittedGraphTraversal> {
  const db: Db = opts.db ?? getDb();
  const rootDb: Db = opts.driver?.rootDb ?? db;
  const runtimeRoot = resolveFlowRuntimeRoot(opts.runtimeRoot);
  const runId = loaded.run.id;
  const log2 = graphLog.child({ runId });

  log2.info({ runtimeRoot }, "runGraph start");

  if (loaded.run.status !== "Running" && loaded.run.status !== "NeedsInput") {
    throw new MaisterError(
      "PRECONDITION",
      `run ${runId} not in Running/NeedsInput state (got ${loaded.run.status})`,
    );
  }

  const graph = compileManifest(loaded.manifest);
  // M12 (T3.2): artifact enforcement is only active when the manifest declares
  // compat.engine_min >= 1.2.0 (the version that introduced typed artifacts).
  const artifactEnforcementActive = semverGte(
    loaded.manifest.compat?.engine_min ?? "0.0.0",
    "1.2.0",
  );
  const hasOpenNodePromptFlag =
    Boolean(opts.driver) &&
    loaded.run.status === "NeedsInput" &&
    (await hasOpenNodePrompt(db, runId));
  const hasOpenGatePromptFlag =
    !hasOpenNodePromptFlag &&
    Boolean(opts.driver) &&
    loaded.run.status === "NeedsInput" &&
    (await hasOpenGatePrompt(db, runId));
  const prePermissionsNeedsInput =
    !hasOpenNodePromptFlag &&
    !hasOpenGatePromptFlag &&
    loaded.run.status === "NeedsInput" &&
    loaded.run.currentStepId !== null;
  const needsTakeoverCheck =
    !prePermissionsNeedsInput &&
    !opts.crashResume &&
    !opts.orchestratorResume &&
    !opts.consensusResume &&
    loaded.run.status === "Running" &&
    loaded.run.currentStepId !== null;
  const hasPendingTakeover = needsTakeoverCheck
    ? await hasPendingTakeoverResume(runId, loaded.run.currentStepId!, db)
    : false;

  const { waitAssignmentId, recoveredConflict, waitContinuation } =
    await inspectWaitContinuation(db, loaded, opts);

  // A won durable claim replaces the old in-memory "has attempts" ownership
  // assumption. Explicit operator/child resume modes still keep their own
  // authorization and limits; ordinary recovery only continues the open visit.
  const priorAttempts = opts.driver
    ? await getNodeAttemptsForRun(runId, db)
    : [];
  const gateParentAttempt = priorAttempts.findLast(
    (attempt) => attempt.nodeId === loaded.run.currentStepId,
  );
  const gatePermissionContinuation =
    opts.driver?.claim.scope === "assignment" && gateParentAttempt
      ? await loadGatePermissionContinuation(db, {
          runId,
          assignmentId: opts.driver.claim.assignmentId,
          nodeAttemptId: gateParentAttempt.id,
        })
      : null;

  // M11b / M19 / M37 / M41: classify resume mode from persisted status + flags.
  const resume = classifyResumeModes({
    runStatus: loaded.run.status,
    currentStepId: loaded.run.currentStepId,
    hasDriver: Boolean(opts.driver),
    hasOpenNodePrompt: hasOpenNodePromptFlag,
    hasOpenGatePrompt: hasOpenGatePromptFlag,
    hasPendingTakeover,
    priorAttemptsCount: priorAttempts.length,
    completedResumeTargetStepId: opts.completedResume?.targetStepId,
    crashResume: opts.crashResume,
    orchestratorResume: opts.orchestratorResume,
    consensusResume: opts.consensusResume,
  });

  const claimResult = await claimResumeOwnership({
    db,
    loaded,
    graph,
    resume,
    opts,
    log2,
  });

  if (!claimResult.won) {
    return { kind: "exit" };
  }

  // M11b (ADR-030): a `Running` run that is NOT a fresh launch (it already has
  // node_attempts) and was NOT claimed here as a resume is owned by ANOTHER
  // live traversal — a concurrent re-dispatch (the return route's queueMicrotask
  // + the F3 sweep both firing). It MUST NOT start a SECOND traversal from
  // graph.entry, which would re-run the upstream agent and clobber the human's
  // edits. Bail so the in-flight traversal remains the single writer. A genuine
  // fresh launch is `Running` with zero attempts and proceeds from entry.
  if (loaded.run.status === "Running" && !resume.isResume) {
    const existing = await getNodeAttemptsForRun(runId, db);

    if (existing.length > 0) {
      log2.info(
        { attempts: existing.length },
        "runGraph: Running run already in flight (has attempts) — another traversal owns it; no-op",
      );

      return { kind: "exit" };
    }
  }

  if (
    resume.isResume &&
    resume.resumeNodeId !== null &&
    !graph.nodes.has(resume.resumeNodeId)
  ) {
    await failClosedStaleResumePointer(db, loaded, resume.resumeNodeId, log2);
  }

  const addressedCompany = isAddressedCompanyFlow(loaded);
  const addressedProject =
    !isCompanyFlowRun(loaded) &&
    loaded.workspace.ownershipKind === "host_owned";
  const worktreePath = isCompanyFlowRun(loaded)
    ? addressedCompany
      ? undefined
      : companyAgentWorkdirPath(loaded.run.companyId, runId)
    : (loaded.workspace.worktreePath ?? undefined);
  // M14 T4.1 / M27 T-B5 (ADR-069): load the live selectable catalog ONCE, then
  // PIN it to the launch-frozen `runs.resolved_capability_set` snapshot so a
  // mid-run edit/publish (a new same-id record at any scope, or a wholly new
  // capability) cannot change what THIS run materializes — in-flight
  // immutability. A run launched before the snapshot existed
  // (resolvedCapabilitySet null) keeps the prior live-catalog behavior.
  const catalog = isCompanyFlowRun(loaded)
    ? []
    : pinCatalogToSnapshot(
        await loadSelectableCapabilities(loaded.run.projectId, db),
        loaded.run.resolvedCapabilitySet,
      );

  const restored = restoreContinuationState({
    priorAttempts,
    isDurableContinuation: resume.isDurableContinuation,
    isCrashResume: resume.isCrashResume,
    isFailedNodeRestart: resume.isFailedNodeRestart,
    isExternallyCompletedResume: resume.isExternallyCompletedResume,
    hasWaitContinuation: waitContinuation !== null,
    resumeNodeId: resume.resumeNodeId,
    currentStepId: loaded.run.currentStepId,
    graphEntry: graph.entry,
  });

  // Seeded once per run so any `{{ <commentsVar> }}` reference is renderable on
  // a node's initial (non-rework) visit too; pendingInjectedVars overlays the
  // real comments on the rework attempt it targets.
  const declaredCommentsVars = collectDeclaredCommentsVars(
    graph.nodes.values(),
  );

  // P7 (ADR-103, Q3): ensure `.maister/` is git-excluded BEFORE the first
  // run.json write (capability materialization is per-node, so a capability-less
  // flow would otherwise never set it), then confirm the write is git-leak-safe.
  const runContextWriteSafe = Boolean(
    worktreePath &&
    !isCompanyFlowRun(loaded) &&
    (await ensureRunContextExcluded(worktreePath).catch((err) => {
      log2.debug(
        { err: asError(err).message },
        "[run-context] exclude ensure skipped",
      );

      return false;
    })),
  );

  const clarificationContext = isCompanyFlowRun(loaded)
    ? null
    : await taskLaunchClarificationsForRun(
        db,
        { ...loaded.run, taskId: loaded.task.id },
        loaded.task.prompt,
      );

  const env: RunnerGraphEnv = {
    loaded,
    db,
    rootDb,
    runtimeRoot,
    runId,
    log: log2,
    graph,
    artifactEnforcementActive,
    addressedCompany,
    addressedProject,
    worktreePath,
    catalog,
    declaredCommentsVars,
    runContextWriteSafe,
    clarificationContext,
    driver: opts.driver,
    executionHosts: opts.executionHosts,
    execution: opts.execution ?? null,
    signal: opts.driver?.signal ?? opts.signal,
    isInFlightPermissionContinuation: resume.isInFlightPermissionContinuation,
    isInFlightNodePermissionContinuation:
      resume.isInFlightNodePermissionContinuation,
    waitAssignmentId,
    checkpointTargets: workspaceCheckpointTargets(graph),
  };

  const state: RunnerTraversalState = {
    currentNodeId: restored.currentNodeId,
    currentAttemptId: null,
    needsInput: false,
    checkpointed: false,
    failed: false,
    classifiedFailure: restored.classifiedFailure,
    runErrorCode: null,
    runErrorReason: undefined,
    requiresSynthesisRecovery: false,
    integrityLimit: undefined,
    nativeTokenFamilyNeedsCleanup: false,
    pendingInjectedVars: restored.pendingInjectedVars,
    pendingCompletedResumeNodeId: restored.pendingCompletedResumeNodeId,
    pendingDurableResumeNodeId: restored.pendingDurableResumeNodeId,
    pendingAutoRetryNodeId: restored.pendingAutoRetryNodeId,
    pendingFreshAttemptExcludeNodeId: restored.pendingFreshAttemptExcludeNodeId,
    pendingSessionPolicy: restored.pendingSessionPolicy,
    claimedTakeoverAttemptId: claimResult.claimedTakeoverAttemptId,
    recoveredConflict,
    waitContinuation,
    lastBrain: undefined,
  };

  return {
    kind: "admitted",
    env,
    state,
    resume,
    gateParentAttempt,
    gatePermissionContinuation,
  };
}

export async function prepareTraversalWorkspace(args: {
  env: RunnerGraphEnv;
  state: RunnerTraversalState;
  resume: ResumeClassification;
  opts: RunGraphOptions;
}): Promise<"ready" | "deferred"> {
  const { env, state, resume, opts } = args;
  const { loaded, db, rootDb, runId, addressedProject, log: log2 } = env;

  if (isCompanyFlowRun(loaded)) {
    await prepareCompanyFlowWorkspace(db, runId, {
      transport: opts.executionHosts?.transport,
      signal: opts.driver?.signal ?? opts.signal,
    });
  }
  if (!isCompanyFlowRun(loaded)) {
    await assertTaskAdmissionForDispatch(rootDb, runId);
  }
  if (addressedProject && opts.driver) {
    await restoreInterruptedWorkspace(rootDb, opts.driver, state.currentNodeId);
  }
  if (
    resume.isFailedNodeRestart &&
    opts.crashResume?.checkpoint &&
    opts.driver &&
    resume.resumeNodeId
  ) {
    const { checkpoint } = opts.crashResume;

    try {
      await applyNodeRestartCheckpoint({
        db,
        claim: opts.driver.claim,
        nodeId: resume.resumeNodeId,
        worktree: requireProjectFlowRun(loaded).workspace,
        intent: checkpoint,
      });
    } catch (error) {
      if (isMaisterError(error) && error.details?.reason === "operation_busy") {
        log2.warn(
          { nodeId: resume.resumeNodeId, attemptId: checkpoint.attemptId },
          "node checkpoint restore deferred for repository mutation",
        );

        return "deferred";
      }
      throw error;
    }
  }

  return "ready";
}
