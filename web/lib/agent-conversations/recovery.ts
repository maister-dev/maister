import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";
import pino from "pino";

import { buildAuthorizedPrompt } from "./prompt-authority";
import { startConversationTurn } from "./dispatch";
import {
  releaseSettledConversation,
  settleConversationFailure,
} from "./settlement";

import { isMaisterError } from "@/lib/errors";

const log = pino({
  name: "private-turn-recovery",
  level: process.env.LOG_LEVEL ?? "info",
});

type Candidate = {
  id: string;
  settled: boolean;
  stop: boolean;
  queued: boolean;
  expired: boolean;
  failed: boolean;
  issued: boolean;
  lost: boolean;
};

// The pending placement can already own an empty workspace or a preparation command.
// Abandoning the Run alone would leak that placement and unblock a second turn.
async function recoverOne(db: Db, row: Candidate): Promise<void> {
  if (row.settled) {
    await releaseSettledConversation(db, row.id);
    return;
  }
  if (row.expired || row.stop || row.failed || row.lost) {
    const reason = row.expired
      ? row.queued
        ? "queue_expired"
        : "exec_expired"
      : row.queued || row.stop
        ? "cancelled"
        : row.lost
          ? "crashed"
          : "failed";
    await settleConversationFailure(db, row.id, reason);
    return;
  }
  try {
    // A revoked queued turn can no longer enter C1. An issued prompt is still
    // subject to the same authority check until it is fully retired.
    if (row.queued || row.issued) {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL lock_timeout='250ms'`);
        await buildAuthorizedPrompt(tx, row.id);
      });
      return;
    }
    await startConversationTurn(db, row.id);
  } catch (error) {
    if (
      !isMaisterError(error) ||
      error.code === "CRASH" ||
      error.code === "EXECUTOR_UNAVAILABLE"
    )
      throw error;
    if (error.details?.reason === "turn_not_active") return;
    log.warn({ code: error.code }, "Private execution authority changed");
    await settleConversationFailure(db, row.id, "cancelled");
  }
}

/** Scan a bounded keyset. Locks only cover selection. Every effect has its own
 * CAS and receipt so a dead worker never needs a separate lease to be reclaimed. */
export async function recoverConversationTurns(
  db: Db,
  after: string | null = null,
): Promise<string | null> {
  const { rows } = await db.execute<Candidate>(sql`
    SELECT r.id,t.settled_at IS NOT NULL AS settled,t.stop_requested_at IS NOT NULL AS stop,
      t.disposition='queued' AS queued,
      CASE WHEN t.disposition='queued' THEN t.queue_deadline_at ELSE t.exec_deadline_at END <= clock_timestamp() AS expired,
      EXISTS(SELECT 1 FROM execution_commands c WHERE c.run_id=r.id
        AND c.kind IN ('session.create','workspace.prepare','workspace.materialize') AND c.state IN ('failed','fenced')) AS failed,
      EXISTS(SELECT 1 FROM execution_commands c WHERE c.run_id=r.id AND c.kind='session.prompt') AS issued,
      NOT EXISTS(SELECT 1 FROM execution_assignments a WHERE a.run_id=r.id AND a.id=r.execution_assignment_id AND a.state='active') AS lost
    FROM project_agent_conversation_turns t JOIN runs r ON r.id=t.run_id AND r.agent_conversation_id=t.conversation_id
    WHERE t.released_at IS NULL AND (${after}::text IS NULL OR t.run_id>${after})
    ORDER BY t.run_id LIMIT 8 FOR UPDATE OF r,t SKIP LOCKED`);
  for (const row of rows) {
    try {
      await recoverOne(db, row);
    } catch (error) {
      log.error(
        { code: isMaisterError(error) ? error.code : "recovery_deferred" },
        "Private execution requires reconciliation",
      );
    }
  }
  if (rows.length)
    log.debug({ scanned: rows.length }, "Checked private execution leases");
  return rows.length === 8 ? rows[rows.length - 1].id : null;
}

// The continuation worker owns its own position. Keep the periodic sweep's
// independent keyset between ticks so long-lived peers cannot starve the tail.
const sweepPositions = new WeakMap<Db, string>();
export async function recoverScheduledConversations(db: Db): Promise<void> {
  const after = await recoverConversationTurns(db, sweepPositions.get(db));
  if (after === null) sweepPositions.delete(db);
  else sweepPositions.set(db, after);
}
