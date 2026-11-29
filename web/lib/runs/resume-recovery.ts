import "server-only";

import {
  and,
  desc,
  eq,
  gt,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import pino from "pino";

import { scheduleResumedSessionDrive } from "./resume-driver";
import { rollbackResumedRun } from "./state-transitions";

import { loadCurrentFlowNodeQuestionSession } from "@/lib/execution-host/flow-question-source";
import {
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  HUMAN_REWORK_ACTION_SOURCE,
} from "@/lib/flows/graph/attempt-decisions";
import { hasFlowPermissionResume } from "@/lib/flows/graph/permission-resume";
import { getDb } from "@/lib/db/client";
import { loadActiveRunSessionsByRunId } from "@/lib/runs/active-run-session";
import * as schemaModule from "@/lib/db/schema";
import { type SupervisorSessionRecord } from "@/lib/execution-host";
import {
  createExecutionHosts,
  type ExecutionHosts,
} from "@/lib/execution-host";

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  executionAssignments,
  executionCommands,
  gateResults,
  hitlRequests,
  nodeAttempts,
  runs,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

const log = pino({
  name: "resume-recovery",
  level: process.env.LOG_LEVEL ?? "info",
});

// M8 Codex review fix #2: startup-recovery sweep.
//
// The /respond idle branch claims the operator's response durably
// (hitl_requests.response set, respondedAt null), transitions the run
// NeedsInputIdle → NeedsInput, spawns a fresh supervisor session, and
// returns 202 — but the driver that actually delivers the intent is
// only scheduled via queueMicrotask (`scheduleResumedSessionDrive`).
// If the Next.js process restarts between the 202 response and the
// microtask attaching, the durable DB state is left as `NeedsInput
// AND latest hitl_requests.response IS NOT NULL AND respondedAt IS NULL`
// with no one reading the supervisor's SSE stream.
//
// This sweep runs ONCE per process boot, BEFORE the keep-alive sweeper
// starts triggering new checkpoints. For each "claimed-but-undelivered"
// row:
//   - Live supervisor session → re-schedule the driver (it owns the
//     pickup and auto-deliver).
//   - Supervisor session gone → atomic rollback to NeedsInputIdle so
//     the operator's same-payload retry can succeed via the normal
//     /respond path. The hitl_requests.response stays in place — it's
//     still the operator's intent.
//   - Supervisor transient 5xx → skip this tick; the keep-alive
//     sweeper's TTL Pass 2 is the long-term safety net.

const PER_PASS_CONCURRENCY = 4;

type RecoveryCandidate = {
  runId: string;
  acpSessionId: string;
  stepId: string;
  hitlRequestId: string;
  flowNodeQuestion: boolean;
};

async function fetchCandidates(db: Db): Promise<RecoveryCandidate[]> {
  // SELECT every NeedsInput row that has at least one hitl_requests row
  // where response IS NOT NULL AND respondedAt IS NULL (claimed but not
  // delivered). The web tier currently has at most one open intent per
  // run by construction (one HITL per current step), but ORDER BY
  // createdAt DESC + LIMIT 1 in the per-row sub-query is the safe
  // pattern.
  //
  // M11b (ADR-030 invariant 1): the status filter is `NeedsInput`, so a
  // `HumanWorking` run is NEVER a candidate here — it is session-less by
  // design yet holds a worktree, and must survive a restart without being
  // classified `Crashed`. The exclusion is by construction; the
  // takeover-return stranded-`Running` recovery is a SEPARATE sweep
  // (runTakeoverReturnRecoverySweep) that re-dispatches rather than crashes.
  const rows: Array<{
    id: string;
    currentStepId: string | null;
  }> = await db
    .select({
      id: runs.id,
      currentStepId: runs.currentStepId,
    })
    .from(runs)
    .where(eq(runs.status, "NeedsInput"));

  // M42 (ADR-114): the checkpoint resume handle lives on the run's ACTIVE
  // session — only a run whose active session still holds an acp handle is a
  // resume candidate (replaces the run-level `isNotNull(runs.acpSessionId)`).
  const activeByRun = await loadActiveRunSessionsByRunId(
    db,
    rows.map((row) => row.id),
  );
  const candidates: RecoveryCandidate[] = [];

  for (const row of rows) {
    const acpSessionId = activeByRun.get(row.id)?.acpSessionId ?? null;

    if (!acpSessionId) continue;

    const hitlRows: Array<{
      id: string;
      stepId: string;
      flowNodeAttemptId: string | null;
    }> = await db
      .select({
        id: hitlRequests.id,
        stepId: hitlRequests.stepId,
        flowNodeAttemptId: hitlRequests.flowNodeAttemptId,
      })
      .from(hitlRequests)
      .where(
        and(
          eq(hitlRequests.runId, row.id),
          sql`(${hitlRequests.flowNodeAttemptId} IS NULL OR ${hitlRequests.stepId}=${row.currentStepId})`,
          isNotNull(hitlRequests.response),
          isNull(hitlRequests.respondedAt),
        ),
      )
      .orderBy(desc(hitlRequests.createdAt))
      .limit(1);

    const hitl = hitlRows[0];

    if (!hitl) continue;

    candidates.push({
      runId: row.id,
      acpSessionId,
      stepId: hitl.stepId,
      hitlRequestId: hitl.id,
      flowNodeQuestion: !!hitl.flowNodeAttemptId,
    });
  }

  return candidates;
}

async function loadSupervisorSessionMap(
  hosts: ExecutionHosts,
  runIds: readonly string[],
): Promise<
  | {
      ok: true;
      map: Map<string, SupervisorSessionRecord>;
    }
  | { ok: false; reason: string }
> {
  try {
    const records: SupervisorSessionRecord[] = [];

    for (const runId of new Set(runIds))
      records.push(...(await hosts.inventoryForRun(runId)));
    const map = new Map<string, SupervisorSessionRecord>();

    for (const rec of records) {
      if (rec.status === "live" && rec.acpSessionId) {
        map.set(rec.acpSessionId, rec);
      }
    }

    return { ok: true, map };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);

    return { ok: false, reason: msg };
  }
}

async function runWithConcurrency<T>(
  items: ReadonlyArray<T>,
  limit: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let cursor = 0;
  const workers: Promise<void>[] = [];

  async function worker(): Promise<void> {
    while (true) {
      const idx = cursor++;

      if (idx >= items.length) return;
      await fn(items[idx]);
    }
  }

  for (let i = 0; i < Math.min(limit, items.length); i++) {
    workers.push(worker());
  }
  await Promise.all(workers);
}

export type ResumeRecoverySweepResult = {
  candidatesFound: number;
  rescheduled: number;
  rolledBack: number;
  skipped: number;
};

export type ResumeRecoverySweepOptions = {
  db?: Db;
  executionHosts?: ExecutionHosts;
  // Override for tests — by default lists the local execution host's sessions.
  loadSessions?: () => ReturnType<typeof loadSupervisorSessionMap>;
  scheduleDriver?: typeof scheduleResumedSessionDrive;
};

export async function runResumeRecoverySweep(
  opts: ResumeRecoverySweepOptions = {},
): Promise<ResumeRecoverySweepResult> {
  const db = opts.db ?? getDb();
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const scheduleDriver = opts.scheduleDriver ?? scheduleResumedSessionDrive;

  const candidates = await fetchCandidates(db);
  const loadSessions: (
    runId: string,
  ) => ReturnType<typeof loadSupervisorSessionMap> =
    opts.loadSessions ?? ((runId) => loadSupervisorSessionMap(hosts, [runId]));

  if (candidates.length === 0) {
    log.info({}, "resume-recovery sweep: no claimed-but-undelivered rows");

    return {
      candidatesFound: 0,
      rescheduled: 0,
      rolledBack: 0,
      skipped: 0,
    };
  }

  log.info(
    { candidates: candidates.length },
    "resume-recovery sweep: claimed-but-undelivered rows found",
  );

  let rescheduled = 0;
  let rolledBack = 0;
  let skipped = 0;

  await runWithConcurrency(candidates, PER_PASS_CONCURRENCY, async (cand) => {
    if (cand.flowNodeQuestion) {
      const current = await loadCurrentFlowNodeQuestionSession(db, cand.runId);

      if (!current?.acpSessionId) {
        skipped++;

        return;
      }
      scheduleDriver({
        runId: cand.runId,
        supervisorSessionId: null,
        acpSessionId: current.acpSessionId,
        stepId: cand.stepId,
        db,
        executionHosts: hosts,
      });
      rescheduled++;

      return;
    }
    const sessionLoad = await loadSessions(cand.runId);

    if (!sessionLoad.ok) {
      skipped += 1;
      log.warn(
        { runId: cand.runId, reason: sessionLoad.reason },
        "resume recovery: process inventory unproven; retaining this run",
      );

      return;
    }
    if (await hasFlowPermissionResume(db, cand.runId)) {
      scheduleDriver({
        runId: cand.runId,
        supervisorSessionId: null,
        acpSessionId: cand.acpSessionId,
        stepId: cand.stepId,
        db,
        executionHosts: hosts,
      });
      rescheduled += 1;

      return;
    }
    const live = sessionLoad.map.get(cand.acpSessionId);

    if (live) {
      // Re-attach the driver to the live supervisor session.
      const driveId = scheduleDriver({
        runId: cand.runId,
        supervisorSessionId: live.sessionId,
        acpSessionId: cand.acpSessionId,
        stepId: cand.stepId,
        db,
        executionHosts: hosts,
      });

      rescheduled += 1;
      log.info(
        {
          runId: cand.runId,
          acpSessionId: cand.acpSessionId,
          supervisorSessionId: live.sessionId,
          hitlRequestId: cand.hitlRequestId,
          driveId,
        },
        "resume-recovery: driver re-scheduled against live supervisor session",
      );

      return;
    }

    const [originalCreate] = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, cand.runId),
          eq(executionCommands.kind, "session.create"),
          isNotNull(executionCommands.createIntent),
          sql`${executionCommands.executionAssignmentId} = (select execution_assignment_id from runs where id = ${cand.runId})`,
          sql`${executionCommands.createIntent}->'owner'->>'variant' in ('node', 'gate_ai', 'gate_skill', 'flow_resume', 'scratch_resume')`,
        ),
      )
      .limit(1);

    if (originalCreate) {
      scheduleDriver({
        runId: cand.runId,
        supervisorSessionId: null,
        acpSessionId: cand.acpSessionId,
        stepId: cand.stepId,
        db,
        executionHosts: hosts,
      });
      rescheduled += 1;

      return;
    }

    // No owned create or live session can continue this historical resume.
    // Supervisor session is GONE (process exited, supervisor restarted).
    // Roll the run back to NeedsInputIdle (status-guarded) so the
    // operator's same-payload retry on /respond can re-resume cleanly.
    // hitl_requests.response stays in place — it's still a valid intent.
    const rb = await rollbackResumedRun(cand.runId, { db });

    if (rb.ok) {
      rolledBack += 1;
      log.warn(
        {
          runId: cand.runId,
          acpSessionId: cand.acpSessionId,
          hitlRequestId: cand.hitlRequestId,
        },
        "resume-recovery: supervisor session gone — rolled back to NeedsInputIdle, intent preserved",
      );
    } else {
      skipped += 1;
      log.warn(
        {
          runId: cand.runId,
          acpSessionId: cand.acpSessionId,
          reason: rb.reason,
        },
        "resume-recovery: rollback status-guard mismatch — concurrent transition won, leaving row alone",
      );
    }
  });

  log.info(
    {
      candidatesFound: candidates.length,
      rescheduled,
      rolledBack,
      skipped,
    },
    "resume-recovery sweep complete",
  );

  return {
    candidatesFound: candidates.length,
    rescheduled,
    rolledBack,
    skipped,
  };
}

// --- M11b F3 (ADR-030 invariant 6): takeover-return stranded-Running sweep --
//
// If the process dies AFTER the return route's AFTER-side `HumanWorking →
// Running` flip but BEFORE `queueMicrotask(runFlow)` attaches, the run is
// stranded in `Running` holding a cap slot with no live runner. This sweep
// detects that state and RE-DISPATCHES the graph runner (resume at
// `runs.current_step_id` — the `transitions.takeover` re-entry).
//
// A candidate is a `Running` run whose most-recent ledger activity is a
// RECORDED takeover return — its takeover `node_attempts` row has
// `returned_diff` AND `ended_at` set — whose re-entry node's `gate_results`
// are still `stale`, AND which has NO re-entry (`current_step_id`)
// `node_attempts` row created after the return (i.e. the resume never
// progressed). Re-dispatch is SAFE because M11a's resume is CAS-guarded and
// idempotent: a live runner makes the re-dispatch a no-op; a genuinely stale
// pointer fails closed to `Crashed` (runner-graph.ts). A naive
// "Running + no live session → Crashed" sweep is FORBIDDEN — it would
// false-positive on a session-less `command_check` gate executing after the
// return.

export type TakeoverReturnRecoverySweepResult = {
  candidatesFound: number;
  reDispatched: number;
};

// FIXME(any): dual drizzle-orm peer-dep variants — runner entry signature.
type RunFlowEntry = (runId: string, opts: { db?: Db }) => Promise<void>;

export type TakeoverReturnRecoverySweepOptions = {
  db?: Db;
  // Override for tests — by default the real graph-runner entry (runFlow),
  // the SAME entry the Phase-3 return route uses for queueMicrotask.
  runFlow?: RunFlowEntry;
};

async function fetchStrandedTakeoverRuns(db: Db): Promise<{
  runIds: string[];
  s1Count: number;
  s2Count: number;
  s3Count: number;
}> {
  // S1 & S2: latest returned takeover row per Running run (no unexpired driver
  // lease). Ordering by (runs.id, started_at DESC, attempt DESC, id DESC) with
  // DISTINCT ON (runs.id) guarantees we judge only the most recent claim row.
  const rows: Array<{
    runId: string;
    currentStepId: string | null;
    takeoverAttemptId: string;
    takeoverStartedAt: Date | null;
    decision: string | null;
  }> = await db
    .selectDistinctOn([runs.id], {
      runId: runs.id,
      currentStepId: runs.currentStepId,
      takeoverAttemptId: nodeAttempts.id,
      takeoverStartedAt: nodeAttempts.startedAt,
      decision: nodeAttempts.decision,
    })
    .from(runs)
    .innerJoin(nodeAttempts, eq(nodeAttempts.runId, runs.id))
    .where(
      and(
        eq(runs.status, "Running"),
        isNotNull(runs.currentStepId),
        isNotNull(nodeAttempts.ownerUserId),
        isNotNull(nodeAttempts.returnedDiff),
        isNotNull(nodeAttempts.endedAt),
        or(
          isNull(runs.flowDriverLeaseExpiresAt),
          lte(runs.flowDriverLeaseExpiresAt, sql`now()`),
        ),
      ),
    )
    .orderBy(
      runs.id,
      desc(nodeAttempts.startedAt),
      desc(nodeAttempts.attempt),
      desc(nodeAttempts.id),
    );

  const takeoverRow = alias(nodeAttempts, "takeover_row");
  const stranded = new Set<string>();
  let s1Count = 0;
  let s2Count = 0;

  for (const row of rows) {
    const reentryNodeId = row.currentStepId;

    if (!reentryNodeId || !row.takeoverStartedAt) continue;

    // Multi-hop safe temporal guard: NO non-takeover attempt on the run started
    // after the latest returned takeover row (full Postgres microsecond precision).
    const freshReentry: Array<{ id: string }> = await db
      .select({ id: nodeAttempts.id })
      .from(nodeAttempts)
      .innerJoin(takeoverRow, eq(takeoverRow.id, row.takeoverAttemptId))
      .where(
        and(
          eq(nodeAttempts.runId, row.runId),
          isNull(nodeAttempts.ownerUserId),
          gt(nodeAttempts.startedAt, takeoverRow.startedAt),
        ),
      )
      .limit(1);

    if (freshReentry.length > 0) continue;

    // S2 (ADR-228): Failed/Crashed restart_node or no-gates complete_node may
    // have 0 stale gates — admit directly once no post-return attempt exists.
    if (
      row.decision === FAILED_REWORK_CLAIM_DECISION ||
      row.decision === CRASHED_REWORK_CLAIM_DECISION
    ) {
      stranded.add(row.runId);
      s2Count += 1;
      continue;
    }

    // S1 (ADR-030 / ADR-160 Review): require at least one stale gate on reentryNodeId.
    const staleGates: Array<{ id: string }> = await db
      .select({ id: gateResults.id })
      .from(gateResults)
      .innerJoin(nodeAttempts, eq(gateResults.nodeAttemptId, nodeAttempts.id))
      .where(
        and(
          eq(gateResults.runId, row.runId),
          eq(nodeAttempts.nodeId, reentryNodeId),
          eq(gateResults.status, "stale"),
        ),
      )
      .limit(1);

    if (staleGates.length === 0) continue;

    stranded.add(row.runId);
    s1Count += 1;
  }

  // S3 (ADR-228): complete_node WITH pre_finish.gates stranded between Return
  // commit and runFlow dispatch — open human_rework attempt on current_step_id
  // bound to the active rework_return assignment, finish_continuation IS NULL,
  // and no unexpired flow_driver_token lease.
  const s3Rows: Array<{ runId: string }> = await db
    .select({ runId: runs.id })
    .from(runs)
    .innerJoin(
      executionAssignments,
      eq(executionAssignments.id, runs.executionAssignmentId),
    )
    .innerJoin(
      nodeAttempts,
      and(
        eq(nodeAttempts.runId, runs.id),
        eq(nodeAttempts.nodeId, runs.currentStepId),
        eq(nodeAttempts.executionAssignmentId, executionAssignments.id),
      ),
    )
    .where(
      and(
        eq(runs.status, "Running"),
        isNotNull(runs.currentStepId),
        eq(executionAssignments.state, "active"),
        eq(executionAssignments.placementReason, "rework_return"),
        isNull(nodeAttempts.ownerUserId),
        eq(nodeAttempts.status, "Running"),
        isNull(nodeAttempts.endedAt),
        isNull(nodeAttempts.finishContinuation),
        sql`${nodeAttempts.actionCompletion}->>'source' = ${HUMAN_REWORK_ACTION_SOURCE}`,
        or(
          isNull(runs.flowDriverLeaseExpiresAt),
          lte(runs.flowDriverLeaseExpiresAt, sql`now()`),
        ),
      ),
    );

  let s3Count = 0;

  for (const row of s3Rows) {
    if (!stranded.has(row.runId)) {
      stranded.add(row.runId);
      s3Count += 1;
    }
  }

  log.debug(
    { s1Count, s2Count, s3Count, total: stranded.size },
    "[resume-recovery.takeoverSweep] candidate scan complete",
  );

  return { runIds: [...stranded], s1Count, s2Count, s3Count };
}

export async function runTakeoverReturnRecoverySweep(
  opts: TakeoverReturnRecoverySweepOptions = {},
): Promise<TakeoverReturnRecoverySweepResult> {
  const db = opts.db ?? getDb();

  const {
    runIds: stranded,
    s1Count,
    s2Count,
    s3Count,
  } = await fetchStrandedTakeoverRuns(db);

  if (stranded.length === 0) {
    log.info(
      { s1Count, s2Count, s3Count, reDispatched: 0 },
      "[resume-recovery.takeoverSweep] no stranded-Running rows",
    );

    return { candidatesFound: 0, reDispatched: 0 };
  }

  log.info(
    { candidates: stranded.length, s1Count, s2Count, s3Count },
    "[resume-recovery.takeoverSweep] stranded-Running rows found — re-dispatching",
  );

  const runFlow: RunFlowEntry =
    opts.runFlow ??
    (async (runId, runOpts) => {
      const mod = await import("@/lib/flows/runner");

      await mod.runFlow(runId, runOpts);
    });

  let reDispatched = 0;

  await runWithConcurrency(stranded, PER_PASS_CONCURRENCY, async (runId) => {
    try {
      await runFlow(runId, { db });
      reDispatched += 1;
      log.info(
        { runId },
        "takeover-return recovery: re-dispatched graph runner at current_step_id",
      );
    } catch (err) {
      log.warn(
        { runId, err: err instanceof Error ? err.message : String(err) },
        "takeover-return recovery: re-dispatch threw (non-fatal — CAS guards idempotency)",
      );
    }
  });

  log.info(
    { candidatesFound: stranded.length, reDispatched },
    "takeover-return recovery sweep complete",
  );

  return { candidatesFound: stranded.length, reDispatched };
}
