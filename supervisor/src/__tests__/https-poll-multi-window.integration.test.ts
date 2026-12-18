import type {
  IncomingMessage,
  Server as HttpServer,
  ServerResponse,
} from "node:http";
import type { Server as HttpsServer } from "node:https";
import type { UploadRuntimeObjectControl } from "../../../runtime/execution-host-control";
import type {
  ExecutionDeliveryScope,
  DeliveryRequest,
} from "../../../runtime/execution-host-http-proof";
import type {
  ObjectWindowAck,
  ObjectWindowOffer,
  WindowDownloadHeaders,
} from "../../../runtime/execution-host-object-transfer";
import type { BootedHost } from "./_fixtures/boot-host";

import { execFile } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  randomUUID,
  verify,
  type KeyObject,
} from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import {
  createServer as createNetServer,
  type Server as NetServer,
} from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";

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
  readWssCommand,
  readWssReply,
  type ExecutionHostControlReply,
} from "../../../runtime/execution-host-control";
import {
  deliveryProofBytes,
  deliveryRequestPaths,
} from "../../../runtime/execution-host-http-proof";
import {
  MAX_OBJECT_RESPONSE_BYTES,
  MULTI_WINDOW_ATTEMPT_DEADLINE_MS,
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  buildWindowDownloadHeaders,
  objectHttpsTransferPath,
  planObjectUploadWindows,
  readObjectWindowAck,
  verifyObjectWindowDownload,
} from "../../../runtime/execution-host-object-transfer";
import { receiveMultiWindowUpload } from "../connector/object-data";
import { runHttpsControlChannel } from "../connector/poll-channel";
import { WindowUploadCoordinator } from "../connector/window-uploads";

import { bootHost, cleanupRuntimeRoot, envelope } from "./_fixtures/boot-host";

const exec = promisify(execFile);

const DEFAULT_OPERATIONS = [
  "health",
  "reserveRuntimeObject",
  "uploadRuntimeObject",
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
] as const;

let tlsDir = "";
let tlsCert: Buffer;
let tlsKey: Buffer;
let previousCas: readonly string[] = [];

const cleanups: Array<() => Promise<void>> = [];

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });

  return { promise, resolve, reject };
}

beforeAll(async () => {
  tlsDir = await mkdtemp(join(tmpdir(), "eh-https-mw-tls-"));
  const certFile = join(tlsDir, "cert.pem");
  const keyFile = join(tlsDir, "key.pem");

  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=127.0.0.1",
    "-addext",
    "subjectAltName=IP:127.0.0.1",
    "-keyout",
    keyFile,
    "-out",
    certFile,
  ]);
  [tlsCert, tlsKey] = await Promise.all([
    readFile(certFile),
    readFile(keyFile),
  ]);
  previousCas = getCACertificates("default");
  setDefaultCACertificates([...previousCas, tlsCert]);
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const cleanup of cleanups.splice(0).reverse()) {
    await cleanup();
  }
});

afterAll(async () => {
  if (previousCas.length > 0) {
    setDefaultCACertificates(previousCas);
  }
  if (tlsDir) {
    await rm(tlsDir, { recursive: true, force: true });
  }
});

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];

  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }

  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function verifyDeliveryProof(input: {
  authorization: string | undefined;
  scope: ExecutionDeliveryScope;
  request: DeliveryRequest;
  body: unknown;
  publicKey: KeyObject;
}): number {
  const match =
    /^Bearer ehs1\.([0-9a-f-]{36})\.([1-9][0-9]{0,18})\.([0-9a-f-]{36})\.([0-9]+)\.([A-Za-z0-9_-]{86})$/u.exec(
      input.authorization ?? "",
    );

  if (!match) {
    throw new Error("Missing or malformed delivery proof");
  }
  const [, sessionId, generation, nonce, timestamp, signature] = match;

  if (
    sessionId !== input.scope.sessionId ||
    generation !== input.scope.generation
  ) {
    throw new Error("Delivery proof scope mismatch");
  }
  const ok = verify(
    null,
    deliveryProofBytes(
      input.scope,
      input.request,
      nonce!,
      timestamp!,
      input.body,
    ),
    input.publicKey,
    Buffer.from(signature!, "base64url"),
  );

  if (!ok) {
    throw new Error("Invalid delivery proof signature");
  }

  return Number(timestamp);
}

type RegisteredTicket = Readonly<{
  offer: ObjectWindowOffer;
  bytes: Uint8Array;
  generation: number;
  corruptByte?: boolean;
  onServe?: (ctx: {
    req: IncomingMessage;
    res: ServerResponse;
    headers: WindowDownloadHeaders;
    bytes: Uint8Array;
  }) => Promise<void> | void;
}>;

type PendingPoll = {
  pollNonce: string;
  res: ServerResponse;
  settled: boolean;
};

async function startMockHttpsGateway(input: {
  scope: ExecutionDeliveryScope;
  publicKey: KeyObject;
}) {
  const { scope, publicKey } = input;
  const tickets = new Map<string, RegisteredTicket>();
  const queuedBatches: unknown[][] = [];
  let pendingPoll: PendingPoll | null = null;
  let closed = false;

  const receiveTimestamps: number[] = [];
  const acks: ObjectWindowAck[] = [];
  const replies: ExecutionHostControlReply[] = [];
  const transferRequests: string[] = [];
  const ackWaiters: Array<() => void> = [];
  const replyWaiters: Array<() => void> = [];
  const pollWaiters: Array<() => void> = [];

  function notify(waiters: Array<() => void>): void {
    for (const fn of waiters.splice(0)) fn();
  }

  function flushPoll(poll: PendingPoll, frames: unknown[]): void {
    if (poll.settled) return;
    poll.settled = true;
    const payload = Buffer.from(
      JSON.stringify({ pollNonce: poll.pollNonce, frames }),
    );

    poll.res.writeHead(200, {
      "content-type": "application/json",
      "content-length": payload.byteLength,
    });
    poll.res.end(payload);
  }

  const server: HttpsServer = createHttpsServer(
    { cert: tlsCert, key: tlsKey },
    (req, res) => {
      void (async () => {
        const url = new URL(req.url ?? "/", "https://127.0.0.1");

        if (
          req.method === "POST" &&
          url.pathname === deliveryRequestPaths.receive
        ) {
          const body = (await readJsonBody(req)) as { pollNonce?: string };
          const ts = verifyDeliveryProof({
            authorization: req.headers.authorization,
            scope,
            request: "receive",
            body,
            publicKey,
          });

          receiveTimestamps.push(ts);
          if (closed) {
            res.writeHead(204).end();

            return;
          }
          const poll: PendingPoll = {
            pollNonce: String(body.pollNonce ?? ""),
            res,
            settled: false,
          };

          if (queuedBatches.length > 0) {
            flushPoll(poll, queuedBatches.shift()!);

            return;
          }
          pendingPoll = poll;
          res.once("close", () => {
            if (pendingPoll === poll) pendingPoll = null;
            poll.settled = true;
          });
          notify(pollWaiters);

          return;
        }

        if (
          req.method === "POST" &&
          url.pathname === deliveryRequestPaths.send
        ) {
          const body = (await readJsonBody(req)) as { frames?: unknown[] };

          verifyDeliveryProof({
            authorization: req.headers.authorization,
            scope,
            request: "send",
            body,
            publicKey,
          });
          for (const frame of body.frames ?? []) {
            if (
              frame &&
              typeof frame === "object" &&
              "kind" in frame &&
              frame.kind === "window_ack"
            ) {
              acks.push(readObjectWindowAck(frame));
              notify(ackWaiters);
            } else {
              replies.push(readWssReply(frame));
              notify(replyWaiters);
            }
          }
          res.writeHead(204).end();

          return;
        }

        if (req.method === "GET") {
          const prefix = "/api/execution-host/v1/transfers/";

          if (url.pathname.startsWith(prefix)) {
            const transferId = url.pathname.slice(prefix.length);

            transferRequests.push(transferId);
            const ticket = tickets.get(transferId);

            if (!ticket) {
              res.writeHead(404).end();

              return;
            }
            const p = ticket.offer.payload;
            const headers = buildWindowDownloadHeaders({
              offset: Number(p.offset),
              length: p.length,
              totalLength: p.totalLength,
              generation: ticket.generation,
              windowSha256: p.windowSha256,
              objectSha256: p.objectSha256,
            });
            const incomingRange =
              typeof req.headers.range === "string" ? req.headers.range : null;
            const incomingIfMatch =
              typeof req.headers["if-match"] === "string"
                ? req.headers["if-match"]
                : null;
            if (
              incomingRange !== headers.range ||
              incomingIfMatch !== headers.etag
            ) {
              res
                .writeHead(416, { "content-type": "application/json" })
                .end(JSON.stringify({ reason: "range_outside_transfer" }));

              return;
            }
            const authorized = verifyObjectWindowDownload(
              ticket.offer,
              incomingRange,
              incomingIfMatch,
              req.headers.authorization ?? null,
              publicKey,
            );

            if (!authorized) {
              res.writeHead(401).end();

              return;
            }
            tickets.delete(transferId);
            if (ticket.onServe) {
              await ticket.onServe({ req, res, headers, bytes: ticket.bytes });

              return;
            }
            const body = ticket.corruptByte
              ? Buffer.from(
                  ticket.bytes.map((b, i) => (i === 0 ? b ^ 0xff : b)),
                )
              : Buffer.from(ticket.bytes);

            res.writeHead(p.totalLength === 0 ? 200 : 206, {
              etag: headers.etag,
              "content-type": "application/octet-stream",
              "content-length": String(headers.contentLength),
              "content-digest": headers.contentDigest,
              "repr-digest": headers.reprDigest,
              ...(headers.contentRange
                ? { "content-range": headers.contentRange }
                : {}),
            });
            res.end(body);

            return;
          }
        }

        res.writeHead(404).end();
      })().catch((err) => {
        if (!res.headersSent) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              error: err instanceof Error ? err.message : String(err),
            }),
          );
        } else {
          res.destroy();
        }
      });
    },
  );

  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const addr = server.address();

  if (!addr || typeof addr === "string") {
    throw new Error("Expected loopback HTTPS port");
  }
  const origin = `https://127.0.0.1:${addr.port}`;

  const close = async () => {
    closed = true;
    if (pendingPoll && !pendingPoll.settled) {
      pendingPoll.settled = true;
      pendingPoll.res.writeHead(204).end();
      pendingPoll = null;
    }
    const closing = once(server, "close");

    server.close();
    server.closeAllConnections();
    await closing;
  };

  cleanups.push(close);

  return {
    origin,
    acks,
    replies,
    receiveTimestamps,
    transferRequests,
    registerTicket(ticket: RegisteredTicket) {
      tickets.set(ticket.offer.payload.transferId, ticket);
    },
    pushFrames(frames: unknown[]) {
      if (pendingPoll && !pendingPoll.settled) {
        const poll = pendingPoll;

        pendingPoll = null;
        flushPoll(poll, frames);
      } else {
        queuedBatches.push(frames);
      }
    },
    async waitForAck(
      predicate: (ack: ObjectWindowAck) => boolean,
      timeoutMs = 15_000,
    ): Promise<ObjectWindowAck> {
      const existing = acks.find(predicate);

      if (existing) return existing;

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(
            new Error(`Timed out waiting for window_ack (seen ${acks.length})`),
          );
        }, timeoutMs);

        timer.unref();
        const check = () => {
          const found = acks.find(predicate);

          if (found) {
            clearTimeout(timer);
            resolve(found);
          } else {
            ackWaiters.push(check);
          }
        };

        ackWaiters.push(check);
      });
    },
    async waitForReply(
      correlationId: string,
      timeoutMs = 15_000,
    ): Promise<ExecutionHostControlReply> {
      const existing = replies.find((r) => r.correlationId === correlationId);

      if (existing) return existing;

      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for reply ${correlationId}`));
        }, timeoutMs);

        timer.unref();
        const check = () => {
          const found = replies.find((r) => r.correlationId === correlationId);

          if (found) {
            clearTimeout(timer);
            resolve(found);
          } else {
            replyWaiters.push(check);
          }
        };

        replyWaiters.push(check);
      });
    },
    async waitForPoll(timeoutMs = 5_000): Promise<void> {
      if (pendingPoll && !pendingPoll.settled) return;

      return new Promise((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Timed out waiting for HTTPS poll")),
          timeoutMs,
        );

        timer.unref();
        pollWaiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
    close,
  };
}

async function startRealWorkload(): Promise<{
  host: BootedHost;
  socketPath: string;
}> {
  const root = await mkdtemp(join(tmpdir(), "eh-https-mw-host-"));
  const host = await bootHost({ runtimeRoot: root });
  const socketPath = join(root, "workload.sock");
  const ipc: NetServer = createNetServer((socket) => {
    host.app.server.emit("connection", socket);
  });

  ipc.listen(socketPath);
  await once(ipc, "listening");
  vi.stubEnv("MAISTER_WORKLOAD_SOCKET", socketPath);
  cleanups.push(async () => {
    await new Promise<void>((resolve) => ipc.close(() => resolve()));
    await host.stop();
    await cleanupRuntimeRoot(root);
  });

  return { host, socketPath };
}

async function startMockWorkload(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<{ server: HttpServer; socketPath: string }> {
  const root = await mkdtemp(join(tmpdir(), "eh-https-mw-uds-"));
  const socketPath = join(root, "workload.sock");
  const server = createHttpServer(handler);

  server.listen(socketPath);
  await once(server, "listening");
  vi.stubEnv("MAISTER_WORKLOAD_SOCKET", socketPath);
  cleanups.push(async () => {
    const closing = once(server, "close");

    server.close();
    server.closeAllConnections();
    await closing;
    await rm(root, { recursive: true, force: true });
  });

  return { server, socketPath };
}

function buildUploadFixture(input: {
  scope: ExecutionDeliveryScope;
  hostKey: string;
  bytes: Buffer;
  expiresAt: string;
  objectId?: string;
  assignmentId?: string;
  runId?: string;
  commandId?: string;
  correlationId?: string;
  attemptId?: string;
  generation?: number;
}) {
  const objectId = input.objectId ?? randomUUID();
  const assignmentId = input.assignmentId ?? randomUUID();
  const runId = input.runId ?? randomUUID();
  const commandId = input.commandId ?? randomUUID();
  const correlationId = input.correlationId ?? randomUUID();
  const attemptId = input.attemptId ?? randomUUID();
  const generation = input.generation ?? 1;
  const objectSha256 = createHash("sha256").update(input.bytes).digest("hex");
  const windows = planObjectUploadWindows(input.bytes.byteLength);

  const makeOffer = (
    idx: number,
    overrides?: Partial<ObjectWindowOffer["payload"]>,
  ): { offer: ObjectWindowOffer; slice: Uint8Array } => {
    const w = windows[idx]!;
    const slice = input.bytes.subarray(w.offset, w.offset + w.length);
    const windowSha256 = createHash("sha256").update(slice).digest("hex");
    const offer: ObjectWindowOffer = {
      kind: "window_offer",
      sessionId: input.scope.sessionId,
      generation: input.scope.generation,
      correlationId,
      payload: {
        attemptId,
        transferId: randomUUID(),
        operation: "uploadRuntimeObject",
        direction: "toHost",
        windowIndex: w.windowIndex,
        offset: String(w.offset),
        length: w.length,
        windowSha256,
        totalLength: input.bytes.byteLength,
        objectSha256,
        expiresAt: input.expiresAt,
        nonce: randomBytes(18).toString("base64url"),
        ...overrides,
      },
    };

    return { offer, slice };
  };

  const reserveFrame = {
    kind: "command",
    sessionId: input.scope.sessionId,
    generation: input.scope.generation,
    correlationId: randomUUID(),
    payload: {
      operation: "reserveRuntimeObject",
      arguments: [
        envelope(
          "runtime_object.reserve",
          { hostKey: input.hostKey, assignmentId, assignmentEpoch: 1, runId },
          {
            objectId,
            generation,
            kind: "attachment",
            logicalName: `https-mw-${input.bytes.byteLength}.bin`,
            mimeType: "application/octet-stream",
            retentionClass: "run",
            sizeBytes: input.bytes.byteLength,
            sha256: objectSha256,
          },
        ),
      ],
    },
  };

  const uploadFrame = {
    kind: "command",
    sessionId: input.scope.sessionId,
    generation: input.scope.generation,
    correlationId,
    payload: {
      operation: "uploadRuntimeObject",
      arguments: [
        envelope(
          "runtime_object.upload",
          { hostKey: input.hostKey, assignmentId, assignmentEpoch: 1, runId },
          {
            objectId,
            generation,
            sizeBytes: input.bytes.byteLength,
            sha256: objectSha256,
          },
          commandId,
        ),
      ],
    },
  };

  const parsedUpload = readWssCommand(uploadFrame)
    .payload as UploadRuntimeObjectControl;

  return {
    objectId,
    assignmentId,
    runId,
    commandId,
    correlationId,
    attemptId,
    generation,
    objectSha256,
    windows,
    makeOffer,
    reserveFrame,
    uploadFrame,
    parsedUpload,
  };
}

describe("HTTPS-poll multi-window upload connector", () => {
  it("completes a 2-window upload over real HTTPS poll and verifies eot2 proofs and window_ack ordering", async () => {
    const { host } = await startRealWorkload();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    const abort = new AbortController();
    const now = new Date();
    let channelError: unknown;
    const channel = runHttpsControlChannel({
      origin: gateway.origin,
      hostKey: host.hostState.hostKey,
      scope,
      privateKey,
      serverTime: now.toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: abort.signal,
      admitLocalSlot: async () => {},
    }).catch((err: unknown) => {
      channelError = err;
    });

    try {
      const bytes = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 29, 0x5a);

      bytes[0] = 0x11;
      bytes[bytes.byteLength - 1] = 0xee;
      const fx = buildUploadFixture({
        scope,
        hostKey: host.hostState.hostKey,
        bytes,
        expiresAt: new Date(now.getTime() + 15_000).toISOString(),
      });

      expect(fx.windows).toHaveLength(2);
      gateway.pushFrames([fx.reserveFrame]);
      const reserveReply = await gateway.waitForReply(
        fx.reserveFrame.correlationId,
      );

      expect(reserveReply.payload.result.status).toBe(201);

      const w0 = fx.makeOffer(0);
      const w1 = fx.makeOffer(1);

      gateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
      });
      gateway.pushFrames([w0.offer, fx.uploadFrame]);

      const ack0 = await gateway.waitForAck(
        (a) =>
          a.correlationId === fx.correlationId && a.payload.windowIndex === 0,
      );

      expect(ack0.payload).toEqual({
        attemptId: fx.attemptId,
        transferId: w0.offer.payload.transferId,
        windowIndex: 0,
        offset: "0",
        length: MAX_OBJECT_RESPONSE_BYTES,
        windowSha256: w0.offer.payload.windowSha256,
        status: "accepted",
      });
      expect(gateway.transferRequests).toEqual([w0.offer.payload.transferId]);
      expect(objectHttpsTransferPath(w0.offer.payload.transferId)).toBe(
        `/api/execution-host/v1/transfers/${w0.offer.payload.transferId}`,
      );

      gateway.registerTicket({
        offer: w1.offer,
        bytes: w1.slice,
        generation: 1,
      });
      gateway.pushFrames([w1.offer]);

      const ack1 = await gateway.waitForAck(
        (a) =>
          a.correlationId === fx.correlationId && a.payload.windowIndex === 1,
      );

      expect(ack1.payload).toMatchObject({
        transferId: w1.offer.payload.transferId,
        windowIndex: 1,
        offset: String(MAX_OBJECT_RESPONSE_BYTES),
        length: 29,
        status: "accepted",
      });

      const reply = await gateway.waitForReply(fx.correlationId);

      expect(reply.payload.result.status).toBe(200);
      expect(reply.payload.result.body).toMatchObject({
        objectId: fx.objectId,
        state: "available",
        sizeBytes: bytes.byteLength,
        sha256: fx.objectSha256,
      });
      expect(
        gateway.acks.filter((a) => a.payload.status === "failed"),
      ).toHaveLength(0);

      // Channel remains alive for subsequent control traffic.
      const healthId = randomUUID();

      gateway.pushFrames([
        {
          kind: "command",
          ...scope,
          correlationId: healthId,
          payload: { operation: "health", arguments: [] },
        },
      ]);
      const health = await gateway.waitForReply(healthId);

      expect(health.payload.result.status).toBe(200);
      expect(channelError).toBeUndefined();
    } finally {
      abort.abort();
      await channel.catch(() => {});
    }
  });

  it("emits exactly one matching window_ack(failed) on digest mismatch and keeps the HTTPS poll channel open", async () => {
    const { host } = await startRealWorkload();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    const abort = new AbortController();
    const now = new Date();
    let channelError: unknown;
    const channel = runHttpsControlChannel({
      origin: gateway.origin,
      hostKey: host.hostState.hostKey,
      scope,
      privateKey,
      serverTime: now.toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: abort.signal,
      admitLocalSlot: async () => {},
    }).catch((err: unknown) => {
      channelError = err;
    });

    try {
      const bytes = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 64, 0x33);
      const fx = buildUploadFixture({
        scope,
        hostKey: host.hostState.hostKey,
        bytes,
        expiresAt: new Date(now.getTime() + 15_000).toISOString(),
      });

      gateway.pushFrames([fx.reserveFrame]);
      expect(
        (await gateway.waitForReply(fx.reserveFrame.correlationId)).payload
          .result.status,
      ).toBe(201);

      const w0 = fx.makeOffer(0);
      const w1 = fx.makeOffer(1);

      gateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
      });
      gateway.pushFrames([w0.offer, fx.uploadFrame]);
      const ack0 = await gateway.waitForAck(
        (a) =>
          a.correlationId === fx.correlationId && a.payload.windowIndex === 0,
      );

      expect(ack0.payload.status).toBe("accepted");

      gateway.registerTicket({
        offer: w1.offer,
        bytes: w1.slice,
        generation: 1,
        corruptByte: true,
      });
      gateway.pushFrames([w1.offer]);

      const reply = await gateway.waitForReply(fx.correlationId);

      expect(reply.payload.result).toMatchObject({
        status: 502,
        body: { details: { reason: "runtime_object_upload_interrupted" } },
      });

      const failedAcks = gateway.acks.filter(
        (a) =>
          a.correlationId === fx.correlationId && a.payload.status === "failed",
      );

      expect(failedAcks).toHaveLength(1);
      expect(failedAcks[0]!.payload).toEqual({
        attemptId: fx.attemptId,
        transferId: w1.offer.payload.transferId,
        windowIndex: 1,
        offset: w1.offer.payload.offset,
        length: w1.offer.payload.length,
        windowSha256: w1.offer.payload.windowSha256,
        status: "failed",
        reason: "window_integrity_mismatch",
      });
      expect(
        gateway.acks.filter(
          (a) =>
            a.correlationId === fx.correlationId && a.payload.windowIndex === 0,
        ),
      ).toHaveLength(1);

      // Control channel stays operational after the interrupted upload.
      const healthId = randomUUID();

      gateway.pushFrames([
        {
          kind: "command",
          ...scope,
          correlationId: healthId,
          payload: { operation: "health", arguments: [] },
        },
      ]);
      expect((await gateway.waitForReply(healthId)).payload.result.status).toBe(
        200,
      );
      expect(channelError).toBeUndefined();
    } finally {
      abort.abort();
      await channel.catch(() => {});
    }
  });

  it("does not emit window_ack(failed) for unaccepted or already-acked offers", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    const hostKey = "host-test-key";

    await startMockWorkload((req) => {
      req.resume();
    });

    const bytes = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 16, 0x22);
    const nowMs = Date.now();
    const expiresAt = new Date(nowMs + 15_000).toISOString();

    // Case 1: unaccepted first offer (mismatched object totalLength).
    const badFx = buildUploadFixture({ scope, hostKey, bytes, expiresAt });
    const badFirst = badFx.makeOffer(0, { totalLength: bytes.byteLength - 1 });
    const unacceptedFirstAcks: ObjectWindowAck[] = [];

    await expect(
      receiveMultiWindowUpload({
        command: badFx.parsedUpload,
        firstOffer: badFirst.offer,
        connector: { origin: gateway.origin, privateKey },
        hostKey,
        connection: new AbortController().signal,
        mode: "https",
        serverClock: () => nowMs,
        nextWindowOffer: () => new Promise(() => {}),
        sendWindowAck: async (ack) => {
          unacceptedFirstAcks.push(ack);
        },
      }),
    ).rejects.toThrow(/does not match its ticket/);
    expect(unacceptedFirstAcks).toEqual([]);

    // Case 2: window 0 is accepted & acked; unaccepted window 1 (reused transferId)
    // fails before acceptance without emitting failed ack for either window.
    const dupFx = buildUploadFixture({ scope, hostKey, bytes, expiresAt });
    const dupW0 = dupFx.makeOffer(0);
    const dupW1 = dupFx.makeOffer(1, {
      transferId: dupW0.offer.payload.transferId,
    });
    const dupAcks: ObjectWindowAck[] = [];

    gateway.registerTicket({
      offer: dupW0.offer,
      bytes: dupW0.slice,
      generation: 1,
    });
    await expect(
      receiveMultiWindowUpload({
        command: dupFx.parsedUpload,
        firstOffer: dupW0.offer,
        connector: { origin: gateway.origin, privateKey },
        hostKey,
        connection: new AbortController().signal,
        mode: "https",
        serverClock: () => nowMs,
        nextWindowOffer: async () => dupW1.offer,
        sendWindowAck: async (ack) => {
          dupAcks.push(ack);
        },
      }),
    ).rejects.toThrow(/offer is invalid/);
    expect(dupAcks).toHaveLength(1);
    expect(dupAcks[0]!.payload).toMatchObject({
      windowIndex: 0,
      status: "accepted",
    });

    // Case 3: sendWindowAck itself throws after ackedAccepted is marked true on window 0.
    const ackErrFx = buildUploadFixture({
      scope,
      hostKey,
      bytes: Buffer.from("tiny-payload"),
      expiresAt,
    });
    const ackErrW0 = ackErrFx.makeOffer(0);
    const ackErrAcks: ObjectWindowAck[] = [];

    gateway.registerTicket({
      offer: ackErrW0.offer,
      bytes: ackErrW0.slice,
      generation: 1,
    });
    await expect(
      receiveMultiWindowUpload({
        command: ackErrFx.parsedUpload,
        firstOffer: ackErrW0.offer,
        connector: { origin: gateway.origin, privateKey },
        hostKey,
        connection: new AbortController().signal,
        mode: "https",
        serverClock: () => nowMs,
        nextWindowOffer: () => new Promise(() => {}),
        sendWindowAck: async (ack) => {
          ackErrAcks.push(ack);
          throw new Error("ack_transport_failed");
        },
      }),
    ).rejects.toThrow("ack_transport_failed");
    expect(ackErrAcks).toHaveLength(1);
    expect(ackErrAcks[0]!.payload.status).toBe("accepted");
  });

  it("rejects already-aborted waitSignal in WindowUploadCoordinator and unwinds runHttpsControlChannel without hanging", async () => {
    const scope = {
      sessionId: randomUUID(),
      generation: "1",
      effectiveOperations: [...DEFAULT_OPERATIONS],
    };
    const fx = buildUploadFixture({
      scope,
      hostKey: "host-abort",
      bytes: Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 1, 0x10),
      expiresAt: new Date(Date.now() + 15_000).toISOString(),
    });
    const coordinator = new WindowUploadCoordinator();
    const active = coordinator.begin(fx.makeOffer(0).offer, scope);
    const preAborted = new AbortController();

    preAborted.abort();
    await expect(active.nextWindowOffer(1, preAborted.signal)).rejects.toThrow(
      "window_wait_timeout",
    );
    coordinator.abortAll("done");

    // Pre-aborted control channel returns promptly with zero network waits.
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    const alreadyAborted = new AbortController();

    alreadyAborted.abort();
    await expect(
      runHttpsControlChannel({
        origin: gateway.origin,
        hostKey: "host-abort",
        scope,
        privateKey,
        serverTime: new Date().toISOString(),
        heartbeatInterval: 60_000,
        effectiveOperations: DEFAULT_OPERATIONS,
        signal: alreadyAborted.signal,
        admitLocalSlot: async () => {},
      }),
    ).resolves.toBeUndefined();

    // Active channel waiting for window 1 exits promptly on abort (Promise.all(running) does not hang).
    await startMockWorkload((req) => {
      req.resume();
    });
    const abort = new AbortController();
    const channel = runHttpsControlChannel({
      origin: gateway.origin,
      hostKey: "host-abort",
      scope,
      privateKey,
      serverTime: new Date().toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: abort.signal,
      admitLocalSlot: async () => {},
    });
    const w0 = fx.makeOffer(0);

    try {
      gateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
      });
      gateway.pushFrames([w0.offer, fx.uploadFrame]);
      const ack0 = await gateway.waitForAck(
        (a) =>
          a.correlationId === fx.correlationId && a.payload.windowIndex === 0,
      );

      expect(ack0.payload.status).toBe("accepted");
      await gateway.waitForPoll();

      abort.abort();
      await expect(
        Promise.race([
          channel.then(() => "closed"),
          new Promise<string>((_, reject) =>
            setTimeout(
              () => reject(new Error("channel hung on abort")),
              3_000,
            ).unref(),
          ),
        ]),
      ).resolves.toBe("closed");
    } finally {
      abort.abort();
      await channel.catch(() => {});
    }
  });

  it("returns an early 409 reply from the workload PUT directly without waiting for remaining windows", async () => {
    const { host } = await startRealWorkload();
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    const abort = new AbortController();
    const now = new Date();
    let channelError: unknown;
    const channel = runHttpsControlChannel({
      origin: gateway.origin,
      hostKey: host.hostState.hostKey,
      scope,
      privateKey,
      serverTime: now.toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: abort.signal,
      admitLocalSlot: async () => {},
    }).catch((err: unknown) => {
      channelError = err;
    });

    const releaseTail = deferred();

    try {
      const bytes = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 17, 0x41);
      // Intentionally do NOT reserve objectId so real supervisor PUT returns 409 immediately.
      const fx = buildUploadFixture({
        scope,
        hostKey: host.hostState.hostKey,
        bytes,
        expiresAt: new Date(now.getTime() + 15_000).toISOString(),
      });
      const w0 = fx.makeOffer(0);

      gateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
        onServe: async ({ res, headers, bytes: slice }) => {
          res.writeHead(206, {
            etag: headers.etag,
            "content-type": "application/octet-stream",
            "content-length": String(headers.contentLength),
            "content-range": headers.contentRange!,
            "content-digest": headers.contentDigest,
            "repr-digest": headers.reprDigest,
          });
          res.write(Buffer.from(slice.subarray(0, 65_536)));
          await Promise.race([once(res, "close"), releaseTail.promise]);
          if (!res.destroyed) res.destroy();
        },
      });
      gateway.pushFrames([w0.offer, fx.uploadFrame]);

      const reply = await gateway.waitForReply(fx.correlationId);

      expect(reply.payload.result.status).toBe(409);
      expect(reply.payload.result.body).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "runtime_object_missing" },
      });
      // Because PUT headers flush immediately, the early 409 can arrive before
      // or during window 0; window 1 is never offered or fetched.
      expect(gateway.transferRequests.length).toBeLessThanOrEqual(1);
      expect(
        gateway.transferRequests.every((id) => id === w0.offer.payload.transferId),
      ).toBe(true);
      expect(
        gateway.acks.filter(
          (a) =>
            a.correlationId === fx.correlationId &&
            a.payload.status === "failed",
        ),
      ).toHaveLength(0);
      expect(channelError).toBeUndefined();
    } finally {
      releaseTail.resolve();
      abort.abort();
      await channel.catch(() => {});
    }
  });

  it("maps an early pre-final-ACK replayed 200 to 502 runtime_object_upload_interrupted without sending window_ack(failed)", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const hostKey = "host-replay-key";
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    const putSeen = deferred();

    await startMockWorkload((req, res) => {
      if (req.url === "/health" && req.method === "GET") {
        const body = Buffer.from(JSON.stringify({ ok: true }));
        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(body.byteLength),
        });
        res.end(body);
        return;
      }
      if (req.method === "PUT") {
        putSeen.resolve();
        const body = Buffer.from(
          JSON.stringify({ objectId: "replayed", state: "available" }),
        );

        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(body.byteLength),
          "x-maister-command-replayed": "true",
          connection: "close",
        });
        res.end(body);
        req.resume();

        return;
      }
      res.writeHead(404).end();
    });

    const abort = new AbortController();
    const now = new Date();
    let channelError: unknown;
    const channel = runHttpsControlChannel({
      origin: gateway.origin,
      hostKey,
      scope,
      privateKey,
      serverTime: now.toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: abort.signal,
      admitLocalSlot: async () => {},
    }).catch((err) => {
      channelError = err;
    });
    const releaseTail = deferred();

    try {
      const bytes = Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 32, 0x77);
      const fx = buildUploadFixture({
        scope,
        hostKey,
        bytes,
        expiresAt: new Date(now.getTime() + 15_000).toISOString(),
      });
      const w0 = fx.makeOffer(0);

      gateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
        onServe: async ({ res, headers, bytes: slice }) => {
          res.writeHead(206, {
            etag: headers.etag,
            "content-type": "application/octet-stream",
            "content-length": String(headers.contentLength),
            "content-range": headers.contentRange!,
            "content-digest": headers.contentDigest,
            "repr-digest": headers.reprDigest,
          });
          res.write(Buffer.from(slice.subarray(0, 1024)));
          await Promise.race([once(res, "close"), releaseTail.promise]);
          if (!res.destroyed) res.destroy();
        },
      });
      gateway.pushFrames([w0.offer, fx.uploadFrame]);
      const outcome = await Promise.race([
        putSeen.promise.then(() => "put" as const),
        gateway
          .waitForReply(fx.correlationId)
          .then((r) => ({ kind: "early-reply" as const, r })),
      ]);

      expect(outcome).toBe("put");
      const reply = await gateway.waitForReply(fx.correlationId);

      expect(reply.payload.result).toEqual({
        status: 502,
        body: {
          code: "EXECUTOR_UNAVAILABLE",
          details: { reason: "runtime_object_upload_interrupted" },
          message: "The runtime object upload transfer was interrupted",
        },
      });
      expect(
        gateway.acks.filter(
          (a) =>
            a.correlationId === fx.correlationId &&
            a.payload.status === "failed",
        ),
      ).toHaveLength(0);

      const healthId = randomUUID();
      gateway.pushFrames([
        {
          kind: "command",
          sessionId: scope.sessionId,
          generation: scope.generation,
          correlationId: healthId,
          payload: { operation: "health", arguments: [] },
        },
      ]);
      const healthReply = await gateway.waitForReply(healthId);
      expect(healthReply.payload.result).toEqual({
        status: 200,
        body: { ok: true },
      });
    } finally {
      releaseTail.resolve();
      abort.abort();
      await channel;
    }
    expect(channelError).toBeUndefined();
  });

  it("respects skewed serverTime in both directions and rejects invalid serverTime fail-closed", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hostKey = "host-clock-key";
    const scopeInvalid: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };

    await expect(
      runHttpsControlChannel({
        origin: "https://127.0.0.1:1",
        hostKey,
        scope: scopeInvalid,
        privateKey,
        serverTime: "not-a-valid-timestamp",
        heartbeatInterval: 60_000,
        effectiveOperations: DEFAULT_OPERATIONS,
        signal: new AbortController().signal,
        admitLocalSlot: async () => {},
      }),
    ).rejects.toThrow(/invalid serverTime/i);

    const nanFx = buildUploadFixture({
      scope: scopeInvalid,
      hostKey,
      bytes: Buffer.from("abc"),
      expiresAt: new Date(Date.now() + 10_000).toISOString(),
    });

    await expect(
      receiveMultiWindowUpload({
        command: nanFx.parsedUpload,
        firstOffer: nanFx.makeOffer(0).offer,
        connector: { origin: "https://127.0.0.1:1", privateKey },
        hostKey,
        connection: new AbortController().signal,
        mode: "https",
        serverClock: () => Number.NaN,
        nextWindowOffer: () => new Promise(() => {}),
        sendWindowAck: async () => {},
      }),
    ).rejects.toThrow("window_ticket_expired");

    await startMockWorkload((req, res) => {
      req.resume();
      req.once("end", () => {
        const body = Buffer.from(JSON.stringify({ ok: true }));

        res.writeHead(200, {
          "content-type": "application/json",
          "content-length": String(body.byteLength),
        });
        res.end(body);
      });
    });

    // Server clock 2 hours behind local clock: ticket expiresAt = server + 10s
    // (nearly 2 hours in the past per Date.now()) must still be accepted.
    const behindScope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const behindGateway = await startMockHttpsGateway({
      scope: behindScope,
      publicKey,
    });
    const behindServerMs = Date.now() - 2 * 3_600_000;
    const behindAbort = new AbortController();
    const behindChannel = runHttpsControlChannel({
      origin: behindGateway.origin,
      hostKey,
      scope: behindScope,
      privateKey,
      serverTime: new Date(behindServerMs).toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: behindAbort.signal,
      admitLocalSlot: async () => {},
    });

    try {
      const fx = buildUploadFixture({
        scope: behindScope,
        hostKey,
        bytes: Buffer.from("skew-behind-ok"),
        expiresAt: new Date(behindServerMs + 10_000).toISOString(),
      });
      const w0 = fx.makeOffer(0);

      behindGateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
      });
      behindGateway.pushFrames([w0.offer, fx.uploadFrame]);
      const reply = await behindGateway.waitForReply(fx.correlationId);

      expect(reply.payload.result).toEqual({ status: 200, body: { ok: true } });
      expect(
        Math.abs(behindGateway.receiveTimestamps[0]! - behindServerMs),
      ).toBeLessThan(10_000);
    } finally {
      behindAbort.abort();
      await behindChannel;
    }

    // Server clock 2 hours ahead of local clock: ticket expiresAt = Date.now() + 10s
    // (valid per local clock, already expired per serverClock) must fail with window_ticket_expired.
    const aheadScope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const aheadGateway = await startMockHttpsGateway({
      scope: aheadScope,
      publicKey,
    });
    const aheadServerMs = Date.now() + 2 * 3_600_000;
    const aheadAbort = new AbortController();
    const aheadChannel = runHttpsControlChannel({
      origin: aheadGateway.origin,
      hostKey,
      scope: aheadScope,
      privateKey,
      serverTime: new Date(aheadServerMs).toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: aheadAbort.signal,
      admitLocalSlot: async () => {},
    });

    try {
      const fx = buildUploadFixture({
        scope: aheadScope,
        hostKey,
        bytes: Buffer.from("skew-ahead-expired"),
        expiresAt: new Date(Date.now() + 10_000).toISOString(),
      });
      const w0 = fx.makeOffer(0);

      aheadGateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
      });
      aheadGateway.pushFrames([w0.offer, fx.uploadFrame]);
      const ack = await aheadGateway.waitForAck(
        (a) => a.correlationId === fx.correlationId,
      );

      expect(ack.payload).toMatchObject({
        windowIndex: 0,
        status: "failed",
        reason: "window_ticket_expired",
      });
      expect(aheadGateway.transferRequests).toEqual([]);
      expect(
        (await aheadGateway.waitForReply(fx.correlationId)).payload.result
          .status,
      ).toBe(502);
    } finally {
      aheadAbort.abort();
      await aheadChannel;
    }
  });

  it("enforces the final-reply deadline using MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS and remaining attempt budget without sleeping 20s", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const hostKey = "host-deadline-key";
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    let closedPut = deferred();
    let endedPut = deferred();

    await startMockWorkload((req) => {
      req.resume();
      req.once("end", () => endedPut.resolve());
      req.once("close", () => closedPut.resolve());
      // Intentionally never respond so the final-reply deadline must fire.
    });

    // Sub-case 1: serverClock jumps to 100 ms before attemptDeadlineMs -> window_final_reply_timeout.
    const startMs = 1_750_000_000_000;
    let clockMs = startMs;
    const fx1 = buildUploadFixture({
      scope,
      hostKey,
      bytes: Buffer.from("final-reply-timeout"),
      expiresAt: new Date(startMs + 15_000).toISOString(),
    });
    const w1 = fx1.makeOffer(0);
    const acks1: ObjectWindowAck[] = [];

    gateway.registerTicket({ offer: w1.offer, bytes: w1.slice, generation: 1 });
    const startedAt = performance.now();

    await expect(
      receiveMultiWindowUpload({
        command: fx1.parsedUpload,
        firstOffer: w1.offer,
        connector: { origin: gateway.origin, privateKey },
        hostKey,
        connection: new AbortController().signal,
        mode: "https",
        serverClock: () => clockMs,
        nextWindowOffer: () => new Promise(() => {}),
        sendWindowAck: async (ack) => {
          acks1.push(ack);
          clockMs = startMs + MULTI_WINDOW_ATTEMPT_DEADLINE_MS - 100;
        },
      }),
    ).rejects.toThrow("window_final_reply_timeout");
    expect(performance.now() - startedAt).toBeLessThan(5_000);
    await endedPut.promise;
    await closedPut.promise;
    expect(acks1).toHaveLength(1);
    expect(acks1[0]!.payload.status).toBe("accepted");

    // Sub-case 2: serverClock reaches attemptDeadlineMs right as final ACK completes -> window_attempt_expired.
    closedPut = deferred();
    endedPut = deferred();
    clockMs = startMs;
    const fx2 = buildUploadFixture({
      scope,
      hostKey,
      bytes: Buffer.from("attempt-expired"),
      expiresAt: new Date(startMs + 15_000).toISOString(),
    });
    const w2 = fx2.makeOffer(0);

    gateway.registerTicket({ offer: w2.offer, bytes: w2.slice, generation: 1 });
    await expect(
      receiveMultiWindowUpload({
        command: fx2.parsedUpload,
        firstOffer: w2.offer,
        connector: { origin: gateway.origin, privateKey },
        hostKey,
        connection: new AbortController().signal,
        mode: "https",
        serverClock: () => clockMs,
        nextWindowOffer: () => new Promise(() => {}),
        sendWindowAck: async () => {
          clockMs = startMs + MULTI_WINDOW_ATTEMPT_DEADLINE_MS;
        },
      }),
    ).rejects.toThrow("window_attempt_expired");
    await closedPut.promise;

    // Sub-case 3: when > 20s remain in attemptDeadlineMs, the timer is capped at MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS (20s).
    closedPut = deferred();
    endedPut = deferred();
    clockMs = startMs;
    let ackSent = false;
    const scheduledDelays: number[] = [];
    const timerScheduled = deferred();
    const realSetTimeout = globalThis.setTimeout;
    const spy = vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      delay?: number,
      ...args: unknown[]
    ) => {
      if (ackSent && typeof delay === "number") {
        scheduledDelays.push(delay);
        timerScheduled.resolve();
      }

      return realSetTimeout(fn, delay, ...args);
    }) as typeof globalThis.setTimeout);
    const fx3 = buildUploadFixture({
      scope,
      hostKey,
      bytes: Buffer.from("capped-20s"),
      expiresAt: new Date(startMs + 15_000).toISOString(),
    });
    const w3 = fx3.makeOffer(0);
    const connAbort = new AbortController();

    gateway.registerTicket({ offer: w3.offer, bytes: w3.slice, generation: 1 });
    const uploadPromise = receiveMultiWindowUpload({
      command: fx3.parsedUpload,
      firstOffer: w3.offer,
      connector: { origin: gateway.origin, privateKey },
      hostKey,
      connection: connAbort.signal,
      mode: "https",
      serverClock: () => clockMs,
      nextWindowOffer: () => new Promise(() => {}),
      sendWindowAck: async () => {
        clockMs = startMs + 60_000;
        ackSent = true;
      },
    });

    await timerScheduled.promise;
    spy.mockRestore();
    connAbort.abort(new Error("test_connection_aborted"));
    await expect(uploadPromise).rejects.toThrow("test_connection_aborted");
    await closedPut.promise;
    expect(scheduledDelays).toEqual([MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS]);
  });

  it("rejects duplicate, trailing, and mismatched pendingWindowOffer protocol errors without emitting a 502 reply", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hostKey = "host-proto-key";
    const now = new Date();
    const expiresAt = new Date(now.getTime() + 15_000).toISOString();

    const runInvalidBatch = async (
      buildFrames: (scope: ExecutionDeliveryScope) => unknown[],
      expectedError: RegExp,
    ) => {
      const scope: ExecutionDeliveryScope = {
        sessionId: randomUUID(),
        generation: "1",
      };
      const gateway = await startMockHttpsGateway({ scope, publicKey });

      gateway.pushFrames(buildFrames(scope));
      await expect(
        runHttpsControlChannel({
          origin: gateway.origin,
          hostKey,
          scope,
          privateKey,
          serverTime: now.toISOString(),
          heartbeatInterval: 60_000,
          effectiveOperations: DEFAULT_OPERATIONS,
          signal: new AbortController().signal,
          admitLocalSlot: async () => {},
        }),
      ).rejects.toThrow(expectedError);
      expect(gateway.replies).toEqual([]);
      expect(gateway.acks).toEqual([]);
    };

    // Duplicate pendingWindowOffer in one batch
    await runInvalidBatch((scope) => {
      const fx1 = buildUploadFixture({
        scope,
        hostKey,
        bytes: Buffer.from("one"),
        expiresAt,
      });
      const fx2 = buildUploadFixture({
        scope,
        hostKey,
        bytes: Buffer.from("two"),
        expiresAt,
      });

      return [fx1.makeOffer(0).offer, fx2.makeOffer(0).offer, fx2.uploadFrame];
    }, /window offer has no paired command/i);

    // Trailing pendingWindowOffer at end of batch
    await runInvalidBatch((scope) => {
      const fx = buildUploadFixture({
        scope,
        hostKey,
        bytes: Buffer.from("trailing"),
        expiresAt,
      });

      return [fx.makeOffer(0).offer];
    }, /window offer has no paired command/i);

    // Mismatched correlationId between window_offer and upload command
    await runInvalidBatch((scope) => {
      const fx = buildUploadFixture({
        scope,
        hostKey,
        bytes: Buffer.from("mismatch"),
        expiresAt,
      });
      const mismatched = {
        ...fx.uploadFrame,
        correlationId: randomUUID(),
      };

      return [fx.makeOffer(0).offer, mismatched];
    }, /window offer does not match its command/i);
  });

  it("omits Range header on 0-byte window download and ignores stale windowIndex > 0 offers interleaved in HTTPS poll batch", async () => {
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const hostKey = "host-zero-stale-key";
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const gateway = await startMockHttpsGateway({ scope, publicKey });
    let observedRangeHeader: string | undefined = "sentinel";

    await startMockWorkload((req, res) => {
      if (req.method === "PUT") {
        const body = Buffer.from(
          JSON.stringify({ objectId: "zero-ok", state: "available" }),
        );
        req.once("end", () => {
          res.writeHead(200, {
            "content-type": "application/json",
            "content-length": String(body.byteLength),
          });
          res.end(body);
        });
        req.resume();
        return;
      }
      res.writeHead(404).end();
    });

    const abort = new AbortController();
    const now = new Date();
    let channelError: unknown;
    const channel = runHttpsControlChannel({
      origin: gateway.origin,
      hostKey,
      scope,
      privateKey,
      serverTime: now.toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: abort.signal,
      admitLocalSlot: async () => {},
    }).catch((err) => {
      channelError = err;
    });

    try {
      const fx = buildUploadFixture({
        scope,
        hostKey,
        bytes: Buffer.alloc(0),
        expiresAt: new Date(now.getTime() + 15_000).toISOString(),
      });
      const w0 = fx.makeOffer(0);
      const staleFx = buildUploadFixture({
        scope,
        hostKey,
        bytes: Buffer.alloc(MAX_OBJECT_RESPONSE_BYTES + 16, 0xaa),
        expiresAt: new Date(now.getTime() + 15_000).toISOString(),
      });
      const staleW1 = staleFx.makeOffer(1);

      gateway.registerTicket({
        offer: w0.offer,
        bytes: w0.slice,
        generation: 1,
        onServe: async ({ req, res, headers }) => {
          observedRangeHeader = req.headers.range;
          res.writeHead(200, {
            etag: headers.etag,
            "content-type": "application/octet-stream",
            "content-length": "0",
            "content-digest": headers.contentDigest,
            "repr-digest": headers.reprDigest,
          });
          res.end();
        },
      });
      // Interleave a stale windowIndex=1 offer between w0 (windowIndex=0) and its paired command.
      gateway.pushFrames([w0.offer, staleW1.offer, fx.uploadFrame]);
      const reply = await gateway.waitForReply(fx.correlationId);

      expect(observedRangeHeader).toBeUndefined();
      expect(reply.payload.result).toEqual({
        status: 200,
        body: { objectId: "zero-ok", state: "available" },
      });
    } finally {
      abort.abort();
      await channel;
    }
    expect(channelError).toBeUndefined();
  });

  it("rearms HTTPS receive after a transient empty 200 or 502 gateway body without dropping the poll session", async () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const scope: ExecutionDeliveryScope = {
      sessionId: randomUUID(),
      generation: "1",
    };
    const hostKey = `eh_${randomUUID().replaceAll("-", "")}`;
    const receivedPolls: number[] = [];
    const recovered = deferred<void>();
    const server: HttpsServer = createHttpsServer(
      { cert: tlsCert, key: tlsKey },
      (req, res) => {
        void (async () => {
          const url = new URL(req.url ?? "/", "https://127.0.0.1");
          const body = (await readJsonBody(req)) as { pollNonce?: string };

          if (
            req.method === "POST" &&
            url.pathname === deliveryRequestPaths.receive
          ) {
            verifyDeliveryProof({
              authorization: req.headers.authorization,
              scope,
              request: "receive",
              body,
              publicKey,
            });
            const attempt = receivedPolls.length + 1;

            receivedPolls.push(attempt);
            if (attempt === 1) {
              res.writeHead(200, { "content-type": "application/json" }).end();
              return;
            }
            if (attempt === 2) {
              res.writeHead(400, { connection: "close" }).end();
              return;
            }
            if (attempt === 3) {
              res.writeHead(204).end();
              return;
            }
            if (attempt === 4) {
              res.writeHead(502, { "content-type": "text/plain" }).end("bad gateway");
              return;
            }
            recovered.resolve();
            res.writeHead(204).end();
            return;
          }
          res.writeHead(204).end();
        })();
      },
    );

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    const origin = `https://127.0.0.1:${addr.port}`;
    const abort = new AbortController();
    let channelError: unknown;
    const channel = runHttpsControlChannel({
      origin,
      hostKey,
      scope,
      privateKey,
      serverTime: new Date().toISOString(),
      heartbeatInterval: 60_000,
      effectiveOperations: DEFAULT_OPERATIONS,
      signal: abort.signal,
      admitLocalSlot: async () => {},
    }).catch((err) => {
      channelError = err;
    });

    try {
      await recovered.promise;
    } finally {
      abort.abort();
      await channel;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(receivedPolls.length).toBeGreaterThanOrEqual(4);
    expect(channelError).toBeUndefined();
  });

  it("still fails runHttpsControlChannel on structured 403 refusal", async () => {
    const scope = { sessionId: randomUUID(), generation: "1" };
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const hostKey = `eh_${randomUUID().replaceAll("-", "")}`;

    const server = createHttpsServer(
      { cert: tlsCert, key: tlsKey },
      (req, res) => {
        void (async () => {
          await readJsonBody(req);
          res
            .writeHead(403, { "content-type": "application/json" })
            .end(JSON.stringify({ reason: "credential_revoked", message: "revoked" }));
        })();
      },
    );

    await new Promise<void>((resolve) =>
      server.listen(0, "127.0.0.1", () => resolve()),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("unexpected address");
    const origin = `https://127.0.0.1:${addr.port}`;
    const abort = new AbortController();

    try {
      await expect(
        runHttpsControlChannel({
          origin,
          hostKey,
          scope,
          privateKey,
          serverTime: new Date().toISOString(),
          heartbeatInterval: 60_000,
          effectiveOperations: DEFAULT_OPERATIONS,
          signal: abort.signal,
          admitLocalSlot: async () => {},
        }),
      ).rejects.toMatchObject({
        status: 403,
        reason: "credential_revoked",
      });
    } finally {
      abort.abort();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(publicKey).toBeDefined();
  });
});
