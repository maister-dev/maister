import type { Db } from "../db";
import type {
  ExecutionAssignment,
  ExecutionCommand,
  ExecutionHost,
  ExecutionRuntimeObject,
} from "@/lib/db/schema";
import type {
  CreateSessionResult,
  PromptResult,
  SendPromptInput,
  SupervisorDiagnosticsStatus,
  SupervisorEnvRefPresence,
  SupervisorEvent,
  SupervisorMcpProbeRequest,
  SupervisorMcpProbeResult,
  SupervisorModelCatalog,
  SupervisorModelCatalogDraft,
  SupervisorSessionRecord,
} from "@/lib/supervisor-client";
import type { PlatformStatus } from "@/types/platform-status";
import type {
  AdoptWorkspaceResult,
  AdoptWorkspaceWire,
  CheckpointResult,
  CommandReceipt,
  CommandRetirementAck,
  CommandRetirementRequest,
  CreateSessionPayload,
  DeleteSessionOutcome,
  ExecutionHostTransport,
  HostHealth,
  InputDeliveryResult,
  InputPayload,
  ReserveRuntimeObjectPayload,
  RuntimeObjectMetadata,
  SteerPayload,
  SteerResult,
  WorkspaceRecord,
} from "../contracts";
import type { SessionBindingDisposition } from "../session-binding";
import type { PromptOwnerRegistry } from "../prompt-owners";
import type { DeliveryAttemptContext, PromptHandle } from "../deliverer";
import type {
  CommandEnvelope,
  CommandKind,
  ExecutionWorkspaceId,
  HostSessionId,
  PlacementReason,
} from "../types";
import type { SessionCreateOwner } from "../create-intent";
import type { OwnedSessionOptions } from "../owned-session-create";
import type { IssuedCommand, PromptOwnerAdmission } from "../ledger";
import type { COMMAND_POLICY } from "@/lib/execution-host/deliverer-policy";
import type { RuntimeObjectBinding } from "../runtime-object-evidence";
import type {
  WorkspacePublicationRequest,
  WorkspacePublicationSnapshot,
} from "../../../../runtime/workspace-publication";
import type { WaitHeadObservation } from "../../../../runtime/wait-head";
import type { Logger } from "pino";

export type CreateSessionOptions = {
  // The run_sessions row the create ack binds (`host_session_id`,
  // `acp_session_id`, `execution_assignment_id`). Defaults to the payload's
  // `sessionName`, else "default" (M42 single-session runs).
  sessionName?: string;
};

// ADR-166 D5 ordering for `session.input`: the command row is queued inside the
// caller's own transaction (the HITL Phase-1 claim) and delivered after it
// commits; `onAck` runs in the ack transaction together with `succeeded`.
export type PreparedInput = {
  readonly commandId: string;
  readonly payload: InputPayload;
  deliver(opts?: {
    onAck?: (tx: Db, result: InputDeliveryResult) => Promise<void>;
  }): Promise<InputDeliveryResult>;
};

// ADR-182: a steer is issued inside the caller's intent transaction (the ledger
// row is `queued` before the wire) and delivered after it commits. `onAck` and
// `onReject` each run in the transaction that writes the ledger's terminal
// state, so the steer's domain outcome can never lag its command.
export type PreparedSteer = {
  readonly commandId: string;
  readonly payload: SteerPayload;
  deliver(opts?: {
    authorize?: () => Promise<void>;
    onAck?: (tx: Db, result: SteerResult) => Promise<void>;
    onReject?: (tx: Db, error: unknown) => Promise<void>;
  }): Promise<SteerResult>;
};

// ADR-166 D3/D4: every host-bound command of a run goes through the client
// bound to the run's ACTIVE assignment. Each method is a thin wrapper over
// ONE `issue → deliver` path; kind differences live in `COMMAND_POLICY`.
/** Evaluated under the catalogue row lock inside the deletion claim; a throw
 * leaves the object untouched (S3.6 retention holds). */
export type ReserveRuntimeObjectOptions = {
  assertCommit?: (tx: Db) => Promise<void>;
  onIntent?: (tx: Db) => Promise<void>;
  /** Internal-only opt-in for Scratch upload reservations; never serialized to the wire. */
  allowScratchUploadPrefix?: boolean;
};

export type UploadRuntimeObjectOptions = {
  assertCommit?: (tx: Db) => Promise<void>;
};

export type RuntimeObjectDeleteOptions = {
  guard?: (tx: Db, object: ExecutionRuntimeObject) => Promise<void>;
};

export type UploadReader = (offset: number, length: number) => Promise<Uint8Array>;

export type SessionCommandFence = {
  assertCommit: (tx: Db) => Promise<void>;
  onIssued?: (tx: Db, commandId: string) => Promise<void>;
};

export interface BoundClient {
  readonly assignment: ExecutionAssignment;
  readonly host: ExecutionHost;
  adoptWorkspace(spec: AdoptWorkspaceWire): Promise<AdoptWorkspaceResult>;
  ensureWorkspace(opts?: { force?: boolean }): Promise<ExecutionWorkspaceId>;
  releaseWorkspace(
    executionWorkspaceId: ExecutionWorkspaceId | string,
  ): Promise<{ released: boolean }>;
  registerWaitWorkspaceHead(waitId: string): Promise<WaitHeadObservation>;
  observeWaitWorkspaceHead(waitId: string): Promise<WaitHeadObservation>;
  workspacePublication(
    request: WorkspacePublicationRequest,
  ): Promise<WorkspacePublicationSnapshot>;
  createSession(
    payload: Omit<CreateSessionPayload, "executionWorkspaceId" | "isolationIntent">,
    opts?: CreateSessionOptions,
  ): Promise<CreateSessionResult & { hostSessionId: HostSessionId }>;
  createOwnedSession(
    owner: SessionCreateOwner,
    preparePayload: () => Promise<
      Omit<CreateSessionPayload, "executionWorkspaceId" | "isolationIntent">
    >,
    options?: OwnedSessionOptions,
  ): Promise<
    CreateSessionResult & {
      hostSessionId: HostSessionId;
      sessionFallback: boolean;
    }
  >;
  // ADR-167 S2.12: every prompt carries a durable owner. There is no unowned
  // branch left — a continuation that cannot name its owner must refuse rather
  // than start a turn nothing can finish after a restart.
  prompt(
    sessionId: HostSessionId | string,
    input: SendPromptInput,
    opts: {
      admitOwner: (tx: Db) => Promise<PromptOwnerAdmission>;
      signal?: AbortSignal;
    },
  ): Promise<PromptHandle>;
  waitForPrompt(
    handle: PromptHandle,
    opts?: { signal?: AbortSignal; owners?: PromptOwnerRegistry },
  ): Promise<PromptResult>;
  waitForPromptOwnerApplication(
    handle: PromptHandle,
    opts?: { signal?: AbortSignal; owners?: PromptOwnerRegistry },
  ): Promise<PromptResult | null>;
  deliverInput(
    sessionId: HostSessionId | string,
    payload: InputPayload,
  ): Promise<InputDeliveryResult>;
  prepareInput(
    tx: Db,
    sessionId: HostSessionId | string,
    payload: InputPayload,
  ): Promise<PreparedInput>;
  reattachPermissionInput(
    tx: Db,
    commandId: string,
    sessionId: string,
    payload: {
      kind: "permission";
      action: "select";
      requestId: string;
      optionId: string;
    },
  ): Promise<PreparedInput>;
  prepareSteer(
    tx: Db,
    sessionId: HostSessionId | string,
    payload: SteerPayload,
  ): Promise<PreparedSteer>;
  // The host's session records for THIS run (any status); callers pick the
  // live one for the node they act on.
  sessionsForRun(): Promise<SupervisorSessionRecord[]>;
  cancelPrompt(
    sessionId: HostSessionId | string,
    options?: SessionCommandFence,
  ): Promise<{ cancelled: boolean }>;
  checkpoint(
    sessionId: HostSessionId | string,
    options?: SessionCommandFence,
  ): Promise<CheckpointResult>;
  prepareQuestionCheckpoint(
    tx: Db,
    sessionId: string,
    commandId: string | null,
  ): Promise<{ commandId: string; deliver: () => Promise<void> }>;
  deleteSession(
    sessionId: HostSessionId | string,
    options?: SessionCommandFence,
  ): Promise<{ outcome: DeleteSessionOutcome }>;
  reserveRuntimeObject(
    payload: ReserveRuntimeObjectPayload,
    options?: ReserveRuntimeObjectOptions,
  ): Promise<RuntimeObjectMetadata>;
  uploadRuntimeObject(
    input: {
      objectId: string;
      generation: number;
      bytes?: Uint8Array;
      sizeBytes?: number;
      readWindow?: UploadReader;
      sha256: string;
    },
    options?: UploadRuntimeObjectOptions,
  ): Promise<RuntimeObjectMetadata>;
  deleteRuntimeObject(
    input: { objectId: string; generation: number },
    opts?: RuntimeObjectDeleteOptions,
  ): Promise<void>;
}

// Host-scoped reads that carry no fence: health, the live session list, the
// per-session event stream (which feeds `commandSignals`), receipts, handles.
export interface HostAdminClient {
  health(opts?: { timeoutMs?: number }): Promise<HostHealth>;
  /**
   * Host adapter diagnostics (ADR-224, docs/system-analytics/host-diagnostics.md).
   * Pass `{ refresh: true }` only from fresh-class callers (readiness reconcile,
   * admin runner routes, launch evidence); snapshot-class callers omit it.
   */
  diagnostics(opts?: {
    timeoutMs?: number;
    refresh?: boolean;
    conversationV1?: true;
  }): Promise<SupervisorDiagnosticsStatus>;
  // ADR-179: host env-var PRESENCE by name — MCP readiness' only consumer.
  // Accepts ANY number of names; the transport dedupes, chunks by the route's
  // cap and merges the answers in request order. Never returns a value.
  checkEnvRefs(
    names: readonly string[],
    opts?: { timeoutMs?: number },
  ): Promise<SupervisorEnvRefPresence[]>;
  platformStatus(opts?: { timeoutMs?: number }): Promise<PlatformStatus>;
  resolveModelSuggestions(
    draft: SupervisorModelCatalogDraft,
    opts?: { force?: boolean },
  ): Promise<SupervisorModelCatalog>;
  probeMcp(req: SupervisorMcpProbeRequest): Promise<SupervisorMcpProbeResult>;
  listSessions(): Promise<SupervisorSessionRecord[]>;
  listSessionsForRun(runId: string): Promise<SupervisorSessionRecord[]>;
  streamSession(
    sessionId: HostSessionId | string,
    opts?: { lastEventId?: number; signal?: AbortSignal },
  ): AsyncGenerator<SupervisorEvent, void, void>;
  getCommandReceipt(commandId: string): Promise<CommandReceipt | null>;
  // D6: the host's half of retirement. Host-scoped and fenceless by design —
  // the command's own epoch travels in the request as evidence, and the host
  // re-derives eligibility from its receipt rather than trusting the caller.
  retireCommand(
    commandId: string,
    request: CommandRetirementRequest,
  ): Promise<CommandRetirementAck>;
  getWorkspace(
    executionWorkspaceId: ExecutionWorkspaceId | string,
  ): Promise<WorkspaceRecord | null>;
}

// A driver's execution seam: the client bound to ITS assignment plus the
// host-scoped admin reads (the per-session event stream).
export type ExecutionBinding = {
  client: BoundClient;
  admin: HostAdminClient;
};

export type BindRunOptions = {
  // The assignment the caller's own claim minted (or the run's
  // `execution_assignment_id` read at driver entry). Binding by id makes the
  // fence structural: a driver never adopts a NEWER epoch minted behind its
  // back — the host fences it instead.
  assignmentId?: string | null;
  reason?: PlacementReason;
  // Binds the newest assignment even when it is `released` (X-EH-20: teardown
  // kinds stay admissible there) instead of minting a new epoch.
  teardown?: boolean;
};

export type ExecutionHosts = {
  readonly transport: ExecutionHostTransport;
  forAssignment(
    assignment: ExecutionAssignment | { id: string },
  ): Promise<BoundClient>;
  // The run's ACTIVE assignment; a never-placed (pre-ADR-166) run is assigned
  // lazily (D9), a placed run without an active assignment is refused.
  forRun(runId: string, opts?: BindRunOptions): Promise<BoundClient>;
  // `forAssignment` when the caller carries the assignment id, else `forRun`,
  // paired with the admin client — the ONE composition every driver binds.
  executionFor(runId: string, opts?: BindRunOptions): Promise<ExecutionBinding>;
  // Read the active or released host inventory without minting a placement.
  inventoryForRun(runId: string): Promise<SupervisorSessionRecord[]>;
  local(): HostAdminClient;
};

export type ExecutionHostsDeps = {
  db?: Db;
  owners?: PromptOwnerRegistry;
  transport?: ExecutionHostTransport;
  logger?: Logger;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
};

export type ImmediateSend<TPayload, TResult> = (
  envelope: CommandEnvelope<TPayload>,
  delivery: DeliveryAttemptContext,
) => Promise<TResult>;

export type ImmediateOptions<TResult> = {
  targetSessionId?: string;
  assertCommit?: (tx: Db) => Promise<void>;
  onIssued?: (tx: Db, commandId: string) => Promise<void>;
  onAck?: (
    tx: Db,
    result: TResult,
  ) => Promise<void | SessionBindingDisposition>;
  onReject?: (tx: Db, error: unknown) => Promise<void>;
  deferBeforeSend?: (error: unknown) => boolean;
  resultSummary?: (result: TResult) => Record<string, unknown> | null;
};

export type BoundClientContext = {
  readonly db: Db;
  readonly host: ExecutionHost;
  readonly transport: ExecutionHostTransport;
  readonly logger: Logger;
  readonly deps: ExecutionHostsDeps;
  getCurrent(): ExecutionAssignment;
  setCurrent(next: ExecutionAssignment): void;
  getClient(): BoundClient;
  objectBinding(objectId: string, generation: number): RuntimeObjectBinding;
  issue<TPayload>(
    issueDb: Db,
    kind: Exclude<CommandKind, "session.prompt">,
    payload: TPayload,
    targetSessionId: string | null,
  ): Promise<IssuedCommand<TPayload>>;
  deliver<TPayload, TResult>(
    issued: IssuedCommand<TPayload>,
    send: ImmediateSend<TPayload, TResult>,
    opts: ImmediateOptions<TResult>,
  ): Promise<TResult>;
  immediate<TPayload, TResult>(
    kind: Exclude<CommandKind, "session.prompt">,
    payload: TPayload,
    send: ImmediateSend<TPayload, TResult>,
    opts?: ImmediateOptions<TResult>,
  ): Promise<TResult>;
  deliverRetained<TPayload, TResult>(
    input: Readonly<{
      kind: "session.delete" | "runtime_object.upload";
      original: ExecutionCommand;
      payload: TPayload;
      send: (request: CommandEnvelope<TPayload>) => Promise<TResult>;
      readResult: (result: unknown) => TResult;
      pendingReason: string;
      onAck?: ImmediateOptions<TResult>["onAck"];
    }>,
  ): Promise<TResult>;
  timeoutFor<K extends CommandKind>(
    kind: K,
  ): { timeoutMs: (typeof COMMAND_POLICY)[K]["timeoutMs"] };
  assignmentIsCurrent(): Promise<boolean>;
  sealPromptRuntimeObjects(result: PromptResult): Promise<void>;
};
