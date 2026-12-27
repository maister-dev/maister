import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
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
  getAdminExecutionHostStatus,
  isPanelUnavailable,
  type AdminExecutionHostStatus,
} from "@/lib/execution-host/admin-status";
import { CAPABILITY_PROFILE_V2 } from "../../../../runtime/execution-host-address";
import { EXECUTION_ISOLATION } from "../../../../runtime/execution-host-profile";
import { executionProfileDigest } from "@/lib/execution-host/capability-evidence";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const getPlatformStatusMock = vi.hoisted(() => vi.fn());

vi.mock("@/lib/execution-host/platform-status", () => ({
  getPlatformStatus: getPlatformStatusMock,
}));

function availablePanel<T>(
  panel: T | Readonly<{ unavailable: true }>,
): Exclude<T, Readonly<{ unavailable: true }>> {
  expect(isPanelUnavailable(panel)).toBe(false);

  return panel as Exclude<T, Readonly<{ unavailable: true }>>;
}

describe("execution host admin status", () => {
  let database: StartedPostgresTestDb;

  beforeAll(async () => {
    database = await startMainPostgresTestDb({
      databaseName: "execution_host_admin_status",
    });
  }, 180_000);

  afterAll(async () => {
    await database?.stop();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("keeps manager evidence visible when the live host is unavailable", async () => {
    getPlatformStatusMock.mockResolvedValueOnce({
      kind: "unavailable",
      reason: "supervisor_down",
      message: "host is offline",
      sessions: [],
    });
    const bootId = randomUUID();
    const streamId = randomUUID();
    const host = await seedLocalHost(database.db, { bootId });
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://supervisor.test:7777");
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);

    await database.db.execute(sql`
      INSERT INTO execution_event_streams (
        id, execution_host_id, stream_id, state,
        last_received_sequence, last_contiguous_sequence,
        last_ack_confirmed_sequence, last_boot_id, last_seen_at, last_error
      ) VALUES (
        ${randomUUID()}, ${host.id}, ${streamId}, 'active',
        12, 10, 9, ${bootId}, ${new Date("2026-09-22T12:00:00.000Z")},
        ${JSON.stringify({ reason: "fixture_stream_error" })}::jsonb
      )
    `);

    const status = await getAdminExecutionHostStatus({
      db: database.db,
      now: new Date("2026-09-22T12:01:00.000Z"),
    });

    expect(status.hosts).toEqual([
      expect.objectContaining({
        id: host.id,
        readiness: "ready",
        bootId,
      }),
    ]);
    expect(status.selectedHost).toEqual({
      kind: "registered",
      hostKey: host.hostKey,
      hostId: host.id,
    });
    expect(availablePanel(status.lag).streams).toEqual([
      expect.objectContaining({
        streamId,
        streamState: "active",
        lastReceivedSequence: "12",
        lastContiguousSequence: "10",
        lastAckConfirmedSequence: "9",
        lastError: { reason: "fixture_stream_error" },
        hostTelemetryStatus: "unavailable",
        lag: {
          hostToManager: null,
          contiguityGap: "2",
          ackConfirmation: "1",
          diagnostics: [],
        },
      }),
    ]);

    const expectedKey = `eh_${randomUUID().replace(/-/g, "")}`;
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", expectedKey);
    getPlatformStatusMock.mockResolvedValueOnce({
      kind: "unavailable",
      reason: "supervisor_down",
      message: "host is offline",
      sessions: [],
    });
    const foreign = await getAdminExecutionHostStatus({ db: database.db });
    expect(foreign.selectedHost).toEqual({
      kind: "unregistered",
      hostKey: expectedKey,
    });
    expect(foreign.hosts).toEqual(status.hosts);
  });

  it("D6: a collector failure degrades ONE panel, not the page", async () => {
    getPlatformStatusMock.mockResolvedValueOnce({
      kind: "unavailable",
      reason: "supervisor_down",
      message: "host is offline",
      sessions: [],
    });
    // `execution_hosts_local_active_uq` allows ONE active local host, and the
    // case above already registered it — reuse that row rather than racing the
    // constraint, so this test stays order-independent either way.
    const existing = await database.db.execute(
      sql`SELECT id FROM execution_hosts WHERE retired_at IS NULL LIMIT 1`,
    );

    if (existing.rows.length === 0)
      await seedLocalHost(database.db, { bootId: randomUUID() });

    // Exactly the condition an operator opens this page to diagnose: the
    // aggregate read exceeds its 2 s statement timeout.
    // Only the COLLECTOR's transaction fails; `execute` still works, so the
    // host list and the stored sweep read must survive it.
    const timingOutDb = new Proxy(database.db, {
      get(target, property, receiver) {
        if (property === "transaction") {
          return async () => {
            throw new Error("canceling statement due to statement timeout");
          };
        }

        const value = Reflect.get(target, property, receiver);

        return typeof value === "function" ? value.bind(target) : value;
      },
    }) as typeof database.db;

    const status: AdminExecutionHostStatus = await getAdminExecutionHostStatus({
      db: timingOutDb,
      now: new Date("2026-09-22T12:01:00.000Z"),
      logger: { warn: () => {}, debug: () => {} } as never,
    });

    expect(isPanelUnavailable(status.lag)).toBe(true);
    expect(isPanelUnavailable(status.hosts)).toBe(false);
    expect(availablePanel(status.hosts).length).toBeGreaterThan(0);
    expect(status.schedulerClock).toBeDefined();
    expect(status.workers).toBeDefined();
  });

  it("shows the current enrolled transport and retains last-known build and environment offline", async () => {
    getPlatformStatusMock.mockResolvedValue({ kind: "unavailable", reason: "supervisor_down", message: "offline", sessions: [] });
    const hostId = randomUUID();
    const hostKey = "eh_" + randomUUID();
    const observedAt = new Date("2026-09-22T12:00:00.000Z");
    const credentialId = randomUUID();
    const sessionId = randomUUID();
    const bootId = randomUUID();
    const observationId = randomUUID();
    const storeId = randomUUID();
    const operations = [
      "sendWorkspacePreparation", "sendWorkspaceMaterialization", "createSession",
      "startPrompt", "deliverInput", "cancelPrompt", "getCommandReceipt", "deleteSession",
      "getWorkspaceCommandReceipt", "getWorkspaceDiff", "openRuntimeObjectContent",
      "streamRuntimeEvents", "acknowledgeRuntimeEvents", "reserveRuntimeObject", "uploadRuntimeObject",
    ];
    const descriptor = {
      source: "enrolled",
      supervisor: { release: "2.1.0", buildId: "build-before-upgrade", revision: "a".repeat(40) },
      backend: { id: "host-process", version: "1" },
      supportedWireVersions: [1],
      negotiatedWireVersion: 1,
      daemonEnvironment: { os: "linux", version: "24.04", arch: "arm64", substrate: "OpenStack VM" },
      executionEnvironment: { os: "linux", version: "24.04", arch: "arm64", substrate: "OpenStack VM" },
      transportFallback: { reason: "upgrade_unavailable_observed", observedStatus: 403 },
    };
    await database.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`
        INSERT INTO execution_hosts (id,host_key,display_name,kind,transport,readiness,readiness_reason,last_seen_at,last_boot_id)
        VALUES (${hostId},${hostKey},'NAT supervisor','outbound','{"kind":"outbound"}','unknown','reconciling',${observedAt},${bootId});
      `);
      await tx.execute(sql`
        INSERT INTO execution_host_enrollments (host_id,instance_id,store_id,slot_ceiling)
        VALUES (${hostId},'fixture-instance',${storeId},2);
      `);
      await tx.execute(sql`
        INSERT INTO execution_host_credentials (id,host_id,generation,public_key,key_fingerprint,state)
        VALUES (${credentialId},${hostId},1,'observed-key',${"b".repeat(64)},'active');
      `);
      await tx.execute(sql`
        INSERT INTO execution_host_observations (host_id,observation_id,observed_at,boot_id,descriptor,owner_slots)
        VALUES (${hostId},${observationId},${observedAt},${bootId},${JSON.stringify(descriptor)}::jsonb,4);
      `);
      await tx.execute(sql`
        INSERT INTO execution_host_delivery
        (host_id,generation,credential_generation,session_id,boot_id,gateway_id,mode,attempt_id,
          attempt_digest,successor_public_key,last_contact_at,expires_at,effective_operations)
        VALUES (${hostId},1,1,${sessionId},${bootId},'https-poll-fixture','httpsPoll',${randomUUID()},
          ${"c".repeat(64)},'key',${observedAt},now()+interval '5 minutes',${JSON.stringify(operations)}::jsonb);
      `);
    });
    const read = async () => availablePanel((await getAdminExecutionHostStatus({ db: database.db })).hosts)
      .find((host) => host.id === hostId);
    expect(await read()).toMatchObject({
      id: hostId, version: "2.1.0", lastSeenAt: observedAt.toISOString(),
      isolation: { version: 1, status: "legacy", os: "linux", action: "choose_host" },
      outbound: {
        connected: true, transport: "httpsPoll", observedAt: observedAt.toISOString(),
        descriptor, occupiedSlots: 0, totalSlots: 2,
        connectionReason: "missing_run_operations",
        missingRunOperations: expect.arrayContaining(["deleteRuntimeObject", "getWorkspaceLog", "listSessionsForRun"]),
      },
    });
    const effectiveOperations = [...operations, "capabilities", CAPABILITY_PROFILE_V2, EXECUTION_ISOLATION];
    const capabilityEvidence = {
      evidenceVersion: 1, sourceMode: "outbound", bootId, storeId,
      observationId, sessionId, observedAt: observedAt.toISOString(),
      mode: "httpsPoll" as const, deliveryGeneration: "1", credentialGeneration: "1",
      effectiveProfileDigest: executionProfileDigest({ generation: 1n, mode: "httpsPoll", effectiveOperations }),
    };
    const isolation = {
      version: 1, hostKey, storeId, bootId, build: descriptor.supervisor.buildId,
      os: "linux", osVersion: "24.04", arch: "arm64", driver: "linux_bwrap",
      driverVersion: "fixture-driver", profiles: [
        { workloadClass: "acp_session", workspace: "worktree", network: "none", hardLimits: [] },
      ],
    };

    await database.db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.execute(sql`
        UPDATE execution_hosts SET capabilities = ${JSON.stringify({ isolation, capabilityEvidence })}::jsonb WHERE id = ${hostId};
      `);
      await tx.execute(sql`
        UPDATE execution_host_delivery SET effective_operations = ${JSON.stringify(effectiveOperations)}::jsonb WHERE host_id = ${hostId};
      `);
    });
    const eligible = await read();

    expect(eligible?.isolation).toEqual({ version: 1, status: "eligible", os: "linux", action: null });
    expect(eligible?.capabilities).toEqual({});
    await database.pool.query(
      "UPDATE execution_host_observations SET observation_id=$2 WHERE host_id=$1",
      [hostId, randomUUID()],
    );
    expect((await read())?.isolation).toEqual({
      version: 1, status: "unavailable", os: "linux", action: "retry_verification",
    });

    await database.pool.query("UPDATE execution_host_delivery SET closed_at=now() WHERE host_id=$1", [hostId]);
    expect(await read()).toMatchObject({
      isolation: { version: 1, status: "unavailable", os: "linux", action: "wait_for_host" },
      outbound: { connected: false, transport: "httpsPoll", observedAt: observedAt.toISOString(), descriptor, missingRunOperations: [] },
    });
    await database.pool.query(
      "UPDATE execution_host_observations SET descriptor=jsonb_set(descriptor, '{supervisor,buildId}', to_jsonb($2::text)), observed_at=now() WHERE host_id=$1",
      [hostId, "build-after-upgrade"],
    );
    expect(await read()).toMatchObject({ id: hostId, outbound: { descriptor: { supervisor: { buildId: "build-after-upgrade" } } } });
  });
});
