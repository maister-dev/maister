import type { Logger } from "pino";
import type {
  PreservationEvidence,
  WorkspaceDisposition,
  WorkspacePreserveRequest,
  WorkspacePreserveResult,
  WorkspaceReleaseRequest,
  WorkspaceReleaseResult,
} from "../../runtime/workspace-prepare";
import type { HostState, WorkspaceRow } from "./host-state";
import type {
  DiagnosticArchiveRootSpec,
  OperationalDiagnosisBudgets,
} from "./operational-evidence-pack";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { RuntimeObjectRegistry } from "./runtime-objects";

import type { Dirent } from "node:fs";
import { constants as fsConstants } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, lstat, open, readdir, realpath, rm, rmdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";

import { GIT_OBJECT_ID } from "../../runtime/wait-head";
import {
  isWorkspaceOperationOwner,
  workspaceEvidenceDigest,
} from "../../runtime/workspace-prepare";

import {
  computeDiagnosticEvidenceDigest,
  packOperationalDiagnosticEvidence,
} from "./operational-evidence-pack";
import {
  isPrivateWorkspace,
  workspaceSafeLogFields,
} from "./private-log-fields";
import { withOperationalResourceLocks } from "./prepare-owned-workspace";
import { withSqliteFileLock } from "./sqlite-file-lock";
import { SupervisorError } from "./types";
import {
  captureOwnedTree,
  WorkspaceGitEffectUnconfirmed,
} from "./workspace-git-checkpoint";
import { executeWorkspaceGit, executeWorkspaceGitBytes, nativeGitPath } from "./workspace-source";
import { protectedFlowSetupDirectory } from "./workspace-paths";
import { observePreparedGitHead } from "./workspace-status";

export type ArchiveService = Readonly<{
  state: HostState;
  runtimeRoot: string;
  assertOwner: () => void;
  objects?: RuntimeObjectRegistry;
  events?: RuntimeEventPublisher;
  logger?: Logger;
  diagnosticBudgets?: OperationalDiagnosisBudgets;
}>;

const RUN_RUNTIME_CLEANUP_SUBDIRS = [
  "inputs",
  "context",
  "adapter-homes",
  "workload-results",
] as const;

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

type PreparationMode = "ownWorktree" | "readOnlyCheckout" | "emptyDirectory";

function isDiagnosticPreparationMode(value: unknown): value is PreparationMode {
  return (
    value === "ownWorktree" ||
    value === "readOnlyCheckout" ||
    value === "emptyDirectory"
  );
}

async function retainedAllocation(input: ArchiveService, owner: RetainedOwner, disposition: WorkspaceDisposition) {
  const workspace = input.state.getWorkspace(owner.workspaceHandle);
  const execution = input.state.getWorkspaceExecutionState(owner.workspaceHandle);
  const managedRoot = join(await realpath(input.runtimeRoot), ".maister", "managed-workspaces");
  const preparationMode = execution?.preparationMode;
  const modeMatches =
    disposition === "diagnostic_archive"
      ? isDiagnosticPreparationMode(preparationMode)
      : preparationMode ===
        (disposition === "archive"
          ? "ownWorktree"
          : disposition === "clean_verified"
            ? "readOnlyCheckout"
            : "emptyDirectory");
  const expectedParent =
    workspace?.companyId !== undefined && workspace?.companyId !== null
      ? join(managedRoot, "runs", ".company")
      : join(managedRoot, "runs");
  if (!workspace || workspace.releasedAt || dirname(workspace.realPath) !== expectedParent ||
      execution?.generation !== owner.workspaceGeneration || !modeMatches || !isDiagnosticPreparationMode(preparationMode) ||
      (await realpath(dirname(workspace.realPath))) !== dirname(workspace.realPath))
    throw noPreservation();
  if (preparationMode === "emptyDirectory") {
    if (workspace.kind !== "directory" || workspace.repoPath) throw noPreservation();
  } else if (workspace.kind !== "git_worktree" || !workspace.repoPath ||
      dirname(workspace.repoPath) !== join(managedRoot, "repositories") ||
      (await realpath(workspace.repoPath)) !== workspace.repoPath) throw noPreservation();

  return {
    workspace,
    preparationMode,
    managedRoot,
  };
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

async function discoverContextDiagnosticRoots(
  input: ArchiveService,
  workspace: WorkspaceRow,
): Promise<DiagnosticArchiveRootSpec[]> {
  const canonicalRuntimeRoot = await realpath(input.runtimeRoot);
  const expectedRunDir = join(
    canonicalRuntimeRoot,
    ".maister",
    workspace.projectSlug,
    "runs",
    workspace.runId,
  );
  if (workspace.runDir !== expectedRunDir) return [];
  const contextDir = join(expectedRunDir, "context");
  let entries;
  try {
    const dirStat = await lstat(contextDir);
    if (
      dirStat.isSymbolicLink() ||
      !dirStat.isDirectory() ||
      (await realpath(contextDir)) !== contextDir
    ) {
      return [];
    }
    entries = await readdir(contextDir, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }

  const roots: DiagnosticArchiveRootSpec[] = [];
  const sortedNames = entries
    .filter((entry) => entry.isDirectory() && !entry.isSymbolicLink())
    .map((entry) => entry.name)
    .sort();
  for (const name of sortedNames) {
    const ctxPath = join(contextDir, name);
    try {
      const stat = await lstat(ctxPath);
      if (
        stat.isSymbolicLink() ||
        !stat.isDirectory() ||
        (await realpath(ctxPath)) !== ctxPath
      ) {
        continue;
      }
      roots.push({
        resource: "context",
        label: name,
        rootPath: ctxPath,
        resourceKind: "ephemeral_checkout",
      });
    } catch {
      continue;
    }
  }
  return roots;
}

async function preserveDiagnosticArchive(
  input: ArchiveService,
  workspace: WorkspaceRow,
  preparationMode: PreparationMode,
  request: WorkspacePreserveRequest,
): Promise<PreservationEvidence> {
  if (!input.objects || !input.events) {
    throw noPreservation();
  }
  const fence = input.state.getFence(workspace.runId);
  if (!fence) {
    throw noPreservation();
  }
  const resourceKind =
    preparationMode === "emptyDirectory"
      ? "plain_directory"
      : preparationMode === "readOnlyCheckout"
        ? "ephemeral_checkout"
        : "worktree";
  const extraRoots = await discoverContextDiagnosticRoots(input, workspace);
  const packed = await packOperationalDiagnosticEvidence({
    services: {
      objects: input.objects,
      events: input.events,
      state: input.state,
    },
    owner: {
      runId: workspace.runId,
      assignmentId: fence.assignmentId,
      assignmentEpoch: fence.epoch,
    },
    commandId: request.command.id,
    workspaceHandle: request.owner.workspaceHandle,
    workspaceGeneration: request.payload.generation,
    workspacePath: workspace.realPath,
    resourceKind,
    ...(extraRoots.length > 0 ? { extraRoots } : {}),
    budgets: input.diagnosticBudgets,
    assertOwner: input.assertOwner,
    logger: input.logger,
  });
  let retained:
    | { retainedCommit: string; retainedRef: string }
    | undefined;
  if (preparationMode === "ownWorktree") {
    const gitEvidence = await archiveTree(input, workspace, request);
    if (gitEvidence.disposition === "archive") {
      retained = {
        retainedCommit: gitEvidence.retainedCommit,
        retainedRef: gitEvidence.retainedRef,
      };
    }
  }
  return {
    disposition: "diagnostic_archive",
    diagnosticManifestId: packed.diagnosticManifestId,
    evidenceObjectIds: packed.evidenceObjectIds,
    evidenceDigest: packed.evidenceDigest,
    ...(retained ?? {}),
  };
}

export async function preserveOwnedWorkspace(
  input: ArchiveService, request: WorkspacePreserveRequest,
): Promise<WorkspacePreserveResult> {
  const { owner, command, payload: { generation, disposition, quiescenceId } } = request;
  const { workspace, preparationMode, managedRoot } = await retainedAllocation(input, owner, disposition);
  return withOperationalResourceLocks(
    {
      managedRoot,
      storeId: input.state.storeId,
      ...(workspace.repoPath
        ? { repositoryCacheLockPaths: [workspace.repoPath] }
        : {}),
      primaryPath: workspace.realPath,
      ...(workspace.runDir ? { runtimePath: workspace.runDir } : {}),
      logger: input.logger,
    },
    async () => {
    claimAllocation(input, workspace, owner, disposition, command.id);
    if (!await present(workspace.realPath) || (workspace.repoPath && !await registered(workspace)))
      throw noPreservation();
    const evidence = disposition === "archive"
      ? await archiveTree(input, workspace, request)
      : disposition === "diagnostic_archive"
        ? await preserveDiagnosticArchive(input, workspace, preparationMode, request)
        : await verifyDisposableAllocation(input.state, workspace, owner, disposition);
    const result = {
      handle: owner.workspaceHandle, claimId: owner.claimId, fence: owner.fence,
      generation, dispositionId: command.id, quiescenceId, ...evidence,
    };
    input.assertOwner();
    return { ...result, proof: workspaceEvidenceDigest(result) };
    },
  );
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

async function verifyDiagnosticArchive(
  state: HostState,
  workspace: WorkspaceRow,
  preparationMode: PreparationMode,
  archive: Extract<WorkspacePreserveResult, { disposition: "diagnostic_archive" }>,
): Promise<void> {
  if (
    archive.evidenceObjectIds.length === 0 ||
    !archive.evidenceObjectIds.includes(archive.diagnosticManifestId)
  ) {
    throw noPreservation();
  }
  const objectPairs: Array<{ objectId: string; sha256: string }> = [];
  for (const objectId of archive.evidenceObjectIds) {
    const row = state.getRuntimeObject(objectId);
    if (
      !row ||
      row.runId !== workspace.runId ||
      row.state !== "available" ||
      !row.sha256
    ) {
      throw noPreservation();
    }
    objectPairs.push({ objectId: row.id, sha256: row.sha256 });
  }
  if (
    computeDiagnosticEvidenceDigest(
      archive.diagnosticManifestId,
      objectPairs,
    ) !== archive.evidenceDigest
  ) {
    throw noPreservation();
  }
  if (archive.retainedCommit !== undefined || archive.retainedRef !== undefined) {
    if (
      preparationMode !== "ownWorktree" ||
      !archive.retainedCommit ||
      !archive.retainedRef
    ) {
      throw noPreservation();
    }
    await verifyArchive(workspace, {
      handle: archive.handle,
      generation: archive.generation,
      claimId: archive.claimId,
      fence: archive.fence,
      quiescenceId: archive.quiescenceId,
      dispositionId: archive.dispositionId,
      proof: archive.proof,
      disposition: "archive",
      retainedCommit: archive.retainedCommit,
      retainedRef: archive.retainedRef,
    });
  }
}

async function makeDirectoriesWritableForRemoval(rootDir: string): Promise<void> {
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) continue;
    await chmod(current, 0o700);
    const entries = await readdir(current, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        stack.push(join(current, entry.name));
      }
    }
  }
}

async function removeReadOnlyDirectoryTree(dirPath: string): Promise<void> {
  let entry;
  try {
    entry = await lstat(dirPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (entry.isSymbolicLink() || !entry.isDirectory() || (await realpath(dirPath)) !== dirPath) {
    throw new UnprovenWorkspaceRemoval(
      "Refused to remove non-canonical or symlinked workspace runtime directory",
    );
  }
  await makeDirectoriesWritableForRemoval(dirPath);
  await rm(dirPath, { recursive: true, force: true });
}

async function makeFilesAndDirectoriesWritableForRemoval(rootDir: string): Promise<void> {
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const current = stack.pop()!;
    let stat;
    try {
      stat = await lstat(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw error;
    }
    if (stat.isSymbolicLink()) continue;
    if (stat.isDirectory()) {
      await chmod(current, 0o700);
      const entries = await readdir(current, { withFileTypes: true });
      for (const entry of entries) {
        if (!entry.isSymbolicLink()) {
          stack.push(join(current, entry.name));
        }
      }
    } else if (stat.isFile()) {
      await chmod(current, stat.mode | 0o600);
    }
  }
}

const MAX_DOT_GIT_FILE_BYTES = 4096;

async function readDotGitPointerBounded(dotGitPath: string): Promise<string | null> {
  const openFlags =
    fsConstants.O_RDONLY |
    (process.platform === "win32"
      ? 0
      : (fsConstants.O_NOFOLLOW ?? 0) | (fsConstants.O_NONBLOCK ?? 0));
  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(dotGitPath, openFlags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_DOT_GIT_FILE_BYTES) return null;
    const buffer = Buffer.allocUnsafe(stat.size);
    let offset = 0;
    while (offset < stat.size) {
      const { bytesRead } = await handle.read(
        buffer,
        offset,
        stat.size - offset,
        offset,
      );
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return buffer.subarray(0, offset).toString("utf8");
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => {});
  }
}

async function resolveContextSiblingCacheRepo(
  ctxPath: string,
  repositoriesRoot: string,
): Promise<string | null> {
  try {
    const dotGit = await readDotGitPointerBounded(join(ctxPath, ".git"));
    if (dotGit === null) return null;
    const match = /^gitdir:\s*(.+)$/mu.exec(dotGit.trim());
    if (!match) return null;
    const gitDir = resolve(ctxPath, match[1].trim());
    // Typical layout: <repositoriesRoot>/<cacheHash>/.git/worktrees/<name>
    const worktreesDir = dirname(gitDir);
    const dotGitDir = dirname(worktreesDir);
    const cacheRepo = dirname(dotGitDir);
    if (dirname(cacheRepo) !== repositoriesRoot) return null;
    if ((await realpath(cacheRepo)) !== cacheRepo) return null;
    return cacheRepo;
  } catch {
    return null;
  }
}

async function discoverContextCacheLockPaths(
  input: ArchiveService,
  workspace: WorkspaceRow,
): Promise<string[]> {
  try {
    const canonicalRuntimeRoot = await realpath(input.runtimeRoot);
    const expectedRunDir = join(
      canonicalRuntimeRoot,
      ".maister",
      workspace.projectSlug,
      "runs",
      workspace.runId,
    );
    if (workspace.runDir !== expectedRunDir) return [];
    const contextRoot = join(expectedRunDir, "context");
    const rootStat = await lstat(contextRoot);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) return [];
    if ((await realpath(contextRoot)) !== contextRoot) return [];
    const repositoriesRoot = join(
      canonicalRuntimeRoot,
      ".maister",
      "managed-workspaces",
      "repositories",
    );
    const entries = await readdir(contextRoot, { withFileTypes: true });
    const caches = new Set<string>();
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const ctxPath = join(contextRoot, entry.name);
      const sibling = await resolveContextSiblingCacheRepo(
        ctxPath,
        repositoriesRoot,
      );
      if (sibling) caches.add(sibling);
    }
    return [...caches].sort();
  } catch {
    return [];
  }
}

async function cleanupContextWorktrees(
  input: ArchiveService,
  canonicalRuntimeRoot: string,
  contextRoot: string,
  heldCacheLocks: ReadonlySet<string>,
): Promise<string[]> {
  const deferredPruneCaches = new Set<string>();
  let rootStat;
  try {
    rootStat = await lstat(contextRoot);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (
    rootStat.isSymbolicLink() ||
    !rootStat.isDirectory() ||
    (await realpath(contextRoot)) !== contextRoot
  ) {
    throw new UnprovenWorkspaceRemoval(
      "Refused to remove non-canonical or symlinked workspace context directory",
    );
  }

  const repositoriesRoot = join(
    canonicalRuntimeRoot,
    ".maister",
    "managed-workspaces",
    "repositories",
  );
  const prunedCaches = new Set<string>();
  const removedContextPaths: string[] = [];
  const entries = await readdir(contextRoot, { withFileTypes: true });

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    input.assertOwner();
    const ctxPath = join(contextRoot, entry.name);
    if ((await realpath(ctxPath)) !== ctxPath) {
      throw new UnprovenWorkspaceRemoval(
        "Refused to remove non-canonical context repository checkout",
      );
    }
    removedContextPaths.push(ctxPath);
    const siblingCache = await resolveContextSiblingCacheRepo(
      ctxPath,
      repositoriesRoot,
    );
    await makeFilesAndDirectoriesWritableForRemoval(ctxPath);
    if (siblingCache && heldCacheLocks.has(siblingCache)) {
      try {
        await executeWorkspaceGit([
          "--no-replace-objects",
          "-C",
          siblingCache,
          "worktree",
          "remove",
          "--force",
          "--",
          ctxPath,
        ]);
      } catch {
        await rm(ctxPath, { recursive: true, force: true });
      }
      await executeWorkspaceGit([
        "--no-replace-objects",
        "-C",
        siblingCache,
        "worktree",
        "prune",
      ]);
      prunedCaches.add(siblingCache);
    } else {
      await rm(ctxPath, { recursive: true, force: true });
      if (siblingCache) deferredPruneCaches.add(siblingCache);
    }
  }

  // Fallback sweep: if any context checkout had a missing/corrupted .git file,
  // record sibling cache repos under managed-workspaces/repositories that still
  // reference one of this run's removed context paths for locked prune.
  if (removedContextPaths.length > 0) {
    let repoEntries: Dirent[] = [];
    try {
      repoEntries = await readdir(repositoriesRoot, { withFileTypes: true });
    } catch {
      repoEntries = [];
    }
    for (const repoEntry of repoEntries) {
      if (!repoEntry.isDirectory() || repoEntry.isSymbolicLink()) continue;
      const cacheRepo = join(repositoriesRoot, repoEntry.name);
      if (prunedCaches.has(cacheRepo)) continue;
      try {
        const raw = await executeWorkspaceGitBytes(
          [
            "--no-replace-objects",
            "-C",
            cacheRepo,
            "worktree",
            "list",
            "--porcelain",
            "-z",
          ],
          { maxBuffer: 16 * 1024 * 1024 },
        );
        const listed = raw
          .toString("utf8")
          .split("\0")
          .filter((line) => line.startsWith("worktree "))
          .map((line) => nativeGitPath(line.slice(9)));
        if (removedContextPaths.some((p) => listed.includes(p))) {
          if (heldCacheLocks.has(cacheRepo)) {
            await executeWorkspaceGit([
              "--no-replace-objects",
              "-C",
              cacheRepo,
              "worktree",
              "prune",
            ]);
          } else {
            deferredPruneCaches.add(cacheRepo);
          }
        }
      } catch {
        continue;
      }
    }
  }

  return [...deferredPruneCaches].sort();
}

async function cleanupRunRuntimeSubdirs(
  input: ArchiveService,
  workspace: WorkspaceRow,
  heldCacheLocks: ReadonlySet<string>,
): Promise<string[]> {
  const canonicalRuntimeRoot = await realpath(input.runtimeRoot);
  const expectedRunDir = join(
    canonicalRuntimeRoot,
    ".maister",
    workspace.projectSlug,
    "runs",
    workspace.runId,
  );
  if (workspace.runDir !== expectedRunDir) return [];
  let runDirStat;
  try {
    runDirStat = await lstat(expectedRunDir);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  if (
    runDirStat.isSymbolicLink() ||
    !runDirStat.isDirectory() ||
    (await realpath(expectedRunDir)) !== expectedRunDir
  ) {
    throw new UnprovenWorkspaceRemoval(
      "Workspace run runtime directory is not canonical",
    );
  }
  const deferredPrunes: string[] = [];
  for (const subdir of RUN_RUNTIME_CLEANUP_SUBDIRS) {
    input.assertOwner();
    const target = join(expectedRunDir, subdir);
    if (subdir === "context") {
      deferredPrunes.push(
        ...(await cleanupContextWorktrees(
          input,
          canonicalRuntimeRoot,
          target,
          heldCacheLocks,
        )),
      );
    }
    await removeReadOnlyDirectoryTree(target);
    if (await present(target)) {
      throw new WorkspaceGitEffectUnconfirmed(
        "The host could not prove removal of run runtime directory",
      );
    }
  }
  return deferredPrunes;
}

async function assertOperationalBranchIsNotSymbolic(
  git: readonly string[],
  branchRef: string,
): Promise<void> {
  try {
    await executeWorkspaceGit([
      ...git,
      "symbolic-ref",
      "--quiet",
      "--no-recurse",
      branchRef,
    ]);
  } catch (cause) {
    // Git exits 1 for a direct or absent ref. A dangling symref exits 0.
    if ((cause as { code?: unknown }).code === 1) return;
    throw new WorkspaceGitEffectUnconfirmed(
      "Could not verify whether the operational branch is symbolic",
      { cause },
    );
  }
  throw new WorkspaceGitEffectUnconfirmed(
    "Operational worktree branch was replaced with a symbolic ref",
  );
}

export async function releaseArchivedWorkspace(
  input: ArchiveService, request: WorkspaceReleaseRequest,
): Promise<WorkspaceReleaseResult> {
  const { owner, payload: { generation, dispositionId, quiescenceId, disposition, proof } } = request;
  const handle = owner.workspaceHandle;
  const { workspace, preparationMode, managedRoot } = await retainedAllocation(input, owner, disposition);
  const contextCacheLockPaths = await discoverContextCacheLockPaths(input, workspace);
  const cacheLockPaths = [
    ...new Set([
      ...(workspace.repoPath ? [workspace.repoPath] : []),
      ...contextCacheLockPaths,
    ]),
  ].sort();
  const heldCacheLocks = new Set(cacheLockPaths);
  let deferredPruneCaches: string[] = [];

  const result = await withOperationalResourceLocks(
    {
      managedRoot,
      storeId: input.state.storeId,
      repositoryCacheLockPaths: cacheLockPaths,
      primaryPath: workspace.realPath,
      ...(workspace.runDir ? { runtimePath: workspace.runDir } : {}),
      logger: input.logger,
    },
    async () => {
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
    if (archive.disposition === "archive") {
      await verifyArchive(workspace, archive);
    } else if (archive.disposition === "diagnostic_archive") {
      await verifyDiagnosticArchive(input.state, workspace, preparationMode, archive);
    } else if (exists) {
      const verified = await verifyDisposableAllocation(input.state, workspace, owner, archive.disposition);
      if (workspaceEvidenceDigest({ ...witness, ...verified }) !== sealed) throw noPreservation();
    }
    const ownedBranch = input.state.operationalIntegrity.getWorktreeBranch(handle);
    let expectedOwnedBranchTip: string | null = null;
    if (ownedBranch && !ownedBranch.deletedAt && workspace.repoPath) {
      const expectedRef = `refs/heads/maister-op/${workspace.runId}`;
      if (ownedBranch.branchRef !== expectedRef) {
        throw new UnprovenWorkspaceRemoval(
          "Recorded operational branch ref does not belong to this Run",
        );
      }
      const retainedCommit =
        "retainedCommit" in archive ? archive.retainedCommit : undefined;
      if (!retainedCommit || !GIT_OBJECT_ID.test(retainedCommit)) {
        throw new UnprovenWorkspaceRemoval(
          "Operational branch removal requires a sealed archive",
        );
      }

      // The archive's parent is the authorized head, including on release replay.
      const git = ["--no-replace-objects", "-C", workspace.repoPath];
      const archivedHead = await executeWorkspaceGit([
        ...git,
        "rev-parse",
        "--verify",
        retainedCommit + "^1^{commit}",
      ]);
      const currentRef = await executeWorkspaceGit([
        ...git,
        "for-each-ref",
        "--format=%(objectname)%09%(symref)%09%(refname)",
        ownedBranch.branchRef,
      ]);
      await assertOperationalBranchIsNotSymbolic(git, ownedBranch.branchRef);

      if (
        !GIT_OBJECT_ID.test(archivedHead) ||
        (currentRef !== "" &&
          currentRef !== `${archivedHead}\t\t${ownedBranch.branchRef}`)
      ) {
        throw new WorkspaceGitEffectUnconfirmed(
          "Operational branch no longer names the approved archived head",
        );
      }
      if (currentRef) expectedOwnedBranchTip = archivedHead;
    }
    if (exists) {
      input.assertOwner();
      input.state.journalWorkspaceRemoval(request.command.id, dispositionId, proof);
      if (workspace.repoPath) {
        await executeWorkspaceGit(["--no-replace-objects", "-C", workspace.repoPath, "worktree", "remove",
          "--force", "--", workspace.realPath]);
      } else if (archive.disposition === "diagnostic_archive") {
        await removeReadOnlyDirectoryTree(workspace.realPath);
      } else {
        await rmdir(workspace.realPath);
      }
    } else if (finishingJournaledRemoval && workspace.repoPath) {
      input.assertOwner();
      await executeWorkspaceGit(["--no-replace-objects", "-C", workspace.repoPath, "worktree", "prune"]);
    }
    if (ownedBranch && !ownedBranch.deletedAt && workspace.repoPath) {
      input.assertOwner();
      if (expectedOwnedBranchTip) {
        try {
          await executeWorkspaceGit([
            "--no-replace-objects",
            "-C",
            workspace.repoPath,
            "update-ref",
            "--no-deref",
            "-d",
            ownedBranch.branchRef,
            expectedOwnedBranchTip,
          ]);
        } catch (cause) {
          input.logger?.warn(
            {
              workspaceHandle: handle,
              ownedBranchRef: ownedBranch.branchRef,
              reason: "expected_old_mismatch",
            },
            "failed to delete operational worktree branch with expected-old SHA",
          );
          throw new WorkspaceGitEffectUnconfirmed(
            "Owned operational worktree branch changed before deletion",
            { cause },
          );
        }
      }
      const remainingRef = await executeWorkspaceGit([
        "--no-replace-objects",
        "-C",
        workspace.repoPath,
        "for-each-ref",
        "--format=%(objectname)",
        ownedBranch.branchRef,
      ]);
      if (remainingRef !== "") {
        throw new WorkspaceGitEffectUnconfirmed(
          "Owned operational worktree branch still exists after deletion",
        );
      }
      await assertOperationalBranchIsNotSymbolic(
        ["--no-replace-objects", "-C", workspace.repoPath],
        ownedBranch.branchRef,
      );
      input.state.operationalIntegrity.markWorktreeBranchDeleted(handle);
      input.logger?.info(
        {
          workspaceHandle: handle,
          ownedBranchRef: ownedBranch.branchRef,
        },
        "deleted exclusive host-private operational worktree branch",
      );
    }
    // The exclusive disposition claim excludes live or unverified workloads.
    // Keep setup data and duplicate-install fences until this exact release.
    if (preparationMode === "ownWorktree" && input.state.stateDirReal) {
      const setupDirectory = protectedFlowSetupDirectory({
        stateDir: input.state.stateDirReal, storeId: input.state.storeId,
        runId: workspace.runId, handle, generation,
      });

      input.assertOwner();
      await removeReadOnlyDirectoryTree(setupDirectory);
      if (await present(setupDirectory))
        throw new WorkspaceGitEffectUnconfirmed("The host could not prove removal of protected Flow setup data");
    }
    deferredPruneCaches = await cleanupRunRuntimeSubdirs(
      input,
      workspace,
      heldCacheLocks,
    );
    input.assertOwner();
    if (await present(workspace.realPath) || (workspace.repoPath && await registered(workspace)))
      throw new WorkspaceGitEffectUnconfirmed("The host could not prove removal of the retained workspace");
    const privateWorkspace = isPrivateWorkspace({
      kind: workspace.kind,
      preparationMode,
      disposition,
    });

    input.logger?.info(
      workspaceSafeLogFields(privateWorkspace, {
        dispositionId,
        runId: workspace.runId,
        workspaceHandle: handle,
        generation,
        disposition,
        gitRegistration: workspace.repoPath ? "removed" : "never_registered",
      }),
      "retained workspace release complete",
    );
    return {
      handle, generation, claimId: owner.claimId, fence: owner.fence, dispositionId, disposition, quiescenceId, proof,
      removed: true as const, gitRegistration: workspace.repoPath ? "removed" as const : "never_registered" as const,
    };
    },
  );

  // Prune any fallback context caches discovered outside the pre-acquired Tier-1
  // lock set strictly after releasing Tier-2/Tier-4 locks (preserving canonical order).
  for (const cacheRepo of deferredPruneCaches) {
    await withSqliteFileLock(cacheRepo, async () => {
      await executeWorkspaceGit([
        "--no-replace-objects",
        "-C",
        cacheRepo,
        "worktree",
        "prune",
      ]);
    }).catch(() => {});
  }

  return result;
}
