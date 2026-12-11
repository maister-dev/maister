import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNotNull, or, sql } from "drizzle-orm";
import pino from "pino";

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
const ARCHIVE_BRANCH_PREFIX = "maister/archive/";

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

type ProjectGit = Readonly<{
  db: Db;
  projectId: string;
  repoPath: string;
  viewerUserId: string | null;
}>;

async function readScratchBranchAccess({
  db,
  projectId,
  viewerUserId,
}: ProjectGit): Promise<ReadonlyMap<string, boolean>> {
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
        eq(workspaces.ownershipKind, "legacy_path"),
        or(eq(runs.runKind, "scratch"), isNotNull(workspaces.archivedBranch)),
      ),
    );
  const access = new Map<string, boolean>();

  for (const row of rows) {
    const visible =
      row.visible &&
      (!row.source ||
        (await db.transaction((tx) =>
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

export async function listVisibleProjectBranches(
  project: ProjectGit,
): Promise<string[]> {
  const branches = await listBranches(project.repoPath, {
    includeRemotes: true,
  });
  const access = await readScratchBranchAccess(project);

  return branches.filter((name) => branchCanBeRead(name, access));
}

function unavailableBase(project: ProjectGit): never {
  log.debug(
    { projectId: project.projectId, viewerUserId: project.viewerUserId },
    "project Git base unavailable",
  );
  throw new MaisterError("PRECONDITION", "Git source is unavailable", {
    details: { reason: "project_git_source_unavailable" },
  });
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
