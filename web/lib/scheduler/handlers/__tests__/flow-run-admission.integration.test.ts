import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { fork } from "node:child_process";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { access, mkdir, rm } from "node:fs/promises";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  projects,
  tasks,
  runs,
  schedulerJobs,
  taskLaunchIntents,
  runSchedules,
  scheduledTaskLaunches,
  scheduledTaskLaunchAttempts,
} from "@/lib/db/schema";
import { runScheduledFlowJob } from "@/lib/scheduler/handlers/flow-run";
import { claimDueJobs, recordJobAttemptStarted } from "@/lib/scheduler/jobs";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { qualificationFixture } from "@/test-support/task-qualification";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import {
  dispatchDueSchedules,
  dispatchScheduleNow,
} from "@/lib/run-schedules/dispatch";
import { createScheduledLaunch } from "@/lib/scheduled-launches/service";
import { dispatchDueScheduledLaunches } from "@/lib/scheduled-launches/dispatch";
import {
  claimTaskLaunchIntent,
  assertTaskLaunchFlowClaim,
} from "@/lib/tasks/launch-dispatch-claim";
import { acceptedTaskLaunchExecution } from "@/lib/tasks/launch-execution";
import { acquireRepositoryMutationFence } from "@/lib/project-config-persistence/repository-lock";
import { addWorktree } from "@/lib/worktree";
import { launchAcceptedTaskRun } from "@/lib/services/runs";

let database: StartedPostgresTestDb;
let db: Db;
let fixture: TaskLaunchFixture;
let root: string;
let sequence = 0;
let occupiedRunId: string;
const priorWorktrees = process.env.MAISTER_WORKTREES_ROOT;
const priorRuntime = process.env.MAISTER_RUNTIME_ROOT;
const priorCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "scheduled_flow_admission",
  });
  db = database.db;
  root = await mkdtempReal("scheduled-flow-admission-");
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  process.env.MAISTER_RUNTIME_ROOT = path.join(root, "manager");
  await mkdir(path.join(root, "manager"), { recursive: true });
  fixture = await seedTaskLaunchFixture(database, root);
  await fakeExecutionHosts(db);
  await db
    .update(projects)
    .set({ taskQualificationOverride: "legacy" })
    .where(eq(projects.id, fixture.projectId));
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
  occupiedRunId = randomUUID();
  await db.insert(runs).values({
    id: occupiedRunId,
    projectId: fixture.projectId,
    runKind: "flow",
    status: "Running",
    flowVersion: "fixture",
  });
}, 180_000);

afterAll(async () => {
  if (priorCap === undefined) delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
  else process.env.MAISTER_MAX_CONCURRENT_RUNS = priorCap;
  if (priorWorktrees === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = priorWorktrees;
  if (priorRuntime === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
  else process.env.MAISTER_RUNTIME_ROOT = priorRuntime;
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

async function claimedJob(): Promise<{
  taskId: string;
  target: Record<string, unknown>;
  source: { jobId: string; attemptId: string };
}> {
  const taskId = randomUUID();
  const jobId = randomUUID();
  const target = { taskId, runnerId: fixture.runnerId };

  await db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Scheduled change",
    prompt: "Pinned specification",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  await db.insert(schedulerJobs).values({
    id: jobId,
    projectId: fixture.projectId,
    jobKind: "flow_run",
    target,
    cadenceIntervalSeconds: 3600,
    nextRunAt: new Date(Date.now() - 1000),
  });
  const jobs = await claimDueJobs({ db, jobKind: "flow_run", now: new Date() });
  const job = jobs.find((candidate) => candidate.id === jobId);

  if (!job) throw new Error("Fixture did not acquire scheduled job");
  await recordJobAttemptStarted({ attemptId: job.attemptId, db });

  return { taskId, target, source: { jobId, attemptId: job.attemptId } };
}

// The existing handler ignores the second argument; the cutover makes this durable source explicit.
const executeJob: (
  target: Record<string, unknown>,
  source: { jobId: string; attemptId: string },
) => Promise<unknown> = runScheduledFlowJob;

it("a claimed scheduled root cannot inherit the legacy qualification exemption", async () => {
  const job = await claimedJob();

  await expect(executeJob(job.target, job.source)).rejects.toMatchObject({
    details: { reason: "qualification_required" },
  });
  expect(
    await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, job.taskId)),
  ).toEqual([]);
});

it("an accepted assessment queues one automatic fire under capacity and replay preserves its decision", async () => {
  const job = await claimedJob();
  const prepared = await prepareTaskQualification(db, {
    projectId: fixture.projectId,
    taskId: job.taskId,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      enqueue: false,
    },
  });

  await db.transaction(prepared.apply);
  await executeJob(job.target, job.source);
  await executeJob(job.target, job.source);
  const accepted = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, job.taskId));

  expect(accepted).toHaveLength(1);
  expect(accepted[0]).toMatchObject({
    state: "queued",
    runId: null,
    basis: { kind: "automatic" },
  });
  expect(
    await db.select().from(runs).where(eq(runs.taskId, job.taskId)),
  ).toEqual([]);
});

async function readyTask(): Promise<string> {
  const taskId = randomUUID();

  await db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Scheduled exact input",
    prompt: "Execute the approved specification",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  const prepared = await prepareTaskQualification(db, {
    projectId: fixture.projectId,
    taskId,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      enqueue: false,
    },
  });

  await db.transaction(prepared.apply);

  return taskId;
}

it("a queued recurring fire retains one logical occurrence across trigger replay and stale lease recovery", async () => {
  const taskId = await readyTask();
  const scheduleId = randomUUID();
  const now = new Date();

  await db.insert(runSchedules).values({
    id: scheduleId,
    projectId: fixture.projectId,
    taskId,
    name: "Explicit schedule",
    cronExpr: "*/5 * * * *",
    timezone: "UTC",
    overlapPolicy: "start_anyway",
    nextFireAt: new Date(now.getTime() - 60_000),
  });
  const first = await dispatchDueSchedules({ now });
  const [staged] = await db
    .select()
    .from(runSchedules)
    .where(eq(runSchedules.id, scheduleId));

  expect(first).toMatchObject({ fired: 0, acceptedWaiting: 1 });
  expect(staged).toMatchObject({
    lastFireOutcome: "dispatching",
    lastRunId: null,
  });
  expect(
    await dispatchScheduleNow(scheduleId, { actorUserId: fixture.userId }),
  ).toMatchObject({ outcome: "dispatching" });
  await db
    .update(runSchedules)
    .set({ updatedAt: new Date(now.getTime() - 400_000) })
    .where(eq(runSchedules.id, scheduleId));
  expect(await dispatchDueSchedules({ now: new Date() })).toMatchObject({
    fired: 0,
    acceptedWaiting: 1,
  });
  const [recovered] = await db
    .select()
    .from(runSchedules)
    .where(eq(runSchedules.id, scheduleId));

  const { deleteSchedule } = await import("@/lib/run-schedules/service");

  await expect(
    deleteSchedule(fixture.projectId, scheduleId, {
      actorUserId: fixture.userId,
      expectedRevision: 1,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: {
      reason: "schedule_admitted",
      occurrence: scheduleId + ":" + staged.lastFiredAt!.getTime(),
    },
  });
  expect(recovered.lastFiredAt).toEqual(staged.lastFiredAt);
  expect(recovered.nextFireAt).toEqual(staged.nextFireAt);
  expect(
    await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskId)),
  ).toHaveLength(1);
  expect(await db.select().from(runs).where(eq(runs.taskId, taskId))).toEqual(
    [],
  );
});

it("IT-EXAS-08 a one-time fire recovers its source lease without cleaning an owned checkout or changing the fixed allocation", async () => {
  const taskId = await readyTask();
  const now = new Date();
  const created = await createScheduledLaunch({
    projectId: fixture.projectId,
    taskId,
    actorUserId: fixture.userId,
    idempotencyKey: randomUUID(),
    scheduledLocalTime: new Date(now.getTime() - 60_000)
      .toISOString()
      .slice(0, 16),
    timezone: "UTC",
    launchRequest: { flowId: fixture.flowId, runnerId: fixture.runnerId },
    now: new Date(now.getTime() - 3600_000),
    db,
  });
  const id = created.intent.id;
  const slug = fixture.projectId;
  const child = fork(
    path.resolve("test-support/schedule-claim-worker.ts"),
    [slug, id],
    {
      execArgv: [
        "--import",
        "tsx",
        "--import",
        path.resolve("scripts/_register-shim.mjs"),
      ],
      env: { ...process.env, DB_URL: database.databaseUrl },
    },
  );
  const exit = once(child, "exit");
  let occurrence: unknown;

  try {
    [occurrence] = await Promise.race([
      once(child, "message", { signal: AbortSignal.timeout(30000) }),
      exit.then(() => {
        throw new Error("Worker exited before claim");
      }),
    ]);
  } finally {
    child.kill("SIGKILL");
    expect(await exit).toEqual([null, "SIGKILL"]);
  }
  const { issueToken } = await import("@/lib/tokens/issue");
  const { secret } = await issueToken(
    {
      tokenKind: "user",
      name: "schedule race",
      ownerUserId: fixture.userId,
      projectId: null,
      scopes: ["schedules:trigger", "schedules:manage", "schedules:read"],
    },
    db,
  );
  const { POST: cancel } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/cancel/route");
  const { POST: fire } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/run-now/route");
  const { PATCH } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/scheduled-launches/[scheduleId]/attempts/route");
  const address = { params: Promise.resolve({ slug, scheduleId: id }) };
  const url =
    "http://localhost/api/v1/ext/projects/" +
    slug +
    "/scheduled-launches/" +
    id;
  const headers = {
    authorization: "Bearer " + secret,
    "content-type": "application/json",
    "if-match": '"1"',
    "idempotency-key": randomUUID(),
  };
  const schedule = {
    taskId,
    timezone: "UTC",
    at: "2091-01-01T00:00:00Z",
    targetRevision: "0",
  };
  const losing = await Promise.all([
    cancel(new Request(url + "/cancel", { method: "POST", headers }), address),
    fire(new Request(url + "/run-now", { method: "POST", headers }), address),
    PATCH(
      new Request(url, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ schedule }),
      }),
      address,
    ),
  ]);

  for (const response of losing) {
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({
      details: { reason: "schedule_admitted", occurrence },
    });
  }
  await db
    .update(scheduledTaskLaunches)
    .set({ claimExpiresAt: new Date(Date.now() - 1) })
    .where(eq(scheduledTaskLaunches.id, id));
  const restarts = await Promise.all([
    dispatchDueScheduledLaunches({ db }),
    dispatchDueScheduledLaunches({ db }),
  ]);

  expect(restarts[0].recovered + restarts[1].recovered).toBe(1);
  const [reservation] = await db
    .select()
    .from(scheduledTaskLaunchAttempts)
    .where(eq(scheduledTaskLaunchAttempts.scheduledLaunchId, id));

  expect(reservation.id).toBe(occurrence);
  const scheduledClaim = { reservation, claimFence: reservation.claimFence };
  const [intent] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, taskId));

  if (intent.settingsSnapshot.version !== 2)
    throw new Error("Fixture requires current execution settings");
  expect(
    intent.settingsSnapshot.serverExecution?.fixedAllocation,
  ).toMatchObject({
    runId: scheduledClaim.reservation.runId,
    branch: scheduledClaim.reservation.branch,
    taskAttemptNumber: scheduledClaim.reservation.taskAttemptNumber,
  });
  await db.delete(runs).where(eq(runs.id, occupiedRunId));
  const claim = await claimTaskLaunchIntent(db, intent.id);

  if (!claim) throw new Error("Fixture could not own its fixed preparation");
  assertTaskLaunchFlowClaim(claim);
  expect(claim.identity.runId).toBe(scheduledClaim.reservation.runId);
  await preparePendingRun(claim, async () => {
    await db
      .update(scheduledTaskLaunches)
      .set({ claimExpiresAt: new Date(Date.now() - 1) })
      .where(eq(scheduledTaskLaunches.id, created.intent.id));
    await dispatchDueScheduledLaunches({ db, now: new Date() });
    const [recovered] = await db
      .select()
      .from(scheduledTaskLaunches)
      .where(eq(scheduledTaskLaunches.id, created.intent.id));

    expect(recovered).toMatchObject({
      state: "Dispatching",
      attemptCount: 1,
    });
    expect(recovered.claimFence).toBe(scheduledClaim.claimFence + 1);
  });
  await db
    .update(scheduledTaskLaunches)
    .set({ claimExpiresAt: new Date(Date.now() - 1) })
    .where(eq(scheduledTaskLaunches.id, created.intent.id));
  await dispatchDueScheduledLaunches({ db, now: new Date() });
  const [settled] = await db
    .select()
    .from(scheduledTaskLaunches)
    .where(eq(scheduledTaskLaunches.id, created.intent.id));
  const reservations = await db
    .select()
    .from(scheduledTaskLaunchAttempts)
    .where(
      eq(scheduledTaskLaunchAttempts.scheduledLaunchId, created.intent.id),
    );

  expect(settled).toMatchObject({ state: "Launched", attemptCount: 1 });
  const history = await GET(
    new Request(url + "/attempts", { headers }),
    address,
  );

  expect((await history.json()).items).toMatchObject([
    { attemptId: occurrence, outcome: "completed" },
  ]);
  expect(reservations).toHaveLength(1);
  expect(reservations[0]).toMatchObject({
    runId: scheduledClaim.reservation.runId,
    state: "RunLinked",
    taskAttemptNumber: scheduledClaim.reservation.taskAttemptNumber,
  });
  expect(
    await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskId)),
  ).toHaveLength(1);
});

it("IT-EDGE-EXAS-06 reconciles a completed Run when settlement fails after dispatch", async () => {
  const { stageManualFire, dispatchStagedFire } =
    await import("@/lib/run-schedules/dispatch");
  const taskId = await readyTask();
  const scheduleId = randomUUID();

  await db.insert(runSchedules).values({
    id: scheduleId,
    projectId: fixture.projectId,
    taskId,
    name: "Interrupted",
    cronExpr: "*/5 * * * *",
    timezone: "UTC",
    overlapPolicy: "start_anyway",
    nextFireAt: new Date(Date.now() + 600000),
  });
  await occupyCapacity();
  const first = await db.transaction((tx) =>
    stageManualFire(tx, { scheduleId, now: new Date() }),
  );

  if (!first.intent) throw new Error("Expected a staged occurrence");
  const waiting = await dispatchStagedFire(db, first.intent);

  expect(waiting.outcome).toBe("dispatching");
  const [accepted] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, taskId));

  process.env.MAISTER_MAX_CONCURRENT_RUNS = "32";
  const claim = await claimTaskLaunchIntent(db, accepted.id);

  if (!claim) throw new Error("Expected a preparation claim");
  assertTaskLaunchFlowClaim(claim);
  await preparePendingRun(claim, async () => {});
  const runId = claim.identity.runId;

  await db
    .update(runs)
    .set({ status: "Failed", endedAt: new Date() })
    .where(eq(runs.id, runId));
  const [row] = await db
    .select()
    .from(runSchedules)
    .where(eq(runSchedules.id, scheduleId));
  const recovery = { ...first.intent, leaseAt: row.updatedAt };

  await database.pool
    .query(`CREATE FUNCTION interrupt_launch_record() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'interrupted after Run completion'; END; $$;
    CREATE TRIGGER interrupt_launch_record BEFORE UPDATE ON run_schedules FOR EACH ROW
    WHEN (NEW.last_fire_outcome='launched') EXECUTE FUNCTION interrupt_launch_record()`);
  try {
    expect(await dispatchStagedFire(db, recovery)).toMatchObject({
      outcome: "dispatching",
    });
  } finally {
    await database.pool.query(
      "DROP TRIGGER interrupt_launch_record ON run_schedules",
    );
  }
  expect(await dispatchStagedFire(db, recovery)).toMatchObject({
    outcome: "launched",
    runId,
  });
});

it("IT-EDGE-EXAS-06 returns a durable launch_failed receipt on HTTP 200, even after deletion", async () => {
  const { POST } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/[scheduleId]/run-now/route");
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/schedules/[scheduleId]/attempts/route");
  const { issueToken } = await import("@/lib/tokens/issue");
  const { deleteSchedule } = await import("@/lib/run-schedules/service");
  const taskId = await readyTask();
  const scheduleId = randomUUID(),
    slug = fixture.projectId;

  await db.update(tasks).set({ queuePaused: true }).where(eq(tasks.id, taskId));
  await db.insert(runSchedules).values({
    id: scheduleId,
    projectId: slug,
    taskId,
    name: "On hold",
    cronExpr: "*/5 * * * *",
    timezone: "UTC",
    overlapPolicy: "start_anyway",
    nextFireAt: new Date(Date.now() + 600000),
  });
  const { secret } = await issueToken(
    {
      tokenKind: "user",
      name: "manual",
      ownerUserId: fixture.userId,
      projectId: null,
      scopes: ["schedules:trigger", "schedules:read"],
    },
    db,
  );
  const headers = {
    authorization: "Bearer " + secret,
    "idempotency-key": randomUUID(),
    "content-type": "application/json",
  };
  const path =
    "http://localhost/api/v1/ext/projects/" + slug + "/schedules/" + scheduleId;
  const route = { params: Promise.resolve({ slug, scheduleId }) };
  const submit = () =>
    POST(
      new Request(path + "/run-now", {
        headers,
        method: "POST",
        body: JSON.stringify({ expectedRevision: 1 }),
      }),
      route,
    );
  const first = await submit();

  expect(first.status).toBe(200);
  const receipt = await first.json();

  expect(receipt).toMatchObject({
    status: "launch_failed",
    reason: "queue_paused",
    nativeKind: "run_schedule_attempt",
  });
  expect(
    await deleteSchedule(slug, scheduleId, {
      actorUserId: fixture.userId,
      expectedRevision: 1,
    }),
  ).toBe(true);
  expect(await (await submit()).json()).toEqual(receipt);
  const history = await GET(
    new Request(path + "/attempts", { headers }),
    route,
  );

  expect((await history.json()).items).toMatchObject([
    {
      attemptId: receipt.nativeId,
      outcome: "launch_failed",
      reason: "queue_paused",
    },
  ]);
});

it("IT-EDGE-EXAS-06 an edit before acceptance fences the staged claim even after re-enabling", async () => {
  const { stageManualFire, dispatchStagedFire } =
    await import("@/lib/run-schedules/dispatch");
  const { updateSchedule } = await import("@/lib/run-schedules/service");
  const taskId = await readyTask(),
    scheduleId = randomUUID();
  const { projectId, userId } = fixture;

  await db.insert(runSchedules).values({
    id: scheduleId,
    projectId,
    taskId,
    name: "Cancel staged",
    cronExpr: "0 9 * * *",
    timezone: "UTC",
    overlapPolicy: "start_anyway",
    nextFireAt: new Date(Date.now() + 600000),
  });
  const staged = await db.transaction((tx) =>
    stageManualFire(tx, {
      scheduleId,
      projectId,
      now: new Date(),
      expectedRevision: 1,
    }),
  );

  if (!staged.intent) throw new Error("Expected a claim");
  await updateSchedule(
    projectId,
    scheduleId,
    { enabled: false },
    { actorUserId: userId, expectedRevision: 1 },
  );
  await updateSchedule(
    projectId,
    scheduleId,
    { enabled: true },
    { actorUserId: userId, expectedRevision: 2 },
  );
  expect(await dispatchStagedFire(db, staged.intent)).toMatchObject({
    outcome: "launch_failed",
  });
  expect(
    await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskId)),
  ).toEqual([]);
  const { rows } = await database.pool.query(
    "SELECT outcome,error_reason FROM run_schedule_attempts WHERE id=$1",
    [staged.attemptId],
  );

  expect(rows).toEqual([
    { outcome: "launch_failed", error_reason: "launch_source_changed" },
  ]);
});

async function preparePendingRun(
  claim: Parameters<typeof acceptedTaskLaunchExecution>[1],
  beforeBind: () => Promise<void>,
) {
  assertTaskLaunchFlowClaim(claim);
  const fence = await acquireRepositoryMutationFence(
    claim.identity.parentRepoPath,
  );

  try {
    await fence.run(async () => {
      const execution = await acceptedTaskLaunchExecution(db, claim);

      await execution.prepareWorkspace(() =>
        addWorktree({
          projectRepoPath: claim.identity.parentRepoPath,
          worktreePath: claim.identity.worktreePath,
          branch: claim.identity.branch,
          startPoint: claim.identity.baseCommit,
          provenance: {
            version: 2,
            runId: claim.identity.runId,
            projectId: fixture.projectId,
            parentRepoPath: claim.identity.parentRepoPath,
            branch: claim.identity.branch,
            workspaceKind: "flow",
            createdAt: new Date().toISOString(),
          },
        }),
      );
      await execution.materialize(async () => {});
      await beforeBind();
      await access(claim.identity.worktreePath);
      const bound = await launchAcceptedTaskRun(execution, db);

      expect(bound).toMatchObject({
        runId: claim.identity.runId,
        status: "Pending",
      });
    });
  } finally {
    await fence.release();
  }
}

async function occupyCapacity() {
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
  await db.insert(runs).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    runKind: "flow",
    status: "Running",
    flowVersion: "fixture",
  });
}

it("IT-EDGE-EXAS-06 retains acceptance through settlement failure and protects a bound Pending Run until first dispatch", async () => {
  await occupyCapacity();
  const { stageManualFire, dispatchStagedFire } =
    await import("@/lib/run-schedules/dispatch");
  const { deleteSchedule, updateSchedule } =
    await import("@/lib/run-schedules/service");
  const taskId = await readyTask();
  const scheduleId = randomUUID();
  const now = new Date();
  const { projectId } = fixture;

  await db.insert(runSchedules).values({
    id: scheduleId,
    projectId,
    taskId,
    name: "Pending dispatch",
    cronExpr: "*/5 * * * *",
    timezone: "UTC",
    overlapPolicy: "start_anyway",
    nextFireAt: new Date(Date.now() + 600000),
  });
  const first = await db.transaction((tx) =>
    stageManualFire(tx, { scheduleId, now }),
  );

  if (!first.intent) throw new Error("Expected a staged occurrence");
  await database.pool
    .query(`CREATE FUNCTION interrupt_after_admission() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'interrupted scheduled settlement'; END; $$;
    CREATE TRIGGER interrupt_after_admission BEFORE UPDATE ON run_schedules FOR EACH ROW
    WHEN (OLD.last_fire_outcome='dispatching' AND NEW.last_fire_outcome='dispatching')
    EXECUTE FUNCTION interrupt_after_admission()`);
  try {
    expect(await dispatchStagedFire(db, first.intent)).toMatchObject({
      outcome: "dispatching",
    });
  } finally {
    await database.pool.query(
      "DROP TRIGGER interrupt_after_admission ON run_schedules",
    );
  }
  const [accepted] = await db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, taskId));

  expect(accepted.state).toBe("queued");
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "32";
  const claim = await claimTaskLaunchIntent(db, accepted.id);

  if (!claim) throw new Error("Expected claim after releasing capacity");
  assertTaskLaunchFlowClaim(claim);
  await preparePendingRun(claim, async () => {});
  const runId = claim.identity.runId;

  expect(await dispatchStagedFire(db, first.intent)).toMatchObject({
    outcome: "queued_pending",
    runId,
  });
  const guard = { actorUserId: fixture.userId, expectedRevision: 1 };
  const conflict = {
    details: { reason: "schedule_admitted", occurrence: accepted.requestKey },
  };

  await expect(
    updateSchedule(projectId, scheduleId, { enabled: false }, guard),
  ).rejects.toMatchObject(conflict);
  await expect(
    deleteSchedule(projectId, scheduleId, guard),
  ).rejects.toMatchObject(conflict);
  expect(
    await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskId)),
  ).toHaveLength(1);
});
