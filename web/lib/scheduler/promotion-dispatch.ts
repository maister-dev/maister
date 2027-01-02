import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db as HostDb } from "@/lib/execution-host/db";
import type { ClaimedScratchIdleResume } from "@/lib/scratch-runs/idle-resume";
import type { SchedulerPool } from "@/lib/scheduler/capacity";

import pino from "pino";

import { startConversationTurn } from "@/lib/agent-conversations/dispatch";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { promoteNextLibrarianTurn } from "@/lib/librarian/pool";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
import {
  clearC2Claim,
  giveUpC2Task,
  isTerminalLaunchRefusal,
} from "@/lib/scheduler/c2-eligibility";
import { dispatchOwnedScratchCreate } from "@/lib/scratch-runs/owned-create-dispatch";

import { taskLaunchPromotionOutcome } from "./promotion-candidates";
import { claimNextPromotionInTx } from "./promotion-claim";

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

// A dispatch callback MAY hand back its promise: `promoteNextPending` attaches
// the only catch (see `dispatch` below), so an override must RETURN what it
// starts rather than discard it with `void`.
export type DispatchFn = (runId: string) => void | Promise<void>;

export type PromoteNextPendingOptions = {
  db?:
    | HostDb
    | NodePgDatabase<Record<string, never>>
    | Pick<HostDb, "select" | "transaction">;
  runFlow?: DispatchFn;
  resumeRun?: DispatchFn;
  // M34: which budget pool to promote within (default flow).
  pool?: SchedulerPool;
  startAgentRun?: DispatchFn;
  startConversationTurn?: DispatchFn;
  // The respawn half of a scratch idle resume the C3 gate claimed.
  resumeScratchRun?: (
    runId: string,
    claim: ClaimedScratchIdleResume,
  ) => void | Promise<void>;
  // Initial owned session create for a prepared host-owned Scratch Run promoted
  // from Pending -> Running by C1.
  createScratchRun?: (
    runId: string,
    leaseToken: string,
  ) => void | Promise<void>;
  // ADR-121 (T13, C2): the heavy fresh-Backlog-task launcher, dispatched OUTSIDE
  // the scheduler lock (worktree-first).
  launchRun?: (taskId: string) => Promise<{ runId: string; status: string }>;
};

export async function promoteNextPending(
  opts: PromoteNextPendingOptions = {},
): Promise<{ promotedRunId: string | null; taskLaunchProgress?: boolean }> {
  const db = (opts.db ?? getDb()) as HostDb;
  const pool: SchedulerPool = opts.pool ?? "flow";

  if (pool === "librarian") {
    return promoteNextLibrarianTurn({ db });
  }

  if (upgradeMaintenanceEngaged()) {
    log.info(
      { pool, reason: "upgrade_maintenance_fence" },
      "promoteNextPending → no promotion while the upgrade maintenance fence is engaged",
    );

    return { promotedRunId: null };
  }

  const runFlowFn: DispatchFn =
    opts.runFlow ??
    (async (id: string) => {
      const m = await import("@/lib/flows/runner");

      await m.runFlow(id);
    });
  const resumeFn: DispatchFn =
    opts.resumeRun ??
    (async (id: string) => {
      const m = await import("@/lib/runs/recover");

      await m.driveResume(id);
    });
  const startAgentFn: DispatchFn =
    opts.startAgentRun ??
    (async (id: string) => {
      const m = await import("@/lib/agents/launch");

      await m.startAgentSession(id, { db });
    });
  const resumeScratchFn =
    opts.resumeScratchRun ??
    (async (id: string, claim: ClaimedScratchIdleResume) => {
      const { driveScratchIdleResume } =
        await import("@/lib/scratch-runs/idle-resume");

      await driveScratchIdleResume({
        db,
        hosts: createExecutionHosts({ db }),
        runId: id,
        assignmentId: claim.assignmentId,
        observed: claim.observed,
      });
    });
  const createScratchFn =
    opts.createScratchRun ??
    (async (id: string, leaseToken: string) => {
      await dispatchOwnedScratchCreate(id, { db, leaseToken });
    });
  const launchC2Fn = opts.launchRun;

  const { decision, revokedAgentResumes } = await claimNextPromotionInTx(
    db,
    pool,
  );

  if (revokedAgentResumes.length > 0) {
    const { finalizeRevokedIdleAgentRun } =
      await import("@/lib/agents/finalization");

    for (const revoked of revokedAgentResumes) {
      await finalizeRevokedIdleAgentRun(revoked.runId, {
        db,
        reason: revoked.reason,
      }).catch((err: unknown) => {
        log.warn(
          {
            runId: revoked.runId,
            hostId: revoked.hostId,
            reason: revoked.reason,
            errorType: err instanceof Error ? err.name : "unknown",
          },
          "failed to finalize agent run after resume authorization revocation",
        );
      });
    }
  }

  if (!decision) {
    log.debug({ pool }, "promoteNextPending → nothing to promote");

    return { promotedRunId: null };
  }

  // Pending empty-workspace commands are driven by the existing addressed
  // workspace worker. Shared launch workers must never see a private Run ID.
  if (decision.kind === "conversation_preparation") {
    runEventWakeBus.wakeProjection();
    log.debug({ pool }, "Private turn workspace preparation queued");
    return { promotedRunId: null, taskLaunchProgress: true };
  }

  if (decision.kind === "task_intent") {
    const { driveClaimedTaskLaunchIntent } =
      await import("@/lib/tasks/launch-dispatch");

    await driveClaimedTaskLaunchIntent(db, decision.claim);

    return taskLaunchPromotionOutcome(db, decision.claim.intentId);
  }
  if (decision.kind === "task_bound") {
    const { dispatchBoundTaskLaunchIntent } =
      await import("@/lib/tasks/launch-dispatch");

    await dispatchBoundTaskLaunchIntent(db, decision.intentId);

    return taskLaunchPromotionOutcome(db, decision.intentId);
  }

  if (decision.kind === "c2") {
    const { candidate, claimGuard } = decision;
    const targetPool: "flow" | "agent" = candidate.assignedAgentLinkId
      ? "agent"
      : "flow";

    if (!launchC2Fn) {
      let queued: boolean;

      try {
        const { enqueueQualifiedAutomaticTaskLaunch } =
          await import("@/lib/tasks/launch-automatic-enqueue");
        const intent = await enqueueQualifiedAutomaticTaskLaunch(
          db,
          candidate.taskId,
          claimGuard,
        );

        queued = intent?.state === "queued";

        log.info(
          {
            taskId: candidate.taskId,
            pool: targetPool,
            intentId: intent?.intentId ?? null,
            basis: intent?.basis ?? null,
            state: intent?.state ?? null,
          },
          "automatic task acceptance reconciled",
        );
      } catch (error) {
        if (isTerminalLaunchRefusal(error)) {
          await giveUpC2Task(db, candidate, {
            reason:
              targetPool === "agent"
                ? "auto_launch_agent_ineligible"
                : "auto_launch_stale_flow",
            detail: error instanceof Error ? error.message : String(error),
          }, claimGuard);
        } else {
          await clearC2Claim(db, candidate.taskId, claimGuard);
          log.warn(
            {
              taskId: candidate.taskId,
              pool: targetPool,
              code: isMaisterError(error) ? error.code : "UNKNOWN",
              reason: isMaisterError(error)
                ? error.details?.reason
                : "automatic_acceptance_failed",
            },
            "automatic task acceptance deferred",
          );
        }

        return { promotedRunId: null };
      }
      await clearC2Claim(db, candidate.taskId, claimGuard);

      // Pending source verification has its own durable worker and wake.
      // Recursing after a null result or replay can reselect the same arm.
      if (!queued) return { promotedRunId: null };

      return promoteNextPending({ ...opts, db, pool: targetPool });
    }
    const doLaunch = async (): Promise<string | null> => {
      try {
        const res = await launchC2Fn(candidate.taskId);

        await clearC2Claim(db, candidate.taskId, claimGuard);
        log.info(
          {
            taskId: candidate.taskId,
            pool: targetPool,
            runId: res.runId,
            status: res.status,
          },
          "promoteNextPending → C2 launched fresh Backlog run",
        );

        return res.runId;
      } catch (err) {
        if (isTerminalLaunchRefusal(err)) {
          await giveUpC2Task(db, candidate, {
            reason:
              targetPool === "agent"
                ? "auto_launch_agent_ineligible"
                : "auto_launch_stale_flow",
            detail: err instanceof Error ? err.message : String(err),
          }, claimGuard);
        } else {
          await clearC2Claim(db, candidate.taskId, claimGuard);
          log.warn(
            {
              taskId: candidate.taskId,
              pool: targetPool,
              err: err instanceof Error ? err.message : String(err),
            },
            "promoteNextPending → C2 launch refused (transient) — claim cleared, re-eligible next tick",
          );
        }

        return null;
      }
    };

    const runId = await doLaunch();

    return { promotedRunId: runId };
  }

  // Single fire-and-forget dispatch wrapper attaching the unhandled-rejection
  // catch for both sync throws and async rejections in one microtask.
  const dispatch = (fn: DispatchFn, runId: string, message: string) => {
    const onFailure = (err: unknown) => {
      if (decision.kind === "conversation") {
        log.error(
          { pool, code: isMaisterError(err) ? err.code : "UNKNOWN" },
          message,
        );
        return;
      }
      log.error(
        {
          err: err instanceof Error ? err.message : String(err),
          promotedRunId: runId,
        },
        message,
      );
    };

    queueMicrotask(() => {
      try {
        void Promise.resolve(fn(runId)).catch(onFailure);
      } catch (err) {
        onFailure(err);
      }
    });
  };

  if (decision.kind === "conversation") {
    log.info({ pool, cls: "C1" }, "Private turn claimed");
    dispatch(
      opts.startConversationTurn ?? ((id) => startConversationTurn(db, id)),
      decision.id,
      "Private turn dispatch failed",
    );
    return { promotedRunId: null, taskLaunchProgress: true };
  }

  if (decision.kind === "scratch_create") {
    log.info(
      { runId: decision.id },
      "[scheduler] promoting ready scratch run to owned session create",
    );
    const { leaseToken } = decision;

    dispatch(
      (id) => createScratchFn(id, leaseToken),
      decision.id,
      "promoteNextPending createScratchRun dispatch failed",
    );

    return { promotedRunId: decision.id };
  }

  if (decision.isScratchResume) {
    log.info(
      { runId: decision.id },
      "[scheduler] promoting queued scratch resume",
    );
    const { scratchClaim } = decision;

    dispatch(
      (id) => resumeScratchFn(id, scratchClaim),
      decision.id,
      "promoteNextPending scratch idle resume dispatch failed",
    );
  } else if (decision.isAgent) {
    log.info({ runId: decision.id }, "[scheduler] promoting queued agent run");
    dispatch(
      startAgentFn,
      decision.id,
      "promoteNextPending startAgentRun dispatch failed",
    );
  } else if (decision.isResume) {
    log.info({ runId: decision.id }, "[scheduler] promoting queued resume");
    dispatch(
      resumeFn,
      decision.id,
      "promoteNextPending resumeRun dispatch failed",
    );
  } else {
    log.info({ promotedRunId: decision.id }, "promoteNextPending → promoting");
    dispatch(
      runFlowFn,
      decision.id,
      "promoteNextPending runFlow dispatch failed",
    );
  }

  return { promotedRunId: decision.id };
}

runEventWakeBus.registerPendingPromotionHandler((db, pool) =>
  promoteNextPending({ db, pool }),
);
