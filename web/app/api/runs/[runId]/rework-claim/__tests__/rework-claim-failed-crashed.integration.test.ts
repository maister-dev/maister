import type {
  TaskLaunchInputSnapshot,
  TaskLaunchSettingsSnapshot,
} from "@/lib/tasks/launch-types";

import { randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
let returnPOST: typeof import("../return/route").POST;
let releasePOST: typeof import("../release/route").POST;
let abandonPOST: typeof import("../../abandon/route").POST;
let takeoverReturnPOST: typeof import("../../takeover/return/route").POST;
let snapshotWorkbenchCommit: typeof import("@/lib/workbench-lifecycle/service").snapshotWorkbenchCommit;
let exportWorkbenchBranch: typeof import("@/lib/workbench-lifecycle/service").exportWorkbenchBranch;
let createWorkbenchHandoffBranch: typeof import("@/lib/workbench-lifecycle/service").createWorkbenchHandoffBranch;
let resumeCrashedRun: typeof import("@/lib/runs/recover").resumeCrashedRun;
let realRunFlow: typeof import("@/lib/flows/runner").runFlow;
let runReconcileSweep: typeof import("@/lib/reconcile").runReconcileSweep;
let runTakeoverReturnRecoverySweep: typeof import("@/lib/runs/resume-recovery").runTakeoverReturnRecoverySweep;
let getProjectObservatory: typeof import("@/lib/queries/observatory").getProjectObservatory;
let getRunDetail: typeof import("@/lib/queries/run").getRunDetail;
let getBoardData: typeof import("@/lib/queries/board").getBoardData;
let getWorkTable: typeof import("@/lib/queries/work-table").getWorkTable;
let reduceLedger: typeof import("@/lib/flows/context").reduceLedger;
let resolveArtifactContent: typeof import("@/lib/flows/graph/artifact-content").resolveArtifactContent;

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

async function seedUser(
  role: "admin" | "member" | "viewer" = "admin",
): Promise<{
  id: string;
  email: string;
  name: string;
  role: "admin" | "member" | "viewer";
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

  return { id, email, name, role };
}

function setSessionUser(user: {
  id: string;
  email: string;
  name: string;
  role?: "admin" | "member" | "viewer";
}) {
  sessionRef.value = {
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      role: user.role ?? "admin",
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
  extraUsers?: Array<{ id: string; role?: "maintainer" | "member" | "viewer" }>;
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
      preparingIntent as never,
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
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "100";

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
  returnPOST = (await import("../return/route")).POST;
  releasePOST = (await import("../release/route")).POST;
  abandonPOST = (await import("../../abandon/route")).POST;
  takeoverReturnPOST = (await import("../../takeover/return/route")).POST;
  const lifecycle = await import("@/lib/workbench-lifecycle/service");

  snapshotWorkbenchCommit = lifecycle.snapshotWorkbenchCommit;
  exportWorkbenchBranch = lifecycle.exportWorkbenchBranch;
  createWorkbenchHandoffBranch = lifecycle.createWorkbenchHandoffBranch;
  resumeCrashedRun = (await import("@/lib/runs/recover")).resumeCrashedRun;
  realRunFlow = (
    await vi.importActual<typeof import("@/lib/flows/runner")>(
      "@/lib/flows/runner",
    )
  ).runFlow;
  runReconcileSweep = (await import("@/lib/reconcile")).runReconcileSweep;
  runTakeoverReturnRecoverySweep = (await import("@/lib/runs/resume-recovery"))
    .runTakeoverReturnRecoverySweep;
  getProjectObservatory = (await import("@/lib/queries/observatory"))
    .getProjectObservatory;
  getRunDetail = (await import("@/lib/queries/run")).getRunDetail;
  getBoardData = (await import("@/lib/queries/board")).getBoardData;
  getWorkTable = (await import("@/lib/queries/work-table")).getWorkTable;
  reduceLedger = (await import("@/lib/flows/context")).reduceLedger;
  resolveArtifactContent = (await import("@/lib/flows/graph/artifact-content"))
    .resolveArtifactContent;
}, 180_000);

afterEach(async () => {
  dbRef.value = db;
  sessionRef.value = null;
  promoteNextPendingSpy.mockClear();
  runFlowSpy.mockClear();
  schedulerCalls.length = 0;
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "100";
  runtimeHost = await fakeExecutionHosts(db);
  fakeHost = runtimeHost.fake;
});

afterAll(async () => {
  delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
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

    let sameA!: Response;
    let sameB!: Response;

    try {
      [sameA, sameB] = await Promise.all([
        claimPOST(postReq(`/api/runs/${race.runId}/rework-claim/claim`), {
          params: Promise.resolve({ runId: race.runId }),
        }),
        claimPOST(postReq(`/api/runs/${race.runId}/rework-claim/claim`), {
          params: Promise.resolve({ runId: race.runId }),
        }),
      ]);
    } finally {
      releaseFirst();
      dbRef.value = db;
    }

    expect([sameA.status, sameB.status].sort()).toEqual([200, 409]);
    const loser = sameA.status === 409 ? sameA : sameB;

    expect((await loser.json()).code).toBe("CONFLICT");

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

describe("T-FC13..T-FC16 ADR-228 — Return orchestration, round-trips, mode matrix & produces", () => {
  it("T-FC13: real-Git published round-trip with summary -> steps.<node>.output, and terminal done no-gates direct Review settlement + evidence check", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    const seeded = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "ret-published",
      withBareRemote: true,
    });

    // Make worktree dirty before Claim (allowed).
    await writeFile(
      path.join(seeded.wt.worktreePath, "local-fix.txt"),
      "dirty before claim\n",
      "utf8",
    );

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${seeded.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: seeded.runId }) },
        )
      ).status,
    ).toBe(200);

    // Owner commits dirty change and publishes branch to bare origin.
    await snapshotWorkbenchCommit(seeded.runId, {
      commitMessage: "wip local fix",
    });
    const pub = await exportWorkbenchBranch(seeded.runId, {
      remote: "origin",
      snapshotDirty: false,
      commitMessage: null,
    });

    expect(pub.publishedBranch).toBeTruthy();

    // External developer clones origin, checks out published branch, commits & pushes.
    const extDir = await mkdtemp(path.join(tmpdir(), "rwc-ext-pub-"));

    tempDirs.push(extDir);
    await execFileAsync("git", ["clone", seeded.wt.bareRemote!, extDir]);
    await git(extDir, "config", "user.email", "dev@maister.local");
    await git(extDir, "config", "user.name", "External Dev");
    await git(extDir, "checkout", pub.publishedBranch);
    await writeFile(
      path.join(extDir, "ext-fix.txt"),
      "external push\n",
      "utf8",
    );
    await git(extDir, "add", "ext-fix.txt");
    await git(extDir, "commit", "-m", "external fix");
    await git(extDir, "push", "origin", pub.publishedBranch);
    const extSha = await git(extDir, "rev-parse", "HEAD");

    const retRes = await returnPOST(
      postReq(`/api/runs/${seeded.runId}/rework-claim/return`, {
        body: {
          mode: "complete_node",
          summary: "Fixed auth regression externally",
        },
      }),
      { params: Promise.resolve({ runId: seeded.runId }) },
    );

    expect(retRes.status).toBe(200);
    const retJson = await retRes.json();

    expect(retJson).toEqual({
      ok: true,
      runStatus: "Running",
      returnedCommitCount: 2,
      fastForwarded: true,
      originStatus: "Failed",
      returnMode: "complete_node",
      source: "published",
      reentryNodeId: "verify",
    });

    // Worktree fast-forwarded to external commit.
    expect(await git(seeded.wt.worktreePath, "rev-parse", "HEAD")).toBe(extSha);

    // Run moved to Running parked at downstream node `verify`, endedAt cleared.
    const [runAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, seeded.runId));

    expect(runAfter.status).toBe("Running");
    expect(runAfter.currentStepId).toBe("verify");
    expect(runAfter.endedAt).toBeNull();

    // Summary exposed as steps.implement.output via reduceLedger.
    const attempts = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.runId, seeded.runId));
    const reduced = reduceLedger(attempts as never, 65536);

    expect(reduced.implement?.output).toBe("Fixed auth regression externally");

    // Microtask dispatches runFlow with threaded db handle.
    await Promise.resolve();
    expect(runFlowSpy).toHaveBeenCalledWith(
      seeded.runId,
      expect.objectContaining({ db: expect.anything() }),
    );

    // Terminal `done` (no pre_finish.gates): assertEvidenceReady("review") refusal, then direct Review settlement.
    const terminalManifest = {
      schemaVersion: 1,
      name: "Terminal No-Gates Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          transitions: { success: "done" },
        },
      ],
    };
    const termSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "ret-terminal-done",
      manifest: terminalManifest,
    });

    // Seed a STALE requiredFor:["review"] artifact so assertEvidenceReady("review") blocks.
    await db.insert(schema.artifactInstances).values({
      id: `run:${termSeed.attemptId}:stale-req`,
      runId: termSeed.runId,
      nodeAttemptId: termSeed.attemptId,
      nodeId: "implement",
      attempt: 1,
      artifactDefId: "stale-req-doc",
      kind: "markdown_doc",
      producer: "runner",
      locator: { kind: "inline", text: "old" },
      validity: "stale",
      requiredFor: ["review"],
      visibility: "internal",
      retention: "run",
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${termSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: termSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    await writeFile(
      path.join(termSeed.wt.worktreePath, "done.txt"),
      "fixed\n",
      "utf8",
    );
    await git(termSeed.wt.worktreePath, "add", "done.txt");
    await git(termSeed.wt.worktreePath, "commit", "-m", "done fix");

    const blockedReview = await returnPOST(
      postReq(`/api/runs/${termSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", summary: "done" },
      }),
      { params: Promise.resolve({ runId: termSeed.runId }) },
    );

    expect(blockedReview.status).toBe(409);
    const [stillHumanWorking] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, termSeed.runId));

    expect(stillHumanWorking.status).toBe("HumanWorking");

    // Mark the stale required artifact current -> direct Review settlement succeeds and calls promoteNextPending.
    await db
      .update(schema.artifactInstances)
      .set({ validity: "current" })
      .where(
        eq(schema.artifactInstances.id, `run:${termSeed.attemptId}:stale-req`),
      );

    runFlowSpy.mockClear();
    promoteNextPendingSpy.mockClear();

    const directReview = await returnPOST(
      postReq(`/api/runs/${termSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", summary: "ready for review" },
      }),
      { params: Promise.resolve({ runId: termSeed.runId }) },
    );

    expect(directReview.status).toBe(200);
    expect(await directReview.json()).toEqual({
      ok: true,
      runStatus: "Review",
      returnedCommitCount: 1,
      fastForwarded: false,
      originStatus: "Failed",
      returnMode: "complete_node",
      source: "local",
      reentryNodeId: null,
    });

    const [reviewRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, termSeed.runId));

    expect(reviewRun.status).toBe("Review");
    expect(reviewRun.currentStepId).toBeNull();
    expect(reviewRun.reviewEnteredAt).toBeInstanceOf(Date);
    expect(reviewRun.endedAt).toBeInstanceOf(Date);
    const [reviewWh] = await db
      .select()
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.runId, termSeed.runId),
          eq(webhookEvents.type, "run.review"),
        ),
      );

    expect(reviewWh).toBeDefined();
    expect(promoteNextPendingSpy).toHaveBeenCalledTimes(1);
    await Promise.resolve();
    expect(runFlowSpy).not.toHaveBeenCalled();
  });

  it("T-FC14: real-Git handoff branch round-trip on Crashed discard-only run + diverged handoff PRECONDITION leaves state untouched", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    const crashed = await seedFlowRun({
      user: owner,
      status: "Crashed",
      slug: "ret-handoff-ok",
      anchorStatus: "Running",
      anchorEndedAt: null,
      withBareRemote: true,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${crashed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: crashed.runId }) },
        )
      ).status,
    ).toBe(200);

    const handoffBranch = `maister/handoff/${crashed.runId.slice(0, 8)}`;

    await createWorkbenchHandoffBranch(crashed.runId, {
      remote: "origin",
      handoffBranch,
    });

    // External push to handoff branch
    const extDir = await mkdtemp(path.join(tmpdir(), "rwc-ext-ho-"));

    tempDirs.push(extDir);
    await execFileAsync("git", ["clone", crashed.wt.bareRemote!, extDir]);
    await git(extDir, "config", "user.email", "dev@maister.local");
    await git(extDir, "config", "user.name", "External Dev");
    await git(extDir, "checkout", handoffBranch);
    await writeFile(path.join(extDir, "handoff-fix.txt"), "handoff\n", "utf8");
    await git(extDir, "add", "handoff-fix.txt");
    await git(extDir, "commit", "-m", "handoff fix");
    await git(extDir, "push", "origin", handoffBranch);
    const handoffSha = await git(extDir, "rev-parse", "HEAD");

    const retRes = await returnPOST(
      postReq(`/api/runs/${crashed.runId}/rework-claim/return`, {
        body: {
          source: { kind: "handoff" },
          summary: "Fixed via handoff branch",
        },
      }),
      { params: Promise.resolve({ runId: crashed.runId }) },
    );

    expect(retRes.status).toBe(200);
    expect(await retRes.json()).toEqual({
      ok: true,
      runStatus: "Running",
      returnedCommitCount: 1,
      fastForwarded: true,
      originStatus: "Crashed",
      returnMode: "complete_node",
      source: "handoff",
      reentryNodeId: "verify",
    });

    expect(await git(crashed.wt.worktreePath, "rev-parse", "HEAD")).toBe(
      handoffSha,
    );

    // The previously open crashed Running attempt was closed as Failed.
    const [closedCrashed] = await db
      .select()
      .from(nodeAttempts)
      .where(eq(nodeAttempts.id, crashed.attemptId));

    expect(closedCrashed.status).toBe("Failed");
    expect(closedCrashed.endedAt).toBeInstanceOf(Date);

    // Diverged handoff branch refuses PRECONDITION with SHAs/counts/instructions & zero mutation.
    const divSeed = await seedFlowRun({
      user: owner,
      status: "Crashed",
      slug: "ret-handoff-div",
      anchorStatus: "Running",
      anchorEndedAt: null,
      withBareRemote: true,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${divSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: divSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const divBranch = `maister/handoff/${divSeed.runId.slice(0, 8)}`;

    await createWorkbenchHandoffBranch(divSeed.runId, {
      remote: "origin",
      handoffBranch: divBranch,
    });

    // Local commit on worktree
    await writeFile(
      path.join(divSeed.wt.worktreePath, "local-div.txt"),
      "local\n",
      "utf8",
    );
    await git(divSeed.wt.worktreePath, "add", "local-div.txt");
    await git(divSeed.wt.worktreePath, "commit", "-m", "local diverge");
    const localHead = await git(divSeed.wt.worktreePath, "rev-parse", "HEAD");

    // Divergent commit pushed externally to handoff branch
    const extDivDir = await mkdtemp(path.join(tmpdir(), "rwc-ext-div-"));

    tempDirs.push(extDivDir);
    await execFileAsync("git", ["clone", divSeed.wt.bareRemote!, extDivDir]);
    await git(extDivDir, "config", "user.email", "dev@maister.local");
    await git(extDivDir, "config", "user.name", "External Dev");
    await git(extDivDir, "checkout", divBranch);
    await writeFile(path.join(extDivDir, "remote-div.txt"), "remote\n", "utf8");
    await git(extDivDir, "add", "remote-div.txt");
    await git(extDivDir, "commit", "-m", "remote diverge");
    await git(extDivDir, "push", "origin", divBranch);
    const remoteHead = await git(extDivDir, "rev-parse", "HEAD");

    const divRes = await returnPOST(
      postReq(`/api/runs/${divSeed.runId}/rework-claim/return`, {
        body: { source: { kind: "handoff" } },
      }),
      { params: Promise.resolve({ runId: divSeed.runId }) },
    );

    expect(divRes.status).toBe(409);
    const divJson = await divRes.json();

    expect(divJson.code).toBe("PRECONDITION");
    expect(divJson.details).toMatchObject({
      localSha: localHead,
      remoteSha: remoteHead,
      aheadBy: 1,
      behindBy: 1,
      instructions: expect.arrayContaining([
        expect.stringContaining(`origin/${divBranch}`),
      ]),
    });

    // Worktree HEAD, run status, and open crashed attempt remain untouched.
    expect(await git(divSeed.wt.worktreePath, "rev-parse", "HEAD")).toBe(
      localHead,
    );
    const [divRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, divSeed.runId));

    expect(divRun.status).toBe("HumanWorking");
  });

  it("T-FC15: dirty worktree refusal, zero-commit confirmation + allowEmptyCommits retry, Review 0-commit refusal, and Phase 2b rollback -> 503", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    const failedSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "ret-dirty-zero",
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${failedSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: failedSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    // 1. Dirty worktree -> 409 CONFLICT dirty_worktree
    await writeFile(
      path.join(failedSeed.wt.worktreePath, "uncommitted.txt"),
      "dirty\n",
      "utf8",
    );

    const dirtyRes = await returnPOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/return`, {
        body: {},
      }),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    expect(dirtyRes.status).toBe(409);
    const dirtyJson = await dirtyRes.json();

    expect(dirtyJson.code).toBe("CONFLICT");
    expect(dirtyJson.details?.reason).toBe("dirty_worktree");

    // Clean the untracked file so worktree is clean with 0 new commits.
    await rm(path.join(failedSeed.wt.worktreePath, "uncommitted.txt"));

    // 2. Zero commits past claim_head_sha without allowEmptyCommits -> 409 CONFLICT empty_commits_confirmation_required
    const zeroRes = await returnPOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/return`, {
        body: {},
      }),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    expect(zeroRes.status).toBe(409);
    const zeroJson = await zeroRes.json();

    expect(zeroJson.code).toBe("CONFLICT");
    expect(zeroJson.details).toMatchObject({
      reason: "empty_commits_confirmation_required",
      claimHeadSha: failedSeed.wt.headSha,
      operatorCommitCount: 0,
    });

    // 3. Phase 2b tx failure -> 503 EXECUTOR_UNAVAILABLE leaving run HumanWorking
    let txCalls = 0;

    dbRef.value = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: any[]) => {
            txCalls += 1;
            if (txCalls === 2) {
              throw new Error("simulated postgres serialization outage");
            }

            return (target as any).transaction(...args);
          };
        }

        return Reflect.get(target, prop, receiver);
      },
    });

    const failTxRes = await returnPOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/return`, {
        body: { allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    dbRef.value = db;
    expect(failTxRes.status).toBe(503);
    expect((await failTxRes.json()).code).toBe("EXECUTOR_UNAVAILABLE");

    const [stillHW] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, failedSeed.runId));

    expect(stillHW.status).toBe("HumanWorking");

    // 4. Retry with allowEmptyCommits: true succeeds!
    const okEmptyRes = await returnPOST(
      postReq(`/api/runs/${failedSeed.runId}/rework-claim/return`, {
        body: { allowEmptyCommits: true, mode: "restart_node" },
      }),
      { params: Promise.resolve({ runId: failedSeed.runId }) },
    );

    expect(okEmptyRes.status).toBe(200);
    expect(await okEmptyRes.json()).toMatchObject({
      ok: true,
      runStatus: "Running",
      returnedCommitCount: 0,
      returnMode: "restart_node",
      reentryNodeId: "implement",
    });

    // 5. Review claim still strictly refuses 0 commits and rejects mode/allowEmptyCommits with 400 CONFIG.
    const reviewManifest = {
      schemaVersion: 1,
      name: "Review Zero-Commit Fixture",
      compat: { engine_min: "3.0.0" },
      reentry: "verify",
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
    const revSeed = await seedFlowRun({
      user: owner,
      status: "Review",
      slug: "ret-review-zero",
      anchorNodeId: "verify",
      anchorNodeType: "check",
      anchorStatus: "Succeeded",
      manifest: reviewManifest,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${revSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: revSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const revBadBody = await returnPOST(
      postReq(`/api/runs/${revSeed.runId}/rework-claim/return`, {
        body: { allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: revSeed.runId }) },
    );

    expect(revBadBody.status).toBe(400);
    expect((await revBadBody.json()).code).toBe("CONFIG");

    const revZero = await returnPOST(
      postReq(`/api/runs/${revSeed.runId}/rework-claim/return`, { body: {} }),
      { params: Promise.resolve({ runId: revSeed.runId }) },
    );

    expect(revZero.status).toBe(409);
    expect((await revZero.json()).code).toBe("CONFLICT");
  });

  it("T-FC16: mode matrix (cli/check, output.result.required, decide.from output.*), worktree file output.produces capture + resolveArtifactContent, and enriched run.rework_returned", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    // 1. check node refuses complete_node and succeeds restart_node without checkpoint rewind.
    const checkSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "ret-check-mode",
      anchorNodeId: "verify",
      anchorNodeType: "check",
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${checkSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: checkSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    await writeFile(
      path.join(checkSeed.wt.worktreePath, "check-fix.txt"),
      "fix\n",
      "utf8",
    );
    await git(checkSeed.wt.worktreePath, "add", "check-fix.txt");
    await git(checkSeed.wt.worktreePath, "commit", "-m", "check fix");
    const checkFixSha = await git(
      checkSeed.wt.worktreePath,
      "rev-parse",
      "HEAD",
    );

    const badCheckMode = await returnPOST(
      postReq(`/api/runs/${checkSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node" },
      }),
      { params: Promise.resolve({ runId: checkSeed.runId }) },
    );

    expect(badCheckMode.status).toBe(409);
    expect((await badCheckMode.json()).details?.reason).toBe(
      "complete_node_unsupported_for_node_type",
    );

    const okCheckMode = await returnPOST(
      postReq(`/api/runs/${checkSeed.runId}/rework-claim/return`, {
        body: {},
      }),
      { params: Promise.resolve({ runId: checkSeed.runId }) },
    );

    expect(okCheckMode.status).toBe(200);
    expect(await okCheckMode.json()).toMatchObject({
      ok: true,
      runStatus: "Running",
      returnMode: "restart_node",
      reentryNodeId: "verify",
    });
    // No checkpoint rewind: HEAD is still the operator's fix commit.
    expect(await git(checkSeed.wt.worktreePath, "rev-parse", "HEAD")).toBe(
      checkFixSha,
    );

    // 2. ai_coding with output.result.required refuses complete_node and succeeds restart_node.
    const structuredManifest = {
      schemaVersion: 1,
      name: "Structured Output Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          output: {
            result: {
              required: true,
              schema: "schemas/result.json",
            },
          },
          transitions: { success: "done" },
        },
      ],
    };
    const structSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "ret-struct-out",
      manifest: structuredManifest,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${structSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: structSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const badStruct = await returnPOST(
      postReq(`/api/runs/${structSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: structSeed.runId }) },
    );

    expect(badStruct.status).toBe(409);
    expect((await badStruct.json()).details?.reason).toBe(
      "complete_node_requires_structured_output",
    );

    const okStructRestart = await returnPOST(
      postReq(`/api/runs/${structSeed.runId}/rework-claim/return`, {
        body: { mode: "restart_node", allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: structSeed.runId }) },
    );

    expect(okStructRestart.status).toBe(200);

    // 3. ai_coding with decide.from: "output.*" refuses complete_node and succeeds restart_node.
    const decideManifest = {
      schemaVersion: 1,
      name: "Decide Output Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          output: {
            result: {
              schema: "schemas/verdict.json",
              required: false,
            },
          },
          decide: {
            from: "output.verdict",
          },
          transitions: { pass: "done", fail: "done" },
        },
      ],
    };
    const decideSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "ret-decide-out",
      manifest: decideManifest,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${decideSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: decideSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const badDecide = await returnPOST(
      postReq(`/api/runs/${decideSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: decideSeed.runId }) },
    );

    expect(badDecide.status).toBe(409);
    expect((await badDecide.json()).details?.reason).toBe(
      "complete_node_requires_decide_output",
    );

    const okDecideRestart = await returnPOST(
      postReq(`/api/runs/${decideSeed.runId}/rework-claim/return`, {
        body: { mode: "restart_node", allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: decideSeed.runId }) },
    );

    expect(okDecideRestart.status).toBe(200);

    // 4. Worktree file output.produces: missing refuses, present stages & resolves via resolveArtifactContent,
    // and run.rework_returned carries { originStatus, returnMode, source }.
    const producesManifest = {
      schemaVersion: 1,
      name: "File Produces Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          output: {
            produces: [
              {
                id: "fix_report",
                kind: "generic_file",
                path: "reports/fix.md",
                requiredFor: ["review"],
              },
            ],
          },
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
    const prodSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "ret-produces",
      manifest: producesManifest,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${prodSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: prodSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const missingProdRes = await returnPOST(
      postReq(`/api/runs/${prodSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: prodSeed.runId }) },
    );

    expect(missingProdRes.status).toBe(409);
    const missingProdJson = await missingProdRes.json();

    expect(missingProdJson.code).toBe("PRECONDITION");
    expect(missingProdJson.details).toEqual({
      reason: "missing_produced_file",
      artifactId: "fix_report",
      path: "reports/fix.md",
    });

    // Write and commit the produced file in worktree, then Return.
    const reportBody = "# Human fix report\nAll checks verified.\n";

    await mkdir(path.join(prodSeed.wt.worktreePath, "reports"), {
      recursive: true,
    });
    await writeFile(
      path.join(prodSeed.wt.worktreePath, "reports/fix.md"),
      reportBody,
      "utf8",
    );
    await git(prodSeed.wt.worktreePath, "add", "reports/fix.md");
    await git(prodSeed.wt.worktreePath, "commit", "-m", "add fix report");

    const okProdRes = await returnPOST(
      postReq(`/api/runs/${prodSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", summary: "Added fix report" },
      }),
      { params: Promise.resolve({ runId: prodSeed.runId }) },
    );

    expect(okProdRes.status).toBe(200);

    // Current artifact recorded & readable via resolveArtifactContent.
    const [artRow] = await db
      .select()
      .from(schema.artifactInstances)
      .where(
        and(
          eq(schema.artifactInstances.runId, prodSeed.runId),
          eq(schema.artifactInstances.artifactDefId, "fix_report"),
          eq(schema.artifactInstances.validity, "current"),
        ),
      );

    expect(artRow).toBeTruthy();

    const [projRow] = await db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, prodSeed.projectId));

    const resolvedContent = await resolveArtifactContent(artRow as any, {
      runtimeRoot: process.env.MAISTER_RUNTIME_ROOT!,
      projectSlug: projRow.slug,
      runId: prodSeed.runId,
      worktreePath: prodSeed.wt.worktreePath,
      db,
    });

    expect(resolvedContent.kind).toBe("text");
    expect(resolvedContent.kind === "text" ? resolvedContent.text : null).toBe(
      reportBody,
    );

    // Enriched run.rework_returned domain event & webhook payload.
    const [domEv] = await db
      .select()
      .from(domainEvents)
      .where(
        and(
          eq(domainEvents.runId, prodSeed.runId),
          eq(domainEvents.kind, "run.rework_returned"),
        ),
      );
    const [whEv] = await db
      .select()
      .from(webhookEvents)
      .where(
        and(
          eq(webhookEvents.runId, prodSeed.runId),
          eq(webhookEvents.type, "run.rework_returned"),
        ),
      );

    expect(domEv.payload).toMatchObject({
      originStatus: "Failed",
      returnMode: "complete_node",
      source: "local",
      reentryNodeId: "verify",
    });
    expect(whEv.data).toMatchObject({
      originStatus: "Failed",
      returnMode: "complete_node",
      source: "local",
      reentryNodeId: "verify",
    });
  });
});

describe("T-FC17..T-FC19 ADR-228 — Gates-only complete_node, maxLoops rescue & crash recovery sweep", () => {
  it("T-FC17: complete_node with pre_finish.gates runs gates with ZERO ACP spawns and ZERO .claude/settings.local.json writes; failing gate enables iterative Claim->Fix->Return", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    const gatesManifest = {
      schemaVersion: 1,
      name: "Gates-Only Complete Node Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          pre_finish: {
            gates: [
              {
                id: "clean-and-fixed",
                kind: "command_check",
                command:
                  'test -z "$(git status --porcelain)" && test -f fixed.txt',
                mode: "blocking",
              },
              {
                id: "no-forbidden",
                kind: "artifact_required",
                must_not_touch: "restrictions",
                mode: "blocking",
              },
            ],
          },
          transitions: { success: "done" },
        },
      ],
    };

    const seeded = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "gates-only-complete",
      manifest: gatesManifest,
    });

    // Pass 1: Claim -> commit WITHOUT fixed.txt -> Return complete_node -> realRunFlow fails blocking gate back to Failed.
    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${seeded.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: seeded.runId }) },
        )
      ).status,
    ).toBe(200);

    await writeFile(
      path.join(seeded.wt.worktreePath, "partial.txt"),
      "not yet fixed\n",
      "utf8",
    );
    await git(seeded.wt.worktreePath, "add", "partial.txt");
    await git(seeded.wt.worktreePath, "commit", "-m", "partial attempt");

    const ret1 = await returnPOST(
      postReq(`/api/runs/${seeded.runId}/rework-claim/return`, {
        body: { mode: "complete_node", summary: "first try" },
      }),
      { params: Promise.resolve({ runId: seeded.runId }) },
    );

    expect(ret1.status).toBe(200);
    expect(await ret1.json()).toMatchObject({
      ok: true,
      runStatus: "Running",
      returnMode: "complete_node",
      reentryNodeId: "implement",
    });

    await realRunFlow(seeded.runId, {
      db,
      runtimeRoot: process.env.MAISTER_RUNTIME_ROOT!,
      executionHosts: runtimeHost.hosts,
    });

    // ZERO ACP session.create / session.prompt commands and ZERO .claude/settings.local.json writes!
    const cmdsAfterPass1 = await db
      .select()
      .from(schema.executionCommands)
      .where(eq(schema.executionCommands.runId, seeded.runId));

    expect(
      cmdsAfterPass1.filter(
        (c: any) => c.kind === "session.create" || c.kind === "session.prompt",
      ),
    ).toHaveLength(0);
    await expect(
      access(
        path.join(seeded.wt.worktreePath, ".claude", "settings.local.json"),
      ),
    ).rejects.toThrow();

    // Blocking gate failed -> run back to Failed.
    const [runAfterPass1] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, seeded.runId));

    expect(runAfterPass1.status).toBe("Failed");

    // Pass 2: Iterative Claim -> add fixed.txt -> Return complete_node -> realRunFlow passes gates -> Review!
    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${seeded.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: seeded.runId }) },
        )
      ).status,
    ).toBe(200);

    await writeFile(
      path.join(seeded.wt.worktreePath, "fixed.txt"),
      "all fixed\n",
      "utf8",
    );
    await git(seeded.wt.worktreePath, "add", "fixed.txt");
    await git(seeded.wt.worktreePath, "commit", "-m", "real fix");

    const ret2 = await returnPOST(
      postReq(`/api/runs/${seeded.runId}/rework-claim/return`, {
        body: { mode: "complete_node", summary: "second try fixed" },
      }),
      { params: Promise.resolve({ runId: seeded.runId }) },
    );

    expect(ret2.status).toBe(200);

    await realRunFlow(seeded.runId, {
      db,
      runtimeRoot: process.env.MAISTER_RUNTIME_ROOT!,
      executionHosts: runtimeHost.hosts,
    });

    const cmdsAfterPass2 = await db
      .select()
      .from(schema.executionCommands)
      .where(eq(schema.executionCommands.runId, seeded.runId));

    expect(
      cmdsAfterPass2.filter(
        (c: any) => c.kind === "session.create" || c.kind === "session.prompt",
      ),
    ).toHaveLength(0);
    await expect(
      access(
        path.join(seeded.wt.worktreePath, ".claude", "settings.local.json"),
      ),
    ).rejects.toThrow();

    const [runAfterPass2] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, seeded.runId));

    expect(runAfterPass2.status).toBe("Review");
  });

  it("T-FC18: rescues rework.maxLoops exhaustion via both complete_node and restart_node, preserves reworkBaseline, and Observatory excludes human rework", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    const maxLoopsManifest = {
      schemaVersion: 1,
      name: "MaxLoops Exhaustion Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          rework: {
            maxLoops: 1,
            allowedTargets: ["implement"],
            workspacePolicies: ["keep"],
          },
          pre_finish: {
            gates: [
              {
                id: "clean-check",
                kind: "command_check",
                command: "test -f rescued.txt",
                mode: "blocking",
              },
            ],
          },
          transitions: { success: "verify" },
        },
        {
          id: "verify",
          type: "check",
          action: { command: "test -f verified.txt" },
          rework: {
            maxLoops: 1,
            allowedTargets: ["verify"],
            workspacePolicies: ["keep"],
          },
          transitions: { success: "done" },
        },
      ],
    };

    // 1. Exhausted `implement` (attempt 1 & 2 failed, maxLoops = 1, reworkBaseline = 1 on attempt 2 -> rescue via complete_node).
    const completeSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "maxloops-complete",
      manifest: maxLoopsManifest,
    });

    // Add a second failed attempt with reworkBaseline = 1 to simulate exhausted loop with non-zero baseline.
    await db.insert(nodeAttempts).values({
      id: randomUUID(),
      runId: completeSeed.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 2,
      status: "Failed",
      reworkBaseline: 1,
      endedAt: new Date(),
    });
    await db.insert(nodeAttempts).values({
      id: randomUUID(),
      runId: completeSeed.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 3,
      status: "Failed",
      reworkBaseline: 1,
      endedAt: new Date(),
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${completeSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: completeSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    // Claim row preserved reworkBaseline = 1!
    const [claimRow] = await db
      .select()
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, completeSeed.runId),
          eq(nodeAttempts.decision, FAILED_REWORK_CLAIM_DECISION),
        ),
      );

    expect(claimRow.reworkBaseline).toBe(1);

    await writeFile(
      path.join(completeSeed.wt.worktreePath, "rescued.txt"),
      "ok\n",
      "utf8",
    );
    await writeFile(
      path.join(completeSeed.wt.worktreePath, "verified.txt"),
      "ok\n",
      "utf8",
    );
    await git(
      completeSeed.wt.worktreePath,
      "add",
      "rescued.txt",
      "verified.txt",
    );
    await git(completeSeed.wt.worktreePath, "commit", "-m", "rescue complete");

    expect(
      (
        await returnPOST(
          postReq(`/api/runs/${completeSeed.runId}/rework-claim/return`, {
            body: { mode: "complete_node", summary: "rescued" },
          }),
          { params: Promise.resolve({ runId: completeSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    await realRunFlow(completeSeed.runId, {
      db,
      runtimeRoot: process.env.MAISTER_RUNTIME_ROOT!,
      executionHosts: runtimeHost.hosts,
    });

    const [completeAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, completeSeed.runId));

    expect(completeAfter.status).toBe("Review");

    // Observatory auto-correction metrics on `implement`: only the 2 automated failed retries (attempts 2 & 3 -> 1 rework/retry on baseline, NOT counting the human claim row or human_rework gates attempt).
    const obs = await getProjectObservatory(
      completeSeed.projectId,
      {},
      db as any,
    );
    const implObs = obs.nodes.find((n) => n.nodeId === "implement");

    expect(implObs).toBeDefined();
    // 3 automated attempts (attempts 1,2,3) -> retryCount = 5 - 1 - 2(nonCorrections) = 2;
    // claim row (attempt 4) + human_rework gates attempt (attempt 5) MUST NOT inflate retryCount or reworkCount!
    expect(implObs!.retryCount).toBe(2);
    expect(implObs!.reworkCount).toBe(0);

    // 2. Exhausted `verify` (check node, maxLoops = 1, 2 failed attempts -> rescue via restart_node).
    const restartSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "maxloops-restart",
      anchorNodeId: "verify",
      anchorNodeType: "check",
      manifest: maxLoopsManifest,
    });

    await db.insert(nodeAttempts).values({
      id: randomUUID(),
      runId: restartSeed.runId,
      nodeId: "verify",
      nodeType: "check",
      attempt: 2,
      status: "Failed",
      endedAt: new Date(),
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${restartSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: restartSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    await writeFile(
      path.join(restartSeed.wt.worktreePath, "verified.txt"),
      "ok\n",
      "utf8",
    );
    await git(restartSeed.wt.worktreePath, "add", "verified.txt");
    await git(restartSeed.wt.worktreePath, "commit", "-m", "fix verify");

    expect(
      (
        await returnPOST(
          postReq(`/api/runs/${restartSeed.runId}/rework-claim/return`, {
            body: { mode: "restart_node" },
          }),
          { params: Promise.resolve({ runId: restartSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    await realRunFlow(restartSeed.runId, {
      db,
      runtimeRoot: process.env.MAISTER_RUNTIME_ROOT!,
      executionHosts: runtimeHost.hosts,
    });

    const [restartAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, restartSeed.runId));

    expect(restartAfter.status).toBe("Review");
  });

  it("T-FC19: runTakeoverReturnRecoverySweep recovers S2 (restart_node / no-gates), S3 (gates-only complete_node), and ignores multi-hop progressed runs", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    // S2: Failed restart_node stranded with ZERO stale gates.
    const s2Seed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "sweep-s2",
      anchorNodeId: "verify",
      anchorNodeType: "check",
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${s2Seed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: s2Seed.runId }) },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await returnPOST(
          postReq(`/api/runs/${s2Seed.runId}/rework-claim/return`, {
            body: { mode: "restart_node", allowEmptyCommits: true },
          }),
          { params: Promise.resolve({ runId: s2Seed.runId }) },
        )
      ).status,
    ).toBe(200);

    // S3: Failed complete_node WITH pre_finish.gates stranded before runFlow.
    const s3Manifest = {
      schemaVersion: 1,
      name: "Sweep S3 Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          pre_finish: {
            gates: [
              {
                id: "marker-check",
                kind: "command_check",
                command: "test -f s3-ok.txt",
                mode: "blocking",
              },
            ],
          },
          transitions: { success: "done" },
        },
      ],
    };
    const s3Seed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "sweep-s3",
      manifest: s3Manifest,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${s3Seed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: s3Seed.runId }) },
        )
      ).status,
    ).toBe(200);
    await writeFile(
      path.join(s3Seed.wt.worktreePath, "s3-ok.txt"),
      "ok\n",
      "utf8",
    );
    await git(s3Seed.wt.worktreePath, "add", "s3-ok.txt");
    await git(s3Seed.wt.worktreePath, "commit", "-m", "s3 fix");
    expect(
      (
        await returnPOST(
          postReq(`/api/runs/${s3Seed.runId}/rework-claim/return`, {
            body: { mode: "complete_node", summary: "s3 ready" },
          }),
          { params: Promise.resolve({ runId: s3Seed.runId }) },
        )
      ).status,
    ).toBe(200);

    // Negative multi-hop case: returned run that ALREADY ran a post-return non-takeover attempt on `implement` and advanced to `verify`.
    const multiHopSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "sweep-multihop-neg",
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${multiHopSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: multiHopSeed.runId }) },
        )
      ).status,
    ).toBe(200);
    expect(
      (
        await returnPOST(
          postReq(`/api/runs/${multiHopSeed.runId}/rework-claim/return`, {
            body: { mode: "restart_node", allowEmptyCommits: true },
          }),
          { params: Promise.resolve({ runId: multiHopSeed.runId }) },
        )
      ).status,
    ).toBe(200);
    // Simulate post-return execution on `implement` completed and graph advanced to `verify` (with no attempt on `verify` yet).
    await db.insert(nodeAttempts).values({
      id: randomUUID(),
      runId: multiHopSeed.runId,
      nodeId: "implement",
      nodeType: "ai_coding",
      attempt: 3,
      status: "Succeeded",
      ownerUserId: null,
      endedAt: new Date(),
    });
    await db
      .update(runs)
      .set({ currentStepId: "verify" })
      .where(eq(runs.id, multiHopSeed.runId));

    const dispatched: string[] = [];

    await runTakeoverReturnRecoverySweep({
      db,
      runFlow: async (runId) => {
        dispatched.push(runId);
        if (runId === s3Seed.runId) {
          await realRunFlow(runId, {
            db,
            runtimeRoot: process.env.MAISTER_RUNTIME_ROOT!,
            executionHosts: runtimeHost.hosts,
          });
        }
      },
    });

    expect(dispatched).toContain(s2Seed.runId);
    expect(dispatched).toContain(s3Seed.runId);
    expect(dispatched).not.toContain(multiHopSeed.runId);

    // S3 executed gates without spawning any ACP session and reached Review!
    const [s3After] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, s3Seed.runId));

    expect(s3After.status).toBe("Review");
    const s3Cmds = await db
      .select()
      .from(schema.executionCommands)
      .where(eq(schema.executionCommands.runId, s3Seed.runId));

    expect(
      s3Cmds.filter(
        (c: any) => c.kind === "session.create" || c.kind === "session.prompt",
      ),
    ).toHaveLength(0);
  });
});

describe("T-FC21 ADR-228 — Server read models (getRunDetail continuation, board, work-table)", () => {
  it("T-FC21: getRunDetail projects Failed/Crashed continuation DTO (eligibility, preflight, handoffSource) and board/work-table show non-human-anchored HumanWorking owner", async () => {
    const owner = await seedUser();

    setSessionUser(owner);

    // 1. Eligible Failed ai_coding run -> reworkClaimAvailable = true, complete_node default.
    const failedSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "dto-failed-ok",
      withBareRemote: true,
    });

    const beforeClaim = await getRunDetail(failedSeed.runId);

    expect(beforeClaim).not.toBeNull();
    expect(beforeClaim!.continuation).toMatchObject({
      claim: null,
      reworkClaimAvailable: true,
      disabledReason: null,
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      allowedReturnModes: ["complete_node", "restart_node"],
      defaultReturnMode: "complete_node",
      completeNodeDisabledReason: null,
      publishedSource: null,
      handoffSource: null,
    });

    // 2. Claim -> create handoff branch -> getRunDetail exposes claim + handoffSource;
    // board & work-table expose the real owner for this non-human-anchored HumanWorking run!
    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${failedSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: failedSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const handoffBranch = `maister/handoff/${failedSeed.runId.slice(0, 8)}`;

    await createWorkbenchHandoffBranch(failedSeed.runId, {
      remote: "origin",
      handoffBranch,
    });

    const afterHandoff = await getRunDetail(failedSeed.runId);

    expect(afterHandoff!.continuation).toMatchObject({
      claim: expect.objectContaining({
        ownerUserId: owner.id,
        anchorNodeId: "implement",
        originStatus: "Failed",
        anchorNodeType: "ai_coding",
      }),
      reworkClaimAvailable: false,
      originStatus: "Failed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      handoffSource: { remote: "origin", branch: handoffBranch },
    });

    const board = await getBoardData(failedSeed.projectId);
    const boardCard = Object.values(board.columns)
      .flatMap((c) => c.flight)
      .find((card) => card.taskId === failedSeed.taskId);

    expect(boardCard?.owner).toBe(owner.name);
    expect(boardCard?.agent).toBe("dev");

    const workTable = await getWorkTable({ id: owner.id, role: "admin" });
    const wtRow = workTable.rows.find((r) => r.taskId === failedSeed.taskId);

    expect(wtRow?.waitingOn).toMatchObject({
      kind: "you",
      name: owner.name,
    });

    // 3. Crashed discard-only run with output.result.required -> reworkClaimAvailable = true,
    // completeNodeDisabledReason = "complete_node_requires_structured_output", defaultReturnMode = "restart_node".
    const structCrashed = await seedFlowRun({
      user: owner,
      status: "Crashed",
      slug: "dto-crashed-struct",
      anchorStatus: "Running",
      anchorEndedAt: null,
      manifest: {
        schemaVersion: 1,
        name: "DTO Struct Crashed",
        compat: { engine_min: "3.0.0" },
        nodes: [
          {
            id: "implement",
            type: "ai_coding",
            action: { prompt: "/impl" },
            output: {
              result: { required: true, schema: "schemas/res.json" },
            },
            transitions: { success: "done" },
          },
        ],
      },
    });

    const crashedDetail = await getRunDetail(structCrashed.runId);

    expect(crashedDetail!.continuation).toMatchObject({
      reworkClaimAvailable: true,
      originStatus: "Crashed",
      anchorNodeId: "implement",
      anchorNodeType: "ai_coding",
      allowedReturnModes: ["restart_node"],
      defaultReturnMode: "restart_node",
      completeNodeDisabledReason: "complete_node_requires_structured_output",
    });

    // 4. Ineligible Failed run (judge anchor) -> reworkClaimAvailable = false + disabledReason.
    const judgeSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "dto-judge-ineligible",
      anchorNodeId: "review_judge",
      anchorNodeType: "judge",
      manifest: {
        schemaVersion: 1,
        name: "DTO Judge Ineligible",
        compat: { engine_min: "3.0.0" },
        nodes: [
          {
            id: "review_judge",
            type: "judge",
            action: { prompt: "/judge" },
            transitions: { success: "done" },
          },
        ],
      },
    });

    const judgeDetail = await getRunDetail(judgeSeed.runId);

    expect(judgeDetail!.continuation.reworkClaimAvailable).toBe(false);
    expect(judgeDetail!.continuation.disabledReason).toBeTruthy();
  });
});

describe("T-FC22 ADR-228 — Adversarial review remediation regressions", () => {
  it("T-FC22a: enforces authz (401 unauth, 403 viewer, authz BEFORE malformed JSON parse on /return) and 409 PRECONDITION workspace_host_owned on HTTP claim", async () => {
    const owner = await seedUser("admin");
    const viewer = await seedUser("viewer");

    const seed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "authz-wire",
      extraUsers: [{ id: viewer.id, role: "viewer" }],
    });

    // 1. Unauthenticated -> 401
    sessionRef.value = null;
    const unauthClaim = await claimPOST(
      postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: seed.runId }) },
    );

    expect(unauthClaim.status).toBe(401);

    // 2. Viewer lacking recoverRun -> 403 on claim
    setSessionUser(viewer);
    const viewerClaim = await claimPOST(
      postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: seed.runId }) },
    );

    expect(viewerClaim.status).toBe(403);

    // 3. Viewer sending malformed JSON to /return -> 403 UNAUTHORIZED (authz BEFORE JSON parse, never 400 CONFIG)
    const malformedReq = new NextRequest(
      `http://localhost/api/runs/${seed.runId}/rework-claim/return`,
      {
        method: "POST",
        headers: {
          Origin: "http://localhost",
          "Content-Type": "application/json",
        },
        body: "{not-valid-json",
      },
    );
    const viewerReturn = await returnPOST(malformedReq, {
      params: Promise.resolve({ runId: seed.runId }),
    });

    expect(viewerReturn.status).toBe(403);
    expect((await viewerReturn.json()).code).toBe("UNAUTHORIZED");

    // 4. host_owned workspace on HTTP /claim -> 409 PRECONDITION workspace_host_owned (never 503/404)
    setSessionUser(owner);
    const prepAssignmentId = randomUUID();

    await testDatabase.pool.query(
      `INSERT INTO execution_assignments(id, run_id, execution_host_id, epoch, state, placement_reason)
       VALUES($1, $2, $3, 1, 'active', 'launch')`,
      [prepAssignmentId, seed.runId, runtimeHost.hostId],
    );
    await db
      .update(workspaces)
      .set({
        ownershipKind: "host_owned",
        worktreePath: null,
        parentRepoPath: null,
        executionHostId: runtimeHost.hostId,
        preparationAssignmentId: prepAssignmentId,
        workspaceGeneration: 1,
        workspaceInputDigest: "a".repeat(64),
      })
      .where(eq(workspaces.id, seed.workspaceId));

    const hostOwnedRes = await claimPOST(
      postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
      { params: Promise.resolve({ runId: seed.runId }) },
    );

    expect(hostOwnedRes.status).toBe(409);
    expect(await hostOwnedRes.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "workspace_host_owned" },
    });
  });

  it("T-FC22b: Phase 2b re-verifies claim identity/owner under lock so User A cannot hijack User B's subsequent claim", async () => {
    const userA = await seedUser("admin");
    const userB = await seedUser("admin");

    setSessionUser(userA);
    const seed = await seedFlowRun({
      user: userA,
      status: "Failed",
      slug: "phase2b-fence",
      extraUsers: [{ id: userB.id, role: "maintainer" }],
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: seed.runId }) },
        )
      ).status,
    ).toBe(200);

    await writeFile(
      path.join(seed.wt.worktreePath, "user-a.txt"),
      "a\n",
      "utf8",
    );
    await git(seed.wt.worktreePath, "add", "user-a.txt");
    await git(seed.wt.worktreePath, "commit", "-m", "user A fix");

    // Intercept right before User A's Phase 2b transaction: release A's claim and let User B claim the same run.
    let txIndex = 0;

    dbRef.value = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop === "transaction") {
          return async (...args: any[]) => {
            txIndex += 1;
            if (txIndex === 2) {
              dbRef.value = db;
              setSessionUser(userA);
              const relRes = await releasePOST(
                postReq(`/api/runs/${seed.runId}/rework-claim/release`),
                { params: Promise.resolve({ runId: seed.runId }) },
              );

              expect(relRes.status).toBe(200);

              setSessionUser(userB);
              const bClaim = await claimPOST(
                postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
                { params: Promise.resolve({ runId: seed.runId }) },
              );

              expect(bClaim.status).toBe(200);
            }

            return (target as any).transaction(...args);
          };
        }

        return Reflect.get(target, prop, receiver);
      },
    });

    const userAReturn = await returnPOST(
      postReq(`/api/runs/${seed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", summary: "User A return" },
      }),
      { params: Promise.resolve({ runId: seed.runId }) },
    );

    dbRef.value = db;
    expect(userAReturn.status).toBe(409);
    expect((await userAReturn.json()).code).toBe("CONFLICT");

    // User B's claim remains open and intact in HumanWorking.
    const [runAfter] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, seed.runId));

    expect(runAfter.status).toBe("HumanWorking");
    const openClaims = await db
      .select()
      .from(nodeAttempts)
      .where(
        and(
          eq(nodeAttempts.runId, seed.runId),
          eq(nodeAttempts.decision, FAILED_REWORK_CLAIM_DECISION),
          isNull(nodeAttempts.endedAt),
        ),
      );

    expect(openClaims).toHaveLength(1);
    expect(openClaims[0].ownerUserId).toBe(userB.id);
  });

  it("T-FC22c: preserves anchorNode produced artifacts across rework cycles on complete_node AND refuses { end: 'failed' } terminal transition", async () => {
    const owner = await seedUser("admin");

    setSessionUser(owner);

    // 1. Rework-cycle graph: implement (produces report.md) -> verify (rework -> implement, approve -> done).
    const cycleManifest = {
      schemaVersion: 1,
      name: "Rework Cycle Artifact Fixture",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl\n\n{{ c }}" },
          output: {
            produces: [
              {
                id: "impl_report",
                kind: "generic_file",
                path: "reports/impl.md",
                requiredFor: ["review"],
              },
            ],
          },
          transitions: { success: "verify" },
        },
        {
          id: "verify",
          type: "human",
          finish: { human: { decisions: ["approve", "rework"] } },
          rework: {
            allowedTargets: ["implement"],
            workspacePolicies: ["keep"],
            maxLoops: 2,
            commentsVar: "c",
          },
          transitions: { approve: "done", rework: "implement" },
        },
      ],
    };

    const cycleSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "rework-cycle-art",
      manifest: cycleManifest,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${cycleSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: cycleSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    await mkdir(path.join(cycleSeed.wt.worktreePath, "reports"), {
      recursive: true,
    });
    await writeFile(
      path.join(cycleSeed.wt.worktreePath, "reports/impl.md"),
      "# Report\n",
      "utf8",
    );
    await git(cycleSeed.wt.worktreePath, "add", "reports/impl.md");
    await git(cycleSeed.wt.worktreePath, "commit", "-m", "add report");

    const cycleRet = await returnPOST(
      postReq(`/api/runs/${cycleSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", summary: "produced report" },
      }),
      { params: Promise.resolve({ runId: cycleSeed.runId }) },
    );

    expect(cycleRet.status).toBe(200);

    // The freshly captured `impl_report` on `implement` MUST stay `current` (NOT staled by the verify -> implement cycle!).
    const capturedArtifacts = await db
      .select()
      .from(schema.artifactInstances)
      .where(
        and(
          eq(schema.artifactInstances.runId, cycleSeed.runId),
          eq(schema.artifactInstances.artifactDefId, "impl_report"),
        ),
      );

    expect(capturedArtifacts).toHaveLength(1);
    expect(capturedArtifacts[0].validity).toBe("current");

    // 2. Terminal `{ end: "failed" }` transition refused on `complete_node`.
    const termFailSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "term-fail-trans",
      manifest: {
        schemaVersion: 1,
        name: "Terminal Failure Transition Fixture",
        compat: { engine_min: "3.15.0" },
        autonomous_completion: {
          ci: "ci",
          gates: [{ node: "verify", gate: "check" }],
          review: { node: "verify", gate: "judge" },
          failure_reasons: ["rework_exhausted"],
        },
        nodes: [
          {
            id: "implement",
            type: "ai_coding",
            action: { prompt: "/impl" },
            rework: {
              allowedTargets: ["implement"],
              workspacePolicies: ["keep"],
              maxLoops: 1,
              onExhaustion: "success",
            },
            transitions: {
              success: { end: "failed", reason: "rework_exhausted" },
            },
          },
          {
            type: "cli",
            id: "verify",
            action: { command: "true" },
            transitions: { success: "publish" },
            pre_finish: {
              gates: [
                {
                  id: "check",
                  kind: "command_check",
                  mode: "blocking",
                  command: "true",
                },
                {
                  id: "judge",
                  kind: "ai_judgment",
                  mode: "blocking",
                  prompt: "Review",
                },
              ],
            },
          },
          { type: "publish", id: "publish", transitions: { success: "ci" } },
          {
            type: "wait",
            id: "ci",
            timeout: 120,
            on: {
              kind: "ci",
              publication: "publish",
              transport: "pull",
              checks: ["build"],
              issuer: "github-actions",
            },
            transitions: {
              success: "done",
              failure: "done",
              cancelled: "done",
              stale: "done",
              timeout: "done",
            },
          },
        ],
      },
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${termFailSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: termFailSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const termFailRet = await returnPOST(
      postReq(`/api/runs/${termFailSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: termFailSeed.runId }) },
    );

    expect(termFailRet.status).toBe(409);
    expect(await termFailRet.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "complete_node_terminal_failure_transition" },
    });
  });

  it("T-FC22d: reconcile sweep detects post-return crash after graph advances past returned node", async () => {
    const owner = await seedUser("admin");

    setSessionUser(owner);
    const seed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "reconcile-post-ret",
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: seed.runId }) },
        )
      ).status,
    ).toBe(200);

    await writeFile(
      path.join(seed.wt.worktreePath, "reconcile-fix.txt"),
      "ok\n",
      "utf8",
    );
    await git(seed.wt.worktreePath, "add", "reconcile-fix.txt");
    await git(seed.wt.worktreePath, "commit", "-m", "reconcile fix");

    expect(
      (
        await returnPOST(
          postReq(`/api/runs/${seed.runId}/rework-claim/return`, {
            body: { mode: "complete_node", summary: "done" },
          }),
          { params: Promise.resolve({ runId: seed.runId }) },
        )
      ).status,
    ).toBe(200);

    // Simulate `verify` started executing AFTER the return, then host died with no live session past grace.
    const postReturnStart = new Date(Date.now() + 1_000);

    await db.insert(nodeAttempts).values({
      id: randomUUID(),
      runId: seed.runId,
      nodeId: "verify",
      nodeType: "check",
      attempt: 1,
      status: "Running",
      ownerUserId: null,
      startedAt: postReturnStart,
      endedAt: null,
    });
    await db
      .update(runs)
      .set({ currentStepId: "verify" })
      .where(eq(runs.id, seed.runId));

    await runReconcileSweep({
      db,
      executionHosts: runtimeHost.hosts,
      listWorktrees: async () => [],
      now: () => new Date(Date.now() + 15 * 60_000),
    });

    const [reconciledRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, seed.runId));

    expect(reconciledRun.status).toBe("Crashed");
  });

  it("T-FC22e: abandon on HumanWorking refuses 409 workspace_busy under active lifecycle claim, then succeeds once free", async () => {
    const owner = await seedUser("admin");

    setSessionUser(owner);
    const seed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "abandon-hw-busy",
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${seed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: seed.runId }) },
        )
      ).status,
    ).toBe(200);

    // Hold a live lifecycle claim on the workspace -> abandon must refuse 409 CONFLICT workspace_busy.
    await db
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "exportBranch",
        lifecycleOperationAttemptId: randomUUID(),
        lifecycleOperationExpectedRunStatus: "HumanWorking",
        lifecycleOperationClaimedAt: new Date(),
        lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
      })
      .where(eq(workspaces.id, seed.workspaceId));

    const busyAbandon = await abandonPOST(
      postReq(`/api/runs/${seed.runId}/abandon`),
      { params: Promise.resolve({ runId: seed.runId }) },
    );

    expect(busyAbandon.status).toBe(409);
    expect(await busyAbandon.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "workspace_busy" },
    });

    // Clear the lifecycle claim -> abandon succeeds and closes the claim attempt.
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
      .where(eq(workspaces.id, seed.workspaceId));

    const okAbandon = await abandonPOST(
      postReq(`/api/runs/${seed.runId}/abandon`),
      { params: Promise.resolve({ runId: seed.runId }) },
    );

    expect(okAbandon.status).toBe(200);
    const [abandonedRun] = await db
      .select()
      .from(runs)
      .where(eq(runs.id, seed.runId));

    expect(abandonedRun.status).toBe("Abandoned");
  });

  it("T-FC22f: wire-level handoff_branch_not_recorded, handoff_remote_mismatch, cli anchor node, and inline summary produces", async () => {
    const owner = await seedUser("admin");

    setSessionUser(owner);

    // 1. handoff_branch_not_recorded & handoff_remote_mismatch & inline summary produces
    const inlineManifest = {
      schemaVersion: 1,
      name: "Wire Errors & Inline Produces",
      compat: { engine_min: "3.0.0" },
      nodes: [
        {
          id: "implement",
          type: "ai_coding",
          action: { prompt: "/impl" },
          output: {
            produces: [
              {
                id: "human_summary_note",
                kind: "human_note",
                requiredFor: ["review"],
              },
            ],
          },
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
    const wireSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "wire-handoff-inline",
      withBareRemote: true,
      manifest: inlineManifest,
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${wireSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: wireSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    // Handoff source before any handoff branch recorded -> 409 PRECONDITION handoff_branch_not_recorded
    const noHandoffRes = await returnPOST(
      postReq(`/api/runs/${wireSeed.runId}/rework-claim/return`, {
        body: {
          mode: "complete_node",
          source: { kind: "handoff" },
          allowEmptyCommits: true,
          summary: "note",
        },
      }),
      { params: Promise.resolve({ runId: wireSeed.runId }) },
    );

    expect(noHandoffRes.status).toBe(409);
    expect(await noHandoffRes.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "handoff_branch_not_recorded" },
    });

    // Record handoff on origin, then request mismatched remote -> 409 PRECONDITION handoff_remote_mismatch
    await createWorkbenchHandoffBranch(wireSeed.runId, {
      remote: "origin",
      handoffBranch: `maister/handoff/${wireSeed.runId.slice(0, 8)}`,
    });

    const mismatchRes = await returnPOST(
      postReq(`/api/runs/${wireSeed.runId}/rework-claim/return`, {
        body: {
          mode: "complete_node",
          source: { kind: "handoff", remote: "upstream" },
          allowEmptyCommits: true,
          summary: "note",
        },
      }),
      { params: Promise.resolve({ runId: wireSeed.runId }) },
    );

    expect(mismatchRes.status).toBe(409);
    expect(await mismatchRes.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "handoff_remote_mismatch" },
    });

    // Valid return with inline summary produces -> 200 and artifactInstance materialized inline
    const inlineOk = await returnPOST(
      postReq(`/api/runs/${wireSeed.runId}/rework-claim/return`, {
        body: {
          mode: "complete_node",
          allowEmptyCommits: true,
          summary: "Hand-crafted fix note",
        },
      }),
      { params: Promise.resolve({ runId: wireSeed.runId }) },
    );

    expect(inlineOk.status).toBe(200);
    const [inlineArt] = await db
      .select()
      .from(schema.artifactInstances)
      .where(
        and(
          eq(schema.artifactInstances.runId, wireSeed.runId),
          eq(schema.artifactInstances.artifactDefId, "human_summary_note"),
        ),
      );

    expect(inlineArt?.validity).toBe("current");
    expect(inlineArt?.locator).toMatchObject({
      kind: "inline",
      text: "Hand-crafted fix note",
    });

    // 2. `cli` anchor node: complete_node refused 409 complete_node_unsupported_for_node_type; default restart_node succeeds.
    const cliSeed = await seedFlowRun({
      user: owner,
      status: "Failed",
      slug: "wire-cli-anchor",
      anchorNodeId: "build_cli",
      anchorNodeType: "cli",
      manifest: {
        schemaVersion: 1,
        name: "CLI Anchor Fixture",
        compat: { engine_min: "3.0.0" },
        nodes: [
          {
            id: "build_cli",
            type: "cli",
            action: { command: "echo build" },
            transitions: { success: "done" },
          },
        ],
      },
    });

    expect(
      (
        await claimPOST(
          postReq(`/api/runs/${cliSeed.runId}/rework-claim/claim`),
          { params: Promise.resolve({ runId: cliSeed.runId }) },
        )
      ).status,
    ).toBe(200);

    const cliCompleteRefused = await returnPOST(
      postReq(`/api/runs/${cliSeed.runId}/rework-claim/return`, {
        body: { mode: "complete_node", allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: cliSeed.runId }) },
    );

    expect(cliCompleteRefused.status).toBe(409);
    expect(await cliCompleteRefused.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "complete_node_unsupported_for_node_type" },
    });

    const cliRestartOk = await returnPOST(
      postReq(`/api/runs/${cliSeed.runId}/rework-claim/return`, {
        body: { allowEmptyCommits: true },
      }),
      { params: Promise.resolve({ runId: cliSeed.runId }) },
    );

    expect(cliRestartOk.status).toBe(200);
    expect(await cliRestartOk.json()).toMatchObject({
      ok: true,
      runStatus: "Running",
      returnMode: "restart_node",
      reentryNodeId: "build_cli",
    });
  });
});
