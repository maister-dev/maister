import type { Db } from "@/lib/execution-host/db";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";
import type { TaskLaunchFixture } from "@/test-support/task-launch-admission";

import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { pgErrorOf } from "@/lib/db/pg-error";
import {
  agentProjectLinks,
  executionCommands,
  hitlRequests,
  projects,
  runs,
  taskLaunchIntents,
  taskLaunchRequests,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { setDefaultTransportForTests } from "@/lib/execution-host/default-transport";
import {
  startRuntimeEventConsumer,
  stopRuntimeEventConsumers,
} from "@/lib/execution-host/events/consumer";
import { ensureLocalExecutionHost } from "@/lib/execution-host/registrar";
import { createLocalDirectTransport } from "@/lib/execution-host/transports/local-direct";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { resolveTaskLaunchBase } from "@/lib/tasks/launch-agent-resolution";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { transferPredecessorTaskLaunchReservation } from "@/lib/tasks/launch-handoff";
import {
  acceptInteractiveTaskLaunch,
  prepareInteractiveTaskLaunchHandoff,
  taskLaunchHandoffSettingsToken,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { readPoolWork } from "@/lib/tasks/launch-worker";
import {
  previewAgentTaskReturn,
  submitAgentTaskReturn,
} from "@/lib/tasks/return-for-corrections";
import { verifyPublishedSource } from "@/lib/workbench-git/publication";
import { disposeAddressedWorkbench } from "@/lib/workbench-lifecycle/addressed-disposal";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { raceForSchedulerLock } from "@/test-support/fault-barriers";
import { git } from "@/test-support/git-fixture";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { startRealSupervisor } from "@/test-support/real-supervisor";
import { withEventPump } from "@/test-support/remote-operational";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import {
  prepareOwnedCheckout,
  projectOwnedCheckoutEvents,
  seedParkedAssignedPrimaryAttempt as seedParkedAssignedPrimaryAttemptForCtx,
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
    databaseName: "task_launch_assigned_transfer",
  });
  root = await mkdtempReal("task-launch-assigned-transfer-");
  fixture = await seedTaskLaunchFixture(database, root);
}, 180_000);

afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

const seedParkedAssignedPrimaryAttempt = (
  db: Db,
  tag: string,
  chosenDisposition: "new_attempt" | "resume" = "new_attempt",
) =>
  seedParkedAssignedPrimaryAttemptForCtx(
    { database, fixture, root, nextSequence: () => ++sequence },
    db,
    tag,
    chosenDisposition,
  );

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
