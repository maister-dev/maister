import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { readBindingImpact } from "@/lib/agents/binding-review";
import { detachAgent, updateAgentLink } from "@/lib/agents/project-links";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  agentProjectLinks,
  agents,
  executionAssignments,
  executionHostSlotReservations,
  executionHosts,
  packageInstalls,
  platformAcpRunners,
  projectPackageAttachments,
  runs,
  taskExternalSources,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
} from "@/lib/db/schema";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { mintPlacement } from "@/lib/execution-host";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { lockDependencyProject } from "@/lib/project-dependencies/package-writes";
import { tryStartRun } from "@/lib/scheduler/admission";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  checkAttachmentCapacityForLink,
} from "@/lib/scheduler/attachment-capacity";
import { loadC2CandidateRows } from "@/lib/scheduler/c2-eligibility";
import { updateTask } from "@/lib/services/tasks";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { closingReferenceForRun } from "@/lib/tasks/external-source/service";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import {
  acceptConcurrentInteractiveTaskLaunch,
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import {
  insertAssignedTask,
  insertAssignedTaskInTransaction,
} from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { qualificationFixture } from "@/test-support/task-qualification";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import {
  contendWithWriter as contendWithWriterForDb,
  expectReservationRefusal,
  insertLegacyRun as insertLegacyRunForFixture,
  mixedLaunch as mixedLaunchForCtx,
  type MixedLaunch,
} from "./helpers/launch-reservation-fixtures";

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

const mixedLaunch = () =>
  mixedLaunchForCtx({
    database,
    fixture,
    root,
    nextSequence: () => ++sequence,
  });

const insertLegacyRun = (db: Db, launch: MixedLaunch) =>
  insertLegacyRunForFixture(fixture, db, launch);

const contendWithWriter = <T,>(
  acquire: (tx: Db) => Promise<void>,
  write: () => Promise<T>,
  probe: (tx: Db) => Promise<void>,
) => contendWithWriterForDb(database, acquire, write, probe);

it("withdraws a retained Flow's GitHub closing reference on reservation or reassignment", async () => {
  const launch = await mixedLaunch();
  const { taskId, candidate } = launch;
  const db = database.db;
  const id = await insertLegacyRun(db, launch);
  const read = () =>
    closingReferenceForRun(
      db,
      { id, taskId },
      {
        provider: "github",
        repoUrl: "https://github.com/acme/repo.git",
      },
    );

  await db.insert(taskExternalSources).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    taskId,
    sourceKind: "github",
    sourceInstance: "github.com",
    scopeKey: "acme/repo",
    externalId: "103",
    externalKey: "#103",
    externalUrl: "https://github.com/acme/repo/issues/103",
    origin: "manual",
    createdByActorType: "user",
  });
  await db.update(runs).set({ status: "Failed" }).where(eq(runs.id, id));
  expect(await read()).toBe("Closes acme/repo#103");
  await db.insert(taskLaunchIntents).values(candidate);
  expect(await read()).toBeNull();
  await db
    .update(taskLaunchIntents)
    .set({ state: "cancelled", stateVersion: candidate.stateVersion + 1 })
    .where(eq(taskLaunchIntents.id, candidate.id));
  expect(await read()).toBe("Closes acme/repo#103");
  await db
    .update(tasks)
    .set({ flowId: null, targetRevision: 1, targetSource: "explicit" })
    .where(eq(tasks.id, taskId));
  expect(await read()).toBeNull();
});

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

  await insertAssignedTask(db, {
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
