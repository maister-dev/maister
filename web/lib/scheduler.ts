import "server-only";

import type { DelegationBounds } from "@/lib/run-results/types";
import type { ClaimedScratchIdleResume } from "@/lib/scratch-runs/idle-resume";
import type { RunKind } from "@/lib/db/schema";
import type { SQL } from "drizzle-orm";

import { randomUUID } from "node:crypto";

import {
  and,
  asc,
  count,
  eq,
  inArray,
  isNotNull,
  isNull,
  ne,
  not,
  sql,
} from "drizzle-orm";
import pino from "pino";

import { WORKSPACE_INTEGRITY } from "../../runtime/execution-host-profile";
import {
  currentFlowQuestionResumeEligible,
  loadFlowQuestionCheckpointHost,
} from "@/lib/execution-host/flow-question-source";
import { taskLaunchHostReservations, taskLaunchIntents, taskLaunchRequests } from "@/lib/db/schema";
import { previewFreshTaskLaunchHost } from "@/lib/execution-host/project-placement";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import { isTaskLaunchAdmissionWait } from "@/lib/tasks/launch-contention";
import { prepareTaskLaunchFirstDispatch } from "@/lib/tasks/launch-first-dispatch";
import { countTaskLaunchPreparationSlots } from "@/lib/tasks/launch-capacity";
import { getDb } from "@/lib/db/client";
import { librarianConfig } from "@/lib/librarian/config";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { resolveNodeRecoverInfo } from "@/lib/flows/graph/current-node-kind";
import { resolveNodeResumeSessionId } from "@/lib/runs/node-resume-session";
import * as schemaModule from "@/lib/db/schema";
import { MaisterError, isMaisterError } from "@/lib/errors";
import {
  assertUpgradeMaintenanceAllows,
  upgradeMaintenanceEngaged,
} from "@/lib/maintenance/upgrade-fence";
import {
  claimAgentIdleResumeInTransaction,
  markResumed,
} from "@/lib/runs/state-transitions";
import { getLatestAssignment } from "@/lib/execution-host/assignments";
import type { Db as HostDb } from "@/lib/execution-host/db";
import { hasActiveDeliveryLease, readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import { findActiveLocalHost, getHostById } from "@/lib/execution-host/hosts";
import {
  previewRetainedHostSlot,
  readFullyReservedHosts,
  readHostCapacityWaitReason,
  reserveRunHostCapacity,
  type HostCapacityWaitReason,
} from "@/lib/execution-host/host-capacity";
import { configuredAdditionalExecutionEndpoints } from "@/lib/execution-host/selected-endpoint";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import {
  HOST_PRESSURED_REASON,
  localHostPressuredSince,
} from "@/lib/execution-host/host-pressure";
import { CRASH_RECOVER_BUDGET_RESET } from "@/lib/runs/crash-recover";
import { SETTLED_RUN_STATUSES, SLOT_HOLDING_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { assignmentBudgetAllowsDispatchSql } from "@/lib/specialist-assignments/delegated-budget";
import {
  automaticProjectFootprintSql,
  clearC2Claim,
  countLiveAutoFlowRuns,
  countOutstandingC2Claims,
  evaluateC2Candidate,
  giveUpC2Task,
  giveUpC2TaskInTransaction,
  isTerminalLaunchRefusal,
  loadC2CandidateRows,
  unseenOrLiveFlowRunExists,
  type C2CandidateRow,
} from "@/lib/scheduler/c2-eligibility";
import {
  CLASS_RANK,
  orderAdmissions,
  priorityWeightSql,
  projectShareAllowsC2,
  reserveAllowsC2,
  type AdmissionCandidate,
} from "@/lib/tasks/admission-selector";
import { weightOf, type TaskPriority } from "@/lib/tasks/criticality";
import {
  resolveAutoReserve,
  resolveEdgeDrain,
  resolveMaxInFlightAuto,
  type TaskQueueSettings,
} from "@/lib/tasks/queue-settings";
import { SCRATCH_PRE_CREATE_LEASE_MS } from "@/lib/scratch-runs/launch-commit";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { admitConditionWaitResume } from "@/lib/waits/lifecycle";
import { takeSchedulerLock } from "@/lib/scheduler/lock";

export { takeSchedulerLock } from "@/lib/scheduler/lock";

const pendingWaitColumn = (column: "id" | "queued_at") =>
  sql`(SELECT w.${sql.identifier(column)} FROM run_waits w WHERE w.run_id=runs.id AND w.resume_state='queued' ORDER BY w.queued_at DESC LIMIT 1)`;

const queuedWaitHostIsReady = (db: HostDb) => sql`(
  ${pendingWaitColumn("id")} IS NULL OR EXISTS (
    SELECT 1 FROM execution_assignments a
    JOIN execution_hosts h ON h.id = a.execution_host_id
    WHERE a.id=runs.execution_assignment_id AND a.run_id=runs.id
      AND a.state='released' AND (
        a.released_reason='waiting_condition' OR (
          a.released_reason='sync_finished' AND EXISTS (
            SELECT 1 FROM run_waits w
            JOIN node_attempts n ON n.id=w.node_attempt_id AND n.run_id=w.run_id
            WHERE w.id=${pendingWaitColumn("id")} AND w.condition_kind='pr'
              AND n.finish_continuation->'prConflict'->>'waitId'=w.id
          )
        )
      )
      AND h.retired_at IS NULL AND (
        (h.kind <> 'outbound' AND h.readiness='ready') OR
        (h.kind = 'outbound' AND ${hasActiveDeliveryLease(db, sql`h.id`, ["sendWorkspaceWorkload"])})
      )
  )
)`;

export const queuedRunFifo = sql`coalesce(${pendingWaitColumn("queued_at")}, ${schemaModule.runs.startedAt})`;

// FIXME(any): dual drizzle-orm peer-dep variants.
const { executionAssignments, projects, runs, scratchRuns, tasks } =
  schemaModule as unknown as Record<string, any>;

// ADR-121 (T13): the gate evaluates at most this many highest-criticality fresh
// Backlog tasks per slot-free call before falling back to the poll backstop —
// bounds the per-candidate eligibility work done under the scheduler lock. A
// deeper backlog drains via the 60s `auto-launch-triaged` tick.
const GATE_C2_SCAN_LIMIT = 50;

const log = pino({
  name: "scheduler",
  level: process.env.LOG_LEVEL ?? "info",
});

// M34: owner-requested default bump 3 → 6 (env semantics unchanged).
const DEFAULT_CAP = 6;
// M34 (ADR-089): separate budget for platform-agent runs (run_kind='agent').
const DEFAULT_AGENT_CAP = 3;
// Studio local-package AI assistant runs (run_kind='scratch', project_id NULL,
// local_package_id set) get their own dev-time budget so they never compete with
// delivery + user scratch runs for the flow pool. Discriminator: local_package_id.
const DEFAULT_ASSISTANT_CAP = 5;

export type SchedulerPool = "flow" | "agent" | "librarian";

// The flow pool covers delivery + scratch runs; agent runs never consume it.
// ADR-185: librarian turns hold their own budget
// (`MAISTER_MAX_CONCURRENT_LIBRARIAN_TURNS`), so a chatty user never starves
// delivery and a full delivery pool never silences the librarian.
export const POOL_RUN_KINDS: Readonly<Record<SchedulerPool, readonly RunKind[]>> = {
  flow: ["flow", "scratch"],
  agent: ["agent"],
  librarian: ["librarian", "space_librarian"],
};

const POOL_BY_RUN_KIND = {
  flow: "flow",
  scratch: "flow",
  agent: "agent",
  librarian: "librarian",
  space_librarian: "librarian",
} as const satisfies Record<RunKind, SchedulerPool>;

export function poolForRunKind(runKind: string): SchedulerPool {
  return POOL_BY_RUN_KIND[runKind as RunKind] ?? "flow";
}

function parseCapEnv(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number.parseInt(raw, 10);

  if (!Number.isFinite(parsed) || parsed < 1) return fallback;

  return parsed;
}

function capFromEnv(): number {
  return parseCapEnv(process.env.MAISTER_MAX_CONCURRENT_RUNS, DEFAULT_CAP);
}

function agentCapFromEnv(): number {
  return parseCapEnv(
    process.env.MAISTER_MAX_CONCURRENT_AGENTS,
    DEFAULT_AGENT_CAP,
  );
}

function assistantCapFromEnv(): number {
  return parseCapEnv(
    process.env.MAISTER_MAX_CONCURRENT_ASSISTANTS,
    DEFAULT_ASSISTANT_CAP,
  );
}

export function maxConcurrentRunsCap(): number {
  return capFromEnv();
}

export function maxConcurrentAgentRunsCap(): number {
  return agentCapFromEnv();
}

export function maxConcurrentAssistantRunsCap(): number {
  return assistantCapFromEnv();
}

export function capForPool(pool: SchedulerPool): number {
  if (pool === "librarian") return librarianConfig().maxConcurrentTurns;

  return pool === "agent" ? agentCapFromEnv() : capFromEnv();
}

export type PoolCapFence = typeof HOST_PRESSURED_REASON | HostCapacityWaitReason;

export type EffectivePoolCap = {
  cap: number;
  fence: PoolCapFence | null;
  pressuredSince: Date | null;
};

// ADR-183 D-M4: the ONE cap every admission reads. A host whose outbox is
// behind admits no new work — each admission would only deepen the backlog —
// so its pools read as full until the pressure record clears. Callers read it
// under the scheduler lock they already hold.
export async function effectivePoolCap(
  tx: Db,
  pool: SchedulerPool,
): Promise<EffectivePoolCap> {
  const pressuredSince = configuredAdditionalExecutionEndpoints().length
    ? null
    : await localHostPressuredSince(tx);

  if (pressuredSince) {
    if (pool === "flow" || pool === "agent") {
      const { rows: [available] } = await tx.execute(sql`
        SELECT EXISTS (SELECT 1 FROM execution_host_delivery delivery
          JOIN execution_host_enrollments enrollment ON enrollment.host_id = delivery.host_id
          WHERE delivery.closed_at IS NULL AND delivery.expires_at > statement_timestamp()
            AND enrollment.credential_revoked_at IS NULL) AS present
      `) as { rows: Array<{ present: boolean }> };
      if (available.present) return { cap: capForPool(pool), fence: null, pressuredSince: null };
    }
    log.debug(
      {
        pool,
        reason: HOST_PRESSURED_REASON,
        pressuredForMs: Math.max(0, Date.now() - pressuredSince.getTime()),
      },
      "pool admission fenced by host pressure",
    );

    return { cap: 0, fence: HOST_PRESSURED_REASON, pressuredSince };
  }

  return { cap: capForPool(pool), fence: null, pressuredSince: null };
}

// The one cap predicate: a run holds a scheduler slot while it is in any of
// these statuses. Counted per pool (M34): flow/scratch and agent runs hold
// independent budgets. Takes the caller's db/tx handle so tryStartRun /
// promoteNextPending keep counting INSIDE their advisory-lock transactions.
export async function countLiveRuns(
  dbOrTx: Db,
  pool: SchedulerPool = "flow",
): Promise<number> {
  const liveRows: Array<{ count: number }> = await dbOrTx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        // M37 (ADR-098 §3): WaitingOnChildren is intentionally EXCLUDED — a
        // parked orchestrator is checkpointed (its agent-pool slot already
        // released via releaseSlotOnIdle), so like NeedsInputIdle it must NOT
        // count against the concurrency cap. Adding it would starve the pool.
        inArray(runs.status, [...SLOT_HOLDING_RUN_STATUSES]),
        inArray(runs.runKind, POOL_RUN_KINDS[pool]),
        // Studio AI assistant runs (local_package_id set) hold the SEPARATE
        // assistant budget (assertAssistantCapacity*), never the flow/agent
        // pool — exclude them so a dev-time assistant never starves delivery.
        isNull(runs.localPackageId),
      ),
    );

  return (
    Number(liveRows[0]?.count ?? 0) +
    (pool === "flow" || pool === "agent"
      ? await countTaskLaunchPreparationSlots(dbOrTx, pool)
      : 0)
  );
}

// M37 Phase 10 (ADR-099): one active WRITER per shared worktree. A shared-mode
// sibling holds the writer slot while it could be writing — the same
// Running/NeedsInput/HumanWorking set countLiveRuns uses (a parked / idle /
// WaitingOnChildren sibling has yielded). Excludes the candidate itself. Called
// only from inside promoteNextPending's advisory-locked tx.
async function sharedWriterSiblingActive(
  tx: Db,
  rootRunId: string,
  excludeRunId: string,
): Promise<boolean> {
  const rows: Array<{ count: number }> = await tx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        eq(runs.rootRunId, rootRunId),
        eq(runs.workspaceMode, "shared"),
        ne(runs.id, excludeRunId),
        inArray(runs.status, [...SLOT_HOLDING_RUN_STATUSES]),
      ),
    );

  return Number(rows[0]?.count ?? 0) > 0;
}

// ADR-165 (D7/T6.3): the per-orchestrator ACTIVE-CHILDREN cap. A child over it
// is NOT refused — it stays `Pending` and starts when a sibling frees a slot,
// which is what every other cap in MAIster does. Reads the parent's
// `delegation_bounds` snapshot; NULL (a pre-3.7.0 tree, or no orchestrator node
// started yet) imposes no per-orchestrator cap at all.
//
// Called only from inside the advisory-locked transactions of `tryStartRun` and
// `promoteNextPending` — the two independent Pending→Running edges. A guard on
// one of them is a guard on neither.
async function orchestratorActiveChildrenAtCap(
  tx: Db,
  parentRunId: string,
  excludeRunId: string,
): Promise<{ atCap: boolean; active: number; cap: number } | null> {
  const parentRows: Array<{ delegationBounds: DelegationBounds | null }> =
    await tx
      .select({ delegationBounds: runs.delegationBounds })
      .from(runs)
      .where(eq(runs.id, parentRunId));
  const cap = parentRows[0]?.delegationBounds?.maxActiveChildren ?? null;

  if (cap === null) return null;

  const rows: Array<{ count: number }> = await tx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        eq(runs.parentRunId, parentRunId),
        ne(runs.id, excludeRunId),
        inArray(runs.status, [...SLOT_HOLDING_RUN_STATUSES]),
      ),
    );
  const active = Number(rows[0]?.count ?? 0);

  return { atCap: active >= cap, active, cap };
}

/** Filter stable slot exclusions before the bounded C1/C3 window. The locked
 * claim loop rechecks them because parent snapshots can change independently
 * of the scheduler lock. A blocked prefix must not hide eligible work.
 */
function queuedRunHasAvailableSlots(): SQL<boolean> {
  const holdingStatuses = sql.join(
    SLOT_HOLDING_RUN_STATUSES.map((status) => sql`${status}`),
    sql`, `,
  );

  return sql<boolean>`(
    ${runs.workspaceMode} IS DISTINCT FROM 'shared'
    OR ${runs.rootRunId} IS NULL
    OR NOT EXISTS (
      SELECT 1 FROM runs sibling
      WHERE sibling.root_run_id = ${runs.rootRunId}
        AND sibling.workspace_mode = 'shared'
        AND sibling.id <> ${runs.id}
        AND sibling.status IN (${holdingStatuses})
    )
  ) AND NOT EXISTS (
    SELECT 1 FROM runs parent
    WHERE parent.id = ${runs.parentRunId}
      AND parent.delegation_bounds->>'maxActiveChildren' IS NOT NULL
      AND (
        SELECT count(*) FROM runs child
        WHERE child.parent_run_id = parent.id
          AND child.id <> ${runs.id}
          AND child.status IN (${holdingStatuses})
      ) >= (parent.delegation_bounds->>'maxActiveChildren')::integer
  ) AND (${assignmentBudgetAllowsDispatchSql(sql`runs.id`)})`;
}

export function scratchPreCreateReadySql(runId: SQL): SQL {
  return sql`(${runs.runKind} <> 'scratch' OR EXISTS (
    SELECT 1 FROM scratch_runs sr
    WHERE sr.run_id = ${runId}
      AND sr.pre_create_stage = 'ready_for_create'
      AND (sr.pre_create_deadline_at IS NULL OR sr.pre_create_deadline_at > clock_timestamp())
  ))`;
}

function pendingContinuationAvailable(db: HostDb, pool: SchedulerPool) {
  return and(
    eq(runs.status, "Pending"),
    workspacePreparationReadySql(sql`runs.id`),
    scratchPreCreateReadySql(sql`runs.id`),
    sql`(${runs.taskLaunchIntentId} IS NULL OR EXISTS (SELECT 1 FROM task_launch_intents continuation WHERE continuation.id=${runs.taskLaunchIntentId} AND continuation.dispatch_committed_at IS NOT NULL))`,
    inArray(runs.runKind, POOL_RUN_KINDS[pool]),
    queuedRunHasAvailableSlots(),
    queuedWaitHostIsReady(db),
  );
}

function pendingContinuationOrder() {
  return [
    sql`${priorityWeightSql(tasks.priority)} desc`,
    asc(queuedRunFifo),
    asc(runs.id),
  ] as const;
}

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;

export type TryStartRunResult =
  | { started: true }
  | {
      started: false;
      queuePosition: number;
      queueReason?: PoolCapFence;
    };

export type ScratchCapacityDecision = {
  allowed: boolean;
  cap: number;
  liveCount: number;
};

export function scratchCapacityDecision(
  liveCount: number,
  cap: number,
): ScratchCapacityDecision {
  return {
    allowed: liveCount < cap,
    cap,
    liveCount,
  };
}

export async function assertScratchCapacityAvailable(
  opts: { db?: Db } = {},
): Promise<ScratchCapacityDecision> {
  const db = opts.db ?? getDb();

  return db.transaction(async (tx: Db) =>
    assertScratchCapacityAvailableInTransaction(tx),
  );
}

export async function assertScratchCapacityAvailableInTransaction(
  tx: Db,
): Promise<ScratchCapacityDecision> {
  assertUpgradeMaintenanceAllows("run_admission");
  const cap = capFromEnv();

  await takeSchedulerLock(tx);

  const liveRows: Array<{ count: number }> = await tx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        // Assistant runs are on their own budget — keep them out of the
        // flow/scratch capacity so they cannot exhaust delivery slots.
        isNull(runs.localPackageId),
        sql`(
          (${inArray(runs.status, ["Running", "NeedsInput"])} AND ${inArray(runs.runKind, POOL_RUN_KINDS.flow)})
          OR (
            ${eq(runs.runKind, "scratch")}
            AND ${eq(runs.status, "Pending")}
            AND NOT EXISTS (
              SELECT 1 FROM scratch_runs sr
              WHERE sr.run_id = ${runs.id}
                AND sr.pre_create_stage = 'blocked'
            )
          )
        )`,
      ),
    );

  const liveCount =
    Number(liveRows[0]?.count ?? 0) +
    (await countTaskLaunchPreparationSlots(tx, "flow"));
  const decision = scratchCapacityDecision(liveCount, cap);

  log.debug(
    { liveCount: decision.liveCount, cap: decision.cap },
    "scratch capacity cap-check",
  );

  if (!decision.allowed) {
    throw new MaisterError(
      "CONFLICT",
      `scratch run capacity is full: liveCount=${liveCount}, cap=${cap}`,
    );
  }

  return decision;
}

// The Studio AI assistant pool: project-less local-package assistant runs
// (local_package_id set) counted against MAISTER_MAX_CONCURRENT_ASSISTANTS,
// independent of the flow/scratch and agent budgets. Mirrors the scratch
// cap-check shape; assistant runs never queue (a full pool throws CONFLICT at
// launch — there is no Pending/promote path for them).
export async function assertAssistantCapacityAvailable(
  opts: { db?: Db } = {},
): Promise<ScratchCapacityDecision> {
  const db = opts.db ?? getDb();

  return db.transaction(async (tx: Db) =>
    assertAssistantCapacityAvailableInTransaction(tx),
  );
}

/** Live Studio assistant runs (the separate assistant budget). The caller
 * holds the scheduler lock. */
export async function countLiveAssistantRuns(tx: Db): Promise<number> {
  const liveRows: Array<{ count: number }> = await tx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        inArray(runs.status, ["Running", "NeedsInput"]),
        isNotNull(runs.localPackageId),
      ),
    );

  return Number(liveRows[0]?.count ?? 0);
}

export async function assertAssistantCapacityAvailableInTransaction(
  tx: Db,
): Promise<ScratchCapacityDecision> {
  assertUpgradeMaintenanceAllows("run_admission");
  const cap = assistantCapFromEnv();

  await takeSchedulerLock(tx);

  const liveCount = await countLiveAssistantRuns(tx);
  const decision = scratchCapacityDecision(liveCount, cap);

  log.debug(
    { liveCount: decision.liveCount, cap: decision.cap },
    "assistant capacity cap-check",
  );

  if (!decision.allowed) {
    throw new MaisterError(
      "CONFLICT",
      `assistant run capacity is full: liveCount=${liveCount}, cap=${cap}`,
    );
  }

  return decision;
}

export async function tryStartRun(
  runId: string,
  opts: { db?: Db } = {},
): Promise<TryStartRunResult> {
  const db = opts.db ?? getDb();

  const acceptedDispatch = await prepareTaskLaunchFirstDispatch(db, runId);

  return db.transaction(async (tx: Db) => {
    await takeSchedulerLock(tx);

    const targetRows: Array<{
      runKind: string;
      startedAt: Date;
      workspaceMode: string | null;
      rootRunId: string | null;
      parentRunId: string | null;
      assignmentBudgetAvailable: boolean;
      workspacePreparationReady: boolean;
      scratchPreCreateReady: boolean;
      projectId: string | null;
      waitId: string | null;
      waitQueuedAt: Date | null;
    }> = await tx
      .select({
        runKind: runs.runKind,
        projectId: runs.projectId,
        waitId: pendingWaitColumn("id"),
        waitQueuedAt: pendingWaitColumn("queued_at").mapWith(runs.startedAt),
        startedAt: runs.startedAt,
        workspaceMode: runs.workspaceMode,
        rootRunId: runs.rootRunId,
        parentRunId: runs.parentRunId,
        assignmentBudgetAvailable: assignmentBudgetAllowsDispatchSql(
          sql`runs.id`,
        ),
        workspacePreparationReady: workspacePreparationReadySql(sql`runs.id`),
        scratchPreCreateReady: scratchPreCreateReadySql(sql`runs.id`),
      })
      .from(runs)
      .where(eq(runs.id, runId));

    if (targetRows[0]?.runKind === "scratch") {
      throw new MaisterError(
        "PRECONDITION",
        "Scratch runs must start through scratch admission or C1 promotion",
        { details: { reason: "unsupported_run_kind", runId } },
      );
    }
    const pool = poolForRunKind(targetRows[0]?.runKind ?? "flow");
    // D9 step 2: a fenced installation admits nothing new — the run keeps its
    // real queue position and starts once the operator lifts the fence.
    const fenced = upgradeMaintenanceEngaged();
    const effective = await effectivePoolCap(tx, pool);
    const cap = fenced ? 0 : effective.cap;

    if (fenced) {
      log.info(
        { runId, pool, reason: "upgrade_maintenance_fence" },
        "tryStartRun → queued by the upgrade maintenance fence",
      );
    }
    if (effective.fence) {
      log.info(
        {
          runId,
          pool,
          reason: effective.fence,
          pressuredForMs: Math.max(
            0,
            Date.now() - (effective.pressuredSince?.getTime() ?? Date.now()),
          ),
        },
        "tryStartRun → queued by host pressure",
      );
    }

    // M37 Phase 10 (ADR-099): a shared-mode child must NOT flip to Running while
    // a writer sibling in its run-tree is active — one active writer per shared
    // tree, else concurrent turns corrupt the single worktree. This is the same
    // guard promoteNextPending applies; it MUST also gate the direct launch path
    // (launchAgentRun → tryStartRun), which is how a delegated shared child first
    // starts. The check rides the same advisory lock, so the sibling-active read
    // is consistent. A blocked shared child stays Pending and is admitted by
    // promoteNextPending once the active sibling parks or terminates.
    const sharedBlocked =
      targetRows[0]?.workspaceMode === "shared" &&
      !!targetRows[0]?.rootRunId &&
      (await sharedWriterSiblingActive(tx, targetRows[0].rootRunId, runId));

    // ADR-165 (D7): the per-orchestrator active-children cap — a QUEUE, so the
    // candidate simply stays Pending. Rides the same advisory lock as the pool
    // count, so both reads are consistent.
    const activeChildren = targetRows[0]?.parentRunId
      ? await orchestratorActiveChildrenAtCap(
          tx,
          targetRows[0].parentRunId,
          runId,
        )
      : null;
    const activeChildrenBlocked = activeChildren?.atCap === true;
    const assignmentBudgetBlocked =
      targetRows[0]?.assignmentBudgetAvailable === false;

    if (activeChildrenBlocked) {
      log.info(
        {
          childRunId: runId,
          parentRunId: targetRows[0]?.parentRunId,
          active: activeChildren?.active,
          cap: activeChildren?.cap,
        },
        "[delegation.active-cap] queued — parent at its active-children cap",
      );
    }

    const liveCount = await countLiveRuns(tx, pool);

    log.debug(
      { runId, pool, liveCount, cap, sharedBlocked, activeChildrenBlocked },
      "tryStartRun cap-check",
    );
    let automaticAllowed = true;

    if (acceptedDispatch?.automaticDrain === true) {
      const [project] = await tx
        .select({ taskQueueSettings: projects.taskQueueSettings })
        .from(projects)
        .where(eq(projects.id, acceptedDispatch.projectId));
      const ownReservation = acceptedDispatch.ownsCapacity ? 1 : 0;

      automaticAllowed =
        reserveAllowsC2(
          liveCount - ownReservation + (await countOutstandingC2Claims(tx)),
          cap,
          resolveAutoReserve(),
        ) &&
        projectShareAllowsC2(
          (await countLiveAutoFlowRuns(tx, acceptedDispatch.projectId)) - 1,
          resolveMaxInFlightAuto(project ?? {}),
        );
    }

    const pendingWait =
      targetRows[0]?.waitId && targetRows[0].projectId
        ? {
            waitId: targetRows[0].waitId,
            projectId: targetRows[0].projectId,
            runId,
          }
        : null;

    let hostCapacityReason: HostCapacityWaitReason | null = null;
    if (
      automaticAllowed &&
      !sharedBlocked &&
      !activeChildrenBlocked &&
      !assignmentBudgetBlocked &&
      targetRows[0]?.workspacePreparationReady !== false &&
      targetRows[0]?.scratchPreCreateReady !== false &&
      liveCount - (acceptedDispatch?.ownsCapacity ? 1 : 0) < cap
    ) {
      if (pendingWait) {
        const [head] = await tx
          .select({ id: runs.id })
          .from(runs)
          .leftJoin(tasks, eq(runs.taskId, tasks.id))
          .where(pendingContinuationAvailable(tx, pool))
          .orderBy(...pendingContinuationOrder())
          .limit(1);

        if (head?.id === runId) {
          const owner = await getLatestAssignment(tx, runId);
          hostCapacityReason = owner ? await readHostCapacityWaitReason(tx, owner.executionHostId,
            owner.state === "active" ? owner.id : undefined) : null;
          if (!hostCapacityReason && await admitConditionWaitResume(tx, pendingWait)) {
            await assertPromotedHostCapacity(tx, runId);
            return { started: true } satisfies TryStartRunResult;
          }
        }
      } else if (!(hostCapacityReason = await reserveRunHostCapacity(tx, runId))) {
        await acceptedDispatch?.apply(tx);
        const startedRows: Array<{ projectId: string | null }> = await tx
          .update(runs)
          .set({ status: "Running", startedAt: new Date() })
          .where(
            and(
              eq(runs.id, runId),
              eq(runs.status, "Pending"),
              ne(runs.runKind, "scratch"),
              workspacePreparationReadySql(sql`runs.id`),
              scratchPreCreateReadySql(sql`runs.id`),
              assignmentBudgetAllowsDispatchSql(sql`runs.id`),
            ),
          )
          .returning({ projectId: runs.projectId });

        if (startedRows[0]?.projectId != null) {
          await emitWebhookEvent({
            db: tx,
            type: "run.started",
            projectId: startedRows[0].projectId,
            runId,
            data: { trigger: "direct" },
          });
        }

        if (startedRows.length === 0)
          throw new MaisterError(
            "CONFLICT",
            "Run state changed before dispatch",
            { details: { reason: "run_state_changed", runId } },
          );

        log.info({ runId, pool, liveCount, cap }, "tryStartRun → started");

        return { started: true } satisfies TryStartRunResult;
      }
    }

    await acceptedDispatch?.releaseCapacity(tx, hostCapacityReason ?? undefined);

    const targetStartedAt =
      targetRows[0]?.waitQueuedAt ?? targetRows[0]?.startedAt ?? new Date();

    // Queue position is computed within the run's own pool — agent runs
    // never queue behind flow runs and vice versa.
    const aheadRows: Array<{ count: number }> = await tx
      .select({ count: count() })
      .from(runs)
      .where(
        and(
          eq(runs.status, "Pending"),
          inArray(runs.runKind, POOL_RUN_KINDS[pool]),
          sql`${queuedRunFifo} < ${targetStartedAt}`,
        ),
      );

    const queuePosition = Number(aheadRows[0]?.count ?? 0) + 1;
    const queueReason = hostCapacityReason ?? effective.fence;

    log.info(
      {
        runId,
        pool,
        liveCount,
        cap,
        queuePosition,
        fence: queueReason,
        assignmentBudgetBlocked,
      },
      "tryStartRun → queued",
    );

    return {
      started: false,
      queuePosition,
      ...(queueReason ? { queueReason } : {}),
    } satisfies TryStartRunResult;
  });
}

// A dispatch callback MAY hand back its promise: `promoteNextPending` attaches
// the only catch (see `dispatch` below), so an override must RETURN what it
// starts rather than discard it with `void` — a discarded rejection is one no
// catch anywhere can reach.
type DispatchFn = (runId: string) => void | Promise<void>;

export type PromoteNextPendingOptions = {
  db?: Db;
  runFlow?: DispatchFn;
  resumeRun?: DispatchFn;
  // M34: which budget pool to promote within (default flow — every
  // pre-existing caller frees a flow/scratch slot).
  pool?: SchedulerPool;
  startAgentRun?: DispatchFn;
  // The respawn half of a scratch idle resume the C3 gate claimed. Injectable
  // for tests; defaults to `driveScratchIdleResume` on the claimed placement.
  resumeScratchRun?: (
    runId: string,
    claim: ClaimedScratchIdleResume,
  ) => void | Promise<void>;
  // Initial owned session create for a prepared host-owned Scratch Run promoted
  // from Pending -> Running by C1. Injectable for tests; defaults to
  // `dispatchOwnedScratchCreate` (never `runFlow`).
  createScratchRun?: (
    runId: string,
    leaseToken: string,
  ) => void | Promise<void>;
  // ADR-121 (T13, C2): the heavy fresh-Backlog-task launcher, dispatched OUTSIDE
  // the scheduler lock (worktree-first). Injectable for tests; defaults to the
  // real launchRun via dynamic import (services/runs imports this module — a
  // static import would cycle).
  launchRun?: (taskId: string) => Promise<{ runId: string; status: string }>;
};

// M8 D2: NeedsInputIdle does NOT count toward the cap. When the keep-alive
// sweeper checkpoints a NeedsInput row into NeedsInputIdle the slot is
// freed; this helper logs the transition AND drives promoteNextPending so
// any queued Pending row can move into the freed slot.
export type ReleaseSlotOnIdleOptions = {
  runId: string;
  db?: Db;
  runFlow?: DispatchFn;
};

// ADR-175: the resume handle a queued promotion should carry. A run the recover
// claim queued has `resume_started_at` stamped and `current_step_id` parked at
// the recover target, so its handle is that NODE's — not the run's newest
// `run_sessions` row, which for a crashed run can be a finished substep. A run
// queued for any other reason has no recover target and keeps the run-level
// resolution.
async function resumeHandleForQueuedRun(
  tx: Db,
  runId: string,
): Promise<string | null> {
  const rows: Array<{
    currentStepId: string | null;
    resumeTargetStepId: string | null;
    resumeStartedAt: Date | null;
    flowId: string | null;
    flowRevisionId: string | null;
  }> = await tx
    .select({
      currentStepId: runs.currentStepId,
      resumeTargetStepId: runs.resumeTargetStepId,
      resumeStartedAt: runs.resumeStartedAt,
      flowId: runs.flowId,
      flowRevisionId: runs.flowRevisionId,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const row = rows[0];
  const target = row?.currentStepId ?? row?.resumeTargetStepId ?? null;

  if (!row || !row.resumeStartedAt || !target)
    return (await loadActiveRunSession(tx, runId))?.acpSessionId ?? null;

  const { sessionName } = await resolveNodeRecoverInfo(tx, {
    flowRevisionId: row.flowRevisionId,
    flowId: row.flowId,
    stepId: target,
  });

  return await resolveNodeResumeSessionId(tx, {
    runId,
    nodeId: target,
    sessionName,
  });
}

export async function releaseSlotOnIdle(
  opts: ReleaseSlotOnIdleOptions,
): Promise<{ promotedRunId: string | null }> {
  log.debug(
    { runId: opts.runId },
    "releaseSlotOnIdle — NeedsInputIdle transition freed scheduler slot",
  );

  // The freed slot belongs to the idled run's own pool (M34).
  const db = opts.db ?? getDb();
  const rows: Array<{ runKind: string }> = await db
    .select({ runKind: runs.runKind })
    .from(runs)
    .where(eq(runs.id, opts.runId));
  const pool = poolForRunKind(rows[0]?.runKind ?? "flow");

  const { promotedRunId } = await promoteNextPending({
    db: opts.db,
    runFlow: opts.runFlow,
    pool,
  });

  return { promotedRunId };
}

/** Version/lease churn is not progress if the same accepted request remains immediately eligible. */
async function taskLaunchPromotionOutcome(
  db: Db,
  intentId: string,
): Promise<{ promotedRunId: string | null; taskLaunchProgress: boolean }> {
  const [current]: Array<{ runId: string | null; progressed: boolean }> =
    await db
      .select({
        runId: taskLaunchIntents.runId,
        progressed: sql<boolean>`coalesce(
        ${taskLaunchIntents.dispatchCommittedAt} IS NOT NULL
        OR ${taskLaunchIntents.state} NOT IN ('queued','preparing','run_bound')
        OR ${taskLaunchIntents.state} IN ('queued','run_bound') AND ${taskLaunchIntents.dueAt}>clock_timestamp()
        OR ${taskLaunchIntents.state}='preparing' AND ${taskLaunchIntents.leaseExpiresAt}>clock_timestamp()
        OR ${taskLaunchIntents.state}='run_bound' AND ${taskLaunchIntents.settingsSnapshot}->>'kind'='agent'
          AND EXISTS(SELECT 1 FROM runs preparing_agent WHERE preparing_agent.id=${taskLaunchIntents.runId}
            AND preparing_agent.status='Running'), false)`,
      })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, intentId));

  return {
    promotedRunId: current?.runId ?? null,
    taskLaunchProgress: !current || current.progressed,
  };
}

// ADR-121 §4.4: the unified priority-ordered admission gate (a.k.a.
// `admitOnFreeSlot`). On a freed slot it admits the single most-critical eligible
// unit of work across THREE sources, strictly ordered by (criticality weight DESC,
// classRank, FIFO):
//   C1 — Pending runs in the pool (queued / queued-resume).
//   C3 — answered-idle resumables (NeedsInputIdle + resume_requested_at, not paused)
//        — closes the D2 over-cap bypass (G4): resume is now cap-safe.
//   C2 — eligible fresh Backlog tasks (FLOW pool only), behind edgeDrain + the
//        reserve (INV-8) and per-project maxInFlightAuto (INV-9) guards, via a
//        two-phase task-level claim (F1). The 60s poll is the BACKSTOP, not the
//        sole driver. Both share `@/lib/scheduler/c2-eligibility`.
// One admission per call (every freed-slot caller invokes this once per slot), so
// the cap is honored: the chosen unit consumes exactly one slot. `name` kept as
// `promoteNextPending` because all 17 freed-slot call-sites already call it (G3
// needs no new event wiring).
async function assertPromotedHostCapacity(tx: Db, runId: string): Promise<void> {
  const reason = await reserveRunHostCapacity(tx, runId);
  if (reason)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The selected execution host cannot reserve a slot", {
      details: { reason, runId },
    });
}

export async function promoteNextPending(
  opts: PromoteNextPendingOptions = {},
): Promise<{ promotedRunId: string | null; taskLaunchProgress?: boolean }> {
  const db = opts.db ?? getDb();

  const pool: SchedulerPool = opts.pool ?? "flow";

  // ADR-185: the librarian pool admits TURNS, FIFO by admission, not runs by
  // task priority; its claim and dispatch live with the librarian runtime.
  if (pool === "librarian") {
    const { promoteNextLibrarianTurn } = await import("@/lib/librarian/pool");

    return promoteNextLibrarianTurn({ db });
  }

  if (upgradeMaintenanceEngaged()) {
    log.info(
      { pool, reason: "upgrade_maintenance_fence" },
      "promoteNextPending → no promotion while the upgrade maintenance fence is engaged",
    );

    return { promotedRunId: null };
  }

  // M19 Phase 3: lazy dispatch defaults so the queued-resume loop closes for
  // ALL callers (e.g. the discard route) without per-caller wiring. Dynamic
  // imports break the runner/recover import cycle (scheduler is imported by
  // both). Explicit opts.runFlow/opts.resumeRun (tests, abandon route) still win.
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
  // M34: agent-pool promotions dispatch the agent session starter — it
  // resumes via acpSessionId itself, so one dispatch fn covers both paths.
  const startAgentFn: DispatchFn =
    opts.startAgentRun ??
    (async (id: string) => {
      const m = await import("@/lib/agents/launch");

      await m.startAgentSession(id, { db });
    });
  const resumeScratchFn =
    opts.resumeScratchRun ??
    (async (id: string, claim: ClaimedScratchIdleResume) => {
      const [{ driveScratchIdleResume }, { createExecutionHosts }] =
        await Promise.all([
          import("@/lib/scratch-runs/idle-resume"),
          import("@/lib/execution-host"),
        ]);

      // The placement THIS claim minted, never a re-read of the run row: a
      // newer generation minted since would otherwise be driven — and rolled
      // back — in its place.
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
      const m = await import("@/lib/scratch-runs/owned-create-dispatch");

      await m.dispatchOwnedScratchCreate(id, { db, leaseToken });
    });
  // ADR-121 (T13, C2): the heavy fresh-Backlog-task launcher, dispatched OUTSIDE
  // the lock. Default uses the real launchRun via dynamic import (services/runs
  // imports this module — a static import would cycle).
  const launchC2Fn = opts.launchRun;

  const revokedAgentResumes: Array<{
    runId: string;
    reason: string;
    hostId: string;
  }> = [];

  const decision = await db.transaction(async (tx: Db) => {
    await takeSchedulerLock(tx);

    const { cap, fence } = await effectivePoolCap(tx, pool);

    if (fence) {
      log.info(
        { pool, reason: fence },
        "promoteNextPending → host pressured, leaving work queued",
      );

      return null;
    }

    // Recheck cap under the lock — a Running/NeedsInput/HumanWorking run could
    // have started between this terminal transition and the promote call, so the
    // cap is respected globally. One admission per call keeps liveCount ≤ cap.
    const liveCount = await countLiveRuns(tx, pool);

    if (liveCount >= cap) {
      log.debug(
        { pool, liveCount, cap },
        "promoteNextPending → cap reached, leaving work queued",
      );
    }

    // Apply host occupancy before the bounded continuation window. A continuation
    // already carrying its active debit can still use that slot.
    const fullHosts = await readFullyReservedHosts(tx);
    const retainedOwnerCanRun = sql<boolean>`NOT EXISTS (
      SELECT 1 FROM execution_assignments retained
      JOIN execution_hosts owner ON owner.id = retained.execution_host_id
      WHERE retained.id = (
        SELECT latest.id FROM execution_assignments latest
        WHERE latest.run_id = ${runs.id} ORDER BY latest.epoch DESC LIMIT 1
      ) AND (
        owner.retired_at IS NOT NULL
        OR (owner.kind = 'outbound' AND NOT ${hasActiveDeliveryLease(tx, sql`owner.id`)})
        OR (
          (owner.id = ANY(${sql.param(fullHosts)}::text[]) OR EXISTS (
            SELECT 1 FROM execution_host_enrollments enrollment
            WHERE enrollment.host_id = owner.id AND enrollment.drain_requested_at IS NOT NULL
          ) OR EXISTS (
            SELECT 1 FROM execution_host_pressure pressure WHERE pressure.execution_host_id = owner.id
          ))
          AND NOT (retained.state = 'active' AND EXISTS (
            SELECT 1 FROM execution_host_slot_reservations slot WHERE slot.assignment_id = retained.id
          ))
        )
      )
    )`;
    async function readContinuations(targetPool: SchedulerPool, poolCap: number): Promise<AdmissionCandidate[]> {
      // C1 — Pending runs in the pool. LEFT JOIN tasks for the LIVE priority (a run
      // with no task → normal weight). workspace_mode + root_run_id feed the
      // one-writer-per-shared-tree skip (ADR-099). Scan without row locks; historical
      // continuations claim one Run below, while new intents keep reservation order.
      const c1rows: Array<{
        id: string;
        runKind: string;
        companyId: string | null;
        workspaceMode: string | null;
        rootRunId: string | null;
        parentRunId: string | null;
        priority: string | null;
        startedAt: Date | null;
        resumeStartedAt: Date | null;
        projectId: string | null;
        waitId: string | null;
        waitQueuedAt: Date | null;
      }> = await tx
        .select({
          id: runs.id,
          runKind: runs.runKind,
          companyId: runs.companyId,
          workspaceMode: runs.workspaceMode,
          rootRunId: runs.rootRunId,
          parentRunId: runs.parentRunId,
          priority: tasks.priority,
          startedAt: runs.startedAt,
          resumeStartedAt: runs.resumeStartedAt,
          projectId: runs.projectId,
          waitId: pendingWaitColumn("id"),
          waitQueuedAt: pendingWaitColumn("queued_at").mapWith(runs.startedAt),
        })
        .from(runs)
        .leftJoin(tasks, eq(runs.taskId, tasks.id))
        .where(and(pendingContinuationAvailable(tx, targetPool), retainedOwnerCanRun))
        .orderBy(...pendingContinuationOrder())
        .limit(Math.max(1, poolCap));

      // C3 — answered-idle resumables: NeedsInputIdle + resume_requested_at set, the
      // backing task NOT paused (INV-10). The FIFO key is resume_requested_at.
      const c3rows: Array<{
        id: string;
        runKind: string;
        companyId: string | null;
        workspaceMode: string | null;
        rootRunId: string | null;
        parentRunId: string | null;
        priority: string | null;
        resumeRequestedAt: Date | null;
      }> = await tx
        .select({
          id: runs.id,
          runKind: runs.runKind,
          companyId: runs.companyId,
          workspaceMode: runs.workspaceMode,
          rootRunId: runs.rootRunId,
          parentRunId: runs.parentRunId,
          priority: tasks.priority,
          resumeRequestedAt: runs.resumeRequestedAt,
        })
        .from(runs)
        .leftJoin(tasks, eq(runs.taskId, tasks.id))
        .where(
          and(
            eq(runs.status, "NeedsInputIdle"),
            isNotNull(runs.resumeRequestedAt),
            currentFlowQuestionResumeEligible(tx),
            inArray(runs.runKind, POOL_RUN_KINDS[targetPool]),
            sql`(${tasks.id} IS NULL OR ${tasks.queuePaused} = false)`,
            queuedRunHasAvailableSlots(),
            retainedOwnerCanRun,
          ),
        )
        .orderBy(
          sql`${priorityWeightSql(tasks.priority)} desc`,
          asc(runs.resumeRequestedAt),
        )
        .limit(Math.max(1, poolCap));
      return [
        ...c1rows.map((r) => ({
          cls: "C1" as const,
          priority: r.priority as TaskPriority | null,
          fifoMs: r.waitQueuedAt?.getTime() ?? r.startedAt?.getTime() ?? 0,
          ref: {
            runId: r.id,
            runKind: r.runKind,
            companyId: r.companyId,
            workspaceMode: r.workspaceMode,
            rootRunId: r.rootRunId,
            parentRunId: r.parentRunId,
            resumeStartedAt: r.resumeStartedAt,
            waitId: r.waitId,
            projectId: r.projectId,
          },
        })),
        ...c3rows.map((r) => ({
          cls: "C3" as const,
          priority: r.priority as TaskPriority | null,
          fifoMs: r.resumeRequestedAt?.getTime() ?? 0,
          ref: {
            runId: r.id,
            runKind: r.runKind,
            companyId: r.companyId,
            workspaceMode: r.workspaceMode,
            rootRunId: r.rootRunId,
            parentRunId: r.parentRunId,
          },
        })),
      ];
    }
    const continuations = await readContinuations(pool, cap);

    // Accepted task requests join C1 at their original acceptance time. Ownership
    // is claimed only for the selected candidate; Git remains outside this transaction.
    const reservedC2 = await countOutstandingC2Claims(tx);
    const selfPreparation = sql`CASE WHEN ${taskLaunchIntents.state} IN ('preparing','run_bound') AND ${taskLaunchIntents.preparationIdentity} IS NOT NULL THEN 1 ELSE 0 END`;
    const pinnedHost = sql`coalesce(${taskLaunchIntents.effectiveExecutionHostId},
      (SELECT request.policy_host_id FROM task_launch_requests request WHERE request.id=${taskLaunchIntents.id}))`;
    const settledStatuses = sql.join(SETTLED_RUN_STATUSES.map((status) => sql`${status}`), sql`, `);
    const fullPinOrder = sql`CASE WHEN ${taskLaunchIntents.preparationIdentity} IS NULL
      AND ${taskLaunchIntents.runId} IS NULL
      AND ${pinnedHost}=ANY(${sql.param(fullHosts)}::text[]) THEN 1 ELSE 0 END`;
    function acceptedInPool(budget: Readonly<{ pool: "flow" | "agent"; live: number; cap: number }>): Promise<Array<{
      id: string; priority: TaskPriority | null; acceptedAt: Date;
    }>> {
      return tx
        .select({
          id: taskLaunchIntents.id,
          priority: tasks.priority,
          acceptedAt: taskLaunchIntents.acceptedAt,
        })
        .from(taskLaunchIntents)
        .innerJoin(tasks, eq(tasks.id, taskLaunchIntents.taskId))
        .innerJoin(projects, eq(projects.id, taskLaunchIntents.projectId))
        .where(
        sql`(
      ${taskLaunchIntents.state}='queued' AND ${taskLaunchIntents.dueAt}<=clock_timestamp()
      OR ${taskLaunchIntents.state}='preparing' AND ${taskLaunchIntents.leaseExpiresAt}<=clock_timestamp()
      OR ${taskLaunchIntents.state}='run_bound' AND ${taskLaunchIntents.dispatchCommittedAt} IS NULL AND ${taskLaunchIntents.dueAt}<=clock_timestamp()
    ) AND ${taskLaunchIntents.settingsSnapshot}->>'kind'=${budget.pool}
      AND NOT (${taskLaunchIntents.state}='run_bound' AND EXISTS (
        SELECT 1 FROM runs settled WHERE settled.id=${taskLaunchIntents.runId} AND settled.status IN (${settledStatuses})))
      AND NOT (${taskLaunchIntents.settingsSnapshot}->>'kind'='agent'
        AND ${taskLaunchIntents.state}='run_bound' AND EXISTS (
          SELECT 1 FROM runs preparing_agent WHERE preparing_agent.id=${taskLaunchIntents.runId}
            AND preparing_agent.status='Running'))
      AND (${selfPreparation}>0 OR (${budget.live + reservedC2}-${selfPreparation}<${budget.cap}
      AND (${taskLaunchIntents.basis}->>'kind'<>'automatic' OR ${taskLaunchIntents.settingsSnapshot}->>'kind'='agent' OR ${taskLaunchIntents.settingsSnapshot} ? 'serverExecution' OR (
        ${budget.live + reservedC2}-${selfPreparation}<${budget.cap - resolveAutoReserve()}
        AND (${projects.taskQueueSettings}->>'maxInFlightAuto' IS NULL OR
          ${automaticProjectFootprintSql(sql`${taskLaunchIntents.projectId}`)}-${selfPreparation}<(${projects.taskQueueSettings}->>'maxInFlightAuto')::integer)
      ))))`,
        )
        .orderBy(
          ...(fullHosts.length ? [fullPinOrder] : []),
          sql`${priorityWeightSql(tasks.priority)} desc`,
          asc(taskLaunchIntents.acceptedAt),
          asc(taskLaunchIntents.id),
        )
        .limit(100);
    }
    const acceptedRows = await acceptedInPool({ pool, live: liveCount, cap });
    const peerPool = pool === "flow" ? "agent" : "flow";
    const acceptedCandidates = (rows: typeof acceptedRows): AdmissionCandidate[] => rows.map((row) => ({
      cls: "C1", priority: row.priority, fifoMs: row.acceptedAt.getTime(), ref: { intentId: row.id },
    }));
    type HostSlot = Readonly<{ hostId: string; occupied: number; total: number }>;

    async function previewIntent(intent: typeof taskLaunchIntents.$inferSelect) {
      const [request] = await tx.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, intent.id));
      if (!request) return;
      try {
        return await previewFreshTaskLaunchHost(tx, intent, request);
      } catch (error) {
        if (!isMaisterError(error)) throw error;
        return undefined;
      }
    }

    async function previewRetention(candidate: AdmissionCandidate): Promise<HostSlot | undefined> {
      const { runId, companyId, runKind } = candidate.ref;
      if (!runId || companyId !== null || (runKind !== "flow" && runKind !== "agent")) return;
      const placed = await getLatestAssignment(tx, runId);
      if (!placed || placed.state !== "released") return;
      return previewRetainedHostSlot(tx, placed.executionHostId);
    }

    async function readPeerHead() {
      const { cap: peerCap, fence: peerFence } = await effectivePoolCap(tx, peerPool);
      if (peerFence) return;
      const live = await countLiveRuns(tx, peerPool);
      if (live >= peerCap) return;
      const candidates = orderAdmissions([
        ...acceptedCandidates(await acceptedInPool({ pool: peerPool, live, cap: peerCap })),
        ...await readContinuations(peerPool, peerCap),
      ]);
      for (const peer of candidates) {
        let host: HostSlot | undefined;
        if (typeof peer.ref.intentId === "string") {
          const [intent] = await tx.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, peer.ref.intentId));
          if (intent) host = await previewIntent(intent);
        } else host = await previewRetention(peer);
        if (host) return { peer, host };
      }
    }

    let opposingHead: ReturnType<typeof readPeerHead> | undefined;
    async function yieldLastSlotToPeer(candidate: AdmissionCandidate, host: HostSlot | undefined): Promise<boolean> {
      if (!host || host.occupied + 1 !== host.total) return false;
      opposingHead ??= readPeerHead();
      const contender = await opposingHead;
      if (!contender || contender.host.hostId !== host.hostId) return false;
      const delta = weightOf(candidate.priority) - weightOf(contender.peer.priority);
      if (delta) return delta < 0;
      const rank = CLASS_RANK[candidate.cls] - CLASS_RANK[contender.peer.cls];
      if (rank) return rank > 0;
      const { rows: [last] }: { rows: Array<{ pool: "flow" | "agent" }> } = await tx.execute(sql`
        SELECT awards.pool FROM (
          SELECT debit.pool, debit.reserved_at, debit.intent_id AS id
          FROM task_launch_host_reservations debit WHERE debit.host_id=${host.hostId}
          UNION ALL
          SELECT run.run_kind, debit.reserved_at, assignment.id
          FROM execution_host_slot_reservations debit
          JOIN execution_assignments assignment ON assignment.id=debit.assignment_id
          JOIN runs run ON run.id=assignment.run_id
          WHERE assignment.execution_host_id=${host.hostId} AND run.company_id IS NULL
            AND run.run_kind IN ('flow','agent')
            AND NOT EXISTS (SELECT 1 FROM task_launch_host_reservations first_debit WHERE first_debit.assignment_id=assignment.id)
        ) awards ORDER BY awards.reserved_at DESC, awards.id DESC LIMIT 1
      `);
      if (last) return last.pool === pool;
      const fifo = candidate.fifoMs - contender.peer.fifoMs;
      return fifo > 0 || (fifo === 0 &&
        String(candidate.ref.intentId ?? candidate.ref.runId).localeCompare(String(contender.peer.ref.intentId ?? contender.peer.ref.runId)) > 0);
    }

    // C2 — eligible fresh Backlog tasks, FLOW pool only. Cheap candidate rows are
    // fetched up front (ordered by weight); per-candidate eligibility + capacity
    // guards are resolved lazily during the claim loop (only for candidates that
    // out-rank the best run candidate), bounded by GATE_C2_SCAN_LIMIT.
    const c2rows: C2CandidateRow[] =
      pool === "flow"
        ? (await loadC2CandidateRows(tx)).slice(0, GATE_C2_SCAN_LIMIT)
        : [];

    if (
      continuations.length === 0 &&
      c2rows.length === 0 &&
      acceptedRows.length === 0
    ) {
      return null;
    }

    const candidates: AdmissionCandidate[] = [
      ...acceptedCandidates(acceptedRows),
      ...continuations,
      ...c2rows.map((r) => ({
        cls: "C2" as const,
        priority: r.priority as TaskPriority | null,
        fifoMs: r.createdAt?.getTime() ?? 0,
        ref: { taskId: r.taskId, candidate: r },
      })),
    ];

    const ordered = orderAdmissions(candidates);

    // C2 capacity-guard context (resolved live). The reserve guard (INV-8) counts
    // live flow runs PLUS outstanding C2 claims (Codex-2): a claim reserves a slot
    // before its run row exists, so concurrent lock-serialized gate calls each see
    // the prior call's committed claim and cannot over-admit past flowCap − reserve.
    const reserve = resolveAutoReserve();
    const outstandingClaims = await countOutstandingC2Claims(tx);
    const settingsByProject = new Map<string, TaskQueueSettings | null>();

    async function settingsFor(
      projectId: string,
    ): Promise<{ taskQueueSettings: TaskQueueSettings | null }> {
      if (!settingsByProject.has(projectId)) {
        const rows: Array<{ taskQueueSettings: TaskQueueSettings | null }> =
          await tx
            .select({ taskQueueSettings: projects.taskQueueSettings })
            .from(projects)
            .where(eq(projects.id, projectId));

        settingsByProject.set(projectId, rows[0]?.taskQueueSettings ?? null);
      }

      return { taskQueueSettings: settingsByProject.get(projectId) ?? null };
    }

    const nowMs = Date.now();
    const now = new Date();

    for (const cand of ordered) {
      const ref = cand.ref;

      if (typeof ref.intentId === "string") {
        const [intent] = await tx
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, ref.intentId));
        const owner = intent?.runId ? await getLatestAssignment(tx, intent.runId) : null;
        const executionHostId = owner?.executionHostId ?? intent?.effectiveExecutionHostId;
        if (executionHostId) {
          const reason = await readHostCapacityWaitReason(tx, executionHostId,
            owner?.state === "active" ? owner.id : undefined);
          if (reason) continue;
        }

        if (intent?.state === "run_bound")
          return {
            kind: "task_bound" as const,
            intentId: intent.id,
          };
        if (intent?.state === "queued" && await yieldLastSlotToPeer(cand, await previewIntent(intent))) continue;
        try {
          const claim = await claimTaskLaunchIntent(tx, ref.intentId);

          if (claim) return { kind: "task_intent" as const, claim };
        } catch (error) {
          if (!isMaisterError(error)) throw error;
          const { holdQueuedTaskLaunchIntent, deferQueuedTaskLaunchIntent } =
            await import("@/lib/tasks/launch-dispatch");

          if (isTaskLaunchAdmissionWait(error))
            await deferQueuedTaskLaunchIntent(tx, ref.intentId, error);
          else await holdQueuedTaskLaunchIntent(tx, ref.intentId, error);
        }
        continue;
      }
      if (liveCount >= cap) continue;

      if (cand.cls === "C1" || cand.cls === "C3") {
        if (await yieldLastSlotToPeer(cand, await previewRetention(cand))) continue;
        const runId = ref.runId as string;
        const runKind = ref.runKind as string;
        // These are historical/already-committed continuations, not first-dispatch
        // intents. Claim each row here so a locked candidate never stalls the sweep.
        const [claimedRun] = await tx
          .select({ id: runs.id })
          .from(runs)
          .where(
            and(
              eq(runs.id, runId),
              eq(runs.status, cand.cls === "C1" ? "Pending" : "NeedsInputIdle"),
              assignmentBudgetAllowsDispatchSql(sql`runs.id`),
            ),
          )
          .for("update", { skipLocked: true });

        if (!claimedRun) continue;
        const placed = await getLatestAssignment(tx, runId);
        if (placed && await readHostCapacityWaitReason(tx, placed.executionHostId,
          placed.state === "active" ? placed.id : undefined)) continue;

        // One writer per shared tree (ADR-099): skip a shared-mode candidate while
        // a writer sibling is active — applies to both queued and resuming runs.
        if (
          ref.workspaceMode === "shared" &&
          ref.rootRunId &&
          (await sharedWriterSiblingActive(tx, ref.rootRunId as string, runId))
        ) {
          log.debug(
            { runId, rootRunId: ref.rootRunId, cls: cand.cls },
            "promoteNextPending → shared-tree writer busy, skipping candidate",
          );
          continue;
        }

        // ADR-165 (D7): the SECOND Pending→Running edge. The same skip, so a
        // queued child is admitted here the moment a sibling leaves a
        // slot-holding status — which is what makes the cap a queue rather than
        // a stall.
        if (ref.parentRunId) {
          const active = await orchestratorActiveChildrenAtCap(
            tx,
            ref.parentRunId as string,
            runId,
          );

          if (active?.atCap) {
            log.debug(
              {
                childRunId: runId,
                parentRunId: ref.parentRunId,
                active: active.active,
                cap: active.cap,
                cls: cand.cls,
              },
              "[delegation.active-cap] skipping candidate — parent at its active-children cap",
            );
            continue;
          }
        }

        const isAgent = runKind === "agent";

        if (cand.cls === "C1") {
          if (runKind === "scratch") {
            // `runs` is already locked `FOR UPDATE SKIP LOCKED` by the candidate
            // query above. Lock `execution_assignments` (FOR SHARE) then
            // `scratch_runs` (FOR UPDATE) in canonical `runs -> execution_assignments -> scratch_runs`
            // order so stop and deadline checks are atomic before updating either table.
            const [lockedScratchRun] = await tx
              .select({
                id: runs.id,
                executionAssignmentId: runs.executionAssignmentId,
              })
              .from(runs)
              .where(and(eq(runs.id, runId), eq(runs.status, "Pending")));

            if (!lockedScratchRun) continue;
            if (lockedScratchRun.executionAssignmentId) {
              const [assignment] = await tx
                .select({
                  state: executionAssignments.state,
                  addressedStopRequestedAt:
                    executionAssignments.addressedStopRequestedAt,
                })
                .from(executionAssignments)
                .where(
                  eq(
                    executionAssignments.id,
                    lockedScratchRun.executionAssignmentId,
                  ),
                )
                .for("share");

              if (
                assignment?.state === "active" &&
                assignment.addressedStopRequestedAt !== null
              ) {
                continue;
              }
            }

            const [lockedScratch] = await tx
              .select({
                runId: scratchRuns.runId,
                preCreateStage: scratchRuns.preCreateStage,
                expired: sql<boolean>`(${scratchRuns.preCreateDeadlineAt} IS NOT NULL AND ${scratchRuns.preCreateDeadlineAt} <= clock_timestamp())`,
              })
              .from(scratchRuns)
              .where(eq(scratchRuns.runId, runId))
              .for("update");

            if (
              !lockedScratch ||
              lockedScratch.preCreateStage !== "ready_for_create" ||
              lockedScratch.expired
            ) {
              continue;
            }

            const leaseToken = randomUUID();
            const flipped: Array<{ projectId: string | null }> = await tx
              .update(runs)
              .set({
                status: "Running",
                startedAt: now,
                resumeStartedAt: now,
                // ADR-176 D4: every resumeStartedAt stamp in scheduler.ts must
                // reset the per-intent crash-recover budget in the same write.
                ...CRASH_RECOVER_BUDGET_RESET,
              })
              .where(
                and(
                  eq(runs.id, runId),
                  eq(runs.status, "Pending"),
                  workspacePreparationReadySql(sql`runs.id`),
                ),
              )
              .returning({ projectId: runs.projectId });

            if (flipped.length === 0) continue;

            await tx
              .update(scratchRuns)
              .set({
                preCreateStage: "claimed_for_create",
                preCreateLeaseToken: leaseToken,
                preCreateLeaseExpiresAt: sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`,
                preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
                updatedAt: now,
              })
              .where(
                and(
                  eq(scratchRuns.runId, runId),
                  eq(scratchRuns.preCreateStage, "ready_for_create"),
                ),
              );
            await assertPromotedHostCapacity(tx, runId);

            if (flipped[0].projectId !== null)
              await emitWebhookEvent({
                db: tx,
                type: "run.started",
                projectId: flipped[0].projectId,
                runId,
                data: { trigger: "queue_promote" },
              });

            return {
              kind: "scratch_create" as const,
              id: runId,
              leaseToken,
            };
          }

          if (ref.waitId && ref.projectId) {
            const admitted = await admitConditionWaitResume(tx, {
              runId,
              waitId: ref.waitId,
              projectId: ref.projectId,
            });

            if (!admitted) continue;
            await assertPromotedHostCapacity(tx, runId);

            return {
              kind: "run" as const,
              id: runId,
              isAgent: false,
              isResume: false,
              isScratchResume: false,
            };
          }

          // M19/M42: a checkpointed Pending run (acp session on its active session)
          // resumes via session/resume rather than re-running from step 0.
          // ADR-175: a queued RECOVER carries the same substep hazard the direct
          // path does — the recover claim stamped `current_step_id` and after a
          // crash every incarnation is terminal, so `loadActiveRunSession` can
          // rank a finished `gate-*` row first. Resolve the recover target's OWN
          // handle so the cap-full path and the direct path never disagree about
          // which context is being resumed.
          const targetAcpSessionId = isAgent
            ? null
            : await resumeHandleForQueuedRun(tx, runId);
          // A gate-only Recover has no parent ACP handle (a CLI/check action
          // completed before its gate crashed), but its durable recover marker
          // still requires driveResume, never a fresh runFlow dispatch.
          const isResume =
            !isAgent &&
            (targetAcpSessionId != null ||
              (runKind === "flow" && ref.resumeStartedAt != null));

          const flipped: Array<{ projectId: string | null }> = await tx
            .update(runs)
            .set(
              isResume
                ? {
                    status: "Running",
                    startedAt: now,
                    resumeStartedAt: now,
                    // ADR-176 D4: the scheduler's claim-marker write. A queued
                    // recover promoted here starts a fresh intent, so its
                    // per-run budget resets in the same transaction.
                    ...CRASH_RECOVER_BUDGET_RESET,
                  }
                : { status: "Running", startedAt: now },
            )
            .where(and(eq(runs.id, runId), eq(runs.status, "Pending")))
            .returning({ projectId: runs.projectId });

          if (flipped.length === 0) continue;
          await assertPromotedHostCapacity(tx, runId);

          if (flipped[0].projectId !== null)
            await emitWebhookEvent({
              db: tx,
              type: "run.started",
              projectId: flipped[0].projectId,
              runId,
              data: { trigger: "queue_promote" },
            });

          return {
            kind: "run" as const,
            id: runId,
            isResume,
            isAgent,
            isScratchResume: false,
          };
        }

        // C3 — answered-idle resume (cap-safe, the D2 reversal). The claim
        // transition DIFFERS by run kind (Codex-1):
        //   - agent → NeedsInputIdle → Running + startAgentSession (matches the
        //     existing agent idle-resume; agent transitions handle Running).
        //   - flow  → NeedsInputIdle → NeedsInput via markResumed (fresh keepalive,
        //     checkpoint cleared) — NOT Running. The flow resume driver's completion
        //     transitions (completeResumedStepAndHandoff, failResumedRun, rollback)
        //     are status-guarded on NeedsInput; flipping to Running would make them
        //     miss and strand the run Running forever. driveResume re-issues the
        //     session + delivers the stored intent while the run stays NeedsInput,
        //     exactly like the immediate (uncapped) HITL resume path.
        //   - scratch → NeedsInputIdle → Running through the SAME claim the
        //     respond route takes (`claimScratchIdleResume`), then a respawn with
        //     session/resume — never `markResumed` + the flow drive, which refuses
        //     a non-flow run and would strand it `NeedsInput` with no session.
        let claimedProjectId: string | null = null;

        if (runKind === "scratch") {
          const previous = await getLatestAssignment(tx, runId);
          const host = previous
            ? await getHostById(tx, previous.executionHostId)
            : null;

          if (!host || host.retiredAt || (host.kind === "outbound"
            ? !(await readActiveDeliveryLease(tx, host.id))?.effectiveOperations.includes("createSession")
            : host.readiness !== "ready")) {
            log.warn(
              { runId, assignmentId: previous?.id ?? null },
              "promoteNextPending → queued scratch resume has no ready host; left queued",
            );
            continue;
          }
          const { claimScratchIdleResume } =
            await import("@/lib/scratch-runs/idle-resume");
          const resumed = await claimScratchIdleResume(tx, runId, { host });

          if (resumed.outcome !== "claimed") continue;
          await assertPromotedHostCapacity(tx, runId);
          const [claimed]: Array<{ projectId: string | null }> = await tx
            .select({ projectId: runs.projectId })
            .from(runs)
            .where(eq(runs.id, runId));

          // A project-less assistant run has no project to attribute the
          // webhook to (ADR-097).
          if (claimed?.projectId)
            await emitWebhookEvent({
              db: tx,
              type: "run.started",
              projectId: claimed.projectId,
              runId,
              data: { trigger: "queue_resume" },
            });

          return {
            kind: "run" as const,
            id: runId,
            isResume: true,
            isAgent: false,
            isScratchResume: true,
            scratchClaim: resumed,
          };
        }
        if (isAgent) {
          // Resume on the parked generation's host. Dispatch verifies its live
          // identity outside this transaction; no consumer retains a tx handle.
          const previous = await getLatestAssignment(tx, runId);
          const host = previous
            ? await getHostById(tx, previous.executionHostId)
            : null;
          const [agentMeta]: Array<{ agentKind: string | null }> = await tx
            .select({ agentKind: runs.agentKind })
            .from(runs)
            .where(eq(runs.id, runId));
          const lease =
            host && host.kind === "outbound"
              ? await readActiveDeliveryLease(tx, host.id)
              : null;
          const outboundReady = Boolean(
            lease?.effectiveOperations.includes("createSession") &&
              (agentMeta?.agentKind !== "operational" ||
                (lease.effectiveOperations.includes(
                  "sendWorkspaceIntegrityCommand",
                ) &&
                  lease.effectiveOperations.includes(WORKSPACE_INTEGRITY))),
          );

          if (
            !host ||
            host.retiredAt ||
            (host.kind === "outbound"
              ? !outboundReady
              : host.readiness !== "ready")
          ) {
            log.debug(
              {
                runId,
                hostId: host?.id ?? null,
                agentKind: agentMeta?.agentKind ?? null,
              },
              "queued agent resume original host not ready; staying parked on original host",
            );
            continue;
          }
          let resumed: Awaited<ReturnType<typeof claimAgentIdleResumeInTransaction>>;
          try {
            resumed = await tx.transaction((sp: Db) =>
              claimAgentIdleResumeInTransaction(sp, runId, {
                placement: { host },
              }),
            );
          } catch (error) {
            const reason = isMaisterError(error) ? error.details?.reason : null;
            if (
              isMaisterError(error) &&
              error.code === "EXECUTOR_UNAVAILABLE" &&
              typeof reason === "string"
            ) {
              const permanentRevocation =
                reason === "project_binding_required" ||
                reason === "host_project_unauthorized" ||
                reason === "host_project_binding_missing" ||
                reason === "host_project_binding_stale" ||
                reason === "host_retired" ||
                reason === "host_identity_mismatch";
              if (permanentRevocation) {
                await tx
                  .update(runs)
                  .set({ resumeRequestedAt: null })
                  .where(
                    and(eq(runs.id, runId), eq(runs.status, "NeedsInputIdle")),
                  );
                revokedAgentResumes.push({
                  runId,
                  reason,
                  hostId: host.id,
                });
                log.warn(
                  { runId, hostId: host.id, reason },
                  "queued agent resume refused: execution host authorization revoked",
                );
                continue;
              }
              log.debug(
                { runId, hostId: host.id, reason },
                "queued agent resume temporarily blocked on original host; staying parked",
              );
              continue;
            }
            throw error;
          }

          if (!resumed.ok) continue;
          const [claimed]: Array<{ projectId: string | null }> = await tx
            .select({ projectId: runs.projectId })
            .from(runs)
            .where(eq(runs.id, runId));

          claimedProjectId = claimed.projectId;
          log.info(
            {
              runId,
              hostId: host.id,
              priorEpoch: previous?.epoch ?? null,
              newEpoch: resumed.assignment?.epoch ?? null,
            },
            "resumed agent run on original execution host",
          );
        } else {
          const question = await loadFlowQuestionCheckpointHost(tx, runId);

          if (question.kind === "blocked") continue;
          const previous =
            question.kind === "not_flow_question"
              ? await getLatestAssignment(tx, runId)
              : null;
          const host =
            question.kind === "ready"
              ? question.host
              : previous
                ? await getHostById(tx, previous.executionHostId)
                : await findActiveLocalHost(tx);

          const ready = host && !host.retiredAt && (host.kind === "outbound"
            ? question.kind === "ready" || Boolean(await readActiveDeliveryLease(tx, host.id))
            : host.readiness === "ready");
          if (!host || !ready) {
            log.warn(
              { runId, assignmentId: previous?.id ?? null },
              "queued Flow resume has no ready checkpoint host; left queued",
            );
            continue;
          }
          const resumed = await markResumed(runId, {
            db: tx,
            placement: { host },
          }).catch((error: unknown) => {
            const reason = isMaisterError(error) ? error.details?.reason : null;

            if (
              reason !== "node_question_responder_revoked" &&
              reason !== "node_question_resume_conflict" &&
              reason !== "node_question_checkpoint_unavailable" &&
              reason !== "node_question_closed"
            )
              throw error;

            log.info(
              { runId, reason },
              "queued Flow question resume changed before claim",
            );

            return null;
          });

          if (!resumed?.ok) continue;
          const flipped: Array<{ projectId: string | null }> = await tx
            .update(runs)
            .set({ resumeRequestedAt: null })
            .where(eq(runs.id, runId))
            .returning({ projectId: runs.projectId });

          claimedProjectId = flipped[0]?.projectId ?? null;
        }

        await assertPromotedHostCapacity(tx, runId);
        if (claimedProjectId !== null)
          await emitWebhookEvent({
            db: tx,
            type: "run.started",
            projectId: claimedProjectId,
            runId,
            data: { trigger: "queue_resume" },
          });

        return {
          kind: "run" as const,
          id: runId,
          isResume: true,
          isAgent,
          isScratchResume: false,
        };
      }

      // C2 — fresh Backlog task. Apply the capacity guards + per-candidate
      // eligibility, then CAS-claim queue_claimed_at (the two-phase claim, F1).
      const candidate = ref.candidate as C2CandidateRow;
      const settings = await settingsFor(candidate.projectId);

      if (!resolveEdgeDrain(settings)) continue; // INV-7
      if (!reserveAllowsC2(liveCount + outstandingClaims, cap, reserve)) {
        continue; // INV-8 (live runs + in-flight claims)
      }

      const liveAuto = await countLiveAutoFlowRuns(tx, candidate.projectId);

      if (!projectShareAllowsC2(liveAuto, resolveMaxInFlightAuto(settings))) {
        continue; // INV-9
      }

      const eligibility = await evaluateC2Candidate(tx, candidate, nowMs);

      if (eligibility.kind === "give-up") {
        const held = await giveUpC2TaskInTransaction(
          tx,
          candidate,
          eligibility,
        );

        log.info(
          {
            taskId: candidate.taskId,
            reason: eligibility.reason,
            held,
          },
          "promoteNextPending → C2 give-up evaluated",
        );
        continue;
      }

      if (eligibility.kind === "skip") continue;

      const claimed: Array<{ id: string }> = await tx
        .update(tasks)
        .set({ queueClaimedAt: now })
        .where(
          and(
            eq(tasks.id, candidate.taskId),
            isNull(tasks.queueClaimedAt),
            // Claimless admitters (poll backstop, manual Launch, crash recover)
            // run outside the scheduler lock, so the task's flow runs can change
            // between the verdict's reads and this write: re-check them against
            // what the verdict saw.
            not(
              unseenOrLiveFlowRunExists(
                tx,
                candidate.taskId,
                eligibility.latestFlowRunStartedAt,
              ),
            ),
          ),
        )
        .returning({ id: tasks.id });

      if (claimed.length === 0) {
        log.info(
          { taskId: candidate.taskId, projectId: candidate.projectId },
          "[FIX:c2-claim] promoteNextPending → C2 claim refused — the task's flow runs changed since the eligibility read",
        );
        continue;
      }

      log.info(
        { taskId: candidate.taskId, projectId: candidate.projectId },
        "promoteNextPending → C2 claimed fresh Backlog task",
      );

      return { kind: "c2" as const, candidate };
    }

    return null;
  });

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
    const candidate = decision.candidate;

    if (!launchC2Fn) {
      try {
        const { enqueueQualifiedAutomaticTaskLaunch } =
          await import("@/lib/tasks/launch-automatic-enqueue");
        const intent = await enqueueQualifiedAutomaticTaskLaunch(
          db,
          candidate.taskId,
        );

        log.info(
          {
            taskId: candidate.taskId,
            intentId: intent?.intentId ?? null,
            basis: intent?.basis ?? null,
            state: intent?.state ?? null,
          },
          "automatic task acceptance reconciled",
        );
      } catch (error) {
        log.warn(
          {
            taskId: candidate.taskId,
            code: isMaisterError(error) ? error.code : "UNKNOWN",
            reason: isMaisterError(error)
              ? error.details?.reason
              : "automatic_acceptance_failed",
          },
          "automatic task acceptance deferred",
        );
        await clearC2Claim(db, candidate.taskId);

        return { promotedRunId: null };
      }
      await clearC2Claim(db, candidate.taskId);

      return promoteNextPending({ ...opts, db });
    }
    const doLaunch = async (): Promise<string | null> => {
      try {
        const res = await launchC2Fn(candidate.taskId);

        await clearC2Claim(db, candidate.taskId);
        log.info(
          { taskId: candidate.taskId, runId: res.runId, status: res.status },
          "promoteNextPending → C2 launched fresh Backlog run",
        );

        return res.runId;
      } catch (err) {
        await clearC2Claim(db, candidate.taskId);

        if (isTerminalLaunchRefusal(err)) {
          await giveUpC2Task(db, candidate, {
            reason: "auto_launch_stale_flow",
            detail: err instanceof Error ? err.message : String(err),
          });
        } else {
          log.warn(
            {
              taskId: candidate.taskId,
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

  // The dispatch is fire-and-forget by design — a freed slot must not block on
  // a paid turn — so nothing awaits what the callback hands back, and a promise
  // it returns carries no handler of its own. Without this catch an ordinary
  // rejection (a task row deleted under the promoted run, a PRECONDITION, a
  // transport blip) escapes as a process-level unhandled rejection that in a
  // Next.js server can take the process down. Every override used to carry its
  // own catch and three of them shipped without one; this is the single place
  // that cannot be forgotten. Sync throws land here too — the callback runs in
  // a microtask, so there is no caller frame left to receive them.
  const dispatch = (fn: DispatchFn, runId: string, message: string) => {
    const onFailure = (err: unknown) => {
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
        // `fn` is called in THIS microtask, not a later one — callers assert on
        // what the dispatch did as soon as `promoteNextPending` resolves.
        // `Promise.resolve` hands back a native promise unchanged, so the catch
        // lands on the dispatch's own promise without delaying it.
        void Promise.resolve(fn(runId)).catch(onFailure);
      } catch (err) {
        onFailure(err);
      }
    });
  };

  // decision.kind === "scratch_create" (C1 prepared host-owned Scratch): dispatch
  // exclusively to the Scratch create owner — never to runFlow.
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

  // decision.kind === "run" (C1 or C3): dispatch outside the lock.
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

// Helper exported so tests can compute cap without env mocking.
export function _maxConcurrentRunsFromEnv(): number {
  return capFromEnv();
}

// Reserved drizzle sql helper kept exported so the runner can build
// custom queries without a second import line. Currently unused
// externally — keep for follow-up M5+ work where the scheduler grows
// the cap into a per-project policy.
export const _sqlBuilder = sql;
