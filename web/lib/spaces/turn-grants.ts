import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";

import { and, eq, gte, inArray, sql } from "drizzle-orm";

import { isProjectVisibleToActorInTx } from "./access";
import {
  SPACE_LIBRARIAN_DAILY_TURNS_PER_USER,
  SPACE_LIBRARIAN_MAX_CONCURRENT_TURNS_PER_USER,
} from "./types";

import {
  spaceDiscussions,
  spaceDiscussionTurns,
  spaceMembers,
  spaceProjects,
  spaces,
  users,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const DAILY_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function checkTurnCapsInTx(
  tx: SpaceDb,
  actorId: string,
  now: Date,
): Promise<void> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-turn-quota:${actorId}`}, 0))`,
  );
  const windowStart = new Date(now.getTime() - DAILY_WINDOW_MS);

  const [dailyRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(spaceDiscussionTurns)
    .where(
      and(
        eq(spaceDiscussionTurns.requestedByUserId, actorId),
        gte(spaceDiscussionTurns.createdAt, windowStart),
      ),
    );

  if ((dailyRow?.count ?? 0) >= SPACE_LIBRARIAN_DAILY_TURNS_PER_USER) {
    throw new MaisterError(
      "BUDGET_EXCEEDED",
      "Daily Space Librarian turn budget exceeded",
      { details: { reason: "space_librarian_daily_cap" } },
    );
  }

  const [concurrentRow] = await tx
    .select({ count: sql<number>`count(*)::int` })
    .from(spaceDiscussionTurns)
    .where(
      and(
        eq(spaceDiscussionTurns.requestedByUserId, actorId),
        inArray(spaceDiscussionTurns.status, ["queued", "running"]),
      ),
    );

  if (
    (concurrentRow?.count ?? 0) >= SPACE_LIBRARIAN_MAX_CONCURRENT_TURNS_PER_USER
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Maximum concurrent Space Librarian turns reached for this user",
      { details: { reason: "turn_in_progress" } },
    );
  }
}

export function sourceAccessRevokedError(
  message = "Source access revoked",
): MaisterError {
  return new MaisterError("CONFLICT", message, {
    details: { reason: "source_access_revoked" },
  });
}

/**
 * Re-verifies actor account status, discussion access (Space membership /
 * project visibility / unbound ownership), active enrollment of selected
 * projects in Space scope, and current read grants on every selected project.
 */
export async function verifyActorTurnGrants(
  db: SpaceDb,
  input: {
    discussionId: string;
    actorUserId: string;
    selectedProjectIds: readonly string[];
    expectedScopeGeneration?: number;
  },
): Promise<{
  actor: Pick<SessionUser, "id" | "role">;
  discussion: typeof spaceDiscussions.$inferSelect;
  selectedProjectIds: string[];
}> {
  const [userRow] = await db
    .select({
      id: users.id,
      role: users.role,
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
    })
    .from(users)
    .where(eq(users.id, input.actorUserId))
    .limit(1);

  if (
    !userRow ||
    userRow.accountStatus !== "active" ||
    userRow.mustChangePassword
  ) {
    throw sourceAccessRevokedError("Actor account is no longer active");
  }

  const actor: Pick<SessionUser, "id" | "role"> = {
    id: userRow.id,
    role: userRow.role,
  };

  const [discussion] = await db
    .select()
    .from(spaceDiscussions)
    .where(eq(spaceDiscussions.id, input.discussionId))
    .limit(1);

  if (!discussion || discussion.status !== "open") {
    throw sourceAccessRevokedError("Discussion is no longer open");
  }

  if (
    input.expectedScopeGeneration !== undefined &&
    discussion.scopeGeneration !== input.expectedScopeGeneration
  ) {
    throw new MaisterError("CONFLICT", "Discussion scope changed mid-turn", {
      details: { reason: "stale_scope" },
    });
  }

  const selectedProjectIds = [...new Set(input.selectedProjectIds)].sort();

  if (discussion.scopeKind === "unbound") {
    if (discussion.ownerUserId !== actor.id) {
      throw sourceAccessRevokedError("Discussion owner access revoked");
    }
  } else if (discussion.scopeKind === "project") {
    if (!discussion.projectId) {
      throw sourceAccessRevokedError("Project discussion lost its project");
    }

    if (
      selectedProjectIds.some((projectId) => projectId !== discussion.projectId)
    ) {
      throw sourceAccessRevokedError(
        "Selected project outside project discussion scope",
      );
    }

    const visible = await isProjectVisibleToActorInTx(
      db,
      discussion.projectId,
      actor,
    );

    if (!visible) {
      throw sourceAccessRevokedError("Project read access revoked");
    }
  } else if (discussion.scopeKind === "space") {
    if (!discussion.spaceId) {
      throw sourceAccessRevokedError("Space discussion lost its Space");
    }

    const [spaceRow] = await db
      .select({
        id: spaces.id,
        status: spaces.status,
        retiredAt: spaces.retiredAt,
      })
      .from(spaces)
      .where(eq(spaces.id, discussion.spaceId))
      .limit(1);

    if (!spaceRow || spaceRow.status !== "active" || spaceRow.retiredAt) {
      throw sourceAccessRevokedError("Space is retired or unavailable");
    }

    const [member] = await db
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, discussion.spaceId),
          eq(spaceMembers.userId, actor.id),
        ),
      )
      .limit(1);

    // SPC-01: global admin gets zero implicit Space membership.
    if (!member) {
      throw sourceAccessRevokedError("Space membership revoked");
    }

    if (selectedProjectIds.length > 0) {
      const enrolled = await db
        .select({ projectId: spaceProjects.projectId })
        .from(spaceProjects)
        .where(
          and(
            eq(spaceProjects.spaceId, discussion.spaceId),
            eq(spaceProjects.status, "active"),
            inArray(spaceProjects.projectId, selectedProjectIds),
          ),
        );
      const enrolledSet = new Set(enrolled.map((row) => row.projectId));

      for (const projectId of selectedProjectIds) {
        if (!enrolledSet.has(projectId)) {
          throw sourceAccessRevokedError(
            "Selected project is no longer enrolled in this Space",
          );
        }
      }
    }
  }

  // Re-verify live project read access on every selected project.
  for (const projectId of selectedProjectIds) {
    const visible = await isProjectVisibleToActorInTx(db, projectId, actor);

    if (!visible) {
      throw sourceAccessRevokedError(
        `Project read access revoked for ${projectId}`,
      );
    }
  }

  return { actor, discussion, selectedProjectIds };
}
