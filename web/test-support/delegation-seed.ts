import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Pool } from "pg";
import type { PostgresTestDbTemplate } from "./pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, writeFile, rm } from "node:fs/promises";
import path from "node:path";

import { NextRequest } from "next/server";
import { vi, onTestFinished } from "vitest";

// Direct route tests own request completion; actual intent binding remains explicit in acceptance cases.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));

import { git } from "./git-fixture";
import {
  cleanupTestWorktrees,
  createTestWorktreesRoot,
  mkdtempReal,
} from "./worktree-test-root";
import { invocationFromEnvironment, registerRoot } from "./process-invocation";

import { awaitTokenAuditWrites } from "@/test-support/token-audit-quiescence";
import { historicalChildFixtureAdmission } from "@/test-support/queued-delegation";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import * as schema from "@/lib/db/schema";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";

export type DelegationSeedCtx = {
  pool: Pool;
  db: NodePgDatabase;
  /** A per-case tmpdir standing in for the package install root. */
  agentsRoot: string;
  projectId: string;
  executorId: string;
  /** `projects.repo_path` — a real Git repository for launch scenarios. */
  repoPath: string;
};

/** Enroll a newly seeded live parent using its actual current professional definition. */
export async function enrollNativeDelegationParent(
  ctx: DelegationSeedCtx,
  runId: string,
  agentId: string,
): Promise<void> {
  const effective = await resolveEffectiveAgentDefinition(
    { agentId: agentId, projectId: ctx.projectId },
    ctx.db,
  );

  await ctx.pool.query(
    "UPDATE runs SET source_agent_id=$2,agent_activity_snapshot=$3::jsonb,knowledge_access=$4::jsonb,launched_at=now(),activity_sort_at=now(),activity_timestamp_provenance='launch' WHERE id=$1",
    [
      runId,
      agentId,
      JSON.stringify(buildAgentActivitySnapshot(agentId, effective)),
      JSON.stringify({
        schemaVersion: 1,
        state: "complete",
        generation: 1,
        restrictions: [{ kind: "project_context", projectId: ctx.projectId }],
      }),
    ],
  );
}

/**
 * A real git repo with a `main` branch and one commit.
 *
 * Only the FLOW arm needs it: `launchRunStaged` validates both resolved branch
 * refs against the project's actual branch set before any git side-effect, so a
 * flow launch against a bare path is refused long before the run insert. The
 * refusal suites deliberately skip it — they never reach git, and a repo per
 * `beforeEach` is pure cost there.
 */
async function initGitRepo(): Promise<string> {
  const dir = await mkdtempReal("maister-deleg-repo-");

  onTestFinished(() => rm(dir, { recursive: true, force: true }));
  await git(dir, "init", "-q", "-b", "main");
  await git(dir, "config", "user.email", "t@t");
  await git(dir, "config", "user.name", "t");
  await writeFile(path.join(dir, "README.md"), "seed\n", "utf8");
  await git(dir, "add", "--", "README.md");
  await git(dir, "commit", "-q", "-m", "seed");

  return dir;
}

type DelegationResources = Pick<
  DelegationSeedCtx,
  "pool" | "db" | "agentsRoot"
>;

// Truncating the Run tables left earlier platform runners and installed files
// visible to later cases. Only the migrated, immutable template is shared.
async function openDelegationResources(
  template: PostgresTestDbTemplate,
): Promise<DelegationResources> {
  const database = await template.createDatabase();

  onTestFinished(() => database.stop());
  const agentsRoot = await mkdtempReal("maister-deleg-case-");

  onTestFinished(() => rm(agentsRoot, { recursive: true, force: true }));
  onTestFinished(awaitTokenAuditWrites);

  return { pool: database.pool, db: database.db, agentsRoot };
}

/** Admission and read scenarios never need a checkout. */
export async function startDelegationCase(
  template: PostgresTestDbTemplate,
): Promise<DelegationSeedCtx> {
  return insertDelegationProject(await openDelegationResources(template));
}

/** Launch scenarios own their repository as well as the package installation. */
export async function startGitDelegationCase(
  template: PostgresTestDbTemplate,
): Promise<DelegationSeedCtx> {
  const resources = await openDelegationResources(template);

  const repository = await initGitRepo();
  const worktrees = createTestWorktreesRoot(
    "vitest",
    `delegation-${randomUUID()}`,
  );

  // Git needs the parent registry while verifying and retiring its linked trees.
  // Register last so the worktrees retire before their repository.
  await mkdir(worktrees, { recursive: true, mode: 0o700 });
  onTestFinished(() => cleanupTestWorktrees(worktrees));
  const invocation = invocationFromEnvironment();

  if (invocation) await registerRoot(invocation, worktrees, "worktrees");
  vi.stubEnv("MAISTER_WORKTREES_ROOT", worktrees);
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });

  return insertDelegationProject(resources, repository);
}

async function insertDelegationProject(
  { pool, db, agentsRoot }: DelegationResources,
  repository?: string,
): Promise<DelegationSeedCtx> {
  const projectId = randomUUID();
  const executorId = randomUUID();
  const repoPath = repository ?? `/repos/${projectId}`;

  await pool.query(
    `INSERT INTO "projects" ("id", "slug", "name", "repo_path", "main_branch", "branch_prefix", "maister_yaml_path", "task_key", "next_task_number")
     VALUES ($1, $2, 'P', $3, 'main', 'maister/', '/tmp/maister.yaml', $4, 1)`,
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

  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude"));
  await pool.query(
    `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
     VALUES ('singleton', $1)
     ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
    [executorId],
  );

  const ctx: DelegationSeedCtx = {
    pool,
    db,
    agentsRoot,
    projectId,
    executorId,
    repoPath,
  };

  // The pinned-package chain the agent effective-definition resolver walks.
  await seedFlow(ctx, { flowRefId: "test-pkg", installedPath: agentsRoot });

  const packageInstallId = randomUUID();

  await pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, 'github.com/acme/test-pkg', 'test-pkg', 'v1.0.0', 'rev-pkg-1',
             '{}'::jsonb, 'digest', $2, 'Installed', 'trusted')`,
    [packageInstallId, agentsRoot],
  );
  await pool.query(
    `INSERT INTO "project_package_attachments"
       ("id", "project_id", "package_install_id", "package_name")
     VALUES ($1, $2, $3, 'test-pkg')`,
    [randomUUID(), projectId, packageInstallId],
  );

  return ctx;
}

export type SeedFlowOptions = {
  flowRefId: string;
  resolvedRevision?: string;
  installedPath?: string;
  enablementState?: string;
  trustStatus?: "trusted" | "untrusted";
  packageStatus?:
    "Discovered" | "Installing" | "Installed" | "Failed" | "Removed";
  setupStatus?: "not_required" | "pending" | "done" | "failed";
  schemaVersion?: number;
  engineMin?: string | null;
  engineMax?: string | null;
  manifest?: Record<string, unknown>;
};

/**
 * A minimal executable graph manifest: one `cli` node that succeeds. Small
 * enough to keep the fixture readable, real enough that `compileManifest` and
 * the graph runner accept it.
 */
export function minimalGraphManifest(
  name = "Delegated",
): Record<string, unknown> {
  return {
    schemaVersion: 1,
    name,
    compat: { engine_min: "3.0.0" },
    nodes: [
      {
        id: "work",
        type: "cli",
        action: { command: "true" },
        transitions: { success: "done" },
      },
    ],
  };
}

/** Seed a project flow + its pinned revision. Returns both ids. */
export async function seedFlow(
  ctx: DelegationSeedCtx,
  opts: SeedFlowOptions,
): Promise<{ flowId: string; revisionId: string }> {
  const installedPath =
    opts.installedPath ?? path.join(ctx.agentsRoot, opts.flowRefId);
  const revisionId = randomUUID();
  const flowId = randomUUID();
  const manifest = opts.manifest ?? minimalGraphManifest(opts.flowRefId);

  await mkdir(installedPath, { recursive: true });
  await writeFile(
    path.join(installedPath, "flow.yaml"),
    JSON.stringify(manifest),
    "utf8",
  );

  await ctx.pool.query(
    `INSERT INTO "flow_revisions"
         ("id", "flow_ref_id", "source", "version_label", "resolved_revision",
          "manifest_digest", "manifest", "schema_version", "engine_min", "engine_max",
          "installed_path", "package_status", "setup_status")
       VALUES ($1, $2, $3, 'v1.0.0', $4, 'digest', $5::jsonb, $6, $7, $8, $9, $10, $11)`,
    [
      revisionId,
      opts.flowRefId,
      `github.com/acme/${opts.flowRefId}`,
      opts.resolvedRevision ?? `rev-${opts.flowRefId}`,
      JSON.stringify(manifest),
      opts.schemaVersion ?? 1,
      opts.engineMin ?? null,
      opts.engineMax ?? null,
      installedPath,
      opts.packageStatus ?? "Installed",
      opts.setupStatus ?? "done",
    ],
  );

  await ctx.pool.query(
    `INSERT INTO "flows"
       ("id", "project_id", "flow_ref_id", "source", "version", "installed_path",
        "manifest", "schema_version", "enabled_revision_id", "enablement_state",
        "trust_status", "version_binding")
     VALUES ($1, $2, $3, $4, 'v1.0.0', $5, $6::jsonb, $7, $8, $9, $10, 'pinned')`,
    [
      flowId,
      ctx.projectId,
      opts.flowRefId,
      `github.com/acme/${opts.flowRefId}`,
      installedPath,
      JSON.stringify(manifest),
      opts.schemaVersion ?? 1,
      revisionId,
      opts.enablementState ?? "Enabled",
      opts.trustStatus ?? "trusted",
    ],
  );

  return { flowId, revisionId };
}

/** Keep the revision installed but remove the project's enabled pointer. */
export async function seedFlowWithoutEnabledRevision(
  ctx: DelegationSeedCtx,
  flowRefId: string,
): Promise<void> {
  const { flowId, revisionId } = await seedFlow(ctx, { flowRefId });
  const updated = await ctx.pool.query(
    "UPDATE flows SET enabled_revision_id = NULL WHERE id = $1 AND project_id = $2 AND enabled_revision_id = $3",
    [flowId, ctx.projectId, revisionId],
  );

  if (updated.rowCount !== 1)
    throw new Error(
      `Expected the installed revision on delegation fixture Flow ${flowId}`,
    );
}

/**
 * Seed an agent definition file + catalog row + project link inside `test-pkg`.
 * Returns the package-qualified id.
 */
export async function seedAgent(
  ctx: DelegationSeedCtx,
  args: {
    id: string;
    enabled?: boolean;
    /**
     * Declared triggers. The launcher refuses a trigger the definition does not
     * declare, so a suite that drives the agent through the as-plan
     * auto-launcher (trigger `domain_event`) must widen this — the default
     * `["manual"]` covers the delegation routes only.
     */
    triggers?: string[];
  },
): Promise<string> {
  const qualifiedId = `test-pkg:${args.id}`;
  const triggers = args.triggers ?? ["manual"];

  await mkdir(path.join(ctx.agentsRoot, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(ctx.agentsRoot, "maister-agents", `${args.id}.md`),
    `---
name: ${args.id}
description: d
workspace: none
mode: session
triggers:
${triggers.map((t) => `  - ${t}`).join("\n")}
risk_tier: read_only
---
Do the thing.
`,
    "utf8",
  );

  await ctx.pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "source_path", "enabled")
     VALUES ($1, 'test-pkg', 'v1.0.0', 'git', $2, 'd', 'none', 'session', $5::jsonb, 'read_only', $3, $4)`,
    [
      qualifiedId,
      args.id,
      path.join(ctx.agentsRoot, "maister-agents", `${args.id}.md`),
      args.enabled ?? true,
      JSON.stringify(triggers),
    ],
  );
  await ctx.pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id") VALUES ($1, $2, $3)`,
    [randomUUID(), qualifiedId, ctx.projectId],
  );

  return qualifiedId;
}

/**
 * Seed an agent shipped by a SEPARATE package whose project flow row and
 * package install carry the given trust / attachment state, with the agents-row
 * kill switch left ON. This is the trust contour
 * `resolveEffectiveAgentDefinition` enforces SEPARATELY from that kill switch:
 * a catalog-enabled agent whose PACKAGE is untrusted or unattached must still
 * refuse to launch. Returns the package-qualified id.
 */
export async function seedUntrustedPackageAgent(
  ctx: DelegationSeedCtx,
  args: {
    id: string;
    flowRefId?: string;
    trustStatus?: "trusted" | "untrusted";
    enablementState?: "Enabled" | "Disabled";
  },
): Promise<string> {
  const flowRefId = args.flowRefId ?? "untrusted-pkg";
  const qualifiedId = `${flowRefId}:${args.id}`;
  const installedPath = path.join(ctx.agentsRoot, flowRefId);

  await mkdir(path.join(installedPath, "maister-agents"), { recursive: true });
  await writeFile(
    path.join(installedPath, "maister-agents", `${args.id}.md`),
    `---
name: ${args.id}
description: d
workspace: none
mode: session
triggers:
  - manual
risk_tier: read_only
---
Do the thing.
`,
    "utf8",
  );

  await seedFlow(ctx, {
    flowRefId,
    installedPath,
    enablementState: args.enablementState ?? "Enabled",
    trustStatus: args.trustStatus ?? "untrusted",
  });

  // The package-anchored chain. A "Disabled" package means NOT attached —
  // attachment IS the enable in the package model.
  const installId = randomUUID();

  await ctx.pool.query(
    `INSERT INTO "package_installs"
       ("id", "source_url", "name", "version_label", "resolved_revision",
        "manifest", "manifest_digest", "installed_path", "package_status", "trust_status")
     VALUES ($1, $2, $3, 'v1.0.0', $4, '{}'::jsonb, 'digest', $5, 'Installed', $6)`,
    [
      installId,
      `github.com/acme/${flowRefId}`,
      flowRefId,
      `rev-${flowRefId}-pkg`,
      installedPath,
      args.trustStatus ?? "untrusted",
    ],
  );

  if ((args.enablementState ?? "Enabled") !== "Disabled") {
    await ctx.pool.query(
      `INSERT INTO "project_package_attachments"
         ("id", "project_id", "package_install_id", "package_name")
       VALUES ($1, $2, $3, $4)`,
      [randomUUID(), ctx.projectId, installId, flowRefId],
    );
  }

  await ctx.pool.query(
    `INSERT INTO "agents" ("id", "package_name", "version_label", "origin", "name", "description", "workspace", "mode", "triggers", "risk_tier", "source_path", "enabled")
     VALUES ($1, $2, 'v1.0.0', 'git', $3, 'd', 'none', 'session', '["manual"]'::jsonb, 'read_only', $4, true)`,
    [
      qualifiedId,
      flowRefId,
      args.id,
      path.join(installedPath, "maister-agents", `${args.id}.md`),
    ],
  );
  await ctx.pool.query(
    `INSERT INTO "agent_project_links" ("id", "agent_id", "project_id") VALUES ($1, $2, $3)`,
    [randomUUID(), qualifiedId, ctx.projectId],
  );

  return qualifiedId;
}

/** Seed a plain board task (used as the orchestrator's own task). */
export async function seedTask(
  ctx: DelegationSeedCtx,
  args: { title?: string; status?: string; flowId?: string | null } = {},
): Promise<{ id: string; number: number }> {
  const id = randomUUID();
  const number = Math.trunc(Math.random() * 1e9) + 1;

  await ctx.pool.query(
    `INSERT INTO "tasks" ("id", "project_id", "number", "title", "prompt", "status", "stage", "attempt_number", "flow_id")
     VALUES ($1, $2, $3, $4, 'coordinate', $5, $5, 1, $6)`,
    [
      id,
      ctx.projectId,
      number,
      args.title ?? "Orchestrator task",
      args.status ?? "InFlight",
      args.flowId ?? null,
    ],
  );

  return { id, number };
}

/** Seed a Flow coordinator plus its run-bound token; an absent revision pin is intentional. */
export async function seedOrchestratorRun(
  ctx: DelegationSeedCtx,
  args: {
    /** Legacy caller label; a Flow coordinator has no catalog agent identity. */
    orchestratorAgentId: string;
    taskId?: string | null;
    rootRunId?: string | null;
    parentRunId?: string | null;
    status?: string;
    issueToken: typeof import("@/lib/agents/tokens").issueOrchestratorRunToken;
  },
): Promise<{ runId: string; secret: string }> {
  const runId = randomUUID();

  await ctx.pool.query(
    `INSERT INTO "runs" ("id", "run_kind", "project_id", "task_id",
       "status", "flow_version", "flow_revision", "parent_run_id", "root_run_id")
     VALUES ($1, 'flow', $2, $3, $6, 'v1', 'manual', $4, $5)`,
    [
      runId,
      ctx.projectId,
      args.taskId ?? null,
      args.parentRunId ?? null,
      args.rootRunId ?? null,
      args.status ?? "Running",
    ],
  );

  await ctx.pool.query(
    `INSERT INTO "run_sessions" ("id", "run_id", "session_name", "runner_snapshot", "runner_id")
     VALUES ($1, $2, 'default', '{"capabilityAgent":"claude"}'::jsonb, $3)`,
    [randomUUID(), runId, ctx.executorId],
  );

  const { secret } = await args.issueToken({
    projectId: ctx.projectId,
    runId,
    db: ctx.db,
  });

  return { runId, secret };
}

/** Seed a live delegated child run under `parentRunId` (fan-out fixtures). */
export async function seedChildRun(
  ctx: DelegationSeedCtx,
  args: {
    parentRunId: string;
    rootRunId?: string | null;
    runKind?: "flow" | "agent";
    status?: string;
    agentId?: string | null;
    flowId?: string | null;
    taskId?: string | null;
  },
): Promise<string> {
  const runId = randomUUID();
  const admission = await historicalChildFixtureAdmission(
    ctx.db as unknown as import("@/lib/execution-host/db").Db,
    ctx.projectId,
    args.taskId ?? null,
  );

  await ctx.pool.query(
    `INSERT INTO "runs" ("id", "run_kind", "agent_id", "flow_id", "project_id", "task_id",
       "status", "flow_version", "flow_revision", "parent_run_id", "root_run_id", "launch_mode", "task_admission_snapshot", "task_admission_checked_at")
     VALUES ($1, $2, $3, $4, $5, $6, $7, 'v1', 'rev', $8, $9, 'manual', $10::jsonb, $11)`,
    [
      runId,
      args.runKind ?? "agent",
      args.agentId ?? null,
      args.flowId ?? null,
      ctx.projectId,
      args.taskId ?? null,
      args.status ?? "Running",
      args.parentRunId,
      args.rootRunId ?? args.parentRunId,
      admission ? JSON.stringify(admission) : null,
      admission ? new Date() : null,
    ],
  );

  return runId;
}

export function delegateRequest(
  secret: string | null,
  body: unknown,
  operationKey: string = randomUUID(),
): NextRequest {
  const req = new NextRequest("http://localhost/api/v1/ext/runs/delegate", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": operationKey,
    },
    body: JSON.stringify(body),
  });

  if (secret) req.headers.set("authorization", `Bearer ${secret}`);

  return req;
}

export function planRequest(
  secret: string | null,
  body: unknown,
  operationKey: string = randomUUID(),
): NextRequest {
  const req = new NextRequest("http://localhost/api/v1/ext/runs/plan", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": operationKey,
    },
    body: JSON.stringify(body),
  });

  if (secret) req.headers.set("authorization", `Bearer ${secret}`);

  return req;
}

export async function countRows(
  ctx: DelegationSeedCtx,
  table: "runs" | "tasks" | "task_relations",
): Promise<number> {
  const r = await ctx.pool.query(`SELECT count(*)::int AS n FROM "${table}"`);

  return r.rows[0].n;
}
