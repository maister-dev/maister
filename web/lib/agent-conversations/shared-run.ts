import "server-only";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { Db } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";
import pino from "pino";

import { runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "shared-run",
  level: process.env.LOG_LEVEL ?? "info",
});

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
