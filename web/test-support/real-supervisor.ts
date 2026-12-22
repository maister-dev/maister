import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, writeFile } from "node:fs/promises";
import { closeSync, fstatSync, openSync } from "node:fs";
import { createRequire } from "node:module";
import net from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { EXECUTION_HOST_KEY_HEADER } from "../../runtime/execution-host-address";
import {
  FIXTURE_WATCHDOG,
  assertInvocationGroupEmpty,
  fixtureProcessEnvironment,
  invocationFromEnvironment,
  readLogTail,
  registerRoot,
  signalInvocationGroup,
} from "./process-invocation";
import { captureSupervisorProcessGroups } from "./capture-supervisor-process-groups";
import {
  retryFixturePortAllocation,
  retryFixtureStart,
  startOwnedFixture,
} from "./owned-fixture";

// ADR-166 T3.1: a REAL supervisor child for web integration tests — the
// production `supervisor/src/main.ts` boot (host state store, fences,
// receipts, adoption roots) with the mock ACP adapter fixture wired through
// the adapter registry's own override env. Tests point the local-direct
// transport at it via `MAISTER_SUPERVISOR_URL`.
//
// The supervisor and its session gates own separate native groups. Capture
// exact gate identities while their fixture owner is live so abrupt cleanup
// can retire those groups without inferring ownership from a PID prefix.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, "..");
const REPO_DIR = path.resolve(WEB_DIR, "..");
const SUPERVISOR_DIR = path.join(REPO_DIR, "supervisor");
const SUPERVISOR_MAIN = path.join(SUPERVISOR_DIR, "src", "main.ts");
const TSX_LOADER = createRequire(import.meta.url).resolve("tsx");
const FIXTURES_DIR = path.join(SUPERVISOR_DIR, "test", "fixtures");

export const DEFAULT_FIXTURE = "mock-acp-lifecycle.mjs";

const LOG_TAIL_BYTES = 16 * 1024;

const fixtureAdapterEnvironment = {
  claude: "MAISTER_ADAPTER_BINARY_CLAUDE",
  codex: "MAISTER_ADAPTER_BINARY_CODEX",
} as const;

export type RealSupervisorOptions = {
  runtimeRoot?: string;
  stateDir?: string;
  workspaceRoots?: string[];
  fixture?: string;
  fixtureArgs?: string[];
  fixtureArgsByAdapter?: Partial<Record<keyof typeof fixtureAdapterEnvironment, string[]>>;
  fixtureAdapters?: readonly (keyof typeof fixtureAdapterEnvironment)[];
  port?: number;
  env?: Record<string, string>;
  logFile?: string;
  startTimeoutMs?: number;
};

export type RealSupervisor = {
  url: string;
  port: number;
  pid: number;
  runtimeRoot: string;
  stateDir: string;
  workspaceRoots: string[];
  fixturePath: string;
  logFile: string;
  options: RealSupervisorOptions;
  exited: Promise<number | null>;
  captureOwnedSessionGroups(): Promise<readonly number[]>;
  // Signals the child's whole process group, waits for the leader, then
  // asserts no member of the group survived (throws naming the orphans after
  // SIGKILLing them).
  kill(signal?: NodeJS.Signals): Promise<void>;
  stop(): Promise<void>;
  // The tail of the child's stdout+stderr log — for a diagnosable timeout.
  logTail(maxBytes?: number): Promise<string>;
  // Same runtime root, state dir, port and adapter fixture — the "restart on
  // the same state dir" of D8. `overrides` can swap the fixture args.
  restart(overrides?: Partial<RealSupervisorOptions>): Promise<RealSupervisor>;
};

/** Probe the operator's actual repository map without relying on a Web project row. */
export async function probeFixtureRepository(host: RealSupervisor, hostKey: string, repositoryId: string): Promise<Response> {
  return fetch(new URL("/v1/repositories/resolve-revision", host.url), {
    method: "POST",
    headers: { "content-type": "application/json", [EXECUTION_HOST_KEY_HEADER]: hostKey },
    body: JSON.stringify({ repositoryId, ref: "refs/heads/main" }),
    signal: AbortSignal.timeout(10_000),
  });
}

export async function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = net.createServer();

    server.unref();
    server.on("error", reject);
    server.listen(0, "0.0.0.0", () => {
      const address = server.address();

      if (!address || typeof address === "string") {
        reject(new Error("no port"));

        return;
      }
      const { port } = address;

      server.close(() => resolve(port));
    });
  });
}

function resolveFixture(fixture: string): string {
  return path.isAbsolute(fixture) ? fixture : path.join(FIXTURES_DIR, fixture);
}

async function writeAdapterWrapper(
  runtimeRoot: string,
  fixturePath: string,
  fixtureArgs: string[],
  binaryName = "claude-agent-acp",
): Promise<string> {
  const binDir = path.join(runtimeRoot, "bin");
  const wrapper = path.join(binDir, binaryName);
  const quoted = fixtureArgs
    .map((a) => `'${a.replace(/'/g, "'\\''")}'`)
    .join(" ");

  await mkdir(binDir, { recursive: true });
  await writeFile(
    wrapper,
    `#!/bin/sh\nexec '${process.execPath}' '${fixturePath}' ${quoted} "$@"\n`,
    { mode: 0o755 },
  );

  return wrapper;
}

// The inherited environment minus every execution-host setting: a developer
// or CI pin (`MAISTER_EXECUTION_HOST_KEY`) would otherwise give every child
// the same identity and turn the identity-change cases into no-ops.
function scrubbedEnv(): NodeJS.ProcessEnv {
  const env = {} as NodeJS.ProcessEnv;

  for (const [key, value] of Object.entries(process.env)) {
    if (key.startsWith("MAISTER_EXECUTION_HOST_")) continue;
    env[key] = value;
  }

  return env;
}

async function waitForHealth(
  url: string,
  timeoutMs: number,
  exited: Promise<number | null>,
  listener: { pid: number; port: number; logFile: string; offset: number },
): Promise<{ bootId: string; hostKey: string }> {
  const deadline = Date.now() + timeoutMs;
  let done = false;

  const marker = JSON.stringify({
    event: "fixture-loopback-listening",
    pid: listener.pid,
    port: listener.port,
  });
  let bound = false;
  let exitFailure: unknown;

  void exited.then(
    () => {
      done = true;
    },
    (error: unknown) => {
      done = true;
      exitFailure = error;
    },
  );
  while (Date.now() < deadline) {
    if (done)
      throw new Error(
        `real supervisor exited before /health answered (${url})`,
        { cause: exitFailure },
      );
    if (!bound) {
      const tail = await readLogTail(
        listener.logFile,
        16 * 1024,
        listener.offset,
      );

      bound = tail.split("\n").includes(marker);
      if (!bound) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
    }
    try {
      const res = await fetch(`${url}/health`, {
        cache: "no-store",
        signal: AbortSignal.timeout(2_000),
      });

      if (res.ok) {
        const body = (await res.json()) as {
          host: { bootId: string; hostKey: string };
        };

        if (
          typeof body.host?.bootId !== "string" ||
          typeof body.host.hostKey !== "string"
        )
          throw new Error("supervisor health has no host/boot identity");

        if (!done) return body.host;
      }
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error(
    `real supervisor did not answer /health within ${timeoutMs} ms (${url})`,
  );
}

// Every live pid in the process group (the group id equals the leader's pid).
export async function startRealSupervisor(
  options: RealSupervisorOptions = {},
): Promise<RealSupervisor> {
  if (options.port !== undefined) return startRealSupervisorAttempt(options);

  return retryFixturePortAllocation(() => startRealSupervisorAttempt(options));
}

async function startRealSupervisorAttempt(
  options: RealSupervisorOptions,
): Promise<RealSupervisor> {
  const invocation = invocationFromEnvironment();

  if (!invocation)
    throw new Error("real supervisor fixture requires a test invocation");
  const runtimeRoot =
    options.runtimeRoot ??
    (await realpath(await mkdtemp(path.join(tmpdir(), "eh-web-rt-"))));

  if (!options.runtimeRoot)
    await registerRoot(invocation, runtimeRoot, "supervisor");
  const stateDir =
    options.stateDir ?? path.join(runtimeRoot, ".maister", "execution-host");
  const workspaceRoots = options.workspaceRoots ?? [runtimeRoot];
  const port = options.port ?? (await freePort());
  const url = `http://127.0.0.1:${port}`;
  const logFile =
    options.logFile ??
    path.join(
      invocation.directory,
      `supervisor-${randomUUID().slice(0, 8)}.log`,
    );
  const fixturePath = resolveFixture(options.fixture ?? DEFAULT_FIXTURE);
  const wrapper = await writeAdapterWrapper(
    runtimeRoot,
    fixturePath,
    options.fixtureArgs ?? [],
  );
  const fixtureOverrides = Object.fromEntries(await Promise.all(
    (options.fixtureAdapters ?? ["claude"]).map(async (adapter) => {
      const args = options.fixtureArgsByAdapter?.[adapter];
      return [
        fixtureAdapterEnvironment[adapter],
        args ? await writeAdapterWrapper(runtimeRoot, fixturePath, args, `fixture-${adapter}`) : wrapper,
      ];
    }),
  ));
  const env: NodeJS.ProcessEnv = {
    ...scrubbedEnv(),
    NODE_ENV: "production",
    LOG_LEVEL: "warn",
    MAISTER_SUPERVISOR_BIND_ADDRESS: "127.0.0.1",
    MAISTER_SUPERVISOR_PORT: String(port),
    MAISTER_RUNTIME_ROOT: runtimeRoot,
    MAISTER_EXECUTION_HOST_STATE_DIR: stateDir,
    MAISTER_WORKSPACE_ROOTS: workspaceRoots.join(path.delimiter),
    ...fixtureOverrides,
    MAISTER_HEARTBEAT_INTERVAL_MS: "1000",
    MAISTER_SHUTDOWN_GRACE_MS: "1000",
    MAISTER_KILL_GRACE_MS: "500",
    ...options.env,
    ...(await fixtureProcessEnvironment(invocation)),
  };

  // The child must not inherit the vitest marker: `main.ts` only boots when
  // it is absent.
  delete env.VITEST;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_WORKER_ID;

  const logFd = openSync(logFile, "a");
  const logStart = fstatSync(logFd).size;
  // The supervisor MUST be the direct child: pnpm's `.bin/tsx` shim and the
  // tsx CLI both put a proxy process in front (SIGKILL is never relayed), so
  // node runs `main.ts` itself with tsx registered as an import hook. It
  // leads its own process group so `kill()` reaches the adapters it spawns.
  const child: ChildProcess = spawn(
    process.execPath,
    [
      "--import",
      FIXTURE_WATCHDOG,
      "--import",
      path.join(HERE, "fixture-listener.mjs"),
      "--import",
      TSX_LOADER,
      SUPERVISOR_MAIN,
      "--loopback",
    ],
    {
      cwd: SUPERVISOR_DIR,
      env,
      stdio: ["ignore", logFd, logFd],
      detached: true,
    },
  );

  closeSync(logFd);

  const owned = await startOwnedFixture({
    logStart,
    invocation,
    child,
    role: "supervisor",
    root: runtimeRoot,
    logFile,
    bootId: `starting:${child.pid ?? -1}`,
    killGraceMs: 10_000,
    ready: async (exited: Promise<number | null>) =>
      (
        await waitForHealth(url, options.startTimeoutMs ?? 60_000, exited, {
          pid: child.pid ?? -1,
          port,
          logFile,
          offset: logStart,
        })
      ).bootId,
  });
  const { pid, exited } = owned;
  const sessionGroups = new Set<number>();
  let leaderExited = false;

  void exited.then(() => {
    leaderExited = true;
  });
  const captureOwnedSessionGroups = async (): Promise<readonly number[]> => {
    if (leaderExited) return [...sessionGroups];
    const groups = await captureSupervisorProcessGroups({
      invocation,
      url,
      supervisorPid: pid,
      runtimeRoot,
      bootId: owned.bootId,
      logFile,
      caseName: process.env.MAISTER_TEST_CASE_NAME ?? "fixture",
    });

    for (const group of groups) sessionGroups.add(group);

    return [...sessionGroups];
  };
  const kill = async (signal: NodeJS.Signals = "SIGKILL"): Promise<void> => {
    const failures: unknown[] = [];

    try {
      await captureOwnedSessionGroups();
    } catch (error) {
      failures.push(error);
    }
    try {
      await owned.kill(signal);
    } catch (error) {
      failures.push(error);
    }
    for (const group of sessionGroups) {
      try {
        await signalInvocationGroup(invocation, group, "SIGKILL");
        await assertInvocationGroupEmpty(invocation, group);
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length)
      throw new AggregateError(failures, "Supervisor fixture cleanup failed");
  };

  const handle: RealSupervisor = {
    url,
    port,
    pid,
    runtimeRoot,
    stateDir,
    workspaceRoots,
    fixturePath,
    logFile,
    options: { ...options, runtimeRoot, stateDir, workspaceRoots, port },
    exited,
    captureOwnedSessionGroups,
    kill,
    stop: () => kill("SIGTERM"),
    logTail: (maxBytes = LOG_TAIL_BYTES) => owned.logTail(maxBytes),
    restart: async (overrides = {}) => {
      await kill("SIGKILL");

      return retryFixtureStart(() =>
        startRealSupervisor({ ...handle.options, ...overrides, logFile }),
      );
    },
  };

  return handle;
}

export function useRealSupervisorUrl(url: string): () => void {
  const previous = process.env.MAISTER_SUPERVISOR_URL;

  process.env.MAISTER_SUPERVISOR_URL = url;

  return () => {
    if (previous === undefined) delete process.env.MAISTER_SUPERVISOR_URL;
    else process.env.MAISTER_SUPERVISOR_URL = previous;
  };
}
