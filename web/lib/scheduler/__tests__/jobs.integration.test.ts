import { randomUUID } from "node:crypto";

import { eq, isNotNull, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const logLines = vi.hoisted(
  () => [] as Array<{ level: string; payload: unknown; msg: unknown }>,
);

vi.mock("pino", () => {
  const record =
    (level: string) =>
    (payload: unknown, msg?: unknown): void => {
      logLines.push({ level, payload, msg });
    };
  const logger = {
    info: record("info"),
    error: record("error"),
    warn: record("warn"),
    debug: record("debug"),
    trace: record("trace"),
    fatal: record("fatal"),
    child: () => logger,
    level: "info",
  };

  return { default: () => logger };
});

import * as schema from "@/lib/db/schema";
import {
  claimDueJobs,
  disableArchivedPrStateScanJobs,
  DEFAULT_SYSTEM_SWEEP_JOB_ID,
  disableArchivedRepoDeliveryScanJobs,
  ensureDefaultSchedulerJobs,
  ensurePrStateScanJobs,
  ensureRepoDeliveryScanJobs,
  loadPreviousSchedulerAttempt,
  reapStuckSchedulerAttempts,
  recordJobAttemptResult,
  recordJobAttemptStarted,
  renewSchedulerJobAttemptLease,
  requestSchedulerJobNow,
  type ClaimDueJobsInput,
} from "@/lib/scheduler/jobs";
import {
  requestSystemSweep,
  runSchedulerTick,
} from "@/lib/scheduler/tick-service";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const runSystemSweepMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/scheduler/system-sweeps", () => ({
  runSystemSweep: runSystemSweepMock,
}));

type SchedulerTestDb = NonNullable<ClaimDueJobsInput["db"]>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schema>;
let schedulerDb: SchedulerTestDb;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "scheduler_jobs_test",
  });
  db = testDatabase.db;
  schedulerDb = db as unknown as SchedulerTestDb;
}, 180_000);

afterEach(async () => {
  runSystemSweepMock.mockReset();
  logLines.length = 0;
  await db.delete(schema.agentSchedules);
  await db.delete(schema.schedulerJobRuns);
  await db.delete(schema.schedulerJobs);
  await db.delete(schema.projects);
});

afterAll(async () => {
  await testDatabase?.stop();
});

describe("scheduler job SQL integration", () => {
  it("publishes a lag transition only after the terminal result CAS", async () => {
    const summary = {
      bundleErrors: [],
      executionObservability: {
        schemaVersion: 1,
        attemptId: "observation-attempt",
        observerId: "observer-1",
        sampledAt: "2026-09-22T12:00:00.000Z",
        quality: "complete",
        errors: [],
        stream: {
          attemptId: "observation-attempt",
          observerId: "observer-1",
          sampledAt: "2026-09-22T12:00:00.000Z",
          identity: {
            executionHostId: "host-1",
            streamId: "stream-1",
            bootId: "boot-1",
          },
          streamState: "active",
          watermarks: {
            received: "10",
            contiguous: "10",
            acknowledged: "10",
          },
          hostBacklog: {
            status: "available",
            unacknowledgedCount: 101,
            oldestUnacknowledgedAgeMs: 120_000,
          },
          projectionBacklog: { status: "available", maximumBacklog: "0" },
          previousSampleId: "prior-attempt",
          projectionOverThresholdSince: null,
          streak: 3,
          incidentOpen: true,
          verdict: "lagging",
          transition: "lagging",
        },
        consumers: {
          status: "available",
          total: 0,
          maximumBacklog: "0",
          top: [],
        },
        poison: { status: "available", total: 0, rows: [] },
        commands: { status: "available", impasse: 0 },
        workers: { status: "available", states: {} },
      },
    };

    runSystemSweepMock.mockResolvedValueOnce(summary);
    const succeededTick = await runSchedulerTick({ jobKind: "system_sweep" });

    expect(succeededTick.succeededCount).toBe(1);
    expect(
      logLines.filter((line) => line.msg === "runtime-event-stream-lagging"),
    ).toEqual([expect.objectContaining({ level: "warn" })]);

    logLines.length = 0;
    await requestSchedulerJobNow({
      jobId: DEFAULT_SYSTEM_SWEEP_JOB_ID,
      now: new Date(),
      db: schedulerDb,
    });
    runSystemSweepMock.mockResolvedValueOnce({
      ...summary,
      executionObservability: {
        ...summary.executionObservability,
        stream: {
          ...summary.executionObservability.stream,
          hostBacklog: {
            status: "available",
            unacknowledgedCount: 0,
            oldestUnacknowledgedAgeMs: null,
          },
          streak: 0,
          incidentOpen: false,
          verdict: "clear",
          transition: "recovered",
        },
      },
    });
    const recoveredTick = await runSchedulerTick({ jobKind: "system_sweep" });

    expect(recoveredTick.succeededCount).toBe(1);
    expect(
      logLines.filter(
        (line) => line.msg === "runtime-event-stream-lag-recovered",
      ),
    ).toEqual([expect.objectContaining({ level: "info" })]);

    logLines.length = 0;
    await requestSchedulerJobNow({
      jobId: DEFAULT_SYSTEM_SWEEP_JOB_ID,
      now: new Date(),
      db: schedulerDb,
    });
    runSystemSweepMock.mockImplementationOnce(async () => {
      await db
        .update(schema.schedulerJobRuns)
        .set({ leaseExpiresAt: new Date(0) })
        .where(isNotNull(schema.schedulerJobRuns.leaseExpiresAt));

      return summary;
    });
    const fencedTick = await runSchedulerTick({ jobKind: "system_sweep" });

    expect(fencedTick.skippedCount).toBe(1);
    expect(
      logLines.filter((line) =>
        String(line.msg).startsWith("runtime-event-stream-lag"),
      ),
    ).toHaveLength(0);
  });

  it("seeds an active project scan, claims its database project id, and re-enables it after unarchive", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");
    const projectId = randomUUID();

    await db.insert(schema.projects).values({
      id: projectId,
      slug: `scan-${projectId.slice(0, 8)}`,
      name: "Scan project",
      repoPath: `/repos/${projectId}`,
      taskKey: `SCAN${projectId.replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    });
    await ensureRepoDeliveryScanJobs({ now, db: schedulerDb });

    const claimed = await claimDueJobs({
      now,
      jobKind: "repo_delivery_scan",
      db: schedulerDb,
    });

    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      id: `repo_delivery_scan.${projectId}`,
      jobKind: "repo_delivery_scan",
      projectId,
      target: { projectId },
    });

    await db
      .update(schema.projects)
      .set({ archivedAt: now })
      .where(eq(schema.projects.id, projectId));
    await disableArchivedRepoDeliveryScanJobs({ now, db: schedulerDb });

    let job = (
      await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, `repo_delivery_scan.${projectId}`))
    )[0];

    expect(job.disabledAt).toEqual(now);

    await db
      .update(schema.projects)
      .set({ archivedAt: null })
      .where(eq(schema.projects.id, projectId));
    await ensureRepoDeliveryScanJobs({ now, db: schedulerDb });

    job = (
      await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, `repo_delivery_scan.${projectId}`))
    )[0];
    expect(job.disabledAt).toBeNull();
    expect(job.consecutiveFailures).toBe(0);
  });

  it("seeds an active project pr-state scan, claims its database project id, and re-enables it after unarchive", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");
    const projectId = randomUUID();

    await db.insert(schema.projects).values({
      id: projectId,
      slug: `scan-${projectId.slice(0, 8)}`,
      name: "PR-state scan project",
      repoPath: `/repos/${projectId}`,
      taskKey: `SCAN${projectId.replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    });
    await ensurePrStateScanJobs({ now, db: schedulerDb });

    const claimed = await claimDueJobs({
      now,
      jobKind: "pr_state_scan",
      db: schedulerDb,
    });

    expect(claimed).toHaveLength(1);
    expect(claimed[0]).toMatchObject({
      id: `pr_state_scan.${projectId}`,
      jobKind: "pr_state_scan",
      projectId,
      target: { projectId },
    });

    await db
      .update(schema.projects)
      .set({ archivedAt: now })
      .where(eq(schema.projects.id, projectId));
    await disableArchivedPrStateScanJobs({ now, db: schedulerDb });

    let job = (
      await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, `pr_state_scan.${projectId}`))
    )[0];

    expect(job.disabledAt).toEqual(now);

    await db
      .update(schema.projects)
      .set({ archivedAt: null })
      .where(eq(schema.projects.id, projectId));
    await ensurePrStateScanJobs({ now, db: schedulerDb });

    job = (
      await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, `pr_state_scan.${projectId}`))
    )[0];
    expect(job.disabledAt).toBeNull();
    expect(job.consecutiveFailures).toBe(0);
  });

  it("preserves a poison-disabled scan while seeding active projects", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");
    const projectId = randomUUID();

    await db.insert(schema.projects).values({
      id: projectId,
      slug: `scan-${projectId.slice(0, 8)}`,
      name: "Poisoned scan project",
      repoPath: `/repos/${projectId}`,
      taskKey: `SCAN${projectId.replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    });
    await ensureRepoDeliveryScanJobs({ now, db: schedulerDb });
    await db
      .update(schema.schedulerJobs)
      .set({ disabledAt: now, consecutiveFailures: 3 })
      .where(eq(schema.schedulerJobs.id, `repo_delivery_scan.${projectId}`));

    await ensureRepoDeliveryScanJobs({ now, db: schedulerDb });

    const job = (
      await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, `repo_delivery_scan.${projectId}`))
    )[0];

    expect(job.disabledAt).toEqual(now);
    expect(job.consecutiveFailures).toBe(3);
  });

  // #M9: `ensurePrStateScanJobs` was cloned from the repo_delivery_scan seeder,
  // but its poison test was not — the clone above only covers the unarchive
  // re-enable, which is the SAME `ON CONFLICT DO UPDATE` minus the guard that
  // matters. Delete `consecutive_failures < max_failures` from jobs.ts and the
  // pr_state_scan clone still passes, while every seed tick silently re-enables a
  // poison-disabled scan: retry-forever, which ADR-140 explicitly forbids.
  it("(#M9) preserves a poison-disabled PR-state scan while seeding active projects", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");
    const projectId = randomUUID();

    await db.insert(schema.projects).values({
      id: projectId,
      slug: `scan-${projectId.slice(0, 8)}`,
      name: "Poisoned pr-state scan project",
      repoPath: `/repos/${projectId}`,
      taskKey: `SCAN${projectId.replaceAll("-", "").slice(0, 8).toUpperCase()}`,
    });
    await ensurePrStateScanJobs({ now, db: schedulerDb });

    // Poisoned: disabled having burned its whole retry budget. The project is
    // NOT archived, so every seed tick reconsiders this row.
    await db
      .update(schema.schedulerJobs)
      .set({ disabledAt: now, consecutiveFailures: 3 })
      .where(eq(schema.schedulerJobs.id, `pr_state_scan.${projectId}`));

    await ensurePrStateScanJobs({ now, db: schedulerDb });

    const job = (
      await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, `pr_state_scan.${projectId}`))
    )[0];

    expect(job.disabledAt).toEqual(now);
    expect(job.consecutiveFailures).toBe(3);
  });

  it("two overlapping claims for one due job create exactly one attempt", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");
    const jobId = await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: now,
    });

    const [first, second] = await Promise.all([
      claimDueJobs({ now, db: schedulerDb }),
      claimDueJobs({ now, db: schedulerDb }),
    ]);
    const attempts = await db
      .select()
      .from(schema.schedulerJobRuns)
      .where(eq(schema.schedulerJobRuns.jobId, jobId));

    expect(first.length + second.length).toBe(1);
    expect(attempts).toHaveLength(1);
  });

  it("rechecks the shared kind budget after a competing claim commits", async () => {
    const now = new Date();

    for (let i = 0; i < 2; i++)
      await insertSchedulerJob({ jobKind: "pr_state_scan", nextRunAt: now });
    let competing: ReturnType<typeof claimDueJobs> | undefined;

    try {
      await db.transaction(async (tx) => {
        const holder = await tx.execute<{ pid: number }>(
          sql`SELECT pg_backend_pid() AS pid`,
        );
        const first = await claimDueJobs({ db: tx, now, limit: 1 });

        expect(first).toHaveLength(1);
        competing = claimDueJobs({ db: schedulerDb, now, limit: 1 });
        await vi.waitFor(async () => {
          const waiting = await testDatabase.pool.query<{ waiting: boolean }>(
            `SELECT EXISTS (
               SELECT 1 FROM pg_stat_activity
               WHERE wait_event = 'advisory' AND $1 = ANY(pg_blocking_pids(pid))
             ) AS waiting`,
            [holder.rows[0].pid],
          );

          expect(waiting.rows[0].waiting).toBe(true);
        });
      });
    } finally {
      if (competing) expect(await competing).toHaveLength(0);
    }
    expect(await db.select().from(schema.schedulerJobRuns)).toHaveLength(1);
  });

  it("chooses a less-served eligible kind and keeps future jobs outside the tick", async () => {
    const cutoff = new Date("2026-06-05T10:00:00Z");
    const dispatch = new Date("2026-06-05T10:02:10Z");
    const oldest = await insertSchedulerJob({
      jobKind: "pr_state_scan",
      nextRunAt: new Date(+cutoff - 60_000),
    });
    const command = await insertSchedulerJob({
      jobKind: "command",
      nextRunAt: cutoff,
    });

    await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: new Date(+cutoff + 1),
    });
    const input = {
      dueThrough: cutoff,
      now: dispatch,
      limit: 1,
      db: schedulerDb,
    };
    const [first] = await claimDueJobs({
      ...input,
      servedByKind: { pr_state_scan: 1 },
    });

    expect(first.id).toBe(command);
    expect(first.nextRunAt).toEqual(new Date("2026-06-05T10:03:00Z"));
    expect(
      await claimDueJobs({ ...input, excludedJobKinds: ["pr_state_scan"] }),
    ).toEqual([]);
    expect(
      await claimDueJobs({ ...input, dispatchDeadline: performance.now() }),
    ).toEqual([]);
    const [second] = await claimDueJobs(input);

    expect(second.id).toBe(oldest);
    expect(second.leaseExpiresAt).toEqual(new Date("2026-06-05T10:07:10Z"));
    expect(await claimDueJobs(input)).toEqual([]);
  });

  it("gives a due singleton a turn on the next tick ahead of an older PR backlog", async () => {
    const now = new Date("2026-06-05T10:00:00Z");
    const backlogDue = new Date(+now - 60_000);

    for (let i = 0; i < 2; i++)
      await insertSchedulerJob({
        jobKind: "pr_state_scan",
        nextRunAt: backlogDue,
      });
    const singleton = await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: now,
    });
    const [first] = await claimDueJobs({
      db: schedulerDb,
      limit: 1,
      now,
      servedByKind: {},
    });

    expect(first.jobKind).toBe("pr_state_scan");
    await recordJobAttemptResult({
      db: schedulerDb,
      jobId: first.id,
      attemptId: first.attemptId,
      status: "Succeeded",
      now,
    });
    const [next] = await claimDueJobs({
      db: schedulerDb,
      limit: 1,
      now: new Date(+now + 1),
      servedByKind: {},
    });

    expect(next.id).toBe(singleton);
  });

  it("loads the immediate prior attempt by claimed time and id without skipping a reaped row", async () => {
    const claimedAt = new Date("2026-06-05T10:00:00.000Z");
    const leaseExpiresAt = new Date("2026-06-05T10:01:00.000Z");
    const jobId = await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: claimedAt,
    });

    await db.insert(schema.schedulerJobRuns).values([
      {
        id: "attempt-a",
        jobId,
        jobKind: "system_sweep",
        status: "Succeeded",
        claimedAt,
        leaseExpiresAt,
        summary: { executionObservability: { schemaVersion: 1 } },
      },
      {
        id: "attempt-b",
        jobId,
        jobKind: "system_sweep",
        status: "Failed",
        claimedAt,
        leaseExpiresAt,
        errorCode: "LEASE_EXPIRED",
        summary: {},
      },
      {
        id: "attempt-c",
        jobId,
        jobKind: "system_sweep",
        status: "Running",
        claimedAt,
        leaseExpiresAt,
      },
    ]);

    await expect(
      loadPreviousSchedulerAttempt({
        jobId,
        currentAttemptId: "attempt-c",
        db: schedulerDb,
      }),
    ).resolves.toMatchObject({
      id: "attempt-b",
      status: "Failed",
      errorCode: "LEASE_EXPIRED",
      summary: {},
    });
  });

  it("fires one catch-up attempt and advances overdue next_run_at to the future", async () => {
    const now = new Date("2026-06-05T10:17:30.000Z");

    await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: new Date("2026-06-05T10:00:00.000Z"),
      cadenceIntervalSeconds: 300,
    });

    const claimed = await claimDueJobs({ now, db: schedulerDb });

    expect(claimed).toHaveLength(1);
    expect(claimed[0].previousNextRunAt.toISOString()).toBe(
      "2026-06-05T10:00:00.000Z",
    );
    expect(claimed[0].nextRunAt.toISOString()).toBe("2026-06-05T10:20:00.000Z");
  });

  it("blocks an unexpired lease, reaps an expired lease, then allows reclaim", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");

    await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: now,
      cadenceIntervalSeconds: 60,
    });

    const first = await claimDueJobs({
      now,
      leaseSeconds: 60,
      db: schedulerDb,
    });
    const blocked = await claimDueJobs({ now, db: schedulerDb });
    const reapAt = new Date("2026-06-05T10:01:01.000Z");

    expect(await claimDueJobs({ now: reapAt, db: schedulerDb })).toEqual([]);
    const reaped = await reapStuckSchedulerAttempts({
      now: reapAt,
      db: schedulerDb,
    });
    const reclaimed = await claimDueJobs({ now: reapAt, db: schedulerDb });

    expect(first).toHaveLength(1);
    expect(blocked).toHaveLength(0);
    expect(reaped).toEqual([
      { attemptId: first[0].attemptId, jobId: first[0].id },
    ]);
    expect(reclaimed).toHaveLength(1);
    expect(reclaimed[0].id).toBe(first[0].id);
  });

  it("applies command and agent budgets before claiming due jobs", async () => {
    const oldCommands = process.env.MAISTER_MAX_CONCURRENT_COMMANDS;
    const oldAgents = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

    process.env.MAISTER_MAX_CONCURRENT_COMMANDS = "1";
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "1";

    try {
      const now = new Date("2026-06-05T10:00:00.000Z");

      await insertSchedulerJob({ jobKind: "command", nextRunAt: now });
      await insertSchedulerJob({ jobKind: "command", nextRunAt: now });
      await insertSchedulerJob({ jobKind: "agent_tick", nextRunAt: now });
      await insertSchedulerJob({ jobKind: "agent_tick", nextRunAt: now });

      const claimed = await claimDueJobs({ now, db: schedulerDb });

      expect(claimed.filter((job) => job.jobKind === "command")).toHaveLength(
        1,
      );
      expect(
        claimed.filter((job) => job.jobKind === "agent_tick"),
      ).toHaveLength(1);
    } finally {
      restoreEnv("MAISTER_MAX_CONCURRENT_COMMANDS", oldCommands);
      restoreEnv("MAISTER_MAX_CONCURRENT_AGENTS", oldAgents);
    }
  });

  it("disables repeated agent_tick precondition skips using the env max-failure knob", async () => {
    const oldMaxFailures =
      process.env.MAISTER_SCHEDULER_AGENT_TICK_MAX_FAILURES;

    process.env.MAISTER_SCHEDULER_AGENT_TICK_MAX_FAILURES = "2";

    try {
      const firstAt = new Date("2026-06-05T10:00:00.000Z");
      const secondAt = new Date("2026-06-05T10:01:00.000Z");
      const jobId = await insertSchedulerJob({
        jobKind: "agent_tick",
        nextRunAt: firstAt,
        cadenceIntervalSeconds: 60,
        maxFailures: 99,
      });
      const first = await claimDueJobs({ now: firstAt, db: schedulerDb });

      await recordJobAttemptResult({
        jobId,
        attemptId: first[0].attemptId,
        status: "Skipped",
        errorCode: "PRECONDITION",
        now: firstAt,
        db: schedulerDb,
      });

      const second = await claimDueJobs({ now: secondAt, db: schedulerDb });

      await recordJobAttemptResult({
        jobId,
        attemptId: second[0].attemptId,
        status: "Skipped",
        errorCode: "PRECONDITION",
        now: secondAt,
        db: schedulerDb,
      });

      const rows = await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, jobId));

      expect(rows[0].consecutiveFailures).toBe(2);
      expect(rows[0].disabledAt).toEqual(secondAt);
    } finally {
      restoreEnv("MAISTER_SCHEDULER_AGENT_TICK_MAX_FAILURES", oldMaxFailures);
    }
  });

  it("ignores stale handler completion after an expired lease was reaped", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");
    const reapAt = new Date("2026-06-05T10:01:01.000Z");
    const jobId = await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: now,
      cadenceIntervalSeconds: 60,
    });
    const claimed = await claimDueJobs({
      now,
      leaseSeconds: 60,
      db: schedulerDb,
    });

    await reapStuckSchedulerAttempts({ now: reapAt, db: schedulerDb });
    await recordJobAttemptResult({
      jobId,
      attemptId: claimed[0].attemptId,
      status: "Succeeded",
      now: reapAt,
      db: schedulerDb,
    });

    const attempts = await db
      .select()
      .from(schema.schedulerJobRuns)
      .where(eq(schema.schedulerJobRuns.id, claimed[0].attemptId));
    const jobs = await db
      .select()
      .from(schema.schedulerJobs)
      .where(eq(schema.schedulerJobs.id, jobId));

    expect(attempts[0].status).toBe("Failed");
    expect(attempts[0].errorCode).toBe("LEASE_EXPIRED");
    expect(jobs[0].consecutiveFailures).toBe(1);
  });

  it("reaps a superseded attempt without changing the current owner's lease or failure budget", async () => {
    const now = new Date("2026-06-05T10:00:00Z");
    const jobId = await insertSchedulerJob({
      jobKind: "system_sweep",
      nextRunAt: now,
      maxFailures: 1,
    });
    const [owner] = await claimDueJobs({ now, db: schedulerDb });
    const staleId = randomUUID();

    // Old writers could reclaim an expired attempt before reaping its ledger row.
    await db.insert(schema.schedulerJobRuns).values({
      id: staleId,
      jobId,
      jobKind: "system_sweep",
      status: "Claimed",
      claimedAt: new Date(+now - 60_000),
      leaseExpiresAt: now,
    });
    const stale = {
      db: schedulerDb,
      jobId,
      attemptId: staleId,
      now: new Date(+now - 1),
    };

    expect(await recordJobAttemptStarted(stale)).toBe(false);
    expect(await renewSchedulerJobAttemptLease(stale)).toBe(false);
    expect(await recordJobAttemptResult({ ...stale, status: "Failed" })).toBe(
      false,
    );
    expect(await reapStuckSchedulerAttempts({ now, db: schedulerDb })).toEqual([
      { jobId, attemptId: staleId },
    ]);
    const [job] = await db
      .select()
      .from(schema.schedulerJobs)
      .where(eq(schema.schedulerJobs.id, jobId));

    expect(job).toMatchObject({
      leaseExpiresAt: owner.leaseExpiresAt,
      disabledAt: null,
      consecutiveFailures: 0,
    });
    expect(
      await recordJobAttemptStarted({
        attemptId: owner.attemptId,
        now,
        db: schedulerDb,
      }),
    ).toBe(true);
  });

  it("bootstraps the default system_sweep, run_schedule, webhook_delivery, domain_event_dispatch, agent_tick, auto_launch_triaged, auto_promote, evaluation_dispatch, and evaluation_suite_scan jobs idempotently", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");

    await ensureDefaultSchedulerJobs({ now, db: schedulerDb });
    await ensureDefaultSchedulerJobs({ now, db: schedulerDb });

    const rows = await db
      .select()
      .from(schema.schedulerJobs)
      .where(isNotNull(schema.schedulerJobs.id));

    expect(rows).toHaveLength(9);
    expect(
      rows.find((row) => row.id === "evaluation_dispatch.dispatcher"),
    ).toMatchObject({
      jobKind: "evaluation_dispatch",
      cadenceIntervalSeconds: 60,
      maxFailures: 3,
      nextRunAt: now,
    });
    expect(
      rows.find((row) => row.id === "evaluation_suite_scan.dispatcher"),
    ).toMatchObject({
      jobKind: "evaluation_suite_scan",
      cadenceIntervalSeconds: 60,
      maxFailures: 3,
      nextRunAt: now,
    });
    expect(rows.find((row) => row.id === "system_sweep.default")).toMatchObject(
      {
        jobKind: "system_sweep",
        cadenceIntervalSeconds: 60,
        nextRunAt: now,
      },
    );
    expect(
      rows.find((row) => row.id === "run_schedule.dispatcher"),
    ).toMatchObject({
      jobKind: "run_schedule",
      cadenceIntervalSeconds: 60,
      maxFailures: 3,
      nextRunAt: now,
    });
    expect(
      rows.find((row) => row.id === "webhook_delivery.default"),
    ).toMatchObject({
      jobKind: "webhook_delivery",
      cadenceIntervalSeconds: 60,
      maxFailures: 3,
      nextRunAt: now,
    });
    expect(
      rows.find((row) => row.id === "domain_event_dispatch.default"),
    ).toMatchObject({
      jobKind: "domain_event_dispatch",
      cadenceIntervalSeconds: 60,
      maxFailures: 3,
      nextRunAt: now,
    });
    expect(
      rows.find((row) => row.id === "agent_tick.dispatcher"),
    ).toMatchObject({
      jobKind: "agent_tick",
      cadenceIntervalSeconds: 60,
      maxFailures: 3,
      nextRunAt: now,
    });
    expect(
      rows.find((row) => row.id === "auto_launch_triaged.default"),
    ).toMatchObject({
      jobKind: "auto_launch_triaged",
      cadenceIntervalSeconds: 60,
      maxFailures: 3,
      nextRunAt: now,
    });
    expect(rows.find((row) => row.id === "auto_promote.default")).toMatchObject(
      {
        jobKind: "auto_promote",
        cadenceIntervalSeconds: 60,
        maxFailures: 3,
        nextRunAt: now,
      },
    );
  });

  it("requests an enabled system sweep through its durable scheduler claim and persists its summary", async () => {
    runSystemSweepMock.mockResolvedValue({
      keepalive: { idled: 0 },
      reconcile: { reconciled: 0 },
      cost: { candidates: 0, reconciled: 0 },
      workspace: null,
      workspaceReconciliation: null,
      revision: null,
      capabilities: null,
      ephemeralAgent: null,
      agentMaterialization: null,
      plainAgentDirectory: null,
      brain: null,
      brainReindex: null,
      worktreesPreserved: 0,
      worktreesRemoved: 0,
      revisionsRemoved: 0,
      errors: [],
      bundleErrors: [],
    });

    const tick = await requestSystemSweep();

    expect(tick).toMatchObject({ claimedCount: 1, succeededCount: 1 });
    expect(runSystemSweepMock).toHaveBeenCalledOnce();

    const attempts = await db
      .select()
      .from(schema.schedulerJobRuns)
      .where(eq(schema.schedulerJobRuns.jobId, DEFAULT_SYSTEM_SWEEP_JOB_ID));

    expect(attempts).toHaveLength(1);
    expect(attempts[0].summary).toMatchObject({
      workspaceReconciliation: null,
      errors: [],
    });
  });

  it("passes the immediately committed observation to the next sweep owner", async () => {
    const persistedStream = {
      attemptId: "prior-attempt",
      observerId: "observer-a",
      sampledAt: "2026-09-22T12:00:00.000Z",
      identity: {
        executionHostId: "host-1",
        streamId: "stream-1",
        bootId: "boot-1",
      },
      streamState: "active",
      watermarks: { received: "1", contiguous: "1", acknowledged: "1" },
      hostBacklog: {
        status: "available",
        unacknowledgedCount: 101,
        oldestUnacknowledgedAgeMs: 120_000,
      },
      projectionBacklog: { status: "available", maximumBacklog: "0" },
      previousSampleId: null,
      projectionOverThresholdSince: null,
      streak: 1,
      incidentOpen: false,
      verdict: "observing",
      transition: null,
    };
    const firstSummary = {
      bundleErrors: [],
      errors: [],
      executionObservability: {
        schemaVersion: 1,
        attemptId: "prior-attempt",
        observerId: "observer-a",
        sampledAt: "2026-09-22T12:00:00.000Z",
        quality: "complete",
        errors: [],
        stream: persistedStream,
        consumers: {
          status: "available",
          total: 0,
          maximumBacklog: "0",
          top: [],
        },
        poison: { status: "available", total: 0, rows: [] },
        commands: { status: "available", total: 0, accepted: 0, impasse: 0 },
        workers: { status: "available", states: {} },
      },
    };

    runSystemSweepMock.mockResolvedValueOnce(firstSummary);
    await requestSystemSweep();
    runSystemSweepMock.mockImplementationOnce(async (input) => {
      expect(input.executionObservation.previous).toEqual(persistedStream);

      return { ...firstSummary, executionObservability: null };
    });

    await expect(requestSystemSweep()).resolves.toMatchObject({
      succeededCount: 1,
    });
  });

  it("keeps a long system sweep claimed until its completion is durably fenced", async () => {
    const previousTimeout =
      process.env.MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS;

    process.env.MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS = "1";
    let releaseSweep = (): void => {
      throw new Error("system sweep release callback was not initialized");
    };

    runSystemSweepMock.mockImplementation(
      () =>
        new Promise((resolve) => {
          releaseSweep = () =>
            resolve({
              keepalive: null,
              reconcile: null,
              syncRecovery: null,
              cost: null,
              workspace: null,
              workspaceReconciliation: null,
              revision: null,
              capabilities: null,
              ephemeralAgent: null,
              agentMaterialization: null,
              plainAgentDirectory: null,
              brain: null,
              brainReindex: null,
              worktreesPreserved: 0,
              worktreesRemoved: 0,
              revisionsRemoved: 0,
              errors: [],
              bundleErrors: [],
            });
        }),
    );

    try {
      const tick = runSchedulerTick({ jobKind: "system_sweep" });

      await vi.waitFor(() => expect(runSystemSweepMock).toHaveBeenCalledOnce());
      await new Promise<void>((resolve) => setTimeout(resolve, 1_200));
      await requestSchedulerJobNow({
        jobId: DEFAULT_SYSTEM_SWEEP_JOB_ID,
        now: new Date(),
        db: schedulerDb,
      });

      const overlappingTick = await runSchedulerTick({
        jobKind: "system_sweep",
      });

      expect(overlappingTick).toMatchObject({ claimedCount: 0 });
      expect(runSystemSweepMock).toHaveBeenCalledOnce();
      releaseSweep();
      await expect(tick).resolves.toMatchObject({ succeededCount: 1 });
    } finally {
      restoreEnv("MAISTER_SCHEDULER_ATTEMPT_TIMEOUT_SECONDS", previousTimeout);
    }
  }, 10_000);

  it("records a system sweep with bundle failures as a failed scheduler attempt", async () => {
    runSystemSweepMock.mockResolvedValue({
      keepalive: null,
      reconcile: null,
      syncRecovery: null,
      cost: null,
      workspace: null,
      workspaceReconciliation: null,
      revision: null,
      capabilities: null,
      ephemeralAgent: null,
      agentMaterialization: null,
      plainAgentDirectory: null,
      brain: null,
      brainReindex: null,
      worktreesPreserved: 0,
      worktreesRemoved: 0,
      revisionsRemoved: 0,
      errors: ["workspace reconciliation sweep failed: database unavailable"],
      bundleErrors: [
        "workspace reconciliation sweep failed: database unavailable",
      ],
    });

    const tick = await requestSystemSweep();
    const attempt = (
      await db
        .select()
        .from(schema.schedulerJobRuns)
        .where(eq(schema.schedulerJobRuns.jobId, DEFAULT_SYSTEM_SWEEP_JOB_ID))
    )[0];

    expect(tick).toMatchObject({ failedCount: 1, succeededCount: 0 });
    expect(attempt).toMatchObject({
      status: "Failed",
      errorCode: "SYSTEM_SWEEP_FAILED",
    });
  });

  it("makes an enabled scheduler job due without bypassing its claim", async () => {
    const now = new Date("2026-06-05T10:00:00.000Z");
    const future = new Date("2026-06-06T10:00:00.000Z");

    await ensureDefaultSchedulerJobs({ now, db: schedulerDb });
    await db
      .update(schema.schedulerJobs)
      .set({ nextRunAt: future })
      .where(eq(schema.schedulerJobs.id, DEFAULT_SYSTEM_SWEEP_JOB_ID));

    await requestSchedulerJobNow({
      jobId: DEFAULT_SYSTEM_SWEEP_JOB_ID,
      now,
      db: schedulerDb,
    });

    const job = (
      await db
        .select()
        .from(schema.schedulerJobs)
        .where(eq(schema.schedulerJobs.id, DEFAULT_SYSTEM_SWEEP_JOB_ID))
    )[0];

    expect(job.nextRunAt).toEqual(now);
    const claimed = await claimDueJobs({
      now,
      jobKind: "system_sweep",
      db: schedulerDb,
    });

    expect(claimed).toHaveLength(1);
  });
});

describe("run_schedule dispatcher tick", () => {
  it("runs the claimed dispatcher job and persists the dispatch summary", async () => {
    const tick = await runSchedulerTick({ jobKind: "run_schedule" });

    expect(tick.claimedCount).toBe(1);
    expect(tick.succeededCount).toBe(1);
    expect(tick.attempts[0]).toMatchObject({
      jobId: "run_schedule.dispatcher",
      jobKind: "run_schedule",
      status: "Succeeded",
    });

    const attempts = await db
      .select()
      .from(schema.schedulerJobRuns)
      .where(eq(schema.schedulerJobRuns.jobId, "run_schedule.dispatcher"));

    expect(attempts).toHaveLength(1);
    expect(attempts[0].status).toBe("Succeeded");
    expect(attempts[0].jobKind).toBe("run_schedule");
    expect(attempts[0].summary).toMatchObject({
      recurring: {
        fired: 0,
        skippedBusy: 0,
        skippedCap: 0,
        skippedTerminal: 0,
        catchupQueued: 0,
        launchFailed: 0,
        truncated: false,
      },
      oneTime: {
        claimed: 0,
        failed: 0,
        late: 0,
        launched: 0,
        recovered: 0,
        retried: 0,
        scanned: 0,
        truncated: false,
      },
    });
  });
});

describe("ADR-241 tick-service cron runtime paths", () => {
  it("reports corrupt claimed cron job in tick attempts with errorMessage, marks outcome partial, and still runs healthy due job", async () => {
    runSystemSweepMock.mockResolvedValue({ bundleErrors: [] });
    const now = new Date();
    const past = new Date(now.getTime() - 120_000);
    const farFuture = new Date("2099-01-01T00:00:00.000Z");

    await ensureDefaultSchedulerJobs({ db: schedulerDb, now: farFuture });

    await db.insert(schema.schedulerJobs).values([
      {
        id: "tick-corrupt-cron",
        jobKind: "system_sweep",
        target: {},
        cadenceIntervalSeconds: null,
        cronExpr: "not a cron",
        timezone: "UTC",
        nextRunAt: new Date(past.getTime() - 60_000),
        maxFailures: 3,
      },
      {
        id: "tick-healthy-cron",
        jobKind: "system_sweep",
        target: {},
        cadenceIntervalSeconds: null,
        cronExpr: "0 */2 * * *",
        timezone: "UTC",
        nextRunAt: past,
        maxFailures: 3,
      },
    ]);

    let completedOutcome: string | undefined;
    const summary = await runSchedulerTick({
      jobKind: "system_sweep",
      onCompleted: (tick) => {
        completedOutcome = tick?.outcome;
      },
    });

    expect(completedOutcome).toBe("partial");
    expect(summary.failedCount).toBe(1);
    expect(summary.succeededCount).toBe(1);
    expect(summary.attempts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          jobId: "tick-corrupt-cron",
          status: "Failed",
          errorCode: "CONFIG",
          errorMessage: expect.stringMatching(/\S+/),
        }),
        expect.objectContaining({
          jobId: "tick-healthy-cron",
          status: "Succeeded",
        }),
      ]),
    );

    // Cron-mode system_sweep computes effectiveCadenceMs (~2h = 7_200_000ms) -> maxSampleGapMs = 14_400_000ms
    expect(runSystemSweepMock).toHaveBeenCalledWith(
      expect.objectContaining({
        executionObservation: expect.objectContaining({
          maxSampleGapMs: 2 * 2 * 60 * 60 * 1_000,
        }),
      }),
    );
  });
});

async function insertSchedulerJob(args: {
  jobKind: schema.SchedulerJobKind;
  nextRunAt: Date;
  cadenceIntervalSeconds?: number;
  maxFailures?: number;
}): Promise<string> {
  const id = randomUUID();

  await db.insert(schema.schedulerJobs).values({
    id,
    jobKind: args.jobKind,
    target: {},
    cadenceIntervalSeconds: args.cadenceIntervalSeconds ?? 60,
    nextRunAt: args.nextRunAt,
    maxFailures: args.maxFailures ?? 3,
  });

  return id;
}

function restoreEnv(name: string, value: string | undefined): void {
  if (value === undefined) {
    delete process.env[name];

    return;
  }

  process.env[name] = value;
}
