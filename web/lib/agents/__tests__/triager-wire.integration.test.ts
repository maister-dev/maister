import type { Db } from "@/lib/execution-host/db";
// Phase 5 / T5.3 (ADR-112): the Triager behavioral wire-through, end-to-end
// against a real Postgres. Two halves:
//   (a) a task.created domain event with the triager's event binding makes the
//       agent_triggers consumer enqueue a triager run_kind='agent' run; an
//       agent-actored event (its own comment) does NOT re-trigger it
//       (self-exclusion);
//   (b) a simulated triager recording a verdict + enqueue:true via the real
//       applyTriageVerdict op stamps the task triaged + launch_mode='auto',
//       which the auto_launch_triaged tick then launches as a flow run.
//
// The launch seams are injected (consumer `launch` for (a) is the REAL
// launchAgentRun resolving the project-pinned triager.md fixture; the tick
// `launch` for (b) is a stub), so no real git/supervisor is needed.
//
// NOTE: a live-agent end-to-end (the triager process actually calling the MCP
// triage ops) is verified manually per project convention; this test fixes the
// wiring contract around the agent, not the agent's own reasoning.

import type { DomainEventRow } from "@/lib/db/schema";

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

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

import { GET as GET_EXT_TASK } from "@/app/api/v1/ext/projects/[slug]/tasks/[taskId]/route";
import { GET as launchOptions } from "@/app/api/runs/launch-options/route";
import { requireActiveUserById } from "@/lib/authz";
import { getBoardData } from "@/lib/queries/board";
import { getWorkTable } from "@/lib/queries/work-table";
import { loadTaskDetailPageData } from "@/lib/queries/task-detail-page";
import { taskNextAction } from "@/lib/tasks/task-next-action";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { parseAgentDefinition } from "@/lib/agents/definition";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { prepareAgentRunFinalization } from "@/lib/agents/finalization";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { operationalWorkspace } from "@/lib/agents/operational-context";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import { attachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import { LIBRARIAN_TOOLSET } from "@/lib/librarian/toolset";
import { actorForUserId } from "@/lib/social/activity";
import { getTaskDTO } from "@/lib/services/tasks";
import { generateToken } from "@/lib/tokens/secret";
import { AGENT_TOKEN_SCOPES } from "@/types/token-scopes";
import { addDetachedWorktree } from "@/lib/worktree";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { initRepo } from "@/test-support/git-fixture";
import { operationalSuccessFixture } from "@/test-support/operational-agent";
import { qualificationFixture } from "@/test-support/task-qualification";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { getTaskQualificationHistory } from "@/lib/tasks/qualification-queries";
import { applyTriageFlag, sendTaskToTriage } from "@/lib/services/triage";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const capturedQueryLogs: Array<Record<string, unknown>> = [];

vi.mock("pino", async (original) => {
  const actual = await original<typeof import("pino")>();

  return {
    ...actual,
    default: (...args: Parameters<typeof actual.default>) => {
      const options = args[0];

      if (
        options &&
        typeof options === "object" &&
        "name" in options &&
        options.name === "task-qualification-queries"
      ) {
        return actual.default(options, {
          write: (line: string): void => {
            capturedQueryLogs.push(JSON.parse(line) as Record<string, unknown>);
          },
        });
      }

      return actual.default(...args);
    },
  };
});

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();
  return {
    ...actual,
    requireActiveSession: () => actual.requireActiveUserById(assessmentUserId, db),
  };
});
vi.mock("@/lib/execution-host/platform-status", () => ({
  getPlatformStatus: async () => ({ kind: "ready" }),
}));
vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: StartedPostgresTestDb["db"];
let cacheRoot: string;
let worktreesTmp: string;
let originalWorktreesRoot: string | undefined;
const assessmentUserId = randomUUID();

let triggers: typeof import("@/lib/agents/triggers");
let applyTriageVerdict: typeof import("@/lib/services/triage").applyTriageVerdict;
let runAutoLaunchTriagedJob: typeof import("@/lib/scheduler/handlers/auto-launch-triaged").runAutoLaunchTriagedJob;

const TRIAGER_MD_PATH = path.join(
  __dirname,
  "fixtures",
  "core-package",
  "legacy-triager.md",
);

const AGENT_ID = "core:triager";

beforeAll(async () => {
  cacheRoot = await mkdtemp(path.join(os.tmpdir(), "maister-wire-"));

  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;
  await pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES($1,$2,'admin','active',false)",
    [assessmentUserId, `${assessmentUserId}@test.local`],
  );
  // ADR-166: every launch places the run on the local execution host.
  await fakeExecutionHosts(db);

  triggers = await import("@/lib/agents/triggers");
  ({ applyTriageVerdict } = await import("@/lib/services/triage"));
  ({ runAutoLaunchTriagedJob } =
    await import("@/lib/scheduler/handlers/auto-launch-triaged"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  await rm(cacheRoot, { recursive: true, force: true });
});

let projectId: string;
let executorId: string;
let flowId: string;
let installedPath: string;

beforeEach(async () => {
  worktreesTmp = await mkdtemp(path.join(os.homedir(), ".maister-wire-wt-"));
  originalWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = worktreesTmp;

  await pool.query(`DELETE FROM "task_activity"`);
  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "task_relations"`);
  await pool.query(`DELETE FROM "tasks"`);
  await pool.query(`DELETE FROM "agent_schedules"`);
  await pool.query(`DELETE FROM "agent_project_links"`);
  await pool.query(`DELETE FROM "agents"`);
  await pool.query(`DELETE FROM "project_package_attachments"`);
  await pool.query(`DELETE FROM "package_installs"`);
  await pool.query(`DELETE FROM "flows"`);
  await pool.query(`DELETE FROM "flow_revisions"`);
  await pool.query(`DELETE FROM "projects"`);

  projectId = randomUUID();
  executorId = randomUUID();
  const repoPath = await initRepo(path.join(cacheRoot, `repo-${projectId}`));

  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', $4, 'main', 'maister/', '/tmp/maister.yaml', $3, 1)`,
    [
      projectId,
      `p-${projectId.slice(0, 8)}`,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
      repoPath,
    ],
  );

  await (db as any)
    .insert((await import("@/lib/db/schema")).platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
    [executorId],
  );

  // The core package: real triager.md copied into a fresh install dir, the
  // package_installs row + attachment + (for the real launch path) the matching
  // flow pin, so resolveEffectiveAgentDefinition resolves the triager.
  installedPath = path.join(cacheRoot, `core-${randomUUID().slice(0, 8)}`);
  await mkdir(path.join(installedPath, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(installedPath, "maister-agents", "triager.md"),
    await readFile(TRIAGER_MD_PATH, "utf8"),
    "utf8",
  );

  const packageInstallId = randomUUID();

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/maisterhq/maister-plugins', 'core', 'v1.0.0', 'rev-core-1',
             '{"spec":{"name":"core","compat":{"engine_min":"3.9.0"},"flows":[]},"inventory":{"platformAgents":["triager"]}}'::jsonb,
             'digest', $2, 'Installed', 'trusted')`,
    [packageInstallId, installedPath],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'core')`,
    [randomUUID(), projectId, packageInstallId],
  );

  // Register the catalog index row from the real definition (flow-less pkg).
  await registerPackageAgents(packageInstallId, db);

  // A separate launchable flow the triager would route a task to (and the tick
  // launches). Independent of the core package.
  const flowRevisionId = randomUUID();

  await pool.query(
    `INSERT INTO "flow_revisions"
       ("id", "flow_ref_id", "source", "version_label", "resolved_revision",
        "manifest_digest", "manifest", "schema_version", "installed_path", "package_status")
     VALUES ($1, 'bugfix', 'github.com/acme/bugfix', 'v1.0.0', 'rev-bugfix-1',
             'digest', '{}'::jsonb, 1, $2, 'Installed')`,
    [flowRevisionId, installedPath],
  );
  flowId = randomUUID();
  await pool.query(
    `INSERT INTO "flows"
       ("id", "project_id", "flow_ref_id", "source", "version", "installed_path",
        "manifest", "schema_version", "enabled_revision_id", "enablement_state",
        "trust_status", "version_binding")
     VALUES ($1, $2, 'bugfix', 'github.com/acme/bugfix', 'v1.0.0', $3,
             '{}'::jsonb, 1, $4, 'Enabled', 'trusted', 'pinned')`,
    [flowId, projectId, installedPath, flowRevisionId],
  );
});

afterEach(async () => {
  if (originalWorktreesRoot === undefined) {
    delete process.env.MAISTER_WORKTREES_ROOT;
  } else {
    process.env.MAISTER_WORKTREES_ROOT = originalWorktreesRoot;
  }
  await rm(worktreesTmp, { recursive: true, force: true });
});

// Attach + link the triager + seed its recommended event binding.
async function attachAndBindTriager(): Promise<void> {
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id", "enabled") VALUES ($1, $2, $3, true)`,
    [randomUUID(), AGENT_ID, projectId],
  );
  await pool.query(
    `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match", "enabled")
     VALUES ($1, $2, $3, 'event', '{"kinds":["task.created","task.triage_requeued"]}'::jsonb, true)`,
    [randomUUID(), AGENT_ID, projectId],
  );
}

async function seedTask(): Promise<string> {
  const taskId = randomUUID();
  const number = Math.trunc(Math.random() * 1e9) + 1;

  await pool.query(
    `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "stage", "attempt_number")
     VALUES ($1, $2, $3, 'Login is broken', 'fix the login bug', 'Backlog', 'Backlog', 1)`,
    [taskId, projectId, number],
  );

  return taskId;
}

function fakeEvent(overrides: Partial<DomainEventRow>): DomainEventRow {
  return {
    id: 1n as unknown as DomainEventRow["id"],
    kind: "task.created",
    projectId,
    taskId: null,
    runId: null,
    actorType: "user",
    actorId: randomUUID(),
    payload: { title: "t" },
    occurredAt: new Date(),
    createdAt: new Date(),
    txId: "0" as unknown as DomainEventRow["txId"],
    ...overrides,
  } as DomainEventRow;
}

async function agentRunCount(): Promise<number> {
  const r = await pool.query(
    `SELECT count(*)::int AS n FROM "runs" WHERE "agent_id" = $1 AND "run_kind" = 'agent'`,
    [AGENT_ID],
  );

  return r.rows[0].n;
}

describe("(a) task.created -> agent_triggers consumer enqueues a triager run", () => {
  it("enqueues exactly one run_kind='agent' run for the triager via the REAL launch path", async () => {
    await attachAndBindTriager();
    const taskId = await seedTask();

    // The real consumer launch path resolves the project-pinned triager.md.
    const consumer = triggers.buildAgentTriggersConsumer({ db });

    await pool.query(
      `INSERT INTO domain_events(id,project_id,task_id,kind,payload,occurred_at)
      OVERRIDING SYSTEM VALUE VALUES(5001,$1,$2,'task.created','{}',now())`,
      [projectId, taskId],
    );
    await consumer.handle([
      fakeEvent({
        id: 5001 as unknown as DomainEventRow["id"],
        kind: "task.created",
        taskId,
      }),
    ]);

    const rows = await pool.query(
      `SELECT "run_kind", "status", "trigger_source", "trigger_event_id", "task_id" FROM "runs" WHERE "agent_id" = $1`,
      [AGENT_ID],
    );

    expect(rows.rows).toHaveLength(1);
    expect(rows.rows[0].run_kind).toBe("agent");
    expect(rows.rows[0].status).toBe("Pending");
    expect(rows.rows[0].trigger_source).toBe("domain_event");
    expect(Number(rows.rows[0].trigger_event_id)).toBe(5001);
    expect(rows.rows[0].task_id).toBe(taskId);
  });

  it("a human triage requeue runs the triager once and redelivery deduplicates", async () => {
    await attachAndBindTriager();
    const taskId = await seedTask();

    await pool.query(
      `INSERT INTO domain_events(id,project_id,task_id,kind,payload,occurred_at)
      OVERRIDING SYSTEM VALUE VALUES(5002,$1,$2,'task.triage_requeued','{}',now())`,
      [projectId, taskId],
    );
    const event = fakeEvent({
      id: 5002 as unknown as DomainEventRow["id"],
      kind: "task.triage_requeued",
      taskId,
      actorType: "user",
      actorId: randomUUID(),
    });
    const consumer = triggers.buildAgentTriggersConsumer({ db });

    await consumer.handle([event]);
    await consumer.handle([event]);

    const rows = await pool.query(
      `SELECT "trigger_event_id", "task_id" FROM "runs" WHERE "agent_id" = $1`,
      [AGENT_ID],
    );

    expect(rows.rows).toEqual([{ trigger_event_id: "5002", task_id: taskId }]);
  });

  it("comments do not re-trigger the triager", async () => {
    await attachAndBindTriager();
    const taskId = await seedTask();

    const consumer = triggers.buildAgentTriggersConsumer({ db });

    // Comments remain available to other comment-processing agents, but the
    // triager's Human-ask loop must only advance through task.triage_requeued.
    await consumer.handle([
      fakeEvent({
        id: 5002 as unknown as DomainEventRow["id"],
        kind: "task.comment_added",
        taskId,
        actorType: "agent",
        actorId: AGENT_ID,
      }),
    ]);

    await consumer.handle([
      fakeEvent({
        id: 5003 as unknown as DomainEventRow["id"],
        kind: "task.comment_added",
        taskId,
        actorType: "user",
        actorId: randomUUID(),
      }),
    ]);

    expect(await agentRunCount()).toBe(0);
  });
});

describe("(b) triager verdict + enqueue -> auto_launch_triaged tick launches a flow run", () => {
  it("a legacy enqueue proposal needs explicit current qualification before the tick launches the selected Flow", async () => {
    const taskId = await seedTask();

    // Simulate the triager recording its verdict with enqueue:true (the same op
    // the ext triage route calls), in a transaction as the route does.
    await db.transaction(async (tx: Db) => {
      await applyTriageVerdict(tx, {
        taskId,
        projectId,
        verdict: {
          flowId,
          runnerId: executorId,
          baseBranch: "main",
        },
        actor: actorForUserId(null),
        enqueue: true,
      });
    });

    // The task is now triaged + auto-enqueued.
    const task = (
      await pool.query(
        `SELECT "triage_status", "launch_mode", "flow_id" FROM "tasks" WHERE "id" = $1`,
        [taskId],
      )
    ).rows[0];

    expect(task.triage_status).toBe("triaged");
    expect(task.launch_mode).toBe("auto");
    expect(task.flow_id).toBe(flowId);

    const unqualifiedLaunch = vi.fn(async () => ({
      runId: randomUUID(),
      status: "Running" as const,
    }));
    const unqualified = await runAutoLaunchTriagedJob({
      db,
      launch: unqualifiedLaunch,
    });

    expect(unqualified.launched).toBe(0);
    expect(unqualifiedLaunch).not.toHaveBeenCalled();
    await sendTaskToTriage(
      {
        taskId,
        projectId,
        taskRef: "Fixture-1",
        title: "Qualified automatic delivery",
        actor: { type: "user", id: assessmentUserId },
      },
      testDatabase.db,
    );
    const current = await pool.query(
      "SELECT qualification_input_revision FROM tasks WHERE id=$1",
      [taskId],
    );

    const assessment = await prepareTaskQualification(testDatabase.db, {
      projectId,
      taskId,
      author: {
        kind: "user",
        identity: assessmentUserId,
        userId: assessmentUserId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: current.rows[0].qualification_input_revision,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        flowId,
        runnerId: executorId,
        enqueue: true,
      },
    });

    await testDatabase.db.transaction(assessment.apply);

    // The tick runs with an injected launch (no real git/supervisor) and picks
    // up the candidate.
    const launches: Array<{ taskId: string | undefined }> = [];
    const summary = await runAutoLaunchTriagedJob({
      db,
      launch: async (input) => {
        launches.push({ taskId: input.taskId });

        return { runId: randomUUID(), status: "Running" };
      },
    });

    expect(summary.launched).toBe(1);
    expect(summary.gaveUp).toBe(0);
    expect(launches).toEqual([{ taskId }]);
  });

  it("a flagged task is NOT launched by the tick (held)", async () => {
    const taskId = await seedTask();

    await db.transaction((tx: Db) =>
      applyTriageFlag(tx, {
        taskId,
        projectId,
        actor: actorForUserId(null),
      }),
    );

    const launches: string[] = [];
    const summary = await runAutoLaunchTriagedJob({
      db,
      launch: async (input) => {
        launches.push(input.taskId ?? "");

        return { runId: randomUUID(), status: "Running" };
      },
    });

    expect(summary.launched).toBe(0);
    expect(launches).toEqual([]);
  });
});

describe("IT-DAR-04: consistent task_get revisions, proposed vs applied targets, stale WARN, and scope fences", () => {
  it("IT-DAR-04 projects task/target revisions, proposed vs applied targets, stale WARN without leaking hidden counts, and preserves librarian/agent scope fences", async () => {
    capturedQueryLogs.length = 0;

    // Fence check: neither librarian toolset nor default agent scopes expand.
    expect(LIBRARIAN_TOOLSET).not.toContain("task_target_list");
    expect(LIBRARIAN_TOOLSET).not.toContain("triage_set");
    expect(AGENT_TOKEN_SCOPES).not.toContain("agents:read");

    // Seed a trusted package with an eligible project agent and a hidden off/disabled agent.
    const teamPkgDir = path.join(cacheRoot, `team-${randomUUID().slice(0, 8)}`);
    await mkdir(path.join(teamPkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(teamPkgDir, "maister-agents", "developer.md"),
      [
        "---",
        "name: Project Developer",
        "description: Handles focused code fixes",
        "route_when: Targeted bug fixes and small refactors",
        "workspace: worktree",
        "mode: session",
        "risk_tier: standard",
        "triggers: [manual]",
        "---",
        "Implement the task.",
        "",
      ].join("\n"),
      "utf8",
    );
    await writeFile(
      path.join(teamPkgDir, "maister-agents", "secret-hidden.md"),
      [
        "---",
        "name: Secret Hidden Agent Sentinel",
        "description: Must never leak into task DTOs or WARN logs",
        "workspace: worktree",
        "mode: session",
        "risk_tier: standard",
        "triggers: [manual]",
        "---",
        "Hidden.",
        "",
      ].join("\n"),
      "utf8",
    );
    const teamPkgId = randomUUID();
    await pool.query(
      `INSERT INTO "package_installs"
         ("id", "source_url", "name", "version_label", "resolved_revision",
          "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
       VALUES ($1, 'github.com/maisterhq/team', 'project-team', 'v1.0.0', 'rev-team-1',
               '{"spec":{"name":"project-team","compat":{"engine_min":"3.19.0"},"flows":[]},"inventory":{"platformAgents":["developer","secret-hidden"]}}'::jsonb,
               'digest-team', $2, 'Installed', 'trusted')`,
      [teamPkgId, teamPkgDir],
    );
    await pool.query(
      `INSERT INTO "project_package_attachments"
         ("id", "project_id", "package_install_id", "package_name")
       VALUES ($1, $2, $3, 'project-team')`,
      [randomUUID(), projectId, teamPkgId],
    );
    await registerPackageAgents(teamPkgId, db);

    await pool.query("UPDATE projects SET task_queue_settings=$1 WHERE id=$2", [
      { allowAgentAutoLaunch: true, edgeDrain: true, maxInFlightAuto: 1 }, projectId,
    ]);
    const devLink = await attachAgent(
      {
        projectId,
        agentId: "project-team:developer",
        enabled: true,
        taskParticipation: "automatic",
      },
      db,
    );
    const hiddenLink = await attachAgent(
      {
        projectId,
        agentId: "project-team:secret-hidden",
        enabled: false,
        taskParticipation: "off",
      },
      db,
    );

    const projectRow = (
      await pool.query(`SELECT slug, repo_path FROM projects WHERE id = $1`, [
        projectId,
      ])
    ).rows[0] as { slug: string; repo_path: string };
    const repoSha = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: projectRow.repo_path,
      encoding: "utf8",
    }).trim();

    // Mint a project token with tasks:read to call the real external task_get route.
    const readTok = generateToken();
    await pool.query(
      `INSERT INTO project_tokens(id, project_id, name, token_hash, prefix, token_kind, scopes, origin_kind)
       VALUES ($1, $2, 'read-tok', $3, $4, 'project', $5::jsonb, NULL)`,
      [
        randomUUID(),
        projectId,
        readTok.hash,
        readTok.prefix,
        JSON.stringify(["tasks:read"]),
      ],
    );

    const fetchExtTask = async (taskId: string) => {
      const req = new NextRequest(
        `http://localhost/api/v1/ext/projects/${projectRow.slug}/tasks/${taskId}`,
        {
          method: "GET",
          headers: { authorization: `Bearer ${readTok.secret}` },
        },
      );
      const res = await GET_EXT_TASK(req, {
        params: Promise.resolve({ slug: projectRow.slug, taskId }),
      });

      expect(res.status).toBe(200);
      return (await res.json()) as Awaited<ReturnType<typeof getTaskDTO>>;
    };

    // 1. Seed a required-qualification unassigned task + a running operational qualifier run.
    const taskId = await seedTask();
    await pool.query(
      `UPDATE tasks SET qualification_mode = 'required' WHERE id = $1`,
      [taskId],
    );
    const qualRunId = randomUUID();
    const qualTok = generateToken();
    const qualTokId = randomUUID();
    const qualifierContract = buildOperationalContract({
      parsed: parseAgentDefinition(
        AGENT_ID,
        [
          "---",
          "name: Triager Qualifier",
          "description: Qualifies incoming tasks",
          "kind: operational",
          "completion: {contract: operational_v1}",
          "task_qualification: {contract: v1, role: qualifier}",
          "workspace: repo_read",
          "workspace_ref: task_target",
          "mode: session",
          "triggers: [manual]",
          "risk_tier: read_only",
          "platform_mcp: false",
          "---",
          "Qualify the task.",
          "",
        ].join("\n"),
      ),
      sourcePath: path.join(installedPath, "maister-agents", "triager.md"),
      packageName: "core",
      packageInstallId: randomUUID(),
      installedPath,
      manifest: null,
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-core-1",
      execTrust: "trusted",
    });
    const qualSnapshot = {
      version: 1 as const,
      role: "qualifier" as const,
      taskId,
      target: "main",
      sha: repoSha,
    };
    const qualContext = await operationalWorkspace(db, {
      id: qualRunId,
      projectId,
      agentWorkspace: "repo_read",
      resultContract: qualifierContract,
    });
    if (qualContext.ownerKind !== "project") {
      throw new Error("Expected a project operational workspace");
    }
    await addDetachedWorktree({
      projectRepoPath: qualContext.repoPath,
      worktreePath: qualContext.cwd,
      committish: "main",
    });
    const qualBaseline = await captureOperationalGeneration(
      db,
      qualContext.cwd,
      await captureOperationalBaseline(
        db,
        qualContext.cwd,
        "ephemeral_checkout",
      ),
      [],
    );
    const effectiveTriager = await resolveEffectiveAgentDefinition(
      { projectId, agentId: AGENT_ID },
      db,
    );
    await pool.query(
      `INSERT INTO runs (
         id, project_id, task_id, run_kind, status, flow_version,
         agent_id, source_agent_id, agent_kind, agent_workspace,
         launched_at, activity_sort_at, activity_timestamp_provenance,
         agent_activity_snapshot, result_contract, task_qualification_snapshot, operational_integrity_baseline
       ) VALUES ($1, $2, $3, 'agent', 'Running', 'agent', $4, $4, 'operational', 'repo_read', now(), now(), 'launch', $5::jsonb, $6::jsonb, $7::jsonb, $8::jsonb)`,
      [
        qualRunId,
        projectId,
        taskId,
        AGENT_ID,
        JSON.stringify(
          buildAgentActivitySnapshot(AGENT_ID, effectiveTriager),
        ),
        JSON.stringify(qualifierContract),
        JSON.stringify(qualSnapshot),
        JSON.stringify(qualBaseline),
      ],
    );
    await pool.query(
      `INSERT INTO project_tokens(id, project_id, name, token_hash, prefix, token_kind, agent_id, bound_run_id, scopes, origin_kind)
       VALUES ($1, $2, $8, $3, $4, 'agent', $5, $6, $7::jsonb, 'agent_run')`,
      [
        qualTokId,
        projectId,
        qualTok.hash,
        qualTok.prefix,
        AGENT_ID,
        qualRunId,
        JSON.stringify(["tasks:triage", "tasks:read"]),
        `agent-run:${qualRunId}`,
      ],
    );

    const candidatePrepared = await prepareTaskQualification(db, {
      projectId,
      taskId,
      author: { kind: "agent_run", runId: qualRunId, tokenId: qualTokId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        expectedTargetRevision: 0,
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: devLink.linkId,
          expectedLinkRevision: 1,
          enqueue: true,
        },
      },
    });
    const candidateReceipt = await db.transaction(candidatePrepared.apply);

    // Before publication: candidate is staged -> executionTarget stays unassigned,
    // qualification exposes proposedRouting + routingStatus: "proposed".
    const whileCandidate = await fetchExtTask(taskId);
    expect(whileCandidate).toMatchObject({
      revision: 0,
      targetRevision: 0,
      targetSource: "legacy",
      executionTarget: { kind: "unassigned" },
      qualification: {
        routingStatus: "proposed",
        proposedRouting: {
          targetKind: "agent",
          attachmentId: devLink.linkId,
          agentLabel: "Project Developer",
          expectedLinkRevision: 1,
          runnerId: null,
          staleReason: null,
        },
      },
    });

    // Clean publication applies the agent target atomically -> task_get reflects applied target.
    const finalized = await prepareAgentRunFinalization(qualRunId, "Done", {
      db,
      finalText: `\`\`\`json maister:output\n${JSON.stringify({
        ...operationalSuccessFixture(),
        references: [
          {
            kind: "other",
            id: candidateReceipt.qualificationId,
            state: "confirmed",
          },
        ],
      })}\n\`\`\``,
    });
    expect(await db.transaction(finalized.apply)).toMatchObject({
      status: "Done",
    });

    const afterApply = await fetchExtTask(taskId);
    if (!afterApply) throw new Error("Expected the qualified task");
    expect(afterApply).toMatchObject({
      targetRevision: 1,
      targetSource: "triage",
      executionTarget: { kind: "agent", attachmentId: devLink.linkId },
      qualification: {
        decision: "ready",
        routingStatus: "applied",
        proposedRouting: {
          targetKind: "agent",
          attachmentId: devLink.linkId,
          agentLabel: "Project Developer",
          expectedLinkRevision: 1,
          staleReason: null,
        },
      },
    });

    // Qualification history carries the same proposedRouting projection.
    const history = await getTaskQualificationHistory(db, {
      projectId,
      taskId,
    });
    expect(history.items[0]?.proposedRouting).toMatchObject({
      targetKind: "agent",
      attachmentId: devLink.linkId,
      agentLabel: "Project Developer",
      expectedLinkRevision: 1,
      staleReason: null,
    });

    // A trusted repin can change the effective definition without changing the link.
    const eventOnlyDir = path.join(cacheRoot, `team-${randomUUID()}`);
    const eventOnlyId = randomUUID();
    const developer = await readFile(path.join(teamPkgDir, "maister-agents", "developer.md"), "utf8");

    await mkdir(path.join(eventOnlyDir, "maister-agents"), { recursive: true });
    await writeFile(path.join(eventOnlyDir, "maister-agents", "developer.md"),
      developer.replace("triggers: [manual]", "triggers: [domain_event]"));
    await pool.query(
      `INSERT INTO package_installs
         (id, source_url, name, version_label, resolved_revision, manifest, manifest_digest,
          installed_path, package_status, trust_status)
       SELECT $1, source_url, name, 'v2.0.0', 'rev-team-2', manifest, 'digest-team-2',
              $2, package_status, trust_status FROM package_installs WHERE id=$3`,
      [eventOnlyId, eventOnlyDir, teamPkgId],
    );
    const repin = (installId: string) => pool.query(
      "UPDATE project_package_attachments SET package_install_id=$1 WHERE project_id=$2 AND package_name='project-team'",
      [installId, projectId],
    );

    const reader = await requireActiveUserById(assessmentUserId, db);
    const expectLaunchStatus = async (expected: "automatic_queued" | "stale_routing") => {
      const [board, work, detail, options] = await Promise.all([
        getBoardData(projectId, reader.id),
        getWorkTable(reader),
        loadTaskDetailPageData(projectRow.slug, afterApply.number, reader),
        launchOptions(new NextRequest(`http://localhost/api/runs/launch-options?taskId=${taskId}`)),
      ]);
      if (!detail) throw new Error("Expected a visible task");
      const card = Object.values(board.columns).flatMap((column) => column.backlog)
        .find((task) => task.taskId === taskId);
      const nextAction = taskNextAction({
        taskStatus: "Backlog",
        launchable: detail.manualLaunchability === "launchable",
        latestRun: null,
        completionReady: false,
        canAct: detail.canAct,
        launchStatusInput: detail.launchStatusInput,
      });

      expect(options.status).toBe(200);
      expect.soft(card?.launchStatus).toBe(expected);
      expect.soft(work.rows.find((task) => task.taskId === taskId)?.launchStatus).toBe(expected);
      expect.soft(nextAction.launchStatus).toBe(expected);
      expect.soft(await options.json()).toMatchObject({
        launchStatus: expected,
        qualification: { freshness: "current", qualificationId: candidateReceipt.qualificationId },
        assignedAgent: { eligible: expected === "automatic_queued" },
      });
    };

    await expectLaunchStatus("automatic_queued");
    const hiddenDraft = await launchOptions(new NextRequest(
      `http://localhost/api/runs/launch-options?taskId=${taskId}&editorTarget=agent:${hiddenLink.linkId}`,
    ));
    expect(hiddenDraft.status).toBe(404);
    expect(await hiddenDraft.text()).not.toContain("Secret Hidden Agent Sentinel");
    await repin(eventOnlyId);
    await expectLaunchStatus("stale_routing");
    expect(await fetchExtTask(taskId)).toMatchObject({
      qualification: { decision: "ready", routingStatus: "stale", proposedRouting: { staleReason: "target_ineligible" } },
    });
    expect((await getTaskQualificationHistory(db, { projectId, taskId })).items[0]?.proposedRouting)
      .toMatchObject({ attachmentId: devLink.linkId, expectedLinkRevision: 1, staleReason: "target_ineligible" });
    await repin(teamPkgId);
    await expectLaunchStatus("automatic_queued");
    expect(await fetchExtTask(taskId)).toMatchObject({ qualification: { decision: "ready", routingStatus: "applied" } });
    expect((await getTaskQualificationHistory(db, { projectId, taskId })).items).toEqual(history.items);

    // Detaching the provider leaves the historical decision and link in place.
    await pool.query("DELETE FROM project_package_attachments WHERE project_id=$1 AND package_install_id=$2",
      [projectId, teamPkgId]);
    expect(await fetchExtTask(taskId)).toMatchObject({
      executionTarget: { kind: "agent", attachmentId: devLink.linkId },
      qualification: { routingStatus: "stale", proposedRouting: { staleReason: "target_ineligible" } },
    });
    expect((await getTaskQualificationHistory(db, { projectId, taskId })).items[0]?.proposedRouting)
      .toMatchObject({ attachmentId: devLink.linkId, staleReason: "target_ineligible" });
    await pool.query(
      "INSERT INTO project_package_attachments (id, project_id, package_install_id, package_name) VALUES ($1, $2, $3, 'project-team')",
      [randomUUID(), projectId, teamPkgId],
    );
    expect(await fetchExtTask(taskId)).toMatchObject({ qualification: { routingStatus: "applied" } });

    // 2. Protected explicit target: human picked a Flow, qualifier proposes devLink ->
    // applied target stays the explicit Flow while qualification shows routingStatus: "proposed".
    const protectedTaskId = await seedTask();
    await pool.query(
      `UPDATE tasks
       SET qualification_mode = 'required',
           flow_id = $2,
           target_revision = 1,
           target_source = 'explicit'
       WHERE id = $1`,
      [protectedTaskId, flowId],
    );
    const protectedPrep = await prepareTaskQualification(db, {
      projectId,
      taskId: protectedTaskId,
      author: {
        kind: "user",
        identity: assessmentUserId,
        userId: assessmentUserId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        expectedTargetRevision: 1,
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: devLink.linkId,
          expectedLinkRevision: 1,
          enqueue: false,
        },
      },
    });
    await db.transaction(protectedPrep.apply);

    const protectedDto = await fetchExtTask(protectedTaskId);
    expect(protectedDto).toMatchObject({
      targetRevision: 1,
      targetSource: "explicit",
      executionTarget: { kind: "flow", flowId },
      qualification: {
        decision: "ready",
        routingStatus: "proposed",
        proposedRouting: {
          targetKind: "agent",
          attachmentId: devLink.linkId,
          agentLabel: "Project Developer",
          expectedLinkRevision: 1,
          staleReason: null,
        },
      },
    });

    // 3. Stale proposal: disable devLink -> routingStatus becomes "stale" with WARN log
    // and ZERO leaked hidden agent names or counts!
    await updateAgentLink(
      { projectId, agentId: "project-team:developer", patch: { enabled: false } },
      db,
    );
    capturedQueryLogs.length = 0;

    const staleDisabled = await fetchExtTask(protectedTaskId);
    expect(staleDisabled).toMatchObject({
      executionTarget: { kind: "flow", flowId },
      qualification: {
        routingStatus: "stale",
        proposedRouting: {
          targetKind: "agent",
          attachmentId: devLink.linkId,
          staleReason: "target_ineligible",
        },
      },
    });
    expect(JSON.stringify(staleDisabled)).not.toContain("Secret Hidden");
    expect(JSON.stringify(staleDisabled)).not.toContain("secret-hidden");

    const staleWarn = capturedQueryLogs.find(
      (entry) =>
        entry.level === 40 &&
        entry.msg === "qualification-proposed-routing-stale",
    );
    expect(staleWarn).toMatchObject({
      projectId,
      taskId: protectedTaskId,
      targetKind: "agent",
      staleReason: "target_ineligible",
    });
    expect(JSON.stringify(staleWarn)).not.toContain("Secret Hidden");
    expect(JSON.stringify(staleWarn)).not.toContain("count");

    // 4. Re-enable devLink (bumping linkRevision from 1 -> 2) -> staleReason: "link_revision_changed".
    await updateAgentLink(
      { projectId, agentId: "project-team:developer", patch: { enabled: true } },
      db,
    );
    const staleRev = await fetchExtTask(protectedTaskId);
    expect(staleRev?.qualification).toMatchObject({
      routingStatus: "stale",
      proposedRouting: {
        targetKind: "agent",
        attachmentId: devLink.linkId,
        expectedLinkRevision: 1,
        staleReason: "link_revision_changed",
      },
    });
  });
});
