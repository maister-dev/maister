// ADR-121 (T12, C1 source): the Pending-run promote is ordered by the criticality
// dictionary (weight DESC) then FIFO, replacing the blind started_at FIFO.

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  captureConversationProfile,
  requireConversationReadiness,
} from "@/lib/agent-conversations/profile";
import { insertPrivateTurn } from "@/lib/agent-conversations/store";
import { idleAgentContinuationReadySql } from "@/lib/agents/continuation-worker";
import { claimAgentMessage } from "@/lib/agents/turn-claim";
import { acceptAgentMessage } from "@/lib/agents/turns";
import * as fullSchema from "@/lib/db/schema";
import { mintPlacement, releaseAssignmentForRun } from "@/lib/execution-host";
import {
  declareExecutionHostRegistryWriter,
  insertLocalHost,
} from "@/lib/execution-host/hosts";
import {
  readFullyReservedHosts,
  reserveRunHostCapacity,
} from "@/lib/execution-host/host-capacity";
import { promoteNextPending, tryStartRun } from "@/lib/scheduler";
import { checkReleasedAgentResumeGate } from "@/lib/scheduler/agent-resume-gate";
import { countAttachmentSlotUsage } from "@/lib/scheduler/attachment-capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { createPromotionCandidateReaders } from "@/lib/scheduler/promotion-candidates";
import { startAllocatedRun } from "@/lib/scheduler/start-allocated-run";
import { claimAgentIdleSlotInTx } from "@/lib/services/hitl/resume-slots";
import {
  automaticSelectorAdmissionSnapshot,
  seedAcceptedAutomaticQualification,
} from "@/test-support/automatic-qualification";
import {
  conversationDiagnostics,
  seedConversationAdmission,
} from "@/test-support/conversation-admission";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { raceBehindLock } from "@/test-support/fault-barriers";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  commitConversationWrite,
  writePair,
} from "@/test-support/project-agent-conversation";
import { completeConversationWorkspace } from "@/test-support/project-agent-conversation-host";
import { mkdtempReal } from "@/test-support/worktree-test-root";

import {
  seedAutomaticAgentProject,
  seedPendingRun as seedPendingRunRow,
  seedProject as seedProjectRow,
  statusOf as statusOfRow,
} from "./helpers/scheduler-promote-fixtures";

let template: PostgresTestDbTemplate;
let testDatabase: StartedPostgresTestDb;
let db: Db;
let tempRoot: string;
const oldWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
let seq = 1000;

beforeAll(async () => {
  tempRoot = await mkdtempReal("priority-promote-");
  process.env.MAISTER_WORKTREES_ROOT = path.join(tempRoot, "worktrees");
  template = await startMainPostgresTestDbTemplate({
    databaseName: "maister_priority_promote_test",
  });
  testDatabase = await template.createDatabase();
  db = testDatabase.db as unknown as Db;
}, 180_000);

afterAll(async () => {
  if (oldWorktreesRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = oldWorktreesRoot;
  await testDatabase?.stop();
  await template?.stop();
  if (tempRoot) await rm(tempRoot, { recursive: true, force: true });
});

const seedProject = () => seedProjectRow(db);
const seedPendingRun = (
  projectId: string,
  priority: "low" | "normal" | "high" | "urgent",
  startedAt: Date,
) => seedPendingRunRow(db, projectId, priority, startedAt);
const statusOf = (runId: string, client: Db = db) => statusOfRow(client, runId);

describe("promoteNextPending priority ordering (ADR-121 C1)", () => {
  it("filters a draining direct supervisor before the limit and retains an owned slot", async () => {
    const projectId = await seedProject();
    const urgent = await seedPendingRun(projectId, "high", new Date());
    const peer = await seedPendingRun(projectId, "normal", new Date());
    const rollback = new Error("restore placements");

    try {
      await expect(db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        const supervisor = async (role?: "secondary") => {
          const local = await seedLocalHost(tx);
          const [host] = await tx.update(fullSchema.executionHosts)
            .set({ transport: { kind: "local_direct", role }, capabilities: {
              protocolVersion: 1, supervisorVersion: "test", adapters: [], workspaceProtocol: ["v1"],
            } })
            .where(eq(fullSchema.executionHosts.id, local.id)).returning();

          return host;
        };
        const other = await supervisor("secondary");
        const host = await supervisor();

        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
        vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:49998");
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_DRAIN", "1");
        vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([
          { url: "http://127.0.0.1:49999", hostKey: other.hostKey, displayName: "Peer", maxConcurrentRuns: 1 },
        ]));
        await mintPlacement(tx, { runId: urgent, reason: "launch", host });
        await mintPlacement(tx, { runId: peer, reason: "launch", host: other });
        const first = async () => {
          const readers = createPromotionCandidateReaders({
            tx, pool: "flow", fullHosts: await readFullyReservedHosts(tx),
            reservedC2ByPool: { agent: 0, flow: 0 },
          });

          return (await readers.readContinuations("flow", 1))[0]?.ref;
        };

        expect(await first()).toMatchObject({ runId: peer });
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_DRAIN", "0");
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
        expect(await reserveRunHostCapacity(tx, urgent)).toBeNull();
        vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_DRAIN", "1");
        expect(await first()).toMatchObject({ runId: urgent });
        throw rollback;
      })).rejects.toBe(rollback);
    } finally {
      vi.unstubAllEnvs();
      await db.update(fullSchema.runs).set({ status: "Done" }).where(inArray(fullSchema.runs.id, [urgent, peer]));
    }
  });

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


  async function seedAgentPair(db: Db, projectId: string) {
    const seededHost = await seedLocalHost(db);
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

    return { localHost, projectId, agentA, agentB, linkA, linkB };
  }

  type AgentPair = Awaited<ReturnType<typeof seedAgentPair>>;

  // Each scenario competes only with its own fixtures, even if an assertion fails.
  async function withAgentQueue(check: (tx: Db, pair: AgentPair) => Promise<void>): Promise<void> {
    const projectId = await seedProject();
    const rollback = new Error("Discard agent queue fixtures");
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "6");
    try {
      await db.transaction(async (tx) => {
        await check(tx, await seedAgentPair(tx, projectId));
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      vi.unstubAllEnvs();
    }
  }

  async function saturateAttachment(db: Db, { projectId, agentA, linkA }: AgentPair): Promise<void> {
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

  }

  async function seedPeerCandidates(db: Db, { projectId, agentB, linkB, localHost }: AgentPair) {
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

    return { runBC1, runBC3, taskB1, taskB2 };
  }

  async function seedPersistentTurns(db: Db, { projectId, agentA, linkA, localHost }: AgentPair) {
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

    return { livePersistentA, idlePersistentA };
  }

  async function seedIdlePeers(
    db: Db, { projectId, agentB, linkB, localHost }: AgentPair, urgentHost = localHost,
  ) {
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
        await mintPlacement(tx, { runId: rId, reason: "launch", host: rId === urgentIdleRun ? urgentHost : localHost });
        await releaseAssignmentForRun(tx, rId, "checkpointed");
      }
    });

    return { pausedIdleRun, urgentIdleRun, normalIdleRun, urgentWaitTaskId };
  }

  it("IT-DTA-12: filters 105 saturated urgent Runs before LIMIT, then promotes equal-priority C3 before C1", async () => {
    await withAgentQueue(async (db, pair) => {
      const { projectId, agentA, linkA } = pair;
      await saturateAttachment(db, pair);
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

      const { runBC1, runBC3 } = await seedPeerCandidates(db, pair);
      // Promotion #1 must skip all 105 urgent saturated agentA rows AND promote C3 (runBC3) before C1 (runBC1)!
      const started: string[] = [];
      const firstPromo = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: (id) => void started.push(id),
      });
      expect(firstPromo.promotedRunId).toBe(runBC3);
      expect(await statusOf(runBC3, db)).toBe("Running");
      expect(await statusOf(runBC1, db)).toBe("Pending");

      // Promotion #2 fills agentB's 2nd slot with runBC1 (C1), still skipping saturated agentA.
      const secondPromo = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: (id) => void started.push(id),
      });
      expect(secondPromo.promotedRunId).toBe(runBC1);
      expect(await statusOf(runBC1, db)).toBe("Running");

    });
  });

  it("keeps a live turn on its occupied slot while a released turn on the saturated link queues", async () => {
    await withAgentQueue(async (db, pair) => {
      const { localHost } = pair;
      await saturateAttachment(db, pair);
      const { livePersistentA, idlePersistentA } = await seedPersistentTurns(db, pair);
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
      expect(await statusOf(idlePersistentA, db)).toBe("NeedsInputIdle");

    });
  });

  it("filters answered permissions by attachment capacity before the one-row read", async () => {
    await withAgentQueue(async (tx, pair) => {
      const { linkA } = pair;
      const { idlePersistentA } = await seedPersistentTurns(tx, pair);
      const { normalIdleRun } = await seedIdlePeers(tx, pair);
      const ids = [idlePersistentA, normalIdleRun];
      await tx.update(fullSchema.runs).set({ resumeRequestedAt: null }).where(inArray(fullSchema.runs.id, ids));
      await tx.insert(fullSchema.hitlRequests).values(ids.map((runId) => ({
        id: randomUUID(), runId, stepId: "agent", kind: "permission" as const, prompt: "Allow the tool?",
        schema: { agentPrompt: { commandId: randomUUID(), turnId: randomUUID() } },
        respondedAt: new Date(), response: { optionId: "allow" },
      })));
      const permissionHead = () => tx.select({ id: fullSchema.runs.id }).from(fullSchema.runs)
        .where(and(inArray(fullSchema.runs.id, ids), idleAgentContinuationReadySql(tx)))
        .orderBy(sql`CASE WHEN ${fullSchema.runs.id} = ${idlePersistentA} THEN 0 ELSE 1 END`).limit(1);
      expect(await permissionHead()).toEqual([{ id: normalIdleRun }]);
      await tx.update(fullSchema.agentProjectLinks).set({ maxConcurrentRuns: null })
        .where(eq(fullSchema.agentProjectLinks.id, linkA));
      expect(await permissionHead()).toEqual([{ id: idlePersistentA }]);

    });
  });

  it.each(["urgent", "normal"] as const)("queues a paused wake and yields the last attachment slot to an older %s C3", async (priority) => {
    await withAgentQueue(async (db, pair) => {
      const { localHost, linkB } = pair;
      await db.update(fullSchema.agentProjectLinks).set({ maxConcurrentRuns: 1 })
        .where(eq(fullSchema.agentProjectLinks.id, linkB));
      const { pausedIdleRun, normalIdleRun, urgentWaitTaskId } = await seedIdlePeers(db, pair);
      await db.update(fullSchema.tasks).set({ priority }).where(eq(fullSchema.tasks.id, urgentWaitTaskId));
      const pausedOutcome = await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        return claimAgentIdleSlotInTx(tx, {
          runId: pausedIdleRun,
          placementHost: localHost,
        });
      });
      expect(pausedOutcome).toEqual({ outcome: "queued" });
      expect(await statusOf(pausedIdleRun, db)).toBe("NeedsInputIdle");
      const normalOutcome = await db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        return claimAgentIdleSlotInTx(tx, {
          runId: normalIdleRun,
          placementHost: localHost,
        });
      });
      expect(normalOutcome).toEqual({ outcome: "queued" });
      expect(await statusOf(normalIdleRun, db)).toBe("NeedsInputIdle");

    });
  });

  async function configureOneSlotHost(tx: Db, host: AgentPair["localHost"]): Promise<void> {
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:49998");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    await tx.update(fullSchema.executionHosts).set({
      capabilities: { ...host.capabilities, workspaceProtocol: [1] }, readiness: "ready",
    }).where(eq(fullSchema.executionHosts.id, host.id));
  }

  it.each([
    [1, "same", "queued"], [2, "same", "queued"],
    [1, "different", "queued"], [2, "different", "claimed"],
  ] as const)("ranks an urgent C3 before a new wake with %i agent slots on %s hosts", async (cap, hosts, expected) => {
    await withAgentQueue(async (tx, pair) => {
      await configureOneSlotHost(tx, pair.localHost);
      vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", String(cap));
      const urgentHost = hosts === "same" ? pair.localHost : await insertLocalHost(tx, {
        hostKey: `eh_${randomUUID().replaceAll("-", "")}`, bootId: randomUUID(), role: "secondary",
        capabilities: { protocolVersion: 1, supervisorVersion: "test", adapters: [], workspaceProtocol: [1] },
      });
      if (hosts === "different") vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([{
        hostKey: urgentHost.hostKey, url: "http://127.0.0.1:49999", displayName: "Urgent peer", maxConcurrentRuns: 1,
      }]));
      const { normalIdleRun, urgentIdleRun } = await seedIdlePeers(tx, pair, urgentHost);
      await takeSchedulerLock(tx);
      const normal = await claimAgentIdleSlotInTx(tx, { runId: normalIdleRun, placementHost: pair.localHost });
      const urgent = await claimAgentIdleSlotInTx(tx, { runId: urgentIdleRun, placementHost: urgentHost });
      expect([normal.outcome, urgent.outcome]).toEqual([expected, "claimed"]);
      expect(await statusOf(normalIdleRun, tx)).toBe(expected === "claimed" ? "Running" : "NeedsInputIdle");
      expect(await statusOf(urgentIdleRun, tx)).toBe("Running");
      expect((await readFullyReservedHosts(tx)).sort()).toEqual(
        expected === "claimed" ? [pair.localHost.id, urgentHost.id].sort() : [urgentHost.id],
      );
    });
  });

  it("keeps a persistent message queued behind an urgent C3 on the only shared host slot", async () => {
    await withAgentQueue(async (tx, pair) => {
      await configureOneSlotHost(tx, pair.localHost);
      await tx.update(fullSchema.agentProjectLinks).set({ maxConcurrentRuns: 2 })
        .where(eq(fullSchema.agentProjectLinks.id, pair.linkA));
      const { idlePersistentA } = await seedPersistentTurns(tx, pair);
      const { urgentIdleRun } = await seedIdlePeers(tx, pair);
      const message = await acceptAgentMessage(tx, idlePersistentA, "Wake up");
      expect(await claimAgentMessage(tx, message.id, pair.localHost)).toMatchObject({ kind: "queued", reason: "capacity" });
      expect(await statusOf(idlePersistentA, tx)).toBe("NeedsInputIdle");
      expect((await claimNextPromotionInTx(tx, "agent")).decision).toMatchObject({ kind: "run", id: urgentIdleRun });
    });
  });

  it("yields a direct idle claim to an urgent Pending Run only while it needs the last slot", async () => {
    await withAgentQueue(async (db, pair) => {
      const { runBC1, runBC3, taskB1 } = await seedPeerCandidates(db, pair);
      await db.update(fullSchema.tasks).set({ priority: "urgent" }).where(eq(fullSchema.tasks.id, taskB1));
      const claim = () => claimAgentIdleSlotInTx(db, { runId: runBC3, placementHost: pair.localHost });
      await takeSchedulerLock(db);
      vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "1");
      expect(await claim()).toEqual({ outcome: "queued" });
      expect(await statusOf(runBC3, db)).toBe("NeedsInputIdle");
      vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "2");
      expect((await claim()).outcome).toBe("claimed");
      expect(await statusOf(runBC1, db)).toBe("Pending");
    });
  });

  it("leaves the full host epoch untouched and promotes a peer without host affinity", async () => {
    await withAgentQueue(async (db, pair) => {
      const { localHost, agentB, linkB, projectId } = pair;
      const { runBC3, runBC1 } = await seedPeerCandidates(db, pair);
      await db.update(fullSchema.runs).set({ status: "Done", endedAt: new Date() })
        .where(eq(fullSchema.runs.id, runBC1));
      await db.update(fullSchema.runs).set({ status: "Running", resumeRequestedAt: null })
        .where(eq(fullSchema.runs.id, runBC3));
      const { urgentIdleRun } = await seedIdlePeers(db, pair);
      const started: string[] = [];
      await configureOneSlotHost(db, localHost);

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
      expect(await statusOf(freePeerRunId, db)).toBe("Running");
      expect(await statusOf(urgentIdleRun, db)).toBe("NeedsInputIdle");

      const [urgentEpochAfter] = await db
        .select({ epoch: fullSchema.executionAssignments.epoch })
        .from(fullSchema.executionAssignments)
        .where(eq(fullSchema.executionAssignments.runId, urgentIdleRun))
        .orderBy(desc(fullSchema.executionAssignments.epoch))
        .limit(1);
      // Zero burned epoch on the full-host candidate!
      expect(urgentEpochAfter.epoch).toBe(urgentEpochBefore.epoch);

    });
  });
});

async function enqueuePrivatePeer(
  db: Db,
  { actor, host, userId, agentId }: Awaited<ReturnType<typeof seedConversationAdmission>>,
): Promise<string> {
  return db.transaction(async (tx) => {
    const current = await captureConversationProfile(tx, actor);
    const { runId } = await insertPrivateTurn(tx, {
      ...current, ownerUserId: userId, sourceAgentId: agentId,
      envelope: {
        version: 1, kind: "new", question: "What changed?",
        references: [], scope: { kind: "general" },
      },
      manifest: { version: 1, sources: [], restrictions: [] },
      receipt: { key: randomUUID(), digest: "a".repeat(64) },
    });
    await mintPlacement(tx, { runId, host, reason: "launch" });
    return runId;
  });
}

it("promotes a private C1 peer behind two full windows of claim-time refusals (PAC-03)", async () => {
  const database = await template.createDatabase();

  onTestFinished(() => database.stop());
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "1");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
  const fixture = await seedConversationAdmission(database, path.join(tempRoot, randomUUID()));
  const { db, pool } = database;
  const refused = await enqueuePrivatePeer(db, fixture);
  await enqueuePrivatePeer(db, fixture);
  await pool.query(
    "UPDATE agent_project_links SET max_concurrent_runs=7 WHERE id=$1", [fixture.actor.agentLinkId],
  );
  const eligible = await enqueuePrivatePeer(db, fixture);
  const { readContinuations } = createPromotionCandidateReaders({
    tx: db, pool: "agent", fullHosts: [], reservedC2ByPool: { flow: 0, agent: 0 },
  });
  expect((await readContinuations("agent", 1)).map(({ ref }) => ref.runId)).toEqual([refused]);
  const { decision } = await claimNextPromotionInTx(db, "agent");
  expect(decision).toEqual({ kind: "conversation_preparation" });
  await completeConversationWorkspace(database, eligible);
  await expect(claimNextPromotionInTx(db, "agent")).resolves.toMatchObject({
    decision: { kind: "conversation", id: eligible },
  });
  const { rows } = await pool.query(
    "SELECT a.run_id FROM execution_assignments a JOIN execution_host_slot_reservations s ON s.assignment_id=a.id",
  );
  expect(rows).toEqual([{ run_id: eligible }]);
}, 60_000);

it.each([
  [1, "preflight"], [2, "preflight"], [1, "claim"], [2, "claim"],
] as const)("promotes an ordinary C1 peer behind a full window of private refusals (cap %i, %s)", async (cap, mode) => {
  const database = await template.createDatabase();

  onTestFinished(() => database.stop());
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", String(cap));
  const fixture = await seedConversationAdmission(database, path.join(tempRoot, randomUUID()));
  const { actor, fake, projectId, agentId, profile } = fixture;
  const db: Db = database.db;
  const { pool } = database;
  const { agentLinkId } = actor;
  const refusals = mode === "preflight" ? 4 * cap : 3 * cap;

  for (let index = 0; index < refusals; index++) {
    await enqueuePrivatePeer(db, fixture);
  }
  if (mode === "preflight") fake.setDiagnostics(null);
  else {
    // The current profile passes host preflight but differs from each frozen turn.
    await pool.query(
      "UPDATE agent_project_links SET max_concurrent_runs=7 WHERE id=$1", [agentLinkId],
    );
  }
  const ordinary = randomUUID();

  await db.insert(fullSchema.runs).values({
    id: ordinary, projectId, runKind: "agent", status: "Pending",
    agentId, sourceAgentId: agentId, agentLinkId, isolationCaptureVersion: 1,
    isolationDecisions: { slots: [profile.resolution.isolationDecision], workspace: null },
    agentKind: "code_delivery", agentWorkspace: "none",
    flowVersion: "agent", flowRevision: "manual", launchedAt: new Date(),
    activitySortAt: new Date(), activityTimestampProvenance: "launch",
  });
  const { readContinuations } = createPromotionCandidateReaders({
    tx: db, pool: "agent", fullHosts: [], reservedC2ByPool: { flow: 0, agent: 0 },
  });

  expect((await readContinuations("agent", cap)).map((row) => row.ref.privateTurn))
    .toEqual(Array(cap).fill(true));
  const { decision } = await claimNextPromotionInTx(db, "agent");

  expect(decision).toMatchObject({ kind: "run", id: ordinary });
  const { rows } = await pool.query(
    "SELECT status FROM runs WHERE agent_conversation_id IS NOT NULL",
  );

  expect(rows).toEqual(Array(refusals).fill({ status: "Pending" }));
}, 60_000);

it.each(["preflight", "claim"])("does not yield the last Flow slot to a private peer refused at %s (PAC-03)", async (mode) => {
  const database = await template.createDatabase();

  onTestFinished(() => database.stop());
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "1");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
  const db: Db = database.db;
  const flow = await seedPendingRunRow(db, await seedProjectRow(db), "low", new Date());
  const fixture = await seedConversationAdmission(database, path.join(tempRoot, randomUUID()));
  const privateId = await enqueuePrivatePeer(db, fixture);

  await db.transaction((tx) => mintPlacement(tx, { runId: flow, reason: "launch", host: fixture.host }));
  await expect(claimNextPromotionInTx(db, "flow")).resolves.toMatchObject({ decision: null });
  if (mode === "preflight") fixture.fake.setDiagnostics(null);
  else await database.pool.query(
    "UPDATE agent_project_links SET max_concurrent_runs=7 WHERE id=$1", [fixture.actor.agentLinkId],
  );
  await expect(claimNextPromotionInTx(db, "agent")).resolves.toMatchObject({ decision: null });
  await expect(claimNextPromotionInTx(db, "flow")).resolves.toMatchObject({
    decision: { kind: "run", id: flow },
  });
  expect(await statusOfRow(db, privateId)).toBe("Pending");
}, 60_000);

it("IT-PAC-03: only C1 claims private turns, excluding invalid peers before LIMIT and debiting both host and attachment once across replicas", async () => {
  const database = await template.createDatabase();
  onTestFinished(() => database.stop());
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const root = path.join(tempRoot, "private_promotion");
  const { pool } = database;
  const db: Db = database.db;
  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "3");
  const { actor, host, fake, projectId, taskId, agentId, userId, profile } =
    await seedConversationAdmission(database, root);
  const envelope = {
    version: 1,
    kind: "new",
    question: "What changed?",
    references: [],
    scope: { kind: "general" },
  } as const;
  const manifest = { version: 1 as const, sources: [], restrictions: [] };
  const privateStarts: string[] = [];
  const ordinaryStarts: string[] = [];
  const promote = () =>
    promoteNextPending({
      db,
      pool: "agent",
      startConversationTurn: (id: string) => void privateStarts.push(id),
      startAgentRun: (id) => void ordinaryStarts.push(id),
    });
  const visible = async () => {
    const { readContinuations } = createPromotionCandidateReaders({
      tx: db,
      pool: "agent",
      fullHosts: [],
      reservedC2ByPool: { flow: 0, agent: 0 },
    });
    return (await readContinuations("agent", 3)).map(({ ref }) => ref.runId);
  };
  const older = (linkId: string, queueDeadlineAt?: Date) =>
    commitConversationWrite(database, async (client) => {
      for (let i = 0; i < 4; i++) {
        await writePair(
          client,
          {
            projectId,
            userId,
            agentId,
            linkId,
            runner: profile.resolution.runnerSnapshot,
            snapshot: profile.activity,
            capture: {
              slots: [profile.resolution.isolationDecision],
              workspace: null,
            },
            runId: randomUUID(),
            sessionId: randomUUID(),
            conversationId: randomUUID(),
          },
          {
            envelope: { ...envelope, references: [] },
            manifest,
            queueDeadlineAt,
          },
        );
      }
    });
  await older(actor.agentLinkId);
  expect(await visible()).toHaveLength(3);
  await pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  expect(await visible()).toEqual([]);
  await pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, userId],
  );
  await pool.query("UPDATE projects SET archived_at=now() WHERE id=$1", [
    projectId,
  ]);
  expect(await visible()).toEqual([]);
  await pool.query("UPDATE projects SET archived_at=NULL WHERE id=$1", [
    projectId,
  ]);
  await pool.query("UPDATE agent_project_links SET enabled=false WHERE id=$1", [
    actor.agentLinkId,
  ]);
  expect(await visible()).toEqual([]);
  await pool.query("DELETE FROM agent_project_links WHERE id=$1", [
    actor.agentLinkId,
  ]);
  const linkId = randomUUID();
  await pool.query(
    "INSERT INTO agent_project_links(id,project_id,agent_id,max_concurrent_runs) VALUES($1,$2,$3,4)",
    [linkId, projectId, agentId],
  );
  await older(linkId, new Date(Date.now() - 1_000));
  const bind = (ownerId = userId) =>
    db.transaction(async (tx) => {
      const current = await captureConversationProfile(tx, {
        ...actor,
        userId: ownerId,
        agentLinkId: linkId,
      });
      const pending = await insertPrivateTurn(tx, {
        ...current,
        ownerUserId: ownerId,
        sourceAgentId: agentId,
        envelope: { ...envelope, references: [] },
        manifest,
        receipt: { key: randomUUID(), digest: "a".repeat(64) },
      });
      await mintPlacement(tx, { runId: pending.runId, host, reason: "launch" });
      return { ...pending, current };
    });
  const first = await bind();
  const second = await bind();
  expect(await visible()).toEqual([first.runId, second.runId]);
  const refusal = {
    code: "PRECONDITION",
    details: { reason: "unsupported_run_kind" },
  };
  await expect(tryStartRun(first.runId, { db })).rejects.toMatchObject(refusal);
  await expect(startAllocatedRun(db, second.runId)).rejects.toMatchObject(
    refusal,
  );
  vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", "true");
  const blocked = { promotedRunId: null };
  const advanced = { promotedRunId: null, taskLaunchProgress: true };
  expect(await promote()).toEqual(blocked);
  vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", "false");
  fake.setDiagnostics(null);
  expect(await promote()).toEqual(blocked);
  fake.setDiagnostics(conversationDiagnostics(host.hostKey, first.current));
  await requireConversationReadiness(db, first.current);

  // The direct task and the helper already occupy two slots on this attachment.
  const ordinary = {
    projectId,
    runKind: "agent",
    agentId,
    sourceAgentId: agentId,
    agentLinkId: linkId,
    isolationCaptureVersion: 1,
    isolationDecisions: {
      slots: [first.current.resolution.isolationDecision],
      workspace: null,
    },
    agentKind: "code_delivery",
    agentWorkspace: "none",
    flowVersion: "agent",
    flowRevision: "manual",
    launchedAt: new Date(),
    activitySortAt: new Date(),
    activityTimestampProvenance: "launch",
  } as const;
  const direct = randomUUID();
  const helper = randomUUID();
  const resume = randomUUID();
  await seedAcceptedAutomaticQualification(database, projectId, taskId);
  const taskAdmissionSnapshot = await automaticSelectorAdmissionSnapshot(
    database,
    taskId,
  );
  await db.insert(fullSchema.runs).values([
    {
      ...ordinary,
      id: direct,
      taskId,
      status: "Running",
      taskAdmissionSnapshot,
    },
    { ...ordinary, id: helper, parentRunId: direct, status: "Running" },
    {
      ...ordinary,
      id: resume,
      status: "NeedsInputIdle",
      resumeRequestedAt: new Date(),
    },
  ]);
  await db.transaction(async (tx) => {
    for (const runId of [direct, helper, resume])
      await mintPlacement(tx, { runId, host, reason: "launch" });
    await releaseAssignmentForRun(tx, resume, "checkpointed");
  });
  expect((await promote()).promotedRunId).toBe(resume);
  expect(ordinaryStarts).toEqual([resume]);
  expect(await promote()).toEqual(blocked);
  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "4");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
  await db.transaction(async (tx) => {
    expect(await reserveRunHostCapacity(tx, resume)).toBeNull();
  });
  expect(await promote()).toEqual(blocked);
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
  // Prepare both empty workspaces without acquiring execution slots.
  expect(await promote()).toEqual(advanced);
  expect(await promote()).toEqual(advanced);
  expect(privateStarts).toEqual([]);
  const { rows: debits } = await pool.query(
    `SELECT r.status,s.assignment_id FROM runs r
       LEFT JOIN execution_host_slot_reservations s ON s.assignment_id=r.execution_assignment_id
       WHERE r.id IN ($1,$2)`,
    [first.runId, second.runId],
  );
  expect(debits).toEqual(
    Array(2).fill({ status: "Pending", assignment_id: null }),
  );
  await completeConversationWorkspace(database, first.runId);
  await completeConversationWorkspace(database, second.runId);
  // Fresh diagnostics may take time. Honor a pause between ranking and CAS.
  const unhook = fake.onCall("diagnostics", async () => {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
      await takeSchedulerLock(tx);
    });
    vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", "true");
  });
  try {
    expect(await promote()).toEqual(blocked);
  } finally {
    unhook();
    vi.stubEnv("MAISTER_UPGRADE_MAINTENANCE", "false");
  }
  const settledRace = await raceBehindLock(
    pool,
    "SELECT pg_advisory_xact_lock(1835100531)",
    [],
    [promote, promote],
  );
  expect(settledRace.every((r) => r.status === "fulfilled")).toBe(true);
  const race = settledRace.map((r) => {
    if (r.status !== "fulfilled") throw r.reason;
    return r.value;
  });
  expect(race).toEqual(expect.arrayContaining([advanced, blocked]));
  expect(privateStarts).toEqual([first.runId]);
  expect(ordinaryStarts).toEqual([resume]);
  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "6");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "6");
  expect(await visible()).toEqual([]);
  await pool.query(
    "UPDATE agent_project_links SET max_concurrent_runs=2 WHERE id=$1",
    [linkId],
  );
  expect(await promote()).toEqual(blocked);
  const { rows } = await pool.query(
    `SELECT r.id,r.status,t.disposition,(t.exec_deadline_at IS NOT NULL) AS deadline,
        (SELECT count(*)::int FROM webhook_events e WHERE e.run_id=r.id) AS webhooks,
        (SELECT count(*)::int FROM execution_host_slot_reservations s WHERE s.assignment_id=r.execution_assignment_id) AS slots
       FROM runs r JOIN project_agent_conversation_turns t ON t.run_id=r.id
       WHERE r.id IN ($1,$2) ORDER BY r.launched_at`,
    [first.runId, second.runId],
  );
  expect(rows).toEqual([
    {
      id: first.runId,
      status: "Running",
      disposition: "running",
      deadline: true,
      webhooks: 0,
      slots: 1,
    },
    {
      id: second.runId,
      status: "Pending",
      disposition: "queued",
      deadline: false,
      webhooks: 0,
      slots: 0,
    },
  ]);

  // C1 non-starvation: an older private turn whose profile drifted (`second`,
  // refused inside claimConversationTurn) AND an older private turn whose owner
  // is revoked (`revokedTurn`, excluded in preflight pass 1) must NOT starve a
  // newer eligible private turn (`third`) or an eligible pending task Run.
  await pool.query(
    "UPDATE agent_project_links SET max_concurrent_runs=6 WHERE id=$1",
    [linkId],
  );

  const revokedUserId = randomUUID();
  await pool.query(
    "INSERT INTO users(id,name,email,role,account_status) VALUES($1,'Revoked Member',$2,'member','active')",
    [revokedUserId, `revoked-${revokedUserId.slice(0, 8)}@test.com`],
  );
  await pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES($1,$2,$3,'member')",
    [randomUUID(), projectId, revokedUserId],
  );
  const revokedTurn = await bind(revokedUserId);
  await pool.query(
    "UPDATE users SET account_status='disabled' WHERE id=$1",
    [revokedUserId],
  );
  const third = await bind();
  expect(await promote()).toEqual(advanced);
  await completeConversationWorkspace(database, third.runId);
  expect(await promote()).toEqual(advanced);
  expect(privateStarts).toEqual([first.runId, third.runId]);
  expect(privateStarts).not.toContain(second.runId);
  expect(privateStarts).not.toContain(revokedTurn.runId);

  const pendingOrdinary = randomUUID();
  await db.insert(fullSchema.runs).values({
    ...ordinary,
    id: pendingOrdinary,
    taskId,
    status: "Pending",
    taskAdmissionSnapshot,
  });
  const taskPromoted = await promote();
  expect(taskPromoted.promotedRunId).toBe(pendingOrdinary);
  expect(ordinaryStarts).toContain(pendingOrdinary);
}, 180_000);

it("counts a reserved Pending standalone C1 against the global pool without charging its attachment or host twice (DTA-12)", async () => {
  const database = await template.createDatabase();
  onTestFinished(() => database.stop());
  onTestFinished(() => { vi.unstubAllEnvs(); });
  const db: Db = database.db;
  const { host } = await fakeExecutionHosts(db);
  const ctx = { db, testDatabase: database, tempRoot };
  const actor = await seedAutomaticAgentProject(ctx, null);
  const pending = await seedAutomaticAgentProject(ctx, null);
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:49998");
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "2");
  await db.update(fullSchema.executionHosts)
    .set({ capabilities: { ...host.capabilities, workspaceProtocol: ["v1"] } })
    .where(eq(fullSchema.executionHosts.id, host.id));
  await db.update(fullSchema.agentProjectLinks).set({ maxConcurrentRuns: 1 })
    .where(eq(fullSchema.agentProjectLinks.id, pending.linkId));
  const taskId = randomUUID();
  await db.insert(fullSchema.tasks).values({
    id: taskId, projectId: actor.projectId, number: 1, title: "Idle", prompt: "Resume",
    status: "InFlight", priority: "low",
  });
  await seedAcceptedAutomaticQualification(database, actor.projectId, taskId);
  const properties = {
    runKind: "agent", agentKind: "code_delivery", agentWorkspace: "none",
    flowVersion: "agent", flowRevision: "manual", launchedAt: new Date(),
    activitySortAt: new Date(), activityTimestampProvenance: "launch",
  } as const;
  const runId = randomUUID();
  await db.insert(fullSchema.runs).values({
    ...properties, id: runId, status: "Pending", projectId: pending.projectId,
    agentId: pending.agentId, sourceAgentId: pending.agentId, agentLinkId: pending.linkId,
  });
  const idleId = randomUUID();
  await db.insert(fullSchema.runs).values({
    ...properties, id: idleId, status: "NeedsInputIdle", projectId: actor.projectId, taskId,
    agentId: actor.agentId, sourceAgentId: actor.agentId, agentLinkId: actor.linkId,
    taskAdmissionSnapshot: await automaticSelectorAdmissionSnapshot(database, taskId),
  });
  await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);
    await mintPlacement(tx, { runId, host, reason: "launch" });
    expect(await reserveRunHostCapacity(tx, runId)).toBeNull();
    await expect(countAttachmentSlotUsage(tx, {
      id: pending.linkId, projectId: pending.projectId, agentId: pending.agentId,
    }, { excludeRunId: runId })).resolves.toEqual({ used: 1, ownDebit: 1, effectiveUsed: 0 });
    const [idle] = await tx.select().from(fullSchema.runs).where(eq(fullSchema.runs.id, idleId)).for("update");
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "1");
    await expect(checkReleasedAgentResumeGate(tx, idle, host.id))
      .resolves.toEqual({ allowed: false, reason: "higher_priority_waiting" });
    vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "2");
    await expect(checkReleasedAgentResumeGate(tx, idle, host.id)).resolves.toEqual({ allowed: true });
  });
}, 60_000);

it("C3 resumeOwnerEnabledSql excludes detached, disabled, and quarantined parked agents without starving eligible peers or minting wasted epochs", async () => {
  const database = await template.createDatabase();

  onTestFinished(() => database.stop());
  const isolatedDb: Db = database.db as unknown as Db;
  const { host: executionHost } = await fakeExecutionHosts(isolatedDb);
  const ctx = { db: isolatedDb, testDatabase: database, tempRoot };
  const detachedProj = await seedAutomaticAgentProject(ctx, { edgeDrain: true });
  const disabledProj = await seedAutomaticAgentProject(ctx, { edgeDrain: true });
  const quarantinedProj = await seedAutomaticAgentProject(ctx, { edgeDrain: true });
  const eligibleProj = await seedAutomaticAgentProject(ctx, { edgeDrain: true });
  const now = Date.now();
  const seededRuns = [
    { id: randomUUID(), proj: detachedProj, offsetMs: -40_000 },
    { id: randomUUID(), proj: disabledProj, offsetMs: -30_000 },
    { id: randomUUID(), proj: quarantinedProj, offsetMs: -20_000 },
    { id: randomUUID(), proj: eligibleProj, offsetMs: -10_000 },
  ] as const;

  for (const item of seededRuns) {
    await isolatedDb.insert(fullSchema.runs).values({
      id: item.id,
      projectId: item.proj.projectId,
      runKind: "agent",
      agentId: item.proj.agentId,
      sourceAgentId: item.proj.agentId,
      agentLinkId: item.proj.linkId,
      agentKind: "code_delivery",
      agentWorkspace: "none",
      status: "NeedsInputIdle",
      resumeRequestedAt: new Date(now + item.offsetMs),
      flowVersion: "agent",
      flowRevision: "manual",
      launchedAt: new Date(now + item.offsetMs),
      activitySortAt: new Date(now + item.offsetMs),
      activityTimestampProvenance: "launch",
    });
    await isolatedDb.transaction(async (tx) => {
      await mintPlacement(tx, {
        runId: item.id,
        host: executionHost,
        reason: "launch",
      });
      await releaseAssignmentForRun(tx, item.id, "checkpointed");
    });
  }

  // Make the 3 older C3 runs ineligible via detach, agent disable, and quarantine.
  await database.pool.query(
    "DELETE FROM agent_project_links WHERE id = $1",
    [detachedProj.linkId],
  );
  await database.pool.query(
    "UPDATE agents SET enabled = false WHERE id = $1",
    [disabledProj.agentId],
  );
  await database.pool.query(
    "UPDATE agents SET quarantined_at = now() WHERE id = $1",
    [quarantinedProj.agentId],
  );

  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", "1");
  try {
    const started: string[] = [];
    const promoted = await promoteNextPending({
      db: isolatedDb,
      pool: "agent",
      startAgentRun: (runId) => {
        started.push(runId);
      },
    });

    expect(promoted.promotedRunId).toBe(seededRuns[3].id);
    expect(started).toEqual([seededRuns[3].id]);

    const { rows: ineligibleState } = await database.pool.query<{
      id: string;
      status: string;
      max_epoch: number;
    }>(
      `SELECT r.id, r.status, COALESCE(MAX(a.epoch), 0)::int AS max_epoch
         FROM runs r
         LEFT JOIN execution_assignments a ON a.run_id = r.id
        WHERE r.id = ANY($1::text[])
        GROUP BY r.id, r.status`,
      [[seededRuns[0].id, seededRuns[1].id, seededRuns[2].id]],
    );

    for (const row of ineligibleState) {
      expect(row.status).toBe("NeedsInputIdle");
      expect(row.max_epoch).toBe(1);
    }
  } finally {
    vi.unstubAllEnvs();
  }
}, 60_000);
