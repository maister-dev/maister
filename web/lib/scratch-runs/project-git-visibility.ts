import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, is, isNotNull, or, sql } from "drizzle-orm";
import { NodePgTransaction } from "drizzle-orm/node-postgres";
import pino from "pino";

import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";

import { canReadScratchBranchGit } from "./branch-git-disclosure";

import { runs, scratchRuns, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility";
import {
  hasTagContainingCommit,
  listBranches,
  resolveBaseCommit,
} from "@/lib/worktree";

const log = pino({
  name: "scratch-project-git",
  level: process.env.LOG_LEVEL ?? "info",
});

export const PRIVATE_SCRATCH_BRANCH_PREFIX = "maister/private-scratch/";
export const ARCHIVE_BRANCH_PREFIX = "maister/archive/";
const RAW_COMMIT_OID = /^[0-9a-f]{40}$/iu;

/** A project Git destination has no personal Scratch reader. */
export async function scratchGitIsShared(
  db: Db,
  runId: string,
): Promise<boolean> {
  const [run] = await db
    .select({
      shared: sql<boolean>`${runIdVisibleToViewerSql(runs.id, null)}`,
      source: scratchRuns.branchSourceRunId,
    })
    .from(runs)
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(eq(runs.id, runId));

  return (
    run?.shared === true &&
    (!run.source || (await canReadScratchBranchGit(db, runId, null)))
  );
}

type ProjectBranchScope = Readonly<{
  db: Db;
  projectId: string;
  viewerUserId: string | null;
}>;

type ProjectGit = ProjectBranchScope &
  Readonly<{
    repoPath: string;
  }>;

export function normalizeAddressedScratchSourceBranch(
  ref: string,
): string | null {
  const trimmed = ref.trim();
  if (trimmed.length === 0 || trimmed !== ref) return null;
  const branch = trimmed.startsWith("refs/heads/")
    ? trimmed.slice("refs/heads/".length)
    : trimmed;
  if (
    branch.length === 0 ||
    branch === "HEAD" ||
    branch.startsWith("refs/") ||
    RAW_COMMIT_OID.test(branch)
  ) {
    return null;
  }
  if (!isWorkspaceSourceRef(`refs/heads/${branch}`)) {
    return null;
  }

  return branch;
}

async function readScratchBranchAccess({
  db,
  projectId,
  viewerUserId,
}: ProjectBranchScope): Promise<ReadonlyMap<string, boolean>> {
  const rows = await db
    .select({
      runId: runs.id,
      runKind: runs.runKind,
      source: scratchRuns.branchSourceRunId,
      branch: workspaces.branch,
      archivedBranch: workspaces.archivedBranch,
      visible: sql<boolean>`${runIdVisibleToViewerSql(runs.id, viewerUserId)}`,
    })
    .from(runs)
    .innerJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(
      and(
        eq(runs.projectId, projectId),
        or(eq(runs.runKind, "scratch"), isNotNull(workspaces.archivedBranch)),
      ),
    );
  const access = new Map<string, boolean>();
  const inTx = is(db, NodePgTransaction);

  for (const row of rows) {
    const visible =
      row.visible &&
      (!row.source ||
        (inTx
          ? await canReadScratchBranchGit(db, row.runId, viewerUserId)
          : await db.transaction((tx) =>
              canReadScratchBranchGit(tx, row.runId, viewerUserId),
            )));
    const ownedBranches =
      row.runKind === "scratch"
        ? [
            row.branch,
            row.archivedBranch,
            `${ARCHIVE_BRANCH_PREFIX}${row.runId}`,
          ]
        : [row.archivedBranch];

    for (const branch of ownedBranches) {
      if (branch !== null)
        access.set(branch, (access.get(branch) ?? true) && visible);
    }
  }

  return access;
}

function branchCanBeRead(
  branch: string,
  access: ReadonlyMap<string, boolean>,
): boolean {
  return (
    access.get(branch) ??
    (!branch.startsWith(PRIVATE_SCRATCH_BRANCH_PREFIX) &&
      !branch.startsWith(ARCHIVE_BRANCH_PREFIX))
  );
}

/** Shared source-branch filter for both local and addressed branch discovery. */
export async function filterVisibleProjectBranchNames(
  scope: ProjectBranchScope & Readonly<{ refs: readonly string[] }>,
): Promise<string[]> {
  const access = await readScratchBranchAccess(scope);

  return scope.refs
    .map((ref) =>
      ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref,
    )
    .filter((name) => branchCanBeRead(name, access));
}

export async function listVisibleProjectBranches(
  project: ProjectGit,
): Promise<string[]> {
  const branches = await listBranches(project.repoPath, {
    includeRemotes: true,
  });

  return filterVisibleProjectBranchNames({
    db: project.db,
    projectId: project.projectId,
    viewerUserId: project.viewerUserId,
    refs: branches,
  });
}

function unavailableBase(project: ProjectBranchScope): never {
  log.debug(
    { projectId: project.projectId, viewerUserId: project.viewerUserId },
    "project Git base unavailable",
  );
  throw new MaisterError("PRECONDITION", "Git source is unavailable", {
    details: { reason: "project_git_source_unavailable" },
  });
}

/**
 * Authorize a submitted branch ref for addressed Scratch launch before probing
 * the selected supervisor and again inside the commit transaction.
 * `viewerUserId` is `null` for `project`-visible Runs (preventing private
 * branch publication) and the launching actor's ID for `private` Runs.
 */
export async function assertAddressedScratchBaseVisible(
  scope: ProjectBranchScope & Readonly<{ baseBranch: string }>,
): Promise<string> {
  const branch = normalizeAddressedScratchSourceBranch(scope.baseBranch);
  if (!branch) unavailableBase(scope);
  const access = await readScratchBranchAccess(scope);

  if (!branchCanBeRead(branch, access)) unavailableBase(scope);

  return branch;
}

/** Pin a local Git source after checking its ref and the commit that will reach the worktree. */
export async function resolveVisibleProjectBase(
  project: ProjectGit,
  ref: string,
  preferRemote?: string,
): Promise<string> {
  let commit: string;

  try {
    commit = await resolveBaseCommit({
      projectRepoPath: project.repoPath,
      baseRef: ref,
      preferRemote,
    });
  } catch (error) {
    if (isMaisterError(error) && error.code === "PRECONDITION")
      unavailableBase(project);
    throw error;
  }
  // An object ID, detached HEAD or ref alias may otherwise bypass the branch-name check.
  const containingBranches = await listBranches(project.repoPath, {
    includeRemotes: true,
    containsCommit: commit,
  });
  const access = await readScratchBranchAccess(project);
  const localName = ref.replace(/^(?:refs\/)?(?:heads|tags)\//u, "");

  if (!branchCanBeRead(localName, access)) unavailableBase(project);
  if (containingBranches.some((branch) => branchCanBeRead(branch, access)))
    return commit;

  // Tags can retain descendants of private heads, including after a managed
  // ref is removed. They do not supply independent publication authority.
  const [tagged, branches] = await Promise.all([
    hasTagContainingCommit(project.repoPath, commit),
    listBranches(project.repoPath, { includeRemotes: true }),
  ]);
  const currentAccess = await readScratchBranchAccess(project);

  if (
    tagged &&
    ![...currentAccess.values()].includes(false) &&
    branches.every((branch) => branchCanBeRead(branch, currentAccess))
  )
    return commit;

  unavailableBase(project);
}
