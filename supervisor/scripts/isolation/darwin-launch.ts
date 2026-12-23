import type { HostState } from "../../src/host-state.ts";
import type {
  DarwinOwnedSessionRetirement,
  DarwinOwnedSessionTransport,
} from "../../src/session-process-transport.ts";

import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  lstat,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";

import {
  assertDarwinOwnedScopeOwner,
  assertDarwinOwnedCommandEnvironment,
  type DarwinOwnedCommandEnvironment,
  assertDarwinOwnedProtectedEnvironment,
  authorizeDarwinOwnedScope,
  createDarwinOwnedScopeDeadline,
  type DarwinOwnedFacadeEnvironment,
  type DarwinOwnedProtectedEnvironment,
  type DarwinOwnedScopeOwner,
  type DarwinOwnedScopeRegistration,
  type DarwinOwnedScopeService,
  type DarwinVerifiedScopeRetirement,
} from "../../src/darwin-owned-scope.ts";
import {
  type DarwinExecutableIdentity,
  verifyExecutableIdentity,
} from "../../src/darwin-executable-identity.ts";
import { bindDarwinPrivateGate } from "../../src/darwin-peer-proof.ts";
import { verifyDarwinMcpShim } from "../../src/darwin-owned-mcp.ts";
import {
  type WorkspaceFileRoot,
  verifyWorkspaceFileRoot,
} from "../../src/workspace-file-root.ts";
import {
  collectHomebrewReadGrants,
  prepareSeatbeltProfile,
} from "../../src/seatbelt-profile.ts";
import { validateProtectedCodexEnvironment } from "../../src/workspace-adapter-environment.ts";

import {
  createDeveloperDarwinLaunchControl,
  type DarwinFixtureState,
  type InstalledDarwinLaunchControl,
} from "./darwin-launch-control.ts";
import {
  assertOriginalDeveloperDarwinOwnedRecovery,
  darwinOwnedRecoveryAddress,
  type DurableRecovery,
  inspectOriginalDarwinDeveloperService,
  readDarwinCompanionRecovery,
  readDurableDarwinOwnedRecovery,
  retainDeveloperDarwinOwnedRecovery,
} from "./darwin-owned-recovery.ts";

export {
  captureDarwinExecutableIdentity,
  type DarwinExecutableIdentity,
} from "../../src/darwin-executable-identity.ts";
export type {
  DarwinFixtureJob,
  DarwinFixtureState,
  InstalledDarwinLaunchControl,
} from "./darwin-launch-control.ts";
export type { DarwinOwnedSessionTransport } from "../../src/session-process-transport.ts";

type LaunchMode =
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

const execute = promisify(execFile);
const startBudgetMs = 2500;
const retirementBudgetMs = 3500;
const maxCaptureBytes = 262144;

function assertExpectedRetirementExit(
  state: DarwinFixtureState,
  code: 0 | 137,
): void {
  if (state.exitCode !== code || state.signal)
    throw new Error(
      `Unconfirmed retirement: expected fixture status ${code}, observed ${state.signal ?? state.exitCode ?? "no terminal status"}`,
    );
}

async function verifyLiveGateUid(pid: number, uid: number): Promise<boolean> {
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

async function waitUntil<T>(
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

async function checkDirectory(path: string, uid: number): Promise<string> {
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

type Channel = Readonly<{
  server: Server;
  socket: () => Socket | undefined;
}>;

async function listen(path: string, pauseOnConnect = false): Promise<Channel> {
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

function capture(socket: Socket): () => string {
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

async function readRetirementMarker(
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

async function markerObserved(
  path: string,
  uid: number,
): Promise<true | undefined> {
  const marker = await readRetirementMarker(path, uid, 1);

  if (marker === undefined) return undefined;
  if (marker !== "C")
    throw new Error("Invalid Darwin fixture retirement witness");

  return true;
}

type DarwinObservedTerminal = DarwinFixtureState &
  Readonly<{ workerExitCode?: number }>;

async function observeCommandTerminal(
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

    if (
      workerExitCode <= 255 &&
      workerExitCode !== 125 &&
      workerExitCode === state.exitCode &&
      !state.signal
    )
      return { ...state, workerExitCode };
  }
  const signalProof = /^CS([1-9][0-9]{0,2})\n$/u.exec(marker ?? "");

  if (signalProof) {
    const workerSignal = Number(signalProof[1]);

    if (
      workerSignal >= 1 &&
      workerSignal <= 127 &&
      !state.signal &&
      state.exitCode === 128 + workerSignal
    )
      return { ...state, workerExitCode: 128 + workerSignal };
  }

  throw new Error(
    "Darwin workspace command lacks a matching worker exit witness",
  );
}

async function checkIdentity(mode: LaunchMode): Promise<number> {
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

export async function startDarwinIsolationProbe(
  input: DarwinIsolationProbeInput,
): Promise<DarwinIsolationProbe> {
  return startProbe(input);
}

type DarwinOwnedProbe = Readonly<{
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
}>;

function assertOwnedDeveloperProbe(
  input: Omit<DarwinIsolationProbeInput, "env"> & DarwinOwnedProbe,
): void {
  if (input.commandEnvironment) {
    if (input.facadeEnvironment || input.protectedEnvironment)
      throw new Error(
        "A Darwin command cannot use session or façade authority",
      );
    assertDarwinOwnedCommandEnvironment(input.owner, input.commandEnvironment);
    if (
      !input.commandEnvironment.setupDirectory &&
      (!input.commandScript ||
        input.args?.length !== 3 ||
        input.args[0] !== "--noprofile" ||
        input.args[1] !== "--norc" ||
        input.args[2] !== input.commandScript)
    )
      throw new Error(
        "Darwin workspace command must execute via a private script file",
      );
  } else {
    assertDarwinOwnedScopeOwner(input.owner);
  }
  if (input.mode.kind !== "developer" || "env" in input)
    throw new Error(
      "The owned Darwin probe is limited to an offline developer fixture",
    );
  if (!input.gatePeerVerifier)
    throw new Error(
      "The owned Darwin scope requires a private gate peer verifier",
    );
  if (input.facadeEnvironment && input.protectedEnvironment)
    throw new Error("A native scope may run only one protected workload");
  if (input.protectedEnvironment) {
    const { mcp, launch } = input.protectedEnvironment;
    assertDarwinOwnedProtectedEnvironment(input.owner, input.protectedEnvironment);
    if (
      Boolean(launch.scopedMcp) !== Boolean(mcp) ||
      (mcp && (input.scopeServices?.length !== 1 || input.scopeServices[0] !== mcp))
    )
      throw new Error("Darwin protected MCP requires its original scoped service");
  }
}

// Start failure, Stop and disposal can all observe the same service retirement.
// Share one outcome, including a failed retirement, across every caller.
function retainScopeService(
  service: DarwinOwnedScopeService,
): DarwinOwnedScopeService {
  let closing: Promise<void> | undefined;
  let revoked = false;

  return {
    bindScope: (...args) => service.bindScope(...args),
    revoke() {
      if (revoked) return;
      service.revoke();
      revoked = true;
    },
    close() {
      closing ??= Promise.resolve().then(() => service.close());

      return closing;
    },
  };
}

async function closeScopeServices(
  services: readonly DarwinOwnedScopeService[],
): Promise<void> {
  const closed = await Promise.allSettled(
    services.map((service) => service.close()),
  );
  const errors = closed.flatMap((result) =>
    result.status === "rejected" ? [result.reason] : [],
  );

  if (errors.length > 0)
    throw new AggregateError(errors, "Darwin scope service cleanup failed");
}

async function startWithScopeServices<T>(
  services: readonly DarwinOwnedScopeService[],
  start: () => Promise<T>,
): Promise<T> {
  try {
    return await start();
  } catch (cause) {
    for (const service of services) service.revoke();
    try {
      await closeScopeServices(services);
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        "Darwin launch and scope service cleanup failed",
      );
    }
    throw cause;
  }
}

export async function startOwnedDarwinIsolationProbe(
  input: Omit<DarwinIsolationProbeInput, "env"> & DarwinOwnedProbe,
): Promise<DarwinIsolationProbe> {
  const scopeServices = (input.scopeServices ?? []).map(retainScopeService);

  return startWithScopeServices(scopeServices, () => {
    assertOwnedDeveloperProbe(input);

    return startProbe(input, { ...input, scopeServices, output: "capture" });
  });
}

export async function startOwnedDarwinSessionProbe(
  input: Omit<DarwinIsolationProbeInput, "env"> & DarwinOwnedProbe,
): Promise<DarwinOwnedSessionTransport> {
  const scopeServices = (input.scopeServices ?? []).map(retainScopeService);

  return startWithScopeServices(scopeServices, () => {
    assertOwnedDeveloperProbe(input);
    if (!input.owner.lifecycle)
      throw new Error("Darwin session transport requires durable retirement");

    return startProbe(input, { ...input, scopeServices, output: "session" });
  });
}

async function collectWorkspaceGitProtections(
  workingDirectory: string,
  protectedFiles: string[],
  protectedRoots: string[],
): Promise<void> {
  const pending = [workingDirectory];

  while (pending.length > 0) {
    const current = pending.pop()!;
    const entries = await readdir(current, { withFileTypes: true });

    for (const entry of entries) {
      const path = join(current, entry.name);

      if (entry.name === ".git") {
        const metadata = await lstat(path);

        if (metadata.isDirectory()) protectedRoots.push(path);
        else if (metadata.isFile()) protectedFiles.push(path);
        else
          throw new Error(
            "Protected Darwin workspace has unsupported Git metadata",
          );
        continue;
      }
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) pending.push(path);
    }
  }
}

async function assertPrivateCommandScript(path: string): Promise<void> {
  const uid = process.geteuid?.();
  const metadata = await lstat(path);
  const resolved = await realpath(path);

  if (
    uid === undefined ||
    resolved !== path ||
    !metadata.isFile() ||
    metadata.nlink !== 1 ||
    metadata.uid !== uid ||
    (metadata.mode & 0o077) !== 0
  )
    throw new Error(
      "Darwin workspace command script must be a private regular file",
    );
}

export async function prepareDarwinWorkspaceCommandProfile(
  workspace: WorkspaceFileRoot,
  executable: string,
  environment: DarwinOwnedCommandEnvironment,
  commandScript?: string,
): Promise<Awaited<ReturnType<typeof prepareSeatbeltProfile>>> {
  const { home, temp, cache, output } = environment;
  const roots = [environment.setupDirectory ?? workspace, home, temp, cache, ...(output ? [output] : [])];

  await Promise.all([
    ...roots.map((root) => verifyWorkspaceFileRoot(root)),
    ...(commandScript ? [assertPrivateCommandScript(commandScript)] : []),
  ]);

  const protectedFiles: string[] = [];
  const protectedRoots: string[] = [];

  await collectWorkspaceGitProtections(
    workspace.realPath,
    protectedFiles,
    protectedRoots,
  );
  if (protectedFiles.length === 0 && protectedRoots.length === 0)
    protectedFiles.push(join(workspace.realPath, ".git"));

  return prepareSeatbeltProfile({
    executables: [executable],
    readFiles: commandScript ? [commandScript] : [],
    readOnlyRoots: [],
    writableRoots: roots.map(({ realPath }) => realPath),
    protectedFiles,
    protectedRoots,
  });
}

async function verifyProtectedEnvironmentProfile(
  owned: DarwinOwnedProbe,
  executable: string,
  workingDirectory: string,
): Promise<void> {
  if (owned.commandEnvironment) {
    const profile = await prepareDarwinWorkspaceCommandProfile(
      owned.owner.workspace,
      executable,
      owned.commandEnvironment,
      owned.commandScript,
    );

    if (profile.sha256 !== owned.profileSha256)
      throw new Error(
        "Darwin workspace command profile differs from its qualified grants",
      );

    return;
  }
  const environment = owned.protectedEnvironment;

  if (!environment) return;
  assertDarwinOwnedProtectedEnvironment(owned.owner, environment);
  const profile = await prepareDarwinProtectedSessionProfile(executable, workingDirectory, environment);
  if (profile.sha256 !== owned.profileSha256)
    throw new Error("Darwin prepared environment profile differs from its qualified grants");
}

/** Compile the same exact protected ACP profile used at the native gate. */
export async function prepareDarwinProtectedSessionProfile(
  executable: string,
  workingDirectory: string,
  environment: DarwinOwnedProtectedEnvironment,
) {
  const { launch, intent, mcp } = environment;
  if (Boolean(launch.scopedMcp) !== Boolean(mcp))
    throw new Error("Darwin protected MCP profile lacks its scoped service");
  const env = launch.childEnv;

  await validateProtectedCodexEnvironment(launch.home, env, launch.companions);
  const readOnlyRoots =
    intent.policy.workspace === "repo_read" ? [workingDirectory] : [];
  const writableRoots = [env.HOME, dirname(env.TMPDIR)];
  const readFiles = launch.companions
    ? [launch.companions.profile.path, launch.companions.instructions.path]
    : [];

  if (
    executable.startsWith("/opt/homebrew/") ||
    mcp?.profile.node.path.startsWith("/opt/homebrew/")
  ) {
    const homebrew = await collectHomebrewReadGrants();

    for (const root of homebrew.readOnlyRoots) {
      if (!readOnlyRoots.includes(root)) readOnlyRoots.push(root);
    }
    for (const file of homebrew.readFiles) {
      if (!readFiles.includes(file)) readFiles.push(file);
    }
  }
  if (mcp) {
    await Promise.all([
      verifyExecutableIdentity(mcp.profile.node.path, mcp.profile.node),
      verifyDarwinMcpShim(mcp.profile.shim),
    ]);
    readFiles.push(mcp.profile.shim.path);
  }
  const protectedFiles: string[] = [];
  const protectedRoots: string[] = [];

  if (intent.policy.workspace === "worktree")
    writableRoots.push(workingDirectory);
  if (launch.request.addressedPackageSkills?.length)
    readOnlyRoots.push(join(env.CODEX_HOME, "skills"));
  for (const name of ["config.toml", "auth.json"]) {
    const file = join(env.CODEX_HOME, name);
    const metadata = await lstat(file).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    });

    if (!metadata) continue;
    if (!metadata.isFile() || metadata.nlink !== 1)
      throw new Error(
        "Protected Darwin configuration must be a private regular file",
      );
    (name === "config.toml" ? readFiles : protectedFiles).push(file);
  }
  if (intent.policy.workspace !== "none")
    await collectWorkspaceGitProtections(
      workingDirectory,
      protectedFiles,
      protectedRoots,
    );

  const profile = await prepareSeatbeltProfile({
    executables: [executable, ...(mcp ? [mcp.profile.node.path] : [])],
    readFiles,
    readOnlyRoots,
    writableRoots,
    protectedFiles,
    protectedRoots,
  });

  if (!mcp) return profile;
  const source = [
    profile.source,
    // The pinned Node shim uses sysconf(_SC_PAGESIZE) during bootstrap.
    '(allow sysctl-read (sysctl-name "hw.pagesize_compat"))',
    mcp.seatbeltRule,
  ].join("\n");
  return { ...profile, source, sha256: createHash("sha256").update(source).digest("hex") };
}

function singleLineSeatbeltProfile(profile: string): string {
  let out = "";
  let inString = false;
  let escaped = false;

  for (let index = 0; index < profile.length; index++) {
    const ch = profile[index]!;

    if (inString) {
      if (ch === "\n" || ch === "\r" || ch === "\0")
        throw new Error(
          "Darwin fixture profile string contains a control character",
        );
      out += ch;
      if (escaped) escaped = false;
      else if (ch === "\\") escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === ";") {
      while (index < profile.length && profile[index] !== "\n") index++;
      out += " ";
      continue;
    }
    if (ch === '"') {
      inString = true;
      out += ch;
      continue;
    }
    out += ch === "\n" || ch === "\r" || ch === "\t" ? " " : ch;
  }

  return out;
}

function startProbe(
  input: DarwinIsolationProbeInput,
  owned: DarwinOwnedProbe & { output: "session" },
): Promise<DarwinOwnedSessionTransport>;
function startProbe(
  input: DarwinIsolationProbeInput,
  owned?: DarwinOwnedProbe & { output: "capture" },
): Promise<DarwinIsolationProbe>;
async function startProbe(
  input: DarwinIsolationProbeInput,
  owned?: DarwinOwnedProbe & { output: "session" | "capture" },
): Promise<DarwinIsolationProbe | DarwinOwnedSessionTransport> {
  if (
    !Number.isInteger(input.timeoutMs) ||
    input.timeoutMs < 1 ||
    input.timeoutMs > 60_000
  )
    throw new Error(
      "Darwin fixture timeout must be from 1 to 60000 milliseconds",
    );

  const deadline = owned
    ? createDarwinOwnedScopeDeadline(
        input.timeoutMs,
        owned.signal,
        owned.protectedEnvironment?.intent ??
          owned.facadeEnvironment?.facadeAuthority.intent ??
          owned.commandEnvironment?.commandIntent,
      )
    : undefined;

  const uid = await checkIdentity(input.mode);
  const [fixtureRoot, workingDirectory, gatePath, executable, profile] =
    await Promise.all([
      checkDirectory(input.fixtureRoot, uid),
      checkDirectory(input.workingDirectory, uid),
      owned
        ? verifyExecutableIdentity(input.gatePath, owned.gateIdentity)
        : realpath(input.gatePath),
      verifyExecutableIdentity(input.executable, input.executableIdentity),
      readFile(input.profilePath, "utf8"),
    ]);

  if (profile.length === 0 || Buffer.byteLength(profile) > 32768)
    throw new Error("Darwin fixture profile is empty or too large");
  if (
    owned &&
    createHash("sha256").update(profile, "utf8").digest("hex") !==
      owned.profileSha256
  )
    throw new Error("Darwin fixture profile digest changed before launch");
  if (owned && workingDirectory !==
    (owned.commandEnvironment?.setupDirectory ?? owned.owner.workspace).realPath)
    throw new Error(
      "Darwin scope workspace differs from its admitted physical root",
    );
  if (owned)
    await verifyProtectedEnvironmentProfile(
      owned,
      executable,
      workingDirectory,
    );
  owned?.signal.throwIfAborted();

  const label = `dev.maister.isolation.fixture.${owned?.owner.reservation.executionId ?? randomUUID()}`;
  const channelRoot = owned
    ? join(fixtureRoot, `owned.${owned.owner.reservation.executionId}`)
    : await mkdtemp(join(fixtureRoot, "scope."));

  if (owned) await mkdir(channelRoot, { mode: 0o700 });
  const retirementPath = join(channelRoot, "retired");
  const launchDomain =
    input.mode.kind === "installed" ? "system" : `gui/${uid}`;
  const control =
    input.mode.kind === "installed"
      ? input.mode.launchControl
      : createDeveloperDarwinLaunchControl(uid, channelRoot);

  const channels: Channel[] = [];
  let bootstrapAttempted = false;
  let lease: Socket | undefined;
  let disposal: Promise<void> | undefined;
  let cleanupProof: (() => Promise<unknown>) | undefined;
  let observeSessionRetirement:
    (() => Promise<DarwinOwnedSessionRetirement>) | undefined;
  let settlementAttempted = false;
  let retirementConfirmed = false;
  const recoveryAddress = owned
    ? darwinOwnedRecoveryAddress(
        fixtureRoot,
        owned.owner.reservation.executionId,
        uid,
      )
    : undefined;
  let recoveryRecorded = false;
  let gateChannelsConfirmed = !owned;
  const scopeServices = owned?.scopeServices ?? [];

  function revokeScopeServices(): void {
    for (const service of scopeServices) service.revoke();
  }

  async function cleanUp(): Promise<void> {
    try {
      revokeScopeServices();
      (lease ?? channels[2]?.socket())?.destroy();
      if (bootstrapAttempted) {
        try {
          if (gateChannelsConfirmed) {
            // Disposal owns both streams once the consumer relinquishes them or startup failed pre-capture.
            channels[0]?.socket()?.resume();
            channels[1]?.socket()?.resume();
          }
          if (!retirementConfirmed) {
            if (observeSessionRetirement) await observeSessionRetirement();
            else if (!settlementAttempted) await cleanupProof?.();
          }
          if (!retirementConfirmed)
            throw new Error(
              `No positive retirement proof for ${launchDomain}/${label}; retained ${channelRoot}`,
            );
        } catch (cause) {
          const failures = [cause];

          try {
            owned?.owner.lifecycle?.holdUncertainRetirement();
          } catch (error) {
            failures.push(error);
          }
          try {
            await control.bootout(label);
          } catch (cleanup) {
            failures.push(cleanup);
          }
          if (failures.length > 1)
            throw new AggregateError(
              failures,
              `Darwin cleanup failed for ${label}`,
            );
          throw cause;
        }
        await control.bootout(label);
      }
      await rm(channelRoot, { recursive: true, force: true });
      if (recoveryAddress && recoveryRecorded) await rm(recoveryAddress.record);
    } finally {
      for (const channel of channels) {
        channel.socket()?.destroy();
        channel.server.close();
      }
      deadline?.signal.removeEventListener("abort", revokeScopeServices);
      await closeScopeServices(scopeServices);
    }
  }

  function dispose(): Promise<void> {
    disposal ??= cleanUp();

    return disposal;
  }

  try {
    await writeFile(retirementPath, "", { flag: "wx", mode: 0o600 });
    for (const name of ["io", "err", "ctrl"])
      channels.push(await listen(join(channelRoot, name), true));
    await verifyExecutableIdentity(input.executable, input.executableIdentity);
    if (owned)
      await verifyExecutableIdentity(input.gatePath, owned.gateIdentity);
    deadline?.signal.throwIfAborted();
    const remainingMs = deadline?.remainingMs() ?? input.timeoutMs;
    const bootstrapProfile =
      input.mode.kind === "developer"
        ? singleLineSeatbeltProfile(profile)
        : profile;

    bootstrapAttempted = true;

    await control.bootstrap({
      label,
      arguments: [
        gatePath,
        owned ? "supervise-owned-coalition" : "supervise-coalition",
        String(remainingMs),
        channelRoot,
        workingDirectory,
        ...(deadline ? ["--deadline-ms", String(deadline.expiresAtMs)] : []),
        ...(owned?.commandEnvironment ? ["--command-exit-proof"] : []),
        bootstrapProfile,
        executable,
        ...(input.args ?? []),
      ],
      workingDirectory,
      environment: owned ? {} : (input.env ?? {}),
    });
    const [io, errors, controlSocket] = await Promise.all(
      channels.map((channel) =>
        waitUntil(
          async () => channel.socket(),
          startBudgetMs,
          `Missing Darwin gate connection for ${label}`,
        ),
      ),
    );

    let privateGate:
      Awaited<ReturnType<typeof bindDarwinPrivateGate>> | undefined;

    if (owned) {
      if (!owned.gatePeerVerifier || !deadline || !recoveryAddress)
        throw new Error(
          "The Darwin owned gate cannot confirm its native peer",
        );
      let coalitionId: string | undefined;
      const inspectMonitor = async () =>
        coalitionId
          ? (
              await inspectOriginalDarwinDeveloperService(
                recoveryAddress,
                coalitionId,
              )
            ).pid
          : (await control.inspect(label)).pid;
      const monitorPid = await inspectMonitor();

      if (monitorPid === null)
        throw new Error("The Darwin owned gate is not running");
      privateGate = await bindDarwinPrivateGate({
        verifier: owned.gatePeerVerifier,
        monitorPid,
        inspectMonitor,
        signal: deadline.signal,
        channels: { control: controlSocket, io, errors },
      });
      coalitionId = privateGate.coalitionId;
      if ((await inspectMonitor()) !== monitorPid)
        throw new Error("The Darwin owned gate launchd job changed");
      deadline.signal.throwIfAborted();
      gateChannelsConfirmed = true;
    }

    lease = controlSocket;
    if (scopeServices.length > 0) {
      controlSocket.once("end", revokeScopeServices);
      controlSocket.once("close", revokeScopeServices);
      deadline?.signal.addEventListener("abort", revokeScopeServices, {
        once: true,
      });
    }
    if (owned?.output === "session") {
      io.pause();
      errors.pause();
    }
    let application = "";
    let registration: DarwinOwnedScopeRegistration | undefined;

    async function waitForTerminal(
      budgetMs: number,
    ): Promise<DarwinObservedTerminal> {
      return waitUntil(
        async () => {
          const command = owned?.commandEnvironment;
          const marker = command
            ? await readRetirementMarker(retirementPath, uid, 16)
            : await markerObserved(retirementPath, uid);

          if (!marker) return undefined;
          const observed = await control.inspect(label);

          if (
            observed.pid !== null ||
            !io.readableEnded ||
            !errors.readableEnded
          )
            return undefined;

          return command
            ? observeCommandTerminal(retirementPath, uid, observed)
            : observed;
        },
        budgetMs,
        `Unconfirmed retirement for ${launchDomain}/${label}`,
      );
    }

    function recordVerifiedRetirement(
      scope: DarwinOwnedScopeRegistration,
      observed: DarwinObservedTerminal,
    ): void {
      const lifecycle = owned?.owner.lifecycle;

      if (!lifecycle) return;
      let terminal: DarwinVerifiedScopeRetirement["terminal"];

      if (observed.workerExitCode !== undefined)
        terminal = {
          exitCode: observed.workerExitCode,
          signal: null,
          workerExit: true,
        };
      else if (observed.signal === "SIGKILL" && observed.exitCode === null)
        terminal = { exitCode: null, signal: "SIGKILL" };
      else if (
        !observed.signal &&
        observed.exitCode !== null &&
        Number.isInteger(observed.exitCode) &&
        observed.exitCode >= 0 &&
        observed.exitCode <= 255 &&
        observed.exitCode !== 125
      )
        terminal =
          observed.exitCode === 0 || observed.exitCode === 137
            ? { exitCode: observed.exitCode, signal: null }
            : { exitCode: observed.exitCode, signal: null, workerExit: true };
      else throw new Error("Darwin fixture did not verify its terminal status");
      lifecycle.recordVerifiedRetirement({
        scope,
        terminal,
        authorizationSent: controlSocket.bytesWritten !== 0,
      });
    }

    if (owned && deadline && recoveryAddress) {
      registration = await authorizeDarwinOwnedScope(
        controlSocket,
        {
          ...owned.owner,
          async assertCurrent() {
            await owned.owner.assertCurrent();
            await privateGate?.confirm();
          },
          async registerScope(scope) {
            const { pid } = await inspectOriginalDarwinDeveloperService(
              recoveryAddress,
              scope.registration.witness.scopeKey,
            );

            if (
              pid !== scope.registration.witness.monitorPid ||
              (privateGate &&
                privateGate.coalitionId !==
                  scope.registration.witness.scopeKey) ||
              !(await verifyLiveGateUid(pid, uid)) ||
              !(await verifyLiveGateUid(scope.workerPid, uid))
            )
              throw new Error(
                "Darwin native scope does not match its launchd job and workload UID",
              );
            cleanupProof = async () => {
              if (controlSocket.bytesWritten !== 0) return;
              const terminal = await waitForTerminal(retirementBudgetMs);

              assertExpectedRetirementExit(terminal, 137);
              revokeScopeServices();
              await closeScopeServices(scopeServices);
              recordVerifiedRetirement(scope, terminal);
              retirementConfirmed = true;
            };
            if (owned.owner.hostSessionId) {
              await retainDeveloperDarwinOwnedRecovery(
                recoveryAddress,
                {
                  hostSessionId: owned.owner.hostSessionId,
                  target: owned.owner.target,
                  workspaceRoot: owned.owner.workspace,
                },
                scope,
              );
              recoveryRecorded = true;
            }
            await owned.owner.registerScope(scope);
            const inspectMonitor = async () =>
              (
                await inspectOriginalDarwinDeveloperService(
                  recoveryAddress,
                  scope.registration.witness.scopeKey,
                )
              ).pid;

            await Promise.all(
              scopeServices.map((service) =>
                service.bindScope(scope, inspectMonitor, owned.owner.target),
              ),
            );
          },
        },
        () =>
          Promise.all([
            verifyExecutableIdentity(
              input.executable,
              input.executableIdentity,
            ),
            verifyExecutableIdentity(input.gatePath, owned.gateIdentity),
            verifyProtectedEnvironmentProfile(
              owned,
              executable,
              workingDirectory,
            ),
          ]),
        deadline,
        owned.protectedEnvironment ??
          owned.facadeEnvironment ??
          owned.commandEnvironment,
      );
      application = "C";
    }

    const stdout = owned?.output === "session" ? undefined : capture(io);
    const stderr = owned?.output === "session" ? undefined : capture(errors);

    controlSocket.on("data", (bytes: Buffer) => {
      application += bytes.toString("utf8");
      if (application !== "C") controlSocket.destroy();
    });
    controlSocket.resume();
    await waitUntil(
      async () => {
        if (application === "C") return true;
        if (controlSocket.destroyed)
          throw new Error(
            `Invalid Darwin gate application witness for ${label}`,
          );

        return undefined;
      },
      startBudgetMs,
      `Missing Darwin gate application witness for ${label}: ${stderr?.() ?? ""}`,
    );

    const state = await control.inspect(label);
    const gatePid =
      state.pid !== null && (await verifyLiveGateUid(state.pid, uid))
        ? state.pid
        : null;

    async function confirmRetirement<T>(
      verify: (state: DarwinObservedTerminal) => Promise<T>,
      budgetMs = input.timeoutMs + retirementBudgetMs,
    ): Promise<T> {
      settlementAttempted = true;
      try {
        const state = await waitForTerminal(budgetMs);

        revokeScopeServices();
        if (application !== "C")
          throw new Error(`Malformed application witness for ${label}`);
        const result = await verify(state);

        await closeScopeServices(scopeServices);
        if (registration) recordVerifiedRetirement(registration, state);
        retirementConfirmed = true;

        return result;
      } catch (cause) {
        try {
          owned?.owner.lifecycle?.holdUncertainRetirement();
        } catch (hold) {
          throw new AggregateError(
            [cause, hold],
            `Darwin retirement and hold could not be persisted for ${label}`,
          );
        }
        throw cause;
      }
    }

    if (owned?.output === "session") {
      if (!registration)
        throw new Error("Darwin session transport requires an applied scope");
      let result: Promise<DarwinOwnedSessionRetirement> | undefined;
      let stopRequested = false;

      observeSessionRetirement = () => {
        result ??= confirmRetirement(async (observed) => {
          const { exitCode, signal, workerExitCode } = observed;

          if (workerExitCode !== undefined)
            return { exitCode: workerExitCode, signal: null, workerExit: true };
          if (
            signal ||
            exitCode === null ||
            !Number.isInteger(exitCode) ||
            exitCode < 0 ||
            exitCode > 255 ||
            exitCode === 125
          )
            throw new Error(
              `Unconfirmed Darwin session retirement: ${signal ?? exitCode ?? "no terminal status"}`,
            );

          return exitCode === 0 || exitCode === 137
            ? { exitCode, signal: null }
            : { exitCode, signal: null, workerExit: true };
        });

        return result;
      };

      return {
        registration,
        io,
        stderr: errors,
        stop() {
          if (stopRequested || retirementConfirmed) return;
          stopRequested = true;
          revokeScopeServices();
          try {
            owned.owner.lifecycle?.requestRetirement();
          } finally {
            controlSocket.end();
          }
        },
        waitForRetirement: observeSessionRetirement,
        dispose,
      };
    }

    if (!stdout || !stderr)
      throw new Error("Darwin fixture output capture is unavailable");
    const confirmProbeRetirement = async (
      verify: (state: DarwinFixtureState) => Promise<void>,
      budgetMs?: number,
    ): Promise<DarwinIsolationProbeResult> => {
      const state = await confirmRetirement(async (observed) => {
        await verify(observed);

        return observed;
      }, budgetMs);

      return {
        label,
        launchDomain,
        uid,
        gatePid,
        applied: true,
        retired: true,
        exitCode: state.exitCode,
        stdout: stdout(),
        stderr: stderr(),
      };
    };

    let expectedExit: 0 | 137 = 0;
    const verifyExit = (code: 0 | 137) =>
      confirmProbeRetirement(async (state) =>
        assertExpectedRetirementExit(state, code),
      );

    cleanupProof = () =>
      confirmProbeRetirement(
        async (state) => assertExpectedRetirementExit(state, 137),
        retirementBudgetMs,
      );
    if (gatePid === null) {
      await confirmProbeRetirement(
        async (observed) => assertExpectedRetirementExit(observed, 0),
        startBudgetMs,
      );
    }

    return {
      label,
      launchDomain,
      uid,
      gatePid,
      channelRoot,
      ...(registration ? { registration } : {}),
      io,
      stop() {
        expectedExit = 137;
        revokeScopeServices();
        try {
          owned?.owner.lifecycle?.requestRetirement();
        } finally {
          controlSocket.end();
        }
      },
      loseControl() {
        expectedExit = 137;
        revokeScopeServices();
        controlSocket.destroy();
      },
      waitForOutput: (pattern) =>
        waitUntil(
          async () => {
            const output = stdout();

            if (pattern.test(output)) return output;
            if (io.readableEnded && errors.readableEnded) {
              throw new Error(
                `Darwin fixture exited before its stdout witness for ${label}: ${stderr()}`,
              );
            }

            return undefined;
          },
          input.timeoutMs,
          `Missing expected Darwin fixture stdout for ${label}`,
        ),
      waitForRetirement: (code = expectedExit) => verifyExit(code),
      waitForKilledMonitorRetirement(verifyAbsence) {
        return confirmProbeRetirement(async (state) => {
          if (state.signal !== "SIGKILL" || state.exitCode !== null)
            throw new Error(
              "Unconfirmed retirement: launchd did not report a killed fixture monitor",
            );
          await verifyAbsence();
        });
      },
      dispose,
    };
  } catch (cause) {
    try {
      await dispose();
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        `Darwin probe startup and cleanup failed for ${label}`,
        { cause },
      );
    }
    throw cause;
  }
}

export async function launchDarwinIsolationProbe(
  input: DarwinIsolationProbeInput,
): Promise<DarwinIsolationProbeResult> {
  const probe = await startDarwinIsolationProbe(input);

  let result: DarwinIsolationProbeResult;

  try {
    result = await probe.waitForRetirement();
  } catch (cause) {
    try {
      await probe.dispose();
    } catch (cleanup) {
      throw new AggregateError(
        [cause, cleanup],
        "Darwin fixture execution and cleanup failed",
      );
    }
    throw cause;
  }
  await probe.dispose();

  return result;
}

/** Reopen the durable developer witness after the fixture's controller has exited. */
export async function recoverDeveloperDarwinRetirement(
  fixtureRoot: string,
  channelRoot: string,
  label: string,
  verifyAbsence: () => Promise<void>,
): Promise<() => Promise<void>> {
  const uid = await checkIdentity({ kind: "developer" });
  const root = await checkDirectory(fixtureRoot, uid);
  const channel = await checkDirectory(channelRoot, uid);

  if (
    !/^dev\.maister\.isolation\.fixture\.[0-9a-f-]{36}$/u.test(label) ||
    !/^scope\.[A-Za-z0-9]{6}$/u.test(channel.slice(root.length + 1)) ||
    !channel.startsWith(`${root}/`)
  ) {
    throw new Error(
      "Darwin retirement recovery requires an original developer fixture",
    );
  }
  const { stdout } = await execute(
    "/usr/bin/plutil",
    ["-extract", "Label", "raw", "-o", "-", join(channel, "fixture.plist")],
    { timeout: 1000 },
  );

  if (stdout.trim() !== label)
    throw new Error("Darwin recovery label differs from the original fixture");
  const control = createDeveloperDarwinLaunchControl(uid, channel);

  await waitUntil(
    async () => {
      if (!(await markerObserved(join(channel, "retired"), uid)))
        return undefined;

      const state = await control.inspect(label);

      if (state.pid !== null) return undefined;
      assertExpectedRetirementExit(state, 137);
      await verifyAbsence();

      return true;
    },
    retirementBudgetMs,
    `No durable retirement proof for developer fixture ${label}`,
  );

  return async () => {
    await control.bootout(label);
    await rm(channel, { recursive: true, force: true });
  };
}

/** Reopen a registered developer-owned scope under a new supervisor on the same OS boot. */
export async function recoverOwnedDeveloperDarwinRetirement(
  input: Readonly<{
    state: HostState;
    executionId: string;
    fixtureRoot: string;
    coalitionObserver: DarwinExecutableIdentity;
  }>,
): Promise<() => Promise<void>> {
  const uid = await checkIdentity({ kind: "developer" });
  const root = await checkDirectory(input.fixtureRoot, uid);

  if (root !== input.fixtureRoot)
    throw new Error(
      "Darwin owned recovery requires its canonical fixture root",
    );
  const recovery = readDurableDarwinOwnedRecovery(
    input.state,
    input.executionId,
  );
  const companion = input.state.isolationMcpFacades.get(input.executionId);

  function holdCompanion(error: unknown): never {
    if (companion && companion.phase !== "retired") {
      try {
        input.state.isolationMcpFacades.hold({
          parentExecutionId: input.executionId,
          executionId: companion.execution_id,
          authorityDigest: companion.authority_digest,
        });
      } catch (hold) {
        throw new AggregateError(
          [error, hold],
          "Darwin MCP recovery and hold failed",
        );
      }
    }
    throw error;
  }

  // Validate both durable records before invoking a native observer. An
  // unavailable observer must not mask the loss of a companion's identity.
  let pendingCompanion: DurableRecovery | undefined;

  if (companion) {
    await assertOriginalDeveloperDarwinOwnedRecovery(
      darwinOwnedRecoveryAddress(root, input.executionId, uid),
      recovery.snapshot,
    );
    try {
      const facade = readDarwinCompanionRecovery(input.state, recovery);

      if (facade) {
        const address = darwinOwnedRecoveryAddress(
          root,
          facade.snapshot.executionId,
          uid,
        );

        // A previous controller may have finished child cleanup before dying.
        if (
          companion.phase !== "retired" ||
          (await directoryStillPresent(address.channel))
        ) {
          await assertOriginalDeveloperDarwinOwnedRecovery(address, facade.snapshot);
          pendingCompanion = facade;
        }
      }
    } catch (error) {
      holdCompanion(error);
    }
  }
  const parent = await observeOwnedRetirement(
    recovery,
    root,
    uid,
    input.coalitionObserver,
  );
  let child: ObservedRetirement | undefined;

  if (pendingCompanion) {
    try {
      child = await observeOwnedRetirement(
        pendingCompanion,
        root,
        uid,
        input.coalitionObserver,
      );
      await child.settle();
    } catch (error) {
      holdCompanion(error);
    }
  }
  await parent.settle();

  return async () => {
    await child?.dispose();
    await parent.dispose();
  };
}

async function directoryStillPresent(path: string): Promise<boolean> {
  try {
    await lstat(path);

    return true;
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT")
      return false;
    throw error;
  }
}

type ObservedRetirement = Readonly<{
  settle: () => Promise<void>;
  dispose: () => Promise<void>;
}>;

async function observeOwnedRetirement(
  recovery: DurableRecovery,
  root: string,
  uid: number,
  coalitionObserver: DarwinExecutableIdentity,
): Promise<ObservedRetirement> {
  const { snapshot } = recovery;
  const address = darwinOwnedRecoveryAddress(root, snapshot.executionId, uid);

  await checkDirectory(address.channel, uid);
  const scopeKey = snapshot.witness.scopeKey;
  const proof = await waitUntil(
    async () => {
      if (
        !(await assertOriginalDeveloperDarwinOwnedRecovery(address, snapshot))
      )
        return undefined;
      const terminal = await inspectOriginalDarwinDeveloperService(
        address,
        scopeKey,
      );

      if (terminal.pid !== null) return undefined;
      if (
        terminal.exitCode === null ||
        !Number.isInteger(terminal.exitCode) ||
        terminal.exitCode < 0 ||
        terminal.exitCode > 255 ||
        terminal.exitCode === 125
      )
        throw new Error(
          `Unconfirmed Darwin owned retirement status: ${terminal.exitCode ?? "missing"}`,
        );
      const observer = await verifyExecutableIdentity(
        coalitionObserver.path,
        coalitionObserver,
      );
      const { stdout } = await execute(observer, [scopeKey], {
        timeout: 1000,
        env: {},
      });
      const counts = /^([1-9][0-9]{0,19}) ([1-9][0-9]{0,19})\n$/u.exec(stdout);

      if (!counts)
        throw new Error("Invalid Darwin coalition lifetime evidence");
      if (counts[1] !== counts[2]) return undefined;

      return {
        terminal: (terminal.exitCode === 0 || terminal.exitCode === 137
          ? { exitCode: terminal.exitCode, signal: null }
          : {
              exitCode: terminal.exitCode,
              signal: null,
              workerExit: true,
            }) as DarwinOwnedSessionRetirement,
        counts: [counts[1], counts[2]] as const,
      };
    },
    retirementBudgetMs,
    `No durable retirement proof for developer scope ${address.label}`,
  );

  const control = createDeveloperDarwinLaunchControl(uid, address.channel);

  async function verifyOriginalJob(): Promise<void> {
    if (!(await assertOriginalDeveloperDarwinOwnedRecovery(address, snapshot)))
      throw new Error(
        "Darwin owned recovery lost its positive retirement marker",
      );
    const observed = await inspectOriginalDarwinDeveloperService(
      address,
      scopeKey,
    );

    if (observed.pid !== null || observed.exitCode !== proof.terminal.exitCode)
      throw new Error(
        "Darwin owned recovery lost its verified launchd service",
      );
  }

  async function dispose(): Promise<void> {
    await verifyOriginalJob();
    await control.bootout(address.label);
    await rm(address.channel, { recursive: true });
    await rm(address.record);
  }

  return {
    async settle() {
      await recovery.verifyWorkspace();
      await verifyOriginalJob();
      recovery.retire(proof.terminal, proof.counts);
    },
    dispose,
  };
}
