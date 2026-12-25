import type { Socket } from "node:net";
import type {
  HostEgressLeaseInput,
  HostEgressOwner,
} from "../../host-egress-lease";

import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:net";

import { onTestFinished } from "vitest";

import { parseIsolationIntent } from "../../../../runtime/execution-isolation";
import { resolveIsolationPolicy } from "../../../../runtime/isolation-access-policy";

export const approvedAuthority = "approved.lease.example:443";

export function deferred<T>(): Readonly<{
  promise: Promise<T>;
  resolve: (value: T) => void;
}> {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });

  return { promise, resolve };
}

export async function listenLocal(accept: (socket: Socket) => void): Promise<number> {
  const sockets = new Set<Socket>();
  const server = createServer({ pauseOnConnect: true }, (socket) => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    accept(socket);
  });

  onTestFinished(async () => {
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

export function egressInput(
  ownerSignal: AbortSignal,
  port: number,
  overrides: Partial<Pick<HostEgressLeaseInput, "resolve" | "isCurrent">> = {},
  expiresInMs = 10_000,
): HostEgressLeaseInput {
  const grants = { destinationIds: ["approved"], serviceIds: ["model"] };
  const decision = resolveIsolationPolicy({
    platform: {
      required: true,
      workspace: "worktree",
      network: "allowlist",
      ...grants,
    },
    restrictions: [],
    assignedGrants: grants,
    demand: {
      required: true,
      workspace: "worktree",
      network: "allowlist",
      requiredGrants: grants,
    },
  });

  if (!decision.allowed)
    throw new Error("Expected the assigned egress grants to be available");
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
      policy: decision.policy,
      policyDigest: decision.policyDigest,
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
  };
}
