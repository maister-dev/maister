import type { Socket } from "node:net";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createConnection } from "node:net";

import { expect, it, onTestFinished, vi } from "vitest";

import { openDarwinOwnedEgress } from "../darwin-owned-egress";
import { captureDarwinExecutableIdentity } from "../darwin-executable-identity";
import { openHostEgressListener } from "../host-egress-listener";

import {
  approvedAuthority,
  deferred,
  egressInput,
  listenLocal,
} from "./_fixtures/host-egress";

async function openClient(port: number): Promise<Socket> {
  const socket = createConnection({ host: "127.0.0.1", port });

  onTestFinished(() => {
    socket.destroy();
  });
  socket.on("error", () => socket.destroy());
  await once(socket, "connect");

  return socket;
}

it("refuses an unproved peer before any destination lookup", async () => {
  const resolve = vi.fn(async () => ["127.0.0.1"]);
  const listener = await openHostEgressListener({
    ...egressInput(new AbortController().signal, 1, { resolve }),
    provePeer: async () => false,
  });

  onTestFinished(listener.close);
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
  const input = egressInput(owner.signal, originPort);
  const provePeer = vi.fn(async () => true);
  const listener = await openHostEgressListener({ ...input, provePeer });

  onTestFinished(listener.close);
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
  const input = egressInput(owner.signal, 1, {}, 300);
  const listener = await openHostEgressListener({
    ...input,
    async provePeer() {
      proofStarted.resolve();
      return true;
    },
  });

  onTestFinished(listener.close);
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
    ...egressInput(owner.signal, 1, { resolve }),
    provePeer(_socket, _owner, signal) {
      proofStarted.resolve(signal);
      return proof.promise;
    },
  });

  onTestFinished(listener.close);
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
      ...egressInput(new AbortController().signal, 1, { resolve }),
      provePeer: async () => true,
    });

    onTestFinished(listener.close);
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
    ...egressInput(new AbortController().signal, originPort, {
      isCurrent: () => current,
    }),
    provePeer: async () => true,
  });

  onTestFinished(listener.close);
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

it("grants only IPv4 localhost in Seatbelt and keeps the Darwin route closed until its exact native scope is registered", async () => {
  const ownerSignal = new AbortController();
  const resolve = vi.fn(async () => ["127.0.0.1"]);
  const input = egressInput(ownerSignal.signal, 1, { resolve });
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

  onTestFinished(route.close);
  expect(route.seatbeltRule).toBe(
    `(allow network-outbound (remote tcp4 "localhost:${route.port}"))`,
  );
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
