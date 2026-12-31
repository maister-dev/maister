import type { Logger } from "pino";
import type { WorkspaceClaudeSubagent } from "../../runtime/workspace-flow-persona";
import type { HostState, WorkspaceRow } from "./host-state";
import type { AddressedPackageSkillSource } from "./package-skill-home";
import type {
  AdoptWorkspacePayload,
  ContextMount,
  WorkspaceKind,
  WorkspaceRule,
} from "./types";

import { createHash, randomUUID } from "node:crypto";
import { lstat, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";

import { SupervisorError } from "./types";
import { isUnderRoot } from "./workspace-roots";
import {
  captureWorkspaceFileRoot,
  verifyWorkspaceFileRoot,
  type WorkspaceFileRoot,
  type WorkspaceFileRoots,
} from "./workspace-file-root";

// ADR-166 D7: opaque adopted-workspace handles. `POST /workspaces/adopt` is the
// ONLY path-bearing route; every later route derives its paths from the handle
// through `resolveForSession` — the single path-derivation function that
// feeds spawn (cwd + step log) and prompt confinement.

export type WorkspaceResolution = {
  executionWorkspaceId: string;
  runId: string;
  projectSlug: string;
  cwd: string;
  repoPath?: string;
  confineRoot?: string;
  runDir: string;
  logPath: string;
  contextMounts?: ContextMount[];
  ownershipKind?: "host_owned";
  readOnlyCheckout?: true;
  packageInstructions?: string;
  addressedPackageSkills?: readonly AddressedPackageSkillSource[];
  claudeSubagent?: WorkspaceClaudeSubagent;
};

export type ResolveForSessionInput = {
  stepId: string;
};

function runDirFor(runtimeRoot: string, projectSlug: string, runId: string) {
  return path.resolve(runtimeRoot, ".maister", projectSlug, "runs", runId);
}

function runPaths(runDir: string, stepId: string) {
  return {
    logPath: path.join(runDir, `${stepId}.log`),
  };
}

async function realpathOrNull(p: string): Promise<string | null> {
  try {
    return await realpath(p);
  } catch {
    return null;
  }
}

async function isDirectory(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

// A `.git` FILE is a linked worktree, never a repo root.
function isGitRepoRoot(p: string): Promise<boolean> {
  return isDirectory(path.join(p, ".git"));
}

// A linked worktree's `.git` is a FILE `gitdir: <path>` that resolves under
// `<repo>/.git/worktrees/`. A directory `.git` is a repo root, not a worktree.
// Every filesystem failure reads as "not a worktree" so it maps to a rule
// token, never a 500.
async function worktreeGitdir(worktree: string): Promise<string | null> {
  const dotGit = path.join(worktree, ".git");
  let content: string;

  try {
    if (!(await lstat(dotGit)).isFile()) return null;
    content = await readFile(dotGit, "utf8");
  } catch {
    return null;
  }

  const match = /^gitdir:\s*(.+?)\s*$/m.exec(content);

  if (!match) return null;

  const target = match[1];

  return path.isAbsolute(target) ? target : path.resolve(worktree, target);
}

// A context mount is a git checkout of either shape: a repo root (`.git`
// directory) or — the production shape, `git worktree add --detach` — a
// linked worktree (`.git` file whose gitdir exists).
async function isGitCheckout(p: string): Promise<boolean> {
  if (await isGitRepoRoot(p)) return true;

  const gitdir = await worktreeGitdir(p);

  return gitdir !== null && (await isDirectory(gitdir));
}

function hasParentSegment(p: string): boolean {
  return p.split(path.sep).includes("..");
}

function sameWorkspaceFileRoot(
  a: WorkspaceFileRoot,
  b: WorkspaceFileRoot,
): boolean {
  return (
    a.realPath === b.realPath &&
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.birthtimeNs === b.birthtimeNs
  );
}

export type WorkspaceRegistryOptions = {
  state: HostState;
  roots: string[];
  excludedRoots?: readonly string[];
  runtimeRoot: string;
  logger: Logger;
  now?: () => Date;
  isWorkspaceLive?: (id: string) => boolean;
};

// Empty-directory adoption precedes session.create and has no purpose yet.
function workspaceLogIdentity(handle: WorkspaceRow) {
  return handle.kind === "directory"
    ? { kind: handle.kind }
    : { kind: handle.kind, executionWorkspaceId: handle.id, runId: handle.runId, projectSlug: handle.projectSlug };
}

export class WorkspaceRegistry {
  private readonly log: Logger;
  private readonly now: () => Date;

  constructor(private readonly opts: WorkspaceRegistryOptions) {
    this.log = opts.logger.child({ component: "workspace-registry" });
    this.now = opts.now ?? (() => new Date());
  }

  get roots(): readonly string[] {
    return this.opts.roots;
  }

  async adopt(
    payload: AdoptWorkspacePayload,
  ): Promise<{ handle: WorkspaceRow; replayed: boolean }> {
    const fileRoots = await this.validate(payload);
    const realPath = fileRoots.workspace.realPath;

    if (payload.owner) {
      const expected = createHash("sha256")
        .update(JSON.stringify([payload.owner.companyId, payload.runId]))
        .digest("hex");

      if (
        path.basename(realPath) !== expected ||
        path.basename(path.dirname(realPath)) !== ".company"
      )
        throw this.reject("owner_mismatch", payload.path);
    }
    const contextMounts = payload.contextMounts
      ? await this.validateMounts(payload.contextMounts)
      : null;
    const existing = this.opts.state.findWorkspaceByRealPath(
      payload.runId,
      realPath,
    );

    if (existing) {
      if ((existing.companyId ?? null) !== (payload.owner?.companyId ?? null))
        throw this.reject("owner_mismatch", payload.path);
      // Pre-v28 workspace rows lack a file-root witness, so re-adoption cannot
      // prove physical directory identity without inventing a witness. Refuse
      // explicitly (same-commandId retries are still served from receipts, and
      // callers must release and freshly adopt to obtain a witnessed handle).
      if (!existing.fileRoots) {
        throw this.reject("owner_mismatch", payload.path);
      }
      if (
        !sameWorkspaceFileRoot(
          existing.fileRoots.workspace,
          fileRoots.workspace,
        ) ||
        Boolean(existing.fileRoots.repo) !== Boolean(fileRoots.repo) ||
        (existing.fileRoots.repo &&
          fileRoots.repo &&
          !sameWorkspaceFileRoot(existing.fileRoots.repo, fileRoots.repo))
      ) {
        throw this.reject("symlink_escape", payload.path);
      }
      await this.verifyRootOrReject(
        existing.fileRoots.workspace,
        "symlink_escape",
      );
      if (existing.fileRoots.repo) {
        await this.verifyRootOrReject(existing.fileRoots.repo, "not_a_repo");
      }
      this.log.info(
        {
          ...workspaceLogIdentity(existing),
          replayed: true,
        },
        "workspace-adopted",
      );

      return { handle: existing, replayed: true };
    }

    const handle: WorkspaceRow = {
      ...(payload.owner ? { companyId: payload.owner.companyId } : {}),
      id: `ws_${randomUUID().replace(/-/g, "")}`,
      runId: payload.runId,
      projectSlug: payload.projectSlug,
      kind: payload.kind,
      path: payload.path,
      realPath,
      fileRoots,
      repoPath: payload.repoPath ?? null,
      runDir: runDirFor(
        this.opts.runtimeRoot,
        payload.projectSlug,
        payload.runId,
      ),
      contextMounts,
      adoptedAt: this.now().toISOString(),
      releasedAt: null,
    };

    this.opts.state.insertWorkspace(handle);
    this.log.info(
      {
        ...workspaceLogIdentity(handle),
        replayed: false,
      },
      "workspace-adopted",
    );

    return { handle, replayed: false };
  }

  get(id: string): WorkspaceRow | null {
    return this.opts.state.getWorkspace(id);
  }

  async release(id: string): Promise<boolean> {
    const handle = this.opts.state.getWorkspace(id);

    if (!handle)
      throw new SupervisorError("PRECONDITION", "unknown execution workspace", {
        details: { reason: "unknown_workspace" },
      });
    const mode = this.opts.state.getWorkspaceExecutionState(id)?.preparationMode;

    if (!handle.releasedAt && (mode === "ownWorktree" || mode === "readOnlyCheckout" || mode === "emptyDirectory"))
      throw new SupervisorError("PRECONDITION", "Workspace release requires verified preservation", {
        details: { reason: "retained_disposition_required" },
      });
    const librarianRoot =
      handle.kind === "directory" && handle.projectSlug === "_librarian"
        ? await realpath(
            path.join(this.opts.runtimeRoot, ".maister", "_librarian"),
          )
        : null;

    if (librarianRoot && path.dirname(handle.realPath) !== librarianRoot)
      throw new SupervisorError(
        "PRECONDITION",
        "librarian workspace path escaped runtime root",
        {
          details: { reason: "invalid_librarian_workspace" },
        },
      );
    if (librarianRoot && this.opts.isWorkspaceLive?.(id))
      throw new SupervisorError(
        "CONFLICT",
        "librarian workspace has a live session",
        {
          details: { reason: "workspace_in_use" },
        },
      );
    if (librarianRoot) {
      const claudeDir =
        process.env.CLAUDE_CONFIG_DIR ??
        (process.env.HOME ? path.join(process.env.HOME, ".claude") : null);

      if (!claudeDir)
        throw new SupervisorError(
          "PRECONDITION",
          "HOME or CLAUDE_CONFIG_DIR is required to purge librarian transcripts",
        );
      await rm(handle.realPath, { recursive: true, force: true });
      const encoded = handle.realPath.replace(/[^a-zA-Z0-9]/g, "-");

      await rm(path.join(claudeDir, "projects", encoded), {
        recursive: true,
        force: true,
      });
      this.log.info(
        { executionWorkspaceId: id },
        "librarian workspace and transcripts purged",
      );
    }

    const released = this.opts.state.releaseWorkspace(
      id,
      this.now().toISOString(),
    );

    if (released) {
      this.log.info(workspaceLogIdentity(handle), "workspace-released");
    }

    return released;
  }

  resolveForSession(
    executionWorkspaceId: string,
    input: ResolveForSessionInput,
  ): WorkspaceResolution {
    const handle = this.opts.state.getWorkspace(executionWorkspaceId);

    if (!handle) {
      throw new SupervisorError("PRECONDITION", "unknown execution workspace", {
        details: { reason: "unknown_workspace" },
      });
    }

    if (handle.releasedAt) {
      throw new SupervisorError(
        "PRECONDITION",
        "execution workspace has been released",
        { details: { reason: "workspace_released", runId: handle.runId } },
      );
    }

    const kind = handle.kind as WorkspaceKind;
    const resolution: WorkspaceResolution = {
      executionWorkspaceId: handle.id,
      runId: handle.runId,
      projectSlug: handle.projectSlug,
      cwd: handle.path,
      runDir: handle.runDir,
      ...runPaths(handle.runDir, input.stepId),
      contextMounts:
        (handle.contextMounts as ContextMount[] | null) ?? undefined,
    };

    if (kind === "git_worktree" && handle.repoPath) {
      resolution.repoPath = handle.repoPath;
    } else if (kind === "repo_checkout") {
      resolution.repoPath = handle.path;
    } else if (kind === "directory") {
      resolution.confineRoot = handle.path;
    }

    return resolution;
  }

  // The path may identify a private Run. Never include it in supervisor logs.
  private reject(
    rule: WorkspaceRule,
    offendingPath: string,
    context: {
      repoPath?: string;
      roots?: readonly string[];
      mount?: string;
    } = {},
  ): SupervisorError {
    this.log.debug(
      { rule },
      "workspace-rejected",
    );

    return new SupervisorError(
      "PRECONDITION",
      `workspace path rejected: ${rule} (${offendingPath})`,
      {
        details: {
          reason: "workspace_rejected",
          rule,
          ...(context.mount ? { mount: context.mount } : {}),
        },
      },
    );
  }

  private async insideExcludedRoot(real: string): Promise<boolean> {
    const stateDir = this.opts.state.stateDirReal;

    if (stateDir !== null && isUnderRoot(stateDir, real)) return true;
    for (const excluded of this.opts.excludedRoots ?? []) {
      const resolved = (await realpathOrNull(excluded)) ?? path.resolve(excluded);

      if (isUnderRoot(resolved, real)) return true;
    }

    return false;
  }

  private async captureRootOrReject(
    rawPath: string,
    expectedReal: string,
    rule: WorkspaceRule,
  ): Promise<WorkspaceFileRoot> {
    try {
      return await captureWorkspaceFileRoot(rawPath, expectedReal);
    } catch {
      throw this.reject(rule, rawPath);
    }
  }

  private async verifyRootOrReject(
    root: WorkspaceFileRoot,
    rule: WorkspaceRule,
  ): Promise<void> {
    try {
      await verifyWorkspaceFileRoot(root);
    } catch {
      throw this.reject(rule, root.path);
    }
  }

  // Bind the same physical directories that passed the D7 kind checks.
  private async validate(
    payload: AdoptWorkspacePayload,
  ): Promise<WorkspaceFileRoots> {
    const { kind } = payload;

    for (const candidate of [payload.path, payload.repoPath]) {
      if (candidate === undefined) continue;
      if (!path.isAbsolute(candidate)) {
        throw this.reject("relative_path", candidate);
      }
      if (hasParentSegment(candidate)) {
        throw this.reject("parent_segment", candidate);
      }
    }

    const real = await realpathOrNull(payload.path);

    if (!real) throw this.reject("not_found", payload.path);

    if (await this.insideExcludedRoot(real)) {
      throw this.reject("inside_state_dir", payload.path);
    }

    if (kind === "git_worktree" || kind === "directory") {
      const realUnderRoots = this.opts.roots.some((root) =>
        isUnderRoot(root, real),
      );

      if (!realUnderRoots) {
        const lexicalUnderRoots = this.opts.roots.some((root) =>
          isUnderRoot(root, path.resolve(payload.path)),
        );

        throw this.reject(
          lexicalUnderRoots ? "symlink_escape" : "outside_roots",
          payload.path,
          { roots: this.opts.roots },
        );
      }
    }

    const workspace = await this.captureRootOrReject(
      payload.path,
      real,
      "not_found",
    );

    if (kind === "git_worktree") {
      const repoPath = payload.repoPath as string;
      const repoReal = await realpathOrNull(repoPath);

      if (!repoReal) {
        throw this.reject("not_a_repo", repoPath);
      }
      const repo = await this.captureRootOrReject(
        repoPath,
        repoReal,
        "not_a_repo",
      );

      if (!(await isGitRepoRoot(repoReal))) {
        throw this.reject("not_a_repo", repoPath);
      }

      const gitdir = await worktreeGitdir(real);
      const gitdirReal = gitdir ? await realpathOrNull(gitdir) : null;
      const worktreesDir = path.join(repoReal, ".git", "worktrees");

      if (!gitdirReal || !isUnderRoot(worktreesDir, gitdirReal)) {
        throw this.reject("gitdir_mismatch", payload.path, { repoPath });
      }

      await this.verifyRootOrReject(workspace, "symlink_escape");
      await this.verifyRootOrReject(repo, "not_a_repo");

      return { workspace, repo };
    }

    if (kind === "repo_checkout") {
      const repoPath = payload.repoPath as string;

      if (!(await isGitRepoRoot(real))) {
        throw this.reject("not_a_repo", payload.path);
      }

      const repoReal = await realpathOrNull(repoPath);

      if (!repoReal || repoReal !== real) {
        throw this.reject("repo_path_mismatch", payload.path, { repoPath });
      }

      await this.verifyRootOrReject(workspace, "symlink_escape");
    }

    return { workspace };
  }

  // Every mount must be a git checkout the host can actually read; the stored
  // path is its realpath. Refusals carry the mount's slug.
  private async validateMounts(
    mounts: ContextMount[],
  ): Promise<ContextMount[]> {
    const resolved: ContextMount[] = [];

    for (const mount of mounts) {
      const context = { mount: mount.slug };

      if (!path.isAbsolute(mount.path)) {
        throw this.reject("relative_path", mount.path, context);
      }
      if (hasParentSegment(mount.path)) {
        throw this.reject("parent_segment", mount.path, context);
      }

      const real = await realpathOrNull(mount.path);

      if (!real || !(await isDirectory(real))) {
        throw this.reject("not_found", mount.path, context);
      }
      if (await this.insideExcludedRoot(real)) {
        throw this.reject("inside_state_dir", mount.path, context);
      }
      if (!(await isGitCheckout(real))) {
        throw this.reject("not_a_repo", mount.path, context);
      }

      resolved.push({ ...mount, path: real });
    }

    return resolved;
  }
}
