import type { IsolationApplied, IsolationIntent, IsolationRetirement } from "./execution-isolation.ts";
import type {
  RecoveryCheckpointPayload,
  RecoveryRestorePayload,
} from "./workspace-recovery.ts";
import { createHash } from "node:crypto";

import { canonicalCommandJson } from "./command-json.ts";
import { EXECUTION_HOST_KEY_PATTERN } from "./execution-host-address.ts";
import { branchNameViolation } from "./git-branch.ts";
import {
  WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
  WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
  isWorkspaceRetainedIntegrityOwner,
  type WorkspaceIntegrityRequest,
  type WorkspaceIntegrityResult,
  type WorkspaceRetainedIntegrityOwner,
} from "./operational-workspace.ts";
import { GIT_OBJECT_ID } from "./wait-head.ts";

export const WORKSPACE_COMMAND_SCHEMA = "maister.workspace.command.request.v1";

export type WorkspaceOperationalBranch = Readonly<{
  ref: string;
  exclusive: true;
}>;

export type WorkspacePrepareInput =
  | Readonly<{
      mode: "ownWorktree";
      repositoryId: string;
      commit: string;
      inputDigest: string;
      branch?: WorkspaceOperationalBranch;
      retainedRef?: string;
    }>
  | Readonly<{
      mode: "readOnlyCheckout";
      repositoryId: string;
      commit: string;
      inputDigest: string;
    }>
  | Readonly<{
      mode: "sharedWorktree";
      parentHandle: string;
      parentGeneration: number;
      inputDigest: string;
    }>
  | Readonly<{
      mode: "directory";
      directoryProfileId: string;
      inputDigest: string;
    }>
  | Readonly<{ mode: "emptyDirectory"; inputDigest: string; companyId?: string }>;

export type WorkspaceAssignmentOwner = Readonly<{
  kind: "assignment";
  hostKey: string;
  runId: string;
  assignmentId: string;
  assignmentEpoch: number;
}>;

export type WorkspacePrepareRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{
    id: string;
    kind: "workspace.prepare";
    issuedAt: string;
  }>;
  owner: WorkspaceAssignmentOwner;
  payload: WorkspacePrepareInput;
}>;

export type WorkspaceInputObject = Readonly<{
  objectId: string;
  sha256: string;
}>;
export type WorkspaceDiffQuery = Readonly<{
  generation: number;
  base?: string;
  head?: string;
  checkpointId?: string;
  format?: "review";
}>;
export type WorkspaceGitReviewFile = Readonly<{
  path: string;
  oldPath?: string;
  status: "A" | "C" | "D" | "M" | "R" | "T";
  additions: number;
  deletions: number;
  binary: boolean;
}>;
export type WorkspaceGitReview = Readonly<{
  baseCommit: string;
  worktreeTree: string;
  patch: string;
  files: WorkspaceGitReviewFile[];
}>;
export type WorkspaceMediaEvidence = Readonly<{
  generation: number;
  object: WorkspaceInputObject;
  baseCommit: string;
  sourceWitness: string;
}>;
export type WorkspaceChangeSummaryQuery = Readonly<{
  generation: number;
  base?: string;
  checkpointId?: string;
  fingerprint?: "review" | "restart" | "current" | "writable";
}>;
export type WorkspaceChangeSummary = Readonly<{
  handle: string;
  runId: string;
  generation: number;
  baseCommit: string;
  checkpointId?: string;
  sha256?: string;
  /** Only current advertises support for a separate bounded writable read. */
  writableFingerprintVersion?: 1;
  restart?: WorkspaceRestartState;
  files: WorkspaceGitReviewFile[];
}>;
export type WorkspaceRestartState = Readonly<{
  checkpointHead: string;
  head: string;
  /** Current symbolic branch or HEAD for a detached checkout. Older hosts omit it. */
  headRef?: string;
  tree: string;
  indexDigest: string;
  /** Legacy nested-only evidence. Never sufficient for writable resume. */
  nestedDigest?: string | null;
  /** Raw dirty bytes and nested checkouts, only for a writable fingerprint. */
  writableDigest?: string;
}>;
export type WorkspaceReviewFingerprint = Readonly<{
  generation: number;
  baseCommit: string;
  sha256: string;
}>;
export const WORKSPACE_REVIEW_OBJECT_NAME = "workspace-review.json";
export const WORKSPACE_REVIEW_MAX_BYTES = 64 * 1024;
export type WorkspaceLogQuery = Readonly<{
  generation: number;
  cursor?: string;
  limit?: number;
  base?: string;
  head?: string;
}>;
export type WorkspaceLogPage = Readonly<{
  head: string;
  commits: readonly Readonly<{ commit: string; committedAt: string; subject: string }>[];
  nextCursor: string | null;
}>;
export const WORKSPACE_LOG_OBJECT_NAME = "workspace-log.json";
export const WORKSPACE_COMMIT_SET_OBJECT_NAME = "workspace-commit-set.txt";
export const WORKSPACE_LOG_MAX_BYTES = 64 * 1024;
export const WORKSPACE_LOG_MAX_PAGE_SIZE = 100;
export const WORKSPACE_TEMPLATE_CONTEXT_NAME = "workload-template-context.json";
export const WORKSPACE_TEMPLATE_CONTEXT_MAX_BYTES = 128 * 1024;
export type WorkspaceEvidenceObject = Readonly<{
  generation: number;
  object: WorkspaceInputObject;
  baseCommit?: string;
  headCommit?: string;
}>;
export const WORKSPACE_GIT_CHECKPOINT_PREFIX = "host-checkpoint:";
export type WorkspaceMaterializeRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{
    id: string;
    kind: "workspace.materialize";
    issuedAt: string;
  }>;
  owner: WorkspaceAssignmentOwner;
  payload: Readonly<{
    generation: number;
    manifestDigest: string;
    objects: readonly WorkspaceInputObject[];
  }>;
}>;

export type MaterializedWorkspaceInputs = Readonly<{
  generation: number;
  inputGeneration: number;
  manifestDigest: string;
}>;

export const WORKSPACE_WORKLOAD_FILE = "workload-declarations.json";
export const WORKSPACE_WORKLOAD_FILE_MAX_BYTES = 262_144;
export const WORKSPACE_WORKLOAD_MAX_DECLARATIONS = 128;
export const WORKSPACE_WORKLOAD_MAX_COMMAND_LENGTH = 32_768;
export const WORKSPACE_WORKLOAD_DEFAULT_TIMEOUT_MS = 300_000;
export const WORKSPACE_WORKLOAD_MAX_TIMEOUT_MS = 3_600_000;
export const WORKSPACE_FLOW_SETUP_ID = "flow:setup";
export const WORKSPACE_FLOW_SETUP_COMMAND = "bash ./setup.sh";
export const WORKSPACE_FLOW_SETUP_TIMEOUT_MS = 60_000;
export const WORKSPACE_WORKLOAD_KINDS = [
  "setup",
  "cli",
  "check",
  "requirementProbe",
] as const;
export type WorkspaceWorkloadKind = (typeof WORKSPACE_WORKLOAD_KINDS)[number];
export const WORKSPACE_ANSWER_ALIAS = /^[A-Z][A-Z0-9_]{0,31}$/u;
export const WORKSPACE_MAX_ANSWER_FILES = 8;
export type WorkspaceAnswerFile = WorkspaceInputObject & Readonly<{ alias: string }>;
// A receipt has sixteen slots including stdout, stderr and optional structured JSON.
export const WORKSPACE_MAX_ARTIFACTS = 13;
export type WorkspaceArtifact = Readonly<{ id: string; path: string }>;

export function workspaceArtifactKey({ id, path }: WorkspaceArtifact): string {
  return workspaceEvidenceDigest([id, path]);
}

export function workspaceArtifactName(commandId: string, key: string): string {
  return "workload-artifact-" + workspaceEvidenceDigest([commandId, key]);
}

export type WorkspaceWorkloadDeclaration = Readonly<{
  id: string;
  workload: WorkspaceWorkloadKind;
  command: string;
  timeoutMs: number;
  structuredOutput?: "json" | "jsonFile";
  flowAssets?: true;
  flowSetup?: string;
  answerAliases?: readonly string[];
  artifacts?: readonly WorkspaceArtifact[];
}>;
export type WorkspaceWorkloadRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.run"; issuedAt: string }>;
  owner: WorkspaceAssignmentOwner;
  payload: Readonly<{
    generation: number;
    workload: WorkspaceWorkloadKind;
    declarationId: string;
    inputGeneration: number;
    inputDigest: string;
    isolationIntent?: IsolationIntent;
    templateContext?: WorkspaceInputObject;
    answerFiles?: readonly WorkspaceAnswerFile[];
    artifactKeys?: readonly string[];
  }>;
}>;
export type WorkspaceWorkloadResult = Readonly<{
  generation: number;
  processOutcome:
    "exited" | "signalled" | "timedOut" | "cancelled" | "interrupted";
  exitCode: number | null;
  signal: string | null;
  checkValidity: "notRequested" | "valid" | "invalid" | "unavailable";
  outputState: "sealed" | "truncated" | "unavailable";
  objects: readonly WorkspaceInputObject[];
  quiescence: "proved" | "uncertain";
  isolationApplied?: IsolationApplied;
  setupReused?: true;
}>;
export type WorkspaceCancelWorkloadRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.cancel"; issuedAt: string }>;
  owner: WorkspaceAssignmentOwner;
  payload: Readonly<{ generation: number }>;
}>;
export type WorkspaceCancelWorkloadResult = Readonly<{
  targetCommandId: string;
  quiescence: "proved" | "uncertain";
  objects: readonly WorkspaceInputObject[];
}>;

export type WorkspaceCheckpointRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.checkpoint"; issuedAt: string }>;
  owner: WorkspaceAssignmentOwner;
  payload: Readonly<RecoveryCheckpointPayload>;
}>;
export type WorkspaceRestoreRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.restore"; issuedAt: string }>;
  owner: WorkspaceAssignmentOwner;
  payload: Readonly<RecoveryRestorePayload>;
}>;
export type WorkspaceGitCheckpointResult = Readonly<{
  generation: number;
  checkpointId: string;
  tree: string;
  baseTree?: string;
  resultingTree?: string;
}>;

export type WorkspaceOperationOwner = Readonly<{
  kind: "workspaceOperation";
  hostKey: string;
  workspaceHandle: string;
  workspaceGeneration: number;
  claimId: string;
  fence: number;
}>;

export type CheckoutExpectation = Readonly<{
  head: string;
  remoteId: string;
  targetRef: string;
  priorTarget: string | null;
}>;

export const WORKSPACE_SYNC_CONFLICT_MAX_PATHS = 256;
export const WORKSPACE_SYNC_CONFLICT_MAX_PATH_LENGTH = 4096;
export const WORKSPACE_SYNC_CONFLICT_MAX_BYTES = 32_768;

export type WorkspaceSyncRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.sync"; issuedAt: string }>;
  owner: WorkspaceOperationOwner;
  payload: Readonly<{
    generation: number;
    expected: CheckoutExpectation;
    strategy: "fastForward" | "merge" | "rebase";
    onConflict?: "report" | "prepareResolver";
    publish?: Readonly<{ targetRef: string; priorTarget: string | null }>;
    resolver?: Readonly<{ commandId: string; action: "verify" | "abort" }>;
  }>;
}>;

export function isWorkspaceSyncConflictPolicyValid(
  { onConflict, resolver, strategy }: Pick<
    WorkspaceSyncRequest["payload"], "onConflict" | "resolver" | "strategy"
  >,
): boolean {
  return (!onConflict || !resolver) &&
    (strategy !== "fastForward" || (!resolver && onConflict !== "prepareResolver"));
}

export type WorkspaceSyncResult = Readonly<{
  generation: number;
  head: string;
  priorTarget: string;
  observedTarget: string;
  behind: number;
  conflictedFiles?: readonly string[];
  resolverPrepared?: Readonly<{
    branch: string;
    strategy: "merge" | "rebase";
    targetRef: string;
    publish?: WorkspaceSyncRequest["payload"]["publish"];
  }>;
  resolverSettlement?: "verified" | "aborted";
  publication?: Readonly<{
    targetRef: string;
    priorTarget: string | null;
    observedTarget: string;
  }>;
}>;

export type WorkspaceExistingBranchUpdate = Readonly<{
  mode: "existing_only";
  predecessorRunId: string;
  expectedPriorHead: string;
  // Optional only for reading historical commands and reconciling prior effects.
  baseRef?: string;
  baseCommit?: string;
  pullRequest?: Readonly<{
    number: number;
    url: string;
    baseRef: string;
  }>;
}>;

export type WorkspacePublishRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.publish"; issuedAt: string }>;
  owner: WorkspaceOperationOwner;
  payload: Readonly<{
    generation: number;
    expected: CheckoutExpectation;
    reviewDigest?: string;
    grantRevision?: string;
    publication: "push" | "promote" | "openPullRequest";
    integration?: "merge" | "rebase";
    pullRequest?: Readonly<{
      baseRef: string;
      baseCommit: string;
      title: string;
      body: string;
      draft: boolean;
    }>;
    updateExisting?: WorkspaceExistingBranchUpdate;
  }>;
}>;

export type WorkspacePublishResult = Readonly<{
  publication: WorkspacePublishRequest["payload"]["publication"];
  git: Readonly<{
    generation: number;
    head: string;
    priorTarget: string | null;
    observedTarget: string;
  }>;
  pullRequest?: Readonly<{ url: string; number: number; reused: boolean }>;
}>;
export type WorkspacePublicationTarget = Readonly<{
  generation: number;
  remoteId: string;
  targetRef: string;
  priorTarget: string | null;
}>;
export type WorkspacePublicationEvidence = Readonly<{
  workspaceHead: string;
  reviewDigest: string;
  observationRevision: string;
}>;
export type WorkspacePublicationObservation = WorkspacePublicationTarget & WorkspacePublicationEvidence;
export type WorkspacePullRequestQuery = Readonly<{
  generation: number;
  remoteId: string;
  number: number;
  url: string;
  baseRef: string;
}>;
export type WorkspacePullRequestStatus = WorkspacePullRequestQuery &
  WorkspacePublicationEvidence &
  Readonly<{
    state: "open" | "closed" | "merged";
    prHead: string;
    hasConflicts?: boolean | null;
    mergedAt?: string | null;
    mergeCommitSha?: string | null;
  }>;
export type WorkspaceDisposition =
  | "archive"
  | "clean_verified"
  | "empty_verified"
  | "diagnostic_archive";
export type WorkspacePreserveRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.preserve"; issuedAt: string }>;
  owner: WorkspaceOperationOwner;
  payload: Readonly<{ generation: number; disposition: WorkspaceDisposition; quiescenceId: string }>;
}>;
export type WorkspaceReleaseRequest = Readonly<{
  workspaceProtocol: 1;
  command: Readonly<{ id: string; kind: "workspace.release"; issuedAt: string }>;
  owner: WorkspaceOperationOwner;
  payload: Readonly<{
    generation: number; dispositionId: string; quiescenceId: string;
    disposition: WorkspaceDisposition; proof: string;
  }>;
}>;
export type DispositionWitness = Readonly<{
  handle: string;
  generation: number;
  claimId: string;
  fence: number;
  quiescenceId: string;
  dispositionId: string;
}>;
export type PreservationEvidence =
  | Readonly<{ disposition: "archive"; retainedCommit: string; retainedRef: string }>
  | Readonly<{ disposition: "clean_verified"; baseline: string }>
  | Readonly<{ disposition: "empty_verified"; empty: true }>
  | Readonly<{
      disposition: "diagnostic_archive";
      diagnosticManifestId: string;
      evidenceObjectIds: readonly string[];
      evidenceDigest: string;
      retainedCommit?: string;
      retainedRef?: string;
    }>;
export type WorkspacePreserveResult = DispositionWitness & PreservationEvidence & Readonly<{ proof: string }>;
export type WorkspaceReleaseResult = DispositionWitness & Readonly<{
  disposition: WorkspaceDisposition;
  proof: string;
  removed: true;
  gitRegistration: "removed" | "never_registered";
}>;

export function isWorkspaceDisposition(value: unknown): value is WorkspaceDisposition {
  return (
    value === "archive" ||
    value === "clean_verified" ||
    value === "empty_verified" ||
    value === "diagnostic_archive"
  );
}

export type WorkspaceRecord = Readonly<{
  handle: string;
  generation: number;
  mode: WorkspacePrepareInput["mode"];
  observedCommit: string | null;
}>;

export type WorkspaceStatus = Readonly<{
  workspace: WorkspaceRecord;
  workingTree: "clean" | "dirty" | "nonGit";
  headState: "branch" | "detached" | "nonGit";
}>;

export type PreparedWorkspace = Readonly<{
  workspace: WorkspaceRecord;
  inputDigest: string;
}>;

export const WORKSPACE_PREPARE_OPERATION = "stageCPrepare";
export const WORKSPACE_PREPARE_TARGET = { kind: "prepare" } as const;
export const WORKSPACE_MATERIALIZE_OPERATION = "stageCMaterialize";
export const WORKSPACE_RUN_OPERATION = "stageCRunWorkload";
export const WORKSPACE_CANCEL_OPERATION = "stageCCancelWorkload";
export const WORKSPACE_CHECKPOINT_OPERATION = "stageCCheckpoint";
export const WORKSPACE_RESTORE_OPERATION = "stageCRestore";
export const WORKSPACE_PUBLISH_OPERATION = "stageCPublish";
export const WORKSPACE_SYNC_OPERATION = "stageCSync";
export const WORKSPACE_PRESERVE_OPERATION = "stageCPreserve";
export const WORKSPACE_RELEASE_OPERATION = "stageCRelease";
export {
  WORKSPACE_INTEGRITY_CAPTURE_OPERATION,
  WORKSPACE_INTEGRITY_ADVANCE_OPERATION,
  WORKSPACE_INTEGRITY_VERIFY_OPERATION,
};
export const WORKSPACE_TERMINAL_EVENT = "workspace.command.terminal";
export const WORKSPACE_TERMINAL_SCHEMA =
  "maister.workspace.command.terminal.v1";

export function canReconcileWorkspaceCommand(kind: string): boolean {
  return kind === "workspace.run" || kind === "workspace.cancel" || kind === "workspace.checkpoint" ||
    kind === "workspace.restore" || kind === "workspace.publish" ||
    kind === "workspace.sync" || kind === "workspace.preserve" ||
    kind === "workspace.release" || kind === "workspace.integrity.capture" ||
    kind === "workspace.integrity.advance" || kind === "workspace.integrity.verify";
}

export type WorkspaceGenerationTarget = Readonly<{
  kind: "workspace";
  handle: string;
  generation: number;
}>;
export type WorkspaceCancelTarget = Readonly<{
  kind: "cancelWorkload";
  handle: string;
  generation: number;
  commandId: string;
}>;

export type WorkspaceCommandBinding =
  | Readonly<{
      operationId: typeof WORKSPACE_PREPARE_OPERATION;
      target: typeof WORKSPACE_PREPARE_TARGET;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_MATERIALIZE_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_RUN_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_CANCEL_OPERATION;
      target: WorkspaceCancelTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_CHECKPOINT_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_RESTORE_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_INTEGRITY_CAPTURE_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_INTEGRITY_ADVANCE_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_INTEGRITY_VERIFY_OPERATION;
      target: WorkspaceGenerationTarget;
    }>;

export type WorkspaceIntegrityBinding =
  | Readonly<{
      operationId: typeof WORKSPACE_INTEGRITY_CAPTURE_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_INTEGRITY_ADVANCE_OPERATION;
      target: WorkspaceGenerationTarget;
    }>
  | Readonly<{
      operationId: typeof WORKSPACE_INTEGRITY_VERIFY_OPERATION;
      target: WorkspaceGenerationTarget;
    }>;

export type WorkspacePublishBinding = Readonly<{
  operationId: typeof WORKSPACE_PUBLISH_OPERATION;
  target: WorkspaceGenerationTarget;
}>;
export type WorkspaceSyncBinding = Readonly<{
  operationId: typeof WORKSPACE_SYNC_OPERATION;
  target: WorkspaceGenerationTarget;
}>;
export type WorkspaceDispositionBinding =
  | Readonly<{ operationId: typeof WORKSPACE_PRESERVE_OPERATION; target: WorkspaceGenerationTarget }>
  | Readonly<{ operationId: typeof WORKSPACE_RELEASE_OPERATION; target: WorkspaceGenerationTarget }>;
export type WorkspaceRetainedBinding = WorkspaceSyncBinding | WorkspacePublishBinding | WorkspaceDispositionBinding;
export type WorkspaceRetainedRequest = WorkspaceSyncRequest | WorkspacePublishRequest | WorkspacePreserveRequest | WorkspaceReleaseRequest;

export type WorkspaceTerminalPayload = (
  | (WorkspaceCommandBinding & { owner: WorkspaceAssignmentOwner })
  | (WorkspaceRetainedBinding & { owner: WorkspaceOperationOwner })
  | (Readonly<{
      operationId: typeof WORKSPACE_INTEGRITY_VERIFY_OPERATION;
      target: WorkspaceGenerationTarget;
    }> & { owner: WorkspaceRetainedIntegrityOwner })
) &
  Readonly<{
    commandId: string;
    requestSha256: string;
    phase: "completed" | "rejected" | "indeterminate";
    outcomeSha256: string;
  }>;

export type WorkspaceTerminalEnvelope = Readonly<{
  envelopeVersion: 2;
  eventId: string;
  hostKey: string;
  hostBootId: string;
  streamId: string;
  sequence: string;
  eventType: typeof WORKSPACE_TERMINAL_EVENT;
  occurredAt: string;
  payloadSchema: typeof WORKSPACE_TERMINAL_SCHEMA;
  payload: WorkspaceTerminalPayload;
}>;

type ReceiptIdentity = Readonly<{
  commandId: string;
  requestSha256: string;
}>;

type WorkspaceReceipt<
  Binding extends WorkspaceCommandBinding | WorkspaceRetainedBinding,
  Result,
  Owner = WorkspaceAssignmentOwner,
> = Readonly<
  ReceiptIdentity &
    Binding &
    { owner: Owner } &
    (
      | {
          phase: "accepted";
          status: 202;
          acceptance: { commandId: string; state: "accepted" };
        }
      | ({ streamId: string; eventId: string; outcomeSha256: string } &
        (Binding extends { operationId: typeof WORKSPACE_RUN_OPERATION }
          ? { isolationRetirement?: IsolationRetirement }
          : unknown) & (
          | { phase: "completed"; result: Result }
          | {
              phase: "rejected";
              refusal: {
                code: string;
                message: string;
                details: { reason: string };
              };
            }
          | {
              phase: "indeterminate";
              condition: "effect_unconfirmed" | "quiescence_unconfirmed";
            }
        ))
    )
>;

export type WorkspacePrepareReceipt = WorkspaceReceipt<
  Extract<
    WorkspaceCommandBinding,
    { operationId: typeof WORKSPACE_PREPARE_OPERATION }
  >,
  PreparedWorkspace
>;
export type WorkspaceMaterializeReceipt = WorkspaceReceipt<
  Extract<
    WorkspaceCommandBinding,
    { operationId: typeof WORKSPACE_MATERIALIZE_OPERATION }
  >,
  MaterializedWorkspaceInputs
>;
export type WorkspaceWorkloadReceipt = WorkspaceReceipt<
  Extract<
    WorkspaceCommandBinding,
    { operationId: typeof WORKSPACE_RUN_OPERATION }
  >,
  WorkspaceWorkloadResult
>;
export type RetiredWorkspaceWorkloadReceipt = Readonly<{
  commandId: string;
  requestSha256: string;
  operationId: typeof WORKSPACE_RUN_OPERATION;
  target: WorkspaceGenerationTarget;
  owner: WorkspaceAssignmentOwner;
  isolationRetirement: IsolationRetirement;
  phase: "completed" | "rejected";
  streamId: string | null;
  eventId: string | null;
  retired: true;
}>;
export type WorkspaceWorkloadRetirementReceipt =
  | WorkspaceWorkloadReceipt
  | RetiredWorkspaceWorkloadReceipt;
export type WorkspaceCancelWorkloadReceipt = WorkspaceReceipt<
  Extract<
    WorkspaceCommandBinding,
    { operationId: typeof WORKSPACE_CANCEL_OPERATION }
  >,
  WorkspaceCancelWorkloadResult
>;
export type WorkspaceIntegrityReceipt = WorkspaceReceipt<
  WorkspaceIntegrityBinding,
  WorkspaceIntegrityResult,
  WorkspaceAssignmentOwner | WorkspaceRetainedIntegrityOwner
>;
export type WorkspaceCommandReceipt =
  | WorkspacePrepareReceipt
  | WorkspaceMaterializeReceipt
  | WorkspaceWorkloadReceipt
  | WorkspaceCancelWorkloadReceipt
  | WorkspaceReceipt<Extract<WorkspaceCommandBinding, { operationId: typeof WORKSPACE_CHECKPOINT_OPERATION }>, WorkspaceGitCheckpointResult>
  | WorkspaceReceipt<Extract<WorkspaceCommandBinding, { operationId: typeof WORKSPACE_RESTORE_OPERATION }>, WorkspaceGitCheckpointResult>
  | WorkspacePublishReceipt
  | WorkspaceSyncReceipt
  | WorkspacePreserveReceipt
  | WorkspaceReleaseReceipt
  | WorkspaceIntegrityReceipt;
export type WorkspacePublishReceipt = WorkspaceReceipt<
  WorkspacePublishBinding,
  WorkspacePublishResult,
  WorkspaceOperationOwner
>;
export type WorkspaceSyncReceipt = WorkspaceReceipt<
  WorkspaceSyncBinding,
  WorkspaceSyncResult,
  WorkspaceOperationOwner
>;
export type WorkspacePreserveReceipt = WorkspaceReceipt<
  Extract<WorkspaceDispositionBinding, { operationId: typeof WORKSPACE_PRESERVE_OPERATION }>,
  WorkspacePreserveResult,
  WorkspaceOperationOwner
>;
export type WorkspaceReleaseReceipt = WorkspaceReceipt<
  Extract<WorkspaceDispositionBinding, { operationId: typeof WORKSPACE_RELEASE_OPERATION }>,
  WorkspaceReleaseResult,
  WorkspaceOperationOwner
>;
export type WorkspaceCommandRequest =
  | WorkspacePrepareRequest
  | WorkspaceMaterializeRequest
  | WorkspaceWorkloadRequest
  | WorkspaceCancelWorkloadRequest
  | WorkspaceCheckpointRequest
  | WorkspaceRestoreRequest;

export function workspaceTerminalOutcome(
  receipt: Extract<WorkspaceCommandReceipt, { streamId: string }>,
): Record<string, unknown> {
  if (receipt.phase === "completed") return { result: receipt.result };
  if (receipt.phase === "rejected") return { refusal: receipt.refusal };

  return { condition: receipt.condition };
}

function exactPayload(value: Record<string, unknown>, required: string[], optional: string[]): boolean {
  return required.every((key) => Object.hasOwn(value, key)) &&
    Object.keys(value).every((key) => required.includes(key) || optional.includes(key));
}

function isRetainedTarget(target: Record<string, unknown>): boolean {
  return typeof target.targetRef === "string" && isWorkspaceSourceRef(target.targetRef) &&
    (target.priorTarget === null || matches(target.priorTarget, GIT_OBJECT_ID));
}

function isRetainedSync(payload: Record<string, unknown>): boolean {
  const { publish, resolver, strategy, onConflict } = payload;
  if (!exactPayload(payload, ["generation", "expected", "strategy"], ["publish", "resolver", "onConflict"]) ||
      !(strategy === "fastForward" || strategy === "merge" || strategy === "rebase") ||
      !(onConflict === undefined || onConflict === "report" || onConflict === "prepareResolver") ||
      (publish !== undefined && (!exactRecord(publish, ["targetRef", "priorTarget"]) || !isRetainedTarget(publish))))
    return false;
  if (resolver === undefined) return isWorkspaceSyncConflictPolicyValid({ strategy, onConflict });
  if (!exactRecord(resolver, ["commandId", "action"]) || !matches(resolver.commandId, UUID) ||
      !(resolver.action === "verify" || resolver.action === "abort")) return false;
  return isWorkspaceSyncConflictPolicyValid({
    strategy, onConflict, resolver: { commandId: resolver.commandId, action: resolver.action },
  });
}

/** Retained commands and read probes must address the same credential-free PR URL. */
export function isWorkspacePullRequestUrl(url: string, number: number): boolean {
  const target = URL.parse(url);
  return !!target && target.protocol === "https:" && !target.username && !target.password &&
    target.origin + target.pathname === url && target.pathname.endsWith("/" + number);
}

function isExistingBranchUpdate(
  value: unknown,
  expected: Record<string, unknown>,
): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const body = value as Record<string, unknown>;
  if (
    !exactPayload(
      body,
      ["mode", "predecessorRunId", "expectedPriorHead"],
      ["pullRequest", "baseRef", "baseCommit"],
    )
  )
    return false;
  if (
    body.mode !== "existing_only" ||
    !matches(body.predecessorRunId, RUN_ID) ||
    !matches(body.expectedPriorHead, GIT_OBJECT_ID) ||
    typeof expected.priorTarget !== "string" ||
    expected.priorTarget.toLowerCase() !==
      (body.expectedPriorHead as string).toLowerCase()
  )
    return false;
  if (body.baseRef !== undefined || body.baseCommit !== undefined) {
    if (
      typeof body.baseRef !== "string" ||
      !isWorkspaceSourceRef(body.baseRef) ||
      body.baseRef === expected.targetRef ||
      !matches(body.baseCommit, GIT_OBJECT_ID)
    ) return false;
  }
  if (body.pullRequest === undefined) return true;
  const pr = body.pullRequest;
  if (!exactRecord(pr, ["number", "url", "baseRef"])) return false;
  return (
    typeof pr.number === "number" &&
    Number.isSafeInteger(pr.number) &&
    pr.number > 0 &&
    typeof pr.url === "string" &&
    pr.url.length > 0 &&
    pr.url.length <= 2048 &&
    isWorkspacePullRequestUrl(pr.url, pr.number) &&
    typeof pr.baseRef === "string" &&
    isWorkspaceSourceRef(pr.baseRef) &&
    (body.baseRef === undefined || body.baseRef === pr.baseRef) &&
    pr.baseRef !== expected.targetRef
  );
}

function isRetainedPublication(payload: Record<string, unknown>, expected: Record<string, unknown>): boolean {
  const { pullRequest, publication, integration, updateExisting } = payload;
  if (
    !exactPayload(
      payload,
      ["generation", "expected", "publication"],
      [
        "pullRequest",
        "integration",
        "reviewDigest",
        "grantRevision",
        "updateExisting",
      ],
    )
  )
    return false;
  if ("reviewDigest" in payload && !matches(payload.reviewDigest, DIGEST))
    return false;
  if (
    "grantRevision" in payload &&
    (!matches(payload.grantRevision, /^[1-9][0-9]{0,18}$/) ||
      !payload.reviewDigest)
  )
    return false;
  if (updateExisting !== undefined) {
    if (
      publication !== "push" ||
      integration !== undefined ||
      pullRequest !== undefined ||
      !isExistingBranchUpdate(updateExisting, expected)
    )
      return false;
    return true;
  }
  if (publication === "openPullRequest")
    return integration === undefined && exactRecord(pullRequest, ["baseRef", "baseCommit", "title", "body", "draft"]) &&
      typeof pullRequest.baseRef === "string" && isWorkspaceSourceRef(pullRequest.baseRef) &&
      pullRequest.baseRef !== expected.targetRef && matches(pullRequest.baseCommit, GIT_OBJECT_ID) &&
      typeof pullRequest.title === "string" && pullRequest.title.length > 0 && pullRequest.title.length <= 256 &&
      typeof pullRequest.body === "string" && pullRequest.body.length <= 32_768 && typeof pullRequest.draft === "boolean";
  return (publication === "push" || publication === "promote") && pullRequest === undefined &&
    (integration === undefined || (publication === "promote" && expected.priorTarget !== null &&
      (integration === "merge" || integration === "rebase")));
}

/** Independent retained owners cannot be represented by a session assignment. */
export function isWorkspaceRetainedRequest(input: unknown): input is WorkspaceRetainedRequest {
  if (!exactRecord(input, ["workspaceProtocol", "command", "owner", "payload"]) ||
      input.workspaceProtocol !== 1 || !isWorkspaceOperationOwner(input.owner) ||
      !exactRecord(input.command, ["id", "kind", "issuedAt"]) ||
      !matches(input.command.id, UUID) || !matches(input.command.issuedAt, UTC_INSTANT) ||
      input.command.issuedAt.length > 35 || !Number.isFinite(Date.parse(input.command.issuedAt)) ||
      !input.payload || typeof input.payload !== "object" || Array.isArray(input.payload))
    return false;
  const payload = input.payload as Record<string, unknown>;
  if (payload.generation !== input.owner.workspaceGeneration) return false;
  const { kind } = input.command;
  if (kind === "workspace.preserve")
    return exactRecord(payload, ["generation", "disposition", "quiescenceId"]) &&
      isWorkspaceDisposition(payload.disposition) && matches(payload.quiescenceId, RUN_ID);
  if (kind === "workspace.release")
    return exactRecord(payload, ["generation", "dispositionId", "quiescenceId", "disposition", "proof"]) &&
      isWorkspaceDisposition(payload.disposition) && matches(payload.proof, DIGEST) &&
      matches(payload.dispositionId, UUID) && matches(payload.quiescenceId, RUN_ID);
  const { expected } = payload;
  if (!exactRecord(expected, ["head", "remoteId", "targetRef", "priorTarget"]) ||
      !matches(expected.head, GIT_OBJECT_ID) || !matches(expected.remoteId, RUN_ID) || !isRetainedTarget(expected))
    return false;
  if (kind === "workspace.sync") return isRetainedSync(payload);
  return kind === "workspace.publish" && isRetainedPublication(payload, expected);
}

export function isWorkspaceOperationOwner(
  value: unknown,
): value is WorkspaceOperationOwner {
  return (
    exactRecord(value, [
      "kind", "hostKey", "workspaceHandle", "workspaceGeneration", "claimId", "fence",
    ]) &&
    value.kind === "workspaceOperation" &&
    matches(value.hostKey, EXECUTION_HOST_KEY_PATTERN) &&
    matches(value.claimId, UUID) &&
    typeof value.fence === "number" &&
    Number.isSafeInteger(value.fence) &&
    value.fence > 0 &&
    isWorkspaceGenerationTarget({
      kind: "workspace",
      handle: value.workspaceHandle,
      generation: value.workspaceGeneration,
    })
  );
}

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const SEQUENCE = /^(0|[1-9][0-9]{0,18})$/;
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
const UTC_INSTANT =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

function exactRecord(
  input: unknown,
  keys: readonly string[],
): input is Record<string, unknown> {
  return Boolean(
    input &&
    typeof input === "object" &&
    !Array.isArray(input) &&
    Object.keys(input).length === keys.length &&
    keys.every((key) => Object.hasOwn(input as object, key)),
  );
}

function matches(input: unknown, pattern: RegExp): input is string {
  return typeof input === "string" && pattern.test(input);
}

export function isWorkspaceAssignmentOwner(
  value: unknown,
): value is WorkspaceAssignmentOwner {
  return (
    exactRecord(value, [
      "kind",
      "hostKey",
      "runId",
      "assignmentId",
      "assignmentEpoch",
    ]) &&
    value.kind === "assignment" &&
    matches(value.hostKey, EXECUTION_HOST_KEY_PATTERN) &&
    matches(value.runId, RUN_ID) &&
    matches(value.assignmentId, UUID) &&
    typeof value.assignmentEpoch === "number" &&
    Number.isSafeInteger(value.assignmentEpoch) &&
    value.assignmentEpoch > 0 &&
    value.assignmentEpoch <= 2_147_483_647
  );
}

export function isWorkspaceTerminalPayload(
  value: unknown,
): value is WorkspaceTerminalPayload {
  return (
    exactRecord(value, [
      "commandId",
      "requestSha256",
      "operationId",
      "owner",
      "target",
      "phase",
      "outcomeSha256",
    ]) &&
    matches(value.commandId, UUID) &&
    matches(value.requestSha256, DIGEST) &&
    (isWorkspaceRetainedOperation(value.operationId)
      ? isWorkspaceOperationOwner(value.owner) &&
        isWorkspaceGenerationTarget(value.target) &&
        value.owner.workspaceHandle === value.target.handle &&
        value.owner.workspaceGeneration === value.target.generation
      : value.operationId === WORKSPACE_INTEGRITY_VERIFY_OPERATION &&
          isWorkspaceRetainedIntegrityOwner(value.owner)
        ? isWorkspaceGenerationTarget(value.target) &&
          value.owner.workspaceHandle === value.target.handle &&
          value.owner.workspaceGeneration === value.target.generation
        : isWorkspaceAssignmentOwner(value.owner) &&
          (value.operationId === WORKSPACE_PREPARE_OPERATION
            ? exactRecord(value.target, ["kind"]) && value.target.kind === "prepare"
            : value.operationId === WORKSPACE_CANCEL_OPERATION
              ? isWorkspaceCancelTarget(value.target)
              : (value.operationId === WORKSPACE_MATERIALIZE_OPERATION ||
                  value.operationId === WORKSPACE_RUN_OPERATION ||
                  value.operationId === WORKSPACE_CHECKPOINT_OPERATION ||
                  value.operationId === WORKSPACE_RESTORE_OPERATION ||
                  value.operationId === WORKSPACE_INTEGRITY_CAPTURE_OPERATION ||
                  value.operationId === WORKSPACE_INTEGRITY_ADVANCE_OPERATION ||
                  value.operationId === WORKSPACE_INTEGRITY_VERIFY_OPERATION) &&
                isWorkspaceGenerationTarget(value.target))) &&
    (value.phase === "completed" ||
      value.phase === "rejected" ||
      value.phase === "indeterminate") &&
    matches(value.outcomeSha256, DIGEST)
  );
}

export function isWorkspaceRetainedOperation(
  operationId: unknown,
): operationId is WorkspaceRetainedBinding["operationId"] {
  return operationId === WORKSPACE_PUBLISH_OPERATION ||
    operationId === WORKSPACE_SYNC_OPERATION ||
    operationId === WORKSPACE_PRESERVE_OPERATION ||
    operationId === WORKSPACE_RELEASE_OPERATION;
}

export function isWorkspaceGenerationTarget(
  value: unknown,
): value is WorkspaceGenerationTarget {
  return (
    exactRecord(value, ["kind", "handle", "generation"]) &&
    value.kind === "workspace" &&
    matches(value.handle, /^ws_[a-f0-9]{32}$/) &&
    typeof value.generation === "number" &&
    Number.isSafeInteger(value.generation) &&
    value.generation > 0
  );
}

export function isWorkspaceCancelTarget(
  value: unknown,
): value is WorkspaceCancelTarget {
  return (
    exactRecord(value, ["kind", "handle", "generation", "commandId"]) &&
    value.kind === "cancelWorkload" &&
    matches(value.commandId, UUID) &&
    isWorkspaceGenerationTarget({
      kind: "workspace",
      handle: value.handle,
      generation: value.generation,
    })
  );
}

export function isWorkspaceTerminalEnvelope(
  value: unknown,
): value is WorkspaceTerminalEnvelope {
  return (
    exactRecord(value, [
      "envelopeVersion",
      "eventId",
      "hostKey",
      "hostBootId",
      "streamId",
      "sequence",
      "eventType",
      "occurredAt",
      "payloadSchema",
      "payload",
    ]) &&
    value.envelopeVersion === 2 &&
    matches(value.eventId, UUID) &&
    matches(value.hostKey, EXECUTION_HOST_KEY_PATTERN) &&
    matches(value.hostBootId, UUID) &&
    matches(value.streamId, UUID) &&
    matches(value.sequence, SEQUENCE) &&
    BigInt(value.sequence) <= 9_223_372_036_854_775_807n &&
    value.eventType === WORKSPACE_TERMINAL_EVENT &&
    matches(value.occurredAt, UTC_INSTANT) &&
    Number.isFinite(Date.parse(value.occurredAt)) &&
    value.payloadSchema === WORKSPACE_TERMINAL_SCHEMA &&
    isWorkspaceTerminalPayload(value.payload) &&
    value.payload.owner.hostKey === value.hostKey
  );
}

export function workspaceEvidenceDigest(value: unknown): string {
  return createHash("sha256")
    .update(canonicalCommandJson(value), "utf8")
    .digest("hex");
}

export function workspacePrepareRequestDigest(
  request: WorkspacePrepareRequest,
): string {
  return workspaceCommandRequestDigest(request, {
    operationId: WORKSPACE_PREPARE_OPERATION,
    target: WORKSPACE_PREPARE_TARGET,
  });
}

export function workspaceCommandRequestDigest(
  request:
    | WorkspaceCommandRequest
    | WorkspaceRetainedRequest
    | WorkspaceIntegrityRequest,
  binding: WorkspaceCommandBinding | WorkspaceRetainedBinding,
): string {
  return workspaceEvidenceDigest({
    ...binding,
    hostKey: request.owner.hostKey,
    ...request,
  });
}
export type WorkspaceSourceRefPage = Readonly<{
  refs: readonly string[];
  defaultRef: string | null;
  nextCursor: string | null;
}>;

export type WorkspaceRevisionObservation = Readonly<{
  repositoryId: string;
  ref: string;
  commit: string;
  pinnedCommit?: string;
}>;

export function isWorkspaceSourceRef(value: string): boolean {
  const prefix = "refs/heads/";

  return value.length <= 256 &&
    value.startsWith(prefix) &&
    branchNameViolation(value.slice(prefix.length)) === undefined;
}

/** Private, generation-bound archive refs are never advertised as source branches. */
export function parseRetainedArchiveRef(value: string): Readonly<{
  handle: string;
  generation: number;
  dispositionId: string;
}> | null {
  const match = /^refs\/maister\/retained-archives\/(ws_[a-f0-9]{32})\/([1-9][0-9]{0,15})\/([^/]+)$/u.exec(value);
  if (!match || !UUID.test(match[3]) || !Number.isSafeInteger(Number(match[2]))) return null;

  return { handle: match[1], generation: Number(match[2]), dispositionId: match[3] };
}

export function isRetainedArchiveRef(value: string): boolean {
  return parseRetainedArchiveRef(value) !== null;
}
