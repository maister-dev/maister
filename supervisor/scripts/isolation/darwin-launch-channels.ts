import type { DarwinExecutableIdentity } from "../../src/darwin-executable-identity.ts";
import type {
  DarwinOwnedCommandEnvironment,
  DarwinOwnedFacadeEnvironment,
  DarwinOwnedProtectedEnvironment,
  DarwinOwnedScopeOwner,
  DarwinOwnedScopeRegistration,
  DarwinOwnedScopeService,
} from "../../src/darwin-owned-scope.ts";
import type {
  DarwinFixtureState,
  InstalledDarwinLaunchControl,
} from "./darwin-launch-control.ts";

import { execFile } from "node:child_process";
import { lstat, readFile, realpath } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

export type LaunchMode =
  | Readonly<{ kind: "developer" }>
  | Readonly<{
      kind: "installed";
      user: string;
      launchControl: InstalledDarwinLaunchControl;
    }>;

export type DarwinIsolationProbeInput = Readonly<{
  gatePath: string;
  fixtureRoot: string;
  workingDirectory: string;
  profilePath: string;
  executable: string;
  executableIdentity: DarwinExecutableIdentity;
  args?: readonly string[];
  env?: Readonly<Record<string, string>>;
  mode: LaunchMode;
  timeoutMs: number;
}>;

export type DarwinIsolationProbeResult = Readonly<{
  label: string;
  launchDomain: string;
  uid: number;
  gatePid: number | null;
  applied: true;
  retired: true;
  exitCode: number | null;
  stdout: string;
  stderr: string;
}>;

export type DarwinIsolationProbe = Readonly<{
  label: string;
  launchDomain: string;
  uid: number;
  gatePid: number | null;
  channelRoot: string;
  registration?: DarwinOwnedScopeRegistration;
  io: Socket;
  stop: () => void;
  loseControl: () => void;
  waitForOutput: (pattern: RegExp) => Promise<string>;
  waitForRetirement: (
    expectedExit?: 0 | 137,
  ) => Promise<DarwinIsolationProbeResult>;
  waitForKilledMonitorRetirement: (
    verifyAbsence: () => Promise<void>,
  ) => Promise<DarwinIsolationProbeResult>;
  dispose: () => Promise<void>;
}>;

export type DarwinOwnedProbe = Readonly<{
  owner: DarwinOwnedScopeOwner;
  signal: AbortSignal;
  gateIdentity: DarwinExecutableIdentity;
  profileSha256: string;
  protectedEnvironment?: DarwinOwnedProtectedEnvironment;
  facadeEnvironment?: DarwinOwnedFacadeEnvironment;
  gatePeerVerifier?: DarwinExecutableIdentity;
  commandEnvironment?: DarwinOwnedCommandEnvironment;
  commandScript?: string;
  scopeServices?: readonly DarwinOwnedScopeService[];
  onBootstrapAttempt?: () => void;
}>;

export type DarwinObservedTerminal = DarwinFixtureState &
  Readonly<{ workerExitCode?: number; workerSignal?: NodeJS.Signals }>;

export type Channel = Readonly<{
  server: Server;
  socket: () => Socket | undefined;
}>;

export const execute = promisify(execFile);
export const startBudgetMs = 2500;
export const retirementBudgetMs = 3500;
export const maxCaptureBytes = 262144;

export function assertExpectedRetirementExit(
  state: DarwinFixtureState,
  code: 0 | 137,
): void {
  if (state.exitCode !== code || state.signal)
    throw new Error(
      `Unconfirmed retirement: expected fixture status ${code}, observed ${state.signal ?? state.exitCode ?? "no terminal status"}`,
    );
}

export async function verifyLiveGateUid(
  pid: number,
  uid: number,
): Promise<boolean> {
  try {
    const { stdout } = await execute(
      "/bin/ps",
      ["-p", String(pid), "-o", "uid="],
      { timeout: 1000 },
    );

    if (!/^\s*[0-9]+\s*$/u.test(stdout) || Number(stdout.trim()) !== uid)
      throw new Error(
        "Launchd fixture gate UID differs from the expected workload UID",
      );

    return true;
  } catch (error) {
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      error.code === 1 &&
      "stderr" in error &&
      error.stderr === ""
    )
      return false;
    throw error;
  }
}

export async function waitUntil<T>(
  read: () => Promise<T | undefined>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  const deadline = performance.now() + timeoutMs;

  do {
    const value = await read();

    if (value !== undefined) return value;
    await sleep(20);
  } while (performance.now() < deadline);
  throw new Error(message);
}

export async function checkDirectory(
  path: string,
  uid: number,
): Promise<string> {
  const resolved = await realpath(path);
  const stat = await lstat(resolved);

  if (
    !stat.isDirectory() ||
    stat.uid !== uid ||
    (stat.mode & 0o777) !== 0o700
  ) {
    throw new Error(
      `Darwin fixture directory must be owned by UID ${uid} and have mode 0700: ${path}`,
    );
  }

  return resolved;
}

export async function listen(
  path: string,
  pauseOnConnect = false,
): Promise<Channel> {
  if (Buffer.byteLength(path) >= 104)
    throw new Error("Darwin fixture socket path is too long");
  let connection: Socket | undefined;
  const server = createServer({ pauseOnConnect }, (socket) => {
    socket.on("error", () => socket.destroy());
    if (connection) {
      socket.destroy();

      return;
    }
    connection = socket;
  });

  server.listen(path);
  await once(server, "listening");

  return { server, socket: () => connection };
}

/** launchd can connect during bootstrap. Consume the pinned first peer in either order. */
export async function acceptGateChannel(
  channel: Channel,
  signal: AbortSignal,
): Promise<Socket> {
  signal.throwIfAborted();
  if (!channel.socket()) await once(channel.server, "connection", { signal });
  signal.throwIfAborted();
  const socket = channel.socket();

  if (!socket || socket.destroyed)
    throw new Error("The Darwin gate channel closed during bootstrap");

  return socket;
}

export function capture(socket: Socket): () => string {
  const received: Buffer[] = [];
  let size = 0;

  socket.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > maxCaptureBytes) {
      socket.destroy();

      return;
    }
    received.push(chunk);
  });
  socket.resume();

  return () => {
    if (size > maxCaptureBytes)
      throw new Error("Darwin fixture exceeded its output bound");

    return Buffer.concat(received).toString("utf8");
  };
}

export async function readRetirementMarker(
  path: string,
  uid: number,
  maxSize: number,
): Promise<string | undefined> {
  const stat = await lstat(path);

  if (
    !stat.isFile() ||
    stat.uid !== uid ||
    stat.nlink !== 1 ||
    (stat.mode & 0o777) !== 0o600 ||
    stat.size > maxSize
  )
    throw new Error("Invalid Darwin fixture retirement witness metadata");
  if (stat.size === 0) return undefined;

  return readFile(path, "utf8");
}

export async function markerObserved(
  path: string,
  uid: number,
): Promise<true | undefined> {
  const marker = await readRetirementMarker(path, uid, 1);

  if (marker === undefined) return undefined;
  if (marker !== "C")
    throw new Error("Invalid Darwin fixture retirement witness");

  return true;
}

const DARWIN_SIGNAL_BY_NUMBER: Readonly<Record<number, NodeJS.Signals>> = {
  1: "SIGHUP",
  2: "SIGINT",
  3: "SIGQUIT",
  4: "SIGILL",
  5: "SIGTRAP",
  6: "SIGABRT",
  8: "SIGFPE",
  9: "SIGKILL",
  10: "SIGBUS",
  11: "SIGSEGV",
  12: "SIGSYS",
  13: "SIGPIPE",
  14: "SIGALRM",
  15: "SIGTERM",
  16: "SIGURG",
  17: "SIGSTOP",
  18: "SIGTSTP",
  19: "SIGCONT",
  20: "SIGCHLD",
  21: "SIGTTIN",
  22: "SIGTTOU",
  23: "SIGIO",
  24: "SIGXCPU",
  25: "SIGXFSZ",
  26: "SIGVTALRM",
  27: "SIGPROF",
  28: "SIGWINCH",
  29: "SIGINFO",
  30: "SIGUSR1",
  31: "SIGUSR2",
};

export async function observeCommandTerminal(
  path: string,
  uid: number,
  state: DarwinFixtureState,
): Promise<DarwinObservedTerminal> {
  const marker = await readRetirementMarker(path, uid, 16);

  if (marker === "C" && (state.exitCode === 137 || state.signal === "SIGKILL"))
    return state;
  const exitProof = /^CE(0|[1-9][0-9]{0,2})\n$/u.exec(marker ?? "");

  if (exitProof) {
    const workerExitCode = Number(exitProof[1]);

    // R2-14: CE125\n is emitted by the native monitor ONLY when the CLOEXEC
    // exec-error pipe reaches EOF (proving posix_spawn(SETEXEC) succeeded),
    // distinguishing a genuine CLI exit 125 from a gate refusal (bare "C").
    if (
      workerExitCode <= 255 &&
      workerExitCode === state.exitCode &&
      !state.signal
    )
      return { ...state, workerExitCode };
  }
  const signalProof = /^CS([1-9][0-9]{0,2})\n$/u.exec(marker ?? "");

  if (signalProof) {
    const workerSignalNumber = Number(signalProof[1]);
    const workerSignal = DARWIN_SIGNAL_BY_NUMBER[workerSignalNumber];

    if (
      workerSignal !== undefined &&
      !state.signal &&
      state.exitCode === 128 + workerSignalNumber
    )
      return { ...state, workerSignal };
  }

  throw new Error(
    "Darwin workspace command lacks a matching worker exit witness",
  );
}

export async function checkIdentity(mode: LaunchMode): Promise<number> {
  if (process.platform !== "darwin")
    throw new Error("Darwin isolation qualification requires macOS");
  const uid = process.geteuid?.();

  if (uid === undefined || uid === 0 || uid !== process.getuid?.()) {
    throw new Error(
      "Darwin isolation probe must run under the non-root workload identity",
    );
  }
  if (mode.kind === "installed") {
    if (mode.user !== "_maisterworkload")
      throw new Error("Expected the installed Darwin workload account");
    const { stdout } = await execute("/usr/bin/id", ["-u", mode.user], {
      timeout: 1000,
    });

    if (Number(stdout.trim()) !== uid)
      throw new Error("Probe UID differs from the installed workload account");
  }

  return uid;
}

export async function directoryStillPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}
