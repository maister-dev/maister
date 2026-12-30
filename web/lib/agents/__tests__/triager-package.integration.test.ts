// Phase 5 / T5.2 (ADR-112): the core package register -> attach -> launch path
// for the Triager, end-to-end against a real Postgres. Proves:
//   - a FLOW-LESS package (no flows[] in the manifest) registers its
//     maister-agents/*.md through the real registerPackageAgents/resyncAgents,
//     projecting agents.config_schema from the shipped triager.md;
//   - attaching + linking it (the event binding seeded from recommended) and
//     launching it snapshots runs.agent_config and injects the effective config
//     into the prompt;
//   - the trust/enable contour refuses a launch while the package is untrusted
//     or the agent is disabled (PRECONDITION).
//
// The shipped definition is read from the maister-repo fixture (byte-identical
// to the maister-plugins core package), so the test needs no sibling repo.
// Allocated starts are deferred so the test can inspect the persisted run
// and built prompt before supervisor dispatch.

import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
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

import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { registerPackageAgents, resyncAgents } from "@/lib/agents/registry";
import { attachAgent } from "@/lib/agents/project-links";
import { finalizeAgentRun } from "@/lib/agents/finalization";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import { operationalWorkspace } from "@/lib/agents/operational-context";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { listProjectTaskTargets } from "@/lib/queries/project-catalog";
import { createTask } from "@/lib/services/tasks";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { generateToken } from "@/lib/tokens/secret";
import { addDetachedWorktree } from "@/lib/worktree";
import { initRepo } from "@/test-support/git-fixture";
import { operationalSuccessFixture } from "@/test-support/operational-agent";
import { qualificationFixture } from "@/test-support/task-qualification";
import { validatePackageCompatibility } from "@/scripts/validate-package-compatibility";
import { execFileSync } from "node:child_process";
import { cp } from "node:fs/promises";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

vi.mock("@/lib/scheduler/start-allocated-run", () => ({
  startAllocatedRun: vi.fn(async () => ({ started: false, queuePosition: 1 })),
}));

let testDatabase: StartedPostgresTestDb;
let pool: Pool;
let db: NodePgDatabase;
let cacheRoot: string;
let worktreesTmp: string;
let originalWorktreesRoot: string | undefined;

let launchAgentRun: typeof import("@/lib/agents/launch").launchAgentRun;
let buildAgentPrompt: typeof import("@/lib/agents/launch").buildAgentPrompt;
let resolveEffectiveAgentDefinition: typeof import("@/lib/agents/effective").resolveEffectiveAgentDefinition;

// Frozen pre-qualification operational triager preserves the existing routing wire contract.
const TRIAGER_MD_PATH = path.join(
  __dirname,
  "fixtures",
  "core-package",
  "legacy-triager.md",
);

const AGENT_ID = "core:triager";

beforeAll(async () => {
  cacheRoot = await mkdtemp(path.join(os.tmpdir(), "maister-core-pkg-"));

  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_test",
  });

  pool = testDatabase.pool;
  db = testDatabase.db;
  // ADR-166: every launch places the run on the local execution host.
  await fakeExecutionHosts(db);

  ({ launchAgentRun, buildAgentPrompt } = await import("@/lib/agents/launch"));
  ({ resolveEffectiveAgentDefinition } =
    await import("@/lib/agents/effective"));
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  await rm(cacheRoot, { recursive: true, force: true });
});

let projectId: string;
let projectSlug: string;
let executorId: string;

beforeEach(async () => {
  worktreesTmp = await mkdtemp(path.join(os.homedir(), ".maister-core-wt-"));
  originalWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  process.env.MAISTER_WORKTREES_ROOT = worktreesTmp;

  await pool.query(`DELETE FROM "runs"`);
  await pool.query(`DELETE FROM "agent_schedules"`);
  await pool.query(`DELETE FROM "agent_project_links"`);
  await pool.query(`DELETE FROM "agents"`);
  await pool.query(`DELETE FROM "project_package_attachments"`);
  await pool.query(`DELETE FROM "package_installs"`);
  await pool.query(`DELETE FROM "projects"`);

  projectId = randomUUID();
  projectSlug = `p-${projectId.slice(0, 8)}`;
  executorId = randomUUID();

  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', '/tmp/core-repo', 'main', 'maister/', '/tmp/maister.yaml', $3, 1)`,
    [
      projectId,
      projectSlug,
      `K${projectId
        .replace(/[^0-9A-Za-z]/g, "")
        .slice(0, 7)
        .toUpperCase()}`,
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
});

afterEach(async () => {
  if (originalWorktreesRoot === undefined) {
    delete process.env.MAISTER_WORKTREES_ROOT;
  } else {
    process.env.MAISTER_WORKTREES_ROOT = originalWorktreesRoot;
  }
  await rm(worktreesTmp, { recursive: true, force: true });
});

// A real installed-dir fixture for the flow-less core package: copies the
// shipped triager.md into a fresh package root and records the package_installs
// row (manifest has NO flows[] — the flow-less registration case). Returns the
// install id + installed path.
async function installCorePackage(opts?: {
  trustStatus?: string;
  packageStatus?: string;
}): Promise<{ installId: string; installedPath: string }> {
  const installId = randomUUID();
  const installedPath = path.join(cacheRoot, `core-${installId.slice(0, 8)}`);

  await mkdir(path.join(installedPath, "maister-agents"), { recursive: true });
  const triagerMd = await readFile(TRIAGER_MD_PATH, "utf8");

  await writeFile(
    path.join(installedPath, "maister-agents", "triager.md"),
    triagerMd,
    "utf8",
  );

  // A flow-less manifest: spec.flows is empty. registerPackageAgents skips the
  // same-package flow-membership check because the definition declares no flow.
  const manifest = {
    spec: { name: "core", compat: { engine_min: "3.9.0" }, flows: [] },
    inventory: { skills: [], agents: [], platformAgents: ["triager"] },
  };

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status",
        "trust_status")
     VALUES ($1, 'github.com/maisterhq/maister-plugins', 'core', 'v1.0.1',
             'rev-core-1', $2::jsonb, 'digest', $3, $4, $5)`,
    [
      installId,
      JSON.stringify(manifest),
      installedPath,
      opts?.packageStatus ?? "Installed",
      opts?.trustStatus ?? "trusted",
    ],
  );

  return { installId, installedPath };
}

async function attachCorePackage(packageInstallId: string): Promise<void> {
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'core')`,
    [randomUUID(), projectId, packageInstallId],
  );
}

// The per-project link + the recommended event binding (recommended.events ->
// an agent_schedules event row, as the attach panel seeds). instanceConfig is
// the per-instance agent_project_links.config override (null => all defaults).
async function linkAndBindFromRecommended(
  instanceConfig: Record<string, unknown> | null,
): Promise<void> {
  await pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id", "enabled", "config")
     VALUES ($1, $2, $3, true, $4::jsonb)`,
    [
      randomUUID(),
      AGENT_ID,
      projectId,
      instanceConfig === null ? null : JSON.stringify(instanceConfig),
    ],
  );

  // Seed the trigger binding from the definition's recommended.events.
  const recommendedEvents = ["task.created", "task.triage_requeued"];

  await pool.query(
    `INSERT INTO "agent_schedules" ("id", "agent_id", "project_id", "trigger_type", "event_match", "enabled")
     VALUES ($1, $2, $3, 'event', $4::jsonb, true)`,
    [
      randomUUID(),
      AGENT_ID,
      projectId,
      JSON.stringify({ kinds: recommendedEvents }),
    ],
  );
}

async function agentRow(): Promise<Record<string, unknown> | undefined> {
  const rows = await db
    .select()
    .from(schema.agents)
    .where(eq(schema.agents.id, AGENT_ID));

  return rows[0] as Record<string, unknown> | undefined;
}

const DECLARED_CONFIG = [
  {
    key: "auto_enqueue",
    type: "enum",
    values: ["off", "when_confident", "always"],
    default: "off",
    label: "Auto-enqueue after triage",
    description: expect.any(String),
  },
  {
    key: "detect_duplicates",
    type: "boolean",
    default: true,
    label: "Detect duplicates",
    description: expect.any(String),
  },
  {
    key: "intake_mode",
    type: "enum",
    values: ["triage_only", "clarify"],
    default: "clarify",
    label: "Intake mode",
    description: expect.any(String),
  },
  {
    key: "max_clarification_rounds",
    type: "number",
    default: 3,
    label: "Maximum clarification rounds",
    description: expect.any(String),
  },
  {
    key: "auto_enqueue_confidence",
    type: "number",
    default: 0.8,
    label: "Auto-enqueue confidence",
    description: expect.any(String),
  },
];

describe("core package register -> attach -> launch (T5.2)", () => {
  it("registers the flow-less core package and projects config_schema from triager.md", async () => {
    const { installId } = await installCorePackage();

    const summary = await registerPackageAgents(installId, db);

    expect(summary.registered).toEqual([AGENT_ID]);
    expect(summary.invalid).toEqual([]);

    const row = await agentRow();

    expect(row).toMatchObject({
      id: AGENT_ID,
      packageName: "core",
      name: "Triager",
      workspace: "none",
      mode: "session",
      riskTier: "read_only",
      enabled: true,
      // Flow-less: no same-package flow membership, so flowRef stays null.
      flowRef: null,
    });
    // The declared config block is projected verbatim into config_schema.
    expect(row?.configSchema).toEqual(DECLARED_CONFIG);
  });

  it("resyncAgents projects the same flow-less package idempotently", async () => {
    const { installId } = await installCorePackage();

    const summary = await resyncAgents(db);

    expect(summary.invalid).toEqual([]);
    expect(summary.missing).toEqual([]);
    expect(summary.synced).toBeGreaterThanOrEqual(1);
    expect((await agentRow())?.configSchema).toEqual(DECLARED_CONFIG);

    // The packageInstallId is the registration anchor for the launch tests.
    expect(installId).toBeTruthy();
  });

  it("launches the attached triager, snapshotting agent_config and injecting it into the prompt", async () => {
    const { installId } = await installCorePackage();

    await registerPackageAgents(installId, db);
    await attachCorePackage(installId);
    // The instance overrides intake_mode; the other four keep their defaults.
    await linkAndBindFromRecommended({ intake_mode: "triage_only" });

    const result = await launchAgentRun({
      agentId: AGENT_ID,
      projectId,
      trigger: { source: "manual" },
      db,
    });

    if ("deduped" in result) throw new Error("unexpected dedup");
    expect(result.status).toBe("Pending");

    // The snapshot is the resolved effective config (instance over default).
    const runConfig = (
      await pool.query(`SELECT "agent_config" FROM "runs" WHERE "id" = $1`, [
        result.runId,
      ])
    ).rows[0].agent_config as Record<string, unknown> | null;

    expect(runConfig).toEqual({
      auto_enqueue: "off",
      auto_enqueue_confidence: 0.8,
      detect_duplicates: true,
      intake_mode: "triage_only",
      max_clarification_rounds: 3,
    });

    // The prompt injects the "Effective configuration" block from the snapshot.
    const runRows = await (db as any)
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, result.runId));
    const effective = await resolveEffectiveAgentDefinition(
      { agentId: AGENT_ID, projectId },
      db,
    );
    const prompt = await buildAgentPrompt(db, effective.parsed, runRows[0]);

    expect(prompt).toContain("Effective configuration");
    expect(prompt).toContain("triage_only");
    // The persona body is present too.
    expect(prompt).toContain("Triager");
  });

  it("refuses to launch while the core package is untrusted (PRECONDITION)", async () => {
    const { installId } = await installCorePackage({
      trustStatus: "untrusted",
    });

    await registerPackageAgents(installId, db);
    await attachCorePackage(installId);
    await linkAndBindFromRecommended(null);

    await expect(
      launchAgentRun({
        agentId: AGENT_ID,
        projectId,
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => isMaisterError(err) && err.code === "PRECONDITION",
    );

    expect(
      (await pool.query(`SELECT count(*)::int AS n FROM "runs"`)).rows[0].n,
    ).toBe(0);
  });

  it("refuses to launch while the agent is disabled (PRECONDITION)", async () => {
    const { installId } = await installCorePackage();

    await registerPackageAgents(installId, db);
    await attachCorePackage(installId);
    await linkAndBindFromRecommended(null);

    // Disable the catalog row (e.g. a vanished providing package via resync).
    await pool.query(`UPDATE "agents" SET "enabled" = false WHERE "id" = $1`, [
      AGENT_ID,
    ]);

    await expect(
      launchAgentRun({
        agentId: AGENT_ID,
        projectId,
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => isMaisterError(err) && err.code === "PRECONDITION",
    );

    expect(
      (await pool.query(`SELECT count(*)::int AS n FROM "runs"`)).rows[0].n,
    ).toBe(0);
  });

  it("IT-DAR-10 documents and routes dual-stem project-team (developer vs developer-complex) without runner/model injection and enforces the package compatibility gate", async () => {
    const teamFixture = path.resolve("test-support/fixtures/project-team");
    const coreFixture = path.resolve("test-support/fixtures/operational-core");

    // 1. Package gate INFO counts on valid package & actionable CONFIG error on low engine floor.
    const validStageRoot = await mkdtemp(path.join(cacheRoot, "gate-valid-"));

    await cp(teamFixture, path.join(validStageRoot, "packages", "project-team"), {
      recursive: true,
    });
    const gateCounts = await validatePackageCompatibility({
      mode: "ci",
      source: validStageRoot,
      tag: "project-team/v1.0.0",
    });

    expect(gateCounts).toEqual({
      packageName: "project-team",
      version: "v1.0.0",
      flowCount: 0,
      evaluationMethodCount: 0,
      agentCount: 5,
    });

    const invalidStageRoot = await mkdtemp(
      path.join(cacheRoot, "gate-invalid-"),
    );
    const invalidPkgDir = path.join(
      invalidStageRoot,
      "packages",
      "project-team",
    );

    await cp(teamFixture, invalidPkgDir, { recursive: true });
    const loweredManifest = (
      await readFile(path.join(invalidPkgDir, "maister-package.yaml"), "utf8")
    ).replace('engine_min: "3.19.0"', 'engine_min: "3.18.0"');

    await writeFile(
      path.join(invalidPkgDir, "maister-package.yaml"),
      loweredManifest,
      "utf8",
    );
    await expect(
      validatePackageCompatibility({
        mode: "ci",
        source: invalidStageRoot,
        tag: "project-team/v1.0.0",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isMaisterError(err) &&
        err.code === "CONFIG" &&
        err.message.includes("route_when"),
    );

    // 2. README documents manual & assigned usage, dual-stem routing, memory, approval,
    // conflict recovery, existing-PR continuation, and zero mandatory automation.
    const teamReadme = await readFile(
      path.join(teamFixture, "README.md"),
      "utf8",
    );

    for (const topic of [
      "3.19.0",
      "developer-complex",
      "task_target_list",
      "memory_search",
      "ADR-257",
      "flows: []",
    ]) {
      expect(teamReadme).toContain(topic);
    }

    // 3. Install core + project-team into a real git-backed project with two distinct runners:
    // runnerSimple on `developer`, runnerComplex on `developer-complex`.
    const routeRepo = await initRepo(path.join(cacheRoot, `repo-${randomUUID()}`));
    const repoSha = execFileSync("git", ["-C", routeRepo, "rev-parse", "HEAD"], {
      encoding: "utf8",
    }).trim();
    const routeProjectId = randomUUID();
    const routeSlug = `dar10-${routeProjectId.slice(0, 8)}`;

    await pool.query(
      `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number", "task_qualification_baseline")
       VALUES ($1, $2, 'DAR10 Dual Stem', $3, 'main', 'maister/', '/tmp/maister.yaml', 'DARX', 1, 'required')`,
      [routeProjectId, routeSlug, routeRepo],
    );

    const runnerSimple = randomUUID();
    const runnerComplex = randomUUID();

    await (db as any)
      .insert(schema.platformAcpRunners)
      .values([
        {
          ...testPlatformRunnerRow(runnerSimple, "claude"),
          model: "claude-haiku-4-5",
        },
        {
          ...testPlatformRunnerRow(runnerComplex, "claude"),
          model: "claude-opus-4-6",
        },
      ]);

    const coreInstall = await installPackageRevision({
      source: coreFixture,
      version: "core/v1.7.0",
      trustStatus: "trusted",
      db,
    });
    const teamInstall = await installPackageRevision({
      source: teamFixture,
      version: "project-team/v1.0.0",
      trustStatus: "trusted",
      db,
    });

    await registerPackageAgents(coreInstall.id, db);
    await registerPackageAgents(teamInstall.id, db);
    await attachPackage({
      db,
      projectId: routeProjectId,
      projectSlug: routeSlug,
      packageInstallId: coreInstall.id,
      workspaceRoot: cacheRoot,
    });
    await attachPackage({
      db,
      projectId: routeProjectId,
      projectSlug: routeSlug,
      packageInstallId: teamInstall.id,
      workspaceRoot: cacheRoot,
    });

    await attachAgent({ projectId: routeProjectId, agentId: "core:triager" }, db);
    const simpleLink = await attachAgent(
      {
        projectId: routeProjectId,
        agentId: "project-team:developer",
        runnerOverrideId: runnerSimple,
        taskParticipation: "manual",
      },
      db,
    );
    const complexLink = await attachAgent(
      {
        projectId: routeProjectId,
        agentId: "project-team:developer-complex",
        runnerOverrideId: runnerComplex,
        taskParticipation: "manual",
      },
      db,
    );

    // 4. Target catalog exposes BOTH developer stems with distinct route_when guidance
    // and ZERO runner/model fields.
    const catalog = await listProjectTaskTargets(
      routeProjectId,
      db as unknown as Parameters<typeof listProjectTaskTargets>[1],
    );
    const agentTargets = catalog.agents.filter((a) =>
      ["project-team:developer", "project-team:developer-complex"].includes(
        a.agentId,
      ),
    );

    expect(agentTargets).toHaveLength(2);
    for (const target of agentTargets) {
      expect(target.routeWhen).toBeTruthy();
      expect("runnerId" in target).toBe(false);
      expect("model" in target).toBe(false);
    }

    // 5. Real qualification publication routes a small fix to `developer` and an
    // architectural refactor to `developer-complex`, rejecting any runnerId injection.
    const triagerEffective = await resolveEffectiveAgentDefinition(
      { projectId: routeProjectId, agentId: "core:triager" },
      db,
    );
    const triagerContract = buildOperationalContract(triagerEffective);

    const routeTaskWithQualifier = async (args: {
      title: string;
      prompt: string;
      attachmentId: string;
    }) => {
      const created = await createTask(
        { title: args.title, prompt: args.prompt },
        { projectId: routeProjectId },
        db,
      );
      const qRunId = randomUUID();
      const ctx = await operationalWorkspace(db as any, {
        id: qRunId,
        projectId: routeProjectId,
        agentWorkspace: "repo_read",
        resultContract: triagerContract,
      });

      if (ctx.ownerKind !== "project") {
        throw new Error("Expected project workspace");
      }
      await addDetachedWorktree({
        projectRepoPath: ctx.repoPath,
        worktreePath: ctx.cwd,
        committish: "main",
      });
      const baseline = await captureOperationalGeneration(
        db as any,
        ctx.cwd,
        await captureOperationalBaseline(db as any, ctx.cwd, "ephemeral_checkout"),
        [],
      );

      await (db as any).insert(schema.runs).values({
        id: qRunId,
        projectId: routeProjectId,
        taskId: created.taskId,
        runKind: "agent",
        status: "Running",
        flowVersion: "agent",
        agentId: "core:triager",
        sourceAgentId: "core:triager",
        agentKind: "operational",
        agentWorkspace: "repo_read",
        launchedAt: new Date(),
        activitySortAt: new Date(),
        activityTimestampProvenance: "launch",
        agentActivitySnapshot: buildAgentActivitySnapshot(
          "core:triager",
          triagerEffective,
        ),
        resultContract: triagerContract,
        taskQualificationSnapshot: {
          version: 1,
          role: "qualifier",
          taskId: created.taskId,
          target: "main",
          sha: repoSha,
        },
        operationalIntegrityBaseline: baseline,
      });

      const tokId = randomUUID();
      const tok = generateToken();

      await (db as any).insert(schema.projectTokens).values({
        id: tokId,
        project_id: routeProjectId,
        name: `agent-run:${qRunId}`,
        prefix: tok.prefix,
        token_hash: tok.hash,
        token_kind: "agent",
        agent_id: "core:triager",
        bound_run_id: qRunId,
        origin_kind: "agent_run",
        scopes: ["tasks:triage", "tasks:read"],
      });

      // Injecting runnerId into agent routing MUST be rejected at validation!
      await expect(
        prepareTaskQualification(db as any, {
          projectId: routeProjectId,
          taskId: created.taskId,
          author: { kind: "agent_run", runId: qRunId, tokenId: tokId },
          request: {
            requestKey: randomUUID(),
            expectedInputRevision: 1,
            expectedQualificationRevision: null,
            expectedTargetRevision: 0,
            qualification: qualificationFixture(),
            routing: {
              targetKind: "agent",
              attachmentId: args.attachmentId,
              expectedLinkRevision: 1,
              runnerId: runnerComplex,
              enqueue: false,
            } as any,
          },
        }),
      ).rejects.toSatisfy(
        (err: unknown) => isMaisterError(err) && err.code === "CONFIG",
      );

      const prep = await prepareTaskQualification(db as any, {
        projectId: routeProjectId,
        taskId: created.taskId,
        author: { kind: "agent_run", runId: qRunId, tokenId: tokId },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: 1,
          expectedQualificationRevision: null,
          expectedTargetRevision: 0,
          qualification: qualificationFixture(),
          routing: {
            targetKind: "agent",
            attachmentId: args.attachmentId,
            expectedLinkRevision: 1,
            enqueue: false,
          },
        },
      });
      const receipt = await (db as any).transaction(prep.apply);
      const finalized = await finalizeAgentRun(qRunId, "Done", {
        db: db as any,
        finalText: `\`\`\`json maister:output\n${JSON.stringify({
          ...operationalSuccessFixture(),
          references: [
            { kind: "other", id: receipt.qualificationId, state: "confirmed" },
          ],
        })}\n\`\`\``,
      });

      expect(finalized.status).toBe("Done");

      return created.taskId;
    };

    const smallTaskId = await routeTaskWithQualifier({
      title: "Fix off-by-one pagination label",
      prompt: "Localized single-file bug fix with unit test.",
      attachmentId: simpleLink.linkId,
    });
    const complexTaskId = await routeTaskWithQualifier({
      title: "Redesign distributed lock order and schema migration",
      prompt:
        "Cross-cutting concurrency invariant and multi-table database migration.",
      attachmentId: complexLink.linkId,
    });

    const routedRows = (
      await pool.query(
        `SELECT t.id, t.assigned_agent_link_id, l.agent_id, l.runner_override_id, r.model
         FROM tasks t
         JOIN agent_project_links l ON l.id = t.assigned_agent_link_id
         JOIN platform_acp_runners r ON r.id = l.runner_override_id
         WHERE t.id IN ($1, $2)`,
        [smallTaskId, complexTaskId],
      )
    ).rows as Array<{
      id: string;
      assigned_agent_link_id: string;
      agent_id: string;
      runner_override_id: string;
      model: string;
    }>;

    const byTask = new Map(routedRows.map((row) => [row.id, row]));

    expect(byTask.get(smallTaskId)).toMatchObject({
      assigned_agent_link_id: simpleLink.linkId,
      agent_id: "project-team:developer",
      runner_override_id: runnerSimple,
      model: "claude-haiku-4-5",
    });
    expect(byTask.get(complexTaskId)).toMatchObject({
      assigned_agent_link_id: complexLink.linkId,
      agent_id: "project-team:developer-complex",
      runner_override_id: runnerComplex,
      model: "claude-opus-4-6",
    });
  });
});
