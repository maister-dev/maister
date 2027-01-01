import type {
  WorkspaceRestartState,
  WorkspaceCheckpointRequest,
  WorkspaceGitCheckpointResult,
  WorkspaceRestoreRequest,
} from "../../runtime/workspace-prepare";
import type {
  DirtyRecovery,
  RecoveryClaim,
} from "../../runtime/workspace-recovery";
import type { HostState, WorkspaceRow } from "./host-state";

import { createHash } from "node:crypto";
import { realpath } from "node:fs/promises";
import path from "node:path";

import { isMaisterError } from "../../runtime/maister-error";
import {
  digestWritableEntries,
  writableCheckpointPaths,
} from "../../runtime/writable-checkpoint";
import { overwritesIgnoredPath } from "../../runtime/workspace-restart";
import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  isWorkspaceGenerationTarget,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import { SupervisorError } from "./types";
import { withPreparedGitIndex } from "./workspace-git-index";
import {
  executeWorkspaceGit,
  executeWorkspaceGitBytes,
} from "./workspace-source";
import {
  loadPreparedWorkspace,
  observePreparedGitHead,
} from "./workspace-status";

const GIT_LISTING_MAX_BUFFER = 16 * 1024 * 1024;

type OwnedGitOperation = Readonly<{
  state: HostState;
  handle: string;
  assertOwner: () => void;
}>;

type OwnedGit = Readonly<{
  workspace: WorkspaceRow;
  git: readonly string[];
  replayingClaim: boolean;
}>;

export class WorkspaceGitEffectUnconfirmed extends Error {}

function checkpointRef(
  handle: string,
  generation: number,
  checkpointId: string,
): string {
  return `refs/maister/owned-checkpoints/${handle}/${generation}/${checkpointId}`;
}

function invalidCheckpoint(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "No verified checkpoint belongs to this workspace generation",
    {
      details: { reason: "workspace_checkpoint_unknown" },
    },
  );
}

async function claimGitOperation(
  input: OwnedGitOperation,
  request: WorkspaceCheckpointRequest | WorkspaceRestoreRequest,
): Promise<OwnedGit> {
  const { handle, state, assertOwner } = input;
  const { generation, recovery } = request.payload;
  if (
    recovery &&
    (recovery.storeId !== state.storeId ||
      recovery.runId !== request.owner.runId ||
      recovery.assignmentId !== request.owner.assignmentId ||
      recovery.assignmentEpoch !== request.owner.assignmentEpoch ||
      (request.command.kind === "workspace.checkpoint"
        ? (recovery.action !== "gate_chat_baseline" &&
            recovery.action !== "dirty_resolution") ||
          recovery.checkpointId !== request.command.id
        : recovery.action !== "restart" &&
          recovery.action !== "gate_chat_rollback"))
  )
    throw invalidCheckpoint();
  const prepared = loadPreparedWorkspace(state, handle, generation);
  if (
    !prepared ||
    prepared.mode !== "ownWorktree" ||
    prepared.workspace.runId !== request.owner.runId ||
    (await realpath(prepared.workspace.realPath)) !==
      prepared.workspace.realPath
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Git checkpoint requires an owned worktree",
      {
        details: { reason: "workspace_rejected" },
      },
    );
  const { workspace } = prepared;
  await observePreparedGitHead(workspace);
  assertOwner();
  const replayingClaim =
    state.getWorkspaceExecutionState(handle)?.operationClaimId ===
    request.command.id;
  if (
    !state.claimWorkspaceGitOperation({
      ...request.owner,
      handle,
      generation,
      commandId: request.command.id,
      ...(recovery
        ? { retainedFence: recovery.fence, requireExclusiveHandle: true }
        : {}),
      physicalKey: createHash("sha256")
        .update(workspace.realPath)
        .digest("hex"),
    })
  )
    throw new SupervisorError(
      "PRECONDITION",
      "A process or another Git operation still owns this workspace",
      {
        details: { reason: "workspace_writer_active" },
      },
    );

  return {
    workspace,
    git: ["--no-replace-objects", "-C", workspace.realPath],
    replayingClaim,
  };
}

export async function captureOwnedTree(owned: Pick<OwnedGit, "workspace" | "git">): Promise<string> {
  return withPreparedGitIndex(owned.workspace, owned.git, async (indexFile) => {
    await executeWorkspaceGitBytes([...owned.git, "add", "-A", "--", "."], {
      indexFile,
    });
    const tree = (
      await executeWorkspaceGitBytes([...owned.git, "write-tree"], {
        indexFile,
      })
    )
      .toString("utf8")
      .trim();
    if (!GIT_OBJECT_ID.test(tree)) throw invalidCheckpoint();

    return tree;
  });
}

export async function inspectOwnedRestart(
  owned: Pick<OwnedGit, "workspace" | "git">,
  snapshot: string,
): Promise<WorkspaceRestartState> {
  const checkpointHead = await executeWorkspaceGit([
    ...owned.git,
    "rev-parse",
    "--verify",
    snapshot + "^",
  ]);
  return inspectRestartTrees(owned, checkpointHead, snapshot);
}

async function readIndexDigest(git: readonly string[]): Promise<string> {
  const entries = await executeWorkspaceGitBytes(
    [...git, "ls-files", "--stage", "-z"],
    { maxBuffer: GIT_LISTING_MAX_BUFFER },
  );
  return createHash("sha256").update(entries).digest("hex");
}

export async function inspectOwnedGitState(
  owned: Pick<OwnedGit, "workspace" | "git">,
  checkpointHead: string,
  snapshot: string,
): Promise<WorkspaceRestartState> {
  const startedAt = performance.now();
  const state = await inspectRestartTrees(owned, checkpointHead, snapshot);
  // Git clean filters can collapse distinct bytes into the same tree. Discover
  // ordinary dirty paths without asking Git to walk nested checkouts. The
  // captured tree includes gitlinks for untracked embedded repositories too.
  const [listing, status] = await Promise.all([
    executeWorkspaceGitBytes(
      [...owned.git, "ls-tree", "-r", "-z", state.tree],
      { maxBuffer: GIT_LISTING_MAX_BUFFER },
    ),
    executeWorkspaceGitBytes(
      [...owned.git, "-c", "core.fsmonitor=false", "status", "--porcelain=v1", "-z",
        "--untracked-files=all", "--ignore-submodules=all"],
      { maxBuffer: GIT_LISTING_MAX_BUFFER },
    ),
  ]);
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  try {
    const porcelain = decoder.decode(status);
    const paths = writableCheckpointPaths(porcelain, decoder.decode(listing));
    const gitDirsRaw = decoder
      .decode(
        await executeWorkspaceGitBytes(
          [...owned.git, "rev-parse", "--git-dir", "--git-common-dir"],
          { maxBuffer: GIT_LISTING_MAX_BUFFER, ignoreGlobalConfig: true },
        ),
      )
      .trim()
      .split(/\r?\n/u);
    const [rawGitDir, rawCommonGitDir] = gitDirsRaw;

    if (!rawGitDir || !rawCommonGitDir) return state;
    const gitDirReal = await realpath(
      path.resolve(owned.workspace.realPath, rawGitDir),
    );
    const commonGitDirReal = await realpath(
      path.resolve(owned.workspace.realPath, rawCommonGitDir),
    );
    const allowedNestedGitRoots = Array.from(
      new Set([
        owned.workspace.realPath,
        path.join(commonGitDirReal, "modules"),
        path.join(gitDirReal, "modules"),
      ]),
    );
    const allowedCommonGitDirs = Array.from(
      new Set([owned.workspace.realPath, commonGitDirReal]),
    );

    const writableDigest = await digestWritableEntries({
      rootReal: owned.workspace.realPath,
      paths,
      prefix: ["writable-checkout-v1\0", porcelain],
      startedAt,
      allowedNestedGitRoots,
      allowedCommonGitDirs,
      readNestedGit: async (cwd, args) =>
        decoder.decode(
          await executeWorkspaceGitBytes(
            ["--no-optional-locks", "--no-replace-objects", "-C", cwd, ...args],
            { maxBuffer: GIT_LISTING_MAX_BUFFER, ignoreGlobalConfig: true },
          ),
        ),
    });

    return { ...state, writableDigest };
  } catch (error) {
    // An unrepresentable tree can still support non-resuming dispositions.
    if ((error as NodeJS.ErrnoException).code === "ERR_ENCODING_INVALID_ENCODED_DATA" ||
      (isMaisterError(error) && (
        error.details?.reason === "unsupported_checkout" ||
        error.details?.reason === "writable_resume_invalid_path" ||
        error.details?.reason === "writable_resume_special_file"
      ))) return state;
    throw error;
  }
}

export async function inspectRestartTrees(
  owned: Pick<OwnedGit, "workspace" | "git">,
  checkpointHead: string,
  snapshot: string,
): Promise<WorkspaceRestartState> {
  if (!GIT_OBJECT_ID.test(checkpointHead) || !GIT_OBJECT_ID.test(snapshot))
    throw invalidCheckpoint();
  const { git, workspace } = owned;
  const readPaths = async (args: string[]) =>
    new TextDecoder("utf-8", { fatal: true }).decode(
      await executeWorkspaceGitBytes([...git, ...args], {
        maxBuffer: GIT_LISTING_MAX_BUFFER,
      }),
    );
  const [head, tree, indexDigest, ignored, baseline, target] =
    await Promise.all([
      observePreparedGitHead(workspace),
      captureOwnedTree(owned),
      readIndexDigest(git),
      readPaths([
        "ls-files",
        "--others",
        "--ignored",
        "--exclude-standard",
        "--directory",
        "-z",
      ]),
      readPaths(["ls-tree", "-r", "--name-only", "-z", checkpointHead]),
      readPaths(["ls-tree", "-r", "--name-only", "-z", snapshot]),
    ]);
  if (overwritesIgnoredPath(ignored, baseline, target))
    throw new SupervisorError(
      "PRECONDITION",
      "Restoring the checkpoint would overwrite ignored files",
      {
        details: { reason: "restart_checkpoint_ignored_files" },
      },
    );
  return {
    checkpointHead,
    head: head.commit,
    headRef: head.ref,
    tree,
    indexDigest,
  };
}

async function readCheckpointCommit(
  git: readonly string[],
  ref: string,
): Promise<string | null> {
  const resolved = await executeWorkspaceGit([
    ...git,
    "for-each-ref",
    "--format=%(refname)%00%(objectname)%00%(symref)",
    ref,
  ]);
  if (resolved === "") return null;
  const [name, commit, symbolic, extra] = resolved.split("\0");
  if (name !== ref || symbolic !== "" || extra !== undefined || !GIT_OBJECT_ID.test(commit))
    throw invalidCheckpoint();

  return commit;
}

async function publishCheckpoint(
  input: OwnedGitOperation, git: readonly string[], ref: string, snapshot: string,
): Promise<void> {
  input.assertOwner();
  await executeWorkspaceGit([...git, "update-ref", "--no-deref", ref, snapshot, "0".repeat(snapshot.length)]);
  if (await readCheckpointCommit(git, ref) !== snapshot) throw invalidCheckpoint();
}

export async function checkpointOwnedWorkspace(
  input: OwnedGitOperation,
  request: WorkspaceCheckpointRequest,
): Promise<WorkspaceGitCheckpointResult> {
  const owned = await claimGitOperation(input, request);
  const { recovery, generation } = request.payload;
  const checkpointId = request.command.id;
  const result = await pinWorkspaceSnapshot(
    input,
    owned,
    checkpointId,
    generation,
    recovery?.action === "gate_chat_baseline" ? recovery : undefined,
  );
  if (recovery?.action !== "dirty_resolution") return result;
  return resolveOwnedDirt(input, owned, recovery, result);
}

async function pinWorkspaceSnapshot(
  input: OwnedGitOperation,
  owned: OwnedGit,
  checkpointId: string,
  generation: number,
  chat?: Extract<RecoveryClaim, { action: "gate_chat_baseline" }>,
): Promise<WorkspaceGitCheckpointResult> {
  const { git, workspace } = owned;
  const ref = checkpointRef(input.handle, generation, checkpointId);
  const existing = await readCheckpointCommit(git, ref);
  const receipt = input.state.getReceipt(checkpointId)?.body as { checkpointCommit?: string } | undefined;
  const pinned = receipt?.checkpointCommit;
  if (existing && existing !== pinned) throw invalidCheckpoint();
  if (pinned) {
    if (!owned.replayingClaim || !GIT_OBJECT_ID.test(pinned)) throw invalidCheckpoint();
    const [tree, baseTree, parent] = await Promise.all(
      ["^{tree}", "^1^{tree}", "^1"].map((suffix) =>
        executeWorkspaceGit([...git, "rev-parse", "--verify", pinned + suffix])),
    );
    if (!GIT_OBJECT_ID.test(tree) || !GIT_OBJECT_ID.test(baseTree))
      throw invalidCheckpoint();
    if (
      chat &&
      (tree !== chat.expectedTree ||
        parent !== chat.expectedHead ||
        (await readIndexDigest(git)) !== chat.indexDigest ||
        (await executeWorkspaceGit([
          ...git,
          "rev-parse",
          "--verify",
          pinned + "^2^{tree}",
        ])) !== (await executeWorkspaceGit([...git, "write-tree"])))
    )
      throw invalidCheckpoint();
    if (
      (!existing || chat) &&
      ((await observePreparedGitHead(workspace)).commit !== parent ||
        (await captureOwnedTree(owned)) !== tree)
    )
      throw invalidCheckpoint();
    if (!existing) await publishCheckpoint(input, git, ref, pinned);
    return { generation, checkpointId, tree, baseTree };
  }
  const head = await observePreparedGitHead(workspace);
  const baseTree = await executeWorkspaceGit([
    ...git,
    "rev-parse",
    "--verify",
    head.commit + "^{tree}",
  ]);
  if (!GIT_OBJECT_ID.test(baseTree)) throw invalidCheckpoint();
  const tree = await captureOwnedTree(owned);
  if (
    chat &&
    (tree !== chat.expectedTree ||
      head.commit !== chat.expectedHead ||
      (await readIndexDigest(git)) !== chat.indexDigest)
  )
    throw invalidCheckpoint();
  const identity = [
    "-c",
    "user.name=MAIster checkpoint",
    "-c",
    "user.email=checkpoint@maister.local",
    "-c",
    "commit.gpgSign=false",
  ];
  // Pin the index in a second parent so a chat rollback preserves staged and unstaged edits independently.
  const stage = chat
    ? await executeWorkspaceGit([
        ...git,
        ...identity,
        "commit-tree",
        await executeWorkspaceGit([...git, "write-tree"]),
        "-m",
        "MAIster gate review index",
      ])
    : null;
  const snapshot = await executeWorkspaceGit([
    ...git,
    ...identity,
    "commit-tree",
    tree,
    "-p",
    head.commit,
    ...(stage ? ["-p", stage] : []),
    "-m",
    `MAIster checkpoint ${checkpointId}`,
  ]);
  const verified = await observePreparedGitHead(workspace);
  if (
    !GIT_OBJECT_ID.test(snapshot) ||
    verified.commit !== head.commit ||
    verified.ref !== head.ref ||
    (chat &&
      ((await readIndexDigest(git)) !== chat.indexDigest ||
        (await captureOwnedTree(owned)) !== tree))
  )
    throw invalidCheckpoint();
  input.assertOwner();
  if (!input.state.pinCheckpointCommit(checkpointId, snapshot)) throw invalidCheckpoint();
  await publishCheckpoint(input, git, ref, snapshot);

  return { generation, checkpointId, tree, baseTree };
}

/** The retained snapshot rescues a discard and supplies the exact commit object
 * on retries. Only the explicit commit decision can ever move the branch. */
async function resolveOwnedDirt(
  input: OwnedGitOperation,
  owned: OwnedGit,
  proof: DirtyRecovery,
  result: WorkspaceGitCheckpointResult,
): Promise<WorkspaceGitCheckpointResult> {
  const { git, workspace } = owned;
  const { choice, expectedTree, expectedHead, checkpointId } = proof;
  const snapshot = await readCheckpointCommit(
    git,
    checkpointRef(input.handle, result.generation, checkpointId),
  );
  if (
    !snapshot ||
    result.tree !== expectedTree ||
    !result.baseTree ||
    (await executeWorkspaceGit([
      ...git,
      "rev-parse",
      "--verify",
      snapshot + "^",
    ])) !== expectedHead
  )
    throw invalidCheckpoint();
  const targetTree = choice === "discard" ? result.baseTree : expectedTree;
  const targetHead =
    choice === "commit" && expectedTree !== result.baseTree
      ? snapshot
      : expectedHead;
  const state = await inspectRestartTrees(owned, expectedHead, expectedHead);
  const clean = async () =>
    (await executeWorkspaceGit([
      ...git,
      "status",
      "--porcelain",
      "--untracked-files=all",
    ])) === "";
  const verified = { ...result, resultingTree: targetTree };
  if (
    owned.replayingClaim &&
    choice !== "proceed" &&
    state.head === targetHead &&
    state.tree === targetTree &&
    (await clean())
  )
    return verified;
  const moved =
    owned.replayingClaim && choice === "commit" && state.head === snapshot;
  const partialDiscard =
    owned.replayingClaim && choice === "discard" && state.head === expectedHead;
  if (
    (state.head !== expectedHead && !moved) ||
    (!partialDiscard && state.tree !== expectedTree) ||
    (!moved && !partialDiscard && state.indexDigest !== proof.indexDigest)
  )
    throw invalidCheckpoint();
  if (choice === "proceed") return verified;
  input.assertOwner();
  try {
    if (choice === "discard") {
      await executeWorkspaceGit([...git, "reset", "--hard", expectedHead]);
      input.assertOwner();
      await executeWorkspaceGit([...git, "clean", "-fd", "--", "."]);
    } else {
      if (targetHead !== expectedHead && !moved)
        await executeWorkspaceGit([
          ...git,
          "update-ref",
          "HEAD",
          targetHead,
          expectedHead,
        ]);
      input.assertOwner();
      await executeWorkspaceGit([...git, "reset", "--mixed", targetHead]);
    }
    input.assertOwner();
    if (
      (await observePreparedGitHead(workspace)).commit === targetHead &&
      (await captureOwnedTree(owned)) === targetTree &&
      (await clean())
    )
      return verified;
  } catch (cause) {
    throw new WorkspaceGitEffectUnconfirmed(
      "Workspace resolution needs reconciliation",
      { cause },
    );
  }
  throw new WorkspaceGitEffectUnconfirmed(
    "The selected dirty resolution could not be verified",
  );
}

async function matchesRewoundTree(
  owned: OwnedGit,
  base: string,
  tree: string,
): Promise<boolean> {
  const actual = await captureOwnedTree(owned);
  if (actual === tree) return true;

  const args = [
    ...owned.git,
    "diff-tree",
    "-r",
    "-z",
    "--no-commit-id",
    "--no-renames",
  ];
  const [changes, deletions] = await Promise.all([
    executeWorkspaceGitBytes([...args, "--name-status", tree, actual], {
      maxBuffer: GIT_LISTING_MAX_BUFFER,
    }),
    executeWorkspaceGitBytes(
      [...args, "--name-only", "--diff-filter=D", base, tree],
      { maxBuffer: GIT_LISTING_MAX_BUFFER },
    ),
  ]);
  const deleted = new Set(deletions.toString("latin1").split("\0"));
  const entries = changes.toString("latin1").split("\0").slice(0, -1);
  // Rewind preserves new untracked paths and restores deletions from the snapshot.
  return (
    entries.length % 2 === 0 &&
    entries.every((entry, i) =>
      i % 2 === 0 ? entry === "A" : !deleted.has(entry),
    )
  );
}

export async function resolveOwnedCheckpoint(
  input: Readonly<{
    state: HostState;
    git: readonly string[];
    handle: string;
    generation: number;
    checkpointId: string;
    owner: Pick<
      WorkspaceRestoreRequest["owner"],
      "runId" | "assignmentId" | "assignmentEpoch"
    >;
    requireCheckpointCommit?: boolean;
  }>,
): Promise<{ snapshot: string; result: WorkspaceGitCheckpointResult }> {
  const { state, git, handle, generation, checkpointId, owner } = input;
  const checkpoint = state.getReceipt(checkpointId);
  const evidence = checkpoint?.body as
    | {
        workspaceTarget?: unknown;
        checkpointCommit?: string;
        result?: WorkspaceGitCheckpointResult;
      }
    | undefined;
  const target = evidence?.workspaceTarget;
  const expected = evidence?.result;
  if (
    checkpoint?.kind !== "workspace.checkpoint" ||
    checkpoint.phase !== "completed" ||
    checkpoint.runId !== owner.runId ||
    checkpoint.epoch > owner.assignmentEpoch ||
    (checkpoint.epoch === owner.assignmentEpoch &&
      checkpoint.assignmentId !== owner.assignmentId) ||
    !isWorkspaceGenerationTarget(target) ||
    target.handle !== handle ||
    target.generation !== generation ||
    !expected ||
    expected.checkpointId !== checkpointId ||
    expected.generation !== generation
  )
    throw invalidCheckpoint();
  const snapshot = await readCheckpointCommit(
    git,
    checkpointRef(handle, generation, checkpointId),
  );
  if (
    !snapshot ||
    ((evidence?.checkpointCommit !== undefined ||
      input.requireCheckpointCommit) &&
      snapshot !== evidence?.checkpointCommit)
  )
    throw invalidCheckpoint();
  const tree = await executeWorkspaceGit([
    ...git,
    "rev-parse",
    "--verify",
    `${snapshot}^{tree}`,
  ]);
  if (tree !== expected.tree || !GIT_OBJECT_ID.test(tree))
    throw invalidCheckpoint();

  return { snapshot, result: expected };
}

/** Seal the reviewed dirty tree before the first mutation. The accepted receipt owns its ref across a crash. */
async function preserveRestart(
  input: OwnedGitOperation,
  owned: OwnedGit,
  request: WorkspaceRestoreRequest,
  snapshot: string,
): Promise<void> {
  const { recovery, generation, checkpointId } = request.payload;
  if (!recovery) throw invalidCheckpoint();
  const { git } = owned;
  const id = request.command.id;
  const ref =
    "refs/maister/recovery-rescues/" +
    input.handle +
    "/" +
    generation +
    "/" +
    id;
  const receipt = input.state.getReceipt(id)?.body as
    { checkpointCommit?: string } | undefined;
  const existing = await readCheckpointCommit(git, ref);
  const checked = async () => {
    const state = await inspectOwnedRestart(owned, snapshot);
    if (
      state.tree !== recovery.expectedTree ||
      workspaceEvidenceDigest([request.owner.runId, checkpointId, state]) !==
        recovery.claimId
    )
      throw new SupervisorError(
        "PRECONDITION",
        "The reviewed recovery state changed",
        { details: { reason: "head_changed" } },
      );
    return state;
  };
  const state = await checked();
  let rescue = receipt?.checkpointCommit;
  if (rescue) {
    if (
      !owned.replayingClaim ||
      !GIT_OBJECT_ID.test(rescue) ||
      (existing && existing !== rescue)
    )
      throw invalidCheckpoint();
  } else {
    if (existing) throw invalidCheckpoint();
    rescue = await executeWorkspaceGit([
      ...git,
      "-c",
      "user.name=MAIster rescue",
      "-c",
      "user.email=recovery@maister.local",
      "-c",
      "commit.gpgSign=false",
      "commit-tree",
      state.tree,
      "-p",
      state.head,
      "-m",
      "MAIster restart rescue " + id,
    ]);
    input.assertOwner();
    if (
      !GIT_OBJECT_ID.test(rescue) ||
      !input.state.pinCheckpointCommit(id, rescue)
    )
      throw invalidCheckpoint();
  }
  if (!existing) await publishCheckpoint(input, git, ref, rescue);
  await checked();
  input.assertOwner();
}

export async function restoreOwnedWorkspace(
  input: OwnedGitOperation,
  request: WorkspaceRestoreRequest,
): Promise<WorkspaceGitCheckpointResult | null> {
  const owned = await claimGitOperation(input, request);
  const { git, workspace } = owned;
  const { snapshot, result: expected } = await resolveOwnedCheckpoint({
    ...input,
    ...request.payload,
    requireCheckpointCommit: Boolean(request.payload.recovery),
    git,
    owner: request.owner,
  });
  const { tree } = expected;
  const claim = request.payload.recovery;
  const chat = claim?.action === "gate_chat_rollback" ? claim : null;
  const receipt = input.state.getReceipt(expected.checkpointId)?.body as
    { gateChatPauseId?: string } | undefined;
  if (
    receipt?.gateChatPauseId !== chat?.claimId ||
    (chat && tree !== chat.expectedTree)
  )
    throw invalidCheckpoint();
  const chatIndex = chat
    ? await executeWorkspaceGit([
        ...git,
        "rev-parse",
        "--verify",
        snapshot + "^2^{tree}",
      ])
    : null;
  if (chat && (!chatIndex || !GIT_OBJECT_ID.test(chatIndex)))
    throw invalidCheckpoint();
  const base = await executeWorkspaceGit([
    ...git,
    "rev-parse",
    "--verify",
    `${snapshot}^`,
  ]);
  if (!GIT_OBJECT_ID.test(base)) throw invalidCheckpoint();
  const fresh = request.payload.policy === "fresh-attempt";
  const restart = request.payload.recovery?.action === "restart";
  const baseTree = fresh
    ? await executeWorkspaceGit([
        ...git,
        "rev-parse",
        "--verify",
        base + "^{tree}",
      ])
    : null;
  if (
    baseTree &&
    (!GIT_OBJECT_ID.test(baseTree) ||
      (expected.baseTree && baseTree !== expected.baseTree))
  )
    throw invalidCheckpoint();
  const result = baseTree ? { ...expected, resultingTree: baseTree } : expected;
  const restored = async (): Promise<boolean> =>
    (await observePreparedGitHead(workspace)).commit === base &&
    (chatIndex
      ? (await executeWorkspaceGit([...git, "write-tree"])) === chatIndex
      : (await executeWorkspaceGit([
          ...git,
          "diff",
          "--cached",
          "--name-only",
          "--",
        ])) === "") &&
    (baseTree
      ? (await captureOwnedTree(owned)) === baseTree
      : restart || chat
        ? (await captureOwnedTree(owned)) === tree
        : await matchesRewoundTree(owned, base, tree));
  input.assertOwner();
  if (owned.replayingClaim && (await restored())) {
    if (!restart) return result;
    const pinned = (
      input.state.getReceipt(request.command.id)?.body as {
        checkpointCommit?: string;
      }
    )?.checkpointCommit;
    if (
      pinned &&
      pinned ===
        (await readCheckpointCommit(
          git,
          "refs/maister/recovery-rescues/" +
            input.handle +
            "/" +
            request.payload.generation +
            "/" +
            request.command.id,
        ))
    )
      return result;
  }
  if (restart) await preserveRestart(input, owned, request, snapshot);
  const chatState = chat
    ? await inspectRestartTrees(owned, base, snapshot)
    : null;
  input.assertOwner();
  try {
    if (chatState && chatIndex) {
      // Make the paths actually observed in this turn the source of the two-tree
      // update. Git removes only those absent from the sealed snapshot, keeping
      // ignored files and unobserved paths outside the rollback.
      await executeWorkspaceGit([...git, "read-tree", chatState.tree]);
      input.assertOwner();
      await executeWorkspaceGit([...git, "read-tree", "--reset", "-u", tree]);
      input.assertOwner();
      await executeWorkspaceGit([...git, "read-tree", chatIndex]);
      input.assertOwner();
      if (chatState.head !== base)
        await executeWorkspaceGit([...git, "reset", "--soft", base]);
    } else {
    await executeWorkspaceGit([...git, "reset", "--hard", base]);
    input.assertOwner();
    if (fresh || restart) {
      await executeWorkspaceGit([...git, "clean", "-fd", "--", "."]);
      input.assertOwner();
    }
    if (!fresh) {
      await executeWorkspaceGit([...git, "read-tree", "--reset", "-u", tree]);
      input.assertOwner();
      await executeWorkspaceGit([...git, "reset", "--mixed", base]);
    }
    }
    input.assertOwner();
    if (await restored()) return result;
  } catch (cause) {
    throw new WorkspaceGitEffectUnconfirmed(
      "Git restore must be reconciled against its retained checkpoint",
      { cause },
    );
  }
  throw new WorkspaceGitEffectUnconfirmed(
    "Git restore could not verify the resulting workspace",
  );
}
