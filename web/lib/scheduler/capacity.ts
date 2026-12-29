import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { RunKind } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { HostCapacityWaitReason } from "@/lib/execution-host/host-capacity";
import type { SQL } from "drizzle-orm";

import { and, count, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  HOST_PRESSURED_REASON,
  localHostPressuredSince,
} from "@/lib/execution-host/host-pressure";
import { configuredAdditionalExecutionEndpoints } from "@/lib/execution-host/selected-endpoint";
import { librarianConfig } from "@/lib/librarian/config";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { SLOT_HOLDING_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { ATTACHMENT_CAPACITY_WAIT_REASON } from "@/lib/scheduler/attachment-capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { countTaskLaunchPreparationSlots } from "@/lib/tasks/launch-capacity";

export {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForIntent,
  checkAttachmentCapacityForLink,
  checkAttachmentCapacityForRun,
  countAttachmentSlotUsage,
  resolveAttachmentByProjectAgent,
  resolveAttachmentForIntent,
  resolveAttachmentForRun,
  type AttachmentCapacitySnapshot,
  type AttachmentCapacityTarget,
} from "@/lib/scheduler/attachment-capacity";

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

export const POOL_RUN_KINDS: Readonly<
  Record<SchedulerPool, readonly RunKind[]>
> = {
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

export function capFromEnv(): number {
  return parseCapEnv(process.env.MAISTER_MAX_CONCURRENT_RUNS, DEFAULT_CAP);
}

export function agentCapFromEnv(): number {
  return parseCapEnv(
    process.env.MAISTER_MAX_CONCURRENT_AGENTS,
    DEFAULT_AGENT_CAP,
  );
}

export function assistantCapFromEnv(): number {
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

export type PoolCapFence =
  | typeof HOST_PRESSURED_REASON
  | HostCapacityWaitReason
  | typeof ATTACHMENT_CAPACITY_WAIT_REASON;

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
      const {
        rows: [available],
      } = (await tx.execute(sql`
        SELECT EXISTS (SELECT 1 FROM execution_host_delivery delivery
          JOIN execution_host_enrollments enrollment ON enrollment.host_id = delivery.host_id
          WHERE delivery.closed_at IS NULL AND delivery.expires_at > statement_timestamp()
            AND enrollment.credential_revoked_at IS NULL) AS present
      `)) as { rows: Array<{ present: boolean }> };

      if (available.present)
        return { cap: capForPool(pool), fence: null, pressuredSince: null };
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
  dbOrTx: Pick<Db, "select" | "execute">,
  pool: SchedulerPool = "flow",
): Promise<number> {
  const liveRows: Array<{ count: number }> = await dbOrTx
    .select({ count: count() })
    .from(runs)
    .where(
      and(
        inArray(runs.status, [...SLOT_HOLDING_RUN_STATUSES]),
        inArray(runs.runKind, POOL_RUN_KINDS[pool]),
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

export type CapacityTx = {
  execute: (query: SQL) => Promise<unknown>;
  select: (fields: { count: SQL<number> }) => {
    from: (table: typeof runs) => {
      where: (
        predicate: SQL | undefined,
      ) => PromiseLike<Array<{ count: number }>>;
    };
  };
};

export type CapacityDb = {
  transaction: <T>(fn: (tx: CapacityTx) => Promise<T>) => Promise<T>;
};

export async function assertScratchCapacityAvailable(
  opts: { db?: Db | NodePgDatabase<Record<string, never>> | CapacityDb } = {},
): Promise<ScratchCapacityDecision> {
  const db = opts.db ?? getDb();

  return db.transaction((tx) => assertScratchCapacityAvailableInTransaction(tx));
}

export async function assertScratchCapacityAvailableInTransaction(
  tx: Pick<Db, "select" | "execute"> | CapacityTx,
): Promise<ScratchCapacityDecision> {
  assertUpgradeMaintenanceAllows("run_admission");
  const cap = capFromEnv();
  const dbTx = tx as Pick<Db, "select" | "execute">;

  await takeSchedulerLock(dbTx);

  const liveRows = await dbTx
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
    (await countTaskLaunchPreparationSlots(dbTx, "flow"));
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
// independent of the flow/scratch and agent budgets.
export async function assertAssistantCapacityAvailable(
  opts: { db?: Db | NodePgDatabase<Record<string, never>> | CapacityDb } = {},
): Promise<ScratchCapacityDecision> {
  const db = opts.db ?? getDb();

  return db.transaction((tx) =>
    assertAssistantCapacityAvailableInTransaction(tx),
  );
}

/** Live Studio assistant runs (the separate assistant budget). The caller
 * holds the scheduler lock. */
export async function countLiveAssistantRuns(
  tx: Pick<Db, "select"> | Pick<CapacityTx, "select">,
): Promise<number> {
  const liveRows = await (tx as Pick<Db, "select">)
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
  tx: Pick<Db, "select" | "execute"> | CapacityTx,
): Promise<ScratchCapacityDecision> {
  assertUpgradeMaintenanceAllows("run_admission");
  const cap = assistantCapFromEnv();

  await takeSchedulerLock(tx as Pick<Db, "execute">);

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
