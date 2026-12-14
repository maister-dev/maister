import type { WorkspaceStatus } from "../../runtime/workspace-prepare";
import type { HostState, WorkspaceRow } from "./host-state";

import { realpath } from "node:fs/promises";
import { join } from "node:path";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";

import { SupervisorError } from "./types";
import { nativeGitPath, executeWorkspaceGit, executeWorkspaceGitBytes } from "./workspace-source";

export async function observePreparedGitHead(workspace: WorkspaceRow): Promise<{
  commit: string;
  ref: string;
}> {
  const identity = await executeWorkspaceGit([
    "--no-optional-locks",
    "-C",
    workspace.realPath,
    "rev-parse",
    "--path-format=absolute",
    "--show-toplevel",
    "--git-common-dir",
    "HEAD^{commit}",
    "--symbolic-full-name",
    "HEAD",
  ]);
  const [topLevel, commonPath, commit, ref, extra] = identity.split("\n");
  const commonDirectory = nativeGitPath(commonPath ?? "");

  if (
    extra !== undefined ||
    workspace.repoPath === null ||
    nativeGitPath(topLevel) !== workspace.realPath ||
    commonDirectory !== join(workspace.repoPath, ".git") ||
    (await realpath(commonDirectory)) !== commonDirectory ||
    !GIT_OBJECT_ID.test(commit) ||
    (ref !== "HEAD" && !ref.startsWith("refs/heads/"))
  )
    throw new SupervisorError("PRECONDITION", "The checkout identity changed");

  return { commit, ref };
}

export function loadPreparedWorkspace(
  state: HostState,
  handle: string,
  generation: number,
): {
  workspace: WorkspaceRow;
  mode: WorkspaceStatus["workspace"]["mode"];
} | null {
  const workspace = state.getWorkspace(handle);
  const execution = state.getWorkspaceExecutionState(handle);
  if (!workspace || workspace.releasedAt) return null;
  if (execution?.generation !== generation)
    throw new SupervisorError("FENCED", "Workspace generation has changed", {
      details: { reason: "stale_workspace_generation" },
    });
  const mode = execution.preparationMode;
  if (mode === null)
    throw new SupervisorError(
      "PRECONDITION",
      "Workspace preparation mode has no retained witness",
      {
        details: { reason: "workspace_rejected" },
      },
    );

  return { workspace, mode };
}

/** Inspect only the retained generation owned by this supervisor. */
export async function inspectWorkspace(
  state: HostState,
  handle: string,
  generation: number,
): Promise<WorkspaceStatus | null> {
  const prepared = loadPreparedWorkspace(state, handle, generation);
  if (!prepared) return null;
  const { workspace, mode } = prepared;
  const record = { handle, generation, mode };
  try {
    if ((await realpath(workspace.realPath)) !== workspace.realPath)
      throw new SupervisorError("PRECONDITION", "Workspace mount has changed");
    if (workspace.kind === "directory")
      return {
        workspace: { ...record, observedCommit: null },
        workingTree: "nonGit",
        headState: "nonGit",
      };

    const head = await observePreparedGitHead(workspace);
    const dirty = await executeWorkspaceGitBytes([
      "--no-optional-locks",
      "-C",
      workspace.realPath,
      "status",
      "--porcelain=v1",
      "--untracked-files=normal",
      "--ignore-submodules=none",
      "-z",
    ]).then((status) => status.byteLength > 0).catch((error: unknown) => {
      // A complete porcelain record proves dirty even if Git exceeded its
      // output budget before it could return the rest of the change list.
      if (
        error instanceof Error &&
        "code" in error && error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" &&
        "stdout" in error && Buffer.isBuffer(error.stdout) &&
        error.stdout.indexOf(0) > 3
      ) return true;
      throw error;
    });
    const verified = await observePreparedGitHead(workspace);
    if (head.commit !== verified.commit || head.ref !== verified.ref)
      throw new SupervisorError(
        "PRECONDITION",
        "Checkout HEAD moved during status inspection",
      );
    if (
      state.getWorkspace(handle)?.releasedAt !== null ||
      state.getWorkspaceExecutionState(handle)?.generation !== generation
    )
      throw new SupervisorError(
        "PRECONDITION",
        "Workspace ownership changed during status inspection",
      );

    return {
      workspace: { ...record, observedCommit: head.commit },
      workingTree: dirty ? "dirty" : "clean",
      headState: head.ref === "HEAD" ? "detached" : "branch",
    };
  } catch {
    // Git and filesystem errors can contain private paths. The wire response carries only the handle.
    throw new SupervisorError(
      "PRECONDITION",
      "The supervisor could not verify workspace status",
      {
        details: { reason: "workspace_rejected" },
      },
    );
  }
}
