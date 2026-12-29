import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  AddressedSkills,
  AdmissionPreflightContext,
  WorkspaceInputFiles,
  WorktreeAllocationResult,
} from "./admission-types";

import { eq } from "drizzle-orm";
import pino from "pino";

import { buildAgentActivitySnapshot } from "@/lib/agents/activity-snapshot";
import {
  assertAddressedPackageSkillsSupported,
  operationalLaunchLog,
} from "@/lib/agents/operational-remote-launch";
import { allocateAgentRetryWorktree } from "@/lib/agents/retry-allocation";
import { resolveAgentSelectedSkills } from "@/lib/capabilities/selected-skills";
import { captureAddressedAgentContexts } from "@/lib/context-mounts/addressed-capture";
import { workspaces } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import {
  captureAddressedAgentPackages,
  captureAddressedSelectedSkills,
} from "@/lib/execution-host/workspace-input-capture";
import { observeSelectedWorkspaceRevision } from "@/lib/execution-host/workspace-preparation";
import { requireLocalProjectPath } from "@/lib/project-source";
import { findSharedTreeWorkspace } from "@/lib/runs/shared-tree";
import {
  listVisibleProjectBranches,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import { captureTaskAgentDefinition } from "@/lib/tasks/launch-agent-definition";
import { taskAgentPackageContentDigest } from "@/lib/tasks/launch-agent-resolution";
import { addWorktree, listWorktrees, removeWorktree } from "@/lib/worktree";
import {
  ensureWorktreeProvenance,
  readWorktreeProvenanceMetadata,
} from "@/lib/worktree-provenance";

import { resolveWorkspaceRefCommittish } from "./workspace-ref";
import {
  agentWorkdirPath,
  agentWorktreeBranchName,
  sharedAgentWorktreeBranchName,
  sharedAgentWorktreePath,
} from "./workspace-paths";
import { packageSkillMaterializationRoots } from "./profile-mcp";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * The provenance owner of a shared tree THIS launch did not allocate.
 *
 * `ensureWorktreeProvenance` verifies the tree against an EXPECTED runId, so a
 * non-allocator must expect the owner's id, not its own. Both non-allocating
 * shared-tree paths — the orphan claim and the TOCTOU catch — used to keep
 * their own `runId` and were refused PRECONDITION "managed worktree provenance
 * conflicts with the delivery owner": a benign concurrent allocation reported
 * as an ownership violation. (The `treeRow` reuse branch is NOT routed here on
 * purpose — it has a better expectation, the allocator's row, and keeping it
 * preserves a real mismatch check.)
 *
 * Shared launches hold the worktree allocation mutex while adopting an
 * orphan. Missing provenance can therefore be installed for `fallbackRunId`
 * without racing another live shared allocator's installation.
 */
async function adoptExistingTreeOwner(
  worktreePath: string,
  fallbackRunId: string,
): Promise<string> {
  const existing = await readWorktreeProvenanceMetadata(worktreePath).catch(
    () => null,
  );

  return existing?.runId ?? fallbackRunId;
}

async function captureAddressedInputs(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<
  { files: WorkspaceInputFiles; skills: AddressedSkills } | undefined
> {
  const {
    input,
    acceptedExecution,
    ctx,
    resolution,
    placementTransport,
    runId,
  } = preflight;

  if (!preflight.hostPreparesWorkspace) return undefined;

  const definition = ctx.effective;
  const snapshot = acceptedExecution?.settings.agentSnapshot;
  const capture = definition.manifest?.spec?.capabilities?.length
    ? await captureTaskAgentDefinition({
        runId,
        agentId: input.agentId,
        definition,
        definitionSha256:
          snapshot?.definitionSha256 ??
          buildAgentActivitySnapshot(input.agentId, definition)
            .definitionSha256,
        packageContentDigest:
          snapshot?.packageContentDigest ??
          (await taskAgentPackageContentDigest(definition.installedPath)),
      })
    : null;

  let captured: { files: WorkspaceInputFiles; skills: AddressedSkills };
  const retry = preflight.retryIntent?.recipe;
  const skillOwner =
    !retry ||
    (retry.version === 2 &&
      retry.projectAgentProfile?.skillNamespaceVersion === 1)
      ? definition.packageName
      : undefined;

  try {
    const packageInputs =
      ctx.link.selectedSkillPins !== null
        ? await (async () => {
            const selected = await resolveAgentSelectedSkills(db, {
              projectId: input.projectId,
              agentId: input.agentId,
              providerPackageName: definition.packageName,
              providerPackageInstallId: definition.packageInstallId,
              declaredSkills: definition.parsed.capabilityProfile?.skills,
              selectedSkillPins: ctx.link.selectedSkillPins,
              mode: "enforce",
            });

            return captureAddressedSelectedSkills(
              selected.resolved,
              Boolean(skillOwner),
            );
          })()
        : await captureAddressedAgentPackages(
            capture
              ? await packageSkillMaterializationRoots(
                  capture.definition,
                  db,
                  input.projectId,
                )
              : [],
            definition.parsed.capabilityProfile?.skills,
            skillOwner,
          );

    captured = {
      files: [
        ...(await captureAddressedAgentContexts(
          db,
          input.projectId,
          input.agentId,
          placementTransport,
        )),
        ...packageInputs.files,
      ],
      skills: packageInputs.skills,
    };
  } finally {
    await capture?.release();
  }

  assertAddressedPackageSkillsSupported(
    resolution.runnerSnapshot.adapter,
    Boolean(captured.skills.length),
  );
  if (
    ctx.effective.parsed.taskQualification?.role === "qualifier" &&
    !captured.skills.some((s) => s.slug === "task-qualification")
  ) {
    operationalLaunchLog.warn(
      {
        runId,
        agentId: input.agentId,
        projectId: input.projectId,
        reason: "package_skill_view_integrity",
      },
      "remote qualifier launch refused: required task-qualification skill missing",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Remote task qualification requires the packaged task-qualification skill",
      { details: { reason: "package_skill_view_integrity" } },
    );
  }

  return captured;
}

async function allocateSharedLocalWorktree(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
  repoPath: string,
  gitSource: () => {
    db: ExecutionDb;
    projectId: string;
    repoPath: string;
    viewerUserId: null;
  },
  initialBranchBase: string,
): Promise<{
  worktreePath: string;
  branch: string;
  baseCommit: string | null;
  resolvedBranchBase: string | null;
  reuseSharedTree: boolean;
  allocatedWorktree: boolean;
}> {
  const { input, acceptedExecution, ctx, runId } = preflight;
  const rootRunId = input.rootRunId as string;
  let provenanceRunId: string = runId;
  let branch = sharedAgentWorktreeBranchName({
    prefix: ctx.project.branchPrefix,
    rootRunId,
  });
  const worktreePath = sharedAgentWorktreePath(ctx.project.slug, rootRunId);
  let baseCommit: string | null = null;
  let resolvedBranchBase: string | null = initialBranchBase;
  let reuseSharedTree = false;
  let allocatedWorktree = false;

  // F3 (ADR-102): the allocator-vs-reuser decision is DB-truth, NOT a bare
  // filesystem observation. A crash between addWorktree (git, outside the tx)
  // and the workspaces insert leaves an ORPHAN path on disk with no row;
  // trusting listWorktrees there made every later sibling "reuse" the path and
  // skip the insert, so the tree NEVER got a row (unresolvable for promote/diff/
  // GC). The `workspaces` row is the source of truth.
  const treeRow = await findSharedTreeWorkspace(db, rootRunId);

  if (treeRow) {
    // A row exists ⇒ a sibling genuinely allocated the tree. Reuse the dir,
    // own no row.
    reuseSharedTree = true;
    provenanceRunId = treeRow.runId;
    if (acceptedExecution) {
      const [sharedWorkspace] = await db
        .select()
        .from(workspaces)
        .where(eq(workspaces.id, treeRow.id));

      if (
        !sharedWorkspace ||
        sharedWorkspace.baseCommit !==
          acceptedExecution.settings.agentSnapshot?.sharedRoot?.baseCommit
      )
        throw new MaisterError(
          "PRECONDITION",
          "Shared agent checkout seed differs from its accepted root",
          { details: { reason: "launch_workspace_changed" } },
        );
      baseCommit = sharedWorkspace.baseCommit;
      branch = sharedWorkspace.branch ?? branch;
      resolvedBranchBase = sharedWorkspace.targetBranch ?? resolvedBranchBase;
    }
  } else {
    // No row ⇒ THIS child owns the tree's row. Branch on whether the dir is
    // already present.
    const existing = await listWorktrees(repoPath);

    if (existing.some((w) => w.path === worktreePath)) {
      // ORPHAN-CLAIM: the path exists from a crashed prior allocation with no
      // surviving row. Reuse the dir (do NOT addWorktree — it would fail on the
      // existing path/branch) and claim the row below. The true base is lost;
      // promote/diff tolerate base_commit=null.
      baseCommit = null;
      provenanceRunId = await adoptExistingTreeOwner(
        worktreePath,
        provenanceRunId,
      );
      log.warn(
        { rootRunId, worktreePath },
        "shared tree orphan path claimed — no prior workspaces row",
      );
    } else {
      // ALLOCATOR: create the worktree.
      baseCommit =
        acceptedExecution?.settings.agentSnapshot?.sharedRoot?.baseCommit ??
        (await resolveVisibleProjectBase(gitSource(), resolvedBranchBase));

      try {
        await addWorktree({
          projectRepoPath: repoPath,
          worktreePath,
          branch,
          startPoint: baseCommit,
          provenance: {
            version: 2,
            runId,
            parentRepoPath: repoPath,
            projectId: ctx.project.id,
            branch,
            workspaceKind: "agent",
            createdAt: new Date().toISOString(),
          },
        });
        allocatedWorktree = true;
      } catch (err) {
        // M37 (ADR-100): a concurrent shared-mode sibling can allocate the tree
        // between the listWorktrees check and this add (TOCTOU). Re-check the
        // registry: if the path now exists, the sibling won the race — reuse the
        // dir and claim-as-orphan (base lost), letting the insert's
        // onConflictDoNothing arbitrate the single row. Otherwise it is a genuine
        // git failure → surface as a typed CONFLICT, never a raw 500.
        const after = await listWorktrees(repoPath);

        if (after.some((w) => w.path === worktreePath)) {
          baseCommit = null;
          provenanceRunId = await adoptExistingTreeOwner(
            worktreePath,
            provenanceRunId,
          );
        } else {
          throw new MaisterError(
            "CONFLICT",
            `shared worktree allocation failed for tree ${rootRunId}: ${
              err instanceof Error ? err.message : String(err)
            }`,
          );
        }
      }
    }
  }

  // Same leak class as the chain-depth gate above, and the ONE step here
  // that cannot be hoisted before the allocation — it verifies provenance ON
  // the created tree. Its PRECONDITION/CONFLICT throws sit before the
  // insert's compensating cleanup, so an allocator that fails here would
  // strand a tree with no `runs`/`workspaces` row. The `allocatedWorktree`
  // guard keeps F3 intact: a reused (sibling-owned) or orphan-claimed dir is
  // never removed.
  try {
    await ensureWorktreeProvenance({
      worktreePath,
      metadata: { runId: provenanceRunId },
    });
  } catch (err) {
    if (allocatedWorktree) {
      await removeWorktree({
        projectRepoPath: repoPath,
        worktreePath,
      }).catch(() => undefined);
    }
    throw err;
  }

  // M37 (ADR-102): record the allocator-vs-reuser decision for the shared
  // tree. The allocator/claimer owns the single `workspaces` row (UNIQUE
  // worktree_path, inserted with onConflictDoNothing); a reuser child gets none
  // and the tree is resolved by root_run_id at promote.
  log.info(
    {
      rootRunId: input.rootRunId,
      worktreePath,
      branch,
      decision: reuseSharedTree ? "reuse" : "allocate",
    },
    reuseSharedTree
      ? "shared worktree tree reused by sibling (no workspaces row of its own)"
      : "shared worktree tree allocated (this child owns the workspaces row)",
  );

  return {
    worktreePath,
    branch,
    baseCommit,
    resolvedBranchBase,
    reuseSharedTree,
    allocatedWorktree,
  };
}

/**
 * Stage (c): capture addressed host inputs or allocate local worktree checkout
 * (ONLY local `!hostPreparesWorkspace` worktree allocation & provenance check runs before tx).
 */
export async function allocateLocalWorktreeIfNeeded(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<WorktreeAllocationResult> {
  const {
    input,
    acceptedExecution,
    ctx,
    replacement,
    draftSource,
    isShared,
    runId,
    workspace,
    hostPreparesWorkspace,
    placementTransport,
    taskQualificationSnapshot,
  } = preflight;
  const addressedInputs = await captureAddressedInputs(db, preflight);
  const workspaceInputs = addressedInputs?.files ?? [];
  let worktreePath: string | null = null;
  let branch: string | null = null;
  let baseCommit: string | null = null;
  // ADR-106: the resolved worktree base (instance → recommended → project main);
  // forks the worktree and is the promote target on the workspaces row. Stays
  // project main for non-worktree modes (unused there).
  let resolvedBranchBase: string | null = ctx.project.mainBranch;
  // M37 Phase 10 (ADR-099): a shared-mode child whose tree a sibling already
  // allocated reuses that tree — it gets NO workspaces row of its own (the
  // worktree_path column is UNIQUE; the allocating sibling owns the record).
  // startAgentSession recomputes the shared cwd from workspace_mode + rootRunId.
  let reuseSharedTree = false;
  // F3 (ADR-102): true ONLY when THIS launch actually ran addWorktree (an
  // allocator). The teardown on a deduped/failed insert must remove only a dir we
  // created — never a reused tree (sibling-owned) NOR an orphan dir we merely
  // claimed (a crashed prior launch's work).
  let allocatedWorktree = false;

  if (hostPreparesWorkspace) {
    resolvedBranchBase =
      draftSource?.branch ??
      acceptedExecution?.settings.baseBranch ??
      replacement?.worktree?.baseBranch ??
      (taskQualificationSnapshot?.role === "qualifier"
        ? taskQualificationSnapshot.target
        : null) ??
      ctx.link.branchBase ??
      ctx.effective.parsed.recommended?.branch_base ??
      ctx.project.mainBranch;
    if (workspace !== "none" && !isShared) {
      const observeRevision = (ref: string) =>
        observeSelectedWorkspaceRevision(
          input.projectId,
          ref,
          placementTransport,
        );

      baseCommit =
        draftSource?.commit ??
        acceptedExecution?.settings.baseCommit ??
        replacement?.worktree?.baseCommit ??
        replacement?.readOnly?.commit ??
        (ctx.effective.parsed.workspaceRef
          ? await resolveWorkspaceRefCommittish(db, {
              agentId: input.agentId,
              projectId: input.projectId,
              workspaceRef: ctx.effective.parsed.workspaceRef,
              taskQualificationSnapshot,
              observeRevision,
              trigger: input.trigger,
            })
          : await observeRevision(
              resolvedBranchBase ?? ctx.project.mainBranch,
            ));
    }
    branch =
      workspace === "worktree"
        ? ctx.effective.parsed.kind === "operational"
          ? `maister-op/${runId}`
          : (acceptedExecution?.claim.identity.branch ??
            agentWorktreeBranchName({
              prefix: ctx.project.branchPrefix ?? "maister/",
              agentId: input.agentId,
              runId,
            }))
        : resolvedBranchBase;
  } else if (workspace === "worktree") {
    const repoPath = requireLocalProjectPath(
      ctx.project.repoPath,
      "agents/launch",
    );
    const gitSource = () => ({
      db,
      projectId: input.projectId,
      repoPath,
      viewerUserId: null,
    });
    // ADR-106: resolve the worktree base — instance link override → agent
    // recommended → project main — and validate a DECLARED (non-fallback) base
    // against the project's branches BEFORE any git side-effect, so an unknown
    // ref is a clean PRECONDITION rather than a raw git failure.
    const declaredBranchBase =
      ctx.link.branchBase ??
      ctx.effective.parsed.recommended?.branch_base ??
      null;

    resolvedBranchBase = declaredBranchBase ?? ctx.project.mainBranch;
    if (replacement?.worktree)
      resolvedBranchBase = replacement.worktree.baseBranch;

    if (declaredBranchBase && !acceptedExecution && !replacement?.worktree) {
      const knownBranches = new Set(
        await listVisibleProjectBranches(gitSource()),
      );

      if (!knownBranches.has(declaredBranchBase)) {
        throw new MaisterError(
          "PRECONDITION",
          `branch base "${declaredBranchBase}" does not exist in ${ctx.project.slug}`,
        );
      }
    }

    if (acceptedExecution && !isShared) {
      const identity = acceptedExecution.claim.identity;

      if (!identity.branch || !acceptedExecution.settings.baseCommit)
        throw new MaisterError(
          "PRECONDITION",
          "Accepted agent checkout identity is incomplete",
          { details: { reason: "launch_agent_snapshot_incomplete" } },
        );
      branch = identity.branch;
      worktreePath = identity.worktreePath;
      baseCommit = acceptedExecution.settings.baseCommit;
      resolvedBranchBase = acceptedExecution.settings.baseBranch;
    } else if (isShared) {
      const shared = await allocateSharedLocalWorktree(
        db,
        preflight,
        repoPath,
        gitSource,
        resolvedBranchBase,
      );

      worktreePath = shared.worktreePath;
      branch = shared.branch;
      baseCommit = shared.baseCommit;
      resolvedBranchBase = shared.resolvedBranchBase;
      reuseSharedTree = shared.reuseSharedTree;
      allocatedWorktree = shared.allocatedWorktree;
    } else {
      branch = agentWorktreeBranchName({
        prefix: ctx.project.branchPrefix ?? "maister/",
        agentId: input.agentId,
        runId,
      });
      worktreePath = agentWorkdirPath(ctx.project.slug, runId);
      const pinnedBaseCommit: string =
        replacement?.worktree?.baseCommit ??
        (await resolveVisibleProjectBase(
          gitSource(),
          resolvedBranchBase ?? ctx.project.mainBranch,
        ));

      baseCommit = pinnedBaseCommit;
      if (input.retryClaim) {
        await allocateAgentRetryWorktree(db, input.retryClaim, {
          runId,
          projectId: input.projectId,
          repositoryPath: repoPath,
          path: worktreePath,
          branch,
          baseCommit: pinnedBaseCommit,
        });
      } else {
        await addWorktree({
          projectRepoPath: repoPath,
          worktreePath,
          branch,
          startPoint: pinnedBaseCommit,
          provenance: {
            version: 2,
            runId,
            parentRepoPath: repoPath,
            projectId: ctx.project.id,
            branch,
            workspaceKind: "agent",
            createdAt: new Date().toISOString(),
          },
        });
      }
      allocatedWorktree = true;
    }
  }

  return {
    worktreePath,
    branch,
    baseCommit,
    resolvedBranchBase,
    reuseSharedTree,
    allocatedWorktree,
    workspaceInputs,
    addressedInputs,
  };
}
