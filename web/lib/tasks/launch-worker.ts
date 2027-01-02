import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { DurableWorkerHandle } from "@/lib/workers/health";

import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { reconcilePendingTaskLaunchSources } from "./launch-v2-source";
import { boundAgentDispatchEligibleSql } from "./launch-capacity";

import { runWorkerLoop } from "@/lib/workers/loop";
import {
  executionAssignments,
  executionCommands,
  operationalIntegrityObservations,
  runs,
  scratchRuns,
  scratchTurnInputCaptures,
  taskLaunchIntents,
  tasks,
  workspaceInputCaptures,
  workspaceInputPublicationLeases,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { readFullyReservedHosts } from "@/lib/execution-host/host-capacity";
import { retainedOwnerCanRunSql } from "@/lib/scheduler/promotion-candidates";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { projectionTransaction } from "@/lib/execution-host/events/projection-transaction";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-prep-predicates";
import { operationalCauseChain } from "@/lib/agents/operational-diagnostics";
import {
  intentAttachmentCapacityAvailableSql,
  runAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";
import { POOL_RUN_KINDS } from "@/lib/scheduler/capacity";
import { conversationReadySql } from "@/lib/scheduler/promotion-candidates";
import { promoteNextPending } from "@/lib/scheduler";
import { assignedQuestionResumeAllowedSql } from "@/lib/services/hitl/assigned-question-state";
import {
  advancePendingScratchWorkPass,
  pendingScratchActionableSql,
} from "@/lib/scratch-runs/pending-recovery";
import { expireOrphanedScratchCaptures } from "@/lib/scratch-runs/input-publication";
import { upgradeMaintenanceEngaged } from "@/lib/maintenance/upgrade-fence";

const log = pino({
  name: "task-launch-worker",
  level: process.env.LOG_LEVEL ?? "info",
});
const TASK_LAUNCH_POOLS = ["flow", "agent"] as const;
const MAX_DRAIN_PASS = 25;
const MAX_RECONCILE_WAIT_MS = 1_000;
const ADDRESSED_WORKSPACE_PREP_BATCH_LIMIT = 16;

type LaunchPool = (typeof TASK_LAUNCH_POOLS)[number];

type PoolWork = Readonly<{ due: boolean; waitMs: number }>;

/**
 * Actionable host-owned workspace preparation for Pending Runs that bypass
 * task_launch_intents and scratch_runs (direct operational/project agents and
 * company operational/flow Runs). Matches ONLY unattempted queued commands
 * (attempts = 0) or workspaces ready for initial input-capture publication so
 * in-flight supervisor work never hot-loops the worker.
 */
function pendingAddressedWorkspaceActionableSql(pool: LaunchPool, db: Db, fullHosts: string[]) {
  const poolScope =
    pool === "agent"
      ? sql`${runs.runKind} = 'agent'`
      : sql`${runs.runKind} = 'flow' AND ${runs.companyId} IS NOT NULL`;

  return sql`${runs.status} = 'Pending'
    AND ${runs.taskLaunchIntentId} IS NULL
    AND ${poolScope}
    AND EXISTS (
      SELECT 1 FROM ${workspaces} w
      JOIN ${executionAssignments} ea ON ea.id = ${runs.executionAssignmentId}
      WHERE w.run_id = ${runs.id}
        AND w.ownership_kind = 'host_owned'
        AND w.removed_at IS NULL
        AND ea.state = 'active'
        AND ea.addressed_stop_requested_at IS NULL
        AND (
          EXISTS (
            SELECT 1 FROM ${executionCommands} cmd
            WHERE cmd.run_id = ${runs.id}
              AND cmd.execution_assignment_id = ea.id
              AND cmd.kind IN (
                'workspace.prepare',
                'workspace.integrity.capture',
                'workspace.materialize',
                'workspace.integrity.advance',
                'workspace.run'
              )
              AND cmd.state = 'queued'
              AND cmd.attempts = 0
              AND (cmd.kind <> 'workspace.prepare' OR (
                ${runAttachmentCapacityAvailableSql()}
                AND ${retainedOwnerCanRunSql(db, fullHosts)}
              ))
              AND (cmd.next_attempt_at IS NULL OR cmd.next_attempt_at <= clock_timestamp())
          )
          OR (
            w.preparation_assignment_id = ea.id
            AND ea.execution_workspace_id IS NOT NULL
            AND w.workspace_materialization_generation IS NULL
            AND EXISTS (
              SELECT 1 FROM ${workspaceInputCaptures} cap
              WHERE cap.workspace_id = w.id
            )
            AND NOT EXISTS (
              SELECT 1 FROM ${workspaceInputPublicationLeases} lease
              WHERE lease.workspace_id = w.id
                AND lease.expires_at > clock_timestamp()
            )
            AND NOT EXISTS (
              SELECT 1 FROM ${executionCommands} mat
              WHERE mat.execution_assignment_id = ea.id
                AND mat.kind = 'workspace.materialize'
            )
            AND (
              (${runs.agentKind} IS DISTINCT FROM 'operational' AND NOT (${runs.runKind} = 'flow' AND ${runs.companyId} IS NOT NULL))
              OR (
                ${runs.operationalIntegrityBaseline}->'version' = '3'::jsonb
                AND EXISTS (
                  SELECT 1 FROM ${operationalIntegrityObservations} obs
                  WHERE obs.run_id = ${runs.id}
                    AND obs.stage = 'capture'
                    AND obs.generation = 0
                    AND obs.verdict = 'clean'
                )
              )
            )
          )
        )
    )`;
}

/** Deadlines are scheduling hints; only the shared scheduler authorizes a claim. */
export async function readPoolWork(db: Db, pool: LaunchPool): Promise<PoolWork> {
  const pending = sql`${taskLaunchIntents.dispatchCommittedAt} IS NULL
    AND ${taskLaunchIntents.settingsSnapshot}->>'kind'=${pool}
    AND ${boundAgentDispatchEligibleSql()}`;
  const intentCapacityGuard =
    pool === "agent" ? intentAttachmentCapacityAvailableSql() : sql`true`;
  const runCapacityGuard =
    pool === "agent" ? runAttachmentCapacityAvailableSql() : sql`true`;
  const fullHosts = await readFullyReservedHosts(db);
  const result = await projectionTransaction(db, (tx) =>
    tx.execute<{ due: boolean; waitMs: number; pendingProjectAgent: boolean }>(sql`
      WITH due AS (
        SELECT 1 FROM ${taskLaunchIntents} WHERE ${pending} AND ${intentCapacityGuard} AND (
          ${taskLaunchIntents.state} IN ('queued','run_bound')
            AND ${taskLaunchIntents.dueAt}<=clock_timestamp()
          OR ${taskLaunchIntents.state}='preparing'
            AND ${taskLaunchIntents.leaseExpiresAt}<=clock_timestamp()
        ) LIMIT 1
      ), company_work AS (
        SELECT 1 FROM ${runs}
        WHERE ${runs.companyId} IS NOT NULL AND ${runs.status}='Pending'
          AND ${runs.runKind}=${pool}
          AND ${workspacePreparationReadySql(sql`${runs.id}`)}
        LIMIT 1
      ), project_agent_work AS (
        SELECT 1 FROM ${runs}
        WHERE ${pool} = 'agent'
          AND ${runs.projectId} IS NOT NULL
          AND ${runs.companyId} IS NULL
          AND ${runs.taskLaunchIntentId} IS NULL
          AND ${runs.status} = 'Pending'
          AND ${runs.runKind} = 'agent'
          AND ${runCapacityGuard}
          AND ${conversationReadySql()}
          AND ${workspacePreparationReadySql(sql`${runs.id}`)}
        LIMIT 1
      ), addressed_workspace_prep AS (
        SELECT 1 FROM ${runs}
        WHERE ${pendingAddressedWorkspaceActionableSql(pool, tx, fullHosts)}
        LIMIT 1
      ), scratch_expiry AS (
        SELECT greatest(${scratchTurnInputCaptures.deadlineAt}, ${scratchTurnInputCaptures.leaseExpiresAt}) AS deadline
        FROM ${scratchTurnInputCaptures}
        WHERE ${pool} = 'flow'
          AND ${scratchTurnInputCaptures.turnScopeKey} <> 'launch'
          AND ${scratchTurnInputCaptures.state} IN ('staged', 'publishing')
        ORDER BY 1 LIMIT 1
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
              AND ${scratchRuns.preCreateStage} IS NULL
              AND EXISTS (
                SELECT 1 FROM ${workspaces} w
                WHERE w.run_id = ${runs.id}
                  AND w.ownership_kind = 'host_owned'
                  AND w.removed_at IS NULL
              )
            )
            OR (
              ${runs.status} = 'Pending'
              AND ${scratchRuns.preCreateStage} IN ('pending_workspace', 'pending_inputs', 'ready_for_create')
              AND ${scratchRuns.preCreateDeadlineAt} IS NOT NULL
              AND ${scratchRuns.preCreateDeadlineAt} <= clock_timestamp()
              AND (${scratchRuns.preCreateNextAttemptAt} IS NULL OR ${scratchRuns.preCreateNextAttemptAt} <= clock_timestamp())
            )
            OR (
              ${runs.status} = 'Pending'
              AND ${scratchRuns.preCreateStage} IN ('pending_workspace', 'pending_inputs')
              AND (${scratchRuns.preCreateNextAttemptAt} IS NULL OR ${scratchRuns.preCreateNextAttemptAt} <= clock_timestamp())
              AND ${pendingScratchActionableSql()}
            )
            OR (
              ${runs.status} = 'Running'
              AND ${scratchRuns.preCreateStage} = 'claimed_for_create'
              AND ${scratchRuns.preCreateLeaseExpiresAt} IS NOT NULL
              AND ${scratchRuns.preCreateLeaseExpiresAt} <= clock_timestamp()
            )
            OR (
              ${runs.status} = 'Running'
              AND ${scratchRuns.preCreateStage} IN ('pending_inputs', 'ready_for_create')
              AND (${scratchRuns.preCreateLeaseExpiresAt} IS NULL OR ${scratchRuns.preCreateLeaseExpiresAt} <= clock_timestamp())
              AND (${scratchRuns.preCreateNextAttemptAt} IS NULL OR ${scratchRuns.preCreateNextAttemptAt} <= clock_timestamp())
              AND EXISTS (
                SELECT 1 FROM ${workspaces} w
                WHERE w.run_id = ${runs.id}
                  AND w.ownership_kind = 'legacy_path'
                  AND w.removed_at IS NULL
              )
            )
          )
        LIMIT 1
      ), resumes AS (
        SELECT 1 FROM ${runs}
        WHERE ${runs.status}='NeedsInputIdle' AND ${runs.resumeRequestedAt} IS NOT NULL
          AND ${inArray(runs.runKind, POOL_RUN_KINDS[pool])}
          AND ${pool === "agent" ? assignedQuestionResumeAllowedSql(runs.id) : sql`true`}
          AND ${runCapacityGuard}
          AND NOT EXISTS (
            SELECT 1 FROM ${tasks} t
            WHERE t.id = ${runs.taskId} AND t.queue_paused = true
          )
        LIMIT 1
      ), future AS (
        SELECT deadline FROM scratch_expiry WHERE deadline > clock_timestamp()
        UNION ALL
        (SELECT ${taskLaunchIntents.dueAt} AS deadline
          FROM ${taskLaunchIntents} WHERE ${pending}
          AND ${intentCapacityGuard}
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
            AND ${scratchRuns.preCreateStage} IN ('pending_inputs', 'ready_for_create', 'claimed_for_create')
            AND ${scratchRuns.preCreateLeaseExpiresAt} > clock_timestamp()
          ORDER BY ${scratchRuns.preCreateLeaseExpiresAt}, ${scratchRuns.runId} LIMIT 1)
        UNION ALL
        (SELECT ${scratchRuns.preCreateNextAttemptAt} AS deadline
          FROM ${scratchRuns}
          JOIN ${runs} ON ${runs.id} = ${scratchRuns.runId}
          WHERE ${pool} = 'flow'
            AND ${runs.status} = 'Pending'
            AND ${scratchRuns.preCreateStage} IN ('pending_workspace', 'pending_inputs', 'ready_for_create')
            AND ${scratchRuns.preCreateNextAttemptAt} > clock_timestamp()
          ORDER BY ${scratchRuns.preCreateNextAttemptAt}, ${scratchRuns.runId} LIMIT 1)
        UNION ALL
        (SELECT ${scratchRuns.preCreateDeadlineAt} AS deadline
          FROM ${scratchRuns}
          JOIN ${runs} ON ${runs.id} = ${scratchRuns.runId}
          WHERE ${pool} = 'flow'
            AND ${runs.status} = 'Pending'
            AND ${scratchRuns.preCreateStage} IN ('pending_workspace', 'pending_inputs', 'ready_for_create')
            AND ${scratchRuns.preCreateDeadlineAt} > clock_timestamp()
          ORDER BY ${scratchRuns.preCreateDeadlineAt}, ${scratchRuns.runId} LIMIT 1)
      )
      SELECT (exists(SELECT 1 FROM due) OR exists(SELECT 1 FROM company_work) OR exists(SELECT 1 FROM project_agent_work) OR exists(SELECT 1 FROM addressed_workspace_prep) OR exists(SELECT 1 FROM scratch_work)
        OR exists(SELECT 1 FROM scratch_expiry WHERE deadline <= clock_timestamp()) OR exists(SELECT 1 FROM resumes)) AS due,
        exists(SELECT 1 FROM project_agent_work) AS "pendingProjectAgent",
        -- PostgreSQL GREATEST ignores NULL. Handle an empty queue before
        -- clamping real deadlines, or idle pools wake every millisecond.
        CASE WHEN min(deadline) IS NULL THEN ${MAX_RECONCILE_WAIT_MS}
          ELSE least(${MAX_RECONCILE_WAIT_MS}, greatest(1,
            ceil(extract(epoch FROM (min(deadline)-clock_timestamp()))*1000)
          ))
        END::int AS "waitMs"
      FROM future
    `),
  );

  const row = result.rows[0];
  if (row.pendingProjectAgent) {
    log.debug(
      { pool, wakeCause: "pending_project_agent" },
      "ready pending project agent run detected",
    );
  }
  return { due: row.due, waitMs: row.waitMs };
}

async function advancePendingScratchWork(db: Db): Promise<boolean> {
  return advancePendingScratchWorkPass(db);
}

async function advancePendingAddressedWorkspaces(
  db: Db,
  pool: LaunchPool,
  workerId: string,
  signal: AbortSignal,
): Promise<boolean> {
  const fullHosts = await readFullyReservedHosts(db);
  const candidates = await db
    .select({ id: runs.id, privateTurn: sql<boolean>`${runs.agentConversationId} IS NOT NULL` })
    .from(runs)
    .where(
      and(
        eq(runs.status, "Pending"),
        isNull(runs.taskLaunchIntentId),
        pendingAddressedWorkspaceActionableSql(pool, db, fullHosts),
      ),
    )
    .orderBy(asc(runs.launchedAt), asc(runs.id))
    .limit(ADDRESSED_WORKSPACE_PREP_BATCH_LIMIT);

  let advanced = false;

  for (const candidate of candidates) {
    if (signal.aborted) break;
    try {
      const progressed = await advanceAddressedWorkspaceAdmission(
        db,
        candidate.id,
      );

      if (progressed) advanced = true;
    } catch (error) {
      if (!signal.aborted) {
        log.warn(
          {
            workerId,
            pool,
            runId: candidate.privateTurn ? undefined : candidate.id,
            code: isMaisterError(error) ? error.code : "service_failure",
            reason: !candidate.privateTurn && isMaisterError(error) ? error.details?.reason : undefined,
          },
          "pending addressed workspace admission pass failed; continuing pool",
        );
      }
    }
  }

  return advanced;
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
          let scratchAdvanced = false;

          if (pool === "flow") {
            try {
              scratchAdvanced = await advancePendingScratchWork(input.db);
            } catch (error) {
              if (!controller.signal.aborted) {
                log.warn(
                  {
                    workerId,
                    pool,
                    code: isMaisterError(error)
                      ? error.code
                      : "service_failure",
                  },
                  "pending scratch work pass failed; continuing flow pool",
                );
              }
            }
            try {
              const expired = await expireOrphanedScratchCaptures(input.db);
              if (expired > 0) scratchAdvanced = true;
            } catch (error) {
              if (!controller.signal.aborted) {
                log.warn(
                  {
                    workerId,
                    pool,
                    code: isMaisterError(error)
                      ? error.code
                      : "service_failure",
                  },
                  "orphaned scratch capture expiry failed; continuing flow pool",
                );
              }
            }
          }
          const addressedWorkspaceAdvanced =
            await advancePendingAddressedWorkspaces(
              input.db,
              pool,
              workerId,
              controller.signal,
            );
          const outcome = await promoteNextPending({ db: input.db, pool });
          const progress =
            scratchAdvanced ||
            addressedWorkspaceAdvanced ||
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
              Math.min(work.waitMs, Math.ceil(idleDeadline - now)),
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
          {
            workerId,
            pool,
            reason,
            failureReason: isMaisterError(error)
              ? error.details?.reason
              : undefined,
            causeChain: operationalCauseChain(error),
          },
          "[FIX:R18] task launch worker degraded",
        );
        await waitAfterNoProgress(MAX_RECONCILE_WAIT_MS, controller.signal);
      }
    });
  };
  let sourceCursor: Awaited<
    ReturnType<typeof reconcilePendingTaskLaunchSources>
  >;
  const source = runWorkerLoop(controller.signal, async () => {
    try {
      if (upgradeMaintenanceEngaged()) {
        sourceCursor = undefined;
      } else {
        if (sourceCursor === undefined) {
          try {
            await expireOrphanedScratchCaptures(input.db);
          } catch (error) {
            if (!controller.signal.aborted) {
              log.warn(
                {
                  workerId,
                  code: isMaisterError(error) ? error.code : "service_failure",
                },
                "orphaned scratch capture expiry failed; continuing launch source worker",
              );
            }
          }
        }
        sourceCursor = await reconcilePendingTaskLaunchSources(
          input.db,
          sourceCursor,
        );
      }
      failures.delete("source");
      if (sourceCursor === undefined)
        await runEventWakeBus.waitForLaunchSource(
          MAX_RECONCILE_WAIT_MS,
          controller.signal,
        );
    } catch (error) {
      failures.set(
        "source",
        isMaisterError(error) ? error.code : "service_failure",
      );
      log.error(
        { workerId, causeChain: operationalCauseChain(error) },
        "task launch source worker degraded",
      );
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
