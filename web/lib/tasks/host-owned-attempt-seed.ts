import "server-only";

import type { workspaces } from "@/lib/db/schema";
import type { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";

import { MaisterError } from "@/lib/errors";

export type CommittedAttemptSeed = Readonly<{ headSha: string; preservedSnapshotRef: string | null }>;

/** Code delivery hosts prepare detached worktrees. Only claim a preserved branch
 * for a branch checkout, and let launch resolution prove the exact commit. */
export function hostOwnedAttemptSeed(
  ws: Pick<typeof workspaces.$inferSelect, "branch" | "executionWorkspaceId" | "workspaceGeneration">,
  status: Awaited<ReturnType<typeof readAddressedWorkspaceStatus>>,
): CommittedAttemptSeed {
  if (status.workingTree === "dirty") {
    throw new MaisterError("PRECONDITION", "Preserve changes on the owning host before starting a new attempt", {
      details: { reason: "unpreserved_workspace_changes" },
    });
  }
  const head = status.workspace.observedCommit;
  if (
    status.workingTree !== "clean" ||
    status.workspace.mode !== "ownWorktree" ||
    (status.headState !== "detached" && status.headState !== "branch") ||
    status.workspace.handle !== ws.executionWorkspaceId ||
    status.workspace.generation !== ws.workspaceGeneration ||
    !head || (status.headState === "branch" && !ws.branch)
  ) {
    throw new MaisterError("PRECONDITION", "The owning host could not verify the original Run checkout", {
      details: { reason: "worktree_seed_unavailable" },
    });
  }
  return {
    headSha: head.toLowerCase(),
    preservedSnapshotRef: status.headState === "branch" ? `refs/heads/${ws.branch}` : null,
  };
}
