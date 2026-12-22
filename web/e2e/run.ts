import { spawn, type ChildProcess } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

import pino from "pino";

import {
  prepareE2eDatabase,
  prepareNativeCompanyBrainDatabase,
} from "./_seed/prepare-db";
import {
  plannedSelection,
  selectBrowserSeed,
  selectionArguments,
  verifySelection,
} from "./browser-selection";
import { createBrowserState } from "./owned-state";
import { childGraceMs, controllerGraceMs } from "./shutdown";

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
const E2E_INTERRUPTION_EXIT_CODES: Record<E2eShutdownSignal, number> = {
  SIGINT: 130,
  SIGTERM: 143,
};
const playwrightCli = createRequire(import.meta.url).resolve(
  "@playwright/test/cli",
);
const logger = pino({ name: "e2e-wrapper" });

export type E2eShutdownSignal = (typeof E2E_SHUTDOWN_SIGNALS)[number];

type E2eSignalProcess = Pick<NodeJS.Process, "off" | "once">;

export class E2eInvocationInterruptedError extends Error {
  readonly name = "E2eInvocationInterruptedError";

  constructor(readonly signal: E2eShutdownSignal) {
    super(`e2e invocation interrupted by ${signal}`);
  }
}

class E2eChildExitError extends Error {
  constructor(
    label: string,
    readonly code: number,
  ) {
    super(`${label} exited with code ${code}`);
  }
}

export function e2eFailureExitCode(error: unknown): number {
  if (error instanceof AggregateError)
    return e2eFailureExitCode(error.errors[0]);
  if (error instanceof E2eInvocationInterruptedError)
    return E2E_INTERRUPTION_EXIT_CODES[error.signal];

  return error instanceof E2eChildExitError ? error.code : 1;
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
  graceMs = childGraceMs,
  requestStop = signalPlaywrightProcessTree,
): Promise<void> {
  if (childHasExited(child)) return;

  requestStop(child, signal);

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
    // Browser journeys add their own package sources. Avoid an unrelated
    // remote Git refresh on boot that would also block application drain.
    MAISTER_DEFAULT_PACKAGE_SOURCES: "",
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

  return {
    invocation,
    environment: {
      ...invocationEnvironment,
      MAISTER_E2E_STATE_ROOT: await createBrowserState(invocation),
    },
  };
}

function runE2eChild(
  command: {
    program: string;
    args: readonly string[];
    label: string;
    requestStop?: typeof signalPlaywrightProcessTree;
  },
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
      void terminatePlaywrightChild(
        child,
        interruption,
        command.requestStop ? controllerGraceMs : childGraceMs,
        command.requestStop,
      ).catch((error: unknown) => {
        logger.error(
          {
            error: error instanceof Error ? error.message : String(error),
            pid: child.pid ?? null,
            signal: interruption,
          },
          "[FIX:e2e-shutdown] fixture process termination failed",
        );
        removeAbortListener();
        reject(
          new AggregateError(
            [
              new E2eInvocationInterruptedError(
                shutdownSignalFromAbortReason(signal?.reason),
              ),
              error,
            ],
            "E2E interruption and fixture termination failed",
          ),
        );
      });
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

export async function runE2eInvocation(
  arguments_: readonly string[],
  environment: NodeJS.ProcessEnv = process.env,
  signal?: AbortSignal,
): Promise<number> {
  const lane = worktreeLaneForE2eArguments(arguments_);
  const worktreesRoot = createTestWorktreesRoot(lane);
  let invocationError: unknown;
  let e2eInvocation: E2eInvocation | undefined;
  let testDatabase: StartedPostgresTestDb | undefined;
  let planned: Awaited<ReturnType<typeof plannedSelection>> | undefined;

  type Phase = "setup" | "collection" | "build" | "playwright" | "cleanup";
  const phaseMs: Partial<Record<Phase, number>> = {};
  let phase: Phase = "setup";
  let verified = false;
  let started = performance.now();

  // Discovery and result verification both contribute to collection.
  // Never report a zero for a phase the invocation did not reach.
  function enter(next: Phase): Phase {
    const now = performance.now();
    const previous = phase;

    phaseMs[previous] = (phaseMs[previous] ?? 0) + Math.round(now - started);
    started = now;
    phase = next;

    return previous;
  }

  try {
    throwIfE2eInvocationInterrupted(signal);
    e2eInvocation = await mintE2eInvocation(environment, lane);
    const { invocation } = e2eInvocation;
    const discovery = arguments_.some((argument) =>
      ["--list", "--help", "-h"].includes(argument),
    );
    // Config evaluation validates DB_URL even for collection. Never forward
    // a developer database or start a server for a metadata-only command.
    let databaseUrl = "postgresql://collection.invalid/metadata";

    logger.info(
      {
        invocationId: invocation.id,
        event: "browser-worktrees",
        worktreesRoot,
      },
      "browser worktree ownership",
    );
    const stateRoot = e2eInvocation.environment.MAISTER_E2E_STATE_ROOT;
    const args = selectionArguments(discovery ? [] : arguments_);

    if (!discovery) {
      const collectionEnvironment = buildE2ePlaywrightEnvironment(
        {
          ...environment,
          ...e2eInvocation.environment,
          MAISTER_E2E_SELECTION_PHASE: "discovery",
        },
        databaseUrl,
        worktreesRoot,
      );

      enter("collection");
      planned = await plannedSelection(stateRoot, () =>
        runE2eChild(
          {
            program: process.execPath,
            args: [playwrightCli, "test", ...args.discovery],
            label: "Playwright collection",
          },
          collectionEnvironment,
          signal,
          (child) =>
            registerSpawnedProcess(
              invocation,
              e2eProcessRecord(invocation, lane, "playwright"),
              child,
            ),
        ),
      );
      throwIfE2eInvocationInterrupted(signal);
      enter("setup");
      const seed = selectBrowserSeed(planned.owners);

      logger.info(
        { invocationId: invocation.id, seed, ...planned },
        "browser selection",
      );
      testDatabase = await startBarePostgresTestDb({
        databaseName: "maister_e2e",
        lane: "e2e",
        // Real recursive sessions can retain more output than the normal tmpfs.
        ...(seed === "native" ? { storage: "volume" } : {}),
      });
      throwIfE2eInvocationInterrupted(signal);

      const prepareDatabase =
        seed === "native"
          ? prepareNativeCompanyBrainDatabase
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
          async (child) => {
            await registerSpawnedProcess(
              invocation,
              e2eProcessRecord(invocation, lane, "fixture"),
              child,
            );
            logger.info(
              {
                event: "browser-preparation",
                invocationId: invocation.id,
                childPid: child.pid,
                label,
              },
              "registered browser preparation child",
            );
          },
        );

        if (code !== 0) throw new E2eChildExitError(label, code);
      });
      throwIfE2eInvocationInterrupted(signal);
      databaseUrl = testDatabase.databaseUrl;
    }

    const childEnvironment = {
      ...buildE2ePlaywrightEnvironment(environment, databaseUrl, worktreesRoot),
      ...e2eInvocation.environment,
      MAISTER_E2E_SELECTION_PHASE: "execution",
    };

    // Keep compilation outside Playwright's server readiness deadline.
    if (!discovery) {
      enter("build");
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
        invocationError = new E2eChildExitError(
          "Production Web build",
          buildExit,
        );

        return buildExit;
      }
      throwIfE2eInvocationInterrupted(signal);
    }

    enter("playwright");
    const playwrightExit = await runE2eChild(
      {
        program: process.execPath,
        args: [
          playwrightCli,
          "test",
          ...(discovery ? arguments_ : args.execution),
        ],
        label: "Playwright",
        // Playwright's SigIntWatcher drains workers and stops the owned server.
        // Keep the outer exit code tied to the original interruption.
        requestStop: (controller) => {
          controller.kill("SIGINT");
        },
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
      invocationError = new E2eChildExitError("Playwright", playwrightExit);

    if (playwrightExit === 0 && planned) {
      enter("collection");
      await verifySelection(stateRoot, planned);
      verified = true;
    }

    return playwrightExit;
  } catch (error) {
    invocationError = error;

    throw error;
  } finally {
    const lastPhase = enter("cleanup");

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

    phaseMs.cleanup = Math.round(performance.now() - started);

    if (environment.MAISTER_TEST_CI_RECEIPT === "1" && e2eInvocation) {
      const { invocation } = e2eInvocation;

      try {
        await writeFile(
          path.join(invocation.directory, "browser.json"),
          JSON.stringify({
            invocation: invocation.id,
            observation: environment.MAISTER_TEST_OBSERVATION_ID,
            phaseMs,
            phase: !verified
              ? lastPhase
              : cleanupErrors.length
                ? "cleanup"
                : "complete",
            files: planned?.owners ?? null,
            digest: planned?.digest ?? null,
            selected: planned?.count ?? null,
            cleanupErrors: cleanupErrors.length,
          }),
          { flag: "wx", mode: 0o600 },
        );
      } catch (error) {
        cleanupErrors.push(error);
      }
    }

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
          {
            exitCode: e2eFailureExitCode(error),
            error: error instanceof Error ? error.message : String(error),
            causes:
              error instanceof AggregateError
                ? error.errors
                    .slice(0, 8)
                    .map((cause: unknown) =>
                      cause instanceof E2eChildExitError
                        ? cause.message
                        : cause instanceof Error
                          ? cause.name
                          : "unknown",
                    )
                : undefined,
          },
          "e2e wrapper failed",
        );
        process.stderr.write("e2e wrapper failed; inspect preceding logs\n");
        process.exitCode = e2eFailureExitCode(error);
      },
    )
    .finally(removeShutdownSignals);
}
