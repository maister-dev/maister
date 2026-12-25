import { createE2EDbPool } from "./db";

import { resolvePostgresDbUrl } from "@/lib/db/postgres-url";

// A retry preview covers every eligible runner. Coordinate only the settings
// mutation and its competing preview in this invocation's database. Never
// lock production tables or block the Web admission worker.
export async function holdRunnerCatalog(
  scope: AsyncDisposableStack,
): Promise<void> {
  const pool = createE2EDbPool(resolvePostgresDbUrl());

  scope.defer(() => pool.end());
  const client = await pool.connect();

  scope.defer(() => client.release(true));
  await client.query(
    "SELECT pg_advisory_lock(hashtextextended('e2e-runner-catalog', 0))",
  );
}
