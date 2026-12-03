import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, open, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout } from "node:timers/promises";
import { promisify } from "node:util";

import {
  startOwnedFixture,
  type OwnedFixture,
} from "@/test-support/owned-fixture";
import {
  startBarePostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  FIXTURE_WATCHDOG,
  fixtureProcessEnvironment,
  invocationFromEnvironment,
} from "@/test-support/process-invocation";
import { freePort } from "@/test-support/real-supervisor";

const exec = promisify(execFile);
const minimalEnv = {
  NODE_ENV: "test" as const,
  PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
  GIT_TERMINAL_PROMPT: "0",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
};

export async function startDisposableDeployment(repo: string) {
  const invocation = invocationFromEnvironment();

  if (!invocation)
    throw new Error("Disposable deployment requires a test invocation");
  const web = join(repo, "web");
  const git = { cwd: repo, env: minimalEnv, encoding: "utf8" as const };

  const { stdout: changes } = await exec(
    "git",
    ["status", "--porcelain", "--untracked-files=normal"],
    git,
  );

  if (changes.trim())
    throw new Error("Deployment source checkout must be clean");
  const { stdout } = await exec("git", ["rev-parse", "HEAD"], git);
  const version = (
    await readFile(join(web, ".next", "BUILD_ID"), "utf8")
  ).trim();
  const ref = stdout.trim();

  if (!/^[a-f0-9]{40}$/u.test(ref) || !/^[\w-]{1,128}$/u.test(version)) {
    throw new Error(
      "A clean pinned checkout and production Web build are required",
    );
  }
  const assetPath = `/_next/static/${version}/_buildManifest.js`;
  const asset = await readFile(
    join(web, ".next", "static", version, "_buildManifest.js"),
  );
  const digest = createHash("sha256")
    .update(version)
    .update(asset)
    .digest("hex");
  const port = await freePort();
  const root = await mkdtemp(join(tmpdir(), "maister-space-platform-"));
  const origin = `http://127.0.0.1:${port}`;
  const logPath = join(root, "web.log");
  let live: OwnedFixture | undefined;
  let database: StartedPostgresTestDb | undefined;

  async function stop() {
    try {
      await live?.kill("SIGTERM");
    } finally {
      try {
        await database?.stop();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    }
  }

  async function readback(): Promise<string> {
    const response = await fetch(`${origin}${assetPath}`, {
      redirect: "error",
      signal: AbortSignal.timeout(2500),
    });

    if (!response.ok)
      throw new Error(`Pinned build asset returned ${response.status}`);

    return createHash("sha256")
      .update(version)
      .update(Buffer.from(await response.arrayBuffer()))
      .digest("hex");
  }

  try {
    database = await startBarePostgresTestDb({
      databaseName: "release_platform",
    });
    const env = {
      ...minimalEnv,
      NODE_ENV: "production" as const,
      PORT: String(port),
      DB_URL: database.databaseUrl,
      AUTH_SECRET: "disposable-qualification-only",
      AUTH_TRUST_HOST: "true",
      MAISTER_RUNTIME_ROOT: join(root, "runtime"),
      MAISTER_WORKTREES_ROOT: join(root, "worktrees"),
      MAISTER_API_BASE_URL: origin,
      MAISTER_SUPERVISOR_URL: "http://127.0.0.1:1",
      MAISTER_SCHEDULER_TIMER_ENABLED: "false",
      MAISTER_DEFAULT_PACKAGE_SOURCES: "",
    };

    for (const args of [
      [
        "--import",
        "tsx",
        "--import",
        "./scripts/_register-shim.mjs",
        "lib/db/migrate.ts",
      ],
      ["--import", "tsx", "--import", "./scripts/_register-shim.mjs", "lib/db/migrate-brain.ts"],
    ]) {
      await exec(process.execPath, args, { cwd: web, env, timeout: 45_000 });
    }
    const log = await open(logPath, "a");
    const processWeb = spawn(
      process.execPath,
      ["--import", FIXTURE_WATCHDOG, "--import", "tsx", "server.ts"],
      {
        cwd: web,
        env: { ...env, ...(await fixtureProcessEnvironment(invocation)) },
        detached: true,
        stdio: ["ignore", log.fd, log.fd],
      },
    );

    await log.close();
    live = await startOwnedFixture({
      invocation,
      child: processWeb,
      role: "web",
      root: env.MAISTER_RUNTIME_ROOT,
      logFile: logPath,
      bootId: `${version}:${processWeb.pid ?? -1}`,
      killGraceMs: 30_000,
      ready: async () => {
        const readyBy = Date.now() + 30_000;
        let last: unknown;

        while (Date.now() < readyBy && processWeb.exitCode === null) {
          try {
            const login = await fetch(`${origin}/login`, {
              signal: AbortSignal.timeout(2500),
            });

            if (login.ok && (await readback()) === digest) return undefined;
          } catch (error) {
            last = error;
          }
          await setTimeout(250);
        }
        throw new Error("Pinned Web deployment was not ready", { cause: last });
      },
    });

    return { ref, digest, readback, stop };
  } catch (error) {
    await stop();
    throw error;
  }
}
