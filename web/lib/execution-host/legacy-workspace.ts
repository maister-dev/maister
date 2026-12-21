import { MaisterError } from "@/lib/errors";

export type LegacyWorkspacePaths = {
  worktreePath: string;
  parentRepoPath: string;
};

type NarrowedLegacyFields<T> = LegacyWorkspacePaths &
  (T extends { projectId: string | null } ? { projectId: string } : unknown) &
  (T extends { branch: string | null } ? { branch: string } : unknown);

export function requireFlowWorktree(worktreePath: string | undefined): string {
  if (worktreePath) return worktreePath;

  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "This Flow operation needs an addressed workspace implementation",
    { details: { reason: "workspace_protocol_unsupported" } },
  );
}

export function hasLegacyWorkspacePaths<
  T extends {
    worktreePath: string | null;
    parentRepoPath: string | null;
    projectId?: string | null;
    branch?: string | null;
  },
>(workspace: T): workspace is T & NarrowedLegacyFields<T> {
  return (
    typeof workspace.worktreePath === "string" &&
    typeof workspace.parentRepoPath === "string" &&
    (!("projectId" in workspace) || typeof workspace.projectId === "string") &&
    (!("branch" in workspace) || typeof workspace.branch === "string")
  );
}

export function requireLegacyWorkspacePaths<
  T extends {
    worktreePath: string | null;
    parentRepoPath: string | null;
    projectId?: string | null;
    branch?: string | null;
  },
>(workspace: T): T & NarrowedLegacyFields<T> {
  if (!hasLegacyWorkspacePaths(workspace)) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The operation needs a workspace on its owning supervisor",
      { details: { reason: "workspace_protocol_unsupported" } },
    );
  }

  return workspace;
}
