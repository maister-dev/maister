import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { Db } from "@/lib/execution-host/db";

import { eq, sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "shared-run",
  level: process.env.LOG_LEVEL ?? "info",
});

const conversationColumnPresent = new WeakMap<object, boolean>();

function clientCacheKey(db: unknown): object | undefined {
  if (!db || typeof db !== "object") return undefined;
  const candidate = db as { $client?: object; session?: { client?: object } };
  return candidate.$client ?? candidate.session?.client;
}

/** Pre-0573 upgrade transactions have no private conversations column yet. */
export async function hasRunsAgentConversationIdColumn(
  db: Partial<Pick<Db, "execute">>,
): Promise<boolean> {
  if (typeof db.execute !== "function") return true;
  const cacheKey = clientCacheKey(db);
  if (cacheKey && conversationColumnPresent.get(cacheKey)) {
    return true;
  }

  const result = await db.execute(sql`
    SELECT 1
    FROM pg_attribute
    WHERE attrelid = to_regclass('runs')
      AND attname = 'agent_conversation_id'
      AND NOT attisdropped
  `);
  const rows = Array.isArray((result as { rows?: unknown[] } | null)?.rows)
    ? (result as { rows: unknown[] }).rows
    : null;
  if (!rows) return true;

  if (rows.length > 0) {
    if (cacheKey) conversationColumnPresent.set(cacheKey, true);
    return true;
  }

  return false;
}

/** Pre-0573 upgrade transactions have no private conversations column yet. */
export async function sharedRunPredicate(
  db: Partial<Pick<Db, "execute">>,
  runId: string,
): Promise<SQL> {
  return (await hasRunsAgentConversationIdColumn(db))
    ? sharedRunById(runId)
    : eq(runs.id, runId);
}

/** Shared Run surfaces never expose private turn IDs, even to their owner. */
export function sharedRunById(runId: string): SQL {
  return sql`${runs.id} = ${runId} AND ${runs.agentConversationId} IS NULL`;
}

/** Gate shared effects before arming a wake, formatting a payload or allocating an event. */
export async function assertSharedOutboxRun(
  db: Pick<Db, "select"> | SqlTransaction,
  runId: string,
): Promise<void> {
  const predicate = sharedRunById(runId);
  const [run] =
    "select" in db
      ? await db.select({ id: runs.id }).from(runs).where(predicate)
      : (await db.execute(sql`SELECT id FROM runs WHERE ${predicate}`)).rows;

  if (!run) {
    const reason = "run_unavailable";

    log.warn({ surface: "shared_outbox", reason }, "Shared event denied");
    throw new MaisterError("PRECONDITION", "Run is unavailable", {
      details: { reason },
    });
  }
}
