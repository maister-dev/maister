import type { Socket } from "node:net";

import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { promisify } from "node:util";

import {
  type DarwinExecutableIdentity,
  verifyExecutableIdentity,
} from "./darwin-executable-identity";
import { SupervisorError } from "./types";

const execute = promisify(execFile);
const proofBudgetMs = 1500;

export type DarwinPeerProof = (
  socket: Socket,
  signal: AbortSignal,
) => Promise<boolean>;

export type DarwinScopePeers = Readonly<{
  tcp: DarwinPeerProof;
  unix: DarwinPeerProof;
  unixMonitor: DarwinPeerProof;
  coalitionId: string;
}>;

type DarwinPeerBinding = Readonly<{
  verifier: DarwinExecutableIdentity;
  monitorPid: number;
  inspectMonitor: () => Promise<number | null>;
  signal: AbortSignal;
}>;

function unavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Cannot confirm the native workload scope",
    {
      details: { reason: "isolation_unavailable", field: "peer_identity" },
    },
  );
}

/** The caller supplies the verified package executable and the inspector of one registered launchd job. */
export async function bindDarwinScopePeers(
  input: DarwinPeerBinding,
): Promise<DarwinScopePeers> {
  return bindPeers(input, () =>
    AbortSignal.any([input.signal, AbortSignal.timeout(proofBudgetMs)]),
  );
}

async function bindPeers(
  input: DarwinPeerBinding,
  proofLifetime: () => AbortSignal,
): Promise<DarwinScopePeers> {
  const { verifier, monitorPid, inspectMonitor, signal } = input;
  // Registration runs behind the launch gate. Its owner revokes the service
  // on Stop or deadline expiry. Only subsequent requests get a per-peer budget.
  signal.throwIfAborted();
  if (
    process.platform !== "darwin" ||
    !Number.isSafeInteger(monitorPid) ||
    monitorPid <= 1 ||
    (await inspect(signal)) !== monitorPid
  )
    throw unavailable();
  const binary = await verifyExecutableIdentity(verifier.path, verifier);
  const { stdout } = await execute(binary, ["monitor", String(monitorPid)], {
    env: {},
    signal,
    killSignal: "SIGKILL",
    maxBuffer: 64,
  });
  const identity = /^([1-9][0-9]{0,9}) ([1-9][0-9]{0,19})\n$/u.exec(stdout);

  if (!identity || (await inspect(signal)) !== monitorPid) throw unavailable();
  signal.throwIfAborted();
  const [, generation, coalition] = identity;

  async function inspect(lifetime: AbortSignal): Promise<number | null> {
    lifetime.throwIfAborted();
    let cancel: () => void;
    const aborted = new Promise<never>((_, reject) => {
      cancel = () => reject(unavailable());
      lifetime.addEventListener("abort", cancel, { once: true });
    });

    try {
      return await Promise.race([inspectMonitor(), aborted]);
    } finally {
      lifetime.removeEventListener("abort", cancel!);
    }
  }

  const args = [String(monitorPid), generation!, coalition!];

  function proofFor(prefix: readonly string[]): DarwinPeerProof {
    return async (socket, request) => {
      const lifetime = AbortSignal.any([proofLifetime(), request]);

      if (
        lifetime.aborted ||
        socket.destroyed ||
        (await inspect(lifetime)) !== monitorPid
      )
        return false;
      await verifyExecutableIdentity(binary, verifier);
      lifetime.throwIfAborted();
      // Pass only the accepted stream. Never trust a PID or socket address from the client.
      const child = spawn(binary, [...prefix, ...args], {
        stdio: ["ignore", "ignore", "ignore", socket],
        env: {},
        signal: lifetime,
        killSignal: "SIGKILL",
      });
      const [code] = await once(child, "close");

      if (code === 1) return false;
      if (code !== 0) throw unavailable();

      return (
        (await inspect(lifetime)) === monitorPid &&
        !lifetime.aborted &&
        !socket.destroyed
      );
    };
  }

  return Object.freeze({
    tcp: proofFor([]),
    unix: proofFor(["unix"]),
    unixMonitor: proofFor(["unix-monitor"]),
    coalitionId: coalition!,
  });
}

/** Bind the exact native monitor to the private control, I/O and error channels. */
export async function bindDarwinPrivateGate(
  input: DarwinPeerBinding &
    Readonly<{
      channels: Readonly<{ control: Socket; io: Socket; errors: Socket }>;
    }>,
): Promise<Readonly<{ coalitionId: string; confirm: () => Promise<void> }>> {
  const { channels, signal } = input;
  const sockets = [channels.control, channels.io, channels.errors];

  if (new Set(sockets).size !== sockets.length) throw unavailable();
  // The private sockets belong to one pending launch.
  // All proofs share the gate deadline, including the final recheck.
  const peers = await bindPeers(input, () => signal);

  async function confirm(): Promise<void> {
    signal.throwIfAborted();
    const proofs = await Promise.all(
      sockets.map((socket) => peers.unixMonitor(socket, signal)),
    );

    if (proofs.some((proved) => !proved)) throw unavailable();
    signal.throwIfAborted();
  }

  await confirm();

  return Object.freeze({ coalitionId: peers.coalitionId, confirm });
}
