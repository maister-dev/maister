import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb, SpaceRow } from "./access";
import type {
  SpaceDiscussionChangeKind,
  SpaceDiscussionEventType,
  SpaceRole,
} from "./types";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";

import {
  assertActiveSpaceActorInTx,
  hasProjectActionInTx,
  isProjectVisibleToActorInTx,
  lockSpaceUsersShareInOrder,
} from "./access";
import { spaceUuidSchema } from "./schemas";

import { hasActiveGlobalRole } from "@/lib/authz";
import {
  projectMembers,
  projects,
  spaceDiscussionEvents,
  spaceDiscussions,
  spaceMembers,
  spaceProjects,
  spaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

export type DiscussionRow = typeof spaceDiscussions.$inferSelect;

export function discussionNotFound(): MaisterError {
  return new MaisterError("PRECONDITION", "Discussion not found", {
    details: { reason: "not_found" },
  });
}

export async function lockDiscussionProjectsInOrder(
  tx: SpaceDb,
  projectIds: readonly string[],
): Promise<string[]> {
  const sorted = [...new Set(projectIds.filter((id) => id.length > 0))].sort();

  if (sorted.length === 0) return [];

  const rows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, sorted), isNull(projects.archivedAt)))
    .orderBy(asc(projects.id))
    .for("share");

  return rows.map((row) => row.id);
}

export async function listReadableActiveSpaceProjectIdsInTx(
  tx: SpaceDb,
  spaceId: string,
  viewer: Pick<SessionUser, "id" | "role">,
  lock: "share" | false,
): Promise<string[]> {
  const enrolled = await tx
    .select({ projectId: spaceProjects.projectId })
    .from(spaceProjects)
    .where(
      and(
        eq(spaceProjects.spaceId, spaceId),
        eq(spaceProjects.status, "active"),
      ),
    )
    .orderBy(asc(spaceProjects.projectId));

  const candidateIds = enrolled.map((row) => row.projectId);

  if (candidateIds.length === 0) return [];

  const activeProjectIds = lock
    ? await lockDiscussionProjectsInOrder(tx, candidateIds)
    : (
        await tx
          .select({ id: projects.id })
          .from(projects)
          .where(
            and(
              inArray(projects.id, candidateIds),
              isNull(projects.archivedAt),
            ),
          )
          .orderBy(asc(projects.id))
      ).map((row) => row.id);

  if (activeProjectIds.length === 0) return [];
  if (viewer.role === "admin") return activeProjectIds;

  const memberships = await tx
    .select({ projectId: projectMembers.projectId })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.userId, viewer.id),
        inArray(projectMembers.projectId, activeProjectIds),
      ),
    )
    .orderBy(asc(projectMembers.projectId));

  const memberSet = new Set(memberships.map((row) => row.projectId));

  return activeProjectIds.filter((id) => memberSet.has(id));
}

export async function authorizeDiscussionAccessInTx(
  tx: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  opts: {
    forUpdate?: boolean;
    requireWrite?: boolean;
    requireBind?: boolean;
    projectLock?: "deferred";
  } = {},
): Promise<{
  discussion: DiscussionRow;
  space: SpaceRow | null;
  spaceRole: SpaceRole | null;
  canSend: boolean;
  canBind: boolean;
  authorizedProjectIds: string[];
}> {
  if (!spaceUuidSchema.safeParse(discussionId).success) {
    throw discussionNotFound();
  }

  let space: SpaceRow | null = null;
  let discussion: DiscussionRow | undefined;

  if (opts.forUpdate) {
    const [probe] = await tx
      .select({
        id: spaceDiscussions.id,
        spaceId: spaceDiscussions.spaceId,
      })
      .from(spaceDiscussions)
      .where(eq(spaceDiscussions.id, discussionId));

    if (!probe) {
      throw discussionNotFound();
    }

    // Global lock order: users FOR SHARE -> spaces FOR UPDATE -> space_discussions FOR UPDATE -> projects FOR SHARE.
    const lockedUsers = await lockSpaceUsersShareInOrder(tx, [viewer.id]);
    const liveViewer = lockedUsers.get(viewer.id);

    if (
      !liveViewer ||
      liveViewer.accountStatus !== "active" ||
      liveViewer.mustChangePassword
    ) {
      await assertActiveSpaceActorInTx(tx, viewer.id);
    }

    if (probe.spaceId) {
      const [lockedSpace] = await tx
        .select()
        .from(spaces)
        .where(eq(spaces.id, probe.spaceId))
        .for("update");

      space = lockedSpace ?? null;
    }

    const [lockedDiscussion] = await tx
      .select()
      .from(spaceDiscussions)
      .where(eq(spaceDiscussions.id, discussionId))
      .for("update");

    discussion = lockedDiscussion;

    if (!discussion) {
      throw discussionNotFound();
    }

    if (discussion.spaceId !== probe.spaceId) {
      throw new MaisterError(
        "CONFLICT",
        "Discussion scope changed concurrently",
        { details: { reason: "scope_generation_mismatch" } },
      );
    }
  } else {
    const [row] = await tx
      .select()
      .from(spaceDiscussions)
      .where(eq(spaceDiscussions.id, discussionId));

    discussion = row;

    if (!discussion) {
      throw discussionNotFound();
    }

    if (discussion.spaceId) {
      const [spaceRow] = await tx
        .select()
        .from(spaces)
        .where(eq(spaces.id, discussion.spaceId));

      space = spaceRow ?? null;
    }
  }

  let spaceRole: SpaceRole | null = null;
  let canSend = false;
  let canBind = false;
  let authorizedProjectIds: string[] = [];

  if (discussion.scopeKind === "unbound") {
    // Global admin does NOT implicitly see another user's unbound discussion.
    if (discussion.ownerUserId !== viewer.id) {
      throw discussionNotFound();
    }

    const isActiveMember = hasActiveGlobalRole(viewer, "member");

    canSend = discussion.status === "open" && isActiveMember;
    canBind = discussion.status === "open" && isActiveMember;
  } else if (discussion.scopeKind === "project") {
    if (!discussion.projectId) {
      throw discussionNotFound();
    }

    if (opts.forUpdate) {
      const lockedProjects = await lockDiscussionProjectsInOrder(tx, [
        discussion.projectId,
      ]);

      if (lockedProjects.length === 0) {
        throw discussionNotFound();
      }
    }

    const visible = await isProjectVisibleToActorInTx(
      tx,
      discussion.projectId,
      viewer,
    );

    if (!visible) {
      throw discussionNotFound();
    }

    const canWrite = await hasProjectActionInTx(
      tx,
      discussion.projectId,
      viewer,
      ["createTask"],
    );

    canSend =
      discussion.status === "open" &&
      canWrite &&
      viewer.accountStatus === "active" &&
      !viewer.mustChangePassword;
    canBind = false;
    authorizedProjectIds = [discussion.projectId];
  } else {
    // scopeKind === "space"
    if (!discussion.spaceId || !space) {
      throw discussionNotFound();
    }

    const [member] = await tx
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, discussion.spaceId),
          eq(spaceMembers.userId, viewer.id),
        ),
      );

    // Global admin without explicit space_members row gets existence-safe 404.
    if (!member) {
      throw discussionNotFound();
    }

    spaceRole = member.role;
    const isSpaceActive = space.status === "active" && space.retiredAt === null;

    canSend =
      discussion.status === "open" &&
      isSpaceActive &&
      (member.role === "owner" || member.role === "contributor");
    canBind = false;
    authorizedProjectIds = await listReadableActiveSpaceProjectIdsInTx(
      tx,
      space.id,
      viewer,
      opts.forUpdate && opts.projectLock !== "deferred" ? "share" : false,
    );
  }

  if (opts.requireBind) {
    if (discussion.scopeKind !== "unbound") {
      throw new MaisterError("CONFLICT", "Discussion is already bound", {
        details: { reason: "scope_generation_mismatch" },
      });
    }

    if (!canBind) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Insufficient authority to bind this discussion",
      );
    }
  }

  if (opts.requireWrite) {
    if (space && (space.status === "retired" || space.retiredAt !== null)) {
      throw new MaisterError("CONFLICT", "Space is retired", {
        details: { reason: "space_retired" },
      });
    }

    if (discussion.status !== "open") {
      throw new MaisterError("CONFLICT", "Discussion is closed", {
        details: { reason: "stale_scope" },
      });
    }

    if (!canSend) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Insufficient permission to send messages in this discussion",
      );
    }
  }

  return {
    discussion,
    space,
    spaceRole,
    canSend,
    canBind,
    authorizedProjectIds,
  };
}

export async function emitSpaceDiscussionEventInTx(
  tx: SpaceDb,
  discussion: {
    id: string;
    scopeGeneration: number;
    contextEpoch: number;
    lastEventSeq: bigint;
  },
  event: {
    eventType: SpaceDiscussionEventType;
    changeKind?: SpaceDiscussionChangeKind | null;
    entityId?: string | null;
  },
): Promise<bigint> {
  const now = new Date();
  const [updated] = await tx
    .update(spaceDiscussions)
    .set({
      lastEventSeq: sql`${spaceDiscussions.lastEventSeq} + 1`,
      updatedAt: now,
    })
    .where(eq(spaceDiscussions.id, discussion.id))
    .returning({ lastEventSeq: spaceDiscussions.lastEventSeq });

  const nextSeq = updated ? updated.lastEventSeq : discussion.lastEventSeq + 1n;

  await tx.insert(spaceDiscussionEvents).values({
    discussionId: discussion.id,
    seq: nextSeq,
    eventType: event.eventType,
    changeKind: event.changeKind ?? null,
    entityId: event.entityId ?? null,
    scopeGeneration: discussion.scopeGeneration,
    contextEpoch: discussion.contextEpoch,
    occurredAt: now,
  });

  return nextSeq;
}
