import "server-only";

import { assertIndependentPublicationAllowed } from "@/lib/workbench-git/branch-continuation";

import { randomUUID } from "node:crypto";

import { and, eq, notInArray, sql } from "drizzle-orm";
import pino from "pino";

import { assertNativeProjectPublication } from "@/lib/brain/knowledge-project-publication";
import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import { RELEASED_LIFECYCLE_CLAIM } from "@/lib/runs/lifecycle-claim";
import { loadRunnerCatalog } from "@/lib/acp-runners/catalog";
import { resolveSyncRunner } from "@/lib/acp-runners/resolve";
import {
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { RUN_SYNC_TERMINAL_PHASES, type RunSyncPhase } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { isLaunchedLineageRun } from "@/lib/evaluations/membership";
import {
  authorizeFlowConflictHandoff,
  recordFlowConflictClaim,
} from "@/lib/runs/flow-pr-conflict";
import { flowConflictSyncAttemptId } from "@/lib/flows/graph/finish-continuation";
import { syncShapeRefusal } from "@/lib/runs/sync-shape";
import { syncAddressedWorkspace } from "@/lib/runs/sync-addressed-workspace";
import {
  resolveSyncRef,
  type SyncOnto,
  type SyncRef,
} from "@/lib/runs/sync-ref";
import { promotionClaimTimeoutSeconds } from "@/lib/instance-config";
import { isBranchPublished } from "@/lib/runs/branch-published";
import { assertPushKeepsPublication } from "@/lib/runs/publication-guard";
import { requireReworkClaimOwner } from "@/lib/runs/rework-claim";
import { loadWorkbenchGitFacts } from "@/lib/workbench-git/facts";
import {
  deriveWorkbenchGitActions,
  gitActionRefusal,
  WORKTREE_ACTION_STATUSES,
} from "@/lib/workbench-git/policy";
import {
  publishedTarget,
  recordPublished,
  requireCorrectionSource,
  updateCorrectionPublication,
  type PublishedTarget,
} from "@/lib/workbench-git/publication";
import { lifecycleClaimIsStale } from "@/lib/runs/lifecycle-claim";
import {
  markSyncFromReview,
  markSyncReviewFromRunning,
} from "@/lib/runs/state-transitions";
import {
  registerSyncDriver,
  unregisterSyncDriver,
} from "@/lib/runs/sync-driver-registry";
import {
  buildResolverPrompt,
  runResolverSession,
  SYNC_STEP_ID,
  teardownResolverSession,
  type ResolverSessionInput,
} from "@/lib/runs/sync-resolver";
import { countLiveRuns, effectivePoolCap, poolForRunKind, type SchedulerPool } from "@/lib/scheduler/capacity";
import { promoteNextPending } from "@/lib/scheduler";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import {
  createExecutionHosts,
  isFencedError,
  localHost,
  mintPlacement,
  type ExecutionHosts,
  type PromptStopReason,
} from "@/lib/execution-host";
import {
  aheadBehindCounts,
  currentBranchName,
  abortSyncOperation,
  diffNameStatus,
  fetchRemote,
  ffUpdateLocalBranch,
  forceWithLeasePush,
  getRemoteUrl,
  hasConflictMarkers,
  headCommit,
  inspectDeliveryBase,
  localBranchHead,
  mergeFromRef,
  pushBranch,
  rebaseOntoRef,
  remoteBranchHead,
  remoteTrackingBranchHead,
  restoreWorktreeToCommit,
  statusPorcelain,
  syncOperationInProgress,
} from "@/lib/worktree";

// FIXME(any): dual drizzle-orm peer-dep variants — mirror promote.ts's bridge.
const {
  runs,
  workspaces,
  projects,
  tasks,
  runSyncAttempts,
  runSessions,
  platformRuntimeSettings,
} = schemaModule as unknown as Record<string, any>;

// FIXME(any): the injected db seam is a Drizzle client OR a Testcontainers pg
// client; both expose select/insert/update/transaction.
type Db = any;

const log = pino({
  name: "sync-target",
  level: process.env.LOG_LEVEL ?? "info",
});

export type SyncStrategy = "rebase" | "merge";

export type SyncActor = {
  type: "user" | "agent" | "system";
  id: string | null;
};

export type SyncRunOutcome = {
  attemptId: string;
  outcome:
    "noop" | "synced" | "conflict" | "agent_launched" | "already_in_target";
  behind: number;
  pushed: boolean;
  // ADR-181 D9: the paths a mechanical conflict stopped on — non-empty only for
  // `conflict`, where the worktree is back at its pre-operation SHA.
  conflictedFiles: string[];
};

// C17: who admits the run. `workbench` is the ONE git policy (the web panel —
// every parked status, plus the rework-claim owner); `review` is ADR-141's
// Review-only arm, kept verbatim for the ext API and every internal caller.
export type SyncAdmission = "workbench" | "review";

export type SyncRunInput = {
  runId: string;
  // ADR-181 D9 (default `target`, the promotion target).
  onto?: SyncOnto;
  // C17 (default `review`).
  admission?: SyncAdmission;
  strategy?: SyncStrategy;
  // ADR-141: on a conflict the AI resolver launches by DEFAULT
  // (`outcome:"agent_launched"`) — the contract default is agent-on (matches
  // the OpenAPI `agent` "(default)" and the UI "resolve with AI" checkbox
  // default ON). ONLY an explicit `agent:false` keeps the mechanical behavior:
  // a clean abort restoring the pre-sync SHA (`outcome:"conflict"`).
  // ADR-181 D9: that default holds in `Review` only. The resolver's
  // Review→Running CAS is the one path that changes a run's status, so outside
  // `Review` the default is mechanical and `agent:true` is refused
  // (`agent_requires_review`).
  agent?: boolean;
  push?: boolean;
  // ADR-181 (C): the publication head the operator confirmed replacing, when
  // the push would drop commits only the publication has. Honoured for the
  // `workbench` admission alone — automation has no human to confirm with.
  expectedRemoteHead?: string;
  runnerId?: string;
  // ADR-141: set by the resolver-backed `ai_rebase_merge` promotion.
  // Persisted on the attempt; on a verified agent resolution the resolver
  // best-effort chains `promoteRun(rebase_merge)` to Done (default OFF).
  autoFinalize?: boolean;
  // Addressed promotion delegates only its previously approved Git endpoints.
  approvedPromotion?: { head: string; targetBranch: string; targetSha: string };
  flowConflictWaitId?: string;
  actor: SyncActor;
  db?: Db;
  now?: () => Date;
  // How the backgrounded resolver turn is scheduled. Production leaves this
  // unset (`queueMicrotask` — the response does not wait). The task never
  // rejects, so a scheduler may safely drop the promise; injecting one that
  // KEEPS it is how a caller awaits the resolve that the HTTP path does not.
  schedule?: (task: () => Promise<void>) => void;
  // ADR-166: the execution host the resolver session is placed on and driven
  // through (injectable for tests; defaults to the process-wide client).
  executionHosts?: ExecutionHosts;
};

export type SyncEligibilityRun = {
  status: string;
  runKind: string;
  parentRunId: string | null;
  workspaceMode: string | null;
  isLaunchedLineage: boolean;
};

type Claim = {
  attemptId: string;
  attempt: number;
  workspaceId: string;
  // The shared lifecycle slot's own fence token (`workspaces.
  // lifecycle_operation_attempt_id`), NOT the sync attempt id. It identifies
  // THIS claim of the slot, so the release and the lease heartbeat can both
  // refuse to touch a slot that is no longer ours.
  lifecycleAttemptId: string;
};

// Beat the lease this many times per reclaim window. Derived rather than fixed
// so tuning MAISTER_PROMOTION_CLAIM_TIMEOUT_SECONDS down cannot silently make
// the heartbeat slower than the window it defends.
const CLAIM_HEARTBEAT_BEATS_PER_WINDOW = 4;

function claimHeartbeatMs(): number {
  return Math.max(
    1_000,
    Math.floor(
      (promotionClaimTimeoutSeconds() * 1_000) /
        CLAIM_HEARTBEAT_BEATS_PER_WINDOW,
    ),
  );
}

// ADR-181 D9: the statuses whose tree an update may operate on — every parked
// status, plus `HumanWorking` for the open rework claim's owner. WHO may is the
// git policy's call (run before the claim); this set is the part the claim tx
// re-checks under the run's row lock.
const WORKBENCH_UPDATE_STATUSES: ReadonlySet<string> = new Set([
  ...WORKTREE_ACTION_STATUSES,
  "HumanWorking",
]);

// The shared readiness contract Task 9 needs from a run row + its workspace. A
// sync targets exactly a top-level, non-shared, non-launched-lineage flow/agent
// run whose worktree is still present — in `Review` (ADR-141, the `review`
// admission) or, through the workbench git policy, in any status it lets the
// tree be operated in (ADR-181 D9). (`isLaunchedLineage` carries the
// launched-lineage predicate — a launched evaluation participant.)
export function assertSyncEligible(
  run: SyncEligibilityRun,
  workspace: { removedAt: Date | null },
  admission: SyncAdmission = "review",
): void {
  if (admission === "review" && run.status !== "Review") {
    throw new MaisterError(
      "PRECONDITION",
      `run must be Review to sync (is ${run.status})`,
    );
  }
  if (admission === "workbench" && !WORKBENCH_UPDATE_STATUSES.has(run.status)) {
    throw new MaisterError(
      "PRECONDITION",
      `run cannot be updated while ${run.status}`,
      { details: { reason: "unsupported_status" } },
    );
  }
  const shapeRefusal = syncShapeRefusal(run);

  if (shapeRefusal !== null) {
    throw new MaisterError("PRECONDITION", shapeRefusal);
  }
  if (workspace.removedAt !== null) {
    throw new MaisterError(
      "PRECONDITION",
      "the run workspace was removed — nothing to sync",
    );
  }
}

// Decision-10 post-apply gate (reusable by the Task 10 resolver + Task 13). A
// synced HEAD is promotable only when nothing is mid-flight, the tree is clean,
// there are no leftover conflict markers, and the target is an ancestor of HEAD.
// `branch` is REQUIRED, deliberately. It was optional once, and the recovery
// call site simply omitted it — silently losing the detached-HEAD guard on the
// exact path (crash recovery) where a detached HEAD is most likely. A required
// parameter makes the compiler enforce that sweep: a new caller cannot forget it.
export async function verifySyncGate(
  worktree: string,
  targetSha: string,
  branch: string,
  // ADR-181 D9: an update onto the run's OWN publication that had nothing
  // local to replay legitimately lands exactly on it (see the last check).
  opts: { allowIdentical?: boolean } = {},
): Promise<{ ok: true } | { ok: false; reason: string }> {
  if (await syncOperationInProgress(worktree)) {
    return { ok: false, reason: "a rebase or merge is still in progress" };
  }
  if ((await statusPorcelain({ worktreePath: worktree })).trim() !== "") {
    return { ok: false, reason: "the worktree is not clean" };
  }
  // The gate measures HEAD, but the push pushes `refs/heads/<branch>`. A resolver
  // that ends a conflicted rebase with `git rebase --quit` leaves HEAD DETACHED on
  // its resolution while the branch ref still sits at the old tip — every other
  // check would then pass against a commit the push does not carry.
  const head = await currentBranchName(worktree);

  if (head !== branch) {
    return {
      ok: false,
      reason: `HEAD is not on ${branch} (detached or switched) — the push would not carry the verified commit`,
    };
  }
  // Markers are checked over the COMMITTED range: the tree is provably clean by
  // now, so a working-tree check could never see a marker the resolver COMMITTED.
  if (await hasConflictMarkers(worktree, targetSha)) {
    return { ok: false, reason: "leftover conflict markers remain" };
  }
  // aheadBehindCounts(base=target, ref=HEAD).behind === 0 ⇔ target ⊆ HEAD ⇔ the
  // target is an ancestor of the synced HEAD.
  const { ahead, behind } = await aheadBehindCounts(
    worktree,
    targetSha,
    "HEAD",
  );

  if (behind !== 0) {
    return {
      ok: false,
      reason: "the target is not an ancestor of the synced HEAD",
    };
  }
  // The run's OWN work must survive the sync. `git rebase --skip` (which git's own
  // conflict hint suggests) drops the conflicting commit; skipping every commit
  // leaves the branch identical to the target and passes every check above, so the
  // force-push would erase the user's committed work from the branch and its PR.
  // The one exception is the run's own publication: when the branch carried no
  // commit of its own past it, landing on it IS the update.
  if (
    !opts.allowIdentical &&
    (ahead === 0 ||
      (
        await diffNameStatus({
          worktreePath: worktree,
          baseRef: targetSha,
          branch,
        })
      ).length === 0)
  ) {
    return {
      ok: false,
      reason:
        "the sync left the branch identical to the target — the run's own commits would be erased",
    };
  }

  return { ok: true };
}

// Explicit-SHA force-with-lease push. A lease rejection (the remote moved off
// `remoteShaBefore`) resolves structurally — the caller maps it to a typed
// CONFLICT and keeps the local rebase. Reusable by the Task 10 resolver finalize.
// ADR-181 D7: `target` is where the branch is published (default `origin` +
// the internal name), so the lease and the push name the SAME remote ref.
export async function pushWithLease(
  worktree: string,
  branch: string,
  remoteShaBefore: string | null,
  target?: { remote: string; remoteBranch: string },
): Promise<{ pushed: true } | { pushed: false; leaseFailed: true }> {
  return forceWithLeasePush({
    worktreePath: worktree,
    branch,
    expectedSha: remoteShaBefore,
    ...(target
      ? { remote: target.remote, remoteBranch: target.remoteBranch }
      : {}),
  });
}

/** A sync can rewrite history, but never adopt a new repository or a newer remote lease. */
export async function pushSyncPublication(args: {
  db: Db;
  claim: Pick<Claim, "workspaceId" | "lifecycleAttemptId">;
  runId: string;
  worktree: string;
  branch: string;
  remoteShaBefore: string | null;
  target: PublishedTarget;
  head: string;
  onCorrectionPushed?: () => void;
}): Promise<{ pushed: true; source?: PublishedTarget["source"] } | { pushed: false; leaseFailed: true }> {
  const { db, runId, worktree, branch, remoteShaBefore, target, head } = args;
  const authorize = async () => assertNativeProjectPublication(() => db, await loadRun(db, runId));

  if (!target.source) {
    await authorize();
    return pushWithLease(worktree, branch, remoteShaBefore, target);
  }
  if (remoteShaBefore !== target.source.head)
    throw new MaisterError("CONFLICT", "The published correction head changed", {
      details: { reason: "prior_head_changed" },
    });
  const source = await updateCorrectionPublication({
    database: db, workspaceId: args.claim.workspaceId,
    fence: { kind: "lifecycle", attemptId: args.claim.lifecycleAttemptId },
    projectRepoPath: worktree, remote: target.remote, branch: target.remoteBranch,
    localBranch: branch, head, prior: target.source, confirmedHead: remoteShaBefore,
    authorize,
    push: async (input) => {
      await pushBranch(input);
      args.onCorrectionPushed?.();
    },
  });

  return { pushed: true, source };
}

// The SHA an update applies onto, as the last fetch left it.
async function syncRefHead(
  repo: string,
  syncRef: SyncRef,
): Promise<string | null> {
  return syncRef.kind === "branch"
    ? localBranchHead({ projectRepoPath: repo, branch: syncRef.branch })
    : remoteTrackingBranchHead({
        projectRepoPath: repo,
        remote: syncRef.remote,
        branch: syncRef.branch,
      });
}

// ADR-181 D9: the web panel's admission IS the git policy's `update` — the same
// predicate that enabled the button, over the ONE fact loader.
async function requireUpdateAllowed(
  db: Db,
  run: any,
  workspace: any,
  actor: SyncActor,
): Promise<void> {
  const facts = await loadWorkbenchGitFacts({
    db,
    run: {
      id: run.id,
      runKind: run.runKind,
      status: run.status,
      workspaceMode: run.workspaceMode ?? null,
      agentWorkspace: run.agentWorkspace ?? null,
      rootRunId: run.rootRunId ?? null,
      parentRunId: run.parentRunId ?? null,
    },
    workspace,
  });
  const action = deriveWorkbenchGitActions({
    ...facts.policy,
    viewerUserId: actor.type === "user" ? actor.id : null,
  }).find((candidate) => candidate.id === "update");

  if (action?.enabled) return;

  throw gitActionRefusal(
    run.id,
    "update",
    action?.disabledReason ?? "unsupported-status",
  );
}

async function loadRun(db: Db, runId: string): Promise<any> {
  const rows = await db.select().from(runs).where(eq(runs.id, runId));

  if (!rows[0]) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }

  assertCodeDeliveryAllowed(rows[0], "sync-target");

  return rows[0];
}

async function loadWorkspace(db: Db, runId: string): Promise<any> {
  const rows = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId));

  if (!rows[0]) {
    throw new MaisterError("PRECONDITION", `workspace not found: ${runId}`);
  }

  return rows[0];
}

// The run under ITS OWN row lock, for the claim tx's re-validation. `loadRun`'s
// lock-free read is fine for the early refusals (fail fast, cheap), but the claim
// must decide on a row nobody can flip underneath it.
async function loadRunForUpdate(tx: Db, runId: string): Promise<any> {
  const rows = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");

  if (rows.length === 0) {
    throw new MaisterError("PRECONDITION", `run not found: ${runId}`);
  }

  assertCodeDeliveryAllowed(rows[0], "sync-target");

  return rows[0];
}

async function loadWorkspaceForUpdate(tx: Db, runId: string): Promise<any> {
  const rows = await tx
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId))
    .for("update");

  if (!rows[0]) {
    throw new MaisterError("PRECONDITION", `workspace not found: ${runId}`);
  }

  return rows[0];
}

async function loadProject(db: Db, projectId: string | null): Promise<any> {
  if (!projectId) return null;
  const rows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));

  return rows[0] ?? null;
}

// Advance this attempt's phase, but ONLY while it is still non-terminal, reporting
// whether we won it.
//
// The CAS *is* the cancellation signal, which is why it lives at this choke point
// rather than in one caller: `releaseSyncClaimOnTerminal` already stamps `failed` on
// every non-terminal attempt of a run that goes terminal, so a lost CAS means
// exactly "the run was abandoned/stopped under us". While this write was
// unconditional the driver resurrected that ledger (`failed → rebasing → … →
// succeeded`) and — far worse — carried on to `git rebase` and `git push
// --force-with-lease` for a run the user had already abandoned.
//
// The guard is the terminal SET, not an exact expected phase, because this driver
// OWNS the attempt: nobody else advances it, so the only thing it ever needs to
// detect is that someone else ENDED it.
async function setAttemptPhase(
  db: Db,
  attemptId: string,
  phase: RunSyncPhase,
  extra: Record<string, unknown> = {},
): Promise<boolean> {
  const rows = await db
    .update(runSyncAttempts)
    .set({ phase, updatedAt: new Date(), ...extra })
    .where(
      and(
        eq(runSyncAttempts.id, attemptId),
        notInArray(
          runSyncAttempts.phase,
          RUN_SYNC_TERMINAL_PHASES as unknown as string[],
        ),
      ),
    )
    .returning({ id: runSyncAttempts.id });

  return rows.length > 0;
}

// The driver's own phase write: losing it cancels every git side effect below.
// Throwing unwinds to `syncRunTarget`'s outer catch, whose `abortSyncOperation` +
// `terminalizeSafetyNet` are already idempotent against an attempt someone else
// terminalized — so no restore is needed here. The worktree of a terminalized run is
// inert (nothing reads it, and it is GC'd), and the only irreversible act — the push
// — is what this guard exists to prevent.
//
// The residual window is the gap between this CAS and the git call after it (~1ms).
// Closing it entirely would mean holding a DB transaction open across git and
// network I/O, which the claim deliberately refuses to do; `--force-with-lease`
// bounds what a push landing in that window can do to the remote.
async function advancePhaseOrCancel(
  db: Db,
  claim: Claim,
  runId: string,
  phase: RunSyncPhase,
  extra: Record<string, unknown> = {},
): Promise<void> {
  if (await setAttemptPhase(db, claim.attemptId, phase, extra)) return;

  throw new MaisterError(
    "CONFLICT",
    `run ${runId} was terminalized while its branch sync was in flight — cancelled before ${phase}`,
  );
}

// Free the shared lifecycle slot this attempt holds. Fenced on the slot's OWN
// attempt id, so it is idempotent (a second call after the slot is freed matches
// no row) and can only ever release the claim it took. The previous
// `lifecycle_operation_name='sync'` guard was not a fence: once recovery has
// released a stranded claim and a NEW sync has taken the slot, the zombie
// driver's release still matched `name='sync'` and freed the new sync's claim
// out from under it, dropping the promotion fence mid-rebase.
async function releaseSyncClaim(db: Db, claim: Claim): Promise<void> {
  await db
    .update(workspaces)
    .set({
      ...RELEASED_LIFECYCLE_CLAIM,
    })
    .where(
      and(
        eq(workspaces.id, claim.workspaceId),
        eq(workspaces.lifecycleOperationAttemptId, claim.lifecycleAttemptId),
      ),
    );
}

// The in-process driver's liveness, acquired as ONE handle because the registry
// membership and the claim lease share exactly one lifetime and exactly one
// owner. Returns the sole release; call it once, from whoever owns the driver at
// that moment (see the ownership handoff in `syncRunTarget`).
//
// The heartbeat exists because the lifecycle claim is a LEASE:
// `canReclaimLifecycle` (workbench-lifecycle/service.ts) treats any `claiming`
// slot whose `claimed_at` is older than `promotionClaimTimeoutSeconds()`
// (default 300s) as crashed, and steals it. A sync legitimately outlives that
// window by a wide margin — a mechanical rebase can be slow, and a resolver's
// `agent_running_since` is RE-STAMPED on every HITL resume, so one waiting on a
// human holds the slot for hours. A steal overwrites
// `lifecycle_operation_name='sync'`, which is the exact predicate promote's
// reverse fence keys on, so promotion would then `git merge` a branch mid-rebase.
// Beating `claimed_at` makes the column mean "last known alive" — which is what
// the reclaim window already assumes it means — so a live sync is never stolen
// and a dead one still self-heals after the window. This is a lease renewal, not
// polling for a state transition.
export function acquireSyncDriver(
  db: Db,
  runId: string,
  claim: Claim,
): () => void {
  registerSyncDriver(runId);

  const timer: NodeJS.Timeout = setInterval(() => {
    void db
      .update(workspaces)
      .set({
        lifecycleOperationClaimedAt: new Date(),
        lifecycleOperationLeaseExpiresAt: new Date(
          Date.now() + promotionClaimTimeoutSeconds() * 1_000,
        ),
      })
      .where(
        and(
          eq(workspaces.id, claim.workspaceId),
          eq(workspaces.lifecycleOperationAttemptId, claim.lifecycleAttemptId),
        ),
      )
      .catch((err: unknown) => {
        log.warn(
          {
            runId,
            attemptId: claim.attemptId,
            err: err instanceof Error ? err.message : String(err),
          },
          "sync lifecycle-claim heartbeat failed — the claim may be reclaimed as stale",
        );
      });
  }, claimHeartbeatMs());

  timer.unref?.();

  return () => {
    clearInterval(timer);
    unregisterSyncDriver(runId);
  };
}

// Terminal write for a `noop`/`synced` attempt: record the phase (+ pushed /
// head_sha_after), reset `runs.review_entered_at` ONLY when HEAD moved
// (decision 13 — restart the auto-promotion grace window), then release the claim.
async function settleAttempt(
  db: Db,
  claim: Claim,
  args: {
    runId: string;
    headMoved: boolean;
    phase?: "succeeded" | "already_in_target";
    headShaBefore?: string;
    targetSha?: string;
    headShaAfter?: string;
    pushed?: boolean;
    // ADR-181 D4: where the push landed, recorded in the SAME transaction as
    // the settle — a push under a public name is never left unrecorded.
    pushedTo?: PublishedTarget;
    now: () => Date;
    // The resolver path additionally owns the run's status: it flipped Review→Running
    // to work, so its success must hand the run back. Kept as a flag on the ONE
    // terminal-success writer rather than a second open-coded sequence — the
    // divergent copy is exactly what drifted out of this transaction.
    flipRunningToReview?: boolean;
  },
): Promise<void> {
  // ONE transaction — the terminal phase and the claim release may never
  // half-apply. Every recovery arm FILTERS OUT terminal phases, so a crash
  // between the two writes leaves a claim that no sweep can ever see. Promote's
  // reverse fence and `canReclaimLifecycle` both break such a claim once it goes
  // stale, but sync's OWN forward fence keys on the slot alone, so a strand still
  // refuses every future sync on the workspace until an unrelated lifecycle op
  // steals it.
  await db.transaction(async (tx: Db) => {
    const won = await setAttemptPhase(
      tx,
      claim.attemptId,
      args.phase ?? "succeeded",
      {
        ...(args.headShaBefore ? { headShaBefore: args.headShaBefore } : {}),
        ...(args.targetSha ? { targetSha: args.targetSha } : {}),
        ...(args.headShaAfter !== undefined
          ? { headShaAfter: args.headShaAfter }
          : {}),
        ...(args.pushed !== undefined ? { pushed: args.pushed } : {}),
      },
    );

    // Losing means the run went terminal under us. Recording `succeeded` would
    // resurrect a ledger abandon deliberately closed, and stamping
    // `review_entered_at` would restart the auto-promotion grace window on a run
    // that is no longer in Review at all. Throwing rolls the whole tx back.
    if (!won) {
      throw new MaisterError(
        "CONFLICT",
        `run ${args.runId} was terminalized while its branch sync was in flight — refusing to record a sync that was cancelled`,
      );
    }

    // The resolver hands the run back first, so its moved HEAD restarts the
    // grace window like a mechanical sync's. ADR-181 C25: the stamp is the
    // auto-promotion grace window of a `Review` run — an update of any other
    // status (it has none) leaves the column alone.
    if (args.flipRunningToReview) {
      await markSyncReviewFromRunning(args.runId, { db: tx });
    }
    if (args.headMoved) {
      await tx
        .update(runs)
        .set({ reviewEnteredAt: args.now() })
        .where(and(eq(runs.id, args.runId), eq(runs.status, "Review")));
    }
    if (args.pushed === true && args.pushedTo) {
      await recordPublished({
        database: tx,
        workspaceId: claim.workspaceId,
        remote: args.pushedTo.remote,
        branch: args.pushedTo.remoteBranch,
        source: args.pushedTo.source,
        at: args.now(),
        fence: { kind: "lifecycle", attemptId: claim.lifecycleAttemptId },
      });
    }
    await releaseSyncClaim(tx, claim);
  });
}

// Terminal write for an aborted attempt (divergence / clean conflict abort):
// record `aborted`, then release the claim. No run mutation — the status is untouched.
// ONE transaction — see `settleAttempt`: a half-applied terminal strands the claim
// beyond every recovery arm's reach.
async function abortAttempt(
  db: Db,
  claim: Claim,
  extra: Record<string, unknown> = {},
): Promise<void> {
  await db.transaction(async (tx: Db) => {
    // A lost CAS (someone else terminalized this attempt — abandon, or the W5 cap
    // sweep) is fine: their terminal stands and this caller throws its own typed
    // error regardless. The release is deliberately NOT gated on winning it —
    // `releaseSyncClaim` is fenced on our own claim token, so it is idempotent and
    // can only ever free the slot we took; gating it on the phase write is exactly
    // how a claim gets stranded past every recovery arm.
    await setAttemptPhase(tx, claim.attemptId, "aborted", extra);
    await releaseSyncClaim(tx, claim);
  });
}

// Terminal write for a failed attempt (verify-fail / lease-fail): record `failed`
// + error, then release the claim. The local rebase result is left untouched.
// ONE transaction — see `settleAttempt`.
async function failAttempt(
  db: Db,
  claim: Claim,
  errorCode: string,
  errorMessage: string,
): Promise<void> {
  await db.transaction(async (tx: Db) => {
    // Lost CAS → someone else's terminal stands; the release is unconditional for
    // the same reason as in `abortAttempt`.
    await setAttemptPhase(tx, claim.attemptId, "failed", {
      errorCode,
      errorMessage,
    });
    await releaseSyncClaim(tx, claim);
  });
}

// Terminalize this attempt ONLY while it is still non-terminal, reporting whether
// we won it. Unlike `failAttempt`'s unguarded write, losing here is meaningful:
// it says another owner (the W5 duration-cap sweep, or an in-flight finalize)
// already terminalized this attempt, so the caller must not run the side effects
// that follow. The guard is the terminal SET rather than an exact phase because
// the resolver's failure points span `agent_running`/`verifying`/`pushing` and one
// of them is a catch-all — and unlike the sweep, this driver is the attempt's own
// owner, so it only ever needs to detect that someone else ended it.
async function failAttemptIfActive(
  db: Db,
  claim: Claim,
  errorCode: string,
  errorMessage: string,
): Promise<boolean> {
  // ONE transaction — see `settleAttempt`.
  return db.transaction(async (tx: Db) => {
    const won = await setAttemptPhase(tx, claim.attemptId, "failed", {
      errorCode,
      errorMessage,
    });

    // Losing means another owner terminalized AND released (every terminal writer
    // releases unconditionally), so there is no claim left to free here — and the
    // caller must skip the side effects that follow.
    if (!won) return false;

    await releaseSyncClaim(tx, claim);

    return true;
  });
}

// Safety net for an UNHANDLED throw between the claim commit and an explicit
// terminal: mark the attempt failed ONLY if still non-terminal (never overwrite an
// explicit `aborted`/`succeeded`/`failed`) and release the claim (idempotent).
async function terminalizeSafetyNet(
  db: Db,
  claim: Claim,
  err: unknown,
): Promise<void> {
  const message = err instanceof Error ? err.message : String(err);
  const code = isMaisterError(err) ? err.code : "CRASH";

  // ONE transaction — see `settleAttempt`. As the LAST net, a half-apply here is
  // the worst case of all: it is what runs when everything else already failed.
  await db.transaction(async (tx: Db) => {
    // The phase write is a no-op when an explicit terminal (`aborted`/`succeeded`/
    // `failed`) already landed — never overwrite it. The release is unconditional:
    // it is fenced on our own claim token, and this net exists precisely to leave
    // no dangling `claiming` slot.
    await setAttemptPhase(tx, claim.attemptId, "failed", {
      errorCode: code,
      errorMessage: message,
    });
    await releaseSyncClaim(tx, claim);
  });
}

/**
 * The MECHANICAL branch-sync service (ADR-141, Task 9) — and the reusable shared
 * core (`assertSyncEligible` / `verifySyncGate` / `pushWithLease`) Tasks 10/13
 * build on. Rebases (or merges) a run's branch inside its worktree onto its
 * promotion target — or, since ADR-181 D9, onto its base branch or its own
 * publication (`onto`) — fast-forwarding a local branch from origin first, and
 * force-with-lease pushing when the branch is published. A `Review` run is
 * admitted by ADR-141's arm; the web panel's `workbench` admission is the git
 * policy's `update` (every parked status). Concurrency is the
 * keystone: the claim runs in ONE `FOR UPDATE` transaction that mints exactly one
 * `run_sync_attempts` row and takes the shared workspace lifecycle slot, so a
 * double-launch serializes and the loser is refused CONFLICT. The double fence
 * makes sync mutually exclusive with promotion (both directions) and every other
 * lifecycle op.
 */
export async function syncRunTarget(
  input: SyncRunInput,
): Promise<SyncRunOutcome> {
  const db = (input.db ?? getDb()) as Db;
  const now = input.now ?? (() => new Date());
  // The task swallows its own failures, so dropping the promise is safe — this is
  // deliberately fire-and-forget. Not serverless: a systemd host process genuinely
  // outlives the response.
  const scheduleBackground =
    input.schedule ??
    ((task: () => Promise<void>) => {
      queueMicrotask(() => void task());
    });
  const { runId, flowConflictWaitId } = input;
  const flowConflict = flowConflictWaitId
    ? await authorizeFlowConflictHandoff(db, runId, flowConflictWaitId, now())
    : null;

  if (flowConflictWaitId) {
    if (
      !flowConflict ||
      input.actor.type !== "system" ||
      input.actor.id !== null ||
      input.strategy !== "merge" ||
      input.push !== false ||
      input.agent !== true ||
      input.autoFinalize === true ||
      (input.onto && input.onto !== "target")
    )
      throw new MaisterError(
        "PRECONDITION",
        "Flow conflict sync has no current authority",
      );
  }

  // 1. Load + eligibility + dirty-tree refusal (all BEFORE any claim).
  const run = await loadRun(db, runId);
  const workspace = await loadWorkspace(db, runId);
  if (flowConflict) {
    const hostId = workspace.ownershipKind === "host_owned"
      ? workspace.executionHostId
      : (await localHost({ db, transport: input.executionHosts?.transport })).id;

    if (hostId !== flowConflict.original.executionHostId)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "Flow conflict sync host is unavailable",
      );
  }
  // Launched-lineage predicate: a launched evaluation participant in Review must
  // not rebase/force-push mid-study — it would rewrite the tip later evidence
  // captures read.
  const isLaunchedLineage = await isLaunchedLineageRun(db, runId);
  const admission: SyncAdmission = input.admission ?? "review";

  assertSyncEligible(
    {
      status: run.status,
      runKind: run.runKind,
      parentRunId: run.parentRunId ?? null,
      workspaceMode: run.workspaceMode ?? null,
      isLaunchedLineage,
    },
    workspace,
    admission,
  );

  if (workspace.ownershipKind === "host_owned") {
    const project = await loadProject(db, run.projectId ?? null);
    return syncAddressedWorkspace({
      db,
      operation: input,
      expectedStatus: run.status,
      strategy: input.strategy ?? project?.syncStrategyDefault ?? "rebase",
      target: resolveSyncRef(input.onto ?? "target", runId, {
        ...workspace,
        targetBranch: input.approvedPromotion?.targetBranch ?? workspace.targetBranch,
      }, project),
      mainBranch: project?.mainBranch ?? null,
    });
  }

  if (admission === "workbench") {
    await requireUpdateAllowed(db, run, workspace, input.actor);
  }

  const agent = input.agent ?? run.status === "Review";

  if (agent && run.status !== "Review") {
    throw new MaisterError(
      "PRECONDITION",
      `the AI resolver can only run for a Review run (run ${runId} is ${run.status}) — update mechanically`,
      { details: { reason: "agent_requires_review" } },
    );
  }

  const project = await loadProject(db, run.projectId ?? null);
  const repo = workspace.parentRepoPath as string;
  const worktree = workspace.worktreePath as string;
  const branch = workspace.branch as string;
  const syncRef = resolveSyncRef(
    input.onto ?? "target",
    runId,
    workspace,
    project,
  );
  const strategy: SyncStrategy =
    input.strategy ?? project?.syncStrategyDefault ?? "rebase";

  if ((await statusPorcelain({ worktreePath: worktree })).trim() !== "") {
    throw new MaisterError(
      "PRECONDITION",
      `worktree has uncommitted changes — snapshot-commit (or discard) before syncing run ${runId}`,
      { details: { reason: "dirty_worktree" } },
    );
  }

  // 2. Capture remoteShaBefore BEFORE any fetch — the explicit-SHA lease authority
  //    (so a later all-refs fetch cannot move the lease out from under us). Only a
  //    published branch is ever pushed, so only it needs the network read.
  const published = await isBranchPublished({
    prUrl: (workspace.prUrl as string | null) ?? null,
    publishedBranch: (workspace.publishedBranch as string | null) ?? null,
    repo,
    branch,
  });
  // ADR-181 D7: the lease and the push name the SAME remote ref — the public
  // name when the branch was published under one.
  const pushTarget = publishedTarget({
    branch,
    publishedBranch: workspace.publishedBranch as string | null,
    publishedRemote: workspace.publishedRemote as string | null,
  });

  if (input.push ?? published) {
    assertIndependentPublicationAllowed(workspace.branchDelivery);
    await assertNativeProjectPublication(() => db, run);
    if (run.executionWitness?.predecessorHandoff)
      pushTarget.source = await requireCorrectionSource(
        repo, pushTarget.remote, pushTarget.remoteBranch, workspace.branchDelivery?.publishedSource,
      );
  }
  let remoteShaBefore: string | null = null;
  let remoteShaIndeterminate = false;

  if (published) {
    try {
      remoteShaBefore = await remoteBranchHead({
        projectRepoPath: repo,
        remote: pushTarget.remote,
        branch: pushTarget.remoteBranch,
      });
    } catch {
      // Could not read the remote head — record it; the eventual push refuses.
      remoteShaIndeterminate = true;
    }
  }

  // ADR-181 (C): the push is a force-with-lease, so commits only the
  // publication has would leave the branch. Refused BEFORE anything moves,
  // unless a human confirmed exactly that head. Onto the publication the update
  // brings them in, and without a push nothing leaves.
  if (pushTarget.source && remoteShaBefore !== pushTarget.source.head)
    throw new MaisterError("CONFLICT", "The published correction head changed", {
      details: { reason: "prior_head_changed" },
    });
  if ((input.push ?? published) && published && syncRef.kind === "branch") {
    await assertPushKeepsPublication({
      runId,
      repo,
      localBranch: branch,
      remote: pushTarget.remote,
      remoteBranch: pushTarget.remoteBranch,
      remoteHead: remoteShaBefore,
      keptRefs: [syncRef.ref, `refs/remotes/origin/${syncRef.branch}`],
      fetchRemotes: [pushTarget.remote, "origin"],
      confirmedHead:
        admission === "workbench" ? (input.expectedRemoteHead ?? null) : null,
    });
  }

  // 3. THE CLAIM (one FOR UPDATE tx): double fence + attempt allocation + slot.
  const claim: Claim = await db.transaction(async (tx: Db) => {
    const ws = await loadWorkspaceForUpdate(tx, runId);

    if (pushTarget.source && (
      ws.publishedRemote !== pushTarget.remote || ws.publishedBranch !== pushTarget.remoteBranch ||
      ws.branchDelivery?.publishedSource?.repositoryDigest !== pushTarget.source.repositoryDigest ||
      ws.branchDelivery?.publishedSource?.head !== pushTarget.source.head
    ))
      throw new MaisterError("CONFLICT", "The correction publication changed before sync", {
        details: { reason: "review_source_changed" },
      });
    // The run is re-read UNDER ITS OWN LOCK and re-validated here. The gate above
    // ran on a lock-free select, and a git exec plus a network ls-remote have
    // executed since — a window wide enough for the user to hit Abandon. `runs` is
    // a different row from `workspaces`, and `markAbandoned` CASes it without ever
    // taking the workspace lock, so the two are otherwise free to interleave: the
    // claim would mint an attempt for an already-terminal run and the driver would
    // rebase and force-push it.
    //
    // Locking `runs` also serializes the reverse order — an abandon arriving while
    // this tx is open now waits for it, and then terminalizes the attempt this tx
    // created, which the driver's phase CAS detects.
    //
    // This lock is what `releaseSyncClaimOnTerminal`'s `name='sync'` fence rests
    // on: the sync holding a slot was admitted for the run's status as of THIS
    // lock (ADR-181 C25: any parked status, not only `Review`), so the
    // terminalization that later takes the same row lock cancels exactly it.
    const lockedRun = await loadRunForUpdate(tx, runId);
    const conflictAuthorization = flowConflictWaitId
      ? await authorizeFlowConflictHandoff(tx, runId, flowConflictWaitId, now())
      : null;

    if (
      flowConflictWaitId &&
      (!conflictAuthorization ||
        lockedRun.executionAssignmentId !== conflictAuthorization.original.id ||
        remoteShaBefore !== conflictAuthorization.publication.sourceHead ||
        syncRef.kind !== "branch" ||
        `refs/heads/${syncRef.branch}` !==
          conflictAuthorization.publication.baseRef)
    )
      throw new MaisterError(
        "PRECONDITION",
        "Flow conflict sync candidate changed",
      );

    assertSyncEligible(
      {
        status: lockedRun.status,
        runKind: lockedRun.runKind,
        parentRunId: lockedRun.parentRunId ?? null,
        workspaceMode: lockedRun.workspaceMode ?? null,
        isLaunchedLineage,
      },
      ws,
      admission,
    );
    // ADR-181 D2: the policy admitted a `HumanWorking` update for the claim's
    // owner — the locked status alone cannot tell that it changed hands since.
    if (admission === "workbench" && lockedRun.status === "HumanWorking") {
      await requireReworkClaimOwner(
        runId,
        input.actor.type === "user" ? input.actor.id : null,
        tx,
      );
    }

    // (a) promotion↔sync fence — a promotion in progress or already done blocks a
    // sync. `reopened` is neither, so a reopened run passes through.
    if (ws.promotionState === "claiming" || ws.promotionState === "done") {
      throw new MaisterError(
        "CONFLICT",
        `a promotion is ${ws.promotionState} for run ${runId} — cannot sync`,
      );
    }
    // (b) a competing active lifecycle claim (archive/drop/…/another sync). The
    // staleness carve-out mirrors promote's reverse fence and `canReclaimLifecycle`
    // (one shared predicate, so the three can never disagree). Without it this was
    // the only fence on the slot with no exit: a claim stranded by a crash between a
    // terminal-phase write and its release refused EVERY future sync on this
    // workspace forever, self-healing only if some unrelated lifecycle op happened
    // to steal the slot first.
    if (
      ws.lifecycleOperationState === "claiming" &&
      !lifecycleClaimIsStale(ws)
    ) {
      throw new MaisterError(
        "CONFLICT",
        `a lifecycle operation is already in progress for run ${runId}`,
      );
    }

    // (c) attempt = max(attempt)+1 for this run.
    const attemptRows = await tx
      .select({
        maxAttempt: sql<number>`coalesce(max(${runSyncAttempts.attempt}), 0)`,
      })
      .from(runSyncAttempts)
      .where(eq(runSyncAttempts.runId, runId));
    const attempt = Number(attemptRows[0].maxAttempt) + 1;
    const attemptId = flowConflictWaitId
      ? flowConflictSyncAttemptId(flowConflictWaitId)
      : randomUUID();

    if (flowConflictWaitId) {
      const [existing] = await tx
        .select({ id: runSyncAttempts.id })
        .from(runSyncAttempts)
        .where(eq(runSyncAttempts.id, attemptId));

      if (existing)
        throw new MaisterError(
          "CONFLICT",
          "Flow conflict sync was already claimed",
          {
            details: { reason: "flow_sync_already_claimed" },
          },
        );
    }

    // (d) the attempt row, phase 'starting'.
    await tx.insert(runSyncAttempts).values({
      id: attemptId,
      runId,
      workspaceId: ws.id,
      attempt,
      strategy,
      mode: "mechanical",
      phase: "starting",
      targetRef: syncRef.label,
      remoteShaBefore,
      runnerId: input.runnerId ?? null,
      autoFinalize: input.autoFinalize ?? false,
      actorType: input.actor.type,
      actorId: input.actor.id,
    });

    if (conflictAuthorization)
      await recordFlowConflictClaim(tx, conflictAuthorization, attemptId);

    // (e) take the shared workspace lifecycle slot as `sync`. The attempt id is
    // the slot's fence token — kept, not thrown away: the release and the lease
    // heartbeat both predicate on it so neither can touch a slot we no longer own.
    const lifecycleAttemptId = randomUUID();
    const lifecycleClaimedAt = now();
    const lifecycleLeaseExpiresAt = new Date(
      lifecycleClaimedAt.getTime() + promotionClaimTimeoutSeconds() * 1_000,
    );

    await tx
      .update(workspaces)
      .set({
        lifecycleOperationState: "claiming",
        lifecycleOperationClaimedAt: lifecycleClaimedAt,
        lifecycleOperationLeaseExpiresAt: lifecycleLeaseExpiresAt,
        lifecycleOperationAttemptId: lifecycleAttemptId,
        lifecycleOperationName: "sync",
        lifecycleOperationExpectedRunStatus: run.status,
      })
      .where(eq(workspaces.id, ws.id));

    log.debug({ runId, attemptId, attempt, strategy }, "sync claim minted");

    return { attemptId, attempt, workspaceId: ws.id, lifecycleAttemptId };
  });

  // ADR-141: THIS call is the in-process sync driver — for the
  // mechanical rebase AND, transitively, the agent resolver it awaits below.
  // Acquisition MUST live here, not in the resolver: the recovery sweeps treat a
  // non-terminal attempt with no registered driver as a post-restart ORPHAN and
  // abort it (restore + release claim). Registering only around the resolver left
  // every live MECHANICAL sync looking orphaned, so a sweep tick landing mid-rebase
  // would `git rebase --abort` under it and release the claim while it ran.
  // The registry is a plain Set (not refcounted) — acquire in exactly ONE place.
  const releaseDriver = acquireSyncDriver(db, runId, claim);
  // Set at the resolver cut ONLY: from there the background task owns the driver
  // and is the sole releaser. Exactly one of the two paths releases it.
  let handedOffDriver = false;

  try {
    // 4. Fetch what the branch is updated onto. A local branch (target, base) is
    //    fast-forwarded from `origin/<branch>` — skipped for a purely local repo
    //    (no origin); the publication is read from its own remote's tracking ref.
    if (syncRef.kind === "branch") {
      const hasOrigin =
        (await getRemoteUrl({ projectRepoPath: repo, name: "origin" })) !==
        null;

      if (hasOrigin) {
        await fetchRemote({ projectRepoPath: repo, name: "origin" });
        const targetRemoteSha = await remoteTrackingBranchHead({
          projectRepoPath: repo,
          remote: "origin",
          branch: syncRef.branch,
        });

        if (targetRemoteSha) {
          const localTargetHead = await localBranchHead({
            projectRepoPath: repo,
            branch: syncRef.branch,
          });

          try {
            await ffUpdateLocalBranch(repo, syncRef.branch, targetRemoteSha);
          } catch (err) {
            if (isMaisterError(err) && err.code === "PRECONDITION") {
              await abortAttempt(db, claim);
              throw new MaisterError(
                "PRECONDITION",
                `local target '${syncRef.branch}' diverged from origin — local ${localTargetHead} is not fast-forwardable to ${targetRemoteSha}; reconcile the target branch first`,
              );
            }
            throw err;
          }
        }
      }
    } else {
      await fetchRemote({ projectRepoPath: repo, name: syncRef.remote });

      if ((await syncRefHead(repo, syncRef)) === null) {
        await abortAttempt(db, claim);
        throw new MaisterError(
          "PRECONDITION",
          `the published branch ${syncRef.label} no longer exists on its remote`,
          { details: { reason: "not_published" } },
        );
      }
    }

    // 5. behind===0 → no-op (the run's status is untouched, no push).
    // `ahead` is the run's own work past the ref, before anything is replayed.
    const { ahead: aheadBefore, behind } = await aheadBehindCounts(
      repo,
      syncRef.ref,
      branch,
    );

    const [headShaBefore, targetSha] = await Promise.all([
      headCommit({ worktreePath: worktree }),
      syncRefHead(repo, syncRef),
    ]);

    if (!targetSha)
      throw new MaisterError(
        "PRECONDITION",
        `Sync target ${syncRef.label} disappeared`,
      );

    if (
      !flowConflict &&
      (behind > 0 || published) &&
      (input.onto ?? "target") === "target"
    ) {
      const delivery = await inspectDeliveryBase({
        worktreePath: worktree,
        head: headShaBefore,
        target: targetSha,
      });

      if (delivery.alreadyInTarget) {
        await settleAttempt(db, claim, {
          runId,
          headMoved: false,
          phase: "already_in_target",
          headShaBefore,
          headShaAfter: headShaBefore,
          targetSha,
          now,
        });
        log.info(
          { runId, attemptId: claim.attemptId, headShaBefore, targetSha },
          "sync skipped: changes already in target",
        );

        return {
          attemptId: claim.attemptId,
          outcome: "already_in_target",
          behind,
          pushed: false,
          conflictedFiles: [],
        };
      }
    }

    if (behind === 0) {
      await settleAttempt(db, claim, {
        runId,
        headMoved: false,
        headShaBefore,
        headShaAfter: headShaBefore,
        targetSha,
        now,
      });
      log.info(
        { runId, attemptId: claim.attemptId },
        "sync no-op — already up to date",
      );

      return {
        attemptId: claim.attemptId,
        outcome: "noop",
        behind: 0,
        pushed: false,
        conflictedFiles: [],
      };
    }

    // 6. Apply.
    if (flowConflict && headShaBefore !== flowConflict.publication.sourceHead) {
      await abortAttempt(db, claim);
      throw new MaisterError(
        "CONFLICT",
        "Flow conflict sync candidate head moved",
      );
    }

    await advancePhaseOrCancel(db, claim, runId, "rebasing", {
      headShaBefore,
      targetSha,
    });

    const applied =
      strategy === "merge"
        ? await mergeFromRef(worktree, targetSha)
        : await rebaseOntoRef(worktree, targetSha);

    // 8. Conflict. The AI resolver launches by DEFAULT in `Review` against the
    //    LEFT-in-place conflicted rebase (contract default agent-on); otherwise
    //    the update aborts, restores the pre-operation HEAD and returns
    //    `conflict` with the paths it stopped on.
    if (!applied.ok) {
      if (agent) {
        const resolverArgs: SyncResolverArgs = {
          db,
          now,
          claim,
          runId,
          runKind: run.runKind as string,
          taskId: (run.taskId as string | null) ?? null,
          project,
          worktree,
          repo,
          branch,
          targetBranch: syncRef.ref,
          strategy,
          behind,
          conflictedFiles: applied.conflictedFiles,
          headShaBefore,
          published,
          pushTarget,
          remoteShaBefore,
          remoteShaIndeterminate,
          push: input.push,
          runnerId: input.runnerId,
          autoFinalize: input.autoFinalize ?? false,
          flowConflictWaitId,
          actor: input.actor,
          executionHosts: input.executionHosts ?? createExecutionHosts({ db }),
        };
        // Everything that can still be refused — the cap gate, runner
        // resolution, the promotion fence, the Review→Running CAS — runs HERE, on
        // the request's stack, so those keep surfacing as typed HTTP errors
        // (CONFLICT / EXECUTOR_UNAVAILABLE / PRECONDITION) instead of vanishing
        // into a background task. A throw unwinds to the outer catch exactly as
        // before, having already aborted the rebase and marked the attempt.
        const prepared = await prepareSyncResolver(resolverArgs);

        // The cut. Past the CAS the run IS `Running` and the attempt IS
        // `agent_running`, so `agent_launched` is honest and the 202 contract
        // ("the run is now Running") is literally true. The resolver turn itself
        // can take 30 minutes of active time — plus arbitrarily long HITL pauses —
        // which no HTTP request may hold open.
        //
        // OWNERSHIP HANDOFF. `return await` above was the ONLY thing keeping the
        // `finally` below from firing while the resolver ran. Returning without
        // this flag deregisters the driver at RESPONSE time, and reconcile's
        // classifier consults the registry FIRST: no driver + no live session
        // (a resolver's run_sessions row is written with acp_session_id null)
        // classifies a LIVE resolver as `sync-orphaned-idle` and hard-resets the
        // worktree under the running agent. That regression already shipped once;
        // see the classifier comment in reconcile.ts. The driver — registry
        // membership AND the claim lease — belongs to the background task from
        // here: released in its `finally`, never here, never in both.
        handedOffDriver = true;
        scheduleBackground(async () => {
          try {
            await driveSyncResolver(resolverArgs, prepared);
          } catch (err) {
            // ADR-166 E-EH-11: a fenced resolver already yielded — the attempt,
            // the claim and the worktree are the newer generation's to settle;
            // the safety net below would clobber them.
            if (isFencedError(err) || err instanceof SessionCreatePending)
              return;
            // Nothing is listening any more: a backgrounded failure is not an
            // HTTP error but a durable state change (the attempt ledger +
            // `runs.status`) that the UI observes over SSE.
            log.error(
              {
                runId,
                attemptId: claim.attemptId,
                err: err instanceof Error ? err.message : String(err),
              },
              "backgrounded sync resolver failed",
            );
            // The safety net the outer catch used to provide for this path: an
            // UNHANDLED throw must not leave a dangling `claiming` slot or a
            // non-terminal attempt. Both writes are idempotent no-ops when the
            // resolver's own handled paths already terminalized.
            await abortSyncOperation(worktree).catch(() => undefined);
            await terminalizeSafetyNet(db, claim, err).catch(() => undefined);
          } finally {
            releaseDriver();
          }
        });

        return {
          attemptId: claim.attemptId,
          outcome: "agent_launched",
          behind,
          pushed: false,
          conflictedFiles: [],
        };
      }

      // C3: `--abort` alone leaves whatever a partly applied operation moved;
      // the reset returns the branch to its exact pre-operation commit.
      await restoreWorktreeToCommit(worktree, headShaBefore);
      await abortAttempt(db, claim, {
        conflictedFiles: applied.conflictedFiles,
      });
      log.info(
        {
          runId,
          attemptId: claim.attemptId,
          conflicted: applied.conflictedFiles.length,
        },
        "sync conflict — aborted and restored (mechanical)",
      );

      return {
        attemptId: claim.attemptId,
        outcome: "conflict",
        behind,
        pushed: false,
        conflictedFiles: applied.conflictedFiles,
      };
    }

    // 7. Clean apply → verify gate → decide push → succeed.
    await advancePhaseOrCancel(db, claim, runId, "verifying");
    const gate = await verifySyncGate(worktree, targetSha, branch, {
      allowIdentical: syncRef.kind === "published" && aheadBefore === 0,
    });

    if (!gate.ok) {
      // Defensively unreachable after a clean rebase (clean tree, no markers,
      // target is an ancestor). abortSyncOperation is a no-op here; the run's
      // status is untouched.
      await abortSyncOperation(worktree);
      await failAttempt(
        db,
        claim,
        "PRECONDITION",
        `verify gate failed: ${gate.reason}`,
      );
      throw new MaisterError(
        "PRECONDITION",
        `sync verification failed: ${gate.reason}`,
      );
    }

    const headShaAfter = await headCommit({ worktreePath: worktree });
    const headMoved = headShaAfter !== headShaBefore;
    const shouldPush = input.push ?? published;
    let pushed = false;

    if (shouldPush) {
      if (remoteShaIndeterminate) {
        await failAttempt(
          db,
          claim,
          "CONFLICT",
          `could not determine origin/${branch} before fetch — push refused (local rebase kept)`,
        );
        throw new MaisterError(
          "CONFLICT",
          `could not determine the remote head of ${branch} — push refused; the local rebase is kept, retry the sync`,
        );
      }

      // The LAST cancellation checkpoint before the only irreversible act in the
      // whole sync.
      await advancePhaseOrCancel(db, claim, runId, "pushing", { headShaAfter });
      const push = await pushSyncPublication({
        db, claim, runId, worktree, branch, remoteShaBefore, target: pushTarget, head: headShaAfter,
      });

      if (!push.pushed) {
        await failAttempt(
          db,
          claim,
          "CONFLICT",
          `force-with-lease rejected — ${branch} moved on origin (expected ${remoteShaBefore}); local rebase kept`,
        );
        throw new MaisterError(
          "CONFLICT",
          `force-with-lease push rejected — ${branch} moved on origin; the local rebase result is kept, retry the sync`,
        );
      }
      pushTarget.source = push.source;
      pushed = true;
    }

    await settleAttempt(db, claim, {
      runId,
      headMoved,
      headShaAfter,
      pushed,
      pushedTo: pushTarget,
      now,
    });
    log.info(
      { runId, attemptId: claim.attemptId, behind, pushed, headMoved },
      "sync synced",
    );

    return {
      attemptId: claim.attemptId,
      outcome: "synced",
      behind,
      pushed,
      conflictedFiles: [],
    };
  } catch (err) {
    // Safety net: the explicit terminal sites above already released + terminalized
    // (idempotent no-ops here); this only fires for an UNHANDLED throw so no path
    // leaves a dangling `claiming` slot or a non-terminal attempt. Unreachable once
    // the driver is handed off — that path returns rather than throwing, and the
    // background task carries its own copy of this net.
    await abortSyncOperation(worktree).catch(() => undefined);
    await terminalizeSafetyNet(db, claim, err);
    throw err;
  } finally {
    // The driver is off the stack: any non-terminal attempt left behind IS now a
    // real orphan, and the sweeps must be free to abort it. UNLESS the resolver
    // was backgrounded — it is still running, still owns the driver, and releasing
    // here would advertise a live resolver as an orphan.
    if (!handedOffDriver) releaseDriver();
  }
}

async function loadTask(
  db: Db,
  taskId: string,
): Promise<{ title: string | null; prompt: string | null } | null> {
  const rows = await db
    .select({ title: tasks.title, prompt: tasks.prompt })
    .from(tasks)
    .where(eq(tasks.id, taskId));

  return rows[0]
    ? { title: rows[0].title ?? null, prompt: rows[0].prompt ?? null }
    : null;
}

async function platformDefaultRunnerId(db: Db): Promise<string | null> {
  const rows = await db
    .select({ defaultRunnerId: platformRuntimeSettings.defaultRunnerId })
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));

  return rows[0]?.defaultRunnerId ?? null;
}

// The resolver failure restore (crash / non-`end_turn` / verify-fail / lease-fail
// / push-refused): restore the pre-sync HEAD, mark the attempt `failed` + release
// the claim, CAS the run back to Review, and free the pool slot. The caller has
// already torn the supervisor session down (deferred-release).
async function failResolver(args: {
  db: Db;
  claim: Claim;
  runId: string;
  worktree: string;
  headShaBefore: string;
  pool: SchedulerPool;
  errorCode: string;
  errorMessage: string;
}): Promise<void> {
  // Classified failure only (code + message) — NEVER prompt/output content.
  log.error(
    {
      runId: args.runId,
      attemptId: args.claim.attemptId,
      errorCode: args.errorCode,
      errorMessage: args.errorMessage,
    },
    "sync resolver failed — returning run to Review",
  );

  // CAS BEFORE the restore (claim-before-side-effect) — the rule the recovery
  // twin `sync-recovery.ts#failAgentAttemptToReview` documents. The W5
  // duration-cap sweep races this driver BY DESIGN: it may already have
  // terminalized this attempt, restored the worktree, released the claim and
  // returned the run to Review. Restoring after that point re-runs a git side
  // effect against a worktree this attempt no longer owns.
  const won = await failAttemptIfActive(
    args.db,
    args.claim,
    args.errorCode,
    args.errorMessage,
  );

  if (!won) {
    log.info(
      { runId: args.runId, attemptId: args.claim.attemptId },
      "sync resolver failure skipped — attempt already terminalized by a racer",
    );

    return;
  }

  await restoreWorktreeToCommit(args.worktree, args.headShaBefore).catch(
    (err: unknown) => {
      log.error(
        {
          runId: args.runId,
          err: err instanceof Error ? err.message : String(err),
        },
        "sync resolver restore-to-pre-sync-HEAD failed",
      );
    },
  );
  await markSyncReviewFromRunning(args.runId, { db: args.db });
  await promoteNextPending({ db: args.db, pool: args.pool });
}

type SyncResolverArgs = {
  db: Db;
  now: () => Date;
  claim: Claim;
  runId: string;
  runKind: string;
  taskId: string | null;
  // Only these two are read (sync runner resolution + the session's project
  // slug); typed rather than `any` so a rename cannot silently pass through.
  project: {
    slug: string;
    syncRunnerId: string | null;
    defaultRunnerId: string | null;
  } | null;
  worktree: string;
  repo: string;
  branch: string;
  targetBranch: string;
  strategy: SyncStrategy;
  behind: number;
  conflictedFiles: string[];
  headShaBefore: string;
  published: boolean;
  pushTarget: PublishedTarget;
  remoteShaBefore: string | null;
  remoteShaIndeterminate: boolean;
  push?: boolean;
  runnerId?: string;
  autoFinalize?: boolean;
  flowConflictWaitId?: string;
  actor: SyncActor;
  executionHosts: ExecutionHosts;
};

// What the pre-session phase hands the (backgrounded) session phase.
type PreparedSyncResolver = {
  sessionInput: ResolverSessionInput;
  runnerTier: string;
  prompt: string;
  pool: SchedulerPool;
  // ADR-166: the `sync_resolver` generation the claim tx minted.
  assignmentId: string;
};

/**
 * The AI conflict resolver's PRE-SESSION phase (ADR-141, Task 10). Called from
 * `syncRunTarget`'s conflict branch with `agent:true` and the LEFT-in-place
 * conflicted rebase: cap-gate + runner resolution + promotion fence + the
 * `Review→Running` CAS (one locked tx). It runs on the REQUEST's stack so every
 * refusal here is still a typed HTTP error; everything that can throw runs BEFORE
 * the run is live (or inside the CAS tx), so a pre-session failure is always a
 * clean abort — nothing strands `Running`.
 */
async function prepareSyncResolver(
  args: SyncResolverArgs,
): Promise<PreparedSyncResolver> {
  const {
    db,
    now,
    claim,
    runId,
    worktree,
    targetBranch,
    strategy,
    conflictedFiles,
  } = args;
  const pool = poolForRunKind(args.runKind);
  let sessionInput: ResolverSessionInput;
  let runnerTier: string;
  let prompt: string;
  let assignmentId: string;

  try {
    // (1) Fail-fast cap check (decision 15) — refuse CONFLICT at cap, no queue.
    await assertPoolCapacity(db, pool);

    // (2) Resolve the sync runner: launch override → sync default → project →
    //     platform (flow tiers do not participate).
    if (!args.project) {
      throw new MaisterError(
        "PRECONDITION",
        `run ${runId} has no project — cannot resolve a sync runner`,
      );
    }
    const runners = await loadRunnerCatalog(db);
    const resolution = resolveSyncRunner({
      launchOverrideRunnerId: args.runnerId ?? null,
      project: {
        syncRunnerId: args.project.syncRunnerId ?? null,
        defaultRunnerId: args.project.defaultRunnerId ?? null,
      },
      platform: { defaultRunnerId: await platformDefaultRunnerId(db) },
      runners,
    });

    runnerTier = resolution.runnerResolutionTier;
    const sessionName = `sync-${claim.attempt}`;
    const snapshot = resolution.runnerSnapshot;
    // ADR-166 D3: the resolver is a new driver generation (`sync_resolver`)
    // minted inside the claim tx; the local host resolves BEFORE the CAS so an
    // unavailable host is a typed pre-session refusal.
    const placementHost = await localHost({
      db,
      transport: args.executionHosts.transport,
    });

    // Build the resolver prompt BEFORE the CAS (the only remaining DB read is the
    // task load) so a read failure aborts cleanly instead of stranding Running.
    const task = args.taskId ? await loadTask(db, args.taskId) : null;

    prompt = buildResolverPrompt({
      targetRef: targetBranch,
      strategy,
      conflictedFiles,
      task,
    });

    // (3) One locked FOR-UPDATE tx: definitive cap re-check + promotion fence +
    //     Review→Running CAS + run_sessions row + attempt → `agent_running`.
    assignmentId = await db.transaction(async (tx: Db): Promise<string> => {
      await takeSchedulerLock(tx);

      if (
        (await countLiveRuns(tx, pool)) >=
        (await effectivePoolCap(tx, pool)).cap
      ) {
        throw new MaisterError(
          "CONFLICT",
          `sync resolver refused — ${pool} pool at capacity`,
        );
      }

      const ws = await loadWorkspaceForUpdate(tx, runId);

      if (ws.promotionState === "claiming" || ws.promotionState === "done") {
        throw new MaisterError(
          "CONFLICT",
          `a promotion is ${ws.promotionState} for run ${runId} — cannot sync`,
        );
      }

      if (args.flowConflictWaitId) {
        await loadRunForUpdate(tx, runId);
        const authorized = await authorizeFlowConflictHandoff(
          tx,
          runId,
          args.flowConflictWaitId,
          now(),
        );

        if (
          !authorized ||
          authorized.original.executionHostId !== placementHost.id
        )
          throw new MaisterError(
            "PRECONDITION",
            "Flow conflict resolver authority changed",
          );
      }
      const flip = await markSyncFromReview(runId, { db: tx });

      if (!flip.ok) {
        throw new MaisterError(
          "CONFLICT",
          `run ${runId} left Review concurrently — cannot sync`,
        );
      }

      await tx.insert(runSessions).values({
        id: randomUUID(),
        runId,
        sessionName,
        runnerId: resolution.runnerId,
        runnerResolutionTier: resolution.runnerResolutionTier,
        capabilityAgent: resolution.capabilityAgent,
        runnerSnapshot: snapshot,
        acpSessionId: null,
        resolutionSource: resolution.runnerResolutionTier,
      });
      const minted = await mintPlacement(tx, {
        runId,
        reason: "sync_resolver",
        host: placementHost,
      });

      await tx
        .update(runSyncAttempts)
        .set({
          mode: "agent",
          phase: "agent_running",
          runnerId: resolution.runnerId,
          sessionName,
          conflictedFiles,
          agentRunningSince: now(),
          updatedAt: new Date(),
        })
        .where(eq(runSyncAttempts.id, claim.attemptId));

      return minted.id;
    });

    sessionInput = {
      stepId: SYNC_STEP_ID,
      sessionName,
      executor: runnerExecutorInput(snapshot),
      runner: runnerSupervisorInput({ snapshot }),
    };
  } catch (err) {
    // Pre-session refusal (cap / runner / fence / CAS): abort the conflicted
    // rebase, mark the attempt `aborted`, release the claim. No session spawned.
    await abortSyncOperation(worktree).catch(() => undefined);
    await abortAttempt(db, claim, { conflictedFiles });
    throw err;
  }

  return { sessionInput, runnerTier, prompt, pool, assignmentId };
}

/**
 * The AI conflict resolver's SESSION phase (ADR-141, Task 10). Spawns a FRESH
 * resolver session in the worktree (mocked at the supervisor boundary in tests),
 * drives one blocking turn, then applies the SAME Task-9 verify gate + push policy
 * before finalizing back to `Review`. Every path after a spawned session tears it
 * down (deferred-release). Slots are released via `promoteNextPending` on finalize.
 *
 * Runs in the BACKGROUND — the caller has already responded 202. It therefore
 * never surfaces a typed error to a client: every outcome is a durable state
 * change (the attempt ledger + `runs.status`) that the UI observes over SSE, and
 * the recovery sweeps own whatever a crash leaves behind. It still throws, so the
 * caller's background wrapper can log and terminalize.
 */
async function driveSyncResolver(
  args: SyncResolverArgs,
  prepared: PreparedSyncResolver,
): Promise<SyncRunOutcome> {
  const {
    db,
    now,
    claim,
    runId,
    worktree,
    repo,
    branch,
    targetBranch,
    behind,
    headShaBefore,
  } = args;
  const { sessionInput, runnerTier, prompt, pool, assignmentId } = prepared;

  // --- Session: drive the resolver, then verify + push + finalize ---
  let session: { sessionId: string; stopReason: PromptStopReason };

  try {
    session = await runResolverSession({
      db,
      runId,
      input: sessionInput,
      prompt,
      runnerTier,
      executionHosts: args.executionHosts,
      assignmentId,
      owner: {
        syncAttemptId: claim.attemptId,
        operationAttemptId: claim.lifecycleAttemptId,
        promptOrdinal: 0,
      },
    });
  } catch (err) {
    if (err instanceof SessionCreatePending) {
      log.warn(
        {
          runId,
          attemptId: claim.attemptId,
          commandId: err.details?.commandId,
        },
        "sync resolver awaits its original create; conflicted workspace retained",
      );

      return {
        attemptId: claim.attemptId,
        outcome: "agent_launched",
        behind,
        pushed: false,
        conflictedFiles: args.conflictedFiles,
      };
    }
    // ADR-166 E-EH-11: a fenced resolver belongs to a superseded generation —
    // the run, its attempt and the sync claim are that generation's to settle.
    if (isFencedError(err)) {
      log.warn({ runId, attemptId: claim.attemptId }, "driver-yielded");
      throw err;
    }
    // runResolverSession already tore the session down (or none was created).
    await failResolver({
      db,
      claim,
      runId,
      worktree,
      headShaBefore,
      pool,
      errorCode: isMaisterError(err) ? err.code : "CRASH",
      errorMessage: err instanceof Error ? err.message : String(err),
    });
    throw err;
  }

  const { sessionId, stopReason } = session;
  let sessionTornDown = false;
  const teardownSession = async (): Promise<void> => {
    if (sessionTornDown) return;
    sessionTornDown = true;
    await teardownResolverSession(args.executionHosts, runId, sessionId);
  };

  if (stopReason !== "end_turn") {
    await teardownSession();
    await failResolver({
      db,
      claim,
      runId,
      worktree,
      headShaBefore,
      pool,
      errorCode: "CRASH",
      errorMessage: `resolver stopped with ${stopReason}`,
    });
    throw new MaisterError(
      "CRASH",
      `sync resolver did not finish cleanly (stopReason=${stopReason})`,
    );
  }

  // ADR-141: everything from the verify gate through the finalize runs inside a
  // try/catch. The handled failures below terminalize explicitly (and set
  // `settled`), but an UNHANDLED throw here — `forceWithLeasePush` raises
  // EXECUTOR_UNAVAILABLE for every non-lease push failure (network blip, auth
  // expiry, timeout), and any of these awaits can hit a DB blip — used to unwind
  // to the outer catch, which only terminalizes the ATTEMPT. That left the RUN
  // `Running` forever (holding a concurrency slot) with the agent session still
  // live, and the now-terminal attempt locked the recovery sweeps out of it.
  let targetSha: string | null = null;
  let settled = false;
  let pushed = false;
  // Set the instant the force-push LANDS on origin. A landed push is a point of
  // no return: the remote branch (and its PR) already carry the resolved commit,
  // and nothing here can take that back. Past this point a failure may NEVER
  // restore the worktree (it would diverge from what we pushed) nor record the
  // attempt `failed` (the ledger would contradict the remote, and a retry would
  // rebase from state that is no longer what origin has).
  let pushCommitted = false;
  let correctionAwaitingReadback = false;
  let pushedTo: PublishedTarget | undefined;
  let headShaAfter: string | null = null;

  try {
    // Verify gate (REUSE Task 9).
    targetSha = await localBranchHead({
      projectRepoPath: repo,
      branch: targetBranch,
    });
    await advancePhaseOrCancel(
      db,
      claim,
      runId,
      "verifying",
      targetSha ? { targetSha } : {},
    );
    const gate = await verifySyncGate(
      worktree,
      targetSha ?? targetBranch,
      branch,
    );

    log.info(
      {
        runId,
        attemptId: claim.attemptId,
        verifyOk: gate.ok,
        reason: gate.ok ? undefined : gate.reason,
      },
      "sync resolver verify gate verdict",
    );

    if (!gate.ok) {
      await teardownSession();
      await failResolver({
        db,
        claim,
        runId,
        worktree,
        headShaBefore,
        pool,
        errorCode: "PRECONDITION",
        errorMessage: `verify gate failed: ${gate.reason}`,
      });
      settled = true;
      throw new MaisterError(
        "PRECONDITION",
        `sync verification failed: ${gate.reason}`,
      );
    }

    // Push policy (REUSE Task 9): explicit-SHA force-with-lease iff published.
    headShaAfter = await headCommit({ worktreePath: worktree });
    const shouldPush = args.push ?? args.published;

    pushed = false;

    if (shouldPush) {
      if (args.remoteShaIndeterminate) {
        await teardownSession();
        await failResolver({
          db,
          claim,
          runId,
          worktree,
          headShaBefore,
          pool,
          errorCode: "CONFLICT",
          errorMessage: `could not determine origin/${branch} before fetch — push refused`,
        });
        settled = true;
        throw new MaisterError(
          "CONFLICT",
          `could not determine the remote head of ${branch} — push refused; retry the sync`,
        );
      }

      // The last cancellation checkpoint before the irreversible push.
      await advancePhaseOrCancel(db, claim, runId, "pushing", { headShaAfter });
      const push = await pushSyncPublication({
        db, claim, runId, worktree, branch, remoteShaBefore: args.remoteShaBefore,
        target: args.pushTarget, head: headShaAfter,
        onCorrectionPushed: () => { correctionAwaitingReadback = true; },
      });

      if (!push.pushed) {
        await teardownSession();
        await failResolver({
          db,
          claim,
          runId,
          worktree,
          headShaBefore,
          pool,
          errorCode: "CONFLICT",
          errorMessage: `force-with-lease rejected — ${branch} moved on origin`,
        });
        settled = true;
        throw new MaisterError(
          "CONFLICT",
          `force-with-lease push rejected — ${branch} moved on origin; retry the sync`,
        );
      }
      pushedTo = { ...args.pushTarget, source: push.source };
      pushed = true;
      // The remote now carries the resolved commit — irreversible from here.
      pushCommitted = true;
    }

    // Success finalize: tear the session down, then record `succeeded` + restart the
    // auto-promotion grace window (HEAD moved) + CAS Running→Review + release the
    // claim as ONE transaction, and free the pool slot.
    //
    // This was the only terminal path in this file open-coded as separate writes,
    // while `settleAttempt`/`abortAttempt`/`failAttempt` all obeyed the one-tx rule.
    // A crash between them left the attempt terminal but the run `Running`, which
    // every recovery arm filters out by phase — so reconcile stopped seeing an
    // active sync and pushed the run down the flow/agent arms it must never enter,
    // crashing or re-dispatching a sync that had already force-pushed to origin.
    //
    // `deleteSession` stays outside (it cannot throw) and `promoteNextPending` stays
    // outside because it is a scheduler side effect, not part of the terminal fact.
    await teardownSession();
    await settleAttempt(db, claim, {
      runId,
      // The resolver only reaches here having resolved and committed, so HEAD moved
      // by construction — the grace window must restart.
      headMoved: true,
      headShaAfter,
      pushed,
      pushedTo,
      now,
      flipRunningToReview: true,
    });
    await promoteNextPending({ db, pool });

    log.info(
      { runId, attemptId: claim.attemptId, behind, pushed },
      "sync resolver finalized — agent_launched",
    );
  } catch (err) {
    // The session is torn down on every failing path (idempotent).
    await teardownSession();

    // `settled` — a handled path above already terminalized this attempt.
    // `pushCommitted` — the force-push LANDED. Aborting now would restore the
    // worktree to the pre-sync commit while origin keeps the resolved one, and
    // would stamp `failed` on a sync that demonstrably happened: the local tree,
    // the remote branch/PR, and the ledger would all disagree, and a retry would
    // rebase from a base origin no longer has. A landed push is never rolled
    // back; the post-push bookkeeping below is best-effort and reconcilable.
    // Recovery re-verifies the exact commit. Never roll it back on a failed readback.
    if (!settled && !pushCommitted && !correctionAwaitingReadback) {
      await failResolver({
        db,
        claim,
        runId,
        worktree,
        headShaBefore,
        pool,
        errorCode: isMaisterError(err) ? err.code : "CRASH",
        errorMessage: err instanceof Error ? err.message : String(err),
      });
    } else if (pushCommitted) {
      log.error(
        {
          runId,
          attemptId: claim.attemptId,
          branch,
          headShaAfter,
          err: err instanceof Error ? err.message : String(err),
        },
        "[FIX:ADR-141] sync push LANDED but finalization failed — worktree and remote agree and were NOT rolled back; re-recording the terminal best-effort",
      );
      // The push landed and the tree matches it, so the run's work is done. Record
      // that through the SAME atomic terminal the happy path uses, rather than
      // free-hand writes: the run must never be freed while its attempt is left
      // non-terminal, which is the strand this whole finalize was rewritten to
      // prevent.
      //
      // Best-effort by design. If even this fails, the attempt stays non-terminal
      // and the recovery sweep converges it: with no live session it re-runs the
      // verify gate (which passes — the resolve is committed) and finalizes, and the
      // explicit-SHA force-with-lease push is idempotent to the recorded remote SHA.
      // A CONFLICT here means the run went terminal under us, and abandon's own
      // terminal correctly stands.
      await settleAttempt(db, claim, {
        runId,
        headMoved: true,
        // `pushCommitted` implies the head was read before the push, but the
        // declaration is nullable — leave the column untouched rather than write a
        // null over it if that ever stops holding.
        headShaAfter: headShaAfter ?? undefined,
        pushed: true,
        pushedTo,
        now,
        flipRunningToReview: true,
      }).catch(() => undefined);
      await promoteNextPending({ db, pool }).catch(() => undefined);
    }

    throw err;
  }

  // ADR-141: autoFinalize opt-in — the resolver resolved and the run
  // is back in Review, cleanly rebased on the target. Best-effort chain
  // promoteRun(rebase_merge) → Done. ANY failure degrades to the clean two-step
  // Review state (benign W6 — no new stuck state / promotion crash window). The
  // resolver ran under the SYNC claim, already released above.
  //
  // The actor MUST be a real user: this hands `args.actor.id` to `promoteRun` as
  // `sessionUser` alongside a no-op `authorize`, so a non-user actor would both
  // invent a human (an agent id in a user slot) and promote with authorization
  // bypassed. Only the human promote route ever sets `autoFinalize` — the cron
  // lane and the orchestrator never do — so this refuses nothing reachable today
  // and degrades to the documented two-step Review if that ever changes.
  if (
    args.autoFinalize &&
    args.actor.type === "user" &&
    args.actor.id &&
    targetSha
  ) {
    try {
      const { promoteRun } = await import("@/lib/runs/promote");

      await promoteRun(
        runId,
        {
          mode: "rebase_merge",
          targetBranch,
          reviewedTargetCommit: targetSha,
        },
        {
          sessionUser: { id: args.actor.id },
          authorize: async () => undefined,
        },
        db,
      );
      log.info(
        { runId, attemptId: claim.attemptId },
        "ai_rebase_merge autoFinalize chained to Done",
      );
    } catch (chainErr) {
      log.warn(
        {
          runId,
          err: chainErr instanceof Error ? chainErr.message : String(chainErr),
        },
        "ai_rebase_merge autoFinalize chain failed — run left in clean Review (two-step)",
      );
    }
  }

  return {
    attemptId: claim.attemptId,
    outcome: "agent_launched",
    behind,
    pushed,
    conflictedFiles: [],
  };
}

// Fail-fast pool-capacity gate under the scheduler lock (decision 15). At cap →
// CONFLICT with no queue; the caller aborts the conflicted rebase.
async function assertPoolCapacity(db: Db, pool: SchedulerPool): Promise<void> {
  const { live, cap } = await db.transaction(async (tx: Db) => {
    await takeSchedulerLock(tx);

    return {
      live: await countLiveRuns(tx, pool),
      cap: (await effectivePoolCap(tx, pool)).cap,
    };
  });

  if (live >= cap) {
    throw new MaisterError(
      "CONFLICT",
      `sync resolver refused — ${pool} pool at capacity (${live}/${cap})`,
    );
  }
}
