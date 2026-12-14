import type { Db } from "@/lib/execution-host/db";
import type { PreparedTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";

import { pgErrorOf } from "@/lib/db/pg-error";
import { runs, tasks, taskLaunchIntents, taskLaunchRequests } from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import {
  acceptAutomaticTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { bindPendingTaskLaunchFixture, seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { qualificationFixture } from "@/test-support/task-qualification";
import { mkdtempReal } from "@/test-support/worktree-test-root";

type MixedLaunch = Readonly<{
  taskId: string;
  legacy: PreparedTaskDeliveryAdmission;
  candidate: typeof taskLaunchIntents.$inferSelect;
}>;

let database: StartedPostgresTestDb;
let fixture: TaskLaunchFixture;
let root: string;
let sequence = 0;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_shared_reservation",
  });
  root = await mkdtempReal("task-launch-shared-reservation-");
  fixture = await seedTaskLaunchFixture(database, root);
}, 180_000);

afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

/** Keep both writers' input authentic; only bypass application checks to exercise the SQL boundary. */
async function mixedLaunch(): Promise<MixedLaunch> {
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Shared launch reservation",
    prompt: "Execute this qualified request",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
    launchIntent: "triage_then_launch",
  });
  const qualification = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId,
    author: {
      kind: "user",
      identity: fixture.userId,
      userId: fixture.userId,
    },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      enqueue: true,
    },
  });

  await database.db.transaction(qualification.apply);
  const [task] = await database.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId));
  const receipt = await acceptAutomaticTaskLaunch(
    database.db,
    {
      taskId,
      expectedTaskRevision: task.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
    },
    randomUUID(),
  );
  const [accepted] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  await database.db
    .update(taskLaunchIntents)
    .set({ state: "cancelled", stateVersion: accepted.stateVersion + 1 })
    .where(eq(taskLaunchIntents.id, accepted.id));

  return {
    taskId,
    legacy: await prepareTaskDeliveryAdmission(database.db, {
      projectId: fixture.projectId,
      taskId,
    }),
    candidate: { ...accepted, id: randomUUID(), requestKey: randomUUID() },
  };
}

async function insertLegacyRun(db: Db, launch: MixedLaunch): Promise<string> {
  return db.transaction(async (tx) => {
    const snapshot = await launch.legacy.apply(tx);
    const runId = randomUUID();

    await tx.insert(runs).values({
      id: runId,
      projectId: fixture.projectId,
      taskId: launch.taskId,
      runKind: "flow",
      status: "Pending",
      flowId: fixture.flowId,
      flowVersion: "v1",
      taskAdmissionSnapshot: snapshot,
    });

    return runId;
  });
}

async function expectReservationRefusal(
  operation: Promise<unknown>,
): Promise<void> {
  const outcome = await operation.then(
    () => null,
    (error: unknown) => pgErrorOf(error),
  );

  expect(outcome).toMatchObject({
    code: "23514",
    constraint: "task_launch_shared_reservation",
  });
}

it("rejects a v1 delivery insert after a new intent owns the ordinary reservation", async () => {
  const launch = await mixedLaunch();

  await database.db.insert(taskLaunchIntents).values(launch.candidate);
  await expectReservationRefusal(insertLegacyRun(database.db, launch));
});

it("rejects a new intent at the SQL boundary when a v1 delivery run already owns the task", async () => {
  const launch = await mixedLaunch();

  await insertLegacyRun(database.db, launch);
  await expectReservationRefusal(
    database.db.insert(taskLaunchIntents).values(launch.candidate).execute(),
  );
});

async function acceptedPlacementLaunch() {
  const launch = await mixedLaunch();
  const candidate = launch.candidate;
  const db: Db = database.db;
  await db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.insert(taskLaunchRequests).values({
      id: candidate.id,
      projectId: candidate.projectId,
      taskId: candidate.taskId,
      principalKind: candidate.principalKind,
      principalId: candidate.principalId,
      operation: candidate.operation,
      requestKey: candidate.requestKey,
      payloadDigest: candidate.payloadDigest,
      reservationLane: "ordinary",
      policyVersion: 2,
      policyKind: "anyEligible",
      state: "pending_source",
      stateVersion: 1n,
      requestedAt: new Date(),
      sourceDeadline: new Date(Date.now() + 60_000),
      requestWitness: { taskRevision: candidate.taskRevision, requestedRef: "main", sourceRevision: "1" },
    });
  });

  await expectReservationRefusal(insertLegacyRun(db, launch));
  await expectReservationRefusal(
    db.insert(taskLaunchIntents).values({
      ...candidate, id: randomUUID(), requestKey: randomUUID(),
    }).execute(),
  );

  await db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.update(taskLaunchRequests).set({
      state: "accepted", stateVersion: 2n,
      sourceWitness: { commit: null, sourceRevision: "1", hostId: "fixture", binding: null },
    })
      .where(eq(taskLaunchRequests.id, candidate.id));
    await tx.insert(taskLaunchIntents).values(candidate);
  });
  return candidate;
}

it("settles a failed graph launch at commit even without an active assignment", async () => {
  const candidate = await acceptedPlacementLaunch();
  const { runId } = await bindPendingTaskLaunchFixture(database, candidate.id);
  await database.db.transaction(async (tx) => {
    await tx.update(runs).set({ status: "Failed", endedAt: new Date() })
      .where(eq(runs.id, runId));
    await releaseAssignmentForRun(tx, runId, "run_terminal");
  });
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, candidate.id));

  expect(intent).toMatchObject({
    runId,
    state: "settled",
    terminalOutcome: "Failed",
  });
});

it("fences the predecessor's first transition after an ordinary source request becomes an intent", async () => {
  const candidate = await acceptedPlacementLaunch();
  const db: Db = database.db;
  const claim = await db.execute(sql`
    UPDATE task_launch_intents SET state = 'preparing' WHERE id = ${candidate.id}
  `).then(() => null, (error: unknown) => pgErrorOf(error));
  expect(claim).toMatchObject({ code: "23514", constraint: "stage_d_placement_writer" });
  const [after] = await db.select({ state: taskLaunchIntents.state })
    .from(taskLaunchIntents).where(eq(taskLaunchIntents.id, candidate.id));
  expect(after.state).toBe("queued");
});

it.each(["intent", "legacy"] as const)(
  "waits for an uncommitted %s winner before deciding the competing writer's reservation",
  async (winnerKind) => {
    const launch = await mixedLaunch();
    const inserted = Promise.withResolvers<number>();
    const release = Promise.withResolvers<void>();
    const launchDb: Db = database.db;
    const winner = launchDb.transaction(async (tx) => {
      const backend = await tx.execute<{ pid: number }>(
        sql`SELECT pg_backend_pid() AS pid`,
      );

      if (winnerKind === "intent")
        await tx.insert(taskLaunchIntents).values(launch.candidate);
      else await insertLegacyRun(tx, launch);
      inserted.resolve(backend.rows[0].pid);
      await release.promise;
    });
    const winnerPid = await inserted.promise;
    const rival = (
      winnerKind === "intent"
        ? insertLegacyRun(database.db, launch)
        : database.db
            .insert(taskLaunchIntents)
            .values(launch.candidate)
            .execute()
    ).then(
      () => ({ settled: true as const, error: null }),
      (error: unknown) => ({ settled: true as const, error: pgErrorOf(error) }),
    );
    let earlyOutcome: Awaited<typeof rival> | undefined;

    void rival.then((outcome) => {
      earlyOutcome = outcome;
    });
    try {
      await expect
        .poll(async () => {
          const blocked = await database.pool.query<{ count: number }>(
            "SELECT count(*)::integer AS count FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))",
            [winnerPid],
          );

          return earlyOutcome ? "settled_before_winner" : blocked.rows[0].count;
        })
        .toBeGreaterThan(0);
    } finally {
      release.resolve();
      await winner;
    }
    expect((await rival).error).toMatchObject({
      code: "23514",
      constraint: "task_launch_shared_reservation",
    });
  },
);

it("preserves historical v1 active continuation and reacquires a released reservation only without a competitor", async () => {
  const launch = await mixedLaunch();
  const runId = await insertLegacyRun(database.db, launch);
  const [original] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, runId));
  const receipt = JSON.stringify(original.taskAdmissionSnapshot);

  for (const status of [
    "Running",
    "NeedsInput",
    "NeedsInputIdle",
    "Running",
    "Crashed",
    "Running",
  ] as const)
    await database.db.update(runs).set({ status }).where(eq(runs.id, runId));
  const [continued] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, runId));

  expect(JSON.stringify(continued.taskAdmissionSnapshot)).toBe(receipt);
  await database.db
    .update(runs)
    .set({ status: "Crashed" })
    .where(eq(runs.id, runId));
  await database.db.insert(taskLaunchIntents).values(launch.candidate);
  await expectReservationRefusal(
    database.db
      .update(runs)
      .set({ status: "Running" })
      .where(eq(runs.id, runId))
      .execute(),
  );
  const [held] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, runId));

  expect(held.status).toBe("Crashed");
  expect(JSON.stringify(held.taskAdmissionSnapshot)).toBe(receipt);
});

it("settles a bound Stage D v2 launch intent on terminal Run transitions without bypassing direct placement guards", async () => {
  const launch = await mixedLaunch();
  const candidate = launch.candidate;
  const db: Db = database.db;
  const runId = randomUUID();

  await db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.execute(sql`select set_config('maister.task_launch_writer', 'v3', true)`);
    await tx.insert(taskLaunchRequests).values({
      id: candidate.id,
      projectId: candidate.projectId,
      taskId: candidate.taskId,
      principalKind: candidate.principalKind,
      principalId: candidate.principalId,
      operation: candidate.operation,
      requestKey: candidate.requestKey,
      payloadDigest: candidate.payloadDigest,
      reservationLane: "ordinary",
      policyVersion: 2,
      policyKind: "anyEligible",
      state: "accepted",
      stateVersion: 2n,
      requestedAt: new Date(),
      sourceDeadline: new Date(Date.now() + 60_000),
      requestWitness: {
        taskRevision: candidate.taskRevision,
        requestedRef: "main",
        sourceRevision: "1",
      },
      sourceWitness: {
        commit: null,
        sourceRevision: "1",
        hostId: "fixture",
        binding: null,
      },
    });
    const leaseToken = randomUUID();
    const leaseExpiresAt = new Date(Date.now() + 60_000);
    await tx.insert(taskLaunchIntents).values({
      ...candidate,
      state: "queued",
    });
    await tx
      .update(taskLaunchIntents)
      .set({
        state: "preparing",
        leaseToken,
        leaseExpiresAt,
        stateVersion: candidate.stateVersion + 1,
      })
      .where(eq(taskLaunchIntents.id, candidate.id));
    if (candidate.basis.kind !== "automatic")
      throw new Error("Expected automatic launch basis");
    if (
      candidate.settingsSnapshot.kind !== "flow" ||
      candidate.settingsSnapshot.version !== 2
    )
      throw new Error("Expected v2 flow launch settings");
    await tx.insert(runs).values({
      id: runId,
      projectId: fixture.projectId,
      taskId: launch.taskId,
      taskLaunchIntentId: candidate.id,
      runKind: "flow",
      status: "Pending",
      flowId: candidate.settingsSnapshot.flowId,
      flowRevisionId: candidate.settingsSnapshot.flowRevisionId,
      flowVersion: "v1",
      resolvedCapabilitySet: candidate.settingsSnapshot.resolvedCapabilitySet,
      executionPolicy: candidate.settingsSnapshot.executionPolicy,
      taskAdmissionSnapshot: {
        version: 2,
        policyVersion: 2,
        mode: "required",
        inputRevision: candidate.inputRevision,
        qualificationId: candidate.basis.qualificationId,
        qualificationRevision: candidate.basis.qualificationRevision,
        evidenceSha: candidate.basis.evidenceSha,
        evidenceTarget: candidate.basis.evidenceTarget,
        parent: null,
        intentId: candidate.id,
        basis: candidate.basis.kind,
      },
    });
    await tx
      .update(taskLaunchIntents)
      .set({
        state: "run_bound",
        runId,
        originalRunId: runId,
        leaseToken: null,
        leaseExpiresAt: null,
        stateVersion: candidate.stateVersion + 2,
      })
      .where(eq(taskLaunchIntents.id, candidate.id));
  });

  // Direct UPDATE of task_launch_intents without Stage D writer capability is still rejected,
  // even when attempting to set state='settled' directly.
  const directSettle = await db
    .execute(
      sql`UPDATE task_launch_intents SET state = 'settled', terminal_outcome = 'Crashed' WHERE id = ${candidate.id}`,
    )
    .then(
      () => null,
      (error: unknown) => pgErrorOf(error),
    );
  expect(directSettle).toMatchObject({
    code: "23514",
    constraint: "stage_d_placement_writer",
  });

  // Terminal Run transition settles the v2 intent through runs_settle_task_launch
  // without requiring every Run lifecycle caller to declare Stage D placement writer.
  await db
    .update(runs)
    .set({ status: "Crashed", endedAt: new Date() })
    .where(eq(runs.id, runId));

  const [settledRun] = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));
  const [settledIntent] = await db
    .select({
      state: taskLaunchIntents.state,
      terminalOutcome: taskLaunchIntents.terminalOutcome,
    })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, candidate.id));

  expect(settledRun.status).toBe("Crashed");
  expect(settledIntent).toEqual({
    state: "settled",
    terminalOutcome: "Crashed",
  });
});
