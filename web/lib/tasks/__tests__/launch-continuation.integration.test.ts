import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { after, NextRequest } from "next/server";
import pino from "pino";
import { afterAll, beforeAll, expect, it, onTestFinished, vi } from "vitest";

import { PATCH as patchSettings } from "@/app/api/projects/[slug]/settings/route";
import { dirtyCheckoutDuringHandoff, raceHandoffAtSeedRead } from "@/test-support/handoff-race";
import { getDb } from "@/lib/db/client";
import {
  agents,
  evaluationParticipants,
  evaluationStudies,
  executionAssignments,
  executionCommands,
  executionHosts,
  executionHostProjectGrants,
  runSessionIncarnations,
  runSessions,
  nodeAttempts,
  flowRevisions,
  flows,
  projects,
  runs,
  tasks,
  taskLaunchIntents,
  projectTokens,
  workspaces,
  taskRelations,
  hitlRequests,
} from "@/lib/db/schema";
import { respondToHitl } from "@/lib/services/hitl";
import { addTaskRelation } from "@/lib/social/relations";
import { completeTask, completeTaskFromConfirmedMerge } from "@/lib/services/task-completion";
import { cancelInteractiveTaskLaunch } from "@/lib/tasks/launch-cancel";
import {
  filterDisclosableRunIds,
  readableKnowledgeRunIds,
} from "@/lib/brain/knowledge-run-disclosure";
import { previewBudgetRestart } from "@/lib/tasks/launch-budget-restart";
import { MaisterError } from "@/lib/errors";
import { projectHitlAnswer } from "@/lib/hitl-answer-view";
import { getBoardData } from "@/lib/queries/board";
import { getRunDetail } from "@/lib/queries/run";
import { requireActiveUserById } from "@/lib/authz";
import { loadTaskDetailPageData } from "@/lib/queries/task-detail-page";
import { getWorkTable } from "@/lib/queries/work-table";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchHandoffSettingsPreview,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import {
  captureTaskLaunchRelaunchSource,
  captureConcurrentTaskLaunchRelaunchSource,
  assertTaskLaunchRelaunchSource,
  interactiveTaskLaunchRecoveryAuthority,
  tokenTaskLaunchRecoveryAuthority,
} from "@/lib/tasks/launch-continuation";
import { tokenTaskLaunchPrincipal } from "@/lib/tasks/launch-token";
import { issueToken } from "@/lib/tokens/issue";
import {
  establishExecutionChildAdmission,
  prepareTaskDeliveryAdmission,
} from "@/lib/tasks/qualification-admission";
import { taskLaunchInputForRun } from "@/lib/tasks/launch-execution-input";
import {
  bindPendingTaskLaunchFixture,
  seedTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import {
  seedBoundPrimaryAgentRun,
  withTaskLaunchTransaction,
} from "@/test-support/primary-task-launch";
import { seedAcceptedQualificationFixture } from "@/test-support/accepted-qualification";
import { automaticSelectorAdmissionSnapshot, seedAcceptedAutomaticQualification } from "@/test-support/automatic-qualification";
import { raceInLockOrder } from "@/test-support/fault-barriers";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { ingestRuntimeEventBatch } from "@/lib/execution-host/events/ingest";
import { prepareTaskLaunchFirstDispatch } from "@/lib/tasks/launch-first-dispatch";
import { takeSchedulerLock, tryStartRun } from "@/lib/scheduler";
import { crashRunningRun } from "@/lib/runs/state-transitions";
import { restartFailedFlowNode, resumeCrashedRun } from "@/lib/runs/recover";
import { resolveWorkspacePublishName, verifyPublishedSource } from "@/lib/workbench-git/publication";
import { loadGitState } from "@/lib/workbench-git/read-model";
import { exportWorkbenchBranch } from "@/lib/workbench-lifecycle/git-ops";
import { deliverRunIfAutoReady } from "@/lib/runs/auto-delivery";
import { addIgnoredNestedCheckout, commitFile, gitIn, remoteHead } from "@/test-support/git-remote-fixture";
import { verifyExistingPrCorrection } from "./existing-pr-correction";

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

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_continuation",
  });
  root = await mkdtempReal("task-launch-continuation-");
  fixture = await seedTaskLaunchFixture(database, root);
  hostFixture = await fakeExecutionHosts(database.db);
  vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(root, "worktrees"));
  vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(root, "runtime"));
  const manifest = {
    schemaVersion: 1,
    name: "Continuation",
    nodes: [
      {
        id: "check",
        type: "check",
        action: { command: "true" },
        retry_safe: true,
        transitions: { success: "done" },
      },
    ],
  };
  const [flow] = await database.db
    .select()
    .from(flows)
    .where(eq(flows.id, fixture.flowId));

  if (!flow.enabledRevisionId)
    throw new Error("Continuation fixture has no revision");
  await database.db
    .update(flowRevisions)
    .set({ manifest })
    .where(eq(flowRevisions.id, flow.enabledRevisionId));
  await database.db
    .update(flows)
    .set({ manifest })
    .where(eq(flows.id, flow.id));
}, 180_000);
afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

async function pendingRun(): Promise<{
  stateVersion: number;
  taskId: string;
  intentId: string;
  runId: string;
}> {
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++number,
    title: "Recover frozen input",
    prompt: "Original committed prompt",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  const accepted = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId,
      expectedTaskRevision: 0,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
    },
    randomUUID(),
  );
  const prepared = await prepareTaskLaunchIntent(
    database.db,
    accepted.intentId,
  );

  if (!prepared.runId)
    throw new Error(`Run preparation failed: ${prepared.reason}`);
  return { taskId, intentId: accepted.intentId, runId: prepared.runId, stateVersion: prepared.stateVersion };
}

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

async function committedRun(): Promise<{ taskId: string; intentId: string; runId: string }> {
  const { runId, taskId, intentId } = await pendingRun();
  const dispatch = await prepareTaskLaunchFirstDispatch(database.db, runId);

  if (!dispatch) throw new Error("Expected the first dispatch witness");
  await database.db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await dispatch.apply(tx as unknown as Db);
    await tx
      .update(runs)
      .set({ status: "Running", currentStepId: "check" })
      .where(eq(runs.id, runId));
  });

  return { taskId, intentId, runId };
}

async function committedCrash(): Promise<
  Awaited<ReturnType<typeof committedRun>>
> {
  const source = await committedRun();

  await crashRunningRun(source.runId, "agent-session-gone", {
    db: database.db,
  });

  return source;
}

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

async function budgetSource(): Promise<{
  taskId: string;
  intentId: string;
  runId: string;
  hitlRequestId: string;
}> {
  const source = await committedCrash();

  await resumeCrashedRun(source.runId, {
    db: database.db,
    executionHosts: hostFixture.hosts,
    runFlow: async () => {},
    recoveryAuthority: interactiveTaskLaunchRecoveryAuthority(
      await interactiveTaskLaunchPrincipal(),
    ),
  });
  await database.db
    .update(runs)
    .set({ status: "NeedsInput" })
    .where(eq(runs.id, source.runId));
  const hitlRequestId = randomUUID();

  await database.db.insert(hitlRequests).values({
    id: hitlRequestId,
    runId: source.runId,
    stepId: "check",
    kind: "budget_breach",
    prompt: "Budget requires a decision",
    schema: {
      kind: "budget_breach",
      scope: "run",
      meter: "tokens",
      current: 120,
      limit: 100,
      decisions: ["raise", "abandon"],
    },
  });

  return { ...source, hitlRequestId };
}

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

async function bindBudgetSession(runId: string) {
  const db = database.db;
  const sessionId = randomUUID();
  const acpSessionId = randomUUID();
  const client = await hostFixture.hosts.forRun(runId, { teardown: true });
  const { assignment } = client;
  const [session] = await db.update(runSessions)
    .set({ hostSessionId: sessionId, acpSessionId, executionAssignmentId: assignment.id })
    .where(eq(runSessions.runId, runId)).returning();

  await db.insert(runSessionIncarnations).values({
    id: randomUUID(), runId, runSessionId: session.id, acpSessionId,
    executionAssignmentId: assignment.id, executionHostId: assignment.executionHostId,
    assignmentEpoch: assignment.epoch, hostSessionId: sessionId,
    hostBootId: hostFixture.fake.identity.bootId, state: "active", origin: "native",
  });
  hostFixture.fake.sessions.set(sessionId, {
    sessionId, runId, stepId: "check", acpSessionId,
    executionWorkspaceId: "workspace", assignmentEpoch: assignment.epoch,
    createdByCommandId: randomUUID(), status: "live",
  });

  return { sessionId, client };
}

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

async function pendingSource(
  initialRunContext?: Parameters<typeof bindPendingTaskLaunchFixture>[2],
): Promise<{ taskId: string; sourceRunId: string; projectId: string }> {
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++number,
    title: "Fresh retry",
    prompt: "Original frozen source",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });
  const accepted = await acceptInteractiveTaskLaunch(
    database.db,
    await interactiveTaskLaunchPrincipal(),
    {
      taskId,
      expectedTaskRevision: 0,
      expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
    },
    randomUUID(),
  );
  const bound = await bindPendingTaskLaunchFixture(
    database,
    accepted.intentId,
    initialRunContext,
  );

  return { taskId, sourceRunId: bound.runId, projectId: fixture.projectId };
}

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

async function seedPrimaryAgentRunForReturnTest(args: {
  runId?: string;
  taskId: string;
  taskNumber: number;
  targetRevision: number;
  linkId: string;
  agentId: string;
  packageInstallId: string;
  packageName: string;
  workspace: "worktree" | "repo_read" | "none";
  finalStatus: "Review" | "Done";
  baseCommit: string | null;
  mergeCommitSha?: string | null;
  deliveryPolicySnapshot: Record<string, unknown>;
  contract: Record<string, unknown>;
  contractSha256: string;
  predecessorRunId?: string | null;
}): Promise<{ runId: string; intentId: string }> {
  const { createHash } = await import("node:crypto");
  const runId = args.runId ?? randomUUID();
  const intentId = randomUUID();
  const defSha = "e".repeat(64);
  const digest = createHash("sha256").update(runId).digest("hex");
  const [taskMeta] = await database.db
    .select({
      title: tasks.title,
      prompt: tasks.prompt,
      revision: tasks.revision,
    })
    .from(tasks)
    .where(eq(tasks.id, args.taskId));
  const witness = {
    version: 1,
    role: "primary",
    targetKind: "agent",
    flowId: null,
    attachmentId: args.linkId,
    targetRevision: args.targetRevision,
    inputRevision: 1,
    attachmentDigest: digest,
    resultContractSha256: args.contractSha256,
    predecessorRunId: args.predecessorRunId ?? null,
  };
  const settingsSnapshot = {
    version: 2,
    kind: "agent",
    flowId: null,
    flowRefId: null,
    flowRevisionId: null,
    packageInstallId: args.packageInstallId,
    agentId: args.agentId,
    definitionSha256: defSha,
    workspace: args.workspace,
    baseBranch: "main",
    baseCommit: args.workspace === "none" ? null : args.baseCommit,
    targetBranch: "main",
    promotionMode: "local_merge",
    capabilityResolutionDigest: digest,
    resolvedCapabilitySet: null,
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
          model: "sonnet",
        },
        runnerConfigDigest: digest,
      },
    ],
    autoPromote: false,
    executionPolicy: { preset: "supervised" },
    deliveryPolicy: args.deliveryPolicySnapshot,
  };
  const inputSnapshot = {
    version: 2,
    projectId: fixture.projectId,
    taskId: args.taskId,
    number: args.taskNumber,
    title: taskMeta.title,
    prompt: taskMeta.prompt,
    statementRevision: null,
    sourceVersion: null,
    target: "main",
    deliveryTarget: "main",
    clarifications: [],
  };
  const prepIdentity = {
    version: 2,
    kind: "agent",
    runId,
    taskAttemptNumber: 1,
    workspace: args.workspace,
    branch: args.workspace === "worktree" ? `maister/${runId}` : null,
    parentRepoPath: args.workspace === "none" ? null : fixture.repo,
    worktreePath: path.join(root, `wt-seed-${runId.slice(0, 8)}`),
    runtimePath: path.join(root, `rt-seed-${runId.slice(0, 8)}`),
    resourceId: digest,
    incarnationId: randomUUID(),
    baseCommit: args.workspace === "none" ? null : args.baseCommit,
    inputDigest: digest,
    settingsDigest: digest,
  };

  await withTaskLaunchTransaction(database.pool, async (client) => {
    await seedBoundPrimaryAgentRun(client, {
      intentId, userId: fixture.userId, requestKey: `rk-${runId}`, taskRevision: taskMeta.revision,
      digest, inputSnapshot, settingsSnapshot, witness, preparationIdentity: prepIdentity,
      packageName: args.packageName, contract: args.contract,
      mergeCommitSha: args.mergeCommitSha, deliveryPolicySnapshot: args.deliveryPolicySnapshot,
    });
    await client.query(
      `UPDATE runs SET status = $2, review_entered_at = now(), ended_at = CASE WHEN $2 = 'Done' THEN now() ELSE NULL END WHERE id = $1`,
      [runId, args.finalStatus],
    );
    if (args.finalStatus === "Done") {
      await client.query(
        `UPDATE task_launch_intents SET state = 'settled', state_version = 4, terminal_outcome = 'Done' WHERE id = $1`,
        [intentId],
      );
    }
  });

  return { runId, intentId };
}

it("IT-DAC-07: builds an authorized bounded return preview without mutating state or fabricating a Flow HITL", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const execFileAsync = promisify(execFile);
  const { createHash } = await import("node:crypto");
  const {
    AGENT_TASK_CONTRACT_SHA256,
    buildAgentTaskContract,
  } = await import("@/lib/run-results/agent-task-schema");
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const {
    agentProjectLinks,
    packageInstalls,
    projectMembers,
    projectPackageAttachments,
    reviewComments,
    taskComments,
    users,
  } = await import("@/lib/db/schema");

  const pkgDir = path.join(root, `pkg-dac07-${randomUUID().slice(0, 8)}`);
  const agentDir = path.join(pkgDir, "maister-agents");

  await mkdir(agentDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    "schemaVersion: 1\nname: team-dac07\nversion: 1.0.0\n",
  );
  await writeFile(
    path.join(agentDir, "dev.md"),
    "---\nname: Developer\ndescription: Code dev\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: standard\nplatform_mcp: false\n---\nDeliver code.\n",
  );
  await writeFile(
    path.join(agentDir, "designer.md"),
    "---\nname: Designer\ndescription: Spec writer\nkind: code_delivery\nworkspace: repo_read\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nDeliver spec.\n",
  );

  const pkgInstallId = randomUUID();
  const pkgName = `team-dac07-${randomUUID().slice(0, 6)}`;
  const devAgentId = `${pkgName}:dev`;
  const designerAgentId = `${pkgName}:designer`;
  const devLinkId = randomUUID();
  const designerLinkId = randomUUID();
  const viewerId = randomUUID();

  await database.db.insert(users).values({
    id: viewerId,
    email: `viewer-dac07-${viewerId.slice(0, 6)}@test.local`,
    role: "viewer",
    accountStatus: "active",
  });
  await database.db.insert(projectMembers).values({
    projectId: fixture.projectId,
    userId: viewerId,
    role: "viewer",
  });
  await database.db.insert(packageInstalls).values({
    id: pkgInstallId,
    sourceUrl: `file://${pkgDir}`,
    name: pkgName,
    versionLabel: "v1.0.0",
    resolvedRevision: "c".repeat(40),
    manifest: { schemaVersion: 1, name: pkgName },
    manifestDigest: "d".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await database.db.insert(projectPackageAttachments).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
  });
  await database.db.insert(agents).values([
    {
      id: devAgentId,
      packageName: pkgName,
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Developer",
      description: "Code dev",
      workspace: "worktree",
      kind: "code_delivery",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      sourcePath: path.join(agentDir, "dev.md"),
      enabled: true,
    },
    {
      id: designerAgentId,
      packageName: pkgName,
      versionLabel: "v1.0.0",
      origin: "git",
      name: "Designer",
      description: "Spec writer",
      workspace: "repo_read",
      kind: "code_delivery",
      mode: "session",
      triggers: ["manual"],
      riskTier: "read_only",
      sourcePath: path.join(agentDir, "designer.md"),
      enabled: true,
    },
  ]);
  await database.db.insert(agentProjectLinks).values([
    {
      id: devLinkId,
      projectId: fixture.projectId,
      agentId: devAgentId,
      enabled: true,
      taskParticipation: "manual",
      runnerOverrideId: fixture.runnerId,
    },
    {
      id: designerLinkId,
      projectId: fixture.projectId,
      agentId: designerAgentId,
      enabled: true,
      taskParticipation: "manual",
      runnerOverrideId: fixture.runnerId,
    },
  ]);

  // 1. Seed a delivered Done primary code Run with review & task feedback.
  const taskId = randomUUID();
  const taskNum1 = ++number;
  const headSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fixture.repo })
  ).stdout.trim();
  const contract = buildAgentTaskContract();

  await insertAssignedTask(database.db, {
    id: taskId,
    projectId: fixture.projectId,
    number: taskNum1,
    title: "Auth middleware",
    prompt: "Implement auth middleware",
    status: "Done",
    revision: 4,
    assignedAgentLinkId: devLinkId,
    targetRevision: 2,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId } = await seedPrimaryAgentRunForReturnTest({
    taskId,
    taskNumber: taskNum1,
    targetRevision: 2,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Done",
    baseCommit: headSha,
    mergeCommitSha: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fixture.projectId,
    branch: `maister/${runId}`,
    worktreePath: path.join(root, `wt-done-${runId}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
  });
  await database.pool.query(
    `INSERT INTO run_results (
       id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
       producer_kind, producer_ref, value, value_bytes, engine_version
     ) VALUES (
       $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
     )`,
    [
      randomUUID(),
      runId,
      contract.schemaRef,
      AGENT_TASK_CONTRACT_SHA256,
      devAgentId,
      JSON.stringify({
        schemaVersion: 1,
        outcome: "complete",
        summary: "Added middleware",
        work: { summary: "Updated auth", changedPaths: ["src/auth.ts"] },
        verification: { reportedChecks: [] },
        limitations: [],
      }),
      160,
    ],
  );

  const commentId1 = randomUUID();
  const commentId2 = randomUUID();

  await database.db.insert(taskComments).values([
    {
      id: commentId1,
      taskId,
      projectId: fixture.projectId,
      actorType: "user",
      actorId: fixture.userId,
      body: "Handle expired refresh tokens explicitly",
    },
    {
      id: commentId2,
      taskId,
      projectId: fixture.projectId,
      actorType: "user",
      actorId: fixture.userId,
      body: "Please also cover missing cookie header",
    },
  ]);

  const principal = await interactiveTaskLaunchPrincipal();
  const preview1 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId1, commentId2],
    instructions: "Address both review findings with tests.",
  });

  expect(preview1).toMatchObject({
    runId,
    taskId,
    taskRevision: 4,
    targetRevision: 2,
    attachmentId: devLinkId,
    agentId: devAgentId,
    seedKind: "delivered_base",
    seedReady: true,
    verifiedSeedSha: headSha,
    reopenRequired: true,
    priorResultRevision: 1,
  });
  expect(preview1.feedbackReferences).toHaveLength(2);
  expect(preview1.formattedFeedback).toContain(
    "Handle expired refresh tokens explicitly",
  );
  expect(preview1.formattedFeedback).toContain(
    "Please also cover missing cookie header",
  );
  expect(preview1.previewDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(preview1.configFingerprint).toMatch(/^[a-f0-9]{64}$/);
  await expect(previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId1, commentId2],
    instructions: "я".repeat(8192),
  })).rejects.toMatchObject({
    code: "CONFIG", details: { reason: "feedback_too_large" },
  });

  // Zero side effects: no Flow HITL fabricated, no new launch intent created, task still Done.
  const hitls = await database.db
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(eq(hitlRequests.runId, runId));
  const intents = await database.db
    .select({ id: taskLaunchIntents.id })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.taskId, taskId));

  expect(hitls).toHaveLength(0);
  expect(intents).toHaveLength(1);

  // Editing a selected comment changes previewDigest.
  await database.db
    .update(taskComments)
    .set({ body: "Handle expired AND revoked refresh tokens explicitly" })
    .where(eq(taskComments.id, commentId1));
  const preview2 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId1, commentId2],
    instructions: "Address both review findings with tests.",
  });

  expect(preview2.previewDigest).not.toBe(preview1.previewDigest);

  // Viewer lacks editTask/launchRun/readRepoFiles -> UNAUTHORIZED.
  await expect(
    previewAgentTaskReturn(
      database.db,
      { ...principal, userId: viewerId },
      { runId, feedbackCommentIds: [commentId1], instructions: "Fix" },
    ),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  // Revoke access after the first grant and before private feedback is released.
  const feedbackLock = await database.pool.connect();

  try {
    await feedbackLock.query("BEGIN");
    await feedbackLock.query("LOCK TABLE task_comments IN ACCESS EXCLUSIVE MODE");
    const reading = previewAgentTaskReturn(database.db, principal, { runId, feedbackCommentIds: [commentId1] });

    await Promise.race([
      reading.then(() => { throw new Error("Private feedback was not read"); }),
      vi.waitFor(async () => {
        await feedbackLock.query("SELECT pg_stat_clear_snapshot()");
        const waiting = await feedbackLock.query(
          "SELECT pid FROM pg_stat_activity WHERE pg_backend_pid()=ANY(pg_blocking_pids(pid))",
        );

        expect(waiting.rowCount).toBe(1);
      }, { timeout: 5_000 }),
    ]);
    await feedbackLock.query("UPDATE users SET account_status='disabled' WHERE id=$1", [fixture.userId]);
    await feedbackLock.query("COMMIT");
    await expect(reading).rejects.toMatchObject({
      code: "PRECONDITION", message: "Run not found", details: { reason: "run_unavailable" },
    });
  } finally {
    await feedbackLock.query("ROLLBACK");
    feedbackLock.release();
    await database.pool.query("UPDATE users SET account_status='active' WHERE id=$1", [fixture.userId]);
  }

  // 2. Unpublished Review worktree with dirty edits requires preservation; rescue ref makes it ready.
  const reviewTaskId = randomUUID();
  const reviewTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: reviewTaskId,
    projectId: fixture.projectId,
    number: reviewTaskNum,
    title: "Unpublished review",
    prompt: "Fix bug",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: reviewRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: reviewTaskId,
    taskNumber: reviewTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      resolvesTask: false,
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const reviewWt = path.join(root, `wt-rev-${reviewRunId.slice(0, 8)}`);

  await execFileAsync(
    "git",
    ["worktree", "add", "-b", `maister/${reviewRunId}`, reviewWt, headSha],
    { cwd: fixture.repo },
  );
  await writeFile(path.join(reviewWt, "draft.txt"), "uncommitted change\n");
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: reviewRunId,
    projectId: fixture.projectId,
    branch: `maister/${reviewRunId}`,
    worktreePath: reviewWt,
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
  });

  const dirtyPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: reviewRunId,
    instructions: "Continue from unpublished edits",
  });

  expect(dirtyPreview.seedReady).toBe(false);
  expect(dirtyPreview.blockers).toContain("seed_unpreserved");
  expect(dirtyPreview.availableActions).toEqual(
    expect.arrayContaining(["preserve", "inspect"]),
  );

  // Preserve dirty edits into a real rescue commit ref -> preview becomes seedReady.
  await execFileAsync("git", ["add", "draft.txt"], { cwd: reviewWt });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Preserved draft",
    ],
    { cwd: reviewWt },
  );
  const preservedSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: reviewWt })
  ).stdout.trim();
  const rescueRef = `refs/maister/rescue/${reviewRunId}/1`;

  await execFileAsync("git", ["update-ref", rescueRef, preservedSha], {
    cwd: fixture.repo,
  });
  await database.db
    .update(workspaces)
    .set({
      archivedBranch: rescueRef,
      archivedCommit: preservedSha,
      archivedAt: new Date(),
      preservationOutcome: "snapshot_created",
    })
    .where(eq(workspaces.runId, reviewRunId));

  const preservedPreview = await previewAgentTaskReturn(
    database.db,
    principal,
    {
      runId: reviewRunId,
      instructions: "Continue from preserved edits",
    },
  );

  expect(preservedPreview).toMatchObject({
    seedReady: true,
    seedKind: "preserved_snapshot",
    verifiedSeedSha: preservedSha,
    preservedSnapshotRef: rescueRef,
  });

  await writeFile(path.join(reviewWt, "draft.txt"), "changed after preservation\n");
  const staleRescue = await previewAgentTaskReturn(database.db, principal, {
    runId: reviewRunId,
    instructions: "Check for edits after the snapshot",
  });

  expect(staleRescue.seedReady).toBe(false);
  expect(staleRescue.blockers).toContain("seed_unpreserved");

  // A mutable local rescue ref alone cannot establish the bytes that survived GC.
  await database.db.update(workspaces).set({
    removedAt: new Date(),
    removalKind: "archive",
    archivedCommit: null,
  }).where(eq(workspaces.runId, reviewRunId));
  const feedback = { runId: reviewRunId, instructions: "Correct the reviewed changes" };
  expect(await previewAgentTaskReturn(database.db, principal, feedback)).toMatchObject({
    seedReady: false,
    blockers: expect.arrayContaining(["seed_unpreserved"]),
  });

  // Review opened a PR against release despite the original main launch target.
  const remote = path.join(root, "dac07-origin.git");
  const publishedBranch = "feature/review";
  await gitIn(root, ["init", "--bare", "-b", "main", remote]);
  await gitIn(fixture.repo, ["remote", "add", "origin", remote]);
  try {
    await gitIn(fixture.repo, ["push", "origin", `${headSha}:refs/heads/release`, `${preservedSha}:refs/heads/${publishedBranch}`]);
    await database.db.update(workspaces).set({
      archivedCommit: preservedSha,
      publishedRemote: "origin",
      publishedAt: new Date(),
      publishedBranch,
      branchDelivery: {
        target: null,
        error: null,
        publishedSource: await verifyPublishedSource(fixture.repo, "origin", publishedBranch, preservedSha),
      },
      prUrl: "https://github.com/acme/review/pull/17",
      prNumber: 17,
      prState: "open",
      targetBranch: "release",
    }).where(eq(workspaces.runId, reviewRunId));
    expect(await previewAgentTaskReturn(database.db, principal, feedback)).toMatchObject({
      existingBranchOption: { eligible: true, baseBranch: "release" },
    });
    expect(await previewAgentTaskReturn(database.db, principal, {
      ...feedback,
      continueExistingBranch: true,
    })).toMatchObject({
      destination: { targetBranch: "release" },
      handoffDeliveryPolicy: { strategy: "pull_request", targetBranch: "release" },
      branchContinuation: {
        target: { branch: "release", expectedTargetCommit: headSha },
        predecessor: { pr: { number: 17, baseBranch: "release" } },
      },
    });
    await gitIn(fixture.repo, ["update-ref", "-d", rescueRef]);
    expect(await previewAgentTaskReturn(database.db, principal, {
      ...feedback, continueExistingBranch: true,
    })).toMatchObject({ seedReady: false, blockers: expect.arrayContaining(["seed_unpreserved"]) });

    // Recreate the retained live checkout without an archive. A later clean
    // local commit must invalidate the confirmed public seed.
    await gitIn(reviewWt, ["restore", "draft.txt"]);
    await database.db.update(workspaces).set({
      removedAt: null, removalKind: null, archivedCommit: null, archivedBranch: null,
      archivedAt: null, preservationOutcome: null,
    }).where(eq(workspaces.runId, reviewRunId));
    const continueReview = { ...feedback, continueExistingBranch: true };
    const published = await previewAgentTaskReturn(database.db, principal, continueReview);

    expect(published).toMatchObject({ seedReady: true, verifiedSeedSha: preservedSha });
    // Advance the private checkout after the last preview but before settlement.
    const launch = await import("@/lib/tasks/launch-intent");
    const prepare = launch.prepareInteractiveTaskLaunchHandoff;
    const barrier = vi.spyOn(launch, "prepareInteractiveTaskLaunchHandoff").mockImplementationOnce(async (...args) => {
      const prepared = await prepare(...args);

      expect(prepared).toMatchObject({ resolved: { deliveryPolicy: { resolvesTask: false } } });

      await writeFile(path.join(reviewWt, "draft.txt"), "committed private work\n");
      await gitIn(reviewWt, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-am", "Keep private change"]);

      return prepared;
    });

    try {
      await expect(submitAgentTaskReturn(database.db, principal, {
        ...continueReview,
        expectedPreviewDigest: published.previewDigest,
        expectedTaskRevision: published.taskRevision,
        expectedTargetRevision: published.targetRevision,
      }, randomUUID())).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "return_preview_changed" },
      });
      expect(barrier).toHaveBeenCalledOnce();
    } finally {
      barrier.mockRestore();
    }
    const changed = await previewAgentTaskReturn(database.db, principal, continueReview);

    expect(changed).toMatchObject({ seedReady: false, blockers: expect.arrayContaining(["seed_unpreserved"]) });
    expect(changed.previewDigest).not.toBe(published.previewDigest);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }

  // 3. Non-code report Run needs retained result only (zero workspace row).
  const reportTaskId = randomUUID();
  const reportTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: reportTaskId,
    projectId: fixture.projectId,
    number: reportTaskNum,
    title: "Spec review",
    prompt: "Write spec",
    status: "Done",
    revision: 2,
    assignedAgentLinkId: designerLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: reportRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: reportTaskId,
    taskNumber: reportTaskNum,
    targetRevision: 1,
    linkId: designerLinkId,
    agentId: designerAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "repo_read",
    finalStatus: "Done",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "non_code_report",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.pool.query(
    `INSERT INTO run_results (
       id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
       producer_kind, producer_ref, value, value_bytes, engine_version
     ) VALUES (
       $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
     )`,
    [
      randomUUID(),
      reportRunId,
      contract.schemaRef,
      AGENT_TASK_CONTRACT_SHA256,
      designerAgentId,
      JSON.stringify({
        schemaVersion: 1,
        outcome: "complete",
        summary: "Spec v1 complete",
        work: { summary: "Wrote spec", changedPaths: [] },
        verification: { reportedChecks: [] },
        limitations: [],
      }),
      150,
    ],
  );

  const reportPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: reportRunId,
    instructions: "Add migration rollback section.",
  });

  expect(reportPreview).toMatchObject({
    seedReady: true,
    seedKind: "retained_result",
    verifiedSeedSha: null,
    reopenRequired: true,
  });

  // An unaccepted report keeps its task InFlight. A concurrent Return
  // cancelled before binding changes neither task revision nor Run status.
  await database.db.update(tasks).set({ status: "InFlight", revision: 3 }).where(eq(tasks.id, reportTaskId));
  const correction = { runId: reportRunId, instructions: "Clarify rollback." };
  const pending = await previewAgentTaskReturn(database.db, principal, correction);
  const submit = () => submitAgentTaskReturn(database.db, principal, {
    ...correction,
    expectedPreviewDigest: pending.previewDigest,
    expectedTaskRevision: pending.taskRevision,
    expectedTargetRevision: pending.targetRevision,
  }, randomUUID());
  const launch = await import("@/lib/tasks/launch-intent");
  const prepare = launch.prepareInteractiveTaskLaunchHandoff;
  const race = vi.spyOn(launch, "prepareInteractiveTaskLaunchHandoff").mockImplementationOnce(async (...args) => {
    const prepared = await prepare(...args);
    const { receipt } = await submit();

    await cancelInteractiveTaskLaunch(database.db, principal, receipt.intentId, {
      expectedStateVersion: receipt.stateVersion,
    }, randomUUID());

    return prepared;
  });

  try {
    await expect(submit()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "not_latest_primary_run" },
    });
    expect(await database.db.select().from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.sourceRunId, reportRunId))).toHaveLength(1);
  } finally {
    race.mockRestore();
  }
}, 60_000);

async function seedCorrectionAgent(runnerOverrideId: string | null = fixture.runnerId) {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const execFileAsync = promisify(execFile);
  const {
    AGENT_TASK_CONTRACT_SHA256,
    buildAgentTaskContract,
  } = await import("@/lib/run-results/agent-task-schema");
  const {
    agentProjectLinks,
    packageInstalls,
    projectPackageAttachments,
  } = await import("@/lib/db/schema");

  const pkgDir = path.join(root, `pkg-dac08-${randomUUID().slice(0, 8)}`);
  const agentDir = path.join(pkgDir, "maister-agents");

  await mkdir(agentDir, { recursive: true });
  await writeFile(
    path.join(pkgDir, "maister-package.yaml"),
    "schemaVersion: 1\nname: team-dac08\nversion: 1.0.0\n",
  );
  await writeFile(
    path.join(agentDir, "dev.md"),
    "---\nname: Developer\ndescription: Code dev\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: standard\nplatform_mcp: false\n---\nDeliver code.\n",
  );

  const pkgInstallId = randomUUID();
  const pkgName = `team-dac08-${randomUUID().slice(0, 6)}`;
  const devAgentId = `${pkgName}:dev`;
  const devLinkId = randomUUID();

  await database.db.insert(packageInstalls).values({
    id: pkgInstallId,
    sourceUrl: `file://${pkgDir}`,
    name: pkgName,
    versionLabel: "v1.0.0",
    resolvedRevision: "c".repeat(40),
    manifest: { schemaVersion: 1, name: pkgName },
    manifestDigest: "d".repeat(64),
    installedPath: pkgDir,
    packageStatus: "Installed",
    trustStatus: "trusted",
  });
  await database.db.insert(projectPackageAttachments).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
  });
  await database.db.insert(agents).values({
    id: devAgentId,
    packageName: pkgName,
    versionLabel: "v1.0.0",
    origin: "git",
    name: "Developer",
    description: "Code dev",
    workspace: "worktree",
    kind: "code_delivery",
    mode: "session",
    triggers: ["manual"],
    riskTier: "standard",
    sourcePath: path.join(agentDir, "dev.md"),
    enabled: true,
  });
  await database.db.insert(agentProjectLinks).values({
    id: devLinkId,
    projectId: fixture.projectId,
    agentId: devAgentId,
    enabled: true,
    taskParticipation: "manual",
    runnerOverrideId,
  });

  const headSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: fixture.repo })
  ).stdout.trim();
  const contract = buildAgentTaskContract();
  const principal = await interactiveTaskLaunchPrincipal();

  return {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  };
}

it("IT-DAC-08: reopens Done once, re-gates dependents and rejects stale or competing returns", async () => {
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent();
  const { agentProjectLinks, taskActivity, taskComments } = await import("@/lib/db/schema");
  const {
    previewAgentTaskReturn,
    submitAgentTaskReturn,
  } = await import("@/lib/tasks/return-for-corrections");
  const { getOpenRelationBlockers } = await import("@/lib/social/relations");
  // 1. Done task with a dependent task waiting on it.
  const doneTaskId = randomUUID();
  const dependentTaskId = randomUUID();
  const doneTaskNum = ++number;
  const depTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: doneTaskId,
    projectId: fixture.projectId,
    number: doneTaskNum,
    title: "Done base task",
    prompt: "Original prompt untouched",
    status: "Done",
    revision: 5,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  await insertAssignedTask(database.db, {
    id: dependentTaskId,
    projectId: fixture.projectId,
    number: depTaskNum,
    title: "Dependent downstream task",
    prompt: "Waits for base",
    status: "Backlog",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  await database.db.insert(taskRelations).values({
    id: randomUUID(),
    projectId: fixture.projectId,
    fromTaskId: doneTaskId,
    toTaskId: dependentTaskId,
    kind: "blocks",
    actorType: "user",
    actorId: fixture.userId,
  });
  // Before reopening, dependent task has zero open blockers because doneTask is Done!
  expect(
    (await getOpenRelationBlockers([dependentTaskId], database.db)).get(
      dependentTaskId,
    ) ?? [],
  ).toHaveLength(0);

  const { runId: doneRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: doneTaskId,
    taskNumber: doneTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Done",
    baseCommit: headSha,
    mergeCommitSha: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: doneRunId,
    projectId: fixture.projectId,
    branch: `maister/${doneRunId}`,
    worktreePath: path.join(root, `wt-dac08-${doneRunId}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
  });
  const completeResult = JSON.stringify({
    schemaVersion: 1, outcome: "complete", summary: "Completed original work",
    work: { summary: "Updated the implementation", changedPaths: ["src/index.ts"] },
    verification: { reportedChecks: [] }, limitations: [],
  });

  await database.pool.query(
    `INSERT INTO run_results (
      id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
      producer_kind, producer_ref, value, value_bytes, engine_version
    ) VALUES ($1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0')`,
    [randomUUID(), doneRunId, contract.schemaRef, AGENT_TASK_CONTRACT_SHA256, devAgentId,
      completeResult, Buffer.byteLength(completeResult)],
  );
  await database.db.insert(taskActivity).values({
    id: randomUUID(),
    taskId: doneTaskId,
    projectId: fixture.projectId,
    actorType: "user",
    actorId: fixture.userId,
    eventKind: "task_completed",
    payload: { runId: doneRunId },
  });

  const commentId = randomUUID();

  await database.db.insert(taskComments).values({
    id: commentId,
    taskId: doneTaskId,
    projectId: fixture.projectId,
    actorType: "user",
    actorId: fixture.userId,
    body: "Fix edge case on null input",
  });

  // Preview reports the effective successor policy, including an inherited automatic push.
  await database.db.update(agentProjectLinks).set({
    deliveryPolicyOverride: { strategy: "publish_branch" },
  }).where(eq(agentProjectLinks.id, devLinkId));
  const changedPolicy = await previewAgentTaskReturn(database.db, principal, {
    runId: doneRunId,
    feedbackCommentIds: [commentId],
    instructions: "Add null check",
  });

  expect(changedPolicy.destination).toMatchObject({
    targetBranch: "main", strategy: "publish_branch", trigger: "auto_on_ready", push: "on_success",
  });
  const releaseBranch = `release-${devLinkId}`;

  await gitIn(fixture.repo, ["branch", releaseBranch, headSha]);
  await database.db.update(agentProjectLinks).set({
    deliveryPolicyOverride: { strategy: "pull_request", targetBranch: releaseBranch },
  }).where(eq(agentProjectLinks.id, devLinkId));

  const feedback = {
    runId: doneRunId,
    feedbackCommentIds: [commentId],
    instructions: "Add null check",
  };
  const taskBranch = `task-${doneTaskId}`;

  await gitIn(fixture.repo, ["branch", taskBranch, headSha]);
  await database.db.update(tasks).set({ targetBranch: taskBranch }).where(eq(tasks.id, doneTaskId));
  const explicit = await previewAgentTaskReturn(database.db, principal, feedback);

  expect(explicit.destination).toMatchObject({ strategy: "pull_request", targetBranch: taskBranch });
  await database.db.update(tasks).set({ targetBranch: null }).where(eq(tasks.id, doneTaskId));
  const preview = await previewAgentTaskReturn(database.db, principal, feedback);
  const freshSettings = await taskLaunchHandoffSettingsPreview(database.db, doneTaskId, {
    agentId: devAgentId, relaunchOfRunId: doneRunId, baseCommit: headSha,
  });

  expect(preview.previewDigest).not.toBe(explicit.previewDigest);
  expect(preview.settingsToken).toBe(freshSettings.settingsToken);
  expect(freshSettings.deliveryPolicy).toMatchObject({ targetBranch: releaseBranch, targetBranchOrigin: "link_override" });
  expect(preview.destination).toMatchObject({ strategy: "pull_request", targetBranch: releaseBranch });
  // Missing reopenCompletedTask -> refused cleanly.
  await expect(
    submitAgentTaskReturn(
      database.db,
      principal,
      {
        runId: doneRunId,
        expectedPreviewDigest: preview.previewDigest,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Add null check",
        reopenCompletedTask: false,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "reopen_confirmation_required" },
  });

  // A real preview from before the delivery override changed must be refused.
  await expect(
    submitAgentTaskReturn(
      database.db,
      principal,
      {
        runId: doneRunId,
        expectedPreviewDigest: changedPolicy.previewDigest,
        expectedTaskRevision: preview.taskRevision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Add null check",
        reopenCompletedTask: true,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "return_preview_changed" },
  });

  // Valid return reopens Done -> InFlight, re-gates dependent, leaves prior Done Run & receipt immutable.
  const requestKey = randomUUID();
  const submitted = await submitAgentTaskReturn(
    database.db,
    principal,
    {
      runId: doneRunId,
      expectedPreviewDigest: preview.previewDigest,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      feedbackCommentIds: [commentId],
      instructions: "Add null check",
      reopenCompletedTask: true,
    },
    requestKey,
  );

  expect(submitted.kind).toBe("transferred");
  expect(submitted.predecessorStatus).toBe("Done");

  const [reopenedTask] = await database.db
    .select()
    .from(tasks)
    .where(eq(tasks.id, doneTaskId));
  const [priorRun] = await database.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, doneRunId));
  const [successorIntent] = await database.db
    .select()
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, submitted.receipt.intentId));

  expect(reopenedTask.status).toBe("InFlight");
  expect(successorIntent.settingsSnapshot).toMatchObject({
    deliveryPolicy: { targetBranch: releaseBranch, targetBranchOrigin: "link_override" },
    returnContext: { previewDigest: preview.previewDigest },
  });
  expect(reopenedTask.prompt).toBe("Original prompt untouched");
  expect(priorRun.status).toBe("Done");
  const reader = await requireActiveUserById(fixture.userId, database.db);
  const expectReopened = async () => {
    const board = await getBoardData(fixture.projectId, fixture.userId);
    const work = await getWorkTable({ id: fixture.userId, role: "admin" });
    const page = await loadTaskDetailPageData(fixture.projectId, doneTaskNum, reader);

    expect(board.columns.Backlog.backlog.find((task) => task.taskId === doneTaskId))
      .toMatchObject({ runCount: 1 });
    expect(work.rows.find((task) => task.taskId === doneTaskId))
      .toMatchObject({ runId: null, promotedKind: null });
    expect(page?.detail.runs[0]).toMatchObject({ id: doneRunId, status: "Done" });
    expect(page?.detail.latestFlowRun).toBeNull();
    expect(page?.detail.latestAgentReport).toBeNull();

    return page;
  };
  expect((await expectReopened())?.activeLaunchIntent?.state).toBe("queued");
  expect(successorIntent.executionWitness).toMatchObject({
    role: "primary",
    targetKind: "agent",
    attachmentId: devLinkId,
    predecessorRunId: doneRunId,
    predecessorHandoff: {
      version: 1,
      kind: "return_for_corrections",
      predecessorRunId: doneRunId,
      verifiedSeedSha: headSha,
      feedbackIds: [commentId],
      reopenedCompletedTask: true,
    },
  });

  // Dependent task is re-gated!
  expect(
    (await getOpenRelationBlockers([dependentTaskId], database.db)).get(
      dependentTaskId,
    ) ?? [],
  ).toHaveLength(1);

  // Idempotent replay returns identical receipt; competing new requestKey fails CONFLICT!
  const replayed = await submitAgentTaskReturn(
    database.db,
    principal,
    {
      runId: doneRunId,
      expectedPreviewDigest: preview.previewDigest,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      feedbackCommentIds: [commentId],
      instructions: "Add null check",
      reopenCompletedTask: true,
    },
    requestKey,
  );

  expect(replayed.kind).toBe("replayed");
  expect(replayed.receipt.intentId).toBe(submitted.receipt.intentId);

  for (const change of [
    { instructions: "Replace the decision" },
    { expectedTaskRevision: reopenedTask.revision },
    { expectedTargetRevision: preview.targetRevision + 1 },
    { feedbackCommentIds: [] },
    { continueExistingBranch: true },
    { reopenCompletedTask: false },
  ]) {
    await expect(
      submitAgentTaskReturn(
        database.db,
        principal,
        {
          runId: doneRunId,
          expectedPreviewDigest: preview.previewDigest,
          expectedTaskRevision: preview.taskRevision,
          expectedTargetRevision: preview.targetRevision,
          feedbackCommentIds: [commentId],
          instructions: "Add null check",
          reopenCompletedTask: true,
          ...change,
        },
        requestKey,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "launch_request_key_conflict" },
    });
  }

  await expect(
    submitAgentTaskReturn(
      database.db,
      principal,
      {
        runId: doneRunId,
        expectedPreviewDigest: preview.previewDigest,
        expectedTaskRevision: reopenedTask.revision,
        expectedTargetRevision: preview.targetRevision,
        feedbackCommentIds: [commentId],
        instructions: "Add null check",
        reopenCompletedTask: true,
      },
      randomUUID(),
    ),
  ).rejects.toMatchObject({ code: "CONFLICT" });

  // Cancellation before Run binding cannot resurrect the previous result.
  await cancelInteractiveTaskLaunch(database.db, principal, successorIntent.id, {
    expectedStateVersion: successorIntent.stateVersion,
  }, randomUUID());
  await database.db.update(workspaces).set({
    removedAt: new Date(), removalKind: "archive", archivedCommit: headSha,
  }).where(eq(workspaces.runId, doneRunId));
  expect(await expectReopened()).toMatchObject({ activeLaunchIntent: null, manualLaunchability: "launchable" });
  await expect(completeTask(doneTaskId, fixture.projectId, {
    actor: { type: "user", id: fixture.userId },
  }, database.db)).rejects.toMatchObject({
    code: "CONFLICT", details: { reason: "superseded_by_newer_attempt" },
  });
  await database.db.update(workspaces).set({
    promotionMode: "pull_request", prState: "merged", prNumber: 77,
  }).where(eq(workspaces.runId, doneRunId));
  expect(await database.db.transaction((tx: Db) =>
    completeTaskFromConfirmedMerge(doneTaskId, doneRunId, tx),
  )).toEqual({ kind: "refuse", reason: "superseded_by_newer_attempt" });
  expect((await getOpenRelationBlockers([dependentTaskId], database.db)).get(dependentTaskId)).toHaveLength(1);
  const activity = await database.db.select().from(taskActivity).where(eq(taskActivity.taskId, doneTaskId));

  expect(activity.filter((row) => row.eventKind === "run_launched")).toHaveLength(0);

}, 60_000);

async function prepareReviewReturn(prepareCheckout?: (worktree: string) => Promise<void>) {
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent();
  const { previewAgentTaskReturn } = await import("@/lib/tasks/return-for-corrections");
  const { POST } = await import("@/app/api/runs/[runId]/return/route");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const reviewTaskId = randomUUID();
  const revTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: reviewTaskId,
    projectId: fixture.projectId,
    number: revTaskNum,
    title: "Review task",
    prompt: "Implement step 1",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: reviewRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: reviewTaskId,
    taskNumber: revTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const reviewWt = path.join(root, `wt-dac08-rev-${reviewRunId.slice(0, 8)}`);

  await execFileAsync(
    "git",
    ["worktree", "add", "-b", `maister/${reviewRunId}`, reviewWt, headSha],
    { cwd: fixture.repo },
  );
  await prepareCheckout?.(reviewWt);
  await writeFile(path.join(reviewWt, "step1.txt"), "initial attempt\n");
  await execFileAsync("git", ["add", "step1.txt"], { cwd: reviewWt });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Attempt 1 work",
    ],
    { cwd: reviewWt },
  );
  const revSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: reviewWt })
  ).stdout.trim();
  const revRescue = `refs/maister/rescue/${reviewRunId}/1`;

  await execFileAsync("git", ["update-ref", revRescue, revSha], {
    cwd: fixture.repo,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: reviewRunId,
    projectId: fixture.projectId,
    branch: `maister/${reviewRunId}`,
    worktreePath: reviewWt,
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    archivedBranch: revRescue,
    archivedCommit: revSha,
    archivedAt: new Date(),
    preservationOutcome: "snapshot_created",
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
  });

  const revPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: reviewRunId,
    instructions: "Refine step 1 before merging",
  });
  const reviewKey = randomUUID();
  const { host, origin } = new URL(process.env.AUTH_URL || "http://localhost");
  const body = JSON.stringify({
    expectedPreviewDigest: revPreview.previewDigest,
    expectedTaskRevision: revPreview.taskRevision,
    expectedTargetRevision: revPreview.targetRevision,
    instructions: "Refine step 1 before merging",
  });
  const statuses: number[] = [];
  const submit = async () => {
    const response = await POST(new NextRequest(`${origin}/api/runs/${reviewRunId}/return`, {
      method: "POST", body,
      headers: { host, origin, "idempotency-key": reviewKey, "content-type": "application/json" },
    }), { params: Promise.resolve({ runId: reviewRunId }) });

    statuses.push(response.status);

    return response.json();
  };

  return { statuses, reviewRunId, reviewWt, submit };
}

it.each(["registered", "index-only"])("keeps Return custody until ignored nested edits are preserved (%s)", async (kind) => {
  const { statuses, reviewRunId, reviewWt, submit } = await prepareReviewReturn(async (checkout) => {
    await addIgnoredNestedCheckout(root, checkout);
    if (kind === "index-only") {
      // Adding an embedded repository directly leaves a gitlink without a manifest.
      await gitIn(checkout, ["rm", ".gitmodules"]);
      await gitIn(checkout, ["commit", "-qm", "retain only the gitlink"]);
    }
  });
  const leaf = path.join(reviewWt, "child", "leaf");

  await writeFile(path.join(leaf, "tracked.txt"), "unpreserved");
  expect(await gitIn(reviewWt, ["status", "--porcelain"])).toBe("");
  expect(await gitIn(reviewWt, ["status", "--porcelain", "--ignore-submodules=none"])).toBe("");
  expect(await submit()).toMatchObject({ details: { reason: "return_preview_changed" } });
  expect(await database.db.select({ status: runs.status }).from(runs)
    .where(eq(runs.id, reviewRunId))).toEqual([{ status: "Review" }]);
  expect(await database.db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.sourceRunId, reviewRunId))).toHaveLength(0);
  await gitIn(leaf, ["restore", "tracked.txt"]);
  expect(await submit()).toMatchObject({ kind: "transferred" });
  expect(statuses).toEqual([409, 201]);
}, 60_000);

it("refuses Return if the reviewed checkout changes while waiting for runner settings", async () => {
  const { statuses, reviewRunId, reviewWt, submit } = await prepareReviewReturn();
  const refusal = await dirtyCheckoutDuringHandoff(database.db, reviewWt, "ACP runner", submit);

  expect(statuses).toEqual([409]);
  expect(refusal).toMatchObject({ details: { reason: "return_preview_changed" } });
  expect(await database.db.select({ status: runs.status }).from(runs)
    .where(eq(runs.id, reviewRunId))).toEqual([{ status: "Review" }]);
  expect(await database.db.select().from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.sourceRunId, reviewRunId))).toHaveLength(0);
}, 60_000);

it("replays a concurrent Return during seed verification and wakes the same queued launch", async () => {
  const { statuses, reviewRunId, reviewWt, submit } = await prepareReviewReturn();
  const wakesBefore = vi.mocked(after).mock.calls.length;
  const revTransfer = await raceHandoffAtSeedRead(database.db, reviewWt, submit);

  expect(statuses).toEqual([201, 200]);
  expect(vi.mocked(after).mock.calls.length - wakesBefore).toBe(2);
  expect(revTransfer.kind).toBe("transferred");
  expect(revTransfer.predecessorStatus).toBe("Abandoned");
  const [supersededRun] = await database.db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, reviewRunId));

  expect(supersededRun.status).toBe("Abandoned");
}, 60_000);

async function prepareCorrectionSource() {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const {
    previewAgentTaskReturn,
    submitAgentTaskReturn,
  } = await import("@/lib/tasks/return-for-corrections");
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent();

  // 1. Seed preserved snapshot ref and remove original worktree -> successor still reconstructs fresh isolated worktree from preserved commit!
  const taskId = randomUUID();
  const taskNum9 = ++number;

  await insertAssignedTask(database.db, {
    id: taskId,
    projectId: fixture.projectId,
    number: taskNum9,
    title: "Preserved reconstruct",
    prompt: "Base task prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: predRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId,
    taskNumber: taskNum9,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const predWt = path.join(root, `wt-dac09-pred-${predRunId.slice(0, 8)}`);

  await execFileAsync(
    "git",
    ["worktree", "add", "-b", `maister/${predRunId}`, predWt, headSha],
    { cwd: fixture.repo },
  );
  await writeFile(
    path.join(predWt, "preserved-fix.txt"),
    "preserved payload from attempt 1\n",
  );
  await execFileAsync("git", ["add", "preserved-fix.txt"], { cwd: predWt });
  await execFileAsync(
    "git",
    [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "Preserved unpublished work",
    ],
    { cwd: predWt },
  );
  const preservedSha = (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: predWt })
  ).stdout.trim();
  const rescueRef = `refs/maister/rescue/${predRunId}/1`;

  await execFileAsync("git", ["update-ref", rescueRef, preservedSha], {
    cwd: fixture.repo,
  });
  // Remove original worktree to prove successor reconstructs independently from preserved ref!
  await execFileAsync("git", ["worktree", "remove", "--force", predWt], {
    cwd: fixture.repo,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: predRunId,
    projectId: fixture.projectId,
    branch: `maister/${predRunId}`,
    worktreePath: predWt,
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    archivedBranch: rescueRef,
    archivedCommit: preservedSha,
    archivedAt: new Date(),
    preservationOutcome: "snapshot_created",
    removalKind: "archive",
    removedAt: new Date(),
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
  });
  await database.pool.query(
    `INSERT INTO run_results (
       id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
       producer_kind, producer_ref, value, value_bytes, engine_version
     ) VALUES (
       $1, $2, 1, 'valid', $3, $4, 1, 'agent_session', $5, $6::jsonb, $7, '3.19.0'
     )`,
    [
      randomUUID(),
      predRunId,
      contract.schemaRef,
      AGENT_TASK_CONTRACT_SHA256,
      devAgentId,
      JSON.stringify({
        schemaVersion: 1,
        outcome: "complete",
        summary: "Draft fix implemented",
        work: { summary: "Added preserved-fix.txt", changedPaths: ["preserved-fix.txt"] },
        verification: { reportedChecks: [] },
        limitations: [],
      }),
      180,
    ],
  );

  const preview = await previewAgentTaskReturn(database.db, principal, {
    runId: predRunId,
    instructions: "Complete edge-case handling on preserved-fix.txt",
  });
  const submit = () => submitAgentTaskReturn(
    database.db,
    principal,
    {
      runId: predRunId,
      expectedPreviewDigest: preview.previewDigest,
      expectedTaskRevision: preview.taskRevision,
      expectedTargetRevision: preview.targetRevision,
      instructions: "Complete edge-case handling on preserved-fix.txt",
    },
    randomUUID(),
  );

  return {
    submit, predRunId, predWt, taskId, taskNum9, pkgInstallId, pkgName,
    devLinkId, devAgentId, headSha, preservedSha, principal, contract,
  };
}

it.each(["settings", "return"])(
  "serializes returning preserved work and a project settings PATCH (%s first)",
  async (first) => {
    const { submit, taskId, headSha } = await prepareCorrectionSource();

    // Model a qualified, armed task so PATCH and handoff both write it.
    await seedAcceptedQualificationFixture(database.db, fixture.projectId, taskId, {
      target: "main", sha: headSha, identity: "return-settings-test",
      rationale: "Qualified before the agent entered Review.", reference: "main@" + headSha,
    });
    // A task barrier waits for the actual writers, past earlier access checks.
    await database.db.update(tasks).set({ launchMode: "auto", launchArmedAt: new Date() })
      .where(eq(tasks.id, taskId));
    const [{ slug }] = await database.db.select({ slug: projects.slug }).from(projects)
      .where(eq(projects.id, fixture.projectId));
    const settings = async () => {
      const response = await patchSettings(new NextRequest("http://localhost/api/projects/" + slug + "/settings", {
        method: "PATCH",
        headers: { "content-type": "application/json", origin: new URL(process.env.AUTH_URL || "http://localhost").origin },
        body: JSON.stringify({ taskQueueSettings: null }),
      }), { params: Promise.resolve({ slug }) });

      expect(response.status).toBe(200);
    };
    const results = await raceInLockOrder<unknown>(
      database.pool, "SELECT 1 FROM tasks WHERE id=$1 FOR UPDATE", [taskId],
      first === "settings" ? [settings, submit] : [submit, settings],
    );

    expect(results).toMatchObject([{ status: "fulfilled" }, { status: "fulfilled" }]);
    const intents = await database.db.select({ state: taskLaunchIntents.state }).from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.taskId, taskId));

    expect(intents).toHaveLength(2);
    expect(intents).toContainEqual({ state: "queued" });
    const [task] = await database.db.select({ launchMode: tasks.launchMode }).from(tasks)
      .where(eq(tasks.id, taskId));

    expect(task.launchMode).toBeNull();
  }, 60_000,
);

async function prepareFreshCorrection() {
  const { loadApprovedReturnForCorrectionsPromptBlock } = await import("@/lib/tasks/return-for-corrections");
  const {
    submit, predRunId, predWt, taskId, taskNum9, pkgInstallId, pkgName,
    devLinkId, devAgentId, headSha, preservedSha, principal, contract,
  } = await prepareCorrectionSource();
  const transferred = await submit();
  const prepared = await prepareTaskLaunchIntent(
    database.db,
    transferred.receipt.intentId,
  );

  const { verifyAcceptedWorktreeCheckout } = await import(
    "@/lib/agents/session-workspace-prep"
  );
  const { projects: projectsTable } = await import("@/lib/db/schema");
  const [projectRow] = await database.db
    .select()
    .from(projectsTable)
    .where(eq(projectsTable.id, fixture.projectId));

  expect(prepared.runId).toBeTruthy();
  const succRunId = prepared.runId!;
  const [succRun] = await database.db
    .select()
    .from(runs)
    .where(eq(runs.id, succRunId));
  const [succWorkspace] = await database.db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, succRunId));

  expect(succWorkspace.worktreePath).not.toBe(predWt);
  expect(succWorkspace.baseCommit).toBe(preservedSha);

  // Materialize isolated worktree through the real production checkout path!
  const materializedCommit = await verifyAcceptedWorktreeCheckout({
    db: database.db,
    run: {
      ...succRun,
      acpSessionId: null,
      runnerSnapshot: null,
      runnerId: fixture.runnerId,
      capabilityAgent: "claude",
      runnerResolutionTier: null,
    },
    runId: succRunId,
    cwd: succWorkspace.worktreePath!,
    project: projectRow,
    retryRecipe: null,
    preparation: null,
    preparationCommit: null,
  });

  expect(materializedCommit).toBe(preservedSha);
  const succHead = await gitIn(succWorkspace.worktreePath!, ["rev-parse", "HEAD"]);

  expect(succHead).toBe(preservedSha);
  expect(
    await readFile(
      path.join(succWorkspace.worktreePath!, "preserved-fix.txt"),
      "utf8",
    ),
  ).toBe("preserved payload from attempt 1\n");

  // Prompt block carries bounded predecessor context without mutating task.prompt.
  const promptBlock = await loadApprovedReturnForCorrectionsPromptBlock(
    database.db,
    succRun,
  );

  expect(promptBlock).toContain("Draft fix implemented");
  expect(promptBlock).toContain("Complete edge-case handling on preserved-fix.txt");
  await expect(database.db.transaction(async (tx: Db) => {
    await tx.update(projectsTable)
      .set({ archivedAt: new Date() })
      .where(eq(projectsTable.id, fixture.projectId));

    return loadApprovedReturnForCorrectionsPromptBlock(tx, succRun);
  })).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  // A fresh correction starts at the old public head but has no permission
  // to advance it. Use the same task, template and repository for both Runs.
  const remote = path.join(root, `dac09-${succRunId}.git`);
  const predecessorBranch = resolveWorkspacePublishName({
    runId: predRunId,
    remote: "origin",
    requested: null,
    workspace: { branch: `maister/${predRunId}` },
    project: projectRow,
    task: { number: taskNum9, title: "Preserved reconstruct" },
    upstream: null,
  }).name;

  await gitIn(root, ["init", "--bare", "-b", "main", remote]);
  await gitIn(fixture.repo, ["remote", "add", "origin", remote]);
  try {
    await gitIn(fixture.repo, ["push", "origin", `${headSha}:refs/heads/main`, `${preservedSha}:refs/heads/${predecessorBranch}`]);
    const candidate = await commitFile(succWorkspace.worktreePath!, "correction.txt", "fix", "Review correction");

    await database.db.update(runs).set({
      status: "Review",
      promotionHold: null,
      reviewEnteredAt: new Date(),
      deliveryPolicySnapshot: {
        strategy: "publish_branch", push: "on_success", trigger: "auto_on_ready",
        targetBranch: "main", deliveryObligation: "code_delivery",
      },
    }).where(eq(runs.id, succRunId));
    await database.pool.query(
      `INSERT INTO run_results (
         id, run_id, revision, validity, schema_ref, schema_sha256, schema_version,
         producer_kind, producer_ref, value, value_bytes, engine_version
       ) SELECT $1, $2, revision, validity, schema_ref, schema_sha256, schema_version,
                producer_kind, producer_ref, value, value_bytes, engine_version
         FROM run_results WHERE run_id = $3`,
      [randomUUID(), succRunId, predRunId],
    );
    const state = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    expect(state.suggestedPublicBranch).toBe(`${predecessorBranch}-${succRunId.slice(0, 8)}`);
    return {
      succRunId, succWorkspace, predRunId, taskId, predecessorBranch, candidate, remote, state,
      pkgInstallId, pkgName, devLinkId, devAgentId, headSha, preservedSha, principal, contract,
    };
  } catch (error) {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
    throw error;
  }
}

it("binds an interrupted correction to its reviewed commit and settles a verified alternate after a collision", async () => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { promoteRun } = await import("@/lib/runs/promote");
  const { succRunId, succWorkspace, remote, state, candidate, preservedSha } = await prepareFreshCorrection();
  const original = state.suggestedPublicBranch!;
  const publish = {
    remote: "origin", branchName: "review/custom", snapshotDirty: false, commitMessage: null,
  };
  const promote = () => promoteRun(
    succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
  );
  const reload = () => loadGitState({
    db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
  });

  try {
    await gitIn(fixture.repo, ["push", "origin", `${preservedSha}:refs/heads/${original}`]);
    await expect(promote()).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });
    const [collision] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    expect(collision.branchDelivery?.target).toBeNull();
    expect(collision.branchDelivery?.pendingCreation).toBeUndefined();
    // Losing the same name after promotion preflight must also release the
    // pinned destination. The competing writer can even use our exact head.
    await gitIn(remote, ["update-ref", "-d", `refs/heads/${original}`, preservedSha]);
    const git = await import("@/lib/worktree");
    const push = git.pushBranch;
    const race = vi.spyOn(git, "pushBranch").mockImplementationOnce(async (args) => {
      await gitIn(fixture.repo, ["push", "origin", `${candidate}:refs/heads/${original}`]);
      return push(args);
    });

    try {
      await expect(promote()).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });
      expect(race).toHaveBeenCalledOnce();
      const [refused] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

      expect(refused.publishedBranch).toBeNull();
      expect(refused.branchDelivery?.target).toBeNull();
      expect(refused.branchDelivery?.pendingCreation).toBeUndefined();
      expect(await remoteHead(remote, original)).toBe(candidate);
      await gitIn(remote, ["update-ref", `refs/heads/${original}`, preservedSha, candidate]);
    } finally {
      race.mockRestore();
    }
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish,
      publicationReview: state.publicationReviews?.[0]?.token,
      deps: {
        ...defaultWorkbenchLifecycleDeps(),
        pushBranch: async () => { throw new Error("connection lost before push"); },
      },
    })).rejects.toThrow("connection lost before push");
    expect(await remoteHead(remote, publish.branchName)).toBeNull();

    // A tab opened before this attempt still shows the generated destination
    // and omits branchName. Even the same commit cannot authorize a new push.
    const stale = { details: { reason: "review_source_changed" } };
    const pending = (await reload()).pendingCreation;

    await expect(exportWorkbenchBranch(succRunId, { ...publish, branchName: null }))
      .rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, publish)).rejects.toMatchObject(stale);
    expect(await remoteHead(remote, original)).toBe(preservedSha);
    expect(await remoteHead(remote, publish.branchName)).toBeNull();
    expect((await reload()).pendingCreation).toEqual(pending);

    const changed = await commitFile(succWorkspace.worktreePath!, "change.txt", "more", "Further correction");
    const display = await reload();

    expect(display.suggestedPublicBranch).toBe(publish.branchName);
    expect(display.pendingCreation).toMatchObject({
      remote: "origin", branch: publish.branchName, head: candidate,
    });
    const attemptId = display.pendingCreation!.attemptId;

    await expect(exportWorkbenchBranch(succRunId, { ...publish, branchName: null }))
      .rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, reviewedCreation: { attemptId, head: candidate },
    })).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, reviewedCreation: { attemptId: randomUUID(), head: changed },
    })).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: "review/other",
    })).rejects.toMatchObject(stale);
    expect((await reload()).pendingCreation).toEqual(display.pendingCreation);
    expect(await remoteHead(remote, publish.branchName)).toBeNull();
    expect(await remoteHead(remote, "review/other")).toBeNull();

    const other = path.join(root, "other.git");

    await gitIn(root, ["init", "--bare", "-b", "main", other]);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", other]);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, reviewedCreation: { attemptId, head: changed },
    })).rejects.toMatchObject({ details: { reason: "repository_identity_mismatch" } });
    expect(await remoteHead(other, publish.branchName)).toBeNull();
    await gitIn(fixture.repo, ["remote", "set-url", "origin", remote]);

    const { POST } = await import("@/app/api/runs/[runId]/export-branch/route");
    const origin = new URL(process.env.AUTH_URL || "http://localhost").origin;
    const result = await POST(new Request(`${origin}/api/runs/${succRunId}/export-branch`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ ...publish, reviewedCreation: { attemptId, head: changed } }),
    }), { params: Promise.resolve({ runId: succRunId }) });

    expect(result.status, await result.clone().text()).toBe(200);
    expect(await result.json()).toMatchObject({ publishedBranch: display.suggestedPublicBranch });
    expect(await remoteHead(remote, publish.branchName)).toBe(changed);
    // Older writers retained the collision target even after the verified export.
    await database.db.update(workspaces).set({
      branchDelivery: sql`${workspaces.branchDelivery} || ${JSON.stringify({
        target: { remote: "origin", remoteBranch: original },
      })}::jsonb`,
    }).where(eq(workspaces.id, succWorkspace.id));
    await promote();
    expect(await remoteHead(remote, original)).toBe(preservedSha);
    expect(await remoteHead(remote, publish.branchName)).toBe(changed);
    const [settled] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    expect(settled).toMatchObject({ promotionState: "done", publishedBranch: publish.branchName });
    expect(settled.branchDelivery?.target).toEqual({ remote: "origin", remoteBranch: publish.branchName });
    expect(settled.branchDelivery?.pendingCreation).toBeUndefined();
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("reconciles a landed Workbench creation without another push or confirmation", async () => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { succRunId, remote, state, candidate } = await prepareFreshCorrection();
  const publish = {
    remote: "origin", branchName: "review/landed", snapshotDirty: false, commitMessage: null,
  };
  const deps = defaultWorkbenchLifecycleDeps();

  try {
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish,
      publicationReview: state.publicationReviews?.[0]?.token,
      deps: {
        ...deps,
        recordPublished: async () => { throw new Error("interrupted after push"); },
      },
    })).rejects.toThrow("interrupted after push");
    expect(await remoteHead(remote, publish.branchName)).toBe(candidate);

    const result = await exportWorkbenchBranch(succRunId, {
      ...publish,
      branchName: null,
      deps: {
        ...deps,
        pushBranch: async () => { throw new Error("unexpected second push"); },
      },
    });

    expect(result.publishedBranch).toBe(publish.branchName);
    expect(await remoteHead(remote, publish.branchName)).toBe(candidate);
    expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBeNull();
    const [settled] = await database.db.select().from(workspaces).where(eq(workspaces.runId, succRunId));

    expect(settled.branchDelivery?.pendingCreation).toBeUndefined();
    expect(settled.branchDelivery?.publishedSource).toMatchObject({
      branch: publish.branchName, head: candidate, remote: publish.remote,
    });
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it.each([
  { effect: "creation", recovery: "Review" },
  { effect: "update", recovery: "Workbench" },
] as const)("records the landed correction $effect before $recovery can publish a newer checkout", async ({ effect, recovery }) => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { promoteRun } = await import("@/lib/runs/promote");
  const { succRunId, succWorkspace, remote, candidate } = await prepareFreshCorrection();
  const branch = "review/recovered";
  const ref = `refs/heads/${branch}`;
  const deps = defaultWorkbenchLifecycleDeps();
  const readWorkspace = async () => {
    const [workspace] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    return workspace;
  };
  const currentRequest = async () => {
    const state = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    return {
      remote: "origin", branchName: branch, snapshotDirty: false, commitMessage: null,
      ...(state.pendingCreation
        ? { reviewedCreation: { attemptId: state.pendingCreation.attemptId, head: state.head! } }
        : { publicationReview: state.publicationReviews?.[0]?.token }),
    };
  };
  const promote = () => promoteRun(
    succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
  );

  try {
    let landed = candidate;

    if (effect === "update") {
      await exportWorkbenchBranch(succRunId, await currentRequest());
      landed = await commitFile(succWorkspace.worktreePath!, "update.txt", "update", "Update correction");
    }
    await expect(exportWorkbenchBranch(succRunId, {
      ...await currentRequest(),
      deps: {
        ...deps,
        recordPublished: async () => { throw new Error("interrupted after push"); },
      },
    })).rejects.toThrow("interrupted after push");
    expect(await remoteHead(remote, branch)).toBe(landed);

    if (effect === "creation") {
      // A failed older promotion can retain its target even after the
      // operator reviews an alternate destination in Workbench.
      await database.db.update(workspaces).set({
        branchDelivery: sql`${workspaces.branchDelivery} || ${JSON.stringify({
          target: { remote: "origin", remoteBranch: "review/obsolete" },
        })}::jsonb`,
      }).where(eq(workspaces.id, succWorkspace.id));
    }
    const next = await commitFile(succWorkspace.worktreePath!, "next.txt", "next", "New private commit");
    const recover = async () => recovery === "Review"
      ? promote()
      : exportWorkbenchBranch(succRunId, await currentRequest());

    // A different actor advanced the ref, even to the current checkout.
    // Only the persisted candidate may settle this interrupted attempt.
    await gitIn(fixture.repo, ["push", "origin", `${next}:${ref}`]);
    await expect(recover()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: effect === "creation" ? "fresh_branch_required" : "prior_head_changed" },
    });
    expect((await readWorkspace()).branchDelivery?.publishedSource?.head).toBe(effect === "creation" ? undefined : candidate);
    await gitIn(remote, ["update-ref", ref, landed, next]);

    await expect(recover()).rejects.toMatchObject({
      code: "CONFLICT", details: { reason: "review_source_changed" },
    });
    const recovered = await readWorkspace();

    expect(recovered.branchDelivery?.publishedSource).toMatchObject({ remote: "origin", branch, head: landed });
    expect(recovered.branchDelivery?.pendingCreation).toBeUndefined();
    expect(recovered.branchDelivery?.pendingUpdate).toBeUndefined();
    expect(await remoteHead(remote, branch)).toBe(landed);
    await recover();
    expect(await remoteHead(remote, branch)).toBe(next);
    expect(await remoteHead(remote, "review/obsolete")).toBeNull();
    expect((await readWorkspace()).branchDelivery?.publishedSource?.head).toBe(next);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("IT-DAC-09: reconstructs preserved snapshot worktree in isolation, blocks unavailable preservation, and enforces cycle-safe predecessor disclosure", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const execFileAsync = promisify(execFile);
  const { AGENT_TASK_CONTRACT_SHA256 } = await import("@/lib/run-results/agent-task-schema");
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import("@/lib/tasks/return-for-corrections");
  const {
    authorizeRunKnowledgeDisclosure,
    authorizeRunsKnowledgeDisclosure,
  } = await import("@/lib/brain/knowledge-run-disclosure");
  const { agentMemoryInjections, projectMembers, users } = await import("@/lib/db/schema");
  const {
    succRunId, succWorkspace, predRunId, taskId, predecessorBranch, candidate, remote, state,
    pkgInstallId, pkgName, devLinkId, devAgentId, headSha, preservedSha, principal, contract,
  } = await prepareFreshCorrection();

  try {
    await expect(exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: predecessorBranch, snapshotDirty: false,
      publicationReview: state.publicationReviews?.[0]?.token,
      commitMessage: null, force: true, expectedHead: preservedSha,
    })).rejects.toMatchObject({ code: "CONFLICT" });
    // A pre-existing equal SHA is not a receipt for this Run.
    await gitIn(fixture.repo, ["push", "origin", `${candidate}:refs/heads/feature/unowned`]);
    await expect(exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: "feature/unowned", snapshotDirty: false,
      publicationReview: state.publicationReviews?.[0]?.token,
      commitMessage: null, force: false,
    })).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });

    const publication = await import("@/lib/workbench-git/publication");
    const { promoteRun } = await import("@/lib/runs/promote");
    const git = await import("@/lib/worktree");
    const push = vi.spyOn(git, "pushBranch");
    const interruption = vi.spyOn(publication, "verifyPublishedSource")
      .mockRejectedValueOnce(new Error("interrupted after Git created the ref"));
    const retryDelivery = () => promoteRun(
      succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
    );

    try {
      await deliverRunIfAutoReady(succRunId, database.db);
      expect(await remoteHead(remote, predecessorBranch)).toBe(preservedSha);
      expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBe(candidate);
      const [interrupted] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

      expect(interrupted.publishedBranch).toBeNull();
      expect(interrupted.branchDelivery?.pendingCreation).toMatchObject({
        attemptId: interrupted.promotionAttemptId, kind: "promotion",
        branch: state.suggestedPublicBranch, remote: "origin", head: candidate,
      });
      await expect(exportWorkbenchBranch(succRunId, {
        remote: "origin", branchName: "review/redirect", snapshotDirty: false, commitMessage: null,
        reviewedCreation: { attemptId: interrupted.promotionAttemptId!, head: candidate },
      })).rejects.toMatchObject({ details: { reason: "public_name_fixed" } });
      expect(await remoteHead(remote, "review/redirect")).toBeNull();
      expect(push).toHaveBeenCalledOnce();
      // An unrelated advance after the interruption must not be credited to this attempt.
      const competing = await commitFile(fixture.repo, "competitor.txt", "competing edit", "Competing publication");
      const publicRef = `refs/heads/${state.suggestedPublicBranch}`;

      await gitIn(fixture.repo, ["push", "origin", `+${competing}:${publicRef}`]);
      await expect(retryDelivery()).rejects.toMatchObject({ details: { reason: "fresh_branch_required" } });
      expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBe(competing);
      await gitIn(remote, ["update-ref", publicRef, candidate, competing]);
      await database.db.update(workspaces).set({
        promotionState: "claiming", promotionClaimedAt: new Date(0),
      }).where(eq(workspaces.id, succWorkspace.id));
      await retryDelivery();
      expect(push).toHaveBeenCalledOnce();
      const [recovered] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

      expect(recovered.branchDelivery?.pendingCreation).toBeUndefined();
      expect(recovered).toMatchObject({
        promotionState: "done", publishedBranch: state.suggestedPublicBranch,
        branchDelivery: { publishedSource: { head: candidate } },
      });
    } finally {
      interruption.mockRestore();
      push.mockRestore();
    }
    const settled = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });
    const retry = await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: settled.suggestedPublicBranch,
      publicationReview: settled.publicationReviews?.[0]?.token,
      snapshotDirty: false, commitMessage: null, force: false,
    });

    expect(retry.publishedBranch).toBe(state.suggestedPublicBranch);
    await verifyExistingPrCorrection(fixture, succRunId, taskId, retry.publishedBranch, remote);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }

  // 1b. Deleting the preserved rescue ref before preparation MUST hold with seed_preservation_unavailable (never fall back to main).
  const missingSeedTaskId = randomUUID();
  const missingSeedTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: missingSeedTaskId,
    projectId: fixture.projectId,
    number: missingSeedTaskNum,
    title: "Lost preservation",
    prompt: "Prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: lostSeedPredId } = await seedPrimaryAgentRunForReturnTest({
    taskId: missingSeedTaskId,
    taskNumber: missingSeedTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  const lostRescueRef = `refs/maister/rescue/${lostSeedPredId}/1`;

  await execFileAsync("git", ["update-ref", lostRescueRef, preservedSha], {
    cwd: fixture.repo,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId: lostSeedPredId,
    projectId: fixture.projectId,
    branch: `maister/${lostSeedPredId}`,
    worktreePath: path.join(root, `wt-lost-${lostSeedPredId.slice(0, 8)}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    archivedBranch: lostRescueRef,
    archivedCommit: preservedSha,
    archivedAt: new Date(),
    preservationOutcome: "snapshot_created",
    removalKind: "archive",
    removedAt: new Date(),
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "none",
  });
  const lostPreview = await previewAgentTaskReturn(database.db, principal, {
    runId: lostSeedPredId,
    instructions: "Continue from rescue ref",
  });
  const lostSubmitted = await submitAgentTaskReturn(
    database.db,
    principal,
    {
      runId: lostSeedPredId,
      expectedPreviewDigest: lostPreview.previewDigest,
      expectedTaskRevision: lostPreview.taskRevision,
      expectedTargetRevision: lostPreview.targetRevision,
      instructions: "Continue from rescue ref",
    },
    randomUUID(),
  );

  await execFileAsync("git", ["update-ref", "-d", lostRescueRef], {
    cwd: fixture.repo,
  });
  const lostPrepared = await prepareTaskLaunchIntent(
    database.db,
    lostSubmitted.receipt.intentId,
  );

  expect(lostPrepared.state).toBe("held");
  expect(lostPrepared.runId).toBeNull();
  expect(lostPrepared.reason).toBe("seed_preservation_unavailable");
  const [lostIntent] = await database.db
    .select({ reason: taskLaunchIntents.reason })
    .from(taskLaunchIntents)
    .where(eq(taskLaunchIntents.id, lostSubmitted.receipt.intentId));

  expect(lostIntent.reason).toBe("seed_preservation_unavailable");

  // 2. Predecessor disclosure propagation (single & batched) + cycle/missing-lineage fail-closed.
  const outsiderId = randomUUID();

  await database.db.insert(users).values({
    id: outsiderId,
    email: `outsider-dac09-${outsiderId.slice(0, 6)}@test.local`,
    role: "viewer",
    accountStatus: "active",
  });
  await database.db.insert(projectMembers).values({
    projectId: fixture.projectId,
    userId: outsiderId,
    role: "viewer",
  });
  const { agentMemoryVaults } = await import("@/lib/db/schema");
  const vaultId = randomUUID();

  await database.db.insert(agentMemoryVaults).values({
    id: vaultId,
    agentId: devAgentId,
    projectId: fixture.projectId,
  });
  await database.db.insert(agentMemoryInjections).values({
    id: randomUUID(),
    runId: predRunId,
    vaultId,
    sessionKey: `sess-${predRunId}`,
    protocolVersion: "v1",
    protocolSha256: "a".repeat(64),
    tree: { paths: [], truncated: false, references: [] },
    descriptorDigest: "b".repeat(64),
    renderedChars: 64,
    applicationState: "applied",
    applicationReceiptId: randomUUID(),
  });

  // Viewer lacks project_context access for predecessor vault -> BOTH single & batched disclosure refuse fail-closed on successor Run!
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: outsiderId },
        succRunId,
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });

  await expect(
    database.db.transaction((tx) =>
      authorizeRunsKnowledgeDisclosure(
        tx,
        { kind: "user", userId: outsiderId },
        [succRunId],
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });

  // Active admin/member passes disclosure cleanly.
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: fixture.userId },
        succRunId,
      ),
    ),
  ).resolves.toBeDefined();

  // Both activity and Inbox projections inherit the predecessor's restrictions
  // even when the successor has no native knowledge capture of its own.
  const outsider = { kind: "user" as const, userId: outsiderId };
  const member = { kind: "user" as const, userId: fixture.userId };
  const checkSuccessorVisibility = async (): Promise<void> => {
    for (const filter of [filterDisclosableRunIds, readableKnowledgeRunIds]) {
      expect(await filter(database.db, outsider, [succRunId])).toEqual(new Set());
      expect(await filter(database.db, member, [succRunId])).toEqual(
        new Set([succRunId]),
      );
    }
  };

  await checkSuccessorVisibility();
  await database.db.update(runs).set({
    knowledgeAccess: {
      schemaVersion: 1, state: "complete", generation: 1, restrictions: [],
    },
  }).where(eq(runs.id, succRunId));
  await checkSuccessorVisibility();

  // Missing predecessor lineage in execution_witness fails closed (never leaks unverified lineage).
  const danglingTaskId = randomUUID();
  const danglingTaskNum = ++number;

  await insertAssignedTask(database.db, {
    id: danglingTaskId,
    projectId: fixture.projectId,
    number: danglingTaskNum,
    title: "Dangling lineage",
    prompt: "Prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  const { runId: danglingRunId } = await seedPrimaryAgentRunForReturnTest({
    taskId: danglingTaskId,
    taskNumber: danglingTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
    predecessorRunId: "missing-predecessor-run-id",
  });
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: fixture.userId },
        danglingRunId,
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });

  // Self-cycle in execution_witness->>'predecessorRunId' terminates boundedly and fails closed!
  const cycleTaskId = randomUUID();
  const cycleTaskNum = ++number;
  const selfCycleRunId = randomUUID();

  await insertAssignedTask(database.db, {
    id: cycleTaskId,
    projectId: fixture.projectId,
    number: cycleTaskNum,
    title: "Cycle lineage",
    prompt: "Prompt",
    status: "InFlight",
    revision: 1,
    assignedAgentLinkId: devLinkId,
    targetRevision: 1,
    targetSource: "explicit",
    qualificationInputRevision: 1,
  });
  await seedPrimaryAgentRunForReturnTest({
    runId: selfCycleRunId,
    taskId: cycleTaskId,
    taskNumber: cycleTaskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Review",
    baseCommit: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
    predecessorRunId: selfCycleRunId,
  });
  await expect(
    database.db.transaction((tx) =>
      authorizeRunKnowledgeDisclosure(
        tx,
        { kind: "user", userId: fixture.userId },
        selfCycleRunId,
      ),
    ),
  ).rejects.toMatchObject({
    code: "PRECONDITION",
    details: { reason: "knowledge_reference_unavailable" },
  });
}, 60_000);

it("rejects stale Workbench correction previews after template, checkout or publication changes", async () => {
  const { succRunId, succWorkspace, remote, state, candidate } = await prepareFreshCorrection();
  const [project] = await database.db.select().from(projects).where(eq(projects.id, fixture.projectId));
  const publish = {
    remote: "origin", branchName: state.suggestedPublicBranch, snapshotDirty: false, commitMessage: null,
    publicationReview: state.publicationReviews?.[0]?.token,
  };
  const stale = { code: "CONFLICT", details: { reason: "review_source_changed" } };

  try {
    await database.db.update(projects).set({ publicBranchTemplate: "changed/{task_key}-{slug}" })
      .where(eq(projects.id, fixture.projectId));
    await expect(exportWorkbenchBranch(succRunId, publish)).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: null, publicationReview: undefined,
    })).rejects.toMatchObject(stale);
    const changed = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    expect(changed.suggestedPublicBranch).not.toBe(state.suggestedPublicBranch);
    expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBeNull();
    expect(await remoteHead(remote, changed.suggestedPublicBranch!)).toBeNull();
    await database.db.update(projects).set({ publicBranchTemplate: project.publicBranchTemplate })
      .where(eq(projects.id, fixture.projectId));
    const otherBranch = "review/from-other-tab";
    const { POST } = await import("@/app/api/runs/[runId]/export-branch/route");
    const origin = new URL(process.env.AUTH_URL || "http://localhost").origin;
    const published = await POST(new Request(`${origin}/api/runs/${succRunId}/export-branch`, {
      method: "POST",
      headers: { "content-type": "application/json", origin },
      body: JSON.stringify({ ...publish, branchName: otherBranch }),
    }), { params: Promise.resolve({ runId: succRunId }) });

    expect(published.status, await published.clone().text()).toBe(200);
    expect(await published.json()).toMatchObject({ publishedBranch: otherBranch });
    await expect(exportWorkbenchBranch(succRunId, { ...publish, branchName: otherBranch }))
      .rejects.toMatchObject(stale);
    const current = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    await commitFile(succWorkspace.worktreePath!, "after.txt", "new", "Further correction");
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: otherBranch, publicationReview: current.publicationReviews?.[0]?.token,
    })).rejects.toMatchObject(stale);
    await expect(exportWorkbenchBranch(succRunId, {
      ...publish, branchName: null, publicationReview: undefined,
    })).rejects.toMatchObject(stale);
    expect(await remoteHead(remote, otherBranch)).toBe(candidate);
    expect(await remoteHead(remote, state.suggestedPublicBranch!)).toBeNull();
  } finally {
    await database.db.update(projects).set({ publicBranchTemplate: project.publicBranchTemplate })
      .where(eq(projects.id, fixture.projectId));
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("pins a verified correction update to its recorded repository and head after a private advance", async () => {
  const { promoteRun } = await import("@/lib/runs/promote");
  const { succRunId, succWorkspace, remote, state, candidate, preservedSha, headSha } = await prepareFreshCorrection();
  const branch = "review/custom";
  const other = path.join(root, randomUUID() + ".git");
  const promote = () => promoteRun(
    succRunId, {}, { sessionUser: { id: fixture.userId }, authorize: async () => undefined }, database.db,
  );

  try {
    await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: branch, snapshotDirty: false, commitMessage: null,
      publicationReview: state.publicationReviews?.[0]?.token,
    });
    const changed = await commitFile(succWorkspace.worktreePath!, "after.txt", "new", "Further correction");

    await gitIn(root, ["init", "--bare", "-b", "main", other]);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", other]);
    await gitIn(fixture.repo, ["push", "origin", `${headSha}:refs/heads/main`, `${candidate}:refs/heads/${branch}`]);
    await expect(promote()).rejects.toMatchObject({ details: { reason: "repository_identity_mismatch" } });
    expect(await remoteHead(other, branch)).toBe(candidate);
    expect(await remoteHead(remote, branch)).toBe(candidate);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", remote]);
    await gitIn(remote, ["update-ref", `refs/heads/${branch}`, preservedSha, candidate]);
    await expect(promote()).rejects.toMatchObject({ details: { reason: "prior_head_changed" } });
    expect(await remoteHead(remote, branch)).toBe(preservedSha);
    await gitIn(remote, ["update-ref", `refs/heads/${branch}`, candidate, preservedSha]);
    await promote();
    expect(await remoteHead(remote, branch)).toBe(changed);
    expect(await remoteHead(other, branch)).toBe(candidate);
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("binds a correction sync to the verified publication and retains the new lease", async () => {
  const { syncRunTarget } = await import("@/lib/runs/sync-target");
  const { runSyncRecoverySweep } = await import("@/lib/runs/sync-recovery");
  const { succRunId, succWorkspace, remote, state, candidate } = await prepareFreshCorrection();
  const branch = "review/sync";
  const other = path.join(root, randomUUID() + ".git");
  const sync = () => syncRunTarget({
    runId: succRunId, actor: { type: "user", id: fixture.userId }, strategy: "merge",
    admission: "workbench", push: true, agent: false, db: database.db,
  });

  try {
    await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: branch, snapshotDirty: false, commitMessage: null,
      publicationReview: state.publicationReviews?.[0]?.token,
    });
    await commitFile(fixture.repo, "advance.txt", "target", "Advance target");
    await gitIn(fixture.repo, ["push", "origin", "main"]);
    await gitIn(root, ["clone", "--bare", remote, other]);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", other]);
    await expect(sync()).rejects.toMatchObject({ details: { reason: "repository_identity_mismatch" } });
    expect(await remoteHead(other, branch)).toBe(candidate);
    expect(await remoteHead(remote, branch)).toBe(candidate);
    await gitIn(fixture.repo, ["remote", "set-url", "origin", remote]);
    const [before] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));
    const result = await sync();

    expect(result.pushed).toBe(true);
    const [settled] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));
    const head = await remoteHead(remote, branch);

    expect(head).not.toBe(candidate);
    expect(settled.branchDelivery?.publishedSource).toMatchObject({ branch, head, remote: "origin" });
    expect(await remoteHead(other, branch)).toBe(candidate);

    // Crash after the remote accepted the sync, before the lifecycle transaction settled.
    await database.pool.query(
      `UPDATE workspaces SET lifecycle_operation_name = 'sync', lifecycle_operation_state = 'claiming',
       lifecycle_operation_attempt_id = $1, lifecycle_operation_expected_run_status = 'Review',
       lifecycle_operation_claimed_at = now(), lifecycle_operation_lease_expires_at = now() + interval '10 minutes',
       branch_delivery = $2 WHERE id = $3`, [randomUUID(), before.branchDelivery, succWorkspace.id],
    );
    await database.pool.query("UPDATE run_sync_attempts SET phase = 'pushing', pushed = false WHERE id = $1",
      [result.attemptId]);
    await runSyncRecoverySweep({ db: database.db, executionHosts: hostFixture.hosts });
    const [recovered] = await database.db.select().from(workspaces).where(eq(workspaces.id, succWorkspace.id));

    expect(recovered.branchDelivery?.publishedSource).toEqual(settled.branchDelivery?.publishedSource);
    expect(recovered.lifecycleOperationState).toBe("none");
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);


it.each(["equal", "different"])("releases a definitively rejected creation so a fresh name can be published (%s head)", async (race) => {
  const { defaultWorkbenchLifecycleDeps } = await import("@/lib/workbench-lifecycle/deps");
  const { succRunId, remote, state, candidate, preservedSha } = await prepareFreshCorrection();
  const deps = defaultWorkbenchLifecycleDeps();
  const branchName = "review/contended";
  const tag = `unrelated-${succRunId}`;
  const competitor = race === "equal" ? candidate : preservedSha;
  const input = {
    remote: "origin", branchName, snapshotDirty: false, commitMessage: null,
    publicationReview: state.publicationReviews?.[0]?.token,
  };

  try {
    await expect(exportWorkbenchBranch(succRunId, {
      ...input,
      deps: {
        ...deps,
        pushBranch: async (args) => {
          await gitIn(fixture.repo, ["push", "origin", competitor + ":refs/heads/" + branchName]);
          await gitIn(fixture.repo, ["tag", "-a", tag, "-m", "not reviewed", candidate]);
          await gitIn(fixture.repo, ["config", "push.followTags", "true"]);

          return deps.pushBranch(args);
        },
      },
    })).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await remoteHead(remote, branchName)).toBe(competitor);

    const refreshed = await loadGitState({
      db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
    });

    expect(refreshed.pendingCreation).toBeUndefined();
    await exportWorkbenchBranch(succRunId, {
      ...input, branchName: "review/fresh", publicationReview: refreshed.publicationReviews?.[0]?.token,
    });
    expect(await remoteHead(remote, "review/fresh")).toBe(candidate);
    expect(await gitIn(remote, ["tag", "--list", tag])).toBe("");
  } finally {
    await gitIn(fixture.repo, ["config", "--unset", "push.followTags"]);
    await gitIn(fixture.repo, ["tag", "--delete", tag]);
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("counts clean commits beyond a verified correction without a local tracking ref", async () => {
  const { succRunId, succWorkspace, state, candidate } = await prepareFreshCorrection();
  const reload = () => loadGitState({
    db: database.db, runId: succRunId, viewerUserId: fixture.userId, origin: "http://localhost",
  });

  try {
    await exportWorkbenchBranch(succRunId, {
      remote: "origin", branchName: "review/correction", snapshotDirty: false, commitMessage: null,
      publicationReview: state.publicationReviews?.[0]?.token,
    });
    expect((await reload()).unpushedCommits).toBe(0);
    const later = await commitFile(succWorkspace.worktreePath!, "change.txt", "more", "Further correction");

    expect(await reload()).toMatchObject({
      publishedRemoteHead: candidate, publishedTrackingHead: null, head: later,
      dirty: { tracked: 0, untracked: 0 }, unpushedCommits: 1,
    });
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 60_000);

it("keeps instructions out of previewDigest but refuses a selected comment edited during handoff", async () => {
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent(null);
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const { taskComments } = await import("@/lib/db/schema");
  const taskId = randomUUID();
  const taskNum = ++number;

  await database.pool.query(
    `INSERT INTO tasks (id, project_id, number, title, prompt, status, revision, assigned_agent_link_id, target_revision, target_source, qualification_input_revision)
     VALUES ($1, $2, $3, 'Decision A3 task', 'Original prompt', 'Done', 1, $4, 1, 'explicit', 1)`,
    [taskId, fixture.projectId, taskNum, devLinkId],
  );
  const { runId } = await seedPrimaryAgentRunForReturnTest({
    taskId,
    taskNumber: taskNum,
    targetRevision: 1,
    linkId: devLinkId,
    agentId: devAgentId,
    packageInstallId: pkgInstallId,
    packageName: pkgName,
    workspace: "worktree",
    finalStatus: "Done",
    baseCommit: headSha,
    mergeCommitSha: headSha,
    deliveryPolicySnapshot: {
      strategy: "merge",
      push: "never",
      trigger: "manual",
      targetBranch: "main",
      resolvesTask: true,
      deliveryObligation: "code_delivery",
    },
    contract: contract as unknown as Record<string, unknown>,
    contractSha256: AGENT_TASK_CONTRACT_SHA256,
  });
  await database.db.insert(workspaces).values({
    id: randomUUID(),
    runId,
    projectId: fixture.projectId,
    branch: `maister/${runId}`,
    worktreePath: path.join(root, `wt-gone-${runId.slice(0, 8)}`),
    parentRepoPath: fixture.repo,
    baseCommit: headSha,
    targetBranch: "main",
    promotionMode: "local_merge",
    promotionState: "done",
    removedAt: new Date(),
    removalKind: "retention_gc",
  });
  const commentId = randomUUID();

  await database.db.insert(taskComments).values({
    id: commentId,
    taskId,
    projectId: fixture.projectId,
    actorType: "user",
    actorId: fixture.userId,
    body: "Original review comment",
  });

  const p1 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId],
    instructions: "Draft 1",
  });
  const p2 = await previewAgentTaskReturn(database.db, principal, {
    runId,
    feedbackCommentIds: [commentId],
    instructions: "Draft 2 with extra details",
  });

  // Decision A3: previewDigest excludes free-form instructions.
  expect(p2.previewDigest).toBe(p1.previewDigest);
  expect(p2.instructions).toBe("Draft 2 with extra details");

  // Mutate the selected comment AFTER preview/prepare and BEFORE beforeSettlement commits.
  const launch = await import("@/lib/tasks/launch-intent");
  const realPrepare = launch.prepareInteractiveTaskLaunchHandoff;
  const commentSpy = vi
    .spyOn(launch, "prepareInteractiveTaskLaunchHandoff")
    .mockImplementationOnce(async (...args) => {
      const prepared = await realPrepare(...args);

      await database.db
        .update(taskComments)
        .set({ body: "Edited mid-handoff" })
        .where(eq(taskComments.id, commentId));

      return prepared;
    });

  try {
    await expect(
      submitAgentTaskReturn(
        database.db,
        principal,
        {
          runId,
          expectedPreviewDigest: p2.previewDigest,
          expectedTaskRevision: p2.taskRevision,
          expectedTargetRevision: p2.targetRevision,
          feedbackCommentIds: [commentId],
          instructions: "Draft 2 with extra details",
          reopenCompletedTask: true,
        },
        randomUUID(),
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "return_preview_changed" },
    });
    expect(commentSpy).toHaveBeenCalledOnce();
  } finally {
    commentSpy.mockRestore();
  }

}, 90_000);

it("refuses a published-only Return if the remote moves after preview and before handoff", async () => {
  const {
    principal, contract, devLinkId, devAgentId, pkgInstallId, pkgName, headSha, AGENT_TASK_CONTRACT_SHA256,
  } = await seedCorrectionAgent(null);
  const { previewAgentTaskReturn, submitAgentTaskReturn } = await import(
    "@/lib/tasks/return-for-corrections"
  );
  const launch = await import("@/lib/tasks/launch-intent");
  const realPrepare = launch.prepareInteractiveTaskLaunchHandoff;
  const remotePath = path.join(root, `remote-pubonly-${randomUUID().slice(0, 8)}.git`);
  const pubBranch = `review/pubonly-${randomUUID().slice(0, 6)}`;

  await gitIn(root, ["init", "--bare", "-b", "main", remotePath]);
  await gitIn(fixture.repo, ["remote", "add", "origin", remotePath]);
  try {
    const pubWt = path.join(root, `wt-pubonly-${randomUUID().slice(0, 8)}`);

    await gitIn(fixture.repo, ["worktree", "add", "-b", `maister/pubonly-${randomUUID().slice(0, 6)}`, pubWt, headSha]);
    const commit1 = await commitFile(pubWt, "pubonly.txt", "v1\n", "Initial published commit");

    await gitIn(fixture.repo, ["push", "origin", `HEAD:refs/heads/main`]);
    await gitIn(pubWt, ["push", "origin", `${commit1}:refs/heads/${pubBranch}`]);
    const commit2 = await commitFile(pubWt, "pubonly.txt", "v2\n", "Remote race commit");

    await gitIn(fixture.repo, ["worktree", "remove", "--force", pubWt]);

    const pubTaskId = randomUUID();
    const pubTaskNum = ++number;

    await database.pool.query(
      `INSERT INTO tasks (id, project_id, number, title, prompt, status, revision, assigned_agent_link_id, target_revision, target_source, qualification_input_revision)
       VALUES ($1, $2, $3, 'Published-only verifySeed', 'Prompt', 'InFlight', 1, $4, 1, 'explicit', 1)`,
      [pubTaskId, fixture.projectId, pubTaskNum, devLinkId],
    );
    const { runId: pubRunId } = await seedPrimaryAgentRunForReturnTest({
      taskId: pubTaskId,
      taskNumber: pubTaskNum,
      targetRevision: 1,
      linkId: devLinkId,
      agentId: devAgentId,
      packageInstallId: pkgInstallId,
      packageName: pkgName,
      workspace: "worktree",
      finalStatus: "Review",
      baseCommit: headSha,
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        push: "never",
        trigger: "manual",
        targetBranch: "main",
        resolvesTask: false,
        deliveryObligation: "code_delivery",
      },
      contract: contract as unknown as Record<string, unknown>,
      contractSha256: AGENT_TASK_CONTRACT_SHA256,
    });
    const pubWsId = randomUUID();

    const { normalizePublicationOrigin } = await import(
      "../../../../runtime/workspace-publication"
    );
    const { retryDigest } = await import("@/lib/agents/retry-digest");
    const canonicalRemote = normalizePublicationOrigin(remotePath)!;

    await database.db.insert(workspaces).values({
      id: pubWsId,
      runId: pubRunId,
      projectId: fixture.projectId,
      branch: `maister/${pubRunId}`,
      worktreePath: path.join(root, `wt-removed-${pubRunId.slice(0, 8)}`),
      parentRepoPath: fixture.repo,
      baseCommit: headSha,
      targetBranch: "main",
      promotionMode: "publish_branch",
      promotionState: "done",
      publishedRemote: "origin",
      publishedBranch: pubBranch,
      publishedAt: new Date(),
      removedAt: new Date(),
      removalKind: "retention_gc",
      branchDelivery: {
        target: { remote: "origin", remoteBranch: pubBranch },
        error: null,
        publishedSource: {
          remote: "origin",
          branch: pubBranch,
          head: commit1,
          repositoryDigest: retryDigest(canonicalRemote),
        },
      },
    });

    const pubPreview = await previewAgentTaskReturn(database.db, principal, {
      runId: pubRunId,
      continueExistingBranch: true,
      instructions: "Continue on remote published branch",
    });

    expect(pubPreview.seedReady).toBe(true);
    expect(pubPreview.preservedSnapshotRef).toBeNull();
    expect(pubPreview.verifiedSeedSha).toBe(commit1);
    expect(pubPreview.branchContinuation).toBeTruthy();

    const remoteSpy = vi
      .spyOn(launch, "prepareInteractiveTaskLaunchHandoff")
      .mockImplementationOnce(async (...args) => {
        const prepared = await realPrepare(...args);

        // Advance remote published branch after preview/prepare, before settlement.
        await gitIn(fixture.repo, ["push", "origin", `${commit2}:refs/heads/${pubBranch}`]);

        return prepared;
      });

    try {
      await expect(
        submitAgentTaskReturn(
          database.db,
          principal,
          {
            runId: pubRunId,
            expectedPreviewDigest: pubPreview.previewDigest,
            expectedTaskRevision: pubPreview.taskRevision,
            expectedTargetRevision: pubPreview.targetRevision,
            continueExistingBranch: true,
            instructions: "Continue on remote published branch",
          },
          randomUUID(),
        ),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "return_preview_changed" },
      });
      expect(remoteSpy).toHaveBeenCalledOnce();
    } finally {
      remoteSpy.mockRestore();
    }
  } finally {
    await gitIn(fixture.repo, ["remote", "remove", "origin"]);
  }
}, 90_000);
