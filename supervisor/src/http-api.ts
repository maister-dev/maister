import type { RegisterRoutesOptions } from "./http-api/types";

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

import { z, ZodError, type ZodType } from "zod";

import { safeDownloadHeaders } from "../../runtime/safe-download";
import { MAX_OBJECT_RESPONSE_BYTES, objectDigest, objectEtag } from "../../runtime/object-integrity";
import { readSharedMediaProfiles } from "../../runtime/media-storage-profile";
import { MAX_SHARED_MEDIA_BYTES, s3MediaStore, SharedMediaError } from "../../runtime/s3-media-store";
import { safeErrorCauseChain } from "../../runtime/safe-error-cause";
import { redactEvidenceText } from "../../runtime/evidence-redaction";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  CAPABILITY_PROFILE_HEADER,
  EXECUTION_HOST_CAPABILITY_VARY,
  EXECUTION_ISOLATION_HEADER,
  WORKSPACE_GIT_RECOVERY_HEADER,
  OPERATIONAL_WORKSPACE_HEADER,
  WORKSPACE_OUTPUT_VERIFICATION_HEADER,
  EXECUTION_HOST_KEY_HEADER,
  WORKLOAD_WEB_ORIGIN_HEADER,
} from "../../runtime/execution-host-address";
import {
  isMcpPreparationPayload,
  type McpPreparationRequest,
} from "../../runtime/mcp-distribution";

import {
  reconcileRunSessionProcesses,
  recoverSessionProcessesOnBoot,
} from "./session-process-ownership";
import {
  createAcpConnection,
  sendPromptOnConnection,
  STEER_ACP_TIMEOUT_MS,
  steerOnConnection,
  type SteerAttempt,
} from "./acp-client";
import { retainedOutputBudget } from "./bounded-acp-stream";
import {
  adapterSmokeCachePath,
  isMissingFile,
  readAdapterSmokeCache,
  smokeDiagnosticForAdapter,
  type AdapterSmokeCacheRead,
} from "./adapter-smoke-cache";
import {
  listAdapterRuntimes,
  resolveAdapterBinary,
  type AdapterRuntime,
} from "./adapter-registry";
import {
  CommandReceipts,
  REPLAYED_HEADER,
  receiptToResponse,
  type CommandOutcome,
} from "./command-receipts";
import { takeContextMountPreamble } from "./context-mounts";
import { addressedClaudeSettings } from "./claude-tool-arbitration";
import {
  StandDispatchPayloadSchema,
  StandLogsSelectorSchema,
  StandObservationSelectorSchema,
  StandReceiptSelectorSchema,
  StandVerifySelectorSchema,
  type DispatchStandRestart,
  type ObserveStandOperation,
  type ReadStandLogs,
  type ReadStandReceipt,
  type VerifyStandOperation,
} from "./stand-operations/contracts";
import { attachCost } from "./cost";
import {
  applyFence,
  evictLowerEpochSessions,
  terminateSessionProcess,
  requestOwnedSessionTermination,
  waitForChildExit,
} from "./execution-fence";
import { finishProgressTurn } from "./guardrail-progress";
import { createDiagnosticsCache } from "./diagnostics-cache";
import { executionHostCapabilities } from "./data-plane-capabilities";
import { currentIsolationCapability, type VerifiedIsolationSource } from "./workload-profile";
import { readInstalledSupervisorRelease, type SupervisorRelease } from "./release-manifest";
import {
  configuredWorkspaceSources,
  listWorkspaceSourceRefs,
  observeWorkspaceSource,
  WorkspaceRefListingQuery,
  WorkspaceRepositoryId,
  WorkspaceSourceQuery,
} from "./workspace-source";
import type { WorkspaceSources } from "./workspace-source";
import { verifyWorkspaceSourcePin } from "./prepare-owned-workspace";
import { registerWorkspacePreparation } from "./workspace-prepare-api";
import { registerLivePreviewApi } from "./live-preview-api";
import { registerWorkspacePreparation } from "./workspace-prepare-api";
import {
  createHttpApiContext,
  registerRootHooksAndErrorHandler,
  runtimeEventSupervisorError,
} from "./http-api/context";
import { registerCatalogAndMcpRoutes } from "./http-api/routes-catalog-mcp";
import { registerDiagnosticRoutes } from "./http-api/routes-diagnostics";
import { registerHealthCapabilitiesRoutes } from "./http-api/routes-health-capabilities";
import { registerRepositoryRoutes } from "./http-api/routes-repositories";
import { registerRuntimeEventRoutes } from "./http-api/routes-runtime-events";
import { registerRuntimeObjectRoutes } from "./http-api/routes-runtime-objects";
import { registerSessionRoutes } from "./http-api/routes-sessions";
import { registerStandOperationRoutes } from "./http-api/routes-stand-operations";
import { registerWorkspaceAndCommandRoutes } from "./http-api/routes-workspaces-commands";
import { EmptyPayloadSchema, type SpawnOverrides } from "./http-api/types";

// ADR-166: the `payload` of every enveloped teardown-class command
// (checkpoint, cancel, delete, workspace release) is `{}`. Strict, so callers
// cannot smuggle body-controlled fields onto those surfaces (D11
// identifier-table rule).
export const EmptyPayloadSchema = z.object({}).strict();

const InputBodySchema = z
  .object({
    kind: z.literal("permission"),
    action: z.enum(["select", "cancel"]),
    requestId: z.string().guid(),
    optionId: z.string().min(1).optional(),
    reason: z.string().min(1).max(256).optional(),
  })
  .refine((b) => (b.action === "select" ? Boolean(b.optionId) : true), {
    message: "optionId is required when action='select'",
    path: ["optionId"],
  });

export type CheckpointResponse = {
  alreadyCheckpointed: boolean;
  sessionId: string;
  monotonicId: number;
};

export type InputBody = z.infer<typeof InputBodySchema>;

const DEFAULT_KILL_GRACE_MS = 5_000;
// ADR-224: diagnostics snapshot freshness (fresh) and stale-servable window.
const DIAGNOSTICS_TTL_MS = 30_000;
const DIAGNOSTICS_STALE_WHILE_REVALIDATE_MS = 300_000;
const SUPERVISOR_STARTED_AT_MS = Date.now();
const SUPERVISOR_VERSION = process.env.npm_package_version ?? "0.0.1";
const DIAGNOSTIC_ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const DIAGNOSTIC_ENV_REFS: readonly string[] = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "DASHSCOPE_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_PROJECT",
  "OPENAI_API_KEY",
  "ZAI_API_KEY",
];
// ADR-180: the terminal reasons that mean "parked with its deferreds
// cancelled, so the answer is still good". `fenced` is deliberately absent — a
// fenced session means a newer driver generation owns the run, and
// `assignment_fenced` is that case's existing arm. `intentional` is present
// because a graceful shutdown now also cancels rather than rejects, leaving
// exactly the same answerable-but-sessionless state; its reachability through
// this route is low (the supervisor is going down, so a connection error is
// likelier) but the PREDICATE is the contract, not the reachability.
const INTENTIONALLY_PARKED: ReadonlySet<IntentionalReason> = new Set([
  "checkpoint",
  "intentional",
]);

const SESSION_STATUSES: readonly SessionStatus[] = [
  "live",
  "exited",
  "crashed",
];

export type SpawnOverrides = {
  binary?: string;
  preArgs?: string[];
};

export type RegisterRoutesOptions = {
  app: FastifyInstance;
  registry: SessionRegistry;
  logger: Logger;
  runtimeRoot: string;
  softwareRelease?: string;
  workspaceSources?: WorkspaceSources;
  companyWorkspaceEnabled?: boolean;
  verifiedIsolation?: VerifiedIsolationSource;
  installedRelease?: SupervisorRelease | null;
  killGraceMs?: number;
  // ADR-182: the host's bound on one steer; tests shorten it.
  steerTimeoutMs?: number;
  // ADR-183: the producer pause bound; tests shorten it (a code constant,
  // never an operator setting).
  producerPauseMaxMs?: number;
  // ADR-224: diagnostics snapshot TTL / SWR overrides for tests (code
  // constants in production, never operator settings).
  diagnosticsCacheTtlMs?: number;
  diagnosticsStaleWhileRevalidateMs?: number;
  spawnOverrides?: SpawnOverrides;
  // ADR-076 model-catalog resolver. Injected so tests can stub the source set
  // and the cache; main.ts wires the real registry (with Phase-2 sources) and
  // the shared cache singleton.
  modelCatalog?: {
    registry: ModelSourceRegistry;
    cache?: ModelCatalogCache;
  };
  // ADR-166: the execution-host state store (identity, fences, receipts,
  // handles) and the realpath'd adoption roots — both derived once, in
  // main.ts (tests build their own).
  hostState: HostState;
  workspaceRoots: string[];
  // ADR-167 amendment 2026-09-25: the per-boot `/runtime-events` subscriber
  // registry. Injected only so a suite can read what a subscriber buffers.
  runtimeEventSubscribers?: RuntimeEventSubscribers;
  dispatchStandRestart?: DispatchStandRestart;
  readStandReceipt?: ReadStandReceipt;
  observeStandOperation?: ObserveStandOperation;
  readStandLogs?: ReadStandLogs;
  verifyStandOperation?: VerifyStandOperation;
};

type SessionIdParams = { Params: { id: string } };
type CommandIdParams = { Params: { commandId: string } };

type ParsedCommand<T> = {
  envelope: CommandEnvelope;
  payload: T;
};

type SessionCommandKind = (typeof SESSION_COMMAND_KINDS)[number];

const SESSION_COMMAND_KIND_SET: ReadonlySet<string> = new Set(
  SESSION_COMMAND_KINDS,
);

function isSessionCommandKind(kind: CommandKind): kind is SessionCommandKind {
  return SESSION_COMMAND_KIND_SET.has(kind);
}

function countSessionsByStatus(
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

function parseHealthStreamOption(query: unknown): boolean {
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
function parseDiagnosticsRefresh(query: unknown): boolean {
  const value = queryValue(query, "refresh");

  if (value === undefined) return false;
  if (value === "1" || value === "true") return true;

  throw invalidQuery(
    "refresh must occur once with the literal value 1 or true",
    "diagnostics_query_invalid",
  );
}

// ADR-183 D-D1: the one admission table. Soft (unACKed) pressure refuses
// `new_work` and `producer`, the hard budget refuses `resolve` too, and
// nothing refuses a `teardown` — whatever the session record's liveness. A
// session teardown names its producer wallet; the store credits it only while
// that wallet is open.
function receiptAdmission(
  kind: CommandKind,
  context: { payload?: unknown; entry?: RegistryEntry },
): ReceiptAdmission {
  switch (kind) {
    case "session.create":
      return {
        kind: "producer",
        outputBindingCount:
          StartSessionRequestSchema.parse(context.payload).outputObjects
            ?.length ?? 0,
      };
    case "session.prompt":
    case "workspace.adopt":
    case "workspace.prepare":
    case "workspace.materialize":
    case "workspace.integrity.capture":
    case "workspace.integrity.advance":
    case "workspace.run":
    case "workspace.checkpoint":
    case "workspace.restore":
    case "workspace.sync":
    case "workspace.publish":
    case "workspace.preserve":
    case "workspace.publication":
    case "runtime_object.reserve":
    case "runtime_object.upload":
    case "mcp.prepare":
    case "stand.dispatch":
      return { kind: "new_work" };
    case "session.input":
    case "session.steer":
    case "workspace.observe_head":
    case "workspace.integrity.verify":
      return { kind: "resolve" };
    case "session.cancel":
    case "session.checkpoint":
    case "session.delete":
      return {
        kind: "teardown",
        walletId: context.entry?.record.createdByCommandId,
      };
    case "workspace.release":
    case "workspace.cancel":
    case "runtime_object.delete":
      return { kind: "teardown" };
  }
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

function parseRuntimeEventCursor(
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

async function waitForRuntimeEventAppend(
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

async function isExecutableFile(candidate: string): Promise<boolean> {
  try {
    const info = await stat(candidate);

    if (!info.isFile()) return false;
    await access(candidate, fsConstants.X_OK);

    return true;
  } catch {
    return false;
  }
}

async function findExecutablePath(binary: string): Promise<string | null> {
  const bundled = bundledWindowsAdapter(binary);
  if (bundled) return await isExecutableFile(bundled) ? bundled : null;
  const candidates = binary.includes("/") || binary.includes("\\")
    ? [binary]
    : (process.env.PATH ?? "").split(delimiter).filter(Boolean).map((entry) => join(entry, binary));
  for (const candidate of candidates.flatMap(windowsExecutableCandidates)) {
    if (await isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function diagnosticEnvRefs(): SupervisorDiagnosticsResponse["envRefs"] {
  const configured = (process.env.MAISTER_DIAGNOSTIC_ENV_REFS ?? "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => DIAGNOSTIC_ENV_NAME_RE.test(name));
  const names = Array.from(new Set([...DIAGNOSTIC_ENV_REFS, ...configured]));

  return names
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ({
      name,
      present: Boolean(process.env[name]),
    }));
}

function versionProbeArgs(runtime: AdapterRuntime): readonly string[] | null {
  return runtime.versionProbeArgs;
}

const VERSION_PROBE_MAX_OUTPUT_CHARS = 4_096;

const PROBE_ALLOWED_ENV_NAMES = new Set([
  "PATH",
  "HOME",
  "TMPDIR",
  "TEMP",
  "TMP",
  "LANG",
  "TZ",
  "USER",
  "LOGNAME",
  "SHELL",
  "TERM",
  "SystemRoot",
  "SYSTEMROOT",
  "PATHEXT",
]);

function sanitizedProbeEnv(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(nativeEnvironment(process.env)).filter(
      ([name]) =>
        PROBE_ALLOWED_ENV_NAMES.has(name) ||
        name.startsWith("LC_") ||
        name.startsWith("XDG_"),
    ),
  );
}

function appendBounded(current: string, chunk: Buffer, limit: number): string {
  if (current.length >= limit) return current;

  return (current + chunk.toString("utf8")).slice(0, limit);
}

async function probeAdapterVersion(
  runtime: AdapterRuntime,
  binary: string,
  configuredBinary: string,
): Promise<{ version: string | null; error: string | null }> {
  const args = versionProbeArgs(runtime);

  if (!args) return { version: null, error: null };

  return new Promise((resolveP) => {
    let settled = false;
    let timedOut = false;
    let stdout = "";
    let stderr = "";
    let timer: ReturnType<typeof setTimeout>;
    let killWaitTimer: ReturnType<typeof setTimeout> | undefined;
    const launch = nativeAdapterLaunch(configuredBinary, args);
    const child = spawn(launch.binary === configuredBinary ? binary : launch.binary, launch.arguments, {
      env: sanitizedProbeEnv(),
      stdio: ["ignore", "pipe", "pipe"],
      ...(process.platform !== "win32" ? { detached: true } : {}),
    });
    const settle = (result: {
      version: string | null;
      error: string | null;
    }) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (killWaitTimer) clearTimeout(killWaitTimer);
      resolveP(result);
    };

    timer = setTimeout(() => {
      timedOut = true;
      try {
        if (child.pid !== undefined && process.platform !== "win32") {
          process.kill(-child.pid, "SIGKILL");
        } else {
          child.kill("SIGKILL");
        }
      } catch {
        try {
          child.kill("SIGKILL");
        } catch {
          /* already exited */
        }
      }
      child.stdout?.destroy();
      child.stderr?.destroy();
      if (
        child.pid === undefined ||
        child.exitCode !== null ||
        child.signalCode !== null
      ) {
        settle({ version: null, error: "version probe timed out" });

        return;
      }
      child.once("exit", () => {
        settle({ version: null, error: "version probe timed out" });
      });
      killWaitTimer = setTimeout(() => {
        settle({ version: null, error: "version probe timed out" });
      }, 500);
      killWaitTimer.unref();
    }, 1_000);
    timer.unref();

    child.stdout?.on("data", (chunk: Buffer) => {
      stdout = appendBounded(stdout, chunk, VERSION_PROBE_MAX_OUTPUT_CHARS);
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr = appendBounded(stderr, chunk, VERSION_PROBE_MAX_OUTPUT_CHARS);
    });
    child.once("error", (err) => {
      settle({ version: null, error: redactEvidenceText(err.message).text });
    });
    child.once("close", (code, signal) => {
      if (timedOut) {
        settle({ version: null, error: "version probe timed out" });

        return;
      }
      if (code !== 0) {
        const safeStderr = redactEvidenceText(stderr.trim()).text.slice(0, 512);
        const exitDesc = signal
          ? `killed by ${signal}`
          : `exited ${code ?? "unknown"}`;

        settle({
          version: null,
          error: safeStderr
            ? `version probe ${exitDesc}: ${safeStderr}`
            : `version probe ${exitDesc}`,
        });

        return;
      }

      const rawVersion =
        (stdout.trim() || stderr.trim()).split(/\r?\n/)[0]?.trim() || null;
      const version = rawVersion
        ? redactEvidenceText(rawVersion).text.slice(0, 256)
        : null;

      settle({ version, error: null });
    });
  });
}

async function diagnoseAdapterBinary(
  runtime: AdapterRuntime,
  smokeCache: AdapterSmokeCacheRead,
  logger: Logger,
): Promise<SupervisorDiagnosticsResponse["adapters"][number]> {
  const resolution = resolveAdapterBinary({ adapter: runtime.id });
  const smoke = smokeDiagnosticForAdapter(runtime.id, smokeCache);

  const isOverride = resolution.source === "override";
  const source: "path" | "override" = isOverride ? "override" : "path";
  const executablePath = await findExecutablePath(resolution.binary);
  const versionProbe = executablePath
    ? await probeAdapterVersion(runtime, executablePath, resolution.binary)
    : { version: null, error: null };
  const available =
    executablePath !== null && !versionProbe.error && smoke.status !== "error";
  const error =
    executablePath === null
      ? isOverride
        ? `adapter override is not executable: ${resolution.binary}`
        : `adapter binary not found on PATH: ${resolution.binary}`
      : (versionProbe.error ??
        (smoke.status === "error" ? smoke.reason : null));
  const diagnostic = {
    id: runtime.id,
    binary: resolution.binary,
    source,
    path: executablePath ?? (isOverride ? resolution.binary : null),
    available,
    version: versionProbe.version,
    error,
    smoke,
  };

  logger.debug(
    {
      adapter: runtime.id,
      source,
      available,
      smokeStatus: smoke.status,
      staleReason: smoke.readOnlySession.staleReason,
    },
    "adapter diagnostics computed",
  );

  return diagnostic;
}

// ADR-224: one full host probe. `startedAt` becomes `checkedAt`, so a cached
// snapshot reports when its probe began, not when it was served.
async function computeSupervisorDiagnostics(
  runtimeRoot: string,
  logger: Logger,
  startedAt: number,
  softwareRelease: string,
): Promise<SupervisorDiagnosticsResponse> {
  const smokeCache = await readAdapterSmokeCache(
    adapterSmokeCachePath(runtimeRoot),
  );

  return {
    status: "ready",
    version: softwareRelease,
    checkedAt: new Date(startedAt).toISOString(),
    adapters: await Promise.all(
      listAdapterRuntimes().map((runtime) =>
        diagnoseAdapterBinary(runtime, smokeCache, logger),
      ),
    ),
    envRefs: diagnosticEnvRefs(),
    workloadReadiness: {
      ghCli: await probeHostGhCliReadiness(),
      allowedMcpDigests: allowedMcpDigests(),
    },
  };
}

// ADR-224 DIAG-07: the smoke cache is rewritten by an external script, so its
// mtime is the snapshot's source version; an absent file is `null`.
async function smokeCacheVersion(
  runtimeRoot: string,
  logger: Logger,
): Promise<number | null> {
  try {
    return (await stat(adapterSmokeCachePath(runtimeRoot))).mtimeMs;
  } catch (err) {
    // A missing file is normal; any other failure is a host fault, so it is
    // logged before the version degrades to `null`.
    if (!isMissingFile(err)) {
      logger.warn(
        { err: err instanceof Error ? err.message : String(err) },
        "adapter smoke cache cannot be inspected; treating the file as absent",
      );
    }

    return null;
  }
}

export function registerRoutes(opts: RegisterRoutesOptions): void {
  const { app, registry, logger, runtimeRoot } = opts;
  const softwareRelease = opts.softwareRelease ?? SUPERVISOR_VERSION;
  const installedRelease = opts.installedRelease === undefined && opts.verifiedIsolation
    ? readInstalledSupervisorRelease()
    : opts.installedRelease ?? null;
  const killGraceMs = opts.killGraceMs ?? DEFAULT_KILL_GRACE_MS;
  const steerTimeoutMs = opts.steerTimeoutMs ?? STEER_ACP_TIMEOUT_MS;
  const producerPauseMaxMs = opts.producerPauseMaxMs ?? PRODUCER_PAUSE_MAX_MS;

  registerRootHooksAndErrorHandler(ctx);

  // Exact original root route registration order on FastifyInstance:
  // 1. Health & capabilities
  registerHealthCapabilitiesRoutes(ctx);

  if (!hostState) {
    throw new Error("registerRoutes requires an execution-host state store");
  }

  app.addHook("onRequest", async (req, reply) => {
    const expected = req.headers[EXECUTION_HOST_KEY_HEADER];

    if ((expected !== undefined || req.url.startsWith("/v1/")) &&
        expected !== hostState.hostKey) {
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

  // preClose, not onClose: Fastify's server close waits for open sockets
  // before any onClose hook runs, so a paused subscriber would be forced shut
  // and counted as a disconnect. Ending it here counts it as shutdown.
  app.addHook("preClose", async () =>
    runtimeEventSubscribers.closeAll("shutdown"),
  );
  // D6 ordering invariant: `turn_lost` repair runs here, before the retirement
  // route below exists, so no reclamation can precede it. Boot no longer prunes
  // receipts at all — the only reclamation is that explicit handshake.
  const receipts = new CommandReceipts(hostState, logger);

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

  // Sweep any turn-bound private workspace views left behind by an abrupt crash
  // (and release their stale `turn-view:` spool reservations) before serving.
  app.addHook("onReady", async () => {
    await turnWorkspaceViews.sweepAllTurnViews();
  });
  const fenceLog = logger.child({ component: "execution-fence" });

  // ADR-166 D4/D10 (strict): every host-bound command is a `CommandEnvelope`
  // whose `payload` is the route's body. A bare body is refused by name
  // (`missing_envelope`) before anything else is read; `guard` lets a route
  // refuse a payload shape by name too (the create route's `legacy_field`).
  function parseCommandBody<T>(
    body: unknown,
    kind: CommandKind,
    payloadSchema: ZodType<T, unknown>,
    options: { route: string; guard?: (payload: unknown) => void },
  ): ParsedCommand<T> {
    if (!isEnvelopedBody(body)) {
      throw new SupervisorError(
        "PRECONDITION",
        `${options.route} requires a command envelope`,
        { details: { reason: "missing_envelope" } },
      );
    }

    const envelope = CommandEnvelopeSchema.parse(body);

    if (envelope.command.kind !== kind) {
      throw new SupervisorError(
        "PRECONDITION",
        `command.kind ${envelope.command.kind} does not match route kind ${kind}`,
      );
    }

    // Discovery alone cannot authorize dispatch. Until a qualified launcher
    // owns this command, refuse the protected variant before receipt admission.
    if (
      Object.hasOwn(envelope.payload, "isolationIntent") ||
      Object.hasOwn(envelope.payload, "isolationBinding")
    )
      throw new SupervisorError(
        "PRECONDITION",
        "The requested workload isolation is unavailable",
        { details: { reason: "isolation_unavailable" } },
      );
    options.guard?.(envelope.payload);

    return { envelope, payload: payloadSchema.parse(envelope.payload) };
  }

  // ADR-166 D5: the durable completion signal that is NOT the long-lived HTTP
  // response. The host outbox records post-terminal completion independently
  // of the ACP session's lifecycle.
  type SessionCommandEvent = Extract<SessionEvent, { type: "session.command" }>;

  function createCommandEvent(
    entry: RegistryEntry,
    event: Omit<SessionCommandEvent, "sessionId" | "monotonicId">,
  ): SessionCommandEvent {
    entry.record.monotonicId += 1;

    return {
      ...event,
      sessionId: entry.record.sessionId,
      monotonicId: entry.record.monotonicId,
    };
  }

  function emitCommandEvent(
    entry: RegistryEntry,
    event: SessionCommandEvent,
    canonicallyPersisted: boolean,
  ): void {
    if (canonicallyPersisted) {
      registry.emitCanonicallyPersisted(entry.record.sessionId, event);
    } else {
      entry.emitter.emit(SESSION_EVENT_CHANNEL, event);
    }
  }

  function commandStatus(
    outcome: CommandOutcome,
  ): "succeeded" | "failed" | "fenced" {
    if (outcome.status < 400) return "succeeded";

    const body = outcome.body as SupervisorErrorBody | null;

    return body?.code === "FENCED" ? "fenced" : "failed";
  }

  // ADR-166 D6 handler order for every enveloped route: parse → fence (persist
  // the high-water) → receipt lookup / in-flight join → execute → write
  // receipt → respond (+ `session.command` events). The lower-epoch eviction
  // a fence advance triggers runs INSIDE the in-flight execution, so a
  // concurrent duplicate of the same command id joins the eviction instead of
  // executing beside it (E-EH-04).
  /** Terminal receipts only replay evidence; every potentially executable command must first retire older owners. */
  async function requirePriorEpochRetirement(
    envelope: CommandEnvelope,
  ): Promise<void> {
    const previous = receipts.lookup(envelope.command.id);

    if (previous && previous.phase !== "accepted") return;
    await evictLowerEpochSessions({
      registry,
      runId: envelope.fence.runId,
      epoch: envelope.fence.assignmentEpoch,
      killGraceMs,
      logger: fenceLog,
    });
    await reconcileRunSessionProcesses(
      hostState,
      registry,
      envelope.fence.runId,
    );
  }

  async function runCommand(args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    kind: CommandKind;
    expectedRunId?: string;
    entry?: RegistryEntry;
    runtimeEvent?: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  }): Promise<void> {
    const { reply, parsed, kind, entry } = args;
    const envelope = parsed.envelope;
    const sessionKind = isSessionCommandKind(kind) ? kind : null;
    const admission = receiptAdmission(kind, {
      payload: parsed.payload,
      entry,
    });
    const commandEvents = new Map<
      "accepted" | "completed" | "rejected",
      SessionCommandEvent
    >();

    applyFence({
      state: hostState,
      fence: envelope.fence,
      expectedRunId: args.expectedRunId,
      logger: fenceLog,
    });
    await requirePriorEpochRetirement(envelope);

    const outcome = await receipts.execute({
      envelope,
      hostSessionId: entry?.record.sessionId,
      persistReceipt: args.runtimeEvent
        ? (transition) => {
            const event = args.runtimeEvent?.(transition);

            if (event)
              hostState.putReceiptWithRuntimeEvent(
                transition.row,
                event,
                transition.admission,
              );
            else hostState.putReceipt(transition.row, transition.admission);
          }
        : entry && sessionKind
          ? (transition) => {
              const status = commandStatus(transition.outcome);
              const event = createCommandEvent(entry, {
                type: "session.command",
                commandId: envelope.command.id,
                kind: sessionKind,
                phase:
                  transition.phase === "accepted" ? "accepted" : "completed",
                ...(transition.phase === "accepted"
                  ? {}
                  : status === "succeeded"
                    ? {
                        status,
                        result: (transition.outcome.body ?? {}) as Record<
                          string,
                          unknown
                        >,
                      }
                    : {
                        status,
                        error: transition.outcome.body as SupervisorErrorBody,
                      }),
              });

              hostState.putReceiptWithRuntimeEvent(
                transition.row,
                runtimeEvents.sessionEventInput(entry.record, event),
                transition.admission,
              );
              commandEvents.set(transition.phase, event);
            }
          : undefined,
      afterReceipt:
        entry && sessionKind
          ? (transition) => {
              const event = commandEvents.get(transition.phase);

              if (!event) {
                throw new Error(
                  `canonical command event was not persisted for ${envelope.command.id}`,
                );
              }
              emitCommandEvent(entry, event, true);
            }
          : undefined,
      admission,
      run: async () => {
        try {
          return await args.execute();
        } catch (error) {
          if (error instanceof HostRuntimeEventError)
            throw runtimeEventSupervisorError(error);
          throw error;
        }
      },
    });

    if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");

    if (outcome.status === 204) {
      reply.status(204).send();

      return;
    }

    reply.status(outcome.status).send(outcome.body);
  }

  async function runRestartableUploadCommand(args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    expectedRunId: string;
    runtimeEvent: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  }): Promise<void> {
    applyFence({
      state: hostState,
      fence: args.parsed.envelope.fence,
      expectedRunId: args.expectedRunId,
      logger: fenceLog,
    });
    await requirePriorEpochRetirement(args.parsed.envelope);
    const outcome = await receipts.executeRestartableUpload({
      admission: receiptAdmission("runtime_object.upload", {}),
      envelope: args.parsed.envelope,
      hostSessionId:
        args.parsed.envelope.payload &&
        typeof args.parsed.envelope.payload === "object" &&
        "objectId" in args.parsed.envelope.payload
          ? String(args.parsed.envelope.payload.objectId)
          : undefined,
      persistReceipt: (transition) => {
        const event = args.runtimeEvent(transition);

        if (event)
          hostState.putReceiptWithRuntimeEvent(
            transition.row,
            event,
            transition.admission,
          );
        else hostState.putReceipt(transition.row, transition.admission);
      },
      run: async () => {
        return args.execute();
      },
    });

    if (outcome.replayed) args.reply.header(REPLAYED_HEADER, "true");
    args.reply.status(outcome.status).send(outcome.body);
  }

  function assertRuntimeObjectDeleteFence(
    object: HostRuntimeObjectRow,
    envelope: CommandEnvelope,
  ): void {
    const fence = envelope.fence;

    if (fence.hostKey !== hostState.hostKey) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different execution host",
        { details: { reason: "host_mismatch", runId: fence.runId } },
      );
    }
    if (fence.runId !== object.runId) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different run",
        { details: { reason: "run_mismatch", runId: fence.runId } },
      );
    }
    if (
      fence.assignmentId !== object.assignmentId ||
      fence.assignmentEpoch !== object.assignmentEpoch
    ) {
      throw new SupervisorError(
        "FENCED",
        "runtime object deletion does not match the object's immutable assignment",
        { details: { reason: "assignment_fenced", runId: fence.runId } },
      );
    }
  }

  async function runRuntimeObjectDeleteCommand(args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    objectId: string;
    object: HostRuntimeObjectRow | null;
    runtimeEvent: (transition: {
      phase: "accepted" | "completed" | "rejected";
      outcome: CommandOutcome;
    }) => AppendRuntimeEventInput | null;
    execute: () => Promise<CommandOutcome>;
  }): Promise<void> {
    if (args.object) {
      assertRuntimeObjectDeleteFence(args.object, args.parsed.envelope);
    } else if (args.parsed.envelope.fence.hostKey !== hostState.hostKey) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different execution host",
        {
          details: {
            reason: "host_mismatch",
            runId: args.parsed.envelope.fence.runId,
          },
        },
      );
    }
    const outcome = await receipts.execute({
      admission: receiptAdmission("runtime_object.delete", {}),
      envelope: args.parsed.envelope,
      hostSessionId: args.object?.id ?? args.objectId,
      persistReceipt: (transition) => {
        const event = args.runtimeEvent(transition);

        if (event)
          hostState.putReceiptWithRuntimeEvent(
            transition.row,
            event,
            transition.admission,
          );
        else hostState.putReceipt(transition.row, transition.admission);
      },
      run: args.execute,
    });

    if (outcome.replayed) args.reply.header(REPLAYED_HEADER, "true");
    if (outcome.status === 204) {
      args.reply.status(204).send();

      return;
    }
    args.reply.status(outcome.status).send(outcome.body);
  }

  async function runAsyncPromptCommand(args: {
    reply: FastifyReply;
    parsed: ParsedCommand<unknown>;
    entry: RegistryEntry;
    execute: () => Promise<CommandOutcome>;
  }): Promise<void> {
    const { reply, parsed, entry } = args;
    const envelope = parsed.envelope;
    const commandEvents = new Map<
      "accepted" | "completed" | "rejected",
      SessionCommandEvent
    >();

    applyFence({
      state: hostState,
      fence: envelope.fence,
      expectedRunId: entry.record.runId,
      logger: fenceLog,
    });
    await requirePriorEpochRetirement(envelope);

    const otherActiveIds = new Set(entry.record.activePromptCommandIds);

    if (entry.record.activePromptCommandId) {
      otherActiveIds.add(entry.record.activePromptCommandId);
    }
    otherActiveIds.delete(envelope.command.id);
    if (
      otherActiveIds.size > 0 &&
      (envelope.requestVersion === 2 ||
        [...otherActiveIds].some(
          (id) => receipts.lookup(id)?.requestVersion === 2,
        )) &&
      !receipts.lookup(envelope.command.id)
    ) {
      throw new SupervisorError(
        "PRECONDITION",
        "session already has an active prompt",
        {
          details: { reason: "command_in_progress" },
        },
      );
    }
    let promptViewsCleaned = false;
    const cleanupPromptCommand = (): void => {
      if (promptViewsCleaned) return;
      promptViewsCleaned = true;
      entry.record.activePromptCommandIds?.delete(envelope.command.id);
      if (entry.record.activePromptCommandId === envelope.command.id) {
        const latest = entry.record.activePromptCommandIds
          ? [...entry.record.activePromptCommandIds].at(-1)
          : undefined;

        if (latest) entry.record.activePromptCommandId = latest;
        else delete entry.record.activePromptCommandId;
      }
      if (entry.record.activePromptCommandIds?.size === 0) {
        delete entry.record.activePromptCommandIds;
      }
      const injected = entry.record.injectedSteerViewIds;

      for (const [steerId, parentId] of injected ?? []) {
        if (parentId !== envelope.command.id) continue;
        injected?.delete(steerId);
        void turnWorkspaceViews.releaseTurnViews(entry.record.runId, steerId);
      }
      void turnWorkspaceViews.releaseTurnViews(
        entry.record.runId,
        envelope.command.id,
      );
    };
    const outcome = await receipts.executeAsync({
      admission: receiptAdmission("session.prompt", {}),
      envelope,
      hostSessionId: entry.record.sessionId,
      persistReceipt: (transition) => {
        const persist = (): void => {
          const status = commandStatus(transition.outcome);
          let receiptBody = transition.outcome.body;

          if (
            envelope.requestVersion === 2 &&
            transition.phase === "completed" &&
            status === "succeeded"
          ) {
            const accepted = hostState.getReceipt(envelope.command.id);
            const response = transition.outcome.responseReference;

            if (
              !accepted?.acceptedSequence ||
              !accepted.requestDigest ||
              !response
            ) {
              throw new SupervisorError(
                "ACP_PROTOCOL",
                "command output evidence is incomplete",
                {
                  details: { reason: "required_output_incomplete" },
                },
              );
            }
            const position = hostState.nextRuntimeEventPosition();
            const manifest = {
              schema: "maister.command-output.v2" as const,
              commandId: envelope.command.id,
              ...envelope.fence,
              hostSessionId: entry.record.sessionId,
              requestSha256: accepted.requestDigest,
              streamId: position.streamId,
              acceptedSequence: accepted.acceptedSequence,
              terminalSequence: position.sequence,
              response,
            };
            const output = runtimeObjects.captureCommandOutput({
              manifest,
              funding: {
                kind: "wallet",
                walletId: entry.record.createdByCommandId,
              },
            });

            receiptBody = {
              ...(receiptBody as Record<string, unknown>),
              output: {
                ...output,
                commandId: envelope.command.id,
                hostSessionId: entry.record.sessionId,
                acceptedSequence: accepted.acceptedSequence,
                terminalSequence: position.sequence,
              },
            };
          }
          const event = createCommandEvent(entry, {
            type: "session.command",
            commandId: envelope.command.id,
            kind: "session.prompt",
            phase: transition.phase === "accepted" ? "accepted" : "completed",
            ...(transition.phase === "accepted"
              ? {}
              : status === "succeeded"
                ? {
                    status,
                    result: (receiptBody ?? {}) as Record<string, unknown>,
                  }
                : {
                    status,
                    error: transition.outcome.body as SupervisorErrorBody,
                  }),
          });

          hostState.putReceiptWithRuntimeEvent(
            { ...transition.row, body: receiptBody },
            runtimeEvents.commandReceiptEventInput(entry.record, event, {
              ...transition.row,
              body: receiptBody,
            }),
            transition.admission,
          );
          commandEvents.set(transition.phase, event);
        };

        persist();
      },
      afterReceipt: (transition) => {
        const event = commandEvents.get(transition.phase);

        if (!event) {
          throw new Error(
            `canonical command event was not persisted for ${envelope.command.id}`,
          );
        }
        if (transition.phase === "accepted") {
          entry.record.cancelRequested = false;
          (entry.record.activePromptCommandIds ??= new Set()).add(
            envelope.command.id,
          );
          entry.record.activePromptCommandId = envelope.command.id;
          emitCommandEvent(entry, event, true);

          return;
        }
        emitCommandEvent(entry, event, true);
      },
      onFinally: cleanupPromptCommand,
      run: async () => {
        try {
          return await args.execute();
        } finally {
          if (
            entry.record.outputTeardownStarted ||
            entry.child.exitCode !== null ||
            entry.child.signalCode !== null
          ) {
            await entry.record.outputDrained;
          }
        }
      },
    });

    if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
    reply.status(outcome.status).send(outcome.body);
  }

  // Check authority again after asynchronous file preparation and steering
  // barriers. A released or superseded handle must not reach the adapter.
  function workspaceFileRootsForTurn(
    entry: RegistryEntry,
    blocks: readonly unknown[] | undefined,
  ): WorkspaceFileRoots | undefined {
    if (!blocks?.some(isWorkspaceFileBlock)) return undefined;
    const ws = hostState.getWorkspace(entry.record.executionWorkspaceId);

    if (!ws?.fileRoots || ws.releasedAt || ws.runId !== entry.record.runId)
      throw invalidFileRefError();
    if (
      entry.record.workspaceGeneration !== undefined &&
      hostState.getWorkspaceExecutionState(ws.id)?.generation !==
        entry.record.workspaceGeneration
    )
      throw new SupervisorError("FENCED", "Workspace generation has changed", {
        details: { reason: "stale_workspace_generation" },
      });

    return ws.fileRoots;
  }

  // ADR-182 / ADR-245: the prompt and steer routes confine and resolve content
  // blocks through one helper, so a steer can carry exactly what a prompt can.
  // Any single bad block aborts the entire turn before ACP is ever invoked.
  async function preparePromptContentBlocks(input: {
    entry: RegistryEntry;
    sessionId: string;
    commandId: string;
    fence: CommandEnvelope["fence"];
    blocks: readonly unknown[] | undefined;
    route: "prompt" | "steer";
  }): Promise<acp.ContentBlock[] | undefined> {
    const { entry } = input;
    const isHostOwned = entry.record.workspaceOwnershipKind === "host_owned";
    const uriViolation = contentBlockUriViolation(input.blocks, {
      worktreePath: entry.record.worktreePath,
      repoPath: entry.record.repoPath,
      runDir: dirname(entry.record.logPath),
      confineRoot: entry.record.confineRoot,
      forbidCallerFileLinks: isHostOwned,
    });

    if (uriViolation) {
      logger.warn(
        { sessionId: input.sessionId, status: 409 },
        `${input.route} route: content-block URI confinement violation`,
      );
      throw new SupervisorError(
        "PRECONDITION",
        "Prompt resource reference escapes the run sandbox",
        { details: { reason: "invalid_file_reference" } },
      );
    }

    const roots = workspaceFileRootsForTurn(entry, input.blocks);

    try {
      return await resolvePromptRuntimeObjects({
        blocks: input.blocks,
        resolver: runtimeObjects,
        promptImageSupported: entry.record.promptImageSupported,
        workspaceFileResolver: roots
          ? {
              resolveWorkspaceFileRef: async (block, index) => {
                const reference =
                  block.type === "workspace_file_ref"
                    ? {
                        root: roots.workspace,
                        relativePath: block.relativePath,
                        ordinal: block.ordinal,
                      }
                    : {
                        ...localFileReference(block.uri, [
                          roots.workspace,
                          roots.repo,
                          entry.record.runFileRoot,
                        ]),
                        // Negotiated workspace ordinals occupy 0 through 29.
                        ordinal: 30 + index,
                      };
                const pinned = await turnWorkspaceViews.pinWorkspaceFileRef({
                  runId: entry.record.runId,
                  commandId: input.commandId,
                  sessionId: input.sessionId,
                  workspaceId: entry.record.executionWorkspaceId,
                  workspaceGeneration: entry.record.workspaceGeneration ?? null,
                  ...reference,
                  name: block.name,
                });

                return { path: pinned.viewPath, name: pinned.name };
              },
            }
          : undefined,
        runId: entry.record.runId,
        assignmentId: input.fence.assignmentId,
        assignmentEpoch: input.fence.assignmentEpoch,
      });
    } catch (error) {
      await turnWorkspaceViews.releaseTurnViews(
        entry.record.runId,
        input.commandId,
      );
      if (roots) {
        const mapped = isSupervisorError(error)
          ? error
          : error instanceof HostRuntimeEventError &&
              error.reason === "runtime_storage_pressure"
            ? new SupervisorError(
                "EXECUTOR_UNAVAILABLE",
                "Turn resource storage is under pressure",
                {
                  cause: error,
                  details: { reason: "runtime_storage_pressure" },
                },
              )
            : new SupervisorError(
                "EXECUTOR_UNAVAILABLE",
                "Turn resource storage is unavailable",
                {
                  cause: error,
                  details: { reason: "runtime_storage_unavailable" },
                },
              );

        logger.warn(
          {
            sessionId: input.sessionId,
            commandId: input.commandId,
            reason: mapped.details?.reason ?? "runtime_storage_unavailable",
          },
          "failed to prepare turn resources",
        );
        throw mapped;
      }
      throw error;
    }
  }

  // ADR-182 D-B6: a prompt is not written to the adapter while a steer named
  // before it is unanswered, so a steer aimed at an earlier turn never lands in
  // this one. A steer admitted after the prompt names this prompt itself. The
  // wait is bounded by the steer timeout (EDGE-STR-06 is what lies past it).
  async function awaitSteerBarrier(entry: RegistryEntry): Promise<void> {
    const barrier = entry.record.steerInFlight;

    if (!barrier) return;
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        barrier,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, steerTimeoutMs);
          timer.unref();
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  function steerRefusal(args: {
    sessionId: string;
    commandId: string;
    parentCommandId: string;
    reason: "steer_unsupported" | "steer_no_active_turn" | "steer_timeout";
    message: string;
    activePromptCommandId?: string | null;
    adapterOutcome?: SteerAdapterOutcome;
  }): SupervisorError {
    logger.warn(
      {
        sessionId: args.sessionId,
        commandId: args.commandId,
        parentCommandId: args.parentCommandId,
        reason: args.reason,
        adapterOutcome: args.adapterOutcome ?? null,
      },
      "steer-refused",
    );

    return new SupervisorError("CONFLICT", args.message, {
      details: {
        reason: args.reason,
        parentCommandId: args.parentCommandId,
        ...(args.activePromptCommandId !== undefined
          ? { activePromptCommandId: args.activePromptCommandId }
          : {}),
        ...(args.adapterOutcome ? { adapterOutcome: args.adapterOutcome } : {}),
      },
    });
  }

  function isPromptActive(entry: RegistryEntry, commandId: string): boolean {
    return (
      entry.record.activePromptCommandId === commandId ||
      (entry.record.activePromptCommandIds?.has(commandId) ?? false)
    );
  }

  // ADR-182 D-B2: only the active OWNED prompt can be steered; the checks run
  // before any ACP call and again, synchronously, right before it.
  function assertSteerable(
    entry: RegistryEntry,
    sessionId: string,
    commandId: string,
    parentCommandId: string,
  ): void {
    if (
      entry.record.status !== "live" ||
      entry.child.exitCode !== null ||
      entry.child.signalCode !== null ||
      !entry.connection ||
      !entry.acpSessionId
    ) {
      throw new SupervisorError("PRECONDITION", "session not live");
    }
    if (!sessionSteeringSupported(entry.record)) {
      throw steerRefusal({
        sessionId,
        commandId,
        parentCommandId,
        reason: "steer_unsupported",
        message: "the session's adapter did not advertise steering",
      });
    }
    if (
      entry.record.cancelRequested ||
      !isPromptActive(entry, parentCommandId)
    ) {
      throw steerRefusal({
        sessionId,
        commandId,
        parentCommandId,
        reason: "steer_no_active_turn",
        message: "the parent prompt is not the session's running turn",
        activePromptCommandId: entry.record.activePromptCommandId ?? null,
      });
    }
  }

  async function executeSteer(input: {
    entry: RegistryEntry;
    sessionId: string;
    parsed: ParsedCommand<SteerBody>;
  }): Promise<CommandOutcome> {
    const { entry, sessionId, parsed } = input;
    const commandId = parsed.envelope.command.id;
    const { parentCommandId } = parsed.payload;
    const startedAt = Date.now();

    assertSteerable(entry, sessionId, commandId, parentCommandId);
    const contentBlocks = (await preparePromptContentBlocks({
      entry,
      sessionId,
      commandId,
      fence: parsed.envelope.fence,
      blocks: parsed.payload.contentBlocks,
      route: "steer",
    })) as acp.ContentBlock[];

    let retainedByParent = false;
    let release: () => void = () => undefined;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const previous = entry.record.steerInFlight;
    const barrier = previous
      ? Promise.all([previous, current]).then(() => undefined)
      : current;

    entry.record.steerInFlight = barrier;

    try {
      // Steers of one session reach the adapter one at a time: a steer that
      // makes the adapter start an unowned turn has that turn cancelled
      // before the next steer is checked, so none lands in it.
      if (previous) await previous;
      throwIfFenced(entry, parsed.envelope);
      assertSteerable(entry, sessionId, commandId, parentCommandId);
      workspaceFileRootsForTurn(entry, parsed.payload.contentBlocks);
      const connection = entry.connection as AcpConnection;
      const acpSessionId = entry.acpSessionId as string;

      // One timeout budget per steer, waiting included, so the host still
      // answers before the manager's delivery timeout. A steer whose budget
      // went on the wait is refused without reaching the adapter.
      const remainingMs = steerTimeoutMs - (Date.now() - startedAt);
      const attempt: SteerAttempt =
        remainingMs > 0
          ? await steerOnConnection(
              connection,
              {
                adapter: entry.record.adapter,
                acpSessionId,
                contentBlocks,
                timeoutMs: remainingMs,
              },
              logger,
            )
          : { kind: "timeout" };

      throwIfFenced(entry, parsed.envelope);
      // Injection acknowledges delivery. The adapter can defer opening a
      // resource until the parent continues, including after a lost ACK.
      if (
        (attempt.kind === "injected" ||
          (attempt.kind === "timeout" && remainingMs > 0)) &&
        isPromptActive(entry, parentCommandId) &&
        parsed.payload.contentBlocks.some(isWorkspaceFileBlock)
      ) {
        (entry.record.injectedSteerViewIds ??= new Map()).set(
          commandId,
          parentCommandId,
        );
        retainedByParent = true;
      }
      if (attempt.kind === "injected") {
        const latencyMs = Date.now() - startedAt;

        logger.info(
          {
            sessionId,
            commandId,
            parentCommandId,
            promptBytes: Buffer.byteLength(
              JSON.stringify(parsed.payload.contentBlocks),
            ),
            latencyMs,
          },
          "steer-injected",
        );

        return {
          status: 200,
          body: { outcome: "injected", parentCommandId, latencyMs },
        };
      }
      if (attempt.kind === "timeout") {
        logger.warn({ sessionId, commandId, parentCommandId }, "steer-timeout");
        throw steerRefusal({
          sessionId,
          commandId,
          parentCommandId,
          reason: "steer_timeout",
          message: `the steer was not answered within ${steerTimeoutMs} ms`,
        });
      }
      if (attempt.adapterOutcome === "startedNewTurn") {
        await cancelUnownedTurn({
          entry,
          sessionId,
          acpSessionId,
          commandId,
          parentCommandId,
        });
      }
      throw steerRefusal({
        sessionId,
        commandId,
        parentCommandId,
        reason: "steer_no_active_turn",
        message: `the adapter answered ${attempt.adapterOutcome} instead of injecting`,
        adapterOutcome: attempt.adapterOutcome,
      });
    } finally {
      release();
      if (entry.record.steerInFlight === barrier)
        delete entry.record.steerInFlight;
      if (!retainedByParent)
        await turnWorkspaceViews.releaseTurnViews(
          entry.record.runId,
          commandId,
        );
    }
  }

  // ADR-182 D-B5: `startedNewTurn` means the adapter found no running turn and
  // started one nobody owns. Its cancel is sent (best effort — the adapter
  // decides when the turn stops) before the refusal is written, and any
  // permission it raised is released rather than leaked.
  async function cancelUnownedTurn(args: {
    entry: RegistryEntry;
    sessionId: string;
    acpSessionId: string;
    commandId: string;
    parentCommandId: string;
  }): Promise<void> {
    logger.warn(
      {
        sessionId: args.sessionId,
        commandId: args.commandId,
        parentCommandId: args.parentCommandId,
      },
      "steer-started-unowned-turn",
    );
    try {
      await args.entry.connection?.cancel({ sessionId: args.acpSessionId });
    } catch (err) {
      logger.error(
        {
          sessionId: args.sessionId,
          commandId: args.commandId,
          err: err instanceof Error ? err.message : String(err),
        },
        "steer-unowned-turn-cancel-failed",
      );
    }
    for (const requestId of pendingPermissions.requestIds(args.sessionId)) {
      pendingPermissions.cancel(
        args.sessionId,
        requestId,
        "steer-unowned-turn",
      );
    }
  }

  // ADR-183 D7: a prompt the host's own pause bound interrupted names the
  // park — the token `/input` already mints — so the manager parks instead of
  // failing. Only this checkpoint: a route or permission-cap checkpoint has a
  // manager owner already, and its rejection evidence is unchanged. The code
  // stays ACP_PROTOCOL; a genuine output failure other than the interrupted
  // turn's incomplete output keeps its own evidence.
  function throwIfParkedByPressure(
    entry: RegistryEntry,
    error?: unknown,
  ): void {
    if (
      error !== undefined &&
      !(
        entry.checkpointTransportOpen &&
        entry.connection?.signal.aborted &&
        isSupervisorError(error) &&
        (error === entry.connection.signal.reason ||
          error.cause === entry.connection.signal.reason)
      )
    )
      return;
    if (
      !entry.intentionalShutdown ||
      entry.intentionalReason !== "checkpoint" ||
      entry.intentionalCause !== "outbox_pressure" ||
      (entry.record.outputFailure &&
        entry.record.outputFailure.details?.reason !==
          "required_output_incomplete")
    )
      return;
    throw new SupervisorError(
      "ACP_PROTOCOL",
      "the execution host checkpointed the session while the prompt ran",
      {
        details: { reason: "session_checkpointed", cause: "outbox_pressure" },
      },
    );
  }

  function throwIfProducerOutputFailed(
    entry: RegistryEntry,
    cause?: unknown,
  ): void {
    const failure = entry.record.outputFailure;

    if (failure)
      throw new SupervisorError(failure.code, failure.message, {
        details: failure.details,
        cause,
      });
  }

  async function executePromptTurn(input: {
    entry: RegistryEntry;
    sessionId: string;
    parsed: ParsedCommand<SendPromptRequest>;
  }): Promise<CommandOutcome> {
    const { entry, sessionId, parsed } = input;
    const body = parsed.payload;

    if (
      entry.record.status !== "live" ||
      entry.child.exitCode !== null ||
      entry.child.signalCode !== null
    ) {
      throw new SupervisorError("PRECONDITION", "session not live");
    }
    if (!entry.connection || !entry.acpSessionId) {
      throw new SupervisorError(
        "PRECONDITION",
        "session has no ACP connection",
      );
    }
    const contentBlocks = await preparePromptContentBlocks({
      entry,
      sessionId,
      commandId: parsed.envelope.command.id,
      fence: parsed.envelope.fence,
      blocks: body.contentBlocks,
      route: "prompt",
    });

    entry.record.stepId = body.stepId;
    (entry.record.activePromptCommandIds ??= new Set()).add(
      parsed.envelope.command.id,
    );
    entry.record.activePromptCommandId = parsed.envelope.command.id;
    if (body.nodeAttemptId) entry.record.nodeAttemptId = body.nodeAttemptId;
    else delete entry.record.nodeAttemptId;

    const chatHitlId = parseGateChatHitlId(body.stepId);
    let chatBuf = "";
    const chatBudget = retainedOutputBudget();
    const chatListener = (event: SessionEvent): void => {
      if (event.type !== "session.update") return;
      const update = event.update as {
        sessionUpdate?: string;
        content?: { type?: string; text?: string };
      } | null;

      if (
        update?.sessionUpdate === "agent_message_chunk" &&
        update.content?.type === "text" &&
        typeof update.content.text === "string"
      ) {
        chatBudget.reserve(update.content.text.length * 2);
        chatBuf += update.content.text;
      }
    };

    if (chatHitlId) entry.emitter.on(SESSION_EVENT_CHANNEL, chatListener);
    entry.record.readOnlyTurn = body.readOnlyTurn === true;
    const mountPreamble = takeContextMountPreamble(entry.record);
    const workspacePreamble = entry.record.workspacePackageInstructions;
    entry.record.workspacePackageInstructions = undefined;
    const preamble = [mountPreamble, workspacePreamble].filter(Boolean).join("\n\n");

    if (mountPreamble) {
      logger.info(
        {
          sessionId,
          mounts: entry.record.contextMounts?.map((mount) => mount.slug),
        },
        "context-mount preamble prepended",
      );
    }

    let response: Awaited<ReturnType<typeof sendPromptOnConnection>>;
    let responseReference: ImmutableObjectReference | undefined;
    let awaitingAcpResponse = true;

    await awaitSteerBarrier(entry);
    try {
      throwIfFenced(entry, parsed.envelope);
      if (!entry.record.cancelRequested)
        workspaceFileRootsForTurn(entry, body.contentBlocks);
      // A cancel during file preparation or the steering barrier reached
      // the adapter before this turn. Do not start work after that ACK.
      response = entry.record.cancelRequested
        ? { stopReason: "cancelled" }
        : await sendPromptOnConnection(
            entry.connection,
            {
              adapter: entry.record.adapter,
              acpSessionId: entry.acpSessionId,
              stepId: body.stepId,
              prompt: body.prompt,
              contentBlocks,
              preamble: preamble || undefined,
              isUserCancel: () => entry.record.cancelRequested === true,
              checkpointStopReason: () =>
                entry.intentionalShutdown &&
                entry.intentionalReason === "checkpoint" &&
                entry.checkpointTransportOpen === true &&
                entry.intentionalCause !== "outbox_pressure" &&
                !entry.record.outputFailure
                  ? (entry.record.hookHaltRule ?? "checkpoint")
                  : undefined,
            },
            logger,
          );
      awaitingAcpResponse = false;
      if (parsed.envelope.requestVersion === 2) {
        const accepted = hostState.getReceipt(parsed.envelope.command.id);

        if (!accepted?.requestDigest) {
          throw new SupervisorError(
            "ACP_PROTOCOL",
            "accepted command request digest is missing",
            {
              details: { reason: "required_output_incomplete" },
            },
          );
        }
        // Capture before the decoder releases this response continuation. Large
        // opaque metadata must not survive across asynchronous sealing work.
        responseReference = runtimeObjects.captureCommandResponse({
          ...parsed.envelope.fence,
          hostSessionId: sessionId,
          commandId: parsed.envelope.command.id,
          requestSha256: accepted.requestDigest,
          response,
          funding: {
            kind: "producer",
            walletId: entry.record.createdByCommandId,
          },
        });
        response = { stopReason: response.stopReason };
      }
    } catch (error) {
      chatBudget.release();
      throwIfFenced(entry, parsed.envelope);
      throwIfParkedByPressure(entry, error);
      throwIfProducerOutputFailed(entry, error);
      if (
        isSupervisorError(error) &&
        error.code === "CHECKPOINT" &&
        error.details?.reason === "session_checkpointed"
      ) {
        // The command receipt follows the same durable terminal barrier as
        // an unexpected disconnect; application never races a missing exit.
        if (!(await waitForChildExit(entry, killGraceMs)))
          throw new SupervisorError(
            "EXECUTOR_UNAVAILABLE",
            "checkpointed prompt has no durable session terminal",
            { details: { reason: "required_output_incomplete" }, cause: error },
          );
        throwIfFenced(entry, parsed.envelope);
        throwIfProducerOutputFailed(entry, error);
        logger.info(
          {
            sessionId,
            commandId: parsed.envelope.command.id,
            ...error.details,
          },
          "[FIX] prompt interrupted by intentional checkpoint",
        );
        throw error;
      }
      // A closed ACP transport cannot carry another turn. Its method rejection
      // may arrive before Node publishes the child's exit; let the heartbeat
      // durably publish the crashed incarnation before this command's failed
      // receipt is written. Otherwise the web owner can apply an ordinary node
      // failure before the causal session.crashed event exists in the stream.
      if (
        awaitingAcpResponse &&
        entry.connection?.signal.aborted &&
        !entry.intentionalShutdown
      ) {
        if (entry.child.exitCode === null && entry.child.signalCode === null)
          requestOwnedSessionTermination(entry, "SIGKILL", logger);
        const terminalSettled = await waitForChildExit(entry, killGraceMs);

        // A terminal purge settles the bounded permission callbacks. Derive
        // the same precedence again from this causal barrier, not a timed tick.
        throwIfFenced(entry, parsed.envelope);
        throwIfParkedByPressure(entry, error);
        throwIfProducerOutputFailed(entry, error);
        if (!terminalSettled) {
          throw new SupervisorError(
            "EXECUTOR_UNAVAILABLE",
            "closed ACP transport has no durable session terminal",
            {
              details: { reason: "required_output_incomplete" },
              cause: error,
            },
          );
        }
        logger.warn(
          {
            sessionId,
            commandId: parsed.envelope.command.id,
            terminalStatus: entry.record.status,
          },
          "closed-acp-prompt-terminal-settled",
        );
      }
      throw error;
    } finally {
      entry.record.readOnlyTurn = false;
      if (entry.record.noProgressState)
        entry.record.noProgressState = finishProgressTurn(
          entry.record.noProgressState,
        );
      entry.record.cancelRequested = false;
      if (chatHitlId) entry.emitter.off(SESSION_EVENT_CHANNEL, chatListener);
    }
    try {
      throwIfFenced(entry, parsed.envelope);
      // ADR-183: a turn the outbox-pressure bound parked was cut short, even
      // when the adapter answered before it died — it is never a success.
      throwIfParkedByPressure(entry);
      throwIfProducerOutputFailed(entry);
      if (chatHitlId) {
        entry.record.monotonicId += 1;
        entry.emitter.emit(SESSION_EVENT_CHANNEL, {
          type: "session.chat_turn",
          sessionId,
          monotonicId: entry.record.monotonicId,
          hitlRequestId: chatHitlId,
          role: "agent",
          body: chatBuf,
        } satisfies SessionEvent);
      }
    } finally {
      chatBuf = "";
      chatBudget.release();
    }
    logger.info(
      {
        sessionId,
        stepId: body.stepId,
        stopReason: response.stopReason,
        readOnlyTurn: body.readOnlyTurn === true,
        commandId: parsed.envelope.command.id,
      },
      "prompt-turn-completed",
    );
    const sealedRuntimeObjects: RuntimeObjectPublicMetadata[] = [];
    const reportAll = entry.record.sealMode === "report_all";
    const runtimeObjectOutcomes: Array<Record<string, unknown>> = [];

    for (const objectId of entry.record.runtimeOutputObjectIds ?? []) {
      if (reportAll) {
        const latest = entry.record.runtimeOutputLatest?.get(objectId);
        const outcome = await runtimeObjects.sealOutputRevision({
          objectId,
          hostSessionId: sessionId,
          commandId: parsed.envelope.command.id,
          previousObjectId: latest?.objectId,
          previousSha256: latest?.sha256,
        });
        if (
          (outcome.status === "sealed" || outcome.status === "revision_sealed") &&
          outcome.metadata
        ) {
          const eventInput = runtimeEvents.runtimeObjectInput({
            runId: entry.record.runId,
            assignmentId: entry.record.assignmentId,
            assignmentEpoch: entry.record.assignmentEpoch,
            metadata: outcome.metadata,
            walletId: entry.record.createdByCommandId,
          });
          hostState.appendRuntimeEvent(
            outcome.status === "revision_sealed"
              ? {
                  ...eventInput,
                  draft: {
                    ...eventInput.draft,
                    payload: {
                      ...eventInput.draft.payload,
                      baseOutputObjectId: objectId,
                    },
                  },
                }
              : eventInput,
          );
          if (outcome.metadata.sha256) {
            if (!entry.record.runtimeOutputLatest) {
              entry.record.runtimeOutputLatest = new Map();
            }
            entry.record.runtimeOutputLatest.set(objectId, {
              objectId: outcome.metadata.objectId,
              sha256: outcome.metadata.sha256,
            });
          }
          sealedRuntimeObjects.push(outcome.metadata);
        } else if (outcome.status === "already_sealed" && outcome.metadata) {
          sealedRuntimeObjects.push(outcome.metadata);
        }
        runtimeObjectOutcomes.push(outcome as unknown as Record<string, unknown>);
        continue;
      }

      const metadata = await runtimeObjects.sealOutput({
        objectId,
        hostSessionId: sessionId,
      });

      hostState.appendRuntimeEvent(
        runtimeEvents.runtimeObjectInput({
          runId: entry.record.runId,
          assignmentId: entry.record.assignmentId,
          assignmentEpoch: entry.record.assignmentEpoch,
          metadata,
          walletId: entry.record.createdByCommandId,
        }),
      );
      sealedRuntimeObjects.push(metadata);
    }
    if (entry.record.reapOnEndTurn && response.stopReason === "end_turn") {
      entry.intentionalShutdown = true;
      const refusal = requestOwnedSessionTermination(entry, "SIGTERM", logger);
      // Darwin may refuse a signal while the adapter is already exiting.
      // Accept the turn only after positively confirming that lifetime ended.
      if (refusal && (await terminateSessionProcess(entry, killGraceMs, logger)) !== "confirmed")
        throw refusal;
    }

    return {
      status: 200,
      ...(responseReference ? { responseReference } : {}),
      body: {
        stopReason: response.stopReason,
        ...(response._meta === undefined ? {} : { meta: response._meta }),
        ...(sealedRuntimeObjects.length > 0
          ? { runtimeObjects: sealedRuntimeObjects }
          : {}),
        ...(reportAll ? { runtimeObjectOutcomes } : {}),
      },
    };
  }

  app.setErrorHandler((err, req, reply) => {
    if (
      err instanceof Error && "code" in err &&
      err.code === "FST_ERR_CTP_BODY_TOO_LARGE" && req.url.startsWith("/v1/")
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

    const message = err instanceof Error ? err.message : String(err);

    logger.error({ err: message }, "unhandled-error");
    reply.status(500).send({ code: "ACP_PROTOCOL", message });
  });

  app.get("/health", async (req, reply) => {
    const includeStream = parseHealthStreamOption(req.query);

    if (!hostState.runtimeStorageAvailable()) {
      reply.status(503).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "runtime storage requires repair",
        details: { reason: "runtime_storage_unavailable" },
      });

      return;
    }
    let stream: SupervisorHealthResponse["stream"];

    if (includeStream) {
      try {
        stream = {
          ...hostState.runtimeEventHealthSnapshot(),
          ...runtimeEventSubscribers.counters(),
        };
      } catch (cause) {
        logger.warn({ err: cause }, "runtime-event-health-snapshot-failed");
        // The block is never omitted — an opt-in failure must not impersonate
        // an older host (D5). Storage itself is available (checked above), so
        // the reason distinguishes a telemetry fault from one needing repair:
        // readiness probes ask for the legacy shape and never reach here.
        const storageBroken =
          cause instanceof HostRuntimeEventError &&
          cause.reason === "runtime_storage_unavailable";

        throw new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          storageBroken
            ? "runtime event health snapshot requires storage repair"
            : "runtime event health snapshot is unavailable",
          {
            cause,
            details: {
              reason: storageBroken
                ? "runtime_storage_unavailable"
                : "stream_health_unavailable",
            },
          },
        );
      }
    }

    const body: SupervisorHealthResponse = {
      status: "ready",
      host: {
        hostKey: hostState.hostKey,
        bootId: hostState.bootId,
        protocolVersion: EXECUTION_HOST_PROTOCOL_VERSION,
      },
      version: softwareRelease,
      uptimeMs: Math.max(0, Date.now() - SUPERVISOR_STARTED_AT_MS),
      checkedAt: new Date().toISOString(),
      sessions: countSessionsByStatus(registry.list()),
      ...(stream === undefined ? {} : { stream }),
    };

    reply.status(200).send(body);
  });

  app.get("/capabilities", async (req, reply) => {
    const profileV2 = req.headers[CAPABILITY_PROFILE_HEADER] === "2";
    const capabilities = executionHostCapabilities({
      identity: profileV2
        ? {
            hostKey: hostState.hostKey,
            bootId: hostState.bootId,
            storeId: hostState.storeId,
          }
        : undefined,
      logger,
    });

    logger.info(
      {
        profileVersion: profileV2 ? 2 : 1,
        eventStream: capabilities.eventStream,
        asyncPrompt: capabilities.asyncPrompt,
        runtimeObjects: capabilities.runtimeObjects,
        structuredAskQualified: capabilities.structuredAskMediaVersion === 2,
      },
      "execution-host-capabilities-read",
    );
    reply.header("Vary", EXECUTION_HOST_CAPABILITY_VARY.join(", "));
    const isolation =
      profileV2 && req.headers[EXECUTION_ISOLATION_HEADER] === "1" &&
      req.headers[EXECUTION_HOST_KEY_HEADER] === hostState.hostKey
        ? currentIsolationCapability(hostState, installedRelease, opts.verifiedIsolation)
        : undefined;
    const companyWorkspaceEnabled =
      Boolean(opts.companyWorkspaceEnabled) ||
      process.env.MAISTER_COMPANY_WORKSPACE_ENABLED === "1" ||
      hostState.countActiveCompanyBindings() > 0;
    const canPrepare =
      req.headers[EXECUTION_HOST_KEY_HEADER] === hostState.hostKey &&
      (workspaceSources.size > 0 ||
        Boolean(process.env.MAISTER_WORKSPACE_DIRECTORIES) ||
        companyWorkspaceEnabled);

    reply.status(200).send({
      ...capabilities,
      ...(isolation ? { isolation } : {}),
      ...(profileV2 &&
      req.headers[WORKSPACE_OUTPUT_VERIFICATION_HEADER] === "1"
        ? { workspaceOutputVerification: 1 }
        : {}),
      ...(canPrepare
        ? {
            workspaceProtocol: [1],
            workspaceSyncResolver: 1,
            ...(profileV2 && req.headers[WORKSPACE_GIT_RECOVERY_HEADER] === "1"
              ? { workspaceGitRecovery: 1 }
              : {}),
            ...(profileV2 && req.headers[OPERATIONAL_WORKSPACE_HEADER] === "1"
              ? {
                  operationalWorkspace: {
                    version: 1,
                    diagnosticArchive: true,
                    worktreeBranch: true,
                    companyWorkspace: companyWorkspaceEnabled,
                  },
                }
              : {}),
          }
        : {}),
    });
  });

  const workspaceSources: WorkspaceSources = opts.workspaceSources ?? configuredWorkspaceSources();
  registerLivePreviewApi(app, hostState, workspaces);
  registerWorkspacePreparation({
    app: ctx.app,
    state: ctx.hostState,
    registry: ctx.workspaces,
    sessions: ctx.registry,
    objects: ctx.runtimeObjects,
    events: ctx.runtimeEvents,
    runtimeRoot: ctx.runtimeRoot,
    sources: ctx.workspaceSources,
    onWorkspaceReleased: ({ runId, workspaceId, generation }) =>
      ctx.turnWorkspaceViews.releaseWorkspaceViews(
        runId,
        workspaceId,
        generation,
      ),
    logger: ctx.logger,
  });

  // 3. Repository refs & revision resolution
  registerRepositoryRoutes(ctx);

  // 4. Runtime objects
  registerRuntimeObjectRoutes(ctx);

  // 5. Runtime events
  registerRuntimeEventRoutes(ctx);

  // 6. Diagnostics & env-refs
  registerDiagnosticRoutes(ctx);

  // 7. Stand operations
  registerStandOperationRoutes(ctx);

  // 8. Workspaces & commands
  registerWorkspaceAndCommandRoutes(ctx);

  // 9. Sessions
  registerSessionRoutes(ctx);

  // 10. Model catalog & MCP
  registerCatalogAndMcpRoutes(ctx);
}
