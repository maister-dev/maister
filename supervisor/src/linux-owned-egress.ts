import type { HostEgressLeaseInput } from "./host-egress-lease";
import type { HostUnixEgressListener } from "./host-egress-listener";
import type {
  LinuxEgressScopeWitness,
  LinuxPeerVerifier,
} from "./linux-egress-peer";

import { lstat, realpath } from "node:fs/promises";
import { join } from "node:path";

import { parseIsolationIntent } from "../../runtime/execution-isolation";
import { openHostUnixEgressListener } from "./host-egress-listener";
import { bindLinuxUnixScopePeer } from "./linux-egress-peer";
import { SupervisorError } from "./types";

type LinuxOwnedEgressInput = HostEgressLeaseInput &
  Readonly<{
    scope: LinuxEgressScopeWitness;
    cgroupParent: string;
    socketDirectory: string;
    verifier: LinuxPeerVerifier;
    workloadUid: number;
  }>;

function unavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Cannot bind protected Linux egress",
    {
      details: { reason: "isolation_unavailable", field: "egress_owner" },
    },
  );
}

/** Compose only a private connection listener for the admitted execution and Linux cgroup. */
export async function openLinuxOwnedEgress(
  input: LinuxOwnedEgressInput,
): Promise<HostUnixEgressListener> {
  const intent = parseIsolationIntent(input.owner.intent);
  const scope = structuredClone(input.scope);
  const directory = await lstat(input.socketDirectory);

  if (
    process.platform !== "linux" ||
    intent.policy.network === "none" ||
    intent.owner.kind !== "acp_session" ||
    input.owner.executionId !== scope.execution_id ||
    (await realpath(input.socketDirectory)) !== input.socketDirectory ||
    !directory.isDirectory() ||
    (directory.mode & 0o077) !== 0 ||
    directory.uid !== process.getuid?.()
  )
    throw unavailable();

  const prove = bindLinuxUnixScopePeer({
    parentPath: input.cgroupParent,
    witness: scope,
    verifier: input.verifier,
    workloadUid: input.workloadUid,
    signal: input.ownerSignal,
  });

  return openHostUnixEgressListener(
    {
      ...input,
      owner: { executionId: scope.execution_id, intent },
      provePeer: (socket, _owner, signal) => prove(socket, signal),
    },
    join(input.socketDirectory, "egress.sock"),
  );
}
