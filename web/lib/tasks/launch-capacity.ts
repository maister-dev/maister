import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";

import { taskLaunchIntents } from "@/lib/db/schema";

/**
 * Match startBoundTaskLaunch before ranking accepted intents. A missing
 * dispatch receipt alone cannot make a parked agent eligible for first
 * dispatch again. Its continuation must pass the separate resume gates.
 */
export function boundAgentDispatchEligibleSql(): SQL<boolean> {
  return sql<boolean>`(
    ${taskLaunchIntents.state} <> 'run_bound'
    OR ${taskLaunchIntents.settingsSnapshot}->>'kind' <> 'agent'
    OR EXISTS (
      SELECT 1 FROM runs bound_agent
      WHERE bound_agent.id = ${taskLaunchIntents.runId} AND bound_agent.status = 'Pending'
    )
  )`;
}

/** A bound Pending intent retains its slot until the Running transition takes it over. */
export async function countTaskLaunchPreparationSlots(
  db: Pick<Db, "execute">,
  pool: "flow" | "agent",
): Promise<number> {
  const rows = await db.execute<{
    n: string;
  }>(sql`SELECT count(*)::text n FROM task_launch_intents intent
    LEFT JOIN runs bound ON bound.id=intent.run_id
    WHERE intent.preparation_identity IS NOT NULL AND intent.settings_snapshot->>'kind'=${pool}
      AND (intent.state='preparing' OR intent.state='run_bound' AND intent.dispatch_committed_at IS NULL AND bound.status='Pending')`);

  return Number(rows.rows[0]?.n ?? 0);
}

/** Qualification basis and the C2 auto-drain capacity policy are separate axes. */
export function isAutomaticTaskLaunchDrain(
  intent: Pick<
    typeof taskLaunchIntents.$inferSelect,
    "basis" | "settingsSnapshot"
  > &
    Partial<Pick<typeof taskLaunchIntents.$inferSelect, "executionWitness">>,
): boolean {
  if (intent.basis.kind !== "automatic") return false;
  if (
    intent.settingsSnapshot.version === 2 &&
    intent.settingsSnapshot.serverExecution
  ) {
    return false;
  }
  if (intent.settingsSnapshot.kind === "flow") return true;

  return (
    intent.settingsSnapshot.kind === "agent" &&
    intent.executionWitness?.role === "primary"
  );
}

/** SQL equivalent for ranking and reclaiming a paused queue. */
export function automaticTaskLaunchDrainSql(): SQL<boolean> {
  return sql<boolean>`(
    ${taskLaunchIntents.basis}->>'kind' = 'automatic'
    AND NOT ${taskLaunchIntents.settingsSnapshot} ? 'serverExecution'
    AND (${taskLaunchIntents.settingsSnapshot}->>'kind' = 'flow'
      OR coalesce(${taskLaunchIntents.executionWitness}->>'role' = 'primary', false))
  )`;
}
