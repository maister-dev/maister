import type { Db } from "@/lib/execution-host/db";
import type { DomainEventRow } from "@/lib/db/schema";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { cp, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";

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

import { PROTECTED_WORKSPACE_INPUTS } from "../../../../runtime/execution-host-control";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { reserveCompanyAgentRun } from "@/lib/agents/company-agent-launch";
import { launchAgentRun, startAgentSession } from "@/lib/agents/launch";
import { resolveEffectiveAgentDefinition } from "@/lib/agents/effective";
import {
  finalizeAgentRun,
  prepareAgentRunFinalization,
} from "@/lib/agents/finalization";
import { settlePendingOperationalFailureInTx } from "@/lib/agents/operational-remote-launch";
import { operationalReferenceEvidence } from "@/lib/agents/operational-context";
import { agentPreparationResourceId } from "@/lib/agents/preparation-resource";
import { registerPackageAgents } from "@/lib/agents/registry";
import {
  acceptAgentRetry,
  getAgentRetryOptions,
  runAgentRetryAdmissionSweep,
} from "@/lib/agents/retry";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { buildAgentTriggersConsumer } from "@/lib/agents/triggers";
import {
  agentContinuationEpisodes,
  agentProjectLinks,
  agentSchedules,
  agentTurns,
  agents,
  capabilityImports,
  companies,
  companyGrants,
  domainEvents,
  executionAssignments,
  executionCommands,
  executionHostCompanyReadiness,
  executionHostDelivery,
  executionHostInstances,
  executionHostProjectGrants,
  executionHostProjectReadiness,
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
  runResults,
  runSessions,
  runs,
  spaceDiscussionMessages,
  spaceDiscussionTurns,
  spaceDiscussions,
  spaceMembers,
  spaceProjects,
  spaces,
  taskLaunchIntents,
  taskLaunchRequests,
  taskQualifications,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { COMPANY_ACTIONS } from "@/lib/company/types";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import {
  acknowledgeCompanyBinding,
  requireAppliedCompanyBinding,
} from "@/lib/execution-host/company-bindings";
import {
  isHostGrantedToCompany,
  revokeCompanyHostGrant,
  upsertCompanyHostGrant,
} from "@/lib/execution-host/company-grants";
import { updateCompanyHostPreferences } from "@/lib/execution-host/company-preference";
import { selectCompanyExecutionHost } from "@/lib/execution-host/company-placement";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { readActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import {
  bindingDigest,
  projectSource,
} from "@/lib/execution-host/project-binding-authority";
import { createTaskInTransaction } from "@/lib/services/tasks";
import { sendTaskToTriage } from "@/lib/services/triage";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { disposeOperationalRun } from "@/lib/gc/operational-disposition";
import { promoteNextPending } from "@/lib/scheduler";
import { runAutoLaunchTriagedJob } from "@/lib/scheduler/handlers/auto-launch-triaged";
import { createOrActivateAgentQuestion } from "@/lib/services/agent-question";
import { claimAgentResumeSlot, respondToHitl } from "@/lib/services/hitl";
import { endPausedAssignedQuestion } from "@/lib/services/hitl/assigned-question-actions";
import { evaluateSpaceReferenceAccess } from "@/lib/spaces/access";
import {
  listSpaceRepositoryTree,
  readSpaceRepositoryFile,
} from "@/lib/spaces/repository-sources";
import { issueSpaceLibrarianTurnToken } from "@/lib/spaces/turn-authority";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import {
  prepareTaskLaunchIntent,
  reconcileTaskLaunchIntents,
} from "@/lib/tasks/launch-dispatch";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import * as authz from "@/lib/authz";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
  scriptAgentTurn,
} from "@/test-support/fake-execution-host";
import { addWorktree } from "@/lib/worktree";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { getTaskQualificationSummaries } from "@/lib/tasks/qualification-queries";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { addProjectMember } from "@/test-support/librarian-seed";
import { initRepo } from "@/test-support/git-fixture";
import {
  latestAssignment,
  observeAssignmentAdvance,
} from "@/test-support/assignment-progress";
import {
  seedCompanySpecialistPackage,
} from "@/test-support/remote-company";
import { raceForSchedulerLock } from "@/test-support/fault-barriers";
import { qualificationFixture } from "@/test-support/task-qualification";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { driveRemotePreparation, startRemoteAgentCase, withParkedPrompt, withTerminalQuestion } from "@/test-support/remote-agent-case";
import {
  REMOTE_OPERATIONAL_TRANSPORT_MODES,
  registerMultiHostOperationalLifecycle,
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
  let caseResources: AsyncDisposableStack;
  let template: PostgresTestDbTemplate;

  beforeAll(async () => {
    template = await startMainPostgresTestDbTemplate({
      databaseName: "maister_remote_triager_test",
    });
  }, 180_000);

  beforeEach(async () => {
    ({ database, adminId, tmpRoot, resources: caseResources } =
      await startRemoteAgentCase(template));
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
    return db.transaction(async (tx) => {
      const { taskId } = await createTaskInTransaction(
        { title, prompt: promptOverride ?? `Please qualify task: ${title}` },
        { projectId, actorUserId: adminId },
        tx,
      );
      const [task] = await tx
        .update(tasks)
        .set({ baseBranch })
        .where(eq(tasks.id, taskId))
        .returning();

      if (!task) throw new Error(`Missing Triager task ${taskId}`);

      return task;
    });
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
    caseResources.defer(() => pair.close());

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
      caseResources.defer(() => pair.close());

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
      const created = await db.select().from(domainEvents).where(and(
        eq(domainEvents.kind, "task.created"),
        eq(domainEvents.projectId, project.id),
        eq(domainEvents.taskId, task.id),
      ));

      expect(created).toHaveLength(1);
      const [ev] = created;

      expect(ev).toMatchObject({ actorType: "user", actorId: adminId, payload: { title: task.title } });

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
      const preparedRun = await driveRemotePreparation(db, pair, triagerRunId, 25_000);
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
      await withEventPump(pair, triagerRunId, async () => {
        await startAgentSession(triagerRunId, {
          db,
          assignmentId: promotedRun!.executionAssignmentId,
          executionHosts: hosts,
        });
      });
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
      const [initialTurn] = await db
        .select({ prompt: agentTurns.prompt })
        .from(agentTurns)
        .where(eq(agentTurns.runId, triagerRunId))
        .orderBy(asc(agentTurns.ordinal));
      expect(initialTurn?.prompt).toContain("name: core-s-task-qualification");
      expect(initialTurn?.prompt).toContain("Submit exactly seven checks");
      expect(initialTurn?.prompt).toContain("task_list");
      expect(initialTurn?.prompt).not.toContain("# GitHub issue intake");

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
    caseResources.defer(() => pairNoWrapper.close());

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
    caseResources.defer(() => pair.close());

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
    await driveRemotePreparation(db, pair, triagerRunId, 25_000);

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
    const { askResult, openPermissionId } = await withParkedPrompt(
      {
        db,
        pair,
        runId: triagerRunId,
        assignmentId: promotedRow!.executionAssignmentId,
        executionHosts: hosts,
      },
      async () => {
        // Positive retirement check: while the live ACP process is unretired, quiescence is NOT proven!
        const { assertAgentExecutionQuiescent } =
          await import("@/lib/agents/execution-quiescence");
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
              } as unknown as Parameters<
                typeof createOrActivateAgentQuestion
              >[0]["schema"],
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
            options: [
              {
                optionId: "allow_once",
                name: "Allow once",
                kind: "allow_once",
              },
            ],
          },
        });

        // 4. Call ask_human: checkpoints original ACP handle, retires process, moves Running -> NeedsInput -> NeedsInputIdle, frees slot!
        const askResult = await createOrActivateAgentQuestion(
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
        return { askResult, openPermissionId };
      },
    );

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
    await withEventPump(pair, triagerRunId, async () => {
      await finalizeAgentRun(triagerRunId, "Abandoned", {
        db,
        executionHosts: hosts,
        closeOpenHitl: true,
        reason: "user_cancelled_while_parked",
      });
    });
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
    caseResources.defer(() => hostB.close());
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
    caseResources.defer(() => hostC.close());
    // Exercise attachment retirement before pinning the static repository map.
    // Only the installed workload can acknowledge a dynamic project rebind.
    if (!hostB.disconnectWss)
      throw new Error("Expected Host B to own a WSS connection");
    const reconnectHostB = await hostB.disconnectWss();

    expect(await readActiveDeliveryLease(db, hostB.hostId)).toBeUndefined();
    expect(await readActiveDeliveryLease(db, hostC.hostId)).toBeTruthy();
    await reconnectHostB();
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
      await driveRemotePreparation(db, hostB, runId, 25_000);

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

      const { ask, originalAcpSessionId } = await withParkedPrompt(
        {
          db,
          pair: hostB,
          runId,
          assignmentId: promotedRow!.executionAssignmentId,
          executionHosts: hostsB,
        },
        async (originalAcpSessionId) => {
          const ask = await createOrActivateAgentQuestion(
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
          return { ask, originalAcpSessionId };
        },
      );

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

    // Exercise offline placement on the scheduler connection. Never publish
    // a closed generation to the gateway and later resurrect its dead socket.
    const lease = await readActiveDeliveryLease(db, hostB.hostId);

    if (!lease) throw new Error("Expected the pinned WSS delivery lease");
    const cancellation = await prepareAgentRunFinalization(fillerRunId, "Abandoned", {
      db,
      undispatchedCancellation: true,
      reason: "free_slot",
    });
    const release = await db.transaction(async (tx) => {
      const pinned = and(
        eq(executionHostDelivery.hostId, hostB.hostId),
        eq(executionHostDelivery.generation, lease.generation),
      );

      await tx
        .update(executionHostDelivery)
        .set({ closedAt: new Date() })
        .where(pinned);
      expect(await readActiveDeliveryLease(tx, hostB.hostId)).toBeUndefined();
      expect(await readActiveDeliveryLease(tx, hostC.hostId)).toBeTruthy();
      const released = await cancellation.apply(tx);

      expect(released.finalized).toBe(true);
      const offlineClaim = await claimAgentResumeSlot(tx, run1.runId, hostsB);

      expect(offlineClaim.outcome).toBe("queued");
      const offlinePromo = await promoteNextPending({
        db: tx,
        pool: "agent",
        startAgentRun: async () => {},
      });

      expect(offlinePromo.promotedRunId).not.toBe(run1.runId);
      const [stillParkedOffline] = await tx
        .select()
        .from(runs)
        .where(eq(runs.id, run1.runId));

      expect(stillParkedOffline?.status).toBe("NeedsInputIdle");
      await tx
        .update(executionHostDelivery)
        .set({ closedAt: null })
        .where(pinned);

      return released;
    });

    // The explicit scheduler contender must win before the cancellation's
    // post-commit wake so this test can drive the real session below.
    try {
      expect(await observeResume()).toEqual({
        current: parked,
        advancedOnHost: false,
      });
      expect(await readActiveDeliveryLease(db, hostB.hostId)).toMatchObject({
        generation: lease.generation,
        attachmentId: lease.attachmentId,
      });
      const resumedPromo = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: async () => {},
      });

      expect(resumedPromo.promotedRunId).toBe(run1.runId);
    } finally {
      await cancellation.afterCommit(release);
    }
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
    const run1Submission = {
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
    } satisfies Parameters<typeof prepareTaskQualification>[1];
    // A resumed qualifier may account for its own answer, never an intervening edit.
    await expect(
      db.transaction(async (tx) => {
        const [edited] = await tx
          .update(tasks)
          .set({ prompt: "An unrelated change after clarification" })
          .where(eq(tasks.id, run1.taskId))
          .returning({ inputRevision: tasks.qualificationInputRevision });

        return prepareTaskQualification(tx as unknown as Db, {
          ...run1Submission,
          request: {
            ...run1Submission.request,
            expectedInputRevision: edited!.inputRevision,
          },
        });
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "qualification_stale" },
    });
    const run1Prepared = await prepareTaskQualification(db, run1Submission);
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
    await withEventPump(hostB, run1.runId, async () => {
      await startAgentSession(run1.runId, {
        db,
        assignmentId: epoch2Assign!.id,
        executionHosts: hostsB,
      });
    });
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

    await withEventPump(hostB, run2.runId, async () => {
      await startAgentSession(run2.runId, {
        db,
        assignmentId: tamperRunRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    });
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
    const revokedPromo = await withEventPump(hostB, run3.runId, () =>
      promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: async () => {},
      }),
    );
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
    caseResources.defer(() => hostB.close());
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
    caseResources.defer(() => hostC.close());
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
    const title = "Remote Triager B->C qualification";
    const createdBC = await db.transaction((tx) => createTaskInTransaction({
      title,
      prompt: `Implement B->C feature\n${t1FixtureLine}`,
      executionTarget: { kind: "unassigned" },
    }, { projectId: project.id, actorUserId: adminId }, tx));
    await sendTaskToTriage({
      taskId: createdBC.taskId,
      projectId: project.id,
      taskRef: `${project.taskKey}-${createdBC.number}`,
      title,
      actor: { type: "user", id: adminId },
      allowReassignment: true,
      expectedInputRevision: 1,
      expectedTargetRevision: 1,
      idempotencyKey: randomUUID(),
    }, db);
    const [taskBC] = await db.select().from(tasks).where(eq(tasks.id, createdBC.taskId));
    const [requeue] = await db.select().from(domainEvents).where(and(
      eq(domainEvents.kind, "task.triage_requeued"),
      eq(domainEvents.taskId, taskBC.id),
    ));
    expect(taskBC.reassignmentConsent?.inputRevision).toBe(2);
    const triagerLaunch = {
      agentId: "core:triager",
      projectId: project.id,
      taskId: taskBC.id,
      userId: adminId,
      launchOverrideRunnerId: claudeRunnerId,
      placement: { kind: "pinned", executionHostId: hostB.hostId },
      trigger: {
        source: "domain_event",
        eventId: Number(requeue.id),
        payload: { kind: requeue.kind, payload: requeue.payload },
      },
    } as const;
    // A task-bound remote Triager cannot run with required isolation. Prove refusal
    // before exercising automatic qualification under the supported policy.
    const rollback = new Error("Discard required isolation policy");
    await expect(db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL maister.isolation_writer='v1'`);
      await tx.update(platformRuntimeSettings).set({ isolationAdmissionState: "active" })
        .where(eq(platformRuntimeSettings.id, "singleton"));
      await tx.update(projects).set({
        isolationRevision: 1n,
        isolationPolicy: { required: true, network: "none" },
      }).where(eq(projects.id, project.id));
      await expect(launchAgentRun({ ...triagerLaunch, db: tx })).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "launch_isolation_unavailable" },
      });
      expect(await tx.select({ id: runs.id }).from(runs).where(eq(runs.taskId, taskBC.id))).toEqual([]);
      expect(await tx.select({ id: workspaces.id }).from(workspaces).where(eq(workspaces.projectId, project.id))).toEqual([]);
      throw rollback;
    })).rejects.toBe(rollback);
    const launchedBC = await launchAgentRun({ ...triagerLaunch, db });
    const triagerRunId = "runId" in launchedBC ? launchedBC.runId : "";
    await driveRemotePreparation(db, hostB, triagerRunId, 25_000);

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
    const askBC = await withParkedPrompt(
      {
        db,
        pair: hostB,
        runId: triagerRunId,
        assignmentId: p1Row!.executionAssignmentId,
        executionHosts: hostsB,
      },
      async () => {
        return createOrActivateAgentQuestion(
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
      },
    );

    // Only this qualifier's nonblocking answer may advance the original grant.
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
      .select({
        executionAssignmentId: runs.executionAssignmentId,
        executionHostId: executionAssignments.executionHostId,
      })
      .from(runs)
      .innerJoin(executionAssignments, eq(runs.executionAssignmentId, executionAssignments.id))
      .where(eq(runs.id, triagerRunId));
    expect(p2Row?.executionHostId).toBe(hostB.hostId);

    // Issue Triager's run token & submit candidate qualification (mirrors MCP triage_set -> ext API)
    const runToken = await issueAgentRunToken({
      agentId: "core:triager",
      projectId: project.id,
      runId: triagerRunId,
      db,
    });
    const [taskBeforeQual] = await db.select().from(tasks).where(eq(tasks.id, taskBC.id));
    expect(taskBeforeQual?.qualificationInputRevision).toBe(3);
    expect(taskBeforeQual?.reassignmentConsent).toMatchObject({
      ...taskBC.reassignmentConsent,
      inputRevision: 3,
    });
    await expect(sendTaskToTriage({
      taskId: taskBC.id, projectId: project.id, taskRef: `${project.taskKey}-${createdBC.number}`, title,
      actor: { type: "user", id: adminId }, allowReassignment: true,
      expectedInputRevision: 2, expectedTargetRevision: 1,
      idempotencyKey: taskBC.reassignmentConsent!.idempotencyKey ?? undefined,
    }, db)).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "reassignment_idempotency_conflict" },
    });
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
    const launchRequests = () => db.select().from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.taskId, taskBC.id));
    expect(await launchRequests()).toEqual([]);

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

    await withEventPump(hostB, triagerRunId, async () => {
      await startAgentSession(triagerRunId, {
        db,
        assignmentId: p2Row!.executionAssignmentId,
        executionHosts: hostsB,
      });
    });
    await hostB.drainEvents(triagerRunId);

    // Verify Triager settled Done and published candidate -> accepted atomically!
    const [triagerDone] = await db.select().from(runs).where(eq(runs.id, triagerRunId));
    expect(triagerDone?.status).toBe("Done");
    expect(triagerDone?.operationalTerminal?.integrity).toBe("clean");
    const [acceptedTask] = await db.select().from(tasks).where(eq(tasks.id, taskBC.id));
    expect(acceptedTask?.currentQualificationId).toBe(candidateReceipt.qualificationId);
    expect(acceptedTask?.flowId).toBe(flowId);
    expect(acceptedTask?.targetRevision).toBe(2);
    expect(acceptedTask?.reassignmentConsent).toBeNull();
    expect(acceptedTask?.triageStatus).toBe("triaged");
    expect(acceptedTask?.launchMode).toBe("auto");
    expect(acceptedTask?.launchArmedAt).toBeInstanceOf(Date);

    const qualifications = await db.select().from(taskQualifications)
      .where(eq(taskQualifications.taskId, taskBC.id));
    expect(qualifications).toMatchObject([{
      id: candidateReceipt.qualificationId,
      authorKind: "agent_run",
      authorRunId: triagerRunId,
      originalRunId: triagerRunId,
      authorTokenId: runToken.tokenId,
      publicationState: "accepted",
      evidenceSha: headSha,
    }]);

    // Finalization must enqueue the request itself, before any explicit replay.
    const requests = await launchRequests();
    expect(requests).toMatchObject([{
      id: expect.any(String),
      principalKind: "system",
      principalId: "scheduler",
      operation: "launch",
      requestKey: `qualification:${candidateReceipt.qualificationId}:target:${acceptedTask!.targetRevision}:attempt:${acceptedTask!.attemptNumber}:arm:${acceptedTask!.launchArmedAt!.getTime()}`,
      policyKind: "pinned",
      policyHostId: hostC.hostId,
    }]);
    const autoEnqueued = await enqueueQualifiedAutomaticTaskLaunch(db, taskBC.id);
    expect(autoEnqueued).toMatchObject({ basis: "automatic", intentId: requests[0]!.id });
    expect(await launchRequests()).toHaveLength(1);

    // Reconcile pending source on Host C -> promotes to taskLaunchIntents -> dispatches Flow Run on Host C!
    await reconcilePendingTaskLaunchSources(db);
    await reconcileTaskLaunchIntents(db);
    const flowIntents = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskBC.id));
    expect(flowIntents).toMatchObject([{
      id: requests[0]!.id,
      runId: expect.any(String),
      launchSource: "scheduler",
      basis: { kind: "automatic", qualificationId: candidateReceipt.qualificationId, evidenceSha: headSha },
      settingsSnapshot: { kind: "flow", flowId },
    }]);
    const [flowIntent] = flowIntents;
    const flowRuns = await db.select().from(runs)
      .where(and(eq(runs.taskId, taskBC.id), eq(runs.runKind, "flow")));
    expect(flowRuns).toMatchObject([{
      id: flowIntent!.runId,
      taskLaunchIntentId: flowIntent!.id,
      taskAdmissionSnapshot: {
        basis: "automatic",
        qualificationId: candidateReceipt.qualificationId,
        intentId: flowIntent!.id,
      },
    }]);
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
    await driveRemotePreparation(db, hostB, missingRefRunId, 25_000);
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
    await withEventPump(hostB, missingRefRunId, async () => {
      await startAgentSession(missingRefRunId, {
        db,
        assignmentId: mrRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    });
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
    await driveRemotePreparation(db, hostB, driftRunId, 25_000);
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

    await withEventPump(hostB, driftRunId, async () => {
      await startAgentSession(driftRunId, {
        db,
        assignmentId: driftRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    });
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
    await driveRemotePreparation(db, hostB, daRunId, 25_000);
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
    await withEventPump(hostB, daRunId, async () => {
      await startAgentSession(daRunId, {
        db,
        assignmentId: daRow!.executionAssignmentId,
        executionHosts: hostsB,
      });
    });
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
    await driveRemotePreparation(db, hostB, h13RunId, 25_000);
    const h13Promo = await promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} });
    expect(h13Promo.promotedRunId).toBe(h13RunId);
    const [h13Row] = await db
      .select({ executionAssignmentId: runs.executionAssignmentId })
      .from(runs)
      .where(eq(runs.id, h13RunId));
    const promptId = await withTerminalQuestion(
      {
        db,
        pair: hostB,
        runId: h13RunId,
        assignmentId: h13Row!.executionAssignmentId,
        executionHosts: hostsB,
      },
      () => createOrActivateAgentQuestion(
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
      ),
      async (askH13) => {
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
        await finalizeAgentRun(h13RunId, "Crashed", {
          db,
          executionHosts: hostsB,
          reason: "simulated_post_clarification_crash",
        });
      },
    );
    const [retired] = await db
      .select({ application: executionCommands.applicationState })
      .from(executionCommands)
      .where(eq(executionCommands.id, promptId));
    expect(retired?.application).toBe("superseded");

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

  it("T36 independently places a company specialist on A and a user-qualified project Flow on B, enforces grants and Space repo_read, and disposes only the targeted checkout", async () => {
    const db = database.db as unknown as Db;
    const origin = await ensureEnrollmentOrigin();
    const { barePath, workPath, headSha } = await createBareOriginWithMain("t36-triager-cross-owner");
    const { runnerId, row: runnerRow } = await seedRunner(db, "claude");

    const downstreamProjId = randomUUID();
    const pairA = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      ownerSlots: 4,
      registerLifecycle: false,
      fixtureAdapters: ["claude"],
      env: {
        MAISTER_API_BASE_URL: origin,
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
    });
    caseResources.defer(() => pairA.close());
    const pairB = await startRemoteOperationalHostPair({
      db,
      pool: database.pool,
      databaseUrl: database.databaseUrl,
      actorId: adminId,
      mode: "wss",
      webOrigin: origin,
      ownerSlots: 4,
      registerLifecycle: false,
      fixtureAdapters: ["claude"],
      workspaceRepositories: {
        [downstreamProjId]: barePath,
      },
      env: {
        MAISTER_API_BASE_URL: origin,
        MAISTER_MCP_FACADE_COMMAND: process.execPath,
        MAISTER_MCP_FACADE_ARGS: "--version",
      },
    });
    caseResources.defer(() => pairB.close());
    await registerMultiHostOperationalLifecycle([pairA, pairB]);

    await db.insert(companies).values({}).onConflictDoNothing();
    const [companyRow] = await db.select().from(companies).limit(1);
    const companyId = companyRow!.id;
    for (const action of COMPANY_ACTIONS) {
      await db
        .insert(companyGrants)
        .values({
          id: randomUUID(),
          companyId,
          principalType: "user",
          principalId: adminId,
          action,
          createdBy: adminId,
        })
        .onConflictDoNothing();
    }

    const coPkg = await seedCompanySpecialistPackage({
      db: db as never,
      companyId,
      actorId: adminId,
      runnerId,
    });

    const downstreamProj = await seedProject(db, {
      id: downstreamProjId,
      sourceKind: "remote",
      repoPath: null,
      defaultExecutionHostId: pairB.hostId,
    });
    await addProjectMember(database.db, {
      projectId: downstreamProj.id,
      userId: adminId,
      role: "owner",
    });
    await grantAndBindHost(db, pairB, downstreamProj.id, [runnerRow]);

    const spaceProj = await seedProject(db, {
      sourceKind: "local",
      repoPath: workPath,
    });
    await addProjectMember(database.db, {
      projectId: spaceProj.id,
      userId: adminId,
      role: "owner",
    });

    const { id: viewerId } = await insertActivePrincipal(database.db, { role: "member" });
    for (const projectId of [downstreamProj.id, spaceProj.id]) {
      await addProjectMember(database.db, { projectId, userId: viewerId, role: "viewer" });
    }

    const hostsA = createExecutionHosts({ db, transport: pairA.transport });

    try {
      // 1. Project-only grant (Host B) is refused for company placement & reservation
      expect(await isHostGrantedToCompany(db, companyId, pairB.hostId)).toBe(false);
      const blockedPlace = await selectCompanyExecutionHost(db, {
        companyId,
        placement: { kind: "pinned", executionHostId: pairB.hostId },
        runnerIds: [runnerId],
      });
      expect(blockedPlace).toMatchObject({
        ok: false,
        reason: "company_host_grant_required",
      });
      const coAssign = await coPkg.createAssignment();
      await expect(
        reserveCompanyAgentRun(
          db as never,
          adminId,
          {
            companyId,
            assignmentId: coAssign.assignmentId,
            assignmentRevision: 1,
            inputRevision: 1,
            bindingId: coPkg.bindingId,
            bindingRevision: 1,
            triggerSource: "manual",
          },
          hostsA,
          { kind: "pinned", executionHostId: pairB.hostId },
        ),
      ).rejects.toMatchObject({
        details: { reason: "company_host_grant_required" },
      });

      // 2. Stale delivery ACK & mismatched binding digest refusals, plus revoked grant refusal on Host A
      const grantA1 = await upsertCompanyHostGrant(db, {
        hostId: pairA.hostId,
        companyId,
        actorId: adminId,
        expectedRevision: 0n,
      });
      await expect(
        requireAppliedCompanyBinding(db, pairA.hostId, companyId),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "company_binding_required" },
      });

      const leaseA = await readActiveDeliveryLease(db, pairA.hostId);
      expect(leaseA).toBeTruthy();
      await expect(
        acknowledgeCompanyBinding(
          db,
          { ...leaseA!, generation: leaseA!.generation > 1n ? leaseA!.generation - 1n : 0n },
          {
            operation: "applyCompanyBinding",
            arguments: [companyId, Number(grantA1.revision)],
          },
          { status: 200, body: { applied: true, revision: Number(grantA1.revision), action: "install", digest: grantA1.bindingDigest } },
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "company_binding_required" },
      });
      await expect(
        acknowledgeCompanyBinding(
          db,
          leaseA!,
          {
            operation: "applyCompanyBinding",
            arguments: [companyId, Number(grantA1.revision)],
          },
          { status: 200, body: { applied: true, revision: Number(grantA1.revision), action: "install", digest: "0".repeat(64) } },
        ),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "company_binding_required" },
      });

      const revokedA = await revokeCompanyHostGrant(db, {
        hostId: pairA.hostId,
        companyId,
        actorId: adminId,
        expectedRevision: BigInt(grantA1.revision),
      });
      expect(await isHostGrantedToCompany(db, companyId, pairA.hostId)).toBe(false);
      expect(
        await selectCompanyExecutionHost(db, {
          companyId,
          placement: { kind: "pinned", executionHostId: pairA.hostId },
          runnerIds: [runnerId],
        }),
      ).toMatchObject({
        ok: false,
        reason: "company_host_grant_required",
      });

      // Re-grant Host A, acknowledge the current binding, and place the company specialist.
      const grantA2 = await upsertCompanyHostGrant(db, {
        hostId: pairA.hostId,
        companyId,
        actorId: adminId,
        expectedRevision: BigInt(revokedA.revision),
      });
      const ackOk = await acknowledgeCompanyBinding(
        db,
        leaseA!,
        {
          operation: "applyCompanyBinding",
          arguments: [companyId, Number(grantA2.revision)],
        },
        { status: 200, body: { applied: true, revision: Number(grantA2.revision), action: "install", digest: grantA2.bindingDigest } },
      );
      expect(ackOk).toMatchObject({
        applied: true,
        revision: Number(grantA2.revision),
        action: "install",
        digest: grantA2.bindingDigest,
      });
      await expect(
        requireAppliedCompanyBinding(db, pairA.hostId, companyId),
      ).resolves.toMatchObject({
        hostId: pairA.hostId,
      });

      await db
        .insert(executionHostCompanyReadiness)
        .values({
          hostId: pairA.hostId,
          companyId,
          runnerId,
          grantRevision: BigInt(grantA2.revision),
          ready: true,
          reason: null,
          observedAt: new Date(),
          runnerSmokeProfileDigest: projectRunnerSmokeDigest(runnerRow),
          effectiveProfileDigest: executionProfileDigest(leaseA!),
        })
        .onConflictDoNothing();
      const [coPrefRow] = await db
        .select({ rev: companies.executionHostPreferenceRevision })
        .from(companies)
        .where(eq(companies.id, companyId));
      await updateCompanyHostPreferences(db, {
        companyId,
        actorId: adminId,
        defaultExecutionHostId: pairA.hostId,
        executionHostAutoPlacement: false,
        expectedRevision: coPrefRow?.rev ?? 1,
      });

      const specialistRun = await reserveCompanyAgentRun(
        db as never,
        adminId,
        {
          companyId,
          assignmentId: coAssign.assignmentId,
          assignmentRevision: 1,
          inputRevision: 1,
          bindingId: coPkg.bindingId,
          bindingRevision: 1,
          triggerSource: "manual",
        },
        hostsA,
      );
      const [specialistRunRow] = await db
        .select()
        .from(runs)
        .where(eq(runs.id, specialistRun.runId));
      expect(specialistRunRow?.companyId).toBe(companyId);
      expect(specialistRunRow?.projectId).toBeNull();
      const [specialistWs] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, specialistRun.runId));
      expect(specialistWs).toMatchObject({
        ownershipKind: "host_owned",
        executionHostId: pairA.hostId,
      });

      // 3. A user qualifies a separate project task for automatic delivery on Host B.
      const { flowId } = await seedFlow(db, downstreamProj.id, runnerId);
      const downstreamCore = await installOperationalCorePackage(db, downstreamProj.id);
      await downstreamCore.attachAgent("core:triager");
      const downstreamTask = await createTask(db, downstreamProj.id, "T36 Downstream Flow Target");
      const siblingTask = await createTask(db, downstreamProj.id, "T36 Sibling Checkout Task");

      const downstreamPrep = await prepareTaskQualification(db, {
        projectId: downstreamProj.id,
        taskId: downstreamTask.id,
        author: { kind: "user", userId: adminId, identity: `user:${adminId}` },
        request: {
          requestKey: randomUUID(),
          expectedInputRevision: 1,
          expectedQualificationRevision: null,
          flowId,
          runnerId,
          baseBranch: "main",
          enqueue: true,
          qualification: qualificationFixture(),
        },
      });
      const userQualification = await db.transaction((tx) => downstreamPrep.apply(tx as unknown as Db));
      const autoEnqueued = await enqueueQualifiedAutomaticTaskLaunch(db, downstreamTask.id);
      expect(autoEnqueued).not.toBeNull();
      await reconcilePendingTaskLaunchSources(db);
      await reconcileTaskLaunchIntents(db);
      const [flowIntent] = await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.taskId, downstreamTask.id));
      expect(flowIntent).toMatchObject({
        basis: { kind: "automatic", qualificationId: userQualification.qualificationId },
        settingsSnapshot: { kind: "flow", flowId },
        runId: expect.any(String),
      });
      const flowLaunch = { runId: flowIntent!.runId! };

      // The project grant determines placement independently of the company grant.
      const [flowWsBefore] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, flowLaunch.runId));
      expect(flowWsBefore).toMatchObject({
        ownershipKind: "host_owned",
        executionHostId: pairB.hostId,
      });
      const [flowAssignRow] = await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, flowLaunch.runId));
      expect(flowAssignRow?.executionHostId).toBe(pairB.hostId);
      expect(flowAssignRow?.executionHostId).not.toBe(pairA.hostId);

      // Launch two operational project runs on a clean direct project host to verify targeted disposal removes target while preserving sibling
      const directProjId = randomUUID();
      const pairDirectB = await startRemoteOperationalHostPair({
        db,
        pool: database.pool,
        databaseUrl: database.databaseUrl,
        actorId: adminId,
        mode: "direct",
        webOrigin: origin,
        ownerSlots: 4,
        fixtureAdapters: ["claude"],
        workspaceRepositories: {
          [directProjId]: barePath,
        },
        env: {
          MAISTER_API_BASE_URL: origin,
          MAISTER_MCP_FACADE_COMMAND: process.execPath,
          MAISTER_MCP_FACADE_ARGS: "--version",
        },
      });
      caseResources.defer(() => pairDirectB.close());
      setDefaultTransportForTests(pairDirectB.transport);
      vi.stubEnv("MAISTER_SUPERVISOR_URL", pairDirectB.supervisor.url);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", pairDirectB.hostKey);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_PROJECTS", directProjId);

      const directProj = await seedProject(db, {
        id: directProjId,
        sourceKind: "local",
        repoPath: "/nonexistent/host-b-direct-no-checkout",
        defaultExecutionHostId: null,
      });
      const directCore = await installOperationalCorePackage(db, directProj.id);
      await directCore.attachAgent("core:triager");
      const hostsDirectB = createExecutionHosts({ db, transport: pairDirectB.transport });

      const targetTask = await createTask(db, directProj.id, "T36 Target Checkout Task");
      const directSiblingTask = await createTask(db, directProj.id, "T36 Sibling Checkout Task");
      const targetLaunchRes = await launchAgentRun({
        agentId: "core:triager",
        projectId: directProj.id,
        taskId: targetTask.id,
        userId: adminId,
        trigger: { source: "manual" },
        db,
      });
      expect("runId" in targetLaunchRes && targetLaunchRes.runId).toBeTruthy();
      const targetLaunch = {
        runId: "runId" in targetLaunchRes ? targetLaunchRes.runId : "",
      };

      const siblingLaunchRes = await launchAgentRun({
        agentId: "core:triager",
        projectId: directProj.id,
        taskId: directSiblingTask.id,
        userId: adminId,
        trigger: { source: "manual" },
        db,
      });
      expect("runId" in siblingLaunchRes && siblingLaunchRes.runId).toBeTruthy();
      const siblingLaunch = {
        runId: "runId" in siblingLaunchRes ? siblingLaunchRes.runId : "",
      };
      const readyTarget = await driveRemotePreparation(db, pairDirectB, targetLaunch.runId, 25_000);
      const readySibling = await driveRemotePreparation(db, pairDirectB, siblingLaunch.runId, 25_000);
      expect(readyTarget?.id).toBe(targetLaunch.runId);
      expect(readySibling?.id).toBe(siblingLaunch.runId);

      const [targetWsBefore] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, targetLaunch.runId));
      const [siblingWsBefore] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, siblingLaunch.runId));
      expect(targetWsBefore).toMatchObject({
        ownershipKind: "host_owned",
        executionHostId: pairDirectB.hostId,
      });
      expect(siblingWsBefore).toMatchObject({
        ownershipKind: "host_owned",
        executionHostId: pairDirectB.hostId,
      });
      expect(siblingTask.id).toBeTruthy();

      // 4. Space repo_read permissions: owner allowed; viewer lacking readRepoFiles refused
      const spaceId = randomUUID();
      const discussionId = randomUUID();
      await db.insert(spaces).values({
        id: spaceId,
        slug: `t36-space-${spaceId.slice(0, 8)}`,
        name: "T36 Cross-Owner Space",
        createdByUserId: adminId,
      });
      await db.insert(spaceMembers).values([
        { spaceId, userId: adminId, role: "owner" },
        { spaceId, userId: viewerId, role: "reader" },
      ]);
      await db.insert(spaceProjects).values([
        { spaceId, projectId: spaceProj.id, addedByUserId: adminId, addedInGeneration: 1 },
        { spaceId, projectId: downstreamProj.id, addedByUserId: adminId, addedInGeneration: 1 },
      ]);
      await db.insert(spaceDiscussions).values({
        id: discussionId,
        scopeKind: "space",
        spaceId,
        projectId: null,
        ownerUserId: null,
        title: "T36 Space Repo Check",
        status: "open",
        scopeGeneration: 1,
        contextEpoch: 1,
        lastEventSeq: 0n,
        revision: 1,
        createdByUserId: adminId,
      });

      async function seedSpaceTurn(actorId: string, seq: bigint) {
        const msgId = randomUUID();
        const turnId = randomUUID();
        await db.insert(spaceDiscussionMessages).values({
          id: msgId,
          discussionId,
          seq,
          role: "user",
          authorUserId: actorId,
          scopeGeneration: 1,
          contextEpoch: 1,
          body: "Inspect repository",
          visibilityRefs: [],
          restrictedOnBind: false,
        });
        await db.insert(spaceDiscussionTurns).values({
          id: turnId,
          discussionId,
          triggerMessageId: msgId,
          attemptSeq: 1,
          requestedByUserId: actorId,
          status: "running",
          startedAt: new Date(),
          scopeGeneration: 1,
          contextEpoch: 1,
          selectedProjectIds: [spaceProj.id],
        });
        const issued = await db.transaction((tx) =>
          issueSpaceLibrarianTurnToken(tx, {
            turnId,
            discussionId,
            ownerUserId: actorId,
            expiresAt: new Date(Date.now() + 60_000),
          }),
        );
        return { turnId, tokenId: issued.tokenId, userId: actorId };
      }

      const ownerReader = await seedSpaceTurn(adminId, 1n);
      const tree = await listSpaceRepositoryTree(db, ownerReader, {
        projectId: spaceProj.id,
        path: "",
        cursor: 0,
      });
      expect(tree.entries.length).toBeGreaterThan(0);
      const readRes = await readSpaceRepositoryFile(db, ownerReader, {
        projectId: spaceProj.id,
        path: "README.md",
      });
      expect(readRes.content).toContain("t36-triager-cross-owner");
      expect(headSha).toBeTruthy();
      expect(
        await db.transaction((tx) =>
          evaluateSpaceReferenceAccess(
            tx,
            { id: adminId, role: "admin" },
            {
              refKind: "discussion",
              projectId: downstreamProj.id,
              targetId: flowLaunch.runId,
              targetRevision: null,
            },
          ),
        ),
      ).toBe(true);
      await db
        .update(spaceDiscussionTurns)
        .set({ status: "completed", finishedAt: new Date() })
        .where(eq(spaceDiscussionTurns.id, ownerReader.turnId));

      const viewerReader = await seedSpaceTurn(viewerId, 2n);
      await expect(
        listSpaceRepositoryTree(db, viewerReader, {
          projectId: spaceProj.id,
          path: "",
          cursor: 0,
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      await expect(
        readSpaceRepositoryFile(db, viewerReader, {
          projectId: spaceProj.id,
          path: "README.md",
        }),
      ).rejects.toMatchObject({ code: "PRECONDITION" });
      expect(
        await db.transaction((tx) =>
          evaluateSpaceReferenceAccess(
            tx,
            { id: viewerId, role: "member" },
            {
              refKind: "discussion",
              projectId: downstreamProj.id,
              targetId: flowLaunch.runId,
              targetRevision: null,
            },
          ),
        ),
      ).toBe(false);
      await db
        .update(spaceDiscussionTurns)
        .set({ status: "completed", finishedAt: new Date() })
        .where(eq(spaceDiscussionTurns.id, viewerReader.turnId));

      // 5. Targeted disposal preserves the sibling checkout.
      await db.transaction((tx) =>
        settlePendingOperationalFailureInTx(tx as never, {
          runId: targetLaunch.runId,
          status: "Failed",
          reason: "t36_targeted_disposal",
        }),
      );
      const disposeOutcome = await withEventPump(pairDirectB, targetLaunch.runId, () =>
        disposeOperationalRun(targetLaunch.runId, {
          db,
          hosts: hostsDirectB,
          transport: pairDirectB.transport,
        }),
      );
      expect(disposeOutcome).toBe("released");

      const [targetWsAfter] = await db
        .select({ removedAt: workspaces.removedAt })
        .from(workspaces)
        .where(eq(workspaces.runId, targetLaunch.runId));
      const [siblingWsAfter] = await db
        .select({ removedAt: workspaces.removedAt })
        .from(workspaces)
        .where(eq(workspaces.runId, siblingLaunch.runId));
      expect(targetWsAfter?.removedAt).not.toBeNull();
      expect(siblingWsAfter?.removedAt).toBeNull();
    } finally {
      setDefaultTransportForTests(null);
      resetResolverForTests();
    }
  }, 180_000);

  async function seedWritablePrimaryCheckpoint(opts: {
    adapter?: "claude" | "codex" | "gemini" | "opencode" | "mimo" | "agy";
    makeLocalCommit?: boolean;
    dirtyTracked?: boolean;
    untrackedFile?: boolean;
  }) {
    const db = database.db as unknown as Db;
    const adapter = opts.adapter ?? "claude";
    const worktreesDir = path.join(tmpRoot, `wt-${randomUUID().slice(0, 6)}`);
    const runtimeDir = path.join(tmpRoot, `rt-${randomUUID().slice(0, 6)}`);
    const repoDir = path.join(tmpRoot, `repo-${randomUUID().slice(0, 6)}`);
    await mkdir(worktreesDir, { recursive: true });
    await mkdir(runtimeDir, { recursive: true });
    await initRepo(repoDir);
    await writeFile(path.join(repoDir, "tracked.txt"), "initial-tracked-content\n");
    await execFileAsync("git", ["-C", repoDir, "add", "tracked.txt"]);
    await execFileAsync("git", [
      "-C",
      repoDir,
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@maister.local",
      "commit",
      "-m",
      "seed tracked file",
    ]);

    const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
    const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
    process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
    process.env.MAISTER_RUNTIME_ROOT = runtimeDir;

    const cleanup = () => {
      if (prevWorktreesRoot === undefined)
        delete process.env.MAISTER_WORKTREES_ROOT;
      else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
      if (prevRuntimeRoot === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
      else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
    };

    try {
      await seedRunner(db, adapter);
      const project = await seedProject(db, {
        sourceKind: "local",
        repoPath: repoDir,
      });
      await addProjectMember(db as never, {
        projectId: project.id,
        userId: adminId,
        role: "admin",
      });

      const pkgName = `dac05-pkg-${randomUUID().slice(0, 6)}`;
      const pkgDir = path.join(tmpRoot, pkgName);
      const devDir = path.join(pkgDir, "maister-agents");
      const devPath = path.join(devDir, "dev.md");
      await mkdir(devDir, { recursive: true });
      await writeFile(
        devPath,
        "---\nname: Writable Primary Dev\ndescription: delivery\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nImplement the assigned task.\n",
      );
      const installId = randomUUID();
      const agentId = `${pkgName}:dev`;
      const linkId = randomUUID();
      await database.pool.query(
        "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local',$2,'v1','rev-1','{}','digest',$3,'Installed','trusted')",
        [installId, pkgName, pkgDir],
      );
      await database.pool.query(
        "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
        [randomUUID(), project.id, installId, pkgName],
      );
      await database.pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,kind,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,$2,'v1','authored','Writable Primary Dev','delivery','code_delivery','worktree','session','[\"manual\"]','read_only',$3,true)",
        [agentId, pkgName, devPath],
      );
      await db.insert(agentProjectLinks).values({
        id: linkId,
        agentId,
        projectId: project.id,
        enabled: true,
        taskParticipation: "manual",
      });

      const taskId = randomUUID();
      await insertAssignedTask(db, {
        id: taskId,
        projectId: project.id,
        number: 10 + Math.floor(Math.random() * 9000),
        title: "Writable resume task",
        prompt: "Implement feature and preserve local state across clarification",
        status: "Backlog",
        assignedAgentLinkId: linkId,
        targetRevision: 1,
        targetSource: "explicit",
      });

      const fake = createFakeExecutionHost();
      const { hostId, hosts } = await fakeExecutionHosts(db, { fake });
      const sessionSpy = vi
        .spyOn(authz, "requireActiveSession")
        .mockResolvedValue({ id: adminId } as never);
      let accepted: Awaited<ReturnType<typeof acceptInteractiveTaskLaunch>>;
      try {
        const principal = await interactiveTaskLaunchPrincipal();
        const settingsToken = await taskLaunchSettingsToken(db, taskId);
        accepted = await acceptInteractiveTaskLaunch(
          db,
          principal,
          {
            taskId,
            expectedTaskRevision: 0,
            expectedTargetRevision: 1,
            expectedSettingsToken: settingsToken,
          },
          randomUUID(),
        );
      } finally {
        sessionSpy.mockRestore();
      }
      const bound = await prepareTaskLaunchIntent(db, accepted.intentId);
      expect(bound.state).toBe("run_bound");
      const runId = bound.runId!;

      const [boundIntent] = await db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId));
      const [boundRun] = await db
        .select()
        .from(runs)
        .where(eq(runs.id, runId));
      const [boundAssignment] = await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.id, boundRun.executionAssignmentId!));

      const [ws] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.runId, runId));
      expect(ws).toBeTruthy();
      const worktreePath = ws.worktreePath!;
      const wsBranch = ws.branch!;

      await addWorktree({
        projectRepoPath: ws.parentRepoPath!,
        worktreePath,
        branch: wsBranch,
        startPoint: ws.baseCommit!,
      });

      await db.transaction(async (tx) => {
        await declareStageDPlacementWriter(tx);
        const prepId = randomUUID();
        const prepResourceId = await agentPreparationResourceId({
          cwd: worktreePath,
          repoPath: ws.parentRepoPath,
        });
        const prepIncarnation = randomUUID();
        const committedAt = new Date();
        await tx
          .update(runs)
          .set({
            status: "Running",
            currentStepId: "agent",
            operationalIntegrityBaseline: {
              version: 1,
              generation: 1,
              head: ws.baseCommit!,
              resourceKind: "worktree",
              source: [],
              platform: [],
            } as never,
          })
          .where(eq(runs.id, runId));
        await tx.execute(sql`
          INSERT INTO agent_preparation_operations(id,run_id,assignment_id,assignment_epoch,resource_id,incarnation,phase,lease_expires_at,generation)
          VALUES(${prepId},${runId},${boundAssignment.id},${boundAssignment.epoch},${prepResourceId},${prepIncarnation},'materialized',clock_timestamp() + interval '60 seconds',1)
        `);
        await tx
          .update(taskLaunchIntents)
          .set({
            dispatchCommittedAt: committedAt,
            dispatchReceipt: {
              version: 1,
              runId,
              assignmentId: boundAssignment.id,
              assignmentEpoch: boundAssignment.epoch,
              inputDigest: boundIntent.inputDigest,
              settingsDigest: boundIntent.settingsDigest,
              committedAt: committedAt.toISOString(),
              preparation: {
                id: prepId,
                resourceId: prepResourceId,
                incarnation: prepIncarnation,
                generation: 1,
                baselineDigest: "b".repeat(64),
                materializationDigest: "c".repeat(64),
              },
            },
            stateVersion: boundIntent.stateVersion + 1,
            updatedAt: committedAt,
          })
          .where(eq(taskLaunchIntents.id, boundIntent.id));
      });

      // Mutate the writable worktree BEFORE asking the human question.
      if (opts.makeLocalCommit !== false) {
        await writeFile(
          path.join(worktreePath, "committed-work.ts"),
          "export const stepOne = 'committed';\n",
        );
        await execFileAsync("git", ["-C", worktreePath, "add", "committed-work.ts"]);
        await execFileAsync("git", [
          "-C",
          worktreePath,
          "-c",
          "user.name=Agent",
          "-c",
          "user.email=agent@maister.local",
          "commit",
          "-m",
          "agent local progress before question",
        ]);
      }
      if (opts.dirtyTracked !== false) {
        await writeFile(
          path.join(worktreePath, "tracked.txt"),
          "initial-tracked-content\ndirty-tracked-edit-preserved\n",
        );
      }
      if (opts.untrackedFile !== false) {
        await mkdir(path.join(worktreePath, "notes"), { recursive: true });
        await writeFile(
          path.join(worktreePath, "notes", "wip-untracked.txt"),
          "untracked-wip-bytes-exact\n",
        );
      }

      const parkedHeadSha = await gitHead(worktreePath);
      const trackedBytesSha = createHash("sha256")
        .update(await readFile(path.join(worktreePath, "tracked.txt")))
        .digest("hex");
      const untrackedBytesSha =
        opts.untrackedFile !== false
          ? createHash("sha256")
              .update(
                await readFile(
                  path.join(worktreePath, "notes", "wip-untracked.txt"),
                ),
              )
              .digest("hex")
          : null;

      const acpSessionId = `acp-${randomUUID()}`;
      const sessionId = `sup-dac05-${runId.slice(0, 8)}`;
      const runnerSnap = testRunnerSnapshot(`runner-${adapter}`, adapter);
      const [existingSession] = await db
        .select({ id: runSessions.id })
        .from(runSessions)
        .where(eq(runSessions.runId, runId));
      const runSessionId = existingSession?.id ?? randomUUID();
      if (existingSession) {
        await db
          .update(runSessions)
          .set({
            hostSessionId: sessionId,
            acpSessionId,
            runnerSnapshot: runnerSnap,
            executionAssignmentId: boundAssignment.id,
          })
          .where(eq(runSessions.id, runSessionId));
      } else {
        await db.insert(runSessions).values({
          id: runSessionId,
          runId,
          sessionName: "default",
          hostSessionId: sessionId,
          acpSessionId,
          runnerSnapshot: runnerSnap,
          executionAssignmentId: boundAssignment.id,
        });
      }

      const incarnationId = randomUUID();
      const commandId = randomUUID();
      const turnId = boundAssignment.id;

      await database.pool.query(
        `INSERT INTO run_session_incarnations(id,run_id,run_session_id,execution_assignment_id,execution_host_id,assignment_epoch,host_session_id,host_boot_id,acp_session_id,state,origin)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'active','native')`,
        [
          incarnationId,
          runId,
          runSessionId,
          boundAssignment.id,
          hostId,
          boundAssignment.epoch,
          sessionId,
          fake.identity.bootId,
          acpSessionId,
        ],
      );

      await db.insert(executionCommands).values({
        id: commandId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: boundAssignment.id,
        assignmentEpoch: boundAssignment.epoch,
        kind: "session.prompt",
        targetSessionId: sessionId,
        state: "accepted",
        maxAttempts: 1,
        logicalOperationKey: `prompt-op-${commandId}`,
        requestSchema: "maister.command.request.v1",
        requestSha256: "a".repeat(64),
        ownerKind: "agent_turn",
        ownerRef: {
          version: 1 as const,
          turnId,
          runId,
          variant: "initial" as const,
          promptOrdinal: 0,
          assignmentId: boundAssignment.id,
          assignmentEpoch: boundAssignment.epoch,
          incarnationId,
          runSessionId,
        },
      });

      await db.insert(agentTurns).values({
        id: turnId,
        runId,
        ordinal: 0,
        variant: "initial",
        logicalKey: "turn-0",
        prompt: "Implement feature and preserve local state across clarification",
        state: "dispatched",
        executionAssignmentId: boundAssignment.id,
        assignmentEpoch: boundAssignment.epoch,
        runSessionId,
        incarnationId,
        commandId,
      });

      fake.sessions.set(sessionId, {
        sessionId,
        runId,
        stepId: "agent",
        acpSessionId,
        executionWorkspaceId: "ws-dac05",
        assignmentEpoch: boundAssignment.epoch,
        createdByCommandId: "seed",
        status: "live",
      });

      const question = await createOrActivateAgentQuestion(
        {
          projectId: project.id,
          taskId,
          sourceRunId: runId,
          sourceAgentId: agentId,
          question: "Which target should the migration use?",
          schema: {
            schemaVersion: 1,
            fields: [
              { name: "target", type: "string" as const, required: true },
            ],
          },
          reTriggerMode: "agent",
          requestKey: `dac05-q1-${runId.slice(0, 8)}`,
          continuationVersion: 1,
          continuationDisposition: "resume",
          continuationInstruction:
            "Apply the confirmed target without reverting committed or dirty edits.",
        },
        { db: db as never, executionHosts: hosts },
      );

      // Settle interrupted source prompt with canonical host event ordering after checkpoint.
      const exitRows = await database.pool.query(
        `SELECT event_stream_id, host_sequence FROM execution_events WHERE run_id=$1 AND event_type='session.exited' ORDER BY id DESC LIMIT 1`,
        [runId],
      );
      const eventStreamId = exitRows.rows[0]?.event_stream_id ?? `stream-${hostId}`;
      const maxSeqRow = await database.pool.query(
        `SELECT coalesce(max(host_sequence), 1)::bigint AS max_seq FROM execution_events WHERE event_stream_id=$1`,
        [eventStreamId],
      );
      const nextHostSeq = (BigInt(maxSeqRow.rows[0].max_seq) + 1000n).toString();
      const terminalEventId = randomUUID();
      const terminalPayload = {
        commandId,
        kind: "session.prompt",
        phase: "rejected",
        status: "failed",
        error: {
          code: "ACP_PROTOCOL",
          message: "session checkpointed",
          details: { reason: "session_checkpointed" },
        },
      };
      const terminalJson = JSON.stringify(terminalPayload);
      const terminalSha = createHash("sha256").update(terminalJson).digest("hex");
      await database.pool.query(
        `INSERT INTO execution_events(id,source,source_key,run_id,execution_host_id,execution_assignment_id,assignment_epoch,run_session_incarnation_id,host_boot_id,host_session_id,event_stream_id,host_sequence,envelope_version,event_type,payload_schema,payload,payload_sha256,payload_bytes,occurred_at,ingest_disposition)
         VALUES($1,'host',$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,1,'session.command','maister.session.command.v1',$12,$13,$14,now(),'accepted')`,
        [
          terminalEventId,
          `host:${terminalEventId}`,
          runId,
          hostId,
          boundAssignment.id,
          boundAssignment.epoch,
          incarnationId,
          fake.identity.bootId,
          sessionId,
          eventStreamId,
          nextHostSeq,
          terminalJson,
          terminalSha,
          Buffer.byteLength(terminalJson),
        ],
      );
      await db
        .update(executionCommands)
        .set({
          state: "failed",
          terminalEventId,
          terminalEvidenceSha256: terminalSha,
          retiredAt: new Date(),
          completedAt: new Date(),
          lastError: {
            code: "ACP_PROTOCOL",
            message: "session checkpointed",
            details: { reason: "session_checkpointed" },
          },
        })
        .where(eq(executionCommands.id, commandId));

      return {
        db,
        project,
        taskId,
        runId,
        agentId,
        linkId,
        ws,
        fake,
        hostId,
        hosts,
        acpSessionId,
        priorEpoch: boundAssignment.epoch,
        question,
        parkedHeadSha,
        trackedBytesSha,
        untrackedBytesSha,
        cleanup,
      };
    } catch (error) {
      cleanup();
      throw error;
    }
  }

  it("IT-DAC-05 resumes exact writable primary session preserving dirty tracked/untracked files and local commit with renewed epoch/token, fenced claim, and confirmed prompt acceptance", async () => {
    const ctx = await seedWritablePrimaryCheckpoint({ adapter: "claude" });

    try {
      const {
        db,
        project,
        runId,
        ws,
        fake,
        hosts,
        acpSessionId,
        priorEpoch,
        question,
        parkedHeadSha,
        trackedBytesSha,
        untrackedBytesSha,
      } = ctx;

      const answerRes = await respondToHitl(
        {
          runId,
          hitlRequestId: question.hitlRequestId,
          body: { response: { target: "eu-central" }, chosenDisposition: "resume" },
        },
        {
          kind: "user",
          userId: adminId,
          label: "Admin",
          preauthorizedProjectId: project.id,
        },
        { db, executionHosts: hosts },
      );
      expect(answerRes.status).toBe(202);

      // Race C3 promotion and interactive claim — exactly ONE claims the slot.
      const [c3Result, slotResult] = await raceForSchedulerLock(db, "IT-DAC-05", () => Promise.all([
        promoteNextPending({ db, pool: "agent", startAgentRun: async () => {} }),
        claimAgentResumeSlot(db, runId, hosts),
      ]));
      const c3Won = c3Result.promotedRunId === runId;
      const slotWon = slotResult.outcome === "claimed";
      expect(Number(c3Won) + Number(slotWon)).toBe(1);

      const [resumedRunRow] = await db
        .select({
          status: runs.status,
          executionAssignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(eq(runs.id, runId));
      expect(resumedRunRow.status).toBe("Running");

      const [newAssignment] = await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.id, resumedRunRow.executionAssignmentId!));
      expect(newAssignment.epoch).toBe(priorEpoch + 1);
      expect(newAssignment.placementReason).toBe("resume");

      // Drive the resumed session through the REAL session driver!
      scriptAgentTurn(fake, {
        text: 'Done!\n```json maister:output\n{"schemaVersion":1,"outcome":"complete","summary":"Completed after clarification","work":{"summary":"Updated target","changedPaths":["committed-work.ts"]},"verification":{"reportedChecks":[]},"limitations":[]}\n```',
      });

      await startAgentSession(runId, {
        db,
        executionHosts: hosts,
        assignmentId: newAssignment.id,
        signal: AbortSignal.timeout(15_000),
      });

      // Verify exact createSession resumed the original ACP session handle.
      const creates = fake.callsOf("createSession");
      expect(creates).toHaveLength(1);
      expect(creates[0].envelope?.payload).toMatchObject({
        resumeSessionId: acpSessionId,
        readOnlySession: false,
      });

      // Verify exact prompt carried frozen continuation instruction + exact human answer.
      const prompts = fake.callsOf("startPrompt");
      expect(prompts).toHaveLength(1);
      const promptPayload = prompts[0].envelope?.payload as { prompt?: string };
      expect(String(promptPayload?.prompt)).toContain(
        "Apply the confirmed target without reverting committed or dirty edits.",
      );
      expect(String(promptPayload?.prompt)).toContain("eu-central");

      // Verify `continued` was marked AFTER driver-confirmed prompt acceptance.
      const [hitlAfter] = await db
        .select({
          continuationOutcome: hitlRequests.continuationOutcome,
          deliveryCommandId: hitlRequests.deliveryCommandId,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, question.hitlRequestId));
      expect(hitlAfter.continuationOutcome).toBe("continued");
      expect(hitlAfter.deliveryCommandId).toBeTruthy();
      const [completed] = await db
        .select({ status: runs.status, validity: runResults.validity, value: runResults.value })
        .from(runs)
        .innerJoin(runResults, eq(runResults.runId, runs.id))
        .where(eq(runs.id, runId));
      expect(completed).toMatchObject({
        status: "Review", validity: "valid", value: { outcome: "complete" },
      });
      const episodes = await db
        .select({ state: agentContinuationEpisodes.state, claim: agentContinuationEpisodes.claimToken })
        .from(agentContinuationEpisodes)
        .where(eq(agentContinuationEpisodes.runId, runId));
      expect(episodes).toEqual([{ state: "closed", claim: null }]);

      // Verify ALL writable workspace artifacts are byte-for-byte unchanged!
      expect(await gitHead(ws.worktreePath!)).toBe(parkedHeadSha);
      expect(
        createHash("sha256")
          .update(await readFile(path.join(ws.worktreePath!, "tracked.txt")))
          .digest("hex"),
      ).toBe(trackedBytesSha);
      expect(
        createHash("sha256")
          .update(
            await readFile(
              path.join(ws.worktreePath!, "notes", "wip-untracked.txt"),
            ),
          )
          .digest("hex"),
      ).toBe(untrackedBytesSha);

      // Verify zero relaunch: still only ONE Run on this task!
      const taskRuns = await db
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.taskId, ctx.taskId));
      expect(taskRuns).toHaveLength(1);
    } finally {
      ctx.cleanup();
    }
  }, 60_000);

  it("IT-EDGE-DAC-03 refuses writable resume without recreating worktree or sending prompt when worktree is missing, local commit is lost, dirty bytes changed, or adapter is pending_smoke, keeping checkpoint recoverable", async () => {
    // Case A: Missing retained worktree after checkpoint.
    const missingCtx = await seedWritablePrimaryCheckpoint({ adapter: "claude" });
    try {
      await respondToHitl(
        {
          runId: missingCtx.runId,
          hitlRequestId: missingCtx.question.hitlRequestId,
          body: { response: { target: "prod" }, chosenDisposition: "resume" },
        },
        {
          kind: "user",
          userId: adminId,
          label: "Admin",
          preauthorizedProjectId: missingCtx.project.id,
        },
        { db: missingCtx.db, executionHosts: missingCtx.hosts },
      );

      // Externally remove the retained worktree after checkpoint!
      await rm(missingCtx.ws.worktreePath!, { recursive: true, force: true });
      await execFileAsync("git", [
        "-C",
        missingCtx.ws.parentRepoPath!,
        "worktree",
        "prune",
      ]);

      const claim = await claimAgentResumeSlot(
        missingCtx.db,
        missingCtx.runId,
        missingCtx.hosts,
      );
      expect(claim.outcome).toBe("claimed");

      await startAgentSession(missingCtx.runId, {
        db: missingCtx.db,
        executionHosts: missingCtx.hosts,
        assignmentId: claim.outcome === "claimed" ? claim.assignmentId : null,
      });

      // Zero recreation, zero createSession, zero startPrompt!
      await expect(stat(missingCtx.ws.worktreePath!)).rejects.toThrow();
      expect(missingCtx.fake.callsOf("createSession")).toHaveLength(0);
      expect(missingCtx.fake.callsOf("startPrompt")).toHaveLength(0);

      // Checkpoint stays recoverable in NeedsInputIdle with exact typed blocker reason!
      const [runAfter] = await missingCtx.db
        .select({
          status: runs.status,
          resumeRequestedAt: runs.resumeRequestedAt,
        })
        .from(runs)
        .where(eq(runs.id, missingCtx.runId));
      expect(runAfter).toEqual({
        status: "NeedsInputIdle",
        resumeRequestedAt: null,
      });
      const [hitlAfter] = await missingCtx.db
        .select({
          continuationOutcome: hitlRequests.continuationOutcome,
          continuationReason: hitlRequests.continuationReason,
          response: hitlRequests.response,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, missingCtx.question.hitlRequestId));
      expect(hitlAfter).toMatchObject({
        continuationOutcome: "refused",
        continuationReason: "resumed_worktree_missing",
        response: { target: "prod" },
      });

      // Operator can still explicitly End the recoverable checkpoint.
      const ended = await endPausedAssignedQuestion(missingCtx.db, {
        projectId: missingCtx.project.id,
        runId: missingCtx.runId,
        hitlRequestId: missingCtx.question.hitlRequestId,
        actorUserId: adminId,
      });
      expect(ended.runStatus).toBe("Abandoned");
    } finally {
      missingCtx.cleanup();
    }

    // Case B: Changed dirty bytes after checkpoint.
    const dirtyDriftCtx = await seedWritablePrimaryCheckpoint({ adapter: "claude" });
    try {
      await respondToHitl(
        {
          runId: dirtyDriftCtx.runId,
          hitlRequestId: dirtyDriftCtx.question.hitlRequestId,
          body: { response: { target: "prod" }, chosenDisposition: "resume" },
        },
        {
          kind: "user",
          userId: adminId,
          label: "Admin",
          preauthorizedProjectId: dirtyDriftCtx.project.id,
        },
        { db: dirtyDriftCtx.db, executionHosts: dirtyDriftCtx.hosts },
      );
      await writeFile(
        path.join(dirtyDriftCtx.ws.worktreePath!, "notes", "wip-untracked.txt"),
        "externally-tampered-bytes\n",
      );
      const claim = await claimAgentResumeSlot(
        dirtyDriftCtx.db,
        dirtyDriftCtx.runId,
        dirtyDriftCtx.hosts,
      );
      expect(claim.outcome).toBe("claimed");
      await startAgentSession(dirtyDriftCtx.runId, {
        db: dirtyDriftCtx.db,
        executionHosts: dirtyDriftCtx.hosts,
        assignmentId: claim.outcome === "claimed" ? claim.assignmentId : null,
      });
      expect(dirtyDriftCtx.fake.callsOf("createSession")).toHaveLength(0);
      expect(dirtyDriftCtx.fake.callsOf("startPrompt")).toHaveLength(0);
      const [hitlDirty] = await dirtyDriftCtx.db
        .select({
          continuationOutcome: hitlRequests.continuationOutcome,
          continuationReason: hitlRequests.continuationReason,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, dirtyDriftCtx.question.hitlRequestId));
      expect(hitlDirty).toEqual({
        continuationOutcome: "refused",
        continuationReason: "resumed_worktree_dirty_bytes_changed",
      });
    } finally {
      dirtyDriftCtx.cleanup();
    }

    // Case C: Lost local commit after checkpoint.
    const commitDriftCtx = await seedWritablePrimaryCheckpoint({
      adapter: "claude",
      dirtyTracked: false,
      untrackedFile: false,
    });
    try {
      await respondToHitl(
        {
          runId: commitDriftCtx.runId,
          hitlRequestId: commitDriftCtx.question.hitlRequestId,
          body: { response: { target: "prod" }, chosenDisposition: "resume" },
        },
        {
          kind: "user",
          userId: adminId,
          label: "Admin",
          preauthorizedProjectId: commitDriftCtx.project.id,
        },
        { db: commitDriftCtx.db, executionHosts: commitDriftCtx.hosts },
      );
      await execFileAsync("git", [
        "-C",
        commitDriftCtx.ws.worktreePath!,
        "reset",
        "--hard",
        commitDriftCtx.ws.baseCommit!,
      ]);
      const claim = await claimAgentResumeSlot(
        commitDriftCtx.db,
        commitDriftCtx.runId,
        commitDriftCtx.hosts,
      );
      expect(claim.outcome).toBe("claimed");
      await startAgentSession(commitDriftCtx.runId, {
        db: commitDriftCtx.db,
        executionHosts: commitDriftCtx.hosts,
        assignmentId: claim.outcome === "claimed" ? claim.assignmentId : null,
      });
      expect(commitDriftCtx.fake.callsOf("createSession")).toHaveLength(0);
      expect(commitDriftCtx.fake.callsOf("startPrompt")).toHaveLength(0);
      const [hitlCommit] = await commitDriftCtx.db
        .select({
          continuationOutcome: hitlRequests.continuationOutcome,
          continuationReason: hitlRequests.continuationReason,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, commitDriftCtx.question.hitlRequestId));
      expect(hitlCommit).toEqual({
        continuationOutcome: "refused",
        continuationReason: "resumed_worktree_commit_changed",
      });
    } finally {
      commitDriftCtx.cleanup();
    }

    // Case D: Pending-smoke adapter (gemini: load_session_pending_smoke) refused cleanly.
    const pendingSmokeCtx = await seedWritablePrimaryCheckpoint({
      adapter: "gemini",
    });
    try {
      await respondToHitl(
        {
          runId: pendingSmokeCtx.runId,
          hitlRequestId: pendingSmokeCtx.question.hitlRequestId,
          body: { response: { target: "prod" }, chosenDisposition: "resume" },
        },
        {
          kind: "user",
          userId: adminId,
          label: "Admin",
          preauthorizedProjectId: pendingSmokeCtx.project.id,
        },
        { db: pendingSmokeCtx.db, executionHosts: pendingSmokeCtx.hosts },
      );
      const claim = await claimAgentResumeSlot(
        pendingSmokeCtx.db,
        pendingSmokeCtx.runId,
        pendingSmokeCtx.hosts,
      );
      expect(claim.outcome).toBe("claimed");
      await startAgentSession(pendingSmokeCtx.runId, {
        db: pendingSmokeCtx.db,
        executionHosts: pendingSmokeCtx.hosts,
        assignmentId: claim.outcome === "claimed" ? claim.assignmentId : null,
      });
      expect(pendingSmokeCtx.fake.callsOf("createSession")).toHaveLength(0);
      expect(pendingSmokeCtx.fake.callsOf("startPrompt")).toHaveLength(0);
      const [hitlAdapter] = await pendingSmokeCtx.db
        .select({
          continuationOutcome: hitlRequests.continuationOutcome,
          continuationReason: hitlRequests.continuationReason,
        })
        .from(hitlRequests)
        .where(eq(hitlRequests.id, pendingSmokeCtx.question.hitlRequestId));
      expect(hitlAdapter).toEqual({
        continuationOutcome: "refused",
        continuationReason: "writable_adapter_resume_unsupported",
      });
    } finally {
      pendingSmokeCtx.cleanup();
    }
  }, 90_000);
});
