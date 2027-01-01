// ADR-121 §3 (T7/T8): priority + advisory-confidence + pause write paths against
// real Postgres. Covers the shared SET/CLEAR mapper from BOTH the human task
// service and the agent triage service, plus the Backlog gate / pause exemption.

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { PATCH as patchAgent } from "@/app/api/projects/[slug]/agents/[agentId]/route";
import { PATCH as patchSettings } from "@/app/api/projects/[slug]/settings/route";
import { PATCH as patchTask } from "@/app/api/projects/[slug]/tasks/[number]/route";
import { deferQueuedTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-disposition";
import { requestClarification } from "@/lib/tasks/clarification-requests";
import { addProjectMember, seedActiveUser } from "@/test-support/librarian-seed";
import { GET as launchOptions } from "@/app/api/runs/launch-options/route";
import { GET as helperOptions } from "@/app/api/task-launch-intents/options/route";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { attachAgent, detachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import { listAvailableProjectPackageSkills } from "@/lib/capabilities/selected-skills";
import * as fullSchema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import type { Db } from "@/lib/execution-host/db";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import {
  attachPackage,
  detachPackage,
  installPackageRevision,
} from "@/lib/packages/attach";
import { getBoardData } from "@/lib/queries/board";
import { listProjectTaskTargets } from "@/lib/queries/project-catalog";
import { getWorkTable } from "@/lib/queries/work-table";
import { runAutoLaunchTriagedJob } from "@/lib/scheduler/handlers/auto-launch-triaged";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { acceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import { resolveAgentTaskLaunchSettings } from "@/lib/tasks/launch-agent-resolution";
import { launchAcceptedTaskAgentRun } from "@/lib/agents/launch";
import { defaultTransport, setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import { clearC2Claim, countLiveAutoFlowRuns, loadC2CandidateRows } from "@/lib/scheduler/c2-eligibility";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { createTask, updateTask } from "@/lib/services/tasks";
import {
  completeTaskFromConfirmedMerge,
  completeTaskInTransaction,
} from "@/lib/services/task-completion";
import { reopenRun } from "@/lib/runs/reopen";
import {
  applyTriageFlag,
  applyTriageVerdict,
  setTaskQueueFields,
} from "@/lib/services/triage";
import { automaticQualificationRequestKey, enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { readFullyReservedHosts } from "@/lib/execution-host/host-capacity";
import { insertLocalHost, markHostReadiness, retireHost } from "@/lib/execution-host/hosts";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { checkAttachmentCapacityForLinkId } from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns } from "@/lib/scheduler/capacity";
import { checkReleasedAgentResumeGate } from "@/lib/scheduler/agent-resume-gate";
import { tryStartRun } from "@/lib/scheduler/admission";
import { promoteNextPending } from "@/lib/scheduler/promotion-dispatch";
import { driveClaimedTaskLaunchIntent, prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { claimTaskLaunchIntent, lockedTaskLaunchClaim } from "@/lib/tasks/launch-dispatch-claim";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import type { TaskLaunchPlacementPolicy } from "@/lib/tasks/launch-schema";
import { replaceInteractiveTaskLaunch, replaceTokenTaskLaunch } from "@/lib/tasks/launch-replace";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import { issueToken } from "@/lib/tokens/issue";
import {
  acceptVersionedInteractiveHelperTaskLaunch,
  acceptVersionedInteractiveTaskLaunch,
  acceptVersionedTokenTaskLaunch,
  cancelVersionedInteractiveTaskLaunch,
  taskLaunchV2Preview,
  versionedTaskLaunchForUser,
  versionedTaskLaunchForTokenWrite,
  versionedLaunchPayloadDigest,
} from "@/lib/tasks/launch-v2";
import { canonicalSelectedSkillPins, taskAgentAttachmentDigest } from "@/lib/tasks/agent-attachment-digest";
import {
  AGENT_TASK_CONTRACT_SHA256,
  buildAgentTaskContract,
} from "@/lib/run-results/agent-task-schema";
import { pendingLaunchEnvelope } from "@/lib/tasks/launch-placement-policy";
import { buildTaskLaunchExecutionWitness } from "@/lib/tasks/launch-target-assignment";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { armedAutomaticTaskLaunchBasis } from "@/lib/tasks/launch-automatic";
import {
  acceptInteractiveHelperAgentTaskLaunch,
  acceptInteractiveTaskLaunch,
  acceptTokenTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  loadTaskQualificationInput,
  prepareTaskQualification,
} from "@/lib/tasks/qualification";
import { automaticAgentTargetEligibilityPredicate, automaticArmStateSql } from "@/lib/tasks/qualification-predicates";
import { requestTaskRequalificationIfCurrent } from "@/lib/tasks/qualification-requalification";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import { raceInLockOrder } from "@/test-support/fault-barriers";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  bindTaskIntent,
  insertDirectPrimaryAgentRun,
  seedPreparingTaskIntent,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import { qualificationFixture } from "@/test-support/task-qualification";
import { seedTaskLaunchFixture, seedTaskLaunchFlow } from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const schema = fullSchema as unknown as Record<string, any>;
const { tasks } = schema;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let userId: string;
let tempRoot: string;
let supervisor: Awaited<ReturnType<typeof fakeExecutionHosts>>;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => testDatabase.db,
}));

vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({ id: userId }),
    requireProjectAction: (projectId: string, action: import("@/lib/authz").ProjectAction) =>
      actual.requireProjectActionForUser(userId, projectId, action),
  };
});

let seq = 0;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_queue_write_test",
  });

  db = testDatabase.db;
  tempRoot = await mkdtempReal("queue-write-paths-");
  supervisor = await fakeExecutionHosts(testDatabase.db);

  userId = randomUUID();
  await db.insert(schema.users).values({
    id: userId,
    email: `qw-${userId.slice(0, 8)}@example.test`,
    role: "admin",
    accountStatus: "active",
  });
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

async function seedTask(
  status: "Backlog" | "InFlight" = "Backlog",
): Promise<{ projectId: string; taskId: string }> {
  const projectId = randomUUID();
  const taskId = randomUUID();
  const slug = `qw-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: `QW ${slug}`,
    repoPath: `/tmp/${slug}`,
    taskKey: `Q${projectId.slice(0, 8)}`.toUpperCase(),
  });

  seq += 1;
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: seq,
    title: "t",
    prompt: "p",
    status,
  });

  return { projectId, taskId };
}

async function readTask(
  taskId: string,
  projectId: string,
): Promise<{
  priority: string;
  triageConfidence: string | null;
  queuePaused: boolean;
  triageStatus: string | null;
}> {
  const rows = await db
    .select({
      priority: tasks.priority,
      triageConfidence: tasks.triageConfidence,
      queuePaused: tasks.queuePaused,
      triageStatus: tasks.triageStatus,
    })
    .from(tasks)
    .where(and(eq(tasks.id, taskId), eq(tasks.projectId, projectId)));

  return rows[0] as any;
}

const ACTOR = (id: string) => ({ type: "user" as const, id });

describe("ADR-121 human write path (updateTask)", () => {
  it("round-trips priority + confidence: SET → CLEAR → re-SET", async () => {
    const { projectId, taskId } = await seedTask();

    await updateTask(
      taskId,
      projectId,
      { priority: "high", triageConfidence: 0.5 },
      db,
    );
    let row = await readTask(taskId, projectId);

    expect(row.priority).toBe("high");
    expect(Number(row.triageConfidence)).toBe(0.5);

    // CLEAR: priority → 'normal', confidence → NULL.
    await updateTask(
      taskId,
      projectId,
      { priority: null, triageConfidence: null },
      db,
    );
    row = await readTask(taskId, projectId);
    expect(row.priority).toBe("normal");
    expect(row.triageConfidence).toBeNull();

    // re-SET.
    await updateTask(taskId, projectId, { priority: "urgent" }, db);
    row = await readTask(taskId, projectId);
    expect(row.priority).toBe("urgent");
  });

  it("writes queuePaused and exempts it from the Backlog gate (INV-10)", async () => {
    const backlog = await seedTask("Backlog");

    await updateTask(
      backlog.taskId,
      backlog.projectId,
      { queuePaused: true },
      db,
    );
    expect(
      (await readTask(backlog.taskId, backlog.projectId)).queuePaused,
    ).toBe(true);

    const inflight = await seedTask("InFlight");

    // Pause works while InFlight (dequeue a resume / stop auto-relaunch).
    await updateTask(
      inflight.taskId,
      inflight.projectId,
      { queuePaused: true },
      db,
    );
    expect(
      (await readTask(inflight.taskId, inflight.projectId)).queuePaused,
    ).toBe(true);

    // ...but a config field (priority) on an InFlight task is refused.
    try {
      await updateTask(
        inflight.taskId,
        inflight.projectId,
        { priority: "high" },
        db,
      );
      throw new Error("expected PRECONDITION");
    } catch (err) {
      expect(isMaisterError(err)).toBe(true);
      expect((err as { code: string }).code).toBe("PRECONDITION");
    }
  });
});

describe("ADR-121 agent write path (triage service)", () => {
  it("applyTriageVerdict sets priority+confidence alongside the verdict (triaged)", async () => {
    const { projectId, taskId } = await seedTask();

    await db.transaction(async (tx) => {
      await applyTriageVerdict(tx as any, {
        taskId,
        projectId,
        verdict: {},
        actor: ACTOR(userId),
        queueFields: { priority: "urgent", triageConfidence: 0.9 },
      });
    });

    const row = await readTask(taskId, projectId);

    expect(row.priority).toBe("urgent");
    expect(Number(row.triageConfidence)).toBe(0.9);
    expect(row.triageStatus).toBe("triaged");
  });

  it("applyTriageFlag accepts priority alongside a flag (F6 independence)", async () => {
    const { projectId, taskId } = await seedTask();

    await db.transaction(async (tx) => {
      await applyTriageFlag(tx as any, {
        taskId,
        projectId,
        actor: ACTOR(userId),
        queueFields: { priority: "low" },
      });
    });

    const row = await readTask(taskId, projectId);

    expect(row.priority).toBe("low");
    expect(row.triageStatus).toBe("flagged");
  });

  it("setTaskQueueFields is a pure update — no triage stamp", async () => {
    const { projectId, taskId } = await seedTask();

    await db.transaction(async (tx) => {
      await setTaskQueueFields(tx as any, {
        taskId,
        projectId,
        actor: ACTOR(userId),
        queueFields: { priority: "high", triageConfidence: 0.25 },
      });
    });

    const row = await readTask(taskId, projectId);

    expect(row.priority).toBe("high");
    expect(Number(row.triageConfidence)).toBe(0.25);
    expect(row.triageStatus).toBeNull();
  });
});

describe("joint authorization gate for automatic direct-agent work", () => {
  async function seedAutomaticAgentFixture(
    taskQueueSettings: {
      edgeDrain?: boolean;
      maxInFlightAuto?: number;
      allowAgentAutoLaunch?: boolean;
    } | null,
  ) {
    const projectId = randomUUID();
    const slug = `dar06-${projectId.slice(0, 8)}`;
    const repoPath = await initRepo(path.join(tempRoot, slug));
    const baseSha = await git(repoPath, "rev-parse", "HEAD");

    const runnerId = `runner-${projectId.slice(0, 8)}`;
    await db
      .insert(schema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await testDatabase.pool.query(
      "INSERT INTO platform_runtime_settings(id, default_runner_id) VALUES ('singleton', $1) ON CONFLICT (id) DO UPDATE SET default_runner_id = $1",
      [runnerId],
    );
    await db.insert(schema.projects).values({
      id: projectId,
      slug,
      name: `DAR06 ${slug}`,
      repoPath,
      taskKey: `D${projectId.slice(0, 7)}`.toUpperCase(),
      defaultRunnerId: runnerId,
      taskQualificationBaseline: "required",
      taskQualificationOverride: "required",
      taskQueueSettings,
    });
    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId,
      userId,
      role: "owner",
    });

    const pkgName = `dar06-team-${projectId.slice(0, 6)}`;
    const pkgDir = path.join(tempRoot, `pkg-${projectId.slice(0, 8)}`);
    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(pkgDir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${pkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
      "utf8",
    );
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev.md"),
      [
        "---",
        "name: Developer",
        "description: Direct task implementation agent",
        "kind: code_delivery",
        "mode: session",
        "workspace: worktree",
        "triggers: [manual]",
        "risk_tier: standard",
        "route_when: Suitable for scoped implementation tasks.",
        "---",
        "Implement the assigned task carefully.",
      ].join("\n"),
      "utf8",
    );

    const installed = await installPackageRevision({
      source: pkgDir,
      version: `${pkgName}/v1.0.0`,
      trustStatus: "trusted",
      db: db as unknown as Db,
    });
    await attachPackage({
      db: db as unknown as Db,
      projectId,
      projectSlug: slug,
      packageInstallId: installed.id,
      workspaceRoot: tempRoot,
    });
    await registerPackageAgents(installed.id, db as unknown as Db);

    const agentId = `${pkgName}:dev`;
    const review = (
      await readBindingImpact(db as unknown as Db, { projectId, agentId })
    ).guard;
    const { linkId } = await attachAgent(
      {
        projectId,
        agentId,
        review,
        enabled: true,
        taskParticipation: "manual",
      },
      db as unknown as Db,
    );

    return {
      projectId,
      slug,
      repoPath,
      baseSha,
      runnerId,
      agentId,
      linkId,
      packageInstallId: installed.id,
    };
  }

  async function setUpV2(
    fixture: Awaited<ReturnType<typeof seedAutomaticAgentFixture>>,
    cleanup: AsyncDisposableStack,
  ): Promise<void> {
    const client = testDatabase.db;
    const { projectId } = fixture;
    const { host, fake } = supervisor;
    const [runner] = await client.select().from(fullSchema.platformAcpRunners)
      .where(eq(fullSchema.platformAcpRunners.id, fixture.runnerId));
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
    cleanup.defer(async () => {
      vi.unstubAllEnvs();
      fake.setDiagnostics(null);
      setDefaultTransportForTests(fake.transport);
      await client.update(fullSchema.executionHosts).set({ capabilities: host.capabilities })
        .where(eq(fullSchema.executionHosts.id, host.id));
      await client.update(fullSchema.projects).set({ executionHostAutoPlacement: false })
        .where(eq(fullSchema.projects.id, projectId));
    });
    const directProjectRunners = {
      checkedAt: new Date().toISOString(), revisions: { [runner.id]: projectRunnerRevision(runner) },
    };
    await client.update(fullSchema.executionHosts).set({ capabilities: {
      ...host.capabilities, workspaceProtocol: [1], directProjectRunners,
    } }).where(eq(fullSchema.executionHosts.id, host.id));
    await client.update(fullSchema.projects).set({ executionHostAutoPlacement: true })
      .where(eq(fullSchema.projects.id, projectId));
    const checkedAt = directProjectRunners.checkedAt;
    const smoke = { status: "ok" as const, reason: null, checkedAt, protocolVersion: 1 };
    fake.setDiagnostics({
      kind: "ready",
      diagnostics: {
        status: "ready", version: "test", checkedAt, envRefs: [],
        adapters: [{
          id: "claude", binary: "claude-agent-acp", source: "path", path: "/fixture/claude-agent-acp",
          available: true, version: "1", error: null,
          smoke: {
            ...smoke, capabilityEnforcement: smoke,
            readOnlySession: { ...smoke, probeVersion: 1, staleReason: null },
          },
        }],
      },
    });
    const transport = {
      ...fake.transport,
      observeWorkspaceRevision: async (_repositoryId: string, ref: string) => git(fixture.repoPath, "rev-parse", "--verify", ref),
      capabilities: async (opts) => {
        const current = await fake.transport.capabilities(opts);
        if (!current) throw new Error("Missing fixture capabilities");
        return { ...current, eventStream: true, asyncPrompt: true, runtimeObjects: true, workspaceProtocol: [1] };
      },
      resolveWorkspaceRevision: async (repositoryId, ref, pinnedCommit) => ({
        repositoryId, ref, commit: await git(fixture.repoPath, "rev-parse", "--verify", ref),
        pinnedCommit: pinnedCommit && await git(fixture.repoPath, "rev-parse", "--verify", pinnedCommit),
      }),
    } satisfies typeof fake.transport;
    setDefaultTransportForTests(transport);
  }

  async function submitAgentQualification(args: {
    projectId: string;
    taskId: string;
    linkId: string;
    expectedLinkRevision: number;
    enqueue: boolean;
  }) {
    const input = await loadTaskQualificationInput(
      db as unknown as Db,
      args.projectId,
      args.taskId,
    );
    const prepared = await prepareTaskQualification(db as unknown as Db, {
      projectId: args.projectId,
      taskId: args.taskId,
      author: { kind: "user", identity: `user:${userId}`, userId },
      request: {
        expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: input.currentQualificationRevision,
        requestKey: randomUUID(),
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: args.linkId,
          expectedLinkRevision: args.expectedLinkRevision,
          enqueue: args.enqueue,
        },
      },
    });

    return db.transaction(async (tx) => prepared.apply(tx as unknown as Db));
  }

  async function readLinkRevision(linkId: string): Promise<number> {
    const [row] = await db
      .select({ linkRevision: schema.agentProjectLinks.linkRevision })
      .from(schema.agentProjectLinks)
      .where(eq(schema.agentProjectLinks.id, linkId));

    return Number(row.linkRevision);
  }

  async function readTaskArmState(taskId: string) {
    const [row] = await db
      .select({
        launchMode: tasks.launchMode,
        launchArmedAt: tasks.launchArmedAt,
        assignedAgentLinkId: tasks.assignedAgentLinkId,
        triageStatus: tasks.triageStatus,
        launchIntent: tasks.launchIntent,
        queuePaused: tasks.queuePaused,
      })
      .from(tasks)
      .where(eq(tasks.id, taskId));

    return row;
  }

  it("IT-DAR-06: enforces the 2x3 project/link matrix, never infers from edgeDrain or triageConfidence, and preserves ADR-200 manual launch", async () => {
    // 1. Project allowAgentAutoLaunch=false with edgeDrain=true + link=automatic ->
    //    project denial reduces permitted participation to manual and prevents auto-arming.
    const denied = await seedAutomaticAgentFixture({ edgeDrain: true });
    const deniedReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: denied.projectId,
        agentId: denied.agentId,
      })
    ).guard;

    await updateAgentLink(
      {
        projectId: denied.projectId,
        agentId: denied.agentId,
        review: deniedReview,
        patch: { taskParticipation: "automatic" },
      },
      db as unknown as Db,
    );
    const deniedCatalog = await listProjectTaskTargets(
      denied.projectId,
      db as unknown as Db,
    );

    expect(deniedCatalog.agents).toHaveLength(1);
    expect(deniedCatalog.agents[0]?.taskParticipation).toBe("manual");

    const deniedTask = await createTask(
      {
        title: "Denied by project setting",
        prompt: "Must stay manual",
      },
      { projectId: denied.projectId },
      db as unknown as Db,
    );
    await updateTask(
      deniedTask.taskId,
      denied.projectId,
      { triageConfidence: 0.99 },
      db,
    );
    await submitAgentQualification({
      projectId: denied.projectId,
      taskId: deniedTask.taskId,
      linkId: denied.linkId,
      expectedLinkRevision: await readLinkRevision(denied.linkId),
      enqueue: true,
    });
    expect(await readTaskArmState(deniedTask.taskId)).toMatchObject({
      assignedAgentLinkId: denied.linkId,
      triageStatus: "triaged",
      launchMode: null,
      launchArmedAt: null,
    });

    // Enabling allowAgentAutoLaunch later NEVER retroactively arms the waiting task.
    await db
      .update(schema.projects)
      .set({
        taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: true },
      })
      .where(eq(schema.projects.id, denied.projectId));
    expect(await readTaskArmState(deniedTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    // 2. Project allowAgentAutoLaunch=true across link participation {off, manual, automatic}
    const allowed = await seedAutomaticAgentFixture({
      edgeDrain: false,
      allowAgentAutoLaunch: true,
    });

    // 2a. link=manual -> assignable, NEVER armed even with enqueue=true + confidence=0.99
    const manualTask = await createTask(
      {
        title: "Manual link task",
        prompt: "Link is manual only",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await updateTask(
      manualTask.taskId,
      allowed.projectId,
      { triageConfidence: 0.99 },
      db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: manualTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    expect(await readTaskArmState(manualTask.taskId)).toMatchObject({
      assignedAgentLinkId: allowed.linkId,
      launchMode: null,
      launchArmedAt: null,
    });

    // Upgrading link to automatic NEVER retroactively arms manualTask.
    const autoReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
      })
    ).guard;
    await updateAgentLink(
      {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
        review: autoReview,
        patch: { taskParticipation: "automatic" },
      },
      db as unknown as Db,
    );
    expect(await readTaskArmState(manualTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    const allowedCatalog = await listProjectTaskTargets(
      allowed.projectId,
      db as unknown as Db,
    );
    expect(allowedCatalog.agents[0]?.taskParticipation).toBe("automatic");

    // 2b. Explicit intent 'none' and 'triage_only' NEVER arm; enqueue=false NEVER arms.
    for (const intent of ["none", "triage_only"] as const) {
      const blockedIntentTask = await createTask(
        {
          title: `Intent ${intent}`,
          prompt: "Must not auto-arm",
        },
        { projectId: allowed.projectId },
        db as unknown as Db,
      );
      await db
        .update(tasks)
        .set({ launchIntent: intent })
        .where(eq(tasks.id, blockedIntentTask.taskId));
      await submitAgentQualification({
        projectId: allowed.projectId,
        taskId: blockedIntentTask.taskId,
        linkId: allowed.linkId,
        expectedLinkRevision: await readLinkRevision(allowed.linkId),
        enqueue: true,
      });
      expect(await readTaskArmState(blockedIntentTask.taskId)).toMatchObject({
        assignedAgentLinkId: allowed.linkId,
        launchIntent: intent,
        launchMode: null,
        launchArmedAt: null,
      });
    }

    const noEnqueueTask = await createTask(
      {
        title: "No enqueue",
        prompt: "High confidence without enqueue",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await updateTask(
      noEnqueueTask.taskId,
      allowed.projectId,
      { triageConfidence: 0.99 },
      db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: noEnqueueTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: false,
    });
    expect(await readTaskArmState(noEnqueueTask.taskId)).toMatchObject({
      assignedAgentLinkId: allowed.linkId,
      launchMode: null,
      launchArmedAt: null,
    });

    const completedTask = await createTask(
      { title: "Previously launched", prompt: "Terminal with a retained arm" },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: completedTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    await db
      .update(tasks)
      .set({ status: "Done" })
      .where(eq(tasks.id, completedTask.taskId));

    // 2c. All 5 conditions met -> arms launch_mode='auto' + launch_armed_at,
    //     passes SQL predicate AND armedAutomaticTaskLaunchBasis!
    const armedTask = await createTask(
      {
        title: "Fully armed task",
        prompt: "All five conditions satisfied",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: armedTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    const armedState = await readTaskArmState(armedTask.taskId);
    expect(armedState.launchMode).toBe("auto");
    expect(armedState.launchArmedAt).toBeInstanceOf(Date);

    const eligibleRows = await db
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(
          eq(tasks.id, armedTask.taskId),
          automaticAgentTargetEligibilityPredicate(),
        ),
      );
    expect(eligibleRows.map((r) => r.id)).toEqual([armedTask.taskId]);

    const [{ armedTaskRow, project }] = await testDatabase.db
      .select({ armedTaskRow: fullSchema.tasks, project: fullSchema.projects })
      .from(fullSchema.tasks)
      .innerJoin(fullSchema.projects, eq(fullSchema.projects.id, fullSchema.tasks.projectId))
      .where(eq(fullSchema.tasks.id, armedTask.taskId));
    const launchSettings = {
      ...await resolveAgentTaskLaunchSettings(testDatabase.db, armedTaskRow, project,
        { agentId: allowed.agentId }, { assignedPrimary: true }),
      baseCommit: allowed.baseSha,
    };

    const basis = await armedAutomaticTaskLaunchBasis(
      db as unknown as Db,
      armedTaskRow,
      launchSettings,
      allowed.baseSha,
    );
    expect(basis.kind).toBe("automatic");
    expect(basis.evidenceSha).toBe(allowed.baseSha);

    // Completed tasks must not fill the first page, even with a large valid cap.
    await db
      .update(schema.projects)
      .set({
        taskQueueSettings: {
          edgeDrain: true,
          allowAgentAutoLaunch: true,
          maxInFlightAuto: 2_147_483_648,
        },
      })
      .where(eq(schema.projects.id, allowed.projectId));
    const candidates = await loadC2CandidateRows(db, "agent", {
      filterSchedulableCapacity: true,
      limit: 1,
    });
    expect(candidates.map((row) => row.taskId)).toEqual([armedTask.taskId]);

    // Prove that the capacity selector really applies the pre-limit predicate.
    await db.update(schema.projects).set({
      taskQueueSettings: { edgeDrain: false, allowAgentAutoLaunch: true },
    }).where(eq(schema.projects.id, allowed.projectId));
    expect(await loadC2CandidateRows(db, "agent", {
      filterSchedulableCapacity: true, limit: 1,
    })).toEqual([]);
    expect((await loadC2CandidateRows(db, "agent", { limit: 1 }))[0].taskId)
      .toBe(armedTask.taskId);
    await db.update(schema.projects).set({
      taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: true },
    }).where(eq(schema.projects.id, allowed.projectId));

    // 3. Pre-effect rechecks: SHA, branch, pause, open clarification, blocking relation,
    //    untrusted package, and project opt-out all refuse before effect.
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        launchSettings,
        "0".repeat(40),
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "qualification_evidence_stale" },
    });

    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        { ...launchSettings, baseBranch: "release" },
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "qualification_evidence_stale" },
    });

    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        { ...armedTaskRow, queuePaused: true },
        launchSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "queue_paused" },
    });

    // Open blocking clarification refuses (also triggers qualification invalidation)
    const clarificationTask = await createTask(
      {
        title: "Clarification blocked task",
        prompt: "Needs answer before auto launch",
      },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    await submitAgentQualification({
      projectId: allowed.projectId,
      taskId: clarificationTask.taskId,
      linkId: allowed.linkId,
      expectedLinkRevision: await readLinkRevision(allowed.linkId),
      enqueue: true,
    });
    const [clarificationTaskRowRaw] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, clarificationTask.taskId));
    const clarificationTaskRow =
      clarificationTaskRowRaw as typeof fullSchema.tasks.$inferSelect;
    const clarificationId = randomUUID();
    await db.insert(schema.taskClarifications).values({
      id: clarificationId,
      taskId: clarificationTask.taskId,
      seq: 1,
      originKind: "user",
      requesterUserId: userId,
      recipientUserId: userId,
      reason: "Clarify API contract",
      answerFormat: "text",
      question: "Which API version?",
      reTriggerMode: "none",
      blocking: true,
      status: "open",
    });
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        clarificationTaskRow,
        launchSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "clarification_pending" },
    });
    await db
      .delete(schema.taskClarifications)
      .where(eq(schema.taskClarifications.id, clarificationId));

    // Open blocking relation refuses
    const blockerTask = await createTask(
      { title: "Upstream blocker", prompt: "Finish first" },
      { projectId: allowed.projectId },
      db as unknown as Db,
    );
    const relationId = randomUUID();
    await db.insert(schema.taskRelations).values({
      id: relationId,
      projectId: allowed.projectId,
      fromTaskId: blockerTask.taskId,
      toTaskId: armedTask.taskId,
      kind: "blocks",
      actorType: "user",
      actorId: userId,
    });
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        launchSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "blocked" },
    });
    await db
      .delete(schema.taskRelations)
      .where(eq(schema.taskRelations.id, relationId));

    // Untrusted package refuses
    await db
      .update(schema.packageInstalls)
      .set({ trustStatus: "untrusted" })
      .where(eq(schema.packageInstalls.id, allowed.packageInstallId));
    await expect(
      armedAutomaticTaskLaunchBasis(
        db as unknown as Db,
        armedTaskRow,
        launchSettings,
        allowed.baseSha,
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "target_ineligible" },
    });
    await db
      .update(schema.packageInstalls)
      .set({ trustStatus: "trusted" })
      .where(eq(schema.packageInstalls.id, allowed.packageInstallId));

    // 4. Downgrading link participation disarms waiting armed tasks (no delayed dispatch on re-enable)
    const downgradeReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
      })
    ).guard;
    await updateAgentLink(
      {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
        review: downgradeReview,
        patch: { taskParticipation: "manual" },
      },
      db as unknown as Db,
    );
    expect(await readTaskArmState(armedTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    // Re-enabling automatic does NOT restore the old arm!
    const reEnableReview = (
      await readBindingImpact(db as unknown as Db, {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
      })
    ).guard;
    await updateAgentLink(
      {
        projectId: allowed.projectId,
        agentId: allowed.agentId,
        review: reEnableReview,
        patch: { taskParticipation: "automatic" },
      },
      db as unknown as Db,
    );
    expect(await readTaskArmState(armedTask.taskId)).toMatchObject({
      launchMode: null,
      launchArmedAt: null,
    });

    // 5. ADR-200 manual qualification exception preserved: a human can still manually launch
    //    an assigned task with NO qualification when allowAgentAutoLaunch=false.
    const manualOnlyProj = await seedAutomaticAgentFixture({
      edgeDrain: true,
      allowAgentAutoLaunch: false,
    });
    const unqualifiedTask = await createTask(
      {
        title: "Unqualified manual launch",
        prompt: "Human invokes Launch directly",
        executionTarget: { kind: "agent", attachmentId: manualOnlyProj.linkId },
      },
      { projectId: manualOnlyProj.projectId },
      db as unknown as Db,
    );
    const [unqRow] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, unqualifiedTask.taskId));
    const token = await taskLaunchSettingsToken(
      db as unknown as Db,
      unqualifiedTask.taskId,
    );
    const principal = await interactiveTaskLaunchPrincipal();
    const receipt = await acceptInteractiveTaskLaunch(
      db as unknown as Db,
      principal,
      {
        taskId: unqualifiedTask.taskId,
        expectedTaskRevision: unqRow.revision,
        expectedSettingsToken: token,
        expectedTargetRevision: unqRow.targetRevision,
      },
      `manual-dar06-${randomUUID()}`,
    );
    expect(receipt.intentId).toBeTruthy();
  }, 120_000);

  function readLaunchOptions(taskId: string, parameters: Record<string, string> = {}) {
    const query = new URLSearchParams({ taskId, ...parameters });

    return launchOptions(new NextRequest(`http://localhost/api/runs/launch-options?${query}`));
  }

  it("previews automatic and pinned direct hosts for a local assigned task in a read-only snapshot", async () => {
    const fixture = await seedAutomaticAgentFixture({ edgeDrain: true });
    const { projectId, linkId, runnerId } = fixture;
    const { taskId } = await createTask({
      title: "Choose supervisor", prompt: "Choose supervisor",
      executionTarget: { kind: "agent", attachmentId: linkId },
    }, { projectId }, testDatabase.db);
    await using cleanup = new AsyncDisposableStack();
    await setUpV2(fixture, cleanup);
    const executionHostId = supervisor.host.id;
    const cases: Record<string, string>[] = [
      {}, { placement: "anyEligible" }, { runnerId }, { executionHostId },
    ];

    for (const parameters of cases) {
      const response = await readLaunchOptions(taskId, parameters);

      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        assignedAgent: { linkId, eligible: true },
        ...(parameters.executionHostId
          ? { executionHostSelection: { effectiveExecutionHostId: executionHostId } }
          : { placementV2: { kind: "anyEligible" } }),
        settingsToken: expect.any(String),
      });
    }
  }, 60_000);

  async function prepareSkillDrift(fixture: Awaited<ReturnType<typeof seedAutomaticAgentFixture>>) {
    const client = testDatabase.db;
    const { projectId, agentId, linkId, packageInstallId } = fixture;
    const [install] = await client.select().from(fullSchema.packageInstalls)
      .where(eq(fullSchema.packageInstalls.id, packageInstallId));
    const skillDir = path.join(install.installedPath, "skills", "alpha");
    const skillPath = path.join(skillDir, "SKILL.md");

    await mkdir(skillDir, { recursive: true });
    await writeFile(skillPath, "# Alpha\n");
    await client.insert(fullSchema.capabilityImports).values({
      id: randomUUID(), projectId, packageInstallId, capabilityRefId: "core-skills",
      source: "flow-package", versionTag: install.versionLabel, resolvedRevision: install.resolvedRevision,
      manifestDigest: install.manifestDigest, manifest: {}, installedPath: install.installedPath,
      setupStatus: "not_required", packageStatus: "Installed", trustStatus: "trusted",
    });
    const pins = canonicalSelectedSkillPins(await listAvailableProjectPackageSkills(client, projectId));

    expect(pins).toHaveLength(1);
    const review = (await readBindingImpact(client, { projectId, agentId })).guard;
    await updateAgentLink({
      projectId, agentId, review,
      patch: {
        selectedSkillPins: pins, expectedInstallId: packageInstallId,
        expectedLinkRevision: await readLinkRevision(linkId),
      },
    }, client);

    return () => writeFile(skillPath, "# Changed\n");
  }

  async function prepareMcpDisconnect(fixture: Awaited<ReturnType<typeof seedAutomaticAgentFixture>>) {
    const client = testDatabase.db;
    const { projectId, packageInstallId } = fixture;
    const [install] = await client.select().from(fullSchema.packageInstalls)
      .where(eq(fullSchema.packageInstalls.id, packageInstallId));
    const agentPath = path.join(install.installedPath, "maister-agents", "dev.md");
    const original = await readFile(agentPath, "utf8");
    await writeFile(agentPath, original.replace(/^---\n/, "---\ncapability_profile: {mcps: [design]}\n"));
    const id = randomUUID();
    await client.insert(fullSchema.capabilityRecords).values({
      id, projectId, capabilityRefId: "design", kind: "mcp", source: "project",
      label: "Design", agents: ["claude"], enforceability: "enforced",
      material: { transport: "http", url: "https://example.test/mcp" },
    });

    return () => client.update(fullSchema.capabilityRecords).set({ disabledAt: new Date() })
      .where(eq(fullSchema.capabilityRecords.id, id));
  }

  it.each([
    [1, "selected skill drift", prepareSkillDrift],
    [2, "selected skill drift", prepareSkillDrift],
    [1, "required MCP disconnect", prepareMcpDisconnect],
    [2, "required MCP disconnect", prepareMcpDisconnect],
  ] as const)("keeps V%i launch tracking and cancellation after %s", async (version, _scenario, prepareDrift) => {
    const client = testDatabase.db;
    const fixture = await seedAutomaticAgentFixture({ edgeDrain: true });
    const { projectId, linkId } = fixture;
    const changeDependency = await prepareDrift(fixture);
    const { taskId } = await createTask({
      title: "Assigned", prompt: "Assigned", executionTarget: { kind: "agent", attachmentId: linkId },
    }, { projectId }, client);
    const [task] = await client.select().from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));
    const principal = await interactiveTaskLaunchPrincipal();
    await using cleanup = new AsyncDisposableStack();
    if (version === 2) await setUpV2(fixture, cleanup);
    const placement = { kind: "pinned" as const, executionHostId: supervisor.host.id };
    const request = {
      taskId, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
      expectedSettingsToken: version === 1
        ? await taskLaunchSettingsToken(client, taskId)
        : (await taskLaunchV2Preview(client, taskId, { placement })).settingsToken,
    };
    const accepted = version === 1
      ? await acceptInteractiveTaskLaunch(client, principal, request, randomUUID())
      : await acceptVersionedInteractiveTaskLaunch(client, principal, { ...request, placement }, randomUUID());
    const tracking = "requestId" in accepted
      ? { activeVersionedLaunch: { receipt: accepted } }
      : { activeLaunch: accepted };
    const fetchOptions = () => readLaunchOptions(taskId,
      version === 2 ? { executionHostId: supervisor.host.id } : {});
    const before = await fetchOptions();

    expect(before.status).toBe(200);
    expect(await before.json()).toMatchObject({ ...tracking, settingsToken: expect.any(String) });
    await changeDependency();
    const after = await fetchOptions();

    expect(after.status).toBe(200);
    expect(await after.json()).toMatchObject({
      ...tracking, settingsToken: null, launchability: { launchable: false, reason: "target_ineligible" },
    });
    if ("requestId" in accepted) {
      const cancelled = await cancelVersionedInteractiveTaskLaunch(
        client, principal, accepted.requestId, accepted.stateVersion, randomUUID(),
      );
      expect(cancelled?.kind).toBe("cancelled");
    } else {
      const cancelled = await cancelInteractiveTaskLaunch(
        client, principal, accepted.intentId, { expectedStateVersion: accepted.stateVersion }, randomUUID(),
      );
      expect(cancelled.state).toBe("cancelled");
    }
  }, 60_000);

  async function seedArmedFlow() {
    const client = testDatabase.db;
    const fixture = await seedAutomaticAgentFixture({ edgeDrain: true, maxInFlightAuto: 1 });
    const { projectId, runnerId } = fixture;
    const flowId = await seedTaskLaunchFlow(testDatabase, path.join(tempRoot, projectId), projectId);
    const taskId = randomUUID();

    await client.insert(fullSchema.tasks).values({
      id: taskId, projectId, number: ++seq, title: "Flow", prompt: "Flow", flowId, runnerId,
      launchIntent: "triage_then_launch",
    });
    const qualification = await prepareTaskQualification(client, {
      projectId, taskId, author: { kind: "user", identity: userId, userId },
      request: {
        requestKey: randomUUID(), expectedInputRevision: 1, expectedQualificationRevision: null,
        qualification: qualificationFixture(), enqueue: true, flowId,
      },
    });
    await client.transaction(qualification.apply);

    return { ...fixture, taskId, flowId };
  }

  it("keeps helper tracking and cancellation after a required MCP disconnect", async () => {
    const client = testDatabase.db;
    const fixture = await seedAutomaticAgentFixture({ edgeDrain: true });
    const { agentId, projectId } = fixture;
    const { taskId } = await createTask({ title: "Helper", prompt: "Helper" }, { projectId }, client);
    const disconnect = await prepareMcpDisconnect(fixture);
    await using cleanup = new AsyncDisposableStack();
    await setUpV2(fixture, cleanup);
    const principal = await interactiveTaskLaunchPrincipal();
    const placement = { kind: "pinned" as const, executionHostId: supervisor.host.id };
    const selection = { taskId, agentId, workspace: "worktree" as const };
    const fetchOptions = (params: URLSearchParams) => helperOptions(new Request(
      `http://localhost/api/task-launch-intents/options?${params}`,
      { headers: { Accept: `${TASK_LAUNCH_LIFECYCLE_MEDIA_TYPE}, application/json` } },
    ));
    const params = new URLSearchParams({ ...selection, helper: "1", placement: "pinned", executionHostId: supervisor.host.id });
    const preview = await fetchOptions(params);
    expect(preview.status).toBe(200);
    const { settingsToken, taskRevision } = await preview.json();
    const accepted = await acceptVersionedInteractiveHelperTaskLaunch(client, principal, {
      ...selection, placement, expectedSettingsToken: settingsToken,
      expectedTaskRevision: taskRevision,
    }, randomUUID());

    await disconnect();
    for (const query of [params, new URLSearchParams({ taskId, helper: "1" })]) {
      const response = await fetchOptions(query);
      expect(response.status).toBe(200);
      const tracking = await response.json();
      expect(tracking).toMatchObject({
        trackingOnly: true, activeVersionedLaunch: { receipt: accepted }, activeLaunchPlacement: placement,
      });
      expect(tracking).not.toHaveProperty("settingsToken");
    }
    const cancelled = await cancelVersionedInteractiveTaskLaunch(
      client, principal, accepted.requestId, accepted.stateVersion, randomUUID(),
    );
    expect(cancelled?.kind).toBe("cancelled");
    expect((await fetchOptions(params)).status).toBe(409);
  }, 60_000);

  it.each([1, 2])("V%i replacement preserves the resolved role of a standalone helper on a Flow task", async (version) => {
    const client: Db = testDatabase.db;
    const fixture = await seedArmedFlow();
    const { projectId, agentId, taskId, flowId } = fixture;
    await using cleanup = new AsyncDisposableStack();
    if (version === 2) await setUpV2(fixture, cleanup);
    const human = await interactiveTaskLaunchPrincipal();
    const token = await issueToken({
      projectId, name: "Replace helper", tokenKind: "user", ownerUserId: userId, scopes: ["runs:launch"],
    }, client);
    const principal = await tokenTaskLaunchPrincipal(client, token.secret);
    const placement = { kind: "pinned" as const, executionHostId: supervisor.host.id };
    const selection = { agentId, workspace: "worktree" as const };
    const role = async (id: string) => {
      const [row] = await client.select().from(fullSchema.taskLaunchRequests)
        .where(eq(fullSchema.taskLaunchRequests.id, id));

      return row.executionWitness?.role;
    };

    for (const actor of ["token", "session"]) {
      if (actor === "session") await client.transaction((tx) => applyTriageVerdict(tx, {
        projectId, taskId, actor: ACTOR(userId), verdict: { flowId }, enqueue: true,
      }));
      const [task] = await client.select().from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));
      const request = async (target: Partial<typeof selection>) => ({
        ...target, taskId, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
        expectedSettingsToken: version === 1
          ? await taskLaunchSettingsToken(client, taskId, target)
          : (await taskLaunchV2Preview(client, taskId, { ...target, placement })).settingsToken,
      });
      const helper = await request(selection);
      const replace = (requestId: string, expectedStateVersion: number) => {
        if (actor === "session")
          return version === 1
            ? replaceInteractiveTaskLaunch(client, human, requestId, { ...helper, expectedStateVersion }, randomUUID())
            : acceptVersionedInteractiveTaskLaunch(client, human, { ...helper, placement }, randomUUID(),
              { requestId, expectedStateVersion });
        return version === 1
          ? replaceTokenTaskLaunch(client, principal, requestId, { ...helper, expectedStateVersion }, randomUUID())
          : acceptVersionedTokenTaskLaunch(client, principal, { ...helper, placement }, randomUUID(), async () => {},
            { requestId, expectedStateVersion });
      };
      type Receipt = Awaited<ReturnType<typeof replace>>;
      const id = (receipt: Receipt) => "requestId" in receipt ? receipt.requestId : receipt.intentId;
      const cancel = async (receipt: Receipt) => {
        if ("requestId" in receipt)
          await cancelVersionedInteractiveTaskLaunch(client, human, receipt.requestId, receipt.stateVersion, randomUUID());
        else await cancelInteractiveTaskLaunch(client, human, receipt.intentId,
          { expectedStateVersion: receipt.stateVersion }, randomUUID());
      };
      const initial = version === 1
        ? await acceptTokenTaskLaunch(client, principal, helper, randomUUID())
        : await acceptVersionedTokenTaskLaunch(client, principal, { ...helper, placement }, randomUUID(), async () => {});

      expect(await role(id(initial))).toBe("auxiliary");
      const successor = await replace(id(initial), initial.stateVersion);
      expect(id(successor)).not.toBe(id(initial));
      expect(await role(id(successor))).toBe("auxiliary");
      await cancel(successor);

      const flow = await request({});
      const primary = version === 1
        ? await acceptTokenTaskLaunch(client, principal, flow, randomUUID())
        : await acceptVersionedTokenTaskLaunch(client, principal, { ...flow, placement }, randomUUID(), async () => {});

      expect(await role(id(primary))).toBe("primary");
      await expect(replace(id(primary), primary.stateVersion))
        .rejects.toMatchObject({ details: { reason: "launch_state_changed" } });
      await cancel(primary);
    }
  }, 60_000);

  it("retires a superseded C2 claim and fences its acceptance before the next Flow arm", async () => {
    const client: Db = testDatabase.db;
    const { projectId, taskId, flowId } = await seedArmedFlow();
    const { decision } = await claimNextPromotionInTx(client, "flow");

    expect(decision).toMatchObject({ kind: "c2", candidate: { taskId } });
    if (decision?.kind !== "c2") throw new Error("Expected a C2 claim");
    await client.transaction((tx) => applyTriageVerdict(tx, {
      projectId, taskId, actor: ACTOR(userId), verdict: { flowId }, enqueue: true,
    }));

    expect(await countLiveAutoFlowRuns(client, projectId)).toBe(0);
    expect(await enqueueQualifiedAutomaticTaskLaunch(client, taskId, decision.claimGuard)).toBeNull();
    expect(await clearC2Claim(client, taskId, decision.claimGuard)).toBe(false);
    const fresh = await claimNextPromotionInTx(client, "flow");

    expect(fresh.decision).toMatchObject({ kind: "c2", candidate: { taskId } });
    if (fresh.decision?.kind !== "c2") throw new Error("Expected a new claim");
    expect(await clearC2Claim(client, taskId, decision.claimGuard)).toBe(false);
    const next = await enqueueQualifiedAutomaticTaskLaunch(client, taskId, fresh.decision.claimGuard);

    expect(next?.state).toBe("queued");
    expect(await clearC2Claim(client, taskId, fresh.decision.claimGuard)).toBe(true);
    const promoted = await claimNextPromotionInTx(client, "flow");

    expect(promoted.decision).toMatchObject({ kind: "task_intent", claim: { intentId: next?.intentId } });
    if (!next) throw new Error("Expected a queued intent");
    const [intent] = await client.select().from(fullSchema.taskLaunchIntents)
      .where(eq(fullSchema.taskLaunchIntents.id, next.intentId));
    await cancelInteractiveTaskLaunch(client, await interactiveTaskLaunchPrincipal(), next.intentId,
      { expectedStateVersion: intent.stateVersion }, randomUUID());
  }, 60_000);

  it("rearms a cancelled Flow before first claim without changing qualification, target or attempt", async () => {
    const client: Db = testDatabase.db;
    const fixture = await seedTaskLaunchFixture(testDatabase, tempRoot);
    const { projectId, flowId, runnerId } = fixture;
    const taskId = randomUUID();
    await client.insert(fullSchema.tasks).values({
      id: taskId, projectId, number: ++seq, title: "Rearm", prompt: "Rearm", flowId, runnerId,
      launchIntent: "triage_then_launch",
    });
    const qualification = await prepareTaskQualification(client, {
      projectId, taskId, author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
      request: {
        requestKey: randomUUID(), expectedInputRevision: 1, expectedQualificationRevision: null,
        qualification: qualificationFixture(), enqueue: true, flowId,
      },
    });
    await client.transaction(qualification.apply);
    const projected = async () => (await client.select({
      state: automaticArmStateSql(), arm: fullSchema.tasks.launchArmedAt,
      qualification: fullSchema.tasks.currentQualificationId, revision: fullSchema.tasks.targetRevision,
      attempt: fullSchema.tasks.attemptNumber,
    }).from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId)))[0];
    const enqueue = () => enqueueQualifiedAutomaticTaskLaunch(client, taskId);
    const candidate = async () => (await loadC2CandidateRows(client, "flow")).some((row) => row.taskId === taskId);
    const before = await projected();
    const queued = await enqueue();
    if (!queued || !("stateVersion" in queued)) throw new Error("Expected immediate intent");
    const principal = await interactiveTaskLaunchPrincipal();
    await cancelInteractiveTaskLaunch(client, principal, queued.intentId,
      { expectedStateVersion: queued.stateVersion }, randomUUID());
    expect(await projected()).toEqual({ ...before, state: "consumed" });
    expect(await candidate()).toBe(false);
    await client.transaction((tx) => applyTriageVerdict(tx, {
      projectId, taskId, actor: ACTOR(userId), verdict: { flowId }, enqueue: true,
    }));
    const after = await projected();
    expect(after.arm?.getTime()).toBeGreaterThan(before.arm!.getTime());
    expect(after).toEqual({ ...before, arm: after.arm, state: "ready" });
    expect(await candidate()).toBe(true);
    const next = await enqueue();
    if (!next || !("stateVersion" in next)) throw new Error("Expected rearmed intent");
    expect(next).toMatchObject({ state: "queued", basis: "automatic" });
    expect(next.intentId).not.toBe(queued.intentId);
    expect((await enqueue())?.intentId).toBe(next.intentId);
    await cancelInteractiveTaskLaunch(client, principal, next.intentId,
      { expectedStateVersion: next.stateVersion }, randomUUID());
    expect(await projected()).toEqual({ ...after, state: "consumed" });
  }, 60_000);

  it.each([1, 2])("V%i token replacement transfers a live automatic arm but cannot revive it through manual work", async (version) => {
    const client = testDatabase.db;
    const fixture = await seedAutomaticAgentFixture({ edgeDrain: true, allowAgentAutoLaunch: true });
    const { projectId, agentId, linkId } = fixture;
    const review = (await readBindingImpact(client, { projectId, agentId })).guard;
    await updateAgentLink({ projectId, agentId, review, patch: { taskParticipation: "automatic" } }, client);
    const { taskId } = await createTask({ title: "Replace", prompt: "Replace" }, { projectId }, client);
    await submitAgentQualification({
      projectId, linkId, taskId, expectedLinkRevision: await readLinkRevision(linkId), enqueue: true,
    });
    await using cleanup = new AsyncDisposableStack();
    if (version === 2) await setUpV2(fixture, cleanup);
    const [task] = await client.select().from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));
    const human = await interactiveTaskLaunchPrincipal();
    const token = await issueToken({
      projectId, name: "Automatic replacement", tokenKind: "user", ownerUserId: userId, scopes: ["runs:launch"],
    }, client);
    const principal = await tokenTaskLaunchPrincipal(client, token.secret);
    const placement = { kind: "pinned" as const, executionHostId: supervisor.host.id };
    const request = {
      taskId, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
      expectedSettingsToken: version === 1 ? await taskLaunchSettingsToken(client, taskId)
        : (await taskLaunchV2Preview(client, taskId, { placement })).settingsToken,
    };
    const replace = (requestId: string, expectedStateVersion: number) => version === 1
      ? replaceTokenTaskLaunch(client, principal, requestId, { ...request, expectedStateVersion }, randomUUID())
      : acceptVersionedTokenTaskLaunch(client, principal, { ...request, placement }, randomUUID(), async () => {},
        { requestId, expectedStateVersion });
    const cancel = async (receipt: Awaited<ReturnType<typeof replace>>) => {
      if ("requestId" in receipt)
        await cancelVersionedInteractiveTaskLaunch(client, human, receipt.requestId, receipt.stateVersion, randomUUID());
      else await cancelInteractiveTaskLaunch(client, human, receipt.intentId,
        { expectedStateVersion: receipt.stateVersion }, randomUUID());
    };
    const queued = await enqueueQualifiedAutomaticTaskLaunch(client, taskId);
    if (!queued) throw new Error("Expected automatic admission");
    const successor = await replace(queued.intentId, "receipt" in queued ? queued.receipt.stateVersion : queued.stateVersion);
    expect(successor).toMatchObject(version === 1 ? { state: "queued", basis: "automatic" } : { kind: "pendingSource" });
    if ("requestId" in successor) await reconcilePendingTaskLaunchSources(client);
    const owner = "requestId" in successor ? successor.requestId : successor.intentId;
    const claim = await claimTaskLaunchIntent(client, owner);
    if (!claim) throw new Error("Expected a live successor preparation");
    const current = version === 1
      ? (await client.select().from(fullSchema.taskLaunchIntents).where(eq(fullSchema.taskLaunchIntents.id, owner)))[0]
      : await versionedTaskLaunchForTokenWrite(client, owner, principal);
    if (!current) throw new Error("Expected the preparation receipt to remain visible");
    const transfer = await replace(owner, current.stateVersion);
    await expect(lockedTaskLaunchClaim(client, claim))
      .rejects.toMatchObject({ details: { reason: "launch_worker_fenced" } });
    await cancel(transfer);
    const spent = { details: { reason: "launch_automation_not_armed" } };
    await expect(version === 1
      ? acceptTokenTaskLaunch(client, principal, request, randomUUID())
      : acceptVersionedTokenTaskLaunch(client, principal, { ...request, placement }, randomUUID(), async () => {}),
    ).rejects.toMatchObject(spent);

    const selection = { agentId, workspace: "worktree" as const };
    const helper = version === 1
      ? await acceptInteractiveHelperAgentTaskLaunch(client, human, {
          ...request, ...selection, expectedSettingsToken: await taskLaunchSettingsToken(client, taskId, selection),
        }, randomUUID())
      : await acceptVersionedInteractiveHelperTaskLaunch(client, human, {
          ...request, ...selection, placement,
          expectedSettingsToken: (await taskLaunchV2Preview(client, taskId,
            { ...selection, placement }, { helperAuxiliary: true })).settingsToken,
        }, randomUUID());
    const primaryPreview = await readLaunchOptions(taskId);

    expect(primaryPreview.status).toBe(200);
    const primaryBody = await primaryPreview.json();

    expect(primaryBody).toMatchObject({ competingLaunch: true, activeLaunch: null });
    expect(primaryBody).not.toHaveProperty("activeVersionedLaunch");
    if (version === 1) {
      const options = await taskLaunchOptionsSnapshot(
        client, projectId, { ...selection, taskId }, undefined, { helperAuxiliary: true },
      );

      expect(options.activeLaunch).toMatchObject({ intentId: "intentId" in helper ? helper.intentId : null });
    }
    await expect(replace("requestId" in helper ? helper.requestId : helper.intentId, helper.stateVersion))
      .rejects.toMatchObject({ details: { reason: "launch_state_changed" } });
    await cancel(helper);
    const manual = version === 1
      ? await acceptInteractiveTaskLaunch(client, human, request, randomUUID())
      : await acceptVersionedInteractiveTaskLaunch(client, human, { ...request, placement }, randomUUID());
    await expect(replace("requestId" in manual ? manual.requestId : manual.intentId, manual.stateVersion))
      .rejects.toMatchObject(spent);
    await cancel(manual);
  }, 60_000);

  it.each([
    ["settings", "clarify"], ["clarify", "settings"],
    ["settings", "launch"], ["launch", "settings"],
    ["settings", "defer"], ["defer", "settings"],
  ] as const)("serializes %s before %s on the project when disarming tasks", async (first, second) => {
    const client = testDatabase.db;
    const { projectId, agentId, slug, linkId } = await seedAutomaticAgentFixture({
      edgeDrain: true, allowAgentAutoLaunch: true,
    });
    const review = (await readBindingImpact(client, { projectId, agentId })).guard;

    await updateAgentLink({ projectId, agentId, review, patch: { taskParticipation: "automatic" } }, client);
    const { taskId } = await createTask({ title: "Lock order", prompt: "Do the work" }, { projectId }, client);

    await submitAgentQualification({
      projectId, linkId, taskId,
      expectedLinkRevision: await readLinkRevision(linkId), enqueue: true,
    });
    const [task] = await client.select().from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));
    const recipientUserId = await seedActiveUser(db);

    await addProjectMember(db, { projectId, userId: recipientUserId, role: "member" });
    expect(task.launchMode).toBe("auto");
    const principal = await interactiveTaskLaunchPrincipal();
    const expectedSettingsToken = await taskLaunchSettingsToken(client, taskId);
    await using cleanup = new AsyncDisposableStack();
    const launch = async () => {
      const receipt = await acceptInteractiveTaskLaunch(client, principal, {
        taskId, expectedSettingsToken,
        expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision,
      }, randomUUID());

      // Project opt-out leaves manual work queued. Deferral can advance its version.
      cleanup.defer(async () => {
        const { stateVersion } = await readIntent(receipt.intentId);
        await cancelInteractiveTaskLaunch(client, principal, receipt.intentId,
          { expectedStateVersion: stateVersion }, randomUUID());
      });
      return receipt;
    };
    const queued = first === "defer" || second === "defer" ? await launch() : null;
    const writers = {
      async settings() {
        const result = await patchSettings(new NextRequest("http://localhost/api/projects/" + slug + "/settings", {
          method: "PATCH",
          headers: { "Content-Type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
          body: JSON.stringify({ taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: false } }),
        }), { params: Promise.resolve({ slug }) });

        expect(result.status).toBe(200);
      },
      clarify: () => requestClarification({
        taskId, requesterUserId: userId, request: {
          recipientUserId, question: "Which region?", reason: "Ambiguous region",
          answerFormat: "text", blocking: true,
        },
      }, client),
      launch,
      async defer() {
        if (!queued) throw new Error("Missing queued intent");
        await deferQueuedTaskLaunchIntent(client, queued.intentId, new Error("Admission busy"));
      },
    };
    const results = await raceInLockOrder<unknown>(
      testDatabase.pool, "SELECT 1 FROM tasks WHERE id=$1 FOR UPDATE", [taskId],
      [writers[first], writers[second]],
    );

    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
    expect(await readTaskArmState(taskId)).toMatchObject({ launchMode: null, launchArmedAt: null });
    if (queued) {
      const [intent] = await client.select().from(fullSchema.taskLaunchIntents)
        .where(eq(fullSchema.taskLaunchIntents.id, queued.intentId));

      expect(intent).toMatchObject({ state: "queued", reason: "launch_dispatch_unavailable" });
    }
  }, 30_000);

  async function seedAutomaticQueue() {
    const client = testDatabase.db;
    const fixture = await seedAutomaticAgentFixture({ edgeDrain: true, allowAgentAutoLaunch: true });
    const { projectId, agentId, linkId } = fixture;
    const review = (await readBindingImpact(client, { projectId, agentId })).guard;
    await updateAgentLink({
      projectId, agentId, review, patch: { taskParticipation: "automatic" },
    }, client);
    const arm = async (title: string) => {
      const task = await createTask({ title, prompt: title }, { projectId }, client);
      await submitAgentQualification({
        projectId, linkId, taskId: task.taskId,
        expectedLinkRevision: await readLinkRevision(linkId), enqueue: true,
      });
      const [armed] = await client.select().from(fullSchema.tasks)
        .where(eq(fullSchema.tasks.id, task.taskId));

      if (!armed?.currentQualificationId) throw new Error("Missing automatic qualification");

      return {
        taskId: task.taskId,
        armed,
        key: automaticQualificationRequestKey({
          qualificationId: armed.currentQualificationId,
          attemptNumber: armed.attemptNumber, targetRevision: armed.targetRevision,
          launchArmedAt: armed.launchArmedAt,
        }),
      };
    };
    return { ...fixture, arm };
  }

  function sessionPatch(path: string, body: object): NextRequest {
    return new NextRequest(`http://localhost/api/projects/${path}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", origin: "http://localhost" },
      body: JSON.stringify(body),
    });
  }

  async function acceptAutomatic(taskId: string) {
    const client = testDatabase.db;
    const accepted = await enqueueQualifiedAutomaticTaskLaunch(client, taskId);
    if (!accepted) throw new Error("Missing automatic acceptance");
    await reconcilePendingTaskLaunchSources(client);
    return accepted.intentId;
  }

  async function cancelV2(id: string): Promise<void> {
    const client = testDatabase.db;
    const receipt = await versionedTaskLaunchForUser(client, id, userId);
    if (!receipt) throw new Error("Missing launch receipt");
    await cancelVersionedInteractiveTaskLaunch(
      client, await interactiveTaskLaunchPrincipal(), id, receipt.stateVersion, randomUUID(),
    );
  }

  async function readIntent(id: string) {
    const [row] = await testDatabase.db.select().from(fullSchema.taskLaunchIntents)
      .where(eq(fullSchema.taskLaunchIntents.id, id));
    if (!row) throw new Error("Missing intent");
    return row;
  }

  async function acceptManualPeer(
    projectId: string, linkId: string,
    placement: TaskLaunchPlacementPolicy = { kind: "pinned", executionHostId: supervisor.host.id },
  ): Promise<string> {
    const client = testDatabase.db;
    const { taskId } = await createTask({
      title: "Manual peer", prompt: "Independent", executionTarget: { kind: "agent", attachmentId: linkId },
    }, { projectId }, client);
    const [task] = await client.select().from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));
    const receipt = await acceptVersionedInteractiveTaskLaunch(client, await interactiveTaskLaunchPrincipal(), {
      taskId, expectedTaskRevision: task.revision, expectedTargetRevision: task.targetRevision, placement,
      expectedSettingsToken: (await taskLaunchV2Preview(client, taskId, { placement })).settingsToken,
    }, randomUUID());
    await reconcilePendingTaskLaunchSources(client);
    return receipt.requestId;
  }

  it("counts urgent automatic work before and after acceptance, leaving an unrelated free attachment usable (DTA-12)", async () => {
    const client: Db = testDatabase.db;
    const peer = await seedAutomaticAgentFixture({ edgeDrain: true });
    const fixture = await seedAutomaticQueue();
    const { taskId } = await fixture.arm("Urgent automatic contender");
    await updateTask(taskId, fixture.projectId, { priority: "urgent" }, client);
    await using cleanup = new AsyncDisposableStack();
    await setUpV2(fixture, cleanup);
    const [idle] = await client.insert(fullSchema.runs).values({
      id: randomUUID(), projectId: peer.projectId, runKind: "agent", agentId: peer.agentId,
      sourceAgentId: peer.agentId, agentLinkId: peer.linkId, agentKind: "code_delivery", agentWorkspace: "none",
      status: "NeedsInputIdle", flowVersion: "agent", flowRevision: "manual",
      launchedAt: new Date(), activitySortAt: new Date(), activityTimestampProvenance: "launch",
    }).returning();
    const gate = (slots: number) => client.transaction(async (tx) => {
      vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", String(slots));
      await takeSchedulerLock(tx);
      const [locked] = await tx.select().from(fullSchema.runs).where(eq(fullSchema.runs.id, idle.id)).for("update");
      return checkReleasedAgentResumeGate(tx, locked, supervisor.host.id);
    });
    const deferred = { allowed: false, reason: "higher_priority_waiting" };
    await expect(gate(1)).resolves.toEqual(deferred);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    await expect(gate(2)).resolves.toEqual(deferred);
    const [host] = await client.select().from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, supervisor.host.id));
    // The retained resume still fits, but this supervisor cannot launch the fresh task's runner.
    await client.update(fullSchema.executionHosts).set({
      capabilities: { ...host.capabilities, directProjectRunners: { checkedAt: new Date().toISOString(), revisions: {} } },
    }).where(eq(fullSchema.executionHosts.id, host.id));
    await expect(gate(2)).resolves.toEqual({ allowed: true });
    await client.update(fullSchema.executionHosts).set({ capabilities: host.capabilities })
      .where(eq(fullSchema.executionHosts.id, host.id));
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
    await expect(gate(2)).resolves.toEqual({ allowed: true });
    const accepted = await acceptAutomatic(taskId);
    cleanup.defer(() => cancelV2(accepted));
    await expect(gate(1)).resolves.toEqual(deferred);
    await expect(gate(2)).resolves.toEqual({ allowed: true });
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    await expect(gate(2)).resolves.toEqual(deferred);
  }, 60_000);

  // The supervisor fixture supplies its terminal workspace receipts. Keep the
  // scheduler, assignment transfer, slot table and first dispatch transactional.
  async function settleFixtureCheckout(runId: string): Promise<void> {
    const { workspaces, executionAssignments, executionCommands } = fullSchema;
    await testDatabase.db.transaction(async (tx) => {
      const handle = asExecutionWorkspaceId(`ws_${randomUUID().replaceAll("-", "")}`);
      const [assignment] = await tx.update(executionAssignments).set({ executionWorkspaceId: handle })
        .where(eq(executionAssignments.runId, runId)).returning();
      const [workspace] = await tx.update(workspaces).set({ executionWorkspaceId: handle })
        .where(eq(workspaces.runId, runId)).returning();
      await tx.update(executionCommands).set({
        state: "succeeded", attempts: 1, completedAt: new Date(), transportState: "acknowledged",
        result: { handle, generation: 1 },
      }).where(and(eq(executionCommands.runId, runId), eq(executionCommands.kind, "workspace.prepare")));
      const manifestDigest = workspace.workspaceInputDigest;
      await tx.insert(executionCommands).values({
        id: randomUUID(), runId, executionAssignmentId: assignment.id, executionHostId: assignment.executionHostId,
        assignmentEpoch: assignment.epoch, kind: "workspace.materialize", targetSessionId: handle,
        state: "succeeded", attempts: 1, maxAttempts: 3, completedAt: new Date(), transportState: "acknowledged",
        payload: { generation: 1, manifestDigest, objects: [] },
        result: { generation: 1, inputGeneration: 1, manifestDigest },
      });
      await tx.update(workspaces).set({ workspaceMaterializationGeneration: 1 }).where(eq(workspaces.id, workspace.id));
    });
  }

  async function setDrain(slug: string, edgeDrain: boolean): Promise<void> {
    const response = await patchSettings(sessionPatch(`${slug}/settings`, {
      taskQueueSettings: { edgeDrain, allowAgentAutoLaunch: true },
    }), { params: Promise.resolve({ slug }) });
    expect(response.status, await response.text()).toBe(200);
  }

  it.each(["provisional", "transferred"] as const)(
    "yields a paused %s debit to a manual peer and resumes the same V2 owner once", async (phase) => {
      const client = testDatabase.db;
      const fixture = await seedAutomaticQueue();
      const { projectId, linkId, slug } = fixture;
      const first = await fixture.arm("Automatic retry");
      await using cleanup = new AsyncDisposableStack();
      await setUpV2(fixture, cleanup);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
      const id = await acceptAutomatic(first.taskId);
      cleanup.defer(async () => {
        const intent = await readIntent(id);
        if (intent.runId) {
          const runId = intent.runId;
          await client.transaction((tx) => abandonRunInTransaction(tx, runId));
        } else await cancelV2(id);
      });
      const hostId = supervisor.host.id;
      const claim = await claimTaskLaunchIntent(client, id);
      if (!claim) throw new Error("Missing claim");
      expect(await readFullyReservedHosts(client)).toContain(hostId);
      const runId = claim.identity.runId;

      if (phase === "provisional") {
        const transport = defaultTransport();
        setDefaultTransportForTests({ ...transport, observeWorkspaceRevision: undefined });
        try {
          await driveClaimedTaskLaunchIntent(client, claim);
          expect(await readIntent(id)).toMatchObject({ state: "queued", reason: "workspace_protocol_unsupported" });
        } finally {
          setDefaultTransportForTests(transport);
        }
        await setDrain(slug, false);
      } else {
        await launchAcceptedTaskAgentRun(await acceptedTaskAgentLaunchExecution(client, claim), client);
        expect(await readIntent(id)).toMatchObject({ state: "run_bound", runId });
        await settleFixtureCheckout(runId);
        await setDrain(slug, false);
        expect(await tryStartRun(runId, { db: client })).toMatchObject({ started: false });
      }
      expect(await readIntent(id)).toMatchObject({ state: "queued", dispatchCommittedAt: null });
      await expect.poll(async () => Number((await readIntent(id)).dueAt) <= Date.now(), { timeout: 10_000 }).toBe(true);
      await promoteNextPending({ db: client, pool: "agent" });
      expect(await readFullyReservedHosts(client)).not.toContain(hostId);
      expect(await claimTaskLaunchIntent(client, id)).toBeNull();

      const peer = await acceptManualPeer(projectId, linkId);
      expect(await claimTaskLaunchIntent(client, peer)).toBeTruthy();
      expect(await readFullyReservedHosts(client)).toContain(hostId);
      await setDrain(slug, true);
      expect(await claimTaskLaunchIntent(client, id)).toBeNull();
      await cancelV2(peer);
      await expect.poll(async () => Number((await readIntent(id)).dueAt) <= Date.now(), { timeout: 10_000 }).toBe(true);
      await prepareTaskLaunchIntent(client, id);
      expect(await readIntent(id)).toMatchObject({ state: "run_bound", runId, preparationIdentity: claim.identity });
      expect(await claimTaskLaunchIntent(client, id)).toBeNull();
      const debits = await client.execute(sql`SELECT r.id FROM runs r
        JOIN execution_host_slot_reservations slot ON slot.assignment_id = r.execution_assignment_id
        WHERE r.task_id = ${first.taskId}`);
      expect(debits.rows).toEqual([{ id: runId }]);
    }, 60_000,
  );

  it("yields an offline automatic Pending Run only after checkout settles, then restores its exact placement", async () => {
    const client: Db = testDatabase.db;
    const fixture = await seedAutomaticQueue();
    const { projectId, linkId, agentId, slug } = fixture;
    const review = (await readBindingImpact(client, { projectId, agentId })).guard;
    await updateAgentLink({ projectId, agentId, review, patch: { maxConcurrentRuns: 1 } }, client);
    const { taskId } = await fixture.arm("Offline before dispatch");
    await using cleanup = new AsyncDisposableStack();
    await setUpV2(fixture, cleanup);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "1");
    const id = await acceptAutomatic(taskId);
    const claim = await claimTaskLaunchIntent(client, id);
    if (!claim) throw new Error("Missing automatic claim");
    const runId = claim.identity.runId;
    await launchAcceptedTaskAgentRun(await acceptedTaskAgentLaunchExecution(client, claim), client);
    cleanup.defer(async () => {
      await client.transaction((tx) => abandonRunInTransaction(tx, runId));
    });
    const [original] = await client.select().from(fullSchema.executionAssignments)
      .where(eq(fullSchema.executionAssignments.runId, runId));
    const hostId = original.executionHostId;
    const peer = await acceptManualPeer(projectId, linkId, { kind: "anyEligible" });
    const peerCleanup = cleanup.use(new AsyncDisposableStack());
    peerCleanup.defer(() => cancelV2(peer));
    const [primary] = await client.select().from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));
    const peerHost = await client.transaction((tx) => insertLocalHost(tx, {
      hostKey: `eh_${randomUUID().replaceAll("-", "")}`, displayName: "Ready peer",
      role: "secondary", bootId: randomUUID(), capabilities: {
        ...primary.capabilities, protocolVersion: 1, supervisorVersion: "fake", adapters: [], capabilityEvidence: undefined,
      },
    }));
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([{
      hostKey: peerHost.hostKey, displayName: peerHost.displayName, url: "http://127.0.0.1:2",
      projectIds: [projectId], maxConcurrentRuns: 1,
    }]));
    const readiness = (state: "unknown" | "ready") => markHostReadiness(client, hostId, state, null);
    cleanup.defer(async () => {
      await readiness("ready");
      await client.transaction((tx) => retireHost(tx, peerHost.id));
    });
    await setDrain(slug, false);
    await readiness("unknown");
    const attachment = () => checkAttachmentCapacityForLinkId(client, { projectId, linkId });
    expect((await claimNextPromotionInTx(client, "agent")).decision).toBeNull();
    expect(await readIntent(id)).toMatchObject({ state: "run_bound", runId });
    expect(await attachment()).toMatchObject({ available: false, used: 1 });
    expect(await readFullyReservedHosts(client)).toContain(hostId);

    await settleFixtureCheckout(runId);
    await expect.poll(async () => Number((await readIntent(id)).dueAt) <= Date.now(), { timeout: 10_000 }).toBe(true);
    const { decision } = await claimNextPromotionInTx(client, "agent");
    expect(await readIntent(id)).toMatchObject({
      state: "queued", runId, preparationIdentity: claim.identity, dispatchCommittedAt: null,
    });
    expect(decision).toMatchObject({
      kind: "task_intent", claim: { intentId: peer, identity: { executionHostId: peerHost.id } },
    });
    expect(await readFullyReservedHosts(client)).toEqual([peerHost.id]);
    expect(await countLiveRuns(client, "agent")).toBe(1);
    expect(await attachment()).toMatchObject({ available: false, used: 1 });
    await readiness("ready");
    await setDrain(slug, true);
    await expect.poll(async () => Number((await readIntent(id)).dueAt) <= Date.now(), { timeout: 10_000 }).toBe(true);
    expect(await claimTaskLaunchIntent(client, id)).toBeNull();
    await peerCleanup.disposeAsync();
    await prepareTaskLaunchIntent(client, id);
    expect(await readIntent(id)).toMatchObject({ state: "run_bound", runId, preparationIdentity: claim.identity });
    expect(await claimTaskLaunchIntent(client, id)).toBeNull();
    const { executionAssignments, executionHostSlotReservations } = fullSchema;
    const debits = await client.select({ id: executionHostSlotReservations.assignmentId })
      .from(executionHostSlotReservations)
      .innerJoin(executionAssignments, eq(executionAssignments.id, executionHostSlotReservations.assignmentId))
      .where(eq(executionAssignments.runId, runId));
    expect(debits).toEqual([{ id: original.id }]);
    expect(await countLiveRuns(client, "agent")).toBe(1);
    expect(await attachment()).toMatchObject({ available: false, used: 1 });
  }, 60_000);

  async function waitForBlockedWriters(tx: Db, count: number): Promise<void> {
    await expect.poll(async () => {
      const waiters = await tx.execute<{ n: number }>(sql`
        WITH RECURSIVE blocked(pid) AS (
          SELECT pg_backend_pid()
          UNION
          SELECT l.pid FROM pg_locks l JOIN blocked b ON b.pid = ANY(pg_blocking_pids(l.pid))
          WHERE NOT l.granted
        )
        SELECT count(*)::int AS n FROM blocked WHERE pid <> pg_backend_pid()`);
      return waiters.rows[0].n;
    }, { timeout: 5_000 }).toBe(count);
  }

  async function raceProjectWriters(
    projectId: string, taskId: string, start: readonly (() => Promise<string>)[],
  ): Promise<string[]> {
    const client: Db = testDatabase.db;
    const pending: Promise<string>[] = [];
    try {
      await client.transaction(async (taskBarrier) => {
        await client.transaction(async (projectBarrier) => {
          await projectBarrier.execute(sql`SELECT id FROM projects WHERE id=${projectId} FOR UPDATE`);
          for (const writer of start) {
            pending.push(writer());
            await waitForBlockedWriters(projectBarrier, pending.length);
          }
          const task = await taskBarrier.execute(sql`SELECT id FROM tasks WHERE id=${taskId} AND launch_mode='auto'
            FOR UPDATE SKIP LOCKED`);
          expect(task.rows).toEqual([{ id: taskId }]);
        });
        // Release the project first. Both writers must now wait behind the task owner.
        await waitForBlockedWriters(taskBarrier, pending.length);
      });
    } finally {
      await Promise.allSettled(pending);
    }
    return Promise.all(pending);
  }

  async function disableAutomaticLaunch(slug: string): Promise<string> {
    const response = await patchSettings(sessionPatch(`${slug}/settings`, {
      taskQueueSettings: { edgeDrain: true, allowAgentAutoLaunch: false },
    }), { params: Promise.resolve({ slug }) });
    expect(response.status, await response.text()).toBe(200);
    return "disabled";
  }

  it.each([
    [1, "enqueue"], [1, "settings"], [2, "enqueue"], [2, "settings"],
  ] as const)("serializes V%i automatic enqueue with project opt-out, %s first", async (version, order) => {
    const fixture = await seedAutomaticQueue();
    const { projectId, slug } = fixture;
    const { taskId } = await fixture.arm("Enqueue during project opt-out");
    await using cleanup = new AsyncDisposableStack();
    if (version === 2) await setUpV2(fixture, cleanup);
    const enqueue = async (): Promise<string> => {
      try {
        const receipt = await enqueueQualifiedAutomaticTaskLaunch(testDatabase.db, taskId);
        if (!receipt) throw new Error("Enqueue did not reach acceptance");
        cleanup.defer(async () => {
          if ("receipt" in receipt) return cancelV2(receipt.requestId);
          await cancelInteractiveTaskLaunch(testDatabase.db, await interactiveTaskLaunchPrincipal(),
            receipt.intentId, { expectedStateVersion: receipt.stateVersion }, randomUUID());
        });
        return "accepted";
      } catch (error) {
        if (isMaisterError(error) && error.details?.reason === "qualification_stale") return "revoked";
        throw error;
      }
    };
    const optOut = () => disableAutomaticLaunch(slug);
    const result = await raceProjectWriters(projectId, taskId,
      order === "enqueue" ? [enqueue, optOut] : [optOut, enqueue]);
    expect(result).toEqual(order === "enqueue" ? ["accepted", "disabled"] : ["disabled", "revoked"]);
    expect(await readTaskArmState(taskId)).toMatchObject({ launchMode: null, launchArmedAt: null });
    const requests = await testDatabase.db.select({ version: fullSchema.taskLaunchRequests.policyVersion })
      .from(fullSchema.taskLaunchRequests).where(eq(fullSchema.taskLaunchRequests.taskId, taskId));
    expect(requests).toEqual(order === "enqueue" ? [{ version }] : []);
  }, 60_000);

  it.each(["claim", "settings"] as const)("serializes a V2 claim with project opt-out, %s first", async (order) => {
    const fixture = await seedAutomaticQueue();
    const { projectId, slug } = fixture;
    const { taskId } = await fixture.arm("Project opt-out");
    await using cleanup = new AsyncDisposableStack();
    await setUpV2(fixture, cleanup);
    const id = await acceptAutomatic(taskId);
    const claim = async () => {
      try {
        return await claimTaskLaunchIntent(testDatabase.db, id) ? "claimed" : "skipped";
      } catch (error) {
        if (isMaisterError(error) && error.details?.reason === "launch_automation_not_armed") return "revoked";
        throw error;
      }
    };
    const optOut = () => disableAutomaticLaunch(slug);
    const result = await raceProjectWriters(projectId, taskId, order === "claim" ? [claim, optOut] : [optOut, claim]);
    expect(result).toEqual(order === "claim" ? ["claimed", "disabled"] : ["disabled", "revoked"]);
    await cancelV2(id);
  }, 60_000);

  it.each(["task", "link"] as const)("serializes same-target PATCH with an attachment downgrade, %s first", async (order) => {
    const { projectId, slug, linkId, agentId, arm } = await seedAutomaticQueue();
    const { taskId, armed } = await arm("Assignment edit");
    const number = String(armed.number);
    const review = (await readBindingImpact(testDatabase.db, { projectId, agentId })).guard;
    const edit = async () => {
      const response = await patchTask(sessionPatch(`${slug}/tasks/${number}`, {
        executionTarget: { kind: "agent", attachmentId: linkId }, expectedTargetRevision: armed.targetRevision,
      }), { params: Promise.resolve({ slug, number }) });
      expect(response.status, await response.text()).toBe(200);
      return "edited";
    };
    const downgrade = async () => {
      const response = await patchAgent(sessionPatch(`${slug}/agents/${agentId}`, {
        taskParticipation: "manual", review,
      }), { params: Promise.resolve({ slug, agentId }) });
      expect(response.status, await response.text()).toBe(200);
      return "manual";
    };
    const result = await raceProjectWriters(projectId, taskId, order === "task" ? [edit, downgrade] : [downgrade, edit]);
    expect(result).toContain("manual");
    const [task] = await testDatabase.db.select().from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));
    expect(task).toMatchObject({ assignedAgentLinkId: linkId, launchMode: null, launchArmedAt: null });
  }, 60_000);

  it("projects the reserved automatic launch until cancellation and still selects the next armed agent", async () => {
    const client = testDatabase.db;
    const fixture = await seedAutomaticQueue();
    const { projectId, agentId, linkId, arm } = fixture;
    const first = await arm("Cancel before first claim");
    const next = await arm("Do not starve this agent");
    const candidates = async () => (await loadC2CandidateRows(client, "agent"))
      .filter((row) => row.projectId === projectId).map((row) => row.taskId);

    expect(await candidates()).toEqual([first.taskId, next.taskId]);
    const requestId = randomUUID();
    await client.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      const [link] = await tx.select().from(fullSchema.agentProjectLinks)
        .where(eq(fullSchema.agentProjectLinks.id, linkId));
      const requestWitness = { taskRevision: first.armed.revision, requestedRef: "main", sourceRevision: "1" };
      const envelope = await pendingLaunchEnvelope(tx, { kind: "anyEligible" }, {
        id: requestId, projectId, taskId: first.taskId, requestKey: first.key,
        principalKind: "system", principalId: "scheduler", operation: "launch",
        reservationLane: "ordinary", requestWitness,
        payloadDigest: versionedLaunchPayloadDigest(requestWitness, "ordinary"),
        executionWitness: buildTaskLaunchExecutionWitness({
          role: "primary", targetKind: "agent", task: first.armed,
          attachmentId: linkId, flowId: null, attachmentDigest: taskAgentAttachmentDigest(link),
          resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
        }),
      });
      await tx.insert(fullSchema.taskLaunchRequests).values(envelope);
    });
    expect(await candidates()).toEqual([next.taskId]);
    const expectLaunchStatus = async (expected: "automatic_queued" | "paused" | "assigned_manual_start") => {
      const board = await getBoardData(projectId, userId);
      const work = await getWorkTable({ id: userId, role: "admin" });

      expect(board.columns.Backlog.backlog.find((task) => task.taskId === first.taskId)?.launchStatus)
        .toBe(expected);
      expect(work.rows.find((task) => task.taskId === first.taskId)?.launchStatus).toBe(expected);
    };
    await expectLaunchStatus("automatic_queued");
    await client.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx.update(fullSchema.taskLaunchRequests).set({
        state: "held", stateVersion: 2n, terminalWitness: { reason: "launch_source_unavailable" },
      }).where(eq(fullSchema.taskLaunchRequests.id, requestId));
    });
    await expectLaunchStatus("paused");
    const cancelled = await cancelVersionedInteractiveTaskLaunch(
      client, await interactiveTaskLaunchPrincipal(), requestId, 2, randomUUID(),
    );
    expect(cancelled?.kind).toBe("cancelled");
    await expectLaunchStatus("assigned_manual_start");
    expect(await candidates()).toEqual([next.taskId]);
    // Legacy project admission persists an intent even when no V2 source
    // envelope is required. Cancelling it must consume exactly this key.
    const queued = await enqueueQualifiedAutomaticTaskLaunch(client, next.taskId);
    if (!queued || !("stateVersion" in queued)) throw new Error("Expected immediate intent");
    await cancelInteractiveTaskLaunch(
      client, await interactiveTaskLaunchPrincipal(), queued.intentId,
      { expectedStateVersion: queued.stateVersion }, randomUUID(),
    );
    expect(await candidates()).toEqual([]);

    const [projection] = await client.select({ state: automaticArmStateSql() })
      .from(fullSchema.tasks).where(eq(fullSchema.tasks.id, next.taskId));
    expect(projection.state).toBe("consumed");

    for (const version of [1, 2]) {
      await using cleanup = new AsyncDisposableStack();
      const preparing = await arm(`Cancel V${version} during preparation`);
      if (version === 2) {
        await setUpV2(fixture, cleanup);
      }
      const prepare = async (taskId: string) => {
        const accepted = await enqueueQualifiedAutomaticTaskLaunch(client, taskId);

        if (!accepted) throw new Error("Expected acceptance before preparation");
        if (version === 2) await reconcilePendingTaskLaunchSources(client);
        const claim = await claimTaskLaunchIntent(client, accepted.intentId);

        if (!claim) throw new Error(`Expected an active V${version} preparation lease`);
        const [intent] = await client.select().from(fullSchema.taskLaunchIntents)
          .where(eq(fullSchema.taskLaunchIntents.id, claim.intentId));

        expect(intent.state).toBe("preparing");
        if (version === 1) return { id: intent.id, expectedStateVersion: intent.stateVersion, claim };
        const [envelope] = await client.select().from(fullSchema.taskLaunchRequests)
          .where(eq(fullSchema.taskLaunchRequests.id, intent.id));

        expect(envelope).toMatchObject({ policyVersion: 2, state: "accepted" });
        return { id: intent.id, expectedStateVersion: Number(envelope.stateVersion) + intent.stateVersion - 1, claim };
      };
      const intent = await prepare(preparing.taskId);
      const principal = await interactiveTaskLaunchPrincipal();
      if (version === 2) {
        await cancelVersionedInteractiveTaskLaunch(client, principal, intent.id, intent.expectedStateVersion, randomUUID());
      } else {
        await cancelInteractiveTaskLaunch(client, principal, intent.id,
          { expectedStateVersion: intent.expectedStateVersion }, randomUUID());
      }
      expect(await candidates()).toEqual([]);
      await runAutoLaunchTriagedJob({ db: client });
      await runAutoLaunchTriagedJob({ db: client });
      expect(await client.select({ state: fullSchema.taskLaunchIntents.state }).from(fullSchema.taskLaunchIntents)
        .where(eq(fullSchema.taskLaunchIntents.taskId, preparing.taskId))).toEqual([{ state: "cancelled" }]);
      expect(await enqueueQualifiedAutomaticTaskLaunch(client, preparing.taskId)).toBeNull();

      const { taskId, armed } = await arm(`Replace V${version} during preparation`);
      const prior = await prepare(taskId);
      const placement = { kind: "pinned" as const, executionHostId: supervisor.host.id };
      const preview = () => taskLaunchOptionsSnapshot(client, projectId, { taskId },
        version === 2 ? { placement, activeLaunch: null } : undefined, { actorId: userId });
      const key = randomUUID();
      const replace = async (options: Awaited<ReturnType<typeof preview>>) => {
        const request = {
          taskId, expectedTaskRevision: options.taskRevision,
          expectedTargetRevision: armed.targetRevision, expectedSettingsToken: options.settingsToken,
        };

        if (version === 1) {
          const receipt = await replaceInteractiveTaskLaunch(client, principal, prior.id, {
            ...request, expectedStateVersion: prior.expectedStateVersion,
          }, key);

          return receipt.intentId;
        }
        const receipt = await acceptVersionedInteractiveTaskLaunch(client, principal,
          { ...request, placement }, key, { requestId: prior.id, expectedStateVersion: prior.expectedStateVersion });

        return receipt.requestId;
      };
      const stale = await preview();
      await client.update(fullSchema.tasks).set({ priority: "high", revision: armed.revision + 1 })
        .where(eq(fullSchema.tasks.id, taskId));
      await expect(replace(stale)).rejects.toMatchObject({ details: { reason: "launch_input_changed" } });
      const options = await preview();
      const successor = await replace(options);

      if (version === 2) await reconcilePendingTaskLaunchSources(client);
      expect(await replace(options)).toBe(successor);
      await expect(lockedTaskLaunchClaim(client, prior.claim))
        .rejects.toMatchObject({ details: { reason: "launch_worker_fenced" } });
      const owners = await client.select({
        id: fullSchema.taskLaunchIntents.id, state: fullSchema.taskLaunchIntents.state,
      }).from(fullSchema.taskLaunchIntents).where(eq(fullSchema.taskLaunchIntents.taskId, taskId));

      expect(owners).toHaveLength(2);
      expect(owners).toEqual(expect.arrayContaining([
        { id: prior.id, state: "cancelled" }, { id: successor, state: "queued" },
      ]));
      const bound = await prepareTaskLaunchIntent(client, successor);
      expect(bound, JSON.stringify(bound)).toMatchObject({ state: "run_bound", runId: expect.any(String) });
      const taskRuns = await client.select({ id: fullSchema.runs.id }).from(fullSchema.runs)
        .where(eq(fullSchema.runs.taskId, taskId));
      expect(taskRuns).toEqual([{ id: bound.runId }]);
      if (version === 1)
        await cancelInteractiveTaskLaunch(client, principal, successor,
          { expectedStateVersion: bound.stateVersion }, randomUUID());
      expect(await candidates()).toEqual([]);
    }

    // Allocating an auxiliary attempt must not create a new automatic arm.
    const selection = { agentId, workspace: "worktree" as const };
    const principal = await interactiveTaskLaunchPrincipal();
    const helper = await acceptInteractiveHelperAgentTaskLaunch(client, principal, {
      ...selection, taskId: next.taskId, expectedTaskRevision: next.armed.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(client, next.taskId, selection),
    }, randomUUID());
    const allocation = await claimTaskLaunchIntent(client, helper.intentId);
    expect(allocation?.identity.taskAttemptNumber).toBe(next.armed.attemptNumber + 1);
    const [current] = await client.select().from(fullSchema.taskLaunchIntents)
      .where(eq(fullSchema.taskLaunchIntents.id, helper.intentId));
    await cancelInteractiveTaskLaunch(client, principal, helper.intentId,
      { expectedStateVersion: current.stateVersion }, randomUUID());
    expect(await candidates()).toEqual([]);
    expect(await enqueueQualifiedAutomaticTaskLaunch(client, next.taskId)).toBeNull();

    // A deferred source refusal must not invalidate another attempt that
    // still uses the same accepted qualification, input and target.
    const witness = {
      projectId,
      taskId: next.taskId,
      qualificationId: next.armed.currentQualificationId!,
      inputRevision: next.armed.qualificationInputRevision,
      targetRevision: next.armed.targetRevision,
      attemptNumber: next.armed.attemptNumber,
    };
    const newAttempt = witness.attemptNumber + 1;
    expect(await requestTaskRequalificationIfCurrent(client, witness)).toBe(false);
    expect(await requestTaskRequalificationIfCurrent(client, {
      ...witness, attemptNumber: newAttempt,
    })).toBe(true);
  });

  describe("Batch 3 canonical lock-order deadlock-freedom (2-connection races)", () => {
    function assertNoDeadlock(results: readonly PromiseSettledResult<unknown>[]) {
      for (const result of results) {
        if (result.status === "rejected") {
          const err = result.reason as { code?: string; cause?: { code?: string } };

          expect(err?.code).not.toBe("40P01");
          expect(err?.cause?.code).not.toBe("40P01");
        }
      }
    }

    it.each([
      ["detachAgent", "claimTaskLaunchIntent"],
      ["claimTaskLaunchIntent", "detachAgent"],
      ["detachAgent", "completeTaskInTransaction"],
      ["completeTaskInTransaction", "detachAgent"],
      ["detachAgent", "updateTask"],
      ["updateTask", "detachAgent"],
    ] as const)(
      "races %s before %s on an assigned task without 40P01 deadlock",
      async (first, second) => {
        const client: Db = testDatabase.db;
        const { projectId, agentId, linkId } = await seedAutomaticAgentFixture({
          edgeDrain: true,
          allowAgentAutoLaunch: true,
        });
        const { taskId } = await createTask(
          {
            title: "Detach race",
            prompt: "Verify canonical lock order",
            executionTarget: { kind: "agent", attachmentId: linkId },
          },
          { projectId, actorUserId: userId },
          client,
        );
        const [task] = await client
          .select()
          .from(fullSchema.tasks)
          .where(eq(fullSchema.tasks.id, taskId));
        const review = (await readBindingImpact(client, { projectId, agentId }))
          .guard;

        let queuedIntentId: string | null = null;

        if (
          first === "claimTaskLaunchIntent" ||
          second === "claimTaskLaunchIntent"
        ) {
          const principal = await interactiveTaskLaunchPrincipal();
          const expectedSettingsToken = await taskLaunchSettingsToken(
            client,
            taskId,
          );
          const accepted = await acceptInteractiveTaskLaunch(
            client,
            principal,
            {
              taskId,
              expectedSettingsToken,
              expectedTaskRevision: task.revision,
              expectedTargetRevision: task.targetRevision,
            },
            randomUUID(),
          );

          queuedIntentId = accepted.intentId;
        }

        const writers = {
          detachAgent: () =>
            detachAgent(
              {
                projectId,
                agentId,
                review,
                clearAssignedTasks: true,
                actorUserId: userId,
              },
              client,
            ),
          claimTaskLaunchIntent: async () => {
            if (!queuedIntentId) throw new Error("Missing queued intent");

            return claimTaskLaunchIntent(client, queuedIntentId);
          },
          completeTaskInTransaction: () =>
            client.transaction((tx) =>
              completeTaskInTransaction(
                taskId,
                projectId,
                { actor: { type: "system", id: null } },
                tx,
              ),
            ),
          updateTask: () =>
            updateTask(taskId, projectId, { priority: "urgent" }, client),
        };

        const results = await raceInLockOrder<unknown>(
          testDatabase.pool,
          "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
          [projectId],
          [writers[first], writers[second]],
        );

        assertNoDeadlock(results);
      },
      30_000,
    );

    it.each([
      ["settingsDisarm", "reopenRun"],
      ["reopenRun", "settingsDisarm"],
      ["settingsDisarm", "completeTaskFromConfirmedMerge"],
      ["completeTaskFromConfirmedMerge", "settingsDisarm"],
      ["detachPackage", "reopenRun"],
      ["reopenRun", "detachPackage"],
      ["detachPackage", "completeTaskFromConfirmedMerge"],
      ["completeTaskFromConfirmedMerge", "detachPackage"],
    ] as const)(
      "races %s before %s without 40P01 deadlock",
      async (first, second) => {
        const client: Db = testDatabase.db;
        const fixture = await seedAutomaticAgentFixture({
          edgeDrain: true,
          allowAgentAutoLaunch: true,
        });
        const { projectId, agentId, slug, linkId, repoPath } = fixture;
        const flowId = await seedTaskLaunchFlow(
          testDatabase,
          repoPath,
          projectId,
        );
        const [attachment] = await client
          .select({ id: fullSchema.projectPackageAttachments.id })
          .from(fullSchema.projectPackageAttachments)
          .where(eq(fullSchema.projectPackageAttachments.projectId, projectId))
          .limit(1);
        const review = (await readBindingImpact(client, { projectId, agentId }))
          .guard;

        await updateAgentLink(
          {
            projectId,
            agentId,
            review,
            patch: { taskParticipation: "automatic" },
          },
          client,
        );
        const { taskId } = await createTask(
          { title: "Settings / package lock race", prompt: "Verify lock order" },
          { projectId, actorUserId: userId },
          client,
        );
        const isPackageCase =
          first === "detachPackage" || second === "detachPackage";
        const isReopenCase =
          first === "reopenRun" || second === "reopenRun";
        let flowRevisionId: string | null = null;
        let flowRefId = "g";

        if (isPackageCase) {
          await testDatabase.pool.query(
            "UPDATE flows SET package_install_id = $1 WHERE id = $2",
            [fixture.packageInstallId, flowId],
          );
          const [flowRow] = await client
            .select({
              enabledRevisionId: fullSchema.flows.enabledRevisionId,
              flowRefId: fullSchema.flows.flowRefId,
            })
            .from(fullSchema.flows)
            .where(eq(fullSchema.flows.id, flowId));

          flowRevisionId = flowRow?.enabledRevisionId ?? null;
          flowRefId = flowRow?.flowRefId ?? "g";
          const qInput = await loadTaskQualificationInput(
            client,
            projectId,
            taskId,
          );
          const prepared = await prepareTaskQualification(client, {
            projectId,
            taskId,
            author: { kind: "user", identity: `user:${userId}`, userId },
            request: {
              expectedInputRevision: qInput.inputRevision,
              expectedQualificationRevision:
                qInput.currentQualificationRevision,
              requestKey: randomUUID(),
              qualification: qualificationFixture(),
              routing: {
                targetKind: "flow",
                flowId,
                enqueue: false,
              },
            },
          });

          await client.transaction(async (tx) => prepared.apply(tx));
        } else {
          await submitAgentQualification({
            projectId,
            linkId,
            taskId,
            expectedLinkRevision: await readLinkRevision(linkId),
            enqueue: true,
          });
        }

        const [qualifiedTask] = await client
          .select()
          .from(fullSchema.tasks)
          .where(eq(fullSchema.tasks.id, taskId));
        const runId = randomUUID();
        const workspaceId = randomUUID();
        const branch = `maister/race-${runId.slice(0, 8)}`;
        const worktreePath = path.join(tempRoot, `wt-${runId.slice(0, 8)}`);

        if (isPackageCase) {
          const intentId = randomUUID();
          const digest = "d".repeat(64);
          const witness = {
            version: 1,
            role: "primary",
            targetKind: "flow",
            flowId,
            attachmentId: null,
            targetRevision: qualifiedTask.targetRevision,
            inputRevision: qualifiedTask.qualificationInputRevision,
            attachmentDigest: null,
            resultContractSha256: null,
            predecessorRunId: null,
          };
          const inputSnapshot = {
            version: 2,
            projectId,
            taskId,
            number: qualifiedTask.number,
            title: qualifiedTask.title,
            prompt: qualifiedTask.prompt,
            statementRevision: null,
            sourceVersion: null,
            target: "main",
            deliveryTarget: "main",
            clarifications: [],
          };
          const settingsSnapshot = {
            version: 2,
            kind: "flow",
            flowId,
            flowRefId,
            flowRevisionId: flowRevisionId!,
            packageInstallId: fixture.packageInstallId,
            agentId: null,
            definitionSha256: null,
            workspace: "worktree",
            baseBranch: "main",
            baseCommit: fixture.baseSha,
            targetBranch: "main",
            promotionMode: "pull_request",
            capabilityResolutionDigest: digest,
            resolvedCapabilitySet: {
              flowRevisionId: flowRevisionId!,
              capabilities: [],
              mcps: [],
            },
            taskSettingsDigest: digest,
            resolutionToken: digest,
            sessions: [
              {
                sessionName: "default",
                runnerId: fixture.runnerId,
                runnerSnapshot: {
                  id: fixture.runnerId,
                  adapter: "claude",
                  capabilityAgent: "claude",
                  model: "claude-sonnet-4-6",
                },
                runnerConfigDigest: digest,
              },
            ],
            autoPromote: false,
            executionPolicy: { preset: "supervised" },
            deliveryPolicy: {
              strategy: "pull_request",
              push: "never",
              trigger: "manual",
            },
          };
          const preparationIdentity = {
            version: 1,
            runId,
            taskAttemptNumber: 1,
            branch,
            parentRepoPath: repoPath,
            worktreePath,
            resourceId: digest,
            incarnationId: randomUUID(),
            baseCommit: fixture.baseSha,
            inputDigest: digest,
            settingsDigest: digest,
          };
          const taskAdmissionSnapshot = {
            version: 2,
            policyVersion: 2,
            mode: "manual",
            basis: "manual",
            intentId,
            inputRevision: qualifiedTask.qualificationInputRevision,
            qualificationId: null,
            qualificationRevision: null,
            evidenceTarget: "main",
            evidenceSha: fixture.baseSha,
            parent: null,
          };

          await withTaskLaunchTransaction(testDatabase.pool, async (pgClient) => {
            await seedPreparingTaskIntent(pgClient, {
              intentId,
              userId,
              requestKey: `rk-${runId}`,
              taskRevision: qualifiedTask.revision,
              digest,
              inputSnapshot,
              settingsSnapshot,
              witness,
              preparationIdentity,
            });
            for (const phase of [
              "checkout_ready",
              "materializing",
              "materialized",
            ]) {
              await pgClient.query(
                `UPDATE task_launch_intents SET preparation_phase = $2 WHERE id = $1`,
                [intentId, phase],
              );
            }
            await pgClient.query(
              `INSERT INTO runs (
                 id, run_kind, project_id, task_id, flow_id, flow_revision_id,
                 status, flow_version, flow_revision, resolved_capability_set,
                 task_launch_intent_id, task_admission_snapshot,
                 execution_role, primary_attempt_number, execution_witness,
                 execution_policy, launched_at, started_at, ended_at
               ) VALUES (
                 $1, 'flow', $2, $3, $4, $5,
                 'Pending', '1.0.0', 'manual', $6::jsonb,
                 $7, $8::jsonb,
                 'primary', 1, $9::jsonb,
                 '{"preset":"supervised"}'::jsonb, now(), now(), now()
               )`,
              [
                runId,
                projectId,
                taskId,
                flowId,
                flowRevisionId,
                JSON.stringify(settingsSnapshot.resolvedCapabilitySet),
                intentId,
                JSON.stringify(taskAdmissionSnapshot),
                JSON.stringify(witness),
              ],
            );
            await bindTaskIntent(pgClient, intentId, runId);
            await pgClient.query(
              `UPDATE runs SET status = 'Done', ended_at = now() WHERE id = $1`,
              [runId],
            );
            await pgClient.query(
              `UPDATE task_launch_intents
                  SET state = 'settled', state_version = 4, terminal_outcome = 'Done'
                WHERE id = $1`,
              [intentId],
            );
          });
        } else {
          await insertDirectPrimaryAgentRun(testDatabase.pool, {
            status: "Done",
            projectId,
            slug,
            taskId,
            taskNumber: qualifiedTask.number,
            targetRevision: qualifiedTask.targetRevision,
            linkId,
            agentId,
            runnerId: fixture.runnerId,
            userId,
            workspace: "worktree",
            deliveryPolicySnapshot: {
              strategy: "pull_request",
              push: "on_success",
              trigger: "manual",
              targetBranch: "main",
              resolvesTask: true,
              deliveryObligation: "code_delivery",
            },
            contract: buildAgentTaskContract(),
            contractSha256: AGENT_TASK_CONTRACT_SHA256,
            runId,
          });
          await testDatabase.pool.query(
            `UPDATE task_launch_intents
                SET state = 'settled', state_version = 4, terminal_outcome = 'Done'
              WHERE run_id = $1`,
            [runId],
          );
        }
        await client.insert(fullSchema.workspaces).values({
          id: workspaceId,
          runId,
          projectId,
          branch,
          targetBranch: "main",
          worktreePath,
          parentRepoPath: repoPath,
          prState: isReopenCase ? "open" : "merged",
          promotionState: "done",
        });

        const writers = {
          settingsDisarm: async () => {
            const res = await patchSettings(
              new NextRequest(
                `http://localhost/api/projects/${slug}/settings`,
                {
                  method: "PATCH",
                  headers: {
                    "Content-Type": "application/json",
                    origin: new URL(
                      process.env.AUTH_URL || "http://localhost",
                    ).origin,
                  },
                  body: JSON.stringify({
                    taskQueueSettings: {
                      edgeDrain: true,
                      allowAgentAutoLaunch: false,
                    },
                  }),
                },
              ),
              { params: Promise.resolve({ slug }) },
            );

            expect(res.status).toBe(200);
          },
          detachPackage: () =>
            detachPackage({
              projectId,
              attachmentId: attachment.id,
              actorUserId: userId,
              workspaceRoot: tempRoot,
              db: client,
            }),
          reopenRun: () =>
            reopenRun({
              runId,
              actor: { type: "user", id: userId },
              db: client,
            }),
          completeTaskFromConfirmedMerge: () =>
            client.transaction((tx) =>
              completeTaskFromConfirmedMerge(taskId, runId, tx),
            ),
        };

        const results = await raceInLockOrder<unknown>(
          testDatabase.pool,
          "SELECT id FROM projects WHERE id=$1 FOR UPDATE",
          [projectId],
          [writers[first], writers[second]],
        );

        assertNoDeadlock(results);
      },
      30_000,
    );
  });
});
