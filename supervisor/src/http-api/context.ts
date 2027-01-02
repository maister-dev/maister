import type { FastifyInstance } from "fastify";
import type { ServerResponse } from "node:http";
import type { Logger } from "pino";
import type { SharedMediaProfile } from "../../../runtime/media-storage-profile";
import type { DiagnosticsCache } from "../diagnostics-cache";
import type { HostState } from "../host-state";
import type { ModelCatalogCache } from "../model-catalog/cache";
import type { PendingProtectedCreate } from "../protected-create-admission";
import type { SupervisorRelease } from "../release-manifest";
import type { RegistryEntry, SessionRegistry } from "../registry";
import type {
  CommandEnvelope,
  SessionStatus,
  SupervisorDiagnosticsResponse,
  SupervisorHealthResponse,
} from "../types";
import type { WorkspaceSources } from "../workspace-source";
import type { RegisterRoutesOptions } from "./types";

import { conversationSafeLogFields } from "../private-log-fields";
import { join } from "node:path";

import { z, ZodError } from "zod";

import { redactEvidenceText } from "../../../runtime/evidence-redaction";
import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import { readSharedMediaProfiles } from "../../../runtime/media-storage-profile";
import { checkpointSession } from "../checkpoint-teardown";
import { CommandReceipts } from "../command-receipts";
import { createDiagnosticsCache } from "../diagnostics-cache";
import { outboxLimitOf } from "../host-runtime-errors";
import { HostRuntimeEventError } from "../host-state";
import { modelCatalogCache } from "../model-catalog/cache";
import { ModelSourceRegistry } from "../model-catalog/registry";
import { pendingPermissions } from "../pending-permissions";
import { PRODUCER_PAUSE_MAX_MS } from "../producer-pressure";
import { TurnWorkspaceViewStore } from "../prompt-confinement";
import { readInstalledSupervisorRelease } from "../release-manifest";
import { RuntimeEventPublisher } from "../runtime-event-publisher";
import { RuntimeEventSubscribers } from "../runtime-event-subscribers";
import { RuntimeEventSequenceSchema } from "../runtime-events";
import { completeRecoveredRuntimeObjectReceipts } from "../runtime-object-recovery";
import { RuntimeObjectRegistry } from "../runtime-objects";
import { recoverSessionProcessesOnBoot } from "../session-process-ownership";
import { STEER_ACP_TIMEOUT_MS } from "../acp-client";
import {
  errorBody,
  httpStatusForCode,
  isSupervisorError,
  SupervisorError,
} from "../types";
import { WorkspaceRegistry } from "../workspace-registry";
import { configuredWorkspaceSources } from "../workspace-source";

import {
  computeSupervisorDiagnostics,
  smokeCacheVersion,
} from "./diagnostics-probe";
import {
  DEFAULT_KILL_GRACE_MS,
  DIAGNOSTICS_STALE_WHILE_REVALIDATE_MS,
  DIAGNOSTICS_TTL_MS,
  SESSION_STATUSES,
  SUPERVISOR_VERSION,
} from "./types";

export type HttpApiContext = {
  opts: RegisterRoutesOptions;
  app: FastifyInstance;
  registry: SessionRegistry;
  logger: Logger;
  runtimeRoot: string;
  softwareRelease: string;
  installedRelease: SupervisorRelease | null;
  pendingProtectedCreates: Map<string, PendingProtectedCreate>;
  hostLifetime: AbortController;
  killGraceMs: number;
  steerTimeoutMs: number;
  producerPauseMaxMs: number;
  hostState: HostState;
  mcRegistry: ModelSourceRegistry;
  mcCache: ModelCatalogCache;
  runtimeEventSubscribers: RuntimeEventSubscribers;
  receipts: CommandReceipts;
  runtimeObjects: RuntimeObjectRegistry;
  sharedMediaProfiles: ReadonlyMap<string, SharedMediaProfile>;
  runtimeEvents: RuntimeEventPublisher;
  workspaces: WorkspaceRegistry;
  turnWorkspaceViews: TurnWorkspaceViewStore;
  workspaceSources: WorkspaceSources;
  diagnostics: DiagnosticsCache<SupervisorDiagnosticsResponse>;
  fenceLog: Logger;
  parkPausedProducer: (sessionId: string, pausedMs: number) => void;
};

export function createHttpApiContext(
  opts: RegisterRoutesOptions,
): HttpApiContext {
  const { app, registry, logger, runtimeRoot, hostState } = opts;

  if (!hostState) {
    throw new Error("registerRoutes requires an execution-host state store");
  }

  const softwareRelease = opts.softwareRelease ?? SUPERVISOR_VERSION;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const steerTimeoutMs = opts.steerTimeoutMs ?? STEER_ACP_TIMEOUT_MS;
  const producerPauseMaxMs = opts.producerPauseMaxMs ?? PRODUCER_PAUSE_MAX_MS;
  const mcRegistry = opts.modelCatalog?.registry ?? new ModelSourceRegistry();
  const mcCache = opts.modelCatalog?.cache ?? modelCatalogCache;
  const runtimeEventSubscribers =
    opts.runtimeEventSubscribers ?? new RuntimeEventSubscribers(logger);
  const receipts = new CommandReceipts(hostState, logger);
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

  // Durable object intents settle before any route exists: tombstones finish,
  // interrupted spools go, and sealed/deleted rows complete their receipts.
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
  // Initialized upfront before any route registration to eliminate TDZ hazards
  // when /capabilities or repository/workspace routes close over it.
  const workspaceSources: WorkspaceSources =
    opts.workspaceSources ?? configuredWorkspaceSources();
  const fenceLog = logger.child({ component: "execution-fence" });

  // ADR-224: one snapshot per registered route set (DIAG-12: memory only).
  const diagnostics = createDiagnosticsCache<SupervisorDiagnosticsResponse>({
    ttlMs: opts.diagnosticsCacheTtlMs ?? DIAGNOSTICS_TTL_MS,
    staleWhileRevalidateMs:
      opts.diagnosticsStaleWhileRevalidateMs ??
      DIAGNOSTICS_STALE_WHILE_REVALIDATE_MS,
    now: Date.now,
    compute: (startedAt) =>
      computeSupervisorDiagnostics(
        runtimeRoot,
        logger,
        startedAt,
        softwareRelease,
      ),
    sourceVersion: () => smokeCacheVersion(runtimeRoot, logger),
    logger: logger.child({ component: "diagnostics.cache" }),
  });

  // ADR-183 D6: a producer whose frames stayed paused by outbox pressure past
  // the bound is parked with ADR-180's graceful teardown, never killed first.
  const parkPausedProducer = (sessionId: string, pausedMs: number): void => {
    const entry = registry.get(sessionId);

    if (!entry) return;
    logger.warn(
      conversationSafeLogFields(entry.record.purpose, {
        sessionId,
        runId: entry.record.runId,
        pausedMs,
        boundMs: producerPauseMaxMs,
        unacknowledgedCount:
          hostState.runtimeEventOutboxStats().unacknowledgedCount,
      }),
      "producer-pause-exceeded",
    );
    void checkpointSession({
      entry,
      registry,
      permissions: pendingPermissions,
      logger,
      killGraceMs,
      cause: "outbox_pressure",
    }).catch((err: unknown) => {
      // Host-internal like the permission cap: no caller to answer, and the
      // stall pass and reconcile own a session that would not die.
      logger.error(
        conversationSafeLogFields(entry.record.purpose, {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        }),
        "checkpoint-pause-bound-escalated",
      );
    });
  };

  return {
    opts,
    app,
    registry,
    logger,
    runtimeRoot,
    softwareRelease,
    installedRelease:
      opts.installedRelease === undefined && opts.verifiedIsolation
        ? readInstalledSupervisorRelease()
        : (opts.installedRelease ?? null),
    pendingProtectedCreates: new Map(),
    hostLifetime: new AbortController(),
    killGraceMs,
    steerTimeoutMs,
    producerPauseMaxMs,
    hostState,
    mcRegistry,
    mcCache,
    runtimeEventSubscribers,
    receipts,
    runtimeObjects,
    sharedMediaProfiles,
    runtimeEvents,
    workspaces,
    turnWorkspaceViews,
    workspaceSources,
    diagnostics,
    fenceLog,
    parkPausedProducer,
  };
}

export function registerRootHooksAndErrorHandler(ctx: HttpApiContext): void {
  const {
    app,
    hostState,
    registry,
    logger,
    runtimeEventSubscribers,
    receipts,
    turnWorkspaceViews,
  } = ctx;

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

  app.addHook("preClose", async () => ctx.hostLifetime.abort());
  app.addHook("onClose", async () => unsubscribeStorageFailure());

  // preClose, not onClose: Fastify's server close waits for open sockets
  // before any onClose hook runs, so a paused subscriber would be forced shut
  // and counted as a disconnect. Ending it here counts it as shutdown.
  app.addHook("preClose", async () =>
    runtimeEventSubscribers.closeAll("shutdown"),
  );

  // D6 ordering invariant: `turn_lost` repair runs here, before the retirement
  // route below exists, so no reclamation can precede it. Boot no longer prunes
  // receipts at all — the only reclamation is that explicit handshake.
  app.addHook("onReady", async () => {
    await recoverSessionProcessesOnBoot(hostState, registry);
    const recoveredPromptReceipts = receipts.recoverAcceptedPrompts();

    if (recoveredPromptReceipts > 0)
      logger.warn(
        { recoveredPromptReceipts },
        "supervisor-startup-recovered-accepted-prompts",
      );
  });

  // Sweep any turn-bound private workspace views left behind by an abrupt crash
  // (and release their stale `turn-view:` spool reservations) before serving.
  app.addHook("onReady", async () => {
    await turnWorkspaceViews.sweepAllTurnViews();
  });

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

    logger.error({ code: "ACP_PROTOCOL" }, "unhandled-error");
    reply.status(500).send({ code: "ACP_PROTOCOL", message });
  });
}

export function runtimeEventSupervisorError(error: unknown): SupervisorError {
  if (error instanceof HostRuntimeEventError) {
    if (
      error.reason === "runtime_storage_unavailable" ||
      error.reason === "runtime_storage_pressure"
    )
      return new SupervisorError("EXECUTOR_UNAVAILABLE", error.message, {
        details: { reason: error.reason },
      });
    const outboxLimit = outboxLimitOf(error.reason);

    if (outboxLimit)
      return new SupervisorError("PRECONDITION", error.message, {
        details: { reason: "event_outbox_backpressure", outboxLimit },
      });
    const reason =
      error.reason === "replay_floor_exceeded"
        ? "replay_floor_lost"
        : error.reason;

    if (
      reason === "command_in_progress" ||
      reason === "command_invariant_conflict" ||
      reason === "stream_identity_conflict" ||
      reason === "replay_floor_lost" ||
      reason === "ack_not_contiguous" ||
      reason === "ack_beyond_emitted"
    ) {
      return new SupervisorError("PRECONDITION", error.message, {
        details: { reason },
      });
    }
  }

  return new SupervisorError(
    "ACP_PROTOCOL",
    error instanceof Error ? error.message : String(error),
  );
}

export function countSessionsByStatus(
  records: ReadonlyArray<{ status: SessionStatus }>,
): SupervisorHealthResponse["sessions"] {
  const counts: SupervisorHealthResponse["sessions"] = {
    live: 0,
    exited: 0,
    crashed: 0,
  };

  for (const record of records) {
    if (SESSION_STATUSES.includes(record.status)) {
      counts[record.status] += 1;
    }
  }

  return counts;
}

function queryValue(query: unknown, name: string): unknown {
  return query !== null && typeof query === "object"
    ? (query as Record<string, unknown>)[name]
    : undefined;
}

function invalidQuery(
  message: string,
  reason: "health_query_invalid" | "diagnostics_query_invalid",
): SupervisorError {
  return new SupervisorError("PRECONDITION", message, { details: { reason } });
}

export function parseHealthStreamOption(query: unknown): boolean {
  const value = queryValue(query, "includeStream");

  if (value === undefined || value === "false") return false;
  if (value === "true") return true;

  throw invalidQuery(
    "includeStream must occur once with the literal value true or false",
    "health_query_invalid",
  );
}

// ADR-224 DIAG-10: `refresh` forces a fresh probe; any other value — including
// a repeated parameter, which Fastify parses as an array — is refused before
// any compute starts.
export function parseDiagnosticsRefresh(query: unknown): boolean {
  const value = queryValue(query, "refresh");

  if (value === undefined) return false;
  if (value === "1" || value === "true") return true;

  throw invalidQuery(
    "refresh must occur once with the literal value 1 or true",
    "diagnostics_query_invalid",
  );
}

export function parseRuntimeEventCursor(
  header: string | string[] | undefined,
): string | null {
  if (header === undefined) return null;
  if (Array.isArray(header)) {
    throw new SupervisorError(
      "PRECONDITION",
      "Last-Event-ID must be one canonical decimal cursor",
      { details: { reason: "invalid_event_sequence" } },
    );
  }
  const parsed = RuntimeEventSequenceSchema.safeParse(header);

  if (!parsed.success) {
    throw new SupervisorError(
      "PRECONDITION",
      "Last-Event-ID must be a canonical signed-BIGINT decimal cursor",
      { details: { reason: "invalid_event_sequence" } },
    );
  }

  return parsed.data;
}

export async function waitForRuntimeEventAppend(
  hostState: HostState,
  streamId: string,
  response: ServerResponse,
): Promise<void> {
  if (response.destroyed) return;
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      clearTimeout(deadline);
      unsubscribe();
      response.off("close", stop);
      resolve();
    };
    const unsubscribe = hostState.subscribeRuntimeEvents((event) => {
      if (event.streamId === streamId) stop();
    });
    const deadline = setTimeout(stop, 2_000);

    response.once("close", stop);
  });
}

export function parseRuntimeObjectIdParam(params: unknown): string {
  const parsed = z
    .string()
    .guid()
    .safeParse((params as { id?: unknown }).id);

  if (!parsed.success) {
    throw new SupervisorError("PRECONDITION", "runtime object id is invalid", {
      details: { reason: "runtime_object_missing" },
    });
  }

  return parsed.data;
}

// ADR-166 X-EH-19: an evicted session's pending prompt answers 409 FENCED.
export function throwIfFenced(
  entry: RegistryEntry,
  envelope: CommandEnvelope,
): void {
  const hostEpoch = entry.record.fencedByEpoch;

  if (hostEpoch === undefined) return;

  throw new SupervisorError(
    "FENCED",
    `session ${entry.record.sessionId} was evicted by assignment epoch ${hostEpoch}`,
    {
      details: {
        reason: "assignment_fenced",
        runId: entry.record.runId,
        commandEpoch: envelope.fence.assignmentEpoch,
        hostEpoch,
      },
    },
  );
}
