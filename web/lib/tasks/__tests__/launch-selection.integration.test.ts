import type { TaskLaunchReceipt } from "@/lib/tasks/launch-types";
import type { Db } from "@/lib/execution-host/db";
import type { ProjectAction } from "@/lib/authz";

import { randomUUID } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { eq, inArray, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  expect,
  it,
  onTestFinished,
  vi,
} from "vitest";

import * as packageSkillTree from "../../../../runtime/package-skill-tree";

import {
  flows,
  agents,
  agentProjectLinks,
  agentProjectMcpAdditions,
  projectPackageAttachments,
  capabilityRecords,
  capabilityImports,
  projectMcpBindings,
  flowRevisions,
  tasks,
  nodeAttempts,
  taskLaunchIntents,
  taskLaunchRequests,
  runs,
  workspaces,
  runSessions,
  domainEvents,
  packageInstalls,
} from "@/lib/db/schema";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveTaskLaunch,
  acceptConcurrentInteractiveTaskLaunch,
  acceptServerTaskLaunch,
  commitPreparedTaskLaunch,
  interactiveTaskLaunchAuthority,
  prepareTaskLaunchRequest,
  serverTaskLaunchRequest,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import {
  claimScheduledLaunch,
  createScheduledLaunch,
} from "@/lib/scheduled-launches/service";
import { scheduledTaskLaunchSource } from "@/lib/scheduled-launches/launch-authority";
import { MaisterError } from "@/lib/errors";
import { getLatestPrimaryRun, getLatestPrimaryRunsByTaskIds } from "@/lib/tasks/primary-execution";
import { getTaskDetail } from "@/lib/queries/task-detail";
import { loadRunManifest } from "@/lib/queries/run-manifest";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { completeTaskInTransaction } from "@/lib/services/task-completion";
import { taskLaunchOptionsSnapshot } from "@/lib/tasks/launch-options";
import { assertFrozenTaskAgentCurrent } from "@/lib/tasks/launch-agent-execution";
import {
  loadTaskAgentAttachmentAdditionalMcpRefs,
  taskAgentAttachmentDigest,
} from "@/lib/tasks/agent-attachment-digest";
import {
  claimTaskLaunchIntent,
  renewTaskLaunchClaim,
  advanceTaskLaunchPreparation,
} from "@/lib/tasks/launch-dispatch-claim";
import { acquireRepositoryMutationFence } from "@/lib/project-config-persistence/repository-lock";
import { startDurableWorkers, stopDurableWorkers } from "@/lib/workers/runtime";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import {
  countLiveRuns,
  tryStartRun,
  promoteNextPending,
  takeSchedulerLock,
} from "@/lib/scheduler";
import {
  dispatchTaskLaunchIntent,
  dispatchBoundTaskLaunchIntent,
  prepareTaskLaunchIntent,
} from "@/lib/tasks/launch-dispatch";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import { establishExecutionChildAdmission } from "@/lib/tasks/qualification-admission";
import {
  currentInstanceCeilings,
  writeDelegationBoundsIfChanged,
} from "@/lib/orchestrator/bounds-store";
import { buildAutoLaunchRunPlanConsumer } from "@/lib/domain-events/auto-launch";
import { addTaskRelation } from "@/lib/social/relations";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { qualificationFixture } from "@/test-support/task-qualification";
import {
  countLiveAutoFlowRuns,
  loadC2CandidateRows,
} from "@/lib/scheduler/c2-eligibility";
import {
  acceptedTaskLaunchExecution,
  assertFrozenTaskLaunchCurrent,
} from "@/lib/tasks/launch-execution";
import { preparePackageDeliveryCapture } from "@/lib/capabilities/capture-package-delivery";
import * as runsService from "@/lib/services/runs";
import {
  launchRun,
  launchRunStaged,
  launchAcceptedTaskRun,
} from "@/lib/services/runs";
import {
  attachPackage,
  detachPackage,
  installPackageRevision,
  upgradeAttachment,
} from "@/lib/packages/attach";
import * as firstDispatch from "@/lib/tasks/launch-first-dispatch";
import { taskLaunchReceipt } from "@/lib/tasks/launch-receipt";
import {
  seedAgentDefinition,
  seedProjectRepo,
} from "@/test-support/durable-workers-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { taskLaunchInputForRun } from "@/lib/tasks/launch-execution-input";
import { abandonRunInTransaction, crashRunningRun } from "@/lib/runs/state-transitions";
import { interactiveTaskLaunchRecoveryAuthority } from "@/lib/tasks/launch-continuation";
import { resumeCrashedRun } from "@/lib/runs/recover";
import { archiveWorkbench } from "@/lib/workbench-lifecycle/removal";
import { reattachWorkbench } from "@/lib/workbench-git/service";
import {
  seedTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import {
  cleanupTestWorktrees,
  mkdtempReal,
} from "@/test-support/worktree-test-root";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let root: string;
let fixture: TaskLaunchFixture;
let hostFixture: Awaited<ReturnType<typeof fakeExecutionHosts>>;
let sequence = 0;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/lib/supervisor-client", async (original) => ({
  ...(await original<typeof import("@/lib/supervisor-client")>()),
  checkSupervisorHealth: async () => ({ kind: "available" as const }),
  listSessions: async () => [],
}));

vi.mock("@/lib/authz", async (original) => {
  const authz = await original<typeof import("@/lib/authz")>();

  return {
    ...authz,
    requireActiveSession: async () => ({ id: fixture.userId, role: "admin" }),
    requireProjectAction: (projectId: string, action: ProjectAction) =>
      authz.requireProjectActionForUser(fixture.userId, projectId, action),
  };
});

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_selection",
  });
  root = await mkdtempReal("task-launch-selection-");
  fixture = await seedTaskLaunchFixture(database, root);
  hostFixture = await fakeExecutionHosts(database.db);
}, 180_000);

afterAll(async () => {
  await database?.stop();
  if (process.env.MAISTER_WORKTREES_ROOT)
    await cleanupTestWorktrees(process.env.MAISTER_WORKTREES_ROOT);
  if (root) await rm(root, { recursive: true, force: true });
});

afterEach(async () => {
  if (!database) return;
  const active = await database.db.select().from(taskLaunchIntents);

  for (const intent of active) {
    if (
      ["queued", "preparing", "held", "run_bound"].includes(intent.state) &&
      !intent.dispatchCommittedAt
    )
      await cancelInteractiveTaskLaunch(
        database.db,
        await interactiveTaskLaunchPrincipal(),
        intent.id,
        { expectedStateVersion: intent.stateVersion },
        randomUUID(),
      );
  }
});

async function task(flowId = fixture.flowId): Promise<typeof tasks.$inferSelect> {
  const [row] = await database.db
    .insert(tasks)
    .values({
      id: randomUUID(),
      projectId: fixture.projectId,
      number: ++sequence,
      title: "Displayed launch",
      prompt: "Execute the displayed request",
      flowId,
      runnerId: fixture.runnerId,
    })
    .returning();

  return row;
}

async function waitForLaunchDue(intentId: string): Promise<void> {
  await expect
    .poll(
      async () => {
        const result = await database.pool.query<{ due: boolean }>(
          "SELECT due_at<=clock_timestamp() due FROM task_launch_intents WHERE id=$1",
          [intentId],
        );

        return result.rows[0].due;
      },
      { timeout: 10_000 },
    )
    .toBe(true);
}

async function launchTransitionCount(intentId: string): Promise<number> {
  const result = await database.pool.query<{ n: number }>(
    "SELECT count(*)::int n FROM domain_events WHERE kind='task.launch_changed' AND payload->>'intentId'=$1",
    [intentId],
  );

  return result.rows[0].n;
}

async function abandonWorkerRuns(intentIds: readonly string[]): Promise<void> {
  const bound = await database.db
    .select()
    .from(runs)
    .where(inArray(runs.taskLaunchIntentId, [...intentIds]));

  for (const run of bound) {
    const [intent] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId!));

    if (run.runKind === "flow" && intent.dispatchCommittedAt)
      await expect
        .poll(
          async () => {
            const [current] = await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, run.id));

            return (
              ["Done", "Failed", "Crashed", "Abandoned"].includes(
                current.status,
              ) ||
              (current.status === "NeedsInput" &&
                current.flowDriverToken === null)
            );
          },
          { timeout: 10_000 },
        )
        .toBe(true);
    await database.db.transaction((tx) => abandonRunInTransaction(tx, run.id));
  }
}

it("R18 production workers bind rapid accepted requests after real repository contention without an HTTP wake or scheduler tick", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  const flowId = await reviewFlow();
  const principal = await interactiveTaskLaunchPrincipal();
  const firstTask = await task();
  const first = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    {
      taskId: firstTask.id,
      expectedTaskRevision: firstTask.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        firstTask.id,
        { flowId },
      ),
      flowId,
    },
    randomUUID(),
  );
  const fence = await acquireRepositoryMutationFence(fixture.repo);

  try {
    const deferred = await dispatchTaskLaunchIntent(
      database.db,
      first.intentId,
    );

    expect(deferred).toMatchObject({
      state: "queued",
      reason: "operation_busy",
      runId: null,
    });
  } finally {
    await fence.release();
  }
  const secondTask = await task();
  const second = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    {
      taskId: secondTask.id,
      expectedTaskRevision: secondTask.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        secondTask.id,
        { flowId },
      ),
      flowId,
    },
    randomUUID(),
  );
  const workers = startDurableWorkers();

  try {
    await expect
      .poll(
        async () => {
          const rows = await database.db.select().from(taskLaunchIntents);

          return [first, second].map(({ intentId }) => {
            const row = rows.find((candidate) => candidate.id === intentId);

            return row?.dispatchCommittedAt ? row.state : null;
          });
        },
        { timeout: 30_000 },
      )
      .toEqual(["run_bound", "run_bound"]);
    expect("taskLaunch" in workers).toBe(true);
    const bound = await database.db.select().from(runs);

    for (const receipt of [first, second]) {
      const children = bound.filter(
        (run) => run.taskLaunchIntentId === receipt.intentId,
      );

      expect(children).toHaveLength(1);
      expect(children[0].taskAdmissionSnapshot).toMatchObject({
        version: 2,
        basis: "manual",
        intentId: receipt.intentId,
      });
    }
  } finally {
    await stopDurableWorkers();
    await abandonWorkerRuns([first.intentId, second.intentId]);
    vi.unstubAllEnvs();
  }
});

it("R18 restarted production workers reclaim an expired preparation and dispatch a retained bound Run without changing either identity", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  const principal = await interactiveTaskLaunchPrincipal();
  const flowId = await reviewFlow();
  const accepted: TaskLaunchReceipt[] = [];

  for (const row of [await task(), await task()])
    accepted.push(
      await acceptInteractiveTaskLaunch(
        database.db,
        principal,
        {
          taskId: row.id,
          expectedTaskRevision: row.revision,
          flowId,
          expectedSettingsToken: await taskLaunchSettingsToken(
            database.db,
            row.id,
            { flowId },
          ),
        },
        randomUUID(),
      ),
    );
  const expired = await claimTaskLaunchIntent(
    database.db,
    accepted[0].intentId,
  );
  const boundClaim = await claimTaskLaunchIntent(
    database.db,
    accepted[1].intentId,
  );

  expect(expired).not.toBeNull();
  expect(boundClaim).not.toBeNull();
  await database.db
    .update(taskLaunchIntents)
    .set({ leaseExpiresAt: sql`clock_timestamp()+interval '20 milliseconds'` })
    .where(eq(taskLaunchIntents.id, accepted[0].intentId));
  const fence = await acquireRepositoryMutationFence(fixture.repo);

  try {
    await fence.run(async () =>
      launchAcceptedTaskRun(
        await acceptedTaskLaunchExecution(database.db, boundClaim!),
        database.db,
      ),
    );
  } finally {
    await fence.release();
  }
  const before = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(
      inArray(
        taskLaunchIntents.id,
        accepted.map((row) => row.intentId),
      ),
    );
  const expiredDeadline = await database.pool.query<{ expired: boolean }>(
    "SELECT lease_expires_at<=clock_timestamp() expired FROM task_launch_intents WHERE id=$1",
    [accepted[0].intentId],
  );

  expect(expiredDeadline.rows[0].expired).toBe(true);
  expect(before.find((row) => row.id === accepted[1].intentId)).toMatchObject({
    state: "run_bound",
    dispatchCommittedAt: null,
    runId: boundClaim!.identity.runId,
  });
  let releaseLock: () => void = () => {};
  let reportLocked: () => void = () => {};
  const lockReady = new Promise<void>((resolve) => {
    reportLocked = resolve;
  });
  const released = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  const schedulerLock = database.db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    reportLocked();
    await released;
  });

  await lockReady;
  const firstHandles = startDurableWorkers();
  let stopSettled = false;
  let stopping: Promise<void> | undefined;

  try {
    await expect
      .poll(
        async () => {
          const result = await database.pool.query<{ n: number }>(
            "SELECT count(*)::int n FROM pg_stat_activity WHERE wait_event_type='Lock' AND wait_event='advisory' AND query LIKE '%pg_advisory_xact_lock%'",
          );

          return result.rows[0].n;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);
    stopping = stopDurableWorkers().then(() => {
      stopSettled = true;
    });
    await database.pool.query("SELECT 1");
    expect(stopSettled).toBe(false);
  } finally {
    releaseLock();
    await schedulerLock;
    await (stopping ?? stopDurableWorkers());
  }
  expect(firstHandles.taskLaunch.health().state).toBe("stopped");
  const restarted = startDurableWorkers();

  try {
    expect(restarted.taskLaunch).not.toBe(firstHandles.taskLaunch);
    await expect
      .poll(
        async () => {
          const rows = await database.db
            .select()
            .from(taskLaunchIntents)
            .where(
              inArray(
                taskLaunchIntents.id,
                accepted.map((row) => row.intentId),
              ),
            );

          return rows.filter((row) => row.dispatchCommittedAt !== null).length;
        },
        { timeout: 10_000 },
      )
      .toBe(2);
    const after = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(
        inArray(
          taskLaunchIntents.id,
          accepted.map((row) => row.intentId),
        ),
      );

    expect(
      after.find((row) => row.id === accepted[0].intentId)?.preparationIdentity,
    ).toEqual(expired!.identity);
    expect(
      after.find((row) => row.id === accepted[1].intentId)?.preparationIdentity,
    ).toEqual(boundClaim!.identity);
    await expect(
      renewTaskLaunchClaim(database.db, expired!),
    ).rejects.toMatchObject({ details: { reason: "launch_worker_fenced" } });
    for (const row of accepted)
      expect(
        await database.db
          .select()
          .from(runs)
          .where(eq(runs.taskLaunchIntentId, row.intentId)),
      ).toHaveLength(1);
  } finally {
    await stopDurableWorkers();
    await abandonWorkerRuns(accepted.map((row) => row.intentId));
    vi.unstubAllEnvs();
  }
});

it("R18 services later eligible Flow and Agent requests while an older repository stays fenced", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  const principal = await interactiveTaskLaunchPrincipal();
  const agent = await seedAgentDefinition(database.db, {
    projectId: fixture.projectId,
    installedPath: `${root}/worker-agent`,
    platformMcp: true,
    terminalDelayMs: 0,
  });
  const peerAgent = await seedAgentDefinition(database.db, {
    projectId: fixture.projectId,
    installedPath: `${root}/worker-peer-agent`,
    terminalDelayMs: 0,
  });
  const busyTask = await task();
  const blocked = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    {
      taskId: busyTask.id,
      expectedTaskRevision: busyTask.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        busyTask.id,
      ),
    },
    randomUUID(),
  );
  const other = await seedProjectRepo(
    database.db,
    `${root}/worker-other-project`,
  );
  const flowId = await reviewFlow(fixture.flowId, other.projectId);
  const [otherTask] = await database.db
    .insert(tasks)
    .values({
      id: randomUUID(),
      projectId: other.projectId,
      number: 1,
      title: "Independent repository",
      prompt: "Execute without the blocked repository",
      flowId,
      runnerId: fixture.runnerId,
    })
    .returning();
  const eligible = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    {
      taskId: otherTask.id,
      expectedTaskRevision: otherTask.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        otherTask.id,
      ),
    },
    randomUUID(),
  );
  const agentTask = await task();
  const agentSelection = {
    agentId: agent.agentId,
    workspace: "none" as const,
    runnerId: fixture.runnerId,
  };
  const agentIntent = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    {
      taskId: agentTask.id,
      expectedTaskRevision: agentTask.revision,
      ...agentSelection,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        agentTask.id,
        agentSelection,
      ),
    },
    randomUUID(),
  );
  const fence = await acquireRepositoryMutationFence(fixture.repo);
  // Hold the preparation lease before the dispatch transaction. The MCP
  // credential is issued inside session.create, after dispatch has committed.
  const commitDispatch = firstDispatch.commitTaskAgentLaunchFirstDispatch;
  const { promise: ownerReleased, resolve: releaseOwner } =
    Promise.withResolvers<void>();
  let heldRunId: string | undefined;
  const dispatchBarrier = vi
    .spyOn(firstDispatch, "commitTaskAgentLaunchFirstDispatch")
    .mockImplementationOnce(async (db, input) => {
      heldRunId = input.runId;
      await ownerReleased;

      return commitDispatch(db, input);
    });
  let peerIntentId: string | null = null;
  const workers = startDurableWorkers();

  try {
    await expect.poll(() => heldRunId, { timeout: 10_000 }).toBeDefined();
    await dispatchBoundTaskLaunchIntent(database.db, agentIntent.intentId);
    const [duringPreparation] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, agentIntent.intentId));

    expect(duringPreparation).toMatchObject({
      runId: heldRunId,
      state: "run_bound",
      reason: null,
      dispatchCommittedAt: null,
    });
    const beforeModel = await database.pool.query<{ n: number }>(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [duringPreparation.runId],
    );

    expect(beforeModel.rows[0].n).toBe(0);
    const peerTask = await task();
    const peerSelection = {
      agentId: peerAgent.agentId,
      workspace: "none" as const,
      runnerId: fixture.runnerId,
    };
    const peer = await acceptInteractiveTaskLaunch(
      database.db,
      principal,
      {
        taskId: peerTask.id,
        expectedTaskRevision: peerTask.revision,
        ...peerSelection,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          peerTask.id,
          peerSelection,
        ),
      },
      randomUUID(),
    );

    peerIntentId = peer.intentId;
    await expect
      .poll(
        async () => {
          const [current] = await database.db
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, peer.intentId));

          return !!current.dispatchCommittedAt;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    releaseOwner();

    await expect
      .poll(
        async () => {
          const rows = await database.db
            .select()
            .from(taskLaunchIntents)
            .where(
              inArray(taskLaunchIntents.id, [
                blocked.intentId,
                eligible.intentId,
                agentIntent.intentId,
              ]),
            );

          return [eligible, agentIntent].map(({ intentId }) => {
            const row = rows.find((candidate) => candidate.id === intentId);

            return {
              committed: !!row?.dispatchCommittedAt,
              state: row?.state,
              reason: row?.reason,
            };
          });
        },
        { timeout: 10_000 },
      )
      .toEqual([
        expect.objectContaining({ committed: true }),
        expect.objectContaining({ committed: true }),
      ]);
    await expect
      .poll(
        async () => {
          const result = await database.pool.query<{ n: number }>(
            "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
            [duringPreparation.runId],
          );

          return result.rows[0].n;
        },
        { timeout: 10_000 },
      )
      .toBe(2);
    expect(workers.taskLaunch.health()).toEqual({
      state: "running",
      reason: null,
    });
    await stopDurableWorkers();
    const [stillBlocked] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, blocked.intentId));

    expect(stillBlocked).toMatchObject({
      state: "queued",
      reason: "operation_busy",
      runId: null,
      attempts: 0,
    });
    for (const row of [eligible, agentIntent])
      expect(
        await database.db
          .select()
          .from(runs)
          .where(eq(runs.taskLaunchIntentId, row.intentId)),
      ).toHaveLength(1);
  } finally {
    releaseOwner();
    await stopDurableWorkers();
    dispatchBarrier.mockRestore();
    await fence.release();
    await abandonWorkerRuns([
      eligible.intentId,
      agentIntent.intentId,
      ...(peerIntentId ? [peerIntentId] : []),
    ]);
    vi.unstubAllEnvs();
  }
});

it("R18 refuses a dirty shared repository introduced after agent binding before freezing a baseline or creating a model session", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  const agent = await seedAgentDefinition(database.db, {
    projectId: fixture.projectId,
    installedPath: `${root}/worker-dirty-agent`,
    terminalDelayMs: 0,
  });
  const row = await task();
  const selection = {
    agentId: agent.agentId,
    workspace: "repo_read" as const,
    runnerId: fixture.runnerId,
  };
  const receipt = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: row.id,
      expectedTaskRevision: row.revision,
      ...selection,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        row.id,
        selection,
      ),
    },
    randomUUID(),
  );
  const bound = await prepareTaskLaunchIntent(database.db, receipt.intentId);
  const dirtyPath = path.join(fixture.repo, "R18-unaccepted.txt");

  expect(bound.state).toBe("run_bound");
  await writeFile(dirtyPath, "Unaccepted shared repository input\n");
  try {
    expect(await tryStartRun(bound.runId!, { db: database.db })).toMatchObject({
      started: true,
    });
    const { startAgentSession } = await import("@/lib/agents/launch");

    await startAgentSession(bound.runId!, { db: database.db });
    const [current] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, bound.runId!));
    const commands = await database.pool.query<{ n: number }>(
      "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [bound.runId],
    );

    expect(current).toMatchObject({
      status: "Failed",
      operationalIntegrityBaseline: null,
    });
    expect(commands.rows[0].n).toBe(0);
  } finally {
    await abandonWorkerRuns([receipt.intentId]);
    await rm(dirtyPath, { force: true });
    vi.unstubAllEnvs();
  }
});

it("LA04 freezes the selected Brain decision without changing project/task defaults", async () => {
  const row = await task();
  const receipt = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: row.id,
      expectedTaskRevision: row.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id),
      brainContext: false,
    },
    randomUUID(),
  );
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  expect(intent.settingsSnapshot).toMatchObject({
    brainContext: false,
    packageVersions: {},
  });
});

it("LA05 refuses a changed preview Flow revision even when the task's saved Flow did not change", async () => {
  const row = await task();
  const [sourceFlow] = await database.db
    .select()
    .from(flows)
    .where(eq(flows.id, fixture.flowId));
  const [sourceRevision] = await database.db
    .select()
    .from(flowRevisions)
    .where(eq(flowRevisions.id, sourceFlow.enabledRevisionId!));
  const selectedFlowId = randomUUID();
  const selectedRevisionId = randomUUID();

  await database.db.insert(flowRevisions).values({
    ...sourceRevision,
    id: selectedRevisionId,
    flowRefId: selectedFlowId,
  });
  await database.db.insert(flows).values({
    ...sourceFlow,
    id: selectedFlowId,
    flowRefId: selectedFlowId,
    enabledRevisionId: selectedRevisionId,
  });
  const selection = { flowId: selectedFlowId };
  const token = await taskLaunchSettingsToken(database.db, row.id, selection);
  const replacementRevisionId = randomUUID();

  await database.db.insert(flowRevisions).values({
    ...sourceRevision,
    id: replacementRevisionId,
    flowRefId: selectedFlowId,
    resolvedRevision: "replacement",
  });
  await database.db
    .update(flows)
    .set({ enabledRevisionId: replacementRevisionId })
    .where(eq(flows.id, selectedFlowId));
  await expect(
    acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      {
        taskId: row.id,
        expectedTaskRevision: row.revision,
        expectedSettingsToken: token,
        ...selection,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({ details: { reason: "launch_settings_changed" } });
  expect(
    await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, row.id)),
  ).toEqual([]);
});

it("LA09 gives competing preparers one durable identity and capacity slot, and cancellation releases it", async () => {
  vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "1");
  const principal = await interactiveTaskLaunchPrincipal();
  const rows = await Promise.all([task(), task()]);
  const accepted = [];

  for (const row of rows)
    accepted.push(
      await acceptInteractiveTaskLaunch(
        database.db,
        principal,
        {
          taskId: row.id,
          expectedTaskRevision: row.revision,
          expectedSettingsToken: await taskLaunchSettingsToken(
            database.db,
            row.id,
          ),
        },
        randomUUID(),
      ),
    );
  try {
    const claims = await Promise.all([
      claimTaskLaunchIntent(database.db, accepted[0].intentId),
      claimTaskLaunchIntent(database.db, accepted[0].intentId),
    ]);
    const winner = claims.find((claim) => claim !== null);

    expect(winner).toBeDefined();
    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(await countLiveRuns(database.db, "flow")).toBe(1);
    expect(
      await claimTaskLaunchIntent(database.db, accepted[1].intentId),
    ).toBeNull();
    const [current] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted[0].intentId));

    await cancelInteractiveTaskLaunch(
      database.db,
      principal,
      current.id,
      { expectedStateVersion: current.stateVersion },
      randomUUID(),
    );
    expect(await countLiveRuns(database.db, "flow")).toBe(0);
    await expect(
      advanceTaskLaunchPreparation(database.db, winner!, "checkout_ready"),
    ).rejects.toMatchObject({ details: { reason: "launch_worker_fenced" } });
    const next = await claimTaskLaunchIntent(database.db, accepted[1].intentId);

    expect(next).not.toBeNull();
    expect(next!.identity.runId).not.toBe(winner!.identity.runId);
  } finally {
    vi.unstubAllEnvs();
  }
});

it("LA09 expired preparation ownership reacquires the same identity and rejects stale publication", async () => {
  const row = await task();
  const accepted = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: row.id,
      expectedTaskRevision: row.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id),
    },
    randomUUID(),
  );
  const first = await claimTaskLaunchIntent(database.db, accepted.intentId);

  expect(first).not.toBeNull();
  await database.db
    .update(taskLaunchIntents)
    .set({ leaseExpiresAt: sql`clock_timestamp()+interval '20 milliseconds'` })
    .where(eq(taskLaunchIntents.id, accepted.intentId));
  await database.pool.query("SELECT pg_sleep(0.04)");
  await expect(renewTaskLaunchClaim(database.db, first!)).rejects.toMatchObject(
    { details: { reason: "launch_worker_fenced" } },
  );
  const successor = await claimTaskLaunchIntent(database.db, accepted.intentId);

  expect(successor).not.toBeNull();
  expect(successor!.identity).toEqual(first!.identity);
  expect(successor!.leaseToken).not.toBe(first!.leaseToken);
  await expect(
    advanceTaskLaunchPreparation(database.db, first!, "checkout_ready"),
  ).rejects.toMatchObject({ details: { reason: "launch_worker_fenced" } });
  await advanceTaskLaunchPreparation(database.db, successor!, "checkout_ready");
  const [current] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, accepted.intentId));

  expect(current.preparationPhase).toBe("checkout_ready");
});

async function reviewFlow(
  sourceFlowId: string = fixture.flowId,
  projectId?: string,
): Promise<string> {
  const [oldFlow] = await database.db
    .select()
    .from(flows)
    .where(eq(flows.id, sourceFlowId));
  const [oldRevision] = await database.db
    .select()
    .from(flowRevisions)
    .where(eq(flowRevisions.id, oldFlow.enabledRevisionId!));
  const flowId = randomUUID();
  const revisionId = randomUUID();
  const manifest = {
    schemaVersion: 1,
    name: "Explicit review",
    nodes: [
      {
        id: "review",
        type: "human",
        finish: {
          human: { decisions: ["approve"], commentsVar: "review_comments" },
        },
        transitions: { approve: "done" },
      },
    ],
  };

  await database.db
    .insert(flowRevisions)
    .values({ ...oldRevision, id: revisionId, flowRefId: flowId, manifest });
  await database.db.insert(flows).values({
    ...oldFlow,
    projectId: projectId ?? oldFlow.projectId,
    id: flowId,
    flowRefId: flowId,
    enabledRevisionId: revisionId,
    manifest,
  });

  return flowId;
}

it("LA01/04 binds manual delivery after negative triage through the real engine with its exact frozen runner and input", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  vi.stubEnv("MAISTER_DEFAULT_UNATTENDED_BUDGET_TOKENS", "");
  const row = await task();
  const flowId = await reviewFlow();

  await database.db
    .update(tasks)
    .set({ flowId, triageStatus: "flagged", triageFlagOrigin: "qualification" })
    .where(eq(tasks.id, row.id));
  const accepted = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: row.id,
      expectedTaskRevision: row.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id),
      brainContext: false,
      deliveryPolicy: {
        strategy: "publish_branch",
        push: "never",
        trigger: "manual",
        targetBranch: null,
      },
      executionPolicy: {
        preset: "unattended",
        overrides: { humanGate: "stop", permissions: "ask" },
      },
    },
    randomUUID(),
  );

  vi.stubEnv("MAISTER_DEFAULT_UNATTENDED_BUDGET_TOKENS", "2000");

  try {
    const receipt = await dispatchTaskLaunchIntent(
      database.db,
      accepted.intentId,
    );

    expect(receipt).toMatchObject({
      basis: "manual",
      state: "run_bound",
      runId: expect.any(String),
    });
    const [run] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, receipt.runId!));
    const [workspace] = await database.db
      .select()
      .from(workspaces)
      .where(eq(workspaces.runId, run.id));
    const sessions = await database.db
      .select()
      .from(runSessions)
      .where(eq(runSessions.runId, run.id));

    expect(run.taskAdmissionSnapshot).toMatchObject({
      version: 2,
      mode: "manual",
      intentId: accepted.intentId,
    });
    expect(workspace.baseCommit).toBe(accepted.snapshot.baseCommit);
    expect(run.deliveryPolicySnapshot).toMatchObject({
      strategy: "publish_branch",
      push: "on_success",
      trigger: "auto_on_ready",
    });
    expect(workspace.publishedBranch).toBeNull();
    expect(sessions.map((session) => session.runnerId)).toEqual([
      fixture.runnerId,
    ]);
    expect(await taskLaunchInputForRun(database.db, run)).toMatchObject({
      prompt: row.prompt,
      title: row.title,
    });
    expect(run.executionPolicy).toEqual({
      preset: "unattended",
      overrides: { humanGate: "stop", permissions: "ask" },
    });
    await expect
      .poll(
        async () =>
          (
            await database.db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, run.id))
          )[0]?.status,
        { timeout: 10_000 },
      )
      .toBe("NeedsInput");
    const commands = await database.pool.query(
      "SELECT kind FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
      [run.id],
    );

    expect(commands.rows).toEqual([]);
    const [committed] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(committed.dispatchReceipt).toMatchObject({
      runId: run.id,
      assignmentId: expect.any(String),
      assignmentEpoch: 1,
      inputDigest: committed.inputDigest,
      settingsDigest: committed.settingsDigest,
    });
    expect(new Date(committed.dispatchReceipt!.committedAt).getTime()).toBe(
      committed.dispatchCommittedAt!.getTime(),
    );
    await expect(
      database.db
        .update(taskLaunchIntents)
        .set({
          dispatchReceipt: {
            ...committed.dispatchReceipt!,
            assignmentEpoch: 2,
          },
        })
        .where(eq(taskLaunchIntents.id, committed.id)),
    ).rejects.toMatchObject({
      cause: { constraint: "task_launch_dispatch_receipt_immutable" },
    });
    await database.db.transaction(async (tx) => {
      expect(await abandonRunInTransaction(tx, run.id)).toBe(true);
    });
    const [settled] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(settled).toMatchObject({
      state: "settled",
      terminalOutcome: "Abandoned",
      dispatchReceipt: committed.dispatchReceipt,
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("LA06 explicit concurrent admission has a separate replay lane and never overwrites the ordinary request", async () => {
  const row = await task();
  const principal = await interactiveTaskLaunchPrincipal();
  const request = {
    taskId: row.id,
    expectedTaskRevision: row.revision,
    expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id),
  };
  const ordinaryKey = randomUUID();
  const ordinary = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    request,
    ordinaryKey,
  );

  await expect(
    acceptConcurrentInteractiveTaskLaunch(
      database.db,
      principal,
      request,
      ordinaryKey,
    ),
  ).rejects.toMatchObject({
    details: { reason: "launch_request_key_conflict" },
  });
  const concurrentKey = randomUUID();
  const concurrent = await acceptConcurrentInteractiveTaskLaunch(
    database.db,
    principal,
    request,
    concurrentKey,
  );

  expect(concurrent.intentId).not.toBe(ordinary.intentId);
  expect(
    await acceptConcurrentInteractiveTaskLaunch(
      database.db,
      principal,
      request,
      concurrentKey,
    ),
  ).toEqual(concurrent);
  const intents = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, row.id));

  expect(intents.map((intent) => intent.reservationLane).sort()).toEqual([
    "concurrent",
    "ordinary",
  ]);
  expect(
    intents.every(
      (intent) => intent.state === "queued" && intent.basis.kind === "manual",
    ),
  ).toBe(true);
  await expect(
    acceptInteractiveTaskLaunch(database.db, principal, request, randomUUID()),
  ).rejects.toMatchObject({ details: { reason: "launch_already_reserved" } });

  const first = await prepareTaskLaunchIntent(database.db, ordinary.intentId);
  const next = await prepareTaskLaunchIntent(database.db, concurrent.intentId);

  expect(first.state).toBe("run_bound");
  expect(next.state).toBe("run_bound");
  const [previous] = await database.db.select().from(runs).where(eq(runs.id, first.runId!));
  const current = await getLatestPrimaryRun(row.id, database.db);
  const byTask = await getLatestPrimaryRunsByTaskIds([row.id], database.db);

  expect(previous).toMatchObject({ executionRole: "primary", status: "Pending" });
  expect(current).toMatchObject({
    id: next.runId,
    executionRole: "primary",
    primaryAttemptNumber: previous.primaryAttemptNumber! + 1,
  });
  expect(byTask.get(row.id)?.id).toBe(next.runId);
  const detail = await getTaskDetail(fixture.projectId, row.number, fixture.userId);

  expect(detail?.latestFlowRun?.id).toBe(next.runId);

  // Replay both finish orders from the same pair of bound launches. Until
  // both settle, neither stale evidence nor an ordinary reservation can win.
  const db: Db = database.db;
  for (const [early, late] of [[first.runId!, next.runId!], [next.runId!, first.runId!]]) {
    const restore = new Error("restore the bound launches");

    await expect(db.transaction(async (tx) => {
      // Terminal launch settlement normally runs when the finish transaction commits.
      await tx.execute(sql`SET CONSTRAINTS runs_settle_task_launch IMMEDIATE`);
      const finish = async (runId: string): Promise<void> => {
        await tx.update(workspaces).set({ promotionState: "done" }).where(eq(workspaces.runId, runId));
        await tx.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));
      };
      const complete = () => completeTaskInTransaction(row.id, fixture.projectId,
        { actor: { type: "user", id: fixture.userId } }, tx);

      await finish(early);
      await expect(complete()).rejects.toMatchObject({
        details: early === first.runId
          ? { reason: "run_not_done", runId: next.runId }
          : { reason: "competing_reservation" },
      });
      await finish(late);
      await expect(complete()).resolves.toMatchObject({ status: "Done", runId: next.runId });
      throw restore;
    })).rejects.toBe(restore);
  }
});

it("LA13 resolves a project Flow ref centrally while preserving the original request for replay", async () => {
  const row = await task();
  const [sourceFlow] = await database.db
    .select()
    .from(flows)
    .where(eq(flows.id, fixture.flowId));
  const [sourceRevision] = await database.db
    .select()
    .from(flowRevisions)
    .where(eq(flowRevisions.id, sourceFlow.enabledRevisionId!));
  const flowId = randomUUID();
  const revisionId = randomUUID();
  const flowRefId = "aif-bugfix";

  await database.db
    .insert(flowRevisions)
    .values({ ...sourceRevision, id: revisionId, flowRefId });
  await database.db.insert(flows).values({
    ...sourceFlow,
    id: flowId,
    flowRefId,
    enabledRevisionId: revisionId,
  });
  const request = {
    taskId: row.id,
    expectedTaskRevision: row.revision,
    flowId: flowRefId,
    expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id, {
      flowId: flowRefId,
    }),
  };
  const key = randomUUID();
  const principal = await interactiveTaskLaunchPrincipal();
  const receipt = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    request,
    key,
  );

  expect(receipt.snapshot.flowId).toBe(flowId);
  expect(
    (await database.db.select().from(tasks).where(eq(tasks.id, row.id)))[0]
      .flowId,
  ).toBe(flowId);
  expect(
    await acceptInteractiveTaskLaunch(database.db, principal, request, key),
  ).toEqual(receipt);
  await expect(
    taskLaunchSettingsToken(database.db, row.id, {
      flowId: "foreign-only-flow",
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "flow_unavailable" },
  });
});

it("LA07 releases a pre-dispatch capacity reservation and later reuses the same bound Run without Git replay", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "2");
  const principal = await interactiveTaskLaunchPrincipal();
  const flowId = await reviewFlow();
  const rows = await Promise.all([task(), task()]);
  const accepted = [];

  try {
    for (const row of rows) {
      accepted.push(
        await acceptInteractiveTaskLaunch(
          database.db,
          principal,
          {
            taskId: row.id,
            expectedTaskRevision: row.revision,
            flowId,
            expectedSettingsToken: await taskLaunchSettingsToken(
              database.db,
              row.id,
              { flowId },
            ),
          },
          randomUUID(),
        ),
      );
    }
    const firstClaim = await claimTaskLaunchIntent(
      database.db,
      accepted[0].intentId,
    );

    expect(firstClaim).not.toBeNull();
    await launchAcceptedTaskRun(
      await acceptedTaskLaunchExecution(database.db, firstClaim!),
      database.db,
    );
    const [firstBound] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted[0].intentId));
    const prepared = taskLaunchReceipt(firstBound);

    const fence = await acquireRepositoryMutationFence(fixture.repo);

    try {
      await dispatchBoundTaskLaunchIntent(database.db, prepared.intentId);
      const [waiting] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, prepared.intentId));
      const transitions = await launchTransitionCount(waiting.id);

      expect(waiting).toMatchObject({
        state: "run_bound",
        reason: "operation_busy",
        dispatchCommittedAt: null,
      });
      await waitForLaunchDue(waiting.id);
      await dispatchBoundTaskLaunchIntent(database.db, waiting.id);
      const [renewed] = await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, waiting.id));

      expect(renewed.stateVersion).toBe(waiting.stateVersion);
      expect(renewed.dueAt!.getTime()).toBeGreaterThan(
        waiting.dueAt!.getTime(),
      );
      expect(await launchTransitionCount(waiting.id)).toBe(transitions);
    } finally {
      await fence.release();
    }
    await prepareTaskLaunchIntent(database.db, accepted[1].intentId);
    expect(await countLiveRuns(database.db, "flow")).toBe(2);
    vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "1");
    expect(
      await tryStartRun(prepared.runId!, { db: database.db }),
    ).toMatchObject({ started: false });
    const [queued] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, prepared.intentId));

    expect(queued).toMatchObject({
      state: "queued",
      reason: "launch_capacity_wait",
      runId: prepared.runId,
      dispatchCommittedAt: null,
      preparationPhase: "run_bound",
    });
    expect(await countLiveRuns(database.db, "flow")).toBe(1);
    const [other] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted[1].intentId));

    await cancelInteractiveTaskLaunch(
      database.db,
      principal,
      other.id,
      { expectedStateVersion: other.stateVersion },
      randomUUID(),
    );
    expect(await countLiveRuns(database.db, "flow")).toBe(0);
    startDurableWorkers();
    try {
      await expect
        .poll(
          async () => {
            const [current] = await database.db
              .select()
              .from(taskLaunchIntents)
              .where(eq(taskLaunchIntents.id, prepared.intentId));

            return (
              !!current.dispatchCommittedAt && current.runId === prepared.runId
            );
          },
          { timeout: 10_000 },
        )
        .toBe(true);
    } finally {
      await stopDurableWorkers();
    }
    await expect
      .poll(
        async () =>
          (
            await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, prepared.runId!))
          )[0]?.status,
        { timeout: 10_000 },
      )
      .toBe("NeedsInput");
    const attempts = await database.db
      .select()
      .from(runs)
      .where(eq(runs.taskId, rows[0].id));

    expect(attempts.map((run) => run.id)).toEqual([prepared.runId]);
    expect(
      (
        await database.db.select().from(tasks).where(eq(tasks.id, rows[0].id))
      )[0].attemptNumber,
    ).toBe(queued.preparationIdentity!.taskAttemptNumber);
    await database.db.transaction(async (tx) => {
      await abandonRunInTransaction(tx, prepared.runId!);
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("does not rearm a cancelled automatic launch through inline Flow changes", async () => {
  const db = database.db;
  const row = await task();
  const otherFlow = await reviewFlow();
  const principal = await interactiveTaskLaunchPrincipal();
  const qualification = await prepareTaskQualification(db, {
    projectId: fixture.projectId,
    taskId: row.id,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      routing: { targetKind: "flow", flowId: fixture.flowId, enqueue: true },
    },
  });
  const published = await db.transaction(qualification.apply);
  const candidates = async () =>
    (await loadC2CandidateRows(db, "flow")).map(({ taskId }) => taskId);
  const cancel = async (intentId: string) => {
    const [intent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, intentId));

    await cancelInteractiveTaskLaunch(
      db,
      principal,
      intentId,
      { expectedStateVersion: intent.stateVersion },
      randomUUID(),
    );
  };

  expect(await candidates()).toContain(row.id);
  const automatic = await enqueueQualifiedAutomaticTaskLaunch(db, row.id);

  expect(automatic).toMatchObject({ state: "queued", runId: null });
  await cancel(automatic!.intentId);
  expect(await candidates()).not.toContain(row.id);
  for (const flowId of [otherFlow, fixture.flowId]) {
    const [current] = await db.select().from(tasks).where(eq(tasks.id, row.id));
    const manual = await acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: row.id,
        expectedTaskRevision: current.revision,
        flowId,
        expectedSettingsToken: await taskLaunchSettingsToken(db, row.id, {
          flowId,
        }),
      },
      randomUUID(),
    );

    await cancel(manual.intentId);
  }
  expect(await candidates()).not.toContain(row.id);
  expect(await enqueueQualifiedAutomaticTaskLaunch(db, row.id)).toBeNull();
  const [current] = await db.select().from(tasks).where(eq(tasks.id, row.id));

  expect(current).toMatchObject({
    flowId: fixture.flowId,
    targetRevision: row.targetRevision + 2,
    currentQualificationId: published.qualificationId,
    launchMode: null,
    launchArmedAt: null,
    queueClaimedAt: null,
    triageStatus: null,
  });
});

it("LA03/09 preserves automatic origin limits in C1 while manual work uses reserved headroom", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  vi.stubEnv("MAISTER_MAX_CONCURRENT_RUNS", "1");
  vi.stubEnv("MAISTER_TASK_QUEUE_AUTO_RESERVE", "1");
  const flowId = await reviewFlow();
  const automatic = await task();
  const manual = await task();

  await database.db
    .update(tasks)
    .set({
      flowId,
      qualificationMode: "required",
      launchIntent: "triage_then_launch",
    })
    .where(eq(tasks.id, automatic.id));
  const qualification = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId: automatic.id,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      enqueue: true,
    },
  });

  await database.db.transaction(qualification.apply);

  try {
    const autoIntent = await enqueueQualifiedAutomaticTaskLaunch(
      database.db,
      automatic.id,
    );

    expect(autoIntent).toMatchObject({
      basis: "automatic",
      state: "queued",
      runId: null,
    });
    expect(
      await enqueueQualifiedAutomaticTaskLaunch(database.db, automatic.id),
    ).toEqual(autoIntent);
    const manualIntent = await acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      {
        taskId: manual.id,
        expectedTaskRevision: manual.revision,
        flowId,
        expectedSettingsToken: await taskLaunchSettingsToken(
          database.db,
          manual.id,
          { flowId },
        ),
      },
      randomUUID(),
    );
    const first = await promoteNextPending({ db: database.db });

    expect(first.promotedRunId).not.toBeNull();
    expect(
      (
        await database.db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, manualIntent.intentId))
      )[0].runId,
    ).toBe(first.promotedRunId);
    expect(
      (
        await database.db
          .select()
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, autoIntent!.intentId))
      )[0].state,
    ).toBe("queued");
    expect(await countLiveAutoFlowRuns(database.db, fixture.projectId)).toBe(0);
    await expect
      .poll(
        async () =>
          (
            await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, first.promotedRunId!))
          )[0]?.status,
        { timeout: 10_000 },
      )
      .toBe("NeedsInput");
    await database.db.transaction(async (tx) => {
      await abandonRunInTransaction(tx, first.promotedRunId!);
    });
    vi.stubEnv("MAISTER_TASK_QUEUE_AUTO_RESERVE", "0");
    const second = await promoteNextPending({ db: database.db });

    expect(second.promotedRunId).not.toBeNull();
    expect(await countLiveAutoFlowRuns(database.db, fixture.projectId)).toBe(1);
    await expect
      .poll(
        async () =>
          (
            await database.db
              .select()
              .from(runs)
              .where(eq(runs.id, second.promotedRunId!))
          )[0]?.status,
        { timeout: 10_000 },
      )
      .toBe("NeedsInput");
    const [bound] = await database.db
      .select()
      .from(runs)
      .where(eq(runs.id, second.promotedRunId!));

    expect(bound.taskAdmissionSnapshot).toMatchObject({
      version: 2,
      mode: "required",
      intentId: autoIntent!.intentId,
    });
    await database.db
      .update(tasks)
      .set({ prompt: "A future revision", revision: automatic.revision + 1 })
      .where(eq(tasks.id, automatic.id));
    expect((await taskLaunchInputForRun(database.db, bound))?.prompt).toBe(
      automatic.prompt,
    );
    await database.db.transaction(async (tx) => {
      await abandonRunInTransaction(tx, second.promotedRunId!);
    });
  } finally {
    vi.unstubAllEnvs();
  }
});

it("LA03 keeps concurrent manual selection when later qualification publishes and durably records the unapplied proposal", async () => {
  const row = await task();
  const proposedFlowId = await reviewFlow();
  const prepared = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId: row.id,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      flowId: proposedFlowId,
      enqueue: true,
    },
  });
  const accepted = await acceptConcurrentInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: row.id,
      expectedTaskRevision: row.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id),
    },
    randomUUID(),
  );
  const publication = await database.db.transaction(prepared.apply);
  const [current] = await database.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, row.id));
  const activity = await database.pool.query(
    "SELECT payload FROM task_activity WHERE task_id=$1 AND event_kind='triage_set'",
    [row.id],
  );

  expect(current).toMatchObject({
    flowId: row.flowId,
    runnerId: row.runnerId,
    launchMode: null,
    currentQualificationId: publication.qualificationId,
  });
  expect(activity.rows).toEqual([
    expect.objectContaining({
      payload: expect.objectContaining({
        routingApplication: {
          outcome: "not_applied_active_launch",
          intentId: accepted.intentId,
          consumedConsent: false,
          proposal: {
            targetKind: "flow",
            flowId: proposedFlowId,
            runnerId: fixture.runnerId,
            attachmentId: null,
            expectedLinkRevision: null,
            baseBranch: null,
            routeDigest: null,
            enqueue: true,
          },
        },
      }),
    }),
  ]);
  expect(
    await enqueueQualifiedAutomaticTaskLaunch(database.db, row.id),
  ).toBeNull();
  expect(
    (
      await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.taskId, row.id))
    ).map((intent) => intent.id),
  ).toEqual([accepted.intentId]);
});

it("LA08 as-plan child Flow acceptance retains parent admission and a durable queued receipt across event redelivery", async () => {
  const parentTask = await task();
  const parentIntent = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: parentTask.id,
      expectedTaskRevision: parentTask.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        parentTask.id,
      ),
    },
    randomUUID(),
  );
  const parent = await prepareTaskLaunchIntent(
    database.db,
    parentIntent.intentId,
  );

  expect(parent).toHaveProperty("runId");
  if (!parent || !("runId" in parent) || !parent.runId)
    throw new Error("Fixture parent was not prepared");
  expect((await tryStartRun(parent.runId, { db: database.db })).started).toBe(
    true,
  );
  const admittedParentRunId = parent.runId;
  const child = await task();

  await database.db
    .update(tasks)
    .set({ delegationSpec: { kind: "flow", flowId: fixture.flowId } })
    .where(eq(tasks.id, child.id));
  await addTaskRelation(
    {
      projectId: fixture.projectId,
      fromTaskId: parentTask.id,
      toTaskId: child.id,
      kind: "parent_of",
      actor: { type: "system", id: null },
    },
    database.db,
  );
  await database.db.transaction((tx) =>
    establishExecutionChildAdmission(tx as unknown as Db, {
      projectId: fixture.projectId,
      parentRunId: admittedParentRunId,
      childTaskId: child.id,
      planRevision: "plan-v1",
    }),
  );
  await database.db
    .update(tasks)
    .set({ launchMode: "auto" })
    .where(eq(tasks.id, child.id));
  const [event] = await database.db
    .insert(domainEvents)
    .values({
      projectId: fixture.projectId,
      taskId: null,
      runId: parent.runId,
      kind: "run.done",
      actorType: "system",
      actorId: null,
      occurredAt: new Date(),
      payload: { runKind: "flow", parentRunId: parent.runId },
    })
    .returning();
  const consumer = buildAutoLaunchRunPlanConsumer({ db: database.db });

  await consumer.handle([event]);
  await consumer.handle([event]);
  const intents = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, child.id));

  expect(intents).toHaveLength(1);
  expect(intents[0]).toMatchObject({
    state: "queued",
    basis: { kind: "execution_child", parent: { parentRunId: parent.runId } },
    settingsSnapshot: { serverExecution: { kind: "execution_plan" } },
  });
  expect(
    await database.db.select().from(runs).where(eq(runs.taskId, child.id)),
  ).toHaveLength(0);
  const sibling = await task();

  await database.db
    .update(tasks)
    .set({ delegationSpec: { kind: "flow", flowId: fixture.flowId } })
    .where(eq(tasks.id, sibling.id));
  await addTaskRelation(
    {
      projectId: fixture.projectId,
      fromTaskId: parentTask.id,
      toTaskId: sibling.id,
      kind: "parent_of",
      actor: { type: "system", id: null },
    },
    database.db,
  );
  await database.db.transaction((tx) =>
    establishExecutionChildAdmission(tx as unknown as Db, {
      projectId: fixture.projectId,
      parentRunId: admittedParentRunId,
      childTaskId: sibling.id,
      planRevision: "plan-v1",
    }),
  );
  await database.db
    .update(tasks)
    .set({ launchMode: "auto" })
    .where(eq(tasks.id, sibling.id));
  await consumer.handle([event]);
  const [siblingIntent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, sibling.id));

  const hogId = randomUUID();

  await database.db.insert(runs).values({
    id: hogId,
    flowVersion: "v1",
    flowRevision: "capacity-fixture",
    projectId: fixture.projectId,
    runKind: "agent",
    agentWorkspace: "none",
    parentRunId: admittedParentRunId,
    rootRunId: admittedParentRunId,
    status: "Running",
  });
  vi.stubEnv("MAISTER_MAX_ORCHESTRATOR_FANOUT", "1");
  expect(await claimTaskLaunchIntent(database.db, intents[0].id)).toBeNull();
  const [waiting] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, intents[0].id));

  expect(waiting).toMatchObject({
    state: "queued",
    reason: "launch_parent_capacity_wait",
    preparationIdentity: null,
    attempts: 0,
  });
  const waitingTransitions = await launchTransitionCount(waiting.id);

  await waitForLaunchDue(waiting.id);
  expect(await claimTaskLaunchIntent(database.db, waiting.id)).toBeNull();
  const [renewedWaiting] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, waiting.id));

  expect(renewedWaiting.stateVersion).toBe(waiting.stateVersion);
  expect(renewedWaiting.dueAt!.getTime()).toBeGreaterThan(
    waiting.dueAt!.getTime(),
  );
  expect(await launchTransitionCount(waiting.id)).toBe(waitingTransitions);
  await database.db
    .update(runs)
    .set({ status: "Done" })
    .where(eq(runs.id, hogId));
  await waitForLaunchDue(intents[0].id);
  const claim = await claimTaskLaunchIntent(database.db, intents[0].id);

  if (!claim) throw new Error("Child fixture did not claim");
  expect(await claimTaskLaunchIntent(database.db, siblingIntent.id)).toBeNull();
  const [reservedSibling] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, siblingIntent.id));

  expect(reservedSibling).toMatchObject({
    state: "queued",
    reason: "launch_parent_capacity_wait",
    preparationIdentity: null,
  });
  const prepared = await launchAcceptedTaskRun(
    await acceptedTaskLaunchExecution(database.db, claim),
    database.db,
  );

  expect(prepared).toHaveProperty("runId");
  if (!prepared?.runId) throw new Error("Child fixture did not prepare");
  const [childRun] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, prepared.runId));

  expect(childRun).toMatchObject({
    parentRunId: parent.runId,
    rootRunId: parent.runId,
    taskAdmissionSnapshot: {
      version: 2,
      mode: "execution_child",
      basis: "execution_child",
      parent: { parentRunId: parent.runId },
    },
  });
  await writeDelegationBoundsIfChanged(database.db, admittedParentRunId, {
    instance: currentInstanceCeilings(),
    engineMin: "3.10.0",
    declared: { max_active_children: 1 },
    nodeId: "check",
    nodeAttemptId: randomUUID(),
  });
  const activeSiblingId = randomUUID();

  await database.db.insert(runs).values({
    id: activeSiblingId,
    flowVersion: "v1",
    flowRevision: "active-capacity-fixture",
    projectId: fixture.projectId,
    runKind: "agent",
    agentWorkspace: "none",
    parentRunId: admittedParentRunId,
    rootRunId: admittedParentRunId,
    status: "Running",
  });
  expect((await tryStartRun(childRun.id, { db: database.db })).started).toBe(
    false,
  );
  const unrelatedTask = await task();
  const unrelatedFlowId = await reviewFlow();
  const unrelated = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId: unrelatedTask.id,
      expectedTaskRevision: unrelatedTask.revision,
      flowId: unrelatedFlowId,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        unrelatedTask.id,
        { flowId: unrelatedFlowId },
      ),
    },
    randomUUID(),
  );
  const workers = startDurableWorkers();

  try {
    await expect
      .poll(
        async () => {
          const [current] = await database.db
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, unrelated.intentId));

          return !!current.dispatchCommittedAt;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
    expect(workers.taskLaunch.health()).toEqual({
      state: "running",
      reason: null,
    });
    await stopDurableWorkers();
    const [blocked] = await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, intents[0].id));
    // The retry can become due before the stopped worker's state is observed.
    const deadline = await database.pool.query<{ deferred: boolean }>(
      "SELECT due_at > updated_at AS deferred FROM task_launch_intents WHERE id=$1",
      [blocked.id],
    );

    expect(blocked).toMatchObject({
      state: "queued",
      reason: "launch_capacity_wait",
      attempts: 0,
      runId: childRun.id,
    });
    expect(deadline.rows[0].deferred).toBe(true);
    expect(
      await database.db
        .select()
        .from(runs)
        .where(eq(runs.taskLaunchIntentId, blocked.id)),
    ).toHaveLength(1);
    expect(
      (await database.db.select().from(runs).where(eq(runs.id, childRun.id)))[0]
        .status,
    ).toBe("Pending");
    expect(
      (
        await database.pool.query<{ n: number }>(
          "SELECT count(*)::int n FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt')",
          [childRun.id],
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    await stopDurableWorkers();
    await abandonWorkerRuns([unrelated.intentId]);
    await database.db
      .update(runs)
      .set({ status: "Done" })
      .where(eq(runs.id, activeSiblingId));
  }
  startDurableWorkers();
  try {
    await expect
      .poll(
        async () => {
          const [current] = await database.db
            .select()
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, intents[0].id));

          return !!current.dispatchCommittedAt && current.runId === childRun.id;
        },
        { timeout: 10_000 },
      )
      .toBe(true);
  } finally {
    await stopDurableWorkers();
  }

  await consumer.handle([event]);
  expect(
    await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, child.id)),
  ).toHaveLength(1);
});

it("LA09 legacy public Flow allocators cannot create an untraced root even with current qualification", async () => {
  const row = await task();
  const qualification = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId: row.id,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
    },
  });

  await database.db.transaction(qualification.apply);
  const input = { taskId: row.id, flowId: fixture.flowId };
  const context = { actorUserId: fixture.userId, authorize: async () => {} };

  await expect(launchRun(input, context, database.db)).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "task_launch_intent_required" },
  });
  await expect(
    launchRunStaged(input, context, database.db).next(),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "task_launch_intent_required" },
  });
  expect(
    await database.db.select().from(runs).where(eq(runs.taskId, row.id)),
  ).toHaveLength(0);
  expect(
    (await database.db.select().from(tasks).where(eq(tasks.id, row.id)))[0]
      .attemptNumber,
  ).toBe(row.attemptNumber);
});

it("LA04 freezes the actual revision manifest between preview, acceptance and runtime readers", async () => {
  const [original] = await database.db
    .select()
    .from(flows)
    .where(eq(flows.id, fixture.flowId));
  const [revision] = await database.db
    .select()
    .from(flowRevisions)
    .where(eq(flowRevisions.id, original.enabledRevisionId!));
  const flowId = randomUUID();
  const revisionId = randomUUID();

  await database.db
    .insert(flowRevisions)
    .values({ ...revision, id: revisionId, flowRefId: flowId });
  await database.db.insert(flows).values({
    ...original,
    id: flowId,
    flowRefId: flowId,
    enabledRevisionId: revisionId,
  });
  const row = await task();
  const request = {
    taskId: row.id,
    flowId,
    expectedTaskRevision: row.revision,
    expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id, {
      flowId,
    }),
  };
  const changed = {
    schemaVersion: 1,
    name: "Changed actual behavior",
    nodes: [
      {
        id: "check",
        type: "cli",
        action: { command: "false" },
        transitions: { success: "done" },
      },
    ],
  };

  // Keep the old stored digest deliberately: the preview fence must cover the actual manifest bytes.
  await database.db
    .update(flowRevisions)
    .set({ manifest: changed })
    .where(eq(flowRevisions.id, revisionId));
  await expect(
    acceptInteractiveTaskLaunch(
      database.db,
      await interactiveTaskLaunchPrincipal(),
      request,
      randomUUID(),
    ),
  ).rejects.toMatchObject({ details: { reason: "launch_settings_changed" } });
  const principal = await interactiveTaskLaunchPrincipal();
  const currentRequest = {
    ...request,
    expectedSettingsToken: await taskLaunchSettingsToken(database.db, row.id, {
      flowId,
    }),
  };
  const blocker = await database.pool.connect();
  let blockerOpen = true;
  let accepted: Awaited<ReturnType<typeof acceptInteractiveTaskLaunch>>;

  try {
    await blocker.query("BEGIN");
    await blocker.query("LOCK TABLE task_launch_intents IN SHARE MODE");
    const acceptance = acceptInteractiveTaskLaunch(
      database.db,
      principal,
      currentRequest,
      randomUUID(),
    );

    await expect
      .poll(
        async () =>
          Number(
            (
              await database.pool.query(
                "SELECT count(*) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%insert into%task_launch_intents%' ",
              )
            ).rows[0].n,
          ),
        { timeout: 10_000 },
      )
      .toBe(1);
    const mutation = database.db
      .update(flowRevisions)
      .set({ manifest: revision.manifest })
      .where(eq(flowRevisions.id, revisionId))
      .then(
        () => ({ error: null }),
        (error: unknown) => ({ error }),
      );

    await expect
      .poll(
        async () =>
          Number(
            (
              await database.pool.query(
                "SELECT count(*) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND query ILIKE '%update%flow_revisions%' ",
              )
            ).rows[0].n,
          ),
        { timeout: 10_000 },
      )
      .toBe(1);
    await blocker.query("COMMIT");
    blockerOpen = false;
    accepted = await acceptance;
    expect(await mutation).toMatchObject({
      error: {
        cause: { constraint: "flow_revisions_referenced_manifest_immutable" },
      },
    });
  } finally {
    if (blockerOpen) await blocker.query("ROLLBACK");
    blocker.release();
  }
  expect(
    (
      await database.db
        .select()
        .from(flowRevisions)
        .where(eq(flowRevisions.id, revisionId))
    )[0].manifest,
  ).toEqual(changed);
  expect(
    (
      await database.db
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, accepted.intentId))
    )[0].state,
  ).toBe("queued");
});

it.each([
  ["detach", "Done"], ["upgrade", "Done"],
  ["detach", "Crashed"], ["upgrade", "Crashed"],
] as const)(
  "package %s protects a live primary launch and preserves its %s Flow witness and manifest",
  async (operation, status) => {
    const db: Db = database.db;
    const name = `history-${operation}-${status.toLowerCase()}`;
    const home = vi.spyOn(os, "homedir").mockReturnValue(root);

    onTestFinished(() => { home.mockRestore(); });
    const install = async (version: string, member: string) => {
      const source = path.join(root, name, version);

      await mkdir(path.join(source, member), { recursive: true });
      await writeFile(path.join(source, member, "flow.yaml"),
        `schemaVersion: 1\nname: ${member}\ncompat: {engine_min: 3.0.0}\nnodes:\n  - id: check\n    type: cli\n    retry_safe: true\n    action: {command: echo ok}\n    transitions: {success: done}\n`);
      await writeFile(path.join(source, "maister-package.yaml"),
        `schemaVersion: 1\nname: ${name}\nflows: [{id: ${member}, path: ${member}}]\n`);

      return installPackageRevision({ source, version, trustStatus: "trusted", db });
    };
    const project = { db, projectId: fixture.projectId, projectSlug: fixture.projectId, workspaceRoot: fixture.repo };
    const original = await install("v1", "original");
    const attachment = await attachPackage({ ...project, packageInstallId: original.id });

    if (!attachment) throw new Error("Missing package attachment");
    const { attachmentId, memberFlows: [{ flowRowId }] } = attachment;
    const replacement = operation === "upgrade" ? await install("v2", "replacement") : null;
    const removeMember = () => replacement
      ? upgradeAttachment({ ...project, attachmentId, packageInstallId: replacement.id })
      : detachPackage({ ...project, attachmentId });
    const row = await task(flowRowId);
    const accepted = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      taskId: row.id,
      expectedTaskRevision: row.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(db, row.id),
    }, randomUUID());
    const bound = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    const runId = bound.runId!;
    const before = await getLatestPrimaryRun(row.id, db);
    const manifest = await loadRunManifest(runId, db);

    expect(before).toMatchObject({
      id: runId, status: "Pending", flowId: flowRowId, flowRevisionId: expect.any(String),
      executionRole: "primary", executionWitness: { targetKind: "flow", flowId: flowRowId },
    });
    expect(manifest).toMatchObject({ compatible: true, flowId: flowRowId });
    await expect(db.update(runs).set({ flowId: null }).where(eq(runs.id, runId)))
      .rejects.toMatchObject({ cause: { code: "23514", constraint: "runs_primary_execution_immutable" } });
    await expect(removeMember()).rejects.toMatchObject({
      code: "PRECONDITION", details: { reason: "package_run_pinned" },
    });
    if (status === "Done") {
      await db.transaction(async (tx) => {
        await tx.update(runs).set({ status, endedAt: new Date() }).where(eq(runs.id, runId));
        await releaseAssignmentForRun(tx, runId, "done");
      });
    } else {
      const dispatch = await firstDispatch.prepareTaskLaunchFirstDispatch(db, runId);

      if (!dispatch) throw new Error("Missing primary launch dispatch");
      await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await dispatch.apply(tx);
        await tx.update(runs).set({ status: "Running", currentStepId: "check" }).where(eq(runs.id, runId));
      });
      await crashRunningRun(runId, "agent-session-gone", { db });
      await archiveWorkbench(runId);
    }
    await expect(removeMember()).resolves.toEqual(replacement ? { upgraded: true } : { detached: true });
    expect(await db.select().from(flows).where(eq(flows.id, flowRowId))).toEqual([]);
    const [unassigned] = await db.select().from(tasks).where(eq(tasks.id, row.id));

    expect(unassigned).toMatchObject({ flowId: null, targetRevision: row.targetRevision + 1 });
    await expect(db.update(runs).set({ flowRevisionId: null }).where(eq(runs.id, runId)))
      .rejects.toMatchObject({ cause: { code: "23514", constraint: "runs_primary_execution_immutable" } });
    expect(await getLatestPrimaryRun(row.id, db)).toMatchObject({
      id: runId, status, flowId: null, flowRevisionId: before!.flowRevisionId,
      primaryAttemptNumber: before!.primaryAttemptNumber, executionWitness: before!.executionWitness,
    });
    expect(await loadRunManifest(runId, db)).toEqual(manifest);
    if (status === "Crashed") {
      await reattachWorkbench(runId);
      const principal = await interactiveTaskLaunchPrincipal();

      await expect(resumeCrashedRun(runId, {
        db, executionHosts: hostFixture.hosts,
        recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(principal),
      })).resolves.toEqual({ state: "redispatched" });
      expect(await getLatestPrimaryRun(row.id, db)).toMatchObject({
        id: runId, status: "Review", flowId: null, flowRevisionId: before!.flowRevisionId,
        primaryAttemptNumber: before!.primaryAttemptNumber, executionWitness: before!.executionWitness,
      });
      expect(await db.select({ nodeId: nodeAttempts.nodeId, status: nodeAttempts.status })
        .from(nodeAttempts).where(eq(nodeAttempts.runId, runId)))
        .toEqual([{ nodeId: "check", status: "Succeeded" }]);
      expect(await loadRunManifest(runId, db)).toEqual(manifest);
    }
  },
);

it("CAP-03 dispatches the same materialized Run after an attachment and an adoption while preserving independent authority", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  const db = database.db;
  const project = {
    db,
    projectId: fixture.projectId,
    projectSlug: fixture.projectId,
    workspaceRoot: root,
  };

  async function install(name: string, version: string) {
    const source = path.join(root, name + "-" + version);
    const skill = path.join(source, "bundle", "skills", name);

    await mkdir(skill, { recursive: true });
    await writeFile(path.join(skill, "SKILL.md"), name + " " + version);
    await writeFile(
      path.join(source, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${name}\ndelivery: {version: 1}\ncapabilities: [{id: ${name}-lib, path: bundle}]\n`,
    );

    return installPackageRevision({
      source,
      version,
      trustStatus: "trusted",
      db,
    });
  }
  const home = vi.spyOn(os, "homedir").mockReturnValue(root);

  onTestFinished(() => {
    home.mockRestore();
    vi.unstubAllEnvs();
  });
  const [target] = await db
    .insert(capabilityRecords)
    .values({
      id: randomUUID(),
      projectId: fixture.projectId,
      capabilityRefId: "issue-list",
      kind: "mcp",
      label: "Issue list",
      source: "project",
      agents: ["codex"],
      material: { transport: "http", url: "https://issues.example.org/mcp" },
    })
    .returning();
  const [binding] = await db
    .insert(projectMcpBindings)
    .values({
      id: randomUUID(),
      projectId: fixture.projectId,
      refId: target.capabilityRefId,
      targetKind: "project",
      targetId: target.id,
    })
    .returning();
  const original = await install("selected-library", "v1");
  const attachment = await attachPackage({
    ...project,
    packageInstallId: original.id,
  });
  const row = await task();
  const prepared = await prepareTaskLaunchRequest(
    db,
    interactiveTaskLaunchAuthority(await interactiveTaskLaunchPrincipal()),
    {
      taskId: row.id,
      expectedTaskRevision: row.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(db, row.id),
      autoPromote: false,
    },
    randomUUID(),
  );

  if (prepared.kind !== "prepared")
    throw new Error("Expected fresh launch preparation");
  const skillHashes = vi.spyOn(packageSkillTree, "packageSkillSourceDigest");

  try {
    await db
      .update(packageInstalls)
      .set({ trustStatus: "untrusted" })
      .where(eq(packageInstalls.id, original.id));
    await expect(commitPreparedTaskLaunch(db, prepared)).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "launch_settings_changed" },
    });
    expect(
      await db
        .select({ id: taskLaunchIntents.id })
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.taskId, row.id)),
    ).toEqual([]);
  } finally {
    await db
      .update(packageInstalls)
      .set({ trustStatus: "trusted" })
      .where(eq(packageInstalls.id, original.id));
  }
  const accepted = await commitPreparedTaskLaunch(db, prepared);

  expect(skillHashes).not.toHaveBeenCalled();
  skillHashes.mockRestore();
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, accepted.intentId));
  const [bundle] = await db
    .select({ installedPath: capabilityImports.installedPath })
    .from(capabilityImports)
    .where(eq(capabilityImports.packageInstallId, original.id));
  const skillPath = path.join(
    bundle.installedPath,
    "skills",
    "selected-library",
    "SKILL.md",
  );
  const bytes = await readFile(skillPath);

  try {
    await writeFile(skillPath, "Changed after acceptance");
    await expect(
      assertFrozenTaskLaunchCurrent(
        db,
        intent,
        preparePackageDeliveryCapture().prepare,
      ),
    ).rejects.toMatchObject({
      details: { reason: "launch_capabilities_changed" },
    });
  } finally {
    await writeFile(skillPath, bytes);
  }
  const bound = await prepareTaskLaunchIntent(db, accepted.intentId);

  expect(bound.state).toBe("run_bound");
  const runId = bound.runId!;
  const read = async () =>
    (await db.select().from(runs).where(eq(runs.id, runId)))[0];
  const frozen = (await read()).resolvedCapabilitySet;

  expect(frozen?.delivery?.packages).toContainEqual(
    expect.objectContaining({
      installId: original.id,
      skills: ["selected-library"],
    }),
  );

  const added = await install("later-library", "v1");

  await attachPackage({ ...project, packageInstallId: added.id });
  const replacement = await install("selected-library", "v2");

  await upgradeAttachment({
    ...project,
    attachmentId: attachment!.attachmentId,
    packageInstallId: replacement.id,
  });
  await db
    .update(projectMcpBindings)
    .set({ enabled: false })
    .where(eq(projectMcpBindings.id, binding.id));
  await expect(
    firstDispatch.prepareTaskLaunchFirstDispatch(db, runId),
  ).rejects.toMatchObject({
    details: { reason: "launch_capabilities_changed" },
  });
  await db
    .update(projectMcpBindings)
    .set({ enabled: true })
    .where(eq(projectMcpBindings.id, binding.id));
  await db
    .update(capabilityRecords)
    .set({
      material: { ...target.material, url: "https://changed.example.org/mcp" },
    })
    .where(eq(capabilityRecords.id, target.id));
  await expect(
    firstDispatch.prepareTaskLaunchFirstDispatch(db, runId),
  ).rejects.toMatchObject({
    details: { reason: "launch_capabilities_changed" },
  });
  await db
    .update(capabilityRecords)
    .set({ material: target.material })
    .where(eq(capabilityRecords.id, target.id));
  await dispatchBoundTaskLaunchIntent(db, accepted.intentId);
  const [decision] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, accepted.intentId));

  expect({
    committed: !!decision.dispatchCommittedAt,
    reason: decision.reason,
  }).toEqual({ committed: true, reason: null });
  await expect
    .poll(
      async () => {
        const current = await read();

        return { status: current.status, driverToken: current.flowDriverToken };
      },
      { timeout: 10_000 },
    )
    .toEqual({ status: "Review", driverToken: null });
  expect((await read()).resolvedCapabilitySet).toEqual(frozen);
});

it("IT-DTA-05 freezes assigned primary agent launches, versions attachment digest across preview/accept/dispatch, and refuses mismatched or concurrent primary targets", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();

  const seedWorktreeAgent = async (stem: string) => {
    const pkgId = randomUUID();
    const packageName = `dta05-${stem}-${pkgId.slice(0, 6)}`;
    const agentId = `${packageName}:${stem}`;
    const pkgDir = path.join(root, packageName);
    const sourcePath = path.join(pkgDir, "maister-agents", `${stem}.md`);

    await mkdir(path.dirname(sourcePath), { recursive: true });
    await writeFile(
      sourcePath,
      [
        "---",
        `name: ${stem}`,
        "description: Assigned worktree developer",
        "kind: code_delivery",
        "workspace: worktree",
        "mode: session",
        "platform_mcp: false",
        "triggers:",
        "  - manual",
        "risk_tier: standard",
        "---",
        "Implement the assigned task carefully.",
        "",
      ].join("\n"),
    );
    await db.insert(packageInstalls).values({
      id: pkgId,
      sourceUrl: `github.com/fixture/${packageName}`,
      name: packageName,
      versionLabel: "v1.0.0",
      resolvedRevision: "rev-1",
      manifest: {
        schema_version: 1,
        name: packageName,
        version: "1.0.0",
        compat: { engine_min: "3.18.0" },
      },
      manifestDigest: `digest-${packageName}`,
      installedPath: pkgDir,
      packageStatus: "Installed",
      trustStatus: "trusted",
    });
    await db.insert(projectPackageAttachments).values({
      id: randomUUID(),
      projectId: fixture.projectId,
      packageInstallId: pkgId,
      packageName,
    });
    await db.insert(agents).values({
      id: agentId,
      packageName,
      versionLabel: "v1.0.0",
      origin: "git",
      name: stem,
      description: "Assigned worktree developer",
      kind: "code_delivery",
      workspace: "worktree",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      sourcePath,
      enabled: true,
    });
    const linkId = randomUUID();

    await db.insert(agentProjectLinks).values({
      id: linkId,
      projectId: fixture.projectId,
      agentId,
      enabled: true,
      taskParticipation: "manual",
      memoryWritePolicy: "auto",
    });

    return { agentId, linkId, packageName };
  };

  const dev = await seedWorktreeAgent("developer");
  const peer = await seedWorktreeAgent("peer");

  const assignedTask = await insertAssignedTask(db, {
    id: randomUUID(),
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Direct assigned task",
    prompt: "Deliver code directly via assigned agent",
    flowId: null,
    assignedAgentLinkId: dev.linkId,
    targetRevision: 1,
    targetSource: "explicit",
  });

  // 1. Options preview without explicit agentId auto-resolves the assigned agent attachment.
  const options = await taskLaunchOptionsSnapshot(db, fixture.projectId, {
    taskId: assignedTask.id,
  });

  expect(options.target).toMatchObject({
    kind: "agent",
    agentId: dev.agentId,
    workspace: "worktree",
  });

  // 2. Mismatched targets, stale targetRevision, caller-supplied role, unsafe delivery policy, and concurrent lane are refused.
  await expect(
    taskLaunchOptionsSnapshot(db, fixture.projectId, {
      taskId: assignedTask.id,
      flowId: fixture.flowId,
    }),
  ).rejects.toMatchObject({ details: { reason: "assignment_changed" } });

  await expect(
    taskLaunchOptionsSnapshot(db, fixture.projectId, {
      taskId: assignedTask.id,
      agentId: peer.agentId,
    }),
  ).rejects.toMatchObject({ details: { reason: "assignment_changed" } });

  await expect(
    taskLaunchOptionsSnapshot(db, fixture.projectId, {
      taskId: assignedTask.id,
      agentId: dev.agentId,
      workspace: "none",
    }),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "cannot_downgrade_delivery_obligation" },
  });
  expect(await db.select().from(tasks).where(eq(tasks.id, assignedTask.id)))
    .toEqual([assignedTask]);
  expect(
    await db
      .select({ id: taskLaunchIntents.id })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, assignedTask.id)),
  ).toHaveLength(0);

  await expect(
    acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: assignedTask.id,
        expectedTaskRevision: assignedTask.revision,
        expectedTargetRevision: 0,
        expectedSettingsToken: options.settingsToken,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({ details: { reason: "assignment_changed" } });

  await expect(
    acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: assignedTask.id,
        expectedTaskRevision: assignedTask.revision,
        expectedTargetRevision: assignedTask.targetRevision,
        expectedSettingsToken: options.settingsToken,
        executionRole: "primary",
      } as never,
      randomUUID(),
    ),
  ).rejects.toMatchObject({ details: { reason: "launch_request_invalid" } });

  await expect(
    acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: assignedTask.id,
        expectedTaskRevision: assignedTask.revision,
        expectedTargetRevision: assignedTask.targetRevision,
        expectedSettingsToken: options.settingsToken,
        deliveryPolicy: {
          strategy: "merge",
          push: "on_success",
          trigger: "auto_on_ready",
          targetBranch: null,
        },
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    details: { reason: "delivery_policy_inconsistent" },
  });

  await expect(
    acceptConcurrentInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: assignedTask.id,
        expectedTaskRevision: assignedTask.revision,
        expectedTargetRevision: assignedTask.targetRevision,
        expectedSettingsToken: options.settingsToken,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    details: { reason: "concurrent_primary_agent_forbidden" },
  });

  // 3. Versioned attachment digest covers taskParticipation, promptOverride origin/hash, additionalMcpRefs, and memoryWritePolicy.
  const readLink = async () =>
    (
      await db
        .select()
        .from(agentProjectLinks)
        .where(eq(agentProjectLinks.id, dev.linkId))
    )[0];

  const baseLink = await readLink();
  const baseDigest = taskAgentAttachmentDigest(baseLink, {
    additionalMcpRefs: await loadTaskAgentAttachmentAdditionalMcpRefs(
      db,
      dev.linkId,
    ),
  });

  const driftCases: Array<{
    name: string;
    mutate: () => Promise<void>;
    restore: () => Promise<void>;
    expectedReason: string;
  }> = [
    {
      name: "taskParticipation off",
      mutate: async () => {
        await db
          .update(agentProjectLinks)
          .set({ taskParticipation: "off" })
          .where(eq(agentProjectLinks.id, dev.linkId));
      },
      restore: async () => {
        await db
          .update(agentProjectLinks)
          .set({ taskParticipation: "manual" })
          .where(eq(agentProjectLinks.id, dev.linkId));
      },
      expectedReason: "target_ineligible",
    },
    {
      name: "promptOverride",
      mutate: async () => {
        await db
          .update(agentProjectLinks)
          .set({ promptOverride: "Override persona instructions" })
          .where(eq(agentProjectLinks.id, dev.linkId));
      },
      restore: async () => {
        await db
          .update(agentProjectLinks)
          .set({ promptOverride: null })
          .where(eq(agentProjectLinks.id, dev.linkId));
      },
      expectedReason: "launch_settings_changed",
    },
    {
      name: "additionalMcpRefs",
      mutate: async () => {
        await db.insert(agentProjectMcpAdditions).values({
          linkId: dev.linkId,
          refId: "github-mcp",
        });
      },
      restore: async () => {
        await db
          .delete(agentProjectMcpAdditions)
          .where(eq(agentProjectMcpAdditions.linkId, dev.linkId));
      },
      expectedReason: "launch_settings_changed",
    },
    {
      name: "memoryWritePolicy",
      mutate: async () => {
        await db
          .update(agentProjectLinks)
          .set({ memoryWritePolicy: "review" })
          .where(eq(agentProjectLinks.id, dev.linkId));
      },
      restore: async () => {
        await db
          .update(agentProjectLinks)
          .set({ memoryWritePolicy: "auto" })
          .where(eq(agentProjectLinks.id, dev.linkId));
      },
      expectedReason: "launch_settings_changed",
    },
  ];

  for (const drift of driftCases) {
    await drift.mutate();
    try {
      const mutatedDigest = taskAgentAttachmentDigest(await readLink(), {
        additionalMcpRefs: await loadTaskAgentAttachmentAdditionalMcpRefs(
          db,
          dev.linkId,
        ),
      });

      expect(mutatedDigest, drift.name).not.toBe(baseDigest);
      await expect(
        acceptInteractiveTaskLaunch(
          db,
          principal,
          {
            taskId: assignedTask.id,
            expectedTaskRevision: assignedTask.revision,
            expectedTargetRevision: assignedTask.targetRevision,
            expectedSettingsToken: options.settingsToken,
          },
          randomUUID(),
        ),
      ).rejects.toMatchObject({ details: { reason: drift.expectedReason } });
    } finally {
      await drift.restore();
    }
  }

  // 4. Valid acceptance freezes primary executionWitness on intent + request, and replays idempotently.
  const requestKey = randomUUID();
  const receipt1 = await acceptInteractiveTaskLaunch(
    db,
    principal,
    {
      taskId: assignedTask.id,
      expectedTaskRevision: assignedTask.revision,
      expectedTargetRevision: assignedTask.targetRevision,
      expectedSettingsToken: options.settingsToken,
    },
    requestKey,
  );
  const receipt2 = await acceptInteractiveTaskLaunch(
    db,
    principal,
    {
      taskId: assignedTask.id,
      expectedTaskRevision: assignedTask.revision,
      expectedTargetRevision: assignedTask.targetRevision,
      expectedSettingsToken: options.settingsToken,
    },
    requestKey,
  );

  expect(receipt2).toEqual(receipt1);

  const [storedIntent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt1.intentId));
  const [storedRequest] = await db
    .select()
    .from(taskLaunchRequests)
    .where(eq(taskLaunchRequests.id, receipt1.intentId));

  const { AGENT_TASK_CONTRACT_SHA256 } = await import(
    "@/lib/run-results/agent-task-schema"
  );

  expect(storedIntent.executionWitness).toEqual({
    version: 1,
    role: "primary",
    targetKind: "agent",
    flowId: null,
    attachmentId: dev.linkId,
    targetRevision: 1,
    inputRevision: assignedTask.qualificationInputRevision,
    attachmentDigest: baseDigest,
    resultContractSha256: AGENT_TASK_CONTRACT_SHA256,
    predecessorRunId: null,
  });
  expect(storedRequest.executionWitness).toEqual(storedIntent.executionWitness);

  // 5. Post-acceptance drift in each versioned field fails first-dispatch verification without rebuilding.
  for (const drift of driftCases) {
    await drift.mutate();
    try {
      await expect(
        assertFrozenTaskAgentCurrent(db, storedIntent),
      ).rejects.toMatchObject({ details: { reason: drift.expectedReason } });
    } finally {
      await drift.restore();
    }
  }
  await expect(assertFrozenTaskAgentCurrent(db, storedIntent)).resolves.toBeUndefined();
});

it("caps transient EXECUTOR_UNAVAILABLE preparation retries at 3 and moves cleanly to held without hitting task_launch_intents_shape_check (23514)", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const targetTask = await task();
  const accepted = await acceptInteractiveTaskLaunch(
    db,
    principal,
    {
      taskId: targetTask.id,
      expectedTaskRevision: targetTask.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(db, targetTask.id),
    },
    randomUUID(),
  );

  const spy = vi
    .spyOn(runsService, "launchAcceptedTaskRun")
    .mockRejectedValue(
      new MaisterError("EXECUTOR_UNAVAILABLE", "transient supervisor timeout", {
        details: { reason: "timeout" },
      }),
    );

  try {
    // Attempt 1 -> queued, attempts = 1
    const r1 = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(r1.state).toBe("queued");
    const [row1] = await db
      .select({
        state: taskLaunchIntents.state,
        attempts: taskLaunchIntents.attempts,
        reason: taskLaunchIntents.reason,
        stateVersion: taskLaunchIntents.stateVersion,
      })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(row1).toMatchObject({
      state: "queued",
      attempts: 1,
      reason: "timeout",
    });

    // Attempt 2 -> queued, attempts = 2
    await db
      .update(taskLaunchIntents)
      .set({ dueAt: new Date(Date.now() - 1_000) })
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    const r2 = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(r2.state).toBe("queued");
    const [row2] = await db
      .select({
        state: taskLaunchIntents.state,
        attempts: taskLaunchIntents.attempts,
      })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(row2).toEqual({ state: "queued", attempts: 2 });

    // Attempt 3 -> held, attempts = 3 (exhausted within CHECK attempts BETWEEN 0 AND 3)
    await db
      .update(taskLaunchIntents)
      .set({ dueAt: new Date(Date.now() - 1_000) })
      .where(eq(taskLaunchIntents.id, accepted.intentId));
    const r3 = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(r3.state).toBe("held");
    const [row3] = await db
      .select({
        state: taskLaunchIntents.state,
        attempts: taskLaunchIntents.attempts,
        reason: taskLaunchIntents.reason,
        stateVersion: taskLaunchIntents.stateVersion,
      })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(row3).toMatchObject({
      state: "held",
      attempts: 3,
      reason: "timeout",
    });

    // Subsequent preparation poll on the held intent at attempts = 3 remains cleanly held at 3, no 23514 crash.
    const r4 = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(r4.state).toBe("held");
    const [row4] = await db
      .select({
        state: taskLaunchIntents.state,
        attempts: taskLaunchIntents.attempts,
        reason: taskLaunchIntents.reason,
      })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(row4).toEqual({
      state: "held",
      attempts: 3,
      reason: "timeout",
    });
  } finally {
    spy.mockRestore();
  }
});

it("PRIMARY_FLOW_SERVER_SOURCE_KINDS integration witness: scheduled_task server source stamps execution_role='primary' and primary_attempt_number on the bound Run", async () => {
  vi.stubEnv("MAISTER_WORKTREES_ROOT", `${root}/worktrees`);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", `${root}/runtime`);
  try {
    const db = database.db;
    const targetTask = await task();
    const qualification = await prepareTaskQualification(db, {
      projectId: fixture.projectId,
      taskId: targetTask.id,
      author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
      request: {
        requestKey: randomUUID(),
        expectedInputRevision: 1,
        expectedQualificationRevision: null,
        qualification: qualificationFixture(),
        enqueue: false,
      },
    });

    await db.transaction(qualification.apply);
    const now = new Date();
    const fireAt = new Date(
      Math.floor((now.getTime() - 60_000) / 60_000) * 60_000,
    );
    const createdAt = new Date(fireAt.getTime() - 120_000);
    const created = await createScheduledLaunch({
      projectId: fixture.projectId,
      taskId: targetTask.id,
      actorUserId: fixture.userId,
      idempotencyKey: `primary-witness-${randomUUID()}`,
      scheduledLocalTime: fireAt.toISOString().slice(0, 16),
      timezone: "UTC",
      launchRequest: { flowId: fixture.flowId },
      now: createdAt,
      db,
    });
    const claim = await claimScheduledLaunch({
      scheduledLaunchId: created.intent.id,
      projectId: fixture.projectId,
      source: "tick",
      now,
      db,
    });
    const source = await scheduledTaskLaunchSource(db, {
      scheduledLaunchId: created.intent.id,
      reservationId: claim.reservation.id,
      claimId: claim.claimId,
      claimFence: claim.claimFence,
    });
    const req = await serverTaskLaunchRequest(db, source, {
      taskId: targetTask.id,
      flowId: fixture.flowId,
    });
    const accepted = await acceptServerTaskLaunch(
      db,
      source,
      req,
      claim.reservation.id,
    );

    const [storedIntent] = await db
      .select({ executionWitness: taskLaunchIntents.executionWitness })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, accepted.intentId));

    expect(storedIntent.executionWitness).toMatchObject({
      version: 1,
      role: "primary",
      targetKind: "flow",
      flowId: fixture.flowId,
    });

    const bound = await prepareTaskLaunchIntent(db, accepted.intentId);

    expect(bound.state).toBe("run_bound");
    expect(bound.runId).toBe(claim.reservation.runId);
    const [boundRun] = await db
      .select({
        id: runs.id,
        executionRole: runs.executionRole,
        primaryAttemptNumber: runs.primaryAttemptNumber,
      })
      .from(runs)
      .where(eq(runs.id, bound.runId!));

    expect(boundRun).toEqual({
      id: claim.reservation.runId,
      executionRole: "primary",
      primaryAttemptNumber: claim.reservation.taskAttemptNumber,
    });

    const latest = await getLatestPrimaryRun(targetTask.id, db);

    expect(latest?.id).toBe(claim.reservation.runId);
    expect(latest?.executionRole).toBe("primary");
  } finally {
    vi.unstubAllEnvs();
  }
});
