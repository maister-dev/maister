import type { FileHandle } from "node:fs/promises";
import type { Socket } from "node:net";

import { spawn } from "node:child_process";
import { once } from "node:events";
import { constants } from "node:fs";
import { open, readFile, realpath } from "node:fs/promises";
import { basename, join } from "node:path";

import { SupervisorError } from "./types";

type DirectoryIdentity = Readonly<{
  device: bigint | number;
  inode: bigint | number;
}>;

export type LinuxEgressScopeWitness = Readonly<{
  execution_id: string;
  boot_id: string;
  parent: DirectoryIdentity;
  scope: DirectoryIdentity;
}>;

export type LinuxPeerVerifier = Readonly<{
  path: string;
  device: bigint;
  inode: bigint;
  size: bigint;
  changeNs: bigint;
}>;

export type LinuxUnixPeerProof = (
  socket: Socket,
  signal: AbortSignal,
) => Promise<boolean>;

type LinuxScopePeerInput = Readonly<{
  /** Trusted predelegated cgroup owner. The workload cannot write its parent or migrate itself. */
  parentPath: string;
  witness: LinuxEgressScopeWitness;
  verifier: LinuxPeerVerifier;
  workloadUid: number;
  signal: AbortSignal;
}>;

const bootPath = "/proc/sys/kernel/random/boot_id";
const cgroupRoot = "/sys/fs/cgroup";
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u;
const proofBudgetMs = 1500;
const fileFlags =
  constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
const directoryFlags = fileFlags | constants.O_DIRECTORY;

function unavailable(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "Cannot confirm the Linux workload peer",
    {
      details: { reason: "isolation_unavailable", field: "peer_identity" },
    },
  );
}

function safeId(value: number | bigint): bigint {
  if (typeof value === "bigint" && value >= 0n) return value;
  if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
    return BigInt(value);

  throw unavailable();
}

async function matchesDirectory(
  file: FileHandle,
  expected: DirectoryIdentity,
): Promise<boolean> {
  const identity = await file.stat({ bigint: true });

  return (
    identity.isDirectory() &&
    identity.dev === safeId(expected.device) &&
    identity.ino === safeId(expected.inode)
  );
}

async function executableIdentity(
  file: FileHandle,
  path: string,
): Promise<LinuxPeerVerifier> {
  const stat = await file.stat({ bigint: true });

  if (!stat.isFile() || (stat.mode & 0o111n) === 0n) throw unavailable();

  return {
    path,
    device: stat.dev,
    inode: stat.ino,
    size: stat.size,
    changeNs: stat.ctimeNs,
  };
}

/** Capture an executable from the verified release or an immutable developer fixture. */
export async function captureLinuxPeerVerifier(
  path: string,
): Promise<LinuxPeerVerifier> {
  if (process.platform !== "linux" || (await realpath(path)) !== path)
    throw unavailable();
  const file = await open(path, fileFlags);

  try {
    return await executableIdentity(file, path);
  } finally {
    await file.close();
  }
}

export function bindLinuxUnixScopePeer(
  input: LinuxScopePeerInput,
): LinuxUnixPeerProof {
  const { parentPath, workloadUid, signal } = input;
  const witness = structuredClone(input.witness);
  const verifier = { ...input.verifier };

  if (
    process.platform !== "linux" ||
    !parentPath.startsWith(cgroupRoot + "/") ||
    basename(parentPath) !== "workloads" ||
    !uuid.test(witness.execution_id) ||
    !uuid.test(witness.boot_id) ||
    !Number.isInteger(workloadUid) ||
    workloadUid < 1 ||
    workloadUid >= 0xffffffff ||
    signal.aborted ||
    safeId(witness.parent.device) !== safeId(witness.scope.device) ||
    safeId(witness.parent.inode) === safeId(witness.scope.inode)
  )
    throw unavailable();

  return async (socket, request) => {
    const lifetime = AbortSignal.any([
      signal,
      request,
      AbortSignal.timeout(proofBudgetMs),
    ]);
    const handles: FileHandle[] = [];

    try {
      if (
        lifetime.aborted ||
        socket.destroyed ||
        (await readFile(bootPath, "ascii")).trim() !== witness.boot_id ||
        (await realpath(parentPath)) !== parentPath
      )
        return false;
      const parent = await open(parentPath, directoryFlags);
      handles.push(parent);
      if (!(await matchesDirectory(parent, witness.parent))) return false;

      // Resolve the execution leaf relative to the already-open, verified parent.
      const scope = await open(
        join("/proc/self/fd", String(parent.fd), witness.execution_id),
        directoryFlags,
      );
      handles.push(scope);
      if (!(await matchesDirectory(scope, witness.scope))) return false;

      const helper = await open(verifier.path, fileFlags);
      handles.push(helper);
      const actual = await executableIdentity(helper, verifier.path);
      if (
        actual.device !== verifier.device ||
        actual.inode !== verifier.inode ||
        actual.size !== verifier.size ||
        actual.changeNs !== verifier.changeNs
      )
        return false;
      lifetime.throwIfAborted();

      // The verified ELF, accepted socket and exact cgroup are passed by descriptor.
      const child = spawn("/proc/self/fd/5", [String(workloadUid)], {
        stdio: ["ignore", "ignore", "ignore", socket, scope.fd, helper.fd],
        env: {},
        signal: lifetime,
        killSignal: "SIGKILL",
      });
      const [code] = await once(child, "close");

      return code === 0 && !lifetime.aborted && !socket.destroyed;
    } catch {
      return false;
    } finally {
      // The child has either finished or retained its independent descriptor copies.
      await Promise.all(handles.map((handle) => handle.close()));
    }
  };
}
