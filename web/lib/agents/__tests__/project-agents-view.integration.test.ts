import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { loadProjectAgentsPanelData } from "@/lib/agents/project-agents-view";
import * as schema from "@/lib/db/schema";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let testDb: StartedPostgresTestDb;

beforeAll(async () => {
  testDb = await startMainPostgresTestDb({
    databaseName: "r4_project_agents_view_test",
  });
}, 180_000);

afterAll(async () => {
  await testDb?.stop();
});

describe("loadProjectAgentsPanelData (R4 Phase 2)", () => {
  it("enforces readBoard vs readRepoFiles redaction, skips divergence queries when forbidden, and projects effective MCPs and flows", async () => {
    const project = await seedProjectRow(testDb.db, {
      slug: `agents-panel-${randomUUID().slice(0, 8)}`,
      name: "Agents Panel Project",
    });
    const agentId = `panel-pkg:helper-${randomUUID().slice(0, 8)}`;

    await testDb.db.insert(schema.agents).values({
      id: agentId,
      packageName: "panel-pkg",
      versionLabel: "1.0.0",
      origin: "authored",
      name: "Panel Helper",
      description: "Assists project",
      workspace: "repo_read",
      mode: "session",
      triggers: ["manual", "cron"],
      riskTier: "read_only",
      sourcePath: "maister-agents/helper.md",
      enabled: true,
    });

    const linkId = randomUUID();

    await testDb.db.insert(schema.agentProjectLinks).values({
      id: linkId,
      projectId: project.id,
      agentId,
      enabled: true,
    });

    await testDb.db.insert(schema.agentSchedules).values({
      id: randomUUID(),
      projectId: project.id,
      agentId,
      triggerType: "cron",
      cronExpr: "0 9 * * *",
      timezone: "UTC",
      nextFireAt: new Date("2040-01-01T00:00:00Z"),
      enabled: true,
      requestAtLaunch: "Sensitive repo prompt",
    });

    await testDb.db.insert(schema.flows).values({
      id: randomUUID(),
      projectId: project.id,
      flowRefId: "demo/flow",
      source: "git:demo/flow",
      version: "1.0.0",
      revision: "rev-1",
      installedPath: "/tmp/demo-flow",
      manifest: {},
      schemaVersion: 1,
    });

    const mcpRequirements = [
      {
        refId: "github",
        declaredBy: [`agent:${agentId}`],
        classification: "ready",
      },
      {
        refId: "other-mcp",
        declaredBy: ["agent:someone-else"],
        classification: "ready",
      },
    ];

    const querySpyNoRepo = vi.spyOn(testDb.pool, "query");
    let noRepoData: Awaited<ReturnType<typeof loadProjectAgentsPanelData>>;

    try {
      noRepoData = await loadProjectAgentsPanelData(
        {
          projectId: project.id,
          canReadRepoFiles: false,
          mcpRequirements,
        },
        testDb.db,
      );
    } finally {
      querySpyNoRepo.mockRestore();
    }

    expect(noRepoData.availableFlows).toEqual([
      { id: "demo/flow", label: "demo/flow" },
    ]);
    expect(noRepoData.attached).toHaveLength(1);
    expect(noRepoData.attached[0].promptDiverged).toBe(false);
    expect(noRepoData.attached[0].agent.effectiveMcps).toEqual([
      { refId: "github", classification: "ready" },
    ]);
    expect(noRepoData.attached[0].schedules).toHaveLength(1);
    expect("requestAtLaunch" in noRepoData.attached[0].schedules[0]).toBe(
      false,
    );
    expect("assignmentReview" in noRepoData.attached[0].schedules[0]).toBe(
      false,
    );

    const withRepoData = await loadProjectAgentsPanelData(
      {
        projectId: project.id,
        canReadRepoFiles: true,
        mcpRequirements,
      },
      testDb.db,
    );

    expect(withRepoData.attached[0].schedules[0].requestAtLaunch).toBe(
      "Sensitive repo prompt",
    );

    const filtered = await loadProjectAgentsPanelData(
      {
        projectId: project.id,
        canReadRepoFiles: false,
        mcpRequirements,
        agentId: "non-existent-agent",
      },
      testDb.db,
    );

    expect(filtered.attached).toEqual([]);
    expect(filtered.available).toEqual([]);
  });
});
