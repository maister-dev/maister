import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as authz from "@/lib/authz";
import * as fullSchema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host";
import {
  declareExecutionHostRegistryWriter,
  findActiveLocalHost,
} from "@/lib/execution-host/hosts";
import { sweepStaleQueueClaims } from "@/lib/reconcile/orphan-and-session-reap";
import { promoteNextPending, tryStartRun } from "@/lib/scheduler";
import {
  clearC2Claim,
  countLiveAutoFlowRuns,
  countOutstandingC2Claims,
  loadC2CandidateRows,
} from "@/lib/scheduler/c2-eligibility";
import { runAutoLaunchTriagedJob } from "@/lib/scheduler/handlers/auto-launch-triaged";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { createPromotionCandidateReaders } from "@/lib/scheduler/promotion-candidates";
import { createTask } from "@/lib/services/tasks";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { qualificationFixture } from "@/test-support/task-qualification";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import {
  seedArmedAgentTask as seedArmedAgentTaskRow,
  seedAutomaticAgentProject as seedAutomaticAgentProjectRow,
  seedBoundAutomaticAgentRun as seedBoundAutomaticAgentRunRow,
  statusOf as statusOfRow,
} from "./helpers/scheduler-promote-fixtures";

let testDatabase: StartedPostgresTestDb;
let db: Db;
let tempRoot: string;
const oldWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;

beforeAll(async () => {
  tempRoot = await mkdtempReal("c2-pool-accounting-");
  process.env.MAISTER_WORKTREES_ROOT = path.join(tempRoot, "worktrees");
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_c2_pool_accounting_test",
  });
  db = testDatabase.db as unknown as Db;
}, 180_000);

afterAll(async () => {
  if (oldWorktreesRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = oldWorktreesRoot;
  await testDatabase?.stop();
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

const statusOf = (runId: string, client: Db = db) => statusOfRow(client, runId);

describe("IT-DAR-08 & IT-EDGE-DAR-03: pool-scoped C2 accounting, shared maxInFlightAuto, production edgeDrain, and fenced C2 claim cleanup", () => {
  let fakeHost: Awaited<ReturnType<typeof fakeExecutionHosts>>["fake"];

  beforeAll(async () => {
    const setup = await fakeExecutionHosts(db);

    fakeHost = setup.fake;
  });

  const seedAutomaticAgentProject = (
    taskQueueSettings: {
      edgeDrain?: boolean;
      maxInFlightAuto?: number;
      allowAgentAutoLaunch?: boolean;
    } | null,
  ) =>
    seedAutomaticAgentProjectRow(
      { db, testDatabase, tempRoot },
      taskQueueSettings,
    );

  const seedArmedAgentTask = (args: {
    projectId: string;
    userId: string;
    linkId: string;
    title: string;
  }) => seedArmedAgentTaskRow(db, args);

  const seedBoundAutomaticAgentRun = (taskId: string) =>
    seedBoundAutomaticAgentRunRow({ db, testDatabase, tempRoot }, taskId);

  it("IT-DAR-08: scopes C2 claims by pool, keeps Flow-only reserve out of agent pool, combines maxInFlightAuto across pools, stamps queue_admitted_at without launch_mode=auto, and applies edgeDrain in production", async () => {
    const prevFlowCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;
    const prevAgentCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    const prevReserve = process.env.MAISTER_TASK_QUEUE_AUTO_RESERVE;

    process.env.MAISTER_MAX_CONCURRENT_RUNS = "2";
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "2";
    process.env.MAISTER_TASK_QUEUE_AUTO_RESERVE = "2";

    try {
      // Clear any leftover rows from earlier describes in this file so pool
      // counts reflect this test cleanly.
      await testDatabase.pool.query(
        `UPDATE "runs" SET "status" = 'Done' WHERE "status" NOT IN ('Done','Failed','Abandoned')`,
      );
      await testDatabase.pool.query(
        `UPDATE "tasks" SET "queue_claimed_at" = NULL, "launch_mode" = NULL WHERE "queue_claimed_at" IS NOT NULL OR "launch_mode" IS NOT NULL`,
      );
      await testDatabase.pool.query(
        `UPDATE "task_launch_intents" SET "state" = 'cancelled', "state_version" = "state_version" + 1, "lease_token" = NULL, "lease_expires_at" = NULL WHERE "state" IN ('queued','preparing','held')`,
      );

      // 1. Pool-scoped countOutstandingC2Claims + Flow-only manual reserve
      //    (agentCap=2, autoReserve=2 -> agent pool still claims C2!).
      const fx = await seedAutomaticAgentProject({
        edgeDrain: true,
        allowAgentAutoLaunch: true,
        maxInFlightAuto: 2,
      });
      const agentTaskId = await seedArmedAgentTask({
        projectId: fx.projectId,
        userId: fx.userId,
        linkId: fx.linkId,
        title: "Pool-scoped agent C2",
      });

      const agentClaim = await claimNextPromotionInTx(db, "agent");

      expect(agentClaim.decision?.kind).toBe("c2");
      if (agentClaim.decision?.kind !== "c2") {
        throw new Error("Expected agent C2 claim");
      }
      expect(agentClaim.decision.candidate.taskId).toBe(agentTaskId);
      expect(await countOutstandingC2Claims(db, "agent")).toBe(1);
      expect(await countOutstandingC2Claims(db, "flow")).toBe(0);
      // Footprint counts the C2 claim once
      expect(await countLiveAutoFlowRuns(db, fx.projectId)).toBe(1);

      // Release the claim cleanly using its guard
      const cleared = await clearC2Claim(
        db,
        agentTaskId,
        agentClaim.decision.claimGuard,
      );

      expect(cleared).toBe(true);
      expect(await countOutstandingC2Claims(db, "agent")).toBe(0);
      expect(await countLiveAutoFlowRuns(db, fx.projectId)).toBe(0);

      // 2. Shared maxInFlightAuto counts qualified automatic direct-agent runs
      //    through Review (and parking), while excluding manual and delegated runs.
      const fxShare = await seedAutomaticAgentProject({
        edgeDrain: true,
        allowAgentAutoLaunch: true,
        maxInFlightAuto: 1,
      });
      const reviewAgentTaskId = await seedArmedAgentTask({
        projectId: fxShare.projectId,
        userId: fxShare.userId,
        linkId: fxShare.linkId,
        title: "In-review automatic agent",
      });
      // Disarm agentTaskId from fx so claimNextPromotionInTx binds reviewAgentTaskId cleanly
      await db
        .update(fullSchema.tasks)
        .set({ launchMode: null, launchArmedAt: null })
        .where(eq(fullSchema.tasks.id, agentTaskId));

      const reviewRunId = await seedBoundAutomaticAgentRun(reviewAgentTaskId);

      await db
        .update(fullSchema.runs)
        .set({ status: "Review" })
        .where(eq(fullSchema.runs.id, reviewRunId));

      // Manual run (queueAdmittedAt=null) and delegated child (parentRunId set, launchMode='auto')
      // must NOT consume maxInFlightAuto.
      const parentFlowRunId = randomUUID();

      await db.insert(fullSchema.runs).values([
        {
          id: parentFlowRunId,
          projectId: fxShare.projectId,
          taskId: null,
          runKind: "flow",
          status: "Running",
          flowVersion: "v1",
          flowRevision: "manual",
          queueAdmittedAt: null,
          startedAt: new Date(),
        },
        {
          id: randomUUID(),
          projectId: fxShare.projectId,
          taskId: null,
          runKind: "agent",
          agentId: fxShare.agentId,
          sourceAgentId: fxShare.agentId,
          agentLinkId: fxShare.linkId,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          parentRunId: parentFlowRunId,
          rootRunId: parentFlowRunId,
          launchMode: "auto",
          queueAdmittedAt: new Date(),
          status: "Running",
          flowVersion: "agent",
          flowRevision: "manual",
          startedAt: new Date(),
          launchedAt: new Date(),
          activitySortAt: new Date(),
          activityTimestampProvenance: "launch",
        },
      ]);

      expect(await countLiveAutoFlowRuns(db, fxShare.projectId)).toBe(1);

      // A waiting armed agent task in fxShare is held at maxInFlightAuto=1
      const waitingTaskId = await seedArmedAgentTask({
        projectId: fxShare.projectId,
        userId: fxShare.userId,
        linkId: fxShare.linkId,
        title: "Held by shared maxInFlightAuto",
      });

      // Disarm agentTaskId from fx so only waitingTaskId is eligible for C2
      await db
        .update(fullSchema.tasks)
        .set({ launchMode: null, launchArmedAt: null })
        .where(eq(fullSchema.tasks.id, agentTaskId));

      const heldByShare = await claimNextPromotionInTx(db, "agent");

      expect(heldByShare.decision).toBeNull();

      // Completing reviewRunId frees the project share -> waitingTaskId is now claimed!
      await db
        .update(fullSchema.runs)
        .set({ status: "Done" })
        .where(eq(fullSchema.runs.id, reviewRunId));
      expect(await countLiveAutoFlowRuns(db, fxShare.projectId)).toBe(0);

      // 3. Decision A4: edgeDrain=false pauses BOTH fresh C2 selection AND
      //    already-queued automatic drain intents, while manual C1 intents beat
      //    automatic C2 intents at equal priority; re-enabling edgeDrain allows
      //    the queued automatic drain intent to bind with queue_admitted_at and
      //    WITHOUT setting runs.launch_mode='auto'.
      const fxEdgeOff = await seedAutomaticAgentProject({
        edgeDrain: false,
        allowAgentAutoLaunch: true,
        maxInFlightAuto: 2,
      });

      await db
        .update(fullSchema.tasks)
        .set({ launchMode: null, launchArmedAt: null })
        .where(eq(fullSchema.tasks.id, waitingTaskId));

      const edgeOffTaskId = await seedArmedAgentTask({
        projectId: fxEdgeOff.projectId,
        userId: fxEdgeOff.userId,
        linkId: fxEdgeOff.linkId,
        title: "Edge drain off task",
      });

      // Fresh scheduler selection skips when edgeDrain=false
      const edgeOffClaim = await claimNextPromotionInTx(db, "agent");

      expect(edgeOffClaim.decision).toBeNull();
      const tickSummary = await runAutoLaunchTriagedJob({ db });

      expect(tickSummary.launched).toBe(0);
      const intentsBeforeImmediate = await db
        .select()
        .from(fullSchema.taskLaunchIntents)
        .where(eq(fullSchema.taskLaunchIntents.taskId, edgeOffTaskId));

      expect(intentsBeforeImmediate).toHaveLength(0);

      // Immediate qualification enqueue still accepts the intent independently of edgeDrain,
      // but edgeDrain=false pauses the queued automatic drain intent in acceptedInPool.
      const accepted = await enqueueQualifiedAutomaticTaskLaunch(
        db,
        edgeOffTaskId,
      );

      expect(accepted?.basis).toBe("automatic");
      const localHost =
        (await findActiveLocalHost(db)) ?? (await seedLocalHost(testDatabase.db));

      expect(localHost.id).toBeTruthy();
      const pausedWhileEdgeOff = await claimNextPromotionInTx(db, "agent");

      expect(pausedWhileEdgeOff.decision).toBeNull();

      // Re-enable edgeDrain=true: verify manual C1 beats automatic C2 at equal priority!
      await db
        .update(fullSchema.projects)
        .set({
          taskQueueSettings: {
            edgeDrain: true,
            allowAgentAutoLaunch: true,
            maxInFlightAuto: 2,
          },
        })
        .where(eq(fullSchema.projects.id, fxEdgeOff.projectId));

      // Seed an equal-priority (normal) manual agent intent accepted AFTER the automatic intent.
      const manualTask = await createTask(
        {
          title: "Manual C1 beats auto C2",
          prompt: "Manual launch at equal priority",
          executionTarget: { kind: "agent", attachmentId: fxEdgeOff.linkId },
        },
        { projectId: fxEdgeOff.projectId, actorUserId: fxEdgeOff.userId },
        db,
      );
      const { acceptInteractiveTaskLaunch, taskLaunchSettingsToken } =
        await import("@/lib/tasks/launch-intent");
      const [manualTaskRow] = await db
        .select()
        .from(fullSchema.tasks)
        .where(eq(fullSchema.tasks.id, manualTask.taskId));
      const sessionSpy = vi
        .spyOn(authz, "requireActiveSession")
        .mockResolvedValueOnce({
          id: fxEdgeOff.userId,
          email: `${fxEdgeOff.userId}@test.local`,
          name: "Edge Off Admin",
          role: "admin",
          mustChangePassword: false,
          hasLocalPassword: false,
          accountStatus: "active",
        });
      let manualReceipt: Awaited<ReturnType<typeof acceptInteractiveTaskLaunch>>;

      try {
        const manualPrincipal = await interactiveTaskLaunchPrincipal();

        manualReceipt = await acceptInteractiveTaskLaunch(
          db,
          manualPrincipal,
          {
            taskId: manualTaskRow.id,
            expectedTaskRevision: manualTaskRow.revision,
            expectedTargetRevision: manualTaskRow.targetRevision,
            expectedSettingsToken: await taskLaunchSettingsToken(
              db,
              manualTaskRow.id,
            ),
          },
          `manual-c1-${randomUUID()}`,
        );
      } finally {
        sessionSpy.mockRestore();
      }

      // Even though the automatic intent was accepted earlier, manual C1 MUST win at equal priority.
      const manualFirst = await claimNextPromotionInTx(db, "agent");

      expect(manualFirst.decision?.kind).toBe("task_intent");
      if (manualFirst.decision?.kind !== "task_intent") {
        throw new Error("Expected manual C1 task_intent claim first");
      }
      expect(manualFirst.decision.claim.intentId).toBe(manualReceipt.intentId);

      // Cancel manual intent so the automatic C2 drain intent is now claimed next.
      await db
        .update(fullSchema.taskLaunchIntents)
        .set({
          state: "cancelled",
          stateVersion: sql`${fullSchema.taskLaunchIntents.stateVersion} + 1`,
          leaseToken: null,
          leaseExpiresAt: null,
        })
        .where(eq(fullSchema.taskLaunchIntents.id, manualReceipt.intentId));

      const { decision: acceptedDecision } = await claimNextPromotionInTx(
        db,
        "agent",
      );

      expect(acceptedDecision?.kind).toBe("task_intent");

      // Verify binding via launchAcceptedTaskAgentRun stamps queue_admitted_at
      // and NEVER sets runs.launch_mode='auto'.
      const { acceptedTaskAgentLaunchExecution } = await import(
        "@/lib/tasks/launch-agent-execution"
      );
      const { launchAcceptedTaskAgentRun } = await import("@/lib/agents/launch");

      if (acceptedDecision?.kind !== "task_intent") {
        throw new Error("Expected task_intent claim");
      }
      const execution = await acceptedTaskAgentLaunchExecution(
        db,
        acceptedDecision.claim,
      );

      await launchAcceptedTaskAgentRun(execution, db);
      const [boundIntent] = await db
        .select({ runId: fullSchema.taskLaunchIntents.runId })
        .from(fullSchema.taskLaunchIntents)
        .where(eq(fullSchema.taskLaunchIntents.id, execution.intent.id));

      expect(boundIntent?.runId).toBeTruthy();
      if (!boundIntent?.runId) {
        throw new Error("Expected boundIntent.runId");
      }
      const [boundRun] = await db
        .select({
          id: fullSchema.runs.id,
          runKind: fullSchema.runs.runKind,
          executionRole: fullSchema.runs.executionRole,
          queueAdmittedAt: fullSchema.runs.queueAdmittedAt,
          launchMode: fullSchema.runs.launchMode,
        })
        .from(fullSchema.runs)
        .where(eq(fullSchema.runs.id, boundIntent.runId));

      expect(boundRun.runKind).toBe("agent");
      expect(boundRun.executionRole).toBe("primary");
      expect(boundRun.queueAdmittedAt).toBeInstanceOf(Date);
      expect(boundRun.launchMode).toBeNull();
    } finally {
      if (prevFlowCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
      else process.env.MAISTER_MAX_CONCURRENT_RUNS = prevFlowCap;
      if (prevAgentCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = prevAgentCap;
      if (prevReserve === undefined)
        delete process.env.MAISTER_TASK_QUEUE_AUTO_RESERVE;
      else process.env.MAISTER_TASK_QUEUE_AUTO_RESERVE = prevReserve;
    }
  }, 120_000);

  it("IT-EDGE-DAR-03: delayed clearC2Claim and sweepStaleQueueClaims cannot erase a replacement claim for the same task ID, and parked automatic agent Run resumes at full maxInFlightAuto", async () => {
    const prevAgentCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;

    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "3";

    try {
      await testDatabase.pool.query(
        `UPDATE "runs" SET "status" = 'Done' WHERE "status" NOT IN ('Done','Failed','Abandoned')`,
      );
      await testDatabase.pool.query(
        `UPDATE "tasks" SET "queue_claimed_at" = NULL, "launch_mode" = NULL WHERE "queue_claimed_at" IS NOT NULL OR "launch_mode" IS NOT NULL`,
      );
      await testDatabase.pool.query(
        `UPDATE "task_launch_intents" SET "state" = 'cancelled', "state_version" = "state_version" + 1, "lease_token" = NULL, "lease_expires_at" = NULL WHERE "state" IN ('queued','preparing','held')`,
      );

      const fx = await seedAutomaticAgentProject({
        edgeDrain: true,
        allowAgentAutoLaunch: true,
        maxInFlightAuto: 1,
      });
      const taskId = await seedArmedAgentTask({
        projectId: fx.projectId,
        userId: fx.userId,
        linkId: fx.linkId,
        title: "Replacement claim protection",
      });

      // Claim 1 (generation 1)
      const first = await claimNextPromotionInTx(db, "agent");

      expect(first.decision?.kind).toBe("c2");
      if (first.decision?.kind !== "c2") {
        throw new Error("Expected first C2 claim");
      }
      const staleGuard = first.decision.claimGuard;

      // Release claim 1, then acquire replacement claim 2 on the SAME taskId (generation 2)
      expect(await clearC2Claim(db, taskId, staleGuard)).toBe(true);
      const second = await claimNextPromotionInTx(db, "agent");

      expect(second.decision?.kind).toBe("c2");
      if (second.decision?.kind !== "c2") {
        throw new Error("Expected replacement C2 claim");
      }
      expect(second.decision.claimGuard.generation).toBeGreaterThan(
        staleGuard.generation,
      );

      // Delayed cleanup holding staleGuard (generation 1) MUST NOT clear claim 2!
      expect(await clearC2Claim(db, taskId, staleGuard)).toBe(false);
      const [afterStaleClear] = await db
        .select({
          queueClaimedAt: fullSchema.tasks.queueClaimedAt,
          queueClaimGeneration: fullSchema.tasks.queueClaimGeneration,
        })
        .from(fullSchema.tasks)
        .where(eq(fullSchema.tasks.id, taskId));

      expect(afterStaleClear.queueClaimedAt).not.toBeNull();
      expect(afterStaleClear.queueClaimGeneration).toBe(
        second.decision.claimGuard.generation,
      );

      // Simulate stale claim read by sweepStaleQueueClaims racing with replacement before clear
      const ancient = new Date(Date.now() - 20 * 60 * 1000);

      await db
        .update(fullSchema.tasks)
        .set({ queueClaimedAt: ancient })
        .where(eq(fullSchema.tasks.id, taskId));

      const secondGeneration = second.decision.claimGuard.generation;
      let replacedDuringSweep = false;
      const swept = await sweepStaleQueueClaims(db, new Date(), {
        beforeClearCandidate: async (candidateTaskId) => {
          if (candidateTaskId === taskId && !replacedDuringSweep) {
            replacedDuringSweep = true;
            await db
              .update(fullSchema.tasks)
              .set({
                queueClaimedAt: new Date(),
                queueClaimGeneration: secondGeneration + 1,
              })
              .where(eq(fullSchema.tasks.id, taskId));
          }
        },
      });

      expect(replacedDuringSweep).toBe(true);
      expect(swept).toBe(0);
      const [afterSweepRace] = await db
        .select({ queueClaimedAt: fullSchema.tasks.queueClaimedAt })
        .from(fullSchema.tasks)
        .where(eq(fullSchema.tasks.id, taskId));

      expect(afterSweepRace.queueClaimedAt).not.toBeNull();

      // Clean up C2 claim on taskId and bind an automatic agent Run through the real path,
      // then park it in NeedsInputIdle with resumeRequestedAt set.
      // It consumes the ONLY maxInFlightAuto=1 slot, yet MUST resume via C3 without deadlocking!
      await db
        .update(fullSchema.tasks)
        .set({ queueClaimedAt: null })
        .where(eq(fullSchema.tasks.id, taskId));
      const readClaim = async () => {
        const [task] = await db.select().from(fullSchema.tasks).where(eq(fullSchema.tasks.id, taskId));
        const activity = await db.select().from(fullSchema.taskActivity).where(eq(fullSchema.taskActivity.taskId, taskId));
        return { task, activity };
      };
      let replacement: Awaited<ReturnType<typeof readClaim>> | undefined;
      await promoteNextPending({
        db, pool: "agent",
        launchRun: async (id) => {
          expect(id).toBe(taskId);
          await db.update(fullSchema.tasks).set({ queueClaimedAt: ancient }).where(eq(fullSchema.tasks.id, taskId));
          expect(await sweepStaleQueueClaims(db, new Date())).toBe(1);
          const newer = await claimNextPromotionInTx(db, "agent");
          expect(newer.decision?.kind).toBe("c2");
          replacement = await readClaim();
          throw new MaisterError("PRECONDITION", "Late terminal refusal");
        },
      });
      expect(replacement?.task.queueClaimedAt).toBeInstanceOf(Date);
      expect(await readClaim()).toEqual(replacement);
      await db.update(fullSchema.tasks).set({ queueClaimedAt: null }).where(eq(fullSchema.tasks.id, taskId));
      const parkedRunId = await seedBoundAutomaticAgentRun(taskId);
      const started = await tryStartRun(parkedRunId, { db });

      expect(started.started).toBe(true);
      const { startAgentSession } = await import("@/lib/agents/launch");

      let notifyPromptReached!: () => void;
      const promptReached = new Promise<void>((resolve) => {
        notifyPromptReached = resolve;
      });
      let releasePrompt!: () => void;
      const holdPrompt = new Promise<void>((resolve) => {
        releasePrompt = resolve;
      });
      const stopHook = fakeHost.onCall("sendPrompt", async () => {
        notifyPromptReached();
        await holdPrompt;
      });
      const startPromise = startAgentSession(parkedRunId, { db }).catch(
        () => undefined,
      );

      try {
        await promptReached;

        await db
          .update(fullSchema.runs)
          .set({
            status: "NeedsInputIdle",
            resumeRequestedAt: new Date(Date.now() - 5_000),
          })
          .where(eq(fullSchema.runs.id, parkedRunId));
        await db.transaction(async (tx) => {
          await releaseAssignmentForRun(tx, parkedRunId, "checkpointed");
        });

        // Confirm project share is full (1/1)
        expect(await countLiveAutoFlowRuns(db, fx.projectId)).toBe(1);

        const resumed: string[] = [];
        const promo = await promoteNextPending({
          db,
          pool: "agent",
          startAgentRun: (id) => void resumed.push(id),
        });

        expect(promo.promotedRunId).toBe(parkedRunId);
        expect(await statusOf(parkedRunId)).toBe("Running");
      } finally {
        stopHook();
        releasePrompt();
        await startPromise;
      }
    } finally {
      if (prevAgentCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = prevAgentCap;
    }
  }, 120_000);

  it("prevents scheduler starvation past 100 blocked-host intents (queued/run_bound) and past 50 blocked/clarification/backoff C2 tasks while preserving >=3-failure give-up", async () => {
    const rollback = new Error("starvation-test-rollback");

    await expect(
      db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        const projectId = randomUUID();
        const userId = randomUUID();
        const flowId = randomUUID();
        const revisionId = randomUUID();
        const runnerId = `starve-runner-${randomUUID().slice(0, 8)}`;

        await tx.insert(fullSchema.users).values({
          id: userId,
          email: `${userId}@starvation.test`,
          role: "admin",
        });
        await tx.insert(fullSchema.projects).values({
          id: projectId,
          slug: `starve-${projectId.slice(0, 8)}`,
          name: "Starvation Test",
          repoPath: `/tmp/starve-${projectId}`,
          maisterYamlPath: `/tmp/starve-${projectId}/maister.yaml`,
          taskKey: `ST${projectId.slice(0, 6)}`.toUpperCase(),
          taskQueueSettings: { edgeDrain: true, maxInFlightAuto: 10 },
        });
        await tx.insert(fullSchema.platformAcpRunners).values(
          testPlatformRunnerRow(runnerId),
        );
        await tx.insert(fullSchema.flowRevisions).values({
          id: revisionId,
          flowRefId: `flow-${flowId}`,
          source: "local:/tmp/flow",
          versionLabel: "1.0.0",
          resolvedRevision: "a".repeat(40),
          manifestDigest: "b".repeat(64),
          manifest: { schemaVersion: 1, name: "Starve Flow", nodes: [] },
          schemaVersion: 1,
          installedPath: "/tmp/flow",
          packageStatus: "Installed",
        });
        await tx.insert(fullSchema.flows).values({
          id: flowId,
          projectId,
          flowRefId: `flow-${flowId}`,
          source: "local:/tmp/flow",
          version: "1.0.0",
          installedPath: "/tmp/flow",
          manifest: { schemaVersion: 1, name: "Starve Flow", nodes: [] },
          schemaVersion: 1,
          enabledRevisionId: revisionId,
          enablementState: "Enabled",
          trustStatus: "trusted",
        });

        // 1. Seed 105 older intents pinned to an unready local host (both queued and run_bound)
        //    plus 1 newer eligible intent on a healthy ready host -> acceptedInPool MUST return the healthy intent!
        await declareExecutionHostRegistryWriter(tx);
        const healthyHost =
          (await findActiveLocalHost(tx)) ?? (await seedLocalHost(tx));
        const unhealthyHostId = randomUUID();
        const [unhealthyHost] = await tx
          .insert(fullSchema.executionHosts)
          .values({
            id: unhealthyHostId,
            hostKey: `eh_${unhealthyHostId.replace(/-/g, "")}`,
            kind: "local_direct",
            displayName: "test unavailable host",
            transport: { kind: "local_direct", role: "secondary" },
            capabilities: {
              protocolVersion: 1,
              supervisorVersion: "test",
              adapters: [],
            },
            readiness: "unavailable",
            lastBootId: randomUUID(),
            lastSeenAt: new Date(),
          })
          .returning({ id: fullSchema.executionHosts.id });

        await tx
          .update(fullSchema.executionHosts)
          .set({ readiness: "ready", retiredAt: null })
          .where(eq(fullSchema.executionHosts.id, healthyHost.id));

        const sha = "a".repeat(64);
        const { provider: _provider, ...runnerSnap } =
          testRunnerSnapshot(runnerId);
        const baseSettings = {
          version: 2 as const,
          kind: "flow" as const,
          workspace: "worktree" as const,
          agentId: null,
          definitionSha256: null,
          flowId,
          flowRefId: `flow-${flowId}`,
          flowRevisionId: revisionId,
          packageInstallId: null,
          sessions: [
            {
              sessionName: "default",
              runnerId,
              runnerSnapshot: runnerSnap,
              runnerConfigDigest: sha,
            },
          ],
          baseBranch: "main",
          baseCommit: "b".repeat(40),
          targetBranch: "main",
          promotionMode: "pull_request" as const,
          autoPromote: false,
          deliveryPolicy: {
            strategy: "pull_request" as const,
            push: "never" as const,
            trigger: "manual" as const,
            targetBranch: "main",
          },
          executionPolicy: {
            preset: "supervised" as const,
            checks: "strict" as const,
            humanGate: "stop" as const,
            promotion: "manual" as const,
          },
          taskSettingsDigest: sha,
          resolutionToken: sha,
          capabilityResolutionDigest: sha,
          resolvedCapabilitySet: {
            flowRevisionId: revisionId,
            flowOrigin: "git" as const,
            capabilities: [],
            mcps: [],
          },
        };

        const blockedIntentIds: string[] = [];

        for (let i = 0; i < 105; i += 1) {
          const tId = randomUUID();
          const iId = randomUUID();
          const acceptedAt = new Date(Date.now() - (300_000 - i * 1_000));

          blockedIntentIds.push(iId);

          await tx.insert(fullSchema.tasks).values({
            id: tId,
            projectId,
            number: i + 1,
            title: `Blocked host intent ${i}`,
            prompt: "Blocked host prompt",
            flowId,
            priority: "urgent",
          });
          await tx.insert(fullSchema.taskLaunchIntents).values({
            id: iId,
            schemaVersion: 1,
            projectId,
            taskId: tId,
            principalKind: "session_user",
            principalId: userId,
            actorUserId: userId,
            launchSource: "web",
            operation: "launch",
            requestKey: `blocked-host-${i}-${iId}`,
            payloadDigest: sha,
            taskRevision: 0,
            inputRevision: 1,
            inputDigest: sha,
            inputSnapshot: {
              version: 2,
              projectId,
              taskId: tId,
              number: i + 1,
              title: `Blocked host intent ${i}`,
              prompt: "Blocked host prompt",
              statementRevision: 1,
              sourceVersion: null,
              target: "main",
              deliveryTarget: "main",
              clarifications: [],
            },
            settingsDigest: sha,
            settingsSnapshot: baseSettings,
            basis: { kind: "manual", userId },
            state: "queued",
            stateVersion: 1,
            reservationLane: "ordinary",
            effectiveExecutionHostId: unhealthyHost.id,
            executionHostProvenance: "projectDefault",
            executionHostEligibilityRevision: sha,
            dueAt: acceptedAt,
            acceptedAt,
          });
        }

        const healthyTaskId = randomUUID();
        const healthyIntentId = randomUUID();
        const now = new Date();

        await tx.insert(fullSchema.tasks).values({
          id: healthyTaskId,
          projectId,
          number: 200,
          title: "Healthy host intent",
          prompt: "Must not be starved by 105 offline-host intents",
          flowId,
          priority: "low",
        });
        await tx.insert(fullSchema.taskLaunchIntents).values({
          id: healthyIntentId,
          schemaVersion: 1,
          projectId,
          taskId: healthyTaskId,
          principalKind: "session_user",
          principalId: userId,
          actorUserId: userId,
          launchSource: "web",
          operation: "launch",
          requestKey: `healthy-host-${healthyIntentId}`,
          payloadDigest: sha,
          taskRevision: 0,
          inputRevision: 1,
          inputDigest: sha,
          inputSnapshot: {
            version: 2,
            projectId,
            taskId: healthyTaskId,
            number: 200,
            title: "Healthy host intent",
            prompt: "Must not be starved by 105 offline-host intents",
            statementRevision: 1,
            sourceVersion: null,
            target: "main",
            deliveryTarget: "main",
            clarifications: [],
          },
          settingsDigest: sha,
          settingsSnapshot: baseSettings,
          basis: { kind: "manual", userId },
          state: "queued",
          stateVersion: 1,
          reservationLane: "ordinary",
          effectiveExecutionHostId: healthyHost.id,
          executionHostProvenance: "projectDefault",
          executionHostEligibilityRevision: sha,
          dueAt: new Date(now.getTime() - 1_000),
          acceptedAt: now,
        });

        const readers = createPromotionCandidateReaders({
          tx,
          pool: "flow",
          fullHosts: [],
          reservedC2ByPool: { flow: 0, agent: 0 },
        });
        const visibleIntents = await readers.acceptedInPool({
          pool: "flow",
          live: 0,
          cap: 6,
        });

        const visibleIds = new Set(visibleIntents.map((r) => r.id));

        expect(visibleIds.has(healthyIntentId)).toBe(true);
        for (const blockedId of blockedIntentIds) {
          expect(visibleIds.has(blockedId)).toBe(false);
        }

        // 2. Seed 54 higher-priority C2 tasks blocked by open relations (18),
        //    open blocking clarifications (18), and 1-failure backoff (18), plus:
        //    - 1 lower-priority eligible C2 task (must NOT be starved past LIMIT 50!)
        //    - 1 task with 3 failures (must remain reachable for give-up!)
        const blockerTaskId = randomUUID();

        await tx.insert(fullSchema.tasks).values({
          id: blockerTaskId,
          projectId,
          number: 300,
          title: "Open blocker",
          prompt: "Blocks dependent tasks",
          status: "Backlog",
        });

        const armedAt = new Date(now.getTime() - 300_000);
        const qualValue = qualificationFixture();
        const seedQualifiedC2FlowTask = async (opts: {
          number: number;
          title: string;
          prompt: string;
          priority: "urgent" | "low";
          createdAt: Date;
          withBlockingClarification?: boolean;
        }) => {
          const taskId = randomUUID();
          const qualId = randomUUID();

          await tx.insert(fullSchema.tasks).values({
            id: taskId,
            projectId,
            number: opts.number,
            title: opts.title,
            prompt: opts.prompt,
            flowId,
            status: "Backlog",
            qualificationMode: "required",
            qualificationRevisionCounter: 1,
            priority: opts.priority,
            createdAt: opts.createdAt,
          });
          if (opts.withBlockingClarification) {
            await tx.insert(fullSchema.taskClarifications).values({
              id: randomUUID(),
              taskId,
              seq: 1,
              question: "Need clarification before launch",
              originKind: "user",
              requesterUserId: userId,
              recipientUserId: userId,
              reason: "Clarification needed",
              answerFormat: "text",
              reTriggerMode: "none",
              status: "open",
              blocking: true,
            });
          }
          const [currentTask] = await tx
            .select({ inputRevision: fullSchema.tasks.qualificationInputRevision })
            .from(fullSchema.tasks)
            .where(eq(fullSchema.tasks.id, taskId));
          const inputRevision = currentTask.inputRevision;

          await tx.insert(fullSchema.taskQualifications).values({
            id: qualId,
            projectId,
            taskId,
            revision: 1,
            policyVersion: 1,
            inputRevision,
            inputDigest: sha,
            requestKey: `starve-qual-${qualId}`,
            payloadDigest: sha,
            authorKind: "user",
            authorIdentity: `user:${userId}`,
            authorUserId: userId,
            evidenceTarget: "main",
            evidenceSha: "b".repeat(40),
            value: qualValue,
            routing: {
              schemaVersion: 2,
              targetKind: "flow",
              flowId,
              runnerId: null,
              baseBranch: null,
              enqueue: true,
              routeDigest: sha,
            },
            publicationState: "accepted",
            publishedAt: armedAt,
          });
          await tx
            .update(fullSchema.tasks)
            .set({
              currentQualificationId: qualId,
              currentQualificationRevision: 1,
              triageStatus: "triaged",
              launchMode: "auto",
              launchArmedAt: armedAt,
            })
            .where(eq(fullSchema.tasks.id, taskId));

          return {
            taskId,
            admissionSnapshot: {
              version: 1 as const,
              policyVersion: 1 as const,
              mode: "required" as const,
              inputRevision,
              qualificationId: qualId,
              qualificationRevision: 1,
              evidenceTarget: "main",
              evidenceSha: "b".repeat(40),
              parent: null,
            },
          };
        };

        for (let i = 0; i < 54; i += 1) {
          const seeded = await seedQualifiedC2FlowTask({
            number: 400 + i,
            title: `Blocked C2 #${i}`,
            prompt: "Blocked C2 candidate",
            priority: "urgent",
            createdAt: new Date(now.getTime() - (200_000 - i * 1_000)),
            withBlockingClarification: i >= 18 && i < 36,
          });

          if (i < 18) {
            await tx.insert(fullSchema.taskRelations).values({
              id: randomUUID(),
              projectId,
              fromTaskId: blockerTaskId,
              toTaskId: seeded.taskId,
              kind: "blocks",
              actorType: "system",
              actorId: null,
            });
          } else if (i >= 36) {
            await tx.insert(fullSchema.runs).values({
              id: randomUUID(),
              projectId,
              taskId: seeded.taskId,
              flowId,
              flowVersion: "1.0.0",
              runKind: "flow",
              status: "Failed",
              taskAdmissionSnapshot: seeded.admissionSnapshot,
              startedAt: new Date(now.getTime() - 20_000),
              endedAt: new Date(now.getTime() - 5_000),
            });
          }
        }

        const eligibleC2 = await seedQualifiedC2FlowTask({
          number: 500,
          title: "Eligible C2 behind 54 blocked tasks",
          prompt: "Must surface inside LIMIT 50",
          priority: "low",
          createdAt: now,
        });
        const eligibleC2Id = eligibleC2.taskId;

        const giveUpC2 = await seedQualifiedC2FlowTask({
          number: 501,
          title: "Exhausted 3-failure C2 task",
          prompt: "Must remain visible for give-up",
          priority: "low",
          createdAt: now,
        });
        const giveUpC2Id = giveUpC2.taskId;

        for (let attempt = 1; attempt <= 3; attempt += 1) {
          await tx.insert(fullSchema.runs).values({
            id: randomUUID(),
            projectId,
            taskId: giveUpC2Id,
            flowId,
            flowVersion: "1.0.0",
            runKind: "flow",
            status: "Failed",
            taskAdmissionSnapshot: giveUpC2.admissionSnapshot,
            startedAt: new Date(now.getTime() - (30_000 - attempt * 5_000)),
            endedAt: new Date(now.getTime() - (25_000 - attempt * 5_000)),
          });
        }

        const c2Rows = await loadC2CandidateRows(tx, "flow", {
          filterSchedulableCapacity: true,
          limit: 50,
        });
        const c2Ids = c2Rows
          .filter((r) => r.projectId === projectId)
          .map((r) => r.taskId);

        expect(c2Ids).toContain(eligibleC2Id);
        expect(c2Ids).toContain(giveUpC2Id);
        expect(c2Ids).toHaveLength(2);

        throw rollback;
      }),
    ).rejects.toBe(rollback);
  }, 60_000);
});
