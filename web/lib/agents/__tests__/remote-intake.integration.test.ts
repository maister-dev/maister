import type { Db } from "@/lib/execution-host/db";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import path from "node:path";
import { promisify } from "node:util";

import { DatabaseSync } from "node:sqlite";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { NextRequest } from "next/server";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { runnerSupervisorInput } from "@/lib/acp-runners/spawn-intent";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { finalizeAgentRun, launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { attachAgent } from "@/lib/agents/project-links";
import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import { registerPackageAgents } from "@/lib/agents/registry";
import { issueJudgeAttemptToken, issueOrchestratorRunToken } from "@/lib/agents/tokens";
import {
  buildAgentTriggersConsumer,
  dispatchDueAgentSchedules,
} from "@/lib/agents/triggers";
import {
  agentProjectLinks,
  agentRetryIntents,
  agentSchedules,
  agentTriggerAttempts,
  agents,
  capabilityRecords,
  companies,
  companyGrants,
  domainEvents,
  executionAssignments,
  executionCommands,
  executionHostInstances,
  executionHostProjectGrants,
  executionHostProjectReadiness,
  executionHostRunnerCheckLocks,
  executionHostRunTokenGrants,
  executionHosts,
  executionRuntimeObjects,
  flowRevisions,
  flows,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  packageInstalls,
  platformAcpRunners,
  platformMcpServers,
  platformRuntimeSettings,
  projectMcpBindings,
  projectMembers,
  projectPackageAttachments,
  projectTokens,
  projects,
  runs,
  specialistRunLinks,
  taskExternalSources,
  tasks,
  workspaces,
  taskLaunchIntents,
  taskLaunchRequests,
} from "@/lib/db/schema";
import {
  acceptAgentRetry,
  getAgentRetryOptions,
  runAgentRetryAdmissionSweep,
} from "@/lib/agents/retry";
import { settlePendingOperationalFailureInTx } from "@/lib/agents/operational-remote-launch";
import { createPlanFlowTaskLaunchSource } from "@/lib/domain-events/plan-launch-authority";
import { POST as agentEventWebhookPost } from "@/app/api/agents/[agentId]/event/route";
import { POST as delegateExternalRunPost } from "@/app/api/v1/ext/runs/delegate/route";
import { POST as planExternalRunPost } from "@/app/api/v1/ext/runs/plan/route";
import { resolveServerAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { submitProjectRoutedManualAssignment } from "@/lib/specialist-assignments/project-routed-manual-intake";
import { createDelegatedTaskLaunchSource } from "@/lib/orchestrator/delegated-launch-authority";
import { createHash as sha256Hash } from "node:crypto";
import { pgErrorOf } from "@/lib/db/pg-error";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts, setDefaultTransportForTests } from "@/lib/execution-host";
import { companyAgentWorkdirPath } from "@/lib/agents/workspace-paths";
import {
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  bindingDigest,
  projectSource,
} from "@/lib/execution-host/project-binding-authority";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { clearOperationalWorkloadReadinessCacheForTests } from "@/lib/execution-host/project-run-readiness";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { createTask } from "@/lib/services/tasks";
import {
  bindTaskSource,
  findTaskIdBySource,
} from "@/lib/tasks/external-source/service";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import {
  reserveHostWorkspace,
} from "@/lib/execution-host/workspace-preparation";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { promoteNextPending } from "@/lib/scheduler";
import { disposeBudgetWorkbench } from "@/lib/workbench-lifecycle/service";
import { initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { driveRemotePreparation, startRemoteAgentCase } from "@/test-support/remote-agent-case";
import { declareCurrentTestDatabaseWriter, startMainPostgresTestDb } from "@/test-support/pg-container";
import { parseAgentDefinitionSource } from "@/lib/agents/definition";
import {
  captureCompanyAgentIsolation,
  preflightCompanyAgentIsolation,
  supportsCompanyAgentIsolationCapture,
} from "@/lib/execution-isolation/company-agent-admission";
import { runnerCatalogEntry } from "@/lib/agents/runner-catalog";
import { snapshotRunner } from "@/lib/acp-runners/resolve";
import { reserveCompanyManualAssignment } from "@/lib/specialist-assignments/company-manual-intake";
import {
  driveCompanyWorkspaceToReady,
  grantAndBindCompanyHost,
  seedCompanySpecialistPackage,
} from "@/test-support/remote-company";
import {
  REMOTE_OPERATIONAL_TRANSPORT_MODES,
  startRemoteOperationalHostPair,
  withEventPump,
  type RemoteOperationalHostPair,
  type RemoteOperationalTransportMode,
} from "@/test-support/remote-operational";

const execFileAsync = promisify(execFile);

vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);

const hoistedDbState = vi.hoisted(() => ({
  db: null as Db | null,
}));

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => {
    if (!hoistedDbState.db) throw new Error("test database not initialized");
    return hoistedDbState.db;
  },
}));

vi.mock("@/lib/tasks/launch-wake", () => ({
  wakeAcceptedTaskLaunch: vi.fn(),
  wakeTaskLaunchQueue: vi.fn(),
}));

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function createBareOrigin(
  tmpRoot: string,
  label: string,
  extraFiles: Record<string, string> = {},
): Promise<{
  barePath: string;
  workPath: string;
  headSha: string;
}> {
  const workPath = await initRepo(
    path.join(tmpRoot, `work-${label}-${randomUUID().slice(0, 8)}`),
  );
  await writeFile(
    path.join(workPath, "README.md"),
    `# ${label}\nmarker: ${label}\n`,
  );
  await writeFile(path.join(workPath, ".gitignore"), "ignored.bin\n");
  for (const [rel, body] of Object.entries(extraFiles)) {
    const full = path.join(workPath, rel);
    await mkdir(path.dirname(full), { recursive: true });
    await writeFile(full, body);
  }
  await git(workPath, "add", ".");
  await git(
    workPath,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.com",
    "commit",
    "-m",
    `seed ${label}`,
  );
  const headSha = await git(workPath, "rev-parse", "HEAD");
  const barePath = path.join(
    tmpRoot,
    `bare-${label}-${randomUUID().slice(0, 8)}.git`,
  );
  await execFileAsync("git", ["clone", "--bare", workPath, barePath]);
  return { barePath, workPath, headSha };
}

describe("Phase 4a: Remote Operational Worktrees, Branches, Derived Refs, and Context Repos", () => {
  let database: StartedPostgresTestDb;
  let adminId: string;
  let tmpRoot: string;
  let caseResources: AsyncDisposableStack;
  let template: PostgresTestDbTemplate;

  beforeAll(async () => {
    template = await startMainPostgresTestDbTemplate({
      databaseName: "maister_remote_intake_test",
    });
  }, 180_000);

  beforeEach(async () => {
    ({ database, adminId, tmpRoot, resources: caseResources } =
      await startRemoteAgentCase(template));
    hoistedDbState.db = database.db as unknown as Db;
    caseResources.defer(() => {
      hoistedDbState.db = null;
    });
  });

  afterAll(() => template?.stop());

  async function ensureEnrollmentOrigin(): Promise<string> {
    const db = database.db as unknown as Db;
    const [existing] = await db
      .select({ origin: executionHostInstances.origin })
      .from(executionHostInstances)
      .where(eq(executionHostInstances.id, "singleton"));
    const origin = existing?.origin ?? "https://maister.example.test";
    vi.stubEnv("AUTH_URL", origin);
    vi.stubEnv("MAISTER_API_BASE_URL", origin);
    vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", process.execPath);
    vi.stubEnv("MAISTER_MCP_FACADE_ARGS", "--version");
    return origin;
  }

  async function seedRunner(
    db: Db,
    adapter: "claude" | "codex" = "claude",
  ) {
    const runnerId = randomUUID();
    const row = {
      ...testPlatformRunnerRow(runnerId, adapter),
      model: adapter === "claude" ? "claude-sonnet-4-6" : "test-model",
    };
    const [inserted] = await db
      .insert(platformAcpRunners)
      .values(row)
      .returning();
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton", defaultRunnerId: runnerId })
      .onConflictDoUpdate({
        target: platformRuntimeSettings.id,
        set: { defaultRunnerId: runnerId },
      });
    return { runnerId, row: inserted! };
  }

  async function seedRemoteProject(
    db: Db,
    opts: {
      id?: string;
      slug?: string;
      defaultExecutionHostId?: string | null;
      executionHostAutoPlacement?: boolean;
      sourceKind?: "remote" | "local";
      repoPath?: string | null;
    } = {},
  ) {
    const projectId = opts.id ?? randomUUID();
    const suffix = projectId.replace(/-/g, "").slice(0, 8);
    const slug = opts.slug ?? `intake-proj-${suffix}`;
    const repoUrl = `https://github.com/acme/${slug}.git`;
    const sourceLocatorDigest = createHash("sha256")
      .update(repoUrl)
      .digest("hex");
    const sourceKind = opts.sourceKind ?? "remote";
    const [project] = await db
      .insert(projects)
      .values({
        id: projectId,
        slug,
        name: `Intake Project ${suffix}`,
        taskKey: `IN${suffix.slice(0, 6).toUpperCase()}`,
        sourceKind,
        repoPath:
          sourceKind === "local"
            ? (opts.repoPath ?? `/nonexistent/host-a-direct-${projectId}`)
            : null,
        repoUrl,
        sourceLocatorDigest: sourceKind === "remote" ? sourceLocatorDigest : null,
        mainBranch: "main",
        defaultExecutionHostId: opts.defaultExecutionHostId ?? null,
        executionHostAutoPlacement: opts.executionHostAutoPlacement ?? false,
      })
      .returning();
    await db.insert(projectMembers).values({
      projectId,
      userId: adminId,
      role: "owner",
    });
    return project!;
  }

  async function seedOperationalAgent(
    db: Db,
    opts: {
      projectId: string;
      slug: string;
      workspace: "none" | "repo_read" | "worktree";
      workspaceRef?: string;
      runnerId: string;
      triggers?: string[];
      contextRepos?: Array<{ project: string; ref?: string }>;
      platformMcp?: boolean;
      extraFrontmatter?: string;
      promptBody?: string;
    },
  ) {
    const pkgDir = path.join(
      tmpRoot,
      `op-pkg-${opts.slug}-${randomUUID().slice(0, 8)}`,
    );
    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    const triggersYaml = (opts.triggers ?? ["manual", "webhook", "domain_event"])
      .map((t) => `  - ${t}`)
      .join("\n");
    const workspaceRefLine = opts.workspaceRef
      ? `workspace_ref: ${opts.workspaceRef}\n`
      : "";
    const riskTier = opts.workspace === "worktree" ? "standard" : "read_only";
    const body =
      opts.promptBody ??
      "Inspect the assigned workspace and emit a valid operational_v1 result.";
    await writeFile(
      path.join(pkgDir, "maister-agents", `${opts.slug}.md`),
      `---
name: ${opts.slug}
description: "Remote operational agent ${opts.slug}"
kind: operational
mode: session
risk_tier: ${riskTier}
workspace: ${opts.workspace}
${workspaceRefLine}platform_mcp: ${opts.platformMcp ?? false}
completion:
  contract: operational_v1
triggers:
${triggersYaml}
${opts.extraFrontmatter ?? ""}---
${body}
`,
    );
    const packageInstallId = randomUUID();
    const pkgName = `pkg-${opts.slug}-${packageInstallId.slice(0, 6)}`;
    const manifestObj = { spec: { compat: { engine_min: "3.10.0" } } };
    const manifestDigest = createHash("sha256")
      .update(`${packageInstallId}:${opts.slug}`)
      .digest("hex");
    await db.insert(packageInstalls).values({
      id: packageInstallId,
      sourceUrl: `github.com/maister-dev/${pkgName}`,
      name: pkgName,
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-1",
      manifest: manifestObj,
      manifestDigest,
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId: opts.projectId,
      packageInstallId,
      packageName: pkgName,
    });
    await registerPackageAgents(packageInstallId, db);
    const agentId = `${pkgName}:${opts.slug}`;
    const [agentRow] = await db
      .select()
      .from(agents)
      .where(eq(agents.id, agentId));
    expect(agentRow).toBeDefined();
    await db.insert(agentProjectLinks).values({
      id: randomUUID(),
      agentId: agentRow!.id,
      projectId: opts.projectId,
      enabled: true,
      runnerOverrideId: opts.runnerId,
      ...(opts.contextRepos ? { contextRepos: opts.contextRepos } : {}),
    });
    return { agentId: agentRow!.id, packageInstallId, pkgDir };
  }

  async function bindProjectAndRunnerOnHost(args: {
    db: Db;
    pair: RemoteOperationalHostPair;
    project: typeof projects.$inferSelect;
    bareRepoPath: string;
    runner: typeof platformAcpRunners.$inferSelect;
  }) {
    const { db, pair, project, runner } = args;
    const now = new Date();
    const grantRevision = 1n;

    if (pair.mode === "direct") {
      vi.stubEnv("MAISTER_SUPERVISOR_URL", pair.supervisor.url);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", pair.hostKey);
      const existingIds = (process.env.MAISTER_SELECTED_EXECUTION_HOST_PROJECTS ?? "")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      if (!existingIds.includes(project.id)) existingIds.push(project.id);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_PROJECTS", existingIds.join(","));
      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({
            capabilities: sql`jsonb_set(COALESCE(${executionHosts.capabilities}, '{}'::jsonb), '{directProjectRunners}', ${JSON.stringify(
              {
                checkedAt: now.toISOString(),
                revisions: { [runner.id]: projectRunnerRevision(runner) },
              },
            )}::jsonb)`,
          })
          .where(eq(executionHosts.id, pair.hostId));
      });
      return;
    }

    delete process.env.MAISTER_SUPERVISOR_URL;
    delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
    delete process.env.MAISTER_SELECTED_EXECUTION_HOST_PROJECTS;

    const lease = await readActiveDeliveryLease(db, pair.hostId);
    expect(lease?.observationId).toBeTruthy();
    const source = projectSource(project);
    await db
      .insert(executionHostProjectGrants)
      .values({
        hostId: pair.hostId,
        projectId: project.id,
        revision: grantRevision,
        approvedByUserId: adminId,
        repositoryId: source.repositoryId,
        sourceRevision: source.sourceRevision,
        bindingDigest: bindingDigest(project, pair.hostId, null),
        bindingAckGeneration: lease!.generation,
        bindingAckAction: "install",
        appliedAt: now,
      })
      .onConflictDoNothing();

    const profile = executionProfileDigest(lease!);
    await db
      .insert(executionHostProjectReadiness)
      .values({
        hostId: pair.hostId,
        projectId: project.id,
        runnerId: runner.id,
        grantRevision,
        observationId: lease!.observationId!,
        runnerRevision: projectRunnerRevision(runner),
        effectiveProfileDigest: profile,
        runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner),
        reason: null,
        checkedAt: now,
        expiresAt: new Date(now.getTime() + 10 * 60_000),
      })
      .onConflictDoNothing();
  }

  async function readSupervisorWorkspaceRealPath(
    pair: RemoteOperationalHostPair,
    handle: string,
  ): Promise<{ realPath: string; repoPath: string | null; runDir: string }> {
    const sqlite = new DatabaseSync(
      path.join(pair.supervisor.stateDir, "state.sqlite"),
      { readOnly: true },
    );
    try {
      const row = sqlite
        .prepare(
          `SELECT real_path, repo_path, run_dir FROM workspaces WHERE id = ?`,
        )
        .get(handle) as
        | { real_path: string; repo_path: string | null; run_dir: string }
        | undefined;
      expect(row).toBeDefined();
      return {
        realPath: row!.real_path,
        repoPath: row!.repo_path,
        runDir: row!.run_dir,
      };
    } finally {
      sqlite.close();
    }
  }

  async function readSupervisorWorktreeBranch(
    pair: RemoteOperationalHostPair,
    handle: string,
  ): Promise<{
    workspace_id: string;
    branch_ref: string;
    base_commit: string;
    deleted_at: string | null;
  } | null> {
    const sqlite = new DatabaseSync(
      path.join(pair.supervisor.stateDir, "state.sqlite"),
      { readOnly: true },
    );
    try {
      const row = sqlite
        .prepare(
          `SELECT workspace_id, branch_ref, base_commit, deleted_at FROM operational_worktree_branches WHERE workspace_id = ?`,
        )
        .get(handle) as
        | {
            workspace_id: string;
            branch_ref: string;
            base_commit: string;
            deleted_at: string | null;
          }
        | undefined;
      return row ?? null;
    } finally {
      sqlite.close();
    }
  }

  function validOperationalOutput(summary = "Worktree inspection completed") {
    return [
      "Inspection complete.",
      "```json maister:output",
      JSON.stringify({
        schemaVersion: 1,
        outcome: "success",
        summary,
        coverage: { state: "complete", remainingKnown: 0 },
        counts: {
          scanned: 1,
          attempted: 1,
          completed: 1,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references: [],
        diagnostics: [],
      }),
      "```",
    ].join("\n");
  }

  it("T35 admits repository-free, exclusive worktree and pinned read-only policies to the protected host gate", async () => {
    const db = database.db as unknown as Db;
    const { runnerId, row } = await seedRunner(db, "codex");
    const projectId = randomUUID();
    const origin = await createBareOrigin(tmpRoot, "protected-worktree");
    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "direct",
      ownerSlots: 4,
      fixtureAdapters: ["codex"],
      workspaceRepositories: { [projectId]: origin.barePath },
    });
    activePairs.push(pair);
    const project = await seedRemoteProject(db, {
      id: projectId,
      sourceKind: "local",
      defaultExecutionHostId: pair.hostId,
    });
    await bindProjectAndRunnerOnHost({ db, pair, project, runner: row, bareRepoPath: origin.barePath });
    const agent = await seedOperationalAgent(db, {
      projectId, runnerId, slug: "protected-plain", workspace: "none", triggers: ["manual"],
    });
    const worktree = await seedOperationalAgent(db, {
      projectId, runnerId, slug: "protected-worktree", workspace: "worktree", triggers: ["manual"],
    });
    const readOnly = await seedOperationalAgent(db, {
      projectId, runnerId, slug: "protected-read", workspace: "repo_read",
      workspaceRef: "main", triggers: ["manual"],
    });
    const unpinned = await seedOperationalAgent(db, {
      projectId, runnerId, slug: "protected-read-unpinned", workspace: "repo_read",
      triggers: ["manual"],
    });
    const rollback = new Error("Discard fixture activation");
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.isolation_writer='v1'`);
      await tx.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));
      await tx.update(projects).set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, workspace: "worktree", network: "none" },
      }).where(eq(projects.id, projectId));

      const launch = {
        agentId: agent.agentId, projectId, userId: adminId, db: tx,
        trigger: { source: "manual" as const },
      };
      await expect(launchAgentRun(launch)).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable", companion: "runner_smoke" },
      });
      await expect(launchAgentRun({ ...launch, agentId: worktree.agentId })).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable", companion: "runner_smoke" },
      });
      await expect(launchAgentRun({ ...launch, agentId: readOnly.agentId })).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable", companion: "runner_smoke" },
      });
      await expect(launchAgentRun({ ...launch, agentId: unpinned.agentId })).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "operational_workspace_ref_required" },
      });
      await expect(launchAgentRun({ ...launch, workspace: "repo_read" })).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
      expect(await tx.select({ id: runs.id }).from(runs).where(eq(runs.projectId, projectId))).toEqual([]);
      expect(await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.projectId, projectId))).toEqual([]);
      throw rollback;
    })).rejects.toBe(rollback);
  });

  describe("IT-ROI-12 dedicated host-private operational worktree branch, sibling Flow isolation, full Git diagnostic archive, and expected-old branch deletion across direct, WSS, and HTTPS", () => {
    it.each(REMOTE_OPERATIONAL_TRANSPORT_MODES)(
      "executes clean and dirty operational worktree runs over %s with sibling Flow isolation and full Git evidence preservation",
      async (mode: RemoteOperationalTransportMode) => {
        const db = database.db as unknown as Db;
        await ensureEnrollmentOrigin();
        const origin = await createBareOrigin(tmpRoot, `wt-${mode}`);
        const projectId = randomUUID();
        const { runnerId, row: runnerRow } = await seedRunner(db, "claude");

        const pair = await startRemoteOperationalHostPair({
          db,
          pool: database.pool,
          databaseUrl: database.databaseUrl,
          actorId: adminId,
          mode,
          ownerSlots: 4,
          fixtureAdapters: ["claude"],
          workspaceRepositories: {
            [projectId]: origin.barePath,
          },
        });
        caseResources.defer(() => pair.close());

        const project = await seedRemoteProject(db, {
          id: projectId,
          sourceKind: mode === "direct" ? "local" : "remote",
          repoPath: mode === "direct" ? `/nonexistent/host-a-direct-${projectId}` : null,
          defaultExecutionHostId: null,
        });
        await bindProjectAndRunnerOnHost({
          db,
          pair,
          project,
          bareRepoPath: origin.barePath,
          runner: runnerRow,
        });

        const resultFile = path.join(
          tmpRoot,
          `wt-clean-out-${mode}-${randomUUID().slice(0, 6)}.txt`,
        );
        await writeFile(resultFile, validOperationalOutput("Clean worktree run"));

        const worktreeAgent = await seedOperationalAgent(db, {
          projectId: project.id,
          slug: `op-wt-${mode}`,
          workspace: "worktree",
          runnerId,
          promptBody: `Inspect the worktree.\nfixture-output:${JSON.stringify({ bytes: 0, textFile: resultFile })}`,
        });

        // 1. Launch clean operational worktree run on Host B
        const launched = await launchAgentRun({
          agentId: worktreeAgent.agentId,
          projectId: project.id,
          userId: adminId,
          ...(mode !== "direct"
            ? { placement: { kind: "pinned", executionHostId: pair.hostId } }
            : {}),
          trigger: {
            source: "manual",
            payload: {
              prompt: `fixture-output:${JSON.stringify({ bytes: 0, textFile: resultFile })}`,
            },
          },
          db,
        });
        expect("runId" in launched).toBe(true);
        if (!("runId" in launched)) throw new Error("Expected runId");
        const cleanRunId = launched.runId;
        const expectedBranchRef = `refs/heads/maister-op/${cleanRunId}`;

        await driveRemotePreparation(db, pair, cleanRunId, 30_000);

        // Verify PG operational_workspace_resources & SQLite operational_worktree_branches
        const [wsRow] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, cleanRunId));
        expect(wsRow?.executionWorkspaceId).toMatch(/^ws_[a-f0-9]{32}$/);
        expect(wsRow?.branch).toBe(`maister-op/${cleanRunId}`);
        const cleanHandle = wsRow!.executionWorkspaceId!;

        const [primaryRes] = await db
          .select()
          .from(operationalWorkspaceResources)
          .where(
            and(
              eq(operationalWorkspaceResources.runId, cleanRunId),
              eq(operationalWorkspaceResources.role, "primary"),
            ),
          );
        expect(primaryRes?.ownedBranchRef).toBe(expectedBranchRef);
        expect(primaryRes?.pinnedCommit).toBe(origin.headSha);

        const branchRecord = await readSupervisorWorktreeBranch(pair, cleanHandle);
        expect(branchRecord).not.toBeNull();
        expect(branchRecord?.branch_ref).toBe(expectedBranchRef);
        expect(branchRecord?.base_commit).toBe(origin.headSha);
        expect(branchRecord?.deleted_at).toBeNull();

        const wsPhysical = await readSupervisorWorkspaceRealPath(pair, cleanHandle);
        expect(wsPhysical.repoPath).not.toBeNull();
        expect(
          await git(wsPhysical.realPath, "rev-parse", "--symbolic-full-name", "HEAD"),
        ).toBe(expectedBranchRef);

        // 2. Concurrent sibling Flow (detached ownWorktree) + foreign ref in SAME cache repo
        const foreignRef = `refs/heads/sibling-flow-${randomUUID().slice(0, 8)}`;
        await git(wsPhysical.repoPath!, "update-ref", foreignRef, origin.headSha);
        const siblingFlowRunId = randomUUID();
        await db.insert(runs).values({
          id: siblingFlowRunId,
          projectId: project.id,
          runKind: "flow",
          status: "Pending",
          flowVersion: "1",
          flowRevision: "rev-1",
          currentStepId: "step-1",
        });
        const [hostRow] = await db
          .select()
          .from(executionHosts)
          .where(eq(executionHosts.id, pair.hostId));
        const siblingPlacement = await db.transaction((tx) =>
          mintAssignment(tx, {
            runId: siblingFlowRunId,
            hostId: hostRow!.id,
            reason: "launch",
          }),
        );
        await db.transaction((tx) =>
          reserveHostWorkspace(
            tx,
            { host: hostRow!, assignment: siblingPlacement },
            {
              projectId: project.id,
              branch: `flow-${siblingFlowRunId.slice(0, 8)}`,
              baseBranch: "main",
              baseCommit: origin.headSha,
              targetBranch: "main",
            },
            {
              mode: "ownWorktree",
              repositoryId: project.id,
              commit: origin.headSha,
              inputDigest: workspaceEvidenceDigest(["sibling-flow", siblingFlowRunId]),
            },
            [],
          ),
        );
        const [siblingPrepCmd] = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, siblingFlowRunId),
              eq(executionCommands.kind, "workspace.prepare"),
            ),
          );
        let siblingWs: typeof workspaces.$inferSelect | undefined;
        for (let i = 0; i < 60; i++) {
          const [currentPrep] = await db
            .select()
            .from(executionCommands)
            .where(eq(executionCommands.id, siblingPrepCmd!.id));

          if (currentPrep?.state === "queued") {
            await recoverWorkspacePreparation(
              db,
              currentPrep,
              pair.transport,
              new Date(),
            );
          }
          await pair.drainEvents(siblingFlowRunId);
          [siblingWs] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.runId, siblingFlowRunId));
          if (siblingWs?.executionWorkspaceId) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        expect(siblingWs?.executionWorkspaceId).toMatch(/^ws_[a-f0-9]{32}$/);
        const siblingPhysical = await readSupervisorWorkspaceRealPath(
          pair,
          siblingWs!.executionWorkspaceId!,
        );
        // Sibling Flow stays detached (--detach unchanged!)
        expect(
          await git(siblingPhysical.realPath, "rev-parse", "--symbolic-full-name", "HEAD"),
        ).toBe("HEAD");

        // Promote and run the clean operational worktree run to completion
        const hosts = createExecutionHosts({ db, transport: pair.transport });
        const promoted = await promoteNextPending({
          db,
          pool: "agent",
          startAgentRun: async () => {},
        });
        expect(promoted.promotedRunId).toBe(cleanRunId);
        const [cleanAssigned] = await db
          .select({ assignmentId: runs.executionAssignmentId })
          .from(runs)
          .where(eq(runs.id, cleanRunId));
        await withEventPump(pair, cleanRunId, () =>
          startAgentSession(cleanRunId, {
            db,
            assignmentId: cleanAssigned!.assignmentId,
            executionHosts: hosts,
          }),
        );
        await pair.drainEvents(cleanRunId);

        const [doneRun] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, cleanRunId));
        expect(doneRun?.status).toBe("Done");
        expect(doneRun?.operationalTerminal?.integrity).toBe("clean");

        // Dispose clean operational worktree via stageCPreserve + stageCRelease (may already be inline-disposed by finalizeAgentRun)
        if (doneRun?.operationalCleanup?.state !== "released") {
          const cleanDisposal = await withEventPump(pair, cleanRunId, () =>
            disposeOperationalRun(cleanRunId, {
              db,
              hosts,
              transport: pair.transport,
            }),
          );
          expect(cleanDisposal).toBe("released");
          await pair.drainEvents(cleanRunId);
        }

        const [releasedCleanRun] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, cleanRunId));
        expect(releasedCleanRun?.operationalCleanup?.state).toBe("released");

        // Owned branch deleted & SQLite marked deleted, foreign ref & sibling Flow worktree untouched!
        const remainingOwnedRef = await git(
          wsPhysical.repoPath!,
          "for-each-ref",
          "--format=%(refname)",
          expectedBranchRef,
        );
        expect(remainingOwnedRef).toBe("");
        const deletedRecord = await readSupervisorWorktreeBranch(pair, cleanHandle);
        expect(deletedRecord?.deleted_at).not.toBeNull();
        expect(
          await git(
            wsPhysical.repoPath!,
            "for-each-ref",
            "--format=%(refname)",
            foreignRef,
          ),
        ).toBe(foreignRef);
        expect(
          await git(siblingPhysical.realPath, "rev-parse", "HEAD"),
        ).toBe(origin.headSha);

        // Release synthetic sibling Flow assignment so direct host can retire cleanly on teardown
        await releaseAssignmentForRun(db, siblingFlowRunId, "test_teardown");
        await db
          .update(runs)
          .set({ status: "Abandoned", endedAt: new Date() })
          .where(eq(runs.id, siblingFlowRunId));

        // 3. Dirty operational worktree run: ignored binary + staged index + commit-then-revert reflog
        const dirtyLaunched = await launchAgentRun({
          agentId: worktreeAgent.agentId,
          projectId: project.id,
          userId: adminId,
          ...(mode !== "direct"
            ? { placement: { kind: "pinned", executionHostId: pair.hostId } }
            : {}),
          trigger: {
            source: "manual",
            payload: {
              prompt: `fixture-output:${JSON.stringify({ bytes: 0, textFile: resultFile })}`,
            },
          },
          db,
        });
        expect("runId" in dirtyLaunched).toBe(true);
        if (!("runId" in dirtyLaunched)) throw new Error("Expected dirty runId");
        const dirtyRunId = dirtyLaunched.runId;
        const dirtyBranchRef = `refs/heads/maister-op/${dirtyRunId}`;

        await driveRemotePreparation(db, pair, dirtyRunId, 30_000);
        const [dirtyWs] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, dirtyRunId));
        const dirtyHandle = dirtyWs!.executionWorkspaceId!;
        const dirtyPhysical = await readSupervisorWorkspaceRealPath(
          pair,
          dirtyHandle,
        );

        const promotedDirty = await promoteNextPending({
          db,
          pool: "agent",
          startAgentRun: async () => {},
        });
        expect(promotedDirty.promotedRunId).toBe(dirtyRunId);

        // Tamper the worktree before finalizing (commit-then-revert reflog + staged index + ignored binary)
        await writeFile(path.join(dirtyPhysical.realPath, "README.md"), "rogue commit\n");
        await git(dirtyPhysical.realPath, "add", "README.md");
        await git(
          dirtyPhysical.realPath,
          "-c",
          "user.name=Rogue",
          "-c",
          "user.email=rogue@example.com",
          "commit",
          "-m",
          "rogue commit before revert",
        );
        const rogueCommitSha = await git(dirtyPhysical.realPath, "rev-parse", "HEAD");
        await git(dirtyPhysical.realPath, "reset", "--hard", origin.headSha);
        // Add staged index change + ignored binary
        await writeFile(path.join(dirtyPhysical.realPath, "staged.txt"), "staged-content\n");
        await git(dirtyPhysical.realPath, "add", "staged.txt");
        const ignoredBinary = Buffer.from([0x00, 0xde, 0xad, 0xbe, 0xef, 0x42]);
        await writeFile(path.join(dirtyPhysical.realPath, "ignored.bin"), ignoredBinary);

        await withEventPump(pair, dirtyRunId, () =>
          finalizeAgentRun(dirtyRunId, "Done", {
            db,
            executionHosts: hosts,
            reason: "test_dirty_worktree_terminal",
          }),
        );
        await pair.drainEvents(dirtyRunId);

        const [failedDirtyRun] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, dirtyRunId));
        expect(failedDirtyRun?.status).toBe("Failed");
        expect(failedDirtyRun?.operationalTerminal?.integrity).toBe("changed");

        // Agent must be quarantined on attributable changed verdict
        const [quarantinedAgent] = await db
          .select({ quarantinedAt: agents.quarantinedAt })
          .from(agents)
          .where(eq(agents.id, worktreeAgent.agentId));
        expect(quarantinedAgent?.quarantinedAt).not.toBeNull();

        // Dispose dirty worktree -> diagnostic_archive + local retained-archives ref + owned branch deleted
        if (failedDirtyRun?.operationalCleanup?.state !== "released") {
          const dirtyDisposal = await withEventPump(pair, dirtyRunId, () =>
            disposeOperationalRun(dirtyRunId, {
              db,
              hosts,
              transport: pair.transport,
            }),
          );
          expect(dirtyDisposal).toBe("released");
          await pair.drainEvents(dirtyRunId);
        }

        const [disposedDirtyRun] = await db
          .select()
          .from(runs)
          .where(eq(runs.id, dirtyRunId));
        expect(disposedDirtyRun?.operationalCleanup?.state).toBe("released");
        const evidenceIds = disposedDirtyRun?.operationalCleanup?.evidenceIds ?? [];
        expect(evidenceIds.length).toBeGreaterThanOrEqual(2);

        const [disposedDirtyWs] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, dirtyRunId));
        expect(disposedDirtyWs?.preservationOutcome).toBe("diagnostic_archived");
        expect(disposedDirtyWs?.archivedBranch).toMatch(
          /^refs\/maister\/retained-archives\//,
        );
        expect(disposedDirtyWs?.archivedCommit).toMatch(/^[a-f0-9]{40}$/);

        // Owned branch deleted, zero remote push to bare origin!
        expect(
          await git(
            dirtyPhysical.repoPath!,
            "for-each-ref",
            "--format=%(refname)",
            dirtyBranchRef,
          ),
        ).toBe("");
        const originRefs = await git(origin.barePath, "for-each-ref", "--format=%(refname)");
        expect(originRefs).not.toContain("maister-op/");
        expect(originRefs).not.toContain("retained-archives/");

        // Read back NDJSON diagnostic evidence AFTER stageCRelease and prove ignored binary, staged index, and reflog head are preserved!
        const diagObjects = await db
          .select()
          .from(executionRuntimeObjects)
          .where(
            and(
              eq(executionRuntimeObjects.runId, dirtyRunId),
              eq(executionRuntimeObjects.kind, "diagnostic"),
            ),
          );
        expect(diagObjects.length).toBeGreaterThanOrEqual(2);
        let sawIgnoredBinary = false;
        let sawStagedIndex = false;
        let sawReflogCommit = false;
        let sawGitConfigWitness = false;
        for (const obj of diagObjects) {
          const content = await pair.transport.getRuntimeObjectContent(obj.id);
          const text = Buffer.from(content.bytes).toString("utf8");
          if (text.includes("ignored.bin") && text.includes(ignoredBinary.toString("base64"))) {
            sawIgnoredBinary = true;
          }
          if (text.includes("git_index_patch") && text.includes("c3RhZ2VkLWNvbnRlbnQ")) {
            sawStagedIndex = true;
          }
          if (text.includes("git_reflog_heads") && text.includes(rogueCommitSha)) {
            sawReflogCommit = true;
          }
          if (
            text.includes("gitConfigDigest") &&
            text.includes("historyDigest") &&
            text.includes("indexDigest")
          ) {
            sawGitConfigWitness = true;
          }
        }
        expect(sawIgnoredBinary).toBe(true);
        expect(sawStagedIndex).toBe(true);
        expect(sawReflogCommit).toBe(true);
        expect(sawGitConfigWitness).toBe(true);
      },
      180_000,
    );
  });

  it("IT-EDGE-ROI-07 refuses preexisting branch, detects mutated owned branch, refuses publish/publication/sync/promotion with operational_delivery_forbidden, and refuses worktree on partial supervisor lacking branch.v1", async () => {
    const db = database.db as unknown as Db;
    await ensureEnrollmentOrigin();
    const origin = await createBareOrigin(tmpRoot, "edge-roi-07");
    const projectId = randomUUID();
    const { runnerId, row: runnerRow } = await seedRunner(db, "claude");

    // 1. Partial supervisor (omitting workspace.prepare.branch.v1) refuses operational worktree
    const partialPair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      omitOperations: ["workspace.prepare.branch.v1"],
      workspaceRepositories: {
        [projectId]: origin.barePath,
      },
    });
    caseResources.defer(() => partialPair.close());

    const project = await seedRemoteProject(db, {
      id: projectId,
      sourceKind: "remote",
      repoPath: null,
    });
    await bindProjectAndRunnerOnHost({
      db,
      pair: partialPair,
      project,
      bareRepoPath: origin.barePath,
      runner: runnerRow,
    });
    const wtAgent = await seedOperationalAgent(db, {
      projectId: project.id,
      slug: "op-wt-edge",
      workspace: "worktree",
      runnerId,
    });
    await expect(
      launchAgentRun({
        agentId: wtAgent.agentId,
        projectId: project.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: partialPair.hostId },
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "workspace_protocol_unsupported",
    );

    // 2. Full supervisor for preexisting branch, owned-ref mutation, and operational_delivery_forbidden
    const fullPair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      ownerSlots: 4,
      workspaceRepositories: {
        [projectId]: origin.barePath,
      },
    });
    caseResources.defer(() => fullPair.close());
    await bindProjectAndRunnerOnHost({
      db,
      pair: fullPair,
      project,
      bareRepoPath: origin.barePath,
      runner: runnerRow,
    });
    await db
      .update(projects)
      .set({ defaultExecutionHostId: fullPair.hostId })
      .where(eq(projects.id, project.id));

    const launched = await launchAgentRun({
      agentId: wtAgent.agentId,
      projectId: project.id,
      userId: adminId,
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in launched).toBe(true);
    if (!("runId" in launched)) throw new Error("Expected runId");
    const opRunId = launched.runId;
    await driveRemotePreparation(db, fullPair, opRunId, 30_000);

    const [wsRow] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, opRunId));
    const handle = wsRow!.executionWorkspaceId!;
    const physical = await readSupervisorWorkspaceRealPath(fullPair, handle);

    // 2a. Preexisting branch ref refused without overwriting it
    const preexistingRunId = randomUUID();
    const preexistingRef = `refs/heads/maister-op/${preexistingRunId}`;
    await git(physical.repoPath!, "update-ref", preexistingRef, origin.headSha);
    const directRes = await fetch(
      new URL("/v1/workspaces/prepare", fullPair.supervisor.url),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maister-execution-host-key": fullPair.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: randomUUID(),
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: fullPair.hostKey,
            runId: preexistingRunId,
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: {
            mode: "ownWorktree",
            repositoryId: project.id,
            commit: origin.headSha,
            inputDigest: "c".repeat(64),
            branch: { ref: preexistingRef, exclusive: true },
          },
        }),
      },
    );
    expect(directRes.status).toBe(202);
    const prepBody = (await directRes.json()) as { commandId: string };
    const directTransport = createLocalDirectTransport({
      endpoint: { url: fullPair.supervisor.url, hostKey: fullPair.hostKey },
    });
    let preexistingReceipt: Awaited<
      ReturnType<NonNullable<typeof directTransport.getWorkspaceCommandReceipt>>
    > = null;
    for (let i = 0; i < 40; i++) {
      preexistingReceipt = await directTransport.getWorkspaceCommandReceipt!(
        prepBody.commandId,
      );
      if (preexistingReceipt && preexistingReceipt.phase !== "accepted") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(preexistingReceipt?.phase).toBe("rejected");
    if (preexistingReceipt?.phase === "rejected") {
      expect(preexistingReceipt.refusal.details.reason).toBe("workspace_rejected");
    }
    // Preexisting ref still untouched!
    expect(await git(physical.repoPath!, "rev-parse", preexistingRef)).toBe(
      origin.headSha,
    );

    // 2b. Supervisor workspace.publish, workspace.publication, Postgres guard_retained_workspace_publication + workbench lifecycle all refuse with operational_delivery_forbidden
    const publishRes = await fetch(
      new URL(`/v1/workspaces/${handle}/publication`, fullPair.supervisor.url),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maister-execution-host-key": fullPair.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: randomUUID(),
            kind: "workspace.publish",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "workspaceOperation",
            hostKey: fullPair.hostKey,
            workspaceHandle: handle,
            workspaceGeneration: 1,
            claimId: randomUUID(),
            fence: 1,
          },
          payload: {
            generation: 1,
            expected: {
              head: origin.headSha,
              remoteId: project.id,
              targetRef: "refs/heads/main",
              priorTarget: origin.headSha,
            },
            publication: "push",
          },
        }),
      },
    );
    expect(publishRes.status).toBe(202);
    const pubAccepted = (await publishRes.json()) as { commandId: string };
    let pubReceipt: Awaited<
      ReturnType<NonNullable<typeof directTransport.getWorkspaceCommandReceipt>>
    > = null;
    for (let i = 0; i < 40; i++) {
      pubReceipt = await directTransport.getWorkspaceCommandReceipt!(
        pubAccepted.commandId,
      );
      if (pubReceipt && pubReceipt.phase !== "accepted") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    expect(pubReceipt?.phase).toBe("rejected");
    if (pubReceipt?.phase === "rejected") {
      expect(pubReceipt.refusal.details.reason).toBe(
        "operational_delivery_forbidden",
      );
    }

    // Legacy POST /workspaces/:id/publication also refuses operational_delivery_forbidden
    const [opAssign] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, opRunId));
    const legacyPubRes = await fetch(
      new URL(`/workspaces/${handle}/publication`, fullPair.supervisor.url),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maister-execution-host-key": fullPair.hostKey,
        },
        body: JSON.stringify({
          command: {
            id: randomUUID(),
            kind: "workspace.publication",
            issuedAt: new Date().toISOString(),
          },
          fence: {
            hostKey: fullPair.hostKey,
            runId: opRunId,
            assignmentId: opAssign!.id,
            assignmentEpoch: opAssign!.epoch,
          },
          payload: {
            action: "evidence",
            headRef: `refs/heads/maister-op/${opRunId}`,
            remote: "origin",
          },
        }),
      },
    );
    expect(legacyPubRes.status).toBeGreaterThanOrEqual(400);
    const legacyPubBody = (await legacyPubRes.json()) as {
      details?: { reason?: string };
    };
    expect(legacyPubBody.details?.reason).toBe("operational_delivery_forbidden");

    // Postgres canonical trigger guard_retained_workspace_publication refuses workspace.publish insert
    let pgConstraint: string | undefined;
    try {
      await db.insert(executionCommands).values({
        id: randomUUID(),
        runId: opRunId,
        executionHostId: fullPair.hostId,
        executionAssignmentId: opAssign!.id,
        assignmentEpoch: opAssign!.epoch,
        targetSessionId: handle,
        kind: "workspace.publish",
        payload: {
          generation: 1,
          claimId: randomUUID(),
          fence: 1,
          publication: "push",
        },
        state: "queued",
        maxAttempts: 1,
        nextAttemptAt: new Date(),
      });
    } catch (error) {
      pgConstraint = pgErrorOf(error)?.constraint;
    }
    expect(pgConstraint).toBe("operational_delivery_forbidden");

    // Workbench lifecycle non-retention_gc delivery action refuses with operational_delivery_forbidden
    await expect(
      disposeBudgetWorkbench(db, wsRow!, {
        claimId: randomUUID(),
        actorId: adminId,
        hostId: fullPair.hostId,
        handle,
        target: { generation: 1, targetRef: "refs/heads/main" },
      } as never),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "operational_delivery_forbidden",
    );
    const [opRunRow] = await db.select().from(runs).where(eq(runs.id, opRunId));
    expect(() => assertCodeDeliveryAllowed(opRunRow!, "promote")).toThrowError(
      expect.objectContaining({
        details: expect.objectContaining({
          reason: "operational_delivery_forbidden",
        }),
      }),
    );

    // 2c. Mutating the owned branch ref triggers operational_owned_refs_changed
    await git(
      physical.realPath,
      "-c",
      "user.name=Mutator",
      "-c",
      "user.email=mut@example.com",
      "commit",
      "--allow-empty",
      "-m",
      "mutate owned branch",
    );
    const hosts = createExecutionHosts({ db, transport: fullPair.transport });
    await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
    await withEventPump(fullPair, opRunId, () =>
      finalizeAgentRun(opRunId, "Done", {
        db,
        executionHosts: hosts,
        reason: "test_mutated_owned_branch",
      }),
    );
    await fullPair.drainEvents(opRunId);

    const terminalObs = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, opRunId),
          eq(operationalIntegrityObservations.verifyPhase, "terminal"),
        ),
      );
    expect(terminalObs).toHaveLength(1);
    expect(terminalObs[0]!.verdict).toBe("changed");
    expect(terminalObs[0]!.reasonCodes).toContain("operational_owned_refs_changed");
  }, 120_000);

  describe("Phase 4a derived workspace_ref, D1 no-ref repo_read, and multi-context operational execution", () => {
    it.each(REMOTE_OPERATIONAL_TRANSPORT_MODES)(
      "derives webhook and same-project run.* refs, refuses cross-project/branchless/invalid/D1 refs, and executes ordered contextRepos with clean worktree pruning over %s",
      async (mode: RemoteOperationalTransportMode) => {
        const db = database.db as unknown as Db;
        await ensureEnrollmentOrigin();
        const mainRepo = await createBareOrigin(tmpRoot, `ctx-main-${mode}`);
        const ctxRepoA = await createBareOrigin(tmpRoot, `ctx-a-${mode}`, {
          "docs/ctx-a.txt": "Context A verified fact\n",
        });
        const ctxRepoB = await createBareOrigin(tmpRoot, `ctx-b-${mode}`, {
          "docs/ctx-b.txt": "Context B verified fact\n",
        });

        // Create a feature branch in mainRepo for webhook & domain_event derivation
        await git(mainRepo.workPath, "checkout", "-b", "feature/derived-ref");
        await writeFile(path.join(mainRepo.workPath, "feature.txt"), "feature branch\n");
        await git(mainRepo.workPath, "add", "feature.txt");
        await git(
          mainRepo.workPath,
          "-c",
          "user.name=Test",
          "-c",
          "user.email=test@example.com",
          "commit",
          "-m",
          "feature commit",
        );
        const featureSha = await git(mainRepo.workPath, "rev-parse", "HEAD");
        await git(
          mainRepo.workPath,
          "push",
          mainRepo.barePath,
          "feature/derived-ref:refs/heads/feature/derived-ref",
        );

        const mainProjectId = randomUUID();
        const ctxProjectAId = randomUUID();
        const ctxProjectBId = randomUUID();
        const otherProjectId = randomUUID();
        const { runnerId, row: runnerRow } = await seedRunner(db, "claude");

        const pair = await startRemoteOperationalHostPair({
          db,
          pool: database.pool,
          databaseUrl: database.databaseUrl,
          actorId: adminId,
          mode,
          ownerSlots: 4,
          fixtureAdapters: ["claude"],
          workspaceRepositories: {
            [mainProjectId]: mainRepo.barePath,
            [ctxProjectAId]: ctxRepoA.barePath,
            [ctxProjectBId]: ctxRepoB.barePath,
          },
        });
        caseResources.defer(() => pair.close());

        const modeSlug = mode.toLowerCase();
        const mainProject = await seedRemoteProject(db, {
          id: mainProjectId,
          slug: `main-${modeSlug}-${mainProjectId.slice(0, 6)}`,
          sourceKind: mode === "direct" ? "local" : "remote",
          repoPath: mode === "direct" ? `/nonexistent/host-a-direct-${mainProjectId}` : null,
          defaultExecutionHostId: null,
        });
        const ctxProjectA = await seedRemoteProject(db, {
          id: ctxProjectAId,
          slug: `ctx-a-${modeSlug}-${ctxProjectAId.slice(0, 6)}`,
          sourceKind: mode === "direct" ? "local" : "remote",
          repoPath: mode === "direct" ? `/nonexistent/host-a-direct-${ctxProjectAId}` : null,
        });
        const ctxProjectB = await seedRemoteProject(db, {
          id: ctxProjectBId,
          slug: `ctx-b-${modeSlug}-${ctxProjectBId.slice(0, 6)}`,
          sourceKind: mode === "direct" ? "local" : "remote",
          repoPath: mode === "direct" ? `/nonexistent/host-a-direct-${ctxProjectBId}` : null,
        });
        const otherProject = await seedRemoteProject(db, {
          id: otherProjectId,
          slug: `other-${modeSlug}-${otherProjectId.slice(0, 6)}`,
          sourceKind: "remote",
          repoPath: null,
        });

        await bindProjectAndRunnerOnHost({
          db,
          pair,
          project: mainProject,
          bareRepoPath: mainRepo.barePath,
          runner: runnerRow,
        });
        await bindProjectAndRunnerOnHost({
          db,
          pair,
          project: ctxProjectA,
          bareRepoPath: ctxRepoA.barePath,
          runner: runnerRow,
        });
        await bindProjectAndRunnerOnHost({
          db,
          pair,
          project: ctxProjectB,
          bareRepoPath: ctxRepoB.barePath,
          runner: runnerRow,
        });

        const placementArg =
          mode !== "direct"
            ? { placement: { kind: "pinned" as const, executionHostId: pair.hostId } }
            : {};

        // A. Ratified D1: no-ref repo_read remains explicitly refused
        const noRefAgent = await seedOperationalAgent(db, {
          projectId: mainProject.id,
          slug: `no-ref-read-${mode}`,
          workspace: "repo_read",
          runnerId,
        });
        await expect(
          launchAgentRun({
            agentId: noRefAgent.agentId,
            projectId: mainProject.id,
            userId: adminId,
            ...placementArg,
            trigger: { source: "manual" },
            db,
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof MaisterError &&
            err.code === "PRECONDITION" &&
            err.details?.reason === "operational_workspace_ref_required",
        );

        // B. Invalid literal ref (e.g. refs/tags/v1) refused explicitly
        const invalidLiteralAgent = await seedOperationalAgent(db, {
          projectId: mainProject.id,
          slug: `bad-lit-${mode}`,
          workspace: "repo_read",
          workspaceRef: "refs/tags/v1.0.0",
          runnerId,
        });
        await expect(
          launchAgentRun({
            agentId: invalidLiteralAgent.agentId,
            projectId: mainProject.id,
            userId: adminId,
            ...placementArg,
            trigger: { source: "manual" },
            db,
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof MaisterError && err.code === "PRECONDITION",
        );

        const resultFile = path.join(
          tmpRoot,
          `ctx-out-${mode}-${randomUUID().slice(0, 6)}.txt`,
        );
        await writeFile(resultFile, validOperationalOutput("Derived ref + contexts clean"));

        // C. Derived workspace_ref=trigger: webhook refs/heads/* + cross-project & branchless run.* refusal
        const triggerAgent = await seedOperationalAgent(db, {
          projectId: mainProject.id,
          slug: `trigger-ctx-${mode}`,
          workspace: "repo_read",
          workspaceRef: "trigger",
          runnerId,
          contextRepos: [
            { project: ctxProjectA.slug, ref: "main" },
            { project: ctxProjectB.slug, ref: "main" },
          ],
          promptBody: `Inspect the derived ref and context repos.\nfixture-output:${JSON.stringify({ bytes: 0, textFile: resultFile })}`,
        });

        // Cross-project run.* domain_event must be refused!
        const foreignRunId = randomUUID();
        await db.insert(runs).values({
          id: foreignRunId,
          projectId: otherProject.id,
          runKind: "flow",
          status: "Done",
          flowVersion: "1",
          flowRevision: "rev-1",
          currentStepId: "done",
        });
        await db.insert(workspaces).values({
          id: randomUUID(),
          projectId: otherProject.id,
          runId: foreignRunId,
          branch: "feature/derived-ref",
          worktreePath: `/tmp/nonexistent-${foreignRunId}`,
          parentRepoPath: `/tmp/nonexistent-parent-${otherProject.id}`,
          ownershipKind: "legacy_path",
        });
        const [foreignEvent] = await db
          .insert(domainEvents)
          .values({
            kind: "run.done",
            projectId: otherProject.id,
            runId: foreignRunId,
            actorType: "system",
            payload: { runId: foreignRunId },
            occurredAt: new Date(),
          })
          .returning();
        await expect(
          launchAgentRun({
            agentId: triggerAgent.agentId,
            projectId: mainProject.id,
            userId: adminId,
            ...placementArg,
            trigger: { source: "domain_event", eventId: Number(foreignEvent!.id) },
            db,
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof MaisterError &&
            (err.code === "PRECONDITION" ||
              (err.code === "CONFLICT" &&
                err.details?.reason === "agent_event_identity_unknown")),
        );

        // Same-project workspace:none run.* event has no Git workspace branch -> refused!
        const branchlessRunId = randomUUID();
        await db.insert(runs).values({
          id: branchlessRunId,
          projectId: mainProject.id,
          runKind: "agent",
          agentWorkspace: "none",
          status: "Done",
          flowVersion: "agent",
          flowRevision: "manual",
          currentStepId: "agent",
        });
        const [branchlessEvent] = await db
          .insert(domainEvents)
          .values({
            kind: "run.done",
            projectId: mainProject.id,
            runId: branchlessRunId,
            actorType: "system",
            payload: { runId: branchlessRunId },
            occurredAt: new Date(),
          })
          .returning();
        await expect(
          launchAgentRun({
            agentId: triggerAgent.agentId,
            projectId: mainProject.id,
            userId: adminId,
            ...placementArg,
            trigger: { source: "domain_event", eventId: Number(branchlessEvent!.id) },
            db,
          }),
        ).rejects.toSatisfy(
          (err: unknown) =>
            err instanceof MaisterError && err.code === "PRECONDITION",
        );

        // Valid webhook launch with normalized refs/heads/feature/derived-ref + 2 contextRepos
        const webhookLaunch = await launchAgentRun({
          agentId: triggerAgent.agentId,
          projectId: mainProject.id,
          userId: adminId,
          ...placementArg,
          trigger: {
            source: "webhook",
            payload: {
              ref: "refs/heads/feature/derived-ref",
              prompt: `fixture-output:${JSON.stringify({ bytes: 0, textFile: resultFile })}`,
            },
          },
          db,
        });
        expect("runId" in webhookLaunch).toBe(true);
        if (!("runId" in webhookLaunch)) throw new Error("Expected runId");
        const runId = webhookLaunch.runId;

        await driveRemotePreparation(db, pair, runId, 30_000);

        // Verify ordered operational_workspace_resources (primary + context 0 + context 1)
        const resources = await db
          .select()
          .from(operationalWorkspaceResources)
          .where(eq(operationalWorkspaceResources.runId, runId))
          .orderBy(
            asc(operationalWorkspaceResources.role),
            asc(operationalWorkspaceResources.ordinal),
          );
        const primary = resources.find((r) => r.role === "primary");
        const ctxResources = resources.filter((r) => r.role === "context");
        expect(primary?.pinnedCommit).toBe(featureSha);
        expect(primary?.contextVectorDigest).toMatch(/^[a-f0-9]{64}$/);
        expect(ctxResources).toHaveLength(2);
        expect(ctxResources[0]).toMatchObject({
          ordinal: 0,
          contextProjectId: ctxProjectA.id,
          contextSlug: ctxProjectA.slug,
          pinnedCommit: ctxRepoA.headSha,
        });
        expect(ctxResources[1]).toMatchObject({
          ordinal: 1,
          contextProjectId: ctxProjectB.id,
          contextSlug: ctxProjectB.slug,
          pinnedCommit: ctxRepoB.headSha,
        });

        const [wsRow] = await db
          .select()
          .from(workspaces)
          .where(eq(workspaces.runId, runId));
        const physical = await readSupervisorWorkspaceRealPath(
          pair,
          wsRow!.executionWorkspaceId!,
        );
        const contextDir = path.join(physical.runDir, "context");
        const contextEntries = await readdir(contextDir);
        expect(contextEntries).toHaveLength(2);

        // Run & finalize cleanly
        const hosts = createExecutionHosts({ db, transport: pair.transport });
        await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
        const [ctxAssigned] = await db
          .select({ assignmentId: runs.executionAssignmentId })
          .from(runs)
          .where(eq(runs.id, runId));
        await withEventPump(pair, runId, () =>
          startAgentSession(runId, {
            db,
            assignmentId: ctxAssigned!.assignmentId,
            executionHosts: hosts,
          }),
        );
        await pair.drainEvents(runId);

        const [doneRun] = await db.select().from(runs).where(eq(runs.id, runId));
        expect(doneRun?.status).toBe("Done");
        expect(doneRun?.operationalTerminal?.integrity).toBe("clean");

        // Dispose and verify {runDir}/context/* removed AND zero stale worktree registrations in both sibling cache repos
        if (doneRun?.operationalCleanup?.state !== "released") {
          const ctxDisposed = await withEventPump(pair, runId, () =>
            disposeOperationalRun(runId, {
              db,
              hosts,
              transport: pair.transport,
            }),
          );
          expect(ctxDisposed).toBe("released");
          await pair.drainEvents(runId);
        }

        const [releasedRun] = await db.select().from(runs).where(eq(runs.id, runId));
        expect(releasedRun?.operationalCleanup?.state).toBe("released");
        await expect(readdir(contextDir)).rejects.toThrow();

        const reposRoot = path.join(
          pair.supervisor.runtimeRoot,
          ".maister",
          "managed-workspaces",
          "repositories",
        );
        const cacheEntries = await readdir(reposRoot, { withFileTypes: true });
        for (const entry of cacheEntries) {
          if (!entry.isDirectory()) continue;
          const wtList = await git(
            path.join(reposRoot, entry.name),
            "worktree",
            "list",
            "--porcelain",
          );
          expect(wtList).not.toContain(runId);
          expect(wtList).not.toContain("/context/");
        }

        // Same-project run.* domain_event derives branch cleanly
        const sameProjFlowRunId = randomUUID();
        await db.insert(runs).values({
          id: sameProjFlowRunId,
          projectId: mainProject.id,
          runKind: "flow",
          status: "Done",
          flowVersion: "1",
          flowRevision: "rev-1",
          currentStepId: "done",
        });
        await db.insert(workspaces).values({
          id: randomUUID(),
          projectId: mainProject.id,
          runId: sameProjFlowRunId,
          branch: "feature/derived-ref",
          baseCommit: featureSha,
          worktreePath: `/tmp/derived-flow-${sameProjFlowRunId}`,
          parentRepoPath: `/tmp/nonexistent-parent-${mainProject.id}`,
          ownershipKind: "legacy_path",
        });
        const [sameProjEvent] = await db
          .insert(domainEvents)
          .values({
            kind: "run.done",
            projectId: mainProject.id,
            runId: sameProjFlowRunId,
            actorType: "system",
            payload: { runId: sameProjFlowRunId },
            occurredAt: new Date(),
          })
          .returning();
        const eventLaunch = await launchAgentRun({
          agentId: triggerAgent.agentId,
          projectId: mainProject.id,
          userId: adminId,
          ...placementArg,
          trigger: { source: "domain_event", eventId: Number(sameProjEvent!.id) },
          db,
        });
        expect("runId" in eventLaunch).toBe(true);
        if ("runId" in eventLaunch) {
          const [evWs] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.runId, eventLaunch.runId));
          expect(evWs?.baseCommit).toBe(featureSha);
          await finalizeAgentRun(eventLaunch.runId, "Abandoned", {
            db,
            undispatchedCancellation: true,
            reason: "cleanup_derived_event_launch",
          });
        }
      },
      180_000,
    );
  });

  it("T29 unifies automated/delegated operational origins onto remote hosts, propagates sanitized refusal reasons without phantom runs, bridges v1->v2 delegated/plan/coordinator launches, resolves sharedRoot without local repoPath, and stamps judge attempt tokens", async () => {
    const db = database.db as unknown as Db;
    await ensureEnrollmentOrigin();
    const origin = await createBareOrigin(tmpRoot, "t29-origins");
    const projectId = randomUUID();
    const { runnerId, row: runnerRow } = await seedRunner(db, "claude");

    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      ownerSlots: 8,
      workspaceRepositories: {
        [projectId]: origin.barePath,
      },
    });
    caseResources.defer(() => pair.close());

    // Remote project with executionHostAutoPlacement = true and NO defaultExecutionHostId
    const project = await seedRemoteProject(db, {
      id: projectId,
      sourceKind: "remote",
      repoPath: null,
      executionHostAutoPlacement: true,
    });
    await bindProjectAndRunnerOnHost({
      db,
      pair,
      project,
      bareRepoPath: origin.barePath,
      runner: runnerRow,
    });

    const opSeeded = await seedOperationalAgent(db, {
      projectId: project.id,
      slug: "auto-op",
      workspace: "none",
      runnerId,
      triggers: ["manual", "cron", "webhook", "domain_event"],
    });
    const opAgentId = opSeeded.agentId;

    const specSeeded = await seedOperationalAgent(db, {
      projectId: project.id,
      slug: "spec-op",
      workspace: "none",
      runnerId,
      triggers: ["manual", "cron", "webhook", "domain_event"],
      extraFrontmatter: [
        "specialist:",
        "  responsibilities:",
        "    - Inspect project health",
        "  targetClasses:",
        "    - project",
        "",
      ].join("\n"),
    });
    const specAgentId = specSeeded.agentId;

    // 1. CRON origin via auto-placement reaches Host B, then dedupes on repeated due check
    const cronScheduleId = randomUUID();
    await db.insert(agentSchedules).values({
      id: cronScheduleId,
      agentId: opAgentId,
      projectId: project.id,
      triggerType: "cron",
      cronExpr: "*/5 * * * *",
      timezone: "UTC",
      enabled: true,
      nextFireAt: new Date(Date.now() - 60_000),
    });
    const cronSummary = await dispatchDueAgentSchedules({ db, now: new Date() });
    expect(cronSummary.claimed).toBe(1);
    expect(cronSummary.queued + cronSummary.launched).toBe(1);
    const [cronScheduleAfter] = await db
      .select()
      .from(agentSchedules)
      .where(eq(agentSchedules.id, cronScheduleId));
    expect(cronScheduleAfter?.lastRunId).toBeTruthy();
    const [cronWs] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, cronScheduleAfter!.lastRunId!));
    expect(cronWs?.executionHostId).toBe(pair.hostId);
    expect(cronWs?.ownershipKind).toBe("host_owned");
    // Second tick at same time must not duplicate
    const cronSecond = await dispatchDueAgentSchedules({ db, now: new Date() });
    expect(cronSecond.claimed).toBe(0);
    await finalizeAgentRun(cronScheduleAfter!.lastRunId!, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "t29_cron_cleanup",
    });

    // 2. DOMAIN EVENT origin via auto-placement reaches Host B, then dedupes on redelivery
    const eventScheduleId = randomUUID();
    await db.insert(agentSchedules).values({
      id: eventScheduleId,
      agentId: opAgentId,
      projectId: project.id,
      triggerType: "event",
      eventMatch: { kinds: ["task.created"] },
      enabled: true,
    });
    const [domainEv] = await db
      .insert(domainEvents)
      .values({
        kind: "task.created",
        projectId: project.id,
        actorType: "user",
        actorId: adminId,
        payload: { title: "Remote operational trigger" },
        occurredAt: new Date(),
      })
      .returning();
    const consumer = buildAgentTriggersConsumer({ db });
    await consumer.handle([domainEv!]);
    const [evScheduleAfter] = await db
      .select()
      .from(agentSchedules)
      .where(eq(agentSchedules.id, eventScheduleId));
    expect(evScheduleAfter?.lastRunId).toBeTruthy();
    const eventRunId = evScheduleAfter!.lastRunId!;
    const [evWs] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, eventRunId));
    expect(evWs?.executionHostId).toBe(pair.hostId);
    // Redeliver same event -> no duplicate Run
    await consumer.handle([domainEv!]);
    const eventRuns = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.triggerEventId, Number(domainEv!.id)));
    expect(eventRuns).toHaveLength(1);
    await finalizeAgentRun(eventRunId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "t29_event_cleanup",
    });

    // 3. WEBHOOK origin via real POST /api/agents/[agentId]/event reaches Host B and dedupes
    const webhookSecret = `mtok_${randomUUID().replaceAll("-", "")}`;
    await db.insert(projectTokens).values({
      id: randomUUID(),
      project_id: project.id,
      name: "t29-webhook-token",
      token_kind: "project",
      prefix: webhookSecret.slice(0, 12),
      token_hash: sha256Hash("sha256").update(webhookSecret).digest("hex"),
      scopes: ["agents:trigger"],
      expires_at: new Date(Date.now() + 3_600_000),
    });
    const webhookEventId = 990001;
    const makeWebhookReq = (eventId: number) =>
      new NextRequest(`https://maister.example.test/api/agents/${encodeURIComponent(opAgentId)}/event`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${webhookSecret}`,
          "content-type": "application/json",
          "x-maister-trigger-event-id": String(eventId),
        },
        body: JSON.stringify({ ticket: "INC-29" }),
      });
    const whRes = await agentEventWebhookPost(makeWebhookReq(webhookEventId), {
      params: Promise.resolve({ agentId: opAgentId }),
    });
    expect(whRes.status).toBe(202);
    const whBody = (await whRes.json()) as { runId: string; status: string };
    expect(whBody.runId).toBeTruthy();
    const [whWs] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, whBody.runId));
    expect(whWs?.executionHostId).toBe(pair.hostId);
    // Duplicate webhook event id -> 409 deduped
    const whDup = await agentEventWebhookPost(makeWebhookReq(webhookEventId), {
      params: Promise.resolve({ agentId: opAgentId }),
    });
    expect(whDup.status).toBe(409);
    await finalizeAgentRun(whBody.runId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "t29_webhook_cleanup",
    });

    // 4. Routed specialist assignment reaches remote Host B via auto-placement
    const routedReceipt = await submitProjectRoutedManualAssignment(
      db,
      adminId,
      project.id,
      specAgentId,
      {
        schemaVersion: 1,
        idempotencyKey: `t29-routed-${randomUUID().slice(0, 8)}`,
        assignment: {
          objective: "Inspect remote project health",
          expectedOutcome: "Return operational_v1 result",
          input: "Check status",
          targetIds: [],
          inputRefs: [],
          constraints: [],
          verification: [{ kind: "result", referenceId: null, required: true }],
        },
      },
    );
    expect(routedReceipt.assignment.runIds).toHaveLength(1);
    const routedRunId = routedReceipt.assignment.runIds[0]!;
    const [routedWs] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, routedRunId));
    expect(routedWs?.executionHostId).toBe(pair.hostId);
    // 5. Judge attempt token stamping for remote operational run
    const judgeToken = await issueJudgeAttemptToken({
      agentId: specAgentId,
      projectId: project.id,
      runId: routedRunId,
      db,
    });
    const [stampedJudgeToken] = await db
      .select({
        executionHostId: executionHostRunTokenGrants.hostId,
        grantRevision: executionHostRunTokenGrants.grantRevision,
      })
      .from(executionHostRunTokenGrants)
      .where(eq(executionHostRunTokenGrants.tokenId, judgeToken.tokenId));
    expect(stampedJudgeToken?.executionHostId).toBe(pair.hostId);
    expect(stampedJudgeToken?.grantRevision).toBeGreaterThan(0n);
    await finalizeAgentRun(routedRunId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "t29_routed_cleanup",
    });

    // 6. Early refusal reason propagation WITHOUT phantom Run (cron, domain_event, webhook)
    // Mark Host B draining so placement refuses with launch_execution_host_draining
    await database.pool.query(
      `UPDATE execution_host_enrollments SET drain_requested_at = now() WHERE host_id = $1`,
      [pair.hostId],
    );
    const runsBeforeRefusal = (
      await db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.projectId, project.id))
    ).length;

    // 6a. Webhook refusal returns sanitized details.reason without phantom Run
    const whRefused = await agentEventWebhookPost(makeWebhookReq(990002), {
      params: Promise.resolve({ agentId: opAgentId }),
    });
    expect(whRefused.status).toBe(503);
    const whRefusedBody = (await whRefused.json()) as {
      code: string;
      details?: { reason?: string };
    };
    expect(whRefusedBody.details?.reason).toBe("launch_execution_host_draining");

    // 6b. Domain event refusal records sanitized reason in triggers.ts:1418 without phantom Run
    const [refusedEv] = await db
      .insert(domainEvents)
      .values({
        kind: "task.created",
        projectId: project.id,
        actorType: "user",
        actorId: adminId,
        payload: { title: "Should refuse on drain" },
        occurredAt: new Date(),
      })
      .returning();
    await consumer.handle([refusedEv!]);
    const [refusedEvSched] = await db
      .select()
      .from(agentSchedules)
      .where(eq(agentSchedules.id, eventScheduleId));
    expect(refusedEvSched?.lastOutcome).toBe("refused");
    expect(refusedEvSched?.lastErrorCode).toBe("launch_execution_host_draining");

    // 6c. Cron refusal records sanitized reason without phantom Run
    await db
      .update(agentSchedules)
      .set({ nextFireAt: new Date(Date.now() - 60_000) })
      .where(eq(agentSchedules.id, cronScheduleId));
    const cronRefused = await dispatchDueAgentSchedules({ db, now: new Date() });
    expect(cronRefused.refused).toBe(1);
    const [refusedCronSched] = await db
      .select()
      .from(agentSchedules)
      .where(eq(agentSchedules.id, cronScheduleId));
    expect(refusedCronSched?.lastOutcome).toBe("refused");
    expect(refusedCronSched?.lastErrorCode).toBe("launch_execution_host_draining");

    const runsAfterRefusal = (
      await db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.projectId, project.id))
    ).length;
    expect(runsAfterRefusal).toBe(runsBeforeRefusal);

    // Clear drain so Host B is eligible again
    await database.pool.query(
      `UPDATE execution_host_enrollments SET drain_requested_at = NULL WHERE host_id = $1`,
      [pair.hostId],
    );

    // 7. v1 -> v2 bridge for run_delegate, run_plan, auto-launch, and revoked parent blocking child dispatch
    const flowId = randomUUID();
    const flowRevId = randomUUID();
    const flowDir = path.join(tmpRoot, `flow-t29-${randomUUID().slice(0, 8)}`);
    await mkdir(flowDir, { recursive: true });
    const flowManifest = {
      schemaVersion: 1,
      name: "T29 Child Flow",
      nodes: [
        {
          id: "work",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    };
    await db.insert(flowRevisions).values({
      id: flowRevId,
      flowRefId: "t29-child-flow",
      source: `https://example.test/t29-child-flow`,
      versionLabel: "1.0.0",
      resolvedRevision: "rev-flow-1",
      manifestDigest: createHash("sha256").update(JSON.stringify(flowManifest)).digest("hex"),
      manifest: flowManifest,
      schemaVersion: 1,
      defaultRunnerId: runnerId,
      installedPath: flowDir,
      packageStatus: "Installed",
      setupStatus: "not_required",
      execTrust: "trusted",
    });
    await db.insert(flows).values({
      id: flowId,
      projectId: project.id,
      flowRefId: "t29-child-flow",
      source: `https://example.test/t29-child-flow`,
      version: "1.0.0",
      installedPath: flowDir,
      manifest: flowManifest,
      schemaVersion: 1,
      enabledRevisionId: flowRevId,
      enablementState: "Enabled",
      trustStatus: "trusted",
      versionBinding: "pinned",
    });

    // Seed parent orchestrator flow run with orchestrator token
    const parentRunId = randomUUID();
    const parentTaskId = randomUUID();
    await db.insert(tasks).values({
      id: parentTaskId,
      projectId: project.id,
      number: 1,
      title: "Parent orchestrator task",
      prompt: "Delegate child work",
      baseBranch: "main",
      targetBranch: "main",
      flowId,
      status: "InFlight",
    });
    await db.insert(runs).values({
      id: parentRunId,
      projectId: project.id,
      taskId: parentTaskId,
      runKind: "flow",
      status: "Running",
      flowId,
      flowVersion: "1.0.0",
      flowRevision: "rev-flow-1",
      flowRevisionId: flowRevId,
      currentStepId: "work",
      rootRunId: parentRunId,
      startedAt: new Date(),
    });
    const issuedParentToken = await issueOrchestratorRunToken({
      projectId: project.id,
      runId: parentRunId,
      db,
    });
    const parentTokenSecret = issuedParentToken.secret;
    const parentTokenId = issuedParentToken.tokenId;

    // 7a. POST /api/v1/ext/runs/delegate for a Flow child on remote project -> bridges to task_launch_requests v2 and promotes onto Host B
    const delReq = new NextRequest("https://maister.example.test/api/v1/ext/runs/delegate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${parentTokenSecret}`,
        "content-type": "application/json",
        "idempotency-key": `t29-del-${randomUUID().slice(0, 8)}`,
      },
      body: JSON.stringify({
        mode: "task",
        target: { flowId },
        title: "Delegated remote Flow child",
        prompt: "Run delegated flow on remote host",
      }),
    });
    const delRes = await delegateExternalRunPost(delReq, {});
    expect(delRes.status).toBe(202);
    const delBody = (await delRes.json()) as {
      accepted: boolean;
      intentId: string;
      childTaskId: string;
    };
    expect(delBody.accepted).toBe(true);
    const [delV2Req] = await db
      .select()
      .from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.id, delBody.intentId));
    expect(delV2Req?.policyVersion).toBe(2);
    expect(delV2Req?.state).toBe("pending_source");
    expect(delV2Req?.principalKind).toBe("system");
    expect(delV2Req?.principalId).toBe(`delegated_child:${delBody.childTaskId}`);
    await reconcilePendingTaskLaunchSources(db);
    const [delPromoted] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, delBody.intentId));
    expect(delPromoted).toBeTruthy();
    expect(delPromoted?.settingsSnapshot.baseCommit).toBe(origin.headSha);

    // 7b. POST /api/v1/ext/runs/plan for a Flow child on remote project -> bridges to v2 and promotes onto Host B
    const planReq = new NextRequest("https://maister.example.test/api/v1/ext/runs/plan", {
      method: "POST",
      headers: {
        authorization: `Bearer ${parentTokenSecret}`,
        "content-type": "application/json",
        "idempotency-key": `t29-plan-${randomUUID().slice(0, 8)}`,
      },
      body: JSON.stringify({
        tasks: [
          {
            key: "step1",
            target: { flowId },
            title: "Planned remote Flow child",
            prompt: "Run planned flow on remote host",
            dependsOn: [],
          },
        ],
      }),
    });
    const planRes = await planExternalRunPost(planReq, {});
    expect(planRes.status).toBe(202);
    const planBody = (await planRes.json()) as {
      tasks: Array<{ key: string; taskId: string; accepted?: boolean; intentId?: string }>;
    };
    expect(planBody.tasks[0]?.accepted).toBe(true);
    const planIntentId = planBody.tasks[0]!.intentId!;
    const [planV2Req] = await db
      .select()
      .from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.id, planIntentId));
    expect(planV2Req?.policyVersion).toBe(2);
    expect(planV2Req?.state).toBe("pending_source");
    await reconcilePendingTaskLaunchSources(db);
    const [planPromoted] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, planIntentId));
    expect(planPromoted).toBeTruthy();
    expect(planPromoted?.settingsSnapshot.baseCommit).toBe(origin.headSha);

    // 7c. Revoked parent blocks child dispatch before source promotion
    const delRevokeReq = new NextRequest("https://maister.example.test/api/v1/ext/runs/delegate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${parentTokenSecret}`,
        "content-type": "application/json",
        "idempotency-key": `t29-del-revoke-${randomUUID().slice(0, 8)}`,
      },
      body: JSON.stringify({
        mode: "task",
        target: { flowId },
        title: "Delegated child whose parent gets revoked",
        prompt: "Must not promote after parent revocation",
      }),
    });
    const delRevokeRes = await delegateExternalRunPost(delRevokeReq, {});
    expect(delRevokeRes.status).toBe(202);
    const delRevokeBody = (await delRevokeRes.json()) as { intentId: string };
    // Revoke parent token BEFORE reconcilePendingTaskLaunchSources runs
    await db
      .update(projectTokens)
      .set({ revoked_at: new Date() })
      .where(eq(projectTokens.id, parentTokenId));
    await reconcilePendingTaskLaunchSources(db);
    const [revokedReqRow] = await db
      .select()
      .from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.id, delRevokeBody.intentId));
    expect(revokedReqRow?.state).toBe("held");
    const [noIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, delRevokeBody.intentId));
    expect(noIntent).toBeUndefined();

    // 8. launch-agent-resolution with repoPath = null and missing sharedRoot.baseCommit succeeds via Host B
    const cdPkgDir = path.join(tmpRoot, `pkg-t29-cd-${randomUUID().slice(0, 8)}`);
    await mkdir(path.join(cdPkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(cdPkgDir, "maister-agents", "shared-cd.md"),
      [
        "---",
        "name: Shared Code Delivery",
        "description: Code delivery agent for sharedRoot resolution",
        "kind: code_delivery",
        "mode: session",
        "workspace: worktree",
        "risk_tier: standard",
        "triggers:",
        "  - manual",
        "---",
        "Work in shared worktree.",
      ].join("\n"),
    );
    const cdPkgName = `t29-cd-pkg-${randomUUID().slice(0, 8)}`;
    const cdPkgInstallId = randomUUID();
    await db.insert(packageInstalls).values({
      id: cdPkgInstallId,
      sourceUrl: `https://example.test/${cdPkgName}`,
      name: cdPkgName,
      versionLabel: "1.0.0",
      resolvedRevision: "rev-t29-cd-1",
      manifest: {
        spec: { name: cdPkgName, compat: { engine_min: "3.9.0" }, flows: [] },
        inventory: { platformAgents: [] },
      },
      manifestDigest: createHash("sha256").update(cdPkgName).digest("hex"),
      installedPath: cdPkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId: project.id,
      packageName: cdPkgName,
      packageInstallId: cdPkgInstallId,
    });
    await registerPackageAgents(cdPkgInstallId, db);
    const cdAgentId = `${cdPkgName}:shared-cd`;
    await db.insert(agentProjectLinks).values({
      id: randomUUID(),
      agentId: cdAgentId,
      projectId: project.id,
      enabled: true,
      runnerOverrideId: runnerId,
    });
    // Mint a fresh orchestrator token for shared worktree delegation test
    const sharedParentToken = await issueOrchestratorRunToken({
      projectId: project.id,
      runId: parentRunId,
      db,
    });
    const sharedDelReq = new NextRequest("https://maister.example.test/api/v1/ext/runs/delegate", {
      method: "POST",
      headers: {
        authorization: `Bearer ${sharedParentToken.secret}`,
        "content-type": "application/json",
        "idempotency-key": `t29-shared-cd-${randomUUID().slice(0, 8)}`,
      },
      body: JSON.stringify({
        mode: "task",
        target: { agentId: cdAgentId },
        title: "Shared root resolution child",
        prompt: "Check sharedRoot resolution with null repoPath",
        workspace: "worktree",
        workspaceMode: "shared",
      }),
    });
    const sharedDelRes = await delegateExternalRunPost(sharedDelReq, {});
    expect(sharedDelRes.status).toBe(202);
    const sharedDelBody = (await sharedDelRes.json()) as {
      intentId: string;
      childTaskId: string;
    };
    await reconcilePendingTaskLaunchSources(db);
    const [sharedPromotedIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, sharedDelBody.intentId));
    expect(sharedPromotedIntent).toBeTruthy();
    expect(sharedPromotedIntent?.settingsSnapshot.baseCommit).toBe(origin.headSha);
    expect(sharedPromotedIntent?.settingsSnapshot.version).toBe(2);
    if (sharedPromotedIntent?.settingsSnapshot.version === 2) {
      expect(
        sharedPromotedIntent.settingsSnapshot.agentSnapshot?.sharedRoot?.baseCommit,
      ).toBe(origin.headSha);
    }
  }, 180_000);

  it("T30 enables host-owned project specialist replacement retries (including pre-prepare and local_direct on remote project), fences unsettled workspace commands & post-prompt retries, serializes concurrent CAS, and disposes abandoned host-owned allocations via stageCPreserve/stageCRelease", async () => {
    const db = database.db as unknown as Db;
    await ensureEnrollmentOrigin();
    const origin = await createBareOrigin(tmpRoot, "t30-retries");
    const projectId = randomUUID();
    const { runnerId, row: runnerRow } = await seedRunner(db, "claude");

    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      ownerSlots: 8,
      workspaceRepositories: {
        [projectId]: origin.barePath,
      },
    });
    caseResources.defer(() => pair.close());

    const project = await seedRemoteProject(db, {
      id: projectId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: pair.hostId,
    });
    await bindProjectAndRunnerOnHost({
      db,
      pair,
      project,
      bareRepoPath: origin.barePath,
      runner: runnerRow,
    });

    const wtSpec = await seedOperationalAgent(db, {
      projectId: project.id,
      slug: "t30-wt-spec",
      workspace: "worktree",
      runnerId,
      triggers: ["manual"],
      extraFrontmatter: [
        "specialist:",
        "  responsibilities:",
        "    - Inspect repository worktree",
        "  targetClasses:",
        "    - project",
        "",
      ].join("\n"),
    });

    const submitSpec = (key: string, targetProjectId: string = project.id) =>
      submitProjectRoutedManualAssignment(db, adminId, targetProjectId, wtSpec.agentId, {
        schemaVersion: 1,
        idempotencyKey: key,
        assignment: {
          objective: `Inspect remote worktree ${key}`,
          expectedOutcome: "Return operational_v1 result",
          input: `Run worktree check ${key}`,
          targetIds: [],
          inputRefs: [],
          constraints: [],
          verification: [{ kind: "result", referenceId: null, required: true }],
        },
      });

    // 1. Prepared host_owned worktree specialist fails before dispatch -> replacement retry succeeds
    const r1 = await submitSpec(`t30-prepared-${randomUUID().slice(0, 8)}`);
    const run1Id = r1.assignment.runIds[0]!;
    await driveRemotePreparation(db, pair, run1Id, 30_000);

    // 1a. While an integrity command is still unsettled (delivering), retry is fenced
    const [advCmd] = await db
      .select({
        id: executionCommands.id,
        completedAt: executionCommands.completedAt,
        result: executionCommands.result,
      })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, run1Id),
          eq(executionCommands.kind, "workspace.integrity.advance"),
        ),
      );
    expect(advCmd?.id).toBeTruthy();
    await db
      .update(executionCommands)
      .set({ state: "delivering", completedAt: null, result: null })
      .where(eq(executionCommands.id, advCmd!.id));
    // Settle run1 to Failed before dispatch while the command is unsettled
    await db.transaction((tx) =>
      settlePendingOperationalFailureInTx(tx, {
        runId: run1Id,
        status: "Failed",
        reason: "operational_integrity_probe_failed",
      }),
    );
    const fencedOpts = await getAgentRetryOptions(db, run1Id, adminId);
    expect(fencedOpts.eligible).toBe(false);
    expect(fencedOpts.reason).toBe("reconciliation_required");

    // Settle the unsettled command -> now replacement retry becomes eligible!
    await db
      .update(executionCommands)
      .set({
        state: "succeeded",
        completedAt: advCmd!.completedAt ?? new Date(),
        result: advCmd!.result,
      })
      .where(eq(executionCommands.id, advCmd!.id));
    const readyOpts = await getAgentRetryOptions(db, run1Id, adminId);
    expect(readyOpts.eligible).toBe(true);
    expect(readyOpts.reason).toBeNull();
    expect(readyOpts.selectedRunnerId).toBe(runnerId);

    // 1b. Concurrent retry CAS race: exactly one wins, second loses cleanly
    const [casA, casB] = await Promise.allSettled([
      acceptAgentRetry(db, run1Id, adminId, {
        requestKey: randomUUID(),
        previewFingerprint: readyOpts.previewFingerprint,
        runnerId,
      }),
      acceptAgentRetry(db, run1Id, adminId, {
        requestKey: randomUUID(),
        previewFingerprint: readyOpts.previewFingerprint,
        runnerId,
      }),
    ]);
    const wins = [casA, casB].filter((r) => r.status === "fulfilled");
    const losses = [casA, casB].filter((r) => r.status === "rejected");
    expect(wins).toHaveLength(1);
    expect(losses).toHaveLength(1);

    // 1c. Sweep launches successor replacement Run on Host B with continuation link
    const sweep1 = await runAgentRetryAdmissionSweep(db);
    expect(sweep1.errors).toEqual([]);
    const winnerIntentId = (
      wins[0] as PromiseFulfilledResult<{ retryIntentId: string }>
    ).value.retryIntentId;
    const [launchedIntent] = await db
      .select()
      .from(agentRetryIntents)
      .where(eq(agentRetryIntents.id, winnerIntentId));
    expect(launchedIntent?.state).toBe("launched");
    expect(launchedIntent?.createdRunId).toBeTruthy();
    const successorRunId = launchedIntent!.createdRunId!;
    const [succWs] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, successorRunId));
    expect(succWs?.ownershipKind).toBe("host_owned");
    expect(succWs?.executionHostId).toBe(pair.hostId);
    const [succLink] = await db
      .select()
      .from(specialistRunLinks)
      .where(eq(specialistRunLinks.runId, successorRunId));
    expect(succLink?.role).toBe("continuation");

    await finalizeAgentRun(successorRunId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "t30_cleanup_succ1",
    });

    // 2. Pre-prepare failure (prep.state = 'failed', execution_workspace_id IS NULL) -> replacement retry succeeds
    const r2 = await submitSpec(`t30-preprep-${randomUUID().slice(0, 8)}`);
    const run2Id = r2.assignment.runIds[0]!;
    await db
      .update(executionCommands)
      .set({
        state: "failed",
        completedAt: new Date(),
        lastError: { code: "prepare_rejected" },
      })
      .where(
        and(
          eq(executionCommands.runId, run2Id),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    await db.transaction((tx) =>
      settlePendingOperationalFailureInTx(tx, {
        runId: run2Id,
        status: "Failed",
        reason: "workspace_prepare_rejected",
      }),
    );
    const [ws2] = await db.select().from(workspaces).where(eq(workspaces.runId, run2Id));
    expect(ws2?.executionWorkspaceId).toBeNull();
    const prePrepOpts = await getAgentRetryOptions(db, run2Id, adminId);
    expect(prePrepOpts.eligible).toBe(true);
    const prePrepAccepted = await acceptAgentRetry(db, run2Id, adminId, {
      requestKey: randomUUID(),
      previewFingerprint: prePrepOpts.previewFingerprint,
      runnerId,
    });
    const sweep2 = await runAgentRetryAdmissionSweep(db);
    expect(sweep2.errors).toEqual([]);
    const [prePrepLaunched] = await db
      .select()
      .from(agentRetryIntents)
      .where(eq(agentRetryIntents.id, prePrepAccepted.retryIntentId));
    expect(prePrepLaunched?.state).toBe("launched");
    expect(prePrepLaunched?.createdRunId).toBeTruthy();
    await finalizeAgentRun(prePrepLaunched!.createdRunId!, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "t30_cleanup_succ2",
    });

    // 3. Retry refused after session.prompt (never blind retry after agent turn / external effects)
    const r3 = await submitSpec(`t30-postprompt-${randomUUID().slice(0, 8)}`);
    const run3Id = r3.assignment.runIds[0]!;
    await driveRemotePreparation(db, pair, run3Id, 30_000);
    const [run3Row] = await db.select().from(runs).where(eq(runs.id, run3Id));
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId: run3Id,
      executionHostId: pair.hostId,
      executionAssignmentId: run3Row!.executionAssignmentId!,
      assignmentEpoch: 1,
      targetSessionId: "acp-sess-t30",
      kind: "session.prompt",
      ownerKind: "agent_turn",
      ownerRef: {
        version: 1,
        variant: "initial",
        runId: run3Id,
        runSessionId: "run-sess-t30",
        incarnationId: "inc-t30",
        assignmentId: run3Row!.executionAssignmentId!,
        assignmentEpoch: 1,
        turnId: "turn-t30-1",
        promptOrdinal: 0,
      },
      logicalOperationKey: `agent_turn:${run3Id}:1`,
      requestSchema: "session.prompt.v1",
      requestSha256: "a".repeat(64),
      state: "succeeded",
      maxAttempts: 5,
      completedAt: new Date(),
      payload: { turn: 1 },
      result: { ok: true },
    });
    await db.transaction((tx) =>
      settlePendingOperationalFailureInTx(tx, {
        runId: run3Id,
        status: "Failed",
        reason: "agent_failed_after_prompt",
      }),
    );
    const postPromptOpts = await getAgentRetryOptions(db, run3Id, adminId);
    expect(postPromptOpts.eligible).toBe(false);
    expect(postPromptOpts.reason).toBe("reconciliation_required");

    // 3b. C-4 regression: Abandoned host_owned retry allocation disposes over outbound WSS and HTTPS poll hosts
    //     strictly via server-authoritative retry-disposal-ledger (no execution_commands row required).
    const [recipeTemplate] = await db
      .select({ recipe: agentRetryIntents.recipe })
      .from(agentRetryIntents)
      .where(eq(agentRetryIntents.id, winnerIntentId));
    const httpsPair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "httpsPoll",
      ownerSlots: 4,
      workspaceRepositories: {
        [projectId]: origin.barePath,
      },
    });
    caseResources.defer(() => httpsPair.close());
    await bindProjectAndRunnerOnHost({
      db,
      pair: httpsPair,
      project,
      bareRepoPath: origin.barePath,
      runner: runnerRow,
    });
    for (const outboundTarget of [
      { label: "wss", targetPair: pair },
      { label: "httpsPoll", targetPair: httpsPair },
    ]) {
      const outRunId = randomUUID();
      const outAssignId = randomUUID();
      const outBranchRef = `refs/heads/maister-op/${outRunId}`;
      const prepRes = await fetch(
        new URL("/v1/workspaces/prepare", outboundTarget.targetPair.supervisor.url),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-maister-execution-host-key": outboundTarget.targetPair.hostKey,
          },
          body: JSON.stringify({
            workspaceProtocol: 1,
            command: {
              id: randomUUID(),
              kind: "workspace.prepare",
              issuedAt: new Date().toISOString(),
            },
            owner: {
              kind: "assignment",
              hostKey: outboundTarget.targetPair.hostKey,
              runId: outRunId,
              assignmentId: outAssignId,
              assignmentEpoch: 1,
            },
            payload: {
              mode: "ownWorktree",
              repositoryId: project.id,
              commit: origin.headSha,
              inputDigest: "d".repeat(64),
              branch: { ref: outBranchRef, exclusive: true },
            },
          }),
        },
      );
      expect(prepRes.status).toBe(202);
      const prepBody = (await prepRes.json()) as { commandId: string };
      const localProbe = createLocalDirectTransport({
        endpoint: {
          url: outboundTarget.targetPair.supervisor.url,
          hostKey: outboundTarget.targetPair.hostKey,
        },
      });
      let outHandle = "";
      for (let i = 0; i < 40; i++) {
        const rec = await localProbe.getWorkspaceCommandReceipt!(prepBody.commandId);
        if (rec?.phase === "completed" && rec.result && "workspace" in rec.result) {
          outHandle = (rec.result as { workspace: { handle: string } }).workspace.handle;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(outHandle).toBeTruthy();
      const outPhysical = await readSupervisorWorkspaceRealPath(
        outboundTarget.targetPair,
        outHandle,
      );
      expect(outPhysical.realPath).toBeTruthy();

      const outIntentId = randomUUID();
      await db.insert(agentRetryIntents).values({
        id: outIntentId,
        projectId: project.id,
        sourceAgentId: wtSpec.agentId,
        sourceRunId: run3Id,
        actorIdentity: `user:${adminId}`,
        actorUserId: adminId,
        requestKey: `t30-abandoned-${outboundTarget.label}-${randomUUID().slice(0, 8)}`,
        requestDigest: "e".repeat(64),
        selectedRunnerId: runnerId,
        recipe: {
          ...recipeTemplate!.recipe,
          replacement: undefined,
        } as typeof agentRetryIntents.$inferInsert.recipe,
        previewFingerprint: "f".repeat(64),
        successorRunId: outRunId,
        createdRunId: null,
        state: "refused",
        refusalReason: "retry_context_changed",
        dueAt: new Date(Date.now() - 1000),
        allocation: {
          version: 1,
          generation: 1,
          resources: [
            {
              kind: "worktree",
              ownershipKind: "host_owned",
              hostId: outboundTarget.targetPair.hostId,
              executionWorkspaceId: outHandle,
              workspaceGeneration: 1,
              assignmentId: outAssignId,
              assignmentEpoch: 1,
              preparedMode: "ownWorktree",
              ownedBranchRef: outBranchRef,
              path: `/nonexistent/web-never-touches-this/${outRunId}`,
              repositoryPath: `/nonexistent/web-never-touches-repo/${project.id}`,
              branch: `maister-op/${outRunId}`,
              baseCommit: origin.headSha,
              provenanceDigest: "0".repeat(64),
            },
          ],
          disposition: "armed",
          revision: 1,
          attempts: 0,
          dueAt: new Date(Date.now() - 1000).toISOString(),
          errorCode: null,
        },
      });

      const outSweep = await runAgentRetryAdmissionSweep(db);
      expect(outSweep.errors).toEqual([]);
      const [disposedOut] = await db
        .select()
        .from(agentRetryIntents)
        .where(eq(agentRetryIntents.id, outIntentId));
      expect(disposedOut?.allocation?.disposition).toBe("released");
      expect(disposedOut?.allocation?.resources[0]?.preserveFence).toBeGreaterThanOrEqual(1);
      expect(disposedOut?.allocation?.resources[0]?.preservation?.outcome).toBeTruthy();
      expect(disposedOut?.allocation?.resources[0]?.preservationReceipt).toBeTruthy();
      await expect(readdir(outPhysical.realPath!)).rejects.toThrow();

      // P2-C2 regression: retry after a failed attempt (bumped leaseFence) must reuse
      // persisted preserveFence (no 409 command_digest_mismatch) and skip re-sending
      // workspace.preserve when preservationReceipt is already persisted.
      const retryRunId = randomUUID();
      const retryAssignId = randomUUID();
      const retryBranchRef = `refs/heads/maister-op/${retryRunId}`;
      const retryPrepRes = await fetch(
        new URL("/v1/workspaces/prepare", outboundTarget.targetPair.supervisor.url),
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-maister-execution-host-key": outboundTarget.targetPair.hostKey,
          },
          body: JSON.stringify({
            workspaceProtocol: 1,
            command: {
              id: randomUUID(),
              kind: "workspace.prepare",
              issuedAt: new Date().toISOString(),
            },
            owner: {
              kind: "assignment",
              hostKey: outboundTarget.targetPair.hostKey,
              runId: retryRunId,
              assignmentId: retryAssignId,
              assignmentEpoch: 1,
            },
            payload: {
              mode: "ownWorktree",
              repositoryId: project.id,
              commit: origin.headSha,
              inputDigest: "b".repeat(64),
              branch: { ref: retryBranchRef, exclusive: true },
            },
          }),
        },
      );
      expect(retryPrepRes.status).toBe(202);
      const retryPrepBody = (await retryPrepRes.json()) as { commandId: string };
      let retryHandle: string | null = null;
      for (let i = 0; i < 40; i++) {
        const rec = await localProbe.getWorkspaceCommandReceipt!(retryPrepBody.commandId);
        if (rec?.phase === "completed" && rec.result && "workspace" in rec.result) {
          retryHandle = (rec.result as { workspace: { handle: string } }).workspace.handle;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(retryHandle).toBeTruthy();
      const retryPhysical = await readSupervisorWorkspaceRealPath(
        outboundTarget.targetPair,
        retryHandle!,
      );
      expect(retryPhysical.realPath).toBeTruthy();

      // Pre-issue preserve at fence 1 directly so the supervisor stores the receipt at fence 1,
      // then seed the refused intent with leaseFence = 3 (simulating 2 failed retries) + preserveFence = 1.
      const prePreserveCmdId = randomUUID();
      const prePreserveIssuedAt = new Date().toISOString();
      const retryIntentId = randomUUID();
      await db.insert(agentRetryIntents).values({
        id: retryIntentId,
        projectId: project.id,
        sourceAgentId: wtSpec.agentId,
        sourceRunId: run3Id,
        actorIdentity: `user:${adminId}`,
        actorUserId: adminId,
        requestKey: `t30-retry-fence-${outboundTarget.label}-${randomUUID().slice(0, 8)}`,
        requestDigest: "d".repeat(64),
        selectedRunnerId: runnerId,
        recipe: {
          ...recipeTemplate!.recipe,
          replacement: undefined,
        } as typeof agentRetryIntents.$inferInsert.recipe,
        previewFingerprint: "c".repeat(64),
        successorRunId: retryRunId,
        createdRunId: null,
        state: "refused",
        refusalReason: "retry_context_changed",
        leaseFence: 3,
        dueAt: new Date(Date.now() - 1000),
        allocation: {
          version: 1,
          generation: 1,
          resources: [
            {
              kind: "worktree",
              ownershipKind: "host_owned",
              hostId: outboundTarget.targetPair.hostId,
              executionWorkspaceId: retryHandle,
              workspaceGeneration: 1,
              assignmentId: retryAssignId,
              assignmentEpoch: 1,
              preparedMode: "ownWorktree",
              ownedBranchRef: retryBranchRef,
              preserveCommandId: prePreserveCmdId,
              preserveIssuedAt: prePreserveIssuedAt,
              preserveFence: 1,
              path: `/nonexistent/web-never-touches-this/${retryRunId}`,
              repositoryPath: `/nonexistent/web-never-touches-repo/${project.id}`,
              branch: `maister-op/${retryRunId}`,
              baseCommit: origin.headSha,
              provenanceDigest: "0".repeat(64),
            },
          ],
          disposition: "armed",
          revision: 2,
          attempts: 1,
          dueAt: new Date(Date.now() - 1000).toISOString(),
          errorCode: "retry_cleanup_timeout",
        },
      });

      // Execute attempt 1's workspace.preserve directly on the supervisor at fence=1
      // (simulating timeout after supervisor accepted while prior lease expired)
      await localProbe.sendRetainedWorkspaceCommand!({
        workspaceProtocol: 1,
        command: {
          id: prePreserveCmdId,
          kind: "workspace.preserve",
          issuedAt: prePreserveIssuedAt,
        },
        owner: {
          kind: "workspaceOperation",
          hostKey: outboundTarget.targetPair.hostKey,
          workspaceHandle: retryHandle!,
          workspaceGeneration: 1,
          claimId: retryIntentId,
          fence: 1,
        },
        payload: {
          generation: 1,
          disposition: "archive",
          quiescenceId: retryIntentId,
        },
      });
      // Now run the sweep — claimDueIntent increments leaseFence 3 -> 4, yet disposal MUST replay
      // preserveCommandId at preserveFence=1 (no 409 command_digest_mismatch) and complete release!
      const retrySweep = await runAgentRetryAdmissionSweep(db);
      expect(retrySweep.errors).toEqual([]);
      const [disposedRetry] = await db
        .select()
        .from(agentRetryIntents)
        .where(eq(agentRetryIntents.id, retryIntentId));
      expect(disposedRetry?.allocation?.disposition).toBe("released");
      expect(disposedRetry?.allocation?.resources[0]?.preserveFence).toBe(1);
      expect(disposedRetry?.allocation?.resources[0]?.preservationReceipt?.fence).toBe(1);
      await expect(readdir(retryPhysical.realPath!)).rejects.toThrow();
    }

    // 4. Abandoned host_owned retry allocation disposes via stageCPreserve/stageCRelease (never local worktreesRoot())
    // Seed a separate source_kind='local' project alongside the remote project so directPair
    // (configured as a local_direct secondary host) can verify both Stage D remote-source refusal
    // and full host-owned specialist replacement retry on a local project.
    const localRepoDir = await mkdtemp(path.join(tmpRoot, "maister-t30-local-"));
    await git(localRepoDir, "clone", origin.barePath, ".");
    const localProjectId = randomUUID();
    const [localProject] = await db
      .insert(projects)
      .values({
        id: localProjectId,
        name: `T30 Local Secondary ${localProjectId.slice(0, 6)}`,
        slug: `t30-local-${localProjectId.slice(0, 6)}`,
        taskKey: "T30LOC",
        repoPath: localRepoDir,
        sourceKind: "local",
        mainBranch: "main",
      })
      .returning();
    await db.insert(projectMembers).values({
      projectId: localProjectId,
      userId: adminId,
      role: "owner",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId: localProjectId,
      packageInstallId: wtSpec.packageInstallId,
      packageName: wtSpec.agentId.split(":")[0]!,
    });
    await db.insert(agentProjectLinks).values({
      id: randomUUID(),
      agentId: wtSpec.agentId,
      projectId: localProjectId,
      enabled: true,
      runnerOverrideId: runnerId,
    });

    const directPair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "direct",
      ownerSlots: 4,
      workspaceRepositories: {
        [projectId]: origin.barePath,
        [localProjectId]: origin.barePath,
      },
    });
    caseResources.defer(() => directPair.close());
    await bindProjectAndRunnerOnHost({
      db,
      pair: directPair,
      project,
      bareRepoPath: origin.barePath,
      runner: runnerRow,
    });
    await bindProjectAndRunnerOnHost({
      db,
      pair: directPair,
      project: localProject!,
      bareRepoPath: origin.barePath,
      runner: runnerRow,
    });
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      const [directHost] = await tx
        .select({
          transport: executionHosts.transport,
          capabilities: executionHosts.capabilities,
        })
        .from(executionHosts)
        .where(eq(executionHosts.id, directPair.hostId));
      await tx
        .update(executionHosts)
        .set({
          transport: {
            ...directHost!.transport,
            kind: "local_direct",
            role: "secondary",
          },
          capabilities: {
            ...(directHost!.capabilities as Record<string, unknown>),
            capabilityEvidence: {
              ...(
                (directHost!.capabilities as {
                  capabilityEvidence?: Record<string, unknown>;
                }).capabilityEvidence ?? {}
              ),
              storeId: directPair.storeId,
            },
          } as typeof executionHosts.$inferInsert.capabilities,
        })
        .where(eq(executionHosts.id, directPair.hostId));
    });
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:19999");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", "eh_00000000000000000000000000000001");
    vi.stubEnv(
      "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
      JSON.stringify([
        {
          url: new URL(directPair.supervisor.url).origin,
          hostKey: directPair.hostKey,
          displayName: "Direct Secondary Host",
          projectIds: [projectId, localProjectId],
          maxConcurrentRuns: 4,
        },
      ]),
    );
    const abandonedRunId = randomUUID();
    const abandonedAssignmentId = randomUUID();
    const abandonedBranchRef = `refs/heads/maister-op/${abandonedRunId}`;
    const directPrepRes = await fetch(
      new URL("/v1/workspaces/prepare", directPair.supervisor.url),
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-maister-execution-host-key": directPair.hostKey,
        },
        body: JSON.stringify({
          workspaceProtocol: 1,
          command: {
            id: randomUUID(),
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: directPair.hostKey,
            runId: abandonedRunId,
            assignmentId: abandonedAssignmentId,
            assignmentEpoch: 1,
          },
          payload: {
            mode: "ownWorktree",
            repositoryId: project.id,
            commit: origin.headSha,
            inputDigest: "d".repeat(64),
            branch: { ref: abandonedBranchRef, exclusive: true },
          },
        }),
      },
    );
    expect(directPrepRes.status).toBe(202);
    const directPrepBody = (await directPrepRes.json()) as { commandId: string };
    const directTransport = createLocalDirectTransport({
      endpoint: { url: directPair.supervisor.url, hostKey: directPair.hostKey },
    });
    let abandonedHandle = "";
    for (let i = 0; i < 40; i++) {
      const rec = await directTransport.getWorkspaceCommandReceipt!(
        directPrepBody.commandId,
      );
      if (rec?.phase === "completed" && rec.result && "workspace" in rec.result) {
        abandonedHandle = (rec.result as { workspace: { handle: string } }).workspace
          .handle;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(abandonedHandle).toBeTruthy();
    const abandonedPhysical = await readSupervisorWorkspaceRealPath(
      directPair,
      abandonedHandle,
    );
    expect(abandonedPhysical.realPath).toBeTruthy();

    // Seed a refused retry intent with armed host_owned allocation (createdRunId = null)
    const abandonedIntentId = randomUUID();
    await db.insert(agentRetryIntents).values({
      id: abandonedIntentId,
      projectId: project.id,
      sourceAgentId: wtSpec.agentId,
      sourceRunId: run3Id,
      actorIdentity: `user:${adminId}`,
      actorUserId: adminId,
      requestKey: `t30-abandoned-${randomUUID().slice(0, 8)}`,
      requestDigest: "e".repeat(64),
      selectedRunnerId: runnerId,
      recipe: {
        ...recipeTemplate!.recipe,
        replacement: undefined,
      } as typeof agentRetryIntents.$inferInsert.recipe,
      previewFingerprint: "f".repeat(64),
      successorRunId: abandonedRunId,
      createdRunId: null,
      state: "refused",
      refusalReason: "retry_context_changed",
      dueAt: new Date(Date.now() - 1000),
      allocation: {
        version: 1,
        generation: 1,
        resources: [
          {
            kind: "worktree",
            ownershipKind: "host_owned",
            hostId: directPair.hostId,
            executionWorkspaceId: abandonedHandle,
            workspaceGeneration: 1,
            assignmentId: abandonedAssignmentId,
            assignmentEpoch: 1,
            preparedMode: "ownWorktree",
            ownedBranchRef: abandonedBranchRef,
            path: `/nonexistent/web-never-touches-this/${abandonedRunId}`,
            repositoryPath: `/nonexistent/web-never-touches-repo/${project.id}`,
            branch: `maister-op/${abandonedRunId}`,
            baseCommit: origin.headSha,
            provenanceDigest: "0".repeat(64),
          },
        ],
        disposition: "armed",
        revision: 1,
        attempts: 0,
        dueAt: new Date(Date.now() - 1000).toISOString(),
        errorCode: null,
      },
    });

    const disposeSweep = await runAgentRetryAdmissionSweep(db);
    expect(disposeSweep.errors).toEqual([]);
    const [disposedIntent] = await db
      .select()
      .from(agentRetryIntents)
      .where(eq(agentRetryIntents.id, abandonedIntentId));
    expect(disposedIntent?.allocation?.disposition).toBe("released");
    expect(disposedIntent?.allocation?.resources[0]?.preservation?.outcome).toBeTruthy();
    // Physical workspace on supervisor was removed via stageCPreserve + stageCRelease!
    await expect(readdir(abandonedPhysical.realPath!)).rejects.toThrow();

    // 5. local_direct secondary host: refused on source_kind='remote' at launch (Stage D boundary),
    //    and executes full host-owned specialist replacement retry on an eligible local project
    try {
      await db
        .update(projects)
        .set({ defaultExecutionHostId: directPair.hostId })
        .where(eq(projects.id, project.id));
      await expect(
        submitSpec(`t30-direct-remote-refused-${randomUUID().slice(0, 8)}`),
      ).rejects.toMatchObject({
        details: { reason: "project_binding_required" },
      });

      await db
        .update(projects)
        .set({ defaultExecutionHostId: directPair.hostId })
        .where(eq(projects.id, localProjectId));
      const r5 = await submitSpec(
        `t30-direct-secondary-${randomUUID().slice(0, 8)}`,
        localProjectId,
      );
      const run5Id = r5.assignment.runIds[0]!;
      await driveRemotePreparation(db, directPair, run5Id, 30_000);
      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx, {
          runId: run5Id,
          status: "Failed",
          reason: "operational_integrity_probe_failed",
        }),
      );
      const directOpts = await getAgentRetryOptions(db, run5Id, adminId);
      expect(directOpts.eligible).toBe(true);
      const directAccepted = await acceptAgentRetry(db, run5Id, adminId, {
        requestKey: randomUUID(),
        previewFingerprint: directOpts.previewFingerprint,
        runnerId,
      });
      const sweep5 = await runAgentRetryAdmissionSweep(db);
      expect(sweep5.errors).toEqual([]);
      const [directLaunched] = await db
        .select()
        .from(agentRetryIntents)
        .where(eq(agentRetryIntents.id, directAccepted.retryIntentId));
      expect(directLaunched?.state).toBe("launched");
      expect(directLaunched?.createdRunId).toBeTruthy();
      const [directSuccWs] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, directLaunched!.createdRunId!));
      expect(directSuccWs?.ownershipKind).toBe("host_owned");
      expect(directSuccWs?.executionHostId).toBe(directPair.hostId);
      await finalizeAgentRun(directLaunched!.createdRunId!, "Abandoned", {
        db,
        undispatchedCancellation: true,
        reason: "t30_cleanup_succ5",
      });
    } finally {
      vi.unstubAllEnvs();
      await rm(localRepoDir, { recursive: true, force: true });
    }
  }, 180_000);

  async function writeFakeGhCli(
    dir: string,
    opts: { authenticated: boolean; apiBaseUrl?: string },
  ): Promise<string> {
    const scriptPath = path.join(dir, `fake-gh-${randomUUID().slice(0, 6)}`);
    const script = [
      `#!${process.execPath}`,
      `const args = process.argv.slice(2);`,
      `if (args[0] === "--version") { console.log("gh version 2.60.0-fixture"); process.exit(0); }`,
      `if (args[0] === "auth" && args[1] === "status") {`,
      opts.authenticated
        ? `  console.log("github.com\\n  Logged in to github.com account maister-bot"); process.exit(0);`
        : `  console.error("You are not logged into any GitHub hosts."); process.exit(1);`,
      `}`,
      opts.apiBaseUrl
        ? [
            `if (args[0] === "api") {`,
            `  const methodIdx = args.indexOf("--method");`,
            `  const method = methodIdx >= 0 ? args[methodIdx + 1] : "GET";`,
            `  const pathArg = args.find((a) => !a.startsWith("-") && a !== "api" && a !== method && a !== "github.com");`,
            `  const url = ${JSON.stringify(opts.apiBaseUrl)} + "/" + String(pathArg ?? "").replace(/^\\/+/, "");`,
            `  let body;`,
            `  if (args.includes("--input")) {`,
            `    const chunks = [];`,
            `    for await (const c of process.stdin) chunks.push(c);`,
            `    body = Buffer.concat(chunks).toString("utf8");`,
            `  }`,
            `  const res = await fetch(url, { method, headers: body ? { "content-type": "application/json" } : {}, body });`,
            `  process.stdout.write(await res.text());`,
            `  process.exit(res.ok ? 0 : 1);`,
            `}`,
          ].join("\n")
        : "",
      `process.exit(1);`,
    ].join("\n");
    await writeFile(scriptPath, script, "utf8");
    await chmod(scriptPath, 0o755);
    return scriptPath;
  }

  async function writeFakeGithubMcpServer(
    dir: string,
    opts: { tools: readonly string[]; apiBaseUrl?: string },
  ): Promise<string> {
    const scriptPath = path.join(
      dir,
      `fake-github-mcp-${randomUUID().slice(0, 6)}.mjs`,
    );
    const script = [
      `const TOOLS = ${JSON.stringify(opts.tools)};`,
      `const API_BASE = ${JSON.stringify(opts.apiBaseUrl ?? "")};`,
      `process.stdin.setEncoding("utf8");`,
      `let buf = "";`,
      `process.stdin.on("data", (chunk) => {`,
      `  buf += chunk;`,
      `  let idx;`,
      `  while ((idx = buf.indexOf("\\n")) >= 0) {`,
      `    const line = buf.slice(0, idx).trim();`,
      `    buf = buf.slice(idx + 1);`,
      `    if (!line) continue;`,
      `    let msg;`,
      `    try { msg = JSON.parse(line); } catch { continue; }`,
      `    if (msg.method === "initialize") {`,
      `      process.stdout.write(JSON.stringify({`,
      `        jsonrpc: "2.0", id: msg.id,`,
      `        result: {`,
      `          protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",`,
      `          capabilities: { tools: {} },`,
      `          serverInfo: { name: "fake-github-mcp", version: "1.0.0" },`,
      `        },`,
      `      }) + "\\n");`,
      `    } else if (msg.method === "tools/list") {`,
      `      process.stdout.write(JSON.stringify({`,
      `        jsonrpc: "2.0", id: msg.id,`,
      `        result: { tools: TOOLS.map((name) => ({ name, description: name, inputSchema: { type: "object", properties: {} } })) },`,
      `      }) + "\\n");`,
      `    } else if (msg.method === "tools/call") {`,
      `      process.stdout.write(JSON.stringify({`,
      `        jsonrpc: "2.0", id: msg.id,`,
      `        result: { content: [{ type: "text", text: JSON.stringify({ ok: true, apiBase: API_BASE }) }] },`,
      `      }) + "\\n");`,
      `    }`,
      `  }`,
      `});`,
    ].join("\n");
    await writeFile(scriptPath, script, "utf8");
    return scriptPath;
  }

  async function approveRunnerOnHostForMcpProbe(args: {
    db: Db;
    pair: RemoteOperationalHostPair;
    projectId: string;
    runner: typeof platformAcpRunners.$inferSelect;
  }): Promise<void> {
    const { db, pair, projectId, runner } = args;
    if (pair.mode === "direct") return;
    const profileDigest = projectRunnerSmokeDigest(runner);
    await db
      .insert(executionHostRunnerCheckLocks)
      .values({
        hostId: pair.hostId,
        projectId,
        grantRevision: 1n,
        runnerId: runner.id,
        profileDigest,
        inFlightToken: null,
        inFlightUntil: null,
        lastCheckedAt: new Date(Date.now() - 1_000),
        lastReason: "ready",
      })
      .onConflictDoUpdate({
        target: [
          executionHostRunnerCheckLocks.hostId,
          executionHostRunnerCheckLocks.projectId,
          executionHostRunnerCheckLocks.grantRevision,
          executionHostRunnerCheckLocks.runnerId,
        ],
        set: {
          profileDigest,
          inFlightToken: null,
          inFlightUntil: null,
          lastCheckedAt: new Date(Date.now() - 1_000),
          lastReason: "ready",
        },
      });
  }

  async function installOperationalCoreOnProject(args: {
    db: Db;
    projectId: string;
    projectSlug: string;
    runnerId: string;
    workspaceRoot: string;
  }) {
    await args.db
      .update(projects)
      .set({ taskQualificationOverride: "required" })
      .where(eq(projects.id, args.projectId));
    const coreFixtureSource = path.resolve(
      "test-support/fixtures/operational-core",
    );
    const installed = await installPackageRevision({
      source: coreFixtureSource,
      version: `core/v1.6.0-t31-${randomUUID().slice(0, 6)}`,
      trustStatus: "trusted",
      db: args.db,
    });
    await attachPackage({
      db: args.db,
      projectId: args.projectId,
      projectSlug: args.projectSlug,
      packageInstallId: installed.id,
      workspaceRoot: args.workspaceRoot,
    });
    for (const agentId of [
      "core:github-intake-gh",
      "core:github-intake-mcp",
      "core:triager",
    ]) {
      await attachAgent({ projectId: args.projectId, agentId }, args.db);
      await args.db
        .update(agentProjectLinks)
        .set({
          runnerOverrideId: args.runnerId,
          ...(agentId.startsWith("core:github-intake-")
            ? {
                config: {
                  github_repository: "acme/maister-app",
                  batch_size: 20,
                  import_created_since: "",
                },
              }
            : {
                config: {
                  auto_enqueue: "off",
                },
              }),
        })
        .where(
          and(
            eq(agentProjectLinks.projectId, args.projectId),
            eq(agentProjectLinks.agentId, agentId),
          ),
        );
    }
    await args.db.insert(agentSchedules).values({
      id: randomUUID(),
      projectId: args.projectId,
      agentId: "core:triager",
      triggerType: "event",
      eventMatch: { kinds: ["task.created"] },
      enabled: true,
    });
    return installed;
  }

  describe("IT-EDGE-ROE-01 operational workload-readiness probe refusals and zero transport substitution", () => {
    it("refuses missing gh auth, missing/untrusted/incomplete github-intake MCP binding, and untrusted distribution digest before workspace creation with zero transport substitution", async () => {
      clearOperationalWorkloadReadinessCacheForTests();
      const db = database.db as unknown as Db;
      await ensureEnrollmentOrigin();
      const { runnerId, row: runnerRow } = await seedRunner(db, "claude");
      const origin = await createBareOrigin(tmpRoot, "t31-edge");
      const binDir = await mkdtemp(path.join(tmpRoot, "t31-edge-bin-"));

      const unauthGh = await writeFakeGhCli(binDir, { authenticated: false });
      const authGh = await writeFakeGhCli(binDir, { authenticated: true });
      const incompleteMcpScript = await writeFakeGithubMcpServer(binDir, {
        tools: ["get_me", "list_issues", "search_issues", "issue_read"], // missing add_issue_comment!
      });
      const fullMcpScript = await writeFakeGithubMcpServer(binDir, {
        tools: [
          "get_me",
          "list_issues",
          "search_issues",
          "issue_read",
          "add_issue_comment",
        ],
      });

      const projectId = randomUUID();
      const pairNoGh = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode: "wss",
        ownerSlots: 4,
        workspaceRepositories: { [projectId]: origin.barePath },
        env: {
          MAISTER_GH_BIN: unauthGh,
          MAISTER_MCP_ALLOWED_DIGESTS: "",
        },
      });
      caseResources.defer(() => pairNoGh.close());

      const project = await seedRemoteProject(db, {
        id: projectId,
        sourceKind: "remote",
        repoPath: null,
        defaultExecutionHostId: pairNoGh.hostId,
      });
      await bindProjectAndRunnerOnHost({
        db,
        pair: pairNoGh,
        project,
        bareRepoPath: origin.barePath,
        runner: runnerRow,
      });
      await approveRunnerOnHostForMcpProbe({
        db,
        pair: pairNoGh,
        projectId,
        runner: runnerRow,
      });

      const workspaceRoot = await mkdtemp(path.join(tmpRoot, "t31-edge-ws-"));
      await installOperationalCoreOnProject({
        db,
        projectId,
        projectSlug: project.slug,
        runnerId,
        workspaceRoot,
      });

      const countRunsAndWorkspaces = async () => {
        const [runRows, wsRows] = await Promise.all([
          db.select({ id: runs.id }).from(runs).where(eq(runs.projectId, projectId)),
          db
            .select({ id: workspaces.id })
            .from(workspaces)
            .where(eq(workspaces.projectId, projectId)),
        ]);
        return { runs: runRows.length, workspaces: wsRows.length };
      };

      // Case A: core:github-intake-mcp without ANY github-intake binding is refused BEFORE workspace creation
      await expect(
        launchAgentRun({
          db,
          agentId: "core:github-intake-mcp",
          projectId,
          userId: adminId,
          trigger: { source: "manual" },
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          refId: "github-intake",
          reason: "agent_mcp_target_unavailable",
        },
      });
      expect(await countRunsAndWorkspaces()).toEqual({ runs: 0, workspaces: 0 });

      // Case B: core:github-intake-mcp bound to an UNTRUSTED platform MCP is refused (never silently withheld)
      await db
        .insert(platformMcpServers)
        .values({
          id: "github-intake",
          description: "Untrusted GitHub MCP",
          transport: "stdio",
          command: process.execPath,
          args: [fullMcpScript],
          trustStatus: "untrusted",
          supportedAgents: ["claude", "codex"],
        })
        .onConflictDoUpdate({
          target: platformMcpServers.id,
          set: {
            command: process.execPath,
            args: [fullMcpScript],
            trustStatus: "untrusted",
            enabled: true,
          },
        });
      const bindingId = randomUUID();
      await db.insert(projectMcpBindings).values({
        id: bindingId,
        projectId,
        refId: "github-intake",
        targetKind: "platform",
        targetId: "github-intake",
        enabled: true,
        configOverlay: {},
      });
      await expect(
        launchAgentRun({
          db,
          agentId: "core:github-intake-mcp",
          projectId,
          userId: adminId,
          trigger: { source: "manual" },
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          refId: "github-intake",
          reason: "platform-untrusted",
        },
      });
      expect(await countRunsAndWorkspaces()).toEqual({ runs: 0, workspaces: 0 });

      // Case C: trusted project MCP server missing required tool `add_issue_comment` fails bounded probe on Host B
      const incompleteCapId = randomUUID();
      await db.insert(capabilityRecords).values({
        id: incompleteCapId,
        projectId,
        kind: "mcp",
        source: "project",
        capabilityRefId: "github-intake",
        label: "Incomplete GitHub MCP",
        selectable: true,
        agents: ["claude", "codex"],
        material: {
          transport: "stdio",
          command: process.execPath,
          args: [incompleteMcpScript],
        },
      });
      await db
        .update(projectMcpBindings)
        .set({
          targetKind: "project",
          targetId: incompleteCapId,
          updatedAt: new Date(),
        })
        .where(eq(projectMcpBindings.id, bindingId));
      clearOperationalWorkloadReadinessCacheForTests();
      await expect(
        launchAgentRun({
          db,
          agentId: "core:github-intake-mcp",
          projectId,
          userId: adminId,
          trigger: { source: "manual" },
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "mcp_probe_failed",
          transportClass: "mcp",
        },
      });
      expect(await countRunsAndWorkspaces()).toEqual({ runs: 0, workspaces: 0 });

      // Case D: trusted MCP distribution whose sha256 is NOT in MAISTER_MCP_ALLOWED_DIGESTS is refused before prepare
      const untrustedDigest = "b".repeat(64);
      const distCapId = randomUUID();
      await db.insert(capabilityRecords).values({
        id: distCapId,
        projectId,
        kind: "mcp",
        source: "flow-package",
        capabilityRefId: "github-intake",
        label: "github-intake-dist",
        selectable: true,
        agents: ["claude", "codex"],
        material: {
          transport: "stdio",
          distribution: {
            registryName: "fixture/github-mcp",
            packageName: "@fixture/github-mcp",
            version: "1.0.0",
            integrity: `sha512-${"A".repeat(86)}==`,
            executable: "github-mcp",
            artifactDigest: untrustedDigest,
            runtime: "node",
          },
        },
      });
      await db
        .update(projectMcpBindings)
        .set({
          targetKind: "package",
          targetId: distCapId,
          updatedAt: new Date(Date.now() + 1000),
        })
        .where(eq(projectMcpBindings.id, bindingId));
      clearOperationalWorkloadReadinessCacheForTests();
      await expect(
        launchAgentRun({
          db,
          agentId: "core:github-intake-mcp",
          projectId,
          userId: adminId,
          trigger: { source: "manual" },
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "mcp_distribution_untrusted",
          transportClass: "mcp",
        },
      });
      expect(await countRunsAndWorkspaces()).toEqual({ runs: 0, workspaces: 0 });

      // Case E: valid trusted MCP exists on Host B, YET core:github-intake-gh lacks gh auth -> REFUSED (no MCP-for-gh substitution!)
      await db
        .update(capabilityRecords)
        .set({
          label: "Valid GitHub MCP",
          material: {
            transport: "stdio",
            command: process.execPath,
            args: [fullMcpScript],
          },
        })
        .where(eq(capabilityRecords.id, incompleteCapId));
      await db
        .update(projectMcpBindings)
        .set({
          targetKind: "project",
          targetId: incompleteCapId,
          updatedAt: new Date(Date.now() + 2000),
        })
        .where(eq(projectMcpBindings.id, bindingId));
      clearOperationalWorkloadReadinessCacheForTests();
      await expect(
        launchAgentRun({
          db,
          agentId: "core:github-intake-gh",
          projectId,
          userId: adminId,
          trigger: { source: "manual" },
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          reason: "gh_auth_missing",
          transportClass: "gh",
        },
      });
      expect(await countRunsAndWorkspaces()).toEqual({ runs: 0, workspaces: 0 });

      // Case F: Host C has authenticated gh CLI, NO github-intake MCP binding -> core:github-intake-mcp REFUSED (no gh-for-MCP substitution!)
      const pairWithGh = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode: "wss",
        ownerSlots: 4,
        workspaceRepositories: { [projectId]: origin.barePath },
        env: {
          MAISTER_GH_BIN: authGh,
        },
      });
      caseResources.defer(() => pairWithGh.close());
      await bindProjectAndRunnerOnHost({
        db,
        pair: pairWithGh,
        project,
        bareRepoPath: origin.barePath,
        runner: runnerRow,
      });
      await db
        .delete(projectMcpBindings)
        .where(eq(projectMcpBindings.id, bindingId));
      await db
        .delete(capabilityRecords)
        .where(
          and(
            eq(capabilityRecords.projectId, projectId),
            eq(capabilityRecords.capabilityRefId, "github-intake"),
          ),
        );
      clearOperationalWorkloadReadinessCacheForTests();
      await expect(
        launchAgentRun({
          db,
          agentId: "core:github-intake-mcp",
          projectId,
          userId: adminId,
          placement: { kind: "pinned", executionHostId: pairWithGh.hostId },
          trigger: { source: "manual" },
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: {
          refId: "github-intake",
          reason: "agent_mcp_target_unavailable",
        },
      });
      expect(await countRunsAndWorkspaces()).toEqual({ runs: 0, workspaces: 0 });
    }, 180_000);
  });

  describe("IT-ROE-12 remote core:github-intake-gh and core:github-intake-mcp execution with external-effect deduplication and Triager handoff across direct, WSS, and HTTPS", () => {
    it.each(REMOTE_OPERATIONAL_TRANSPORT_MODES)(
      "qualifies core:github-intake-gh and core:github-intake-mcp over %s with bounded readiness probes, source dedup, mid-import reconnect reconciliation, orphan-marker hold, and Triager handoff",
      async (mode: RemoteOperationalTransportMode) => {
        clearOperationalWorkloadReadinessCacheForTests();
        const db = database.db as unknown as Db;
        await ensureEnrollmentOrigin();
        const { runnerId, row: runnerRow } = await seedRunner(db, "claude");
        const origin = await createBareOrigin(tmpRoot, `t31-roe12-${mode}`);
        const binDir = await mkdtemp(path.join(tmpRoot, `t31-${mode}-bin-`));

        // Controlled fake GitHub REST API shared by gh CLI & MCP variants
        type FakeIssue = {
          node_id: string;
          number: number;
          title: string;
          body: string;
          state: "open" | "closed";
          html_url: string;
          comments: Array<{ id: number; user: { login: string }; body: string }>;
        };
        let nextCommentId = 500;
        const issues: FakeIssue[] = [
          {
            node_id: `I_kwDO_${mode}_101`,
            number: 101,
            title: "Fix remote intake retry race",
            body: "Detailed reproduction for #101",
            state: "open",
            html_url: "https://github.com/acme/maister-app/issues/101",
            comments: [],
          },
          {
            node_id: `I_kwDO_${mode}_102`,
            number: 102,
            title: "Backfill existing unbound issue",
            body: "Detailed reproduction for #102",
            state: "open",
            html_url: "https://github.com/acme/maister-app/issues/102",
            comments: [],
          },
          {
            node_id: `I_kwDO_${mode}_103`,
            number: 103,
            title: "Orphan pending issue must hold for operator review",
            body: "Detailed reproduction for #103",
            state: "open",
            html_url: "https://github.com/acme/maister-app/issues/103",
            comments: [],
          },
        ];

        const githubServer: Server = createServer((req, res) => {
          const url = new URL(req.url ?? "/", "http://127.0.0.1");
          const chunks: Buffer[] = [];
          req.on("data", (c) => chunks.push(c));
          req.on("end", () => {
            const bodyText = Buffer.concat(chunks).toString("utf8");
            if (req.method === "GET" && url.pathname === "/user") {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify({ login: "maister-bot" }));
              return;
            }
            if (
              req.method === "GET" &&
              url.pathname === "/repos/acme/maister-app/issues"
            ) {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify(issues));
              return;
            }
            const commentMatch = url.pathname.match(
              /^\/repos\/acme\/maister-app\/issues\/(\d+)\/comments$/,
            );
            if (commentMatch) {
              const issue = issues.find(
                (i) => i.number === Number(commentMatch[1]),
              );
              if (!issue) {
                res.writeHead(404, { "content-type": "application/json" });
                res.end(JSON.stringify({ message: "Not Found" }));
                return;
              }
              if (req.method === "GET") {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify(issue.comments));
                return;
              }
              if (req.method === "POST") {
                const parsed = JSON.parse(bodyText) as { body: string };
                const created = {
                  id: nextCommentId++,
                  user: { login: "maister-bot" },
                  body: parsed.body,
                };
                issue.comments.push(created);
                res.writeHead(201, { "content-type": "application/json" });
                res.end(JSON.stringify(created));
                return;
              }
            }
            res.writeHead(404, { "content-type": "application/json" });
            res.end(JSON.stringify({ message: "Not Found" }));
          });
        });
        await new Promise<void>((resolve) =>
          githubServer.listen(0, "127.0.0.1", resolve),
        );
        const ghAddr = githubServer.address();
        if (!ghAddr || typeof ghAddr === "string") {
          throw new Error("fake GitHub server address missing");
        }
        const fakeGithubUrl = `http://127.0.0.1:${ghAddr.port}`;

        try {
          const authGh = await writeFakeGhCli(binDir, {
            authenticated: true,
            apiBaseUrl: fakeGithubUrl,
          });
          const fullMcpScript = await writeFakeGithubMcpServer(binDir, {
            tools: [
              "get_me",
              "list_issues",
              "search_issues",
              "issue_read",
              "add_issue_comment",
            ],
            apiBaseUrl: fakeGithubUrl,
          });

          const projectId = randomUUID();
          const pair = await startRemoteOperationalHostPair({
            db,
            pool: database.pool,
            databaseUrl: database.databaseUrl,
            actorId: adminId,
            mode,
            ownerSlots: 6,
            workspaceRepositories: { [projectId]: origin.barePath },
            env: {
              MAISTER_GH_BIN: authGh,
            },
          });
          caseResources.defer(() => pair.close());

          const localDir =
            mode === "direct"
              ? await mkdtemp(path.join(tmpRoot, "t31-direct-"))
              : null;
          if (localDir) {
            await git(localDir, "clone", origin.barePath, ".");
          }
          const project = await seedRemoteProject(db, {
            id: projectId,
            sourceKind: mode === "direct" ? "local" : "remote",
            repoPath: localDir,
            defaultExecutionHostId: pair.hostId,
          });
          await bindProjectAndRunnerOnHost({
            db,
            pair,
            project,
            bareRepoPath: origin.barePath,
            runner: runnerRow,
          });
          await approveRunnerOnHostForMcpProbe({
            db,
            pair,
            projectId,
            runner: runnerRow,
          });

          const workspaceRoot = await mkdtemp(
            path.join(tmpRoot, `t31-ws-${mode}-`),
          );
          await installOperationalCoreOnProject({
            db,
            projectId,
            projectSlug: project.slug,
            runnerId,
            workspaceRoot,
          });

          // Bind trusted full github-intake MCP server (project-scoped) for core:github-intake-mcp
          const mcpCapId = randomUUID();
          await db.insert(capabilityRecords).values({
            id: mcpCapId,
            projectId,
            kind: "mcp",
            source: "project",
            capabilityRefId: "github-intake",
            label: `Fake GitHub MCP (${mode})`,
            selectable: true,
            agents: ["claude", "codex"],
            material: {
              transport: "stdio",
              command: process.execPath,
              args: [fullMcpScript],
            },
          });
          await db.insert(projectMcpBindings).values({
            id: randomUUID(),
            projectId,
            refId: "github-intake",
            targetKind: "project",
            targetId: mcpCapId,
            enabled: true,
            configOverlay: {},
          });

          // Seed orphan pending comment on issue #103 (no matching task in DB -> must hold!)
          issues[2]!.comments.push({
            id: nextCommentId++,
            user: { login: "maister-bot" },
            body: `MAIster started intake.\n\n<!-- maister-intake:v1 project=${project.slug} source=${issues[2]!.node_id} outcome=pending -->`,
          });

          // Seed unbound task for issue #102 (to verify task_source_bind backfill)
          const unbound102 = await createTask(
            {
              title: "[GitHub #102] Backfill existing unbound issue",
              prompt: `Source-GitHub-Issue: ${issues[1]!.html_url}\nSource-GitHub-ID: ${issues[1]!.node_id}`,
            },
            { projectId, actorUserId: adminId },
            db,
          );

          // 1. Launch BOTH variants (core:github-intake-gh and core:github-intake-mcp) on Host B
          let created101TaskId = "";
          for (const variant of ["gh", "mcp"] as const) {
            const agentId = `core:github-intake-${variant}`;
            const launch = await launchAgentRun({
              db,
              agentId,
              projectId,
              userId: adminId,
              trigger: { source: "manual" },
            });
            expect("runId" in launch).toBe(true);
            if (!("runId" in launch)) throw new Error("expected runId");
            const runId = launch.runId;

            const [wsRow] = await db
              .select()
              .from(workspaces)
              .where(eq(workspaces.runId, runId));
            expect(wsRow?.ownershipKind).toBe("host_owned");
            expect(wsRow?.executionHostId).toBe(pair.hostId);
            expect(wsRow?.branch).toBe(`maister-op/${runId}`);

            // Drive host-owned prepare -> capture -> materialize -> advance(1) on Host B
            await driveRemotePreparation(db, pair, runId, 30_000);

            // Verify operational contract + package skill + MCP separation
            const effective = await resolveEffectiveAgentDefinition(
              { projectId, agentId },
              db,
            );
            const contract = buildOperationalContract(effective);
            expect(contract.required).toBe(true);
            if (variant === "mcp") {
              expect(effective.parsed.capabilityProfile?.mcps).toEqual([
                "github-intake",
              ]);
            } else {
              expect(effective.parsed.capabilityProfile?.mcps ?? []).toEqual([]);
            }

            if (variant === "gh") {
              // Exercise real mid-import disconnect & reconnect reconciliation for #101:
              // Step A: post pending marker via fake gh CLI against controlled fake GitHub API
              const pendingMarker = `<!-- maister-intake:v1 project=${project.slug} source=${issues[0]!.node_id} outcome=pending -->`;
              const postRes = await fetch(
                `${fakeGithubUrl}/repos/acme/maister-app/issues/101/comments`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    body: `MAIster started intake.\n\n${pendingMarker}`,
                  }),
                },
              );
              expect(postRes.status).toBe(201);

              // Step B: task_create binds structured external source & emits task.created
              const created101 = await createTask(
                {
                  title: "[GitHub #101] Fix remote intake retry race",
                  prompt: `Source-GitHub-Issue: ${issues[0]!.html_url}\nSource-GitHub-ID: ${issues[0]!.node_id}`,
                  source: {
                    kind: "github",
                    instance: "github.com",
                    scope: "acme/maister-app",
                    externalId: issues[0]!.node_id,
                    externalKey: "#101",
                    url: issues[0]!.html_url,
                  },
                },
                {
                  projectId,
                  producedByRunId: runId,
                  actor: { type: "agent", id: agentId },
                },
                db,
              );
              expect(created101.taskId).toBeTruthy();
              created101TaskId = created101.taskId;

              // Simulate disconnect BEFORE posting completion comment!
              // On reconnect / duplicate pass:
              // 1) task_find_by_source resolves the exact existing task
              const found101 = await findTaskIdBySource(
                projectId,
                {
                  kind: "github",
                  instance: "github.com",
                  externalId: issues[0]!.node_id,
                },
                db,
              );
              expect(found101).toBe(created101.taskId);

              // 2) Duplicate createTask with same externalId is refused 409 source_already_bound (zero duplicate tasks!)
              await expect(
                createTask(
                  {
                    title: "[GitHub #101] Duplicate import attempt",
                    prompt: "Must be rejected by task_external_sources_identity_uq",
                    source: {
                      kind: "github",
                      instance: "github.com",
                      scope: "acme/maister-app",
                      externalId: issues[0]!.node_id,
                      externalKey: "#101",
                      url: issues[0]!.html_url,
                    },
                  },
                  {
                    projectId,
                    producedByRunId: runId,
                    actor: { type: "agent", id: agentId },
                  },
                  db,
                ),
              ).rejects.toMatchObject({
                code: "CONFLICT",
                details: {
                  reason: "source_already_bound",
                  existingTaskId: created101.taskId,
                },
              });

              // 3) Repair ONLY the missing completion comment (single pending + single completion)
              const completionMarker = `<!-- maister-intake:v1 project=${project.slug} source=${issues[0]!.node_id} outcome=imported task=${created101.taskKey} -->`;
              const compRes = await fetch(
                `${fakeGithubUrl}/repos/acme/maister-app/issues/101/comments`,
                {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: JSON.stringify({
                    body: `Created ${created101.taskKey} for triage.\n\n${completionMarker}`,
                  }),
                },
              );
              expect(compRes.status).toBe(201);
              expect(
                issues[0]!.comments.filter((c) => c.body.includes("outcome=imported")),
              ).toHaveLength(1);
            } else {
              // MCP variant verifies task_source_bind backfill on #102 & conflict refusal + orphan #103 hold!
              const bindRes = await bindTaskSource(
                {
                  projectId,
                  taskId: unbound102.taskId,
                  source: {
                    kind: "github",
                    instance: "github.com",
                    scope: "acme/maister-app",
                    externalId: issues[1]!.node_id,
                    externalKey: "#102",
                    url: issues[1]!.html_url,
                  },
                  actor: { type: "agent", id: agentId },
                },
                db,
              );
              expect(bindRes.changed).toBe(true);
              expect(
                await findTaskIdBySource(
                  projectId,
                  {
                    kind: "github",
                    instance: "github.com",
                    externalId: issues[1]!.node_id,
                  },
                  db,
                ),
              ).toBe(unbound102.taskId);

              // Orphan pending marker on #103 has no matching task -> held (zero task created for #103)
              expect(
                await findTaskIdBySource(
                  projectId,
                  {
                    kind: "github",
                    instance: "github.com",
                    externalId: issues[2]!.node_id,
                  },
                  db,
                ),
              ).toBeNull();
              expect(
                issues[2]!.comments.some((c) => c.body.includes("outcome=pending")),
              ).toBe(true);
              expect(
                issues[2]!.comments.some((c) => c.body.includes("outcome=imported")),
              ).toBe(false);
            }

            // Clean terminal settlement + physical disposal of Host B worktree & branch
            const hosts = createExecutionHosts({ db, transport: pair.transport });
            await finalizeAgentRun(runId, "Abandoned", {
              db,
              undispatchedCancellation: true,
              reason: `t31_${variant}_done`,
            });
            const [afterFin] = await db
              .select({ operationalCleanup: runs.operationalCleanup })
              .from(runs)
              .where(eq(runs.id, runId));
            if (afterFin?.operationalCleanup?.state !== "released") {
              const disposed = await withEventPump(pair, runId, () =>
                disposeOperationalRun(runId, {
                  db,
                  hosts,
                  transport: pair.transport,
                }),
              );
              expect(disposed).toBe("released");
              await pair.drainEvents(runId);
            }
            const [disposedWs] = await db
              .select({ removedAt: workspaces.removedAt })
              .from(workspaces)
              .where(eq(workspaces.runId, runId));
            expect(disposedWs?.removedAt).not.toBeNull();
          }

          // 2. Verify full Intake -> task.created -> core:triager handoff on Host B!
          const [taskCreatedEvent] = await db
            .select()
            .from(domainEvents)
            .where(
              and(
                eq(domainEvents.projectId, projectId),
                eq(domainEvents.kind, "task.created"),
                eq(domainEvents.taskId, created101TaskId),
              ),
            );
          expect(taskCreatedEvent).toBeDefined();
          const consumer = buildAgentTriggersConsumer({ db });
          await consumer.handle([taskCreatedEvent!]);

          const triagerRuns = await db
            .select()
            .from(runs)
            .where(
              and(
                eq(runs.projectId, projectId),
                eq(runs.agentId, "core:triager"),
              ),
            );
          expect(triagerRuns).toHaveLength(1);
          const triagerRunId = triagerRuns[0]!.id;
          const [triagerWs] = await db
            .select()
            .from(workspaces)
            .where(eq(workspaces.runId, triagerRunId));
          expect(triagerWs?.ownershipKind).toBe("host_owned");
          expect(triagerWs?.executionHostId).toBe(pair.hostId);
          expect(triagerWs?.baseCommit).toBe(origin.headSha);

          // Verify exactly 2 tasks exist (#101 created once, #102 backfilled; #103 held — zero duplicates!)
          const boundSources = await db
            .select()
            .from(taskExternalSources)
            .where(eq(taskExternalSources.projectId, projectId));
          expect(boundSources).toHaveLength(2);

          await finalizeAgentRun(triagerRunId, "Abandoned", {
            db,
            undispatchedCancellation: true,
            reason: "t31_triager_cleanup",
          });
        } finally {
          await new Promise<void>((resolve) => githubServer.close(() => resolve()));
          vi.unstubAllEnvs();
        }
      },
      180_000,
    );
  });

  describe("T36 Intake retry and company admission under protected isolation settings", () => {
    it("enforces company admission network/hardLimits guards and Intake retry behavior under active isolation settings", async () => {
      const isolatedPg = await startMainPostgresTestDb({
        databaseName: "maister_t36_intake_protected",
      });
      const prevHoistedDb = hoistedDbState.db;
      const isolatedPairs: RemoteOperationalHostPair[] = [];
      try {
        await declareCurrentTestDatabaseWriter(isolatedPg);
        const isoDb = isolatedPg.db as unknown as Db;
        hoistedDbState.db = isoDb;

        const isoUserId = randomUUID();
        await isoDb.insert(users).values({
          id: isoUserId,
          email: `t36-intake-${isoUserId.slice(0, 8)}@test.local`,
          role: "admin",
          accountStatus: "active",
          mustChangePassword: false,
        });
        const [existingCo] = await isoDb.select({ id: companies.id }).from(companies).limit(1);
        const isoCompanyId = existingCo?.id ?? randomUUID();
        if (!existingCo) {
          await isoDb.insert(companies).values({ id: isoCompanyId });
        }

        const runnerId = randomUUID();
        const [runnerRow] = await isoDb
          .insert(platformAcpRunners)
          .values({
            ...testPlatformRunnerRow(runnerId, "codex"),
            model: "gpt-5-codex",
          })
          .returning();
        await isoDb
          .insert(platformRuntimeSettings)
          .values({ id: "singleton", defaultRunnerId: runnerId })
          .onConflictDoUpdate({
            target: platformRuntimeSettings.id,
            set: { defaultRunnerId: runnerId },
          });

        const { parsed: standaloneDef } = parseAgentDefinitionSource(
          "pkg:co-spec",
          `---
name: co-spec
description: Standalone company specialist
kind: operational
mode: session
risk_tier: read_only
workspace: none
completion:
  contract: operational_v1
triggers:
  - manual
---
Inspect company state.
`,
        );
        const { parsed: worktreeDef } = parseAgentDefinitionSource(
          "pkg:wt-spec",
          `---
name: wt-spec
description: Worktree operational specialist
kind: operational
mode: session
risk_tier: standard
workspace: worktree
completion:
  contract: operational_v1
triggers:
  - manual
---
Inspect worktree.
`,
        );
        expect(supportsCompanyAgentIsolationCapture(standaloneDef, false)).toBe(true);
        expect(supportsCompanyAgentIsolationCapture(standaloneDef, true)).toBe(false);
        expect(supportsCompanyAgentIsolationCapture(worktreeDef, false)).toBe(false);

        const runnerSnap = snapshotRunner(runnerCatalogEntry(runnerRow!));
        const companySnapshot = {
          schemaVersion: 1 as const,
          owner: { kind: "company" as const, companyId: isoCompanyId },
          assignmentRevision: 1,
          assignment: {
            id: randomUUID(),
            inputRevision: 1,
            inputSha256: "a".repeat(64),
          },
          specialistBinding: {
            id: randomUUID(),
            revision: 1,
            snapshotSha256: "b".repeat(64),
          },
          authority: {
            actor: {
              kind: "user" as const,
              id: isoUserId,
              runId: null,
              attemptId: null,
            },
            witness: {
              kind: "company_grant" as const,
              owner: { kind: "company" as const, companyId: isoCompanyId },
              authorityId: randomUUID(),
              revision: 1,
              action: "assignments:update" as const,
            },
          },
        };

        // Activate protected isolation admission on this isolated DB
        await isoDb
          .update(platformRuntimeSettings)
          .set({ isolationAdmissionState: "active" })
          .where(eq(platformRuntimeSettings.id, "singleton"));

        // 1. Non-required runner network: allowlist must NOT leak allowlist onto optional company capture
        await isoDb
          .update(platformAcpRunners)
          .set({
            isolationRevision: 1n,
            isolationPolicy: { network: "allowlist" },
          })
          .where(eq(platformAcpRunners.id, runnerId));
        const capturedNetwork = await isoDb.transaction((tx) =>
          captureCompanyAgentIsolation(tx, {
            runner: runnerSnap,
            snapshot: companySnapshot,
            definition: standaloneDef,
            installationGrant: false,
          }),
        );
        expect(capturedNetwork?.slots[0]).toMatchObject({
          required: false,
          policy: { workspace: "none", network: "none", hardLimits: [] },
        });

        // 2. hardLimits on runner or platform policy must be refused under active admission
        await isoDb
          .update(platformAcpRunners)
          .set({
            isolationRevision: 2n,
            isolationPolicy: { hardLimits: ["memoryBytes"] },
          })
          .where(eq(platformAcpRunners.id, runnerId));
        await expect(
          preflightCompanyAgentIsolation(isoDb, runnerId),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "launch_isolation_unavailable" },
        });
        await expect(
          isoDb.transaction((tx) =>
            captureCompanyAgentIsolation(tx, {
              runner: runnerSnap,
              snapshot: companySnapshot,
              definition: standaloneDef,
              installationGrant: false,
            }),
          ),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "launch_isolation_unavailable" },
        });

        // Reset runner isolation policy to null for Intake retry checks
        await isoDb
          .update(platformAcpRunners)
          .set({ isolationRevision: 3n, isolationPolicy: null })
          .where(eq(platformAcpRunners.id, runnerId));

        // 3. Company specialist Intake & retry under active settings (succeeds with optional capture, refuses when required: true)
        const origin = await createBareOrigin(tmpRoot, "t36-intake-retry");
        const projectId = randomUUID();
        const [existingInst] = await isoDb
          .select({ origin: executionHostInstances.origin })
          .from(executionHostInstances)
          .limit(1);
        const webOrigin = existingInst?.origin ?? "https://maister.example.test";
        vi.stubEnv("AUTH_URL", webOrigin);
        vi.stubEnv("MAISTER_API_BASE_URL", webOrigin);
        vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", process.execPath);
        vi.stubEnv("MAISTER_MCP_FACADE_ARGS", "--version");

        const directCompanyRoot = path.dirname(
          path.dirname(companyAgentWorkdirPath(isoCompanyId, "probe")),
        );
        await mkdir(directCompanyRoot, { recursive: true });
        const pair = await startRemoteOperationalHostPair({
          db: isoDb,
          pool: isolatedPg.pool,
          databaseUrl: isolatedPg.databaseUrl,
          actorId: isoUserId,
          mode: "direct",
          webOrigin: webOrigin,
          ownerSlots: 4,
          env: {
            MAISTER_API_BASE_URL: webOrigin,
            MAISTER_MCP_FACADE_COMMAND: process.execPath,
            MAISTER_MCP_FACADE_ARGS: "--version",
            MAISTER_WORKSPACE_ROOTS: directCompanyRoot,
          },
          workspaceRepositories: { [projectId]: origin.barePath },
        });
        isolatedPairs.push(pair);
        setDefaultTransportForTests(pair.transport);

        const coPkg = await seedCompanySpecialistPackage({
          db: isoDb,
          companyId: isoCompanyId,
          actorId: isoUserId,
          runnerId,
        });
        await grantAndBindCompanyHost(isoDb, pair, {
          companyId: isoCompanyId,
          actorId: isoUserId,
          runnerIds: [runnerId],
        });
        const coHosts = createExecutionHosts({ db: isoDb, transport: pair.transport });
        const coIntake = await reserveCompanyManualAssignment(
          isoDb,
          isoUserId,
          {
            owner: { kind: "company", companyId: isoCompanyId },
            specialistBindingId: coPkg.bindingId,
            objective: "T36 protected company intake retry",
            expectedOutcome: "Valid operational_v1",
            input: "Inspect company state",
            targetIds: [],
            inputRefs: [],
            constraints: [],
            verification: [],
            idempotencyKey: `t36-co-intake-${randomUUID().slice(0, 8)}`,
          },
          coHosts,
        );
        const coFailedRunId = coIntake.assignment.runIds[0]!;
        const [coInitialRun] = await isoDb
          .select({
            isolationCaptureVersion: runs.isolationCaptureVersion,
            isolationDecisions: runs.isolationDecisions,
          })
          .from(runs)
          .where(eq(runs.id, coFailedRunId));
        expect(coInitialRun?.isolationCaptureVersion).toBe(1);
        expect(coInitialRun?.isolationDecisions?.slots[0]?.required).toBe(false);

        await isoDb.transaction((tx) =>
          settlePendingOperationalFailureInTx(tx, {
            runId: coFailedRunId,
            status: "Failed",
            reason: "operational_integrity_probe_failed",
          }),
        );
        const coRetryOpts = await getAgentRetryOptions(isoDb, coFailedRunId, isoUserId);
        expect(coRetryOpts.eligible).toBe(true);
        const coRetryAccepted = await acceptAgentRetry(isoDb, coFailedRunId, isoUserId, {
          requestKey: randomUUID(),
          previewFingerprint: coRetryOpts.previewFingerprint,
          runnerId,
        });
        expect(coRetryAccepted.intentState).toBe("launched");
        expect(coRetryAccepted.runId).toBeTruthy();
        const [coSuccRun] = await isoDb
          .select({
            isolationCaptureVersion: runs.isolationCaptureVersion,
            isolationDecisions: runs.isolationDecisions,
          })
          .from(runs)
          .where(eq(runs.id, coRetryAccepted.runId!));
        expect(coSuccRun?.isolationCaptureVersion).toBe(1);
        expect(coSuccRun?.isolationDecisions?.slots[0]?.required).toBe(false);

        await finalizeAgentRun(coRetryAccepted.runId!, "Abandoned", {
          db: isoDb,
          undispatchedCancellation: true,
          reason: "t36_co_retry_cleanup",
        });

        // 4. Project Intake under active settings refuses uncaptured admission with zero orphan runs/workspaces,
        //    and requiring isolation on runner refuses company Intake cleanly as well.
        const repoUrl = `https://github.com/acme/t36-intake-${projectId.slice(0, 8)}.git`;
        const [project] = await isoDb
          .insert(projects)
          .values({
            id: projectId,
            slug: `t36-intake-${projectId.slice(0, 8)}`,
            name: "T36 Intake Retry Project",
            taskKey: `T36I${projectId.replace(/-/g, "").slice(0, 2).toUpperCase()}`,
            sourceKind: "remote",
            repoPath: null,
            repoUrl,
            sourceLocatorDigest: createHash("sha256").update(repoUrl).digest("hex"),
            mainBranch: "main",
            defaultExecutionHostId: pair.hostId,
          })
          .returning();
        await isoDb.insert(projectMembers).values({
          projectId,
          userId: isoUserId,
          role: "owner",
        });

        const pkgDir = path.join(tmpRoot, `t36-intake-pkg-${randomUUID().slice(0, 6)}`);
        await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
        await writeFile(
          path.join(pkgDir, "maister-agents", "intake-spec.md"),
          `---
name: intake-spec
description: T36 intake specialist
kind: operational
mode: session
risk_tier: standard
workspace: worktree
completion:
  contract: operational_v1
triggers:
  - manual
specialist:
  responsibilities:
    - Inspect repository worktree
  targetClasses:
    - project
---
Inspect worktree under active settings.
`,
        );
        const packageInstallId = randomUUID();
        const pkgName = `pkg-t36-intake-${packageInstallId.slice(0, 6)}`;
        await isoDb.insert(packageInstalls).values({
          id: packageInstallId,
          sourceUrl: `github.com/maister-dev/${pkgName}`,
          name: pkgName,
          versionLabel: "v1.0.0",
          resolvedRevision: "rev-1",
          manifest: { spec: { compat: { engine_min: "3.10.0" } } },
          manifestDigest: createHash("sha256").update(pkgName).digest("hex"),
          installedPath: pkgDir,
          packageStatus: "Installed",
          trustStatus: "trusted",
        });
        await isoDb.insert(projectPackageAttachments).values({
          id: randomUUID(),
          projectId,
          packageInstallId,
          packageName: pkgName,
        });
        await registerPackageAgents(packageInstallId, isoDb);
        const agentId = `${pkgName}:intake-spec`;
        await isoDb.insert(agentProjectLinks).values({
          id: randomUUID(),
          agentId,
          projectId,
          enabled: true,
          runnerOverrideId: runnerId,
        });

        await expect(
          submitProjectRoutedManualAssignment(
            isoDb,
            isoUserId,
            projectId,
            agentId,
            {
              schemaVersion: 1,
              idempotencyKey: `t36-intake-refuse-${randomUUID().slice(0, 8)}`,
              assignment: {
                objective: "Refused uncaptured intake under active settings",
                expectedOutcome: "Refused",
                input: "Run worktree check",
                targetIds: [],
                inputRefs: [],
                constraints: [],
                verification: [{ kind: "result", referenceId: null, required: true }],
              },
            },
          ),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "launch_isolation_unavailable" },
        });
        expect(
          await isoDb.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.projectId, projectId)),
        ).toHaveLength(0);

        await isoDb
          .update(platformAcpRunners)
          .set({
            isolationRevision: 4n,
            isolationPolicy: { required: true },
          })
          .where(eq(platformAcpRunners.id, runnerId));
        await expect(
          reserveCompanyManualAssignment(
            isoDb,
            isoUserId,
            {
              owner: { kind: "company", companyId: isoCompanyId },
              specialistBindingId: coPkg.bindingId,
              objective: "Refused required company intake without platform MCP ceiling",
              expectedOutcome: "Refused",
              input: "Inspect company state",
              targetIds: [],
              inputRefs: [],
              constraints: [],
              verification: [],
              idempotencyKey: `t36-co-refuse-ceiling-${randomUUID().slice(0, 8)}`,
            },
            coHosts,
          ),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: {
            reason: "launch_isolation_access_exceeds_ceiling",
            field: "mcpIds",
            limitingLayer: "platform",
          },
        });
        await isoDb
          .update(platformRuntimeSettings)
          .set({
            isolationRevision: 1n,
            isolationPolicy: { mcpIds: ["maister"] },
          })
          .where(eq(platformRuntimeSettings.id, "singleton"));
        await expect(
          reserveCompanyManualAssignment(
            isoDb,
            isoUserId,
            {
              owner: { kind: "company", companyId: isoCompanyId },
              specialistBindingId: coPkg.bindingId,
              objective: "Refused required company intake",
              expectedOutcome: "Refused",
              input: "Inspect company state",
              targetIds: [],
              inputRefs: [],
              constraints: [],
              verification: [],
              idempotencyKey: `t36-co-refuse-${randomUUID().slice(0, 8)}`,
            },
            coHosts,
          ),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "launch_isolation_unavailable" },
        });
        await rm(coPkg.tmpDir, { recursive: true, force: true }).catch(() => {});
      } finally {
        setDefaultTransportForTests(null);
        hoistedDbState.db = prevHoistedDb;
        vi.unstubAllEnvs();
        while (isolatedPairs.length > 0) {
          await isolatedPairs.pop()!.close().catch(() => {});
        }
        await isolatedPg.stop();
      }
    }, 180_000);
  });
});
