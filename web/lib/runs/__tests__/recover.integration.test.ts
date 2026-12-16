// M19 Phase 3 (T3.1 / T3.4): resumeCrashedRun + driveResume against a real
// Postgres testcontainer. The Phase-1 advisory-lock CAS (Crashed→Running /
// Crashed→Pending), the cap re-admission count, and the durable-marker-before-
// side-effect ordering are not faithfully mockable, so the DB is real; the
// supervisor (`createSession`) and the graph re-entry (`runFlow`) are INJECTED
// via opts and asserted via the returned RecoverResult + DB state.
//
// ADR-175 rewrote the `resume-agent` expectations as OBSOLETE, not broken: the
// agent arm no longer creates a session and hands it to the NeedsInput
// permission driver. That was the defect — the driver has no durable
// continuation to resume for a crashed run, so it prompted directly, admission
// refused the prompt on the retired epoch, and the refusal was swallowed as a
// yield. Both arms now enter the graph through `crashResume`, so `createSession`
// is the WRONG observable here and every case asserts the dispatch instead.
//
// Contract source: plan §3.2 + the QA Phase-3 contract block + ADR-175.
//   - resume-agent happy (slot free): Crashed agent run + acpSessionId →
//     Phase-1 flips Running + resume_started_at set + current_step_id set
//     BEFORE the graph re-entry → {state:"resumed"} + runFlow called with
//     `crashResume`, NO createSession.
//   - redispatch: Crashed run on a `check` node → {state:"redispatched"},
//     runFlow called, NO createSession.
//   - judge (ADR-175): a crashed `judge` with a handle is an AGENT node →
//     {state:"resumed"}, not the `discard-only` it used to answer.
//   - discard-only: Crashed agent run + null acpSessionId → {state:"discard-only"},
//     no flip (still Crashed), no dispatch.
//   - run_kind discriminant: a `scratch` run is refused before the flow-only
//     arm — its own recovery owner drives it.
//   - cap full: cap=1 + one live Running + a Crashed agent run → {state:"queued"},
//     run is Pending with acpSessionId retained + resume_started_at set, no
//     dispatch.
//   - queued→resumed via scheduler: the queued Pending+acpSessionId run, when a
//     slot frees and promoteNextPending runs, takes the SAME graph door.
//   - concurrent 2nd recover → {state:"conflict"} (CAS lost); only ONE dispatch
//     across two concurrent resumeCrashedRun calls.
//   - transient: the dispatch throws EXECUTOR_UNAVAILABLE → {state:"transient"},
//     run LEFT Running (not rolled back), resume_started_at still set.
//   - unresumable: the dispatch throws CHECKPOINT → {state:"unresumable"},
//     run back to Crashed with resume_started_at CLEARED.

import type { CreateSessionResult } from "@/lib/supervisor-client";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db } from "@/lib/execution-host/db";
import type { FlowDriverClaim } from "@/lib/flows/graph/driver-claim";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as schemaModule from "@/lib/db/schema";
import {
  testPlatformRunnerRow,
} from "@/lib/__tests__/runner-fixtures";
import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import { snapshotRunner, type RunnerSnapshot } from "@/lib/acp-runners/resolve";
import { MaisterError } from "@/lib/errors";
import {
  driveResume,
  restartFailedFlowNode,
  resumeCrashedRun,
  type RunFlowResumeOpts,
} from "@/lib/runs/recover";
import { promoteNextPending } from "@/lib/scheduler";
import { startFlowContinuationWorker } from "@/lib/flows/graph/continuation-worker";
import {
  claimFlowDriver,
  releaseFlowDriverClaim,
} from "@/lib/flows/graph/driver-claim";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  createFakeExecutionHost,
  fakeExecutionHosts,
} from "@/test-support/fake-execution-host";
import { executionCommands } from "@/lib/db/schema";
import { getLatestAssignment, mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { declareExecutionHostLoss } from "@/lib/execution-host/host-loss";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { selectInteractiveProjectHost } from "@/lib/execution-host/project-placement";
import { seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";

const workerRunFlow = vi.hoisted(() =>
  vi.fn<(runId: string, options?: RunFlowResumeOpts) => Promise<void>>(),
);

vi.mock("@/lib/flows/runner", () => ({ runFlow: workerRunFlow }));

const schema = schemaModule as unknown as Record<string, any>;
const { flowRevisions, flows, projects, runs, tasks, users, workspaces } =
  schema;

let container: StartedPostgresTestDb["container"];
let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let originalDbUrl: string | undefined;
let projectId: string;
let projectRepoPath: string;
let executorId: string;
let pinnedRunner: RunnerSnapshot;
let flowId: string;
let flowRevisionId: string;
let userId: string;
let originalCap: string | undefined;
// ADR-166: the recover's `session.create` rides the client bound to the run's
// `recover` assignment on a fake execution host; each case injects its own
// create behaviour through this delegate (the spy shape the cases assert on).
let hosts: ExecutionHosts;
let activeCreateSession: (
  payload: unknown,
) => Promise<CreateSessionResult> = async () => sessionResult();

// A graph manifest with an agent node + a session-less gate node so a run's
// currentStepId selects which recovery plan resolves.
const MANIFEST = {
  schemaVersion: 1,
  name: "recover",
  nodes: [
    {
      id: "implement",
      type: "ai_coding",
      action: { prompt: "/aif-implement" },
      transitions: { success: "verify" },
    },
    {
      id: "verify",
      type: "check",
      action: { command: "true" },
      // M19: opt-in → a crashed `verify` is redispatch-recoverable.
      retry_safe: true,
      transitions: { success: "guarded" },
    },
    {
      id: "guarded",
      type: "check",
      action: { command: "true" },
      // No retry_safe → a crashed `guarded` is discard-only.
      transitions: { success: "done" },
    },
    {
      id: "adjudicate",
      // ADR-175: an AGENT node without `retry_safe`. Before ADR-175 a crashed
      // judge fell to the session-less branch and answered `discard-only`.
      type: "judge",
      action: { prompt: "/adjudicate" },
      transitions: { success: "done" },
    },
  ],
};

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "recover_test",
  });
  container = testDatabase.container;
  db = testDatabase.db;
  const fake = createFakeExecutionHost();

  Object.assign(fake.transport, {
    createSession: async (envelope: { payload: unknown }) =>
      activeCreateSession(envelope.payload),
  });
  ({ hosts } = await fakeExecutionHosts(db, { fake }));

  // The scheduler advisory lock only engages on a postgres DB_URL.
  originalDbUrl = process.env.DB_URL;
  process.env.DB_URL = container.getConnectionUri();

  projectId = randomUUID();
  projectRepoPath = `/repos/recover-${randomUUID()}`;
  executorId = randomUUID();
  flowId = randomUUID();
  flowRevisionId = randomUUID();
  userId = randomUUID();

  await db.insert(users).values({
    id: userId,
    email: `recover-${userId}@maister.local`,
    role: "member",
    accountStatus: "active",
  });

  await db.insert(projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug: "recover-app",
    name: "Recover App",
    repoPath: projectRepoPath,
    repoUrl: "https://git.example.test/recovery/fixture.git",
    mainBranch: "main",
    maisterYamlPath: `${projectRepoPath}/maister.yaml`,
  });

  const [runner] = await testDatabase.db
    .insert(schemaModule.platformAcpRunners)
    .values(testPlatformRunnerRow(executorId, "claude")).returning();
  pinnedRunner = snapshotRunner(runnerCatalogEntry(runner));

  await db.insert(flows).values({
    id: flowId,
    projectId,
    flowRefId: "recover",
    source: "github.com/x/recover",
    version: "v1.0.0",
    installedPath: "/tmp/flows/recover",
    manifest: MANIFEST,
    schemaVersion: 1,
  });

  await db.insert(flowRevisions).values({
    id: flowRevisionId,
    flowRefId: "recover",
    source: "github.com/x/recover",
    versionLabel: "v1.0.0",
    resolvedRevision: "deadbeef",
    manifestDigest: "sha256:recover",
    manifest: MANIFEST,
    schemaVersion: 1,
    installedPath: "/tmp/flows/recover",
    packageStatus: "Installed",
  });

  originalCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "3";
}, 180_000);

afterAll(async () => {
  if (originalCap === undefined) {
    delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
  } else {
    process.env.MAISTER_MAX_CONCURRENT_RUNS = originalCap;
  }
  if (originalDbUrl === undefined) {
    delete process.env.DB_URL;
  } else {
    process.env.DB_URL = originalDbUrl;
  }
  await testDatabase?.stop();
});

beforeEach(async () => {
  workerRunFlow.mockReset();
  await db.delete(workspaces);
  // Command evidence protects its run from deletion (D6): discharge it
  // explicitly instead of relying on the FK cascade.
  await db.delete(executionCommands);
  await db.delete(runs);
  await db.delete(tasks);
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "3";
});

type SeedRunOpts = {
  status?: string;
  runKind?: "flow" | "scratch" | "agent";
  acpSessionId?: string | null;
  currentStepId?: string | null;
  resumeStartedAt?: Date | null;
  startedAt?: Date;
};

async function seedRun(opts: SeedRunOpts = {}): Promise<string> {
  const taskId = randomUUID();
  const runId = randomUUID();

  await db.insert(tasks).values({
    number: Math.trunc(Math.random() * 1e9) + 1,
    id: taskId,
    projectId,
    title: "t",
    prompt: "p",
    flowId,
    status: "InFlight",
  });

  await db.insert(runs).values({
    id: runId,
    taskId,
    projectId,
    flowId,
    flowRevisionId,
    runKind: opts.runKind ?? "flow",
    status: opts.status ?? "Crashed",
    currentStepId:
      opts.currentStepId === undefined ? "implement" : opts.currentStepId,
    flowVersion: "v1",
    startedAt: opts.startedAt ?? new Date(),
    resumeStartedAt: opts.resumeStartedAt ?? null,
  });

  await db.insert(schema.runSessions).values({
    id: randomUUID(),
    runId,
    sessionName: "default",
    runnerId: executorId,
    capabilityAgent: "claude",
    runnerSnapshot: pinnedRunner,
    acpSessionId:
      opts.acpSessionId === undefined ? "acp-default" : opts.acpSessionId,
  });

  await db.insert(workspaces).values({
    id: randomUUID(),
    runId,
    projectId,
    branch: `maister/${runId}`,
    worktreePath: `/worktrees/${runId}`,
    parentRepoPath: projectRepoPath,
  });

  return runId;
}

async function seedRetainedFlowOwner(runId: string) {
  const host = await seedReadyProjectSupervisor(testDatabase.db, {
    projectId, adminId: userId, runnerId: executorId, slots: 2,
  });
  await testDatabase.db.transaction(async (tx) => {
    await mintAssignment(tx, { runId, hostId: host.hostId, reason: "launch" });
    await releaseAssignmentForRun(tx, runId, "checkpointed");
  });
  return host;
}

async function readRun(runId: string): Promise<any> {
  const rows = await db.select().from(runs).where(eq(runs.id, runId));

  return rows[0];
}

// M42 (ADR-114): acp_session_id moved off `runs` to the run's default
// `run_sessions` row.
async function readDefaultSession(runId: string): Promise<any> {
  const rows = await db
    .select()
    .from(schema.runSessions)
    .where(eq(schema.runSessions.runId, runId));

  return rows[0];
}

function installCreateSession<T extends (...args: never[]) => unknown>(
  impl: T,
): ReturnType<typeof vi.fn<T>> {
  const spy = vi.fn(impl);

  activeCreateSession = (payload) =>
    (spy as unknown as (p: unknown) => Promise<CreateSessionResult>)(payload);

  return spy;
}

function sessionResult(acpSessionId = "acp-resumed"): CreateSessionResult {
  return { sessionId: "sup-resumed", pid: 4242, acpSessionId };
}

it("admits exactly one restart for the last open attempt of a failed Flow", async () => {
  const runId = await seedRun({ status: "Failed", currentStepId: null });
  const attemptId = randomUUID();

  await db.insert(schema.nodeAttempts).values({
    id: attemptId,
    runId,
    nodeId: "implement",
    nodeType: "ai_coding",
    status: "Running",
  });
  const opts = { db, executionHosts: hosts };

  expect(await restartFailedFlowNode(runId, randomUUID(), opts)).toEqual({
    state: "conflict",
  });
  const results = await Promise.all([
    restartFailedFlowNode(runId, attemptId, opts),
    restartFailedFlowNode(runId, attemptId, opts),
  ]);

  expect(results.map(({ state }) => state).sort()).toEqual([
    "conflict",
    "resumed",
  ]);
  const row = await readRun(runId);
  const [oldAttempt] = await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.id, attemptId));

  expect(oldAttempt).toMatchObject({
    status: "Failed",
    endedAt: expect.any(Date),
  });
  expect(row).toMatchObject({
    status: "Running",
    currentStepId: "implement",
    resumeStartedAt: expect.any(Date),
  });

  const runFlow = vi.fn(async () => {});
  const result = await driveResume(runId, { ...opts, runFlow });

  expect(runFlow).toHaveBeenCalledOnce();
  expect(runFlow).toHaveBeenCalledWith(
    runId,
    expect.objectContaining({
      crashResume: { targetStepId: "implement", freshSession: true },
    }),
  );
  expect(result).toEqual({ state: "transient" });
}, 60_000);

describe("resumeCrashedRun — resume-agent happy path (slot free)", () => {
  it("flips Crashed→Running + stamps resume_started_at + current_step_id BEFORE the graph re-entry, then {state:'resumed'}", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: "acp-old",
    });

    // Capture the DB state at the instant the dispatch is invoked: the durable
    // marker MUST be committed before any side-effect.
    let statusAtDispatch: string | null = null;
    let resumeStartedAtAtDispatch: Date | null = null;
    let currentStepIdAtDispatch: string | null = null;

    const createSession = installCreateSession(async () => sessionResult());
    const runFlow = vi.fn(async () => {
      const row = await readRun(runId);

      statusAtDispatch = row.status;
      resumeStartedAtAtDispatch = row.resumeStartedAt;
      currentStepIdAtDispatch = row.currentStepId;
    });

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "resumed" });
    // ADR-175: the agent arm takes the SAME door the redispatch arm takes.
    expect(createSession).not.toHaveBeenCalled();
    expect(runFlow).toHaveBeenCalledTimes(1);
    expect(runFlow).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({
        crashResume: { targetStepId: "implement" },
        executionHosts: hosts,
      }),
    );
    expect(statusAtDispatch).toBe("Running");
    expect(resumeStartedAtAtDispatch).not.toBeNull();
    expect(currentStepIdAtDispatch).toBe("implement");

    // ADR-166 D3: the claim minted the `recover` generation before the dispatch.
    const [assignment] = await db
      .select({
        id: schema.executionAssignments.id,
        epoch: schema.executionAssignments.epoch,
        placementReason: schema.executionAssignments.placementReason,
      })
      .from(schema.executionAssignments)
      .where(eq(schema.executionAssignments.runId, runId));

    expect(assignment).toMatchObject({ epoch: 1, placementReason: "recover" });
  }, 60_000);

  it("ADR-175: a crashed `judge` with a retained handle resumes instead of being discarded", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "adjudicate",
      acpSessionId: "acp-judge",
    });
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "resumed" });
    expect(runFlow).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({ crashResume: { targetStepId: "adjudicate" } }),
    );
  }, 60_000);

  // One case per discriminant arm: half-A-tested plus half-B-tested is not
  // A∘B-tested, and `driveResume` is SHARED with the scheduler's promotion.
  it.each(["scratch", "agent"] as const)(
    "refuses a %s run before the flow-only arm — its own recovery owner drives it",
    async (runKind) => {
      const runId = await seedRun({
        status: "Crashed",
        runKind,
        currentStepId: "implement",
        acpSessionId: `acp-${runKind}`,
      });
      const runFlow = vi.fn(async () => {});

      const result = await resumeCrashedRun(runId, {
        db,
        executionHosts: hosts,
        runFlow,
      });

      expect(result).toEqual({ state: "unresumable" });
      expect(runFlow).not.toHaveBeenCalled();
    },
    60_000,
  );
});

describe("resumeCrashedRun — redispatch (session-less retry_safe node)", () => {
  it("IT-EDGE-HPL-07 leaves an untouched predecessor Pending assignment out of slot occupancy", async () => {
    const pending = await seedRun({ status: "Pending" });
    const hostId = randomUUID();
    const hostKey = `eh_${hostId}`;
    await testDatabase.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(schemaModule.executionHosts).values({
        id: hostId, hostKey, displayName: "Direct predecessor",
        kind: "local_direct", transport: { kind: "local_direct", role: "secondary" }, readiness: "ready",
        capabilities: { workspaceProtocol: [1] },
      });
      await mintAssignment(tx, { runId: pending, hostId, reason: "launch" });
    });
    const endpoint = {
      MAISTER_SELECTED_EXECUTION_HOST_KEY: hostKey,
      MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS: "1",
      MAISTER_SUPERVISOR_URL: "http://127.0.0.1:12345",
    };
    const priorEndpoint = Object.keys(endpoint).map((name) => [name, process.env[name]] as const);
    for (const [name, value] of Object.entries(endpoint)) vi.stubEnv(name, value);
    try {
      await expect(selectInteractiveProjectHost(testDatabase.db, projectId, executorId, {
        kind: "pinned", executionHostId: hostId,
      })).resolves.toMatchObject({ hostId, occupied: 0, total: 1 });
      const next = await seedRun({ status: "Pending" });
      await testDatabase.db.transaction(async (tx) => {
        await mintAssignment(tx, { runId: next, hostId, reason: "launch" });
        expect(await reserveRunHostCapacity(tx as unknown as Db, next)).toBeNull();
      });
      await expect(selectInteractiveProjectHost(testDatabase.db, projectId, executorId, {
        kind: "pinned", executionHostId: hostId,
      })).rejects.toMatchObject({ details: { reason: "launch_execution_host_capacity" } });
    } finally {
      for (const [name, value] of priorEndpoint) vi.stubEnv(name, value);
    }
  });

  it("IT-EDGE-HPL-06 skips an older answered Flow blocked by an Agent's slot on another pool", async () => {
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";
    const earlier = await seedRun({ status: "NeedsInputIdle" });
    const later = await seedRun({ status: "NeedsInputIdle" });
    const busyAgent = await seedRun({ status: "Running", runKind: "agent" });
    const ownerA = await seedRetainedFlowOwner(earlier);
    const ownerB = await seedRetainedFlowOwner(later);
    await testDatabase.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      for (const { hostId } of [ownerA, ownerB])
        await tx.update(schemaModule.executionHostObservations).set({ ownerSlots: 1 })
          .where(eq(schemaModule.executionHostObservations.hostId, hostId));
      await mintAssignment(tx, { runId: busyAgent, hostId: ownerA.hostId, reason: "launch" });
      expect(await reserveRunHostCapacity(tx as unknown as Db, busyAgent)).toBeNull();
    });
    await db.update(runs).set({ resumeRequestedAt: new Date(1_000) }).where(eq(runs.id, earlier));
    await db.update(runs).set({ resumeRequestedAt: new Date(2_000) }).where(eq(runs.id, later));

    const resumeRun = vi.fn();
    await expect(promoteNextPending({ db: testDatabase.db, pool: "flow", resumeRun })).resolves.toMatchObject({ promotedRunId: later });
    expect(resumeRun).toHaveBeenCalledWith(later);
    expect((await readRun(earlier)).status).toBe("NeedsInputIdle");
    expect(await getLatestAssignment(testDatabase.db, later)).toMatchObject({ executionHostId: ownerB.hostId, epoch: 2 });
  });

  it("records permanent loss only after the enrolled owner's observed lease expires", async () => {
    const runId = await seedRun({ status: "Running" });
    const { hostId, hostKey, bootId } = await seedRetainedFlowOwner(runId);
    const operatorId = randomUUID();
    await db.insert(users).values({ id: operatorId, email: `${operatorId}@maister.local`, role: "admin", accountStatus: "active" });
    const active = await testDatabase.db.transaction(async (tx) => {
      const assignment = await mintAssignment(tx, { runId, hostId, reason: "resume" });
      expect(await reserveRunHostCapacity(tx as unknown as Db, runId)).toBeNull();
      return assignment;
    });
    const commandId = randomUUID();
    await db.insert(executionCommands).values({ id: commandId, runId, executionAssignmentId: active.id,
      executionHostId: hostId, assignmentEpoch: active.epoch, kind: "session.create", state: "accepted", attempts: 1, maxAttempts: 3 });
    const loss = { hostKey, operatorId, observedBootId: bootId, isolationEvidenceRef: "fixture/isolated-enrolled-owner" };

    await expect(declareExecutionHostLoss(testDatabase.db, loss)).rejects.toMatchObject({
      details: { reason: "execution_host_delivery_still_live" },
    });
    await db.update(schemaModule.executionHostDelivery).set({ lastContactAt: new Date(0), expiresAt: new Date(15_000) })
      .where(eq(schemaModule.executionHostDelivery.hostId, hostId));
    await expect(declareExecutionHostLoss(testDatabase.db, loss)).resolves.toMatchObject({
      executionHostId: hostId, abandonedRuns: [runId], replayed: false,
    });
    expect(await getLatestAssignment(testDatabase.db, runId)).toMatchObject({ id: active.id, executionHostId: hostId });
    const [command] = await db.select().from(executionCommands).where(eq(executionCommands.id, commandId));
    expect(command.state).toBe("accepted");
    const [slot] = await db.select().from(schemaModule.executionHostSlotReservations)
      .where(eq(schemaModule.executionHostSlotReservations.assignmentId, active.id));
    expect(slot?.assignmentId).toBe(active.id);
    const [credential] = await db.select({ revokedAt: schemaModule.executionHostEnrollments.credentialRevokedAt })
      .from(schemaModule.executionHostEnrollments).where(eq(schemaModule.executionHostEnrollments.hostId, hostId));
    expect(credential?.revokedAt).toBeInstanceOf(Date);
  });

  it("IT-EDGE-HPL-05 resumes a retained Flow on its enrolled owner despite the configured direct host", async () => {
    const runId = await seedRun({ currentStepId: "verify" });
    const { hostId } = await seedRetainedFlowOwner(runId);
    resetResolverForTests();
    const unavailable = vi.fn(async () => { throw new MaisterError("EXECUTOR_UNAVAILABLE", "Direct supervisor stopped"); });
    const enrolledOnly = { ...hosts, transport: { ...hosts.transport, health: unavailable } };
    const runFlow = vi.fn(async () => {
      expect(await getLatestAssignment(testDatabase.db, runId)).toMatchObject({ executionHostId: hostId, epoch: 2 });
    });

    await expect(resumeCrashedRun(runId, { db, executionHosts: enrolledOnly, runFlow }))
      .resolves.toEqual({ state: "redispatched" });
    expect(runFlow).toHaveBeenCalledTimes(1);
    expect(unavailable).not.toHaveBeenCalled();
  });

  it("Crashed run on a retry_safe check node → {state:'redispatched'}, runFlow called WITH crashResume target, NO createSession", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "verify", // retry_safe check node
      acpSessionId: "acp-check",
    });

    const createSession = installCreateSession(async () => sessionResult());
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "redispatched" });
    // The crash-resume signal carries the retained target so the runner resumes
    // FROM that node (re-runs it once) rather than no-op'ing or restarting.
    // ADR-175 adds `db`/`executionHosts`: without them the runner binds a fresh
    // local host over `getDb()` instead of the caller's handle and the minted
    // assignment.
    expect(runFlow).toHaveBeenCalledWith(
      runId,
      expect.objectContaining({
        crashResume: { targetStepId: "verify" },
        executionHosts: hosts,
      }),
    );
    expect(createSession).not.toHaveBeenCalled();
    expect((await readRun(runId)).status).toBe("Running");
  }, 60_000);

  it("Crashed run on a NON-retry_safe check node → {state:'discard-only'}, no flip, no runFlow", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "guarded", // check node WITHOUT retry_safe
      acpSessionId: null,
    });

    const createSession = installCreateSession(async () => sessionResult());
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "discard-only" });
    expect(runFlow).not.toHaveBeenCalled();
    expect(createSession).not.toHaveBeenCalled();
    expect((await readRun(runId)).status).toBe("Crashed");
  }, 60_000);
});

describe("resumeCrashedRun — discard-only (agent node, null acpSessionId)", () => {
  it("→ {state:'discard-only'}, NO flip (still Crashed), no createSession", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: null,
    });

    const createSession = installCreateSession(async () => sessionResult());
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "discard-only" });
    expect(createSession).not.toHaveBeenCalled();
    expect(runFlow).not.toHaveBeenCalled();
    const row = await readRun(runId);

    expect(row.status).toBe("Crashed");
    expect(row.resumeStartedAt).toBeNull();
  }, 60_000);
});

describe("resumeCrashedRun — cap full → queued (Codex F2)", () => {
  it("cap=1, one live Running + a Crashed agent run → {state:'queued'}, run Pending w/ acpSessionId retained + resume_started_at set, NO createSession", async () => {
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";

    // Fill the single slot with a live Running run.
    const live = await seedRun({ status: "Running", acpSessionId: "acp-live" });

    const crashed = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: "acp-queued",
    });

    const createSession = installCreateSession(async () => sessionResult());
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(crashed, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "queued" });
    expect(createSession).not.toHaveBeenCalled();
    const row = await readRun(crashed);

    expect(row.status).toBe("Pending");
    expect((await readDefaultSession(crashed)).acpSessionId).toBe("acp-queued");
    expect(row.resumeStartedAt).not.toBeNull();
    // The live run is untouched.
    expect((await readRun(live)).status).toBe("Running");
  }, 60_000);
});

describe("resumeCrashedRun — queued resume via scheduler (Codex F2)", () => {
  it("D4: capped Recover, scheduler promotion and driveResume compete with the worker through one actual driver claim", async () => {
    process.env.MAISTER_MAX_CONCURRENT_RUNS = "1";

    const live = await seedRun({ status: "Running", acpSessionId: "acp-live" });
    const crashed = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: "acp-queued",
    });

    // Recover while cap is full → run goes Pending (queued).
    const queuedResult = await resumeCrashedRun(crashed, {
      db,
      executionHosts: hosts,
      runFlow: vi.fn(async () => {}),
    });

    expect(queuedResult).toEqual({ state: "queued" });
    const queuedAssignmentId = (await readRun(crashed))
      .executionAssignmentId as string;

    expect(queuedAssignmentId).toBeTypeOf("string");

    // Free the slot. Promotion must keep the original recovery authority and
    // enter driveResume before either dispatcher can claim the Flow driver.
    await db
      .update(runs)
      .set({ status: "Done", endedAt: new Date() })
      .where(eq(runs.id, live));

    const createSession = installCreateSession(async () => sessionResult());
    const freshLaunch = vi.fn((_id: string) => {});
    const release = Promise.withResolvers<void>();
    const arrivals = new Set<"worker" | "scheduler">();
    const completed = new Set<"worker" | "scheduler">();
    const claims: FlowDriverClaim[] = [];
    const enter = async (
      source: "worker" | "scheduler",
      id: string,
      options?: RunFlowResumeOpts,
    ): Promise<void> => {
      expect(id).toBe(crashed);
      expect(options).toMatchObject({
        crashResume: { targetStepId: "implement" },
      });
      expect((await readRun(id)).executionAssignmentId).toBe(
        queuedAssignmentId,
      );
      arrivals.add(source);
      await release.promise;
      const claim = await claimFlowDriver(db as unknown as Db, {
        runId: id,
        assignmentId: queuedAssignmentId,
      });

      if (claim) claims.push(claim);
      completed.add(source);
    };
    const resumeDispatch = vi.fn((id: string, options?: RunFlowResumeOpts) =>
      enter("scheduler", id, options),
    );

    workerRunFlow.mockImplementation((id, options) =>
      enter("worker", id, options),
    );
    const scopedProbe = vi.spyOn(hosts, "inventoryForRun");
    let worker: ReturnType<typeof startFlowContinuationWorker> | undefined;
    let scheduledResume: ReturnType<typeof driveResume> | undefined;
    const previousGrace = process.env.MAISTER_RECONCILE_GRACE_SECONDS;

    process.env.MAISTER_RECONCILE_GRACE_SECONDS = "1";

    try {
      const promotion = await promoteNextPending({
        db,
        runFlow: (id: string) => void freshLaunch(id),
        resumeRun: (id: string) => {
          scheduledResume = driveResume(id, {
            db,
            executionHosts: hosts,
            runFlow: resumeDispatch,
          });

          return scheduledResume.then(() => undefined);
        },
      });

      expect(promotion.promotedRunId).toBe(crashed);
      await expect
        .poll(() => arrivals.has("scheduler"), { timeout: 15_000 })
        .toBe(true);
      // Observe the real promotion's marker age; do not manufacture an older
      // timestamp or wait an arbitrary delay to make the worker eligible.
      await expect
        .poll(
          async () => {
            const row = await readRun(crashed);

            return Date.now() - (row.resumeStartedAt as Date).getTime();
          },
          { timeout: 15_000 },
        )
        .toBeGreaterThanOrEqual(1_000);
      worker = startFlowContinuationWorker({
        db: db as unknown as Db,
        executionHosts: hosts,
      });
      await expect
        .poll(() => [...arrivals].sort(), { timeout: 15_000 })
        .toEqual(["scheduler", "worker"]);
      expect(scopedProbe).toHaveBeenCalledWith(crashed);
      expect(scopedProbe.mock.calls.every(([id]) => id === crashed)).toBe(true);
      expect((await readRun(crashed)).status).toBe("Running");
      expect(createSession).not.toHaveBeenCalled();
      expect(freshLaunch).not.toHaveBeenCalled();
      expect(resumeDispatch).toHaveBeenCalledWith(
        crashed,
        expect.objectContaining({
          crashResume: { targetStepId: "implement" },
        }),
      );
      release.resolve();
      await expect
        .poll(() => [...completed].sort(), { timeout: 15_000 })
        .toEqual(["scheduler", "worker"]);
      await worker.stop();
      expect(await scheduledResume).toMatchObject({ state: "resumed" });
      expect(claims).toHaveLength(1);
      expect((await readRun(crashed)).flowDriverToken).toBe(claims[0]!.token);
    } finally {
      release.resolve();
      try {
        await worker?.stop();
        await scheduledResume;
        for (const claim of claims)
          await releaseFlowDriverClaim(db as unknown as Db, claim);
      } finally {
        scopedProbe.mockRestore();
        if (previousGrace === undefined)
          delete process.env.MAISTER_RECONCILE_GRACE_SECONDS;
        else process.env.MAISTER_RECONCILE_GRACE_SECONDS = previousGrace;
      }
    }
  }, 60_000);
});

describe("resumeCrashedRun — concurrent 2nd recover → conflict", () => {
  it("two concurrent recovers: exactly one wins, the other returns {state:'conflict'}; ONE createSession total", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: "acp-race",
    });

    const runFlow = vi.fn(async () => {});

    const [a, b] = await Promise.all([
      resumeCrashedRun(runId, { db, executionHosts: hosts, runFlow }),
      resumeCrashedRun(runId, { db, executionHosts: hosts, runFlow }),
    ]);

    const states = [a.state, b.state].sort();

    expect(states).toEqual(["conflict", "resumed"]);
    expect(runFlow).toHaveBeenCalledTimes(1);
  }, 60_000);

  it("a not-Crashed run → {state:'conflict'} with no side-effect", async () => {
    const runId = await seedRun({
      status: "Running",
      currentStepId: "implement",
      acpSessionId: "acp-running",
    });

    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "conflict" });
    expect(runFlow).not.toHaveBeenCalled();
    expect((await readRun(runId)).status).toBe("Running");
  }, 60_000);
});

describe("resumeCrashedRun — transient supervisor failure (no rollback)", () => {
  it("the dispatch throws EXECUTOR_UNAVAILABLE → {state:'transient'}, run LEFT Running, resume_started_at still set", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: "acp-transient",
    });

    const runFlow = vi.fn(async () => {
      throw new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor 503");
    });

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "transient" });
    const row = await readRun(runId);

    // The committed intent survives for the reconcile sweep to re-enter — the
    // marker is what makes that re-entry need no second operator click.
    expect(row.status).toBe("Running");
    expect(row.resumeStartedAt).not.toBeNull();
    expect(row.currentStepId).toBe("implement");
  }, 60_000);
});

describe("resumeCrashedRun — unresumable dispatch", () => {
  it("the dispatch throws CHECKPOINT → {state:'unresumable'}, run back to Crashed, resume_started_at CLEARED", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: "acp-checkpoint",
    });
    const runFlow = vi.fn(async () => {
      throw new MaisterError("CHECKPOINT", "unresumable session");
    });

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "unresumable" });
    const row = await readRun(runId);

    expect(row.status).toBe("Crashed");
    expect(row.resumeStartedAt).toBeNull();
  }, 60_000);

  it("an agent recover with no resolvable target node → {state:'unresumable'} with no dispatch", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "implement",
      acpSessionId: "acp-no-target",
    });

    // The run reaches driveResume, then loses its cursor before the dispatch —
    // the state a torn write leaves. The arm must refuse rather than dispatch a
    // recover it cannot aim.
    const runFlow = vi.fn(async () => {});
    const result = await driveResume(runId, {
      db,
      executionHosts: hosts,
      runFlow,
      assignmentId: null,
    });

    expect(result).toEqual({ state: "unresumable" });
    expect(runFlow).not.toHaveBeenCalled();
  }, 60_000);
});

// ADR-181 C26 in the recover direction (the plan's Follow-up "Recover does not
// respect the workspace lifecycle slot"): a live workbench claim owns the
// worktree — a git panel operation under its lease, or a parked PR finalize
// under its promotion claim — so a recover that would put an agent back into
// that tree is refused before any state moves. A lapsed lease owns nothing.
describe("resumeCrashedRun — one writer per worktree (ADR-181)", () => {
  async function holdLifecycleClaim(runId: string, leaseMs: number) {
    const claimedAt = new Date();

    await db
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationName: "discardChanges",
        lifecycleOperationAttemptId: randomUUID(),
        lifecycleOperationExpectedRunStatus: "Crashed",
        lifecycleOperationClaimedAt: claimedAt,
        lifecycleOperationLeaseExpiresAt: new Date(
          claimedAt.getTime() + leaseMs,
        ),
      })
      .where(eq(workspaces.runId, runId));
  }

  async function expectUntouched(runId: string) {
    const row = await readRun(runId);

    expect(row.status).toBe("Crashed");
    expect(row.resumeStartedAt).toBeNull();
    // No `recover` generation was minted for a refused recover.
    expect(
      await db
        .select({ id: schema.executionAssignments.id })
        .from(schema.executionAssignments)
        .where(eq(schema.executionAssignments.runId, runId)),
    ).toHaveLength(0);
  }

  it("refuses while a live lifecycle claim holds the worktree → {state:'workspace-busy'}, nothing moves", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "verify",
      acpSessionId: null,
    });

    await holdLifecycleClaim(runId, 60_000);
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "workspace-busy" });
    expect(runFlow).not.toHaveBeenCalled();
    await expectUntouched(runId);
  }, 60_000);

  it("refuses while a parked PR finalize holds the promotion claim", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "verify",
      acpSessionId: null,
    });

    await db
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: randomUUID(),
        promotionClaimedAt: new Date(),
      })
      .where(eq(workspaces.runId, runId));
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "workspace-busy" });
    expect(runFlow).not.toHaveBeenCalled();
    await expectUntouched(runId);
  }, 60_000);

  it("a lapsed lease owns nothing: the recover proceeds", async () => {
    const runId = await seedRun({
      status: "Crashed",
      currentStepId: "verify",
      acpSessionId: null,
    });

    await holdLifecycleClaim(runId, -1_000);
    const runFlow = vi.fn(async () => {});

    const result = await resumeCrashedRun(runId, {
      db,
      executionHosts: hosts,
      runFlow,
    });

    expect(result).toEqual({ state: "redispatched" });
    expect(runFlow).toHaveBeenCalledTimes(1);
    expect((await readRun(runId)).status).toBe("Running");
  }, 60_000);
});
