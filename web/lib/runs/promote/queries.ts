import "server-only";

import type { Project, Run, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  DeliveryPolicy,
  DeliveryPolicyTrigger,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type {
  FlowClaim,
  PromoteRunContext,
  PromoteRunInput,
  PromotionRun,
} from "./types";

import { and, desc, eq } from "drizzle-orm";

import { log } from "./types";

import { assertCodeDeliveryAllowed } from "@/lib/agents/operational-guard";
import {
  createAssignment,
  ensureUserActor,
  findActiveAssignmentForRun,
} from "@/lib/assignments/service";
import { projects, runResults, runs, tasks, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { evaluateAgentTaskResultEvidence } from "@/lib/tasks/completion-evidence";
import { recordArtifact } from "@/lib/flows/graph/artifact-store";
import {
  assertDeliveryPolicyRestrictions,
  deliveryPolicyFromLegacyPromotionMode,
  resolveDeliveryPolicy,
  strategyFromLegacyPromotionMode,
} from "@/lib/runs/delivery-policy";
import { resolveSharedTreeWorkspaceForUpdate } from "@/lib/runs/shared-tree";
import { unavailableScratchRun } from "@/lib/scratch-runs/visibility";
import { resolveWorkspacePublishName } from "@/lib/workbench-git/publication";
import { branchUpstream, resolveBaseCommit } from "@/lib/worktree";

export async function loadRun(
  db: ExecutionDb,
  runId: string,
): Promise<PromotionRun> {
  const rows = await db.select().from(runs).where(eq(runs.id, runId));
  const run = rows[0];

  if (!run || !run.projectId) {
    throw unavailableScratchRun();
  }

  assertCodeDeliveryAllowed(run, "promote");

  return { ...run, projectId: run.projectId };
}

export async function loadRunForUpdate(
  db: ExecutionDb,
  runId: string,
): Promise<PromotionRun> {
  const rows = await db
    .select()
    .from(runs)
    .where(eq(runs.id, runId))
    .for("update");
  const run = rows[0];

  if (!run || !run.projectId) {
    throw unavailableScratchRun();
  }

  assertCodeDeliveryAllowed(run, "promote");

  return { ...run, projectId: run.projectId };
}

export async function loadWorkspaceForUpdate(
  db: ExecutionDb,
  runId: string,
): Promise<Workspace> {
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
export async function loadPromotionWorkspaceForUpdate(
  db: ExecutionDb,
  run: PromotionRun,
): Promise<Workspace> {
  if (run.workspaceMode === "shared" && run.agentWorkspace === "worktree") {
    return resolveSharedTreeWorkspaceForUpdate(db, run);
  }

  return loadWorkspaceForUpdate(db, run.id);
}

export async function loadProject(
  db: ExecutionDb,
  projectId: string,
): Promise<Project | null> {
  const rows = await db
    .select()
    .from(projects)
    .where(eq(projects.id, projectId));

  return rows[0] ?? null;
}

/** Revalidate the actual operation after any provider, Git or readiness wait. */
export async function assertCurrentDeliveryPolicy(
  db: ExecutionDb,
  projectId: string,
  policy: DeliveryPolicy,
  continuation?: FlowClaim["branchContinuation"],
  options?: {
    effectiveTrigger?: DeliveryPolicyTrigger;
    isAddressedWorkspace?: boolean;
  },
): Promise<void> {
  const project = await loadProject(db, projectId);

  if (!project) {
    throw new MaisterError("PRECONDITION", `project not found: ${projectId}`, {
      details: { reason: "project_not_found" },
    });
  }

  assertDeliveryPolicyRestrictions({
    policy,
    projectMainBranch: project.mainBranch ?? policy.targetBranch,
    projectRestrictions: project.deliveryPolicyRestrictions,
    isBranchContinuation: Boolean(continuation),
    effectiveTrigger: options?.effectiveTrigger,
    isAddressedWorkspace: options?.isAddressedWorkspace,
  });
}

export async function authorizePromotionEffect(
  db: ExecutionDb,
  claim: FlowClaim,
  ctx: PromoteRunContext,
): Promise<void> {
  await assertCurrentDeliveryPolicy(
    db,
    claim.run.projectId,
    claim.policy,
    claim.branchContinuation,
    {
      effectiveTrigger: claim.effectiveTrigger,
      isAddressedWorkspace: claim.workspace.ownershipKind === "host_owned",
    },
  );
  await ctx.authorize(claim.run.projectId);
  log.debug(
    { runId: claim.run.id, attemptId: claim.attemptId, strategy: claim.policy.strategy },
    "[FIX:R01] promotion effect authorized",
  );
}

/** A rejected create has no publication to pin. Never release an uncertain push here. */
export async function rejectFreshBranchPromotion(
  db: ExecutionDb,
  claim: FlowClaim,
  cause: unknown,
): Promise<never> {
  const message = "Choose a new public branch for this correction";

  await markPromotionFailed(db, claim.workspace.id, claim.attemptId, { target: null, error: message });
  log.info({
    runId: claim.run.id, attemptId: claim.attemptId, commandId: claim.addressedCommand,
  }, "[FIX:AB03] released refused branch creation");
  throw new MaisterError("CONFLICT", message, { cause, details: { reason: "fresh_branch_required" } });
}

export async function markPromotionFailed(
  db: ExecutionDb,
  workspaceId: string,
  attemptId: string,
  branchDelivery?: NonNullable<Workspace["branchDelivery"]>,
): Promise<void> {
  await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(workspaces)
      .where(eq(workspaces.id, workspaceId))
      .for("update");
    const ws = rows[0];

    if (!ws || ws.promotionAttemptId !== attemptId) return;
    const mergedBranchDelivery = branchDelivery
      ? { ...ws.branchDelivery, ...branchDelivery }
      : undefined;
    await tx
      .update(workspaces)
      .set({
        promotionState: "failed",
        ...(mergedBranchDelivery ? { branchDelivery: mergedBranchDelivery } : {}),
      })
      .where(
        and(
          eq(workspaces.id, workspaceId),
          eq(workspaces.promotionAttemptId, attemptId),
        ),
      );
  });
}

/**
 * Enforce that a primary `agent_task` run carries a valid, `complete` result at
 * its exact current revision before claiming or executing any promotion
 * (ADR-255, T10). Valid `partial`/`blocked` results remain readable in Review
 * and recoverable, never promotable.
 */
export async function assertAgentTaskPromotionResultReady(
  tx: ExecutionDb,
  run: Pick<Run, "id" | "resultContract">,
): Promise<void> {
  if (run.resultContract?.kind !== "agent_task") return;

  const [newest] = await tx
    .select({
      revision: runResults.revision,
      validity: runResults.validity,
      schemaSha256: runResults.schemaSha256,
      value: runResults.value,
    })
    .from(runResults)
    .where(eq(runResults.runId, run.id))
    .orderBy(desc(runResults.revision))
    .limit(1);

  const check = evaluateAgentTaskResultEvidence({
    id: run.id,
    resultContract: run.resultContract,
    newestResult: newest ?? null,
  });

  if (!check.ok) {
    log.warn(
      { runId: run.id, reason: check.reason, ...check.details },
      "promotion refused: assigned agent_task result is not completable",
    );
    throw new MaisterError("PRECONDITION", `promotion blocked — ${check.message}`, {
      details: { reason: check.reason, ...check.details },
    });
  }
}

export async function createMergeConflictAssignment(args: {
  db: ExecutionDb;
  run: PromotionRun;
  workspace: Workspace;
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
export async function recordPromotionArtifact(args: {
  db: ExecutionDb;
  run: PromotionRun;
  workspace: Workspace;
  baseCommit: string | null;
}): Promise<void> {
  if (!args.baseCommit || !args.workspace.branch) return;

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

// Best-effort PR-evidence artifact carrying pr_url/pr_number in its payload (no
// new artifact kind — Q3). Never fails the finalize.
export async function recordPrArtifact(args: {
  db: ExecutionDb;
  run: PromotionRun;
  workspace: Workspace;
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

export function resolvePromotionPolicy(args: {
  input: PromoteRunInput;
  run: Pick<PromotionRun, "deliveryPolicySnapshot">;
  workspace: Pick<Workspace, "targetBranch" | "branchDelivery" | "ownershipKind" | "promotionMode">;
  project: Pick<Project, "mainBranch" | "promotionMode" | "deliveryPolicyDefault" | "deliveryPolicyRestrictions"> | null;
}): DeliveryPolicy {
  const projectMainBranch =
    args.project?.mainBranch ??
    args.input.targetBranch ??
    args.workspace.targetBranch ??
    "main";
  const snapshot = args.run.deliveryPolicySnapshot;
  const isBranchContinuation = Boolean(
    args.workspace.branchDelivery?.continuationWitness,
  );
  const restrictions = args.project?.deliveryPolicyRestrictions ?? null;

  const isAddressedWorkspace = args.workspace.ownershipKind === "host_owned";

  if (snapshot?.strategy === "publish_branch" && !isBranchContinuation) {
    assertDeliveryPolicyRestrictions({
      policy: snapshot,
      projectMainBranch,
      projectRestrictions: restrictions,
      isBranchContinuation,
      isAddressedWorkspace,
      effectiveTrigger: args.input.autoOnReady
        ? "auto_on_ready"
        : snapshot.trigger,
    });

    return snapshot;
  }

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

  const resolved = resolveDeliveryPolicy({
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

  assertDeliveryPolicyRestrictions({
    policy: resolved,
    projectMainBranch,
    projectRestrictions: restrictions,
    isBranchContinuation,
    isAddressedWorkspace,
    effectiveTrigger: args.input.autoOnReady
      ? "auto_on_ready"
      : resolved.trigger,
  });

  return resolved;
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

export { assertDedicatedPublicBranch } from "@/lib/workbench-git/publication";

// ADR-181 D4 step 2 for a promotion: an existing publication on origin fixes
// the name. An unpublished addressed correction may request a dedicated name.
// The name belongs to the WORKSPACE's run — a shared tree's branch is
// the allocator's, whichever sibling promotes it.
export async function publicBranchForPromotion(
  db: ExecutionDb,
  claim: Pick<FlowClaim, "run" | "workspace">,
  project: Project | null,
  remote = "origin",
  requested: string | null = null,
): Promise<string> {
  if (!claim.workspace.branch) {
    throw new MaisterError(
      "PRECONDITION",
      `workspace ${claim.workspace.id} has no branch`,
    );
  }
  const ownerRunId: string = claim.workspace.runId ?? claim.run.id;
  const owner = ownerRunId === claim.run.id
    ? claim.run
    : (await db
        .select({ taskId: runs.taskId, executionWitness: runs.executionWitness })
        .from(runs)
        .where(eq(runs.id, ownerRunId)))[0];
  const ownerTaskId = owner?.taskId;
  const taskRows = ownerTaskId
    ? await db
        .select({ number: tasks.number, title: tasks.title })
        .from(tasks)
        .where(eq(tasks.id, ownerTaskId))
    : [];
  const task = taskRows[0] ?? null;
  const upstream =
    claim.workspace.ownershipKind === "host_owned" ||
    !claim.workspace.parentRepoPath
      ? null
      : await branchUpstream(
          claim.workspace.parentRepoPath,
          claim.workspace.branch,
        );

  return resolveWorkspacePublishName({
    runId: ownerRunId,
    executionWitness: owner?.executionWitness,
    remote,
    requested,
    workspace: {
      branch: claim.workspace.branch,
      publishedBranch: claim.workspace.publishedBranch,
      publishedRemote: claim.workspace.publishedRemote,
      prUrl: claim.workspace.prUrl,
      branchDelivery: claim.workspace.branchDelivery,
    },
    project,
    task,
    upstream,
  }).name;
}

export function prTitle(claim: FlowClaim): string {
  return `MAIster: promote ${claim.workspace.branch} → ${claim.resolvedTarget}`;
}

export function prBody(
  claim: FlowClaim,
  closingReference: string | null,
): string {
  const promotes = `Promotes \`${claim.workspace.branch}\` into \`${claim.resolvedTarget}\` (run ${claim.workspace.runId}).`;

  return closingReference ? `${promotes}\n\n${closingReference}` : promotes;
}

// ADR-157 (T32): a promoted run is terminal, so release its read-only sibling
// mounts. Status-gated inside — a `pull_request` promotion that leaves the run
// in `Review`, or an `ai_rebase_merge` deferred to the AI resolver, keeps them.
//
// LAZY import, matching `markAbandoned`: a static one widens this module's
// graph into the agent/social modules (via `quarantineAgentInTx`), which
// breaks callers that partially mock `@/lib/worktree` — promote.ts is reached
// by suites that mock only the two exports they use.
export async function releaseTerminalRunMounts(
  runId: string,
  db: ExecutionDb,
): Promise<void> {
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
