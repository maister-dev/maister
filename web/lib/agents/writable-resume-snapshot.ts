import "server-only";

import type { WorkspaceRestartState } from "../../../runtime/workspace-prepare";
import type { Db } from "@/lib/execution-host/db";
import type { RetainedWorkspaceRead } from "@/lib/execution-host/workspace-read-authority";

import { createHash } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { GIT_OBJECT_ID } from "../../../runtime/wait-head";

import {
  digestWritableEntries,
  WRITABLE_RESUME_DEFAULT_MAX_DURATION_MS,
  writableCheckpointPaths,
  type LocalWorktreeDigestLimits,
} from "../../../runtime/writable-checkpoint";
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

const limitAxisSchema = z.enum([
  "file_bytes", "total_bytes", "entries", "representation", "git_listing_bytes", "host_summary_bytes",
]);
type SnapshotLimitAxis = z.infer<typeof limitAxisSchema>;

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
      return limitAxisSchema.safeParse(cause.details?.limitAxis).data;
    case "unsupported_checkout":
    case "writable_resume_invalid_path":
    case "writable_resume_special_file":
      return "representation";
  }
}

// The original v1 writer records nullable fields explicitly, including on
// non-worktree pauses. Never turn a corrupt identity or unknown limit into
// an omitted comparison. Writable admission requires the owner's full tuple.
const nonempty = z.string().min(1);
const parkedSnapshotSchema = z.object({
  version: z.literal(PARKED_WRITABLE_SNAPSHOT_VERSION),
  capturedAt: z.iso.datetime({ offset: true }),
  ownershipKind: z.enum(["local", "host_owned"]),
  workspaceId: nonempty.nullable(),
  worktreePath: nonempty.nullable(),
  parentRepoPath: nonempty.nullable(),
  executionWorkspaceId: nonempty.nullable(),
  workspaceGeneration: z.int().positive().nullable(),
  branch: nonempty.nullable(),
  headRef: nonempty.optional(),
  headSha: z.string().regex(GIT_OBJECT_ID).nullable(),
  statusDigest: z.string().regex(/^[a-f0-9]{64}$/u).nullable(),
  /** Quiescent checkout retained for human disposition only. Never a resume witness. */
  limitAxis: limitAxisSchema.optional(),
  acpSessionId: nonempty,
  executionHostId: nonempty,
});

export type ParkedWritableWorktreeSnapshot = Readonly<z.infer<typeof parkedSnapshotSchema>>;

export {
  WRITABLE_RESUME_DEFAULT_MAX_DURATION_MS,
  WRITABLE_RESUME_DEFAULT_MAX_ENTRIES,
  WRITABLE_RESUME_DEFAULT_MAX_FILE_BYTES,
  WRITABLE_RESUME_DEFAULT_MAX_TOTAL_BYTES,
  type LocalWorktreeDigestLimits,
} from "../../../runtime/writable-checkpoint";

const GIT_PROBE_OPTIONS = {
  timeout: 30_000,
  maxBuffer: 16 * 1024 * 1024,
  env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
} as const;

/**
 * Compute exact HEAD commit and a deterministic SHA-256 digest over git index
 * state (`ls-files -s -z`), git porcelain status (`status --porcelain=v1 -z
 * --untracked-files=all`), and the exact bounded working-tree bytes (including
 * nested Git repositories) of every dirty path and every indexed gitlink.
 */
export async function computeLocalWorktreeStateDigest(
  cwd: string,
  limits?: LocalWorktreeDigestLimits,
): Promise<{
  headSha: string;
  statusDigest: string;
}> {
  const startedAt = performance.now();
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
  const gitDirsRes = await executeRepositoryGit(
    rootReal,
    [
      "-c",
      "core.fsmonitor=false",
      "rev-parse",
      "--git-dir",
      "--git-common-dir",
    ],
    GIT_PROBE_OPTIONS,
  );
  const [rawGitDir, rawCommonGitDir] = gitDirsRes.stdout
    .trim()
    .split(/\r?\n/u);

  if (!rawGitDir || !rawCommonGitDir) {
    throw new MaisterError(
      "PRECONDITION",
      "Writable checkpoint cannot resolve repository Git directories",
      { details: { reason: "unsupported_checkout" } },
    );
  }
  const gitDirReal = await realpath(path.resolve(rootReal, rawGitDir));
  const commonGitDirReal = await realpath(
    path.resolve(rootReal, rawCommonGitDir),
  );
  const allowedNestedGitRoots = Array.from(
    new Set([
      rootReal,
      path.join(commonGitDirReal, "modules"),
      path.join(gitDirReal, "modules"),
    ]),
  );
  const allowedCommonGitDirs = Array.from(
    new Set([rootReal, commonGitDirReal]),
  );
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

  const statusDigest = await digestWritableEntries({
    rootReal,
    paths: writableCheckpointPaths(statusRes.stdout, indexRes.stdout),
    prefix: ["head\0", headSha, "\0status\0", statusRes.stdout, "\0index\0", indexRes.stdout],
    startedAt,
    limits,
    allowedNestedGitRoots,
    allowedCommonGitDirs,
    readNestedGit: async (root, args) =>
      (await executeReviewedRepositoryGit(root, args, GIT_PROBE_OPTIONS)).stdout,
  });

  return { headSha, statusDigest };
}

export function parseParkedWritableWorktreeSnapshot(
  schema: unknown,
): ParkedWritableWorktreeSnapshot | null {
  if (!schema || typeof schema !== "object" || !("parkedWorkspaceSnapshot" in schema)) return null;

  return parkedSnapshotSchema.safeParse(schema.parkedWorkspaceSnapshot).data ?? null;
}

export function hostWorktreeDigest({ head, headRef, tree, indexDigest, writableDigest }: WorkspaceRestartState): string {
  if (!headRef || !writableDigest)
    throw new MaisterError("PRECONDITION", "The host cannot verify the checkout branch and exact working bytes", {
      details: { reason: "unsupported_checkout" },
    });
  return createHash("sha256")
    .update(JSON.stringify({ head, tree, indexDigest, writableDigest }))
    .digest("hex");
}

function unavailableCheckpoint(runId: string, reason: string, cause?: unknown): never {
  log.warn({ runId, reason }, "writable checkpoint deferred until custody can be verified");
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The parked writable checkout could not be verified. Checkpoint activation will retry.",
    { cause, details: { reason: "resumed_worktree_missing" } },
  );
}

/** Probe on both capture and resume. A host can be downgraded while a Run is parked. */
export async function readHostWritableState(db: Db, ws: RetainedWorkspaceRead): Promise<WorkspaceRestartState> {
  // Older hosts reject unknown selectors. Keep fast discovery separate from
  // bounded writable-byte hashing so the caller never aborts mid-digest.
  const current = await readAddressedWorkspaceChangeSummary(
    db,
    ws,
    { fingerprint: "current" },
    AbortSignal.timeout(10_000),
  );

  if (!current.restart) unavailableCheckpoint(ws.runId, "host_checkpoint_incomplete");
  if (!current.restart.headRef || current.writableFingerprintVersion !== 1)
    throw new MaisterError("PRECONDITION", "The host lacks writable checkout fingerprint support", {
      details: { reason: "unsupported_checkout" },
    });
  const { restart } = await readAddressedWorkspaceChangeSummary(
    db,
    ws,
    { fingerprint: "writable" },
    AbortSignal.timeout(WRITABLE_RESUME_DEFAULT_MAX_DURATION_MS + 10_000),
  );

  if (!restart) unavailableCheckpoint(ws.runId, "host_checkpoint_incomplete");
  if (restart.head !== current.restart.head || restart.headRef !== current.restart.headRef ||
      restart.tree !== current.restart.tree || restart.indexDigest !== current.restart.indexDigest)
    unavailableCheckpoint(ws.runId, "host_checkpoint_changed");

  return restart;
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
        const restart = await readHostWritableState(db, ws);

        statusDigest = hostWorktreeDigest(restart);
        headSha = restart.head;
        headRef = restart.headRef;
      }
    } catch (cause) {
      if (isMaisterError(cause) && cause.details?.reason === "resumed_worktree_missing") throw cause;
      // A permanent bound cannot be repaired by repeating capture after the
      // owner edits the checkout. Preserve custody and forbid writable resume.
      limitAxis = permanentSnapshotLimit(cause);
      if (!limitAxis)
        unavailableCheckpoint(runId, ownershipKind === "local" ? "worktree_probe_failed" : "host_probe_failed", cause);
      log.warn({ runId, ownershipKind, limitAxis }, "[FIX] parked checkout retained without writable resume evidence");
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
