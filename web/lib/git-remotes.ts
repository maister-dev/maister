import "server-only";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import * as schemaModule from "@/lib/db/schema";
import { SourceInspectionError } from "@/lib/source-availability";
import { MaisterError } from "@/lib/errors";
import { detectProvider, redactUrl, validateUrl } from "@/lib/repo-source";
import {
  fetchRemote,
  getRemoteUrl,
  GitPushRejectedError,
  listRemoteUrls,
  pullRemote,
  pushBranch,
  remoteAdd,
  remoteRemove,
  remoteSetUrl,
} from "@/lib/worktree";

// FIXME(any): dual drizzle-orm peer-dep variants (matches route usage).
const { projects } = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "git-remotes",
  level: process.env.LOG_LEVEL ?? "info",
});

const ORIGIN = "origin";

export type RemoteItem = { name: string; url: string };

export type RemotesProject = {
  id: string;
  repoPath: string;
};

export type RemoteActionResult = { ok: true; warning?: string };

export type ObservedRemotesProject = RemotesProject & {
  repoUrl: string | null;
  executionHostSourceRevision: bigint;
};

function localProject(project: RemotesProject) {
  return and(
    eq(projects.id, project.id),
    eq(projects.sourceKind, "local"),
    eq(projects.repoPath, project.repoPath),
    isNull(projects.archivedAt),
  );
}

function originCache(url: string | null) {
  return url === null
    ? { repoUrl: null, provider: null }
    : { repoUrl: redactUrl(url), provider: detectProvider(url) };
}

async function writeLocalOrigin(
  db: any,
  project: RemotesProject,
  url: string | null,
): Promise<void> {
  const changed = await db
    .update(projects)
    .set(originCache(url))
    .where(localProject(project))
    .returning({ id: projects.id });

  if (!changed.length)
    throw new MaisterError("CONFLICT", "Local project source changed");
  log.info(
    { projectId: project.id, originPresent: url !== null },
    "local origin updated",
  );
}

// List with every URL credential-redacted (live from git).
export async function listProjectRemotes(
  repoPath: string,
): Promise<RemoteItem[]> {
  const rows = await listRemoteUrls(repoPath);

  return rows.map((r) => ({ name: r.name, url: redactUrl(r.url) }));
}

export async function addProjectRemote(opts: {
  db: any;
  project: RemotesProject;
  name: string;
  url: string;
}): Promise<void> {
  validateUrl(opts.url);
  await remoteAdd({
    projectRepoPath: opts.project.repoPath,
    name: opts.name,
    url: opts.url,
  });

  if (opts.name === ORIGIN) {
    await writeLocalOrigin(opts.db, opts.project, opts.url);
  }
}

export async function setProjectRemoteUrl(opts: {
  db: any;
  project: RemotesProject;
  name: string;
  url: string;
}): Promise<void> {
  validateUrl(opts.url);
  await remoteSetUrl({
    projectRepoPath: opts.project.repoPath,
    name: opts.name,
    url: opts.url,
  });

  if (opts.name === ORIGIN) {
    await writeLocalOrigin(opts.db, opts.project, opts.url);
  }
}

export async function removeProjectRemote(opts: {
  db: any;
  project: RemotesProject;
  name: string;
}): Promise<void> {
  await remoteRemove({
    projectRepoPath: opts.project.repoPath,
    name: opts.name,
  });

  if (opts.name === ORIGIN) {
    await writeLocalOrigin(opts.db, opts.project, null);
  }
}

// [FIX] Codex F2: only a GENUINE push/fetch failure on an EXISTING remote is an
// advisory — a non-fast-forward rejection or a network/auth EXECUTOR_UNAVAILABLE.
// Validation failures (bad name/branch → PRECONDITION) and an unknown remote MUST
// surface as 409, per the OpenAPI contract — they are NOT advisories.
function isAdvisoryGitError(err: unknown): err is MaisterError {
  return (
    err instanceof GitPushRejectedError ||
    (err instanceof MaisterError && err.code === "EXECUTOR_UNAVAILABLE")
  );
}

// [FIX] Codex F2: reject an action on an unconfigured remote with 409. getRemoteUrl
// validates the name (remoteNameSchema → PRECONDITION) and returns null when the
// remote is not configured — both map to 409, never an advisory "success".
async function assertRemoteExists(
  project: RemotesProject,
  name: string,
): Promise<void> {
  const url = await getRemoteUrl({ projectRepoPath: project.repoPath, name });

  if (url === null) {
    throw new MaisterError("PRECONDITION", `unknown remote: ${name}`);
  }
}

// Push / fetch / set-upstream reuse host-ambient auth. A genuine failure on a
// known remote (non-fast-forward / network / auth) is an advisory; there is no
// DB state to roll back. Bad input / unknown remote propagates as PRECONDITION.
export async function pushProjectRemote(opts: {
  project: RemotesProject;
  name: string;
  branch: string;
  setUpstream?: boolean;
}): Promise<RemoteActionResult> {
  await assertRemoteExists(opts.project, opts.name);

  try {
    await pushBranch({
      projectRepoPath: opts.project.repoPath,
      remote: opts.name,
      branch: opts.branch,
      setUpstream: opts.setUpstream,
    });

    return { ok: true };
  } catch (err) {
    if (isAdvisoryGitError(err)) {
      log.warn(
        { projectId: opts.project.id, warning: err.message },
        "push failed (advisory)",
      );

      return { ok: true, warning: err.message };
    }
    throw err;
  }
}

export async function fetchProjectRemote(opts: {
  project: RemotesProject;
  name: string;
}): Promise<RemoteActionResult> {
  await assertRemoteExists(opts.project, opts.name);

  try {
    await fetchRemote({
      projectRepoPath: opts.project.repoPath,
      name: opts.name,
    });

    return { ok: true };
  } catch (err) {
    if (isAdvisoryGitError(err)) {
      log.warn(
        { projectId: opts.project.id, warning: err.message },
        "fetch failed (advisory)",
      );

      return { ok: true, warning: err.message };
    }
    throw err;
  }
}

export async function pullProjectRemote(opts: {
  project: RemotesProject;
  name: string;
  branch: string;
}): Promise<RemoteActionResult> {
  await assertRemoteExists(opts.project, opts.name);
  await pullRemote({
    projectRepoPath: opts.project.repoPath,
    name: opts.name,
    branch: opts.branch,
  });

  return { ok: true };
}

// An inspection may only repair the exact local source it observed.
export async function reconcileOriginRepoUrl(opts: {
  db: any;
  project: ObservedRemotesProject;
}): Promise<string | null> {
  const { project, db } = opts;
  const fields = {
    projectId: project.id,
    revision: project.executionHostSourceRevision.toString(),
  };
  let raw: string | null;

  try {
    raw = await getRemoteUrl({
      projectRepoPath: project.repoPath,
      name: ORIGIN,
    });
  } catch (error) {
    log.warn(
      {
        ...fields,
        category:
          error instanceof SourceInspectionError
            ? error.category
            : "unavailable",
        complete: false,
        cleared: false,
      },
      "origin inspection failed",
    );
    throw error;
  }

  const cache = originCache(raw);
  if (cache.repoUrl === project.repoUrl) return cache.repoUrl;

  const changed = await db
    .update(projects)
    .set(cache)
    .where(
      and(
        localProject(project),
        eq(
          projects.executionHostSourceRevision,
          project.executionHostSourceRevision,
        ),
        project.repoUrl === null
          ? isNull(projects.repoUrl)
          : eq(projects.repoUrl, project.repoUrl),
      ),
    )
    .returning({ id: projects.id });

  if (!changed.length) {
    throw new MaisterError(
      "CONFLICT",
      "Source changed during origin inspection",
    );
  }
  log.info(
    {
      ...fields,
      category: raw === null ? "verified_absent" : "available",
      complete: true,
      cleared: raw === null,
    },
    "origin cache reconciled",
  );

  return cache.repoUrl;
}
