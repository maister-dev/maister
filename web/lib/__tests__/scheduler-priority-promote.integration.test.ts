// ADR-121 (T12, C1 source): the Pending-run promote is ordered by the criticality
// dictionary (weight DESC) then FIFO, replacing the blind started_at FIFO.

import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";

import {
  captureConversationProfile,
  requireConversationReadiness,
} from "@/lib/agent-conversations/profile";
import { insertPrivateTurn } from "@/lib/agent-conversations/store";
import { readBindingImpact } from "@/lib/agents/binding-review";
import { idleAgentContinuationReadySql } from "@/lib/agents/continuation-worker";
import { attachAgent } from "@/lib/agents/project-links";
import { registerPackageAgents } from "@/lib/agents/registry";
import { claimAgentMessage } from "@/lib/agents/turn-claim";
import { acceptAgentMessage } from "@/lib/agents/turns";
import * as fullSchema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { mintPlacement, releaseAssignmentForRun } from "@/lib/execution-host";
import { declareExecutionHostRegistryWriter, findActiveLocalHost, insertLocalHost } from "@/lib/execution-host/hosts";
import { readFullyReservedHosts, reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { attachPackage, installPackageRevision } from "@/lib/packages/attach";
import { sweepStaleQueueClaims } from "@/lib/reconcile/orphan-and-session-reap";
import { promoteNextPending, tryStartRun } from "@/lib/scheduler";
import {
  clearC2Claim,
  countLiveAutoFlowRuns,
  countOutstandingC2Claims,
  loadC2CandidateRows,
} from "@/lib/scheduler/c2-eligibility";
import { runAutoLaunchTriagedJob } from "@/lib/scheduler/handlers/auto-launch-triaged";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { claimNextPromotionInTx } from "@/lib/scheduler/promotion-claim";
import { createPromotionCandidateReaders } from "@/lib/scheduler/promotion-candidates";
import { startAllocatedRun } from "@/lib/scheduler/start-allocated-run";
import { claimAgentIdleSlotInTx } from "@/lib/services/hitl/resume-slots";
import { createTask } from "@/lib/services/tasks";
import { enqueueQualifiedAutomaticTaskLaunch } from "@/lib/tasks/launch-automatic-enqueue";
import {
  loadTaskQualificationInput,
  prepareTaskQualification,
} from "@/lib/tasks/qualification";
import * as authz from "@/lib/authz";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import {
  testPlatformRunnerRow,
  testRunnerSnapshot,
} from "@/lib/__tests__/runner-fixtures";
import { automaticSelectorAdmissionSnapshot, seedAcceptedAutomaticQualification } from "@/test-support/automatic-qualification";
import { conversationDiagnostics, seedConversationAdmission } from "@/test-support/conversation-admission";
import { raceBehindLock } from "@/test-support/conversation-concurrency";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { git, initRepo } from "@/test-support/git-fixture";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { qualificationFixture } from "@/test-support/task-qualification";
import { commitConversationWrite, writePair } from "@/test-support/project-agent-conversation";
import { completeConversationWorkspace } from "@/test-support/project-agent-conversation-host";
import { mkdtempReal } from "@/test-support/worktree-test-root";

const schema = fullSchema as unknown as Record<string, any>;
const { runs } = schema;

let template: PostgresTestDbTemplate;
let testDatabase: StartedPostgresTestDb;
let db: Db;
let tempRoot: string;
const oldWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
let seq = 0;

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

async function statusOf(runId: string, client: Db = db): Promise<string> {
  const rows = await client
    .select({ status: runs.status })
    .from(runs)
    .where(eq(runs.id, runId));

  return rows[0].status;
}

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
      await db.update(fullSchema.runs).set({ status: "Done" }).where(inArray(runs.id, [urgent, peer]));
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

it.each([
  [1, "preflight"], [2, "preflight"], [1, "claim"], [2, "claim"],
] as const)("promotes an ordinary C1 peer behind a full window of private refusals (cap %i, %s)", async (cap, mode) => {
  const database = await template.createDatabase();

  onTestFinished(() => database.stop());
  onTestFinished(() => { vi.unstubAllEnvs(); });
  vi.stubEnv("MAISTER_MAX_CONCURRENT_AGENTS", String(cap));
  const { actor, host, fake, projectId, agentId, userId, profile } =
    await seedConversationAdmission(database, path.join(tempRoot, randomUUID()));
  const db: Db = database.db;
  const { pool } = database;
  const { agentLinkId } = actor;
  const refusals = mode === "preflight" ? 4 * cap : cap;

  for (let index = 0; index < refusals; index++) {
    await db.transaction(async (tx) => {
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
    });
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

describe("IT-DAR-08 & IT-EDGE-DAR-03: pool-scoped C2 accounting, shared maxInFlightAuto, production edgeDrain, and fenced C2 claim cleanup", () => {
  let fakeHost: Awaited<ReturnType<typeof fakeExecutionHosts>>["fake"];

  beforeAll(async () => {
    const setup = await fakeExecutionHosts(db);

    fakeHost = setup.fake;
  });

  async function seedAutomaticAgentProject(
    taskQueueSettings: {
      edgeDrain?: boolean;
      maxInFlightAuto?: number;
      allowAgentAutoLaunch?: boolean;
    } | null,
  ) {
    const userId = randomUUID();
    const projectId = randomUUID();
    const slug = `dar08-${projectId.slice(0, 8)}`;
    const repoPath = await initRepo(path.join(tempRoot, slug));
    const headSha = await git(repoPath, "rev-parse", "HEAD");
    const runnerId = `runner-dar08-${projectId.slice(0, 8)}`;

    await db.insert(fullSchema.users).values({
      id: userId,
      email: `dar08-${userId.slice(0, 8)}@example.test`,
      role: "admin",
      accountStatus: "active",
    });
    await db
      .insert(fullSchema.platformAcpRunners)
      .values(testPlatformRunnerRow(runnerId, "claude"));
    await testDatabase.pool.query(
      `INSERT INTO "platform_runtime_settings" ("id", "default_runner_id")
       VALUES ('singleton', $1)
       ON CONFLICT (id) DO UPDATE SET "default_runner_id" = $1`,
      [runnerId],
    );
    await db.insert(fullSchema.projects).values({
      id: projectId,
      slug,
      name: `DAR08 ${slug}`,
      repoPath,
      taskKey: `A${projectId.slice(0, 7)}`.toUpperCase(),
      defaultRunnerId: runnerId,
      taskQualificationBaseline: "required",
      taskQualificationOverride: "required",
      taskQueueSettings,
    });
    await db.insert(fullSchema.projectMembers).values({
      id: randomUUID(),
      projectId,
      userId,
      role: "owner",
    });

    const pkgName = `dar08-team-${projectId.slice(0, 6)}`;
    const pkgDir = path.join(tempRoot, `pkg-${projectId.slice(0, 8)}`);

    await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
    await writeFile(
      path.join(pkgDir, "maister-package.yaml"),
      `schemaVersion: 1\nname: ${pkgName}\ncompat:\n  engine_min: "3.19.0"\n`,
      "utf8",
    );
    await writeFile(
      path.join(pkgDir, "maister-agents", "dev.md"),
      [
        "---",
        "name: Developer",
        "description: Scoped direct task coder",
        "kind: code_delivery",
        "mode: session",
        "workspace: worktree",
        "triggers: [manual]",
        "risk_tier: standard",
        "route_when: Suitable for scoped implementation tasks.",
        "---",
        "Implement the task.",
      ].join("\n"),
      "utf8",
    );

    const installed = await installPackageRevision({
      source: pkgDir,
      version: `${pkgName}/v1.0.0`,
      trustStatus: "trusted",
      db,
    });

    await attachPackage({
      db,
      projectId,
      projectSlug: slug,
      packageInstallId: installed.id,
      workspaceRoot: tempRoot,
    });
    await registerPackageAgents(installed.id, db);

    const agentId = `${pkgName}:dev`;
    const review = (
      await readBindingImpact(db, { projectId, agentId })
    ).guard;
    const { linkId } = await attachAgent(
      {
        projectId,
        agentId,
        review,
        enabled: true,
        taskParticipation: "automatic",
      },
      db,
    );

    return { userId, projectId, slug, repoPath, headSha, runnerId, agentId, linkId };
  }

  async function seedArmedAgentTask(args: {
    projectId: string;
    userId: string;
    linkId: string;
    title: string;
  }) {
    const created = await createTask(
      { title: args.title, prompt: "Deliver cleanly" },
      { projectId: args.projectId },
      db,
    );
    const [linkRow] = await db
      .select({ linkRevision: fullSchema.agentProjectLinks.linkRevision })
      .from(fullSchema.agentProjectLinks)
      .where(eq(fullSchema.agentProjectLinks.id, args.linkId));
    const input = await loadTaskQualificationInput(
      db,
      args.projectId,
      created.taskId,
    );
    const prepared = await prepareTaskQualification(db, {
      projectId: args.projectId,
      taskId: created.taskId,
      author: {
        kind: "user",
        identity: `user:${args.userId}`,
        userId: args.userId,
      },
      request: {
        expectedInputRevision: input.inputRevision,
        expectedQualificationRevision: input.currentQualificationRevision,
        requestKey: randomUUID(),
        qualification: qualificationFixture(),
        routing: {
          targetKind: "agent",
          attachmentId: args.linkId,
          expectedLinkRevision: Number(linkRow.linkRevision),
          enqueue: true,
        },
      },
    });

    await db.transaction((tx) => prepared.apply(tx));

    return created.taskId;
  }

  async function seedBoundAutomaticAgentRun(taskId: string): Promise<string> {
    const localHost =
      (await findActiveLocalHost(db)) ?? (await seedLocalHost(testDatabase.db));
    const accepted = await enqueueQualifiedAutomaticTaskLaunch(db, taskId);

    expect(accepted?.basis).toBe("automatic");
    const claimed = await claimNextPromotionInTx(db, "agent");

    expect(claimed.decision?.kind).toBe("task_intent");
    if (claimed.decision?.kind !== "task_intent") {
      throw new Error("Expected task_intent claim for automatic agent run");
    }
    const { acceptedTaskAgentLaunchExecution } = await import(
      "@/lib/tasks/launch-agent-execution"
    );
    const { launchAcceptedTaskAgentRun } = await import("@/lib/agents/launch");
    const execution = await acceptedTaskAgentLaunchExecution(
      db,
      claimed.decision.claim,
    );

    await launchAcceptedTaskAgentRun(execution, db);
    const [boundIntent] = await db
      .select({ runId: fullSchema.taskLaunchIntents.runId })
      .from(fullSchema.taskLaunchIntents)
      .where(eq(fullSchema.taskLaunchIntents.id, execution.intent.id));

    expect(localHost.id).toBeTruthy();
    if (!boundIntent?.runId) {
      throw new Error("Expected taskLaunchIntent.runId after launchAcceptedTaskAgentRun");
    }

    return boundIntent.runId;
  }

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
