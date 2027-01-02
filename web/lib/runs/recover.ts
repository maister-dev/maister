import "server-only";

import type { ExecutionAssignment, ExecutionCommand } from "@/lib/db/schema";
import type { CreateSessionInput } from "@/lib/execution-host";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { TaskLaunchRecoveryAuthority } from "@/lib/tasks/launch-continuation";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";

import { and, count, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { childObligationCounts } from "@/lib/orchestrator/child-obligations";
import { authorizeCompanyRunUserActionInTransaction } from "@/lib/agents/company-run-read-access";
import { assertAgentExecutionQuiescent } from "@/lib/agents/execution-quiescence";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import { assertInteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  executionAssignments,
  executionCommands,
  flowNodeRestartCheckpoints,
  nodeAttempts,
} from "@/lib/db/schema";
import { isProjectionTransactionUnavailable } from "@/lib/execution-host/events/projection-transaction";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  prepareRestartRecovery,
  consumeRestartSettlement,
} from "@/lib/execution-host/workspace-recovery";
import {
  settleAddressedGitOperation,
  FlowWorkloadContinuationPending,
} from "@/lib/flows/addressed-workload";
import { loadFailedNodeRestartTarget } from "@/lib/runs/failed-node-restart";
import { loadNodeRestartCheckpointPreview } from "@/lib/runs/node-restart-checkpoint";
import {
  hostRestartTaskLaunchRecoveryAuthority,
  prepareTaskLaunchRecovery,
} from "@/lib/tasks/launch-continuation";
import { findHostRestartRecovery } from "@/lib/runs/host-restart-recovery";
import { resolveNodeRecoverInfo } from "@/lib/flows/graph/current-node-kind";
import {
  authorizeGateCrashRecovery,
  loadGateCrashRecoveryWitness,
} from "@/lib/flows/graph/gate-crash-recovery";
import { classifyRecover } from "@/lib/runs/recover-classify";
import { loadConsensusRecoveryEvidence } from "@/lib/flows/graph/consensus/recovery-evidence";
import { workbenchClaimHoldsTree } from "@/lib/runs/lifecycle-claim";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import {
  applyCrashedTurnEvidence,
  clearCrashRecoverMarker,
  closeCrashedNodeAttempts,
  resolveNodeResumeSessionId,
  CRASH_RECOVER_BUDGET_RESET,
} from "@/lib/runs/crash-recover";
import { crashRunningRun } from "@/lib/runs/state-transitions";
import { maxConcurrentRunsCap, releaseSlotOnIdle } from "@/lib/scheduler";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import {
  createExecutionHosts,
  isFencedError,
  mintPlacement,
} from "@/lib/execution-host";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";

// Re-export the pure classifier from its canonical home so existing importers
// (`@/lib/runs/recover`) keep working — the run-detail projection imports it
// directly from `recover-classify` to avoid pulling this server-only graph.
export { classifyRecover };
export type { NodeKind, RecoverPlan } from "@/lib/runs/recover-classify";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { runs, workspaces } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "run-recover",
  level: process.env.LOG_LEVEL ?? "info",
});

export function recoveredRunLaunchInput(run: {
  runnerSnapshot: Parameters<typeof runnerExecutorInput>[0] | null;
}): Pick<CreateSessionInput, "adapterLaunch" | "executor" | "runner"> | null {
  if (run.runnerSnapshot) {
    return {
      executor: runnerExecutorInput(run.runnerSnapshot),
      runner: runnerSupervisorInput({ snapshot: run.runnerSnapshot }),
      adapterLaunch: mergeRunnerAdapterLaunch(run.runnerSnapshot),
    };
  }

  return null;
}

// --- T3.2: resumeCrashedRun + driveResume ---------------------------------

export type RecoverResult =
  // ADR-175: `runStatus` is the run's COMMITTED status, not a constant derived
  // from the outcome. A coordinator handed back to its child-wait gate really
  // is `WaitingOnChildren`, and saying `Running` would publish a status the run
  // does not have. Absent ⇒ the ordinary `Running`.
  | { state: "resumed"; runStatus?: string }
  | { state: "redispatched" }
  | { state: "queued" }
  | { state: "discard-only" }
  | { state: "workspace-removed" }
  // ADR-181 C26: a live workbench claim (a git panel operation under its
  // lease, or a parked PR finalize) owns the worktree — retry once it settles.
  | { state: "workspace-busy" }
  | { state: "conflict" }
  | { state: "launch-conflict" }
  | { state: "assignment-conflict" }
  | { state: "unresumable" }
  | { state: "transient" };

// Crash-recover signal threaded into runFlow so the runner resumes FROM the
// crashed node (re-runs it once) instead of no-op'ing or restarting from entry.
// ADR-175: both recover arms now take this door, so the handle and the minted
// assignment travel with it — without `db`/`executionHosts` the runner binds a
// fresh local host over `getDb()` instead of the caller's.
export type RunFlowResumeOpts = {
  crashResume?: { targetStepId: string; freshSession?: true };
  orchestratorResume?: { targetStepId: string };
  db?: Db;
  executionHosts?: ExecutionHosts;
};

export interface ResumeCrashedRunOptions {
  recoveryAuthority?: TaskLaunchRecoveryAuthority;
  companyRecoveryPrincipal?: InteractiveTaskLaunchPrincipal;
  db?: Db;
  executionHosts?: ExecutionHosts;
  runFlow?: (id: string, runOpts?: RunFlowResumeOpts) => Promise<void> | void;
  now?: () => Date;
}

export interface DriveResumeOptions extends ResumeCrashedRunOptions {
  // ADR-166: the `recover` generation the claim minted. Absent when the
  // scheduler re-enters a queued recover standalone — the pointer that claim
  // left on the run is read at entry instead.
  assignmentId?: string | null;
}

async function releaseSettledRestartClaim(
  db: Db,
  runId: string,
  commandId: string,
): Promise<void> {
  await db
    .transaction(async (tx: Db) => {
      const [cmd] = await tx
        .select({ state: executionCommands.state })
        .from(executionCommands)
        .where(eq(executionCommands.id, commandId))
        .for("share");
      if (cmd?.state !== "failed" && cmd?.state !== "succeeded") return;
      await tx
        .update(workspaces)
        .set({ gitRecoveryClaim: null })
        .where(
          and(
            eq(workspaces.runId, runId),
            sql`${workspaces.gitRecoveryClaim}->>'commandId' = ${commandId}`,
            sql`${workspaces.gitRecoveryClaim}->'recovery'->>'action' = 'restart'`,
          ),
        );
    })
    .catch((cleanupErr: unknown) => {
      log.warn(
        {
          runId,
          commandId,
          code: isMaisterError(cleanupErr) ? cleanupErr.code : "UNKNOWN",
        },
        "failed to release settled restart gitRecoveryClaim",
      );
    });
}

// §3.2 durable-marker-first + cap re-admission. Phase 1 is a SINGLE
// transaction: take the scheduler advisory lock, FOR-UPDATE the run, status-
// guard on Crashed, resolve the recovery plan, and either flip Crashed→Pending
// (cap full → queued) or Crashed→Running (slot free) via a status-guarded CAS.
// The durable marker commits BEFORE any supervisor side-effect — driveResume
// (Phase 2) runs only after commit on the slot-free path.
export async function resumeCrashedRun(
  runId: string,
  opts: ResumeCrashedRunOptions = {},
): Promise<RecoverResult> {
  return admitFlowRecovery(runId, opts);
}

export async function restartFailedFlowNode(
  runId: string,
  attemptId: string,
  opts: ResumeCrashedRunOptions,
): Promise<RecoverResult> {
  return admitFlowRecovery(runId, opts, { kind: "restart", attemptId });
}

export async function restartFailedFlowNodeFromCheckpoint(
  runId: string,
  attemptId: string,
  previewToken: string,
  opts: ResumeCrashedRunOptions,
): Promise<RecoverResult> {
  const target = await loadFailedNodeRestartTarget(opts.db ?? getDb(), runId, {
    allowRestartAttemptId: attemptId,
  });
  if (target?.addressed) {
    if (
      target.id !== attemptId ||
      opts.recoveryAuthority?.actor.type !== "user" ||
      !opts.recoveryAuthority.actor.id
    )
      return { state: "conflict" };
    return admitFlowRecovery(runId, opts, {
      kind: "restart",
      attemptId,
      ownedPreview: { actorId: opts.recoveryAuthority.actor.id, previewToken },
    });
  }
  const { checkpointSha, preview } = await loadNodeRestartCheckpointPreview(
    opts.db ?? getDb(),
    runId,
    attemptId,
  );

  if (preview.token !== previewToken)
    throw new MaisterError(
      "CHECKPOINT",
      "The checkpoint preview is stale. Review the current changes before restarting.",
      {
        details: { reason: "restart_checkpoint_workspace_changed" },
      },
    );

  return admitFlowRecovery(runId, opts, {
    kind: "restart",
    attemptId,
    checkpoint: { checkpointSha, previewToken },
  });
}

export async function resumeFlowAfterHostRestart(
  runId: string,
  assignmentId: string,
  opts: ResumeCrashedRunOptions,
): Promise<RecoverResult> {
  return admitFlowRecovery(
    runId,
    {
      ...opts,
      recoveryAuthority: hostRestartTaskLaunchRecoveryAuthority(
        runId,
        assignmentId,
      ),
    },
    { kind: "host-restart", assignmentId },
  );
}

async function admitFlowRecovery(
  runId: string,
  opts: ResumeCrashedRunOptions,
  source?:
    | {
        kind: "restart";
        attemptId: string;
        checkpoint?: { checkpointSha: string; previewToken: string };
        ownedPreview?: { actorId: string; previewToken: string };
      }
    | { kind: "host-restart"; assignmentId: string },
): Promise<RecoverResult> {
  const db = opts.db ?? getDb();
  const now = opts.now ?? (() => new Date());
  const cap = maxConcurrentRunsCap();
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const restart = source?.kind === "restart" ? source : undefined;
  const fromStatus = restart ? "Failed" : "Crashed";
  const [kindProbe] = await db
    .select({ runKind: runs.runKind })
    .from(runs)
    .where(eq(runs.id, runId));

  if (kindProbe && kindProbe.runKind !== "flow") {
    log.warn(
      { runId, runKind: kindProbe.runKind },
      "Flow graph crash recovery refused non-Flow run",
    );

    return { state: "unresumable" };
  }
  const [companyFlow] = opts.companyRecoveryPrincipal
    ? await db
        .select({
          id: runs.id,
          executionAssignmentId: runs.executionAssignmentId,
          dispatched: sql<boolean>`EXISTS (
            SELECT 1 FROM execution_commands command WHERE command.run_id=${runs.id}
              AND command.execution_assignment_id=${runs.executionAssignmentId}
              AND command.kind IN ('session.create','session.prompt')
          )`,
        })
        .from(runs)
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "Crashed"),
            eq(runs.runKind, "flow"),
          ),
        )
    : [];

  // ADR-166 D3: a recover is a new driver generation — its epoch is minted
  // inside the Crashed → Running|Pending claim below. Resolve the host first
  // so an unavailable host refuses the recover as transient with no claim.
  let placementHost;

  try {
    placementHost = await resolveRunPlacementHost(db, runId, { transport: hosts.transport });
    if (source) {
      if (
        (await hosts.inventoryForRun(runId)).some(
          (record) => record.status === "live",
        )
      )
        return { state: "transient" };
    }
    if (companyFlow?.dispatched)
      await assertAgentExecutionQuiescent(db, companyFlow, undefined, hosts);
  } catch (err) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "resumeCrashedRun: retained execution host unavailable",
    );

    return { state: "transient" };
  }

  // Read the host preview outside the scheduler lock. Reserve its effect only
  // after the same admission checks used when consuming the terminal proof.
  const reserveRestore = restart?.ownedPreview
    ? await prepareRestartRecovery(db, {
        runId,
        attemptId: restart.attemptId,
        ...restart.ownedPreview,
      })
    : null;

  // Phase-1 commit outcome: either a terminal RecoverResult (no side-effect
  // needed) or the `drive` marker meaning the slot-free Crashed→Running flip
  // committed and Phase 2 must run.
  type Phase1 =
    RecoverResult | { state: "drive"; assignment: ExecutionAssignment };

  type Restore = { state: "restore"; command: ExecutionCommand };
  const admit = (restoredId?: string): Promise<Phase1 | Restore> =>
    db
      .transaction(async (tx: Db): Promise<Phase1 | Restore> => {
        await takeSchedulerLock(tx);
        const reservation = await prepareTaskLaunchRecovery(
          tx,
          runId,
          opts.recoveryAuthority,
          fromStatus,
        );

    if (reservation?.kind === "conflict") {
      log.warn(
        { runId, reason: "launch_recovery_conflict" },
        "[FIX:LA08] a newer launch owns the task reservation",
      );

      return { state: "launch-conflict" };
    }
    if (reservation?.kind === "unresumable") return { state: "unresumable" };

    const rows = await tx
      .select({
        id: runs.id,
        companyId: runs.companyId,
        runKind: runs.runKind,
        executionAssignmentId: runs.executionAssignmentId,
        status: runs.status,
        endedAt: runs.endedAt,
        currentStepId: runs.currentStepId,
        resumeTargetStepId: runs.resumeTargetStepId,
        flowId: runs.flowId,
        flowRevisionId: runs.flowRevisionId,
      })
      .from(runs)
      .where(eq(runs.id, runId))
      .for("update");

    const run = rows[0];

    // Not found OR not Crashed → conflict (no side-effect). Covers the
    // concurrent-2nd-recover loser (CAS lost) and the not-Crashed guard.
    if (!run || run.status !== fromStatus) {
      log.warn(
        { runId, status: run?.status ?? "missing" },
        "Flow recovery source status changed",
      );

      return { state: "conflict" };
    }
    if (run.runKind !== "flow") {
      log.warn(
        { runId, runKind: run.runKind },
        "Flow graph recovery refused non-Flow run under lock",
      );

      return { state: "unresumable" };
    }
    const restartTarget = restart
      ? await loadFailedNodeRestartTarget(tx, runId, {
          allowGitRecoveryCommandId: restoredId,
          allowRestartAttemptId: reserveRestore ? restart.attemptId : undefined,
        })
      : null;

        if (restart && restartTarget?.id !== restart.attemptId)
          return { state: "conflict" };
        if (reserveRestore && !restartTarget?.addressed)
          return { state: "conflict" };
        if (restart?.checkpoint && !restartTarget?.checkpointRef)
          return { state: "conflict" };
        if (source?.kind === "host-restart") {
          const witness = await findHostRestartRecovery(tx, {
            runId,
            assignmentId: source.assignmentId,
          });

      if (witness?.hostId !== placementHost.id) return { state: "conflict" };
    }

    const [appointment]: readonly { disposition: unknown }[] = (
      await tx.execute(
        sql`SELECT inspect_specialist_root_recovery(${runId}) AS disposition`,
      )
    ).rows;

    if (appointment?.disposition === "busy") {
      log.info(
        { runId },
        "Assignment admission holds the recovery appointment",
      );

      return { state: "transient" };
    }
    if (appointment?.disposition === "conflict") {
      log.info({ runId }, "Retained Run cannot recover the current assignment");

      return { state: "assignment-conflict" };
    }
    if (appointment?.disposition !== "allowed")
      throw new MaisterError(
        "CRASH",
        "Invalid assignment recovery disposition",
      );

    if (run.companyId != null) {
      const principal = opts.companyRecoveryPrincipal;

      if (!principal || run.runKind !== "flow")
        throw new MaisterError(
          "UNAUTHORIZED",
          "Current company Flow recovery authority is required",
        );
      assertInteractiveTaskLaunchPrincipal(principal);
      await authorizeCompanyRunUserActionInTransaction(
        tx,
        principal.userId,
        runId,
        "assignments:recover",
      );
      if (run.executionAssignmentId !== companyFlow?.executionAssignmentId)
        return { state: "transient" };
      const [eligible] = (
        await tx.execute(sql`
          SELECT execution.company_cancellation_intent IS NULL
            AND ${assignmentBudgetAllowsDispatchSql(sql`execution.id`)}
            AND NOT EXISTS (
              SELECT 1 FROM specialist_run_links link
              JOIN stand_operations operation ON operation.assignment_id=link.assignment_id
              WHERE link.run_id=execution.id AND operation.action='restart'
                AND operation.effect_state<>'not_dispatched'
            ) AS allowed
          FROM runs execution WHERE execution.id=${runId}
        `)
      ).rows;

      if (eligible?.allowed !== true) return { state: "assignment-conflict" };
    }

    const workspaceRows = await tx
      .select({
        removedAt: workspaces.removedAt,
        lifecycleOperationState: workspaces.lifecycleOperationState,
        lifecycleOperationName: workspaces.lifecycleOperationName,
        lifecycleOperationLeaseExpiresAt:
          workspaces.lifecycleOperationLeaseExpiresAt,
        promotionState: workspaces.promotionState,
        promotionClaimedAt: workspaces.promotionClaimedAt,
        gitRecoveryClaim: workspaces.gitRecoveryClaim,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, runId))
      .limit(1);
    const workspace = workspaceRows[0];

    if (workspace?.removedAt != null || (source && !workspace)) {
      log.info({ runId }, "resumeCrashedRun: workspace was removed");

      return { state: "workspace-removed" };
    }

    // ADR-181 C26, the recover direction: one writer per worktree. The claims
    // decide on the run's status under this run row's lock, so a claim that
    // committed before the lock was taken is visible here, and one still in
    // flight waits for this transaction and then sees the flipped status.
    const ownRestartClaim =
      (Boolean(restoredId) &&
        workspace?.gitRecoveryClaim?.commandId === restoredId) ||
      (Boolean(reserveRestore) &&
        restart !== undefined &&
        workspace?.gitRecoveryClaim?.recovery.action === "restart" &&
        workspace?.gitRecoveryClaim?.attemptId === restart.attemptId);
    if (
      workspace &&
      workbenchClaimHoldsTree(
        ownRestartClaim ? { ...workspace, gitRecoveryClaim: null } : workspace,
      )
    ) {
      log.info(
        {
          runId,
          lifecycleOperationName: workspace.lifecycleOperationName,
          promotionState: workspace.promotionState,
        },
        "resumeCrashedRun: a workbench claim holds the worktree — refused",
      );

      return { state: "workspace-busy" };
    }

    // The recover target is the node id retained at crash time
    // (resume_target_step_id; current_step_id is nulled on a clean crash),
    // falling back to current_step_id for live/hand-seeded rows.
    const resumeTarget =
      restartTarget?.nodeId ?? run.resumeTargetStepId ?? run.currentStepId;
    const { nodeKind, retrySafe, sessionName } = await resolveNodeRecoverInfo(
      tx,
      {
        flowRevisionId: run.flowRevisionId,
        flowId: run.flowId,
        stepId: resumeTarget,
      },
    );
    if (restartTarget) {
      if (nodeKind !== restartTarget.nodeType) return { state: "conflict" };
      if(restartTarget.addressed){
        if(reserveRestore && !restoredId)return {state:"restore",command:await reserveRestore(tx)};
        if(!await consumeRestartSettlement(tx,runId,restoredId))return {state:"conflict"};
      }
    } else {
      // A finished gate's incarnation must not supply the node's ACP handle.
      const acpSessionId = await resolveNodeResumeSessionId(tx, {
        runId,
        nodeId: resumeTarget,
        sessionName,
      });
      const consensusEvidence =
        nodeKind === "consensus"
          ? await loadConsensusRecoveryEvidence(tx, {
              runId,
              nodeId: resumeTarget,
            })
          : null;
      const gateCrashWitness = await loadGateCrashRecoveryWitness(tx, {
        runId,
        nodeId: resumeTarget,
      });
      const plan = classifyRecover(
        { acpSessionId },
        nodeKind,
        retrySafe,
        consensusEvidence,
        gateCrashWitness !== null,
      );

      if (plan === "discard-only") {
        log.info(
          { runId, nodeKind, retrySafe },
          "Flow has no resumable crash target",
        );

        return { state: "discard-only" };
      }
    }

    const liveRows: Array<{ count: number }> = await tx
      .select({ count: count() })
      .from(runs)
      .where(
        and(
          inArray(runs.status, ["Running", "NeedsInput", "HumanWorking"]),
          // M34: recover gates against the flow/scratch pool only — agent
          // runs hold their own budget and must not block a flow recover.
          inArray(runs.runKind, ["flow", "scratch"]),
          // Studio AI assistant runs hold the separate assistant budget — keep
          // them out of the flow recover cap (sibling of the two scheduler
          // counters that already exclude local_package_id).
          isNull(runs.localPackageId),
        ),
      );
    const liveCount = Number(liveRows[0]?.count ?? 0);
    const at = now();

    if (restartTarget) {
      await tx
        .update(nodeAttempts)
        .set({ status: "Failed", endedAt: run.endedAt ?? at })
        .where(
          and(
            eq(nodeAttempts.id, restartTarget.id),
            eq(nodeAttempts.status, "Running"),
            isNull(nodeAttempts.endedAt),
          ),
        );
    }
    const restartAssignment = restartTarget
      ? await mintPlacement(tx, {
          runId,
          reason: "node_restart",
          host: placementHost,
        })
      : null;

    if (restartAssignment && restart?.checkpoint)
      await tx.insert(flowNodeRestartCheckpoints).values({
        assignmentId: restartAssignment.id,
        attemptId: restart.attemptId,
        ...restart.checkpoint,
      });

    const status = liveCount >= cap ? "Pending" : "Running";

    if (reservation?.kind === "prepared") await reservation.apply();
    const updated = await tx
      .update(runs)
      .set({
        status,
        resumeStartedAt: at,
        currentStepId: resumeTarget,
        ...(source ? { endedAt: null } : {}),
        ...(restart ? { resumeTargetStepId: null } : {}),
        ...CRASH_RECOVER_BUDGET_RESET,
      })
      .where(and(eq(runs.id, runId), eq(runs.status, fromStatus)))
      .returning({ id: runs.id });

    if (updated.length === 0)
      throw new MaisterError(
        "CONFLICT",
        "Recovery status changed before commit",
        { details: { reason: "recover_cas_lost" } },
      );

    const assignment =
      restartAssignment ??
      (await mintPlacement(tx, {
        runId,
        reason: "recover",
        host: placementHost,
      }));

    log.info(
      { runId, status, fromStatus, targetStepId: resumeTarget, liveCount, cap },
      "Flow recovery admitted",
    );

    return status === "Pending"
      ? { state: "queued" }
      : { state: "drive", assignment };
  }).catch((error: unknown): RecoverResult => {
    if (
      source &&
      pgErrorOf(error)?.constraint === "task_launch_shared_reservation"
    )
      return { state: "launch-conflict" };
    if (
      isMaisterError(error) &&
      error.code === "CONFLICT" &&
      error.details?.reason === "recover_cas_lost"
    )
      return { state: "conflict" };
    throw error;
  });

  let phase1 = await admit();
  if (phase1.state === "restore") {
    const { command } = phase1;
    let settled = false;
    try {
      await settleAddressedGitOperation(
        db,
        command,
        AbortSignal.timeout(20_000),
      );
      settled = true;
    } catch (error) {
      if (error instanceof FlowWorkloadContinuationPending)
        return { state: "transient" };
      await releaseSettledRestartClaim(db, runId, command.id);
      throw error;
    }
    try {
      phase1 = await admit(command.id);
    } catch (error) {
      if (settled) await releaseSettledRestartClaim(db, runId, command.id);
      throw error;
    }
    if (phase1.state === "restore")
      throw new MaisterError("CRASH", "Repeated workspace recovery admission");
    if (phase1.state !== "drive" && phase1.state !== "queued") {
      await releaseSettledRestartClaim(db, runId, command.id);
    }
  }

  // Terminal Phase-1 outcomes (no side-effect required).
  if (phase1.state !== "drive") {
    return phase1;
  }

  if (restart) {
    runEventWakeBus.wake(runId);

    return { state: "resumed" };
  }

  // Slot-free path: drive the Phase-2 side-effect against the already-Running run.
  return await driveResume(runId, {
    ...opts,
    assignmentId: phase1.assignment.id,
  });
}

// Phase 2 side-effect: the run is already Running (durable marker committed).
// ADR-175: BOTH arms re-enter the flow graph. The agent arm used to create a
// session and hand it to the NeedsInput permission driver, which has no durable
// continuation to resume for a crashed run — so it prompted directly and
// `admitNodePrompt` refused it (`node_admission_generation`), because the
// crashed attempt is still bound to the retired assignment epoch. The driver
// swallowed that refusal as a yield and left the run `Running` with an idle
// session nobody drove.
//
// Safe to call standalone on an already-Running run — it is also the
// scheduler's resume callback for a queued recover.
export async function driveResume(
  runId: string,
  opts: DriveResumeOptions = {},
): Promise<{
  state: "resumed" | "redispatched" | "unresumable" | "transient";
  runStatus?: string;
}> {
  const db = opts.db ?? getDb();
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const runFlowFn =
    opts.runFlow ??
    (async (id: string, runOpts?: RunFlowResumeOpts) => {
      const mod = await import("@/lib/flows/runner");

      await mod.runFlow(id, runOpts);
    });

  const rows = await db
    .select({
      id: runs.id,
      status: runs.status,
      runKind: runs.runKind,
      currentStepId: runs.currentStepId,
      resumeTargetStepId: runs.resumeTargetStepId,
      resumeStartedAt: runs.resumeStartedAt,
      projectId: runs.projectId,
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
      executionAssignmentId: runs.executionAssignmentId,
      placementReason: executionAssignments.placementReason,
    })
    .from(runs)
    .leftJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .where(eq(runs.id, runId));
  const run = rows[0];

  if (!run) {
    log.error({ runId }, "driveResume: run row vanished after flip");

    return { state: "unresumable" };
  }

  // ADR-175 / skill-context: a SHARED dispatch branches on `run_kind` BEFORE it
  // routes. Scratch and standalone-agent runs have their own recovery owners
  // (`scratch-runs/recovery.ts`, the agent session observer) and must never
  // enter the flow-only crash-resume arm below.
  if (run.runKind !== "flow") {
    log.warn(
      { runId, runKind: run.runKind },
      "driveResume: refusing a non-flow run — its own recovery owner drives it",
    );

    return { state: "unresumable" };
  }

  // An answered idle claim already authorized the parked graph visit. A crash
  // recovery carries its separate resumeStartedAt intent and classification below.
  if (run.status === "NeedsInput" && run.resumeStartedAt === null) {
    try {
      await runFlowFn(runId, { db, executionHosts: hosts });
      log.info(
        { runId, assignmentId: run.executionAssignmentId },
        "answered idle Flow continued through its existing graph owner",
      );

      return { state: "resumed" };
    } catch (error) {
      return handleRecoverDispatchError(db, runId, error);
    }
  }

  // Phase-1 set current_step_id to the recover target; fall back to the retained
  // marker if driveResume is entered standalone.
  const resumeTarget = run.currentStepId ?? run.resumeTargetStepId;

  if (
    run.placementReason === "node_restart" &&
    run.resumeStartedAt &&
    resumeTarget
  ) {
    try {
      await runFlowFn(runId, {
        db,
        executionHosts: hosts,
        crashResume: { targetStepId: resumeTarget, freshSession: true },
      });

      const [pending] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "Running"),
            eq(runs.executionAssignmentId, run.executionAssignmentId),
            eq(runs.resumeStartedAt, run.resumeStartedAt),
          ),
        );

      return { state: pending ? "transient" : "resumed" };
    } catch (error) {
      return handleRecoverDispatchError(db, runId, error);
    }
  }
  const { nodeKind, retrySafe, sessionName } = await resolveNodeRecoverInfo(
    db,
    {
      flowRevisionId: run.flowRevisionId,
      flowId: run.flowId,
      stepId: resumeTarget,
    },
  );
  const acpSessionId = await resolveNodeResumeSessionId(db, {
    runId,
    nodeId: resumeTarget,
    sessionName,
  });
  const consensusEvidence =
    nodeKind === "consensus"
      ? await loadConsensusRecoveryEvidence(db, {
          runId,
          nodeId: resumeTarget,
        })
      : null;
  const gateCrashWitness = await loadGateCrashRecoveryWitness(db, {
    runId,
    nodeId: resumeTarget,
    assignmentId: run.executionAssignmentId,
  });
  const plan = classifyRecover(
    { acpSessionId },
    nodeKind,
    retrySafe,
    consensusEvidence,
    gateCrashWitness !== null,
  );

  log.info(
    {
      runId,
      nodeKind,
      plan,
      retrySafe,
      acpSessionIdPresent: Boolean(acpSessionId),
    },
    "driveResume: classified",
  );

  // The `recover` generation the claim minted, or — entered standalone by the
  // scheduler after a queued recover promoted — the pointer that claim left on
  // the run. NULL = a never-placed legacy run (placed lazily as `recover`).
  const assignmentId = opts.assignmentId ?? run.executionAssignmentId ?? null;

  if (plan === "resume-gate") {
    if (!resumeTarget || !assignmentId) return { state: "unresumable" };
    try {
      await db.transaction((tx: Db) =>
        authorizeGateCrashRecovery(tx, {
          runId,
          nodeId: resumeTarget,
          assignmentId,
        }),
      );
      await runFlowFn(runId, { db, executionHosts: hosts });
      await clearCrashRecoverMarker(db, runId).catch((error: unknown) => {
        log.warn(
          { runId, code: isMaisterError(error) ? error.code : "UNKNOWN" },
          "driveResume: could not release the recover intent marker",
        );
      });

      return { state: "resumed" };
    } catch (err) {
      return handleRecoverDispatchError(db, runId, err);
    }
  }

  if (plan === "redispatch") {
    // Explicit crash-recover signal: the runner resumes FROM this node (re-runs
    // it once) instead of no-op'ing on the already-owned graph guard.
    await runFlowFn(runId, {
      ...(resumeTarget ? { crashResume: { targetStepId: resumeTarget } } : {}),
      db,
      executionHosts: hosts,
    });
    log.info(
      { runId, targetStepId: resumeTarget },
      "driveResume: session-less retry_safe node -> redispatched (resume from node)",
    );

    return { state: "redispatched" };
  }

  // `classifyRecover` has THREE outcomes and this dispatch is entered
  // standalone — by the scheduler's queued promotion and by the reconcile
  // sweep's crash-recover arm, neither of which re-runs Phase 1's refusal. A
  // target with no resumable handle must therefore refuse HERE too, or the
  // sweep silently dispatches a fresh session for a node `POST /recover`
  // answers `409 discard-only` on.
  if (plan === "discard-only") {
    log.warn(
      { runId, nodeKind, retrySafe, targetStepId: resumeTarget },
      "driveResume: no resumable target — discard-only",
    );
    await crashRunningRun(runId, "agent-session-gone", { db });

    return { state: "unresumable" };
  }

  // resume-agent: re-enter the graph at the recover target.
  const launch = recoveredRunLaunchInput({
    runnerSnapshot:
      (await loadActiveRunSession(db, runId))?.runnerSnapshot ?? null,
  });

  if (!launch) {
    log.error({ runId }, "driveResume: no runner snapshot or legacy executor");
    await crashRunningRun(runId, "agent-session-gone", { db });

    return { state: "unresumable" };
  }

  if (!resumeTarget || !assignmentId) {
    log.error(
      { runId, resumeTarget, assignmentId },
      "driveResume: agent recover without a target node or placement",
    );
    await crashRunningRun(runId, "agent-session-gone", { db });

    return { state: "unresumable" };
  }

  try {
    if (nodeKind === "orchestrator") {
      const arm = await driveOrchestratorRecover(runId, {
        db,
        hosts,
        runFlowFn,
        targetStepId: resumeTarget,
      });

      if (arm) return arm;
    }

    // ADR-175 Scope 2. Evidence BEFORE dispatch: a turn the host already
    // finished is applied, never bought twice. Host I/O, so it runs outside
    // every transaction.
    const evidence = await applyCrashedTurnEvidence(db, {
      runId,
      nodeId: resumeTarget,
      assignmentId,
    });

    if (evidence === "quarantined") {
      // A disagreeing turn is an impasse for an operator, NEVER a re-prompt.
      await crashRunningRun(runId, "agent-session-gone", { db });

      return { state: "unresumable" };
    }
    if (evidence === "applied") {
      // The applied attempt carries its own completion and is re-bound to this
      // epoch, so the ordinary durable continuation finishes the visit. No
      // crash-resume signal: that would append a fresh attempt and re-prompt.
      await runFlowFn(runId, { db, executionHosts: hosts });
      // This arm re-enters WITHOUT `crashResume`, so `runGraph`'s CAS-clear
      // never fires and the intent marker would outlive the recover that
      // consumed it. Best-effort like the sibling `releaseSlotOnIdle` below:
      // the graph continuation has ALREADY run, so letting this throw into the
      // catch would crash a run that just succeeded. A missed clear costs one
      // redundant sweep re-entry; a wrong crash costs the turn.
      await clearCrashRecoverMarker(db, runId).catch((error: unknown) => {
        log.warn(
          { runId, code: isMaisterError(error) ? error.code : "UNKNOWN" },
          "driveResume: could not release the recover intent marker",
        );
      });
      log.info(
        { runId, targetStepId: resumeTarget, assignmentId },
        "driveResume: agent arm -> evidence applied, graph continued without a new prompt",
      );

      return { state: "resumed" };
    }

    // ADR-177: `"turn-lost"` falls through to exactly this path, and that is
    // deliberate rather than an omission. The host lost the turn, so there is
    // nothing to apply and nothing to quarantine — the run needs one fresh
    // prompt, which is what `"absent"` already means here. The declined
    // command was discharged `superseded` inside the evidence call, so it does
    // not strand once this attempt closes.
    //
    // ADR-175 Scope 1. Close the attempt the crash left open, so the graph
    // appends a FRESH one under this epoch and admission passes by
    // construction. Its own transaction, after the evidence decision and before
    // the dispatch — both crash windows that creates are re-entered
    // idempotently through the same `crashResume` claim.
    const closedAttemptIds = await closeCrashedNodeAttempts(db, {
      runId,
      nodeId: resumeTarget,
    });

    if (closedAttemptIds.length === 0)
      log.warn(
        { runId, targetStepId: resumeTarget },
        "driveResume: no open attempt to close — legitimate after terminal evidence applied",
      );
    else
      log.info(
        { runId, targetStepId: resumeTarget, assignmentId, closedAttemptIds },
        "driveResume: crash-recover intent committed",
      );

    log.info(
      {
        runId,
        targetStepId: resumeTarget,
        nodeKind,
        resumeSessionIdPresent: Boolean(acpSessionId),
      },
      "driveResume: agent arm -> graph re-entry",
    );
    await runFlowFn(runId, {
      crashResume: { targetStepId: resumeTarget },
      db,
      executionHosts: hosts,
    });

    return { state: "resumed" };
  } catch (err) {
    return handleRecoverDispatchError(db, runId, err);
  }
}

async function handleRecoverDispatchError(
  db: Db,
  runId: string,
  err: unknown,
): Promise<{ state: "transient" | "unresumable" }> {
  // ADR-166 yield rule: a newer generation owns the run — write nothing.
  if (isFencedError(err)) {
    log.warn({ runId }, "driveResume: driver-yielded — assignment fenced");

    return { state: "transient" };
  }
  // Transient supervisor failure leaves the committed intent for retry.
  if (
    isProjectionTransactionUnavailable(err) ||
    (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")
  ) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "driveResume: transient supervisor failure — leaving Running",
    );

    return { state: "transient" };
  }

  // An unrecoverable dispatch closes the run; the retained resume-handle
  // refusal is handled by the graph's session fallback before reaching here.
  const msg = err instanceof Error ? err.message : String(err);

  log.warn(
    { runId, err: msg },
    "driveResume: unresumable crash recover — crashing",
  );
  await crashRunningRun(runId, "agent-session-gone", { db });

  return { state: "unresumable" };
}

// ADR-175 Scope 7 / T2.7. A run can crash FROM `WaitingOnChildren`, and the
// classifier routes `orchestrator` to the agent plan regardless. Recovering a
// waiting coordinator by PROMPTING it re-delegates children that may still be
// running, so the child state decides the arm. Returns null when the ordinary
// crash-resume path applies (no children were ever created).
async function driveOrchestratorRecover(
  runId: string,
  ctx: {
    db: Db;
    hosts: ExecutionHosts;
    runFlowFn: (
      id: string,
      runOpts?: RunFlowResumeOpts,
    ) => Promise<void> | void;
    targetStepId: string;
  },
): Promise<{ state: "resumed"; runStatus?: string } | null> {
  const { db, hosts, runFlowFn, targetStepId } = ctx;
  const { total: childrenTotal, pending: childrenUnsettled } =
    await childObligationCounts(db, runId);

  if (childrenTotal === 0) return null;

  if (childrenUnsettled > 0) {
    // Park back onto the EXISTING wait gate and let the child-terminal wake
    // path drive it, exactly as a never-crashed coordinator is driven.
    // `markWaitingOnChildren` is deliberately NOT used: it is dead in
    // production and writes `checkpoint_at`/`keepalive_until`, which the live
    // park does not. `resume_requested_at` MUST be cleared — `crashWaitingOnChildren`
    // leaves it, so a capacity-deferred coordinator would carry a stale stamp
    // back and the continuation worker would immediately try to re-wake it.
    await db.transaction(async (tx: Db) => {
      await tx
        .update(runs)
        .set({
          status: "WaitingOnChildren",
          currentStepId: targetStepId,
          resumeStartedAt: null,
          resumeRequestedAt: null,
        })
        .where(and(eq(runs.id, runId), eq(runs.status, "Running")));
    });
    // `WaitingOnChildren` is excluded from `countLiveRuns`, so parking back
    // frees the slot on its own — nothing leaks. What is lost without this call
    // is the PROMOTION opportunity: a queued `Pending` run would wait for an
    // unrelated trigger. Non-transactional and best-effort, like the live park.
    await releaseSlotOnIdle({ runId, db }).catch((error: unknown) => {
      log.warn(
        {
          runId,
          code: isMaisterError(error) ? error.code : "UNKNOWN",
        },
        "driveResume: coordinator park — slot promotion failed",
      );
    });
    log.info(
      { runId, childrenTotal, childrenUnsettled, arm: "wait" },
      "driveResume: orchestrator arm",
    );

    return { state: "resumed", runStatus: "WaitingOnChildren" };
  }

  // All children settled: re-enter through the EXISTING orchestrator-resume
  // mode, which reuses the parked `NeedsInput` attempt and threads the
  // coordinator's own handle. Never `crashResume` — `isOrchestratorResume`
  // requires `!isCrashResume`, so passing both silently takes the crash path,
  // appends a fresh attempt and re-delegates.
  log.info(
    { runId, childrenTotal, childrenUnsettled: 0, arm: "resume" },
    "driveResume: orchestrator arm",
  );
  await runFlowFn(runId, {
    orchestratorResume: { targetStepId },
    db,
    executionHosts: hosts,
  });
  // `isOrchestratorResume` requires `!isCrashResume`, so the graph's CAS-clear
  // is unreachable on this arm by construction — release the claim here.
  // Best-effort for the same reason as the evidence arm: the re-entry already
  // happened, so this must not be able to turn a success into a crash.
  await clearCrashRecoverMarker(db, runId).catch((error: unknown) => {
    log.warn(
      { runId, code: isMaisterError(error) ? error.code : "UNKNOWN" },
      "driveResume: could not release the recover intent marker",
    );
  });

  return { state: "resumed" };
}
