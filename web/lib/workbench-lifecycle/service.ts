import "server-only";

import type { AgentKind } from "@/lib/agents/kind";
import type { RunResultContract } from "@/lib/run-results/types";
import type { KnowledgeAccessCapture } from "@/lib/company/types";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ZodType } from "zod";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ProjectAction } from "@/lib/authz";
import type {
  WorkspacePreservationOutcome,
  WorkspaceRemovalKind,
  Workspace,
  ExecutionCommand,
} from "@/lib/db/schema";

import { randomUUID } from "node:crypto";
import { access } from "node:fs/promises";

import { and, eq, gt, inArray, isNull, notInArray } from "drizzle-orm";
import pino from "pino";

import { WorkspacePreservationSchema, WorkspaceRemovalSchema } from "@/lib/execution-host/workspace-prepare-schema";

import { deleteRunCheckpointRefs } from "@/lib/flows/graph/workspace-checkpoint";
import { activeBudgetExport, budgetExportConflict, type BudgetExport } from "@/lib/execution-host/budget-park-authority";
import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import {
  assertNativeProjectPublication,
  lockScratchPublicationSource,
  projectPublicationPolicy,
} from "@/lib/brain/knowledge-project-publication";
import {
  RELEASED_LIFECYCLE_CLAIM,
  canReclaimLifecycle,
  promotionClaimIsLive,
} from "@/lib/runs/lifecycle-claim";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { pgErrorOf } from "@/lib/db/pg-error";
import { getAssignmentById } from "@/lib/execution-host/assignments";
import { insertCommand } from "@/lib/execution-host/commands";
import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import {
  nextRetainedWorkspaceFence,
  settleRetainedWorkspaceCommand,
} from "@/lib/execution-host/workspace-retained-operation";
import { WORKTREE_ACTION_STATUSES } from "@/lib/workbench-git/policy";
import { MaisterError } from "@/lib/errors";
import { emitDelegatedReviewIfChild } from "@/lib/runs/delegated-review-emit";
import { requireReworkClaimOwner } from "@/lib/runs/rework-claim";
import {
  requireRunProjectId,
  withProjectRunKind,
} from "@/lib/runs/run-kind-invariants";
import {
  DISPOSABLE_WORKSPACE_RUN_STATUSES,
  WORKTREE_TTL_RUN_STATUSES,
} from "@/lib/runs/run-status-sets";
import {
  ABANDONABLE_STATUSES,
  markAbandoned,
} from "@/lib/runs/state-transitions";
import { closeFlowNodeQuestions } from "@/lib/runs/flow-question-lifecycle";
import { preserveWorktree, type PreserveResult } from "@/lib/gc/preserve";
import {
  gcArchivePush,
  gcAgeDays,
  promotionClaimTimeoutSeconds,
  worktreesRoot,
} from "@/lib/instance-config";
import { promoteNextPending } from "@/lib/scheduler";
import {
  createExecutionHosts,
  releaseAssignmentForRun,
  type ExecutionHosts,
} from "@/lib/execution-host";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { scratchGitIsShared } from "@/lib/scratch-runs/project-git-visibility";
import { queuedConditionResumeExists } from "@/lib/waits/close";
import { closeOpenScratchPermissions } from "@/lib/scratch-runs/open-permissions";
import {
  assertScratchRunVisibleForActor,
  authorizeProjectScratchRun,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import {
  branchNameSchema,
  branchUpstream,
  createBranchAtHead,
  GitPushRejectedError,
  headCommit,
  listRemotes,
  localBranchHead,
  pushBranch,
  remoteBranchHead,
  remoteNameSchema,
  removeOwnedWorktree,
  snapshotDirtyWorktree,
  statusPorcelain,
  type BranchUpstream,
  type PushBranchArgs,
} from "@/lib/worktree";
import {
  loadWorkbenchGitFacts,
  type WorkbenchGitFacts,
} from "@/lib/workbench-git/facts";
import {
  deriveWorkbenchGitActions,
  gitActionRefusal,
  type WorkbenchGitPolicyInput,
} from "@/lib/workbench-git/policy";
import {
  defaultPublicationRemote,
  recordPublished,
  resolvePublishName,
  type PublishNameSource,
  type RecordPublishedInput,
} from "@/lib/workbench-git/publication";
import {
  type WorkbenchLifecycleActionId,
  type WorkbenchRunStatus,
} from "@/lib/workbench-lifecycle/policy";

const { projects, runs, scratchRuns, tasks, workspaces } = schema;

const log = pino({
  name: "workbench-lifecycle",
  level: process.env.LOG_LEVEL ?? "info",
});

function db(): NodePgDatabase<typeof schema> {
  return getDb() as unknown as NodePgDatabase<typeof schema>;
}

type LifecycleAction = Extract<ProjectAction, "recoverRun" | "promoteRun">;
type LifecycleOperationState = "done" | "failed";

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
  database?: NodePgDatabase<typeof schema>;
  workspaceId: string;
  attemptId: string;
  archivedBranch: string | null;
  archivedAt: Date;
  archivedCommit: string | null;
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
};

export type RecordDropInput = {
  onRemoved?: (tx: ExecutionDb) => Promise<void>;
  database?: NodePgDatabase<typeof schema>;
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
  stopScratchWorkbench: (runId: string, requestedBy?: string) => Promise<{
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

const STOP_STATUSES: WorkbenchRunStatus[] = [
  "Running",
  "NeedsInput",
  "NeedsInputIdle",
  "Waiting",
];

// Exported with `requireWorkspace` and `markLifecycleClaimFailed` for the run
// git panel's ops (`lib/workbench-git/service.ts`): ONE claim machinery.
export function depsFromOptions(
  options: WorkbenchLifecycleOptions | undefined,
): WorkbenchLifecycleDeps {
  return options?.deps ?? defaultWorkbenchLifecycleDeps();
}

export async function authorizeLifecycleRun(
  deps: WorkbenchLifecycleDeps,
  runId: string,
  projectId: string,
  action: LifecycleAction,
  viewerUserId?: string | null,
): Promise<void> {
  if (deps.authorizeRun) {
    await deps.authorizeRun(runId, projectId, action, viewerUserId);
  } else {
    await deps.authorize(projectId, action);
  }
}

// ADR-181 D1: the loader's facts when present, else the context's own row
// (a hand-built context: every git-probed fact reads "not probed").
function lifecyclePolicyInput(ctx: LifecycleContext): WorkbenchGitPolicyInput {
  return {
    runKind: ctx.run.runKind,
    agentKind: ctx.run.agentKind,
    runStatus: ctx.run.status,
    scratchDialogStatus: null,
    hasWorkspace: ctx.workspace !== null,
    workspaceRemoved: ctx.workspace?.removedAt !== null,
    workspaceArchived: ctx.workspace?.archivedBranch !== null,
    ...ctx.facts?.policy,
    claimOwnerUserId: ctx.reworkClaimOwnerUserId ?? null,
    viewerUserId: ctx.viewerUserId ?? null,
  };
}

function isEnabled(
  ctx: LifecycleContext,
  id: WorkbenchLifecycleActionId,
): boolean {
  const action = deriveWorkbenchGitActions(lifecyclePolicyInput(ctx)).find(
    (candidate) => candidate.id === id,
  );

  return action?.enabled === true;
}

export function requireActionAllowed(
  ctx: LifecycleContext,
  id: WorkbenchLifecycleActionId,
  options?: { allowPausedBudgetRun?: boolean },
): void {
  if (id !== "stop") assertCodeDeliveryAllowed(ctx.run, id);
  const action = deriveWorkbenchGitActions(lifecyclePolicyInput(ctx)).find(
    (candidate) => candidate.id === id,
  );

  if (action?.enabled) return;

  if (
    options?.allowPausedBudgetRun === true &&
    action?.disabledReason !== "scratch-personal-memory-protected" &&
    (ctx.run.status === "NeedsInput" || ctx.run.status === "NeedsInputIdle") &&
    id !== "stop" &&
    ctx.workspace !== null &&
    ctx.workspace.removedAt === null
  ) {
    return;
  }

  throw gitActionRefusal(
    ctx.run.id,
    id,
    action?.disabledReason ?? "unsupported-status",
  );
}

function requireWorkspaceRecord(ctx: LifecycleContext): LifecycleWorkspace {
  if (ctx.workspace === null) {
    throw new MaisterError(
      "PRECONDITION",
      `workbench run ${ctx.run.id} has no workspace`,
    );
  }

  return ctx.workspace;
}

export function requireWorkspace(ctx: LifecycleContext): LifecycleWorkspace {
  const workspace = requireWorkspaceRecord(ctx);

  if (workspace.removedAt !== null) {
    throw new MaisterError(
      "PRECONDITION",
      `workbench run ${ctx.run.id} workspace was already removed`,
    );
  }

  return workspace;
}

function validateInput<T>(
  schema: ZodType<T>,
  value: unknown,
  fieldName: string,
): T {
  const parsed = schema.safeParse(value);

  if (!parsed.success) {
    const message = parsed.error.issues
      .map((issue) => issue.message)
      .join("; ");

    throw new MaisterError("PRECONDITION", `Invalid ${fieldName}: ${message}`);
  }

  return parsed.data;
}

function requireCommitMessage(commitMessage: string): string {
  const trimmed = commitMessage.trim();

  if (trimmed.length === 0 || trimmed.includes("\0")) {
    throw new MaisterError(
      "PRECONDITION",
      "commitMessage is required and must not contain NUL",
    );
  }

  return trimmed;
}

async function dirtyState(
  workspace: LifecycleWorkspace,
  deps: WorkbenchLifecycleDeps,
): Promise<boolean> {
  const porcelain = await deps.statusPorcelain({
    worktreePath: workspace.worktreePath,
  });

  return porcelain.trim() !== "";
}

function suggestedHandoffBranch(runId: string): string {
  return `maister/handoff/${runId}`;
}

function checkoutCommands(args: {
  projectRepoPath: string;
  remote: string;
  branch: string;
}): string[] {
  return [
    `git -C ${args.projectRepoPath} fetch ${args.remote} ${args.branch}`,
    `git -C ${args.projectRepoPath} switch --track ${args.remote}/${args.branch}`,
  ];
}

function baseRefFor(
  ctx: LifecycleContext,
  workspace: LifecycleWorkspace,
): string {
  return workspace.baseCommit ?? workspace.baseBranch ?? ctx.project.mainBranch;
}

function isMissingPathError(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === "ENOENT"
  );
}

async function worktreeExists(worktreePath: string): Promise<boolean> {
  try {
    await access(worktreePath);

    return true;
  } catch (error) {
    if (isMissingPathError(error)) return false;

    throw error;
  }
}

async function preservePresentWorkspace(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<PreserveResult> {
  const workspace = requireWorkspace(ctx);
  const sourcePolicy = projectPublicationPolicy(ctx.run, ctx.run.projectId);
  const archivePush =
    gcArchivePush() && ["legacy", "project_context"].includes(sourcePolicy);

  if (gcArchivePush() && !archivePush)
    log.info(
      { runId, sourcePolicy, archivePush: false },
      "native source policy keeps preservation local",
    );
  const result = await deps.preserveWorktree({
    worktreePath: workspace.worktreePath,
    parentRepoPath: workspace.parentRepoPath,
    branch: workspace.branch,
    baseRef: baseRefFor(ctx, workspace),
    runId,
    // ADR-181 D17: operator archive/drop honour MAISTER_GC_ARCHIVE_PUSH exactly
    // like GC — the archive ref stays local unless the operator opted in.
    archivePush,
    ...(ctx.run.runKind === "scratch" && archivePush
      ? { authorizeArchivePush: () => scratchGitIsShared(db(), runId) }
      : {}),
  });

  if (!result.ok) {
    throw new MaisterError(
      "CONFLICT",
      `could not preserve worktree for run ${runId}`,
      {
        details: {
          reason: result.failureReason ?? "workspace_preservation_failed",
        },
      },
    );
  }

  return result;
}

function requirePreservationOutcome(
  result: PreserveResult,
): Exclude<WorkspacePreservationOutcome, "legacy_unknown"> {
  if (result.preservationOutcome !== undefined) {
    return result.preservationOutcome;
  }

  if (result.snapshotted === true) return "snapshot_created";

  if (result.archivedBranch !== undefined) return "ref_created";

  return "not_needed";
}

type PersistedPreservation = {
  archivedAt: Date;
  archivedBranch: string | null;
  archivedCommit: string | null;
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
};

function requirePersistedPreservation(
  workspace: LifecycleWorkspace,
): PersistedPreservation {
  if (
    workspace.archivedAt === null ||
    workspace.preservationOutcome === null ||
    workspace.preservationOutcome === undefined ||
    workspace.preservationOutcome === "legacy_unknown"
  ) {
    throw new MaisterError(
      "CONFLICT",
      `missing worktree cannot be finalized without durable preservation evidence: ${workspace.id}`,
    );
  }

  return {
    archivedAt: workspace.archivedAt,
    archivedBranch: workspace.archivedBranch,
    archivedCommit: workspace.archivedCommit ?? null,
    preservationOutcome: workspace.preservationOutcome,
  };
}

export async function markLifecycleClaimFailed(args: {
  deps: WorkbenchLifecycleDeps;
  workspaceId: string;
  attemptId: string;
  err: unknown;
}): Promise<void> {
  if (
    args.err instanceof MaisterError &&
    args.err.code === "EXECUTOR_UNAVAILABLE"
  ) {
    return;
  }

  try {
    await args.deps.finalizeLifecycleOperation({
      workspaceId: args.workspaceId,
      attemptId: args.attemptId,
      state: "failed",
    });
  } catch (finalizeErr) {
    log.warn(
      {
        workspaceId: args.workspaceId,
        attemptId: args.attemptId,
        errorCode:
          finalizeErr instanceof MaisterError ? finalizeErr.code : "unknown",
      },
      "workbench lifecycle failure finalization failed",
    );
  }
}

async function recordPreservation(
  workspace: LifecycleWorkspace,
  result: PreserveResult,
  attemptId: string,
  deps: WorkbenchLifecycleDeps,
): Promise<PersistedPreservation> {
  const archivedAt = result.archivedAt ?? new Date();
  const archivedBranch = result.archivedBranch ?? workspace.archivedBranch;
  const archivedCommit =
    result.archivedCommit ?? workspace.archivedCommit ?? null;
  const preservationOutcome = requirePreservationOutcome(result);

  await deps.recordArchive({
    workspaceId: workspace.id,
    attemptId,
    archivedBranch,
    archivedAt,
    archivedCommit,
    preservationOutcome,
  });

  return {
    archivedAt,
    archivedBranch,
    archivedCommit,
    preservationOutcome,
  };
}

async function prepareWorkspaceRemoval(args: {
  runId: string;
  ctx: LifecycleContext;
  workspace: LifecycleWorkspace;
  attemptId: string;
  deps: WorkbenchLifecycleDeps;
}): Promise<{
  worktreePresent: boolean;
  preservation: PersistedPreservation;
}> {
  const worktreePresent = await args.deps.worktreeExists(
    args.workspace.worktreePath,
  );

  if (!worktreePresent) {
    return {
      worktreePresent: false,
      preservation: requirePersistedPreservation(args.workspace),
    };
  }

  const preserveResult = await preservePresentWorkspace(
    args.runId,
    args.ctx,
    args.deps,
  );
  const preservation = await recordPreservation(
    args.workspace,
    preserveResult,
    args.attemptId,
    args.deps,
  );

  return { worktreePresent: true, preservation };
}

async function assertWorkspaceRemovalAllowed(args: {
  run: LifecycleRun;
  workspace: LifecycleWorkspace;
}): Promise<void> {
  if (
    args.run.runKind !== "agent" ||
    args.run.workspaceMode !== "shared" ||
    args.run.agentWorkspace !== "worktree" ||
    !args.run.rootRunId
  ) {
    return;
  }

  const blockingSiblings = await db()
    .select({ id: runs.id })
    .from(runs)
    .where(
      and(
        eq(runs.rootRunId, args.run.rootRunId),
        eq(runs.workspaceMode, "shared"),
        eq(runs.agentWorkspace, "worktree"),
        notInArray(runs.status, [...DISPOSABLE_WORKSPACE_RUN_STATUSES]),
      ),
    );

  const otherBlockingSiblings = blockingSiblings.filter(
    (sibling) => sibling.id !== args.run.id,
  );

  if (otherBlockingSiblings.length === 0) return;

  log.warn(
    {
      runId: args.run.id,
      rootRunId: args.run.rootRunId,
      workspaceId: args.workspace.id,
      blockingSiblingCount: otherBlockingSiblings.length,
    },
    "workbench lifecycle shared workspace removal blocked by actionable siblings",
  );

  throw new MaisterError(
    "CONFLICT",
    `shared workspace has ${otherBlockingSiblings.length} actionable sibling run(s)`,
  );
}

function isReplayableRemoval(
  workspace: LifecycleWorkspace,
  expectedRemovalKind: "archive" | "drop" | "discard",
): workspace is LifecycleWorkspace & {
  preservationOutcome: Exclude<WorkspacePreservationOutcome, "legacy_unknown">;
} {
  return (
    workspace.removedAt !== null &&
    workspace.removalKind === expectedRemovalKind &&
    (workspace.preservationOutcome === "not_needed" ||
      workspace.preservationOutcome === "ref_created" ||
      workspace.preservationOutcome === "snapshot_created" ||
      workspace.preservationOutcome === "diagnostic_archived")
  );
}

function throwRemovedWorkspaceConflict(workspace: LifecycleWorkspace): never {
  throw new MaisterError(
    "CONFLICT",
    `workbench workspace already removed with a different lifecycle intent: ${workspace.id}`,
  );
}

async function findAddressedWorkbench(
  client: ExecutionDb,
  runId: string,
): Promise<Workspace | undefined> {
  const [workspace] = await client
    .select()
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, runId),
        eq(workspaces.ownershipKind, "host_owned"),
      ),
    );

  return workspace;
}

export async function archiveWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<ArchiveWorkbenchResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const client = db();
    const addressed = await findAddressedWorkbench(client, runId);

    if (addressed) {
      await authorizeLifecycleRun(
        deps,
        runId,
        requireRunProjectId(addressed.projectId, runId),
        "recoverRun",
        sessionUser.id,
      );

      const receipt = await disposeAddressedWorkbench(client, addressed, {
        kind: "archive",
        actorUserId: sessionUser.id,
      });

      return addressedArchiveResult(runId, receipt);
    }
  }

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "recoverRun",
    sessionUser.id,
  );

  return archiveWorkbenchForCtx(runId, ctx, deps, {
    allowPausedBudgetRun: options?.allowPausedBudgetRun,
  });
}

function dispositionResult(command: ExecutionCommand) {
  const { eventId, outcomeSha256, ...result } = command.result ?? {};
  if (typeof eventId !== "string" || typeof outcomeSha256 !== "string")
    throw new MaisterError("ACP_PROTOCOL", "Missing terminal workspace disposition event");
  return result;
}

function addressedArchiveResult(
  runId: string,
  receipt: AddressedDisposalReceipt,
): ArchiveWorkbenchResult {
  return {
    ok: true,
    runId,
    operation: "archive",
    ...receipt,
    workspaceRemoved: true,
    archived: receipt.preservationOutcome === "snapshot_created",
    archivedBranch: null,
    snapshotted: receipt.preservationOutcome === "snapshot_created",
  };
}

type AddressedDisposalReceipt = Pick<
  DropWorkbenchResult,
  "runStatus" | "idempotent"
> & { preservationOutcome: "snapshot_created" | "not_needed" | "diagnostic_archived" };

type AddressedDisposalOwner =
  | { kind: "archive"; actorUserId: string | null; budget?: BudgetExport }
  | { kind: "drop" | "discard"; actorUserId: string | null }
  | { kind: "retention_gc"; now: Date };

export async function disposeBudgetWorkbench(client: ExecutionDb, workspace: Workspace, budget: BudgetExport): Promise<void> {
  await disposeAddressedWorkbench(client, workspace, { kind: "archive", actorUserId: budget.actorId, budget });
}

export async function archiveExpiredAddressedWorkbench(
  client: ExecutionDb,
  workspaceId: string,
  now: Date,
): Promise<ArchiveWorkbenchResult> {
  const [candidate] = await client
    .select()
    .from(workspaces)
    .where(eq(workspaces.id, workspaceId));

  if (!candidate || candidate.ownershipKind !== "host_owned")
    throw new MaisterError(
      "CONFLICT",
      "The addressed retention candidate changed",
    );

  const receipt = await disposeAddressedWorkbench(client, candidate, {
    kind: "retention_gc",
    now,
  });

  return addressedArchiveResult(candidate.runId, receipt);
}

async function lockAddressedDisposalRun(
  tx: ExecutionDb,
  workspace: Workspace,
  owner: AddressedDisposalOwner,
) {
  const runId = workspace.runId;
  const [run] = await tx
    .select()
    .from(schema.runs)
    .where(eq(runs.id, runId))
    .for("update", { noWait: true })
    .catch((cause: unknown) => {
      if (pgErrorOf(cause)?.code === "55P03")
        throw new MaisterError(
          "CONFLICT",
          "The Run is being changed by another operation",
          { cause },
        );
      throw cause;
    });

  if (
    !run ||
    (run.runKind !== "flow" &&
      run.runKind !== "agent" &&
      run.runKind !== "scratch") ||
    (!WORKTREE_ACTION_STATUSES.has(run.status) && !(owner.kind === "archive" && owner.budget)) ||
    run.workspaceMode === "shared"
  )
    throw gitActionRefusal(
      runId,
      owner.kind === "drop" || owner.kind === "discard" ? "drop" : "archive",
      "unsupported-status",
    );
  if (owner.kind !== "retention_gc") {
    assertCodeDeliveryAllowed(run, owner.kind);
  }
  if (owner.kind === "archive" && owner.budget) {
    const budget = await activeBudgetExport(tx, runId, owner.budget.actorId);
    if (!budget || budget.claimId !== owner.budget.claimId ||
      workspace.executionWorkspaceId !== budget.handle || workspace.executionHostId !== budget.hostId ||
      workspace.workspaceGeneration !== budget.target.generation || workspace.handoffRemote !== "origin" ||
      "refs/heads/" + workspace.handoffBranch !== budget.target.targetRef) budgetExportConflict();
  }
  if (owner.kind === "retention_gc" && !workspace.removedAt) {
    const fallbackDeadline =
      run.endedAt && new Date(run.endedAt.getTime() + gcAgeDays() * 86_400_000);
    const deadline = workspace.scheduledRemovalAt ?? fallbackDeadline;

    if (
      !WORKTREE_TTL_RUN_STATUSES.some((status) => status === run.status) ||
      !deadline ||
      deadline > owner.now
    )
      throw new MaisterError(
        "CONFLICT",
        "The addressed workspace is outside its retention window",
      );
    const { evaluationParticipants, evaluationStudies } = schema;
    const [evaluationHold] = await tx
      .select({ id: evaluationParticipants.id })
      .from(evaluationParticipants)
      .innerJoin(
        evaluationStudies,
        eq(evaluationStudies.id, evaluationParticipants.studyId),
      )
      .where(
        and(
          eq(evaluationParticipants.runId, runId),
          eq(evaluationParticipants.sourceType, "launched"),
          notInArray(evaluationStudies.status, ["decided", "archived"]),
        ),
      )
      .limit(1);

    if (evaluationHold)
      throw new MaisterError(
        "CONFLICT",
        "An active evaluation retains this workspace",
      );
  }

  return { ...run, runKind: run.runKind };
}

async function disposeAddressedWorkbench(
  client: ExecutionDb,
  candidate: Workspace,
  owner: AddressedDisposalOwner,
): Promise<AddressedDisposalReceipt> {
  const runId = candidate.runId;
  const reserved = await client.transaction(async (tx) => {
    const [workspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, candidate.id))
      .for("update");

    if (!workspace)
      throw new MaisterError("CONFLICT", "The addressed workspace disappeared");
    const run = await lockAddressedDisposalRun(tx, workspace, owner);

    if (
      workspace.ownershipKind !== "host_owned" ||
      run.projectId !== candidate.projectId ||
      !workspace.executionHostId ||
      !workspace.executionWorkspaceId ||
      !workspace.workspaceGeneration
    )
      throw new MaisterError(
        "CONFLICT",
        "The addressed workspace changed before archival",
      );
    if (workspace.removedAt) {
      if (
        workspace.removalKind === owner.kind &&
        ((workspace.preservationOutcome === "snapshot_created" && workspace.archivedCommit) ||
          (workspace.preservationOutcome === "not_needed" && workspace.archivedCommit === null) ||
          workspace.preservationOutcome === "diagnostic_archived")
      )
        return {
          completed: { runStatus: run.status, idempotent: true, preservationOutcome: workspace.preservationOutcome },
        } as const;
      throw new MaisterError(
        "CONFLICT",
        "The workspace was removed by a different operation",
      );
    }
    const {
      executionHostId: hostId,
      executionWorkspaceId: handle,
      workspaceGeneration: generation,
    } = workspace;
    const assignment = run.executionAssignmentId
      ? await getAssignmentById(tx, run.executionAssignmentId)
      : null;

    if (
      !assignment ||
      assignment.state !== "released" ||
      assignment.executionHostId !== hostId ||
      assignment.executionWorkspaceId !== handle
    )
      throw new MaisterError(
        "CONFLICT",
        "The workspace's original execution has not retired",
      );
    const [capture] = await tx.select({ id: schema.retainedWorkspaceCaptures.commandId })
      .from(schema.retainedWorkspaceCaptures)
      .where(and(eq(schema.retainedWorkspaceCaptures.executionHostId, hostId),
        eq(schema.retainedWorkspaceCaptures.workspaceHandle, handle),
        isNull(schema.retainedWorkspaceCaptures.settledAt))).limit(1);
    if (capture) throw new MaisterError("CONFLICT", "Workspace capture is awaiting settlement", {
      details: { reason: "retained_workspace_capture_pending" },
    });
    const rows = await tx
      .select()
      .from(schema.executionCommands)
      .where(
        and(
          eq(schema.executionCommands.runId, runId),
          eq(schema.executionCommands.executionHostId, hostId),
          eq(schema.executionCommands.targetSessionId, handle),
          eq(schema.executionCommands.kind, "workspace.preserve"),
        ),
      );
    const resumed = rows.find(
      (row) => row.payload.claimId === workspace.lifecycleOperationAttemptId,
    );
    const claim = await claimLifecycleOperation({
      database: tx,
      runId,
      workspaceId: workspace.id,
      operation: owner.kind,
      expectedRunStatus: run.status,
      ...(owner.kind === "retention_gc"
        ? {}
        : { actorUserId: owner.actorUserId }),
      ...(resumed &&
      resumed.state !== "failed" &&
      workspace.lifecycleOperationAttemptId
        ? {
            replay: {
              attemptId: workspace.lifecycleOperationAttemptId,
              assertOwner: async () => {
                if (
                  resumed.executionAssignmentId !== assignment.id ||
                  resumed.payload.generation !== generation
                )
                  throw new MaisterError(
                    "CONFLICT",
                    "The retained archive belongs to another workspace generation",
                  );
              },
            },
          }
        : {}),
    });
    const target = {
      runId,
      hostId,
      targetSessionId: handle,
      assignmentId: assignment.id,
      assignmentEpoch: assignment.epoch,
    };
    let preserve: ExecutionCommand;

    if (resumed && resumed.payload.claimId === claim.attemptId) {
      preserve = resumed;
    } else {
      const [preparation] = await tx.select({ payload: schema.executionCommands.payload }).from(schema.executionCommands)
        .where(and(eq(schema.executionCommands.kind, "workspace.prepare"), eq(schema.executionCommands.runId, runId),
          eq(schema.executionCommands.targetSessionId, workspace.id),
          eq(schema.executionCommands.executionAssignmentId, workspace.preparationAssignmentId ?? ""),
          eq(schema.executionCommands.executionHostId, hostId), eq(schema.executionCommands.state, "succeeded")));
      const mode = preparation?.payload.mode;
      if (mode !== "ownWorktree" && mode !== "readOnlyCheckout" && mode !== "emptyDirectory")
        throw new MaisterError("CONFLICT", "The original workspace allocation cannot be verified");
      const disposition = mode === "ownWorktree" ? "archive"
        : mode === "readOnlyCheckout" ? "clean_verified" : "empty_verified";
      preserve = await insertCommand(tx, {
        ...target,
        kind: "workspace.preserve",
        maxAttempts: 3,
        driverless: true,
        payload: {
          generation,
          claimId: claim.attemptId,
          fence: await nextRetainedWorkspaceFence(tx, hostId, handle),
          disposition,
          quiescenceId: claim.attemptId,
        },
      });
    }

    return {
      target,
      preserve,
      run,
      generation,
      attemptId: claim.attemptId,
    } as const;
  });

  if (reserved.completed) return reserved.completed;
  const preservation = await settleRetainedWorkspaceCommand(
    client,
    reserved.preserve,
  );

  if (preservation.state === "failed") {
    await finalizeLifecycleOperation({
      database: client,
      workspaceId: candidate.id,
      attemptId: reserved.attemptId,
      state: "failed",
    });
    throw new MaisterError(
      "CONFLICT",
      "The supervisor could not preserve the addressed workspace",
    );
  }
  const archive = WorkspacePreservationSchema.safeParse(dispositionResult(preservation));

  if (
    !archive.success ||
    archive.data.dispositionId !== preservation.id ||
    archive.data.handle !== reserved.target.targetSessionId || archive.data.claimId !== reserved.attemptId ||
    archive.data.disposition !== preservation.payload.disposition || archive.data.fence !== preservation.payload.fence ||
    archive.data.quiescenceId !== preservation.payload.quiescenceId ||
    (archive.data.disposition === "clean_verified" && archive.data.baseline !== candidate.baseCommit) ||
    archive.data.generation !== reserved.generation
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The addressed preservation receipt is inconsistent",
    );
  const release = await client.transaction(async (tx) => {
    const [workspace] = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, candidate.id))
      .for("update");

    if (!workspace)
      throw new MaisterError("CONFLICT", "The addressed workspace disappeared");
    const run = await lockAddressedDisposalRun(tx, workspace, owner);

    if (
      run.status !== reserved.run.status ||
      run.executionAssignmentId !== reserved.target.assignmentId ||
      workspace.lifecycleOperationAttemptId !== reserved.attemptId
    )
      throw new MaisterError(
        "CONFLICT",
        "The archive claim changed before release",
      );
    const actions = await tx
      .select()
      .from(schema.executionCommands)
      .where(
        and(
          eq(schema.executionCommands.runId, runId),
          eq(schema.executionCommands.kind, "workspace.release"),
        ),
      );
    const retained = actions.find(
      (action) =>
        action.payload.dispositionId === preservation.id &&
        action.state !== "failed",
    );

    if (retained) return retained;

    return insertCommand(tx, {
      ...reserved.target,
      kind: "workspace.release",
      maxAttempts: 3,
      driverless: true,
      payload: {
        generation: reserved.generation,
        claimId: reserved.attemptId,
        fence: preservation.payload.fence,
        dispositionId: preservation.id,
        disposition: archive.data.disposition,
        proof: archive.data.proof,
        quiescenceId: preservation.payload.quiescenceId,
      },
    });
  });
  const released = await settleRetainedWorkspaceCommand(client, release);

  if (released.state !== "succeeded")
    throw new MaisterError(
      "CONFLICT",
      "The supervisor kept the worktree because its archive no longer proves safe removal",
      {
        details: { reason: "retained_disposition_required" },
      },
    );
  const parsedRemoval = WorkspaceRemovalSchema.safeParse(
    dispositionResult(released),
  );
  if (!parsedRemoval.success)
    throw new MaisterError(
      "ACP_PROTOCOL",
      "Workspace removal receipt is malformed",
    );
  const removal = parsedRemoval.data;
  if (removal.handle !== archive.data.handle || removal.generation !== archive.data.generation ||
      removal.dispositionId !== preservation.id || removal.proof !== archive.data.proof ||
      removal.disposition !== archive.data.disposition || removal.fence !== archive.data.fence ||
      removal.claimId !== archive.data.claimId || removal.quiescenceId !== archive.data.quiescenceId)
    throw new MaisterError("ACP_PROTOCOL", "Workspace removal does not match the preservation receipt");
  const preservationOutcome =
    archive.data.disposition === "archive"
      ? "snapshot_created"
      : archive.data.disposition === "diagnostic_archive"
        ? "diagnostic_archived"
        : "not_needed";
  const now = owner.kind === "retention_gc" ? owner.now : new Date();
  const nextRunStatus =
    (owner.kind === "drop" || owner.kind === "discard") &&
    reserved.run.status !== "Done"
      ? "Abandoned"
      : null;

  await recordDrop({
    database: client,
    runId,
    runKind: reserved.run.runKind,
    workspaceId: candidate.id,
    removedAt: now,
    expectedRunStatus: reserved.run.status,
    nextRunStatus,
    archivedAt: now,
    archivedBranch: null,
    archivedCommit:
      archive.data.disposition === "archive"
        ? archive.data.retainedCommit
        : archive.data.disposition === "diagnostic_archive"
          ? (archive.data.retainedCommit ?? null)
          : null,
    preservationOutcome,
    removalKind: owner.kind,
    attemptId: reserved.attemptId,
  });

  log.info({ runId, disposition: removal.disposition, gitRegistration: removal.gitRegistration, preservationOutcome },
    "verified workspace disposal");
  return { runStatus: nextRunStatus ?? reserved.run.status, idempotent: false, preservationOutcome };
}

async function archiveWorkbenchForCtx(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
  options?: { allowPausedBudgetRun?: boolean },
): Promise<ArchiveWorkbenchResult> {
  const workspaceRecord = requireWorkspaceRecord(ctx);

  if (workspaceRecord.removedAt !== null) {
    if (isReplayableRemoval(workspaceRecord, "archive")) {
      return {
        ok: true,
        runId,
        operation: "archive",
        runStatus: ctx.run.status,
        workspaceRemoved: true,
        idempotent: true,
        preservationOutcome: workspaceRecord.preservationOutcome,
        archived: workspaceRecord.preservationOutcome !== "not_needed",
        archivedBranch: workspaceRecord.archivedBranch,
        snapshotted: workspaceRecord.preservationOutcome === "snapshot_created",
      };
    }

    return throwRemovedWorkspaceConflict(workspaceRecord);
  }

  requireActionAllowed(ctx, "archive", options);

  const workspace = workspaceRecord;

  log.info(
    {
      runId,
      workspaceId: workspace.id,
      operation: "archive",
      expectedRunStatus: ctx.run.status,
    },
    "workbench lifecycle removal started",
  );
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "archive",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    const removal = await prepareWorkspaceRemoval({
      runId,
      ctx,
      workspace,
      attemptId: claim.attemptId,
      deps,
    });

    await deps.assertWorkspaceRemovalAllowed({
      run: ctx.run,
      workspace,
    });

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });

    if (removal.worktreePresent) {
      await deps.removeOwnedWorktree({
        projectRepoPath: workspace.parentRepoPath,
        worktreePath: workspace.worktreePath,
        allowedRoot: deps.worktreesRoot(),
        force: true,
      });
    } else {
      log.info(
        { runId, workspaceId: workspace.id, operation: "archive" },
        "workbench lifecycle finalized removal after filesystem recovery",
      );
    }

    const removedAt = new Date();

    await deps.recordDrop({
      runId,
      runKind: ctx.run.runKind,
      workspaceId: workspace.id,
      removedAt,
      expectedRunStatus: ctx.run.status,
      nextRunStatus: null,
      archivedBranch: removal.preservation.archivedBranch,
      archivedAt: removal.preservation.archivedAt,
      archivedCommit: removal.preservation.archivedCommit,
      preservationOutcome: removal.preservation.preservationOutcome,
      removalKind: "archive",
      attemptId: claim.attemptId,
    });

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        operation: "archive",
        attemptId: claim.attemptId,
        preservationOutcome: removal.preservation.preservationOutcome,
      },
      "workbench lifecycle removal completed",
    );

    return {
      ok: true,
      runId,
      operation: "archive",
      runStatus: ctx.run.status,
      workspaceRemoved: true,
      idempotent: false,
      preservationOutcome: removal.preservation.preservationOutcome,
      archived: removal.preservation.preservationOutcome !== "not_needed",
      archivedBranch: removal.preservation.archivedBranch,
      snapshotted:
        removal.preservation.preservationOutcome === "snapshot_created",
    };
  } catch (err) {
    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        operation: "archive",
        attemptId: claim.attemptId,
        errorCode: err instanceof MaisterError ? err.code : "unknown",
      },
      "workbench lifecycle removal failed",
    );
    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

export async function getWorkbenchHandoffMetadata(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<HandoffMetadataResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "promoteRun",
    sessionUser.id,
  );
  requireActionAllowed(ctx, "exportBranch", {
    allowPausedBudgetRun: options?.allowPausedBudgetRun,
  });

  const workspace = requireWorkspace(ctx);
  const [dirty, remotes] = await Promise.all([
    dirtyState(workspace, deps),
    deps.listRemotes({ projectRepoPath: workspace.parentRepoPath }),
  ]);
  const defaultRemote = defaultPublicationRemote(remotes);
  const suggestedBranch = suggestedHandoffBranch(runId);

  log.info(
    {
      runId,
      projectId: ctx.run.projectId,
      dirty,
      remoteCount: remotes.length,
      defaultRemote,
    },
    "workbench handoff metadata resolved",
  );

  return {
    ok: true,
    runId,
    branch: workspace.branch,
    dirty,
    remotes,
    defaultRemote,
    suggestedHandoffBranch: suggestedBranch,
    checkoutCommands: defaultRemote
      ? checkoutCommands({
          projectRepoPath: workspace.parentRepoPath,
          remote: defaultRemote,
          branch: suggestedBranch,
        })
      : [],
  };
}

export async function snapshotWorkbenchCommit(
  runId: string,
  args: SnapshotWorkbenchCommitInput & WorkbenchLifecycleOptions,
): Promise<SnapshotWorkbenchCommitResult> {
  const deps = depsFromOptions(args);

  const sessionUser = await deps.requireActiveSession();

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "promoteRun",
    sessionUser.id,
  );
  // Its own id, as the panel shows it: a commit is local, and the publish id
  // (`exportBranch`) refuses a repo with no remote.
  requireActionAllowed(ctx, "snapshotCommit", {
    allowPausedBudgetRun: args.allowPausedBudgetRun,
  });

  const workspace = requireWorkspace(ctx);
  const commitMessage = requireCommitMessage(args.commitMessage);
  const dirty = await dirtyState(workspace, deps);

  if (!dirty) {
    throw new MaisterError(
      "PRECONDITION",
      `worktree is clean for run ${runId}`,
      { details: { reason: "clean_worktree", runId } },
    );
  }

  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "snapshotCommit",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    const snapshotCreated = await deps.snapshotDirtyWorktree({
      worktreePath: workspace.worktreePath,
      commitMessage,
    });
    const commit = await deps.headCommit({
      worktreePath: workspace.worktreePath,
    });

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    await deps.finalizeLifecycleOperation({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      state: "done",
    });

    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        branch: workspace.branch,
        commit,
        snapshotCreated,
      },
      "workbench snapshot commit completed",
    );

    return {
      ok: true,
      runId,
      branch: workspace.branch,
      commit,
      snapshotCreated,
    };
  } catch (err) {
    await deps.finalizeLifecycleOperation({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      state: "failed",
    });

    throw err;
  }
}

export async function createWorkbenchHandoffBranch(
  runId: string,
  args: CreateWorkbenchHandoffBranchInput & WorkbenchLifecycleOptions,
): Promise<CreateWorkbenchHandoffBranchResult> {
  const deps = depsFromOptions(args);

  const sessionUser = await deps.requireActiveSession();

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "promoteRun",
    sessionUser.id,
  );
  await assertNativeProjectPublication(db, ctx.run);
  requireActionAllowed(ctx, "exportBranch", {
    allowPausedBudgetRun: args.allowPausedBudgetRun,
  });

  const workspace = requireWorkspace(ctx);
  const remote = validateInput(remoteNameSchema, args.remote, "remote");
  const handoffBranch = validateInput(
    branchNameSchema,
    args.handoffBranch,
    "branch",
  );
  const dirty = await dirtyState(workspace, deps);

  if (dirty) {
    throw new MaisterError(
      "PRECONDITION",
      `commit dirty work before handoff for run ${runId}`,
    );
  }

  const remotes = await deps.listRemotes({
    projectRepoPath: workspace.parentRepoPath,
  });

  if (!remotes.includes(remote)) {
    throw new MaisterError(
      "PRECONDITION",
      `remote does not exist for run ${runId}: ${remote}`,
    );
  }

  const head = await deps.headCommit({
    worktreePath: workspace.worktreePath,
  });
  const localHead = await deps.localBranchHead({
    projectRepoPath: workspace.parentRepoPath,
    branch: handoffBranch,
  });

  if (localHead !== null && localHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `local branch already exists at a different commit: ${handoffBranch}`,
    );
  }

  if (localHead === head) {
    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        handoffBranch,
        headCommit: head,
      },
      "[FIX:M27] workbench handoff local branch already matches head; reusing",
    );
  }

  const remoteHead = await deps.remoteBranchHead({
    projectRepoPath: workspace.parentRepoPath,
    remote,
    branch: handoffBranch,
  });

  if (remoteHead !== null && remoteHead !== head) {
    throw new MaisterError(
      "CONFLICT",
      `remote branch already exists at a different commit: ${remote}/${handoffBranch}`,
    );
  }

  if (remoteHead === head) {
    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        handoffBranch,
        remote,
        headCommit: head,
      },
      "[FIX:M27] workbench handoff remote branch already matches head; reusing",
    );
  }

  log.debug(
    {
      runId,
      workspaceId: workspace.id,
      remote,
      handoffBranch,
    },
    "[workbench-lifecycle.handoff] claiming lifecycle slot",
  );

  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "handoffBranch",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    if (localHead === null) {
      await deps.createBranchAtHead({
        worktreePath: workspace.worktreePath,
        branch: handoffBranch,
      });
    }

    if (remoteHead === null) {
      await assertNativeProjectPublication(db, ctx.run);
      await deps.pushBranch({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: handoffBranch,
      });
    }

    const handoffAt = new Date();

    log.debug(
      {
        runId,
        workspaceId: workspace.id,
        remote,
        handoffBranch,
      },
      "[workbench-lifecycle.handoff] finalizing with durable handoff metadata",
    );

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    await deps.finalizeLifecycleOperation({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      state: "done",
      handoff: {
        branch: handoffBranch,
        remote,
        at: handoffAt,
      },
    });

    log.info(
      {
        runId,
        projectId: ctx.run.projectId,
        workspaceId: workspace.id,
        branch: workspace.branch,
        handoffRemote: remote,
        handoffBranch,
        remote,
        headCommit: head,
      },
      "[workbench-lifecycle.handoff] durable metadata persisted; workbench handoff branch ready",
    );

    return {
      ok: true,
      runId,
      branch: workspace.branch,
      handoffBranch,
      remote,
      pushedRef: `${remote}/${handoffBranch}`,
      headCommit: head,
      checkoutCommands: checkoutCommands({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: handoffBranch,
      }),
    };
  } catch (err) {
    if (err instanceof MaisterError && err.code === "EXECUTOR_UNAVAILABLE") {
      log.warn(
        {
          runId,
          projectId: ctx.run.projectId,
          branch: workspace.branch,
          handoffBranch,
          remote,
        },
        "workbench handoff push failed; lifecycle claim left retryable",
      );

      throw err;
    }

    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

export async function dropWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  return removeWorkbench(runId, "drop", options);
}

export async function discardWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  return removeWorkbench(runId, "discard", options);
}

async function removeWorkbench(
  runId: string,
  operation: "drop" | "discard",
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const client = db();
    const addressed = await findAddressedWorkbench(client, runId);

    if (addressed) {
      await authorizeLifecycleRun(
        deps,
        runId,
        requireRunProjectId(addressed.projectId, runId),
        "recoverRun",
        sessionUser.id,
      );

      return removeAddressedWorkbench(
        client,
        addressed,
        operation,
        sessionUser.id,
      );
    }
  }

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "recoverRun",
    sessionUser.id,
  );

  return removeWorkbenchForCtx(runId, ctx, deps, operation);
}

async function removeAddressedWorkbench(
  client: ExecutionDb,
  workspace: Workspace,
  operation: DropWorkbenchResult["operation"],
  actorUserId: string | null,
): Promise<DropWorkbenchResult> {
  const owner = {
    kind: operation,
    actorUserId,
  } satisfies AddressedDisposalOwner;

  if (!workspace.removedAt) {
    const run = await lockAddressedDisposalRun(client, workspace, owner);

    await cascadeOrchestratorIfNeeded(run);
  }
  const receipt = await disposeAddressedWorkbench(client, workspace, owner);

  return {
    ok: true,
    runId: workspace.runId,
    operation,
    ...receipt,
    workspaceRemoved: true,
    archivedBranch: null,
  };
}

async function removeWorkbenchForCtx(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
  operation: "drop" | "discard",
): Promise<DropWorkbenchResult> {
  const workspaceRecord = requireWorkspaceRecord(ctx);

  if (workspaceRecord.removedAt !== null) {
    if (isReplayableRemoval(workspaceRecord, operation)) {
      return {
        ok: true,
        runId,
        operation,
        runStatus: ctx.run.status,
        workspaceRemoved: true,
        idempotent: true,
        preservationOutcome: workspaceRecord.preservationOutcome,
        archivedBranch: workspaceRecord.archivedBranch,
      };
    }

    return throwRemovedWorkspaceConflict(workspaceRecord);
  }

  requireActionAllowed(ctx, "drop");

  // T7.4: a direct drop of a flow orchestrator (no preceding stop) cascades the
  // sub-tree first. After a stop (stopThenDrop) this is an idempotent no-op.
  await deps.cascadeOrchestratorIfNeeded(ctx.run);

  const workspace = workspaceRecord;

  log.info(
    {
      runId,
      workspaceId: workspace.id,
      operation,
      expectedRunStatus: ctx.run.status,
    },
    "workbench lifecycle removal started",
  );
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation,
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    const removal = await prepareWorkspaceRemoval({
      runId,
      ctx,
      workspace,
      attemptId: claim.attemptId,
      deps,
    });

    await deps.assertWorkspaceRemovalAllowed({
      run: ctx.run,
      workspace,
    });

    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });

    if (removal.worktreePresent) {
      await deps.removeOwnedWorktree({
        projectRepoPath: workspace.parentRepoPath,
        worktreePath: workspace.worktreePath,
        allowedRoot: deps.worktreesRoot(),
        force: true,
      });
    } else {
      log.info(
        { runId, workspaceId: workspace.id, operation },
        "workbench lifecycle finalized removal after filesystem recovery",
      );
    }

    const nextRunStatus = ctx.run.status === "Done" ? null : "Abandoned";
    const removedAt = new Date();

    await deps.recordDrop({
      runId,
      runKind: ctx.run.runKind,
      workspaceId: workspace.id,
      removedAt,
      expectedRunStatus: ctx.run.status,
      nextRunStatus,
      archivedBranch: removal.preservation.archivedBranch,
      archivedAt: removal.preservation.archivedAt,
      archivedCommit: removal.preservation.archivedCommit,
      preservationOutcome: removal.preservation.preservationOutcome,
      removalKind: operation,
      attemptId: claim.attemptId,
    });

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        operation,
        attemptId: claim.attemptId,
        preservationOutcome: removal.preservation.preservationOutcome,
      },
      "workbench lifecycle removal completed",
    );

    return {
      ok: true,
      runId,
      operation,
      runStatus: nextRunStatus ?? ctx.run.status,
      workspaceRemoved: true,
      idempotent: false,
      preservationOutcome: removal.preservation.preservationOutcome,
      archivedBranch: removal.preservation.archivedBranch,
    };
  } catch (err) {
    log.warn(
      {
        runId,
        workspaceId: workspace.id,
        operation,
        attemptId: claim.attemptId,
        errorCode: err instanceof MaisterError ? err.code : "unknown",
      },
      "workbench lifecycle removal failed",
    );
    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

// D4: a non-fast-forward names what a force would replace — the remote head the
// push observed and its ref — which the forced retry leases back exactly.
function namingRemoteHead(
  err: unknown,
  remoteHead: string | null,
  remoteRef: string,
): unknown {
  if (!(err instanceof GitPushRejectedError)) return err;

  return new GitPushRejectedError(err.message, {
    cause: err,
    pushRejected: err.pushRejected,
    canForce: err.canForce,
    retryHint: err.retryHint,
    remoteHead,
    remoteRef,
  });
}

export async function exportWorkbenchBranch(
  runId: string,
  args: ExportWorkbenchBranchInput & WorkbenchLifecycleOptions,
): Promise<ExportWorkbenchBranchResult> {
  const deps = depsFromOptions(args);

  const sessionUser = await deps.requireActiveSession();

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "promoteRun",
    sessionUser.id,
  );
  await assertNativeProjectPublication(db, ctx.run);
  requireActionAllowed(ctx, "exportBranch");

  const workspace = requireWorkspace(ctx);
  const remote = validateInput(remoteNameSchema, args.remote, "remote");
  const remotes = await deps.listRemotes({
    projectRepoPath: workspace.parentRepoPath,
  });

  if (!remotes.includes(remote)) {
    throw new MaisterError(
      "PRECONDITION",
      `remote does not exist for run ${runId}: ${remote}`,
    );
  }

  // ADR-181 D4 step 2: the public name, decided before anything is claimed so a
  // refused rename (`public_name_fixed`) writes nothing.
  const publication = resolvePublishName({
    runId,
    internalBranch: workspace.branch,
    remote,
    requested: args.branchName ?? null,
    template: ctx.project.publicBranchTemplate,
    taskKey:
      ctx.task && ctx.project.taskKey
        ? `${ctx.project.taskKey}-${ctx.task.number}`
        : null,
    taskTitle: ctx.task?.title ?? null,
    recordedBranch: workspace.publishedBranch ?? null,
    recordedRemote: workspace.publishedRemote ?? null,
    legacyPrHead:
      (workspace.prUrl ?? null) !== null &&
      (workspace.publishedBranch ?? null) === null,
    upstream: await deps.branchUpstream(
      workspace.parentRepoPath,
      workspace.branch,
    ),
  });
  const publicBranch = publication.name;

  const porcelain = await deps.statusPorcelain({
    worktreePath: workspace.worktreePath,
  });
  const dirty = porcelain.trim() !== "";

  if (dirty && !args.snapshotDirty) {
    throw new MaisterError(
      "PRECONDITION",
      `dirty worktree for run ${runId}; enable snapshotDirty to export`,
      { details: { reason: "dirty_worktree" } },
    );
  }

  const commitMessage = dirty
    ? requireCommitMessage(args.commitMessage ?? "")
    : null;
  const claim = await deps.claimLifecycleOperation({
    runId,
    workspaceId: workspace.id,
    operation: "exportBranch",
    expectedRunStatus: ctx.run.status,
    actorUserId: ctx.viewerUserId ?? null,
  });

  try {
    let snapshotCreated = false;

    if (dirty) {
      if (commitMessage === null) {
        throw new MaisterError(
          "PRECONDITION",
          `commitMessage is required when snapshotDirty is true for run ${runId}`,
        );
      }

      snapshotCreated = await deps.snapshotDirtyWorktree({
        worktreePath: workspace.worktreePath,
        commitMessage,
      });
    }

    // D4 step 4 — the remote head right before the push: a refusal names it,
    // so the operator confirms what a force would replace.
    const observedHead = await deps.remoteBranchHead({
      projectRepoPath: workspace.parentRepoPath,
      remote,
      branch: publicBranch,
    });

    log.info(
      {
        runId,
        workspaceId: workspace.id,
        remote,
        branch: workspace.branch,
        publicBranch,
        nameSource: publication.source,
        force: args.force === true,
        expectedHead: args.expectedHead ?? null,
        observedHead,
      },
      "workbench publish",
    );
    // Nothing undoes the push: re-prove the slot after the snapshot and the
    // network read, so a publish whose lease lapsed never pushes.
    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    try {
      await assertNativeProjectPublication(db, ctx.run);
      await deps.pushBranch({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: workspace.branch,
        remoteBranch: publicBranch,
        setUpstream: true,
        force: args.force,
        // The explicit-SHA lease is the confirmed head: a remote that moved on
        // since is refused, naming its new head for a fresh confirmation.
        ...(args.force ? { leaseSha: args.expectedHead } : {}),
      });
    } catch (err) {
      throw namingRemoteHead(err, observedHead, `${remote}/${publicBranch}`);
    }
    // D4 step 6: recorded only AFTER the push landed, under this claim.
    await deps.recordPublished({
      workspaceId: workspace.id,
      remote,
      branch: publicBranch,
      at: new Date(),
      fence: { kind: "lifecycle", attemptId: claim.attemptId },
    });
    await deps.renewLifecycleOperationLease({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
    });
    await deps.finalizeLifecycleOperation({
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      state: "done",
    });

    return {
      ok: true,
      runId,
      branch: workspace.branch,
      remote,
      pushedRef: `${remote}/${publicBranch}`,
      publishedBranch: publicBranch,
      publishedRemote: remote,
      publishedRef: `${remote}/${publicBranch}`,
      nameSource: publication.source,
      snapshotCreated,
      checkoutCommands: checkoutCommands({
        projectRepoPath: workspace.parentRepoPath,
        remote,
        branch: publicBranch,
      }),
    };
  } catch (err) {
    await markLifecycleClaimFailed({
      deps,
      workspaceId: workspace.id,
      attemptId: claim.attemptId,
      err,
    });

    throw err;
  }
}

export async function stopFlowWorkbench(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopFlowWorkbenchResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "recoverRun",
    sessionUser.id,
  );

  if (ctx.run.runKind !== "flow") {
    throw new MaisterError(
      "PRECONDITION",
      `run is not a flow workbench: ${runId}`,
    );
  }

  return stopFlowAfterAuth(runId, ctx, deps);
}

async function stopLiveSupervisorSession(
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<boolean> {
  // Match the run's live supervisor sessions by the server-owned runId, NOT by
  // run_sessions.acp_session_id: the graph runner persists acp_session_id only
  // AFTER a node's prompt returns (runner-graph.ts), so a node still mid-prompt
  // has a null column while its agent session is live. Matching on acp ids there
  // finds nothing and the caller parks the run terminal while the agent keeps
  // mutating the worktree (split-brain). runId is always present on the
  // supervisor record and is the correct boundary — the same idiom the keepalive
  // watchdog uses (keepalive-sweeper.ts). A run may hold N logical sessions
  // (sequential, but stop EVERY live one); never narrow by stepId, which would
  // spare a live session of a different node.
  const client = await deps.executionHosts.forRun(ctx.run.id, {
    teardown: true,
  });
  const sessions = await client.sessionsForRun();
  let stoppedAny = false;

  for (const session of sessions) {
    if (session.status !== "live") continue;

    await client.deleteSession(session.sessionId);
    stoppedAny = true;

    log.info(
      { runId: ctx.run.id, supervisorSessionId: session.sessionId },
      "workbench stop — live supervisor session killed",
    );
  }

  return stoppedAny;
}

// M37 (ADR-098) T7.4: when a FLOW run being stopped/dropped is an orchestrator
// (status WaitingOnChildren OR it has run-tree children), abandon its whole
// sub-tree FIRST (children-first ordering) AND stop every cascaded
// descendant's live session — the cascade flips rows only, and a grandchild
// left live keeps spending under its terminal row — so no in-flight or queued
// child outlives the cancelled coordinator. Idempotent — a second call (e.g.
// the drop after a stop in stopThenDrop) finds every descendant already
// terminal and cascades nothing. Lazy imports keep the cascade's
// scheduler/query graph out of this module's static eval graph (mirrors the
// agent/scratch service imports). The default WorkbenchLifecycleDeps wires this
// as cascadeOrchestratorIfNeeded.
async function cascadeOrchestratorIfNeeded(
  run: Pick<LifecycleRun, "id" | "runKind" | "status" | "taskId">,
): Promise<void> {
  if (run.runKind !== "flow") return;

  const { getChildRuns } = await import("@/lib/queries/run");
  const hasChildren =
    run.status === "WaitingOnChildren"
      ? true
      : (await getChildRuns(run.id)).length > 0;

  if (!hasChildren) return;

  const { cascadeAbandonRunTreeAndStopSessions } =
    await import("@/lib/orchestrator/cascade");

  await cascadeAbandonRunTreeAndStopSessions(
    run.id,
    run.taskId,
    "user_stopped",
    { db: db(), logLabel: "[workbench.cascade]" },
  );
}

async function stopFlowAfterAuth(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopFlowWorkbenchResult> {
  if (!isEnabled(ctx, "stop")) {
    requireActionAllowed(ctx, "stop");
  }

  await deps.cascadeOrchestratorIfNeeded(ctx.run);

  // A queued condition wait has no live session. If admission wins, leave
  // its successor alone and let the exact Pending CAS report the conflict.
  const supervisorStopped =
    ctx.run.status === "Pending"
      ? false
      : await stopLiveSupervisorSession(ctx, deps);

  await deps.markStoppedAndCloseAssignments({
    runId,
    endedAt: new Date(),
    reason: "run stopped by operator",
    ...(ctx.run.status === "Pending"
      ? { expectedRunStatus: ctx.run.status }
      : {}),
  });

  try {
    await deps.promoteNextPending();
  } catch (err) {
    log.error(
      {
        runId,
        projectId: ctx.run.projectId,
        err: err instanceof Error ? err.message : String(err),
      },
      "promoteNextPending after workbench stop failed",
    );
  }

  return { ok: true, runId, runStatus: "Review", supervisorStopped };
}

async function stopAgentAfterAuth(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopWorkbenchRunResult> {
  if (!isEnabled(ctx, "stop")) {
    requireActionAllowed(ctx, "stop");
  }

  const operational = ctx.run.agentKind === "operational";
  const stoppedBeforeFinalization =
    !operational && (await stopLiveSupervisorSession(ctx, deps));

  const finalize = await deps.finalizeAgentRun({
    runId,
    reason: "operator",
    ...(operational ? { executionHosts: deps.executionHosts } : {}),
    ...(operational && ctx.viewerUserId
      ? { projectOperatorUserId: ctx.viewerUserId }
      : {}),
  });
  const supervisorStopped =
    finalize.supervisorStopped ?? stoppedBeforeFinalization;

  if (!finalize.finalized) {
    const current = await deps.loadContext(runId);

    if (current.run.status !== "Abandoned") {
      throw new MaisterError(
        "CONFLICT",
        `agent stop finalization has not confirmed abandonment: ${runId}`,
        {
          details: {
            reason: "agent_stop_finalization_pending",
            runId,
            status: current.run.status,
          },
        },
      );
    }

    log.info(
      { runId },
      "agent stop finalize was a no-op (run already abandoned)",
    );

    return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
  }

  // Operational disposition owns preservation, materialization restoration and
  // removal. A second legacy cleanup can run after that workspace is removed.
  if (
    ctx.run.agentKind !== "operational" &&
    ctx.workspace &&
    ctx.workspace.removedAt === null
  ) {
    await deps.cleanupAgentMaterializations({
      runId,
      worktreePath: ctx.workspace.worktreePath,
    });
  }

  return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
}

async function stopRunByKind(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopWorkbenchRunResult> {
  switch (ctx.run.runKind) {
    case "flow": {
      const result = await stopFlowAfterAuth(runId, ctx, deps);

      return {
        ok: true,
        runId,
        runStatus: result.runStatus,
        supervisorStopped: result.supervisorStopped,
      };
    }
    case "scratch": {
      const result = await deps.stopScratchWorkbench(runId, ctx.viewerUserId ?? undefined);

      if (result.runStatus !== "Review" && result.runStatus !== "Abandoned")
        throw new MaisterError(
          "CONFLICT",
          "Scratch run changed before stop could apply",
          {
            details: {
              reason: "run_state_changed",
              runId,
              status: result.runStatus,
            },
          },
        );

      return {
        ok: true,
        runId,
        runStatus: result.runStatus,
        supervisorStopped: result.supervisorStopped,
      };
    }
    case "agent":
      return stopAgentAfterAuth(runId, ctx, deps);
    default:
      throw new MaisterError(
        "PRECONDITION",
        `cannot stop run of kind ${ctx.run.runKind}: ${runId}`,
      );
  }
}

// POST /api/runs/{runId}/stop — generalized stop dispatched on run kind.
export async function stopWorkbenchRun(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopWorkbenchRunResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "recoverRun",
    sessionUser.id,
  );

  return stopRunByKind(runId, ctx, deps);
}

// ADR-163 (owner decision Q1-A): the coordinator's `run_cancel` ENDS a
// delegated flow child. The operator stop keeps its stop-to-Review semantic for
// humans, but a child the coordinator cancels is not reviewable work, and a
// child parked in Review still counts as LIVE for the shared fan-out cap while
// run_rework / run_message are refused for flow children — cancel-to-Review left
// the coordinator no way to reclaim capacity except promoting a half-done diff.
// Gated on the abandonable set rather than the workbench "stop" policy so a
// child a human already parked in Review can still be cancelled; a terminal
// child refuses CONFLICT like the agent arm. `markAbandoned` emits run.abandoned
// with parent_run_id (the parent wake) and stamps the GC deadline; assignments
// close in the same transaction.
async function cancelDelegatedFlowChild(
  runId: string,
  ctx: LifecycleContext,
  deps: WorkbenchLifecycleDeps,
): Promise<StopWorkbenchRunResult> {
  if (!(ABANDONABLE_STATUSES as readonly string[]).includes(ctx.run.status)) {
    throw new MaisterError(
      "CONFLICT",
      `run ${runId} is ${ctx.run.status} and cannot be cancelled`,
    );
  }

  // A flow child may itself coordinate a sub-tree: children first.
  await deps.cascadeOrchestratorIfNeeded(ctx.run);

  const supervisorStopped = await stopLiveSupervisorSession(ctx, deps);

  await db().transaction(async (tx) => {
    const abandoned = await markAbandoned(runId, {
      db: tx,
      cause: { code: null, reason: "child_cancel", source: "workbench" },
    });

    if (!abandoned.ok) {
      // Lost the CAS to a concurrent terminal write — the outcome is identical;
      // surface that this call was not the finalizer (agent-arm parity).
      log.info(
        { runId, reason: abandoned.reason },
        "delegated flow child cancel was a no-op (run already terminal)",
      );

      return;
    }

    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "run cancelled by orchestrator",
    });
  });

  try {
    await deps.promoteNextPending();
  } catch (err) {
    log.error(
      {
        runId,
        projectId: ctx.run.projectId,
        err: err instanceof Error ? err.message : String(err),
      },
      "promoteNextPending after delegated child cancel failed",
    );
  }

  log.info(
    { runId, parentRunId: ctx.run.parentRunId, supervisorStopped },
    "[delegation.cancel] delegated flow child abandoned by its coordinator",
  );

  return { ok: true, runId, runStatus: "Abandoned", supervisorStopped };
}

// M37 (ADR-098): the same generalized stop, reached from the /api/v1/ext token
// surface (run_cancel). There is no browser session here — authority is the
// run-bound token, so the session check is skipped and authorization is the
// caller's already-derived project (the run must belong to the token's
// project). The run-kind dispatch and supervisor teardown are identical.
export async function stopWorkbenchRunForToken(
  runId: string,
  args: { projectId: string; ownerUserId?: string | null },
  options?: WorkbenchLifecycleOptions,
): Promise<StopWorkbenchRunResult> {
  const deps =
    options?.deps ??
    (args.ownerUserId
      ? workbenchLifecycleDepsForUser(args.ownerUserId)
      : defaultWorkbenchLifecycleDeps());
  const ctx = await deps.loadContext(runId);

  // Token authority, no browser session: there is no viewer, so the ADR-160
  // owner carve-out can never open for this path.
  ctx.viewerUserId = null;

  if (ctx.run.projectId !== args.projectId) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }

  if (!options?.deps) {
    await assertScratchRunVisibleForActor(
      db() as unknown as ExecutionDb,
      runId,
      args.ownerUserId ?? null,
    );
  }

  if (ctx.run.runKind === "flow" && ctx.run.parentRunId) {
    return cancelDelegatedFlowChild(runId, ctx, deps);
  }

  if (ctx.run.runKind === "scratch" && !args.ownerUserId)
    throw new MaisterError("PRECONDITION", "Scratch stop requires its author");

  return stopRunByKind(runId, ctx, deps);
}

// ADR-034 amendment: the token-authority twin of `discardWorkbench`, for
// `POST /api/v1/ext/runs/{runId}/discard`. Same removal path, same
// `requireActionAllowed(ctx, "drop")` policy gate, same preserve-then-prune —
// only the caller's identity differs.
export async function discardWorkbenchForToken(
  runId: string,
  args: { projectId: string; ownerUserId?: string | null },
  options?: WorkbenchLifecycleOptions,
): Promise<DropWorkbenchResult> {
  const deps = depsFromOptions(options);

  if (!options?.deps) {
    const client = db();
    const addressed = await findAddressedWorkbench(client, runId);

    if (addressed) {
      if (addressed.projectId !== args.projectId)
        throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
      await assertScratchRunVisibleForActor(
        client,
        runId,
        args.ownerUserId ?? null,
      );

      return removeAddressedWorkbench(client, addressed, "discard", null);
    }
  }
  const ctx = await deps.loadContext(runId);

  // Token authority, no browser session: there is no viewer, so the ADR-160
  // owner carve-out can never open for this path.
  ctx.viewerUserId = null;

  if (ctx.run.projectId !== args.projectId) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }

  if (!options?.deps) {
    await assertScratchRunVisibleForActor(
      db() as unknown as ExecutionDb,
      runId,
      args.ownerUserId ?? null,
    );
  }

  return removeWorkbenchForCtx(runId, ctx, deps, "discard");
}

async function stopForAddressedDisposal(
  runId: string,
  userId: string,
  deps: WorkbenchLifecycleDeps,
): Promise<{
  client: ExecutionDb;
  workspace: Workspace;
  supervisorStopped: boolean;
} | null> {
  const client = db();
  const workspace = await findAddressedWorkbench(client, runId);

  if (!workspace) return null;
  await authorizeLifecycleRun(
    deps,
    runId,
    requireRunProjectId(workspace.projectId, runId),
    "recoverRun",
    userId,
  );
  if (workspace.removedAt)
    return { client, workspace, supervisorStopped: false };
  const { stopRunForUser } = await import("@/lib/runs/stop");
  const { supervisorStopped } = await stopRunForUser(userId, runId);

  return { client, workspace, supervisorStopped };
}

// POST /api/runs/{runId}/stop-archive — all workspace-backed run kinds. Stop
// commits the parked status first; an archive failure leaves the run retryable.
export async function stopThenArchive(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopThenArchiveResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const stopped = await stopForAddressedDisposal(runId, sessionUser.id, deps);

    if (stopped) {
      const { client, workspace, supervisorStopped } = stopped;
      const receipt = await disposeAddressedWorkbench(client, workspace, {
        kind: "archive",
        actorUserId: sessionUser.id,
      });

      return { ...addressedArchiveResult(runId, receipt), supervisorStopped };
    }
  }

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "recoverRun",
    sessionUser.id,
  );

  const stop = await stopRunByKind(runId, ctx, deps);
  const parkedCtx = await deps.loadContext(runId);
  const archive = await archiveWorkbenchForCtx(runId, parkedCtx, deps);

  return { ...archive, supervisorStopped: stop.supervisorStopped };
}

// POST /api/runs/{runId}/stop-drop — all workspace-backed run kinds.
export async function stopThenDrop(
  runId: string,
  options?: WorkbenchLifecycleOptions,
): Promise<StopThenDropResult> {
  const deps = depsFromOptions(options);

  const sessionUser = await deps.requireActiveSession();

  if (!options?.deps) {
    const stopped = await stopForAddressedDisposal(runId, sessionUser.id, deps);

    if (stopped) {
      const { client, workspace, supervisorStopped } = stopped;
      const drop = await removeAddressedWorkbench(
        client,
        workspace,
        "drop",
        sessionUser.id,
      );

      return { ...drop, supervisorStopped };
    }
  }

  const ctx = await deps.loadContext(runId);

  ctx.viewerUserId = sessionUser.id;

  await authorizeLifecycleRun(
    deps,
    runId,
    ctx.run.projectId,
    "recoverRun",
    sessionUser.id,
  );

  const stop = await stopRunByKind(runId, ctx, deps);
  const parkedCtx = await deps.loadContext(runId);
  const drop = await removeWorkbenchForCtx(runId, parkedCtx, deps, "drop");

  return { ...drop, supervisorStopped: stop.supervisorStopped };
}

/** Lifecycle deps bound to an already-authenticated principal (token clients, assignment cancel). */
export function workbenchLifecycleDepsForUser(
  userId: string,
): WorkbenchLifecycleDeps {
  return {
    ...defaultWorkbenchLifecycleDeps(),
    stopScratchWorkbench: async (runId) => {
      const { stopScratchWorkbench } =
        await import("@/lib/scratch-runs/service");

      return stopScratchWorkbench(runId, { userId });
    },
    requireActiveSession: async () => {
      const { requireActiveUserById } = await import("@/lib/authz");

      return { id: (await requireActiveUserById(userId)).id };
    },
    authorize: async (projectId, action) => {
      const { requireProjectActionForUser } = await import("@/lib/authz");

      await requireProjectActionForUser(userId, projectId, action);
    },
    authorizeRun: async (runId, _projectId, action) => {
      await authorizeProjectScratchRun(
        db() as unknown as ExecutionDb,
        runId,
        userId,
        action,
        { allowMissingScratchRowForNonScratch: true },
      );
    },
  };
}

function defaultWorkbenchLifecycleDeps(): WorkbenchLifecycleDeps {
  return {
    requireActiveSession: async () => {
      const { requireActiveSession } = await import("@/lib/authz");
      const user = await requireActiveSession();

      return { id: user.id };
    },
    loadContext: loadLifecycleContext,
    authorize: async (projectId, action) => {
      const { requireProjectAction } = await import("@/lib/authz");

      await requireProjectAction(projectId, action);
    },
    authorizeRun: async (runId, _projectId, action, viewerUserId) => {
      await authorizeProjectScratchRun(
        db() as unknown as ExecutionDb,
        runId,
        viewerUserId ?? null,
        action,
        { allowMissingScratchRowForNonScratch: true, authMode: "session" },
      );
    },
    executionHosts: createExecutionHosts({
      db: db() as unknown as ExecutionDb,
    }),
    markStoppedAndCloseAssignments: markRunStoppedAndCloseAssignments,
    promoteNextPending: async () => {
      await promoteNextPending();
    },
    finalizeAgentRun: async ({
      runId,
      reason,
      projectOperatorUserId,
      executionHosts,
    }) => {
      const { finalizeAgentRun } = await import("@/lib/agents/finalization");

      return finalizeAgentRun(runId, "Abandoned", {
        db: db() as unknown as ExecutionDb,
        executionHosts,
        reason,
        projectOperatorUserId,
        closeAssignments: { kind: "system", reason: "run stopped by operator" },
      });
    },
    cleanupAgentMaterializations: async ({ runId, worktreePath }) => {
      const { cleanupRunMaterializations } =
        await import("@/lib/capabilities/cleanup");

      await cleanupRunMaterializations({
        runId,
        worktreePath,
        db: db(),
      });
    },
    stopScratchWorkbench: async (runId, requestedBy) => {
      const { stopScratchWorkbench } =
        await import("@/lib/scratch-runs/service");

      return stopScratchWorkbench(runId, { requestedBy });
    },
    assertWorkspaceRemovalAllowed,
    preserveWorktree,
    worktreeExists,
    recordArchive,
    recordDrop,
    removeOwnedWorktree,
    worktreesRoot,
    statusPorcelain,
    snapshotDirtyWorktree,
    pushBranch,
    branchUpstream,
    recordPublished,
    claimLifecycleOperation,
    renewLifecycleOperationLease,
    finalizeLifecycleOperation,
    listRemotes,
    headCommit,
    localBranchHead,
    remoteBranchHead,
    createBranchAtHead,
    cascadeOrchestratorIfNeeded,
  };
}

async function loadLifecycleContext(runId: string): Promise<LifecycleContext> {
  const client = db();
  const runRows = await client
    .select({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      runKind: runs.runKind,
      agentKind: runs.agentKind,
      resultContract: runs.resultContract,
      knowledgeAccess: runs.knowledgeAccess,
      status: runs.status,
      currentStepId: runs.currentStepId,
      workspaceMode: runs.workspaceMode,
      agentWorkspace: runs.agentWorkspace,
      rootRunId: runs.rootRunId,
      parentRunId: runs.parentRunId,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const found = runRows[0];

  // ADR-185 / ADR-229: librarian and space_librarian runs are conversation
  // turns, never workbench targets — to every lifecycle route they do not exist.
  if (
    !found ||
    found.runKind === "librarian" ||
    found.runKind === "space_librarian"
  ) {
    // C29: an unknown run is a 404 at every family-A route, not a 409.
    throw unavailableScratchRun();
  }
  const run = withProjectRunKind(found);
  // Workbench lifecycle ops act on a project worktree; a project-less
  // local-package assistant run (ADR-097) has none and is not a valid target.
  const projectId = requireRunProjectId(run.projectId, runId);

  const [projectRows, workspaceRows, taskRows] = await Promise.all([
    client
      .select({
        id: projects.id,
        mainBranch: projects.mainBranch,
        publicBranchTemplate: projects.publicBranchTemplate,
        taskKey: projects.taskKey,
        repoUrl: projects.repoUrl,
        provider: projects.provider,
      })
      .from(projects)
      .where(eq(projects.id, projectId)),
    client
      .select({
        id: workspaces.id,
        runId: workspaces.runId,
        projectId: workspaces.projectId,
        branch: workspaces.branch,
        worktreePath: workspaces.worktreePath,
        parentRepoPath: workspaces.parentRepoPath,
        removedAt: workspaces.removedAt,
        archivedBranch: workspaces.archivedBranch,
        archivedAt: workspaces.archivedAt,
        archivedCommit: workspaces.archivedCommit,
        preservationOutcome: workspaces.preservationOutcome,
        removalKind: workspaces.removalKind,
        baseBranch: workspaces.baseBranch,
        baseCommit: workspaces.baseCommit,
        targetBranch: workspaces.targetBranch,
        publishedBranch: workspaces.publishedBranch,
        publishedRemote: workspaces.publishedRemote,
        publishedAt: workspaces.publishedAt,
        handoffBranch: workspaces.handoffBranch,
        handoffRemote: workspaces.handoffRemote,
        handoffAt: workspaces.handoffAt,
        prUrl: workspaces.prUrl,
        prNumber: workspaces.prNumber,
        prState: workspaces.prState,
        promotionState: workspaces.promotionState,
        promotionClaimedAt: workspaces.promotionClaimedAt,
        lifecycleOperationState: workspaces.lifecycleOperationState,
        lifecycleOperationName: workspaces.lifecycleOperationName,
        lifecycleOperationClaimedAt: workspaces.lifecycleOperationClaimedAt,
        lifecycleOperationLeaseExpiresAt:
          workspaces.lifecycleOperationLeaseExpiresAt,
      })
      .from(workspaces)
      .where(eq(workspaces.runId, runId)),
    // C2: `{task_key}` is `<projects.task_key>-<tasks.number>` — no column
    // holds it, so the loader reads both.
    run.taskId
      ? client
          .select({ number: tasks.number, title: tasks.title })
          .from(tasks)
          .where(eq(tasks.id, run.taskId))
      : Promise.resolve([]),
  ]);
  const project = projectRows[0];

  if (!project) {
    throw new MaisterError(
      "PRECONDITION",
      `project not found for run ${runId}: ${run.projectId}`,
    );
  }

  const workspace = workspaceRows[0]
    ? requireLegacyWorkspacePaths(workspaceRows[0])
    : null;
  // ADR-181 D1a: the ONE fact loader — the ADR-160 claim owner, a live shared
  // sibling, the lifecycle slot, presence, and re-attach sources.
  const facts = await loadWorkbenchGitFacts({
    db: client,
    run: {
      id: run.id,
      runKind: run.runKind,
      status: run.status,
      workspaceMode: run.workspaceMode,
      agentWorkspace: run.agentWorkspace,
      rootRunId: run.rootRunId,
      parentRunId: run.parentRunId,
    },
    workspace,
  });

  // `viewerUserId` is deliberately NOT read here: a DB loader must not reach
  // for the request session. Entry points attach it from the user their own
  // `requireActiveSession()` already authenticated.
  return {
    project,
    run: { ...run, projectId },
    workspace,
    reworkClaimOwnerUserId: facts.claimOwnerUserId,
    task: taskRows[0] ?? null,
    facts,
  };
}

export async function recordArchive(args: RecordArchiveInput): Promise<void> {
  const client = args.database ?? db();
  const rows = await client
    .update(workspaces)
    .set({
      archivedBranch: args.archivedBranch,
      archivedAt: args.archivedAt,
      archivedCommit: args.archivedCommit,
      preservationOutcome: args.preservationOutcome,
    })
    .where(
      and(
        eq(workspaces.id, args.workspaceId),
        eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
        eq(workspaces.lifecycleOperationState, "claiming"),
        gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
      ),
    )
    .returning({ id: workspaces.id });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `lifecycle operation claim lost before preservation recording: ${args.workspaceId}`,
    );
  }
}

export async function recordDrop(args: RecordDropInput): Promise<void> {
  const client = args.database ?? db();

  await client.transaction(async (tx) => {
    const runRows = await tx
      .select({
        id: runs.id,
        status: runs.status,
        agentKind: runs.agentKind,
        resultContract: runs.resultContract,
      })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const run = runRows[0];

    if (!run) {
      throw new MaisterError(
        "PRECONDITION",
        `run not found while dropping workbench: ${args.runId}`,
      );
    }

    if (run.status !== args.expectedRunStatus) {
      log.warn(
        {
          runId: args.runId,
          expectedRunStatus: args.expectedRunStatus,
          actualRunStatus: run.status,
        },
        "[FIX:M27] workbench drop refused stale run status update",
      );

      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} changed status while dropping workbench`,
      );
    }

    const workspaceRows = await tx
      .update(workspaces)
      .set({
        removedAt: args.removedAt,
        archivedBranch: args.archivedBranch,
        archivedAt: args.archivedAt,
        archivedCommit: args.archivedCommit,
        preservationOutcome: args.preservationOutcome,
        removalKind: args.removalKind,
        ...RELEASED_LIFECYCLE_CLAIM,
      })
      .where(
        and(
          eq(workspaces.id, args.workspaceId),
          eq(workspaces.runId, args.runId),
          isNull(workspaces.removedAt),
          eq(workspaces.lifecycleOperationState, "claiming"),
          eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
          gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
        ),
      )
      .returning({ parentRepoPath: workspaces.parentRepoPath, ownershipKind: workspaces.ownershipKind });

    if (workspaceRows.length === 0) {
      throw new MaisterError(
        "PRECONDITION",
        `workspace not found or already removed while dropping workbench: ${args.workspaceId}`,
      );
    }

    if (args.nextRunStatus !== null) {
      const updatedRunRows = await tx
        .update(runs)
        .set({
          status: args.nextRunStatus,
          currentStepId: null,
          endedAt: args.removedAt,
          resumeRequestedAt: null,
        })
        .where(eq(runs.id, args.runId))
        .returning({
          id: runs.id,
          projectId: runs.projectId,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });

      if (updatedRunRows.length === 0) {
        throw new MaisterError(
          "PRECONDITION",
          `run not found while updating drop status: ${args.runId}`,
        );
      }

      if (updatedRunRows[0].runKind === "flow")
        await closeFlowNodeQuestions(tx, args.runId, "workbench removed");

      if (args.runKind === "scratch") {
        const scratchRows = await tx
          .update(scratchRuns)
          .set({
            dialogStatus: "Abandoned",
            updatedAt: args.removedAt,
          })
          .where(eq(scratchRuns.runId, args.runId))
          .returning({ runId: scratchRuns.runId });

        if (scratchRows.length === 0) {
          throw new MaisterError(
            "PRECONDITION",
            `scratch run row not found while dropping workbench: ${args.runId}`,
          );
        }
        await closeOpenScratchPermissions(
          tx as unknown as ExecutionDb,
          args.runId,
          args.removedAt,
        );
      }

      // Workbench targets always carry a project (ADR-097); narrow for emit.
      const eventProjectId = requireRunProjectId(
        updatedRunRows[0].projectId,
        args.runId,
      );

      if (args.nextRunStatus === "Abandoned") {
        await emitWebhookEvent({
          db: tx,
          type: "run.abandoned",
          projectId: eventProjectId,
          runId: args.runId,
          data: { source: "workbench" },
        });
        await emitDomainEvent({
          db: tx,
          kind: "run.abandoned",
          projectId: eventProjectId,
          runId: args.runId,
          taskId: updatedRunRows[0].taskId,
          actor: { type: "system", id: null },
          parentRunId: updatedRunRows[0].parentRunId,
          cause: { code: null, reason: "workbench", source: "workbench" },
          payload: {
            runId: args.runId,
            taskId: updatedRunRows[0].taskId,
            flowId: updatedRunRows[0].flowId,
            runKind: updatedRunRows[0].runKind,
            reason: "workbench",
          },
        });
      } else if (args.nextRunStatus === "Review") {
        await emitWebhookEvent({
          db: tx,
          type: "run.review",
          projectId: eventProjectId,
          runId: args.runId,
          data: { source: "workbench" },
        });
      }
    }
    await args.onRemoved?.(tx as unknown as ExecutionDb);
    // Explicit removals bypass retention GC. Keep the verified removal claim retryable until its refs are gone.
    const removed = workspaceRows[0];
    if (
      args.runKind === "scratch" &&
      args.removalKind !== "retention_gc" &&
      removed.ownershipKind === "legacy_path" &&
      removed.parentRepoPath
    ) {
      const [checkpoint] = await tx
        .select({ runId: schema.scratchTurnCheckpoints.runId })
        .from(schema.scratchTurnCheckpoints)
        .where(eq(schema.scratchTurnCheckpoints.runId, args.runId))
        .limit(1);
      if (checkpoint) {
        await deleteRunCheckpointRefs(removed.parentRepoPath, args.runId, ["checkpoints"]);
      }
    }
  });
}

async function markRunStoppedAndCloseAssignments(args: {
  runId: string;
  endedAt: Date;
  reason: string;
  expectedRunStatus?: "Pending";
}): Promise<void> {
  await db().transaction((tx) => recordProjectRunStopped(tx, args));
}

/** Apply the shared project Flow stop-to-Review transition in the caller's owner transaction. */
export async function recordProjectRunStopped(
  tx: NodePgDatabase<typeof schema>,
  args: Readonly<{
    runId: string;
    endedAt: Date;
    reason: string;
    expectedRunStatus?: "Pending";
    addressedOwner?: Readonly<{
      assignmentId: string;
      status: (typeof runs.$inferSelect)["status"];
    }>;
  }>,
): Promise<void> {
  const rows = await tx
    .update(runs)
    .set({
      status: "Review",
      currentStepId: null,
      endedAt: args.endedAt,
      // ADR-126 T8: a manual-takeover return is a fresh Review entry — restart
      // the auto-promotion grace window.
      reviewEnteredAt: args.endedAt,
    })
    .where(
      and(
        eq(runs.id, args.runId),
        args.addressedOwner
          ? and(
              eq(runs.executionAssignmentId, args.addressedOwner.assignmentId),
              eq(runs.status, args.addressedOwner.status),
            )
          : args.expectedRunStatus === "Pending"
            ? and(
                eq(runs.status, args.expectedRunStatus),
                eq(runs.runKind, "flow"),
                queuedConditionResumeExists(runs.id),
              )
            : inArray(runs.status, STOP_STATUSES),
      ),
    )
    .returning({
      id: runs.id,
      projectId: runs.projectId,
      taskId: runs.taskId,
      flowId: runs.flowId,
      runKind: runs.runKind,
      parentRunId: runs.parentRunId,
    });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `run ${args.runId} was not in a stoppable state`,
    );
  }

  // ADR-166 D7: the stop ends the run's driver generation.
  if (rows[0].runKind === "flow" && rows[0].projectId) {
    const { closeConditionWaitsForRun } = await import("@/lib/waits/close");

    await closeConditionWaitsForRun(tx, args.runId, "run_stopped");
    await closeFlowNodeQuestions(tx, args.runId, args.reason);
  }
  await releaseAssignmentForRun(
    tx as unknown as ExecutionDb,
    args.runId,
    "stopped",
  );

  await systemCloseActiveAssignmentsForRun({
    db: tx,
    runId: args.runId,
    reason: args.reason,
  });

  await emitWebhookEvent({
    db: tx,
    type: "run.review",
    projectId: requireRunProjectId(rows[0].projectId, args.runId),
    runId: args.runId,
    data: { source: "workbench" },
  });
  // ADR-163: an operator stop parks a delegated child in Review too, and a
  // Review nothing announces leaves its parent waiting forever. The cause
  // keeps the as-plan auto-promote from reading the stop as a completion.
  await emitDelegatedReviewIfChild(tx, {
    runId: args.runId,
    projectId: requireRunProjectId(rows[0].projectId, args.runId),
    taskId: rows[0].taskId,
    flowId: rows[0].flowId,
    runKind: rows[0].runKind,
    parentRunId: rows[0].parentRunId,
    cause: "operator_stop",
  });
}

export async function claimLifecycleOperation(args: {
  onAdmission?: (tx: ExecutionDb) => Promise<void>;
  database?: NodePgDatabase<typeof schema>;
  runId: string;
  workspaceId: string;
  operation: LifecycleOperationName;
  expectedRunStatus: WorkbenchRunStatus;
  // The acting user, whose `HumanWorking` claim must still be theirs under the
  // run lock; omitted by a system caller (GC, the reconciler recording a
  // vanished tree), which the policy never gated on the claim's owner.
  actorUserId?: string | null;
  replay?: {
    attemptId: string;
    assertOwner(tx: NodePgDatabase<typeof schema>): Promise<void>;
  };
}): Promise<LifecycleOperationClaim> {
  const client = args.database ?? db();

  return client.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: workspaces.id,
        removedAt: workspaces.removedAt,
        lifecycleOperationAttemptId: workspaces.lifecycleOperationAttemptId,
        lifecycleOperationName: workspaces.lifecycleOperationName,
        lifecycleOperationState: workspaces.lifecycleOperationState,
        lifecycleOperationLeaseExpiresAt:
          workspaces.lifecycleOperationLeaseExpiresAt,
        promotionState: workspaces.promotionState,
        promotionClaimedAt: workspaces.promotionClaimedAt,
      })
      .from(workspaces)
      .where(eq(workspaces.id, args.workspaceId))
      .for("update");
    const workspace = rows[0];

    if (!workspace) {
      throw new MaisterError(
        "PRECONDITION",
        `workspace not found for lifecycle operation: ${args.workspaceId}`,
      );
    }

    const requiresLiveTree =
      args.operation === "exportBranch" ||
      args.operation === "snapshotCommit" ||
      args.operation === "handoffBranch" ||
      args.operation === "sync" ||
      args.operation === "discardChanges" ||
      args.operation === "prOpen";

    if (requiresLiveTree && workspace.removedAt !== null) {
      log.warn(
        {
          runId: args.runId,
          workspaceId: args.workspaceId,
          operation: args.operation,
        },
        "[FIX:ADR-228] workbench lifecycle claim refused: workspace removed",
      );

      throw new MaisterError(
        "PRECONDITION",
        `workspace for run ${args.runId} has already been removed`,
        { details: { reason: "workspace_removed" } },
      );
    }

    const sameOperation =
      args.replay &&
      workspace.lifecycleOperationAttemptId === args.replay.attemptId &&
      workspace.lifecycleOperationName === args.operation;

    if (!sameOperation && !canReclaimLifecycle(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        `lifecycle operation already in progress for run ${args.runId}`,
        { details: { reason: "busy" } },
      );
    }

    // ADR-181 C26: a live PROMOTION claim owns the tree too (a rebase_merge
    // rebasing it, a PR push) — one writer per worktree, both directions.
    if (promotionClaimIsLive(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        `a promotion is in progress for run ${args.runId}`,
        { details: { reason: "busy" } },
      );
    }

    // The operation was admitted on the status its caller read; decide on the
    // status under the run's own lock, or a recover that flipped `Crashed ->
    // Running` in between hands the tree to an agent AND this operation. Taken
    // only once the slot is known free, workspace then run — the sync claim's
    // order — so it never waits on a holder's `recordDrop` (run, then workspace).
    const runRows = await tx
      .select({
        id: runs.id,
        status: runs.status,
        runKind: runs.runKind,
        agentKind: runs.agentKind,
        resultContract: runs.resultContract,
      })
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");
    const runStatus = runRows[0]?.status ?? null;

    if (
      runRows[0] &&
      args.operation !== "retention_gc" &&
      args.operation !== "reconciliation"
    )
      assertCodeDeliveryAllowed(runRows[0], args.operation);

    if (runStatus !== args.expectedRunStatus) {
      log.warn(
        {
          runId: args.runId,
          operation: args.operation,
          expectedRunStatus: args.expectedRunStatus,
          runStatus,
        },
        "workbench lifecycle claim refused: the run's status moved",
      );

      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} is ${runStatus ?? "missing"}, not ${args.expectedRunStatus} — another operation moved it`,
        { details: { reason: "busy" } },
      );
    }

    if (runStatus === "HumanWorking" && args.actorUserId !== undefined) {
      await requireReworkClaimOwner(args.runId, args.actorUserId, tx);
    }

    if (
      runRows[0]?.runKind === "scratch" &&
      (args.operation === "exportBranch" ||
        args.operation === "handoffBranch" ||
        args.operation === "prOpen")
    )
      await lockScratchPublicationSource(tx, args.runId);

    if (args.replay) await args.replay.assertOwner(tx);
    await args.onAdmission?.(tx as unknown as ExecutionDb);
    const attemptId = args.replay?.attemptId ?? randomUUID();
    const claimedAt = new Date();
    const leaseExpiresAt = new Date(
      claimedAt.getTime() + promotionClaimTimeoutSeconds() * 1000,
    );

    await tx
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationClaimedAt: claimedAt,
        lifecycleOperationLeaseExpiresAt: leaseExpiresAt,
        lifecycleOperationAttemptId: attemptId,
        lifecycleOperationName: args.operation,
        lifecycleOperationExpectedRunStatus: args.expectedRunStatus,
      })
      .where(eq(workspaces.id, args.workspaceId));

    log.debug(
      {
        runId: args.runId,
        workspaceId: args.workspaceId,
        operation: args.operation,
        attemptId,
      },
      "workbench lifecycle operation claimed",
    );

    return { attemptId, leaseExpiresAt };
  });
}

export async function renewLifecycleOperationLease(args: {
  database?: NodePgDatabase<typeof schema>;
  workspaceId: string;
  attemptId: string;
}): Promise<LifecycleOperationClaim> {
  const client = args.database ?? db();
  const leaseExpiresAt = new Date(
    Date.now() + promotionClaimTimeoutSeconds() * 1000,
  );
  const rows = await client
    .update(workspaces)
    .set({ lifecycleOperationLeaseExpiresAt: leaseExpiresAt })
    .where(
      and(
        eq(workspaces.id, args.workspaceId),
        eq(workspaces.lifecycleOperationState, "claiming"),
        eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
        gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
      ),
    )
    .returning({ id: workspaces.id });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `lifecycle operation lease lost for workspace ${args.workspaceId}`,
    );
  }

  return { attemptId: args.attemptId, leaseExpiresAt };
}

export async function finalizeLifecycleOperation(args: {
  database?: NodePgDatabase<typeof schema>;
  workspaceId: string;
  attemptId: string;
  state: LifecycleOperationState;
  handoff?: {
    branch: string;
    remote: string;
    at: Date;
  };
}): Promise<void> {
  const client = args.database ?? db();
  const update =
    args.state === "done"
      ? {
          ...RELEASED_LIFECYCLE_CLAIM,
          ...(args.handoff
            ? {
                handoffBranch: args.handoff.branch,
                handoffRemote: args.handoff.remote,
                handoffAt: args.handoff.at,
              }
            : {}),
        }
      : {
          lifecycleOperationState: "failed",
          lifecycleOperationClaimedAt: null,
          lifecycleOperationLeaseExpiresAt: null,
          lifecycleOperationAttemptId: args.attemptId,
        };

  const rows = await client
    .update(workspaces)
    .set(update)
    .where(
      and(
        eq(workspaces.id, args.workspaceId),
        eq(workspaces.lifecycleOperationAttemptId, args.attemptId),
        ...(args.state === "done"
          ? [
              eq(workspaces.lifecycleOperationState, "claiming"),
              gt(workspaces.lifecycleOperationLeaseExpiresAt, new Date()),
            ]
          : []),
      ),
    )
    .returning({ id: workspaces.id });

  if (rows.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      `lifecycle operation claim lost for workspace ${args.workspaceId}`,
    );
  }

  log.debug(
    {
      workspaceId: args.workspaceId,
      attemptId: args.attemptId,
      state: args.state,
    },
    "workbench lifecycle operation finalized",
  );
}
