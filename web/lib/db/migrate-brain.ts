import type { PoolClient } from "pg";

import "@/lib/load-env";

import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { Pool } from "pg";
import pino from "pino";

import { findPendingBrainMigrations } from "./check-migrations";
import { configureMigrationSession } from "./migration-session";
import { maskDbUrl, resolvePostgresDbUrl } from "./postgres-url";

// Project Brain migration lineage (ADR-122). Runs the HAND-AUTHORED `brain_*` +
// `CREATE EXTENSION vector` migrations from a SEPARATE folder into a SEPARATE
// ledger table (`drizzle.__drizzle_brain_migrations`). The main migrator
// (`migrate.ts`) hardcodes `./lib/db/migrations` → `drizzle.__drizzle_migrations`;
// sharing one ledger across both lineages would corrupt migration accounting.
// Runs AFTER `db:migrate` (brain FKs reference `projects`/`runs`).

const log = pino({ name: "db:migrate:brain" });

async function main(): Promise<void> {
  const url = resolvePostgresDbUrl();

  log.info(
    { driver: "postgres", url: maskDbUrl(url) },
    "running brain-lineage migrations",
  );
  const pool = new Pool({ connectionString: url });
  let client: PoolClient | undefined;

  try {
    client = await pool.connect();
    await configureMigrationSession(client);
    const db = drizzle(client);
    const pending = await findPendingBrainMigrations(db);

    await migrate(db, {
      migrationsFolder: "./lib/db/brain-migrations",
      migrationsTable: "__drizzle_brain_migrations",
    });
    log.info(
      { appliedCount: pending.length, appliedTags: pending },
      "[BrainMigrate] brain migrations applied",
    );
  } finally {
    client?.release();
    await pool.end();
  }
}

main().catch((err) => {
  log.error({ err }, "[BrainMigrate] brain migration failed");
  process.exit(1);
});
