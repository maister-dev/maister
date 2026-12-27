import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { platformAcpRunners } from "@/lib/db/schema";

import { sql } from "drizzle-orm";

type HistoricalPlatformRunner = Pick<
  typeof platformAcpRunners.$inferInsert,
  | "id"
  | "adapter"
  | "capabilityAgent"
  | "model"
  | "provider"
  | "env"
  | "permissionPolicy"
  | "readinessStatus"
  | "readinessReasons"
  | "enabled"
>;

/** Use the installed columns from 0063 rather than emitting later Drizzle defaults. */
export async function insertHistoricalPlatformRunner(
  db: Pick<NodePgDatabase, "execute">,
  runner: HistoricalPlatformRunner,
): Promise<void> {
  await db.execute(sql`
    INSERT INTO platform_acp_runners (
      id, adapter, capability_agent, model, provider, env, permission_policy,
      readiness_status, readiness_reasons, enabled
    )
    VALUES (
      ${runner.id}, ${runner.adapter}, ${runner.capabilityAgent}, ${runner.model},
      ${JSON.stringify(runner.provider)}::jsonb, ${JSON.stringify(runner.env ?? {})}::jsonb,
      ${runner.permissionPolicy ?? "default"}, ${runner.readinessStatus ?? "Unknown"},
      ${JSON.stringify(runner.readinessReasons ?? [])}::jsonb, ${runner.enabled ?? true}
    )
  `);
}
