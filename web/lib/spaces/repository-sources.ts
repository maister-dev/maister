import "server-only";
import { requireLocalProjectPath } from "@/lib/project-source";

import type { SpaceDb } from "./access";
import type { RepoTreeEntry } from "@/lib/worktree";

import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import pino from "pino";

import {
  SPACE_REPOSITORY_FILE_MAX_BYTES,
  SPACE_REPOSITORY_TREE_CURSOR_LIMIT,
  SPACE_REPOSITORY_TREE_PAGE_SIZE,
} from "../../../runtime/space-repository-tools";

import { assertActiveSpaceActorInTx, spaceNotFound } from "./access";
import { sourceAccessRevokedError, verifyActorTurnGrants } from "./turn-grants";

import {
  projectTokens,
  projects,
  spaceDiscussionTurnSources,
  spaceDiscussionTurns,
  spaceDiscussions,
  spaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { tokenHasExactScope } from "@/lib/tokens/scopes";
import { listTree, readBlob, resolveRefSha } from "@/lib/worktree";

const log = pino({
  name: "spaces.repository",
  level: process.env.LOG_LEVEL ?? "info",
});
const MAX_TURN_REPO_READS = 64;
const REPOSITORY_RESTRICTIONS = [
  "project_repo_tree",
  "project_repo_file",
] as const;

export interface SpaceRepositoryReader {
  turnId: string;
  userId: string;
  tokenId: string;
}

interface RepositoryTarget {
  repoPath: string;
  mainBranch: string;
}

interface RepositorySelection {
  target: RepositoryTarget;
  commitSha: string;
}

async function lockRepositoryTarget(
  tx: SpaceDb,
  reader: SpaceRepositoryReader,
  projectId: string,
): Promise<RepositoryTarget> {
  await assertActiveSpaceActorInTx(tx, reader.userId);
  const [probe] = await tx
    .select({
      discussionId: spaceDiscussions.id,
      spaceId: spaceDiscussions.spaceId,
    })
    .from(spaceDiscussionTurns)
    .innerJoin(
      spaceDiscussions,
      eq(spaceDiscussions.id, spaceDiscussionTurns.discussionId),
    )
    .where(eq(spaceDiscussionTurns.id, reader.turnId));

  if (!probe) throw spaceNotFound();
  // Keep the same parent-before-turn order used by settlement and binding.
  if (probe.spaceId)
    await tx
      .select({ id: spaces.id })
      .from(spaces)
      .where(eq(spaces.id, probe.spaceId))
      .for("share");
  const [discussion] = await tx
    .select({
      spaceId: spaceDiscussions.spaceId,
      contextEpoch: spaceDiscussions.contextEpoch,
    })
    .from(spaceDiscussions)
    .where(eq(spaceDiscussions.id, probe.discussionId))
    .for("share");
  const [turn] = await tx
    .select()
    .from(spaceDiscussionTurns)
    .where(eq(spaceDiscussionTurns.id, reader.turnId))
    .for("update");

  if (
    !discussion ||
    discussion.spaceId !== probe.spaceId ||
    !turn ||
    turn.status !== "running" ||
    turn.stopOutcome !== null ||
    turn.startedAt === null ||
    turn.requestedByUserId !== reader.userId ||
    discussion.contextEpoch !== turn.contextEpoch
  )
    throw sourceAccessRevokedError(
      "Repository source turn is no longer current",
    );

  const [token] = await tx
    .select({ scopes: projectTokens.scopes })
    .from(projectTokens)
    .where(
      and(
        eq(projectTokens.id, reader.tokenId),
        eq(projectTokens.token_kind, "space_librarian"),
        eq(projectTokens.space_discussion_turn_id, reader.turnId),
        eq(projectTokens.owner_user_id, reader.userId),
        isNull(projectTokens.revoked_at),
        gt(projectTokens.expires_at, new Date()),
      ),
    )
    .for("share");

  if (!token || !tokenHasExactScope(token.scopes, "projects:read"))
    throw sourceAccessRevokedError(
      "Repository source credential is no longer current",
    );
  const { selectedProjectIds } = await verifyActorTurnGrants(tx, {
    discussionId: turn.discussionId,
    actorUserId: reader.userId,
    selectedProjectIds: turn.selectedProjectIds,
    expectedScopeGeneration: turn.scopeGeneration,
  });

  if (
    !selectedProjectIds.includes(projectId) ||
    !(await lockProjectWriteGrant(tx, projectId, reader.userId, [
      "readRepoFiles",
    ]))
  )
    throw spaceNotFound();

  const [target] = await tx
    .select({
      repoPath: projects.repoPath,
      mainBranch: projects.mainBranch,
    })
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!target) throw spaceNotFound();

  return { ...target, repoPath: requireLocalProjectPath(target.repoPath, "spaces/repository-sources") };
}

function repositorySources(tx: SpaceDb, turnId: string) {
  return tx
    .select({
      projectId: spaceDiscussionTurnSources.projectId,
      revision: spaceDiscussionTurnSources.sourceRevision,
      digest: spaceDiscussionTurnSources.sourceDigest,
    })
    .from(spaceDiscussionTurnSources)
    .where(
      and(
        eq(spaceDiscussionTurnSources.turnId, turnId),
        eq(spaceDiscussionTurnSources.sourceKind, "repo_file"),
        inArray(
          spaceDiscussionTurnSources.restrictionClass,
          REPOSITORY_RESTRICTIONS,
        ),
      ),
    );
}

async function resolveProjectRepository(
  db: SpaceDb,
  reader: SpaceRepositoryReader,
  projectId: string,
): Promise<RepositorySelection> {
  const { target, pinned } = await db.transaction(async (tx) => {
    const target = await lockRepositoryTarget(tx, reader, projectId);
    const sources = await repositorySources(tx, reader.turnId);

    return {
      target,
      pinned: sources.find((source) => source.projectId === projectId)
        ?.revision,
    };
  });

  if (pinned) return { target, commitSha: pinned };
  try {
    return {
      target,
      commitSha: await resolveRefSha(target.repoPath, target.mainBranch),
    };
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFLICT") {
      log.warn(
        { projectId, turnId: reader.turnId },
        "space repository revision unavailable",
      );
      throw spaceNotFound();
    }
    throw error;
  }
}

async function recordRepositoryRead(
  db: SpaceDb,
  reader: SpaceRepositoryReader,
  projectId: string,
  selection: RepositorySelection,
  source: {
    path: string;
    restrictionClass: (typeof REPOSITORY_RESTRICTIONS)[number];
    content: unknown;
  },
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await lockRepositoryTarget(tx, reader, projectId);
    const sources = await repositorySources(tx, reader.turnId);
    const pinned = sources.find(
      (entry) => entry.projectId === projectId,
    )?.revision;

    if (
      current.repoPath !== selection.target.repoPath ||
      current.mainBranch !== selection.target.mainBranch ||
      (pinned && pinned !== selection.commitSha)
    )
      throw new MaisterError(
        "CONFLICT",
        "Repository revision changed during the read",
        {
          details: { reason: "repo_revision_changed" },
        },
      );
    const sourceDigest = contentDigest({
      projectId,
      revision: selection.commitSha,
      ...source,
    });

    if (sources.some(({ digest }) => digest === sourceDigest)) return;
    if (sources.length >= MAX_TURN_REPO_READS)
      throw new MaisterError("CONFIG", "Space repository source limit reached");
    await tx.insert(spaceDiscussionTurnSources).values({
      turnId: reader.turnId,
      projectId,
      sourceKind: "repo_file",
      sourceId: source.path || ".",
      sourceRevision: selection.commitSha,
      sourceDigest,
      restrictionClass: source.restrictionClass,
      disclosed: true,
    });
    log.debug(
      { turnId: reader.turnId, projectId, revision: selection.commitSha },
      "space repository source recorded",
    );
  });
}

export async function listSpaceRepositoryTree(
  db: SpaceDb,
  reader: SpaceRepositoryReader,
  input: { projectId: string; path: string; cursor: number },
): Promise<{
  projectId: string;
  commitSha: string;
  path: string;
  entries: RepoTreeEntry[];
  nextCursor: number | null;
}> {
  const { projectId, path, cursor } = input;
  const selection = await resolveProjectRepository(db, reader, projectId);
  const { commitSha } = selection;
  const tree = await listTree({
    repo: selection.target.repoPath,
    ref: commitSha,
    dir: path,
  });

  if (!tree) throw spaceNotFound();
  if (tree.entries.length > SPACE_REPOSITORY_TREE_CURSOR_LIMIT)
    throw new MaisterError(
      "CONFIG",
      "Repository directory exceeds the entry limit",
    );
  if (cursor > tree.entries.length)
    throw new MaisterError(
      "CONFIG",
      "Repository directory cursor is out of range",
    );
  const end = cursor + SPACE_REPOSITORY_TREE_PAGE_SIZE;
  const entries = tree.entries.slice(cursor, end);
  const nextCursor = end < tree.entries.length ? end : null;

  await recordRepositoryRead(db, reader, projectId, selection, {
    path,
    restrictionClass: "project_repo_tree",
    content: { cursor, entries, nextCursor },
  });

  return { projectId, commitSha, path, entries, nextCursor };
}

export async function readSpaceRepositoryFile(
  db: SpaceDb,
  reader: SpaceRepositoryReader,
  input: { projectId: string; path: string },
): Promise<{
  projectId: string;
  commitSha: string;
  path: string;
  content: string;
}> {
  const { projectId, path } = input;
  const selection = await resolveProjectRepository(db, reader, projectId);
  const { commitSha } = selection;
  const blob = await readBlob({
    repo: selection.target.repoPath,
    ref: commitSha,
    path,
    maxBytes: SPACE_REPOSITORY_FILE_MAX_BYTES,
  });

  if (blob.kind === "not-found") throw spaceNotFound();
  if (
    blob.kind !== "text" ||
    Buffer.byteLength(blob.content) > SPACE_REPOSITORY_FILE_MAX_BYTES
  )
    throw new MaisterError(
      "CONFIG",
      "Repository source must be a bounded text file",
    );
  await recordRepositoryRead(db, reader, projectId, selection, {
    path,
    restrictionClass: "project_repo_file",
    content: blob.content,
  });

  return { projectId, commitSha, path, content: blob.content };
}
