import type {
  PreservationEvidence,
  WorkspaceDisposition,
  WorkspacePreserveRequest,
  WorkspacePreserveResult,
  WorkspaceReleaseRequest,
  WorkspaceReleaseResult,
} from "../../runtime/workspace-prepare";
import type { HostState, WorkspaceRow } from "./host-state";

import { createHash } from "node:crypto";
import { lstat, readdir, realpath, rmdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  isWorkspaceOperationOwner,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import { SupervisorError } from "./types";
import {
  captureOwnedTree,
  WorkspaceGitEffectUnconfirmed,
} from "./workspace-git-checkpoint";
import { withSqliteFileLock } from "./sqlite-file-lock";
import { executeWorkspaceGit, executeWorkspaceGitBytes, nativeGitPath } from "./workspace-source";
import { observePreparedGitHead } from "./workspace-status";

type ArchiveService = Readonly<{
  state: HostState;
  runtimeRoot: string;
  assertOwner: () => void;
}>;

function noPreservation(): SupervisorError {
  return new SupervisorError(
    "PRECONDITION",
    "The retained workspace requires matching preservation evidence",
    {
      details: { reason: "retained_disposition_required" },
    },
  );
}

function archiveRef(
  handle: string,
  generation: number,
  dispositionId: string,
): string {
  return `refs/maister/retained-archives/${handle}/${generation}/${dispositionId}`;
}

type RetainedOwner = WorkspacePreserveRequest["owner"];

async function retainedAllocation(input: ArchiveService, owner: RetainedOwner, disposition: WorkspaceDisposition) {
  const workspace = input.state.getWorkspace(owner.workspaceHandle);
  const execution = input.state.getWorkspaceExecutionState(owner.workspaceHandle);
  const managedRoot = join(await realpath(input.runtimeRoot), ".maister", "managed-workspaces");
  const mode = disposition === "archive" ? "ownWorktree"
    : disposition === "clean_verified" ? "readOnlyCheckout" : "emptyDirectory";
  if (!workspace || workspace.releasedAt || dirname(workspace.realPath) !== join(managedRoot, "runs") ||
      execution?.generation !== owner.workspaceGeneration || execution.preparationMode !== mode ||
      (await realpath(dirname(workspace.realPath))) !== dirname(workspace.realPath))
    throw noPreservation();
  if (mode === "emptyDirectory") {
    if (workspace.kind !== "directory" || workspace.repoPath) throw noPreservation();
  } else if (workspace.kind !== "git_worktree" || !workspace.repoPath ||
      dirname(workspace.repoPath) !== join(managedRoot, "repositories") ||
      (await realpath(workspace.repoPath)) !== workspace.repoPath) throw noPreservation();

  return { workspace, lock: join(managedRoot, "locks", workspaceEvidenceDigest(workspace.realPath)) };
}

function claimAllocation(input: ArchiveService, workspace: WorkspaceRow, owner: RetainedOwner,
  disposition: WorkspaceDisposition, commandId: string): void {
  const oldAssignment = input.state.getFence(workspace.runId);
  input.assertOwner();
  if (!oldAssignment || !input.state.claimWorkspaceGitOperation({
    commandId, runId: workspace.runId, assignmentId: oldAssignment.assignmentId, assignmentEpoch: oldAssignment.epoch,
    handle: owner.workspaceHandle, generation: owner.workspaceGeneration, disposition,
    physicalKey: createHash("sha256").update(workspace.realPath).digest("hex"),
    retainedFence: owner.fence, requireExclusiveHandle: true,
  }))
    throw new SupervisorError("CONFLICT", "A retained owner or live process still holds the allocation",
      { details: { reason: "workspace_writer_active" } });
}

async function present(path: string): Promise<boolean> {
  try {
    const entry = await lstat(path);
    if (!entry.isDirectory() || entry.isSymbolicLink() || await realpath(path) !== path) throw noPreservation();
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw error;
  }
}

async function registered(workspace: WorkspaceRow): Promise<boolean> {
  if (!workspace.repoPath) throw noPreservation();
  const worktrees = await executeWorkspaceGitBytes(
    ["--no-replace-objects", "-C", workspace.repoPath, "worktree", "list", "--porcelain", "-z"],
    { maxBuffer: 16 * 1024 * 1024 },
  );
  const entries = worktrees.toString("utf8").split("\0").filter((entry) => entry.startsWith("worktree "));
  if (!entries.some((entry) => nativeGitPath(entry.slice(9)) === workspace.repoPath)) throw noPreservation();
  return entries.some((entry) => nativeGitPath(entry.slice(9)) === workspace.realPath);
}

async function verifyDisposableAllocation(
  state: HostState, workspace: WorkspaceRow, owner: RetainedOwner, disposition: "clean_verified" | "empty_verified",
): Promise<PreservationEvidence> {
  if (disposition === "empty_verified") {
    if ((await readdir(workspace.realPath)).length) throw noPreservation();
    return { disposition, empty: true };
  }
  const baseline = state.workspacePreparationBaseline(owner.workspaceHandle, owner.workspaceGeneration);
  if (!baseline || !GIT_OBJECT_ID.test(baseline) || (await observePreparedGitHead(workspace)).commit !== baseline)
    throw noPreservation();
  const git = ["--no-replace-objects", "--no-optional-locks", "-C", workspace.realPath];
  let dirty: Buffer;
  try {
    dirty = await executeWorkspaceGitBytes([...git, "status", "--porcelain=v1", "-z",
      "--ignored=matching", "--untracked-files=all", "--ignore-submodules=none"]);
  } catch (error) {
    if (
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
    )
      throw noPreservation();
    throw error;
  }
  if (dirty.length || await captureOwnedTree({ workspace, git }) !==
      await executeWorkspaceGit([...git, "rev-parse", baseline + "^{tree}"])) throw noPreservation();
  return { disposition, baseline };
}

export async function preserveOwnedWorkspace(
  input: ArchiveService, request: WorkspacePreserveRequest,
): Promise<WorkspacePreserveResult> {
  const { owner, command, payload: { generation, disposition, quiescenceId } } = request;
  const { workspace, lock } = await retainedAllocation(input, owner, disposition);
  return withSqliteFileLock(lock, async () => {
    claimAllocation(input, workspace, owner, disposition, command.id);
    if (!await present(workspace.realPath) || (workspace.repoPath && !await registered(workspace)))
      throw noPreservation();
    const evidence = disposition === "archive" ? await archiveTree(input, workspace, request)
      : await verifyDisposableAllocation(input.state, workspace, owner, disposition);
    const result = {
      handle: owner.workspaceHandle, claimId: owner.claimId, fence: owner.fence,
      generation, dispositionId: command.id, quiescenceId, ...evidence,
    };
    input.assertOwner();
    return { ...result, proof: workspaceEvidenceDigest(result) };
  });
}

async function archiveTree(input: ArchiveService, workspace: WorkspaceRow, request: WorkspacePreserveRequest):
Promise<PreservationEvidence> {
  const { command, owner, payload: { generation } } = request;
  const git = ["--no-replace-objects", "-C", workspace.realPath];
  const ref = archiveRef(owner.workspaceHandle, generation, command.id);
  try {
    if ((await realpath(workspace.realPath)) !== workspace.realPath)
      throw noPreservation();
    const head = await observePreparedGitHead(workspace);
    const tree = await captureOwnedTree({ workspace, git });
    const retained = await executeWorkspaceGit([
      ...git,
      "for-each-ref",
      "--format=%(objectname)",
      ref,
    ]);
    if (retained) {
      const identity = await executeWorkspaceGit([
        ...git,
        "rev-parse",
        "--verify",
        retained + "^{commit}",
      ]);
      if (
        !GIT_OBJECT_ID.test(identity) ||
        (await executeWorkspaceGit([
          ...git,
          "rev-parse",
          identity + "^1",
          identity + "^{tree}",
        ])) !== `${head.commit}\n${tree}`
      )
        throw noPreservation();

      return {
        disposition: "archive", retainedRef: ref, retainedCommit: identity,
      };
    }
    const retainedCommit = await executeWorkspaceGit([
      ...git,
      "-c",
      "user.name=MAIster archive",
      "-c",
      "user.email=archive@maister.local",
      "-c",
      "commit.gpgSign=false",
      "commit-tree",
      tree,
      "-p",
      head.commit,
      "-m",
      "MAIster retained workspace archive",
    ]);
    if (
      !GIT_OBJECT_ID.test(retainedCommit) ||
      (await observePreparedGitHead(workspace)).commit !== head.commit
    )
      throw noPreservation();
    input.assertOwner();
    await executeWorkspaceGit([
      ...git,
      "update-ref",
      "--no-deref",
      ref,
      retainedCommit,
      "0".repeat(retainedCommit.length),
    ]);

    return { disposition: "archive", retainedRef: ref, retainedCommit };
  } catch (cause) {
    throw new WorkspaceGitEffectUnconfirmed(
      "The retained workspace archive could not be verified",
      { cause },
    );
  }
}

export class UnprovenWorkspaceRemoval extends WorkspaceGitEffectUnconfirmed {}

async function verifyArchive(
  workspace: WorkspaceRow, archive: Extract<WorkspacePreserveResult, { disposition: "archive" }>,
): Promise<void> {
  if (!workspace.repoPath || archive.retainedRef !== archiveRef(archive.handle, archive.generation, archive.dispositionId))
    throw noPreservation();
  const git = ["--no-replace-objects", "-C", workspace.repoPath];
  const retained = await executeWorkspaceGit([...git, "rev-parse", "--verify", archive.retainedRef + "^{commit}"]);
  if (retained !== archive.retainedCommit || !GIT_OBJECT_ID.test(retained)) throw noPreservation();
  if (!await present(workspace.realPath)) return;
  const head = await observePreparedGitHead(workspace);
  const tree = await captureOwnedTree({ workspace, git: ["--no-replace-objects", "-C", workspace.realPath] });
  if (await executeWorkspaceGit([...git, "rev-parse", retained + "^1", retained + "^{tree}"]) !==
      `${head.commit}\n${tree}`) throw noPreservation();
}

export async function releaseArchivedWorkspace(
  input: ArchiveService, request: WorkspaceReleaseRequest,
): Promise<WorkspaceReleaseResult> {
  const { owner, payload: { generation, dispositionId, quiescenceId, disposition, proof } } = request;
  const handle = owner.workspaceHandle;
  const { workspace, lock } = await retainedAllocation(input, owner, disposition);
  return withSqliteFileLock(lock, async () => {
    const execution = input.state.getWorkspaceExecutionState(handle);
    const receipt = input.state.getReceipt(dispositionId);
    const evidence = receipt?.body as {
      workspaceOwner?: unknown; archiveQuiescenceId?: unknown; result?: WorkspacePreserveResult;
    } | undefined;
    const archive = evidence?.result;
    if (!archive || receipt?.kind !== "workspace.preserve" || receipt.phase !== "completed" ||
        receipt.runId !== workspace.runId || archive.handle !== handle || archive.generation !== generation ||
        archive.claimId !== owner.claimId || archive.fence !== owner.fence ||
        archive.dispositionId !== dispositionId || archive.disposition !== disposition ||
        archive.proof !== proof || archive.quiescenceId !== quiescenceId || evidence?.archiveQuiescenceId !== quiescenceId ||
        !isWorkspaceOperationOwner(evidence?.workspaceOwner) ||
        workspaceEvidenceDigest(evidence.workspaceOwner) !== workspaceEvidenceDigest(owner) ||
        execution?.operationClaimId !== dispositionId || execution.publicationFence !== owner.fence)
      throw noPreservation();
    const { proof: sealed, ...witness } = archive;
    if (workspaceEvidenceDigest(witness) !== sealed) throw noPreservation();
    claimAllocation(input, workspace, owner, disposition, dispositionId);
    const exists = await present(workspace.realPath);
    const registration = workspace.repoPath ? await registered(workspace) : false;
    const journal = input.state.getReceipt(request.command.id)?.body as { removalProof?: unknown } | undefined;
    const finishingJournaledRemoval =
      Boolean(workspace.repoPath) &&
      !exists &&
      registration &&
      journal?.removalProof === proof;
    if (
      (!exists && journal?.removalProof !== proof) ||
      (workspace.repoPath && exists !== registration && !finishingJournaledRemoval)
    )
      throw new UnprovenWorkspaceRemoval("Workspace registration and recorded removal do not agree");
    if (archive.disposition === "archive") await verifyArchive(workspace, archive);
    else if (exists) {
      const verified = await verifyDisposableAllocation(input.state, workspace, owner, archive.disposition);
      if (workspaceEvidenceDigest({ ...witness, ...verified }) !== sealed) throw noPreservation();
    }
    if (exists) {
      input.assertOwner();
      input.state.journalWorkspaceRemoval(request.command.id, dispositionId, proof);
      if (workspace.repoPath)
        await executeWorkspaceGit(["--no-replace-objects", "-C", workspace.repoPath, "worktree", "remove",
          "--force", "--", workspace.realPath]);
      else await rmdir(workspace.realPath);
    } else if (finishingJournaledRemoval && workspace.repoPath) {
      input.assertOwner();
      await executeWorkspaceGit(["--no-replace-objects", "-C", workspace.repoPath, "worktree", "prune"]);
    }
    input.assertOwner();
    if (await present(workspace.realPath) || (workspace.repoPath && await registered(workspace)))
      throw new WorkspaceGitEffectUnconfirmed("The host could not prove removal of the retained workspace");
    return {
      handle, generation, claimId: owner.claimId, fence: owner.fence, dispositionId, disposition, quiescenceId, proof,
      removed: true as const, gitRegistration: workspace.repoPath ? "removed" as const : "never_registered" as const,
    };
  });
}
