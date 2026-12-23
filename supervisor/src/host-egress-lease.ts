import type { IsolationIntent } from "../../runtime/execution-isolation";
import type {
  HostEgressCatalogue,
  PinnedEgressDestination,
} from "./host-egress-destination";

import { once } from "node:events";
import { Socket, isIP } from "node:net";
import { Writable } from "node:stream";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationIntent } from "../../runtime/execution-isolation";

import {
  matchesHostEgressPeer,
  resolveHostEgressDestination,
} from "./host-egress-destination";
import { SupervisorError } from "./types";

export type HostEgressOwner = Readonly<{
  executionId: string;
  intent: IsolationIntent;
}>;

export type HostEgressLeaseInput = Readonly<{
  owner: HostEgressOwner;
  /** The caller aborts on owner loss, assignment changes and host shutdown. */
  ownerSignal: AbortSignal;
  isCurrent: (owner: HostEgressOwner) => boolean;
  catalogue: HostEgressCatalogue;
  resolve: (host: string, signal: AbortSignal) => Promise<readonly string[]>;
}>;

type Attach = Readonly<{
  owner: HostEgressOwner;
  authority: string;
  client: Socket;
  /** Acknowledge the accepted client synchronously before forwarding bytes. */
  accept: () => undefined;
}>;

type DestinationCount = Readonly<{
  kind: PinnedEgressDestination["kind"];
  destinationId: string;
  count: number;
}>;
type DestinationObservation = Readonly<{
  confirmed: () => void;
  settle: () => void;
}>;

type LeaseFailure =
  | "owner_mismatch"
  | "owner_lost"
  | "expired"
  | "revoked"
  | "destination_refused"
  | "connection_unavailable"
  | "connection_limit"
  | "peer_mismatch";

class EgressLeaseError extends SupervisorError {
  constructor(failure: LeaseFailure) {
    super("PRECONDITION", "The protected egress connection is unavailable", {
      details: { reason: "isolation_unavailable", field: failure },
    });
  }
}

export type HostEgressLease = Readonly<{
  signal: AbortSignal;
  assertCurrent: () => void;
  connect: (input: Attach) => Promise<void>;
  revoke: () => void;
  counts: () => readonly DestinationCount[];
}>;

const maxConnections = 32;
const maxDestinations = 32;
const connectTimeoutMs = 5000;
const idleDeadlineCheckMs = 1000;
const executionIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;

function exactOwner(owner: HostEgressOwner): HostEgressOwner {
  try {
    const intent = parseIsolationIntent(owner.intent);

    if (
      executionIdPattern.test(owner.executionId) &&
      "commandId" in intent.owner
    )
      return Object.freeze({ executionId: owner.executionId, intent });
  } catch {
    throw new EgressLeaseError("owner_mismatch");
  }
  throw new EgressLeaseError("owner_mismatch");
}

async function waitForLookup<T>(
  pending: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  let reject: (reason: unknown) => void = () => {};
  const cancelled = new Promise<never>((_resolve, refuse) => {
    reject = refuse;
  });
  const abort = () => reject(signal.reason);

  signal.addEventListener("abort", abort, { once: true });
  try {
    if (signal.aborted) abort();

    return await Promise.race([pending, cancelled]);
  } finally {
    signal.removeEventListener("abort", abort);
  }
}

function ownerMatches(claimed: HostEgressOwner, retained: string): boolean {
  try {
    return canonicalCommandJson(claimed) === retained;
  } catch {
    return false;
  }
}

/** Own accepted client sockets for a single admitted execution. The caller owns ingress. */
export function createHostEgressLease(
  input: HostEgressLeaseInput,
): HostEgressLease {
  const owner = exactOwner(input.owner);
  const ownerKey = canonicalCommandJson(owner);
  const catalogue = structuredClone(input.catalogue);
  const { ownerSignal } = input;
  const now = Date.now();
  const duration = Math.min(
    Date.parse(owner.intent.expiresAt) - now,
    owner.intent.policy.limits.timeoutMs,
  );

  if (ownerSignal.aborted) throw new EgressLeaseError("owner_lost");
  if (!Number.isSafeInteger(duration) || duration < 1)
    throw new EgressLeaseError("expired");
  const wallDeadline = now + duration;
  const monotonicDeadline = performance.now() + duration;
  const controller = new AbortController();
  const active = new Map<Socket, () => void>();
  const destinations = new Map<
    string,
    {
      kind: DestinationCount["kind"];
      destinationId: string;
      count: number;
      pending: number;
    }
  >();
  let timer: NodeJS.Timeout | undefined;

  function ownerLost(): void {
    retire("owner_lost");
  }

  function retire(reason: "expired" | "revoked" | "owner_lost"): void {
    if (controller.signal.aborted) return;

    clearTimeout(timer);
    ownerSignal.removeEventListener("abort", ownerLost);
    controller.abort(new EgressLeaseError(reason));
    for (const close of active.values()) close();
  }

  function enforceDeadline(): void {
    if (Date.now() >= wallDeadline || performance.now() >= monotonicDeadline)
      retire("expired");
  }

  function scheduleIdleOwnerCheck(): void {
    const remaining = Math.min(
      wallDeadline - Date.now(),
      Math.ceil(monotonicDeadline - performance.now()),
    );

    timer = setTimeout(
      () => {
        try {
          assertCurrent();
        } catch {
          // assertCurrent retires the lease before reporting the refusal.
          return;
        }
        scheduleIdleOwnerCheck();
      },
      Math.max(1, Math.min(remaining, idleDeadlineCheckMs)),
    ).unref();
  }

  function assertCurrent(): void {
    enforceDeadline();
    if (ownerSignal.aborted) ownerLost();
    controller.signal.throwIfAborted();
    try {
      if (!input.isCurrent(owner)) ownerLost();
    } catch {
      ownerLost();
    }
    enforceDeadline();
    controller.signal.throwIfAborted();
  }

  function trackDestination(
    pinned: PinnedEgressDestination,
  ): DestinationObservation {
    const { kind, destinationId } = pinned;
    const key = kind + ":" + destinationId;
    let current = destinations.get(key);

    if (!current) {
      if (destinations.size >= maxDestinations)
        throw new EgressLeaseError("connection_limit");
      current = { kind, destinationId, count: 0, pending: 0 };
      destinations.set(key, current);
    }
    const observation = current;

    observation.pending++;

    return {
      confirmed() {
        observation.count++;
      },
      settle() {
        observation.pending--;
        if (observation.count === 0 && observation.pending === 0)
          destinations.delete(key);
      },
    };
  }

  async function connect(request: Attach): Promise<void> {
    const { client } = request;

    if (active.has(client) || client.destroyed)
      throw new EgressLeaseError("connection_unavailable");
    const peer = new AbortController();
    const signal = AbortSignal.any([
      controller.signal,
      peer.signal,
      AbortSignal.timeout(connectTimeoutMs),
    ]);
    let upstream: Socket | undefined;
    let observation: DestinationObservation | undefined;
    const forwarding = new Set<Writable>();
    const incomingSinks = new WeakMap<Socket, Writable>();
    const outgoingSinks = new WeakMap<Socket, Writable>();
    let startedForwarding = false;

    function close(): void {
      if (peer.signal.aborted) return;

      active.delete(client);
      peer.abort();
      client.destroy();
      upstream?.destroy();
      for (const sink of forwarding) sink.destroy();
    }

    function forward(source: Socket, destination: Socket): void {
      // Check on the write side, where queued chunks wait for backpressure.
      const sink = new Writable({
        write(chunk: Buffer, _encoding, done) {
          try {
            assertCurrent();
            peer.signal.throwIfAborted();
            destination.write(chunk, (error) => {
              done(
                error
                  ? new EgressLeaseError("connection_unavailable")
                  : undefined,
              );
            });
          } catch (error) {
            done(
              error instanceof EgressLeaseError
                ? error
                : new EgressLeaseError("connection_unavailable"),
            );
          }
        },
        final(done) {
          if (destination.destroyed || destination.writableEnded) {
            done();

            return;
          }
          destination.end(done);
        },
      });

      forwarding.add(sink);
      outgoingSinks.set(source, sink);
      incomingSinks.set(destination, sink);
      sink.on("error", close);
      sink.once("close", () => {
        forwarding.delete(sink);
        if (startedForwarding && forwarding.size === 0) close();
      });
      source.pipe(sink);
    }

    function observe(socket: Socket): void {
      socket.on("error", close);
      socket.once("close", (hadError: boolean) => {
        socket.off("error", close);
        const outgoing = outgoingSinks.get(socket);
        const incoming = incomingSinks.get(socket);

        if (
          hadError ||
          !socket.readableEnded ||
          !startedForwarding ||
          !outgoing ||
          !forwarding.has(outgoing)
        ) {
          close();

          return;
        }
        // Keep the outgoing sink alive to flush already-read bytes and end() the peer;
        // only stop any reverse sink that can no longer write to this closed socket.
        if (incoming && forwarding.has(incoming)) incoming.destroy();
      });
    }

    client.pause();
    observe(client);
    try {
      if (!ownerMatches(request.owner, ownerKey))
        throw new EgressLeaseError("owner_mismatch");
      assertCurrent();
      if (client.destroyed || !client.readable || !client.writable)
        throw new EgressLeaseError("connection_unavailable");
      if (active.size >= maxConnections)
        throw new EgressLeaseError("connection_limit");
      active.set(client, close);

      let pinned: PinnedEgressDestination;

      try {
        pinned = await waitForLookup(
          resolveHostEgressDestination({
            policy: owner.intent.policy,
            catalogue,
            authority: request.authority,
            resolve: (host) => {
              signal.throwIfAborted();

              return input.resolve(host, signal);
            },
          }),
          signal,
        );
      } catch {
        signal.throwIfAborted();
        throw new EgressLeaseError("destination_refused");
      }
      assertCurrent();
      signal.throwIfAborted();
      observation = trackDestination(pinned);
      const family = isIP(pinned.address);

      if (!family) throw new EgressLeaseError("peer_mismatch");
      upstream = new Socket({ allowHalfOpen: true });
      upstream.pause();
      observe(upstream);
      upstream.connect({
        host: pinned.address,
        port: pinned.port,
        family,
        autoSelectFamily: false,
      });
      await once(upstream, "connect", { signal });
      assertCurrent();
      signal.throwIfAborted();
      if (!matchesHostEgressPeer(pinned, upstream))
        throw new EgressLeaseError("peer_mismatch");
      if (client.destroyed || upstream.destroyed)
        throw new EgressLeaseError("connection_unavailable");
      request.accept();
      assertCurrent();
      signal.throwIfAborted();
      startedForwarding = true;
      forward(client, upstream);
      forward(upstream, client);
      observation.confirmed();
    } catch (error) {
      close();
      if (error instanceof EgressLeaseError) throw error;
      controller.signal.throwIfAborted();
      throw new EgressLeaseError("connection_unavailable");
    } finally {
      observation?.settle();
    }
  }

  ownerSignal.addEventListener("abort", ownerLost, { once: true });
  scheduleIdleOwnerCheck();

  return Object.freeze({
    signal: controller.signal,
    assertCurrent,
    connect,
    revoke: () => retire("revoked"),
    counts: () =>
      Array.from(destinations.values())
        .filter(({ count }) => count > 0)
        .map(({ kind, destinationId, count }) =>
          Object.freeze({ kind, destinationId, count }),
        ),
  });
}
