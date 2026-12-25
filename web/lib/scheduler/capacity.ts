import "server-only";

import type { RunKind } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { HostCapacityWaitReason } from "@/lib/execution-host/host-capacity";

import { and, count, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { runs } from "@/lib/db/schema";
import {
  HOST_PRESSURED_REASON,
  localHostPressuredSince,
} from "@/lib/execution-host/host-pressure";
import { configuredAdditionalExecutionEndpoints } from "@/lib/execution-host/selected-endpoint";
import { librarianConfig } from "@/lib/librarian/config";
import { SLOT_HOLDING_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { countTaskLaunchPreparationSlots } from "@/lib/tasks/launch-capacity";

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
