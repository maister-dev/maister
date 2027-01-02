import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { FakeExecutionHost } from "@/test-support/fake-execution-host";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as schema from "@/lib/db/schema";
import { promoteNextPending, releaseSlotOnIdle } from "@/lib/scheduler";
import { runSchedulerTick } from "@/lib/scheduler/tick-service";
import { recordHostPressureRefusal } from "@/lib/execution-host/host-pressure";
import { admitScratchPrompt } from "@/lib/scratch-runs/prompt-owner";
import { scratchPromptOwners } from "@/lib/scratch-runs/events";
import { applyPromptOwner } from "@/lib/execution-host/prompt-owner-application";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { waitForPromptIncarnation } from "@/lib/execution-host/prompt-incarnation";
import { seedWorkspace } from "@/test-support/execution-host-seed";
import {
  seedActiveUser,
  seedLibrarianPlatform,
} from "@/test-support/librarian-seed";
import { submitOwnerMessage } from "@/lib/librarian/admission";
import { promoteNextLibrarianTurn } from "@/lib/librarian/pool";
import { resetLibrarianConfigForTests } from "@/lib/librarian/config";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { ATTACHMENT_CAPACITY_WAIT_REASON } from "@/lib/scheduler/attachment-capacity";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import { prepareTaskLaunchIntent, reconcileTaskLaunchIntents } from "@/lib/tasks/launch-dispatch";
import {
  acceptInteractiveTaskLaunch,
  taskLaunchSettingsToken,
} from "@/lib/tasks/launch-intent";
import { readTaskLaunchReceipt } from "@/lib/tasks/launch-receipt";
import { readPoolWork, startTaskLaunchWorker } from "@/lib/tasks/launch-worker";
import { updateAgentLink } from "@/lib/agents/project-links";
import { listSchedulerTaskLaunchQueueRows } from "@/lib/queries/scheduler";
import { getWorkTable } from "@/lib/queries/work-table";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let database: StartedPostgresTestDb;
let db: Db;
let hostId: string;
let fake: FakeExecutionHost;
let hosts: ExecutionHosts;
const userId = "a1-sweep-user";
let sessionUserId = userId;
const dispatched = vi.hoisted(() => ({
  flow: vi.fn(async (_id: string) => {}),
  resume: vi.fn(async (_id: string) => {}),
  agent: vi.fn(async (_id: string) => {}),
  scratch: vi.fn(async (_input: { runId: string }) => {}),
  librarian: vi.fn(async (_id: string) => {}),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));
vi.mock("@/lib/authz", async (original) => ({
  ...(await original<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => ({ id: sessionUserId }),
  requireProjectAction: async (
    projectId: string,
    action: Parameters<typeof assertTaskLaunchUserAuthority>[3][number],
  ) => {
    await assertTaskLaunchUserAuthority(db, projectId, sessionUserId, [action]);

    return { role: "admin" };
  },
}));
vi.mock("@/lib/flows/runner", () => ({ runFlow: dispatched.flow }));
vi.mock("@/lib/runs/recover", () => ({ driveResume: dispatched.resume }));
vi.mock("@/lib/agents/launch", async (original) => ({
  ...(await original<typeof import("@/lib/agents/launch")>()),
  startAgentSession: dispatched.agent,
}));
vi.mock("@/lib/scratch-runs/idle-resume", async (original) => ({
  ...(await original<typeof import("@/lib/scratch-runs/idle-resume")>()),
  driveScratchIdleResume: dispatched.scratch,
}));
vi.mock("@/lib/librarian/runtime", () => ({
  startLibrarianTurn: dispatched.librarian,
}));

// Keep the production tick, sweep, pressure record and every admission gate.
// Unrelated GC/TTL/notification arms are inert so this test cannot delete a
// fixture or provide a second admission edge while the owning control waits.
vi.mock("@/lib/runs/keepalive-sweeper", () => ({
  runSweepTick: async () => null,
}));
vi.mock("@/lib/reconcile", () => ({ runReconcileSweep: async () => null }));
vi.mock("@/lib/runs/sync-recovery", () => ({
  runSyncRecoverySweep: async () => null,
}));
vi.mock("@/lib/librarian/turn-recovery", () => ({
  runLibrarianTurnSweep: async () => null,
}));
vi.mock("@/lib/librarian/retention", () => ({
  runLibrarianRetention: async () => null,
}));
vi.mock("@/lib/runs/cost-reconcile-sweep", () => ({
  reconcileTerminalCostRollups: async () => null,
}));
vi.mock("@/lib/execution-host", async (original) => ({
  ...(await original<typeof import("@/lib/execution-host")>()),
  executionHosts: { local: () => hosts.local() },
  ensureLocalExecutionDataPlane: async () => ({
    status: "registered",
    host: { id: hostId },
  }),
  executionCommandReconcilePass: async () => ({
    commands: { errors: [], impasse: null },
  }),
}));
vi.mock("@/lib/execution-host/events/stream-health", () => ({
  runEventStreamHealthSweep: async () => ({ errors: [] }),
}));
vi.mock("@/lib/gc/workspace-gc", () => ({
  runWorkspaceGcSweep: async () => null,
}));
vi.mock("@/lib/gc/workspace-reconciler", () => ({
  runWorkspaceReconciliationSweep: async () => null,
}));
vi.mock("@/lib/gc/revision-gc", () => ({
  runRevisionGcSweep: async () => null,
}));
vi.mock("@/lib/capabilities/cleanup", () => ({
  runCapabilitiesCleanupSweep: async () => null,
}));
vi.mock("@/lib/gc/ephemeral-agent-gc", () => ({
  runEphemeralAgentGcSweep: async () => null,
}));
vi.mock("@/lib/gc/context-mount-gc", () => ({
  runContextMountGcSweep: async () => null,
}));
vi.mock("@/lib/gc/agent-materialization-gc", () => ({
  runAgentMaterializationCleanupSweep: async () => null,
}));
vi.mock("@/lib/evaluations/evidence/gc", () => ({
  sweepEvaluationEvidence: async () => null,
}));
vi.mock("@/lib/gc/plain-agent-directory-gc", () => ({
  runPlainAgentDirectoryGcSweep: async () => null,
}));
vi.mock("@/lib/brain/decay", () => ({
  runBrainDecaySweep: async () => ({ errors: [] }),
}));
vi.mock("@/lib/brain/reindex", () => ({
  runBrainReindexSweep: async () => ({ errors: [] }),
}));
vi.mock("@/lib/notifications/digest-trigger", () => ({
  runDigestTrigger: async () => ({ errors: [] }),
  runDecisionsDeltaBackstop: async () => ({ errors: [] }),
}));

beforeAll(async () => {
  database = await startMainPostgresTestDb({ databaseName: "r9_a1_sweep" });
  db = database.db as unknown as Db;
  process.env.DB_URL = database.container.getConnectionUri();
  await db.insert(schema.users).values({ id: userId, email: "a1@test" });
  ({ hostId, fake, hosts } = await fakeExecutionHosts(db));
  await seedLibrarianPlatform(database.db);
}, 180_000);

afterAll(async () => {
  delete process.env.DB_URL;
  await database?.stop();
});

afterEach(async () => {
  for (const dispatch of Object.values(dispatched)) dispatch.mockClear();
  delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
  delete process.env.MAISTER_MAX_CONCURRENT_AGENTS;
  delete process.env.MAISTER_MAX_CONCURRENT_LIBRARIAN_TURNS;
  resetLibrarianConfigForTests();
  // Canonical evidence forbids ordinary cascade deletion. Retain the history
  // in this disposable database and remove every run from admission instead.
  await db.update(schema.runs).set({ status: "Abandoned" });
  await db.delete(schema.schedulerJobRuns);
  await db.delete(schema.schedulerJobs);
  await db.delete(schema.executionHostPressure);
  await db
    .update(schema.taskLaunchIntents)
    .set({
      state: "cancelled",
      stateVersion: sql`${schema.taskLaunchIntents.stateVersion} + 1`,
      reason: "test_cleanup",
      leaseToken: null,
      leaseExpiresAt: null,
    })
    .where(
      sql`${schema.taskLaunchIntents.state} IN ('queued','preparing','run_bound','held')`,
    );
});

async function seedCandidate(
  kind: "flow" | "scratch" | "agent",
  status: "Pending" | "NeedsInputIdle" | "Running" = "Pending",
): Promise<string> {
  const projectId = randomUUID();
  const runId = randomUUID();
  const startedAt = new Date(Date.now() - 100_000);
  const agentId = kind === "agent" ? `a1:${runId}` : null;
  const agentLinkId = kind === "agent" ? randomUUID() : null;

  await db.insert(schema.projects).values({
    id: projectId,
    slug: `a1-${runId}`,
    name: "A1",
    repoPath: `/tmp/a1-${runId}`,
    maisterYamlPath: "/tmp/maister.yaml",
    taskKey: `A${runId.slice(0, 7)}`.toUpperCase(),
  });
  if (agentId && agentLinkId) {
    await db.insert(schema.agents).values({
      id: agentId,
      packageName: "a1",
      versionLabel: "1.0.0",
      origin: "authored",
      name: "A1 Agent",
      description: "Scheduler admission test agent",
      workspace: "none",
      mode: "session",
      triggers: ["manual"],
      riskTier: "standard",
      sourcePath: "maister-agents/a1.md",
      enabled: true,
    });
    await db.insert(schema.agentProjectLinks).values({
      id: agentLinkId,
      agentId,
      projectId,
      enabled: true,
    });
  }
  await db.insert(schema.runs).values({
    id: runId,
    projectId,
    createdByUserId: userId,
    runKind: kind,
    status,
    flowVersion: "test",
    startedAt,
    ...(agentId && agentLinkId
      ? {
          agentId,
          sourceAgentId: agentId,
          agentLinkId,
          activitySortAt: startedAt,
          activityTimestampProvenance: "verified_creation" as const,
        }
      : {}),
    resumeRequestedAt:
      status === "NeedsInputIdle" ? new Date(Date.now() - 10_000) : null,
  });
  if (kind === "scratch")
    await db.insert(schema.scratchRuns).values({
      runId,
      projectId,
      createdByUserId: userId,
      initialPrompt: "A1",
      baseBranch: "main",
      baseCommit: "abc",
      dialogStatus: status === "NeedsInputIdle" ? "NeedsInput" : "Running",
    });
  if (kind === "agent" && status === "NeedsInputIdle") {
    await fakeExecutionHosts(db, { fake, runId });
    await db.transaction((tx) =>
      releaseAssignmentForRun(tx, runId, "checkpointed"),
    );
  }

  return runId;
}

async function statusOf(runId: string): Promise<string | undefined> {
  const [row] = await db
    .select({ status: schema.runs.status })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId));

  return row?.status;
}

async function tick(): Promise<void> {
  const result = await runSchedulerTick({ jobKind: "system_sweep" });

  expect(result).toMatchObject({
    attemptedCount: 1,
    succeededCount: 1,
    failedCount: 0,
  });
}

async function queueLibrarianTurn(): Promise<{
  occupiedId: string;
  turnId: string;
  runId: string;
}> {
  process.env.MAISTER_MAX_CONCURRENT_LIBRARIAN_TURNS = "1";
  resetLibrarianConfigForTests();
  const occupiedId = randomUUID();

  await db.insert(schema.runs).values({
    id: occupiedId,
    runKind: "librarian",
    createdByUserId: userId,
    persistent: true,
    agentWorkspace: "none",
    status: "Running",
    flowVersion: "librarian",
  });
  const ownerId = await seedActiveUser(database.db);
  const sent = await submitOwnerMessage(
    ownerId,
    { clientMessageId: randomUUID(), body: "queued", subject: null },
    { db, start: dispatched.librarian },
  );
  const [conversation] = await db
    .select()
    .from(schema.librarianConversations)
    .where(eq(schema.librarianConversations.userId, ownerId));

  expect(sent.turn?.status).toBe("admitted");
  expect(dispatched.librarian).not.toHaveBeenCalled();

  return { occupiedId, turnId: sent.turn!.id, runId: conversation!.runId! };
}

describe("A1 production tick admission backstop", () => {
  it.each(["Pending", "NeedsInputIdle"] as const)(
    "retries a flow %s SKIP LOCKED miss within one sweep without another freed slot",
    async (status) => {
      const runId = await seedCandidate("flow", status);
      const lock = await database.pool.connect();

      try {
        await lock.query("BEGIN");
        await lock.query("SELECT id FROM runs WHERE id=$1 FOR UPDATE", [runId]);
        expect(await promoteNextPending({ db })).toEqual({
          promotedRunId: null,
        });
        await lock.query("COMMIT");
        await tick();
        expect(await statusOf(runId)).toBe(
          status === "Pending" ? "Running" : "NeedsInput",
        );
        expect(
          (status === "Pending" ? dispatched.flow : dispatched.resume).mock
            .calls,
        ).toEqual([[runId]]);
      } finally {
        await lock.query("ROLLBACK");
        lock.release();
      }
    },
  );

  it("retries a scratch answered-idle row held by the actual stale prompt-owner application transaction", async () => {
    const runId = await seedCandidate("scratch", "Running");
    const [run] = await db
      .select()
      .from(schema.runs)
      .where(eq(schema.runs.id, runId));

    await seedWorkspace(database.db, {
      runId,
      projectId: run!.projectId!,
      worktreePath: `/tmp/a1-${runId}`,
      parentRepoPath: "/tmp",
    });
    const { hosts } = await fakeExecutionHosts(db, { fake, runId });
    const execution = await hosts.executionFor(runId);
    const session = await execution.client.createSession({
      stepId: "scratch",
      executor: { agent: "claude", model: "mock" },
    });

    await waitForPromptIncarnation(db, execution.client, session.hostSessionId);
    const prompt = await execution.client.prompt(
      session.hostSessionId,
      { stepId: "scratch", prompt: "old turn" },
      {
        admitOwner: (tx) =>
          admitScratchPrompt(tx, execution.client, session.hostSessionId, {
            variant: "initial",
          }),
      },
    );

    await expect
      .poll(
        async () =>
          (
            await db
              .select()
              .from(schema.executionCommands)
              .where(eq(schema.executionCommands.id, prompt.commandId))
          )[0]?.state,
      )
      .toBe("succeeded");
    await db.transaction(async (tx) => {
      await tx
        .update(schema.runs)
        .set({
          status: "NeedsInputIdle",
          resumeRequestedAt: new Date(),
          checkpointAt: new Date(),
        })
        .where(eq(schema.runs.id, runId));
      await tx
        .update(schema.scratchRuns)
        .set({ dialogStatus: "NeedsInput" })
        .where(eq(schema.scratchRuns.runId, runId));
      await releaseAssignmentForRun(tx, runId, "checkpointed");
    });
    await db.insert(schema.hitlRequests).values({
      id: randomUUID(),
      runId,
      stepId: "scratch",
      kind: "permission",
      prompt: "Approve",
      schema: {
        requestId: "parked",
        supervisorSessionId: session.hostSessionId,
      },
      response: { optionId: "allow" },
    });
    const barrier = await database.pool.connect();
    let applying: Promise<unknown> | undefined;

    try {
      await barrier.query("SELECT pg_advisory_lock(987321)");
      const pid = (
        await barrier.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")
      ).rows[0]!.pid;

      await database.pool.query(
        `CREATE FUNCTION a1_hold_application() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.id = '${prompt.commandId}' AND NEW.application_state = 'superseded' THEN PERFORM pg_advisory_xact_lock(987321); END IF; RETURN NEW; END $$; CREATE TRIGGER a1_hold_application BEFORE UPDATE ON execution_commands FOR EACH ROW EXECUTE FUNCTION a1_hold_application()`,
      );
      applying = applyPromptOwner({
        db: db as Db,
        owners: scratchPromptOwners,
        commandId: prompt.commandId,
        signal: new AbortController().signal,
      });
      await expect
        .poll(
          async () =>
            (
              await database.pool.query<{ count: number }>(
                "SELECT count(*)::int AS count FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
                [pid],
              )
            ).rows[0]!.count,
        )
        .toBe(1);
      expect(await promoteNextPending({ db })).toEqual({ promotedRunId: null });
      expect(await statusOf(runId)).toBe("NeedsInputIdle");
      await barrier.query("SELECT pg_advisory_unlock(987321)");
      expect(await applying).toBe("superseded");
      await tick();
      expect(await statusOf(runId)).toBe("Running");
      expect(dispatched.scratch).toHaveBeenCalledOnce();
      expect(dispatched.scratch.mock.calls[0]?.[0]).toMatchObject({ runId });
      const commands = await db
        .select()
        .from(schema.executionCommands)
        .where(eq(schema.executionCommands.runId, runId));

      expect(
        commands.filter((command) => command.kind === "session.prompt"),
      ).toHaveLength(1);
    } finally {
      await barrier.query("SELECT pg_advisory_unlock(987321)");
      barrier.release();
      await applying;
      await database.pool.query(
        "DROP TRIGGER IF EXISTS a1_hold_application ON execution_commands; DROP FUNCTION IF EXISTS a1_hold_application()",
      );
    }
  }, 60_000);

  it("drains C1 and C3 in the agent pool through its own dispatcher", async () => {
    const pending = await seedCandidate("agent");
    const idle = await seedCandidate("agent", "NeedsInputIdle");

    await tick();
    expect(dispatched.agent.mock.calls.map(([id]) => id).sort()).toEqual(
      [pending, idle].sort(),
    );
    expect(await statusOf(pending)).toBe("Running");
    expect(await statusOf(idle)).toBe("Running");
  });

  it("races the system sweep with two existing slot/owner retry gates without a second launch", async () => {
    const runId = await seedCandidate("flow");

    await Promise.all([
      tick(),
      promoteNextPending({ db }),
      promoteNextPending({ db }),
    ]);
    expect(dispatched.flow.mock.calls).toEqual([[runId]]);
    expect(await statusOf(runId)).toBe("Running");
  });

  it.each(["Pending", "NeedsInputIdle"] as const)(
    "reaches a later eligible %s candidate beyond permanently parent-cap-blocked rows",
    async (status) => {
      process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
      const parent = await seedCandidate("flow");

      await db
        .update(schema.runs)
        .set({
          status: "WaitingOnChildren",
          delegationBounds: {
            nodeId: "coordinator",
            nodeAttemptId: randomUUID(),
            engineMin: "3.7.0",
            source: "node",
            maxDepth: 3,
            maxFanout: 10,
            maxActiveChildren: 1,
            budget: null,
            declared: { max_active_children: 1 },
            instance: { maxDepth: 3, maxFanout: 10, flowPool: 1, agentPool: 2 },
          },
        })
        .where(eq(schema.runs.id, parent));
      const liveChild = await seedCandidate("agent", "Running");

      await db
        .update(schema.runs)
        .set({ parentRunId: parent })
        .where(eq(schema.runs.id, liveChild));
      const blocked = await Promise.all([
        seedCandidate("flow", status),
        seedCandidate("flow", status),
        seedCandidate("flow", status),
      ]);

      for (const runId of blocked)
        await db
          .update(schema.runs)
          .set({
            parentRunId: parent,
            startedAt: new Date(0),
            resumeRequestedAt: status === "NeedsInputIdle" ? new Date(0) : null,
          })
          .where(eq(schema.runs.id, runId));
      const eligible = await seedCandidate("flow", status);

      await database.pool.query(
        `INSERT INTO runs(id, project_id, created_by_user_id, run_kind, status, flow_version)
         SELECT 'a1-history-' || $1 || '-' || n, project_id, created_by_user_id, 'flow', 'Abandoned', 'test'
         FROM runs CROSS JOIN generate_series(1, 24000) n WHERE id = $1`,
        [eligible],
      );
      await database.pool.query("ANALYZE runs");
      const queries: Array<{ query: string; params: unknown[] }> = [];
      const originalDb = db;

      db = drizzle(database.pool, {
        schema,
        logger: {
          logQuery(query: string, params: unknown[]): void {
            if (
              query.includes('from "runs" left join "tasks"') &&
              query.includes(" order by ") &&
              query.includes(" limit ") &&
              params.includes("scratch")
            )
              queries.push({ query, params });
          },
        },
      });
      try {
        await tick();
      } finally {
        db = originalDb;
      }
      await db
        .update(schema.runs)
        .set({ status })
        .where(eq(schema.runs.id, eligible));
      for (const query of queries) {
        const result = await database.pool.query<{ "QUERY PLAN": unknown }>(
          `EXPLAIN (ANALYZE, BUFFERS, FORMAT JSON) ${query.query}`,
          query.params,
        );

        // eslint-disable-next-line no-console
        console.info(
          JSON.stringify({
            case: status,
            cardinality: 24000,
            query: query.query,
            plan: result.rows[0]?.["QUERY PLAN"],
          }),
        );
      }
      expect(queries).toHaveLength(2);
      await db
        .update(schema.runs)
        .set({ status: "Running" })
        .where(eq(schema.runs.id, eligible));
      expect(
        (status === "Pending" ? dispatched.flow : dispatched.resume).mock.calls,
      ).toEqual([[eligible]]);
      for (const runId of blocked) expect(await statusOf(runId)).toBe(status);
    },
  );

  it("reaches a later candidate beyond a shared tree held by a writer in the other pool", async () => {
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
    const root = await seedCandidate("flow");

    await db
      .update(schema.runs)
      .set({ status: "WaitingOnChildren" })
      .where(eq(schema.runs.id, root));
    const writer = await seedCandidate("agent", "Running");
    const blocked = await seedCandidate("flow");

    for (const runId of [writer, blocked])
      await db
        .update(schema.runs)
        .set({
          rootRunId: root,
          workspaceMode: "shared",
          startedAt: new Date(0),
        })
        .where(eq(schema.runs.id, runId));
    const eligible = await seedCandidate("flow");

    await tick();
    expect(dispatched.flow.mock.calls).toEqual([[eligible]]);
    expect(await statusOf(blocked)).toBe("Pending");
  });

  it("delegates the Librarian pool to its existing claim while racing a turn admission retry", async () => {
    process.env.MAISTER_MAX_CONCURRENT_LIBRARIAN_TURNS = "1";
    resetLibrarianConfigForTests();
    const ownerId = await seedActiveUser(database.db);
    const occupied = await seedCandidate("flow");

    await db
      .update(schema.runs)
      .set({
        runKind: "librarian",
        status: "Running",
        projectId: null,
        persistent: true,
        agentWorkspace: "none",
      })
      .where(eq(schema.runs.id, occupied));
    const sent = await submitOwnerMessage(
      ownerId,
      { clientMessageId: randomUUID(), body: "queued", subject: null },
      { db, start: dispatched.librarian },
    );

    expect(sent.turn?.status).toBe("admitted");
    expect(dispatched.librarian).not.toHaveBeenCalled();
    await db
      .update(schema.runs)
      .set({ status: "Abandoned" })
      .where(eq(schema.runs.id, occupied));
    await Promise.all([
      tick(),
      promoteNextLibrarianTurn({ db, start: dispatched.librarian }),
    ]);
    expect(dispatched.librarian.mock.calls).toEqual([[sent.turn!.id]]);
  });

  it("admits a queued Librarian turn through the routed system sweep alone", async () => {
    const queued = await queueLibrarianTurn();

    await db
      .update(schema.runs)
      .set({ status: "Abandoned" })
      .where(eq(schema.runs.id, queued.occupiedId));
    await tick();
    expect(dispatched.librarian.mock.calls).toEqual([[queued.turnId]]);
    expect(await statusOf(queued.runId)).toBe("Running");
  });

  it.each(["flow", "agent", "librarian"] as const)(
    "keeps the %s pool's queue behind its live capacity",
    async (pool) => {
      let runId: string;

      if (pool === "librarian") {
        runId = (await queueLibrarianTurn()).runId;
      } else {
        process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
        process.env.MAISTER_MAX_CONCURRENT_AGENTS = "1";
        await seedCandidate(pool, "Running");
        runId = await seedCandidate(pool);
      }
      await tick();
      expect(await statusOf(runId)).toBe("Pending");
      for (const dispatch of Object.values(dispatched))
        expect(dispatch).not.toHaveBeenCalled();
    },
  );

  it.each(["flow", "agent", "librarian"] as const)(
    "leaves %s queued while host pressure fences admission",
    async (pool) => {
      let runId: string;

      if (pool === "librarian") {
        const ownerId = await seedActiveUser(database.db);

        await recordHostPressureRefusal(db, hostId);
        const sent = await submitOwnerMessage(
          ownerId,
          { clientMessageId: randomUUID(), body: "pressure", subject: null },
          { db, start: dispatched.librarian },
        );
        const [conversation] = await db
          .select()
          .from(schema.librarianConversations)
          .where(eq(schema.librarianConversations.userId, ownerId));

        expect(sent.turn?.status).toBe("admitted");
        runId = conversation!.runId!;
      } else {
        runId = await seedCandidate(pool);
        await recordHostPressureRefusal(db, hostId);
      }
      await tick();
      expect(await statusOf(runId)).toBe("Pending");
      expect(
        Object.values(dispatched)
          .map((dispatch) => dispatch.mock.calls.length)
          .reduce((total, count) => total + count, 0),
      ).toBe(0);
    },
  );

  it(
    "IT-EDGE-DTA-02: recovers blocked queues without cross-pool starvation, poison livelock, or lost host ownership, and wakes on cap increase and slot release",
    async () => {
      const prevWorktreesRoot = process.env.MAISTER_WORKTREES_ROOT;
      const prevRuntimeRoot = process.env.MAISTER_RUNTIME_ROOT;
      const root = await mkdtempReal("edge-dta-02-");
      // Reserve two pool slots per link so each attachment tested below can fill independently.
      process.env.MAISTER_MAX_CONCURRENT_AGENTS = "4";
      const worktreesDir = path.join(root, "worktrees");

      await mkdir(worktreesDir, { recursive: true });
      process.env.MAISTER_WORKTREES_ROOT = worktreesDir;
      process.env.MAISTER_RUNTIME_ROOT = root;

      try {
        const fixture = await seedTaskLaunchFixture(database, root);

        sessionUserId = fixture.userId;
        await db
          .update(schema.platformAcpRunners)
          .set({
            adapter: "claude",
            capabilityAgent: "claude",
            model: "claude-sonnet-4-6",
            provider: { kind: "anthropic" },
          })
          .where(eq(schema.platformAcpRunners.id, fixture.runnerId));

        const pkgDir = path.join(root, "edge-dta02-pkg");

        await mkdir(path.join(pkgDir, "maister-agents"), { recursive: true });
        const agentAPath = path.join(pkgDir, "maister-agents", "agent-a.md");
        const agentBPath = path.join(pkgDir, "maister-agents", "agent-b.md");

        await writeFile(
          agentAPath,
          "---\nname: Agent A\ndescription: saturated agent\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nWork as Agent A.\n",
        );
        await writeFile(
          agentBPath,
          "---\nname: Agent B\ndescription: peer agent\nkind: code_delivery\nworkspace: worktree\nmode: session\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nWork as Agent B.\n",
        );

        const installId = randomUUID();
        const agentA = "edge-dta02-pkg:agent-a";
        const agentB = "edge-dta02-pkg:agent-b";
        const linkA = randomUUID();
        const linkB = randomUUID();

        await database.pool.query(
          "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','edge-dta02-pkg','v1','rev-1','{}','digest',$2,'Installed','trusted')",
          [installId, pkgDir],
        );
        await database.pool.query(
          "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'edge-dta02-pkg')",
          [randomUUID(), fixture.projectId, installId],
        );
        await database.pool.query(
          "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'edge-dta02-pkg','v1','authored','Agent A','saturated','worktree','session','[\"manual\"]','read_only',$2,true),($3,'edge-dta02-pkg','v1','authored','Agent B','peer','worktree','session','[\"manual\"]','read_only',$4,true)",
          [agentA, agentAPath, agentB, agentBPath],
        );
        await db.insert(schema.agentProjectLinks).values([
          {
            id: linkA,
            agentId: agentA,
            projectId: fixture.projectId,
            enabled: true,
            taskParticipation: "manual",
            maxConcurrentRuns: 2,
          },
          {
            id: linkB,
            agentId: agentB,
            projectId: fixture.projectId,
            enabled: true,
            taskParticipation: "manual",
            maxConcurrentRuns: 2,
          },
        ]);

        // 1. Occupy 1 slot on linkA with a Running run, then claim one intent into preparing
        //    with a real short lease and lower linkA cap to 1 so the expired preparing claim
        //    must recover cleanly to queued without losing its preparationIdentity/host owner.
        const occupiedRunA = randomUUID();

        await db.insert(schema.runs).values({
          id: occupiedRunA,
          projectId: fixture.projectId,
          createdByUserId: userId,
          runKind: "agent",
          agentId: agentA,
          sourceAgentId: agentA,
          agentLinkId: linkA,
          agentKind: "code_delivery",
          agentWorkspace: "worktree",
          status: "Running",
          flowVersion: "agent",
          flowRevision: "manual",
          startedAt: new Date(Date.now() - 60_000),
          launchedAt: new Date(Date.now() - 60_000),
          activitySortAt: new Date(Date.now() - 60_000),
          activityTimestampProvenance: "launch",
        });

        const principal = await interactiveTaskLaunchPrincipal();
        let taskNumber = 100;

        const acceptAgentTask = async (linkId: string, title: string) => {
          const taskId = randomUUID();

          taskNumber += 1;
          await insertAssignedTask(db, {
            id: taskId,
            projectId: fixture.projectId,
            number: taskNumber,
            title,
            prompt: `Prompt for ${title}`,
            assignedAgentLinkId: linkId,
            targetRevision: 1,
            targetSource: "explicit",
          });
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

          return { taskId, intentId: receipt.intentId };
        };

        const expiredPrep = await acceptAgentTask(linkA, "Expired preparing A");
        const expiredClaim = await claimTaskLaunchIntent(db, expiredPrep.intentId);

        expect(expiredClaim).not.toBeNull();
        const [expiredPrepBefore] = await db
          .select({
            effectiveExecutionHostId:
              schema.taskLaunchIntents.effectiveExecutionHostId,
          })
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, expiredPrep.intentId));

        await db.transaction(async (tx) => {
          await declareStageDPlacementWriter(tx);
          await tx
            .update(schema.taskLaunchIntents)
            .set({
              leaseExpiresAt: sql`clock_timestamp() + interval '100 milliseconds'`,
            })
            .where(eq(schema.taskLaunchIntents.id, expiredPrep.intentId));
        });
        await db
          .update(schema.agentProjectLinks)
          .set({ maxConcurrentRuns: 1 })
          .where(eq(schema.agentProjectLinks.id, linkA));
        await expect
          .poll(
            async () => {
              const [row] = await db
                .select({
                  expired: sql<boolean>`${schema.taskLaunchIntents.leaseExpiresAt} <= clock_timestamp()`,
                })
                .from(schema.taskLaunchIntents)
                .where(eq(schema.taskLaunchIntents.id, expiredPrep.intentId));

              return row?.expired === true;
            },
            { timeout: 5_000, interval: 25 },
          )
          .toBe(true);

        // 2. Seed 26 older queued agent intents on saturated linkA (fills the entire 25-row page!).
        const saturatedAIntents: Array<{ taskId: string; intentId: string }> = [];

        for (let i = 0; i < 26; i += 1) {
          const created = await acceptAgentTask(linkA, `Saturated A #${i + 1}`);

          saturatedAIntents.push(created);
          await db
            .update(schema.taskLaunchIntents)
            .set({
              dueAt: new Date(Date.now() - (120_000 - i * 1_000)),
            })
            .where(eq(schema.taskLaunchIntents.id, created.intentId));
        }

        // 3. Seed a poison intent on linkB (older dueAt than healthy peer B) whose settings
        //    break preparation (paused task after acceptance -> held, or broken target -> held)
        //    plus a healthy peer intent on linkB and an eligible Flow intent (newer dueAt!).
        const poisonB = await acceptAgentTask(linkB, "Poison intent B");

        await db
          .update(schema.tasks)
          .set({ queuePaused: true })
          .where(eq(schema.tasks.id, poisonB.taskId));
        await db
          .update(schema.taskLaunchIntents)
          .set({ dueAt: new Date(Date.now() - 30_000) })
          .where(eq(schema.taskLaunchIntents.id, poisonB.intentId));

        const healthyB = await acceptAgentTask(linkB, "Healthy peer B");

        await db
          .update(schema.taskLaunchIntents)
          .set({ dueAt: new Date(Date.now() - 10_000) })
          .where(eq(schema.taskLaunchIntents.id, healthyB.intentId));

        const flowTaskId = randomUUID();

        taskNumber += 1;
        await db.insert(schema.tasks).values({
          id: flowTaskId,
          projectId: fixture.projectId,
          number: taskNumber,
          title: "Eligible flow task behind 26 saturated agents",
          prompt: "Run flow",
          flowId: fixture.flowId,
          targetRevision: 1,
          targetSource: "explicit",
        });
        const flowToken = await taskLaunchSettingsToken(db, flowTaskId);
        const flowReceipt = await acceptInteractiveTaskLaunch(
          db,
          principal,
          {
            taskId: flowTaskId,
            expectedTaskRevision: 0,
            expectedSettingsToken: flowToken,
            expectedTargetRevision: 1,
          },
          randomUUID(),
        );

        await db
          .update(schema.taskLaunchIntents)
          .set({ dueAt: new Date(Date.now() - 5_000) })
          .where(eq(schema.taskLaunchIntents.id, flowReceipt.intentId));

        // 4. Reconcile with limit=25: MUST NOT starve the flow pool OR healthy peer B!
        await reconcileTaskLaunchIntents(db, 25);

        const [flowAfter] = await db
          .select()
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, flowReceipt.intentId));

        expect(flowAfter?.state).toBe("run_bound");
        expect(flowAfter?.dispatchCommittedAt).not.toBeNull();
        expect(dispatched.flow).toHaveBeenCalledWith(flowAfter!.runId);

        const [healthyBAfter] = await db
          .select()
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, healthyB.intentId));

        expect(healthyBAfter?.state).toBe("run_bound");
        expect(healthyBAfter?.runId).toBeTruthy();
        expect(await statusOf(healthyBAfter!.runId!)).toBe("Running");
        expect(dispatched.agent).toHaveBeenCalledWith(
          healthyBAfter!.runId,
          expect.anything(),
        );

        const [expiredPrepAfter] = await db
          .select()
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, expiredPrep.intentId));

        expect(expiredPrepAfter?.state).toBe("queued");
        expect(expiredPrepAfter?.reason).toBe(ATTACHMENT_CAPACITY_WAIT_REASON);
        expect(expiredPrepAfter?.preparationIdentity?.runId).toBe(
          expiredClaim!.identity.runId,
        );
        expect(expiredPrepAfter?.effectiveExecutionHostId).toBe(
          expiredPrepBefore?.effectiveExecutionHostId ?? null,
        );

        const [poisonBAfter] = await db
          .select()
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, poisonB.intentId));

        expect(poisonBAfter?.state).toBe("held");

        // Crash a real binding transaction twice. Each retry must retain the
        // allocation and wait for its own later deadline before another claim.
        const transient = await acceptAgentTask(linkB, "Retry after a transient database failure");
        await database.pool.query(`
          CREATE FUNCTION fail_transient_binding() RETURNS trigger LANGUAGE plpgsql AS $$
          BEGIN
            RAISE EXCEPTION 'transient binding failure' USING ERRCODE='40001';
          END $$;
          CREATE TRIGGER transient_binding BEFORE INSERT ON runs
            FOR EACH ROW WHEN (NEW.task_id = '${transient.taskId}') EXECUTE FUNCTION fail_transient_binding();
        `);
        try {
          let reservedId: string | undefined;
          for (const attempt of [1, 2]) {
            await prepareTaskLaunchIntent(db, transient.intentId);
            const [waiting] = await db.select().from(schema.taskLaunchIntents)
              .where(eq(schema.taskLaunchIntents.id, transient.intentId));
            expect(waiting).toMatchObject({ state: "queued", attempts: attempt, leaseToken: null });
            expect(waiting.dueAt!.getTime() - waiting.updatedAt.getTime()).toBeCloseTo(1_000 * attempt, -1);
            reservedId ??= waiting.preparationIdentity?.runId;
            expect(reservedId).toBeTruthy();
            expect(waiting.preparationIdentity?.runId).toBe(reservedId);
            expect(await claimTaskLaunchIntent(db, transient.intentId)).toBeNull();
            await db.update(schema.taskLaunchIntents).set({ dueAt: sql`clock_timestamp()` })
              .where(eq(schema.taskLaunchIntents.id, transient.intentId));
          }
        } finally {
          await database.pool.query("DROP TRIGGER transient_binding ON runs; DROP FUNCTION fail_transient_binding()");
        }
        expect((await prepareTaskLaunchIntent(db, transient.intentId)).state).toBe("run_bound");
        await reconcileTaskLaunchIntents(db, 25);

        // 5. With ONLY saturated linkA queued intents remaining, readPoolWork("agent") MUST
        //    report due=false so the worker does not hot-loop saturated attachments.
        const agentWorkWhileSaturated = await readPoolWork(db, "agent");

        expect(agentWorkWhileSaturated.due).toBe(false);

        // 6. Blocker visibility: receipt, scheduler queue overview, and Work table surface
        //    the exact launch_attachment_capacity_wait reason.
        const [firstSatRow] = await db
          .select()
          .from(schema.taskLaunchIntents)
          .where(eq(schema.taskLaunchIntents.id, saturatedAIntents[0]!.intentId));
        const satReceipt = await readTaskLaunchReceipt(db, firstSatRow!);

        expect(satReceipt.queueReason).toBe(ATTACHMENT_CAPACITY_WAIT_REASON);
        expect(satReceipt.reason).toBe(ATTACHMENT_CAPACITY_WAIT_REASON);

        const schedulerQueue = await listSchedulerTaskLaunchQueueRows({
          db,
          projectId: fixture.projectId,
          pool: "agent",
        });
        const satQueueRow = schedulerQueue.find(
          (row) => row.intentId === saturatedAIntents[0]!.intentId,
        );

        expect(satQueueRow?.blockerReason).toBe(
          ATTACHMENT_CAPACITY_WAIT_REASON,
        );

        const workTable = await getWorkTable({
          id: fixture.userId,
          role: "admin",
        });
        const satWorkRow = workTable.rows.find(
          (row) => row.taskId === saturatedAIntents[0]!.taskId,
        );

        expect(satWorkRow?.launchBlockerReason).toBe(
          ATTACHMENT_CAPACITY_WAIT_REASON,
        );

        // 7. Installed per-pool worker wakes on cap increase (1 -> 2) and on slot release,
        //    dispatching waiting linkA intents automatically without oversubscribing.
        const worker = startTaskLaunchWorker({ db });

        try {
          await updateAgentLink(
            {
              projectId: fixture.projectId,
              agentId: agentA,
              patch: { maxConcurrentRuns: 2 },
            },
            db,
          );

          await expect
            .poll(
              async () => {
                const runningOnA = await db
                  .select({ id: schema.runs.id })
                  .from(schema.runs)
                  .where(
                    and(
                      eq(schema.runs.agentLinkId, linkA),
                      eq(schema.runs.status, "Running"),
                    ),
                  );

                return runningOnA.length;
              },
              { timeout: 10_000 },
            )
            .toBe(2);

          // Free occupiedRunA and verify the worker immediately wakes and fills slot 2 again.
          await db
            .update(schema.runs)
            .set({ status: "NeedsInputIdle", checkpointAt: new Date() })
            .where(eq(schema.runs.id, occupiedRunA));
          await releaseSlotOnIdle({ db, runId: occupiedRunA });

          await expect
            .poll(
              async () => {
                const runningOnA = await db
                  .select({ id: schema.runs.id })
                  .from(schema.runs)
                  .where(
                    and(
                      eq(schema.runs.agentLinkId, linkA),
                      eq(schema.runs.status, "Running"),
                    ),
                  );

                return runningOnA.length;
              },
              { timeout: 10_000 },
            )
            .toBe(2);
        } finally {
          await worker.stop();
        }
      } finally {
        sessionUserId = userId;
        if (prevWorktreesRoot === undefined)
          delete process.env.MAISTER_WORKTREES_ROOT;
        else process.env.MAISTER_WORKTREES_ROOT = prevWorktreesRoot;
        if (prevRuntimeRoot === undefined)
          delete process.env.MAISTER_RUNTIME_ROOT;
        else process.env.MAISTER_RUNTIME_ROOT = prevRuntimeRoot;
        await rm(root, { recursive: true, force: true });
      }
    },
    60_000,
  );

  it("does not skip a NeedsInputIdle agent candidate while another transaction holds FOR KEY SHARE on runs", async () => {
    const runId = await seedCandidate("agent", "NeedsInputIdle");
    const fkHolder = await database.pool.connect();

    try {
      await fkHolder.query("BEGIN");
      await fkHolder.query("SELECT id FROM runs WHERE id = $1 FOR KEY SHARE", [
        runId,
      ]);

      const promoted = await promoteNextPending({
        db,
        pool: "agent",
        startAgentRun: async () => {},
      });

      expect(promoted.promotedRunId).toBe(runId);
      expect(await statusOf(runId)).toBe("Running");
    } finally {
      await fkHolder.query("ROLLBACK").catch(() => {});
      fkHolder.release();
    }
  });
});
