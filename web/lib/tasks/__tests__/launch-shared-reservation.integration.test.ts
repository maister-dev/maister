import type { Db } from "@/lib/execution-host/db";
import type { PreparedTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { pgErrorOf } from "@/lib/db/pg-error";
import {
  agentProjectLinks,
  agents,
  executionAssignments,
  executionCommands,
  executionHostSlotReservations,
  executionHosts,
  hitlRequests,
  packageInstalls,
  platformAcpRunners,
  projectPackageAttachments,
  projects,
  runs,
  tasks,
  taskLaunchIntents,
  taskLaunchRequests,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { mintPlacement } from "@/lib/execution-host";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { tryStartRun } from "@/lib/scheduler/admission";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { readPoolWork } from "@/lib/tasks/launch-worker";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForLink,
} from "@/lib/scheduler/attachment-capacity";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import {
  acceptAutomaticTaskLaunch,
  acceptConcurrentInteractiveTaskLaunch,
  acceptInteractiveTaskLaunch,
  prepareInteractiveTaskLaunchHandoff,
  taskLaunchSettingsToken,
  taskLaunchHandoffSettingsToken,
} from "@/lib/tasks/launch-intent";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import { loadC2CandidateRows } from "@/lib/scheduler/c2-eligibility";
import { detachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { lockDependencyProject } from "@/lib/project-dependencies/package-writes";
import { updateTask } from "@/lib/services/tasks";
import { transferPredecessorTaskLaunchReservation } from "@/lib/tasks/launch-handoff";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import { resolveTaskLaunchBase } from "@/lib/tasks/launch-agent-resolution";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { previewAgentTaskReturn, submitAgentTaskReturn } from "@/lib/tasks/return-for-corrections";
import { startRuntimeEventConsumer, stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalLifecycleProjector } from "@/lib/execution-host/events/lifecycle-projector";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { projectCanonicalRuntimeObjects } from "@/lib/execution-host/events/runtime-object-projector";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import { ensureLocalExecutionHost } from "@/lib/execution-host/registrar";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { verifyPublishedSource } from "@/lib/workbench-git/publication";
import { disposeAddressedWorkbench } from "@/lib/workbench-lifecycle/addressed-disposal";
import { startRealSupervisor } from "@/test-support/real-supervisor";
import { withEventPump } from "@/test-support/remote-operational";
import { git } from "@/test-support/git-fixture";
import {
  insertAssignedTask,
  insertAssignedTaskInTransaction,
} from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { raceForSchedulerLock } from "@/test-support/fault-barriers";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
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

vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: fixture.userId }),
  requireProjectAction: async (
    projectId: string,
    action: Parameters<typeof assertTaskLaunchUserAuthority>[3][number],
  ) => {
    await assertTaskLaunchUserAuthority(
      database.db,
      projectId,
      fixture.userId,
      [action],
    );

    return { role: "admin" };
  },
}));
vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
}));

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

it("fences the predecessor's first transition after an ordinary source request becomes an intent", async () => {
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
      executionWitness: candidate.executionWitness,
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
      executionWitness: null,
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

it("IT-DTA-11: debits each attachment owner once across preparing, bound Pending, Running, failed prep, and keeps queued trigger work from pinning the last physical host slot", async () => {
  const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
  const worktreesDir = path.join(root, "dta11-worktrees");
  await mkdir(worktreesDir, { recursive: true });
  process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
  process.env.MAISTER_RUNTIME_ROOT = root;

  try {
    const db: Db = database.db;
    const { host: hostRow } = await fakeExecutionHosts(db);
    await db
      .update(platformAcpRunners)
      .set({
        adapter: "claude",
        capabilityAgent: "claude",
        model: "claude-sonnet-4-6",
        provider: { kind: "anthropic" },
      })
      .where(eq(platformAcpRunners.id, fixture.runnerId));

    const pkgDir = path.join(root, "dta11-pkg");
    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    const devPath = path.join(pkgDir, "maister-agents", "dev.md");
    await writeFile(
      devPath,
      "---\nname: Dev\ndescription: delivery\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nImplement the task.\n",
    );
    const installId = randomUUID();
    const agentId = "dta11-pkg:dev";
    const linkId = randomUUID();

    await database.pool.query(
      "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','dta11-pkg','v1','rev-1','{}','digest',$2,'Installed','trusted')",
      [installId, pkgDir],
    );
    await database.pool.query(
      "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'dta11-pkg')",
      [randomUUID(), fixture.projectId, installId],
    );
    await database.pool.query(
      "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'dta11-pkg','v1','authored','Dev','delivery','worktree','session','[\"manual\"]','read_only',$2,true)",
      [agentId, devPath],
    );
    await db.insert(agentProjectLinks).values({
      id: linkId,
      agentId,
      projectId: fixture.projectId,
      enabled: true,
      taskParticipation: "manual",
      maxConcurrentRuns: 1,
    });

    const task1Id = randomUUID();
    const task2Id = randomUUID();
    await db.transaction(async (tx) => {
      await insertAssignedTaskInTransaction(tx, {
        id: task1Id,
        projectId: fixture.projectId,
        number: ++sequence,
        title: "Attachment single-debit task 1",
        prompt: "First assigned task",
        assignedAgentLinkId: linkId,
        targetRevision: 1,
        targetSource: "explicit",
      });
      await insertAssignedTaskInTransaction(tx, {
        id: task2Id,
        projectId: fixture.projectId,
        number: ++sequence,
        title: "Attachment single-debit task 2",
        prompt: "Second assigned task",
        assignedAgentLinkId: linkId,
        targetRevision: 1,
        targetSource: "explicit",
      });
    });

    const principal = await interactiveTaskLaunchPrincipal();
    const token1 = await taskLaunchSettingsToken(db, task1Id);
    const receipt1 = await acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: task1Id,
        expectedTaskRevision: 0,
        expectedSettingsToken: token1,
        expectedTargetRevision: 1,
      },
      randomUUID(),
    );
    const token2 = await taskLaunchSettingsToken(db, task2Id);
    const receipt2 = await acceptInteractiveTaskLaunch(
      db,
      principal,
      {
        taskId: task2Id,
        expectedTaskRevision: 0,
        expectedSettingsToken: token2,
        expectedTargetRevision: 1,
      },
      randomUUID(),
    );

    const [intent1Row] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt1.intentId));
    expect(intent1Row.agentLinkId).toBe(linkId);

    const linkTarget = {
      id: linkId,
      projectId: fixture.projectId,
      agentId,
      maxConcurrentRuns: 1,
    };

    // 1. Claiming intent1 debits attachment once (preparing -> used=1) and blocks intent2.
    const claim1 = await claimTaskLaunchIntent(db, receipt1.intentId);
    expect(claim1).not.toBeNull();
    const afterClaim1 = await checkAttachmentCapacityForLink(db, linkTarget);
    expect(afterClaim1.used).toBe(1);
    expect(afterClaim1.available).toBe(false);

    const blockedClaim2 = await claimTaskLaunchIntent(db, receipt2.intentId);
    expect(blockedClaim2).toBeNull();
    const [intent2Blocked] = await db
      .select({ state: taskLaunchIntents.state, reason: taskLaunchIntents.reason })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt2.intentId));
    expect(intent2Blocked.state).toBe("queued");
    expect(intent2Blocked.reason).toBe(ATTACHMENT_CAPACITY_WAIT_REASON);

    // 2. Expiring claim1's lease and re-claiming via prepareTaskLaunchIntent subtracts
    //    its own preparing debit once (used=1, ownDebit=1 -> effectiveUsed=0 < 1) and
    //    binds to run_bound (Pending) keeping single debit (used=1, not 2).
    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      await tx
        .update(taskLaunchIntents)
        .set({ leaseExpiresAt: sql`clock_timestamp() + interval '100 milliseconds'` })
        .where(eq(taskLaunchIntents.id, receipt1.intentId));
    });
    await expect
      .poll(
        async () => {
          const [row] = await db
            .select({
              expired: sql<boolean>`${taskLaunchIntents.leaseExpiresAt} <= clock_timestamp()`,
            })
            .from(taskLaunchIntents)
            .where(eq(taskLaunchIntents.id, receipt1.intentId));

          return row?.expired === true;
        },
        { timeout: 5_000, interval: 25 },
      )
      .toBe(true);
    const prepared1 = await prepareTaskLaunchIntent(db, receipt1.intentId);
    expect(prepared1.state).toBe("run_bound");
    expect(prepared1.runId).toBeTruthy();
    const boundRunId = prepared1.runId!;

    const [boundRun] = await db
      .select({ status: runs.status, agentLinkId: runs.agentLinkId })
      .from(runs)
      .where(eq(runs.id, boundRunId));
    expect(boundRun.status).toBe("Pending");
    expect(boundRun.agentLinkId).toBe(linkId);

    const whileBound = await checkAttachmentCapacityForLink(db, linkTarget);
    expect(whileBound.used).toBe(1);
    expect(whileBound.available).toBe(false);
    expect(await claimTaskLaunchIntent(db, receipt2.intentId)).toBeNull();

    // 3. Starting boundRunId subtracts its own preparation debit once (Pending -> Running),
    //    succeeds despite maxConcurrentRuns=1, and keeps total used=1 (not 2).
    const start1 = await tryStartRun(boundRunId, { db });
    expect(start1).toEqual({ started: true });
    const whileRunning = await checkAttachmentCapacityForLink(db, linkTarget);
    expect(whileRunning.used).toBe(1);
    expect(whileRunning.available).toBe(false);
    expect(await claimTaskLaunchIntent(db, receipt2.intentId)).toBeNull();

    // 4. Taskless/trigger Pending run on the saturated link cannot pin the last physical slot
    //    on a capacity-bounded host (maxConcurrentRuns=1 -> 1 free physical slot left).
    const prevSelectedKey = process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
    const prevSupUrl = process.env.MAISTER_SUPERVISOR_URL;
    const prevSelectedCap =
      process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS;
    await db
      .update(executionHosts)
      .set({
        capabilities: { ...(hostRow.capabilities ?? {}), workspaceProtocol: ["v1"] },
        readiness: "ready",
      })
      .where(eq(executionHosts.id, hostRow.id));
    process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY = hostRow.hostKey;
    process.env.MAISTER_SUPERVISOR_URL = "http://127.0.0.1:49999";
    process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS = "1";

    const queuedTriggerRunId = randomUUID();
    const peerFlowRunId = randomUUID();
    try {
      await db.transaction(async (tx) => {
        await tx.insert(runs).values([
          {
            id: queuedTriggerRunId,
            projectId: fixture.projectId,
            runKind: "agent",
            agentId,
            sourceAgentId: agentId,
            agentLinkId: linkId,
            agentKind: "code_delivery",
            agentWorkspace: "none",
            triggerSource: "domain_event",
            status: "Pending",
            flowVersion: "agent",
            flowRevision: "manual",
            launchedAt: new Date(),
            activitySortAt: new Date(),
            activityTimestampProvenance: "launch",
          },
          {
            id: peerFlowRunId,
            projectId: fixture.projectId,
            runKind: "flow",
            flowId: fixture.flowId,
            status: "Pending",
            flowVersion: "v1",
            flowRevision: "fixture",
          },
        ]);
        const [updatedHost] = await tx
          .select()
          .from(executionHosts)
          .where(eq(executionHosts.id, hostRow.id));
        await mintPlacement(tx, {
          runId: queuedTriggerRunId,
          reason: "launch",
          host: updatedHost,
        });
        await mintPlacement(tx, {
          runId: peerFlowRunId,
          reason: "launch",
          host: updatedHost,
        });
      });

      const triggerStart = await tryStartRun(queuedTriggerRunId, { db });
      expect(triggerStart).toMatchObject({
        started: false,
        queueReason: ATTACHMENT_CAPACITY_WAIT_REASON,
      });

      // Zero host slot reservations were pinned by the queued trigger run!
      const triggerHostSlots = await db
        .select({ assignmentId: executionHostSlotReservations.assignmentId })
        .from(executionHostSlotReservations)
        .innerJoin(
          executionAssignments,
          eq(executionAssignments.id, executionHostSlotReservations.assignmentId),
        )
        .where(eq(executionAssignments.runId, queuedTriggerRunId));
      expect(triggerHostSlots).toHaveLength(0);

      // The peer Flow run CAN reserve that last physical host slot cleanly!
      const peerHostReason = await db.transaction((tx) =>
        reserveRunHostCapacity(tx, peerFlowRunId),
      );
      expect(peerHostReason).toBeNull();

      // And now that the 1 physical slot is taken, a second reservation sees host capacity full.
      const secondReason = await db.transaction((tx) =>
        reserveRunHostCapacity(tx, queuedTriggerRunId),
      );
      expect(secondReason).toBe("launch_execution_host_capacity");
    } finally {
      if (prevSelectedKey === undefined)
        delete process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
      else process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY = prevSelectedKey;
      if (prevSupUrl === undefined) delete process.env.MAISTER_SUPERVISOR_URL;
      else process.env.MAISTER_SUPERVISOR_URL = prevSupUrl;
      if (prevSelectedCap === undefined)
        delete process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS;
      else
        process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS =
          prevSelectedCap;
    }

    // Retire the two pending probes before releasing capacity on the shared
    // test database, otherwise the trigger becomes eligible in later cases.
    await db
      .update(runs)
      .set({ status: "Crashed", endedAt: new Date() })
      .where(inArray(runs.id, [queuedTriggerRunId, peerFlowRunId]));
    await db
      .update(runs)
      .set({ status: "Done", endedAt: new Date() })
      .where(eq(runs.id, boundRunId));
    const afterDone = await checkAttachmentCapacityForLink(db, linkTarget);
    expect(afterDone.used).toBe(0);
    expect(afterDone.available).toBe(true);

    // intent2 can now be claimed -> used=1 -> failed prep transitions to held -> used=0!
    const claim2 = await claimTaskLaunchIntent(db, receipt2.intentId);
    expect(claim2).not.toBeNull();
    expect((await checkAttachmentCapacityForLink(db, linkTarget)).used).toBe(1);

    await db.transaction(async (tx) => {
      await declareStageDPlacementWriter(tx);
      const [cur] = await tx
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, receipt2.intentId));
      await tx
        .update(taskLaunchIntents)
        .set({
          state: "held",
          stateVersion: cur.stateVersion + 1,
          reason: "launch_workspace_unavailable",
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(eq(taskLaunchIntents.id, receipt2.intentId));
    });
    const afterFail = await checkAttachmentCapacityForLink(db, linkTarget);
    expect(afterFail.used).toBe(0);
    expect(afterFail.available).toBe(true);
  } finally {
    if (prevWorktreesRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
    else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
    if (prevRuntimeRoot === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
    else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
  }
});

async function seedParkedAssignedPrimaryAttempt(
  db: Db,
  tag: string,
  chosenDisposition: "new_attempt" | "resume" = "new_attempt",
): Promise<{
  taskId: string;
  linkId: string;
  agentId: string;
  runId: string;
  intentId: string;
  hitlRequestId: string;
  acceptedAnswerId: string;
  baseCommit: string;
}> {
  await fakeExecutionHosts(db);
  await db
    .update(platformAcpRunners)
    .set({
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
    })
    .where(eq(platformAcpRunners.id, fixture.runnerId));

  const pkgDir = path.join(root, `${tag}-pkg`);
  await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
  const devPath = path.join(pkgDir, "maister-agents", "dev.md");
  await writeFile(
    devPath,
    "---\nname: Dev\ndescription: delivery\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nImplement the task.\n",
  );
  const installId = randomUUID();
  const agentId = `${tag}-pkg:dev`;
  const linkId = randomUUID();

  await database.pool.query(
    "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local',$2,'v1','rev-1','{}','digest',$3,'Installed','trusted')",
    [installId, `${tag}-pkg`, pkgDir],
  );
  await database.pool.query(
    "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,$4)",
    [randomUUID(), fixture.projectId, installId, `${tag}-pkg`],
  );
  await database.pool.query(
    "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,$2,'v1','authored','Dev','delivery','worktree','session','[\"manual\"]','read_only',$3,true)",
    [agentId, `${tag}-pkg`, devPath],
  );
  await db.insert(agentProjectLinks).values({
    id: linkId,
    agentId,
    projectId: fixture.projectId,
    enabled: true,
    taskParticipation: "manual",
  });

  const taskId = randomUUID();
  await insertAssignedTask(db, {
    id: taskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: `Assigned task ${tag}`,
    prompt: `Deliver ${tag}`,
    assignedAgentLinkId: linkId,
    targetRevision: 1,
    targetSource: "explicit",
  });

  const principal = await interactiveTaskLaunchPrincipal();
  const token = await taskLaunchSettingsToken(db, taskId);
  const receipt = await acceptInteractiveTaskLaunch(
    db,
    principal,
    {
      taskId,
      expectedTaskRevision: 0,
      expectedSettingsToken: token,
      expectedTargetRevision: 1,
    },
    randomUUID(),
  );
  const prepared = await prepareTaskLaunchIntent(db, receipt.intentId);
  expect(prepared.state).toBe("run_bound");
  const runId = prepared.runId!;

  // Park the bound primary run in NeedsInputIdle with an answered assigned question.
  await db
    .update(runs)
    .set({ status: "NeedsInputIdle" })
    .where(eq(runs.id, runId));

  const hitlRequestId = randomUUID();
  const acceptedAnswerId = randomUUID();
  const now = new Date();
  const digest = "a".repeat(64);
  await db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId,
    stepId: "agent",
    kind: "agent_question",
    taskId,
    activationState: "active",
    reTriggerMode: "agent",
    schema: { schemaVersion: 1, fields: [] },
    prompt: "Should I start a clean attempt?",
    assignedQuestionVersion: 1,
    assignedQuestionTurnOrdinal: 1,
    assignedQuestionRequestKey: `req-${tag}`,
    assignedQuestionPayloadDigest: digest,
    requestedDisposition: chosenDisposition === "resume" ? "resume" : "human_choice",
    chosenDisposition,
    continuationInstruction: "Carry forward the chosen API shape.",
    response: { answer: "yes" },
    respondedAt: now,
    acceptedId: acceptedAnswerId,
    answerAcceptedAt: now,
  });

  const [intentRow] = await db
    .select({ settingsSnapshot: taskLaunchIntents.settingsSnapshot })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipt.intentId));

  return {
    taskId,
    linkId,
    agentId,
    runId,
    intentId: receipt.intentId,
    hitlRequestId,
    acceptedAnswerId,
    baseCommit: intentRow.settingsSnapshot.baseCommit ?? "",
  };
}

it("skips a refused parked agent without a dispatch receipt and selects the next Pending agent", async () => {
  const db = database.db;
  const worktreesDir = path.join(root, "parked-worker-worktrees");
  await mkdir(worktreesDir, { recursive: true });
  vi.stubEnv("MAISTER_WORKTREES_ROOT", worktreesDir);
  vi.stubEnv("MAISTER_RUNTIME_ROOT", root);

  try {
    const parked = await seedParkedAssignedPrimaryAttempt(db, "refused", "resume");
    await db.update(hitlRequests).set({
      continuationOutcome: "refused", continuationReason: "resumed_worktree_missing",
    }).where(eq(hitlRequests.id, parked.hitlRequestId));
    const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, parked.intentId));

    expect(intent).toMatchObject({ state: "run_bound", dispatchCommittedAt: null });
    expect.soft((await readPoolWork(db, "agent")).due).toBe(false);
    await db.update(runs).set({ resumeRequestedAt: new Date() }).where(eq(runs.id, parked.runId));
    expect.soft((await readPoolWork(db, "agent")).due).toBe(false);

    const taskId = randomUUID();
    await insertAssignedTask(db, {
      id: taskId,
      projectId: fixture.projectId,
      number: ++sequence,
      title: "Next eligible task",
      prompt: "Start the other task",
      assignedAgentLinkId: parked.linkId,
      targetRevision: 1,
      targetSource: "explicit",
    });
    const next = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      taskId, expectedTaskRevision: 0, expectedTargetRevision: 1,
      expectedSettingsToken: await taskLaunchSettingsToken(db, taskId),
    }, randomUUID());
    const pending = await prepareTaskLaunchIntent(db, next.intentId);
    expect(pending.state).toBe("run_bound");
    expect((await readPoolWork(db, "agent")).due).toBe(true);
    expect((await claimNextPromotionInTx(db, "agent")).decision)
      .toMatchObject({ kind: "task_bound", intentId: next.intentId });
    await db.update(runs).set({ status: "Crashed", endedAt: new Date() }).where(eq(runs.id, pending.runId!));
    expect((await readPoolWork(db, "agent")).due).toBe(false);

    await db.update(hitlRequests).set({
      continuationOutcome: "queued", continuationReason: "explicit_resume", successorRunId: parked.runId,
    }).where(eq(hitlRequests.id, parked.hitlRequestId));
    await db.update(runs).set({ resumeRequestedAt: new Date() }).where(eq(runs.id, parked.runId));
    expect((await readPoolWork(db, "agent")).due).toBe(true);
    await db.update(runs).set({ status: "Crashed", endedAt: new Date() }).where(eq(runs.id, parked.runId));
  } finally {
    vi.unstubAllEnvs();
  }
});

it("IT-DAC-02: enforces assigned-question turn/open/immutability DB constraints and transfers a parked reservation atomically under two-session race", async () => {
  const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
  const worktreesDir = path.join(root, "dac02-worktrees");
  await mkdir(worktreesDir, { recursive: true });
  process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
  process.env.MAISTER_RUNTIME_ROOT = root;

  try {
    const db: Db = database.db;
    const seeded = await seedParkedAssignedPrimaryAttempt(db, "dac02");

    // 1. DB constraint: duplicate (run_id, turn_ordinal, request_key) rejected.
    const dupTurnErr = await db
      .insert(hitlRequests)
      .values({
        id: randomUUID(),
        runId: seeded.runId,
        stepId: "agent",
        kind: "agent_question",
        taskId: seeded.taskId,
        activationState: "pending_termination",
        reTriggerMode: "agent",
        schema: { schemaVersion: 1, fields: [] },
        prompt: "Duplicate turn request key",
        assignedQuestionVersion: 1,
        assignedQuestionTurnOrdinal: 1,
        assignedQuestionRequestKey: "req-dac02",
        assignedQuestionPayloadDigest: "b".repeat(64),
        requestedDisposition: "resume",
      })
      .execute()
      .then(
        () => null,
        (err: unknown) => pgErrorOf(err),
      );
    expect(dupTurnErr).toMatchObject({
      code: "23505",
      constraint: "hitl_assigned_question_turn_request_uq",
    });

    // 2. DB constraint: shape check rejects contradictory triage mode & blank instruction & record_only escalation.
    const triageErr = await db
      .insert(hitlRequests)
      .values({
        id: randomUUID(),
        runId: seeded.runId,
        stepId: "agent",
        kind: "agent_question",
        taskId: seeded.taskId,
        activationState: "pending_termination",
        reTriggerMode: "triage",
        schema: { schemaVersion: 1, fields: [] },
        prompt: "Contradictory triage",
        assignedQuestionVersion: 1,
        assignedQuestionTurnOrdinal: 2,
        assignedQuestionRequestKey: "req-triage",
        assignedQuestionPayloadDigest: "b".repeat(64),
        requestedDisposition: "resume",
      })
      .execute()
      .then(
        () => null,
        (err: unknown) => pgErrorOf(err),
      );
    expect(triageErr).toMatchObject({
      code: "23514",
      constraint: "hitl_assigned_question_shape_check",
    });

    const escalateErr = await db
      .insert(hitlRequests)
      .values({
        id: randomUUID(),
        runId: seeded.runId,
        stepId: "agent",
        kind: "agent_question",
        taskId: seeded.taskId,
        activationState: "active",
        reTriggerMode: "agent",
        schema: { schemaVersion: 1, fields: [] },
        prompt: "Illegal escalation",
        assignedQuestionVersion: 1,
        assignedQuestionTurnOrdinal: 2,
        assignedQuestionRequestKey: "req-escalate",
        assignedQuestionPayloadDigest: "b".repeat(64),
        requestedDisposition: "record_only",
        chosenDisposition: "resume",
        respondedAt: new Date(),
      })
      .execute()
      .then(
        () => null,
        (err: unknown) => pgErrorOf(err),
      );
    expect(escalateErr).toMatchObject({
      code: "23514",
      constraint: "hitl_assigned_question_shape_check",
    });

    // 3. DB constraint: round 2 open question allowed after round 1 is answered,
    //    AND safe downgrade new_attempt -> record_only is allowed,
    //    AND a second concurrent open question on the same Run is rejected.
    const round2Id = randomUUID();
    await db.insert(hitlRequests).values({
      id: round2Id,
      runId: seeded.runId,
      stepId: "agent",
      kind: "agent_question",
      taskId: seeded.taskId,
      activationState: "pending_termination",
      reTriggerMode: "agent",
      schema: { schemaVersion: 1, fields: [] },
      prompt: "Round 2 open question",
      assignedQuestionVersion: 1,
      assignedQuestionTurnOrdinal: 2,
      assignedQuestionRequestKey: "req-round-2",
      assignedQuestionPayloadDigest: "c".repeat(64),
      requestedDisposition: "new_attempt",
    });

    const secondOpenErr = await db
      .insert(hitlRequests)
      .values({
        id: randomUUID(),
        runId: seeded.runId,
        stepId: "agent",
        kind: "agent_question",
        taskId: seeded.taskId,
        activationState: "active",
        reTriggerMode: "agent",
        schema: { schemaVersion: 1, fields: [] },
        prompt: "Concurrent open question",
        assignedQuestionVersion: 1,
        assignedQuestionTurnOrdinal: 3,
        assignedQuestionRequestKey: "req-round-3",
        assignedQuestionPayloadDigest: "d".repeat(64),
        requestedDisposition: "resume",
      })
      .execute()
      .then(
        () => null,
        (err: unknown) => pgErrorOf(err),
      );
    expect(secondOpenErr).toMatchObject({
      code: "23505",
      constraint: "hitl_assigned_question_open_run_uq",
    });

    // Safe downgrade new_attempt -> record_only succeeds on answered round.
    await db
      .update(hitlRequests)
      .set({
        activationState: "active",
        respondedAt: new Date(),
        chosenDisposition: "record_only",
        response: { note: "recorded only" },
      })
      .where(eq(hitlRequests.id, round2Id));

    // 4. DB trigger guard_hitl_answer_receipt: frozen metadata & accepted answer immutable,
    //    while server progress metadata updates are allowed.
    const mutateReqKeyErr = await db
      .update(hitlRequests)
      .set({ assignedQuestionRequestKey: "mutated" })
      .where(eq(hitlRequests.id, seeded.hitlRequestId))
      .execute()
      .then(
        () => null,
        (err: unknown) => pgErrorOf(err),
      );
    expect(mutateReqKeyErr).toMatchObject({
      code: "23514",
      constraint: "hitl_assigned_question_immutable",
    });

    const mutateChosenErr = await db
      .update(hitlRequests)
      .set({ chosenDisposition: "resume" })
      .where(eq(hitlRequests.id, seeded.hitlRequestId))
      .execute()
      .then(
        () => null,
        (err: unknown) => pgErrorOf(err),
      );
    expect(mutateChosenErr).toMatchObject({ code: "23514" });

    // Server progress metadata update succeeds on accepted row.
    await db
      .update(hitlRequests)
      .set({
        continuationOutcome: "queued",
        continuationReason: "awaiting_transfer",
        deliveryAttemptCount: 1,
      })
      .where(eq(hitlRequests.id, seeded.hitlRequestId));

    // Insert a round 3 unanswered question so we also prove transfer closes ONLY unanswered questions
    // while keeping answered round 1 & round 2 intact.
    const openRound3Id = randomUUID();
    await db.insert(hitlRequests).values({
      id: openRound3Id,
      runId: seeded.runId,
      stepId: "agent",
      kind: "agent_question",
      taskId: seeded.taskId,
      activationState: "active",
      reTriggerMode: "agent",
      schema: { schemaVersion: 1, fields: [] },
      prompt: "Unanswered round 3",
      assignedQuestionVersion: 1,
      assignedQuestionTurnOrdinal: 3,
      assignedQuestionRequestKey: "req-round-3-open",
      assignedQuestionPayloadDigest: "e".repeat(64),
      requestedDisposition: "resume",
    });

    // 5. Two-session concurrent atomic transfer race on the parked predecessor.
    const principal = await interactiveTaskLaunchPrincipal();
    const [taskRow] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, seeded.taskId));
    const settingsToken = await taskLaunchSettingsToken(db, seeded.taskId, {
      relaunchOfRunId: seeded.runId,
    });
    const handoff = {
      version: 1 as const,
      kind: "question_new_attempt" as const,
      predecessorRunId: seeded.runId,
      hitlRequestId: seeded.hitlRequestId,
      acceptedAnswerId: seeded.acceptedAnswerId,
      verifiedSeedSha: seeded.baseCommit || null,
      preservedSnapshotRef: null,
    };
    const transferRequest = {
      taskId: seeded.taskId,
      relaunchOfRunId: seeded.runId,
      expectedTaskRevision: taskRow.revision,
      expectedSettingsToken: settingsToken,
      expectedTargetRevision: taskRow.targetRevision,
    };

    const keyA = `transfer-a-${randomUUID()}`;
    const keyB = `transfer-b-${randomUUID()}`;
    const [prepA, prepB] = await Promise.all([
      prepareInteractiveTaskLaunchHandoff(
        db,
        principal,
        transferRequest,
        keyA,
        undefined,
        undefined,
        handoff,
      ),
      prepareInteractiveTaskLaunchHandoff(
        db,
        principal,
        transferRequest,
        keyB,
        undefined,
        undefined,
        handoff,
      ),
    ]);

    const outcomes = await raceForSchedulerLock(db, "IT-DAC-02", () => Promise.allSettled([
      transferPredecessorTaskLaunchReservation(db, {
        prepared: prepA,
        predecessorRunId: seeded.runId,
        allowedPredecessorStatuses: ["NeedsInputIdle", "NeedsInput"],
        handoffCause: "question_new_attempt",
        abandonReason: "superseded by confirmed new attempt",
      }),
      transferPredecessorTaskLaunchReservation(db, {
        prepared: prepB,
        predecessorRunId: seeded.runId,
        allowedPredecessorStatuses: ["NeedsInputIdle", "NeedsInput"],
        handoffCause: "question_new_attempt",
        abandonReason: "superseded by confirmed new attempt",
      }),
    ]));

    const fulfilled = outcomes.filter((o) => o.status === "fulfilled");
    const rejected = outcomes.filter((o) => o.status === "rejected");
    expect(fulfilled).toHaveLength(1);
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toMatchObject({ code: "CONFLICT" });

    const winner = fulfilled[0].value;
    expect(winner.kind).toBe("transferred");
    expect(winner.predecessorStatus).toBe("Abandoned");

    // Predecessor Run is Abandoned, its run_bound intent is settled,
    // answered question stays intact, unanswered question is superseded.
    const [predRun] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, seeded.runId));
    expect(predRun.status).toBe("Abandoned");

    const [predIntent] = await db
      .select({
        state: taskLaunchIntents.state,
        terminalOutcome: taskLaunchIntents.terminalOutcome,
      })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, seeded.intentId));
    expect(predIntent).toEqual({
      state: "settled",
      terminalOutcome: "Abandoned",
    });

    const [answeredRow] = await db
      .select({
        supersededAt: hitlRequests.supersededAt,
        chosenDisposition: hitlRequests.chosenDisposition,
        acceptedId: hitlRequests.acceptedId,
      })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, seeded.hitlRequestId));
    expect(answeredRow.supersededAt).toBeNull();
    expect(answeredRow.chosenDisposition).toBe("new_attempt");
    expect(answeredRow.acceptedId).toBe(seeded.acceptedAnswerId);

    const [closedOpenRow] = await db
      .select({ supersededAt: hitlRequests.supersededAt })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, openRound3Id));
    expect(closedOpenRow.supersededAt).not.toBeNull();

    // Exactly ONE active ordinary successor intent exists with frozen predecessorHandoff witness.
    const allIntents = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, seeded.taskId));
    const activeIntents = allIntents.filter((i) =>
      ["queued", "preparing", "run_bound", "held"].includes(i.state),
    );
    expect(activeIntents).toHaveLength(1);
    expect(activeIntents[0].id).toBe(winner.receipt.intentId);
    expect(activeIntents[0].sourceRunId).toBe(seeded.runId);
    expect(activeIntents[0].executionWitness?.predecessorHandoff).toEqual(
      handoff,
    );

    // Idempotent replay with winning key returns same receipt.
    const winningKey =
      outcomes[0].status === "fulfilled" ? keyA : keyB;
    const replayOutcome = await prepareInteractiveTaskLaunchHandoff(
      db,
      principal,
      transferRequest,
      winningKey,
      undefined,
      undefined,
      handoff,
    );
    expect(replayOutcome.kind).toBe("replayed");
    if (replayOutcome.kind === "replayed") {
      expect(replayOutcome.receipt.intentId).toBe(winner.receipt.intentId);
    }

    // 6. Immutable Done predecessor + reopenCompletedTask transfers without touching Done Run/intent.
    const doneSeeded = await seedParkedAssignedPrimaryAttempt(db, "dac02done");
    await db
      .update(runs)
      .set({ status: "Done", endedAt: new Date() })
      .where(eq(runs.id, doneSeeded.runId));
    await db
      .update(tasks)
      .set({ status: "Done" })
      .where(eq(tasks.id, doneSeeded.taskId));
    const [doneTaskBefore] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, doneSeeded.taskId));
    const [doneIntentBefore] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, doneSeeded.intentId));
    expect(doneIntentBefore.state).toBe("settled");
    expect(doneIntentBefore.terminalOutcome).toBe("Done");

    const doneToken = await taskLaunchSettingsToken(db, doneSeeded.taskId, {
      relaunchOfRunId: doneSeeded.runId,
    });
    const returnHandoff = {
      version: 1 as const,
      kind: "return_for_corrections" as const,
      predecessorRunId: doneSeeded.runId,
      hitlRequestId: null,
      acceptedAnswerId: null,
      verifiedSeedSha: doneSeeded.baseCommit || null,
      preservedSnapshotRef: null,
      reopenedCompletedTask: true,
    };
    const prepDone = await prepareInteractiveTaskLaunchHandoff(
      db,
      principal,
      {
        taskId: doneSeeded.taskId,
        relaunchOfRunId: doneSeeded.runId,
        expectedTaskRevision: doneTaskBefore.revision,
        expectedSettingsToken: doneToken,
        expectedTargetRevision: doneTaskBefore.targetRevision,
      },
      `return-${randomUUID()}`,
      undefined,
      undefined,
      returnHandoff,
    );
    const doneTransfer = await transferPredecessorTaskLaunchReservation(db, {
      prepared: prepDone,
      predecessorRunId: doneSeeded.runId,
      allowedPredecessorStatuses: ["Review", "Done"],
      handoffCause: "return_for_corrections",
      abandonReason: "returned for corrections",
      reopenCompletedTask: true,
    });
    expect(doneTransfer.kind).toBe("transferred");
    expect(doneTransfer.predecessorStatus).toBe("Done");

    const [doneRunAfter] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, doneSeeded.runId));
    const [doneIntentAfter] = await db
      .select({
        state: taskLaunchIntents.state,
        stateVersion: taskLaunchIntents.stateVersion,
        terminalOutcome: taskLaunchIntents.terminalOutcome,
      })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, doneSeeded.intentId));
    const [doneTaskAfter] = await db
      .select({ status: tasks.status, revision: tasks.revision })
      .from(tasks)
      .where(eq(tasks.id, doneSeeded.taskId));
    expect(doneRunAfter.status).toBe("Done");
    expect(doneIntentAfter).toEqual({
      state: "settled",
      stateVersion: doneIntentBefore.stateVersion,
      terminalOutcome: "Done",
    });
    expect(doneTaskAfter.status).toBe("InFlight");
    expect(doneTaskAfter.revision).toBe(doneTaskBefore.revision + 1);
  } finally {
    if (prevWorktreesRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
    else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
    if (prevRuntimeRoot === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
    else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
  }
});

it("IT-EDGE-DAC-01: rolls back predecessor settlement cleanly on failure before successor insertion and preserves predecessor ownership and saved answer", async () => {
  const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
  const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
  const worktreesDir = path.join(root, "edgedac01-worktrees");
  await mkdir(worktreesDir, { recursive: true });
  process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
  process.env.MAISTER_RUNTIME_ROOT = root;

  try {
    const db: Db = database.db;
    const seeded = await seedParkedAssignedPrimaryAttempt(db, "edgedac01");
    const principal = await interactiveTaskLaunchPrincipal();
    const [taskRow] = await db
      .select()
      .from(tasks)
      .where(eq(tasks.id, seeded.taskId));
    const [intentBefore] = await db
      .select({ state: taskLaunchIntents.state, stateVersion: taskLaunchIntents.stateVersion })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, seeded.intentId));

    const settingsToken = await taskLaunchSettingsToken(db, seeded.taskId, {
      relaunchOfRunId: seeded.runId,
    });
    const handoff = {
      version: 1 as const,
      kind: "question_new_attempt" as const,
      predecessorRunId: seeded.runId,
      hitlRequestId: seeded.hitlRequestId,
      acceptedAnswerId: seeded.acceptedAnswerId,
      verifiedSeedSha: seeded.baseCommit || null,
      preservedSnapshotRef: null,
    };
    const transferRequest = {
      taskId: seeded.taskId,
      relaunchOfRunId: seeded.runId,
      expectedTaskRevision: taskRow.revision,
      expectedSettingsToken: settingsToken,
      expectedTargetRevision: taskRow.targetRevision,
    };
    const key = `rollback-${randomUUID()}`;
    const prepared = await prepareInteractiveTaskLaunchHandoff(
      db,
      principal,
      transferRequest,
      key,
      undefined,
      undefined,
      handoff,
    );

    let sawSettledInsideTx = false;
    await expect(
      transferPredecessorTaskLaunchReservation(db, {
        prepared,
        predecessorRunId: seeded.runId,
        allowedPredecessorStatuses: ["NeedsInputIdle", "NeedsInput"],
        handoffCause: "question_new_attempt",
        abandonReason: "superseded by confirmed new attempt",
        hooks: {
          beforeSuccessorInsert: async (tx) => {
            const [inTxIntent] = await tx
              .select({ state: taskLaunchIntents.state })
              .from(taskLaunchIntents)
              .where(eq(taskLaunchIntents.id, seeded.intentId));
            sawSettledInsideTx = inTxIntent?.state === "settled";
            throw new Error("INJECTED_CRASH_BEFORE_SUCCESSOR_INSERT");
          },
        },
      }),
    ).rejects.toThrow("INJECTED_CRASH_BEFORE_SUCCESSOR_INSERT");

    // Prove settlement really executed inside the tx before the crash!
    expect(sawSettledInsideTx).toBe(true);

    // Full rollback: predecessor Run stays NeedsInputIdle, intent stays run_bound with original stateVersion,
    // saved answer is untouched, and ZERO orphan successor intents exist.
    const [runAfter] = await db
      .select({ status: runs.status })
      .from(runs)
      .where(eq(runs.id, seeded.runId));
    expect(runAfter.status).toBe("NeedsInputIdle");

    const [intentAfter] = await db
      .select({ state: taskLaunchIntents.state, stateVersion: taskLaunchIntents.stateVersion })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, seeded.intentId));
    expect(intentAfter).toEqual(intentBefore);

    const [answerAfter] = await db
      .select({
        response: hitlRequests.response,
        chosenDisposition: hitlRequests.chosenDisposition,
        acceptedId: hitlRequests.acceptedId,
        supersededAt: hitlRequests.supersededAt,
      })
      .from(hitlRequests)
      .where(eq(hitlRequests.id, seeded.hitlRequestId));
    expect(answerAfter).toEqual({
      response: { answer: "yes" },
      chosenDisposition: "new_attempt",
      acceptedId: seeded.acceptedAnswerId,
      supersededAt: null,
    });

    const intentsAfterRollback = await db
      .select({ id: taskLaunchIntents.id })
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, seeded.taskId));
    expect(intentsAfterRollback.map((i) => i.id)).toEqual([seeded.intentId]);

    // Retrying with the SAME key after rollback succeeds cleanly with one successor!
    const retryPrepared = await prepareInteractiveTaskLaunchHandoff(
      db,
      principal,
      transferRequest,
      key,
      undefined,
      undefined,
      handoff,
    );
    const retryResult = await transferPredecessorTaskLaunchReservation(db, {
      prepared: retryPrepared,
      predecessorRunId: seeded.runId,
      allowedPredecessorStatuses: ["NeedsInputIdle", "NeedsInput"],
      handoffCause: "question_new_attempt",
      abandonReason: "superseded by confirmed new attempt",
    });
    expect(retryResult.kind).toBe("transferred");
    expect(retryResult.predecessorStatus).toBe("Abandoned");
  } finally {
    if (prevWorktreesRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
    else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
    if (prevRuntimeRoot === undefined) delete process.env.MAISTER_RUNTIME_ROOT;
    else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
  }
});

async function projectOwnedCheckoutEvents(db: Db, runId: string): Promise<number> {
  await projectCanonicalRuntimeObjects({ db, runId });
  const { projected } = await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });

  return projected;
}

async function prepareOwnedCheckout(db: Db, runId: string) {
  return vi.waitFor(async () => {
    await advanceAddressedWorkspaceAdmission(db, runId);
    await projectOwnedCheckoutEvents(db, runId);
    const [workspace] = await db.select().from(workspaces).where(eq(workspaces.runId, runId));

    expect(workspace).toMatchObject({
      ownershipKind: "host_owned",
      worktreePath: null,
      executionWorkspaceId: expect.any(String),
      workspaceMaterializationGeneration: 1,
    });

    return workspace;
  }, { timeout: 10_000 });
}

it("rejects stale placement, then transfers a parked attempt and returns a published branch to the same supervisor", async () => {
  const db: Db = database.db;
  const { projectId, repo } = fixture;
  const worktreesDir = path.join(root, "handoff-worktrees");
  const supervisor = await startRealSupervisor({
    fixture: "mock-acp-librarian.mjs",
    env: {
      MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }),
    },
  });

  try {
    await mkdir(worktreesDir, { recursive: true });
    vi.stubEnv("MAISTER_WORKTREES_ROOT", worktreesDir);
    vi.stubEnv("MAISTER_RUNTIME_ROOT", root);
    const seeded = await seedParkedAssignedPrimaryAttempt(db, "placement");
    const [task] = await db.select().from(tasks).where(eq(tasks.id, seeded.taskId));
    const principal = await interactiveTaskLaunchPrincipal();
    const health = (await (await fetch(supervisor.url + "/health")).json()) as {
      host: { hostKey: string };
    };

    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", health.host.hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "4");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS", JSON.stringify([projectId]));
    const transport = createLocalDirectTransport();
    setDefaultTransportForTests(transport);
    const registration = await ensureLocalExecutionHost({ db, transport });

    if (registration.status !== "registered") throw new Error("missing source verifier");
    await db.update(projects).set({ executionHostAutoPlacement: true }).where(eq(projects.id, projectId));

    const selection = { relaunchOfRunId: seeded.runId, baseCommit: seeded.baseCommit };
    const prepare = async () => prepareInteractiveTaskLaunchHandoff(
      db,
      principal,
      {
        ...selection,
        taskId: task.id,
        expectedTaskRevision: task.revision,
        expectedTargetRevision: task.targetRevision,
        expectedSettingsToken: await taskLaunchHandoffSettingsToken(db, task.id, selection),
      },
      randomUUID(),
      undefined,
      undefined,
      {
        version: 1,
        kind: "question_new_attempt",
        predecessorRunId: seeded.runId,
        hitlRequestId: seeded.hitlRequestId,
        acceptedAnswerId: seeded.acceptedAnswerId,
        verifiedSeedSha: seeded.baseCommit,
        preservedSnapshotRef: null,
      },
    );
    const transfer = (prepared: Awaited<ReturnType<typeof prepare>>) =>
      transferPredecessorTaskLaunchReservation(db, {
        prepared,
        predecessorRunId: seeded.runId,
        allowedPredecessorStatuses: ["NeedsInputIdle"],
        handoffCause: "question_new_attempt",
        abandonReason: "confirmed versioned handoff",
      });
    const stale = await prepare();

    await db.update(projects).set({
      executionHostPreferenceRevision: sql`${projects.executionHostPreferenceRevision} + 1`,
    }).where(eq(projects.id, projectId));
    await expect(transfer(stale)).rejects.toMatchObject({
      details: { reason: "launch_settings_changed" },
    });
    const [original] = await db.select().from(runs).where(eq(runs.id, seeded.runId));

    expect(original.status).toBe("NeedsInputIdle");
    const { receipt } = await transfer(await prepare());
    const [request] = await db.select().from(taskLaunchRequests).where(eq(taskLaunchRequests.id, receipt.intentId));

    expect(request).toMatchObject({
      state: "accepted",
      policyVersion: 2,
      policyKind: "anyEligible",
      sourceWitness: { hostId: registration.host.id, commit: seeded.baseCommit },
    });
    const successor = await prepareTaskLaunchIntent(db, receipt.intentId);

    expect(successor).toMatchObject({ state: "run_bound", reason: null, runId: expect.any(String) });
    expect(successor.runId).not.toBe(seeded.runId);
    if (!successor.runId) throw new Error("The versioned successor has no Run");
    const runId = successor.runId;

    // A subsequent correction must retain this actual checkout's owner even
    // though the project normally allows any eligible execution host.
    startRuntimeEventConsumer({ db, transport, executionHostId: registration.host.id });
    const originalWorkspace = await prepareOwnedCheckout(db, runId);

    await db.update(runs).set({ status: "Review", reviewEnteredAt: new Date() }).where(eq(runs.id, runId));
    const publishedBranch = "feature/reviewed";
    // The local project is the supervisor's approved destination. It has no
    // remote of its own, just like a private repository served directly.
    const publisher = path.join(root, "publisher");
    await git(root, "clone", "--quiet", repo, publisher);
    await git(publisher, "push", "origin", `${seeded.baseCommit}:refs/heads/${publishedBranch}`);
    expect(await git(repo, "remote")).toBe("");
    await db.update(workspaces).set({
      publishedRemote: "origin",
      publishedBranch,
      publishedAt: new Date(),
      branchDelivery: {
        target: null,
        error: null,
        publishedSource: await verifyPublishedSource(publisher, "origin", publishedBranch, seeded.baseCommit),
      },
    }).where(eq(workspaces.runId, runId));
    await db.update(agentProjectLinks).set({
      deliveryPolicyOverride: { strategy: "publish_branch", targetBranch: "main" },
    }).where(eq(agentProjectLinks.id, seeded.linkId));
    const feedback = { runId, instructions: "Complete the remaining review item", continueExistingBranch: true };
    const preview = await previewAgentTaskReturn(db, principal, feedback);

    expect(preview).toMatchObject({
      seedReady: true,
      verifiedSeedSha: seeded.baseCommit,
      branchContinuation: { published: { branch: publishedBranch, expectedPriorHead: seeded.baseCommit } },
    });
    const correction = await submitAgentTaskReturn(db, principal, {
      ...feedback,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      expectedPreviewDigest: preview.previewDigest,
    }, randomUUID());
    const [pinned] = await db.select().from(taskLaunchRequests)
      .where(eq(taskLaunchRequests.id, correction.receipt.intentId));

    expect(pinned).toMatchObject({
      state: "accepted",
      policyKind: "pinned",
      policyHostId: registration.host.id,
      sourceWitness: { hostId: registration.host.id, commit: seeded.baseCommit },
    });
    const rebound = await prepareTaskLaunchIntent(db, correction.receipt.intentId);

    expect(rebound).toMatchObject({ state: "run_bound", reason: null, runId: expect.any(String) });
    if (!rebound.runId) throw new Error("The correction did not bind to a Run");
    const returned = await prepareOwnedCheckout(db, rebound.runId);

    expect(returned.executionWorkspaceId).not.toBe(originalWorkspace.executionWorkspaceId);

    expect(returned).toMatchObject({
      ownershipKind: "host_owned",
      executionHostId: registration.host.id,
      baseCommit: seeded.baseCommit,
      branchDelivery: { continuationWitness: {
        published: { branch: publishedBranch },
        predecessor: { runId },
      } },
    });

    // Archive this attempt through the production retention protocol, then
    // correct it from a private commit that has never existed on origin.
    await db.update(runs).set({ status: "Review", reviewEnteredAt: new Date() }).where(eq(runs.id, rebound.runId));
    await releaseAssignmentForRun(db, rebound.runId, "run_terminal");
    await withEventPump(
      { drainEvents: () => projectOwnedCheckoutEvents(db, returned.runId) },
      returned.runId,
      () => disposeAddressedWorkbench(db, returned, { kind: "archive", actorUserId: fixture.userId }),
    );
    const [archived] = await db.select().from(workspaces).where(eq(workspaces.id, returned.id));

    expect(archived).toMatchObject({
      removedAt: expect.any(Date),
      preservationOutcome: "snapshot_created",
      archivedBranch: expect.stringContaining(`refs/maister/retained-archives/${returned.executionWorkspaceId}/`),
      archivedCommit: expect.stringMatching(/^[a-f0-9]{40}$/),
    });
    const archivedFeedback = { runId: rebound.runId, instructions: "Recover the archived review" };
    expect(archived.archivedCommit).not.toBe(returned.baseCommit);
    const archivedPreview = await previewAgentTaskReturn(db, principal, archivedFeedback);

    expect(archivedPreview).toMatchObject({
      seedKind: "preserved_snapshot",
      seedReady: true,
      verifiedSeedSha: archived.archivedCommit,
      preservedSnapshotRef: archived.archivedBranch,
    });
    const recovered = await submitAgentTaskReturn(db, principal, {
      ...archivedFeedback,
      expectedTaskRevision: archivedPreview.taskRevision,
      expectedTargetRevision: archivedPreview.targetRevision,
      expectedPreviewDigest: archivedPreview.previewDigest,
    }, randomUUID());
    const restored = await prepareTaskLaunchIntent(db, recovered.receipt.intentId);

    expect(restored).toMatchObject({ state: "run_bound", reason: null, runId: expect.any(String) });
    if (!restored.runId) throw new Error("The archived correction did not bind to a Run");
    const [restoration] = await db.select().from(executionCommands).where(and(
      eq(executionCommands.runId, restored.runId),
      eq(executionCommands.kind, "workspace.prepare"),
    ));

    expect(restoration.payload).toMatchObject({
      mode: "ownWorktree",
      repositoryId: projectId,
      commit: archived.archivedCommit,
      retainedRef: archived.archivedBranch,
    });
    expect(await prepareOwnedCheckout(db, restored.runId)).toMatchObject({
      ownershipKind: "host_owned",
      executionHostId: registration.host.id,
      baseCommit: archived.archivedCommit,
    });

    // A previously reviewed commit can still be reachable after someone
    // advances the destination. Reachability cannot authorize that new tip.
    await git(publisher, "switch", "--detach", seeded.baseCommit);
    await git(publisher, "commit", "--allow-empty", "-m", "Advance published branch");
    await git(publisher, "push", "origin", `HEAD:refs/heads/${publishedBranch}`);
    const [project] = await db.select().from(projects).where(eq(projects.id, projectId));

    await expect(resolveTaskLaunchBase(
      db, project, { workspace: "worktree", baseBranch: "main", targetBranch: "main" },
      {}, registration.host.id, null, preview.branchContinuation,
    )).rejects.toMatchObject({ code: "CONFLICT", details: { reason: "prior_head_changed" } });
  } finally {
    await stopRuntimeEventConsumers();
    setDefaultTransportForTests(null);
    vi.unstubAllEnvs();
    await supervisor.kill();
    await db.update(projects).set({
      executionHostAutoPlacement: false,
      executionHostPreferenceRevision: 1,
    }).where(eq(projects.id, projectId));
  }
}, 60_000);

it("concurrent/helper launch started FIRST never blocks an ordinary primary launch, automatic enqueue, or C2 visibility (0569 reservation_lane='ordinary')", async () => {
  const db = database.db;
  const principal = await interactiveTaskLaunchPrincipal();
  const taskId = randomUUID();

  await db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Concurrent helper before primary",
    prompt: "Ordinary primary launch must not be blocked by concurrent lane",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
    launchIntent: "triage_then_launch",
  });

  // Qualify and arm the task so C2 and automatic enqueue also apply.
  const qualification = await prepareTaskQualification(db, {
    projectId: fixture.projectId,
    taskId,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      enqueue: true,
    },
  });

  await db.transaction(qualification.apply);

  const [armedTask] = await db
    .select()
    .from(tasks)
    .where(eq(tasks.id, taskId));

  // 1. Start a concurrent-lane launch FIRST on the task.
  const concurrentSelection = {
    taskId,
    flowId: fixture.flowId,
    expectedTaskRevision: armedTask.revision,
    expectedSettingsToken: await taskLaunchSettingsToken(db, taskId, {
      flowId: fixture.flowId,
    }),
  };
  const concurrentReceipt = await acceptConcurrentInteractiveTaskLaunch(
    db,
    principal,
    concurrentSelection,
    `concurrent-first-${randomUUID()}`,
  );

  expect(concurrentReceipt.state).toBe("queued");
  const [concurrentRow] = await db
    .select({ reservationLane: taskLaunchIntents.reservationLane })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, concurrentReceipt.intentId));

  expect(concurrentRow.reservationLane).toBe("concurrent");

  // 2. C2 visibility still sees the armed task despite the active concurrent intent.
  const c2Rows = await loadC2CandidateRows(db, "flow");

  expect(c2Rows.some((row) => row.taskId === taskId)).toBe(true);

  // 3. Automatic enqueue creates a distinct ordinary intent rather than returning the concurrent intent.
  const autoReceipt = await enqueueQualifiedAutomaticTaskLaunch(db, taskId);

  expect(autoReceipt).not.toBeNull();
  expect(autoReceipt?.intentId).not.toBe(concurrentReceipt.intentId);
  const [ordinaryRow] = await db
    .select({ reservationLane: taskLaunchIntents.reservationLane })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, autoReceipt!.intentId));

  expect(ordinaryRow.reservationLane).toBe("ordinary");

  // 4. Interactive ordinary launch also succeeds when a concurrent intent exists on another task.
  const taskId2 = randomUUID();

  await db.insert(tasks).values({
    id: taskId2,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Interactive ordinary after concurrent",
    prompt: "Ordinary interactive launch after concurrent launch",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  const [t2] = await db.select().from(tasks).where(eq(tasks.id, taskId2));
  const token2 = await taskLaunchSettingsToken(db, taskId2, {
    flowId: fixture.flowId,
  });
  const concurrent2 = await acceptConcurrentInteractiveTaskLaunch(
    db,
    principal,
    {
      taskId: taskId2,
      flowId: fixture.flowId,
      expectedTaskRevision: t2.revision,
      expectedSettingsToken: token2,
    },
    `concurrent-second-${randomUUID()}`,
  );
  const ordinary2 = await acceptInteractiveTaskLaunch(
    db,
    principal,
    {
      taskId: taskId2,
      flowId: fixture.flowId,
      expectedTaskRevision: t2.revision,
      expectedSettingsToken: token2,
    },
    `ordinary-second-${randomUUID()}`,
  );

  expect(ordinary2.intentId).not.toBe(concurrent2.intentId);

  // Clean up queued intents so they do not affect other tests.
  await db
    .update(taskLaunchIntents)
    .set({ state: "cancelled", stateVersion: sql`${taskLaunchIntents.stateVersion} + 1` })
    .where(
      inArray(taskLaunchIntents.id, [
        concurrentReceipt.intentId,
        autoReceipt!.intentId,
        concurrent2.intentId,
        ordinary2.intentId,
      ]),
    );
});

/** Hold the first transaction until PostgreSQL confirms that the other writer
 * is blocked by it. Probe the remaining locks while both transactions are live. */
async function contendWithWriter<T>(
  acquire: (tx: Db) => Promise<void>,
  write: () => Promise<T>,
  probe: (tx: Db) => Promise<void>,
): Promise<T> {
  const db: Db = database.db;
  let pending: Promise<T> | undefined;

  try {
    await db.transaction(async (tx) => {
      await acquire(tx);
      const backend = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
      let finished = false;
      const markFinished = (): void => { finished = true; };

      pending = write();
      void pending.then(markFinished, markFinished);
      await expect.poll(async () => {
        if (finished) return "writer settled before contention";
        const waiters = await database.pool.query(
          "SELECT pid FROM pg_stat_activity WHERE datname=current_database() AND $1=ANY(pg_blocking_pids(pid))",
          [backend.rows[0].pid],
        );

        return waiters.rowCount;
      }, { timeout: 5_000 }).toBe(1);
      await probe(tx);
    });
  } catch (error) {
    const [result] = await Promise.allSettled([pending]);

    if (result.status === "rejected")
      throw new AggregateError([error, result.reason], "Reservation lock probe and writer failed");
    throw error;
  }
  if (!pending) throw new Error("Reservation lock probe did not start its writer");

  return pending;
}

it("enforces canonical lock order for tryStartRun against event ingestion and for agent edits against task assignment and package removal", async () => {
  const db: Db = database.db;
  const { host } = await fakeExecutionHosts(db);

  // The ingestion lock on the Run must stop admission before it locks the host.
  const runId = randomUUID();

  await db.insert(runs).values({
    id: runId,
    projectId: fixture.projectId,
    flowId: fixture.flowId,
    flowVersion: "v1",
    runKind: "flow",
    status: "Pending",
  });
  await db.transaction((tx) =>
    mintPlacement(tx, { runId, host, reason: "launch" }),
  );

  const startResult = await contendWithWriter(
    async (tx) => {
      await tx.execute(sql`SELECT id FROM runs WHERE id = ${runId} FOR NO KEY UPDATE`);
    },
    () => tryStartRun(runId, { db }),
    async (tx) => {
      const next = await tx.execute(sql`SELECT id FROM execution_hosts WHERE id = ${host.id} FOR NO KEY UPDATE NOWAIT`);
      expect(next.rowCount).toBe(1);
    },
  );

  expect(startResult.started).toBe(true);
  await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId));

  // When host capacity blocks admission, the Run must already be locked.
  const runId2 = randomUUID();

  await db.insert(runs).values({
    id: runId2,
    projectId: fixture.projectId,
    flowId: fixture.flowId,
    flowVersion: "v1",
    runKind: "flow",
    status: "Pending",
  });
  await db.transaction((tx) =>
    mintPlacement(tx, { runId: runId2, host, reason: "launch" }),
  );
  const startResult2 = await contendWithWriter(
    async (tx) => {
      await tx.execute(sql`SELECT id FROM execution_hosts WHERE id = ${host.id} FOR NO KEY UPDATE`);
    },
    () => tryStartRun(runId2, { db }),
    async (tx) => {
      const run = await tx.execute(sql`SELECT id FROM runs WHERE id = ${runId2} FOR UPDATE SKIP LOCKED`);
      expect(run.rowCount).toBe(0);
    },
  );
  expect(startResult2.started).toBe(true);
  await db.update(runs).set({ status: "Done" }).where(eq(runs.id, runId2));

  // Seed the rows shared by package removal, link edits, and task assignment.
  const pkgId = randomUUID();
  const packageName = `lock-order-pkg-${pkgId.slice(0, 8)}`;
  const agentId = `${packageName}:dev`;
  const linkId = randomUUID();
  const pkgDir = path.join(root, packageName);
  const agentPath = path.join(pkgDir, "maister-agents", "dev.md");

  await mkdir(path.dirname(agentPath), { recursive: true });
  await writeFile(
    agentPath,
    [
      "---",
      "name: Lock Dev",
      "description: Lock order verification agent",
      "kind: code_delivery",
      "workspace: worktree",
      "mode: session",
      "platform_mcp: false",
      "triggers:",
      "  - manual",
      "risk_tier: standard",
      "---",
      "Verify lock ordering.",
      "",
    ].join("\n"),
  );
  await db.insert(packageInstalls).values({
    id: pkgId,
    sourceUrl: `local:${pkgDir}`,
    name: packageName,
    versionLabel: "1.0.0",
    resolvedRevision: "rev-1",
    manifest: { schema_version: 1, name: packageName, version: "1.0.0" },
    manifestDigest: "c".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await db.insert(projectPackageAttachments).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    packageName,
    packageInstallId: pkgId,
  });
  await db.insert(agents).values({
    id: agentId,
    packageName,
    versionLabel: "1.0.0",
    origin: "git",
    name: "Lock Dev",
    description: "Lock order verification agent",
    kind: "code_delivery",
    workspace: "worktree",
    mode: "session",
    riskTier: "standard",
    triggers: ["manual"],
    sourcePath: agentPath,
    enabled: true,
  });
  await db.insert(agentProjectLinks).values({
    id: linkId,
    projectId: fixture.projectId,
    agentId,
    enabled: true,
    taskParticipation: "manual",
  });

  const assignedTaskId = randomUUID();

  await db.insert(tasks).values({
    id: assignedTaskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Lock order assigned task",
    prompt: "Check detachAgent vs detachPackage lock order",
    assignedAgentLinkId: linkId,
    targetRevision: 1,
    targetSource: "explicit",
  });
  const lockQual = await prepareTaskQualification(db, {
    projectId: fixture.projectId,
    taskId: assignedTaskId,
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
      enqueue: false,
    },
  });

  await db.transaction(lockQual.apply);
  const [qualAssigned] = await db
    .select({
      inputRevision: tasks.qualificationInputRevision,
      qualificationId: tasks.currentQualificationId,
      qualificationRevision: tasks.currentQualificationRevision,
    })
    .from(tasks)
    .where(eq(tasks.id, assignedTaskId));
  const doneRunId = randomUUID();

  await db.insert(runs).values({
    id: doneRunId,
    projectId: fixture.projectId,
    taskId: assignedTaskId,
    agentId,
    agentLinkId: linkId,
    runKind: "agent",
    agentKind: "code_delivery",
    agentWorkspace: "worktree",
    flowVersion: "agent",
    status: "Done",
    taskAdmissionSnapshot: {
      version: 1,
      policyVersion: 1,
      mode: "required",
      inputRevision: qualAssigned.inputRevision,
      qualificationId: qualAssigned.qualificationId,
      qualificationRevision: qualAssigned.qualificationRevision,
      evidenceTarget: "main",
      evidenceSha: "a".repeat(40),
      parent: null,
    },
  });

  // A participation downgrade holds the project lock. The competing edit
  // must wait before locking its task and reject the newly ineligible link.
  const unassignedTaskId = randomUUID();

  await db.insert(tasks).values({
    id: unassignedTaskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "Link FOR SHARE serialization",
    prompt: "Must serialize with updateAgentLink",
  });
  const updateImpact = await readBindingImpact(db, {
    projectId: fixture.projectId,
    agentId,
  });
  await expect(contendWithWriter(
    (tx) => updateAgentLink(
      {
        projectId: fixture.projectId,
        agentId,
        patch: { taskParticipation: "off" },
        review: updateImpact.guard,
      },
      tx,
    ),
    () => updateTask(
      unassignedTaskId,
      fixture.projectId,
      { executionTarget: { kind: "agent", attachmentId: linkId } },
      db,
    ),
    async (tx) => {
      const task = await tx.execute(sql`SELECT id FROM tasks WHERE id = ${unassignedTaskId} FOR UPDATE NOWAIT`);
      expect(task.rowCount).toBe(1);
    },
  )).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "target_ineligible" },
  });

  const detachImpact = await readBindingImpact(db, {
    projectId: fixture.projectId,
    agentId,
  });
  // detachPackage takes the dependency project first. A competing detach
  // may own the task reservation but must leave all downstream rows free.
  const detached = await contendWithWriter(
    async (tx) => { await lockDependencyProject(tx, fixture.projectId); },
    () => detachAgent({
      projectId: fixture.projectId,
      agentId,
      review: detachImpact.guard,
      clearAssignedTasks: true,
      actorUserId: fixture.userId,
    }, db),
    async (tx) => {
      const run = await tx.execute(sql`SELECT id FROM runs WHERE id = ${doneRunId} FOR UPDATE NOWAIT`);
      const task = await tx.execute(sql`SELECT id FROM tasks WHERE id = ${assignedTaskId} FOR UPDATE NOWAIT`);
      const link = await tx.execute(sql`SELECT id FROM agent_project_links WHERE id = ${linkId} FOR UPDATE NOWAIT`);

      expect([run.rowCount, task.rowCount, link.rowCount]).toEqual([1, 1, 1]);
    },
  );

  expect(detached).toEqual({ clearedTaskCount: 1 });
});
