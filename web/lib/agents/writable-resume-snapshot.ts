import "server-only";

import type { WorkspaceRestartState } from "../../../runtime/workspace-prepare";
import type { Db } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, readlink, realpath } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { executionAssignments, hitlRequests, runs, workspaces } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readAddressedWorkspaceChangeSummary } from "@/lib/execution-host/workspace-preparation";
import { executeRepositoryGit, executeReviewedRepositoryGit } from "@/lib/project-config-persistence/git-process";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";

const log = pino({
  name: "writable-resume-snapshot",
  level: process.env.LOG_LEVEL ?? "info",
});

export const PARKED_WRITABLE_SNAPSHOT_VERSION = 1 as const;

type SnapshotLimitAxis = "file_bytes" | "total_bytes" | "entries" | "representation"
  | "git_listing_bytes" | "host_summary_bytes";

function snapshotLimitAxis(value: unknown): SnapshotLimitAxis | undefined {
  if (value === "file_bytes" || value === "total_bytes" || value === "entries" || value === "representation" ||
      value === "git_listing_bytes" || value === "host_summary_bytes")
    return value;
}

/** Elapsed time, transport failures and checkout races are retryable. */
export function permanentSnapshotLimit(cause: unknown): SnapshotLimitAxis | undefined {
  if (typeof cause === "object" && cause && "code" in cause &&
      cause.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER")
    return "git_listing_bytes";
  if (!isMaisterError(cause) || cause.code !== "PRECONDITION") return undefined;
  switch (cause.details?.reason) {
    case "workspace_diff_too_large":
      return "host_summary_bytes";
    case "writable_resume_snapshot_limit":
      return snapshotLimitAxis(cause.details?.limitAxis);
    case "unsupported_checkout":
    case "writable_resume_invalid_path":
    case "writable_resume_special_file":
      return "representation";
  }
}

export type ParkedWritableWorktreeSnapshot = Readonly<{
  version: 1;
  capturedAt: string;
  ownershipKind: "local" | "host_owned";
  workspaceId: string | null;
  worktreePath: string | null;
  parentRepoPath: string | null;
  executionWorkspaceId: string | null;
  workspaceGeneration: number | null;
  branch: string | null;
  headRef?: string;
  headSha: string | null;
  statusDigest: string | null;
  /** Quiescent checkout retained for human disposition only. Never a resume witness. */
  limitAxis?: SnapshotLimitAxis;
  acpSessionId: string;
  executionHostId: string;
}>;

export type LocalWorktreeDigestLimits = Readonly<{
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxEntries?: number;
  maxDurationMs?: number;
}>;

export const WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES = 32 * 1024 * 1024;
export const WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES = 128 * 1024 * 1024;
export const WRITABLE_RESUME_DEFAULT_MAX_ENTRIES = 20_000;
export const WRITABLE_RESUME_DEFAULT_MAX_DURATION_MS = 20_000;
const READ_CHUNK_BYTES = 64 * 1024;

const GIT_PROBE_OPTIONS = {
  timeout: 30_000,
  maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
} as const;

function normalizeAndValidateRelativePath(rawRelPath: string): string {
  const trimmed = rawRelPath.replace(/\/+$/u, "");

  if (
    trimmed.length === 0 ||
    trimmed.includes("\0") ||
    trimmed.startsWith("/") ||
    path.isAbsolute(trimmed)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint encountered an invalid relative path",
      { details: { reason: "writable_resume_invalid_path" } },
    );
  }

  const segments = trimmed.split("/");

  if (
    segments.some(
      (segment) =>
        segment.length === 0 ||
        segment === "." ||
        segment === ".." ||
        segment.includes("\\"),
    )
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint encountered a path traversal segment",
      { details: { reason: "writable_resume_invalid_path" } },
    );
  }

  return trimmed;
}

function isWithinRoot(rootReal: string, candidate: string): boolean {
  const rel = path.relative(rootReal, candidate);

  return (
    rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
  );
}

function parsePorcelainZPaths(stdout: string): string[] {
  const tokens = stdout.split("\0");
  const paths = new Set<string>();

  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];

    if (!entry || entry.length < 4) continue;
    const x = entry[0];
    const y = entry[1];
    const filePath = entry.slice(3);

    if (filePath.length > 0) {
      paths.add(normalizeAndValidateRelativePath(filePath));
    }
    // Rename or copy entries in `-z` porcelain emit an extra NUL-terminated original path.
    if (x === "R" || x === "C" || y === "R" || y === "C") {
      const origPath = tokens[i + 1];

      if (origPath && origPath.length > 0) {
        paths.add(normalizeAndValidateRelativePath(origPath));
      }
      i += 1;
    }
  }

  return [...paths].sort();
}

/**
 * Compute exact HEAD commit and a deterministic SHA-256 digest over git index
 * state (`ls-files -s -z`), git porcelain status (`status --porcelain=v1 -z
 * --untracked-files=all`), and the exact bounded working-tree bytes (including
 * nested Git repositories / dirty submodules) of every dirty tracked or
 * untracked path.
 */
export async function computeLocalWorktreeStateDigest(
  cwd: string,
  limits?: LocalWorktreeDigestLimits,
): Promise<{
  headSha: string;
  statusDigest: string;
}> {
  const maxFileBytes =
    limits?.maxFileBytes ?? WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES;
  const maxTotalBytes =
    limits?.maxTotalBytes ?? WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES;
  const maxEntries =
    limits?.maxEntries ?? WRITABLE_RESUME_DEFAULT_MAX_ENTRIES;
  const maxDurationMs =
    limits?.maxDurationMs ?? WRITABLE_RESUME_DEFAULT_MAX_DURATION_MS;
  const startedAt = performance.now();
  const deadline = startedAt + maxDurationMs;

  const candidateRoot = path.resolve(cwd);
  const rootStat = await lstat(candidateRoot);

  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint root is missing or not a directory",
      { details: { reason: "writable_resume_root_invalid" } },
    );
  }
  const rootReal = await realpath(candidateRoot);

  const headRes = await executeRepositoryGit(
    rootReal,
    ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "HEAD"],
    GIT_PROBE_OPTIONS,
  );
  const headSha = headRes.stdout.trim();
  const statusRes = await executeReviewedRepositoryGit(
    rootReal,
    [
      "-c",
      "core.fsmonitor=false",
      "status",
      "--porcelain=v1",
      "-z",
      "--untracked-files=all",
      "--ignore-submodules=none",
    ],
    GIT_PROBE_OPTIONS,
  );
  const indexRes = await executeReviewedRepositoryGit(
    rootReal,
    ["-c", "core.fsmonitor=false", "ls-files", "-s", "-z"],
    GIT_PROBE_OPTIONS,
  );

  const hash = createHash("sha256");

  hash.update("head\0");
  hash.update(headSha);
  hash.update("\0status\0");
  hash.update(statusRes.stdout);
  hash.update("\0index\0");
  hash.update(indexRes.stdout);

  const { O_RDONLY, O_NOFOLLOW = 0, O_NONBLOCK = 0 } = constants;
  const openFlags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  let totalBytes = 0;
  let entryCount = 0;
  let sharedBuffer: Buffer | null = null;

  const checkBounds = (entries = entryCount): void => {
    if (performance.now() >= deadline) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint snapshot exceeded time limit",
        {
          details: {
            reason: "writable_resume_snapshot_limit",
            limitAxis: "time",
          },
        },
      );
    }
    if (entries > maxEntries) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint snapshot exceeded entry limit",
        {
          details: {
            reason: "writable_resume_snapshot_limit",
            limitAxis: "entries",
          },
        },
      );
    }
    if (totalBytes > maxTotalBytes) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint snapshot exceeded byte limit",
        {
          details: {
            reason: "writable_resume_snapshot_limit",
            limitAxis: "total_bytes",
          },
        },
      );
    }
  };

  const hashEntry = async (relPath: string): Promise<void> => {
    entryCount += 1;
    checkBounds();

    const absPath = path.join(rootReal, ...relPath.split("/"));

    if (!isWithinRoot(rootReal, absPath)) {
      throw new MaisterError(
        "PRECONDITION",
        "Writable checkpoint path escaped worktree root",
        { details: { reason: "writable_resume_invalid_path" } },
      );
    }

    hash.update("\0path\0");
    hash.update(relPath);
    hash.update("\0");

    let st: Awaited<ReturnType<typeof lstat>>;

    try {
      st = await lstat(absPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        hash.update("missing\0");

        return;
      }
      throw error;
    }

    const mode = st.mode & 0o777;

    if (st.isSymbolicLink()) {
      const target = await readlink(absPath, { encoding: "buffer" });

      totalBytes += target.byteLength;
      checkBounds();
      hash.update("symlink\0");
      hash.update(String(mode));
      hash.update("\0");
      hash.update(target);

      return;
    }

    if (st.isFile()) {
      if (st.size > maxFileBytes) {
        throw new MaisterError(
          "PRECONDITION",
          "Dirty file exceeds writable checkpoint byte limit",
          {
            details: {
              reason: "writable_resume_snapshot_limit",
              limitAxis: "file_bytes",
            },
          },
        );
      }
      if (totalBytes + st.size > maxTotalBytes) {
        throw new MaisterError(
          "PRECONDITION",
          "Writable checkpoint snapshot exceeded total byte limit",
          {
            details: {
              reason: "writable_resume_snapshot_limit",
              limitAxis: "total_bytes",
            },
          },
        );
      }

      const handle = await open(absPath, openFlags);
      let primaryError: unknown;

      try {
        const opened = await handle.stat();

        if (
          !opened.isFile() ||
          opened.ino !== st.ino ||
          opened.dev !== st.dev ||
          opened.size !== st.size
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "Dirty file changed while snapshotting writable checkpoint",
            { details: { reason: "writable_resume_snapshot_race" } },
          );
        }

        const fileHash = createHash("sha256");
        const buffer = (sharedBuffer ??= Buffer.alloc(READ_CHUNK_BYTES));
        let count = 0;

        for (;;) {
          checkBounds();
          const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);

          if (bytesRead === 0) break;
          count += bytesRead;
          totalBytes += bytesRead;
          if (count > st.size) {
            throw new MaisterError(
              "PRECONDITION",
              "Dirty file grew while snapshotting writable checkpoint",
              { details: { reason: "writable_resume_snapshot_race" } },
            );
          }
          if (count > maxFileBytes) {
            throw new MaisterError(
              "PRECONDITION",
              "Dirty file exceeds writable checkpoint byte limit",
              {
                details: {
                  reason: "writable_resume_snapshot_limit",
                  limitAxis: "file_bytes",
                },
              },
            );
          }
          checkBounds();
          fileHash.update(buffer.subarray(0, bytesRead));
        }

        const closed = await handle.stat();

        if (
          count !== st.size ||
          closed.size !== st.size ||
          closed.mtimeMs !== st.mtimeMs
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "Dirty file changed before writable checkpoint snapshot finished",
            { details: { reason: "writable_resume_snapshot_race" } },
          );
        }

        hash.update("file\0");
        hash.update(String(mode));
        hash.update("\0");
        hash.update(String(count));
        hash.update("\0");
        hash.update(fileHash.digest("hex"));
      } catch (err) {
        primaryError = err;
        throw err;
      } finally {
        try {
          await handle.close();
        } catch (closeErr) {
          if (primaryError === undefined) throw closeErr;
        }
      }

      return;
    }

    if (st.isDirectory()) {
      const dirReal = await realpath(absPath);

      if (dirReal !== absPath || !isWithinRoot(rootReal, dirReal)) {
        throw new MaisterError(
          "PRECONDITION",
          "Directory escaped writable checkpoint root via symlink race",
          { details: { reason: "writable_resume_symlink_race" } },
        );
      }
      hash.update("dir\0");
      hash.update(String(mode));
      hash.update("\0");

      const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
      const children = (await readdir(absPath, { encoding: "buffer" })).map((name) => {
        try {
          return decoder.decode(name);
        } catch (cause) {
          throw new MaisterError("PRECONDITION", "Cannot represent nested writable checkout path", {
            cause, details: { reason: "unsupported_checkout" },
          });
        }
      }).sort();

      if (children.includes(".git")) {
        const dotGitPath = path.join(absPath, ".git");
        const dotGitStat = await lstat(dotGitPath);

        // Submodules / linked worktrees store their gitdir outside the working
        // directory via a `.git` file; probe HEAD and index so HEAD/staging
        // mutations inside the submodule change statusDigest deterministically.
        if (dotGitStat.isFile()) {
          let nestedHead = "unborn";

          try {
            const nestedHeadRes = await executeRepositoryGit(
              absPath,
              ["-c", "core.fsmonitor=false", "rev-parse", "--verify", "HEAD"],
              GIT_PROBE_OPTIONS,
            );

            nestedHead = nestedHeadRes.stdout.trim();
          } catch {
            // Unborn nested repository without commits yet.
          }
          const nestedIndexRes = await executeReviewedRepositoryGit(
            absPath,
            ["-c", "core.fsmonitor=false", "ls-files", "-s", "-z"],
            GIT_PROBE_OPTIONS,
          );

          hash.update("nested-git\0");
          hash.update(nestedHead);
          hash.update("\0");
          hash.update(nestedIndexRes.stdout);
          hash.update("\0");
        }
      }

      for (const child of children) {
        if (
          child.length === 0 ||
          child === "." ||
          child === ".." ||
          child.includes("/") ||
          child.includes("\0")
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "Writable checkpoint encountered an invalid directory entry name",
            { details: { reason: "writable_resume_invalid_path" } },
          );
        }
        await hashEntry(`${relPath}/${child}`);
      }

      return;
    }

    throw new MaisterError(
      "PRECONDITION",
      "Special file cannot be snapshotted for writable checkpoint",
      { details: { reason: "writable_resume_special_file" } },
    );
  };

  const dirtyPaths = parsePorcelainZPaths(statusRes.stdout);

  // Refuse an oversized porcelain list before walking thousands of entries.
  checkBounds(dirtyPaths.length);
  for (const relPath of dirtyPaths) {
    await hashEntry(relPath);
  }

  return {
    headSha,
    statusDigest: hash.digest("hex"),
  };
}

export function parseParkedWritableWorktreeSnapshot(
  schema: unknown,
): ParkedWritableWorktreeSnapshot | null {
  if (!schema || typeof schema !== "object") return null;
  const raw = (schema as Record<string, unknown>).parkedWorkspaceSnapshot;

  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;

  if (
    obj.version !== PARKED_WRITABLE_SNAPSHOT_VERSION ||
    typeof obj.capturedAt !== "string" ||
    (obj.ownershipKind !== "local" && obj.ownershipKind !== "host_owned") ||
    typeof obj.acpSessionId !== "string" ||
    typeof obj.executionHostId !== "string"
  ) {
    return null;
  }

  return {
    version: 1,
    capturedAt: obj.capturedAt,
    ownershipKind: obj.ownershipKind,
    workspaceId: typeof obj.workspaceId === "string" ? obj.workspaceId : null,
    worktreePath:
      typeof obj.worktreePath === "string" ? obj.worktreePath : null,
    parentRepoPath:
      typeof obj.parentRepoPath === "string" ? obj.parentRepoPath : null,
    executionWorkspaceId:
      typeof obj.executionWorkspaceId === "string"
        ? obj.executionWorkspaceId
        : null,
    workspaceGeneration:
      typeof obj.workspaceGeneration === "number"
        ? obj.workspaceGeneration
        : null,
    branch: typeof obj.branch === "string" ? obj.branch : null,
    ...(typeof obj.headRef === "string" && { headRef: obj.headRef }),
    headSha: typeof obj.headSha === "string" ? obj.headSha : null,
    statusDigest:
      typeof obj.statusDigest === "string" ? obj.statusDigest : null,
    ...(obj.limitAxis !== undefined && { limitAxis: snapshotLimitAxis(obj.limitAxis) }),
    acpSessionId: obj.acpSessionId,
    executionHostId: obj.executionHostId,
  };
}

export function hostWorktreeDigest({ head, tree, indexDigest }: WorkspaceRestartState): string {
  return createHash("sha256")
    .update(JSON.stringify({ head, tree, indexDigest }))
    .digest("hex");
}

function unavailableCheckpoint(runId: string, reason: string, cause?: unknown): never {
  log.warn({ runId, reason }, "[FIX:B10] writable checkpoint deferred until custody can be verified");
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The parked writable checkout could not be verified. Checkpoint activation will retry.",
    { cause, details: { reason: "resumed_worktree_missing" } },
  );
}

/**
 * Capture checkout identity after confirmed quiescence. Only a versioned
 * question offers a non-resuming answer when the digest cannot be captured.
 */
export async function captureAssignedQuestionCheckpoint(
  db: Db,
  runId: string,
): Promise<ParkedWritableWorktreeSnapshot | null> {
  const [run] = await db
    .select({
      id: runs.id,
      runKind: runs.runKind,
      executionRole: runs.executionRole,
      agentWorkspace: runs.agentWorkspace,
      executionAssignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .where(eq(runs.id, runId))
    .limit(1);

  if (!run || run.runKind !== "agent" || run.executionRole !== "primary") return null;

  const activeSession = await loadActiveRunSession(db, runId);

  if (!activeSession?.acpSessionId) {
    if (run.agentWorkspace === "worktree") unavailableCheckpoint(runId, "session_missing");
    return null;
  }

  const [assignment] = run.executionAssignmentId
    ? await db
        .select({
          executionHostId: executionAssignments.executionHostId,
          executionWorkspaceId: executionAssignments.executionWorkspaceId,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, run.executionAssignmentId))
        .limit(1)
    : await db
        .select({
          executionHostId: executionAssignments.executionHostId,
          executionWorkspaceId: executionAssignments.executionWorkspaceId,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.runId, runId))
        .orderBy(desc(executionAssignments.epoch))
        .limit(1);

  if (!assignment?.executionHostId) {
    if (run.agentWorkspace === "worktree") unavailableCheckpoint(runId, "assignment_missing");
    return null;
  }

  const [ws] = await db
    .select({
      id: workspaces.id,
      projectId: workspaces.projectId,
      companyId: workspaces.companyId,
      runId: workspaces.runId,
      ownershipKind: workspaces.ownershipKind,
      worktreePath: workspaces.worktreePath,
      parentRepoPath: workspaces.parentRepoPath,
      branch: workspaces.branch,
      executionHostId: workspaces.executionHostId,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      workspaceGeneration: workspaces.workspaceGeneration,
      baseCommit: workspaces.baseCommit,
      preparationAssignmentId: workspaces.preparationAssignmentId,
      removedAt: workspaces.removedAt,
    })
    .from(workspaces)
    .where(and(eq(workspaces.runId, runId), isNull(workspaces.removedAt)))
    .limit(1);

  const ownershipKind =
    ws?.ownershipKind === "host_owned" ? "host_owned" : "local";

  let headSha: string | null = null;
  let headRef: string | undefined;
  let statusDigest: string | null = null;
  let limitAxis: SnapshotLimitAxis | undefined;

  if ((run.agentWorkspace ?? "none") === "worktree") {
    if (!ws) unavailableCheckpoint(runId, "worktree_missing");
    try {
      if (ownershipKind === "local") {
        if (!ws.worktreePath) unavailableCheckpoint(runId, "worktree_missing");
        const digest = await computeLocalWorktreeStateDigest(ws.worktreePath);

        headSha = digest.headSha;
        statusDigest = digest.statusDigest;
      } else {
        const summary = await readAddressedWorkspaceChangeSummary(
          db, ws, { fingerprint: "current" }, AbortSignal.timeout(10_000),
        );
        if (!summary.restart?.headRef) unavailableCheckpoint(runId, "host_checkpoint_incomplete");
        headSha = summary.restart.head;
        headRef = summary.restart.headRef;
        statusDigest = hostWorktreeDigest(summary.restart);
      }
    } catch (cause) {
      if (isMaisterError(cause) && cause.details?.reason === "resumed_worktree_missing") throw cause;
      // A permanent bound cannot be repaired by repeating capture after the
      // owner edits the checkout. Preserve custody and forbid writable resume.
      limitAxis = permanentSnapshotLimit(cause);
      if (!limitAxis)
        unavailableCheckpoint(runId, ownershipKind === "local" ? "worktree_probe_failed" : "host_probe_failed", cause);
      log.warn({ runId, ownershipKind, limitAxis }, "[FIX:AC04] parked checkout retained without writable resume evidence");
    }
  }

  const snapshot: ParkedWritableWorktreeSnapshot = {
    version: PARKED_WRITABLE_SNAPSHOT_VERSION,
    capturedAt: new Date().toISOString(),
    ownershipKind,
    workspaceId: ws?.id ?? null,
    worktreePath: ownershipKind === "local" ? (ws?.worktreePath ?? null) : null,
    parentRepoPath:
      ownershipKind === "local" ? (ws?.parentRepoPath ?? null) : null,
    executionWorkspaceId:
      ws?.executionWorkspaceId ?? assignment.executionWorkspaceId ?? null,
    workspaceGeneration: ws?.workspaceGeneration ?? null,
    branch: ws?.branch ?? null,
    ...(headRef && { headRef }),
    headSha,
    statusDigest,
    ...(limitAxis && { limitAxis }),
    acpSessionId: activeSession.acpSessionId,
    executionHostId: assignment.executionHostId,
  };

  log.debug(
    {
      runId,
      ownershipKind,
      workspaceId: snapshot.workspaceId,
      headSha: snapshot.headSha,
      hasStatusDigest: snapshot.statusDigest !== null,
    },
    "parked-writable-worktree-snapshot-captured",
  );

  return snapshot;
}

/** Permissions, budget and guardrail decisions require complete resume evidence. */
export async function captureParkedWritableWorktreeSnapshot(
  db: Db,
  runId: string,
): Promise<ParkedWritableWorktreeSnapshot | null> {
  const snapshot = await captureAssignedQuestionCheckpoint(db, runId);

  if (snapshot?.limitAxis) unavailableCheckpoint(runId, "writable_resume_snapshot_limit");

  return snapshot;
}

/** Capture after quiescence, before taking the idle transition lock. Several
 * permission requests can belong to the same interrupted ACP prompt. */
export async function prepareAgentPermissionCheckpoint(
  db: Db,
  runId: string,
): Promise<Readonly<{
  assignmentId: string;
  commandId: string;
  snapshot: ParkedWritableWorktreeSnapshot;
}> | null> {
  const [owner] = await db
    .select({
      assignmentId: runs.executionAssignmentId,
      commandId: sql<string>`${hitlRequests.schema}->'agentPrompt'->>'commandId'`,
    })
    .from(runs)
    .innerJoin(hitlRequests, eq(hitlRequests.runId, runs.id))
    .where(and(
      eq(runs.id, runId),
      eq(runs.status, "NeedsInput"),
      eq(runs.runKind, "agent"),
      eq(runs.executionRole, "primary"),
      eq(runs.agentWorkspace, "worktree"),
      eq(hitlRequests.kind, "permission"),
      isNull(hitlRequests.respondedAt),
      isNull(hitlRequests.supersededAt),
      sql`${hitlRequests.schema}->'agentPrompt'->>'assignmentId' = ${runs.executionAssignmentId}`,
    ))
    .limit(1);

  if (!owner?.assignmentId) return null;
  const snapshot = await captureParkedWritableWorktreeSnapshot(db, runId);

  if (!snapshot || !owner.commandId)
    throw new MaisterError(
      "PRECONDITION", "Cannot park a writable agent permission without its checkout evidence",
      { details: { reason: "resumed_worktree_missing" } },
    );

  return { assignmentId: owner.assignmentId, commandId: owner.commandId, snapshot };
}
