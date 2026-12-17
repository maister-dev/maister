import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { RepositoryReader } from "@/lib/execution-host/repository-read-authority";
import { observeRemoteRepositoryRevision } from "@/lib/execution-host/project-repository-view";
import { resolveBaseCommit } from "@/lib/worktree";

type Scope = Readonly<{
  projectId: string;
  repoPath: string | null;
  branch: string;
}>;
type Proof = Readonly<{
  commit: string;
  pin?: RepositoryReader;
  verify?: (tx: Db) => Promise<void>;
}>;

// Background admission verifies only a shared head. Repository content always
// requires a reader, including file evidence attached to a human assessment.
export async function qualificationSource(
  db: Db,
  scope: Scope,
  actorId?: string | null,
): Promise<Proof> {
  const { projectId, branch, repoPath } = scope;
  if (repoPath !== null)
    return {
      commit: await resolveBaseCommit({
        projectRepoPath: repoPath,
        baseRef: branch,
      }),
    };
  const { revision, verify } = await observeRemoteRepositoryRevision(db, {
    projectId,
    actorId: actorId ?? null,
    branch,
    visibility: "shared",
  });
  return {
    commit: revision.commit,
    verify,
    ...(actorId ? { pin: { ...revision, actorId } } : {}),
  };
}
