import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import pino from "pino";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { getDb } from "@/lib/db/client";
import {
  agents,
  evaluationParticipants,
  evaluationStudies,
  executionAssignments,
  executionCommands,
  executionHostProjectGrants,
  executionHosts,
  hitlRequests,
  nodeAttempts,
  projects,
  projectTokens,
  runs,
  runSessionIncarnations,
  taskLaunchIntents,
  taskRelations,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { ingestRuntimeEventBatch } from "@/lib/execution-host/events/ingest";
import { projectHitlAnswer } from "@/lib/hitl-answer-view";
import { getRunDetail } from "@/lib/queries/run";
import { restartFailedFlowNode, resumeCrashedRun } from "@/lib/runs/recover";
import { crashRunningRun } from "@/lib/runs/state-transitions";
import { tryStartRun } from "@/lib/scheduler";
import { respondToHitl } from "@/lib/services/hitl";
import { addTaskRelation } from "@/lib/social/relations";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { previewBudgetRestart } from "@/lib/tasks/launch-budget-restart";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import {
  assertTaskLaunchRelaunchSource,
  captureConcurrentTaskLaunchRelaunchSource,
  captureTaskLaunchRelaunchSource,
  interactiveTaskLaunchRecoveryAuthority,
  tokenTaskLaunchRecoveryAuthority,
} from "@/lib/tasks/launch-continuation";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { taskLaunchInputForRun } from "@/lib/tasks/launch-execution-input";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import {
  establishExecutionChildAdmission,
  prepareTaskDeliveryAdmission,
} from "@/lib/tasks/qualification-admission";
import { issueToken } from "@/lib/tokens/issue";
import {
  automaticSelectorAdmissionSnapshot,
  seedAcceptedAutomaticQualification,
} from "@/test-support/automatic-qualification";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { raceInLockOrder } from "@/test-support/fault-barriers";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import {
  seedTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import {
  bindBudgetSession as bindBudgetSessionForCtx,
  budgetSource as budgetSourceForCtx,
  committedCrash as committedCrashForCtx,
  committedRun as committedRunForCtx,
  pendingRun as pendingRunForCtx,
  pendingSource as pendingSourceForCtx,
  setupContinuationFlowManifest,
  type LaunchContinuationContext,
} from "./helpers/launch-continuation-fixtures";

let database: StartedPostgresTestDb;
let fixture: TaskLaunchFixture;
let root: string;
let number = 0;
let hostFixture: Awaited<ReturnType<typeof fakeExecutionHosts>>;

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));
vi.mock("@/lib/authz", async (original) => {
  const actual = await original<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: async () => ({ id: fixture.userId, role: "admin" }),
    requireProjectAction: (
      projectId: string,
      action: import("@/lib/authz").ProjectAction,
    ) => actual.requireProjectActionForUser(fixture.userId, projectId, action),
  };
});
vi.mock("@/lib/supervisor-client", async (original) => ({
  ...(await original<typeof import("@/lib/supervisor-client")>()),
  checkSupervisorHealth: async () => ({ kind: "available" }),
  listSessions: async () => [],
}));

function ctx(): LaunchContinuationContext {
  return {
    database,
    fixture,
    root,
    hostFixture,
    nextNumber: () => ++number,
  };
}

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_continuation",
  });
  root = await mkdtempReal("task-launch-continuation-");
  fixture = await seedTaskLaunchFixture(database, root);
  hostFixture = await fakeExecutionHosts(database.db);
  vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(root, "worktrees"));
  vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(root, "runtime"));
  await setupContinuationFlowManifest(database, fixture);
}, 180_000);

afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

const pendingRun = () => pendingRunForCtx(ctx());
const committedRun = () => committedRunForCtx(ctx());
const committedCrash = () => committedCrashForCtx(ctx());
const budgetSource = () => budgetSourceForCtx(ctx());
const bindBudgetSession = (runId: string) =>
  bindBudgetSessionForCtx(ctx(), runId);
const pendingSource = (
  initialRunContext?: Parameters<typeof pendingSourceForCtx>[1],
) => pendingSourceForCtx(ctx(), initialRunContext);

it.each(["cancel", "start"])(
  "fences a concurrent cancellation and first admission in reservation order (%s first)",
  async (first) => {
    const { taskId, intentId, runId, stateVersion } = await pendingRun();
    const principal = await interactiveTaskLaunchPrincipal();
    const cancel = () => cancelInteractiveTaskLaunch(
      database.db, principal, intentId, { expectedStateVersion: stateVersion }, randomUUID(),
    );
    const start = () => tryStartRun(runId, { db: database.db });
    const results = await raceInLockOrder<unknown>(
      database.pool, "SELECT pg_advisory_xact_lock(1818326383,hashtext($1))", [taskId],
      first === "cancel" ? [cancel, start] : [start, cancel],
    );

    expect(results).toMatchObject([
      { status: "fulfilled", value: first === "cancel" ? { state: "cancelled" } : { started: true } },
      {
        status: "rejected",
        reason: { details: { reason: first === "cancel" ? "launch_worker_fenced" : "launch_state_changed" } },
      },
    ]);
    const [row] = await database.db.select({
      status: runs.status, committed: taskLaunchIntents.dispatchCommittedAt,
    }).from(runs).innerJoin(taskLaunchIntents, eq(taskLaunchIntents.id, runs.taskLaunchIntentId))
      .where(eq(runs.id, runId));

    expect(row).toEqual(first === "cancel"
      ? { status: "Abandoned", committed: null }
      : { status: "Running", committed: expect.any(Date) });
    if (first === "start") await crashRunningRun(runId, "agent-session-gone", { db: database.db });
  },
);

it.each(["ingest", "start"])(
  "serializes first admission and event ingestion on the Run before host capacity (%s first)",
  async (first) => {
    const { runId } = await pendingRun();
    const [owner] = await database.db.select({
      id: executionAssignments.id, hostId: executionHosts.id, hostKey: executionHosts.hostKey,
      epoch: executionAssignments.epoch,
    }).from(executionAssignments)
      .innerJoin(executionHosts, eq(executionHosts.id, executionAssignments.executionHostId))
      .where(eq(executionAssignments.runId, runId));
    const streamId = randomUUID();

    // Each race owns a single synthetic event. Leave the fake supervisor's
    // checkpoint stream and cursor untouched for the subsequent recovery tests.
    onTestFinished(async () => {
      await database.pool.query(
        "UPDATE execution_event_streams SET state='closed', closed_at=now() WHERE execution_host_id=$1 AND stream_id=$2",
        [owner.hostId, streamId],
      );
    });
    const logger = pino({ enabled: false });
    const warnings = vi.spyOn(logger, "warn");
    const ingest = () => ingestRuntimeEventBatch({
      db: database.db, executionHostId: owner.hostId, logger,
      envelopes: [{
        envelopeVersion: 1, eventId: randomUUID(), hostKey: owner.hostKey,
        hostBootId: hostFixture.fake.identity.bootId, streamId, sequence: "0",
        runId, assignmentId: owner.id, assignmentEpoch: owner.epoch, hostSessionId: randomUUID(),
        eventType: "session.update", occurredAt: new Date().toISOString(),
        payloadSchema: "maister.session.update.v1", payload: { update: { state: "working" } },
      }],
    });
    const start = () => tryStartRun(runId, { db: database.db });
    const results = await raceInLockOrder<unknown>(
      database.pool, "SELECT 1 FROM runs WHERE id=$1 FOR UPDATE", [runId],
      first === "ingest" ? [ingest, start] : [start, ingest],
    );

    expect(results[first === "start" ? 0 : 1]).toMatchObject({ status: "fulfilled", value: { started: true } });
    expect(results[first === "ingest" ? 0 : 1]).toMatchObject({ status: "fulfilled", value: { acceptedCount: 1 } });
    expect(warnings).not.toHaveBeenCalledWith(expect.anything(), "runtime-event-batch-retried");
    await crashRunningRun(runId, "agent-session-gone", { db: database.db });
  },
);


it("reacquires the original task reservation when restarting a failed node", async () => {
  const source = await committedRun();
  const attemptId = randomUUID();

  await database.db.insert(nodeAttempts).values({
    id: attemptId,
    runId: source.runId,
    nodeId: "check",
    nodeType: "check",
    status: "Failed",
    endedAt: new Date(),
  });
  await database.db
    .update(runs)
    .set({
      status: "Failed",
      currentStepId: null,
      endedAt: new Date(),
    })
    .where(eq(runs.id, source.runId));
  const [original] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  await expect(
    restartFailedFlowNode(source.runId, attemptId, {
      db: database.db,
      executionHosts: hostFixture.hosts,
      recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(
        await interactiveTaskLaunchPrincipal(),
      ),
    }),
  ).resolves.toEqual({ state: "resumed" });
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(intent.state).toBe("run_bound");
  expect(intent.dispatchReceipt).toEqual(original.dispatchReceipt);
  expect(intent.inputSnapshot).toEqual(original.inputSnapshot);
});

it("LA08 a v2 crash recovery requires fresh current recovery authority before claiming the original reservation", async () => {
  const source = await committedCrash();
  const drive = vi.fn(async () => {});

  await expect(
    resumeCrashedRun(source.runId, {
      db: database.db,
      executionHosts: hostFixture.hosts,
      runFlow: drive,
    }),
  ).rejects.toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "launch_recovery_authority_required" },
  });
  expect(drive).not.toHaveBeenCalled();
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(intent.state).toBe("settled");
  expect(intent.terminalOutcome).toBe("Crashed");
});


it("LA08 refuses a previously previewed restart when another checkpoint owns the parked Run", async () => {
  const source = await budgetSource();
  const principal = await interactiveTaskLaunchPrincipal();
  const preview = await previewBudgetRestart(database.db, principal, source.runId, source.hitlRequestId);

  await database.db.insert(hitlRequests).values({
    id: randomUUID(),
    runId: source.runId,
    kind: "hook_trip",
    stepId: "check",
    prompt: "Newer checkpoint",
    schema: { kind: "hook_trip", rule: "repetition" },
  });
  await expect(respondToHitl({
    runId: source.runId,
    hitlRequestId: source.hitlRequestId,
    body: { optionId: "restart", restartLaunch: preview.request },
  }, { kind: "user", userId: fixture.userId, label: "Fixture user" }, {
    db: database.db,
    executionHosts: hostFixture.hosts,
    restartPrincipal: principal,
  })).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "stale_checkpoint_question" },
  });
  const [gate] = await database.db.select().from(hitlRequests)
    .where(eq(hitlRequests.id, source.hitlRequestId));

  expect(gate.response).toBeNull();
});

it("LA08 budget restart without a displayed request witness refuses before changing the source execution", async () => {
  const source = await budgetSource();
  const hitlRequestId = source.hitlRequestId;

  await expect(
    respondToHitl(
      { runId: source.runId, hitlRequestId, body: { optionId: "restart" } },
      { kind: "user", userId: fixture.userId, label: "Fixture user" },
      { db: database.db, executionHosts: hostFixture.hosts },
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "budget_restart_preview_required" },
  });
  const [run] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, source.runId));
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(run.status).toBe("NeedsInput");
  expect(intent.state).toBe("run_bound");
});


it.each(["checkpointed", "unconfirmed"] as const)(
  "recovers a budget decision after host session expiry (%s)", async (state) => {
    const { runId, hitlRequestId } = await budgetSource();
    const principal = await interactiveTaskLaunchPrincipal();
    const db = database.db;
    const admin = { kind: "user" as const, userId: fixture.userId, label: "Fixture user" };
    const deps = { db, executionHosts: hostFixture.hosts, restartPrincipal: principal };
    const { request } = await previewBudgetRestart(db, principal, runId, hitlRequestId);
    const confirm = () => respondToHitl({
      runId, hitlRequestId, body: { optionId: "restart", restartLaunch: request },
    }, admin, deps);
    const { sessionId, client } = await bindBudgetSession(runId);
    if (state === "checkpointed") {
      await client.checkpoint(sessionId);
      const [retired] = await db.select().from(runSessionIncarnations)
        .where(eq(runSessionIncarnations.hostSessionId, sessionId));

      expect(retired.state).toBe("checkpointed");
    }
    hostFixture.fake.sessions.delete(sessionId);

    if (state === "checkpointed") {
      expect((await confirm()).status).toBe(202);
      expect(hostFixture.fake.callsOf("checkpointSession")
        .filter((call) => call.envelope?.fence.runId === runId)).toHaveLength(1);
    } else {
      await expect(confirm()).rejects.toMatchObject({ code: "PRECONDITION" });
      const [gate] = await db.select().from(hitlRequests).where(eq(hitlRequests.id, hitlRequestId));

      expect(gate).toMatchObject({ respondedAt: null, response: { stage: "failed" } });
      const abandon = await respondToHitl({
        runId, hitlRequestId, body: { optionId: "abandon" },
      }, admin, deps);

      expect(abandon.ok).toBe(true);
    }
  },
);

it.each([
  ["before issue", "placement drift"],
  ["after issue", "placement drift"],
  ["before issue", "withdrawn host"],
  ["after issue", "withdrawn host"],
  ["before issue", "new blocker"],
  ["after issue", "new blocker"],
] as const)("reconciles a lost restart worker %s on %s", async (boundary, change) => {
  const { runId, hitlRequestId, taskId } = await budgetSource();
  const principal = await interactiveTaskLaunchPrincipal();
  const db = database.db;
  const preview = () => previewBudgetRestart(db, principal, runId, hitlRequestId);
  const [project] = await db.select().from(projects).where(eq(projects.id, fixture.projectId));
  const withdrawn = change === "withdrawn host";
  const admin = { kind: "user" as const, userId: fixture.userId, label: "Fixture user" };
  const deps = { db, executionHosts: hostFixture.hosts, restartPrincipal: principal };
  const first = await preview();
  const confirm = (restartLaunch: typeof first.request) =>
    respondToHitl(
      { runId, hitlRequestId, body: { optionId: "restart", restartLaunch } },
      admin, deps,
    );
  const { sessionId, client } = await bindBudgetSession(runId);
  // Persist both sides of the issue boundary, discarding the delivery
  // closure just as a worker exit before the wire call would.
  const checkpointId = await getDb().transaction(async (tx) => {
    const checkpoint = boundary === "after issue"
      ? await client.prepareQuestionCheckpoint(tx, sessionId, null)
      : null;

    await tx.update(hitlRequests).set({
      response: {
        stage: "claimed", optionId: "restart", claimId: randomUUID(),
        restartLaunch: first.request, checkpointCommandId: checkpoint?.commandId ?? null,
      },
    }).where(eq(hitlRequests.id, hitlRequestId));

    return checkpoint?.commandId;
  });
  try {
    if (withdrawn) {
      await db.update(projects).set({ repoUrl: "https://git.example.test/team/repo.git" })
        .where(eq(projects.id, fixture.projectId));
      const host = await seedReadyProjectSupervisor(db, {
        projectId: fixture.projectId, adminId: fixture.userId, runnerId: fixture.runnerId, slots: 2,
      });
      await db.update(projects).set({ defaultExecutionHostId: host.hostId })
        .where(eq(projects.id, fixture.projectId));
      await db.update(executionHostProjectGrants).set({ revokedAt: new Date() })
        .where(eq(executionHostProjectGrants.hostId, host.hostId));
    } else if (change === "new blocker") {
      const blockerId = randomUUID();

      await db.insert(tasks).values({
        id: blockerId, projectId: fixture.projectId, number: ++number,
        title: "Blocking task", prompt: "Resolve first", flowId: fixture.flowId, runnerId: fixture.runnerId,
      });
      await addTaskRelation({
        projectId: fixture.projectId, fromTaskId: blockerId, toTaskId: taskId,
        kind: "blocks", actor: { type: "user", id: fixture.userId },
      }, db);
    } else {
      await db.update(projects).set({ executionHostAutoPlacement: true })
        .where(eq(projects.id, fixture.projectId));
    }
    // A fresh Run page must recover the exact confirmed request, even
    // when the selected host can no longer issue a fresh preview.
    const retryStored = async () => {
      const detail = await getRunDetail(runId);
      const pending = detail?.pendingHitls.find((row) => row.hitlRequestId === hitlRequestId);

      expect(pending).toMatchObject({
        answerState: "answer_stored", claimStage: "claimed", availableOptions: [],
        storedResponse: { optionId: "restart", restartLaunch: first.request },
      });
      const saved = pending?.storedResponse;

      if (!saved || !("restartLaunch" in saved)) throw new Error("Restart receipt missing");

      return confirm(saved.restartLaunch);
    };

    if (checkpointId) {
      hostFixture.fake.failOnce("checkpointSession", new MaisterError("EXECUTOR_UNAVAILABLE", "Transport deferred", {
        details: { reason: "waiting_for_transport_capability", operation: "checkpointSession" },
      }));
      await expect(retryStored()).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      const [held] = await db.select().from(hitlRequests).where(eq(hitlRequests.id, hitlRequestId));

      expect(held).toMatchObject({
        respondedAt: null, response: { stage: "claimed", checkpointCommandId: checkpointId },
      });
      expect(hostFixture.fake.sessions.get(sessionId)?.status).toBe("live");
    }
    const refusal = {
      "new blocker": { code: "PRECONDITION", message: expect.stringContaining("classification: blocked") },
      "withdrawn host": { code: "PRECONDITION", details: { reason: "host_ineligible" } },
      "placement drift": { code: "CONFLICT", details: { reason: "launch_settings_changed" } },
    };

    await expect(retryStored()).rejects.toMatchObject(refusal[change]);
    const [gate] = await db.select().from(hitlRequests).where(eq(hitlRequests.id, hitlRequestId));

    expect(gate).toMatchObject({
      respondedAt: null, response: { stage: "failed", restartLaunch: first.request },
    });
    expect(hostFixture.fake.sessions.get(sessionId)?.status).toBe(checkpointId ? "exited" : "live");
    if (change !== "placement drift") {
      const checkpointCalls = hostFixture.fake.callsOf("checkpointSession")
        .filter((op) => op.args[0] === sessionId);
      expect(checkpointCalls.map((op) => op.envelope?.command.id))
        .toEqual(checkpointId ? [checkpointId, checkpointId] : []);
      const discard = await respondToHitl({
        runId, hitlRequestId, body: { optionId: "abandon" },
      }, admin, deps);
      expect(discard.status).toBe(200);
      const [discarded] = await db.select().from(runs).where(eq(runs.id, runId));
      expect(discarded.status).toBe("Failed");
      hostFixture.fake.sessions.delete(sessionId);
      return;
    }
  } finally {
    hostFixture.fake.clearFaults();
    await db.update(projects).set({
      executionHostAutoPlacement: project.executionHostAutoPlacement,
      defaultExecutionHostId: project.defaultExecutionHostId,
      repoUrl: project.repoUrl,
    })
      .where(eq(projects.id, fixture.projectId));
  }
  await db.update(tasks).set({ prompt: "New decision after worker loss", revision: sql`${tasks.revision}+1` })
    .where(eq(tasks.id, taskId));
  const fresh = await preview();

  if (boundary === "before issue") {
    // An interrupted older worker has no explicit command marker. A new
    // confirmation may replace it only after checking the retained request.
    await db.update(hitlRequests).set({
      response: { stage: "claimed", optionId: "restart", claimId: randomUUID(), restartLaunch: first.request },
    }).where(eq(hitlRequests.id, hitlRequestId));
  }
  const response = await confirm(fresh.request);

  expect(response.status).toBe(202);
  const commands = await db.select().from(executionCommands).where(eq(executionCommands.runId, runId));

  const checkpoints = commands.filter((command) => command.kind === "session.checkpoint");

  expect(checkpoints).toMatchObject([{
    targetSessionId: sessionId, state: "succeeded", ...(checkpointId ? { id: checkpointId } : {}),
  }]);
  expect(hostFixture.fake.callsOf("checkpointSession").filter((op) => op.args[0] === sessionId))
    .toHaveLength(checkpointId ? 2 : 1);
  const { intentId } = await response.json();
  const [intent] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, intentId));

  await cancelInteractiveTaskLaunch(db, principal, intent.id, {
    expectedStateVersion: intent.stateVersion,
  }, randomUUID());
  hostFixture.fake.sessions.delete(sessionId);
});

it("releases the exact failed budget restart claim when placement changes before the second preparation", async () => {
  const source = await budgetSource();
  const principal = await interactiveTaskLaunchPrincipal();
  const db = database.db;
  const preview = () => previewBudgetRestart(db, principal, source.runId, source.hitlRequestId);
  const first = await preview();
  const confirm = (restartLaunch: typeof first.request) =>
    respondToHitl(
      {
        runId: source.runId, hitlRequestId: source.hitlRequestId,
        body: { optionId: "restart", restartLaunch },
      },
      { kind: "user", userId: fixture.userId, label: "Fixture user" },
      { db, executionHosts: hostFixture.hosts, restartPrincipal: principal },
    );

  // The commit that stores the claim also changes placement, so both real
  // preparations run on opposite sides of a deterministic revision change.
  await database.pool.query(`
    CREATE FUNCTION drift_budget_placement() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN
      UPDATE projects SET execution_host_auto_placement=true
        WHERE id=(SELECT project_id FROM runs WHERE id=NEW.run_id);
      RETURN NEW;
    END $$;
    CREATE TRIGGER drift_budget_placement AFTER UPDATE OF response ON hitl_requests
      FOR EACH ROW WHEN (NEW.kind='budget_breach' AND NEW.response->>'stage'='claimed')
      EXECUTE FUNCTION drift_budget_placement();
  `);
  try {
    await expect(confirm(first.request)).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "launch_settings_changed" },
    });
    const [gate] = await db.select().from(hitlRequests).where(eq(hitlRequests.id, source.hitlRequestId));
    expect(gate).toMatchObject({
      respondedAt: null, response: { stage: "failed", restartLaunch: first.request },
    });
  } finally {
    await database.pool.query("DROP FUNCTION drift_budget_placement() CASCADE");
    await db.update(projects).set({ executionHostAutoPlacement: false })
      .where(eq(projects.id, fixture.projectId));
  }
  await db.update(tasks).set({ prompt: "Revised restart plan", revision: sql`${tasks.revision}+1` })
    .where(eq(tasks.id, source.taskId));
  const fresh = await preview();
  expect(fresh.request.expectedTaskRevision).toBe(first.request.expectedTaskRevision + 1);
  const accepted = await confirm(fresh.request);
  expect(accepted.status).toBe(202);
  expect(await (await confirm(fresh.request)).json()).toEqual(await accepted.json());
  expect(await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.taskId, source.taskId)))
    .toHaveLength(2);
});

it("LA08 budget restart atomically hands off to one fresh manual intent, rolls back on failed audit and replays its exact stored decision", async () => {
  const source = await budgetSource();
  const helperId = randomUUID();
  const agentId = "fixture:" + randomUUID();

  // A helper awaiting review has no primary delivery reservation.
  await seedAcceptedAutomaticQualification(database, fixture.projectId, source.taskId);
  await database.db.insert(agents).values({
    id: agentId, packageName: "fixture", versionLabel: "v1", origin: "authored",
    name: "Reviewer", description: "Fixture", workspace: "none", mode: "session",
    triggers: ["manual"], riskTier: "standard", sourcePath: "fixture.md",
  });
  await database.db.insert(runs).values({
    id: helperId, projectId: fixture.projectId, taskId: source.taskId,
    runKind: "agent", agentId, sourceAgentId: agentId, agentWorkspace: "none",
    executionRole: "auxiliary", flowVersion: "agent", status: "Review",
    taskAdmissionSnapshot: await automaticSelectorAdmissionSnapshot(database, source.taskId),
    launchedAt: new Date(), activitySortAt: new Date(), activityTimestampProvenance: "launch",
  });
  const principal = await interactiveTaskLaunchPrincipal();
  const preview = await previewBudgetRestart(
    database.db,
    principal,
    source.runId,
    source.hitlRequestId,
  );
  const input = {
    runId: source.runId,
    hitlRequestId: source.hitlRequestId,
    body: { optionId: "restart", restartLaunch: preview.request },
  };
  const actor = {
    kind: "user" as const,
    userId: fixture.userId,
    label: "Fixture user",
  };
  const deps = {
    db: database.db,
    executionHosts: hostFixture.hosts,
    restartPrincipal: principal,
  };

  await expect(
    respondToHitl(input, actor, {
      ...deps,
      recordSuccessAudit: async () => {
        throw new MaisterError("CRASH", "Fixture audit failed");
      },
    }),
  ).rejects.toMatchObject({ code: "CRASH" });
  const [untouched] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, source.runId));
  const [oldIntent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(untouched.status).toBe("NeedsInput");
  expect(oldIntent.state).toBe("run_bound");
  await database.db
    .update(hitlRequests)
    .set({
      response: {
        optionId: "restart",
        stage: "claimed",
        restartLaunch: preview.request,
      },
    })
    .where(eq(hitlRequests.id, source.hitlRequestId));
  const [stranded] = await database.db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, source.hitlRequestId));

  expect(
    projectHitlAnswer({
      kind: stranded.kind,
      response: stranded.response,
      responseIsNotNull: true,
      respondedAt: stranded.respondedAt,
    }).storedResponse,
  ).toEqual(input.body);
  const responses = await Promise.all([
    respondToHitl(input, actor, deps),
    respondToHitl(input, actor, deps),
  ]);
  const receipts = await Promise.all(
    responses.map((response) => response.json()),
  );

  expect(responses.map((response) => response.status)).toEqual([202, 202]);
  expect(receipts[0]).toEqual(receipts[1]);
  const [helper] = await database.db.select({ status: runs.status }).from(runs)
    .where(eq(runs.id, helperId));

  expect(helper.status).toBe("Review");
  expect(receipts[0]).toMatchObject({
    state: "restart_queued",
    runStatus: "Failed",
  });
  expect(receipts[0]).not.toHaveProperty("newRunId");
  const [successor] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, receipts[0].intentId));
  const [gate] = await database.db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, source.hitlRequestId));

  expect(successor).toMatchObject({
    basis: { kind: "manual", userId: fixture.userId },
    sourceRunId: source.runId,
    state: "queued",
    inputSnapshot: { prompt: preview.prompt },
  });
  expect(successor.settingsSnapshot).toMatchObject({
    serverExecution: {
      kind: "budget_restart",
      execution: {
        triggerSource: "manual",
        triggerPayload: {
          oldRunId: source.runId,
          hitlRequestId: source.hitlRequestId,
        },
      },
    },
  });
  expect(gate.response).toMatchObject({
    restartLaunch: preview.request,
    launchIntentId: successor.id,
  });
  const bound = await prepareTaskLaunchIntent(database.db, successor.id);

  if (!bound.runId)
    throw new Error(`Budget successor did not bind: ${bound.reason}`);
  const [nextRun] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, bound.runId));

  expect(nextRun.triggerPayload).toMatchObject({
    kind: "budget_restart",
    oldRunId: source.runId,
    hitlRequestId: source.hitlRequestId,
  });
  expect(nextRun.taskLaunchIntentId).toBe(successor.id);
  await database.db
    .update(tasks)
    .set({ prompt: "Future task revision" })
    .where(eq(tasks.id, source.taskId));
  const replay = await respondToHitl(input, actor, deps);

  expect(await replay.json()).toMatchObject({
    intentId: receipts[0].intentId,
    newRunId: bound.runId,
  });
  expect(
    await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, source.taskId)),
  ).toHaveLength(2);
});

it("LA08 budget restart cannot turn actor attribution or a stale preview into manual authority", async () => {
  const source = await budgetSource();
  const principal = await interactiveTaskLaunchPrincipal();
  const preview = await previewBudgetRestart(
    database.db,
    principal,
    source.runId,
    source.hitlRequestId,
  );
  const input = {
    runId: source.runId,
    hitlRequestId: source.hitlRequestId,
    body: { optionId: "restart", restartLaunch: preview.request },
  };
  const actor = {
    kind: "user" as const,
    userId: fixture.userId,
    label: "Fixture user",
  };

  await expect(
    respondToHitl(input, actor, {
      db: database.db,
      executionHosts: hostFixture.hosts,
    }),
  ).rejects.toMatchObject({
    details: { reason: "budget_restart_preview_required" },
  });
  await database.db
    .update(tasks)
    .set({
      prompt: "Changed before confirmation",
      revision: sql`${tasks.revision}+1`,
    })
    .where(eq(tasks.id, source.taskId));
  await expect(
    respondToHitl(input, actor, {
      db: database.db,
      executionHosts: hostFixture.hosts,
      restartPrincipal: principal,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "launch_input_changed" },
  });
  const [run] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, source.runId));

  expect(run.status).toBe("NeedsInput");
  expect(
    await database.db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, source.taskId)),
  ).toHaveLength(1);
});

it("LA08 same-run recovery keeps accepted input and first receipt while minting a new execution epoch", async () => {
  const source = await committedCrash();
  const [original] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));
  const [crashed] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, source.runId));

  await database.db
    .update(tasks)
    .set({ prompt: "Edited task after crash" })
    .where(eq(tasks.id, source.taskId));
  const drive = vi.fn(async () => {});
  const result = await resumeCrashedRun(source.runId, {
    db: database.db,
    executionHosts: hostFixture.hosts,
    runFlow: drive,
    recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(
      await interactiveTaskLaunchPrincipal(),
    ),
  });
  const [recovered] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, source.runId));
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(result).toEqual({ state: "redispatched" });
  expect(drive).toHaveBeenCalledOnce();
  expect(intent.state).toBe("run_bound");
  expect(intent.dispatchReceipt).toEqual(original.dispatchReceipt);
  expect(intent.dispatchCommittedAt).toEqual(original.dispatchCommittedAt);
  expect(intent.inputSnapshot).toEqual(original.inputSnapshot);
  expect(recovered.executionAssignmentId).not.toBe(
    crashed.executionAssignmentId,
  );
  const epochs = await database.db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, source.runId));

  expect(epochs.map((assignment) => assignment.epoch).sort()).toEqual([1, 2]);
  expect((await taskLaunchInputForRun(database.db, recovered))?.prompt).toBe(
    "Original committed prompt",
  );
  await crashRunningRun(source.runId, "agent-session-gone", {
    db: database.db,
  });
});

it("LA08 a newer ordinary launch blocks old recovery without stealing its reservation or dispatching", async () => {
  const source = await committedCrash();
  const principal = await interactiveTaskLaunchPrincipal();
  const [task] = await database.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, source.taskId));
  const successor = await acceptInteractiveTaskLaunch(
    database.db,
    principal,
    {
      taskId: source.taskId,
      expectedTaskRevision: task.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(
        database.db,
        source.taskId,
        { relaunchOfRunId: source.runId },
      ),
      relaunchOfRunId: source.runId,
    },
    randomUUID(),
  );
  const drive = vi.fn(async () => {});
  const result = await resumeCrashedRun(source.runId, {
    db: database.db,
    executionHosts: hostFixture.hosts,
    runFlow: drive,
    recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(principal),
  });
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));
  const [owner] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, successor.intentId));

  expect(result).toEqual({ state: "launch-conflict" });
  expect(drive).not.toHaveBeenCalled();
  expect(intent.state).toBe("settled");
  expect(owner.state).toBe("queued");
  expect(owner.sourceRunId).toBe(source.runId);
});

it("LA08 current recovery scope permits continuation and revoked or launch-only tokens cannot reuse it", async () => {
  const source = await committedCrash();
  const launchToken = await issueToken(
    {
      projectId: fixture.projectId,
      name: "Launch only",
      scopes: ["runs:launch"],
    },
    database.db,
  );
  const recoverToken = await issueToken(
    {
      projectId: fixture.projectId,
      name: "Recover only",
      scopes: ["runs:recover"],
    },
    database.db,
  );
  const launchAuthority = tokenTaskLaunchRecoveryAuthority(
    await tokenTaskLaunchPrincipal(database.db, launchToken.secret),
  );
  const authority = tokenTaskLaunchRecoveryAuthority(
    await tokenTaskLaunchPrincipal(database.db, recoverToken.secret),
  );
  const drive = vi.fn(async () => {});
  const options = {
    db: database.db,
    executionHosts: hostFixture.hosts,
    runFlow: drive,
  };

  await expect(
    resumeCrashedRun(source.runId, {
      ...options,
      recoveryAuthority: launchAuthority,
    }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(
    await resumeCrashedRun(source.runId, {
      ...options,
      recoveryAuthority: authority,
    }),
  ).toEqual({ state: "redispatched" });
  expect(drive).toHaveBeenCalledOnce();
  await crashRunningRun(source.runId, "agent-session-gone", {
    db: database.db,
  });
  await database.db
    .update(projectTokens)
    .set({ revoked_at: new Date() })
    .where(eq(projectTokens.id, recoverToken.tokenId));
  await expect(
    resumeCrashedRun(source.runId, {
      ...options,
      recoveryAuthority: authority,
    }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(drive).toHaveBeenCalledOnce();
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(intent.state).toBe("settled");
});

it("LA08 a busy workspace refuses recovery without reacquiring the settled launch", async () => {
  const source = await committedCrash();

  await database.db
    .update(workspaces)
    .set({
      lifecycleOperationState: "claiming",
      lifecycleOperationName: "discardChanges",
      lifecycleOperationAttemptId: randomUUID(),
      lifecycleOperationExpectedRunStatus: "Crashed",
      lifecycleOperationClaimedAt: new Date(),
      lifecycleOperationLeaseExpiresAt: new Date(Date.now() + 60_000),
    })
    .where(eq(workspaces.runId, source.runId));
  const drive = vi.fn(async () => {});
  const result = await resumeCrashedRun(source.runId, {
    db: database.db,
    executionHosts: hostFixture.hosts,
    runFlow: drive,
    recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(
      await interactiveTaskLaunchPrincipal(),
    ),
  });
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(result).toEqual({ state: "workspace-busy" });
  expect(intent.state).toBe("settled");
  expect(drive).not.toHaveBeenCalled();
});

it("LA08 a v2 manual parent derives real child admission, and changed plan, input or parent cannot reuse it", async () => {
  const source = await committedCrash();

  await resumeCrashedRun(source.runId, {
    db: database.db,
    executionHosts: hostFixture.hosts,
    runFlow: async () => {},
    recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(
      await interactiveTaskLaunchPrincipal(),
    ),
  });
  const childTaskId = randomUUID();

  await database.db.insert(tasks).values({
    id: childTaskId,
    projectId: fixture.projectId,
    number: ++number,
    title: "Derived execution child",
    prompt: "The scoped child objective",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  await database.db.insert(taskRelations).values({
    projectId: fixture.projectId,
    fromTaskId: source.taskId,
    toTaskId: childTaskId,
    kind: "parent_of",
    actorType: "system",
  });
  const lineage = {
    projectId: fixture.projectId,
    parentRunId: source.runId,
    childTaskId,
  };

  await database.db.transaction((tx) =>
    establishExecutionChildAdmission(tx as unknown as Db, {
      ...lineage,
      planRevision: "plan-v1",
    }),
  );
  const obsoletePlan = await prepareTaskDeliveryAdmission(database.db, {
    projectId: fixture.projectId,
    taskId: childTaskId,
  });

  await database.db.transaction((tx) =>
    establishExecutionChildAdmission(tx as unknown as Db, {
      ...lineage,
      planRevision: "plan-v2",
    }),
  );
  await expect(
    database.db.transaction((tx) => obsoletePlan.apply(tx as unknown as Db)),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "qualification_stale" },
  });
  const admitted = await prepareTaskDeliveryAdmission(database.db, {
    projectId: fixture.projectId,
    taskId: childTaskId,
  });
  const childRunId = randomUUID();

  await database.db.transaction(async (tx) => {
    const snapshot = await admitted.apply(tx as unknown as Db);

    await tx.insert(runs).values({
      id: childRunId,
      projectId: fixture.projectId,
      taskId: childTaskId,
      status: "Pending",
      runKind: "flow",
      flowId: fixture.flowId,
      flowVersion: "v1",
      taskAdmissionSnapshot: snapshot,
    });
  });
  const [child] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, childRunId));

  expect(child.taskAdmissionSnapshot).toMatchObject({
    mode: "execution_child",
    qualificationId: null,
    parent: {
      parentRunId: source.runId,
      parentLegacy: false,
      planRevision: "plan-v2",
    },
  });
  await database.db
    .update(tasks)
    .set({ prompt: "A different child objective" })
    .where(eq(tasks.id, childTaskId));
  await expect(
    prepareTaskDeliveryAdmission(database.db, {
      projectId: fixture.projectId,
      taskId: childTaskId,
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION" });
  await database.db.transaction((tx) =>
    establishExecutionChildAdmission(tx as unknown as Db, {
      ...lineage,
      planRevision: "plan-v3",
    }),
  );
  await crashRunningRun(source.runId, "agent-session-gone", {
    db: database.db,
  });
  await expect(
    prepareTaskDeliveryAdmission(database.db, {
      projectId: fixture.projectId,
      taskId: childTaskId,
    }),
  ).rejects.toMatchObject({
    details: { reason: "qualification_parent_unavailable" },
  });
});


it("LA08 scoped source lineage retains the real Flow pin and scheduled request, without borrowing active-run authority", async () => {
  const agentId = `fixture:${randomUUID()}`;

  await database.db.insert(agents).values({
    id: agentId,
    packageName: "fixture",
    versionLabel: "v1",
    origin: "authored",
    name: "Scheduled delivery",
    description: "Fixture",
    workspace: "worktree",
    mode: "session",
    triggers: ["cron"],
    riskTier: "standard",
    sourcePath: "fixture.md",
  });
  const scheduledRequestSnapshot = {
    version: 1 as const,
    scheduleId: randomUUID(),
    triggerAttemptId: randomUUID(),
    requestAtLaunch: "Frozen scheduled request",
  };

  const source = await pendingSource({ agentId, scheduledRequestSnapshot });

  await expect(
    captureTaskLaunchRelaunchSource(database.db, source),
  ).rejects.toMatchObject({
    details: { reason: "launch_source_status_invalid" },
  });
  expect(
    await captureConcurrentTaskLaunchRelaunchSource(database.db, source),
  ).toMatchObject({
    runId: source.sourceRunId,
    projectId: source.projectId,
    taskId: source.taskId,
    packageInstallId: null,
  });
  await database.db
    .update(runs)
    .set({ status: "Failed" })
    .where(eq(runs.id, source.sourceRunId));
  const captured = await captureTaskLaunchRelaunchSource(database.db, source);

  expect(captured).toMatchObject({
    runId: source.sourceRunId,
    taskId: source.taskId,
    agentId,
    scheduledRequestSnapshot,
    packageInstallId: null,
    evaluation: null,
  });
  expect(captured.flowRevisionId).toBeTruthy();
  expect(captured).not.toHaveProperty("prompt");
  await expect(
    captureTaskLaunchRelaunchSource(database.db, {
      ...source,
      taskId: randomUUID(),
    }),
  ).rejects.toMatchObject({ details: { reason: "launch_source_unavailable" } });
  await expect(
    captureTaskLaunchRelaunchSource(database.db, {
      ...source,
      projectId: randomUUID(),
    }),
  ).rejects.toMatchObject({ details: { reason: "launch_source_unavailable" } });
});

it("LA08 queued lineage detects source removal and study policy drift while keeping ordinal allocation out of its immutable identity", async () => {
  const source = await pendingSource();

  await database.db
    .update(runs)
    .set({ status: "Failed" })
    .where(eq(runs.id, source.sourceRunId));
  const studyId = randomUUID();
  const participantId = randomUUID();

  await database.db.insert(evaluationStudies).values({
    id: studyId,
    projectId: source.projectId,
    taskId: source.taskId,
    title: "Lineage",
    status: "open",
  });
  await database.db.insert(evaluationParticipants).values({
    id: participantId,
    studyId,
    runId: source.sourceRunId,
    sourceType: "launched",
    label: "Recipe #1",
    replicateGroup: "recipe",
    replicateOrdinal: 1,
    launchReason: "initial",
  });
  const captured = await captureTaskLaunchRelaunchSource(database.db, source);

  expect(captured.evaluation).toEqual({
    studyId,
    recipeId: null,
    replicateGroup: "recipe",
    sourceRemoved: false,
  });
  await database.db.insert(evaluationParticipants).values({
    id: randomUUID(),
    studyId,
    runId: null,
    sourceType: "launched",
    label: "Recipe #2",
    replicateGroup: "recipe",
    replicateOrdinal: 2,
    launchReason: "replicate",
  });
  await expect(
    assertTaskLaunchRelaunchSource(database.db, captured),
  ).resolves.toBeUndefined();
  await database.db
    .update(evaluationParticipants)
    .set({ removedAt: new Date() })
    .where(eq(evaluationParticipants.id, participantId));
  await expect(
    assertTaskLaunchRelaunchSource(database.db, captured),
  ).rejects.toMatchObject({ details: { reason: "launch_source_changed" } });
  const removed = await captureTaskLaunchRelaunchSource(database.db, source);

  expect(removed.evaluation?.sourceRemoved).toBe(true);
  await database.db
    .update(evaluationStudies)
    .set({ status: "archived" })
    .where(eq(evaluationStudies.id, studyId));
  await expect(
    assertTaskLaunchRelaunchSource(database.db, removed),
  ).rejects.toMatchObject({ details: { reason: "launch_source_changed" } });
  expect(
    (await captureTaskLaunchRelaunchSource(database.db, source)).evaluation,
  ).toBeNull();
});

it("LA08 observes a crash committed after recovery navigation and reacquires the original reservation under the Run lock", async () => {
  const source = await committedRun();
  const principal = await interactiveTaskLaunchPrincipal();
  const drive = vi.fn(async () => {});
  let recovering: ReturnType<typeof resumeCrashedRun> | undefined;

  await database.db.transaction(async (tx) => {
    await tx
      .select({ id: runs.id })
      .from(runs)
      .where(eq(runs.id, source.runId))
      .for("update");
    recovering = resumeCrashedRun(source.runId, {
      db: database.db,
      executionHosts: hostFixture.hosts,
      runFlow: drive,
      recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(principal),
    });
    await expect
      .poll(
        async () => {
          const blocked = await database.pool.query(
            "SELECT count(*)::int n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock' AND pid<>pg_backend_pid()",
          );

          return blocked.rows[0].n;
        },
        { timeout: 10_000 },
      )
      .toBeGreaterThan(0);
    expect(
      await crashRunningRun(source.runId, "agent-session-gone", {
        db: tx as unknown as Db,
      }),
    ).toMatchObject({ ok: true });
  });
  expect(await recovering).toEqual({ state: "redispatched" });
  expect(drive).toHaveBeenCalledOnce();
  const [intent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, source.intentId));

  expect(intent).toMatchObject({ state: "run_bound", terminalOutcome: null });
  expect(intent.dispatchReceipt).not.toBeNull();
  await crashRunningRun(source.runId, "agent-session-gone", {
    db: database.db,
  });
});
