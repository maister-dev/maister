import type { Db } from "@/lib/execution-host/db";
import type { DomainEventRow } from "@/lib/db/schema";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { and, asc, eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { PROTECTED_WORKSPACE_INPUTS } from "../../../../runtime/execution-host-control";
import { WORKSPACE_INTEGRITY } from "../../../../runtime/execution-host-profile";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import { finalizeAgentRun } from "@/lib/agents/finalization";
import { operationalReferenceEvidence } from "@/lib/agents/operational-context";
import { registerPackageAgents } from "@/lib/agents/registry";
import {
  acceptAgentRetry,
  getAgentRetryOptions,
  runAgentRetryAdmissionSweep,
} from "@/lib/agents/retry";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { buildAgentTriggersConsumer } from "@/lib/agents/triggers";
import {
  agentProjectLinks,
  agentSchedules,
  agentTurns,
  agents,
  capabilityImports,
  domainEvents,
  executionAssignments,
  executionCommands,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostInstances,
  executionHostObservations,
  executionHostProjectGrants,
  executionHostProjectReadiness,
  executionHosts,
  flowRevisions,
  flows,
  hitlRequests,
  operationalIntegrityObservations,
  operationalWorkspaceResources,
  packageInstalls,
  platformAcpRunners,
  platformRuntimeSettings,
  projectMembers,
  projectPackageAttachments,
  projects,
  runSessionIncarnations,
  runSessions,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  taskQualifications,
  tasks,
  users,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  bindingDigest,
  projectSource,
} from "@/lib/execution-host/project-binding-authority";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import { workspacePreparationReadySql } from "@/lib/execution-host/workspace-preparation";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { recoverWorkspaceInputCaptures } from "@/lib/execution-host/workspace-input-recovery";
import { promoteNextPending } from "@/lib/scheduler";
import { runAutoLaunchTriagedJob } from "@/lib/scheduler/handlers/auto-launch-triaged";
import { createOrActivateAgentQuestion } from "@/lib/services/agent-question";
import { claimAgentResumeSlot, respondToHitl } from "@/lib/services/hitl";
import { markAbandoned } from "@/lib/runs/state-transitions";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import { reconcileTaskLaunchIntents } from "@/lib/tasks/launch-dispatch";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { getTaskQualificationSummaries } from "@/lib/tasks/qualification-queries";
import { initRepo } from "@/test-support/git-fixture";
import {
  latestAssignment,
  observeAssignmentAdvance,
} from "@/test-support/assignment-progress";
import { qualificationFixture } from "@/test-support/task-qualification";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  REMOTE_OPERATIONAL_TRANSPORT_MODES,
  registerMultiHostOperationalLifecycle,
  startRemoteOperationalHostPair,
  type RemoteOperationalHostPair,
  type RemoteOperationalTransportMode,
} from "@/test-support/remote-operational";

const execFileAsync = promisify(execFile);

vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);

const OPERATIONAL_CORE_FIXTURE = path.resolve(
  __dirname,
  "../../../test-support/fixtures/operational-core",
);
const LEGACY_TRIAGER_FIXTURE = path.resolve(
  __dirname,
  "fixtures/core-package/legacy-triager.md",
);
const MOCK_ACP_FIXTURE = path.resolve(
  __dirname,
  "../../../../supervisor/test/fixtures/mock-acp-lifecycle.mjs",
);

describe("Phase 3: Remote Triager, Pinned repo_read, and Operational HITL", () => {
  let database: StartedPostgresTestDb;
  let adminId: string;
  let tmpRoot: string;
  const activePairs: RemoteOperationalHostPair[] = [];

  beforeAll(async () => {
    tmpRoot = await mkdtemp(path.join(os.tmpdir(), "maister-remote-triager-"));
    database = await startMainPostgresTestDb({
      databaseName: "maister_remote_triager_test",
    });
    const db = database.db as unknown as Db;
    adminId = randomUUID();
    await db.insert(users).values({
      id: adminId,
      email: `triager-admin-${adminId.slice(0, 8)}@test.local`,
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });
  }, 180_000);

  afterEach(async () => {
    vi.unstubAllEnvs();
    const db = database?.db as unknown as Db | undefined;
    if (db) {
      const activeRuns = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          sql`${runs.status} NOT IN ('Done', 'Failed', 'Abandoned', 'Crashed')`,
        );
      for (const r of activeRuns) {
        await finalizeAgentRun(r.id, "Abandoned", {
          db,
          undispatchedCancellation: true,
          reason: "test_teardown",
        }).catch(() => {});
      }
    }
    await new Promise((r) => setTimeout(r, 200));
    while (activePairs.length > 0) {
      const pair = activePairs.pop()!;
      await pair.close().catch(() => {});
    }
  });

  afterAll(async () => {
    await database?.stop();
    await rm(tmpRoot, { recursive: true, force: true });
  });

  async function ensureEnrollmentOrigin(): Promise<string> {
    const db = database.db as unknown as Db;
    const [existing] = await db
      .select({ origin: executionHostInstances.origin })
      .from(executionHostInstances)
      .limit(1);
    const origin = existing?.origin ?? "https://maister.example.test";
    vi.stubEnv("AUTH_URL", origin);
    vi.stubEnv("MAISTER_API_BASE_URL", origin);
    vi.stubEnv("MAISTER_MCP_FACADE_COMMAND", process.execPath);
    vi.stubEnv("MAISTER_MCP_FACADE_ARGS", "--version");
    return origin;
  }

  async function seedRunner(
    db: Db,
    adapter: "claude" | "codex" | "gemini" | "opencode" | "mimo" | "agy",
    model = adapter === "claude" ? "claude-sonnet-4-6" : "test-model",
  ) {
    const runnerId = randomUUID();
    const row = {
      ...testPlatformRunnerRow(runnerId, adapter),
      model,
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

  async function gitHead(repoPath: string): Promise<string> {
    const { stdout } = await execFileAsync("git", ["-C", repoPath, "rev-parse", "HEAD"]);
    return stdout.trim();
  }

  async function createBareOriginWithMain(label: string): Promise<{
    barePath: string;
    workPath: string;
    headSha: string;
  }> {
    const workPath = await initRepo(path.join(tmpRoot, `work-${label}-${randomUUID().slice(0, 8)}`));
    await writeFile(path.join(workPath, "README.md"), `# ${label}\nRemote repo marker: ${label}\n`);
    await execFileAsync("git", ["-C", workPath, "add", "README.md"]);
    await execFileAsync("git", [
      "-C",
      workPath,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "add readme",
    ]);
    const headSha = await gitHead(workPath);
    const barePath = path.join(tmpRoot, `bare-${label}-${randomUUID().slice(0, 8)}.git`);
    await execFileAsync("git", ["clone", "--bare", workPath, barePath]);
    return { barePath, workPath, headSha };
  }

  async function installOperationalCorePackage(
    db: Db,
    projectId: string,
    opts: {
      packageVersion?: string;
      omitTaskQualificationSkill?: boolean;
      legacyTriagerV13?: boolean;
      extraAgent?: { slug: string; content: string };
    } = {},
  ) {
    const pkgDir = path.join(tmpRoot, `core-pkg-${randomUUID().slice(0, 8)}`);
    await cp(OPERATIONAL_CORE_FIXTURE, pkgDir, { recursive: true });
    if (opts.omitTaskQualificationSkill) {
      await rm(path.join(pkgDir, "capability", "skills", "task-qualification"), {
        recursive: true,
        force: true,
      });
    }
    if (opts.legacyTriagerV13) {
      await writeFile(
        path.join(pkgDir, "maister-agents", "triager.md"),
        `---
name: Triager
description: "Historical core/v1.3.0 Triager (default code_delivery)"
workspace: none
mode: session
risk_tier: read_only
triggers:
  - domain_event
  - manual
---
Legacy core/v1.3.0 triager instructions.
`,
      );
    }
    if (opts.extraAgent) {
      await writeFile(
        path.join(pkgDir, "maister-agents", `${opts.extraAgent.slug}.md`),
        opts.extraAgent.content,
      );
    }

    const packageInstallId = randomUUID();
    const version = opts.packageVersion ?? (opts.legacyTriagerV13 ? "v1.3.0" : "v1.6.0");
    const manifestObj = {
      spec: {
        compat: { engine_min: "3.10.0" },
        capabilities: opts.omitTaskQualificationSkill
          ? []
          : [{ id: "core-bundle", path: "capability" }],
      },
    };
    const manifestDigest = createHash("sha256")
      .update(`${packageInstallId}:${version}`)
      .digest("hex");
    await db.insert(packageInstalls).values({
      id: packageInstallId,
      sourceUrl: `github.com/maister-dev/core-${packageInstallId.slice(0, 8)}`,
      name: "core",
      versionLabel: version,
      resolvedRevision: `rev-${version}`,
      manifest: manifestObj,
      manifestDigest,
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId,
      packageInstallId,
      packageName: "core",
    });
    if (!opts.omitTaskQualificationSkill) {
      await db.insert(capabilityImports).values({
        id: randomUUID(),
        projectId,
        capabilityRefId: "core-bundle",
        source: "flow-package",
        versionTag: version,
        resolvedRevision: `rev-${version}`,
        manifestDigest,
        manifest: {},
        installedPath: path.join(pkgDir, "capability"),
        setupStatus: "not_required",
        packageInstallId,
        trustStatus: "trusted",
        packageStatus: "Installed",
      });
    }

    await registerPackageAgents(packageInstallId, db);

    const attachAgent = async (agentId: string, config?: Record<string, unknown>) => {
      await db.insert(agentProjectLinks).values({
        id: randomUUID(),
        agentId,
        projectId,
        enabled: true,
        ...(config ? { config } : {}),
      });
    };

    return { packageInstallId, pkgDir, attachAgent };
  }

  async function seedProject(
    db: Db,
    opts: {
      id?: string;
      sourceKind: "remote" | "local";
      repoPath: string | null;
      defaultExecutionHostId?: string | null;
      autoPlacement?: boolean;
    },
  ) {
    const projectId = opts.id ?? randomUUID();
    const suffix = projectId.slice(0, 8);
    const repoUrl = `https://github.com/acme/triager-${suffix}.git`;
    const sourceLocatorDigest = createHash("sha256").update(repoUrl).digest("hex");
    const [project] = await db
      .insert(projects)
      .values({
        id: projectId,
        slug: `triager-proj-${suffix}`,
        name: `Triager Project ${suffix}`,
        sourceKind: opts.sourceKind,
        repoPath: opts.repoPath,
        repoUrl,
        sourceLocatorDigest: opts.sourceKind === "remote" ? sourceLocatorDigest : null,
        mainBranch: "main",
        branchPrefix: "maister/",
        maisterYamlPath: null,
        taskKey: `TR${suffix.replace(/[^0-9A-Za-z]/g, "").slice(0, 6).toUpperCase()}`,
        nextTaskNumber: 1,
        taskQualificationBaseline: "required",
        defaultExecutionHostId: opts.defaultExecutionHostId ?? null,
        executionHostAutoPlacement: opts.autoPlacement ?? false,
      })
      .returning();
    return project;
  }

  async function grantAndBindHost(
    db: Db,
    pair: RemoteOperationalHostPair,
    projectId: string,
    runnerRows: Array<typeof platformAcpRunners.$inferSelect>,
  ) {
    const [project] = await db
      .select()
      .from(projects)
      .where(eq(projects.id, projectId));
    const lease = await readActiveDeliveryLease(db, pair.hostId);
    expect(project).toBeTruthy();
    expect(lease?.observationId).toBeTruthy();

    const source = projectSource(project!);
    const now = new Date();
    const grantRevision = 1n;

    await db
      .insert(executionHostProjectGrants)
      .values({
        hostId: pair.hostId,
        projectId: project!.id,
        revision: grantRevision,
        approvedByUserId: adminId,
        repositoryId: source.repositoryId,
        sourceRevision: source.sourceRevision,
        bindingDigest: bindingDigest(project!, pair.hostId, null),
        bindingAckGeneration: lease!.generation,
        bindingAckAction: "install",
        appliedAt: now,
      })
      .onConflictDoNothing();

    const profile = executionProfileDigest(lease!);
    for (const runner of runnerRows) {
      await db
        .insert(executionHostProjectReadiness)
        .values({
          hostId: pair.hostId,
          projectId: project!.id,
          runnerId: runner.id,
          grantRevision,
          observationId: lease!.observationId!,
          runnerRevision: projectRunnerRevision(runner),
          effectiveProfileDigest: profile,
          runnerSmokeProfileDigest: projectRunnerSmokeDigest(runner),
          reason: null,
          checkedAt: now,
          expiresAt: new Date(now.getTime() + 300_000),
        })
        .onConflictDoNothing();
    }

    return { grantRevision, lease: lease! };
  }

  async function pushCommitToBareOrigin(
    barePath: string,
    workPath: string,
    fileName: string,
    content: string,
  ): Promise<string> {
    await writeFile(path.join(workPath, fileName), content);
    await execFileAsync("git", ["-C", workPath, "add", fileName]);
    await execFileAsync("git", [
      "-C",
      workPath,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      `update ${fileName}`,
    ]);
    await execFileAsync("git", ["-C", workPath, "push", barePath, "HEAD:main"]);
    return gitHead(workPath);
  }

  async function seedFlow(db: Db, projectId: string, runnerId: string) {
    const flowId = randomUUID();
    const revisionId = randomUUID();
    const flowInstallPath = path.join(tmpRoot, `flow-${flowId.slice(0, 8)}`);
    await mkdir(flowInstallPath, { recursive: true });
    const manifest = {
      schemaVersion: 1,
      name: "Remote Triager Downstream Flow",
      nodes: [
        {
          id: "verify",
          type: "cli",
          action: { command: "true" },
          transitions: { success: "done" },
        },
      ],
    };
    await db.insert(flowRevisions).values({
      id: revisionId,
      flowRefId: flowId,
      source: "local",
      versionLabel: "v1",
      resolvedRevision: "fixture",
      manifestDigest: "a".repeat(64),
      manifest,
      schemaVersion: 1,
      defaultRunnerId: runnerId,
      installedPath: flowInstallPath,
      setupStatus: "not_required",
      packageStatus: "Installed",
      execTrust: "trusted",
    });
    await db.insert(flows).values({
      id: flowId,
      projectId,
      flowRefId: flowId,
      source: "local",
      version: "v1",
      installedPath: flowInstallPath,
      manifest,
      schemaVersion: 1,
      enabledRevisionId: revisionId,
      enablementState: "Enabled",
      trustStatus: "trusted",
    });
    return { flowId, revisionId };
  }

  function operationalResultFence(references: Array<{ kind: "task" | "pr" | "issue" | "commit" | "branch" | "comment" | "other"; id: string; state: "confirmed" | "failed" | "unknown" }> = []): string {
    return [
      "Qualification complete.",
      "```json maister:output",
      JSON.stringify({
        schemaVersion: 1,
        outcome: "success",
        summary: "Triager qualified the task on the assigned remote supervisor.",
        coverage: { state: "complete", remainingKnown: 0 },
        counts: {
          scanned: 1,
          attempted: 1,
          completed: 1,
          failed: 0,
          skipped: 0,
          created: 0,
        },
        references,
        diagnostics: [],
      }),
      "```",
    ].join("\n");
  }

  async function createTask(
    db: Db,
    projectId: string,
    title: string,
    baseBranch = "main",
    promptOverride?: string,
  ) {
    const [task] = await db
      .insert(tasks)
      .values({
        id: randomUUID(),
        projectId,
        number: Math.floor(Math.random() * 100_000) + 1,
        title,
        prompt: promptOverride ?? `Please qualify task: ${title}`,
        status: "Backlog",
        baseBranch,
        createdByUserId: adminId,
      })
      .returning();
    return task;
  }

  async function drivePendingPreparationToGen1(
    db: Db,
    pair: RemoteOperationalHostPair,
    runId: string,
  ) {
    for (let step = 0; step < 120; step++) {
      const [ready] = await db
        .select({ id: runs.id })
        .from(runs)
        .where(
          and(
            eq(runs.id, runId),
            eq(runs.status, "Pending"),
            workspacePreparationReadySql(sql`${runs.id}`),
          ),
        );
      if (ready) break;
      const [currentRun] = await db.select().from(runs).where(eq(runs.id, runId));
      if (!currentRun || currentRun.status !== "Pending") return currentRun;

      const openCmds = await db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.runId, runId));
      for (const cmd of openCmds) {
        if (cmd.state !== "succeeded" && cmd.state !== "failed") {
          await recoverWorkspacePreparation(
            db,
            cmd,
            pair.transport,
            new Date(),
          ).catch((err: unknown) => {
            if (
              err instanceof MaisterError &&
              err.details?.reason === "execution_host_command_not_owned"
            ) {
              return;
            }
            throw err;
          });
        }
      }
      await pair.drainEvents(runId);
      await recoverWorkspaceInputCaptures(db, pair.transport, () => {}, runId);
      await new Promise((r) => setTimeout(r, 35));
    }
    const [run] = await db.select().from(runs).where(eq(runs.id, runId));
    return run;
  }

  it("IT-ROE-07 resolves task_target on assigned host without Web Git, filters operationalReferenceEvidence to worktree-only (Hole 9), enforces fail-closed guards & CAS, and keeps core/v1.3.0 distinct", async () => {
    const db = database.db as unknown as Db;
    const origin = await ensureEnrollmentOrigin();
    const { barePath, headSha } = await createBareOriginWithMain("it-roe-07");
    const { runnerId, row: runnerRow } = await seedRunner(db, "claude");

    const remoteProjId = randomUUID();
    const inaccessibleProjId = randomUUID();
    const legacyProjId = randomUUID();
    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      workspaceRepositories: {
        [remoteProjId]: barePath,
        [inaccessibleProjId]: barePath,
        [legacyProjId]: barePath,
      },
    });
    activePairs.push(pair);

    // 1. Remote project (repoPath = null) — zero local checkout on Web!
    const remoteProj = await seedProject(db, {
      id: remoteProjId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: pair.hostId,
    });
    await grantAndBindHost(db, pair, remoteProj.id, [runnerRow]);
    const core = await installOperationalCorePackage(db, remoteProj.id, {
      extraAgent: {
        slug: "no-ref-reader",
        content: `---
name: NoRefReader
description: "Read-only operational agent without explicit workspace_ref"
kind: operational
completion:
  contract: operational_v1
workspace: repo_read
mode: session
risk_tier: read_only
triggers:
  - manual
---
Read the repo without explicit ref.
`,
      },
    });
    await core.attachAgent("core:triager");
    await core.attachAgent("core:no-ref-reader");

    // Remote no-ref repo_read stays explicitly refused per ADR-251 D1
    await expect(
      launchAgentRun({
        agentId: "core:no-ref-reader",
        projectId: remoteProj.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: pair.hostId },
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.code === "PRECONDITION" &&
        err.details?.reason === "operational_workspace_ref_required",
    );

    const task1 = await createTask(db, remoteProj.id, "Remote task_target resolution");
    const launched = await launchAgentRun({
      agentId: "core:triager",
      projectId: remoteProj.id,
      taskId: task1.id,
      userId: adminId,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in launched && launched.runId).toBeTruthy();
    const runId1 = "runId" in launched ? launched.runId : "";

    const [run1] = await db.select().from(runs).where(eq(runs.id, runId1));
    expect(run1?.status).toBe("Pending");
    expect(run1?.agentWorkspace).toBe("repo_read");
    expect(run1?.taskQualificationSnapshot).toMatchObject({
      version: 1,
      role: "qualifier",
      taskId: task1.id,
      target: "main",
      sha: headSha,
    });

    const [res1] = await db
      .select()
      .from(operationalWorkspaceResources)
      .where(eq(operationalWorkspaceResources.runId, runId1));
    expect(res1?.resourceKind).toBe("ephemeral_checkout");
    expect(res1?.pinnedCommit).toBe(headSha);

    // 2. Hole 9: operationalReferenceEvidence MUST NOT emit fake refs/heads/main for readOnlyCheckout!
    const otherRunId = randomUUID();
    const evidence = await operationalReferenceEvidence(db, {
      id: otherRunId,
      projectId: remoteProj.id,
    });
    expect(evidence).toEqual([]);

    // 3. Concurrent qualification CAS rejects a duplicate launch on the same task!
    await expect(
      launchAgentRun({
        agentId: "core:triager",
        projectId: remoteProj.id,
        taskId: task1.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: pair.hostId },
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.code === "CONFLICT" &&
        err.details?.reason === "retry_task_busy",
    );

    // 4. Local project whose repoPath does NOT exist on Host A still resolves on Host B without Web Git!
    const inaccessibleLocalProj = await seedProject(db, {
      id: inaccessibleProjId,
      sourceKind: "local",
      repoPath: "/nonexistent/host-a-no-checkout-path",
      defaultExecutionHostId: pair.hostId,
    });
    await grantAndBindHost(db, pair, inaccessibleLocalProj.id, [runnerRow]);
    const coreLocal = await installOperationalCorePackage(db, inaccessibleLocalProj.id);
    await coreLocal.attachAgent("core:triager");
    const task2 = await createTask(db, inaccessibleLocalProj.id, "Inaccessible local path on Host A");
    const launched2 = await launchAgentRun({
      agentId: "core:triager",
      projectId: inaccessibleLocalProj.id,
      taskId: task2.id,
      userId: adminId,
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in launched2 && launched2.runId).toBeTruthy();
    const [run2] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, "runId" in launched2 ? launched2.runId : ""));
    expect(run2?.taskQualificationSnapshot?.sha).toBe(headSha);

    // 5. Stale/revoked grant fails closed!
    await db
      .update(executionHostProjectGrants)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(executionHostProjectGrants.hostId, pair.hostId),
          eq(executionHostProjectGrants.projectId, inaccessibleLocalProj.id),
        ),
      );
    const task3 = await createTask(db, inaccessibleLocalProj.id, "After grant revoked");
    await expect(
      launchAgentRun({
        agentId: "core:triager",
        projectId: inaccessibleLocalProj.id,
        taskId: task3.id,
        userId: adminId,
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        (err.details?.reason === "host_ineligible" ||
          err.details?.reason === "project_binding_required"),
    );

    // 6. core/v1.3.0 (code_delivery) remains distinct from core/v1.6.0 (operational)
    const legacyProj = await seedProject(db, {
      id: legacyProjId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: pair.hostId,
    });
    await grantAndBindHost(db, pair, legacyProj.id, [runnerRow]);
    const legacyCore = await installOperationalCorePackage(db, legacyProj.id, {
      legacyTriagerV13: true,
    });
    await legacyCore.attachAgent("core:triager");
    const legacyEffective = await resolveEffectiveAgentDefinition(
      { agentId: "core:triager", projectId: legacyProj.id },
      db,
    );
    const v16Effective = await resolveEffectiveAgentDefinition(
      { agentId: "core:triager", projectId: remoteProj.id },
      db,
    );
    const [v13Install] = await db
      .select({ versionLabel: packageInstalls.versionLabel })
      .from(packageInstalls)
      .where(eq(packageInstalls.id, legacyCore.packageInstallId));
    expect(v13Install?.versionLabel).toBe("v1.3.0");
    expect(legacyEffective.parsed.kind).toBe("code_delivery");
    expect(v16Effective.parsed.kind).toBe("operational");
  }, 90_000);

  describe("IT-ROE-08 pinned core:triager readOnlyCheckout across transports", () => {
  it.each(REMOTE_OPERATIONAL_TRANSPORT_MODES)(
    "IT-ROE-08 [%s] launches pinned core:triager with readOnlyCheckout, verifies HEAD===frozenSHA, delivers task-qualification skill, handles task.created/triage_requeued triggers, and enforces wrapper & skill guards",
    async (mode: RemoteOperationalTransportMode) => {
      const db = database.db as unknown as Db;
      const origin = await ensureEnrollmentOrigin();
      const { barePath, headSha } = await createBareOriginWithMain(`it-roe-08-${mode}`);
      const { row: runnerRow } = await seedRunner(db, "claude");

      const projIdForDirect = randomUUID();
      const noSkillProjId = randomUUID();
      const pair = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode,
        ownerSlots: 3,
        webOrigin: origin,
        workspaceRepositories: {
          [projIdForDirect]: barePath,
          [noSkillProjId]: barePath,
        },
        env: {
          MAISTER_API_BASE_URL: origin,
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
        fixtureAdapters: ["claude"],
        fixtureArgs: ["--supports-resume"],
      });
      activePairs.push(pair);

      if (mode === "direct") {
        vi.stubEnv("MAISTER_SUPERVISOR_URL", pair.supervisor.url);
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", pair.hostKey);
        vi.stubEnv(
          "MAISTER_SELECTED_EXECUTION_HOST_PROJECTS",
          `${projIdForDirect},${noSkillProjId}`,
        );
      } else {
        delete process.env.MAISTER_SUPERVISOR_URL;
        delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
        delete process.env.MAISTER_SELECTED_EXECUTION_HOST_PROJECTS;
      }

      const project = await seedProject(db, {
        id: projIdForDirect,
        sourceKind: mode === "direct" ? "local" : "remote",
        repoPath: mode === "direct" ? "/nonexistent/host-a-direct-no-checkout" : null,
        defaultExecutionHostId: mode === "direct" ? null : pair.hostId,
      });

      if (mode !== "direct") {
        await grantAndBindHost(db, pair, project.id, [runnerRow]);
      }

      const core = await installOperationalCorePackage(db, project.id);
      await core.attachAgent("core:triager");

      // 1. Trigger via task.created with two matching schedules: only lowest-id schedule wins, duplicate event dedups!
      const schedLowId = `00000000-0000-4000-8000-${randomUUID().slice(-12)}`;
      const schedHighId = `ffffffff-ffff-4fff-bfff-${randomUUID().slice(-12)}`;
      await db.insert(agentSchedules).values([
        {
          id: schedLowId,
          agentId: "core:triager",
          projectId: project.id,
          triggerType: "event",
          eventMatch: { kinds: ["task.created", "task.triage_requeued"] },
          enabled: true,
        },
        {
          id: schedHighId,
          agentId: "core:triager",
          projectId: project.id,
          triggerType: "event",
          eventMatch: { kinds: ["task.created", "task.triage_requeued"] },
          enabled: true,
        },
      ]);

      const task = await createTask(db, project.id, `Event triaged task (${mode})`);
      const [ev] = await db
        .insert(domainEvents)
        .values({
          kind: "task.created",
          projectId: project.id,
          taskId: task.id,
          actorType: "user",
          actorId: adminId,
          payload: { title: task.title },
          occurredAt: new Date(),
        })
        .returning();

      const consumer = buildAgentTriggersConsumer({ db });
      await consumer.handle([ev as unknown as DomainEventRow]);
      // Duplicate delivery of the same task.created event MUST NOT create a second Run!
      await consumer.handle([ev as unknown as DomainEventRow]);

      const triggeredRuns = await db
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, project.id), eq(runs.taskId, task.id)));
      expect(triggeredRuns).toHaveLength(1);
      const triagerRunId = triggeredRuns[0]!.id;
      expect(triggeredRuns[0]!.agentScheduleId).toBe(schedLowId);
      expect(triggeredRuns[0]!.taskQualificationSnapshot?.sha).toBe(headSha);

      // 2. Drive prepare(readOnlyCheckout) -> capture(0) -> materialize(task-qualification skill) -> advance(1)
      const preparedRun = await drivePendingPreparationToGen1(db, pair, triagerRunId);
      expect(preparedRun?.operationalIntegrityBaseline?.version).toBe(3);
      expect(preparedRun?.operationalIntegrityBaseline?.generation).toBe(1);
      expect(preparedRun?.operationalIntegrityBaseline?.resourceKind).toBe("ephemeral_checkout");
      expect(preparedRun?.operationalIntegrityBaseline?.head).toBe(headSha);
      expect(
        preparedRun?.projectAgentProfile?.addressedPackageSkills?.some(
          (s) => s.slug === "task-qualification",
        ),
      ).toBe(true);

      // 3. Promote and dispatch on Host B (verifies pre_create, readOnlySession, task-qualification skill home, scoped MCP)
      const hosts = createExecutionHosts({ db, transport: pair.transport });
      const promoted = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: async () => {},
      });
      expect(promoted.promotedRunId).toBe(triagerRunId);
      const [promotedRun] = await db
        .select({ executionAssignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, triagerRunId));
      const stopPump = new AbortController();
      const pump = (async () => {
        while (!stopPump.signal.aborted) {
          await pair.drainEvents(triagerRunId).catch(() => {});
          await new Promise((r) => setTimeout(r, 40));
        }
      })();
      try {
        await startAgentSession(triagerRunId, {
          db,
          assignmentId: promotedRun!.executionAssignmentId,
          executionHosts: hosts,
        });
      } finally {
        stopPump.abort();
        await pump.catch(() => {});
      }
      await pair.drainEvents(triagerRunId);
      const [dispatchedSession] = await db
        .select({ acpSessionId: runSessions.acpSessionId })
        .from(runSessions)
        .where(eq(runSessions.runId, triagerRunId));
      expect(dispatchedSession?.acpSessionId).toBeTruthy();

      // Confirm session.create enforces readOnlySession=true and injects platform MCP
      const [createCmd] = await db
        .select({ payload: executionCommands.payload })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, triagerRunId),
            eq(executionCommands.kind, "session.create"),
          ),
        );
      const createPayload = createCmd?.payload as {
        readOnlySession?: boolean;
        mcpServerCount?: number;
      } | null;
      expect(createPayload?.readOnlySession).toBe(true);
      expect(createPayload?.mcpServerCount).toBeGreaterThanOrEqual(1);

      // Verify task.triage_requeued also dispatches cleanly on a second task
      const taskRequeue = await createTask(db, project.id, `Requeued task (${mode})`);
      const [requeueEv] = await db
        .insert(domainEvents)
        .values({
          kind: "task.triage_requeued",
          projectId: project.id,
          taskId: taskRequeue.id,
          actorType: "user",
          actorId: adminId,
          payload: { reason: "manual_requeue" },
          occurredAt: new Date(),
        })
        .returning();
      await consumer.handle([requeueEv as unknown as DomainEventRow]);
      const requeueRuns = await db
        .select()
        .from(runs)
        .where(and(eq(runs.projectId, project.id), eq(runs.taskId, taskRequeue.id)));
      expect(requeueRuns).toHaveLength(1);
      expect(requeueRuns[0]!.taskQualificationSnapshot?.sha).toBe(headSha);

      // 4. Missing task-qualification skill fails closed before workspace creation!
      const noSkillProj = await seedProject(db, {
        id: noSkillProjId,
        sourceKind: mode === "direct" ? "local" : "remote",
        repoPath: mode === "direct" ? "/nonexistent/no-skill" : null,
        defaultExecutionHostId: mode === "direct" ? null : pair.hostId,
      });
      if (mode !== "direct") {
        await grantAndBindHost(db, pair, noSkillProj.id, [runnerRow]);
      }
      const noSkillCore = await installOperationalCorePackage(db, noSkillProj.id, {
        omitTaskQualificationSkill: true,
      });
      await noSkillCore.attachAgent("core:triager");
      const noSkillTask = await createTask(db, noSkillProj.id, "Missing skill");
      await expect(
        launchAgentRun({
          agentId: "core:triager",
          projectId: noSkillProj.id,
          taskId: noSkillTask.id,
          userId: adminId,
          trigger: { source: "manual" },
          db,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof MaisterError &&
          err.code === "PRECONDITION" &&
          err.details?.reason === "package_skill_view_integrity",
      );
      const noSkillRuns = await db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.projectId, noSkillProj.id));
      expect(noSkillRuns).toHaveLength(0);
    },
    120_000,
  );
  });

  it("IT-EDGE-ROE-01 refuses readOnlyCheckout with read_only_process_unavailable when host lacks workspace.protected-inputs.v1", async () => {
    const db = database.db as unknown as Db;
    const origin = await ensureEnrollmentOrigin();
    const { barePath } = await createBareOriginWithMain("edge-roe-01-wrapper");
    const { row: runnerRow } = await seedRunner(db, "claude");

    const projId = randomUUID();
    const pairNoWrapper = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      workspaceRepositories: { [projId]: barePath },
      omitOperations: [PROTECTED_WORKSPACE_INPUTS],
    });
    activePairs.push(pairNoWrapper);

    const project = await seedProject(db, {
      id: projId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: pairNoWrapper.hostId,
    });
    await grantAndBindHost(db, pairNoWrapper, project.id, [runnerRow]);
    const core = await installOperationalCorePackage(db, project.id);
    await core.attachAgent("core:triager");
    const task = await createTask(db, project.id, "Wrapper missing check");

    await expect(
      launchAgentRun({
        agentId: "core:triager",
        projectId: project.id,
        taskId: task.id,
        userId: adminId,
        placement: { kind: "pinned", executionHostId: pairNoWrapper.hostId },
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "read_only_process_unavailable",
    );

    const phantomRuns = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.projectId, project.id));
    expect(phantomRuns).toHaveLength(0);
  }, 60_000);

  it("IT-ROE-09 & IT-EDGE-ROE-07 enforce session_resume gate, require positive retirement before NeedsInputIdle & slot release, keep ACP permissions separate, validate Ask v2 media capability, and cancel cleanly", async () => {
    const db = database.db as unknown as Db;
    const origin = await ensureEnrollmentOrigin();
    const { barePath } = await createBareOriginWithMain("it-roe-09");
    const { row: claudeRunner } = await seedRunner(db, "claude", "claude-sonnet-4-6");
    const { runnerId: geminiRunnerId, row: geminiRunner } = await seedRunner(db, "gemini");
    const { runnerId: opencodeRunnerId, row: opencodeRunner } = await seedRunner(db, "opencode");
    const { runnerId: mimoRunnerId, row: mimoRunner } = await seedRunner(db, "mimo");
    const { runnerId: agyRunnerId, row: agyRunner } = await seedRunner(db, "agy");

    // 1-slot remote supervisor so we can prove a queued unrelated Run consumes the freed slot when Triager parks!
    const projId = randomUUID();
    const pair = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      ownerSlots: 1,
      workspaceRepositories: { [projId]: barePath },
      env: {
        MAISTER_API_BASE_URL: origin,
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--hang-prompt", "--supports-resume"],
    });
    activePairs.push(pair);

    const project = await seedProject(db, {
      id: projId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: pair.hostId,
    });
    await grantAndBindHost(db, pair, project.id, [
      claudeRunner,
      geminiRunner,
      opencodeRunner,
      mimoRunner,
      agyRunner,
    ]);
    const core = await installOperationalCorePackage(db, project.id, {
      extraAgent: {
        slug: "none-hitl",
        content: `---
name: NoneHitl
description: "Repository-free operational agent with HITL"
kind: operational
completion:
  contract: operational_v1
workspace: none
mode: session
risk_tier: read_only
triggers:
  - manual
---
Ask human if needed.
`,
      },
    });
    await core.attachAgent("core:triager");
    await core.attachAgent("core:none-hitl");

    // 1. Refuse all 4 *_pending_smoke adapters for interactive qualifier profile before workspace creation
    const pendingSmokeTask = await createTask(db, project.id, "Pending smoke refusal");
    for (const badRunnerId of [geminiRunnerId, opencodeRunnerId, mimoRunnerId, agyRunnerId]) {
      await expect(
        launchAgentRun({
          agentId: "core:triager",
          projectId: project.id,
          taskId: pendingSmokeTask.id,
          userId: adminId,
          launchOverrideRunnerId: badRunnerId,
          placement: { kind: "pinned", executionHostId: pair.hostId },
          trigger: { source: "manual" },
          db,
        }),
      ).rejects.toSatisfy(
        (err: unknown) =>
          err instanceof MaisterError &&
          err.details?.reason === "adapter_resume_unsupported",
      );
    }

    // 2. P-None-HITL with a *_pending_smoke adapter (gemini) refuses at ask_human time with adapter_resume_unsupported
    const noneHitlProbe = await launchAgentRun({
      agentId: "core:none-hitl",
      projectId: project.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunner.id,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    const noneGeminiRunId = "runId" in noneHitlProbe ? noneHitlProbe.runId : "";
    await db
      .update(runs)
      .set({ status: "Running", taskId: pendingSmokeTask.id })
      .where(eq(runs.id, noneGeminiRunId));
    await db
      .update(runSessions)
      .set({
        runnerSnapshot: {
          id: geminiRunner.id,
          adapter: "gemini",
          model: geminiRunner.model,
          provider: geminiRunner.provider,
          permissionPolicy: geminiRunner.permissionPolicy,
          capabilityAgent: "gemini",
        } as unknown as typeof runSessions.$inferInsert.runnerSnapshot,
      })
      .where(eq(runSessions.runId, noneGeminiRunId));
    await expect(
      createOrActivateAgentQuestion(
        {
          projectId: project.id,
          taskId: pendingSmokeTask.id,
          sourceRunId: noneGeminiRunId,
          sourceAgentId: "core:none-hitl",
          question: "Can gemini pause?",
          schema: {
            schemaVersion: 1,
            fields: [
              { name: "ans", label: "Answer", type: "string", required: true },
            ],
          },
          reTriggerMode: "agent",
        },
        { db },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "adapter_resume_unsupported",
    );
    // Cancel the synthetic probe run so the 1 host slot is free for Triager
    await finalizeAgentRun(noneGeminiRunId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "test_cleanup",
    });

    // 3. Launch Triager (claude, session_resume) on the 1-slot Host B
    const triagerTask = await createTask(db, project.id, "Triager checkpoint & slot handoff");
    const launched = await launchAgentRun({
      agentId: "core:triager",
      projectId: project.id,
      taskId: triagerTask.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunner.id,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    const triagerRunId = "runId" in launched ? launched.runId : "";
    await drivePendingPreparationToGen1(db, pair, triagerRunId);

    // While Triager holds the single Host B slot, an unrelated none-hitl launch is refused with capacity!
    await expect(
      launchAgentRun({
        agentId: "core:none-hitl",
        projectId: project.id,
        userId: adminId,
        launchOverrideRunnerId: claudeRunner.id,
        placement: { kind: "pinned", executionHostId: pair.hostId },
        trigger: { source: "manual" },
        db,
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "launch_execution_host_capacity",
    );

    // Start Triager session on Host B (it holds prompt open via --hang-prompt waiting for checkpoint)
    const hosts = createExecutionHosts({ db, transport: pair.transport });
    const promoted = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(promoted.promotedRunId).toBe(triagerRunId);
    const [promotedRow] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, triagerRunId));
    const stopPromptPump = new AbortController();
    const promptPump = (async () => {
      while (!stopPromptPump.signal.aborted) {
        await pair.drainEvents(triagerRunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    const sessionPromise = startAgentSession(triagerRunId, {
      db,
      assignmentId: promotedRow!.executionAssignmentId,
      executionHosts: hosts,
    });

    // Wait for active session + prompt command on Host B
    let activePromptReady = false;
    for (let i = 0; i < 100; i++) {
      const [inc] = await db
        .select()
        .from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.runId, triagerRunId));
      const [cmd] = await db
        .select()
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, triagerRunId),
            eq(executionCommands.kind, "session.prompt"),
          ),
        );
      if (inc?.acpSessionId && cmd) {
        activePromptReady = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    expect(activePromptReady).toBe(true);

    // Positive retirement check: while the live ACP process is unretired, quiescence is NOT proven!
    const { assertAgentExecutionQuiescent } = await import(
      "@/lib/agents/execution-quiescence"
    );
    const [runningBeforeAsk] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, triagerRunId));
    await expect(
      assertAgentExecutionQuiescent(
        db,
        {
          id: triagerRunId,
          executionAssignmentId: runningBeforeAsk!.executionAssignmentId,
        },
        undefined,
        hosts,
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        (err.details?.reason === "agent_execution_quiescence_unproven" ||
          err.details?.reason === "agent_execution_not_quiescent"),
    );

    // Structured Ask v2 media question fails closed when runner tuple is not qualified on Host B
    vi.stubEnv("MAISTER_R3_TASK_FILE_QUESTIONS", "1");
    await expect(
      createOrActivateAgentQuestion(
        {
          projectId: project.id,
          taskId: triagerTask.id,
          sourceRunId: triagerRunId,
          sourceAgentId: "core:triager",
          question: "Attach screenshot please",
          schema: {
            kind: "structured_ask",
            version: 2,
            sections: [
              {
                id: "sec1",
                title: "Context",
                questions: [
                  {
                    id: "file1",
                    kind: "file",
                    label: "Screenshot",
                    required: true,
                    accept: ["image/png"],
                  },
                ],
              },
            ],
          } as unknown as Parameters<typeof createOrActivateAgentQuestion>[0]["schema"],
          reTriggerMode: "agent",
        },
        { db, executionHosts: hosts },
      ),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "structured_ask_version_unavailable",
    );

    // Open ACP tool permission stays strictly separate from business ask_human!
    const openPermissionId = randomUUID();
    await db.insert(hitlRequests).values({
      id: openPermissionId,
      runId: triagerRunId,
      stepId: "agent",
      kind: "permission",
      prompt: "Allow bash?",
      schema: {
        kind: "permission",
        requestId: "perm-req-1",
        options: [{ optionId: "allow_once", name: "Allow once", kind: "allow_once" }],
      },
    });

    // 4. Call ask_human: checkpoints original ACP handle, retires process, moves Running -> NeedsInput -> NeedsInputIdle, frees slot!
    let askResult: Awaited<ReturnType<typeof createOrActivateAgentQuestion>>;
    try {
      askResult = await createOrActivateAgentQuestion(
        {
          projectId: project.id,
          taskId: triagerTask.id,
          sourceRunId: triagerRunId,
          sourceAgentId: "core:triager",
          question: "Which environment should this target?",
          schema: {
            schemaVersion: 1,
            fields: [
              {
                name: "env",
                label: "Target environment",
                type: "enum",
                required: true,
                options: ["staging", "production"],
              },
            ],
          },
          reTriggerMode: "agent",
        },
        { db, executionHosts: hosts },
      );
      // Let promptPump keep draining trailing session.exited / prompt receipt events while sessionPromise settles
      await Promise.race([
        sessionPromise.catch(() => {}),
        new Promise((r) => setTimeout(r, 10_000)),
      ]);
    } finally {
      stopPromptPump.abort();
      await promptPump.catch(() => {});
    }

    expect(askResult.activationState).toBe("active");
    const [parkedRun] = await db.select().from(runs).where(eq(runs.id, triagerRunId));
    expect(parkedRun?.status).toBe("NeedsInputIdle");
    const [parkedSession] = await db
      .select({ acpSessionId: runSessions.acpSessionId })
      .from(runSessions)
      .where(eq(runSessions.runId, triagerRunId));
    expect(parkedSession?.acpSessionId).toBeTruthy();

    // Verify open ACP permission was NOT approved or answered by business ask_human!
    const [permAfterAsk] = await db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, openPermissionId));
    expect(permAfterAsk?.respondedAt).toBeNull();
    expect(permAfterAsk?.response).toBeNull();

    const [releasedAssign] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, triagerRunId));
    expect(releasedAssign?.state).toBe("released");
    expect(releasedAssign?.releasedReason).toBe("checkpointed");

    // 5. While Triager is parked in NeedsInputIdle, an unrelated Run NOW consumes the freed Host B slot!
    const unrelatedLaunch = await launchAgentRun({
      agentId: "core:none-hitl",
      projectId: project.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunner.id,
      placement: { kind: "pinned", executionHostId: pair.hostId },
      trigger: { source: "manual" },
      db,
    });
    expect("runId" in unrelatedLaunch && unrelatedLaunch.runId).toBeTruthy();

    // 6. Cancelling Triager while in NeedsInputIdle closes HITL and disposes workspace cleanly without respawning!
    const stopCancelPump = new AbortController();
    const cancelPump = (async () => {
      while (!stopCancelPump.signal.aborted) {
        await pair.drainEvents(triagerRunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await finalizeAgentRun(triagerRunId, "Abandoned", {
        db,
        executionHosts: hosts,
        closeOpenHitl: true,
        reason: "user_cancelled_while_parked",
      });
    } finally {
      stopCancelPump.abort();
      await cancelPump.catch(() => {});
    }
    const [cancelledRun] = await db.select().from(runs).where(eq(runs.id, triagerRunId));
    expect(cancelledRun?.status).toBe("Abandoned");
    const [closedHitl] = await db
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, askResult.hitlRequestId));
    expect(closedHitl?.respondedAt).not.toBeNull();
  }, 120_000);

  it("IT-ROE-10 & IT-EDGE-ROE-08 resume the original Triager Run on original Host B only, enforce host capacity & pre_resume integrity, block tampered paused checkout with quarantine, and refuse revoked grant without false quarantine", async () => {
    const db = database.db as unknown as Db;
    const origin = await ensureEnrollmentOrigin();
    const { barePath } = await createBareOriginWithMain("it-roe-10");
    const { row: claudeRunner } = await seedRunner(db, "claude", "claude-sonnet-4-6");
    const projId = randomUUID();
    const sessionStateDir = path.join(tmpRoot, `acp-state-${randomUUID().slice(0, 8)}`);
    await mkdir(sessionStateDir, { recursive: true });
    const responseTextFile = path.join(tmpRoot, `triager-reply-${randomUUID().slice(0, 8)}.txt`);
    await writeFile(responseTextFile, operationalResultFence(), "utf8");

    // Host B (1-slot, executes Triager) + Host C (2-slot, idle — must NEVER steal Host B's parked resume!)
    const hostB = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      ownerSlots: 1,
      registerLifecycle: false,
      workspaceRepositories: { [projId]: barePath },
      env: {
        MAISTER_API_BASE_URL: origin,
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--supports-resume", "--session-state-dir", sessionStateDir],
    });
    activePairs.push(hostB);
    const hostC = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      ownerSlots: 2,
      registerLifecycle: false,
      workspaceRepositories: { [projId]: barePath },
      env: {
        MAISTER_API_BASE_URL: origin,
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--supports-resume"],
    });
    activePairs.push(hostC);
    await registerMultiHostOperationalLifecycle([hostB, hostC]);

    const project = await seedProject(db, {
      id: projId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: hostB.hostId,
    });
    await db
      .insert(projectMembers)
      .values({ id: randomUUID(), projectId: project.id, userId: adminId, role: "owner" })
      .onConflictDoNothing();
    await grantAndBindHost(db, hostB, project.id, [claudeRunner]);
    await grantAndBindHost(db, hostC, project.id, [claudeRunner]);
    const { flowId } = await seedFlow(db, project.id, claudeRunner.id);
    const core = await installOperationalCorePackage(db, project.id, {
      extraAgent: {
        slug: "none-slot-filler",
        content: `---
name: NoneSlotFiller
description: "Occupies a host slot for capacity tests"
kind: operational
completion:
  contract: operational_v1
workspace: none
mode: session
risk_tier: read_only
triggers:
  - manual
---
Hold slot briefly.
`,
      },
    });
    await core.attachAgent("core:triager");
    await core.attachAgent("core:none-slot-filler");

    const hostsB = createExecutionHosts({ db, transport: hostB.transport });

    async function launchAndParkTriager(
      label: string,
      delayMs = 5_000,
    ): Promise<{
      taskId: string;
      runId: string;
      hitlRequestId: string;
      originalAcpSessionId: string;
    }> {
      const fixtureLine = `fixture-output:${JSON.stringify({
        bytes: 0,
        terminalDelayMs: delayMs,
        textFile: responseTextFile,
      })}`;
      const task = await createTask(
        db,
        project.id,
        label,
        "main",
        `Qualify ${label}\n${fixtureLine}`,
      );
      const launched = await launchAgentRun({
        agentId: "core:triager",
        projectId: project.id,
        taskId: task.id,
        userId: adminId,
        launchOverrideRunnerId: claudeRunner.id,
        placement: { kind: "pinned", executionHostId: hostB.hostId },
        trigger: { source: "manual" },
        db,
      });
      const runId = "runId" in launched ? launched.runId : "";
      expect(runId).toBeTruthy();
      await drivePendingPreparationToGen1(db, hostB, runId);

      const promoted = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: async () => {},
      });
      expect(promoted.promotedRunId).toBe(runId);
      const [promotedRow] = await db
        .select({ executionAssignmentId: runs.executionAssignmentId })
        .from(runs)
        .where(eq(runs.id, runId));

      const stopPump = new AbortController();
      const pump = (async () => {
        while (!stopPump.signal.aborted) {
          await hostB.drainEvents(runId).catch(() => {});
          await new Promise((r) => setTimeout(r, 40));
        }
      })();
      const sessionPromise = startAgentSession(runId, {
        db,
        assignmentId: promotedRow!.executionAssignmentId,
        executionHosts: hostsB,
      });

      let originalAcpSessionId = "";
      for (let i = 0; i < 100; i++) {
        const [inc] = await db
          .select()
          .from(runSessionIncarnations)
          .where(eq(runSessionIncarnations.runId, runId));
        const [cmd] = await db
          .select()
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, runId),
              eq(executionCommands.kind, "session.prompt"),
              eq(executionCommands.state, "accepted"),
            ),
          );
        if (inc?.acpSessionId && cmd) {
          originalAcpSessionId = inc.acpSessionId;
          break;
        }
        await new Promise((r) => setTimeout(r, 100));
      }
      expect(originalAcpSessionId).toBeTruthy();

      let ask: Awaited<ReturnType<typeof createOrActivateAgentQuestion>>;
      try {
        ask = await createOrActivateAgentQuestion(
          {
            projectId: project.id,
            taskId: task.id,
            sourceRunId: runId,
            sourceAgentId: "core:triager",
            question: `Clarify target for ${label}?`,
            schema: {
              schemaVersion: 1,
              fields: [
                {
                  name: "targetEnv",
                  label: "Environment",
                  type: "enum",
                  required: true,
                  options: ["staging", "prod"],
                },
              ],
            },
            reTriggerMode: "triage",
          },
          { db, executionHosts: hostsB },
        );
        await Promise.race([
          sessionPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 10_000)),
        ]);
        for (let i = 0; i < 100; i++) {
          await hostB.drainEvents(runId).catch(() => {});
          const [openPrompt] = await db
            .select({ id: executionCommands.id })
            .from(executionCommands)
            .where(
              and(
                eq(executionCommands.runId, runId),
                eq(executionCommands.kind, "session.prompt"),
                sql`(${executionCommands.state} IN ('queued', 'delivering', 'accepted') OR ${executionCommands.applicationState} IN ('pending', 'applying'))`,
              ),
            );
          if (!openPrompt) break;
          await new Promise((r) => setTimeout(r, 50));
        }
        await Promise.race([
          sessionPromise.catch(() => {}),
          new Promise((r) => setTimeout(r, 5_000)),
        ]);
      } finally {
        stopPump.abort();
        await pump.catch(() => {});
      }

      expect(ask.activationState).toBe("active");
      const [parked] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(parked?.status).toBe("NeedsInputIdle");
      return {
        taskId: task.id,
        runId,
        hitlRequestId: ask.hitlRequestId,
        originalAcpSessionId,
      };
    }

    // 1. Launch & park Triager on Host B, then submit human answer (202) + duplicate replay (200)
    const run1 = await launchAndParkTriager("Same-host resume happy path");
    const parked = await latestAssignment(database.pool, run1.runId);

    expect(parked).toEqual({ hostId: hostB.hostId, epoch: 1 });
    const observeResume = () =>
      observeAssignmentAdvance(database.pool, run1.runId, parked!);
    const ansResp1 = await respondToHitl(
      {
        runId: run1.runId,
        hitlRequestId: run1.hitlRequestId,
        body: { response: { targetEnv: "staging" } },
      },
      {
        kind: "user",
        userId: adminId,
        label: "Admin",
        preauthorizedProjectId: project.id,
      },
      { db },
    );
    expect(ansResp1.status).toBe(202);
    const ansBody1 = (await ansResp1.json()) as {
      ok: boolean;
      state?: string;
    };
    expect(ansBody1.ok).toBe(true);
    expect(ansBody1.state).toBe("resume-queued");

    // Duplicate answer replay returns 200 idempotent and NEVER creates a second Run!
    const ansResp2 = await respondToHitl(
      {
        runId: run1.runId,
        hitlRequestId: run1.hitlRequestId,
        body: { response: { targetEnv: "staging" } },
      },
      {
        kind: "user",
        userId: adminId,
        label: "Admin",
        preauthorizedProjectId: project.id,
      },
      { db },
    );
    expect(ansResp2.status).toBe(200);
    const ansBody2 = (await ansResp2.json()) as { idempotent?: boolean };
    expect(ansBody2.idempotent).toBe(true);
    const task1Runs = await db
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.taskId, run1.taskId));
    expect(task1Runs).toHaveLength(1);

    // 2. Occupy Host B's 1 slot while Host C has 2 free slots: resume MUST stay parked on Host B!
    const filler = await launchAgentRun({
      agentId: "core:none-slot-filler",
      projectId: project.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunner.id,
      placement: { kind: "pinned", executionHostId: hostB.hostId },
      trigger: { source: "manual" },
      db,
    });
    const fillerRunId = "runId" in filler ? filler.runId : "";
    expect(fillerRunId).toBeTruthy();

    const saturatedClaim = await claimAgentResumeSlot(db, run1.runId, hostsB);
    expect(saturatedClaim.outcome).toBe("queued");
    const saturatedPromo = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(saturatedPromo.promotedRunId).not.toBe(run1.runId);
    const [stillParkedCap] = await db.select().from(runs).where(eq(runs.id, run1.runId));
    expect(stillParkedCap?.status).toBe("NeedsInputIdle");

    // 3. Mark Host B's delivery lease closed (offline) BEFORE freeing fillerRunId!
    // Even after fillerRunId releases Host B's slot and triggers afterCommit promoteNextPending,
    // resume MUST stay parked on Host B while Host C is online!
    await db
      .update(executionHostDelivery)
      .set({ closedAt: new Date() })
      .where(eq(executionHostDelivery.hostId, hostB.hostId));

    // Cancel filler to free Host B's slot
    await finalizeAgentRun(fillerRunId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "free_slot",
    });

    const offlineClaim = await claimAgentResumeSlot(db, run1.runId, hostsB);
    expect(offlineClaim.outcome).toBe("queued");
    const offlinePromo = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(offlinePromo.promotedRunId).not.toBe(run1.runId);
    const [stillParkedOffline] = await db.select().from(runs).where(eq(runs.id, run1.runId));

    expect(stillParkedOffline?.status).toBe("NeedsInputIdle");
    expect(await observeResume()).toEqual({
      current: parked,
      advancedOnHost: false,
    });

    // Restore Host B's delivery lease -> C3 resumes on original Host B with epoch 2!
    await db
      .update(executionHostDelivery)
      .set({ closedAt: null })
      .where(eq(executionHostDelivery.hostId, hostB.hostId));

    const resumedPromo = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(resumedPromo.promotedRunId).toBe(run1.runId);
    const [resumedRunRow] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, run1.runId));
    const [epoch2Assign] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.id, resumedRunRow!.executionAssignmentId!));
    expect(epoch2Assign?.executionHostId).toBe(hostB.hostId);
    expect(epoch2Assign?.epoch).toBe(2);
    expect(await observeResume()).toEqual({
      current: { hostId: hostB.hostId, epoch: 2 },
      advancedOnHost: true,
    });

    // Submit candidate qualification for run1 & write confirmed operational_v1 output before resumed turn 2
    const run1Token = await issueAgentRunToken({
      agentId: "core:triager",
      projectId: project.id,
      runId: run1.runId,
      db,
    });
    const [run1TaskRow] = await db
      .select({ inputRevision: tasks.qualificationInputRevision })
      .from(tasks)
      .where(eq(tasks.id, run1.taskId));
    const run1Prepared = await prepareTaskQualification(db, {
      projectId: project.id,
      taskId: run1.taskId,
      author: { kind: "agent_run", runId: run1.runId, tokenId: run1Token.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: run1TaskRow!.inputRevision,
        expectedQualificationRevision: null,
        flowId,
        runnerId: claudeRunner.id,
        baseBranch: "main",
        enqueue: false,
        qualification: qualificationFixture(),
      },
    });
    const run1Candidate = await db.transaction((tx) =>
      run1Prepared.apply(tx as unknown as Db),
    );
    await writeFile(
      responseTextFile,
      operationalResultFence([
        { kind: "other", id: run1Candidate.qualificationId, state: "confirmed" },
      ]),
      "utf8",
    );

    // Run resumed session on Host B (with shorter delay for instant completion)
    const stopResumePump = new AbortController();
    const resumePump = (async () => {
      while (!stopResumePump.signal.aborted) {
        await hostB.drainEvents(run1.runId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await startAgentSession(run1.runId, {
        db,
        assignmentId: epoch2Assign!.id,
        executionHosts: hostsB,
      });
    } finally {
      stopResumePump.abort();
      await resumePump.catch(() => {});
    }
    await hostB.drainEvents(run1.runId);

    const [doneRun1] = await db.select().from(runs).where(eq(runs.id, run1.runId));
    expect(doneRun1?.status).toBe("Done");

    // Verify pre_resume integrity observation, resumeSessionId === originalAcpSessionId, and single answer turn!
    const preResumeObs = await db
      .select()
      .from(operationalIntegrityObservations)
      .where(
        and(
          eq(operationalIntegrityObservations.runId, run1.runId),
          eq(operationalIntegrityObservations.verifyPhase, "pre_resume"),
        ),
      );
    expect(preResumeObs.length).toBeGreaterThanOrEqual(1);
    expect(preResumeObs[0]?.verdict).toBe("clean");

    const epoch2Creates = await db
      .select({ payload: executionCommands.payload })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, run1.runId),
          eq(executionCommands.executionAssignmentId, epoch2Assign!.id),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    expect(epoch2Creates).toHaveLength(1);
    expect(
      (epoch2Creates[0]?.payload as { resumeSessionId?: string } | null)
        ?.resumeSessionId,
    ).toBe(run1.originalAcpSessionId);

    const run1Turns = await db
      .select()
      .from(agentTurns)
      .where(eq(agentTurns.runId, run1.runId))
      .orderBy(asc(agentTurns.ordinal));
    expect(run1Turns).toHaveLength(2);
    expect(run1Turns[1]?.variant).toBe("resume");
    expect(run1Turns[1]?.state).toBe("applied");
    expect(run1Turns[1]?.prompt).toContain('"targetEnv":"staging"');

    // 4. Tampered paused checkout blocks pre_resume -> Failed + quarantine without spawning epoch 2 ACP session!
    const run2 = await launchAndParkTriager("Tampered paused checkout");
    await respondToHitl(
      {
        runId: run2.runId,
        hitlRequestId: run2.hitlRequestId,
        body: { response: { targetEnv: "prod" } },
      },
      {
        kind: "user",
        userId: adminId,
        label: "Admin",
        preauthorizedProjectId: project.id,
      },
      { db },
    );
    // Tamper with Host B's physical read-only checkout on disk while paused!
    const [ws2] = await db
      .select({ executionWorkspaceId: workspaces.executionWorkspaceId })
      .from(workspaces)
      .where(eq(workspaces.runId, run2.runId));
    expect(ws2?.executionWorkspaceId).toBeTruthy();
    const [prepCmd2] = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, run2.runId),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    expect(prepCmd2?.id).toBeTruthy();
    const managedWs2Path = path.join(
      hostB.supervisor.runtimeRoot,
      ".maister",
      "managed-workspaces",
      "runs",
      workspaceEvidenceDigest([run2.runId, prepCmd2!.id]),
    );
    await writeFile(
      path.join(managedWs2Path, "tampered.txt"),
      "unauthorized mutation while paused\n",
      "utf8",
    );

    const tamperPromo = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(tamperPromo.promotedRunId).toBe(run2.runId);
    const [tamperRunRow] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, run2.runId));

    const stopTamperPump = new AbortController();
    const tamperPump = (async () => {
      while (!stopTamperPump.signal.aborted) {
        await hostB.drainEvents(run2.runId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await startAgentSession(run2.runId, {
        db,
        assignmentId: tamperRunRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    } finally {
      stopTamperPump.abort();
      await tamperPump.catch(() => {});
    }
    const [tamperedFinal] = await db.select().from(runs).where(eq(runs.id, run2.runId));
    expect(tamperedFinal?.status).toBe("Failed");
    expect(tamperedFinal?.operationalTerminal?.integrity).toBe("changed");
    const epoch2TamperCreates = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, run2.runId),
          eq(executionCommands.executionAssignmentId, tamperRunRow!.executionAssignmentId!),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    expect(epoch2TamperCreates).toHaveLength(0);
    // Clear quarantine so test step 5 can launch cleanly
    await db
      .update(agents)
      .set({ quarantinedAt: null, quarantineReason: null })
      .where(eq(agents.id, "core:triager"));

    // 5. Revoked project grant while paused blocks resume -> Failed WITHOUT epoch-2 mint or false quarantine!
    const run3 = await launchAndParkTriager("Revoked grant while paused");
    await respondToHitl(
      {
        runId: run3.runId,
        hitlRequestId: run3.hitlRequestId,
        body: { response: { targetEnv: "staging" } },
      },
      {
        kind: "user",
        userId: adminId,
        label: "Admin",
        preauthorizedProjectId: project.id,
      },
      { db },
    );
    await db
      .update(executionHostProjectGrants)
      .set({ revokedAt: new Date() })
      .where(
        and(
          eq(executionHostProjectGrants.hostId, hostB.hostId),
          eq(executionHostProjectGrants.projectId, project.id),
        ),
      );
    const stopRevokedPump = new AbortController();
    const revokedPump = (async () => {
      while (!stopRevokedPump.signal.aborted) {
        await hostB.drainEvents(run3.runId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    let revokedPromo: Awaited<ReturnType<typeof promoteNextPending>>;
    try {
      revokedPromo = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: async () => {},
      });
    } finally {
      stopRevokedPump.abort();
      await revokedPump.catch(() => {});
    }
    expect(revokedPromo.promotedRunId).not.toBe(run3.runId);
    const [revokedFinal] = await db.select().from(runs).where(eq(runs.id, run3.runId));
    expect(revokedFinal?.status).toBe("Failed");
    expect(revokedFinal?.operationalTerminal?.integrity).not.toBe("changed");
    const [agentAfterRevoke] = await db
      .select({ quarantinedAt: agents.quarantinedAt })
      .from(agents)
      .where(eq(agents.id, "core:triager"));
    expect(agentAfterRevoke?.quarantinedAt).toBeNull();
    const run3Epoch2Assigns = await db
      .select({ id: executionAssignments.id })
      .from(executionAssignments)
      .where(
        and(
          eq(executionAssignments.runId, run3.runId),
          eq(executionAssignments.epoch, 2),
        ),
      );
    expect(run3Epoch2Assigns).toHaveLength(0);
    const run3Creates = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, run3.runId),
          eq(executionCommands.kind, "session.create"),
        ),
      );
    expect(run3Creates).toHaveLength(1);
  }, 180_000);

  it("IT-ROE-11 & IT-EDGE-ROE-06 publish remote Triager qualification atomically, launch downstream Flow independently on Host C, verify B22 auto-launch accounting, auto_enqueue=off, drift/human precedence, Hole 13 post-clarification sourceFailure, and remote fresh_qualification retry", async () => {
    const db = database.db as unknown as Db;
    const origin = await ensureEnrollmentOrigin();
    const { barePath, workPath, headSha } = await createBareOriginWithMain("it-roe-11");
    const { runnerId: claudeRunnerId, row: claudeRunner } = await seedRunner(
      db,
      "claude",
      "claude-sonnet-4-6",
    );
    const projId = randomUUID();
    const sessionStateDir = path.join(tmpRoot, `acp-state-11-${randomUUID().slice(0, 8)}`);
    await mkdir(sessionStateDir, { recursive: true });
    const resultTextFile = path.join(tmpRoot, `triager-qual-${randomUUID().slice(0, 8)}.txt`);
    await writeFile(resultTextFile, operationalResultFence(), "utf8");

    // Host B runs Triager; Host C independently receives downstream Flow!
    const hostB = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      ownerSlots: 2,
      registerLifecycle: false,
      workspaceRepositories: { [projId]: barePath },
      env: {
        MAISTER_API_BASE_URL: origin,
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--supports-resume", "--session-state-dir", sessionStateDir],
    });
    activePairs.push(hostB);
    const hostC = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      ownerSlots: 2,
      registerLifecycle: false,
      workspaceRepositories: { [projId]: barePath },
      env: {
        MAISTER_API_BASE_URL: origin,
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
      fixtureAdapters: ["claude"],
      fixtureArgs: ["--supports-resume"],
    });
    activePairs.push(hostC);
    await registerMultiHostOperationalLifecycle([hostB, hostC]);

    const project = await seedProject(db, {
      id: projId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: hostB.hostId,
    });
    await db
      .insert(projectMembers)
      .values({ id: randomUUID(), projectId: project.id, userId: adminId, role: "owner" })
      .onConflictDoNothing();
    await grantAndBindHost(db, hostB, project.id, [claudeRunner]);
    await grantAndBindHost(db, hostC, project.id, [claudeRunner]);
    const { flowId } = await seedFlow(db, project.id, claudeRunnerId);
    const core = await installOperationalCorePackage(db, project.id);
    await core.attachAgent("core:triager");

    const hostsB = createExecutionHosts({ db, transport: hostB.transport });

    // --- Part 1: Full 15-step B -> C remote Triager qualification & downstream Flow launch ---
    const t1FixtureLine = `fixture-output:${JSON.stringify({
      bytes: 0,
      terminalDelayMs: 4_000,
      textFile: resultTextFile,
    })}`;
    const taskBC = await createTask(
      db,
      project.id,
      "Remote Triager B->C qualification",
      "main",
      `Implement B->C feature\n${t1FixtureLine}`,
    );
    const launchedBC = await launchAgentRun({
      agentId: "core:triager",
      projectId: project.id,
      taskId: taskBC.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunnerId,
      placement: { kind: "pinned", executionHostId: hostB.hostId },
      trigger: { source: "manual" },
      db,
    });
    const triagerRunId = "runId" in launchedBC ? launchedBC.runId : "";
    await drivePendingPreparationToGen1(db, hostB, triagerRunId);

    const promo1 = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(promo1.promotedRunId).toBe(triagerRunId);
    const [p1Row] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, triagerRunId));

    // Start turn 1 and park via ask_human (reTriggerMode: "triage")
    const stopP1 = new AbortController();
    const pump1 = (async () => {
      while (!stopP1.signal.aborted) {
        await hostB.drainEvents(triagerRunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    const sess1 = startAgentSession(triagerRunId, {
      db,
      assignmentId: p1Row!.executionAssignmentId,
      executionHosts: hostsB,
    });
    for (let i = 0; i < 100; i++) {
      const [cmd] = await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, triagerRunId),
            eq(executionCommands.kind, "session.prompt"),
            eq(executionCommands.state, "accepted"),
          ),
        );
      if (cmd) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    let askBC: Awaited<ReturnType<typeof createOrActivateAgentQuestion>>;
    try {
      askBC = await createOrActivateAgentQuestion(
        {
          projectId: project.id,
          taskId: taskBC.id,
          sourceRunId: triagerRunId,
          sourceAgentId: "core:triager",
          question: "Confirm branch strategy?",
          schema: {
            schemaVersion: 1,
            fields: [
              {
                name: "strategy",
                label: "Strategy",
                type: "enum",
                required: true,
                options: ["feature_branch", "direct"],
              },
            ],
          },
          reTriggerMode: "triage",
        },
        { db, executionHosts: hostsB },
      );
      await Promise.race([
        sess1.catch(() => {}),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
    } finally {
      stopP1.abort();
      await pump1.catch(() => {});
    }

    // Human answers clarification (bumps qualificationInputRevision 1 -> 2)
    const answerBC = await respondToHitl(
      {
        runId: triagerRunId,
        hitlRequestId: askBC.hitlRequestId,
        body: { response: { strategy: "feature_branch" } },
      },
      {
        kind: "user",
        userId: adminId,
        label: "Admin",
        preauthorizedProjectId: project.id,
      },
      { db },
    );
    expect(answerBC.status).toBe(202);

    // Promote resumed Triager on Host B (epoch 2)
    const promo2 = await promoteNextPending({
      db,
      pool: "agent",
      startAgentRun: async () => {},
    });
    expect(promo2.promotedRunId).toBe(triagerRunId);
    const [p2Row] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, triagerRunId));

    // Issue Triager's run token & submit candidate qualification (mirrors MCP triage_set -> ext API)
    const runToken = await issueAgentRunToken({
      agentId: "core:triager",
      projectId: project.id,
      runId: triagerRunId,
      db,
    });
    const [taskBeforeQual] = await db.select().from(tasks).where(eq(tasks.id, taskBC.id));
    expect(taskBeforeQual?.qualificationInputRevision).toBe(2);
    const preparedCandidate = await prepareTaskQualification(db, {
      projectId: project.id,
      taskId: taskBC.id,
      author: {
        kind: "agent_run",
        runId: triagerRunId,
        tokenId: runToken.tokenId,
      },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: taskBeforeQual!.qualificationInputRevision,
        expectedQualificationRevision: null,
        flowId,
        runnerId: claudeRunnerId,
        baseBranch: "main",
        enqueue: true,
        qualification: qualificationFixture(),
      },
    });
    const candidateReceipt = await db.transaction((tx) =>
      preparedCandidate.apply(tx as unknown as Db),
    );
    expect(candidateReceipt.publicationState).toBe("candidate");

    // Write confirmed operational_v1 result referencing candidate.id, then run resumed turn 2!
    await writeFile(
      resultTextFile,
      operationalResultFence([
        {
          kind: "other",
          id: candidateReceipt.qualificationId,
          state: "confirmed",
        },
      ]),
      "utf8",
    );

    // Point project default host to Host C so downstream Flow gets placed on Host C independently!
    await db
      .update(projects)
      .set({ defaultExecutionHostId: hostC.hostId, executionHostAutoPlacement: false })
      .where(eq(projects.id, project.id));

    const stopP2 = new AbortController();
    const pump2 = (async () => {
      while (!stopP2.signal.aborted) {
        await hostB.drainEvents(triagerRunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await startAgentSession(triagerRunId, {
        db,
        assignmentId: p2Row!.executionAssignmentId,
        executionHosts: hostsB,
      });
    } finally {
      stopP2.abort();
      await pump2.catch(() => {});
    }
    await hostB.drainEvents(triagerRunId);

    // Verify Triager settled Done and published candidate -> accepted atomically!
    const [triagerDone] = await db.select().from(runs).where(eq(runs.id, triagerRunId));
    expect(triagerDone?.status).toBe("Done");
    expect(triagerDone?.operationalTerminal?.integrity).toBe("clean");
    const [acceptedTask] = await db.select().from(tasks).where(eq(tasks.id, taskBC.id));
    expect(acceptedTask?.currentQualificationId).toBe(candidateReceipt.qualificationId);
    expect(acceptedTask?.triageStatus).toBe("triaged");
    expect(acceptedTask?.launchMode).toBe("auto");

    // Verify B22: enqueueQualifiedAutomaticTaskLaunch returned explicit v2 enqueue result (and idempotently re-returns it!)
    const autoEnqueued = await enqueueQualifiedAutomaticTaskLaunch(db, taskBC.id);
    expect(autoEnqueued).not.toBeNull();
    expect(autoEnqueued?.basis).toBe("automatic");

    // Reconcile pending source on Host C -> promotes to taskLaunchIntents -> dispatches Flow Run on Host C!
    await reconcilePendingTaskLaunchSources(db);
    await reconcileTaskLaunchIntents(db);
    const [flowIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskBC.id));
    expect(flowIntent).toBeTruthy();
    expect(flowIntent?.runId).toBeTruthy();
    const [downstreamFlowAssign] = await db
      .select()
      .from(executionAssignments)
      .where(eq(executionAssignments.runId, flowIntent!.runId!));
    expect(downstreamFlowAssign?.executionHostId).toBe(hostC.hostId);
    expect(downstreamFlowAssign?.executionHostId).not.toBe(hostB.hostId);
    // Cancel downstream flow run so Host C slot stays clean
    await db
      .update(runs)
      .set({ status: "Abandoned" })
      .where(eq(runs.id, flowIntent!.runId!));

    // --- Part 2: Verify B22 runAutoLaunchTriagedJob counts v2 enqueue as launched (NOT skipped!) ---
    const taskB22 = await createTask(db, project.id, "B22 auto-launch-triaged accounting");
    const humanB22 = await prepareTaskQualification(db, {
      projectId: project.id,
      taskId: taskB22.id,
      author: { kind: "user", userId: adminId, identity: `user:${adminId}` },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        flowId,
        runnerId: claudeRunnerId,
        baseBranch: "main",
        enqueue: true,
        qualification: qualificationFixture(),
      },
    });
    await db.transaction((tx) => humanB22.apply(tx as unknown as Db));
    const jobSummary = await runAutoLaunchTriagedJob({ db });
    expect(jobSummary.launched).toBeGreaterThanOrEqual(1);
    const [b22Req] = await db
      .select()
      .from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.taskId, taskB22.id));
    expect(b22Req).toBeTruthy();

    // --- Part 3: auto_enqueue=off (enqueue: false) leaves task unlaunched ---
    const taskNoAuto = await createTask(db, project.id, "auto_enqueue=off stays unlaunched");
    const humanNoAuto = await prepareTaskQualification(db, {
      projectId: project.id,
      taskId: taskNoAuto.id,
      author: { kind: "user", userId: adminId, identity: `user:${adminId}` },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        flowId,
        runnerId: claudeRunnerId,
        baseBranch: "main",
        enqueue: false,
        qualification: qualificationFixture(),
      },
    });
    await db.transaction((tx) => humanNoAuto.apply(tx as unknown as Db));
    const noAutoEnqueue = await enqueueQualifiedAutomaticTaskLaunch(db, taskNoAuto.id);
    expect(noAutoEnqueue).toBeNull();
    const noAutoReqs = await db
      .select({ id: taskLaunchRequests.id })
      .from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.taskId, taskNoAuto.id));
    expect(noAutoReqs).toHaveLength(0);

    // --- Part 4: Missing confirmed `other` reference rejected (qualification_reference_missing) ---
    await db
      .update(projects)
      .set({ defaultExecutionHostId: hostB.hostId })
      .where(eq(projects.id, project.id));
    const taskMissingRef = await createTask(
      db,
      project.id,
      "Missing confirmed reference",
      "main",
      `No reference\nfixture-output:${JSON.stringify({ bytes: 0, terminalDelayMs: 500, textFile: resultTextFile })}`,
    );
    await writeFile(resultTextFile, operationalResultFence([]), "utf8");
    const launchedMissingRef = await launchAgentRun({
      agentId: "core:triager",
      projectId: project.id,
      taskId: taskMissingRef.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunnerId,
      placement: { kind: "pinned", executionHostId: hostB.hostId },
      trigger: { source: "manual" },
      db,
    });
    const missingRefRunId = "runId" in launchedMissingRef ? launchedMissingRef.runId : "";
    await drivePendingPreparationToGen1(db, hostB, missingRefRunId);
    const mrPromo = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
    expect(mrPromo.promotedRunId).toBe(missingRefRunId);
    const [mrRow] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, missingRefRunId));
    const mrTok = await issueAgentRunToken({
      agentId: "core:triager",
      projectId: project.id,
      runId: missingRefRunId,
      db,
    });
    const mrPrepared = await prepareTaskQualification(db, {
      projectId: project.id,
      taskId: taskMissingRef.id,
      author: { kind: "agent_run", runId: missingRefRunId, tokenId: mrTok.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        flowId,
        runnerId: claudeRunnerId,
        baseBranch: "main",
        enqueue: false,
        qualification: qualificationFixture(),
      },
    });
    const mrCandidate = await db.transaction((tx) => mrPrepared.apply(tx as unknown as Db));
    const stopMr = new AbortController();
    const mrPump = (async () => {
      while (!stopMr.signal.aborted) {
        await hostB.drainEvents(missingRefRunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await startAgentSession(missingRefRunId, {
        db,
        assignmentId: mrRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    } finally {
      stopMr.abort();
      await mrPump.catch(() => {});
    }
    const [mrQualAfter] = await db
      .select()
      .from(taskQualifications)
      .where(eq(taskQualifications.id, mrCandidate.qualificationId));
    expect(mrQualAfter?.publicationState).toBe("rejected");
    expect(mrQualAfter?.publicationReason).toBe("qualification_reference_missing");

    // --- Part 5: Tip drift during qualification rejects candidate as qualification_evidence_stale ---
    const taskDrift = await createTask(
      db,
      project.id,
      "Tip drift during triage",
      "main",
      `Drift test\nfixture-output:${JSON.stringify({ bytes: 0, terminalDelayMs: 500, textFile: resultTextFile })}`,
    );
    const launchedDrift = await launchAgentRun({
      agentId: "core:triager",
      projectId: project.id,
      taskId: taskDrift.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunnerId,
      placement: { kind: "pinned", executionHostId: hostB.hostId },
      trigger: { source: "manual" },
      db,
    });
    const driftRunId = "runId" in launchedDrift ? launchedDrift.runId : "";
    await drivePendingPreparationToGen1(db, hostB, driftRunId);
    const driftPromo = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
    expect(driftPromo.promotedRunId).toBe(driftRunId);
    const [driftRow] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, driftRunId));
    const driftTok = await issueAgentRunToken({
      agentId: "core:triager",
      projectId: project.id,
      runId: driftRunId,
      db,
    });
    const driftPrepared = await prepareTaskQualification(db, {
      projectId: project.id,
      taskId: taskDrift.id,
      author: { kind: "agent_run", runId: driftRunId, tokenId: driftTok.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        flowId,
        runnerId: claudeRunnerId,
        baseBranch: "main",
        enqueue: true,
        qualification: qualificationFixture(),
      },
    });
    const driftCandidate = await db.transaction((tx) => driftPrepared.apply(tx as unknown as Db));
    await writeFile(
      resultTextFile,
      operationalResultFence([
        { kind: "other", id: driftCandidate.qualificationId, state: "confirmed" },
      ]),
      "utf8",
    );
    // Advance main tip BEFORE Triager finishes!
    const headSha2 = await pushCommitToBareOrigin(barePath, workPath, "drift-1.txt", "drift commit 1\n");
    expect(headSha2).not.toBe(headSha);

    const stopDrift = new AbortController();
    const driftPump = (async () => {
      while (!stopDrift.signal.aborted) {
        await hostB.drainEvents(driftRunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await startAgentSession(driftRunId, {
        db,
        assignmentId: driftRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    } finally {
      stopDrift.abort();
      await driftPump.catch(() => {});
    }
    const [driftQualAfter] = await db
      .select()
      .from(taskQualifications)
      .where(eq(taskQualifications.id, driftCandidate.qualificationId));
    expect(driftQualAfter?.publicationState).toBe("rejected");
    expect(driftQualAfter?.publicationReason).toBe("qualification_evidence_stale");

    // --- Part 6: Tip drift between acceptance & Host C dispatch holds request and requalifies agent assessment (preserving human assessment) ---
    const taskDownstreamDrift = await createTask(
      db,
      project.id,
      "Downstream Host C drift",
      "main",
      `Downstream drift\nfixture-output:${JSON.stringify({ bytes: 0, terminalDelayMs: 500, textFile: resultTextFile })}`,
    );
    // Seed an accepted agent_run qualification at headSha2
    const driftAgentRun = await launchAgentRun({
      agentId: "core:triager",
      projectId: project.id,
      taskId: taskDownstreamDrift.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunnerId,
      placement: { kind: "pinned", executionHostId: hostB.hostId },
      trigger: { source: "manual" },
      db,
    });
    const daRunId = "runId" in driftAgentRun ? driftAgentRun.runId : "";
    await drivePendingPreparationToGen1(db, hostB, daRunId);
    const daPromo = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
    expect(daPromo.promotedRunId).toBe(daRunId);
    const [daRow] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, daRunId));
    const daTok = await issueAgentRunToken({
      agentId: "core:triager",
      projectId: project.id,
      runId: daRunId,
      db,
    });
    const daPrepared = await prepareTaskQualification(db, {
      projectId: project.id,
      taskId: taskDownstreamDrift.id,
      author: { kind: "agent_run", runId: daRunId, tokenId: daTok.tokenId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        flowId,
        runnerId: claudeRunnerId,
        baseBranch: "main",
        enqueue: true,
        qualification: qualificationFixture(),
      },
    });
    const daCandidate = await db.transaction((tx) => daPrepared.apply(tx as unknown as Db));
    await writeFile(
      resultTextFile,
      operationalResultFence([
        { kind: "other", id: daCandidate.qualificationId, state: "confirmed" },
      ]),
      "utf8",
    );
    await db
      .update(projects)
      .set({ defaultExecutionHostId: hostC.hostId })
      .where(eq(projects.id, project.id));
    const stopDa = new AbortController();
    const daPump = (async () => {
      while (!stopDa.signal.aborted) {
        await hostB.drainEvents(daRunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await startAgentSession(daRunId, {
        db,
        assignmentId: daRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    } finally {
      stopDa.abort();
      await daPump.catch(() => {});
    }
    // Now advance main tip to headSha3 BEFORE Host C reconciles pending source!
    const headSha3 = await pushCommitToBareOrigin(barePath, workPath, "drift-2.txt", "drift commit 2\n");
    expect(headSha3).not.toBe(headSha2);
    await reconcilePendingTaskLaunchSources(db);
    const [heldReq] = await db
      .select()
      .from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.taskId, taskDownstreamDrift.id));
    expect(heldReq?.state).toBe("held");
    expect(
      (heldReq?.terminalWitness as { reason?: string } | null)?.reason,
    ).toBe("qualification_evidence_stale");
    const [requalifiedTask] = await db
      .select({ inputRevision: tasks.qualificationInputRevision })
      .from(tasks)
      .where(eq(tasks.id, taskDownstreamDrift.id));
    expect(requalifiedTask?.inputRevision).toBe(2);

    // --- Part 7: Hole 13 (post-clarification sourceFailure) + T26 remote fresh_qualification retry ---
    await db
      .update(projects)
      .set({ defaultExecutionHostId: hostB.hostId })
      .where(eq(projects.id, project.id));
    const hole13Task = await createTask(
      db,
      project.id,
      "Hole 13 post-clarification failure",
      "main",
      `Hole 13 test\nfixture-output:${JSON.stringify({ bytes: 0, terminalDelayMs: 4_000, textFile: resultTextFile })}`,
    );
    const launchedH13 = await launchAgentRun({
      agentId: "core:triager",
      projectId: project.id,
      taskId: hole13Task.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunnerId,
      placement: { kind: "pinned", executionHostId: hostB.hostId },
      trigger: { source: "manual" },
      db,
    });
    const h13RunId = "runId" in launchedH13 ? launchedH13.runId : "";
    await drivePendingPreparationToGen1(db, hostB, h13RunId);
    const h13Promo = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
    expect(h13Promo.promotedRunId).toBe(h13RunId);
    const [h13Row] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, h13RunId));
    const stopH13 = new AbortController();
    const h13Pump = (async () => {
      while (!stopH13.signal.aborted) {
        await hostB.drainEvents(h13RunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    const h13Sess = startAgentSession(h13RunId, {
      db,
      assignmentId: h13Row!.executionAssignmentId,
      executionHosts: hostsB,
    });
    for (let i = 0; i < 100; i++) {
      const [cmd] = await db
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, h13RunId),
            eq(executionCommands.kind, "session.prompt"),
            eq(executionCommands.state, "accepted"),
          ),
        );
      if (cmd) break;
      await new Promise((r) => setTimeout(r, 100));
    }
    let askH13: Awaited<ReturnType<typeof createOrActivateAgentQuestion>>;
    try {
      askH13 = await createOrActivateAgentQuestion(
        {
          projectId: project.id,
          taskId: hole13Task.id,
          sourceRunId: h13RunId,
          sourceAgentId: "core:triager",
          question: "Need clarification before crash?",
          schema: {
            schemaVersion: 1,
            fields: [
              { name: "detail", label: "Detail", type: "string", required: true },
            ],
          },
          reTriggerMode: "triage",
        },
        { db, executionHosts: hostsB },
      );
      // Drain until the checkpointed prompt reaches its terminal state (`failed`).
      // Its owner application intentionally stays `pending` while parked in NeedsInputIdle
      // until the run either resumes on epoch 2 or terminates.
      for (let i = 0; i < 100; i++) {
        await hostB.drainEvents(h13RunId).catch(() => {});
        const [activePrompt] = await db
          .select({ id: executionCommands.id })
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, h13RunId),
              eq(executionCommands.kind, "session.prompt"),
              sql`${executionCommands.state} IN ('queued', 'delivering', 'accepted')`,
            ),
          );
        if (!activePrompt) break;
        await new Promise((r) => setTimeout(r, 50));
      }
    } finally {
      stopH13.abort();
      await h13Pump.catch(() => {});
    }
    // Answer bumps qualificationInputRevision 1 -> 2, then resumed run fails (Crashed)!
    await respondToHitl(
      {
        runId: h13RunId,
        hitlRequestId: askH13.hitlRequestId,
        body: { response: { detail: "Use staging config" } },
      },
      {
        kind: "user",
        userId: adminId,
        label: "Admin",
        preauthorizedProjectId: project.id,
      },
      { db },
    );
    const stopH13Crash = new AbortController();
    const h13CrashPump = (async () => {
      while (!stopH13Crash.signal.aborted) {
        await hostB.drainEvents(h13RunId).catch(() => {});
        await new Promise((r) => setTimeout(r, 40));
      }
    })();
    try {
      await finalizeAgentRun(h13RunId, "Crashed", {
        db,
        executionHosts: hostsB,
        reason: "simulated_post_clarification_crash",
      });
      await hostB.drainEvents(h13RunId).catch(() => {});
      // Terminal finalization wakes the deferred checkpointed prompt owner to mark it superseded.
      await Promise.race([
        h13Sess.catch(() => {}),
        new Promise((r) => setTimeout(r, 5_000)),
      ]);
    } finally {
      stopH13Crash.abort();
      await h13CrashPump.catch(() => {});
    }
    await hostB.drainEvents(h13RunId).catch(() => {});

    // Hole 13 assertion: sourceFailure MUST STILL BE VISIBLE after clarification bumped inputRevision 1 -> 2!
    const summariesPostClarif = await getTaskQualificationSummaries(db, [hole13Task.id]);
    expect(summariesPostClarif.get(hole13Task.id)?.sourceFailure?.runId).toBe(h13RunId);

    // Unrelated prompt edit on hole13Task clears obsolete sourceFailure while h13RunId is still the latest qualifier!
    const [origH13Task] = await db
      .select({ prompt: tasks.prompt })
      .from(tasks)
      .where(eq(tasks.id, hole13Task.id));
    await db
      .update(tasks)
      .set({ prompt: "Completely rewritten task prompt" })
      .where(eq(tasks.id, hole13Task.id));
    const summariesAfterPromptEdit = await getTaskQualificationSummaries(db, [hole13Task.id]);
    expect(summariesAfterPromptEdit.get(hole13Task.id)?.sourceFailure).toBeUndefined();
    await db
      .update(tasks)
      .set({ prompt: origH13Task!.prompt })
      .where(eq(tasks.id, hole13Task.id));

    // T26: Remote fresh_qualification retry works on repoPath=null with per-host runner readiness & rejects stale preview!
    const retryOpts = await getAgentRetryOptions(db, h13RunId, adminId);
    expect(retryOpts.eligible).toBe(true);
    expect(retryOpts.strategy).toBe("fresh_qualification");
    expect(retryOpts.runners.some((r) => r.id === claudeRunnerId && r.ready)).toBe(true);

    // Stale previewFingerprint is rejected!
    await expect(
      acceptAgentRetry(db, h13RunId, adminId, {
        runnerId: claudeRunnerId,
        requestKey: randomUUID(),
        previewFingerprint: "0".repeat(64),
        strategy: "fresh_qualification",
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof MaisterError &&
        err.details?.reason === "retry_preview_stale",
    );

    // Valid fresh_qualification retry launches a successor Triager Run on Host B (zero Web Git!)
    const retryReceipt = await acceptAgentRetry(db, h13RunId, adminId, {
      runnerId: claudeRunnerId,
      requestKey: randomUUID(),
      previewFingerprint: retryOpts.previewFingerprint,
      strategy: "fresh_qualification",
    });
    expect(retryReceipt.intentState).toBe("accepted");
    await runAgentRetryAdmissionSweep(db);
    const successorRuns = await db
      .select()
      .from(runs)
      .where(
        and(eq(runs.taskId, hole13Task.id), eq(runs.retryOfRunId, h13RunId)),
      );
    expect(successorRuns).toHaveLength(1);
    expect(successorRuns[0]?.taskQualificationSnapshot?.sha).toBe(headSha3);
  }, 240_000);
});
