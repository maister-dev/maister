import type { IsolationDriver } from "./process-isolation";
import type { LinuxIsolationPolicy } from "./linux-isolation";
import type { LinuxApplicationOutcome } from "./linux-isolation-protocol";

import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";

import { freePort } from "./real-supervisor";
import { acquireProductionBuildLock } from "./production-build-lock";
import {
  FIXTURE_WATCHDOG,
  fixtureProcessEnvironment,
  invocationFromEnvironment,
  registerProcess,
  readLogTail,
  preserveFixtureLog,
  logInvocation,
} from "./process-invocation";
import {
  fixtureHasBound,
  spawnWithFixtureLog,
  retryFixturePortAllocation,
  retryFixtureStart,
  startOwnedFixture,
} from "./owned-fixture";
import { IsolationPolicyError, linuxOuterEnvironment } from "./linux-isolation";
import {
  observeLinuxApplication,
  waitForLinuxApplication,
} from "./process-isolation";

// AT-16 (D10): a REAL production web process for integration tests — the
// `server.ts` entrypoint the systemd unit and the image run (`next build`
// output, `instrumentation.ts` boot, lifecycle drain), on its own port,
// database and runtime root, optionally wrapped in a filesystem isolation
// driver so the host's private roots are unreachable from its identity.
//
// Like the real supervisor it leads its own process group so `kill()` reaches
// everything it spawned and asserts nothing survives.

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WEB_DIR = path.resolve(HERE, "..");
const SERVER_ENTRY = path.join(WEB_DIR, "server.ts");
const BUILD_ID_FILE = path.join(WEB_DIR, ".next", "BUILD_ID");
const TSX_LOADER = createRequire(import.meta.url).resolve("tsx");
const LOG_TAIL_BYTES = 16 * 1024;

export type RealWebOptions = {
  build?: ProductionWebBuild;
  controlledConversationHost?: boolean;
  databaseUrl: string;
  supervisorUrl: string;
  runtimeRoot: string;
  worktreesRoot: string;
  port?: number;
  authSecret?: string;
  isolation?: Readonly<{
    driver: IsolationDriver;
    deniedRoots: readonly string[];
    policy?: LinuxIsolationPolicy;
  }>;
  env?: Record<string, string | undefined>;
  logFile?: string;
  startTimeoutMs?: number;
};

export type RealWeb = {
  url: string;
  port: number;
  pid: number;
  buildId: string;
  logFile: string;
  options: RealWebOptions;
  exited: Promise<number | null>;
  outcome: Promise<LinuxApplicationOutcome>;
  kill(signal?: NodeJS.Signals): Promise<void>;
  stop(): Promise<void>;
  logTail(maxBytes?: number): Promise<string>;
  // Same port, roots, database and isolation — the restart of a production
  // web on its persisted state.
  restart(overrides?: Partial<RealWebOptions>): Promise<RealWeb>;
};

// `web/.next` is ONE directory shared by every suite that builds a production
// web, and the integration project runs files in parallel — so two concurrent
// `next build`s would write the same output tree and serve each other's halves.
// An atomic symlink to a complete owner identity serializes builds. Only a
// proved dead owner can be reclaimed; elapsed age never grants that authority.
const BUILD_LOCK_DIR = path.join(WEB_DIR, ".next.build-lock");
const execFileAsync = promisify(execFile);

export type ProductionWebBuild = Readonly<{
  revision: string;
  buildId: string;
  artifactPath: string;
  invocationId: string;
}>;

async function currentRevision(): Promise<string> {
  return (
    await execFileAsync("git", ["rev-parse", "HEAD"], { cwd: WEB_DIR })
  ).stdout.trim();
}

// Exactly ONE build per test-runner invocation, recorded inside the output tree
// it produced.
//
// `web/.next` is a single shared directory. Serializing the builds is not
// enough: a LATER build rewrites the tree a suite is already serving from, and
// that web dies mid-request — observed as `real web exited before /login
// answered` in two suites at once. Every caller in a run builds the same tree
// from the same revision, so the first one builds and the rest reuse it.
//
// The invocation id is the vitest run's own (`vitest.workspace.ts` mints it
// once and passes it to every worker), so a new run always rebuilds and a
// stale tree is never served.
const BUILD_STAMP_FILE = path.join(WEB_DIR, ".next", ".maister-lane-build");

function laneBuildId(): string {
  return process.env.MAISTER_TEST_WORKTREE_INVOCATION_ID ?? "no-invocation";
}

// `next build` of the checked-out tree: the harness never serves a build it
// did not make, so the evidence always belongs to the revision under test.
export async function buildProductionWeb(logFile: string): Promise<string> {
  const startedAt = Date.now();
  const invocation = invocationFromEnvironment();

  if (!invocation)
    throw new Error("production build requires a test invocation");
  const releaseBuildLock = await acquireProductionBuildLock(BUILD_LOCK_DIR);

  try {
    const stamp = await readFile(BUILD_STAMP_FILE, "utf8").catch(
      (error: NodeJS.ErrnoException) => {
        if (error.code !== "ENOENT") throw error;

        return "";
      },
    );
    const revision = await currentRevision();

    if (stamp.startsWith("{")) {
      const build = JSON.parse(stamp) as ProductionWebBuild;

      if (build.invocationId === laneBuildId() && build.revision === revision) {
        await verifyProductionWebBuild(build);
        logInvocation(invocation, "production-build-reused", {
          pid: process.pid,
          buildId: build.buildId,
          durationMs: Date.now() - startedAt,
        });

        return build.buildId;
      }
    }
    const buildId = await runNextBuild(logFile);
    const build: ProductionWebBuild = {
      revision,
      buildId,
      artifactPath: path.dirname(BUILD_ID_FILE),
      invocationId: laneBuildId(),
    };

    await writeFile(BUILD_STAMP_FILE, JSON.stringify(build), "utf8");
    logInvocation(invocation, "production-build-complete", {
      pid: process.pid,
      buildId,
      revision,
      durationMs: Date.now() - startedAt,
    });

    return buildId;
  } finally {
    await releaseBuildLock();
  }
}

export async function productionWebBuild(): Promise<ProductionWebBuild> {
  const build = JSON.parse(
    await readFile(BUILD_STAMP_FILE, "utf8"),
  ) as ProductionWebBuild;

  if (build.invocationId !== laneBuildId())
    throw new Error("production build belongs to a different invocation");
  await verifyProductionWebBuild(build);

  return build;
}

async function verifyProductionWebBuild(
  build: ProductionWebBuild,
): Promise<void> {
  const stamp = JSON.parse(
    await readFile(BUILD_STAMP_FILE, "utf8"),
  ) as ProductionWebBuild;
  const actualId = (await readFile(BUILD_ID_FILE, "utf8")).trim();

  if (
    build.artifactPath !== path.dirname(BUILD_ID_FILE) ||
    build.revision !== (await currentRevision()) ||
    !build.buildId ||
    build.buildId !== actualId ||
    JSON.stringify(stamp) !== JSON.stringify(build)
  )
    throw new Error(
      "production build handle no longer matches its revision and artifact",
    );
}

async function runNextBuild(logFile: string): Promise<string> {
  const invocation = invocationFromEnvironment();

  if (!invocation)
    throw new Error("production build requires a test invocation");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    ...(await fixtureProcessEnvironment(invocation)),
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    MAISTER_TEST_WEB_BUILD: "1",
  };

  delete env.VITEST;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_WORKER_ID;
  const { child } = spawnWithFixtureLog(logFile, (logFd) =>
    spawn(
      process.execPath,
      [
        "--import",
        FIXTURE_WATCHDOG,
        createRequire(import.meta.url).resolve("next/dist/bin/next"),
        // Match the package/Docker production build's default bundler and its
        // configured aliases; forcing webpack retains a different build graph.
        "build",
        // All Intel isolation suites use /login and Route Handlers.
        ...(env.MAISTER_TEST_ISOLATION_SERVER_ROUTES === "1"
          ? [
              "--debug-build-paths",
              [
                "app/**/login/page.tsx",
                "app/api/auth/**/route.ts",
                "app/api/cron/**/route.ts",
                "app/api/projects/route.ts",
                "app/api/projects/*/agents/*/launch/route.ts",
                "app/api/runs/**/route.ts",
                "app/api/scratch-runs/**/route.ts",
                "app/api/studio/local-packages/*/lock-refresh/route.ts",
                "app/api/studio/local-packages/*/assistant/route.ts",
                "app/api/studio/local-packages/*/assistant/*/messages/route.ts",
                "app/api/task-launch-intents/**/route.ts",
                "app/api/v1/ext/runs/*/waits/*/signal/route.ts",
              ].join(","),
            ]
          : []),
      ],
      {
        cwd: WEB_DIR,
        env,
        detached: true,
        stdio: ["ignore", logFd, logFd],
      },
    ),
  );
  const exit = new Promise<number | null>((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });

  await registerProcess(
    invocation,
    {
      role: "build",
      caseName: "production-build",
      rootRole: "artifact",
      root: null,
      bootId: invocation.id,
      logFile,
    },
    child.pid ?? -1,
  );
  const code = await exit;

  // A suite may remove its temporary root before the outer lane reports a failure.
  await preserveFixtureLog(invocation, logFile);
  if (code !== 0)
    throw new Error(
      `next build exited ${code}; see ${logFile}\n${await readLogTail(logFile)}`,
    );

  return (await readFile(BUILD_ID_FILE, "utf8")).trim();
}

export async function waitForLogin(
  url: string,
  timeoutMs: number,
  exited: Promise<number | null>,
  listener: Readonly<{
    bootId: string;
    logFile: string;
    offset: number;
    port: number;
  }>,
): Promise<void> {
  let bound = false;
  const deadline = Date.now() + timeoutMs;
  let done = false;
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
      throw new Error(`real web exited before /login answered (${url})`, {
        cause: exitFailure,
      });
    if (!bound) {
      bound = await fixtureHasBound(
        listener,
        { bootId: listener.bootId },
        listener.port,
      );
      if (!bound) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        continue;
      }
    }
    try {
      // `server.ts` listens only after `instrumentation.ts` finished booting,
      // so a served page means the production initialization completed.
      const res = await fetch(`${url}/login`, {
        redirect: "manual",
        signal: AbortSignal.timeout(2_000),
      });

      await res.body?.cancel();
      if (res.status === 200 && !done) return;
    } catch {
      /* not up yet */
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error(
    `real web did not answer /login within ${timeoutMs} ms (${url})`,
  );
}

export async function startRealWeb(options: RealWebOptions): Promise<RealWeb> {
  if (options.port !== undefined) return startRealWebAttempt(options);

  return retryFixturePortAllocation(() => startRealWebAttempt(options));
}

async function startRealWebAttempt(options: RealWebOptions): Promise<RealWeb> {
  const invocation = invocationFromEnvironment();

  if (!invocation)
    throw new Error("real web fixture requires a test invocation");
  const build = options.build ?? (await productionWebBuild());

  await verifyProductionWebBuild(build);
  const buildId = build.buildId;
  const port = options.port ?? (await freePort());
  const url = `http://127.0.0.1:${port}`;
  const logFile =
    options.logFile ??
    path.join(invocation.directory, `web-${randomUUID().slice(0, 8)}.log`);
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    NODE_ENV: "production",
    NEXT_TELEMETRY_DISABLED: "1",
    LOG_LEVEL: "info",
    PORT: String(port),
    DB_URL: options.databaseUrl,
    AUTH_SECRET: options.authSecret ?? "isolation-insecure-test-secret",
    MAISTER_RUNTIME_ROOT: options.runtimeRoot,
    MAISTER_WORKTREES_ROOT: options.worktreesRoot,
    MAISTER_SUPERVISOR_URL: options.supervisorUrl,
    MAISTER_API_BASE_URL: url,
    ...options.env,
    ...(await fixtureProcessEnvironment(invocation)),
  };

  for (const [name, value] of Object.entries(options.env ?? {})) {
    if (value === undefined) delete env[name];
  }

  delete env.VITEST;
  delete env.VITEST_POOL_ID;
  delete env.VITEST_WORKER_ID;
  const bootId = randomUUID();
  const listener = pathToFileURL(path.join(HERE, "fixture-listener.mjs"));
  const controlled = options.controlledConversationHost;

  if (
    controlled &&
    (options.supervisorUrl !== "http://127.0.0.1:1" ||
      !/^\/private_receipt_[a-f0-9]{32}$/.test(
        new URL(options.databaseUrl).pathname,
      ) ||
      path.basename(options.runtimeRoot) !==
        new URL(options.databaseUrl).pathname.slice(1))
  ) {
    throw new Error(
      "Controlled transport requires a dedicated private browser fixture",
    );
  }

  listener.searchParams.set("bootId", bootId);
  const command = [
    process.execPath,
    "--import",
    ...(options.isolation?.driver.name === "bubblewrap"
      ? []
      : [FIXTURE_WATCHDOG, "--import"]),
    listener.href,
    "--import",
    TSX_LOADER,
    ...(controlled
      ? [
          "--import",
          path.join(WEB_DIR, "scripts/_register-shim.mjs"),
          "--import",
          path.join(HERE, "controlled-conversation-browser.ts"),
        ]
      : []),
    SERVER_ENTRY,
    "--loopback",
  ];
  const wrapped = options.isolation
    ? options.isolation.driver.wrap(
        command,
        options.isolation.deniedRoots,
        options.isolation.policy,
      )
    : { file: command[0], args: command.slice(1) };
  const startedAt = performance.now();
  const { child, logStart } = spawnWithFixtureLog(logFile, (logFd) =>
    spawn(wrapped.file, wrapped.args, {
      cwd: WEB_DIR,
      env:
        options.isolation?.driver.name === "bubblewrap"
          ? linuxOuterEnvironment(options.isolation.policy!, env)
          : env,
      stdio:
        options.isolation?.driver.name === "bubblewrap"
          ? ["ignore", logFd, logFd, "pipe"]
          : ["ignore", logFd, logFd],
      detached: true,
    }),
  );
  const application =
    options.isolation?.driver.name === "bubblewrap"
      ? observeLinuxApplication(child)
      : undefined;
  const startupDeadline = Date.now() + (options.startTimeoutMs ?? 120_000);

  const owned = await startOwnedFixture({
    logStart,
    invocation,
    child,
    role: "web",
    root: options.runtimeRoot,
    logFile,
    bootId: `${buildId}:${child.pid ?? -1}`,
    killGraceMs: 30_000,
    outcome: application?.outcome,
    ready: async (exited: Promise<number | null>) => {
      if (application)
        await waitForLinuxApplication(
          application,
          Math.max(1, startupDeadline - Date.now()),
        );
      await waitForLogin(
        url,
        Math.max(1, startupDeadline - Date.now()),
        exited,
        { bootId, logFile, offset: logStart, port },
      );

      return undefined;
    },
  });
  const { pid, exited, kill } = owned;

  logInvocation(invocation, "fixture-web-ready", {
    role: "web",
    caseName: process.env.MAISTER_TEST_CASE_NAME ?? "fixture",
    pid,
    buildId,
    durationMs: Math.round(performance.now() - startedAt),
  });
  const handle: RealWeb = {
    url,
    port,
    pid,
    buildId,
    logFile,
    options: { ...options, port },
    exited,
    outcome: owned.outcome,
    kill,
    stop: () => kill("SIGTERM"),
    logTail: (maxBytes = LOG_TAIL_BYTES) => owned.logTail(maxBytes),
    restart: async (overrides = {}) => {
      if (handle.options.isolation?.driver.name === "bubblewrap") {
        if (
          Object.hasOwn(overrides, "isolation") &&
          overrides.isolation !== handle.options.isolation
        )
          throw new IsolationPolicyError(
            "Linux web restart cannot replace or clear its isolation policy",
          );
        for (const key of [
          "runtimeRoot",
          "worktreesRoot",
          "databaseUrl",
          "supervisorUrl",
          "port",
        ] as const)
          if (
            Object.hasOwn(overrides, key) &&
            overrides[key] !== handle.options[key]
          )
            throw new IsolationPolicyError(
              `Linux web restart cannot change frozen ${key}`,
            );
      }
      await kill("SIGKILL");

      if (handle.options.isolation?.driver.name === "bubblewrap")
        return startRealWeb({ ...handle.options, ...overrides, logFile });

      return retryFixtureStart(() =>
        startRealWeb({ ...handle.options, ...overrides, logFile }),
      );
    },
  };

  return handle;
}

// A credentials sign-in over the production HTTP surface (Auth.js CSRF +
// callback), returning the cookie header an authenticated client sends.
export async function signInWithCredentials(
  url: string,
  credentials: { email: string; password: string },
): Promise<string> {
  const jar = new Map<string, string>();
  const absorb = (res: Response) => {
    for (const cookie of res.headers.getSetCookie()) {
      const [pair] = cookie.split(";");
      const eq = pair.indexOf("=");

      if (eq > 0) jar.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  };
  const cookieHeader = () =>
    [...jar.entries()].map(([name, value]) => `${name}=${value}`).join("; ");
  const csrf = await fetch(`${url}/api/auth/csrf`);

  absorb(csrf);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const callback = await fetch(`${url}/api/auth/callback/credentials`, {
    method: "POST",
    redirect: "manual",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      cookie: cookieHeader(),
    },
    body: new URLSearchParams({
      csrfToken,
      email: credentials.email,
      password: credentials.password,
    }),
  });

  absorb(callback);
  if (![200, 302].includes(callback.status)) {
    throw new Error(`credentials callback answered ${callback.status}`);
  }
  if (![...jar.keys()].some((name) => name.includes("session-token"))) {
    throw new Error("credentials sign-in did not establish a session cookie");
  }

  return cookieHeader();
}
