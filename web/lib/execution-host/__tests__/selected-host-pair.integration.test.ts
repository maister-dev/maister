import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHost } from "@/lib/db/schema";

import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { eq, sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { readWssCommand } from "../../../../runtime/execution-host-control";
import { WorkspaceWorkloadPayloadSchema } from "@/lib/execution-host/workspace-prepare-schema";
import { WORKSPACE_WORKLOAD_FILE } from "../../../../runtime/workspace-prepare";
import { closeDb } from "@/lib/db/client";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import { executionCommands, executionHosts, executionEventStreams, runs, tasks, taskLaunchIntents, workspaces } from "@/lib/db/schema";
import { getActiveAssignment, mintAssignment, releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { getCommand, listCommandsForRun } from "@/lib/execution-host/commands";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { ensureAdditionalExecutionDataPlane, ensureLocalExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { stopRuntimeEventConsumers } from "@/lib/execution-host/events/consumer";
import { canonicalLifecycleProjector } from "@/lib/execution-host/events/lifecycle-projector";
import { projectExecutionEvents } from "@/lib/execution-host/events/projector";
import { recordHostPressureRefusal, recordHostPressureSample } from "@/lib/execution-host/host-pressure";
import { resolveTaskLaunchPlacement } from "@/lib/execution-host/project-preference";
import { declareExecutionHostLoss } from "@/lib/execution-host/host-loss";
import { declareExecutionHostRegistryWriter } from "@/lib/execution-host/hosts";
import { hostForAssignment } from "@/lib/execution-host/resolver";
import { releaseStaleAssignments } from "@/lib/execution-host/recovery";
import { retireEligibleCommands } from "@/lib/execution-host/retirement";
import { configuredAdditionalExecutionEndpoints } from "@/lib/execution-host/selected-endpoint";
import { advanceAddressedWorkspaceAdmission, dispatchQueuedWorkspaceCommand } from "@/lib/execution-host/workspace-dispatch";
import { readAddressedWorkspaceStatus, reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { reserveWorkspaceWorkload } from "@/lib/execution-host/workspace-workloads";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { promoteNextPending, takeSchedulerLock, tryStartRun } from "@/lib/scheduler";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { acceptInteractiveTaskLaunch, taskLaunchSettingsToken } from "@/lib/tasks/launch-intent";
import { claimTaskLaunchIntent } from "@/lib/tasks/launch-dispatch-claim";
import { dispatchBoundTaskLaunchIntent, holdQueuedTaskLaunchIntent } from "@/lib/tasks/launch-dispatch";
import { acceptVersionedInteractiveTaskLaunch, taskLaunchV2Preview } from "@/lib/tasks/launch-v2";
import { reconcilePendingTaskLaunchSources } from "@/lib/tasks/launch-v2-source";
import { MaisterError } from "@/lib/errors";
import { seedRun } from "@/test-support/execution-host-seed";
import { git } from "@/test-support/git-fixture";
import { startMainPostgresTestDb } from "@/test-support/pg-container";
import { probeFixtureRepository, startRealSupervisor, type RealSupervisor } from "@/test-support/real-supervisor";
import { requireInvitationRedemption, seedReadyProjectSupervisor } from "@/test-support/retained-outbound-host";
import { seedTaskLaunchFixture } from "@/test-support/task-launch-admission";
import { seedTaskAgentFlowFacadeFixture } from "@/test-support/task-agent-flow-facade";

const session = vi.hoisted(() => ({ userId: "" }));

vi.mock("@/auth", () => ({ auth: async () => ({ user: { id: session.userId } }) }));

async function identityOf(url: string): Promise<{ hostKey: string; bootId: string }> {
  const health = await fetch(url + "/health");
  if (!health.ok) throw new Error("The fixture supervisor did not become healthy");
  return (await health.json()).host;
}

async function killAdmissionWorker(checkpoint: "provisional" | "bound", intentId: string): Promise<void> {
  const child = fork(resolve("test-support/stage-d-admission-process.ts"), [intentId, checkpoint], {
    execArgv: ["--import", "tsx", "--import", resolve("scripts/_register-shim.mjs")],
    stdio: ["ignore", "pipe", "pipe", "ipc"],
  });
  let diagnostics = "";
  const append = (data: Buffer): void => {
    diagnostics = (diagnostics + data.toString("utf8")).slice(-8_192);
  };
  child.stdout?.on("data", append);
  child.stderr?.on("data", append);
  const exited = new Promise<NodeJS.Signals | null>((onExit, onError) => {
    child.once("exit", (_code, signal) => onExit(signal));
    child.once("error", onError);
  });
  const ready = Promise.withResolvers<unknown>();
  child.once("message", ready.resolve);
  const timeout = setTimeout(() => ready.reject(new Error(`Admission worker did not reach ${checkpoint}: ${diagnostics}`)), 25_000);
  try {
    const notice = await Promise.race([ready.promise, exited.then(() => {
      throw new Error(`Admission worker exited before ${checkpoint}: ${diagnostics}`);
    })]);
    expect(notice).toEqual({ checkpoint });
  } finally {
    clearTimeout(timeout);
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
      expect(await exited).toBe("SIGKILL");
    }
  }
}

async function expireAdmissionLease(database: Awaited<ReturnType<typeof startMainPostgresTestDb>>, intentId: string): Promise<void> {
  await database.db.transaction(async (tx) => {
    await declareStageDPlacementWriter(tx);
    await tx.update(taskLaunchIntents).set({ leaseExpiresAt: sql`clock_timestamp()+interval '100 milliseconds'` })
      .where(eq(taskLaunchIntents.id, intentId));
  });
  await vi.waitFor(async () => {
    const { rows: [row] } = await database.pool.query<{ expired: boolean }>(
      "SELECT lease_expires_at <= clock_timestamp() AS expired FROM task_launch_intents WHERE id=$1", [intentId],
    );
    expect(row.expired).toBe(true);
  });
}

it("IT-EDGE-HPL-04 retains one debit when workers die before and after assignment binding", async () => {
  const database = await startMainPostgresTestDb({ databaseName: "stage_d_admission_workers" });
  const db: Db = database.db;
  const root = await mkdtemp(join(tmpdir(), "stage-d-admission-workers-"));
  const { projectId, userId, repo, flowId, runnerId } = await seedTaskLaunchFixture(database, root);
  const supervisor = await startRealSupervisor({
    env: { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }) },
    fixtureAdapters: ["codex"],
  });
  try {
    session.userId = userId;
    const { hostKey } = await identityOf(supervisor.url);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    const registered = await ensureLocalExecutionDataPlane({ db });
    if (registered.status !== "registered") throw new Error("The fixture supervisor failed registration");
    const { id: hostId } = registered.host;
    const [task] = await db.insert(tasks).values({
      id: randomUUID(), projectId, number: 1, title: "Recover the worker-owned slot",
      prompt: "Check the approved repository", flowId, runnerId,
    }).returning();
    const placement = { kind: "pinned", executionHostId: hostId } as const;
    const preview = await taskLaunchV2Preview(db, task.id, { flowId, placement });
    const accepted = await acceptVersionedInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      taskId: task.id, flowId, placement, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
    }, randomUUID());
    const intentId = accepted.requestId;
    await reconcilePendingTaskLaunchSources(db);

    await killAdmissionWorker("provisional", intentId);
    const readIntent = async () => (await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, intentId)))[0];
    const readDebit = async () => (await database.pool.query<{
      host_id: string; run_id: string; state: string; assignment_id: string | null;
    }>("SELECT host_id,run_id,state,assignment_id FROM task_launch_host_reservations WHERE intent_id=$1", [intentId])).rows;
    const pending = await readIntent();
    expect(pending).toMatchObject({ state: "preparing", runId: null, preparationIdentity: { executionHostId: hostId } });
    const provisional = await readDebit();
    expect(provisional).toEqual([{ host_id: hostId, state: "provisional", run_id: expect.any(String), assignment_id: null }]);
    const runId = provisional[0].run_id;
    expect(await listCommandsForRun(db, runId)).toEqual([]);
    await expireAdmissionLease(database, intentId);

    await db.update(executionHosts).set({ readiness: "unknown" }).where(eq(executionHosts.id, hostId));
    await promoteNextPending({ db, pool: "flow" });
    expect(await readIntent()).toMatchObject({
      state: "queued", reason: "launch_execution_host_unavailable",
      runId: null, preparationIdentity: pending.preparationIdentity,
    });
    expect(await readDebit()).toEqual(provisional);
    expect(await listCommandsForRun(db, runId)).toEqual([]);
    await db.update(executionHosts).set({ readiness: "ready" }).where(eq(executionHosts.id, hostId));
    await vi.waitFor(async () => {
      const { rows: [row] } = await database.pool.query<{ due: boolean }>(
        "SELECT due_at<=clock_timestamp() AS due FROM task_launch_intents WHERE id=$1", [intentId],
      );
      expect(row.due).toBe(true);
    }, { timeout: 5_000 });

    await killAdmissionWorker("bound", intentId);
    expect(await readIntent()).toMatchObject({ state: "run_bound", runId, preparationIdentity: pending.preparationIdentity });
    const assignment = await getActiveAssignment(db, runId);
    expect(assignment).toMatchObject({ executionHostId: hostId, epoch: 1 });
    expect(await readDebit()).toEqual([{ host_id: hostId, state: "transferred", run_id: runId, assignment_id: assignment?.id }]);
    const [queued] = await listCommandsForRun(db, runId);
    expect(queued).toMatchObject({ kind: "workspace.prepare", state: "queued", attempts: 0 });
    const transport = transportForExecutionHost(registered.host);
    expect(await transport.getWorkspaceCommandReceipt?.(queued.id)).toBeNull();

    await dispatchBoundTaskLaunchIntent(db, intentId);
    await vi.waitFor(async () => {
      expect(await transport.getWorkspaceCommandReceipt?.(queued.id))
        .toMatchObject({ commandId: queued.id, phase: "completed" });
    }, { timeout: 15_000 });
    expect(await listCommandsForRun(db, runId)).toEqual([
      expect.objectContaining({ id: queued.id, executionAssignmentId: assignment?.id, attempts: 1 }),
    ]);
  } finally {
    await stopRuntimeEventConsumers();
    await closeDb();
    vi.unstubAllEnvs();
    try {
      await supervisor.kill();
    } finally {
      await database.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 180_000);

it("IT-HPL-03 advances an eligible request past 100 earlier busy pins", async () => {
  const database = await startMainPostgresTestDb({ databaseName: "stage_d_queue_prefix" });
  const db: Db = database.db;
  const root = await mkdtemp(join(tmpdir(), "stage-d-queue-prefix-"));
  const { projectId, userId, repo, flowId, runnerId } = await seedTaskLaunchFixture(database, root);
  const env = { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }) };
  const primary = await startRealSupervisor({ env, fixtureAdapters: ["codex"] });
  const secondary = await startRealSupervisor({ env, fixtureAdapters: ["codex"] });
  try {
    session.userId = userId;
    const [busy, available] = await Promise.all([identityOf(primary.url), identityOf(secondary.url)]);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", primary.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", busy.hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([
      { url: secondary.url, hostKey: available.hostKey, displayName: "Available host", maxConcurrentRuns: 1, projectIds: [projectId] },
    ]));
    const registration = await ensureLocalExecutionDataPlane({ db });
    if (registration.status !== "registered") throw new Error("The primary supervisor failed registration");
    await ensureAdditionalExecutionDataPlane(configuredAdditionalExecutionEndpoints()[0], { db });
    const [peer] = await db.select().from(executionHosts).where(eq(executionHosts.hostKey, available.hostKey));
    const occupied = await seedRun(db, { projectId, runKind: "flow", status: "Running" });
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await mintAssignment(tx, { runId: occupied, hostId: registration.host.id, reason: "launch" });
      expect(await reserveRunHostCapacity(tx, occupied)).toBeNull();
    });
    const inputs = await db.insert(tasks).values(Array.from({ length: 101 }, (_, index) => ({
      id: randomUUID(), projectId, number: index + 1, title: `Queued task ${index + 1}`,
      prompt: "Run the project checks", flowId, runnerId, priority: index < 100 ? "urgent" as const : "normal" as const,
    }))).returning();
    const actor = await interactiveTaskLaunchPrincipal();
    const ids: string[] = [];
    for (const [index, task] of inputs.entries()) {
      const selection = { executionHostId: index < 100 ? registration.host.id : peer.id };
      const receipt = await acceptInteractiveTaskLaunch(db, actor, {
        ...selection, taskId: task.id, expectedTaskRevision: task.revision,
        expectedSettingsToken: await taskLaunchSettingsToken(db, task.id, selection),
      }, randomUUID());
      ids.push(receipt.intentId);
    }
    const eligible = ids[100];
    await promoteNextPending({ db });
    const [later] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, eligible));
    expect(later.preparationIdentity).toMatchObject({ executionHostId: peer.id });
    if (!later.runId) throw new Error("The eligible intent did not bind a Run");
    const [prepare] = await listCommandsForRun(db, later.runId);
    const peerTransport = transportForExecutionHost(peer);
    await vi.waitFor(async () => {
      expect(await peerTransport.getWorkspaceCommandReceipt?.(prepare.id))
        .toMatchObject({ phase: "completed" });
    }, { timeout: 10_000 });
    const { rows: [blocked] } = await database.pool.query<{ total: number }>(
      "SELECT count(*)::int AS total FROM task_launch_intents WHERE id=ANY($1) AND state='queued' AND run_id IS NULL AND preparation_identity IS NULL",
      [ids.slice(0, 100)],
    );
    expect(blocked.total).toBe(100);
  } finally {
    await stopRuntimeEventConsumers();
    await closeDb();
    vi.unstubAllEnvs();
    try {
      await Promise.all([primary.kill(), secondary.kill()]);
    } finally {
      await database.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 180_000);

it("IT-HPL-03 yields the last slot to an equally ranked backlogged pool after a flow debit", async () => {
  const database = await startMainPostgresTestDb({ databaseName: "stage_d_pool_contention" });
  const db: Db = database.db;
  const root = await mkdtemp(join(tmpdir(), "stage-d-pool-contention-"));
  const { projectId, userId, repo, flowId, runnerId } = await seedTaskLaunchFixture(database, root);
  const supervisor = await startRealSupervisor({ env: { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repo }) }, fixtureAdapters: ["codex"] });
  try {
    session.userId = userId;
    const identity = await identityOf(supervisor.url);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", identity.hostKey);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
    const registered = await ensureLocalExecutionDataPlane({ db });
    if (registered.status !== "registered") throw new Error("The fixture supervisor failed registration");
    const actor = await interactiveTaskLaunchPrincipal();
    const { agentId, installedPath } = await seedTaskAgentFlowFacadeFixture(database, { projectId, flowId, root, triggers: ["manual"] });
    const source = join(installedPath, "maister-agents", "facade.md");
    await writeFile(source, (await readFile(source, "utf8")).replace(/^flow:.*\n/mu, ""));
    const { id: hostId } = registered.host;
    const placement = { kind: "pinned", executionHostId: hostId } as const;
    const submit = async (number: number, selection: { agentId: string } | { flowId: string }) => {
      const [task] = await db.insert(tasks).values({ id: randomUUID(), projectId, number, title: `Pool probe ${number}`,
        prompt: "Run the pool probe", flowId, runnerId, priority: "normal" }).returning();
      const preview = await taskLaunchV2Preview(db, task.id, { ...selection, placement });
      const receipt = await acceptVersionedInteractiveTaskLaunch(db, actor, {
        taskId: task.id, ...selection, placement, expectedTaskRevision: preview.taskRevision, expectedSettingsToken: preview.settingsToken,
      }, randomUUID());
      expect(["accepted", "pendingSource"]).toContain(receipt.kind);
      return receipt.requestId;
    };
    const firstFlow = await submit(1, { flowId });
    const waitingFlow = await submit(2, { flowId });
    const waitingAgent = await submit(3, { agentId });
    await reconcilePendingTaskLaunchSources(db);
    for (const id of [firstFlow, waitingFlow, waitingAgent]) {
      const [accepted] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, id));
      expect(accepted?.state).toBe("queued");
    }
    const first = await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      return claimTaskLaunchIntent(tx, firstFlow);
    });
    expect(first?.identity).toMatchObject({ executionHostId: hostId });
    await expireAdmissionLease(database, firstFlow);
    await holdQueuedTaskLaunchIntent(db, firstFlow, new MaisterError("PRECONDITION", "The fixture refused the untouched source"));

    const parked = await seedRun(db, { projectId, runKind: "flow", status: "NeedsInputIdle" });
    const previous = await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      const assignment = await mintAssignment(tx, { runId: parked, hostId, reason: "launch" });
      await releaseAssignmentForRun(tx, parked, "checkpointed");
      await tx.update(runs).set({ resumeRequestedAt: new Date() }).where(eq(runs.id, parked));
      return assignment;
    });
    expect(await promoteNextPending({ db, pool: "agent" })).toMatchObject({ promotedRunId: null });
    const resumeRun = vi.fn(async (_runId: string) => {});
    expect(await promoteNextPending({ db, pool: "flow", resumeRun })).toMatchObject({ promotedRunId: parked });
    expect(resumeRun).toHaveBeenCalledWith(parked);
    expect(await getActiveAssignment(db, parked)).toMatchObject({ executionHostId: hostId, epoch: previous.epoch + 1 });
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await releaseAssignmentForRun(tx, parked, "fixture_complete");
      await tx.update(runs).set({ status: "Done", endedAt: new Date() }).where(eq(runs.id, parked));
    });

    expect(await promoteNextPending({ db, pool: "flow" })).toMatchObject({ promotedRunId: null });
    const [untouched] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, waitingFlow));
    expect(untouched).toMatchObject({ state: "queued", runId: null, preparationIdentity: null });
    await promoteNextPending({ db, pool: "agent" });
    const [winner] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, waitingAgent));
    expect(winner).toMatchObject({ runId: expect.any(String), preparationIdentity: { executionHostId: hostId } });
    if (!winner.runId) throw new Error("The winning agent did not bind its Run");
    const [prepare] = await listCommandsForRun(db, winner.runId);
    expect(prepare.kind).toBe("workspace.prepare");
    const transport = transportForExecutionHost(registered.host);
    await vi.waitFor(async () => {
      expect(await transport.getWorkspaceCommandReceipt?.(prepare.id)).toMatchObject({
        phase: "completed", commandId: prepare.id, owner: { runId: winner.runId },
      });
    }, { timeout: 15_000 });
  } finally {
    await stopRuntimeEventConsumers();
    await closeDb();
    vi.unstubAllEnvs();
    try {
      await supervisor.kill();
    } finally {
      await database.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 180_000);

it("RPE RPS-04 RPC-01 only B can resolve the approved source and seeded readiness cannot prove enrollment", async () => {
  const database = await startMainPostgresTestDb({ databaseName: "rpe_access" });
  const root = await mkdtemp(join(tmpdir(), "rpe-access-"));
  const hosts: RealSupervisor[] = [];
  try {
    const { projectId, userId, repo, runnerId } = await seedTaskLaunchFixture(database, root);
    const seeded = await seedReadyProjectSupervisor(database.db, {
      projectId, adminId: userId, runnerId, slots: 1,
    });
    await expect(requireInvitationRedemption(database.pool, seeded.hostId))
      .rejects.toThrow("Missing invitation redemption");

    const start = async (sources: Record<string, string>): Promise<RealSupervisor> => {
      const host = await startRealSupervisor({ env: { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify(sources) } });
      hosts.push(host);
      return host;
    };
    const a = await start({});
    const b = await start({ [projectId]: repo });
    const c = await start({});
    const identities = await Promise.all(hosts.map((host) => identityOf(host.url)));
    expect(new Set(identities.map((identity) => identity.hostKey)).size).toBe(3);
    expect(new Set(hosts.map((host) => host.stateDir)).size).toBe(3);
    for (const [denied, identity] of [[a, identities[0]], [c, identities[2]]] as const) {
      const response = await probeFixtureRepository(denied, identity.hostKey, projectId);
      expect(response.status).toBe(404);
      expect(await response.json()).toMatchObject({ details: { reason: "resource_not_found" } });
    }
    const approved = await probeFixtureRepository(b, identities[1].hostKey, projectId);
    expect(approved.status).toBe(200);
    expect(await approved.json()).toMatchObject({
      repositoryId: projectId, ref: "refs/heads/main", commit: await git(repo, "rev-parse", "HEAD"),
    });
    expect((await probeFixtureRepository(b, identities[1].hostKey, randomUUID())).status).toBe(404);
  } finally {
    try {
      await Promise.all(hosts.map((host) => host.kill()));
    } finally {
      await database.stop();
      await rm(root, { recursive: true, force: true });
    }
  }
}, 90_000);

it("RPE RPW-03 T30 shared WSS and HTTPS command decoder rejects a valid answer file", () => {
  const payload = {
    generation: 1, inputGeneration: 1, inputDigest: "a".repeat(64),
    workload: "check", declarationId: "node:check",
  };
  const frame = (input: typeof payload) => ({
    sessionId: randomUUID(), generation: "1", correlationId: randomUUID(), kind: "command",
    payload: {
      operation: "sendWorkspaceWorkload",
      arguments: [`ws_${randomUUID().replaceAll("-", "")}`, {
        workspaceProtocol: 1,
        command: { id: randomUUID(), kind: "workspace.run", issuedAt: new Date().toISOString() },
        owner: {
          kind: "assignment", hostKey: `eh_${randomUUID().replaceAll("-", "")}`,
          runId: randomUUID(), assignmentId: randomUUID(), assignmentEpoch: 1,
        },
        payload: input,
      }],
    },
  });
  expect(readWssCommand(frame(payload)).payload.operation).toBe("sendWorkspaceWorkload");
  const answered = WorkspaceWorkloadPayloadSchema.parse({
    ...payload, answerFiles: [{ alias: "ANSWER", objectId: randomUUID(), sha256: "b".repeat(64) }],
  });
  expect(() => readWssCommand(frame(answered))).toThrow("Invalid execution-host workspace workload");
});

it("C-13/C-14 isolate transport and retain a slot through partition, restart and drain", async () => {
  const database = await startMainPostgresTestDb({ databaseName: "stage_c_host_pair" });
  const db = database.db as unknown as Db;
  const root = await mkdtemp(join(tmpdir(), "stage-c-pair-source-"));
  const { projectId, userId: operatorId, repo: repository, flowId, runnerId } = await seedTaskLaunchFixture(database, root);
  session.userId = operatorId;
  const env = { MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [projectId]: repository }) };
  const a = await startRealSupervisor({ env, fixtureAdapters: ["codex"] });
  let b = await startRealSupervisor({ env, fixtureAdapters: ["codex"] });
  let partitioned = false;
  const connections = new Set<Socket>();
  const relay = createServer((client) => {
    if (partitioned) {
      client.destroy();
      return;
    }
    const endpoint = new URL(b.url);
    const upstream = createConnection({ host: endpoint.hostname, port: Number(endpoint.port) });
    connections.add(client);
    client.on("error", () => upstream.destroy());
    upstream.on("error", () => client.destroy());
    client.on("close", () => { upstream.destroy(); connections.delete(client); });
    upstream.on("close", () => client.destroy());
    client.pipe(upstream).pipe(client);
  });
  try {
    await new Promise<void>((resolve, reject) => {
      relay.once("error", reject);
      relay.listen(0, "127.0.0.1", resolve);
    });
    const listener = relay.address();
    if (!listener || typeof listener === "string") throw new Error("No test relay port assigned");
    const peerUrl = `http://127.0.0.1:${listener.port}`;
    const [aIdentity, bIdentity] = await Promise.all([identityOf(a.url), identityOf(b.url)]);
    expect(aIdentity.hostKey).not.toBe(bIdentity.hostKey);
    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", a.url);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", aIdentity.hostKey);
    const configurePeer = (draining = false): void => {
      vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", JSON.stringify([
        { url: peerUrl, hostKey: bIdentity.hostKey, displayName: "Independent B", projectIds: [projectId], maxConcurrentRuns: 1, draining },
      ]));
    };
    configurePeer();
    const probePeer = () => ensureAdditionalExecutionDataPlane(configuredAdditionalExecutionEndpoints()[0], { db, healthTimeoutMs: 1_000 });
    const registered = await ensureLocalExecutionDataPlane({ db });
    if (registered.status !== "registered") throw new Error("A was not registered");
    const [peer] = await db.select().from(executionHosts).where(eq(executionHosts.hostKey, bIdentity.hostKey));
    expect(peer).toMatchObject({
      hostKey: bIdentity.hostKey, lastBootId: bIdentity.bootId, readiness: "ready", displayName: "Independent B",
    });
    expect(peer.id).not.toBe(registered.host.id);
    await expect(db.update(executionHosts).set({ readiness: "unknown" })
      .where(eq(executionHosts.id, registered.host.id))).rejects.toMatchObject({
      cause: { code: "P0001", message: expect.stringContaining("registry writer") },
    });

    const placement = await resolveTaskLaunchPlacement(db, {
      id: projectId, defaultExecutionHostId: null, executionHostPreferenceRevision: 0,
    }, peer.id);
    expect(placement?.hostOptions.defaultExecutionHostId).toBe(registered.host.id);
    expect(placement?.selection.effectiveExecutionHostId).toBe(peer.id);
    const commit = await git(repository, "rev-parse", "HEAD");
    const prepare = async (host: ExecutionHost, branch: string) => {
      const runId = await seedRun(database.db, { projectId, runKind: "flow", status: "Pending" });
      const assignment = await db.transaction(async (tx) => {
        const owner = await mintAssignment(tx, { runId, hostId: host.id, reason: "launch" });
        await reserveHostWorkspace(tx, { host, assignment: owner }, {
          projectId, branch, baseBranch: "main", baseCommit: commit,
        }, { mode: "ownWorktree", repositoryId: projectId, commit, inputDigest: "a".repeat(64) }, [{
          path: WORKSPACE_WORKLOAD_FILE,
          bytes: Buffer.from(JSON.stringify([{
            id: "hold-slot",
            workload: "check",
            command: 'printf "%s" "$$" > slot-started; while [ ! -f slot-finish ]; do sleep 0.1; done',
            timeoutMs: 30_000,
          }])),
        }]);
        return owner;
      });
      const [command] = await listCommandsForRun(db, runId);
      await dispatchQueuedWorkspaceCommand(db, { runId, commandId: command.id });
      return { runId, assignment, commandId: command.id };
    };
    const aRun = await prepare(registered.host, "host-a");
    const { runId, assignment, commandId } = await prepare(peer, "host-b");
    const readStream = async (hostId: string) => (await db.select().from(executionEventStreams)
      .where(eq(executionEventStreams.executionHostId, hostId)))[0];
    await vi.waitFor(async () => {
      expect((await readStream(registered.host.id))?.lastAckConfirmedSequence).toBe(0n);
      expect((await readStream(peer.id))?.lastAckConfirmedSequence).toBe(0n);
    });
    const aStream = await readStream(registered.host.id);
    const bStream = await readStream(peer.id);
    expect(aStream.streamId).not.toBe(bStream.streamId);
    const bTransport = transportForExecutionHost(peer);
    await expect(bTransport.getWorkspaceCommandReceipt?.(aRun.commandId)).resolves.toBeNull();
    await expect(bTransport.acknowledgeRuntimeEvents({
      streamId: aStream.streamId, throughSequence: "0",
    })).rejects.toMatchObject({ code: expect.any(String) });
    await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
    expect(await getCommand(db, commandId)).toMatchObject({ state: "succeeded" });
    expect(await getCommand(db, aRun.commandId)).toMatchObject({ state: "accepted" });
    await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId: aRun.runId });
    expect(await getCommand(db, aRun.commandId)).toMatchObject({ state: "succeeded" });
    const checkoutFor = async (id: string) => (await db.select().from(workspaces).where(eq(workspaces.runId, id)))[0];
    const aCheckout = await checkoutFor(aRun.runId);
    const bCheckout = await checkoutFor(runId);
    expect(aCheckout.executionWorkspaceId).not.toBe(bCheckout.executionWorkspaceId);
    expect(bCheckout).toMatchObject({ executionHostId: peer.id, worktreePath: null });
    const [task] = await db.insert(tasks).values({
      id: randomUUID(), projectId, number: 1, title: "Pinned launch", prompt: "Run the check", flowId, runnerId,
    }).returning();
    const selection = { executionHostId: registered.host.id };
    const accepted = await acceptInteractiveTaskLaunch(db, await interactiveTaskLaunchPrincipal(), {
      ...selection, taskId: task.id, expectedTaskRevision: task.revision,
      expectedSettingsToken: await taskLaunchSettingsToken(db, task.id, selection),
    }, randomUUID());
    expect(await claimTaskLaunchIntent(db, accepted.intentId)).toMatchObject({
      intentId: accepted.intentId, leaseToken: expect.any(String),
    });
    await a.kill();
    expect((await ensureLocalExecutionDataPlane({ db })).status).toBe("unavailable");
    await expect(hostForAssignment(db, assignment)).resolves.toMatchObject({
      id: peer.id, hostKey: bIdentity.hostKey, readiness: "ready",
    });
    const binding = await createExecutionHosts({ db }).executionFor(runId, { assignmentId: assignment.id });
    await expect(binding.client.sessionsForRun()).resolves.toEqual([]);
    await expect(binding.admin.health()).resolves.toMatchObject({ kind: "ready", identity: bIdentity });
    await expect(readAddressedWorkspaceStatus(db, bCheckout)).resolves.toMatchObject({
      workspace: { handle: bCheckout.executionWorkspaceId, observedCommit: commit },
    });
    b = await b.restart();
    for (const connection of connections) connection.destroy();
    const restarted = await identityOf(b.url);
    expect(restarted.hostKey).toBe(bIdentity.hostKey);
    expect(restarted.bootId).not.toBe(bIdentity.bootId);
    await vi.waitFor(async () => {
      expect(await probePeer()).toMatchObject({ status: "registered" });
      await expect(hostForAssignment(db, assignment)).resolves.toMatchObject({
        id: peer.id, lastBootId: restarted.bootId,
      });
    }, { timeout: 10_000 });
    await expect(bTransport.getWorkspaceCommandReceipt?.(commandId)).resolves.toMatchObject({
      phase: "completed", result: { workspace: { handle: bCheckout.executionWorkspaceId } },
    });
    const releaseRun = (id: string) => db.transaction(async (tx) => {
      await tx.update(runs).set({ status: "Done" }).where(eq(runs.id, id));
      await releaseAssignmentForRun(tx, id, "run_terminal");
    });

    const candidates = await Promise.all(["first", "second"].map(async () => {
      const candidate = await seedRun(database.db, { projectId, runKind: "flow", status: "Pending" });
      await db.transaction((tx) => mintAssignment(tx, { runId: candidate, hostId: peer.id, reason: "launch" }));
      return candidate;
    }));
    await vi.waitFor(async () => {
      await advanceAddressedWorkspaceAdmission(db, runId);
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
      expect(await checkoutFor(runId)).toMatchObject({ workspaceMaterializationGeneration: 1 });
    }, { timeout: 10_000 });
    await expect(tryStartRun(runId, { db })).resolves.toMatchObject({ started: true });
    const workload = await reserveWorkspaceWorkload(db, {
      runId, assignmentId: assignment.id, declarationId: "hold-slot",
      operationKey: "capacity-test", workload: "check",
    });
    await dispatchQueuedWorkspaceCommand(db, { runId, commandId: workload.id });
    const state = new DatabaseSync(join(b.stateDir, "state.sqlite"), { readOnly: true });
    const repo = state.prepare("SELECT real_path FROM workspaces WHERE id = ?")
      .get(bCheckout.executionWorkspaceId!) as { real_path: string };
    state.close();
    await vi.waitFor(async () => {
      expect(await readFile(join(repo.real_path, "slot-started"), "utf8")).toMatch(/^\d+$/u);
      expect(await bTransport.getWorkspaceCommandReceipt?.(workload.id)).toMatchObject({ phase: "accepted" });
    });
    await releaseRun(runId);
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "launch_execution_host_capacity",
    });
    await expect(db.transaction((tx) => mintAssignment(tx, { runId, hostId: peer.id, reason: "launch" })))
      .rejects.toMatchObject({ details: { reason: "execution_host_quiescence_pending" } });
    partitioned = true;
    for (const connection of connections) connection.destroy();
    await expect(probePeer()).resolves.toMatchObject({ status: "unavailable" });
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "launch_execution_host_unavailable",
    });
    configurePeer(true);
    await writeFile(join(repo.real_path, "slot-finish"), "");
    await vi.waitFor(async () => {
      const state = new DatabaseSync(join(b.stateDir, "state.sqlite"), { readOnly: true });
      try {
        expect(state.prepare("SELECT phase FROM command_receipts WHERE command_id=?").get(workload.id))
          .toMatchObject({ phase: "completed" });
      } finally {
        state.close();
      }
    }, { timeout: 10_000 });
    b = await b.restart();
    expect((await identityOf(b.url)).bootId).not.toBe(restarted.bootId);
    expect(await getCommand(db, workload.id)).toMatchObject({ state: "accepted" });
    await expect(db.transaction((tx) => mintAssignment(tx, { runId, hostId: peer.id, reason: "launch" })))
      .rejects.toMatchObject({ details: { reason: "execution_host_quiescence_pending" } });
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", undefined);
    await expect(db.transaction(async (tx) => {
      await mintAssignment(tx, { runId, hostId: peer.id, reason: "launch" });
      tx.rollback();
    })).rejects.toMatchObject({ details: { reason: "execution_host_quiescence_pending" } });
    configurePeer(true);
    partitioned = false;
    await expect(probePeer()).resolves.toMatchObject({ status: "registered" });
    await vi.waitFor(async () => {
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId });
      expect(await getCommand(db, workload.id)).toMatchObject({ state: "succeeded", result: { quiescence: "proved" } });
    }, { timeout: 10_000 });
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "launch_execution_host_draining",
    });
    configurePeer();
    await recordHostPressureRefusal(db, peer.id);
    await expect(tryStartRun(candidates[0], { db })).resolves.toMatchObject({
      started: false, queueReason: "host_pressured",
    });
    const health = await bTransport.platformStatus();
    if (health.kind !== "ready" || !health.health.stream) throw new Error("No B pressure sample");
    await expect(recordHostPressureSample({ db, hostKey: bIdentity.hostKey, stream: health.health.stream }))
      .resolves.toMatchObject({ transition: "cleared", hostId: peer.id });
    const decisions = await Promise.all(candidates.map((candidate) => tryStartRun(candidate, { db })));
    expect(decisions.filter(({ started }) => started)).toHaveLength(1);
    expect(decisions.find(({ started }) => !started)).toMatchObject({
      queueReason: "launch_execution_host_capacity",
    });
    const occupied = candidates[decisions.findIndex(({ started }) => started)];
    const queued = candidates[decisions.findIndex(({ started }) => !started)];
    await releaseRun(occupied);
    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, aRun.runId));
    const next = await seedRun(database.db, { projectId, runKind: "flow", status: "Pending" });
    await db.transaction((tx) => mintAssignment(tx, { runId: next, hostId: peer.id, reason: "launch" }));
    await db.update(runs).set({ startedAt: new Date(0) }).where(eq(runs.id, queued));
    const dispatch = vi.fn(async () => {});
    await expect(promoteNextPending({ db, runFlow: dispatch })).resolves.toMatchObject({ promotedRunId: queued });
    expect(dispatch).toHaveBeenCalledWith(queued);

    const { runId: doomed, assignment: lostOwner } = aRun;
    const loss = {
      hostKey: aIdentity.hostKey, observedBootId: aIdentity.bootId, operatorId,
      isolationEvidenceRef: "fixture/supervisor-a-stopped",
    };
    await expect(declareExecutionHostLoss(db, { ...loss, operatorId: randomUUID() })).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    await expect(declareExecutionHostLoss(db, { ...loss, observedBootId: randomUUID() })).rejects.toMatchObject({ code: "CONFLICT" });
    await expect(declareExecutionHostLoss(db, loss)).resolves.toMatchObject({
      executionHostId: registered.host.id, abandonedRuns: [doomed], heldIntents: [accepted.intentId], replayed: false,
    });
    const [held] = await db.select().from(taskLaunchIntents).where(eq(taskLaunchIntents.id, accepted.intentId));
    expect(held).toMatchObject({
      state: "held", reason: "execution_host_permanently_lost", dueAt: null, leaseToken: null, leaseExpiresAt: null,
      effectiveExecutionHostId: registered.host.id, runId: null,
    });
    await expect(declareExecutionHostLoss(db, loss)).resolves.toMatchObject({ replayed: true });
    expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, doomed)))[0].status).toBe("Abandoned");
    expect((await db.select({ status: runs.status }).from(runs).where(eq(runs.id, queued)))[0].status).toBe("Running");
    expect(await getActiveAssignment(db, doomed)).toMatchObject({ id: lostOwner.id, state: "active" });
    expect(await checkoutFor(doomed)).toEqual(aCheckout);
    await releaseStaleAssignments({ db, graceMs: 0 });
    expect(await getActiveAssignment(db, doomed)).toMatchObject({ id: lostOwner.id, state: "active" });
    await expect(hostForAssignment(db, lostOwner)).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    await expect(db.transaction(async (tx) => {
      await declareExecutionHostRegistryWriter(tx);
      await tx.update(executionHosts).set({ retiredAt: null }).where(eq(executionHosts.id, registered.host.id));
    })).rejects.toMatchObject({ cause: { code: "23514" } });

    await releaseRun(queued);
    const retirement = await prepare(peer, "peer-retirement");
    await vi.waitFor(async () => {
      await projectExecutionEvents({ db, projector: canonicalLifecycleProjector, runId: retirement.runId });
      await advanceAddressedWorkspaceAdmission(db, retirement.runId);
      expect(await checkoutFor(retirement.runId)).toMatchObject({ workspaceMaterializationGeneration: 1 });
    }, { timeout: 10_000 });
    await expect(tryStartRun(retirement.runId, { db })).resolves.toMatchObject({ started: true });
    const client = await createExecutionHosts({ db }).forAssignment({ id: retirement.assignment.id });
    const opened = await client.createSession({ stepId: "peer-retirement", executor: { agent: "codex", model: "mock" } });
    await client.deleteSession(opened.hostSessionId);
    const teardown = (await listCommandsForRun(db, retirement.runId)).find(({ kind }) => kind === "session.delete");
    if (!teardown) throw new Error("Missing peer session teardown command");
    await releaseRun(retirement.runId);
    await db.update(executionCommands)
      .set({ completedAt: new Date(Date.now() - 8 * 24 * 60 * 60 * 1_000) })
      .where(eq(executionCommands.id, teardown.id));
    await retireEligibleCommands({ db });
    expect(await getCommand(db, teardown.id)).toMatchObject({ retiredAt: expect.any(Date) });

    await stopRuntimeEventConsumers();
    vi.stubEnv("MAISTER_ADDITIONAL_EXECUTION_HOSTS", undefined);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", peerUrl);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", bIdentity.hostKey);
    await expect(ensureLocalExecutionDataPlane({ db })).resolves.toMatchObject({
      status: "registered", host: { id: peer.id, transport: { kind: "local_direct" } },
    });
    await expect(readAddressedWorkspaceStatus(db, bCheckout)).resolves.toMatchObject({
      workspace: { handle: bCheckout.executionWorkspaceId },
    });
  } finally {
    await stopRuntimeEventConsumers();
    await closeDb();
    vi.unstubAllEnvs();
    for (const connection of connections) connection.destroy();
    if (relay.listening) await new Promise<void>((resolve, reject) => relay.close((error) => error ? reject(error) : resolve()));
    await Promise.all([a.kill(), b.kill()]);
    await database.stop();
    await rm(root, { recursive: true, force: true });
  }
}, 120_000);
