import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  afterAll,
  beforeAll,
  describe,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import { loadProjectAgentsPanelData } from "@/lib/agents/project-agents-view";
import * as schema from "@/lib/db/schema";
import { seedAgent, startDelegationCase } from "@/test-support/delegation-seed";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
} from "@/test-support/pg-container";

let template: PostgresTestDbTemplate;

beforeAll(async () => {
  template = await startMainPostgresTestDbTemplate({
    databaseName: "r4_project_agents_view_test",
  });
}, 180_000);

afterAll(async () => {
  await template?.stop();
});

describe("loadProjectAgentsPanelData (R4 Phase 2)", () => {
  it("enforces readBoard vs readRepoFiles redaction, skips divergence queries when forbidden, and projects effective MCPs and flows", async () => {
    const testDb = await startDelegationCase(template);
    const { projectId } = testDb;
    const db = drizzle(testDb.pool, { schema });
    const agentId = await seedAgent(testDb, {
      id: "helper",
      triggers: ["manual", "cron"],
    });

    await db
      .update(schema.agentProjectLinks)
      .set({ promptOverride: "Use the project-specific instructions." })
      .where(eq(schema.agentProjectLinks.agentId, agentId));

    await db.insert(schema.agentSchedules).values({
      id: randomUUID(),
      projectId,
      agentId,
      triggerType: "cron",
      cronExpr: "0 9 * * *",
      timezone: "UTC",
      nextFireAt: new Date("2040-01-01T00:00:00Z"),
      enabled: true,
      requestAtLaunch: "Sensitive repo prompt",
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

    const spy = vi.spyOn(testDb.pool, "query");

    onTestFinished(() => {
      spy.mockRestore();
    });
    const divergenceQueries = () =>
      spy.mock.calls.filter(
        ([query]: [string | { text: string }, ...unknown[]]) =>
          /prompt_override\s+IS\s+NOT\s+NULL/i.test(
            typeof query === "string" ? query : query.text,
          ),
      );
    const noRepoData = await loadProjectAgentsPanelData(
      { projectId, canReadRepoFiles: false, mcpRequirements },
      db,
    );

    expect(divergenceQueries()).toHaveLength(0);
    expect(noRepoData.availableFlows).toEqual([
      { id: "test-pkg", label: "test-pkg" },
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
        projectId,
        canReadRepoFiles: true,
        mcpRequirements,
      },
      db,
    );

    expect(divergenceQueries()).toHaveLength(1);
    expect(withRepoData.attached[0].promptDiverged).toBe(true);
    expect(withRepoData.attached[0].schedules[0].requestAtLaunch).toBe(
      "Sensitive repo prompt",
    );

    const filtered = await loadProjectAgentsPanelData(
      {
        projectId,
        canReadRepoFiles: false,
        mcpRequirements,
        agentId: "non-existent-agent",
      },
      db,
    );

    expect(filtered.attached).toEqual([]);
    expect(filtered.available).toEqual([]);
  });
});
