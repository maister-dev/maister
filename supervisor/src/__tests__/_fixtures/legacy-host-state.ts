import type { DatabaseSync } from "node:sqlite";

/** Remove empty v32 structures before reconstructing a predecessor fixture. */
export function removeIsolationStoreSchema(db: DatabaseSync): void {
  const exists = db
    .prepare(
      "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='isolation_process_scopes'",
    )
    .get();

  if (!exists) return;
  if (db.prepare("SELECT 1 FROM isolation_process_scopes LIMIT 1").get())
    throw new Error(
      "Cannot rewind a fixture with retained isolation ownership",
    );
  const triggers = db
    .prepare(
      `SELECT name FROM sqlite_schema
    WHERE type='trigger' AND name GLOB 'isolation_scope_*'`,
    )
    .all() as Array<{ name: string }>;

  for (const { name } of triggers) {
    if (!/^[a-z_]+$/u.test(name))
      throw new Error("Unexpected isolation trigger identifier");
    db.exec(`DROP TRIGGER ${name}`);
  }
  db.exec("DROP TABLE isolation_process_scopes");
}

/** Reconstruct a pre-v19 store from test data written through the current API. */
export function removeWorkspaceExecutionSchema(db: DatabaseSync): void {
  removeIsolationStoreSchema(db);
  db.exec(`
    DROP TRIGGER IF EXISTS seed_workspace_execution_state;
    DROP TABLE IF EXISTS workspace_execution_state;
  `);
}
