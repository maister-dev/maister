import type { Logger } from "pino";
import type {
  CompanyBindingOutcome,
  CompanyBindingRequest,
} from "../../../runtime/execution-host-company-binding";
import type {
  ProjectBindingOutcome,
  ProjectBindingUpdate,
} from "../../../runtime/execution-host-project-binding";
import type {
  WorkspacePrepareInput,
  WorkspaceTerminalPayload,
} from "../../../runtime/workspace-prepare";
import type {
  IsolationMcpFacadeReservation,
  IsolationMcpFacadeStore,
} from "../isolation-mcp-facade-store";
import type {
  IsolationApplication,
  IsolationProcessScope,
  IsolationRegistration,
  IsolationReservation,
  IsolationRetirement,
  IsolationStore,
} from "../isolation-store";
import type { ProtectedSessionHomeStore } from "../protected-session-home-store";
import type { NewWorkRefusal } from "../host-runtime-errors";
import type { projectReceiptStore } from "../non-run-receipts";
import type { OperationalIntegrityStore } from "../operational-integrity-store";
import type { OutboxBudgetSnapshot, ReceiptAdmission } from "../outbox-budget";
import type { EventFunding } from "../outbox-budget";
import type {
  RuntimeFileBudgetSnapshot,
  RuntimeFileFunding,
  RuntimeFileRow,
} from "../runtime-file-budget";
import type { RuntimeEventDraft } from "../runtime-events";
import type { RuntimeLimits } from "../runtime-limits";
import type { SqliteStorageSnapshot } from "../sqlite-storage";
import type { WorkspaceFileRoots } from "../workspace-file-root";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { EXECUTION_HOST_KEY_PATTERN } from "../../../runtime/execution-host-address";
import { HostRuntimeEventError } from "../host-runtime-errors";

export { HostRuntimeEventError };

// ADR-166 D1/D3/D6/D7: the supervisor-private execution-host state store. One
// node:sqlite file holds the durable half of the host contract — its identity,
// the per-run fence high-water, adopted-workspace handles, and command
// receipts. The web tier never reads it.

export const HOST_KEY_PATTERN = EXECUTION_HOST_KEY_PATTERN;
export const HOST_STATE_FILE = "state.sqlite";
export const EXECUTION_HOST_PROTOCOL_VERSION = 1;
// `PRAGMA user_version` of the state file; bumped with every migration.
export const HOST_STATE_SCHEMA_VERSION = 34;

export const RUNTIME_EVENT_PRUNE_INTERVAL_MS = 60 * 60 * 1_000;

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

export function keyPrefix(key: string): string {
  return key.slice(0, 8);
}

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
  const body = row.body as {
    workspacePhase?: string;
    result?: { quiescence?: string };
  };

  return (
    (row.phase === "rejected" && body.workspacePhase === "indeterminate") ||
    ((row.kind === "workspace.run" || row.kind === "workspace.cancel") &&
      row.phase === "completed" &&
      body.workspacePhase === "completed" &&
      body.result?.quiescence === "uncertain")
  );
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

export type WorkspaceTerminalDraft = {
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

export type WorkspaceTerminalInput =
  AppendRuntimeEventInput<WorkspaceTerminalDraft> & {
    workspaceOutputs?: readonly AppendRuntimeEventInput[];
  };
export type OutboxEventInput = AppendRuntimeEventInput | WorkspaceTerminalInput;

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

export type RuntimeEventHealthSnapshotDbRow = {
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

export type HostCompanyBindingRow = Readonly<{
  companyId: string;
  revision: number;
  digest: string;
  appliedAt: string;
  removedAt: string | null;
}>;

export type ActiveProjectBinding = Readonly<{
  grantRevision: string;
  sourceRevision: string;
  locator: string;
  digest: string;
}>;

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
  getActiveProjectBinding(
    repositoryId: string,
  ): ActiveProjectBinding | undefined;
  boundRepository(
    projectId: string,
    grant: string,
    source: string,
  ): string | undefined;
  countProjectRepositories(): number;
  applyCompanyBinding(request: CompanyBindingRequest): CompanyBindingOutcome;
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
  workspacePreparationBaseline(
    handle: string,
    generation: number,
  ): string | null;
  workspacePreparationProjectBindingDigest(
    handle: string,
    generation: number,
  ): string | null;
  journalWorkspaceRemoval(
    commandId: string,
    dispositionId: string,
    proof: string,
  ): void;
  recordWorkspaceInput(
    id: string,
    generation: number,
    digest: string,
    mode: WorkspacePrepareInput["mode"],
  ): void;
  recordWorkspaceMaterialization(
    id: string,
    generation: number,
    digest: string,
  ): void;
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
  recordWorkspacePreparationStop(
    commandId: string,
    requestDigest: string,
  ): void;
  recordWorkspaceWorkloadRetirement(commandId: string, group: number): void;
  pinCheckpointCommit(commandId: string, snapshot: string): boolean;
  claimWorkspaceGitOperation(
    input: Readonly<{
      commandId: string;
      runId: string;
      assignmentId: string;
      assignmentEpoch: number;
      handle: string;
      generation: number;
      physicalKey: string;
      retainedFence?: number;
      disposition?:
        "archive" | "clean_verified" | "empty_verified" | "diagnostic_archive";
      requireExclusiveHandle?: true;
    }>,
  ): boolean;
  isWorkspaceWorkloadCancelled(
    input: Readonly<{
      commandId: string;
      runId: string;
      assignmentId: string;
      assignmentEpoch: number;
      handle: string;
      generation: number;
    }>,
  ): boolean;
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
  // One bounded page (<= 100 rows / 1 MiB). `grace` prunes rows ACKed before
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

export type BoundedPrunerPass = Readonly<{
  mode: RuntimeEventPruneMode;
  pruned: number;
  pages: number;
}>;

export type BoundedPruner = {
  kick(mode: RuntimeEventPruneMode): void;
  stop(): void;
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
