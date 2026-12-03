import type {
  WorkspaceChangePreview,
  WorkspaceChangeQuery,
  WorkspacePreviewReason,
} from "../../runtime/workspace-change-preview";
import type { HostState } from "./host-state";

import { realpath } from "node:fs/promises";

import {
  disableGitPreviewFilters,
  isolatedGitPreviewObjects,
} from "../../runtime/git-preview-objects";
import {
  boundedGitPreviewOutput,
  readGitChangePreview,
  publicRepositoryTreePaths,
  repositoryTreeArgs,
  REPOSITORY_TREE_MAX_BYTES,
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
    "-c",
    "core.splitIndex=false",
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
    const repositoryObjects = await executeWorkspaceGit(
      [...git, "rev-parse", "--path-format=absolute", "--git-path", "objects"],
      4000,
    );
    const disabledFilters = disableGitPreviewFilters(
      await executeWorkspaceGitBytes(
        [...git, "config", "--null", "--list", "--name-only"],
        { timeout: 4000 },
      ),
    );
    const preview = await withPreparedGitIndex(
      workspace,
      git,
      async (indexFile) => {
        const previewObjects = await isolatedGitPreviewObjects(
          indexFile,
          repositoryObjects,
        );

        await executeWorkspaceGitBytes(
          [...git, ...disabledFilters, "add", "-A", "--", "."],
          {
            indexFile,
            previewObjects,
            timeout: 4000,
          },
        );
        const tree = (
          await executeWorkspaceGitBytes([...git, "write-tree"], {
            indexFile,
            previewObjects,
            timeout: 4000,
          })
        )
          .toString("utf8")
          .trim();

        return readGitChangePreview(
          {
            workspaceId: handle,
            identity: [
              generation,
              fence.assignmentId,
              fence.epoch,
              head.commit,
            ],
            base,
            tree,
            fail,
            git: (args, max) => {
              const remaining = deadline - Date.now();

              if (remaining <= 0) return fail("stale_source");

              return boundedGitPreviewOutput(
                () =>
                  executeWorkspaceGitBytes([...git, ...args], {
                    previewObjects,
                    timeout: Math.min(remaining, 4000),
                    maxBuffer: max + 1,
                  }),
                max,
              );
            },
          },
          selection,
        );
      },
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

export async function readOwnedWorkspaceRepositoryFiles(
  state: HostState,
  handle: string,
  query: { generation: number; base: string },
): Promise<{ generation: number; baseCommit: string; paths: string[] } | null> {
  const { generation, base } = query;
  const owned = loadPreparedWorkspace(state, handle, generation);

  if (!owned || owned.workspace.kind !== "git_worktree") return null;
  const { workspace } = owned;
  const fence = state.getFence(workspace.runId);

  if (!fence) return null;
  const stale = () =>
    new SupervisorError("FENCED", "Workspace file catalog changed", {
      details: { reason: "stale_source" },
    });

  try {
    if ((await realpath(workspace.realPath)) !== workspace.realPath)
      throw stale();
    const head = await observePreparedGitHead(workspace);
    const git = [
      "--no-optional-locks",
      "--no-replace-objects",
      "-C",
      workspace.realPath,
    ];

    await executeWorkspaceGit([
      ...git,
      "merge-base",
      "--is-ancestor",
      base,
      head.commit,
    ]);
    const listing = await boundedGitPreviewOutput(
      () =>
        executeWorkspaceGitBytes([...git, ...repositoryTreeArgs(base)], {
          timeout: 4000,
          maxBuffer: REPOSITORY_TREE_MAX_BYTES + 1,
        }),
      REPOSITORY_TREE_MAX_BYTES,
    );

    if (listing.truncated)
      throw new SupervisorError(
        "PRECONDITION",
        "Workspace repository inventory exceeds its read limit",
        {
          details: { reason: "change_inventory_too_large" },
        },
      );
    const verified = await observePreparedGitHead(workspace);
    const current = state.getFence(workspace.runId);

    if (
      !loadPreparedWorkspace(state, handle, generation) ||
      current?.assignmentId !== fence.assignmentId ||
      current.epoch !== fence.epoch ||
      verified.commit !== head.commit ||
      verified.ref !== head.ref
    )
      throw stale();

    return {
      generation,
      baseCommit: base,
      paths: publicRepositoryTreePaths(listing.bytes),
    };
  } catch (error) {
    if (isSupervisorError(error)) throw error;
    throw stale();
  }
}
