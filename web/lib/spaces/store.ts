import "server-only";

import type { SessionUser } from "@/lib/authz";
import type {
  SpaceCreateBody,
  SpaceMemberInviteBody,
  SpaceMemberSetBody,
  SpacePatchBody,
  SpaceProjectEnrollBody,
  SpaceReferenceLinkBody,
} from "./schemas";
import type {
  SpaceDetail,
  SpaceListPage,
  SpaceMemberSummary,
  SpaceOkResult,
  SpaceProjectSummary,
  SpaceReferenceSummary,
  SpaceRole,
  SpaceStatus,
} from "./types";

import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertActiveSpaceActorInTx,
  assertSpaceWritable,
  countActiveSpaceOwners,
  evaluateSpaceReferenceAccess,
  isProjectVisibleToActorInTx,
  lockProjectWriteGrantAllowArchived,
  requireSpaceCreator,
  requireSpaceRecoveryAdmin,
  requireSpaceRole,
  spaceNotFound,
  type SpaceDb,
  type SpaceRow,
} from "./access";
import { recordWithdrawal } from "./initiative-holds";
import { decodeSpaceCursor, encodeSpaceCursor } from "./http";
import { spaceUuidSchema } from "./schemas";
import {
  SPACE_MAX_ACTIVE_PROJECTS,
  SPACE_MAX_MEMBERS_DTO,
  SPACE_MAX_REFERENCES_DTO,
} from "./types";

import { isUniqueViolation, redactQueryError } from "@/lib/db/pg-error";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

const log = pino({
  name: "spaces:store",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  projects,
  spaceDiscussions,
  spaceIdempotencyRecords,
  spaceMembers,
  spaceOrphanRecoveries,
  spaceProjects,
  spaceReferences,
  spaces,
  users,
} = schema;

class OwnerFreezeDetectedError extends Error {
  constructor(readonly spaceId: string) {
    super("Owner freeze detected");
  }
}

async function bumpSpaceDiscussionScope(
  tx: SpaceDb,
  spaceId: string,
): Promise<void> {
  await tx
    .update(spaceDiscussions)
    .set({ scopeGeneration: sql`${spaceDiscussions.scopeGeneration} + 1` })
    .where(eq(spaceDiscussions.spaceId, spaceId));
}

async function persistSpaceOwnerFreeze(
  db: SpaceDb,
  spaceId: string,
): Promise<void> {
  try {
    await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='5s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='3s'`);
      const [space] = await tx
        .select()
        .from(spaces)
        .where(eq(spaces.id, spaceId))
        .for("update");

      if (!space || space.ownerFrozenAt !== null) return;
      if ((await countActiveSpaceOwners(tx, spaceId)) === 0) {
        const now = new Date();

        await tx
          .update(spaces)
          .set({ ownerFrozenAt: now, updatedAt: now })
          .where(eq(spaces.id, spaceId));
      }
    });
  } catch (err) {
    log.warn({ spaceId, err: String(err) }, "failed persisting owner freeze");
  }
}

async function runSpaceTx<T>(
  db: SpaceDb,
  fn: (tx: SpaceDb) => Promise<T>,
): Promise<T> {
  try {
    return await db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL statement_timeout='10s'`);
      await tx.execute(sql`SET LOCAL lock_timeout='5s'`);

      return await fn(tx);
    });
  } catch (error) {
    if (error instanceof OwnerFreezeDetectedError) {
      await persistSpaceOwnerFreeze(db, error.spaceId);
      throw new MaisterError(
        "CONFLICT",
        "Space owner actions are frozen pending audited recovery",
        { details: { reason: "space_owner_frozen" } },
      );
    }

    throw redactQueryError(error);
  }
}

async function ensureActiveOwnerPresent(
  tx: SpaceDb,
  space: SpaceRow,
): Promise<void> {
  if (space.ownerFrozenAt !== null) {
    throw new MaisterError(
      "CONFLICT",
      "Space owner actions are frozen pending audited recovery",
      { details: { reason: "space_owner_frozen" } },
    );
  }

  if ((await countActiveSpaceOwners(tx, space.id)) === 0) {
    throw new OwnerFreezeDetectedError(space.id);
  }
}

function assertExpectedRevision(
  space: SpaceRow,
  expectedRevision: number,
): void {
  if (space.revision !== expectedRevision) {
    throw new MaisterError("CONFLICT", "Space revision conflict", {
      details: {
        reason: "stale_revision",
        currentRevision: space.revision,
      },
    });
  }
}

function memberDisplayName(name: string | null, userId: string): string {
  const trimmed = name?.trim();

  return (trimmed && trimmed.length > 0 ? trimmed : userId).slice(0, 120);
}

async function loadSpaceDetailsBatch(
  tx: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  spaceRows: readonly SpaceRow[],
  memberRolesBySpace?: ReadonlyMap<string, SpaceRole>,
): Promise<SpaceDetail[]> {
  if (spaceRows.length === 0) return [];

  const spaceIds = spaceRows.map((s) => s.id);

  const memberRows = await tx
    .select({
      spaceId: spaceMembers.spaceId,
      userId: spaceMembers.userId,
      role: spaceMembers.role,
      name: users.name,
      email: users.email,
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
    })
    .from(spaceMembers)
    .innerJoin(users, eq(users.id, spaceMembers.userId))
    .where(inArray(spaceMembers.spaceId, spaceIds))
    .orderBy(asc(spaceMembers.createdAt), asc(spaceMembers.userId));

  const projectRows = await tx
    .select({
      spaceId: spaceProjects.spaceId,
      projectId: spaceProjects.projectId,
      slug: projects.slug,
      name: projects.name,
      status: spaceProjects.status,
      roleLabel: spaceProjects.roleLabel,
      addedInGeneration: spaceProjects.addedInGeneration,
      memberProjectId: sql<string | null>`${schema.projectMembers.projectId}`,
    })
    .from(spaceProjects)
    .innerJoin(
      projects,
      and(
        eq(projects.id, spaceProjects.projectId),
        isNull(projects.archivedAt),
      ),
    )
    .leftJoin(
      schema.projectMembers,
      and(
        eq(schema.projectMembers.projectId, projects.id),
        eq(schema.projectMembers.userId, viewer.id),
      ),
    )
    .where(inArray(spaceProjects.spaceId, spaceIds))
    .orderBy(asc(spaceProjects.status), asc(spaceProjects.createdAt));

  const referenceRows = await tx
    .select()
    .from(spaceReferences)
    .where(inArray(spaceReferences.spaceId, spaceIds))
    .orderBy(desc(spaceReferences.createdAt), desc(spaceReferences.id));

  const membersBySpace = new Map<string, SpaceMemberSummary[]>();
  const activeOwnersBySpace = new Map<string, number>();
  const resolvedRoles = new Map<string, SpaceRole>(memberRolesBySpace);

  for (const row of memberRows) {
    const active = row.accountStatus === "active" && !row.mustChangePassword;

    if (row.role === "owner" && active) {
      activeOwnersBySpace.set(
        row.spaceId,
        (activeOwnersBySpace.get(row.spaceId) ?? 0) + 1,
      );
    }
    if (row.userId === viewer.id && !resolvedRoles.has(row.spaceId)) {
      resolvedRoles.set(row.spaceId, row.role);
    }

    const list = membersBySpace.get(row.spaceId) ?? [];

    if (list.length < SPACE_MAX_MEMBERS_DTO) {
      list.push({
        userId: row.userId,
        displayName: memberDisplayName(row.name, row.userId),
        role: row.role,
        active,
      });
      membersBySpace.set(row.spaceId, list);
    }
  }

  const projectsBySpace = new Map<string, SpaceProjectSummary[]>();

  for (const row of projectRows) {
    const canSeeProject =
      viewer.role === "admin" || row.memberProjectId !== null;

    if (!canSeeProject) continue;

    const list = projectsBySpace.get(row.spaceId) ?? [];

    if (list.length < SPACE_MAX_ACTIVE_PROJECTS) {
      list.push({
        projectId: row.projectId,
        slug: row.slug,
        name: row.name,
        status: row.status,
        roleLabel: row.roleLabel ?? null,
        addedInGeneration: row.addedInGeneration,
      });
      projectsBySpace.set(row.spaceId, list);
    }
  }

  const referencesBySpace = new Map<string, SpaceReferenceSummary[]>();

  for (const ref of referenceRows) {
    const list = referencesBySpace.get(ref.spaceId) ?? [];

    if (list.length >= SPACE_MAX_REFERENCES_DTO) continue;

    const available = await evaluateSpaceReferenceAccess(tx, viewer, {
      refKind: ref.refKind,
      projectId: ref.projectId,
      targetId: ref.targetId,
      targetRevision: ref.targetRevision,
    });

    list.push({
      referenceId: ref.id,
      refKind: ref.refKind,
      projectId: available ? ref.projectId : null,
      targetId: available ? ref.targetId : "restricted",
      targetRevision: available ? ref.targetRevision : null,
      available,
      createdAt: ref.createdAt.toISOString(),
    });
    referencesBySpace.set(ref.spaceId, list);
  }

  return spaceRows.map((space) => {
    const myRole = resolvedRoles.get(space.id);
    const activeOwners = activeOwnersBySpace.get(space.id) ?? 0;
    const ownerFrozen = space.ownerFrozenAt !== null || activeOwners === 0;
    const canEdit =
      myRole === "owner" && !ownerFrozen && space.status === "active";

    return {
      id: space.id,
      slug: space.slug,
      name: space.name,
      description: space.description,
      ambientCompanyKnowledgeEnabled: space.ambientCompanyKnowledgeEnabled,
      status: space.status,
      scopeGeneration: space.scopeGeneration,
      revision: space.revision,
      ownerFrozen,
      retiredAt: space.retiredAt ? space.retiredAt.toISOString() : null,
      projects: projectsBySpace.get(space.id) ?? [],
      members: membersBySpace.get(space.id) ?? [],
      references: referencesBySpace.get(space.id) ?? [],
      canEdit,
      canManageMembers: canEdit,
    };
  });
}

async function loadSpaceDetailInTx(
  tx: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  space: SpaceRow,
  memberRole?: SpaceRole,
): Promise<SpaceDetail> {
  const roleMap = memberRole ? new Map([[space.id, memberRole]]) : undefined;
  const [detail] = await loadSpaceDetailsBatch(tx, viewer, [space], roleMap);

  return detail;
}

export async function createSpace(
  db: SpaceDb,
  actor: SessionUser,
  idempotencyKey: string,
  input: SpaceCreateBody,
): Promise<SpaceDetail> {
  requireSpaceCreator(actor);

  const normalizedName = input.name.trim();
  const normalizedDescription = input.description ?? "";
  const sortedProjectIds = [...new Set(input.projectIds ?? [])].sort();

  if (sortedProjectIds.length > SPACE_MAX_ACTIVE_PROJECTS) {
    throw new MaisterError(
      "CONFIG",
      `A Space supports at most ${SPACE_MAX_ACTIVE_PROJECTS} projects`,
    );
  }

  const requestDigest = contentDigest({
    slug: input.slug,
    name: normalizedName,
    description: normalizedDescription,
    projectIds: sortedProjectIds,
  });

  return runSpaceTx(db, async (tx) => {
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${`space-create:${actor.id}:${idempotencyKey}`}, 0))`,
    );

    const [existingIdem] = await tx
      .select()
      .from(spaceIdempotencyRecords)
      .where(
        and(
          eq(spaceIdempotencyRecords.principalUserId, actor.id),
          eq(spaceIdempotencyRecords.scopeKind, "space"),
          eq(spaceIdempotencyRecords.resourceId, "create"),
          eq(spaceIdempotencyRecords.idempotencyKey, idempotencyKey),
        ),
      );

    const now = new Date();

    if (existingIdem) {
      if (existingIdem.expiresAt > now) {
        if (existingIdem.requestDigest !== requestDigest) {
          throw new MaisterError(
            "CONFLICT",
            "Idempotency-Key reused with a different request payload",
            { details: { reason: "idempotency_payload_mismatch" } },
          );
        }

        if (!existingIdem.spaceId) {
          throw spaceNotFound();
        }

        await requireSpaceRole(tx, existingIdem.spaceId, actor.id, "reader");

        return existingIdem.responseJson as unknown as SpaceDetail;
      }

      await tx
        .delete(spaceIdempotencyRecords)
        .where(eq(spaceIdempotencyRecords.id, existingIdem.id));
    }

    await assertActiveSpaceActorInTx(tx, actor.id);

    if (sortedProjectIds.length > 0) {
      const lockedProjects = await tx
        .select({ id: projects.id })
        .from(projects)
        .where(
          and(
            inArray(projects.id, sortedProjectIds),
            isNull(projects.archivedAt),
          ),
        )
        .orderBy(asc(projects.id))
        .for("no key update");

      if (lockedProjects.length !== sortedProjectIds.length) {
        throw spaceNotFound();
      }

      for (const projectId of sortedProjectIds) {
        const granted = await lockProjectWriteGrant(tx, projectId, actor.id, [
          "manageMembers",
        ]);

        if (!granted) {
          const visible = await isProjectVisibleToActorInTx(
            tx,
            projectId,
            actor,
          );

          if (!visible) throw spaceNotFound();
          throw new MaisterError(
            "UNAUTHORIZED",
            "Project manageMembers permission is required to enroll a project",
          );
        }
      }
    }

    let insertedSpace: SpaceRow;

    try {
      const [row] = await tx
        .insert(spaces)
        .values({
          slug: input.slug,
          name: normalizedName,
          description: normalizedDescription,
          status: "active",
          scopeGeneration: 1,
          revision: 1,
          createdByUserId: actor.id,
        })
        .returning();

      insertedSpace = row;
    } catch (err) {
      if (isUniqueViolation(err, "spaces_slug_unique")) {
        throw new MaisterError("CONFLICT", "Space slug is already taken", {
          details: { reason: "space_slug_taken" },
        });
      }
      throw err;
    }

    await tx.insert(spaceMembers).values({
      spaceId: insertedSpace.id,
      userId: actor.id,
      role: "owner",
      addedByUserId: actor.id,
    });

    if (sortedProjectIds.length > 0) {
      await tx.insert(spaceProjects).values(
        sortedProjectIds.map((projectId) => ({
          spaceId: insertedSpace.id,
          projectId,
          status: "active" as const,
          addedByUserId: actor.id,
          addedInGeneration: 1,
        })),
      );
    }

    const detail = await loadSpaceDetailInTx(tx, actor, insertedSpace, "owner");

    await tx.insert(spaceIdempotencyRecords).values({
      principalUserId: actor.id,
      spaceId: insertedSpace.id,
      scopeKind: "space",
      resourceId: "create",
      idempotencyKey,
      requestDigest,
      responseStatus: 201,
      responseJson: detail as unknown as Record<string, unknown>,
      expiresAt: new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000),
    });

    log.info(
      {
        spaceId: insertedSpace.id,
        actorId: actor.id,
        revision: insertedSpace.revision,
        scopeGeneration: insertedSpace.scopeGeneration,
        projectCount: sortedProjectIds.length,
        action: "create",
      },
      "space created",
    );

    return detail;
  });
}

export async function listSpaces(
  db: SpaceDb,
  actor: Pick<SessionUser, "id" | "role">,
  options: {
    status?: SpaceStatus;
    limit?: number;
    cursor?: string;
    q?: string;
  } = {},
): Promise<SpaceListPage> {
  const limit = options.limit ?? 50;

  if (!Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new MaisterError("CONFIG", "Invalid Space page limit");
  }

  const scope =
    `spaces:${options.status ?? "all"}` +
    (options.q ? ":" + contentDigest(options.q) : "");
  const decoded =
    options.cursor !== undefined
      ? decodeSpaceCursor(options.cursor, actor.id, scope)
      : null;

  return runSpaceTx(db, async (tx) => {
    const rows = await tx
      .select({
        space: spaces,
        memberRole: spaceMembers.role,
        sortAt: sql<string>`to_char(${spaces.updatedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`,
      })
      .from(spaces)
      .innerJoin(
        spaceMembers,
        and(
          eq(spaceMembers.spaceId, spaces.id),
          eq(spaceMembers.userId, actor.id),
        ),
      )
      .where(
        and(
          options.status ? eq(spaces.status, options.status) : undefined,
          options.q
            ? sql`(strpos(lower(concat_ws(' ',${spaces.slug},${spaces.name},${spaces.description})),lower(${options.q}))>0
            OR EXISTS (SELECT 1 FROM space_projects sp
              JOIN projects p ON p.id=sp.project_id AND p.archived_at IS NULL
              WHERE sp.space_id=${spaces.id} AND sp.status='active'
              AND (${actor.role === "admin"} OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=${actor.id}))
              AND strpos(lower(concat_ws(' ',p.slug,p.name)),lower(${options.q}))>0))`
            : undefined,
          decoded
            ? sql`(${spaces.updatedAt}, ${spaces.id}) < (${decoded.at}::timestamptz, ${decoded.id})`
            : undefined,
        ),
      )
      .orderBy(desc(spaces.updatedAt), desc(spaces.id))
      .limit(limit + 1);

    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const roleMap = new Map<string, SpaceRole>(
      pageRows.map((r) => [r.space.id, r.memberRole]),
    );
    const items = await loadSpaceDetailsBatch(
      tx,
      actor,
      pageRows.map((r) => r.space),
      roleMap,
    );
    const last = pageRows.at(-1);
    const nextCursor =
      hasMore && last
        ? encodeSpaceCursor(actor.id, scope, last.sortAt, last.space.id)
        : null;

    log.debug(
      {
        actorId: actor.id,
        status: options.status ?? "all",
        count: items.length,
        hasMore,
      },
      "spaces listed",
    );

    return { items, nextCursor };
  });
}

export async function getSpace(
  db: SpaceDb,
  actor: Pick<SessionUser, "id" | "role">,
  spaceId: string,
): Promise<SpaceDetail> {
  return runSpaceTx(db, async (tx) => {
    const { space, memberRole } = await requireSpaceRole(
      tx,
      spaceId,
      actor.id,
      "reader",
    );

    return loadSpaceDetailInTx(tx, actor, space, memberRole);
  });
}

export async function updateSpace(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  expectedRevision: number,
  body: SpacePatchBody,
): Promise<SpaceDetail> {
  return runSpaceTx(db, async (tx) => {
    const now = new Date();

    if (body.action === "orphan_owner_recovery") {
      const { space, lockedUsers } = await requireSpaceRecoveryAdmin(
        tx,
        spaceId,
        actor,
        { additionalUserIdsForShare: [body.targetUserId] },
      );

      assertExpectedRevision(space, expectedRevision);

      const targetUser = lockedUsers.get(body.targetUserId);

      if (!targetUser) {
        throw spaceNotFound();
      }

      if (
        targetUser.accountStatus !== "active" ||
        targetUser.mustChangePassword
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Replacement owner account must be active and cleared for sign-in",
          {
            details: {
              reason: "stale_revision",
              currentRevision: space.revision,
            },
          },
        );
      }

      await tx
        .insert(spaceMembers)
        .values({
          spaceId: space.id,
          userId: targetUser.id,
          role: "owner",
          addedByUserId: actor.id,
          updatedAt: now,
        })
        .onConflictDoUpdate({
          target: [spaceMembers.spaceId, spaceMembers.userId],
          set: {
            role: "owner",
            addedByUserId: actor.id,
            updatedAt: now,
          },
        });

      await tx.insert(spaceOrphanRecoveries).values({
        spaceId: space.id,
        recoveredByAdminId: actor.id,
        grantedOwnerUserId: targetUser.id,
        reason: body.reason.trim(),
      });

      const [updated] = await tx
        .update(spaces)
        .set({
          ownerFrozenAt: null,
          scopeGeneration: space.scopeGeneration + 1,
          revision: space.revision + 1,
          updatedAt: now,
        })
        .where(eq(spaces.id, space.id))
        .returning();

      await bumpSpaceDiscussionScope(tx, space.id);

      log.info(
        {
          spaceId: updated.id,
          actorId: actor.id,
          grantedOwnerUserId: targetUser.id,
          revision: updated.revision,
          scopeGeneration: updated.scopeGeneration,
          action: "orphan_owner_recovery",
        },
        "space orphan owner recovered",
      );

      const [adminMembership] = await tx
        .select({ role: spaceMembers.role })
        .from(spaceMembers)
        .where(
          and(
            eq(spaceMembers.spaceId, updated.id),
            eq(spaceMembers.userId, actor.id),
          ),
        );

      return loadSpaceDetailInTx(tx, actor, updated, adminMembership?.role);
    }

    const { space } = await requireSpaceRole(tx, spaceId, actor.id, "owner", {
      forUpdate: true,
    });

    await ensureActiveOwnerPresent(tx, space);

    if (body.action === "rename") {
      assertSpaceWritable(space, { requireOwnerActive: true });
      assertExpectedRevision(space, expectedRevision);

      const [updated] = await tx
        .update(spaces)
        .set({
          name: body.name.trim(),
          ambientCompanyKnowledgeEnabled:
            body.ambientCompanyKnowledgeEnabled ??
            space.ambientCompanyKnowledgeEnabled,
          ...(body.description !== undefined
            ? { description: body.description }
            : {}),
          revision: space.revision + 1,
          updatedAt: now,
        })
        .where(eq(spaces.id, space.id))
        .returning();

      log.info(
        {
          spaceId: updated.id,
          actorId: actor.id,
          revision: updated.revision,
          scopeGeneration: updated.scopeGeneration,
          action: "rename",
        },
        "space renamed",
      );

      return loadSpaceDetailInTx(tx, actor, updated, "owner");
    }

    if (body.action === "retire") {
      assertSpaceWritable(space, { requireOwnerActive: true });
      assertExpectedRevision(space, expectedRevision);

      const [updated] = await tx
        .update(spaces)
        .set({
          status: "retired",
          retiredAt: now,
          retiredByUserId: actor.id,
          scopeGeneration: space.scopeGeneration + 1,
          revision: space.revision + 1,
          updatedAt: now,
        })
        .where(eq(spaces.id, space.id))
        .returning();

      await bumpSpaceDiscussionScope(tx, space.id);

      log.info(
        {
          spaceId: updated.id,
          actorId: actor.id,
          revision: updated.revision,
          scopeGeneration: updated.scopeGeneration,
          action: "retire",
        },
        "space retired",
      );

      return loadSpaceDetailInTx(tx, actor, updated, "owner");
    }

    // body.action === "restore"
    assertSpaceWritable(space, {
      allowRetired: true,
      requireOwnerActive: true,
    });
    if (space.status !== "retired") {
      throw new MaisterError("CONFLICT", "Space is already active", {
        details: {
          reason: "stale_revision",
          currentRevision: space.revision,
        },
      });
    }
    assertExpectedRevision(space, expectedRevision);

    const [updated] = await tx
      .update(spaces)
      .set({
        status: "active",
        retiredAt: null,
        retiredByUserId: null,
        scopeGeneration: space.scopeGeneration + 1,
        revision: space.revision + 1,
        updatedAt: now,
      })
      .where(eq(spaces.id, space.id))
      .returning();

    await bumpSpaceDiscussionScope(tx, space.id);

    log.info(
      {
        spaceId: updated.id,
        actorId: actor.id,
        revision: updated.revision,
        scopeGeneration: updated.scopeGeneration,
        action: "restore",
      },
      "space restored",
    );

    return loadSpaceDetailInTx(tx, actor, updated, "owner");
  });
}

export async function enrollSpaceProject(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  projectId: string,
  expectedRevision: number,
  body?: SpaceProjectEnrollBody,
): Promise<SpaceDetail> {
  if (!spaceUuidSchema.safeParse(projectId).success) {
    throw new MaisterError("CONFIG", "Invalid projectId");
  }

  return runSpaceTx(db, async (tx) => {
    const { space } = await requireSpaceRole(tx, spaceId, actor.id, "owner", {
      forUpdate: true,
    });

    await ensureActiveOwnerPresent(tx, space);
    assertSpaceWritable(space, { requireOwnerActive: true });
    assertExpectedRevision(space, expectedRevision);

    const [projectRow] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)))
      .for("no key update");

    if (!projectRow) {
      throw spaceNotFound();
    }

    const granted = await lockProjectWriteGrant(tx, projectId, actor.id, [
      "manageMembers",
    ]);

    if (!granted) {
      const visible = await isProjectVisibleToActorInTx(tx, projectId, actor);

      if (!visible) throw spaceNotFound();
      throw new MaisterError(
        "UNAUTHORIZED",
        "Project manageMembers permission is required",
      );
    }

    const [existingLink] = await tx
      .select()
      .from(spaceProjects)
      .where(
        and(
          eq(spaceProjects.spaceId, space.id),
          eq(spaceProjects.projectId, projectId),
        ),
      );

    if (existingLink?.status === "active") {
      throw new MaisterError(
        "CONFLICT",
        "Project is already enrolled in this Space",
        { details: { reason: "space_project_already_member" } },
      );
    }

    const activeLinks = await tx
      .select({ id: spaceProjects.id })
      .from(spaceProjects)
      .where(
        and(
          eq(spaceProjects.spaceId, space.id),
          eq(spaceProjects.status, "active"),
        ),
      );

    if (activeLinks.length >= SPACE_MAX_ACTIVE_PROJECTS) {
      throw new MaisterError(
        "CONFLICT",
        `Space project limit (${SPACE_MAX_ACTIVE_PROJECTS}) exceeded`,
        { details: { reason: "space_project_limit_exceeded" } },
      );
    }

    const now = new Date();
    const nextGeneration = space.scopeGeneration + 1;
    const nextRevision = space.revision + 1;
    const roleLabel = body?.roleLabel?.trim() ?? null;

    if (existingLink) {
      await tx
        .update(spaceProjects)
        .set({
          status: "active",
          roleLabel,
          addedByUserId: actor.id,
          addedInGeneration: nextGeneration,
          withdrawnAt: null,
          withdrawnByUserId: null,
        })
        .where(eq(spaceProjects.id, existingLink.id));
    } else {
      const inserted = await tx
        .insert(spaceProjects)
        .values({
          spaceId: space.id,
          projectId,
          status: "active",
          roleLabel,
          addedByUserId: actor.id,
          addedInGeneration: nextGeneration,
        })
        .onConflictDoNothing()
        .returning({ id: spaceProjects.id });

      if (inserted.length === 0) {
        throw new MaisterError(
          "CONFLICT",
          "Project is already enrolled in this Space",
          { details: { reason: "space_project_already_member" } },
        );
      }
    }

    const [updated] = await tx
      .update(spaces)
      .set({
        scopeGeneration: nextGeneration,
        revision: nextRevision,
        updatedAt: now,
      })
      .where(eq(spaces.id, space.id))
      .returning();

    await bumpSpaceDiscussionScope(tx, space.id);

    log.info(
      {
        spaceId: updated.id,
        projectId,
        actorId: actor.id,
        revision: updated.revision,
        scopeGeneration: updated.scopeGeneration,
        action: "enroll_project",
      },
      "project enrolled in space",
    );

    return loadSpaceDetailInTx(tx, actor, updated, "owner");
  });
}

export async function withdrawSpaceProject(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  projectId: string,
  expectedRevision: number,
): Promise<SpaceDetail> {
  if (!spaceUuidSchema.safeParse(projectId).success) {
    throw new MaisterError("CONFIG", "Invalid projectId");
  }

  return runSpaceTx(db, async (tx) => {
    const { space } = await requireSpaceRole(tx, spaceId, actor.id, "owner", {
      forUpdate: true,
    });

    await ensureActiveOwnerPresent(tx, space);
    assertSpaceWritable(space, { requireOwnerActive: true });
    assertExpectedRevision(space, expectedRevision);

    const [projectRow] = await tx
      .select({ id: projects.id })
      .from(projects)
      .where(eq(projects.id, projectId))
      .for("no key update");

    if (!projectRow) {
      throw spaceNotFound();
    }

    const granted = await lockProjectWriteGrantAllowArchived(
      tx,
      projectId,
      actor.id,
      ["manageMembers"],
    );

    if (!granted) {
      const visible = await isProjectVisibleToActorInTx(tx, projectId, actor, {
        allowArchived: true,
      });

      if (!visible) throw spaceNotFound();
      throw new MaisterError(
        "UNAUTHORIZED",
        "Project manageMembers permission is required",
      );
    }

    const [existingLink] = await tx
      .select()
      .from(spaceProjects)
      .where(
        and(
          eq(spaceProjects.spaceId, space.id),
          eq(spaceProjects.projectId, projectId),
        ),
      );

    if (!existingLink || existingLink.status !== "active") {
      throw new MaisterError(
        "CONFLICT",
        "Project is not actively enrolled in this Space",
        { details: { reason: "space_project_not_member" } },
      );
    }

    const now = new Date();

    await tx
      .update(spaceProjects)
      .set({
        status: "withdrawn",
        withdrawnAt: now,
        withdrawnByUserId: actor.id,
      })
      .where(eq(spaceProjects.id, existingLink.id));
    await recordWithdrawal(tx, spaceId, projectId, space.scopeGeneration + 1);

    const [updated] = await tx
      .update(spaces)
      .set({
        scopeGeneration: space.scopeGeneration + 1,
        revision: space.revision + 1,
        updatedAt: now,
      })
      .where(eq(spaces.id, space.id))
      .returning();

    await bumpSpaceDiscussionScope(tx, space.id);

    log.info(
      {
        spaceId: updated.id,
        projectId,
        actorId: actor.id,
        revision: updated.revision,
        scopeGeneration: updated.scopeGeneration,
        action: "withdraw_project",
      },
      "project withdrawn from space",
    );

    return loadSpaceDetailInTx(tx, actor, updated, "owner");
  });
}

export async function inviteSpaceMember(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  expectedRevision: number,
  body: SpaceMemberInviteBody,
): Promise<SpaceMemberSummary> {
  await requireSpaceRole(db, spaceId, actor.id, "owner");
  const [target] = await db
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        eq(users.email, body.email),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    );

  if (!target) throw spaceNotFound();

  return setSpaceMember(
    db,
    actor,
    spaceId,
    target.id,
    expectedRevision,
    body,
    body.email,
  );
}

export async function setSpaceMember(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  targetUserId: string,
  expectedRevision: number,
  body: SpaceMemberSetBody,
  expectedEmail?: string,
): Promise<SpaceMemberSummary> {
  if (!spaceUuidSchema.safeParse(targetUserId).success) {
    throw new MaisterError("CONFIG", "Invalid userId");
  }

  return runSpaceTx(db, async (tx) => {
    const { space, lockedUsers } = await requireSpaceRole(
      tx,
      spaceId,
      actor.id,
      "owner",
      {
        forUpdate: true,
        additionalUserIdsForShare: [targetUserId],
      },
    );

    await ensureActiveOwnerPresent(tx, space);
    assertSpaceWritable(space, { requireOwnerActive: true });
    assertExpectedRevision(space, expectedRevision);

    const targetUser = lockedUsers.get(targetUserId);

    if (
      !targetUser ||
      (expectedEmail !== undefined && targetUser.email !== expectedEmail)
    ) {
      throw spaceNotFound();
    }

    const targetActive =
      targetUser.accountStatus === "active" && !targetUser.mustChangePassword;

    if (!targetActive) {
      throw new MaisterError(
        "CONFLICT",
        "Target user account must be active to hold a Space role",
        {
          details: {
            reason: "stale_revision",
            currentRevision: space.revision,
          },
        },
      );
    }

    const [existingMember] = await tx
      .select()
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, space.id),
          eq(spaceMembers.userId, targetUserId),
        ),
      );

    if (existingMember?.role === "owner" && body.role !== "owner") {
      const activeOwners = await countActiveSpaceOwners(tx, space.id);

      if (activeOwners <= 1) {
        throw new MaisterError(
          "CONFLICT",
          "Cannot demote the last active Space owner",
          { details: { reason: "last_owner_required" } },
        );
      }
    }

    const now = new Date();

    await tx
      .insert(spaceMembers)
      .values({
        spaceId: space.id,
        userId: targetUserId,
        role: body.role,
        addedByUserId: actor.id,
        updatedAt: now,
      })
      .onConflictDoUpdate({
        target: [spaceMembers.spaceId, spaceMembers.userId],
        set: {
          role: body.role,
          addedByUserId: actor.id,
          updatedAt: now,
        },
      });

    const [updated] = await tx
      .update(spaces)
      .set({
        scopeGeneration: space.scopeGeneration + 1,
        revision: space.revision + 1,
        updatedAt: now,
      })
      .where(eq(spaces.id, space.id))
      .returning();

    await bumpSpaceDiscussionScope(tx, space.id);

    log.info(
      {
        spaceId: updated.id,
        targetUserId,
        role: body.role,
        actorId: actor.id,
        revision: updated.revision,
        scopeGeneration: updated.scopeGeneration,
        action: "set_member",
      },
      "space member role updated",
    );

    return {
      userId: targetUser.id,
      displayName: memberDisplayName(targetUser.name, targetUser.id),
      role: body.role,
      active: targetActive,
    };
  });
}

export async function removeSpaceMember(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  targetUserId: string,
  expectedRevision: number,
): Promise<SpaceOkResult> {
  if (!spaceUuidSchema.safeParse(targetUserId).success) {
    throw new MaisterError("CONFIG", "Invalid userId");
  }

  return runSpaceTx(db, async (tx) => {
    const { space, lockedUsers } = await requireSpaceRole(
      tx,
      spaceId,
      actor.id,
      "owner",
      {
        forUpdate: true,
        additionalUserIdsForShare: [targetUserId],
      },
    );

    await ensureActiveOwnerPresent(tx, space);
    assertSpaceWritable(space, { requireOwnerActive: true });
    assertExpectedRevision(space, expectedRevision);

    const [existingMember] = await tx
      .select()
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, space.id),
          eq(spaceMembers.userId, targetUserId),
        ),
      );

    if (!existingMember) {
      throw spaceNotFound();
    }

    if (existingMember.role === "owner") {
      const targetUser = lockedUsers.get(targetUserId);

      const targetIsActive =
        targetUser?.accountStatus === "active" &&
        !targetUser.mustChangePassword;

      if (targetIsActive && (await countActiveSpaceOwners(tx, space.id)) <= 1) {
        throw new MaisterError(
          "CONFLICT",
          "Cannot remove the last active Space owner",
          { details: { reason: "last_owner_required" } },
        );
      }
    }

    await tx
      .delete(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, space.id),
          eq(spaceMembers.userId, targetUserId),
        ),
      );

    const [updated] = await tx
      .update(spaces)
      .set({
        scopeGeneration: space.scopeGeneration + 1,
        revision: space.revision + 1,
        updatedAt: new Date(),
      })
      .where(eq(spaces.id, space.id))
      .returning();

    await bumpSpaceDiscussionScope(tx, space.id);

    log.info(
      {
        spaceId: updated.id,
        targetUserId,
        actorId: actor.id,
        revision: updated.revision,
        scopeGeneration: updated.scopeGeneration,
        action: "remove_member",
      },
      "space member removed",
    );

    return { ok: true };
  });
}

// Snapshot the audience in the same lock order as member changes and
// deactivation. A changed roster between discovery and locking needs review.
export async function lockSpaceImpact(
  tx: SpaceDb,
  userId: string,
  spaceId: string,
  expectedRevision: number,
  expectedScopeGeneration: number,
  role: SpaceRole,
  targetUserId?: string,
) {
  const roster = () =>
    tx
      .select({ id: spaceMembers.userId, role: spaceMembers.role })
      .from(spaceMembers)
      .where(eq(spaceMembers.spaceId, spaceId))
      .orderBy(asc(spaceMembers.userId));

  await requireSpaceRole(tx, spaceId, userId, role);
  const before = await roster();
  const { space, lockedUsers } = await requireSpaceRole(
    tx,
    spaceId,
    userId,
    role,
    {
      forUpdate: true,
      additionalUserIdsForShare: [
        ...before.map((m) => m.id),
        ...(targetUserId ? [targetUserId] : []),
      ],
    },
  );

  assertExpectedRevision(space, expectedRevision);
  if (
    space.scopeGeneration !== expectedScopeGeneration ||
    contentDigest(before) !== contentDigest(await roster())
  )
    throw new MaisterError("CONFLICT", "Review the current Space generation", {
      details: { reason: "scope_generation_changed" },
    });
  const audience = before.map((m) => {
    const user = lockedUsers.get(m.id);

    return {
      ...m,
      active: user?.accountStatus === "active" && !user.mustChangePassword,
    };
  });

  if (
    space.ownerFrozenAt ||
    !audience.some((m) => m.role === "owner" && m.active)
  )
    throw new MaisterError(
      "CONFLICT",
      "Recover Space ownership in the Web app",
      { details: { reason: "space_owner_frozen" } },
    );

  return { space, audience, lockedUsers };
}

export async function linkSpaceReference(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  expectedRevision: number,
  body: SpaceReferenceLinkBody,
): Promise<SpaceReferenceSummary> {
  return runSpaceTx(db, async (tx) => {
    const { space } = await requireSpaceRole(tx, spaceId, actor.id, "owner", {
      forUpdate: true,
    });

    await ensureActiveOwnerPresent(tx, space);
    assertSpaceWritable(space, { requireOwnerActive: true });
    assertExpectedRevision(space, expectedRevision);

    const targetId = body.targetId.trim();
    const projectId = body.projectId ?? null;
    const targetRevision = body.targetRevision ?? null;
    const targetDigest = body.targetDigest ?? null;

    const accessible = await evaluateSpaceReferenceAccess(tx, actor, {
      refKind: body.refKind,
      projectId,
      targetId,
      targetRevision,
    });

    if (!accessible) {
      throw spaceNotFound();
    }

    const [inserted] = await tx
      .insert(spaceReferences)
      .values({
        spaceId: space.id,
        refKind: body.refKind,
        projectId,
        targetId,
        targetRevision,
        targetDigest,
        addedByUserId: actor.id,
      })
      .returning();

    const [updated] = await tx
      .update(spaces)
      .set({
        revision: space.revision + 1,
        updatedAt: new Date(),
      })
      .where(eq(spaces.id, space.id))
      .returning();

    log.info(
      {
        spaceId: updated.id,
        referenceId: inserted.id,
        refKind: inserted.refKind,
        actorId: actor.id,
        revision: updated.revision,
        action: "link_reference",
      },
      "space reference linked",
    );

    return {
      referenceId: inserted.id,
      refKind: inserted.refKind,
      projectId: inserted.projectId ?? null,
      targetId: inserted.targetId,
      targetRevision: inserted.targetRevision ?? null,
      available: true,
      createdAt: inserted.createdAt.toISOString(),
    };
  });
}

export async function unlinkSpaceReference(
  db: SpaceDb,
  actor: SessionUser,
  spaceId: string,
  referenceId: string,
  expectedRevision: number,
): Promise<SpaceOkResult> {
  if (!spaceUuidSchema.safeParse(referenceId).success) {
    throw new MaisterError("CONFIG", "Invalid referenceId");
  }

  return runSpaceTx(db, async (tx) => {
    const { space } = await requireSpaceRole(tx, spaceId, actor.id, "owner", {
      forUpdate: true,
    });

    await ensureActiveOwnerPresent(tx, space);
    assertSpaceWritable(space, { requireOwnerActive: true });
    assertExpectedRevision(space, expectedRevision);

    const deleted = await tx
      .delete(spaceReferences)
      .where(
        and(
          eq(spaceReferences.id, referenceId),
          eq(spaceReferences.spaceId, space.id),
        ),
      )
      .returning({ id: spaceReferences.id });

    if (deleted.length === 0) {
      throw spaceNotFound();
    }

    const [updated] = await tx
      .update(spaces)
      .set({
        revision: space.revision + 1,
        updatedAt: new Date(),
      })
      .where(eq(spaces.id, space.id))
      .returning();

    log.info(
      {
        spaceId: updated.id,
        referenceId,
        actorId: actor.id,
        revision: updated.revision,
        action: "unlink_reference",
      },
      "space reference unlinked",
    );

    return { ok: true };
  });
}
