import "server-only";

import type { ArtifactInstance, Workspace } from "@/lib/db/schema";
import type { Db as ExecutionHostDb } from "@/lib/execution-host/db";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { countOperatorCommits } from "./claim-head";
import {
  DIFF_TRUNCATED_MARKER,
  diffRange,
  logRange,
  resolveBaseRef,
  resolveRefSha,
  statusPorcelain,
} from "@/lib/worktree";

import { executionCommands, workspaces } from "@/lib/db/schema";
import { workbenchClaimHoldsTree } from "./lifecycle-claim";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { readAddressedWorkspaceStatus } from "@/lib/execution-host/workspace-preparation";
import {
  readAddressedWorkspaceCommitSet,
  readAddressedWorkspacePatch,
} from "@/lib/execution-host/workspace-review";
import * as schemaModule from "@/lib/db/schema";

// FIXME(any): dual drizzle-orm peer-dep variants.
const { projects } = schemaModule as unknown as Record<string, any>;

// FIXME(any): dual drizzle-orm peer-dep variants.
type Db = any;
const log = pino({
  name: "takeover-return",
  level: process.env.LOG_LEVEL ?? "info",
});

// M11b (ADR-030): the return route resolves the merge-base against the
// project's default branch. `loadRun` returns only the project slug, so the
// `main_branch` is read here. Server-state only — never a body field.
export async function loadProjectMainBranch(
  projectId: string,
  db?: Db,
): Promise<string> {
  const d = db ?? getDb();
  const rows: Array<{ mainBranch: string }> = await d
    .select({ mainBranch: projects.mainBranch })
    .from(projects)
    .where(eq(projects.id, projectId));

  const mainBranch = rows[0]?.mainBranch;

  if (!mainBranch) {
    throw new MaisterError(
      "PRECONDITION",
      `project ${projectId} not found or has no main branch`,
    );
  }

  return mainBranch;
}

/** Serialize the handoff with checkout replacement, recovery and disposal.
 * A returned claim must still own the exact preparation recorded at claim. */
export async function lockHandoffWorkspace(
  tx: ExecutionHostDb,
  observed: Workspace,
  preparationId: string | null,
  actorId: string,
): Promise<void> {
  if (
    !observed.projectId ||
    !(await lockProjectWriteGrant(tx, observed.projectId, actorId, [
      "answerHitl",
      "readRepoFiles",
    ]))
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "The project handoff is no longer authorized",
      {
        details: { reason: "handoff_authority_revoked" },
      },
    );
  const [current] = await tx
    .select()
    .from(workspaces)
    .where(
      and(
        eq(workspaces.id, observed.id),
        eq(workspaces.projectId, observed.projectId),
        eq(workspaces.runId, observed.runId),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
        isNull(workspaces.archivedAt),
        isNull(workspaces.rootWorkspaceId),
      ),
    )
    .for("update");
  if (
    !current ||
    !preparationId ||
    !current.executionHostId ||
    !current.executionWorkspaceId ||
    !current.workspaceGeneration ||
    !current.workspaceMaterializationGeneration ||
    workbenchClaimHoldsTree(current) ||
    current.preparationAssignmentId !== preparationId ||
    current.preparationAssignmentId !== observed.preparationAssignmentId ||
    current.executionHostId !== observed.executionHostId ||
    current.executionWorkspaceId !== observed.executionWorkspaceId ||
    current.workspaceGeneration !== observed.workspaceGeneration ||
    current.workspaceMaterializationGeneration !==
      observed.workspaceMaterializationGeneration ||
    current.retainedFence !== observed.retainedFence ||
    current.baseCommit !== observed.baseCommit
  )
    throw new MaisterError(
      "CONFLICT",
      "The claimed workspace generation changed or is busy",
      {
        details: { reason: "workspace_busy" },
      },
    );
  const [prepared] = await tx
    .select({ id: executionCommands.id })
    .from(executionCommands)
    .where(
      and(
        eq(executionCommands.kind, "workspace.prepare"),
        eq(executionCommands.state, "succeeded"),
        eq(executionCommands.runId, current.runId),
        eq(executionCommands.executionHostId, current.executionHostId),
        eq(executionCommands.executionAssignmentId, preparationId),
        eq(executionCommands.targetSessionId, current.id),
        sql`${executionCommands.result}->'workspace' @> ${JSON.stringify({
          mode: "ownWorktree",
          generation: current.workspaceGeneration,
          handle: current.executionWorkspaceId,
        })}::jsonb`,
      ),
    );
  if (!prepared)
    throw new MaisterError(
      "CONFLICT",
      "Missing receipt for the claimed checkout",
    );
}

export type TakeoverArtifactEvidence = Pick<ArtifactInstance, "locator"> &
  Partial<Pick<ArtifactInstance, "hash" | "sizeBytes">>;
export type TakeoverReturnEvidence = Readonly<{
  baseRef: string;
  headRef: string;
  returnedCommits: string;
  returnedDiff: string;
  operatorCommitCount: number;
  commitArtifact: TakeoverArtifactEvidence;
  diffArtifact: TakeoverArtifactEvidence;
}>;

export async function readLocalTakeoverReturn(
  input: Readonly<{
    db: Db;
    projectId: string;
    runId: string;
    nodeId: string;
    branch: string;
    worktreePath: string;
    claimHeadSha: string | null;
  }>,
): Promise<TakeoverReturnEvidence> {
  const { db, projectId, runId, nodeId, branch, worktreePath, claimHeadSha } =
    input;
  const porcelain = await statusPorcelain({ worktreePath });

  if (porcelain.trim().length > 0) {
    throw new MaisterError(
      "CONFLICT",
      `run ${runId} worktree has uncommitted changes — commit or discard before returning`,
      { details: { reason: "dirty_worktree" } },
    );
  }

  const mainBranch = await loadProjectMainBranch(projectId, db);
  const baseRef = await resolveBaseRef({ worktreePath, branch, mainBranch });
  const returnedCommits = await logRange({ worktreePath, baseRef, branch });
  const returnedRange = await diffRange({ worktreePath, baseRef, branch });
  // An oversized returned diff keeps its in-band marker so the stored evidence
  // text still flags the cut (this surface has no structured channel).
  const returnedDiff = returnedRange.truncated
    ? returnedRange.text + DIFF_TRUNCATED_MARKER
    : returnedRange.text;

  // F3: store the immutable head SHA in the git artifact locators so their
  // payloads render the returned range, not the live branch tip. Branch-name
  // fallback for parity with the runner (git is available here in practice).
  let headRef = branch;

  try {
    headRef = await resolveRefSha(worktreePath, branch);
  } catch (err) {
    // keep the branch name when git cannot resolve the SHA
    log.warn(
      { runId, nodeId, branch, err: (err as Error).message },
      "resolveRefSha failed — storing mutable branch headRef",
    );
  }

  // The merge-base range stays the REVIEW evidence (the whole branch); whether
  // the reviewer actually committed anything is answered from the claim-time
  // HEAD, because a run's branch already carries every commit its flow made.
  const branchCommitCount = returnedCommits
    .split("\n")
    .filter((l) => l.length > 0).length;
  const operatorCommitCount = await countOperatorCommits({
    worktreePath,
    branch,
    claimHeadSha,
    runId,
  });
  const commitCountPre = operatorCommitCount ?? branchCommitCount;

  return {
    baseRef,
    headRef,
    returnedCommits,
    returnedDiff,
    operatorCommitCount: commitCountPre,
    commitArtifact: { locator: { kind: "git-log", baseRef, headRef } },
    diffArtifact: {
      locator: { kind: "git-range", baseCommit: baseRef, headRef },
    },
  };
}

/** Read the selected checkout's exact committed return before the manager claim transaction. */
export async function readAddressedTakeoverReturn(
  input: Readonly<{
    db: ExecutionHostDb;
    workspace: Workspace;
    claimHeadSha: string | null;
    signal: AbortSignal;
  }>,
): Promise<TakeoverReturnEvidence> {
  const { db, workspace, claimHeadSha } = input;
  const status = await readAddressedWorkspaceStatus(db, workspace);
  if (status.workingTree !== "clean")
    throw new MaisterError(
      "CONFLICT",
      "Commit or discard changes on the selected workspace before returning takeover",
    );
  const { observedCommit: head } = status.workspace;
  const base = workspace.baseCommit;
  if (!claimHeadSha || !head || !base)
    throw new MaisterError(
      "PRECONDITION",
      "The workspace's claim, base or returned commit cannot be verified",
    );
  const [commits, diff, operator] = await Promise.all([
    readAddressedWorkspaceCommitSet({ ...input, base, head }),
    readAddressedWorkspacePatch({ ...input, range: { base, head } }),
    claimHeadSha === base || claimHeadSha === head
      ? null
      : readAddressedWorkspaceCommitSet({ ...input, base: claimHeadSha, head }),
  ]);
  const current = await readAddressedWorkspaceStatus(db, workspace);
  if (
    current.workingTree !== "clean" ||
    current.workspace.observedCommit !== head
  )
    throw new MaisterError(
      "CONFLICT",
      "The selected workspace changed while takeover return was being verified",
    );

  return {
    baseRef: base,
    headRef: head,
    returnedCommits: commits.text,
    returnedDiff: diff.patch,
    operatorCommitCount:
      head === claimHeadSha
        ? 0
        : (operator ?? commits).text
            .split("\n")
            .filter((line) => line.length > 0).length,
    commitArtifact: {
      locator: {
        kind: "execution-object",
        objectId: commits.reference.objectId,
      },
      hash: commits.reference.sha256,
      sizeBytes: commits.sizeBytes,
    },
    diffArtifact: {
      locator: { kind: "execution-object", objectId: diff.reference.objectId },
      hash: diff.reference.sha256,
      sizeBytes: diff.sizeBytes,
    },
  };
}
