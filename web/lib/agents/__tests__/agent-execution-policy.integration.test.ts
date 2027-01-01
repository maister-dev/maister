// M39 Phase 5 (ADR-106) — T5.1: launchAgentRun resolves the effective runner
// policy (autoApply → B1/B2 axes, onBudgetBreach → the budget axis) in the Q3
// order instance-override → agent recommended → supervised floor, and snapshots
// it onto runs.execution_policy at spawn. The effective recommendation is read
// from the pinned package revision's `maister-agents/<stem>.md` frontmatter (NOT
// the catalog row), so each agent ships its own .md. The background
// startAgentSession has no live supervisor and fails harmlessly — only the
// at-insert snapshot is asserted.
import type { ExecutionHosts, SupervisorEvent } from "@/lib/execution-host";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { nativeSubagentPolicyDigest } from "@/lib/agents/execution-policy";
import { mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { loadProjectAgentsPanelData } from "@/lib/agents/project-agents-view";
import { getAgentDefinitionView } from "@/lib/agents/activity-access";

// Keep the allocated Run pending until the test explicitly starts its session.
vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);

const exec = promisify(execFile);

let container: StartedPostgresTestDb["container"];
let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let agentsRoot: string;
let repoPath: string;
let projectId: string;
let projectSlug: string;
let installId: string;
let worktreesTmp: string;
let originalWorktreesRoot: string | undefined;
let launchAgentRun: typeof import("@/lib/agents/launch").launchAgentRun;
let startAgentSession: typeof import("@/lib/agents/launch").startAgentSession;

beforeAll(async () => {
  agentsRoot = await mkdtempReal("maister-aexec-");
  await mkdir(path.join(agentsRoot, "maister-agents"), { recursive: true });
  worktreesTmp = await mkdtempReal("maister-aexec-wt-");
  originalWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = worktreesTmp;

  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test",
  });
  container = testDatabase.container;
  pool = testDatabase.pool;
  db = testDatabase.db;
  process.env.DB_URL = container.getConnectionUri();
  // ADR-166: every launch places the run on the local execution host.
  await fakeExecutionHosts(db);

  ({ launchAgentRun, startAgentSession } = await import("@/lib/agents/launch"));
}, 180_000);

afterAll(async () => {
  if (originalWorktreesRoot === undefined)
    delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = originalWorktreesRoot;
  await testDatabase?.stop();
});

beforeEach(async () => {
  await pool.query(`DELETE FROM "agent_turns"`);
  await pool.query(`DELETE FROM "execution_commands"`);
  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "agent_project_links"`);
  await pool.query(`DELETE FROM "agents"`);
  await pool.query(`DELETE FROM "project_package_attachments"`);
  await pool.query(`DELETE FROM "capability_imports"`);
  await pool.query(`DELETE FROM "package_installs"`);
  await pool.query(`DELETE FROM "projects"`);

  repoPath = await mkdtempReal("maister-aexec-repo-");
  await exec("git", ["-C", repoPath, "init", "-q", "-b", "main"]);
  await writeFile(path.join(repoPath, "README.md"), "hello\n");
  await exec("git", ["-C", repoPath, "add", "-A"]);
  await exec("git", [
    "-C",
    repoPath,
    "-c",
    "user.email=t@t",
    "-c",
    "user.name=t",
    "commit",
    "-qm",
    "init",
  ]);

  projectId = randomUUID();
  projectSlug = `p-${projectId.slice(0, 8)}`;
  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/m.yaml', $4, 1)`,
    [
      projectId,
      projectSlug,
      repoPath,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
    ],
  );
  await pool.query(
    `INSERT INTO "platform_acp_runners" ("id", "adapter", "capability_agent", "model", "provider", "readiness_status")
     VALUES ('aexec-runner', 'claude', 'claude', 'claude-sonnet-4-6', '{"kind":"anthropic"}'::jsonb, 'Ready')
     ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', 'aexec-runner') ON CONFLICT (id) DO UPDATE SET "default_runner_id" = 'aexec-runner'`,
  );

  installId = randomUUID();
  await pool.query(
    `INSERT INTO "package_installs" ("id", "source_url", "name", "version_label", "resolved_revision", "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/pkg', 'pkg', 'v1.0.0', 'rev-pkg-1', '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [installId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments" ("id", "project_id", "package_install_id", "package_name") VALUES ($1, $2, $3, 'pkg')`,
    [randomUUID(), projectId, installId],
  );
});

// Seed a standalone (no flow_ref) workspace=none agent with an optional
// `recommended.executionPolicy` frontmatter block and an optional per-project
// link policy override.
async function seedAgent(args: {
  stem: string;
  prompt?: string;
  workspace?: "none" | "worktree";
  recommendedYaml?: string;
  capabilityProfileYaml?: string;
  linkOverride?: Record<string, unknown> | null;
}): Promise<string> {
  const id = `pkg:${args.stem}`;
  const workspace = args.workspace ?? "none";
  const riskTier = workspace === "worktree" ? "standard" : "read_only";
  const recommendedBlock = args.recommendedYaml
    ? `recommended:\n${args.recommendedYaml}`
    : "";
  const capabilityBlock = args.capabilityProfileYaml
    ? `capability_profile:\n${args.capabilityProfileYaml}`
    : "";

  await writeFile(
    path.join(agentsRoot, "maister-agents", `${args.stem}.md`),
    `---
name: ${args.stem}
description: a standalone agent
workspace: ${workspace}
mode: session
triggers:
  - manual
risk_tier: ${riskTier}
${recommendedBlock}
${capabilityBlock}
---
${args.prompt ?? `You are ${args.stem}.`}
`,
    "utf8",
  );
  await pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "source_path")
     VALUES ($1, 'pkg', 'v1.0.0', 'git', $2, 'd', $4, 'session', '["manual"]'::jsonb, $5, $3)`,
    [
      id,
      args.stem,
      path.join(agentsRoot, "maister-agents", `${args.stem}.md`),
      workspace,
      riskTier,
    ],
  );
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id", "execution_policy_override")
     VALUES ($1, $2, $3, $4::jsonb)`,
    [
      randomUUID(),
      id,
      projectId,
      args.linkOverride ? JSON.stringify(args.linkOverride) : null,
    ],
  );

  return id;
}

async function seedPackageCapabilitySkills(): Promise<void> {
  const capabilityRoot = path.join(agentsRoot, "capability", "review");

  await mkdir(path.join(capabilityRoot, "skills", "aif-review"), {
    recursive: true,
  });
  await writeFile(
    path.join(capabilityRoot, "skills", "aif-review", "SKILL.md"),
    "PINNED aif-review",
    "utf8",
  );
  await mkdir(path.join(capabilityRoot, "agents"), { recursive: true });
  await writeFile(
    path.join(capabilityRoot, "agents", "helper.md"),
    "capability subagent",
    "utf8",
  );

  await pool.query(
    `INSERT INTO capability_imports
    (id, project_id, capability_ref_id, source, version_tag, resolved_revision, manifest_digest,
     manifest, installed_path, package_install_id, package_status, trust_status, setup_status)
    VALUES ($1,$2,'review','local','v1.0.0','rev-pkg-1','digest','{}',$3,$4,'Installed','trusted','done')`,
    [randomUUID(), projectId, capabilityRoot, installId],
  );
  const manifest = {
    spec: {
      schemaVersion: 1,
      name: "pkg",
      flows: [],
      capabilities: [{ id: "review", path: "capability/review" }],
      mcps: [],
      restrictions: [],
    },
    inventory: {
      skills: ["aif-review"],
      agents: ["helper"],
      platformAgents: [],
    },
  };

  await pool.query(
    `UPDATE "package_installs" SET "manifest" = $1::jsonb WHERE "id" = $2`,
    [JSON.stringify(manifest), installId],
  );
}

async function getRunPolicy(runId: string): Promise<unknown> {
  const rows = await pool.query(
    `SELECT execution_policy FROM runs WHERE id = $1`,
    [runId],
  );

  return rows.rows[0]?.execution_policy;
}

async function launchAndReadPolicy(agentId: string): Promise<unknown> {
  const result = await launchAgentRun({
    agentId,
    projectId,
    trigger: { source: "manual" },
    db,
  });

  expect("runId" in result).toBe(true);
  if (!("runId" in result)) throw new Error("launch deduped unexpectedly");

  return getRunPolicy(result.runId);
}

describe("launchAgentRun — execution-policy snapshot (M39 T5.1, ADR-106)", () => {
  it("maps recommended {autoApply:'permissions', onBudgetBreach:'terminate_restorable'} onto the run snapshot", async () => {
    const id = await seedAgent({
      stem: "recommender",
      recommendedYaml:
        "  executionPolicy:\n    autoApply: permissions\n    onBudgetBreach: terminate_restorable",
    });

    expect(await launchAndReadPolicy(id)).toEqual({
      preset: "supervised",
      overrides: {
        permissions: "auto_approve",
        humanGate: "stop",
        onBudgetBreach: "terminate_restorable",
      },
    });
  });

  it("the per-project link override beats the agent recommendation (Q3 precedence)", async () => {
    const id = await seedAgent({
      stem: "overridden",
      recommendedYaml: '  executionPolicy:\n    autoApply: "off"',
      linkOverride: { autoApply: "full" },
    });

    expect(await launchAndReadPolicy(id)).toEqual({
      preset: "supervised",
      overrides: { permissions: "auto_approve", humanGate: "auto_pass" },
    });
  });

  it("an agent with no declared policy snapshots the bare supervised default", async () => {
    const id = await seedAgent({ stem: "plain" });

    expect(await launchAndReadPolicy(id)).toEqual({ preset: "supervised" });
  });

  it("inherits the project execution-policy default as the base — the budget axis survives the agent overlay", async () => {
    await pool.query(
      `UPDATE "projects" SET "execution_policy_default" = $1::jsonb WHERE "id" = $2`,
      [
        JSON.stringify({
          preset: "supervised",
          overrides: { budget: { run: { maxTokens: 50000 } } },
        }),
        projectId,
      ],
    );
    const id = await seedAgent({
      stem: "budgeted",
      recommendedYaml: "  executionPolicy:\n    onBudgetBreach: terminate",
    });

    // The agent folds onBudgetBreach onto the PROJECT base, so the project's
    // run-token ceiling is preserved (pre-fix it was dropped — base defaulted to
    // bare supervised, leaving the budget watchdog with no project limit).
    expect(await launchAndReadPolicy(id)).toEqual({
      preset: "supervised",
      overrides: {
        budget: { run: { maxTokens: 50000 } },
        onBudgetBreach: "terminate",
      },
    });
  });

  it("inherits the project default budget even when the agent declares no policy", async () => {
    await pool.query(
      `UPDATE "projects" SET "execution_policy_default" = $1::jsonb WHERE "id" = $2`,
      [
        JSON.stringify({
          preset: "supervised",
          overrides: { budget: { task: { maxTokens: 90000 } } },
        }),
        projectId,
      ],
    );
    const id = await seedAgent({ stem: "plain-budget" });

    expect(await launchAndReadPolicy(id)).toEqual({
      preset: "supervised",
      overrides: { budget: { task: { maxTokens: 90000 } } },
    });
  });
});

// ADR-166: a fake local host recording the (handle-form) createSession
// payload and the adopted workspace; its session stream yields a single
// `checkpoint` exit so consumeAgentSession detaches with no DB work (the
// keep-alive sweeper owns the idle transition — never reached here). Built
// BEFORE the launch so the run's `launch` assignment lands on this host.
async function recordingHost(): Promise<{
  hosts: ExecutionHosts;
  hostId: string;
  fake: FakeExecutionHost;
  createSessionCalls: () => Array<Record<string, unknown>>;
  adoptedPath: () => string;
}> {
  const fake = createFakeExecutionHost();

  fake.setStreamEvents([
    {
      type: "session.exited",
      sessionId: "sup-aa",
      monotonicId: 1,
      exitCode: 0,
      reason: "checkpoint",
    } as SupervisorEvent,
  ]);
  const { hosts, hostId } = await fakeExecutionHosts(db, { fake });

  return {
    hosts,
    hostId,
    fake,
    createSessionCalls: () =>
      fake
        .callsOf("createSession")
        .map((call) => call.envelope?.payload as Record<string, unknown>),
    adoptedPath: () =>
      String(
        (
          fake.callsOf("adoptWorkspace")[0]?.envelope?.payload as {
            path?: string;
          }
        )?.path,
      ),
  };
}

async function launchRunningAgent(agentId: string): Promise<string> {
  const result = await launchAgentRun({
    agentId,
    projectId,
    trigger: { source: "manual" },
    db,
  });

  if (!("runId" in result)) throw new Error("launch deduped unexpectedly");
  await pool.query(`UPDATE "runs" SET "status" = 'Running' WHERE "id" = $1`, [
    result.runId,
  ]);

  return result.runId;
}

describe("startAgentSession — autoApply → supervisor auto-approve (M39 T5.2, ADR-106)", () => {
  it(
    "IT-DAD-06 binds verified tool/MCP authority and native-subagent guard to initial and resumed createSession and refuses missing required MCP or skip-permissions",
    async () => {
      // 1. Missing required declared MCP binding fails closed before Run creation.
      const missingMcpAgentId = await seedAgent({
        stem: "needs-mcp",
        capabilityProfileYaml: "  mcps:\n    - required-github",
      });
      const host = await recordingHost();

      await expect(launchRunningAgent(missingMcpAgentId)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "required_mcp_binding_missing" },
      });
      expect(
        (await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId]))
          .rows,
      ).toEqual([]);

      // 2. Strict tool allowlist refuses dangerously_skip_permissions end-to-end.
      const agentId = await seedAgent({ stem: "controlled" });
      const toolAuthorityOverride = {
        allowedTools: ["Read"],
        allowedMcpServers: [] as string[],
      };
      const policyDigest = nativeSubagentPolicyDigest(
        toolAuthorityOverride,
        "forbidden",
      );

      await pool.query(
        `INSERT INTO platform_acp_runners (id,adapter,capability_agent,model,provider,readiness_status,permission_policy)
         VALUES ('bypass', 'claude', 'claude', 'claude-sonnet-4-6', '{"kind":"anthropic"}', 'Ready', 'dangerously_skip_permissions')`,
      );
      await pool.query(
        `UPDATE agent_project_links
         SET runner_override_id='bypass', native_subagent_policy='inherited', tool_authority_override=$1
         WHERE agent_id=$2 AND project_id=$3`,
        [
          { allowedTools: ["Read"], strictEnforcement: true },
          agentId,
          projectId,
        ],
      );
      await expect(launchRunningAgent(agentId)).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
      });
      expect(
        (await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId]))
          .rows,
      ).toEqual([]);

      // 3. Verified diagnostics bind the exact enforcementProfile to initial and resumed createSession.
      await pool.query(
        `UPDATE agent_project_links
         SET runner_override_id=NULL, native_subagent_policy='forbidden', tool_authority_override=$1
         WHERE agent_id=$2 AND project_id=$3`,
        [toolAuthorityOverride, agentId, projectId],
      );
      const checkedAt = new Date().toISOString();
      const smoke = {
        status: "ok" as const,
        checkedAt,
        reason: null,
        protocolVersion: 1,
      };

      host.fake.setDiagnostics({
        kind: "ready",
        diagnostics: {
          status: "ready",
          version: "1",
          checkedAt,
          envRefs: [],
          adapters: [
            {
              id: "claude",
              binary: "claude-agent-acp",
              source: "path",
              path: "/usr/bin/claude",
              available: true,
              version: "0.75.1",
              error: null,
              smoke: {
                ...smoke,
                readOnlySession: {
                  ...smoke,
                  probeVersion: 1,
                  staleReason: null,
                },
                capabilityEnforcement: smoke,
                nativeSubagentProhibition: {
                  status: "ok",
                  checkedAt,
                  reason: null,
                  probeVersion: 1,
                  staleReason: null,
                  hostId: host.hostId,
                  adapterVersion: "0.75.1",
                  mode: "native",
                  policyDigest,
                  resumeVerified: true,
                },
              },
            },
          ],
        },
      });
      // The editor must test the proposed prohibition, not the inherited policy.
      const setPolicy = (policy: "forbidden" | "inherited") =>
        pool.query(
          "UPDATE agent_project_links SET native_subagent_policy=$1 WHERE project_id=$2 AND agent_id=$3",
          [policy, projectId, agentId],
        );

      await setPolicy("inherited");
      const panel = await loadProjectAgentsPanelData(
        {
          projectId,
          agentId,
          canReadRepoFiles: true,
          mcpRequirements: [],
        },
        testDatabase.db,
      );
      const editor = await getAgentDefinitionView({
        db: testDatabase.db,
        projectId,
        agentId,
        displayName: "Controlled",
        actor: {
          id: randomUUID(),
          role: "admin",
          accountStatus: "active",
          mustChangePassword: false,
        },
        attachmentState: "attached",
        canReadDefinition: true,
        canEditSettings: true,
        canRetry: true,
      });

      expect(panel.attached[0].nativeSubagentProhibitionAvailable).toBe(true);
      expect(panel.attached[0].nativeSubagentProhibitionByRunner).toMatchObject(
        {
          "": true,
          "aexec-runner": true,
          bypass: false,
        },
      );
      expect(editor.instance?.nativeSubagentProhibitionAvailable).toBe(true);
      await setPolicy("forbidden");
      const runId = await launchRunningAgent(agentId);
      const controller = new AbortController();

      host.fake.setStreamEvents(null);
      host.fake.setPromptBehavior(() => new Promise(() => {}));
      const driving = startAgentSession(runId, {
        db,
        executionHosts: host.hosts,
        signal: controller.signal,
      });

      await expect
        .poll(
          async () =>
            (
              await pool.query(
                "SELECT state FROM execution_commands WHERE run_id=$1 AND kind='session.prompt'",
                [runId],
              )
            ).rows[0]?.state,
          { timeout: 30_000 },
        )
        .toBe("accepted");
      controller.abort();
      await driving;
      const enforcementProfile = {
        forbidNativeSubagents: true,
        tools: { allow: ["Read"] },
        mcps: { allowServers: ["maister"] },
        enforcedClasses: ["tools", "mcps"],
        allowedToolApproval: "execution_policy",
      };

      expect(host.createSessionCalls()).toMatchObject([{ enforcementProfile }]);
      const session = (
        await pool.query<{ acp_session_id: string; host_session_id: string }>(
          "SELECT acp_session_id,host_session_id FROM run_sessions WHERE run_id=$1",
          [runId],
        )
      ).rows[0];

      expect(session.acp_session_id).toBeTruthy();
      const initial = await pool.query<{ prompt: string }>(
        "UPDATE agent_turns SET state='applied',completed_at=now() WHERE run_id=$1 AND state='dispatched' RETURNING prompt",
        [runId],
      );

      expect(initial.rows).toHaveLength(1);
      await (await host.hosts.forRun(runId)).checkpoint(session.host_session_id);
      await host.fake.waitForCanonicalEvents();
      await testDatabase.db.transaction(async (tx) => {
        await releaseAssignmentForRun(tx, runId, "parked");
        await mintAssignment(tx, {
          runId,
          hostId: host.hostId,
          reason: "resume",
        });
      });
      host.fake.setStreamEvents([
        {
          type: "session.exited",
          sessionId: "resumed",
          monotonicId: 2,
          exitCode: 0,
          reason: "checkpoint",
        },
      ]);
      host.fake.setPromptBehavior(async () => ({
        stopReason: "end_turn",
        meta: null,
      }));
      await startAgentSession(runId, {
        db,
        executionHosts: host.hosts,
        overridePrompt: initial.rows[0].prompt,
      });
      expect(host.createSessionCalls()).toMatchObject([
        { enforcementProfile },
        { enforcementProfile, resumeSessionId: session.acp_session_id },
      ]);
    },
  );

  it(
    "IT-EDGE-DAD-01 refuses native-subagent prohibition end-to-end for unproven, dangerously_skip_permissions, pending_smoke, stale digest or adapter version, and missing required MCP",
    async () => {
      const agentId = await seedAgent({
        stem: "edge-controlled",
        workspace: "worktree",
      });
      const host = await recordingHost();
      const toolAuthorityOverride = {
        allowedTools: ["Read"],
        allowedMcpServers: [] as string[],
      };
      const policyDigest = nativeSubagentPolicyDigest(
        toolAuthorityOverride,
        "forbidden",
      );

      await pool.query(
        `UPDATE agent_project_links SET native_subagent_policy='forbidden', tool_authority_override=$1
         WHERE agent_id=$2 AND project_id=$3`,
        [toolAuthorityOverride, agentId, projectId],
      );

      // 1. Unproven (missing nativeSubagentProhibition evidence) refused before Run creation.
      await expect(launchRunningAgent(agentId)).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "native_subagent_prohibition_unproven" },
      });

      // 2. dangerously_skip_permissions runner refused immediately.
      await pool.query(
        `INSERT INTO platform_acp_runners (id,adapter,capability_agent,model,provider,readiness_status,permission_policy)
         VALUES ('edge-bypass', 'claude', 'claude', 'claude-sonnet-4-6', '{"kind":"anthropic"}', 'Ready', 'dangerously_skip_permissions')`,
      );
      await pool.query(
        `UPDATE agent_project_links SET runner_override_id='edge-bypass' WHERE agent_id=$1 AND project_id=$2`,
        [agentId, projectId],
      );
      await expect(launchRunningAgent(agentId)).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "native_subagent_prohibition_unsupported" },
      });

      // 3. pending_smoke adapter (gemini) refused immediately.
      await pool.query(
        `INSERT INTO platform_acp_runners (id,adapter,capability_agent,model,provider,readiness_status,permission_policy)
         VALUES ('edge-gemini', 'gemini', 'gemini', 'gemini-2.5-pro', '{"kind":"google"}', 'Ready', 'default')`,
      );
      await pool.query(
        `UPDATE agent_project_links SET runner_override_id='edge-gemini' WHERE agent_id=$1 AND project_id=$2`,
        [agentId, projectId],
      );
      await expect(launchRunningAgent(agentId)).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "native_subagent_prohibition_unsupported" },
      });

      // Reset to default claude runner for stale digest & stale adapterVersion checks.
      await pool.query(
        `UPDATE agent_project_links SET runner_override_id=NULL WHERE agent_id=$1 AND project_id=$2`,
        [agentId, projectId],
      );
      const checkedAt = new Date().toISOString();
      const smoke = {
        status: "ok" as const,
        checkedAt,
        reason: null,
        protocolVersion: 1,
      };
      const setDiagnosticsWith = (override: {
        policyDigest: string;
        adapterVersion: string;
      }) =>
        host.fake.setDiagnostics({
          kind: "ready",
          diagnostics: {
            status: "ready",
            version: "1",
            checkedAt,
            envRefs: [],
            adapters: [
              {
                id: "claude",
                binary: "claude-agent-acp",
                source: "path",
                path: "/usr/bin/claude",
                available: true,
                version: "0.75.1",
                error: null,
                smoke: {
                  ...smoke,
                  readOnlySession: {
                    ...smoke,
                    probeVersion: 1,
                    staleReason: null,
                  },
                  capabilityEnforcement: smoke,
                  nativeSubagentProhibition: {
                    status: "ok",
                    checkedAt,
                    reason: null,
                    probeVersion: 1,
                    staleReason: null,
                    hostId: host.hostId,
                    adapterVersion: override.adapterVersion,
                    mode: "native",
                    policyDigest: override.policyDigest,
                    resumeVerified: true,
                  },
                },
              },
            ],
          },
        });

      // 4. Stale / mismatched policyDigest refused.
      setDiagnosticsWith({
        policyDigest: "0".repeat(64),
        adapterVersion: "0.75.1",
      });
      await expect(launchRunningAgent(agentId)).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "native_subagent_prohibition_unproven" },
      });

      // 5. Stale / mismatched adapterVersion refused.
      setDiagnosticsWith({
        policyDigest,
        adapterVersion: "0.74.0",
      });
      await expect(launchRunningAgent(agentId)).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "native_subagent_prohibition_unproven" },
      });

      // 6. Missing required MCP refused end-to-end before Run creation even with fresh smoke evidence.
      const missingMcpAgentId = await seedAgent({
        stem: "edge-missing-mcp",
        workspace: "worktree",
        capabilityProfileYaml: "  mcps:\n    - required-tracker",
      });
      const missingMcpDigest = nativeSubagentPolicyDigest(null, "forbidden");

      await pool.query(
        `UPDATE agent_project_links SET native_subagent_policy='forbidden'
         WHERE agent_id=$1 AND project_id=$2`,
        [missingMcpAgentId, projectId],
      );
      setDiagnosticsWith({
        policyDigest: missingMcpDigest,
        adapterVersion: "0.75.1",
      });
      await expect(launchRunningAgent(missingMcpAgentId)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "required_mcp_binding_missing",
          missingRequired: ["required-tracker"],
        },
      });

      expect(
        (await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId]))
          .rows,
      ).toEqual([]);
      expect(host.createSessionCalls()).toHaveLength(0);
    },
  );
  it("threads autoApprovePermissions=true into createSession for an autoApply='permissions' agent", async () => {
    const id = await seedAgent({
      stem: "approver",
      recommendedYaml: "  executionPolicy:\n    autoApply: permissions",
    });
    const host = await recordingHost();
    const runId = await launchRunningAgent(id);

    await startAgentSession(runId, { db, executionHosts: host.hosts });

    expect(host.createSessionCalls()).toHaveLength(1);
    expect(host.createSessionCalls()[0].autoApprovePermissions).toBe(true);
  });

  it("threads autoApprovePermissions=false for an agent with no autoApply (normal HITL)", async () => {
    const id = await seedAgent({ stem: "asker" });
    const host = await recordingHost();
    const runId = await launchRunningAgent(id);

    await startAgentSession(runId, { db, executionHosts: host.hosts });

    expect(host.createSessionCalls()).toHaveLength(1);
    expect(host.createSessionCalls()[0].autoApprovePermissions).toBe(false);
  });

  it("keeps a failed capability of the trusted providing package out of the project agent session", async () => {
    await seedPackageCapabilitySkills();
    await pool.query(
      "UPDATE capability_imports SET setup_status='failed' WHERE project_id=$1",
      [projectId],
    );
    const id = await seedAgent({ stem: "blocked-skill" });
    const host = await recordingHost();
    const runId = await launchRunningAgent(id);

    await startAgentSession(runId, { db, executionHosts: host.hosts });
    expect(host.createSessionCalls()).toHaveLength(1);
    await expect(
      readFile(
        path.join(host.adoptedPath(), ".claude/skills/pkg-s-aif-review/SKILL.md"),
      ),
    ).rejects.toMatchObject({ code: "ENOENT" });
    await expect(
      readFile(path.join(host.adoptedPath(), ".claude/agents/helper.md")),
    ).rejects.toMatchObject({ code: "ENOENT" });
  });

  it("materializes skills and Claude subagents from the pinned providing package", async () => {
    await seedPackageCapabilitySkills();
    const id = await seedAgent({
      stem: "skilled",
      prompt: "Invoke @skill:aif-review or @skill:pkg:aif-review.",
    });
    const host = await recordingHost();
    const runId = await launchRunningAgent(id);

    await startAgentSession(runId, { db, executionHosts: host.hosts });

    expect(host.createSessionCalls()).toHaveLength(1);
    // Handle-form wire: the worktree rides the adoption, not the create.
    expect(host.createSessionCalls()[0]).not.toHaveProperty("worktreePath");
    expect(host.adoptedPath()).toBe(
      path.join(worktreesTmp, projectSlug, runId),
    );

    const cwd = host.adoptedPath();
    const relativeSkillPath = `.maister/capabilities/${runId}/package-skills/pkg-s-aif-review/SKILL.md`;
    const promptResult = await pool.query<{ prompt: string }>(
      "SELECT prompt FROM agent_turns WHERE run_id=$1 AND variant='initial'",
      [runId],
    );

    expect(promptResult.rows[0]?.prompt).toContain(relativeSkillPath);
    expect(promptResult.rows[0]?.prompt).toContain(
      "Invoke /pkg-s-aif-review or /pkg-s-aif-review.",
    );
    await expect(
      readFile(path.join(cwd, relativeSkillPath), "utf8"),
    ).resolves.toBe("PINNED aif-review");
    expect(
      await readFile(
        path.join(cwd, ".claude", "skills", "pkg-s-aif-review", "SKILL.md"),
        "utf8",
      ),
    ).toBe("PINNED aif-review");
    expect(
      await readFile(path.join(cwd, ".claude", "agents", "helper.md"), "utf8"),
    ).toBe("capability subagent");
  });
});
