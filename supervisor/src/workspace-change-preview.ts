import type {
  WorkspaceChangePreview,
  WorkspaceChangeQuery,
  WorkspacePreviewReason,
} from "../../runtime/workspace-change-preview";
import type { HostState } from "./host-state";

import { realpath } from "node:fs/promises";

import {
  boundedGitPreviewOutput,
  readGitChangePreview,
} from "../../runtime/workspace-change-preview";

import { isSupervisorError, SupervisorError } from "./types";
import { withPreparedGitIndex } from "./workspace-git-index";
import {
  executeWorkspaceGit,
  executeWorkspaceGitBytes,
} from "./workspace-source";
import {
  loadPreparedWorkspace,
  observePreparedGitHead,
} from "./workspace-status";

/** Read the immutable dirty tree and verify the selected generation and fence around it. */
export async function readOwnedWorkspaceChangePreview(
  state: HostState,
  handle: string,
  query: WorkspaceChangeQuery,
): Promise<WorkspaceChangePreview | null> {
  const { generation, base, ...selection } = query;
  const owned = loadPreparedWorkspace(state, handle, generation);

  if (!owned) return null;
  const { workspace } = owned;
  const fence = state.getFence(workspace.runId);
  const fail = (reason: WorkspacePreviewReason): never => {
    throw new SupervisorError(
      reason === "stale_source" ? "FENCED" : "PRECONDITION",
      "The requested workspace preview is unavailable",
      { details: { reason } },
    );
  };

  if (!fence || workspace.kind !== "git_worktree")
    return fail("resource_unavailable");

  const deadline = Date.now() + 10_000;
  const git = [
    "--no-optional-locks",
    "--no-replace-objects",
    "-C",
    workspace.realPath,
  ];

  try {
    if ((await realpath(workspace.realPath)) !== workspace.realPath)
      return fail("stale_source");
    const head = await observePreparedGitHead(workspace);

    await executeWorkspaceGit([
      ...git,
      "merge-base",
      "--is-ancestor",
      base,
      head.commit,
    ]);
    const tree = await withPreparedGitIndex(
      workspace,
      git,
      async (indexFile) => {
        await executeWorkspaceGitBytes([...git, "add", "-A", "--", "."], {
          indexFile,
          timeout: 4000,
        });

        return (
          await executeWorkspaceGitBytes([...git, "write-tree"], {
            indexFile,
            timeout: 4000,
          })
        )
          .toString("utf8")
          .trim();
      },
    );
    const preview = await readGitChangePreview(
      {
        workspaceId: handle,
        identity: [generation, fence.assignmentId, fence.epoch, head.commit],
        base,
        tree,
        fail,
        git: async (args, max) => {
          const remaining = deadline - Date.now();

          if (remaining <= 0) return fail("stale_source");

          return boundedGitPreviewOutput(
            () =>
              executeWorkspaceGitBytes([...git, ...args], {
                timeout: Math.min(remaining, 4000),
                maxBuffer: max + 1,
              }),
            max,
          );
        },
      },
      selection,
    );
    const current = state.getFence(workspace.runId);
    const verified = await observePreparedGitHead(workspace);

    if (
      !loadPreparedWorkspace(state, handle, generation) ||
      current?.assignmentId !== fence.assignmentId ||
      current.epoch !== fence.epoch ||
      verified.commit !== head.commit ||
      verified.ref !== head.ref
    )
      return fail("stale_source");

    return preview;
  } catch (error) {
    if (isSupervisorError(error)) throw error;
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      return fail("workspace_released");

    return fail("stale_source");
  }
}
