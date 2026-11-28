/**
 * T4.1 — graph runner materializes a capability profile for a
 * capability-declaring ai_coding node, writes the SDK "local" settings tier to
 * <worktree>/.claude/settings.local.json, and passes the ACP mcp server defs to
 * supervisor createSession.
 *
 * Pins the OBSERVABLE contract only (the createSession spy args + on-disk
 * settings.local.json), NOT the resolver/materialize internals:
 *  (A) a node declaring mcps/skills/tools/permissionMode, with matching
 *      capability_records registered → createSession receives a NON-EMPTY
 *      mcpServers array carrying the seeded `github` server, AND
 *      <worktree>/.claude/settings.local.json exists on disk with
 *      permissions.allow containing the node's tools.
 *  (B) a settings-less CLAUDE node → still writes a MODEL-ONLY
 *      settings.local.json (ADR-076 model-pin) and NO mcpServers, AND
 *  (C) a settings-less CODEX node → NO settings.local.json (codex pins
 *      supervisor-side via setSessionModel) and NO mcpServers.
 *
 * Harness mirrors runner-graph.enforcement.integration.test.ts exactly.
 */
import type { ExecutionHosts } from "@/lib/execution-host";
import type { FakeCall } from "@/test-support/fake-execution-host";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";

import { mkdtemp, readFile, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as fullSchema from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { runFlow } from "@/lib/flows/runner";
import { materializeWorkspacePackageSkills } from "@/lib/capabilities/package-skills";
import { fakeGraphHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "materialize_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

type Seeded = {
  runId: string;
  taskId: string;
  projectId: string;
  runtimeRoot: string;
  worktreePath: string;
};

async function seedGraphRun(
  manifest: unknown,
  agent: "claude" | "codex" = "claude",
): Promise<Seeded> {
  const projectId = randomUUID();
  const slug = `proj-${projectId.slice(0, 8)}`;
  const executorId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();
  const runId = randomUUID();
  const worktreePath = await mkdtemp(join(tmpdir(), "wt-"));
  const runtimeRoot = await mkdtemp(join(tmpdir(), "rt-"));

  await db.insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: "Test",
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: "/tmp/m.yaml",
  });
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, agent));
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "g",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: "/tmp/flows/g",
    manifest,
    schemaVersion: 1,
  });
  await db.insert(schema.tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "t",
    prompt: "p",
    flowId,
  });
  await db.insert(schema.runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    flowVersion: "v1.0.0",
    status: "Running",
  });
  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: executorId,
    capabilityAgent: agent,
    runnerSnapshot: testRunnerSnapshot(executorId, agent),
  });
  await db.insert(schema.workspaces).values({
    id: randomUUID(),
    runId,
    projectId,
    branch: "feature/test",
    worktreePath,
    parentRepoPath: `/tmp/${slug}`,
  });

  return { runId, taskId, projectId, runtimeRoot, worktreePath };
}

// Seed the capability_records the node opts into via its settings. Columns
// match lib/db/schema.ts capabilityRecords; material shapes match what
// lib/capabilities/agent-map.ts reads (command/args/env for mcp).
async function seedCapabilityRecords(projectId: string): Promise<void> {
  await db.insert(schema.capabilityRecords).values([
    {
      id: randomUUID(),
      projectId,
      capabilityRefId: "github",
      kind: "mcp",
      label: "GitHub MCP",
      source: "project",
      agents: ["claude", "codex"],
      enforceability: "enforced",
      selectable: true,
      selectedByDefault: false,
      material: {
        command: "github-mcp",
        args: [],
        env: { GITHUB_TOKEN: "env:GITHUB_TOKEN" },
        config: {},
      },
    },
    {
      id: randomUUID(),
      projectId,
      capabilityRefId: "my-skill",
      kind: "skill",
      label: "My Skill",
      source: "project",
      agents: ["claude", "codex"],
      enforceability: "instructed",
      selectable: true,
      selectedByDefault: false,
      material: {},
    },
  ]);
}

// A SupervisorApi spy. createSession returns a canned session and streamSession
// yields a clean end-turn so the ai_coding node finishes without a real agent.
// ADR-166: a fake execution host whose agent turn is a clean end-turn, plus a
// spy that receives every `session.create` payload the runner sends.
async function makeSupervisorSpy(runId: string): Promise<{
  hosts: ExecutionHosts;
  createSpy: ReturnType<typeof vi.fn>;
}> {
  const createSpy = vi.fn();
  const { hosts, fake } = await fakeGraphHosts(db, runId);

  fake.onCall("createSession", (call: FakeCall) => {
    createSpy(call.envelope?.payload);
  });

  return { hosts, createSpy };
}

// ai_coding node that opts into capabilities: declares mcps + skills (matching
// the seeded records) and a tools.claude allow-list + permissionMode. instruct
// enforcement keeps the M11c gate happy so the spawn path is reached.
const capabilityDeclaringFlow = {
  schemaVersion: 1,
  name: "g",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "done" },
      settings: {
        mcps: ["github"],
        skills: ["my-skill"],
        tools: { claude: ["Read", "Edit"] },
        permissionMode: "ask",
        enforcement: { mcps: "instruct", tools: "instruct" },
      },
    },
  ],
};

// ai_coding node with NO capability-bearing settings — current behavior must be
// preserved (no profile materialized, no capability preArgs).
const settingsLessFlow = {
  schemaVersion: 1,
  name: "g",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "done" },
    },
  ],
};

describe("runGraph — capability materialization → createSession (T4.1)", () => {
  it("materializes mcp defs + settings.local.json for a capability-declaring ai_coding node", async () => {
    const seeded = await seedGraphRun(capabilityDeclaringFlow);

    await seedCapabilityRecords(seeded.projectId);

    const api = await makeSupervisorSpy(seeded.runId);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });

    // Sanity: the spawn path was reached (the M11c gate did NOT refuse — every
    // declared class resolves to `instructed`), so createSession is invoked
    // exactly once for the single ai_coding node. The contract is on this call's
    // args; the post-createSession run outcome is irrelevant here (the spy
    // stream drives the node to a terminal state exactly as the enforcement
    // template's PASS path does).
    expect(api.createSpy).toHaveBeenCalledTimes(1);

    const arg = api.createSpy.mock.calls[0][0] as {
      mcpServers?: AgentMcpServer[];
    };

    // Observable contract: the ACP mcp server defs are handed to createSession,
    // carrying the seeded `github` server (names + env-key names only, no value).
    const mcpServers = arg.mcpServers ?? [];

    expect(mcpServers.length).toBeGreaterThan(0);

    const github = mcpServers.find((s) => s.name === "github");

    expect(github).toBeDefined();
    expect(github?.env).toEqual({ GITHUB_TOKEN: "env:GITHUB_TOKEN" });

    // ...and the SDK "local" settings tier was written to the WORKTREE ROOT
    // .claude/settings.local.json with the node's tools allow-list.
    const settingsLocalPath = join(
      seeded.worktreePath,
      ".claude",
      "settings.local.json",
    );

    expect((await stat(settingsLocalPath)).isFile()).toBe(true);

    const settings = JSON.parse(await readFile(settingsLocalPath, "utf8"));

    expect(settings.permissions.allow).toEqual(
      expect.arrayContaining(["Read", "Edit"]),
    );
  }, 60_000);

  it("pins the run model via settings.local.json for a settings-less CLAUDE node (ADR-076)", async () => {
    const seeded = await seedGraphRun(settingsLessFlow, "claude");
    const api = await makeSupervisorSpy(seeded.runId);

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });

    expect(api.createSpy).toHaveBeenCalled();

    const arg = api.createSpy.mock.calls[0][0] as {
      mcpServers?: AgentMcpServer[];
    };

    // Model-only pin → no MCP servers, but settings.local.json IS written.
    expect(arg.mcpServers ?? []).toEqual([]);

    const settingsLocalPath = join(
      seeded.worktreePath,
      ".claude",
      "settings.local.json",
    );

    expect((await stat(settingsLocalPath)).isFile()).toBe(true);

    const settings = JSON.parse(await readFile(settingsLocalPath, "utf8"));

    expect(settings.model).toBe("claude-sonnet-4-6");
    expect(settings.availableModels).toEqual(["claude-sonnet-4-6"]);
    // No tools declared → no allow-list synthesized.
    expect(settings.permissions.allow).toBeUndefined();
  }, 60_000);

  it("discloses only the publication capability for an opted-in task node", async () => {
    const flow = {
      ...settingsLessFlow,
      nodes: settingsLessFlow.nodes.map((node) => ({
        ...node,
        settings: { productArtifacts: true },
      })),
    };
    const seeded = await seedGraphRun(flow, "codex");
    const api = await makeSupervisorSpy(seeded.runId);
    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });
    const arg = api.createSpy.mock.calls[0]?.[0] as
      { mcpServers?: AgentMcpServer[] } | undefined;
    expect(
      arg?.mcpServers?.map((server) => ({
        name: server.name,
        toolset: server.env?.MAISTER_MCP_TOOLSET,
      })),
    ).toEqual([{ name: "maister", toolset: "product-artifact" }]);
  }, 60_000);

  it("does NOT write settings.local.json for a settings-less CODEX node (pins supervisor-side)", async () => {
    const seeded = await seedGraphRun(settingsLessFlow, "codex");
    const api = await makeSupervisorSpy(seeded.runId);
    await materializeWorkspacePackageSkills({
      cwd: seeded.worktreePath,
      runId: seeded.runId,
      installedPaths: [
        join(
          process.cwd(),
          "test-support/fixtures/operational-core/capability",
        ),
      ],
    });

    await runFlow(seeded.runId, {
      db,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: api.hosts,
    });

    expect(api.createSpy).toHaveBeenCalled();

    const arg = api.createSpy.mock.calls[0][0] as {
      mcpServers?: AgentMcpServer[];
    };

    expect(arg.mcpServers).toBeUndefined();
    const [attempt] = await db
      .select({ prompt: fullSchema.nodeAttempts.resolvedPrompt })
      .from(fullSchema.nodeAttempts)
      .where(eq(fullSchema.nodeAttempts.runId, seeded.runId));

    expect(attempt?.prompt).toContain(
      `/package-skills/task-qualification/SKILL.md`,
    );

    const settingsLocalPath = join(
      seeded.worktreePath,
      ".claude",
      "settings.local.json",
    );

    await expect(stat(settingsLocalPath)).rejects.toMatchObject({
      code: "ENOENT",
    });
  }, 60_000);
});
