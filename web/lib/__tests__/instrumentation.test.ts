import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import ts from "typescript";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const getDb = vi.hoisted(() => vi.fn());
const findPendingMigrations = vi.hoisted(() => vi.fn());
const findPendingBrainMigrations = vi.hoisted(() => vi.fn());
const assertDatabaseNotAheadOfBinary = vi.hoisted(() => vi.fn());
const reconcileSkippedSessionCrashes = vi.hoisted(() => vi.fn());
const startSchedulerTimer = vi.hoisted(() => vi.fn());
const recoverExecutionCommands = vi.hoisted(() => vi.fn());
const ensureLocalExecutionDataPlane = vi.hoisted(() => vi.fn());
const sweepExpiredRuntimeObjects = vi.hoisted(() => vi.fn());
const reportLegacyActiveRuns = vi.hoisted(() => vi.fn());
const startRuntimeObjectRetentionTimer = vi.hoisted(() => vi.fn());
const startDurableWorkers = vi.hoisted(() => vi.fn());
const stopDurableWorkers = vi.hoisted(() => vi.fn());
const runReconcileSweep = vi.hoisted(() => vi.fn());
const recoverProjectOperations = vi.hoisted(() => vi.fn());
const recoverProjectConfigurations = vi.hoisted(() => vi.fn());
const createDbNotificationClient = vi.hoisted(() =>
  vi.fn<typeof import("@/lib/db/client").createDbNotificationClient>(() => {
    throw new Error("The notification client must stay lazy during boot");
  }),
);

vi.mock("@/lib/db/check-migrations", () => ({
  assertDatabaseNotAheadOfBinary,
  findPendingBrainMigrations,
  findPendingMigrations,
}));
vi.mock("@/lib/db/client", () => ({
  getDb,
  createDbNotificationClient,
  beginDbShutdown: vi.fn(),
  closeDb: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/execution-host/project-operation-recovery", () => ({ recoverProjectOperations }));
vi.mock("@/lib/project-config-persistence/reconcile", () => ({
  recoverProjectConfigurations,
}));
vi.mock(
  import("@/lib/execution-host/events/lifecycle-projector"),
  async (importOriginal) => ({
    ...(await importOriginal()),
    reconcileSkippedSessionCrashes,
  }),
);
vi.mock("@/lib/runs/resume-recovery", () => ({
  runResumeRecoverySweep: vi.fn().mockResolvedValue(undefined),
  runTakeoverReturnRecoverySweep: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/execution-host", () => ({
  ensureLocalExecutionDataPlane,
  recoverExecutionCommands,
  sweepExpiredRuntimeObjects,
  reportLegacyActiveRuns,
  startRuntimeObjectRetentionTimer,
}));
vi.mock("@/lib/workers/runtime", () => ({
  startDurableWorkers,
  stopDurableWorkers,
}));
vi.mock("@/lib/reconcile", () => ({
  runReconcileSweep,
}));
vi.mock("@/lib/agents/registry", () => ({
  resyncAgents: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/projector/catch-up-sweep", () => ({
  runProjectorCatchUpSweep: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/scheduler/timer", () => ({
  startSchedulerTimer,
  stopSchedulerTimer: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/packages/catalog", () => ({
  ensureDefaultPackageSources: vi.fn().mockResolvedValue(undefined),
  refreshStaleSources: vi.fn().mockResolvedValue(undefined),
}));

import { register } from "../../instrumentation";
import {
  applicationLifecycle,
  quiesceApplication,
  registerApplicationLifecycle,
  resetApplicationLifecycleForTests,
} from "../server-lifecycle";

const originalRuntime = process.env.NEXT_RUNTIME;
// A successful register() loads the entire Node runtime through dynamic imports.
const fullBootTimeoutMs = 30_000;

describe("instrumentation DB boot boundary", () => {
  beforeEach(() => {
    process.env.NEXT_RUNTIME = "nodejs";
    getDb.mockReset();
    getDb.mockReturnValue({});
    createDbNotificationClient.mockClear();
    findPendingMigrations.mockReset();
    findPendingMigrations.mockResolvedValue([]);
    findPendingBrainMigrations.mockReset();
    findPendingBrainMigrations.mockResolvedValue([]);
    assertDatabaseNotAheadOfBinary.mockReset();
    assertDatabaseNotAheadOfBinary.mockResolvedValue(undefined);
    reconcileSkippedSessionCrashes.mockReset();
    reconcileSkippedSessionCrashes.mockResolvedValue(0);
    startSchedulerTimer.mockReset();
    ensureLocalExecutionDataPlane.mockReset();
    ensureLocalExecutionDataPlane.mockResolvedValue(undefined);
    recoverExecutionCommands.mockReset();
    recoverExecutionCommands.mockResolvedValue(undefined);
    sweepExpiredRuntimeObjects.mockReset();
    sweepExpiredRuntimeObjects.mockResolvedValue(undefined);
    reportLegacyActiveRuns.mockReset();
    reportLegacyActiveRuns.mockResolvedValue(undefined);
    startRuntimeObjectRetentionTimer.mockReset();
    startDurableWorkers.mockReset();
    stopDurableWorkers.mockReset();
    stopDurableWorkers.mockResolvedValue(undefined);
    runReconcileSweep.mockReset();
    runReconcileSweep.mockResolvedValue(undefined);
    recoverProjectOperations.mockReset();
    recoverProjectConfigurations.mockReset();
    recoverProjectConfigurations.mockResolvedValue({
      inspected: 0,
      committed: 0,
      retained: 0,
    });
  });

  afterEach(async () => {
    applicationLifecycle()?.quiesce();
    await applicationLifecycle()?.drain();
    resetApplicationLifecycleForTests();
    if (originalRuntime === undefined) delete process.env.NEXT_RUNTIME;
    else process.env.NEXT_RUNTIME = originalRuntime;
  });

  // The first full boot imports the Node runtime graph before testing order.
  it("runs configuration recovery after migration compatibility checks and transport registration", async () => {
    const order: string[] = [];
    const database = {};

    getDb.mockReturnValue(database);
    findPendingMigrations.mockImplementation(async () => {
      order.push("main");

      return [];
    });
    findPendingBrainMigrations.mockImplementation(async () => {
      order.push("brain");

      return [];
    });
    assertDatabaseNotAheadOfBinary.mockImplementation(async () => {
      order.push("compatible");
    });
    reconcileSkippedSessionCrashes.mockImplementation(async () => {
      order.push("session-crash-repair");

      return 1;
    });
    recoverProjectConfigurations.mockImplementation(async () => {
      order.push(applicationLifecycle()?.outboundExecutionHostTransport ? "configuration" : "transport missing");

      return { inspected: 1, committed: 1, retained: 0 };
    });
    await register();
    expect(recoverProjectConfigurations).toHaveBeenCalledExactlyOnceWith(
      database,
    );
    expect(reconcileSkippedSessionCrashes).toHaveBeenCalledExactlyOnceWith(
      database,
    );
    expect(order).toEqual([
      "main",
      "brain",
      "compatible",
      "session-crash-repair",
      "configuration",
    ]);
  }, fullBootTimeoutMs);

  it("drains project recovery before closing the database", async () => {
    const { closeDb } = await import("@/lib/db/client");
    vi.mocked(closeDb).mockClear();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    recoverProjectOperations.mockImplementationOnce(async () => {
      entered.resolve();
      await release.promise;
    });
    const boot = register();

    await entered.promise;
    const lifecycle = applicationLifecycle()!;
    lifecycle.quiesce();
    const draining = lifecycle.drain();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(closeDb).not.toHaveBeenCalled();
    release.resolve();
    await Promise.all([boot, draining]);
    expect(closeDb).toHaveBeenCalledOnce();
  }, fullBootTimeoutMs);

  it("rejects boot when DB client initialization fails", async () => {
    getDb.mockImplementation(() => {
      throw new Error("database unavailable");
    });

    await expect(register()).rejects.toThrow("database unavailable");
  });

  it("rejects boot on a confirmed pending migration", async () => {
    findPendingMigrations.mockResolvedValue([
      "0094_postgres_graph_only_cutover",
    ]);

    await expect(register()).rejects.toThrow(
      /0094_postgres_graph_only_cutover/,
    );
  });

  // S4.7 / D9 step 10: the other direction of the ledger check — a schema from
  // a newer release refuses this binary before it can write a row.
  it("rejects boot when the database is ahead of this binary", async () => {
    assertDatabaseNotAheadOfBinary.mockRejectedValue(
      new Error(
        "[migrations] database is ahead of this binary: 1 applied migration(s) unknown to its journal",
      ),
    );

    await expect(register()).rejects.toThrow(/ahead of this binary/);
    expect(reconcileSkippedSessionCrashes).not.toHaveBeenCalled();
    expect(startSchedulerTimer).not.toHaveBeenCalled();
  });

  it("starts only the scheduler fallback timer after boot recovery", async () => {
    await register();

    expect(startSchedulerTimer).toHaveBeenCalledOnce();
    expect(createDbNotificationClient).not.toHaveBeenCalled();
  }, fullBootTimeoutMs);

  it("registers ApplicationLifecycle before command recovery, durable workers, reconcile sweeps, and scheduler", async () => {
    const transportSeenAt: Record<string, boolean> = {};

    recoverExecutionCommands.mockImplementation(async () => {
      transportSeenAt.recoverExecutionCommands = Boolean(
        applicationLifecycle()?.outboundExecutionHostTransport,
      );
    });
    startDurableWorkers.mockImplementation(() => {
      transportSeenAt.startDurableWorkers = Boolean(
        applicationLifecycle()?.outboundExecutionHostTransport,
      );
    });
    runReconcileSweep.mockImplementation(async () => {
      transportSeenAt.runReconcileSweep = Boolean(
        applicationLifecycle()?.outboundExecutionHostTransport,
      );
    });
    startSchedulerTimer.mockImplementation(() => {
      transportSeenAt.startSchedulerTimer = Boolean(
        applicationLifecycle()?.outboundExecutionHostTransport,
      );
    });

    await register();

    expect(transportSeenAt).toEqual({
      recoverExecutionCommands: true,
      startDurableWorkers: true,
      runReconcileSweep: true,
      startSchedulerTimer: true,
    });
  }, fullBootTimeoutMs);

  it("immediately quiesces lifecycle registered after SIGTERM and does not leak startup timers or workers", async () => {
    const quiesce = vi.fn();

    quiesceApplication();
    registerApplicationLifecycle({
      quiesce,
      drain: async () => {},
    });
    expect(quiesce).toHaveBeenCalledOnce();

    // Also verify register() under an already-stopping process quiesces and
    // skips starting durable workers, reconcile sweeps, and scheduler timer.
    await register();

    expect(recoverExecutionCommands).not.toHaveBeenCalled();
    expect(startDurableWorkers).not.toHaveBeenCalled();
    expect(runReconcileSweep).not.toHaveBeenCalled();
    expect(startSchedulerTimer).not.toHaveBeenCalled();
  }, fullBootTimeoutMs);

  it("does nothing on the edge runtime", async () => {
    process.env.NEXT_RUNTIME = "edge";

    await register();

    expect(getDb).not.toHaveBeenCalled();
    expect(startSchedulerTimer).not.toHaveBeenCalled();
  });
});

const NODEJS_GUARD = 'process.env.NEXT_RUNTIME === "nodejs"';

function unguardedModuleLoads(sourceText: string): string[] {
  const file = ts.createSourceFile(
    "instrumentation.ts",
    sourceText,
    ts.ScriptTarget.Latest,
    true,
  );
  const found: string[] = [];
  const visit = (node: ts.Node, guarded: boolean): void => {
    if (
      ts.isIfStatement(node) &&
      node.expression.getText(file) === NODEJS_GUARD
    ) {
      visit(node.thenStatement, true);
      if (node.elseStatement) visit(node.elseStatement, guarded);

      return;
    }
    const loadsModule =
      (ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly) ||
      (ts.isExportDeclaration(node) && node.moduleSpecifier !== undefined) ||
      (ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword);

    if (loadsModule && !guarded) found.push(node.getText(file));
    ts.forEachChild(node, (child: ts.Node) => visit(child, guarded));
  };

  visit(file, false);

  return found;
}

describe("instrumentation edge-runtime bundle boundary", () => {
  // Next compiles instrumentation.ts for the Edge runtime at every boot and
  // resolves every module load it can see in the file — an early `return` in
  // register() hides nothing from the bundler. Only the body of the
  // `NEXT_RUNTIME === "nodejs"` branch is dropped from the Edge build, so
  // every import must sit inside it; otherwise the whole server graph (pg,
  // fs, child_process) lands in the Edge bundle and each page compile prints
  // hundreds of "node module in edge runtime" warnings.
  it("keeps every module load inside the nodejs runtime guard", () => {
    const source = readFileSync(
      fileURLToPath(new URL("../../instrumentation.ts", import.meta.url)),
      "utf8",
    );

    expect(unguardedModuleLoads(source)).toEqual([]);
  });
});
