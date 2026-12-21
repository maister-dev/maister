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
import { createHostEgressLease } from "../host-egress-lease";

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

async function clientPair(): Promise<
  Readonly<{ client: Socket; accepted: Socket }>
> {
  const { promise, resolve } = deferred<Socket>();
  const port = await listenLocal(resolve);
  const client = createConnection({ host: "127.0.0.1", port });

  cleanup.push(async () => {
    client.destroy();
  });
  await once(client, "connect");

  return { client, accepted: await promise };
}

function ownedLease(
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
  const lease = createHostEgressLease({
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
  });

  cleanup.push(async () => {
    lease.revoke();
  });

  return { lease, owner, authority };
}

async function closed(socket: Socket): Promise<void> {
  if (socket.closed) return;
  await new Promise<void>((resolve, reject) => {
    const deadline = setTimeout(
      () => complete(new Error("Local socket did not close")),
      2000,
    );

    function complete(error?: Error): void {
      clearTimeout(deadline);
      socket.off("close", onClose);
      socket.off("error", onError);
      if (error) reject(error);
      else resolve();
    }

    function onClose(): void {
      complete();
    }

    function onError(error: NodeJS.ErrnoException): void {
      // A host may reset a socket when revoking buffered, unread client bytes.
      if (error.code !== "ECONNRESET") complete(error);
    }

    socket.once("close", onClose);
    socket.on("error", onError);
  });
}

function refused(field: string): {
  code: string;
  details: { reason: string; field: string };
} {
  return {
    code: "PRECONDITION",
    details: { reason: "isolation_unavailable", field },
  };
}

it("IT-ISO-07 stops an established approved loopback route when its owner leaves", async () => {
  const backend = deferred<Socket>();
  const port = await listenLocal((connection) => {
    backend.resolve(connection);
    connection.pipe(connection);
  });
  const { client, accepted } = await clientPair();
  const ownerSignal = new AbortController();
  const { lease, owner, authority } = ownedLease(ownerSignal.signal, port);
  let acknowledgements = 0;

  await lease.connect({
    owner,
    authority,
    client: accepted,
    accept() {
      expect(lease.counts()).toEqual([]);
      acknowledgements++;
    },
  });
  const reply = once(client, "data", { signal: AbortSignal.timeout(1000) });

  client.write("fixture stream");
  expect(String((await reply)[0])).toBe("fixture stream");
  expect(acknowledgements).toBe(1);
  expect(lease.counts()).toEqual([
    { kind: "service", destinationId: "model", count: 1 },
  ]);
  const streamsClosed = Promise.all([
    closed(client),
    closed(await backend.promise),
  ]);

  ownerSignal.abort("arbitrary owner reason");
  await streamsClosed;
  expect(accepted.destroyed).toBe(true);
  expect(lease.signal.reason).toMatchObject(refused("owner_lost"));
});

it("IT-ISO-07 refuses mismatched execution, command, assignment and host evidence before lookup", async () => {
  let lookups = 0;
  const { lease, owner } = ownedLease(new AbortController().signal, 8443, {
    async resolve() {
      lookups++;
      throw new Error("unexpected DNS");
    },
  });
  const { intent } = owner;
  const accepted = intent.owner;

  if (accepted.kind !== "acp_session") throw new Error("Expected an ACP owner");
  const claims: HostEgressOwner[] = [
    { ...owner, executionId: randomUUID() },
    {
      ...owner,
      intent: { ...intent, owner: { ...accepted, commandId: randomUUID() } },
    },
    {
      ...owner,
      intent: { ...intent, owner: { ...accepted, assignmentId: randomUUID() } },
    },
    {
      ...owner,
      intent: { ...intent, owner: { ...accepted, assignmentEpoch: 2 } },
    },
    {
      ...owner,
      intent: {
        ...intent,
        target: { ...intent.target, hostKey: "eh_" + "e".repeat(32) },
      },
    },
    {
      ...owner,
      intent: {
        ...intent,
        target: { ...intent.target, storeId: randomUUID() },
      },
    },
    {
      ...owner,
      intent: { ...intent, target: { ...intent.target, bootId: randomUUID() } },
    },
    { ...owner, intent: { ...intent, policyDigest: "f".repeat(64) } },
    {
      ...owner,
      intent: {
        ...intent,
        expiresAt: new Date(Date.parse(intent.expiresAt) + 1).toISOString(),
      },
    },
  ];

  for (const claim of claims) {
    const { accepted: client } = await clientPair();

    await expect(
      lease.connect({
        owner: claim,
        authority: approvedAuthority,
        client,
        accept() {
          throw new Error("unexpected acknowledgement");
        },
      }),
    ).rejects.toMatchObject(refused("owner_mismatch"));
    expect(client.destroyed).toBe(true);
  }
  expect(lookups).toBe(0);
  expect(lease.counts()).toEqual([]);
});

it("IT-ISO-07 cancels a pending lookup on revocation and discards its late answer", async () => {
  const started = deferred<AbortSignal>();
  const answer = deferred<readonly string[]>();
  const { lease, owner } = ownedLease(new AbortController().signal, 8443, {
    resolve(host, signal) {
      expect(host).toBe("approved.lease.example");
      started.resolve(signal);

      return answer.promise;
    },
  });
  const { client, accepted } = await clientPair();
  let acknowledgements = 0;
  const route = lease.connect({
    owner,
    authority: approvedAuthority,
    client: accepted,
    accept() {
      acknowledgements++;
    },
  });
  const rejection = expect(route).rejects.toMatchObject(refused("revoked"));
  const lookupSignal = await Promise.race([
    started.promise,
    route.then(() => {
      throw new Error("Route opened without its pending lookup");
    }),
  ]);
  const finished = closed(client);

  lease.revoke();
  await rejection;
  await finished;
  expect(lookupSignal.aborted).toBe(true);
  answer.resolve(["127.0.0.1"]);
  await answer.promise;
  expect(acknowledgements).toBe(0);
  expect(lease.counts()).toEqual([]);
});

it("IT-ISO-07 rechecks owner after the real dial and forwards no bytes when ownership is lost", async () => {
  const backend = deferred<Socket>();
  let upstreamBytes = 0;
  const port = await listenLocal((connection) => {
    connection.on("data", (bytes: Buffer) => {
      upstreamBytes += bytes.length;
    });
    connection.resume();
    backend.resolve(connection);
  });
  const { client, accepted } = await clientPair();
  let rechecks = 0;
  const { lease, owner, authority } = ownedLease(
    new AbortController().signal,
    port,
    {
      isCurrent: () => ++rechecks < 3,
    },
  );
  let acknowledgements = 0;
  const clientClosed = closed(client);

  client.write("do not forward fixture bytes");
  await expect(
    lease.connect({
      owner,
      authority,
      client: accepted,
      accept() {
        acknowledgements++;
      },
    }),
  ).rejects.toMatchObject(refused("owner_lost"));
  const connection = await backend.promise;

  await clientClosed;
  if (!connection.destroyed) await closed(connection);
  expect(upstreamBytes).toBe(0);
  expect(acknowledgements).toBe(0);
  expect(lease.counts()).toEqual([]);
});

it("IT-ISO-07 closes both ends of a live connection at the admitted deadline", async () => {
  const backend = deferred<Socket>();
  const port = await listenLocal((connection) => {
    backend.resolve(connection);
    connection.resume();
  });
  const { client, accepted } = await clientPair();
  const { lease, owner, authority } = ownedLease(
    new AbortController().signal,
    port,
    {},
    1000,
  );

  await lease.connect({ owner, authority, client: accepted, accept() {} });
  await Promise.all([closed(client), closed(await backend.promise)]);
  expect(lease.signal.reason).toMatchObject(refused("expired"));
  expect(lease.counts()).toEqual([
    { kind: "service", destinationId: "model", count: 1 },
  ]);
});

it.each(["client", "upstream"] as const)(
  "IT-ISO-07 refuses %s bytes after wall expiry while the relative timer is pending",
  async (sender) => {
    const acceptedUpstream = deferred<Socket>();
    const port = await listenLocal(acceptedUpstream.resolve);
    const { client, accepted } = await clientPair();
    const { lease, owner, authority } = ownedLease(
      new AbortController().signal,
      port,
    );

    await lease.connect({ owner, authority, client: accepted, accept() {} });
    const upstream = await acceptedUpstream.promise;
    const source = sender === "client" ? client : upstream;
    const target = sender === "client" ? upstream : client;
    const forwarded = once(target, "data", {
      signal: AbortSignal.timeout(2000),
    }).then(() => "forwarded");
    const disconnected = Promise.all([closed(client), closed(upstream)]).then(
      () => "disconnected",
    );
    const wall = vi
      .spyOn(Date, "now")
      .mockReturnValue(Date.parse(owner.intent.expiresAt) + 1);

    try {
      source.resume();
      target.resume();
      source.write("expired fixture bytes");
      expect(await Promise.race([forwarded, disconnected])).toBe(
        "disconnected",
      );
      expect(lease.signal.reason).toMatchObject(refused("expired"));
    } finally {
      wall.mockRestore();
    }
  },
);

it("IT-ISO-07 retires an idle connection after wall expiry without waiting for its original timer", async () => {
  const backend = deferred<Socket>();
  const port = await listenLocal(backend.resolve);
  const { client, accepted } = await clientPair();
  const { lease, owner, authority } = ownedLease(
    new AbortController().signal,
    port,
  );

  await lease.connect({ owner, authority, client: accepted, accept() {} });
  const idle = await backend.promise;
  const finished = Promise.all([closed(client), closed(idle)]);
  const wall = vi
    .spyOn(Date, "now")
    .mockReturnValue(Date.parse(owner.intent.expiresAt) + 1);

  try {
    idle.resume();
    await finished;
    expect(lease.signal.reason).toMatchObject(refused("expired"));
  } finally {
    wall.mockRestore();
  }
});
