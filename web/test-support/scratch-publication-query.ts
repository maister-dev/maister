import type { SQL } from "drizzle-orm";
import type { scratchRuns } from "@/lib/db/schema";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { PgDialect } from "drizzle-orm/pg-core";

export type ScratchPublicationFixtureRow = Record<string, unknown> &
  Pick<
    typeof scratchRuns.$inferSelect,
    "runId" | "projectId" | "personalMemoryProtectedAt"
  >;

export function executeScratchPublicationQuery(
  query: SQL,
  scratchRows: readonly ScratchPublicationFixtureRow[],
): Awaited<ReturnType<SqlTransaction["execute"]>> {
  const { sql, params } = new PgDialect().sqlToQuery(query);

  if (
    sql.trim().replace(/\s+/g, " ") !==
    "SELECT project_id, personal_memory_protected_at, branch_source_run_id FROM scratch_runs WHERE run_id=$1 FOR UPDATE"
  ) {
    throw new Error(`Unsupported promotion fixture query: ${sql}`);
  }

  const scratch = scratchRows.find((row) => row.runId === params[0]);

  return {
    rows: scratch
      ? [
          {
            project_id: scratch.projectId,
            personal_memory_protected_at: scratch.personalMemoryProtectedAt,
            branch_source_run_id: scratch.branchSourceRunId ?? null,
          },
        ]
      : [],
  };
}
