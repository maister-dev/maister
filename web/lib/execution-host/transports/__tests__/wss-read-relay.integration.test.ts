import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { expect, it, vi } from "vitest";
import WebSocket from "ws";

import {
  EXECUTION_HOST_CONTROL_PROTOCOL,
} from "../../../../../runtime/execution-host-control";
import {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  OBJECT_DATA_PROTOCOL,
  buildWindowDownloadHeaders,
  objectWindowDownloadAuthorization,
  objectWindowWssAuthorization,
  type ObjectWindowOffer,
} from "../../../../../runtime/execution-host-object-transfer";
import { deliveryAuthorization } from "../../../../../runtime/execution-host-http-proof";
import { objectDigest, objectEtag } from "../../../../../runtime/object-integrity";
import {
  executionCommands,
  executionHostCredentials,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostReadRelays,
  executionHostSessionOffers,
  executionHosts,
  executionRuntimeObjects,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { readTransportCommandReceipt } from "@/lib/execution-host/command-receipt";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import {
  EXECUTION_HOST_READ_WAKE_CHANNEL,
  type ActiveDeliveryLease,
} from "@/lib/execution-host/enrollment/session-lease";
import { downloadHttpsInputRange } from "@/lib/execution-host/transports/https-object-data";
import {
  acceptHttpsFrames,
  receiveHttpsFrames,
} from "@/lib/execution-host/transports/https-poll";
import { createExecutionHostWssGateway } from "@/lib/execution-host/transports/wss-gateway";
import { createWssObjectDataGateway } from "@/lib/execution-host/transports/wss-object-data";
import { createWssReadRelay } from "@/lib/execution-host/transports/wss-read-relay";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import {
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

function sha256Hex(buf: Uint8Array): string {
  return createHash("sha256").update(buf).digest("hex");
}

function inactiveUploadReceipt(
  commandId: string,
  runId: string,
  assignmentEpoch: number,
) {
  return readTransportCommandReceipt({
    commandId,
    runId,
    assignmentEpoch,
    kind: "runtime_object.upload",
    phase: "accepted",
    inflight: false,
    httpStatus: 202,
    body: {},
    receivedAt: new Date().toISOString(),
    completedAt: null,
    eventId: null,
  });
}

async function seedOutboundHostWithLease(
  db: Awaited<ReturnType<typeof startMainPostgresTestDb>>["db"],
  opts: {
    hostId?: string;
    sessionId?: string;
    ownerGatewayId: string;
    mode?: "wss" | "httpsPoll";
    effectiveOperations?: string[];
  },
): Promise<{
  hostId: string;
  sessionId: string;
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"];
  lease: ActiveDeliveryLease;
}> {
  const hostId = opts.hostId ?? randomUUID();
  const sessionId = opts.sessionId ?? randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const { privateKey, publicKey } = generateKeyPairSync("ed25519");
  const pubKey = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const bootId = `boot-${hostId.slice(0, 8)}`;
  const storeId = `store-${hostId.slice(0, 8)}`;
  const attachmentId = opts.mode === "httpsPoll" ? null : randomUUID();
  const effectiveOperations = opts.effectiveOperations ?? [
    "uploadRuntimeObject",
    MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  ];

  await db.transaction(async (tx) => {
    await declareStageDHostRegistryWriter(tx);
    await tx.insert(executionHosts).values({
      id: hostId,
      kind: "outbound",
      hostKey: `eh_${hostId.replace(/-/g, "").slice(0, 24)}`,
      displayName: "Relay Test Host",
      transport: { kind: "outbound" },
      capabilities: {},
      readiness: "ready",
      registeredAt: now,
      updatedAt: now,
    });
    await tx.insert(executionHostEnrollments).values({
      hostId,
      instanceId: randomUUID(),
      storeId,
      enrolledAt: now,
    });
    await tx.insert(executionHostCredentials).values({
      id: randomUUID(),
      hostId,
      generation: 1n,
      publicKey: pubKey,
      keyFingerprint: createHash("sha256").update(pubKey).digest("hex"),
      state: "active",
      createdAt: now,
    });
    await tx.insert(executionHostDelivery).values({
      hostId,
      generation: 1n,
      credentialGeneration: 1n,
      sessionId,
      bootId,
      gatewayId: opts.ownerGatewayId,
      mode: opts.mode ?? "wss",
      wireVersion: 1,
      effectiveOperations,
      attemptId: randomUUID(),
      attemptDigest: "a".repeat(64),
      successorPublicKey: pubKey,
      attachmentId,
      pollNonce: null,
      expiresAt,
      lastContactAt: now,
      closedAt: null,
    });
  });

  return {
    hostId,
    sessionId,
    privateKey,
    lease: {
      hostId,
      sessionId,
      generation: 1n,
      credentialGeneration: 1n,
      bootId,
      storeId,
      observationId: null,
      attachmentId,
      gatewayId: opts.ownerGatewayId,
      mode: opts.mode ?? "wss",
      successorPublicKey: pubKey,
      effectiveOperations,
    },
  };
}

it("scans again when Postgres wakes the WSS relay after its in-flight scan read the queue", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "wss_relay_wake",
  });
  const db = database.db;
  const gatewayId = randomUUID();
  const scanCommitted = Promise.withResolvers<void>();
  const followUpScan = Promise.withResolvers<void>();
  const releaseScan = Promise.withResolvers<void>();
  const receivedWake = Promise.withResolvers<void>();
  const transaction = db.transaction.bind(db);
  let scans = 0;
  const scan = vi
    .spyOn(db, "transaction")
    .mockImplementation(async (...args) => {
      const result = await transaction(...args);

      if (++scans === 1) {
        scanCommitted.resolve();
        await releaseScan.promise;
      }
      if (scans === 2) followUpScan.resolve();

      return result;
    });
  const unexpected = async (): Promise<never> => {
    throw new Error("The empty relay queue must not dispatch a command");
  };

  // Start LISTEN and the first scan, then leave the periodic backstop stopped.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const relay = createWssReadRelay({
    db,
    gatewayId,
    createListener: () =>
      new Client({
        connectionString: database.databaseUrl,
        application_name: gatewayId,
      }),
    readLocal: unexpected,
    dispatchLedgerCommandLocal: unexpected,
    dispatchBindingLocal: unexpected,
    dispatchObjectReadLocal: unexpected,
    dispatchObjectUploadLocal: unexpected,
  });
  const unsubscribe = relay.subscribeReceive(gatewayId, receivedWake.resolve);

  async function waitFor(phase: string, ready: Promise<void>): Promise<void> {
    const deadline = new AbortController();

    try {
      await Promise.race([
        ready,
        delay(3_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error(`WSS relay did not reach ${phase}`);
        }),
      ]);
    } finally {
      deadline.abort();
    }
  }

  async function waitForListener(): Promise<void> {
    const deadline = AbortSignal.timeout(3_000);

    while (!deadline.aborted) {
      const active = await database.pool.query(
        "SELECT 1 FROM pg_stat_activity WHERE application_name=$1 AND state='idle' AND query=$2",
        [gatewayId, `LISTEN ${EXECUTION_HOST_READ_WAKE_CHANNEL}`],
      );

      if (active.rowCount === 1) return;
      await delay(20);
    }
    throw new Error(
      "The WSS relay never subscribed to PostgreSQL notifications",
    );
  }

  try {
    await vi.advanceTimersByTimeAsync(1_000);
    await waitFor("the initial queue scan", scanCommitted.promise);
    await waitForListener();
    await database.pool.query("SELECT pg_notify($1, $2)", [
      EXECUTION_HOST_READ_WAKE_CHANNEL,
      gatewayId,
    ]);
    await waitFor("the PostgreSQL notification", receivedWake.promise);
    releaseScan.resolve();

    await waitFor("the follow-up queue scan", followUpScan.promise);
  } finally {
    releaseScan.resolve();
    unsubscribe();
    try {
      await relay.shutdown();
    } finally {
      scan.mockRestore();
      vi.useRealTimers();
      await database.stop();
    }
  }
});

it("IT-SID-04(a): completed and failed relay rows do not exhaust active per-host or installation transfer slots", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "wss_relay_slot_fix",
  });
  const db = database.db;
  const ownerGatewayId = randomUUID();
  const requesterGatewayId = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const body = Buffer.from("small-object");
  const sha256 = sha256Hex(body);

  try {
    const { hostId, sessionId, lease } = await seedOutboundHostWithLease(db, {
      ownerGatewayId,
    });

    // Seed 8 terminal (done + failed) rows — previously this exhausted BOTH per-host (2) and install (8) slots!
    await db.transaction(async (tx) => {
      for (let i = 0; i < 8; i++) {
        const id = randomUUID();
        const terminalState = i % 2 === 0 ? "done" : "failed";

        await tx.insert(executionHostReadRelays).values({
          id,
          hostId,
          generation: 1n,
          sessionId,
          ownerGatewayId,
          requesterGatewayId,
          state: terminalState,
          request: {
            operation: "uploadRuntimeObject",
            arguments: [randomUUID()],
            transfer: {
              operation: "uploadRuntimeObject",
              direction: "toHost",
              transferId: id,
              length: body.length,
              offset: "0",
              sha256,
              expiresAt: expiresAt.toISOString(),
            },
          },
          result:
            terminalState === "done"
              ? { status: 200, body: { ok: true } }
              : null,
          createdAt: now,
          expiresAt,
        });
      }
    });

    const ownerRelay = createWssReadRelay({
      db,
      gatewayId: ownerGatewayId,
      createListener: () =>
        new Client({ connectionString: database.databaseUrl }),
      readLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectUploadLocal: async () => ({
        status: 200,
        body: { ok: true },
      }),
    });
    const requesterRelay = createWssReadRelay({
      db,
      gatewayId: requesterGatewayId,
      createListener: () =>
        new Client({ connectionString: database.databaseUrl }),
      readLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectUploadLocal: async () => {
        throw new Error("unexpected");
      },
    });

    try {
      const reply = await requesterRelay.requestObjectUpload(
        hostId,
        lease,
        { operation: "uploadRuntimeObject", arguments: [randomUUID()] },
        sha256,
        body,
      );
      expect(reply).toEqual({ status: 200, body: { ok: true } });
    } finally {
      await requesterRelay.shutdown();
      await ownerRelay.shutdown();
    }
  } finally {
    await database.stop();
  }
});

it("IT-SID-04(b): wss-object-data enforces 2 live transfers per host rather than replica-wide", async () => {
  const gateway = createWssObjectDataGateway({} as never);
  const { publicKey } = generateKeyPairSync("ed25519");
  const pubKey = publicKey.export({ format: "der", type: "spki" }).toString("base64url");
  const makeLease = (hostId: string): ActiveDeliveryLease => ({
    hostId,
    sessionId: randomUUID(),
    generation: 1n,
    credentialGeneration: 1n,
    bootId: "boot-1",
    storeId: "store-1",
    observationId: null,
    attachmentId: randomUUID(),
    gatewayId: "gw-1",
    mode: "wss",
    successorPublicKey: pubKey,
    effectiveOperations: ["uploadRuntimeObject"],
  });
  const hostA = makeLease(randomUUID());
  const hostB = makeLease(randomUUID());
  const bytes = Buffer.from("payload");
  const sha = sha256Hex(bytes);

  const a1 = gateway.offerUpload(hostA, sha, bytes);
  const a2 = gateway.offerUpload(hostA, sha, bytes);
  try {
    // 3rd concurrent transfer on Host A MUST be refused
    expect(() => gateway.offerUpload(hostA, sha, bytes)).toThrow(
      /capacity is busy/u,
    );

    // Host B MUST still be allowed its own 2 concurrent transfers!
    const b1 = gateway.offerUpload(hostB, sha, bytes);
    const b2 = gateway.offerUpload(hostB, sha, bytes);
    try {
      expect(b1.offer.payload.transferId).toBeTruthy();
      expect(b2.offer.payload.transferId).toBeTruthy();
      expect(() => gateway.offerUpload(hostB, sha, bytes)).toThrow(
        /capacity is busy/u,
      );
    } finally {
      b1.cancel();
      b2.cancel();
    }
  } finally {
    a1.cancel();
    a2.cancel();
  }
});

it("IT-SID-04(c)(d): multi-window relay progresses on one logical row, fails fast on Replica B failover, and expires on Replica A crash", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "wss_relay_multi_window_cas",
  });
  const db = database.db;
  const ownerGatewayId = randomUUID();
  const requesterGatewayId = randomUUID();
  const failoverGatewayId = randomUUID();

  try {
    const { hostId, lease } = await seedOutboundHostWithLease(db, {
      ownerGatewayId,
    });

    // 1. Multi-window 8 MiB + 1 upload using lazy readWindow callback on ONE logical relay row
    const totalLength = MAX_OBJECT_RESPONSE_BYTES + 1;
    const w0Fill = 0x41;
    const w1Fill = 0x42;
    const fullHash = createHash("sha256");
    const w0Buf = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES, w0Fill);
    const w1Buf = Buffer.from([w1Fill]);
    fullHash.update(w0Buf);
    fullHash.update(w1Buf);
    const objectSha256 = fullHash.digest("hex");

    const receivedWindows: Array<{ index: number; offset: number; length: number; sha: string }> = [];
    let producerExpiry: Date | null = null;
    let claimedExpiry: Date | null = null;
    const ownerRelay = createWssReadRelay({
      db,
      gatewayId: ownerGatewayId,
      createListener: () =>
        new Client({ connectionString: database.databaseUrl }),
      readLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectUploadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchMultiWindowUploadLocal: async (_lease, relayRow, helpers) => {
        // Window 0 is ready on claim; claim -> verify -> ack -> wait for window 1 -> claim -> verify -> ack
        const first = await helpers.claimWindow(0);
        receivedWindows.push({
          index: first.windowIndex,
          offset: first.offset,
          length: first.bytes.byteLength,
          sha: sha256Hex(first.bytes),
        });
        expect(first.isFinal).toBe(false);
        await helpers.acknowledgeWindow({
          windowIndex: 0,
          nextOffset: MAX_OBJECT_RESPONSE_BYTES,
          isFinal: false,
        });

        const second = await helpers.waitAndClaimWindow(1);
        claimedExpiry = second.windowExpiresAt;
        receivedWindows.push({
          index: second.windowIndex,
          offset: second.offset,
          length: second.bytes.byteLength,
          sha: sha256Hex(second.bytes),
        });
        expect(second.isFinal).toBe(true);
        await helpers.acknowledgeWindow({
          windowIndex: 1,
          nextOffset: totalLength,
          isFinal: true,
        });

        return {
          status: 200,
          body: { objectId: relayRow.request.arguments[0], state: "available" },
        };
      },
    });
    const requesterRelay = createWssReadRelay({
      db,
      gatewayId: requesterGatewayId,
      createListener: () =>
        new Client({ connectionString: database.databaseUrl }),
      readLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectUploadLocal: async () => {
        throw new Error("unexpected");
      },
    });

    try {
      const readCalls: Array<{ offset: number; length: number }> = [];
      const reply = await requesterRelay.requestMultiWindowUpload(
        hostId,
        lease,
        {
          operation: "uploadRuntimeObject",
          arguments: [randomUUID()],
        },
        {
          totalLength,
          objectSha256,
          generation: 1,
          readWindow: async (offset, length) => {
            readCalls.push({ offset, length });
            if (offset === 0 && length === MAX_OBJECT_RESPONSE_BYTES) return w0Buf;
            if (offset === MAX_OBJECT_RESPONSE_BYTES && length === 1) {
              const [producer] = await db
                .select()
                .from(executionHostReadRelays)
                .where(eq(executionHostReadRelays.hostId, hostId));
              producerExpiry = producer.windowExpiresAt;
              await delay(25);
              return w1Buf;
            }
            throw new Error(`unexpected window ${offset}:${length}`);
          },
        },
      );
      expect(reply.status).toBe(200);
      expect(producerExpiry).not.toBeNull();
      expect(claimedExpiry).toEqual(producerExpiry);
      expect(readCalls).toEqual([
        { offset: 0, length: MAX_OBJECT_RESPONSE_BYTES },
        { offset: MAX_OBJECT_RESPONSE_BYTES, length: 1 },
      ]);
      expect(receivedWindows).toEqual([
        {
          index: 0,
          offset: 0,
          length: MAX_OBJECT_RESPONSE_BYTES,
          sha: sha256Hex(w0Buf),
        },
        {
          index: 1,
          offset: MAX_OBJECT_RESPONSE_BYTES,
          length: 1,
          sha: sha256Hex(w1Buf),
        },
      ]);

      // 2. Replica B death + failover: shut down ownerRelay so Replica B is dead,
      // then fail over connector lease to Replica C while Replica A is waiting -> fails fast!
      await ownerRelay.shutdown();
      const failoverStart = performance.now();
      const pendingFailover = requesterRelay.requestMultiWindowUpload(
        hostId,
        lease,
        {
          operation: "uploadRuntimeObject",
          arguments: [randomUUID()],
        },
        {
          totalLength: 1024,
          objectSha256: sha256Hex(Buffer.alloc(1024, 0x55)),
          generation: 1,
          readWindow: async () => Buffer.alloc(1024, 0x55),
        },
      );
      void pendingFailover.catch(() => undefined);
      // Wait briefly then simulate connector failover to Replica C (generation 2, new gatewayId)
      await delay(150);
      await db
        .update(executionHostDelivery)
        .set({
          gatewayId: failoverGatewayId,
          generation: 2n,
          sessionId: randomUUID(),
        })
        .where(eq(executionHostDelivery.hostId, hostId));

      await expect(pendingFailover).rejects.toMatchObject({
        details: { reason: "execution_host_lease_changed" },
      });
      // Must fail fast (well under 5 seconds, NOT waiting 120 s!)
      expect(performance.now() - failoverStart).toBeLessThan(5_000);
    } finally {
      await requesterRelay.shutdown();
      await ownerRelay.shutdown();
    }

    // 3. Replica A crash mid-window: expired window_expires_at retires relay & releases slot promptly!
    const deadOwnerId = randomUUID();
    const { hostId: host2, lease: lease2 } = await seedOutboundHostWithLease(db, {
      ownerGatewayId: deadOwnerId,
    });
    const stuckRelayId = randomUUID();
    const stuckAttemptId = randomUUID();
    const past = new Date(Date.now() - 2_000);
    const future = new Date(Date.now() + 100_000);
    await db.insert(executionHostReadRelays).values({
      id: stuckRelayId,
      hostId: host2,
      generation: 1n,
      sessionId: lease2.sessionId,
      ownerGatewayId: deadOwnerId,
      requesterGatewayId: "dead-replica-a",
      state: "running",
      request: {
        operation: "uploadRuntimeObject",
        arguments: [randomUUID()],
        multiWindow: {
          attemptId: stuckAttemptId,
          totalLength,
          objectSha256,
          generation: 1,
        },
      },
      transferBytes: null,
      transferClaimed: false,
      attemptId: stuckAttemptId,
      windowIndex: 1,
      windowOffset: BigInt(MAX_OBJECT_RESPONSE_BYTES),
      windowLength: null,
      windowSha256: null,
      windowState: "awaiting_producer",
      windowExpiresAt: past,
      createdAt: new Date(Date.now() - 25_000),
      expiresAt: future,
    });

    const reaperRelay = createWssReadRelay({
      db,
      gatewayId: deadOwnerId,
      readLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectUploadLocal: async () => {
        throw new Error("unexpected");
      },
    });
    try {
      await reaperRelay.expireStaleWindowRelays();
      const [after] = await db
        .select({ state: executionHostReadRelays.state })
        .from(executionHostReadRelays)
        .where(eq(executionHostReadRelays.id, stuckRelayId));
      expect(after?.state).toBe("failed");
    } finally {
      await reaperRelay.shutdown();
    }
  } finally {
    await database.stop();
  }
});

it("IT-SID-05(b): HTTPS-poll multi-window transfer delivers 0B, 8MiB+1, and 25MiB across two replicas with separate digests and fenced ACK progress", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "https_poll_multi_window",
  });
  const db = database.db;
  const ownerGatewayId = randomUUID();
  const requesterGatewayId = randomUUID();

  try {
    const { hostId, sessionId, privateKey, lease } =
      await seedOutboundHostWithLease(db, {
        ownerGatewayId,
        mode: "httpsPoll",
      });
    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const requesterRelay = createWssReadRelay({
      db,
      gatewayId: requesterGatewayId,
      createListener: () =>
        new Client({ connectionString: database.databaseUrl }),
      readLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectUploadLocal: async () => {
        throw new Error("unexpected");
      },
    });

    let previousPollNonce: string | undefined;
    async function pollFrames() {
      const pollNonce = randomUUID();
      const body = {
        sessionId,
        generation: "1",
        pollNonce,
        ...(previousPollNonce ? { previousPollNonce } : {}),
      };
      const auth = deliveryAuthorization(
        { sessionId, generation: "1" },
        "receive",
        Date.now(),
        body,
        privateKey,
      );
      previousPollNonce = pollNonce;
      const result = await receiveHttpsFrames(
        db,
        auth,
        body,
        AbortSignal.timeout(5_000),
      );
      return result.frames;
    }

    async function sendFrames(frames: unknown[]) {
      const body = { sessionId, generation: "1", frames };
      const auth = deliveryAuthorization(
        { sessionId, generation: "1" },
        "send",
        Date.now(),
        body,
        privateKey,
      );
      await acceptHttpsFrames(db, auth, body);
    }

    async function runHttpsMultiWindowCase(sizeBytes: number, checkDupAck = false) {
      const bytes = Buffer.alloc(sizeBytes, (sizeBytes % 239) + 3);
      const objectSha = sha256Hex(bytes);
      const objectId = randomUUID();
      const commandId = randomUUID();
      const createdAt = new Date(Date.now() - 5_000);
      await db.transaction(async (tx) => {
        await tx.insert(executionRuntimeObjects).values({
          id: objectId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "attachment",
          logicalName: `https-${sizeBytes}.bin`,
          mimeType: "application/octet-stream",
          retentionClass: "run",
          generation: 1,
          state: "pending",
          declaredSizeBytes: BigInt(sizeBytes),
          declaredSha256: objectSha,
          createdAt,
        });
        await tx.insert(executionCommands).values({
          id: commandId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "runtime_object.upload",
          state: "delivering",
          attempts: 1,
          maxAttempts: 3,
          targetSessionId: objectId,
          payload: {
            objectId,
            generation: 1,
            sizeBytes,
            sha256: objectSha,
          },
          deliveringSince: createdAt,
          createdAt,
          updatedAt: createdAt,
        });
      });

      const uploadPromise = requesterRelay.requestMultiWindowUpload(
        hostId,
        lease,
        { operation: "uploadRuntimeObject", arguments: [commandId] },
        {
          totalLength: sizeBytes,
          objectSha256: objectSha,
          generation: 1,
          assignmentId: assignment.id,
          commandAttempts: 1,
          readWindow: async (offset, length) =>
            bytes.subarray(offset, offset + length),
        },
      );

      const assembled = Buffer.alloc(sizeBytes);
      let correlationId = "";
      let windowsReceived = 0;

      // Poll initial [window_offer, command]
      const initialFrames = await pollFrames();
      expect(initialFrames.length).toBe(2);
      let offer = initialFrames[0] as ObjectWindowOffer;
      expect(offer.kind).toBe("window_offer");
      expect(initialFrames[1]).toMatchObject({ kind: "command" });
      correlationId = offer.correlationId;

      for (;;) {
        const offsetNum = Number(offer.payload.offset);
        const expected = buildWindowDownloadHeaders({
          offset: offsetNum,
          length: offer.payload.length,
          totalLength: sizeBytes,
          generation: 1,
          windowSha256: offer.payload.windowSha256,
          objectSha256: objectSha,
        });
        const downloadReq = new Request(
          `https://web.example.test/api/execution-host/v1/transfers/${offer.payload.transferId}`,
          {
            method: "GET",
            headers: {
              authorization: objectWindowDownloadAuthorization(
                offer,
                expected.range,
                expected.etag,
                privateKey,
              ),
              "if-match": expected.etag,
              ...(expected.range ? { range: expected.range } : {}),
            },
          },
        );
        const downloaded = await downloadHttpsInputRange(
          db,
          downloadReq,
          offer.payload.transferId,
        );
        expect(downloaded.bytes.byteLength).toBe(offer.payload.length);
        expect(downloaded.contentDigest).toBe(
          objectDigest(offer.payload.windowSha256),
        );
        expect(downloaded.reprDigest).toBe(objectDigest(objectSha));
        expect(downloaded.etag).toBe(objectEtag(1, objectSha));
        if (sizeBytes === 0) {
          expect(downloaded.contentRange).toBeNull();
        } else if (sizeBytes > MAX_OBJECT_RESPONSE_BYTES) {
          expect(downloaded.contentDigest).not.toBe(downloaded.reprDigest);
        }
        downloaded.bytes.copy(assembled, offsetNum);
        windowsReceived += 1;

        const ackFrame = {
          sessionId,
          generation: "1",
          correlationId,
          kind: "window_ack",
          payload: {
            attemptId: offer.payload.attemptId,
            transferId: offer.payload.transferId,
            windowIndex: offer.payload.windowIndex,
            offset: offer.payload.offset,
            length: offer.payload.length,
            windowSha256: offer.payload.windowSha256,
            status: "accepted" as const,
          },
        };
        await sendFrames([ackFrame]);

        const [afterAck] = await db
          .select({ updatedAt: executionCommands.updatedAt })
          .from(executionCommands)
          .where(eq(executionCommands.id, commandId));
        expect(afterAck!.updatedAt.getTime()).toBeGreaterThan(
          createdAt.getTime(),
        );

        if (checkDupAck && windowsReceived === 1) {
          const stamped = afterAck!.updatedAt.getTime();
          await delay(25);
          // Duplicate ACK MUST NOT bump execution_commands.updated_at!
          await sendFrames([ackFrame]);
          const [afterDup] = await db
            .select({ updatedAt: executionCommands.updatedAt })
            .from(executionCommands)
            .where(eq(executionCommands.id, commandId));
          expect(afterDup!.updatedAt.getTime()).toBe(stamped);
        }

        const isFinal =
          sizeBytes === 0
            ? true
            : offsetNum + offer.payload.length === sizeBytes;
        if (isFinal) break;

        // Poll standalone continuation window_offer (no paired command frame!)
        const nextFrames = await pollFrames();
        expect(nextFrames).toHaveLength(1);
        offer = nextFrames[0] as ObjectWindowOffer;
        expect(offer.kind).toBe("window_offer");
        expect(offer.payload.windowIndex).toBe(windowsReceived);
      }

      // Send final reply
      const nowIso = new Date().toISOString();
      await sendFrames([
        {
          kind: "reply",
          sessionId,
          generation: "1",
          correlationId,
          payload: {
            operation: "uploadRuntimeObject",
            result: {
              status: 200,
              body: {
                objectId,
                generation: 1,
                state: "available",
                kind: "attachment",
                logicalName: `https-${sizeBytes}.bin`,
                mimeType: "application/octet-stream",
                retentionClass: "run",
                sizeBytes,
                sha256: objectSha,
                createdAt: nowIso,
                sealedAt: nowIso,
                expiresAt: null,
                deletedAt: null,
              },
            },
          },
        },
      ]);

      const finalReply = await uploadPromise;
      expect(finalReply.status).toBe(200);
      expect(sha256Hex(assembled)).toBe(objectSha);
    }

    try {
      await runHttpsMultiWindowCase(0);
      await runHttpsMultiWindowCase(MAX_OBJECT_RESPONSE_BYTES + 1, true);
      await runHttpsMultiWindowCase(MAX_LOGICAL_OBJECT_BYTES);
    } finally {
      await requesterRelay.shutdown();
    }
  } finally {
    await database.stop();
  }
}, 60_000);

it("IT-EDGE-RPC-02 IT-SID-05(c): recovery preserves healthy >60s multi-window uploads via fenced verified progress while expiring dead/120s-elapsed attempts", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "recovery_mw_progress",
  });
  const db = database.db;

  try {
    const { hostId } = await seedOutboundHostWithLease(db, {
      ownerGatewayId: randomUUID(),
      mode: "httpsPoll",
    });
    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const now = new Date();
    const healthyCmdId = randomUUID();
    const expired120CmdId = randomUUID();
    const racingCmdId = randomUUID();
    const wrongOwnerId = randomUUID();
    const makeObjectAndCmd = async (
      cmdId: string,
      deliveringSince: Date,
      updatedAt: Date,
    ) => {
      const objectId = randomUUID();
      await db.transaction(async (tx) => {
        await tx.insert(executionRuntimeObjects).values({
          id: objectId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "attachment",
          logicalName: "large.bin",
          mimeType: "application/octet-stream",
          retentionClass: "run",
          generation: 1,
          state: "pending",
          declaredSizeBytes: BigInt(MAX_LOGICAL_OBJECT_BYTES),
          declaredSha256: "c".repeat(64),
          createdAt: deliveringSince,
        });
        await tx.insert(executionCommands).values({
          id: cmdId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "runtime_object.upload",
          state: "delivering",
          attempts: 1,
          maxAttempts: 3,
          targetSessionId: objectId,
          payload: {
            objectId,
            generation: 1,
            sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
            sha256: "c".repeat(64),
          },
          deliveringSince,
          createdAt: deliveringSince,
          updatedAt,
        });
      });
    };

    // 1. Healthy upload: started 75s ago (>60s!), verified window_ack updatedAt 10s ago -> MUST stay delivering!
    await makeObjectAndCmd(
      healthyCmdId,
      new Date(now.getTime() - 75_000),
      new Date(now.getTime() - 10_000),
    );
    // 2. Fixed-deadline expired upload: started 125s ago (>120s!), even if updatedAt was 10s ago -> MUST requeue!
    await makeObjectAndCmd(
      expired120CmdId,
      new Date(now.getTime() - 125_000),
      new Date(now.getTime() - 10_000),
    );
    // Earlier WSS writers persisted a PostgreSQL timestamp with microseconds.
    await db
      .update(executionCommands)
      .set({
        updatedAt: sql`${executionCommands.updatedAt} + interval '456 microseconds'`,
      })
      .where(eq(executionCommands.id, expired120CmdId));
    // 3. Race between recovery and a verified advancing window_ack:
    //    looks stale initially (75s ago), but updatedAt advances during getCommandReceipt -> CAS MUST NOT requeue!
    await makeObjectAndCmd(
      racingCmdId,
      new Date(now.getTime() - 75_000),
      new Date(now.getTime() - 65_000),
    );

    await makeObjectAndCmd(wrongOwnerId, new Date(now.getTime() - 125_000), now);
    const stubTransport = {
      getCommandReceipt: async (cmdId: string) => {
        if (cmdId === racingCmdId) {
          // Simulate a racing verified window_ack bumping updated_at while recovery queries receipt
          await db
            .update(executionCommands)
            .set({ updatedAt: new Date(now.getTime() - 1_000) })
            .where(eq(executionCommands.id, racingCmdId));
        }
        return inactiveUploadReceipt(
          cmdId,
          runId,
          cmdId === wrongOwnerId ? assignment.epoch + 1 : assignment.epoch,
        );
      },
    };

    registerApplicationLifecycle({
      quiesce: () => undefined,
      drain: async () => undefined,
      outboundExecutionHostTransport: () => stubTransport as never,
    });
    try {
      const summary = await recoverExecutionCommands({
        db,
        transport: stubTransport as never,
        now: () => now,
      });
      expect(summary.errors).toEqual([expect.stringContaining(wrongOwnerId)]);
    } finally {
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for("maister.application-lifecycle.v1")
      ];
    }

    const rows = await db
      .select({ id: executionCommands.id, state: executionCommands.state })
      .from(executionCommands);
    const byId = new Map(rows.map((r) => [r.id, r.state]));
    expect(byId.get(healthyCmdId)).toBe("delivering");
    expect(byId.get(expired120CmdId)).toBe("queued");
    expect(byId.get(racingCmdId)).toBe("delivering");
    expect(byId.get(wrongOwnerId)).toBe("delivering");
  } finally {
    await database.stop();
  }
}, 45_000);

it("IT-SID-05(d): real >60s throttled 25 MiB HTTPS-poll upload survives active recovery sweep under one command and attempt", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "https_throttled_65s",
  });
  const db = database.db;
  const ownerGatewayId = randomUUID();
  const requesterGatewayId = randomUUID();

  try {
    const { hostId, sessionId, privateKey, lease } =
      await seedOutboundHostWithLease(db, {
        ownerGatewayId,
        mode: "httpsPoll",
      });
    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const bytes = Buffer.alloc(MAX_LOGICAL_OBJECT_BYTES, 0x7a);
    const objectSha = sha256Hex(bytes);
    const objectId = randomUUID();
    const commandId = randomUUID();
    const startedAt = new Date();

    await db.transaction(async (tx) => {
      await tx.insert(executionRuntimeObjects).values({
        id: objectId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "attachment",
        logicalName: "slow-25mib.bin",
        mimeType: "application/octet-stream",
        retentionClass: "run",
        generation: 1,
        state: "pending",
        declaredSizeBytes: BigInt(MAX_LOGICAL_OBJECT_BYTES),
        declaredSha256: objectSha,
        createdAt: startedAt,
      });
      await tx.insert(executionCommands).values({
        id: commandId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "runtime_object.upload",
        state: "delivering",
        attempts: 1,
        maxAttempts: 3,
        targetSessionId: objectId,
        payload: {
          objectId,
          generation: 1,
          sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
          sha256: objectSha,
        },
        deliveringSince: startedAt,
        createdAt: startedAt,
        updatedAt: startedAt,
      });
    });

    const requesterRelay = createWssReadRelay({
      db,
      gatewayId: requesterGatewayId,
      createListener: () =>
        new Client({ connectionString: database.databaseUrl }),
      readLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unexpected");
      },
      dispatchObjectUploadLocal: async () => {
        throw new Error("unexpected");
      },
    });

    let previousPollNonce: string | undefined;
    const pollFrames = async () => {
      const pollNonce = randomUUID();
      const body = {
        sessionId,
        generation: "1",
        pollNonce,
        ...(previousPollNonce ? { previousPollNonce } : {}),
      };
      const auth = deliveryAuthorization(
        { sessionId, generation: "1" },
        "receive",
        Date.now(),
        body,
        privateKey,
      );
      previousPollNonce = pollNonce;
      return (
        await receiveHttpsFrames(db, auth, body, AbortSignal.timeout(10_000))
      ).frames;
    };
    const sendFrames = async (frames: unknown[]) => {
      const body = { sessionId, generation: "1", frames };
      const auth = deliveryAuthorization(
        { sessionId, generation: "1" },
        "send",
        Date.now(),
        body,
        privateKey,
      );
      await acceptHttpsFrames(db, auth, body);
    };

    try {
      // Pace production at ~16.5s per window (4 windows => ~66s total, each window < 20s, each ticket < 15s)
      const uploadPromise = requesterRelay.requestMultiWindowUpload(
        hostId,
        lease,
        { operation: "uploadRuntimeObject", arguments: [commandId] },
        {
          totalLength: MAX_LOGICAL_OBJECT_BYTES,
          objectSha256: objectSha,
          generation: 1,
          assignmentId: assignment.id,
          commandAttempts: 1,
          readWindow: async (offset, length) => {
            if (offset > 0) await delay(8_000);
            return bytes.subarray(offset, offset + length);
          },
        },
      );

      let frames = await pollFrames();
      let offer = frames[0] as ObjectWindowOffer;
      const correlationId = offer.correlationId;
      let recoveryRanPast60s = false;

      for (let idx = 0; idx < 4; idx++) {
        // Keep lease alive across >60s transfer
        await db
          .update(executionHostDelivery)
          .set({
            lastContactAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(executionHostDelivery.hostId, hostId));

        // Pace download + ack to ~10s per window (well inside 15s ticket & 20s window deadlines)
        await delay(9_000);
        const offsetNum = Number(offer.payload.offset);
        const expected = buildWindowDownloadHeaders({
          offset: offsetNum,
          length: offer.payload.length,
          totalLength: MAX_LOGICAL_OBJECT_BYTES,
          generation: 1,
          windowSha256: offer.payload.windowSha256,
          objectSha256: objectSha,
        });
        const downloadReq = new Request(
          `https://web.example.test/api/execution-host/v1/transfers/${offer.payload.transferId}`,
          {
            method: "GET",
            headers: {
              authorization: objectWindowDownloadAuthorization(
                offer,
                expected.range,
                expected.etag,
                privateKey,
              ),
              "if-match": expected.etag,
              ...(expected.range ? { range: expected.range } : {}),
            },
          },
        );
        const downloaded = await downloadHttpsInputRange(
          db,
          downloadReq,
          offer.payload.transferId,
        );
        expect(downloaded.bytes.byteLength).toBe(offer.payload.length);

        await sendFrames([
          {
            sessionId,
            generation: "1",
            correlationId,
            kind: "window_ack",
            payload: {
              attemptId: offer.payload.attemptId,
              transferId: offer.payload.transferId,
              windowIndex: offer.payload.windowIndex,
              offset: offer.payload.offset,
              length: offer.payload.length,
              windowSha256: offer.payload.windowSha256,
              status: "accepted",
            },
          },
        ]);

        // Once wall-clock elapsed exceeds 60s, run real recoverExecutionCommands mid-transfer!
        if (idx === 3) {
          const elapsedMs = Date.now() - startedAt.getTime();
          if (elapsedMs < 61_000) {
            await delay(61_500 - elapsedMs);
          }
          registerApplicationLifecycle({
            quiesce: () => undefined,
            drain: async () => undefined,
            outboundExecutionHostTransport: () =>
              ({
                getCommandReceipt: async () =>
                  inactiveUploadReceipt(commandId, runId, assignment.epoch),
              }) as never,
          });
          try {
            await recoverExecutionCommands({
              db: db as never,
            });
          } finally {
            delete (globalThis as Record<symbol, unknown>)[
              Symbol.for("maister.application-lifecycle.v1")
            ];
          }
          recoveryRanPast60s = true;
          const [cmdAfterRecovery] = await db
            .select({
              state: executionCommands.state,
              attempts: executionCommands.attempts,
            })
            .from(executionCommands)
            .where(eq(executionCommands.id, commandId));
          expect(cmdAfterRecovery).toEqual({ state: "delivering", attempts: 1 });
          break;
        }

        frames = await pollFrames();
        offer = frames[0] as ObjectWindowOffer;
      }

      expect(recoveryRanPast60s).toBe(true);
      expect(Date.now() - startedAt.getTime()).toBeGreaterThanOrEqual(61_000);
      const nowIso = new Date().toISOString();
      await sendFrames([
        {
          kind: "reply",
          sessionId,
          generation: "1",
          correlationId,
          payload: {
            operation: "uploadRuntimeObject",
            result: {
              status: 200,
              body: {
                objectId,
                generation: 1,
                state: "available",
                kind: "attachment",
                logicalName: "slow-25mib.bin",
                mimeType: "application/octet-stream",
                retentionClass: "run",
                sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
                sha256: objectSha,
                createdAt: nowIso,
                sealedAt: nowIso,
                expiresAt: null,
                deletedAt: null,
              },
            },
          },
        },
      ]);
      const finalReply = await uploadPromise;
      expect(finalReply.status).toBe(200);
    } finally {
      await requesterRelay.shutdown();
    }
  } finally {
    await database.stop();
  }
}, 180_000);

it("IT-SID-05(h): fenced window_ack progress ignores stale attempt/assignment and never bumps attempt 2", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "https_fenced_ack_progress",
  });
  try {
    const db = database.db;
    const ownerGatewayId = "https-owner-gw";
    const { hostId, sessionId, privateKey, lease } =
      await seedOutboundHostWithLease(db, {
        ownerGatewayId,
        mode: "httpsPoll",
      });
    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as never, { runId, hostId, reason: "launch" }),
    );
    const requesterRelay = createWssReadRelay({
      db: db as never,
      gatewayId: "requester-gw",
      readLocal: async () => {
        throw new Error("unused");
      },
      dispatchLedgerCommandLocal: async () => {
        throw new Error("unused");
      },
      dispatchRunnerCheckLocal: async () => {
        throw new Error("unused");
      },
      dispatchBindingLocal: async () => {
        throw new Error("unused");
      },
      dispatchObjectReadLocal: async () => {
        throw new Error("unused");
      },
      dispatchObjectUploadLocal: async () => {
        throw new Error("unused");
      },
    });
    const sizeBytes = MAX_OBJECT_RESPONSE_BYTES + 1;
    const bytes = Buffer.alloc(sizeBytes, 0x33);
    const objectSha = sha256Hex(bytes);
    const objectId = randomUUID();
    const commandId = randomUUID();
    const oldUpdatedAt = new Date(Date.now() - 45_000);

    await db.transaction(async (tx) => {
      await tx.insert(executionRuntimeObjects).values({
        id: objectId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "attachment",
        logicalName: "fenced.bin",
        mimeType: "application/octet-stream",
        retentionClass: "run",
        generation: 1,
        state: "pending",
        declaredSizeBytes: BigInt(sizeBytes),
        declaredSha256: objectSha,
        createdAt: oldUpdatedAt,
      });
      await tx.insert(executionCommands).values({
        id: commandId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "runtime_object.upload",
        state: "delivering",
        attempts: 1,
        maxAttempts: 3,
        driverless: false,
        targetSessionId: objectId,
        payload: { objectId, generation: 1, sizeBytes, sha256: objectSha },
        deliveringSince: oldUpdatedAt,
        createdAt: oldUpdatedAt,
        updatedAt: oldUpdatedAt,
      });
    });

    const pollFrames = async () => {
      const body = { sessionId, generation: "1", pollNonce: randomUUID() };
      const auth = deliveryAuthorization(
        { sessionId, generation: "1" },
        "receive",
        Date.now(),
        body,
        privateKey,
      );
      return (
        await receiveHttpsFrames(db, auth, body, AbortSignal.timeout(10_000))
      ).frames;
    };
    const sendFrames = async (frames: unknown[]) => {
      const body = { sessionId, generation: "1", frames };
      const auth = deliveryAuthorization(
        { sessionId, generation: "1" },
        "send",
        Date.now(),
        body,
        privateKey,
      );
      await acceptHttpsFrames(db, auth, body);
    };

    try {
      const uploadPromise = requesterRelay.requestMultiWindowUpload(
        hostId,
        lease,
        { operation: "uploadRuntimeObject", arguments: [commandId] },
        {
          totalLength: sizeBytes,
          objectSha256: objectSha,
          generation: 1,
          assignmentId: assignment.id,
          commandAttempts: 1,
          readWindow: async (offset, length) =>
            bytes.subarray(offset, offset + length),
        },
      );
      void uploadPromise.catch(() => undefined);

      const frames = await pollFrames();
      const offer = frames[0] as ObjectWindowOffer;
      expect(offer.kind).toBe("window_offer");

      const expected = buildWindowDownloadHeaders({
        offset: Number(offer.payload.offset),
        length: offer.payload.length,
        totalLength: sizeBytes,
        generation: 1,
        windowSha256: offer.payload.windowSha256,
        objectSha256: objectSha,
      });
      const downloadReq = new Request(
        `https://web.example.test/api/execution-host/v1/transfers/${offer.payload.transferId}`,
        {
          method: "GET",
          headers: {
            authorization: objectWindowDownloadAuthorization(
              offer,
              expected.range,
              expected.etag,
              privateKey,
            ),
            "if-match": expected.etag,
            ...(expected.range ? { range: expected.range } : {}),
          },
        },
      );
      await downloadHttpsInputRange(db, downloadReq, offer.payload.transferId);

      // A failure for another ticket in the same attempt cannot cancel this window.
      await sendFrames([
        {
          sessionId,
          generation: "1",
          correlationId: offer.correlationId,
          kind: "window_ack",
          payload: {
            attemptId: offer.payload.attemptId,
            transferId: randomUUID(),
            windowIndex: offer.payload.windowIndex,
            offset: offer.payload.offset,
            length: offer.payload.length,
            windowSha256: offer.payload.windowSha256,
            status: "failed",
            reason: "transfer_interrupted",
          },
        },
      ]);
      const [claimed] = await db
        .select({ state: executionHostReadRelays.state })
        .from(executionHostReadRelays)
        .where(eq(executionHostReadRelays.id, offer.correlationId));
      expect(claimed?.state).toBe("running");

      // Simulate recovery requeue + attempt 2 entering delivering before attempt 1's late window_ack arrives.
      await db
        .update(executionCommands)
        .set({ attempts: 2, updatedAt: oldUpdatedAt })
        .where(eq(executionCommands.id, commandId));

      await sendFrames([
        {
          sessionId,
          generation: "1",
          correlationId: offer.correlationId,
          kind: "window_ack",
          payload: {
            attemptId: offer.payload.attemptId,
            transferId: offer.payload.transferId,
            windowIndex: offer.payload.windowIndex,
            offset: offer.payload.offset,
            length: offer.payload.length,
            windowSha256: offer.payload.windowSha256,
            status: "accepted",
          },
        },
      ]);

      const [cmdAfterStaleAck] = await db
        .select({
          attempts: executionCommands.attempts,
          updatedAt: executionCommands.updatedAt,
        })
        .from(executionCommands)
        .where(eq(executionCommands.id, commandId));
      expect(cmdAfterStaleAck?.attempts).toBe(2);
      expect(cmdAfterStaleAck?.updatedAt.getTime()).toBe(
        oldUpdatedAt.getTime(),
      );
    } finally {
      await requesterRelay.shutdown();
    }
  } finally {
    await database.stop();
  }
}, 60_000);

it("IT-SID-05(i): WSS multi-window upload returns early connector error immediately, bounds missing final reply to 20s, and never leaks pending slots", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "wss_mw_final_reply_cleanup",
  });
  const gateway = createExecutionHostWssGateway(database.db as never);
  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket, head) => {
    void gateway.upgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const wsUrl = `ws://127.0.0.1:${address.port}/api/execution-host/v1/channel`;

  let clientWs: WebSocket | undefined;
  try {
    const db = database.db;
    const hostId = randomUUID();
    const offerId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 120_000);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pubKey = publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url");
    const hostKey = `eh_${hostId.replace(/-/g, "").slice(0, 24)}`;
    const bootId = `boot-${hostId.slice(0, 8)}`;
    const storeId = `store-${hostId.slice(0, 8)}`;
    const effectiveOperations = [
      "capabilities",
      "uploadRuntimeObject",
      MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
    ];

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionHosts).values({
        id: hostId,
        kind: "outbound",
        hostKey,
        displayName: "WSS Final Reply Host",
        transport: { kind: "outbound" },
        capabilities: {},
        readiness: "ready",
        registeredAt: now,
        updatedAt: now,
      });
      await tx.insert(executionHostEnrollments).values({
        hostId,
        instanceId: randomUUID(),
        storeId,
        enrolledAt: now,
      });
      await tx.insert(executionHostCredentials).values({
        id: randomUUID(),
        hostId,
        generation: 1n,
        publicKey: pubKey,
        keyFingerprint: createHash("sha256").update(pubKey).digest("hex"),
        state: "active",
        createdAt: now,
      });
      await tx.insert(executionHostSessionOffers).values({
        id: offerId,
        hostId,
        credentialGeneration: 1n,
        attemptId: randomUUID(),
        mode: "wss",
        hello: {
          wireVersion: 1,
          bootId,
          storeId,
          supportedWireVersions: [1],
          capabilities: effectiveOperations,
          transportMode: "wss",
          successorPublicKey: pubKey,
        } as never,
        helloDigest: "a".repeat(64),
        wireVersion: 1,
        effectiveOperations,
        expiresAt,
      });
    });

    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as never, { runId, hostId, reason: "launch" }),
    );

    clientWs = new WebSocket(wsUrl, EXECUTION_HOST_CONTROL_PROTOCOL, {
      headers: { authorization: `Bearer eho1.${offerId}` },
    });
    await new Promise<void>((resolve, reject) => {
      clientWs!.once("open", () => resolve());
      clientWs!.once("error", reject);
    });
    const [attachedOffer] = await db
      .select({
        attachmentId: executionHostSessionOffers.attachmentId,
        gatewayId: executionHostSessionOffers.gatewayId,
        attemptId: executionHostSessionOffers.attemptId,
      })
      .from(executionHostSessionOffers)
      .where(eq(executionHostSessionOffers.id, offerId));
    expect(attachedOffer?.attachmentId).toBeTruthy();
    expect(attachedOffer?.gatewayId).toBeTruthy();
    await db.insert(executionHostDelivery).values({
      hostId,
      generation: 1n,
      credentialGeneration: 1n,
      sessionId: randomUUID(),
      bootId,
      gatewayId: attachedOffer!.gatewayId!,
      mode: "wss",
      wireVersion: 1,
      effectiveOperations,
      attemptId: attachedOffer!.attemptId,
      attemptDigest: "a".repeat(64),
      successorPublicKey: pubKey,
      attachmentId: attachedOffer!.attachmentId!,
      pollNonce: null,
      expiresAt,
      lastContactAt: now,
      closedAt: null,
    });

    const seedEmptyUploadCommand = async () => {
      const objectId = randomUUID();
      const commandId = randomUUID();
      const emptySha = sha256Hex(Buffer.alloc(0));
      await db.transaction(async (tx) => {
        await tx.insert(executionRuntimeObjects).values({
          id: objectId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "attachment",
          logicalName: "empty.bin",
          mimeType: "application/octet-stream",
          retentionClass: "run",
          generation: 1,
          state: "pending",
          declaredSizeBytes: 0n,
          declaredSha256: emptySha,
          createdAt: now,
        });
        await tx.insert(executionCommands).values({
          id: commandId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "runtime_object.upload",
          state: "delivering",
          attempts: 1,
          maxAttempts: 3,
          driverless: false,
          targetSessionId: objectId,
          payload: { objectId, generation: 1, sizeBytes: 0, sha256: emptySha },
          deliveringSince: now,
          createdAt: now,
          updatedAt: now,
        });
      });
      return { objectId, commandId };
    };

    // Case 1 (Non-Blocking #2): connector returns early HTTP 409 reply before claiming window 0 -> returns immediately (<3s, not 15s timeout!).
    let mode:
      "early_error" | "interrupted" | "hang_final_reply" | "capabilities" =
      "early_error";
    const pendingOffers = new Map<string, ObjectWindowOffer>();
    clientWs.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        kind: string;
        sessionId: string;
        generation: string;
        correlationId: string;
        payload: Record<string, unknown>;
      };
      if (frame.kind === "window_offer") {
        pendingOffers.set(frame.correlationId, frame as unknown as ObjectWindowOffer);
        return;
      }
      if (frame.kind !== "command") return;
      const op = frame.payload.operation as string;
      if (op === "capabilities") {
        clientWs!.send(
          JSON.stringify({
            kind: "reply",
            sessionId: frame.sessionId,
            generation: frame.generation,
            correlationId: frame.correlationId,
            payload: {
              operation: "capabilities",
              result: {
                status: 200,
                body: {
                  dataPlaneVersion: "execution-host-data-plane.v1",
                  hostKey,
                  bootId,
                  storeId,
                  eventStream: true,
                  asyncPrompt: true,
                  runtimeObjects: true,
                  limits: {
                    maxEventBytes: 1_048_576,
                    maxObjectBytes: 26_214_400,
                    maxReplayBatch: 500,
                  },
                },
              },
            },
          }),
        );
        return;
      }
      if (
        op === "uploadRuntimeObject" &&
        (mode === "early_error" || mode === "interrupted")
      ) {
        clientWs!.send(
          JSON.stringify({
            kind: "reply",
            sessionId: frame.sessionId,
            generation: frame.generation,
            correlationId: frame.correlationId,
            payload: {
              operation: "uploadRuntimeObject",
              result:
                mode === "interrupted"
                  ? {
                      status: 502,
                      body: {
                        reason: "upload_transfer_failed",
                        message: "The runtime object upload transfer failed",
                      },
                    }
                  : {
                      status: 409,
                      body: {
                        code: "CONFLICT",
                        message: "early refusal",
                        details: { reason: "command_in_progress" },
                      },
                    },
            },
          }),
        );
        return;
      }
      if (op === "uploadRuntimeObject" && mode === "hang_final_reply") {
        const offer = pendingOffers.get(frame.correlationId);
        if (!offer) return;
        const dataWs = new WebSocket(wsUrl, OBJECT_DATA_PROTOCOL, {
          headers: {
            authorization: objectWindowWssAuthorization(offer, privateKey),
          },
        });
        dataWs.once("close", () => {
          // Send final window_ack, then intentionally NEVER send final `reply`!
          clientWs!.send(
            JSON.stringify({
              kind: "window_ack",
              sessionId: frame.sessionId,
              generation: frame.generation,
              correlationId: frame.correlationId,
              payload: {
                attemptId: offer.payload.attemptId,
                transferId: offer.payload.transferId,
                windowIndex: 0,
                offset: "0",
                length: 0,
                windowSha256: offer.payload.windowSha256,
                status: "accepted",
              },
            }),
          );
        });
      }
    });

    const cmd1 = await seedEmptyUploadCommand();
    const t0 = Date.now();
    await expect(
      gateway.uploadRuntimeObject(hostId, cmd1.commandId, Buffer.alloc(0)),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "command_receipt_pending" },
    });
    expect(Date.now() - t0).toBeLessThan(3_000);

    mode = "interrupted";
    const interrupted = await seedEmptyUploadCommand();
    await expect(
      gateway.uploadRuntimeObject(
        hostId,
        interrupted.commandId,
        Buffer.alloc(0),
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { transport: "unknown_outcome" },
    });

    // Case 2 (Blocking #2): missing final reply after final window_ack expires at 20s (not 120s!) and cleans up reader.pending.
    mode = "hang_final_reply";
    const cmd2 = await seedEmptyUploadCommand();
    const t1 = Date.now();
    await expect(
      gateway.uploadRuntimeObject(hostId, cmd2.commandId, Buffer.alloc(0)),
    ).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
    const elapsedMs = Date.now() - t1;
    expect(elapsedMs).toBeGreaterThanOrEqual(19_500);
    expect(elapsedMs).toBeLessThan(26_000);

    // Follow-up control read on the exact same WSS connection succeeds cleanly (no slot leak / socket still healthy).
    mode = "capabilities";
    const caps = await gateway.read(hostId, {
      operation: "capabilities",
      arguments: [],
    });
    expect(caps.status).toBe(200);
  } finally {
    clientWs?.close();
    await gateway.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await database.stop();
  }
}, 60_000);

it("IT-SID-05(j): real >60s throttled 25 MiB WSS multi-window upload survives active recoverExecutionCommands under one command and attempt (H2)", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "wss_throttled_65s",
  });
  const gateway = createExecutionHostWssGateway(database.db as never);
  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket, head) => {
    void gateway.upgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const wsUrl = `ws://127.0.0.1:${address.port}/api/execution-host/v1/channel`;

  let clientWs: WebSocket | undefined;
  try {
    const db = database.db;
    const hostId = randomUUID();
    const offerId = randomUUID();
    const startedAt = new Date();
    const expiresAt = new Date(startedAt.getTime() + 180_000);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pubKey = publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url");
    const bootId = `boot-${hostId.slice(0, 8)}`;
    const storeId = `store-${hostId.slice(0, 8)}`;
    const effectiveOperations = [
      "capabilities",
      "uploadRuntimeObject",
      MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
    ];

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionHosts).values({
        id: hostId,
        kind: "outbound",
        hostKey: `eh_${hostId.replace(/-/g, "").slice(0, 24)}`,
        displayName: "WSS Slow 25MiB Host",
        transport: { kind: "outbound" },
        capabilities: {},
        readiness: "ready",
        registeredAt: startedAt,
        updatedAt: startedAt,
      });
      await tx.insert(executionHostEnrollments).values({
        hostId,
        instanceId: randomUUID(),
        storeId,
        enrolledAt: startedAt,
      });
      await tx.insert(executionHostCredentials).values({
        id: randomUUID(),
        hostId,
        generation: 1n,
        publicKey: pubKey,
        keyFingerprint: createHash("sha256").update(pubKey).digest("hex"),
        state: "active",
        createdAt: startedAt,
      });
      await tx.insert(executionHostSessionOffers).values({
        id: offerId,
        hostId,
        credentialGeneration: 1n,
        attemptId: randomUUID(),
        mode: "wss",
        hello: {
          wireVersion: 1,
          bootId,
          storeId,
          supportedWireVersions: [1],
          capabilities: effectiveOperations,
          transportMode: "wss",
          successorPublicKey: pubKey,
        } as never,
        helloDigest: "a".repeat(64),
        wireVersion: 1,
        effectiveOperations,
        expiresAt,
      });
    });

    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as never, { runId, hostId, reason: "launch" }),
    );

    clientWs = new WebSocket(wsUrl, EXECUTION_HOST_CONTROL_PROTOCOL, {
      headers: { authorization: `Bearer eho1.${offerId}` },
    });
    await new Promise<void>((resolve, reject) => {
      clientWs!.once("open", () => resolve());
      clientWs!.once("error", reject);
    });
    const [attachedOffer] = await db
      .select({
        attachmentId: executionHostSessionOffers.attachmentId,
        gatewayId: executionHostSessionOffers.gatewayId,
        attemptId: executionHostSessionOffers.attemptId,
      })
      .from(executionHostSessionOffers)
      .where(eq(executionHostSessionOffers.id, offerId));
    const sessionId = randomUUID();
    await db.insert(executionHostDelivery).values({
      hostId,
      generation: 1n,
      credentialGeneration: 1n,
      sessionId,
      bootId,
      gatewayId: attachedOffer!.gatewayId!,
      mode: "wss",
      wireVersion: 1,
      effectiveOperations,
      attemptId: attachedOffer!.attemptId,
      attemptDigest: "a".repeat(64),
      successorPublicKey: pubKey,
      attachmentId: attachedOffer!.attachmentId!,
      pollNonce: null,
      expiresAt,
      lastContactAt: startedAt,
      closedAt: null,
    });

    const bytes = Buffer.alloc(MAX_LOGICAL_OBJECT_BYTES, 0x6b);
    const objectSha = sha256Hex(bytes);
    const objectId = randomUUID();
    const commandId = randomUUID();
    await db.transaction(async (tx) => {
      await tx.insert(executionRuntimeObjects).values({
        id: objectId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "attachment",
        logicalName: "slow-wss-25mib.bin",
        mimeType: "application/octet-stream",
        retentionClass: "run",
        generation: 1,
        state: "pending",
        declaredSizeBytes: BigInt(MAX_LOGICAL_OBJECT_BYTES),
        declaredSha256: objectSha,
        createdAt: startedAt,
      });
      await tx.insert(executionCommands).values({
        id: commandId,
        runId,
        executionHostId: hostId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "runtime_object.upload",
        state: "delivering",
        attempts: 1,
        maxAttempts: 3,
        driverless: false,
        targetSessionId: objectId,
        payload: {
          objectId,
          generation: 1,
          sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
          sha256: objectSha,
        },
        deliveringSince: startedAt,
        createdAt: startedAt,
        updatedAt: startedAt,
      });
    });

    const assembled = createHash("sha256");
    let receivedBytes = 0;
    let recoveryRanPast60s = false;
    let finalFrameResolve!: () => void;
    const finalReady = new Promise<void>((resolve) => {
      finalFrameResolve = resolve;
    });
    let lastMeta: { sessionId: string; generation: string; correlationId: string } | null = null;

    clientWs.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        kind: string;
        sessionId: string;
        generation: string;
        correlationId: string;
        payload: Record<string, unknown>;
      };
      if (frame.kind !== "window_offer") return;
      const offer = frame as unknown as ObjectWindowOffer;
      lastMeta = {
        sessionId: frame.sessionId,
        generation: frame.generation,
        correlationId: frame.correlationId,
      };
      void (async () => {
        // Keep delivery lease fresh across >60s transfer.
        await db
          .update(executionHostDelivery)
          .set({
            lastContactAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(executionHostDelivery.hostId, hostId));
        // Pace each window ~15.5s total (download after ~10s, ack after ~5.5s):
        // well inside 15s ticket & 20s window deadlines, crossing 60s on window 3.
        await delay(10_000);
        const dataWs = new WebSocket(wsUrl, OBJECT_DATA_PROTOCOL, {
          headers: {
            authorization: objectWindowWssAuthorization(offer, privateKey),
          },
        });
        const winHash = createHash("sha256");
        let winLen = 0;
        await new Promise<void>((resolve, reject) => {
          dataWs.on("message", (chunk) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as ArrayBuffer);
            winHash.update(buf);
            assembled.update(buf);
            winLen += buf.byteLength;
            receivedBytes += buf.byteLength;
          });
          dataWs.once("close", () => resolve());
          dataWs.once("error", reject);
        });
        expect(winLen).toBe(offer.payload.length);
        expect(winHash.digest("hex")).toBe(offer.payload.windowSha256);

        await delay(5_500);
        clientWs!.send(
          JSON.stringify({
            kind: "window_ack",
            sessionId: frame.sessionId,
            generation: frame.generation,
            correlationId: frame.correlationId,
            payload: {
              attemptId: offer.payload.attemptId,
              transferId: offer.payload.transferId,
              windowIndex: offer.payload.windowIndex,
              offset: offer.payload.offset,
              length: offer.payload.length,
              windowSha256: offer.payload.windowSha256,
              status: "accepted",
            },
          }),
        );
        if (offer.payload.windowIndex === 3) {
          finalFrameResolve();
        }
      })();
    });

    const uploadPromise = gateway.uploadRuntimeObject(hostId, commandId, bytes);
    await finalReady;

    const elapsedMs = Date.now() - startedAt.getTime();
    if (elapsedMs < 61_000) {
      await delay(61_500 - elapsedMs);
    }
    registerApplicationLifecycle({
      quiesce: () => undefined,
      drain: async () => undefined,
      outboundExecutionHostTransport: () =>
        ({
          getCommandReceipt: async () =>
            inactiveUploadReceipt(commandId, runId, assignment.epoch),
        }) as never,
    });
    try {
      await recoverExecutionCommands({ db: db as never });
    } finally {
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for("maister.application-lifecycle.v1")
      ];
    }
    recoveryRanPast60s = true;

    const [cmdAfterRecovery] = await db
      .select({
        state: executionCommands.state,
        attempts: executionCommands.attempts,
      })
      .from(executionCommands)
      .where(eq(executionCommands.id, commandId));
    expect(cmdAfterRecovery).toEqual({ state: "delivering", attempts: 1 });

    const nowIso = new Date().toISOString();
    clientWs.send(
      JSON.stringify({
        kind: "reply",
        sessionId: lastMeta!.sessionId,
        generation: lastMeta!.generation,
        correlationId: lastMeta!.correlationId,
        payload: {
          operation: "uploadRuntimeObject",
          result: {
            status: 200,
            body: {
              objectId,
              generation: 1,
              state: "available",
              kind: "attachment",
              logicalName: "slow-wss-25mib.bin",
              mimeType: "application/octet-stream",
              retentionClass: "run",
              sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
              sha256: objectSha,
              createdAt: nowIso,
              sealedAt: nowIso,
              expiresAt: null,
              deletedAt: null,
            },
          },
        },
      }),
    );

    const result = await uploadPromise;
    expect(recoveryRanPast60s).toBe(true);
    expect(Date.now() - startedAt.getTime()).toBeGreaterThanOrEqual(61_000);
    expect(receivedBytes).toBe(MAX_LOGICAL_OBJECT_BYTES);
    expect(assembled.digest("hex")).toBe(objectSha);
    expect(result.sha256).toBe(objectSha);
  } finally {
    clientWs?.close();
    await gateway.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await database.stop();
  }
}, 180_000);

it("IT-SID-05(k): 100 MiB aggregate (4x25 MiB) enforces per-host 2-slot transfer budget without leaking slots (H2)", async () => {
  const database = await startMainPostgresTestDb({
    databaseName: "wss_100mib_budget",
  });
  const gateway = createExecutionHostWssGateway(database.db as never);
  const server = createServer((_req, res) => {
    res.writeHead(404).end();
  });
  server.on("upgrade", (req, socket, head) => {
    void gateway.upgrade(req, socket, head);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("no port");
  const wsUrl = `ws://127.0.0.1:${address.port}/api/execution-host/v1/channel`;

  let clientWs: WebSocket | undefined;
  try {
    const db = database.db;
    const hostId = randomUUID();
    const offerId = randomUUID();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 180_000);
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const pubKey = publicKey
      .export({ format: "der", type: "spki" })
      .toString("base64url");
    const bootId = `boot-${hostId.slice(0, 8)}`;
    const storeId = `store-${hostId.slice(0, 8)}`;
    const effectiveOperations = [
      "capabilities",
      "uploadRuntimeObject",
      MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
    ];

    await db.transaction(async (tx) => {
      await declareStageDHostRegistryWriter(tx);
      await tx.insert(executionHosts).values({
        id: hostId,
        kind: "outbound",
        hostKey: `eh_${hostId.replace(/-/g, "").slice(0, 24)}`,
        displayName: "WSS 100MiB Budget Host",
        transport: { kind: "outbound" },
        capabilities: {},
        readiness: "ready",
        registeredAt: now,
        updatedAt: now,
      });
      await tx.insert(executionHostEnrollments).values({
        hostId,
        instanceId: randomUUID(),
        storeId,
        enrolledAt: now,
      });
      await tx.insert(executionHostCredentials).values({
        id: randomUUID(),
        hostId,
        generation: 1n,
        publicKey: pubKey,
        keyFingerprint: createHash("sha256").update(pubKey).digest("hex"),
        state: "active",
        createdAt: now,
      });
      await tx.insert(executionHostSessionOffers).values({
        id: offerId,
        hostId,
        credentialGeneration: 1n,
        attemptId: randomUUID(),
        mode: "wss",
        hello: {
          wireVersion: 1,
          bootId,
          storeId,
          supportedWireVersions: [1],
          capabilities: effectiveOperations,
          transportMode: "wss",
          successorPublicKey: pubKey,
        } as never,
        helloDigest: "a".repeat(64),
        wireVersion: 1,
        effectiveOperations,
        expiresAt,
      });
    });

    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as never, { runId, hostId, reason: "launch" }),
    );

    clientWs = new WebSocket(wsUrl, EXECUTION_HOST_CONTROL_PROTOCOL, {
      headers: { authorization: `Bearer eho1.${offerId}` },
    });
    await new Promise<void>((resolve, reject) => {
      clientWs!.once("open", () => resolve());
      clientWs!.once("error", reject);
    });
    const [attachedOffer] = await db
      .select({
        attachmentId: executionHostSessionOffers.attachmentId,
        gatewayId: executionHostSessionOffers.gatewayId,
        attemptId: executionHostSessionOffers.attemptId,
      })
      .from(executionHostSessionOffers)
      .where(eq(executionHostSessionOffers.id, offerId));
    await db.insert(executionHostDelivery).values({
      hostId,
      generation: 1n,
      credentialGeneration: 1n,
      sessionId: randomUUID(),
      bootId,
      gatewayId: attachedOffer!.gatewayId!,
      mode: "wss",
      wireVersion: 1,
      effectiveOperations,
      attemptId: attachedOffer!.attemptId,
      attemptDigest: "a".repeat(64),
      successorPublicKey: pubKey,
      attachmentId: attachedOffer!.attachmentId!,
      pollNonce: null,
      expiresAt,
      lastContactAt: now,
      closedAt: null,
    });

    const metaBySha = new Map<
      string,
      { objectId: string; sha: string; name: string }
    >();
    const hashesByCorr = new Map<string, ReturnType<typeof createHash>>();
    let inflightTransfers = 0;
    let peakInflightTransfers = 0;
    let totalDeliveredBytes = 0;
    const activeCorrs = new Set<string>();
    const drained = Promise.withResolvers<void>();
    const resume = Promise.withResolvers<void>();
    let waitingForAck = 0;

    clientWs.on("message", (raw) => {
      const frame = JSON.parse(raw.toString()) as {
        kind: string;
        sessionId: string;
        generation: string;
        correlationId: string;
        payload: Record<string, unknown>;
      };
      if (frame.kind !== "window_offer") return;
      const offer = frame as unknown as ObjectWindowOffer;
      if (!activeCorrs.has(frame.correlationId)) {
        activeCorrs.add(frame.correlationId);
        inflightTransfers += 1;
        peakInflightTransfers = Math.max(
          peakInflightTransfers,
          inflightTransfers,
        );
        hashesByCorr.set(frame.correlationId, createHash("sha256"));
      }
      void (async () => {
        const dataWs = new WebSocket(wsUrl, OBJECT_DATA_PROTOCOL, {
          headers: {
            authorization: objectWindowWssAuthorization(offer, privateKey),
          },
        });
        const fullHash = hashesByCorr.get(frame.correlationId)!;
        await new Promise<void>((resolve, reject) => {
          dataWs.on("message", (chunk) => {
            const buf = Buffer.isBuffer(chunk)
              ? chunk
              : Buffer.from(chunk as ArrayBuffer);
            fullHash.update(buf);
            totalDeliveredBytes += buf.byteLength;
          });
          dataWs.once("close", () => resolve());
          dataWs.once("error", reject);
        });
        if (offer.payload.windowIndex === 0 && ++waitingForAck <= 2) {
          if (waitingForAck === 2) drained.resolve();
          await resume.promise;
        }
        clientWs!.send(
          JSON.stringify({
            kind: "window_ack",
            sessionId: frame.sessionId,
            generation: frame.generation,
            correlationId: frame.correlationId,
            payload: {
              attemptId: offer.payload.attemptId,
              transferId: offer.payload.transferId,
              windowIndex: offer.payload.windowIndex,
              offset: offer.payload.offset,
              length: offer.payload.length,
              windowSha256: offer.payload.windowSha256,
              status: "accepted",
            },
          }),
        );
        if (offer.payload.windowIndex === 3) {
          const info = metaBySha.get(offer.payload.objectSha256)!;
          expect(fullHash.digest("hex")).toBe(info.sha);
          activeCorrs.delete(frame.correlationId);
          inflightTransfers -= 1;
          const nowIso = new Date().toISOString();
          clientWs!.send(
            JSON.stringify({
              kind: "reply",
              sessionId: frame.sessionId,
              generation: frame.generation,
              correlationId: frame.correlationId,
              payload: {
                operation: "uploadRuntimeObject",
                result: {
                  status: 200,
                  body: {
                    objectId: info.objectId,
                    generation: 1,
                    state: "available",
                    kind: "attachment",
                    logicalName: info.name,
                    mimeType: "application/octet-stream",
                    retentionClass: "run",
                    sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
                    sha256: info.sha,
                    createdAt: nowIso,
                    sealedAt: nowIso,
                    expiresAt: null,
                    deletedAt: null,
                  },
                },
              },
            }),
          );
        }
      })();
    });

    const seed25MiB = async (fillByte: number, idx: number) => {
      const buf = Buffer.alloc(MAX_LOGICAL_OBJECT_BYTES, fillByte);
      const sha = sha256Hex(buf);
      const objectId = randomUUID();
      const commandId = randomUUID();
      const name = `agg-${idx}.bin`;
      metaBySha.set(sha, { objectId, sha, name });
      await db.transaction(async (tx) => {
        await tx.insert(executionRuntimeObjects).values({
          id: objectId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "attachment",
          logicalName: name,
          mimeType: "application/octet-stream",
          retentionClass: "run",
          generation: 1,
          state: "pending",
          declaredSizeBytes: BigInt(MAX_LOGICAL_OBJECT_BYTES),
          declaredSha256: sha,
          createdAt: now,
        });
        await tx.insert(executionCommands).values({
          id: commandId,
          runId,
          executionHostId: hostId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          kind: "runtime_object.upload",
          state: "delivering",
          attempts: 1,
          maxAttempts: 3,
          driverless: false,
          targetSessionId: objectId,
          payload: {
            objectId,
            generation: 1,
            sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
            sha256: sha,
          },
          deliveringSince: now,
          createdAt: now,
          updatedAt: now,
        });
      });
      return { buf, sha, commandId };
    };

    const items = await Promise.all([
      seed25MiB(0x11, 0),
      seed25MiB(0x22, 1),
      seed25MiB(0x33, 2),
      seed25MiB(0x44, 3),
    ]);

    // Eight active transfers owned by four other poll hosts also block a
    // same-gateway WSS producer before its byte source is touched.
    const pollOwner = randomUUID();
    const requesterGatewayId = randomUUID();
    for (let i = 0; i < 4; i++) {
      const poll = await seedOutboundHostWithLease(db, {
        ownerGatewayId: pollOwner,
        mode: "httpsPoll",
      });
      for (let slot = 0; slot < 2; slot++) {
        const attemptId = randomUUID();
        const expiresAt = new Date(Date.now() + 60_000);
        await db.insert(executionHostReadRelays).values({
          id: randomUUID(),
          hostId: poll.hostId,
          generation: 1n,
          sessionId: poll.sessionId,
          ownerGatewayId: pollOwner,
          requesterGatewayId,
          state: "running",
          request: {
            operation: "uploadRuntimeObject",
            arguments: [randomUUID()],
            multiWindow: {
              attemptId,
              totalLength: MAX_LOGICAL_OBJECT_BYTES,
              objectSha256: items[0]!.sha,
              generation: 1,
            },
          },
          attemptId,
          windowState: "awaiting_producer",
          windowExpiresAt: expiresAt,
          createdAt: new Date(),
          expiresAt,
        });
      }
    }
    let sourceReads = 0;
    await expect(
      gateway.uploadRuntimeObject(
        hostId,
        items[0]!.commandId,
        undefined,
        async () => {
          sourceReads++;
          throw new Error(
            "Unexpected byte production under installation pressure",
          );
        },
      ),
    ).rejects.toMatchObject({
      cause: { details: { reason: "execution_host_read_pressure" } },
    });
    expect(sourceReads).toBe(0);
    await db
      .delete(executionHostReadRelays)
      .where(eq(executionHostReadRelays.ownerGatewayId, pollOwner));

    // The two tickets have drained but their transfers still own the slots.
    const firstTransfers = Promise.allSettled([
      gateway.uploadRuntimeObject(hostId, items[0]!.commandId, items[0]!.buf),
      gateway.uploadRuntimeObject(hostId, items[1]!.commandId, items[1]!.buf),
    ]);
    await drained.promise;
    const blocked = await Promise.allSettled([
      gateway.uploadRuntimeObject(hostId, items[2]!.commandId, items[2]!.buf),
    ]);
    resume.resolve();
    const wave1 = [...(await firstTransfers), ...blocked];
    const wave1Fulfilled = wave1.filter((r) => r.status === "fulfilled");
    const wave1Rejected = wave1.filter((r) => r.status === "rejected");
    expect(wave1Fulfilled).toHaveLength(2);
    expect(wave1Rejected).toHaveLength(1);
    expect(wave1Rejected[0]!.reason).toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      cause: expect.objectContaining({
        details: expect.objectContaining({
          reason: "execution_host_read_pressure",
        }),
      }),
    });
    expect(peakInflightTransfers).toBeLessThanOrEqual(2);

    // Wave 2: the rejected 3rd + 4th upload both succeed cleanly once slots free up (100 MiB total, zero slot leak).
    const retryIdx = wave1.findIndex((r) => r.status === "rejected");
    const wave2 = await Promise.all([
      gateway.uploadRuntimeObject(
        hostId,
        items[retryIdx]!.commandId,
        items[retryIdx]!.buf,
      ),
      gateway.uploadRuntimeObject(hostId, items[3]!.commandId, items[3]!.buf),
    ]);
    expect(wave2).toHaveLength(2);
    expect(totalDeliveredBytes).toBe(4 * MAX_LOGICAL_OBJECT_BYTES);
    expect(inflightTransfers).toBe(0);
  } finally {
    clientWs?.close();
    await gateway.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await database.stop();
  }
}, 90_000);
