import type { HostState } from "./host-state";
import type { RegisterRoutesOptions } from "./http-api";
import type { ProtectedMcpProbeDriver } from "./protected-mcp-probe";
import type { ProtectedProjectSetupDriver } from "./protected-project-setup";
import { hasNativeConfinedReader } from "./prompt-confinement";
import { registerWorkloadProjectBindings } from "./workload-project-bindings";
import { registerWorkloadCompanyBindings } from "./workload-company-bindings";

import { createHash } from "node:crypto";
import { isIP } from "node:net";
import { join } from "node:path";
import { parseArgs } from "node:util";

import Fastify, { type FastifyInstance } from "fastify";
import pino, { type Logger } from "pino";

import { assertSupportedNode } from "../../runtime/node-version";

import { resolveAcpHandshakeTimeoutMs } from "./acp-client";
import { conversationDriver } from "./conversation-driver";
import { startHeartbeatWatcher } from "./heartbeat";
import {
  ImportAdmissionRegistry,
  resolveImportAdmissionConfig,
} from "./import-admin";
import { startImportListener, type ImportListener } from "./import-listener";
import { loadOperatorManifest } from "./import-manifest";
import {
  openImportProgressLedger,
  type ImportProgressLedger,
} from "./import-progress";
import {
  HostKeyConflictError,
  HostStateUnwritableError,
  hostStateDirFromEnv,
  openHostState,
  startRuntimeEventPruner,
} from "./host-state";
import { installPermissionCapTeardown } from "./checkpoint-teardown";
import { registerProjectRunnerCheck } from "./runner-smoke-engine";
import { runConnectorCommand } from "./connector/commands";
import { ConnectorTerminalError, runConnectorChannel } from "./connector/channel";
import { observeProcessEnvironment } from "./connector/environment";
import { registerRoutes } from "./http-api";
import { createDefaultModelSourceRegistry } from "./model-catalog/sources";
import {
  pendingPermissions,
  permissionMaxHoursEnv,
} from "./pending-permissions";
import { SessionRegistry } from "./registry";
import {
  installedReleaseManifest,
  readInstalledSupervisorRelease,
  readSupervisorRelease,
} from "./release-manifest";
import { stopRegisteredSessions } from "./shutdown";
import { runtimeLimitsFromEnv } from "./runtime-limits";
import { describeHostProcessWorkload, WORKLOAD_PROFILE_PATH } from "./workload-profile";
import {
  MAX_ACTIVE_OBJECT_READS,
  MAX_OBJECT_RESPONSE_BYTES,
  MAX_OBJECT_RESPONSE_SPOOL_BYTES,
} from "./runtime-object-files";
import { runtimeRoot } from "./runtime-root";
import { loadStandTransport } from "./stand-operations/transport";
import { resolveWorkspaceRoots } from "./workspace-roots";
import {
  inheritedWorkloadSocket,
  listenOnWorkloadSocket,
} from "./workload-listener";

const DEFAULT_PORT = 7777;
const DEFAULT_SHUTDOWN_GRACE_MS = 15_000;
const DEFAULT_KILL_GRACE_MS = 5_000;

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];

  if (!raw) return fallback;

  const parsed = Number(raw);

  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(parsed) || parsed < 1)
    throw new RangeError(`${name} must be a positive safe integer`);

  return parsed;
}

// docs/configuration.md fixes the split: `debug` while developing, `info` in
// production. Reading the level without that split left a production supervisor
// at debug unless the operator set LOG_LEVEL by hand.
export function resolveLogLevel(env: NodeJS.ProcessEnv): pino.Level {
  const explicit = env.LOG_LEVEL?.trim();

  if (explicit) return explicit as pino.Level;

  return env.NODE_ENV === "production" ? "info" : "debug";
}

export function buildRegisterRoutesOptions(deps: {
  app: FastifyInstance;
  registry: SessionRegistry;
  logger: Logger;
  runtimeRoot: string;
  killGraceMs: number;
  isolation?: Awaited<ReturnType<typeof conversationDriver>>;
  softwareRelease?: string;
  workspaceSources?: RegisterRoutesOptions["workspaceSources"];
  companyWorkspaceEnabled?: boolean;
  // ADR-166: the execution-host state store + the realpath'd adoption roots,
  // both derived once here — registerRoutes has no fallback for either.
  hostState: HostState;
  workspaceRoots: string[];
  producerPauseMaxMs?: number;
  dispatchStandRestart?: RegisterRoutesOptions["dispatchStandRestart"];
  readStandReceipt?: RegisterRoutesOptions["readStandReceipt"];
  observeStandOperation?: RegisterRoutesOptions["observeStandOperation"];
  readStandLogs?: RegisterRoutesOptions["readStandLogs"];
  verifyStandOperation?: RegisterRoutesOptions["verifyStandOperation"];
}): RegisterRoutesOptions {
  return {
    app: deps.app,
    ...deps.isolation,
    registry: deps.registry,
    logger: deps.logger,
    runtimeRoot: deps.runtimeRoot,
    killGraceMs: deps.killGraceMs,
    softwareRelease: deps.softwareRelease,
    workspaceSources: deps.workspaceSources,
    companyWorkspaceEnabled: deps.companyWorkspaceEnabled,
    ...(deps.producerPauseMaxMs === undefined
      ? {}
      : { producerPauseMaxMs: deps.producerPauseMaxMs }),
    modelCatalog: {
      registry: createDefaultModelSourceRegistry(),
    },
    hostState: deps.hostState,
    workspaceRoots: deps.workspaceRoots,
    dispatchStandRestart: deps.dispatchStandRestart,
    readStandReceipt: deps.readStandReceipt,
    observeStandOperation: deps.observeStandOperation,
    readStandLogs: deps.readStandLogs,
    verifyStandOperation: deps.verifyStandOperation,
  };
}

// ADR-183: the producer pause bound is a code constant, not an operator
// setting. Only a test process (NODE_ENV=test — the real-supervisor fixtures)
// may shorten it; production ignores the variable entirely.
export function testProducerPauseMaxMs(
  env: NodeJS.ProcessEnv = process.env,
): number | undefined {
  const raw = env.MAISTER_TEST_PRODUCER_PAUSE_MAX_MS;

  if (env.NODE_ENV !== "test" || raw === undefined) return undefined;
  if (!/^[1-9][0-9]{0,9}$/.test(raw))
    throw new Error(
      "MAISTER_TEST_PRODUCER_PAUSE_MAX_MS must be a positive integer",
    );

  return Number(raw);
}

// ADR-166 D1: open the execution-host state store BEFORE routes register. The
// two boot-fatal errors are logged with their remediation and rethrown so the
// process exits 1 — a conflicting pin never silently changes identity.
export function bootExecutionHost(deps: {
  runtimeRoot: string;
  logger: Logger;
  env?: NodeJS.ProcessEnv;
}): HostState {
  assertSupportedNode(process.versions.node);
  const env = deps.env ?? process.env;
  const stateDir = hostStateDirFromEnv(deps.runtimeRoot, env);

  try {
    return openHostState({
      stateDir,
      limits: runtimeLimitsFromEnv(env),
      pinnedKey: env.MAISTER_EXECUTION_HOST_KEY,
      logger: deps.logger,
    });
  } catch (err) {
    if (err instanceof HostKeyConflictError) {
      deps.logger.fatal(
        {
          storedKeyPrefix: err.storedKeyPrefix,
          pinnedKeyPrefix: err.pinnedKeyPrefix,
          stateDir,
          remediation:
            "unset MAISTER_EXECUTION_HOST_KEY, or deliberately wipe the execution-host state dir",
        },
        "execution-host-key-conflict",
      );
    } else if (err instanceof HostStateUnwritableError) {
      deps.logger.fatal(
        { stateDir, err: err.message },
        "execution-host-state-unwritable",
      );
    }

    throw err;
  }
}

type Listener =
  | { kind: "direct"; host: string; port: number }
  | { kind: "workload"; fd: number }
  | { kind: "workload"; pipe: string };

function configuredDirectListener(): Extract<Listener, { kind: "direct" }> {
  const host = process.env.MAISTER_SUPERVISOR_BIND_ADDRESS ?? "0.0.0.0";
  if (!isIP(host))
    throw new Error("MAISTER_SUPERVISOR_BIND_ADDRESS must be an IP address");
  return {
    kind: "direct",
    host,
    port: envInt("MAISTER_SUPERVISOR_PORT", DEFAULT_PORT),
  };
}

export async function start(
  listener: Listener = configuredDirectListener(),
  drivers?: {
    protectedSetup?: ProtectedProjectSetupDriver;
    protectedMcpProbe?: ProtectedMcpProbeDriver;
  },
): Promise<void> {
  const importConfig = resolveImportAdmissionConfig(process.env);
  if (listener.kind === "workload" && importConfig) {
    throw new Error("Historical import requires a direct execution host");
  }
  const shutdownGraceMs = envInt(
    "MAISTER_SHUTDOWN_GRACE_MS",
    DEFAULT_SHUTDOWN_GRACE_MS,
  );
  const killGraceMs = envInt("MAISTER_KILL_GRACE_MS", DEFAULT_KILL_GRACE_MS);
  const heartbeatIntervalMs = envInt("MAISTER_HEARTBEAT_INTERVAL_MS", 5_000);
  // Fail fast on a malformed ACP handshake timeout instead of failing after child spawn.
  resolveAcpHandshakeTimeoutMs(process.env);
  const root = runtimeRoot();
  const logLevel = resolveLogLevel(process.env);

  const loggerConfig = {
    level: logLevel,
    transport:
      process.env.NODE_ENV === "production"
        ? undefined
        : { target: "pino-pretty", options: { colorize: true } },
  };

  const logger = pino(loggerConfig);
  const release = readInstalledSupervisorRelease();
  if (!hasNativeConfinedReader())
    logger.warn(
      { platform: process.platform, reader: "in_process" },
      "Native workspace reader unavailable. Source runs use best-effort filesystem checks.",
    );
  logger.info(
    release ? { release } : { source: "checkout" },
    "supervisor-release-resolved",
  );

  logger.info(
    { listener, runtimeRoot: root, logLevel, heartbeatIntervalMs },
    "supervisor-starting",
  );
  // The pending-permission registry parsed the cap at import, before any
  // logger existed; this second parse only surfaces the one documented WARN.
  permissionMaxHoursEnv(logger);

  const registry = new SessionRegistry(logger);

  installPermissionCapTeardown({
    registry,
    permissions: pendingPermissions,
    logger,
    killGraceMs,
  });
  if (process.env.MAISTER_KEEPALIVE_MINUTES) {
    logger.warn(
      { replacement: "MAISTER_PERMISSION_MAX_HOURS" },
      "MAISTER_KEEPALIVE_MINUTES is set in the supervisor environment but is no longer read here — it is a WEB variable (ADR-180)",
    );
  }
  const app = Fastify({
    logger: loggerConfig,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
  });
  const hostState = bootExecutionHost({ runtimeRoot: root, logger });
  const companyBindingsOnTcp =
    listener.kind !== "workload" &&
    process.env.MAISTER_COMPANY_WORKSPACE_ENABLED === "1";
  const runnerChecks =
    listener.kind === "workload" || companyBindingsOnTcp
      ? registerProjectRunnerCheck(app, hostState, root, {
          registerProjectRoutes: listener.kind === "workload",
          requireCompanyEpoch: listener.kind === "workload",
        })
      : undefined;
  if (runnerChecks && listener.kind === "workload") {
    const executionEnvironment = await observeProcessEnvironment();
    const identity = {
      hostKey: hostState.hostKey,
      storeId: hostState.storeId,
      bootId: hostState.bootId,
    };
    app.get("/_workload/identity", async (_req, reply) => {
      if (!hostState.runtimeStorageAvailable()) return reply.code(503).send();
      return reply.send({ ...identity, executionEnvironment });
    });
    app.get(WORKLOAD_PROFILE_PATH, async (_req, reply) => {
      if (!hostState.runtimeStorageAvailable()) return reply.code(503).send();
      const { streamId, sequence } = hostState.nextRuntimeEventPosition();
      const { acknowledgedThrough } = hostState.runtimeEventOutboxStats();
      return reply.send(describeHostProcessWorkload(identity, release, {
        streamId,
        nextSequence: sequence,
        acknowledgedThrough,
      }));
    });
    app.get("/_workload/quiescence", async (_req, reply) => {
      if (!hostState.runtimeStorageAvailable()) return reply.code(503).send();
      if (registry.size() > 0 || hostState.pendingSessionProcesses().length > 0 ||
          hostState.hasUnretiredIsolationScopes() ||
          hostState.outstandingWorkspaceWorkloads() || !runnerChecks.fenceIdleChecks()) return reply.code(409).send();
      return reply.send(identity);
    });
    app.get("/_workload/conversion", async (_req, reply) => {
      if (!hostState.runtimeStorageAvailable()) return reply.code(503).send();
      const outbox = hostState.runtimeEventOutboxStats();
      const next = hostState.nextRuntimeEventPosition();
      if (runnerChecks.busy() || registry.size() !== 0 || hostState.pendingSessionProcesses().length !== 0 ||
        hostState.hasUnretiredIsolationScopes() ||
        outbox.unacknowledgedCount !== 0 || outbox.acknowledgedThrough === null ||
        next.streamId !== outbox.streamId ||
        BigInt(next.sequence) !== BigInt(outbox.acknowledgedThrough) + 1n)
        return reply.code(409).send();
      return reply.send({
        hostKey: hostState.hostKey, storeId: hostState.storeId,
        streamId: outbox.streamId, acknowledgedThrough: outbox.acknowledgedThrough,
      });
    });
  }

  logger.info(
    {
      node: process.versions.node,
      configHash: createHash("sha256")
        .update(JSON.stringify(hostState.limits))
        .digest("hex"),
      limits: hostState.limits,
      readBounds: {
        responseMaxBytes: MAX_OBJECT_RESPONSE_BYTES,
        activeResponses: MAX_ACTIVE_OBJECT_READS,
        spoolMaxBytes: MAX_OBJECT_RESPONSE_SPOOL_BYTES,
      },
    },
    "runtime-config-accepted",
  );
  const workspaceRoots = await resolveWorkspaceRoots({
    runtimeRoot: root,
    logger,
  });
  const stopRuntimeEventPruner = startRuntimeEventPruner(hostState, logger);

  const standTargetsFile = process.env.MAISTER_STAND_TRANSPORT_TARGETS_FILE;
  const standTransport = standTargetsFile
    ? loadStandTransport(standTargetsFile, logger)
    : undefined;

  if (runnerChecks) {
    registerWorkloadCompanyBindings(app, hostState, runnerChecks, logger);
  }
  registerRoutes(
    buildRegisterRoutesOptions({
      app,
      registry,
      logger,
      runtimeRoot: root,
      killGraceMs,
      hostState,
      workspaceRoots,
      isolation:
        listener.kind === "direct" && process.platform === "linux" && release
          ? await conversationDriver(hostState, root, release.buildId, logger)
          : undefined,
      producerPauseMaxMs: testProducerPauseMaxMs(),
      softwareRelease: release?.release,
      workspaceSources:
        runnerChecks && listener.kind === "workload"
          ? registerWorkloadProjectBindings(
              app,
              hostState,
              runnerChecks.approved,
              root,
              drivers?.protectedSetup,
              drivers?.protectedMcpProbe,
            )
          : undefined,
      companyWorkspaceEnabled: Boolean(runnerChecks),
      dispatchStandRestart: standTransport?.dispatch,
      readStandReceipt: standTransport?.readReceipt,
      observeStandOperation: standTransport?.observe,
      readStandLogs: standTransport?.logs,
      verifyStandOperation: standTransport?.verify,
    }),
  );

  const stopHeartbeat = startHeartbeatWatcher({
    registry,
    logger,
    intervalMs: heartbeatIntervalMs,
  });
  // D9 / S4.3: historical import admission is an out-of-band operator act read
  // once at boot. Nothing on the TCP listener can turn it on, shutdown disables
  // it, and a restart mints the next generation over the same durable ledger.
  let importListener: ImportListener | undefined;
  let importLedger: ImportProgressLedger | undefined;

  if (importConfig) {
    const manifest = loadOperatorManifest(importConfig);

    importLedger = openImportProgressLedger({
      file: join(
        importConfig.directory,
        `import-progress-${importConfig.importId}.sqlite`,
      ),
      importId: importConfig.importId,
      manifestDigest: manifest.digest,
    });
    for (const item of manifest.items) {
      importLedger.registerItem(item);
    }

    const { generation } = importLedger.enableGeneration();
    const admission = new ImportAdmissionRegistry();

    admission.enable({
      importId: importConfig.importId,
      generation,
      manifestDigest: manifest.digest,
    });
    importListener = await startImportListener({
      directory: importConfig.directory,
      importId: importConfig.importId,
      manifestDigest: manifest.digest,
      admission,
      ledger: importLedger,
      hostState,
      runtimeRoot: root,
      logger,
    });
    logger.warn(
      {
        event: "import_admission_enabled",
        importId: importConfig.importId,
        generation,
        manifestDigest: manifest.digest,
        items: manifest.items.length,
      },
      "historical import admission enabled",
    );
  }

  if (listener.kind === "workload") {
    if ("pipe" in listener) await app.listen({ path: listener.pipe });
    else await listenOnWorkloadSocket(app, listener.fd);
    logger.info("supervisor-workload-listening");
  } else {
    const host = process.argv.includes("--loopback") ? "127.0.0.1" : listener.host;
    await app.listen({ port: listener.port, host });
    logger.info({ port: listener.port, host }, "supervisor-listening");
  }

  let shuttingDown = false;
  const shutdown = async (signal: NodeJS.Signals): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    const startedAt = Date.now();
    const liveSessions = registry.size();
    const pendingPermissionsCount = pendingPermissions.totalSize();

    logger.info(
      { signal, liveSessions, pendingPermissionsCount },
      "shutdown-start",
    );
    stopHeartbeat();
    stopRuntimeEventPruner();
    await importListener?.close();
    importLedger?.close();

    const deadline = setTimeout(
      () => {
        // An unconfirmed drain leaves durable receipts for startup recovery.
        logger.fatal({}, "shutdown-deadline");
        process.exit(1);
      },
      shutdownGraceMs + killGraceMs + 5_000,
    );
    const closeConnections = setTimeout(
      () => app.server.closeAllConnections(),
      1_000,
    );

    try {
      // Fastify stops admission before the first await. Concurrent accepted
      // handlers finish before the final registry snapshot is drained.
      await Promise.all([
        app.close(),
        stopRegisteredSessions(registry, logger, shutdownGraceMs),
      ]);
      await stopRegisteredSessions(registry, logger, 1);
      registry.clear("shutdown");
      hostState.close();
      logger.info({ elapsedMs: Date.now() - startedAt }, "shutdown-done");
      await new Promise<void>((resolve, reject) =>
        logger.flush((error) => (error ? reject(error) : resolve())),
      );
      clearTimeout(closeConnections);
      clearTimeout(deadline);
      process.exit(0);
    } catch (error) {
      logger.fatal({ err: error }, "shutdown-failed");
      process.exit(1);
    }
  };

  process.on("SIGTERM", () => {
    void shutdown("SIGTERM");
  });
  process.on("SIGINT", () => {
    void shutdown("SIGINT");
  });
}

// Guard the auto-start so tests can import buildRegisterRoutesOptions without
// binding a port. Vitest sets process.env.VITEST in every test worker; prod and
// dev (tsx) never set it.
async function runEntryPoint(): Promise<void> {
  const argv = process.argv.slice(2);
  const gated = argv[0] === "--service-gate";
  if (gated) {
    if (process.platform !== "win32" || !process.env.MAISTER_WINDOWS_NATIVE)
      throw new Error("Native service gate requires the Windows service launcher");
    await new Promise<void>((resolve, reject) => {
      process.stdin.once("error", reject);
      process.stdin.once("readable", () => {
        const gate: Buffer | null = process.stdin.read(1);
        if (gate?.[0] !== 1) reject(new Error("The Windows service did not authorize process startup"));
        else resolve();
      });
      process.stdin.once("end", () => {
        reject(new Error("The native service process exited before authorization"));
        process.emit("SIGTERM", "SIGTERM");
      });
    });
    process.stdin.resume();
  }
  const args = gated ? argv.slice(1) : argv;
  if (gated && args.length === 1 && args[0] === "--workload-pipe") {
    const pipe = process.env.MAISTER_WORKLOAD_SOCKET;
    const prefix = "\\\\.\\pipe\\MAIsterBackend-";
    if (!pipe?.startsWith(prefix) || !/^[a-f0-9]{32}$/u.test(pipe.slice(prefix.length)))
      throw new Error("The Windows workload requires an isolated native backend pipe");
    await start({ kind: "workload", pipe });
    return;
  }
  if (args[0] === "--connector") {
    if (args.length !== 1)
      throw new Error("--connector takes no arguments");
    await runConnectorChannel();
    return;
  }
  if (args[0] === "--connector-cli") {
    await runConnectorCommand(args.slice(1));
    return;
  }
  if (args[0] === "--workload-socket") {
    if (args.length !== 1)
      throw new Error("--workload-socket takes no arguments");
    await start({ kind: "workload", fd: inheritedWorkloadSocket() });
    return;
  }
  if (args.includes("--release-info")) {
    const { values } = parseArgs({
      options: {
        "release-info": { type: "boolean" },
        "release-manifest": { type: "string" },
      },
    });
    const manifest = readSupervisorRelease(
      values["release-manifest"] ?? installedReleaseManifest,
    );
    process.stdout.write(`${JSON.stringify(manifest)}\n`);
    return;
  }
  if (process.env.VITEST) return;
  if (
    process.argv.length !== 2 &&
    !(process.argv.length === 3 && args[0] === "--loopback")
  )
    throw new Error("Unknown supervisor startup arguments");
  await start();
}

runEntryPoint().catch((err: unknown) => {
  // eslint-disable-next-line no-console
  console.error("supervisor failed to start:", err);
  process.exit(err instanceof ConnectorTerminalError ? 78 : 1);
});
