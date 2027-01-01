import "server-only";

import type { Db } from "@/lib/execution-host/db";

import {
  and,
  asc,
  count,
  eq,
  exists,
  gt,
  gte,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
  type SQL,
} from "drizzle-orm";
import pino from "pino";

import { runs, tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  classifyTaskLaunchability,
  getLatestPrimaryRun,
} from "@/lib/runs/launchability";
import { TERMINAL_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { getGraphOnlyCutoverFailure } from "@/lib/queries/run-cutover";
import { actorForUserId } from "@/lib/social/activity";
import { addTaskComment } from "@/lib/social/comments";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { taskAttachmentCapacityAvailableSql } from "@/lib/scheduler/attachment-capacity";
import { priorityWeightSql } from "@/lib/tasks/admission-selector";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import { type TaskPriority } from "@/lib/tasks/criticality";
import { primaryExecutionRunSql } from "@/lib/tasks/primary-execution";
import { resolveEdgeDrain } from "@/lib/tasks/queue-settings";
import {
  automaticAgentTargetEligibilityPredicate,
  automaticFlowTargetEligibilityPredicate,
  automaticTaskQualificationAdmittedPredicate,
  unusedAutomaticRequestPredicate,
} from "@/lib/tasks/qualification-predicates";

const log = pino({
  name: "c2-eligibility",
  level: process.env.LOG_LEVEL ?? "info",
});

// ADR-121 §4.4 (F2/DRY): the C2 (fresh-Backlog-task) eligibility primitives are
// shared by BOTH consumers of the admission funnel — the 60s poll backstop
// (`auto-launch-triaged`) and the slot-free gate (`promoteNextPending`). Neither
// re-implements candidate selection, the failure cap, the backoff window, or the
// live-auto count: priority order, the reserve/maxInFlightAuto guards, pause, and
// the failure budget all resolve identically on both paths.

// ADR-112 (level-triggered + cap): a triaged+auto flow that keeps FAILING must not
// relaunch forever. After MAX_AUTO_LAUNCH_ATTEMPTS failed flow runs either C2
// consumer atomically HOLDS the task; after a failure it waits an
// exponentially-growing backoff window before the next attempt.
export const MAX_AUTO_LAUNCH_ATTEMPTS = 3;
export const AUTO_LAUNCH_BACKOFF_BASE_SECONDS = 60;

export type C2CandidateRow = {
  taskId: string;
  projectId: string;
  status: "Backlog" | "InFlight" | "Done" | "Abandoned";
  flowId: string | null;
  assignedAgentLinkId: string | null;
  targetRevision: number;
  currentQualificationId: string | null;
  attemptNumber: number;
  queueClaimGeneration: number;
  triageStatus: "triaged" | "flagged" | null;
  launchArmedAt: Date | null;
  priority: TaskPriority | null;
  createdAt: Date;
};

export type LoadC2CandidatesOptions = Readonly<{
  /**
   * F17: push SQL-expressible edge-drain, project maxInFlightAuto, attachment
   * capacity, and live-primary-run exclusions before LIMIT so saturated queues
   * never truncate schedulable candidates on another attachment/project.
   */
  filterSchedulableCapacity?: boolean;
  limit?: number;
}>;

// The C2 candidate query: triaged + launch_mode='auto' + (flow OR explicitly
// authorized automatic agent attachment) + NOT paused tasks, DISJOINT from the
// orchestrator as-plan source (no delegation_spec at all, not a parent_of child).
// Ordered by the criticality dictionary (weight DESC) then FIFO (created_at ASC)
// so the most critical eligible Backlog task drains first.
export async function loadC2CandidateRows(
  db: Pick<Db, "select">,
  pool?: "flow" | "agent",
  options?: LoadC2CandidatesOptions,
): Promise<C2CandidateRow[]> {
  const targetCondition =
    pool === "flow"
      ? automaticFlowTargetEligibilityPredicate()
      : pool === "agent"
        ? automaticAgentTargetEligibilityPredicate()
        : sql`(${automaticFlowTargetEligibilityPredicate()} OR ${automaticAgentTargetEligibilityPredicate()})`;

  const schedulableFilters: SQL[] = [];

  if (options?.filterSchedulableCapacity) {
    const defaultEdgeDrain = resolveEdgeDrain({});
    const terminalStatuses = sql.join(
      TERMINAL_RUN_STATUSES.map((status) => sql`${status}`),
      sql`, `,
    );

    schedulableFilters.push(
      sql`EXISTS (
        SELECT 1 FROM projects p_cap
        WHERE p_cap.id = ${tasks.projectId}
          AND p_cap.archived_at IS NULL
          AND coalesce((p_cap.task_queue_settings->>'edgeDrain')::boolean, ${defaultEdgeDrain}) IS TRUE
          AND (
            p_cap.task_queue_settings->>'maxInFlightAuto' IS NULL
            OR ${automaticProjectFootprintSql(sql`${tasks.projectId}`)} < (p_cap.task_queue_settings->>'maxInFlightAuto')::bigint
          )
      )`,
      taskAttachmentCapacityAvailableSql(
        tasks.projectId,
        tasks.assignedAgentLinkId,
      ),
      sql`NOT EXISTS (
        SELECT 1 FROM runs live_primary
        WHERE live_primary.task_id = ${tasks.id}
          AND ${primaryExecutionRunSql("live_primary")}
          AND live_primary.status NOT IN (${terminalStatuses})
      )`,
      // Push relation blockers, open blocking clarifications, and transient
      // failure backoff (1..2 failures; preserving >= 3 for give-up) before LIMIT 50.
      sql`NOT EXISTS (
        SELECT 1 FROM task_relations tr_block
        JOIN tasks blocker ON blocker.id = tr_block.from_task_id
        WHERE tr_block.to_task_id = ${tasks.id}
          AND tr_block.kind = 'blocks'
          AND blocker.status IN ('Backlog', 'InFlight')
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM task_relations tr_dep
        JOIN tasks blocker ON blocker.id = tr_dep.to_task_id
        WHERE tr_dep.from_task_id = ${tasks.id}
          AND (
            (tr_dep.kind = 'depends_on' AND blocker.status IN ('Backlog', 'InFlight'))
            OR (tr_dep.kind = 'requires' AND blocker.status <> 'Done')
          )
      )`,
      sql`NOT EXISTS (
        SELECT 1 FROM task_clarifications tc
        WHERE tc.task_id = ${tasks.id}
          AND tc.origin_kind = 'user'
          AND tc.status = 'open'
          AND tc.blocking = true
      )`,
      sql`NOT EXISTS (
        SELECT 1
        FROM (
          SELECT
            (
              SELECT count(*)::int
              FROM runs failed_run
              WHERE failed_run.task_id = ${tasks.id}
                AND ${primaryExecutionRunSql("failed_run")}
                AND failed_run.status IN ('Failed', 'Abandoned')
                AND (${tasks.launchArmedAt} IS NULL OR failed_run.started_at >= ${tasks.launchArmedAt})
            ) AS failures,
            (
              SELECT latest_primary.ended_at
              FROM runs latest_primary
              WHERE latest_primary.task_id = ${tasks.id}
                AND ((latest_primary.execution_role = 'primary' AND latest_primary.primary_attempt_number IS NOT NULL)
                  OR (latest_primary.execution_role IS NULL AND latest_primary.run_kind = 'flow'))
              ORDER BY
                CASE WHEN latest_primary.execution_role = 'primary' AND latest_primary.primary_attempt_number IS NOT NULL THEN 0 ELSE 1 END,
                latest_primary.primary_attempt_number DESC NULLS LAST,
                latest_primary.started_at DESC,
                latest_primary.id DESC
              LIMIT 1
            ) AS latest_ended_at
        ) backoff
        WHERE backoff.failures BETWEEN 1 AND ${MAX_AUTO_LAUNCH_ATTEMPTS - 1}
          AND backoff.latest_ended_at IS NOT NULL
          AND clock_timestamp() < backoff.latest_ended_at + make_interval(secs => ${AUTO_LAUNCH_BACKOFF_BASE_SECONDS} * power(2, backoff.failures - 1))
      )`,
    );
  }

  const baseQuery = db
    .select({
      taskId: tasks.id,
      projectId: tasks.projectId,
      status: tasks.status,
      flowId: tasks.flowId,
      assignedAgentLinkId: tasks.assignedAgentLinkId,
      targetRevision: tasks.targetRevision,
      currentQualificationId: tasks.currentQualificationId,
      attemptNumber: tasks.attemptNumber,
      queueClaimGeneration: tasks.queueClaimGeneration,
      triageStatus: tasks.triageStatus,
      launchArmedAt: tasks.launchArmedAt,
      priority: tasks.priority,
      createdAt: tasks.createdAt,
    })
    .from(tasks)
    .where(
      and(
        inArray(tasks.status, ["Backlog", "InFlight"]),
        automaticTaskQualificationAdmittedPredicate(),
        sql`NOT EXISTS(SELECT 1 FROM task_launch_intents intent WHERE intent.task_id=${tasks.id} AND intent.reservation_lane='ordinary' AND intent.state IN ('queued','preparing','run_bound','held'))`,
        unusedAutomaticRequestPredicate(),
        sql`NOT EXISTS(SELECT 1 FROM task_launch_requests request WHERE request.task_id=${tasks.id}
          AND request.policy_version=2 AND request.reservation_lane='ordinary' AND request.state IN ('pending_source','held'))`,
        eq(tasks.triageStatus, "triaged"),
        eq(tasks.launchMode, "auto"),
        // The persisted intent is authoritative even if an old or racing
        // triage writer left an auto arm on a librarian-created task.
        sql`(${tasks.launchIntent} IS NULL OR ${tasks.launchIntent} = 'triage_then_launch')`,
        // ADR-121 (INV-10): a paused task is never auto-admitted (C2) or polled.
        eq(tasks.queuePaused, false),
        // An outstanding admission claim means another admitter owns the task
        // right now, before its run row exists. Neither consumer may select it:
        // a later gate admission would otherwise CAS after the claimer cleared
        // its claim (the AC-F1-claim double launch), and the poll's launchRun
        // would refuse on the claimer's worktree (PRECONDITION) and give up a
        // task whose launch is fine.
        isNull(tasks.queueClaimedAt),
        // Flow or explicitly authorized automatic direct-agent target.
        targetCondition,
        // DISJOINT from auto_launch_run_plan: an as-plan task carries a
        // delegation_spec (agent OR flow target — ADR-163), a triaged-enqueue
        // task never does. Never sniff a field inside the spec: a flow spec has
        // no agentId and would leak into this source.
        sql`${tasks.delegationSpec} IS NULL`,
        // Belt for disjointness: never a parent_of child of an orchestrator.
        // ADR-155: scoped to a SAME-PROJECT parent, because that is exactly the
        // set auto_launch_run_plan owns. A cross-project parent_of edge is a
        // human coordination link the auto-DAG deliberately skips, so excluding
        // it here too would leave the task owned by neither admitter.
        sql`NOT EXISTS (
          SELECT 1 FROM task_relations tr
          JOIN tasks parent_task ON parent_task.id = tr.from_task_id
          WHERE tr.to_task_id = ${tasks.id} AND tr.kind = 'parent_of'
            AND parent_task.project_id = ${tasks.projectId}
        )`,
        ...schedulableFilters,
      ),
    )
    .orderBy(
      sql`${priorityWeightSql(tasks.priority)} desc`,
      asc(tasks.createdAt),
    );

  return options?.limit !== undefined
    ? baseQuery.limit(options.limit)
    : baseQuery;
}

// ADR-121 (F1/Codex-2) / ADR-255 (P5/DAR-08): pool-scoped count of outstanding
// C2 admission claims (`tasks.queue_claimed_at IS NOT NULL`). Scoping by pool
// prevents Flow claims from starving the agent pool and vice versa, including
// peer-head comparisons.
export async function countOutstandingC2Claims(
  db: Db,
  pool?: "flow" | "agent",
): Promise<number> {
  const poolCondition =
    pool === "flow"
      ? and(isNotNull(tasks.flowId), isNull(tasks.assignedAgentLinkId))
      : pool === "agent"
        ? and(isNotNull(tasks.assignedAgentLinkId), isNull(tasks.flowId))
        : undefined;
  const rows = await db
    .select({ n: count() })
    .from(tasks)
    .where(and(isNotNull(tasks.queueClaimedAt), poolCondition));

  return Number(rows[0]?.n ?? 0);
}

function primaryExecutionRunCondition(): SQL {
  return sql`(${runs.executionRole} = 'primary' OR (${runs.executionRole} IS NULL AND ${runs.runKind} = 'flow'))`;
}

function taskPrimaryRuns(db: Db, taskId: string, condition?: SQL) {
  return db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.taskId, taskId), primaryExecutionRunCondition(), condition));
}

// The one definition of a LIVE primary run, shared by the eligibility read and the
// admission claim CAS so the two can never drift apart.
function liveFlowRunCondition(): SQL {
  return notInArray(runs.status, [...TERMINAL_RUN_STATUSES]);
}

// True when the task already has a NON-terminal primary run (Flow or assigned agent).
export async function hasLiveFlowRun(db: Db, taskId: string): Promise<boolean> {
  const rows = await taskPrimaryRuns(db, taskId, liveFlowRunCondition()).limit(1);

  return rows.length > 0;
}

// The claim-time re-check of an `eligible` verdict, for a CAS that runs after the
// verdict's reads. Admitters that hold no claim — the poll backstop, a manual
// Launch, a crash recover — run outside the scheduler lock, so a primary run can
// land in between: a live one, or one started after the latest run the verdict
// saw, whatever its status — the verdict's failure cap and backoff never counted
// it. `null` means the verdict saw no primary run, so any primary run is unseen.
export function unseenOrLiveFlowRunExists(
  db: Db,
  taskId: string,
  latestFlowRunStartedAt: Date | null,
): SQL {
  return exists(
    taskPrimaryRuns(
      db,
      taskId,
      latestFlowRunStartedAt === null
        ? undefined
        : or(
            liveFlowRunCondition(),
            gt(runs.startedAt, latestFlowRunStartedAt),
          ),
    ),
  );
}

// Count of FAILED primary-run attempts (Failed/Abandoned) for the task, SCOPED to
// the current enqueue intent (>= launch_armed_at). Crashed is held for human
// recover and never relaunched, so it does not count. armedAt null (legacy) → count all.
export async function countFailedFlowRuns(
  db: Db,
  taskId: string,
  armedAt: Date | null,
): Promise<number> {
  const rows = await db
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.taskId, taskId),
        primaryExecutionRunCondition(),
        inArray(runs.status, ["Failed", "Abandoned"]),
        ...(armedAt ? [gte(runs.startedAt, armedAt)] : []),
      ),
    );

  return rows.length;
}

// ADR-121 (INV-9, F1) / ADR-255 (P5/DAR-08): combined automatic project
// footprint = nonterminal funnel-admitted Flow AND direct-agent primary runs
// (queue_admitted_at NOT NULL, excluding delegated children with parent_run_id
// and source-owned serverExecution work) PLUS outstanding C2 claims not yet
// transferred to a preparing/bound intent or live run PLUS preparing automatic
// drain intents. Counts each task claim once across reservation transfer.
/** The automatic footprint shared by counters and pre-LIMIT scheduler eligibility. */
export function automaticProjectFootprintSql(projectId: string | SQL): SQL {
  const terminal = sql.join(
    TERMINAL_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );

  return sql`((SELECT count(*) FROM runs auto_run WHERE auto_run.project_id=${projectId}
    AND auto_run.run_kind IN ('flow','agent')
    AND auto_run.parent_run_id IS NULL
    AND auto_run.queue_admitted_at IS NOT NULL
    AND auto_run.status NOT IN (${terminal})
    AND (auto_run.task_launch_intent_id IS NULL OR EXISTS(SELECT 1 FROM task_launch_intents linked
      WHERE linked.id=auto_run.task_launch_intent_id
        AND NOT linked.settings_snapshot ? 'serverExecution'
        AND (linked.state IN ('preparing','run_bound') OR linked.dispatch_committed_at IS NOT NULL))))
    +(SELECT count(*) FROM tasks claimed WHERE claimed.project_id=${projectId}
      AND claimed.queue_claimed_at IS NOT NULL
      AND NOT EXISTS (
        SELECT 1 FROM task_launch_intents active_intent
        WHERE active_intent.task_id = claimed.id
          AND active_intent.basis->>'kind' = 'automatic'
          AND NOT active_intent.settings_snapshot ? 'serverExecution'
          AND active_intent.state IN ('preparing','run_bound')
          AND active_intent.preparation_identity IS NOT NULL
      )
      AND NOT EXISTS (
        SELECT 1 FROM runs active_auto
        WHERE active_auto.task_id = claimed.id
          AND active_auto.run_kind IN ('flow','agent')
          AND active_auto.parent_run_id IS NULL
          AND active_auto.queue_admitted_at IS NOT NULL
          AND active_auto.status NOT IN (${terminal})
      ))
    +(SELECT count(*) FROM task_launch_intents preparing WHERE preparing.project_id=${projectId}
      AND preparing.basis->>'kind'='automatic'
      AND NOT preparing.settings_snapshot ? 'serverExecution'
      AND (preparing.settings_snapshot->>'kind'='flow'
        OR (preparing.settings_snapshot->>'kind'='agent' AND preparing.execution_witness->>'role'='primary'))
      AND preparing.state='preparing'
      AND preparing.run_id IS NULL
      AND preparing.preparation_identity IS NOT NULL))`;
}

export async function countLiveAutoFlowRuns(
  db: Db,
  projectId: string,
): Promise<number> {
  const result = await db.execute(
    sql`SELECT ${automaticProjectFootprintSql(projectId)}::integer AS n`,
  );

  return Number(result.rows[0]?.n ?? 0);
}

// True when a failed candidate is still inside its exponentially-growing backoff
// window (transient — the intent stays auto, the next tick retries past the window).
export function isWithinFailureBackoff(
  failures: number,
  latestEndedAt: Date | null | undefined,
  nowMs: number,
): boolean {
  if (failures <= 0 || !latestEndedAt) return false;
  const backoffMs =
    AUTO_LAUNCH_BACKOFF_BASE_SECONDS * 2 ** (failures - 1) * 1000;

  return nowMs < latestEndedAt.getTime() + backoffMs;
}

export type C2GiveUp = {
  reason: string;
  detail: string;
};

export type C2Eligibility =
  // `latestFlowRunStartedAt` fingerprints the flow runs the verdict counted, for
  // `unseenOrLiveFlowRunExists` at claim time.
  | { kind: "eligible"; latestFlowRunStartedAt: Date | null }
  | { kind: "skip" }
  | ({ kind: "give-up" } & C2GiveUp);

// The per-candidate C2 eligibility verdict shared by both consumers. Applies, in
// order: the live-flow-run guard, launchability (incl. open relation blockers), a
// latest-run D2 cutover hold, the failure-attempt cap (→ give-up), and the failure
// backoff (→ skip). It does NOT apply the capacity guards (reserve /
// maxInFlightAuto / edgeDrain) — those are stateful per-admission and resolved by
// each consumer in its own loop.
export async function evaluateC2Candidate(
  db: Db,
  candidate: C2CandidateRow,
  nowMs: number,
): Promise<C2Eligibility> {
  if (await hasLiveFlowRun(db, candidate.taskId)) {
    return { kind: "skip" };
  }

  const latestRun = await getLatestPrimaryRun(candidate.taskId, db);
  const openBlockers =
    (await getOpenRelationBlockers([candidate.taskId], db)).get(
      candidate.taskId,
    ) ?? [];
  const openBlocking = await countOpenBlockingClarifications(
    candidate.taskId,
    db,
  );
  const launchability = classifyTaskLaunchability(
    {
      status: candidate.status,
      flowId: candidate.flowId,
      assignedAgentLinkId: candidate.assignedAgentLinkId,
      triageStatus: candidate.triageStatus,
    },
    latestRun,
    { openBlockers },
    { openBlocking },
  );

  if (launchability !== "launchable") {
    return { kind: "skip" };
  }

  const cutoverFailure = latestRun
    ? await getGraphOnlyCutoverFailure(db, latestRun.id)
    : null;

  // A D2 failure is a historical engine cut-over, not an ordinary retryable run
  // failure. A fresh human re-triage writes launch_armed_at after the recorded
  // event, deliberately creating a new intent that may launch normally.
  if (
    cutoverFailure &&
    (candidate.launchArmedAt === null ||
      candidate.launchArmedAt.getTime() <= cutoverFailure.occurredAt.getTime())
  ) {
    return {
      kind: "give-up",
      reason: "auto_launch_graph_only_cutover",
      detail:
        "latest Flow run was terminalized by the engine 3.0.0 graph-only cut-over; re-triage after updating the Flow to retry",
    };
  }

  const failures = await countFailedFlowRuns(
    db,
    candidate.taskId,
    candidate.launchArmedAt,
  );

  if (failures >= MAX_AUTO_LAUNCH_ATTEMPTS) {
    return {
      kind: "give-up",
      reason: "auto_launch_attempts_exhausted",
      detail: `${failures} primary runs failed since this enqueue was armed`,
    };
  }

  if (isWithinFailureBackoff(failures, latestRun?.endedAt ?? null, nowMs)) {
    return { kind: "skip" };
  }

  return {
    kind: "eligible",
    latestFlowRunStartedAt: latestRun?.startedAt ?? null,
  };
}

// A terminal, non-retryable launchRun refusal HOLDS the task (give-up), never
// loops: PRECONDITION (flow disabled/untrusted, no enabled revision, branch taken)
// or CONFIG (structurally unlaunchable revision). EXECUTOR_UNAVAILABLE is transient
// and CONFLICT is an idempotency race — both stay 'auto'/re-eligible for retry.
export function isTerminalLaunchRefusal(err: unknown): boolean {
  if (
    isMaisterError(err) &&
    typeof err.details?.reason === "string" &&
    (err.details.reason.startsWith("qualification_") ||
      err.details.reason === "launch_automation_not_armed" ||
      err.details.reason === "queue_paused" ||
      err.details.reason === "clarification_pending" ||
      err.details.reason === "blocked" ||
      err.details.reason === "automatic_participation_unavailable" ||
      err.details.reason === "launch_runner_unavailable" ||
      err.details.reason === "launch_source_host_unavailable" ||
      (err.details.reason === "target_ineligible" &&
        Array.isArray(err.details.blockers) && err.details.blockers.length > 0 &&
        err.details.blockers.every((blocker) =>
          blocker === "host_unavailable" || blocker === "runner_unavailable")) ||
      err.details.reason === "execution_host_unavailable" ||
      err.details.reason === "runner_unavailable" ||
      err.details.reason === "agent_runner_unavailable")
  )
    return false;

  return (
    isMaisterError(err) &&
    (err.code === "PRECONDITION" || err.code === "CONFIG")
  );
}

export type C2ClaimGuard = Readonly<{
  generation: number;
  claimedAt: Date;
  launchArmedAt: Date | null;
  targetRevision: number;
  flowId: string | null;
  assignedAgentLinkId: string | null;
}>;

// ADR-121 F1 / ADR-255 (P5/EDGE-DAR-03): clear the two-phase C2 claim fenced
// by claim generation, claim timestamp, arm, and target identity so a delayed
// cleanup after release+replacement on the same task ID can never erase the
// newer live claim. Returns true iff the matching claim was cleared.
export async function clearC2Claim(
  db: Db,
  taskId: string,
  guard?: C2ClaimGuard,
): Promise<boolean> {
  const conditions = [eq(tasks.id, taskId), isNotNull(tasks.queueClaimedAt)];

  if (guard) {
    conditions.push(
      eq(tasks.queueClaimGeneration, guard.generation),
      eq(tasks.queueClaimedAt, guard.claimedAt),
      eq(tasks.targetRevision, guard.targetRevision),
      guard.launchArmedAt
        ? eq(tasks.launchArmedAt, guard.launchArmedAt)
        : isNull(tasks.launchArmedAt),
      guard.flowId !== null
        ? eq(tasks.flowId, guard.flowId)
        : isNull(tasks.flowId),
      guard.assignedAgentLinkId !== null
        ? eq(tasks.assignedAgentLinkId, guard.assignedAgentLinkId)
        : isNull(tasks.assignedAgentLinkId),
    );
  }

  const cleared = await db
    .update(tasks)
    .set({ queueClaimedAt: null })
    .where(and(...conditions))
    .returning({ id: tasks.id });

  if (guard && cleared.length === 0) {
    log.debug(
      {
        taskId,
        generation: guard.generation,
        targetRevision: guard.targetRevision,
      },
      "c2 claim clear skipped — claim generation or arm/target replaced",
    );
  }

  return cleared.length > 0;
}

// ADR-112 give-up (no-silent-stall): a triaged+auto task the funnel can never
// successfully launch must not loop. Shared by the poll backstop AND the slot-free
// gate (a terminal PRECONDITION/CONFIG never creates a Failed run, so the
// failure-cap path alone cannot catch it — the gate must give up too). HOLDS the
// task for a human in ONE transaction (clears launch_mode, flags, posts a system
// comment). The write is a CAS over the selected (triaged, auto, flow) tuple: a
// concurrent external change makes the give-up stale → writes nothing, returns
// false (the caller counts it as skipped, not gaveUp).
export async function giveUpC2Task(
  db: Db,
  candidate: C2CandidateRow,
  opts: C2GiveUp,
  claim?: C2ClaimGuard,
): Promise<boolean> {
  const held = await db.transaction((tx: Db) =>
    giveUpC2TaskInTransaction(tx, candidate, opts, claim),
  );

  if (!held) {
    log.info(
      { taskId: candidate.taskId, reason: opts.reason },
      "c2 give-up skipped — task changed since selection",
    );

    return false;
  }

  log.warn(
    { taskId: candidate.taskId, reason: opts.reason },
    "c2 gave up — flagged + commented",
  );

  return true;
}

// The slot-free gate already owns the scheduler transaction and advisory lock.
// Reusing this mutation avoids a nested transaction while preserving the exact
// same CAS + comment behavior as the poll backstop.
export async function giveUpC2TaskInTransaction(
  tx: Db,
  candidate: C2CandidateRow,
  opts: C2GiveUp,
  claim?: C2ClaimGuard,
): Promise<boolean> {
  // A task without either a Flow or an assigned agent attachment cannot match the selected auto-launch tuple.
  if (candidate.flowId === null && !candidate.assignedAgentLinkId) return false;
  const targetMatch =
    candidate.flowId !== null
      ? [eq(tasks.flowId, candidate.flowId), isNull(tasks.assignedAgentLinkId)]
      : [
          isNull(tasks.flowId),
          eq(tasks.assignedAgentLinkId, candidate.assignedAgentLinkId!),
        ];
  const rows = await tx
    .update(tasks)
    .set({
      launchMode: null,
      queueClaimedAt: null,
      triageStatus: "flagged",
      triageFlagOrigin: "dispatch_failure",
      revision: sql`${tasks.revision}+1`,
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(tasks.id, candidate.taskId),
        eq(tasks.projectId, candidate.projectId),
        eq(tasks.triageStatus, "triaged"),
        eq(tasks.launchMode, "auto"),
        eq(tasks.queueClaimGeneration, claim?.generation ?? candidate.queueClaimGeneration),
        claim ? eq(tasks.queueClaimedAt, claim.claimedAt) : isNull(tasks.queueClaimedAt),
        eq(tasks.targetRevision, candidate.targetRevision),
        eq(tasks.attemptNumber, candidate.attemptNumber),
        candidate.currentQualificationId
          ? eq(tasks.currentQualificationId, candidate.currentQualificationId)
          : isNull(tasks.currentQualificationId),
        unusedAutomaticRequestPredicate(),
        ...targetMatch,
        ...(candidate.launchArmedAt
          ? [eq(tasks.launchArmedAt, candidate.launchArmedAt)]
          : [isNull(tasks.launchArmedAt)]),
      ),
    )
    .returning({ id: tasks.id });

  if (rows.length === 0) return false;

  await addTaskComment(
    {
      taskId: candidate.taskId,
      body: `Auto-launch gave up (${opts.reason}): ${opts.detail}. This task is now flagged for review — clear the flag or re-send it to triage to retry.`,
      actor: actorForUserId(null),
      activityPayloadExtra: { reason: opts.reason, detail: opts.detail },
    },
    tx,
  );

  return true;
}
