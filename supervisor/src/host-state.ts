import type { HostState, OpenHostStateOptions } from "./host-state/types";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { EXECUTION_HOST_KEY_PATTERN } from "../../runtime/execution-host-address";
import { parseIsolationRetirement } from "../../runtime/execution-isolation";
import {
  WORKSPACE_COMMAND_SCHEMA,
  WORKSPACE_RUN_OPERATION, isWorkspaceCancelTarget, isWorkspaceGenerationTarget,
  isWorkspaceTerminalPayload, workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";
import type { WorkspaceInputObject, WorkspacePrepareInput, WorkspaceTerminalPayload } from "../../runtime/workspace-prepare";
import { SupervisorError } from "./types";

import { PROJECT_RECEIPTS_SCHEMA, projectReceiptStore } from "./non-run-receipts";
import {
  OPERATIONAL_INTEGRITY_SCHEMA,
  createOperationalIntegrityStore,
  type OperationalIntegrityStore,
} from "./operational-integrity-store";
import {
  ISOLATION_MCP_FACADE_GUARDS,
  ISOLATION_MCP_FACADE_INDEX,
  ISOLATION_MCP_FACADE_SCHEMA,
  ISOLATION_MCP_FACADE_TABLE,
  ISOLATION_MCP_FACADE_TABLE_SCHEMA,
  ISOLATION_MCP_FACADE_TRIGGERS_SCHEMA,
  createIsolationMcpFacadeStore,
  type IsolationMcpFacadeReservation,
  type IsolationMcpFacadeStore,
} from "./isolation-mcp-facade-store";
import {
  ISOLATION_SCOPE_TABLE,
  ISOLATION_SCOPE_TABLE_AND_INDEXES_SCHEMA,
  ISOLATION_SCOPE_TRIGGERS_SCHEMA,
  ISOLATION_STORE_SCHEMA,
  createIsolationStore,
  workspaceIsolationKey,
  type IsolationApplication,
  type IsolationProcessScope,
  type IsolationRegistration,
  type IsolationReservation,
  type IsolationRetirement,
  type IsolationStore,
} from "./isolation-store";
import {
  PROTECTED_SESSION_HOME_ALTER_AND_TABLE_SCHEMA,
  PROTECTED_SESSION_HOME_INSERT_GUARD_TRIGGER,
  PROTECTED_SESSION_HOME_SCHEMA,
  PROTECTED_SESSION_HOME_TRIGGERS_SCHEMA,
  createProtectedSessionHomeStore,
  type ProtectedSessionHomeStore,
} from "./protected-session-home-store";
import { reuseSqliteStatements } from "./sqlite-statements";
import {
  readHostProcessContext,
  workspaceProcessSchema,
  type HostProcessContext,
} from "./session-process-context";
import { commandReceiptPayloadV2 } from "./command-event";
import { persistProtectedCreateRejection } from "./protected-create-rejection";
import {
  DEFAULT_RUNTIME_LIMITS,
  MAX_RECEIPT_BODY_BYTES,
  sqliteControlHeadroomBytes,
  runtimeLimitsFromEnv,
  validateRuntimeLimits,
  type RuntimeLimits,
} from "./runtime-limits";
import {
  admitReceipt,
  assertStoredOutboxFits,
  closeProducerWallet,
  outboxBudgetSnapshot,
  outboxPressureEpisode,
  outboxRefusesFrames,
  outboxRefusesNewWork,
  OUTBOX_BUDGET_SCHEMA,
  ACTIVE_FRAME_SCHEMA,
  FRAME_EVENT_ROWS,
  refreshOutboxBudget,
  retainedAtThreshold,
  RUNTIME_EVENT_PRESSURE_EPISODE_COLUMNS,
  markProducerEnded,
  reserveFrameCapacity,
  settleReceiptBudget,
  type ReceiptAdmission,
  spendEventCapacity,
  type EventFunding,
  type OutboxBudgetSnapshot,
} from "./outbox-budget";
import { inventoryRuntimeFiles } from "./runtime-file-inventory";
import { runtimeLimitsFromEnv, validateRuntimeLimits } from "./runtime-limits";
import { readHostProcessContext } from "./session-process-context";
import { createSqliteStorage } from "./sqlite-storage";
import { createBindingsStore } from "./host-state/bindings";
import {
  createHostStateContext,
  resolveOrMintHostKey,
  runStartupAudits,
} from "./host-state/context";
import { createFencesAndProcessesStore } from "./host-state/fences-and-processes";
import { auditRuntimeEventState, createOutboxStore } from "./host-state/outbox";
import { createReceiptsStore } from "./host-state/receipts";
import { createRuntimeFilesAndObjectsStore } from "./host-state/runtime-files-and-objects";
import { openAndMigrateHostDb } from "./host-state/schema";
import { HOST_STATE_FILE, HostRuntimeEventError } from "./host-state/types";
import { createWorkspacesStore } from "./host-state/workspaces";

export {
  EXECUTION_HOST_PROTOCOL_VERSION,
  HOST_KEY_PATTERN,
  HOST_STATE_FILE,
  HOST_STATE_SCHEMA_VERSION,
  HostKeyConflictError,
  HostRuntimeEventError,
  outboxLimitOf,
  type NewWorkRefusal,
} from "./host-runtime-errors";
import {
  createSqliteStorage,
  type SqliteStorageSnapshot,
} from "./sqlite-storage";
import {
  OUTBOX_ACK_SCHEMA,
  recordRuntimeEventAck,
  RUNTIME_EVENT_ACK_TIMESTAMP_SQL,
} from "./outbox-ack";
import {
  RUNTIME_FILE_BUDGET_SCHEMA,
  ACTIVE_FILE_PROGRESS_SCHEMA,
  reserveRuntimeFrameFiles,
  producerIsStarting,
  auditRuntimeFileBudget,
  claimRuntimeFileWriter,
  releaseRuntimeFileWriter,
  reserveProducerFileWallet,
  runtimeFileBudgetSnapshot,
  refreshRuntimeFileBudget,
  getRuntimeFile,
  reserveRuntimeFile,
  growRuntimeFile,
  recordRuntimeFileBytes,
  recordProducerFileBytes,
  sealRuntimeFile,
  releaseRuntimeFile,
  type RuntimeFileBudgetSnapshot,
  type RuntimeFileRow,
  type RuntimeFileFunding,
} from "./runtime-file-budget";
import {
  buildRuntimeEventEnvelope,
  deterministicRuntimeEventId,
  MAX_RUNTIME_EVENT_BYTES,
  ProtectedSessionCreatedPayloadSchema,
  ProtectedSessionCreateResultSchema,
  RuntimeEventWireEnvelopeSchema,
  type RuntimeEventDraft,
} from "./runtime-events";

// ADR-166 D1/D3/D6/D7: the supervisor-private execution-host state store. One
// node:sqlite file holds the durable half of the host contract — its identity,
// the per-run fence high-water, adopted-workspace handles, and command
// receipts. The web tier never reads it.

export const HOST_KEY_PATTERN = EXECUTION_HOST_KEY_PATTERN;
export const HOST_STATE_FILE = "state.sqlite";
// The compacted body of a retired receipt: disposition stays in `phase` /
// `http_status`, so the tombstone needs no payload of its own.
const RETIRED_RECEIPT_BODY = JSON.stringify({ retired: true });

export type CommandRetirementProof = {
  expectedRequestSha256: string | null;
  expectedPhase: "completed" | "rejected";
  assignmentEpoch: number;
};

export type ReceiptRetirementOutcome =
  | {
      outcome: "retired" | "already_retired";
      commandId: string;
      requestSha256: string | null;
      phase: "completed" | "rejected";
      retiredAt: string;
    }
  | {
      outcome:
        | "missing"
        | "not_terminal"
        | "identity_mismatch"
        | "terminal_event_unacked"
        | "producer_open";
    };
export const EXECUTION_HOST_PROTOCOL_VERSION = 1;
// `PRAGMA user_version` of the state file; bumped with every migration below.
export const HOST_STATE_SCHEMA_VERSION = 34;

/** Native retirement survives registry loss. Released identities share the receipt tombstone's permanent retention and cannot reactivate. */
export type SessionProcessObligation = Readonly<{
  commandId: string;
  runId: string;
  assignmentId: string;
  epoch: number;
  hostSessionId: string | null;
  processGroup: number | null;
  processOwnerToken: string | null;
  phase: "registered" | "unproven" | "released";
  /** For unproven legacy owners this is first durable observation, not a claimed spawn time. */
  registeredAt: string;
  retiredAt: string | null;
  osBootIdentity: string | null;
  pidNamespace: string | null;
  retiredOsBootIdentity: string | null;
}>;

export type RegisterSessionProcess = Readonly<{
  commandId: string;
  runId: string;
  assignmentId: string;
  epoch: number;
  hostSessionId: string;
  processGroup: number;
  processOwnerToken?: string;
  workspaceId?: string;
  isolation?: IsolationRegistration;
}>;
const MAX_HOST_EVENT_SEQUENCE = (1n << 63n) - 1n;
const HOST_EVENT_SEQUENCE_SORT_WIDTH = 20;

export const HARD_RUNTIME_EVENT_OUTBOX_BYTES =
  DEFAULT_RUNTIME_LIMITS.eventHardBytes;
export const SOFT_RUNTIME_EVENT_OUTBOX_BYTES =
  DEFAULT_RUNTIME_LIMITS.eventSoftBytes;
export const TERMINAL_RUNTIME_EVENT_RESERVE_BYTES =
  DEFAULT_RUNTIME_LIMITS.eventControlBytes;
export const MAX_RUNTIME_EVENT_OUTBOX_BYTES =
  HARD_RUNTIME_EVENT_OUTBOX_BYTES + TERMINAL_RUNTIME_EVENT_RESERVE_BYTES;
export const RUNTIME_EVENT_ACK_PRUNE_GRACE_MS =
  DEFAULT_RUNTIME_LIMITS.eventAckGraceMs;
export const RUNTIME_EVENT_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

export { HostRuntimeEventError } from "./host-runtime-errors";

export class HostKeyConflictError extends Error {
  readonly storedKeyPrefix: string;
  readonly pinnedKeyPrefix: string;

  constructor(storedKey: string, pinnedKey: string) {
    super(
      `MAISTER_EXECUTION_HOST_KEY (${keyPrefix(pinnedKey)}…) conflicts with the stored execution-host key (${keyPrefix(storedKey)}…); unset the pin, or deliberately wipe the state dir`,
    );
    this.name = "HostKeyConflictError";
    this.storedKeyPrefix = keyPrefix(storedKey);
    this.pinnedKeyPrefix = keyPrefix(pinnedKey);
  }
}

export class HostStateUnwritableError extends Error {
  readonly stateDir: string;

  constructor(stateDir: string, cause: unknown) {
    super(
      `execution-host state dir is not writable: ${stateDir} (${cause instanceof Error ? cause.message : String(cause)})`,
      { cause },
    );
    this.name = "HostStateUnwritableError";
    this.stateDir = stateDir;
  }
}

export function keyPrefix(key: string): string {
  return key.slice(0, 8);
}

export type RunFence = {
  runId: string;
  assignmentId: string;
  epoch: number;
  updatedAt: string;
};

export type ReceiptPhase = "accepted" | "completed" | "rejected";

export type CommandReceiptRow = {
  commandId: string;
  runId: string;
  kind: string;
  assignmentId: string | null;
  epoch: number;
  hostSessionId: string | null;
  requestDigest: string | null;
  // Absent/null values identify a legacy receipt; never synthesize bindings.
  requestVersion?: 1 | 2;
  requestSchema?: string | null;
  hostKey?: string | null;
  acceptedSequence?: string | null;
  terminalStreamId?: string | null;
  terminalSequence?: string | null;
  eventId: string | null;
  phase: ReceiptPhase;
  httpStatus: number;
  body: unknown;
  receivedAt: string;
  completedAt: string | null;
};

export function isUnconfirmedWorkspaceReceipt(row: CommandReceiptRow): boolean {
  const body = row.body as { workspacePhase?: string; result?: { quiescence?: string } };

  return (row.phase === "rejected" && body.workspacePhase === "indeterminate") ||
    ((row.kind === "workspace.run" || row.kind === "workspace.cancel") && row.phase === "completed" &&
      body.workspacePhase === "completed" && body.result?.quiescence === "uncertain");
}

export type SettledReceiptRow = CommandReceiptRow & {
  phase: Exclude<ReceiptPhase, "accepted">;
};

export type WorkspaceRow = {
  companyId?: string | null;
  id: string;
  runId: string;
  projectSlug: string;
  kind: string;
  path: string;
  realPath: string;
  fileRoots?: WorkspaceFileRoots;
  repoPath: string | null;
  runDir: string;
  contextMounts: unknown[] | null;
  adoptedAt: string;
  releasedAt: string | null;
};

export type WorkspaceWaitWitness = {
  waitId: string;
  workspaceId: string;
  runId: string;
  assignmentId: string;
  generation: number;
  headSha: string;
};

export type WorkspaceExecutionState = Readonly<{
  generation: number;
  inputDigest: string | null;
  preparationMode: WorkspacePrepareInput["mode"] | null;
  materializationGeneration: number;
  materializationDigest: string | null;
  operationFence: number;
  operationClaimId: string | null;
  publicationFence: number;
}>;

// This row is deliberately supervisor-private. `privatePath` is never put in
// an event, response, or manager-owned record; callers use only `id`.
export type HostRuntimeObjectRow = {
  id: string;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  hostSessionId: string | null;
  kind: string;
  logicalName: string;
  mimeType: string;
  sizeBytes: number | null;
  sha256: string | null;
  generation: number;
  retentionClass: string;
  state:
    | "pending"
    | "available"
    | "deleting"
    | "missing"
    | "deleted"
    | "expired"
    | "corrupt";
  privatePath: string;
  producerPath: string | null;
  sealedDevice: string | null;
  sealedInode: string | null;
  createdAt: string;
  sealedAt: string | null;
  expiresAt: string | null;
  deletedAt: string | null;
  lastError: Record<string, unknown> | null;
};

export type HostRuntimeEventRow = {
  streamId: string;
  sequence: string;
  eventId: string;
  envelope: Record<string, unknown>;
  encodedBytes: number;
  occurredAt: string;
  acknowledgedAt: string | null;
  createdAt: string;
};

/** Why a retained span cannot be served; never a command outcome. */
export type RuntimeEventSpanUnavailableReason =
  "replay_floor_lost" | "stream_identity_changed" | "beyond_emitted";

/** One bounded page of the retained range `(after, through]`. */
export type RuntimeEventSpanPage =
  | Readonly<{
      state: "complete" | "partial";
      nextAfter: string | null;
      events: HostRuntimeEventRow[];
    }>
  | Readonly<{
      state: "unavailable";
      reason: RuntimeEventSpanUnavailableReason;
    }>;

type WorkspaceTerminalDraft = {
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
  hostSessionId: null;
  eventType: "workspace.command.terminal";
  occurredAt: string;
  payload: WorkspaceTerminalPayload;
};

export type AppendRuntimeEventInput<
  Draft extends RuntimeEventDraft | WorkspaceTerminalDraft = RuntimeEventDraft,
> = {
  draft: Draft;
  terminal?: boolean;
  funding?: EventFunding;
};

type WorkspaceTerminalInput = AppendRuntimeEventInput<WorkspaceTerminalDraft> & {
  workspaceOutputs?: readonly AppendRuntimeEventInput[];
};
type OutboxEventInput = AppendRuntimeEventInput | WorkspaceTerminalInput;

function verifyWorkspaceOutputs(
  state: HostState,
  receipt: CommandReceiptRow,
  events: readonly AppendRuntimeEventInput[],
): void {
  const body = receipt.body as { result?: { objects?: readonly WorkspaceInputObject[] } };
  const objects = body.result?.objects ?? [];
  const remaining = new Map(objects.map(({ objectId, sha256 }) => [objectId, sha256]));
  const mismatch = () => new HostRuntimeEventError(
    "command_invariant_conflict", "Workspace sealed output differs from the terminal receipt",
  );
  if (remaining.size !== objects.length || events.length !== remaining.size) throw mismatch();
  for (const { draft } of events) {
    const { objectId } = draft.payload as { objectId?: string };
    const row = objectId && state.getRuntimeObject(objectId);
    if (!row || row.state !== "available" || remaining.get(row.id) !== row.sha256 ||
        row.runId !== receipt.runId || row.assignmentId !== receipt.assignmentId ||
        row.assignmentEpoch !== receipt.epoch || row.hostSessionId !== null ||
        draft.eventType !== "runtime_object.available" || draft.hostSessionId !== null ||
        draft.runId !== row.runId || draft.assignmentId !== row.assignmentId ||
        draft.assignmentEpoch !== row.assignmentEpoch ||
        workspaceEvidenceDigest(draft.payload) !== workspaceEvidenceDigest({
          objectId: row.id, kind: row.kind, logicalName: row.logicalName, mimeType: row.mimeType,
          sizeBytes: row.sizeBytes, sha256: row.sha256, generation: row.generation,
          retentionClass: row.retentionClass, state: row.state, sealedAt: row.sealedAt,
          expiresAt: row.expiresAt, workspaceWorkloadCommandId: receipt.commandId,
        })) throw mismatch();
    remaining.delete(row.id);
  }
}

function matchesWorkspaceTerminal(
  scope: IsolationProcessScope,
  receipt: CommandReceiptRow,
  { draft }: OutboxEventInput,
): boolean {
  const { payload } = draft;
  const body = receipt.body as {
    workspacePhase?: string; outcomeSha256?: string; result?: unknown; refusal?: unknown; condition?: unknown;
  } | null;
  if (!body || !isWorkspaceTerminalPayload(payload) || payload.outcomeSha256 !== body.outcomeSha256 ||
    (body.workspacePhase !== undefined && body.workspacePhase !== payload.phase)) return false;
  if (payload.phase === "completed") {
    if (receipt.phase !== "completed" || body.refusal !== undefined || body.condition !== undefined ||
        payload.outcomeSha256 !== workspaceEvidenceDigest({ result: body.result })) return false;
  } else if (payload.phase === "indeterminate") {
    if (receipt.phase !== "rejected" || body.workspacePhase !== "indeterminate" ||
        body.condition !== "effect_unconfirmed" || body.result !== undefined || body.refusal !== undefined ||
        payload.outcomeSha256 !== workspaceEvidenceDigest({ condition: body.condition })) return false;
  } else if (receipt.phase !== "rejected" || body.result !== undefined || body.condition !== undefined ||
      body.refusal === undefined || payload.outcomeSha256 !== workspaceEvidenceDigest({ refusal: body.refusal })) return false;
  return receipt.kind === "workspace.run" && receipt.requestDigest === scope.request_digest &&
    receipt.runId === scope.run_id && receipt.assignmentId === scope.assignment_id && receipt.epoch === scope.epoch &&
    receipt.hostKey === scope.host_key && receipt.hostSessionId === null &&
    draft.eventType === "workspace.command.terminal" && draft.hostSessionId === null &&
    draft.runId === receipt.runId && draft.assignmentId === receipt.assignmentId &&
    draft.assignmentEpoch === receipt.epoch &&
    payload.operationId === WORKSPACE_RUN_OPERATION && payload.target.kind === "workspace" &&
    payload.target.handle === scope.workspace_handle && payload.target.generation === scope.workspace_generation &&
    payload.owner.kind === "assignment" && payload.owner.hostKey === scope.host_key &&
    payload.owner.runId === scope.run_id && payload.owner.assignmentId === scope.assignment_id &&
    payload.owner.assignmentEpoch === scope.epoch &&
    payload.commandId === receipt.commandId && payload.requestSha256 === scope.request_digest;
}

function appliedEvidenceForEvent(
  scope: IsolationProcessScope,
  receipt: CommandReceiptRow,
  event: OutboxEventInput,
  expectedDigest: string,
): unknown {
  const body = receipt.body as { result?: { isolationApplied?: unknown }; outcomeSha256?: string } | null;
  const draft = event.draft;
  if (draft.runId === receipt.runId && draft.assignmentId === receipt.assignmentId &&
    draft.assignmentEpoch === receipt.epoch) {
    if (scope.owner_kind === "workspace_command") {
      if (matchesWorkspaceTerminal(scope, receipt, event) &&
        body?.result?.isolationApplied !== undefined &&
        workspaceEvidenceDigest(body.result.isolationApplied) === expectedDigest) return body.result.isolationApplied;
    } else if (scope.owner_kind === "acp_session" && draft.eventType === "session.created") {
      const result = ProtectedSessionCreateResultSchema.safeParse(receipt.body);
      const created = ProtectedSessionCreatedPayloadSchema.safeParse(draft.payload);

      if (
        result.success && created.success &&
        receipt.kind === "session.create" && receipt.httpStatus === 201 &&
        receipt.requestDigest === scope.request_digest &&
        receipt.hostKey === scope.host_key &&
        receipt.hostSessionId === null &&
        draft.hostSessionId === result.data.sessionId &&
        created.data.createdByCommandId === receipt.commandId &&
        created.data.acpSessionId === result.data.acpSessionId &&
        created.data.steeringSupported === result.data.steeringSupported &&
        workspaceEvidenceDigest(result.data.isolationApplied) === expectedDigest &&
        workspaceEvidenceDigest(created.data.isolationApplied) === expectedDigest
      )
        return result.data.isolationApplied;
    }
  }
  throw new HostRuntimeEventError("command_invariant_conflict", "The runtime event must carry the exact applied isolation evidence");
}

export type RuntimeEventOutboxStats = {
  budget: OutboxBudgetSnapshot;
  streamId: string;
  acknowledgedThrough: string | null;
  replayFloor: string | null;
  unacknowledgedCount: number;
  unacknowledgedBytes: number;
  retainedCount: number;
  retainedBytes: number;
};

export type RuntimeEventPruneMode = "grace" | "retained_pressure";

export type RuntimeEventPruneState = Readonly<{
  retainedCount: number;
  retainedBytes: number;
  // Rows no prune may touch: with every ACKed row prunable (ADR-184), these
  // are what a stalled retained-pressure pass is left with.
  unacknowledgedCount: number;
  acknowledgedThrough: string | null;
  oldestRetainedCreatedAt: string | null;
}>;

export type RuntimeEventPressureEpisode = Readonly<{
  since: string;
  unacknowledgedCountAtStart: number;
  unacknowledgedBytesAtStart: number;
  episodes: number;
}>;

export type RuntimeEventHealthSnapshot = Readonly<{
  streamId: string;
  headSequence: string | null;
  unacknowledgedCount: number;
  retainedCount: number;
  pressured: boolean;
  oldestUnacknowledgedAgeMs: number | null;
  pressure: RuntimeEventPressureEpisode | null;
  // ADR-183 amendment 2026-09-28: the host-wide limit a new create or prompt
  // would meet now, or null — what the manager's admission fence follows.
  newWorkRefusedBy: NewWorkRefusal | null;
}>;

type RuntimeEventHealthSnapshotDbRow = {
  stream_id: string;
  next_sequence: string;
  unacknowledged_count: number;
  retained_count: number;
  pressured: number;
  since_ms: number | null;
  unacknowledged_count_at_start: number | null;
  unacknowledged_bytes_at_start: number | null;
  episodes: number;
  oldest_unacknowledged_created_at: string | null;
};

export const RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL = `
SELECT
  s.stream_id,
  s.next_sequence,
  totals.unacknowledged_count,
  totals.retained_count,
  p.pressured,
  p.since_ms,
  p.unacknowledged_count_at_start,
  p.unacknowledged_bytes_at_start,
  p.episodes,
  (
    SELECT e.created_at
    FROM runtime_event_outbox e
    WHERE e.stream_id = s.stream_id
      AND e.sequence_sort_key > COALESCE(s.acknowledged_sort_key, '')
    ORDER BY e.sequence_sort_key
    LIMIT 1
  ) AS oldest_unacknowledged_created_at
FROM runtime_event_streams s
CROSS JOIN (
  SELECT
    COALESCE(SUM(unacknowledged_count), 0) AS unacknowledged_count,
    COALESCE(SUM(retained_count), 0) AS retained_count
  FROM runtime_event_budget
) totals
CROSS JOIN runtime_event_pressure p
WHERE p.id = 1
ORDER BY s.created_at
LIMIT 1`;

export type OperationalQuiescenceMode = "strict" | "idle_session";

export type OperationalQuiescenceCheck = Readonly<
  | { quiescent: true }
  | {
      quiescent: false;
      reason:
        | "workspace_missing"
        | "workspace_released"
        | "operation_claim_active"
        | "session_process_active"
        | "workspace_workload_active"
        | "session_prompt_active";
    }
>;

export type HostState = {
  readonly limits: RuntimeLimits;
  runtimeFileBudget(): RuntimeFileBudgetSnapshot;
  getRuntimeFile(fileId: string): RuntimeFileRow | null;
  claimRuntimeFileWriter(fileId: string, token: string): void;
  releaseRuntimeFileWriter(fileId: string, token: string): void;
  reserveRuntimeFile(file: RuntimeFileRow, funding: RuntimeFileFunding): void;
  growRuntimeFile(
    fileId: string,
    bytes: number,
    funding: RuntimeFileFunding,
  ): void;
  recordRuntimeFileBytes(fileId: string, writtenBytes: number): void;
  recordProducerFileBytes(fileId: string, writtenBytes: number): void;
  sealRuntimeFile(fileId: string, writtenBytes: number): void;
  releaseRuntimeFile(fileId: string): void;
  releaseRuntimeSpool(fileId: string): void;
  releaseRuntimeSpoolsByPrefix(prefix: string): number;
  runtimeStorageAvailable(): boolean;
  reportRuntimeStorageFailure(error: unknown): void;
  subscribeRuntimeStorageFailure(listener: () => void): () => void;
  runtimeStorageSnapshot(): SqliteStorageSnapshot;
  readonly hostKey: string;
  readonly bootId: string;
  readonly storeId: string;
  readonly projectOperations: ReturnType<typeof projectReceiptStore>;
  readonly operationalIntegrity: OperationalIntegrityStore;
  readonly isolation: IsolationStore;
  readonly protectedSessionHomes: ProtectedSessionHomeStore;
  readonly isolationMcpFacades: IsolationMcpFacadeStore;
  applyProjectBinding(update: ProjectBindingUpdate): ProjectBindingOutcome;
  getProjectRepository(repositoryId: string): string | undefined;
  getProjectRepositoryRevision(repositoryId: string): string | undefined;
  getActiveProjectBinding(repositoryId: string): ActiveProjectBinding | undefined;
  boundRepository(
    projectId: string,
    grant: string,
    source: string,
  ): string | undefined;
  countProjectRepositories(): number;
  applyCompanyBinding(request: CompanyBindingRequest): CompanyBindingOutcome;
  getCompanyBinding(companyId: string): HostCompanyBindingRow | undefined;
  getActiveCompanyBinding(companyId: string): HostCompanyBindingRow | undefined;
  countActiveCompanyBindings(): number;
  // Realpath of the state dir (null in memory): path checks against it must
  // compare realpaths, or a symlinked dir (macOS /tmp) slips past them.
  readonly stateDirReal: string | null;
  getFence(runId: string): RunFence | null;
  setFence(runId: string, assignmentId: string, epoch: number): void;
  registerSessionProcess(input: RegisterSessionProcess): void;
  pendingSessionProcesses(): readonly SessionProcessObligation[];
  outstandingWorkspaceWorkloads(): boolean;
  hasUnretiredIsolationScopes(): boolean;
  unretiredAcpScopesForRun(runId: string): readonly IsolationProcessScope[];
  sessionProcessesForRun(runId: string): readonly SessionProcessObligation[];
  releaseSessionProcess(commandId: string, retiredAt: string): void;
  releaseSessionProcessesFromPriorBoot(): number;
  retireIsolationScopesFromPriorOsBoot(): number;
  getReceipt(commandId: string): CommandReceiptRow | null;
  // ADR-183 D5: an accepted receipt names its admission; a settlement
  // (completed / rejected) admits nothing, so it names none.
  putReceipt(
    row: CommandReceiptRow,
    admission: ReceiptAdmission,
    isolation?: IsolationReservation,
    mcpFacade?: IsolationMcpFacadeReservation,
  ): void;
  putReceipt(row: SettledReceiptRow): void;
  updateAcceptedReceipt(row: CommandReceiptRow): void;
  // ADR-183: whether a producer wallet can still fund terminal evidence; a
  // teardown of a session whose wallet closed writes regular rows instead.
  producerWalletOpen(walletId: string): boolean;
  reserveProducerReceipt(
    row: CommandReceiptRow,
    outputBindingCount: number,
  ): void;
  closeProducerWallet(walletId: string): void;
  bindProducerSession(walletId: string, hostSessionId: string): void;
  tryReserveRuntimeFrame(
    walletId: string,
    frameBytes?: number,
    rowCount?: number,
  ): string | null;
  // ADR-183: whether the OUTBOX (unACKed pressure or no room under hard) is
  // what refuses frames, as opposed to runtime-file or physical headroom.
  runtimeEventOutboxRefusesFrames(): boolean;
  releaseRuntimeFrame(reservationId: string): void;
  subscribeRuntimeCapacity(
    listener: (snapshot: OutboxBudgetSnapshot) => void,
  ): () => void;
  // Startup may settle lost turns only after their native process obligation
  // is released. Missing in-memory sessions never prove physical retirement.
  recoverAcceptedPromptReceipts(): number;
  recoverIsolatedWorkspaceCommand(commandId: string): boolean;
  recoverReleasedSessionProcess(commandId: string): number;
  retainedReceiptCount(): number;
  retireReceipt(
    commandId: string,
    request: CommandRetirementProof,
  ): ReceiptRetirementOutcome;
  findWorkspaceByRealPath(runId: string, realPath: string): WorkspaceRow | null;
  activeWorkspacePathOwner(realPath: string): { runId: string } | null;
  listActiveRunIdsForRealPath(realPath: string): string[];
  checkOperationalWorkspaceQuiescence(
    workspaceId: string,
    mode: OperationalQuiescenceMode,
  ): OperationalQuiescenceCheck;
  getWorkspace(id: string): WorkspaceRow | null;
  getWorkspaceExecutionState(id: string): WorkspaceExecutionState | null;
  workspacePreparationBaseline(handle: string, generation: number): string | null;
  workspacePreparationProjectBindingDigest(handle: string, generation: number): string | null;
  journalWorkspaceRemoval(commandId: string, dispositionId: string, proof: string): void;
  recordWorkspaceInput(id: string, generation: number, digest: string, mode: WorkspacePrepareInput["mode"]): void;
  recordWorkspaceMaterialization(id: string, generation: number, digest: string): void;
  recordWorkspaceWorkloadProcess(
    commandId: string,
    group: number,
    physicalKey: string,
    ownerToken?: string,
    isolation?: IsolationRegistration,
  ): boolean;
  hasActiveWorkspaceWorkload(
    physicalKey: string,
    options?: Readonly<{ realPath?: string; excludeCommandId?: string }>,
  ): boolean;
  hasActiveSessionProcessForWorkspace(
    realPath: string,
    excludeCommandId?: string,
  ): boolean;
  hasActiveWorkspaceGitOperation(
    realPath: string,
    excludeCommandId?: string,
  ): boolean;
  recordWorkspacePreparationStop(commandId: string, requestDigest: string): void;
  recordWorkspaceWorkloadRetirement(commandId: string, group: number): void;
  pinCheckpointCommit(commandId: string, snapshot: string): boolean;
  claimWorkspaceGitOperation(input: Readonly<{
    commandId: string;
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    handle: string;
    generation: number;
    physicalKey: string;
    retainedFence?: number;
    disposition?: "archive" | "clean_verified" | "empty_verified" | "diagnostic_archive";
    requireExclusiveHandle?: true;
  }>): boolean;
  isWorkspaceWorkloadCancelled(input: Readonly<{
    commandId: string;
    runId: string;
    assignmentId: string;
    assignmentEpoch: number;
    handle: string;
    generation: number;
  }>): boolean;
  hasWorkspaceCancelFence(commandId: string): boolean;
  insertWorkspace(row: WorkspaceRow): void;
  releaseWorkspace(id: string, releasedAt: string): boolean;
  getWorkspaceWait(waitId: string): WorkspaceWaitWitness | null;
  insertWorkspaceWait(witness: WorkspaceWaitWitness): void;
  getRuntimeObject(id: string): HostRuntimeObjectRow | null;
  runtimeObjectsByState(
    state: HostRuntimeObjectRow["state"],
    afterId: string,
    limit: number,
  ): HostRuntimeObjectRow[];
  // Accepted upload/delete receipts name their object, so a restart can settle
  // them from the durable object row (reserve receipts carry no target).
  acceptedRuntimeObjectReceipts(
    afterCommandId: string,
    limit: number,
  ): CommandReceiptRow[];
  insertRuntimeObject(row: HostRuntimeObjectRow): void;
  sealCapturedRuntimeObject(
    row: HostRuntimeObjectRow,
    fileId: string,
    writtenBytes: number,
  ): void;
  sealRuntimeObject(
    id: string,
    patch: Pick<
      HostRuntimeObjectRow,
      "state" | "sizeBytes" | "sha256" | "sealedAt" | "deletedAt" | "lastError"
    > &
      Partial<Pick<HostRuntimeObjectRow, "sealedDevice" | "sealedInode">>,
    fileId: string,
    writtenBytes: number,
  ): HostRuntimeObjectRow;
  reserveRuntimeObject(
    row: HostRuntimeObjectRow,
    capacityBytes: number,
    funding: RuntimeFileFunding,
  ): void;
  deleteRuntimeObject(id: string): boolean;
  updateRuntimeObject(
    id: string,
    patch: Pick<
      HostRuntimeObjectRow,
      "state" | "sizeBytes" | "sha256" | "sealedAt" | "deletedAt" | "lastError"
    > &
      Partial<Pick<HostRuntimeObjectRow, "sealedDevice" | "sealedInode">>,
  ): HostRuntimeObjectRow;
  failRuntimeObject(
    id: string,
    state: "missing" | "corrupt",
  ): HostRuntimeObjectRow;
  appendRuntimeEvent(input: AppendRuntimeEventInput): HostRuntimeEventRow;
  appendRuntimeFrameEvents(
    inputs: readonly AppendRuntimeEventInput[],
  ): readonly HostRuntimeEventRow[];
  putReceiptWithRuntimeEvent(
    receipt: CommandReceiptRow,
    event: AppendRuntimeEventInput,
    admission: ReceiptAdmission,
  ): HostRuntimeEventRow;
  putReceiptWithRuntimeEvent(
    receipt: SettledReceiptRow,
    event: WorkspaceTerminalInput,
    admission?: undefined,
    isolation?: IsolationApplication,
    retirement?: IsolationRetirement,
  ): HostRuntimeEventRow;
  putReceiptWithRuntimeEvent(
    receipt: SettledReceiptRow,
    event: AppendRuntimeEventInput,
    admission?: undefined,
    isolation?: IsolationApplication,
  ): HostRuntimeEventRow;
  getRuntimeEventStreamId(): string;
  nextRuntimeEventPosition(): { streamId: string; sequence: string };
  runtimeEventsAfter(
    streamId: string,
    afterSequence: string | null,
    limit?: number,
  ): HostRuntimeEventRow[];
  pendingRuntimeEvents(streamId: string, limit?: number): HostRuntimeEventRow[];
  // Read-only: never acknowledges, prunes or creates a stream position.
  runtimeEventsInRange(
    streamId: string,
    after: string,
    through: string,
    limit?: number,
  ): RuntimeEventSpanPage;
  hasRuntimeEventsAfter(streamId: string, sequence: string): boolean;
  ackRuntimeEvents(streamId: string, throughSequence: string): string;
  runtimeEventOutboxStats(): RuntimeEventOutboxStats;
  maxReservableFrameCount(): number;
  runtimeEventHealthSnapshot(): RuntimeEventHealthSnapshot;
  // One bounded page (≤ 100 rows / 1 MiB). `grace` prunes rows ACKed before
  // `olderThan` and the replay grace; `retained_pressure` (ADR-183) prunes any
  // confirmed-ACKed row, because retained rows reached the soft budget.
  pruneAcknowledgedRuntimeEvents(
    olderThan: Date,
    options?: { mode?: RuntimeEventPruneMode },
  ): number;
  runtimeEventPruneState(): RuntimeEventPruneState;
  subscribeRuntimeEvents(
    listener: (event: HostRuntimeEventRow) => void,
  ): () => void;
  close(): void;
};

export type OpenHostStateOptions = {
  limits?: RuntimeLimits;
  stateDir?: string;
  // Tests and route-only boots: an ephemeral store with a minted key.
  inMemory?: boolean;
  pinnedKey?: string;
  logger?: Logger;
  now?: () => Date;
};

export function defaultHostStateDir(runtimeRoot: string): string {
  return path.resolve(runtimeRoot, ".maister", "execution-host");
}

export function hostStateDirFromEnv(
  runtimeRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const configured = env.MAISTER_EXECUTION_HOST_STATE_DIR;

  return configured
    ? path.resolve(configured)
    : defaultHostStateDir(runtimeRoot);
}

export function mintHostKey(): string {
  return `eh_${randomUUID().replace(/-/g, "")}`;
}

const WORKSPACES_COLUMNS = `
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  project_slug TEXT NOT NULL,
  kind TEXT NOT NULL,
  path TEXT NOT NULL,
  real_path TEXT NOT NULL,
  repo_path TEXT,
  run_dir TEXT NOT NULL,
  context_mounts TEXT,
  adopted_at TEXT NOT NULL,
  released_at TEXT`;

// One ACTIVE handle per (run, realpath). Released rows stay as history, so the
// same path can be re-adopted after a release (an ADR-141 reopen re-creates
// the worktree at the same path).
const WORKSPACES_ACTIVE_INDEX = `CREATE UNIQUE INDEX IF NOT EXISTS workspaces_active_uq
  ON workspaces (run_id, real_path) WHERE released_at IS NULL`;

// Inventory probes paths across all runs; index only the exceptional corrupt rows.
const RUNTIME_OBJECTS_CORRUPT_PATH_INDEX = `
CREATE INDEX IF NOT EXISTS runtime_objects_corrupt_path_idx
  ON runtime_objects (private_path) WHERE state = 'corrupt';
`;

// IDX-12: `sessionProcessesForRun` reads all phases (including released) for one
// run ordered by (registered_at, command_id), so the partial pending index
// cannot serve it. Shared by the fresh schema and MIGRATE_V22_TO_V23.
const SESSION_PROCESS_RUN_INDEX = `
CREATE INDEX IF NOT EXISTS session_process_run_idx
  ON session_process_obligations(run_id, registered_at, command_id);
`;

const SESSION_PROCESS_SCHEMA = `
CREATE TABLE IF NOT EXISTS session_process_obligations (
  command_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  epoch INTEGER NOT NULL CHECK (typeof(epoch)='integer' AND epoch > 0),
  host_session_id TEXT UNIQUE,
  process_group INTEGER CHECK (process_group IS NULL OR typeof(process_group)='integer' AND process_group > 0),
  process_owner_kind TEXT NOT NULL DEFAULT 'posix_pgid' CHECK (process_owner_kind IN ('posix_pgid','win32_job')),
  process_owner_token TEXT CHECK ((process_owner_kind='posix_pgid' AND process_owner_token IS NULL)
    OR (process_owner_kind='win32_job' AND typeof(process_owner_token)='text' AND length(process_owner_token)=32 AND process_owner_token NOT GLOB '*[^0-9a-f]*')),
  os_boot_identity TEXT,
  pid_namespace TEXT,
  retired_os_boot_identity TEXT,
  phase TEXT NOT NULL CHECK (phase IN ('registered','unproven','released')),
  registered_at TEXT NOT NULL CHECK (datetime(registered_at) IS NOT NULL),
  retired_at TEXT CHECK (retired_at IS NULL OR datetime(retired_at) IS NOT NULL),
  CHECK (phase='released' OR retired_os_boot_identity IS NULL),
  CHECK ((phase = 'unproven' AND process_group IS NULL AND retired_at IS NULL)
    OR (phase = 'registered' AND process_group IS NOT NULL AND process_group > 0 AND host_session_id IS NOT NULL AND retired_at IS NULL AND os_boot_identity IS NOT NULL AND pid_namespace IS NOT NULL)
    OR (phase = 'released' AND retired_at IS NOT NULL AND (
      process_group IS NOT NULL AND host_session_id IS NOT NULL
      OR os_boot_identity IS NOT NULL AND retired_os_boot_identity IS NOT NULL AND os_boot_identity<>retired_os_boot_identity)))
);
CREATE INDEX IF NOT EXISTS session_process_pending_run_idx
  ON session_process_obligations(run_id, registered_at) WHERE phase <> 'released';
CREATE UNIQUE INDEX IF NOT EXISTS session_process_active_group_uq
  ON session_process_obligations(process_group) WHERE phase = 'registered';
${SESSION_PROCESS_RUN_INDEX}
`;

const SESSION_PROCESS_COLUMNS = `command_id AS commandId, run_id AS runId,
  assignment_id AS assignmentId, epoch, host_session_id AS hostSessionId,
  process_group AS processGroup, process_owner_token AS processOwnerToken, phase, registered_at AS registeredAt, retired_at AS retiredAt,
  os_boot_identity AS osBootIdentity,pid_namespace AS pidNamespace,retired_os_boot_identity AS retiredOsBootIdentity`;

const WORKSPACE_WAIT_SCHEMA = `CREATE TABLE IF NOT EXISTS workspace_wait_witnesses (
  wait_id TEXT PRIMARY KEY,
  workspace_id TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  generation INTEGER NOT NULL CHECK (generation > 0),
  head_sha TEXT NOT NULL
);`;

const WORKSPACE_EXECUTION_SCHEMA = `
CREATE TABLE workspace_execution_state (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(id) ON DELETE CASCADE,
  generation INTEGER NOT NULL DEFAULT 1 CHECK (typeof(generation) = 'integer' AND generation > 0),
  input_digest TEXT CHECK (input_digest IS NULL OR
    (length(input_digest) = 64 AND input_digest NOT GLOB '*[^0-9a-f]*')),
  materialization_generation INTEGER NOT NULL DEFAULT 0 CHECK (typeof(materialization_generation) = 'integer' AND materialization_generation >= 0),
  materialization_digest TEXT,
  operation_fence INTEGER NOT NULL DEFAULT 0 CHECK (typeof(operation_fence) = 'integer' AND operation_fence >= 0),
  operation_claim_id TEXT,
  CHECK ((materialization_generation = 0 AND materialization_digest IS NULL)
    OR (materialization_generation > 0 AND materialization_digest IS NOT NULL
      AND length(materialization_digest) = 64 AND materialization_digest NOT GLOB '*[^0-9a-f]*')),
  CHECK (operation_claim_id IS NULL OR (operation_fence > 0 AND length(operation_claim_id) = 36))
);
INSERT INTO workspace_execution_state(workspace_id) SELECT id FROM workspaces;
CREATE TRIGGER seed_workspace_execution_state AFTER INSERT ON workspaces
  BEGIN INSERT INTO workspace_execution_state(workspace_id) VALUES (NEW.id); END;
`;

const WORKSPACE_PREPARATION_MODE_SCHEMA = `
ALTER TABLE workspace_execution_state ADD COLUMN preparation_mode TEXT CHECK (
  preparation_mode IN ('ownWorktree', 'sharedWorktree', 'readOnlyCheckout', 'directory', 'emptyDirectory'));
WITH verified AS (
  SELECT w.id, min(json_extract(r.body_json, '$.result.workspace.mode')) AS mode
  FROM command_receipts r
  JOIN workspaces w ON w.run_id = r.run_id AND w.id = json_extract(r.body_json, '$.result.workspace.handle')
  JOIN workspace_execution_state x ON x.workspace_id = w.id
  JOIN host_identity h ON h.host_key = r.host_key
  WHERE r.kind = 'workspace.prepare' AND r.phase = 'completed' AND r.retired_at IS NULL
    AND r.request_schema = 'maister.workspace.command.request.v1'
    AND json_extract(r.body_json, '$.result.workspace.generation') = x.generation
    AND json_extract(r.body_json, '$.result.inputDigest') = x.input_digest
    AND ((w.kind = 'git_worktree' AND json_extract(r.body_json, '$.result.workspace.mode') IN
      ('ownWorktree', 'sharedWorktree', 'readOnlyCheckout'))
      OR (w.kind = 'directory' AND json_extract(r.body_json, '$.result.workspace.mode') IN
      ('directory', 'emptyDirectory')))
  GROUP BY w.id HAVING count(DISTINCT json_extract(r.body_json, '$.result.workspace.mode')) = 1
)
UPDATE workspace_execution_state AS x SET preparation_mode = verified.mode
  FROM verified WHERE verified.id = x.workspace_id;
`;

const WORKSPACE_CANCEL_FENCE_SCHEMA = `
CREATE TABLE IF NOT EXISTS workspace_workload_cancel_fences (
  target_command_id TEXT PRIMARY KEY,
  cancellation_command_id TEXT NOT NULL UNIQUE REFERENCES command_receipts(command_id),
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  assignment_epoch INTEGER NOT NULL CHECK (assignment_epoch > 0),
  workspace_id TEXT NOT NULL REFERENCES workspaces(id),
  generation INTEGER NOT NULL CHECK (generation > 0)
);
`;

const WORKSPACE_PUBLICATION_FENCE_SCHEMA = `
ALTER TABLE workspace_execution_state ADD COLUMN publication_fence INTEGER NOT NULL DEFAULT 0
  CHECK (typeof(publication_fence) = 'integer' AND publication_fence >= 0);
`;

const HOST_CHANNEL_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_channel_state (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  store_id TEXT NOT NULL CHECK (length(store_id) = 36),
  instance_id TEXT,
  credential_id TEXT,
  credential_generation INTEGER,
  CHECK ((instance_id IS NULL AND credential_id IS NULL AND credential_generation IS NULL)
      OR (instance_id IS NOT NULL AND credential_id IS NOT NULL AND credential_generation IS NOT NULL
          AND credential_generation > 0))
) STRICT;
`;

const HOST_PROJECT_BINDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_project_bindings (
  repository_id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  revision INTEGER NOT NULL CHECK (revision > 0),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  source_revision TEXT,
  locator TEXT,
  ref TEXT,
  CHECK ((source_revision IS NULL AND locator IS NULL AND ref IS NULL)
      OR (source_revision IS NOT NULL AND locator IS NOT NULL AND ref IS NOT NULL))
) STRICT;
`;

const HOST_COMPANY_BINDING_SCHEMA = `
CREATE TABLE IF NOT EXISTS host_company_bindings (
  company_id TEXT PRIMARY KEY,
  revision INTEGER NOT NULL CHECK (revision > 0),
  digest TEXT NOT NULL CHECK (length(digest) = 64),
  applied_at TEXT NOT NULL,
  removed_at TEXT
) STRICT;
`;

const SCHEMA = `
${HOST_CHANNEL_SCHEMA}
${HOST_PROJECT_BINDING_SCHEMA}
${HOST_COMPANY_BINDING_SCHEMA}
${PROJECT_RECEIPTS_SCHEMA}
${OPERATIONAL_INTEGRITY_SCHEMA}
CREATE TABLE IF NOT EXISTS host_identity (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  host_key TEXT NOT NULL,
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS run_fences (
  run_id TEXT PRIMARY KEY,
  assignment_id TEXT NOT NULL,
  epoch INTEGER NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS workspaces (${WORKSPACES_COLUMNS},file_roots TEXT,company_id TEXT CHECK ((company_id IS NULL AND project_slug <> '_company') OR (company_id IS NOT NULL AND length(company_id) BETWEEN 1 AND 128 AND project_slug='_company' AND kind='directory' AND repo_path IS NULL AND context_mounts IS NULL)));
${WORKSPACES_ACTIVE_INDEX};
${WORKSPACE_WAIT_SCHEMA}
${WORKSPACE_EXECUTION_SCHEMA}
CREATE TABLE IF NOT EXISTS command_receipts (
  command_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  assignment_id TEXT,
  epoch INTEGER NOT NULL,
  host_session_id TEXT,
  request_digest TEXT,
  request_schema TEXT,
  request_version INTEGER NOT NULL DEFAULT 1 CHECK (request_version IN (1, 2)),
  host_key TEXT,
  accepted_sequence TEXT,
  terminal_stream_id TEXT,
  terminal_sequence TEXT,
  event_id TEXT,
  phase TEXT NOT NULL,
  http_status INTEGER NOT NULL,
  body_json TEXT NOT NULL,
  received_at TEXT NOT NULL,
  completed_at TEXT,
  retired_at TEXT
);
CREATE INDEX IF NOT EXISTS command_receipts_received_idx ON command_receipts (received_at);
CREATE INDEX IF NOT EXISTS command_receipts_event_idx ON command_receipts (event_id) WHERE event_id IS NOT NULL;
${WORKSPACE_PREPARATION_MODE_SCHEMA}
${WORKSPACE_CANCEL_FENCE_SCHEMA}
${WORKSPACE_PUBLICATION_FENCE_SCHEMA}
${SESSION_PROCESS_SCHEMA}
CREATE TABLE IF NOT EXISTS runtime_objects (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  assignment_epoch INTEGER NOT NULL,
  host_session_id TEXT,
  kind TEXT NOT NULL,
  logical_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER,
  sha256 TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_class TEXT NOT NULL,
  state TEXT NOT NULL,
  private_path TEXT NOT NULL,
  producer_path TEXT,
  sealed_device TEXT,
  sealed_inode TEXT,
  created_at TEXT NOT NULL,
  sealed_at TEXT,
  expires_at TEXT,
  deleted_at TEXT,
  last_error_json TEXT
);
CREATE INDEX IF NOT EXISTS runtime_objects_run_state_idx ON runtime_objects (run_id, state, created_at);
CREATE INDEX IF NOT EXISTS runtime_objects_expiry_idx ON runtime_objects (expires_at) WHERE expires_at IS NOT NULL;
${RUNTIME_OBJECTS_CORRUPT_PATH_INDEX}
CREATE TABLE IF NOT EXISTS runtime_event_streams (
  stream_id TEXT PRIMARY KEY,
  next_sequence TEXT NOT NULL,
  acknowledged_through TEXT,
  acknowledged_sort_key TEXT,
  replay_floor_sequence TEXT,
  replay_floor_sort_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS runtime_event_outbox (
  stream_id TEXT NOT NULL,
  sequence TEXT NOT NULL,
  sequence_sort_key TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  envelope_json TEXT NOT NULL,
  encoded_bytes INTEGER NOT NULL CHECK (encoded_bytes >= 0),
  budget_partition TEXT NOT NULL DEFAULT 'regular' CHECK (budget_partition IN ('regular', 'control', 'emergency')),
  occurred_at TEXT NOT NULL,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (stream_id, sequence),
  FOREIGN KEY (stream_id) REFERENCES runtime_event_streams (stream_id)
);
CREATE INDEX IF NOT EXISTS runtime_event_outbox_stream_replay_idx
  ON runtime_event_outbox (stream_id, sequence_sort_key);
CREATE INDEX IF NOT EXISTS runtime_event_outbox_stream_pending_idx
  ON runtime_event_outbox (stream_id, acknowledged_at, sequence_sort_key);
${OUTBOX_BUDGET_SCHEMA}
${RUNTIME_EVENT_PRESSURE_EPISODE_COLUMNS}
${OUTBOX_ACK_SCHEMA}
${RUNTIME_FILE_BUDGET_SCHEMA}
`;

// user_version 0 stores carry an inline UNIQUE (run_id, real_path) on
// `workspaces`, which CREATE TABLE IF NOT EXISTS cannot drop: rebuild the
// table under the partial unique index, keeping every row.
const MIGRATE_V0_TO_V1 = `
BEGIN;
CREATE TABLE workspaces_v1 (${WORKSPACES_COLUMNS});
INSERT INTO workspaces_v1
  SELECT id, run_id, project_slug, kind, path, real_path, repo_path, run_dir, context_mounts, adopted_at, released_at
  FROM workspaces;
DROP TABLE workspaces;
ALTER TABLE workspaces_v1 RENAME TO workspaces;
${WORKSPACES_ACTIVE_INDEX};
PRAGMA user_version = 1;
COMMIT;
`;

// Event sequences are decimal strings rather than SQLite INTEGER values: the
// public event envelope promises precision beyond JavaScript's safe integer
// range, while lexical sort keys retain an indexed, deterministic replay
// order through the signed 64-bit host counter limit.
const MIGRATE_V1_TO_V2 = `
BEGIN;
CREATE TABLE runtime_event_streams (
  stream_id TEXT PRIMARY KEY,
  next_sequence TEXT NOT NULL,
  acknowledged_through TEXT,
  acknowledged_sort_key TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE TABLE runtime_event_outbox (
  stream_id TEXT NOT NULL,
  sequence TEXT NOT NULL,
  sequence_sort_key TEXT NOT NULL,
  event_id TEXT NOT NULL UNIQUE,
  envelope_json TEXT NOT NULL,
  encoded_bytes INTEGER NOT NULL CHECK (encoded_bytes >= 0),
  occurred_at TEXT NOT NULL,
  acknowledged_at TEXT,
  created_at TEXT NOT NULL,
  PRIMARY KEY (stream_id, sequence),
  FOREIGN KEY (stream_id) REFERENCES runtime_event_streams (stream_id)
);
CREATE INDEX runtime_event_outbox_stream_replay_idx
  ON runtime_event_outbox (stream_id, sequence_sort_key);
CREATE INDEX runtime_event_outbox_stream_pending_idx
  ON runtime_event_outbox (stream_id, acknowledged_at, sequence_sort_key);
PRAGMA user_version = 2;
COMMIT;
`;

const MIGRATE_V2_TO_V3 = `
BEGIN;
ALTER TABLE runtime_event_streams ADD COLUMN replay_floor_sequence TEXT;
ALTER TABLE runtime_event_streams ADD COLUMN replay_floor_sort_key TEXT;
PRAGMA user_version = 3;
COMMIT;
`;

// Stage A receipt rows predate request identity and canonical event linkage.
// They remain readable as legacy rows (NULL columns); every Stage B write
// supplies both values when it atomically emits a session command event.
const MIGRATE_V3_TO_V4 = `
BEGIN;
ALTER TABLE command_receipts ADD COLUMN request_digest TEXT;
ALTER TABLE command_receipts ADD COLUMN event_id TEXT;
PRAGMA user_version = 4;
COMMIT;
`;

// The Stage B async prompt recovery boundary needs the assignment fence and
// host session that accepted the turn. Earlier Stage A rows remain readable
// with NULL provenance and continue through the bounded legacy path.
const MIGRATE_V4_TO_V5 = `
BEGIN;
ALTER TABLE command_receipts ADD COLUMN assignment_id TEXT;
ALTER TABLE command_receipts ADD COLUMN host_session_id TEXT;
PRAGMA user_version = 5;
COMMIT;
`;

const MIGRATE_V5_TO_V6 = `
BEGIN;
CREATE TABLE runtime_objects (
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  assignment_id TEXT NOT NULL,
  assignment_epoch INTEGER NOT NULL,
  host_session_id TEXT,
  kind TEXT NOT NULL,
  logical_name TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  size_bytes INTEGER,
  sha256 TEXT,
  generation INTEGER NOT NULL CHECK (generation >= 1),
  retention_class TEXT NOT NULL,
  state TEXT NOT NULL,
  private_path TEXT NOT NULL,
  created_at TEXT NOT NULL,
  sealed_at TEXT,
  expires_at TEXT,
  deleted_at TEXT,
  last_error_json TEXT
);
CREATE INDEX runtime_objects_run_state_idx ON runtime_objects (run_id, state, created_at);
CREATE INDEX runtime_objects_expiry_idx ON runtime_objects (expires_at) WHERE expires_at IS NOT NULL;
PRAGMA user_version = 6;
COMMIT;
`;

const MIGRATE_V6_TO_V7 = `
BEGIN IMMEDIATE;
ALTER TABLE runtime_event_outbox ADD COLUMN budget_partition TEXT NOT NULL DEFAULT 'regular'
  CHECK (budget_partition IN ('regular', 'control', 'emergency'));
${OUTBOX_BUDGET_SCHEMA}
UPDATE runtime_event_budget SET
  retained_count = (SELECT COUNT(*) FROM runtime_event_outbox),
  retained_bytes = (SELECT COALESCE(SUM(encoded_bytes), 0) FROM runtime_event_outbox),
  unacknowledged_count = (SELECT COUNT(*) FROM runtime_event_outbox WHERE acknowledged_at IS NULL),
  unacknowledged_bytes = (SELECT COALESCE(SUM(encoded_bytes), 0) FROM runtime_event_outbox WHERE acknowledged_at IS NULL)
WHERE partition = 'regular';
PRAGMA user_version = 7;
COMMIT;
`;

const MIGRATE_V7_TO_V8 = `
BEGIN IMMEDIATE;
${OUTBOX_ACK_SCHEMA}
PRAGMA user_version = 8;
COMMIT;
`;

const MIGRATE_V8_TO_V9 = `
BEGIN IMMEDIATE;
${RUNTIME_FILE_BUDGET_SCHEMA}
INSERT OR IGNORE INTO runtime_files (file_id, private_path, temporary_path, kind, wallet_id, capacity_bytes, written_bytes, sealed)
SELECT 'object:' || id, private_path, private_path || '.' || generation || '.partial', 'object', NULL,
  CASE WHEN state IN ('deleted', 'expired') THEN 0 WHEN state = 'pending' THEN 2 * COALESCE(size_bytes, 26214400) ELSE COALESCE(size_bytes, 26214400) END,
  CASE WHEN state IN ('available', 'deleting', 'corrupt') THEN COALESCE(size_bytes, 0) ELSE 0 END,
  CASE WHEN state = 'pending' THEN 0 ELSE 1 END FROM runtime_objects;
INSERT OR IGNORE INTO runtime_file_wallets (wallet_id, remaining_bytes)
SELECT wallet_id, 8388608 FROM runtime_event_wallets WHERE closed = 0;
PRAGMA user_version = 9;
COMMIT;
`;

const MIGRATE_V9_TO_V10 = `
BEGIN IMMEDIATE;
ALTER TABLE command_receipts ADD COLUMN request_schema TEXT;
ALTER TABLE command_receipts ADD COLUMN host_key TEXT;
ALTER TABLE command_receipts ADD COLUMN accepted_sequence TEXT;
ALTER TABLE command_receipts ADD COLUMN terminal_stream_id TEXT;
ALTER TABLE command_receipts ADD COLUMN terminal_sequence TEXT;
PRAGMA user_version = 10;
COMMIT;
`;

const MIGRATE_V10_TO_V11 = `
BEGIN IMMEDIATE;
ALTER TABLE command_receipts ADD COLUMN request_version INTEGER NOT NULL DEFAULT 1 CHECK (request_version IN (1, 2));
PRAGMA user_version = 11;
COMMIT;
`;

const MIGRATE_V11_TO_V12 = `
BEGIN IMMEDIATE;
ALTER TABLE command_receipts ADD COLUMN retired_at TEXT;
PRAGMA user_version = 12;
COMMIT;
`;

const MIGRATE_V12_TO_V13 = `
BEGIN IMMEDIATE;
ALTER TABLE runtime_objects ADD COLUMN producer_path TEXT;
ALTER TABLE runtime_objects ADD COLUMN sealed_device TEXT;
ALTER TABLE runtime_objects ADD COLUMN sealed_inode TEXT;
PRAGMA user_version = 13;
COMMIT;
`;

// Idempotent: a store reconstructed from the current schema may already carry
// the columns. The v13 bit also counted retained rows, so it is cleared and
// recomputed at open under the unACKed-only predicate (ADR-183).
function migrateV13ToV14(db: DatabaseSync): void {
  const columns = new Set(
    (
      db.prepare("PRAGMA table_info(runtime_event_pressure)").all() as Array<{
        name: string;
      }>
    ).map((column) => column.name),
  );

  db.exec("BEGIN IMMEDIATE");
  try {
    if (columns.has("since_ms")) {
      db.exec(`UPDATE runtime_event_pressure SET pressured = 0, since_ms = NULL,
        unacknowledged_count_at_start = NULL, unacknowledged_bytes_at_start = NULL`);
    } else {
      db.exec("UPDATE runtime_event_pressure SET pressured = 0");
      db.exec(RUNTIME_EVENT_PRESSURE_EPISODE_COLUMNS);
    }
    db.exec("PRAGMA user_version = 14");
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const MIGRATE_V14_TO_V15 = `
BEGIN IMMEDIATE;
${RUNTIME_OBJECTS_CORRUPT_PATH_INDEX}
PRAGMA user_version = 15;
COMMIT;
`;

/** Wallet closure and absent history cannot prove physical retirement; preserve unknown owners independently. */
function seedMissingSessionProcesses(
  db: DatabaseSync,
  context: HostProcessContext,
  observedAt: string,
): void {
  const corrupt = db
    .prepare(
      `SELECT 1 FROM runtime_event_wallets wallet
      LEFT JOIN command_receipts receipt ON receipt.command_id=wallet.wallet_id
      WHERE (wallet.closed=0 AND receipt.command_id IS NULL)
        OR receipt.command_id IS NOT NULL AND (receipt.kind<>'session.create'
          OR receipt.run_id IS NOT wallet.run_id OR receipt.assignment_id IS NOT wallet.assignment_id
          OR receipt.epoch IS NOT wallet.assignment_epoch) LIMIT 1`,
    )
    .get();

  if (corrupt)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "A legacy producer wallet has missing or conflicting create identity; preserve the store for diagnosis",
    );
  const isolationOwner = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type='table' AND name=?",
  ).get(ISOLATION_SCOPE_TABLE)
    ? "AND NOT EXISTS (SELECT 1 FROM isolation_process_scopes s WHERE s.command_id=w.wallet_id)"
    : "";
  db.prepare(
    `INSERT INTO session_process_obligations
      (command_id,run_id,assignment_id,epoch,host_session_id,process_group,phase,registered_at,retired_at,os_boot_identity,pid_namespace)
      SELECT w.wallet_id,w.run_id,w.assignment_id,w.assignment_epoch,w.host_session_id,NULL,'unproven',?,NULL,?,?
      FROM runtime_event_wallets w LEFT JOIN command_receipts r ON r.command_id=w.wallet_id
      WHERE NOT EXISTS(SELECT 1 FROM session_process_obligations p WHERE p.command_id=w.wallet_id)
        ${isolationOwner}
        AND (r.phase='rejected' AND r.http_status BETWEEN 400 AND 599 AND r.completed_at IS NOT NULL
          AND w.host_session_id IS NULL AND r.host_session_id IS NULL
          AND json_type(r.body_json,'$.details.sessionCreateQuiescence')='object'
          AND json_type(r.body_json,'$.details.sessionCreateQuiescence.version')='integer'
          AND json_extract(r.body_json,'$.details.sessionCreateQuiescence.version')=1
          AND json_extract(r.body_json,'$.details.sessionCreateQuiescence.process')='not_started'
          AND (SELECT count(*) FROM json_each(r.body_json,'$.details.sessionCreateQuiescence'))=2
          AND NOT EXISTS(SELECT 1 FROM runtime_event_outbox e
            WHERE json_extract(e.envelope_json,'$.eventType')='session.created'
              AND json_extract(e.envelope_json,'$.payload.createdByCommandId')=w.wallet_id)) IS NOT TRUE`,
  ).run(observedAt, context.osBootIdentity, context.pidNamespace);
}

function migrateV15ToV16(
  db: DatabaseSync,
  context: HostProcessContext,
  observedAt: string,
): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(SESSION_PROCESS_SCHEMA);
    seedMissingSessionProcesses(db, context, observedAt);
    db.exec("PRAGMA user_version=16");
    db.exec("COMMIT");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

const MIGRATE_V16_TO_V17 = `
BEGIN IMMEDIATE;
ALTER TABLE workspaces ADD COLUMN company_id TEXT CHECK ((company_id IS NULL AND project_slug <> '_company') OR (company_id IS NOT NULL AND length(company_id) BETWEEN 1 AND 128 AND project_slug='_company' AND kind='directory' AND repo_path IS NULL AND context_mounts IS NULL));
PRAGMA user_version = 17;
COMMIT;
`;

const MIGRATE_V22_TO_V23 = `
BEGIN IMMEDIATE;
${SESSION_PROCESS_RUN_INDEX}
PRAGMA user_version = 23;
COMMIT;
`;

function assertSupportedHostStore(
  db: DatabaseSync,
  version: number,
  strictTarget = false,
): void {
  // The isolation pilot used overlapping user_version values for unrelated
  // tables. Keep its bytes and identity intact until an explicit migration.
  const objects = db.prepare(`
    SELECT name FROM sqlite_schema WHERE type IN ('table', 'index') AND name NOT LIKE 'sqlite_%'
  `).all() as Array<{ name: string }>;
  const names = new Set(objects.map(({ name }) => name));
  if (names.size === 0 && version === 0) return;

  const required = ["host_identity", "run_fences", "command_receipts", "workspaces"];
  if (version >= 22) required.push("workspace_execution_state", "workspace_workload_cancel_fences");
  if (version >= 23) required.push("session_process_run_idx");
  if (version >= 24) required.push("host_channel_state");
  if (version >= 25) required.push("host_project_bindings");
  const receipts = ["non_run_command_receipts", "managed_project_checkouts", "managed_project_current"];
  const hasRoots = db.prepare("SELECT 1 FROM pragma_table_info('workspaces') WHERE name='file_roots'").get() !== undefined;
  if (version >= 29 || (version === 28 && (!hasRoots || receipts.some((name) => names.has(name)))))
    required.push(...receipts);
  if (version >= 29 && !hasRoots)
    throw new HostRuntimeEventError("stream_corrupt", "missing workspace root identity column");
  if (version >= 30)
    required.push(
      "operational_integrity_snapshots",
      "operational_integrity_commands",
      "operational_worktree_branches",
    );
  if (version >= 31)
    required.push("host_company_bindings");
  if (version >= 32)
    required.push(ISOLATION_SCOPE_TABLE, "isolation_active_native_scope_uq",
      "isolation_scope_recovery_idx", "isolation_scope_workspace_hold_idx");
  if (strictTarget)
    required.push("isolation_scope_active_run_idx", "isolation_scope_active_workspace_idx");
  if (version >= 33) required.push("protected_session_homes");
  const divergences = objects.filter(({ name }) =>
    name.startsWith("operation_") || name === "session_isolation_scopes" ||
    name === "workspace_root_identities",
  );
  const missing = required.filter((name) => !names.has(name));

  // The overlapping pilot and manager-local formats are also distinguishable
  // by the published workspace fence and the session-process Run index.
  const workspaceFence = version < 22 || db.prepare(
    "SELECT name FROM pragma_table_info('workspace_execution_state') WHERE name = 'publication_fence'",
  ).get() !== undefined;
  const sessionRunIndex = version < 23 || (db.prepare(
    "SELECT name FROM pragma_index_info('session_process_run_idx') ORDER BY seqno",
  ).all() as Array<{ name: string }>).map(({ name }) => name).join(",") ===
    "run_id,registered_at,command_id";

  const scopeColumns = version < 32 || db.prepare(`
    SELECT COUNT(*) AS count FROM pragma_table_info('isolation_process_scopes')
    WHERE name IN ('execution_id','command_id','operation_id','session_process_command_id',
      'host_key','store_id','capability_digest','physical_key','physical_generation','native_witness_json',
      'retirement_digest','compacted_at')
  `).get()?.count === 12;
  const scopeOwnerKeys = version < 32 || db.prepare(`
    SELECT COUNT(*) AS count FROM pragma_foreign_key_list('isolation_process_scopes')
    WHERE on_delete='RESTRICT' AND
      (("table"='command_receipts' AND "from"='command_id' AND "to"='command_id')
      OR ("table"='session_process_obligations' AND "from"='session_process_command_id' AND "to"='command_id')
      OR ("table"='non_run_command_receipts' AND "from"='operation_id' AND "to"='operation_id'))
  `).get()?.count === 3;
  const scopeGuards = version < 32 || db.prepare(`
    SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name IN (
      'isolation_scope_insert_guard','isolation_scope_update_guard','isolation_scope_delete_guard',
      'isolation_scope_command_success','isolation_scope_operation_success','isolation_scope_acp_release',
      'isolation_scope_command_retirement','isolation_scope_operation_retirement',
      'isolation_scope_command_compaction','isolation_scope_operation_compaction',
      'isolation_scope_workspace_release','isolation_scope_workspace_reuse',
      'isolation_scope_workspace_delete','isolation_scope_managed_checkout_release')
  `).get()?.count === 14;
  const unexpectedScopeTable = version < 32 && names.has(ISOLATION_SCOPE_TABLE);
  const protectedHomeGuards = version < 33
    ? !names.has("protected_session_homes") && !db.prepare(
      "SELECT 1 FROM pragma_table_info('isolation_process_scopes') WHERE name='acp_slot'",
    ).get()
    : db.prepare(`
      SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger' AND name IN (
        'protected_session_home_slot_guard',
        'protected_session_home_insert_guard','protected_session_home_update_guard',
        'protected_session_home_delete_guard','protected_session_home_create_receipt',
        'protected_session_home_checkpoint_event')
    `).get()?.count === 6 && db.prepare(
      "SELECT 1 FROM pragma_table_info('isolation_process_scopes') WHERE name='acp_slot' AND type='TEXT'",
    ).get() !== undefined && db.prepare(`
      SELECT COUNT(*) AS count FROM pragma_foreign_key_list('protected_session_homes')
      WHERE on_delete='RESTRICT' AND "to"='command_id'
        AND (("from"='command_id' AND "table"='isolation_process_scopes') OR
             ("from" IN ('origin_command_id','checkpoint_command_id') AND "table"='protected_session_homes'))
    `).get()?.count === 3;

  const facadeGuards = db.prepare(`
    SELECT COUNT(*) AS count FROM sqlite_schema WHERE type='trigger'
      AND name IN (${ISOLATION_MCP_FACADE_GUARDS.map(() => "?").join(",")})
  `).get(...ISOLATION_MCP_FACADE_GUARDS)?.count;
  const facadeSchema = version < 34
    ? facadeGuards === 0 && !names.has(ISOLATION_MCP_FACADE_TABLE) && !names.has(ISOLATION_MCP_FACADE_INDEX)
    : facadeGuards === ISOLATION_MCP_FACADE_GUARDS.length &&
      names.has(ISOLATION_MCP_FACADE_TABLE) && names.has(ISOLATION_MCP_FACADE_INDEX) &&
      db.prepare("SELECT 1 FROM pragma_table_list WHERE name=? AND strict=1").get(ISOLATION_MCP_FACADE_TABLE) !== undefined &&
      db.prepare("SELECT 1 FROM pragma_index_list(?) WHERE name=? AND partial=1").get(ISOLATION_MCP_FACADE_TABLE, ISOLATION_MCP_FACADE_INDEX) !== undefined &&
      db.prepare("SELECT 1 FROM pragma_index_info(?) WHERE seqno=0 AND name='native_scope_key'").get(ISOLATION_MCP_FACADE_INDEX) !== undefined &&
      db.prepare(`
        SELECT COUNT(*) AS count FROM pragma_table_info('isolation_mcp_facades')
        WHERE name IN ('parent_execution_id','execution_id','authority_digest','host_session_id','expires_at',
          'phase','native_scope_key','native_witness_json','worker_pid','registered_at','retirement_kind',
          'retirement_digest','retired_at','retired_os_boot_identity','compacted_at')
      `).get()?.count === 15 &&
      db.prepare(`
        SELECT 1 FROM pragma_foreign_key_list('isolation_mcp_facades')
        WHERE "table"='isolation_process_scopes' AND "from"='parent_execution_id' AND "to"='execution_id'
          AND on_delete='RESTRICT'
      `).get() !== undefined;

  const targetChecks = !strictTarget || (
    db.prepare("SELECT 1 FROM pragma_table_list WHERE name='protected_session_homes' AND strict=1").get() !== undefined &&
    db.prepare("SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_run_idx' AND partial=1").get() !== undefined &&
    db.prepare("SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_workspace_idx' AND partial=1").get() !== undefined &&
    hasCurrentSlotChecks(db) &&
    hasCoalesceHoldParentTrigger(db) &&
    hasSuccessorResumeHomeTrigger(db)
  );

  if (divergences.length || missing.length || !workspaceFence || !sessionRunIndex || !scopeColumns ||
    !scopeOwnerKeys || !scopeGuards || unexpectedScopeTable || !protectedHomeGuards || !facadeSchema || !targetChecks) {
    throw new HostRuntimeEventError("stream_corrupt", "unsupported host state schema fingerprint");
  }
}

function hasCurrentSlotChecks(db: DatabaseSync): boolean {
  const scopeSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='isolation_process_scopes'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;
  const homeSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='table' AND name='protected_session_homes'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;

  return Boolean(
    scopeSql?.includes("*[^A-Za-z0-9._:-]*") &&
      scopeSql.includes("BETWEEN 1 AND 256") &&
      homeSql?.includes("*[^A-Za-z0-9._:-]*") &&
      homeSql.includes("BETWEEN 1 AND 256"),
  );
}

function hasCoalesceHoldParentTrigger(db: DatabaseSync): boolean {
  const triggerSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='isolation_mcp_facade_hold_parent'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;

  return Boolean(triggerSql?.includes("COALESCE(hold_reason,'scope_unverified')"));
}

function hasSuccessorResumeHomeTrigger(db: DatabaseSync): boolean {
  const triggerSql = (
    db
      .prepare(
        "SELECT sql FROM sqlite_schema WHERE type='trigger' AND name='protected_session_home_insert_guard'",
      )
      .get() as { sql?: string } | undefined
  )?.sql;

  return Boolean(triggerSql?.includes("next_scope.epoch>prior_scope.epoch"));
}

function applySchema(
  db: DatabaseSync,
  userVersion: number,
  context: HostProcessContext,
  observedAt: string,
): void {
  const fresh =
    db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'host_identity'",
      )
      .get() === undefined;

  if (fresh) {
    installIsolationSchema(db, SCHEMA);
    installIsolationMcpFacadeSchema(db);
    return;
  }

  if (userVersion < 1) db.exec(MIGRATE_V0_TO_V1);
  if (userVersion < 2) db.exec(MIGRATE_V1_TO_V2);
  if (userVersion < 3) db.exec(MIGRATE_V2_TO_V3);
  if (userVersion < 4) db.exec(MIGRATE_V3_TO_V4);
  if (userVersion < 5) db.exec(MIGRATE_V4_TO_V5);
  if (userVersion < 6) db.exec(MIGRATE_V5_TO_V6);
  if (userVersion < 7) db.exec(MIGRATE_V6_TO_V7);
  if (userVersion < 8) db.exec(MIGRATE_V7_TO_V8);
  if (userVersion < 9) db.exec(MIGRATE_V8_TO_V9);
  if (userVersion < 10) db.exec(MIGRATE_V9_TO_V10);
  if (userVersion < 11) db.exec(MIGRATE_V10_TO_V11);
  if (userVersion < 12) db.exec(MIGRATE_V11_TO_V12);
  if (userVersion < 13) db.exec(MIGRATE_V12_TO_V13);
  if (userVersion < 14) migrateV13ToV14(db);
  if (userVersion < 15) db.exec(MIGRATE_V14_TO_V15);
  if (userVersion < 16) migrateV15ToV16(db, context, observedAt);
  if (userVersion < 17) db.exec(MIGRATE_V16_TO_V17);
  if (userVersion < 18)
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_WAIT_SCHEMA} PRAGMA user_version = 18; COMMIT;`,
    );
  if (userVersion < 19) {
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_EXECUTION_SCHEMA} PRAGMA user_version = 19; COMMIT;`,
    );
  }
  if (userVersion < 20) {
    db.exec(
      `BEGIN IMMEDIATE; ${WORKSPACE_PREPARATION_MODE_SCHEMA} PRAGMA user_version = 20; COMMIT;`,
    );
  }
  if (userVersion < 21)
    db.exec(`BEGIN IMMEDIATE; ${WORKSPACE_CANCEL_FENCE_SCHEMA} PRAGMA user_version = 21; COMMIT;`);
  if (userVersion < 22)
    db.exec(`BEGIN IMMEDIATE; ${WORKSPACE_PUBLICATION_FENCE_SCHEMA} PRAGMA user_version = 22; COMMIT;`);
  if (userVersion < 23) db.exec(MIGRATE_V22_TO_V23);
  if (userVersion < 24) {
    db.exec(`BEGIN IMMEDIATE; ${HOST_CHANNEL_SCHEMA} PRAGMA user_version = 24; COMMIT;`);
  }
  if (userVersion < 25) {
    db.exec(`BEGIN IMMEDIATE; ${HOST_PROJECT_BINDING_SCHEMA} PRAGMA user_version = 25; COMMIT;`);
  }
  if (userVersion < 26) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (!db.prepare("SELECT 1 FROM pragma_table_info('session_process_obligations') WHERE name='process_owner_kind'").get()) {
        db.exec(`ALTER TABLE session_process_obligations ADD COLUMN process_owner_kind TEXT NOT NULL DEFAULT 'posix_pgid'
          CHECK (process_owner_kind IN ('posix_pgid','win32_job'));
          ALTER TABLE session_process_obligations ADD COLUMN process_owner_token TEXT
          CHECK ((process_owner_kind='posix_pgid' AND process_owner_token IS NULL)
            OR (process_owner_kind='win32_job' AND typeof(process_owner_token)='text' AND length(process_owner_token)=32 AND process_owner_token NOT GLOB '*[^0-9a-f]*'));`);
      }
      db.exec("PRAGMA user_version = 27; COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  } else if (userVersion === 26) {
    // v26 allowed a NULL Windows token through SQL three-valued logic. Never invent a witness.
    const columns = `command_id,run_id,assignment_id,epoch,host_session_id,process_group,
      process_owner_kind,process_owner_token,os_boot_identity,pid_namespace,retired_os_boot_identity,
      phase,registered_at,retired_at`;
    try {
      db.exec(`BEGIN IMMEDIATE;
        ALTER TABLE session_process_obligations RENAME TO prior_process_obligations;
        DROP INDEX session_process_pending_run_idx;
        DROP INDEX session_process_active_group_uq;
        DROP INDEX session_process_run_idx;
        ${SESSION_PROCESS_SCHEMA}
        INSERT INTO session_process_obligations (${columns}) SELECT ${columns} FROM prior_process_obligations;
        DROP TABLE prior_process_obligations;
        PRAGMA user_version = 27;
        COMMIT;`);
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  // Both v28 lineages exist. Install missing receipt tables and leave old root identities unknown.
  if (userVersion < 29) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(PROJECT_RECEIPTS_SCHEMA);
      // A pre-upgrade directory may already have changed. Never backfill a
      // witness from a later observation of an untrusted filesystem path.
      if (!db.prepare("SELECT 1 FROM pragma_table_info('workspaces') WHERE name='file_roots'").get())
        db.exec("ALTER TABLE workspaces ADD COLUMN file_roots TEXT");
      db.exec("PRAGMA user_version = 29; COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  }
  if (userVersion < 30) {
    db.exec(`BEGIN IMMEDIATE; ${OPERATIONAL_INTEGRITY_SCHEMA} PRAGMA user_version = 30; COMMIT;`);
  }
  if (userVersion < 31) {
    db.exec(`BEGIN IMMEDIATE; ${HOST_COMPANY_BINDING_SCHEMA} PRAGMA user_version = 31; COMMIT;`);
  }
  if (userVersion < 33) installIsolationSchema(db, "");
  else reconcileIsolationSchema(db, userVersion);
  if (userVersion < 34) installIsolationMcpFacadeSchema(db);
  assertSupportedHostStore(db, 34, true);
}

function tableColumns(db: DatabaseSync, tableName: string): string {
  return (
    db.prepare(`SELECT name FROM pragma_table_info(?) ORDER BY cid`).all(tableName) as Array<{
      name: string;
    }>
  )
    .map(({ name }) => name)
    .join(",");
}

function reconcileIsolationSchema(db: DatabaseSync, version: number): void {
  const needsRebuild =
    db
      .prepare(
        "SELECT 1 FROM pragma_table_list WHERE name='protected_session_homes' AND strict=1",
      )
      .get() === undefined || !hasCurrentSlotChecks(db);
  const needsIndexes =
    db
      .prepare(
        "SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_run_idx' AND partial=1",
      )
      .get() === undefined ||
    db
      .prepare(
        "SELECT 1 FROM pragma_index_list('isolation_process_scopes') WHERE name='isolation_scope_active_workspace_idx' AND partial=1",
      )
      .get() === undefined;
  const needsFacadeTrigger =
    version >= 34 && !hasCoalesceHoldParentTrigger(db);
  const needsHomeResumeTrigger =
    version >= 33 && !hasSuccessorResumeHomeTrigger(db);

  if (
    !needsRebuild &&
    !needsIndexes &&
    !needsFacadeTrigger &&
    !needsHomeResumeTrigger
  )
    return;

  if (!needsRebuild) {
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec(`
        CREATE INDEX IF NOT EXISTS isolation_scope_active_run_idx
          ON isolation_process_scopes(run_id)
          WHERE phase <> 'retired' AND run_id IS NOT NULL;
        CREATE INDEX IF NOT EXISTS isolation_scope_active_workspace_idx
          ON isolation_process_scopes(workspace_handle)
          WHERE phase <> 'retired' AND workspace_handle IS NOT NULL;
      `);
      if (needsFacadeTrigger) {
        db.exec(`
          DROP TRIGGER isolation_mcp_facade_hold_parent;
          CREATE TRIGGER isolation_mcp_facade_hold_parent AFTER UPDATE OF phase ON ${ISOLATION_MCP_FACADE_TABLE}
            WHEN NEW.phase='held'
            BEGIN UPDATE isolation_process_scopes SET phase='held',hold_reason=COALESCE(hold_reason,'scope_unverified')
              WHERE execution_id=NEW.parent_execution_id AND phase<>'retired'; END;
        `);
      }
      if (needsHomeResumeTrigger) {
        db.exec(`
          DROP TRIGGER protected_session_home_insert_guard;
          ${PROTECTED_SESSION_HOME_INSERT_GUARD_TRIGGER}
        `);
      }
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    return;
  }

  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN IMMEDIATE");
    try {
      const scopeCols = tableColumns(db, "isolation_process_scopes");
      const homeCols = tableColumns(db, "protected_session_homes");
      const facadeCols =
        version >= 34 ? tableColumns(db, ISOLATION_MCP_FACADE_TABLE) : null;

      db.exec(`
        CREATE TEMP TABLE _bak_isolation_process_scopes AS SELECT ${scopeCols} FROM isolation_process_scopes;
        CREATE TEMP TABLE _bak_protected_session_homes AS SELECT ${homeCols} FROM protected_session_homes;
      `);
      if (facadeCols) {
        db.exec(
          `CREATE TEMP TABLE _bak_isolation_mcp_facades AS SELECT ${facadeCols} FROM ${ISOLATION_MCP_FACADE_TABLE};`,
        );
      }
      const triggers = db
        .prepare(
          `SELECT name FROM sqlite_schema WHERE type='trigger'
            AND (name GLOB 'isolation_scope_*' OR name GLOB 'protected_session_home_*' OR name GLOB 'isolation_mcp_facade_*')`,
        )
        .all() as Array<{ name: string }>;

      for (const { name } of triggers) {
        db.exec(`DROP TRIGGER IF EXISTS ${name}`);
      }
      if (facadeCols) {
        db.exec(`DROP TABLE ${ISOLATION_MCP_FACADE_TABLE}`);
      }
      db.exec("DROP TABLE protected_session_homes; DROP TABLE isolation_process_scopes;");
      db.exec(ISOLATION_SCOPE_TABLE_AND_INDEXES_SCHEMA);
      db.exec(PROTECTED_SESSION_HOME_ALTER_AND_TABLE_SCHEMA);
      if (facadeCols) {
        db.exec(ISOLATION_MCP_FACADE_TABLE_SCHEMA);
      }
      db.exec(`
        INSERT INTO isolation_process_scopes (${scopeCols}) SELECT ${scopeCols} FROM _bak_isolation_process_scopes;
        INSERT INTO protected_session_homes (${homeCols}) SELECT ${homeCols} FROM _bak_protected_session_homes;
        DROP TABLE _bak_protected_session_homes;
        DROP TABLE _bak_isolation_process_scopes;
      `);
      if (facadeCols) {
        db.exec(`
          INSERT INTO ${ISOLATION_MCP_FACADE_TABLE} (${facadeCols}) SELECT ${facadeCols} FROM _bak_isolation_mcp_facades;
          DROP TABLE _bak_isolation_mcp_facades;
        `);
      }
      db.exec(ISOLATION_SCOPE_TRIGGERS_SCHEMA);
      db.exec(PROTECTED_SESSION_HOME_TRIGGERS_SCHEMA);
      if (facadeCols) {
        db.exec(ISOLATION_MCP_FACADE_TRIGGERS_SCHEMA);
      }
      if (db.prepare("PRAGMA foreign_key_check").get())
        throw new HostRuntimeEventError(
          "stream_corrupt",
          "Host store contains invalid isolation owner references",
        );
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

function installIsolationSchema(db: DatabaseSync, predecessorSchema: string): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(predecessorSchema);
    db.exec(ISOLATION_STORE_SCHEMA);
    db.exec(PROTECTED_SESSION_HOME_SCHEMA);
    if (db.prepare("PRAGMA foreign_key_check").get())
      throw new HostRuntimeEventError("stream_corrupt", "Host store contains invalid isolation owner references");
    db.exec("PRAGMA user_version = 33; COMMIT;");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function installIsolationMcpFacadeSchema(db: DatabaseSync): void {
  db.exec("BEGIN IMMEDIATE");
  try {
    db.exec(ISOLATION_MCP_FACADE_SCHEMA);
    assertSupportedHostStore(db, 34, true);
    if (db.prepare("PRAGMA foreign_key_check").get())
      throw new HostRuntimeEventError("stream_corrupt", "Host store contains invalid MCP facade owner references");
    db.exec("PRAGMA user_version = 34; COMMIT;");
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export type HostCompanyBindingRow = Readonly<{
  companyId: string;
  revision: number;
  digest: string;
  appliedAt: string;
  removedAt: string | null;
}>;

type StoredCompanyBinding = {
  company_id: string;
  revision: number;
  digest: string;
  applied_at: string;
  removed_at: string | null;
};

function toCompanyBindingRow(row: StoredCompanyBinding): HostCompanyBindingRow {
  return {
    companyId: row.company_id,
    revision: row.revision,
    digest: row.digest,
    appliedAt: row.applied_at,
    removedAt: row.removed_at,
  };
}

function applyHostCompanyBinding(
  db: DatabaseSync,
  request: CompanyBindingRequest,
  nowIso: string,
): CompanyBindingOutcome {
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db.prepare(`
      SELECT company_id, revision, digest, applied_at, removed_at
      FROM host_company_bindings WHERE company_id = ?
    `).get(request.companyId) as StoredCompanyBinding | undefined;
    if (current) {
      if (current.revision > request.grantRevision) return "stale";
      if (current.revision === request.grantRevision) {
        if (current.digest !== request.bindingDigest) return "conflict";
        const currentlyActive = current.removed_at === null;
        if (!currentlyActive && request.action === "install") return "stale";
        if (currentlyActive === (request.action === "install")) return "replayed";
      }
    }
    const appliedAt =
      request.action === "remove" && current?.applied_at
        ? current.applied_at
        : nowIso;
    const removedAt = request.action === "remove" ? nowIso : null;
    db.prepare(`
      INSERT INTO host_company_bindings
        (company_id, revision, digest, applied_at, removed_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT (company_id) DO UPDATE SET
        revision = excluded.revision,
        digest = excluded.digest,
        applied_at = excluded.applied_at,
        removed_at = excluded.removed_at
    `).run(request.companyId, request.grantRevision, request.bindingDigest, appliedAt, removedAt);
    db.exec("COMMIT");
    return "applied";
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

type ActiveProjectBinding = Readonly<{
  grantRevision: string;
  sourceRevision: string;
  locator: string;
  digest: string;
}>;

export function workspaceProjectBindingDigest(
  repositoryId: string,
  binding: ActiveProjectBinding,
): string {
  return workspaceEvidenceDigest({
    version: 1,
    repositoryId,
    grantRevision: binding.grantRevision,
    sourceRevision: binding.sourceRevision,
    locator: binding.locator,
    digest: binding.digest,
  });
}

type StoredProjectBinding = {
  project_id: string;
  revision: string;
  digest: string;
  source_revision: string | null;
  locator: string | null;
  ref: string | null;
};

function applyHostProjectBinding(
  db: DatabaseSync,
  update: ProjectBindingUpdate,
): ProjectBindingOutcome {
  db.exec("BEGIN IMMEDIATE");
  try {
    const current = db.prepare(`
      SELECT project_id, CAST(revision AS TEXT) AS revision, digest, source_revision, locator, ref
      FROM host_project_bindings WHERE repository_id = ?
    `).get(update.repositoryId) as StoredProjectBinding | undefined;
    const revision = BigInt(update.revision);
    const sourceRevision = update.kind === "install" ? update.sourceRevision : null;
    const locator = update.kind === "install" ? update.locator : null;
    const ref = update.kind === "install" ? update.ref : null;
    if (current) {
      if (current.project_id !== update.projectId) return "conflict";
      const currentRevision = BigInt(current.revision);
      if (currentRevision > revision) return "stale";
      if (currentRevision === revision) {
        if (current.digest !== update.digest) return "conflict";
        if (current.locator === null && locator !== null) return "stale";
        if (current.locator === locator)
          return current.source_revision === sourceRevision && current.ref === ref
            ? "replayed"
            : "conflict";
        if (locator !== null) return "conflict";
      }
    }
    db.prepare(`
      INSERT INTO host_project_bindings
        (repository_id, project_id, revision, digest, source_revision, locator, ref)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT (repository_id) DO UPDATE SET
        revision = excluded.revision, digest = excluded.digest,
        source_revision = excluded.source_revision, locator = excluded.locator, ref = excluded.ref
    `).run(update.repositoryId, update.projectId, revision, update.digest, sourceRevision, locator, ref);
    db.exec("COMMIT");
    return "applied";
  } finally {
    if (db.isTransaction) db.exec("ROLLBACK");
  }
}

export function openHostState(opts: OpenHostStateOptions = {}): HostState {
  const limits = opts.limits
    ? validateRuntimeLimits(opts.limits)
    : runtimeLimitsFromEnv();
  const now = opts.now ?? (() => new Date());
  const processContext = readHostProcessContext();
  const log = opts.logger?.child({ component: "host-state" });
  const stateDir = opts.inMemory ? null : path.resolve(opts.stateDir ?? "");

  if (!opts.inMemory && !opts.stateDir) {
    throw new Error("openHostState requires stateDir unless inMemory is set");
  }
  const { db, stateDirReal, storeId } = openAndMigrateHostDb({
    stateDir,
    processContext,
    log,
    now,
  });

  try {
    if (stateDir) {
      mkdirSync(stateDir, { recursive: true });
      accessSync(stateDir, fsConstants.W_OK);
      stateDirReal = realpathSync(stateDir);
    }
    db = new DatabaseSync(
      stateDir ? path.join(stateDir, HOST_STATE_FILE) : ":memory:",
    );
    openedDatabase = db;
    const { user_version: userVersion } = db
      .prepare("PRAGMA user_version")
      .get() as {
      user_version: number;
    };

    if (userVersion > HOST_STATE_SCHEMA_VERSION) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "host state schema is newer than this supervisor",
      );
    }
    assertSupportedHostStore(db, userVersion);
    db.exec("PRAGMA foreign_keys = ON");
    if (db.prepare("PRAGMA foreign_keys").get()?.foreign_keys !== 1)
      throw new HostRuntimeEventError("stream_corrupt", "SQLite host store requires foreign-key enforcement");
    if (stateDir) {
      db.exec("PRAGMA journal_mode = WAL");
      // A command receipt and its durable event are a recovery boundary; NORMAL
      // risks acknowledging an ACP side effect whose outbox row is absent after
      // a power loss. Stage B chooses correctness over the local write latency.
      db.exec("PRAGMA synchronous = FULL");
    }
    db.exec("PRAGMA cache_size = -65536");
    db.exec("PRAGMA temp_store = MEMORY");
    applySchema(db, userVersion, processContext, now().toISOString());
    if (userVersion > 0 && userVersion < HOST_STATE_SCHEMA_VERSION) {
      log?.info(
        { from: userVersion, to: HOST_STATE_SCHEMA_VERSION },
        "host state schema upgraded",
      );
    }
    db.exec("BEGIN IMMEDIATE");
    try {
      db.prepare("INSERT INTO host_channel_state (id, store_id) VALUES (1, ?) ON CONFLICT (id) DO NOTHING")
        .run(randomUUID());
      const channel = db.prepare("SELECT store_id FROM host_channel_state WHERE id = 1").get() as { store_id: string };
      storeId = channel.store_id;
      seedMissingSessionProcesses(db, processContext, now().toISOString());
      db.exec("COMMIT");
    } catch (error) {
      if (db.isTransaction) db.exec("ROLLBACK");
      throw error;
    }
    db.exec(ACTIVE_FRAME_SCHEMA);
    db.exec(ACTIVE_FILE_PROGRESS_SCHEMA);
    db = reuseSqliteStatements(db, log);
  } catch (err) {
    openedDatabase?.close();
    throw new HostStateUnwritableError(stateDir ?? ":memory:", err);
  }

  const identityRow = db
    .prepare("SELECT host_key FROM host_identity WHERE id = 1")
    .get() as { host_key: string } | undefined;
  const pinned = opts.pinnedKey?.trim() || undefined;

  if (pinned && !HOST_KEY_PATTERN.test(pinned)) {
    db.close();
    throw new Error(
      "MAISTER_EXECUTION_HOST_KEY must match ^[A-Za-z0-9_-]{8,64}$",
    );
  }

  let hostKey: string;

  if (identityRow) {
    if (pinned && pinned !== identityRow.host_key) {
      db.close();
      throw new HostKeyConflictError(identityRow.host_key, pinned);
    }
    hostKey = identityRow.host_key;
  } else {
    hostKey = pinned ?? mintHostKey();
    db.prepare(
      "INSERT INTO host_identity (id, host_key, created_at) VALUES (1, ?, ?)",
    ).run(hostKey, now().toISOString());
  }

  try {
    auditRuntimeEventState(db);
    assertStoredOutboxFits(db, limits);
    auditRuntimeFileBudget(db, limits);
  } catch (error) {
    db.close();
    if (error instanceof HostRuntimeEventError) throw error;
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event outbox startup audit failed: ${
        error instanceof Error ? error.message : String(error)
      }`,
    );
  }

  runStartupAudits(db, limits, auditRuntimeEventState, auditRuntimeFileBudget);
  const storage = createSqliteStorage({
    db,
    file: stateDir ? path.join(stateDir, HOST_STATE_FILE) : null,
    limits,
    logger: log,
  });
  const bootId = randomUUID();
  const isolation = createIsolationStore({ db, storage, hostKey, storeId, bootId, now, ...processContext });
  const { reserveInTransaction: reserveMcpFacade, ...isolationMcpFacades } = createIsolationMcpFacadeStore({
    db, storage, hostKey, storeId, bootId, now, ...processContext,
  });
  const protectedSessionHomes = createProtectedSessionHomeStore({
    db, hostKey, storeId, bootId,
    write: (operation) => storage.write(operation),
  });
  // The OR'd "constrained" bit funds completions and teardown from producer
  // wallets and drains output on teardown. It is NOT the manager-facing
  // pressure (`stream.pressured`, unACKed only — ADR-183): retained rows at
  // soft, file pressure and physical headroom constrain funding too.
  const constrained = (
    budget: OutboxBudgetSnapshot,
    filePressure: boolean,
  ): boolean =>
    budget.pressured ||
    retainedAtThreshold(
      budget.regular,
      limits.eventSoftBytes,
      limits.eventSoftRows,
    ) ||
    filePressure ||
    !physicalCapacityAvailable(budget, 0);

  // An old process cannot still own a parser reservation on this single host.
  db.exec("DELETE FROM runtime_frame_file_credits");
  db.exec("DELETE FROM runtime_event_frames");
  const capacityListeners = new Set<(snapshot: OutboxBudgetSnapshot) => void>();
  // A flip can commit inside any admission transaction (or roll back with a
  // refused one), so the change is logged from the durable row after each
  // commit rather than at the write.
  let observedPressure = outboxPressureEpisode(db);
  let observedFilePressure = runtimeFileBudgetSnapshot(db).pressured;
  // Refreshes and logs the pressure state after a commit; wakes nobody.
  const observeCapacity = (): OutboxBudgetSnapshot => {
    const logical = refreshOutboxBudget(db, limits, now().getTime());
    const fileBudget = refreshRuntimeFileBudget(db, limits);

    if (observedFilePressure !== fileBudget.pressured)
      log?.info(fileBudget, "runtime-file-pressure-changed");
    observedFilePressure = fileBudget.pressured;
    const snapshot = {
      ...logical,
      pressured: constrained(logical, fileBudget.pressured),
    };
    const episode = outboxPressureEpisode(db);

    if (
      episode.pressured !== observedPressure.pressured ||
      episode.episodes !== observedPressure.episodes
    ) {
      const partitions = [logical.regular, logical.control, logical.emergency];

      log?.info(
        {
          pressured: episode.pressured,
          unacknowledgedCount: partitions.reduce(
            (sum, item) => sum + item.unacknowledgedCount,
            0,
          ),
          unacknowledgedBytes: partitions.reduce(
            (sum, item) => sum + item.unacknowledgedBytes,
            0,
          ),
          retainedCount: partitions.reduce(
            (sum, item) => sum + item.retainedCount,
            0,
          ),
          episodes: episode.episodes,
        },
        "outbox-pressure-changed",
      );
    }
    observedPressure = episode;

    return snapshot;
  };

  // The boot recompute goes through the same observer as every commit, so a
  // flip at open (lowered budgets, or a death between a commit and its
  // observe) is logged too (ADR-183 D2).
  observeCapacity();
  const notifyCapacity = (): void => {
    const snapshot = observeCapacity();

    for (const listener of capacityListeners) {
      try {
        listener(snapshot);
      } catch (error) {
        log?.warn({ err: error }, "runtime-event-capacity-listener-failed");
      }
    }
  };
  const runtimeEventListeners = new Set<(event: HostRuntimeEventRow) => void>();

  const notifyRuntimeEventListeners = (event: HostRuntimeEventRow): void => {
    for (const listener of runtimeEventListeners) {
      try {
        listener(event);
      } catch (error) {
        log?.warn(
          { eventId: event.eventId, sequence: event.sequence, err: error },
          "runtime-event-listener-failed",
        );
      }
    }
  };

  const estimatePayloadBytes = (value: unknown, depth = 0): number => {
    if (depth > 16 || value === null || value === undefined) return 8;
    if (typeof value === "string") return value.length * 2 + 2;
    if (typeof value === "number" || typeof value === "boolean") return 16;
    if (Array.isArray(value)) {
      let total = 2;

      for (let i = 0; i < value.length && i < 256; i += 1) {
        total += estimatePayloadBytes(value[i], depth + 1) + 1;
      }

      return total;
    }
    if (typeof value === "object") {
      let total = 2;
      let count = 0;

      for (const [k, v] of Object.entries(value)) {
        if (count >= 256) break;
        count += 1;
        total += k.length + 4 + estimatePayloadBytes(v, depth + 1);
      }

      return total;
    }

    return 16;
  };

  const estimateRuntimeEventBytes = (
    inputs: readonly AppendRuntimeEventInput[],
  ): number => {
    let total = 0;

    for (const item of inputs) {
      total += 512 + estimatePayloadBytes(item.draft.payload);
    }

    return total;
  };

  const appendRuntimeEvents = (
    inputs: readonly AppendRuntimeEventInput[],
  ): HostRuntimeEventRow[] =>
    storage.write(() => {
      if (inputs.length < 1 || inputs.length > 32)
        throw new HostRuntimeEventError(
          "stream_corrupt",
          "runtime event transaction must contain between 1 and 32 frame events",
        );
      if (
        inputs.some(
          (input) =>
            !input.funding ||
            (input.funding.partition === "regular" &&
              !input.funding.reservationId),
        )
      )
        assertPhysicalAdmission();
      db.exec("BEGIN IMMEDIATE");
      try {
        const events = inputs.map((input) =>
          appendRuntimeEventInTransaction(db, {
            limits,
            hostKey,
            bootId,
            now,
            input,
          }),
        );

        db.exec("COMMIT");
        notifyCapacity();
        for (const event of events) notifyRuntimeEventListeners(event);

        return events;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    }, estimateRuntimeEventBytes(inputs));

  const insertRuntimeObjectRow = (row: HostRuntimeObjectRow): void => {
    db.prepare(
      `INSERT INTO runtime_objects
       (id, run_id, assignment_id, assignment_epoch, host_session_id, kind,
        logical_name, mime_type, size_bytes, sha256, generation,
        retention_class, state, private_path, created_at, sealed_at,
        expires_at, deleted_at, last_error_json, producer_path, sealed_device, sealed_inode)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      row.id,
      row.runId,
      row.assignmentId,
      row.assignmentEpoch,
      row.hostSessionId,
      row.kind,
      row.logicalName,
      row.mimeType,
      row.sizeBytes,
      row.sha256,
      row.generation,
      row.retentionClass,
      row.state,
      row.privatePath,
      row.createdAt,
      row.sealedAt,
      row.expiresAt,
      row.deletedAt,
      row.lastError ? JSON.stringify(row.lastError) : null,
      row.producerPath,
      row.sealedDevice,
      row.sealedInode,
    );
  };

  const applyRuntimeObjectUpdate = (
    id: string,
    patch: Pick<
      HostRuntimeObjectRow,
      "state" | "sizeBytes" | "sha256" | "sealedAt" | "deletedAt" | "lastError"
    > &
      Partial<Pick<HostRuntimeObjectRow, "sealedDevice" | "sealedInode">>,
  ): HostRuntimeObjectRow => {
    const existing = db
      .prepare("SELECT * FROM runtime_objects WHERE id = ?")
      .get(id);

    if (!existing)
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime object update has no intent",
      );
    db.prepare(
      `UPDATE runtime_objects
       SET state = ?, size_bytes = ?, sha256 = ?, sealed_at = ?,
           deleted_at = ?, last_error_json = ?, sealed_device = ?, sealed_inode = ?
       WHERE id = ?`,
    ).run(
      patch.state,
      patch.sizeBytes,
      patch.sha256,
      patch.sealedAt,
      patch.deletedAt,
      patch.lastError ? JSON.stringify(patch.lastError) : null,
      patch.sealedDevice === undefined
        ? existing.sealed_device
        : patch.sealedDevice,
      patch.sealedInode === undefined
        ? existing.sealed_inode
        : patch.sealedInode,
      id,
    );
    const updated = db
      .prepare("SELECT * FROM runtime_objects WHERE id = ?")
      .get(id);

    if (!updated)
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime object vanished during update",
      );

    return toHostRuntimeObjectRow(updated);
  };

  const withRuntimeFileWrite = <T>(operation: () => T): T =>
    storage.write(() => {
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = operation();

        db.exec("COMMIT");
        notifyCapacity();

        return result;
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    });

  const admitRuntimeReceipt = (
    row: CommandReceiptRow,
    admission: ReceiptAdmission | undefined,
  ): void => {
    if (row.phase !== "accepted") return;
    if (!admission)
      throw new HostRuntimeEventError(
        "command_invariant_conflict",
        "an accepted receipt must name its admission",
      );
    if (
      row.kind.startsWith("session.") &&
      admission.kind !== "teardown" &&
      refreshRuntimeFileBudget(db, limits).pressured
    )
      throw new HostRuntimeEventError(
        "runtime_storage_pressure",
        "runtime file capacity is reserved until usage drops below the low watermark",
      );
    admitReceipt(db, limits, row, admission, now().getTime());
    if (admission.kind === "producer")
      reserveProducerFileWallet(
        db,
        limits,
        row.commandId,
        admission.outputBindingCount,
        storage.snapshot().filesystemFreeBytes,
      );
  };

  // ADR-183: one line per refused admission, whichever gate refused it.
  const logAdmissionRefusal = (
    row: CommandReceiptRow,
    admission: ReceiptAdmission | undefined,
    error: unknown,
  ): void => {
    if (
      !admission ||
      row.phase !== "accepted" ||
      !(error instanceof HostRuntimeEventError) ||
      !error.reason.startsWith("event_outbox_")
    )
      return;
    const budget = outboxBudgetSnapshot(db);
    const partitions = [budget.regular, budget.control, budget.emergency];

    log?.warn(
      {
        commandId: row.commandId,
        kind: row.kind,
        admission: admission.kind,
        reason: error.reason,
        outboxLimit: outboxLimitOf(error.reason),
        unacknowledgedCount: partitions.reduce(
          (sum, item) => sum + item.unacknowledgedCount,
          0,
        ),
        retainedCount: partitions.reduce(
          (sum, item) => sum + item.retainedCount,
          0,
        ),
      },
      "outbox-admission-refused",
    );
  };

  type LostReceipt = {
    command_id: string;
    run_id: string;
    kind: string;
    assignment_id: string;
    epoch: number;
    host_session_id: string | null;
    request_digest: string | null;
    request_schema: string | null;
    request_version: 1 | 2;
    host_key: string | null;
    accepted_sequence: string | null;
    received_at: string;
  };
  type LostWallet = {
    wallet_id: string;
    run_id: string;
    assignment_id: string;
    assignment_epoch: number;
    host_session_id: string | null;
  };
  function lostWalletFor(
    commandId: string,
    hostSessionId: string | null,
  ): LostWallet | undefined {
    return db
      .prepare(
        `SELECT wallet_id,run_id,assignment_id,assignment_epoch,host_session_id
      FROM runtime_event_wallets WHERE closed=0 AND (wallet_id=? OR host_session_id=?)`,
      )
      .get(commandId, hostSessionId) as LostWallet | undefined;
  }

  function settleLostSessionReceipt(
    row: LostReceipt,
    wallet: LostWallet | undefined,
  ): void {
    if (
      wallet &&
      ["session.prompt", "session.create"].includes(row.kind) &&
      (wallet.run_id !== row.run_id ||
        wallet.assignment_id !== row.assignment_id ||
        wallet.assignment_epoch !== row.epoch)
    ) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "accepted producer receipt does not match its durable wallet fence",
      );
    }
    const process = db
      .prepare(
        `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
      WHERE command_id=? AND run_id=? AND assignment_id=? AND epoch=? AND phase='released'`,
      )
      .get(row.command_id, row.run_id, row.assignment_id, row.epoch) as
      SessionProcessObligation | undefined;
    const previous = state.getReceipt(row.command_id)?.body as
      { details?: { sessionCreateFailure?: unknown } } | undefined;
    const protectedCreateV2 = row.kind === "session.create" && row.request_version === 2;
    const scope = protectedCreateV2 ? isolation.getCommand(row.command_id) : null;
    const quiescence = scope?.retirement_kind === "no_start" ? "not_started" :
      (process && row.kind === "session.create" ? "terminated" : null);
    const body = {
      code: "PRECONDITION",
      message: "the turn for this command id was lost in a host restart",
      details: {
        reason: "turn_lost",
        runId: row.run_id,
        ...(quiescence
          ? {
              sessionCreateQuiescence: {
                version: 1,
                process: quiescence,
              },
              ...(previous?.details?.sessionCreateFailure
                ? {
                    sessionCreateFailure: previous.details.sessionCreateFailure,
                  }
                : {}),
            }
          : {}),
      },
    };
    const receipt: SettledReceiptRow = {
      commandId: row.command_id,
      runId: row.run_id,
      kind: row.kind,
      assignmentId: row.assignment_id,
      epoch: row.epoch,
      hostSessionId: protectedCreateV2 ? row.host_session_id : row.host_session_id ?? wallet?.host_session_id ?? null,
      requestDigest: row.request_digest,
      requestSchema: row.request_schema,
      requestVersion: row.request_version,
      hostKey: row.host_key,
      acceptedSequence: row.accepted_sequence,
      eventId: null,
      phase: "rejected",
      httpStatus: 409,
      body,
      receivedAt: row.received_at,
      completedAt: now().toISOString(),
    };

    if (protectedCreateV2) {
      persistProtectedCreateRejection(state, receipt);
      return;
    }

    state.putReceiptWithRuntimeEvent(receipt, {
      terminal: true,
      ...(wallet
        ? {
            funding: {
              partition: "control" as const,
              walletId: wallet.wallet_id,
              commandId: row.command_id,
            },
          }
        : {}),
      draft: {
        runId: row.run_id,
        assignmentId: wallet?.assignment_id ?? row.assignment_id,
        assignmentEpoch: wallet?.assignment_epoch ?? row.epoch,
        hostSessionId: receipt.hostSessionId,
        eventType: "session.command",
        occurredAt: now().toISOString(),
        payload:
          row.request_version === 2
            ? commandReceiptPayloadV2(receipt, state)
            : {
                commandId: row.command_id,
                kind: row.kind,
                phase: "completed",
                status: "failed",
                error: body,
              },
      },
    });
  }

  function settleLostSessionWallet(wallet: LostWallet): void {
    if (wallet.host_session_id === null) {
      state.closeProducerWallet(wallet.wallet_id);

      return;
    }
    state.appendRuntimeEvent({
      terminal: true,
      funding: { partition: "control", walletId: wallet.wallet_id },
      draft: {
        runId: wallet.run_id,
        assignmentId: wallet.assignment_id,
        assignmentEpoch: wallet.assignment_epoch,
        hostSessionId: wallet.host_session_id,
        eventType: "session.crashed",
        occurredAt: now().toISOString(),
        payload: { exitCode: null, signal: null, reason: "host_restart" },
      },
    });
  }

  function completedWorkspacePreparation(handle: string, generation: number) {
    return db.prepare(`
      SELECT min(json_extract(r.body_json,'$.result.workspace.observedCommit')) AS baseline,
        min(json_extract(r.body_json,'$.projectBindingDigest')) AS bindingDigest
      FROM command_receipts r JOIN workspaces w ON w.run_id=r.run_id
      JOIN workspace_execution_state x ON x.workspace_id=w.id
      WHERE w.id=? AND x.generation=? AND r.kind='workspace.prepare' AND r.phase='completed'
        AND json_extract(r.body_json,'$.result.workspace.handle')=w.id
        AND json_extract(r.body_json,'$.result.workspace.generation')=x.generation
        AND json_extract(r.body_json,'$.result.workspace.mode')=x.preparation_mode
        AND json_extract(r.body_json,'$.result.inputDigest')=x.input_digest
      HAVING count(*)=1`).get(handle, generation);
  }

  const state: HostState = {
    limits,
    hostKey,
    bootId,
    storeId,
    stateDirReal,
    projectOperations: projectReceiptStore({db,storage,hostKey,storeId,stateDirReal,now,assertPhysicalAdmission,isolation}),
    isolation,
    protectedSessionHomes,
    isolationMcpFacades,
    operationalIntegrity: createOperationalIntegrityStore({
      db,
      storage,
      hostKey,
      storeId,
      stateDirReal,
      now,
      assertPhysicalAdmission: ctx.assertPhysicalAdmission,
    }),
    applyProjectBinding(update) {
      return storage.write(() => applyHostProjectBinding(db, update));
    },
    getProjectRepository(repositoryId) {
      const row = db.prepare(
        "SELECT locator FROM host_project_bindings WHERE repository_id = ? AND locator IS NOT NULL",
      ).get(repositoryId) as { locator: string } | undefined;
      return row?.locator;
    },
    boundRepository(projectId, grant, source) {
      const row = db
        .prepare(
          "SELECT locator FROM host_project_bindings WHERE project_id=? AND repository_id=? AND revision=? AND source_revision=? AND locator IS NOT NULL",
        )
        .get(projectId, projectId, BigInt(grant), source);

      return typeof row?.locator === "string" ? row.locator : undefined;
    },
    getActiveProjectBinding(repositoryId) {
      const row = db.prepare(
        "SELECT CAST(revision AS TEXT) AS revision, source_revision, locator, digest FROM host_project_bindings WHERE project_id=? AND repository_id=? AND locator IS NOT NULL",
      ).get(repositoryId, repositoryId);
      return typeof row?.revision === "string" && typeof row.source_revision === "string" &&
        typeof row.locator === "string" && typeof row.digest === "string"
        ? { grantRevision: row.revision, sourceRevision: row.source_revision, locator: row.locator, digest: row.digest }
        : undefined;
    },
    getProjectRepositoryRevision(repositoryId) {
      const row = db.prepare(
        "SELECT CAST(revision AS TEXT) AS revision FROM host_project_bindings WHERE repository_id = ? AND locator IS NOT NULL",
      ).get(repositoryId) as { revision: string } | undefined;
      return row?.revision;
    },
    countProjectRepositories() {
      const row = db.prepare(
        "SELECT count(*) AS count FROM host_project_bindings WHERE locator IS NOT NULL",
      ).get() as { count: number };
      return row.count;
    },
    applyCompanyBinding(request) {
      return storage.write(() =>
        applyHostCompanyBinding(db, request, now().toISOString()),
      );
    },
    getCompanyBinding(companyId) {
      const row = db.prepare(
        "SELECT company_id, revision, digest, applied_at, removed_at FROM host_company_bindings WHERE company_id = ?",
      ).get(companyId) as StoredCompanyBinding | undefined;
      return row ? toCompanyBindingRow(row) : undefined;
    },
    getActiveCompanyBinding(companyId) {
      const row = db.prepare(
        "SELECT company_id, revision, digest, applied_at, removed_at FROM host_company_bindings WHERE company_id = ? AND removed_at IS NULL",
      ).get(companyId) as StoredCompanyBinding | undefined;
      return row ? toCompanyBindingRow(row) : undefined;
    },
    countActiveCompanyBindings() {
      const row = db.prepare(
        "SELECT count(*) AS count FROM host_company_bindings WHERE removed_at IS NULL",
      ).get() as { count: number };
      return row.count;
    },
    runtimeFileBudget() {
      return runtimeFileBudgetSnapshot(db);
    },
    claimRuntimeFileWriter(fileId, token) {
      return withRuntimeFileWrite(() =>
        claimRuntimeFileWriter(db, fileId, bootId, token),
      );
    },
    releaseRuntimeFileWriter(fileId, token) {
      return withRuntimeFileWrite(() =>
        releaseRuntimeFileWriter(db, fileId, bootId, token),
      );
    },
    getRuntimeFile(fileId) {
      return getRuntimeFile(db, fileId);
    },
    reserveRuntimeFile(file, funding) {
      return withRuntimeFileWrite(() =>
        reserveRuntimeFile(db, limits, file, funding),
      );
    },
    growRuntimeFile(fileId, bytes, funding) {
      return withRuntimeFileWrite(() =>
        growRuntimeFile(db, limits, fileId, bytes, funding),
      );
    },
    recordRuntimeFileBytes(fileId, writtenBytes) {
      return withRuntimeFileWrite(() =>
        recordRuntimeFileBytes(db, fileId, writtenBytes),
      );
    },
    recordProducerFileBytes(fileId, writtenBytes) {
      // Progress changes no reservation; waking waiters would make every
      // already-funded capture retry every blocked producer's admission.
      return storage.writeTemporary(() =>
        recordProducerFileBytes(db, fileId, writtenBytes),
      );
    },
    sealRuntimeFile(fileId, writtenBytes) {
      return withRuntimeFileWrite(() =>
        sealRuntimeFile(db, limits, fileId, writtenBytes),
      );
    },
    releaseRuntimeFile(fileId) {
      return withRuntimeFileWrite(() => releaseRuntimeFile(db, limits, fileId));
    },
    releaseRuntimeSpool(fileId) {
      return withRuntimeFileWrite(() => {
        const file = getRuntimeFile(db, fileId);

        if (!file || file.kind !== "spool")
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "runtime response spool reservation is missing",
          );
        releaseRuntimeFile(db, limits, fileId);
        db.prepare(
          "DELETE FROM runtime_files WHERE file_id = ? AND kind = 'spool' AND capacity_bytes = 0",
        ).run(fileId);
      });
    },
    releaseRuntimeSpoolsByPrefix(prefix) {
      if (prefix.length === 0) return 0;

      return withRuntimeFileWrite(() => {
        const rows = db
          .prepare(
            "SELECT file_id FROM runtime_files WHERE kind = 'spool' AND substr(file_id, 1, ?) = ?",
          )
          .all(prefix.length, prefix) as Array<{ file_id: string }>;
        let released = 0;

        for (const row of rows) {
          releaseRuntimeFile(db, limits, row.file_id);
          db.prepare(
            "DELETE FROM runtime_files WHERE file_id = ? AND kind = 'spool' AND capacity_bytes = 0",
          ).run(row.file_id);
          released += 1;
        }

        return released;
      });
    },
    runtimeStorageAvailable: storage.available,
    reportRuntimeStorageFailure: storage.reportFailure,
    subscribeRuntimeStorageFailure: storage.subscribeFailure,
    runtimeStorageSnapshot: storage.snapshot,
    getFence(runId) {
      const row = db
        .prepare(
          "SELECT run_id, assignment_id, epoch, updated_at FROM run_fences WHERE run_id = ?",
        )
        .get(runId) as
        | {
            run_id: string;
            assignment_id: string;
            epoch: number;
            updated_at: string;
          }
        | undefined;

      return row
        ? {
            runId: row.run_id,
            assignmentId: row.assignment_id,
            epoch: Number(row.epoch),
            updatedAt: row.updated_at,
          }
        : null;
    },
    setFence(runId, assignmentId, epoch) {
      return storage.write(() => {
        db.prepare(
          `INSERT INTO run_fences (run_id, assignment_id, epoch, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT (run_id) DO UPDATE SET
           assignment_id = excluded.assignment_id,
           epoch = excluded.epoch,
           updated_at = excluded.updated_at`,
        ).run(runId, assignmentId, epoch, now().toISOString());
      });
    },
    registerSessionProcess(input) {
      return storage.write(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const admitted = db
            .prepare(
              `SELECT 1 FROM command_receipts receipt
            JOIN runtime_event_wallets wallet ON wallet.wallet_id=receipt.command_id
            JOIN run_fences fence ON fence.run_id=receipt.run_id
            WHERE receipt.command_id=? AND receipt.kind='session.create' AND receipt.phase='accepted'
              AND receipt.run_id=? AND receipt.assignment_id=? AND receipt.epoch=?
              AND wallet.run_id=receipt.run_id AND wallet.assignment_id=receipt.assignment_id
              AND wallet.assignment_epoch=receipt.epoch AND wallet.closed=0
              AND (wallet.host_session_id IS NULL OR wallet.host_session_id=?)
              AND (receipt.host_session_id IS NULL OR receipt.host_session_id=?)
              AND (receipt.host_key IS NULL OR receipt.host_key=?)
              AND fence.assignment_id=receipt.assignment_id AND fence.epoch=receipt.epoch
              AND NOT EXISTS (
                SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
                JOIN workspace_execution_state operation ON operation.workspace_id=physical.id
                WHERE owned.run_id=receipt.run_id AND operation.operation_claim_id IS NOT NULL
              )`,
            )
            .get(
              input.commandId,
              input.runId,
              input.assignmentId,
              input.epoch,
              input.hostSessionId,
              input.hostSessionId,
              hostKey,
            );

          if (
            !admitted ||
            !input.hostSessionId ||
            !Number.isSafeInteger(input.processGroup) ||
            input.processGroup <= 0 ||
            (process.platform === "win32") !== Boolean(input.processOwnerToken) ||
            (input.processOwnerToken !== undefined && !/^[a-f0-9]{32}$/u.test(input.processOwnerToken))
          )
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "Session process registration requires its current accepted create and open producer wallet",
            );
          if (!input.isolation && isolation.hasCommandHold(input.commandId))
            throw new HostRuntimeEventError("command_invariant_conflict", "Protected ACP registration requires its native isolation proof");
          const workspacePaths = (
            input.workspaceId
              ? (db
                  .prepare(
                    "SELECT DISTINCT real_path FROM workspaces WHERE id = ? AND released_at IS NULL",
                  )
                  .all(input.workspaceId) as Array<{ real_path: string }>)
              : (db
                  .prepare(
                    "SELECT DISTINCT real_path FROM workspaces WHERE run_id = ? AND released_at IS NULL",
                  )
                  .all(input.runId) as Array<{ real_path: string }>)
          ).map((row) => row.real_path);

          for (const realPath of workspacePaths) {
            const physicalKey = workspaceIsolationKey(realPath);

            if (!input.isolation) {
              if (isolation.hasWorkspaceHold(physicalKey))
                throw new SupervisorError(
                  "CONFLICT",
                  "An isolated scope still owns the workspace",
                  { details: { reason: "workspace_in_use" } },
                );
            } else {
              if (
                state.hasActiveSessionProcessForWorkspace(
                  realPath,
                  input.commandId,
                ) ||
                state.hasActiveWorkspaceWorkload(physicalKey, {
                  realPath,
                  excludeCommandId: input.commandId,
                })
              )
                throw new SupervisorError(
                  "CONFLICT",
                  "Another session or workspace workload already owns this physical workspace",
                  { details: { reason: "workspace_in_use" } },
                );
            }
          }
          const existing = db
            .prepare(
              `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations WHERE command_id=?`,
            )
            .get(input.commandId) as SessionProcessObligation | undefined;

          if (existing) {
            if (
              existing.runId !== input.runId ||
              existing.assignmentId !== input.assignmentId ||
              existing.epoch !== input.epoch ||
              existing.hostSessionId !== input.hostSessionId ||
              existing.processGroup !== input.processGroup ||
              existing.processOwnerToken !== (input.processOwnerToken ?? null) ||
              existing.osBootIdentity !== processContext.osBootIdentity ||
              existing.pidNamespace !== processContext.pidNamespace ||
              existing.phase !== "registered"
            )
              throw new HostRuntimeEventError(
                "command_invariant_conflict",
                "Session process identity cannot be replaced or reactivated",
              );
          } else {
            db.prepare(
              `INSERT INTO session_process_obligations
              (command_id,run_id,assignment_id,epoch,host_session_id,process_group,phase,registered_at,retired_at,os_boot_identity,pid_namespace,process_owner_kind,process_owner_token)
              VALUES (?,?,?,?,?,?,'registered',?,NULL,?,?,?,?)`,
            ).run(
              input.commandId,
              input.runId,
              input.assignmentId,
              input.epoch,
              input.hostSessionId,
              input.processGroup,
              now().toISOString(),
              processContext.osBootIdentity,
              processContext.pidNamespace,
              input.processOwnerToken ? "win32_job" : "posix_pgid",
              input.processOwnerToken ?? null,
            );
          }
          if (input.isolation)
            isolation.registerInTransaction(input.isolation, input.commandId);
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    outstandingWorkspaceWorkloads() {
      return Boolean(db.prepare(`
        SELECT 1 FROM command_receipts
        WHERE kind IN ('workspace.run', 'workspace.cancel') AND (
          phase = 'accepted' OR
          (phase = 'rejected' AND json_extract(body_json, '$.workspacePhase') = 'indeterminate'
            AND NOT EXISTS (
              SELECT 1 FROM isolation_process_scopes s
              WHERE s.command_id = command_receipts.command_id
                AND s.owner_kind = 'workspace_command'
                AND s.phase = 'retired'
            )) OR
          (phase = 'completed' AND json_extract(body_json, '$.result.quiescence') = 'uncertain')
        ) LIMIT 1
      `).get());
    },
    hasUnretiredIsolationScopes() {
      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM isolation_process_scopes
             WHERE store_id = ? AND host_key = ? AND phase <> 'retired'
             LIMIT 1`,
          )
          .get(storeId, hostKey) ||
          db
            .prepare(
              `SELECT 1 FROM isolation_mcp_facades f
               JOIN isolation_process_scopes p ON p.execution_id = f.parent_execution_id
               WHERE p.store_id = ? AND p.host_key = ? AND f.phase <> 'retired'
               LIMIT 1`,
            )
            .get(storeId, hostKey),
      );
    },
    unretiredAcpScopesForRun(runId) {
      return db
        .prepare(
          `SELECT * FROM isolation_process_scopes
           WHERE store_id = ? AND host_key = ? AND owner_kind = 'acp_session'
             AND run_id = ? AND phase <> 'retired'
           ORDER BY execution_id ASC`,
        )
        .all(storeId, hostKey, runId) as IsolationProcessScope[];
    },
    pendingSessionProcesses() {
      return db
        .prepare(
          `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
        WHERE phase<>'released' ORDER BY registered_at,command_id`,
        )
        .all() as SessionProcessObligation[];
    },
    sessionProcessesForRun(runId) {
      return db
        .prepare(
          `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
        WHERE run_id=? ORDER BY registered_at,command_id`,
        )
        .all(runId) as SessionProcessObligation[];
    },
    releaseSessionProcess(commandId, retiredAt) {
      return storage.write(() => {
        if (isolation.hasCommandHold(commandId))
          throw new HostRuntimeEventError("command_invariant_conflict", "Protected ACP retirement requires its native isolation proof");
        const existing = db
          .prepare(
            `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations WHERE command_id=?`,
          )
          .get(commandId) as SessionProcessObligation | undefined;

        if (
          !existing ||
          existing.processGroup === null ||
          !Number.isFinite(Date.parse(retiredAt))
        )
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "Session process retirement requires its known registered group and explicit retirement time",
          );
        if (existing.phase === "released") return;
        if (
          existing.osBootIdentity !== processContext.osBootIdentity ||
          existing.pidNamespace !== processContext.pidNamespace
        )
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "A different OS boot or PID namespace cannot retire a stored numeric process group",
          );
        db.prepare(
          `UPDATE session_process_obligations SET phase='released',retired_at=?
          WHERE command_id=? AND phase='registered'`,
        ).run(retiredAt, commandId);
      });
    },
    releaseSessionProcessesFromPriorBoot() {
      const current = readHostProcessContext();

      return storage.write(() =>
        Number(
          db
            .prepare(
              `UPDATE session_process_obligations
        SET phase='released',retired_at=?,retired_os_boot_identity=?
        WHERE phase<>'released' AND os_boot_identity IS NOT NULL AND os_boot_identity<>?
          AND NOT EXISTS (SELECT 1 FROM isolation_process_scopes s
            WHERE s.command_id=session_process_obligations.command_id AND s.phase<>'retired')`,
            )
            .run(
              now().toISOString(),
              current.osBootIdentity,
              current.osBootIdentity,
            ).changes,
        ),
      );
    },
    retireIsolationScopesFromPriorOsBoot() {
      const observedOsBootIdentity = processContext.osBootIdentity;
      let retired = 0;

      // 1. Retire companion MCP facades from prior OS boots FIRST so the
      //    parent-update trigger permits retiring their owning ACP scopes.
      const priorFacades = db
        .prepare(
          `SELECT f.parent_execution_id, f.execution_id, f.authority_digest
           FROM isolation_mcp_facades f
           JOIN isolation_process_scopes p ON p.execution_id = f.parent_execution_id
           WHERE p.store_id = ?
             AND p.host_key = ?
             AND p.os_boot_identity <> ?
             AND f.phase <> 'retired'
           ORDER BY f.parent_execution_id ASC`,
        )
        .all(storeId, hostKey, observedOsBootIdentity) as Array<{
        parent_execution_id: string;
        execution_id: string;
        authority_digest: string;
      }>;

      for (const facade of priorFacades) {
        isolationMcpFacades.retire({
          parentExecutionId: facade.parent_execution_id,
          executionId: facade.execution_id,
          authorityDigest: facade.authority_digest,
          kind: "os_boot_changed",
          observedOsBootIdentity,
          retirementDigest: workspaceEvidenceDigest({
            protocol: "isolation-mcp-facade-os-boot-changed.v1",
            parentExecutionId: facade.parent_execution_id,
            executionId: facade.execution_id,
            authorityDigest: facade.authority_digest,
            observedOsBootIdentity,
          }),
        });
        retired += 1;
      }

      // 2. Retire ALL non-retired isolation scopes (pending, registered,
      //    applied, retiring, held) across every owner_kind from prior OS boots.
      //    For acp_session scopes, isolation.retire() atomically releases the
      //    linked session_process_obligations row as well.
      const priorScopes = db
        .prepare(
          `SELECT execution_id, owner_kind, capability_digest, policy_digest, request_digest
           FROM isolation_process_scopes
           WHERE store_id = ?
             AND host_key = ?
             AND os_boot_identity <> ?
             AND phase <> 'retired'
           ORDER BY execution_id ASC`,
        )
        .all(storeId, hostKey, observedOsBootIdentity) as Array<{
        execution_id: string;
        owner_kind: string;
        capability_digest: string;
        policy_digest: string;
        request_digest: string;
      }>;

      for (const scope of priorScopes) {
        isolation.retire({
          executionId: scope.execution_id,
          capabilityDigest: scope.capability_digest,
          policyDigest: scope.policy_digest,
          requestDigest: scope.request_digest,
          kind: "os_boot_changed",
          observedOsBootIdentity,
          retirementDigest: workspaceEvidenceDigest({
            protocol: "isolation-scope-os-boot-changed.v1",
            ownerKind: scope.owner_kind,
            executionId: scope.execution_id,
            capabilityDigest: scope.capability_digest,
            policyDigest: scope.policy_digest,
            requestDigest: scope.request_digest,
            observedOsBootIdentity,
          }),
        });
        retired += 1;
      }

      return retired;
    },
    getReceipt(commandId) {
      const row = db
        .prepare(
          `SELECT ${RECEIPT_COLUMNS} FROM command_receipts WHERE command_id = ?`,
        )
        .get(commandId) as CommandReceiptDbRow | undefined;

      return row ? toCommandReceiptRow(row) : null;
    },
    acceptedRuntimeObjectReceipts(afterCommandId, limit) {
      return (
        db
          .prepare(
            `SELECT ${RECEIPT_COLUMNS} FROM command_receipts
             WHERE phase = 'accepted' AND host_session_id IS NOT NULL
               AND kind IN ('runtime_object.upload', 'runtime_object.delete')
               AND command_id > ? ORDER BY command_id LIMIT ?`,
          )
          .all(afterCommandId, limit) as CommandReceiptDbRow[]
      ).map(toCommandReceiptRow);
    },
    putReceipt(
      row: CommandReceiptRow,
      admission?: ReceiptAdmission,
      protectedReservation?: IsolationReservation,
      mcpFacade?: IsolationMcpFacadeReservation,
    ) {
      const priorAccepted =
        row.phase === "accepted" &&
        !protectedReservation &&
        !mcpFacade &&
        state.getReceipt(row.commandId)?.phase === "accepted";
      if (priorAccepted) {
        state.updateAcceptedReceipt(row);
        return;
      }
      return storage.write(() => {
        try {
          if (row.phase === "accepted" && admission?.kind !== "teardown")
            assertPhysicalAdmission();
          db.exec("BEGIN IMMEDIATE");
          if (
            row.kind === "session.create" && hasIsolationApplication(row.body) &&
            (row.phase !== "completed" || !isolation.getCommand(row.commandId))
          )
            throw new HostRuntimeEventError("command_invariant_conflict", "Session receipt cannot carry unpaired isolation evidence");
          if (
            row.kind === "session.create" &&
            row.requestVersion === 2 &&
            row.phase === "rejected" &&
            isolation.getCommand(row.commandId)?.owner_kind === "acp_session"
          )
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "Protected v2 create rejection requires its canonical event",
            );
          admitRuntimeReceipt(row, admission);
          if (row.phase === "accepted") {
            const existingRow = db
              .prepare(`SELECT phase FROM command_receipts WHERE command_id = ?`)
              .get(row.commandId) as { phase: string } | undefined;
            if (existingRow && existingRow.phase !== "accepted") {
              throw new HostRuntimeEventError(
                "command_invariant_conflict",
                "Cannot overwrite a terminal receipt with an accepted receipt",
              );
            }
            if (
              !existingRow &&
              row.kind === "workspace.run" &&
              db
                .prepare(
                  `SELECT 1 FROM workspace_workload_cancel_fences WHERE target_command_id = ?`,
                )
                .get(row.commandId)
            ) {
              throw new SupervisorError(
                "CONFLICT",
                "The retained cancellation forbids admitting this workload",
                { details: { reason: "workspace_workload_cancelled" } },
              );
            }
            if (
              !existingRow &&
              row.kind === "workspace.run" &&
              !protectedReservation
            ) {
              const target = (
                row.body as { workspaceTarget?: { handle?: unknown } }
              )?.workspaceTarget;
              if (typeof target?.handle === "string") {
                const ws = db
                  .prepare(
                    "SELECT real_path FROM workspaces WHERE id = ? AND released_at IS NULL",
                  )
                  .get(target.handle) as { real_path: string } | undefined;
                if (
                  ws &&
                  isolation.hasWorkspaceHold(
                    workspaceIsolationKey(ws.real_path),
                  )
                ) {
                  throw new SupervisorError(
                    "CONFLICT",
                    "An isolated scope still owns the workspace",
                    { details: { reason: "workspace_in_use" } },
                  );
                }
              }
            }
            if (
              !existingRow &&
              row.kind === "session.create" &&
              !protectedReservation
            ) {
              const workspaceId = (
                row.body as { _executionWorkspaceId?: unknown }
              )?._executionWorkspaceId;
              const wsRows = (
                typeof workspaceId === "string"
                  ? (db
                      .prepare(
                        "SELECT DISTINCT real_path FROM workspaces WHERE id = ? AND released_at IS NULL",
                      )
                      .all(workspaceId) as Array<{ real_path: string }>)
                  : (db
                      .prepare(
                        "SELECT DISTINCT real_path FROM workspaces WHERE run_id = ? AND released_at IS NULL",
                      )
                      .all(row.runId) as Array<{ real_path: string }>)
              ).map((entry) => entry.real_path);

              for (const realPath of wsRows) {
                if (
                  isolation.hasWorkspaceHold(workspaceIsolationKey(realPath))
                ) {
                  throw new SupervisorError(
                    "CONFLICT",
                    "An isolated scope still owns the workspace",
                    { details: { reason: "workspace_in_use" } },
                  );
                }
              }
            }
          }
          const dispositionId = (row.body as { archiveDispositionId?: unknown }).archiveDispositionId;
          if (row.kind === "workspace.release" && row.phase === "accepted" && typeof dispositionId === "string" &&
            db.prepare(`SELECT 1 FROM command_receipts WHERE kind='workspace.release'
              AND command_id<>? AND json_extract(body_json, '$.archiveDispositionId')=?
              AND (phase IN ('accepted','completed') OR json_extract(body_json, '$.workspacePhase')='indeterminate')`
            ).get(row.commandId, dispositionId))
            throw new SupervisorError("CONFLICT", "Another command owns this retained release", {
              details: { reason: "workspace_writer_active" },
            });
          writeReceiptRow(db, row);
          if (protectedReservation) {
            if (row.phase !== "accepted" || !("commandId" in protectedReservation.owner) ||
              protectedReservation.owner.commandId !== row.commandId)
              throw new HostRuntimeEventError("command_invariant_conflict", "Isolation reservation requires its own accepted receipt");
            const reserved = isolation.reserveInTransaction(protectedReservation);
            const existingFacade = isolationMcpFacades.get(protectedReservation.executionId);
            if (mcpFacade) {
              if (protectedReservation.executionId !== mcpFacade.parentExecutionId ||
                (reserved === "existing" && !existingFacade))
                throw new HostRuntimeEventError("command_invariant_conflict", "MCP facade reservation requires its original ACP owner");
              reserveMcpFacade(mcpFacade);
            } else if (existingFacade) {
              throw new HostRuntimeEventError("command_invariant_conflict", "ACP reservation replay omitted its original MCP facade");
            }
          } else if (mcpFacade) {
            throw new HostRuntimeEventError("command_invariant_conflict", "MCP facade reservation requires its original ACP owner");
          }
          if (row.kind === "workspace.cancel" && row.phase === "accepted") {
            const target = (row.body as { workspaceTarget?: unknown }).workspaceTarget;
            if (!row.assignmentId || !isWorkspaceCancelTarget(target))
              throw new HostRuntimeEventError("command_invariant_conflict", "Invalid workspace cancellation owner");
            db.prepare(`
              INSERT INTO workspace_workload_cancel_fences (
                target_command_id, cancellation_command_id, run_id, assignment_id,
                assignment_epoch, workspace_id, generation
              ) SELECT ?, ?, ?, ?, ?, ?, ?
                WHERE NOT EXISTS (SELECT 1 FROM command_receipts WHERE command_id = ?)
              ON CONFLICT(target_command_id) DO NOTHING
            `).run(target.commandId, row.commandId, row.runId, row.assignmentId, row.epoch,
              target.handle, target.generation, target.commandId);
          }
          settleReceiptBudget(db, row);
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          logAdmissionRefusal(row, admission, error);
          throw error;
        }
        notifyCapacity();
      });
    },
    updateAcceptedReceipt(row: CommandReceiptRow) {
      if (row.phase !== "accepted") {
        throw new HostRuntimeEventError(
          "command_invariant_conflict",
          "updateAcceptedReceipt only updates an accepted receipt in place",
        );
      }
      const bodyJson = JSON.stringify(row.body ?? {});
      if (Buffer.byteLength(bodyJson, "utf8") > MAX_RECEIPT_BODY_BYTES) {
        throw new HostRuntimeEventError(
          "command_invariant_conflict",
          "command receipt exceeds the 2 MiB durable response bound",
        );
      }
      return storage.write(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const existing = state.getReceipt(row.commandId);
          if (
            !existing ||
            existing.phase !== "accepted" ||
            existing.kind !== row.kind ||
            existing.runId !== row.runId ||
            existing.assignmentId !== row.assignmentId ||
            existing.epoch !== row.epoch ||
            existing.requestDigest !== row.requestDigest ||
            (existing.requestVersion ?? 1) !== (row.requestVersion ?? existing.requestVersion ?? 1) ||
            (existing.hostKey ?? null) !== (row.hostKey ?? existing.hostKey ?? null) ||
            existing.hostSessionId !== row.hostSessionId
          ) {
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "accepted receipt identity changed during in-place update",
            );
          }
          db.prepare(
            `UPDATE command_receipts
             SET http_status = ?, body_json = ?
             WHERE command_id = ? AND phase = 'accepted'`,
          ).run(row.httpStatus, bodyJson, row.commandId);
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    producerWalletOpen(walletId) {
      return (
        db
          .prepare(
            "SELECT 1 FROM runtime_event_wallets WHERE wallet_id = ? AND closed = 0",
          )
          .get(walletId) !== undefined
      );
    },
    reserveProducerReceipt(row, outputBindingCount) {
      state.putReceipt(row, { kind: "producer", outputBindingCount });
    },
    bindProducerSession(walletId, hostSessionId) {
      return storage.write(() => {
        const result = db
          .prepare(
            `UPDATE runtime_event_wallets SET host_session_id = ?
        WHERE wallet_id = ? AND closed = 0 AND (host_session_id IS NULL OR host_session_id = ?)`,
          )
          .run(hostSessionId, walletId, hostSessionId);

        if (result.changes !== 1)
          throw new HostRuntimeEventError(
            "stream_identity_conflict",
            "producer session does not match its reserved wallet",
          );
      });
    },
    closeProducerWallet(walletId) {
      return storage.write(() => {
        closeProducerWallet(db, walletId);
        notifyCapacity();
      });
    },
    runtimeEventOutboxRefusesFrames() {
      return outboxRefusesFrames(db, limits);
    },
    tryReserveRuntimeFrame(walletId, frameBytes = 1048576, rowCount) {
      const reservedBytes = physicalReservationBytes(
        outboxBudgetSnapshot(db),
        8 * 1024 * 1024 + 4 * 16 * 1024,
      );

      return storage.admit(reservedBytes, (physical) => {
        const reservationId = randomUUID();

        db.exec("BEGIN IMMEDIATE");
        try {
          const reserved = reserveFrameCapacity(db, limits, {
            reservationId,
            bootId,
            walletId,
            nowMs: now().getTime(),
            rowCount,
          });

          if (reserved)
            reserveRuntimeFrameFiles(db, limits, {
              reservationId,
              walletId,
              frameBytes,
              freeBytes: physical.filesystemFreeBytes,
            });
          db.exec("COMMIT");
          // A reservation — granted or refused — frees no capacity, so it
          // wakes no waiter: when a refusal did, each paused producer's
          // refusal made every other one retry (a cascade factorial in the
          // number of waiters that pegged the host), and a grant re-woke
          // every paused producer into a refusal once per frame.
          observeCapacity();

          return reserved ? reservationId : null;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          if (
            error instanceof HostRuntimeEventError &&
            error.reason === "runtime_storage_pressure" &&
            !producerIsStarting(db, walletId)
          )
            return null;
          throw error;
        }
      });
    },
    releaseRuntimeFrame(reservationId) {
      return storage.writeTemporary(() => {
        // The TEMP foreign key releases file credits in the same statement.
        db.prepare(
          "DELETE FROM active_runtime_event_frames WHERE reservation_id = ? AND boot_id = ?",
        ).run(reservationId, bootId);
        notifyCapacity();
      });
    },
    subscribeRuntimeCapacity(listener) {
      capacityListeners.add(listener);

      return () => capacityListeners.delete(listener);
    },
    recoverReleasedSessionProcess(commandId) {
      if (isolation.hasCommandHold(commandId)) return 0;
      const process = db
        .prepare(
          `SELECT ${SESSION_PROCESS_COLUMNS} FROM session_process_obligations
        WHERE command_id=? AND phase='released'`,
        )
        .get(commandId) as SessionProcessObligation | undefined;

      if (!process) return 0;
      const rows = db
        .prepare(
          `SELECT command_id,run_id,kind,assignment_id,epoch,host_session_id,
        request_digest,request_schema,request_version,host_key,accepted_sequence,received_at
        FROM command_receipts WHERE phase='accepted' AND run_id=? AND assignment_id=? AND epoch=?
          AND (kind='session.create' AND command_id=? OR kind='session.prompt' AND host_session_id=?)
        ORDER BY received_at,command_id`,
        )
        .all(
          process.runId,
          process.assignmentId,
          process.epoch,
          commandId,
          process.hostSessionId,
        ) as LostReceipt[];

      for (const row of rows)
        settleLostSessionReceipt(
          row,
          lostWalletFor(row.command_id, row.host_session_id),
        );
      const wallet = db
        .prepare(
          `SELECT wallet_id,run_id,assignment_id,assignment_epoch,host_session_id
        FROM runtime_event_wallets WHERE wallet_id=? AND run_id=? AND assignment_id=? AND assignment_epoch=?
          AND closed=0 AND session_ended=0`,
        )
        .get(commandId, process.runId, process.assignmentId, process.epoch) as
        LostWallet | undefined;

      if (wallet) settleLostSessionWallet(wallet);

      return rows.length;
    },
    recoverAcceptedPromptReceipts() {
      let recoveredCount = 0;

      // Authoritative OS boot change retires every prior-OS-boot isolation scope
      // (including previously held scopes and companion MCP facades) before
      // settling lost session and workspace receipts.
      state.retireIsolationScopesFromPriorOsBoot();

      // This is an unresolved outcome update, not a fabricated terminal fact.
      // Keep the existing safe handshake cause and all producer credits open.
      for (const process of state.pendingSessionProcesses()) {
        const receipt = state.getReceipt(process.commandId);

        if (
          !receipt ||
          receipt.kind !== "session.create" ||
          receipt.phase !== "accepted"
        )
          continue;
        const prior = receipt.body as {
          details?: { sessionCreateFailure?: unknown };
        };
        const body = {
          code: "EXECUTOR_UNAVAILABLE",
          message:
            "Session creation still owns an unconfirmed process; reconcile its physical retirement before retrying",
          details: {
            reason: "session_create_exit_unconfirmed",
            runId: process.runId,
            ...(process.hostSessionId
              ? { sessionId: process.hostSessionId }
              : {}),
            stage: "process_exit",
            ...(prior?.details?.sessionCreateFailure
              ? { sessionCreateFailure: prior.details.sessionCreateFailure }
              : {}),
          },
        };

        storage.write(() =>
          db
            .prepare(
              `UPDATE command_receipts SET http_status=?,body_json=?
          WHERE command_id=? AND phase='accepted'`,
            )
            .run(receipt.requestVersion === 2 ? 202 : 503, JSON.stringify(body), process.commandId),
        );
      }

      // Each repair commits separately so both transient memory and the SQLite
      // write transaction are bounded even for an older receipt backlog.
      for (;;) {
        const rows = db
          .prepare(
            `SELECT command_id, run_id, kind, assignment_id, epoch,
            host_session_id, request_digest, request_schema, request_version, host_key, accepted_sequence, received_at FROM command_receipts
          WHERE phase = 'accepted' AND assignment_id IS NOT NULL AND (
            (kind = 'session.prompt' AND host_session_id IS NOT NULL) OR
            (kind='session.create' AND request_version=2 AND EXISTS (
              SELECT 1 FROM isolation_process_scopes s
              WHERE s.command_id=command_receipts.command_id AND s.owner_kind='acp_session'
                AND s.phase='retired')) OR
            EXISTS (SELECT 1 FROM runtime_event_wallets w WHERE w.closed = 0 AND
              (w.wallet_id = command_receipts.command_id OR w.host_session_id = command_receipts.host_session_id)))
            AND NOT EXISTS (SELECT 1 FROM session_process_obligations p
              WHERE p.phase<>'released' AND p.run_id=command_receipts.run_id
                AND p.assignment_id=command_receipts.assignment_id AND p.epoch=command_receipts.epoch
                AND (p.command_id=command_receipts.command_id OR p.host_session_id=command_receipts.host_session_id))
            AND NOT EXISTS (SELECT 1 FROM isolation_process_scopes s
              LEFT JOIN session_process_obligations p ON p.command_id=s.session_process_command_id
              WHERE s.phase<>'retired' AND s.run_id=command_receipts.run_id
                AND s.assignment_id=command_receipts.assignment_id AND s.epoch=command_receipts.epoch
                AND (s.command_id=command_receipts.command_id OR p.host_session_id=command_receipts.host_session_id))
          ORDER BY received_at ASC, command_id ASC LIMIT 100`,
          )
          .all() as LostReceipt[];

        if (rows.length === 0) break;
        for (const row of rows) {
          const wallet = lostWalletFor(row.command_id, row.host_session_id);

          settleLostSessionReceipt(row, wallet);
          recoveredCount += 1;
        }
      }
      const wallets = db
        .prepare(
          `SELECT wallet_id, run_id, assignment_id, assignment_epoch, host_session_id
        FROM runtime_event_wallets WHERE closed = 0 AND session_ended = 0`,
        )
        .all() as LostWallet[];

      for (const wallet of wallets) {
        if (isolation.hasCommandHold(wallet.wallet_id) ||
          db
            .prepare(
              "SELECT 1 FROM session_process_obligations WHERE command_id=? AND phase<>'released'",
            )
            .get(wallet.wallet_id)
        )
          continue;
        settleLostSessionWallet(wallet);
      }

      // Hold ALL stale-boot non-retired pending isolation scopes (and companion
      // MCP facades) on the same OS boot. Prior-OS-boot scopes were already
      // retired above by retireIsolationScopesFromPriorOsBoot(). Never fabricate
      // no_start when a native launch may have started before restart.
      const staleBootPendingFacades = db
        .prepare(
          `SELECT f.parent_execution_id, f.execution_id, f.authority_digest
           FROM isolation_mcp_facades f
           JOIN isolation_process_scopes p ON p.execution_id = f.parent_execution_id
           WHERE p.store_id = ?
             AND p.host_key = ?
             AND p.supervisor_boot_id <> ?
             AND f.phase = 'pending'
           ORDER BY f.parent_execution_id ASC`,
        )
        .all(storeId, hostKey, bootId) as Array<{
        parent_execution_id: string;
        execution_id: string;
        authority_digest: string;
      }>;

      for (const staleFacade of staleBootPendingFacades) {
        isolationMcpFacades.hold({
          parentExecutionId: staleFacade.parent_execution_id,
          executionId: staleFacade.execution_id,
          authorityDigest: staleFacade.authority_digest,
        });
      }

      const staleBootPendingScopes = db
        .prepare(
          `SELECT execution_id, capability_digest, policy_digest, request_digest
           FROM isolation_process_scopes
           WHERE store_id = ?
             AND host_key = ?
             AND phase = 'pending'
             AND registered_at IS NULL
             AND supervisor_boot_id <> ?
           ORDER BY execution_id ASC`,
        )
        .all(storeId, hostKey, bootId) as Array<{
        execution_id: string;
        capability_digest: string;
        policy_digest: string;
        request_digest: string;
      }>;

      for (const stale of staleBootPendingScopes) {
        isolation.hold({
          executionId: stale.execution_id,
          capabilityDigest: stale.capability_digest,
          policyDigest: stale.policy_digest,
          requestDigest: stale.request_digest,
          reason: "scope_unverified",
          nextRetryAt: now().toISOString(),
        });
      }

      for (;;) {
        const workspaceRows = db
          .prepare(
            `SELECT r.command_id
             FROM command_receipts r
             JOIN isolation_process_scopes s ON s.command_id = r.command_id
             WHERE r.kind = 'workspace.run'
               AND r.request_schema = ?
               AND (r.phase = 'accepted' OR (r.phase = 'rejected' AND json_extract(r.body_json, '$.workspacePhase') = 'indeterminate'))
               AND s.owner_kind = 'workspace_command'
               AND s.phase = 'retired'
             ORDER BY r.received_at ASC, r.command_id ASC
             LIMIT 100`,
          )
          .all(WORKSPACE_COMMAND_SCHEMA) as Array<{ command_id: string }>;

        if (workspaceRows.length === 0) break;
        let settledAny = false;
        for (const { command_id: commandId } of workspaceRows) {
          if (state.recoverIsolatedWorkspaceCommand(commandId)) {
            recoveredCount += 1;
            settledAny = true;
          }
        }
        if (!settledAny) break;
      }

      return recoveredCount;
    },
    recoverIsolatedWorkspaceCommand(commandId) {
      const row = state.getReceipt(commandId);
      if (
        !row ||
        row.kind !== "workspace.run" ||
        row.requestSchema !== WORKSPACE_COMMAND_SCHEMA ||
        row.assignmentId === null ||
        row.requestDigest === null ||
        (row.phase !== "accepted" && !isUnconfirmedWorkspaceReceipt(row))
      )
        return false;

      let scope = isolation.getCommand(commandId);
      if (
        !scope ||
        scope.owner_kind !== "workspace_command" ||
        scope.run_id !== row.runId ||
        scope.assignment_id !== row.assignmentId ||
        scope.epoch !== row.epoch ||
        scope.request_digest !== row.requestDigest ||
        scope.host_key !== hostKey ||
        scope.workspace_handle === null ||
        scope.workspace_generation === null
      )
        return false;

      if (
        scope.phase !== "retired" &&
        scope.os_boot_identity !== processContext.osBootIdentity
      ) {
        state.retireIsolationScopesFromPriorOsBoot();
        scope = isolation.getCommand(commandId);
      } else if (
        scope.phase === "pending" &&
        scope.registered_at === null &&
        scope.supervisor_boot_id !== bootId
      ) {
        // A new supervisor boot on the same OS boot cannot prove that native
        // bootstrap never ran. Hold the scope until positive retirement proof
        // or an authoritative OS reboot.
        isolation.hold({
          executionId: scope.execution_id,
          capabilityDigest: scope.capability_digest,
          policyDigest: scope.policy_digest,
          requestDigest: scope.request_digest,
          reason: "scope_unverified",
          nextRetryAt: now().toISOString(),
        });

        return false;
      }

      if (!scope || scope.phase !== "retired" || !scope.retirement_kind)
        return false;
      if (
        scope.retirement_kind !== "os_boot_changed" &&
        (scope.applied_at !== null || scope.applied_digest !== null)
      )
        return false;

      const workspaceHandle = scope.workspace_handle;
      const workspaceGeneration = scope.workspace_generation;
      if (workspaceHandle === null || workspaceGeneration === null)
        return false;

      const existingBody =
        row.body && typeof row.body === "object"
          ? (row.body as {
              workspaceTarget?: unknown;
              sourceDigest?: string | null;
              workspaceProcess?: unknown;
            })
          : undefined;
      if (
        scope.retirement_kind === "no_start" &&
        existingBody?.workspaceProcess !== undefined
      )
        return false;
      const workspaceTarget = isWorkspaceGenerationTarget(existingBody?.workspaceTarget)
        ? existingBody.workspaceTarget
        : {
            kind: "workspace" as const,
            handle: workspaceHandle,
            generation: workspaceGeneration,
          };
      const refusal =
        scope.retirement_kind === "no_start"
          ? {
              code: "PRECONDITION",
              message: "Workspace preparation was refused",
              details: { reason: "isolation_unavailable" },
            }
          : {
              code: "EXECUTOR_UNAVAILABLE",
              message: "Workspace workload was interrupted before completion",
              details: { reason: "effect_unconfirmed" },
            };
      const outcomeSha256 = workspaceEvidenceDigest({ refusal });
      const completedAt = now().toISOString();
      const provedProcessRetired =
        scope.retirement_kind === "scope_empty" ||
        scope.retirement_kind === "os_boot_changed";

      const assignmentId = row.assignmentId;
      state.putReceiptWithRuntimeEvent(
        {
          ...row,
          hostKey: row.hostKey ?? scope.host_key,
          phase: "rejected",
          completedAt,
          body: {
            refusal,
            sourceDigest: existingBody?.sourceDigest ?? null,
            ...(isUnconfirmedWorkspaceReceipt(row) && row.eventId
              ? { priorWorkspaceReceipt: row }
              : {}),
            workspacePhase: "rejected",
            outcomeSha256,
            workspaceTarget,
            ...(existingBody?.workspaceProcess !== undefined
              ? {
                  workspaceProcess: existingBody.workspaceProcess,
                  ...(provedProcessRetired ? { workspaceProcessRetired: true } : {}),
                }
              : {}),
          },
        },
        {
          terminal: true,
          draft: {
            runId: row.runId,
            assignmentId,
            assignmentEpoch: row.epoch,
            hostSessionId: null,
            eventType: "workspace.command.terminal",
            occurredAt: completedAt,
            payload: {
              operationId: WORKSPACE_RUN_OPERATION,
              target: workspaceTarget,
              owner: {
                kind: "assignment",
                hostKey: scope.host_key,
                runId: row.runId,
                assignmentId,
                assignmentEpoch: row.epoch,
              },
              commandId: row.commandId,
              requestSha256: scope.request_digest,
              phase: "rejected",
              outcomeSha256,
            },
          },
        },
      );

      return true;
    },
    retainedReceiptCount() {
      const row = db
        .prepare("SELECT COUNT(*) AS n FROM command_receipts")
        .get() as { n: number };

      return Number(row.n);
    },
    // D6: the host's half of retirement. Age is NOT an input — every branch
    // below is evidence this host holds, so the two sides must agree before
    // either compacts. The receipt is compacted, never deleted: the tombstone
    // is what lets a stale replay still be recognised.
    retireReceipt(commandId, request) {
      return storage.write(() => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const row = db
            .prepare(
              `SELECT command_id, kind, phase, http_status, request_digest, request_version,
              request_schema, epoch, terminal_sequence, retired_at,
              json_extract(body_json, '$.workspacePhase') AS workspace_phase,
              json_type(body_json, '$.workspaceProcess') AS has_ws_process,
              json_extract(body_json, '$.workspaceProcessRetired') AS ws_process_retired,
              json_extract(body_json, '$.result.quiescence') AS ws_quiescence
            FROM command_receipts WHERE command_id = ?`,
            )
            .get(commandId) as
            | {
                command_id: string;
                kind: string;
                phase: string;
                http_status: number;
                request_digest: string | null;
                request_version: number;
                request_schema: string | null;
                epoch: number;
                terminal_sequence: string | null;
                retired_at: string | null;
                workspace_phase: string | null;
                has_ws_process: string | null;
                ws_process_retired: number | null;
                ws_quiescence: string | null;
              }
            | undefined;

          const refuse = (outcome: ReceiptRetirementOutcome["outcome"]) => {
            db.exec("COMMIT");

            return { outcome } as ReceiptRetirementOutcome;
          };

          if (!row) return refuse("missing");
          if (row.phase === "accepted") return refuse("not_terminal");
          if (
            row.request_schema === WORKSPACE_COMMAND_SCHEMA &&
            row.workspace_phase === "indeterminate"
          ) {
            return refuse("not_terminal");
          }
          // A null digest is "not asserted", not "matches anything": the
          // manager only records a request digest for owned prompts, and the
          // command id, epoch and phase are compared either way. A digest the
          // manager DOES hold must agree.
          if (
            row.phase !== request.expectedPhase ||
            row.epoch !== request.assignmentEpoch ||
            (request.expectedRequestSha256 !== null &&
              request.expectedRequestSha256 !== row.request_digest)
          ) {
            return refuse("identity_mismatch");
          }

          const openProducer = db
            .prepare(
              "SELECT 1 FROM runtime_event_wallets WHERE wallet_id = ? AND closed = 0",
            )
            .get(commandId);

          const pendingProcess = db
            .prepare(
              "SELECT 1 FROM session_process_obligations WHERE command_id=? AND phase<>'released'",
            )
            .get(commandId);

          const workspaceWriter = db.prepare(
            "SELECT 1 FROM workspace_execution_state WHERE operation_claim_id=?",
          ).get(commandId);
          const unretiredWorkspaceProcess =
            row.request_schema === WORKSPACE_COMMAND_SCHEMA &&
            row.kind === "workspace.run" &&
            row.has_ws_process !== null &&
            row.ws_process_retired !== 1 &&
            row.ws_quiescence !== "proved";
          if (
            openProducer ||
            pendingProcess ||
            workspaceWriter ||
            unretiredWorkspaceProcess ||
            isolation.hasCommandHold(commandId)
          )
            return refuse("producer_open");

          if (
            row.request_version === 2 ||
            row.request_schema === WORKSPACE_COMMAND_SCHEMA
          ) {
            if (row.terminal_sequence === null)
              return refuse("terminal_event_unacked");
            const stream = ensureRuntimeEventStream(db, now);

            if (
              stream.acknowledged_through === null ||
              BigInt(stream.acknowledged_through) <
                BigInt(row.terminal_sequence)
            ) {
              return refuse("terminal_event_unacked");
            }
          }

          const alreadyRetired = row.retired_at !== null;
          const retiredAt = row.retired_at ?? now().toISOString();

          if (!alreadyRetired) {
            // Keep the original rejection classification (and pre-launch no-start
            // retirement witness, if present) after removing private details.
            let tombstone = RETIRED_RECEIPT_BODY;

            if (row.request_version === 2 && row.phase === "rejected") {
              const rejectionFields = db
                .prepare(
                  `SELECT
                    json_extract(body_json, '$.code') AS code,
                    json_type(body_json, '$._preLaunchNoStartRetirement') AS pre_launch_type,
                    json_extract(body_json, '$._preLaunchNoStartRetirement') AS pre_launch_json
                  FROM command_receipts WHERE command_id = ?`,
                )
                .get(commandId) as
                | {
                    code: unknown;
                    pre_launch_type: string | null;
                    pre_launch_json: string | null;
                  }
                | undefined;
              const hasPreLaunchProof =
                rejectionFields?.pre_launch_type === "object" &&
                typeof rejectionFields.pre_launch_json === "string";
              const protectedRejection =
                row.kind === "session.create" &&
                (isolation.getCommand(commandId) !== null || hasPreLaunchProof);

              if (protectedRejection) {
                const code = rejectionFields?.code;

                if (typeof code !== "string" || !code || code.length > 128)
                  return refuse("identity_mismatch");
                let preLaunchProof:
                  | ReturnType<typeof parseIsolationRetirement>
                  | undefined;

                if (hasPreLaunchProof) {
                  try {
                    preLaunchProof = parseIsolationRetirement(
                      JSON.parse(rejectionFields.pre_launch_json!),
                    );
                  } catch {
                    return refuse("identity_mismatch");
                  }
                }
                tombstone = JSON.stringify({
                  code,
                  message: "The protected session rejection has been retired",
                  ...(preLaunchProof
                    ? { _preLaunchNoStartRetirement: preLaunchProof }
                    : {}),
                });
              } else if (
                typeof rejectionFields?.code === "string" &&
                rejectionFields.code.length > 0 &&
                rejectionFields.code.length <= 128
              ) {
                tombstone = JSON.stringify({
                  code: rejectionFields.code,
                  message: "The command rejection has been retired",
                });
              }
            }
            db.prepare(
              "UPDATE command_receipts SET body_json = ?, retired_at = ? WHERE command_id = ?",
            ).run(tombstone, retiredAt, commandId);
          }
          db.exec("COMMIT");

          return {
            outcome: alreadyRetired ? "already_retired" : "retired",
            commandId: row.command_id,
            requestSha256: row.request_digest ?? null,
            phase: row.phase as "completed" | "rejected",
            retiredAt,
          } as ReceiptRetirementOutcome;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    findWorkspaceByRealPath(runId, realPath) {
      const row = db
        .prepare(
          "SELECT * FROM workspaces WHERE run_id = ? AND real_path = ? AND released_at IS NULL",
        )
        .get(runId, realPath);

      return row ? toWorkspaceRow(row) : null;
    },
    activeWorkspacePathOwner(realPath) {
      const row = db.prepare(
        "SELECT run_id AS runId FROM workspaces WHERE real_path = ? AND released_at IS NULL LIMIT 1",
      ).get(realPath) as { runId: string } | undefined;

      return row ?? null;
    },
    listActiveRunIdsForRealPath(realPath) {
      const rows = db
        .prepare(
          "SELECT DISTINCT run_id AS runId FROM workspaces WHERE real_path = ? AND released_at IS NULL",
        )
        .all(realPath) as Array<{ runId: string }>;

      return rows.map((row) => row.runId);
    },
    checkOperationalWorkspaceQuiescence(workspaceId, mode) {
      const workspaceRow = db
        .prepare("SELECT * FROM workspaces WHERE id = ?")
        .get(workspaceId);
      if (!workspaceRow) return { quiescent: false, reason: "workspace_missing" };
      const workspace = toWorkspaceRow(workspaceRow);
      if (workspace.releasedAt !== null)
        return { quiescent: false, reason: "workspace_released" };

      const claimActive = db
        .prepare(
          `SELECT 1
           FROM workspaces physical
           JOIN workspace_execution_state wes ON wes.workspace_id = physical.id
           WHERE physical.real_path = ?
             AND physical.released_at IS NULL
             AND wes.operation_claim_id IS NOT NULL
           LIMIT 1`,
        )
        .get(workspace.realPath);
      if (claimActive)
        return { quiescent: false, reason: "operation_claim_active" };

      const physicalKey = createHash("sha256")
        .update(workspace.realPath)
        .digest("hex");
      const isolationHold = db.prepare(`
        SELECT 1 FROM isolation_process_scopes s
        WHERE s.store_id=? AND s.physical_key=? AND s.phase<>'retired'
          AND (?='strict' OR s.owner_kind<>'acp_session' OR s.phase<>'applied' OR s.run_id<>?)
        LIMIT 1
      `).get(storeId, physicalKey, mode, workspace.runId);
      if (isolationHold)
        return { quiescent: false, reason: "workspace_workload_active" };
      const workloadActive = db
        .prepare(
          `SELECT 1
           FROM command_receipts workload
           WHERE workload.kind = 'workspace.run'
             AND (
               workload.phase = 'accepted'
               OR (
                 json_extract(workload.body_json, '$.workspaceProcess.physicalKey') = ?
                 AND json_extract(workload.body_json, '$.workspaceProcessRetired') IS NOT 1
                 AND json_extract(workload.body_json, '$.result.quiescence') IS NOT 'proved'
               )
             )
             AND (
               json_extract(workload.body_json, '$.workspaceProcess.physicalKey') = ?
               OR EXISTS (
                 SELECT 1
                 FROM workspaces physical
                 WHERE physical.real_path = ?
                   AND physical.released_at IS NULL
                   AND (
                     physical.id = json_extract(workload.body_json, '$.workspaceTarget.handle')
                     OR physical.run_id = workload.run_id
                   )
               )
             )
           LIMIT 1`,
        )
        .get(physicalKey, physicalKey, workspace.realPath);
      if (workloadActive)
        return { quiescent: false, reason: "workspace_workload_active" };

      if (mode === "strict") {
        const processActive = db
          .prepare(
            `SELECT 1
             FROM workspaces physical
             JOIN session_process_obligations p ON p.run_id = physical.run_id
             WHERE physical.real_path = ?
               AND physical.released_at IS NULL
               AND p.phase <> 'released'
             LIMIT 1`,
          )
          .get(workspace.realPath);
        if (processActive)
          return { quiescent: false, reason: "session_process_active" };
        return { quiescent: true };
      }

      // idle_session mode (pre_prompt): forbid any other run's process or any unproven process,
      // tolerate at most 1 registered session obligation for this run, and forbid any accepted session.prompt.
      const foreignOrUnprovenProcess = db
        .prepare(
          `SELECT 1
           FROM workspaces physical
           JOIN session_process_obligations p ON p.run_id = physical.run_id
           WHERE physical.real_path = ?
             AND physical.released_at IS NULL
             AND p.phase <> 'released'
             AND (physical.run_id <> ? OR p.phase <> 'registered')
           LIMIT 1`,
        )
        .get(workspace.realPath, workspace.runId);
      if (foreignOrUnprovenProcess)
        return { quiescent: false, reason: "session_process_active" };

      const ownActiveCount = db
        .prepare(
          `SELECT COUNT(*) AS count
           FROM session_process_obligations
           WHERE run_id = ? AND phase <> 'released'`,
        )
        .get(workspace.runId) as { count: number };
      if (ownActiveCount.count > 1)
        return { quiescent: false, reason: "session_process_active" };

      const promptActive = db
        .prepare(
          `SELECT 1
           FROM workspaces physical
           JOIN command_receipts prompt ON prompt.run_id = physical.run_id
           WHERE physical.real_path = ?
             AND physical.released_at IS NULL
             AND prompt.kind = 'session.prompt'
             AND prompt.phase = 'accepted'
           LIMIT 1`,
        )
        .get(workspace.realPath);
      if (promptActive)
        return { quiescent: false, reason: "session_prompt_active" };

      return { quiescent: true };
    },
    getWorkspace(id) {
      const row = db.prepare("SELECT * FROM workspaces WHERE id = ?").get(id);

      return row ? toWorkspaceRow(row) : null;
    },
    getWorkspaceExecutionState(id) {
      const row = db
        .prepare(
          `SELECT generation, input_digest AS inputDigest, preparation_mode AS preparationMode,
          materialization_generation AS materializationGeneration,
          materialization_digest AS materializationDigest,
          operation_fence AS operationFence, operation_claim_id AS operationClaimId,
          publication_fence AS publicationFence
         FROM workspace_execution_state WHERE workspace_id = ?`,
        )
        .get(id) as WorkspaceExecutionState | undefined;

      return row ?? null;
    },
    workspacePreparationBaseline(handle, generation) {
      const row = completedWorkspacePreparation(handle, generation);
      return typeof row?.baseline === "string" ? row.baseline : null;
    },
    workspacePreparationProjectBindingDigest(handle, generation) {
      const row = completedWorkspacePreparation(handle, generation);
      return typeof row?.bindingDigest === "string" ? row.bindingDigest : null;
    },
    journalWorkspaceRemoval(commandId, dispositionId, proof) {
      storage.write(() => {
        const recorded = db.prepare(`
          UPDATE command_receipts SET body_json=json_set(body_json, '$.removalProof', ?)
          WHERE command_id=? AND kind='workspace.release' AND phase='accepted'
            AND json_extract(body_json, '$.archiveDispositionId')=?
            AND (json_extract(body_json, '$.removalProof') IS NULL OR json_extract(body_json, '$.removalProof')=?)
            AND EXISTS (SELECT 1 FROM workspace_execution_state x
              WHERE x.workspace_id=json_extract(command_receipts.body_json,'$.workspaceTarget.handle')
                AND x.generation=json_extract(command_receipts.body_json,'$.workspaceTarget.generation')
                AND x.operation_claim_id=?)
        `).run(proof, commandId, dispositionId, proof, dispositionId);
        if (recorded.changes !== 1)
          throw new SupervisorError("FENCED", "Workspace removal has no accepted release and matching preservation");
      });
    },
    recordWorkspaceInput(id, generation, digest, mode) {
      storage.write(() => {
        const changed = db.prepare(
          `UPDATE workspace_execution_state SET input_digest = ?, preparation_mode = ?
             WHERE workspace_id = ? AND generation = ?
               AND (input_digest IS NULL OR input_digest = ?)
               AND (preparation_mode IS NULL OR preparation_mode = ?)`,
        ).run(digest, mode, id, generation, digest, mode);
        if (changed.changes !== 1)
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "workspace input does not match its retained generation",
          );
      });
    },
    recordWorkspaceWorkloadProcess(
      commandId,
      group,
      physicalKey,
      ownerToken,
      isolationRegistration,
    ) {
      return storage.write(() => {
        const witness = workspaceProcessSchema(processContext).safeParse({
          group, physicalKey, ...processContext,
          ...(ownerToken !== undefined ? { processOwnerToken: ownerToken } : {}),
        });
        if (!witness.success)
          throw new HostRuntimeEventError("command_invariant_conflict", "Workload process witness is invalid");
        db.exec("BEGIN IMMEDIATE");
        try {
          const ownExecutionId = isolationRegistration?.executionId ?? null;
          const updated = db.prepare(`
            UPDATE command_receipts SET body_json=json_set(body_json, '$.workspaceProcess', json(?))
            WHERE command_id=? AND kind='workspace.run' AND phase='accepted'
              AND json_type(body_json, '$.workspaceProcess') IS NULL
              AND NOT EXISTS (
                SELECT 1 FROM workspace_workload_cancel_fences cancel
                WHERE cancel.target_command_id=command_receipts.command_id
              )
              AND EXISTS (SELECT 1 FROM run_fences
                WHERE run_fences.run_id=command_receipts.run_id
                  AND run_fences.assignment_id=command_receipts.assignment_id
                  AND run_fences.epoch=command_receipts.epoch)
              AND NOT EXISTS (
                SELECT 1 FROM isolation_process_scopes s
                WHERE s.store_id=? AND s.physical_key=? AND s.phase<>'retired'
                  AND (? IS NULL OR s.execution_id<>?)
              )
              AND NOT EXISTS (
                SELECT 1 FROM command_receipts active
                WHERE active.command_id <> command_receipts.command_id AND active.kind='workspace.run'
                  AND json_extract(active.body_json, '$.workspaceProcess.physicalKey')=?
                  AND json_extract(active.body_json, '$.workspaceProcessRetired') IS NOT 1
                  AND json_extract(active.body_json, '$.result.quiescence') IS NOT 'proved'
              )
              AND NOT EXISTS (
                SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
                JOIN workspace_execution_state operation ON operation.workspace_id=physical.id
                WHERE owned.id=json_extract(command_receipts.body_json, '$.workspaceTarget.handle')
                  AND operation.operation_claim_id IS NOT NULL
              )
              AND (? IS NULL OR NOT EXISTS (
                SELECT 1 FROM workspaces owned
                JOIN workspaces physical ON physical.real_path=owned.real_path
                JOIN session_process_obligations p ON p.run_id=physical.run_id
                WHERE owned.id=json_extract(command_receipts.body_json, '$.workspaceTarget.handle')
                  AND physical.released_at IS NULL
                  AND p.phase<>'released'
              ))
          `).run(
            JSON.stringify(witness.data),
            commandId,
            storeId,
            physicalKey,
            ownExecutionId,
            ownExecutionId,
            physicalKey,
            ownExecutionId,
          );

          if (updated.changes !== 1) {
            db.exec("ROLLBACK");

            return false;
          }
          if (isolationRegistration)
            isolation.registerInTransaction(isolationRegistration, null);
          db.exec("COMMIT");

          return true;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    hasActiveWorkspaceWorkload(physicalKey, options) {
      const excludeCommandId = options?.excludeCommandId ?? null;
      const realPath = options?.realPath ?? null;

      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM command_receipts workload
             WHERE workload.kind = 'workspace.run'
               AND (? IS NULL OR workload.command_id <> ?)
               AND (
                 (json_extract(workload.body_json, '$.workspaceProcess.physicalKey') = ?
                   AND json_extract(workload.body_json, '$.workspaceProcessRetired') IS NOT 1
                   AND json_extract(workload.body_json, '$.result.quiescence') IS NOT 'proved')
                 OR (? IS NOT NULL AND workload.phase = 'accepted'
                   AND EXISTS (
                     SELECT 1 FROM workspaces physical
                     WHERE physical.id = json_extract(workload.body_json, '$.workspaceTarget.handle')
                       AND physical.real_path = ?
                       AND physical.released_at IS NULL
                   ))
               )
             LIMIT 1`,
          )
          .get(
            excludeCommandId,
            excludeCommandId,
            physicalKey,
            realPath,
            realPath,
          ),
      );
    },
    hasActiveSessionProcessForWorkspace(realPath, excludeCommandId) {
      const excluded = excludeCommandId ?? null;

      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM workspaces physical
             JOIN session_process_obligations p ON p.run_id = physical.run_id
             WHERE physical.real_path = ?
               AND physical.released_at IS NULL
               AND p.phase <> 'released'
               AND (? IS NULL OR p.command_id <> ?)
             LIMIT 1`,
          )
          .get(realPath, excluded, excluded) ||
          db
            .prepare(
              `SELECT 1 FROM command_receipts session_create
               WHERE session_create.kind = 'session.create'
                 AND session_create.phase = 'accepted'
                 AND (? IS NULL OR session_create.command_id <> ?)
                 AND NOT EXISTS (
                   SELECT 1 FROM isolation_process_scopes s
                   WHERE s.command_id = session_create.command_id
                 )
                 AND EXISTS (
                   SELECT 1 FROM workspaces physical
                   WHERE physical.real_path = ?
                     AND physical.released_at IS NULL
                     AND (
                       physical.id = json_extract(session_create.body_json, '$._executionWorkspaceId')
                       OR (
                         json_extract(session_create.body_json, '$._executionWorkspaceId') IS NULL
                         AND physical.run_id = session_create.run_id
                       )
                     )
                 )
               LIMIT 1`,
            )
            .get(excluded, excluded, realPath),
      );
    },
    hasActiveWorkspaceGitOperation(realPath, excludeCommandId) {
      const excluded = excludeCommandId ?? null;

      return Boolean(
        db
          .prepare(
            `SELECT 1 FROM workspaces physical
             JOIN workspace_execution_state operation ON operation.workspace_id = physical.id
             WHERE physical.real_path = ?
               AND physical.released_at IS NULL
               AND operation.operation_claim_id IS NOT NULL
               AND (? IS NULL OR operation.operation_claim_id <> ?)
             LIMIT 1`,
          )
          .get(realPath, excluded, excluded),
      );
    },
    recordWorkspacePreparationStop(commandId, requestDigest) {
      storage.write(() => {
        const updated = db.prepare(`
          UPDATE command_receipts SET body_json=json_set(body_json, '$.preparationStopped', json('true'))
          WHERE command_id=? AND request_digest=? AND phase='accepted'
            AND kind IN ('workspace.prepare','workspace.materialize')
            AND EXISTS (SELECT 1 FROM run_fences f WHERE f.run_id=command_receipts.run_id
              AND f.assignment_id=command_receipts.assignment_id AND f.epoch=command_receipts.epoch)
        `).run(commandId, requestDigest);
        if (updated.changes !== 1)
          throw new HostRuntimeEventError("command_invariant_conflict", "Preparation Stop lost its command owner");
      });
    },
    recordWorkspaceWorkloadRetirement(commandId, group) {
      storage.write(() => {
        const updated = db.prepare(`
          UPDATE command_receipts SET body_json=json_set(body_json, '$.workspaceProcessRetired', json('true'))
          WHERE command_id=? AND kind='workspace.run' AND phase='accepted'
            AND json_extract(body_json, '$.workspaceProcess.group')=?
        `).run(commandId, group);

        if (updated.changes !== 1)
          throw new HostRuntimeEventError("command_invariant_conflict", "Workload retirement lost its recorded group");
      });
    },
    pinCheckpointCommit(commandId, snapshot) {
      // Persist the commit before publishing the ref so a restart cannot adopt an unrelated Git object.
      return storage.write(() => db.prepare(`
        UPDATE command_receipts SET body_json=json_set(body_json, '$.checkpointCommit', ?)
        WHERE command_id=? AND kind IN ('workspace.checkpoint','workspace.restore') AND phase='accepted'
          AND json_extract(body_json, '$.checkpointCommit') IS NULL
          AND EXISTS (SELECT 1 FROM workspace_execution_state w
            JOIN run_fences f ON f.run_id=command_receipts.run_id
            WHERE w.operation_claim_id=command_receipts.command_id
              AND w.workspace_id=json_extract(command_receipts.body_json, '$.workspaceTarget.handle')
              AND w.generation=json_extract(command_receipts.body_json, '$.workspaceTarget.generation')
              AND f.assignment_id=command_receipts.assignment_id AND f.epoch=command_receipts.epoch)
      `).run(snapshot, commandId).changes === 1);
    },
    claimWorkspaceGitOperation(input) {
      const isDiagnosticArchive = input.disposition === "diagnostic_archive";
      const mode = input.disposition === "clean_verified" ? "readOnlyCheckout"
        : input.disposition === "empty_verified" ? "emptyDirectory" : "ownWorktree";
      return storage.write(() => db.prepare(`
        UPDATE workspace_execution_state
        SET operation_fence=operation_fence + (operation_claim_id IS NULL), operation_claim_id=?,
            publication_fence=COALESCE(?, publication_fence)
        WHERE workspace_id=? AND generation=?
          AND ((?=1 AND preparation_mode IN ('ownWorktree','readOnlyCheckout','emptyDirectory'))
               OR (?=0 AND preparation_mode=?))
          AND ((?=0 AND ?='ownWorktree') OR EXISTS (
            SELECT 1 FROM command_receipts r WHERE r.command_id=? AND r.kind='workspace.preserve'
              AND r.phase IN ('accepted','completed') AND json_extract(r.body_json,'$.workspaceTarget.handle')=workspace_id
          ))
          AND (operation_claim_id IS NULL OR operation_claim_id=?)
          AND (? IS NULL OR publication_fence<? OR (publication_fence=? AND operation_claim_id=?))
          AND (?=0 OR NOT EXISTS (
            SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
            WHERE owned.id=workspace_execution_state.workspace_id AND physical.id<>owned.id AND physical.released_at IS NULL
          ))
          AND EXISTS (
            SELECT 1 FROM workspaces owned JOIN run_fences fence ON fence.run_id=owned.run_id
            WHERE owned.id=workspace_execution_state.workspace_id AND owned.run_id=? AND owned.released_at IS NULL
              AND fence.assignment_id=? AND fence.epoch=?
          )
          AND NOT EXISTS (
            SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
            JOIN workspace_execution_state other ON other.workspace_id=physical.id
            WHERE owned.id=workspace_execution_state.workspace_id AND other.operation_claim_id IS NOT NULL
              AND other.operation_claim_id<>?
          )
          AND NOT EXISTS (
            SELECT 1 FROM workspaces owned JOIN workspaces physical ON physical.real_path=owned.real_path
            JOIN session_process_obligations process ON process.run_id=physical.run_id
            WHERE owned.id=workspace_execution_state.workspace_id AND process.phase<>'released'
          )
          AND NOT EXISTS (
            SELECT 1 FROM command_receipts workload WHERE workload.kind='workspace.run'
              AND (
                (json_extract(workload.body_json, '$.workspaceProcess.physicalKey')=?
                  AND json_extract(workload.body_json, '$.workspaceProcessRetired') IS NOT 1
                  AND json_extract(workload.body_json, '$.result.quiescence') IS NOT 'proved')
                OR (workload.phase = 'accepted'
                  AND EXISTS (
                    SELECT 1 FROM workspaces owned
                    JOIN workspaces physical ON physical.real_path = owned.real_path
                    WHERE owned.id = workspace_execution_state.workspace_id
                      AND physical.id = json_extract(workload.body_json, '$.workspaceTarget.handle')
                      AND physical.released_at IS NULL
                  ))
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM command_receipts session_create
            WHERE session_create.kind = 'session.create'
              AND session_create.phase = 'accepted'
              AND NOT EXISTS (
                SELECT 1 FROM isolation_process_scopes s
                WHERE s.command_id = session_create.command_id
              )
              AND EXISTS (
                SELECT 1 FROM workspaces owned
                JOIN workspaces physical ON physical.real_path = owned.real_path
                WHERE owned.id = workspace_execution_state.workspace_id
                  AND physical.released_at IS NULL
                  AND (
                    physical.id = json_extract(session_create.body_json, '$._executionWorkspaceId')
                    OR (
                      json_extract(session_create.body_json, '$._executionWorkspaceId') IS NULL
                      AND physical.run_id = session_create.run_id
                    )
                  )
              )
          )
          AND NOT EXISTS (
            SELECT 1 FROM isolation_process_scopes s WHERE s.store_id=? AND s.physical_key=? AND s.phase<>'retired'
          )
      `).run(input.commandId, input.retainedFence ?? null, input.handle, input.generation,
        isDiagnosticArchive ? 1 : 0, isDiagnosticArchive ? 1 : 0, mode,
        isDiagnosticArchive ? 1 : 0, mode, input.commandId, input.commandId,
        input.retainedFence ?? null, input.retainedFence ?? null, input.retainedFence ?? null, input.commandId,
        input.requireExclusiveHandle ? 1 : 0,
        input.runId, input.assignmentId, input.assignmentEpoch, input.commandId, input.physicalKey, storeId, input.physicalKey).changes === 1);
    },
    isWorkspaceWorkloadCancelled(input) {
      return db.prepare(`
        SELECT 1 FROM workspace_workload_cancel_fences
        WHERE target_command_id = ? AND run_id = ? AND assignment_id = ?
          AND assignment_epoch = ? AND workspace_id = ? AND generation = ?
      `).get(input.commandId, input.runId, input.assignmentId, input.assignmentEpoch,
        input.handle, input.generation) !== undefined;
    },
    hasWorkspaceCancelFence(commandId) {
      return (
        db
          .prepare(
            `SELECT 1 FROM workspace_workload_cancel_fences WHERE target_command_id = ?`,
          )
          .get(commandId) !== undefined
      );
    },
    recordWorkspaceMaterialization(id, generation, digest) {
      storage.write(() => {
        const changed = db.prepare(
          `UPDATE workspace_execution_state
             SET materialization_generation = 1, materialization_digest = ?
           WHERE workspace_id = ? AND generation = ? AND input_digest IS NOT NULL
             AND (materialization_digest IS NULL OR materialization_digest = ?)`,
        ).run(digest, id, generation, digest);
        if (changed.changes !== 1)
          throw new HostRuntimeEventError(
            "command_invariant_conflict",
            "workspace materialization does not match its retained generation",
          );
      });
    },
    getWorkspaceWait(waitId) {
      return (
        (db
          .prepare(
            `SELECT wait_id AS waitId, workspace_id AS workspaceId,
        run_id AS runId, assignment_id AS assignmentId, generation, head_sha AS headSha
        FROM workspace_wait_witnesses WHERE wait_id = ?`,
          )
          .get(waitId) as WorkspaceWaitWitness | undefined) ?? null
      );
    },
    insertWorkspaceWait(witness) {
      db.prepare(
        `INSERT INTO workspace_wait_witnesses (wait_id, workspace_id, run_id, assignment_id,generation,head_sha)
        VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(wait_id) DO NOTHING`,
      ).run(
        witness.waitId,
        witness.workspaceId,
        witness.runId,
        witness.assignmentId,
        witness.generation,
        witness.headSha,
      );
    },
    insertWorkspace(row) {
      return storage.write(() => {
        if (isolation.hasWorkspaceHold(workspaceIsolationKey(row.realPath)))
          throw new SupervisorError("CONFLICT", "A protected process still owns this physical workspace", {
            details: { reason: "workspace_writer_active" },
          });
        if (db.prepare(`SELECT 1 FROM workspaces physical
          JOIN workspace_execution_state state ON state.workspace_id=physical.id
          WHERE physical.real_path=? AND physical.released_at IS NULL AND state.operation_claim_id IS NOT NULL`
        ).get(row.realPath))
          throw new SupervisorError("CONFLICT", "A Git operation still owns this physical worktree", {
            details: { reason: "workspace_writer_active" },
          });
        db.prepare(
          `INSERT INTO workspaces
           (id, run_id, project_slug, kind, path, real_path, repo_path, run_dir, context_mounts, adopted_at, released_at, company_id, file_roots)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        ).run(
          row.id,
          row.runId,
          row.projectSlug,
          row.kind,
          row.path,
          row.realPath,
          row.repoPath,
          row.runDir,
          row.contextMounts ? JSON.stringify(row.contextMounts) : null,
          row.adoptedAt,
          row.releasedAt,
          row.companyId ?? null,
          row.fileRoots ? JSON.stringify(row.fileRoots) : null,
        );
      });
    },
    releaseWorkspace(id, releasedAt) {
      return storage.write(() => {
        const workspace = state.getWorkspace(id);
        if (workspace && isolation.hasWorkspaceHold(workspaceIsolationKey(workspace.realPath))) return false;
        const result = db
          .prepare(
            `UPDATE workspaces SET released_at = ? WHERE id = ? AND released_at IS NULL
               AND NOT EXISTS (SELECT 1 FROM workspace_execution_state WHERE workspace_id=workspaces.id
                 AND (operation_claim_id IS NOT NULL OR preparation_mode IN ('ownWorktree','readOnlyCheckout','emptyDirectory')))
               AND NOT EXISTS (SELECT 1 FROM session_process_obligations p
                 JOIN workspace_execution_state x ON x.workspace_id=workspaces.id AND x.preparation_mode='sharedWorktree'
                 WHERE p.run_id=workspaces.run_id AND p.phase<>'released')`,
          )
          .run(releasedAt, id);

        return Number(result.changes) > 0;
      });
    },
    getRuntimeObject(id) {
      const row = db
        .prepare("SELECT * FROM runtime_objects WHERE id = ?")
        .get(id);

      return row ? toHostRuntimeObjectRow(row) : null;
    },
    runtimeObjectsByState(state, afterId, limit) {
      return (
        db
          .prepare(
            "SELECT * FROM runtime_objects WHERE state = ? AND id > ? ORDER BY id LIMIT ?",
          )
          .all(state, afterId, limit) as Record<string, unknown>[]
      ).map(toHostRuntimeObjectRow);
    },
    reserveRuntimeObject(row, capacityBytes, funding) {
      return withRuntimeFileWrite(() => {
        reserveRuntimeFile(
          db,
          limits,
          {
            fileId: `object:${row.id}`,
            privatePath: row.privatePath,
            temporaryPath:
              row.producerPath ??
              `${row.privatePath}.${row.generation}.partial`,
            kind: "object",
            walletId: funding.kind === "regular" ? null : funding.walletId,
            capacityBytes,
            writtenBytes: 0,
            sealed: false,
          },
          funding,
        );
        insertRuntimeObjectRow(row);
      });
    },
    insertRuntimeObject(row) {
      return storage.write(() => {
        insertRuntimeObjectRow(row);
      });
    },
    sealCapturedRuntimeObject(row, fileId, writtenBytes) {
      return withRuntimeFileWrite(() => {
        insertRuntimeObjectRow(row);
        sealRuntimeFile(db, limits, fileId, writtenBytes);
      });
    },
    sealRuntimeObject(id, patch, fileId, writtenBytes) {
      return withRuntimeFileWrite(() => {
        const updated = applyRuntimeObjectUpdate(id, patch);

        sealRuntimeFile(db, limits, fileId, writtenBytes);

        return updated;
      });
    },
    deleteRuntimeObject(id) {
      return storage.write(() => {
        const result = db
          .prepare("DELETE FROM runtime_objects WHERE id = ?")
          .run(id);

        return Number(result.changes) > 0;
      });
    },
    updateRuntimeObject(id, patch) {
      return storage.write(() => applyRuntimeObjectUpdate(id, patch));
    },
    failRuntimeObject(id, nextState) {
      try {
        return storage.write(() => {
          db.exec("BEGIN IMMEDIATE");
          try {
            const object = state.getRuntimeObject(id);

            if (!object)
              throw new HostRuntimeEventError(
                "stream_corrupt",
                "runtime object failure has no intent",
              );
            if (object.state !== "available") {
              db.exec("COMMIT");

              return object;
            }
            const reason =
              nextState === "missing"
                ? "runtime_object_missing"
                : "runtime_object_integrity_mismatch";
            const updated = state.updateRuntimeObject(id, {
              ...object,
              state: nextState,
              lastError: { reason },
            });
            const event = appendRuntimeEventInTransaction(db, {
              limits,
              hostKey,
              bootId,
              now,
              input: {
                terminal: true,
                draft: {
                  runId: object.runId,
                  assignmentId: object.assignmentId,
                  assignmentEpoch: object.assignmentEpoch,
                  hostSessionId: null,
                  eventType: "runtime_object.state",
                  occurredAt: now().toISOString(),
                  payload: {
                    objectId: id,
                    generation: object.generation,
                    state: nextState,
                    deletedAt: object.deletedAt,
                  },
                },
              },
            });

            db.exec("COMMIT");
            notifyCapacity();
            notifyRuntimeEventListeners(event);
            log?.warn(
              { objectId: id, generation: object.generation, reason },
              "runtime-object-read-failed",
            );

            return updated;
          } catch (error) {
            if (db.isTransaction) db.exec("ROLLBACK");
            throw error;
          }
        });
      } catch (error) {
        const failure = new HostRuntimeEventError(
          "runtime_storage_unavailable",
          "runtime object failure evidence could not be persisted",
          { cause: error },
        );

        storage.reportFailure(failure);
        throw failure;
      }
    },
    appendRuntimeEvent(input) {
      return appendRuntimeEvents([input])[0]!;
    },
    appendRuntimeFrameEvents(inputs) {
      return appendRuntimeEvents(inputs);
    },
    putReceiptWithRuntimeEvent(
      receipt: CommandReceiptRow,
      eventInput: OutboxEventInput,
      admission?: ReceiptAdmission,
      protectedApplication?: IsolationApplication,
      protectedRetirement?: IsolationRetirement,
    ) {
      return storage.write(() => {
        try {
          if (receipt.phase === "accepted" && admission?.kind !== "teardown")
            assertPhysicalAdmission();
        } catch (error) {
          logAdmissionRefusal(receipt, admission, error);
          throw error;
        }
        db.exec("BEGIN IMMEDIATE");

        try {
          admitRuntimeReceipt(receipt, admission);
          const prior = (receipt.body as { priorWorkspaceReceipt?: CommandReceiptRow }).priorWorkspaceReceipt;
          if (prior) {
            const current = state.getReceipt(receipt.commandId);
            if (!current || current.eventId !== prior.eventId || !prior.eventId ||
              current.requestDigest !== receipt.requestDigest ||
              !isUnconfirmedWorkspaceReceipt(current) ||
              receipt.phase === "accepted")
              throw new HostRuntimeEventError("command_invariant_conflict",
                "Workspace reconciliation lost its original terminal receipt");
          }
          const protectedScope = isolation.getCommand(receipt.commandId);
          const protectedCreation = protectedScope?.owner_kind === "acp_session" &&
            receipt.phase === "completed";
          const protectedRejection = protectedScope?.owner_kind === "acp_session" &&
            receipt.kind === "session.create" && receipt.requestVersion === 2 &&
            receipt.phase === "rejected";

          if (protectedRejection && (
            protectedScope.phase !== "retired" ||
            state.getReceipt(receipt.commandId)?.phase !== "accepted" ||
            eventInput.draft.eventType !== "session.command" ||
            eventInput.draft.hostSessionId !== null ||
            eventInput.draft.runId !== receipt.runId ||
            eventInput.draft.assignmentId !== receipt.assignmentId ||
            eventInput.draft.assignmentEpoch !== receipt.epoch ||
            workspaceEvidenceDigest(eventInput.draft.payload) !==
              workspaceEvidenceDigest(commandReceiptPayloadV2(receipt, state))
          ))
            throw new HostRuntimeEventError(
              "command_invariant_conflict",
              "Protected create rejection requires original retirement and canonical event evidence",
            );

          if (
            receipt.kind === "session.create" && hasIsolationApplication(receipt.body) && !protectedCreation
          )
            throw new HostRuntimeEventError(
              "command_invariant_conflict", "Unprotected session receipt cannot carry isolation evidence",
            );
          if (
            protectedCreation &&
            (!protectedApplication || state.getReceipt(receipt.commandId)?.phase !== "accepted")
          )
            throw new HostRuntimeEventError(
              "command_invariant_conflict", "Protected ACP creation requires the original accepted receipt and application",
            );
          if (protectedApplication && (receipt.phase !== "completed" ||
            protectedScope?.execution_id !== protectedApplication.executionId))
              throw new HostRuntimeEventError("command_invariant_conflict", "Isolation application requires its own completed receipt");
          const workspaceBody = receipt.body as {
            result?: { isolationApplied?: unknown; quiescence?: unknown };
            workspacePhase?: string;
          } | null;
          const protectedWorkspace = protectedScope?.owner_kind === "workspace_command";
          if (receipt.kind === "workspace.run" && !protectedWorkspace && workspaceBody?.result?.isolationApplied !== undefined)
            throw new HostRuntimeEventError("command_invariant_conflict", "Unprotected workspace receipt cannot carry isolation evidence");
          if (protectedRetirement && (
            !protectedWorkspace || protectedRetirement.executionId !== protectedScope.execution_id ||
            state.getReceipt(receipt.commandId)?.phase !== "accepted" ||
            (receipt.phase === "completed"
              ? !protectedApplication || workspaceBody?.result?.quiescence !== "proved"
              : receipt.phase !== "rejected" || protectedRetirement.kind === "os_boot_changed")
          ))
            throw new HostRuntimeEventError("command_invariant_conflict", "Workspace retirement requires its own accepted command and terminal evidence");
          if (protectedWorkspace && !protectedRetirement && protectedScope.phase !== "retired" && (
            workspaceBody?.result?.quiescence === "proved" || workspaceBody?.workspacePhase === "rejected"
          ))
            throw new HostRuntimeEventError("command_invariant_conflict", "Settled protected workspace requires native retirement");
          if (protectedScope && receipt.phase === "completed") {
            const expectedDigest = protectedApplication?.appliedDigest ?? protectedScope.applied_digest;
            if (expectedDigest === null)
              throw new HostRuntimeEventError("command_invariant_conflict", "Protected completion requires its applied isolation evidence");
            const evidence = appliedEvidenceForEvent(protectedScope, receipt, eventInput, expectedDigest);
            if (protectedApplication) isolation.applyInTransaction(protectedApplication, evidence, protectedRetirement);
          } else if (protectedRetirement && protectedScope) {
            if (!matchesWorkspaceTerminal(protectedScope, receipt, eventInput))
              throw new HostRuntimeEventError("command_invariant_conflict", "Workspace rejection requires the original terminal event");
            isolation.retireInTransaction(protectedRetirement);
          } else if (
            protectedWorkspace &&
            receipt.phase === "rejected" &&
            protectedScope.phase === "retired" &&
            workspaceBody?.workspacePhase === "rejected"
          ) {
            if (!matchesWorkspaceTerminal(protectedScope, receipt, eventInput))
              throw new HostRuntimeEventError("command_invariant_conflict", "Workspace rejection requires the original terminal event");
          }
          const outputs = "workspaceOutputs" in eventInput ? eventInput.workspaceOutputs ?? [] : [];
          if (protectedWorkspace && receipt.phase === "completed" && protectedRetirement) {
            verifyWorkspaceOutputs(state, receipt, outputs);
            for (const output of outputs)
              appendRuntimeEventInTransaction(db, { limits, hostKey, bootId, now, input: output });
          } else if (outputs.length) {
            throw new HostRuntimeEventError("command_invariant_conflict", "Only retired workspace commands can publish staged outputs");
          }
          const event = appendRuntimeEventInTransaction(db, {
            limits,
            hostKey,
            bootId,
            now,
            input: eventInput,
            ...(protectedCreation ? { protectedCreateCommandId: receipt.commandId } : {}),
          });

          writeReceiptRow(db, {
            ...receipt,
            eventId: event.eventId,
            ...(receipt.phase === "accepted"
              ? { acceptedSequence: event.sequence }
              : {
                  terminalStreamId: event.streamId,
                  terminalSequence: event.sequence,
                }),
          });
          if (prior)
            db.prepare(`UPDATE command_receipts SET terminal_stream_id=?, terminal_sequence=?
              WHERE command_id=? AND event_id=?`).run(event.streamId, event.sequence, receipt.commandId, event.eventId);
          if (protectedRejection) {
            const quiescence = (receipt.body as {
              details?: { sessionCreateQuiescence?: { version?: number; process?: string } };
            } | null)?.details?.sessionCreateQuiescence;

            if (protectedScope.retirement_kind === "no_start" ||
                (quiescence?.version === 1 && quiescence.process === "terminated")) {
              // A prospective host session can bind credits before startup.
              // Verified no-start or drained teardown ends its exact producer.
              db.prepare(`UPDATE runtime_event_wallets SET session_ended=1
                WHERE wallet_id=? AND run_id=? AND assignment_id=? AND assignment_epoch=?`)
                .run(receipt.commandId, receipt.runId, receipt.assignmentId, receipt.epoch);
            }
          }
          settleReceiptBudget(db, receipt);
          if (receipt.kind === "workspace.checkpoint" || receipt.kind === "workspace.restore" || receipt.kind === "workspace.publish" || receipt.kind === "workspace.sync" ||
              (receipt.kind === "workspace.preserve" && receipt.phase === "rejected")) {
            const body = receipt.body as { workspacePhase?: unknown; workspaceTarget?: unknown };
            if ((body.workspacePhase === "completed" || body.workspacePhase === "rejected") && isWorkspaceGenerationTarget(body.workspaceTarget))
              db.prepare(`UPDATE workspace_execution_state SET operation_claim_id=NULL
                WHERE workspace_id=? AND generation=? AND operation_claim_id=?`)
                .run(body.workspaceTarget.handle, body.workspaceTarget.generation, receipt.commandId);
          }
          if (receipt.kind === "workspace.release") {
            const body = receipt.body as { workspacePhase?: unknown; workspaceTarget?: unknown; result?: { dispositionId?: string } };
            if (body.workspacePhase === "completed" && isWorkspaceGenerationTarget(body.workspaceTarget)) {
              const { handle, generation } = body.workspaceTarget;
              const owner = db.prepare(`UPDATE workspace_execution_state SET operation_claim_id=NULL
                WHERE workspace_id=? AND generation=? AND operation_claim_id=?`
              ).run(handle, generation, body.result?.dispositionId ?? null);
              const retained = state.getWorkspace(handle);
              if (retained && isolation.hasWorkspaceHold(workspaceIsolationKey(retained.realPath)))
                throw new SupervisorError("CONFLICT", "A protected process still owns the workspace release", {
                  details: { reason: "workspace_writer_active" },
                });
              const workspace = db.prepare(`UPDATE workspaces SET released_at=? WHERE id=? AND released_at IS NULL AND run_id=?`
              ).run(receipt.completedAt, handle, receipt.runId);
              if (owner.changes !== 1 || workspace.changes !== 1)
                throw new SupervisorError("FENCED", "The archive owner changed before settling release", {
                  details: { reason: "stale_workspace_claim" },
                });
            }
          }

          db.exec("COMMIT");
          notifyCapacity();
          notifyRuntimeEventListeners(event);

          return event;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          logAdmissionRefusal(receipt, admission, error);
          throw error;
        }
      });
    },
    nextRuntimeEventPosition() {
      const stream = ensureRuntimeEventStream(db, now);

      return { streamId: stream.stream_id, sequence: stream.next_sequence };
    },
    getRuntimeEventStreamId() {
      return ensureRuntimeEventStream(db, now).stream_id;
    },
    runtimeEventsAfter(streamId, afterSequence, limit = 500) {
      const stream = getRuntimeEventStream(db, streamId);
      const afterSortKey = afterSequence
        ? hostEventSequenceSortKey(parseHostEventSequence(afterSequence))
        : null;

      // An ABSENT cursor is not a lost cursor. The contract is explicit —
      // "Omission starts at the replay floor" — and every row at or below the
      // floor was deleted, so the retained page already IS the floor-forward
      // replay. Refusing omission wedged a manager with no durable watermark
      // against any host that had ever pruned, permanently and undiagnosably.
      if (
        stream.replay_floor_sequence !== null &&
        afterSequence !== null &&
        parseHostEventSequence(afterSequence) <
          parseHostEventSequence(stream.replay_floor_sequence)
      ) {
        throw new HostRuntimeEventError(
          "replay_floor_exceeded",
          `runtime event replay cursor ${afterSequence} is below the retained floor ${stream.replay_floor_sequence} on stream ${stream.stream_id}`,
        );
      }

      return runtimeEventPage(
        db,
        streamId,
        afterSortKey,
        validateRuntimeEventLimit(limit),
      );
    },
    runtimeEventsInRange(streamId, after, through, limit = 500) {
      const stream = ensureRuntimeEventStream(db, now);

      if (stream.stream_id !== streamId)
        return { state: "unavailable", reason: "stream_identity_changed" };
      const lower = parseHostEventSequence(after);
      const upper = parseHostEventSequence(through);

      // The caller may name a terminal the host has not emitted; answering
      // with whatever exists would read as a complete span.
      if (upper >= parseHostEventSequence(stream.next_sequence))
        return { state: "unavailable", reason: "beyond_emitted" };
      if (
        stream.replay_floor_sequence !== null &&
        lower < parseHostEventSequence(stream.replay_floor_sequence)
      )
        return { state: "unavailable", reason: "replay_floor_lost" };
      const events = runtimeEventPage(
        db,
        streamId,
        hostEventSequenceSortKey(lower),
        validateRuntimeEventLimit(limit),
        hostEventSequenceSortKey(upper),
      );
      const last = events.at(-1)?.sequence;

      // Rows above the floor and below the head are never deleted, so an empty
      // page here means the outbox lost rows it still promises to retain.
      if (last === undefined)
        throw new HostRuntimeEventError(
          "stream_corrupt",
          `runtime event span (${after}, ${through}] has no retained rows on stream ${streamId}`,
        );

      return last === through
        ? { state: "complete", nextAfter: null, events }
        : { state: "partial", nextAfter: last, events };
    },
    pendingRuntimeEvents(streamId, limit = 500) {
      const stream = getRuntimeEventStream(db, streamId);

      return runtimeEventPage(
        db,
        streamId,
        stream.acknowledged_sort_key,
        validateRuntimeEventLimit(limit),
      );
    },
    hasRuntimeEventsAfter(streamId, sequence) {
      getRuntimeEventStream(db, streamId);

      return (
        db
          .prepare(
            "SELECT 1 FROM runtime_event_outbox WHERE stream_id = ? AND sequence_sort_key > ? LIMIT 1",
          )
          .get(
            streamId,
            hostEventSequenceSortKey(parseHostEventSequence(sequence)),
          ) !== undefined
      );
    },
    ackRuntimeEvents(streamId, throughSequence) {
      return storage.write(() => {
        const through = parseHostEventSequence(throughSequence);
        const nowIso = now().toISOString();

        db.exec("BEGIN IMMEDIATE");

        try {
          const stream = getRuntimeEventStream(db, streamId);

          const next = parseHostEventSequence(stream.next_sequence);
          const acknowledged = stream.acknowledged_through
            ? parseHostEventSequence(stream.acknowledged_through)
            : -1n;

          if (through <= acknowledged) {
            db.exec("COMMIT");

            return acknowledged.toString();
          }

          if (through >= next) {
            throw new HostRuntimeEventError(
              "ack_beyond_emitted",
              `runtime event acknowledgement ${through.toString()} is not a contiguous emitted prefix for ${streamId}`,
            );
          }

          const rows = db
            .prepare(
              `SELECT sequence FROM runtime_event_outbox
             WHERE stream_id = ? AND sequence_sort_key > ? AND sequence_sort_key <= ?
             ORDER BY sequence_sort_key ASC`,
            )
            .iterate(
              streamId,
              hostEventSequenceSortKey(acknowledged),
              hostEventSequenceSortKey(through),
            ) as IterableIterator<{ sequence: string }>;

          let expected = acknowledged + 1n;

          for (const row of rows) {
            if (parseHostEventSequence(row.sequence) !== expected) {
              throw new HostRuntimeEventError(
                "ack_not_contiguous",
                `runtime event acknowledgement ${through.toString()} is not contiguous for ${streamId}`,
              );
            }
            expected += 1n;
          }

          if (expected !== through + 1n) {
            throw new HostRuntimeEventError(
              "ack_not_contiguous",
              `runtime event acknowledgement ${through.toString()} is not contiguous for ${streamId}`,
            );
          }

          const throughText = through.toString();
          const throughSortKey = hostEventSequenceSortKey(through);

          const firstSortKey = hostEventSequenceSortKey(acknowledged + 1n);

          db.prepare(
            `UPDATE runtime_event_streams
           SET acknowledged_through = ?, acknowledged_sort_key = ?, updated_at = ?
           WHERE stream_id = ?`,
          ).run(throughText, throughSortKey, nowIso, streamId);
          recordRuntimeEventAck(db, {
            streamId,
            firstSortKey,
            throughSortKey,
            acknowledgedAt: nowIso,
          });
          // Mark private operational integrity snapshots acknowledged ONLY after Web
          // has durably committed the corresponding outbox events and sent /runtime-events/ack.
          db.prepare(
            `UPDATE operational_integrity_snapshots
             SET acked_at = COALESCE(acked_at, ?)
             WHERE deleted_at IS NULL
               AND acked_at IS NULL
               AND (
                 id IN (
                   SELECT oic.snapshot_id
                   FROM runtime_event_outbox e
                   JOIN command_receipts r ON r.event_id = e.event_id
                   JOIN operational_integrity_commands oic ON oic.command_id = r.command_id
                   WHERE e.stream_id = ?
                     AND e.sequence_sort_key >= ?
                     AND e.sequence_sort_key <= ?
                     AND oic.snapshot_id IS NOT NULL
                 )
                 OR EXISTS (
                   SELECT 1
                   FROM operational_integrity_snapshots primary_snap
                   JOIN operational_integrity_commands oic ON oic.snapshot_id = primary_snap.id
                   JOIN command_receipts r ON r.command_id = oic.command_id
                   JOIN runtime_event_outbox e ON e.event_id = r.event_id
                   WHERE e.stream_id = ?
                     AND e.sequence_sort_key >= ?
                     AND e.sequence_sort_key <= ?
                     AND primary_snap.workspace_id = operational_integrity_snapshots.workspace_id
                     AND primary_snap.workspace_generation = operational_integrity_snapshots.workspace_generation
                     AND primary_snap.generation = operational_integrity_snapshots.generation
                 )
               )`,
          ).run(
            nowIso,
            streamId,
            firstSortKey,
            throughSortKey,
            streamId,
            firstSortKey,
            throughSortKey,
          );
          db.exec("COMMIT");

          notifyCapacity();
          void state.operationalIntegrity
            .reclaimAllReleasedWorkspaceSnapshots()
            .catch(() => {});

          return throughText;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    runtimeEventOutboxStats() {
      const stats = runtimeEventOutboxStats(
        db,
        ensureRuntimeEventStream(db, now).stream_id,
      );

      return {
        ...stats,
        budget: {
          ...stats.budget,
          pressured: constrained(
            stats.budget,
            runtimeFileBudgetSnapshot(db).pressured,
          ),
        },
      };
    },
    maxReservableFrameCount() {
      const budget = outboxBudgetSnapshot(db);

      if (budget.pressured) return 1;
      const remainingHard =
        limits.eventHardRows -
        budget.regular.retainedCount -
        budget.reservedRegularRows;
      const remainingSoft =
        limits.eventSoftRows -
        budget.regular.unacknowledgedCount -
        budget.reservedRegularRows;
      const availableRows = Math.min(remainingHard, remainingSoft);

      return Math.max(1, Math.floor(availableRows / FRAME_EVENT_ROWS));
    },
    runtimeEventHealthSnapshot() {
      const streamId = ensureRuntimeEventStream(db, now).stream_id;

      return {
        ...runtimeEventHealthSnapshot(db, streamId, now(), log),
        // Recomputed on read, physical first as in admission: a cached answer
        // could keep a healed host fenced forever, since a fenced manager
        // sends nothing that would re-evaluate it.
        newWorkRefusedBy: canAdmitPhysical()
          ? outboxRefusesNewWork(db, limits)
          : "physical",
      };
    },
    pruneAcknowledgedRuntimeEvents(olderThan, options) {
      const mode = options?.mode ?? "grace";

      return storage.write(() => {
        // Retained-pressure mode has no age cutoff: any confirmed-ACKed row is
        // eligible (ADR-183 D3), inside an open prompt's span too — the manager
        // reads a span's ACKed prefix from its own canonical events (ADR-184).
        const cutoff =
          mode === "retained_pressure"
            ? null
            : new Date(
                Math.min(
                  olderThan.getTime(),
                  now().getTime() - limits.eventAckGraceMs,
                ),
              ).toISOString();

        db.exec("BEGIN IMMEDIATE");
        try {
          const stream = ensureRuntimeEventStream(db, now);
          const candidates = db
            .prepare(
              `SELECT e.sequence, e.sequence_sort_key, e.encoded_bytes,
            ${RUNTIME_EVENT_ACK_TIMESTAMP_SQL} AS acknowledged_at
          FROM runtime_event_outbox e WHERE e.stream_id = ? ORDER BY e.sequence_sort_key ASC LIMIT 100`,
            )
            .all(stream.stream_id) as Array<{
            sequence: string;
            sequence_sort_key: string;
            encoded_bytes: number;
            acknowledged_at: string | null;
          }>;
          let bytes = 0;
          let count = 0;
          let last: { sequence: string; sequence_sort_key: string } | undefined;

          // The floor stays a contiguous prefix: the walk stops at the first
          // row it may not delete, and the floor is the last row it did.
          for (const row of candidates) {
            if (
              row.acknowledged_at === null ||
              (cutoff !== null && row.acknowledged_at >= cutoff) ||
              bytes + row.encoded_bytes > MAX_RUNTIME_EVENT_BYTES
            )
              break;
            bytes += row.encoded_bytes;
            count += 1;
            last = row;
          }
          if (!last) {
            db.exec("COMMIT");

            return 0;
          }
          db.prepare(
            `UPDATE runtime_event_streams SET replay_floor_sequence = ?, replay_floor_sort_key = ?, updated_at = ?
          WHERE stream_id = ?`,
          ).run(
            last.sequence,
            last.sequence_sort_key,
            now().toISOString(),
            stream.stream_id,
          );
          const result = db
            .prepare(
              "DELETE FROM runtime_event_outbox WHERE stream_id = ? AND sequence_sort_key <= ?",
            )
            .run(stream.stream_id, last.sequence_sort_key);

          if (Number(result.changes) !== count)
            throw new HostRuntimeEventError(
              "stream_corrupt",
              "pruned runtime event prefix did not match its bounded page",
            );
          db.prepare(
            "DELETE FROM runtime_event_ack_ranges WHERE stream_id = ? AND through_sort_key <= ?",
          ).run(stream.stream_id, last.sequence_sort_key);
          db.exec("COMMIT");
          notifyCapacity();

          return count;
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          throw error;
        }
      });
    },
    runtimeEventPruneState() {
      const stream = ensureRuntimeEventStream(db, now);
      const regular = outboxBudgetSnapshot(db).regular;
      const oldest = db
        .prepare(
          `SELECT created_at FROM runtime_event_outbox WHERE stream_id = ?
          ORDER BY sequence_sort_key ASC LIMIT 1`,
        )
        .get(stream.stream_id) as { created_at: string } | undefined;

      return {
        retainedCount: regular.retainedCount,
        retainedBytes: regular.retainedBytes,
        unacknowledgedCount: regular.unacknowledgedCount,
        acknowledgedThrough: stream.acknowledged_through,
        oldestRetainedCreatedAt: oldest?.created_at ?? null,
      };
    },
    subscribeRuntimeEvents(listener) {
      runtimeEventListeners.add(listener);

      return () => runtimeEventListeners.delete(listener);
    },
    close() {
      db.close();
    },
  };

  log?.info(
    {
      hostKey,
      bootId,
      stateDir: stateDir ?? ":memory:",
      pinned: Boolean(opts.pinnedKey?.trim()),
      retainedReceipts: state.retainedReceiptCount(),
    },
    "execution-host-identity",
  );
  if (stateDirReal) {
    try {
      inventoryRuntimeFiles({
        db,
        objectRoot: path.join(stateDirReal, "runtime-objects"),
        limits,
        write: storage.write,
      });
    } catch (error) {
      throw new HostRuntimeEventError(
        "runtime_storage_unavailable",
        "runtime file startup inventory failed; preserve files and repair storage before restarting",
        { cause: error },
      );
    }
  }

  return state;
}

type RuntimeEventStreamDbRow = {
  stream_id: string;
  next_sequence: string;
  acknowledged_through: string | null;
  acknowledged_sort_key: string | null;
  replay_floor_sequence: string | null;
  replay_floor_sort_key: string | null;
};

function getRuntimeEventStream(
  db: DatabaseSync,
  streamId: string,
): RuntimeEventStreamDbRow {
  const streams = db
    .prepare(
      `SELECT stream_id, next_sequence, acknowledged_through, acknowledged_sort_key,
              replay_floor_sequence, replay_floor_sort_key
       FROM runtime_event_streams ORDER BY created_at ASC`,
    )
    .all() as RuntimeEventStreamDbRow[];

  if (streams.length !== 1 || streams[0]?.stream_id !== streamId) {
    throw new HostRuntimeEventError(
      "stream_identity_conflict",
      `runtime event stream ${streamId} is not the current host stream`,
    );
  }

  return streams[0];
}

function ensureRuntimeEventStream(
  db: DatabaseSync,
  now: () => Date,
): RuntimeEventStreamDbRow {
  const existing = db
    .prepare(
      `SELECT stream_id, next_sequence, acknowledged_through, acknowledged_sort_key,
              replay_floor_sequence, replay_floor_sort_key
       FROM runtime_event_streams ORDER BY created_at ASC`,
    )
    .all() as RuntimeEventStreamDbRow[];

  if (existing.length > 1) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "execution host has more than one runtime event stream",
    );
  }
  if (existing[0]) return existing[0];

  const streamId = randomUUID();
  const createdAt = now().toISOString();

  db.prepare(
    `INSERT INTO runtime_event_streams
       (stream_id, next_sequence, acknowledged_through, acknowledged_sort_key,
        replay_floor_sequence, replay_floor_sort_key, created_at, updated_at)
     VALUES (?, '0', NULL, NULL, NULL, NULL, ?, ?)`,
  ).run(streamId, createdAt, createdAt);

  return getRuntimeEventStream(db, streamId);
}

function runtimeEventOutboxStats(
  db: DatabaseSync,
  streamId: string,
): RuntimeEventOutboxStats {
  const stream = getRuntimeEventStream(db, streamId);
  const budget = outboxBudgetSnapshot(db);
  const partitions = [budget.regular, budget.control, budget.emergency];

  return {
    budget,
    streamId,
    acknowledgedThrough: stream.acknowledged_through,
    replayFloor: stream.replay_floor_sequence,
    unacknowledgedCount: partitions.reduce(
      (sum, item) => sum + item.unacknowledgedCount,
      0,
    ),
    unacknowledgedBytes: partitions.reduce(
      (sum, item) => sum + item.unacknowledgedBytes,
      0,
    ),
    retainedCount: partitions.reduce(
      (sum, item) => sum + item.retainedCount,
      0,
    ),
    retainedBytes: partitions.reduce(
      (sum, item) => sum + item.retainedBytes,
      0,
    ),
  };
}

function runtimeEventHealthSnapshot(
  db: DatabaseSync,
  streamId: string,
  observedAt: Date,
  log: Logger | undefined,
): Omit<RuntimeEventHealthSnapshot, "newWorkRefusedBy"> {
  getRuntimeEventStream(db, streamId);
  const row = db.prepare(RUNTIME_EVENT_HEALTH_SNAPSHOT_SQL).get() as
    RuntimeEventHealthSnapshotDbRow | undefined;

  if (row === undefined || row.stream_id !== streamId) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event health snapshot did not resolve current stream ${streamId}`,
    );
  }
  if (
    !Number.isSafeInteger(row.unacknowledged_count) ||
    row.unacknowledged_count < 0 ||
    !Number.isSafeInteger(row.retained_count) ||
    row.retained_count < 0 ||
    row.unacknowledged_count > row.retained_count ||
    ![0, 1].includes(row.pressured)
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event health counters are inconsistent for stream ${streamId}`,
    );
  }

  const nextSequence = parseHostEventSequence(row.next_sequence);
  const headSequence =
    nextSequence === 0n ? null : (nextSequence - 1n).toString();
  const oldestCreatedAt = row.oldest_unacknowledged_created_at;

  if (
    (row.unacknowledged_count === 0 && oldestCreatedAt !== null) ||
    (row.unacknowledged_count > 0 && oldestCreatedAt === null)
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event health age is inconsistent for stream ${streamId}`,
    );
  }

  let oldestUnacknowledgedAgeMs: number | null = null;

  if (oldestCreatedAt !== null) {
    const createdAtMs = Date.parse(oldestCreatedAt);
    const observedAtMs = observedAt.getTime();

    if (!Number.isFinite(createdAtMs) || !Number.isFinite(observedAtMs)) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        `runtime event health timestamp is invalid for stream ${streamId}`,
      );
    }
    const ageMs = observedAtMs - createdAtMs;

    if (ageMs < 0) {
      log?.warn(
        { streamId, observedAt: observedAt.toISOString(), oldestCreatedAt },
        "runtime-event-health-clock-regressed",
      );
    }
    oldestUnacknowledgedAgeMs = Math.max(0, ageMs);
  }

  return {
    streamId,
    headSequence,
    unacknowledgedCount: row.unacknowledged_count,
    retainedCount: row.retained_count,
    pressured: row.pressured === 1,
    oldestUnacknowledgedAgeMs,
    pressure: runtimeEventPressureEpisode(row, streamId),
  };
}

function runtimeEventPressureEpisode(
  row: RuntimeEventHealthSnapshotDbRow,
  streamId: string,
): RuntimeEventPressureEpisode | null {
  if (row.pressured !== 1) return null;
  if (
    row.since_ms === null ||
    row.unacknowledged_count_at_start === null ||
    row.unacknowledged_bytes_at_start === null ||
    !Number.isSafeInteger(row.since_ms)
  ) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event pressure episode is incomplete for stream ${streamId}`,
    );
  }

  return {
    since: new Date(row.since_ms).toISOString(),
    unacknowledgedCountAtStart: row.unacknowledged_count_at_start,
    unacknowledgedBytesAtStart: row.unacknowledged_bytes_at_start,
    episodes: row.episodes,
  };
}

function hasIsolationApplication(body: unknown): boolean {
  return typeof body === "object" && body !== null && Object.hasOwn(body, "isolationApplied");
}

function appendRuntimeEventInTransaction(
  db: DatabaseSync,
  args: {
    hostKey: string;
    bootId: string;
    now: () => Date;
    input: OutboxEventInput;
    limits: RuntimeLimits;
    protectedCreateCommandId?: string;
  },
): HostRuntimeEventRow {
  const { draft } = args.input;
  if (draft.eventType === "session.created") {
    const creator = "createdByCommandId" in draft.payload &&
      typeof draft.payload.createdByCommandId === "string"
      ? draft.payload.createdByCommandId
      : null;

    if (
      creator !== args.protectedCreateCommandId && (
        hasIsolationApplication(draft.payload) || db.prepare(`
          SELECT 1 FROM isolation_process_scopes WHERE owner_kind='acp_session' AND command_id=?
          UNION ALL
          SELECT 1 FROM session_process_obligations p
          JOIN isolation_process_scopes s ON s.session_process_command_id=p.command_id
          WHERE p.host_session_id=? LIMIT 1
        `).get(creator, draft.hostSessionId)
      )
    )
      throw new HostRuntimeEventError(
        "command_invariant_conflict", "Protected ACP creation requires its completed receipt",
      );
  }

  const stream = ensureRuntimeEventStream(db, args.now);
  const sequence = parseHostEventSequence(stream.next_sequence);

  if (sequence > MAX_HOST_EVENT_SEQUENCE) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      `runtime event stream ${stream.stream_id} exhausted its sequence space`,
    );
  }

  const sequenceText = sequence.toString();
  const identity = {
    hostKey: args.hostKey,
    hostBootId: args.bootId,
    streamId: stream.stream_id,
    sequence: sequenceText,
  };
  const envelope = draft.eventType === "workspace.command.terminal"
    ? {
        ...identity,
        envelopeVersion: 2,
        eventId: deterministicRuntimeEventId(identity),
        eventType: draft.eventType,
        occurredAt: draft.occurredAt,
        payloadSchema: "maister.workspace.command.terminal.v1",
        payload: draft.payload,
      }
    : buildRuntimeEventEnvelope({ ...identity, draft });
  const envelopeJson = JSON.stringify(envelope);
  const encodedBytes = Buffer.byteLength(envelopeJson, "utf8");
  const partition = spendEventCapacity(db, args.limits, {
    funding: args.input.funding ?? { partition: "regular" },
    encodedBytes,
    runId: args.input.draft.runId,
    assignmentId: args.input.draft.assignmentId,
    assignmentEpoch: args.input.draft.assignmentEpoch,
  });

  const createdAt = args.now().toISOString();

  db.prepare(
    `INSERT INTO runtime_event_outbox
       (stream_id, sequence, sequence_sort_key, event_id, envelope_json, encoded_bytes,
        occurred_at, acknowledged_at, created_at, budget_partition)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(
    stream.stream_id,
    sequenceText,
    hostEventSequenceSortKey(sequence),
    envelope.eventId,
    envelopeJson,
    encodedBytes,
    envelope.occurredAt,
    createdAt,
    partition,
  );
  db.prepare(
    "UPDATE runtime_event_streams SET next_sequence = ?, updated_at = ? WHERE stream_id = ?",
  ).run((sequence + 1n).toString(), createdAt, stream.stream_id);

  if (
    args.input.funding?.partition === "control" &&
    args.input.draft.hostSessionId &&
    ["session.exited", "session.crashed"].includes(args.input.draft.eventType)
  ) {
    markProducerEnded(
      db,
      args.input.funding.walletId,
      args.input.draft.hostSessionId,
    );
  }

  return {
    streamId: stream.stream_id,
    sequence: sequenceText,
    eventId: envelope.eventId,
    envelope,
    encodedBytes,
    occurredAt: envelope.occurredAt,
    acknowledgedAt: null,
    createdAt,
  };
}

const RECEIPT_COLUMNS =
  "command_id, run_id, kind, assignment_id, epoch, host_session_id, request_digest, request_schema, request_version, host_key, accepted_sequence, terminal_stream_id, terminal_sequence, event_id, phase, http_status, body_json, received_at, completed_at";

type CommandReceiptDbRow = {
  command_id: string;
  run_id: string;
  kind: string;
  assignment_id: string | null;
  epoch: number;
  host_session_id: string | null;
  request_digest: string | null;
  request_schema: string | null;
  request_version: 1 | 2;
  host_key: string | null;
  accepted_sequence: string | null;
  terminal_stream_id: string | null;
  terminal_sequence: string | null;
  event_id: string | null;
  phase: ReceiptPhase;
  http_status: number;
  body_json: string;
  received_at: string;
  completed_at: string | null;
};

function toCommandReceiptRow(row: CommandReceiptDbRow): CommandReceiptRow {
  return {
    commandId: row.command_id,
    runId: row.run_id,
    kind: row.kind,
    assignmentId: row.assignment_id,
    epoch: Number(row.epoch),
    hostSessionId: row.host_session_id,
    requestDigest: row.request_digest,
    requestSchema: row.request_schema,
    requestVersion: row.request_version,
    hostKey: row.host_key,
    acceptedSequence: row.accepted_sequence,
    terminalStreamId: row.terminal_stream_id,
    terminalSequence: row.terminal_sequence,
    eventId: row.event_id,
    phase: row.phase,
    httpStatus: Number(row.http_status),
    body: JSON.parse(row.body_json) as unknown,
    receivedAt: row.received_at,
    completedAt: row.completed_at,
  };
}

function writeReceiptRow(db: DatabaseSync, row: CommandReceiptRow): void {
  const bodyJson = JSON.stringify(row.body ?? {});

  if (Buffer.byteLength(bodyJson, "utf8") > MAX_RECEIPT_BODY_BYTES)
    throw new HostRuntimeEventError(
      "command_invariant_conflict",
      "command receipt exceeds the 2 MiB durable response bound",
    );
  db.prepare(
    `INSERT INTO command_receipts
       (command_id, run_id, kind, assignment_id, epoch, host_session_id, request_digest, request_schema, request_version, host_key, accepted_sequence, terminal_stream_id, terminal_sequence, event_id, phase, http_status, body_json, received_at, completed_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT (command_id) DO UPDATE SET
       assignment_id = COALESCE(command_receipts.assignment_id, excluded.assignment_id),
       host_session_id = COALESCE(command_receipts.host_session_id, excluded.host_session_id),
       request_digest = COALESCE(command_receipts.request_digest, excluded.request_digest),
       accepted_sequence = COALESCE(command_receipts.accepted_sequence, excluded.accepted_sequence),
       terminal_stream_id = COALESCE(command_receipts.terminal_stream_id, excluded.terminal_stream_id),
       terminal_sequence = COALESCE(command_receipts.terminal_sequence, excluded.terminal_sequence),
       event_id = excluded.event_id,
       phase = excluded.phase,
       http_status = excluded.http_status,
       body_json = excluded.body_json,
       completed_at = excluded.completed_at`,
  ).run(
    row.commandId,
    row.runId,
    row.kind,
    row.assignmentId,
    row.epoch,
    row.hostSessionId,
    row.requestDigest,
    row.requestSchema ?? null,
    row.requestVersion ?? 1,
    row.hostKey ?? null,
    row.acceptedSequence ?? null,
    row.terminalStreamId ?? null,
    row.terminalSequence ?? null,
    row.eventId,
    row.phase,
    row.httpStatus,
    bodyJson,
    row.receivedAt,
    row.completedAt,
  );
  if (row.kind === "workspace.attachment-capture" && (row.phase === "completed" || row.phase === "rejected"))
    db.prepare(`UPDATE workspace_execution_state SET operation_claim_id=NULL
      WHERE operation_claim_id=? AND workspace_id IN (SELECT id FROM workspaces WHERE run_id=?)`)
      .run(row.commandId, row.runId);
}

function auditRuntimeEventState(db: DatabaseSync): void {
  for (const partition of ["regular", "control", "emergency"] as const) {
    const actual = db
      .prepare(
        `SELECT COUNT(*) AS count, COALESCE(SUM(encoded_bytes), 0) AS bytes,
      COALESCE(SUM(e.sequence_sort_key > COALESCE(s.acknowledged_sort_key, '')), 0) AS pending_count,
      COALESCE(SUM(CASE WHEN e.sequence_sort_key > COALESCE(s.acknowledged_sort_key, '') THEN encoded_bytes ELSE 0 END), 0) AS pending_bytes
      FROM runtime_event_outbox e JOIN runtime_event_streams s ON s.stream_id = e.stream_id WHERE budget_partition = ?`,
      )
      .get(partition) as {
      count: number;
      bytes: number;
      pending_count: number;
      pending_bytes: number;
    };
    const stored = outboxBudgetSnapshot(db)[partition];

    if (
      actual.count !== stored.retainedCount ||
      actual.bytes !== stored.retainedBytes ||
      actual.pending_count !== stored.unacknowledgedCount ||
      actual.pending_bytes !== stored.unacknowledgedBytes
    ) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event budget does not match its retained rows",
      );
    }
  }
  const streams = db
    .prepare(
      `SELECT stream_id, next_sequence, acknowledged_through, acknowledged_sort_key,
              replay_floor_sequence, replay_floor_sort_key
       FROM runtime_event_streams ORDER BY created_at ASC`,
    )
    .all() as RuntimeEventStreamDbRow[];

  if (streams.length > 1) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "execution host has more than one runtime event stream",
    );
  }
  const stream = streams[0];

  if (!stream) return;

  const next = parseHostEventSequence(stream.next_sequence);
  const acknowledged = stream.acknowledged_through
    ? parseHostEventSequence(stream.acknowledged_through)
    : -1n;
  const replayFloor = stream.replay_floor_sequence
    ? parseHostEventSequence(stream.replay_floor_sequence)
    : -1n;

  if (replayFloor > acknowledged || acknowledged >= next) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime event stream watermark relation is invalid",
    );
  }

  const invalid = db
    .prepare(
      `SELECT 1 FROM runtime_event_outbox
    WHERE encoded_bytes > ? OR length(CAST(envelope_json AS BLOB)) <> encoded_bytes LIMIT 1`,
    )
    .get(MAX_RUNTIME_EVENT_BYTES);

  if (invalid)
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime event encoded length is invalid",
    );
  const rows = db
    .prepare(
      `SELECT stream_id, sequence, event_id, envelope_json, encoded_bytes, occurred_at,
              ${RUNTIME_EVENT_ACK_TIMESTAMP_SQL} AS acknowledged_at, created_at
       FROM runtime_event_outbox e WHERE stream_id = ? ORDER BY sequence_sort_key ASC`,
    )
    .iterate(stream.stream_id) as IterableIterator<RuntimeEventOutboxDbRow>;
  let expected = replayFloor + 1n;

  for (const row of rows) {
    const sequence = parseHostEventSequence(row.sequence);

    if (sequence !== expected || sequence >= next) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event outbox sequences are not contiguous",
      );
    }
    const envelope = RuntimeEventWireEnvelopeSchema.parse(
      JSON.parse(row.envelope_json),
    );

    if (
      envelope.streamId !== stream.stream_id ||
      envelope.sequence !== row.sequence ||
      envelope.eventId !== row.event_id ||
      envelope.occurredAt !== row.occurred_at ||
      Buffer.byteLength(row.envelope_json, "utf8") !== Number(row.encoded_bytes)
    ) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event outbox envelope does not match its indexed fields",
      );
    }
    if (sequence <= acknowledged !== (row.acknowledged_at !== null)) {
      throw new HostRuntimeEventError(
        "stream_corrupt",
        "runtime event acknowledgement markers are inconsistent",
      );
    }
    expected += 1n;
  }

  if (expected !== next) {
    throw new HostRuntimeEventError(
      "stream_corrupt",
      "runtime event stream next sequence has an unrecoverable gap",
    );
  }
}
