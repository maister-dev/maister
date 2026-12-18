// Next.js 16+ instrumentation hook — runs once per server process boot
// (Node runtime only, NOT the edge runtime). It validates operator
// configuration, then starts the durable workers and the scheduler clock;
// the clock's fallback timer is HMR-safe because it stores its handle on
// globalThis. (The keep-alive and reconcile sweeper timers this hook used to
// own were retired in P0-6 — the scheduler clock owns that work now.)
//
// It also runs the resume-recovery sweep, which catches claimed-but-
// undelivered HITL intents stranded across a web-process restart (the
// /respond idle branch returns 202 based on a queueMicrotask that may not
// survive a restart). The sweep is bounded and idempotent — a second
// invocation finds no matching rows. Failure during recovery is logged but
// does not block boot.
//
// This module is the Node-runtime body of instrumentation.ts and must stay
// reachable ONLY through its `NEXT_RUNTIME === "nodejs"` branch — see the
// note there.

import pino from "pino";

const configurationRecoveryLog = pino({
  name: "instrumentation/config-persistence",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function registerNodeRuntime(): Promise<void> {
  const { assertSupportedNode } = await import("../runtime/node-version");

  assertSupportedNode(process.versions.node);
  const {
    eventIngestBatchRows,
    humanHitlSessionOnly,
    initializeEventStreamLagConfig,
  } = await import("@/lib/instance-config");

  const { readSchedulerClockStatus } =
    await import("@/lib/scheduler/timer-config");

  // Operator configuration is validated before any recoverable boot step so a
  // malformed value refuses the process rather than surfacing later: an
  // invalid lag threshold would break /health, and an invalid clock setting
  // would throw from `startSchedulerTimer()` far below — after the durable
  // workers are already running.
  initializeEventStreamLagConfig();
  humanHitlSessionOnly();
  eventIngestBatchRows();
  readSchedulerClockStatus();
  const { maximumWaitSeconds } = await import("@/lib/waits/config");

  maximumWaitSeconds();
  const { projectionLimitsFromEnv } =
    await import("@/lib/execution-host/events/projection-limits");

  projectionLimitsFromEnv();
  const { librarianConfig } = await import("@/lib/librarian/config");

  // ADR-185 D17: a garbage librarian budget refuses boot with CONFIG, and the
  // resolved numbers are logged once.
  librarianConfig();

  // ADR-231: validate external auth provider configuration and token encryption
  // key at boot so conflicting or malformed OIDC/OAuth2 env fails closed before
  // serving traffic.
  const { loadAuthConfig } = await import("@/lib/auth/config");
  const authConfig = loadAuthConfig();

  if (authConfig.providers.length > 0) {
    const { validateTokenEncryptionKey } =
      await import("@/lib/auth/token-crypto");

    validateTokenEncryptionKey();
  }

  // Migration-drift guard (2026-06-25 Studio crash): a journal migration that
  // never reached this DB — silently skipped by db:migrate on an out-of-order
  // `when`, never run, or partially applied — otherwise surfaces as a confusing
  // runtime "column does not exist" deep in a page. Catch it at boot instead.
  // A failed check, including an unreachable database, aborts boot. Runs before
  // the sweeps, which would otherwise execute graph-only code against a
  // pre-cut-over schema. See
  // lib/db/check-migrations.ts + `pnpm db:check`.
  try {
    const {
      assertDatabaseNotAheadOfBinary,
      findPendingMigrations,
      findPendingBrainMigrations,
    } = await import("@/lib/db/check-migrations");
    const { getDb } = await import("@/lib/db/client");
    const db = getDb();
    // ADR-122: the brain lineage has its OWN journal + ledger table, so it is
    // checked separately and reported with its own `db:migrate:brain` command.
    const pending = await findPendingMigrations(db);
    const pendingBrain = await findPendingBrainMigrations(db);

    if (pending.length > 0 || pendingBrain.length > 0) {
      const parts: string[] = [];

      if (pending.length > 0)
        parts.push(
          `${pending.length} main migration(s) NOT applied: ` +
            `${pending.join(", ")} — run \`pnpm db:migrate\``,
        );
      if (pendingBrain.length > 0)
        parts.push(
          `${pendingBrain.length} brain migration(s) NOT applied: ` +
            `${pendingBrain.join(", ")} — run \`pnpm db:migrate:brain\``,
        );

      const msg = `[migrations] ${parts.join("; ")}.`;

      // eslint-disable-next-line no-console
      console.error(`\n${"=".repeat(72)}\n${msg}\n${"=".repeat(72)}\n`);

      throw new Error(msg);
    }
    // S4.7: the other direction — a schema from a newer release refuses this
    // binary before it can write a row the newer invariants exist to refuse.
    await assertDatabaseNotAheadOfBinary(db);
    const { reconcileSkippedSessionCrashes } =
      await import("@/lib/execution-host/events/lifecycle-projector");

    await reconcileSkippedSessionCrashes(db);
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      "[migrations] database initialization failed; aborting boot:",
      err instanceof Error ? err.message : String(err),
    );

    throw err;
  }

  // Register the application lifecycle and outbound execution-host gateway
  // BEFORE starting command recovery, durable workers, reconcile sweeps, or the
  // scheduler timer so every boot path can reach outbound hosts and SIGTERM
  // during startup can quiesce cleanly without leaking timers or workers.
  const { isApplicationStopping, registerApplicationLifecycle } =
    await import("@/lib/server-lifecycle");
  const { stopSchedulerTimer } = await import("@/lib/scheduler/timer");
  const { stopRuntimeObjectRetentionTimer } =
    await import("@/lib/execution-host/runtime-object-retention");
  const { stopRuntimeEventConsumers } =
    await import("@/lib/execution-host/events/consumer");
  const { stopCanonicalProjectionWorker } =
    await import("@/lib/execution-host/events/projection-runtime");
  const { stopDurableWorkers } = await import("@/lib/workers/runtime");
  const { stopPromptOwnerApplications } =
    await import("@/lib/execution-host/prompt-owner-application");
  const {
    beginDbShutdown,
    closeDb,
    createDbNotificationClient,
    getDb: getGatewayDb,
  } = await import("@/lib/db/client");
  const { createExecutionHostWssGateway } =
    await import("@/lib/execution-host/transports/wss-gateway");
  const { createOutboundExecutionHostTransport } =
    await import("@/lib/execution-host/transports/outbound");
  const executionHostGateway = createExecutionHostWssGateway(
    getGatewayDb(),
    () =>
      createDbNotificationClient("maister-execution-host-read-relay", 3000),
  );
  let draining: Promise<PromiseSettledResult<void>[]> | undefined;
  let quiesced = false;
  let stopStandAuthority: () => Promise<void> = async () => {};
  let packageBootstrap: Promise<void> = Promise.resolve();
  let projectRecovery: Promise<void> = Promise.resolve();
  const stopping = (): boolean => quiesced || isApplicationStopping();

  registerApplicationLifecycle({
    upgradeExecutionHost: executionHostGateway.upgrade,
    outboundExecutionHostTransport: (hostId) =>
      createOutboundExecutionHostTransport(hostId, executionHostGateway),
    readExecutionHost: executionHostGateway.read,
    openExecutionHostObject: executionHostGateway.openObject,
    subscribeExecutionHostReceive: executionHostGateway.subscribeReceive,
    ensureHttpsEventConsumer: executionHostGateway.ensureHttpsEventConsumer,
    reconcileHttpsBindings: executionHostGateway.reconcileHttpsBindings,
    checkProjectRunner: executionHostGateway.checkProjectRunner,
    quiesce: () => {
      quiesced = true;
      // Stop and join workers and direct HTTP applications concurrently. Keep
      // their results while HTTP drains: an unconfirmed release must fail
      // shutdown even if its waiter has already left the active application set.
      draining ??= Promise.allSettled([
        stopSchedulerTimer(),
        stopRuntimeObjectRetentionTimer(),
        stopRuntimeEventConsumers(),
        stopCanonicalProjectionWorker(),
        stopDurableWorkers(),
        stopPromptOwnerApplications(),
        stopStandAuthority(),
        executionHostGateway.shutdown(),
      ]);
    },
    drain: async () => {
      const results = await draining;

      await Promise.all([packageBootstrap, projectRecovery]);
      const failures =
        results?.filter((result) => result.status === "rejected") ?? [];

      if (failures.length > 0)
        throw new AggregateError(
          failures.map((result) => result.reason),
          "web workers could not drain",
        );
      beginDbShutdown();
      await closeDb();
    },
  });

  if (stopping()) return;

  // ADR-166 D8: register the local execution host FIRST (identity-change
  // policy under the active row's lock; unreachable → readiness
  // `unavailable`, never a boot failure), then close the command crash
  // windows (W1/W2/W4) before any recovery sweep re-drives a run. Grace 0:
  // no driver of THIS process exists yet, so every open row is stale. Each
  // step is isolated: a host outage must not skip the run-recovery sweeps
  // below, which have their own retry-safe semantics.
  for (const step of [
    "ensureLocalExecutionHost",
    "recoverExecutionCommands",
    "startCanonicalProjectionWorker",
    "startDurableWorkers",
    "sweepExpiredRuntimeObjects",
    "reportLegacyActiveRuns",
  ] as const) {
    if (stopping()) return;
    try {
      const hosts = await import("@/lib/execution-host");

      if (step === "ensureLocalExecutionHost") {
        // B1/B4: registration and consumer startup are one idempotent
        // activation. Lazy resolution and the system sweep invoke the same
        // operation, closing the web-first rolling-upgrade window.
        await hosts.ensureLocalExecutionDataPlane();
      } else if (step === "recoverExecutionCommands") {
        await hosts.recoverExecutionCommands({ graceMs: 0 });
      } else if (step === "startCanonicalProjectionWorker") {
        const { startCanonicalProjectionWorker } =
          await import("@/lib/execution-host/events/projection-runtime");

        startCanonicalProjectionWorker();
      } else if (step === "startDurableWorkers") {
        // ADR-176: the flow continuation worker now also serves the
        // crash-recover state that `runReconcileSweep()` below scans on every
        // boot, so the two overlap by design. One winner is decided by the
        // shared recover-vs-reattach routing and `claimFlowDriver`, never by
        // which of them ticked first — so nothing here may reason from timing.
        // The composition root is reached dynamically: it imports every domain
        // registry, and a failure to compose must be logged into this loop's
        // try/catch rather than abort boot.
        const { startDurableWorkers } = await import("@/lib/workers/runtime");

        startDurableWorkers();
      } else if (step === "sweepExpiredRuntimeObjects") {
        await hosts.sweepExpiredRuntimeObjects();
      } else {
        // ADR-166 D9: pre-Stage-A runs still executing without a placement
        // are reported here; the reconcile sweep classifies the Running ones.
        await hosts.reportLegacyActiveRuns();
      }
    } catch (err) {
      // eslint-disable-next-line no-console
      console.error(
        `[instrumentation] execution-host boot step ${step} failed (continuing boot):`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  if (stopping()) return;

  try {
    const hosts = await import("@/lib/execution-host");

    hosts.startRuntimeObjectRetentionTimer();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      "[instrumentation] runtime-object retention timer failed to start:",
      err instanceof Error ? err.message : String(err),
    );
  }

  if (stopping()) return;

  try {
    const { runResumeRecoverySweep, runTakeoverReturnRecoverySweep } =
      await import("@/lib/runs/resume-recovery");

    await runResumeRecoverySweep();

    // M11b F3 (ADR-030 invariant 6): recover takeover-return runs stranded in
    // `Running` (process died after the AFTER-side flip, before the runner
    // attached) by an idempotent re-dispatch at runs.current_step_id. CAS-guarded
    // → a live runner makes this a no-op.
    await runTakeoverReturnRecoverySweep();

    // M19 Phase 2 (T2.3): startup reconcile — runs AFTER the two recovery
    // sweeps so their candidate sets are already handled; the reconcile sweep
    // excludes the takeover-return set to stay disjoint. Allow-list Running-only.
    const { runReconcileSweep } = await import("@/lib/reconcile");

    await runReconcileSweep();

    // ADR-106 (migration 0068): the per-flow → per-package agent re-key wipes
    // the `agents` catalog; re-project it from installed packages on boot so a
    // deploy that ran the migration repopulates without waiting for the next
    // package install. Idempotent (newest-Installed-per-name projection) — a
    // normal boot re-syncs to the same rows.
    const { resyncAgents } = await import("@/lib/agents/registry");

    await resyncAgents();

    // ADR-022/ADR-038: idempotent boot catch-up so event-stream evidence is
    // projected before any run is viewed (deterministic-PK upsert → no dups).
    const { runProjectorCatchUpSweep } =
      await import("@/lib/projector/catch-up-sweep");

    await runProjectorCatchUpSweep();
  } catch (err) {
    // eslint-disable-next-line no-console
    console.error(
      "[instrumentation] recovery sweeps failed (continuing boot):",
      err instanceof Error ? err.message : String(err),
    );
  }

  if (stopping()) return;

  const { startSchedulerTimer } = await import("@/lib/scheduler/timer");
  const { startConfiguredStandAuthority } =
    await import("@/lib/stand-operations/authority-runtime");
  const stopStand = await startConfiguredStandAuthority();

  stopStandAuthority = stopStand;
  if (stopping()) {
    await stopStandAuthority();

    return;
  }

  startSchedulerTimer();

  // ADR-088: fire-and-forget package bootstrap — first ensure the env-driven
  // default package source row(s) exist (insert-only, idempotent, honors admin
  // disable; MAISTER_DEFAULT_PACKAGE_SOURCES), then refresh enabled sources
  // whose snapshot is older than MAISTER_PACKAGE_DISCOVERY_STALE_HOURS
  // (default 24). Ensuring before the sweep lets freshly-seeded rows
  // (lastCheckedAt === null) be picked up on the same boot. Sequential,
  // per-source try/catch; failures degrade to the cached snapshot.
  packageBootstrap = import("@/lib/packages/catalog")
    .then(async ({ ensureDefaultPackageSources, refreshStaleSources }) => {
      await ensureDefaultPackageSources();
      await refreshStaleSources();
    })
    .catch((err) => {
      // eslint-disable-next-line no-console
      console.error(
        "[instrumentation] package discovery sweep failed:",
        err instanceof Error ? err.message : String(err),
      );
    });

  // Both recovery passes can dispatch a host operation. Install the outbound
  // lifecycle first and give shutdown a barrier before yielding control.
  projectRecovery = (async () => {
    try {
      const { recoverProjectConfigurations } =
        await import("@/lib/project-config-persistence/reconcile");

      await recoverProjectConfigurations(getGatewayDb());
    } catch (error) {
      configurationRecoveryLog.error(
        { errorType: error instanceof Error ? error.name : typeof error },
        "configuration startup recovery requires attention",
      );
    }

    try {
      const { recoverProjectOperations } = await import("@/lib/execution-host/project-operation-recovery");
      await recoverProjectOperations(getGatewayDb());
    } catch (error) {
      configurationRecoveryLog.error(
        { errorType: error instanceof Error ? error.name : typeof error },
        "project operation startup recovery requires attention",
      );
    }
  })();

  await projectRecovery;
}
