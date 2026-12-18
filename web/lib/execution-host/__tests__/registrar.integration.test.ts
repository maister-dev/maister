// ADR-166 T3.2 — local host registrar + resolver (G1–G8) against a REAL
// supervisor child (identity minted into its own state store), plus fake
// transports where a scenario needs a scripted identity.

import type { Db } from "@/lib/execution-host/db";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomUUID, sign } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

import { and, asc, eq } from "drizzle-orm";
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
  CAPABILITY_PROFILE_V2,
  EXECUTION_HOST_KEY_HEADER,
} from "../../../../runtime/execution-host-address";
import { machineCredentialProofBytes } from "../../../../runtime/execution-host-enrollment";
import { helloOfferDigest } from "../../../../runtime/execution-host-hello";
import { deliveryHandoverProofBytes } from "../../../../runtime/execution-host-http-proof";
import {
  EXECUTION_HOST_CAPABILITY_LIMITS,
  EXECUTION_HOST_DATA_PLANE_VERSION,
} from "../../../../runtime/structured-ask-capability";
import { MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY } from "../../../../runtime/object-transfer-windows";
import {
  executionHostWssOperations,
  PROTECTED_WORKSPACE_INPUTS,
} from "../../../../runtime/execution-host-control";
import { WORKSPACE_ANSWER_FILES } from "../../../../runtime/execution-host-profile";
import { PROJECT_RUNNER_CHECK_CAPABILITY } from "../../../../runtime/execution-host-runner-check";
import { facadeHttpsProbeCapability } from "../../../../runtime/execution-host-facade-probe";

import * as fullSchema from "@/lib/db/schema";
import {
  declareStageDHostRegistryWriter,
  declareStageDPlacementWriter,
} from "@/lib/db/stage-d-writer-capability";
import { isMaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";
import {
  mintAssignment,
  releaseAssignmentForRun,
} from "@/lib/execution-host/assignments";
import { listCommandsForRun } from "@/lib/execution-host/commands";
import {
  applyOutboundCapabilityRefresh,
  createOutboundCapabilityRefresher,
  needsOutboundCapabilityRefresh,
} from "@/lib/execution-host/capability-refresh";
import {
  assertInteractiveProjectPlacement,
  assertProjectLaunchFirstEffect,
  enrolledLaunchRunnerPreview,
  flowPlacement,
  selectInteractiveProjectHost,
} from "@/lib/execution-host/project-placement";
import {
  bindingDigest,
  projectSource,
} from "@/lib/execution-host/project-bindings";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { projectRunnerSmokeDigest } from "@/lib/execution-host/project-readiness-predicate";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { testPlatformRunnerRow } from "@/lib/__tests__/runner-fixtures";
import { takeSchedulerLock } from "@/lib/scheduler";
import { evaluateOperationDemand } from "@/lib/execution-host/operation-demand";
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
    const priorStoreId =
      typeof (
        row.capabilities?.capabilityEvidence as
          { storeId?: unknown } | undefined
      )?.storeId === "string"
        ? (row.capabilities.capabilityEvidence as { storeId: string }).storeId
        : undefined;
    // The same key with a NEW boot id: the registrar takes the `restart` branch.
    const fake = createFakeExecutionHost({
      hostKey: row.hostKey,
      storeId: priorStoreId,
    });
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
    const ready = await ensureAdditionalExecutionHost(endpoint, {
      db,
      transport,
    });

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
    if (accepted.status !== "registered")
      throw new Error("expected registered");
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
  const singleton = await ensureSingletonInstance(origin);
  const instanceId = singleton.instanceId;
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
    const attemptId =
      fixedAttemptId ?? `att_${randomUUID().replaceAll("-", "")}`;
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
    const singleton = await ensureSingletonInstance(origin);
    const activeInstanceId = singleton.instanceId;

    await db.transaction(async (tx) => {
      await tx.insert(fullSchema.users).values({
        id: adminId,
        email: `admin-${adminId.slice(0, 8)}@example.test`,
        name: "Admin",
        role: "admin",
        accountStatus: "active",
      });
      const enrolled = await writeOutboundEnrollment(tx as never, {
        instanceId: activeInstanceId,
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

    expect(
      afterActivate1?.capabilities.structuredAskMediaVersion,
    ).toBeUndefined();
    expect(
      afterActivate1?.capabilities.structuredAskFileRunners,
    ).toBeUndefined();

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
    let capRelay:
      typeof fullSchema.executionHostReadRelays.$inferSelect | undefined;

    await expect
      .poll(
        async () => {
          const queuedRelays = await db
            .select()
            .from(fullSchema.executionHostReadRelays)
            .where(eq(fullSchema.executionHostReadRelays.hostId, hostId));

          capRelay = queuedRelays.find(
            (r) => r.request.operation === "capabilities",
          );

          return Boolean(capRelay);
        },
        { timeout: 5_000 },
      )
      .toBe(true);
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

    await expect
      .poll(
        async () => {
          [refreshed] = await db
            .select()
            .from(fullSchema.executionHosts)
            .where(eq(fullSchema.executionHosts.id, hostId));

          return refreshed?.capabilities.structuredAskMediaVersion;
        },
        { timeout: 5_000 },
      )
      .toBe(2);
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

    expect(
      afterDowngrade?.capabilities.structuredAskMediaVersion,
    ).toBeUndefined();
    expect(
      afterDowngrade?.capabilities.structuredAskFileRunners,
    ).toBeUndefined();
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

    if (pendingRot.kind !== "pending")
      throw new Error("expected pending rotation");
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

    expect(afterDisconnect).toEqual({
      applied: false,
      reason: "lease_inactive",
    });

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

it("IT-RPC-04 IT-SID-03: placement filters Flow v2 AI vs CLI/check form consumers, gates >8 MiB uploads, and rejects competing downgrade under lock", async () => {
  const origin = "https://maister.example.test";

  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("MAISTER_PUBLIC_ORIGIN", origin);
  const singleton = await ensureSingletonInstance(origin);
  const instanceId = singleton.instanceId;
  const runnerId = `runner-${randomUUID().slice(0, 8)}`;
  const runnerRow = testPlatformRunnerRow(runnerId, "claude");
  const unqualRunnerId = `runner-${randomUUID().slice(0, 8)}`;
  const unqualRunnerRow = testPlatformRunnerRow(unqualRunnerId, "codex");
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const baseOps = [
    ...executionHostWssOperations.filter(
      (operation) =>
        operation !== "getWorkspaceLog" &&
        operation !== "sendWorkspaceGitCommand",
    ),
    PROJECT_RUNNER_CHECK_CAPABILITY,
    facadeHttpsProbeCapability,
    PROTECTED_WORKSPACE_INPUTS,
    WORKSPACE_ANSWER_FILES,
  ];
  const qualOps = [
    ...baseOps,
    "getWorkspaceLog",
    MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  ];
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

      await tx.insert(fullSchema.flowRevisions).values([
        {
          id: rewindFlowRevId,
          flowRefId: "rewind-graph",
          source: "local",
          versionLabel: "1.0.0",
          resolvedRevision: "d".repeat(40),
          manifestDigest: "d".repeat(64),
          schemaVersion: 1,
          installedPath: "/tmp/rewind-graph",
          packageStatus: "Installed",
          setupStatus: "not_required",
          manifest: {
            schemaVersion: 1,
            name: "Pinned rewind",
            compat: { engine_min: "3.17.0" },
            entry: "implement",
            nodes: [
              {
                id: "implement",
                type: "ai_coding",
                action: { prompt: "implement" },
                retry_policy: {
                  attempts: 2,
                  on_errors: ["SPAWN"],
                  workspace: "rewind-to-node-checkpoint",
                },
                transitions: { success: "done" },
              },
            ],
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
            runnerSmokeProfileDigest:
              projectRunnerSmokeDigest(insertedUnqualRunner),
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

    expect(checkpoint?.readiness).toBe("host_transport_operations_unavailable");
    const missingRole = await enrolledLaunchRunnerPreview(
      db,
      projId,
      hostQualId,
      [runnerId, unqualRunnerId],
      flowPlacement(multiSessionFlowRevId, defaultSession),
    );

    expect(missingRole?.readiness).toBe(
      "host_transport_operations_unavailable",
    );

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
    const [baseHost] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostUnqualId));

    if (!baseLease || !baseHost) throw new Error("Missing CLI fixture owner");
    const withoutFiles = baseOps.filter(
      (name) => name !== WORKSPACE_ANSWER_FILES,
    );

    await expect(
      evaluateOperationDemand(
        db,
        baseHost,
        { ...baseLease, effectiveOperations: withoutFiles },
        {
          projectId: projId,
          runnerIds: [runnerId],
          flowRevisionId: cliFlowRevId,
        },
      ),
    ).resolves.toMatchObject({
      reason: "host_transport_operations_unavailable",
      missing: WORKSPACE_ANSWER_FILES,
    });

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

    const [savedReadiness] = await db
      .select({
        smoke:
          fullSchema.executionHostProjectReadiness.runnerSmokeProfileDigest,
      })
      .from(fullSchema.executionHostProjectReadiness)
      .where(
        and(
          eq(fullSchema.executionHostProjectReadiness.hostId, hostQualId),
          eq(fullSchema.executionHostProjectReadiness.runnerId, runnerId),
        ),
      )
      .limit(1);

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(fullSchema.executionHostProjectReadiness)
        .set({ runnerSmokeProfileDigest: "f".repeat(64) })
        .where(
          and(
            eq(fullSchema.executionHostProjectReadiness.hostId, hostQualId),
            eq(fullSchema.executionHostProjectReadiness.runnerId, runnerId),
          ),
        );
    });
    expect(
      await enrolledLaunchRunnerPreview(
        db,
        projId,
        hostQualId,
        [runnerId],
        aiFlow,
      ),
    ).toMatchObject({ readiness: "probe_pending" });
    // Restore clean smoke digest so Step 4 isolates the competing downgrade as the sole refusal cause.
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx
        .update(fullSchema.executionHostProjectReadiness)
        .set({ runnerSmokeProfileDigest: savedReadiness?.smoke ?? null })
        .where(
          and(
            eq(fullSchema.executionHostProjectReadiness.hostId, hostQualId),
            eq(fullSchema.executionHostProjectReadiness.runnerId, runnerId),
          ),
        );
    });

    // A Run without a task reservation must also recheck its pinned Flow before the first delivery.
    const runId = await seedRun(testDatabase.db, {
      projectId: projId,
      runKind: "flow",
      status: "Pending",
    });

    await db
      .update(fullSchema.runs)
      .set({ flowRevisionId: rewindFlowRevId })
      .where(eq(fullSchema.runs.id, runId));
    await expect(
      db.transaction(async (tx) => {
        await takeSchedulerLock(tx);
        await assertProjectLaunchFirstEffect(tx, runId, hostQualId);
      }),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { operation: "sendWorkspaceGitCommand" },
    });

    // Positive admission check immediately prior to competing downgrade in Step 4.
    await db.transaction(async (tx) => {
      await takeSchedulerLock(tx);
      await assertInteractiveProjectPlacement(
        tx as unknown as Db,
        projRow!,
        [runnerId],
        aiCandidate,
        { kind: "anyEligible" },
        aiFlow,
      );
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
    // RPC-04: mintAssignment re-entry also refuses retained demand after downgrade.
    const reEntryRunId = await seedRun(testDatabase.db, {
      projectId: projId,
      runKind: "flow",
      status: "Pending",
    });

    await db
      .update(fullSchema.runs)
      .set({ flowRevisionId: aiFlowRevId })
      .where(eq(fullSchema.runs.id, reEntryRunId));
    await db.insert(fullSchema.runSessions).values({
      id: randomUUID(),
      runId: reEntryRunId,
      sessionName: "default",
      runnerId,
    });
    const priorReEntryAssignmentId = randomUUID();

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(fullSchema.executionAssignments).values({
        id: priorReEntryAssignmentId,
        runId: reEntryRunId,
        executionHostId: hostQualId,
        epoch: 1,
        state: "released",
        placementReason: "launch",
        releasedReason: "crashed",
        endedAt: new Date(),
      });
    });
    await expect(
      db.transaction((tx) =>
        mintAssignment(tx as unknown as Db, {
          runId: reEntryRunId,
          hostId: hostQualId,
          reason: "recover",
        }),
      ),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { exclusion: "structured_ask_version_unavailable" },
    });
  } finally {
    vi.unstubAllEnvs();
  }
}, 60_000);

async function ensureSingletonInstance(fallbackOrigin: string): Promise<{
  instanceId: string;
  origin: string;
}> {
  const [existing] = await db
    .select({
      instanceId: fullSchema.executionHostInstances.instanceId,
      origin: fullSchema.executionHostInstances.origin,
    })
    .from(fullSchema.executionHostInstances)
    .where(eq(fullSchema.executionHostInstances.id, "singleton"));

  if (existing) return existing;
  const instanceId = randomUUID();

  await db
    .insert(fullSchema.executionHostInstances)
    .values({ id: "singleton", instanceId, origin: fallbackOrigin })
    .onConflictDoNothing();

  return { instanceId, origin: fallbackOrigin };
}

function genEd25519Spki() {
  const pair = generateKeyPairSync("ed25519");
  const spki = pair.publicKey
    .export({ type: "spki", format: "der" })
    .toString("base64url");

  return { ...pair, spki };
}

async function signMachineProof(
  origin: string,
  scope: {
    instanceId: string;
    hostId: string;
    credentialId: string;
    credentialGeneration: string;
  },
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  action: "authenticate" | "beginRotation" | "confirmRotation",
  payloadWitness: string,
  fixedAttemptId?: string,
) {
  const attemptId = fixedAttemptId ?? `att_${randomUUID().replaceAll("-", "")}`;
  const challenge = await issueEnrollmentChallenge(db, {
    instanceId: scope.instanceId,
    action,
    attemptId,
  });
  const signature = sign(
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

  return { attemptId, challengeId: challenge.challengeId, signature };
}

async function waitForLockWaiters(expectedCount: number): Promise<void> {
  const deadline = Date.now() + 5_000;

  while (Date.now() < deadline) {
    const { rows } = await testDatabase.pool.query<{ count: number }>(
      `SELECT count(*)::int AS count
         FROM pg_stat_activity
        WHERE datname = current_database()
          AND pid <> pg_backend_pid()
          AND wait_event_type = 'Lock'`,
    );

    if ((rows[0]?.count ?? 0) >= expectedCount) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`Expected ${expectedCount} lock waiters in pg_stat_activity`);
}

async function holdRowLock<T>(
  lockSql: string,
  params: unknown[],
  fn: (release: () => Promise<void>) => Promise<T>,
): Promise<T> {
  const client = await testDatabase.pool.connect();
  let released = false;
  const release = async () => {
    if (released) return;
    released = true;
    await client.query("ROLLBACK");
  };

  try {
    await client.query("BEGIN");
    const res = await client.query(lockSql, params);

    if (res.rowCount !== 1) {
      throw new Error(`Expected 1 locked row for barrier, got ${res.rowCount}`);
    }

    return await fn(release);
  } finally {
    await release().catch(() => undefined);
    client.release();
  }
}

it("C2: applyOutboundCapabilityRefresh serializes concurrently with activateDeliverySession and rotateCredential in both orders without deadlock or clobbering", async () => {
  const { instanceId, origin } = await ensureSingletonInstance(
    "https://maister.example.test",
  );

  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("MAISTER_PUBLIC_ORIGIN", origin);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);

  const ownerId = randomUUID();
  const hostKey = `eh_c2_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const storeId = `store_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const gatewayId = `gw-${randomUUID()}`;
  const key1 = genEd25519Spki();
  const key2 = genEd25519Spki();
  const key3 = genEd25519Spki();
  const sess1 = genEd25519Spki();
  const sess2 = genEd25519Spki();
  const sess3 = genEd25519Spki();
  const sess4 = genEd25519Spki();
  const baseCaps = (bootId: string, runner: string) => ({
    dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
    hostKey,
    bootId,
    storeId,
    eventStream: true,
    asyncPrompt: true,
    runtimeObjects: true,
    structuredAskMediaVersion: 2,
    structuredAskFileRunners: [runner],
    limits: EXECUTION_HOST_CAPABILITY_LIMITS,
  });

  let hostId = "";
  let cred1Id = "";

  try {
    await db.transaction(async (tx) => {
      await tx.insert(fullSchema.users).values({
        id: ownerId,
        email: `c2-owner-${ownerId.slice(0, 8)}@example.test`,
        name: "C2 Owner",
        role: "member",
        accountStatus: "active",
      });
      const enrolled = await writeOutboundEnrollment(tx as never, {
        instanceId,
        hostKey,
        storeId,
        publicKey: key1.spki,
        ownerUserId: ownerId,
        displayName: "C2 Personal Host",
        keyFingerprint: createHash("sha256").update(key1.spki).digest("hex"),
        now: new Date(),
      });

      hostId = enrolled.hostId;
      cred1Id = enrolled.credentialId;
    });

    const scope1 = {
      instanceId,
      hostId,
      credentialId: cred1Id,
      credentialGeneration: "1",
    };

    const prepareWssOffer = async (
      scope: typeof scope1,
      key: typeof key1,
      bootId: string,
      observationId: string,
    ) => {
      const hello = {
        helloVersion: 1 as const,
        instanceId,
        hostKey,
        bootId,
        storeId,
        observationId,
        supportedWireVersions: [1],
        capabilities: ["health", "capabilities"],
        ownerSlots: 1,
      };
      const proof = await signMachineProof(
        origin,
        scope,
        key.privateKey,
        "authenticate",
        helloOfferDigest("wss", hello),
      );
      const offer = await prepareSessionOffer(db, scope, {
        kind: "offer",
        mode: "wss",
        hello,
        ...proof,
      });

      if (offer.status !== 200 || !("offerId" in offer.body)) {
        throw new Error(`expected offer, got ${offer.status}`);
      }
      const attachment = await attachWssOffer(
        db,
        offer.body.offerId,
        gatewayId,
      );

      return {
        offerId: offer.body.offerId,
        attachmentId: attachment.attachmentId,
      };
    };

    const makeHandoverInput = async (
      scope: typeof scope1,
      machineKey: typeof key1,
      prevSessionKey: typeof sess1,
      current: { sessionId: string; generation: bigint },
      nextSessionKey: typeof sess2,
      offer: { offerId: string; attachmentId: string },
    ) => {
      const expectedGeneration = current.generation.toString();
      const previousProof = sign(
        null,
        deliveryHandoverProofBytes({
          instanceId,
          hostId,
          current: {
            sessionId: current.sessionId,
            generation: expectedGeneration,
          },
          offerId: offer.offerId,
          attachmentId: offer.attachmentId,
          successorPublicKey: nextSessionKey.spki,
        }),
        prevSessionKey.privateKey,
      ).toString("base64url");
      const witness = createHash("sha256")
        .update(
          canonicalCommandJson({
            kind: "handover",
            offerId: offer.offerId,
            successorPublicKey: nextSessionKey.spki,
            attachmentId: offer.attachmentId,
            expectedGeneration,
            previousProof,
          }),
        )
        .digest("hex");
      const proof = await signMachineProof(
        origin,
        scope,
        machineKey.privateKey,
        "authenticate",
        witness,
      );

      return {
        kind: "handover" as const,
        offerId: offer.offerId,
        attachmentId: offer.attachmentId,
        successorPublicKey: nextSessionKey.spki,
        expectedGeneration,
        previousProof,
        ...proof,
      };
    };

    // Initial activation (generation 1)
    const boot1 = `boot1_${randomUUID().slice(0, 8)}`;
    const offer1 = await prepareWssOffer(
      scope1,
      key1,
      boot1,
      `obs1_${randomUUID().slice(0, 8)}`,
    );
    const act1Witness = createHash("sha256")
      .update(
        canonicalCommandJson({
          kind: "activate",
          offerId: offer1.offerId,
          successorPublicKey: sess1.spki,
          attachmentId: offer1.attachmentId,
        }),
      )
      .digest("hex");
    const act1Proof = await signMachineProof(
      origin,
      scope1,
      key1.privateKey,
      "authenticate",
      act1Witness,
    );

    await activateDeliverySession(db, scope1, {
      kind: "activate",
      offerId: offer1.offerId,
      attachmentId: offer1.attachmentId,
      successorPublicKey: sess1.spki,
      ...act1Proof,
    });
    const lease1 = (await readActiveDeliveryLease(db, hostId))!;

    // Order 1: activateDeliverySession acquires enrollment lock first (paused on its challenge),
    // then applyOutboundCapabilityRefresh blocks behind it on enrollment -> no deadlock, refresh fenced.
    const boot2 = `boot2_${randomUUID().slice(0, 8)}`;
    const offer2 = await prepareWssOffer(
      scope1,
      key1,
      boot2,
      `obs2_${randomUUID().slice(0, 8)}`,
    );
    const handover2 = await makeHandoverInput(
      scope1,
      key1,
      sess1,
      lease1,
      sess2,
      offer2,
    );
    const [actRes1, refRes1] = await holdRowLock(
      "SELECT id FROM execution_host_challenges WHERE id = $1 FOR UPDATE",
      [handover2.challengeId],
      async (release) => {
        const activating = activateDeliverySession(db, scope1, handover2);

        await waitForLockWaiters(1);
        const refreshing = applyOutboundCapabilityRefresh(
          db,
          lease1,
          baseCaps(boot1, "claude:stale-order1"),
        );

        await waitForLockWaiters(2);
        await release();

        return withTimeout(
          Promise.all([activating, refreshing]),
          10_000,
          "C2 order 1 (activate -> refresh)",
        );
      },
    );

    expect(actRes1.generation).toBe("2");
    expect(refRes1).toEqual({ applied: false, reason: "stale_authority" });
    const [hostAfter1] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));

    expect(hostAfter1?.capabilities.structuredAskMediaVersion).toBeUndefined();

    // Order 2: applyOutboundCapabilityRefresh acquires enrollment lock first (paused on execution_hosts),
    // then activateDeliverySession blocks behind it on enrollment -> refresh commits, then activate strips evidence.
    const lease2 = (await readActiveDeliveryLease(db, hostId))!;
    const boot3 = `boot3_${randomUUID().slice(0, 8)}`;
    const offer3 = await prepareWssOffer(
      scope1,
      key1,
      boot3,
      `obs3_${randomUUID().slice(0, 8)}`,
    );
    const handover3 = await makeHandoverInput(
      scope1,
      key1,
      sess2,
      lease2,
      sess3,
      offer3,
    );
    const [refRes2, actRes2] = await holdRowLock(
      "SELECT id FROM execution_hosts WHERE id = $1 FOR UPDATE",
      [hostId],
      async (release) => {
        const refreshing = applyOutboundCapabilityRefresh(
          db,
          lease2,
          baseCaps(boot2, "claude:committed-before-handover"),
        );

        await waitForLockWaiters(1);
        const activating = activateDeliverySession(db, scope1, handover3);

        await waitForLockWaiters(2);
        await release();

        return withTimeout(
          Promise.all([refreshing, activating]),
          10_000,
          "C2 order 2 (refresh -> activate)",
        );
      },
    );

    expect(refRes2.applied).toBe(true);
    expect(actRes2.generation).toBe("3");
    const [hostAfter2] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));

    expect(hostAfter2?.capabilities.structuredAskMediaVersion).toBeUndefined();
    expect(hostAfter2?.capabilities.capabilityEvidence).toBeUndefined();

    // Order 3: rotateCredential(confirm) acquires enrollment lock first (paused on challenge),
    // then applyOutboundCapabilityRefresh blocks behind it -> rotate strips & fences refresh.
    const lease3 = (await readActiveDeliveryLease(db, hostId))!;
    const beginRot1 = await rotateCredential(db, scope1, {
      kind: "begin",
      successorPublicKey: key2.spki,
      ...(await signMachineProof(
        origin,
        scope1,
        key1.privateKey,
        "beginRotation",
        key2.spki,
      )),
    });

    if (beginRot1.kind !== "pending")
      throw new Error("expected pending rotation 1");
    const scope2 = {
      instanceId,
      hostId,
      credentialId: beginRot1.credentialId,
      credentialGeneration: beginRot1.credentialGeneration,
    };
    const confirmProof1 = await signMachineProof(
      origin,
      scope2,
      key2.privateKey,
      "confirmRotation",
      "",
      beginRot1.attemptId,
    );
    const [, refRes3] = await holdRowLock(
      "SELECT id FROM execution_host_challenges WHERE id = $1 FOR UPDATE",
      [confirmProof1.challengeId],
      async (release) => {
        const rotating = rotateCredential(db, scope2, {
          kind: "confirm",
          ...confirmProof1,
        });

        await waitForLockWaiters(1);
        const refreshing = applyOutboundCapabilityRefresh(
          db,
          lease3,
          baseCaps(boot3, "claude:stale-order3"),
        );

        await waitForLockWaiters(2);
        await release();

        return withTimeout(
          Promise.all([rotating, refreshing]),
          10_000,
          "C2 order 3 (rotate -> refresh)",
        );
      },
    );

    expect(refRes3).toEqual({ applied: false, reason: "lease_inactive" });
    const [hostAfter3] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));

    expect(hostAfter3?.capabilities.capabilityEvidence).toBeUndefined();

    // Order 4: activate lease4 on scope2, then refresh pauses on execution_hosts while rotateCredential(confirm)
    // blocks behind it on enrollment -> refresh commits, then rotate clears evidence.
    const boot4 = `boot4_${randomUUID().slice(0, 8)}`;
    const offer4 = await prepareWssOffer(
      scope2,
      key2,
      boot4,
      `obs4_${randomUUID().slice(0, 8)}`,
    );
    const act4Witness = createHash("sha256")
      .update(
        canonicalCommandJson({
          kind: "activate",
          offerId: offer4.offerId,
          successorPublicKey: sess4.spki,
          attachmentId: offer4.attachmentId,
        }),
      )
      .digest("hex");

    await activateDeliverySession(db, scope2, {
      kind: "activate",
      offerId: offer4.offerId,
      attachmentId: offer4.attachmentId,
      successorPublicKey: sess4.spki,
      ...(await signMachineProof(
        origin,
        scope2,
        key2.privateKey,
        "authenticate",
        act4Witness,
      )),
    });
    const lease4 = (await readActiveDeliveryLease(db, hostId))!;
    const beginRot2 = await rotateCredential(db, scope2, {
      kind: "begin",
      successorPublicKey: key3.spki,
      ...(await signMachineProof(
        origin,
        scope2,
        key2.privateKey,
        "beginRotation",
        key3.spki,
      )),
    });

    if (beginRot2.kind !== "pending")
      throw new Error("expected pending rotation 2");
    const scope3 = {
      instanceId,
      hostId,
      credentialId: beginRot2.credentialId,
      credentialGeneration: beginRot2.credentialGeneration,
    };
    const confirmProof2 = await signMachineProof(
      origin,
      scope3,
      key3.privateKey,
      "confirmRotation",
      "",
      beginRot2.attemptId,
    );
    const [refRes4] = await holdRowLock(
      "SELECT id FROM execution_hosts WHERE id = $1 FOR UPDATE",
      [hostId],
      async (release) => {
        const refreshing = applyOutboundCapabilityRefresh(
          db,
          lease4,
          baseCaps(boot4, "claude:committed-before-rotate"),
        );

        await waitForLockWaiters(1);
        const rotating = rotateCredential(db, scope3, {
          kind: "confirm",
          ...confirmProof2,
        });

        await waitForLockWaiters(2);
        await release();

        return withTimeout(
          Promise.all([refreshing, rotating]),
          10_000,
          "C2 order 4 (refresh -> rotate)",
        );
      },
    );

    expect(refRes4.applied).toBe(true);
    const [hostAfter4] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));

    expect(hostAfter4?.capabilities.capabilityEvidence).toBeUndefined();
    expect(hostAfter4?.capabilities.structuredAskMediaVersion).toBeUndefined();
  } finally {
    vi.unstubAllEnvs();
  }
}, 60_000);

it("IT-SID-01/02: covers per-field 9-field CAS, WSS refresher caching, lease expiry, direct conversion, and coupled identity / prior storeId rejection", async () => {
  const { instanceId, origin } = await ensureSingletonInstance(
    "https://maister.example.test",
  );

  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("MAISTER_PUBLIC_ORIGIN", origin);
  vi.stubEnv("NEXT_PUBLIC_APP_URL", origin);

  const hostKey = `eh_cas_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const storeId = `store_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const bootId = `boot_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const obsId = `obs_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const key = genEd25519Spki();
  const sessKey = genEd25519Spki();
  const gatewayId = `gw-${randomUUID()}`;
  const effectiveOperations = ["health", "capabilities", CAPABILITY_PROFILE_V2];
  let hostId = "";
  const directHostKey = `eh_dir_${randomUUID().replaceAll("-", "").slice(0, 12)}`;
  const convHostKey = `eh_conv_${randomUUID().replaceAll("-", "").slice(0, 12)}`;

  try {
    await db.transaction(async (tx) => {
      const enrolled = await writeOutboundEnrollment(tx as never, {
        instanceId,
        hostKey,
        storeId,
        publicKey: key.spki,
        ownerUserId: null,
        displayName: "CAS Outbound Host",
        keyFingerprint: createHash("sha256").update(key.spki).digest("hex"),
        now: new Date(),
      });

      hostId = enrolled.hostId;
      await declareStageDHostRegistryWriter(tx as never);
      await tx
        .update(fullSchema.executionHosts)
        .set({
          capabilities: {
            workspaceProtocol: [1],
            workspaceSyncResolver: 1,
          },
        })
        .where(eq(fullSchema.executionHosts.id, hostId));
      const now = new Date();

      await tx.insert(fullSchema.executionHostObservations).values({
        hostId,
        observationId: obsId,
        observedAt: now,
        bootId,
        descriptor: { source: "enrolled" },
        ownerSlots: 1,
      });
      await tx.insert(fullSchema.executionHostDelivery).values({
        hostId,
        generation: 1n,
        credentialGeneration: 1n,
        sessionId: randomUUID(),
        bootId,
        gatewayId,
        mode: "wss",
        wireVersion: 1,
        effectiveOperations,
        attemptId: randomUUID(),
        attemptDigest: "b".repeat(64),
        successorPublicKey: sessKey.spki,
        attachmentId: randomUUID(),
        pollNonce: null,
        expiresAt: new Date(now.getTime() + 60_000),
        lastContactAt: now,
        closedAt: null,
      });
    });

    const lease = (await readActiveDeliveryLease(db, hostId))!;
    const validCaps = {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      hostKey,
      bootId,
      storeId,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      structuredAskMediaVersion: 2,
      structuredAskFileRunners: ["claude:claude-sonnet-4-6"],
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    };

    // 1. Coupled identity checks on outbound refresh
    const withoutHostKey = { ...validCaps } as Record<string, unknown>;
    const withoutBootId = { ...validCaps } as Record<string, unknown>;
    const withoutStoreId = { ...validCaps } as Record<string, unknown>;

    delete withoutHostKey.hostKey;
    delete withoutBootId.bootId;
    delete withoutStoreId.storeId;
    const withoutIdentity = {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    };

    expect(
      await applyOutboundCapabilityRefresh(db, lease, withoutHostKey),
    ).toEqual({
      applied: false,
      reason: "capabilities_identity_incomplete",
    });
    expect(
      await applyOutboundCapabilityRefresh(db, lease, withoutBootId),
    ).toEqual({
      applied: false,
      reason: "capabilities_identity_incomplete",
    });
    expect(
      await applyOutboundCapabilityRefresh(db, lease, withoutStoreId),
    ).toEqual({
      applied: false,
      reason: "capabilities_identity_incomplete",
    });
    expect(
      await applyOutboundCapabilityRefresh(db, lease, {
        ...withoutIdentity,
        multiWindowUploadV2: true,
      }),
    ).toEqual({ applied: false, reason: "capabilities_identity_incomplete" });
    expect(
      await applyOutboundCapabilityRefresh(db, lease, withoutIdentity),
    ).toEqual({
      applied: false,
      reason: "capability_identity_mismatch",
    });
    expect(
      await applyOutboundCapabilityRefresh(db, lease, {
        ...validCaps,
        hostKey: `eh_wrong_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
      }),
    ).toEqual({ applied: false, reason: "host_key_mismatch" });
    expect(
      await applyOutboundCapabilityRefresh(db, lease, {
        ...validCaps,
        bootId: "boot_wrong",
      }),
    ).toEqual({ applied: false, reason: "capability_identity_mismatch" });
    expect(
      await applyOutboundCapabilityRefresh(db, lease, {
        ...validCaps,
        storeId: "store_wrong",
      }),
    ).toEqual({ applied: false, reason: "capability_identity_mismatch" });

    // 2. Per-field 9-field CAS checks
    expect(
      await applyOutboundCapabilityRefresh(
        db,
        { ...lease, hostId: randomUUID() },
        validCaps,
      ),
    ).toEqual({ applied: false, reason: "lease_inactive" });
    const casCases: Array<{
      name: string;
      mutatedLease: typeof lease;
      caps?: Record<string, unknown>;
    }> = [
      {
        name: "storeId",
        mutatedLease: { ...lease, storeId: "store_other" },
        caps: { ...validCaps, storeId: "store_other" },
      },
      {
        name: "bootId",
        mutatedLease: { ...lease, bootId: "boot_other" },
        caps: { ...validCaps, bootId: "boot_other" },
      },
      {
        name: "observationId",
        mutatedLease: { ...lease, observationId: "obs_other" },
      },
      {
        name: "credentialGeneration",
        mutatedLease: {
          ...lease,
          credentialGeneration: lease.credentialGeneration + 1n,
        },
      },
      {
        name: "deliveryGeneration",
        mutatedLease: { ...lease, generation: lease.generation + 1n },
      },
      {
        name: "sessionId",
        mutatedLease: { ...lease, sessionId: randomUUID() },
      },
      {
        name: "mode",
        mutatedLease: { ...lease, mode: "httpsPoll" },
      },
      {
        name: "effectiveProfileDigest",
        mutatedLease: {
          ...lease,
          effectiveOperations: [...lease.effectiveOperations, "diagnostics"],
        },
      },
    ];

    for (const tc of casCases) {
      expect(
        await applyOutboundCapabilityRefresh(
          db,
          tc.mutatedLease,
          tc.caps ?? validCaps,
        ),
        tc.name,
      ).toEqual({ applied: false, reason: "stale_authority" });
    }

    // 3. WSS refresher commits, clears stale workspaceProtocol/workspaceSyncResolver when omitted, and caches fence
    expect(await needsOutboundCapabilityRefresh(db, lease)).toBe(true);
    let readCount = 0;
    let draining = false;
    const refresher = createOutboundCapabilityRefresher({
      db,
      isDraining: () => draining,
      readCapabilities: async () => {
        readCount += 1;

        return { status: 200, body: validCaps };
      },
    });

    refresher.trigger(lease);
    await expect
      .poll(async () => needsOutboundCapabilityRefresh(db, lease), {
        timeout: 5_000,
      })
      .toBe(false);
    expect(readCount).toBe(1);
    // Strip DB capabilityEvidence so only the in-memory verifiedFence cache prevents a second read.
    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      await tx
        .update(fullSchema.executionHosts)
        .set({ capabilities: { dataPlane: validCaps } as never })
        .where(eq(fullSchema.executionHosts.id, hostId));
    });
    expect(await needsOutboundCapabilityRefresh(db, lease)).toBe(true);
    refresher.trigger(lease);
    await new Promise((r) => setTimeout(r, 30));
    expect(readCount).toBe(1);
    // forget(hostId) invalidates verifiedFence; draining suppresses triggers until resumed.
    refresher.forget(hostId);
    draining = true;
    refresher.trigger(lease);
    await new Promise((r) => setTimeout(r, 30));
    expect(readCount).toBe(1);
    draining = false;
    refresher.trigger(lease);
    await expect.poll(async () => readCount, { timeout: 5_000 }).toBe(2);
    await expect
      .poll(async () => needsOutboundCapabilityRefresh(db, lease), {
        timeout: 5_000,
      })
      .toBe(false);
    const [afterWss] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, hostId));

    expect(afterWss?.capabilities.workspaceProtocol).toBeUndefined();
    expect(afterWss?.capabilities.workspaceSyncResolver).toBeUndefined();
    expect(afterWss?.capabilities.capabilityEvidence).toMatchObject({
      sourceMode: "outbound",
      mode: "wss",
      storeId,
      bootId,
      observationId: obsId,
    });

    // 4. Lease expiry fences refresh and invalidates active lease lookup
    await db
      .update(fullSchema.executionHostDelivery)
      .set({
        lastContactAt: new Date(Date.now() - 10_000),
        expiresAt: new Date(Date.now() - 5_000),
      })
      .where(eq(fullSchema.executionHostDelivery.hostId, hostId));
    expect(await readActiveDeliveryLease(db, hostId)).toBeUndefined();
    expect(await applyOutboundCapabilityRefresh(db, lease, validCaps)).toEqual({
      applied: false,
      reason: "lease_inactive",
    });

    // 5. Direct-to-outbound conversion clears stale direct capability evidence
    const convHostId = randomUUID();
    const convStreamId = randomUUID();
    const convKey = genEd25519Spki();

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx as never);
      const now = new Date();
      const [directRow] = await tx
        .insert(fullSchema.executionHosts)
        .values({
          id: convHostId,
          hostKey: convHostKey,
          kind: "local_direct",
          displayName: "Convertible Direct Host",
          transport: { kind: "local_direct" },
          readiness: "ready",
          lastBootId: "boot_direct",
          capabilities: {
            structuredAskMediaVersion: 2,
            structuredAskFileRunners: ["claude:direct-stale"],
            capabilityEvidence: {
              evidenceVersion: 1,
              sourceMode: "direct",
              bootId: "boot_direct",
              storeId: "store_direct",
              observedAt: now.toISOString(),
            },
          },
          retiredAt: now,
          registeredAt: now,
          updatedAt: now,
        })
        .returning();
      const [streamRow] = await tx
        .insert(fullSchema.executionEventStreams)
        .values({
          id: convStreamId,
          streamId: convStreamId,
          executionHostId: convHostId,
          state: "active",
          lastReceivedSequence: 1n,
          lastContiguousSequence: 1n,
          lastAckConfirmedSequence: 1n,
          gapStatus: null,
          createdAt: now,
        })
        .returning();

      await writeOutboundEnrollment(
        tx as never,
        {
          instanceId,
          hostKey: convHostKey,
          storeId: "store_direct",
          publicKey: convKey.spki,
          ownerUserId: null,
          displayName: "Converted Outbound Host",
          keyFingerprint: createHash("sha256")
            .update(convKey.spki)
            .digest("hex"),
          now,
        },
        { host: directRow!, stream: streamRow!, slotCeiling: 4 },
      );
    });
    const [converted] = await db
      .select()
      .from(fullSchema.executionHosts)
      .where(eq(fullSchema.executionHosts.id, convHostId));

    expect(converted?.kind).toBe("outbound");
    expect(converted?.capabilities).toEqual({});

    // 6. Direct registration coupled identity & prior storeId mismatch rejection
    const fake = createFakeExecutionHost();
    let healthBoot = "boot_dir_1";
    let capPayload: Record<string, unknown> = {
      dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
      hostKey: directHostKey,
      bootId: healthBoot,
      storeId: "store_dir_a",
      multiWindowUploadV2: true,
      workspaceProtocol: [1],
      eventStream: true,
      asyncPrompt: true,
      runtimeObjects: true,
      limits: EXECUTION_HOST_CAPABILITY_LIMITS,
    };
    const stubTransport = {
      ...fake.transport,
      health: async () => ({
        kind: "ready" as const,
        version: "1.0.0",
        identity: {
          hostKey: directHostKey,
          bootId: healthBoot,
          protocolVersion: 1 as const,
        },
        sessions: { live: 0, exited: 0, crashed: 0 },
      }),
      capabilities: async () => capPayload as never,
    };

    resetRegistrarStateForTests();
    const regOk = await ensureLocalExecutionHost({
      db,
      transport: stubTransport,
    });

    expect(regOk.status).toBe("registered");

    // Missing coupled identity field when profile-2 flag is present
    capPayload = {
      ...capPayload,
      storeId: undefined,
    };
    resetRegistrarStateForTests();
    const regIncomplete = await ensureLocalExecutionHost({
      db,
      transport: stubTransport,
    });

    expect(regIncomplete).toMatchObject({
      status: "unavailable",
      reason: "host_identity_mismatch",
    });

    // Mismatched hostKey vs /health
    capPayload = {
      ...capPayload,
      storeId: "store_dir_a",
      hostKey: `eh_wrong_${randomUUID().replaceAll("-", "").slice(0, 8)}`,
    };
    resetRegistrarStateForTests();
    const regWrongHostKey = await ensureLocalExecutionHost({
      db,
      transport: stubTransport,
    });

    expect(regWrongHostKey).toMatchObject({
      status: "unavailable",
      reason: "host_identity_mismatch",
    });

    // Prior storeId mismatch on matching hostKey/bootId
    healthBoot = "boot_dir_2";
    capPayload = {
      ...capPayload,
      hostKey: directHostKey,
      bootId: healthBoot,
      storeId: "store_dir_b",
    };
    resetRegistrarStateForTests();
    const regWrongStore = await ensureLocalExecutionHost({
      db,
      transport: stubTransport,
    });

    expect(regWrongStore).toMatchObject({
      status: "unavailable",
      reason: "host_identity_mismatch",
    });
  } finally {
    vi.unstubAllEnvs();
  }
}, 60_000);
