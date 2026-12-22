import type { Socket } from "node:net";
import type {
  HostEgressLeaseInput,
  HostEgressOwner,
} from "../host-egress-lease";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection, createServer } from "node:net";

import { afterEach, expect, it, vi } from "vitest";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { openDarwinOwnedEgress } from "../darwin-owned-egress";
import { captureDarwinExecutableIdentity } from "../darwin-executable-identity";
import { openHostEgressListener } from "../host-egress-listener";

const cleanup: (() => Promise<void>)[] = [];
const approvedAuthority = "approved.lease.example:443";

function deferred<T>(): Readonly<{
  promise: Promise<T>;
  resolve: (value: T) => void;
}> {
  let resolve: (value: T) => void = () => {};
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}

afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function listenLocal(accept: (socket: Socket) => void): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    accept(socket);
  });

  cleanup.push(async () => {
    for (const socket of sockets) socket.destroy();
    if (server.listening)
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();

  if (!address || typeof address === "string")
    throw new Error("Expected a local TCP listener");

  return address.port;
}

function listenerInput(
  ownerSignal: AbortSignal,
  port: number,
  overrides: Partial<Pick<HostEgressLeaseInput, "resolve" | "isCurrent">> = {},
  expiresInMs = 10_000,
) {
  const policy = parseEffectiveIsolationPolicy({
    version: 1,
    workspace: "worktree",
    network: "allowlist",
    destinationIds: ["approved"],
    serviceIds: ["model"],
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    hardLimits: [],
    limits: {
      timeoutMs: 60_000,
      memoryBytes: 1_073_741_824,
      processes: 16,
      cpuMillicores: 1_000,
    },
  });
  const owner = {
    executionId: randomUUID(),
    intent: parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId: randomUUID(),
        runId: randomUUID(),
        assignmentId: randomUUID(),
        assignmentEpoch: 1,
        slot: "default",
      },
      target: {
        hostKey: "eh_" + "a".repeat(32),
        storeId: randomUUID(),
        bootId: randomUUID(),
        capabilityDigest: "b".repeat(64),
        workspace: { id: "ws_" + "c".repeat(32), generation: 1 },
      },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest: "d".repeat(64),
      expiresAt: new Date(Date.now() + expiresInMs).toISOString(),
    }),
  } satisfies HostEgressOwner;
  const authority = "model.lease.invalid:" + port;
  return {
    owner,
    ownerSignal,
    isCurrent: () => true,
    catalogue: {
      destinations: [{ id: "approved", authority: approvedAuthority }],
      services: [{ id: "model", authority, address: "127.0.0.1" }],
      protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
      protectedAuthorities: ["manager.lease.invalid:443"],
      reservedLocalPorts: [1],
    },
    async resolve() {
      throw new Error("Unexpected lookup");
    },
    ...overrides,
  } satisfies HostEgressLeaseInput;
}

async function openClient(port: number): Promise<Socket> {
  const socket = createConnection({ host: "127.0.0.1", port });

  cleanup.push(async () => {
    socket.destroy();
  });
  socket.on("error", () => socket.destroy());
  await once(socket, "connect");

  return socket;
}

it("refuses an unproved peer before any destination lookup", async () => {
  const resolve = vi.fn(async () => ["127.0.0.1"]);
  const listener = await openHostEgressListener({
    ...listenerInput(new AbortController().signal, 1, { resolve }),
    provePeer: async () => false,
  });

  cleanup.push(listener.close);
  const client = await openClient(listener.port);
  const closed = new Promise<void>((done) => client.once("close", done));
  client.write(
    `CONNECT ${approvedAuthority} HTTP/1.1\r\nHost: ${approvedAuthority}\r\n\r\n`,
  );
  await closed;
  expect(resolve).not.toHaveBeenCalled();
  expect(listener.counts()).toEqual([]);
});

it("forwards one proved CONNECT and retires its stream when the owner leaves", async () => {
  const owner = new AbortController();
  const supplied = deferred<string>();
  const originClosed = deferred<void>();
  const originPort = await listenLocal((socket) => {
    socket.once("data", (data: Buffer) => supplied.resolve(data.toString()));
    socket.once("close", () => originClosed.resolve());
    socket.resume();
  });
  const input = listenerInput(owner.signal, originPort);
  const provePeer = vi.fn(async () => true);
  const listener = await openHostEgressListener({ ...input, provePeer });

  cleanup.push(listener.close);
  const client = await openClient(listener.port);
  const authority = `model.lease.invalid:${originPort}`;
  const acknowledged = once(client, "data");

  client.write(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Connection: Keep-Alive\r\n`,
  );
  client.write("\r\nopaque payload");
  const [response] = await acknowledged;

  expect(response.toString()).toBe(
    "HTTP/1.1 200 Connection Established\r\n\r\n",
  );
  expect(await supplied.promise).toBe("opaque payload");
  expect(provePeer).toHaveBeenCalledExactlyOnceWith(
    expect.anything(),
    input.owner,
    expect.anything(),
  );
  expect(listener.counts()).toEqual([
    { kind: "service", destinationId: "model", count: 1 },
  ]);

  owner.abort();
  await originClosed.promise;
  expect(listener.signal.aborted).toBe(true);
});

it("retires an incomplete handshake at its absolute expiry", async () => {
  const owner = new AbortController();
  const proofStarted = deferred<void>();
  const input = listenerInput(owner.signal, 1, {}, 300);
  const listener = await openHostEgressListener({
    ...input,
    async provePeer() {
      proofStarted.resolve();
      return true;
    },
  });

  cleanup.push(listener.close);
  const client = await openClient(listener.port);
  const closed = new Promise<void>((done) => client.once("close", done));

  client.write("CONNECT incomplete");
  await proofStarted.promise;
  await closed;
  expect(listener.signal.aborted).toBe(true);
  expect(listener.counts()).toEqual([]);
});

it("cannot resume a pending proof after owner retirement", async () => {
  const owner = new AbortController();
  const proofStarted = deferred<AbortSignal>();
  const proof = deferred<boolean>();
  const resolve = vi.fn(async () => ["127.0.0.1"]);
  const listener = await openHostEgressListener({
    ...listenerInput(owner.signal, 1, { resolve }),
    provePeer(_socket, _owner, signal) {
      proofStarted.resolve(signal);
      return proof.promise;
    },
  });

  cleanup.push(listener.close);
  const client = await openClient(listener.port);
  const closed = new Promise<void>((done) => client.once("close", done));

  client.write(
    `CONNECT ${approvedAuthority} HTTP/1.1\r\nHost: ${approvedAuthority}\r\n\r\n`,
  );
  const signal = await proofStarted.promise;

  owner.abort();
  await closed;
  expect(signal.aborted).toBe(true);
  proof.resolve(true);
  await listener.close();
  expect(resolve).not.toHaveBeenCalled();
  expect(listener.counts()).toEqual([]);
});

it.each([
  "Host: substitute.lease.example:443\r\n",
  "Proxy-Authorization: redacted\r\n",
  "Content-Length: 1\r\n",
  "X-Owner: another-execution\r\n",
  "User-Agent: " + "a".repeat(8192) + "\r\n",
])(
  "refuses an invalid handshake before destination lookup %#",
  async (header) => {
    const resolve = vi.fn(async () => ["127.0.0.1"]);
    const listener = await openHostEgressListener({
      ...listenerInput(new AbortController().signal, 1, { resolve }),
      provePeer: async () => true,
    });

    cleanup.push(listener.close);
    const client = await openClient(listener.port);
    const closed = new Promise<void>((done) => client.once("close", done));

    client.write(
      `CONNECT ${approvedAuthority} HTTP/1.1\r\nHost: ${approvedAuthority}\r\n${header}\r\n`,
    );
    await closed;
    expect(resolve).not.toHaveBeenCalled();
    expect(listener.refusals()).toBe(1);
  },
);

it("retires both idle tunnel sockets when current ownership is lost", async () => {
  const originClosed = deferred<void>();
  const originPort = await listenLocal((socket) => {
    socket.once("close", () => originClosed.resolve());
    socket.resume();
  });
  let current = true;
  const listener = await openHostEgressListener({
    ...listenerInput(new AbortController().signal, originPort, {
      isCurrent: () => current,
    }),
    provePeer: async () => true,
  });

  cleanup.push(listener.close);
  const client = await openClient(listener.port);
  const clientClosed = new Promise<void>((done) => client.once("close", done));
  const authority = `model.lease.invalid:${originPort}`;
  const acknowledged = once(client, "data");

  client.write(`CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`);
  await acknowledged;
  current = false;

  await Promise.race([
    Promise.all([originClosed.promise, clientClosed]),
    new Promise<never>((_resolve, reject) => {
      setTimeout(
        () => reject(new Error("Idle tunnel outlived its owner")),
        2500,
      ).unref();
    }),
  ]);
  expect(listener.signal.aborted).toBe(true);
});

it("keeps an owned Darwin route closed until its exact native scope is registered", async () => {
  const ownerSignal = new AbortController();
  const resolve = vi.fn(async () => ["127.0.0.1"]);
  const input = listenerInput(ownerSignal.signal, 1, { resolve });
  const { intent, executionId } = input.owner;

  if (intent.owner.kind !== "acp_session" || !intent.target.workspace)
    throw new Error("Expected a workspace-bound ACP intent");
  const reservation = {
    driver: "darwin_seatbelt",
    executionId,
    owner: {
      kind: "acp_session",
      commandId: intent.owner.commandId,
      runId: intent.owner.runId,
      assignmentId: intent.owner.assignmentId,
      epoch: intent.owner.assignmentEpoch,
      slot: intent.owner.slot,
    },
    capabilityDigest: intent.target.capabilityDigest,
    policyDigest: intent.policyDigest,
    authorityDigest: intent.authorityDigest,
    requestDigest: "e".repeat(64),
    workspace: {
      handle: intent.target.workspace.id,
      generation: intent.target.workspace.generation,
    },
    physical: {
      key: "a".repeat(64),
      generation: intent.target.workspace.generation,
    },
    nextRetryAt: intent.expiresAt,
  } as const;
  const route = await openDarwinOwnedEgress({
    ...input,
    reservation,
    verifier: await captureDarwinExecutableIdentity(process.execPath),
  });

  cleanup.push(route.close);
  const client = await openClient(route.port);
  const closed = new Promise<void>((done) => client.once("close", done));

  client.write(
    `CONNECT ${approvedAuthority} HTTP/1.1\r\nHost: ${approvedAuthority}\r\n\r\n`,
  );
  await closed;
  expect(resolve).not.toHaveBeenCalled();

  const inspectMonitor = vi.fn(async () => process.pid);
  await expect(
    route.bindScope(
      {
        reservation: { ...reservation, executionId: randomUUID() },
        registration: {
          executionId,
          capabilityDigest: reservation.capabilityDigest,
          policyDigest: reservation.policyDigest,
          requestDigest: reservation.requestDigest,
          witness: {
            driver: "darwin_seatbelt",
            scopeKey: "123",
            monitorPid: process.pid,
          },
        },
        workerPid: process.pid + 1,
      },
      inspectMonitor,
      intent.target,
    ),
  ).rejects.toThrow("Cannot bind protected Darwin egress");
  expect(inspectMonitor).not.toHaveBeenCalled();
  expect(route.signal.aborted).toBe(true);
});
