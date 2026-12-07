import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import path from "node:path";

import { sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  applyMainMigration,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDbUpTo,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const FIVE_ADAPTERS = ["claude", "codex", "gemini", "opencode", "mimo"];
const SIX_ADAPTERS = ["claude", "codex", "gemini", "opencode", "mimo", "agy"];
const SEED_UPDATED_AT = "2026-01-01T00:00:00.000Z";

let database: StartedPostgresTestDb;
let projectId: string;
const bindingId = randomUUID();

const capIds = {
  pkgSkillDefault: randomUUID(),
  pkgMcpDefault: randomUUID(),
  pkgRestrictionDefault: randomUUID(),
  pkgAgentDefDefault: randomUUID(),
  platformMcpDefault: randomUUID(),
  authoredSkillDefault: randomUUID(),
  pkgSkillSubset: randomUUID(),
  projectManualMcp: randomUUID(),
  partialRecordAgents: randomUUID(),
};

beforeAll(async () => {
  database = await startMainPostgresTestDbUpTo(
    { databaseName: "migration_0484_agy" },
    "0483_stage_d_interactive_runner_demand",
  );
  await declareCurrentTestDatabaseWriter(database);
  const project = await seedProjectRow(database.db);

  projectId = project.id;

  // Seed predecessor platform_mcp_servers rows under 0483 default (5 adapters).
  await database.db.execute(sql`
    INSERT INTO platform_mcp_servers (id, transport, command, updated_at)
    VALUES ('mcp-default-5', 'stdio', 'npx', ${SEED_UPDATED_AT}::timestamptz)
  `);
  await database.db.execute(sql`
    INSERT INTO platform_mcp_servers (id, transport, command, supported_agents, updated_at)
    VALUES
      ('mcp-explicit-5', 'stdio', 'npx', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      ('mcp-subset-2', 'stdio', 'npx', ${JSON.stringify(["claude", "codex"])}::jsonb, ${SEED_UPDATED_AT}::timestamptz)
  `);

  // Seed a project_mcp_bindings row referencing mcp-default-5 to prove preservation.
  await database.db.execute(sql`
    INSERT INTO project_mcp_bindings (id, project_id, ref_id, target_kind, target_id, config_overlay, updated_at)
    VALUES (
      ${bindingId},
      ${projectId},
      'mcp-default-5',
      'platform',
      'mcp-default-5',
      '{"note":"preserve-me"}'::jsonb,
      ${SEED_UPDATED_AT}::timestamptz
    )
  `);

  // Seed predecessor capability_records across all relevant source/kind combinations.
  await database.db.execute(sql`
    INSERT INTO capability_records (id, project_id, capability_ref_id, kind, label, source, agents, material, updated_at)
    VALUES
      (${capIds.pkgSkillDefault}, ${projectId}, 'pkg-skill-5', 'skill', 'Pkg Skill', 'flow-package', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, '{}'::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.pkgMcpDefault}, ${projectId}, 'pkg-mcp-5', 'mcp', 'Pkg MCP', 'flow-package', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, '{}'::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.pkgRestrictionDefault}, ${projectId}, 'pkg-rest-5', 'restriction', 'Pkg Restriction', 'flow-package', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, '{}'::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.pkgAgentDefDefault}, ${projectId}, 'pkg-agent-5', 'agent_definition', 'Pkg Agent', 'flow-package', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, '{}'::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.platformMcpDefault}, ${projectId}, 'mcp-default-5', 'mcp', 'Platform MCP', 'platform', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, '{}'::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.authoredSkillDefault}, ${projectId}, 'authored-skill-5', 'skill', 'Authored Skill', 'project', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, '{"origin":"authored"}'::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.pkgSkillSubset}, ${projectId}, 'pkg-skill-2', 'skill', 'Pkg Skill Subset', 'flow-package', ${JSON.stringify(["claude", "codex"])}::jsonb, '{}'::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.projectManualMcp}, ${projectId}, 'project-manual-mcp', 'mcp', 'Project Manual MCP', 'project', ${JSON.stringify(FIVE_ADAPTERS)}::jsonb, ${JSON.stringify({ origin: "project-mcp", supportedAgents: FIVE_ADAPTERS })}::jsonb, ${SEED_UPDATED_AT}::timestamptz),
      (${capIds.partialRecordAgents}, ${projectId}, 'pkg-skill-obj', 'skill', 'Pkg Skill Partial Record', 'flow-package', '{"claude":"custom"}'::jsonb, '{}'::jsonb, ${SEED_UPDATED_AT}::timestamptz)
  `);
}, 180_000);

afterAll(async () => {
  await database?.stop();
});

describe("migration 0484: agy supported_agents default and idempotent backfill (AC-9)", () => {
  it("upgrades real 0483 predecessor rows, preserves custom subsets and bindings, and is strictly idempotent on second run", async () => {
    const migrationSql = await readFile(
      path.join(
        process.cwd(),
        "lib/db/migrations/0484_mcp_supported_agents_agy.sql",
      ),
      "utf8",
    );
    const statements = migrationSql
      .split("--> statement-breakpoint")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);

    // Pass 1: apply real Drizzle migration 0484 onto 0483 predecessor schema.
    await applyMainMigration(database.db, "0484_mcp_supported_agents_agy");

    const pass1Mcp = await database.pool.query<{
      id: string;
      supported_agents: string[];
      updated_at: Date;
    }>(
      `SELECT id, supported_agents, updated_at FROM platform_mcp_servers ORDER BY id`,
    );
    const pass1Caps = await database.pool.query<{
      id: string;
      agents: string[];
      updated_at: Date;
    }>(
      `SELECT id, agents, updated_at FROM capability_records WHERE project_id = $1 ORDER BY id`,
      [projectId],
    );

    const pass1McpById = new Map(pass1Mcp.rows.map((r) => [r.id, r]));
    const pass1CapById = new Map(pass1Caps.rows.map((r) => [r.id, r]));

    // Exact-5 platform MCP rows widened to 6 adapters with updated_at advanced.
    expect(pass1McpById.get("mcp-default-5")?.supported_agents).toEqual(
      SIX_ADAPTERS,
    );
    expect(pass1McpById.get("mcp-explicit-5")?.supported_agents).toEqual(
      SIX_ADAPTERS,
    );
    expect(
      pass1McpById.get("mcp-default-5")!.updated_at.getTime(),
    ).toBeGreaterThan(Date.parse(SEED_UPDATED_AT));
    expect(
      pass1McpById.get("mcp-explicit-5")!.updated_at.getTime(),
    ).toBeGreaterThan(Date.parse(SEED_UPDATED_AT));

    // Custom subset untouched.
    expect(pass1McpById.get("mcp-subset-2")?.supported_agents).toEqual([
      "claude",
      "codex",
    ]);
    expect(pass1McpById.get("mcp-subset-2")!.updated_at.toISOString()).toBe(
      SEED_UPDATED_AT,
    );

    // Backfilled capability_records classes gain agy and advance updated_at.
    for (const id of [
      capIds.pkgSkillDefault,
      capIds.pkgMcpDefault,
      capIds.pkgRestrictionDefault,
      capIds.pkgAgentDefDefault,
      capIds.platformMcpDefault,
      capIds.authoredSkillDefault,
    ]) {
      expect(pass1CapById.get(id)?.agents).toEqual(SIX_ADAPTERS);
      expect(pass1CapById.get(id)!.updated_at.getTime()).toBeGreaterThan(
        Date.parse(SEED_UPDATED_AT),
      );
    }

    // Custom subset, non-authored project-mcp, and partial-record object agents stay untouched.
    expect(pass1CapById.get(capIds.pkgSkillSubset)?.agents).toEqual([
      "claude",
      "codex",
    ]);
    expect(
      pass1CapById.get(capIds.pkgSkillSubset)!.updated_at.toISOString(),
    ).toBe(SEED_UPDATED_AT);
    expect(pass1CapById.get(capIds.projectManualMcp)?.agents).toEqual(
      FIVE_ADAPTERS,
    );
    expect(
      pass1CapById.get(capIds.projectManualMcp)!.updated_at.toISOString(),
    ).toBe(SEED_UPDATED_AT);
    expect(pass1CapById.get(capIds.partialRecordAgents)?.agents).toEqual({
      claude: "custom",
    });
    expect(
      pass1CapById.get(capIds.partialRecordAgents)!.updated_at.toISOString(),
    ).toBe(SEED_UPDATED_AT);

    // project_mcp_bindings row preserved verbatim.
    const binding = await database.pool.query<{
      id: string;
      config_overlay: Record<string, unknown>;
      updated_at: Date;
    }>(
      `SELECT id, config_overlay, updated_at FROM project_mcp_bindings WHERE id = $1`,
      [bindingId],
    );

    expect(binding.rows[0]).toMatchObject({
      id: bindingId,
      config_overlay: { note: "preserve-me" },
    });
    expect(binding.rows[0]!.updated_at.toISOString()).toBe(SEED_UPDATED_AT);

    // Pass 2: re-executing every SQL statement must be a strict no-op (updated_at unchanged).
    for (const statement of statements) {
      await database.pool.query(statement);
    }

    const pass2Mcp = await database.pool.query<{
      id: string;
      updated_at: Date;
    }>(`SELECT id, updated_at FROM platform_mcp_servers ORDER BY id`);
    const pass2Caps = await database.pool.query<{
      id: string;
      updated_at: Date;
    }>(
      `SELECT id, updated_at FROM capability_records WHERE project_id = $1 ORDER BY id`,
      [projectId],
    );

    for (const row of pass2Mcp.rows) {
      expect(row.updated_at.toISOString()).toBe(
        pass1McpById.get(row.id)!.updated_at.toISOString(),
      );
    }
    for (const row of pass2Caps.rows) {
      expect(row.updated_at.toISOString()).toBe(
        pass1CapById.get(row.id)!.updated_at.toISOString(),
      );
    }

    // New row inserted without explicit supported_agents receives the 6-adapter column default.
    await database.pool.query(
      `INSERT INTO platform_mcp_servers (id, transport, command) VALUES ('mcp-fresh-default', 'stdio', 'npx')`,
    );
    const fresh = await database.pool.query<{ supported_agents: string[] }>(
      `SELECT supported_agents FROM platform_mcp_servers WHERE id = 'mcp-fresh-default'`,
    );

    expect(fresh.rows[0]?.supported_agents).toEqual(SIX_ADAPTERS);
  });
});
