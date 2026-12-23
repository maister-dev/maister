import type { OfflineWorkspaceCommandDriver } from "./workspace-workload-isolation";
import type { ImmutableObjectReference } from "../../runtime/command-evidence";
import type { ServerResponse } from "node:http";
import type { ReceiptAdmission } from "./outbox-budget";
import type { FastifyInstance, FastifyReply } from "fastify";
import type * as acp from "@agentclientprotocol/sdk/unstable";
import type { Logger } from "pino";
import type {
  AppendRuntimeEventInput,
  HostRuntimeObjectRow,
  HostState,
} from "./host-state";
import type {
  IntentionalReason,
  SessionRegistry,
  RegistryEntry,
} from "./registry";
import type { WorkspaceResolution } from "./workspace-registry";
import type { AcpConnection } from "./acp-connection";
import type { WorkspaceSources } from "./workspace-source";

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, dirname, join } from "node:path";

import { z, ZodError, type ZodType } from "zod";

import { safeDownloadHeaders } from "../../runtime/safe-download";
import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../runtime/object-integrity";
import { readSharedMediaProfiles } from "../../runtime/media-storage-profile";
import {
  MAX_SHARED_MEDIA_BYTES,
  s3MediaStore,
  SharedMediaError,
} from "../../runtime/s3-media-store";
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
  isOutboundPublication,
  normalizePublicationOrigin,
  PUBLICATION_REPO_IDENTITY,
} from "../../runtime/workspace-publication";

import { nativeEnvironment } from "./workspace-adapter-environment";
import {
  bundledWindowsAdapter,
  nativeAdapterLaunch,
  windowsExecutableCandidates,
} from "./native-adapter-launch";
import {
  reconcileRunSessionProcesses,
  recoverSessionProcessesOnBoot,
} from "./session-process-ownership";
import { assertSessionIsolationEffect } from "./session-isolation-authority";
import {
  executeQualifiedProtectedCreate,
  readOfflineIntent,
  type PendingProtectedCreate,
  type QualifiedProtectedCreateLaunch,
} from "./protected-create-admission";
import {
  assertOfflineReady,
  offlineApplication,
  offlineSessionOptions,
  type OfflineIsolationDriver,
} from "./offline-session-launch";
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
import { readCommandIsolationRetirement } from "./command-isolation-retirement";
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
import {
  currentIsolationCapability,
  type VerifiedIsolationSource,
} from "./workload-profile";
import {
  readInstalledSupervisorRelease,
  type SupervisorRelease,
} from "./release-manifest";
import {
  configuredWorkspaceSources,
  listWorkspaceSourceRefs,
  observeWorkspaceSource,
  WorkspaceRefListingQuery,
  WorkspaceRepositoryId,
  WorkspaceSourceQuery,
} from "./workspace-source";
import { verifyWorkspaceSourcePin } from "./prepare-owned-workspace";
import { registerWorkspacePreparation } from "./workspace-prepare-api";
import { registerLivePreviewApi } from "./live-preview-api";
import { registerWorkspacePreparation } from "./workspace-prepare-api";
import {
  EXECUTION_HOST_PROTOCOL_VERSION,
  HostRuntimeEventError,
} from "./host-state";
import {
  modelCatalogCache,
  type ModelCatalogCache,
} from "./model-catalog/cache";
import {
  allowedMcpDigests,
  prepareWorkloadMcp,
  probeHostGhCliReadiness,
  workloadMcpServer,
} from "./mcp-workload";
import { probeMcpServer } from "./mcp-probe";
import { ModelSourceRegistry } from "./model-catalog/registry";
import { resolveModelCatalog } from "./model-catalog/resolve";
import { ModelCatalogDraftSchema } from "./model-catalog/types";
import { checkpointSession } from "./checkpoint-teardown";
import {
  admitWaitWorkspaceCommand,
  requireActiveWorkspace,
  observeWaitWorkspaceHead,
  requireWaitWorkspaceFence,
} from "./workspace-wait-head";
import { ownedWorkspaceSourceGit } from "./workspace-publish";
import { executeWorkspacePublication } from "./workspace-publication";
import {
  settleRetiredSessionCreate,
  UnsettledSessionCreateError,
  UnstartedSessionProcessError,
} from "./session-create-outcome";
import { PRODUCER_PAUSE_MAX_MS } from "./producer-pressure";
import { pendingPermissions } from "./pending-permissions";
import {
  contentBlockUriViolation,
  localFileReference,
  MAX_TURN_WORKSPACE_VIEW_BYTES,
  readConfinedWorkspaceFile,
  TurnWorkspaceViewStore,
} from "./prompt-confinement";
import {
  isWorkspaceFileBlock,
  resolvePromptRuntimeObjects,
} from "./prompt-runtime-objects";
import {
  invalidFileRefError,
  type WorkspaceFileRoots,
} from "./workspace-file-root";
import { SESSION_EVENT_CHANNEL } from "./registry";
import { RuntimeEventPublisher } from "./runtime-event-publisher";
import { completeRecoveredRuntimeObjectReceipts } from "./runtime-object-recovery";
import {
  MAX_RUNTIME_OBJECT_BYTES,
  RuntimeObjectRegistry,
  type RuntimeObjectPublicMetadata,
} from "./runtime-objects";
import {
  RuntimeEventAckSchema,
  RuntimeEventSequenceSchema,
  RuntimeEventSpanQuerySchema,
  type RuntimeEventSpan,
} from "./runtime-events";
import { RuntimeEventSubscribers } from "./runtime-event-subscribers";
import { spawnSession } from "./spawn";
import {
  AdoptWorkspacePayloadSchema,
  CommandEnvelopeSchema,
  DeleteRuntimeObjectPayloadSchema,
  EnvRefsRequestSchema,
  errorBody,
  httpStatusForCode,
  isEnvelopedBody,
  legacySessionPathField,
  isSupervisorError,
  McpProbeRequestSchema,
  parseGateChatHitlId,
  SendPromptRequestSchema,
  sessionSteeringSupported,
  SteerBodySchema,
  CommandRetirementProofSchema,
  ReserveRuntimeObjectPayloadSchema,
  RuntimeObjectUploadHeadersSchema,
  SESSION_COMMAND_KINDS,
  StartSessionRequestSchema,
  SupervisorError,
  toSessionListEntry,
  type AdoptWorkspaceResponse,
  type CommandEnvelope,
  type CommandKind,
  type RuntimeObjectOutputBinding,
  type SessionEvent,
  type SessionStatus,
  type SupervisorDiagnosticsResponse,
  type SupervisorErrorBody,
  type SupervisorHealthResponse,
  type SendPromptRequest,
  type SteerAdapterOutcome,
  type SteerBody,
  type WorkspaceKind,
  type WorkspaceRecordResponse,
} from "./types";
import { WorkspaceRegistry } from "./workspace-registry";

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
  offlineIsolation?: OfflineIsolationDriver;
  offlineWorkspaceCommand?: OfflineWorkspaceCommandDriver;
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

  if (bundled) return (await isExecutableFile(bundled)) ? bundled : null;
  const candidates =
    binary.includes("/") || binary.includes("\\")
      ? [binary]
      : (process.env.PATH ?? "")
          .split(delimiter)
          .filter(Boolean)
          .map((entry) => join(entry, binary));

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
    const child = spawn(
      launch.binary === configuredBinary ? binary : launch.binary,
      launch.arguments,
      {
        env: sanitizedProbeEnv(),
        stdio: ["ignore", "pipe", "pipe"],
        ...(process.platform !== "win32" ? { detached: true } : {}),
      },
    );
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
  const installedRelease =
    opts.installedRelease === undefined && opts.verifiedIsolation
      ? readInstalledSupervisorRelease()
      : (opts.installedRelease ?? null);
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
  const pendingProtectedCreates = new Map<string, PendingProtectedCreate>();
  // Disconnecting a caller cannot cancel a durable host command.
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

    // Discovery alone cannot authorize dispatch. The driver is host-owned.
    const protectedCreate =
      kind === "session.create" &&
      opts.offlineIsolation &&
      Object.hasOwn(envelope.payload, "isolationIntent");
    const followUp =
      kind === "session.prompt" ||
      kind === "session.input" ||
      kind === "session.steer" ||
      kind === "session.checkpoint";

    if (
      (!protectedCreate &&
        Object.hasOwn(envelope.payload, "isolationIntent")) ||
      (!followUp && Object.hasOwn(envelope.payload, "isolationBinding"))
    )
      throw new SupervisorError(
        "PRECONDITION",
        "The requested workload isolation is unavailable",
        { details: { reason: "isolation_unavailable" } },
      );
    options.guard?.(envelope.payload);

    if (protectedCreate) {
      const { isolationIntent: _intent, ...payload } = envelope.payload;

      return { envelope, payload: payloadSchema.parse(payload) };
    }
    // The original envelope, including the binding, owns the request digest.
    if (followUp && Object.hasOwn(envelope.payload, "isolationBinding")) {
      const { isolationBinding: _binding, ...payload } = envelope.payload;

      return { envelope, payload: payloadSchema.parse(payload) };
    }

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
      pendingCreates: pendingProtectedCreates.values(),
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

    if (
      entry &&
      (kind === "session.input" || kind === "session.steer") &&
      !receipts.isTerminalReplay(envelope, entry.record.sessionId)
    )
      assertSessionIsolationEffect(
        hostState,
        entry,
        envelope.payload.isolationBinding,
      );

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

    if (
      entry &&
      kind === "session.checkpoint" &&
      !receipts.isTerminalReplay(envelope, entry.record.sessionId)
    )
      assertSessionIsolationEffect(
        hostState,
        entry,
        envelope.payload.isolationBinding,
        { checkpoint: true },
      );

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

    if (!receipts.isTerminalReplay(envelope, entry.record.sessionId))
      assertSessionIsolationEffect(
        hostState,
        entry,
        envelope.payload.isolationBinding,
      );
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
      assertSessionIsolationEffect(
        hostState,
        entry,
        parsed.envelope.payload.isolationBinding,
      );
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
    const preamble = [mountPreamble, workspacePreamble]
      .filter(Boolean)
      .join("\n\n");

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
      assertSessionIsolationEffect(
        hostState,
        entry,
        parsed.envelope.payload.isolationBinding,
      );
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
          "prompt interrupted by intentional checkpoint",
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
          (outcome.status === "sealed" ||
            outcome.status === "revision_sealed") &&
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
        runtimeObjectOutcomes.push(
          outcome as unknown as Record<string, unknown>,
        );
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
      if (
        refusal &&
        (await terminateSessionProcess(entry, killGraceMs, logger)) !==
          "confirmed"
      )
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
      profileV2 &&
      req.headers[EXECUTION_ISOLATION_HEADER] === "1" &&
      req.headers[EXECUTION_HOST_KEY_HEADER] === hostState.hostKey
        ? currentIsolationCapability(
            hostState,
            installedRelease,
            opts.verifiedIsolation,
          )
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
      ...(profileV2 && req.headers[WORKSPACE_OUTPUT_VERIFICATION_HEADER] === "1"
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

  const workspaceSources: WorkspaceSources =
    opts.workspaceSources ?? configuredWorkspaceSources();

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
    onWorkspaceReleased: ({ runId, workspaceId, generation }) =>
      turnWorkspaceViews.releaseWorkspaceViews(runId, workspaceId, generation),
    logger,
  });
  app.get<{ Params: { repositoryId: string } }>(
    "/v1/repositories/:repositoryId/refs",
    async (req, reply) => {
      const repository = WorkspaceRepositoryId.safeParse(
        req.params.repositoryId,
      );
      const query = WorkspaceRefListingQuery.safeParse(req.query);

      if (!repository.success || !query.success)
        return reply.status(400).send({
          code: "PRECONDITION",
          message: "Invalid repository ref listing request",
          details: { reason: "invalid_request" },
        });
      const source = workspaceSources.get(repository.data);

      if (!source)
        return reply.status(404).send({
          code: "NOT_FOUND",
          message: "approved repository not found",
          details: { reason: "resource_not_found" },
        });

      return reply.status(200).send(
        await listWorkspaceSourceRefs(source, {
          repositoryId: repository.data,
          hostKey: hostState.hostKey,
          bindingRevision: workspaceSources.revision?.(repository.data),
          cursor: query.data.cursor,
        }),
      );
    },
  );
  app.post("/v1/repositories/resolve-revision", async (req, reply) => {
    const query = WorkspaceSourceQuery.safeParse(req.body);

    if (!query.success) {
      return reply.status(400).send({
        code: "PRECONDITION",
        message: "a repository ID and exact full branch ref are required",
        details: { reason: "invalid_request" },
      });
    }
    const source = workspaceSources.get(query.data.repositoryId);

    if (!source)
      return reply.status(404).send({
        code: "NOT_FOUND",
        message: "approved repository not found",
        details: { reason: "resource_not_found" },
      });
    const commit = await observeWorkspaceSource(source, query.data.ref);

    const { repositoryId, ref, pinnedCommit: pin } = query.data;
    const pinnedCommit = pin
      ? await verifyWorkspaceSourcePin({ runtimeRoot, source, commit, pin })
      : null;

    return reply.status(200).send({
      repositoryId,
      ref,
      commit,
      ...(pinnedCommit ? { pinnedCommit } : {}),
    });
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

    if (metadata.sha256) {
      reply.header("ETag", `\"${metadata.sha256}\"`);
    }
    reply.status(200).send(metadata);
  });

  app.put("/runtime-objects/:id/content", async (req, reply) => {
    const objectId = z
      .string()
      .guid()
      .safeParse((req.params as { id?: unknown }).id);

    if (!objectId.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object id is invalid",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
    const rawContentLength = req.headers["content-length"];
    const contentLength =
      typeof rawContentLength === "string" ? Number(rawContentLength) : NaN;

    if (
      Number.isSafeInteger(contentLength) &&
      contentLength > MAX_RUNTIME_OBJECT_BYTES
    ) {
      throw new SupervisorError(
        "PRECONDITION",
        `runtime object upload exceeds ${MAX_RUNTIME_OBJECT_BYTES} bytes`,
        { details: { reason: "runtime_object_too_large" } },
      );
    }
    const headers = RuntimeObjectUploadHeadersSchema.safeParse({
      commandId: req.headers["x-maister-command-id"],
      commandIssuedAt: req.headers["x-maister-command-issued-at"],
      assignmentId: req.headers["x-maister-assignment-id"],
      assignmentEpoch: req.headers["x-maister-assignment-epoch"],
      generation: req.headers["x-maister-object-generation"],
      sizeBytes: req.headers["content-length"],
      sha256: req.headers["x-maister-sha256"],
      contentDigest: req.headers["content-digest"],
    });

    if (!headers.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object upload headers are invalid",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );
    }
    const object = hostState.getRuntimeObject(objectId.data);

    if (!object) {
      throw new SupervisorError("PRECONDITION", "runtime object is missing", {
        details: { reason: "runtime_object_missing" },
      });
    }
    const expectedDigest = `sha-256=:${Buffer.from(headers.data.sha256, "hex").toString("base64")}:`;

    if (headers.data.contentDigest !== expectedDigest) {
      throw new SupervisorError(
        "PRECONDITION",
        "Content-Digest does not match x-maister-sha256",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );
    }
    const uploadStream = req.body;

    if (
      !uploadStream ||
      typeof uploadStream !== "object" ||
      !(Symbol.asyncIterator in uploadStream)
    ) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object upload must be binary",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );
    }
    const envelope: CommandEnvelope = {
      command: {
        id: headers.data.commandId,
        kind: "runtime_object.upload",
        issuedAt: headers.data.commandIssuedAt,
      },
      fence: {
        hostKey: hostState.hostKey,
        assignmentId: headers.data.assignmentId,
        assignmentEpoch: headers.data.assignmentEpoch,
        runId: object.runId,
      },
      payload: {
        objectId: objectId.data,
        generation: headers.data.generation,
        sizeBytes: headers.data.sizeBytes,
        sha256: headers.data.sha256,
      },
    };

    await runRestartableUploadCommand({
      reply,
      parsed: { envelope, payload: envelope.payload },
      expectedRunId: object.runId,
      runtimeEvent: (transition) =>
        transition.phase === "accepted"
          ? null
          : runtimeObjectEvent(envelope.fence, transition.outcome),
      execute: async () => ({
        status: 200,
        body: await runtimeObjects.upload({
          objectId: objectId.data,
          assignmentId: headers.data.assignmentId,
          assignmentEpoch: headers.data.assignmentEpoch,
          generation: headers.data.generation,
          sizeBytes: headers.data.sizeBytes,
          sha256: headers.data.sha256,
          chunks: uploadStream as AsyncIterable<Uint8Array>,
        }),
      }),
    });
  });

  app.get("/runtime-objects/:id/content", async (req, reply) => {
    const objectId = z
      .string()
      .guid()
      .safeParse((req.params as { id?: unknown }).id);

    if (!objectId.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object id is invalid",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
    const abort = new AbortController();
    const cancel = (): void => abort.abort();

    reply.raw.once("close", cancel);
    try {
      const content = await runtimeObjects.read(
        objectId.data,
        req.headers.range,
        abort.signal,
      );
      const { range } = content;

      reply
        .headers(
          safeDownloadHeaders({
            fileName: content.metadata.logicalName,
            mediaClass: "opaque",
          }),
        )
        .header("Accept-Ranges", "bytes")
        .header("Content-Length", String(range.length))
        .header(
          "ETag",
          objectEtag(content.metadata.generation, content.metadata.sha256!),
        )
        .header("Content-Digest", objectDigest(content.sha256))
        .header("Repr-Digest", objectDigest(content.metadata.sha256!));
      if (range.partial)
        reply.header(
          "Content-Range",
          `bytes ${range.start}-${range.end}/${content.metadata.sizeBytes}`,
        );
      if (abort.signal.aborted) content.stream.destroy();

      return reply.status(range.partial ? 206 : 200).send(content.stream);
    } finally {
      reply.raw.removeListener("close", cancel);
    }
  });

  app.get("/runtime-object-storage-profiles", async (_req, reply) => {
    const profiles = await Promise.all(
      [...sharedMediaProfiles.values()]
        .filter((profile) => profile.credentials.supervisorWrite)
        .map(async (profile) => {
          try {
            const store = s3MediaStore(profile, "supervisorWrite", process.env);

            try {
              await store.check();

              return { id: profile.id, state: "ready" };
            } finally {
              store.close();
            }
          } catch (error) {
            return {
              id: profile.id,
              state: "unavailable",
              reason:
                error instanceof SharedMediaError
                  ? error.reason
                  : "shared_media_unavailable",
            };
          }
        }),
    );

    return reply.send({ defaultProfile: "host-filesystem", profiles });
  });

  app.post(
    "/runtime-objects/:id/shared-publication",
    { bodyLimit: 4096 },
    async (req, reply) => {
      const selection = z
        .strictObject({
          objectId: z.guid(),
          runId: z.string().min(1).max(128),
          assignmentId: z.string().min(1).max(128),
          assignmentEpoch: z.number().int().min(1),
          generation: z.number().int().min(1),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
          sizeBytes: z.number().int().min(0).max(MAX_SHARED_MEDIA_BYTES),
          profileId: z.string().regex(/^[a-z][a-z0-9-]{0,47}$/),
          fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .safeParse(req.body);

      if (
        !selection.success ||
        selection.data.objectId !== (req.params as { id?: unknown }).id
      )
        throw new SupervisorError(
          "PRECONDITION",
          "Shared publication selector is invalid",
        );
      const {
        objectId,
        runId,
        assignmentId,
        assignmentEpoch,
        profileId,
        fingerprint,
        sha256,
        sizeBytes,
        generation,
      } = selection.data;
      const seal = { objectId, generation, sha256, sizeBytes };
      const object = hostState.getRuntimeObject(objectId);

      if (
        object?.state !== "available" ||
        object.runId !== runId ||
        object.assignmentId !== assignmentId ||
        object.assignmentEpoch !== assignmentEpoch ||
        object.generation !== generation ||
        object.sizeBytes !== sizeBytes ||
        object.sha256 !== sha256
      )
        throw new SupervisorError(
          "PRECONDITION",
          "The shared publication's source generation is unavailable",
        );
      const profile = sharedMediaProfiles.get(profileId);

      if (!profile || profile.fingerprint !== fingerprint)
        throw new SupervisorError(
          "PRECONDITION",
          "Shared publication profile does not match the selected host",
        );
      const controller = new AbortController();
      const cancel = (): void => controller.abort();

      reply.raw.once("close", cancel);
      try {
        const chunks: Buffer[] = [];

        for (
          let start = 0;
          start < Math.max(1, sizeBytes);
          start += MAX_OBJECT_RESPONSE_BYTES
        ) {
          const range =
            sizeBytes > MAX_OBJECT_RESPONSE_BYTES
              ? `bytes=${start}-${Math.min(start + MAX_OBJECT_RESPONSE_BYTES, sizeBytes) - 1}`
              : undefined;
          const source = await runtimeObjects.read(
            objectId,
            range,
            controller.signal,
          );

          for await (const chunk of source.stream)
            chunks.push(Buffer.from(chunk));
        }
        const store = s3MediaStore(profile, "supervisorWrite", process.env);

        try {
          const receipt = await store.publish(
            seal,
            Buffer.concat(chunks),
            controller.signal,
          );

          req.log.info(
            { objectId, generation, profileId, sizeBytes },
            "shared-media-generation-written",
          );

          return reply.status(200).send(receipt);
        } finally {
          store.close();
        }
      } catch (error) {
        const reason =
          error instanceof SharedMediaError
            ? error.reason
            : "shared_media_unavailable";

        req.log.warn(
          { objectId, generation, profileId, reason },
          "shared-media-generation-write-failed",
        );
        throw new SupervisorError(
          "PRECONDITION",
          "Shared publication could not be verified",
          {
            details: {
              reason:
                reason === "shared_media_integrity"
                  ? "runtime_object_integrity_mismatch"
                  : "runtime_storage_unavailable",
            },
          },
        );
      } finally {
        reply.raw.removeListener("close", cancel);
      }
    },
  );

  app.delete("/runtime-objects/:id", async (req, reply) => {
    const objectId = z
      .string()
      .guid()
      .safeParse((req.params as { id?: unknown }).id);

    if (!objectId.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object id is invalid",
        {
          details: { reason: "runtime_object_missing" },
        },
      );
    }
    const parsed = parseCommandBody(
      req.body,
      "runtime_object.delete",
      DeleteRuntimeObjectPayloadSchema,
      { route: "DELETE /runtime-objects/:id" },
    );

    if (parsed.envelope.fence.hostKey !== hostState.hostKey) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime object deletion names a different execution host",
        {
          details: {
            reason: "host_mismatch",
            runId: parsed.envelope.fence.runId,
          },
        },
      );
    }
    const object = hostState.getRuntimeObject(objectId.data);

    await runRuntimeObjectDeleteCommand({
      reply,
      parsed,
      objectId: objectId.data,
      object,
      runtimeEvent: (transition) =>
        transition.phase === "accepted"
          ? null
          : runtimeObjectEvent(parsed.envelope.fence, transition.outcome),
      execute: async () => {
        if (!object) {
          throw new SupervisorError(
            "PRECONDITION",
            "runtime object is missing",
            {
              details: { reason: "runtime_object_missing" },
            },
          );
        }

        return {
          status: 204,
          body: await runtimeObjects.remove({
            objectId: objectId.data,
            assignmentId: parsed.envelope.fence.assignmentId,
            assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
            generation: parsed.payload.generation,
          }),
        };
      },
    });
  });

  // Stage B host-global outbox transport. `Last-Event-ID` is an exclusive
  // decimal sequence cursor. One connection pages durable SQLite rows until an
  // empty page, then receives committed appends live; a socket that stops
  // draining pauses the subscriber instead of closing it (ADR-167 amendment
  // 2026-09-25), so the outbox — not host memory — is the buffer.
  app.get("/runtime-events", (req, reply) => {
    const afterSequence = parseRuntimeEventCursor(req.headers["last-event-id"]);
    const streamId = hostState.getRuntimeEventStreamId();
    let firstPage: ReturnType<typeof hostState.runtimeEventsAfter>;

    // Read before the headers so a lost floor or a replaced stream still
    // answers 409 instead of an empty 200 stream.
    try {
      firstPage = hostState.runtimeEventsAfter(streamId, afterSequence, 500);
    } catch (error) {
      throw runtimeEventSupervisorError(error);
    }

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders();
    const subscriber = runtimeEventSubscribers.open({
      streamId,
      afterSequence,
      firstPage,
      source: {
        page: (cursor) => hostState.runtimeEventsAfter(streamId, cursor, 500),
        subscribe: (listener) => hostState.subscribeRuntimeEvents(listener),
      },
      sink: reply.raw,
    });

    req.raw.once("close", () => subscriber.close("disconnect"));
    logger.info(
      { streamId, afterSequence, replayCount: firstPage.length },
      "runtime-event-stream-opened",
    );
  });

  app.get("/runtime-events/page", async (req, reply) => {
    if (req.raw.socket.remoteAddress !== undefined) {
      reply.status(404).send();

      return;
    }
    const cursor = z
      .strictObject({
        streamId: z.guid().optional(),
        afterSequence: RuntimeEventSequenceSchema.optional(),
      })
      .safeParse(req.query);

    if (!cursor.success)
      throw new SupervisorError(
        "PRECONDITION",
        "Invalid runtime event page cursor",
        {
          details: { reason: "invalid_event_sequence" },
        },
      );
    const streamId = hostState.getRuntimeEventStreamId();

    if (cursor.data.streamId && cursor.data.streamId !== streamId)
      throw new SupervisorError(
        "PRECONDITION",
        "Runtime event page names a different stream",
        {
          details: { reason: "stream_identity_conflict" },
        },
      );
    const afterSequence = cursor.data.afterSequence ?? null;

    try {
      let page = hostState.runtimeEventsAfter(streamId, afterSequence);

      // Both the empty read and subscription run synchronously on the store's
      // writer process. After wake, read the authoritative SQLite page again.
      if (page.length === 0) {
        await waitForRuntimeEventAppend(hostState, streamId, reply.raw);
        if (reply.raw.destroyed) return reply;
        page = hostState.runtimeEventsAfter(streamId, afterSequence);
      }

      return { streamId, events: page.map((row) => row.envelope) };
    } catch (error) {
      throw runtimeEventSupervisorError(error);
    }
  });

  // ADR-167 D5 amendment: the same retained envelopes the SSE replay serves,
  // as one bounded JSON page. No command filter — contiguity and source
  // binding are only provable over the whole range — and no ACK or prune.
  app.get("/runtime-events/span", async (req, reply) => {
    const query = RuntimeEventSpanQuerySchema.safeParse(req.query);

    if (!query.success)
      throw new SupervisorError(
        "PRECONDITION",
        "runtime event span must name a stream and satisfy after < through",
        { details: { reason: "invalid_event_span" } },
      );
    const { streamId, after, through } = query.data;
    let page: ReturnType<typeof hostState.runtimeEventsInRange>;

    try {
      page = hostState.runtimeEventsInRange(streamId, after, through, 500);
    } catch (error) {
      const failure = runtimeEventSupervisorError(error);

      // A range the host promises to retain but cannot read is a storage
      // fault, never a protocol one: the manager falls back to canonical
      // ingest. The cause rides along so the error handler still marks a
      // failed SQLite store unavailable.
      if (failure.code !== "ACP_PROTOCOL") throw failure;
      throw new SupervisorError("EXECUTOR_UNAVAILABLE", failure.message, {
        cause: error,
        details: { reason: "runtime_storage_unavailable" },
      });
    }
    const body: RuntimeEventSpan =
      page.state === "unavailable"
        ? {
            streamId,
            after,
            through,
            state: "unavailable",
            reason: page.reason,
            nextAfter: null,
            events: [],
          }
        : page.nextAfter === null
          ? {
              streamId,
              after,
              through,
              state: "complete",
              nextAfter: null,
              events: page.events.map(
                (event) => event.envelope as RuntimeEventSpan["events"][number],
              ),
            }
          : {
              streamId,
              after,
              through,
              state: "partial",
              nextAfter: page.nextAfter,
              events: page.events.map(
                (event) => event.envelope as RuntimeEventSpan["events"][number],
              ),
            };

    if (page.state === "unavailable")
      logger.warn(
        { reason: page.reason, after, through },
        "runtime-event-span-unavailable",
      );
    reply.status(200).send(body);
  });

  app.post("/runtime-events/ack", async (req, reply) => {
    const parsed = RuntimeEventAckSchema.safeParse(req.body);

    if (!parsed.success) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime event acknowledgement has an invalid stream or sequence",
        { details: { reason: "invalid_event_sequence" } },
      );
    }
    const currentStreamId = hostState.getRuntimeEventStreamId();

    if (parsed.data.streamId !== currentStreamId) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime event acknowledgement names a different host stream",
        { details: { reason: "stream_identity_conflict" } },
      );
    }

    try {
      const acknowledgedThrough = hostState.ackRuntimeEvents(
        parsed.data.streamId,
        parsed.data.throughSequence,
      );

      logger.info(
        {
          streamId: parsed.data.streamId,
          throughSequence: parsed.data.throughSequence,
          acknowledgedThrough,
          queueDepth: hostState.runtimeEventOutboxStats().unacknowledgedCount,
        },
        "runtime-event-acknowledged",
      );
      reply.status(200).send({
        streamId: parsed.data.streamId,
        acknowledgedThrough,
      });
    } catch (error) {
      throw runtimeEventSupervisorError(error);
    }
  });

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

  app.get("/diagnostics", async (req, reply) => {
    const refresh = parseDiagnosticsRefresh(req.query);

    logger.debug({ refresh }, "http GET /diagnostics");
    reply.status(200).send(await diagnostics.get({ force: refresh }));
  });

  // ADR-179: host env-var PRESENCE by name, for MCP readiness. Presence only —
  // the value is never returned and never logged. `refs` mirrors REQUEST order
  // after de-duplication (NOT sorted like `diagnosticEnvRefs()`): the caller
  // chunks a long list by the cap below and merges the answers back by
  // position. Unauthenticated, the same posture as `GET /diagnostics`
  // (ADR-166); the resulting presence oracle is an accepted exposure bounded by
  // the cap and the name regex, closed by Stage D host auth.
  app.post("/diagnostics/env-refs", async (req, reply) => {
    const names = Array.from(
      new Set(EnvRefsRequestSchema.parse(req.body).names),
    );

    logger.info({ count: names.length }, "http POST /diagnostics/env-refs");

    reply.status(200).send({
      refs: names.map((name) => ({
        name,
        present: Boolean(process.env[name]),
      })),
    });
  });

  app.post("/stand-operations/dispatch", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "stand.dispatch",
      StandDispatchPayloadSchema,
      { route: "POST /stand-operations/dispatch" },
    );

    await runCommand({
      reply,
      parsed,
      kind: "stand.dispatch",
      execute: async () => {
        if (!opts.dispatchStandRestart)
          throw new SupervisorError(
            "PRECONDITION",
            "No stand transport is configured",
          );

        return {
          status: 200,
          body: await opts.dispatchStandRestart(parsed.payload),
        };
      },
    });
  });

  app.post("/stand-operations/receipt", async (req, reply) => {
    const selector = StandReceiptSelectorSchema.parse(req.body);

    if (!opts.readStandReceipt)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand receipt transport is configured",
      );

    const receipt = await opts.readStandReceipt(selector);

    reply.status(200).send({ receipt });
  });

  app.post("/stand-operations/observe", async (req, reply) => {
    const selector = StandObservationSelectorSchema.parse(req.body);

    if (!opts.observeStandOperation)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand observation transport is configured",
      );

    reply.status(200).send(await opts.observeStandOperation(selector));
  });

  app.post("/stand-operations/verify", async (req, reply) => {
    const selector = StandVerifySelectorSchema.parse(req.body);

    if (!opts.verifyStandOperation)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand verification transport is configured",
      );

    reply.status(200).send(await opts.verifyStandOperation(selector));
  });

  app.post("/stand-operations/logs", async (req, reply) => {
    const selector = StandLogsSelectorSchema.parse(req.body);

    if (!opts.readStandLogs)
      throw new SupervisorError(
        "PRECONDITION",
        "No stand logs transport is configured",
      );

    reply.status(200).send(await opts.readStandLogs(selector));
  });

  // ADR-166 D7: the ONLY path-bearing route. Registers a host-local path for a
  // run as an opaque handle; every later route derives its paths from it.
  app.post("/workspaces/adopt", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "workspace.adopt",
      AdoptWorkspacePayloadSchema,
      { route: "POST /workspaces/adopt" },
    );

    await runCommand({
      reply,
      parsed,
      kind: "workspace.adopt",
      expectedRunId: parsed.payload.runId,
      execute: async () => {
        const { handle, replayed } = await workspaces.adopt(parsed.payload);
        const body: AdoptWorkspaceResponse = {
          executionWorkspaceId: handle.id,
          kind: handle.kind as WorkspaceKind,
          replayed,
        };

        logger.info(
          {
            executionWorkspaceId: handle.id,
            runId: handle.runId,
            kind: handle.kind,
            replayed,
            status: 200,
          },
          "http POST /workspaces/adopt",
        );

        return { status: 200, body };
      },
    });
  });

  app.post<SessionIdParams>(
    "/workspaces/:id/publication",
    async (req, reply) => {
      const target = {
        remote: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/),
        headRef: z
          .string()
          .regex(/^refs\/heads\/[A-Za-z0-9_][A-Za-z0-9._/-]{0,250}$/),
      };
      const parsed = parseCommandBody(
        req.body,
        "workspace.publication",
        z.discriminatedUnion("action", [
          z.strictObject({ ...target, action: z.literal("inspect") }),
          z.strictObject({ ...target, action: z.literal("evidence") }),
          z.strictObject({
            ...target,
            action: z.literal("push"),
            expectedHead: z.string().regex(GIT_OBJECT_ID),
            expectedRemoteHead: z.string().regex(GIT_OBJECT_ID).nullable(),
            repoIdentity: z.string().min(1).max(512),
          }),
          z.strictObject({
            ...target,
            action: z.literal("open_pr"),
            expectedHead: z.string().regex(GIT_OBJECT_ID),
            repoIdentity: z.string().min(1).max(512),
            baseRef: target.headRef,
            title: z.string().min(1).max(512),
            body: z.string().max(65_536),
            draft: z.boolean(),
            credential: z.string().min(1).max(4096).optional(),
          }),
        ]),
        { route: "POST /workspaces/:id/publication" },
      );
      const handle = workspaces.get(req.params.id);

      if (!handle)
        throw new SupervisorError(
          "PRECONDITION",
          "unknown execution workspace",
          { details: { reason: "unknown_workspace" } },
        );
      const assertCurrentFence = (): void => {
        const current = workspaces.get(handle.id);

        if (!current)
          throw new SupervisorError(
            "PRECONDITION",
            "unknown execution workspace",
            { details: { reason: "unknown_workspace" } },
          );
        requireWaitWorkspaceFence(hostState, current, parsed.envelope.fence);
      };

      if (parsed.payload.action === "evidence") assertCurrentFence();
      else requireActiveWorkspace(hostState, handle, parsed.envelope.fence);
      if (opts.workspaceSources && !isOutboundPublication(parsed.payload))
        throw new SupervisorError(
          "PRECONDITION",
          "Enrolled publication requires a credential-free approved destination",
        );
      await runCommand({
        reply,
        parsed,
        kind: "workspace.publication",
        expectedRunId: handle.runId,
        execute: async () => {
          const source = opts.workspaceSources?.get(handle.projectSlug);
          const revision = opts.workspaceSources?.revision?.(
            handle.projectSlug,
          );
          const generation = hostState.getWorkspaceExecutionState(
            handle.id,
          )?.generation;
          const verify = async (): Promise<void> => {
            if (
              !source ||
              !generation ||
              !revision ||
              !PUBLICATION_REPO_IDENTITY.test(
                normalizePublicationOrigin(source) ?? "",
              )
            )
              throw new SupervisorError(
                "PRECONDITION",
                "Publication has no approved project binding",
                { details: { reason: "source_ref_unapproved" } },
              );
            await ownedWorkspaceSourceGit({
              state: hostState,
              runtimeRoot,
              source,
              handle: handle.id,
              generation,
              remoteId: handle.projectSlug,
              targetRef: parsed.payload.headRef,
            });
            assertCurrentFence();
            if (
              workspaceSources.get(handle.projectSlug) !== source ||
              workspaceSources.revision?.(handle.projectSlug) !== revision
            )
              throw new SupervisorError(
                "FENCED",
                "Publication project binding changed",
                { details: { reason: "source_ref_unapproved" } },
              );
          };

          if (
            hostState.operationalIntegrity.getWorktreeBranch(handle.id) !==
              null ||
            hostState.operationalIntegrity.listSnapshotsForWorkspace(handle.id)
              .length > 0
          ) {
            logger.error(
              {
                workspaceHandle: handle.id,
                reason: "operational_delivery_forbidden",
              },
              "refused legacy workspace publication on operational workspace",
            );
            throw new SupervisorError(
              "PRECONDITION",
              "Operational workspaces cannot be published, synced, or promoted",
              { details: { reason: "operational_delivery_forbidden" } },
            );
          }
          if (opts.workspaceSources) await verify();
          const body = await executeWorkspacePublication(
            source ? { ...handle, approved: { source, verify } } : handle,
            parsed.payload,
            assertCurrentFence,
            logger,
          );

          if (opts.workspaceSources) await verify();
          assertCurrentFence();

          return { status: 200, body };
        },
      });
    },
  );

  app.post<SessionIdParams>("/workspaces/:id/head", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "workspace.observe_head",
      z.strictObject({
        waitId: z.string().regex(/^[0-9a-f]{64}$/),
        workspaceGeneration: z.number().int().positive(),
        register: z.literal(true).optional(),
      }),
      { route: "POST /workspaces/:id/head" },
    );
    const handle = workspaces.get(req.params.id);

    if (!handle)
      throw new SupervisorError("PRECONDITION", "unknown execution workspace", {
        details: { reason: "unknown_workspace" },
      });
    admitWaitWorkspaceCommand(
      hostState,
      handle,
      parsed.envelope.fence,
      parsed.payload,
    );

    await runCommand({
      reply,
      parsed,
      kind: "workspace.observe_head",
      expectedRunId: handle.runId,
      execute: async () => ({
        status: 200,
        body: await observeWaitWorkspaceHead(
          hostState,
          handle,
          parsed.envelope.fence,
          parsed.payload,
        ),
      }),
    });
  });

  app.get<SessionIdParams>("/workspaces/:id", async (req, reply) => {
    const handle = workspaces.get(req.params.id);

    if (!handle) {
      reply.status(404).send({
        code: "PRECONDITION",
        message: "unknown execution workspace",
        details: { reason: "unknown_workspace" },
      });

      return;
    }

    const body: WorkspaceRecordResponse = {
      ...(handle.companyId
        ? { owner: { kind: "company" as const, companyId: handle.companyId } }
        : {}),
      executionWorkspaceId: handle.id,
      runId: handle.runId,
      projectSlug: handle.projectSlug,
      kind: handle.kind as WorkspaceKind,
      adoptedAt: handle.adoptedAt,
      releasedAt: handle.releasedAt,
    };

    reply.status(200).send(body);
  });

  app.delete<SessionIdParams>("/workspaces/:id", async (req, reply) => {
    const handle = workspaces.get(req.params.id);

    if (!handle) {
      reply.status(404).send({
        code: "PRECONDITION",
        message: "unknown execution workspace",
        details: { reason: "unknown_workspace" },
      });

      return;
    }

    const parsed = parseCommandBody(
      req.body,
      "workspace.release",
      EmptyPayloadSchema,
      { route: "DELETE /workspaces/:id" },
    );

    await runCommand({
      reply,
      parsed,
      kind: "workspace.release",
      expectedRunId: handle.runId,
      execute: async () => {
        const released = await workspaces.release(handle.id);

        if (released) {
          await turnWorkspaceViews.releaseWorkspaceViews(
            handle.runId,
            handle.id,
          );
        }

        logger.info(
          { executionWorkspaceId: handle.id, released, status: 200 },
          "http DELETE /workspaces/:id",
        );

        return { status: 200, body: { released } };
      },
    });
  });

  app.post<CommandIdParams>(
    "/commands/:commandId/retirement",
    async (req, reply) => {
      const proof = CommandRetirementProofSchema.safeParse(req.body);

      if (!proof.success) {
        reply.status(400).send({
          code: "PRECONDITION",
          message: "invalid retirement proof",
          details: { reason: "invalid_retirement_proof" },
        });

        return;
      }

      const outcome = receipts.retire(req.params.commandId, proof.data);

      if (outcome.outcome === "missing") {
        reply.status(404).send({
          code: "PRECONDITION",
          message: "no retained receipt for this command",
          details: { reason: "retirement_evidence_missing" },
        });

        return;
      }
      if (
        outcome.outcome !== "retired" &&
        outcome.outcome !== "already_retired"
      ) {
        reply.status(409).send({
          code: "CONFLICT",
          message: "command is not eligible for retirement",
          details: { reason: outcome.outcome },
        });

        return;
      }

      reply.status(200).send({
        commandId: outcome.commandId,
        requestSha256: outcome.requestSha256,
        phase: outcome.phase,
        retiredAt: outcome.retiredAt,
        compacted: outcome.outcome === "retired",
      });
    },
  );

  app.get<CommandIdParams>("/commands/:commandId", async (req, reply) => {
    const existing = receipts.lookup(req.params.commandId);

    if (existing?.phase === "accepted") {
      try {
        await reconcileRunSessionProcesses(hostState, registry, existing.runId);
      } catch (error) {
        if (
          !isSupervisorError(error) ||
          error.details?.reason !== "session_process_owner_unconfirmed"
        )
          throw error;
      }
    }
    const receipt = receipts.lookup(req.params.commandId);

    if (!receipt) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown command" });

      return;
    }

    reply
      .status(200)
      .send(
        receiptToResponse(
          receipt,
          receipts.hasInflight(req.params.commandId),
          readCommandIsolationRetirement(hostState, receipt),
        ),
      );
  });

  app.post("/sessions", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "session.create",
      StartSessionRequestSchema,
      {
        route: "POST /sessions",
        guard: (payload) => {
          const field = legacySessionPathField(payload);

          if (field) {
            throw new SupervisorError(
              "PRECONDITION",
              `${field} is a legacy path field; adopt the workspace and send executionWorkspaceId`,
              { details: { reason: "legacy_field", field } },
            );
          }
        },
      },
    );
    const request = parsed.payload;
    const workloadOrigin = req.headers[WORKLOAD_WEB_ORIGIN_HEADER];
    // The handle's run binds the fence (`run_mismatch`) before execution; its
    // validity (`unknown_workspace` / `workspace_released`) is judged inside
    // the receipt-guarded execution, so a duplicate id replays its stored
    // outcome even after the handle was released.
    const handle = workspaces.get(request.executionWorkspaceId);
    const driver = opts.offlineIsolation;
    const initialize = async (admission?: QualifiedProtectedCreateLaunch) => {
      let createProcess: "not_started" | "unknown" | "terminated" =
        "not_started";

      try {
        // ADR-166 D7: cwd, confinement roots, run dir, and mounts all derive
        // from the adopted handle (server state) — the single path-derivation
        // site.
        const resolvedWorkspace = workspaces.resolveForSession(
          request.executionWorkspaceId,
          { stepId: request.stepId },
        );
        const workspaceInputs = await verifyWorkspaceSessionInputs(
          hostState,
          request.executionWorkspaceId,
          runtimeRoot,
          request.stepId,
          request.addressedPackageSkills,
        );
        const workspace: WorkspaceResolution =
          workspaceInputs === undefined
            ? resolvedWorkspace
            : { ...resolvedWorkspace, ...workspaceInputs };

        let validatedWorkspaceBytes = 0;

        for (const file of [
          ...(request.validateWorkspaceFiles ?? []),
          ...(request.workspaceFileChecks ?? []),
        ]) {
          const root =
            typeof file === "string"
              ? handle?.fileRoots?.workspace
              : workspace.ownershipKind !== "host_owned"
                ? handle?.fileRoots?.repo
                : undefined;

          if (!root) throw invalidFileRefError();
          const checked = await readConfinedWorkspaceFile({
            root,
            relativePath: typeof file === "string" ? file : file.relativePath,
            maxBytes: Math.min(
              MAX_RUNTIME_OBJECT_BYTES,
              MAX_TURN_WORKSPACE_VIEW_BYTES - validatedWorkspaceBytes,
            ),
            computeSha256: false,
            discardBytes: true,
          });

          validatedWorkspaceBytes += checked.byteSize;
        }
        const adapter = request.runner?.adapter ?? request.executor.agent;
        const addressedClaude =
          workspace.ownershipKind === "host_owned" && adapter === "claude";

        if (
          (request.claudePermissions || workspace.claudeSubagent) &&
          !addressedClaude
        )
          throw new SupervisorError(
            "PRECONDITION",
            "Native Claude permissions require an addressed Claude workspace",
            {
              details: { reason: "command_invariant_conflict" },
            },
          );
        const claudeSettings = addressedClaude
          ? addressedClaudeSettings({
              permissions: request.claudePermissions,
              allowedPaths: request.hooksConfig?.pathGuard?.allowedPaths,
              skipsPermissions:
                request.runner?.permissionPolicy ===
                "dangerously_skip_permissions",
              mustArbitrate: Boolean(
                request.enforcementProfile ||
                request.readOnlySession ||
                workspace.readOnlyCheckout ||
                workspace.contextMounts?.length ||
                request.hooksConfig?.pathGuard,
              ),
            })
          : undefined;
        const workspaceMcpServers = admission
          ? undefined
          : workspaceSessionMcpServers(
              hostState,
              request.executionWorkspaceId,
              request.mcpServers,
              opts.workspaceSources
                ? typeof workloadOrigin === "string"
                  ? workloadOrigin
                  : ""
                : undefined,
            );
        const sessionId = admission?.hostSessionId ?? randomUUID();
        const outputPaths: Partial<
          Record<RuntimeObjectOutputBinding["envName"], string>
        > = {};
        const outputObjectIds = new Set<string>();
        const outputEnvironmentNames = new Set<string>();

        for (const binding of request.outputObjects ?? []) {
          if (
            outputObjectIds.has(binding.objectId) ||
            outputEnvironmentNames.has(binding.envName)
          ) {
            throw new SupervisorError(
              "PRECONDITION",
              "runtime output bindings must use unique object IDs and environment names",
              { details: { reason: "command_invariant_conflict" } },
            );
          }
          outputObjectIds.add(binding.objectId);
          outputEnvironmentNames.add(binding.envName);
        }
        const mcpServers = await Promise.all(
          (workspaceMcpServers ?? []).map((server) =>
            workloadMcpServer(server, runtimeRoot, () => {
              applyFence({
                state: hostState,
                fence: parsed.envelope.fence,
                logger: fenceLog,
              });
            }),
          ),
        );
        let spawned: Awaited<ReturnType<typeof spawnSession>>;
        let protectedOptions:
          Awaited<ReturnType<typeof offlineSessionOptions>> | undefined;

        try {
          for (const binding of request.outputObjects ?? []) {
            const allocated = await runtimeObjects.allocateOutput({
              runId: parsed.envelope.fence.runId,
              assignmentId: parsed.envelope.fence.assignmentId,
              assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
              hostSessionId: sessionId,
              walletId: parsed.envelope.command.id,
              binding,
            });

            outputPaths[binding.envName] = allocated.path;
          }
          const capabilityProfile =
            !admission && request.capabilityProfileObjectId
              ? await runtimeObjects.resolvePromptReference({
                  objectId: request.capabilityProfileObjectId,
                  runId: parsed.envelope.fence.runId,
                  assignmentId: parsed.envelope.fence.assignmentId,
                  assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
                  expectedKind: "capability_profile",
                })
              : null;
          const capabilityInstructions =
            !admission && request.capabilityInstructionsObjectId
              ? await runtimeObjects.resolvePromptReference({
                  objectId: request.capabilityInstructionsObjectId,
                  runId: parsed.envelope.fence.runId,
                  assignmentId: parsed.envelope.fence.assignmentId,
                  assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
                  expectedKind: "capability_instructions",
                })
              : null;

          protectedOptions =
            admission && driver
              ? await offlineSessionOptions({
                  state: hostState,
                  runtimeRoot,
                  objects: runtimeObjects,
                  driver,
                  request,
                  admission,
                  connectorOrigin: workloadOrigin,
                })
              : undefined;

          if (admission && !protectedOptions)
            throw new SupervisorError(
              "PRECONDITION",
              "The offline driver is unavailable",
              {
                details: { reason: "isolation_unavailable" },
              },
            );
          createProcess = "unknown";
          spawned = await spawnSession({
            sessionId,
            hostState,
            registry,
            killGraceMs,
            runtimeEventPublisher: runtimeEvents,
            request,
            workspace,
            createdBy: {
              commandId: parsed.envelope.command.id,
              assignmentId: parsed.envelope.fence.assignmentId,
              assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
            },
            logger,
            producerPauseBound: {
              maxMs: producerPauseMaxMs,
              onExceeded: (pausedMs) => parkPausedProducer(sessionId, pausedMs),
            },
            ...(protectedOptions ?? {
              binaryOverride: opts.spawnOverrides?.binary,
              preArgs: opts.spawnOverrides?.preArgs,
            }),
            runtimeObjectEnv: {
              capabilityProfilePath: capabilityProfile?.path,
              capabilityInstructionsPath: capabilityInstructions?.path,
              outputPaths,
              outputObjectIds: [...outputObjectIds],
            },
          });
        } catch (error) {
          try {
            await protectedOptions?.closeMcp();
          } catch (cleanup) {
            throw new AggregateError(
              [error, cleanup],
              "Protected ACP startup and MCP cleanup failed",
            );
          } finally {
            await runtimeObjects.discardPendingOutputs({
              objectIds: [...outputObjectIds],
              hostSessionId: sessionId,
            });
          }
          throw error;
        }
        const { child, emitter, record, acpStdoutTap } = spawned;

        // M34 lifecycle: propagate the reap-on-end-turn flag onto the record so
        // the prompt handler can reap a one-shot agent session when its turn ends.
        record.reapOnEndTurn = request.reapOnEndTurn === true;
        const wsExec = hostState.getWorkspaceExecutionState(
          workspace.executionWorkspaceId,
        );

        if (wsExec) {
          record.workspaceGeneration = wsExec.generation;
        }
        if (workspace.ownershipKind) {
          record.workspaceOwnershipKind = workspace.ownershipKind;
        }
        await attachCost({
          sessionId,
          sessionName: record.sessionName,
          projectSlug: workspace.projectSlug,
          runId: workspace.runId,
          stepId: request.stepId,
          nodeAttemptId: request.nodeAttemptId,
          getContext: () => {
            const latest = registry.get(sessionId)?.record;

            return {
              stepId: latest?.stepId,
              nodeAttemptId: latest?.nodeAttemptId,
            };
          },
          emitter,
          logger,
          resumed: Boolean(request.resumeSessionId),
          onRecorded: (cost) => {
            const latest = registry.get(sessionId)?.record;

            if (!latest) {
              throw new Error(
                `cannot publish canonical usage for removed session ${sessionId}`,
              );
            }
            runtimeEvents.publishUsage(latest, cost);
          },
        });

        if (!child.stdin) {
          throw new SupervisorError("SPAWN", "child has no stdin for ACP");
        }

        let connection: AcpConnection;
        let acpSessionId: string;
        let capabilities: Awaited<
          ReturnType<typeof createAcpConnection>
        >["capabilities"];

        try {
          const result = await createAcpConnection({
            stdin: child.stdin,
            stdoutSource: acpStdoutTap,
            publishTextFrames(frames) {
              runtimeEvents.publishTextFrames(record, frames);
              for (const events of frames) {
                for (const event of events) {
                  if (!registry.emitCanonicallyPersisted(sessionId, event))
                    throw new SupervisorError(
                      "ACP_PROTOCOL",
                      "committed text frame lost its registered session",
                    );
                }
              }
            },
            sessionId,
            worktreePath: workspace.cwd,
            record,
            emitter,
            logger,
            adapter,
            claudeSettings,
            claudeSubagent: workspace.claudeSubagent,
            model: request.runner?.model ?? request.executor.model,
            mcpServers: protectedOptions
              ? protectedOptions.mcpServersForAcp()
              : mcpServers,
            resumeSessionId: request.resumeSessionId,
            runner: request.runner,
          });

          connection = result.connection;
          acpSessionId = result.acpSessionId;
          capabilities = result.capabilities;
        } catch (err) {
          const entry = registry.get(sessionId);
          const message = err instanceof Error ? err.message : String(err);

          logger.warn({ sessionId, err: message }, "acp handshake failed");
          registry.markIntentionalShutdown(sessionId, "intentional");
          const termination = entry
            ? await terminateSessionProcess(entry, killGraceMs, logger)
            : "process_exit";

          if (termination !== "confirmed") {
            logger.error(
              {
                sessionId,
                runId: workspace.runId,
                stage: termination,
                killGraceMs,
              },
              "session-create-exit-unconfirmed",
            );
            throw new UnsettledSessionCreateError({
              runId: workspace.runId,
              sessionId,
              stage: termination,
              killGraceMs,
              cause: err,
              retainedSession: entry ?? null,
            });
          }
          createProcess = "terminated";
          const obligation = hostState
            .sessionProcessesForRun(record.runId)
            .find(
              (candidate) => candidate.commandId === record.createdByCommandId,
            );

          if (!admission && obligation?.phase === "registered")
            hostState.releaseSessionProcess(
              obligation.commandId,
              new Date().toISOString(),
            );
          registry.remove(sessionId, "acp-handshake-failed");
          if (!admission && !isSupervisorError(err)) throw err;
          const handshake = isSupervisorError(err)
            ? err
            : new SupervisorError(
                "ACP_PROTOCOL",
                "The protected ACP handshake failed",
              );

          throw new SupervisorError(handshake.code, handshake.message, {
            cause: err,
            details: {
              ...handshake.details,
              sessionCreateFailure: {
                version: 1,
                stage: "acp_handshake",
                causeChain: safeErrorCauseChain(err),
              },
            },
          });
        }

        registry.attachAcp(sessionId, connection, acpSessionId, capabilities);
        if (admission) return { application: offlineApplication(admission) };
        runtimeEvents.publishSessionCreated(record);

        logger.info(
          {
            sessionId,
            runId: workspace.runId,
            executionWorkspaceId: workspace.executionWorkspaceId,
            assignmentId: record.assignmentId,
            assignmentEpoch: record.assignmentEpoch,
            commandId: record.createdByCommandId,
            pid: record.pid,
            acpSessionId,
            mcpServerCount: request.mcpServers?.length ?? 0,
            status: 201,
          },
          "http POST /sessions",
        );

        return {
          status: 201,
          body: {
            sessionId,
            pid: record.pid,
            acpSessionId,
            steeringSupported: capabilities.steering.supported,
          },
        };
      } catch (error) {
        if (admission && createProcess === "not_started")
          throw new UnstartedSessionProcessError(error);
        if (createProcess === "unknown" || !isSupervisorError(error))
          throw error;
        throw new SupervisorError(error.code, error.message, {
          cause: error,
          details: {
            ...error.details,
            sessionCreateQuiescence: { version: 1, process: createProcess },
          },
        });
      }
    };

    const { envelope } = parsed;

    if (driver && Object.hasOwn(envelope.payload, "isolationIntent")) {
      const intent = readOfflineIntent(envelope.payload.isolationIntent);

      applyFence({
        state: hostState,
        fence: envelope.fence,
        expectedRunId: handle?.runId,
        logger: fenceLog,
      });
      await requirePriorEpochRetirement(envelope);
      const outcome = await executeQualifiedProtectedCreate({
        state: hostState,
        receipts,
        registry,
        envelope,
        killGraceMs,
        signal: hostLifetime.signal,
        logger,
        trackPending(pending) {
          pendingProtectedCreates.set(pending.hostSessionId, pending);

          return () => {
            if (pendingProtectedCreates.get(pending.hostSessionId) === pending)
              pendingProtectedCreates.delete(pending.hostSessionId);
          };
        },
        qualification: {
          intent,
          ...(driver.mcp &&
          intent.policy.mcpIds.includes("maister") &&
          request.mcpServers?.length
            ? { scopedMcp: true }
            : {}),
          readCurrentCapability() {
            const capability = currentIsolationCapability(
              hostState,
              installedRelease,
              opts.verifiedIsolation,
            );

            if (!capability) return null;
            assertOfflineReady(driver, request, intent, workloadOrigin);

            return capability;
          },
        },
        async launch(admission) {
          const result = await initialize(admission);

          if (!result.application)
            throw new SupervisorError(
              "PRECONDITION",
              "Missing protected session evidence",
            );

          return result.application;
        },
      });

      if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
      reply.status(outcome.status).send(outcome.body);

      return;
    }

    await runCommand({
      reply,
      parsed,
      kind: "session.create",
      expectedRunId: handle?.runId,
      async execute() {
        const result = await initialize();

        if (result.application)
          throw new SupervisorError(
            "PRECONDITION",
            "Unexpected protected session evidence",
          );

        return result;
      },
    });
  });

  // Prompt admission is short-lived. Its durable receipt is the authoritative
  // completion seam; the asynchronous turn itself publishes canonical events.
  app.post<SessionIdParams>("/sessions/:id/prompts", async (req, reply) => {
    const entry = registry.get(req.params.id);

    if (!entry) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown session" });

      return;
    }
    const parsed = parseCommandBody(
      req.body,
      "session.prompt",
      SendPromptRequestSchema,
      { route: "POST /sessions/:id/prompts" },
    );

    await runAsyncPromptCommand({
      reply,
      parsed,
      entry,
      execute: () =>
        executePromptTurn({ entry, sessionId: req.params.id, parsed }),
    });
  });

  // Interrupt the in-flight prompt turn WITHOUT tearing the session down: a
  // protocol-level `session/cancel` notification (adapter-agnostic — claude,
  // codex, gemini, opencode all honour it). The asynchronous prompt command
  // terminalizes with the `cancelled` stop reason; the cancelRequested flag
  // makes sendPromptOnConnection treat that as a clean turn end (session stays
  // live, dialog returns to WaitingForUser) rather than a crash. Idempotent: a
  // non-live or connectionless session acks with cancelled:false.
  app.post<SessionIdParams>("/sessions/:id/cancel", async (req, reply) => {
    const sessionId = req.params.id;
    const entry = registry.get(sessionId);

    if (!entry) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown session" });

      return;
    }

    const parsed = parseCommandBody(
      req.body,
      "session.cancel",
      EmptyPayloadSchema,
      { route: "POST /sessions/:id/cancel" },
    );

    await runCommand({
      reply,
      parsed,
      kind: "session.cancel",
      expectedRunId: entry.record.runId,
      entry,
      execute: async () => {
        if (
          entry.record.status !== "live" ||
          !entry.connection ||
          !entry.acpSessionId
        ) {
          logger.info(
            { sessionId, status: entry.record.status },
            "cancel endpoint idempotent ack (no live turn)",
          );

          return { status: 200, body: { cancelled: false, sessionId } };
        }

        entry.record.cancelRequested = true;

        // A turn blocked on a permission HITL must unblock too: resolve every
        // open deferred with the cancelled outcome (ACP requires the client to
        // answer a pending requestPermission with Cancelled when it cancels the
        // turn).
        for (const requestId of pendingPermissions.requestIds(sessionId)) {
          pendingPermissions.cancel(sessionId, requestId, "user-cancel");
        }

        await entry.connection.cancel({ sessionId: entry.acpSessionId });

        logger.info({ sessionId }, "http POST /sessions/:id/cancel");

        return { status: 200, body: { cancelled: true, sessionId } };
      },
    });
  });

  app.delete<SessionIdParams>("/sessions/:id", async (req, reply) => {
    const sessionId = req.params.id;
    const emptyBody = req.body === undefined || req.body === null;

    if (emptyBody) {
      const present =
        registry.get(sessionId) ?? pendingProtectedCreates.get(sessionId);

      if (!present) {
        reply
          .status(404)
          .send({ code: "PRECONDITION", message: "unknown session" });

        return;
      }
    }

    const parsed = parseCommandBody(
      req.body,
      "session.delete",
      EmptyPayloadSchema,
      { route: "DELETE /sessions/:id" },
    );
    const existingReceipt = receipts.lookup(parsed.envelope.command.id);

    if (
      existingReceipt &&
      existingReceipt.phase !== "accepted" &&
      existingReceipt.kind === "session.delete" &&
      existingReceipt.hostSessionId === sessionId
    ) {
      applyFence({
        state: hostState,
        fence: parsed.envelope.fence,
        expectedRunId: existingReceipt.runId,
        logger: fenceLog,
      });
      const outcome = await receipts.execute({
        envelope: parsed.envelope,
        hostSessionId: sessionId,
        admission: { kind: "teardown" },
        async run() {
          throw new Error("unreachable terminal replay");
        },
      });

      if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
      if (outcome.status === 204) reply.status(204).send();
      else reply.status(outcome.status).send(outcome.body);

      return;
    }

    const target =
      registry.get(sessionId) ?? pendingProtectedCreates.get(sessionId);

    if (!target) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown session" });

      return;
    }

    // The gate owns the accepted create before ACP can enter the registry.
    // Stop this exact command without reconciling it as a missing process.
    if (!("record" in target)) {
      const { envelope } = parsed;
      const { fence } = envelope;

      if (
        fence.hostKey !== target.fence.hostKey ||
        fence.runId !== target.fence.runId ||
        fence.assignmentEpoch < target.fence.assignmentEpoch ||
        (fence.assignmentEpoch === target.fence.assignmentEpoch &&
          fence.assignmentId !== target.fence.assignmentId)
      )
        throw new SupervisorError(
          "FENCED",
          "Stop does not own the protected create assignment",
          { details: { reason: "assignment_fenced" } },
        );
      applyFence({
        state: hostState,
        fence,
        expectedRunId: target.fence.runId,
        logger: fenceLog,
      });
      let pendingMonotonicId = 0;
      const commandEvents = new Map<
        "accepted" | "completed" | "rejected",
        SessionCommandEvent
      >();
      const sameEpoch = fence.assignmentEpoch === target.fence.assignmentEpoch;
      const pendingSlot =
        hostState.isolation.getCommand(target.commandId)?.acp_slot ?? "default";
      const outcome = await receipts.execute({
        envelope,
        hostSessionId: target.hostSessionId,
        admission: sameEpoch
          ? { kind: "teardown", walletId: target.commandId }
          : { kind: "teardown" },
        persistReceipt(transition) {
          const status = commandStatus(transition.outcome);

          pendingMonotonicId += 1;
          const event: SessionCommandEvent = {
            type: "session.command",
            sessionId: target.hostSessionId,
            monotonicId: pendingMonotonicId,
            commandId: envelope.command.id,
            kind: "session.delete",
            phase: transition.phase === "accepted" ? "accepted" : "completed",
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
          };
          const walletOpen =
            sameEpoch && hostState.producerWalletOpen(target.commandId);
          const pressured =
            hostState.runtimeEventOutboxStats().budget.pressured;
          const funding = !walletOpen
            ? ({ partition: "regular", overflow: "emergency" } as const)
            : transition.phase !== "accepted" || pressured
              ? ({
                  partition: "control",
                  walletId: target.commandId,
                  commandId: envelope.command.id,
                } as const)
              : ({ partition: "regular" } as const);
          const payload = Object.fromEntries(
            Object.entries(event).filter(
              ([key]) => !["type", "sessionId", "monotonicId"].includes(key),
            ),
          );

          hostState.putReceiptWithRuntimeEvent(
            transition.row,
            {
              terminal: transition.phase !== "accepted",
              funding,
              draft: {
                runId: target.fence.runId,
                assignmentId: fence.assignmentId,
                assignmentEpoch: fence.assignmentEpoch,
                hostSessionId: target.hostSessionId,
                eventType: "session.command",
                occurredAt: new Date().toISOString(),
                payload: {
                  sourceMonotonicId: event.monotonicId,
                  sessionName: pendingSlot,
                  ...payload,
                },
              },
            },
            transition.admission,
          );
          commandEvents.set(transition.phase, event);
        },
        afterReceipt(transition) {
          const event = commandEvents.get(transition.phase);
          const registered = registry.get(target.hostSessionId);

          if (registered && event) {
            emitCommandEvent(registered, event, true);
          }
        },
        async run() {
          if (
            !(await target.stop({ fencedByEpoch: fence.assignmentEpoch }))
          )
            throw new SupervisorError(
              "EXECUTOR_UNAVAILABLE",
              "Stop could not confirm the protected create retired",
              {
                details: {
                  reason: "session_delete_exit_unconfirmed",
                  stage: "process_exit",
                },
              },
            );

          return { status: 204, body: {} };
        },
      });

      if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
      if (outcome.status === 204) reply.status(204).send();
      else reply.status(outcome.status).send(outcome.body);

      return;
    }
    const entry = target;

    await runCommand({
      reply,
      parsed,
      kind: "session.delete",
      expectedRunId: entry.record.runId,
      entry,
      execute: async () => {
        registry.markIntentionalShutdown(req.params.id, "intentional");
        const termination = await terminateSessionProcess(
          entry,
          killGraceMs,
          logger,
        );

        if (termination !== "confirmed") {
          logger.error(
            {
              reason: "session_delete_exit_unconfirmed",
              stage: termination,
              sessionId: req.params.id,
              runId: entry.record.runId,
              processGroup: entry.record.processGroup,
              killGraceMs,
            },
            "session-delete-exit-unconfirmed",
          );
          throw new SupervisorError(
            "EXECUTOR_UNAVAILABLE",
            "session deletion could not confirm process exit and durable terminal output",
            {
              details: {
                reason: "session_delete_exit_unconfirmed",
                stage: termination,
                sessionId: req.params.id,
                runId: entry.record.runId,
                killGraceMs,
              },
            },
          );
        }
        await settleRetiredSessionCreate({ entry, state: hostState, logger });
        const obligation = hostState
          .sessionProcessesForRun(entry.record.runId)
          .find(
            (candidate) =>
              candidate.commandId === entry.record.createdByCommandId,
          );

        if (obligation?.phase === "registered")
          hostState.releaseSessionProcess(
            obligation.commandId,
            new Date().toISOString(),
          );
        await turnWorkspaceViews.releaseSessionViews(
          entry.record.runId,
          entry.record.sessionId,
        );

        logger.info(
          { sessionId: req.params.id, status: 204 },
          "http DELETE /sessions/:id",
        );

        return { status: 204, body: {} };
      },
    });
  });

  app.get<{ Querystring: { runId?: string } }>(
    "/sessions",
    async (req, reply) => {
      const query = z
        .object({
          runId: z
            .string()
            .min(1)
            .max(128)
            .regex(/^[A-Za-z0-9._:-]+$/)
            .optional(),
        })
        .strict()
        .safeParse(req.query);

      if (!query.success)
        throw new SupervisorError(
          "PRECONDITION",
          "Session inventory requires a valid Run identity",
          { details: { reason: "run_mismatch" } },
        );
      if (query.data.runId) {
        await reconcileRunSessionProcesses(
          hostState,
          registry,
          query.data.runId,
        );
        reply.header("X-Maister-Session-Ownership-Version", "1");
      }
      reply.send(
        registry
          .list()
          .filter(
            (record) => !query.data.runId || record.runId === query.data.runId,
          )
          .map(toSessionListEntry),
      );
    },
  );

  app.get<SessionIdParams>("/sessions/:id/stream", (req, reply) => {
    const sessionId = req.params.id;
    const entry = registry.get(sessionId);

    if (!entry) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown session" });

      return;
    }

    const lastEventId = Number(req.headers["last-event-id"] ?? 0);

    reply.raw.writeHead(200, {
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "X-Accel-Buffering": "no",
    });
    reply.raw.flushHeaders();

    logger.debug({ sessionId, lastEventId }, "sse-connect");

    let highestSent = lastEventId;
    let terminalSent = false;
    const send = (event: SessionEvent) => {
      if (terminalSent) return;
      if (event.monotonicId <= highestSent) return;

      highestSent = event.monotonicId;
      const payload = `id: ${event.monotonicId}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;

      reply.raw.write(payload);

      if (event.type === "session.exited" || event.type === "session.crashed") {
        terminalSent = true;
        reply.raw.end();
      }
    };

    const unsubscribe = registry.subscribe(sessionId, send);

    req.raw.on("close", () => {
      unsubscribe();
      logger.debug(
        { sessionId, reason: "client-disconnect" },
        "sse-disconnect",
      );
    });

    for (const buffered of registry.snapshotEvents(sessionId)) {
      send(buffered);
    }

    if (!terminalSent && entry.record.status === "exited") {
      send({
        type: "session.exited",
        sessionId,
        monotonicId: entry.record.monotonicId,
        exitCode: entry.record.exitCode ?? 0,
      });
    } else if (!terminalSent && entry.record.status === "crashed") {
      send({
        type: "session.crashed",
        sessionId,
        monotonicId: entry.record.monotonicId,
        exitCode: entry.record.exitCode ?? null,
        signal: entry.record.signal ?? null,
      });
    }
  });

  // M8 T4: real graceful checkpoint. Cancels every open permission
  // deferred for the session with reason="checkpoint" (so the agent
  // records "replay on resume" markers in its session journal),
  // then SIGTERMs the child with a configurable grace window. On
  // SIGKILL escalation we return 503 EXECUTOR_UNAVAILABLE — the web
  // sweeper treats this as retryable; the next tick re-attempts.
  // Idempotent on already-exited sessions: returns 200 with
  // `alreadyCheckpointed: true` and the most recent monotonicId.
  // Identifier table (D11):
  //   sessionId  → URL path     (`url-param`)
  //   body       → request body (empty — Zod strict reject unknown)
  // NO body fields. NO cross-resource ids.
  app.post<SessionIdParams>("/sessions/:id/checkpoint", async (req, reply) => {
    const sessionId = req.params.id;
    // Body validation precedes the session lookup (D11: unknown keys are
    // rejected before any server-state read).
    const parsed = parseCommandBody(
      req.body,
      "session.checkpoint",
      EmptyPayloadSchema,
      { route: "POST /sessions/:id/checkpoint" },
    );
    const entry = registry.get(sessionId);

    if (!entry) {
      reply
        .status(404)
        .send({ code: "PRECONDITION", message: "unknown session" });

      return;
    }

    await runCommand({
      reply,
      parsed,
      kind: "session.checkpoint",
      expectedRunId: entry.record.runId,
      entry,
      execute: async () => {
        const result = await checkpointSession({
          entry,
          registry,
          permissions: pendingPermissions,
          logger,
          killGraceMs,
        });

        return {
          status: 200,
          body: {
            alreadyCheckpointed: result.alreadyCheckpointed,
            sessionId,
            monotonicId: result.monotonicId,
          },
        };
      },
    });
  });

  app.post<SessionIdParams>("/sessions/:id/input", async (req, reply) => {
    const sessionId = req.params.id;
    const startedAt = Date.now();
    const parsed = parseCommandBody(
      req.body,
      "session.input",
      InputBodySchema,
      { route: "POST /sessions/:id/input" },
    );
    const body = parsed.payload;
    const entry = registry.get(sessionId);

    if (!entry) {
      // Distinct from "unknown requestId": an unknown session typically
      // means the supervisor restarted (or the session crashed) AFTER
      // the deferred was minted. The user's reply is still valid; the
      // recovery path is "retry once the supervisor has reconciled".
      // We classify as EXECUTOR_UNAVAILABLE (retryable) so the web tier
      // does NOT mark the run Failed.
      logger.warn(
        { sessionId, action: body.action, requestId: body.requestId },
        "input route: unknown session — likely supervisor restart",
      );
      reply.status(503).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "unknown session — supervisor may have restarted",
      });

      return;
    }

    await runCommand({
      reply,
      parsed,
      kind: "session.input",
      expectedRunId: entry.record.runId,
      entry,
      execute: async () => {
        assertSessionIsolationEffect(
          hostState,
          entry,
          parsed.envelope.payload.isolationBinding,
        );
        let ok: boolean;

        if (body.action === "select") {
          ok = pendingPermissions.resolve(
            sessionId,
            body.requestId,
            body.optionId as string,
          );
        } else {
          ok = pendingPermissions.cancel(
            sessionId,
            body.requestId,
            body.reason ?? "client-cancelled",
          );
        }

        const outcome: "ok" | "missing" = ok ? "ok" : "missing";
        const latencyMs = Date.now() - startedAt;

        logger.info(
          {
            sessionId,
            action: body.action,
            requestId: body.requestId,
            latencyMs,
            outcome,
          },
          "http POST /sessions/:id/input",
        );

        if (!ok) {
          // Distinct from "unknown session": the session is known but the
          // requested deferred is missing. The 410 names why (ADR-180, ADR-177
          // 2026-09-26): the session was PARKED with its deferreds cancelled
          // (`session_checkpointed` — the answer is still good and the web
          // resumes on it), it ENDED otherwise (`session_ended`), or it is live
          // and holds no such request (`permission_not_pending`). None of them
          // is terminal for the run by itself.
          //
          // The park is recognized by an allow-list, never a single-value
          // equality: `fenced` is excluded because a fenced session means a
          // NEWER driver generation owns the run, and routing a superseded
          // answer into a resume would resurrect it.
          const parking =
            entry.intentionalShutdown &&
            entry.intentionalReason !== undefined &&
            INTENTIONALLY_PARKED.has(entry.intentionalReason);

          // The park cancels the deferreds BEFORE the child exits, and the
          // terminal (`status: "exited"`) lands only after its output drains.
          // An answer inside that window is the same answer as one after it:
          // wait the kill grace out here rather than answer the terminal 410
          // that would fail the run. A park that outlasts the grace is a
          // retryable refusal, never the terminal arm.
          if (parking && entry.record.status === "live") {
            logger.info(
              { sessionId, requestId: body.requestId, killGraceMs },
              "input awaits checkpoint exit",
            );
            await waitForChildExit(entry, killGraceMs);
          }
          if (parking && entry.record.status !== "exited")
            throw new SupervisorError(
              "EXECUTOR_UNAVAILABLE",
              "session is being checkpointed — retry the response",
            );
          if (parking)
            throw new SupervisorError(
              "HITL_TIMEOUT",
              "session was checkpointed — resume and re-deliver",
              { details: { reason: "session_checkpointed" } },
            );
          // Not a park: the registry knows whether the child is still there.
          // A live session answered, cancelled or never raised the request; a
          // crashed or exited one purged its deferreds with the process. The
          // web decides from this, so a dead session's answer is never read as
          // an expired one.
          const ended = entry.record.status !== "live";

          logger.info(
            {
              sessionId,
              requestId: body.requestId,
              sessionStatus: entry.record.status,
              reason: ended ? "session_ended" : "permission_not_pending",
            },
            "input route: no pending permission",
          );
          throw new SupervisorError(
            "HITL_TIMEOUT",
            ended
              ? "session ended before the answer arrived"
              : "no pending permission with that requestId",
            {
              details: {
                reason: ended ? "session_ended" : "permission_not_pending",
              },
            },
          );
        }

        return { status: 200, body: { ok: true } };
      },
    });
  });

  // ADR-182: inject a message into the session's running owned prompt. A v1
  // enveloped, fenced, receipted command exactly like /input; every refusal is
  // a definitive 409 CONFLICT the manager converts into a queued message.
  app.post<SessionIdParams>("/sessions/:id/steer", async (req, reply) => {
    const sessionId = req.params.id;
    const parsed = parseCommandBody(
      req.body,
      "session.steer",
      SteerBodySchema,
      { route: "POST /sessions/:id/steer" },
    );
    const entry = registry.get(sessionId);

    if (!entry) {
      logger.warn(
        { sessionId, commandId: parsed.envelope.command.id },
        "steer route: unknown session — likely supervisor restart",
      );
      reply.status(503).send({
        code: "EXECUTOR_UNAVAILABLE",
        message: "unknown session — supervisor may have restarted",
      });

      return;
    }

    await runCommand({
      reply,
      parsed,
      kind: "session.steer",
      expectedRunId: entry.record.runId,
      entry,
      execute: () => executeSteer({ entry, sessionId, parsed }),
    });
  });

  // ADR-076 model discovery. Body = runner draft with BARE env-ref names; an
  // env:-prefixed or raw secret is rejected by RunnerProviderSchema → ZodError →
  // 409 PRECONDITION via setErrorHandler. A per-source failure NEVER fails the
  // resolve — it surfaces as that source's status inside a 200. `force` bypasses
  // the in-memory cache. Secrets resolve supervisor-side and are never returned.
  app.post("/model-catalog/resolve", async (req, reply) => {
    const draft = ModelCatalogDraftSchema.parse(req.body);

    if (!draft.force) {
      const hit = mcCache.get(draft);

      if (hit) {
        logger.info(
          {
            adapter: draft.adapter,
            provider: draft.provider.kind,
            cache: "hit",
            status: 200,
          },
          "http POST /model-catalog/resolve",
        );
        reply.status(200).send(hit);

        return;
      }
    }

    const result = await resolveModelCatalog(draft, mcRegistry, { logger });

    mcCache.set(draft, result);
    logger.info(
      {
        adapter: draft.adapter,
        provider: draft.provider.kind,
        cache: draft.force ? "force" : "miss",
        models: result.models.length,
        sources: result.sources.map((s) => `${s.kind}:${s.status}`),
        status: 200,
      },
      "http POST /model-catalog/resolve",
    );
    reply.status(200).send(result);
  });

  // ADR-129 (W-F): real MCP `initialize` handshake against a target server. The
  // body carries NAMES only; the supervisor resolves values from process.env.
  // The web probe proxy is the only caller: it is admin-gated and refuses an
  // untrusted-source PLATFORM stdio probe before reaching here (D4). A
  // package/project stdio probe is an explicit admin "test connection" spawn (no
  // exec-trust axis at probe time — that gates RUN materialization, not this
  // one-shot handshake). Deferred-release teardown lives in probeMcpServer.
  app.post("/mcp/prepare", async (req, reply) => {
    const schema = z.custom<McpPreparationRequest>(isMcpPreparationPayload);
    const parsed = parseCommandBody(req.body, "mcp.prepare", schema, {
      route: "POST /mcp/prepare",
    });
    const { refId, ...distribution } = parsed.payload;

    await runCommand({
      reply,
      parsed,
      kind: "mcp.prepare",
      execute: async () => {
        const assertCurrent = () => {
          applyFence({
            state: hostState,
            fence: parsed.envelope.fence,
            logger: fenceLog,
          });
        };
        const prepared = await prepareWorkloadMcp(
          distribution,
          runtimeRoot,
          assertCurrent,
        );

        logger.info(
          {
            refId,
            digest: distribution.artifactDigest,
            cacheHit: prepared.cacheHit,
            commandId: parsed.envelope.command.id,
          },
          "assigned MCP preparation completed",
        );

        return {
          status: 200,
          body: {
            hostId: parsed.envelope.fence.hostKey,
            commandId: parsed.envelope.command.id,
            assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
            artifactDigest: distribution.artifactDigest,
            runtime: process.version,
            cacheHit: prepared.cacheHit,
          },
        };
      },
    });
  });

  app.post("/mcp-probe", async (req, reply) => {
    const { requiredTools, ...probe } = McpProbeRequestSchema.parse(req.body);
    const target = probe.distribution
      ? await workloadMcpServer(
          { ...probe, name: "probe" },
          runtimeRoot,
          () => {},
        )
      : probe;
    const result = await probeMcpServer(target, {
      ...(requiredTools ? { requiredTools } : {}),
    });

    logger.info(
      {
        transport: probe.transport,
        ok: result.ok,
        latencyMs: result.latencyMs,
      },
      "http POST /mcp-probe",
    );
    reply.status(200).send(result);
  });
}

// ADR-166 X-EH-19: an evicted session's pending prompt answers 409 FENCED.
function throwIfFenced(entry: RegistryEntry, envelope: CommandEnvelope): void {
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
