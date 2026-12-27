// ADR-166 T3.4 — startup + periodic recovery + retention (V1–V8) against a
// REAL supervisor child (SIGKILL + restart on the same state dir for W4); V8
// pages a fake host keyed like the real one.

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";

import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/node-postgres";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { isolationCapabilityDigest } from "../../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../../runtime/isolation-access-policy";
import {
  WORKSPACE_RUN_OPERATION,
  workspaceCommandRequestDigest,
} from "../../../../runtime/workspace-prepare";

import * as fullSchema from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  getAssignmentById,
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import {
  commandReceiptFamily,
  requiresOrdinaryReceipt,
} from "@/lib/execution-host/command-authority";
import { deliverCommand } from "@/lib/execution-host/deliverer";
import { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import { recordOutboundPreflightRefusal } from "@/lib/execution-host/outbound-command-continuity";
import { buildEnvelope, issueCommand } from "@/lib/execution-host/ledger";
import { createExecutionHosts } from "@/lib/execution-host/client";
import {
  claimDelivering,
  getCommand,
  insertCommand,
  requeueDelivering,
  listCommandsForRun,
} from "@/lib/execution-host/commands";
import {
  recoverExecutionCommands,
  releaseStaleAssignments,
} from "@/lib/execution-host/recovery";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import { OPEN_COMMANDS_PAGE_SIZE } from "@/lib/execution-host/commands";
import { resetRegistrarStateForTests } from "@/lib/execution-host/registrar";
import { resetResolverForTests } from "@/lib/execution-host/resolver";
import { CANONICAL_PROJECTION_CONSUMERS } from "@/lib/execution-host/events/projection-consumers";
import { canonicalProjectors } from "@/lib/execution-host/events/projection-runtime";
import {
  startProjectionWorker,
  type ProjectionWorker,
} from "@/lib/execution-host/events/projection-worker";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import {
  publishRuntimeObject,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { runReconcileSweep } from "@/lib/reconcile";
import { testRunnerSnapshot } from "@/lib/__tests__/runner-fixtures";
import { startFlowContinuationWorker } from "@/lib/flows/graph/continuation-worker";
import { findHostRestartRecovery } from "@/lib/runs/host-restart-recovery";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { UNKNOWN_OUTCOME_DETAIL } from "@/lib/execution-host/contracts";
import { MaisterError } from "@/lib/errors";
import {
  seedLocalHost,
  seedProjectRow,
  seedRun,
  seedWorkspace,
} from "@/test-support/execution-host-seed";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import { addWorktree, initRepo } from "@/test-support/git-fixture";
import { seedOwnedCreate } from "@/test-support/owned-offline-agent";
import {
  closeTestPool,
  createTestPool,
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";
import { holdProjection } from "@/test-support/projection-hold";
import { seedNodePromptOwner } from "@/test-support/prompt-owner-fixture";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import {
  claimAddressedRunStop,
  hasPendingStopBlockingCommands,
} from "@/lib/execution-host/workspace-stop";
import { refuseUnsentWorkspaceDispatch } from "@/lib/execution-host/workspace-isolation-retirement";
import { RUN_ISOLATION_CHANGED } from "@/lib/execution-isolation/run-projection-contract";
import {
  findProcessIdentity,
  invocationFromEnvironment,
} from "@/test-support/process-invocation";

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: Db;
let sup: RealSupervisor;
const resources = new AsyncDisposableStack();
let hosts: ExecutionHosts;
let project: { id: string; slug: string; repoPath: string };
let hostId: string;
let projectionWorker: ProjectionWorker;

const CREATE_PAYLOAD = {
  stepId: "s1",
  executor: { agent: "claude" as const, model: "mock" },
};

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function seedFlowRun(name: string, status = "Running") {
  const runId = await seedRun(testDatabase.db, {
    projectId: project.id,
    status,
  });
  const worktreePath = await addWorktree(
    project.repoPath,
    `${sup.runtimeRoot}/wt-${name}`,
    `maister/${name}`,
  );

  await seedWorkspace(testDatabase.db, {
    runId,
    projectId: project.id,
    worktreePath,
    parentRepoPath: project.repoPath,
  });

  return runId;
}

async function mint(runId: string, reason: "launch" | "resume" = "launch") {
  return db.transaction((tx) =>
    mintAssignment(tx as unknown as Db, { runId, hostId, reason }),
  );
}

async function attemptRow(id: string) {
  const rows = (await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.id, id))) as unknown as Array<{
    executionAssignmentId: string | null;
  }>;

  return rows[0] ?? null;
}

async function runSessionRow(runId: string) {
  const rows = (await db
    .select()
    .from(schema.runSessions)
    .where(eq(schema.runSessions.runId, runId))) as unknown as Array<{
    id: string;
    hostSessionId: string | null;
    acpSessionId: string | null;
    executionAssignmentId: string | null;
  }>;

  return rows[0] ?? null;
}

async function untilState(id: string, states: string[], timeoutMs = 15_000) {
  const deadline = Date.now() + timeoutMs;

  for (;;) {
    const row = await getCommand(db, id);

    if (row && states.includes(row.state)) return row;
    if (Date.now() > deadline) {
      throw new Error(
        `command ${id} never reached ${states.join("|")} (now ${row?.state})`,
      );
    }
    await sleep(50);
  }
}

// A db whose NEXT `transaction` call fails — the ack-write crash window (W2).
function withAckFault(base: Db): { db: Db; arm: () => void } {
  let armed = false;
  const proxied = new Proxy(base, {
    get(target, prop, receiver) {
      if (prop === "transaction" && armed) {
        armed = false;

        return async () => {
          throw new Error("injected: connection lost before the ack write");
        };
      }

      return Reflect.get(target, prop, receiver);
    },
  });

  return { db: proxied as Db, arm: () => (armed = true) };
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "eh_recovery_test",
  });
  resources.defer(() => testDatabase.stop());
  db = testDatabase.db as unknown as Db;
  // `--hang-prompt` never completes a turn: the W4 window needs a prompt that
  // is still `accepted` when the host is killed.
  sup = await startRealSupervisor({ fixtureArgs: ["--hang-prompt"] });
  // These closures follow the active host and projector through the real restarts.
  resources.defer(() => sup.kill());
  resources.defer(useRealSupervisorUrl(sup.url));
  resources.defer(resetRegistrarStateForTests);
  resources.defer(resetResolverForTests);
  resources.defer(() => projectionWorker?.stop());
  resources.defer(stopRuntimeEventConsumers);
  resetRegistrarStateForTests();
  resetResolverForTests();
  project = await seedProjectRow(testDatabase.db, {
    repoPath: await initRepo(`${sup.runtimeRoot}/repo`),
  });
  hosts = createExecutionHosts({ db });
  const probe = await hosts.forRun(await seedFlowRun("probe"), {
    reason: "launch",
  });

  hostId = probe.host.id;
  projectionWorker = startProjectionWorker({
    db,
    projectors: canonicalProjectors,
  });
}, 180_000);

afterAll(() => resources.disposeAsync());

describe("execution-command recovery (real supervisor)", () => {
  it("IT-EDGE-RPC-02 fences a detached driver before its first host effect", async () => {
    const runId = await seedFlowRun("stale-driver");
    const assignment = await mint(runId);
    const client = await hosts.forAssignment(assignment);

    await releaseAssignmentForRun(db, runId, "run_terminal");

    await expect(
      issueCommand(db, {
        assignment,
        host: client.host,
        kind: "session.create",
        payload: CREATE_PAYLOAD,
        maxAttempts: 1,
      }),
    ).rejects.toMatchObject({ details: { reason: "assignment_fenced" } });
    const [row] = await listCommandsForRun(db, runId);

    expect(row).toMatchObject({ state: "fenced", attempts: 0 });
    expect(await defaultTransport().getCommandReceipt(row.id)).toBeNull();
  });

  it("IT-EDGE-RPC-02 keeps a lost ACK recoverable if the assignment changes before retry", async () => {
    const runId = await seedFlowRun("changed-before-retry");
    const assignment = await mint(runId);
    const faulty = withAckFault(db);
    const client = await createExecutionHosts({ db: faulty.db }).forAssignment(assignment);
    const handle = await client.ensureWorkspace();
    faulty.arm();
    await expect(client.releaseWorkspace(handle)).rejects.toThrow(/injected/);
    const release = (await listCommandsForRun(db, runId)).find((row) => row.kind === "workspace.release")!;
    const { row } = await requeueDelivering(db, release.id);
    if (!row) throw new Error("Expected the original command");
    await mint(runId, "resume");
    const envelope = buildEnvelope({
      commandId: row.id,
      kind: row.kind,
      hostKey: client.host.hostKey,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      runId,
      payload: {},
      issuedAt: row.createdAt,
    });
    await expect(deliverCommand({
      db, command: row, envelope,
      send: () => defaultTransport().releaseWorkspace(handle, envelope),
    })).rejects.toMatchObject({ details: { reason: "effect_unconfirmed" } });
    expect(await getCommand(db, release.id)).toMatchObject({
      state: "delivering", transportState: "reconciliation_required",
    });
    await recoverExecutionCommands({ db, graceMs: 0 });
    expect(await getCommand(db, release.id)).toMatchObject({ state: "succeeded" });
  });

  it("IT-RPC-02 folds an ordinary release after ACK loss and assignment closure exactly once", async () => {
    const runId = await seedFlowRun("receipt-release");
    const assignment = await mint(runId);
    const faulty = withAckFault(db);
    const client = await createExecutionHosts({ db: faulty.db }).forAssignment(
      assignment,
    );
    const handle = await client.ensureWorkspace();

    faulty.arm();
    await expect(client.releaseWorkspace(handle)).rejects.toThrow(/injected/);
    const row = (await listCommandsForRun(db, runId)).find(
      (command) => command.kind === "workspace.release",
    )!;

    expect(row).toMatchObject({ state: "delivering", attempts: 1 });
    await releaseAssignmentForRun(db, runId, "run_terminal");
    const retry = { ...row, attempts: 2 };

    for (const kind of [
      "workspace.release",
      "workspace.observe_head",
      "workspace.publication",
    ] as const)
      expect(requiresOrdinaryReceipt({ ...retry, kind })).toBe(true);
    const claimed = {
      ...retry,
      payload: {
        dispositionId: randomUUID(),
        disposition: "archive",
        proof: "3".repeat(64),
        quiescenceId: randomUUID(),
        generation: 1,
        claimId: randomUUID(),
        fence: 1,
      },
    };

    expect(requiresOrdinaryReceipt(claimed)).toBe(false);
    expect(commandReceiptFamily(claimed)).toBe("workspace");
    expect(() =>
      commandReceiptFamily({ ...claimed, payload: { claimId: "invalid" } }),
    ).toThrow(/release/);
    await expect(insertCommand(db, {
      assignmentId: assignment.id,
      hostId: assignment.executionHostId,
      runId,
      assignmentEpoch: assignment.epoch,
      kind: "workspace.release",
      targetSessionId: handle,
      payload: { generation: 1, dispositionId: randomUUID() },
      maxAttempts: 1,
    })).rejects.toThrow(/Invalid retained workspace.release/);
    const receipt = await defaultTransport().getCommandReceipt(row.id);

    expect(receipt).toMatchObject({
      commandId: row.id,
      phase: "completed",
      kind: row.kind,
    });

    const pool = createTestPool({ connectionString: testDatabase.databaseUrl });

    try {
      const replica = drizzle(pool, { schema: fullSchema });

      await recoverExecutionCommands({ db: replica, graceMs: 0 });
      await recoverExecutionCommands({ db, graceMs: 0 });
      expect(await getCommand(db, row.id)).toMatchObject({
        state: "succeeded",
        attempts: 1,
      });

      await replica
        .update(fullSchema.runs)
        .set({ status: "Done" })
        .where(eq(fullSchema.runs.id, runId));
      const now = new Date(Date.now() + 8 * 86_400_000);

      await retireEligibleCommands({
        db: replica,
        hosts: createExecutionHosts({ db: replica }),
        now,
      });
      const retired = await getCommand(db, row.id);

      expect(retired?.retiredAt).toEqual(now);
      expect(
        (await defaultTransport().getCommandReceipt(row.id))?.body,
      ).toEqual({ retired: true });
      await retireEligibleCommands({
        db,
        hosts,
        now: new Date(now.getTime() + 1_000),
      });
      expect((await getCommand(db, row.id))?.retiredAt).toEqual(now);
    } finally {
      await closeTestPool(pool);
    }
  });

  async function seedDirectCreate(name: string) {
    const runId = await seedFlowGraphRun(name);
    const assignment = await mint(runId);
    const nodeAttemptId = randomUUID();

    await db.insert(fullSchema.nodeAttempts).values({
      id: nodeAttemptId, runId, nodeId: "s1", nodeType: "ai_coding", attempt: 1,
      status: "Running", executionAssignmentId: assignment.id, actionPromptOrdinal: 0,
    });
    const owner = { variant: "node", nodeAttemptId, promptOrdinal: 0 } as const;
    const prepare = async () => ({ ...CREATE_PAYLOAD, nodeAttemptId });

    return { runId, assignment, owner, prepare };
  }

  it("reclaims a direct create without a receipt after its delivery budget using the same command", async () => {
    const { runId, assignment, owner, prepare } = await seedDirectCreate("expired-create");
    const client = await hosts.forAssignment(assignment);

    await client.ensureWorkspace();
    await expect(client.createOwnedSession(owner, prepare, {
      onAdmitted: async () => { throw new Error("driver lost after admission"); },
    })).rejects.toBeInstanceOf(SessionCreatePending);
    const [admitted] = (await listCommandsForRun(db, runId)).filter((row) => row.kind === "session.create");

    // Model the crashed process's last committed transition before the POST.
    const claim = await claimDelivering(db, admitted.id, 0, {
      now: new Date(Date.now() - COMMAND_POLICY["session.create"].timeoutMs),
    });

    expect(claim.changed).toBe(true);
    const recovered = await client.createOwnedSession(owner, prepare);

    expect(await getCommand(db, admitted.id)).toMatchObject({ state: "succeeded", attempts: 2 });
    expect((await runSessionRow(runId))?.hostSessionId).toBe(recovered.sessionId);
  });

  it("keeps a live direct create through a concurrent redrive and settles its lost reply before Stop", async () => {
    const { runId, assignment, owner, prepare } = await seedDirectCreate("lost-create-reply");
    const other = await hosts.forAssignment(assignment);
    const base = defaultTransport();
    let redrive: PromiseSettledResult<Awaited<ReturnType<typeof other.createOwnedSession>>> | undefined;
    const client = await createExecutionHosts({
      db,
      transport: {
        ...base,
        createSession: async (envelope, options) => {
          // A continuation worker sees a live delivery but the host has no receipt yet.
          [redrive] = await Promise.allSettled([other.createOwnedSession(owner, prepare)]);
          await base.createSession(envelope, options);
          throw new MaisterError("EXECUTOR_UNAVAILABLE", "lost create reply", {
            details: { transport: UNKNOWN_OUTCOME_DETAIL },
          });
        },
      },
    }).forAssignment(assignment);

    await client.ensureWorkspace();
    const [launch] = await Promise.allSettled([client.createOwnedSession(owner, prepare)]);

    expect(redrive).toMatchObject({
      status: "rejected",
      reason: expect.any(SessionCreatePending),
    });
    expect(launch).toMatchObject({
      status: "rejected",
      reason: expect.any(SessionCreatePending),
    });
    const [create] = (await listCommandsForRun(db, runId)).filter((row) => row.kind === "session.create");

    expect(create).toMatchObject({ state: "queued", attempts: 1 });
    expect(hasPendingStopBlockingCommands([create])).toBe(true);
    const receipt = await base.getCommandReceipt(create.id);

    if (receipt?.phase !== "completed") throw new Error("Supervisor did not finish the create");
    await recoverExecutionCommands({ db, graceMs: 0 });
    const settled = await getCommand(db, create.id);

    if (!settled) throw new Error("Lost the original session create command");
    expect(settled).toMatchObject({
      state: "succeeded", attempts: 1, result: receipt.body,
      transportState: "acknowledged", nextAttemptAt: null,
    });
    expect(hasPendingStopBlockingCommands([settled])).toBe(false);
    expect((await runSessionRow(runId))?.hostSessionId).toBe(receipt.body.sessionId);
    expect((await hosts.local().listSessions()).filter((session) => session.runId === runId)).toHaveLength(1);
  });

  it("refuses caller-supplied isolation before an unowned create can adopt or dispatch", async () => {
    const runId = await seedFlowRun("unowned-isolation");
    const assignment = await mint(runId);
    const client = await createExecutionHosts({ db }).forAssignment(assignment);
    const prepared = { ...CREATE_PAYLOAD, isolationIntent: null };
    await expect(client.createSession(prepared)).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "isolation_unavailable" },
    });
    expect(await listCommandsForRun(db, runId)).toEqual([]);
  });

  it("V1 (W2): a create whose ack write died is folded from the receipt — no second session; the fold stamps the attempt's driver generation", async () => {
    const runId = await seedFlowRun("v1");
    const assignment = await mint(runId);
    const faulty = withAckFault(db);
    const faultyHosts = createExecutionHosts({ db: faulty.db });
    const client = await faultyHosts.forAssignment(assignment);
    // The flow attempt the session serves — stamped in the ack transaction
    // (the client's or the fold's, never at append time).
    const nodeAttemptId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: nodeAttemptId,
      runId,
      nodeId: "s1",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Running",
    });

    // Adopt first (clean), then arm the fault for the create's ack tx.
    await client.ensureWorkspace();
    faulty.arm();
    await expect(
      client.createSession({ ...CREATE_PAYLOAD, nodeAttemptId }),
    ).rejects.toThrow(/injected/);

    const [createRow] = (await listCommandsForRun(db, runId)).filter(
      (r) => r.kind === "session.create",
    );

    expect(createRow.state).toBe("delivering");
    expect(createRow.payload).toMatchObject({ nodeAttemptId });
    expect(await runSessionRow(runId)).toBeNull();
    expect((await attemptRow(nodeAttemptId))?.executionAssignmentId).toBeNull();

    // Only the fold may write the incarnation: the lifecycle projector is held.
    const release = await holdProjection(testDatabase.pool, {
      consumerName: CANONICAL_PROJECTION_CONSUMERS.lifecycle,
      runId,
    });
    let summary: Awaited<ReturnType<typeof recoverExecutionCommands>>;
    let session: Awaited<ReturnType<typeof runSessionRow>>;

    try {
      summary = await recoverExecutionCommands({ db, graceMs: 0 });
      session = await runSessionRow(runId);
      const [incarnation] = await db
        .select()
        .from(schema.runSessionIncarnations)
        .where(
          eq(
            schema.runSessionIncarnations.hostSessionId,
            session!.hostSessionId,
          ),
        );

      // ADR-167 D5 amendment 2026-09-23: the fold authors the admission row.
      expect(incarnation).toMatchObject({
        state: "created",
        runSessionId: session!.id,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
      });
    } finally {
      await release();
    }

    expect(summary.folded).toBe(1);
    const folded = await getCommand(db, createRow.id);

    expect(folded!.state).toBe("succeeded");
    expect(session?.hostSessionId).toBeTruthy();
    expect(session?.executionAssignmentId).toBe(assignment.id);
    expect((await attemptRow(nodeAttemptId))?.executionAssignmentId).toBe(
      assignment.id,
    );

    const live = (await hosts.local().listSessions()).filter(
      (s) => s.runId === runId,
    );

    expect(live).toHaveLength(1);
    expect(live[0].sessionId).toBe(session!.hostSessionId);
  }, 120_000);

  it("V2 (W1): a queued driverless delete is delivered; a queued create is orphaned without a wire call", async () => {
    const runId = await seedFlowRun("v2");
    const assignment = await mint(runId);
    const client = await hosts.forAssignment(assignment);
    const created = await client.createSession(CREATE_PAYLOAD);
    const deleteRow = await insertCommand(db, {
      id: randomUUID(),
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.delete",
      targetSessionId: created.sessionId,
      payload: {},
      maxAttempts: 3,
      driverless: true,
    });
    const createRow = await insertCommand(db, {
      id: randomUUID(),
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.create",
      payload: {
        ...CREATE_PAYLOAD,
        executionWorkspaceId: "ws_" + "0".repeat(32),
      },
      maxAttempts: 3,
    });
    // The supervisor lists exited sessions too — count LIVE ones.
    const liveSessions = async () =>
      (await hosts.local().listSessions()).filter((s) => s.status === "live");
    const sessionsBefore = (await liveSessions()).length;

    const summary = await recoverExecutionCommands({ db, graceMs: 0 });

    expect(summary.redelivered).toBe(1);
    expect(summary.orphaned).toBe(1);
    expect((await getCommand(db, deleteRow.id))!.state).toBe("succeeded");
    expect((await getCommand(db, createRow.id))!).toMatchObject({
      state: "failed",
      lastError: { reason: "ORPHANED" },
    });

    const sessionsAfter = await liveSessions();

    expect(sessionsAfter.length).toBe(sessionsBefore - 1);
    expect(sessionsAfter.map((s) => s.sessionId)).not.toContain(
      created.sessionId,
    );
  }, 120_000);

  it("V3 (W4): SIGKILL mid-prompt + restart on the same state dir → turn_lost, same key, new boot id, run reconciled Crashed", async () => {
    const runId = await seedFlowRun("v3");

    // Launched as long ago as its attempt (the fixture seeds it an hour back):
    // the seed helper's run is a scratch run, whose grace anchor is its own
    // launch or newest user message, never a node attempt (ADR-175
    // 2026-09-26).
    await testDatabase.pool.query(
      `UPDATE runs SET started_at = now() - interval '1 hour' WHERE id = $1`,
      [runId],
    );
    const assignment = await mint(runId);
    const client = await hosts.forAssignment(assignment);
    const created = await client.createSession(CREATE_PAYLOAD);
    const beforeHealth = await hosts.local().health();

    // Durable prompt recovery must work without a process-local SSE subscriber.
    const handle = await client.prompt(
      created.hostSessionId,
      {
        stepId: "s1",
        prompt: "hang",
      },
      {
        admitOwner: await seedNodePromptOwner(
          db,
          client,
          created.hostSessionId,
        ),
      },
    );

    await untilState(handle.commandId, ["accepted"]);

    sup = await sup.restart();
    const afterHealth = await hosts.local().health();

    expect(beforeHealth.kind).toBe("ready");
    expect(afterHealth.kind).toBe("ready");
    if (beforeHealth.kind !== "ready" || afterHealth.kind !== "ready") return;
    expect(afterHealth.identity?.hostKey).toBe(beforeHealth.identity?.hostKey);
    expect(afterHealth.identity?.bootId).not.toBe(
      beforeHealth.identity?.bootId,
    );

    // The live driver observes the loss through its own receipt lookup.
    await expect(
      client.waitForPrompt(handle, { signal: AbortSignal.timeout(15_000) }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        isMaisterError(err) && err.details?.reason === "turn_lost",
    );

    // Startup already committed a rejected receipt and canonical terminal.
    // A second recovery pass preserves that exact nested error and evidence;
    // it cannot reset a verified command to synthesize a second failure.
    await recoverExecutionCommands({ db, graceMs: 0 });
    expect(await getCommand(db, handle.commandId)).toMatchObject({
      state: "failed",
      lastError: { code: "PRECONDITION", details: { reason: "turn_lost" } },
      terminalEvidenceSha256: expect.stringMatching(/^[a-f0-9]{64}$/),
      receiptEvidence: {
        phase: "rejected",
        body: { details: { reason: "turn_lost" } },
      },
    });

    // The existing reconcile classifies the run: Running, no live session,
    // no checkpoint → Crashed.
    await runReconcileSweep({ db });
    const [run] = (await db
      .select({ status: schema.runs.status })
      .from(schema.runs)
      .where(eq(schema.runs.id, runId))) as Array<{ status: string }>;

    expect(run.status).toBe("Crashed");
  }, 180_000);

  it("V4: a delivering row younger than the grace is left alone", async () => {
    const runId = await seedFlowRun("v4");
    const assignment = await mint(runId);
    const row = await insertCommand(db, {
      id: randomUUID(),
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "session.cancel",
      targetSessionId: "sess-none",
      payload: {},
      maxAttempts: 3,
    });

    await db
      .update(schema.executionCommands)
      .set({ state: "delivering", deliveringSince: new Date(), attempts: 1 })
      .where(eq(schema.executionCommands.id, row.id));

    const summary = await recoverExecutionCommands({ db });

    expect(summary.skippedInFlight).toBeGreaterThanOrEqual(1);
    expect((await getCommand(db, row.id))!.state).toBe("delivering");
  });

  it("V5: the sweep releases active assignments under non-owned statuses only — Pending and Running keep theirs; NeedsInputIdle, Review and Crashed lose them", async () => {
    const seedWith = (status: string) =>
      seedRun(testDatabase.db, { projectId: project.id, status });
    const owned = {
      Pending: await mint(await seedWith("Pending")),
      Running: await mint(await seedWith("Running")),
    };
    const stale = {
      NeedsInputIdle: await mint(await seedWith("NeedsInputIdle")),
      Review: await mint(await seedWith("Review")),
      Crashed: await mint(await seedWith("Crashed")),
    };

    const released = await releaseStaleAssignments({ db, graceMs: 0 });

    expect(released).toBeGreaterThanOrEqual(Object.keys(stale).length);
    for (const [status, assignment] of Object.entries(stale)) {
      expect(await getAssignmentById(db, assignment.id), status).toMatchObject({
        state: "released",
        releasedReason: "sweep",
      });
    }
    for (const [status, assignment] of Object.entries(owned)) {
      expect((await getAssignmentById(db, assignment.id))!.state, status).toBe(
        "active",
      );
    }
  });

  it("V6: age alone retires nothing — an 8-day-old terminal row with no owner disposition stays whole", async () => {
    const runId = await seedRun(testDatabase.db, { projectId: project.id });
    const assignment = await mint(runId);
    const insertTerminal = async (ageDays: number) => {
      const row = await insertCommand(db, {
        id: randomUUID(),
        runId,
        assignmentId: assignment.id,
        hostId,
        assignmentEpoch: assignment.epoch,
        kind: "session.cancel",
        payload: {},
        maxAttempts: 3,
      });
      const completedAt = new Date(Date.now() - ageDays * 24 * 60 * 60 * 1000);

      await db
        .update(schema.executionCommands)
        .set({ state: "succeeded", completedAt })
        .where(eq(schema.executionCommands.id, row.id));

      return row.id;
    };
    const old = await insertTerminal(8);
    const recent = await insertTerminal(6);

    const summary = await retireEligibleCommands({ db, hosts });

    // The run is still live, so BOTH are protected by state, not by age; the
    // scan still advanced past them.
    expect(summary.retired).toBe(0);
    expect(summary.reasons.run_retained).toBeGreaterThanOrEqual(2);
    expect(await getCommand(db, old)).not.toBeNull();
    expect(await getCommand(db, recent)).not.toBeNull();
  });

  it("V7 (W2, no receipt): a delivering driverless row is requeued and re-delivered; a delivering non-driverless row is orphaned", async () => {
    const runId = await seedFlowRun("v7");
    const assignment = await mint(runId);
    const insertDelivering = async (
      kind: "session.delete" | "session.cancel",
      driverless: boolean,
    ) => {
      const row = await insertCommand(db, {
        id: randomUUID(),
        runId,
        assignmentId: assignment.id,
        hostId,
        assignmentEpoch: assignment.epoch,
        kind,
        targetSessionId: `sess-v7-${randomUUID()}`,
        payload: {},
        maxAttempts: 3,
        driverless,
      });

      // Sent before the crash, never acknowledged — and the host never saw it.
      await db
        .update(schema.executionCommands)
        .set({
          state: "delivering",
          deliveringSince: new Date(Date.now() - 120_000),
          attempts: 1,
        })
        .where(eq(schema.executionCommands.id, row.id));

      return row;
    };
    const driverless = await insertDelivering("session.delete", true);
    const driven = await insertDelivering("session.cancel", false);

    const summary = await recoverExecutionCommands({ db, graceMs: 0 });

    expect(summary.redelivered).toBeGreaterThanOrEqual(1);
    expect(summary.orphaned).toBeGreaterThanOrEqual(1);
    // Requeued (attempts kept), claimed again, delivered: the host's 404 for
    // the unknown session is the `gone` outcome.
    expect(await getCommand(db, driverless.id)).toMatchObject({
      state: "succeeded",
      attempts: 2,
      result: { outcome: "gone" },
    });
    expect(await getCommand(db, driven.id)).toMatchObject({
      state: "failed",
      attempts: 1,
      lastError: { reason: "ORPHANED" },
    });
  }, 60_000);

  it("ignores a stale missing receipt after another recovery has dispatched the delete", async () => {
    const runId = await seedFlowRun("stale-delete");
    const assignment = await mint(runId);
    const client = await hosts.forAssignment(assignment);
    const { sessionId } = await client.createSession(CREATE_PAYLOAD);
    const { row, envelope } = await issueCommand(db, {
      assignment,
      host: client.host,
      kind: "session.delete",
      targetSessionId: sessionId,
      payload: {},
      maxAttempts: COMMAND_POLICY["session.delete"].maxAttempts,
      driverless: true,
    });
    const first = await claimDelivering(db, row.id, 0);

    if (!first.row) throw new Error("Missing delete command");
    await recordOutboundPreflightRefusal(
      db,
      first.row,
      new MaisterError("EXECUTOR_UNAVAILABLE", "No delivery lease", {
        details: { transport: "not_sent" },
      }),
    );
    const base = defaultTransport();
    const stale = await recoverExecutionCommands({
      db,
      graceMs: 0,
      transport: {
        ...base,
        async getCommandReceipt(id) {
          const receipt = await base.getCommandReceipt(id);

          if (id === row.id) {
            // A second sweep wins the claim and sends before the first 404 arrives.
            await requeueDelivering(db, id);
            await claimDelivering(db, id, 1);
            await base.deleteSession(sessionId, envelope);
          }

          return receipt;
        },
      },
    });

    expect(stale.errors).toEqual([]);
    expect(await getCommand(db, row.id)).toMatchObject({
      state: "delivering",
      attempts: 2,
      transportState: "dispatching",
    });
    await recoverExecutionCommands({ db, graceMs: 0 });
    expect(await getCommand(db, row.id)).toMatchObject({
      state: "succeeded",
      attempts: 2,
    });
  });

  it("V7b: recovery re-delivers a queued runtime-object deletion and folds catalogue state", async () => {
    const runId = await seedFlowRun("v7-runtime-object");
    const assignment = await mint(runId);
    const client = await hosts.forAssignment(assignment);
    const objectId = randomUUID();
    const bytes = new TextEncoder().encode("recover deletion\u0000é");

    await publishRuntimeObject({
      client,
      objectId,
      kind: "generated_artifact",
      logicalName: "recovery.txt",
      mimeType: "text/plain",
      retentionClass: "run",
      bytes,
    });
    // Upload ACK persists the seal; content opens only after canonical projection.
    await expect
      .poll(
        async () => {
          const [object] = await db
            .select({ state: fullSchema.executionRuntimeObjects.state })
            .from(fullSchema.executionRuntimeObjects)
            .where(eq(fullSchema.executionRuntimeObjects.id, objectId));

          return object?.state;
        },
        { timeout: 10_000 },
      )
      .toBe("available");
    const full = await readRuntimeObjectContent({ db, runId, objectId });
    const partial = await readRuntimeObjectContent({
      db,
      runId,
      objectId,
      range: { start: 3, end: 9 },
    });

    expect(full.content.bytes).toEqual(bytes);
    expect(partial.content.bytes).toEqual(bytes.slice(3, 10));
    const command = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId,
      assignmentEpoch: assignment.epoch,
      kind: "runtime_object.delete",
      targetSessionId: objectId,
      payload: { generation: 1 },
      maxAttempts: 3,
      driverless: true,
    });

    await db
      .update(schema.executionRuntimeObjects)
      .set({ state: "deleting" })
      .where(eq(schema.executionRuntimeObjects.id, objectId));

    const summary = await recoverExecutionCommands({ db, graceMs: 0 });
    const [object] = (await db
      .select()
      .from(schema.executionRuntimeObjects)
      .where(eq(schema.executionRuntimeObjects.id, objectId))) as Array<{
      state: string;
      deletedAt: Date | null;
    }>;

    expect(summary.redelivered).toBeGreaterThanOrEqual(1);
    expect(await getCommand(db, command.id)).toMatchObject({
      state: "succeeded",
    });
    expect(object.state).toBe("deleted");
    expect(object.deletedAt).toBeInstanceOf(Date);
  }, 60_000);

  it("V8: recovery pages past the open-row page size — every queued driverless row of a 501-row backlog is re-delivered", async () => {
    const runId = await seedRun(testDatabase.db, { projectId: project.id });
    const assignment = await mint(runId);
    const [hostRow] = (await db
      .select({ hostKey: schema.executionHosts.hostKey })
      .from(schema.executionHosts)
      .where(eq(schema.executionHosts.id, hostId))) as Array<{
      hostKey: string;
    }>;
    // A fake host wearing the registered key: the recovered envelopes carry
    // the real row's fence, and the fake answers every delete `gone`.
    const fake = createFakeExecutionHost({ hostKey: hostRow.hostKey });
    const total = OPEN_COMMANDS_PAGE_SIZE + 1;
    const ids = Array.from({ length: total }, () => randomUUID());
    const now = new Date();

    await db.insert(schema.executionCommands).values(
      ids.map((id, i) => ({
        id,
        runId,
        executionAssignmentId: assignment.id,
        executionHostId: hostId,
        assignmentEpoch: assignment.epoch,
        kind: "session.delete",
        targetSessionId: `sess-v8-${i}`,
        payload: {},
        state: "queued",
        attempts: 0,
        maxAttempts: 3,
        driverless: true,
        createdAt: now,
        updatedAt: now,
      })),
    );

    const summary = await recoverExecutionCommands({
      db,
      transport: fake.transport,
      graceMs: 0,
    });

    expect(summary.scanned).toBeGreaterThanOrEqual(total);
    expect(summary.redelivered).toBeGreaterThanOrEqual(total);
    expect(
      fake
        .callsOf("deleteSession")
        .filter((c) => c.envelope?.fence.runId === runId),
    ).toHaveLength(total);
    const states = (await listCommandsForRun(db, runId)).map((c) => c.state);

    expect(states).toHaveLength(total);
    expect(new Set(states)).toEqual(new Set(["succeeded"]));
  }, 120_000);
});

// ─── ADR-177: evidence-first crash classification, against a REAL restart ───
//
// V3 above proves the LEDGER half of W4 (the host's own `turn_lost` terminal
// survives a SIGKILL + restart). It cannot prove the RUN half: its row is a
// SCRATCH run (`seedRun` defaults `run_kind`), so it is classified by the
// scratch arm and never reaches the flow agent-node arm this contract edits.
// The family below seeds the shape that arm requires — `run_kind='flow'`, a
// pinned revision whose manifest carries an `ai_coding` node, and
// `current_step_id` pointing at it — and asserts ONE terminal row set across
// three ingest orders.

const ADR177_MANIFEST = {
  schemaVersion: 1,
  name: "adr177",
  nodes: [
    {
      id: "s1",
      type: "ai_coding",
      action: { prompt: "/work" },
      transitions: { success: "s2" },
    },
    { id: "s2", type: "check", action: { command: "true" }, transitions: {} },
  ],
};

let adr177FlowId: string | undefined;
let adr177RevisionId: string | undefined;

async function ensureAdr177Flow(): Promise<{
  flowId: string;
  flowRevisionId: string;
}> {
  if (adr177FlowId && adr177RevisionId)
    return { flowId: adr177FlowId, flowRevisionId: adr177RevisionId };
  adr177FlowId = randomUUID();
  adr177RevisionId = randomUUID();
  await db.insert(schema.flowRevisions).values({
    id: adr177RevisionId,
    flowRefId: "adr177",
    source: "github.com/x/adr177",
    versionLabel: "v1.0.0",
    resolvedRevision: "cafebabe",
    manifestDigest: "sha256:adr177",
    manifest: ADR177_MANIFEST,
    schemaVersion: 1,
    installedPath: "/tmp/flows/adr177",
    packageStatus: "Installed",
  });
  await db.insert(schema.flows).values({
    id: adr177FlowId,
    projectId: project.id,
    flowRefId: "adr177",
    source: "github.com/x/adr177",
    version: "v1.0.0",
    installedPath: "/tmp/flows/adr177",
    manifest: ADR177_MANIFEST,
    schemaVersion: 1,
  });

  return { flowId: adr177FlowId, flowRevisionId: adr177RevisionId };
}

// A run the flow agent-node arm actually classifies. `seedFlowRun` is reused
// for the project/worktree spine, then promoted to a graph flow run.
async function seedFlowGraphRun(name: string): Promise<string> {
  const runId = await seedFlowRun(name);
  const { flowId, flowRevisionId } = await ensureAdr177Flow();

  await db
    .update(schema.runs)
    .set({
      runKind: "flow",
      flowId,
      flowRevisionId,
      currentStepId: "s1",
    })
    .where(eq(schema.runs.id, runId));

  return runId;
}

async function adr177Rows(runId: string) {
  const [run] = (await db
    .select()
    .from(schema.runs)
    .where(eq(schema.runs.id, runId))) as Array<Record<string, any>>;
  const [attempt] = (await db
    .select()
    .from(schema.nodeAttempts)
    .where(eq(schema.nodeAttempts.runId, runId))) as Array<Record<string, any>>;
  const prompts = (await listCommandsForRun(db, runId)).filter(
    (row) => row.kind === "session.prompt",
  );

  return { run, attempt, prompts };
}

it("automatically continues the same Flow after a real supervisor restart", async () => {
  const runId = await seedFlowGraphRun("flow-host-restart-auto");
  const taskId = randomUUID();

  await db.insert(fullSchema.tasks).values({
    id: taskId,
    number: 1001,
    projectId: project.id,
    title: "Resume after host restart",
    prompt: "Finish the work",
    status: "InFlight",
  });
  await db
    .update(fullSchema.runs)
    .set({ taskId })
    .where(eq(fullSchema.runs.id, runId));
  const assignment = await mint(runId);
  const client = await hosts.forAssignment(assignment);
  const created = await client.createSession(CREATE_PAYLOAD);

  await db
    .update(fullSchema.runSessions)
    .set({
      runnerSnapshot: testRunnerSnapshot(randomUUID()),
      capabilityAgent: "claude",
    })
    .where(eq(fullSchema.runSessions.runId, runId));
  const handle = await client.prompt(
    created.hostSessionId,
    { stepId: "s1", prompt: "hang" },
    {
      admitOwner: await seedNodePromptOwner(db, client, created.hostSessionId),
    },
  );

  await untilState(handle.commandId, ["accepted"]);
  sup = await sup.restart({ fixtureArgs: [] });
  await recoverExecutionCommands({ db, graceMs: 0 });
  await runReconcileSweep({ db });
  await expect
    .poll(() => findHostRestartRecovery(db, { runId }), { timeout: 30_000 })
    .toMatchObject({ runId, assignmentId: assignment.id });

  const previousCap = process.env.MAISTER_MAX_CONCURRENT_RUNS;

  // Earlier transport fixtures deliberately leave unowned Running rows.
  process.env.MAISTER_MAX_CONCURRENT_RUNS = "50";
  const worker = startFlowContinuationWorker({
    db,
    executionHosts: hosts,
    runtimeRoot: sup.runtimeRoot,
  });

  try {
    await expect
      .poll(async () => (await adr177Rows(runId)).run.status, {
        timeout: 45_000,
      })
      .toBe("Review");
    const { prompts } = await adr177Rows(runId);

    expect(prompts).toHaveLength(2);
    expect(
      prompts.filter(
        (command) => command.executionAssignmentId === assignment.id,
      ),
    ).toHaveLength(1);
  } finally {
    await worker.stop();
    if (previousCap === undefined) delete process.env.MAISTER_MAX_CONCURRENT_RUNS;
    else process.env.MAISTER_MAX_CONCURRENT_RUNS = previousCap;
    sup = await sup.restart({ fixtureArgs: ["--hang-prompt"] });
  }
}, 180_000);

describe("evidence-first crash classification after a real supervisor restart (ADR-177)", () => {
  // `preSettle` = the BOOT order (recovery before reconcile, which is what V3
  // does and what `instrumentation-node.ts` does). `false` = the production
  // TICK order, in which `runReconcileSweep` runs BEFORE
  // `executionCommandReconcilePass` and the evidence is up to 60 s stale.
  // `probeOnly` additionally stops ingestion, so the command is still
  // `accepted` with no terminal event and the receipt probe is the ONLY path
  // to the classification.
  const CELLS = [
    { name: "boot order (recovery first)", preSettle: true, probeOnly: false },
    { name: "production tick order", preSettle: false, probeOnly: false },
    { name: "probe-only (ingest held)", preSettle: false, probeOnly: true },
  ] as const;

  for (const cell of CELLS) {
    it(`RED 1/3 — SIGKILL mid-prompt + restart, ${cell.name} → Crashed turn-lost, attempt closed, command discharged, recoverable`, async () => {
      const runId = await seedFlowGraphRun(
        `a177-${cell.name.replace(/[^a-z]/gi, "")}`,
      );
      const assignment = await mint(runId);
      const client = await hosts.forAssignment(assignment);
      const created = await client.createSession(CREATE_PAYLOAD);
      const handle = await client.prompt(
        created.hostSessionId,
        { stepId: "s1", prompt: "hang" },
        {
          admitOwner: await seedNodePromptOwner(
            db,
            client,
            created.hostSessionId,
          ),
        },
      );

      await untilState(handle.commandId, ["accepted"]);
      if (cell.probeOnly) await projectionWorker.stop();
      sup = await sup.restart();
      if (cell.preSettle) await recoverExecutionCommands({ db, graceMs: 0 });

      await runReconcileSweep({ db });
      const { run, attempt, prompts } = await adr177Rows(runId);

      // On this HEAD every cell fails here: with no evidence arm the sweep
      // answers `agent-session-gone` by age, leaves the attempt Running with a
      // NULL decision, and strands the command. With the owner worker running
      // instead, the same restart lands `Failed` — which is NOT recoverable.
      expect(run.status).toBe("Crashed");
      expect(
        run.resumeTargetStepId,
        "a lost turn MUST stay recoverable — Failed is a dead end for the operator",
      ).toBe("s1");
      expect({
        status: attempt.status,
        decision: attempt.decision,
        errorCode: attempt.errorCode,
      }).toEqual({
        status: "Reworked",
        decision: "turn_lost",
        errorCode: "CRASH",
      });
      expect(prompts).toHaveLength(1);
      expect(prompts[0].applicationState).toBe("applied");
      expect(
        prompts[0].completionAppliedAt,
        "applied exactly once, by whichever writer won the CAS",
      ).not.toBeNull();
      if (cell.probeOnly) {
        projectionWorker = startProjectionWorker({
          db,
          projectors: canonicalProjectors,
        });
      }
    }, 180_000);
  }
});

describe("evidence-first classification vs a LIVE prompt-owner worker (ADR-177)", () => {
  // RED 3, worker-first half. The other cells let the sweep reach the lost turn
  // first; here the real flow prompt owner settles it first, which is the order
  // production produces whenever the ~1s worker beats the 60s tick. Attribution
  // is by AUTHORSHIP: the worker is the only applier running, and the sweep is
  // not started until the command has left `pending`.
  it("RED 3 — worker-first: the owner settles the lost turn before the sweep, and the terminal row set is IDENTICAL", async () => {
    const { flowPromptOwners } = await import("@/lib/flows/graph/prompt-owner");
    const { startPromptOwnerWorker } =
      await import("@/lib/execution-host/prompt-owner-recovery");
    const runId = await seedFlowGraphRun("a177-worker-first");
    const assignment = await mint(runId);
    const client = await hosts.forAssignment(assignment);
    const created = await client.createSession(CREATE_PAYLOAD);
    const handle = await client.prompt(
      created.hostSessionId,
      { stepId: "s1", prompt: "hang" },
      {
        admitOwner: await seedNodePromptOwner(
          db,
          client,
          created.hostSessionId,
        ),
      },
    );

    await untilState(handle.commandId, ["accepted"]);
    sup = await sup.restart();
    await recoverExecutionCommands({ db, graceMs: 0 });

    const worker = startPromptOwnerWorker({ db, owners: flowPromptOwners });

    try {
      // The worker, not the sweep, is what moves the command off `pending`.
      await expect
        .poll(
          async () =>
            (await getCommand(db, handle.commandId))?.applicationState,
          { timeout: 30_000, interval: 250 },
        )
        .not.toBe("pending");
    } finally {
      await worker.stop();
    }
    await runReconcileSweep({ db });
    const { run, attempt, prompts } = await adr177Rows(runId);

    // On this HEAD the owner decodes the lost turn into a failed node action,
    // and the graph would terminalize the run `Failed` — unrecoverable. The
    // boundary is what makes BOTH orders land on this one row set.
    expect(run.status).toBe("Crashed");
    expect(run.resumeTargetStepId).toBe("s1");
    expect({
      status: attempt.status,
      decision: attempt.decision,
      errorCode: attempt.errorCode,
    }).toEqual({
      status: "Reworked",
      decision: "turn_lost",
      errorCode: "CRASH",
    });
    expect(
      attempt.actionCompletion,
      "a lost turn is not a result — it must never be decoded onto the attempt",
    ).toBeNull();
    expect(prompts).toHaveLength(1);
    expect(prompts[0].applicationState).toBe("applied");
  }, 180_000);

  // RED 2. A skip must not be a leak: the run has to SETTLE once the evidence
  // changes, and settle through the boundary rather than by ageing out.
  //
  // What this case does NOT own, and why. Two earlier shapes were tried and
  // both were wrong about the mechanism:
  //   * holding INGEST does not produce `pending_ingest` — the probe asks the
  //     HOST, so a restarted supervisor reports the lost turn however ingest is
  //     held (that is the whole point of having a probe);
  //   * a live host turn does not produce `evidence-inflight` either, because a
  //     run with a live session record never reaches the evidence arms at all —
  //     the pre-existing live-session guard skips it first, correctly.
  // Reaching `evidence-inflight` needs a live host turn with NO live session
  // record, which is a post-web-death state this harness cannot make. The
  // seeded case in `reconcile-sweep.integration.test.ts` owns that arm with an
  // injected receipt, deterministically. What is left here is the end-to-end
  // half nothing else proves: skip, then settle, against a real host.
  it("RED 2 — a run holding a live turn is not crashed past grace, and the SAME sweep settles it through the boundary once the host loses it", async () => {
    const runId = await seedFlowGraphRun("a177-inflight");
    const assignment = await mint(runId);
    const client = await hosts.forAssignment(assignment);
    const created = await client.createSession(CREATE_PAYLOAD);
    const handle = await client.prompt(
      created.hostSessionId,
      { stepId: "s1", prompt: "hang" },
      {
        admitOwner: await seedNodePromptOwner(
          db,
          client,
          created.hostSessionId,
        ),
      },
    );

    await untilState(handle.commandId, ["accepted"]);

    // The attempt is seeded an hour old, so the run is definitively OUTSIDE the
    // 90 s grace — no grace override. The live-session guard must preserve it.
    await runReconcileSweep({ db });
    const live = await adr177Rows(runId);

    expect(
      live.run.status,
      "the turn is still running — crashing it discards a turn that is still being paid for",
    ).toBe("Running");
    expect(live.attempt.status).toBe("Running");
    // Sweep counters include unrelated fixture runs; the target row above is
    // the live-turn invariant this case owns.

    // Not a leak: once the turn is genuinely lost the SAME sweep settles it.
    sup = await sup.restart();
    await recoverExecutionCommands({ db, graceMs: 0 });
    await runReconcileSweep({ db });
    const settled = await adr177Rows(runId);

    expect(settled.run.status).toBe("Crashed");
    expect(settled.attempt.decision).toBe("turn_lost");
    expect(settled.prompts[0].applicationState).toBe("applied");
  }, 180_000);
});

// D2c: loss of the supervisor's turn does not prove the adapter process exited.
// Both a real native SIGKILL and legacy liveness-only replay must retain the
// original create until the host supplies positive process-quiescence proof.
describe("owned create after a host restart on an accepted receipt (D2c)", () => {
  it("retains a native supervisor-killed create until its actual initialized adapter group retires", async () => {
    const invocation = invocationFromEnvironment();

    if (!invocation)
      throw new Error("Native restart requires fixture ownership");
    const invocationLog = `${sup.runtimeRoot}/native-create-invocations.jsonl`;

    sup = await sup.restart({
      fixtureArgs: [
        "--hang-new-session",
        "--exit-delay-ms",
        "60000",
        "--invocation-log",
        invocationLog,
      ],
      env: { MAISTER_ACP_HANDSHAKE_TIMEOUT_MS: "30000" },
    });
    const originalSupervisor = sup;
    const runId = await seedFlowGraphRun("native-supervisor-death");
    const assignment = await mint(runId);
    const nodeAttemptId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: nodeAttemptId,
      runId,
      nodeId: "s1",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Running",
      executionAssignmentId: assignment.id,
      actionPromptOrdinal: 0,
    });
    const owner = { variant: "node" as const, nodeAttemptId, promptOrdinal: 0 };
    const client = await hosts.forAssignment(assignment);
    const initial = client
      .createOwnedSession(owner, async () => ({
        ...CREATE_PAYLOAD,
        nodeAttemptId,
      }))
      .then(
        () => "created" as const,
        (error: unknown) => ({ error }),
      );
    let safetyExpired = false;
    let safety: ReturnType<typeof setTimeout> | undefined;
    let safetyCleanup: Promise<void> | undefined;

    try {
      await expect
        .poll(
          async () => {
            const session = (await hosts.local().listSessions()).find(
              (entry) => entry.runId === runId,
            );

            if (!session?.adapterPid || !session.processGroup) return false;
            let text: string;

            try {
              text = await readFile(invocationLog, "utf8");
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code === "ENOENT")
                return false;
              throw error;
            }
            const records: unknown[] = text
              .trim()
              .split("\n")
              .map((line) => JSON.parse(line) as unknown);

            return records.some((entry) =>
              Boolean(
                entry &&
                typeof entry === "object" &&
                "pid" in entry &&
                entry.pid === session.adapterPid &&
                "method" in entry &&
                entry.method === "session/new",
              ),
            );
          },
          { timeout: 4_000 },
        )
        .toBe(true);
      const originalSession = (await hosts.local().listSessions()).find(
        (entry) => entry.runId === runId,
      );

      if (!originalSession?.adapterPid || !originalSession.processGroup)
        throw new Error("Initialized adapter has no registered native group");
      const adapterPid = originalSession.adapterPid;
      const originalGroup = originalSession.processGroup;
      const adapterIdentity = await findProcessIdentity(invocation, adapterPid);

      expect(adapterIdentity).toMatchObject({
        pid: adapterPid,
        pgid: originalGroup,
        owned: true,
        inspected: true,
      });
      expect(await originalSupervisor.captureOwnedSessionGroups()).toContain(
        originalGroup,
      );
      safety = setTimeout(() => {
        safetyExpired = true;
        safetyCleanup = originalSupervisor.kill("SIGKILL");
        void safetyCleanup.catch(() => undefined);
      }, 8_000);
      // Deliberately kill only the Supervisor leader. Fixture stop would also
      // retire its captured session groups and would not reproduce this crash.
      process.kill(originalSupervisor.pid, "SIGKILL");
      await originalSupervisor.exited;
      expect(() => process.kill(adapterPid, 0)).not.toThrow();
      await initial;
      sup = await startRealSupervisor({
        ...originalSupervisor.options,
        fixtureArgs: ["--hang-prompt"],
      });
      const transport = defaultTransport();
      const [command] = (await listCommandsForRun(db, runId)).filter(
        (row) => row.kind === "session.create",
      );

      expect(await transport.getCommandReceipt(command.id)).toMatchObject({
        phase: "accepted",
        body: { details: { reason: "session_create_exit_unconfirmed" } },
      });
      await db
        .update(schema.executionCommands)
        .set({ nextAttemptAt: null })
        .where(eq(schema.executionCommands.id, command.id));
      const reentered = await createExecutionHosts({
        db,
        transport,
      }).forAssignment(assignment);
      const retained = reentered.createOwnedSession(owner, async () => {
        throw new Error(
          "Restart must retain the original stored create request",
        );
      });

      await expect(retained).rejects.toBeInstanceOf(SessionCreatePending);
      expect(() => process.kill(adapterPid, 0)).not.toThrow();
      expect(
        (await listCommandsForRun(db, runId)).filter(
          (row) => row.kind === "session.create",
        ),
      ).toHaveLength(1);
      expect(
        (await hosts.local().listSessions()).filter(
          (entry) => entry.runId === runId && entry.status === "live",
        ),
      ).toHaveLength(0);
      expect(
        safetyExpired,
        "The bounded orphan cleanup expired before the no-duplicate assertion",
      ).toBe(false);
      if (safety) clearTimeout(safety);
      // Now retire the exact positively captured old group, then require the
      // restarted host to settle the SAME original receipt before replacement.
      await originalSupervisor.kill("SIGKILL");
      await expect
        .poll(
          async () => (await transport.getCommandReceipt(command.id))?.body,
          { timeout: 4_000 },
        )
        .toMatchObject({
          details: {
            sessionCreateQuiescence: { version: 1, process: "terminated" },
          },
        });
      await db
        .update(schema.executionCommands)
        .set({ nextAttemptAt: null })
        .where(eq(schema.executionCommands.id, command.id));
      const successor = await reentered.createOwnedSession(owner, async () => {
        throw new Error(
          "Confirmed retirement must reuse the original accepted request",
        );
      });

      expect(successor.sessionId).toEqual(expect.any(String));
      expect(
        (await listCommandsForRun(db, runId)).filter(
          (row) => row.kind === "session.create",
        ),
      ).toHaveLength(2);
      const live = (await hosts.local().listSessions()).filter(
        (entry) => entry.runId === runId && entry.status === "live",
      );

      expect(live).toHaveLength(1);
      expect(live[0].adapterPid).not.toBe(adapterPid);
    } finally {
      if (safety) clearTimeout(safety);
      if (safetyCleanup) await safetyCleanup;
      await originalSupervisor.kill("SIGKILL");
      await initial;
    }
  }, 30_000);

  it("retains an unmarked legacy accepted create without inventing process retirement", async () => {
    const runId = await seedFlowGraphRun("d2c");
    const assignment = await mint(runId);
    const nodeAttemptId = randomUUID();

    await db.insert(schema.nodeAttempts).values({
      id: nodeAttemptId,
      runId,
      nodeId: "s1",
      nodeType: "ai_coding",
      attempt: 1,
      status: "Running",
      executionAssignmentId: assignment.id,
      actionPromptOrdinal: 0,
    });
    const owner = {
      variant: "node",
      nodeAttemptId,
      promptOrdinal: 0,
    } as const;
    const base = defaultTransport();
    const creates = async () =>
      (await listCommandsForRun(db, runId)).filter(
        (row) => row.kind === "session.create",
      );
    // W2 with the request lost in flight: one attempt is spent, the row stays
    // `delivering`, and the manager never learns the outcome.
    const stranding = await createExecutionHosts({
      db,
      transport: {
        ...base,
        createSession: async () => {
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "connection lost mid-create",
            { details: { transport: UNKNOWN_OUTCOME_DETAIL } },
          );
        },
      },
    }).forAssignment(assignment);

    await stranding.ensureWorkspace();
    let prepared = 0;

    await expect(
      stranding.createOwnedSession(owner, async () => {
        prepared += 1;

        return { ...CREATE_PAYLOAD, nodeAttemptId };
      }),
    ).rejects.toBeTruthy();
    const [admitted] = await creates();

    expect(admitted).toMatchObject({ state: "queued", attempts: 1 });
    expect(prepared).toBe(1);
    expect(await runSessionRow(runId)).toBeNull();
    // The driver re-enters once the delivery backoff has elapsed.
    await db
      .update(schema.executionCommands)
      .set({ nextAttemptAt: null })
      .where(eq(schema.executionCommands.id, admitted.id));

    const contradictory = await createExecutionHosts({
      db,
      transport: {
        ...base,
        getCommandReceipt: async (commandId) => ({
          commandId, runId, kind: "session.create",
          assignmentEpoch: admitted.assignmentEpoch,
          phase: "rejected", httpStatus: 409, body: {},
          receivedAt: admitted.createdAt.toISOString(),
          completedAt: new Date().toISOString(), eventId: null, inflight: false,
          evidenceV2: {
            receiptVersion: 2, commandId, kind: "session.create",
            hostKey: stranding.host.hostKey, runId, assignmentId: randomUUID(),
            assignmentEpoch: admitted.assignmentEpoch, hostSessionId: null,
            requestSchema: "maister.command.request.v2", requestSha256: "a".repeat(64),
            phase: "rejected", httpStatus: 409, receivedAt: admitted.createdAt.toISOString(),
            terminal: null,
          },
        }),
      },
    }).forAssignment(assignment);
    await expect(
      contradictory.createOwnedSession(owner, async () => {
        throw new Error("A foreign rejection must not start a replacement");
      }),
    ).rejects.toMatchObject({
      details: { reason: "session_create_pending", commandId: admitted.id },
    });
    expect(await creates()).toMatchObject([
      { id: admitted.id, state: "queued", receiptEvidence: null },
    ]);
    const reentered = await createExecutionHosts({
      db,
      transport: {
        ...base,
        getCommandReceipt: async (commandId: string) =>
          commandId === admitted.id
            ? {
                commandId,
                runId,
                kind: "session.create" as const,
                assignmentEpoch: admitted.assignmentEpoch,
                phase: "accepted" as const,
                httpStatus: 202,
                body: {},
                receivedAt: new Date().toISOString(),
                completedAt: null,
                eventId: null,
                // Legacy liveness is deliberately not process-exit evidence.
                inflight: false,
              }
            : base.getCommandReceipt(commandId),
      },
    }).forAssignment(assignment);

    await expect(
      reentered.createOwnedSession(owner, async () => {
        throw new Error("An unproven create must not resolve a replacement");
      }),
    ).rejects.toBeInstanceOf(SessionCreatePending);
    const rows = await creates();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: admitted.id, state: "queued" });
    expect(await runSessionRow(runId)).toBeNull();

    const live = (await hosts.local().listSessions()).filter(
      (session) => session.runId === runId && session.status === "live",
    );

    expect(live).toHaveLength(0);
  }, 120_000);
});

describe("execution-isolation unsent session retirement and deadlock ordering", () => {
  it("retires unsent protected session.create with no_start on addressed Stop", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "eh_recovery_stop_nostart",
    });
    const root = await mkdtempReal("eh-stop-nostart-");
    const { rm } = await import("node:fs/promises");

    try {
      await declareCurrentTestDatabaseWriter(database);
      const localDb = database.db as unknown as Db;
      const { fixture, host, bootId, storeId, assignment, owner, payload } =
        await seedOwnedCreate(database, root);
      const fake = createFakeExecutionHost({
        hostKey: host.hostKey,
        bootId,
        storeId,
      });
      const createSession = vi.fn(fake.transport.createSession);
      const localHosts = createExecutionHosts({
        db: localDb,
        transport: { ...fake.transport, createSession },
      });
      const client = await localHosts.forAssignment(assignment);

      // Interrupt right before wire send so session.create + pending binding exist unsent.
      const beforeSend = new Error("abort before wire send");
      const getCommandReceipt = vi.fn(async () => null);
      const failingClient = await createExecutionHosts({
        db: localDb,
        transport: {
          ...fake.transport,
          getCommandReceipt,
          createSession: async () => {
            throw new MaisterError("EXECUTOR_UNAVAILABLE", "lost before send", {
              cause: beforeSend,
              details: { transport: UNKNOWN_OUTCOME_DETAIL },
            });
          },
        },
      }).forAssignment(assignment);

      await expect(
        failingClient.createOwnedSession(owner, async () => payload),
      ).rejects.toBeInstanceOf(SessionCreatePending);

      const [cmd] = (await listCommandsForRun(localDb, assignment.runId)).filter(
        (row) => row.kind === "session.create",
      );

      // Reset attempts/transportState to proven unsent queued command (Stop before first attempt).
      await localDb
        .update(fullSchema.executionCommands)
        .set({
          state: "queued",
          attempts: 0,
          transportState: "not_sent",
          nextAttemptAt: null,
          lastError: null,
        })
        .where(eq(fullSchema.executionCommands.id, cmd.id));

      const stopClaim = await claimAddressedRunStop(
        localDb,
        assignment.runId,
        fixture.userId,
      );

      expect(stopClaim.alreadyStopped).toBe(false);

      const [stoppedCmd] = await localDb
        .select()
        .from(fullSchema.executionCommands)
        .where(eq(fullSchema.executionCommands.id, cmd.id));

      expect(stoppedCmd).toMatchObject({
        state: "failed",
        transportState: "not_sent",
        lastError: {
          code: "CONFLICT",
          reason: "addressed_stop_before_session_delivery",
          details: {
            reason: "addressed_stop_before_session_delivery",
            transport: "not_sent",
          },
          isolationRetirement: {
            version: 1,
            reason: "no_start",
          },
        },
      });

      const [binding] = await localDb
        .select()
        .from(fullSchema.executionIsolationBindings)
        .where(eq(fullSchema.executionIsolationBindings.commandId, cmd.id));

      expect(binding).toMatchObject({
        state: "retired",
        holdReason: null,
        executionId: null,
        retirementKind: "no_start",
        physicalRetiredAt: expect.any(Date),
        retirementDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
      });

      const isolationEvents = await localDb
        .select()
        .from(fullSchema.executionEvents)
        .where(
          and(
            eq(fullSchema.executionEvents.runId, assignment.runId),
            eq(fullSchema.executionEvents.eventType, RUN_ISOLATION_CHANGED),
          ),
        );

      expect(isolationEvents.length).toBeGreaterThanOrEqual(2);

      // Recovery must not try to look up a receipt or move the binding to held.
      await recoverExecutionCommands({
        db: localDb,
        graceMs: 0,
        transport: { ...fake.transport, getCommandReceipt },
      });
      expect(getCommandReceipt).not.toHaveBeenCalled();
      const [afterRecovery] = await localDb
        .select()
        .from(fullSchema.executionIsolationBindings)
        .where(eq(fullSchema.executionIsolationBindings.id, binding.id));

      expect(afterRecovery.state).toBe("retired");
      expect(afterRecovery.holdReason).toBeNull();
      void client;
      expect(createSession).not.toHaveBeenCalled();
    } finally {
      resetResolverForTests();
      await rm(root, { recursive: true, force: true });
      await database.stop();
    }
  }, 180_000);

  it("retires unsent protected session.create with no_start on pre-wire authority refusal", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "eh_recovery_prewire_nostart",
    });
    const root = await mkdtempReal("eh-prewire-nostart-");
    const { rm } = await import("node:fs/promises");

    try {
      await declareCurrentTestDatabaseWriter(database);
      const localDb = database.db as unknown as Db;
      const { host, bootId, storeId, assignment, owner, payload } =
        await seedOwnedCreate(database, root);
      const fake = createFakeExecutionHost({
        hostKey: host.hostKey,
        bootId,
        storeId,
      });
      const createSession = vi.fn(fake.transport.createSession);
      const localHosts = createExecutionHosts({
        db: localDb,
        transport: { ...fake.transport, createSession },
      });
      const client = await localHosts.forAssignment(assignment);

      await expect(
        client.createOwnedSession(owner, async () => payload, {
          afterIssueCommand: async (tx) => {
            await tx
              .update(fullSchema.executionHosts)
              .set({ lastBootId: randomUUID() })
              .where(eq(fullSchema.executionHosts.id, host.id));
          },
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable" },
      });

      expect(createSession).not.toHaveBeenCalled();
      const [cmd] = (
        await listCommandsForRun(localDb, assignment.runId)
      ).filter((row) => row.kind === "session.create");

      expect(cmd).toMatchObject({
        state: "failed",
        transportState: "not_sent",
        lastError: {
          isolationRetirement: { reason: "no_start" },
        },
      });
      const [binding] = await localDb
        .select()
        .from(fullSchema.executionIsolationBindings)
        .where(eq(fullSchema.executionIsolationBindings.commandId, cmd.id));

      expect(binding).toMatchObject({
        state: "retired",
        holdReason: null,
        retirementKind: "no_start",
        executionId: null,
      });
    } finally {
      resetResolverForTests();
      await rm(root, { recursive: true, force: true });
      await database.stop();
    }
  }, 180_000);

  it("retires unsent protected session.create with no_start on pre-wire assignment fencing", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "eh_recovery_prefence_nostart",
    });
    const root = await mkdtempReal("eh-prefence-nostart-");
    const { rm } = await import("node:fs/promises");

    try {
      await declareCurrentTestDatabaseWriter(database);
      const localDb = database.db as unknown as Db;
      const { host, bootId, storeId, assignment, owner, payload } =
        await seedOwnedCreate(database, root);
      const fake = createFakeExecutionHost({
        hostKey: host.hostKey,
        bootId,
        storeId,
      });
      const createSession = vi.fn(fake.transport.createSession);
      const localHosts = createExecutionHosts({
        db: localDb,
        transport: { ...fake.transport, createSession },
      });
      const client = await localHosts.forAssignment(assignment);

      await expect(
        client.createOwnedSession(owner, async () => payload, {
          onAdmitted: async () => {
            await releaseAssignmentForRun(
              localDb,
              assignment.runId,
              "run_terminal",
            );
          },
        }),
      ).rejects.toMatchObject({
        details: { reason: "assignment_fenced" },
      });

      expect(createSession).not.toHaveBeenCalled();
      const [cmd] = (
        await listCommandsForRun(localDb, assignment.runId)
      ).filter((row) => row.kind === "session.create");

      expect(cmd).toMatchObject({
        state: "fenced",
        transportState: "not_sent",
        lastError: {
          isolationRetirement: { reason: "no_start" },
        },
      });
      const [binding] = await localDb
        .select()
        .from(fullSchema.executionIsolationBindings)
        .where(eq(fullSchema.executionIsolationBindings.commandId, cmd.id));

      expect(binding).toMatchObject({
        state: "retired",
        holdReason: null,
        retirementKind: "no_start",
        executionId: null,
      });
    } finally {
      resetResolverForTests();
      await rm(root, { recursive: true, force: true });
      await database.stop();
    }
  }, 180_000);

  it("refuseUnsentWorkspaceDispatch acquires runs lock before execution_commands/bindings (no AB/BA deadlock)", async () => {
    const database = await startMainPostgresTestDb({
      databaseName: "eh_recovery_lock_order",
    });

    try {
      await declareCurrentTestDatabaseWriter(database);
      const localDb = database.db as unknown as Db;
      const runId = randomUUID();
      const commandId = randomUUID();
      const workspaceId = randomUUID();
      const handle = `ws_${workspaceId.replaceAll("-", "")}`;
      const projectRow = await seedProjectRow(database.db);
      const host = await seedLocalHost(database.db);
      const bootId = randomUUID();
      const storeId = randomUUID();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + 60_000);
      const authorityDigest = "a".repeat(64);
      const inputDigest = "b".repeat(64);
      const policy = parseEffectiveIsolationPolicy({
        version: 1,
        workspace: "worktree",
        network: "none",
        hardLimits: [],
        limits: {
          timeoutMs: 60_000,
          memoryBytes: 1_073_741_824,
          cpuMillicores: 1000,
          processes: 16,
        },
        destinationIds: [],
        serviceIds: [],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
      });
      const policyDigest = isolationPolicyDigest(policy);
      const capability = {
        version: 1 as const,
        hostKey: host.hostKey,
        storeId,
        bootId,
        build: "fixture",
        os: "darwin" as const,
        osVersion: "26.6.2",
        arch: "arm64" as const,
        driver: "darwin_seatbelt" as const,
        driverVersion: "1",
        profiles: [
          {
            workloadClass: "workspace_command" as const,
            workspace: "worktree" as const,
            network: "none" as const,
            hardLimits: [],
          },
        ],
      };
      const capabilityDigest = isolationCapabilityDigest(capability);

      await localDb
        .insert(fullSchema.platformRuntimeSettings)
        .values({ id: "singleton" })
        .onConflictDoNothing();
      await localDb
        .update(fullSchema.platformRuntimeSettings)
        .set({ isolationAdmissionState: "active" });
      await localDb
        .update(fullSchema.executionHosts)
        .set({
          lastBootId: bootId,
          capabilities: {
            isolation: capability,
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "direct",
              storeId,
              bootId,
              observedAt: now.toISOString(),
            },
          },
        })
        .where(eq(fullSchema.executionHosts.id, host.id));

      await localDb
        .update(fullSchema.projects)
        .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
        .where(eq(fullSchema.projects.id, projectRow.id));

      const decision = {
        version: 1 as const,
        slot: "workspace_command",
        runnerId: null,
        required: true,
        policy,
        policyDigest,
        sourceRevisions: {
          platform: 0,
          project: { id: projectRow.id, revision: 1 },
          runner: null,
          authorityDigest,
        },
      };

      await localDb.insert(fullSchema.runs).values({
        id: runId,
        projectId: projectRow.id,
        runKind: "flow",
        flowVersion: "fixture",
        flowRevision: "fixture",
        status: "Pending",
        isolationCaptureVersion: 1,
        isolationDecisions: {
          slots: [{ ...decision, slot: "default" }],
          workspace: decision,
        },
      });
      const assignment = await localDb.transaction((tx) =>
        mintAssignment(tx as unknown as Db, {
          runId,
          hostId: host.id,
          reason: "launch",
        }),
      );

      await localDb
        .update(fullSchema.executionAssignments)
        .set({ executionWorkspaceId: handle })
        .where(eq(fullSchema.executionAssignments.id, assignment.id));
      await localDb.insert(fullSchema.workspaces).values({
        id: workspaceId,
        runId,
        projectId: projectRow.id,
        branch: "fixture",
        ownershipKind: "host_owned",
        executionHostId: host.id,
        executionWorkspaceId: handle,
        preparationAssignmentId: assignment.id,
        workspaceGeneration: 1,
        workspaceInputDigest: inputDigest,
      });
      await localDb.insert(fullSchema.executionCommands).values({
        id: randomUUID(),
        runId,
        executionAssignmentId: assignment.id,
        executionHostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "workspace.materialize",
        targetSessionId: handle,
        state: "succeeded",
        maxAttempts: 3,
        completedAt: now,
        payload: { generation: 1, manifestDigest: inputDigest, objects: [] },
        result: { generation: 1, inputGeneration: 1, manifestDigest: inputDigest },
      });
      await localDb
        .update(fullSchema.workspaces)
        .set({ workspaceMaterializationGeneration: 1 })
        .where(eq(fullSchema.workspaces.id, workspaceId));
      await localDb
        .update(fullSchema.runs)
        .set({ status: "Running" })
        .where(eq(fullSchema.runs.id, runId));

      const isolationIntent = {
        version: 1 as const,
        policy,
        policyDigest,
        authorityDigest,
        owner: {
          kind: "workspace_command" as const,
          commandId,
          runId,
          assignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
        },
        target: {
          hostKey: host.hostKey,
          storeId,
          bootId,
          capabilityDigest,
          workspace: { id: handle, generation: 1 },
        },
        expiresAt: expiresAt.toISOString(),
      };
      const cmdPayload = {
        generation: 1,
        workload: "cli" as const,
        declarationId: "fixture:cli",
        inputGeneration: 1,
        inputDigest,
        isolationIntent,
      };
      const requestDigest = workspaceCommandRequestDigest(
        {
          workspaceProtocol: 1,
          command: {
            id: commandId,
            kind: "workspace.run",
            issuedAt: now.toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: host.hostKey,
            runId,
            assignmentId: assignment.id,
            assignmentEpoch: assignment.epoch,
          },
          payload: cmdPayload,
        },
        {
          operationId: WORKSPACE_RUN_OPERATION,
          target: { kind: "workspace", handle, generation: 1 },
        },
      );

      const [cmd] = await localDb.transaction(async (tx) => {
        const [inserted] = await tx
          .insert(fullSchema.executionCommands)
          .values({
            id: commandId,
            runId,
            executionAssignmentId: assignment.id,
            executionHostId: host.id,
            assignmentEpoch: assignment.epoch,
            kind: "workspace.run",
            targetSessionId: handle,
            state: "queued",
            attempts: 0,
            maxAttempts: 3,
            createdAt: now,
            payload: cmdPayload,
          })
          .returning();

        await tx.insert(fullSchema.executionIsolationBindings).values({
          id: randomUUID(),
          ownerKind: "workspace_command",
          commandId,
          runId,
          assignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          executionHostId: host.id,
          hostKey: host.hostKey,
          hostStoreId: storeId,
          hostBootId: bootId,
          capabilityDigest,
          workspaceHandle: handle,
          workspaceGeneration: 1,
          policyDigest,
          authorityDigest,
          requestDigest,
          isolationIntent,
          state: "pending",
          retryDeadlineAt: expiresAt,
        });

        return [inserted];
      });

      // Tx A holds canonical `runs` lock FIRST, waits until Tx B starts
      // (`refuseUnsentWorkspaceDispatch`), then acquires `execution_commands` and
      // `execution_isolation_bindings` locks. If Tx B acquired `execution_commands`
      // before `runs`, PostgreSQL would abort one with deadlock 40P01.
      const runLocked = Promise.withResolvers<void>();
      const allowTxAToProceed = Promise.withResolvers<void>();
      const txA = localDb.transaction(async (tx) => {
        await tx
          .select({ id: fullSchema.runs.id })
          .from(fullSchema.runs)
          .where(eq(fullSchema.runs.id, runId))
          .for("no key update");
        runLocked.resolve();
        await allowTxAToProceed.promise;
        // Delay slightly so Tx B reaches its first lock statement and blocks on `runs`.
        await sleep(150);
        await tx
          .select({ id: fullSchema.executionCommands.id })
          .from(fullSchema.executionCommands)
          .where(eq(fullSchema.executionCommands.id, commandId))
          .for("update");
        await tx
          .select({ id: fullSchema.executionIsolationBindings.id })
          .from(fullSchema.executionIsolationBindings)
          .where(eq(fullSchema.executionIsolationBindings.commandId, commandId))
          .for("update");
      });

      await runLocked.promise;
      const txB = refuseUnsentWorkspaceDispatch(localDb, cmd, host.hostKey);

      allowTxAToProceed.resolve();
      await Promise.all([txA, txB]);

      const [finalCmd] = await localDb
        .select()
        .from(fullSchema.executionCommands)
        .where(eq(fullSchema.executionCommands.id, commandId));
      const [finalBinding] = await localDb
        .select()
        .from(fullSchema.executionIsolationBindings)
        .where(eq(fullSchema.executionIsolationBindings.commandId, commandId));

      expect(finalCmd).toMatchObject({
        state: "failed",
        transportState: "not_sent",
        lastError: { isolationRetirement: { reason: "no_start" } },
      });
      expect(finalBinding).toMatchObject({
        state: "retired",
        retirementKind: "no_start",
      });
    } finally {
      await database.stop();
    }
  }, 180_000);
});
