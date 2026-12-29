// ADR-121 (T12, C1 source): the Pending-run promote is ordered by the criticality
// dictionary (weight DESC) then FIFO, replacing the blind started_at FIFO.

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";

import { desc, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { claimAgentMessage } from "@/lib/agents/turn-claim";
import { acceptAgentMessage } from "@/lib/agents/turns";
import * as fullSchema from "@/lib/db/schema";
import { mintPlacement, releaseAssignmentForRun } from "@/lib/execution-host";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { promoteNextPending } from "@/lib/scheduler";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { claimAgentIdleSlotInTx } from "@/lib/services/hitl/resume-slots";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = fullSchema as unknown as Record<string, any>;
const { runs } = schema;

let testDatabase: StartedPostgresTestDb;
let db: Db;
let seq = 0;

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "maister_priority_promote_test",
  });

  db = testDatabase.db as unknown as Db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

async function seedProject(): Promise<string> {
  const projectId = randomUUID();
  const slug = `pp-${projectId.slice(0, 8)}`;

  await db.insert(schema.projects).values({
    id: projectId,
    slug,
    name: `PP ${slug}`,
    repoPath: `/tmp/${slug}`,
    taskKey: `P${projectId.slice(0, 8)}`.toUpperCase(),
  });

  return projectId;
}

async function seedPendingRun(
  projectId: string,
  priority: string,
  startedAt: Date,
): Promise<string> {
  const taskId = randomUUID();
  const runId = randomUUID();

  seq += 1;
  await db.insert(schema.tasks).values({
    id: taskId,
    projectId,
    number: seq,
    title: "t",
    prompt: "p",
    priority,
    status: "InFlight",
  });
  await db.insert(schema.runs).values({
    id: runId,
    projectId,
    taskId,
    runKind: "flow",
    status: "Pending",
    flowVersion: "v1",
    flowRevision: "manual",
    startedAt,
  });

  return runId;
}

async function statusOf(runId: string): Promise<string> {
  const rows = await db
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  return rows[0].status;
}

describe("promoteNextPending priority ordering (ADR-121 C1)", () => {
  it("promotes the higher-criticality Pending run first", async () => {
    const projectId = await seedProject();
    // The 'normal' run is OLDER (would win a blind FIFO), but 'high' must preempt.
    const normalRun = await seedPendingRun(
      projectId,
      "normal",
      new Date(Date.now() - 60_000),
    );
    const highRun = await seedPendingRun(projectId, "high", new Date());

    const promoted: string[] = [];
    const res = await promoteNextPending({
      db,
      runFlow: (id) => void promoted.push(id),
    });

    expect(res.promotedRunId).toBe(highRun);
    expect(promoted).toEqual([highRun]);
    expect(await statusOf(highRun)).toBe("Running");
    expect(await statusOf(normalRun)).toBe("Pending");
  });

  it("breaks equal-criticality ties by FIFO (oldest started_at first)", async () => {
    const projectId = await seedProject();
    const older = await seedPendingRun(
      projectId,
      "normal",
      new Date(Date.now() - 120_000),
    );
    const newer = await seedPendingRun(projectId, "normal", new Date());

    const res = await promoteNextPending({ db, runFlow: () => {} });

    expect(res.promotedRunId).toBe(older);
    expect(await statusOf(newer)).toBe("Pending");
  });

  // The dispatch is fire-and-forget by design — a freed slot must not block on
  // a paid turn — so nothing awaits what the callback hands back, and an
  // unattended rejection escapes as a process-level unhandled rejection that in
  // a Next.js server can take the process down. `runFlow` rejects for ordinary
  // reasons (a task row deleted under the promoted run, a PRECONDITION, a
  // transport blip). One catch here covers every call site; an override cannot
  // be trusted to remember its own, and three of them did not.
  it("catches a rejecting dispatch instead of leaking an unhandled rejection", async () => {
    const projectId = await seedProject();

    await seedPendingRun(projectId, "normal", new Date());

    const dispatched: string[] = [];
    const unhandled: unknown[] = [];
    const capture = (reason: unknown) => {
      unhandled.push(reason);
    };

    process.on("unhandledRejection", capture);

    try {
      const res = await promoteNextPending({
        db,
        runFlow: (id) => {
          dispatched.push(id);

          return Promise.reject(new Error(`task not found for run ${id}`));
        },
      });

      // Earlier cases in this file leave their losers Pending, so WHICH row
      // wins is not this case's subject — only that a dispatch fired at all.
      expect(res.promotedRunId).not.toBeNull();
      expect(dispatched).toHaveLength(1);

      // Let the discarded dispatch settle and give Node a turn to deliver
      // `unhandledRejection` for it if nothing attached a handler.
      await new Promise((resolve) => setTimeout(resolve, 10));

      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", capture);
    }
  });

  it("IT-DTA-12: filters saturated attachments before bounded limits, prioritizes C3 before C1, rolls back full-host savepoints cleanly, and gates released resumes without starving live turns", async () => {
    const prevAgentCap = process.env.MAISTER_MAX_CONCURRENT_AGENTS;
    const prevSelectedKey = process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY;
    const prevSupUrl = process.env.MAISTER_SUPERVISOR_URL;
    const prevSelectedCap =
      process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS;
    process.env.MAISTER_MAX_CONCURRENT_AGENTS = "6";

    try {
      const projectId = await seedProject();
      const seededHost = await seedLocalHost(testDatabase.db);
      const [localHost] = await db
        .select()
        .from(fullSchema.executionHosts)
        .where(eq(fullSchema.executionHosts.id, seededHost.id));

      expect(localHost).toBeTruthy();
      const agentA = `dta12-pkg:agent-a-${projectId.slice(0, 6)}`;
      const agentB = `dta12-pkg:agent-b-${projectId.slice(0, 6)}`;
      const linkA = randomUUID();
      const linkB = randomUUID();

      await db.insert(fullSchema.agents).values([
        {
          id: agentA,
          packageName: "dta12-pkg",
          versionLabel: "v1",
          origin: "authored",
          name: "Agent A",
          description: "Saturated attachment",
          workspace: "none",
          mode: "session",
          triggers: ["manual"],
          riskTier: "read_only",
          sourcePath: "/tmp/dta12-a.md",
          enabled: true,
        },
        {
          id: agentB,
          packageName: "dta12-pkg",
          versionLabel: "v1",
          origin: "authored",
          name: "Agent B",
          description: "Eligible peer attachment",
          workspace: "none",
          mode: "session",
          triggers: ["manual"],
          riskTier: "read_only",
          sourcePath: "/tmp/dta12-b.md",
          enabled: true,
        },
      ]);
      await db.insert(fullSchema.agentProjectLinks).values([
        {
          id: linkA,
          agentId: agentA,
          projectId,
          enabled: true,
          taskParticipation: "manual",
          maxConcurrentRuns: 1,
        },
        {
          id: linkB,
          agentId: agentB,
          projectId,
          enabled: true,
          taskParticipation: "manual",
          maxConcurrentRuns: 2,
        },
      ]);

      // 1. Saturate agentA (1/1 Running) and stack 105 URGENT Pending runs ahead of 1 normal Pending run on agentB.
      const runningA = randomUUID();
      await db.insert(fullSchema.runs).values({
        id: runningA,
        projectId,
        runKind: "agent",
        agentId: agentA,
        sourceAgentId: agentA,
        agentLinkId: linkA,
        agentKind: "code_delivery",
        agentWorkspace: "none",
        status: "Running",
        flowVersion: "agent",
        flowRevision: "manual",
        launchedAt: new Date(Date.now() - 120_000),
        activitySortAt: new Date(Date.now() - 120_000),
        activityTimestampProvenance: "launch",
      });

      const saturatedTaskRows: Array<typeof fullSchema.tasks.$inferInsert> = [];
      const saturatedRunRows: Array<typeof fullSchema.runs.$inferInsert> = [];
      const baseTime = Date.now() - 110_000;
      for (let i = 0; i < 105; i += 1) {
        seq += 1;
        const tId = randomUUID();
        saturatedTaskRows.push({
          id: tId,
          projectId,
          number: seq,
          title: `Saturated urgent ${i}`,
          prompt: "blocked behind agentA cap",
          priority: "urgent",
          status: "InFlight",
        });
        saturatedRunRows.push({
          id: randomUUID(),
          projectId,
          taskId: tId,
          runKind: "agent",
          agentId: agentA,
          sourceAgentId: agentA,
          agentLinkId: linkA,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          status: "Pending",
          flowVersion: "agent",
          flowRevision: "manual",
          startedAt: new Date(baseTime + i * 10),
          launchedAt: new Date(baseTime + i * 10),
          activitySortAt: new Date(baseTime + i * 10),
          activityTimestampProvenance: "launch",
        });
      }
      await db.insert(fullSchema.tasks).values(saturatedTaskRows);
      await db.insert(fullSchema.runs).values(saturatedRunRows);

      // Seed 1 normal Pending run (C1) AND 1 normal NeedsInputIdle run (C3) on agentB.
      seq += 1;
      const taskB1 = randomUUID();
      const runBC1 = randomUUID();
      seq += 1;
      const taskB2 = randomUUID();
      const runBC3 = randomUUID();
      await db.insert(fullSchema.tasks).values([
        {
          id: taskB1,
          projectId,
          number: seq - 1,
          title: "Peer B C1",
          prompt: "pending peer B",
          priority: "normal",
          status: "InFlight",
        },
        {
          id: taskB2,
          projectId,
          number: seq,
          title: "Peer B C3",
          prompt: "idle resume peer B",
          priority: "normal",
          status: "InFlight",
        },
      ]);
      await db.insert(fullSchema.runs).values([
        {
          id: runBC1,
          projectId,
          taskId: taskB1,
          runKind: "agent",
          agentId: agentB,
          sourceAgentId: agentB,
          agentLinkId: linkB,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          status: "Pending",
          flowVersion: "agent",
          flowRevision: "manual",
          startedAt: new Date(Date.now() - 60_000),
          launchedAt: new Date(Date.now() - 60_000),
          activitySortAt: new Date(Date.now() - 60_000),
          activityTimestampProvenance: "launch",
        },
        {
          id: runBC3,
          projectId,
          taskId: taskB2,
          runKind: "agent",
          agentId: agentB,
          sourceAgentId: agentB,
          agentLinkId: linkB,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          status: "NeedsInputIdle",
          resumeRequestedAt: new Date(Date.now() - 10_000),
          flowVersion: "agent",
          flowRevision: "manual",
          startedAt: new Date(Date.now() - 10_000),
          launchedAt: new Date(Date.now() - 10_000),
          activitySortAt: new Date(Date.now() - 10_000),
          activityTimestampProvenance: "launch",
        },
      ]);
      await db.transaction(async (tx) => {
        await mintPlacement(tx, {
          runId: runBC3,
          reason: "launch",
          host: localHost,
        });
        await releaseAssignmentForRun(tx, runBC3, "checkpointed");
      });

      // Promotion #1 must skip all 105 urgent saturated agentA rows AND promote C3 (runBC3) before C1 (runBC1)!
      const started: string[] = [];
      const firstPromo = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: (id) => void started.push(id),
      });
      expect(firstPromo.promotedRunId).toBe(runBC3);
      expect(await statusOf(runBC3)).toBe("Running");
      expect(await statusOf(runBC1)).toBe("Pending");

      // Promotion #2 fills agentB's 2nd slot with runBC1 (C1), still skipping saturated agentA.
      const secondPromo = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: (id) => void started.push(id),
      });
      expect(secondPromo.promotedRunId).toBe(runBC1);
      expect(await statusOf(runBC1)).toBe("Running");

      // 2. Released claimants obey pause, attachment cap, and C3 priority while live Running turns keep their slot.
      //    Create a live Running persistent run on agentA (so agentA is at 2/1 > limit 1) + a NeedsInputIdle persistent run on agentA.
      const livePersistentA = randomUUID();
      const idlePersistentA = randomUUID();
      await db.insert(fullSchema.runs).values([
        {
          id: livePersistentA,
          projectId,
          runKind: "agent",
          agentId: agentA,
          sourceAgentId: agentA,
          agentLinkId: linkA,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          persistent: true,
          addressableKey: `live-${livePersistentA.slice(0, 8)}`,
          status: "Running",
          flowVersion: "agent",
          flowRevision: "manual",
          launchedAt: new Date(),
          activitySortAt: new Date(),
          activityTimestampProvenance: "launch",
        },
        {
          id: idlePersistentA,
          projectId,
          runKind: "agent",
          agentId: agentA,
          sourceAgentId: agentA,
          agentLinkId: linkA,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          persistent: true,
          addressableKey: `idle-${idlePersistentA.slice(0, 8)}`,
          status: "NeedsInputIdle",
          flowVersion: "agent",
          flowRevision: "manual",
          launchedAt: new Date(),
          activitySortAt: new Date(),
          activityTimestampProvenance: "launch",
        },
      ]);
      await db.transaction(async (tx) => {
        const activeAssign = await mintPlacement(tx, {
          runId: livePersistentA,
          reason: "launch",
          host: localHost,
        });
        const sessionId = randomUUID();
        await tx.insert(fullSchema.runSessions).values([
          {
            id: sessionId,
            runId: livePersistentA,
            sessionName: "default",
            runnerId: null,
            capabilityAgent: "claude",
            executionAssignmentId: activeAssign.id,
            hostSessionId: `hs-${livePersistentA.slice(0, 8)}`,
          },
          {
            id: randomUUID(),
            runId: idlePersistentA,
            sessionName: "default",
            runnerId: null,
            capabilityAgent: "claude",
          },
        ]);
        await tx.insert(fullSchema.runSessionIncarnations).values({
          id: randomUUID(),
          runSessionId: sessionId,
          runId: livePersistentA,
          executionAssignmentId: activeAssign.id,
          assignmentEpoch: activeAssign.epoch,
          executionHostId: localHost.id,
          hostSessionId: `hs-${livePersistentA.slice(0, 8)}`,
          origin: "native",
          state: "active",
        });
        await mintPlacement(tx, {
          runId: idlePersistentA,
          reason: "launch",
          host: localHost,
        });
        await releaseAssignmentForRun(tx, idlePersistentA, "checkpointed");
      });

      const liveTurn = await acceptAgentMessage(
        db,
        livePersistentA,
        "keep live slot even while linkA is over cap",
      );
      const liveClaim = await claimAgentMessage(db, liveTurn.id, localHost);
      expect(liveClaim.kind).toBe("claimed");

      const idleTurn = await acceptAgentMessage(
        db,
        idlePersistentA,
        "blocked while linkA is saturated",
      );
      const idleClaim = await claimAgentMessage(db, idleTurn.id, localHost);
      expect(idleClaim.kind).toBe("queued");
      expect(await statusOf(idlePersistentA)).toBe("NeedsInputIdle");

      // 3. Paused task & C3 priority gating on claimAgentIdleSlotInTx (free slot on agentB after finishing runBC1).
      await db
        .update(fullSchema.runs)
        .set({ status: "Done", endedAt: new Date() })
        .where(eq(fullSchema.runs.id, runBC1));
      // agentB now has 1/2 slots used (runBC3 Running -> 1 free slot left on agentB!).
      seq += 1;
      const pausedTaskId = randomUUID();
      const pausedIdleRun = randomUUID();
      seq += 1;
      const urgentWaitTaskId = randomUUID();
      const urgentIdleRun = randomUUID();
      seq += 1;
      const normalIdleTaskId = randomUUID();
      const normalIdleRun = randomUUID();
      await db.insert(fullSchema.tasks).values([
        {
          id: pausedTaskId,
          projectId,
          number: seq - 2,
          title: "Paused idle task",
          prompt: "paused",
          priority: "urgent",
          queuePaused: true,
          status: "InFlight",
        },
        {
          id: urgentWaitTaskId,
          projectId,
          number: seq - 1,
          title: "Urgent C3 waiter",
          prompt: "urgent waiter",
          priority: "urgent",
          queuePaused: false,
          status: "InFlight",
        },
        {
          id: normalIdleTaskId,
          projectId,
          number: seq,
          title: "Normal idle claimant",
          prompt: "normal claimant",
          priority: "normal",
          queuePaused: false,
          status: "InFlight",
        },
      ]);
      await db.insert(fullSchema.runs).values([
        {
          id: pausedIdleRun,
          projectId,
          taskId: pausedTaskId,
          runKind: "agent",
          agentId: agentB,
          sourceAgentId: agentB,
          agentLinkId: linkB,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          status: "NeedsInputIdle",
          flowVersion: "agent",
          flowRevision: "manual",
          launchedAt: new Date(),
          activitySortAt: new Date(),
          activityTimestampProvenance: "launch",
        },
        {
          id: urgentIdleRun,
          projectId,
          taskId: urgentWaitTaskId,
          runKind: "agent",
          agentId: agentB,
          sourceAgentId: agentB,
          agentLinkId: linkB,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          status: "NeedsInputIdle",
          resumeRequestedAt: new Date(Date.now() - 5_000),
          flowVersion: "agent",
          flowRevision: "manual",
          launchedAt: new Date(),
          activitySortAt: new Date(),
          activityTimestampProvenance: "launch",
        },
        {
          id: normalIdleRun,
          projectId,
          taskId: normalIdleTaskId,
          runKind: "agent",
          agentId: agentB,
          sourceAgentId: agentB,
          agentLinkId: linkB,
          agentKind: "code_delivery",
          agentWorkspace: "none",
          status: "NeedsInputIdle",
          flowVersion: "agent",
          flowRevision: "manual",
          launchedAt: new Date(),
          activitySortAt: new Date(),
          activityTimestampProvenance: "launch",
        },
      ]);
      await db.transaction(async (tx) => {
        for (const rId of [pausedIdleRun, urgentIdleRun, normalIdleRun]) {
          await mintPlacement(tx, { runId: rId, reason: "launch", host: localHost });
          await releaseAssignmentForRun(tx, rId, "checkpointed");
        }
      });

      // Paused task cannot jump C3 via claimAgentIdleSlotInTx!
      const pausedOutcome = await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        return claimAgentIdleSlotInTx(tx, {
          runId: pausedIdleRun,
          placementHost: localHost,
        });
      });
      expect(pausedOutcome).toEqual({ outcome: "queued" });
      expect(await statusOf(pausedIdleRun)).toBe("NeedsInputIdle");

      // Normal idle claimant yields the last slot on agentB to the higher-priority urgent C3 waiter!
      const normalOutcome = await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        return claimAgentIdleSlotInTx(tx, {
          runId: normalIdleRun,
          placementHost: localHost,
        });
      });
      expect(normalOutcome).toEqual({ outcome: "queued" });
      expect(await statusOf(normalIdleRun)).toBe("NeedsInputIdle");

      // 4. Full-host savepoint rollback leaves zero consumed epoch & allows an eligible peer to progress.
      //    Configure localHost with maxConcurrentRuns=1 and occupy its 1 slot with runBC3.
      const [localHostRow] = await db
        .select()
        .from(fullSchema.executionHosts)
        .where(eq(fullSchema.executionHosts.id, localHost.id));

      await db
        .update(fullSchema.executionHosts)
        .set({
          capabilities: {
            ...(localHostRow?.capabilities ?? {}),
            workspaceProtocol: ["v1"],
          },
          readiness: "ready",
        })
        .where(eq(fullSchema.executionHosts.id, localHost.id));
      process.env.MAISTER_SELECTED_EXECUTION_HOST_KEY = localHost.hostKey;
      process.env.MAISTER_SUPERVISOR_URL = "http://127.0.0.1:49998";
      process.env.MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS = "1";

      await db.transaction(async (tx) => {
        await mintPlacement(tx, {
          runId: runBC3,
          reason: "resume",
          host: localHost,
        });
        expect(await reserveRunHostCapacity(tx, runBC3)).toBeNull();
      });

      // Add a peer Pending run on agentB with NO assignment on the full host (can still run!).
      seq += 1;
      const freePeerTaskId = randomUUID();
      const freePeerRunId = randomUUID();
      await db.insert(fullSchema.tasks).values({
        id: freePeerTaskId,
        projectId,
        number: seq,
        title: "Free peer",
        prompt: "not pinned to full host",
        priority: "low",
        status: "InFlight",
      });
      await db.insert(fullSchema.runs).values({
        id: freePeerRunId,
        projectId,
        taskId: freePeerTaskId,
        runKind: "agent",
        agentId: agentB,
        sourceAgentId: agentB,
        agentLinkId: linkB,
        agentKind: "code_delivery",
        agentWorkspace: "none",
        status: "Pending",
        flowVersion: "agent",
        flowRevision: "manual",
        startedAt: new Date(),
        launchedAt: new Date(),
        activitySortAt: new Date(),
        activityTimestampProvenance: "launch",
      });

      const [urgentEpochBefore] = await db
        .select({ epoch: fullSchema.executionAssignments.epoch })
        .from(fullSchema.executionAssignments)
        .where(eq(fullSchema.executionAssignments.runId, urgentIdleRun))
        .orderBy(desc(fullSchema.executionAssignments.epoch))
        .limit(1);

      const promoWithFullHost = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: (id) => void started.push(id),
      });
      expect(promoWithFullHost.promotedRunId).toBe(freePeerRunId);
      expect(await statusOf(freePeerRunId)).toBe("Running");
      expect(await statusOf(urgentIdleRun)).toBe("NeedsInputIdle");

      const [urgentEpochAfter] = await db
        .select({ epoch: fullSchema.executionAssignments.epoch })
        .from(fullSchema.executionAssignments)
        .where(eq(fullSchema.executionAssignments.runId, urgentIdleRun))
        .orderBy(desc(fullSchema.executionAssignments.epoch))
        .limit(1);
      // Zero burned epoch on the full-host candidate!
      expect(urgentEpochAfter.epoch).toBe(urgentEpochBefore.epoch);
    } finally {
      if (prevAgentCap === undefined)
        delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
      else process.env.MAISTER_MAX_CONCURRENT_AGENTS = prevAgentCap;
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
  });
});
