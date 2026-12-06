import { readFileSync } from "node:fs";
import path from "node:path";

import { Pool } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import {
  startBarePostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const MIGRATION_PATH = path.resolve(
  "lib/db/migrations/0484_mcp_supported_agents_agy.sql",
);
const PRIOR_ALL_ADAPTERS = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "mimo",
] as const;
const AGY_ALL_ADAPTERS = [...PRIOR_ALL_ADAPTERS, "agy"] as const;
const CUSTOM_SUBSET = ["claude", "codex"] as const;

let testDatabase: StartedPostgresTestDb;
let pool: Pool;

type McpRow = {
  id: string;
  supported_agents: string[];
  was_backfilled: boolean;
};

type CapRow = {
  id: string;
  agents: string[];
  was_backfilled: boolean;
};

async function createPredecessorTables(): Promise<void> {
  await pool.query(`
    CREATE TABLE "platform_mcp_servers" (
      "id" text PRIMARY KEY,
      "supported_agents" jsonb NOT NULL DEFAULT '["claude","codex","gemini","opencode","mimo"]'::jsonb,
      "updated_at" timestamp NOT NULL DEFAULT TIMESTAMP '2026-01-01 00:00:00'
    );
    CREATE TABLE "capability_records" (
      "id" text PRIMARY KEY,
      "kind" text NOT NULL,
      "source" text NOT NULL,
      "agents" jsonb NOT NULL,
      "updated_at" timestamp NOT NULL DEFAULT TIMESTAMP '2026-01-01 00:00:00'
    );
  `);
}

async function seedPredecessorRows(): Promise<void> {
  await pool.query(`INSERT INTO "platform_mcp_servers" ("id") VALUES ($1)`, [
    "default-row",
  ]);
  await pool.query(
    `INSERT INTO "platform_mcp_servers" ("id", "supported_agents")
     VALUES ($1, $2::jsonb)`,
    ["explicit-old-all", JSON.stringify(PRIOR_ALL_ADAPTERS)],
  );
  await pool.query(
    `INSERT INTO "platform_mcp_servers" ("id", "supported_agents")
     VALUES ($1, $2::jsonb)`,
    ["custom-subset", JSON.stringify(CUSTOM_SUBSET)],
  );

  await pool.query(
    `INSERT INTO "capability_records" ("id", "kind", "source", "agents")
     VALUES
       ('pkg-skill-default', 'skill', 'flow-package', $1::jsonb),
       ('pkg-skill-custom', 'skill', 'flow-package', $2::jsonb),
       ('project-mcp-explicit', 'mcp', 'project', $1::jsonb)`,
    [JSON.stringify(PRIOR_ALL_ADAPTERS), JSON.stringify(CUSTOM_SUBSET)],
  );
}

async function applyMigration0484(): Promise<void> {
  await pool.query(readFileSync(MIGRATION_PATH, "utf8"));
}

beforeAll(async () => {
  testDatabase = await startBarePostgresTestDb({
    databaseName: "maister_test",
  });
  pool = testDatabase.pool;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

describe("migration 0484 — Antigravity CLI (agy) defaults and backfill", () => {
  it("widens exact 5-adapter defaults idempotently while preserving custom subsets and project MCP records", async () => {
    await createPredecessorTables();
    await seedPredecessorRows();
    await applyMigration0484();
    // Re-running must be a strict no-op (idempotency check).
    await applyMigration0484();
    await pool.query(`INSERT INTO "platform_mcp_servers" ("id") VALUES ($1)`, [
      "new-default",
    ]);

    const mcpRows = new Map(
      (
        await pool.query<McpRow>(`
          SELECT
            "id",
            "supported_agents",
            "updated_at" > TIMESTAMP '2026-01-01 00:00:00' AS "was_backfilled"
          FROM "platform_mcp_servers"
          ORDER BY "id"
        `)
      ).rows.map((r) => [r.id, r]),
    );

    expect(mcpRows.get("default-row")).toMatchObject({
      supported_agents: [...AGY_ALL_ADAPTERS],
      was_backfilled: true,
    });
    expect(mcpRows.get("explicit-old-all")).toMatchObject({
      supported_agents: [...AGY_ALL_ADAPTERS],
      was_backfilled: true,
    });
    expect(mcpRows.get("custom-subset")).toMatchObject({
      supported_agents: [...CUSTOM_SUBSET],
      was_backfilled: false,
    });
    expect(mcpRows.get("new-default")).toMatchObject({
      supported_agents: [...AGY_ALL_ADAPTERS],
      was_backfilled: false,
    });

    const capRows = new Map(
      (
        await pool.query<CapRow>(`
          SELECT
            "id",
            "agents",
            "updated_at" > TIMESTAMP '2026-01-01 00:00:00' AS "was_backfilled"
          FROM "capability_records"
          ORDER BY "id"
        `)
      ).rows.map((r) => [r.id, r]),
    );

    expect(capRows.get("pkg-skill-default")).toMatchObject({
      agents: [...AGY_ALL_ADAPTERS],
      was_backfilled: true,
    });
    expect(capRows.get("pkg-skill-custom")).toMatchObject({
      agents: [...CUSTOM_SUBSET],
      was_backfilled: false,
    });
    expect(capRows.get("project-mcp-explicit")).toMatchObject({
      agents: [...PRIOR_ALL_ADAPTERS],
      was_backfilled: false,
    });
  });
});
