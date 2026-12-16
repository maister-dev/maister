import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { DurableWorkerHandle } from "@/lib/workers/health";

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { and, asc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import pino from "pino";

import { runWorkerLoop } from "@/lib/workers/loop";
import {
  executionAssignments,
  executionCommands,
  runs,
  scratchRuns,
  taskLaunchIntents,
  workspaceInputCaptures,
  workspaceInputPublicationLeases,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { projectionTransaction } from "@/lib/execution-host/events/projection-transaction";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { operationalCauseChain } from "@/lib/agents/operational-diagnostics";
import { POOL_RUN_KINDS, promoteNextPending } from "@/lib/scheduler";
import { recoverExpiredScratchPreCreateClaims } from "@/lib/scratch-runs/owned-create-dispatch";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";
import { reconcilePendingTaskLaunchSources } from "./launch-v2-source";

const log = pino({
  name: "task-launch-worker",
  level: process.env.LOG_LEVEL ?? "info",
});
const TASK_LAUNCH_POOLS = ["flow", "agent"] as const;
const MAX_DRAIN_PASS = 25;
const MAX_RECONCILE_WAIT_MS = 1_000;

type LaunchPool = (typeof TASK_LAUNCH_POOLS)[number];

type PoolWork = Readonly<{ due: boolean; waitMs: number }>;

/** Deadlines are scheduling hints; only the shared scheduler authorizes a claim. */
async function readPoolWork(db: Db, pool: LaunchPool): Promise<PoolWork> {
  const pending = sql`${taskLaunchIntents.dispatchCommittedAt} IS NULL
    AND ${taskLaunchIntents.settingsSnapshot}->>'kind'=${pool}
    AND NOT (${taskLaunchIntents.settingsSnapshot}->>'kind'='agent'
      AND ${taskLaunchIntents.state}='run_bound' AND EXISTS (
        SELECT 1 FROM ${runs} WHERE ${runs.id}=${taskLaunchIntents.runId}
          AND ${runs.status}='Running'))`;
  const result = await projectionTransaction(db, (tx) =>
    tx.execute<{ due: boolean; waitMs: number }>(sql`
      WITH due AS (
        SELECT 1 FROM ${taskLaunchIntents} WHERE ${pending} AND (
          ${taskLaunchIntents.state} IN ('queued','run_bound')
            AND ${taskLaunchIntents.dueAt}<=clock_timestamp()
          OR ${taskLaunchIntents.state}='preparing'
            AND ${taskLaunchIntents.leaseExpiresAt}<=clock_timestamp()
        ) LIMIT 1
      ), company_work AS (
        SELECT 1 FROM ${runs}
        WHERE ${runs.companyId} IS NOT NULL AND ${runs.status}='Pending'
          AND ${runs.runKind}=${pool}
        LIMIT 1
      ), scratch_work AS (
        SELECT 1 FROM ${runs}
        JOIN ${scratchRuns} ON ${scratchRuns.runId} = ${runs.id}
        WHERE ${pool} = 'flow'
          AND ${runs.runKind} = 'scratch'
          AND ${runs.projectId} IS NOT NULL
          AND (
            (${runs.status} = 'Pending' AND ${scratchRuns.preCreateStage} = 'ready_for_create')
            OR (
              ${runs.status} = 'Pending'
              AND ${scratchRuns.preCreateStage} = 'pending_workspace'
              AND (
                EXISTS (
                  SELECT 1 FROM ${executionCommands} cmd
                  WHERE cmd.run_id = ${runs.id}
                    AND cmd.kind IN ('workspace.prepare','workspace.materialize','workspace.run')
                    AND cmd.state = 'queued'
                    AND cmd.attempts = 0
                    AND (cmd.next_attempt_at IS NULL OR cmd.next_attempt_at <= clock_timestamp())
                )
                OR EXISTS (
                  SELECT 1 FROM ${workspaces} w
                  JOIN ${workspaceInputCaptures} cap ON cap.workspace_id = w.id
                  JOIN ${executionAssignments} ea ON ea.id = w.preparation_assignment_id
                  LEFT JOIN ${workspaceInputPublicationLeases} lease ON lease.workspace_id = w.id
                  WHERE w.run_id = ${runs.id}
                    AND w.ownership_kind = 'host_owned'
                    AND w.removed_at IS NULL
                    AND w.workspace_materialization_generation IS NULL
                    AND ea.id = ${runs.executionAssignmentId}
                    AND ea.state = 'active'
                    AND ea.addressed_stop_requested_at IS NULL
                    AND ea.execution_workspace_id IS NOT NULL
                    AND (lease.workspace_id IS NULL OR lease.expires_at <= clock_timestamp())
                    AND NOT EXISTS (
                      SELECT 1 FROM ${executionCommands} mat
                      WHERE mat.execution_assignment_id = ea.id
                        AND mat.kind = 'workspace.materialize'
                    )
                )
              )
            )
            OR (
              ${runs.status} = 'Running'
              AND ${scratchRuns.preCreateStage} = 'claimed_for_create'
              AND ${scratchRuns.preCreateLeaseExpiresAt} IS NOT NULL
              AND ${scratchRuns.preCreateLeaseExpiresAt} <= clock_timestamp()
            )
          )
        LIMIT 1
      ), resumes AS (
        SELECT 1 FROM ${runs}
        WHERE ${runs.status}='NeedsInputIdle' AND ${runs.resumeRequestedAt} IS NOT NULL
          AND ${inArray(runs.runKind, POOL_RUN_KINDS[pool])}
        LIMIT 1
      ), future AS (
        (SELECT ${taskLaunchIntents.dueAt} AS deadline
          FROM ${taskLaunchIntents} WHERE ${pending}
          AND ${taskLaunchIntents.state}='queued'
          AND ${taskLaunchIntents.dueAt}>clock_timestamp()
          ORDER BY ${taskLaunchIntents.dueAt},${taskLaunchIntents.id} LIMIT 1)
        UNION ALL
        (SELECT ${taskLaunchIntents.dueAt} AS deadline
          FROM ${taskLaunchIntents} WHERE ${pending}
          AND ${taskLaunchIntents.state}='run_bound'
          AND ${taskLaunchIntents.dueAt}>clock_timestamp()
          ORDER BY ${taskLaunchIntents.dueAt},${taskLaunchIntents.id} LIMIT 1)
        UNION ALL
        (SELECT ${taskLaunchIntents.leaseExpiresAt} AS deadline
          FROM ${taskLaunchIntents} WHERE ${pending}
          AND ${taskLaunchIntents.state}='preparing'
          AND ${taskLaunchIntents.leaseExpiresAt}>clock_timestamp()
          ORDER BY ${taskLaunchIntents.leaseExpiresAt},${taskLaunchIntents.id} LIMIT 1)
        UNION ALL
        (SELECT ${scratchRuns.preCreateLeaseExpiresAt} AS deadline
          FROM ${scratchRuns}
          JOIN ${runs} ON ${runs.id} = ${scratchRuns.runId}
          WHERE ${pool} = 'flow'
            AND ${runs.status} = 'Running'
            AND ${scratchRuns.preCreateStage} = 'claimed_for_create'
            AND ${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()
          ORDER BY ${scratchRuns.preCreateLeaseExpiresAt}, ${scratchRuns.runId} LIMIT 1)
      )
      SELECT (exists(SELECT 1 FROM due) OR exists(SELECT 1 FROM company_work) OR exists(SELECT 1 FROM scratch_work) OR exists(SELECT 1 FROM resumes)) AS due,
        coalesce(least(${MAX_RECONCILE_WAIT_MS},greatest(1,
          ceil(extract(epoch FROM (min(deadline)-clock_timestamp()))*1000)
        )),${MAX_RECONCILE_WAIT_MS})::int AS "waitMs"
      FROM future
    `),
  );

  return result.rows[0];
}

async function advancePendingScratchWork(db: Db): Promise<boolean> {
  let progressed = false;

  // 1. Recover expired `claimed_for_create` leases before new promotion.
  const reclaimed = await recoverExpiredScratchPreCreateClaims(db, { limit: 4 });
  if (reclaimed > 0) progressed = true;

  // 2. Drive due `pending_workspace` Scratch Runs through prepare -> materialize -> preflight.
  const pendingWorkspaceRuns = await db
    .select({ runId: runs.id })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(
      and(
        eq(runs.runKind, "scratch"),
        eq(runs.status, "Pending"),
        isNotNull(runs.projectId),
        eq(scratchRuns.preCreateStage, "pending_workspace"),
        or(
          sql`EXISTS (
            SELECT 1 FROM ${executionCommands} cmd
            WHERE cmd.run_id = ${runs.id}
              AND cmd.kind IN ('workspace.prepare','workspace.materialize','workspace.run')
              AND cmd.state = 'queued'
              AND cmd.attempts = 0
              AND (cmd.next_attempt_at IS NULL OR cmd.next_attempt_at <= clock_timestamp())
          )`,
          sql`EXISTS (
            SELECT 1 FROM ${workspaces} w
            JOIN ${workspaceInputCaptures} cap ON cap.workspace_id = w.id
            JOIN ${executionAssignments} ea ON ea.id = w.preparation_assignment_id
            LEFT JOIN ${workspaceInputPublicationLeases} lease ON lease.workspace_id = w.id
            WHERE w.run_id = ${runs.id}
              AND w.ownership_kind = 'host_owned'
              AND w.removed_at IS NULL
              AND w.workspace_materialization_generation IS NULL
              AND ea.id = ${runs.executionAssignmentId}
              AND ea.state = 'active'
              AND ea.addressed_stop_requested_at IS NULL
              AND ea.execution_workspace_id IS NOT NULL
              AND (lease.workspace_id IS NULL OR lease.expires_at <= clock_timestamp())
              AND NOT EXISTS (
                SELECT 1 FROM ${executionCommands} mat
                WHERE mat.execution_assignment_id = ea.id
                  AND mat.kind = 'workspace.materialize'
              )
          )`,
        ),
      ),
    )
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .limit(4);

  for (const row of pendingWorkspaceRuns) {
    try {
      const advanced = await advanceAddressedWorkspaceAdmission(db, row.runId);
      if (advanced) progressed = true;
    } catch (error) {
      log.warn(
        {
          runId: row.runId,
          code: isMaisterError(error) ? error.code : "service_failure",
        },
        "pending scratch workspace admission attempt deferred",
      );
    }
  }

  return progressed;
}

/** Unrelated projection hints must not hot-loop a pool with unchanged ineligible work. */
async function waitAfterNoProgress(
  waitMs: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = performance.now() + waitMs;

  while (!signal.aborted) {
    const remaining = Math.ceil(deadline - performance.now());

    if (remaining <= 0) return;
    await runEventWakeBus.waitForProjection(remaining, signal);
  }
}

/** Durable intent deadlines survive lost HTTP wakes and process restarts; existing claims own every effect. */
export function startTaskLaunchWorker(input: { db: Db }): DurableWorkerHandle {
  const controller = new AbortController();
  const workerId = `task-launch-worker:${randomUUID()}`;
  const failures = new Map<LaunchPool | "source", string>();
  let stopped = false;
  let shutdown: Promise<void> | undefined;
  let shutdownFailure: Readonly<{ error: unknown }> | undefined;
  const serve = async (pool: LaunchPool): Promise<void> => {
    let idleDeadline: number | null = null;

    await runWorkerLoop(controller.signal, async () => {
      try {
        let work = await readPoolWork(input.db, pool);

        if (work.due) idleDeadline = null;
        let noProgress = false;
        let serviced = 0;

        while (work.due && serviced < MAX_DRAIN_PASS) {
          if (controller.signal.aborted) return;
          const scratchAdvanced =
            pool === "flow" ? await advancePendingScratchWork(input.db) : false;
          const outcome = await promoteNextPending({ db: input.db, pool });
          const progress =
            scratchAdvanced ||
            (outcome.taskLaunchProgress ?? outcome.promotedRunId !== null);

          serviced += 1;
          failures.delete(pool);
          const diagnostic = {
            workerId,
            pool,
            runId: outcome.promotedRunId,
            durableProgress: progress,
          };

          if (progress && outcome.promotedRunId)
            log.info(diagnostic, "[FIX:R18] accepted launch pool serviced");
          else log.debug(diagnostic, "[FIX:R18] accepted launch pool serviced");
          if (!progress) {
            noProgress = true;
            break;
          }
          work = await readPoolWork(input.db, pool);
        }
        failures.delete(pool);
        if (controller.signal.aborted) return;
        if (noProgress)
          await waitAfterNoProgress(work.waitMs, controller.signal);
        else if (!work.due) {
          const now = performance.now();

          if (idleDeadline !== null && now < idleDeadline) {
            await waitAfterNoProgress(
              Math.ceil(idleDeadline - now),
              controller.signal,
            );
            idleDeadline = null;
          } else {
            idleDeadline = now + work.waitMs;
            await runEventWakeBus.waitForProjection(
              work.waitMs,
              controller.signal,
            );
          }
        }
      } catch (error) {
        const reason = isMaisterError(error) ? error.code : "service_failure";

        failures.set(pool, reason);
        if (controller.signal.aborted) shutdownFailure ??= { error };
        log.error(
          { workerId, pool, reason, causeChain: operationalCauseChain(error) },
          "[FIX:R18] task launch worker degraded",
        );
        await waitAfterNoProgress(MAX_RECONCILE_WAIT_MS, controller.signal);
      }
    });
  };
  let sourceCursor: Awaited<ReturnType<typeof reconcilePendingTaskLaunchSources>>;
  const source = runWorkerLoop(controller.signal, async () => {
    try {
      if (upgradeMaintenanceEngaged()) {
        sourceCursor = undefined;
      } else {
        sourceCursor = await reconcilePendingTaskLaunchSources(input.db, sourceCursor);
      }
      failures.delete("source");
      if (sourceCursor === undefined)
        await runEventWakeBus.waitForLaunchSource(
          MAX_RECONCILE_WAIT_MS,
          controller.signal,
        );
    } catch (error) {
      failures.set("source", isMaisterError(error) ? error.code : "service_failure");
      log.error({ workerId, causeChain: operationalCauseChain(error) }, "task launch source worker degraded");
      await waitAfterNoProgress(MAX_RECONCILE_WAIT_MS, controller.signal);
    }
  });
  const slots = [...TASK_LAUNCH_POOLS.map(serve), source];

  log.info(
    { workerId, pools: TASK_LAUNCH_POOLS },
    "task-launch-worker-started",
  );

  return {
    health: () => ({
      state: failures.size > 0 ? "degraded" : stopped ? "stopped" : "running",
      reason: failures.values().next().value ?? null,
    }),
    stop: () => {
      shutdown ??= (async () => {
        controller.abort();
        await Promise.all(slots);
        if (shutdownFailure) throw shutdownFailure.error;
        stopped = true;
        log.info({ workerId }, "task-launch-worker-stopped");
      })();

      return shutdown;
    },
  };
}
