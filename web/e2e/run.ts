import { spawn, type ChildProcess } from "node:child_process";
import { readFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import pino from "pino";

import {
  prepareE2eDatabase,
  prepareNativeCompanyBrainDatabase,
  prepareSpacesDatabase,
} from "./_seed/prepare-db";

import {
  cleanupTestWorktrees,
  createTestWorktreesRoot,
  type TestWorktreeLane,
} from "@/test-support/worktree-test-root";
import {
  startBarePostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";
import {
  createInvocation,
  fixtureProcessEnvironment,
  registerProcess,
  registerSpawnedProcess,
  removeInvocationContainers,
  removeInvocationRoots,
  FIXTURE_WATCHDOG,
  releaseInvocation,
  sweepInvocation,
  type Invocation,
  type ProcessRole,
} from "@/test-support/process-invocation";

const E2E_SHUTDOWN_SIGNALS = ["SIGINT", "SIGTERM"] as const;
const PLAYWRIGHT_SHUTDOWN_GRACE_MS = 5_000;
const E2E_INTERRUPTION_EXIT_CODES: Record<E2eShutdownSignal, number> = {
  SIGINT: 130,
  SIGTERM: 143,
};
const logger = pino({ name: "e2e-wrapper" });

export type E2eShutdownSignal = (typeof E2E_SHUTDOWN_SIGNALS)[number];

type E2eSignalProcess = Pick<NodeJS.Process, "off" | "once">;

export class E2eInvocationInterruptedError extends Error {
  readonly name = "E2eInvocationInterruptedError";

  constructor(readonly signal: E2eShutdownSignal) {
    super(`e2e invocation interrupted by ${signal}`);
  }
}

function shutdownSignalFromAbortReason(reason: unknown): E2eShutdownSignal {
  return reason === "SIGINT" ? "SIGINT" : "SIGTERM";
}

function childHasExited(child: ChildProcess): boolean {
  return child.exitCode !== null || child.signalCode !== null;
}

function signalPlaywrightProcessTree(
  child: ChildProcess,
  signal: NodeJS.Signals,
): void {
  if (process.platform !== "win32" && child.pid !== undefined) {
    process.kill(-child.pid, signal);

    return;
  }

  child.kill(signal);
}

function waitForChildExit(
  child: ChildProcess,
  timeoutMs: number,
): Promise<boolean> {
  if (childHasExited(child)) return Promise.resolve(true);

  return new Promise<boolean>((resolve) => {
    const finish = (exited: boolean) => {
      clearTimeout(timer);
      child.off("error", onError);
      child.off("exit", onExit);
      resolve(exited);
    };
    const onError = () => finish(true);
    const onExit = () => finish(true);
    const timer = setTimeout(() => finish(false), timeoutMs);

    child.once("error", onError);
    child.once("exit", onExit);
  });
}

export async function terminatePlaywrightChild(
  child: ChildProcess,
  signal: E2eShutdownSignal,
  graceMs = PLAYWRIGHT_SHUTDOWN_GRACE_MS,
): Promise<void> {
  if (childHasExited(child)) return;

  signalPlaywrightProcessTree(child, signal);

  if (await waitForChildExit(child, graceMs)) return;

  signalPlaywrightProcessTree(child, "SIGKILL");

  if (await waitForChildExit(child, graceMs)) return;

  throw new Error(
    `Playwright process group did not exit after ${signal} and SIGKILL`,
  );
}

function throwIfE2eInvocationInterrupted(
  signal: AbortSignal | undefined,
): void {
  if (!signal?.aborted) return;

  throw new E2eInvocationInterruptedError(
    shutdownSignalFromAbortReason(signal.reason),
  );
}

export function installE2eShutdownSignals(
  controller: AbortController,
  signalProcess: E2eSignalProcess = process,
): () => void {
  const handlers = E2E_SHUTDOWN_SIGNALS.map((signal) => {
    const handler = () => {
      logger.warn({ signal }, "[FIX:e2e-shutdown] shutdown requested");
      controller.abort(signal);
    };

    signalProcess.once(signal, handler);

    return { handler, signal };
  });

  return () => {
    for (const { handler, signal } of handlers) {
      signalProcess.off(signal, handler);
    }
  };
}

/**
 * The env the migrations AND the seeder run under.
 *
 * `MAISTER_WORKTREES_ROOT` belongs here as much as in the Playwright env: the
 * seeder builds real git worktrees for the fixtures that need one, and the
 * lifecycle service will only REMOVE a worktree that lives under the root
 * `worktreesRoot()` reports. Passing it to Playwright alone left the seeder
 * writing to a different place than the app would accept, so archive and drop
 * answered `409 PRECONDITION "worktreePath is outside allowed root"` — which a
 * spec waiting on a 200 can only observe as a timeout.
 */
export function buildE2eMigrationEnvironment(
  environment: NodeJS.ProcessEnv,
  databaseUrl: string,
  worktreesRoot = createTestWorktreesRoot("e2e"),
): NodeJS.ProcessEnv {
  return {
    ...environment,
    DB_URL: databaseUrl,
    NODE_ENV: "test",
    MAISTER_WORKTREES_ROOT: worktreesRoot,
  };
}

export function buildE2ePlaywrightEnvironment(
  environment: NodeJS.ProcessEnv,
  databaseUrl: string,
  worktreesRoot = createTestWorktreesRoot("e2e"),
): NodeJS.ProcessEnv {
  const childEnvironment = {
    ...environment,
    DB_URL: databaseUrl,
    MAISTER_WORKTREES_ROOT: worktreesRoot,
  };

  Reflect.deleteProperty(childEnvironment, "NODE_ENV");

  return childEnvironment;
}

function worktreeLaneForE2eArguments(
  arguments_: readonly string[],
): TestWorktreeLane {
  const live = arguments_.some((argument) =>
    [
      "playwright.live.config.ts",
      "playwright.studio-catalog.config.ts",
    ].includes(argument),
  );

  return live ? "e2e-live" : "e2e";
}

type E2eInvocation = {
  invocation: Invocation;
  environment: Record<string, string>;
};

function e2eProcessRecord(
  invocation: Invocation,
  lane: TestWorktreeLane,
  role: ProcessRole,
) {
  return {
    role,
    caseName: lane,
    rootRole: "invocation",
    root: null,
    bootId: invocation.id,
    logFile: null,
  };
}

/**
 * The lane's process-ownership invocation, minted here and never adopted from
 * the caller: a caller's ID may be shared, and this wrapper's final sweep kills
 * whatever carries it. Every process Playwright starts inherits the tag, which
 * is what lets a fixture such as the real supervisor register what it spawns
 * and the sweep find whatever outlives the run.
 */
async function mintE2eInvocation(
  environment: NodeJS.ProcessEnv,
  lane: TestWorktreeLane,
): Promise<E2eInvocation> {
  const invocation = await createInvocation(
    path.join(environment.MAISTER_TEST_EVIDENCE_DIR ?? tmpdir(), "maister-e2e"),
  );
  const invocationEnvironment = await fixtureProcessEnvironment(invocation);

  await registerProcess(
    invocation,
    e2eProcessRecord(invocation, lane, "runner"),
    process.pid,
  );
  logger.info(
    { invocationId: invocation.id, ledger: invocation.directory, lane },
    "e2e invocation minted",
  );

  return { invocation, environment: invocationEnvironment };
}

function runE2eChild(
  command: { program: string; args: readonly string[]; label: string },
  environment: NodeJS.ProcessEnv,
  signal: AbortSignal | undefined,
  registerChild: (child: ChildProcess) => Promise<unknown>,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const child = spawn(command.program, command.args, {
      detached: process.platform !== "win32",
      env: environment,
      stdio: "inherit",
    });
    let interruption: E2eShutdownSignal | undefined;

    const removeAbortListener = () => {
      signal?.removeEventListener("abort", onAbort);
    };
    const onAbort = () => {
      if (interruption !== undefined) return;

      interruption = shutdownSignalFromAbortReason(signal?.reason);
      logger.warn(
        {
          pid: child.pid ?? null,
          signal: interruption,
          command: command.label,
        },
        "[FIX:e2e-shutdown] stopping fixture process group before database teardown",
      );
      void terminatePlaywrightChild(child, interruption).catch(
        (error: unknown) => {
          logger.error(
            {
              error: error instanceof Error ? error.message : String(error),
              pid: child.pid ?? null,
              signal: interruption,
            },
            "[FIX:e2e-shutdown] fixture process termination failed",
          );
        },
      );
    };

    child.once("error", (error) => {
      removeAbortListener();
      reject(error);
    });
    child.once("exit", (code, signal) => {
      removeAbortListener();

      if (interruption !== undefined) {
        reject(new E2eInvocationInterruptedError(interruption));

        return;
      }

      if (signal !== null) {
        reject(new Error(`${command.label} exited from signal ${signal}`));

        return;
      }

      resolve(code ?? 1);
    });

    if (signal?.aborted) {
      onAbort();
    } else {
      signal?.addEventListener("abort", onAbort, { once: true });
    }

    // A child whose ownership cannot be verified must not run unwatched; the
    // caller's terminal sweep reaps it by its tag. When the child has already
    // exited, its exit settled this promise first, so the real outcome wins.
    void registerChild(child).catch((error: unknown) => {
      removeAbortListener();
      reject(error);
    });
  });
}

// Only the reviewed setup + authed Spaces combination has a narrow seed.
// A file argument is a regex in Playwright, so confirm what actually matched.
async function collectSpacesSelection(
  args: readonly string[],
  environment: NodeJS.ProcessEnv,
  invocation: Invocation,
  signal: AbortSignal | undefined,
): Promise<void> {
  const file = path.join(invocation.directory, "spaces-selection.json");
  const code = await runE2eChild(
    {
      program: "pnpm",
      args: [
        "exec",
        "playwright",
        "test",
        ...args,
        "--list",
        "--reporter=json",
      ],
      label: "Spaces collection",
    },
    { ...environment, PLAYWRIGHT_JSON_OUTPUT_FILE: file },
    signal,
    (child) =>
      registerSpawnedProcess(
        invocation,
        e2eProcessRecord(invocation, "e2e", "playwright"),
        child,
      ),
  );

  if (code !== 0) throw new Error(`Spaces collection exited with code ${code}`);
  const report: {
    suites: Array<{
      file: string;
      specs: Array<{ tests: Array<{ projectName: string }> }>;
      suites?: unknown[];
    }>;
  } = JSON.parse(await readFile(file, "utf8"));

  await unlink(file);
  const owners = new Set<string>();

  for (const suite of report.suites) {
    if (suite.suites?.length) throw new Error("Unmapped nested Spaces suite");
    for (const spec of suite.specs) {
      for (const test of spec.tests)
        owners.add(`${test.projectName}/${suite.file}`);
    }
  }
  if (
    owners.size !== 2 ||
    !owners.has("setup/auth.setup.ts") ||
    !owners.has("authed/spaces-delivery.spec.ts")
  )
    throw new Error(
      "Unexpected Playwright selection for the Spaces fixture set",
    );
}

export async function runE2eInvocation(
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<number> {
  const lane = worktreeLaneForE2eArguments(arguments_);
  const worktreesRoot = createTestWorktreesRoot(lane);
  const nativeCompanyBrain = arguments_.some((argument) =>
    [
      "live-company-brain-specialists.spec.ts",
      "live-stand-specialists.spec.ts",
    ].includes(path.basename(argument)),
  );
  let invocationError: unknown;
  let e2eInvocation: E2eInvocation | undefined;
  let testDatabase: StartedPostgresTestDb | undefined;

  try {
    e2eInvocation = await mintE2eInvocation(environment, lane);
    const { invocation } = e2eInvocation;
    const discovery = arguments_.some((argument) =>
      ["--list", "--help", "-h"].includes(argument),
    );
    // Config evaluation validates DB_URL even for collection. Never forward
    // a developer database or start a server for a metadata-only command.
    let databaseUrl = "postgresql://collection.invalid/metadata";

    if (!discovery) {
      const spacesOnly =
        arguments_[0] === "e2e/spaces-delivery.spec.ts" &&
        (arguments_.length === 1 ||
          (arguments_.length === 3 && arguments_[1] === "--grep"));

      if (spacesOnly) {
        await collectSpacesSelection(
          arguments_,
          buildE2ePlaywrightEnvironment(
            { ...environment, ...e2eInvocation.environment },
            databaseUrl,
            worktreesRoot,
          ),
          invocation,
          signal,
        );
        throwIfE2eInvocationInterrupted(signal);
      }
      testDatabase = await startBarePostgresTestDb({
        databaseName: "maister_e2e",
        lane: "e2e",
        // Real recursive sessions can retain more output than the normal tmpfs.
        ...(nativeCompanyBrain ? { storage: "volume" } : {}),
      });
      throwIfE2eInvocationInterrupted(signal);

      const prepareDatabase = nativeCompanyBrain
        ? prepareNativeCompanyBrainDatabase
        : spacesOnly
          ? prepareSpacesDatabase
          : prepareE2eDatabase;

      const migrationEnvironment = buildE2eMigrationEnvironment(
        { ...environment, ...e2eInvocation.environment },
        testDatabase.databaseUrl,
        worktreesRoot,
      );

      await prepareDatabase(async (args, label) => {
        throwIfE2eInvocationInterrupted(signal);
        const code = await runE2eChild(
          {
            program: process.execPath,
            args: ["--import", FIXTURE_WATCHDOG, "--import", "tsx", ...args],
            label,
          },
          migrationEnvironment,
          signal,
          (child) =>
            registerSpawnedProcess(
              invocation,
              e2eProcessRecord(invocation, lane, "fixture"),
              child,
            ),
        );

        if (code !== 0) throw new Error(`${label} exited with code ${code}`);
      });
      throwIfE2eInvocationInterrupted(signal);
      databaseUrl = testDatabase.databaseUrl;
    }

    const childEnvironment = {
      ...buildE2ePlaywrightEnvironment(environment, databaseUrl, worktreesRoot),
      ...e2eInvocation.environment,
    };

    // Keep compilation outside Playwright's server readiness deadline.
    if (!discovery) {
      const buildExit = await runE2eChild(
        {
          program: process.execPath,
          args: ["--import", "tsx", "e2e/build-web.ts"],
          label: "Production Web build",
        },
        childEnvironment,
        signal,
        (child) =>
          registerSpawnedProcess(
            invocation,
            e2eProcessRecord(invocation, lane, "build"),
            child,
          ),
      );

      if (buildExit !== 0) {
        invocationError = new Error(
          `Production Web build exited with code ${buildExit}`,
        );

        return buildExit;
      }
      throwIfE2eInvocationInterrupted(signal);
    }

    const playwrightExit = await runE2eChild(
      {
        program: "pnpm",
        args: ["exec", "playwright", "test", ...arguments_],
        label: "Playwright",
      },
      childEnvironment,
      signal,
      (child) =>
        registerSpawnedProcess(
          invocation,
          e2eProcessRecord(invocation, lane, "playwright"),
          child,
        ),
    );

    if (playwrightExit !== 0)
      invocationError = new Error(
        `Playwright exited with code ${playwrightExit}`,
      );

    return playwrightExit;
  } catch (error) {
    invocationError = error;

    throw error;
  } finally {
    // Retire processes before touching Git; linked worktrees still need their
    // registered parent repositories. Database teardown remains reachable even
    // when quiescence or either root cleanup fails.
    const invocationCleanupErrors =
      e2eInvocation === undefined
        ? []
        : await releaseInvocation(e2eInvocation.invocation, "e2e invocation", {
            sweepInvocation,
            removeInvocationContainers,
            removeInvocationRoots: (invocation) =>
              removeInvocationRoots(invocation, () =>
                cleanupTestWorktrees(worktreesRoot),
              ),
          }).catch((error: unknown) => [error]);
    const cleanupOperations: Promise<unknown>[] = [];

    if (e2eInvocation === undefined)
      cleanupOperations.push(cleanupTestWorktrees(worktreesRoot));

    if (testDatabase !== undefined) {
      cleanupOperations.push(testDatabase.stop());
    }

    const cleanupResults = await Promise.allSettled(cleanupOperations);
    const cleanupErrors = [
      ...invocationCleanupErrors,
      ...cleanupResults.flatMap((result) =>
        result.status === "rejected" ? [result.reason] : [],
      ),
    ];

    if (cleanupErrors.length > 0) {
      if (invocationError !== undefined) {
        throw new AggregateError(
          [invocationError, ...cleanupErrors],
          "e2e invocation and cleanup failed",
        );
      }

      if (cleanupErrors.length === 1) {
        throw cleanupErrors[0];
      }

      throw new AggregateError(cleanupErrors, "e2e cleanup failed");
    }
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const controller = new AbortController();
  const removeShutdownSignals = installE2eShutdownSignals(controller);

  void runE2eInvocation(process.argv.slice(2), process.env, controller.signal)
    .then(
      (code) => {
        process.exitCode = code;
      },
      (error: unknown) => {
        if (error instanceof E2eInvocationInterruptedError) {
          process.exitCode = E2E_INTERRUPTION_EXIT_CODES[error.signal];

          return;
        }

        logger.error(
          { error: error instanceof Error ? error.message : String(error) },
          "e2e wrapper failed",
        );
        process.stderr.write("e2e wrapper failed; inspect preceding logs\n");
        process.exitCode = 1;
      },
    )
    .finally(removeShutdownSignals);
}
