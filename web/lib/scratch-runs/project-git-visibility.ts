import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, is, isNotNull, or, sql } from "drizzle-orm";
import { NodePgTransaction } from "drizzle-orm/node-postgres";
import pino from "pino";

import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";

import { canReadScratchBranchGit } from "./branch-git-disclosure";

import { runs, scratchRuns, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { runIdVisibleToViewerSql } from "@/lib/scratch-runs/visibility-sql";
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
const RAW_COMMIT_OID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/iu;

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
  const lower = trimmed.toLowerCase();
  const branch = lower.startsWith("refs/heads/")
    ? trimmed.slice("refs/heads/".length)
    : trimmed;
  const branchLower = branch.toLowerCase();
  if (
    branch.length === 0 ||
    branchLower === "head" ||
    branchLower.startsWith("refs/") ||
    branchLower.startsWith("remotes/") ||
    RAW_COMMIT_OID.test(branch)
  ) {
    return null;
  }
  if (!isWorkspaceSourceRef(`refs/heads/${branch}`)) {
    return null;
  }

  return branch;
}

type BranchAccess = Readonly<{
  byExact: ReadonlyMap<string, boolean>;
  deniedLower: ReadonlySet<string>;
}>;

async function readScratchBranchAccess({
  db,
  projectId,
  viewerUserId,
}: ProjectBranchScope): Promise<BranchAccess> {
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
  const byExact = new Map<string, boolean>();
  const deniedLower = new Set<string>();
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
      if (branch !== null) {
        const nextVisible = (byExact.get(branch) ?? true) && visible;

        byExact.set(branch, nextVisible);
        if (!nextVisible) deniedLower.add(branch.toLowerCase());
      }
    }
  }

  return { byExact, deniedLower };
}

function isManagedBranchName(branch: string): boolean {
  const lower = branch.toLowerCase();

  return (
    lower.startsWith(PRIVATE_SCRATCH_BRANCH_PREFIX) ||
    lower.startsWith(ARCHIVE_BRANCH_PREFIX)
  );
}

function stripBranchRefPrefix(ref: string): string {
  const lower = ref.toLowerCase();

  if (lower.startsWith("refs/heads/")) {
    return ref.slice("refs/heads/".length);
  }
  if (lower.startsWith("refs/remotes/") || lower.startsWith("remotes/")) {
    const afterRemotes = lower.startsWith("refs/remotes/")
      ? ref.slice("refs/remotes/".length)
      : ref.slice("remotes/".length);
    const slash = afterRemotes.indexOf("/");

    return slash === -1 ? "" : afterRemotes.slice(slash + 1);
  }

  return ref;
}

function branchNameAllowed(candidate: string, access: BranchAccess): boolean {
  if (access.deniedLower.has(candidate.toLowerCase())) return false;
  if (access.byExact.get(candidate) === true) return true;

  return !isManagedBranchName(candidate);
}

function branchCanBeRead(branch: string, access: BranchAccess): boolean {
  const normalized = stripBranchRefPrefix(branch);

  if (normalized.length === 0) return false;
  if (!branchNameAllowed(normalized, access)) return false;

  // Short remote-tracking names (`<remote>/<branch>`) and multi-slash remote
  // names (`refs/remotes/team/origin/<branch>` or `remotes/origin/<branch>`)
  // must not bypass private or managed branch filters.
  let slash = normalized.indexOf("/");

  while (slash > 0) {
    const withoutRemote = normalized.slice(slash + 1);

    if (withoutRemote.length > 0 && !branchNameAllowed(withoutRemote, access)) {
      return false;
    }
    slash = normalized.indexOf("/", slash + 1);
  }

  return true;
}

/** Shared source-branch filter for both local and addressed branch discovery. */
export async function filterVisibleProjectBranchNames(
  scope: ProjectBranchScope & Readonly<{ refs: readonly string[] }>,
): Promise<string[]> {
  const access = await readScratchBranchAccess(scope);

  return scope.refs
    .map(stripBranchRefPrefix)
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
  const localName = ref.replace(/^(?:refs\/)?(?:heads|tags)\//iu, "");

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
    currentAccess.deniedLower.size === 0 &&
    branches.every((branch) => branchCanBeRead(branch, currentAccess))
  )
    return commit;

  unavailableBase(project);
}
