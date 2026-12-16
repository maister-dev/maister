import type {
  WorkspaceChangePreview,
  WorkspaceChangeQuery,
  WorkspaceChangeSource,
  WorkspaceFileMediaQuery,
  WorkspacePreviewReason,
} from "../../runtime/workspace-change-preview";
import type { HostState } from "./host-state";

import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { join } from "node:path";

import { MAX_LOGICAL_OBJECT_BYTES, MAX_OBJECT_RESPONSE_BYTES } from "../../runtime/object-integrity";

import {
  disableGitPreviewFilters,
  isolatedGitPreviewObjects,
} from "../../runtime/git-preview-objects";
import {
  boundedGitPreviewOutput,
  readGitChangePreview,
  readWitnessedGitSide,
  publicRepositoryTreePaths,
  repositoryTreeArgs,
  REPOSITORY_TREE_MAX_BYTES,
  workspaceSourceWitness,
  WORKSPACE_MEDIA_OBJECT_NAME,
} from "../../runtime/workspace-change-preview";

import { isSupervisorError, SupervisorError } from "./types";
import { sealWorkspaceOutput } from "./workspace-output-object";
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
  return readOwnedWorkspaceSnapshot(
    state,
    handle,
    generation,
    base,
    query.includeIndexWitness === true,
    (source) => readGitChangePreview(source, selection),
  );
}

export async function readOwnedWorkspaceFileBytes(
  state: HostState,
  handle: string,
  query: {
    generation: number;
    base: string;
    sourceWitness: string;
    path: string;
    side: "base" | "index" | "worktree";
    declaredOutput?: true;
  },
  maximum: number = MAX_OBJECT_RESPONSE_BYTES,
): Promise<Buffer | null> {
  return readOwnedWorkspaceSnapshot(
    state,
    handle,
    query.generation,
    query.base,
    query.side === "index",
    async (source, realPath) => {
      if (query.declaredOutput) {
        if (workspaceSourceWitness(source) !== query.sourceWitness)
          return source.fail("stale_source");

        // Only a pinned Flow declaration can select an ignored file.
        return readStableWorktreeFile(join(realPath, query.path), source.fail);
      }
      const bytes = await readWitnessedGitSide(source, query, maximum);
      if (query.side === "worktree") {
        const actual = await readStableWorktreeFile(join(realPath, query.path), source.fail, maximum);
        if (!actual.equals(bytes)) return source.fail("stale_source");
      }

      return bytes;
    },
  );
}

/** One immutable representation backs all windows from this worktree selection. */
export async function sealWorkspaceFilePreview(
  services: Parameters<typeof sealWorkspaceOutput>[0],
  handle: string,
  query: WorkspaceFileMediaQuery,
) {
  const { state } = services;
  const { generation, sourceWitness, base } = query;
  const owned = loadPreparedWorkspace(state, handle, generation);
  if (!owned) return null;
  const { runId } = owned.workspace;
  const fence = state.getFence(runId);
  if (!fence) return null;
  const bytes = await readOwnedWorkspaceFileBytes(state, handle, query, MAX_LOGICAL_OBJECT_BYTES);
  const current = state.getFence(runId);
  if (!bytes || current?.assignmentId !== fence.assignmentId || current.epoch !== fence.epoch) return null;
  const object = await sealWorkspaceOutput(services, {
    runId, assignmentId: fence.assignmentId, assignmentEpoch: fence.epoch,
  }, {
    logicalName: WORKSPACE_MEDIA_OBJECT_NAME, mimeType: "application/octet-stream", bytes,
    source: { workspaceGitMedia: { handle, generation, base, sourceWitness } },
  });
  return { generation, object, baseCommit: base, sourceWitness };
}

async function readStableWorktreeFile(
  path: string,
  fail: WorkspaceChangeSource["fail"],
  maximum: number = MAX_OBJECT_RESPONSE_BYTES,
): Promise<Buffer> {
  let descriptor;
  try {
    if ((await realpath(path)) !== path) return fail("resource_unavailable");
    descriptor = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return fail("resource_unavailable");
    throw error;
  }

  try {
    const before = await descriptor.stat({ bigint: true });
    if (!before.isFile()) return fail("resource_unavailable");
    if (before.size > BigInt(maximum)) return fail("unsupported_representation");

    const bytes = Buffer.alloc(Number(before.size));
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await descriptor.read(bytes, offset, bytes.length - offset, offset);
      if (bytesRead === 0) return fail("stale_source");
      offset += bytesRead;
    }
    const after = await descriptor.stat({ bigint: true });
    const current = await stat(path, { bigint: true });
    if (
      before.ctimeNs !== after.ctimeNs ||
      before.mtimeNs !== after.mtimeNs ||
      before.size !== after.size ||
      after.ino !== current.ino ||
      after.dev !== current.dev ||
      after.mtimeNs !== current.mtimeNs ||
      after.ctimeNs !== current.ctimeNs ||
      (await realpath(path)) !== path
    ) return fail("stale_source");

    return bytes;
  } finally {
    await descriptor.close();
  }
}

async function readOwnedWorkspaceSnapshot<T>(
  state: HostState,
  handle: string,
  generation: number,
  base: string,
  includeIndex: boolean,
  read: (source: WorkspaceChangeSource, realPath: string) => Promise<T>,
): Promise<T | null> {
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

        const writeTree = async (): Promise<string> =>
          (
            await executeWorkspaceGitBytes([...git, "write-tree"], {
              indexFile,
              previewObjects,
              timeout: 4000,
            })
          )
            .toString("utf8")
            .trim();
        const indexTree = includeIndex ? await writeTree() : undefined;

        await executeWorkspaceGitBytes(
          [...git, ...disabledFilters, "add", "-A", "--", "."],
          {
            indexFile,
            previewObjects,
            timeout: 4000,
          },
        );
        const tree = await writeTree();

        return read(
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
            indexTree,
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
          workspace.realPath,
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
