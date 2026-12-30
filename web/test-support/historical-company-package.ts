import type { StartedPostgresTestDb } from "./pg-container";
import type { InstallPackageRevisionResult } from "@/lib/packages/attach";

import { sql } from "drizzle-orm";

import { installPackageRevision } from "@/lib/packages/attach";

/** Run the real package importer against a session-local catalog, then retain
 * only columns present in the original company Flow schema (0236 or 0247).
 * A package depending on post-0558 routing guidance cannot be represented.
 */
export async function installHistoricalCompanyPackage(input: {
  db: StartedPostgresTestDb["db"];
  source: string;
  version: string;
}): Promise<InstallPackageRevisionResult> {
  return input.db.transaction(async (tx) => {
    await tx.execute(sql`CREATE TEMP TABLE agents (
      LIKE public.agents INCLUDING ALL,
      route_when text CHECK (route_when IS NULL)
    ) ON COMMIT DROP`);
    const installed = await installPackageRevision({
      source: input.source,
      version: input.version,
      db: tx,
    });
    // LIKE preserves the historical column order and types. Never alter the
    // public table or advance the migration boundary for a current writer.
    await tx.execute(sql`ALTER TABLE pg_temp.agents DROP COLUMN route_when`);
    const retained = await tx.execute<{ id: string }>(sql`
      INSERT INTO public.agents SELECT * FROM pg_temp.agents RETURNING id
    `);
    const ids = new Set(retained.rows.map(({ id }) => id));
    const stems = installed.manifest.inventory.platformAgents;
    if (
      !ids.size ||
      ids.size !== stems.length ||
      stems.some((stem) => !ids.has(`${installed.name}:${stem}`))
    )
      throw new Error(
        "Historical company catalog does not match the installed package",
      );
    return installed;
  });
}
