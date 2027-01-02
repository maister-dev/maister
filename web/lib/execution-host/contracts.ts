import type { EnvironmentProbe, ModelProbe } from "../../../runtime/project-runner-probe";
import type { IsolationIntent } from "../../../runtime/execution-isolation";
import type { RepositoryRead } from "../../../runtime/repository-read";
import type { ProjectOperationRelay } from "../../../runtime/execution-host-project-operation";
import type { ProjectRunnerCheckRelay } from "../../../runtime/execution-host-runner-check";
import type {
  CompanyBindingRequest,
  CompanyFacadeProbeRequest,
  CompanyRunnerCheckRequest,
} from "../../../runtime/execution-host-company-binding";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { ExecutionHostCapabilitiesWire } from "../../../runtime/structured-ask-capability";
import type { WorkspaceIntegrityRequest } from "../../../runtime/operational-workspace";
import type {
  McpPreparationReceipt,
  McpPreparationRequest,
} from "../../../runtime/mcp-distribution";
import type {
  CommandReceiptV2,
  ImmutableObjectReference,
} from "../../../runtime/command-evidence";
import type { SharedMediaReceipt, SharedMediaWrite } from "../../../runtime/s3-media-store";
import type {
  WorkspacePublicationRequest,
  WorkspacePublicationSnapshot,
} from "../../../runtime/workspace-publication";
import type {
  WaitHeadObservation,
  WaitHeadObservationRequest,
} from "../../../runtime/wait-head";
import type { WorkspaceAttachmentCapture, WorkspaceAttachmentSeal, WorkspaceChangePreview, WorkspaceChangeQuery, WorkspaceFileMediaQuery } from "../../../runtime/workspace-change-preview";
import type {
  WorkspaceOutputVerificationRequest,
  WorkspaceOutputVerificationResponse,
} from "../../../runtime/workspace-output-verification";
import type {
  CreateSessionInput,
  CreateSessionResult,
  ExecutionHostIdentity,
  PromptAccepted,
  PromptContentBlock,
  SendPromptInput,
  SupervisorDiagnosticsStatus,
  SupervisorEnvRefPresence,
  SupervisorEvent,
  SupervisorMcpProbeRequest,
  SupervisorMcpProbeResult,
  SupervisorModelCatalog,
  SupervisorModelCatalogDraft,
  SupervisorSessionRecord,
  SupervisorRuntimeOutputBinding,
} from "@/lib/supervisor-client";
import type { PlatformStatus } from "@/types/platform-status";
import type { SupervisorEventStreamHealth } from "@/types/platform-status";
import type { ContextMountSnapshot } from "@/lib/context-mounts/types";
import type {
  CommandEnvelope,
  CommandKind,
  ExecutionWorkspaceId,
  RuntimeObjectKind,
  RuntimeObjectRetentionClass,
  RuntimeObjectState,
  WorkspaceKind,
} from "./types";
import type { RuntimeEventWireEnvelope } from "./runtime-events";
import type {
  WorkspaceChangeSummary,
  WorkspaceChangeSummaryQuery,
  WorkspaceCheckpointRequest,
  WorkspaceRestoreRequest,
  WorkspaceRetainedRequest,
  WorkspacePublicationTarget,
  WorkspacePublicationObservation,
  WorkspaceReviewFingerprint,
  WorkspaceRevisionObservation,
  WorkspaceSourceRefPage,
} from "../../../runtime/workspace-prepare";
import type { WorkspaceMaterializeRequest, WorkspacePrepareRequest, WorkspaceCommandReceipt, WorkspaceWorkloadRetirementReceipt, WorkspaceDiffQuery, WorkspaceEvidenceObject, WorkspaceMediaEvidence, WorkspaceLogQuery, WorkspaceStatus, WorkspaceWorkloadRequest, WorkspaceCancelWorkloadRequest } from "../../../runtime/workspace-prepare";
import type { WorkspacePullRequestQuery, WorkspacePullRequestStatus } from "../../../runtime/workspace-prepare";

// ADR-166 D10: the typed boundary domain code addresses execution through.
// `ExecutionHostTransport` is the replaceable wire (local-direct today); the
// deliverer depends on this interface and the ledger only — neither knows the
// other (DIP).

export type HostHealth =
  | {
      kind: "ready";
      identity: ExecutionHostIdentity | null;
      version: string;
      sessions: { live: number; exited: number; crashed: number };
      stream?: SupervisorEventStreamHealth;
    }
  | { kind: "unavailable"; reason: string; message: string };

export type ExecutionHostDataPlaneCapabilities = ExecutionHostCapabilitiesWire;

export type AdoptWorkspaceWire = {
  owner?: Readonly<{ kind: "company"; companyId: string }>;
  runId: string;
  projectSlug: string;
  kind: WorkspaceKind;
  path: string;
  repoPath?: string;
  contextMounts?: ContextMountSnapshot[];
};

export type AdoptWorkspaceResult = {
  executionWorkspaceId: ExecutionWorkspaceId;
  kind: WorkspaceKind;
  replayed: boolean;
};

export type WorkspaceRecord = {
  owner?: Readonly<{ kind: "company"; companyId: string }>;
  executionWorkspaceId: ExecutionWorkspaceId;
  runId: string;
  projectSlug: string;
  kind: WorkspaceKind;
  adoptedAt: string;
  releasedAt: string | null;
};

export type CommandReceipt = {
  evidenceV2?: CommandReceiptV2;
  commandId: string;
  runId: string;
  kind: CommandKind;
  assignmentEpoch: number;
  phase: "accepted" | "completed" | "rejected";
  httpStatus: number;
  body: Record<string, unknown>;
  receivedAt: string;
  completedAt: string | null;
  eventId: string | null;
  // V1 request liveness only; false never proves a create process retired.
  inflight: boolean;
};

// D6 retirement proof. Every field is evidence the host re-derives against its
// own receipt — never a client assertion that enough time has passed.
export type CommandRetirementRequest = {
  expectedRequestSha256: string | null;
  expectedPhase: "completed" | "rejected";
  assignmentEpoch: number;
};

export type CommandRetirementAck = {
  commandId: string;
  requestSha256: string | null;
  phase: "completed" | "rejected";
  retiredAt: string;
  // False on a replay of an already-retired command. The ack is otherwise
  // identical, so a lost ack costs one repeated call and nothing else.
  compacted: boolean;
};

export type DeleteSessionOutcome = "terminated" | "gone";

// The `POST /sessions` payload: every path the host needs is derived from the
// adopted handle (server state), never carried on the wire.
export type CreateSessionPayload = CreateSessionInput & {
  executionWorkspaceId: ExecutionWorkspaceId;
  isolationIntent?: IsolationIntent;
};

export type InputPayload = {
  kind: "permission";
  action: "select" | "cancel";
  requestId: string;
  optionId?: string;
  reason?: string;
};

// `replayed` = the host answered from its receipt (the same command id was
// re-sent after an unknown outcome): the delivery happened on an earlier
// attempt.
export type InputDeliveryResult = { ok: true; replayed: boolean };

// ADR-182: a message injected into the session's running owned prompt. The
// content blocks have the prompt's shape; the host compares `parentCommandId`
// with its active prompt and refuses (409 CONFLICT) otherwise.
export type SteerPayload = {
  contentBlocks: PromptContentBlock[];
  parentCommandId: string;
};

export type SteerResult = {
  outcome: "injected";
  parentCommandId: string;
  latencyMs: number;
  replayed: boolean;
};

export type CheckpointResult = {
  alreadyCheckpointed: boolean;
  sessionId: string;
  monotonicId: number;
};

/** Why a host span could not be read. The host's own answers plus the web's
 * `request_failed` for any transport, status or shape failure: a span read is
 * an optimisation, so every failure falls back to the canonical feed. */
export type RuntimeEventSpanUnavailableReason =
  | "replay_floor_lost"
  | "stream_identity_changed"
  | "beyond_emitted"
  | "request_failed";

/** ADR-167 D5 amendment: one page of the host's retained `(after, through]`. */
export type RuntimeEventSpanPage =
  | Readonly<{
      state: "complete" | "partial";
      nextAfter: string | null;
      events: RuntimeEventWireEnvelope[];
    }>
  | Readonly<{
      state: "unavailable";
      reason: RuntimeEventSpanUnavailableReason;
    }>;

export type RuntimeEventAckResult = {
  streamId: string;
  acknowledgedThrough: string;
};

export type EmptyPayload = Record<string, never>;

export type RuntimeObjectMetadata = {
  objectId: string;
  kind: RuntimeObjectKind;
  logicalName: string;
  mimeType: string;
  sizeBytes: number | null;
  sha256: string | null;
  generation: number;
  retentionClass: RuntimeObjectRetentionClass;
  state: RuntimeObjectState;
  createdAt: string;
  sealedAt: string | null;
  expiresAt: string | null;
  deletedAt: string | null;
};

export type ReserveRuntimeObjectPayload = {
  objectId: string;
  kind: RuntimeObjectKind;
  logicalName: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  generation: number;
  retentionClass: RuntimeObjectRetentionClass;
  expiresAt?: string | null;
};

export type RuntimeObjectContent = {
  bytes: Uint8Array;
  contentRange: string | null;
  contentDigest: string | null;
  reprDigest: string | null;
  etag: string | null;
};

export type RuntimeObjectOutputBinding = SupervisorRuntimeOutputBinding;

// Content remains host-owned while the manager proxies a bounded response. A
// browser payload route must forward this stream instead of materializing an
// arbitrary runtime object in web-process memory.
export type RuntimeObjectContentStream = {
  body: ReadableStream<Uint8Array>;
  contentLength: number | null;
  contentRange: string | null;
  contentDigest: string | null;
  reprDigest: string | null;
  etag: string | null;
};

export type RuntimeObjectReadOptions = {
  range?: { start: number; end?: number };
  signal?: AbortSignal;
  // Internal command output readers supply the reference verified against the
  // receipt or its manifest. Browser reads use the manager's object catalogue.
  expectedReference?: ImmutableObjectReference;
};

// Per-call transport timeout, chosen by the caller from the per-kind policy
// table (ADR-166 D5); `null` = no timeout (the long-lived prompt).
export type CommandCallOptions = { timeoutMs?: number | null };
export type CreateSessionCallOptions = CommandCallOptions & {
  /** The bound client owns authorization after direct HTTP inventory. */
  beforePost?: () => Promise<void>;
};

export interface ExecutionHostTransport {
  probeProjectEnvRefs?(request: EnvironmentProbe): Promise<ExecutionHostReadResult>;
  resolveProjectModels?(request: ModelProbe): Promise<ExecutionHostReadResult>;
  listRepositoryTree?(
    request: RepositoryRead,
  ): Promise<ExecutionHostReadResult>;
  readRepositoryBlob?(
    request: RepositoryRead,
  ): Promise<ExecutionHostReadResult>;
  readRepositoryHistory?(
    request: RepositoryRead,
  ): Promise<ExecutionHostReadResult>;
  readRepositoryDiff?(
    request: RepositoryRead,
  ): Promise<ExecutionHostReadResult>;
  inspectRegistrationSource?(
    request: ProjectOperationRelay & { operation: "inspectRegistrationSource" },
  ): Promise<ExecutionHostReadResult>;
  manageProjectRemotes?(
    request: ProjectOperationRelay & { operation: "manageProjectRemotes" },
  ): Promise<ExecutionHostReadResult>;
  disposeProjectCheckout?(
    request: ProjectOperationRelay & { operation: "disposeProjectCheckout" },
  ): Promise<ExecutionHostReadResult>;
  runProjectSetup?(
    request: ProjectOperationRelay & { operation: "runProjectSetup" },
  ): Promise<ExecutionHostReadResult>;
  observeProjectChecks?(
    request: ProjectOperationRelay & { operation: "observeProjectChecks" },
  ): Promise<ExecutionHostReadResult>;
  probeProjectMcp?(
    request: ProjectOperationRelay & { operation: "probeProjectMcp" },
  ): Promise<ExecutionHostReadResult>;
  persistProjectConfig?(
    request: ProjectOperationRelay & { operation: "persistProjectConfig" },
  ): Promise<ExecutionHostReadResult>;
  pushProjectConfig?(
    request: ProjectOperationRelay & { operation: "pushProjectConfig" },
  ): Promise<ExecutionHostReadResult>;
  transferProjectWindow?(
    request: ProjectOperationRelay & { operation: "transferProjectWindow" },
  ): Promise<ExecutionHostReadResult>;
  getProjectOperationReceipt?(
    request: ProjectOperationRelay & {
      operation: "getProjectOperationReceipt";
    },
  ): Promise<ExecutionHostReadResult>;
  settleProjectOperation?(
    request: ProjectOperationRelay & { operation: "settleProjectOperation" },
  ): Promise<ExecutionHostReadResult>;
  retireProjectOperation?(
    request: ProjectOperationRelay & { operation: "retireProjectOperation" },
  ): Promise<ExecutionHostReadResult>;
  checkProjectRunner?(
    request: ProjectRunnerCheckRelay,
  ): Promise<ExecutionHostReadResult>;
  applyCompanyBinding?(
    request: CompanyBindingRequest,
  ): Promise<ExecutionHostReadResult>;
  probeCompanyFacade?(
    request: CompanyFacadeProbeRequest,
  ): Promise<ExecutionHostReadResult>;
  checkCompanyRunner?(
    request: CompanyRunnerCheckRequest,
  ): Promise<ExecutionHostReadResult>;
  prepareMcp?(
    envelope: CommandEnvelope<McpPreparationRequest>,
    opts: CommandCallOptions,
  ): Promise<McpPreparationReceipt>;
  health(opts?: { timeoutMs?: number }): Promise<HostHealth>;
  // Null means an older supervisor returned the sole bounded compatibility
  // signal (404); malformed documents are a typed wire failure, never legacy.
  capabilities(opts?: {
    timeoutMs?: number;
  }): Promise<ExecutionHostDataPlaneCapabilities | null>;
  // The host's adapter diagnostics (smoke evidence) — a read-only admin
  // surface like `health`, never fenced. Pass `refresh: true` for fresh-class
  // callers (ADR-224, docs/system-analytics/host-diagnostics.md).
  diagnostics(opts?: {
    timeoutMs?: number;
    refresh?: boolean;
    conversationV1?: true;
  }): Promise<SupervisorDiagnosticsStatus>;
  // ADR-179: host env-var PRESENCE by name, for MCP readiness. Accepts ANY
  // number of names — the transport dedupes, chunks by the route cap and merges
  // the answers back in request order. Never returns a value.
  checkEnvRefs(
    names: readonly string[],
    opts?: { timeoutMs?: number },
  ): Promise<SupervisorEnvRefPresence[]>;
  // The chrome's platform status (the `/health` body in its UI shape).
  platformStatus(opts?: { timeoutMs?: number }): Promise<PlatformStatus>;
  // Host-scoped admin operations (ADR-166 T4.6): the model catalog and MCP
  // probes — read/act on the host, never fenced.
  resolveModelSuggestions(
    draft: SupervisorModelCatalogDraft,
    opts?: { force?: boolean },
  ): Promise<SupervisorModelCatalog>;
  probeMcp(req: SupervisorMcpProbeRequest): Promise<SupervisorMcpProbeResult>;
  listSessions(): Promise<SupervisorSessionRecord[]>;
  listSessionsForRun(runId: string): Promise<SupervisorSessionRecord[]>;
  streamSession(
    sessionId: string,
    opts?: { lastEventId?: number; signal?: AbortSignal },
  ): AsyncGenerator<SupervisorEvent, void, void>;
  streamRuntimeEvents(opts?: {
    afterSequence?: string;
    signal?: AbortSignal;
  }): AsyncGenerator<RuntimeEventWireEnvelope, void, void>;
  acknowledgeRuntimeEvents(input: {
    streamId: string;
    throughSequence: string;
  }): Promise<RuntimeEventAckResult>;
  // Read-only; never throws for an unreadable span (see the page type).
  readRuntimeEventSpan(input: {
    streamId: string;
    after: string;
    through: string;
    signal?: AbortSignal;
  }): Promise<RuntimeEventSpanPage>;
  getCommandReceipt(commandId: string): Promise<CommandReceipt | null>;
  stopWorkspacePreparation?(handle: string | null, request: WorkspacePrepareRequest | WorkspaceMaterializeRequest): Promise<void>;
  sendWorkspacePreparation?(request: WorkspacePrepareRequest): Promise<void>;
  sendWorkspaceMaterialization?(handle: string, request: WorkspaceMaterializeRequest): Promise<void>;
  sendWorkspaceWorkload?(handle: string, request: WorkspaceWorkloadRequest): Promise<void>;
  cancelWorkspaceWorkload?(handle: string, targetCommandId: string, request: WorkspaceCancelWorkloadRequest): Promise<void>;
  getWorkspaceCommandReceipt?(commandId: string, eventId?: string): Promise<WorkspaceCommandReceipt | null>;
  getWorkspaceStatus?(handle: string, generation: number): Promise<WorkspaceStatus>;
  getWorkspaceChangeSummary?(
    handle: string,
    query: WorkspaceChangeSummaryQuery,
    signal: AbortSignal,
  ): Promise<WorkspaceChangeSummary>;
  getWorkspaceDiff?(handle: string, query: WorkspaceDiffQuery): Promise<WorkspaceEvidenceObject>;
  getWorkspaceReviewFingerprint?(handle: string, input: { generation: number; base: string }): Promise<WorkspaceReviewFingerprint>;
  getWorkspaceLog?(handle: string, query: WorkspaceLogQuery): Promise<WorkspaceEvidenceObject>;
  sendWorkspaceGitCommand?(handle: string, request: WorkspaceCheckpointRequest | WorkspaceRestoreRequest): Promise<void>;
  sendRetainedWorkspaceCommand?(request: WorkspaceRetainedRequest): Promise<void>;
  sendWorkspaceIntegrityCommand?(handle: string, request: WorkspaceIntegrityRequest): Promise<void>;
  getWorkspaceRepositoryFiles?(
    handle: string,
    input: { generation: number; base: string },
  ): Promise<readonly string[]>;
  getWorkspaceChangePreview?(
    handle: string,
    query: WorkspaceChangeQuery,
  ): Promise<WorkspaceChangePreview>;
  getWorkspaceFileMedia?(
    handle: string,
    query: WorkspaceFileMediaQuery,
    signal?: AbortSignal,
    representation?: "object",
  ): Promise<WorkspaceMediaEvidence | Uint8Array>;
  captureWorkspaceAttachment?(
    handle: string,
    input: WorkspaceAttachmentCapture,
  ): Promise<WorkspaceAttachmentSeal>;
  verifyWorkspaceOutputs?(
    handle: string,
    input: WorkspaceOutputVerificationRequest,
  ): Promise<WorkspaceOutputVerificationResponse>;
  getWorkspacePublicationTarget?(handle: string, input: Omit<WorkspacePublicationTarget, "priorTarget">): Promise<WorkspacePublicationObservation>;
  getWorkspacePullRequest?(handle: string, input: WorkspacePullRequestQuery): Promise<WorkspacePullRequestStatus>;
  observeWorkspaceRevision?(repositoryId: string, ref: string): Promise<string>;
  resolveWorkspaceRevision?(repositoryId: string, ref: string, pinnedCommit?: string): Promise<WorkspaceRevisionObservation>;
  listWorkspaceSourceRefs?(repositoryId: string, cursor?: string): Promise<WorkspaceSourceRefPage>;
  retireCommand(
    commandId: string,
    request: CommandRetirementRequest,
    options?: Readonly<{ family?: "workspace" }>,
  ): Promise<CommandRetirementAck>;
  getWorkspace(executionWorkspaceId: string): Promise<WorkspaceRecord | null>;
  getRuntimeObject(objectId: string): Promise<RuntimeObjectMetadata | null>;
  writeSharedMedia?(input: SharedMediaWrite, signal?: AbortSignal): Promise<SharedMediaReceipt>;
  getRuntimeObjectContent(
    objectId: string,
    opts?: { range?: { start: number; end?: number }; signal?: AbortSignal },
  ): Promise<RuntimeObjectContent>;
  openRuntimeObjectContent(
    objectId: string,
    opts?: RuntimeObjectReadOptions,
  ): Promise<RuntimeObjectContentStream>;
  reserveRuntimeObject(
    envelope: CommandEnvelope<ReserveRuntimeObjectPayload>,
    opts?: CommandCallOptions,
  ): Promise<RuntimeObjectMetadata>;
  uploadRuntimeObject(input: {
    objectId: string;
    envelope: CommandEnvelope<{
      generation: number;
      sizeBytes: number;
      sha256: string;
    }>;
    bytes?: Uint8Array;
    readWindow?: (offset: number, length: number) => Promise<Uint8Array>;
    timeoutMs?: number | null;
  }): Promise<RuntimeObjectMetadata>;
  deleteRuntimeObject(
    objectId: string,
    envelope: CommandEnvelope<{ generation: number }>,
    opts?: CommandCallOptions,
  ): Promise<void>;
  adoptWorkspace(
    envelope: CommandEnvelope<AdoptWorkspaceWire>,
    opts?: CommandCallOptions,
  ): Promise<AdoptWorkspaceResult>;
  dispatchStandRestart(
    envelope: CommandEnvelope<unknown>,
    opts?: CommandCallOptions,
  ): Promise<unknown>;
  readStandReceipt(
    selector: Readonly<{
      operationId: string;
      targetIncarnation: string;
      requestDigest: string;
      ownerEpoch: number;
    }>,
  ): Promise<unknown>;
  observeStandOperation(
    selector: Readonly<{
      operationId: string;
      targetIncarnation: string;
      requestDigest: string;
      ownerEpoch: number;
      componentId: string;
      resourceKey: string;
    }>,
  ): Promise<unknown>;
  verifyStandOperation(
    selector: Readonly<{
      operationId: string;
      targetIncarnation: string;
      requestDigest: string;
      ownerEpoch: number;
      componentId: string;
      verificationNonce: string;
      kind?: "inspection";
      issuedAt: string;
    }>,
  ): Promise<unknown>;
  readStandLogs(
    selector: Readonly<{
      operationId: string;
      targetIncarnation: string;
      requestDigest: string;
      ownerEpoch: number;
      componentId: string;
    }>,
  ): Promise<unknown>;
  releaseWorkspace(
    executionWorkspaceId: string,
    envelope: CommandEnvelope<EmptyPayload>,
    opts?: CommandCallOptions,
  ): Promise<{ released: boolean }>;
  observeWaitWorkspaceHead(
    executionWorkspaceId: string,
    envelope: CommandEnvelope<WaitHeadObservationRequest>,
    opts?: CommandCallOptions,
  ): Promise<WaitHeadObservation>;
  workspacePublication(
    executionWorkspaceId: string,
    envelope: CommandEnvelope<WorkspacePublicationRequest>,
    opts?: CommandCallOptions,
  ): Promise<WorkspacePublicationSnapshot>;
  createSession(
    envelope: CommandEnvelope<CreateSessionPayload>,
    opts?: CreateSessionCallOptions,
  ): Promise<CreateSessionResult>;
  startPrompt(
    sessionId: string,
    envelope: CommandEnvelope<SendPromptInput>,
    opts?: CommandCallOptions,
  ): Promise<PromptAccepted>;
  deliverInput(
    sessionId: string,
    envelope: CommandEnvelope<InputPayload>,
    opts?: CommandCallOptions,
  ): Promise<InputDeliveryResult>;
  steer(
    sessionId: string,
    envelope: CommandEnvelope<SteerPayload>,
    opts?: CommandCallOptions,
  ): Promise<SteerResult>;
  cancelPrompt(
    sessionId: string,
    envelope: CommandEnvelope<EmptyPayload>,
    opts?: CommandCallOptions,
  ): Promise<{ cancelled: boolean }>;
  checkpointSession(
    sessionId: string,
    envelope: CommandEnvelope<EmptyPayload>,
    opts?: CommandCallOptions,
  ): Promise<CheckpointResult>;
  deleteSession(
    sessionId: string,
    envelope: CommandEnvelope<EmptyPayload>,
    opts?: CommandCallOptions,
  ): Promise<{ outcome: DeleteSessionOutcome }>;
}

export type WorkspaceCommandRetirementReceiptReader = (
  commandId: string,
) => Promise<WorkspaceCommandReceipt | WorkspaceWorkloadRetirementReceipt | null>;

const workspaceRetirementReceiptReaders = new WeakMap<
  ExecutionHostTransport,
  WorkspaceCommandRetirementReceiptReader
>();

export function registerWorkspaceRetirementReceiptReader(
  transport: ExecutionHostTransport,
  reader: WorkspaceCommandRetirementReceiptReader,
): void {
  workspaceRetirementReceiptReaders.set(transport, reader);
}

export async function readWorkspaceCommandRetirementReceipt(
  transport: ExecutionHostTransport,
  commandId: string,
): Promise<WorkspaceCommandReceipt | WorkspaceWorkloadRetirementReceipt | null> {
  const reader = workspaceRetirementReceiptReaders.get(transport);

  if (reader) return reader(commandId);

  return (await transport.getWorkspaceCommandReceipt?.(commandId)) ?? null;
}

// A transport failure whose outcome on the host is UNKNOWN (network error,
// timeout, non-JSON 5xx). The deliverer retries the SAME command id up to the
// kind's budget; every other failure is definitive.
export const UNKNOWN_OUTCOME_DETAIL = "unknown_outcome" as const;
