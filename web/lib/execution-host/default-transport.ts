import type { ExecutionHostTransport } from "./contracts";
import type { SelectedExecutionEndpoint } from "./selected-endpoint";
import type { ExecutionHost } from "@/lib/db/schema";
import type { Db } from "./db";

import { createLocalDirectTransport } from "./transports/local-direct";
import { configuredAdditionalExecutionEndpoints, configuredExecutionEndpointForHost } from "./selected-endpoint";
import { getHostById } from "./hosts";
import { getAssignmentById } from "./assignment-queries";

import { configuredEventStreamLagAgeMs } from "@/lib/instance-config";
import { MaisterError } from "@/lib/errors";
import { applicationLifecycle } from "@/lib/server-lifecycle";

// The transport every implicit resolution uses when a caller injects none
// (registrar, client factory, recovery). Tests that exercise production paths
// without an injection seam (state transitions, routes, event consumers) point
// it at a fake host for the process; production never sets it.
// Stored directly on globalThis without a module-level const/let binding so
// transitive ESM cycles reaching `defaultTransport()` during evaluation never
// hit TDZ.
type GlobalDefaultTransport = typeof globalThis & {
  __maisterDefaultTransportOverride?: ExecutionHostTransport | null;
};

export function defaultTransport(): ExecutionHostTransport {
  return (
    (globalThis as GlobalDefaultTransport).__maisterDefaultTransportOverride ??
    createLocalDirectTransport({ lagAgeMs: configuredEventStreamLagAgeMs() })
  );
}

export function pinnedExecutionHostTransport(endpoint: SelectedExecutionEndpoint): ExecutionHostTransport {
  return createLocalDirectTransport({ endpoint, lagAgeMs: configuredEventStreamLagAgeMs() });
}

/** Legacy and default assignments use the existing adapter, peers use their own origin. */
export function transportForExecutionHost(
  host: Pick<ExecutionHost, "id" | "hostKey" | "transport">,
  defaultHostTransport: ExecutionHostTransport = defaultTransport(),
): ExecutionHostTransport {
  if (host.transport.kind === "outbound") {
    const create = applicationLifecycle()?.outboundExecutionHostTransport;
    if (create) return create(host.id);
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The outbound supervisor has no active delivery transport", {
      details: { reason: "host_channel_unavailable", hostKey: host.hostKey },
    });
  }
  if (host.transport.role !== "secondary") return defaultHostTransport;
  const peer = configuredAdditionalExecutionEndpoints().find((endpoint) => endpoint.hostKey === host.hostKey);
  if (!peer)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The assigned supervisor no longer has a configured endpoint", {
      details: { reason: "host_identity_mismatch", hostKey: host.hostKey },
    });
  return pinnedExecutionHostTransport(peer);
}

export async function transportForSelectedHostId(db: Db, hostId: string): Promise<ExecutionHostTransport> {
  const host = await getHostById(db, hostId);
  if (!host || host.retiredAt ||
    (host.transport.kind === "local_direct" && !configuredExecutionEndpointForHost(host.hostKey)))
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The selected supervisor no longer has its registered endpoint", {
      details: { reason: "host_identity_mismatch", hostId },
    });
  return transportForExecutionHost(host);
}

export async function readAssignedHostCommandReceipt(
  db: Db,
  assignmentId: string,
  commandId: string,
  defaultHostTransport: ExecutionHostTransport,
) {
  const assignment = await getAssignmentById(db, assignmentId);
  const host = assignment && await getHostById(db, assignment.executionHostId);
  if (!host)
    throw new MaisterError("EXECUTOR_UNAVAILABLE", "The original command assignment has no recorded supervisor", {
      details: { reason: "host_missing", assignmentId },
    });

  return transportForExecutionHost(host, defaultHostTransport).getCommandReceipt(commandId);
}

export function setDefaultTransportForTests(
  transport: ExecutionHostTransport | null,
): void {
  (globalThis as GlobalDefaultTransport).__maisterDefaultTransportOverride = transport;
}
