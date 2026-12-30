// ADR-166 T4.1 — flow launch + runner-agent + runner-graph through the
// execution-host seam (P1–P4). P1 drives the real `launchRun`; P2–P4 drive the
// graph runner over a fake host scripted turn by turn.

import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { rename, rm } from "node:fs/promises";

import { eq, sql } from "drizzle-orm";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import {
  seedAcceptedRepositoryQualification,
  createEngineFixtureRepository,
  isolateEngineFixtureFilesystem,
} from "@/test-support/repository-qualification";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  getActiveAssignment,
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { claimAgentResumeSlot } from "@/lib/services/hitl";
import { listCommandsForRun } from "@/lib/execution-host/commands";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { runFlow } from "@/lib/flows/runner";
import { startFlowContinuationWorker } from "@/lib/flows/graph/continuation-worker";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { runSweepTick } from "@/lib/runs/keepalive-sweeper";
import {
  launchQualifiedEngineRun as launchRun,
  acceptQualifiedEngineFixture,
} from "@/test-support/launch-engine-response";
import { dispatchBoundTaskLaunchIntent, prepareTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { getRunDetail } from "@/lib/queries/run";
import { acceptAgentMessage } from "@/lib/agents/turns";
import { claimAgentMessage } from "@/lib/agents/turn-claim";
import { localHost } from "@/lib/execution-host/resolver";
import { applyHostPressureSample } from "@/lib/scheduler/system-sweeps";
import { promoteNextPending, tryStartRun } from "@/lib/scheduler";
import { UPGRADE_MAINTENANCE_ENV } from "@/lib/maintenance/upgrade-fence";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { fakeGraphHosts } from "@/test-support/fake-execution-host";
import { seedGraphRun } from "@/test-support/graph-run-seed";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  readyExecutionHostCapabilities,
  readySupervisorHealth,
  type ReadySupervisorHealth,
} from "@/test-support/supervisor-health-fixture";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
const repositories: string[] = [];
let restoreEngineRuntime: (() => Promise<void>) | undefined;
let db: NodePgDatabase;

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

const workspacePreparation = vi.hoisted(() => ({ advertised: false }));

vi.mock("@/lib/supervisor-client", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/supervisor-client")>();

  return {
    ...actual,
    checkSupervisorHealth: async () => readySupervisorHealth(),
    getExecutionHostCapabilities: async () => ({
      ...readyExecutionHostCapabilities(),
      ...(workspacePreparation.advertised
        ? { workspaceProtocol: [1] }
        : {}),
    }),
    resolveWorkspaceRevision: async (repositoryId: string, ref: string, pinnedCommit?: string) => {
      if (!workspacePreparation.advertised)
        return actual.resolveWorkspaceRevision(repositoryId, ref, pinnedCommit);
      const [repository] = await testDatabase.db.select({ path: schemaModule.projects.repoPath })
        .from(schemaModule.projects).where(eq(schemaModule.projects.id, repositoryId));
      if (!repository?.path) throw new Error("Unexpected repository in addressed launch fixture");
      const commit = execFileSync("git", ["-C", repository.path, "rev-parse", "--verify", ref], { encoding: "utf8" }).trim();
      return { repositoryId, ref, commit, ...(pinnedCommit ? { pinnedCommit } : {}) };
    },
  };
});

vi.mock("@/lib/worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktree")>();

  return {
    ...actual,
    listBranches: async () => ["main"],
    listRemoteUrls: async () => [],
  };
});

const pressureDispatch = vi.hoisted(() => ({
  ids: null as string[] | null,
  active: new Set<Promise<void>>(),
}));

vi.mock("@/lib/flows/runner", async (original) => {
  const actual = await original<typeof import("@/lib/flows/runner")>();

  return {
    ...actual,
    runFlow: async (...args: Parameters<typeof actual.runFlow>) => {
      if (pressureDispatch.ids) {
        pressureDispatch.ids.push(args[0]);

        return;
      }

      const active = actual.runFlow(...args);

      pressureDispatch.active.add(active);
      try {
        return await active;
      } finally {
        pressureDispatch.active.delete(active);
      }
    },
  };
});

// P1–P4 keep every launch queued; the ADR-183 fence cases drive the real
// admission.
const scheduling = vi.hoisted(() => ({ real: false }));
// ADR-183 W2 for a REFUSED create (review P5b): the named run's first park
// transaction throws inside the driver.
const parkFault = vi.hoisted(() => ({ runId: null as string | null }));

vi.mock("@/lib/runs/node-interrupt", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/runs/node-interrupt")>();

  return {
    ...actual,
    parkNodeForHostPressure: async (
      args: Parameters<typeof actual.parkNodeForHostPressure>[0],
    ) => {
      if (parkFault.runId === args.runId) {
        parkFault.runId = null;
        throw new Error("injected: the park transaction failed");
      }

      return actual.parkNodeForHostPressure(args);
    },
  };
});

vi.mock("@/lib/scheduler", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/scheduler")>();

  return {
    ...actual,
    tryStartRun: async (...args: Parameters<typeof actual.tryStartRun>) =>
      scheduling.real
        ? actual.tryStartRun(...args)
        : { started: false, queuePosition: 1 },
  };
});

const instructManifest = {
  schemaVersion: 1,
  name: "Instruct",
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "done" },
      settings: { enforcement: { mcps: "instruct" } },
    },
  ],
};

const agentFlow = {
  schemaVersion: 1,
  name: "g",
  compat: { engine_min: "1.1.0" },
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "done" },
    },
  ],
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until<T>(
  read: () => Promise<T | null | undefined | false>,
  timeoutMs = 10_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const value = await read();

    if (value) return value as T;
    if (Date.now() > deadline) throw new Error("condition never met");
    await sleep(25);
  }
}

async function seedLaunchableTask(manifest: unknown = instructManifest): Promise<{ taskId: string }> {
  const projectId = randomUUID();
  const slug = `lp-${projectId.slice(0, 8)}`;
  const revisionId = randomUUID();
  const flowId = randomUUID();
  const taskId = randomUUID();

  const repoPath = await createEngineFixtureRepository();

  repositories.push(repoPath);
  await db.insert(schema.projects).values({
    taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: slug,
    repoPath,
    mainBranch: "main",
    maisterYamlPath: `/repos/${slug}/maister.yaml`,
  });
  await db.insert(schema.flowRevisions).values({
    id: revisionId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    versionLabel: "v1.0.0",
    resolvedRevision: projectId.replace(/-/g, "").padEnd(40, "x").slice(0, 40),
    manifestDigest: `digest-${projectId}`,
    manifest,
    schemaVersion: 1,
    installedPath: `${repoPath}/.fixture-flow`,
    setupStatus: "not_required",
    packageStatus: "Installed",
  });
  await db.insert(schema.flows).values({
    id: flowId,
    projectId,
    flowRefId: "bugfix",
    source: "github.com/x/y",
    version: "v1.0.0",
    installedPath: `${repoPath}/.fixture-flow`,
    manifest,
    schemaVersion: 1,
    enabledRevisionId: revisionId,
    enablementState: "Enabled",
    trustStatus: "trusted_by_policy",
  });
  await db.insert(schema.tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "launch task",
    prompt: "do it",
    flowId,
  });

  await seedAcceptedRepositoryQualification(testDatabase.db, projectId, taskId);

  return { taskId };
}

async function runsForTask(taskId: string) {
  return (await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.taskId, taskId))) as unknown as Array<{
    id: string;
    status: string;
    executionAssignmentId: string | null;
  }>;
}

async function runStatus(runId: string): Promise<string> {
  const rows = (await db
    .select({ status: schema.runs.status })
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))) as Array<{ status: string }>;

  return rows[0].status;
}

async function attemptsFor(runId: string) {
  return (await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.runId, runId))) as unknown as Array<{
    nodeId: string;
    status: string;
    executionAssignmentId: string | null;
  }>;
}

async function sessionFor(runId: string) {
  const rows = (await db
    .select()
    .from(schema.runSessions)
    .where(eq(schema.runSessions.runId, runId))) as unknown as Array<{
    hostSessionId: string | null;
    acpSessionId: string | null;
    executionAssignmentId: string | null;
  }>;

  return rows[0] ?? null;
}

beforeAll(async () => {
  restoreEngineRuntime = await isolateEngineFixtureFilesystem();
  testDatabase = await startMainPostgresTestDb({
    databaseName: "eh_launch_paths_test",
  });
  await declareCurrentTestDatabaseWriter(testDatabase);
  db = testDatabase.db;
  await db
    .insert(schema.platformAcpRunners)
    .values(testPlatformRunnerRow("claude-default", "claude"));
  await db.insert(schema.platformRuntimeSettings).values({
    id: "singleton",
    defaultRunnerId: "claude-default",
  });
  resetRegistrarStateForTests();
  resetResolverForTests();
}, 180_000);

async function drainTrackedGraphDrivers(): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;

  try {
    await Promise.race([
      (async () => {
        while (pressureDispatch.active.size > 0)
          await Promise.allSettled([...pressureDispatch.active]);
      })(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new Error(
                "Execution-host fixture graph drivers did not drain before teardown",
              ),
            ),
          20_000,
        );
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

afterEach(drainTrackedGraphDrivers);

afterAll(async () => {
  const failures: unknown[] = [];

  try {
    await drainTrackedGraphDrivers();
  } catch (error) {
    failures.push(error);
  }
  const cleanups = await Promise.allSettled([
    restoreEngineRuntime?.(),
    testDatabase?.stop(),
    ...repositories.map((repo) => rm(repo, { recursive: true, force: true })),
  ]);

  for (const result of cleanups)
    if (result.status === "rejected") failures.push(result.reason);
  if (failures.length > 0)
    throw new AggregateError(
      failures,
      "Execution-host fixture teardown failed",
    );
});

// These run before P2–P4, whose fake host replaces the registered local host.
describe("ADR-183 D5a — the host-pressure admission fence", () => {
  it("a launch while the host is pressured keeps its accepted intent queued without a Run; the sweep clear binds and starts it", async () => {
    const hostId = await setHostPressure(new Date(Date.now() - 5_000));

    scheduling.real = true;
    try {
      const { taskId } = await seedLaunchableTask();
      const { receipt } = await acceptQualifiedEngineFixture(
        { taskId },
        { authorize: async () => {} },
        testDatabase.db,
      );

      expect(
        await prepareTaskLaunchIntent(testDatabase.db, receipt.intentId),
      ).toMatchObject({ state: "queued", runId: null });
      expect(await runsForTask(taskId)).toEqual([]);
      const [task] = await db
        .select({ status: schema.tasks.status })
        .from(schema.tasks)
        .where(eq(schema.tasks.id, taskId));

      expect(task.status).toBe("Backlog");

      // A freed slot while the record is set admits nothing.
      const dispatched: string[] = [];

      pressureDispatch.ids = dispatched;
      const runFlow = async (id: string) => {
        dispatched.push(id);
      };

      expect(await promoteNextPending({ db: db as never, runFlow })).toEqual({
        promotedRunId: null,
      });
      // A pressured sample keeps the record and admits nothing either.
      expect(
        await applyHostPressureSample(healthSample(true), { runFlow }),
      ).toMatchObject({ hostId, transition: "held", promoted: 0 });
      expect(await runsForTask(taskId)).toEqual([]);

      // The host reports it caught up: the clear lifts the fence AND starts the
      // work it queued.
      const cleared = await applyHostPressureSample(healthSample(false), {
        runFlow,
      });

      expect(cleared).toMatchObject({ hostId, transition: "cleared" });
      expect(cleared?.promoted).toBeGreaterThanOrEqual(1);
      expect(await hostPressuredSince(hostId)).toBeNull();
      const [launched] = await runsForTask(taskId);

      expect(launched).toBeTruthy();
      expect(await runStatus(launched.id)).toBe("Running");
      expect(
        await getActiveAssignment(testDatabase.db, launched.id),
      ).toMatchObject({ epoch: 1, state: "active", placementReason: "launch" });
      expect((await getRunDetail(launched.id))?.queueReason).toBeNull();
      await until(async () => dispatched.includes(launched.id));
    } finally {
      pressureDispatch.ids = null;
      scheduling.real = false;
      await setHostPressure(null);
    }
  }, 60_000);

  it("the agent pool is fenced the same way: a launch queues, a turn claim defers, and both admit after the clear", async () => {
    const hostId = await setHostPressure(new Date(Date.now() - 5_000));
    const pendingRunId = await seedPendingAgentRun();
    const idleRunId = randomUUID();

    await db.insert(schema.runs).values({
      id: idleRunId,
      runKind: "agent",
      flowVersion: "agent",
      flowRevision: "manual",
      status: "NeedsInputIdle",
      persistent: true,
    });
    await db.insert(schema.runSessions).values({
      id: randomUUID(),
      runId: idleRunId,
      sessionName: "default",
      acpSessionId: `acp-${idleRunId}`,
    });
    const host = await localHost({ db: db as never, force: true });

    scheduling.real = true;
    try {
      expect(
        await tryStartRun(pendingRunId, { db: db as never }),
      ).toMatchObject({ started: false, queueReason: "host_pressured" });
      const turn = await acceptAgentMessage(
        db as never,
        idleRunId,
        "while pressured",
      );

      expect(await claimAgentMessage(db as never, turn.id, host)).toMatchObject(
        { kind: "queued", reason: "capacity" },
      );
      expect(await runStatus(idleRunId)).toBe("NeedsInputIdle");

      // The claim is a request-path admission: once the record is clear it
      // binds on the next attempt.
      await setHostPressure(null);
      expect(await claimAgentMessage(db as never, turn.id, host)).toMatchObject(
        { kind: "claimed", turn: { id: turn.id } },
      );
      await db
        .update(schema.runs)
        .set({ status: "Done" })
        .where(eq(schema.runs.id, idleRunId));

      // The queued launch waits for the sweep's clear.
      await setHostPressure(new Date(Date.now() - 5_000));
      const started: string[] = [];
      const cleared = await applyHostPressureSample(healthSample(false), {
        startAgentRun: async (id: string) => {
          started.push(id);
        },
        runFlow: async () => {},
      });

      expect(cleared).toMatchObject({ hostId, transition: "cleared" });
      expect(await runStatus(pendingRunId)).toBe("Running");
      await until(async () => started.includes(pendingRunId));
    } finally {
      scheduling.real = false;
      await setHostPressure(null);
      await db
        .update(schema.runs)
        .set({ status: "Done" })
        .where(eq(schema.runs.id, pendingRunId));
      await db
        .update(schema.runs)
        .set({ status: "Done" })
        .where(eq(schema.runs.id, idleRunId));
    }
  }, 60_000);

  it("T4.0: an idle resume is fenced like a launch — it queues while pressured and the clear promotes it (flow and agent)", async () => {
    const hostId = await setHostPressure(new Date(Date.now() - 5_000));
    const host = await localHost({ db: db as never, force: true });
    const seedIdle = async (runKind: "flow" | "agent") => {
      const runId = randomUUID();

      await db.insert(schema.runs).values({
        id: runId,
        runKind,
        flowVersion: runKind === "agent" ? "agent" : "v1.0.0",
        flowRevision: "manual",
        status: "NeedsInputIdle",
        persistent: runKind === "agent",
        checkpointAt: new Date(),
      });
      await db.insert(schema.runSessions).values({
        id: randomUUID(),
        runId,
        sessionName: "default",
        acpSessionId: `acp-${runId}`,
      });
      // The parked generation a resume continues from.
      await db.transaction(async (tx) => {
        await mintAssignment(tx as never, {
          runId,
          hostId: host.id,
          reason: "launch",
        });
        await releaseAssignmentForRun(tx as never, runId, "checkpointed");
      });

      return runId;
    };
    const agentRunId = await seedIdle("agent");
    const flowRunId = await seedIdle("flow");

    try {
      // The agent's resume claim reads the fenced cap: queued, still parked.
      expect(
        await claimAgentResumeSlot(db as never, agentRunId, hosts()),
      ).toEqual({ outcome: "queued" });
      expect(await runStatus(agentRunId)).toBe("NeedsInputIdle");
      // A flow resume queued earlier (at cap) is not promoted while fenced.
      await db
        .update(schema.runs)
        .set({ resumeRequestedAt: new Date() })
        .where(eq(schema.runs.id, flowRunId));
      const resumed: string[] = [];
      const started: string[] = [];
      const dispatch = {
        runFlow: async () => {},
        resumeRun: async (id: string) => {
          resumed.push(id);
        },
        startAgentRun: async (id: string) => {
          started.push(id);
        },
      };

      expect(
        await promoteNextPending({ db: db as never, ...dispatch }),
      ).toEqual({ promotedRunId: null });
      expect(
        await promoteNextPending({
          db: db as never,
          pool: "agent",
          ...dispatch,
        }),
      ).toEqual({ promotedRunId: null });

      // The clear promotes both idle resumes.
      expect(
        await applyHostPressureSample(healthSample(false), dispatch),
      ).toMatchObject({ hostId, transition: "cleared" });
      await until(async () => resumed.includes(flowRunId));
      await until(async () => started.includes(agentRunId));
      expect(await runStatus(flowRunId)).toBe("NeedsInput");
      expect(await runStatus(agentRunId)).toBe("Running");
    } finally {
      await setHostPressure(null);
      for (const runId of [agentRunId, flowRunId])
        await db
          .update(schema.runs)
          .set({ status: "Done" })
          .where(eq(schema.runs.id, runId));
    }
  }, 60_000);

  it("the upgrade maintenance fence and the pressure fence compose: either one holds the queue", async () => {
    const runId = await seedPendingAgentRun();
    const previous = process.env[UPGRADE_MAINTENANCE_ENV];

    await setHostPressure(new Date(Date.now() - 5_000));
    process.env[UPGRADE_MAINTENANCE_ENV] = "1";
    scheduling.real = true;
    try {
      expect(await tryStartRun(runId, { db: db as never })).toMatchObject({
        started: false,
        queueReason: "host_pressured",
      });
      // Pressure cleared, maintenance still engaged: still queued, and the
      // reason is no longer the host's.
      await setHostPressure(null);
      const maintained = await tryStartRun(runId, { db: db as never });

      expect(maintained).toMatchObject({ started: false });
      expect(maintained).not.toHaveProperty("queueReason");
      // Maintenance lifted, pressure set: queued for the host alone.
      delete process.env[UPGRADE_MAINTENANCE_ENV];
      await setHostPressure(new Date(Date.now() - 5_000));
      expect(await tryStartRun(runId, { db: db as never })).toMatchObject({
        started: false,
        queueReason: "host_pressured",
      });
      // Neither: the run starts.
      await setHostPressure(null);
      expect(await tryStartRun(runId, { db: db as never })).toEqual({
        started: true,
      });
    } finally {
      scheduling.real = false;
      if (previous === undefined) delete process.env[UPGRADE_MAINTENANCE_ENV];
      else process.env[UPGRADE_MAINTENANCE_ENV] = previous;
      await setHostPressure(null);
      await db
        .update(schema.runs)
        .set({ status: "Done" })
        .where(eq(schema.runs.id, runId));
    }
  }, 60_000);
});

// ADR-183 amendment 2026-09-28 (review R-M2): the record means "the host
// refuses new work", and only the host's own `newWorkRefusedBy: null` clears
// it. The unACKed-only `pressured` bit used to clear it every sweep while the
// host kept refusing for a limit that bit never sees (low disk, retained at
// hard), driving each clear's resume and drain straight into a new refusal.
describe("ADR-183 amendment — the fence follows the host's new-work signal", () => {
  it("R-M2: a host refusing new work for physical headroom keeps the fence closed while unpressured; its null sample clears and drains", async () => {
    const hostId = await setHostPressure(new Date(Date.now() - 5_000));

    scheduling.real = true;
    try {
      const { taskId } = await seedLaunchableTask();
      const { receipt } = await acceptQualifiedEngineFixture(
        { taskId },
        { authorize: async () => {} },
        testDatabase.db,
      );

      expect(
        await prepareTaskLaunchIntent(testDatabase.db, receipt.intentId),
      ).toMatchObject({ state: "queued", runId: null });
      const dispatched: string[] = [];

      pressureDispatch.ids = dispatched;
      const runFlow = async (id: string) => {
        dispatched.push(id);
      };

      expect(await runsForTask(taskId)).toEqual([]);
      expect(
        await applyHostPressureSample(healthSampleRefusing("physical"), {
          runFlow,
        }),
      ).toMatchObject({ hostId, transition: "held", promoted: 0 });
      expect(await hostPressuredSince(hostId)).not.toBeNull();
      expect(await runsForTask(taskId)).toEqual([]);

      const cleared = await applyHostPressureSample(
        healthSampleRefusing(null),
        {
          runFlow,
        },
      );

      expect(cleared).toMatchObject({ hostId, transition: "cleared" });
      expect(cleared?.promoted).toBeGreaterThanOrEqual(1);
      expect(await hostPressuredSince(hostId)).toBeNull();
      const [launched] = await runsForTask(taskId);

      expect(await runStatus(launched.id)).toBe("Running");
      await until(async () => dispatched.includes(launched.id));
    } finally {
      pressureDispatch.ids = null;
      scheduling.real = false;
      await setHostPressure(null);
    }
  }, 60_000);

  it("R-M2: a sample fetched before a refusal committed does not delete the refusal's record", async () => {
    // The sample's fetch began, THEN a refusal set the record: the sample
    // cannot speak for a refusal it never saw.
    const sampledAt = new Date(Date.now() - 2_000);
    const hostId = await setHostPressure(new Date());
    const cleared = await applyHostPressureSample(
      healthSampleRefusing(null),
      { runFlow: async () => {} },
      sampledAt,
    );

    try {
      expect(cleared).toMatchObject({
        hostId,
        transition: "held",
        promoted: 0,
      });
      expect(await hostPressuredSince(hostId)).not.toBeNull();
    } finally {
      await setHostPressure(null);
    }
  }, 60_000);
});

describe("flow launch + graph driver (ADR-166 T4.1)", () => {
  it("IT-RPW-09 IT-RPW-11 admits a pinned consensus and prepares its original owner only once", async () => {
    const { taskId } = await seedLaunchableTask({
      schemaVersion: 1,
      name: "selected-consensus",
      compat: { engine_min: "3.17.0" },
      nodes: [{
        id: "decide",
        type: "consensus",
        prompt: "Pick a plan.",
        participants: [{ id: "architect", runner: "claude-default" }, { id: "qa", runner: "claude-default" }],
        workspace: { mode: "repo_read" },
        material_axes: ["scope"],
        rounds: { mode: "single_pass", max: 1 },
        on_no_consensus: "escalate",
        synthesizer: { runner: "claude-default" },
        transitions: { success: "done", agreement: "done" },
      }],
    });
    workspacePreparation.advertised = true;
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", readySupervisorHealth().health.host.hostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    try {
      const selected = await localHost({ db: testDatabase.db, force: true });
      expect(selected.capabilities.workspaceProtocol).toContain(1);
      const { receipt } = await acceptQualifiedEngineFixture(
        { taskId }, { authorize: async () => {} }, testDatabase.db,
      );
      const prepared = await prepareTaskLaunchIntent(
        testDatabase.db,
        receipt.intentId,
      );
      if (!prepared.runId)
        throw new Error("Consensus admission refused: " + prepared.reason);
      const replay = await prepareTaskLaunchIntent(
        testDatabase.db,
        receipt.intentId,
      );
      expect(replay.runId).toBe(prepared.runId);
      expect(await runsForTask(taskId)).toMatchObject([
        { id: prepared.runId, status: "Pending" },
      ]);
      const sessions = await testDatabase.db
        .select({ name: schemaModule.runSessions.sessionName })
        .from(schemaModule.runSessions)
        .where(eq(schemaModule.runSessions.runId, prepared.runId));
      expect(sessions.map(({ name }) => name).sort()).toEqual([
        "consensus:decide:architect",
        "consensus:decide:qa",
        "consensus:decide:synthesizer",
        "default",
      ]);
      expect(
        (await listCommandsForRun(testDatabase.db, prepared.runId)).filter(
          (command) => command.kind === "workspace.prepare",
        ),
      ).toMatchObject([{ executionHostId: selected.id }]);
    } finally {
      workspacePreparation.advertised = false;
      vi.unstubAllEnvs();
      resetResolverForTests();
      // This case intentionally stops before dispatch. Release its pending
      // reservation so the next transaction can reach its injected fault.
      for (const { id } of await runsForTask(taskId)) {
        await testDatabase.db.transaction((tx) => abandonRunInTransaction(tx, id));
      }
    }
  }, 60_000);

  it("C-05 flow: commits the placed Run and a pathless preparation command before workspace effects", async () => {
    const { taskId } = await seedLaunchableTask({
      ...instructManifest,
      requirements: [{ name: "Node.js", probe: "node --version" }],
      nodes: instructManifest.nodes.map((node) => ({
        ...node,
        pre_finish: { gates: [{ id: "typecheck", kind: "command_check", command: "pnpm typecheck" }] },
      })),
    });

    workspacePreparation.advertised = true;
    vi.stubEnv(
      "MAISTER_SELECTED_EXECUTION_HOST_KEY",
      readySupervisorHealth().health.host.hostKey,
    );
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");

    try {
      const selected = await localHost({ db: testDatabase.db, force: true });
      expect(selected.capabilities.workspaceProtocol).toContain(1);
      const { receipt } = await acceptQualifiedEngineFixture(
        { taskId },
        { authorize: async () => {} },
        testDatabase.db,
      );
      await Promise.all([
        prepareTaskLaunchIntent(testDatabase.db, receipt.intentId),
        prepareTaskLaunchIntent(testDatabase.db, receipt.intentId),
      ]);
      const result = await prepareTaskLaunchIntent(testDatabase.db, receipt.intentId);
      if (!result.runId) throw new Error("reservation did not bind a Run");
      const [run] = await runsForTask(taskId);
      const assignment = await getActiveAssignment(db as never, result.runId);
      const [workspace] = await testDatabase.db
        .select()
        .from(schemaModule.workspaces)
        .where(eq(schemaModule.workspaces.runId, result.runId));
      const commands = await listCommandsForRun(db as never, result.runId);

      expect(run).toMatchObject({
        id: result.runId,
        status: "Pending",
        executionAssignmentId: assignment?.id,
      });
      expect(workspace).toMatchObject({
        ownershipKind: "host_owned",
        preparationAssignmentId: assignment?.id,
        executionHostId: assignment?.executionHostId,
        executionWorkspaceId: null,
        worktreePath: null,
        parentRepoPath: null,
        workspaceInputDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
        workspaceGeneration: 1,
      });
      expect(await getRunDetail(result.runId)).toMatchObject({
        worktreePath: null,
        parentRepoPath: null,
      });
      expect(commands).toEqual([
        expect.objectContaining({
          kind: "workspace.prepare",
          state: "queued",
          executionAssignmentId: assignment?.id,
          executionHostId: assignment?.executionHostId,
        }),
      ]);
      const [inputs] = await testDatabase.db
        .select()
        .from(schemaModule.workspaceInputCaptures)
        .where(eq(schemaModule.workspaceInputCaptures.workspaceId, workspace.id));
      const declaration = inputs.files.find(({ path }) => path === "workload-declarations.json");
      expect(declaration).toBeDefined();
      expect(JSON.parse(Buffer.from(declaration!.base64, "base64").toString("utf8"))).toEqual([
        expect.objectContaining({ workload: "requirementProbe", command: "node --version", timeoutMs: 10_000 }),
        expect.objectContaining({ workload: "check", command: "pnpm typecheck", timeoutMs: 300_000 }),
      ]);
      expect(await sessionFor(run.id)).toMatchObject({ hostSessionId: null });
      scheduling.real = true;
      expect(await tryStartRun(run.id, { db })).toMatchObject({
        started: false,
      });
      expect(await runStatus(run.id)).toBe("Pending");
      if (!workspace.projectId) throw new Error("Expected project workspace");
      const [project] = await testDatabase.db.select({ repoPath: schemaModule.projects.repoPath })
        .from(schemaModule.projects).where(eq(schemaModule.projects.id, workspace.projectId));
      if (!project.repoPath) throw new Error("Expected a movable local test checkout");
      const parkedRepository = `${project.repoPath}.host-only`;
      await rename(project.repoPath, parkedRepository);
      try {
        await dispatchBoundTaskLaunchIntent(testDatabase.db, receipt.intentId);
        const [intent] = await testDatabase.db.select({ state: schemaModule.taskLaunchIntents.state, reason: schemaModule.taskLaunchIntents.reason })
          .from(schemaModule.taskLaunchIntents).where(eq(schemaModule.taskLaunchIntents.id, receipt.intentId));
        // The fixture's delivery endpoint is offline. A bound launch stays
        // with the same owner and can retry when that endpoint recovers.
        expect(intent).toEqual({ state: "run_bound", reason: "network" });
      } finally {
        await rename(parkedRepository, project.repoPath);
      }
      await expect(prepareTaskLaunchIntent(testDatabase.db, receipt.intentId))
        .resolves.toMatchObject({ runId: run.id });
      expect(await runsForTask(taskId)).toHaveLength(1);
      expect(await listCommandsForRun(db as never, run.id)).toEqual([
        expect.objectContaining({
          id: commands[0].id,
          kind: "workspace.prepare",
          executionAssignmentId: assignment?.id,
          executionHostId: assignment?.executionHostId,
          payload: commands[0].payload,
        }),
      ]);

      const aborted = await seedLaunchableTask();
      const { receipt: abortReceipt } = await acceptQualifiedEngineFixture(
        { taskId: aborted.taskId }, { authorize: async () => {} }, testDatabase.db,
      );
      await testDatabase.pool.query(`
        CREATE SEQUENCE abort_addressed_preparation_attempted;
        CREATE FUNCTION abort_addressed_preparation_fixture() RETURNS trigger
        LANGUAGE plpgsql AS $$ BEGIN
          IF NEW.kind = 'workspace.prepare' AND EXISTS (
            SELECT 1 FROM runs WHERE id = NEW.run_id AND task_id = '${aborted.taskId}'
          ) THEN
            PERFORM nextval('abort_addressed_preparation_attempted');
            RAISE EXCEPTION 'injected preparation reservation rollback' USING ERRCODE='40001';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER abort_addressed_preparation_fixture
        AFTER INSERT ON execution_commands FOR EACH ROW
        EXECUTE FUNCTION abort_addressed_preparation_fixture();
      `);
      try {
        await expect(prepareTaskLaunchIntent(testDatabase.db, abortReceipt.intentId))
          .resolves.toMatchObject({ state: "queued", reason: "launch_preparation_failed", runId: null });
        const fault = await testDatabase.pool.query("SELECT is_called FROM abort_addressed_preparation_attempted");
        expect(fault.rows).toEqual([{ is_called: true }]);
        expect(await runsForTask(aborted.taskId)).toEqual([]);
      } finally {
        await testDatabase.pool.query("DROP TRIGGER abort_addressed_preparation_fixture ON execution_commands");
        await testDatabase.pool.query("DROP FUNCTION abort_addressed_preparation_fixture()");
        await testDatabase.pool.query("DROP SEQUENCE abort_addressed_preparation_attempted");
      }
      // A serialization failure rolls back the Run and command together. The
      // reservation survives so its next due claim can bind the original ID.
      const intents = schemaModule.taskLaunchIntents;
      const [retry] = await testDatabase.db.select().from(intents)
        .where(eq(intents.id, abortReceipt.intentId));
      expect(retry).toMatchObject({ attempts: 1, leaseToken: null, leaseExpiresAt: null });
      expect(retry.dueAt!.getTime() - retry.updatedAt.getTime()).toBeCloseTo(1_000, -1);
      const reservedRunId = retry.preparationIdentity?.runId;
      if (!reservedRunId) throw new Error("Retry lost its reserved Run identity");
      expect(await listCommandsForRun(testDatabase.db, reservedRunId)).toEqual([]);
      await testDatabase.db.update(intents).set({ dueAt: sql`clock_timestamp()` })
        .where(eq(intents.id, abortReceipt.intentId));
      await expect(prepareTaskLaunchIntent(testDatabase.db, abortReceipt.intentId))
        .resolves.toMatchObject({ state: "run_bound", runId: reservedRunId });
      expect(await runsForTask(aborted.taskId)).toMatchObject([{ id: reservedRunId, status: "Pending" }]);
      expect(await listCommandsForRun(testDatabase.db, reservedRunId)).toMatchObject([
        { kind: "workspace.prepare", state: "queued", executionHostId: selected.id },
      ]);
      await testDatabase.db.transaction((tx) => abandonRunInTransaction(tx, reservedRunId));
    } finally {
      scheduling.real = false;
      workspacePreparation.advertised = false;
      vi.unstubAllEnvs();
      resetResolverForTests();
    }
  }, 60_000);

  it("P1: launchRun mints epoch 1 `launch` in the SAME transaction as the run — a tx abort leaves neither", async () => {
    const aborted = await seedLaunchableTask();

    const assignmentsBefore = await db
      .select({ id: schema.executionAssignments.id })
      .from(schema.executionAssignments);

    await testDatabase.pool.query(
      `CREATE FUNCTION fail_engine_fixture_assignment() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF EXISTS (SELECT 1 FROM runs WHERE id=NEW.run_id AND task_id='${aborted.taskId}') THEN RAISE EXCEPTION 'injected: assignment binding failed' USING ERRCODE='40001'; END IF; RETURN NEW; END $$`,
    );
    await testDatabase.pool.query(
      `CREATE TRIGGER fail_engine_fixture_assignment BEFORE INSERT ON execution_assignments FOR EACH ROW EXECUTE FUNCTION fail_engine_fixture_assignment()`,
    );
    try {
      await expect(
        launchRun(
          { taskId: aborted.taskId },
          { authorize: async () => {} },
          testDatabase.db,
        ),
      ).rejects.toMatchObject({
        code: "CRASH",
        details: { sqlState: "40001" },
      });
    } finally {
      await testDatabase.pool.query(
        `DROP TRIGGER fail_engine_fixture_assignment ON execution_assignments`,
      );
      await testDatabase.pool.query(
        `DROP FUNCTION fail_engine_fixture_assignment()`,
      );
    }

    expect(await runsForTask(aborted.taskId)).toHaveLength(0);
    expect(
      await db
        .select({ id: schema.executionAssignments.id })
        .from(schema.executionAssignments),
    ).toEqual(assignmentsBefore);

    const launched = await seedLaunchableTask();
    const result = await launchRun(
      { taskId: launched.taskId },
      { authorize: async () => {} },
      db as never,
    );
    const [run] = await runsForTask(launched.taskId);

    expect(run.id).toBe(result.runId);
    const assignment = await getActiveAssignment(db as never, run.id);

    expect(assignment).toMatchObject({
      epoch: 1,
      state: "active",
      placementReason: "launch",
    });
    expect(run.executionAssignmentId).toBe(assignment!.id);
    const [host] = (await db
      .select()
      .from(schema.executionHosts)
      .where(
        eq(schema.executionHosts.id, assignment!.executionHostId),
      )) as Array<{
      hostKey: string;
    }>;

    expect(host.hostKey).toBe(readySupervisorHealth().health.host.hostKey);
  }, 60_000);

  it("P2: the first node adopts, creates, and prompts through the ledger; the attempt is stamped and run_sessions binds the host session BEFORE the prompt completes", async () => {
    const seeded = await seedGraphRun(db, agentFlow);
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { hosts, fake } = await fakeGraphHosts(db, seeded.runId, {
      onPrompt: async () => {
        await gate;

        return { stopReason: "end_turn", meta: null };
      },
    });
    const assignment = (await getActiveAssignment(db as never, seeded.runId))!;
    const driving = runFlow(seeded.runId, {
      db: db as never,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    await until(async () => fake.callsOf("sendPrompt").length > 0);

    // Mid-turn: the create ack already bound the logical session to the host.
    const session = await sessionFor(seeded.runId);

    expect(session?.hostSessionId).toBe(fake.callsOf("sendPrompt")[0].args[0]);
    expect(session?.acpSessionId).toMatch(/^acp-/);
    expect(session?.executionAssignmentId).toBe(assignment.id);

    const [attempt] = await attemptsFor(seeded.runId);

    expect(attempt.executionAssignmentId).toBe(assignment.id);

    const midTurn = await listCommandsForRun(db as never, seeded.runId);

    expect(midTurn.map((c) => `${c.kind}:${c.state}`)).toEqual(
      expect.arrayContaining([
        "workspace.adopt:succeeded",
        "session.create:succeeded",
      ]),
    );
    expect(midTurn.find((c) => c.kind === "session.prompt")?.state).toMatch(
      /delivering|accepted/,
    );

    release();
    await driving;

    expect(await runStatus(seeded.runId)).toBe("Review");
    const done = await listCommandsForRun(db as never, seeded.runId);

    expect(done.find((c) => c.kind === "session.prompt")?.state).toBe(
      "succeeded",
    );
    expect(done.find((c) => c.kind === "session.delete")?.state).toBe(
      "succeeded",
    );
  }, 60_000);

  it("P3: a newer epoch minted mid-prompt fences the first driver — it yields without writing run or ledger state", async () => {
    const seeded = await seedGraphRun(db, agentFlow);
    const { hosts, fake } = await fakeGraphHosts(db, seeded.runId, {
      onPrompt: () => new Promise(() => {}),
    });
    const first = (await getActiveAssignment(db as never, seeded.runId))!;
    const driving = runFlow(seeded.runId, {
      db: db as never,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    await until(async () => fake.callsOf("sendPrompt").length > 0);
    const [attemptBefore] = await attemptsFor(seeded.runId);
    const firstSessionId = fake.callsOf("sendPrompt")[0].args[0] as string;

    // A re-entry (resume/recover/...) mints the next epoch and the host's
    // fence advances with its first command on the run's live session —
    // evicting the first driver's session (F6: the higher-epoch checkpoint
    // finds it already gone).
    const second = await db.transaction((tx) =>
      mintAssignment(tx as never, {
        runId: seeded.runId,
        hostId: first.executionHostId,
        reason: "resume",
      }),
    );
    const successor = await hosts.forAssignment(second);

    expect(
      (await successor.checkpoint(firstSessionId)).alreadyCheckpointed,
    ).toBe(true);
    expect(fake.sessions.get(firstSessionId)?.fencedByEpoch).toBe(2);

    await driving;

    // The first driver wrote NOTHING: the run is still Running, the attempt
    // is still open, and its prompt is recorded `fenced` under epoch 1.
    expect(await runStatus(seeded.runId)).toBe("Running");
    const [attemptAfter] = await attemptsFor(seeded.runId);

    expect(attemptAfter.status).toBe(attemptBefore.status);
    expect(attemptAfter.status).not.toMatch(/Failed|Succeeded/);
    const prompt = (await listCommandsForRun(db as never, seeded.runId)).find(
      (c) => c.kind === "session.prompt",
    );

    expect(prompt).toMatchObject({ state: "fenced", assignmentEpoch: 1 });
    expect(fake.callsOf("deleteSession")).toHaveLength(0);
  }, 60_000);

  it("P4: a keepalive checkpoint mid-permission parks the run without completing its node", async () => {
    const seeded = await seedGraphRun(db, agentFlow);
    const { hosts, fake } = await fakeGraphHosts(db, seeded.runId);

    let finishTurn!: () => void;
    const turn = new Promise<void>((resolve) => {
      finishTurn = resolve;
    });

    fake.setStreamEvents([]);
    fake.setPromptBehavior(async ({ sessionId }) => {
      fake.pushEvent(sessionId, {
        type: "session.permission_request",
        sessionId,
        monotonicId: 1,
        requestId: randomUUID(),
        options: [
          { optionId: "allow", kind: "allow_always", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
        toolCall: { toolCallId: "tc-1", title: "Edit", kind: "execute" },
      });
      await turn;

      return { stopReason: "end_turn", meta: null };
    });

    const traversal = runFlow(seeded.runId, {
      db: db as never,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    try {
      await expect
        .poll(
          async () =>
            (
              await db
                .select()
                .from(schemaModule.hitlRequests)
                .where(eq(schemaModule.hitlRequests.runId, seeded.runId))
            ).length,
          { timeout: 10_000 },
        )
        .toBe(1);
      const [session] = await db
        .select({ id: schemaModule.runSessions.hostSessionId })
        .from(schemaModule.runSessions)
        .where(eq(schemaModule.runSessions.runId, seeded.runId));

      expect(session.id).toBeTruthy();
      await db
        .update(schemaModule.runs)
        .set({ keepaliveUntil: new Date(0) })
        .where(eq(schemaModule.runs.id, seeded.runId));
      const sweep = await runSweepTick({
        db: db as never,
        executionHosts: hosts,
      });

      expect(sweep.idledCount).toBe(1);
      expect(fake.callsOf("checkpointSession")).toHaveLength(1);
      expect(fake.callsOf("checkpointSession")[0].args[0]).toBe(session.id);
      await traversal;
    } finally {
      finishTurn();
      await traversal;
    }

    expect(await runStatus(seeded.runId)).toBe("NeedsInputIdle");
    const [attempt] = await attemptsFor(seeded.runId);

    expect(attempt.status).not.toMatch(/Failed|Succeeded/);
    const hitl = (await db
      .select()
      .from(schema.hitlRequests)
      .where(eq(schema.hitlRequests.runId, seeded.runId))) as Array<{
      kind: string;
    }>;

    expect(hitl.map((h) => h.kind)).toContain("permission");
  }, 60_000);
});

function hosts() {
  return createExecutionHosts({ db: db as never });
}

async function setHostPressure(pressuredSince: Date | null): Promise<string> {
  const host = await localHost({ db: db as never, force: true });

  await db
    .delete(schema.executionHostPressure)
    .where(eq(schema.executionHostPressure.executionHostId, host.id));
  if (pressuredSince)
    await db.insert(schema.executionHostPressure).values({
      executionHostId: host.id,
      pressuredSince,
      unacknowledgedAtStart: 40,
    });

  return host.id;
}

function healthSample(pressured: boolean) {
  const ready = readySupervisorHealth();

  return {
    ...ready,
    health: {
      ...ready.health,
      stream: {
        streamId: "stream-1",
        headSequence: "10",
        unacknowledgedCount: pressured ? 40 : 0,
        retainedCount: 40,
        pressured,
        oldestUnacknowledgedAgeMs: pressured ? 1_000 : null,
        pressure: pressured
          ? {
              since: new Date(Date.now() - 1_000).toISOString(),
              unacknowledgedCountAtStart: 40,
              unacknowledgedBytesAtStart: 4_096,
              episodes: 1,
            }
          : null,
      },
    },
  } satisfies ReadySupervisorHealth & { health: { stream: unknown } };
}

function healthSampleRefusing(
  refusedBy: "physical" | "unacknowledged" | "retained" | "control" | null,
) {
  const sample = healthSample(refusedBy === "unacknowledged");

  return {
    ...sample,
    health: {
      ...sample.health,
      stream: { ...sample.health.stream, newWorkRefusedBy: refusedBy },
    },
  };
}

async function hostPressuredSince(hostId: string): Promise<Date | null> {
  const [row] = (await db
    .select({ pressuredSince: schema.executionHostPressure.pressuredSince })
    .from(schema.executionHostPressure)
    .where(eq(schema.executionHostPressure.executionHostId, hostId))) as Array<{
    pressuredSince: Date;
  }>;

  return row?.pressuredSince ?? null;
}

async function seedPendingAgentRun(): Promise<string> {
  const runId = randomUUID();

  await db.insert(schema.runs).values({
    id: runId,
    runKind: "agent",
    flowVersion: "agent",
    flowRevision: "manual",
    status: "Pending",
  });

  return runId;
}

describe("ADR-183 D-M0 — the refusal writer (W9)", () => {
  it("a host refusal closes the admission fence before the next sweep; only a health sample reopens it", async () => {
    const seeded = await seedGraphRun(db, agentFlow);
    const { hosts, fake } = await fakeGraphHosts(db, seeded.runId);
    const assignment = (await getActiveAssignment(db as never, seeded.runId))!;

    fake.failOnce(
      "createSession",
      new MaisterError(
        "PRECONDITION",
        "runtime event outbox is under backpressure",
        { details: { reason: "event_outbox_backpressure", httpStatus: 409 } },
      ),
    );
    expect(await hostPressuredSince(assignment.executionHostId)).toBeNull();
    await runFlow(seeded.runId, {
      db: db as never,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    // The refused command keeps the host's verbatim reason...
    const create = (await listCommandsForRun(db as never, seeded.runId)).find(
      (c) => c.kind === "session.create",
    );

    expect(create).toMatchObject({
      state: "failed",
      lastError: {
        code: "PRECONDITION",
        details: { reason: "event_outbox_backpressure" },
      },
    });
    // ...and the refusal itself set the record, with no sweep in between.
    expect(await hostPressuredSince(assignment.executionHostId)).not.toBeNull();
    const pendingRunId = await seedPendingAgentRun();

    scheduling.real = true;
    try {
      expect(
        await tryStartRun(pendingRunId, { db: db as never }),
      ).toMatchObject({ started: false, queueReason: "host_pressured" });
      // Only the host's own sample reopens the fence, and its clear admits
      // the work the refusal queued.
      const sample = healthSample(false);
      const started: string[] = [];

      expect(
        await applyHostPressureSample(
          { ...sample, health: { ...sample.health, host: fake.identity } },
          {
            runFlow: async () => {},
            startAgentRun: async (id: string) => {
              started.push(id);
            },
          },
        ),
      ).toMatchObject({
        hostId: assignment.executionHostId,
        transition: "cleared",
      });
      expect(await hostPressuredSince(assignment.executionHostId)).toBeNull();
      expect(await runStatus(pendingRunId)).toBe("Running");
      await until(async () => started.includes(pendingRunId));
    } finally {
      scheduling.real = false;
      await db
        .delete(schema.executionHostPressure)
        .where(
          eq(
            schema.executionHostPressure.executionHostId,
            assignment.executionHostId,
          ),
        );
      await db
        .update(schema.runs)
        .set({ status: "Done" })
        .where(eq(schema.runs.id, pendingRunId));
    }
  }, 60_000);

  // ADR-183 amendment 2026-09-28: a `wallet` refusal is one teardown's own
  // funding, not a host that refuses new work — it fails the command, and
  // the admission fence stays open.
  it("a teardown refused for its own wallet closes no fence", async () => {
    const seeded = await seedGraphRun(db, agentFlow);
    const { hosts, fake } = await fakeGraphHosts(db, seeded.runId);
    const assignment = (await getActiveAssignment(db as never, seeded.runId))!;
    const client = await hosts.forRun(seeded.runId);

    fake.failOnce(
      "deleteSession",
      new MaisterError(
        "PRECONDITION",
        "a producer teardown command is already in progress",
        {
          details: {
            reason: "event_outbox_backpressure",
            outboxLimit: "wallet",
            httpStatus: 409,
          },
        },
      ),
    );
    const refused = await client
      .deleteSession(randomUUID())
      .then(() => null)
      .catch((error: unknown) => error);

    expect(refused).toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "host_pressured" },
    });
    expect(await hostPressuredSince(assignment.executionHostId)).toBeNull();
  }, 60_000);

  // Found writing this W2 case (2026-09-28): `createOwnedSession` re-read the
  // refused create and rethrew its STORED failure — `PRECONDITION
  // event_outbox_backpressure` — so the driver never saw D8's `host_pressured`
  // and failed the node. The real-supervisor suite missed it: there the
  // workspace adoption is refused first. A later node, whose workspace is
  // already adopted, meets exactly this path.
  it("W2: a refused create parks the node; when the park transaction fails, the continuation worker replays it into the park", async () => {
    const seeded = await seedGraphRun(db, agentFlow);
    const { hosts, fake } = await fakeGraphHosts(db, seeded.runId);
    const assignment = (await getActiveAssignment(db as never, seeded.runId))!;
    const creates = async () =>
      (await listCommandsForRun(db as never, seeded.runId)).filter(
        (c) => c.kind === "session.create",
      ).length;

    fake.failOnce(
      "createSession",
      new MaisterError("PRECONDITION", "physical headroom is short", {
        details: {
          reason: "event_outbox_backpressure",
          outboxLimit: "physical",
          httpStatus: 409,
        },
      }),
    );
    parkFault.runId = seeded.runId;
    await runFlow(seeded.runId, {
      db: db as never,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });
    // The refused create reached the park, whose transaction threw: the
    // driver yielded with the run still `Running` and nothing parked — the
    // state only the continuation worker can finish.
    expect(parkFault.runId).toBeNull();
    expect(await runStatus(seeded.runId)).toBe("Running");

    const worker = startFlowContinuationWorker({
      db: db as never,
      runtimeRoot: seeded.runtimeRoot,
      executionHosts: hosts,
    });

    try {
      await until(async () => (await runStatus(seeded.runId)) === "NeedsInput");
      const [interrupt] = (await db
        .select({ schema: schema.hitlRequests.schema })
        .from(schema.hitlRequests)
        .where(eq(schema.hitlRequests.runId, seeded.runId))) as Array<{
        schema: Record<string, unknown>;
      }>;

      expect(interrupt?.schema).toMatchObject({
        kind: "node_interrupt",
        cause: "host_pressure",
      });
      // The replay parked on the stored refusal; it re-issued no create.
      expect(await creates()).toBe(1);
    } finally {
      await worker.stop();
      await db
        .delete(schema.executionHostPressure)
        .where(
          eq(
            schema.executionHostPressure.executionHostId,
            assignment.executionHostId,
          ),
        );
    }
  }, 60_000);

  it("M4B: admits active required company specialists with allowlist egress and company MCP against PG", async () => {
    const { captureCompanyAgentIsolation, preflightCompanyAgentIsolation } =
      await import("@/lib/execution-isolation/company-agent-admission");
    const { evaluateIsolationDemand } = await import(
      "@/lib/execution-host/operation-demand"
    );
    const { isolationCapabilityDigest } = await import(
      "../../../../runtime/execution-isolation"
    );

    const savedSettings = await db
      .select()
      .from(schema.platformRuntimeSettings)
      .where(eq(schema.platformRuntimeSettings.id, "singleton"));
    const runnerId = `codex-co-${randomUUID().slice(0, 8)}`;

    await db
      .insert(schema.platformRuntimeSettings)
      .values({ id: "singleton" })
      .onConflictDoNothing();

    const prevRevision = Number(savedSettings[0]?.isolationRevision ?? 0);

    await db
      .update(schema.platformRuntimeSettings)
      .set({
        isolationAdmissionState: "active",
        isolationRevision: BigInt(prevRevision + 1),
        isolationPolicy: {
          required: true,
          workspace: "none",
          network: "allowlist",
          serviceIds: ["svc-company", "svc-extra"],
          mcpIds: ["maister"],
        },
      })
      .where(eq(schema.platformRuntimeSettings.id, "singleton"));

    await db.insert(schema.platformAcpRunners).values({
      ...testPlatformRunnerRow(runnerId, "codex"),
      enabled: true,
      isolationRevision: 1n,
      isolationPolicy: {
        required: true,
        workspace: "none",
        network: "allowlist",
        serviceIds: ["svc-company"],
        mcpIds: ["maister"],
      },
    });

    try {
      await expect(
        preflightCompanyAgentIsolation(db as never, runnerId),
      ).resolves.toBeUndefined();

      const captured = await db.transaction((tx) =>
        captureCompanyAgentIsolation(tx as never, {
          runner: { id: runnerId, capabilityAgent: "codex" },
          snapshot: {
            version: 1,
            owner: { kind: "company", companyId: "company-m4b" },
            specialistBinding: { id: randomUUID(), revision: 1 },
            agent: {
              id: "company:auditor",
              version: "1",
              sha256: "a".repeat(64),
            },
            trigger: { source: "manual" },
          } as never,
          definition: {
            id: "company:auditor",
            name: "Auditor",
            description: "Company specialist",
            routeWhen: null,
            kind: "operational",
            completion: null,
            taskQualification: null,
            specialist: { role: "auditor", routing: "default" } as never,
            runner: null,
            workspace: "none",
            workspaceRef: null,
            mode: "session",
            triggers: ["manual"],
            capabilityProfile: null,
            platformMcp: true,
            riskTier: "standard",
            flow: null,
            recommended: null,
            hooks: null,
            config: null,
            memory: "none",
            prompt: "Audit",
          },
          installationGrant: false,
        }),
      );

      expect(captured?.slots[0]).toMatchObject({
        required: true,
        policy: {
          workspace: "none",
          network: "allowlist",
          serviceIds: ["svc-company"],
          mcpIds: ["maister"],
        },
      });

      const bootId = randomUUID();
      const storeId = randomUUID();
      const capability = {
        version: 1 as const,
        hostKey: "eh_co_host",
        storeId,
        bootId,
        build: "fixture",
        os: "darwin" as const,
        osVersion: "26.0.0",
        arch: "arm64" as const,
        driver: "darwin_seatbelt" as const,
        driverVersion: "1",
        profiles: [
          {
            workloadClass: "acp_session" as const,
            workspace: "none" as const,
            network: "allowlist" as const,
            projectRunMcp: true as const,
            hardLimits: [] as const,
          },
        ],
      };
      const host = {
        id: "host-co",
        hostKey: "eh_co_host",
        kind: "local_direct" as const,
        readiness: "ready" as const,
        retiredAt: null,
        lastBootId: bootId,
        capabilities: {
          capabilityEvidence: {
            evidenceVersion: 1,
            sourceMode: "direct",
            storeId,
            bootId,
            observedAt: new Date().toISOString(),
          },
          isolation: capability,
        },
      } as never;

      expect(
        evaluateIsolationDemand(host, null, {
          companyId: "company-m4b",
          runnerIds: [runnerId],
          sessionRunners: { default: runnerId },
          isolation: captured,
        }),
      ).toEqual({
        reason: null,
        digest: isolationCapabilityDigest(capability),
      });
    } finally {
      await db
        .delete(schema.platformAcpRunners)
        .where(eq(schema.platformAcpRunners.id, runnerId));
    }
  }, 60_000);
});

export { isMaisterError };
