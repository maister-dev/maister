import type { SmokeResult } from "../src/adapter-smoke";
import type { ExecutorAgent, RunnerLaunch } from "../src/types";

import { readFile } from "node:fs/promises";

import { listAdapterRuntimes } from "../src/adapter-registry";
import { errorMessage, runConversationSmoke, runNamedRunnerSmoke, smokeAdapter } from "../src/adapter-smoke";
import { installedConversationHostKey } from "../src/adapter-smoke-conversation-host";
import { SMOKE_REQUIRED_ADAPTERS, invalidateAdapterReadOnlySmokeCache, writeAdapterSmokeCache } from "../src/adapter-smoke-cache";
import { withSqliteFileLock as withAdapterSmokeCacheLock } from "../src/sqlite-file-lock";
import { RunnerLaunchSchema } from "../src/types";

export { smokeAdapter, summarizeCapabilityEnforcementProbe } from "../src/adapter-smoke";

type CliArgs = {
  readonly adapters: ExecutorAgent[];
  readonly cachePath?: string;
  readonly readOnlySession: boolean;
  readonly capabilityEnforcement: boolean;
  readonly runnerPath?: string;
  readonly conversationPath?: string;
  readonly runner?: RunnerLaunch;
};

function allAdapters(): ExecutorAgent[] {
  return listAdapterRuntimes().map((runtime) => runtime.id);
}

export function defaultSmokeAdapters(): ExecutorAgent[] {
  return [...SMOKE_REQUIRED_ADAPTERS];
}

export function parseArgs(
  argv: readonly string[] = process.argv.slice(2),
): CliArgs {
  const requested: string[] = [];
  let cachePath: string | undefined;
  let readOnlySession = false;
  let capabilityEnforcement = false;
  let runnerPath: string | undefined;
  let conversationPath: string | undefined;

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];

    if (value === "--conversation") {
      if (conversationPath || !argv[index + 1] || argv[index + 1]?.startsWith("--"))
        throw new Error("--conversation requires one effective isolation policy JSON path");
      conversationPath = argv[index + 1];
      index += 1;

      continue;
    }

    if (value === "--runner") {
      runnerPath = argv[index + 1];
      if (!runnerPath)
        throw new Error("--runner requires a RunnerLaunch JSON path");
      index += 1;

      continue;
    }

    if (value === "--cache") {
      const path = argv[index + 1];

      if (!path) throw new Error("--cache requires a file path");
      cachePath = path;
      index += 1;

      continue;
    }

    if (value === "--read-only-session") {
      readOnlySession = true;

      continue;
    }

    if (value === "--capability-enforcement") {
      capabilityEnforcement = true;

      continue;
    }

    requested.push(value);
  }

  if (conversationPath && (readOnlySession || capabilityEnforcement || !runnerPath ||
      !(cachePath ?? process.env.MAISTER_ADAPTER_SMOKE_CACHE_PATH) ||
      requested.length !== 1 || requested[0] !== "claude")) {
    throw new Error("--conversation requires --cache, --runner and only claude");
  }

  if (readOnlySession && capabilityEnforcement) {
    throw new Error(
      "--read-only-session and --capability-enforcement cannot be combined in a single run",
    );
  }

  if (requested.length === 0) {
    return {
      adapters: defaultSmokeAdapters(),
      cachePath: cachePath ?? process.env.MAISTER_ADAPTER_SMOKE_CACHE_PATH,
      readOnlySession,
      capabilityEnforcement,
      runnerPath,
    };
  }

  const valid = new Set(allAdapters());

  return {
    adapters: requested.map((value) => {
      if (!valid.has(value as ExecutorAgent)) {
        throw new Error(
          `Unknown adapter "${value}". Expected one of: ${allAdapters().join(", ")}`,
        );
      }

      return value as ExecutorAgent;
    }),
    cachePath: cachePath ?? process.env.MAISTER_ADAPTER_SMOKE_CACHE_PATH,
    readOnlySession,
    capabilityEnforcement,
    runnerPath,
    conversationPath,
  };
}

async function smokeAndCache(args: CliArgs): Promise<SmokeResult[]> {
  if (args.runner && args.cachePath && !args.readOnlySession && !args.capabilityEnforcement) {
    if (args.adapters.length !== 1 || args.adapters[0] !== args.runner.adapter)
      throw new Error("Select the same named adapter as the runner profile");
    const result = await runNamedRunnerSmoke(args.runner, args.cachePath);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return [result];
  }
  const cache = args.cachePath;
  const results: SmokeResult[] = [];

  for (const adapter of args.adapters) {
    if (cache && args.readOnlySession && !args.capabilityEnforcement) {
      await withAdapterSmokeCacheLock(cache, () => invalidateAdapterReadOnlySmokeCache(cache, adapter));
    }

    const result = await smokeAdapter(adapter, {
      readOnlySession: args.readOnlySession,
      capabilityEnforcement: args.capabilityEnforcement,
      runner: args.runner,
    });

    results.push(result);
  }

  for (const result of results) {
    process.stdout.write(`${JSON.stringify(result)}\n`);
  }

  if (cache) {
    await withAdapterSmokeCacheLock(cache, () => writeAdapterSmokeCache(
      cache,
      results.map((result) => ({
        adapter: result.adapter,
        status: result.status,
        ...(result.reason ? { reason: result.reason } : {}),
        ...(result.protocolVersion
          ? { protocolVersion: result.protocolVersion }
          : {}),
        ...(result.readOnlySession
          ? { readOnlySession: result.readOnlySession }
          : {}),
        ...(result.capabilityEnforcement
          ? { capabilityEnforcement: result.capabilityEnforcement }
          : {}),
        ...(result.steering ? { steering: result.steering } : {}),
      })),
    ));
  }

  return results;
}

async function main(): Promise<void> {
  const parsed = parseArgs();
  const { cachePath, conversationPath, runnerPath } = parsed;
  if (conversationPath && runnerPath && cachePath) {
    const result = await runConversationSmoke(cachePath, async () => ({
      hostKey: installedConversationHostKey(),
      runner: JSON.parse(await readFile(runnerPath, "utf8")),
      policy: JSON.parse(await readFile(conversationPath, "utf8")),
    }));

    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (result.status !== "ok") process.exitCode = 1;

    return;
  }
  const runner = parsed.runnerPath
    ? RunnerLaunchSchema.parse(
        JSON.parse(await readFile(parsed.runnerPath, "utf8")),
      )
    : undefined;

  if (
    runner &&
    (parsed.adapters.length !== 1 || parsed.adapters[0] !== runner.adapter)
  ) {
    throw new Error("--runner requires exactly its matching adapter argument");
  }
  const args: CliArgs = { ...parsed, runner };
  const namedOnly = runner && !args.readOnlySession && !args.capabilityEnforcement;
  const results = args.cachePath && !namedOnly
    ? await withAdapterSmokeCacheLock(args.cachePath + ".generic", () => smokeAndCache(args))
    : await smokeAndCache(args);

  if (
    results.some(
      (result) =>
        result.status === "error" ||
        result.readOnlySession?.status === "error" ||
        result.capabilityEnforcement?.status === "error",
    )
  ) {
    process.exitCode = 1;
  }
}

if (import.meta.main && /\/smoke-acp-adapter\.(?:ts|mjs)$/u.test(new URL(import.meta.url).pathname)) {
  main().catch((err) => {
    const message = process.argv.includes("--conversation")
      ? "Conversation probe failed. Check host installation, adapter, runner and isolation policy."
      : errorMessage(err);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}
