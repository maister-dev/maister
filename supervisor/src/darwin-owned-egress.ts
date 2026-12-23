import type { DarwinExecutableIdentity } from "./darwin-executable-identity";
import type { DarwinOwnedScopeService } from "./darwin-owned-scope";
import type { DarwinScopePeers } from "./darwin-peer-proof";
import type { HostEgressLeaseInput } from "./host-egress-lease";
import type { HostEgressListener } from "./host-egress-listener";
import type { IsolationReservation } from "./isolation-store";

import { canonicalCommandJson } from "../../runtime/command-json";
import { parseIsolationIntent } from "../../runtime/execution-isolation";

import { bindDarwinScopePeers } from "./darwin-peer-proof";
import { openHostEgressListener } from "./host-egress-listener";
import { SupervisorError } from "./types";

export type DarwinOwnedEgress = HostEgressListener &
  DarwinOwnedScopeService &
  Readonly<{ seatbeltRule: string }>;

type DarwinOwnedEgressInput = HostEgressLeaseInput &
  Readonly<{
    reservation: IsolationReservation;
    verifier: DarwinExecutableIdentity;
  }>;

function unavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Cannot bind protected Darwin egress",
    {
      details: { reason: "isolation_unavailable", field: "egress_owner" },
    },
  );
}

/** Conditional host composition. No route is usable until its registered native job is proved. */
export async function openDarwinOwnedEgress(
  input: DarwinOwnedEgressInput,
): Promise<DarwinOwnedEgress> {
  const intent = parseIsolationIntent(input.owner.intent);
  const reservation = structuredClone(input.reservation);
  const verifier = Object.freeze({ ...input.verifier });
  const admitted = reservation.owner;
  const claimed = intent.owner;

  if (
    intent.policy.network === "none" ||
    claimed.kind !== "acp_session" ||
    admitted.kind !== "acp_session" ||
    !("commandId" in admitted) ||
    admitted.commandId !== claimed.commandId ||
    admitted.runId !== claimed.runId ||
    admitted.assignmentId !== claimed.assignmentId ||
    admitted.epoch !== claimed.assignmentEpoch ||
    (admitted.slot ?? "default") !== claimed.slot ||
    input.owner.executionId !== reservation.executionId ||
    reservation.driver !== "darwin_seatbelt" ||
    reservation.capabilityDigest !== intent.target.capabilityDigest ||
    reservation.policyDigest !== intent.policyDigest ||
    reservation.authorityDigest !== intent.authorityDigest ||
    !reservation.workspace ||
    reservation.workspace.handle !== intent.target.workspace?.id ||
    reservation.workspace.generation !== intent.target.workspace.generation
  )
    throw unavailable();
  const exactReservation = canonicalCommandJson(reservation);
  const owner = Object.freeze({
    executionId: reservation.executionId,
    intent,
  });
  const lifetime = new AbortController();
  let peers: DarwinScopePeers | undefined;
  let bindingStarted = false;

  const listener = await openHostEgressListener({
    ...input,
    owner,
    ownerSignal: AbortSignal.any([input.ownerSignal, lifetime.signal]),
    async provePeer(socket, _owner, signal) {
      return peers ? peers.tcp(socket, signal) : false;
    },
  });

  return Object.freeze({
    ...listener,
    seatbeltRule: `(allow network-outbound (remote tcp4 "localhost:${listener.port}"))`,
    async bindScope(scope, inspectMonitor, target) {
      if (bindingStarted) {
        lifetime.abort();
        throw unavailable();
      }
      bindingStarted = true;
      const { registration } = scope;
      const witness = registration.witness;

      try {
        listener.signal.throwIfAborted();
        if (!input.isCurrent(owner)) throw unavailable();
        if (
          canonicalCommandJson(scope.reservation) !== exactReservation ||
          registration.executionId !== reservation.executionId ||
          registration.capabilityDigest !== reservation.capabilityDigest ||
          registration.policyDigest !== reservation.policyDigest ||
          registration.requestDigest !== reservation.requestDigest ||
          witness.driver !== "darwin_seatbelt" ||
          target.hostKey !== intent.target.hostKey ||
          target.storeId !== intent.target.storeId ||
          target.bootId !== intent.target.bootId
        )
          throw unavailable();
        const current = await bindDarwinScopePeers({
          verifier,
          monitorPid: witness.monitorPid,
          inspectMonitor,
          signal: listener.signal,
        });

        listener.signal.throwIfAborted();
        if (!input.isCurrent(owner)) throw unavailable();
        if (current.coalitionId !== witness.scopeKey) throw unavailable();
        peers = current;
      } catch {
        lifetime.abort();
        throw unavailable();
      }
    },
    revoke() {
      lifetime.abort();
    },
  } satisfies DarwinOwnedEgress);
}
