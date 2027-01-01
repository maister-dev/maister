// M39 (ADR-106) — the launch branch of optional-flow enrichment: launchAgentRun
// branches on the flow_ref discriminant BEFORE the standalone routing. An agent
// declaring a same-package flow drives that flow as a run_kind='flow' run
// carrying runs.agent_id. Task-bound human decisions use the canonical intent
// contract; a task-less trigger creates its own carrier task. The scheduler
// keeps allocation Pending so identity and frozen policy are checked without
// dispatching a model.
import type { Db } from "@/lib/execution-host/db";

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { and, eq, inArray } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { Pool } from "pg";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  readyExecutionHostCapabilities,
  TEST_HOST_IDENTITY,
} from "@/test-support/supervisor-health-fixture";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { addWorktree } from "@/lib/worktree";
import { expandExecutionPolicy } from "@/lib/runs/execution-policy";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveTaskLaunch,
  serverTaskLaunchRequest,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { startTaskLaunchWorker } from "@/lib/tasks/launch-worker";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { previewBudgetRestart } from "@/lib/tasks/launch-budget-restart";
import { respondToHitl } from "@/lib/services/hitl";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { createAgentFlowTaskLaunchSource } from "@/lib/agents/flow-launch-authority";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { enrolledLaunchRunnerPreview, flowPlacement, selectInteractiveProjectHost } from "@/lib/execution-host/project-placement";
import * as lifecycle from "@/lib/server-lifecycle";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import { domainEvents, executionCommands, runs } from "@/lib/db/schema";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { checkAttachmentCapacityForRun, runAttachmentCapacityAvailableSql } from "@/lib/scheduler/attachment-capacity";
import { claimEventAgentAttempt } from "@/lib/agents/trigger-attempts";
import { buildAgentTriggersConsumer } from "@/lib/agents/triggers";
import { createTasklessAgentFlowCarrier } from "@/lib/agents/carrier-launch-authority";
import { loadAgentContext } from "@/lib/agents/launch";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";

const exec = promisify(execFile);

const logLines = vi.hoisted(() => [] as unknown[]);
let actorUserId: string;

vi.mock("@/lib/db/client", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/db/client")>()),
  getDb: () => testDatabase.db,
}));
vi.mock("next/server", async (importOriginal) => ({
  ...(await importOriginal<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({ id: actorUserId, role: "admin" }),
    requireProjectAction: (
      projectId: string,
      action: import("@/lib/authz").ProjectAction,
    ) => actual.requireProjectActionForUser(actorUserId, projectId, action),
  };
});

vi.mock("pino", () => {
  const record = (fields: unknown, message?: string): void => {
    logLines.push({ fields, message });
  };
  const logger = {
    info: record,
    warn: record,
    error: record,
    debug: record,
    trace: record,
    fatal: record,
    child: () => logger,
  };

  return { default: () => logger };
});

// Stub the scheduler so the flow launch stays Pending and never fires the
// fire-and-forget background runFlow (which has no live supervisor + would race
// the container teardown). The run's identity + execution_policy snapshot are
// set at the INSERT, so every assertion below holds without starting the run.
vi.mock("@/lib/scheduler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduler")>();

  return {
    ...actual,
    tryStartRun: vi.fn(async () => ({ started: false, queuePosition: 1 })),
  };
});
vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return {
    ...actual,
    getExecutionHostCapabilities: vi.fn(async () =>
      readyExecutionHostCapabilities(),
    ),
    checkSupervisorHealth: vi.fn(async () => ({
      kind: "ready" as const,
      health: {
        status: "ready" as const,
        host: TEST_HOST_IDENTITY,
        version: "test",
        uptimeMs: 1,
        checkedAt: "2026-07-11T00:00:00.000Z",
        sessions: { live: 0, exited: 0, crashed: 0 },
      },
    })),
  };
});

let container: StartedPostgresTestDb["container"];
let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let agentsRoot: string;
let worktreesTmp: string;
let repoPath: string;
let projectId: string;
let originalWorktreesRoot: string | undefined;
let launchAgentRun: typeof import("@/lib/agents/launch").launchAgentRun;

beforeAll(async () => {
  agentsRoot = await mkdtemp(path.join(os.tmpdir(), "maister-aflaunch-"));
  await mkdir(path.join(agentsRoot, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(agentsRoot, "maister-agents", "driver.md"),
    `---
name: Driver
description: drives a flow
workspace: worktree
mode: session
triggers:
  - manual
  - cron
  - domain_event
risk_tier: read_only
flow: bugfix
recommended:
  executionPolicy:
    autoApply: full
---
You are the driving persona.
`,
    "utf8",
  );

  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test",
  });
  container = testDatabase.container;
  pool = testDatabase.pool;
  db = testDatabase.db;
  process.env.DB_URL = container.getConnectionUri();

  ({ launchAgentRun } = await import("@/lib/agents/launch"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  logLines.length = 0;
  worktreesTmp = await mkdtemp(
    path.join(os.homedir(), ".maister-aflaunch-wt-"),
  );
  originalWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = worktreesTmp;

  const activeIntents = await pool.query<{ id: string; state_version: number }>(
    "SELECT id,state_version FROM task_launch_intents WHERE state NOT IN ('cancelled','replaced','failed','settled')",
  );

  if (activeIntents.rows.length) {
    const principal = await interactiveTaskLaunchPrincipal();

    for (const intent of activeIntents.rows)
      await cancelInteractiveTaskLaunch(
        testDatabase.db,
        principal,
        intent.id,
        { expectedStateVersion: intent.state_version },
        randomUUID(),
      );
  }
  // Retained Run/intent lineage references are removed together only in this owned fixture database.
  await pool.query(`TRUNCATE TABLE "projects" CASCADE`);
  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "tasks"`);
  await pool.query(`DELETE FROM "agent_project_links"`);
  await pool.query(`DELETE FROM "agents"`);
  await pool.query(`DELETE FROM "project_package_attachments"`);
  await pool.query(`DELETE FROM "package_installs"`);
  await pool.query(`DELETE FROM "flows"`);
  await pool.query(`DELETE FROM "flow_revisions"`);
  await pool.query(`DELETE FROM "projects"`);

  repoPath = await mkdtemp(path.join(os.homedir(), ".maister-aflaunch-repo-"));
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
  actorUserId = randomUUID();
  await pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES($1,$2,'admin','active',false)",
    [actorUserId, `${actorUserId}@test.local`],
  );
  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/m.yaml', $4, 1)`,
    [
      projectId,
      `p-${projectId.slice(0, 8)}`,
      repoPath,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
    ],
  );
  await pool.query(
    `INSERT INTO "platform_acp_runners" ("id", "adapter", "capability_agent", "model", "provider", "readiness_status")
     VALUES ('afl-runner', 'claude', 'claude', 'claude-sonnet-4-6', '{"kind":"anthropic"}'::jsonb, 'Ready')
     ON CONFLICT (id) DO NOTHING`,
  );
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', 'afl-runner') ON CONFLICT (id) DO UPDATE SET "default_runner_id" = 'afl-runner'`,
  );

  // The driving agent's package (attached + trusted) — id `pkg:driver`.
  const installId = randomUUID();

  await pool.query(
    `INSERT INTO "package_installs" ("id", "source_url", "name", "version_label", "resolved_revision", "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/pkg', 'pkg', 'v1.0.0', 'rev-pkg-1', '{"spec":{"flows":[{"id":"bugfix","path":"flows/bugfix"}]},"inventory":{"skills":[],"agents":[]}}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [installId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments" ("id", "project_id", "package_install_id", "package_name") VALUES ($1, $2, $3, 'pkg')`,
    [randomUUID(), projectId, installId],
  );
  await pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "flow_ref", "source_path")
     VALUES ('pkg:driver', 'pkg', 'v1.0.0', 'git', 'Driver', 'd', 'worktree', 'session', '["manual","cron","domain_event"]'::jsonb, 'read_only', 'bugfix', $1)`,
    [path.join(agentsRoot, "maister-agents", "driver.md")],
  );
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id") VALUES ($1, 'pkg:driver', $2)`,
    [randomUUID(), projectId],
  );

  // The same-package flow `bugfix` the agent drives: an Enabled + trusted flow
  // row pinned to an Installed revision (a minimal one-node ai_coding manifest).
  const revisionId = randomUUID();
  const manifest = {
    schemaVersion: 1,
    name: "bugfix",
    compat: { engine_min: "1.3.0" },
    nodes: [
      {
        id: "code",
        type: "ai_coding",
        action: { prompt: "fix it" },
        transitions: { success: "done" },
      },
    ],
  };

  await pool.query(
    `INSERT INTO "flow_revisions" ("id", "flow_ref_id", "source", "version_label", "resolved_revision", "manifest_digest", "manifest", "schema_version", "installed_path", "package_status", "setup_status", "exec_trust")
     VALUES ($1, 'bugfix', $4, 'v1.0.0', 'rev-pkg-1', 'digest', $2::jsonb, 1, $3, 'Installed', 'not_required', 'trusted')`,
    [revisionId, JSON.stringify(manifest), agentsRoot, path.join(agentsRoot, "flows/bugfix")],
  );
  await pool.query(
    `INSERT INTO "flows" ("id", "project_id", "flow_ref_id", "source", "version", "installed_path", "manifest", "schema_version", "enabled_revision_id", "enablement_state", "trust_status", "version_binding", "package_install_id")
     VALUES ($1, $2, 'bugfix', $7, 'v1.0.0', $3, $4::jsonb, 1, $5, 'Enabled', 'trusted', 'pinned', $6)`,
    [randomUUID(), projectId, agentsRoot, JSON.stringify(manifest), revisionId, installId, path.join(agentsRoot, "flows/bugfix")],
  );
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (originalWorktreesRoot === undefined)
    delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = originalWorktreesRoot;
});

async function getRun(runId: string): Promise<Record<string, unknown>> {
  const rows = await pool.query(
    `SELECT run_kind, agent_id, flow_id, task_id, status, source_agent_id, launched_at, agent_activity_snapshot, delivery_policy_snapshot, promotion_hold FROM runs WHERE id = $1`,
    [runId],
  );

  return rows.rows[0];
}

async function launchManualTaskFlow(
  taskId: string,
  relaunchOfRunId?: string,
): Promise<{ runId: string }> {
  const task = await pool.query(
    "SELECT revision,flow_id FROM tasks WHERE id=$1",
    [taskId],
  );
  const selection = {
    taskId,
    ...(relaunchOfRunId
      ? { flowId: task.rows[0].flow_id as string, relaunchOfRunId }
      : { agentId: "pkg:driver" }),
  };
  const request = relaunchOfRunId
    ? {
        ...selection,
        expectedTaskRevision: task.rows[0].revision,
        expectedSettingsToken: await taskLaunchSettingsToken(
          testDatabase.db,
          taskId,
          selection,
        ),
      }
    : await (async () => {
        const preview = await serverTaskLaunchRequest(
          testDatabase.db,
          await createAgentFlowTaskLaunchSource(testDatabase.db, {
            agentId: "pkg:driver",
            projectId,
            taskId,
            trigger: { source: "manual" },
          }),
          { taskId, flowId: "bugfix" },
        );

        return {
          taskId,
          agentId: "pkg:driver",
          expectedTaskRevision: preview.expectedTaskRevision,
          expectedSettingsToken: preview.expectedSettingsToken,
        };
      })();
  const receipt = await acceptInteractiveTaskLaunch(
    testDatabase.db,
    await interactiveTaskLaunchPrincipal(),
    request,
    randomUUID(),
  );

  expect(receipt.basis).toBe("manual");
  const bound = await prepareTaskLaunchIntent(
    testDatabase.db,
    receipt.intentId,
  );

  if (!bound.runId)
    throw new Error(`Manual Flow did not bind: ${bound.reason}`);

  return { runId: bound.runId };
}

describe("launchAgentRun — agent drives a flow (M39, ADR-106)", () => {
  it("drives its own package member when a standalone Flow has the same local name", async () => {
    const { rows: [member] } = await pool.query<{ id: string; enabled_revision_id: string }>(
      `UPDATE flows SET flow_ref_id='pkg-f-bugfix'
       WHERE project_id=$1 AND flow_ref_id='bugfix' RETURNING id, enabled_revision_id`,
      [projectId],
    );

    await pool.query("UPDATE flow_revisions SET flow_ref_id='pkg-f-bugfix' WHERE id=$1", [member.enabled_revision_id]);
    await pool.query(
      `INSERT INTO flows (id, project_id, flow_ref_id, source, version, installed_path, manifest, schema_version)
       VALUES ($1,$2,'bugfix','standalone','v1.0.0',$3,'{}'::jsonb,1)`,
      [randomUUID(), projectId, agentsRoot],
    );
    const result = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger: { source: "cron" },
      db,
    });

    expect(result).toHaveProperty("runId");
    if ("runId" in result) expect((await getRun(result.runId)).flow_id).toBe(member.id);
  });

  async function standaloneProjectRoute() {
    await pool.query("UPDATE projects SET repo_url=$2, execution_host_auto_placement=true WHERE id=$1",
      [projectId, "https://git.example.test/taskless.git"]);
    const standalonePath = path.join(agentsRoot, "maister-agents", "standalone.md");
    await writeFile(standalonePath, (await readFile(path.join(agentsRoot, "maister-agents", "driver.md"), "utf8"))
      .replace("flow: bugfix\n", ""));
    await pool.query(`INSERT INTO agents
      (id, package_name, version_label, origin, name, description, workspace, mode, triggers, risk_tier, source_path)
      VALUES ('pkg:standalone','pkg','v1.0.0','git','Standalone','fixture','worktree','session','["manual"]','read_only',$1)`, [standalonePath]);
    await pool.query("INSERT INTO agent_project_links (id,agent_id,project_id) VALUES ($1,'pkg:standalone',$2)", [randomUUID(), projectId]);
    const slug = `p-${projectId.slice(0, 8)}`;
    const { POST } = await import("@/app/api/projects/[slug]/agents/[agentId]/launch/route");
    const launch = (agentId: string) => POST(new NextRequest(
      `http://localhost/api/projects/${slug}/agents/${encodeURIComponent(agentId)}/launch`,
      { method: "POST", headers: { origin: "http://localhost" } },
    ), { params: Promise.resolve({ slug, agentId: encodeURIComponent(agentId) }) });
    return launch;
  }

  async function connectProjectSupervisor() {
    const { hostId } = await seedReadyProjectSupervisor(testDatabase.db, {
      projectId, adminId: actorUserId, runnerId: "afl-runner", slots: 3,
    });
    const { fake } = await fakeExecutionHosts(testDatabase.db);
    const base = (await exec("git", ["-C", repoPath, "rev-parse", "refs/heads/main"])).stdout.trim();
    const sendWorkspacePreparation = vi.fn(async () => {});
    vi.spyOn(lifecycle, "applicationLifecycle").mockReturnValue({
      quiesce: () => {}, drain: async () => {},
      outboundExecutionHostTransport: (ownerId) => {
        expect(ownerId).toBe(hostId);

        return {
          ...fake.transport, observeWorkspaceRevision: async () => base,
          sendWorkspacePreparation, getWorkspaceCommandReceipt: async () => null,
        };
      },
    });
    return { fake, hostId, sendWorkspacePreparation };
  }

  it("advances the seventeenth workspace through the launch worker when sixteen older prepares are attachment-blocked", async () => {
    const launch = await standaloneProjectRoute();
    const { fake, sendWorkspacePreparation } = await connectProjectSupervisor();
    const peerPath = path.join(agentsRoot, "maister-agents", "peer.md");
    await writeFile(peerPath, await readFile(path.join(agentsRoot, "maister-agents", "standalone.md"), "utf8"));
    await pool.query(`INSERT INTO agents
      (id, package_name, version_label, origin, name, description, workspace, mode, triggers, risk_tier, source_path)
      VALUES ('pkg:peer','pkg','v1.0.0','git','Peer','fixture','worktree','session','["manual"]','read_only',$1)`, [peerPath]);
    await pool.query("INSERT INTO agent_project_links (id,agent_id,project_id) VALUES ($1,'pkg:peer',$2)", [randomUUID(), projectId]);
    await pool.query("UPDATE agent_project_links SET max_concurrent_runs=1 WHERE project_id=$1", [projectId]);

    const start = async (agentId: string): Promise<string> => {
      const response = await launch(agentId);
      const raw = await response.text();
      expect(response.status, raw).toBe(202);
      return JSON.parse(raw).runId;
    };
    const holder = await start("pkg:standalone");
    const client = testDatabase.db;
    const [command] = await client.select().from(executionCommands).where(and(
      eq(executionCommands.runId, holder), eq(executionCommands.kind, "workspace.prepare"),
    ));
    expect(await recoverWorkspacePreparation(client, command, fake.transport, new Date())).toBe(true);
    const blocked: string[] = [];
    for (let i = 0; i < 16; i += 1) blocked.push(await start("pkg:standalone"));
    const peer = await start("pkg:peer");
    const pending = async () => client.select({ runId: executionCommands.runId }).from(executionCommands)
      .where(and(inArray(executionCommands.runId, [...blocked, peer]), eq(executionCommands.kind, "workspace.prepare"),
        eq(executionCommands.state, "queued"), eq(executionCommands.attempts, 0)));
    expect(await pending()).toHaveLength(17);
    const worker = startTaskLaunchWorker({ db: client });
    try {
      await expect.poll(() => client.select({ state: executionCommands.state, attempts: executionCommands.attempts })
        .from(executionCommands).where(and(
          eq(executionCommands.runId, peer), eq(executionCommands.kind, "workspace.prepare"),
        )), { timeout: 10_000 }).toEqual([{ state: "accepted", attempts: 1 }]);
      expect((await pending()).map((row) => row.runId).sort()).toEqual([...blocked].sort());
      expect(sendWorkspacePreparation).toHaveBeenCalledTimes(2);
    } finally {
      await worker.stop();
    }
  }, 60_000);

  it("IT-EDGE-HPL-10 places taskless Agent and Flow carrier launches through the project route", async () => {
    const launch = await standaloneProjectRoute();
    for (const id of ["pkg:driver", "pkg:standalone"])
      expect((await launch(id)).status).toBe(503);
    expect((await pool.query("SELECT id FROM tasks WHERE project_id=$1", [projectId])).rows).toEqual([]);
    expect((await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId])).rows).toEqual([]);

    const { fake, hostId, sendWorkspacePreparation } = await connectProjectSupervisor();
    // This host can run ordinary worktrees but lacks protected workspace inputs.
    const mounted = await seedProjectRow(testDatabase.db);
    const { rows: [revision] } = await pool.query<{ id: string; manifest: object }>(
      "SELECT id, manifest FROM flow_revisions WHERE flow_ref_id='bugfix'",
    );
    await pool.query(`UPDATE flow_revisions SET manifest=jsonb_set(
      jsonb_set(manifest, '{compat,engine_min}', '"3.4.0"'), '{nodes,0,settings}', $2::jsonb) WHERE id=$1`,
      [revision.id, JSON.stringify({ context_repos: [{ project: mounted.slug }] })]);
    const flow = flowPlacement(revision.id, [{ sessionName: "default", runnerId: "afl-runner" }]);
    const preview = () => enrolledLaunchRunnerPreview(testDatabase.db, projectId, hostId, ["afl-runner"], flow);
    await expect(preview()).resolves.toMatchObject({ readiness: "host_transport_operations_unavailable" });
    await expect(selectInteractiveProjectHost(testDatabase.db, projectId, "afl-runner", { kind: "anyEligible" },
      flow)).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    vi.stubEnv("MAISTER_CONTEXT_MOUNT_ENABLED", "false");
    try {
      await expect(preview()).resolves.toMatchObject({ readiness: "ready" });
    } finally {
      vi.unstubAllEnvs();
    }
    await pool.query("UPDATE flow_revisions SET manifest=$2 WHERE id=$1", [revision.id, revision.manifest]);
    await pool.query("UPDATE agent_project_links SET context_repos=$2 WHERE project_id=$1 AND agent_id='pkg:standalone'",
      [projectId, JSON.stringify([{ project: mounted.slug }])]);
    expect((await launch("pkg:standalone")).status).toBe(503);
    await pool.query("UPDATE projects SET execution_host_auto_placement=false, default_execution_host_id=$2 WHERE id=$1",
      [projectId, hostId]);
    expect((await launch("pkg:standalone")).status).toBe(503);
    const cron = () => launchAgentRun({
      agentId: "pkg:standalone", projectId, trigger: { source: "cron" }, db,
    });
    await expect(cron()).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE", details: { reason: "host_transport_operations_unavailable" },
    });
    expect((await pool.query("SELECT id FROM runs WHERE project_id=$1", [projectId])).rows).toEqual([]);
    await pool.query("UPDATE agent_project_links SET context_repos=NULL WHERE project_id=$1 AND agent_id='pkg:standalone'", [projectId]);
    const scheduled = await cron();
    if (!("runId" in scheduled)) throw new Error("Expected the scheduled Agent Run to start");
    expect((await pool.query(`
      SELECT assignment.execution_host_id FROM execution_assignments assignment
      JOIN execution_host_slot_reservations slot ON slot.assignment_id=assignment.id
      WHERE assignment.run_id=$1`, [scheduled.runId])).rows).toEqual([{ execution_host_id: hostId }]);
    await pool.query("UPDATE projects SET execution_host_auto_placement=true, default_execution_host_id=NULL WHERE id=$1", [projectId]);
    await pool.query("UPDATE agent_project_links SET max_concurrent_runs=1 WHERE project_id=$1 AND agent_id='pkg:standalone'", [projectId]);
    const queued = await launch("pkg:standalone");
    expect(queued.status).toBe(202);
    const { runId: waitingId } = await queued.json();
    const pendingReservations = async () => pool.query<{ id: string }>(`
      SELECT r.id FROM runs r JOIN execution_host_slot_reservations slot
        ON slot.assignment_id=r.execution_assignment_id
      WHERE r.agent_id='pkg:standalone' AND r.project_id=$1 AND r.status='Pending'
    `, [projectId]);

    expect((await pendingReservations()).rows).toEqual([{ id: scheduled.runId }]);
    expect((await pool.query("SELECT status FROM runs WHERE id=$1", [waitingId])).rows)
      .toEqual([{ status: "Pending" }]);
    await pool.query("UPDATE agent_project_links SET max_concurrent_runs=2 WHERE project_id=$1 AND agent_id='pkg:standalone'", [projectId]);
    const started: string[] = [];
    for (const id of ["pkg:driver", "pkg:standalone"]) {
      const response = await launch(id);
      const raw = await response.text();
      expect(response.status, raw).toBe(202);
      started.push(JSON.parse(raw).runId);
    }
    const { rows } = await pool.query(`
      SELECT run.run_kind, run.agent_id, run.trigger_source, task.agent_id AS task_agent_id,
        assignment.execution_host_id, command.kind, command.attempts
      FROM runs run JOIN execution_assignments assignment ON assignment.run_id=run.id
      JOIN execution_host_slot_reservations slot ON slot.assignment_id=assignment.id
      JOIN execution_commands command ON command.execution_assignment_id=assignment.id
      LEFT JOIN tasks task ON task.id=run.task_id WHERE run.id=ANY($1) ORDER BY run.run_kind
    `, [started]);
    expect(rows).toEqual([
      { run_kind: "agent", agent_id: "pkg:standalone", trigger_source: "manual", task_agent_id: null,
        execution_host_id: hostId, kind: "workspace.prepare", attempts: 0 },
      { run_kind: "flow", agent_id: "pkg:driver", trigger_source: "manual", task_agent_id: "pkg:driver",
        execution_host_id: hostId, kind: "workspace.prepare", attempts: 0 },
    ]);

    // On a limit decrease, retained owners must advance in order instead of
    // each waiting for the other to release a slot.
    await pool.query("UPDATE agent_project_links SET max_concurrent_runs=1 WHERE project_id=$1 AND agent_id='pkg:standalone'", [projectId]);
    const capacityDb: Db = testDatabase.db;
    const eligible = () => capacityDb.select({ id: runs.id }).from(runs)
      .where(and(inArray(runs.id, [scheduled.runId, waitingId, started[1]]), eq(runs.status, "Pending"),
        runAttachmentCapacityAvailableSql()));
    const [oldest] = await testDatabase.db.select().from(runs).where(eq(runs.id, scheduled.runId));

    expect(await eligible()).toEqual([{ id: scheduled.runId }]);
    expect(await checkAttachmentCapacityForRun(testDatabase.db, oldest))
      .toMatchObject({ used: 2, ownDebit: 1, effectiveUsed: 0, available: true });
    const prepare = async (runId: string): Promise<boolean> => {
      const [command] = await capacityDb.select().from(executionCommands).where(and(
        eq(executionCommands.runId, runId), eq(executionCommands.kind, "workspace.prepare"),
      ));

      return recoverWorkspacePreparation(capacityDb, command, fake.transport, new Date());
    };
    for (const blocked of [waitingId, started[1]]) {
      await expect(prepare(blocked)).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE", details: { reason: "launch_attachment_capacity_wait" },
      });
    }
    await capacityDb.transaction((tx) => abandonRunInTransaction(tx, scheduled.runId));
    expect(await eligible()).toEqual([{ id: started[1] }]);
    await capacityDb.transaction((tx) => abandonRunInTransaction(tx, started[1]));
    expect(await eligible()).toEqual([{ id: waitingId }]);
    expect(sendWorkspacePreparation).not.toHaveBeenCalled();
    await expect(prepare(waitingId)).resolves.toBe(true);
    expect(sendWorkspacePreparation).toHaveBeenCalledOnce();
    expect((await pendingReservations()).rows).toEqual([{ id: waitingId }]);
  });

  it("IT-UX-01 UX-IT01 a task-bound launch creates a run_kind='flow' run carrying agent_id + flowId on the agent's same-package flow", async () => {
    const taskRes = await pool.query(
      `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "stage") VALUES ($1, $2, 1, 't', 'p', 'Backlog', 'Backlog') RETURNING id`,
      [randomUUID(), projectId],
    );
    const taskId = taskRes.rows[0].id as string;

    const result = await launchManualTaskFlow(taskId);

    expect("runId" in result).toBe(true);
    if (!("runId" in result)) return;

    const run = await getRun(result.runId);

    expect(run.source_agent_id).toBe("pkg:driver");
    expect(run.launched_at).toBeInstanceOf(Date);
    expect(run.agent_activity_snapshot).toMatchObject({
      version: 1,
      agentId: "pkg:driver",
    });

    expect(run.run_kind).toBe("flow");
    expect(run.agent_id).toBe("pkg:driver");
    expect(run.flow_id).not.toBeNull();
    expect(run.task_id).toBe(taskId);
  });

  it("a task-less trigger auto-creates a board task, then runs the flow (run_kind='flow' + agent_id)", async () => {
    await exec("git", ["-C", repoPath, "branch", "release/v2", "main"]);
    const override = { strategy: "pull_request", targetBranch: "release/v2" };
    await pool.query(
      "UPDATE agent_project_links SET delivery_policy_override = $1 WHERE agent_id = 'pkg:driver'",
      [override],
    );
    const result = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger: { source: "cron" },
      db,
    });

    expect("runId" in result).toBe(true);
    if (!("runId" in result)) return;

    const run = await getRun(result.runId);

    expect(run.run_kind).toBe("flow");
    expect(run.agent_id).toBe("pkg:driver");
    expect(run.task_id).not.toBeNull();
    expect(run.promotion_hold).toMatchObject({ source: "launch" });
    expect(run.delivery_policy_snapshot).toMatchObject({
      ...override, targetBranchOrigin: "link_override",
    });

    // The auto-created board task carries the same flow.
    const task = await pool.query(`SELECT flow_id FROM tasks WHERE id = $1`, [
      run.task_id,
    ]);

    expect(task.rows[0].flow_id).toBe(run.flow_id);
  });

  it("imposes the flow-driving agent's runner policy on the flow run (autoApply='full' → B1 auto_approve + B2 auto_pass on execution_policy)", async () => {
    const result = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger: { source: "manual" },
      db,
    });

    expect("runId" in result).toBe(true);
    if (!("runId" in result)) return;

    const rows = await pool.query(
      `SELECT execution_policy FROM runs WHERE id = $1`,
      [result.runId],
    );

    // launchAgentDrivenFlowRun passes the agent's resolved policy as the launch
    // override; the flow runner's existing B1/B2 enforcement reads it back.
    expect(rows.rows[0].execution_policy).toMatchObject({
      overrides: { permissions: "auto_approve", humanGate: "auto_pass" },
    });
  });

  it("overlays the agent policy onto the project base — the project budget default is NOT shadowed", async () => {
    await pool.query(
      `UPDATE "projects" SET "execution_policy_default" = $1::jsonb WHERE "id" = $2`,
      [
        JSON.stringify({
          preset: "supervised",
          overrides: { budget: { run: { maxTokens: 75000 } } },
        }),
        projectId,
      ],
    );

    const result = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger: { source: "manual" },
      db,
    });

    expect("runId" in result).toBe(true);
    if (!("runId" in result)) return;

    const rows = await pool.query(
      `SELECT execution_policy FROM runs WHERE id = $1`,
      [result.runId],
    );

    // The driving agent imposes autoApply='full' (B1/B2), but launchRun resolves
    // its OWN task/project base first and folds the agent axes on top — so the
    // project's run-token ceiling survives (pre-fix the agent policy was passed
    // as a wholesale launch override that shadowed the project budget entirely).
    expect(rows.rows[0].execution_policy).toMatchObject({
      overrides: {
        permissions: "auto_approve",
        humanGate: "auto_pass",
        budget: { run: { maxTokens: 75000 } },
      },
    });
  });

  it("a flow-driving agent's branch_base override forks the flow run from that base (not main)", async () => {
    await exec("git", ["-C", repoPath, "checkout", "-q", "-b", "develop"]);
    await writeFile(path.join(repoPath, "DEV.md"), "dev\n");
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
      "dev",
    ]);
    await exec("git", ["-C", repoPath, "checkout", "-q", "main"]);

    await pool.query(
      `UPDATE "agent_project_links" SET "branch_base" = 'develop' WHERE "agent_id" = 'pkg:driver'`,
    );

    const result = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger: { source: "manual" },
      db,
    });

    expect("runId" in result).toBe(true);
    if (!("runId" in result)) return;

    const ws = await pool.query(
      `SELECT base_branch, target_branch FROM workspaces WHERE run_id = $1`,
      [result.runId],
    );

    expect(ws.rows[0].base_branch).toBe("develop");
    expect(ws.rows[0].target_branch).toBe("develop");
  });

  it.each(["launch", "outbox", "checkout"])(
    "IT-EXTI-02 recovers the exact stranded carrier once under concurrent delivery through %s",
    async (mode) => {
      await fakeExecutionHosts(testDatabase.db);
      const eventId = 7998;

      await pool.query(
        `INSERT INTO domain_events(id,project_id,kind,payload,occurred_at)
       OVERRIDING SYSTEM VALUE VALUES ($1,$2,'task.created','{}',now())`,
        [eventId, projectId],
      );
      const scheduleId = randomUUID();

      if (mode === "outbox")
        await pool.query(
          `INSERT INTO agent_schedules(id,project_id,agent_id,trigger_type,event_match)
      VALUES($1,$2,'pkg:driver','event','{"kinds":["task.created"]}')`,
          [scheduleId, projectId],
        );
      const attempt =
        mode === "outbox"
          ? await claimEventAgentAttempt(
              testDatabase.db,
              scheduleId,
              new Date(),
              eventId,
            )
          : null;
      // The first transaction committed a carrier and crashed before Run allocation.
      const input = {
        agentId: "pkg:driver",
        projectId,
        db,
        ...(attempt && {
          runId: attempt.reservedRunId,
          agentScheduleId: attempt.scheduleId,
        }),
        trigger: {
          source: "domain_event" as const,
          eventId,
          payload: { kind: "task.created" },
        },
      };
      const {
        rows: [flow],
      } = await pool.query<{ id: string }>(
        "SELECT id FROM flows WHERE project_id=$1 AND flow_ref_id='bugfix'",
        [projectId],
      );
      const carrier = await createTasklessAgentFlowCarrier(
        testDatabase.db,
        await loadAgentContext(db, input),
        input,
        flow.id,
      );

      if (mode === "checkout") {
        const {
          rows: [{ id: runId }],
        } = await pool.query(
          "SELECT id FROM agent_event_claims WHERE task_id=$1",
          [carrier.taskId],
        );
        const branch = `maister/task-${carrier.taskId}/attempt-1`;
        const worktreePath = path.join(
          worktreesTmp,
          `p-${projectId.slice(0, 8)}`,
          runId,
        );

        await addWorktree({
          projectRepoPath: repoPath,
          worktreePath,
          branch,
          startPoint: "main",
          provenance: {
            version: 2,
            runId,
            parentRepoPath: repoPath,
            projectId,
            branch,
            workspaceKind: "flow",
            createdAt: new Date().toISOString(),
          },
        });
      }
      const launch = () => launchAgentRun(input);
      const [event] = await db
        .select()
        .from(domainEvents)
        .where(eq(domainEvents.id, eventId));
      const consumer = buildAgentTriggersConsumer({ db });
      const results =
        mode === "outbox" ? null : await Promise.all([launch(), launch()]);

      if (!results)
        await Promise.all([consumer.handle([event]), consumer.handle([event])]);
      const rows = await pool.query(
        `SELECT c.run_id,r.task_id FROM agent_event_claims c
      JOIN runs r ON r.agent_event_claim_id=c.id WHERE c.task_id=$1`,
        [carrier.taskId],
      );

      expect(rows.rows).toEqual([
        { run_id: expect.any(String), task_id: carrier.taskId },
      ]);
      if (attempt) expect(rows.rows[0].run_id).toBe(attempt.reservedRunId);
      if (results)
        expect(
          results.map((result) => ("runId" in result ? result.runId : null)),
        ).toEqual([rows.rows[0].run_id, rows.rows[0].run_id]);
      expect((await pool.query("SELECT id FROM tasks")).rows).toEqual([
        { id: carrier.taskId },
      ]);
    },
  );

  it("at-least-once redelivery of the same trigger event converges to one flow run + one task", async () => {
    await pool.query(
      `INSERT INTO domain_events(id,project_id,kind,payload,occurred_at)
       OVERRIDING SYSTEM VALUE VALUES (4242,$1,'task.created','{}',now())`,
      [projectId],
    );
    const trigger = {
      source: "domain_event" as const,
      eventId: 4242,
      payload: { kind: "task.created" },
    };

    const first = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger,
      db,
    });
    const second = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger,
      db,
    });

    // The redelivery dedups BEFORE auto-creating a second task / flow run.
    expect("deduped" in second && second.deduped).toBe(true);

    const runRows = await pool.query(
      `SELECT id, trigger_event_id FROM runs WHERE agent_id = 'pkg:driver'`,
    );

    expect(runRows.rows).toHaveLength(1);
    expect(Number(runRows.rows[0].trigger_event_id)).toBe(4242);
    expect("runId" in first && runRows.rows[0].id === first.runId).toBe(true);

    const taskRows = await pool.query(
      `SELECT id FROM tasks WHERE project_id = $1`,
      [projectId],
    );

    expect(taskRows.rows).toHaveLength(1);
  });

  it("CONCURRENT redelivery of the same trigger event converges to ONE flow run + ONE task (two-racer)", async () => {
    await pool.query(
      `INSERT INTO domain_events(id,project_id,kind,payload,occurred_at)
       OVERRIDING SYSTEM VALUE VALUES (7777,$1,'task.created','{}',now())`,
      [projectId],
    );
    const trigger = {
      source: "domain_event" as const,
      eventId: 7777,
      payload: { kind: "task.created" },
    };

    // Separate pool connections contend for one scoped claim before allocation.
    const [a, b] = await Promise.all([
      launchAgentRun({ agentId: "pkg:driver", projectId, trigger, db }),
      launchAgentRun({ agentId: "pkg:driver", projectId, trigger, db }),
    ]);

    // Neither racer throws, and both observe the SAME single winning run.
    const runIdA = "runId" in a ? a.runId : undefined;
    const runIdB = "runId" in b ? b.runId : undefined;

    expect(runIdA).toBeDefined();
    expect(runIdB).toBeDefined();
    expect(runIdA).toBe(runIdB);

    const runRows = await pool.query(
      `SELECT id, trigger_event_id FROM runs WHERE agent_id = 'pkg:driver'`,
    );

    expect(runRows.rows).toHaveLength(1);
    expect(Number(runRows.rows[0].trigger_event_id)).toBe(7777);
    expect(runRows.rows[0].id).toBe(runIdA);

    // The key idempotency assertion: the concurrent loser did NOT leak an orphan
    // auto-task (pre-fix this was 2).
    const taskRows = await pool.query(
      `SELECT id FROM tasks WHERE project_id = $1`,
      [projectId],
    );

    expect(taskRows.rows).toHaveLength(1);
  });
});

describe("scheduled request admission", () => {
  it.each(["flow", "standalone"] as const)(
    "redacts a real %s request-bearing INSERT failure and compensates its worktree",
    async (mode) => {
      const definitionPath = path.join(
        agentsRoot,
        "maister-agents",
        "driver.md",
      );
      const definition = await readFile(definitionPath, "utf8");

      if (mode === "standalone")
        await writeFile(
          definitionPath,
          definition.replace("flow: bugfix\n", ""),
        );
      const request = "private-flow-insert-failure-sentinel";
      const snapshot = {
        version: 1 as const,
        scheduleId: randomUUID(),
        triggerAttemptId: randomUUID(),
        requestAtLaunch: request,
      };

      await pool.query(`CREATE FUNCTION reject_scheduled_test_run() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        IF NEW.scheduled_request_snapshot IS NOT NULL THEN
          RAISE EXCEPTION 'request-bearing insert rejected: %', NEW.scheduled_request_snapshot
            USING ERRCODE='23514', CONSTRAINT='test_scheduled_run_failure';
        END IF;
        RETURN NEW;
      END $$`);
      await pool.query(
        "CREATE TRIGGER reject_scheduled_test_run BEFORE INSERT ON runs FOR EACH ROW EXECUTE FUNCTION reject_scheduled_test_run()",
      );
      try {
        const failure: unknown = await launchAgentRun({
          agentId: "pkg:driver",
          projectId,
          trigger: { source: "cron" },
          scheduledRequestSnapshot: snapshot,
          db,
        }).catch((error: unknown) => error);

        if (mode === "flow")
          expect(logLines).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                message:
                  "launch setup failed after addWorktree — removing worktree",
              }),
            ]),
          );
        expect(JSON.stringify(logLines)).not.toContain(request);
        expect(failure).toMatchObject({
          code: "CRASH",
          details: {
            sqlState: "23514",
            constraint: "test_scheduled_run_failure",
          },
        });
        expect(String(failure)).not.toContain(request);
        expect(JSON.stringify(failure)).not.toContain(request);
        expect(failure).not.toHaveProperty("cause");
        expect((await pool.query("SELECT id FROM runs")).rows).toEqual([]);
        const worktrees = await exec("git", [
          "-C",
          repoPath,
          "worktree",
          "list",
          "--porcelain",
        ]);

        expect(worktrees.stdout.match(/^worktree /gm)).toHaveLength(1);
      } finally {
        await pool.query("DROP TRIGGER reject_scheduled_test_run ON runs");
        await pool.query("DROP FUNCTION reject_scheduled_test_run()");
        await writeFile(definitionPath, definition);
      }
    },
  );

  it.each([
    {
      label: "loop without a reachable consumer",
      nodes: [
        {
          id: "loop",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "loop" },
        },
        { id: "code", type: "ai_coding", action: { prompt: "fix" } },
      ],
    },
    {
      label: "verdict gate with a successful bypass",
      nodes: [
        {
          id: "review",
          type: "cli",
          action: { command: "true" },
          pre_finish: {
            gates: [
              {
                id: "judge",
                kind: "ai_judgment",
                mode: "blocking",
                prompt: "judge",
              },
            ],
          },
          decide: {
            from: "verdict",
            cases: [
              { when: "confidence >= 0.8", target: "approve" },
              { default: true, target: "work" },
            ],
          },
          transitions: { approve: "done", work: "code" },
        },
        { id: "code", type: "ai_coding", action: { prompt: "fix" } },
      ],
    },
    {
      label: "CLI-only",
      nodes: [
        {
          id: "shell",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    },
    {
      label: "implicit successful terminal with unreachable AI",
      nodes: [
        { id: "shell", type: "cli", action: { command: "true" } },
        { id: "code", type: "ai_coding", action: { prompt: "fix" } },
      ],
    },
    {
      label: "successful bypass",
      nodes: [
        {
          id: "choose",
          type: "human",
          transitions: { approve: "done", reject: "code" },
        },
        { id: "code", type: "ai_coding", action: { prompt: "fix" } },
      ],
    },
  ])(
    "refuses $label before creating a task or workspace",
    async ({ nodes }) => {
      const manifest = {
        schemaVersion: 1,
        name: "bugfix",
        compat: { engine_min: "1.3.0" },
        nodes,
      };

      await pool.query("UPDATE flow_revisions SET manifest=$1::jsonb", [
        JSON.stringify(manifest),
      ]);
      const scheduledRequestSnapshot = {
        version: 1 as const,
        scheduleId: randomUUID(),
        triggerAttemptId: randomUUID(),
        requestAtLaunch: "Check this invocation",
      };

      await expect(
        launchAgentRun({
          agentId: "pkg:driver",
          projectId,
          trigger: { source: "cron" },
          scheduledRequestSnapshot,
          db,
        }),
      ).rejects.toMatchObject({ code: "CONFIG" });
      expect(
        (await pool.query("SELECT count(*)::int AS n FROM tasks")).rows[0].n,
      ).toBe(0);
      expect(
        (await pool.query("SELECT count(*)::int AS n FROM runs")).rows[0].n,
      ).toBe(0);
    },
  );

  it("pins the admitted revision and preserves the reserved cron run identity", async () => {
    const { claimCronAgentAttempt } =
      await import("@/lib/agents/trigger-attempts");
    const scheduleId = randomUUID();

    await pool.query(
      "INSERT INTO agent_schedules (id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES ($1,'pkg:driver',$2,'cron','* * * * *','UTC',now()-interval '1 minute','Check frozen request')",
      [scheduleId, projectId],
    );
    const claim = await claimCronAgentAttempt(
      testDatabase.db,
      scheduleId,
      new Date(),
      new Date(Date.now() + 60_000),
    );

    expect(claim).not.toBeNull();
    const revisionId = (
      await pool.query(
        "SELECT enabled_revision_id FROM flows WHERE project_id=$1",
        [projectId],
      )
    ).rows[0].enabled_revision_id;
    const replacement = randomUUID();

    await pool.query(
      "INSERT INTO flow_revisions SELECT (jsonb_populate_record(NULL::flow_revisions, to_jsonb(r) || jsonb_build_object('id',$1::text,'resolved_revision',$1::text))).* FROM flow_revisions r WHERE id=$2",
      [replacement, revisionId],
    );
    const taskService = await import("@/lib/services/tasks");
    const createTask = taskService.createTask;

    vi.spyOn(taskService, "createTask").mockImplementation(async (...args) => {
      const created = await createTask(...args);

      await pool.query(
        "UPDATE flows SET enabled_revision_id=$1 WHERE project_id=$2",
        [replacement, projectId],
      );

      return created;
    });
    const launched = await launchAgentRun({
      agentId: "pkg:driver",
      projectId,
      trigger: { source: "cron" },
      agentScheduleId: scheduleId,
      runId: claim!.reservedRunId,
      agentTriggerReservation: {
        attemptId: claim!.id,
        runId: claim!.reservedRunId,
      },
      db,
    });

    if (!("runId" in launched)) throw new Error("Expected a launched cron run");
    expect(launched.runId).toBe(claim!.reservedRunId);
    const row = (
      await pool.query(
        "SELECT flow_revision_id,scheduled_request_snapshot FROM runs WHERE id=$1",
        [launched.runId],
      )
    ).rows[0];

    expect(row.flow_revision_id).toBe(revisionId);
    expect(row.scheduled_request_snapshot).toEqual(
      claim!.scheduledRequestSnapshot,
    );
  });
});

describe("scheduled request successor lineage", () => {
  it.each(["manual_relaunch", "budget_restart"] as const)(
    "retains request and driving persona through %s",
    async (kind) => {
      const { claimCronAgentAttempt } =
        await import("@/lib/agents/trigger-attempts");
      const scheduleId = randomUUID();

      await pool.query(
        "INSERT INTO agent_schedules(id,agent_id,project_id,trigger_type,cron_expr,timezone,next_fire_at,request_at_launch) VALUES($1,'pkg:driver',$2,'cron','* * * * *','UTC',now()-interval '1 minute','Retain source request 😀')",
        [scheduleId, projectId],
      );
      const claim = await claimCronAgentAttempt(
        testDatabase.db,
        scheduleId,
        new Date(),
        new Date(Date.now() + 60_000),
      );

      if (!claim) throw new Error("Scheduled source was not claimed");
      const snapshot = claim.scheduledRequestSnapshot;
      const original = await launchAgentRun({
        agentId: "pkg:driver",
        projectId,
        trigger: { source: "cron" },
        agentScheduleId: scheduleId,
        runId: claim.reservedRunId,
        agentTriggerReservation: {
          attemptId: claim.id,
          runId: claim.reservedRunId,
        },
        db,
      });

      if (!("runId" in original)) throw new Error("Expected source run");
      const source = (
        await pool.query("SELECT task_id,flow_id FROM runs WHERE id=$1", [
          original.runId,
        ])
      ).rows[0];
      let successor: { runId: string };
      let displayedBudgetPolicy: ReturnType<
        typeof expandExecutionPolicy
      > | null = null;

      if (kind === "manual_relaunch") {
        await pool.query(
          "UPDATE runs SET status='Failed',ended_at=now() WHERE id=$1",
          [original.runId],
        );
        successor = await launchManualTaskFlow(source.task_id, original.runId);
      } else {
        await pool.query("UPDATE runs SET status='NeedsInput' WHERE id=$1", [
          original.runId,
        ]);
        const hitlRequestId = randomUUID();

        await pool.query(
          "INSERT INTO hitl_requests(id,run_id,step_id,kind,prompt,schema) VALUES($1,$2,'code','budget_breach','Budget requires a decision',$3::jsonb)",
          [
            hitlRequestId,
            original.runId,
            JSON.stringify({
              kind: "budget_breach",
              scope: "run",
              meter: "tokens",
              current: 120,
              limit: 100,
              decisions: ["raise", "abandon"],
            }),
          ],
        );
        const principal = await interactiveTaskLaunchPrincipal();
        const preview = await previewBudgetRestart(
          testDatabase.db,
          principal,
          original.runId,
          hitlRequestId,
        );

        displayedBudgetPolicy = expandExecutionPolicy(
          preview.settings.executionPolicy,
        );
        expect(displayedBudgetPolicy).toMatchObject({
          permissions: "auto_approve",
          humanGate: "auto_pass",
        });
        const { hosts } = await fakeExecutionHosts(testDatabase.db, {
          runId: original.runId,
        });
        const response = await respondToHitl(
          {
            runId: original.runId,
            hitlRequestId,
            body: { optionId: "restart", restartLaunch: preview.request },
          },
          { kind: "user", userId: actorUserId, label: "Fixture user" },
          {
            db: testDatabase.db,
            executionHosts: hosts,
            restartPrincipal: principal,
          },
        );
        const receipt: Readonly<{ state: string; intentId: string }> =
          await response.json();

        expect(response.status).toBe(202);
        expect(receipt).toMatchObject({ state: "restart_queued" });
        const bound = await prepareTaskLaunchIntent(
          testDatabase.db,
          receipt.intentId,
        );

        if (!bound.runId)
          throw new Error(`Budget successor did not bind: ${bound.reason}`);
        successor = { runId: bound.runId };
      }
      const row = (
        await pool.query(
          "SELECT agent_id,source_agent_id,scheduled_request_snapshot,execution_policy FROM runs WHERE id=$1",
          [successor.runId],
        )
      ).rows[0];

      expect(row.scheduled_request_snapshot).toEqual(snapshot);
      expect(row.agent_id).toBe("pkg:driver");
      expect(row.source_agent_id).toBe("pkg:driver");
      if (displayedBudgetPolicy)
        expect(expandExecutionPolicy(row.execution_policy)).toEqual(
          displayedBudgetPolicy,
        );
      else
        expect(expandExecutionPolicy(row.execution_policy)).toMatchObject({
          permissions: "ask",
          humanGate: "stop",
        });
      const { loadFlowScheduledRequestSource } =
        await import("@/lib/agents/scheduled-request-lineage");

      await expect(
        loadFlowScheduledRequestSource(testDatabase.db, {
          sourceRunId: original.runId,
          projectId: randomUUID(),
          taskId: source.task_id,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "scheduled_request_source_mismatch" },
      });

      const unrelatedTask = randomUUID();

      await pool.query(
        "INSERT INTO tasks (id,project_id,number,title,prompt,flow_id) VALUES ($1,$2,99,'other','other',$3)",
        [unrelatedTask, projectId, source.flow_id],
      );
      await expect(
        launchManualTaskFlow(unrelatedTask, original.runId),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_source_unavailable" },
      });
    },
  );
});

it("keeps ordinary Flow event payloads separate from authorized scheduled lineage", async () => {
  const launched = await launchAgentRun({
    agentId: "pkg:driver",
    projectId,
    trigger: {
      source: "domain_event",
      payload: { kind: "budget_restart", oldRunId: "ordinary-event-data" },
    },
    db,
  });

  if (!("runId" in launched))
    throw new Error("Expected event-driven Flow launch");
  expect(
    (
      await pool.query(
        "SELECT scheduled_request_snapshot FROM runs WHERE id=$1",
        [launched.runId],
      )
    ).rows[0].scheduled_request_snapshot,
  ).toBeNull();
});
