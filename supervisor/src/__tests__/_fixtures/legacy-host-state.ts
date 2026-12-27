import type { DatabaseSync } from "node:sqlite";

/** Remove the empty v34 sidecar and its cross-owner guards from a test fixture. */
export function removeIsolationMcpFacadeSchema(db: DatabaseSync): void {
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='isolation_mcp_facades'",
      )
      .get()
  )
    return;
  if (db.prepare("SELECT 1 FROM isolation_mcp_facades LIMIT 1").get())
    throw new Error(
      "Cannot rewind a fixture with retained MCP facade ownership",
    );
  const triggers = db
    .prepare(
      "SELECT name FROM sqlite_schema WHERE type='trigger' AND name GLOB 'isolation_mcp_facade_*'",
    )
    .all() as Array<{ name: string }>;

  for (const { name } of triggers) {
    if (!/^[a-z_]+$/u.test(name))
      throw new Error("Unexpected MCP facade trigger identifier");
    db.exec(`DROP TRIGGER ${name}`);
  }
  db.exec("DROP TABLE isolation_mcp_facades");
}

/** Remove the empty v33 sidecar before reconstructing a predecessor fixture. */
export function removeProtectedSessionHomeSchema(db: DatabaseSync): void {
  removeIsolationMcpFacadeSchema(db);
  if (
    !db
      .prepare(
        "SELECT 1 FROM sqlite_schema WHERE type='table' AND name='protected_session_homes'",
      )
      .get()
  )
    return;
  if (db.prepare("SELECT 1 FROM protected_session_homes LIMIT 1").get())
    throw new Error(
      "Cannot rewind a fixture with retained protected HOME ownership",
    );
  db.exec(`
    DROP TRIGGER protected_session_home_slot_guard;
    DROP TRIGGER protected_session_home_insert_guard;
    DROP TRIGGER protected_session_home_update_guard;
    DROP TRIGGER protected_session_home_delete_guard;
    DROP TRIGGER protected_session_home_create_receipt;
    DROP TRIGGER protected_session_home_checkpoint_event;
    DROP TABLE protected_session_homes;
    ALTER TABLE isolation_process_scopes DROP COLUMN acp_slot;
  `);
}

/** Remove empty isolation structures before reconstructing a predecessor fixture. */
export function removeIsolationStoreSchema(db: DatabaseSync): void {
  removeProtectedSessionHomeSchema(db);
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
