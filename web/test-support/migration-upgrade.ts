import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { readFile } from "node:fs/promises";

import { readMigrationFiles } from "drizzle-orm/migrator";
import { migrate } from "drizzle-orm/node-postgres/migrator";

/** Fields introduced in 0490 stay absent from the provenance of historical Runs. */
export const memoryAuthoringRunDefaults = {
  knowledge_language: null,
  lesson_suggestion_generation: null,
  memory_authoring_command_id: null,
  memory_authoring_revision_id: null,
} as const;

/** The isolation migration preserves unknown authority for historical Runs. */
export const isolationRunDefaults = {
  isolation_capture_version: null,
  isolation_decisions: null,
} as const;

/** ADR-255 direct task assignment preserves NULL primary stamps on historical Runs. */
export const directTaskAssignmentRunDefaults = {
  execution_role: null,
  primary_attempt_number: null,
  execution_witness: null,
  agent_link_id: null,
} as const;

/** Additive Run fields after the launch intent schema in 0226. */
export const postLaunchIntentRunDefaults = {
  knowledge_access: null,
  company_id: null,
  company_execution_snapshot: null,
  company_cancellation_intent: null,
  agent_memory_hash_format: null,
  flow_publication_grant: null,
  autonomous_completion_grant: null,
  project_agent_profile: null,
  agent_event_claim_id: null,
  agent_conversation_id: null,
  ...memoryAuthoringRunDefaults,
  ...isolationRunDefaults,
  ...directTaskAssignmentRunDefaults,
} as const;

/** Seed the production migrator's ledger for a fresh partial-schema fixture, then apply its remaining migrations. */
export async function upgradeMainTestDb(
  database: StartedPostgresTestDb,
  cutoffTag: string,
): Promise<void> {
  const journal = JSON.parse(
    await readFile("./lib/db/migrations/meta/_journal.json", "utf8"),
  ) as {
    entries: Array<{ tag: string; when: number }>;
  };
  const cutoff = journal.entries.find((entry) => entry.tag === cutoffTag)?.when;

  if (!cutoff) throw new Error(`Missing test migration baseline: ${cutoffTag}`);
  const applied = readMigrationFiles({
    migrationsFolder: "./lib/db/migrations",
  }).filter((entry) => entry.folderMillis <= cutoff);

  await database.pool.query(
    "CREATE SCHEMA drizzle; CREATE TABLE drizzle.__drizzle_migrations(id serial PRIMARY KEY,hash text NOT NULL,created_at bigint)",
  );
  await database.pool.query(
    "INSERT INTO drizzle.__drizzle_migrations(hash,created_at) SELECT * FROM unnest($1::text[],$2::bigint[])",
    [
      applied.map((entry) => entry.hash),
      applied.map((entry) => entry.folderMillis),
    ],
  );
  await migrate(database.db, { migrationsFolder: "./lib/db/migrations" });
}
