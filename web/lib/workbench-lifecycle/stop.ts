import "server-only";

import type {
  LifecycleContext,
  StopFlowWorkbenchResult,
  StopWorkbenchRunResult,
  WorkbenchLifecycleDeps,
  WorkbenchLifecycleOptions,
} from "./types";

import {
  isEnabled,
  loadAuthorizedSessionContext,
  loadTokenScopedContext,
  requireActionAllowed,
} from "./context";
import { db } from "./db";
import {
  defaultWorkbenchLifecycleDeps,
  depsFromOptions,
  workbenchLifecycleDepsForUser,
} from "./deps";
import { log } from "./types";

import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { MaisterError } from "@/lib/errors";
import {
  ABANDONABLE_STATUSES,
  markAbandoned,
} from "@/lib/runs/state-transitions";

async function stopLiveSupervisorSession(
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<boolean> {
  // Match the run's live supervisor sessions by the server-owned runId, NOT by
  // run_sessions.acp_session_id: the graph runner persists acp_session_id only
  // AFTER a node's prompt returns (runner-graph.ts), so a node still mid-prompt
  // has a null column while its agent session is live. Matching on acp ids there
  // finds nothing and the caller parks the run terminal while the agent keeps
  // mutating the worktree (split-brain). runId is always present on the
  // supervisor record and is the correct boundary — the same idiom the keepalive
  // watchdog uses (keepalive-sweeper.ts). A run may hold N logical sessions
  // (sequential, but stop EVERY live one); never narrow by stepId, which would
  // spare a live session of a different node.
  const client = await deps.executionHosts.forRun(ctx.run.id, {
    teardown: true,
  });
  const sessions = await client.sessionsForRun();
  let stoppedAny = false;

  for (const session of sessions) {
    if (session.status !== "live") continue;

    await client.deleteSession(session.sessionId);
    stoppedAny = true;

    log.info(
      { runId: ctx.run.id, supervisorSessionId: session.sessionId },
      "workbench stop — live supervisor session killed",
    );
  }

  return stoppedAny;
}

async function stopFlowAfterAuth(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopFlowWorkbenchResult> {
  if (!isEnabled(ctx, "stop")) {
    requireActionAllowed(ctx, "stop");
  }

  await deps.cascadeOrchestratorIfNeeded(ctx.run);

  // A queued condition wait has no live session. If admission wins, leave
  // its successor alone and let the exact Pending CAS report the conflict.
  const supervisorStopped =
    ctx.run.status === "Pending"
      ? false
      : await stopLiveSupervisorSession(ctx, deps);

  await deps.markStoppedAndCloseAssignments({
    runId,
    endedAt: new Date(),
    reason: "run stopped by operator",
    ...(ctx.run.status === "Pending"
      ? { expectedRunStatus: ctx.run.status }
      : {}),
  });

  try {
    await deps.promoteNextPending();
  } catch (err) {
    log.error(
      {
        runId,
        projectId: ctx.run.projectId,
        err: err instanceof Error ? err.message : String(err),
      },
      "promoteNextPending after workbench stop failed",
    );
  }

  return { ok: true, runId, runStatus: "Review", supervisorStopped };
}

async function stopAgentAfterAuth(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopWorkbenchRunResult> {
  if (!isEnabled(ctx, "stop")) {
    requireActionAllowed(ctx, "stop");
  }

  const operational = ctx.run.agentKind === "operational";
  const stoppedBeforeFinalization =
    !operational && (await stopLiveSupervisorSession(ctx, deps));

  const finalize = await deps.finalizeAgentRun({
    runId,
    reason: "operator",
    ...(operational ? { executionHosts: deps.executionHosts } : {}),
    ...(operational && ctx.viewerUserId
      ? { projectOperatorUserId: ctx.viewerUserId }
      : {}),
  });
  const supervisorStopped =
    finalize.supervisorStopped ?? stoppedBeforeFinalization;

  if (!finalize.finalized) {
    const current = await deps.loadContext(runId);

    if (current.run.status !== "Abandoned") {
      throw new MaisterError(
        "CONFLICT",
        `agent stop finalization has not confirmed abandonment: ${runId}`,
        {
          details: {
            reason: "agent_stop_finalization_pending",
            runId,
            status: current.run.status,
          },
        },
      );
    }

    log.info(
      { runId },
      "agent stop finalize was a no-op (run already abandoned)",
    );

    return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
  }

  // Operational disposition owns preservation, materialization restoration and
  // removal. A second legacy cleanup can run after that workspace is removed.
  if (
    ctx.run.agentKind !== "operational" &&
    ctx.workspace &&
    ctx.workspace.removedAt === null
  ) {
    await deps.cleanupAgentMaterializations({
      runId,
      worktreePath: ctx.workspace.worktreePath,
    });
  }

  return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
}

export async function stopRunByKind(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopWorkbenchRunResult> {
  switch (ctx.run.runKind) {
    case "flow": {
      const result = await stopFlowAfterAuth(runId, ctx, deps);

      return {
        ok: true,
        runId,
        runStatus: result.runStatus,
        supervisorStopped: result.supervisorStopped,
      };
    }
    case "scratch": {
      const result = await deps.stopScratchWorkbench(
        runId,
        ctx.viewerUserId ?? undefined,
      );

      if (result.runStatus !== "Review" && result.runStatus !== "Abandoned")
        throw new MaisterError(
          "CONFLICT",
          "Scratch run changed before stop could apply",
          {
            details: {
              reason: "run_state_changed",
              runId,
              status: result.runStatus,
            },
          },
        );

      return {
        ok: true,
        runId,
        runStatus: result.runStatus,
        supervisorStopped: result.supervisorStopped,
      };
    }
    case "agent":
      return stopAgentAfterAuth(runId, ctx, deps);
    default:
      throw new MaisterError(
        "PRECONDITION",
        `cannot stop run of kind ${ctx.run.runKind}: ${runId}`,
      );
  }
}

export async function stopFlowWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopFlowWorkbenchResult> {
  const deps = depsFromOptions(options);
  const { ctx } = await loadAuthorizedSessionContext(deps, runId, "recoverRun");

  if (ctx.run.runKind !== "flow") {
    throw new MaisterError(
      "PRECONDITION",
      `run is not a flow workbench: ${runId}`,
    );
  }

  return stopFlowAfterAuth(runId, ctx, deps);
}

// POST /api/runs/{runId}/stop — generalized stop dispatched on run kind.
export async function stopWorkbenchRun(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopWorkbenchRunResult> {
  const deps = depsFromOptions(options);
  const { ctx } = await loadAuthorizedSessionContext(deps, runId, "recoverRun");

  return stopRunByKind(runId, ctx, deps);
}

// ADR-163 (owner decision Q1-A): the coordinator's `run_cancel` ENDS a
// delegated flow child. The operator stop keeps its stop-to-Review semantic for
// humans, but a child the coordinator cancels is not reviewable work, and a
// child parked in Review still counts as LIVE for the shared fan-out cap while
// run_rework / run_message are refused for flow children — cancel-to-Review left
// the coordinator no way to reclaim capacity except promoting a half-done diff.
// Gated on the abandonable set rather than the workbench "stop" policy so a
// child a human already parked in Review can still be cancelled; a terminal
// child refuses CONFLICT like the agent arm. `markAbandoned` emits run.abandoned
// with parent_run_id (the parent wake) and stamps the GC deadline; assignments
// close in the same transaction.
async function cancelDelegatedFlowChild(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopWorkbenchRunResult> {
  if (!(ABANDONABLE_STATUSES as readonly string[]).includes(ctx.run.status)) {
    throw new MaisterError(
      "CONFLICT",
      `run ${runId} is ${ctx.run.status} and cannot be cancelled`,
    );
  }

  // A flow child may itself coordinate a sub-tree: children first.
  await deps.cascadeOrchestratorIfNeeded(ctx.run);

  const supervisorStopped = await stopLiveSupervisorSession(ctx, deps);

  await db().transaction(async (tx) => {
    const abandoned = await markAbandoned(runId, {
      db: tx,
      cause: { code: null, reason: "child_cancel", source: "workbench" },
    });

    if (!abandoned.ok) {
      // Lost the CAS to a concurrent terminal write — the outcome is identical;
      // surface that this call was not the finalizer (agent-arm parity).
      log.info(
        { runId, reason: abandoned.reason },
        "delegated flow child cancel was a no-op (run already terminal)",
      );

      return;
    }

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "run cancelled by orchestrator",
    });
  });

  try {
    await deps.promoteNextPending();
  } catch (err) {
    log.error(
      {
        runId,
        projectId: ctx.run.projectId,
        err: err instanceof Error ? err.message : String(err),
      },
      "promoteNextPending after delegated child cancel failed",
    );
  }

  log.info(
    { runId, parentRunId: ctx.run.parentRunId, supervisorStopped },
    "[delegation.cancel] delegated flow child abandoned by its coordinator",
  );

  return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
}

// M37 (ADR-098): the same generalized stop, reached from the /api/v1/ext token
// surface (run_cancel). There is no browser session here — authority is the
// run-bound token, so the session check is skipped and authorization is the
// caller's already-derived project (the run must belong to the token's
// project). The run-kind dispatch and supervisor teardown are identical.
export async function stopWorkbenchRunForToken(
  runId: string,
  args: { projectId: string; ownerUserId?: string | null },
  options?: WorkbenchLifecycleOptions,
): Promise<StopWorkbenchRunResult> {
  const deps =
    options?.deps ??
    (args.ownerUserId
      ? workbenchLifecycleDepsForUser(args.ownerUserId)
      : defaultWorkbenchLifecycleDeps());
  const ctx = await loadTokenScopedContext(deps, runId, args, options);

  if (ctx.run.runKind === "flow" && ctx.run.parentRunId) {
    return cancelDelegatedFlowChild(runId, ctx, deps);
  }

  if (ctx.run.runKind === "scratch" && !args.ownerUserId)
    throw new MaisterError("PRECONDITION", "Scratch stop requires its author");

  return stopRunByKind(runId, ctx, deps);
}
