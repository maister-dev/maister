import type {
  WorkspaceChangeSummary,
  WorkspaceChangeSummaryQuery,
  WorkspaceGitReview,
  WorkspaceDiffQuery,
  WorkspaceEvidenceObject,
  WorkspaceReviewFingerprint,
} from "../../runtime/workspace-prepare";
import type { HostState, WorkspaceRow } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectRegistry } from "./runtime-objects";

import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";

import { isMaisterError } from "../../runtime/maister-error";
import {
  WORKSPACE_REVIEW_MAX_BYTES,
  WORKSPACE_REVIEW_OBJECT_NAME,
} from "../../runtime/workspace-prepare";

import { SupervisorError } from "./types";
import { sealWorkspaceOutput } from "./workspace-output-object";
import {
  inspectOwnedRestart,
  inspectOwnedGitState,
  inspectRestartTrees,
  resolveOwnedCheckpoint,
} from "./workspace-git-checkpoint";
import { withPreparedGitIndex } from "./workspace-git-index";
import {
  inspectWorkspaceReview,
  readWorkspaceReviewSnapshot,
} from "./workspace-review-snapshot";
import {
  executeWorkspaceGit,
  executeWorkspaceGitBytes,
} from "./workspace-source";
import {
  loadPreparedWorkspace,
  observePreparedGitHead,
} from "./workspace-status";

function diffRefusal(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The requested diff range is unavailable on this workspace generation",
    {
      details: { reason: "workspace_diff_range_invalid" },
    },
  );
}

function oversizedDiff(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The workspace Git listing, nested checkout or review exceeds the configured size limit",
    {
      details: { reason: "workspace_diff_too_large" },
    },
  );
}

async function readWorkingTreePatch(
  workspace: WorkspaceRow,
  git: readonly string[],
  args: readonly string[],
): Promise<Buffer> {
  return withPreparedGitIndex(workspace, git, async (indexFile) => {
    await executeWorkspaceGitBytes([...git, "add", "-N", "--", "."], {
      indexFile,
    });

    return await executeWorkspaceGitBytes(args, { indexFile });
  });
}

async function readVerifiedWorkspaceDiff<T>(
  state: HostState,
  query: Pick<
    WorkspaceDiffQuery,
    "generation" | "base" | "head" | "checkpointId"
  > & { handle: string; fingerprint?: WorkspaceChangeSummaryQuery["fingerprint"] },
  read: (
    workspace: WorkspaceRow,
    git: readonly string[],
    base: string,
  ) => Promise<T>,
) {
  const { handle, generation } = query;
  const owned = loadPreparedWorkspace(state, handle, generation);
  if (!owned) return null;
  const { workspace } = owned;
  const fence = state.getFence(workspace.runId);
  if (!fence || workspace.kind !== "git_worktree") throw diffRefusal();

  const git = [
    "--no-optional-locks",
    "--no-replace-objects",
    "-C",
    workspace.realPath,
  ];
  let base: string;
  let value: T;
  try {
    if ((await realpath(workspace.realPath)) !== workspace.realPath)
      throw diffRefusal();
    const observed = await observePreparedGitHead(workspace);
    const head = query.head ?? observed.commit;
    const checkpoint = query.checkpointId
      ? await resolveOwnedCheckpoint({
          state,
          git,
          handle,
          generation,
          checkpointId: query.checkpointId,
          owner: {
            runId: workspace.runId,
            assignmentId: fence.assignmentId,
            assignmentEpoch: fence.epoch,
          },
        })
      : null;
    base = checkpoint?.snapshot ?? query.base ?? head;
    for (const [ancestor, descendant] of [
      [head, observed.commit],
      [checkpoint ? head : base, head],
    ]) {
      if (ancestor !== descendant)
        await executeWorkspaceGit([
          ...git,
          "merge-base",
          "--is-ancestor",
          ancestor,
          descendant,
        ]);
    }
    value = await read(workspace, git, base);
    const verified = await observePreparedGitHead(workspace);
    const currentFence = state.getFence(workspace.runId);
    if (
      verified.commit !== observed.commit ||
      verified.ref !== observed.ref ||
      !loadPreparedWorkspace(state, handle, generation) ||
      currentFence?.assignmentId !== fence.assignmentId ||
      currentFence.epoch !== fence.epoch
    )
      throw diffRefusal();
  } catch (error) {
    if (
      (query.fingerprint === "current" || query.fingerprint === "writable") &&
      (error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA"
    )
      throw new SupervisorError(
        "PRECONDITION",
        "The checkout contains a path that cannot be represented in the checkpoint",
        { details: { reason: "unsupported_checkout" } },
      );
    if (
      error instanceof SupervisorError &&
      (error.details?.reason === "workspace_diff_too_large" ||
        error.details?.reason === "restart_checkpoint_ignored_files")
    )
      throw error;
    if (
      (error as NodeJS.ErrnoException).code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ||
      (isMaisterError(error) && error.details?.reason === "writable_resume_snapshot_limit" &&
        error.details.limitAxis !== "time")
    )
      throw oversizedDiff();
    throw diffRefusal();
  }

  return { value, base, workspace, fence };
}

function encodeReview(review: WorkspaceGitReview): Buffer {
  const bytes = Buffer.from(JSON.stringify(review));
  if (bytes.byteLength > WORKSPACE_REVIEW_MAX_BYTES) throw oversizedDiff();
  return bytes;
}

async function captureWorkspaceDiff(
  state: HostState,
  query: WorkspaceDiffQuery & { handle: string },
) {
  return readVerifiedWorkspaceDiff(
    state,
    query,
    async (workspace, git, base) => {
      if (query.format === "review")
        return encodeReview(
          await readWorkspaceReviewSnapshot(workspace, git, base),
        );
      const args = [
        ...git,
        "diff",
        "--no-ext-diff",
        "--no-textconv",
        "--no-color",
        "--src-prefix=a/",
        "--dst-prefix=b/",
        base,
        ...(query.head ? [query.head] : []),
        "--",
      ];
      return query.head
        ? executeWorkspaceGitBytes(args)
        : readWorkingTreePatch(workspace, git, args);
    },
  );
}

/** Inspect file metadata without publishing a review object into the Run's event stream. */
export async function readWorkspaceChangeSummary(
  state: HostState,
  query: WorkspaceChangeSummaryQuery & { handle: string },
): Promise<WorkspaceChangeSummary | null> {
  const captured = await readVerifiedWorkspaceDiff(
    state,
    query,
    async (workspace, git, baseCommit) => {
      const writableStartedAt = performance.now();
      const inspect = () => {
        switch (query.fingerprint) {
          case "restart":
            return inspectOwnedRestart({ workspace, git }, baseCommit);
          case "current":
            return inspectRestartTrees({ workspace, git }, baseCommit, baseCommit);
          case "writable":
            return inspectOwnedGitState(
              { workspace, git },
              baseCommit,
              baseCommit,
              writableStartedAt,
            );
          default:
            return null;
        }
      };
      const restart = await inspect();
      const { files, review } = await inspectWorkspaceReview(
        workspace,
        git,
        baseCommit,
        query.fingerprint === "review" ? "review" : undefined,
      );
      if (restart) {
        const verified = await inspect();
        if (
          !verified ||
          verified.head !== restart.head ||
          verified.headRef !== restart.headRef ||
          verified.tree !== restart.tree ||
          verified.indexDigest !== restart.indexDigest ||
          verified.writableDigest !== restart.writableDigest
        )
          throw diffRefusal();
      }
      const result: WorkspaceChangeSummary = {
        ...(query.fingerprint === "current" && { writableFingerprintVersion: 1 }),
        ...(restart ? { restart } : {}),
        handle: query.handle,
        runId: workspace.runId,
        generation: query.generation,
        baseCommit,
        ...(query.checkpointId ? { checkpointId: query.checkpointId } : {}),
        ...(review
          ? {
              sha256: createHash("sha256")
                .update(encodeReview(review))
                .digest("hex"),
            }
          : {}),
        files,
      };
      if (
        Buffer.byteLength(JSON.stringify(result)) > WORKSPACE_REVIEW_MAX_BYTES
      )
        throw oversizedDiff();
      return result;
    },
  );
  return captured?.value ?? null;
}

/** Return the same digest as the sealed Review object without adding an object or event. */
export async function readWorkspaceReviewFingerprint(
  state: HostState,
  input: Readonly<{ handle: string; generation: number; base: string }>,
): Promise<WorkspaceReviewFingerprint | null> {
  const captured = await captureWorkspaceDiff(state, {
    ...input,
    format: "review",
  });
  if (!captured) return null;

  return {
    generation: input.generation,
    baseCommit: captured.base,
    sha256: createHash("sha256").update(captured.value).digest("hex"),
  };
}

/** Capture only commits reachable from the owned checkout and seal the bounded Git patch. */
export async function sealWorkspaceDiff(
  services: Readonly<{
    state: HostState;
    objects: RuntimeObjectRegistry;
    events: RuntimeEventPublisher;
  }>,
  query: WorkspaceDiffQuery & Readonly<{ handle: string }>,
): Promise<WorkspaceEvidenceObject | null> {
  const captured = await captureWorkspaceDiff(services.state, query);
  if (!captured) return null;
  const { value: bytes, base, workspace, fence } = captured;
  const { handle, generation } = query;
  const object = await sealWorkspaceOutput(
    services,
    {
      runId: workspace.runId,
      assignmentId: fence.assignmentId,
      assignmentEpoch: fence.epoch,
    },
    {
      logicalName:
        query.format === "review"
          ? WORKSPACE_REVIEW_OBJECT_NAME
          : "workspace-diff.patch",
      mimeType: query.format === "review" ? "application/json" : "text/x-diff",
      bytes,
      source: {
        workspaceGitDiff: {
          handle,
          generation,
          base,
          head: query.head ?? null,
          ...(query.format ? { format: query.format } : {}),
        },
      },
    },
  );

  return {
    generation,
    object,
    ...(query.checkpointId ? { baseCommit: base } : {}),
  };
}
