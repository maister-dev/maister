// ADR-166 T3.2 — local host registrar + resolver (G1–G8) against a REAL
// supervisor child (identity minted into its own state store), plus fake
// transports where a scenario needs a scripted identity.

import type { Db } from "@/lib/execution-host/db";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { asc, eq } from "drizzle-orm";
import pino, { type Logger } from "pino";
import {
  afterAll,
  afterEach,
  beforeAll,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { canonicalCommandJson } from "../../../../runtime/command-json";
import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_KEY_HEADER,
} from "../../../../runtime/execution-host-address";
import { machineCredentialProofBytes } from "../../../../runtime/execution-host-enrollment";
import { helloOfferDigest } from "../../../../runtime/execution-host-hello";
import {
  EXECUTION_HOST_CAPABILITY_LIMITS,
  EXECUTION_HOST_DATA_PLANE_VERSION,
} from "../../../../runtime/structured-ask-capability";

import * as fullSchema from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import {
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import { listCommandsForRun } from "@/lib/execution-host/commands";
import {
  applyOutboundCapabilityRefresh,
} from "@/lib/execution-host/capability-refresh";
import {
  assertInteractiveProjectPlacement,
  assertProjectLaunchFirstEffect,
  enrolledLaunchRunnerPreview,
  flowPlacement,
  selectInteractiveProjectHost,
} from "@/lib/execution-host/project-placement";
import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../../runtime/object-transfer-windows";
import { bindingDigest, projectSource } from "@/lib/execution-host/project-bindings";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { takeSchedulerLock } from "@/lib/scheduler";
import { declareStageDPlacementWriter } from "@/lib/db/stage-d-writer-capability";
import {
  executionHostWssOperations,
  PROTECTED_WORKSPACE_INPUTS,
} from "../../../../runtime/execution-host-control";
import { evaluateOperationDemand } from "../operation-demand";
import { WORKSPACE_ANSWER_FILES } from "../../../../runtime/execution-host-profile";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../../runtime/execution-host-runner-check";
import { facadeHttpsProbeCapability } from "../../../../runtime/execution-host-facade-probe";
import {
  issueEnrollmentChallenge,
  writeOutboundEnrollment,
} from "@/lib/execution-host/enrollment/redemption";
import { revokeHostCredential } from "@/lib/execution-host/enrollment/revoke";
import { rotateCredential } from "@/lib/execution-host/enrollment/rotation";
import {
  activateDeliverySession,
  attachWssOffer,
  closeWssAttachment,
  readActiveDeliveryLease,
} from "@/lib/execution-host/enrollment/session-lease";
import { prepareSessionOffer } from "@/lib/execution-host/enrollment/session-offer";
import { ensureLocalExecutionDataPlane } from "@/lib/execution-host/event-plane";
import { createExecutionHostWssGateway } from "@/lib/execution-host/transports/wss-gateway";
import {
  ensureAdditionalExecutionHost,
  ensureLocalExecutionHost,
  resetRegistrarStateForTests,
} from "@/lib/execution-host/registrar";
import {
  hostForAssignment,
  hostForSelection,
  localHost,
  primeResolverForTests,
  resetResolverForTests,
} from "@/lib/execution-host/resolver";
import { configuredAdditionalExecutionEndpoints } from "@/lib/execution-host/selected-endpoint";
import {
  defaultTransport,
  pinnedExecutionHostTransport,
  transportForExecutionHost,
} from "@/lib/execution-host/default-transport";
import { resetRuntimeEventConsumersForTests } from "@/lib/execution-host/events/consumer";
import { runReconcileSweep } from "@/lib/reconcile";
import { assertCapabilityGuardEvidence } from "@/lib/flows/enforcement-evidence";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { createFakeExecutionHost } from "@/test-support/fake-execution-host";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";

// The registrar no longer runs any domain sweep; the mock stays as the
// regression guard that it never does again.
vi.mock("@/lib/reconcile", () => ({
  runReconcileSweep: vi.fn(async () => ({})),
}));

const schema = fullSchema as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: Db;
let projectId: string;
let sup: RealSupervisor;
let sup2: RealSupervisor | null = null;
let sup3: RealSupervisor | null = null;
let restoreUrl: () => void = () => {};

type HostRow = {
  id: string;
  hostKey: string;
  readiness: string;
  readinessReason: string | null;
  lastBootId: string | null;
  capabilities: Record<string, unknown>;
  retiredAt: Date | null;
  updatedAt: Date;
};

async function hostRows(): Promise<HostRow[]> {
  return (await db
    .select()
    .from(schema.executionHosts)
    .orderBy(asc(schema.executionHosts.registeredAt))) as unknown as HostRow[];
}

async function healthIdentity(
  url: string,
): Promise<{ hostKey: string; bootId: string }> {
  const res = await fetch(`${url}/health`, { cache: "no-store" });
  const body = (await res.json()) as {
    host: { hostKey: string; bootId: string };
  };

  return body.host;
}

function captureLogger(): {
  logger: Logger;
  lines: Array<Record<string, unknown>>;
} {
  const lines: Array<Record<string, unknown>> = [];
  const logger = pino(
    { level: "debug" },
    { write: (s: string) => void lines.push(JSON.parse(s)) },
  );

  return { logger, lines };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });

  return { promise, resolve };
}

function withTimeout<T>(promise: Promise<T>, ms: number, what: string) {
  return Promise.race([
    promise,
    new Promise<never>((_, reject) =>
      setTimeout(
        () => reject(new Error(`${what} did not settle in ${ms} ms`)),
        ms,
      ),
    ),
  ]);
}

async function remoteReadiness(hostId: string): Promise<
  | {
      readiness: string;
      readinessReason: string | null;
      updatedAt: Date;
      lastSeenAt: Date | null;
    }
  | undefined
> {
  return (
    await db
      .select({
        readiness: fullSchema.executionHosts.readiness,
        readinessReason: fullSchema.executionHosts.readinessReason,
        updatedAt: fullSchema.executionHosts.updatedAt,
        lastSeenAt: fullSchema.executionHosts.lastSeenAt,
      })
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId))
  )[0];
}

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "eh_registrar_test",
  });
  db = testDatabase.db as unknown as Db;
  projectId = await seedProject(testDatabase.db);
  sup = await startRealSupervisor();
  restoreUrl = useRealSupervisorUrl(sup.url);
  resetRegistrarStateForTests();
  resetResolverForTests();
}, 180_000);

afterAll(async () => {
  resetRuntimeEventConsumersForTests();
  restoreUrl();
  await sup?.kill();
  await sup2?.kill();
  await sup3?.kill();
  await testDatabase?.stop();
});

afterEach(() => {
  resetRuntimeEventConsumersForTests();
});

describe("registrar (real supervisor)", () => {
  it("G1: first boot → one row, readiness ready, protocolVersion 1", async () => {
    const result = await ensureLocalExecutionHost({ db });

    expect(result.status).toBe("registered");
    if (result.status !== "registered") return;
    expect(result.action).toBe("insert");

    const rows = await hostRows();
    const identity = await healthIdentity(sup.url);

    expect(rows).toHaveLength(1);
    expect(rows[0].hostKey).toBe(identity.hostKey);
    expect(rows[0].readiness).toBe("ready");
    expect(rows[0].capabilities.protocolVersion).toBe(1);
    expect(rows[0].lastBootId).toBe(identity.bootId);
  });

  it("attests only the primary on placement and probes the configured peer on fleet registration", async () => {
    const identity = await healthIdentity(sup.url);
    const requests: string[] = [];
    const peer = createServer((request, reply) => {
      requests.push(request.url ?? "/");
      reply.writeHead(503).end("unavailable");
    });

    try {
      await new Promise<void>((resolve, reject) => {
        peer.once("error", reject);
        peer.listen(0, "127.0.0.1", resolve);
      });
      const address = peer.address();

      if (!address || typeof address === "string")
        throw new Error("Peer did not start");

      vi.stubEnv("MAISTER_SUPERVISOR_URL", sup.url);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", identity.hostKey);
      vi.stubEnv(
        "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
        JSON.stringify([
          {
            hostKey: "registrar-unavailable-peer",
            displayName: "Unavailable peer",
            url: `http://127.0.0.1:${address.port}`,
          },
        ]),
      );
      const transport = defaultTransport();
      const health = vi.spyOn(transport, "health");
      const primary = await localHost({ db, transport, force: true });

      expect(primary.hostKey).toBe(identity.hostKey);
      expect(health).toHaveBeenCalledTimes(1);
      expect(requests).toEqual([]);
      await expect(
        hostForSelection(db, primary.id, { transport }),
      ).resolves.toMatchObject({ id: primary.id });
      expect(health).toHaveBeenCalledTimes(2);
      expect(requests).toEqual([]);

      await expect(
        ensureLocalExecutionDataPlane({ db, transport }),
      ).resolves.toMatchObject({ status: "registered" });
      expect(requests.map((path) => path.split("?")[0])).toEqual(["/health"]);

      vi.stubEnv(
        "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
        JSON.stringify([
          {
            hostKey: identity.hostKey,
            displayName: "Duplicate primary",
            url: sup.url,
          },
        ]),
      );
      await expect(
        localHost({ db, transport, force: true }),
      ).rejects.toMatchObject({
        code: "CONFIG",
      });
      expect(health).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllEnvs();
      resetResolverForTests();
      peer.closeAllConnections();
      if (peer.listening)
        await new Promise<void>((resolve, reject) =>
          peer.close((error) => (error ? reject(error) : resolve())),
        );
    }
  });

  it("C-04: addressed admission refuses an incompatible or replaced peer and recovers its receipt after a same-key boot", async () => {
    const registered = await ensureLocalExecutionHost({ db });
    if (registered.status !== "registered")
      throw new Error("owner not registered");
    const owner = registered.host;
    const runId = await seedRun(testDatabase.db, {
      projectId,
      runKind: "flow",
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: owner.id,
        reason: "legacy_backfill",
      }),
    );
    const directory = join(sup.runtimeRoot, "addressed-c04");
    await mkdir(directory);
    const other = await startRealSupervisor();
    let upstream = other.url;
    let changeProtocol = false;
    let disableAsyncPrompt = false;
    const effectRequests: string[] = [];
    const proxyErrors: Error[] = [];
    const proxy = createServer(async (request, reply) => {
      const method = request.method ?? "GET";
      const path = request.url ?? "/";
      if (method !== "GET") effectRequests.push(method + " " + path);
      try {
        const chunks: Buffer[] = [];
        for await (const chunk of request) chunks.push(Buffer.from(chunk));
        const headers = new Headers();
        for (const name of [
          "content-type",
          EXECUTION_HOST_KEY_HEADER,
          CAPABILITY_PROFILE_HEADER,
        ]) {
          const value = request.headers[name];
          if (typeof value === "string") headers.set(name, value);
        }
        const response = await fetch(upstream + path, {
          method,
          headers,
          body: method === "GET" ? undefined : Buffer.concat(chunks),
        });
        const body = await response.json();
        if (changeProtocol && path.startsWith("/health")) {
          body.host.protocolVersion = 2;
        }
        if (disableAsyncPrompt && path === "/capabilities") {
          body.asyncPrompt = false;
        }
        reply.writeHead(response.status, {
          "content-type": "application/json",
        });
        reply.end(JSON.stringify(body));
      } catch (error) {
        if (error instanceof Error) proxyErrors.push(error);
        reply.destroy(error as Error);
      }
    });
    await new Promise<void>((resolve, reject) => {
      proxy.once("error", reject);
      proxy.listen(0, "127.0.0.1", resolve);
    });
    const port = proxy.address();
    if (!port || typeof port === "string")
      throw new Error("proxy not listening");
    const restore = useRealSupervisorUrl(`http://127.0.0.1:${port.port}`);
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", owner.hostKey);
    const hosts = createExecutionHosts({ db });
    const spec = {
      runId,
      projectSlug: "addressed",
      kind: "directory" as const,
      path: directory,
    };
    const attempt = async () =>
      (await hosts.forAssignment(assignment)).adoptWorkspace(spec);

    try {
      // Exercise production admission and outbound command routing through a
      // single stable endpoint whose upstream is switched between real peers.
      primeResolverForTests(owner);
      await expect(attempt()).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "host_identity_mismatch" },
      });
      expect(effectRequests).toEqual([]);
      expect(await listCommandsForRun(db, runId)).toEqual([]);

      upstream = sup.url;
      changeProtocol = true;
      await expect(attempt()).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "workspace_protocol_unsupported" },
      });
      expect(effectRequests).toEqual([]);

      changeProtocol = false;
      disableAsyncPrompt = true;
      await expect(attempt()).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "workspace_protocol_unsupported" },
      });
      expect(effectRequests).toEqual([]);
      disableAsyncPrompt = false;
      const accepted = await attempt().catch((error: unknown) => {
        throw new AggregateError(
          [error, ...proxyErrors],
          "workspace command failed through fixture proxy",
        );
      });
      const [command] = await listCommandsForRun(db, runId);
      expect(command.state).toBe("succeeded");
      const receipt = await hosts.local().getCommandReceipt(command.id);
      expect(receipt).toMatchObject({ commandId: command.id });
      upstream = other.url;
      await expect(
        hosts.local().getCommandReceipt(command.id),
      ).rejects.toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "host_identity_mismatch" },
      });
      upstream = sup.url;
      const previousBoot = (await healthIdentity(sup.url)).bootId;

      sup = await sup.restart();
      upstream = sup.url;
      const rebound = await hosts.forAssignment(assignment);
      const newBoot = (await healthIdentity(sup.url)).bootId;
      expect(newBoot).not.toBe(previousBoot);
      expect(rebound.host.lastBootId).toBe(newBoot);
      expect(rebound.assignment.executionHostId).toBe(owner.id);
      expect(await hosts.local().getCommandReceipt(command.id)).toEqual(
        receipt,
      );
      expect(accepted.executionWorkspaceId).toMatch(/^ws_[0-9a-f]{32}$/);
      expect(effectRequests).toEqual(["POST /workspaces/adopt"]);
    } finally {
      vi.unstubAllEnvs();
      restore();
      resetResolverForTests();
      await db.transaction((tx) =>
        releaseAssignmentForRun(tx as unknown as Db, runId, "completed"),
      );
      proxy.closeAllConnections();
      await new Promise<void>((resolve, reject) =>
        proxy.close((error) => (error ? reject(error) : resolve())),
      );
      await other.kill();
    }
  }, 120_000);

  it("G2: restart on the same state dir → same row, new boot id, restarted:true + execution-host-restarted, NO reconcile sweep", async () => {
    const [before] = await hostRows();

    sup = await sup.restart();
    const identity = await healthIdentity(sup.url);

    expect(identity.hostKey).toBe(before.hostKey);
    expect(identity.bootId).not.toBe(before.lastBootId);

    const { logger, lines } = captureLogger();
    const result = await ensureLocalExecutionHost({ db, logger });

    expect(result.status).toBe("registered");
    if (result.status !== "registered") return;
    expect(result.action).toBe("restart");
    expect(result.restarted).toBe(true);

    const rows = await hostRows();

    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(before.id);
    expect(rows[0].lastBootId).toBe(identity.bootId);
    expect(
      lines.filter((l) => l.msg === "execution-host-restarted"),
    ).toMatchObject([
      {
        hostId: before.id,
        previousBootId: before.lastBootId,
        bootId: identity.bootId,
      },
    ]);
    // The registrar never runs a domain sweep: the periodic reconcile pass
    // classifies the runs the dead process owned.
    expect(vi.mocked(runReconcileSweep)).not.toHaveBeenCalled();

    const again = await ensureLocalExecutionHost({ db, logger });

    expect(again.status === "registered" && again.action).toBe("touch");
    expect(again.status === "registered" && again.restarted).toBe(false);
    expect(
      lines.filter((l) => l.msg === "execution-host-restarted"),
    ).toHaveLength(1);
    expect(vi.mocked(runReconcileSweep)).not.toHaveBeenCalled();
  }, 120_000);

  it("G2b: localHost() re-entered while a restart resolution is in flight resolves (no self-wait) — the removed onRestart sweep regression", async () => {
    const [row] = await hostRows();
    // The same key with a NEW boot id: the registrar takes the `restart` branch.
    const fake = createFakeExecutionHost({ hostKey: row.hostKey });
    const gate = deferred();
    const { logger, lines } = captureLogger();

    expect(fake.identity.bootId).not.toBe(row.lastBootId);
    fake.onCall("health", () => gate.promise);
    resetResolverForTests();
    resetRegistrarStateForTests();

    const first = localHost({
      db,
      transport: fake.transport,
      force: true,
      logger,
    });

    // The health call is parked: a second resolution now joins the in-flight one.
    await vi.waitFor(() => expect(fake.callsOf("health")).toHaveLength(1));
    const second = localHost({ db, transport: fake.transport, logger });

    gate.resolve();
    const [h1, h2] = await withTimeout(
      Promise.all([first, second]),
      5_000,
      "the concurrent host resolutions",
    );

    expect(h1.id).toBe(row.id);
    expect(h2.id).toBe(row.id);
    expect(h1.lastBootId).toBe(fake.identity.bootId);
    expect(fake.callsOf("health")).toHaveLength(1);
    expect(
      lines.filter((l) => l.msg === "execution-host-restarted"),
    ).toHaveLength(1);
    expect(vi.mocked(runReconcileSweep)).not.toHaveBeenCalled();

    // Back on the real child's boot id for the cases below.
    resetResolverForTests();
    const back = await ensureLocalExecutionHost({ db });

    expect(back.status === "registered" && back.action).toBe("restart");
  }, 60_000);

  it("G3: a different key with zero live assignments retires the old row and inserts the new one", async () => {
    const [old] = await hostRows();

    sup2 = await startRealSupervisor();
    restoreUrl();
    restoreUrl = useRealSupervisorUrl(sup2.url);

    const result = await ensureLocalExecutionHost({ db });

    expect(result.status).toBe("registered");
    if (result.status !== "registered") return;
    expect(result.action).toBe("retire_and_insert");

    const rows = await hostRows();
    const identity = await healthIdentity(sup2.url);

    expect(rows).toHaveLength(2);
    expect(rows.find((r) => r.id === old.id)?.retiredAt).not.toBeNull();
    expect(rows.filter((r) => r.retiredAt === null)).toHaveLength(1);
    expect(rows.find((r) => r.retiredAt === null)?.hostKey).toBe(
      identity.hostKey,
    );
  }, 120_000);

  it("G4: a different key while the old row owns a live run is REFUSED and every command resolution fails host_identity_mismatch", async () => {
    const active = (await hostRows()).find((r) => r.retiredAt === null)!;
    const runId = await seedRun(testDatabase.db, {
      projectId,
      status: "Running",
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: active.id,
        reason: "launch",
      }),
    );

    sup3 = await startRealSupervisor();
    restoreUrl();
    restoreUrl = useRealSupervisorUrl(sup3.url);
    resetResolverForTests();

    const result = await ensureLocalExecutionHost({ db });

    expect(result.status).toBe("refused");
    if (result.status !== "refused") return;
    expect(result.liveRunIds).toEqual([runId]);

    const rows = await hostRows();
    const stillActive = rows.find((r) => r.retiredAt === null)!;

    expect(rows).toHaveLength(2);
    expect(stillActive.id).toBe(active.id);
    expect(stillActive.readiness).toBe("unavailable");
    expect(stillActive.readinessReason).toBe("identity_changed");

    await expect(hostForAssignment(db, assignment)).rejects.toSatisfy(
      (err: unknown) =>
        isMaisterError(err) &&
        err.code === "EXECUTOR_UNAVAILABLE" &&
        err.details?.reason === "host_identity_mismatch",
    );

    // Cleanup: the run finishes, the assignment is released, and the
    // registrar re-observes the sup2 identity → readiness ready again.
    await sup3.kill();
    sup3 = null;
    await db.transaction((tx) =>
      releaseAssignmentForRun(tx as unknown as Db, runId, "test"),
    );
    await db
      .update(schema.runs)
      .set({ status: "Done" })
      .where(eq(schema.runs.id, runId));
    restoreUrl();
    restoreUrl = useRealSupervisorUrl(sup2!.url);
    resetResolverForTests();
    const back = await ensureLocalExecutionHost({ db });

    expect(back.status).toBe("registered");
    expect(
      (await hostRows()).find((r) => r.retiredAt === null)?.readiness,
    ).toBe("ready");
  }, 120_000);

  it("G7: a refused identity writes readiness and logs the remediation at most once per 30 s", async () => {
    const active = (await hostRows()).find((r) => r.retiredAt === null)!;
    const runId = await seedRun(testDatabase.db, {
      projectId,
      status: "Running",
    });

    await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: active.id,
        reason: "launch",
      }),
    );
    const stranger = createFakeExecutionHost();
    const { logger, lines } = captureLogger();
    let t = Date.now();
    const now = () => new Date(t);
    const mismatches = () =>
      lines.filter((l) => l.msg === "execution-host-identity-mismatch");

    resetRegistrarStateForTests();
    resetResolverForTests();
    const first = await ensureLocalExecutionHost({
      db,
      transport: stranger.transport,
      now,
      logger,
    });

    expect(first.status).toBe("refused");
    const afterFirst = (await hostRows()).find((r) => r.id === active.id)!;

    expect(afterFirst.readiness).toBe("unavailable");
    expect(afterFirst.readinessReason).toBe("identity_changed");
    expect(mismatches()).toHaveLength(1);
    expect(mismatches()[0]).toMatchObject({
      storedHostKey: active.hostKey,
      observedHostKey: stranger.identity.hostKey,
      liveRunIds: [runId],
    });

    t += 1_000;
    const second = await ensureLocalExecutionHost({
      db,
      transport: stranger.transport,
      now,
      logger,
    });

    expect(second.status).toBe("refused");
    expect(second.status === "refused" && second.liveRunIds).toEqual([runId]);
    const afterSecond = (await hostRows()).find((r) => r.id === active.id)!;

    expect(afterSecond.updatedAt.getTime()).toBe(
      afterFirst.updatedAt.getTime(),
    );
    expect(mismatches()).toHaveLength(1);

    t += 30_001;
    const third = await ensureLocalExecutionHost({
      db,
      transport: stranger.transport,
      now,
      logger,
    });

    expect(third.status).toBe("refused");
    const afterWindow = (await hostRows()).find((r) => r.id === active.id)!;

    expect(afterWindow.updatedAt.getTime()).toBeGreaterThan(
      afterFirst.updatedAt.getTime(),
    );
    expect(mismatches()).toHaveLength(2);

    // Cleanup: the run finishes; the sup2 identity registers again → ready.
    await db.transaction((tx) =>
      releaseAssignmentForRun(tx as unknown as Db, runId, "test"),
    );
    await db
      .update(schema.runs)
      .set({ status: "Done" })
      .where(eq(schema.runs.id, runId));
    resetRegistrarStateForTests();
    resetResolverForTests();
    const back = await ensureLocalExecutionHost({ db });

    expect(back.status).toBe("registered");
    expect((await hostRows()).find((r) => r.id === active.id)?.readiness).toBe(
      "ready",
    );
  }, 60_000);

  it("G5: an unreachable child marks readiness unavailable at most once per 30 s and never throws", async () => {
    await sup2!.kill();
    resetRegistrarStateForTests();
    let t = Date.now();
    const now = () => new Date(t);

    const first = await ensureLocalExecutionHost({
      db,
      now,
      healthTimeoutMs: 500,
    });

    expect(first.status).toBe("unavailable");
    if (first.status !== "unavailable") return;
    expect(first.reason).toBe("network");

    const afterFirst = (await hostRows()).find((r) => r.retiredAt === null)!;

    expect(afterFirst.readiness).toBe("unavailable");
    expect(afterFirst.readinessReason).toBe("network");

    const second = await ensureLocalExecutionHost({
      db,
      now,
      healthTimeoutMs: 500,
    });

    expect(second.status).toBe("unavailable");
    const afterSecond = (await hostRows()).find((r) => r.retiredAt === null)!;

    expect(afterSecond.updatedAt.getTime()).toBe(
      afterFirst.updatedAt.getTime(),
    );

    t += 30_001;
    await ensureLocalExecutionHost({ db, now, healthTimeoutMs: 500 });
    const afterWindow = (await hostRows()).find((r) => r.retiredAt === null)!;

    expect(afterWindow.updatedAt.getTime()).toBeGreaterThan(
      afterFirst.updatedAt.getTime(),
    );
  }, 60_000);

  it("G6: localHost() memoizes for 30 s — one health call per window", async () => {
    resetResolverForTests();
    resetRegistrarStateForTests();
    const fake = createFakeExecutionHost();
    let t = Date.now();
    const now = () => new Date(t);
    const opts = { db, transport: fake.transport, now };

    const h1 = await localHost(opts);
    const h2 = await localHost(opts);
    const h3 = await localHost(opts);

    expect(h1.hostKey).toBe(fake.identity.hostKey);
    expect(h2.id).toBe(h1.id);
    expect(h3.id).toBe(h1.id);
    expect(fake.callsOf("health")).toHaveLength(1);

    t += 30_001;
    await localHost(opts);
    expect(fake.callsOf("health")).toHaveLength(2);
  });

  it("G7: localHost() activates canonical event ingestion after a web-first startup", async () => {
    resetResolverForTests();
    resetRegistrarStateForTests();
    const fake = createFakeExecutionHost();
    const transport = {
      ...fake.transport,
      capabilities: async (
        opts: Parameters<typeof fake.transport.capabilities>[0],
      ) => {
        const capabilities = await fake.transport.capabilities(opts);

        if (!capabilities) throw new Error("fake capabilities are unavailable");

        return { ...capabilities, eventStream: true };
      },
    };

    await localHost({ db, transport, force: true });

    await vi.waitFor(() =>
      expect(fake.callsOf("streamRuntimeEvents").length).toBeGreaterThan(0),
    );
  });

  it("G8: two concurrent registrations on an empty table → one row, both registered, the loser lands on touch through the 23505 retry", async () => {
    // Empty = no active local row (the partial unique index's domain).
    for (const row of await hostRows()) {
      if (row.retiredAt === null) {
        await db
          .update(schema.executionHosts)
          .set({ retiredAt: new Date() })
          .where(eq(schema.executionHosts.id, row.id));
      }
    }
    expect((await hostRows()).filter((r) => r.retiredAt === null)).toHaveLength(
      0,
    );
    resetResolverForTests();
    resetRegistrarStateForTests();

    const fake = createFakeExecutionHost();
    // Both racers read "no active row" BEFORE either inserts: the INSERT of
    // each transaction waits at a barrier the second arrival releases.
    let arrived = 0;
    const waiters: Array<() => void> = [];
    const barrier = () =>
      new Promise<void>((resolve) => {
        arrived += 1;
        if (arrived >= 2) {
          for (const wake of waiters.splice(0)) wake();
          resolve();

          return;
        }
        waiters.push(resolve);
      });
    const gatedInsert = (tx: Db): Db =>
      new Proxy(tx, {
        get(target, prop, receiver) {
          if (prop !== "insert") return Reflect.get(target, prop, receiver);

          return (table: unknown) => {
            const builder = (
              target as unknown as { insert: (t: unknown) => any }
            ).insert(table);

            return {
              values: (values: unknown) => {
                const withValues = builder.values(values);

                return {
                  returning: (...args: unknown[]) => {
                    const query = withValues.returning(...args);

                    return {
                      then: (
                        onFulfilled?: (v: unknown) => unknown,
                        onRejected?: (e: unknown) => unknown,
                      ) =>
                        barrier()
                          .then(() => query)
                          .then(onFulfilled, onRejected),
                    };
                  },
                };
              },
            };
          };
        },
      });
    const gatedDb = new Proxy(db, {
      get(target, prop, receiver) {
        if (prop !== "transaction") return Reflect.get(target, prop, receiver);

        return (cb: (tx: Db) => Promise<unknown>) =>
          (
            target as unknown as {
              transaction: (
                c: (tx: Db) => Promise<unknown>,
              ) => Promise<unknown>;
            }
          ).transaction((tx) => cb(gatedInsert(tx)));
      },
    }) as Db;
    const { logger, lines } = captureLogger();

    const [a, b] = await withTimeout(
      Promise.all([
        ensureLocalExecutionHost({
          db: gatedDb,
          transport: fake.transport,
          logger,
        }),
        ensureLocalExecutionHost({
          db: gatedDb,
          transport: fake.transport,
          logger,
        }),
      ]),
      15_000,
      "the racing registrations",
    );

    expect(a.status).toBe("registered");
    expect(b.status).toBe("registered");
    const actions = [a, b]
      .map((r) => (r.status === "registered" ? r.action : r.status))
      .sort();

    expect(actions).toEqual(["insert", "touch"]);
    const active = (await hostRows()).filter((r) => r.retiredAt === null);

    expect(active).toHaveLength(1);
    expect(active[0].hostKey).toBe(fake.identity.hostKey);
    expect(a.status === "registered" && a.host.id).toBe(active[0].id);
    expect(b.status === "registered" && b.host.id).toBe(active[0].id);
    // One insert (the row writer and the registrar both log it for the same
    // host id); the loser's retry logged nothing new.
    const registered = lines.filter(
      (l) => l.msg === "execution-host-registered",
    );

    expect(registered.length).toBeGreaterThanOrEqual(1);
    expect(new Set(registered.map((l) => l.hostId))).toEqual(
      new Set([active[0].id]),
    );
    expect(registered.every((l) => l.hostKey === fake.identity.hostKey)).toBe(
      true,
    );
  }, 60_000);
});

it("publishes a pinned remote supervisor outage and re-observes a restart on the same host", async () => {
  const hostKey = "registrar-remote-readiness";
  let remote = await startRealSupervisor({
    env: {
      MAISTER_EXECUTION_HOST_KEY: hostKey,
      MAISTER_WORKSPACE_DIRECTORIES: '{"qualification":"/tmp"}',
    },
  });

  try {
    const endpoint = {
      hostKey,
      url: remote.url,
      displayName: "Readiness peer",
    };
    const transport = pinnedExecutionHostTransport(endpoint);
    const diagnostics = vi.spyOn(transport, "diagnostics");
    const ready = await ensureAdditionalExecutionHost(endpoint, { db, transport });

    expect(ready).toMatchObject({ status: "registered" });
    if (ready.status !== "registered")
      throw new Error("Peer was not registered");
    expect(ready.host.readiness).toBe("ready");
    expect(diagnostics).toHaveBeenCalledExactlyOnceWith({
      refresh: true,
      timeoutMs: undefined,
    });
    await remote.stop();
    await expect(
      ensureAdditionalExecutionHost(endpoint, { db }),
    ).resolves.toMatchObject({
      status: "unavailable",
      reason: "network",
    });
    const outage = await remoteReadiness(ready.host.id);

    expect(outage).toMatchObject({
      readiness: "unavailable",
      readinessReason: "network",
      lastSeenAt: ready.host.lastSeenAt,
    });
    if (!outage) throw new Error("Peer outage was not recorded");
    const nextObservation = () => new Date(outage.updatedAt.getTime() + 31_000);
    await expect(
      ensureAdditionalExecutionHost(endpoint, { db, now: nextObservation }),
    ).resolves.toMatchObject({ status: "unavailable", reason: "network" });
    const refreshed = await remoteReadiness(ready.host.id);

    expect(refreshed?.updatedAt.getTime()).toBe(nextObservation().getTime());
    expect(refreshed?.lastSeenAt).toEqual(ready.host.lastSeenAt);
    remote = await startRealSupervisor(remote.options);
    const restored = await ensureAdditionalExecutionHost(
      { ...endpoint, url: remote.url },
      { db, now: nextObservation },
    );

    expect(restored).toMatchObject({ status: "registered", restarted: true });
    if (restored.status !== "registered")
      throw new Error("Peer did not re-register");
    expect(restored.host.id).toBe(ready.host.id);
    expect(restored.host.lastBootId).not.toBe(ready.host.lastBootId);
    expect(await remoteReadiness(ready.host.id)).toMatchObject({
      readiness: "ready",
      readinessReason: null,
    });
  } finally {
    vi.unstubAllEnvs();
    await remote.kill();
  }
}, 120_000);

it("refuses missing smoke evidence on the selected and retained remote supervisor", async () => {
  const hostKey = "registrar-remote-smoke";
  const remote = await startRealSupervisor({
    env: {
      MAISTER_EXECUTION_HOST_KEY: hostKey,
      MAISTER_WORKSPACE_DIRECTORIES: '{"qualification":"/tmp"}',
    },
  });

  try {
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
    vi.stubEnv(
      "MAISTER_SELECTED_EXECUTION_HOST_KEY",
      "registrar-default-smoke",
    );
    vi.stubEnv(
      "MAISTER_ADDITIONAL_EXECUTION_HOSTS",
      JSON.stringify([{ hostKey, url: remote.url, displayName: "Smoke peer" }]),
    );
    const registered = await ensureAdditionalExecutionHost(
      configuredAdditionalExecutionEndpoints()[0],
      { db },
    );
    if (registered.status !== "registered")
      throw new Error("Peer was not registered");
    const local = createFakeExecutionHost();
    const placement = await hostForSelection(db, registered.host.id);
    const diagnostics = transportForExecutionHost(
      placement,
      local.transport,
    ).diagnostics;
    const observed = await diagnostics();

    if (observed.kind !== "ready") throw new Error(observed.message);
    local.setDiagnostics({
      ...observed,
      diagnostics: {
        ...observed.diagnostics,
        adapters: observed.diagnostics.adapters.map((adapter) => ({
          ...adapter,
          smoke: {
            ...adapter.smoke,
            status: "ok",
            capabilityEnforcement: {
              ...adapter.smoke.capabilityEnforcement,
              status: "ok",
            },
            readOnlySession: {
              ...adapter.smoke.readOnlySession,
              status: "ok",
              staleReason: null,
            },
          },
        })),
      },
    });
    expect(placement.hostKey).toBe(hostKey);

    await expect(
      assertCapabilityGuardEvidence({
        agent: "claude",
        permissionPolicy: "default",
        checkDiagnostics: diagnostics,
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      message: expect.stringContaining("capabilityEnforcement smoke"),
    });

    const runId = await seedRun(testDatabase.db, {
      projectId,
      status: "Running",
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as unknown as Db, {
        runId,
        hostId: placement.id,
        reason: "launch",
      }),
    );

    const bound = await createExecutionHosts({
      db,
      transport: local.transport,
    }).forAssignment({ id: assignment.id });

    expect(bound.host.id).toBe(placement.id);
    await expect(
      bound.createSession({
        stepId: "agent",
        executor: { agent: "gemini", model: "gemini-test" },
        readOnlySession: true,
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      message: expect.stringContaining("read-only-session smoke"),
    });
    expect(local.callsOf("diagnostics")).toHaveLength(0);
  } finally {
    vi.unstubAllEnvs();
    await remote.kill();
  }
}, 120_000);

it("IT-SID-01: direct registration rejects /health -> /capabilities bootId mismatch and stores versioned capabilityEvidence", async () => {
  const realSup = await startRealSupervisor({
    env: { MAISTER_STRUCTURED_ASK_FILE_RUNNERS: "claude:claude-sonnet-4-6" },
  });
  let spoofBootId: string | null = null;
  const proxy = createServer(async (request, reply) => {
    const path = request.url ?? "/";
    const profile = request.headers[CAPABILITY_PROFILE_HEADER];
    const response = await fetch(realSup.url + path, {
      method: request.method ?? "GET",
      headers:
        typeof profile === "string"
          ? { [CAPABILITY_PROFILE_HEADER]: profile }
          : {},
    });
    const body = await response.json();
    if (path === "/capabilities" && spoofBootId !== null) {
      body.bootId = spoofBootId;
    }
    reply.writeHead(response.status, { "content-type": "application/json" });
    reply.end(JSON.stringify(body));
  });
  await new Promise<void>((resolve, reject) => {
    proxy.once("error", reject);
    proxy.listen(0, "127.0.0.1", resolve);
  });
  const addr = proxy.address();
  if (!addr || typeof addr === "string") throw new Error("proxy not listening");
  const restore = useRealSupervisorUrl(`http://127.0.0.1:${addr.port}`);
  try {
    resetRegistrarStateForTests();
    spoofBootId = "mismatched-boot-id-9999";
    const rejected = await ensureLocalExecutionHost({ db });
    expect(rejected.status).toBe("unavailable");
    if (rejected.status === "unavailable") {
      expect(rejected.reason).toBe("host_identity_mismatch");
    }

    resetRegistrarStateForTests();
    spoofBootId = null;
    const accepted = await ensureLocalExecutionHost({ db });
    expect(accepted.status).toBe("registered");
    if (accepted.status !== "registered") throw new Error("expected registered");
    expect(accepted.host.capabilities.workspaceFileRefV1).toBe(true);
    expect(accepted.host.capabilities.multiWindowUploadV2).toBe(true);
    expect(accepted.host.capabilities.structuredAskMediaVersion).toBe(2);
    expect(accepted.host.capabilities.structuredAskFileRunners).toEqual([
      "claude:claude-sonnet-4-6",
    ]);
    expect(accepted.host.capabilities.capabilityEvidence).toMatchObject({
      evidenceVersion: 1,
      sourceMode: "direct",
      bootId: accepted.host.lastBootId,
      storeId: expect.any(String),
    });
  } finally {
    restore();
    proxy.closeAllConnections();
    if (proxy.listening) {
      await new Promise<void>((resolve, reject) =>
        proxy.close((error) => (error ? reject(error) : resolve())),
      );
    }
    await realSup.kill();
  }
}, 60_000);

it("IT-SID-02: outbound WSS/HTTPS-only capability refresh works without applyProjectBinding, clears stale evidence on lifecycle transitions, and fences late replies", async () => {
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("MAISTER_PUBLIC_ORIGIN", origin);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);
  const instanceId = `inst_${randomUUID().replaceAll("-", "")}`;
  const hostKey = `eh_outbound_${randomUUID().slice(0, 12)}`;
  const storeId = `store_${randomUUID().slice(0, 12)}`;
  const adminId = randomUUID();
  const key1 = generateKeyPairSync("ed25519");
  const key1Pub = key1.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  const key2 = generateKeyPairSync("ed25519");
  const key2Pub = key2.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");
  const sessionKey = generateKeyPairSync("ed25519");
  const sessionKeyPub = sessionKey.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");

  let hostId = "";
  let credentialId = "";
  const gatewayId = `gw-${randomUUID()}`;
  const gateway = createExecutionHostWssGateway(db);

  const signProof = async (
    scope: {
      instanceId: string;
      hostId: string;
      credentialId: string;
      credentialGeneration: string;
    },
    privateKey: typeof key1.privateKey,
    action: "authenticate" | "beginRotation" | "confirmRotation",
    payloadWitness: string,
    fixedAttemptId?: string,
  ) => {
    const attemptId = fixedAttemptId ?? `att_${randomUUID().replaceAll("-", "")}`;
    const challenge = await issueEnrollmentChallenge(db, {
      instanceId: scope.instanceId,
      action,
      attemptId,
    });
    const sig = sign(
      null,
      machineCredentialProofBytes(scope, {
        instanceOrigin: origin,
        action,
        attemptId,
        challengeId: challenge.challengeId,
        nonce: challenge.nonce,
        payloadWitness,
      }),
      privateKey,
    ).toString("base64url");

    return { attemptId, challengeId: challenge.challengeId, signature: sig };
  };

  try {
    await db.transaction(async (tx) => {
      await tx.insert(fullSchema.users).values({
        id: adminId,
        email: `admin-${adminId.slice(0, 8)}@example.test`,
        name: "Admin",
        role: "admin",
        accountStatus: "active",
      });
      await tx.insert(fullSchema.executionHostInstances).values({
        id: "singleton",
        instanceId,
        origin,
      });
      const enrolled = await writeOutboundEnrollment(tx as never, {
        instanceId,
        hostKey,
        storeId,
        publicKey: key1Pub,
        ownerUserId: null,
        displayName: "Outbound Host",
        keyFingerprint: createHash("sha256").update(key1Pub).digest("hex"),
        now: new Date(),
      });
      hostId = enrolled.hostId;
      credentialId = enrolled.credentialId;
      // Inject stale direct capabilities to prove activation strips them.
      await declareStageDHostRegistryWriter(tx as never);
      await tx
        .update(fullSchema.executionHosts)
        .set({
          capabilities: {
            structuredAskMediaVersion: 2,
            structuredAskFileRunners: ["claude:stale-model"],
          },
        })
        .where(eq(fullSchema.executionHosts.id, hostId));
    });

    const scope1 = {
      instanceId,
      hostId,
      credentialId,
      credentialGeneration: "1",
    };

    // 1. Offer + activate HTTPS-only session with "capabilities" and WITHOUT "applyProjectBinding".
    const boot1 = `boot_${randomUUID().slice(0, 12)}`;
    const obs1 = `obs_${randomUUID().slice(0, 12)}`;
    const hello1 = {
      helloVersion: 1 as const,
      instanceId,
      hostKey,
      bootId: boot1,
      storeId,
      observationId: obs1,
      supportedWireVersions: [1],
      capabilities: ["health", "capabilities"],
      ownerSlots: 1,
      transportFallback: {
        reason: "upgrade_unavailable_observed" as const,
        observedStatus: 400,
      },
    };
    const offer1Proof = await signProof(
      scope1,
      key1.privateKey,
      "authenticate",
      helloOfferDigest("httpsPoll", hello1),
    );
    const offer1 = await prepareSessionOffer(db, scope1, {
      kind: "offer",
      mode: "httpsPoll",
      hello: hello1,
      ...offer1Proof,
    });
    if (offer1.status !== 200 || !("offerId" in offer1.body)) {
      throw new Error("expected offer1");
    }
    const activate1Witness = createHash("sha256")
      .update(
        canonicalCommandJson({
          kind: "activate",
          offerId: offer1.body.offerId,
          successorPublicKey: sessionKeyPub,
        }),
      )
      .digest("hex");
    const activate1Proof = await signProof(
      scope1,
      key1.privateKey,
      "authenticate",
      activate1Witness,
    );
    const active1 = await activateDeliverySession(db, scope1, {
      kind: "activate",
      offerId: offer1.body.offerId,
      successorPublicKey: sessionKeyPub,
      ...activate1Proof,
    });

    // Stale capabilities must be cleared on activation!
    const [afterActivate1] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));
    expect(afterActivate1?.capabilities.structuredAskMediaVersion).toBeUndefined();
    expect(afterActivate1?.capabilities.structuredAskFileRunners).toBeUndefined();

    // ActiveDeliveryLease must carry credentialGeneration, bootId, storeId, observationId.
    const lease1 = await readActiveDeliveryLease(db, hostId);
    expect(lease1).toMatchObject({
      hostId,
      sessionId: active1.sessionId,
      bootId: boot1,
      credentialGeneration: 1n,
      storeId,
      observationId: obs1,
    });
    expect(lease1?.effectiveOperations).toEqual(["health", "capabilities"]);
    expect(lease1?.effectiveOperations).not.toContain("applyProjectBinding");

    // Triggering HTTPS reconcile without applyProjectBinding MUST enqueue a "capabilities" read relay!
    await gateway.reconcileHttpsBindings(hostId, active1.sessionId);
    let queuedRelays: (typeof fullSchema.executionHostReadRelays.$inferSelect)[] = [];
    for (let i = 0; i < 30; i++) {
      queuedRelays = await db
        .select()
        .from(fullSchema.executionHostReadRelays)
        .where(eq(fullSchema.executionHostReadRelays.hostId, hostId));
      if (queuedRelays.some((r) => r.request.operation === "capabilities")) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    const capRelay = queuedRelays.find((r) => r.request.operation === "capabilities");
    expect(capRelay).toBeDefined();

    // Fulfill the queued capabilities relay as the HTTPS connector would.
    await db
      .update(fullSchema.executionHostReadRelays)
      .set({
        state: "done",
        result: {
          status: 200,
          body: {
            dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
            hostKey,
            bootId: boot1,
            storeId,
            eventStream: true,
            asyncPrompt: true,
            runtimeObjects: true,
            structuredAskMediaVersion: 2,
            structuredAskFileRunners: ["codex:gpt-5.4"],
            limits: EXECUTION_HOST_CAPABILITY_LIMITS,
          },
        },
      })
      .where(eq(fullSchema.executionHostReadRelays.id, capRelay!.id));

    let refreshed: typeof fullSchema.executionHosts.$inferSelect | undefined;
    for (let i = 0; i < 40; i++) {
      [refreshed] = await db
        .select()
        .from(fullSchema.executionHosts)
        .where(eq(fullSchema.executionHosts.id, hostId));
      if (refreshed?.capabilities.structuredAskMediaVersion === 2) break;
      await new Promise((r) => setTimeout(r, 25));
    }
    expect(refreshed?.capabilities.structuredAskMediaVersion).toBe(2);
    expect(refreshed?.capabilities.structuredAskFileRunners).toEqual([
      "codex:gpt-5.4",
    ]);
    expect(refreshed?.capabilities.capabilityEvidence).toMatchObject({
      evidenceVersion: 1,
      sourceMode: "outbound",
      bootId: boot1,
      storeId,
      observationId: obs1,
      deliveryGeneration: active1.generation,
      credentialGeneration: "1",
      sessionId: active1.sessionId,
      mode: "httpsPoll",
      effectiveProfileDigest: expect.any(String),
    });

    // 1b. Downgrade (omitting structuredAsk) clears structuredAsk while preserving dataPlane, then re-upgrade restores it.
    const downgraded = await applyOutboundCapabilityRefresh(db, lease1!, {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      hostKey,
      bootId: boot1,
      storeId,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    });
    expect(downgraded.applied).toBe(true);
    const [afterDowngrade] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));
    expect(afterDowngrade?.capabilities.structuredAskMediaVersion).toBeUndefined();
    expect(afterDowngrade?.capabilities.structuredAskFileRunners).toBeUndefined();
    expect(afterDowngrade?.capabilities.dataPlane).toBeDefined();

    const reupgraded = await applyOutboundCapabilityRefresh(db, lease1!, {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      hostKey,
      bootId: boot1,
      storeId,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["gemini:gemini-2.5-pro"],
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    });
    expect(reupgraded.applied).toBe(true);

    // 2. Credential rotation MUST clear stale capability evidence and fence the lease.
    const beginProof = await signProof(
      scope1,
      key1.privateKey,
      "beginRotation",
      key2Pub,
    );
    const pendingRot = await rotateCredential(db, scope1, {
      kind: "begin",
      successorPublicKey: key2Pub,
      ...beginProof,
    });
    if (pendingRot.kind !== "pending") throw new Error("expected pending rotation");
    const scope2 = {
      instanceId,
      hostId,
      credentialId: pendingRot.credentialId,
      credentialGeneration: pendingRot.credentialGeneration,
    };
    const confirmProof = await signProof(
      scope2,
      key2.privateKey,
      "confirmRotation",
      "",
      pendingRot.attemptId,
    );
    await rotateCredential(db, scope2, {
      kind: "confirm",
      attemptId: pendingRot.attemptId,
      challengeId: confirmProof.challengeId,
      signature: confirmProof.signature,
    });
    const [afterRotate] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));
    expect(afterRotate?.capabilities.structuredAskMediaVersion).toBeUndefined();
    expect(afterRotate?.capabilities.structuredAskFileRunners).toBeUndefined();
    expect(afterRotate?.capabilities.capabilityEvidence).toBeUndefined();

    // 3. Activate WSS session under credential gen 2, refresh, verify late lease1 reply is dropped (CAS fence), then disconnect + revoke.
    const boot2 = `boot_${randomUUID().slice(0, 12)}`;
    const obs2 = `obs_${randomUUID().slice(0, 12)}`;
    const hello2 = {
      helloVersion: 1 as const,
      instanceId,
      hostKey,
      bootId: boot2,
      storeId,
      observationId: obs2,
      supportedWireVersions: [1],
      capabilities: ["health", "capabilities"],
      ownerSlots: 1,
    };
    const offer2Proof = await signProof(
      scope2,
      key2.privateKey,
      "authenticate",
      helloOfferDigest("wss", hello2),
    );
    const offer2 = await prepareSessionOffer(db, scope2, {
      kind: "offer",
      mode: "wss",
      hello: hello2,
      ...offer2Proof,
    });
    if (offer2.status !== 200 || !("offerId" in offer2.body)) {
      throw new Error("expected offer2");
    }
    const attachment = await attachWssOffer(db, offer2.body.offerId, gatewayId);
    const activate2Witness = createHash("sha256")
      .update(
        canonicalCommandJson({
          kind: "activate",
          offerId: offer2.body.offerId,
          successorPublicKey: sessionKeyPub,
          attachmentId: attachment.attachmentId,
        }),
      )
      .digest("hex");
    const activate2Proof = await signProof(
      scope2,
      key2.privateKey,
      "authenticate",
      activate2Witness,
    );
    await activateDeliverySession(db, scope2, {
      kind: "activate",
      offerId: offer2.body.offerId,
      attachmentId: attachment.attachmentId,
      successorPublicKey: sessionKeyPub,
      ...activate2Proof,
    });
    const lease2 = await readActiveDeliveryLease(db, hostId);
    expect(lease2?.mode).toBe("wss");
    expect(lease2?.credentialGeneration).toBe(2n);

    // Delayed stale reply from lease1 MUST be dropped!
    const staleAttempt = await applyOutboundCapabilityRefresh(db, lease1!, {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      hostKey,
      bootId: boot1,
      storeId,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:stale-late-reply"],
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    });
    expect(staleAttempt).toEqual({ applied: false, reason: "stale_authority" });

    // Fresh WSS lease2 reply commits cleanly.
    const freshWss = await applyOutboundCapabilityRefresh(db, lease2!, {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      hostKey,
      bootId: boot2,
      storeId,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    });
    expect(freshWss.applied).toBe(true);

    // Disconnect closes lease so late reply is fenced.
    await closeWssAttachment(db, attachment);
    expect(await readActiveDeliveryLease(db, hostId)).toBeUndefined();
    const afterDisconnect = await applyOutboundCapabilityRefresh(db, lease2!, {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      hostKey,
      bootId: boot2,
      storeId,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:after-disconnect"],
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    });
    expect(afterDisconnect).toEqual({ applied: false, reason: "lease_inactive" });

    // Revoke clears stored capability evidence.
    const [enrollment] = await db
      .select()
      .from(fullSchema.executionHostEnrollments)
      .where(eq(fullSchema.executionHostEnrollments.hostId, hostId));
    await revokeHostCredential(db, adminId, hostId, enrollment!.revision);
    const [afterRevoke] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));
    expect(afterRevoke?.capabilities.structuredAskMediaVersion).toBeUndefined();
    expect(afterRevoke?.capabilities.structuredAskFileRunners).toBeUndefined();
    expect(afterRevoke?.capabilities.capabilityEvidence).toBeUndefined();
  } finally {
    await gateway.shutdown();
    vi.unstubAllEnvs();
  }
}, 60_000);

it("IT-RPC-04 IT-SID-04: placement filters Flow v2 AI vs CLI/check form consumers, gates >8 MiB uploads, and rejects competing downgrade under lock", async () => {
  const origin = "https://maister.example.test";
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("MAISTER_PUBLIC_ORIGIN", origin);
  const instanceId = `inst_${randomUUID().replaceAll("-", "")}`;
  const runnerId = `runner-${randomUUID().slice(0, 8)}`;
  const runnerRow = testPlatformRunnerRow(runnerId, "claude");
  const unqualRunnerId = `runner-${randomUUID().slice(0, 8)}`;
  const unqualRunnerRow = testPlatformRunnerRow(unqualRunnerId, "codex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const baseOps = [
    ...executionHostWssOperations.filter((operation) => operation !== "getWorkspaceLog" && operation !== "sendWorkspaceGitCommand"),
    PROJECT_RUNNER_CHECK_CAPABILITY,
    facadeHttpsProbeCapability,
    PROTECTED_WORKSPACE_INPUTS,
    WORKSPACE_ANSWER_FILES,
  ];
  const qualOps = [...baseOps, "getWorkspaceLog", MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY];
  const baseProfileDigest = executionProfileDigest({
    generation: 1n,
    mode: "wss",
    effectiveOperations: baseOps,
  });
  const qualProfileDigest = executionProfileDigest({
    generation: 1n,
    mode: "wss",
    effectiveOperations: qualOps,
  });

  const projId = await seedProject(testDatabase.db);
  const hostUnqualId = randomUUID();
  const hostQualId = randomUUID();
  const cliFlowRevId = randomUUID();
  const aiFlowRevId = randomUUID();
  const multiSessionFlowRevId = randomUUID();
  const rewindFlowRevId = randomUUID();
  const sessionUnqualId = randomUUID();
  const sessionQualId = randomUUID();

  try {
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await declareStageDPlacementWriter(tx as never);
      const [insertedRunner] = await tx
        .insert(fullSchema.platformAcpRunners)
        .values(runnerRow)
        .returning();
      const [insertedUnqualRunner] = await tx
        .insert(fullSchema.platformAcpRunners)
        .values(unqualRunnerRow)
        .returning();
      const revision = projectRunnerRevision(insertedRunner!);
      const unqualRevision = projectRunnerRevision(insertedUnqualRunner!);
      const approverId = randomUUID();
      await tx.insert(fullSchema.users).values({
        id: approverId,
        email: `approver-${approverId.slice(0, 8)}@example.test`,
        name: "Approver",
        role: "admin",
        accountStatus: "active",
      });
      const [boundProject] = await tx
        .update(fullSchema.projects)
        .set({
          repoUrl: "https://git.example.test/team/repo.git",
          mainBranch: "main",
        })
        .where(eq(fullSchema.projects.id, projId))
        .returning();
      const sourceInfo = projectSource(boundProject!);
      await tx
        .insert(fullSchema.executionHostInstances)
        .values({ id: "singleton", instanceId, origin })
        .onConflictDoNothing();

      await tx.insert(fullSchema.flowRevisions).values([
        {
          id: rewindFlowRevId,
          flowRefId: "rewind-graph",
          source: "local", versionLabel: "1.0.0", resolvedRevision: "d".repeat(40),
          manifestDigest: "d".repeat(64), schemaVersion: 1, installedPath: "/tmp/rewind-graph",
          packageStatus: "Installed", setupStatus: "not_required",
          manifest: {
          schemaVersion: 1, name: "Pinned rewind", compat: { engine_min: "3.17.0" },
          entry: "implement",
          nodes: [{
            id: "implement", type: "ai_coding", action: { prompt: "implement" },
            retry_policy: { attempts: 2, on_errors: ["SPAWN"], workspace: "rewind-to-node-checkpoint" },
            transitions: { success: "done" },
          }],
        },
        },
        {
          id: cliFlowRevId,
          flowRefId: "cli-form-v2",
          source: "local",
          versionLabel: "1.0.0",
          resolvedRevision: "a".repeat(40),
          manifestDigest: "a".repeat(64),
          schemaVersion: 1,
          installedPath: "/tmp/cli-form-v2",
          packageStatus: "Installed",
          setupStatus: "not_required",
          manifest: {
            schemaVersion: 1,
            name: "cli-form-v2",
            compat: { engine_min: "3.17.0" },
            entry: "intake",
            nodes: [
              {
                id: "intake",
                type: "form",
                settings: { form_schema: "./intake.json" },
                transitions: { success: "run_cli" },
              },
              {
                id: "run_cli",
                type: "cli",
                input: {
                  form_answers: [
                    { form: "intake", field: "file1", as: "ASSET" },
                  ],
                },
                action: { command: "echo ok" },
                transitions: { success: "done" },
              },
            ],
          },
        },
        {
          id: aiFlowRevId,
          flowRefId: "ai-form-v2",
          source: "local",
          versionLabel: "1.0.0",
          resolvedRevision: "b".repeat(40),
          manifestDigest: "b".repeat(64),
          schemaVersion: 1,
          installedPath: "/tmp/ai-form-v2",
          packageStatus: "Installed",
          setupStatus: "not_required",
          manifest: {
            schemaVersion: 1,
            name: "ai-form-v2",
            compat: { engine_min: "3.17.0" },
            entry: "intake",
            nodes: [
              {
                id: "intake",
                type: "form",
                settings: { form_schema: "./intake.json" },
                transitions: { success: "review_ai" },
              },
              {
                id: "review_ai",
                type: "ai_coding",
                input: {
                  form_answers: [
                    { form: "intake", field: "file1", as: "ASSET" },
                  ],
                },
                action: { prompt: "Inspect asset" },
                transitions: { success: "done" },
              },
            ],
          },
        },
        {
          id: multiSessionFlowRevId,
          flowRefId: "multi-session-ai-form-v2",
          source: "local",
          versionLabel: "1.0.0",
          resolvedRevision: "c".repeat(40),
          manifestDigest: "c".repeat(64),
          schemaVersion: 1,
          installedPath: "/tmp/multi-session-ai-form-v2",
          packageStatus: "Installed",
          setupStatus: "not_required",
          manifest: {
            schemaVersion: 1,
            name: "multi-session-ai-form-v2",
            compat: { engine_min: "3.17.0" },
            entry: "plan",
            nodes: [
              {
                id: "plan",
                type: "ai_coding",
                action: { prompt: "Outline the review" },
                transitions: { success: "intake" },
              },
              {
                id: "intake",
                type: "form",
                settings: { form_schema: "./intake.json" },
                transitions: { success: "review_ai" },
              },
              {
                id: "review_ai",
                type: "ai_coding",
                session: "reviewer",
                input: {
                  form_answers: [
                    { form: "intake", field: "file1", as: "ASSET" },
                  ],
                },
                action: { prompt: "Inspect asset" },
                transitions: { success: "done" },
              },
            ],
          },
        },
      ]);

      const seedOutboundHost = async (
        id: string,
        sessionId: string,
        qualified: boolean,
      ) => {
        const hostOps = qualified ? qualOps : baseOps;
        const hostProfileDigest = qualified
          ? qualProfileDigest
          : baseProfileDigest;
        const bootId = `boot_${id.slice(0, 8)}`;
        const storeId = `store_${id.slice(0, 8)}`;
        const obsId = `obs_${id.slice(0, 8)}`;
        const pubKey = generateKeyPairSync("ed25519")
          .publicKey.export({ type: "spki", format: "der" })
          .toString("base64url");
        await tx.insert(fullSchema.executionHosts).values({
          id,
          hostKey: `eh_${id.slice(0, 12)}`,
          kind: "outbound",
          displayName: qualified ? "Qualified Host" : "Unqualified Host",
          transport: { kind: "outbound" },
          readiness: "ready",
          lastBootId: bootId,
          lastSeenAt: now,
          capabilities: {
            dataPlane: {
              version: EXECUTION_HOST_DATA_PLANE_VERSION,
              eventStream: true,
              asyncPrompt: true,
              runtimeObjects: true,
              limits: EXECUTION_HOST_CAPABILITY_LIMITS,
            },
            ...(qualified
              ? {
                  structuredAskMediaVersion: 2,
                  structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
                  multiWindowUploadV2: true,
                }
              : {}),
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "outbound",
              bootId,
              storeId,
              observationId: obsId,
              deliveryGeneration: "1",
              credentialGeneration: "1",
              sessionId,
              mode: "wss",
              effectiveProfileDigest: hostProfileDigest,
              observedAt: now.toISOString(),
            },
          },
        });
        await tx.insert(fullSchema.executionHostEnrollments).values({
          hostId: id,
          instanceId,
          storeId,
          enrolledAt: now,
        });
        await tx.insert(fullSchema.executionHostCredentials).values({
          id: randomUUID(),
          hostId: id,
          generation: 1n,
          publicKey: pubKey,
          keyFingerprint: createHash("sha256").update(pubKey).digest("hex"),
          state: "active",
          createdAt: now,
        });
        await tx.insert(fullSchema.executionHostObservations).values({
          hostId: id,
          observationId: obsId,
          observedAt: now,
          bootId,
          ownerSlots: 4,
          descriptor: {
            source: "enrolled",
            supportedWireVersions: [1],
            capabilities: hostOps,
          },
        });
        await tx.insert(fullSchema.executionHostDelivery).values({
          hostId: id,
          generation: 1n,
          credentialGeneration: 1n,
          sessionId,
          bootId,
          gatewayId: `gw_${id.slice(0, 8)}`,
          mode: "wss",
          wireVersion: 1,
          effectiveOperations: hostOps,
          attemptId: `att_${id.slice(0, 8)}`,
          attemptDigest: "a".repeat(64),
          successorPublicKey: pubKey,
          attachmentId: randomUUID(),
          lastContactAt: now,
          expiresAt,
        });
        await tx.insert(fullSchema.executionHostProjectGrants).values({
          hostId: id,
          projectId: projId,
          revision: 1n,
          approvedByUserId: approverId,
          approvedAt: now,
          repositoryId: sourceInfo.repositoryId,
          sourceRevision: sourceInfo.sourceRevision,
          bindingDigest: bindingDigest(boundProject!, id, null),
          appliedAt: now,
          bindingAckGeneration: 1n,
          bindingAckAction: "install",
        });
        await tx.insert(fullSchema.executionHostProjectReadiness).values([
          {
            hostId: id,
            projectId: projId,
            grantRevision: 1n,
            runnerId,
            runnerRevision: revision,
            runnerSmokeProfileDigest: projectRunnerSmokeDigest(insertedRunner),
            observationId: obsId,
            effectiveProfileDigest: hostProfileDigest,
            reason: null,
            checkedAt: now,
            expiresAt,
          },
          {
            hostId: id,
            projectId: projId,
            grantRevision: 1n,
            runnerId: unqualRunnerId,
            runnerRevision: unqualRevision,
            runnerSmokeProfileDigest: projectRunnerSmokeDigest(insertedUnqualRunner),
            observationId: obsId,
            effectiveProfileDigest: hostProfileDigest,
            reason: null,
            checkedAt: now,
            expiresAt,
          },
        ]);
      };

      await seedOutboundHost(hostUnqualId, sessionUnqualId, false);
      await seedOutboundHost(hostQualId, sessionQualId, true);
    });

    const defaultSession = [{ sessionName: "default", runnerId }];
    const aiFlow = flowPlacement(aiFlowRevId, defaultSession);
    const checkpoint = await enrolledLaunchRunnerPreview(
      db,
      projId,
      hostQualId,
      [runnerId],
      flowPlacement(rewindFlowRevId, defaultSession),
    );
    expect
      .soft(checkpoint?.readiness)
      .toBe("host_transport_operations_unavailable");
    const missingRole = await enrolledLaunchRunnerPreview(
      db,
      projId,
      hostQualId,
      [runnerId, unqualRunnerId],
      flowPlacement(multiSessionFlowRevId, defaultSession),
    );
    expect.soft(missingRole?.readiness).not.toBe("ready");

    // 1. CLI/check-only Flow v2 form MUST succeed on hostUnqualId (no MAISTER_STRUCTURED_ASK_FILE_RUNNERS needed!).
    const cliCandidate = await selectInteractiveProjectHost(
      db,
      projId,
      [runnerId],
      { kind: "pinned", executionHostId: hostUnqualId },
      flowPlacement(cliFlowRevId, defaultSession),
    );
    expect(cliCandidate.hostId).toBe(hostUnqualId);
    const baseLease = await readActiveDeliveryLease(db, hostUnqualId);
    const [baseHost] = await db.select().from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostUnqualId));
    if (!baseLease || !baseHost) throw new Error("Missing CLI fixture owner");
    const withoutFiles = baseOps.filter((name) => name !== WORKSPACE_ANSWER_FILES);
    await expect(evaluateOperationDemand(db, baseHost, { ...baseLease, effectiveOperations: withoutFiles }, {
      projectId: projId, runnerIds: [runnerId], flowRevisionId: cliFlowRevId,
    })).resolves.toMatchObject({ reason: "host_transport_operations_unavailable", missing: WORKSPACE_ANSWER_FILES });

    // 2. AI Flow v2 form pinned to hostUnqualId MUST be refused!
    await expect(
      selectInteractiveProjectHost(
        db,
        projId,
        [runnerId],
        { kind: "pinned", executionHostId: hostUnqualId },
        aiFlow,
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "structured_ask_version_unavailable" },
    });

    // 3. AI Flow v2 form with anyEligible MUST skip hostUnqualId and pick hostQualId!
    const aiCandidate = await selectInteractiveProjectHost(
      db,
      projId,
      [runnerId],
      { kind: "anyEligible" },
      aiFlow,
    );
    expect(aiCandidate.hostId).toBe(hostQualId);

    // 3b. >8 MiB upload demand is refused on hostUnqualId (no multiWindowUploadV2) and accepted on hostQualId!
    await expect(
      selectInteractiveProjectHost(
        db,
        projId,
        [runnerId],
        { kind: "pinned", executionHostId: hostUnqualId },
        { readOnlyCheckout: false, maxUploadBytes: 8 * 1024 * 1024 + 1 },
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "multi_window_upload_unsupported" },
    });
    const largeUploadCandidate = await selectInteractiveProjectHost(
      db,
      projId,
      [runnerId],
      { kind: "pinned", executionHostId: hostQualId },
      { readOnlyCheckout: false, maxUploadBytes: 8 * 1024 * 1024 + 1 },
    );
    expect(largeUploadCandidate.hostId).toBe(hostQualId);

    const [projRow] = await db
      .select()
      .from(fullSchema.projects)
      .where(eq(fullSchema.projects.id, projId));
    const policy = { kind: "pinned", executionHostId: hostQualId } as const;
    const eligible = flowPlacement(multiSessionFlowRevId, [
      { sessionName: "default", runnerId: unqualRunnerId },
      { sessionName: "reviewer", runnerId },
    ]);
    const runnerIds = [unqualRunnerId, runnerId];
    await expect(
      enrolledLaunchRunnerPreview(db, projId, hostQualId, runnerIds, eligible),
    ).resolves.toMatchObject({ readiness: "ready" });
    const candidate = await selectInteractiveProjectHost(
      db,
      projId,
      runnerIds,
      policy,
      eligible,
    );
    const admit = (flow: ReturnType<typeof flowPlacement>) =>
      db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await assertInteractiveProjectPlacement(
          tx,
          projRow!,
          runnerIds,
          candidate,
          policy,
          flow,
        );
      });
    await expect(admit(eligible)).resolves.toBeUndefined();

    // A missing recipient must also fail closed when the primary is qualified.
    for (const reviewer of [unqualRunnerId, null]) {
      const ineligible = flowPlacement(multiSessionFlowRevId, [
        { sessionName: "default", runnerId },
        { sessionName: "reviewer", runnerId: reviewer },
      ]);
      const refusal = {
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "structured_ask_version_unavailable" },
      };
      await expect(
        enrolledLaunchRunnerPreview(
          db,
          projId,
          hostQualId,
          [runnerId, unqualRunnerId],
          ineligible,
        ),
      ).resolves.toMatchObject({
        readiness: "host_transport_operations_unavailable",
      });
      await expect(
        selectInteractiveProjectHost(
          db,
          projId,
          [runnerId, unqualRunnerId],
          policy,
          ineligible,
        ),
      ).rejects.toMatchObject(refusal);
      await expect(admit(ineligible)).rejects.toMatchObject(refusal);
    }

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.update(fullSchema.executionHostProjectReadiness).set({ runnerSmokeProfileDigest: "f".repeat(64) })
        .where(eq(fullSchema.executionHostProjectReadiness.hostId, hostQualId));
    });
    expect
      .soft(
        await enrolledLaunchRunnerPreview(
          db,
          projId,
          hostQualId,
          [runnerId],
          aiFlow,
        ),
      )
      .toMatchObject({ readiness: "probe_pending" });

    // A Run without a task reservation must also recheck its pinned Flow before the first delivery.
    const runId = await seedRun(testDatabase.db, { projectId: projId, runKind: "flow", status: "Pending" });
    await db.update(fullSchema.runs).set({ flowRevisionId: rewindFlowRevId }).where(eq(fullSchema.runs.id, runId));
    await expect(db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await assertProjectLaunchFirstEffect(tx, runId, hostQualId);
    })).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE", details: { operation: "sendWorkspaceGitCommand" },
    });

    // 4. Competing refresh downgrade before locked admission MUST refuse admission!
    const qualLease = await readActiveDeliveryLease(db, hostQualId);
    expect(qualLease).toBeDefined();
    const [qualifiedHost] = await db
      .select({ hostKey: fullSchema.executionHosts.hostKey })
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostQualId));
    const downgrade = await applyOutboundCapabilityRefresh(db, qualLease!, {
      hostKey: qualifiedHost.hostKey,
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      bootId: qualLease!.bootId,
      storeId: qualLease!.storeId,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    });
    expect(downgrade.applied).toBe(true);
    await expect(
      db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await assertInteractiveProjectPlacement(
          tx as unknown as Db,
          projRow!,
          [runnerId],
          aiCandidate,
          { kind: "anyEligible" },
          aiFlow,
        );
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "structured_ask_version_unavailable" },
    });
  } finally {
    vi.unstubAllEnvs();
  }
}, 60_000);
