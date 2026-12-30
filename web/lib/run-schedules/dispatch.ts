import "server-only";

import type {
  RunScheduleFireOutcome,
  RunScheduleOverlapPolicy,
} from "@/lib/db/schema";
import type { TaskLaunchability } from "@/lib/runs/launchability";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertScheduleRevision,
  recordScheduleAttempt,
  settleScheduleAttempt,
} from "./attempts";
import {
  loadRunScheduleLaunchScope,
  runScheduleTaskLaunchSource,
  runScheduleTaskLaunchKey,
} from "./launch-authority";

import { scheduleLaunchReason } from "@/lib/tasks/launch-reason";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getFlowManifestIncompatibility } from "@/lib/flows/manifest-parser";
import { nextFireAt } from "@/lib/run-schedules/cron";
import {
  classifyTaskLaunchability,
  getLatestPrimaryRun,
} from "@/lib/runs/launchability";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { countLiveRuns } from "@/lib/scheduler/capacity";
import { maxConcurrentRunsCap } from "@/lib/scheduler";
import { schedulerAttemptTimeoutSeconds } from "@/lib/scheduler/jobs";
import {
  acceptServerTaskLaunch,
  serverTaskLaunchRequest,
} from "@/lib/tasks/launch-intent";
import { findServerTaskLaunch } from "@/lib/tasks/launch-server-source";
import { dispatchTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";

const { runSchedules, tasks } = schema;

const log = pino({
  name: "run-schedules",
  level: process.env.LOG_LEVEL ?? "info",
});

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

type DbHandle = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<DbHandle["transaction"]>[0]>[0];

const DISPATCH_BATCH_LIMIT = 10;

export type FireDecision =
  | { action: "launch" }
  | {
      action: "skip";
      outcome:
        | "skipped_task_busy"
        | "skipped_cap"
        | "skipped_target_terminal"
        | "skipped_crashed"
        | "skipped_flagged"
        | "skipped_clarification_pending"
        | "skipped_blocked"
        | "skipped_unconfigured";
    }
  | { action: "catchup"; outcome: "catchup_queued" };

export function decideFire(input: {
  policy: RunScheduleOverlapPolicy;
  launchability: TaskLaunchability;
  capFull: boolean;
}): FireDecision {
  if (input.launchability === "target_terminal") {
    return { action: "skip", outcome: "skipped_target_terminal" };
  }
  if (input.launchability === "crashed") {
    return { action: "skip", outcome: "skipped_crashed" };
  }
  if (input.launchability === "busy") {
    return input.policy === "queue_one"
      ? { action: "catchup", outcome: "catchup_queued" }
      : { action: "skip", outcome: "skipped_task_busy" };
  }
  // ADR-112: a `flagged` task (confirmed duplicate / rejected intake) cannot
  // fire under any policy; like blocked, the queue_one flag is kept so the
  // catch-up fires once a human resolves the flag. Precedence mirrors the
  // classifier (flagged outranks blocked).
  if (input.launchability === "flagged") {
    return { action: "skip", outcome: "skipped_flagged" };
  }
  if (input.launchability === "clarification_pending") {
    return { action: "skip", outcome: "skipped_clarification_pending" };
  }
  // ADR-078 D5: relations gate launching under EVERY policy; like crashed,
  // an existing queue_one flag is kept (unblocking fires the catch-up).
  if (input.launchability === "blocked") {
    return { action: "skip", outcome: "skipped_blocked" };
  }
  // M34 (ADR-089): a flowless simple-intent task cannot launch under any
  // policy; the flag is kept — once configured, the catch-up fires.
  if (input.launchability === "unconfigured") {
    return { action: "skip", outcome: "skipped_unconfigured" };
  }
  if (input.capFull) {
    if (input.policy === "skip") {
      return { action: "skip", outcome: "skipped_cap" };
    }
    if (input.policy === "queue_one") {
      return { action: "catchup", outcome: "catchup_queued" };
    }
  }

  return { action: "launch" };
}

export type ScheduleLaunchResult = {
  runId: string;
  status: string;
  queuePosition?: number;
};

export type ScheduleLaunchFn = (
  input: { taskId: string; runnerId?: string },
  actor: { actorUserId: string | null; authorize: () => Promise<void> },
) => Promise<ScheduleLaunchResult>;

export type DispatchSummary = {
  fired: number;
  acceptedWaiting: number;
  skippedBusy: number;
  skippedCap: number;
  skippedTerminal: number;
  skippedFlagged: number;
  skippedClarificationPending: number;
  skippedBlocked: number;
  skippedUnconfigured: number;
  catchupQueued: number;
  launchFailed: number;
  incompatibleDisabled: number;
  truncated: boolean;
};

export type TriggerResult = {
  outcome: RunScheduleFireOutcome;
  runId?: string;
  intentId?: string;
  queuePosition?: number;
  errorCode?: string;
  reason?: string;
};

type ClaimedScheduleRow = {
  revision: number;
  projectId: string;
  enabled: boolean;
  id: string;
  taskId: string;
  cronExpr: string;
  timezone: string;
  overlapPolicy: RunScheduleOverlapPolicy;
  runnerId: string | null;
  queueOnePending: boolean;
  queuedFireAt: Date | null;
  nextFireAt: Date;
  lastFireOutcome: RunScheduleFireOutcome | null;
  lastFiredAt: Date | null;
  updatedAt: Date;
};

type LaunchIntent = {
  scheduleId: string;
  taskId: string;
  runnerId: string | null;
  // The last_fired_at value tx1 stamped — the fencing token for tx2's CAS.
  stagedAt: Date;
  leaseAt: Date;
};

function rowsOf<T>(result: unknown): T[] {
  const wrapped = result as { rows?: T[] };

  return wrapped.rows ?? (result as T[]);
}

// Raw tx.execute bypasses drizzle's column mappers — timestamptz values may
// arrive as strings; coerce them.
function mapClaimedRow(raw: ClaimedScheduleRow): ClaimedScheduleRow {
  return {
    ...raw,
    nextFireAt: new Date(raw.nextFireAt),
    queuedFireAt: raw.queuedFireAt ? new Date(raw.queuedFireAt) : null,
    lastFiredAt: raw.lastFiredAt === null ? null : new Date(raw.lastFiredAt),
    updatedAt: new Date(raw.updatedAt),
  };
}

const CLAIM_COLUMNS = sql`
  rs.id,rs.revision,rs.enabled,rs.project_id AS "projectId",
  rs.task_id AS "taskId",
  rs.cron_expr AS "cronExpr",
  rs.timezone AS "timezone",
  rs.overlap_policy AS "overlapPolicy",
  rs.runner_id AS "runnerId",
  rs.queue_one_pending AS "queueOnePending",rs.queued_fire_at AS "queuedFireAt",
  rs.next_fire_at AS "nextFireAt",
  rs.last_fire_outcome AS "lastFireOutcome",
  rs.last_fired_at AS "lastFiredAt",
  rs.updated_at AS "updatedAt"
`;

// A FRESH 'dispatching' row is owned by an in-flight dispatch (a trigger-now
// between its tx1 and tx2) — claiming it would double-launch and let a fast
// launch_failed clobber the winner's outcome. Only rows past the scheduler
// attempt timeout (the W1 crash-remnant escape) are claimable again — the
// same staleness rule dispatchScheduleNow applies.
function freshDispatchCutoff(now: Date): Date {
  return new Date(now.getTime() - schedulerAttemptTimeoutSeconds() * 1_000);
}

async function claimDueScheduleRows(
  tx: Tx,
  now: Date,
  limit: number,
): Promise<ClaimedScheduleRow[]> {
  const result = await tx.execute(sql`
    SELECT ${CLAIM_COLUMNS}
    FROM run_schedules rs
    JOIN projects p ON p.id = rs.project_id
    WHERE p.archived_at IS NULL
      AND (rs.enabled OR rs.last_fire_outcome='dispatching')
      AND (rs.next_fire_at <= ${now} OR rs.queue_one_pending = true OR rs.last_fire_outcome='dispatching')
      AND (
        rs.last_fire_outcome IS DISTINCT FROM 'dispatching'
        OR rs.last_fired_at IS NULL
        OR rs.updated_at <= ${freshDispatchCutoff(now)}
        OR rs.last_fired_at <= ${freshDispatchCutoff(now)}
          AND NOT EXISTS (SELECT 1 FROM run_schedule_attempts a WHERE a.original_schedule_id=rs.id AND a.outcome='dispatching')
          AND NOT EXISTS (
          SELECT 1 FROM task_launch_intents accepted WHERE accepted.principal_kind='system'
            AND accepted.settings_snapshot->'serverExecution'->>'kind'='run_schedule'
            AND accepted.settings_snapshot->'serverExecution'->>'id'=rs.id||':'||(extract(epoch FROM rs.last_fired_at)*1000)::bigint::text
        )
      )
    ORDER BY rs.next_fire_at ASC NULLS LAST
    LIMIT ${limit}
    FOR UPDATE OF rs SKIP LOCKED
  `);

  return rowsOf<ClaimedScheduleRow>(result).map(mapClaimedRow);
}

async function countClaimableSchedules(tx: Tx, now: Date): Promise<number> {
  const result = await tx.execute(sql`
    SELECT count(*)::int AS cnt
    FROM run_schedules rs
    JOIN projects p ON p.id = rs.project_id
    WHERE p.archived_at IS NULL
      AND (rs.enabled OR rs.last_fire_outcome='dispatching')
      AND (rs.next_fire_at <= ${now} OR rs.queue_one_pending = true OR rs.last_fire_outcome='dispatching')
      AND (
        rs.last_fire_outcome IS DISTINCT FROM 'dispatching'
        OR rs.last_fired_at IS NULL
        OR rs.updated_at <= ${freshDispatchCutoff(now)}
        OR rs.last_fired_at <= ${freshDispatchCutoff(now)}
          AND NOT EXISTS (SELECT 1 FROM run_schedule_attempts a WHERE a.original_schedule_id=rs.id AND a.outcome='dispatching')
          AND NOT EXISTS (
          SELECT 1 FROM task_launch_intents accepted WHERE accepted.principal_kind='system'
            AND accepted.settings_snapshot->'serverExecution'->>'kind'='run_schedule'
            AND accepted.settings_snapshot->'serverExecution'->>'id'=rs.id||':'||(extract(epoch FROM rs.last_fired_at)*1000)::bigint::text
        )
      )
  `);

  return Number(rowsOf<{ cnt: number }>(result)[0]?.cnt ?? 0);
}

type StagedDecision =
  | { kind: "intent" }
  | {
      kind: "final";
      outcome:
        | "skipped_task_busy"
        | "skipped_cap"
        | "skipped_target_terminal"
        | "skipped_crashed"
        | "skipped_flagged"
        | "skipped_clarification_pending"
        | "skipped_blocked"
        | "skipped_unconfigured"
        | "catchup_queued";
    };

async function decideAndStage(
  tx: DbHandle,
  row: ClaimedScheduleRow,
  now: Date,
  opts: { advance: boolean; reservedSlots?: number },
): Promise<StagedDecision> {
  const taskRows = await tx
    .select({
      status: tasks.status,
      projectId: tasks.projectId,
      flowId: tasks.flowId,
      assignedAgentLinkId: tasks.assignedAgentLinkId,
      triageStatus: tasks.triageStatus,
    })
    .from(tasks)
    .where(eq(tasks.id, row.taskId));
  const task = taskRows[0]!;
  const latestRun = await getLatestPrimaryRun(row.taskId, tx);
  const openBlockers =
    (await getOpenRelationBlockers([row.taskId], tx)).get(row.taskId) ?? [];
  const openBlocking = await countOpenBlockingClarifications(
    row.taskId,
    tx as unknown as ReturnType<typeof getDb>,
  );
  const current = classifyTaskLaunchability(
    task,
    latestRun,
    {
      openBlockers,
    },
    { openBlocking },
  );
  // A schedule records a Flow decision. A later agent assignment cannot redirect that approval.
  const launchability = task.assignedAgentLinkId && current === "launchable" ? "unconfigured" : current;

  // Launches staged earlier in the SAME batch haven't created runs yet —
  // count them as occupied slots, or every row in the batch sees the
  // pre-batch live count and skip/queue_one overshoot the cap into Pending.
  const reservedSlots = opts.reservedSlots ?? 0;
  const capFull =
    (await countLiveRuns(tx)) + reservedSlots >= maxConcurrentRunsCap();
  const decision = decideFire({
    policy: row.overlapPolicy,
    launchability,
    capFull,
  });

  log.debug(
    {
      scheduleId: row.id,
      launchability,
      blockers: openBlockers.map((b) => `${b.key}-${b.number}`),
      capFull,
      reservedSlots,
      policy: row.overlapPolicy,
      due: row.nextFireAt.getTime() <= now.getTime(),
      catchup: row.queueOnePending,
    },
    "schedule fire inputs",
  );

  const due = row.nextFireAt.getTime() <= now.getTime();
  const advancedFireAt =
    opts.advance && due
      ? { nextFireAt: nextFireAt(row.cronExpr, row.timezone, now) }
      : {};

  const occurrence =
    row.queueOnePending && row.queuedFireAt ? row.queuedFireAt : now;

  if (decision.action === "launch") {
    await tx
      .update(runSchedules)
      .set({
        lastFireOutcome: "dispatching",
        lastFiredAt: occurrence,
        queueOnePending: false,
        queuedFireAt: null,
        updatedAt: now,
        ...advancedFireAt,
      })
      .where(eq(runSchedules.id, row.id));

    return { kind: "intent" };
  }

  if (decision.action === "catchup") {
    await tx
      .update(runSchedules)
      .set({
        lastFireOutcome: "catchup_queued",
        lastFiredAt: occurrence,
        queueOnePending: true,
        updatedAt: now,
        ...(row.queueOnePending ? {} : { queuedFireAt: now }),
        ...advancedFireAt,
      })
      .where(eq(runSchedules.id, row.id));

    return { kind: "final", outcome: "catchup_queued" };
  }

  // A terminal target can never satisfy a queued catch-up — clear the flag so
  // the row is not re-claimed every tick forever. A crashed target keeps it:
  // recover/discard unblocks the task and the catch-up then fires.
  const clearsFlag = decision.outcome === "skipped_target_terminal";

  await tx
    .update(runSchedules)
    .set({
      lastFireOutcome: decision.outcome,
      lastFiredAt: occurrence,
      updatedAt: now,
      ...(clearsFlag ? { queueOnePending: false, queuedFireAt: null } : {}),
      ...advancedFireAt,
    })
    .where(eq(runSchedules.id, row.id));

  return { kind: "final", outcome: decision.outcome };
}

async function writeFinalOutcome(
  database: DbHandle,
  scheduleId: string,
  stagedAt: Date,
  leaseAt: Date,
  fields: {
    lastFireOutcome:
      | "launched"
      | "queued_pending"
      | "launch_failed"
      | "incompatible_disabled"
      | "dispatching";
    lastRunId: string | null;
    lastFireError: string | null;
    enabled?: boolean;
    queueOnePending?: boolean;
    queuedFireAt?: Date | null;
  },
  failure?: { code: string; reason?: string },
): Promise<"pending" | void> {
  return database.transaction(async (tx) => {
    if (failure) {
      await tx.execute(
        sql`SELECT id FROM run_schedules WHERE id=${scheduleId} FOR UPDATE`,
      );
      const key = runScheduleTaskLaunchKey(scheduleId, stagedAt);
      const active =
        await tx.execute(sql`SELECT id FROM task_launch_intents WHERE principal_kind='system' AND principal_id=${"run_schedule:" + key}
        AND operation='launch' AND request_key=${key} AND (state IN ('queued','preparing','run_bound') OR (state='settled' AND run_id IS NOT NULL))`);

      if (active.rows.length) return "pending" as const;
    }
    // Reclaims preserve the native occurrence and advance its lease.
    const rows = await tx
      .update(runSchedules)
      .set({ ...fields, updatedAt: new Date() })
      .where(
        and(
          eq(runSchedules.id, scheduleId),
          eq(runSchedules.lastFireOutcome, "dispatching"),
          eq(runSchedules.lastFiredAt, stagedAt),
          eq(runSchedules.updatedAt, leaseAt),
        ),
      )
      .returning({ id: runSchedules.id });

    if (rows.length === 0) {
      log.warn({ scheduleId }, "stale dispatch result dropped");

      return;
    }
    if (fields.lastFireOutcome !== "dispatching")
      await settleScheduleAttempt(
        tx,
        scheduleId,
        stagedAt,
        fields.lastFireOutcome,
        fields.lastRunId,
        failure?.code,
        failure?.reason,
      );
  });
}

async function hasAcceptedScheduleFire(
  database: DbHandle,
  scheduleId: string,
  fireAt: Date,
): Promise<boolean> {
  const key = runScheduleTaskLaunchKey(scheduleId, fireAt);
  const found = await database.execute(
    sql`SELECT 1 FROM task_launch_intents WHERE principal_kind='system' AND principal_id=${`run_schedule:${key}`} AND operation='launch' AND request_key=${key} LIMIT 1`,
  );

  return found.rows.length > 0;
}

async function executeAcceptedScheduleLaunch(
  database: DbHandle,
  intent: LaunchIntent,
): Promise<TriggerResult> {
  const scope = await loadRunScheduleLaunchScope(
    database,
    intent.scheduleId,
    intent.stagedAt,
  );
  const key = runScheduleTaskLaunchKey(intent.scheduleId, intent.stagedAt);
  let receipt = await findServerTaskLaunch(database, scope.snapshot, key);

  if (!receipt) {
    const source = await runScheduleTaskLaunchSource(database, {
      scheduleId: intent.scheduleId,
      fireAt: intent.stagedAt,
      leaseAt: intent.leaseAt,
    });
    const request = await serverTaskLaunchRequest(database, source, {
      taskId: scope.taskId,
      runnerId: scope.runnerId ?? undefined,
    });

    receipt = await acceptServerTaskLaunch(database, source, request, key);
  }
  await dispatchTaskLaunchIntent(database, receipt.intentId);
  receipt =
    (await findServerTaskLaunch(database, scope.snapshot, key)) ?? receipt;
  if (
    ["held", "failed", "cancelled"].includes(receipt.state) ||
    (receipt.state === "settled" && !receipt.runId)
  )
    throw new MaisterError(
      "PRECONDITION",
      "Scheduled launch requires attention",
      { details: { reason: receipt.reason ?? "launch_state_changed" } },
    );
  if (!receipt.runId) {
    await writeFinalOutcome(
      database,
      intent.scheduleId,
      intent.stagedAt,
      intent.leaseAt,
      { lastFireOutcome: "dispatching", lastRunId: null, lastFireError: null },
    );

    return { outcome: "dispatching", intentId: receipt.intentId };
  }
  const [run] = await database
    .select({ status: schema.runs.status })
    .from(schema.runs)
    .where(eq(schema.runs.id, receipt.runId));

  if (!run)
    throw new MaisterError("CONFLICT", "Scheduled Run is unavailable", {
      details: { reason: "launch_state_changed" },
    });
  const outcome = run.status === "Pending" ? "queued_pending" : "launched";

  await writeFinalOutcome(
    database,
    intent.scheduleId,
    intent.stagedAt,
    intent.leaseAt,
    { lastFireOutcome: outcome, lastRunId: receipt.runId, lastFireError: null },
  );

  return { outcome, runId: receipt.runId, intentId: receipt.intentId };
}

async function executeLaunch(
  database: DbHandle,
  intent: LaunchIntent,
  launch: ScheduleLaunchFn | undefined,
  actorUserId: string | null,
): Promise<TriggerResult> {
  try {
    if (!launch) return await executeAcceptedScheduleLaunch(database, intent);
    const result = await launch(
      { taskId: intent.taskId, runnerId: intent.runnerId ?? undefined },
      { actorUserId, authorize: async () => {} },
    );
    const outcome: TriggerResult["outcome"] =
      result.status === "Pending" ? "queued_pending" : "launched";

    await writeFinalOutcome(
      database,
      intent.scheduleId,
      intent.stagedAt,
      intent.leaseAt,
      {
        lastFireOutcome:
          outcome === "queued_pending" ? "queued_pending" : "launched",
        lastRunId: result.runId,
        lastFireError: null,
      },
    );

    return {
      outcome,
      runId: result.runId,
      queuePosition: result.queuePosition,
    };
  } catch (err) {
    const code = isMaisterError(err) ? err.code : "ERROR";
    const message = err instanceof Error ? err.message : String(err);
    const reason = scheduleLaunchReason(
      isMaisterError(err) ? err.details?.reason : undefined,
    );
    const bounded = `${code}: ${reason ?? message}`.slice(0, 500);
    const incompatibility = getFlowManifestIncompatibility(err);
    const outcome: TriggerResult["outcome"] = incompatibility
      ? "incompatible_disabled"
      : "launch_failed";

    log.warn(
      {
        scheduleId: intent.scheduleId,
        errorCode: code,
        incompatibilityKind: incompatibility?.kind,
      },
      "schedule launch failed",
    );
    const settlement = await writeFinalOutcome(
      database,
      intent.scheduleId,
      intent.stagedAt,
      intent.leaseAt,
      {
        lastFireOutcome: outcome,
        lastRunId: null,
        lastFireError: bounded,
        ...(incompatibility
          ? {
              enabled: false,
              queueOnePending: false,
              queuedFireAt: null,
            }
          : {}),
      },
      { code, reason },
    );

    if (settlement === "pending") return { outcome: "dispatching" };

    return { outcome, errorCode: code, ...(reason && { reason }) };
  }
}

export async function dispatchDueSchedules(
  opts: {
    now?: Date;
    launch?: ScheduleLaunchFn;
    limit?: number;
  } = {},
): Promise<DispatchSummary> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? DISPATCH_BATCH_LIMIT;
  const launch = opts.launch;
  const database = db();

  const summary: DispatchSummary = {
    fired: 0,
    acceptedWaiting: 0,
    skippedBusy: 0,
    skippedCap: 0,
    skippedTerminal: 0,
    skippedFlagged: 0,
    skippedClarificationPending: 0,
    skippedBlocked: 0,
    skippedUnconfigured: 0,
    catchupQueued: 0,
    launchFailed: 0,
    incompatibleDisabled: 0,
    truncated: false,
  };
  const intents: LaunchIntent[] = [];

  await database.transaction(async (tx) => {
    const claimed = await claimDueScheduleRows(tx, now, limit);

    if (claimed.length === limit) {
      const total = await countClaimableSchedules(tx, now);

      summary.truncated = total > limit;
      if (summary.truncated) {
        log.warn(
          { limit, total },
          "run-schedule dispatch batch truncated; remainder stays due",
        );
      }
    }

    for (const row of claimed) {
      if (row.lastFireOutcome === "dispatching" && row.lastFiredAt) {
        const key = runScheduleTaskLaunchKey(row.id, row.lastFiredAt);
        const [attempt] = await tx
          .select()
          .from(schema.runScheduleAttempts)
          .where(
            and(
              eq(schema.runScheduleAttempts.originalScheduleId, row.id),
              eq(schema.runScheduleAttempts.occurrenceStamp, key),
            ),
          );

        if (
          attempt &&
          (attempt.scheduleRevision !== row.revision ||
            (!row.enabled && attempt.triggerKind !== "manual"))
        ) {
          await settleScheduleAttempt(
            tx,
            row.id,
            row.lastFiredAt,
            "launch_failed",
            null,
            "CONFLICT",
            "launch_source_changed",
          );
          await tx
            .update(runSchedules)
            .set({
              lastFireOutcome: "launch_failed",
              lastFireError: "CONFLICT: launch_source_changed",
              lastRunId: null,
              updatedAt: now,
            })
            .where(eq(runSchedules.id, row.id));
          summary.launchFailed++;
          continue;
        }
        if (!attempt)
          await recordScheduleAttempt(
            tx,
            row,
            row.lastFiredAt,
            "dispatching",
            "cron",
          );
        await tx
          .update(runSchedules)
          .set({ updatedAt: now })
          .where(eq(runSchedules.id, row.id));
        intents.push({
          scheduleId: row.id,
          taskId: row.taskId,
          runnerId: row.runnerId,
          stagedAt: row.lastFiredAt,
          leaseAt: now,
        });
        continue;
      }
      const stamp = nextStamp(row, now);
      const staged = await decideAndStage(tx, row, stamp, {
        advance: true,
        reservedSlots: intents.length,
      });

      const queued = row.queueOnePending && row.queuedFireAt;
      const occurrence = queued || stamp;
      const outcome = staged.kind === "intent" ? "dispatching" : staged.outcome;

      if (queued) {
        const key = runScheduleTaskLaunchKey(row.id, occurrence);
        const pending = await tx.execute(
          sql`SELECT id FROM run_schedule_attempts WHERE original_schedule_id=${row.id} AND occurrence_stamp=${key} AND outcome='catchup_queued'`,
        );
        const state =
          outcome === "dispatching" || outcome === "skipped_target_terminal"
            ? outcome
            : "catchup_queued";

        if (!pending.rows.length)
          await recordScheduleAttempt(tx, row, occurrence, state, "cron");
        else if (state !== "catchup_queued")
          await settleScheduleAttempt(tx, row.id, occurrence, state, null);
      } else await recordScheduleAttempt(tx, row, stamp, outcome, "cron");
      if (staged.kind === "intent") {
        intents.push({
          scheduleId: row.id,
          taskId: row.taskId,
          runnerId: row.runnerId,
          stagedAt: occurrence,
          leaseAt: stamp,
        });
      } else {
        switch (staged.outcome) {
          case "skipped_task_busy":
            summary.skippedBusy += 1;
            break;
          case "skipped_cap":
            summary.skippedCap += 1;
            break;
          case "skipped_target_terminal":
          case "skipped_crashed":
            summary.skippedTerminal += 1;
            break;
          case "skipped_flagged":
            summary.skippedFlagged += 1;
            break;
          case "skipped_clarification_pending":
            summary.skippedClarificationPending += 1;
            break;
          case "skipped_blocked":
            summary.skippedBlocked += 1;
            break;
          case "skipped_unconfigured":
            summary.skippedUnconfigured += 1;
            break;
          case "catchup_queued":
            summary.catchupQueued += 1;
            break;
        }
        log.info(
          { scheduleId: row.id, outcome: staged.outcome },
          "schedule fire decision",
        );
      }
    }
  });

  for (const intent of intents) {
    const result = await executeLaunch(database, intent, launch, null);

    if (result.outcome === "launch_failed") {
      summary.launchFailed += 1;
    } else if (result.outcome === "incompatible_disabled") {
      summary.incompatibleDisabled += 1;
    } else if (result.outcome === "dispatching") {
      summary.acceptedWaiting += 1;
    } else {
      summary.fired += 1;
    }
    log.info(
      {
        scheduleId: intent.scheduleId,
        outcome: result.outcome,
        runId: result.runId,
      },
      "schedule fire result",
    );
  }

  return summary;
}

function nextStamp(row: ClaimedScheduleRow, now: Date) {
  return new Date(
    Math.max(now.getTime(), (row.lastFiredAt?.getTime() ?? -1) + 1),
  );
}

type ManualFire = {
  scheduleId: string;
  projectId?: string;
  expectedRevision?: number;
  operationId?: string;
  now: Date;
};
export async function stageManualFire(tx: DbHandle, input: ManualFire) {
  const { scheduleId, now } = input;
  const result =
    await tx.execute(sql`SELECT ${CLAIM_COLUMNS} FROM run_schedules rs JOIN projects p ON p.id=rs.project_id
      WHERE rs.id=${scheduleId} AND p.archived_at IS NULL
        ${input.projectId ? sql`AND rs.project_id=${input.projectId}` : sql``}
      FOR UPDATE OF rs SKIP LOCKED`);
  const raw = rowsOf<ClaimedScheduleRow>(result)[0];

  if (!raw) throw new MaisterError("CONFLICT", "Schedule unavailable or busy");
  const row = mapClaimedRow(raw);

  assertScheduleRevision(row, input.expectedRevision);
  if (row.queueOnePending && row.queuedFireAt)
    throw new MaisterError("CONFLICT", "Catch-up already queued", {
      details: {
        reason: "schedule_dispatching",
        occurrence: runScheduleTaskLaunchKey(row.id, row.queuedFireAt),
      },
    });
  if (row.lastFireOutcome === "dispatching" && row.lastFiredAt) {
    const stamp = runScheduleTaskLaunchKey(scheduleId, row.lastFiredAt);
    const {
      rows: [attempt],
    } = await tx.execute<{ id: string }>(
      sql`SELECT id FROM run_schedule_attempts WHERE original_schedule_id=${scheduleId} AND occurrence_stamp=${stamp}`,
    );

    // A new API key cannot adopt an earlier trigger. Recovery retains its original stamp.
    if (
      !input.operationId &&
      (await hasAcceptedScheduleFire(tx, scheduleId, row.lastFiredAt))
    )
      return {
        attemptId: attempt?.id,
        final: { outcome: "dispatching" as const },
      };
    if (
      input.operationId ||
      (attempt && row.updatedAt > freshDispatchCutoff(now)) ||
      (!attempt &&
        row.lastFiredAt > freshDispatchCutoff(now) &&
        !(await hasAcceptedScheduleFire(tx, scheduleId, row.lastFiredAt)))
    )
      throw new MaisterError("CONFLICT", "Schedule dispatch in progress", {
        details: { reason: "schedule_dispatching", occurrence: stamp },
      });
    if (!attempt)
      await recordScheduleAttempt(
        tx,
        row,
        row.lastFiredAt,
        "dispatching",
        "manual",
      );
    await tx
      .update(runSchedules)
      .set({ updatedAt: now })
      .where(eq(runSchedules.id, scheduleId));

    return {
      attemptId: attempt?.id,
      intent: {
        scheduleId,
        taskId: row.taskId,
        runnerId: row.runnerId,
        stagedAt: row.lastFiredAt,
        leaseAt: now,
      },
    };
  }
  const stamp = nextStamp(row, now);
  const staged = await decideAndStage(tx, row, stamp, { advance: false });
  const attemptId = await recordScheduleAttempt(
    tx,
    row,
    stamp,
    staged.kind === "intent" ? "dispatching" : staged.outcome,
    "manual",
    input.operationId,
  );

  if (staged.kind === "final")
    return { attemptId, final: { outcome: staged.outcome } };

  return {
    attemptId,
    intent: {
      scheduleId,
      taskId: row.taskId,
      runnerId: row.runnerId,
      stagedAt: stamp,
      leaseAt: stamp,
    },
  };
}

export async function dispatchStagedFire(
  database: DbHandle,
  intent: LaunchIntent,
) {
  return executeLaunch(database, intent, undefined, null);
}

export async function dispatchScheduleNow(
  scheduleId: string,
  opts: { actorUserId: string | null; now?: Date; launch?: ScheduleLaunchFn },
): Promise<TriggerResult> {
  const database = db();
  const staged = await database.transaction((tx) =>
    stageManualFire(tx, { scheduleId, now: opts.now ?? new Date() }),
  );

  if (staged.final) return staged.final;
  const result = await executeLaunch(
    database,
    staged.intent,
    opts.launch,
    opts.actorUserId,
  );

  log.info(
    {
      scheduleId,
      outcome: result.outcome,
      runId: result.runId,
      actorUserId: opts.actorUserId,
    },
    "schedule trigger result",
  );

  return result;
}
