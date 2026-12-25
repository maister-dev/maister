import type { ChildProcess, SpawnOptions } from "node:child_process";
import type {
  Invocation,
  InvocationReclaimers,
} from "@/test-support/process-invocation";

import { EventEmitter } from "node:events";
import { tmpdir } from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  cleanupTestWorktrees: vi.fn(async () => undefined),
  createInvocation: vi.fn(async (_directory: string) => ({
    id: "minted-invocation",
    directory: "/tmp/maister-e2e/processes/minted-invocation",
  })),
  createTestWorktreesRoot: vi.fn(
    () => "/tmp/maister-test-worktrees/e2e/invocation",
  ),
  fixtureProcessEnvironment: vi.fn(async () => ({
    MAISTER_TEST_WORKTREE_INVOCATION_ID: "minted-invocation",
    MAISTER_TEST_PROCESS_LEDGER: "/tmp/maister-e2e/processes/minted-invocation",
    MAISTER_TEST_PROCESS_OWNER: '{"pid":1}',
    MAISTER_TEST_PROCESS_PARENT: '{"pid":1}',
  })),
  plannedSelection: vi.fn(async () => ({
    owners: ["setup/auth.setup.ts", "authed/flow-editor.spec.ts"],
  })),
  prepareE2eDatabase: vi.fn(),
  prepareNativeCompanyBrainDatabase: vi.fn(),
  registerProcess: vi.fn(async () => undefined),
  registerSpawnedProcess: vi.fn(async () => undefined),
  removeInvocationContainers: vi.fn(async () => []),
  removeInvocationRoots: vi.fn(
    async (
      _invocation: Invocation,
      beforeRootRemoval?: () => Promise<void>,
    ) => {
      await beforeRootRemoval?.();
    },
  ),
  sweepInvocation: vi.fn(async () => []),
  releaseInvocation: vi.fn(
    async (
      invocation: Invocation,
      _subject: string,
      reclaimers?: InvocationReclaimers,
    ): Promise<unknown[]> => {
      try {
        await reclaimers?.removeInvocationRoots(invocation);

        return [];
      } catch (error) {
        return [error];
      }
    },
  ),
  spawn: vi.fn(),
  spawnBuild: vi.fn(),
  startBarePostgresTestDb: vi.fn(),
}));

vi.mock("node:child_process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:child_process")>();

  return {
    ...actual,
    spawn: (program: string, args: readonly string[], options: SpawnOptions) =>
      args.includes("e2e/build-web.ts")
        ? mocks.spawnBuild(program, args, options)
        : mocks.spawn(program, args, options),
  };
});

vi.mock("@/test-support/pg-container", () => ({
  startBarePostgresTestDb: mocks.startBarePostgresTestDb,
}));

vi.mock("@/test-support/process-invocation", () => ({
  FIXTURE_WATCHDOG: "/fixture-watchdog.mjs",
  createInvocation: mocks.createInvocation,
  fixtureProcessEnvironment: mocks.fixtureProcessEnvironment,
  registerProcess: mocks.registerProcess,
  registerSpawnedProcess: mocks.registerSpawnedProcess,
  removeInvocationContainers: mocks.removeInvocationContainers,
  removeInvocationRoots: mocks.removeInvocationRoots,
  releaseInvocation: mocks.releaseInvocation,
  sweepInvocation: mocks.sweepInvocation,
}));

vi.mock("@/test-support/worktree-test-root", () => ({
  cleanupTestWorktrees: mocks.cleanupTestWorktrees,
  createTestWorktreesRoot: mocks.createTestWorktreesRoot,
}));

vi.mock("../browser-selection", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../browser-selection")>()),
  plannedSelection: mocks.plannedSelection,
  verifySelection: async () => undefined,
}));

vi.mock("../owned-state", () => ({
  createBrowserState: async () => "/tmp/owned-browser-state",
}));

vi.mock("../_seed/prepare-db", () => ({
  prepareE2eDatabase: mocks.prepareE2eDatabase,
  prepareNativeCompanyBrainDatabase: mocks.prepareNativeCompanyBrainDatabase,
}));

import { selectedBrowserSets, selectBrowserSeed } from "../browser-selection";
import {
  buildE2eMigrationEnvironment,
  buildE2ePlaywrightEnvironment,
  installE2eShutdownSignals,
  e2eFailureExitCode,
  runE2eInvocation,
} from "../run";

type TestChildProcess = ChildProcess & EventEmitter;

function createChildProcess(): TestChildProcess {
  const child = new EventEmitter() as TestChildProcess;

  Object.assign(child, {
    exitCode: null,
    kill: vi.fn(() => true),
    pid: 12_345,
    signalCode: null,
  });

  return child;
}

function emitChildExit(
  child: TestChildProcess,
  code: number | null,
  signal: NodeJS.Signals | null,
): void {
  Object.assign(child, { exitCode: code, signalCode: signal });
  child.emit("exit", code, signal);
}

function configureTestDatabase(): ReturnType<typeof vi.fn> {
  const stop = vi.fn(async () => undefined);

  mocks.startBarePostgresTestDb.mockResolvedValue({
    databaseUrl: "postgres://test",
    stop,
  });
  mocks.prepareE2eDatabase.mockResolvedValue(undefined);
  mocks.spawnBuild.mockImplementation(() => {
    const child = createChildProcess();

    queueMicrotask(() => emitChildExit(child, 0, null));

    return child;
  });

  return stop;
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.clearAllMocks();
});

describe("E2E wrapper environment", () => {
  it("uses test mode only for migrations and seeding", () => {
    const environment = buildE2eMigrationEnvironment(
      { DB_URL: "postgres://old", NODE_ENV: "production", KEEP: "value" },
      "postgres://test",
    );

    expect(environment).toMatchObject({
      DB_URL: "postgres://test",
      NODE_ENV: "test",
      KEEP: "value",
    });
  });

  it("does not force the application server into test mode", () => {
    const environment = buildE2ePlaywrightEnvironment(
      { DB_URL: "postgres://old", NODE_ENV: "test", KEEP: "value" },
      "postgres://test",
    );

    expect(environment).toMatchObject({
      DB_URL: "postgres://test",
      KEEP: "value",
    });
    expect(environment.NODE_ENV).toBeUndefined();
    expect(environment.MAISTER_DEFAULT_PACKAGE_SOURCES).toBe("");
  });

  it("replaces a caller worktree root with an invocation-scoped test root", () => {
    const environment = buildE2ePlaywrightEnvironment(
      {
        DB_URL: "postgres://old",
        MAISTER_WORKTREES_ROOT: "/operator/.maister/worktrees",
        NODE_ENV: "production",
      },
      "postgres://test",
    );

    expect(environment.MAISTER_WORKTREES_ROOT).toMatch(
      /maister-test-worktrees\/e2e\//,
    );
    expect(environment.MAISTER_WORKTREES_ROOT).not.toBe(
      "/operator/.maister/worktrees",
    );
  });

  it("builds Web before Playwright and cleans the invocation root after completion", async () => {
    configureTestDatabase();
    const build = createChildProcess();
    const child = createChildProcess();

    mocks.spawnBuild.mockReturnValueOnce(build);
    mocks.spawn.mockReturnValue(child);

    const invocation = runE2eInvocation([]);

    await vi.waitFor(() => expect(mocks.spawnBuild).toHaveBeenCalledOnce());
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.registerSpawnedProcess).toHaveBeenCalledWith(
      expect.objectContaining({ id: "minted-invocation" }),
      expect.objectContaining({ role: "build" }),
      build,
    );
    emitChildExit(build, 0, null);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 0, null);

    await expect(invocation).resolves.toBe(0);
    expect(mocks.cleanupTestWorktrees).toHaveBeenCalledWith(
      "/tmp/maister-test-worktrees/e2e/invocation",
    );
  });

  it("lists selected journeys without acquiring a database, seeding or building", async () => {
    const stop = configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);
    const invocation = runE2eInvocation(["--list", "--project=authed"]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 0, null);
    await expect(invocation).resolves.toBe(0);
    expect(mocks.startBarePostgresTestDb).not.toHaveBeenCalled();
    expect(mocks.prepareE2eDatabase).not.toHaveBeenCalled();
    expect(mocks.spawnBuild).not.toHaveBeenCalled();
    expect(stop).not.toHaveBeenCalled();
    expect(mocks.releaseInvocation).toHaveBeenCalledOnce();
  });

  it("cleans Git inside quiescent root retirement before stopping the database", async () => {
    const order: string[] = [];
    const stop = configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);
    mocks.removeInvocationRoots.mockImplementationOnce(
      async (_invocation, beforeRootRemoval) => {
        order.push("quiescent");
        await beforeRootRemoval?.();
        order.push("registered-roots-removed");
      },
    );
    mocks.cleanupTestWorktrees.mockImplementationOnce(async () => {
      order.push("git-worktrees-removed");
    });
    stop.mockImplementation(async () => {
      order.push("database-stopped");
    });
    const invocation = runE2eInvocation([]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    expect(order).toEqual([]);
    emitChildExit(child, 0, null);
    await expect(invocation).resolves.toBe(0);
    expect(order).toEqual([
      "quiescent",
      "git-worktrees-removed",
      "registered-roots-removed",
      "database-stopped",
    ]);
    expect(mocks.cleanupTestWorktrees).toHaveBeenCalledTimes(1);
  });

  it("hands Playwright a freshly minted invocation, never the caller's", async () => {
    configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);

    const invocation = runE2eInvocation([], {
      ...process.env,
      MAISTER_TEST_WORKTREE_INVOCATION_ID: "caller-invocation",
      MAISTER_TEST_PROCESS_LEDGER: "/tmp/caller-ledger",
    });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 0, null);

    await expect(invocation).resolves.toBe(0);
    expect(mocks.registerProcess).toHaveBeenCalledWith(
      expect.objectContaining({ id: "minted-invocation" }),
      expect.objectContaining({ role: "runner", caseName: "e2e" }),
      process.pid,
    );
    expect(mocks.registerSpawnedProcess).toHaveBeenCalledWith(
      expect.objectContaining({ id: "minted-invocation" }),
      expect.objectContaining({ role: "playwright", caseName: "e2e" }),
      child,
    );
    expect(mocks.spawn.mock.calls[0]?.[2]?.env).toMatchObject({
      MAISTER_E2E_STATE_ROOT: "/tmp/owned-browser-state",
      MAISTER_TEST_WORKTREE_INVOCATION_ID: "minted-invocation",
      MAISTER_TEST_PROCESS_LEDGER:
        "/tmp/maister-e2e/processes/minted-invocation",
    });
  });

  it("keeps the invocation ledger under MAISTER_TEST_EVIDENCE_DIR when set, else under the temp dir", async () => {
    configureTestDatabase();
    const first = createChildProcess();
    const second = createChildProcess();

    mocks.spawn.mockReturnValueOnce(first).mockReturnValueOnce(second);

    const withEvidence = runE2eInvocation([], {
      ...process.env,
      MAISTER_TEST_EVIDENCE_DIR: "/evidence",
    });

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(first, 0, null);
    await expect(withEvidence).resolves.toBe(0);

    const environment = { ...process.env };

    delete environment.MAISTER_TEST_EVIDENCE_DIR;
    const withoutEvidence = runE2eInvocation([], environment);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    emitChildExit(second, 0, null);
    await expect(withoutEvidence).resolves.toBe(0);

    expect(
      mocks.createInvocation.mock.calls.map(([directory]) => directory),
    ).toEqual([
      path.join("/evidence", "maister-e2e"),
      path.join(tmpdir(), "maister-e2e"),
    ]);
  });

  it("fails the lane, still releasing the invocation, when the Playwright child cannot be registered", async () => {
    const stop = configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);
    mocks.registerSpawnedProcess.mockResolvedValueOnce(undefined);
    mocks.registerSpawnedProcess.mockRejectedValueOnce(
      new Error("spawned process 12345 never exposed its invocation identity"),
    );

    await expect(runE2eInvocation([])).rejects.toThrow(
      "never exposed its invocation identity",
    );
    expect(mocks.releaseInvocation).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("releases the invocation before the database stops", async () => {
    const stop = configureTestDatabase();
    const child = createChildProcess();
    const order: string[] = [];

    mocks.spawn.mockImplementationOnce(() => {
      order.push("playwright");

      return child;
    });
    mocks.releaseInvocation.mockImplementationOnce(async () => {
      order.push("release");

      return [];
    });
    stop.mockImplementationOnce(async () => {
      order.push("database");
    });

    const invocation = runE2eInvocation([]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 0, null);

    await expect(invocation).resolves.toBe(0);
    expect(order).toEqual(["playwright", "release", "database"]);
    expect(mocks.releaseInvocation).toHaveBeenCalledWith(
      expect.objectContaining({ id: "minted-invocation" }),
      "e2e invocation",
      expect.objectContaining({ removeInvocationRoots: expect.any(Function) }),
    );
  });

  it("fails a passing lane on the errors the release reports, after stopping the database", async () => {
    const stop = configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);
    mocks.releaseInvocation.mockImplementationOnce(
      async (invocation, _subject, reclaimers) => {
        await reclaimers?.removeInvocationRoots(invocation);

        return [
          new Error(
            "e2e invocation leaked 1 process(es); the final sweep reaped them",
          ),
        ];
      },
    );

    const invocation = runE2eInvocation([]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 0, null);

    await expect(invocation).rejects.toThrow("leaked 1 process");
    expect(stop).toHaveBeenCalledOnce();
    expect(mocks.cleanupTestWorktrees).toHaveBeenCalledWith(
      "/tmp/maister-test-worktrees/e2e/invocation",
    );
  });

  it("retains roots when release cannot establish quiescence and still stops the database", async () => {
    const stop = configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);
    mocks.releaseInvocation.mockRejectedValueOnce(new Error("release crashed"));

    const invocation = runE2eInvocation([]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 0, null);

    await expect(invocation).rejects.toThrow("release crashed");
    expect(stop).toHaveBeenCalledOnce();
    expect(mocks.cleanupTestWorktrees).not.toHaveBeenCalled();
  });

  it("uses the separate live invocation root when the live Playwright config is selected", async () => {
    configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);

    const invocation = runE2eInvocation([
      "--config",
      "playwright.live.config.ts",
    ]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 0, null);

    await expect(invocation).resolves.toBe(0);
    expect(mocks.createTestWorktreesRoot).toHaveBeenCalledWith("e2e-live");
  });

  it("rejects mixed native selection before provisioning", async () => {
    mocks.plannedSelection.mockResolvedValueOnce({
      owners: [
        "setup/auth.setup.ts",
        "live-supervisor/live-company-brain-specialists.spec.ts",
        "live-supervisor/live-stand-specialists.spec.ts",
      ],
    });
    await expect(
      runE2eInvocation(["--config", "playwright.live.config.ts"]),
    ).rejects.toThrow("separately");
    expect(mocks.startBarePostgresTestDb).not.toHaveBeenCalled();
    expect(mocks.spawnBuild).not.toHaveBeenCalled();
  });

  it.each([
    "live-company-brain-specialists.spec.ts",
    "live-stand-specialists.spec.ts",
  ])("seeds an empty native execution ledger on disk for %s", async (spec) => {
    configureTestDatabase();
    const child = createChildProcess();

    mocks.plannedSelection.mockResolvedValueOnce({
      owners: ["setup/auth.setup.ts", "live-supervisor/" + spec],
    });
    mocks.prepareNativeCompanyBrainDatabase.mockImplementationOnce(
      async (run: (args: string[], label: string) => Promise<void>) =>
        run(["e2e/_seed/seed-native-company-brain.ts"], "native seed"),
    );
    mocks.spawn
      .mockImplementationOnce(() => {
        const seed = createChildProcess();

        queueMicrotask(() => emitChildExit(seed, 0, null));

        return seed;
      })
      .mockReturnValue(child);
    const invocation = runE2eInvocation([
      "--config",
      "playwright.live.config.ts",
      spec,
    ]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledTimes(2));
    emitChildExit(child, 0, null);
    await expect(invocation).resolves.toBe(0);
    expect(mocks.startBarePostgresTestDb).toHaveBeenCalledWith({
      databaseName: "maister_e2e",
      lane: "e2e",
      storage: "volume",
    });
    expect(mocks.spawn).toHaveBeenNthCalledWith(
      1,
      process.execPath,
      [
        "--import",
        "/fixture-watchdog.mjs",
        "--import",
        "tsx",
        "e2e/_seed/seed-native-company-brain.ts",
      ],
      expect.objectContaining({
        env: expect.objectContaining({
          DB_URL: "postgres://test",
          MAISTER_WORKTREES_ROOT: "/tmp/maister-test-worktrees/e2e/invocation",
          MAISTER_TEST_WORKTREE_INVOCATION_ID: "minted-invocation",
        }),
      }),
    );
    expect(mocks.prepareE2eDatabase).not.toHaveBeenCalled();
  });

  it("aborts the CLI controller when an E2E shutdown signal arrives", () => {
    const controller = new AbortController();
    const signalProcess = new EventEmitter() as EventEmitter &
      Pick<NodeJS.Process, "off" | "once">;
    const dispose = installE2eShutdownSignals(controller, signalProcess);

    signalProcess.emit("SIGTERM");

    expect(controller.signal.aborted).toBe(true);
    expect(controller.signal.reason).toBe("SIGTERM");

    dispose();

    expect(signalProcess.listenerCount("SIGINT")).toBe(0);
    expect(signalProcess.listenerCount("SIGTERM")).toBe(0);
  });

  it.each(["SIGINT", "SIGTERM"] as const)(
    "stops the database only after the Playwright process group exits from %s",
    async (shutdownSignal) => {
      const stop = configureTestDatabase();
      const child = createChildProcess();
      const controller = new AbortController();
      const killProcess = vi
        .spyOn(process, "kill")
        .mockImplementation(() => true);

      mocks.spawn.mockReturnValue(child);

      const invocation = runE2eInvocation([], process.env, controller.signal);

      await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
      expect(mocks.spawn).toHaveBeenCalledWith(
        process.execPath,
        expect.arrayContaining([expect.stringMatching(/cli\.js$/), "test"]),
        expect.objectContaining({ detached: process.platform !== "win32" }),
      );

      const stopped = expect(invocation).rejects.toThrow(
        `interrupted by ${shutdownSignal}`,
      );

      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      try {
        controller.abort(shutdownSignal);
        expect(child.kill).toHaveBeenCalledWith("SIGINT");
        // A real authenticated cancellation took 5,010 ms to drain Web alone.
        await vi.advanceTimersByTimeAsync(5_010);
        expect(killProcess).not.toHaveBeenCalled();
        expect(child.kill).toHaveBeenCalledTimes(1);
        expect(stop).not.toHaveBeenCalled();
      } finally {
        emitChildExit(child, null, shutdownSignal);
        vi.useRealTimers();
      }

      await stopped;
      expect(stop).toHaveBeenCalledOnce();
      expect(mocks.cleanupTestWorktrees).toHaveBeenCalledWith(
        "/tmp/maister-test-worktrees/e2e/invocation",
      );
    },
  );

  it("surfaces a rejected controller signal without waiting forever for exit", async () => {
    const stop = configureTestDatabase();
    const child = createChildProcess();
    const controller = new AbortController();
    const refusal = new Error("controller signal refused");

    vi.spyOn(child, "kill").mockImplementation(() => {
      throw refusal;
    });
    mocks.spawn.mockReturnValue(child);
    const invocation = runE2eInvocation([], process.env, controller.signal);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    controller.abort("SIGTERM");
    await expect(invocation).rejects.toMatchObject({
      errors: [expect.objectContaining({ signal: "SIGTERM" }), refusal],
    });
    expect(mocks.releaseInvocation).toHaveBeenCalledOnce();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("stops the database without preparing or spawning after startup is interrupted", async () => {
    const stop = vi.fn(async () => undefined);
    const controller = new AbortController();
    let resolveDatabase:
      | ((database: { databaseUrl: string; stop: typeof stop }) => void)
      | undefined;

    mocks.startBarePostgresTestDb.mockReturnValue(
      new Promise((resolve) => {
        resolveDatabase = resolve;
      }),
    );

    const invocation = runE2eInvocation([], process.env, controller.signal);

    await vi.waitFor(() =>
      expect(mocks.startBarePostgresTestDb).toHaveBeenCalledOnce(),
    );
    controller.abort("SIGTERM");
    resolveDatabase?.({ databaseUrl: "postgres://test", stop });

    await expect(invocation).rejects.toThrow("interrupted by SIGTERM");
    expect(mocks.prepareE2eDatabase).not.toHaveBeenCalled();
    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.spawnBuild).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
  });

  it("stops the database without spawning Playwright when preparation fails", async () => {
    const stop = configureTestDatabase();

    mocks.prepareE2eDatabase.mockRejectedValue(new Error("migration failed"));

    await expect(runE2eInvocation([])).rejects.toThrow("migration failed");

    expect(mocks.spawn).not.toHaveBeenCalled();
    expect(mocks.spawnBuild).not.toHaveBeenCalled();
    expect(stop).toHaveBeenCalledOnce();
    expect(mocks.cleanupTestWorktrees).toHaveBeenCalledWith(
      "/tmp/maister-test-worktrees/e2e/invocation",
    );
  });

  it("cleans the invocation root when database startup fails", async () => {
    mocks.startBarePostgresTestDb.mockRejectedValue(
      new Error("database startup failed"),
    );

    await expect(runE2eInvocation([])).rejects.toThrow(
      "database startup failed",
    );

    expect(mocks.cleanupTestWorktrees).toHaveBeenCalledWith(
      "/tmp/maister-test-worktrees/e2e/invocation",
    );
    expect(mocks.releaseInvocation).toHaveBeenCalledOnce();
  });

  it("keeps the Playwright exit code ahead of database cleanup errors", async () => {
    const stop = configureTestDatabase();
    const child = createChildProcess();
    const failure = new Error("database cleanup failed");

    stop.mockRejectedValueOnce(failure);
    mocks.spawn.mockReturnValue(child);
    const invocation = runE2eInvocation([]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, 7, null);

    await expect(invocation).rejects.toMatchObject({
      errors: [
        expect.objectContaining({ message: "Playwright exited with code 7" }),
        failure,
      ],
    });
    await expect(invocation).rejects.toSatisfy(
      (error: unknown) => e2eFailureExitCode(error) === 7,
    );
    expect(stop).toHaveBeenCalledOnce();
  });

  it("retains the Playwright failure when cleanup also fails", async () => {
    configureTestDatabase();
    const child = createChildProcess();

    mocks.spawn.mockReturnValue(child);
    mocks.cleanupTestWorktrees.mockRejectedValueOnce(
      new Error("worktree cleanup failed"),
    );

    const invocation = runE2eInvocation([]);

    await vi.waitFor(() => expect(mocks.spawn).toHaveBeenCalledOnce());
    emitChildExit(child, null, "SIGTERM");

    await expect(invocation).rejects.toSatisfy((error: unknown) => {
      if (!(error instanceof AggregateError)) return false;

      return error.errors.some(
        (cause: unknown) =>
          cause instanceof Error &&
          cause.message === "Playwright exited from signal SIGTERM",
      );
    });
  });
});

it("unions the verified browser sets without sharing mutable review data", () => {
  const setup = "setup/auth.setup.ts";
  const review = "flow-firefox/output-repair-rework.spec.ts";
  const spaces = "authed/spaces-delivery.spec.ts";

  const admin = "authed/admin-users.spec.ts";

  const rail = "authed/active-workspaces.spec.ts";
  const inspector =
    "authed-isolation-inspector/protected-run-inspector.spec.ts";

  expect(selectedBrowserSets([setup, inspector])).toEqual([]);
  expect(
    selectedBrowserSets([
      setup,
      inspector,
      "authed/execution-host-contract.spec.ts",
    ]),
  ).toEqual(["board", "executionHost"]);

  const platform = [
    "authed/admin-scheduler.spec.ts",
    "authed/mcps.spec.ts",
    "authed/model-suggestions.spec.ts",
    "authed/plan-review-decisions.spec.ts",
  ];

  expect(
    selectedBrowserSets([
      setup,
      "authed/m11a-review-rework.spec.ts",
      "authed/gate-chat.spec.ts",
      "authed/review-comments.spec.ts",
      "authed/review-diff-scopes.spec.ts",
    ]),
  ).toEqual(["gateChat", "reviewComments", "reviewDiffScopes", "rework"]);

  expect(selectedBrowserSets([setup, "authed/child-run-peek.spec.ts"])).toEqual(
    ["m11a", "m22"],
  );
  for (const project of ["flow-chromium", "flow-firefox"]) {
    expect(
      selectedBrowserSets([setup, `${project}/child-run-peek.spec.ts`]),
    ).toEqual(["m22"]);
    expect(
      selectedBrowserSets([
        setup,
        `${project}/m22-workbench.spec.ts`,
        `${project}/m15-readiness.spec.ts`,
        review,
      ]),
    ).toEqual(["m15", "m22"]);
  }

  expect(
    selectedBrowserSets([
      setup,
      "authed/workbench-git.spec.ts",
      "authed/m19-reconcile-gc.spec.ts",
      "authed/m17-hitl-hybrid.spec.ts",
      "authed/consensus-resolution.spec.ts",
    ]),
  ).toEqual(["m17", "m19", "workbenchGit"]);

  expect(
    selectBrowserSeed([setup, "authed/consensus-resolution.spec.ts"]),
  ).toBe("base");
  expect(
    selectBrowserSeed([
      setup,
      "authed/flow-editor.spec.ts",
      "authed/m27-flow-editor.spec.ts",
      "authed/flows-authoring.spec.ts",
      "authed/flow-studio-artifacts.spec.ts",
    ]),
  ).toBe("base");
  expect(
    selectedBrowserSets([setup, "authed/push-notifications.spec.ts"]),
  ).toEqual([]);
  expect(
    selectedBrowserSets([
      setup,
      "authed/desk.spec.ts",
      "authed/activity-feed.spec.ts",
      "authed/work-table.spec.ts",
    ]),
  ).toEqual(["activityFeed", "desk", "m11a", "m19", "m27", "workTable"]);
  const ask = "authed/r1-structured-ask.spec.ts";
  const scratch = "authed/scratch-detail.spec.ts";
  const schedules = "authed/run-schedules.spec.ts";

  expect(selectBrowserSeed([setup, ask, scratch])).toBe("selected");
  expect(selectedBrowserSets([setup, ask])).toEqual([
    "m22",
    "scratchDetail",
    "users",
  ]);
  expect(selectedBrowserSets([setup, scratch, ask, schedules, spaces])).toEqual(
    ["board", "m22", "scratch", "scratchDetail", "spaces", "users"],
  );
  expect(
    selectedBrowserSets([setup, "authed/recursive-harness.spec.ts"]),
  ).toEqual(["rah"]);
  expect(
    selectedBrowserSets([setup, "authed/flow-target-delegation.spec.ts"]),
  ).toEqual(["orchestratorFlow"]);
  expect(
    selectedBrowserSets([
      setup,
      "authed/m43-cutover-history.spec.ts",
      "authed/m22-workbench.spec.ts",
    ]),
  ).toEqual(["m22", "m43Cutover"]);
  expect(selectedBrowserSets([setup, schedules])).toEqual(["board"]);
  expect(
    selectedBrowserSets([setup, ask, "authed/i18n-client-messages.spec.ts"]),
  ).toEqual(["m11a", "m22", "m23", "scratchDetail", "spaces", "users"]);
  expect(
    selectedBrowserSets([setup, ask, "authed/project-members.spec.ts"]),
  ).toEqual(["board", "m22", "scratchDetail", "users"]);
  expect(selectBrowserSeed([setup, ...platform])).toBe("base");
  expect(selectBrowserSeed([setup, ...platform, spaces])).toBe("spaces");
  expect(selectBrowserSeed([setup, rail])).toBe("base");
  expect(selectBrowserSeed([setup, admin, rail])).toBe("base");
  expect(selectBrowserSeed([setup, admin])).toBe("base");
  expect(selectBrowserSeed([setup, admin, spaces])).toBe("spaces");
  expect(
    selectBrowserSeed([setup, admin, "authed/m13-assignments.spec.ts"]),
  ).toBe("base");
  expect(selectBrowserSeed(["chromium/auth-lifecycle.spec.ts"])).toBe("base");
  expect(selectBrowserSeed([setup, review])).toBe("base");
  expect(selectBrowserSeed([setup, spaces, review])).toBe("spaces");
  expect(selectBrowserSeed([setup, review, spaces])).toBe("spaces");
  expect(
    selectBrowserSeed([setup, spaces, "authed/i18n-client-messages.spec.ts"]),
  ).toBe("selected");
  expect(selectBrowserSeed([setup])).toBe("base");
  expect(() => selectBrowserSeed([spaces])).toThrow("requires auth setup");
  expect(() =>
    selectBrowserSeed([
      setup,
      "authed/i18n-client-messages.spec.ts",
      "authed/unmapped.spec.ts",
    ]),
  ).toThrow(/Unmapped Playwright fixture owner/);
});
