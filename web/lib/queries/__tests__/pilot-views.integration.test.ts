import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { loadPlatformAgentsCatalogView } from "@/lib/queries/platform-agents";
import { listPlatformMcpServersWithUsage } from "@/lib/queries/platform-mcp-servers";
import { loadPlatformRuntimeSettingsView } from "@/lib/queries/platform-settings";
import { updateOwnProfileName } from "@/lib/users";
import * as schema from "@/lib/db/schema";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "r4_pilot_views_test",
  });
}, 180_000);

afterAll(async () => {
  await testDb?.stop();
});

describe("Phase 2 pilot server queries (R4)", () => {
  it("loadPlatformAgentsCatalogView excludes archived projects in SQL, serializes DTOs, and stays within 2 queries", async () => {
    const activeProject = await seedProjectRow(testDb.db, {
      slug: `active-${randomUUID().slice(0, 8)}`,
      name: "Active Project",
    });
    const archivedProject = await seedProjectRow(testDb.db, {
      slug: `archived-${randomUUID().slice(0, 8)}`,
      name: "Archived Project",
    });

    await testDb.db
      .update(schema.projects)
      .set({ archivedAt: new Date("2026-01-01T00:00:00Z") })
      .where(eq(schema.projects.id, archivedProject.id));

    const quarantinedAt = new Date("2026-06-15T12:30:00.000Z");
    const agentId = `pilot-pkg:agent-${randomUUID().slice(0, 8)}`;

    await testDb.db.insert(schema.agents).values({
      id: agentId,
      packageName: "pilot-pkg",
      versionLabel: "1.0.0",
      origin: "authored",
      name: "Pilot Agent",
      description: "Test description",
      workspace: "repo_read",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      sourcePath: "maister-agents/pilot.md",
      enabled: true,
      quarantinedAt,
      quarantineReason: "manual review",
    });

    const querySpy = vi.spyOn(testDb.pool, "query");

    try {
      const view = await loadPlatformAgentsCatalogView(testDb.db);

      expect(querySpy.mock.calls.length).toBeLessThanOrEqual(2);
      expect(view.projects.some((p) => p.id === activeProject.id)).toBe(true);
      expect(view.projects.some((p) => p.id === archivedProject.id)).toBe(
        false,
      );

      const agent = view.agents.find((a) => a.id === agentId);

      expect(agent).toBeDefined();
      expect(agent?.quarantinedAt).toBe(quarantinedAt.toISOString());
      expect(agent?.quarantineReason).toBe("manual review");
      expect(agent?.definitionPath).toBeTruthy();
    } finally {
      querySpy.mockRestore();
    }
  });

  it("listPlatformMcpServersWithUsage counts distinct active platform project bindings only and stays within 2 queries", async () => {
    const projectA = await seedProjectRow(testDb.db, {
      slug: `mcp-a-${randomUUID().slice(0, 8)}`,
      name: "MCP A",
    });
    const projectB = await seedProjectRow(testDb.db, {
      slug: `mcp-b-${randomUUID().slice(0, 8)}`,
      name: "MCP B",
    });
    const projectDisabled = await seedProjectRow(testDb.db, {
      slug: `mcp-c-${randomUUID().slice(0, 8)}`,
      name: "MCP C",
    });

    const usedId = `mcp-used-${randomUUID().slice(0, 8)}`;
    const unusedId = `mcp-unused-${randomUUID().slice(0, 8)}`;

    await testDb.db.insert(schema.platformMcpServers).values([
      {
        id: usedId,
        transport: "http",
        url: "https://example.test/used",
        enabled: true,
        trustStatus: "trusted",
      },
      {
        id: unusedId,
        transport: "http",
        url: "https://example.test/unused",
        enabled: true,
        trustStatus: "untrusted",
      },
    ]);

    await testDb.db.insert(schema.capabilityRecords).values([
      {
        id: randomUUID(),
        projectId: projectA.id,
        capabilityRefId: usedId,
        kind: "mcp",
        source: "platform",
        label: usedId,
        agents: ["claude"],
        enforceability: "instructed",
        material: {},
      },
      {
        id: randomUUID(),
        projectId: projectB.id,
        capabilityRefId: usedId,
        kind: "mcp",
        source: "platform",
        label: usedId,
        agents: ["claude"],
        enforceability: "instructed",
        material: {},
      },
      {
        id: randomUUID(),
        projectId: projectDisabled.id,
        capabilityRefId: usedId,
        kind: "mcp",
        source: "platform",
        label: usedId,
        agents: ["claude"],
        enforceability: "instructed",
        material: {},
        disabledAt: new Date("2026-01-01T00:00:00Z"),
      },
      {
        id: randomUUID(),
        projectId: projectDisabled.id,
        capabilityRefId: usedId,
        kind: "mcp",
        source: "flow-package",
        label: usedId,
        agents: ["claude"],
        enforceability: "instructed",
        material: {},
      },
    ]);

    const querySpy = vi.spyOn(testDb.pool, "query");

    try {
      const servers = await listPlatformMcpServersWithUsage(testDb.db);

      expect(querySpy.mock.calls.length).toBeLessThanOrEqual(2);
      expect(servers.find((s) => s.id === usedId)?.usedByCount).toBe(2);
      expect(servers.find((s) => s.id === unusedId)?.usedByCount).toBe(0);
    } finally {
      querySpy.mockRestore();
    }
  });

  it("loadPlatformRuntimeSettingsView preserves last-known readiness when diagnostics are unavailable", async () => {
    const runnerId = `runner-${randomUUID().slice(0, 8)}`;

    await testDb.db.insert(schema.platformAcpRunners).values({
      id: runnerId,
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
      readinessStatus: "Ready",
      readinessReasons: [],
      enabled: true,
    });

    const view = await loadPlatformRuntimeSettingsView(null, testDb.db);
    const runner = view.runners.find((r) => r.id === runnerId);

    expect(runner?.readinessStatus).toBe("Ready");
    expect(runner?.isolation).toEqual({ version: 1, revision: 0, value: null });
    expect(runner).not.toHaveProperty("isolationRevision");
    expect(runner).not.toHaveProperty("isolationPolicy");
    expect(view.isolation).toEqual({ version: 1, revision: 0, value: null });
    expect(view.adapters.length).toBeGreaterThan(0);
    expect(view.presets.length).toBeGreaterThan(0);
    expect(view.brainSettings).toBeDefined();
    expect(view.memoryAuthoring).toBeDefined();
    expect(view.librarian).toBeDefined();
  });

  it("updateOwnProfileName updates only the authenticated user row", async () => {
    const userAId = await seedActiveUser(testDb.db);
    const userBId = await seedActiveUser(testDb.db);

    await testDb.db
      .update(schema.users)
      .set({ name: "Original A" })
      .where(eq(schema.users.id, userAId));
    await testDb.db
      .update(schema.users)
      .set({ name: "Original B" })
      .where(eq(schema.users.id, userBId));

    await updateOwnProfileName(userAId, "Renamed A", testDb.db);

    const [rowA] = await testDb.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, userAId));
    const [rowB] = await testDb.db
      .select({ name: schema.users.name })
      .from(schema.users)
      .where(eq(schema.users.id, userBId));

    expect(rowA?.name).toBe("Renamed A");
    expect(rowB?.name).toBe("Original B");
  });
});
