import type { PendingProtectedCreate } from "./protected-create-admission";
import type { RegisterRoutesOptions } from "./http-route-helpers";
import type { WorkspaceSources } from "./workspace-source";

import { join } from "node:path";

import { ZodError } from "zod";

import { redactEvidenceText } from "../../runtime/evidence-redaction";
import { EXECUTION_HOST_KEY_HEADER } from "../../runtime/execution-host-address";
import { readSharedMediaProfiles } from "../../runtime/media-storage-profile";

import { STEER_ACP_TIMEOUT_MS } from "./acp-client";
import { CommandReceipts } from "./command-receipts";
import { HostRuntimeEventError } from "./host-runtime-errors";
import {
  createCommandRunner,
  createParkPausedProducer,
  DEFAULT_KILL_GRACE_MS,
  runtimeEventSupervisorError,
} from "./http-route-helpers";
import { registerDiagnosticRoutes } from "./http-routes-diagnostics";
import { registerRuntimeEventRoutes } from "./http-routes-runtime-events";
import { registerRuntimeObjectRoutes } from "./http-routes-runtime-objects";
import { registerSessionRoutes } from "./http-routes-sessions";
import { registerStandRoutes } from "./http-routes-stand";
import { registerLegacyWorkspaceRoutes } from "./http-routes-workspaces";
import { registerLivePreviewApi } from "./live-preview-api";
import { modelCatalogCache } from "./model-catalog/cache";
import { ModelSourceRegistry } from "./model-catalog/registry";
import { pendingPermissions } from "./pending-permissions";
import { PRODUCER_PAUSE_MAX_MS } from "./producer-pressure";
import { TurnWorkspaceViewStore } from "./prompt-confinement";
import { readInstalledSupervisorRelease } from "./release-manifest";
import { RuntimeEventPublisher } from "./runtime-event-publisher";
import { RuntimeEventSubscribers } from "./runtime-event-subscribers";
import { completeRecoveredRuntimeObjectReceipts } from "./runtime-object-recovery";
import { RuntimeObjectRegistry } from "./runtime-objects";
import { recoverSessionProcessesOnBoot } from "./session-process-ownership";
import {
  errorBody,
  httpStatusForCode,
  isSupervisorError,
  SupervisorError,
} from "./types";
import { currentIsolationCapability } from "./workload-profile";
import { registerWorkspacePreparation } from "./workspace-prepare-api";
import { WorkspaceRegistry } from "./workspace-registry";
import { configuredWorkspaceSources } from "./workspace-source";

export {
  EmptyPayloadSchema,
  type CheckpointResponse,
  type InputBody,
  type SpawnOverrides,
  type RegisterRoutesOptions,
  runtimeEventSupervisorError,
} from "./http-route-helpers";

const SUPERVISOR_VERSION = process.env.npm_package_version ?? "0.0.1";

export function registerRoutes(opts: RegisterRoutesOptions): void {
  const { app, registry, logger, runtimeRoot, hostState } = opts;

  if (!hostState) {
    throw new Error("registerRoutes requires an execution-host state store");
  }

  const softwareRelease = opts.softwareRelease ?? SUPERVISOR_VERSION;
  const installedRelease =
    opts.installedRelease === undefined && opts.verifiedIsolation
      ? readInstalledSupervisorRelease()
      : (opts.installedRelease ?? null);
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const steerTimeoutMs = opts.steerTimeoutMs ?? STEER_ACP_TIMEOUT_MS;
  const producerPauseMaxMs = opts.producerPauseMaxMs ?? PRODUCER_PAUSE_MAX_MS;
  const parkPausedProducer = createParkPausedProducer({
    registry,
    hostState,
    logger,
    killGraceMs,
    producerPauseMaxMs,
    permissions: pendingPermissions,
  });
  const mcRegistry = opts.modelCatalog?.registry ?? new ModelSourceRegistry();
  const mcCache = opts.modelCatalog?.cache ?? modelCatalogCache;

  app.addHook("onRequest", async (req, reply) => {
    const expected = req.headers[EXECUTION_HOST_KEY_HEADER];

    if (
      (expected !== undefined || req.url.startsWith("/v1/")) &&
      expected !== hostState.hostKey
    ) {
      await reply.status(409).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "addressed request belongs to a different execution host",
        details: { reason: "host_identity_mismatch" },
      });
    }
  });

  app.addContentTypeParser("application/octet-stream", (_request, body, done) =>
    done(null, body),
  );

  const unsubscribeStorageFailure = hostState.subscribeRuntimeStorageFailure(
    () => {
      registry.forEach((entry) => {
        if (entry.record.status !== "live") return;
        entry.record.abortOutput?.(
          new SupervisorError(
            "EXECUTOR_UNAVAILABLE",
            "runtime storage failed; required output could not be committed",
            { details: { reason: "runtime_storage_unavailable" } },
          ),
        );
      });
    },
  );

  app.addHook("onClose", async () => unsubscribeStorageFailure());
  const runtimeEventSubscribers =
    opts.runtimeEventSubscribers ?? new RuntimeEventSubscribers(logger);

  app.addHook("preClose", async () =>
    runtimeEventSubscribers.closeAll("shutdown"),
  );

  const receipts = new CommandReceipts(hostState, logger);
  const pendingProtectedCreates = new Map<string, PendingProtectedCreate>();
  const hostLifetime = new AbortController();

  app.addHook("preClose", async () => hostLifetime.abort());

  app.addHook("onReady", async () => {
    await recoverSessionProcessesOnBoot(hostState, registry);
    const recoveredPromptReceipts = receipts.recoverAcceptedPrompts();

    if (recoveredPromptReceipts > 0)
      logger.warn(
        { recoveredPromptReceipts },
        "supervisor-startup-recovered-accepted-prompts",
      );
  });

  const runtimeObjects = new RuntimeObjectRegistry(
    hostState,
    join(hostState.stateDirReal ?? runtimeRoot, "runtime-objects"),
    undefined,
    logger,
  );
  const sharedMediaProfiles = readSharedMediaProfiles(process.env);
  const runtimeEvents = new RuntimeEventPublisher(
    hostState,
    logger,
    undefined,
    runtimeObjects,
  );
  const objectRecovery = runtimeObjects.recoverAfterRestart();
  const recoveredObjectReceipts = completeRecoveredRuntimeObjectReceipts({
    state: hostState,
    objects: runtimeObjects,
    runtimeEvents,
    logger,
  });

  if (
    objectRecovery.deletionsFinished > 0 ||
    objectRecovery.partialsDiscarded > 0 ||
    recoveredObjectReceipts > 0
  ) {
    logger.info(
      { ...objectRecovery, recoveredObjectReceipts },
      "supervisor-startup-recovered-runtime-objects",
    );
  }
  const turnViewsRoot = join(
    hostState.stateDirReal ?? runtimeRoot,
    "turn-views",
  );
  const workspaces = new WorkspaceRegistry({
    state: hostState,
    roots: opts.workspaceRoots,
    excludedRoots: hostState.stateDirReal === null ? [turnViewsRoot] : [],
    runtimeRoot,
    logger,
    isWorkspaceLive: (id) =>
      registry
        .list()
        .some(
          (record) =>
            record.executionWorkspaceId === id && record.status === "live",
        ),
  });
  const turnWorkspaceViews = new TurnWorkspaceViewStore(turnViewsRoot, {
    spoolBudget: hostState,
  });

  app.addHook("onReady", async () => {
    await turnWorkspaceViews.sweepAllTurnViews();
  });

  const fenceLog = logger.child({ component: "execution-fence" });
  const runner = createCommandRunner({
    hostState,
    registry,
    receipts,
    runtimeEvents,
    pendingProtectedCreates,
    killGraceMs,
    fenceLog,
  });
  const workspaceSources: WorkspaceSources =
    opts.workspaceSources ?? configuredWorkspaceSources();

  app.setErrorHandler((err, req, reply) => {
    if (
      err instanceof Error &&
      "code" in err &&
      err.code === "FST_ERR_CTP_BODY_TOO_LARGE" &&
      req.url.startsWith("/v1/")
    ) {
      return reply.status(413).send({
        code: "PRECONDITION",
        message: "The addressed request exceeds the body limit",
        details: { reason: "request_too_large" },
      });
    }
    hostState.reportRuntimeStorageFailure(err);
    if (!hostState.runtimeStorageAvailable()) {
      reply.status(503).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "runtime storage requires repair",
        details: { reason: "runtime_storage_unavailable" },
      });

      return;
    }
    if (err instanceof HostRuntimeEventError) {
      const failure = runtimeEventSupervisorError(err);

      reply.status(httpStatusForCode(failure.code)).send(errorBody(failure));

      return;
    }
    if (isSupervisorError(err)) {
      const status =
        err.details?.reason === "runtime_object_range_invalid"
          ? 416
          : err.details?.reason === "runtime_object_too_large"
            ? 413
            : httpStatusForCode(err.code);

      reply.status(status).send(errorBody(err));

      return;
    }

    if (err instanceof ZodError) {
      const message = err.issues
        .map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`)
        .join("; ");

      reply.status(409).send({ code: "PRECONDITION", message });

      return;
    }

    const message = redactEvidenceText(
      err instanceof Error ? err.message : String(err),
    ).text;

    logger.error({ err: message }, "unhandled-error");
    reply.status(500).send({ code: "ACP_PROTOCOL", message });
  });

  registerDiagnosticRoutes({
    app,
    opts,
    registry,
    hostState,
    runtimeRoot,
    softwareRelease,
    installedRelease,
    workspaceSources,
    runtimeEventSubscribers,
    mcRegistry,
    mcCache,
    runner,
    fenceLog,
    logger,
  });

  registerLivePreviewApi(app, hostState, workspaces);
  registerWorkspacePreparation({
    app,
    state: hostState,
    registry: workspaces,
    sessions: registry,
    objects: runtimeObjects,
    events: runtimeEvents,
    runtimeRoot,
    sources: workspaceSources,
    offlineWorkspaceCommand: opts.offlineWorkspaceCommand,
    readCurrentIsolationCapability: () =>
      currentIsolationCapability(
        hostState,
        installedRelease,
        opts.verifiedIsolation,
      ),
    requirePriorEpochRetirement: runner.requirePriorEpochRetirementForFence,
    onWorkspaceReleased: ({ runId, workspaceId, generation }) =>
      turnWorkspaceViews.releaseWorkspaceViews(runId, workspaceId, generation),
    logger,
  });

  registerRuntimeObjectRoutes({
    app,
    hostState,
    receipts,
    runtimeObjects,
    runtimeEvents,
    sharedMediaProfiles,
    runner,
    fenceLog,
  });

  registerRuntimeEventRoutes({
    app,
    hostState,
    runtimeEventSubscribers,
    logger,
  });

  registerStandRoutes({
    app,
    opts,
    runner,
  });

  registerSessionRoutes({
    app,
    opts,
    hostState,
    registry,
    workspaces,
    receipts,
    runtimeObjects,
    runtimeEvents,
    turnWorkspaceViews,
    pendingProtectedCreates,
    hostLifetime,
    installedRelease,
    killGraceMs,
    steerTimeoutMs,
    producerPauseMaxMs,
    parkPausedProducer,
    runner,
    fenceLog,
    logger,
  });

  registerLegacyWorkspaceRoutes({
    app,
    opts,
    hostState,
    registry,
    workspaces,
    receipts,
    workspaceSources,
    turnWorkspaceViews,
    runtimeRoot,
    runner,
    logger,
  });
}
