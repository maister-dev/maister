import type { CheckpointResult, CommandReceipt } from "../../contracts";
import type { Db } from "../../db";

import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { createServer } from "node:http";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";

import { eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, expect, it, vi } from "vitest";
import WebSocket from "ws";

import {
  EXECUTION_HOST_CONTROL_PROTOCOL,
  readWssCommand,
  type ExecutionHostControlCommand,
} from "../../../../../runtime/execution-host-control";
import { CAPABILITY_PROFILE_V2 } from "../../../../../runtime/execution-host-address";
import { EXECUTION_ISOLATION } from "../../../../../runtime/execution-host-profile";
import type { IsolationIntent } from "../../../../../runtime/execution-isolation";
import { isolationPolicyDigest, type EffectiveIsolationPolicy } from "../../../../../runtime/isolation-access-policy";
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
import * as dbClient from "@/lib/db/client";
import {
  executionAssignments,
  executionCommands,
  executionHostCredentials,
  executionHostProjectGrants,
  flowRevisions,
  nodeAttempts,
  executionHostDelivery,
  executionHostEnrollments,
  executionHostReadRelays,
  executionHostSessionOffers,
  executionHosts,
  executionRuntimeObjects,
  platformRuntimeSettings,
  projects,
  runs,
  users,
  workspaces,
} from "@/lib/db/schema";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { bindingDigest } from "../../project-binding-authority";
import { outputVerificationCommandId } from "../../workspace-output-verification-control";
import { buildEnvelope } from "../../ledger";
import { createLocalDirectTransport } from "../local-direct";
import { startRealSupervisor } from "@/test-support/real-supervisor";
import { workspaceOutputVerificationRequestDigest, type WorkspaceOutputVerificationRequest } from "../../../../../runtime/workspace-output-verification";
import { mintAssignment } from "@/lib/execution-host/assignments";
import { storeCreateIntent } from "@/lib/execution-host/create-intent";
import { redactPayload } from "@/lib/execution-host/redact";
import { asAssignmentId, asCommandId, asExecutionWorkspaceId } from "@/lib/execution-host/types";
import { declareCurrentTestDatabaseWriter } from "@/test-support/pg-container";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { createReceiptRequestDigest, readTransportCommandReceipt } from "@/lib/execution-host/command-receipt";
import { wasProvenUnsent } from "@/lib/execution-host/outbound-command-continuity";
import { persistSessionIsolation } from "@/lib/execution-host/session-isolation";
import { recoverExecutionCommands } from "@/lib/execution-host/recovery";
import { claimAddressedRunStop } from "@/lib/execution-host/workspace-stop";
import {
  EXECUTION_HOST_READ_WAKE_CHANNEL,
  type ActiveDeliveryLease,
} from "@/lib/execution-host/enrollment/session-lease";
import { downloadHttpsInputRange } from "@/lib/execution-host/transports/https-object-data";
import { createOutboundExecutionHostTransport } from "@/lib/execution-host/transports/outbound";
import {
  acceptHttpsFrames,
  receiveHttpsFrames,
} from "@/lib/execution-host/transports/https-poll";
import { createExecutionHostWssGateway } from "@/lib/execution-host/transports/wss-gateway";
import { createWssObjectDataGateway } from "@/lib/execution-host/transports/wss-object-data";
import {
  acknowledgeRelayWindow,
  createWssReadRelay,
} from "@/lib/execution-host/transports/wss-read-relay";
import { seedProjectRow, seedRun } from "@/test-support/execution-host-seed";
import { addProjectMember, seedActiveUser } from "@/test-support/librarian-seed";
import {
  registerApplicationLifecycle,
} from "@/lib/server-lifecycle";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

let sharedDatabase: Awaited<ReturnType<typeof startMainPostgresTestDb>>;

beforeAll(async () => {
  sharedDatabase = await startMainPostgresTestDb({
    databaseName: "wss_read_relay_shared",
  });
  await declareCurrentTestDatabaseWriter(sharedDatabase);
}, 180_000);

afterAll(async () => {
  await sharedDatabase?.stop();
});

beforeEach(async () => {
  await sharedDatabase.db.execute(sql`
    TRUNCATE
      execution_host_delivery_nonces,
      execution_host_read_relays,
      execution_host_session_offers,
      execution_host_delivery,
      execution_host_credentials,
      execution_host_enrollments,
      execution_commands,
      execution_runtime_objects,
      execution_assignments,
      execution_hosts,
      runs,
      projects,
      users,
      platform_runtime_settings
    RESTART IDENTITY CASCADE
  `);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  delete (globalThis as Record<symbol, unknown>)[
    Symbol.for("maister.application-lifecycle.v1")
  ];
});

function createAsyncTaskTracker(onError?: (error: unknown) => void) {
  const tasks: Promise<void>[] = [];
  const errors: unknown[] = [];

  return {
    run(fn: () => Promise<void>) {
      tasks.push(
        fn().catch((error: unknown) => {
          errors.push(error);
          onError?.(error);
        }),
      );
    },
    async settle() {
      await Promise.allSettled(tasks);
    },
    assertNoErrors() {
      expect(errors).toEqual([]);
    },
  };
}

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
    hostKey?: string;
    sessionId?: string;
    ownerGatewayId: string;
    mode?: "wss" | "httpsPoll";
    effectiveOperations?: string[];
    ownerUserId?: string | null;
    bootId?: string;
    storeId?: string;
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
  const bootId = opts.bootId ?? `boot-${hostId.slice(0, 8)}`;
  const storeId = opts.storeId ?? `store-${hostId.slice(0, 8)}`;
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
      hostKey: opts.hostKey ?? `eh_${hostId.replace(/-/g, "").slice(0, 24)}`,
      displayName: "Relay Test Host",
      transport: { kind: "outbound" },
      capabilities: {},
      readiness: "ready",
      ...(opts.bootId ? { lastBootId: opts.bootId } : {}),
      registeredAt: now,
      updatedAt: now,
    });
    await tx.insert(executionHostEnrollments).values({
      hostId,
      instanceId: randomUUID(),
      ownerUserId: opts.ownerUserId ?? null,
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

it("IT-HCH-05 sends a deferred question checkpoint when the HTTPS lease regains the operation", async () => {
  const db = sharedDatabase.db;
  const gateway = createExecutionHostWssGateway(db);

  try {
    const { hostId, sessionId, privateKey } = await seedOutboundHostWithLease(db, {
      ownerGatewayId: randomUUID(),
      mode: "httpsPoll",
      effectiveOperations: ["getCommandReceipt"],
    });
    registerApplicationLifecycle({
      quiesce: () => undefined,
      drain: async () => undefined,
      outboundExecutionHostTransport: (id) => createOutboundExecutionHostTransport(id, gateway),
    });
    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id, runKind: "flow", status: "Running" });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const client = await createExecutionHosts({ db }).forAssignment(assignment);
    const target = randomUUID();
    const mainDb: Db = db;
    const prepare = (id: string | null) => mainDb.transaction((tx) =>
      client.prepareQuestionCheckpoint(tx, target, id),
    );
    const first = await prepare(null);

    await expect(first.deliver()).rejects.toMatchObject({
      details: { reason: "waiting_for_transport_capability", transport: "not_sent" },
    });
    await db.update(executionHostDelivery).set({
      effectiveOperations: ["getCommandReceipt", "checkpointSession"],
    }).where(eq(executionHostDelivery.hostId, hostId));

    const poll = async (pending: Promise<void>, previousPollNonce?: string) => {
      const receive = {
        sessionId, generation: "1", pollNonce: randomUUID(),
        ...(previousPollNonce ? { previousPollNonce } : {}),
      };
      const { frames: [frame] } = await Promise.race([
        receiveHttpsFrames(
          db,
          deliveryAuthorization(receive, "receive", Date.now(), receive, privateKey),
          receive,
          AbortSignal.timeout(5_000),
        ),
        pending.then(() => {
          throw new Error("Checkpoint completed before its relay frame");
        }),
      ]);

      return { frame, pollNonce: receive.pollNonce };
    };
    const reply = async (
      correlationId: string,
      ...[operation, body]: ["checkpointSession", CheckpointResult] | ["getCommandReceipt", CommandReceipt]
    ): Promise<void> => {
      const send = {
        sessionId,
        generation: "1",
        frames: [{
          kind: "reply", sessionId, generation: "1", correlationId,
          payload: { operation, result: { status: 200, body } },
        }],
      };

      await acceptHttpsFrames(db, deliveryAuthorization(send, "send", Date.now(), send, privateKey), send);
    };
    const retry = await prepare(first.commandId);
    const delivery = retry.deliver();
    const { frame, pollNonce } = await poll(delivery);

    expect(frame.payload).toMatchObject({
      operation: "checkpointSession",
      arguments: [target, { command: { id: first.commandId }, fence: { assignmentId: assignment.id } }],
    });
    // Recovery races the ACK. The earlier refusal is still in lastError, but
    // this attempt has crossed the wire and must only request its receipt.
    const [inFlight] = await db.select().from(executionCommands).where(eq(executionCommands.id, first.commandId));

    expect(inFlight).toMatchObject({
      state: "delivering", attempts: 2, transportState: "dispatching",
      lastError: { details: { transport: "not_sent" } },
    });
    expect(wasProvenUnsent(inFlight)).toBe(false);
    const recovered = await prepare(first.commandId);
    const body = { sessionId: target, alreadyCheckpointed: false, monotonicId: 2 };

    await reply(frame.correlationId, "checkpointSession", body);
    await delivery;
    const recovery = recovered.deliver();

    const { frame: lookup } = await poll(recovery, pollNonce);

    expect(lookup.payload).toEqual({ operation: "getCommandReceipt", arguments: [first.commandId] });
    const timestamp = new Date().toISOString();

    await reply(lookup.correlationId, "getCommandReceipt", {
      commandId: first.commandId, runId, assignmentEpoch: assignment.epoch,
      kind: "session.checkpoint", phase: "completed", httpStatus: 200,
      receivedAt: timestamp, completedAt: timestamp, eventId: null, inflight: false, body,
    });
    await recovery;
    expect(await db.select().from(executionCommands).where(eq(executionCommands.runId, runId))).toMatchObject([
      { id: first.commandId, executionAssignmentId: assignment.id, state: "succeeded", attempts: 3 },
    ]);
  } finally {
    await gateway.shutdown();
  }
}, 30_000);

it("retires an input reservation fenced by Stop before the HTTPS relay sends it", async () => {
  const db = sharedDatabase.db;
  const gateway = createExecutionHostWssGateway(db);
  const receiveAbort = new AbortController();
  try {
    const { hostId, sessionId, privateKey } = await seedOutboundHostWithLease(db, {
      ownerGatewayId: `https-owner-${randomUUID()}`,
      mode: "httpsPoll",
      effectiveOperations: ["reserveRuntimeObject"],
    });
    registerApplicationLifecycle({
      quiesce: () => undefined,
      drain: async () => undefined,
      outboundExecutionHostTransport: (id) => createOutboundExecutionHostTransport(id, gateway),
    });
    const project = await seedProjectRow(db);
    const operatorId = await seedActiveUser(db);
    await addProjectMember(db, { projectId: project.id, userId: operatorId, role: "owner" });
    const runId = await seedRun(db, { projectId: project.id, runKind: "flow", status: "Pending" });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    await db.insert(workspaces).values({
      id: randomUUID(), runId, projectId: project.id, branch: `maister/${runId}`,
      ownershipKind: "host_owned", executionHostId: hostId,
      preparationAssignmentId: assignment.id, workspaceGeneration: 1,
      workspaceInputDigest: "a".repeat(64),
    });
    const client = await createExecutionHosts({ db }).forAssignment(assignment);
    const reservation = client.reserveRuntimeObject({
      objectId: randomUUID(), kind: "attachment", logicalName: "input.txt",
      mimeType: "text/plain", retentionClass: "run", generation: 1,
      sizeBytes: 0, sha256: sha256Hex(new Uint8Array()),
    });
    void reservation.catch(() => undefined);
    await expect.poll(async () => (await db.select().from(executionHostReadRelays)
      .where(eq(executionHostReadRelays.hostId, hostId))).map((relay) => ({
      operation: relay.request.operation, state: relay.state,
    }))).toContainEqual({ operation: "reserveRuntimeObject", state: "queued" });
    await expect(claimAddressedRunStop(db, runId, operatorId)).resolves.toMatchObject({
      assignmentId: assignment.id, alreadyStopped: false,
    });

    const body = { sessionId, generation: "1", pollNonce: randomUUID() };
    const auth = deliveryAuthorization(body, "receive", Date.now(), body, privateKey);
    const frames = receiveHttpsFrames(db, auth, body, receiveAbort.signal).then(
      (reply) => reply.frames,
      (error: unknown) => {
        if (error === receiveAbort.signal.reason) return [];
        throw error;
      },
    );
    void frames.catch(() => undefined);
    try {
      await expect(reservation).rejects.toMatchObject({ code: "CONFLICT", details: {
        reason: "assignment_fenced", transport: "not_sent",
      } });
      expect(await db.select().from(executionCommands).where(eq(executionCommands.runId, runId))).toMatchObject([
        { kind: "runtime_object.reserve", state: "fenced", transportState: "not_sent", attempts: 1 },
      ]);
    } finally {
      receiveAbort.abort();
      await expect(frames).resolves.toEqual([]);
    }
  } finally {
    await gateway.shutdown();
  }
}, 30_000);

it("scans again when Postgres wakes the WSS relay after its in-flight scan read the queue", async () => {
  const database = sharedDatabase;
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
        delay(5_000, undefined, { signal: deadline.signal }).then(() => {
          throw new Error(`WSS relay did not reach ${phase}`);
        }),
      ]);
    } finally {
      deadline.abort();
    }
  }

  async function waitForListener(): Promise<void> {
    const deadline = AbortSignal.timeout(5_000);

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
    }
  }
});

it("IT-SID-04(a): completed and failed relay rows do not exhaust active per-host or installation transfer slots", async () => {
  const database = sharedDatabase;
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
    // shared database is truncated in beforeEach and stopped in afterAll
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
  const database = sharedDatabase;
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
    const past = new Date(Date.now() - 5_000);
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
    // shared database is truncated in beforeEach and stopped in afterAll
  }
});

it("IT-SID-05(b): HTTPS-poll multi-window transfer delivers 0B, 8MiB+1, and 25MiB across two replicas with separate digests and fenced ACK progress", async () => {
  const database = sharedDatabase;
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
    // shared database is truncated in beforeEach and stopped in afterAll
  }
}, 60_000);

it("IT-EDGE-RPC-02 IT-SID-05(c): recovery preserves healthy >60s multi-window uploads via fenced verified progress while expiring dead/120s-elapsed attempts", async () => {
  const database = sharedDatabase;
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
    // shared database is truncated in beforeEach and stopped in afterAll
  }
}, 45_000);

it("IT-SID-05(d): real >60s throttled 25 MiB HTTPS-poll upload survives active recovery sweep under one command and attempt", async () => {
  const database = sharedDatabase;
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
        await receiveHttpsFrames(db, auth, body, AbortSignal.timeout(20_000))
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

        // Pace download + ack to ~8.5s per window (6.5s headroom under 15s ticket TTL)
        await delay(8_500);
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
          const getCommandReceiptSpy = vi.fn(async () =>
            inactiveUploadReceipt(commandId, runId, assignment.epoch),
          );
          registerApplicationLifecycle({
            quiesce: () => undefined,
            drain: async () => undefined,
            outboundExecutionHostTransport: () =>
              ({
                getCommandReceipt: getCommandReceiptSpy,
              }) as never,
          });
          let summary: Awaited<ReturnType<typeof recoverExecutionCommands>>;
          try {
            summary = await recoverExecutionCommands({
              db: db as never,
            });
          } finally {
            delete (globalThis as Record<symbol, unknown>)[
              Symbol.for("maister.application-lifecycle.v1")
            ];
          }
          expect(summary.errors).toEqual([]);
          expect(summary.skippedInFlight).toBeGreaterThanOrEqual(1);
          expect(getCommandReceiptSpy).not.toHaveBeenCalled();
          recoveryRanPast60s = true;
          const [cmdAfterRecovery] = await db
            .select({
              state: executionCommands.state,
              attempts: executionCommands.attempts,
              updatedAt: executionCommands.updatedAt,
            })
            .from(executionCommands)
            .where(eq(executionCommands.id, commandId));
          expect(cmdAfterRecovery).toMatchObject({
            state: "delivering",
            attempts: 1,
          });
          expect(cmdAfterRecovery!.updatedAt.getTime()).toBeGreaterThan(
            startedAt.getTime(),
          );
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
    // shared database is truncated in beforeEach and stopped in afterAll
  }
}, 180_000);

it("IT-SID-05(h): fenced window_ack progress ignores stale attempt/assignment and never bumps attempt 2", async () => {
  const database = sharedDatabase;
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
        await receiveHttpsFrames(db, auth, body, AbortSignal.timeout(20_000))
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
    // shared database is truncated in beforeEach and stopped in afterAll
  }
}, 60_000);

it("IT-SID-05(i): WSS multi-window upload returns early connector error immediately, bounds missing final reply to 20s, and never leaks pending slots", async () => {
  const database = sharedDatabase;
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
        dataWs.once("error", () => undefined);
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
    expect(Date.now() - t0).toBeLessThan(5_000);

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
      details: {
        reason: "runtime_object_upload_interrupted",
        transport: "unknown_outcome",
      },
    });

    // Case 2 (Blocking #2): missing final reply after final window_ack expires at 20s (not 120s!) and cleans up reader.pending.
    mode = "hang_final_reply";
    const cmd2 = await seedEmptyUploadCommand();
    const t1 = Date.now();
    await expect(
      gateway.uploadRuntimeObject(hostId, cmd2.commandId, Buffer.alloc(0)),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { transport: "unknown_outcome" },
    });
    const elapsedMs = Date.now() - t1;
    expect(elapsedMs).toBeGreaterThanOrEqual(19_000);
    expect(elapsedMs).toBeLessThan(28_000);

    // 16 concurrent follow-up control reads on the exact same WSS connection prove zero reader.pending slot leaks.
    mode = "capabilities";
    const batch = await Promise.all(
      Array.from({ length: 16 }, () =>
        gateway.read(hostId, {
          operation: "capabilities",
          arguments: [],
        }),
      ),
    );
    expect(batch.every((res) => res.status === 200)).toBe(true);
  } finally {
    clientWs?.close();
    await gateway.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 60_000);

it("IT-SID-05(j): real >60s throttled 25 MiB WSS multi-window upload survives active recoverExecutionCommands under one command and attempt (H2)", async () => {
  const database = sharedDatabase;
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
  let finalFrameResolve!: () => void;
  let finalFrameReject!: (error: unknown) => void;
  const finalReady = new Promise<void>((resolve, reject) => {
    finalFrameResolve = resolve;
    finalFrameReject = reject;
  });
  const handlerAbort = new AbortController();
  const tracker = createAsyncTaskTracker(finalFrameReject);
  try {
    const db = database.db;
    const hostId = randomUUID();
    const hostKey = `eh_${hostId.replace(/-/g, "").slice(0, 24)}`;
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
        hostKey,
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
      tracker.run(async () => {
        // Keep delivery lease fresh across >60s transfer.
        await db
          .update(executionHostDelivery)
          .set({
            lastContactAt: new Date(),
            expiresAt: new Date(Date.now() + 60_000),
          })
          .where(eq(executionHostDelivery.hostId, hostId));
        // Pace each window ~15s total (download after 9s, ack after 6s):
        // 6s headroom under 15s ticket TTL & 5s under 20s window deadline.
        await delay(9_000, undefined, { signal: handlerAbort.signal });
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

        await delay(6_000, undefined, { signal: handlerAbort.signal });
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
      });
    });

    const uploadPromise = gateway.uploadRuntimeObject(hostId, commandId, bytes);
    await finalReady;

    const elapsedMs = Date.now() - startedAt.getTime();
    if (elapsedMs < 61_000) {
      await delay(61_500 - elapsedMs);
    }
    const getCommandReceiptSpy = vi.fn(async () =>
      inactiveUploadReceipt(commandId, runId, assignment.epoch),
    );
    registerApplicationLifecycle({
      quiesce: () => undefined,
      drain: async () => undefined,
      outboundExecutionHostTransport: () =>
        ({
          getCommandReceipt: getCommandReceiptSpy,
        }) as never,
    });
    let summary: Awaited<ReturnType<typeof recoverExecutionCommands>>;
    try {
      summary = await recoverExecutionCommands({ db: db as never });
    } finally {
      delete (globalThis as Record<symbol, unknown>)[
        Symbol.for("maister.application-lifecycle.v1")
      ];
    }
    expect(summary.errors).toEqual([]);
    expect(summary.skippedInFlight).toBeGreaterThanOrEqual(1);
    expect(getCommandReceiptSpy).not.toHaveBeenCalled();
    recoveryRanPast60s = true;

    const [cmdAfterRecovery] = await db
      .select({
        state: executionCommands.state,
        attempts: executionCommands.attempts,
        updatedAt: executionCommands.updatedAt,
      })
      .from(executionCommands)
      .where(eq(executionCommands.id, commandId));
    expect(cmdAfterRecovery).toMatchObject({
      state: "delivering",
      attempts: 1,
    });
    expect(cmdAfterRecovery!.updatedAt.getTime()).toBeGreaterThan(
      startedAt.getTime(),
    );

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
    await tracker.settle();
    tracker.assertNoErrors();
    expect(recoveryRanPast60s).toBe(true);
    expect(Date.now() - startedAt.getTime()).toBeGreaterThanOrEqual(61_000);
    expect(receivedBytes).toBe(MAX_LOGICAL_OBJECT_BYTES);
    expect(assembled.digest("hex")).toBe(objectSha);
    expect(result.sha256).toBe(objectSha);
  } finally {
    handlerAbort.abort();
    clientWs?.close();
    await tracker.settle();
    await gateway.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 180_000);

it("IT-SID-05(k): 100 MiB aggregate (4x25 MiB) enforces per-host 2-slot transfer budget without leaking slots (H2)", async () => {
  const database = sharedDatabase;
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
  const drained = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  const tracker = createAsyncTaskTracker((error) => {
    drained.reject(error);
  });
  try {
    const db = database.db;
    const hostId = randomUUID();
    const hostKey = `eh_${hostId.replace(/-/g, "").slice(0, 24)}`;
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
        hostKey,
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
      tracker.run(async () => {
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
      });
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
    await tracker.settle();
    tracker.assertNoErrors();
    expect(wave2).toHaveLength(2);
    expect(totalDeliveredBytes).toBe(4 * MAX_LOGICAL_OBJECT_BYTES);
    expect(inflightTransfers).toBe(0);
  } finally {
    resume.resolve();
    clientWs?.close();
    await tracker.settle();
    await gateway.shutdown();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}, 90_000);

function makeIdleRelay(gatewayId: string) {
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected relay dispatch");
  };

  return createWssReadRelay({
    db: sharedDatabase.db as never,
    gatewayId,
    createListener: () =>
      new Client({ connectionString: sharedDatabase.databaseUrl }),
    readLocal: unexpected,
    dispatchLedgerCommandLocal: unexpected,
    dispatchBindingLocal: unexpected,
    dispatchRunnerCheckLocal: unexpected,
    dispatchObjectReadLocal: unexpected,
    dispatchObjectUploadLocal: unexpected,
  });
}

async function seedUploadCommandRow(opts: {
  hostId: string;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  sizeBytes: number;
  sha256: string;
  updatedAt?: Date;
}) {
  const objectId = randomUUID();
  const commandId = randomUUID();
  const now = opts.updatedAt ?? new Date();

  await sharedDatabase.db.transaction(async (tx) => {
    await tx.insert(executionRuntimeObjects).values({
      id: objectId,
      runId: opts.runId,
      executionHostId: opts.hostId,
      executionAssignmentId: opts.assignmentId,
      assignmentEpoch: opts.assignmentEpoch,
      kind: "attachment",
      logicalName: "transfer.bin",
      mimeType: "application/octet-stream",
      retentionClass: "run",
      generation: 1,
      state: "pending",
      declaredSizeBytes: BigInt(opts.sizeBytes),
      declaredSha256: opts.sha256,
      createdAt: now,
    });
    await tx.insert(executionCommands).values({
      id: commandId,
      runId: opts.runId,
      executionHostId: opts.hostId,
      executionAssignmentId: opts.assignmentId,
      assignmentEpoch: opts.assignmentEpoch,
      kind: "runtime_object.upload",
      state: "delivering",
      attempts: 1,
      maxAttempts: 3,
      driverless: false,
      targetSessionId: objectId,
      payload: {
        objectId,
        generation: 1,
        sizeBytes: opts.sizeBytes,
        sha256: opts.sha256,
      },
      deliveringSince: now,
      createdAt: now,
      updatedAt: now,
    });
  });

  return { objectId, commandId };
}

it("GET /api/execution-host/v1/transfers/[id] serves 206 partial and 200 zero-byte full windows with RFC 9530 digests, ETag, and omitted Range on 0 bytes", async () => {
  const db = sharedDatabase.db;

  vi.spyOn(dbClient, "getDb").mockReturnValue(db as never);
  const { GET } = await import("@/app/api/execution-host/v1/transfers/[id]/route");
  const ownerGatewayId = `https-owner-${randomUUID()}`;
  const { hostId, sessionId, privateKey, lease } = await seedOutboundHostWithLease(
    db,
    { ownerGatewayId, mode: "httpsPoll" },
  );
  const project = await seedProjectRow(db);
  const runId = await seedRun(db, { projectId: project.id });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx as never, { runId, hostId, reason: "launch" }),
  );
  const requesterRelay = makeIdleRelay(`req-${randomUUID()}`);
  let previousPollNonce: string | undefined;
  const pollOffers = async () => {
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
  const sendAck = async (
    offer: ObjectWindowOffer,
    status: "accepted" | "failed",
    reason?: string,
  ) => {
    const body = {
      sessionId,
      generation: "1",
      frames: [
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
            status,
            ...(reason ? { reason } : {}),
          },
        },
      ],
    };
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
    // 1. Partial window (8 MiB + 1 -> 206 Partial Content with distinct Content-Digest & Repr-Digest)
    const partialBytes = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 1, 0x2a);
    const partialSha = sha256Hex(partialBytes);
    const partialCmd = await seedUploadCommandRow({
      hostId,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      sizeBytes: partialBytes.byteLength,
      sha256: partialSha,
    });
    const partialUpload = requesterRelay.requestMultiWindowUpload(
      hostId,
      lease,
      { operation: "uploadRuntimeObject", arguments: [partialCmd.commandId] },
      {
        totalLength: partialBytes.byteLength,
        objectSha256: partialSha,
        generation: 1,
        readWindow: async (offset, length) =>
          partialBytes.subarray(offset, offset + length),
      },
    );

    void partialUpload.catch(() => undefined);
    const [offer0] = (await pollOffers()) as [ObjectWindowOffer];

    expect(offer0.kind).toBe("window_offer");
    const expected0 = buildWindowDownloadHeaders({
      offset: 0,
      length: offer0.payload.length,
      totalLength: partialBytes.byteLength,
      generation: 1,
      windowSha256: offer0.payload.windowSha256,
      objectSha256: partialSha,
    });
    const req0 = new Request(
      `https://web.example.test/api/execution-host/v1/transfers/${offer0.payload.transferId}`,
      {
        method: "GET",
        headers: {
          authorization: objectWindowDownloadAuthorization(
            offer0,
            expected0.range,
            expected0.etag,
            privateKey,
          ),
          "if-match": expected0.etag,
          range: expected0.range!,
        },
      },
    );
    const res0 = await GET(req0, {
      params: Promise.resolve({ id: offer0.payload.transferId }),
    });

    expect(res0.status).toBe(206);
    expect(res0.headers.get("content-range")).toBe(
      `bytes 0-${MAX_OBJECT_RESPONSE_BYTES - 1}/${partialBytes.byteLength}`,
    );
    expect(res0.headers.get("etag")).toBe(objectEtag(1, partialSha));
    expect(res0.headers.get("content-digest")).toBe(
      objectDigest(offer0.payload.windowSha256),
    );
    expect(res0.headers.get("repr-digest")).toBe(objectDigest(partialSha));
    expect(res0.headers.get("content-digest")).not.toBe(
      res0.headers.get("repr-digest"),
    );
    expect(res0.headers.get("cache-control")).toBe(
      "private, no-store, no-transform",
    );
    expect(sha256Hex(new Uint8Array(await res0.arrayBuffer()))).toBe(
      offer0.payload.windowSha256,
    );
    await sendAck(offer0, "failed", "transfer_interrupted");
    await expect(partialUpload).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });

    // 2. 0-byte full window -> 200 OK with omitted Range and omitted Content-Range
    const emptySha = sha256Hex(Buffer.alloc(0));
    const emptyCmd = await seedUploadCommandRow({
      hostId,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      sizeBytes: 0,
      sha256: emptySha,
    });
    const emptyUpload = requesterRelay.requestMultiWindowUpload(
      hostId,
      lease,
      { operation: "uploadRuntimeObject", arguments: [emptyCmd.commandId] },
      {
        totalLength: 0,
        objectSha256: emptySha,
        generation: 1,
        readWindow: async () => Buffer.alloc(0),
      },
    );

    void emptyUpload.catch(() => undefined);
    const [emptyOffer] = (await pollOffers()) as [ObjectWindowOffer];
    const expectedEmpty = buildWindowDownloadHeaders({
      offset: 0,
      length: 0,
      totalLength: 0,
      generation: 1,
      windowSha256: emptySha,
      objectSha256: emptySha,
    });

    expect(expectedEmpty.range).toBeNull();
    const badRangeReq = new Request(
      `https://web.example.test/api/execution-host/v1/transfers/${emptyOffer.payload.transferId}`,
      {
        method: "GET",
        headers: {
          authorization: objectWindowDownloadAuthorization(
            emptyOffer,
            "bytes=0-0",
            expectedEmpty.etag,
            privateKey,
          ),
          "if-match": expectedEmpty.etag,
          range: "bytes=0-0",
        },
      },
    );
    const badRangeRes = await GET(badRangeReq, {
      params: Promise.resolve({ id: emptyOffer.payload.transferId }),
    });

    expect(badRangeRes.status).toBe(416);
    expect(await badRangeRes.json()).toMatchObject({
      reason: "range_outside_transfer",
    });

    // Literal "Range: null" on a 0-byte object must also be rejected (not treated as absent).
    const literalNullRangeReq = new Request(
      `https://web.example.test/api/execution-host/v1/transfers/${emptyOffer.payload.transferId}`,
      {
        method: "GET",
        headers: {
          authorization: objectWindowDownloadAuthorization(
            emptyOffer,
            "null",
            expectedEmpty.etag,
            privateKey,
          ),
          "if-match": expectedEmpty.etag,
          range: "null",
        },
      },
    );
    const literalNullRangeRes = await GET(literalNullRangeReq, {
      params: Promise.resolve({ id: emptyOffer.payload.transferId }),
    });
    expect(literalNullRangeRes.status).toBe(416);

    // Invalid ticket proof signature must be rejected with 401.
    const validAuthHeader = objectWindowDownloadAuthorization(
      emptyOffer,
      null,
      expectedEmpty.etag,
      privateKey,
    );
    const badProofReq = new Request(
      `https://web.example.test/api/execution-host/v1/transfers/${emptyOffer.payload.transferId}`,
      {
        method: "GET",
        headers: {
          authorization: `${validAuthHeader.slice(0, -1)}${validAuthHeader.endsWith("A") ? "B" : "A"}`,
          "if-match": expectedEmpty.etag,
        },
      },
    );
    const badProofRes = await GET(badProofReq, {
      params: Promise.resolve({ id: emptyOffer.payload.transferId }),
    });
    expect(badProofRes.status).toBe(401);

    const emptyReq = new Request(
      `https://web.example.test/api/execution-host/v1/transfers/${emptyOffer.payload.transferId}`,
      {
        method: "GET",
        headers: {
          authorization: objectWindowDownloadAuthorization(
            emptyOffer,
            null,
            expectedEmpty.etag,
            privateKey,
          ),
          "if-match": expectedEmpty.etag,
        },
      },
    );
    const emptyRes = await GET(emptyReq, {
      params: Promise.resolve({ id: emptyOffer.payload.transferId }),
    });

    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("content-range")).toBeNull();
    expect(emptyRes.headers.get("content-length")).toBe("0");
    expect(emptyRes.headers.get("etag")).toBe(objectEtag(1, emptySha));
    expect(emptyRes.headers.get("content-digest")).toBe(objectDigest(emptySha));
    expect(emptyRes.headers.get("repr-digest")).toBe(objectDigest(emptySha));
    expect((await emptyRes.arrayBuffer()).byteLength).toBe(0);

    // Replaying the consumed single-use eot2 ticket must fail with 409 object_transfer_expired.
    const replayEmptyRes = await GET(emptyReq, {
      params: Promise.resolve({ id: emptyOffer.payload.transferId }),
    });
    expect(replayEmptyRes.status).toBe(409);
    expect(await replayEmptyRes.json()).toMatchObject({
      reason: "object_transfer_expired",
    });

    await sendAck(emptyOffer, "failed", "transfer_interrupted");
    await expect(emptyUpload).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
  } finally {
    await requesterRelay.shutdown();
  }
}, 60_000);

it("matching window_ack(failed) terminates HTTPS-poll relay and clears bytes while mismatched window_ack frames are ignored or rejected", async () => {
  const db = sharedDatabase.db;
  const ownerGatewayId = `https-ack-${randomUUID()}`;
  const { hostId, sessionId, privateKey } = await seedOutboundHostWithLease(db, {
    ownerGatewayId,
    mode: "httpsPoll",
  });
  const relayId = randomUUID();
  const attemptId = randomUUID();
  const transferId = randomUUID();
  const windowBytes = Buffer.from("window-0-payload");
  const windowSha = sha256Hex(windowBytes);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);

  await db.insert(executionHostReadRelays).values({
    id: relayId,
    hostId,
    generation: 1n,
    sessionId,
    ownerGatewayId,
    requesterGatewayId: "req-gw",
    state: "running",
    request: {
      operation: "uploadRuntimeObject",
      arguments: [randomUUID()],
      multiWindow: {
        attemptId,
        totalLength: windowBytes.byteLength,
        objectSha256: windowSha,
        generation: 1,
        windowOffer: {
          attemptId,
          transferId,
          operation: "uploadRuntimeObject",
          direction: "toHost",
          windowIndex: 0,
          offset: "0",
          length: windowBytes.byteLength,
          totalLength: windowBytes.byteLength,
          windowSha256: windowSha,
          objectSha256: windowSha,
          expiresAt: expiresAt.toISOString(),
          nonce: "n".repeat(32),
        },
      },
    },
    attemptId,
    windowState: "window_claimed",
    windowIndex: 0,
    windowOffset: 0n,
    windowLength: windowBytes.byteLength,
    windowSha256: windowSha,
    transferBytes: windowBytes,
    transferClaimed: true,
    windowExpiresAt: expiresAt,
    createdAt: now,
    expiresAt,
  });

  const send = async (frame: Record<string, unknown>) => {
    const body = { sessionId, generation: "1", frames: [frame] };
    const auth = deliveryAuthorization(
      { sessionId, generation: "1" },
      "send",
      Date.now(),
      body,
      privateKey,
    );

    await acceptHttpsFrames(db, auth, body);
  };
  const baseAck = {
    sessionId,
    generation: "1",
    correlationId: relayId,
    kind: "window_ack",
    payload: {
      attemptId,
      transferId,
      windowIndex: 0,
      offset: "0",
      length: windowBytes.byteLength,
      windowSha256: windowSha,
      status: "failed",
      reason: "transfer_interrupted",
    },
  };

  // Mismatched generation -> rejected 409
  await expect(send({ ...baseAck, generation: "2" })).rejects.toMatchObject({
    status: 409,
    reason: "stale_delivery_generation",
  });
  // Mismatched transferId / sha256 / attemptId -> ignored
  await send({ ...baseAck, payload: { ...baseAck.payload, transferId: randomUUID() } });
  await send({ ...baseAck, payload: { ...baseAck.payload, windowSha256: "f".repeat(64) } });
  await send({ ...baseAck, payload: { ...baseAck.payload, attemptId: randomUUID() } });

  const [stillRunning] = await db
    .select({ state: executionHostReadRelays.state })
    .from(executionHostReadRelays)
    .where(eq(executionHostReadRelays.id, relayId));

  expect(stillRunning?.state).toBe("running");

  // Matching window_ack(failed) -> transitions relay to failed & scrubs window bytes
  await send(baseAck);
  const [failedRow] = await db
    .select({
      state: executionHostReadRelays.state,
      transferBytes: executionHostReadRelays.transferBytes,
      windowLength: executionHostReadRelays.windowLength,
      windowSha256: executionHostReadRelays.windowSha256,
    })
    .from(executionHostReadRelays)
    .where(eq(executionHostReadRelays.id, relayId));

  expect(failedRow).toEqual({
    state: "failed",
    transferBytes: null,
    windowLength: null,
    windowSha256: null,
  });
});

it("enforces symmetric 2/host concurrency cap on httpsPoll and 8/install cross-transport cap", async () => {
  const db = sharedDatabase.db;
  const requester = makeIdleRelay(`cap-req-${randomUUID()}`);
  const payload = Buffer.alloc(128, 0x11);
  const sha = sha256Hex(payload);
  const seedActiveTransfer = async (hostId: string, sessionId: string, ownerGatewayId: string) => {
    const attemptId = randomUUID();
    const expiresAt = new Date(Date.now() + 60_000);

    await db.insert(executionHostReadRelays).values({
      id: randomUUID(),
      hostId,
      generation: 1n,
      sessionId,
      ownerGatewayId,
      requesterGatewayId: "other-req",
      state: "running",
      request: {
        operation: "uploadRuntimeObject",
        arguments: [randomUUID()],
        multiWindow: {
          attemptId,
          totalLength: payload.byteLength,
          objectSha256: sha,
          generation: 1,
        },
      },
      attemptId,
      windowState: "awaiting_producer",
      windowExpiresAt: expiresAt,
      createdAt: new Date(),
      expiresAt,
    });
  };

  try {
    // 1. 2/host cap on httpsPoll
    const pollHost = await seedOutboundHostWithLease(db, {
      ownerGatewayId: `poll-gw-${randomUUID()}`,
      mode: "httpsPoll",
    });

    await seedActiveTransfer(pollHost.hostId, pollHost.sessionId, pollHost.lease.gatewayId);
    await seedActiveTransfer(pollHost.hostId, pollHost.sessionId, pollHost.lease.gatewayId);
    await expect(
      requester.requestObjectUpload(
        pollHost.hostId,
        pollHost.lease,
        { operation: "uploadRuntimeObject", arguments: [randomUUID()] },
        sha,
        payload,
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "execution_host_read_pressure" },
    });

    // 2. 8/install cross-transport cap: 4 httpsPoll hosts (2 each) block 5th wss host
    for (let i = 0; i < 3; i += 1) {
      const extra = await seedOutboundHostWithLease(db, {
        ownerGatewayId: `poll-gw-${i}-${randomUUID()}`,
        mode: "httpsPoll",
      });

      await seedActiveTransfer(extra.hostId, extra.sessionId, extra.lease.gatewayId);
      await seedActiveTransfer(extra.hostId, extra.sessionId, extra.lease.gatewayId);
    }
    const wssHost = await seedOutboundHostWithLease(db, {
      ownerGatewayId: `wss-gw-${randomUUID()}`,
      mode: "wss",
    });

    await expect(
      requester.requestObjectUpload(
        wssHost.hostId,
        wssHost.lease,
        { operation: "uploadRuntimeObject", arguments: [randomUUID()] },
        sha,
        payload,
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "execution_host_read_pressure" },
    });

    // 3. Symmetric: 4 wss hosts (2 each) block a fresh httpsPoll host
    await db.delete(executionHostReadRelays);
    for (let i = 0; i < 4; i += 1) {
      const w = await seedOutboundHostWithLease(db, {
        ownerGatewayId: `wss-sym-${i}-${randomUUID()}`,
        mode: "wss",
      });

      await seedActiveTransfer(w.hostId, w.sessionId, w.lease.gatewayId);
      await seedActiveTransfer(w.hostId, w.sessionId, w.lease.gatewayId);
    }
    const pollHost2 = await seedOutboundHostWithLease(db, {
      ownerGatewayId: `poll-sym-${randomUUID()}`,
      mode: "httpsPoll",
    });

    await expect(
      requester.requestObjectUpload(
        pollHost2.hostId,
        pollHost2.lease,
        { operation: "uploadRuntimeObject", arguments: [randomUUID()] },
        sha,
        payload,
      ),
    ).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "execution_host_read_pressure" },
    });
  } finally {
    await requester.shutdown();
  }
});

it("fails mid-window Replica A/B failover deterministically via barriers without bare sleeps", async () => {
  const db = sharedDatabase.db;
  const ownerGatewayId = `replica-b-${randomUUID()}`;
  const requesterGatewayId = `replica-a-${randomUUID()}`;
  const { hostId, lease } = await seedOutboundHostWithLease(db, {
    ownerGatewayId,
  });
  const w0 = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES, 0x51);
  const w1 = Buffer.from([0x52]);
  const totalLength = w0.byteLength + w1.byteLength;
  const objectSha = createHash("sha256").update(w0).update(w1).digest("hex");
  const producerInWindow1 = Promise.withResolvers<void>();
  const failoverCommitted = Promise.withResolvers<void>();
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected");
  };
  const ownerRelay = createWssReadRelay({
    db: db as never,
    gatewayId: ownerGatewayId,
    createListener: () => new Client({ connectionString: sharedDatabase.databaseUrl }),
    readLocal: unexpected,
    dispatchLedgerCommandLocal: unexpected,
    dispatchBindingLocal: unexpected,
    dispatchObjectReadLocal: unexpected,
    dispatchObjectUploadLocal: unexpected,
    dispatchMultiWindowUploadLocal: async (_lease, _row, helpers) => {
      await helpers.claimWindow(0);
      await helpers.acknowledgeWindow({
        windowIndex: 0,
        nextOffset: w0.byteLength,
        isFinal: false,
      });

      return await new Promise((_, reject) => {
        void releaseOwner.promise.then(() =>
          reject(new Error("replica B yielded after failover")),
        );
      });
    },
  });
  const releaseOwner = Promise.withResolvers<void>();
  const requesterRelay = makeIdleRelay(requesterGatewayId);

  try {
    const upload = requesterRelay.requestMultiWindowUpload(
      hostId,
      lease,
      { operation: "uploadRuntimeObject", arguments: [randomUUID()] },
      {
        totalLength,
        objectSha256: objectSha,
        generation: 1,
        readWindow: async (offset, length) => {
          if (offset === 0) return w0.subarray(0, length);
          producerInWindow1.resolve();
          await failoverCommitted.promise;

          return w1;
        },
      },
    );

    void upload.catch(() => undefined);
    await producerInWindow1.promise;
    await db
      .update(executionHostDelivery)
      .set({
        gatewayId: `replica-c-${randomUUID()}`,
        generation: 2n,
        sessionId: randomUUID(),
      })
      .where(eq(executionHostDelivery.hostId, hostId));
    failoverCommitted.resolve();

    await expect(upload).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "execution_host_lease_changed" },
    });
    const remaining = await db
      .select({ id: executionHostReadRelays.id })
      .from(executionHostReadRelays)
      .where(eq(executionHostReadRelays.requesterGatewayId, requesterGatewayId));

    expect(remaining).toEqual([]);
  } finally {
    failoverCommitted.resolve();
    releaseOwner.resolve();
    await requesterRelay.shutdown();
    await ownerRelay.shutdown();
  }
});

it("WSS acknowledgeRelayWindow verifies active delivery lease and skips bumping execution_commands.updated_at when assignment is not active", async () => {
  const db = sharedDatabase.db;
  const ownerUserId = randomUUID();

  await db.insert(users).values({
    id: ownerUserId,
    email: `wss-ack-owner-${ownerUserId.slice(0, 8)}@example.test`,
    name: "WSS Ack Owner",
    role: "member",
    accountStatus: "active",
  });
  const ownerGatewayId = `wss-gw-${randomUUID()}`;
  const { hostId, sessionId, lease } = await seedOutboundHostWithLease(db, {
    ownerGatewayId,
    mode: "wss",
    ownerUserId,
  });
  const project = await seedProjectRow(db);
  const runId = await seedRun(db, { projectId: project.id });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx as never, { runId, hostId, reason: "launch" }),
  );
  const oldUpdatedAt = new Date(Date.now() - 30_000);
  const w0 = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES, 0x61);
  const w1 = Buffer.from([0x62]);
  const totalLength = w0.byteLength + w1.byteLength;
  const objectSha = createHash("sha256").update(w0).update(w1).digest("hex");
  const { commandId } = await seedUploadCommandRow({
    hostId,
    runId,
    assignmentId: assignment.id,
    assignmentEpoch: assignment.epoch,
    sizeBytes: totalLength,
    sha256: objectSha,
    updatedAt: oldUpdatedAt,
  });
  const relayId = randomUUID();
  const attemptId = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + 60_000);
  const relayRequest = {
    operation: "uploadRuntimeObject" as const,
    arguments: [commandId] as [string],
    multiWindow: {
      attemptId,
      totalLength,
      objectSha256: objectSha,
      generation: 1,
      assignmentId: assignment.id,
      commandAttempts: 1,
    },
  };

  await db.insert(executionHostReadRelays).values({
    id: relayId,
    hostId,
    generation: 1n,
    sessionId,
    ownerGatewayId,
    requesterGatewayId: "req-gw",
    state: "running",
    request: relayRequest,
    attemptId,
    windowState: "window_claimed",
    windowIndex: 0,
    windowOffset: 0n,
    windowLength: w0.byteLength,
    windowSha256: sha256Hex(w0),
    transferBytes: w0,
    transferClaimed: true,
    windowExpiresAt: expiresAt,
    createdAt: now,
    expiresAt,
  });

  const relayRow = {
    id: relayId,
    request: relayRequest,
    hostId,
    ownerGatewayId,
    requesterGatewayId: "req-gw",
    expiresAt,
  };
  const validWssLease = {
    mode: "wss" as const,
    sessionId,
    generation: 1n,
    gatewayId: ownerGatewayId,
    attachmentId: lease.attachmentId,
  };
  const tryAck = (
    overrideLease: typeof validWssLease,
    windowIndex = 0,
    nextOffset = w0.byteLength,
    isFinal = false,
  ) =>
    db.transaction((tx) =>
      acknowledgeRelayWindow(
        tx as never,
        relayRow,
        { windowIndex, nextOffset, isFinal },
        overrideLease,
      ),
    );

  // Invalid WSS lease fields
  expect(await tryAck({ ...validWssLease, attachmentId: null })).toBe(false);
  expect(await tryAck({ ...validWssLease, attachmentId: randomUUID() })).toBe(false);
  expect(await tryAck({ ...validWssLease, sessionId: randomUUID() })).toBe(false);
  expect(await tryAck({ ...validWssLease, generation: 9n })).toBe(false);
  expect(await tryAck({ ...validWssLease, gatewayId: "other-gw" })).toBe(false);

  // closed_at set
  await db
    .update(executionHostDelivery)
    .set({ closedAt: new Date() })
    .where(eq(executionHostDelivery.hostId, hostId));
  expect(await tryAck(validWssLease)).toBe(false);
  await db
    .update(executionHostDelivery)
    .set({ closedAt: null })
    .where(eq(executionHostDelivery.hostId, hostId));

  // credential revoked
  await db
    .update(executionHostCredentials)
    .set({ state: "revoked", revokedAt: new Date() })
    .where(eq(executionHostCredentials.hostId, hostId));
  expect(await tryAck(validWssLease)).toBe(false);
  await db
    .update(executionHostCredentials)
    .set({ state: "active", revokedAt: null })
    .where(eq(executionHostCredentials.hostId, hostId));

  // enrollment credential_revoked_at set
  await db
    .update(executionHostEnrollments)
    .set({ credentialRevokedAt: new Date() })
    .where(eq(executionHostEnrollments.hostId, hostId));
  expect(await tryAck(validWssLease)).toBe(false);
  await db
    .update(executionHostEnrollments)
    .set({ credentialRevokedAt: null })
    .where(eq(executionHostEnrollments.hostId, hostId));

  // T26-6: personal-host owner suspended/disabled must fail hasActiveWssAckLease
  await db
    .update(users)
    .set({ accountStatus: "disabled" })
    .where(eq(users.id, ownerUserId));
  expect(await tryAck(validWssLease)).toBe(false);
  await db
    .update(users)
    .set({ accountStatus: "active" })
    .where(eq(users.id, ownerUserId));

  // T26-6: expired delivery lease must fail hasActiveWssAckLease
  await db
    .update(executionHostDelivery)
    .set({
      lastContactAt: new Date(Date.now() - 120_000),
      expiresAt: new Date(Date.now() - 60_000),
    })
    .where(eq(executionHostDelivery.hostId, hostId));
  expect(await tryAck(validWssLease)).toBe(false);
  await db
    .update(executionHostDelivery)
    .set({
      lastContactAt: new Date(),
      expiresAt: new Date(Date.now() + 60_000),
    })
    .where(eq(executionHostDelivery.hostId, hostId));

  // T26-6: missing MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY must fail hasActiveWssAckLease
  const [savedDelivery] = await db
    .select({ effectiveOperations: executionHostDelivery.effectiveOperations })
    .from(executionHostDelivery)
    .where(eq(executionHostDelivery.hostId, hostId));
  await db
    .update(executionHostDelivery)
    .set({
      effectiveOperations: (savedDelivery?.effectiveOperations ?? []).filter(
        (op) => op !== MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      ),
    })
    .where(eq(executionHostDelivery.hostId, hostId));
  expect(await tryAck(validWssLease)).toBe(false);
  await db
    .update(executionHostDelivery)
    .set({ effectiveOperations: savedDelivery?.effectiveOperations ?? [] })
    .where(eq(executionHostDelivery.hostId, hostId));

  // Inactive assignment -> window advances, but execution_commands.updated_at is NOT bumped
  await db
    .update(executionAssignments)
    .set({ state: "released", endedAt: new Date() })
    .where(eq(executionAssignments.id, assignment.id));
  expect(await tryAck(validWssLease, 0, w0.byteLength, false)).toBe(true);
  const [cmdWhileInactive] = await db
    .select({ updatedAt: executionCommands.updatedAt })
    .from(executionCommands)
    .where(eq(executionCommands.id, commandId));

  expect(cmdWhileInactive?.updatedAt.getTime()).toBe(oldUpdatedAt.getTime());

  // Active assignment -> window advances and execution_commands.updated_at IS bumped
  await db
    .update(executionAssignments)
    .set({ state: "active", endedAt: null })
    .where(eq(executionAssignments.id, assignment.id));
  await db
    .update(executionHostReadRelays)
    .set({
      windowState: "window_claimed",
      windowIndex: 1,
      windowOffset: BigInt(w0.byteLength),
      windowLength: w1.byteLength,
      windowSha256: sha256Hex(w1),
      transferBytes: w1,
      transferClaimed: true,
    })
    .where(eq(executionHostReadRelays.id, relayId));
  expect(await tryAck(validWssLease, 1, totalLength, true)).toBe(true);
  const [cmdWhileActive] = await db
    .select({ updatedAt: executionCommands.updatedAt })
    .from(executionCommands)
    .where(eq(executionCommands.id, commandId));

  expect(cmdWhileActive!.updatedAt.getTime()).toBeGreaterThan(
    oldUpdatedAt.getTime(),
  );
});

it("runs concurrent admitRelay and expireStaleWindowRelays without deadlock and enforces bounded LIMIT 64 with SKIP LOCKED", async () => {
  const db = sharedDatabase.db;
  const ownerGatewayId = `exp-owner-${randomUUID()}`;
  const { hostId, sessionId, lease } = await seedOutboundHostWithLease(db, {
    ownerGatewayId,
    effectiveOperations: ["health", "uploadRuntimeObject", MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY],
  });
  const seedExpiredRows = async (count: number): Promise<string[]> => {
    const ids: string[] = [];
    const now = new Date();
    const past = new Date(now.getTime() - 10_000);
    const future = new Date(now.getTime() + 120_000);
    const values = Array.from({ length: count }, () => {
      const id = randomUUID();
      const attemptId = randomUUID();

      ids.push(id);

      return {
        id,
        hostId,
        generation: 1n,
        sessionId,
        ownerGatewayId,
        requesterGatewayId: "dead-req",
        state: "running" as const,
        request: {
          operation: "uploadRuntimeObject" as const,
          arguments: [randomUUID()] as [string],
          multiWindow: {
            attemptId,
            totalLength: MAX_OBJECT_RESPONSE_BYTES + 1,
            objectSha256: "a".repeat(64),
            generation: 1,
          },
        },
        attemptId,
        windowState: "awaiting_producer" as const,
        windowExpiresAt: past,
        createdAt: now,
        expiresAt: future,
      };
    });

    await db.insert(executionHostReadRelays).values(values);

    return ids;
  };
  const unexpected = async (): Promise<never> => {
    throw new Error("unexpected");
  };
  // Pause background relay 1s setInterval pumps so exact-count & SKIP LOCKED
  // assertions never race against background claim() ticks.
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  const reqRelay = makeIdleRelay(`exp-req-${randomUUID()}`);
  let ownerRelay: ReturnType<typeof createWssReadRelay> | undefined;

  try {
    // 1. Bounded LIMIT 64: 70 expired rows -> first call expires exactly 64 (before ownerRelay starts)
    await seedExpiredRows(70);
    expect(await reqRelay.expireStaleWindowRelays()).toBe(64);
    expect(await reqRelay.expireStaleWindowRelays()).toBe(6);

    // 2. SKIP LOCKED + concurrent admitRelay & expireStaleWindowRelays without deadlock
    vi.useRealTimers();
    const [pinnedId] = await seedExpiredRows(30);
    const holder = await sharedDatabase.pool.connect();

    try {
      await holder.query("BEGIN");
      await holder.query(
        "SELECT id FROM execution_host_read_relays WHERE id = $1 FOR UPDATE",
        [pinnedId],
      );
      ownerRelay = createWssReadRelay({
        db: db as never,
        gatewayId: ownerGatewayId,
        createListener: () =>
          new Client({ connectionString: sharedDatabase.databaseUrl }),
        readLocal: async () => ({ status: 200, body: { ok: true } }),
        dispatchLedgerCommandLocal: unexpected,
        dispatchBindingLocal: unexpected,
        dispatchObjectReadLocal: unexpected,
        dispatchObjectUploadLocal: unexpected,
      });
      const results = await Promise.all([
        reqRelay.expireStaleWindowRelays(),
        reqRelay.expireStaleWindowRelays(),
        reqRelay.request(hostId, lease, { operation: "health", arguments: [] }),
        reqRelay.request(hostId, lease, { operation: "health", arguments: [] }),
      ]);

      expect(results[2]).toEqual({ status: 200, body: { ok: true } });
      expect(results[3]).toEqual({ status: 200, body: { ok: true } });
      const [pinnedRow] = await db
        .select({ state: executionHostReadRelays.state })
        .from(executionHostReadRelays)
        .where(eq(executionHostReadRelays.id, pinnedId!));

      expect(pinnedRow?.state).toBe("running");
      // Shut down ownerRelay before unlocking pinnedId so no trailing pg_notify pump races the final count.
      await ownerRelay.shutdown();
      ownerRelay = undefined;
      await holder.query("ROLLBACK");
    } finally {
      await holder.query("ROLLBACK").catch(() => undefined);
      holder.release();
    }
    expect(await reqRelay.expireStaleWindowRelays()).toBe(1);
  } finally {
    await reqRelay.shutdown();
    await ownerRelay?.shutdown();
    vi.useRealTimers();
  }
}, 60_000);

it("surfaces runtime_object_integrity_mismatch instead of unknownCommandOutcome for corrupt 0 B, 1..8 MiB, and >8 MiB lazy readWindow", async () => {
  const db = sharedDatabase.db;
  const gateway = createExecutionHostWssGateway(db as never);

  try {
    const { hostId } = await seedOutboundHostWithLease(db, {
      ownerGatewayId: `corrupt-gw-${randomUUID()}`,
      mode: "wss",
    });
    const project = await seedProjectRow(db);
    const runId = await seedRun(db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx as never, { runId, hostId, reason: "launch" }),
    );
    const assertIntegrityRefusal = (error: unknown) => {
      const err = error as {
        code?: string;
        details?: { reason?: string; transport?: string };
      };
      expect(["CONFLICT", "ACP_PROTOCOL"]).toContain(err.code);
      expect(err.details?.reason).toBe("runtime_object_integrity_mismatch");
      expect(err.details?.transport).toBeUndefined();
      return true;
    };

    // 1. 1..8 MiB single-window lazy readWindow corruption
    const sizeBytes = 2 * 1024 * 1024;
    const expectedBytes = Buffer.alloc(sizeBytes, 0xaa);
    const corruptBytes = Buffer.alloc(sizeBytes, 0xbb);
    const { commandId } = await seedUploadCommandRow({
      hostId,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      sizeBytes,
      sha256: sha256Hex(expectedBytes),
    });

    await expect(
      gateway.uploadRuntimeObject(
        hostId,
        commandId,
        undefined,
        async () => corruptBytes,
      ),
    ).rejects.toSatisfy(assertIntegrityRefusal);

    // 2. 0 B multi-window lazy readWindow corruption (wrong length & wrong sha256)
    const { commandId: emptyCmdId } = await seedUploadCommandRow({
      hostId,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      sizeBytes: 0,
      sha256: sha256Hex(Buffer.alloc(0)),
    });
    await expect(
      gateway.uploadRuntimeObject(
        hostId,
        emptyCmdId,
        undefined,
        async () => Buffer.from("unexpected-non-empty"),
      ),
    ).rejects.toSatisfy(assertIntegrityRefusal);

    // 3. >8 MiB multi-window lazy readWindow corruption (wrong length on window 0)
    const largeSize = 9 * 1024 * 1024;
    const { commandId: largeCmdId } = await seedUploadCommandRow({
      hostId,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      sizeBytes: largeSize,
      sha256: sha256Hex(Buffer.alloc(largeSize, 0xcc)),
    });
    await expect(
      gateway.uploadRuntimeObject(
        hostId,
        largeCmdId,
        undefined,
        async () => Buffer.alloc(16, 0xdd),
      ),
    ).rejects.toSatisfy(assertIntegrityRefusal);
  } finally {
    await gateway.shutdown();
  }
});

it.each(["httpsPoll", "wss"] as const)(
  "IT-EDGE-ISO-16 preserves the protected pid-free create reply over %s",
  async (mode) => {
    const db = sharedDatabase.db;
    const gateway = createExecutionHostWssGateway(db);
    const bootId = randomUUID();
    const storeId = randomUUID();
    const effectiveOperations = [
      "createSession",
      "getCommandReceipt",
      "capabilities",
      CAPABILITY_PROFILE_V2,
      EXECUTION_ISOLATION,
    ];
    const { hostId, sessionId, privateKey, lease } =
      await seedOutboundHostWithLease(db, {
        ownerGatewayId: randomUUID(),
        mode,
        effectiveOperations,
        bootId,
        storeId,
      });
    const [host] = await db
      .select()
      .from(executionHosts)
      .where(eq(executionHosts.id, hostId));
    const project = await seedProjectRow(db);
    const commandId = asCommandId(randomUUID());
    const workspaceId = asExecutionWorkspaceId(
      `ws_${randomUUID().replaceAll("-", "")}`,
    );
    const now = new Date();
    const policy: EffectiveIsolationPolicy = {
      version: 1,
      workspace: "none",
      network: "none",
      destinationIds: [],
      serviceIds: [],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 60_000,
        memoryBytes: 1_073_741_824,
        cpuMillicores: 1000,
        processes: 16,
      },
    };
    const userId = await seedActiveUser(db);
    await db
      .insert(platformRuntimeSettings)
      .values({ id: "singleton" })
      .onConflictDoNothing();
    await db
      .update(platformRuntimeSettings)
      .set({ isolationAdmissionState: "active" });
    await db
      .update(projects)
      .set({ isolationRevision: 1n, isolationPolicy: { required: true } })
      .where(eq(projects.id, project.id));
    const runId = randomUUID();
    await db.insert(runs).values({
      id: runId,
      projectId: project.id,
      runKind: "scratch",
      status: "Pending",
      flowVersion: "scratch",
      flowRevision: "manual",
      createdByUserId: userId,
      isolationCaptureVersion: 1,
      isolationDecisions: {
        workspace: null,
        slots: [
          {
            version: 1,
            slot: "default",
            runnerId: null,
            required: true,
            policy,
            policyDigest: isolationPolicyDigest(policy),
            sourceRevisions: {
              platform: 0,
              project: { id: project.id, revision: 1 },
              runner: null,
              authorityDigest: "b".repeat(64),
            },
          },
        ],
      },
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId, reason: "launch" }),
    );
    const assignmentId = asAssignmentId(assignment.id);
    await db
      .update(executionAssignments)
      .set({ executionWorkspaceId: workspaceId })
      .where(eq(executionAssignments.id, assignmentId));
    await db.insert(workspaces).values({
      id: randomUUID(),
      runId,
      projectId: project.id,
      branch: "fixture",
      ownershipKind: "host_owned",
      executionHostId: hostId,
      executionWorkspaceId: workspaceId,
      workspaceGeneration: 1,
      preparationAssignmentId: assignmentId,
      workspaceInputDigest: "b".repeat(64),
    });
    await db.insert(executionCommands).values({
      id: randomUUID(),
      runId,
      executionAssignmentId: assignmentId,
      executionHostId: hostId,
      assignmentEpoch: assignment.epoch,
      kind: "workspace.materialize",
      targetSessionId: workspaceId,
      state: "succeeded",
      maxAttempts: 3,
      completedAt: now,
      payload: { generation: 1, manifestDigest: "b".repeat(64), objects: [] },
      result: {
        generation: 1,
        inputGeneration: 1,
        manifestDigest: "b".repeat(64),
      },
    });
    await db
      .update(workspaces)
      .set({ workspaceMaterializationGeneration: 1 })
      .where(eq(workspaces.runId, runId));
    await db.update(runs).set({ status: "Running" }).where(eq(runs.id, runId));
    const isolationIntent = {
      version: 1,
      owner: {
        kind: "acp_session",
        commandId,
        runId,
        assignmentId,
        assignmentEpoch: assignment.epoch,
        slot: "default",
      },
      target: {
        hostKey: host.hostKey,
        bootId,
        storeId,
        capabilityDigest: "a".repeat(64),
        workspace: { id: workspaceId, generation: 1 },
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest: "b".repeat(64),
      expiresAt: new Date(now.getTime() + 60_000).toISOString(),
    } satisfies IsolationIntent;
    const envelope = {
      command: {
        id: commandId,
        kind: "session.create",
        issuedAt: now.toISOString(),
      },
      fence: {
        hostKey: host.hostKey,
        runId,
        assignmentId,
        assignmentEpoch: assignment.epoch,
      },
      payload: {
        stepId: "scratch",
        sessionName: "default",
        executionWorkspaceId: workspaceId,
        executor: { agent: "codex", model: "fixture" },
        isolationIntent,
      },
    } as const;
    await db.transaction(async (tx) => {
      const [command] = await tx
        .insert(executionCommands)
        .values({
          id: commandId,
          runId,
          executionAssignmentId: assignmentId,
          executionHostId: hostId,
          assignmentEpoch: assignment.epoch,
          kind: "session.create",
          maxAttempts: 3,
          createdAt: now,
          state: "delivering",
          attempts: 1,
          payload: redactPayload("session.create", envelope.payload),
          createIntent: storeCreateIntent({
            envelope,
            generation: 0,
            supersedesCommandId: null,
            sessionFallback: false,
            owner: {
              variant: "scratch",
              scratchRunId: runId,
              turnId: assignmentId,
              promptOrdinal: 0,
            },
            continuation: {
              version: 1,
              kind: "initial",
              sourceMessageId: null,
              payload: null,
            },
          }),
        })
        .returning();
      await persistSessionIsolation(tx as unknown as Db, command);
    });

    const transport = createOutboundExecutionHostTransport(hostId, gateway);
    const server = createServer((_request, response) =>
      response.writeHead(404).end(),
    );
    let socket: WebSocket | undefined;
    try {
      await db
        .update(executionHostDelivery)
        .set({ effectiveOperations: ["createSession"] })
        .where(eq(executionHostDelivery.hostId, hostId));
      await expect(transport.createSession(envelope)).rejects.toMatchObject({
        details: {
          reason: "waiting_for_transport_capability",
          transport: "not_sent",
        },
      });
      expect(
        await db
          .select()
          .from(executionHostReadRelays)
          .where(eq(executionHostReadRelays.hostId, hostId)),
      ).toHaveLength(0);
      await db
        .update(executionHostDelivery)
        .set({ effectiveOperations })
        .where(eq(executionHostDelivery.hostId, hostId));

      const receivedWss = Promise.withResolvers<ExecutionHostControlCommand>();
      if (mode === "wss") {
        const offerId = randomUUID();
        const attemptId = randomUUID();
        await db.insert(executionHostSessionOffers).values({
          id: offerId,
          hostId,
          credentialGeneration: 1n,
          attemptId,
          mode: "wss",
          hello: {
            wireVersion: 1,
            bootId,
            storeId,
            supportedWireVersions: [1],
            capabilities: effectiveOperations,
            transportMode: "wss",
            successorPublicKey: lease.successorPublicKey,
          } as never,
          helloDigest: "a".repeat(64),
          wireVersion: 1,
          effectiveOperations,
          expiresAt: new Date(now.getTime() + 60_000),
        });
        server.on("upgrade", (request, connection, head) => {
          void gateway.upgrade(request, connection, head);
        });
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("Missing WSS test port");
        const client = new WebSocket(
          `ws://127.0.0.1:${address.port}/api/execution-host/v1/channel`,
          EXECUTION_HOST_CONTROL_PROTOCOL,
          { headers: { authorization: `Bearer eho1.${offerId}` } },
        );
        socket = client;
        client.on("message", (raw) => {
          const frame = readWssCommand(JSON.parse(raw.toString()));
          if (frame.payload.operation === "createSession")
            receivedWss.resolve(frame);
        });
        await new Promise<void>((resolve, reject) => {
          client.once("open", resolve);
          client.once("error", reject);
        });
        const [offer] = await db
          .select()
          .from(executionHostSessionOffers)
          .where(eq(executionHostSessionOffers.id, offerId));
        if (!offer.gatewayId || !offer.attachmentId)
          throw new Error("Missing WSS attachment");
        await db
          .update(executionHostDelivery)
          .set({
            gatewayId: offer.gatewayId,
            attachmentId: offer.attachmentId,
            attemptId,
          })
          .where(eq(executionHostDelivery.hostId, hostId));
      }

      const result = transport.createSession(envelope);
      void result.catch(() => undefined);
      const receive = { sessionId, generation: "1", pollNonce: randomUUID() };
      const frame = await Promise.race([
        mode === "wss"
          ? receivedWss.promise
          : receiveHttpsFrames(
              db,
              deliveryAuthorization(
                receive,
                "receive",
                Date.now(),
                receive,
                privateKey,
              ),
              receive,
              AbortSignal.timeout(5_000),
            ).then(({ frames }) => frames[0]),
        result.then(() => {
          throw new Error("Create completed before its relay frame");
        }),
      ]);
      expect(frame).toMatchObject({
        kind: "command",
        payload: { operation: "createSession", arguments: [envelope] },
      });

      const hostSessionId = randomUUID();
      const body = {
        sessionId: hostSessionId,
        acpSessionId: "protected-acp",
        steeringSupported: true,
        isolationApplied: {
          version: 1,
          owner: isolationIntent.owner,
          target: isolationIntent.target,
          policyDigest: isolationIntent.policyDigest,
          executionId: randomUUID(),
          hostSessionId,
          driver: "darwin_seatbelt",
          class: "isolated",
          authorityDigest: isolationIntent.authorityDigest,
          appliedAt: now.toISOString(),
        },
      };
      const send = {
        sessionId,
        generation: "1",
        frames: [
          {
            kind: "reply",
            sessionId,
            generation: "1",
            correlationId: frame.correlationId,
            payload: {
              operation: "createSession",
              result: { status: 201, body },
            },
          },
        ],
      };
      if (socket) socket.send(JSON.stringify(send.frames[0]));
      else
        await acceptHttpsFrames(
          db,
          deliveryAuthorization(send, "send", Date.now(), send, privateKey),
          send,
        );
      await expect(result).resolves.toEqual(body);

      if (mode === "httpsPoll") {
        // Discard the returned reply before it is consumed by the command owner.
        await db
          .update(executionCommands)
          .set({ transportState: "unknown" })
          .where(eq(executionCommands.id, commandId));
        const replica = createExecutionHostWssGateway(db);
        try {
          const recovery = createOutboundExecutionHostTransport(
            hostId,
            replica,
          ).createSession(envelope);
          void recovery.catch(() => undefined);
          const replay = {
            sessionId,
            generation: "1",
            pollNonce: randomUUID(),
            previousPollNonce: receive.pollNonce,
          };
          const [lookup] = (
            await receiveHttpsFrames(
              db,
              deliveryAuthorization(
                replay,
                "receive",
                Date.now(),
                replay,
                privateKey,
              ),
              replay,
              AbortSignal.timeout(5_000),
            )
          ).frames;
          expect(lookup).toMatchObject({
            kind: "command",
            payload: {
              operation: "getCommandReceipt",
              arguments: [commandId],
            },
          });
          const recovered = {
            sessionId,
            generation: "1",
            frames: [
              {
                kind: "reply",
                sessionId,
                generation: "1",
                correlationId: lookup.correlationId,
                payload: {
                  operation: "getCommandReceipt",
                  result: {
                    status: 200,
                    body: {
                      receiptVersion: 2,
                      commandId,
                      kind: "session.create",
                      hostKey: host.hostKey,
                      runId,
                      assignmentId,
                      assignmentEpoch: assignment.epoch,
                      hostSessionId: null,
                      requestSchema: "maister.command.request.v2",
                      requestSha256: createReceiptRequestDigest(envelope),
                      receivedAt: now.toISOString(),
                      phase: "completed",
                      httpStatus: 201,
                      terminal: {
                        outcomeVersion: 2,
                        status: "succeeded",
                        eventId: randomUUID(),
                        streamId: randomUUID(),
                        sequence: "1",
                        result: body,
                        error: null,
                      },
                    },
                  },
                },
              },
            ],
          };
          await acceptHttpsFrames(
            db,
            deliveryAuthorization(
              recovered,
              "send",
              Date.now(),
              recovered,
              privateKey,
            ),
            recovered,
          );
          await expect(recovery).resolves.toEqual(body);
          expect(await db.select().from(executionHostReadRelays)
          .where(eq(executionHostReadRelays.hostId, hostId))).toHaveLength(0);
      } finally {
          await replica.shutdown();
        }
      }
    } finally {
      socket?.terminate();
      await gateway.shutdown();
      if (server.listening)
        await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  30_000,
);

it.each(["wss", "httpsPoll"] as const)(
  "T23 rehydrates pinned file verification over %s and replays the assigned host seal",
  async (mode) => {
    const db = sharedDatabase.db;
    const supervisor = await startRealSupervisor();
    const gateway = createExecutionHostWssGateway(db);
    const replica = createExecutionHostWssGateway(db);
    const server = createServer();
    let socket: WebSocket | undefined;
    try {
      vi.stubEnv("MAISTER_SUPERVISOR_URL", supervisor.url);
      const health = await createLocalDirectTransport().health();
      if (health.kind !== "ready" || !health.identity)
        throw new Error("Missing disposable host identity");
      const { hostKey, bootId } = health.identity;
      const direct = createLocalDirectTransport({ endpoint: { url: supervisor.url, hostKey } });
      const caps = await direct.capabilities();
      if (!caps?.storeId) throw new Error("Missing disposable host store identity");
      const { storeId } = caps;
      const operations = ["verifyWorkspaceOutputs", "session.output-verification.v1"];
      const { hostId, sessionId, privateKey, lease } = await seedOutboundHostWithLease(db, {
        ownerGatewayId: randomUUID(), mode, hostKey, bootId, storeId, effectiveOperations: operations,
      });

      const project = await seedProjectRow(db);
      const [boundProject] = await db.update(projects)
        .set({ repoUrl: "https://github.com/fixture/verification.git" })
        .where(eq(projects.id, project.id)).returning();
      const userId = await seedActiveUser(db);
      await db.insert(executionHostProjectGrants).values({
        hostId,
        projectId: project.id,
        revision: 1n,
        approvedByUserId: userId,
        approvedAt: new Date(),
        repositoryId: project.id,
        sourceRevision: boundProject.executionHostSourceRevision.toString(),
        bindingDigest: bindingDigest(boundProject, hostId, null),
        appliedAt: new Date(),
        bindingAckGeneration: 1n,
        bindingAckAction: "install",
      });

      const revision = randomUUID();
      const manifest = {
        schemaVersion: 1,
        name: "Relay output verification",
        compat: { engine_min: "3.18.0" },
        nodes: [{
          id: "gen",
          type: "ai_coding",
          action: { prompt: "Write the assigned file" },
          output: { produces: [{ id: "result", path: "result.md", kind: "generic_file", allow_empty: false }] },
          transitions: { success: "done" },
        }],
      };
      await db.insert(flowRevisions).values({
        id: revision, flowRefId: revision, source: "local", versionLabel: "v1",
        resolvedRevision: revision, manifestDigest: sha256Hex(Buffer.from(JSON.stringify(manifest))),
        schemaVersion: 1, manifest, installedPath: project.repoPath,
      });
      const runId = await seedRun(db, { projectId: project.id, runKind: "flow" });
      const assignment = await db.transaction((tx) => mintAssignment(tx, { runId, hostId, reason: "launch" }));
      const directory = join(supervisor.runtimeRoot, "workspaces", runId);
      await mkdir(directory, { recursive: true });
      const { executionWorkspaceId } = await direct.adoptWorkspace(buildEnvelope({
        kind: "workspace.adopt",
        commandId: randomUUID(),
        runId,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        hostKey,
        payload: { runId, projectSlug: project.slug, kind: "directory", path: directory },
      }));
      await db.update(executionAssignments)
        .set({ executionWorkspaceId: asExecutionWorkspaceId(executionWorkspaceId) })
        .where(eq(executionAssignments.id, assignment.id));
      await db.insert(workspaces).values({
        id: randomUUID(), runId, projectId: project.id, branch: "fixture",
        ownershipKind: "host_owned", executionHostId: hostId,
        executionWorkspaceId, workspaceGeneration: 1, preparationAssignmentId: assignment.id,
        workspaceInputDigest: "a".repeat(64),
      });
      const expiresAt = new Date(Date.now() + 60_000);
      await db.update(runs).set({
        status: "Running", flowRevisionId: revision, flowDriverToken: randomUUID(),
        flowDriverLeaseExpiresAt: expiresAt,
      }).where(eq(runs.id, runId));
      const nodeAttemptId = randomUUID();
      const commandId = outputVerificationCommandId({ nodeAttemptId, mode: "verify", promptOrdinal: 0 });
      const request: WorkspaceOutputVerificationRequest = {
        commandId, runId, assignmentId: assignment.id, assignmentEpoch: assignment.epoch, storeId,
        payload: {
          mode: "verify", workspaceGeneration: 1, nodeAttemptId, promptOrdinal: 0,
          files: [{ id: "result", path: "result.md", allowEmpty: false, baselineSha256: null }],
        },
      };
      await db.insert(nodeAttempts).values({
        id: nodeAttemptId, runId, nodeId: "gen", nodeType: "ai_coding", status: "Running",
        outputRepairSnapshot: {
          schemaVersion: 1,
          pendingVerification: {
            commandId, mode: "verify", promptOrdinal: 0,
            requestDigest: workspaceOutputVerificationRequestDigest(executionWorkspaceId, request),
            startedAt: new Date().toISOString(),
          },
        },
      });

      let receivedWss = Promise.withResolvers<ExecutionHostControlCommand>();
      async function attachWss(target: typeof gateway) {
        await db.delete(executionHostSessionOffers).where(eq(executionHostSessionOffers.hostId, hostId));
        const offerId = randomUUID();
        const attemptId = randomUUID();
        await db.insert(executionHostSessionOffers).values({
          id: offerId, hostId, credentialGeneration: 1n, attemptId, mode,
          hello: {
            wireVersion: 1, bootId, storeId, supportedWireVersions: [1], capabilities: operations,
            transportMode: mode, successorPublicKey: lease.successorPublicKey,
          } as never,
          helloDigest: "a".repeat(64), wireVersion: 1, effectiveOperations: operations, expiresAt,
        });
        server.removeAllListeners("upgrade");
        server.on("upgrade", (req, connection, head) => {
          void target.upgrade(req, connection, head);
        });
        if (!server.listening) await new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", resolve);
        });
        const address = server.address();
        if (!address || typeof address === "string") throw new Error("Missing WSS test port");
        const client = new WebSocket(
          `ws://127.0.0.1:${address.port}/api/execution-host/v1/channel`,
          EXECUTION_HOST_CONTROL_PROTOCOL,
          { headers: { authorization: `Bearer eho1.${offerId}` } },
        );
        socket = client;
        client.on("message", (raw) => receivedWss.resolve(readWssCommand(JSON.parse(raw.toString()))));
        await new Promise<void>((resolve, reject) => {
          client.once("open", resolve);
          client.once("error", reject);
        });
        const [offer] = await db.select().from(executionHostSessionOffers)
          .where(eq(executionHostSessionOffers.id, offerId));
        if (!offer.gatewayId || !offer.attachmentId) throw new Error("Missing WSS attachment");
        await db.update(executionHostDelivery)
          .set({ gatewayId: offer.gatewayId, attachmentId: offer.attachmentId, attemptId, closedAt: null })
          .where(eq(executionHostDelivery.hostId, hostId));
      }

      if (mode === "wss") await attachWss(gateway);
      const content = Buffer.from("# Assigned output\n");
      await writeFile(join(directory, "result.md"), content);
      const transport = createOutboundExecutionHostTransport(hostId, gateway);
      const verify = transport.verifyWorkspaceOutputs;
      const hostVerify = direct.verifyWorkspaceOutputs;
      if (!verify || !hostVerify) throw new Error("Missing verification method");
      const primary = await seedOutboundHostWithLease(db, {
        ownerGatewayId: randomUUID(), mode, effectiveOperations: operations,
      });
      const ineligible = await seedOutboundHostWithLease(db, {
        ownerGatewayId: randomUUID(), mode, effectiveOperations: ["verifyWorkspaceOutputs"],
      });
      const primaryVerify = createOutboundExecutionHostTransport(primary.hostId, gateway).verifyWorkspaceOutputs;
      const ineligibleVerify = createOutboundExecutionHostTransport(ineligible.hostId, gateway).verifyWorkspaceOutputs;
      if (!primaryVerify || !ineligibleVerify) throw new Error("Missing verification method for control hosts");
      await expect(primaryVerify(executionWorkspaceId, request)).rejects.toMatchObject({
        details: { reason: "stale_witness" },
      });
      await expect(ineligibleVerify(executionWorkspaceId, request)).rejects.toMatchObject({
        details: { reason: "execution_host_operation_unavailable" },
      });
      for (const control of [primary, ineligible]) {
        expect(await db.select().from(executionHostReadRelays)
          .where(eq(executionHostReadRelays.hostId, control.hostId))).toHaveLength(0);
      }
      await expect(verify(executionWorkspaceId, {
        ...request, payload: { ...request.payload, promptOrdinal: 1 },
      })).rejects.toMatchObject({ details: { reason: "command_digest_mismatch" } });

      let previousPollNonce: string | undefined;
      const deliver = async (
        seal: ReturnType<typeof hostVerify>,
        onComplete?: () => Promise<void>,
      ) => {
        void seal.catch(() => undefined);
        const pollNonce = randomUUID();
        const poll = { sessionId, generation: "1", pollNonce, ...(previousPollNonce ? { previousPollNonce } : {}) };
        const frame = await Promise.race([
          mode === "wss" ? receivedWss.promise : receiveHttpsFrames(
            db, deliveryAuthorization(poll, "receive", Date.now(), poll, privateKey),
            poll, AbortSignal.timeout(5_000),
          ).then(({ frames }) => frames[0]),
          seal.then(() => { throw new Error("Verification returned before relay delivery"); }),
        ]);
        previousPollNonce = pollNonce;
        receivedWss = Promise.withResolvers<ExecutionHostControlCommand>();
        if (frame?.kind !== "command" || frame.payload.operation !== "verifyWorkspaceOutputs")
          throw new Error("Missing verification command frame");
        expect(frame.payload.arguments).toEqual([executionWorkspaceId, request]);
        const body = await hostVerify(...frame.payload.arguments);
        if (onComplete) {
          await onComplete();
          return body;
        }
        const reply = { sessionId, generation: "1", frames: [{
          kind: "reply", sessionId, generation: "1", correlationId: frame.correlationId,
          payload: { operation: "verifyWorkspaceOutputs", result: { status: 200, body } },
        }] };
        if (socket) socket.send(JSON.stringify(reply.frames[0]));
        else await acceptHttpsFrames(db, deliveryAuthorization(reply, "send", Date.now(), reply, privateKey), reply);
        return body;
      };
      const seal = verify(executionWorkspaceId, request);
      const original = await deliver(seal, async () => {
        if (socket) {
          const closed = new Promise<void>((resolve) => socket!.once("close", resolve));
          socket.terminate();
          await closed;
        }
        await gateway.shutdown();
      });
      await expect(seal).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" });
      expect(original).toMatchObject({
        replayed: false,
        entries: [{ status: "sealed", sha256: sha256Hex(content), objectId: expect.any(String) }],
      });
      await writeFile(join(directory, "result.md"), "# Changed after sealing\n");
      if (mode === "wss") await attachWss(replica);
      const recoveredTransport = createOutboundExecutionHostTransport(hostId, replica);
      const recoveredVerify = recoveredTransport.verifyWorkspaceOutputs;
      if (!recoveredVerify) throw new Error("Replica does not support output verification");
      const replay = recoveredVerify(executionWorkspaceId, request);
      await deliver(replay);
      await expect(replay).resolves.toEqual({ ...original, replayed: true });
    } finally {
      vi.unstubAllEnvs();
      socket?.terminate();
      await Promise.all([gateway.shutdown(), replica.shutdown()]);
      if (server.listening) await new Promise<void>((resolve) => server.close(() => resolve()));
      await supervisor.stop();
      await rm(supervisor.runtimeRoot, { recursive: true, force: true });
    }
  },
  60_000,
);
