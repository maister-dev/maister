import type { Db } from "../db";
import type {
  ExecutionHostTransport,
  RuntimeObjectMetadata,
} from "../contracts";
import type { ExecutionHost } from "@/lib/db/schema";
import type { RealSupervisor } from "@/test-support/real-supervisor";

import { createHash, randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { and, eq } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { mintAssignment, releaseAssignmentForRun } from "../assignments";
import { createExecutionHosts } from "../client";
import { claimDelivering, getCommand, insertCommand, requeueDelivering } from "../commands";
import { defaultTransport } from "../default-transport";
import { ingestRuntimeEvent } from "../events/ingest";
import {
  projectCanonicalRuntimeObjects,
  projectRuntimeObject,
} from "../events/runtime-object-projector";
import { buildEnvelope } from "../ledger";
import { UNKNOWN_OUTCOME_DETAIL } from "../contracts";
import { recoverExecutionCommands } from "../recovery";
import {
  ensureLocalExecutionHost,
  resetRegistrarStateForTests,
} from "../registrar";
import { primeResolverForTests, resetResolverForTests } from "../resolver";
import { reduceRuntimeObjectEvidence } from "../runtime-object-evidence";
import {
  assertRuntimeObjectsReferenceable,
  RuntimeObjectHeldError,
} from "../runtime-object-holds";
import { sweepExpiredRuntimeObjects } from "../runtime-object-retention";
import {
  openRuntimeObjectContent,
  publishRuntimeObject,
  readRuntimeObjectContent,
  settleLostReserveDelete,
} from "../runtime-objects";

import {
  executionAssignments,
  executionCommands,
  executionEvents,
  executionRuntimeObjectRetentionProgress,
  executionRuntimeObjects,
  mediaPublications,
  projectMembers,
  runSessionIncarnations,
  runSessions,
  runs,
  scratchAttachments,
  scratchTurnInputCaptures,
  scratchTurnInputItems,
  users,
} from "@/lib/db/schema";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";
import { seedMember } from "@/test-support/durable-workers-seed";
import { MaisterError } from "@/lib/errors";
import { scratchUploadLogicalName } from "@/lib/scratch-runs/attachments";
import { withPinnedSupervisorEndpoint } from "@/lib/supervisor-client";
import {
  seedProjectRow,
  seedRun,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  startRealSupervisor,
  useRealSupervisorUrl,
} from "@/test-support/real-supervisor";
import { mkdtempReal } from "@/test-support/worktree-test-root";

let database: StartedPostgresTestDb;
let db: Db;
let supervisor: RealSupervisor;
let host: ExecutionHost;
let transport: ExecutionHostTransport;
let restoreUrl: (() => void) | undefined;
let sequence: string | undefined;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "runtime_object_lifecycle",
  });
  db = database.db as unknown as Db;
  supervisor = await startRealSupervisor({
    runtimeRoot: await mkdtempReal("s31-host-"),
  });
  restoreUrl = useRealSupervisorUrl(supervisor.url);
  resetRegistrarStateForTests();
  resetResolverForTests();
  transport = defaultTransport();
  const registration = await ensureLocalExecutionHost({ db, transport });

  expect(registration.status).toBe("registered");
  if (registration.status !== "registered")
    throw new Error("fixture host registration failed");
  host = registration.host;
  // Deliver the real outbox through production ingestion at explicit barriers.
  // Memoizing registration prevents the autonomous consumer from racing them.
  primeResolverForTests(host);
}, 180_000);

afterAll(async () => {
  restoreUrl?.();
  resetResolverForTests();
  resetRegistrarStateForTests();
  await supervisor?.kill();
  await database?.stop();
});

async function fixture(overrides: Partial<ExecutionHostTransport> = {}, runKind: "flow" | "scratch" = "scratch") {
  const project = await seedProjectRow(database.db);
  const runId = await seedRun(database.db, { projectId: project.id, runKind });
  const assignment = await db.transaction((tx) =>
    mintAssignment(tx, {
      runId,
      hostId: host.id,
      reason: "launch",
    }),
  );
  const client = await createExecutionHosts({
    db,
    transport: { ...transport, ...overrides },
  }).forAssignment(assignment);
  const bytes = new TextEncoder().encode("sealed fixture bytes");
  const objectId = randomUUID();
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  const reservation = {
    objectId,
    kind: "generated_artifact" as const,
    logicalName: "fixture.txt",
    mimeType: "text/plain",
    sizeBytes: bytes.byteLength,
    sha256,
    generation: 1,
    retentionClass: "run" as const,
  };

  await client.reserveRuntimeObject(reservation);

  return {
    client,
    runId,
    assignment,
    reservation,
    input: { objectId, generation: 1, sha256, bytes },
  };
}

async function catalogue(objectId: string) {
  const [row] = await db
    .select()
    .from(executionRuntimeObjects)
    .where(eq(executionRuntimeObjects.id, objectId));

  return row;
}

async function deliverAvailable(objectId: string): Promise<void> {
  const signal = AbortSignal.timeout(10_000);

  for await (const envelope of transport.streamRuntimeEvents({
    afterSequence: sequence,
    signal,
  })) {
    await ingestRuntimeEvent({ db, executionHostId: host.id, envelope });
    sequence = envelope.sequence;
    if (envelope.envelopeVersion !== 1) throw new Error("unexpected workspace event in runtime object fixture");
    const summary = await projectCanonicalRuntimeObjects({
      db,
      runId: envelope.runId,
    });

    expect(summary.poisoned).toBe(false);
    if (
      envelope.eventType === "runtime_object.available" &&
      envelope.payload.objectId === objectId
    )
      return;
  }
  throw new Error("fixture outbox closed before object availability");
}

describe("runtime object intent and seal reconciliation through a real host", () => {
  it.each([undefined, { start: 2, end: 4 }])(
    "verifies actual response bytes against the catalogue for range %j",
    async (range) => {
      const { client, runId, input } = await fixture();

      await client.uploadRuntimeObject(input);
      await deliverAvailable(input.objectId);
      const { content } = await readRuntimeObjectContent({
        db,
        runId,
        objectId: input.objectId,
        range,
      });
      const expected = range
        ? input.bytes.subarray(range.start, range.end + 1)
        : input.bytes;

      expect(content.bytes).toEqual(expected);
      expect(content).toMatchObject({
        contentDigest: `sha-256=:${createHash("sha256").update(expected).digest("base64")}:`,
        reprDigest: `sha-256=:${createHash("sha256").update(input.bytes).digest("base64")}:`,
        etag: `"1-${input.sha256}"`,
      });
    },
  );

  it.each(["membership", "generation"] as const)(
    "IT-RPC-10 IT-EDGE-RPC-05 discards a resumed read after %s changes during transfer",
    async (fault) => {
      const { client, runId, input } = await fixture({}, "flow");
      await client.uploadRuntimeObject(input);
      await deliverAvailable(input.objectId);
      const [run] = await db.select({ projectId: runs.projectId }).from(runs).where(eq(runs.id, runId));
      if (!run.projectId) throw new Error("The evidence fixture requires a project");
      const viewer = fault === "membership" ? await seedMember(database.db) : undefined;
      if (viewer) await db.insert(projectMembers).values({ userId: viewer, projectId: run.projectId, role: "member" });
      const authorizeWindow = async () => {
        if (viewer) await db.transaction(authorizeRunMediaReader(runId, viewer));
      };

      await authorizeWindow();
      await expect(readRuntimeObjectContent({
        db, runId, objectId: input.objectId, range: { start: 2 }, authorizeWindow,
        transportForHost: async () => ({
          ...transport,
          async openRuntimeObjectContent(id, options) {
            const result = await transport.openRuntimeObjectContent(id, options);
            if (viewer) await db.delete(projectMembers).where(eq(projectMembers.userId, viewer));
            else await db.update(executionRuntimeObjects).set({ generation: 2 }).where(eq(executionRuntimeObjects.id, id));
            return result;
          },
        }),
      })).rejects.toMatchObject({
        code: "UNAUTHORIZED",
        details: { reason: "source_access_revoked" },
      });
    },
  );

  it("reads an object smaller than a bounded reader's byte budget", async () => {
    const { client, runId, input } = await fixture();

    await client.uploadRuntimeObject(input);
    await deliverAvailable(input.objectId);

    // The injection seam reads a BUDGET (`MAISTER_NODE_OUTPUT_MAX_BYTES + 1`),
    // which routinely exceeds the object. This host refuses `end >= total` with
    // 416 rather than truncating, so an unclamped window made every artifact
    // SMALLER than the budget unreadable — the plan-review PRECONDITION.
    const { content } = await readRuntimeObjectContent({
      db,
      runId,
      objectId: input.objectId,
      range: { start: 0, end: 262_144 },
    });

    expect(content.bytes).toEqual(input.bytes);
  });

  it.each(["generation", "representation"] as const)(
    "refuses a conflicting peer %s and cancels the unconsumed body",
    async (fault) => {
      const { client, runId, input } = await fixture();
      let cancelled = false;

      await client.uploadRuntimeObject(input);
      await deliverAvailable(input.objectId);
      await expect(
        readRuntimeObjectContent({
          db,
          runId,
          objectId: input.objectId,
          transportForHost: async () => ({
            ...transport,
            async openRuntimeObjectContent(objectId, opts) {
              const opened = await transport.openRuntimeObjectContent(
                objectId,
                opts,
              );

              return {
                ...opened,
                ...(fault === "generation"
                  ? { etag: `"2-${input.sha256}"` }
                  : {
                      reprDigest: `sha-256=:${Buffer.alloc(32).toString("base64")}:`,
                    }),
                body: new ReadableStream<Uint8Array>(
                  {
                    async cancel() {
                      cancelled = true;
                      await opened.body.cancel();
                    },
                  },
                  { highWaterMark: 0 },
                ),
              };
            },
          }),
        }),
      ).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "runtime_object_integrity_mismatch", runId },
      });
      expect(cancelled).toBe(true);
      expect(await catalogue(input.objectId)).toMatchObject({
        state: "available",
        sha256: input.sha256,
      });
    },
  );

  it("refuses changed peer bytes before exposing a successful catalogue read", async () => {
    const { client, runId, input } = await fixture();

    await client.uploadRuntimeObject(input);
    await deliverAvailable(input.objectId);
    await expect(
      readRuntimeObjectContent({
        db,
        runId,
        objectId: input.objectId,
        transportForHost: async () => ({
          ...transport,
          async openRuntimeObjectContent(objectId, opts) {
            const content = await transport.openRuntimeObjectContent(
              objectId,
              opts,
            );
            const changed = new Uint8Array(
              await new Response(content.body).arrayBuffer(),
            );

            changed[0] ^= 1;

            return {
              ...content,
              body: new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.enqueue(changed);
                  controller.close();
                },
              }),
            };
          },
        }),
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "runtime_object_integrity_mismatch", runId },
    });
  });

  it("persists ACK evidence without availability until the canonical event arrives", async () => {
    const { client, input } = await fixture();
    const metadata = await client.uploadRuntimeObject(input);
    const beforeEvent = await catalogue(input.objectId);

    expect(metadata.state).toBe("available");
    expect(beforeEvent).toMatchObject({
      state: "pending",
      sourceEventId: null,
    });
    await deliverAvailable(input.objectId);
    expect(await catalogue(input.objectId)).toMatchObject({
      state: "available",
      sizeBytes: BigInt(input.bytes.byteLength),
      sha256: input.sha256,
      sealedAt: new Date(metadata.sealedAt!),
    });
  });

  it("reconciles an event before ACK without replacing established seal metadata", async () => {
    let beforeAck: Awaited<ReturnType<typeof catalogue>> | undefined;
    const { client, input } = await fixture({
      async uploadRuntimeObject(request) {
        const metadata = await transport.uploadRuntimeObject(request);

        await deliverAvailable(request.objectId);
        beforeAck = await catalogue(request.objectId);

        return metadata;
      },
    });

    await client.uploadRuntimeObject(input);
    expect(beforeAck?.state).toBe("available");
    expect(await catalogue(input.objectId)).toEqual(beforeAck);
  });

  it("rejects a changed pending declaration before issuing another host command", async () => {
    const { client, reservation } = await fixture();

    await expect(
      client.reserveRuntimeObject({ ...reservation, sha256: "a".repeat(64) }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "command_invariant_conflict" },
    });
    const commands = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.targetSessionId, reservation.objectId),
          eq(executionCommands.kind, "runtime_object.reserve"),
        ),
      );

    expect(commands).toHaveLength(1);
  });

  it("IT-SID-04(e): direct uploads reuse the command after interruption and wait beyond the 10s read timeout", async () => {
    const { client, reservation, input } = await fixture();
    const attempts: Array<string | string[] | undefined> = [];
    const timers = new Set<ReturnType<typeof setTimeout>>();
    const server = createServer((request, response) => {
      request.resume();
      request.once("end", () => {
        attempts.push(request.headers["x-maister-command-id"]);
        response.setHeader("content-type", "application/json");
        if (attempts.length === 1) {
          response.writeHead(503).end(
            JSON.stringify({
              code: "EXECUTOR_UNAVAILABLE",
              message: "Interrupted local PUT",
              details: { reason: "runtime_object_upload_interrupted" },
            }),
          );
          return;
        }
        const timer = setTimeout(() => {
          timers.delete(timer);
          if (response.destroyed) return;
          const now = new Date().toISOString();
          response.end(
            JSON.stringify({
              ...reservation,
              state: "available",
              createdAt: now,
              sealedAt: now,
              expiresAt: null,
              deletedAt: null,
            }),
          );
        }, 10_500);
        timers.add(timer);
      });
    });
    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", resolve),
    );
    const address = server.address();
    if (!address || typeof address === "string")
      throw new Error("No fixture port");
    try {
      const metadata = await withPinnedSupervisorEndpoint(
        { url: `http://127.0.0.1:${address.port}`, hostKey: host.hostKey },
        () => client.uploadRuntimeObject(input),
      );
      expect(metadata.objectId).toBe(input.objectId);
      expect(attempts).toHaveLength(2);
      expect(typeof attempts[0]).toBe("string");
      expect(attempts[1]).toBe(attempts[0]);
      expect(await getCommand(db, String(attempts[0]))).toMatchObject({
        state: "succeeded",
        attempts: 2,
      });
    } finally {
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }, 30_000);

  it("replays the same upload after a lost ACK and waits for canonical availability", async () => {
    const commandIds: string[] = [];
    const seals: RuntimeObjectMetadata[] = [];
    const { client, input } = await fixture({
      async uploadRuntimeObject(request) {
        commandIds.push(request.envelope.command.id);
        const metadata = await transport.uploadRuntimeObject(request);

        seals.push(metadata);
        if (commandIds.length === 1)
          throw new MaisterError(
            "EXECUTOR_UNAVAILABLE",
            "fixture upload response lost",
            {
              details: { transport: UNKNOWN_OUTCOME_DETAIL },
            },
          );

        return metadata;
      },
    });

    const [original, replayed] = await Promise.all([
      client.uploadRuntimeObject(input),
      client.uploadRuntimeObject(input),
    ]);
    expect(replayed).toEqual(original);
    expect(commandIds).toHaveLength(2);
    expect(new Set(commandIds).size).toBe(1);
    expect(seals[1]).toEqual(seals[0]);
    expect((await catalogue(input.objectId)).state).toBe("pending");
    await deliverAvailable(input.objectId);
    expect(await catalogue(input.objectId)).toMatchObject({
      state: "available",
      sha256: input.sha256,
    });
  });

  it("refuses another run's object ID with a typed conflict", async () => {
    const original = await fixture();
    const other = await fixture();
    const before = await catalogue(original.input.objectId);

    await expect(
      other.client.reserveRuntimeObject(original.reservation),
    ).rejects.toMatchObject({ code: "CONFLICT" });
    expect(await catalogue(original.input.objectId)).toEqual(before);
  });

  it("refuses an invalid declaration before converting or storing its size", async () => {
    const { client, reservation } = await fixture();
    const objectId = randomUUID();

    await expect(
      client.reserveRuntimeObject({ ...reservation, objectId, sizeBytes: 1.5 }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    expect(await catalogue(objectId)).toBeUndefined();
  });

  it.each(["receipt", "missing"] as const)(
    "keeps one upload across Web recovery with a %s native receipt",
    async (witness) => {
      const { client, runId, assignment, input } = await fixture();
      const payload = {
        generation: input.generation,
        sizeBytes: input.bytes.byteLength,
        sha256: input.sha256,
      };
      const command = await insertCommand(db, {
        runId,
        assignmentId: assignment.id,
        hostId: host.id,
        assignmentEpoch: assignment.epoch,
        kind: "runtime_object.upload",
        targetSessionId: input.objectId,
        payload,
        maxAttempts: 3,
        driverless: false,
      });

      await claimDelivering(db, command.id, 0);
      const beforeRecovery = witness === "receipt" ? await transport.uploadRuntimeObject({
        objectId: input.objectId,
        bytes: input.bytes,
        envelope: buildEnvelope({
          commandId: command.id,
          kind: "runtime_object.upload",
          runId,
          hostKey: host.hostKey,
          assignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          payload,
        }),
      }) : null;
      if (beforeRecovery) await requeueDelivering(db, command.id);
      const summary = await recoverExecutionCommands({
        db,
        transport,
        graceMs: 0,
      });

      expect(summary.errors).toEqual([]);
      if (!beforeRecovery)
        expect(await getCommand(db, command.id)).toMatchObject({ state: "queued" });
      const metadata = beforeRecovery ?? await client.uploadRuntimeObject(input);
      expect(await getCommand(db, command.id)).toMatchObject({
        state: "succeeded",
      });
      expect(await catalogue(input.objectId)).toMatchObject({
        state: "pending",
        sourceEventId: null,
        sizeBytes: BigInt(input.bytes.byteLength),
        sha256: input.sha256,
        sealedAt: new Date(metadata.sealedAt!),
      });
      await deliverAvailable(input.objectId);
      expect((await catalogue(input.objectId)).state).toBe("available");
    },
  );

  it.each(["released", "superseded"] as const)(
    "accepts exact old intent after assignment is %s without changing its successor",
    async (state) => {
      const { client, input, runId, assignment } = await fixture();

      await client.uploadRuntimeObject(input);
      if (state === "released")
        await releaseAssignmentForRun(db, runId, "fixture-complete");
      const successor = await db.transaction((tx) =>
        mintAssignment(tx, { runId, hostId: host.id, reason: "resume" }),
      );

      await deliverAvailable(input.objectId);
      const object = await catalogue(input.objectId);
      const [unchanged] = await db
        .select()
        .from(executionAssignments)
        .where(eq(executionAssignments.id, successor.id));

      expect(object).toMatchObject({
        state: "available",
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
      });
      expect(object.sourceEventId).not.toBeNull();
      expect(unchanged).toEqual(successor);
    },
  );

  it("cannot resurrect a deleted object when an older upload ACK arrives", async () => {
    let delayed: RuntimeObjectMetadata | undefined;
    const uploadAck = Promise.withResolvers<void>();
    const uploaded = Promise.withResolvers<void>();
    const { client, input } = await fixture({
      async uploadRuntimeObject(request) {
        delayed = await transport.uploadRuntimeObject(request);
        uploaded.resolve();
        await uploadAck.promise;

        return delayed;
      },
    });
    const upload = client.uploadRuntimeObject(input);

    try {
      await uploaded.promise;
      await deliverAvailable(input.objectId);
      await client.deleteRuntimeObject({
        objectId: input.objectId,
        generation: input.generation,
      });
      expect((await catalogue(input.objectId)).state).toBe("deleted");
    } finally {
      uploadAck.resolve();
      await upload;
    }
    expect((await catalogue(input.objectId)).state).toBe("deleted");
    const [available] = await db
      .select()
      .from(executionEvents)
      .where(
        and(
          eq(executionEvents.runId, client.assignment.runId),
          eq(executionEvents.eventType, "runtime_object.available"),
        ),
      );
    const tombstone = await catalogue(input.objectId);

    await db.transaction((tx) => projectRuntimeObject(tx, available));
    expect(await catalogue(input.objectId)).toEqual(tombstone);
  });

  it.each(["sha256", "generation"] as const)(
    "rejects a conflicting %s in an ACK without overwriting the pending intent",
    async (field) => {
      const { client, input } = await fixture({
        async uploadRuntimeObject(request) {
          const metadata = await transport.uploadRuntimeObject(request);

          return field === "sha256"
            ? { ...metadata, sha256: "b".repeat(64) }
            : { ...metadata, generation: metadata.generation + 1 };
        },
      });
      const before = await catalogue(input.objectId);

      await expect(client.uploadRuntimeObject(input)).rejects.toMatchObject({
        code: "CONFLICT",
        details: { reason: "command_invariant_conflict" },
      });
      expect(await catalogue(input.objectId)).toEqual(before);
      await deliverAvailable(input.objectId);
      expect(await catalogue(input.objectId)).toMatchObject({
        state: "available",
        sha256: input.sha256,
        generation: input.generation,
      });
    },
  );

  it.each([
    ["deleted", "runtime_object_deleted"],
    ["corrupt", "runtime_object_integrity_mismatch"],
    ["missing", "runtime_object_missing"],
  ] as const)(
    "reads a catalogued %s object as a typed %s refusal",
    async (state, reason) => {
      const { client, runId, input } = await fixture();

      await client.uploadRuntimeObject(input);
      await deliverAvailable(input.objectId);
      // The catalogue state is the manager's own evidence; the host is not
      // consulted for a read the catalogue already refuses.
      await db
        .update(executionRuntimeObjects)
        .set({
          state,
          ...(state === "deleted" ? { deletedAt: new Date() } : {}),
        })
        .where(eq(executionRuntimeObjects.id, input.objectId));
      await expect(
        readRuntimeObjectContent({ db, runId, objectId: input.objectId }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason },
      });
    },
  );

  it("quarantines an unsolicited host object without allocating manager identity", async () => {
    const { runId, assignment, reservation, input } = await fixture();
    const objectId = randomUUID();
    const binding = {
      hostKey: host.hostKey,
      runId,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
    };

    await transport.reserveRuntimeObject(
      buildEnvelope({
        ...binding,
        commandId: randomUUID(),
        kind: "runtime_object.reserve",
        payload: { ...reservation, objectId },
      }),
    );
    await transport.uploadRuntimeObject({
      objectId,
      bytes: input.bytes,
      envelope: buildEnvelope({
        ...binding,
        commandId: randomUUID(),
        kind: "runtime_object.upload",
        payload: {
          generation: 1,
          sizeBytes: input.bytes.byteLength,
          sha256: input.sha256,
        },
      }),
    });
    for await (const envelope of transport.streamRuntimeEvents({
      afterSequence: sequence,
      signal: AbortSignal.timeout(10_000),
    })) {
      await ingestRuntimeEvent({ db, executionHostId: host.id, envelope });
      sequence = envelope.sequence;
      if (
        envelope.eventType === "runtime_object.available" &&
        envelope.payload.objectId === objectId
      )
        break;
    }
    const summary = await projectCanonicalRuntimeObjects({ db, runId });

    expect(summary.poisoned).toBe(true);
    expect(await catalogue(objectId)).toBeUndefined();
    expect((await catalogue(reservation.objectId)).state).toBe("pending");
  });
});

describe("runtime object crash-gap recovery through a real host restart", () => {
  function binding(input: {
    runId: string;
    assignment: { id: string; epoch: number };
    objectId: string;
    generation: number;
  }) {
    return {
      objectId: input.objectId,
      runId: input.runId,
      executionHostId: host.id,
      executionAssignmentId: input.assignment.id,
      assignmentEpoch: input.assignment.epoch,
      generation: input.generation,
    };
  }

  async function seededDelete(input: {
    runId: string;
    assignment: { id: string; epoch: number };
    objectId: string;
    generation: number;
  }) {
    const command = await insertCommand(db, {
      runId: input.runId,
      assignmentId: input.assignment.id,
      hostId: host.id,
      assignmentEpoch: input.assignment.epoch,
      kind: "runtime_object.delete",
      targetSessionId: input.objectId,
      payload: { generation: input.generation },
      maxAttempts: 3,
      driverless: true,
    });

    await db.transaction((tx) =>
      reduceRuntimeObjectEvidence(tx, binding(input), {
        kind: "state",
        source: "delete_intent",
        state: "deleting",
        deletedAt: null,
      }),
    );
    await claimDelivering(db, command.id, 0);

    return {
      command,
      envelope: buildEnvelope({
        commandId: command.id,
        kind: "runtime_object.delete",
        runId: input.runId,
        hostKey: host.hostKey,
        assignmentId: input.assignment.id,
        assignmentEpoch: input.assignment.epoch,
        payload: { generation: input.generation },
      }),
    };
  }

  it("recovers an upload whose acknowledgement was lost across a host restart", async () => {
    const { runId, assignment, input } = await fixture();
    const payload = {
      generation: input.generation,
      sizeBytes: input.bytes.byteLength,
      sha256: input.sha256,
    };
    const command = await insertCommand(db, {
      runId,
      assignmentId: assignment.id,
      hostId: host.id,
      assignmentEpoch: assignment.epoch,
      kind: "runtime_object.upload",
      targetSessionId: input.objectId,
      payload,
      maxAttempts: 3,
      driverless: false,
    });

    await claimDelivering(db, command.id, 0);
    const metadata = await transport.uploadRuntimeObject({
      objectId: input.objectId,
      bytes: input.bytes,
      envelope: buildEnvelope({
        commandId: command.id,
        kind: "runtime_object.upload",
        runId,
        hostKey: host.hostKey,
        assignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        payload,
      }),
    });

    supervisor = await supervisor.restart();
    const summary = await recoverExecutionCommands({
      db,
      transport,
      graceMs: 0,
    });

    expect(summary.errors).toEqual([]);
    expect(await getCommand(db, command.id)).toMatchObject({
      state: "succeeded",
    });
    expect(await catalogue(input.objectId)).toMatchObject({
      state: "pending",
      sha256: input.sha256,
      sealedAt: new Date(metadata.sealedAt!),
    });
    await deliverAvailable(input.objectId);
    expect((await catalogue(input.objectId)).state).toBe("available");
    const { content } = await readRuntimeObjectContent({
      db,
      runId,
      objectId: input.objectId,
    });

    expect(content.bytes).toEqual(input.bytes);
  });

  it("recovers a delete whose acknowledgement was lost across a host restart without resurrecting the object", async () => {
    const { client, runId, assignment, input } = await fixture();

    await client.uploadRuntimeObject(input);
    await deliverAvailable(input.objectId);
    const [available] = await db
      .select()
      .from(executionEvents)
      .where(
        and(
          eq(executionEvents.runId, runId),
          eq(executionEvents.eventType, "runtime_object.available"),
        ),
      );
    const { command, envelope } = await seededDelete({
      runId,
      assignment,
      objectId: input.objectId,
      generation: input.generation,
    });

    await transport.deleteRuntimeObject(input.objectId, envelope);
    supervisor = await supervisor.restart();
    const summary = await recoverExecutionCommands({
      db,
      transport,
      graceMs: 0,
    });

    expect(summary.errors).toEqual([]);
    expect(await getCommand(db, command.id)).toMatchObject({
      state: "succeeded",
    });
    const tombstone = await catalogue(input.objectId);

    expect(tombstone.state).toBe("deleted");
    expect(tombstone.deletedAt).not.toBeNull();
    // A late canonical availability for the exact old intent is historical
    // evidence: it neither resurrects the tombstone nor poisons the consumer.
    await db.transaction((tx) => projectRuntimeObject(tx, available));
    expect(await catalogue(input.objectId)).toEqual(tombstone);
    const projection = await projectCanonicalRuntimeObjects({ db, runId });

    expect(projection.poisoned).toBe(false);
    expect(await catalogue(input.objectId)).toMatchObject({
      state: "deleted",
    });
  });

  it("redelivers a delete the host accepted but never tombstoned instead of losing the turn", async () => {
    const { client, runId, assignment, input } = await fixture();

    await client.uploadRuntimeObject(input);
    await deliverAvailable(input.objectId);
    const { command } = await seededDelete({
      runId,
      assignment,
      objectId: input.objectId,
      generation: input.generation,
    });

    // The host accepted the command and then died before its tombstone: the
    // only durable trace is an accepted receipt naming the object.
    await supervisor.kill();
    const state = new DatabaseSync(join(supervisor.stateDir, "state.sqlite"));

    try {
      state
        .prepare(
          `INSERT INTO command_receipts
             (command_id, run_id, kind, assignment_id, epoch, host_session_id, request_digest, request_schema, request_version, host_key, phase, http_status, body_json, received_at, completed_at)
           VALUES (?, ?, 'runtime_object.delete', ?, ?, ?, NULL, NULL, 1, NULL, 'accepted', 202, '{}', ?, NULL)`,
        )
        .run(
          command.id,
          runId,
          assignment.id,
          assignment.epoch,
          input.objectId,
          new Date().toISOString(),
        );
    } finally {
      state.close();
    }
    supervisor = await supervisor.restart();
    const summary = await recoverExecutionCommands({
      db,
      transport,
      graceMs: 0,
    });

    expect(summary.errors).toEqual([]);
    expect(await getCommand(db, command.id)).toMatchObject({
      state: "succeeded",
    });
    expect(await catalogue(input.objectId)).toMatchObject({
      state: "deleted",
    });
    expect(await transport.getCommandReceipt(command.id)).toMatchObject({
      phase: "completed",
    });
    const hostRow = await fetch(
      `${supervisor.url}/runtime-objects/${input.objectId}`,
    );

    expect(hostRow.status).toBe(200);
    expect(await hostRow.json()).toMatchObject({ state: "deleted" });
  });
});

describe("IT-SID-06 verified >8 MiB range reads and deadlock-free hold locking", () => {
  it("IT-SID-06(a): uploads a 9 MiB object and streams verified full, open-ended, and >8 MiB explicit range reads from a real host", async () => {
    const project = await seedProjectRow(database.db);
    const runId = await seedRun(database.db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, {
        runId,
        hostId: host.id,
        reason: "launch",
      }),
    );
    const client = await createExecutionHosts({ db, transport }).forAssignment(
      assignment,
    );
    const size = 8 * 1024 * 1024 + 1_048_576; // 9 MiB (> 8 MiB single window)
    const bytes = Buffer.alloc(size);
    for (let i = 0; i < size; i += 4096) {
      bytes[i] = (i / 4096) & 0xff;
      bytes[i + 1] = ((i / 4096) >> 8) & 0xff;
    }
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const objectId = randomUUID();

    await client.reserveRuntimeObject({
      objectId,
      kind: "attachment",
      logicalName: "large-9mib.bin",
      mimeType: "application/octet-stream",
      sizeBytes: size,
      sha256,
      generation: 1,
      retentionClass: "run",
    });
    await client.uploadRuntimeObject({
      objectId,
      generation: 1,
      sha256,
      bytes,
    });
    await deliverAvailable(objectId);

    const readStreamSha = async (body: ReadableStream<Uint8Array>) => {
      const hash = createHash("sha256");
      let total = 0;
      const reader = body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        hash.update(value);
      }
      return { total, sha256: hash.digest("hex") };
    };

    // 1. Full read (range undefined)
    const full = await openRuntimeObjectContent({ db, runId, objectId });
    expect(full.content.contentLength).toBe(size);
    expect(full.content.contentRange).toBeNull();
    expect(full.content.etag).toBe(`"1-${sha256}"`);
    expect(await readStreamSha(full.content.body)).toEqual({
      total: size,
      sha256,
    });

    // 2. Open-ended range: bytes=0-
    const openEnded = await openRuntimeObjectContent({
      db,
      runId,
      objectId,
      range: { start: 0 },
    });
    expect(openEnded.content.contentLength).toBe(size);
    expect(openEnded.content.contentRange).toBe(`bytes 0-${size - 1}/${size}`);
    expect(await readStreamSha(openEnded.content.body)).toEqual({
      total: size,
      sha256,
    });

    // 3. Explicit >8 MiB range
    const start = 1024;
    const end = 8 * 1024 * 1024 + 2048;
    const expectedSlice = bytes.subarray(start, end + 1);
    const expectedSliceSha = createHash("sha256")
      .update(expectedSlice)
      .digest("hex");
    const explicit = await openRuntimeObjectContent({
      db,
      runId,
      objectId,
      range: { start, end },
    });
    expect(explicit.content.contentLength).toBe(expectedSlice.byteLength);
    expect(explicit.content.contentRange).toBe(`bytes ${start}-${end}/${size}`);
    expect(await readStreamSha(explicit.content.body)).toEqual({
      total: expectedSlice.byteLength,
      sha256: expectedSliceSha,
    });
  }, 60_000);

  it("IT-SID-06(d): locks runtime objects in deterministic id order under concurrent reversed assertRuntimeObjectsReferenceable calls", async () => {
    const project = await seedProjectRow(database.db);
    const runId = await seedRun(database.db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
    );
    const client = await createExecutionHosts({ db, transport }).forAssignment(
      assignment,
    );
    const makeObject = async (label: string) => {
      const bytes = Buffer.from(`hold-order-${label}`);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const objectId = randomUUID();
      await client.reserveRuntimeObject({
        objectId,
        kind: "attachment",
        logicalName: `${label}.txt`,
        mimeType: "text/plain",
        sizeBytes: bytes.byteLength,
        sha256,
        generation: 1,
        retentionClass: "run",
      });
      await client.uploadRuntimeObject({
        objectId,
        generation: 1,
        sha256,
        bytes,
      });
      await deliverAvailable(objectId);
      return objectId;
    };

    const idA = await makeObject("alpha");
    const idB = await makeObject("beta");
    const [lo, hi] = idA < idB ? [idA, idB] : [idB, idA];

    for (let i = 0; i < 15; i += 1) {
      await Promise.all([
        db.transaction((tx) =>
          assertRuntimeObjectsReferenceable(tx, [lo, hi]),
        ),
        db.transaction((tx) =>
          assertRuntimeObjectsReferenceable(tx, [hi, lo]),
        ),
      ]);
    }
  });

  it("IT-SID-06(d): verifies deterministic ascending row lock order in pg_locks for reversed input [hi, lo]", async () => {
    const project = await seedProjectRow(database.db);
    const runId = await seedRun(database.db, { projectId: project.id });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
    );
    const client = await createExecutionHosts({ db, transport }).forAssignment(
      assignment,
    );
    const seedObj = async (label: string) => {
      const bytes = Buffer.from(`pg-locks-${label}`);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const objectId = randomUUID();

      await client.reserveRuntimeObject({
        objectId,
        kind: "attachment",
        logicalName: `${label}.txt`,
        mimeType: "text/plain",
        sizeBytes: bytes.byteLength,
        sha256,
        generation: 1,
        retentionClass: "run",
      });

      return objectId;
    };
    const [lo, hi] = [await seedObj("first"), await seedObj("second")].sort() as [
      string,
      string,
    ];
    const tryLockNowait = async (objectId: string): Promise<boolean> => {
      const probe = await database.pool.connect();

      try {
        await probe.query("BEGIN");
        await probe.query(
          "SELECT id FROM execution_runtime_objects WHERE id = $1 FOR UPDATE NOWAIT",
          [objectId],
        );

        return true;
      } catch (error) {
        if ((error as { code?: string }).code === "55P03") return false;
        throw error;
      } finally {
        await probe.query("ROLLBACK").catch(() => undefined);
        probe.release();
      }
    };
    const waitBlockedBy = async (holderPid: number): Promise<void> => {
      const deadline = Date.now() + 5_000;

      while (Date.now() < deadline) {
        const { rows } = await database.pool.query<{ waiting_pid: number }>(
          `SELECT l.pid AS waiting_pid
             FROM pg_locks l
            WHERE l.granted = false
              AND $1 = ANY(pg_blocking_pids(l.pid))
            LIMIT 1`,
          [holderPid],
        );

        if (rows.length > 0) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Expected a transaction waiting on holder PID ${holderPid} in pg_locks`);
    };

    // Direction 1: hold `lo` -> calling with reversed `[hi, lo]` blocks on `lo`
    // in pg_locks WITHOUT having locked `hi` yet.
    const holderLo = await database.pool.connect();
    const holdTxAfterLock = Promise.withResolvers<void>();
    const txAcquiredBoth = Promise.withResolvers<void>();

    let pendingLo: Promise<void> | undefined;
    try {
      await holderLo.query("BEGIN");
      const { rows: [{ pid: holderLoPid }] } = await holderLo.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );

      await holderLo.query(
        "SELECT id FROM execution_runtime_objects WHERE id = $1 FOR UPDATE",
        [lo],
      );
      pendingLo = db.transaction(async (tx) => {
        await assertRuntimeObjectsReferenceable(tx, [hi, lo]);
        txAcquiredBoth.resolve();
        await holdTxAfterLock.promise;
      });

      await waitBlockedBy(holderLoPid);
      expect(await tryLockNowait(hi)).toBe(true);
      await holderLo.query("ROLLBACK");
      await txAcquiredBoth.promise;
      expect(await tryLockNowait(lo)).toBe(false);
      expect(await tryLockNowait(hi)).toBe(false);
      holdTxAfterLock.resolve();
      await pendingLo;
    } finally {
      holdTxAfterLock.resolve();
      await holderLo.query("ROLLBACK").catch(() => undefined);
      await pendingLo?.catch(() => undefined);
      holderLo.release();
    }

    // Direction 2: hold `hi` -> calling with `[hi, lo]` acquires `lo` first
    // before blocking on `hi` in pg_locks.
    const holderHi = await database.pool.connect();

    let pendingHi: Promise<void> | undefined;
    try {
      await holderHi.query("BEGIN");
      const { rows: [{ pid: holderHiPid }] } = await holderHi.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid",
      );

      await holderHi.query(
        "SELECT id FROM execution_runtime_objects WHERE id = $1 FOR UPDATE",
        [hi],
      );
      pendingHi = db.transaction((tx) =>
        assertRuntimeObjectsReferenceable(tx, [hi, lo]),
      );

      await waitBlockedBy(holderHiPid);
      expect(await tryLockNowait(lo)).toBe(false);
      await holderHi.query("ROLLBACK");
      await pendingHi;
    } finally {
      await holderHi.query("ROLLBACK").catch(() => undefined);
      await pendingHi?.catch(() => undefined);
      holderHi.release();
    }
  });

  it("C9: rejects scratch-upload- logicalName on non-Scratch runs or without allowScratchUploadPrefix, and accepts Scratch runs with opt-in", async () => {
    const project = await seedProjectRow(database.db);
    const flowRunId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "flow",
    });
    const scratchRunId = await seedRun(database.db, {
      projectId: project.id,
      runKind: "scratch",
    });
    const flowAssignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId: flowRunId, hostId: host.id, reason: "launch" }),
    );
    const scratchAssignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId: scratchRunId, hostId: host.id, reason: "launch" }),
    );
    const flowClient = await createExecutionHosts({ db, transport }).forAssignment(
      flowAssignment,
    );
    const scratchClient = await createExecutionHosts({ db, transport }).forAssignment(
      scratchAssignment,
    );
    const bytes = Buffer.from("scratch-prefix-check");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const logicalName = scratchUploadLogicalName({
      scope: `message:${randomUUID()}`,
      fileName: "evidence.txt",
    });
    const refusal = {
      code: "PRECONDITION",
      details: { reason: "runtime_object_logical_name_reserved" },
    };
    const makePayload = () => ({
      objectId: randomUUID(),
      kind: "attachment" as const,
      logicalName,
      mimeType: "text/plain",
      sizeBytes: bytes.byteLength,
      sha256,
      generation: 1,
      retentionClass: "run" as const,
    });

    await expect(flowClient.reserveRuntimeObject(makePayload())).rejects.toMatchObject(
      refusal,
    );
    await expect(
      flowClient.reserveRuntimeObject(makePayload(), { allowScratchUploadPrefix: true }),
    ).rejects.toMatchObject(refusal);
    await expect(scratchClient.reserveRuntimeObject(makePayload())).rejects.toMatchObject(
      refusal,
    );
    await expect(
      publishRuntimeObject({
        client: scratchClient,
        kind: "attachment",
        logicalName,
        mimeType: "text/plain",
        retentionClass: "run",
        bytes,
      }),
    ).rejects.toMatchObject(refusal);

    const allowed = makePayload();
    const reserved = await scratchClient.reserveRuntimeObject(allowed, {
      allowScratchUploadPrefix: true,
    });

    expect(reserved.objectId).toBe(allowed.objectId);
    const published = await publishRuntimeObject({
      client: scratchClient,
      kind: "attachment",
      logicalName: scratchUploadLogicalName({
        scope: `message:${randomUUID()}`,
        fileName: "published.txt",
      }),
      mimeType: "text/plain",
      retentionClass: "run",
      bytes,
      allowScratchUploadPrefix: true,
    });

    expect(published.metadata.state).toBe("available");
  });

  it("C4: settles unsealed deleting abandoned Scratch attachment on runtime_object_missing only when no reserve/upload command is active", async () => {
    const project = await seedProjectRow(database.db);
    const userId = randomUUID();

    await db.insert(users).values({
      id: userId,
      email: `c4-${userId.slice(0, 8)}@example.test`,
      name: "C4 User",
      role: "member",
      accountStatus: "active",
    });
    const { runId } = await seedScratchRun(database.db, {
      projectId: project.id,
      createdByUserId: userId,
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
    );
    const bytes = Buffer.from("lost-reserve-bytes");
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const objectId = randomUUID();
    const captureId = randomUUID();
    const now = new Date();

    await db.transaction(async (tx) => {
      await tx.insert(executionRuntimeObjects).values({
        id: objectId,
        runId,
        executionHostId: host.id,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        kind: "attachment",
        logicalName: "lost.bin",
        mimeType: "application/octet-stream",
        declaredSizeBytes: BigInt(bytes.byteLength),
        declaredSha256: sha256,
        generation: 1,
        retentionClass: "run",
        state: "deleting",
        sealedAt: null,
        sizeBytes: null,
        sha256: null,
        createdAt: now,
      });
      await tx.insert(scratchTurnInputCaptures).values({
        id: captureId,
        runId,
        turnScopeKey: `msg:${randomUUID()}`,
        actorUserId: userId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        manifestDigest: sha256,
        state: "abandoned",
        deadlineAt: new Date(now.getTime() + 60_000),
      });
      await tx.insert(scratchTurnInputItems).values({
        id: randomUUID(),
        captureId,
        runId,
        ordinal: 0,
        kind: "uploaded_file",
        value: objectId,
        fileName: "lost.bin",
        mimeType: "application/octet-stream",
        byteSize: bytes.byteLength,
        sha256,
        runtimeObjectId: objectId,
        runtimeObjectGeneration: 1,
        publicationState: "pending",
      });
    });

    const binding = {
      objectId,
      runId,
      executionHostId: host.id,
      executionAssignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      generation: 1,
    };
    const missingErr = new MaisterError("PRECONDITION", "missing on host", {
      details: { reason: "runtime_object_missing" },
    });

    // Active runtime_object.reserve command must keep the object in deleting.
    const reserveCmd = await insertCommand(db, {
      runId,
      hostId: host.id,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
      kind: "runtime_object.reserve",
      targetSessionId: objectId,
      payload: { objectId, generation: 1 },
      maxAttempts: 3,
      driverless: false,
    });
    const blockedSettled = await db.transaction((tx) =>
      settleLostReserveDelete(tx, binding, missingErr, new Date()),
    );

    expect(blockedSettled).toBe(false);
    expect((await catalogue(objectId))?.state).toBe("deleting");

    const missingTransportClient = await createExecutionHosts({
      db,
      transport: {
        ...transport,
        deleteRuntimeObject: async () => {
          throw missingErr;
        },
      },
    }).forAssignment(assignment);

    await expect(
      missingTransportClient.deleteRuntimeObject({ objectId, generation: 1 }),
    ).rejects.toBeInstanceOf(RuntimeObjectHeldError);
    expect((await catalogue(objectId))?.state).toBe("deleting");

    // Non-matching error also must not settle even after reserve command terminates.
    await db
      .update(executionCommands)
      .set({ state: "failed", completedAt: new Date() })
      .where(eq(executionCommands.id, reserveCmd.id));
    const wrongErrSettled = await db.transaction((tx) =>
      settleLostReserveDelete(
        tx,
        binding,
        new MaisterError("PRECONDITION", "other", { details: { reason: "other" } }),
        new Date(),
      ),
    );

    expect(wrongErrSettled).toBe(false);
    expect((await catalogue(objectId))?.state).toBe("deleting");

    // Once no reserve/upload command is active, deleteRuntimeObject settles deleting -> deleted cleanly.
    await expect(
      missingTransportClient.deleteRuntimeObject({ objectId, generation: 1 }),
    ).resolves.toBeUndefined();
    const settledRow = await catalogue(objectId);

    expect(settledRow?.state).toBe("deleted");
    expect(settledRow?.deletedAt).toBeInstanceOf(Date);
    expect(settledRow?.sealedAt).toBeNull();
  });

  it("M11: sweepExpiredRuntimeObjects deletes abandoned available Scratch attachment despite live session while enforcing reference and media holds", async () => {
    const project = await seedProjectRow(database.db);
    const userId = randomUUID();

    await db.insert(users).values({
      id: userId,
      email: `m11-${userId.slice(0, 8)}@example.test`,
      name: "M11 User",
      role: "member",
      accountStatus: "active",
    });
    const { runId } = await seedScratchRun(database.db, {
      projectId: project.id,
      createdByUserId: userId,
      status: "Running",
      dialogStatus: "Running",
    });
    const assignment = await db.transaction((tx) =>
      mintAssignment(tx, { runId, hostId: host.id, reason: "launch" }),
    );
    const runSessionId = randomUUID();

    await db.transaction(async (tx) => {
      await tx.insert(runSessions).values({
        id: runSessionId,
        runId,
        sessionName: "default",
      });
      await tx.insert(runSessionIncarnations).values({
        id: randomUUID(),
        runSessionId,
        runId,
        executionAssignmentId: assignment.id,
        assignmentEpoch: assignment.epoch,
        executionHostId: host.id,
        hostSessionId: randomUUID(),
        state: "active",
        origin: "native",
      });
    });

    const hosts = createExecutionHosts({ db, transport });
    const client = await hosts.forAssignment(assignment);
    const createAbandonedAvailable = async (label: string) => {
      const bytes = Buffer.from(`m11-${label}`);
      const sha256 = createHash("sha256").update(bytes).digest("hex");
      const objectId = randomUUID();
      const captureId = randomUUID();

      await client.reserveRuntimeObject({
        objectId,
        kind: "attachment",
        logicalName: `${label}.bin`,
        mimeType: "application/octet-stream",
        sizeBytes: bytes.byteLength,
        sha256,
        generation: 1,
        retentionClass: "run",
      });
      await client.uploadRuntimeObject({ objectId, generation: 1, sha256, bytes });
      await deliverAvailable(objectId);
      await db.transaction(async (tx) => {
        await tx.insert(scratchTurnInputCaptures).values({
          id: captureId,
          runId,
          turnScopeKey: `m11:${label}:${randomUUID()}`,
          actorUserId: userId,
          executionAssignmentId: assignment.id,
          assignmentEpoch: assignment.epoch,
          manifestDigest: sha256,
          state: "abandoned",
          deadlineAt: new Date(Date.now() + 60_000),
        });
        await tx.insert(scratchTurnInputItems).values({
          id: randomUUID(),
          captureId,
          runId,
          ordinal: 0,
          kind: "uploaded_file",
          value: objectId,
          fileName: `${label}.bin`,
          mimeType: "application/octet-stream",
          byteSize: bytes.byteLength,
          sha256,
          runtimeObjectId: objectId,
          runtimeObjectGeneration: 1,
          publicationState: "verified",
        });
      });

      return { objectId, sha256, byteSize: bytes.byteLength };
    };

    const unreferenced = await createAbandonedAvailable("unreferenced");
    const mediaHeld = await createAbandonedAvailable("media-held");

    // 1. A scratch_attachments reference blocks deleteRuntimeObject on an abandoned attachment.
    const attachmentRowId = randomUUID();

    await db.insert(scratchAttachments).values({
      id: attachmentRowId,
      runId,
      kind: "uploaded_file",
      value: unreferenced.objectId,
      fileName: "unreferenced.bin",
      mimeType: "application/octet-stream",
      byteSize: unreferenced.byteSize,
      sha256: unreferenced.sha256,
      runtimeObjectId: unreferenced.objectId,
    });
    await expect(
      client.deleteRuntimeObject({ objectId: unreferenced.objectId, generation: 1 }),
    ).rejects.toMatchObject({
      details: { reason: "runtime_object_retained", hold: "referenced_attachment" },
    });
    await db
      .delete(scratchAttachments)
      .where(eq(scratchAttachments.id, attachmentRowId));

    // 2. An active media_publications row blocks deleteRuntimeObject and survives sweep.
    await db.insert(mediaPublications).values({
      id: randomUUID(),
      runId,
      producerScope: "turn:1",
      intentKey: `intent:${mediaHeld.objectId}`,
      requestDigest: mediaHeld.sha256,
      sourceKind: "named_output",
      sourceWitness: { turnId: "turn-1", path: "media-held.bin" },
      reservedObjectId: mediaHeld.objectId,
      objectId: mediaHeld.objectId,
      generation: 1,
      sizeBytes: BigInt(mediaHeld.byteSize),
      sha256: mediaHeld.sha256,
      verifiedMediaType: "image/png",
      state: "available",
    });
    await expect(
      client.deleteRuntimeObject({ objectId: mediaHeld.objectId, generation: 1 }),
    ).rejects.toMatchObject({
      details: { reason: "runtime_object_retained", hold: "referenced_attachment" },
    });

    // 3. Sweep deletes `unreferenced` despite the live `active` session incarnation, while leaving `mediaHeld` intact.
    await db
      .delete(executionRuntimeObjectRetentionProgress)
      .where(eq(executionRuntimeObjectRetentionProgress.id, "default"));
    await sweepExpiredRuntimeObjects({
      db,
      hosts,
      now: new Date(),
      limit: 500,
    });
    expect((await catalogue(unreferenced.objectId))?.state).toBe("deleted");
    const heldRow = await catalogue(mediaHeld.objectId);

    expect(heldRow?.state).toBe("available");
    expect(heldRow?.retentionHold).toMatchObject({
      reason: "referenced_attachment",
    });
  }, 60_000);
});
