import "server-only";

import type { Db } from "@/lib/execution-host/db";

import pino from "pino";

import { requireProjectAction } from "@/lib/authz";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import {
  remoteFilePreview,
  remoteRepositorySelection,
  repositoryUnavailable,
} from "@/lib/execution-host/project-repository-view";
import { workbenchMaxFileBytes } from "@/lib/instance-config";
import { requireLocalProjectPath } from "@/lib/project-source";
import { getRunDetail } from "@/lib/queries/run";
import { resolveVisibleProjectBase } from "@/lib/scratch-runs/project-git-visibility";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { readBlob, repoRelPathSchema } from "@/lib/worktree";

type RemoteRepositorySelection = Awaited<
  ReturnType<typeof remoteRepositorySelection>
>;
type BlobResult = Awaited<ReturnType<typeof readBlob>>;

const repoLog = pino({
  name: "repo-files-panel",
  level: process.env.LOG_LEVEL ?? "info",
});

const runLog = pino({
  name: "run-file-pane",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ProjectRepoFilePaneResult = {
  remote: RemoteRepositorySelection | null;
  revision: string | null | undefined;
  fileState:
    | { kind: "none" }
    | { kind: "load_error" }
    | { kind: "invalid_path" }
    | { kind: "blob"; blob: BlobResult };
};

export async function readAuthorizedProjectRepoFile(
  input: {
    slug: string;
    projectId: string;
    repoPath: string | null;
    currentRef: string;
    file: string | null;
  },
  db: Db = getDb(),
): Promise<ProjectRepoFilePaneResult> {
  const { slug, projectId, repoPath, currentRef, file } = input;
  const { user } = await requireProjectAction(projectId, "readRepoFiles");

  const unavailable = (error: unknown): null => {
    if (!repositoryUnavailable(error)) throw error;
    repoLog.warn(
      { projectId, view: "repo", available: false },
      "repository view unavailable",
    );

    return null;
  };

  const remote =
    repoPath === null && currentRef
      ? await remoteRepositorySelection(db, {
          actorId: user.id,
          projectId,
          branch: currentRef,
        }).catch(unavailable)
      : null;

  const revision =
    repoPath !== null && currentRef
      ? await resolveVisibleProjectBase(
          { db, projectId, repoPath, viewerUserId: user.id },
          currentRef,
        ).catch(unavailable)
      : remote?.commit;

  if (file === null) {
    return { remote, revision, fileState: { kind: "none" } };
  }

  if (!revision) {
    return { remote, revision, fileState: { kind: "load_error" } };
  }

  if (!repoRelPathSchema.safeParse(file).success) {
    repoLog.warn({ slug, projectId, revision }, "repository file unavailable");

    return { remote, revision, fileState: { kind: "invalid_path" } };
  }

  const maxBytes = workbenchMaxFileBytes();
  const blob =
    repoPath !== null
      ? await readBlob({
          repo: repoPath,
          ref: revision,
          path: file,
          maxBytes,
        })
      : remote
        ? await remoteFilePreview(db, remote, file, maxBytes).catch(unavailable)
        : null;

  if (!blob) {
    return { remote, revision, fileState: { kind: "load_error" } };
  }

  return { remote, revision, fileState: { kind: "blob", blob } };
}

export type RunFilePaneReadResult<Pane> =
  | { kind: "empty" }
  | { kind: "not_found" }
  | { kind: "source_unavailable" }
  | { kind: "invalid_path" }
  | { kind: "remote_unavailable" }
  | { kind: "ready"; pane: Pane };

export async function readAuthorizedRunFilePane<Pane>(
  input: {
    runId: string;
    file: string | null;
    preparePane: (blob: BlobResult, path: string) => Promise<Pane>;
  },
  db: Db = getDb(),
): Promise<RunFilePaneReadResult<Pane>> {
  const { runId, file } = input;

  if (file === null) return { kind: "empty" };

  const detail = await getRunDetail(runId);

  if (!detail) return { kind: "not_found" };

  // Auth BEFORE any read; projectId is server-derived from the run row.
  const { user } = await requireProjectAction(
    detail.projectId,
    "readRepoFiles",
  );
  const recipient = { kind: "user" as const, userId: user.id };

  const authorizeScratchRead = async (): Promise<boolean> => {
    if (detail.runKind !== "scratch") return true;
    try {
      await authorizeProjectScratchRun(db, runId, user.id, "readRepoFiles");

      return true;
    } catch (error) {
      if (isRunUnavailableError(error)) return false;
      throw error;
    }
  };

  try {
    if (!(await authorizeScratchRead())) return { kind: "not_found" };
    await assertRunKnowledgeDisclosure(db, recipient, runId);
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return { kind: "source_unavailable" };
    throw error;
  }

  if (detail.agentKind === "operational") return { kind: "empty" };

  // repoRelPathSchema BEFORE readBlob: never disclose the rejected path.
  if (!repoRelPathSchema.safeParse(file).success) {
    runLog.warn({ runId, projectId: detail.projectId }, "invalid ?file= path");

    return { kind: "invalid_path" };
  }

  if (detail.addressedCheckout || !detail.worktreePath) {
    return { kind: "remote_unavailable" };
  }

  const blob = await readBlob({
    repo: requireLocalProjectPath(
      detail.worktreePath,
      "components/runs/run-file-pane",
    ),
    ref: detail.branch,
    path: file,
    maxBytes: workbenchMaxFileBytes(),
  });

  // Rendering can suspend (e.g. loading a syntax highlighter). Recheck *after*
  // it completes so neither rendered content nor clipboard bytes escape on loss
  // of source or scratch access.
  const pane = await input.preparePane(blob, file);

  try {
    await assertRunKnowledgeDisclosure(db, recipient, runId);
  } catch (error) {
    if (isRunKnowledgeUnavailable(error)) return { kind: "source_unavailable" };
    throw error;
  }
  if (!(await authorizeScratchRead())) return { kind: "not_found" };

  return { kind: "ready", pane };
}
