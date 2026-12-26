import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import pino from "pino";

import { afterPersistentAgentPark, applyPersistentAgentPark } from "./park";

import { getDb } from "@/lib/db/client";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

// M37 Phase 8 (ADR-099): a persistent swarm member PARKS on a clean end_turn
// instead of finalizing — it stays addressable for the next re-message. The
// CAS Running → NeedsInputIdle keeps acp_session_id (the resume handle), stamps
// checkpoint_at, refreshes acp_session_id if the latest turn produced a newer
// one, and frees the agent-pool slot. NO run-terminal domain event fires (it is
// not terminal). A genuine failure/crash still goes through finalizeAgentRun.
export async function parkPersistentAgent(
  runId: string,
  opts: { db?: ExecutionDb | NodePgDatabase } = {},
): Promise<{ parked: boolean }> {
  const _db = (opts.db ?? getDb()) as ExecutionDb;

  const application = await _db.transaction((tx: ExecutionDb) =>
    applyPersistentAgentPark(tx, runId),
  );

  await afterPersistentAgentPark(_db, runId, application).catch(
    (error: unknown) => {
      log.warn(
        { runId, errorType: error instanceof Error ? error.name : "unknown" },
        "agent park promotion deferred to scheduler",
      );
    },
  );

  return { parked: application.parked };
}
