import "server-only";
import type { Db } from "./db";
import type { RepositoryReader } from "./repository-read-authority";
import type { LaunchSourceHost } from "@/lib/tasks/launch-source-authority";
import type { RepoBlobResult, RepoTreeEntry } from "@/lib/worktree";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";
import { GIT_OBJECT_ID } from "../../../runtime/wait-head";
import { isWorkspaceSourceRef } from "../../../runtime/workspace-prepare";
import {
  executionHostProjectGrants as grants,
  projects,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { lockProjectRepositoryReadGrant } from "@/lib/project-action-authority";
import {
  listVisibleProjectBranches,
  assertAddressedScratchBaseVisible,
  filterVisibleProjectBranchNames,
} from "@/lib/scratch-runs/project-git-visibility";
import {
  assertLaunchSourceHostCurrent,
  launchSourceHostIds,
  readLaunchSourceHost,
} from "@/lib/tasks/launch-source-authority";
import { transportForSelectedHostId } from "./default-transport";
import { readProjectBlob, readProjectPage } from "./repository-read";
import { invalidRepositoryReply, revoked } from "./repository-read-authority";
import {
  listAddressedWorkspaceRefs,
  resolveAddressedWorkspaceRevision,
} from "./workspace-preparation";

const log = pino({ name: "project-repository-view" });
type View = Readonly<{ projectId: string; actorId: string; hostId?: string }>;
type Branches = View &
  Readonly<{ viewerUserId: string | null; cursor?: string }>;

function unavailable(): never {
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "Repository source is unavailable",
    { details: { reason: "source_unavailable" } },
  );
}

export function repositoryUnavailable(error: unknown): boolean {
  return (
    isMaisterError(error) &&
    (["EXECUTOR_UNAVAILABLE", "ACP_PROTOCOL"].includes(error.code) ||
      [
        "project_binding_changed",
        "project_binding_required",
        "project_git_source_unavailable",
        "source_limit_exceeded",
      ].includes(String(error.details?.reason)))
  );
}

export async function browseProjectBranches(
  db: Db,
  view: View & { repoPath: string | null },
): Promise<string[]> {
  const { projectId, actorId, repoPath } = view;
  try {
    if (repoPath === null)
      return (
        await visibleRemoteBranches(db, {
          projectId,
          actorId,
          viewerUserId: actorId,
        })
      ).branches;
    if (
      !(await db.transaction((tx) =>
        lockProjectRepositoryReadGrant(tx, projectId, actorId),
      ))
    )
      revoked();
    return await listVisibleProjectBranches({
      db,
      projectId,
      repoPath,
      viewerUserId: actorId,
    });
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") throw error;
    if (repoPath === null && !repositoryUnavailable(error)) throw error;
    log.warn(
      {
        projectId,
        view: "repo",
        available: false,
        code: isMaisterError(error) ? error.code : "GIT",
      },
      "repository branches unavailable",
    );
    return [];
  }
}

async function authorize(
  db: Db,
  view: View,
  prior?: LaunchSourceHost,
): Promise<LaunchSourceHost> {
  const { projectId, actorId } = view;
  if (!(await lockProjectRepositoryReadGrant(db, projectId, actorId)))
    revoked();
  return projectRepositoryHost(db, view, prior);
}

async function projectRepositoryHost(
  db: Db,
  view: Pick<View, "projectId" | "hostId">,
  prior?: LaunchSourceHost,
): Promise<LaunchSourceHost> {
  const { projectId } = view;
  const [project] = await db
    .select({
      preferred: projects.defaultExecutionHostId,
      automatic: projects.executionHostAutoPlacement,
      kind: projects.sourceKind,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));
  if (!project) revoked();
  let hostId = view.hostId ?? project.preferred;
  if (!hostId && project.automatic) {
    const candidates = await launchSourceHostIds(db, projectId, {
      kind: "anyEligible",
    });
    if (prior) {
      if (!candidates.includes(prior.hostId)) unavailable();
      await assertLaunchSourceHostCurrent(db, projectId, prior);
      return prior;
    }
    for (const candidate of candidates) {
      try {
        const source = await readLaunchSourceHost(db, projectId, candidate);
        if (project.kind === "remote" && !source.binding) continue;
        return source;
      } catch (error) {
        if (!repositoryUnavailable(error)) throw error;
      }
    }
    unavailable();
  }
  if (!hostId) {
    const bound = await db
      .select({ id: grants.hostId })
      .from(grants)
      .where(and(eq(grants.projectId, projectId), isNull(grants.revokedAt)))
      .limit(2);
    if (bound.length !== 1) unavailable();
    hostId = bound[0].id;
  }
  if (prior) {
    if (prior.hostId !== hostId) unavailable();
    await assertLaunchSourceHostCurrent(db, projectId, prior);
    return prior;
  }
  const source = await readLaunchSourceHost(db, projectId, hostId);
  if (project.kind === "remote" && !source.binding) unavailable();
  return source;
}

function advance(
  seen: Set<string>,
  cursor?: string | null,
): string | undefined {
  if (cursor == null) return;
  if (!cursor || seen.has(cursor)) invalidRepositoryReply();
  seen.add(cursor);
  return cursor;
}

// Never publish a partial catalog on a failed page, or a cursor derived from
// the name of a private branch. Filter against the final access snapshot.
export async function visibleRemoteBranches(db: Db, view: Branches) {
  const { projectId, viewerUserId } = view;
  if (viewerUserId !== null && viewerUserId !== view.actorId) revoked();
  const source = await db.transaction((tx) => authorize(tx, view));
  const transport = await transportForSelectedHostId(db, source.hostId);
  const refs = new Set<string>();
  const seen = new Set<string>();
  let cursor = view.cursor;
  if (cursor) seen.add(cursor);
  do {
    if (cursor) await db.transaction((tx) => authorize(tx, view, source));
    const page = await listAddressedWorkspaceRefs(projectId, cursor, transport);
    if (
      page.refs.length > 100 ||
      page.refs.some((ref) => !isWorkspaceSourceRef(ref))
    )
      invalidRepositoryReply();
    for (const ref of page.refs) refs.add(ref);
    cursor = advance(seen, page.nextCursor);
    if (cursor && seen.size >= 50) unavailable();
  } while (cursor);
  const branches = await db.transaction(async (tx) => {
    await authorize(tx, view, source);
    return filterVisibleProjectBranchNames({
      db: tx,
      projectId,
      viewerUserId,
      refs: [...refs],
    });
  });
  log.debug(
    {
      projectId,
      hostId: source.hostId,
      view: "branches",
      pages: 1 + seen.size,
      available: true,
    },
    "repository branches verified",
  );
  return { hostId: source.hostId, branches };
}

export async function launchBranches(
  db: Db,
  view: View & { repoPath: string | null; addressed: boolean; cursor?: string },
) {
  const { projectId, actorId, hostId, repoPath } = view;
  try {
    if (!hostId && (view.addressed || repoPath === null)) unavailable();
    const branches = hostId
      ? (
          await visibleRemoteBranches(db, {
            projectId,
            actorId,
            hostId,
            viewerUserId: null,
            cursor: view.cursor,
          })
        ).branches
      : await localLaunchBranches(db, projectId, actorId, repoPath);
    return {
      branches,
      branchesNextCursor: null,
      branchesUnavailable: branches.length === 0,
    };
  } catch (error) {
    if (!repositoryUnavailable(error)) throw error;
    log.warn(
      {
        projectId,
        hostId,
        view: "launch",
        cursorPresent: !!view.cursor,
        available: false,
        code: isMaisterError(error) ? error.code : undefined,
      },
      "launch branches unavailable",
    );
    return {
      branches: [],
      branchesNextCursor: null,
      branchesUnavailable: true,
    };
  }
}

async function localLaunchBranches(
  db: Db,
  projectId: string,
  actorId: string,
  repoPath: string | null,
): Promise<string[]> {
  if (repoPath === null) unavailable();
  if (
    !(await db.transaction((tx) =>
      lockProjectRepositoryReadGrant(tx, projectId, actorId),
    ))
  )
    revoked();
  return listVisibleProjectBranches({
    db,
    projectId,
    repoPath,
    viewerUserId: null,
  });
}

export async function remoteRepositorySelection(
  db: Db,
  view: View &
    Readonly<{ branch: string; commit?: string; visibility?: "shared" }>,
): Promise<RepositoryReader> {
  const { revision } = await observeRemoteRepositoryRevision(db, view);
  return { ...revision, actorId: view.actorId };
}

export async function observeRemoteRepositoryRevision(
  db: Db,
  view:
    | (View & { branch: string; commit?: string; visibility?: "shared" })
    | {
        projectId: string;
        actorId: null;
        hostId?: string;
        branch: string;
        visibility: "shared";
        commit?: string;
      },
) {
  const { projectId, actorId, branch, commit } = view;
  if (commit !== undefined && !GIT_OBJECT_ID.test(commit))
    throw new MaisterError("CONFIG", "Invalid repository revision");
  const check = async (tx: Db, prior?: LaunchSourceHost) => {
    const source =
      view.actorId === null
        ? await projectRepositoryHost(tx, view, prior)
        : await authorize(tx, view, prior);
    if (!source.binding) unavailable();
    const name = await assertAddressedScratchBaseVisible({
      db: tx,
      projectId,
      viewerUserId: view.visibility === "shared" ? null : actorId,
      baseBranch: branch,
    });
    return { source, ref: "refs/heads/" + name };
  };
  const { source, ref } = await db.transaction((tx) => check(tx));
  const { hostId } = source;
  const observed = await resolveAddressedWorkspaceRevision(
    projectId,
    ref,
    commit,
    await transportForSelectedHostId(db, hostId),
  );
  const verify = async (tx: Db): Promise<void> => {
    await check(tx, source);
  };
  await db.transaction(verify);
  return {
    revision: { projectId, hostId, ref, commit: commit ?? observed.commit },
    tipCommit: observed.commit,
    verify,
  };
}

export async function remoteDirectoryPage(
  db: Db,
  pin: RepositoryReader,
  path: string,
) {
  const entries: RepoTreeEntry[] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    const page = await readProjectPage(db, {
      ...pin,
      operation: "listRepositoryTree",
      ...(path ? { path } : {}),
      ...(cursor ? { cursor } : {}),
    });
    for (const entry of page.entries) {
      if (!("kind" in entry)) invalidRepositoryReply();
      entries.push({
        name: entry.name,
        type: entry.kind === "tree" ? "dir" : "file",
      });
    }
    cursor = advance(seen, page.cursor);
    if (cursor && seen.size >= 50) unavailable();
  } while (cursor);
  entries.sort((a, b) =>
    a.type === b.type
      ? a.name < b.name
        ? -1
        : a.name > b.name
          ? 1
          : 0
      : a.type === "dir"
        ? -1
        : 1,
  );
  return { path, entries };
}

export async function remoteFilePreview(
  db: Db,
  pin: RepositoryReader,
  path: string,
  maxBytes: number,
): Promise<RepoBlobResult> {
  try {
    const bytes = await readProjectBlob(db, { ...pin, path, maxBytes });
    return bytes.includes(0)
      ? { kind: "binary" }
      : { kind: "text", content: bytes.toString("utf8") };
  } catch (error) {
    if (!isMaisterError(error)) throw error;
    if (
      error.details?.reason === "source_limit_exceeded" &&
      typeof error.details.size === "number"
    )
      return { kind: "too-large", size: error.details.size };
    if (error.details?.status === 404) return { kind: "not-found" };
    throw error;
  }
}
