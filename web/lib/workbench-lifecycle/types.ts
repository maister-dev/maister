import "server-only";

import type { AgentKind } from "@/lib/agents/kind";
import type { ProjectAction } from "@/lib/authz";
import type { KnowledgeAccessCapture } from "@/lib/company/types";
import type {
  WorkspacePreservationOutcome,
  WorkspaceRemovalKind,
} from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { BudgetExport } from "@/lib/execution-host/budget-park-authority";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { PreserveResult } from "@/lib/gc/preserve";
import type { TaskLaunchExecutionWitness } from "@/lib/tasks/execution-witness-types";
import type { RunResultContract } from "@/lib/run-results/types";
import type { WorkbenchGitFacts } from "@/lib/workbench-git/facts";
import type {
  PublishNameSource,
  RecordPublishedInput,
} from "@/lib/workbench-git/publication";
import type { WorkspaceBranchDeliveryRecord } from "@/lib/workbench-git/branch-continuation";
import type { WorkbenchRunStatus } from "@/lib/workbench-lifecycle/policy";
import type { BranchUpstream, PushBranchArgs } from "@/lib/worktree";
import type { QueryDb } from "./db";

import pino from "pino";

import { MaisterError } from "@/lib/errors";

export const log = pino({
  name: "workbench-lifecycle",
  level: process.env.LOG_LEVEL ?? "info",
});

export type LifecycleAction = Extract<
  ProjectAction,
  "recoverRun" | "promoteRun"
>;

export type LifecycleOperationState = "done" | "failed";

export type LifecycleOperationName =
  | "archive"
  | "drop"
  | "discard"
  | "retention_gc"
  | "reconciliation"
  | "exportBranch"
  | "snapshotCommit"
  | "handoffBranch"
  // ADR-141: branch sync claims the SAME workspace lifecycle slot, so it is
  // mutually exclusive with the other five (and with a concurrent sync) for free.
  | "sync"
  // ADR-181: the run git panel's operations take the same slot (a PR finalize
  // takes the PROMOTION claim instead, so it has no name here).
  | "discardChanges"
  | "reattach"
  | "prOpen";

export type LifecycleOperationClaim = {
  attemptId: string;
  leaseExpiresAt?: Date;
};

export type LifecycleProject = {
  id: string;
  mainBranch: string;
  // ADR-181 D5: the public-name template and the `{task_key}` prefix; absent on
  // a hand-built context (the template default applies).
  publicBranchTemplate?: string;
  taskKey?: string | null;
  // ADR-181 D11: the recorded remote and provider Open PR resolves its adapter
  // from (else the parent checkout's origin and the provider it names).
  repoUrl?: string | null;
  provider?: string | null;
};

export type LifecycleRun = {
  executionWitness?: TaskLaunchExecutionWitness | null;
  agentKind?: AgentKind | null;
  resultContract?: RunResultContract | null;
  knowledgeAccess?: KnowledgeAccessCapture | null;
  id: string;
  projectId: string;
  // M37 (ADR-098): the launching task (null for scratch / as-run children) —
  // the orchestrator cascade marks un-launched as-plan child tasks Abandoned.
  taskId: string | null;
  runKind: "flow" | "scratch" | "agent";
  status: WorkbenchRunStatus;
  currentStepId: string | null;
  workspaceMode?: "own" | "shared" | null;
  agentWorkspace?: "none" | "repo_read" | "worktree" | null;
  rootRunId?: string | null;
  // ADR-163: a delegated child (set) takes the coordinator's cancel-to-Abandoned
  // path on the token surface; a top-level run (null) never does.
  parentRunId?: string | null;
};

export type LifecycleWorkspace = {
  id: string;
  runId: string;
  projectId: string;
  branch: string;
  worktreePath: string;
  parentRepoPath: string;
  removedAt: Date | null;
  archivedBranch: string | null;
  archivedAt: Date | null;
  archivedCommit?: string | null;
  preservationOutcome?: WorkspacePreservationOutcome | null;
  removalKind?: WorkspaceRemovalKind | null;
  baseBranch: string | null;
  baseCommit: string | null;
  // ADR-181: publication, PR and claim fields the git ops and the fact loader
  // read; optional so a hand-built context stays valid.
  targetBranch?: string | null;
  publishedBranch?: string | null;
  publishedRemote?: string | null;
  publishedAt?: Date | null;
  handoffBranch?: string | null;
  handoffRemote?: string | null;
  handoffAt?: Date | null;
  prUrl?: string | null;
  prNumber?: number | null;
  prState?: string | null;
  promotionState?: string | null;
  promotionClaimedAt?: Date | null;
  lifecycleOperationState?: string | null;
  lifecycleOperationName?: string | null;
  lifecycleOperationClaimedAt?: Date | null;
  lifecycleOperationLeaseExpiresAt?: Date | null;
  branchDelivery?: WorkspaceBranchDeliveryRecord | null;
};

export type LifecycleContext = {
  project: LifecycleProject;
  run: LifecycleRun;
  workspace: LifecycleWorkspace | null;
  // ADR-160 / ADR-228: `owner_user_id` of an OPEN rework claim on this run
  // (`node_attempts.decision IN ('review_rework_claim', 'failed_rework_claim', 'crashed_rework_claim')`,
  // `ended_at IS NULL`), else null. An M11b takeover leaves it null and opens no carve-out.
  reworkClaimOwnerUserId?: string | null;
  // The acting user, for the owner comparison in the policy.
  viewerUserId?: string | null;
  // The launching task (`{task_key}` and `{slug}` of the public name); null for
  // a task-less run, absent on a hand-built context.
  task?: { number: number; title: string } | null;
  // ADR-181 D1a: the loader's facts. Absent on a hand-built context, where the
  // policy treats every fact as "not probed".
  facts?: WorkbenchGitFacts;
};

export type RecordArchiveInput = {
  database?: QueryDb;
  workspaceId: string;
  attemptId: string;
  archivedBranch: string | null;
  archivedAt: Date;
  archivedCommit: string | null;
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
};

export type RecordDropInput = {
  onRemoved?: (tx: ExecutionDb) => Promise<void>;
  database?: QueryDb;
  runId: string;
  runKind: "flow" | "scratch" | "agent";
  workspaceId: string;
  removedAt: Date;
  expectedRunStatus: WorkbenchRunStatus;
  nextRunStatus: WorkbenchRunStatus | null;
  archivedBranch: string | null;
  archivedAt: Date | null;
  archivedCommit: string | null;
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
  removalKind: Exclude<WorkspaceRemovalKind, "legacy">;
  attemptId: string;
};

export type WorkbenchLifecycleDeps = {
  // Returns the authenticated user. ADR-160 uses it as the `viewerUserId` for
  // the lifecycle owner carve-out, so the session is read exactly once, at the
  // boundary that already authenticates (ADR-181 D2: it used to be discarded,
  // which kept the carve-out shut in production).
  requireActiveSession: () => Promise<{ id: string }>;
  loadContext: (runId: string) => Promise<LifecycleContext>;
  authorize: (projectId: string, action: LifecycleAction) => Promise<void>;
  authorizeRun?: (
    runId: string,
    projectId: string,
    action: LifecycleAction,
    viewerUserId?: string | null,
  ) => Promise<void>;
  // ADR-166: the host the stop tears live sessions down through (a fenced
  // `session.delete` under the run's newest assignment).
  executionHosts: ExecutionHosts;
  markStoppedAndCloseAssignments: (args: {
    runId: string;
    endedAt: Date;
    reason: string;
    expectedRunStatus?: "Pending";
  }) => Promise<void>;
  promoteNextPending: () => Promise<void>;
  finalizeAgentRun: (args: {
    runId: string;
    reason: string;
    projectOperatorUserId?: string;
    executionHosts?: ExecutionHosts;
  }) => Promise<{ finalized: boolean; supervisorStopped?: boolean }>;
  cleanupAgentMaterializations: (args: {
    runId: string;
    worktreePath: string;
  }) => Promise<void>;
  stopScratchWorkbench: (
    runId: string,
    requestedBy?: string,
  ) => Promise<{
    runStatus: WorkbenchRunStatus;
    supervisorStopped: boolean;
  }>;
  assertWorkspaceRemovalAllowed: (args: {
    run: LifecycleRun;
    workspace: LifecycleWorkspace;
  }) => Promise<void>;
  preserveWorktree: (args: {
    worktreePath: string;
    parentRepoPath: string;
    branch: string;
    baseRef: string;
    runId: string;
    archivePush?: boolean;
    authorizeArchivePush?: () => Promise<boolean>;
  }) => Promise<PreserveResult>;
  worktreeExists: (worktreePath: string) => Promise<boolean>;
  recordArchive: (args: RecordArchiveInput) => Promise<void>;
  recordDrop: (args: RecordDropInput) => Promise<void>;
  removeOwnedWorktree: (args: {
    projectRepoPath: string;
    worktreePath: string;
    allowedRoot: string;
    force: boolean;
  }) => Promise<void>;
  worktreesRoot: () => string;
  statusPorcelain: (args: { worktreePath: string }) => Promise<string>;
  snapshotDirtyWorktree: (args: {
    worktreePath: string;
    commitMessage: string;
  }) => Promise<boolean>;
  pushBranch: (args: PushBranchArgs) => Promise<void>;
  // ADR-181 D4: the internal branch's upstream (the fixed public name) and the
  // one writer of `published_*`.
  branchUpstream: (
    repo: string,
    branch: string,
  ) => Promise<BranchUpstream | null>;
  recordPublished: (args: RecordPublishedInput) => Promise<void>;
  claimLifecycleOperation: (args: {
    runId: string;
    workspaceId: string;
    operation: LifecycleOperationName;
    expectedRunStatus: WorkbenchRunStatus;
    // Every workbench operation is a user's; a missing viewer (null) is
    // refused on a HumanWorking run, never treated as a system caller.
    actorUserId: string | null;
  }) => Promise<LifecycleOperationClaim>;
  renewLifecycleOperationLease: (args: {
    workspaceId: string;
    attemptId: string;
  }) => Promise<LifecycleOperationClaim>;
  finalizeLifecycleOperation: (args: {
    workspaceId: string;
    attemptId: string;
    state: LifecycleOperationState;
    handoff?: {
      branch: string;
      remote: string;
      at: Date;
    };
  }) => Promise<void>;
  listRemotes: (args: { projectRepoPath: string }) => Promise<string[]>;
  headCommit: (args: { worktreePath: string }) => Promise<string>;
  localBranchHead: (args: {
    projectRepoPath: string;
    branch: string;
  }) => Promise<string | null>;
  remoteBranchHead: (args: {
    projectRepoPath: string;
    remote: string;
    branch: string;
  }) => Promise<string | null>;
  createBranchAtHead: (args: {
    worktreePath: string;
    branch: string;
  }) => Promise<void>;
  // M37 (ADR-098) T7.4: when the run is a flow orchestrator (WaitingOnChildren
  // OR with run-tree children), abandon its sub-tree before the orchestrator
  // itself is stopped/dropped. Injectable so the unit suite (DB-less, dep-mocked)
  // never reaches the real run-tree query.
  cascadeOrchestratorIfNeeded: (run: LifecycleRun) => Promise<void>;
};

export type WorkbenchLifecycleOptions = {
  deps?: WorkbenchLifecycleDeps;
  allowPausedBudgetRun?: boolean;
};

export type ArchiveWorkbenchResult = {
  ok: true;
  runId: string;
  operation: "archive";
  runStatus: WorkbenchRunStatus;
  workspaceRemoved: true;
  idempotent: boolean;
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
  archived: boolean;
  archivedBranch: string | null;
  snapshotted: boolean;
};

export type DropWorkbenchResult = {
  ok: true;
  runId: string;
  operation: "drop" | "discard";
  runStatus: WorkbenchRunStatus;
  workspaceRemoved: true;
  idempotent: boolean;
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
  archivedBranch: string | null;
};

export type ExportWorkbenchBranchInput = {
  remote: string;
  // ADR-181 D4: the public name, when no upstream fixes it yet; null → template.
  branchName?: string | null;
  publicationReview?: string;
  /** Explicit re-review of a prior create-only attempt against the live candidate. */
  reviewedCreation?: { attemptId: string; head: string };
  snapshotDirty: boolean;
  commitMessage: string | null;
} & (
  | { force?: false; expectedHead?: undefined }
  // ADR-181 D4: a force replaces exactly the remote head the operator
  // confirmed (a refusal's `remoteHead`), never one re-read at retry time.
  | { force: true; expectedHead: string }
);

export type ExportWorkbenchBranchResult = {
  ok: true;
  runId: string;
  // The internal branch — the run's identity; never renamed.
  branch: string;
  remote: string;
  // Kept equal to `publishedRef` for the existing callers.
  pushedRef: string;
  publishedBranch: string;
  publishedRemote: string;
  publishedRef: string;
  nameSource: PublishNameSource;
  snapshotCreated: boolean;
  checkoutCommands: string[];
};

export type StopFlowWorkbenchResult = {
  ok: true;
  runId: string;
  runStatus: "Review";
  supervisorStopped: boolean;
};

export type StopWorkbenchRunResult = {
  ok: true;
  runId: string;
  runStatus: "Review" | "Abandoned";
  supervisorStopped: boolean;
};

export type StopThenArchiveResult = ArchiveWorkbenchResult & {
  supervisorStopped: boolean;
};

export type StopThenDropResult = DropWorkbenchResult & {
  supervisorStopped: boolean;
};

export type HandoffMetadataResult = {
  ok: true;
  runId: string;
  branch: string;
  dirty: boolean;
  remotes: string[];
  defaultRemote: string | null;
  suggestedHandoffBranch: string;
  checkoutCommands: string[];
};

export type SnapshotWorkbenchCommitInput = {
  commitMessage: string;
};

export type SnapshotWorkbenchCommitResult = {
  ok: true;
  runId: string;
  branch: string;
  commit: string;
  snapshotCreated: boolean;
};

export function isCleanWorkbenchPrecondition(err: unknown): boolean {
  return (
    err instanceof MaisterError &&
    err.code === "PRECONDITION" &&
    err.details?.reason === "clean_worktree"
  );
}

export type CreateWorkbenchHandoffBranchInput = {
  remote: string;
  handoffBranch: string;
};

export type CreateWorkbenchHandoffBranchResult = {
  ok: true;
  runId: string;
  branch: string;
  handoffBranch: string;
  remote: string;
  pushedRef: string;
  headCommit: string;
  checkoutCommands: string[];
};

export const STOP_STATUSES: WorkbenchRunStatus[] = [
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "Waiting",
];

export type PersistedPreservation = {
  archivedAt: Date;
  archivedBranch: string | null;
  archivedCommit: string | null;
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
};

export type AddressedDisposalReceipt = Pick<
  DropWorkbenchResult,
  "runStatus" | "idempotent"
> & {
  preservationOutcome:
    "snapshot_created" | "not_needed" | "diagnostic_archived";
};

export type AddressedDisposalOwner =
  | { kind: "archive"; actorUserId: string | null; budget?: BudgetExport }
  | { kind: "drop" | "discard"; actorUserId: string | null }
  | { kind: "retention_gc"; now: Date };
