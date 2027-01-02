import "server-only";

import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, desc, eq, inArray, isNull, ne, sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import {
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  workspaces,
} from "@/lib/db/schema";
import { taskLaunchReservationConflict } from "@/lib/tasks/launch-conflict";

const log = pino({
  name: "primary-execution",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Stamped deliveries precede legacy Flow history, including after an upgrade. */
export const primaryAttemptOrder = [
  sql`CASE WHEN ${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL THEN 0 ELSE 1 END`,
  desc(runs.primaryAttemptNumber),
  desc(runs.startedAt),
  desc(runs.id),
] as const;

export type PrimaryExecutionRun = Run & {
  workspaceRemoved: boolean;
  workspacePromotionState: string | null;
};

/**
 * True when a Run represents a primary task delivery attempt (stamped primary
 * Flow or assigned agent attempt, or legacy unstamped Flow run). Auxiliary
 * helper runs are always excluded.
 */
export function isPrimaryExecutionRun(
  run: Pick<Run, "runKind" | "executionRole">,
): boolean {
  if (run.executionRole === "primary") return true;
  if (run.executionRole === "auxiliary") return false;

  return run.runKind === "flow";
}

/**
 * SQL predicate matching primary execution runs (stamped primary Flow/agent or
 * legacy unstamped Flow) for correlated subqueries.
 */
export function primaryExecutionRunSql(tableAlias = "delivery_run"): SQL {
  const ref = sql.raw(tableAlias);

  return sql`(${ref}.execution_role = 'primary' OR (${ref}.execution_role IS NULL AND ${ref}.run_kind = 'flow'))`;
}

/**
 * SQL predicate matching stamped primary attempts (`execution_role = 'primary'
 * AND primary_attempt_number IS NOT NULL`) or legacy unstamped Flow runs
 * (`execution_role IS NULL AND run_kind = 'flow'`).
 * Pass a raw SQL table alias (e.g. `"r"`, `"newer"`) for raw queries, or omit
 * to reference the Drizzle `runs` table columns.
 */
export function primaryExecutionFilterSql(tableAlias?: string): SQL {
  if (tableAlias !== undefined) {
    const ref = sql.raw(tableAlias);

    return sql`((${ref}.execution_role = 'primary' AND ${ref}.primary_attempt_number IS NOT NULL) OR (${ref}.execution_role IS NULL AND ${ref}.run_kind = 'flow'))`;
  }

  return sql`((${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL) OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`;
}

/**
 * Raw-SQL ORDER BY expression matching `primaryAttemptOrder` for raw/lateral
 * queries over an aliased `runs` table.
 */
export function primaryAttemptOrderSql(tableAlias: string): SQL {
  const ref = sql.raw(tableAlias);

  return sql`CASE WHEN ${ref}.execution_role = 'primary' AND ${ref}.primary_attempt_number IS NOT NULL THEN 0 ELSE 1 END, ${ref}.primary_attempt_number DESC NULLS LAST, ${ref}.started_at DESC, ${ref}.id DESC`;
}

/**
 * Correlated `EXISTS (...)` predicate that is true when `runs` has a newer
 * primary attempt on the same task (stamped primary attempts always outrank
 * legacy unstamped Flow runs).
 */
export function hasNewerPrimaryRunSql(
  options?: Readonly<{
    alias?: string;
    sameProject?: boolean;
    extraWhere?: SQL;
  }>,
): SQL<boolean> {
  const alias = options?.alias ?? "newer";
  const ref = sql.raw(alias);

  return sql<boolean>`EXISTS (
    SELECT 1 FROM runs AS ${ref}
    WHERE ${ref}.task_id = ${runs.taskId}
      ${options?.sameProject ? sql`AND ${ref}.project_id = ${runs.projectId}` : sql.empty()}
      ${options?.extraWhere ? sql`AND ${options.extraWhere}` : sql.empty()}
      AND ${primaryExecutionFilterSql(alias)}
      AND (
        (${runs.executionRole} = 'primary' AND ${ref}.execution_role = 'primary'
          AND (${ref}.primary_attempt_number, ${ref}.id) > (${runs.primaryAttemptNumber}, ${runs.id}))
        OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND ${ref}.execution_role = 'primary')
        OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND ${ref}.execution_role IS NULL
          AND (${ref}.started_at, ${ref}.id) > (${runs.startedAt}, ${runs.id}))
      )
  )`;
}

/** An accepted correction supersedes its predecessor even if it is cancelled
 * before binding. Keep the Run and its delivery evidence intact for history. */
export function acceptedCorrectionSql(): SQL<boolean> {
  return sql<boolean>`EXISTS (
    SELECT 1 FROM task_launch_intents correction
    WHERE correction.task_id = "runs"."task_id"
      AND correction.source_run_id = "runs"."id"
      AND correction.reservation_lane = 'ordinary'
      AND correction.execution_witness->'predecessorHandoff'->>'kind' = 'return_for_corrections'
  )`;
}

/**
 * Authoritative shared selector for a task's latest primary execution attempt
 * (ADR-255, T09). Selects the highest stamped `primary_attempt_number` first
 * (using `runs_task_primary_latest_idx`), falling back to legacy unstamped
 * `run_kind = 'flow'` ordered by `started_at DESC, id DESC` only when no
 * stamped primary attempt exists. Newer auxiliary helper runs never mask or
 * replace the primary attempt.
 */
export async function getLatestPrimaryRun(
  taskId: string,
  db?: Db,
): Promise<PrimaryExecutionRun | null> {
  const reader: Db = db ?? getDb();

  const [stamped] = await reader
    .select()
    .from(runs)
    .where(
      and(
        eq(runs.taskId, taskId),
        eq(runs.executionRole, "primary"),
        sql`${runs.primaryAttemptNumber} IS NOT NULL`,
      ),
    )
    .orderBy(
      sql`${runs.primaryAttemptNumber} DESC NULLS LAST`,
      sql`${runs.id} DESC NULLS LAST`,
    )
    .limit(1);

  let latestRun: Run | undefined = stamped;
  let source: "stamped" | "legacy_flow" = "stamped";

  if (!latestRun) {
    const [legacyFlow] = await reader
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.taskId, taskId),
          isNull(runs.executionRole),
          eq(runs.runKind, "flow"),
        ),
      )
      .orderBy(desc(runs.startedAt), desc(runs.id))
      .limit(1);

    latestRun = legacyFlow;
    source = "legacy_flow";
  }

  if (!latestRun) return null;

  const workspaceRows = await reader
    .select({
      removedAt: workspaces.removedAt,
      promotionState: workspaces.promotionState,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, latestRun.id))
    .limit(1);

  log.debug(
    {
      taskId,
      runId: latestRun.id,
      runKind: latestRun.runKind,
      primaryAttemptNumber: latestRun.primaryAttemptNumber,
      source,
    },
    "latest primary execution selected",
  );

  return {
    ...latestRun,
    workspaceRemoved: workspaceRows[0]?.removedAt != null,
    workspacePromotionState: workspaceRows[0]?.promotionState ?? null,
  };
}

/**
 * Batched variant of `getLatestPrimaryRun` for board/list/overview readers.
 */
export async function getLatestPrimaryRunsByTaskIds(
  taskIds: readonly string[],
  db?: Db,
): Promise<Map<string, PrimaryExecutionRun>> {
  const result = new Map<string, PrimaryExecutionRun>();

  if (taskIds.length === 0) return result;
  const reader: Db = db ?? getDb();
  const uniqueIds = [...new Set(taskIds)];

  const rows = await reader
    .selectDistinctOn([runs.taskId])
    .from(runs)
    .where(
      and(
        inArray(runs.taskId, uniqueIds),
        primaryExecutionFilterSql(),
      ),
    )
    .orderBy(
      runs.taskId,
      ...primaryAttemptOrder,
    );

  const chosen = new Map<string, Run>();

  for (const row of rows) {
    if (row.taskId && !chosen.has(row.taskId)) {
      chosen.set(row.taskId, row);
    }
  }

  const chosenRunIds = [...chosen.values()].map((r) => r.id);

  if (chosenRunIds.length === 0) return result;

  const wsRows = await reader
    .select({
      runId: workspaces.runId,
      removedAt: workspaces.removedAt,
      promotionState: workspaces.promotionState,
    })
    .from(workspaces)
    .where(inArray(workspaces.runId, chosenRunIds));
  const wsByRunId = new Map(wsRows.map((w) => [w.runId, w]));

  for (const [taskId, run] of chosen.entries()) {
    const ws = wsByRunId.get(run.id);

    result.set(taskId, {
      ...run,
      workspaceRemoved: ws?.removedAt != null,
      workspacePromotionState: ws?.promotionState ?? null,
    });
  }

  return result;
}

/**
 * Find any active competing ordinary reservation (intent or Stage D v2 pending
 * source request) on `taskId`, optionally excluding one own/settled intent ID.
 */
export async function findCompetingOrdinaryReservation(
  tx: Db,
  taskId: string,
  excludeIntentId?: string | null,
): Promise<{ kind: "intent" | "request"; id: string; runId: string | null } | null> {
  const [intent] = await tx
    .select({ id: taskLaunchIntents.id, runId: taskLaunchIntents.runId })
    .from(taskLaunchIntents)
    .where(
      and(
        eq(taskLaunchIntents.taskId, taskId),
        eq(taskLaunchIntents.reservationLane, "ordinary"),
        inArray(taskLaunchIntents.state, [
          "queued",
          "preparing",
          "run_bound",
          "held",
        ]),
        excludeIntentId ? ne(taskLaunchIntents.id, excludeIntentId) : undefined,
      ),
    )
    .limit(1);

  if (intent) {
    return { kind: "intent", id: intent.id, runId: intent.runId ?? null };
  }

  const [request] = await tx
    .select({ id: taskLaunchRequests.id })
    .from(taskLaunchRequests)
    .where(
      and(
        eq(taskLaunchRequests.taskId, taskId),
        eq(taskLaunchRequests.policyVersion, 2),
        eq(taskLaunchRequests.reservationLane, "ordinary"),
        inArray(taskLaunchRequests.state, ["pending_source", "held"]),
        excludeIntentId
          ? ne(taskLaunchRequests.id, excludeIntentId)
          : undefined,
      ),
    )
    .limit(1);

  if (request) {
    return { kind: "request", id: request.id, runId: null };
  }

  return null;
}

/**
 * Bidirectional exclusion (ADR-255, T09): a reopened current primary in
 * `Review` (including one whose settled `task_launch_intents` row stays
 * immutable) blocks competing ordinary launch claims. Mirrors
 * `guard_task_launch_shared_reservation.sql` and
 * `guard_stage_d_launch_source_reservation.sql` so callers receive a clean
 * typed `launch_already_reserved` CONFLICT before hitting DB triggers.
 */
export async function assertNoReopenedPrimaryReviewRun(
  tx: Db,
  taskId: string,
  ownIntentId?: string | null,
): Promise<void> {
  const [blocking] = await tx
    .select({
      id: runs.id,
      intentId: runs.taskLaunchIntentId,
      admission: runs.taskAdmissionSnapshot,
    })
    .from(runs)
    .where(
      and(
        eq(runs.taskId, taskId),
        eq(runs.status, "Review"),
        ownIntentId
          ? sql`${runs.taskLaunchIntentId} IS DISTINCT FROM ${ownIntentId}`
          : undefined,
        sql`${runs.executionRole} IS DISTINCT FROM 'auxiliary'`,
        sql`NOT EXISTS (
          SELECT 1 FROM task_launch_intents owner
          WHERE owner.id = ${runs.taskLaunchIntentId} AND owner.reservation_lane <> 'ordinary'
        )`,
        sql`(
          ${runs.executionRole} = 'primary'
          OR (
            ${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'
            AND EXISTS (
              SELECT 1 FROM workspaces reopened
              WHERE reopened.run_id = ${runs.id} AND reopened.promotion_state = 'reopened'
            )
          )
          OR (
            ${runs.taskLaunchIntentId} IS NOT NULL
            AND EXISTS (
              SELECT 1 FROM task_launch_intents settled_intent
              WHERE settled_intent.id = ${runs.taskLaunchIntentId}
                AND settled_intent.state = 'settled'
            )
          )
        )`,
      ),
    )
    .limit(1);

  if (!blocking) return;

  log.warn(
    {
      taskId,
      blockingRunId: blocking.id,
      blockingIntentId: blocking.intentId ?? null,
    },
    "ordinary task launch refused: active or reopened primary Review run owns task",
  );

  throw taskLaunchReservationConflict({
    intentId: blocking.intentId ?? null,
    runId: blocking.id,
    basis:
      blocking.admission?.version === 2
        ? blocking.admission.basis
        : "historical",
  });
}
