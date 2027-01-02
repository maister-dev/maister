import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { LaneClass } from "@/lib/auto-promotion/config";
import type { CompletionAuthorization } from "@/lib/auto-promotion/promotion-claim";
import type { Run, Workspace } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host/client";
import type {
  Db as ExecutionDb,
  ExecutionDbTransaction,
} from "@/lib/execution-host/db";
import type {
  DeliveryPolicy,
  DeliveryPolicyOverride,
  DeliveryPolicyTrigger,
  EffectivePromotionMode,
  LegacyPromotionMode,
} from "@/lib/runs/delivery-policy";
import type { ReviewedPromotionSource } from "@/lib/runs/promotion-operation";
import type { SyncActor } from "@/lib/runs/sync-target";
import type { PublishedTarget } from "@/lib/workbench-git/publication";
import type {
  BranchContinuationWitnessV1,
  ExistingBranchUpdateConfirmation,
} from "@/lib/workbench-git/branch-continuation";
import type { deliveryHistoryStats } from "@/lib/worktree";

import pino from "pino";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  canReclaimLifecycle,
  lifecycleClaimIsStale,
  promotionClaimIsLive,
} from "@/lib/runs/lifecycle-claim";
import { WORKTREE_ACTION_STATUSES } from "@/lib/workbench-git/policy";

export const log = pino({
  name: "promote",
  level: process.env.LOG_LEVEL ?? "info",
});

export const enginePromotion = Symbol("enginePromotion");

export type PromoteBoundaryDb = {
  select: (...args: never[]) => unknown;
  update: (...args: never[]) => unknown;
  transaction: <T>(fn: (tx: never) => Promise<T>) => Promise<T>;
};

export type PromoteDb =
  | ExecutionDb
  | ExecutionDbTransaction
  | NodePgDatabase<Record<string, never>>
  | PromoteBoundaryDb;

export function asExecutionDb(db?: PromoteDb): ExecutionDb {
  return (db ?? getDb()) as ExecutionDb;
}

export type PromotionRun = Run & { projectId: string };

export type DiffStat = {
  files: number;
  additions: number;
  deletions: number;
};

export type PromoteRunInput = {
  mode?: LegacyPromotionMode;
  deliveryPolicyOverride?: DeliveryPolicyOverride;
  targetBranch?: string;
  freshBranchName?: string;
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
  // ADR-257 (P9 / T45): explicit fresh human confirmation required whenever
  // promoting a successor workspace onto a verified predecessor's published
  // remote branch and/or original open PR.
  confirmExistingBranchUpdate?: ExistingBranchUpdateConfirmation;
};

export type PromoteRunContext = {
  sessionUser: { id: string; name?: string | null; email?: string | null };
  authorize: (projectId: string, tx?: ExecutionDb) => Promise<void>;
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

// ADR-181 C5: what a `run.promoted` event is attributed to. `pr_finalize` is
// minted only by the parked finalize (`finalizeParkedPullRequest`), which never
// enters `promoteRun`, so `PromoteRunInput.attribution` keeps its one value.
export type PromotionAttribution =
  NonNullable<PromoteRunInput["attribution"]> | { source: "pr_finalize" };

export type FlowClaim = {
  attemptId: string;
  run: PromotionRun;
  workspace: Workspace;
  resolvedMode: EffectivePromotionMode;
  responseMode: LegacyPromotionMode | EffectivePromotionMode;
  promotionMode: LegacyPromotionMode | "publish_branch";
  resolvedTarget: string;
  policy: DeliveryPolicy;
  effectiveTrigger?: DeliveryPolicyTrigger;
  baseCommit: string | null;
  autonomous?: CompletionAuthorization | null;
  recovery?: { commit: string; effectAttemptId: string } | null;
  addressedCommand?: string;
  branchContinuation?: BranchContinuationWitnessV1 | null;
};

export type WorkspaceDelivery = {
  commit: string;
  diffStat: Awaited<ReturnType<typeof deliveryHistoryStats>> | null;
  publication?: PublishedTarget;
  pullRequest?: { url: string; number: number };
};

// ADR-181 D12: the statuses a parked finalize takes to Done — every status the
// tree may be operated in except Review (a finalize there IS `promoteRun`) and
// Done (already finalized). One source with the git policy.
export const PARKED_FINALIZE_STATUSES: ReadonlySet<string> = new Set(
  [...WORKTREE_ACTION_STATUSES].filter((s) => s !== "Review" && s !== "Done"),
);

// Workspace states that may be (re)claimed by a fresh promote attempt. A
// `claiming` state is reclaimable only once its claim has gone stale (handled
// separately, see canReclaim).
// ADR-141: a reopened Done run (promotion_state='reopened') is
// re-promotable — its claim is reclaimable just like a fresh/failed one.
export const RECLAIMABLE_STATES = new Set(["none", "failed", "reopened"]);

// M37 (ADR-100): the promotion owner — the session user for a human promote,
// null for an orchestrator-driven (agent/system) promote.
export function isHumanPromotion(ctx: PromoteRunContext): boolean {
  return ctx.actor === undefined || ctx.actor.kind === "user";
}

export function resolvePromotionOwnerUserId(
  ctx: PromoteRunContext,
): string | null {
  return isHumanPromotion(ctx) ? ctx.sessionUser.id : null;
}

// Whether a promotion runs unattended (nobody at the keyboard). Auto delivery
// (`deliverRunIfAutoReady`) and the token/orchestrator auto-promoter set NO
// `ctx.actor` — they identify ONLY by these flags — so every authority decision
// must read this, not `ctx.actor` alone, or it mistakes a machine for the
// session user.
export function isUnattendedPromotion(input: PromoteRunInput): boolean {
  return (
    input.autoOnReady === true || input.attribution?.source === "auto_promotion"
  );
}

export function isAutoActor(
  input: PromoteRunInput,
  ctx: PromoteRunContext,
): boolean {
  return isUnattendedPromotion(input) || !isHumanPromotion(ctx);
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
export function syncActorForPromotion(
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

export function canReclaim(workspace: {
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
export function assertNoLiveWorkbenchClaim(
  workspace: Pick<
    Workspace,
    | "gitRecoveryClaim"
    | "lifecycleOperationState"
    | "lifecycleOperationName"
    | "lifecycleOperationClaimedAt"
    | "lifecycleOperationLeaseExpiresAt"
  >,
): void {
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
