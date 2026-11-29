import type {
  TaskLaunchInputSnapshot,
  TaskLaunchSettingsSnapshot,
} from "@/lib/tasks/launch-types";

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { and, desc, eq, isNull } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as schemaModule from "@/lib/db/schema";
import {
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
  REVIEW_REWORK_CLAIM_DECISION,
} from "@/lib/flows/graph/attempt-decisions";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import {
  fakeExecutionHosts,
  type FakeExecutionHost,
} from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const execFileAsync = promisify(execFile);
const schema = schemaModule as unknown as Record<string, any>;
const {
  domainEvents,
  flowRevisions,
  flows,
  nodeAttempts,
  projectMembers,
  projects,
  runs,
  taskLaunchIntents,
  tasks,
  users,
  webhookEvents,
  workspaces,
} = schema;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let fakeHost: FakeExecutionHost;
let runtimeHost: Awaited<ReturnType<typeof fakeExecutionHosts>>;

const sessionRef: { value: unknown } = { value: null };
const dbRef: { value: any } = { value: null };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));

vi.mock("next-auth", () => ({
  default: vi.fn(() => ({
    auth: vi.fn(async () => sessionRef.value),
    signIn: vi.fn(),
    signOut: vi.fn(),
    handlers: {},
  })),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => dbRef.value }));

const promoteNextPendingSpy = vi.fn(async () => undefined);
const schedulerCalls: string[] = [];

vi.mock("@/lib/scheduler", async () => {
  const actual =
    await vi.importActual<typeof import("@/lib/scheduler")>("@/lib/scheduler");

  return {
    ...actual,
    takeSchedulerLock: async (tx: unknown) => {
      schedulerCalls.push("lock");

      return actual.takeSchedulerLock(tx as never);
    },
    countLiveRuns: async (tx: unknown, pool: unknown) => {
      schedulerCalls.push("count");

      return actual.countLiveRuns(tx as never, pool as never);
    },
    promoteNextPending: async () => {
      promoteNextPendingSpy();
    },
  };
});

const runFlowSpy = vi.fn(async (_runId: string, _opts?: unknown) => undefined);

vi.mock("@/lib/flows/runner", () => ({
  runFlow: (runId: string, opts?: unknown) => runFlowSpy(runId, opts),
}));

function gatedDb(base: any, gate: () => Promise<void> | null): any {
  return new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "transaction") {
        return async (...args: any[]) => {
          const hold = gate();

          if (hold) await hold;

          return (target as any).transaction(...args);
        };
      }

      return Reflect.get(target, prop, receiver);
    },
  });
}

let claimPOST: typeof import("../claim/route").POST;
let releasePOST: typeof import("../release/route").POST;
let takeoverReturnPOST: typeof import("../../takeover/return/route").POST;
let snapshotWorkbenchCommit: typeof import("@/lib/workbench-lifecycle/service").snapshotWorkbenchCommit;
let createWorkbenchHandoffBranch: typeof import("@/lib/workbench-lifecycle/service").createWorkbenchHandoffBranch;
let resumeCrashedRun: typeof import("@/lib/runs/recover").resumeCrashedRun;

const tempDirs: string[] = [];

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });

  return stdout.trim();
}

async function provisionWorktree(
  slug: string,
  opts: { withBareRemote?: boolean } = {},
): Promise<{
  parentRepo: string;
  bareRemote: string | null;
  worktreePath: string;
  branch: string;
  mainBranch: string;
  headSha: string;
}> {
  const root = await mkdtemp(path.join(tmpdir(), `rwc-fc-${slug}-`));

  tempDirs.push(root);
  const parentRepo = path.join(root, "repo");
  const worktreePath = path.join(root, "wt");
  const branch = `maister/${slug}`;
  const mainBranch = "main";
  let bareRemote: string | null = null;

  await execFileAsync("git", ["init", "-b", mainBranch, parentRepo]);
  await git(parentRepo, "config", "user.email", "test@maister.local");
  await git(parentRepo, "config", "user.name", "Maister Test");
  await writeFile(path.join(parentRepo, "README.md"), "base\n", "utf8");
  await git(parentRepo, "add", "README.md");
  await git(parentRepo, "commit", "-m", "init");

  if (opts.withBareRemote) {
    bareRemote = path.join(root, "origin.git");
    await execFileAsync("git", ["init", "--bare", bareRemote]);
    await git(parentRepo, "remote", "add", "origin", bareRemote);
    await git(parentRepo, "push", "-u", "origin", mainBranch);
  }

  await git(
    parentRepo,
    "worktree",
    "add",
    "-b",
    branch,
    worktreePath,
    mainBranch,
  );
  await git(worktreePath, "config", "user.email", "test@maister.local");
  await git(worktreePath, "config", "user.name", "Maister Test");
  await writeFile(
    path.join(worktreePath, "feature.txt"),
    "agent work\n",
    "utf8",
  );
  await git(worktreePath, "add", "feature.txt");
  await git(worktreePath, "commit", "-m", "agent commit");
  const headSha = await git(worktreePath, "rev-parse", "HEAD");

  return {
    parentRepo,
    bareRemote,
    worktreePath,
    branch,
    mainBranch,
    headSha,
  };
}

const DEFAULT_MANIFEST = {
  schemaVersion: 1,
  name: "Failed/Crashed Claim Fixture",
  compat: { engine_min: "3.0.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/impl" },
      transitions: { success: "verify" },
    },
    {
      id: "verify",
      type: "check",
      action: { command: "echo ok" },
      transitions: { success: "done" },
    },
  ],
};

async function seedUser(role: "admin" | "member" = "admin"): Promise<{
  id: string;
  email: string;
  name: string;
}> {
  const id = randomUUID();
  const email = `${id}@test.local`;
  const name = `User ${id.slice(0, 6)}`;

  await db.insert(users).values({
    id,
    email,
    name,
    role,
    accountStatus: "active",
    mustChangePassword: false,
  });

  return { id, email, name };
}

function setSessionUser(user: { id: string; email: string; name: string }) {
  sessionRef.value = {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: "admin",
      mustChangePassword: false,
    },
    expires: new Date(Date.now() + 3_600_000).toISOString(),
  };
}

async function seedFlowRun(args: {
  user: { id: string };
  status: "Failed" | "Crashed" | "Review";
  slug: string;
  anchorNodeId?: string;
  anchorNodeType?: "ai_coding" | "cli" | "check" | "judge";
  anchorStatus?: "Failed" | "Running" | "Succeeded";
  anchorEndedAt?: Date | null;
  withBareRemote?: boolean;
  withLaunchIntent?: boolean;
  scheduledRemovalAt?: Date | null;
  manifest?: Record<string, unknown>;
  extraUsers?: Array<{ id: string; role?: "maintainer" | "member" }>;
  existingProjectId?: string;
  existingFlowId?: string;
  existingFlowRevisionId?: string;
}) {
  const wt = await provisionWorktree(args.slug, {
    withBareRemote: args.withBareRemote,
  });
  const projectId = args.existingProjectId ?? randomUUID();
  const flowId = args.existingFlowId ?? randomUUID();
  const flowRevisionId = args.existingFlowRevisionId ?? randomUUID();
  const flowRefId = `fixture:${args.slug}-${flowRevisionId.slice(0, 6)}`;
  const taskId = randomUUID();
  const runId = randomUUID();
  const workspaceId = randomUUID();
  const manifest = args.manifest ?? DEFAULT_MANIFEST;

  if (!args.existingProjectId) {
    await db.insert(projects).values({
      id: projectId,
      slug: `proj-${projectId.slice(0, 8)}`,
      name: `Proj ${args.slug}`,
      repoPath: wt.parentRepo,
      maisterYamlPath: path.join(wt.parentRepo, "maister.yaml"),
      mainBranch: wt.mainBranch,
      taskKey: `F${projectId.replaceAll("-", "").slice(0, 6).toUpperCase()}`,
    });
    await db.insert(projectMembers).values({
      id: randomUUID(),
      projectId,
      userId: args.user.id,
      role: "maintainer",
    });
  }

  for (const extra of args.extraUsers ?? []) {
    await db
      .insert(projectMembers)
      .values({
        id: randomUUID(),
        projectId,
        userId: extra.id,
        role: extra.role ?? "maintainer",
      })
      .onConflictDoNothing();
  }

  const flowInstallPath = path.join(wt.parentRepo, ".flow");

  await mkdir(flowInstallPath, { recursive: true });
  await writeFile(
    path.join(flowInstallPath, "flow.yaml"),
    "name: fixture\n",
    "utf8",
  );

  if (!args.existingFlowRevisionId) {
    await db.insert(flowRevisions).values({
      id: flowRevisionId,
      flowRefId,
      source: "local",
      versionLabel: "v1",
      resolvedRevision: "fixture",
      manifestDigest: "4".repeat(64),
      manifest,
      schemaVersion: 1,
      installedPath: flowInstallPath,
      setupStatus: "not_required",
      packageStatus: "Installed",
      execTrust: "trusted",
    });
  }

  if (!args.existingFlowId) {
    await db.insert(flows).values({
      id: flowId,
      projectId,
      flowRefId,
      source: "local",
      version: "v1",
      installedPath: flowInstallPath,
      manifest,
      schemaVersion: 1,
      enabledRevisionId: flowRevisionId,
      enablementState: "Enabled",
      trustStatus: "trusted",
    });
  }

  const taskNumber = Math.trunc(Math.random() * 1e8) + 1;

  await db.insert(tasks).values({
    id: taskId,
    projectId,
    number: taskNumber,
    title: `Task ${args.slug}`,
    prompt: "Implement feature",
    flowId,
    status: "InFlight",
  });

  let intentId: string | null = null;

  if (args.withLaunchIntent) {
    const {
      captureTaskLaunchFlowAssetsFromRevision,
      prepareTaskLaunchFlowAssets,
    } = await import("@/lib/tasks/launch-flow-assets");
    const flowAssets = await captureTaskLaunchFlowAssetsFromRevision({
      id: flowRevisionId,
      manifestDigest: "4".repeat(64),
      installedPath: flowInstallPath,
    });

    intentId = randomUUID();
    const {
      provider: _p,
      env: _e,
      ...runnerIdentity
    } = testRunnerSnapshot("fixture-runner");
    const inputSnapshot: TaskLaunchInputSnapshot = {
      version: 2,
      projectId,
      taskId,
      number: taskNumber,
      title: `Task ${args.slug}`,
      prompt: "Implement feature",
      statementRevision: null,
      sourceVersion: null,
      target: wt.mainBranch,
      deliveryTarget: wt.mainBranch,
      clarifications: [],
    };
    const settingsSnapshot: Extract<
      TaskLaunchSettingsSnapshot,
      { version: 2 }
    > = {
      version: 2,
      kind: "flow",
      workspace: "worktree",
      agentId: null,
      definitionSha256: null,
      flowId,
      flowRefId,
      flowRevisionId,
      flowAssets,
      packageInstallId: null,
      sessions: [
        {
          sessionName: "default",
          runnerId: "fixture-runner",
          runnerSnapshot: runnerIdentity,
          runnerConfigDigest: "b".repeat(64),
        },
      ],
      baseBranch: wt.mainBranch,
      baseCommit: wt.headSha,
      targetBranch: wt.mainBranch,
      promotionMode: "pull_request",
      autoPromote: true,
      deliveryPolicy: {
        strategy: "pull_request",
        push: "on_success",
        trigger: "auto_on_ready",
        targetBranch: wt.mainBranch,
      },
      executionPolicy: { preset: "supervised" },
      resolvedCapabilitySet: {
        flowRevisionId,
        flowOrigin: "git",
        capabilities: [],
        mcps: [],
      },
      capabilityResolutionDigest: "8".repeat(64),
      taskSettingsDigest: "c".repeat(64),
      resolutionToken: "d".repeat(64),
    };

    const { retryDigest } = await import("@/lib/agents/retry-guards");
    const { taskLaunchHostSelection, taskLaunchSettingsDigest } =
      await import("@/lib/tasks/launch-receipt");
    const inputDigest = retryDigest(inputSnapshot);
    const settingsDigest = taskLaunchSettingsDigest(
      settingsSnapshot,
      taskLaunchHostSelection({
        effectiveExecutionHostId: null,
        executionHostEligibilityRevision: null,
        executionHostProvenance: null,
      } as never),
    );

    await db.insert(taskLaunchIntents).values({
      id: intentId,
      projectId,
      taskId,
      principalKind: "session_user",
      principalId: args.user.id,
      actorUserId: args.user.id,
      launchSource: "web",
      operation: "launch",
      requestKey: randomUUID(),
      payloadDigest: "1".repeat(64),
      taskRevision: 0,
      inputRevision: 1,
      inputDigest,
      inputSnapshot,
      settingsDigest,
      settingsSnapshot,
      basis: { kind: "manual", userId: args.user.id },
      dueAt: new Date(),
    });

    const leaseToken = randomUUID();
    const incarnationId = randomUUID();
    const preparationIdentity = {
      version: 1 as const,
      runId,
      taskAttemptNumber: 1,
      branch: wt.branch,
      parentRepoPath: wt.parentRepo,
      worktreePath: wt.worktreePath,
      resourceId: "e".repeat(64),
      incarnationId,
      baseCommit: wt.headSha,
      inputDigest,
      settingsDigest,
    };

    await testDatabase.pool.query(
      "UPDATE task_launch_intents SET state='preparing', state_version=2, lease_token=$2, lease_expires_at=$3 WHERE id=$1",
      [intentId, leaseToken, new Date(Date.now() + 60_000)],
    );

    await testDatabase.pool.query(
      "UPDATE task_launch_intents SET preparation_identity=$2::jsonb, preparation_phase='reserved' WHERE id=$1",
      [intentId, JSON.stringify(preparationIdentity)],
    );

    const [preparingIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, intentId));

    await prepareTaskLaunchFlowAssets(
      db as never,
      preparingIntent,
      preparationIdentity,
    );

    await db.insert(runs).values({
      id: runId,
      taskId,
      projectId,
      runKind: "flow",
      status: "Pending",
      flowId,
      flowRevisionId,
      flowVersion: "v1",
      executorId: "fixture-runner",
      runnerSnapshot: testRunnerSnapshot("fixture-runner"),
      taskLaunchIntentId: intentId,
      executionPolicy: settingsSnapshot.executionPolicy,
      resolvedCapabilitySet: settingsSnapshot.resolvedCapabilitySet,
      taskAdmissionSnapshot: {
        version: 2,
        policyVersion: 2,
        mode: "manual",
        basis: "manual",
        intentId,
        inputRevision: 1,
        qualificationId: null,
        qualificationRevision: null,
        evidenceTarget: wt.mainBranch,
        evidenceSha: wt.headSha,
        parent: null,
      },
      currentStepId: args.anchorNodeId ?? "implement",
    });

    await testDatabase.pool.query(
      `UPDATE task_launch_intents
       SET state='run_bound',
           state_version=3,
           run_id=$2,
           original_run_id=$2,
           lease_token=NULL,
           lease_expires_at=NULL
       WHERE id=$1`,
      [intentId, runId],
    );

    const dispatchAssignmentId = randomUUID();

    await testDatabase.pool.query(
      `INSERT INTO execution_assignments(id, run_id, execution_host_id, epoch, state, placement_reason)
       VALUES($1, $2, $3, 1, 'active', 'launch')`,
      [dispatchAssignmentId, runId, runtimeHost.hostId],
    );

    await testDatabase.pool.query(
      "UPDATE runs SET execution_assignment_id=$2 WHERE id=$1",
      [runId, dispatchAssignmentId],
    );

    const committedAt = new Date();

    await testDatabase.pool.query(
      `UPDATE task_launch_intents
       SET state_version=4,
           dispatch_committed_at=$2,
           dispatch_receipt=$3::jsonb
       WHERE id=$1`,
      [
        intentId,
        committedAt,
        JSON.stringify({
          version: 1,
          runId,
          inputDigest,
          settingsDigest,
          assignmentId: dispatchAssignmentId,
          assignmentEpoch: 1,
          committedAt: committedAt.toISOString(),
        }),
      ],
    );

    const { releaseAssignmentForRun } = await import("@/lib/execution-host");

    await releaseAssignmentForRun(db as never, runId, "run_failed");

    await testDatabase.pool.query(
      "UPDATE runs SET status=$2, ended_at=now() WHERE id=$1",
      [runId, args.status],
    );
  } else {
    await db.insert(runs).values({
      id: runId,
      taskId,
      projectId,
      runKind: "flow",
      status: args.status,
      flowId,
      flowRevisionId,
      flowVersion: "v1",
      executorId: "fixture-runner",
      runnerSnapshot: testRunnerSnapshot("fixture-runner"),
      currentStepId:
        args.status === "Review" ? null : (args.anchorNodeId ?? "implement"),
      endedAt: args.status === "Crashed" ? null : new Date(),
    });
  }

  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: "fixture-runner",
    capabilityAgent: "claude",
    runnerSnapshot: testRunnerSnapshot("fixture-runner"),
  });

  await db.insert(workspaces).values({
    id: workspaceId,
    runId,
    projectId,
    branch: wt.branch,
    worktreePath: wt.worktreePath,
    parentRepoPath: wt.parentRepo,
    baseBranch: wt.mainBranch,
    baseCommit: wt.headSha,
    scheduledRemovalAt: args.scheduledRemovalAt ?? null,
  });

  const attemptId = randomUUID();
  const anchorStatus =
    args.anchorStatus ?? (args.status === "Crashed" ? "Running" : "Failed");

  await db.insert(nodeAttempts).values({
    id: attemptId,
    runId,
    nodeId: args.anchorNodeId ?? "implement",
    nodeType: args.anchorNodeType ?? "ai_coding",
    attempt: 1,
    status: anchorStatus,
    endedAt:
      args.anchorEndedAt !== undefined
        ? args.anchorEndedAt
        : anchorStatus === "Running"
          ? null
          : new Date(),
  });

  return {
    projectId,
    flowId,
    flowRevisionId,
    taskId,
    runId,
    workspaceId,
    attemptId,
    intentId,
    wt,
  };
}

function postReq(
  urlPath: string,
  opts: { origin?: string | null; body?: unknown } = {},
): NextRequest {
  const headers: Record<string, string> = {};

  if (opts.origin !== null) {
    headers.Origin = opts.origin ?? "http://localhost";
  }
  if (opts.body !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  return new NextRequest(`http://localhost${urlPath}`, {
    method: "POST",
    headers,
    ...(opts.body !== undefined ? { body: JSON.stringify(opts.body) } : {}),
  });
}

beforeAll(async () => {
  const runtimeDir = await mkdtemp(path.join(tmpdir(), "rwc-fc-runtime-"));

  tempDirs.push(runtimeDir);
  process.env.MAISTER_RUNTIME_ROOT = runtimeDir;

  testDatabase = await startMainPostgresTestDb({
    databaseName: "rework_claim_fc_integ",
  });
  db = testDatabase.db as unknown as NodePgDatabase;
  dbRef.value = db;

  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow("fixture-runner"))
    .onConflictDoNothing();

  runtimeHost = await fakeExecutionHosts(db);
  fakeHost = runtimeHost.fake;

  claimPOST = (await import("../claim/route")).POST;
  releasePOST = (await import("../release/route")).POST;
  takeoverReturnPOST = (await import("../../takeover/return/route")).POST;
  const lifecycle = await import("@/lib/workbench-lifecycle/service");

  snapshotWorkbenchCommit = lifecycle.snapshotWorkbenchCommit;
  createWorkbenchHandoffBranch = lifecycle.createWorkbenchHandoffBranch;
  resumeCrashedRun = (await import("@/lib/runs/recover")).resumeCrashedRun;
}, 180_000);

afterEach(async () => {
  dbRef.value = db;
  sessionRef.value = null;
  promoteNextPendingSpy.mockClear();
  runFlowSpy.mockClear();
  schedulerCalls.length = 0;
  delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
  runtimeHost = await fakeExecutionHosts(db);
  fakeHost = runtimeHost.fake;
});

afterAll(async () => {
  for (const dir of tempDirs) {
    await rm(dir, { recursive: true, force: true });
  }
  await testDatabase?.stop();
});

describe("T-FC7..T-FC10 ADR-228 — Claim safety gates, owner carve-out, racers & Release", () => {
  it("T-FC7: Failed dirty claim captures claim_head_sha, clears scheduled_removal_at, records provenance & events; Crashed checks quiescence, host reachability & Origin", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    const failedSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "failed-dirty",
      withLaunchIntent: true,
      scheduledRemovalAt: new Date(Date.now() + 86_400_000),
    });

    // Make the worktree dirty before Claim — MUST be allowed at Claim time.
    await writeFile(
      path.join(failedSeed.wt.worktreePath, "uncommitted.txt"),
      "wip\n",
      "utf8",
    );

    // Cross-origin refused for Failed claim.
    const badOrigin = await claimPOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/claim`, {
        origin: "https://evil.invalid",
      }),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    expect(badOrigin.status).toBe(403);

    const okRes = await claimPOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );
    const okBody = await okRes.json();

    expect(okRes.status).toBe(200);
    expect(okBody).toEqual({
      worktreePath: failedSeed.wt.worktreePath,
      branch: failedSeed.wt.branch,
      ownerUserId: owner.id,
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      reentryNodeId: null,
      reentrySource: null,
    });

    const [wsRow] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, failedSeed.workspaceId));

    expect(wsRow.scheduledRemovalAt).toBeNull();

    const [claimRow] = await db
      .select()
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, failedSeed.runId),
          eq(nodeAttempts.decision, FAILED_REWORK_CLAIM_DECISION),
        ),
      );

    expect(claimRow?.claimHeadSha).toBe(failedSeed.wt.headSha);
    expect(claimRow?.ownerUserId).toBe(owner.id);
    expect(claimRow?.endedAt).toBeNull();

    const [intentRow] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, failedSeed.intentId!));

    expect(intentRow.state).toBe("run_bound");

    const [evRow] = await db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.runId, failedSeed.runId),
          eq(domainEvents.kind, "run.rework_claimed"),
        ),
      );

    expect(evRow?.payload).toMatchObject({
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
    });

    const [whRow] = await db
      .select()
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.runId, failedSeed.runId),
          eq(webhookEvents.type, "run.rework_claimed"),
        ),
      );

    expect(whRow?.data).toMatchObject({
      originStatus: "Failed",
      anchorNodeType: "ai_coding",
    });

    // Crashed discard-only run: live supervisor session -> 409 execution_host_not_quiescent
    const crashedSeed = await seedFlowRun({
      user: owner,
      status: "Crashed",
      slug: "crashed-quiescence",
      anchorStatus: "Running",
      anchorEndedAt: null,
    });

    const origList = fakeHost.transport.listSessionsForRun;

    fakeHost.transport.listSessionsForRun = async () => [
      {
        sessionId: "sess-live-1",
        runId: crashedSeed.runId,
        status: "live",
      } as never,
    ];

    const liveRes = await claimPOST(
      postReq(`/api/runs/${crashedSeed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: crashedSeed.runId }) },
    );
    const liveBody = await liveRes.json();

    expect(liveRes.status).toBe(409);
    expect(liveBody.code).toBe("CONFLICT");
    expect(liveBody.details?.reason).toBe("execution_host_not_quiescent");

    // Unreachable execution host -> 503 EXECUTOR_UNAVAILABLE
    fakeHost.transport.listSessionsForRun = async () => {
      throw new Error("supervisor unreachable");
    };

    const downRes = await claimPOST(
      postReq(`/api/runs/${crashedSeed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: crashedSeed.runId }) },
    );
    const downBody = await downRes.json();

    expect(downRes.status).toBe(503);
    expect(downBody.code).toBe("EXECUTOR_UNAVAILABLE");

    // Restore quiescent host -> Claim succeeds and leaves open crashed attempt untouched.
    fakeHost.transport.listSessionsForRun = origList;

    const crashedOk = await claimPOST(
      postReq(`/api/runs/${crashedSeed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: crashedSeed.runId }) },
    );

    expect(crashedOk.status).toBe(200);
    expect(await crashedOk.json()).toMatchObject({
      originStatus: "Crashed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
    });

    const [openCrashed] = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, crashedSeed.attemptId));

    expect(openCrashed.status).toBe("Running");
    expect(openCrashed.endedAt).toBeNull();
  });

  it("T-FC8: owner succeeds on Git panel actions during Failed rework claim, non-owner is refused, and /takeover/return refuses all rework claims", async () => {
    const owner = await seedUser();
    const other = await seedUser();

    setSessionUser(owner);

    const seed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "owner-carveout",
      withBareRemote: true,
      extraUsers: [{ id: other.id, role: "maintainer" }],
    });

    const claimRes = await claimPOST(
      postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: seed.runId }) },
    );

    expect(claimRes.status).toBe(200);

    // Owner commits dirty file and creates handoff branch.
    await writeFile(
      path.join(seed.wt.worktreePath, "owner-fix.txt"),
      "fix\n",
      "utf8",
    );

    const snap = await snapshotWorkbenchCommit(seed.runId, {
      commitMessage: "owner fix",
    });

    expect(snap.ok).toBe(true);

    const handoff = await createWorkbenchHandoffBranch(seed.runId, {
      remote: "origin",
      handoffBranch: `maister/handoff/${seed.runId}`,
    });

    expect(handoff.ok).toBe(true);

    const [wsAfterHandoff] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, seed.workspaceId));

    expect(wsAfterHandoff.handoffBranch).toBe(`maister/handoff/${seed.runId}`);
    expect(wsAfterHandoff.handoffRemote).toBe("origin");
    expect(wsAfterHandoff.handoffAt).toBeInstanceOf(Date);

    // Non-owner refused on Git panel action.
    setSessionUser(other);
    await writeFile(
      path.join(seed.wt.worktreePath, "other.txt"),
      "nope\n",
      "utf8",
    );
    await expect(
      snapshotWorkbenchCommit(seed.runId, { commitMessage: "hijack" }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });

    // /takeover/return refuses failed_rework_claim, crashed_rework_claim, and review_rework_claim.
    setSessionUser(owner);
    for (const decision of [
      FAILED_REWORK_CLAIM_DECISION,
      CRASHED_REWORK_CLAIM_DECISION,
      REVIEW_REWORK_CLAIM_DECISION,
    ]) {
      await db
        .update(nodeAttempts)
        .set({ decision })
        .where(
          and(
            eq(nodeAttempts.runId, seed.runId),
            eq(nodeAttempts.ownerUserId, owner.id),
            isNull(nodeAttempts.endedAt),
          ),
        );

      const takeoverRes = await takeoverReturnPOST(
        postReq(`/api/runs/${seed.runId}/takeover/return`),
        { params: Promise.resolve({ runId: seed.runId }) },
      );

      expect(takeoverRes.status, decision).toBe(409);
      const body = await takeoverRes.json();

      expect(body.code, decision).toBe("PRECONDITION");
    }
  });

  it("T-FC9: enforces two-racer cap serialization, newer launch intent conflict, same-run concurrent Claim CAS, and workspace_busy block", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    // (a) Cap race: 2 distinct Failed runs racing last global flow slot
    const existingLiveRes = await testDatabase.pool.query<{ count: string }>(
      "SELECT count(*)::text AS count FROM runs WHERE run_kind = 'flow' AND status IN ('Running','NeedsInput','NeedsInputIdle','HumanWorking')",
    );
    const existingLive = Number(existingLiveRes.rows[0]?.count ?? "0");

    process.env.MAISTER_MAX_CONCURRENT_RUNS = String(existingLive + 1);
    const r1 = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "cap-r1",
    });
    const r2 = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "cap-r2",
    });

    const [capA, capB] = await Promise.all([
      claimPOST(postReq(`/api/runs/${r1.runId}/rework-claim/claim`), {
        params: Promise.resolve({ runId: r1.runId }),
      }),
      claimPOST(postReq(`/api/runs/${r2.runId}/rework-claim/claim`), {
        params: Promise.resolve({ runId: r2.runId }),
      }),
    ]);

    expect([capA.status, capB.status].sort()).toEqual([200, 409]);
    expect(schedulerCalls).toContain("lock");

    // Neither became Pending.
    const capRuns = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, capA.status === 409 ? r1.runId : r2.runId));

    expect(capRuns[0]?.status).toBe("Failed");

    // Release winner so cap is clean for next sub-assertions.
    const winnerId = capA.status === 200 ? r1.runId : r2.runId;

    await releasePOST(postReq(`/api/runs/${winnerId}/rework-claim/release`), {
      params: Promise.resolve({ runId: winnerId }),
    });
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "10";

    // (b) Stale Failed run vs newer active task_launch_intents -> 409 launch_recovery_conflict
    const stale = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "stale-intent",
      withLaunchIntent: true,
    });
    const [existingIntent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, stale.intentId!));

    await db.insert(taskLaunchIntents).values({
      id: randomUUID(),
      projectId: stale.projectId,
      taskId: stale.taskId,
      principalKind: "session_user",
      principalId: owner.id,
      actorUserId: owner.id,
      launchSource: "web",
      operation: "launch",
      requestKey: randomUUID(),
      payloadDigest: "9".repeat(64),
      taskRevision: 0,
      inputRevision: 1,
      inputDigest: existingIntent.inputDigest,
      inputSnapshot: existingIntent.inputSnapshot,
      settingsDigest: existingIntent.settingsDigest,
      settingsSnapshot: existingIntent.settingsSnapshot,
      basis: { kind: "manual", userId: owner.id },
      dueAt: new Date(),
    });

    const staleRes = await claimPOST(
      postReq(`/api/runs/${stale.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: stale.runId }) },
    );

    expect(staleRes.status).toBe(409);
    expect((await staleRes.json()).details?.reason).toBe(
      "launch_recovery_conflict",
    );

    // (c) Two concurrent Claims on same Failed run -> 1 wins 200, 1 gets 409 CONFLICT (never 23505)
    const race = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "same-run-race",
    });
    let txCalls = 0;
    let releaseFirst!: () => void;
    const gateFirst = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    dbRef.value = gatedDb(db, () => {
      txCalls += 1;
      if (txCalls === 1) return gateFirst;
      releaseFirst();

      return null;
    });

    const [sameA, sameB] = await Promise.all([
      claimPOST(postReq(`/api/runs/${race.runId}/rework-claim/claim`), {
        params: Promise.resolve({ runId: race.runId }),
      }),
      claimPOST(postReq(`/api/runs/${race.runId}/rework-claim/claim`), {
        params: Promise.resolve({ runId: race.runId }),
      }),
    ]);

    dbRef.value = db;
    expect([sameA.status, sameB.status].sort()).toEqual([200, 409]);

    // (d) Live lifecycle claim blocks Claim with 409 workspace_busy
    const busySeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "busy-claim",
    });

    await db
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "exportBranch",
        lifecycleOperationAttemptId: randomUUID(),
        lifecycleOperationExpectedRunStatus: "Failed",
        lifecycleOperationClaimedAt: new Date(),
        lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(workspaces.id, busySeed.workspaceId));

    const busyRes = await claimPOST(
      postReq(`/api/runs/${busySeed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: busySeed.runId }) },
    );

    expect(busyRes.status).toBe(409);
    expect((await busyRes.json()).details?.reason).toBe("workspace_busy");
  });

  it("T-FC10: Release restores Failed (+ scheduled_removal_at, settled intent, promoteNextPending, re-claimable) and Crashed (preserving Recover eligibility) and blocks when busy", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    // Failed claim -> busy release blocked -> clear busy -> Release restores Failed & settles intent
    const failedSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "release-failed",
      withLaunchIntent: true,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${failedSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: failedSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    await db
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "snapshotCommit",
        lifecycleOperationAttemptId: randomUUID(),
        lifecycleOperationExpectedRunStatus: "HumanWorking",
        lifecycleOperationClaimedAt: new Date(),
        lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(workspaces.id, failedSeed.workspaceId));

    const busyRelease = await releasePOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/release`),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    expect(busyRelease.status).toBe(409);
    expect((await busyRelease.json()).details?.reason).toBe("workspace_busy");

    await db
      .update(workspaces)
      .set({
        lifecycleOperationState: "none",
        lifecycleOperationName: null,
        lifecycleOperationAttemptId: null,
        lifecycleOperationExpectedRunStatus: null,
        lifecycleOperationClaimedAt: null,
        lifecycleOperationLeaseExpiresAt: null,
      })
      .where(eq(workspaces.id, failedSeed.workspaceId));

    const beforeRelease = Date.now();
    const relFailed = await releasePOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/release`),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    expect(relFailed.status).toBe(200);
    expect(await relFailed.json()).toEqual({ ok: true, runStatus: "Failed" });
    expect(promoteNextPendingSpy).toHaveBeenCalledTimes(1);

    const [wsAfter] = await db
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, failedSeed.workspaceId));

    expect(wsAfter.scheduledRemovalAt).toBeInstanceOf(Date);
    expect(wsAfter.scheduledRemovalAt.getTime()).toBeGreaterThan(beforeRelease);

    const [intentAfter] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, failedSeed.intentId!));

    expect(intentAfter.state).toBe("settled");
    expect(intentAfter.terminalOutcome).toBe("Failed");

    // Re-claiming the released Failed run succeeds cleanly.
    const reclaimRes = await claimPOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    expect(reclaimRes.status).toBe(200);

    // Crashed claim -> Release restores Crashed leaving open crashed attempt untouched so Recover still works
    const crashedSeed = await seedFlowRun({
      user: owner,
      status: "Crashed",
      slug: "release-crashed",
      anchorStatus: "Running",
      anchorEndedAt: null,
    });

    await db
      .update(nodeAttempts)
      .set({ acpSessionId: "acp-sess-1" })
      .where(eq(nodeAttempts.id, crashedSeed.attemptId));
    await db
      .update(schema.runSessions)
      .set({ acpSessionId: "acp-sess-1" })
      .where(eq(schema.runSessions.runId, crashedSeed.runId));

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${crashedSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: crashedSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const relCrashed = await releasePOST(
      postReq(`/api/runs/${crashedSeed.runId}/rework-claim/release`),
      { params: Promise.resolve({ runId: crashedSeed.runId }) },
    );

    expect(relCrashed.status).toBe(200);
    expect(await relCrashed.json()).toEqual({
      ok: true,
      runStatus: "Crashed",
    });

    const [stillOpen] = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, crashedSeed.attemptId));

    expect(stillOpen.status).toBe("Running");
    expect(stillOpen.endedAt).toBeNull();

    const [closedClaim] = await db
      .select()
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, crashedSeed.runId),
          eq(nodeAttempts.decision, CRASHED_REWORK_CLAIM_DECISION),
        ),
      )
      .orderBy(desc(nodeAttempts.attempt));

    expect(closedClaim?.endedAt).toBeInstanceOf(Date);

    // Standard Recover still sees the untouched crashed attempt and succeeds.
    const recovered = await resumeCrashedRun(crashedSeed.runId, {
      db,
      executionHosts: runtimeHost.hosts,
      runFlow: runFlowSpy,
    });

    expect(["resumed", "redispatched", "queued"]).toContain(recovered.state);
  });
});
