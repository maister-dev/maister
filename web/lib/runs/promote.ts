import "server-only";

import type { Run, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { PublishedTarget } from "@/lib/workbench-git/publication";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type { CompletionAuthorization } from "@/lib/auto-promotion/promotion-claim";
import type { WorkspacePublicationSnapshot } from "../../../runtime/workspace-publication";
import type { ReviewedPromotionSource } from "@/lib/runs/promotion-operation";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { requireWorkspaceReadOwner } from "@/lib/execution-host/workspace-read-authority";

import { and, desc, eq, or, sql } from "drizzle-orm";
import pino from "pino";

import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";

import { requireLegacyWorkspacePaths } from "@/lib/execution-host/legacy-workspace";
import { getAssignmentById } from "@/lib/execution-host/assignments";
import { getCommand, insertCommand } from "@/lib/execution-host/commands";
import {
  readAddressedWorkspacePublicationTarget,
  readAddressedWorkspacePullRequest,
  readAddressedWorkspaceStatus,
} from "@/lib/execution-host/workspace-preparation";
import {
  nextRetainedWorkspaceFence,
  settleRetainedWorkspaceCommand,
} from "@/lib/execution-host/workspace-retained-operation";
import {
  RetainedWorkspacePublishSchema,
  WorkspacePublishedPullRequestSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
import { readAddressedReviewFingerprint } from "@/lib/runs/review-source";
import {
  assertScratchRunVisibleForActor,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import {
  createAssignment,
  ensureUserActor,
  findActiveAssignmentForRun,
  systemCloseActiveAssignmentsForRun,
} from "@/lib/assignments/service";
import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import { observeCompletionCandidate } from "@/lib/auto-promotion/completion-readers";
import {
  evaluatePromotionClaim,
  readRetainedMergeClaim,
} from "@/lib/auto-promotion/promotion-claim";
import { recordAutonomousDecision } from "@/lib/auto-promotion/decisions";
import { recordArtifact } from "@/lib/flows/graph/artifact-store";
import { assertEvidenceReady } from "@/lib/flows/graph/evidence-readiness";
import { gcAgeDays } from "@/lib/instance-config";
import {
  canReclaimLifecycle,
  lifecycleClaimIsStale,
  promotionClaimIsLive,
} from "@/lib/runs/lifecycle-claim";
import { type SyncActor } from "@/lib/runs/sync-target";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { closingReferenceForRun } from "@/lib/tasks/external-source/service";
import {
  deliveryPolicyFromLegacyPromotionMode,
  effectivePromotionModeFromPolicy,
  legacyPromotionModeFromStrategy,
  resolveDeliveryPolicy,
  strategyFromLegacyPromotionMode,
  type DeliveryPolicy,
  type DeliveryPolicyOverride,
  type EffectivePromotionMode,
  type LegacyPromotionMode,
  type StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import {
  countFailureTerminalSharedSiblings,
  countUnsettledSharedSiblings,
  resolveSharedTreeWorkspaceForUpdate,
} from "@/lib/runs/shared-tree";
import {
  branchExists,
  branchUpstream,
  currentBranchName,
  deliveryCommitStats,
  deliveryHistoryStats,
  fetchRemote,
  findEvidenceBoundMerge,
  findTargetMergeByRunId,
  headCommit,
  inspectDeliveryBase,
  listRemotes,
  promoteLocalMerge,
  promoteRebaseMerge,
  pushBranch,
  remoteBranchHead,
  resolveBaseCommit,
  resolveBaseRef,
  squashRunBranch,
  statusPorcelain,
} from "@/lib/worktree";
import {
  defaultPublicationRemote,
  recordPublished,
  resolvePublishName,
} from "@/lib/workbench-git/publication";
import { WORKTREE_ACTION_STATUSES } from "@/lib/workbench-git/policy";
import {
  mergedPullRequestBehind,
  preflightedPrAdapter,
  readRecordedPullRequest,
  type RecordedPullRequest,
} from "@/lib/workbench-git/pull-request";
import { readWorktreeProvenanceForPromotion } from "@/lib/worktree-provenance";
import {
  autonomousCompletionFromSnapshot,
  commitsFromSnapshot,
} from "@/lib/runs/execution-policy";
import { assertPushKeepsPublication } from "@/lib/runs/publication-guard";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import {
  resolveAutoPromotionConfig,
  type LaneClass,
} from "@/lib/auto-promotion/config";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { runs, scratchRuns, tasks, workspaces, projects } =
  schemaModule as unknown as Record<string, any>;

// FIXME(any): route + tests pass a minimal drizzle-like fake / a Testcontainers
// pg client; both expose select/update/transaction.
type Db = any;

const log = pino({
  name: "promote-run",
  level: process.env.LOG_LEVEL ?? "info",
});

export type PromoteRunInput = {
  mode?: LegacyPromotionMode;
  deliveryPolicyOverride?: DeliveryPolicyOverride;
  targetBranch?: string;
  reviewedTargetCommit?: string;
  reviewedSource?: ReviewedPromotionSource;
  allowTargetDrift?: boolean;
  autoOnReady?: boolean;
  // ADR-141: `ai_rebase_merge` opt-in one-click chaining. Default OFF
  // (two-step: on conflict the resolver returns the run to Review for a manual
  // clean re-promote). When true, a verified resolver resolution best-effort
  // chains `promoteRun(rebase_merge)` to Done (failure degrades to the clean
  // two-step Review state — benign W6, no new stuck state / crash window).
  autoFinalize?: boolean;
  // ADR-126 T11: auto-promotion attribution. When present, finalize writes
  // `workspaces.promotion_lane = laneClass` (the "auto" glyph datum). Omitted by
  // every human/scratch/child caller — no behavior change for them.
  attribution?: { source: "auto_promotion"; laneClass: LaneClass };
};

const enginePromotion = Symbol("enginePromotion");

export type PromoteRunContext = {
  sessionUser: { id: string; name?: string | null; email?: string | null };
  authorize: (projectId: string) => Promise<void>;
  // M37 (ADR-100): WHO is promoting. Absent ⇒ the human session user (existing
  // behavior). An ORCHESTRATOR-driven promote (run_promote / as-plan
  // auto-promote) passes a non-user actor: the promotion is owner-less
  // (promotion_owner_user_id null) and a merge conflict aborts to a typed
  // CONFLICT instead of opening a human merge-conflict assignment — the
  // coordinator / auto-promote leaves the child in Review for a human to resolve.
  actor?:
    { kind: "user" } | { kind: "agent"; agentId: string } | { kind: "system" };
  [enginePromotion]?: { hosts?: Pick<ExecutionHosts, "forAssignment"> };
};

// M37 (ADR-100): the promotion owner — the session user for a human promote,
// null for an orchestrator-driven (agent/system) promote.
function isHumanPromotion(ctx: PromoteRunContext): boolean {
  return ctx.actor === undefined || ctx.actor.kind === "user";
}

function resolvePromotionOwnerUserId(ctx: PromoteRunContext): string | null {
  return isHumanPromotion(ctx) ? ctx.sessionUser.id : null;
}

// Whether a promotion runs unattended (nobody at the keyboard). Auto delivery
// (`deliverRunIfAutoReady`) and the token/orchestrator auto-promoter set NO
// `ctx.actor` — they identify ONLY by these flags — so every authority decision
// must read this, not `ctx.actor` alone, or it mistakes a machine for the
// session user.
function isUnattendedPromotion(input: PromoteRunInput): boolean {
  return (
    input.autoOnReady === true || input.attribution?.source === "auto_promotion"
  );
}

// ADR-141: WHO to record on the branch-sync attempt when an `ai_rebase_merge`
// promotion delegates to the resolver. `ctx.actor` is the canonical authority —
// hardcoding `{user, sessionUser.id}` stamped a phantom human on the ledger of a
// FORCE-PUSH for every machine promotion. `resolvedMode` comes from the project
// delivery policy, not from `input.mode`, so the ADR-126 cron lane (whose
// sessionUser.id is the synthetic `auto-promotion:<projectId>`) and the
// orchestrator (`orchestrator:<projectId>`) both reach it — and
// `run_sync_attempts.actor_id` has no FK, so those placeholders wrote silently.
// Both placeholders' own comments state they are never dereferenced for a
// non-user actor. Mirrors `socialActorForToken`, the ext routes' mapper.
function syncActorForPromotion(
  ctx: PromoteRunContext,
  input: PromoteRunInput,
): SyncActor {
  if (ctx.actor?.kind === "agent") {
    return { type: "agent", id: ctx.actor.agentId };
  }
  if (ctx.actor?.kind === "system" || isUnattendedPromotion(input)) {
    return { type: "system", id: null };
  }

  return { type: "user", id: ctx.sessionUser.id };
}

export type PromoteRunResult = {
  ok: true;
  mode: LegacyPromotionMode | EffectivePromotionMode;
  deliveryPolicy?: DeliveryPolicy;
  commit?: string;
  pullRequestUrl: string | null;
  prNumber?: number | null;
  publication?: PublishedTarget;
  // ADR-141: set only for `ai_rebase_merge` when a rebase conflict was
  // delegated to the AI resolver (the promotion is deferred — the run is now
  // `Running` under the sync claim; UI surfaces "conflicts resolved — re-promote
  // to finish", or auto-finalizes when `autoFinalize` was set).
  resolverLaunched?: boolean;
};

// ADR-181 D12: the statuses a parked finalize takes to Done — every status the
// tree may be operated in except Review (a finalize there IS `promoteRun`) and
// Done (already finalized). One source with the git policy.
const PARKED_FINALIZE_STATUSES: ReadonlySet<string> = new Set(
  [...WORKTREE_ACTION_STATUSES].filter((s) => s !== "Review" && s !== "Done"),
);

// Workspace states that may be (re)claimed by a fresh promote attempt. A
// `claiming` state is reclaimable only once its claim has gone stale (handled
// separately, see canReclaim).
// ADR-141: a reopened Done run (promotion_state='reopened') is
// re-promotable — its claim is reclaimable just like a fresh/failed one.
const RECLAIMABLE_STATES = new Set(["none", "failed", "reopened"]);

function canReclaim(workspace: {
  promotionState?: string | null;
  promotionClaimedAt?: Date | null;
}): boolean {
  const state = workspace.promotionState ?? "none";

  if (RECLAIMABLE_STATES.has(state)) return true;

  if (state === "claiming") return !promotionClaimIsLive(workspace);

  return false;
}

// The promotion side of "one writer per worktree", under the workspace row lock
// every caller already holds.
function assertNoLiveWorkbenchClaim(workspace: any): void {
  // ADR-141 reverse fence (the sync↔promotion double fence): refuse while a
  // branch sync holds the shared workspace lifecycle slot. The forward fence
  // lives in syncRunTarget (refuses when promotion_state is claiming/done), so
  // the two are mutually exclusive under the same FOR UPDATE workspace lock.
  //
  // The staleness carve-out mirrors `canReclaimLifecycle` (and `canReclaim`),
  // and is the belt-and-braces recovery for a claim that was stranded
  // rather than held: an unbounded fence turns one crash between a sync's
  // terminal-phase write and its claim release into a PERMANENT refusal of
  // promotion and every other lifecycle op, with no exit but hand-written SQL.
  if (
    workspace.lifecycleOperationName === "sync" &&
    workspace.lifecycleOperationState === "claiming" &&
    !lifecycleClaimIsStale(workspace)
  ) {
    throw new MaisterError(
      "CONFLICT",
      "a branch sync is in progress for this run",
    );
  }

  // ADR-181 C26: one writer per worktree covers promotion too — a live claim
  // of ANY workbench op (publish, discard, re-attach, …) owns the tree, by the
  // same lease rule the lifecycle service reclaims by.
  if (
    workspace.lifecycleOperationName !== "sync" &&
    workspace.lifecycleOperationState === "claiming" &&
    !canReclaimLifecycle(workspace)
  ) {
    throw new MaisterError(
      "CONFLICT",
      `a workbench ${workspace.lifecycleOperationName ?? "operation"} is in progress for this run`,
    );
  }
}

async function loadRun(db: Db, runId: string): Promise<any> {
  const rows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = rows[0];

  if (!run) {
    throw unavailableScratchRun();
  }

  assertCodeDeliveryAllowed(run, "promote");

  return run;
}

async function loadRunForUpdate(db: Db, runId: string): Promise<any> {
  const rows = await db
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");

  if (!rows[0]) {
    throw unavailableScratchRun();
  }

  assertCodeDeliveryAllowed(rows[0], "promote");

  return rows[0];
}

async function loadWorkspaceForUpdate(db: Db, runId: string): Promise<any> {
  const rows = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");
  const workspace = rows[0];

  if (!workspace) {
    throw new MaisterError("PRECONDITION", `workspace not found: ${runId}`);
  }
  if (workspace.removedAt) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace already removed for run: ${runId}`,
    );
  }

  return workspace;
}

// Route the promote workspace load through the shared-tree resolver for a shared
// writable child; `own` / scratch / PR runs keep the run-id-scoped lookup.
async function loadPromotionWorkspaceForUpdate(db: Db, run: any): Promise<any> {
  if (run.workspaceMode === "shared" && run.agentWorkspace === "worktree") {
    return resolveSharedTreeWorkspaceForUpdate(db, run);
  }

  return loadWorkspaceForUpdate(db, run.id);
}

async function loadProject(db: Db, projectId: string): Promise<any> {
  const rows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));

  return rows[0] ?? null;
}

async function createMergeConflictAssignment(args: {
  db: Db;
  run: any;
  workspace: any;
  sessionUser: PromoteRunContext["sessionUser"];
  targetBranch: string;
}): Promise<void> {
  const existing = await findActiveAssignmentForRun({
    db: args.db,
    runId: args.run.id,
    actionKinds: ["merge_conflict"],
  });

  if (existing !== null) {
    log.info(
      {
        runId: args.run.id,
        projectId: args.run.projectId,
        assignmentId: existing.id,
        targetBranch: args.targetBranch,
      },
      "merge-conflict assignment already active",
    );

    return;
  }

  const actor = await ensureUserActor({
    db: args.db,
    projectId: args.run.projectId,
    userId: args.sessionUser.id,
    label:
      args.sessionUser.name ?? args.sessionUser.email ?? args.sessionUser.id,
  });

  await createAssignment({
    db: args.db,
    projectId: args.run.projectId,
    runId: args.run.id,
    taskId: args.run.taskId ?? null,
    actionKind: "merge_conflict",
    roleRefs: [],
    title: `Resolve merge conflict into ${args.targetBranch}`,
    createdByActorId: actor.id,
    branch: args.workspace.branch,
    ref: args.targetBranch,
  });

  log.info(
    {
      runId: args.run.id,
      projectId: args.run.projectId,
      actorId: actor.id,
      branch: args.workspace.branch,
      targetBranch: args.targetBranch,
    },
    "merge-conflict assignment created",
  );
}

// Best-effort promotion diff artifact (git-range base→run). Never fails the
// finalize: a missing base/head is non-fatal evidence, not a promotion blocker.
async function recordPromotionArtifact(args: {
  db: Db;
  run: any;
  workspace: any;
  baseCommit: string | null;
}): Promise<void> {
  if (!args.baseCommit) return;

  try {
    await recordArtifact(
      {
        runId: args.run.id,
        nodeId: null,
        nodeAttemptId: null,
        artifactDefId: null,
        kind: "diff",
        producer: "runner",
        id: `promote:${args.run.id}:diff`,
        locator: {
          kind: "git-range",
          baseCommit: args.baseCommit,
          headRef: args.workspace.branch,
        },
      },
      args.db,
    );
  } catch (err) {
    log.warn(
      { runId: args.run.id, err: (err as Error).message },
      "promotion diff artifact record failed (non-fatal)",
    );
  }
}

async function promoteMergeSideEffect(args: {
  mode: "local_merge" | "rebase_merge";
  projectRepoPath: string;
  sourceBranch: string;
  sourceWorktreePath: string;
  targetBranch: string;
  provenance?: { runId: string; task?: string; flow?: string };
  expected?: { head: string; base: string; runId: string; attemptId: string };
}): Promise<string> {
  if (args.mode === "rebase_merge") {
    return promoteRebaseMerge({
      projectRepoPath: args.projectRepoPath,
      sourceBranch: args.sourceBranch,
      targetBranch: args.targetBranch,
      worktreePath: args.sourceWorktreePath,
    });
  }

  return promoteLocalMerge({
    projectRepoPath: args.projectRepoPath,
    sourceBranch: args.sourceBranch,
    targetBranch: args.targetBranch,
    provenance: args.provenance,
    ...(args.expected ? { expected: args.expected } : {}),
  });
}

async function promotionProvenance(args: {
  expectedRunId: string;
  worktreePath: string;
}): Promise<{ runId: string; task?: string; flow?: string } | null> {
  const metadata = await readWorktreeProvenanceForPromotion(args.worktreePath);

  if (metadata === null) {
    log.info(
      { runId: args.expectedRunId, worktreePath: args.worktreePath },
      "[FIX:legacy-provenance] promoting legacy worktree without trailer recovery",
    );

    return null;
  }

  if (metadata.runId !== args.expectedRunId) {
    throw new MaisterError(
      "PRECONDITION",
      `managed provenance Run ID conflicts with promotion root: expected ${args.expectedRunId}`,
    );
  }

  return metadata;
}

async function captureFinalDeliveryStat(args: {
  projectRepoPath: string;
  targetBefore: string;
  targetBranch: string;
}): Promise<{ files: number; additions: number; deletions: number }> {
  return await deliveryHistoryStats({
    worktreePath: args.projectRepoPath,
    baseRef: args.targetBefore,
    branch: args.targetBranch,
  });
}

function resolvePromotionPolicy(args: {
  input: PromoteRunInput;
  run: any;
  workspace: any;
  project: any | null;
}): DeliveryPolicy {
  const projectMainBranch =
    args.project?.mainBranch ??
    args.input.targetBranch ??
    args.workspace.targetBranch ??
    "main";
  const snapshot = args.run.deliveryPolicySnapshot as DeliveryPolicy | null;

  if (snapshot?.strategy === "publish_branch") return snapshot;

  const legacyPolicy = deliveryPolicyFromLegacyPromotionMode({
    projectPromotionMode:
      args.workspace.promotionMode ?? args.project?.promotionMode ?? null,
    projectMainBranch,
  });
  const projectPolicy =
    (args.project?.deliveryPolicyDefault as StoredDeliveryPolicy | null) ??
    null;
  const basePolicy = snapshot ?? projectPolicy ?? legacyPolicy;
  const modeOverride = args.input.mode
    ? { strategy: strategyFromLegacyPromotionMode(args.input.mode) }
    : {};

  return resolveDeliveryPolicy({
    projectDefault: basePolicy,
    projectPromotionMode: args.workspace.promotionMode,
    projectMainBranch,
    launchOverride: {
      ...modeOverride,
      ...args.input.deliveryPolicyOverride,
      ...(args.input.targetBranch
        ? { targetBranch: args.input.targetBranch }
        : {}),
    },
  });
}

// ADR-181 D11 step 2 — the ONE rule a promotion target passes, for a promotion
// and for the run git panel's Open PR: it resolves to a commit in the parent
// checkout. Returns that commit, the target's live tip.
export async function resolvePromotionTarget(args: {
  projectRepoPath: string;
  targetBranch: string;
}): Promise<string> {
  try {
    return await resolveBaseCommit({
      projectRepoPath: args.projectRepoPath,
      baseRef: args.targetBranch,
    });
  } catch (err) {
    if (isMaisterError(err) && err.code === "PRECONDITION") {
      throw new MaisterError("PRECONDITION", err.message, {
        cause: err,
        details: { reason: "target_branch_unknown" },
      });
    }

    throw err;
  }
}

// ADR-181 D13: a scratch run is target-locked (no flow relaxation, no drift) —
// to its recorded target, else its base — for a promotion and for Open PR.
export function scratchPromotionTarget(
  scratch: { baseBranch: string; targetBranch: string | null },
  requested: string | null | undefined,
): string {
  const locked = scratch.targetBranch ?? scratch.baseBranch;
  const target = requested ?? locked;

  if (target !== locked) {
    throw new MaisterError(
      "PRECONDITION",
      `promotion target branch is outside project policy: ${target}`,
      { details: { reason: "target_locked" } },
    );
  }

  return target;
}

// ADR-181 C5: what a `run.promoted` event is attributed to. `pr_finalize` is
// minted only by the parked finalize (`finalizeParkedPullRequest`), which never
// enters `promoteRun`, so `PromoteRunInput.attribution` keeps its one value.
type PromotionAttribution =
  NonNullable<PromoteRunInput["attribution"]> | { source: "pr_finalize" };

async function maybePushTargetBranch(args: {
  db: Db;
  claim: FlowClaim;
  commit: string;
}): Promise<void> {
  if (args.claim.policy.push !== "on_success") return;

  try {
    await pushBranch({
      projectRepoPath: args.claim.workspace.parentRepoPath,
      remote: "origin",
      branch: args.claim.resolvedTarget,
    });
    log.info(
      {
        runId: args.claim.run.id,
        projectId: args.claim.run.projectId,
        mode: args.claim.resolvedMode,
        targetBranch: args.claim.resolvedTarget,
        commit: args.commit,
      },
      "flow run target branch pushed after promotion",
    );
  } catch (err) {
    await markPromotionFailed(
      args.db,
      args.claim.workspace.id,
      args.claim.attemptId,
    );
    log.warn(
      {
        runId: args.claim.run.id,
        projectId: args.claim.run.projectId,
        mode: args.claim.resolvedMode,
        targetBranch: args.claim.resolvedTarget,
        command: `git push origin ${args.claim.resolvedTarget}`,
        parentRepoPath: args.claim.workspace.parentRepoPath,
        err: (err as Error).message,
      },
      "flow run promotion degraded to manual after push failure",
    );
    throw err;
  }
}

// Whether the run's commit policy collapses base..HEAD pre-promotion (C2). This
// is the RETRY-STABLE force-push signal for PR mode: it derives from the
// IMMUTABLE execution-policy snapshot, NOT from a per-attempt squash result. A
// transient push failure leaves the local branch already rewritten and the claim
// retryable; on the reclaim the squash is a no-op (≤1 commit), so a result-based
// force decision would drop to a non-forced push and hit a non-fast-forward
// against the un-updated remote. The policy predicate keeps the reclaim forcing.
function squashesRunHistory(claim: FlowClaim): boolean {
  if (claim.run.runKind !== "flow" || !claim.baseCommit) return false;
  const commitPolicy = commitsFromSnapshot(claim.run.executionPolicy);

  return (
    commitPolicy === "squash_rework" || commitPolicy === "squash_on_promote"
  );
}

// C2 (execution-policy commits): collapse the run branch's history (base..HEAD)
// into one commit pre-promotion for flow runs whose policy is squash_rework /
// squash_on_promote. Tree-preserving inside squashRunBranch; any drift/failure
// silently keeps the original history (keep_all). Applies to BOTH merge and PR
// promotions. Idempotent: a no-op (≤1 commit) on a reclaim after a prior attempt
// already squashed. Skipped for keep_all/defer + legacy rows lacking a base
// commit. The PR force-push decision is the policy predicate (squashesRunHistory),
// NOT this op's result, so it survives a transient-push retry.
async function squashForCommitPolicy(
  claim: FlowClaim,
  runId: string,
  baseCommit: string,
): Promise<void> {
  if (!squashesRunHistory(claim)) return;
  const commitPolicy = commitsFromSnapshot(claim.run.executionPolicy);

  try {
    const squash = await squashRunBranch({
      worktreePath: claim.workspace.worktreePath,
      baseCommit,
      message: `maister: run ${runId} (history squashed for promote)`,
    });

    log.info(
      {
        runId,
        commitPolicy,
        squashed: squash.squashed,
        collapsed: squash.collapsed,
        reason: squash.reason,
      },
      "[squash] commit-policy applied pre-promote",
    );
  } catch (err) {
    // Squash is best-effort; never let it fail the promote (keep_all).
    log.error(
      { runId, commitPolicy, err: (err as Error).message },
      "[squash] threw — promoting original history (keep_all)",
    );
  }
}

// ---- workspace-backed flow/agent promotion -------------------------------

async function promoteWorkspaceRun(
  runId: string,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
  db: Db,
): Promise<PromoteRunResult> {
  const request = ctx[enginePromotion];
  const observe = async (
    run: typeof schemaModule.runs.$inferSelect,
    workspace: Workspace,
  ) => {
    try {
      return await observeCompletionCandidate(
        db,
        run,
        workspace,
        request?.hosts,
      );
    } catch (error: unknown) {
      if (!isMaisterError(error)) throw error;
      log.warn(
        { runId, code: error.code },
        "autonomous promotion candidate unavailable",
      );

      return null;
    }
  };
  const candidate = request ? await loadRun(db, runId) : null;
  const [candidateWorkspace] = request
    ? await db.select().from(workspaces).where(eq(workspaces.runId, runId))
    : [];
  const retained =
    candidate && candidateWorkspace && canReclaim(candidateWorkspace)
      ? await readRetainedMergeClaim(db, candidate, candidateWorkspace)
      : null;
  const witnessedMerge =
    retained && candidateWorkspace?.targetBranch
      ? await findEvidenceBoundMerge({
          projectRepoPath: candidateWorkspace.parentRepoPath,
          targetBranch: candidateWorkspace.targetBranch,
          runId,
          attemptId: retained.effectAttemptId,
          head: retained.authorization.head,
          base: retained.authorization.base,
        })
      : null;
  const observed =
    !witnessedMerge && candidate && candidateWorkspace
      ? await observe(candidate, candidateWorkspace)
      : null;

  // ADR-150 (enforcing ADR-142 D3): launched-lineage runs never auto-promote —
  // winner promotion is the explicit human path (a launched Evaluation
  // participant; observed participants are excluded by construction). The guard
  // lives HERE, at the flow/task promotion apply site,
  // because auto delivery (deliverRunIfAutoReady) and the token/orchestrator
  // auto-promoter (which set autoOnReady) reach promotion OUTSIDE the ADR-126
  // sweep, whose SQL prefilter alone cannot cover them. Only HUMAN promotes set
  // neither flag, so they are allowed. (`promoteScratchRun` is the other apply
  // site but needs no guard — launched-lineage rows are inserted only in
  // launchRun / evaluation recipe launch, so a scratch run can never be one.)
  if (isUnattendedPromotion(input) && (await isLaunchedLineageRun(db, runId))) {
    throw new MaisterError(
      "PRECONDITION",
      "launched-lineage run cannot auto-promote — decide the study and promote the winner explicitly",
      { details: { launchedLineage: true } },
    );
  }

  // ---- Claim tx: short, commits BEFORE any side-effect (§3.2 step 1). The
  // SELECT … FOR UPDATE row lock serializes concurrent claims: the second waits
  // for the first to commit, then sees a fresh `claiming` and is refused.
  const decision = await db.transaction(async (tx: Db) => {
    // M37 (ADR-102): load the run FIRST so a shared writable child resolves + locks
    // the shared TREE workspace by `(root_run_id, workspace_mode='shared')`, not its
    // own (absent) row. `own` / scratch keep the run-id lookup.
    const run = await loadRun(tx, runId);
    const retainedWorkspace: Workspace = await loadPromotionWorkspaceForUpdate(
      tx,
      run,
    );

    if (retainedWorkspace.ownershipKind === "host_owned")
      return inspectAddressedPromotion(tx, run, retainedWorkspace, input, ctx);
    const workspace = requireLegacyWorkspacePaths(retainedWorkspace);

    // A terminal follow-up stays PRECONDITION. A contender that read Review
    // must instead observe the winner's ownership before its changed status/tip.
    if (run.status !== "Review") {
      throw new MaisterError(
        "PRECONDITION",
        `${run.runKind} run must be Review before promotion: ${run.status}`,
      );
    }

    await ctx.authorize(run.projectId);
    await assertNativeProjectPublication(() => tx, run);
    assertNoLiveWorkbenchClaim(workspace);

    if (!canReclaim(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        "promotion already in progress for this run",
      );
    }

    // Re-read run.status UNDER the workspace lock for a NON-shared promote (the row the
    // rework fence also locks — see reworkChildRun). The loadRun above is lock-free, so
    // a concurrent rework that wins the workspace lock and CASes Review→Running while
    // this claim waited would leave the first read stale-`Review`, and the non-shared
    // lockless-merge finalize (no status re-guard) would clobber the rework's work back
    // to Done (a lost update — Codex adversarial review). A SHARED tree relies on the C1
    // finalize re-check (countUnsettledSharedSiblings) + the F1 rework fence instead, so
    // it keeps the first read. Immutable run fields keep the first read.
    const isSharedTreeClaim =
      run.workspaceMode === "shared" && run.agentWorkspace === "worktree";
    const liveRun = isSharedTreeClaim
      ? run
      : request
        ? await loadRunForUpdate(tx, runId)
        : await loadRun(tx, runId);
    const liveStatus = liveRun.status;

    if (liveStatus !== "Review") {
      throw new MaisterError(
        "PRECONDITION",
        `${run.runKind} run must be Review before promotion: ${liveStatus}`,
      );
    }
    const recovery =
      witnessedMerge &&
      retained &&
      workspace.id === candidateWorkspace?.id &&
      workspace.targetBranch === candidateWorkspace.targetBranch &&
      workspace.promotionAttemptId === retained.attemptId &&
      liveRun.reviewEnteredAt?.toISOString() ===
        retained.authorization.reviewEpoch
        ? { commit: witnessedMerge, effectAttemptId: retained.effectAttemptId }
        : null;
    const authorization =
      recovery && retained
        ? retained.authorization
        : request
          ? await evaluatePromotionClaim(tx, liveRun, workspace, observed)
          : null;

    if (request && !authorization) return null;

    // ADR-126: auto-promotion-only supersede gate. A user promotion hold or a
    // project lane-disable committed AFTER the sweep evaluated eligible but before
    // this claim must abort the merge — the Hold UI and master toggle mean "stop
    // new auto-promotions". Re-reading under the claim tx shrinks the exposure to
    // the claim interior. Human / scratch / orchestrator promotes never set
    // attribution, so they are unaffected.
    if (input.attribution?.source === "auto_promotion") {
      if (liveRun.promotionHold) {
        throw new MaisterError(
          "CONFLICT",
          "auto-promotion superseded — a promotion hold was set",
          { details: { autoPromotionSuperseded: "held" } },
        );
      }

      const resolved = resolveAutoPromotionConfig(
        (await loadProject(tx, run.projectId)) ?? { id: run.projectId },
      );

      if (resolved.source === "invalid" || !resolved.config.enabled) {
        throw new MaisterError(
          "CONFLICT",
          "auto-promotion superseded — project lane config disabled",
          { details: { autoPromotionSuperseded: "disabled" } },
        );
      }
    }

    // T9 (ADR-102): promote-time settled-gate (defense in depth with the
    // orchestrator_resume wake). A shared tree is ONE branch — refuse to merge a
    // half-built tree while ANY shared sibling of the tree (same root_run_id) is
    // still in a writable status (the complement of SETTLED_RUN_STATUSES). This
    // claim-tx gate is the FIRST line; its allocator-workspace lock is released at
    // commit, so the finalize tx RE-RUNS this same check under its own lock (C1) to
    // catch a sibling that re-opens (rework) during the lockless merge. own/scratch
    // skip it.
    if (run.workspaceMode === "shared" && run.agentWorkspace === "worktree") {
      const blockingSiblingCount = await countUnsettledSharedSiblings(
        tx,
        run.rootRunId,
      );

      if (blockingSiblingCount > 0) {
        log.info(
          { runId, rootRunId: run.rootRunId, blockingSiblingCount },
          "shared-tree promote refused — a sibling is still writable",
        );
        throw new MaisterError(
          "PRECONDITION",
          `shared-tree promote blocked — ${blockingSiblingCount} shared sibling(s) of the tree still writable`,
        );
      }

      // F2 (ADR-102) — claim-tx PRE-merge twin of the finalize FIX B failure-terminal
      // gate (Codex adversarial review). The settled-gate above treats Failed | Crashed
      // | Abandoned as SETTLED, so it does NOT block a tree whose shared sibling reached
      // a failure-terminal status with partial, unreviewed commits on the ONE shared
      // branch. Catching that only in the finalize tx (post-merge) would already have
      // mutated the target before the abort. For a NON-human promote (the orchestrator's
      // run_promote AND the as-plan auto-promoter — neither reviews the tree-diff) refuse
      // HERE, before any git side-effect, so an already-failed sibling never reaches the
      // merge. A human manual promote stays allowed (the whole tree-diff, incl. the
      // failed sibling's work, was reviewed — F2 Option B). The finalize FIX B stays the
      // under-lock backstop for a sibling that fails DURING the lockless merge window.
      if (!isHumanPromotion(ctx)) {
        const failureTerminalSiblingCount =
          await countFailureTerminalSharedSiblings(tx, run.rootRunId);

        if (failureTerminalSiblingCount > 0) {
          log.info(
            { runId, rootRunId: run.rootRunId, failureTerminalSiblingCount },
            "shared-tree promote refused — a sibling is failure-terminal (tree needs human attention)",
          );
          throw new MaisterError(
            "PRECONDITION",
            `shared-tree promote refused — ${failureTerminalSiblingCount} shared sibling(s) of the tree reached a failure-terminal status; tree needs human attention`,
          );
        }
      }
    }

    // Legacy-row fallback (§3.6): derive a missing target branch from the
    // project's main branch, never a silent null into git. Policy-era rows use
    // the run snapshot; pre-policy rows keep the old workspace/request mode.
    let project: any = null;
    const needsProjectFallback =
      (!run.deliveryPolicySnapshot && !workspace.promotionMode) ||
      (!input.targetBranch && !workspace.targetBranch);

    if (needsProjectFallback) {
      project = await loadProject(tx, run.projectId);
    }

    const policy = resolvePromotionPolicy({
      input,
      run: liveRun,
      workspace,
      project,
    });
    const resolvedTarget = policy.targetBranch ?? null;

    if (!resolvedTarget) {
      throw new MaisterError(
        "PRECONDITION",
        "legacy run lacks branch metadata — relaunch to promote",
      );
    }

    const resolvedMode = effectivePromotionModeFromPolicy(policy);

    if (
      resolvedMode === "publish_branch" &&
      (run.deliveryPolicySnapshot?.strategy !== "publish_branch" || !run.taskId)
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "branch delivery must be selected when launching a task run",
      );
    }
    const promotionMode =
      resolvedMode === "publish_branch"
        ? resolvedMode
        : legacyPromotionModeFromStrategy(resolvedMode);

    if (
      resolvedMode === "publish_branch" &&
      input.autoOnReady &&
      ctx.actor?.kind === "system" &&
      policy.trigger !== "auto_on_ready"
    ) {
      throw new MaisterError(
        "CONFLICT",
        "automatic branch delivery was canceled",
      );
    }

    if (
      !recovery &&
      (run.runKind === "flow" || resolvedMode === "publish_branch")
    ) {
      // Readiness re-gate (T2.3) — NO claim, NO git on a not-ready verdict.
      const readiness = await assertEvidenceReady(runId, "review", tx);

      log.debug(
        {
          runId,
          ready: readiness.ready,
          reasons: readiness.reasons,
        },
        "promote readiness verdict",
      );

      if (!readiness.ready) {
        throw new MaisterError(
          "PRECONDITION",
          `promotion blocked — evidence not ready: ${readiness.reasons.join("; ")}`,
        );
      }
    }

    if (resolvedMode !== "publish_branch") {
      // Target-drift gate (Codex F6, §3.7). reviewedTargetCommit is required on
      // EVERY flow promotion (never promote blind), and the target is ALWAYS
      // resolved — proving it exists before a claim or any side-effect.
      // allowTargetDrift waives ONLY the SHA-equality comparison; it never skips
      // the reviewed-SHA input or the target-existence check.
      if (!input.autoOnReady && !input.reviewedTargetCommit) {
        throw new MaisterError(
          "PRECONDITION",
          "reviewedTargetCommit is required",
        );
      }

      const liveTip = await resolvePromotionTarget({
        projectRepoPath: workspace.parentRepoPath,
        targetBranch: resolvedTarget,
      });

      if (
        !input.autoOnReady &&
        !input.allowTargetDrift &&
        liveTip !== input.reviewedTargetCommit
      ) {
        log.debug(
          {
            runId,
            resolvedTarget,
            liveTip,
            reviewedTargetCommit: input.reviewedTargetCommit,
          },
          "promote target-drift refusal",
        );
        // ADR-181: the token the git panel's "Finalize anyway" branches on.
        throw new MaisterError(
          "PRECONDITION",
          "target advanced since review — re-review or override",
          { details: { reason: "target_drift" } },
        );
      }
    }

    const attemptId = randomUUID();
    const claimedAt = new Date();

    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: attemptId,
        promotionClaimedAt: claimedAt,
        promotionOwnerUserId: resolvePromotionOwnerUserId(ctx),
        promotionMode,
        targetBranch: resolvedTarget,
      })
      .where(eq(workspaces.id, workspace.id));
    if (authorization)
      await recordAutonomousDecision(tx, {
        projectId: authorization.projectId,
        runId,
        action: authorization.mergedPr ? "finalize_pr" : "promote",
        phase: "claimed",
        reason: recovery ? "reconcile_effect" : "evidence_gated",
        projectRevision: authorization.projectRevision,
        platformRevision: authorization.platformRevision,
        witness: {
          ...authorization,
          attemptId,
          ...(recovery ? { effectAttemptId: recovery.effectAttemptId } : {}),
        },
      });

    log.debug(
      { runId, attemptId, resolvedMode, resolvedTarget, policy },
      "promote claim minted",
    );

    return {
      attemptId,
      run,
      workspace,
      resolvedMode,
      responseMode:
        resolvedMode === "publish_branch"
          ? resolvedMode
          : (input.mode ?? resolvedMode),
      promotionMode,
      resolvedTarget,
      policy,
      baseCommit: workspace.baseCommit ?? null,
      autonomous: authorization,
      recovery,
    };
  });

  const claim: FlowClaim | null = decision?.witness
    ? await reserveAddressedPromotion(db, decision, input, ctx)
    : (decision?.replay ?? decision);
  if (!claim)
    throw new MaisterError(
      "PRECONDITION",
      "Autonomous promotion requires current evidence",
      {
        details: { reason: "autonomy_evidence_refused" },
      },
    );

  if (claim.resolvedMode === "ai_rebase_merge") {
    log.info(
      {
        runId,
        projectId: claim.run.projectId,
        attemptId: claim.attemptId,
        targetBranch: claim.resolvedTarget,
      },
      "ai_rebase_merge promotion attempt started",
    );
  }

  if (claim.addressedCommand && claim.resolvedMode === "pull_request") {
    const delivery = await publishAddressedDelivery(
      db,
      claim,
      claim.addressedCommand,
    );

    if (!delivery.pullRequest || !delivery.publication)
      throw new MaisterError(
        "ACP_PROTOCOL",
        "The addressed PR has no verified delivery",
      );

    return finalizePullRequest({
      runId,
      ctx,
      db,
      claim,
      pr: delivery.pullRequest,
      sourceHead: delivery.commit,
      attribution: input.attribution ?? null,
      addressedPublication: delivery.publication,
    });
  }

  if (claim.resolvedMode === "pull_request") {
    if (claim.autonomous) {
      const merged = claim.autonomous.mergedPr;

      if (!merged)
        throw new MaisterError(
          "PRECONDITION",
          "Current merged PR evidence is required",
        );

      return finalizePullRequest({
        runId,
        ctx,
        db,
        claim,
        pr: { url: merged.url, number: merged.number },
        attribution: null,
        sourceHead: claim.autonomous.head,
        autonomousObservation: await observe(claim.run, claim.workspace),
      });
    }
    const delivered = await finalizeMergedRecordedPullRequest({
      runId,
      ctx,
      db,
      claim,
      attribution: input.attribution ?? null,
    });

    if (delivered !== null) return delivered;
  }

  // ---- Side-effects: NO lock held (§3.2 step 2).
  if (claim.resolvedMode === "pull_request") {
    return promotePullRequestSideEffect({
      runId,
      ctx,
      db,
      claim,
      attribution: input.attribution ?? null,
    });
  }

  if (claim.addressedCommand || claim.resolvedMode === "publish_branch") {
    let delivery: WorkspaceDelivery;

    try {
      delivery = claim.addressedCommand
        ? await publishAddressedDelivery(db, claim, claim.addressedCommand)
        : await publishWorkspaceDelivery({ runId, db, claim });
    } catch (error) {
      if (
        !claim.addressedCommand ||
        claim.resolvedMode !== "ai_rebase_merge" ||
        !isMaisterError(error) ||
        error.details?.reason !== "sync_conflict"
      )
        throw error;
      const command = await getCommand(db, claim.addressedCommand);
      const pinned = RetainedWorkspacePublishSchema.parse(
        command?.payload,
      ).expected;

      if (!pinned.priorTarget) throw error;
      const { syncRunTarget } = await import("@/lib/runs/sync-target");
      const result = await syncRunTarget({
        db,
        runId,
        strategy: "rebase",
        agent: true,
        push: false,
        actor: syncActorForPromotion(ctx, input),
        autoFinalize: input.autoFinalize,
        approvedPromotion: {
          head: pinned.head,
          targetBranch: claim.resolvedTarget,
          targetSha: pinned.priorTarget,
        },
      });

      if (result.outcome !== "agent_launched") throw error;

      return {
        ok: true,
        mode: "ai_rebase_merge",
        pullRequestUrl: null,
        resolverLaunched: true,
      };
    }

    return finalizeWorkspaceDelivery({
      runId,
      input,
      ctx,
      db,
      claim,
      delivery,
    });
  }

  let commit: string;
  const targetBefore = await resolveBaseCommit({
    projectRepoPath: claim.workspace.parentRepoPath,
    baseRef: claim.resolvedTarget,
  });
  let diffStat: { files: number; additions: number; deletions: number };

  try {
    if (!claim.autonomous && squashesRunHistory(claim)) {
      const base = await resolveBaseRef({
        worktreePath: claim.workspace.worktreePath,
        branch: "HEAD",
        mainBranch: targetBefore,
      });

      await squashForCommitPolicy(claim, runId, base);
    }
    const mergeMode =
      claim.promotionMode === "rebase_merge" ? "rebase_merge" : "local_merge";

    const provenance = claim.recovery
      ? null
      : await promotionProvenance({
          expectedRunId: claim.workspace.runId,
          worktreePath: claim.workspace.worktreePath,
        });

    const recoveredCommit =
      claim.recovery && claim.autonomous
        ? await findEvidenceBoundMerge({
            projectRepoPath: claim.workspace.parentRepoPath,
            targetBranch: claim.resolvedTarget,
            runId,
            attemptId: claim.recovery.effectAttemptId,
            head: claim.autonomous.head,
            base: claim.autonomous.base,
          })
        : !claim.autonomous &&
            mergeMode === "local_merge" &&
            provenance !== null
          ? await findTargetMergeByRunId({
              projectRepoPath: claim.workspace.parentRepoPath,
              targetBranch: claim.resolvedTarget,
              runId: provenance.runId,
            })
          : null;

    if (claim.recovery && recoveredCommit !== claim.recovery.commit)
      throw new MaisterError(
        "PRECONDITION",
        "The previously observed delivery is no longer on the target",
        {
          details: { reason: "target_drift" },
        },
      );
    if (!claim.recovery)
      await assertNativeProjectPublication(() => db, claim.run);
    if (claim.autonomous && !recoveredCommit) {
      const currentCandidate = await observe(claim.run, claim.workspace);
      const current = await db.transaction(async (tx: Db) => {
        const workspace = await loadPromotionWorkspaceForUpdate(tx, claim.run);
        const run = await loadRunForUpdate(tx, runId);

        if (
          workspace.promotionAttemptId !== claim.attemptId ||
          workspace.promotionState !== "claiming"
        )
          return null;

        return evaluatePromotionClaim(tx, run, workspace, currentCandidate);
      });

      if (
        !current ||
        current.head !== claim.autonomous.head ||
        current.base !== claim.autonomous.base ||
        current.generation !== claim.autonomous.generation ||
        current.reviewEpoch !== claim.autonomous.reviewEpoch
      ) {
        await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
        throw new MaisterError(
          "PRECONDITION",
          "Autonomous promotion evidence changed before delivery",
          {
            details: { reason: "autonomy_evidence_refused" },
          },
        );
      }
    }
    commit =
      recoveredCommit ??
      (await promoteMergeSideEffect({
        mode: mergeMode,
        projectRepoPath: claim.workspace.parentRepoPath,
        sourceBranch: claim.workspace.branch,
        sourceWorktreePath: claim.workspace.worktreePath,
        targetBranch: claim.resolvedTarget,
        provenance: provenance ?? undefined,
        ...(claim.autonomous
          ? {
              expected: {
                ...claim.autonomous,
                runId,
                attemptId: claim.attemptId,
              },
            }
          : {}),
      }));
    if (recoveredCommit) {
      log.info(
        { runId, commit, targetBranch: claim.resolvedTarget },
        "recovered target merge before promotion finalization",
      );
    }
    diffStat = recoveredCommit
      ? await deliveryCommitStats({
          projectRepoPath: claim.workspace.parentRepoPath,
          commit,
        })
      : await captureFinalDeliveryStat({
          projectRepoPath: claim.workspace.parentRepoPath,
          targetBefore,
          targetBranch: claim.resolvedTarget,
        });
  } catch (err) {
    if (isMaisterError(err) && err.code === "CONFLICT") {
      // ADR-141: an `ai_rebase_merge` rebase conflict no longer
      // dead-ends at a `merge_conflict` assignment. RELEASE the promotion claim
      // (it is NEVER held across the resolver — no new promotion crash window),
      // then delegate to the sync-resolver core, which re-rebases (LEAVING the
      // conflict materialized, unlike the abort-on-conflict rebase_merge side
      // effect) and launches the AI resolver under the SYNC lifecycle claim.
      // `autoFinalize` (default OFF) rides the sync attempt: on verified
      // resolution the resolver best-effort chains `promoteRun(rebase_merge)`.
      if (claim.resolvedMode === "ai_rebase_merge") {
        await markPromotionFailed(db, claim.workspace.id, claim.attemptId);

        const { syncRunTarget } = await import("@/lib/runs/sync-target");
        const sync = await syncRunTarget({
          runId,
          strategy: "rebase",
          agent: true,
          push: false,
          autoFinalize: input.autoFinalize ?? false,
          actor: syncActorForPromotion(ctx, input),
          // Pass the INJECTED db through — omitting it silently fell back to
          // getDb(), so the delegation escaped the caller's (and every test's) seam.
          db,
        });

        // Only `agent_launched` DEFERS the promotion. `noop`/`synced` mean no
        // resolver is coming and this merge never landed, so the conflict stays
        // the caller's answer (run remains `Review` for a human — §8 no
        // auto-resolve); the claim is already released above, so a re-promote
        // reclaims cleanly.
        if (sync.outcome !== "agent_launched") {
          log.warn(
            { runId, attemptId: claim.attemptId, syncOutcome: sync.outcome },
            "ai_rebase_merge delegation launched no resolver — promotion not deferred",
          );
          throw err;
        }

        log.info(
          { runId, attemptId: claim.attemptId, syncOutcome: sync.outcome },
          "ai_rebase_merge conflict delegated to AI sync resolver",
        );

        return {
          ok: true,
          mode: "ai_rebase_merge",
          pullRequestUrl: null,
          resolverLaunched: true,
        };
      }

      await db.transaction(async (tx: Db) => {
        const ws = await loadPromotionWorkspaceForUpdate(tx, claim.run);

        // Only the owning attempt records the failure (token-matched).
        if (ws.promotionAttemptId !== claim.attemptId) return;

        // M37 (ADR-100): a HUMAN promote opens a merge-conflict assignment for a
        // reviewer to resolve; an ORCHESTRATOR-driven promote does NOT — it
        // aborts to CONFLICT (rethrown below), leaving the child in Review for a
        // human to resolve (no auto-resolve, §8).
        if (isHumanPromotion(ctx)) {
          await createMergeConflictAssignment({
            db: tx,
            run: claim.run,
            workspace: claim.workspace,
            sessionUser: ctx.sessionUser,
            targetBranch: claim.resolvedTarget,
          });
        }
        await tx
          .update(workspaces)
          .set({ promotionState: "failed" })
          .where(
            and(
              eq(workspaces.id, claim.workspace.id),
              eq(workspaces.promotionAttemptId, claim.attemptId),
            ),
          );
      });
    } else if (isMaisterError(err) && err.code === "PRECONDITION") {
      await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    }

    throw err;
  }

  // Pushing the target is a FOLLOW-UP to an already-landed merge and owns its
  // degrade-to-manual handling, so it stays OUTSIDE the catch above:
  // `GitPushRejectedError` carries code `CONFLICT`, which that catch reads as
  // "the rebase conflicted" — routing a merely rejected push into a
  // merge-conflict assignment, or into an AI resolver for a conflict that does
  // not exist.
  await maybePushTargetBranch({ db, claim, commit });

  return finalizeWorkspaceDelivery({
    runId,
    input,
    ctx,
    db,
    claim,
    delivery: { commit, diffStat },
  });
}

async function finalizeWorkspaceDelivery(args: {
  runId: string;
  input: PromoteRunInput;
  ctx: PromoteRunContext;
  db: Db;
  claim: FlowClaim;
  delivery: WorkspaceDelivery;
}): Promise<PromoteRunResult> {
  const { runId, input, ctx, db, claim, delivery } = args;
  const { commit, diffStat, publication } = delivery;

  // ---- Finalize tx: assert the attempt token still matches (§3.2 step 3).
  const result = await db.transaction(async (tx: Db) => {
    const current: Run | null = claim.addressedCommand
      ? await loadRunForUpdate(tx, runId)
      : null;
    const ws = await loadPromotionWorkspaceForUpdate(tx, claim.run);

    if (
      current &&
      current.status === "Done" &&
      current.promotedHeadSha === commit &&
      current.executionAssignmentId === claim.run.executionAssignmentId &&
      ws.promotionState === "done" &&
      ws.promotionAttemptId === claim.attemptId
    )
      return {
        ok: true as const,
        mode: claim.responseMode,
        deliveryPolicy: claim.policy,
        commit,
        pullRequestUrl: null,
        prNumber: null,
        ...(publication ? { publication } : {}),
      };
    if (
      current &&
      (current.status !== "Review" ||
        current.executionAssignmentId !== claim.run.executionAssignmentId)
    )
      throw new MaisterError(
        "CONFLICT",
        "The Run changed after its addressed publication was reserved",
      );

    if (
      ws.promotionState !== "claiming" ||
      ws.promotionAttemptId !== claim.attemptId
    ) {
      // A same-user stale reclaim re-minted the token while our side-effect ran:
      // this attempt is superseded. Write NOTHING; the reclaiming attempt owns
      // finalization.
      log.warn(
        {
          runId,
          minted: claim.attemptId,
          observed: ws.promotionAttemptId,
          state: ws.promotionState,
        },
        "promote finalize superseded by a newer attempt",
      );
      throw new MaisterError(
        "CONFLICT",
        "promotion superseded by a newer attempt",
      );
    }

    const now = new Date();
    const scheduledRemovalAt = new Date(
      now.getTime() + gcAgeDays() * 86_400_000,
    );

    // M37 (ADR-102): a shared writable tree is ONE branch, reviewed + promoted
    // ONCE. The Done flip is the CROSS-TREE settle: ALL shared children of the tree
    // currently in `Review` flip → Done in THIS one tx (status-scoped, so a sibling
    // reworked back to `Running` is never clobbered). For own/scratch the set is
    // just the promoting run. Exactly-once falls out of two checks that prevent any
    // second tx from flipping again: the M18 durable-claim CAS rejects a CONCURRENT
    // racer (CONFLICT, in the claim tx via canReclaim) and the `status='Review'`
    // claim check rejects a SEQUENTIAL re-promote (PRECONDITION). Every finalize
    // write is also token-scoped (§3.2): the flip fails closed even if the lock/
    // assert above is ever removed.
    const isSharedTree =
      claim.run.workspaceMode === "shared" &&
      claim.run.agentWorkspace === "worktree";

    // C1 (ADR-102 defense-in-depth): the claim-tx settled-gate held the allocator
    // workspace lock, but that lock released at claim-commit and the merge ran
    // lockless. Re-verify under THIS finalize lock that no shared sibling left
    // `Review` (e.g. a concurrent run_rework Review→Running) during the merge window
    // — settling a half-rebuilt tree would strand the reworked sibling's new work.
    // On a resettle, reset the claim to a reclaimable state and abort CONFLICT; a
    // re-promote after the sibling re-settles re-merges (git up-to-date/idempotent).
    if (isSharedTree) {
      const resettled = await countUnsettledSharedSiblings(
        tx,
        claim.run.rootRunId,
      );

      if (resettled > 0) {
        await tx
          .update(workspaces)
          .set({ promotionState: "failed" })
          .where(
            and(
              eq(workspaces.id, claim.workspace.id),
              eq(workspaces.promotionAttemptId, claim.attemptId),
            ),
          );
        log.warn(
          {
            runId,
            rootRunId: claim.run.rootRunId,
            resettledSiblingCount: resettled,
          },
          "shared-tree finalize aborted — a sibling left Review during the merge window",
        );

        return { aborted: true as const };
      }

      // FIX B (ADR-102 F2, defense-in-depth): the C1 re-check above counts only
      // NON-settled siblings, but Abandoned | Failed | Crashed are settled — so a
      // Review sibling that failure-terminalizes during the lockless merge window
      // would otherwise be absorbed into the tree-settle. This is the under-lock
      // twin of the auto-promoter's F2 PRE-check (auto-launch.ts
      // autoPromoteAsPlanChild): the pre-check skips a tree with a failure-terminal
      // sibling BEFORE promote; this closes the race where it flips DURING the merge
      // window. Scoped to NON-human promotes (`!isHumanPromotion` — the unattended
      // auto-launcher AND an orchestrator's run_promote, neither of which reviews the
      // tree-diff like a human); a HUMAN manual promote stays allowed (F2 Option B —
      // the human reviewed the whole tree-diff, including the failed sibling's work).
      if (!isHumanPromotion(ctx)) {
        const failureTerminal = await countFailureTerminalSharedSiblings(
          tx,
          claim.run.rootRunId,
        );

        if (failureTerminal > 0) {
          await tx
            .update(workspaces)
            .set({ promotionState: "failed" })
            .where(
              and(
                eq(workspaces.id, claim.workspace.id),
                eq(workspaces.promotionAttemptId, claim.attemptId),
              ),
            );
          log.warn(
            {
              runId,
              rootRunId: claim.run.rootRunId,
              failureTerminalSiblingCount: failureTerminal,
            },
            "shared-tree auto-promote aborted — a sibling reached a failure-terminal status during the merge window",
          );

          return { aborted: true as const };
        }
      }
    }

    // own/scratch keep the ORIGINAL no-`returning()` UPDATE — the promote-service
    // unit-test fake DB does not implement `.returning()` on the update chain — and
    // their single settled child is built from the loaded claim.run. The shared tree
    // uses a status-scoped CAS WITH `returning` (real Postgres) to fan out per child.
    let settledChildren: Array<{
      id: string;
      taskId: string | null;
      flowId: string | null;
      runKind: string;
      parentRunId: string | null;
    }>;

    if (isSharedTree) {
      settledChildren = await tx
        .update(runs)
        .set({
          status: "Done",
          currentStepId: null,
          endedAt: now,
        })
        .where(
          and(
            eq(runs.rootRunId, claim.run.rootRunId),
            eq(runs.workspaceMode, "shared"),
            eq(runs.agentWorkspace, "worktree"),
            eq(runs.status, "Review"),
          ),
        )
        .returning({
          id: runs.id,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });
      await tx
        .update(runs)
        .set({
          promotedHeadSha: commit,
          mergeCommitSha: claim.promotionMode === "local_merge" ? commit : null,
          diffStat,
        })
        .where(eq(runs.id, claim.workspace.runId));
    } else {
      await tx
        .update(runs)
        .set({
          status: "Done",
          currentStepId: null,
          endedAt: now,
          promotedHeadSha: commit,
          mergeCommitSha: claim.promotionMode === "local_merge" ? commit : null,
          diffStat,
        })
        .where(eq(runs.id, runId));
      settledChildren = [
        {
          id: runId,
          taskId: claim.run.taskId ?? null,
          flowId: claim.run.flowId ?? null,
          runKind: claim.run.runKind,
          parentRunId: claim.run.parentRunId ?? null,
        },
      ];
    }

    if (publication) {
      await recordPublished({
        database: tx,
        workspaceId: claim.workspace.id,
        remote: publication.remote,
        branch: publication.remoteBranch,
        at: now,
        fence: { kind: "promotion", attemptId: claim.attemptId },
      });
    }

    await tx
      .update(workspaces)
      .set({
        promotionState: "done",
        promotedAt: now,
        scheduledRemovalAt,
        // ADR-126 T11: the "auto" glyph datum (null for human/scratch callers).
        promotionLane: input.attribution?.laneClass ?? null,
      })
      .where(
        and(
          eq(workspaces.id, claim.workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
        ),
      );

    // One delivery produces one run.promoted event, keyed on the delivering run.
    if (claim.autonomous)
      await recordAutonomousDecision(tx, {
        projectId: claim.autonomous.projectId,
        runId,
        action: "promote",
        phase: "observed",
        reason: "evidence_gated",
        projectRevision: claim.autonomous.projectRevision,
        platformRevision: claim.autonomous.platformRevision,
        witness: {
          ...claim.autonomous,
          attemptId: claim.attemptId,
          ...(claim.recovery
            ? { effectAttemptId: claim.recovery.effectAttemptId }
            : {}),
          deliveredCommit: commit,
        },
      });
    await emitWebhookEvent({
      db: tx,
      type: "run.promoted",
      projectId: claim.run.projectId,
      runId,
      data: {
        mode: claim.responseMode,
        target: publication?.remoteBranch ?? claim.resolvedTarget,
        ...(publication ? { publication } : {}),
        deliveryPolicy: claim.policy,
        pullRequestUrl: null,
      },
    });

    // Each settled child reached Done → close its assignments + emit run.done with
    // ITS OWN parent_run_id + task_id, so the orchestrator advances each child's
    // task and releases each child's `requires` dependents.
    for (const child of settledChildren) {
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId: child.id,
        reason: "run promoted to Done",
      });
      await emitWebhookEvent({
        db: tx,
        type: "run.done",
        projectId: claim.run.projectId,
        runId: child.id,
        data: {},
      });
      await emitDomainEvent({
        db: tx,
        kind: "run.done",
        projectId: claim.run.projectId,
        runId: child.id,
        taskId: child.taskId ?? null,
        actor: { type: "system", id: null },
        parentRunId: child.parentRunId,
        payload: {
          runId: child.id,
          taskId: child.taskId ?? null,
          flowId: child.flowId ?? null,
          runKind: child.runKind,
        },
      });
    }

    log.info(
      {
        runId,
        rootRunId: claim.run.rootRunId ?? null,
        settledChildIds: settledChildren.map((c) => c.id),
        mode: claim.responseMode,
        commit,
        targetBranch: claim.resolvedTarget,
        deliveryPolicy: claim.policy,
      },
      isSharedTree
        ? "shared tree promoted to Done (all settled children)"
        : "workspace run promoted to Done",
    );

    return {
      ok: true as const,
      mode: claim.responseMode,
      deliveryPolicy: claim.policy,
      commit,
      pullRequestUrl: null,
      prNumber: null,
      ...(publication ? { publication } : {}),
    };
  });

  // C1 (ADR-102): a shared-tree finalize that detected a sibling re-opening (rework)
  // during the merge window reset the claim to reclaimable and aborted the settle —
  // surface CONFLICT. The merge is already in the target; a re-promote re-merges
  // idempotently (git up-to-date) once the sibling re-settles. No artifact for an
  // aborted settle.
  if ("aborted" in result) {
    throw new MaisterError(
      "CONFLICT",
      "shared-tree promote aborted — a sibling re-opened (rework) during the merge; retry after it re-settles",
    );
  }

  // ---- Artifact AFTER the finalize commit (fix #1). The promotion diff is
  // observability — fully reconstructable from git — so a failed artifact INSERT
  // must NEVER poison the finalize tx and silently roll back the durable Done
  // flip / promotion_state='done' / assignment close. Best-effort, own
  // connection, only logs on failure.
  if (!claim.addressedCommand)
    await recordPromotionArtifact({
      db,
      run: claim.run,
      workspace: claim.workspace,
      baseCommit: claim.baseCommit,
    });

  return result;
}

type FlowClaim = {
  attemptId: string;
  run: any;
  workspace: any;
  resolvedMode: EffectivePromotionMode;
  responseMode: LegacyPromotionMode | EffectivePromotionMode;
  promotionMode: LegacyPromotionMode | "publish_branch";
  resolvedTarget: string;
  policy: DeliveryPolicy;
  baseCommit: string | null;
  autonomous?: CompletionAuthorization | null;
  recovery?: { commit: string; effectAttemptId: string } | null;
  addressedCommand?: string;
};

type WorkspaceDelivery = {
  commit: string;
  diffStat: Awaited<ReturnType<typeof deliveryHistoryStats>> | null;
  publication?: PublishedTarget;
  pullRequest?: { url: string; number: number };
};

async function inspectAddressedPromotion(
  tx: ExecutionDb,
  observedRun: Run,
  workspace: Workspace,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
) {
  // Legacy callers lock the workspace first. Refuse contention instead of
  // waiting on a Run lock held by another lifecycle operation.
  const [run] = await tx
    .select()
    .from(schemaModule.runs)
    .where(eq(schemaModule.runs.id, observedRun.id))
    .for("no key update", { noWait: true })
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
    !run?.projectId ||
    !run.taskId ||
    (run.status !== "Review" && run.status !== "Done") ||
    run.workspaceMode === "shared"
  )
    throw new MaisterError(
      "PRECONDITION",
      "The selected worktree requires a project task in Review",
    );
  await ctx.authorize(run.projectId);
  await assertNativeProjectPublication(() => tx, {
    ...run,
    projectId: run.projectId,
  });
  assertNoLiveWorkbenchClaim(workspace);
  const project = await loadProject(tx, run.projectId);
  const policy = resolvePromotionPolicy({ input, run, workspace, project });
  const branchDelivery = policy.strategy === "publish_branch";
  const pullRequest = policy.strategy === "pull_request";
  const publishesSource = branchDelivery || pullRequest;
  const integration =
    policy.strategy === "merge"
      ? "merge"
      : policy.strategy === "rebase_merge" ||
          policy.strategy === "ai_rebase_merge"
        ? "rebase"
        : undefined;

  if (
    (branchDelivery
      ? run.deliveryPolicySnapshot?.strategy !== "publish_branch"
      : (!integration && !pullRequest) || policy.push !== "on_success") ||
    !isHumanPromotion(ctx) ||
    isUnattendedPromotion(input)
  )
    throw new MaisterError(
      "PRECONDITION",
      "Choose a manual delivery that publishes to the approved remote",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );
  const {
    executionHostId,
    executionWorkspaceId: handle,
    workspaceGeneration: generation,
  } = workspace;

  if (!executionHostId || !handle || !generation || !run.executionAssignmentId)
    throw new MaisterError(
      "PRECONDITION",
      "The Run has no retained addressed checkout",
    );
  const reviewed = input.reviewedSource;

  if (!reviewed)
    throw new MaisterError(
      "PRECONDITION",
      "Open Review and confirm the current source before publishing",
      { details: { reason: "review_source_required" } },
    );
  if (!branchDelivery && !input.reviewedTargetCommit)
    throw new MaisterError(
      "PRECONDITION",
      "Confirm the target commit from Review",
      {
        details: { reason: "reviewed_target_required" },
      },
    );

  const commands = schemaModule.executionCommands;
  const [previous] = await tx
    .select()
    .from(commands)
    .where(
      and(
        eq(commands.kind, "workspace.publish"),
        eq(commands.runId, run.id),
        eq(commands.executionHostId, executionHostId),
        eq(commands.targetSessionId, handle),
      ),
    )
    .orderBy(desc(sql`(${commands.payload}->>'fence')::bigint`))
    .limit(1);
  const base = {
    run,
    workspace,
    resolvedMode: policy.strategy,
    responseMode: input.mode ?? policy.strategy,
    promotionMode: branchDelivery
      ? "publish_branch"
      : legacyPromotionModeFromStrategy(policy.strategy),
    policy,
    resolvedTarget: policy.targetBranch,
    baseCommit: workspace.baseCommit,
  } as const;

  if (
    workspace.promotionState === "claiming" ||
    workspace.promotionState === "done"
  ) {
    if (
      !previous ||
      previous.payload.claimId !== workspace.promotionAttemptId ||
      !workspace.promotionAttemptId ||
      workspace.promotionOwnerUserId !== ctx.sessionUser.id ||
      !previousPayloadMatches(
        previous.payload,
        reviewed,
        integration,
        pullRequest,
        input,
      ) ||
      workspace.targetBranch !== policy.targetBranch ||
      (branchDelivery && !workspace.branchDelivery?.target)
    )
      throw new MaisterError(
        "CONFLICT",
        "A different operation owns the addressed promotion",
      );

    return {
      replay: {
        ...base,
        attemptId: workspace.promotionAttemptId,
        addressedCommand: previous.id,
      } satisfies FlowClaim,
    } as const;
  }
  if (run.status !== "Review")
    throw new MaisterError(
      "PRECONDITION",
      "Only a Run in Review can be published",
    );

  const readiness = await assertEvidenceReady(run.id, "review", tx);

  if (!readiness.ready)
    throw new MaisterError(
      "PRECONDITION",
      "Required review evidence is incomplete",
      {
        details: { reasons: readiness.reasons },
      },
    );
  const pinned = branchDelivery ? workspace.branchDelivery?.target : null;
  const remote = publishesSource
    ? (pinned?.remote ?? workspace.publishedRemote ?? "origin")
    : "origin";

  if (remote !== "origin")
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor requires the project's approved publication remote",
    );
  const remoteBranch = publishesSource
    ? (pinned?.remoteBranch ??
      (await publicBranchForPromotion(tx, base, project, remote)))
    : policy.targetBranch;
  const targetRef = `refs/heads/${remoteBranch}`;

  if (
    !isWorkspaceSourceRef(targetRef) ||
    (publishesSource &&
      [project?.mainBranch, workspace.baseBranch, policy.targetBranch].includes(
        remoteBranch,
      ))
  )
    throw new MaisterError(
      "PRECONDITION",
      "Select a dedicated public branch for this Run",
    );
  const assignment = await getAssignmentById(tx, run.executionAssignmentId);

  if (
    !assignment ||
    assignment.executionHostId !== executionHostId ||
    assignment.executionWorkspaceId !== handle ||
    assignment.runId !== run.id ||
    assignment.state !== "released"
  )
    throw new MaisterError(
      "CONFLICT",
      "Run execution must release the original workspace before publication",
    );

  if (
    !(await lockProjectWriteGrant(tx, run.projectId, ctx.sessionUser.id, [
      "promoteRun",
      "readRepoFiles",
    ]))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Project publication access is no longer available",
    );
  const reader = await requireWorkspaceReadOwner(tx, executionHostId, {
    operation: "getWorkspacePublicationTarget",
    arguments: [handle, { generation, remoteId: run.projectId, targetRef }],
  });
  const publication = await latestWorkspacePublication(tx, workspace.id);
  const witness = {
    reader,
    publication,
    policy,
    workspace,
    assignmentId: assignment.id,
    epoch: assignment.epoch,
    runId: run.id,
    taskId: run.taskId,
    review: run.reviewEnteredAt,
    hold: run.promotionHold,
    targetRef,
    projectId: run.projectId,
    mainBranch: project?.mainBranch,
    actor: ctx.sessionUser.id,
  };
  return {
    witness,
    assignment,
    run: { ...run, projectId: run.projectId },
    workspace,
    project,
    base,
    integration,
    targetRef,
    policy,
    branchDelivery,
    pullRequest,
    remote,
    remoteBranch,
    reviewed,
    executionHostId,
    handle,
    generation,
  } as const;
}

type AddressedInspection = Exclude<
  Awaited<ReturnType<typeof inspectAddressedPromotion>>,
  { replay: FlowClaim }
>;

function stalePromotion(): never {
  throw new MaisterError(
    "CONFLICT",
    "The reviewed workspace or its publication authority changed during preflight",
    {
      details: { reason: "review_source_changed" },
    },
  );
}

async function reserveAddressedPromotion(
  db: ExecutionDb,
  before: AddressedInspection,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
): Promise<FlowClaim> {
  const {
    run,
    workspace,
    targetRef,
    policy,
    reviewed,
    branchDelivery,
    pullRequest,
  } = before;
  const status = await readAddressedWorkspaceStatus(db, workspace);
  const head = status.workspace.observedCommit;

  if (
    status.workspace.mode !== "ownWorktree" ||
    status.workingTree !== "clean" ||
    !head
  )
    throw new MaisterError(
      "PRECONDITION",
      "Commit outstanding changes before publishing the addressed worktree",
      {
        details: { reason: "dirty_worktree" },
      },
    );
  const { fingerprint } = await readAddressedReviewFingerprint(db, workspace);

  if (reviewed.head !== head || reviewed.fingerprint !== fingerprint)
    throw new MaisterError(
      "CONFLICT",
      "The workspace changed after Review. Review its current changes before publishing.",
      { details: { reason: "review_source_changed" } },
    );
  const targetObservation = await readAddressedWorkspacePublicationTarget(
    db,
    workspace,
    { remoteId: run.projectId, targetRef },
  );
  const { priorTarget, reviewDigest } = targetObservation;
  if (
    targetObservation.workspaceHead !== head ||
    "sha256:" + reviewDigest !== fingerprint
  )
    stalePromotion();
  const baseRef = `refs/heads/${policy.targetBranch}`;
  const baseObservation = pullRequest
    ? await readAddressedWorkspacePublicationTarget(db, workspace, {
        remoteId: run.projectId,
        targetRef: baseRef,
      })
    : targetObservation;
  if (
    baseObservation.workspaceHead !== head ||
    baseObservation.reviewDigest !== reviewDigest
  )
    stalePromotion();
  const canonicalTarget = baseObservation.priorTarget;

  if (
    !branchDelivery &&
    (!canonicalTarget ||
      (!input.allowTargetDrift &&
        canonicalTarget !== input.reviewedTargetCommit))
  )
    throw new MaisterError(
      "PRECONDITION",
      "The target branch advanced after Review",
      {
        details: { reason: "target_drift" },
      },
    );

  return db.transaction(async (tx) => {
    const currentWorkspace: Workspace = await loadPromotionWorkspaceForUpdate(
      tx,
      run,
    );
    const current = await inspectAddressedPromotion(
      tx,
      run,
      currentWorkspace,
      input,
      ctx,
    );
    if (current.replay) return current.replay;
    if (!isDeepStrictEqual(before.witness, current.witness)) stalePromotion();
    const {
      assignment,
      executionHostId,
      handle,
      generation,
      remote,
      remoteBranch,
      integration,
      base,
      project,
    } = current;
    const attemptId = randomUUID();
    const pr =
      pullRequest && canonicalTarget
        ? {
            baseRef,
            baseCommit: canonicalTarget,
            title: prTitle({ ...base, attemptId }),
            body: prBody(
              { ...base, attemptId },
              await closingReferenceForRun(tx, run, project),
            ),
            draft: false,
          }
        : undefined;
    const target = { remote, remoteBranch };

    await tx
      .update(schemaModule.workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: attemptId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: ctx.sessionUser.id,
        promotionMode: base.promotionMode,
        targetBranch: policy.targetBranch,
        ...(branchDelivery ? { branchDelivery: { target, error: null } } : {}),
      })
      .where(eq(schemaModule.workspaces.id, workspace.id));
    const fence = await nextRetainedWorkspaceFence(tx, executionHostId, handle);
    const command = await insertCommand(tx, {
      runId: run.id,
      assignmentId: assignment.id,
      hostId: executionHostId,
      assignmentEpoch: assignment.epoch,
      kind: "workspace.publish",
      targetSessionId: handle,
      maxAttempts: 3,
      driverless: true,
      payload: {
        claimId: attemptId,
        generation,
        fence,
        reviewDigest,
        ...(current.witness.reader.grant
          ? { grantRevision: current.witness.reader.grant }
          : {}),
        publication: pr ? "openPullRequest" : "promote",
        expected: { head, remoteId: run.projectId, targetRef, priorTarget },
        ...(integration ? { integration } : {}),
        ...(pr ? { pullRequest: pr } : {}),
      },
    });

    log.info(
      {
        runId: run.id,
        generation,
        fence,
        strategy: policy.strategy,
        commandId: command.id,
      },
      "reviewed publication claimed",
    );
    return {
      ...base,
      workspace: branchDelivery
        ? { ...workspace, branchDelivery: { target, error: null } }
        : workspace,
      attemptId,
      addressedCommand: command.id,
    };
  });
}

function previousPayloadMatches(
  payload: Record<string, unknown>,
  reviewed: ReviewedPromotionSource,
  integration: "merge" | "rebase" | undefined,
  pullRequest: boolean,
  input: PromoteRunInput,
): boolean {
  const parsed = RetainedWorkspacePublishSchema.safeParse(payload);

  if (!parsed.success) return false;
  const {
    expected,
    publication,
    integration: observedIntegration,
    pullRequest: pr,
  } = parsed.data;

  return (
    expected.head === reviewed.head &&
    (parsed.data.reviewDigest === undefined ||
      "sha256:" + parsed.data.reviewDigest === reviewed.fingerprint) &&
    publication === (pullRequest ? "openPullRequest" : "promote") &&
    observedIntegration === integration &&
    ((!integration && !pullRequest) ||
      input.allowTargetDrift === true ||
      (pr?.baseCommit ?? expected.priorTarget) === input.reviewedTargetCommit)
  );
}

async function publishAddressedDelivery(
  db: ExecutionDb,
  claim: FlowClaim,
  commandId: string,
): Promise<WorkspaceDelivery> {
  const target: PublishedTarget | undefined =
    claim.workspace.branchDelivery?.target;
  const command = await getCommand(db, commandId);
  const request = RetainedWorkspacePublishSchema.safeParse(command?.payload);

  if (
    !command ||
    command.runId !== claim.run.id ||
    command.kind !== "workspace.publish" ||
    command.payload.claimId !== claim.attemptId ||
    !request.success ||
    (request.data.publication === "openPullRequest") !==
      (claim.resolvedMode === "pull_request") ||
    (request.data.pullRequest
      ? request.data.pullRequest.baseRef !==
        `refs/heads/${claim.resolvedTarget}`
      : request.data.expected.targetRef !==
        `refs/heads/${request.data.integration ? claim.resolvedTarget : target?.remoteBranch}`) ||
    request.data.expected.remoteId !== claim.run.projectId ||
    request.data.generation !== claim.workspace.workspaceGeneration ||
    command.executionHostId !== claim.workspace.executionHostId ||
    command.targetSessionId !== claim.workspace.executionWorkspaceId
  )
    throw new MaisterError(
      "ACP_PROTOCOL",
      "The retained publication claim is inconsistent",
    );
  const applied = await settleRetainedWorkspaceCommand(db, command);

  if (applied.state === "succeeded") {
    const git = applied.result?.git;
    const observed =
      typeof git === "object" && git !== null && "observedTarget" in git
        ? git.observedTarget
        : null;

    if (typeof observed !== "string" || !GIT_OBJECT_ID.test(observed))
      throw new MaisterError(
        "ACP_PROTOCOL",
        "The retained publication receipt has no verified target",
      );
    if (request.data.publication === "openPullRequest") {
      const pr = WorkspacePublishedPullRequestSchema.safeParse(
        applied.result?.pullRequest,
      );

      if (!pr.success || observed !== request.data.expected.head)
        throw new MaisterError(
          "ACP_PROTOCOL",
          "The retained publication receipt has no verified PR",
        );

      return {
        commit: observed,
        diffStat: null,
        publication: {
          remote: "origin",
          remoteBranch: request.data.expected.targetRef.slice(
            "refs/heads/".length,
          ),
        },
        pullRequest: pr.data,
      };
    }

    return {
      commit: observed,
      diffStat: claim.run.diffStat ?? null,
      ...(!request.data.integration && target ? { publication: target } : {}),
    };
  }
  const reason = applied.lastError?.details;

  await markPromotionFailed(
    db,
    claim.workspace.id,
    claim.attemptId,
    claim.resolvedMode !== "publish_branch"
      ? undefined
      : {
          target: target ?? null,
          error: "The supervisor refused Git publication",
        },
  );
  throw new MaisterError("CONFLICT", "The supervisor refused Git publication", {
    details:
      typeof reason === "object" && reason !== null
        ? (reason as Record<string, unknown>)
        : {},
  });
}

async function branchDeliveryTarget(
  db: Db,
  claim: FlowClaim,
): Promise<PublishedTarget> {
  const workspace = requireLegacyWorkspacePaths<Workspace>(claim.workspace);
  const pinned = workspace.branchDelivery?.target;

  const project = await loadProject(db, claim.run.projectId);
  const remote =
    pinned?.remote ??
    workspace.publishedRemote ??
    defaultPublicationRemote(
      await listRemotes({ projectRepoPath: workspace.parentRepoPath }),
    );

  if (!remote) {
    throw new MaisterError(
      "PRECONDITION",
      "configure a Git remote to publish this run",
    );
  }

  const remoteBranch =
    pinned?.remoteBranch ??
    (await publicBranchForPromotion(db, claim, project, remote));

  if (
    [project?.mainBranch, workspace.baseBranch, claim.resolvedTarget].includes(
      remoteBranch,
    )
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `public branch ${remote}/${remoteBranch} is a base or target branch; configure a dedicated public branch name`,
    );
  }

  return { remote, remoteBranch };
}

async function publishWorkspaceDelivery(args: {
  runId: string;
  db: Db;
  claim: FlowClaim;
}): Promise<WorkspaceDelivery> {
  const { db, claim, runId } = args;
  const workspace = requireLegacyWorkspacePaths<Workspace>(claim.workspace);
  let target = workspace.branchDelivery?.target ?? null;

  try {
    const publication = await branchDeliveryTarget(db, claim);
    const [porcelain, commit, diffStat] = await Promise.all([
      statusPorcelain({ worktreePath: workspace.worktreePath }),
      resolveBaseCommit({
        projectRepoPath: workspace.parentRepoPath,
        baseRef: `refs/heads/${workspace.branch}`,
      }),
      deliveryHistoryStats({
        worktreePath: workspace.worktreePath,
        baseRef:
          workspace.baseCommit ?? workspace.baseBranch ?? claim.resolvedTarget,
        branch: workspace.branch,
      }),
    ]);

    if (porcelain.trim()) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has uncommitted changes; commit them in the Git panel before retrying delivery`,
        { details: { reason: "dirty_worktree" } },
      );
    }

    // Persist the destination before the external write. A crash can happen
    // after Git updates the remote but before it records the local upstream.
    const [saved] = await db
      .update(workspaces)
      .set({
        branchDelivery: { target: publication, error: null },
        promotionClaimedAt: new Date(),
      })
      .where(
        and(
          eq(workspaces.id, workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
          eq(workspaces.promotionState, "claiming"),
        ),
      )
      .returning({ id: workspaces.id });

    if (!saved) {
      throw new MaisterError(
        "CONFLICT",
        "branch delivery claim was superseded",
      );
    }
    target = publication;

    // A normal push is idempotent at the same SHA and refuses to overwrite
    // commits added to the public branch while the delivery was interrupted.
    await pushBranch({
      projectRepoPath: workspace.parentRepoPath,
      remote: publication.remote,
      branch: workspace.branch,
      remoteBranch: publication.remoteBranch,
      setUpstream: true,
    });

    return { commit, diffStat, publication };
  } catch (error) {
    const message = isMaisterError(error)
      ? error.message
      : "Branch delivery failed";

    await markPromotionFailed(db, workspace.id, claim.attemptId, {
      target,
      error: message,
    });
    throw error;
  }
}

// ADR-181 (C): read the PR branch's head once and ask the publication guard
// whether a forced update would drop commits only it has. A refusal releases
// the claim (terminal: nothing moved, the operator updates onto the
// publication first); a transient read leaves it `claiming` for the retry.
async function guardForcedPrPush(
  db: Db,
  claim: FlowClaim,
  runId: string,
  project: Awaited<ReturnType<typeof loadProject>>,
): Promise<{ publicBranch: string; leaseSha: string | null }> {
  const publicBranch = await publicBranchForPromotion(db, claim, project);
  const leaseSha = await remoteBranchHead({
    projectRepoPath: claim.workspace.parentRepoPath,
    remote: "origin",
    branch: publicBranch,
  });

  await assertPushKeepsPublication({
    runId,
    repo: claim.workspace.parentRepoPath,
    localBranch: claim.workspace.branch,
    remote: "origin",
    remoteBranch: publicBranch,
    remoteHead: leaseSha,
    keptRefs: [
      claim.resolvedTarget,
      `refs/remotes/origin/${claim.resolvedTarget}`,
    ],
    fetchRemotes: ["origin"],
  });

  return { publicBranch, leaseSha };
}

// ADR-181 (Codex F4): the adapters find only OPEN pull requests, so a recorded
// PR the provider already merged would be pushed to (squashed first) and a
// second PR attempted. A merged PR IS the delivery, finalized as it stands at
// the head it carries, which must be the worktree's HEAD, or the commits after
// it would read as delivered (refused, the claim released). Null: the ordinary
// PR path applies (no PR recorded, or open or closed on the provider). An
// unreadable PR is that path's to meet too, unless the scan already saw it
// merged, when pushing again is the one thing that must not happen.
async function finalizeMergedRecordedPullRequest(args: {
  runId: string;
  ctx: PromoteRunContext;
  db: Db;
  claim: FlowClaim;
  attribution: PromotionAttribution | null;
}): Promise<PromoteRunResult | null> {
  const { runId, db, claim } = args;
  const prNumber: number | null = claim.workspace.prNumber ?? null;

  if (prNumber === null) return null;

  let pr: RecordedPullRequest;

  try {
    pr = await readRecordedPullRequest({
      project: await loadProject(db, claim.run.projectId),
      parentRepoPath: claim.workspace.parentRepoPath,
      prNumber,
    });
  } catch (err) {
    if (claim.workspace.prState !== "merged") return null;
    // Transient: the claim stays `claiming` for the retry, as a push does.
    if (!(isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")) {
      await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    }
    throw err;
  }

  if (pr.state !== "merged") return null;

  const head = await headCommit({
    worktreePath: claim.workspace.worktreePath,
  });

  if (pr.headSha !== head) {
    log.info(
      { runId, prNumber, prHead: pr.headSha, head },
      "promotion refused — the recorded PR was merged without the worktree's HEAD",
    );
    await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    throw mergedPullRequestBehind({
      runId,
      prNumber,
      prHead: pr.headSha,
      head,
    });
  }

  log.info(
    { runId, prNumber, headSha: head },
    "recorded PR already merged on the provider — finalized as it stands",
  );

  return finalizePullRequest({
    runId,
    ctx: args.ctx,
    db,
    claim,
    pr: { url: claim.workspace.prUrl, number: prNumber },
    sourceHead: head,
    attribution: args.attribution,
  });
}

// PR-mode side-effect (§3.2 step 4/5): preflight → push → createOrUpdatePr →
// finalize. Classification mirrors the table in §3.2:
//   - preflight / unsupported-provider → PRECONDITION: terminal-config, the
//     claim is CAS'd to `failed` (token-scoped, reclaimable), run stays Review.
//   - non-fast-forward push → CONFLICT: release the claim so the branch can be
//     synchronized before retrying.
//   - transport failure / PR-API 5xx → EXECUTOR_UNAVAILABLE: transient, the claim is
//     LEFT `claiming` (a same-attempt retry / stale reclaim resumes), no pr_url.
async function promotePullRequestSideEffect(args: {
  runId: string;
  ctx: PromoteRunContext;
  db: Db;
  claim: FlowClaim;
  // ADR-126 T11: threaded to finalize for the workspaces.promotion_lane write.
  attribution: PromotionAttribution | null;
}): Promise<PromoteRunResult> {
  const { runId, ctx, db, claim } = args;

  try {
    const project = await loadProject(db, claim.run.projectId);

    // ADR-181 D11: the ONE provider resolution, shared with the git panel's
    // Open PR.
    const adapter = await preflightedPrAdapter({
      project,
      parentRepoPath: claim.workspace.parentRepoPath,
    });

    const { parentRepoPath, worktreePath } = claim.workspace;

    await fetchRemote({ projectRepoPath: parentRepoPath, name: "origin" });
    const [head, target, checkedOutBranch] = await Promise.all([
      headCommit({ worktreePath }),
      resolveBaseCommit({
        projectRepoPath: parentRepoPath,
        baseRef: `refs/remotes/origin/${claim.resolvedTarget}`,
      }),
      currentBranchName(worktreePath),
    ]);

    if (checkedOutBranch !== claim.workspace.branch) {
      throw new MaisterError(
        "PRECONDITION",
        "The worktree does not have the run branch checked out",
        {
          details: { reason: "workspace_git_identity_invalid" },
        },
      );
    }
    const delivery = await inspectDeliveryBase({ worktreePath, head, target });

    if (delivery.alreadyInTarget) {
      log.info(
        { runId, head, target },
        "PR publication skipped: changes already in target",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Changes are already in the target branch",
        {
          details: { reason: "already_in_target" },
        },
      );
    }

    // Check credentials and the published history before rewriting the branch.
    // Use the immutable policy for the lease even when a retry has no squash left.
    const forcedPr = squashesRunHistory(claim)
      ? await guardForcedPrPush(db, claim, runId, project)
      : null;

    await squashForCommitPolicy(claim, runId, delivery.base);

    // ADR-181 D4/D11: the PR branch is the PUBLIC name — the same core the run
    // git panel's publish uses, so a promotion and a panel publish → open PR →
    // finalize converge on identical rows.
    const publicBranch =
      forcedPr?.publicBranch ??
      (await publicBranchForPromotion(db, claim, project));

    // Push then open/update the PR. Transport failures leave the claim retryable.
    const sourceHead = await headCommit({ worktreePath });
    const publicationBase = await resolveBaseRef({
      worktreePath,
      branch: sourceHead,
      mainBranch: target,
    });

    if (publicationBase !== delivery.base) {
      throw new MaisterError(
        "CONFLICT",
        "The PR base changed during preparation",
        {
          details: { reason: "publication_base_changed" },
        },
      );
    }
    await assertNativeProjectPublication(() => db, claim.run);
    await pushBranch({
      projectRepoPath: claim.workspace.parentRepoPath,
      remote: "origin",
      branch: claim.workspace.branch,
      remoteBranch: publicBranch,
      setUpstream: true,
      // Only force when a squash rewrote base..HEAD — keeps a plain (keep_all)
      // PR push a non-forced fast-forward. The lease is the head the
      // publication guard checked BEFORE the squash (ADR-141 + ADR-181 C).
      ...(forcedPr ? { force: true, leaseSha: forcedPr.leaseSha } : {}),
    });
    await recordPublished({
      database: db,
      workspaceId: claim.workspace.id,
      remote: "origin",
      branch: publicBranch,
      at: new Date(),
      fence: { kind: "promotion", attemptId: claim.attemptId },
    });
    // A promotion opens a ready PR; a draft is the panel's Open PR choice.
    const body = prBody(
      claim,
      await closingReferenceForRun(db, claim.run, project),
    );

    if (claim.run.runKind === "scratch")
      await assertNativeProjectPublication(() => db, claim.run);
    const pr = await adapter.createOrUpdatePr({
      repoPath: claim.workspace.parentRepoPath,
      remote: "origin",
      sourceBranch: publicBranch,
      targetBranch: claim.resolvedTarget,
      title: prTitle(claim),
      body,
      draft: false,
    });

    return finalizePullRequest({
      runId,
      ctx,
      db,
      claim,
      pr,
      sourceHead,
      attribution: args.attribution,
    });
  } catch (err) {
    if (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE") {
      // Transient: leave the claim `claiming`; do NOT mark failed, do NOT write
      // pr_url. A same-attempt retry resumes; a stale claim is reclaimed later.
      throw err;
    }

    // Actionable refusals release the claim so the operator can act and retry.
    await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    throw err;
  }
}

// ADR-181 D4 step 2 for a promotion: an existing publication on origin fixes
// the name, else the project template renders it (a promotion never takes a
// request). The name belongs to the WORKSPACE's run — a shared tree's branch is
// the allocator's, whichever sibling promotes it.
async function publicBranchForPromotion(
  db: Db,
  claim: Pick<FlowClaim, "run" | "workspace">,
  project: any,
  remote = "origin",
): Promise<string> {
  const ownerRunId: string = claim.workspace.runId ?? claim.run.id;
  const ownerTaskId: string | null =
    ownerRunId === claim.run.id
      ? (claim.run.taskId ?? null)
      : ((
          await db
            .select({ taskId: runs.taskId })
            .from(runs)
            .where(eq(runs.id, ownerRunId))
        )[0]?.taskId ?? null);
  const taskRows = ownerTaskId
    ? await db
        .select({ number: tasks.number, title: tasks.title })
        .from(tasks)
        .where(eq(tasks.id, ownerTaskId))
    : [];
  const task = taskRows[0] ?? null;

  return resolvePublishName({
    runId: ownerRunId,
    internalBranch: claim.workspace.branch,
    remote,
    requested: null,
    template: project?.publicBranchTemplate,
    taskKey:
      task && project?.taskKey ? `${project.taskKey}-${task.number}` : null,
    taskTitle: task?.title ?? null,
    recordedBranch: claim.workspace.publishedBranch ?? null,
    recordedRemote: claim.workspace.publishedRemote ?? null,
    legacyPrHead:
      (claim.workspace.prUrl ?? null) !== null &&
      (claim.workspace.publishedBranch ?? null) === null,
    upstream:
      claim.workspace.ownershipKind === "host_owned"
        ? null
        : await branchUpstream(
            claim.workspace.parentRepoPath,
            claim.workspace.branch,
          ),
  }).name;
}

function prTitle(claim: FlowClaim): string {
  return `MAIster: promote ${claim.workspace.branch} → ${claim.resolvedTarget}`;
}

function prBody(claim: FlowClaim, closingReference: string | null): string {
  const promotes = `Promotes \`${claim.workspace.branch}\` into \`${claim.resolvedTarget}\` (run ${claim.workspace.runId}).`;

  return closingReference ? `${promotes}\n\n${closingReference}` : promotes;
}

// ADR-181 D12: ONE finalize for a PR-backed run, reached from a `pull_request`
// promotion (Review) and from the parked finalize (Crashed | Failed |
// Abandoned). It is DB-only and keyed on the promotion claim's attempt token.
async function finalizePullRequest(args: {
  runId: string;
  ctx: PromoteRunContext;
  db: Db;
  claim: FlowClaim;
  pr: { url: string; number: number | null };
  sourceHead: string;
  attribution: PromotionAttribution | null;
  autonomousObservation?: WorkspacePublicationSnapshot | null;
  addressedPublication?: PublishedTarget;
}): Promise<PromoteRunResult> {
  const { runId, ctx, db, claim, pr, sourceHead, attribution } = args;
  const promotionLane =
    attribution?.source === "auto_promotion" ? attribution.laneClass : null;

  const result = await db.transaction(async (tx: Db) => {
    const ws = await loadPromotionWorkspaceForUpdate(tx, claim.run);

    if (ws.ownershipKind === "host_owned") {
      const current = await loadRunForUpdate(tx, runId);

      if (
        ws.executionHostId !== claim.workspace.executionHostId ||
        ws.executionWorkspaceId !== claim.workspace.executionWorkspaceId ||
        ws.workspaceGeneration !== claim.workspace.workspaceGeneration ||
        current.executionAssignmentId !== claim.run.executionAssignmentId ||
        ws.promotionAttemptId !== claim.attemptId ||
        ws.removedAt !== null
      )
        throw new MaisterError("CONFLICT", "The retained PR ownership changed");
      if (
        ws.promotionState === "done" &&
        current.status === "Done" &&
        ws.prUrl === pr.url &&
        ws.prNumber === pr.number
      )
        return { replayed: true as const };
      if (
        current.status !== claim.run.status ||
        ws.prUrl !== claim.workspace.prUrl ||
        ws.prNumber !== claim.workspace.prNumber ||
        ws.prState === "closed"
      )
        throw new MaisterError(
          "CONFLICT",
          "The Run or its recorded PR changed during finalization",
        );
      if (args.addressedPublication)
        await recordPublished({
          database: tx,
          workspaceId: ws.id,
          remote: args.addressedPublication.remote,
          branch: args.addressedPublication.remoteBranch,
          at: new Date(),
          fence: { kind: "promotion", attemptId: claim.attemptId },
        });
    }

    if (
      ws.promotionState !== "claiming" ||
      ws.promotionAttemptId !== claim.attemptId
    ) {
      log.warn(
        {
          runId,
          minted: claim.attemptId,
          observed: ws.promotionAttemptId,
          state: ws.promotionState,
        },
        "promote PR finalize superseded by a newer attempt",
      );
      throw new MaisterError(
        "CONFLICT",
        "promotion superseded by a newer attempt",
      );
    }
    if (claim.autonomous) {
      const run = await loadRunForUpdate(tx, runId);
      const current = await evaluatePromotionClaim(
        tx,
        run,
        ws,
        args.autonomousObservation ?? null,
      );
      const prior = claim.autonomous;

      if (
        !current?.mergedPr ||
        current.mergedPr.observationId !== prior.mergedPr?.observationId ||
        current.head !== prior.head ||
        current.base !== prior.base ||
        current.generation !== prior.generation ||
        current.reviewEpoch !== prior.reviewEpoch
      ) {
        await markPromotionFailed(tx, ws.id, claim.attemptId);

        return { evidenceRefused: true as const };
      }
    }

    const now = new Date();
    const scheduledRemovalAt = new Date(
      now.getTime() + gcAgeDays() * 86_400_000,
    );

    const isSharedTree =
      claim.run.workspaceMode === "shared" &&
      claim.run.agentWorkspace === "worktree";
    let settledChildren: Array<{
      id: string;
      taskId: string | null;
      flowId: string | null;
      runKind: string;
      parentRunId: string | null;
    }>;

    if (isSharedTree) {
      const resettled = await countUnsettledSharedSiblings(
        tx,
        claim.run.rootRunId,
      );

      if (resettled > 0) {
        await tx
          .update(workspaces)
          .set({ promotionState: "failed" })
          .where(
            and(
              eq(workspaces.id, claim.workspace.id),
              eq(workspaces.promotionAttemptId, claim.attemptId),
            ),
          );

        log.warn(
          {
            runId,
            rootRunId: claim.run.rootRunId,
            resettledSiblingCount: resettled,
          },
          "[FIX:shared-pr] finalize aborted — a sibling left Review during PR dispatch",
        );

        return { aborted: true as const };
      }

      if (!isHumanPromotion(ctx)) {
        const failureTerminal = await countFailureTerminalSharedSiblings(
          tx,
          claim.run.rootRunId,
        );

        if (failureTerminal > 0) {
          await tx
            .update(workspaces)
            .set({ promotionState: "failed" })
            .where(
              and(
                eq(workspaces.id, claim.workspace.id),
                eq(workspaces.promotionAttemptId, claim.attemptId),
              ),
            );

          return { aborted: true as const };
        }
      }

      settledChildren = await tx
        .update(runs)
        .set({
          status: "Done",
          currentStepId: null,
          endedAt: now,
        })
        .where(
          and(
            eq(runs.rootRunId, claim.run.rootRunId),
            eq(runs.workspaceMode, "shared"),
            eq(runs.agentWorkspace, "worktree"),
            // The tree's Review siblings — and the finalized run itself, which
            // a parked finalize (ADR-181 D12) reaches outside Review.
            or(eq(runs.status, "Review"), eq(runs.id, runId)),
          ),
        )
        .returning({
          id: runs.id,
          taskId: runs.taskId,
          flowId: runs.flowId,
          runKind: runs.runKind,
          parentRunId: runs.parentRunId,
        });
      await tx
        .update(runs)
        .set({
          // A PR opening is not shipped output. The allocator root keeps the
          // pushed source head until the scanner proves target-branch delivery.
          promotedHeadSha: sourceHead,
          mergeCommitSha: null,
          diffStat: null,
        })
        .where(eq(runs.id, claim.workspace.runId));
    } else {
      await tx
        .update(runs)
        .set({
          status: "Done",
          currentStepId: null,
          endedAt: now,
          // A PR opening is not shipped output. Preserve only the pushed source
          // head so the scanner can later prove an actual target-branch delivery.
          promotedHeadSha: sourceHead,
          mergeCommitSha: null,
          diffStat: null,
        })
        .where(eq(runs.id, runId));
      settledChildren = [
        {
          id: runId,
          taskId: claim.run.taskId ?? null,
          flowId: claim.run.flowId ?? null,
          runKind: claim.run.runKind,
          parentRunId: claim.run.parentRunId ?? null,
        },
      ];
    }

    // ADR-181 D13: a scratch run's dialog settles with it, onto the target the
    // PR was opened against.
    if (claim.run.runKind === "scratch") {
      await tx
        .update(scratchRuns)
        .set({
          dialogStatus: "Done",
          targetBranch: claim.resolvedTarget,
          supervisorSessionId: null,
          updatedAt: now,
        })
        .where(eq(scratchRuns.runId, runId));
    }

    await tx
      .update(workspaces)
      .set({
        promotionState: "done",
        promotedAt: now,
        scheduledRemovalAt,
        prUrl: pr.url,
        prNumber: pr.number,
        ...(args.addressedPublication ? { prState: "open" as const } : {}),
        // ADR-126 T11: the "auto" glyph datum (null for human/scratch callers).
        promotionLane,
      })
      .where(
        and(
          eq(workspaces.id, claim.workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
        ),
      );

    await emitWebhookEvent({
      db: tx,
      type: "run.promoted",
      projectId: claim.run.projectId,
      runId,
      data: {
        mode: claim.responseMode,
        target: claim.resolvedTarget,
        deliveryPolicy: claim.policy,
        pullRequestUrl: pr.url,
        // C5: only a parked finalize carries a source — no readiness was
        // asserted, the operator's click was the decision.
        ...(attribution?.source === "pr_finalize"
          ? { source: attribution.source }
          : {}),
      },
    });
    if (claim.autonomous?.mergedPr)
      await recordAutonomousDecision(tx, {
        projectId: claim.autonomous.projectId,
        runId,
        action: "finalize_pr",
        phase: "observed",
        reason: "confirmed_merged_pr",
        projectRevision: claim.autonomous.projectRevision,
        platformRevision: claim.autonomous.platformRevision,
        witness: {
          ...claim.autonomous,
          attemptId: claim.attemptId,
          deliveredCommit: claim.autonomous.mergedPr.mergeCommit,
        },
      });

    for (const child of settledChildren) {
      await systemCloseActiveAssignmentsForRun({
        db: tx,
        runId: child.id,
        reason: "run promoted to Done",
      });
      await emitWebhookEvent({
        db: tx,
        type: "run.done",
        projectId: claim.run.projectId,
        runId: child.id,
        data: {},
      });
      await emitDomainEvent({
        db: tx,
        kind: "run.done",
        projectId: claim.run.projectId,
        runId: child.id,
        taskId: child.taskId ?? null,
        actor: { type: "system", id: null },
        parentRunId: child.parentRunId,
        payload: {
          runId: child.id,
          taskId: child.taskId ?? null,
          flowId: child.flowId ?? null,
          runKind: child.runKind,
        },
      });
    }

    log.info(
      {
        runId,
        rootRunId: claim.run.rootRunId ?? null,
        settledChildIds: settledChildren.map((child) => child.id),
        mode: claim.responseMode,
        prUrl: pr.url,
        prNumber: pr.number,
        targetBranch: claim.resolvedTarget,
        source: attribution?.source ?? null,
      },
      "workspace run promoted to Done via pull request",
    );

    return {
      ok: true as const,
      mode: claim.responseMode,
      deliveryPolicy: claim.policy,
      pullRequestUrl: pr.url,
      prNumber: pr.number,
      ...(claim.autonomous?.mergedPr
        ? { commit: claim.autonomous.mergedPr.mergeCommit }
        : {}),
    };
  });

  if ("evidenceRefused" in result) {
    throw new MaisterError(
      "PRECONDITION",
      "Autonomous PR completion evidence changed",
      {
        details: { reason: "autonomy_evidence_refused" },
      },
    );
  }
  if ("aborted" in result) {
    throw new MaisterError(
      "CONFLICT",
      "shared-tree PR finalize aborted — a sibling changed during dispatch",
    );
  }
  if ("replayed" in result)
    return {
      ok: true,
      mode: claim.responseMode,
      deliveryPolicy: claim.policy,
      pullRequestUrl: pr.url,
      prNumber: pr.number,
    };

  // PR artifact AFTER the finalize commit — same decoupling as the diff artifact.
  await recordPrArtifact({
    db,
    run: claim.run,
    workspace: claim.workspace,
    pr,
  });

  return result;
}

// ADR-181 D12 — finalize a PR-backed run parked OUTSIDE Review (Crashed |
// Failed | Abandoned). There is no graph readiness to assert: the operator's
// click is the decision. The promotion claim is minted as a promotion mints it
// — fenced against a live workbench claim, a concurrent promotion and an
// unsettled shared tree, all under the workspace row lock — and then the ONE PR
// finalize runs, attributed `pr_finalize`. The selected supervisor proves
// the recorded provider head for an addressed checkout under this claim.
export async function finalizeParkedPullRequest(args: {
  runId: string;
  ctx: PromoteRunContext;
  sourceHead?: string;
  db?: Db;
}): Promise<PromoteRunResult> {
  const { runId, ctx, sourceHead } = args;
  const db = (args.db ?? getDb()) as Db;

  const inspect = async (tx: ExecutionDb) => {
    const run = await loadRun(tx, runId);

    if (run.runKind === "scratch") {
      await assertScratchRunVisibleForActor(
        tx,
        runId,
        isHumanPromotion(ctx) ? ctx.sessionUser.id : null,
      );
    }

    const workspace: Workspace = await loadPromotionWorkspaceForUpdate(tx, run);

    if (workspace.ownershipKind !== "host_owned")
      requireLegacyWorkspacePaths(workspace);

    await ctx.authorize(run.projectId);
    assertNoLiveWorkbenchClaim(workspace);

    if (!canReclaim(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        "promotion already in progress for this run",
      );
    }

    // The status the caller admitted may have moved: read it under the run's
    // own lock, the one a recover holds while it flips `Crashed -> Running`.
    // Workspace then run, as the lifecycle and sync claims take them, and only
    // once the tree is known free.
    const liveRun = await loadRunForUpdate(tx, runId);

    await assertNativeProjectPublication(() => tx, liveRun);

    if (!PARKED_FINALIZE_STATUSES.has(liveRun.status)) {
      throw new MaisterError(
        "PRECONDITION",
        `${run.runKind} run ${runId} is ${liveRun.status}; a parked finalize needs Crashed, Failed or Abandoned`,
        { details: { reason: "unsupported_status" } },
      );
    }
    if (!workspace.prUrl) {
      throw new MaisterError(
        "PRECONDITION",
        `no pull request is recorded for run ${runId}`,
        { details: { reason: "pr_missing" } },
      );
    }
    if (workspace.prState === "closed") {
      throw new MaisterError(
        "PRECONDITION",
        `the pull request of run ${runId} is closed`,
        { details: { reason: "pr_closed" } },
      );
    }
    if (run.workspaceMode === "shared" && run.agentWorkspace === "worktree") {
      const unsettled = await countUnsettledSharedSiblings(tx, run.rootRunId);

      if (unsettled > 0) {
        throw new MaisterError(
          "CONFLICT",
          `shared-tree finalize blocked — ${unsettled} shared sibling(s) of the tree still writable`,
          { details: { reason: "busy" } },
        );
      }
    }

    const project = await loadProject(tx, run.projectId);
    const resolvedTarget: string =
      workspace.targetBranch ?? project?.mainBranch ?? "main";
    if (
      workspace.ownershipKind === "host_owned" &&
      (!isHumanPromotion(ctx) ||
        !(await lockProjectWriteGrant(
          tx,
          liveRun.projectId,
          ctx.sessionUser.id,
          ["promoteRun"],
        )))
    )
      throw new MaisterError(
        "UNAUTHORIZED",
        "Project publication access is no longer available",
      );
    const reader =
      workspace.ownershipKind === "host_owned"
        ? await parkedPullRequestOwner(tx, liveRun, workspace, resolvedTarget)
        : null;
    return { workspace, liveRun, resolvedTarget, reader };
  };
  type ParkedClaim = FlowClaim & { verifiedHead: string };
  const mint = async (
    tx: ExecutionDb,
    snapshot: Awaited<ReturnType<typeof inspect>>,
    verifiedHead?: string,
  ): Promise<ParkedClaim> => {
    const { workspace, liveRun, resolvedTarget } = snapshot;
    if (!verifiedHead)
      throw new MaisterError(
        "PRECONDITION",
        "The parked PR has no verified source commit",
      );
    const attemptId = randomUUID();

    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: attemptId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: resolvePromotionOwnerUserId(ctx),
        promotionMode: "pull_request",
        targetBranch: resolvedTarget,
      })
      .where(eq(workspaces.id, workspace.id));

    log.info(
      {
        runId,
        attemptId,
        runStatus: liveRun.status,
        targetBranch: resolvedTarget,
      },
      "parked PR finalize claim minted",
    );

    return {
      attemptId,
      run: liveRun,
      workspace,
      resolvedMode: "pull_request",
      responseMode: "pull_request",
      promotionMode: "pull_request",
      resolvedTarget,
      policy: deliveryPolicyFromLegacyPromotionMode({
        projectPromotionMode: "pull_request",
        projectMainBranch: resolvedTarget,
      }),
      baseCommit: workspace.baseCommit ?? null,
      verifiedHead,
    };
  };
  const first = await (db as ExecutionDb).transaction(async (tx) => {
    const snapshot = await inspect(tx);
    return snapshot.reader
      ? ({ snapshot } as const)
      : ({ claim: await mint(tx, snapshot, sourceHead) } as const);
  });
  const reserve = async (
    before: Awaited<ReturnType<typeof inspect>>,
  ): Promise<ParkedClaim> => {
    const verifiedHead = await readRetainedParkedPullRequestHead(
      db,
      before.liveRun,
      before.workspace,
      before.resolvedTarget,
    );
    return (db as ExecutionDb).transaction(async (tx) => {
      const current = await inspect(tx);
      if (!isDeepStrictEqual(before, current)) stalePromotion();
      await requireReleasedPublicationOwner(
        tx,
        current.liveRun,
        current.workspace,
      );
      return mint(tx, current, verifiedHead);
    });
  };
  const claim = first.claim ?? (await reserve(first.snapshot));

  const result = await finalizePullRequest({
    runId,
    ctx,
    db,
    claim,
    pr: {
      url: claim.workspace.prUrl,
      number: claim.workspace.prNumber ?? null,
    },
    sourceHead: claim.verifiedHead,
    attribution: { source: "pr_finalize" },
  });

  await releaseTerminalRunMounts(runId, db);

  return result;
}

async function latestWorkspacePublication(
  db: ExecutionDb,
  workspaceId: string,
) {
  const { runPublications } = schemaModule;
  const [publication] = await db
    .select({
      id: runPublications.id,
      generation: runPublications.generation,
      phase: runPublications.phase,
    })
    .from(runPublications)
    .where(eq(runPublications.workspaceId, workspaceId))
    .orderBy(desc(runPublications.generation))
    .limit(1);
  return publication;
}

async function parkedPullRequestOwner(
  db: ExecutionDb,
  run: Run,
  workspace: Workspace,
  targetBranch: string,
) {
  const {
    executionHostId,
    executionWorkspaceId: handle,
    workspaceGeneration: generation,
    prNumber,
    prUrl,
  } = workspace;
  if (
    !executionHostId ||
    !handle ||
    !generation ||
    !prNumber ||
    !prUrl ||
    !run.projectId
  )
    throw new MaisterError("PRECONDITION", "An exact recorded PR is required", {
      details: { reason: "pr_missing" },
    });
  const reader = await requireWorkspaceReadOwner(db, executionHostId, {
    operation: "getWorkspacePullRequest",
    arguments: [
      handle,
      {
        generation,
        remoteId: run.projectId,
        number: prNumber,
        url: prUrl,
        baseRef: "refs/heads/" + targetBranch,
      },
    ],
  });
  const publication = await latestWorkspacePublication(db, workspace.id);
  return { reader, publication };
}

async function requireReleasedPublicationOwner(
  db: ExecutionDb,
  run: Run,
  workspace: Workspace,
): Promise<void> {
  const assignment = run.executionAssignmentId
    ? await getAssignmentById(db, run.executionAssignmentId)
    : null;

  if (
    assignment?.state !== "released" ||
    assignment.runId !== run.id ||
    assignment.executionHostId !== workspace.executionHostId ||
    assignment.executionWorkspaceId !== workspace.executionWorkspaceId
  )
    throw new MaisterError(
      "CONFLICT",
      "The retained workspace's original execution has not retired",
    );
}

async function readRetainedParkedPullRequestHead(
  db: ExecutionDb,
  run: Run,
  workspace: Workspace,
  targetBranch: string,
): Promise<string> {
  const { prNumber, prUrl } = workspace;

  if (!prNumber || !prUrl || !run.projectId)
    throw new MaisterError("PRECONDITION", "An exact recorded PR is required", {
      details: { reason: "pr_missing" },
    });
  await requireReleasedPublicationOwner(db, run, workspace);
  const { state, prHead, workspaceHead } =
    await readAddressedWorkspacePullRequest(db, workspace, {
      remoteId: run.projectId,
      number: prNumber,
      url: prUrl,
      baseRef: `refs/heads/${targetBranch}`,
    });

  if (state === "closed")
    throw new MaisterError(
      "PRECONDITION",
      "The recorded pull request is closed",
      {
        details: { reason: "pr_closed" },
      },
    );
  if (prHead !== workspaceHead)
    throw state === "merged"
      ? mergedPullRequestBehind({
          runId: run.id,
          prNumber,
          prHead,
          head: workspaceHead,
        })
      : new MaisterError(
          "PRECONDITION",
          "The recorded PR does not carry the retained workspace HEAD",
          {
            details: { reason: "publish_stale" },
          },
        );

  return workspaceHead;
}

// Best-effort PR-evidence artifact carrying pr_url/pr_number in its payload (no
// new artifact kind — Q3). Never fails the finalize.
async function recordPrArtifact(args: {
  db: Db;
  run: any;
  workspace: any;
  pr: { url: string; number: number | null };
}): Promise<void> {
  try {
    await recordArtifact(
      {
        runId: args.run.id,
        nodeId: null,
        nodeAttemptId: null,
        artifactDefId: null,
        kind: "commit_set",
        producer: "runner",
        id: `promote:${args.run.id}:pr`,
        locator: {
          kind: "inline",
          text: JSON.stringify({
            pr_url: args.pr.url,
            pr_number: args.pr.number,
            branch: args.workspace.branch,
          }),
        },
        uri: args.pr.url,
      },
      args.db,
    );
  } catch (err) {
    log.warn(
      { runId: args.run.id, err: (err as Error).message },
      "promotion PR artifact record failed (non-fatal)",
    );
  }
}

async function markPromotionFailed(
  db: Db,
  workspaceId: string,
  attemptId: string,
  branchDelivery?: NonNullable<Workspace["branchDelivery"]>,
): Promise<void> {
  await db.transaction(async (tx: Db) => {
    const rows = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("update");
    const ws = rows[0];

    if (!ws || ws.promotionAttemptId !== attemptId) return;
    await tx
      .update(workspaces)
      .set({
        promotionState: "failed",
        ...(branchDelivery ? { branchDelivery } : {}),
      })
      .where(
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.promotionAttemptId, attemptId),
        ),
      );
  });
}

// ---- scratch promotion (behavior preserved) -------------------------------

async function promoteScratchRun(
  runId: string,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
  db: Db,
): Promise<PromoteRunResult> {
  const claim = await db.transaction(async (tx: Db) => {
    const run = await loadRun(tx, runId);

    await assertScratchRunVisibleForActor(
      tx,
      runId,
      isHumanPromotion(ctx) ? ctx.sessionUser.id : null,
    );
    await ctx.authorize(run.projectId);

    // ADR-181 D13: a scratch run promotes in the three modes a promotion knows —
    // still target-locked (below). Anything else is refused before a claim.
    const mode = input.mode;

    if (
      mode !== "local_merge" &&
      mode !== "rebase_merge" &&
      mode !== "pull_request"
    ) {
      throw new MaisterError(
        "PRECONDITION",
        `${input.mode} promotion is not supported for scratch runs`,
      );
    }

    const workspace = await loadWorkspaceForUpdate(tx, runId);
    if (workspace.ownershipKind === "host_owned")
      throw new MaisterError(
        "PRECONDITION",
        "Scratch promotion requires a local worktree",
        { details: { reason: "workspace_protocol_unsupported" } },
      );

    const current = await loadRunForUpdate(tx, runId);

    await assertNativeProjectPublication(() => tx, current);

    const scratchRows = await tx
      .select()
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, runId));
    const scratch = scratchRows[0];

    if (!scratch) {
      throw unavailableScratchRun();
    }

    if (scratch.dialogStatus !== "Review") {
      throw new MaisterError(
        "PRECONDITION",
        `scratch run must be Review before promotion: ${scratch.dialogStatus}`,
      );
    }

    const targetBranch = scratchPromotionTarget(scratch, input.targetBranch);

    // M15 merge-readiness guard on scratch promote (preserved across the M18
    // refactor-to-service): refuse a not-ready scratch run BEFORE minting the
    // claim — no claim, no git on a not-ready verdict.
    const readiness = await assertEvidenceReady(runId, "merge", tx);

    if (!readiness.ready) {
      throw new MaisterError(
        "PRECONDITION",
        `merge refused: evidence not ready — ${readiness.reasons.join("; ")}`,
      );
    }

    // C26 for a scratch tree too: a rebase or a PR push is a second writer.
    assertNoLiveWorkbenchClaim(workspace);

    if (!canReclaim(workspace)) {
      throw new MaisterError(
        "CONFLICT",
        "promotion already in progress for this run",
      );
    }

    const attemptId = randomUUID();

    await tx
      .update(workspaces)
      .set({
        promotionState: "claiming",
        promotionAttemptId: attemptId,
        promotionClaimedAt: new Date(),
        promotionOwnerUserId: ctx.sessionUser.id,
        promotionMode: mode,
        targetBranch,
      })
      .where(eq(workspaces.id, workspace.id));

    return { attemptId, mode, run: current, workspace, scratch, targetBranch };
  });

  // D13: a scratch PR is the workspace run's — the same publish and open cores
  // and the ONE PR finalize (its scratch arm settles the dialog).
  if (claim.mode === "pull_request") {
    const prClaim: FlowClaim = {
      attemptId: claim.attemptId,
      run: claim.run,
      workspace: claim.workspace,
      resolvedMode: "pull_request",
      responseMode: "pull_request",
      promotionMode: "pull_request",
      resolvedTarget: claim.targetBranch,
      policy: deliveryPolicyFromLegacyPromotionMode({
        projectPromotionMode: "pull_request",
        projectMainBranch: claim.targetBranch,
      }),
      baseCommit: claim.scratch.baseCommit ?? null,
    };
    const delivered = await finalizeMergedRecordedPullRequest({
      runId,
      ctx,
      db,
      claim: prClaim,
      attribution: null,
    });

    if (delivered !== null) return delivered;

    return promotePullRequestSideEffect({
      runId,
      ctx,
      db,
      claim: prClaim,
      attribution: null,
    });
  }

  const targetExists = await branchExists({
    projectRepoPath: claim.workspace.parentRepoPath,
    branch: claim.targetBranch,
  });

  if (!targetExists) {
    await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
    throw new MaisterError(
      "PRECONDITION",
      `promotion target branch does not exist: ${claim.targetBranch}`,
    );
  }

  let commit: string;
  const targetBefore = await resolveBaseCommit({
    projectRepoPath: claim.workspace.parentRepoPath,
    baseRef: claim.targetBranch,
  });
  let diffStat: { files: number; additions: number; deletions: number };

  try {
    const provenance = await promotionProvenance({
      expectedRunId: claim.workspace.runId,
      worktreePath: claim.workspace.worktreePath,
    });

    const mergeMode = claim.mode;
    // A merge commit carries the run's trailer; a rebase fast-forwards and
    // leaves none to recover by.
    const recoveredCommit =
      mergeMode === "local_merge" && provenance !== null
        ? await findTargetMergeByRunId({
            projectRepoPath: claim.workspace.parentRepoPath,
            targetBranch: claim.targetBranch,
            runId: provenance.runId,
          })
        : null;

    await assertNativeProjectPublication(() => db, claim.run);
    commit =
      recoveredCommit ??
      (await promoteMergeSideEffect({
        mode: mergeMode,
        projectRepoPath: claim.workspace.parentRepoPath,
        sourceBranch: claim.workspace.branch,
        sourceWorktreePath: claim.workspace.worktreePath,
        targetBranch: claim.targetBranch,
        provenance: provenance ?? undefined,
      }));
    if (recoveredCommit) {
      log.info(
        { runId, commit, targetBranch: claim.targetBranch },
        "recovered scratch target merge before promotion finalization",
      );
    }
    diffStat = recoveredCommit
      ? await deliveryCommitStats({
          projectRepoPath: claim.workspace.parentRepoPath,
          commit,
        })
      : await captureFinalDeliveryStat({
          projectRepoPath: claim.workspace.parentRepoPath,
          targetBefore,
          targetBranch: claim.targetBranch,
        });
  } catch (err) {
    const failure = isMaisterError(err) ? err : null;
    const conflictReason =
      claim.mode === "rebase_merge" ? "rebase_conflict" : "merge_conflict";

    if (
      failure?.code === "CONFLICT" &&
      failure.details?.reason === conflictReason
    ) {
      await db.transaction(async (tx: Db) => {
        const rows = await tx
          .select()
          .from(workspaces)
          .where(eq(workspaces.id, claim.workspace.id))
          .for("update");
        const ws = rows[0];

        if (!ws || ws.promotionAttemptId !== claim.attemptId) return;
        await createMergeConflictAssignment({
          db: tx,
          run: claim.run,
          workspace: claim.workspace,
          sessionUser: ctx.sessionUser,
          targetBranch: claim.targetBranch,
        });
        await tx
          .update(workspaces)
          .set({ promotionState: "failed" })
          .where(
            and(
              eq(workspaces.id, claim.workspace.id),
              eq(workspaces.promotionAttemptId, claim.attemptId),
            ),
          );
      });
    } else if (
      failure?.code === "PRECONDITION" ||
      failure?.code === "CONFLICT"
    ) {
      await markPromotionFailed(db, claim.workspace.id, claim.attemptId);
      log.debug(
        { runId, attemptId: claim.attemptId, reason: failure.details?.reason },
        "[FIX:scratch-promotion] cleared claim after non-merge refusal",
      );
    }

    throw err;
  }

  return db.transaction(async (tx: Db) => {
    const ws = await loadWorkspaceForUpdate(tx, runId);

    if (
      ws.promotionState !== "claiming" ||
      ws.promotionAttemptId !== claim.attemptId
    ) {
      throw new MaisterError(
        "CONFLICT",
        "promotion superseded by a newer attempt",
      );
    }

    const now = new Date();
    const scheduledRemovalAt = new Date(
      now.getTime() + gcAgeDays() * 86_400_000,
    );

    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: "Done",
        targetBranch: claim.targetBranch,
        supervisorSessionId: null,
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, runId));
    await tx
      .update(runs)
      .set({
        status: "Done",
        currentStepId: null,
        endedAt: now,
        promotedHeadSha: commit,
        // A rebase fast-forwards the target: no merge commit (as a flow run's).
        mergeCommitSha: claim.mode === "local_merge" ? commit : null,
        diffStat,
      })
      .where(eq(runs.id, runId));
    await tx
      .update(workspaces)
      .set({
        promotionState: "done",
        promotedAt: now,
        scheduledRemovalAt,
      })
      .where(
        and(
          eq(workspaces.id, claim.workspace.id),
          eq(workspaces.promotionAttemptId, claim.attemptId),
        ),
      );
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId,
      reason: "run promoted to Done",
    });
    await emitWebhookEvent({
      db: tx,
      type: "run.promoted",
      projectId: claim.run.projectId,
      runId,
      data: {
        mode: claim.mode,
        target: claim.targetBranch,
        pullRequestUrl: null,
      },
    });
    await emitWebhookEvent({
      db: tx,
      type: "run.done",
      projectId: claim.run.projectId,
      runId,
      data: {},
    });
    await emitDomainEvent({
      db: tx,
      kind: "run.done",
      projectId: claim.run.projectId,
      runId,
      taskId: claim.run.taskId ?? null,
      actor: { type: "system", id: null },
      parentRunId: claim.run.parentRunId,
      payload: {
        runId,
        taskId: claim.run.taskId ?? null,
        flowId: claim.run.flowId ?? null,
        runKind: claim.run.runKind,
      },
    });

    return {
      ok: true as const,
      mode: claim.mode,
      commit,
      pullRequestUrl: null,
      prNumber: null,
    };
  });
}

/**
 * Shared promotion service over run kinds. Flow runs get the readiness re-gate
 * + target-drift gate + relaxed target; agent worktree runs use the same
 * workspace promotion path without flow evidence gates; scratch runs stay
 * target-locked with the M15 merge-readiness guard. All paths run through the
 * durable promotion claim (§3.2, Codex F1/F5): claim CAS committed before the
 * side-effect, finalize keyed on the per-attempt `promotion_attempt_id` token.
 */
export async function promoteRun(
  runId: string,
  input: PromoteRunInput,
  ctx: PromoteRunContext,
  db?: Db,
): Promise<PromoteRunResult> {
  const d = (db ?? getDb()) as Db;
  const run = await loadRun(d, runId);

  if (
    autonomousCompletionFromSnapshot(run.executionPolicy) ===
      "evidence_gated" &&
    (isUnattendedPromotion(input) || !isHumanPromotion(ctx)) &&
    !ctx[enginePromotion]
  )
    throw new MaisterError(
      "PRECONDITION",
      "Autonomous runs require the engine evidence path",
      {
        details: { reason: "autonomy_evidence_refused" },
      },
    );
  const result =
    run.runKind === "scratch"
      ? await promoteScratchRun(runId, input, ctx, d)
      : await promoteWorkspaceRun(runId, input, ctx, d);

  await releaseTerminalRunMounts(runId, d);

  return result;
}

export async function promoteRunWithAutonomousEvidence(
  runId: string,
  db: Db,
  hosts?: Pick<ExecutionHosts, "forAssignment">,
): Promise<PromoteRunResult> {
  return promoteRun(
    runId,
    { autoOnReady: true },
    {
      sessionUser: { id: "system" },
      authorize: async () => undefined,
      actor: { kind: "system" },
      [enginePromotion]: { hosts },
    },
    db,
  );
}

// ADR-157 (T32): a promoted run is terminal, so release its read-only sibling
// mounts. Status-gated inside — a `pull_request` promotion that leaves the run
// in `Review`, or an `ai_rebase_merge` deferred to the AI resolver, keeps them.
//
// LAZY import, matching `markAbandoned`: a static one widens this module's
// graph into the agent/social modules (via `quarantineAgentInTx`), which
// breaks callers that partially mock `@/lib/worktree` — promote.ts is reached
// by suites that mock only the two exports they use.
async function releaseTerminalRunMounts(runId: string, db: Db): Promise<void> {
  await import("@/lib/context-mounts/terminal")
    .then(({ releaseRunContextMounts }) =>
      releaseRunContextMounts({ runId, db }),
    )
    .catch((err: unknown) => {
      log.warn(
        { runId, err: err instanceof Error ? err.message : String(err) },
        "context mount release after promotion failed — left to the GC backstop",
      );
    });
}

// M37 (ADR-100): orchestrator-driven promotion of a reviewed child. Used by the
// run_promote ext route (agent actor) and the as-plan auto-promoter (system
// actor). The CALLER must already have scoped the child — a direct child of the
// bound orchestrator (run_promote) or an as-plan auto child (auto-launch) — to
// the token's project. Reuses promoteRun's merge core with a NON-user actor:
// owner-less, and a merge conflict aborts to CONFLICT (no human assignment),
// leaving the child in Review. Forces `local_merge` (the autonomous mode — a
// pull_request would not flip the child to Done). The child → Done finalize emits
// run.done with parent_run_id, which wakes the orchestrator AND advances the
// as-plan task + releases its `requires` dependents.
export async function promoteChildRunForToken(
  childRunId: string,
  opts: {
    projectId: string;
    actor: { kind: "agent"; agentId: string } | { kind: "system" };
    db?: Db;
  },
): Promise<PromoteRunResult> {
  return promoteRun(
    childRunId,
    // M37 (ADR-100) fix: an orchestrator/system promote is AUTONOMOUS — there is
    // no human-reviewed SHA, so it must set `autoOnReady` exactly like the
    // delivery-policy auto-promoter (auto-delivery.ts). Without it the
    // target-drift gate throws PRECONDITION "reviewedTargetCommit is required",
    // dead-ending BOTH run_promote AND the as-plan auto-promoter. `autoOnReady`
    // waives ONLY the reviewed-SHA/drift check; the readiness re-gate
    // (assertEvidenceReady) still runs, so a not-ready child still cannot promote.
    { mode: "local_merge", autoOnReady: true },
    {
      // sessionUser is never dereferenced for a non-user actor (owner → null and
      // the conflict-assignment is skipped); a placeholder satisfies the shared
      // context type without inventing a user row.
      sessionUser: { id: `orchestrator:${opts.projectId}` },
      // The caller already scoped the child to the token's project + parent.
      authorize: async () => {},
      actor: opts.actor,
    },
    opts.db,
  );
}
