import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ProjectAction, SessionUser } from "@/lib/authz";
import type { SpaceReferenceKind, SpaceRole } from "./types";
import type { KnowledgeTransaction } from "@/lib/brain/knowledge-access";
import type { SqlDatabase } from "@/lib/db/sql-types";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { spaceUuidSchema } from "./schemas";

import { hasActiveGlobalRole, projectRolesForActions } from "@/lib/authz";
import {
  authorizeKnowledgeRecordRead,
  authorizeKnowledgeRevisionRead,
} from "@/lib/brain/knowledge-restrictions";
import {
  filterDisclosableRunIds,
  runDisclosureGovernedSql,
} from "@/lib/brain/knowledge-run-disclosure";
import * as schema from "@/lib/db/schema";
import {
  assertScratchRunVisibleForActor,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "spaces:access",
  level: process.env.LOG_LEVEL ?? "info",
});

const {
  productArtifactRevisions,
  projectMembers,
  projects,
  runs,
  spaceMembers,
  spaces,
  tasks,
  users,
} = schema;

export type SpaceDb = NodePgDatabase<typeof schema>;
export type SpaceRow = typeof spaces.$inferSelect;
export type SpaceUserRow = typeof users.$inferSelect;

const SPACE_ROLE_ORDER: Record<SpaceRole, number> = {
  reader: 0,
  contributor: 1,
  owner: 2,
};

export function spaceNotFound(): MaisterError {
  return new MaisterError("PRECONDITION", "Space not found");
}

export function requireSpaceCreator(user: SessionUser): void {
  if (!hasActiveGlobalRole(user, "member")) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Creating a Space requires an active member or admin account",
    );
  }
}

function assertActiveUserRow(userRow: SpaceUserRow | undefined): SpaceUserRow {
  if (!userRow) {
    throw new MaisterError("UNAUTHENTICATED", "User not found");
  }

  if (userRow.accountStatus !== "active") {
    throw new MaisterError(
      "ACCOUNT_INACTIVE",
      "Account is not active. Ask an admin to approve or re-enable it.",
    );
  }

  if (userRow.mustChangePassword) {
    throw new MaisterError(
      "PASSWORD_CHANGE_REQUIRED",
      "Password change required before any action",
    );
  }

  return userRow;
}

// Global lock order: users (ascending userId) -> spaces (ascending spaceId) -> projects.
export async function lockSpaceUsersShareInOrder(
  tx: SpaceDb,
  userIds: readonly string[],
): Promise<Map<string, SpaceUserRow>> {
  const sortedIds = [...new Set(userIds.filter((id) => id.length > 0))].sort();

  if (sortedIds.length === 0) {
    return new Map();
  }

  const rows = await tx
    .select()
    .from(users)
    .where(inArray(users.id, sortedIds))
    .orderBy(asc(users.id))
    .for("share");

  return new Map(rows.map((row) => [row.id, row]));
}

export async function assertActiveSpaceActorInTx(
  tx: SpaceDb,
  userId: string,
): Promise<SpaceUserRow> {
  const locked = await lockSpaceUsersShareInOrder(tx, [userId]);

  return assertActiveUserRow(locked.get(userId));
}

export async function requireSpaceRole(
  tx: SpaceDb,
  spaceId: string,
  userId: string,
  minRole: SpaceRole,
  options: {
    forUpdate?: boolean;
    additionalUserIdsForShare?: readonly string[];
  } = {},
): Promise<{
  space: SpaceRow;
  memberRole: SpaceRole;
  lockedUsers: Map<string, SpaceUserRow>;
}> {
  if (!spaceUuidSchema.safeParse(spaceId).success) {
    throw spaceNotFound();
  }

  const lockedUsers = options.forUpdate
    ? await lockSpaceUsersShareInOrder(tx, [
        userId,
        ...(options.additionalUserIdsForShare ?? []),
      ])
    : new Map<string, SpaceUserRow>();

  if (options.forUpdate) {
    assertActiveUserRow(lockedUsers.get(userId));
  }

  const baseSpaceQuery = tx.select().from(spaces).where(eq(spaces.id, spaceId));
  const [space] = options.forUpdate
    ? await baseSpaceQuery.for("update")
    : await baseSpaceQuery;

  const [member] = await tx
    .select({ role: spaceMembers.role })
    .from(spaceMembers)
    .where(
      and(eq(spaceMembers.spaceId, spaceId), eq(spaceMembers.userId, userId)),
    );

  // Global admin confers zero implicit Space membership (SPC-01).
  if (!space || !member) {
    throw spaceNotFound();
  }

  if (SPACE_ROLE_ORDER[member.role] < SPACE_ROLE_ORDER[minRole]) {
    throw new MaisterError("UNAUTHORIZED", "Insufficient space role");
  }

  return { space, memberRole: member.role, lockedUsers };
}

export async function countActiveSpaceOwners(
  tx: SpaceDb,
  spaceId: string,
): Promise<number> {
  const activeOwners = await tx
    .select({ userId: spaceMembers.userId })
    .from(spaceMembers)
    .innerJoin(users, eq(users.id, spaceMembers.userId))
    .where(
      and(
        eq(spaceMembers.spaceId, spaceId),
        eq(spaceMembers.role, "owner"),
        eq(users.accountStatus, "active"),
        eq(users.mustChangePassword, false),
      ),
    );

  return activeOwners.length;
}

export function assertSpaceWritable(
  space: Pick<SpaceRow, "status" | "retiredAt" | "ownerFrozenAt">,
  options: {
    allowRetired?: boolean;
    requireOwnerActive?: boolean;
    isOwnerFrozen?: boolean;
  } = {},
): void {
  if (
    !options.allowRetired &&
    (space.status === "retired" || space.retiredAt !== null)
  ) {
    throw new MaisterError("CONFLICT", "Space is retired", {
      details: { reason: "space_retired" },
    });
  }

  if (
    options.requireOwnerActive &&
    (space.ownerFrozenAt !== null || options.isOwnerFrozen)
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Space owner actions are frozen pending audited recovery",
      { details: { reason: "space_owner_frozen" } },
    );
  }
}

export async function requireSpaceRecoveryAdmin(
  tx: SpaceDb,
  spaceId: string,
  adminUser: SessionUser,
  options: {
    additionalUserIdsForShare?: readonly string[];
  } = {},
): Promise<{ space: SpaceRow; lockedUsers: Map<string, SpaceUserRow> }> {
  if (!spaceUuidSchema.safeParse(spaceId).success) {
    throw spaceNotFound();
  }

  const lockedUsers = await lockSpaceUsersShareInOrder(tx, [
    adminUser.id,
    ...(options.additionalUserIdsForShare ?? []),
  ]);
  const liveAdmin = assertActiveUserRow(lockedUsers.get(adminUser.id));

  const [space] = await tx
    .select()
    .from(spaces)
    .where(eq(spaces.id, spaceId))
    .for("update");

  const isGlobalAdmin = liveAdmin.role === "admin";

  if (!isGlobalAdmin) {
    const [member] = await tx
      .select({ role: spaceMembers.role })
      .from(spaceMembers)
      .where(
        and(
          eq(spaceMembers.spaceId, spaceId),
          eq(spaceMembers.userId, adminUser.id),
        ),
      );

    if (!space || !member) {
      throw spaceNotFound();
    }

    throw new MaisterError(
      "UNAUTHORIZED",
      "Audited orphan recovery requires an active global administrator",
    );
  }

  if (!space) {
    throw spaceNotFound();
  }

  const activeOwners = await countActiveSpaceOwners(tx, spaceId);

  if (space.ownerFrozenAt === null && activeOwners > 0) {
    throw new MaisterError("CONFLICT", "Space still has an active owner", {
      details: {
        reason: "stale_revision",
        currentRevision: space.revision,
      },
    });
  }

  return { space, lockedUsers };
}

export async function freezeOrphanedSpacesForUser(
  tx: SpaceDb,
  userId: string,
): Promise<string[]> {
  const owned = await tx
    .select({ spaceId: spaceMembers.spaceId })
    .from(spaceMembers)
    .where(and(eq(spaceMembers.userId, userId), eq(spaceMembers.role, "owner")))
    .orderBy(asc(spaceMembers.spaceId));

  if (owned.length === 0) return [];

  const spaceIds = [...new Set(owned.map((row) => row.spaceId))].sort();
  const lockedSpaces = await tx
    .select({ id: spaces.id, ownerFrozenAt: spaces.ownerFrozenAt })
    .from(spaces)
    .where(inArray(spaces.id, spaceIds))
    .orderBy(asc(spaces.id))
    .for("update");

  const frozenIds: string[] = [];
  const now = new Date();

  for (const space of lockedSpaces) {
    if (space.ownerFrozenAt !== null) continue;
    const activeOwners = await countActiveSpaceOwners(tx, space.id);

    if (activeOwners === 0) {
      await tx
        .update(spaces)
        .set({ ownerFrozenAt: now, updatedAt: now })
        .where(eq(spaces.id, space.id));
      frozenIds.push(space.id);
    }
  }

  if (frozenIds.length > 0) {
    log.warn(
      { userId, frozenSpaceCount: frozenIds.length, spaceIds: frozenIds },
      "spaces frozen due to zero active owners",
    );
  }

  return frozenIds;
}

export async function lockProjectWriteGrantAllowArchived(
  tx: SpaceDb,
  projectId: string,
  userId: string,
  actions: readonly ProjectAction[],
): Promise<boolean> {
  const allowed = await tx.execute<{ role: string }>(sql`
    SELECT u.role FROM users u JOIN projects p ON p.id = ${projectId}
    WHERE u.id = ${userId} AND u.account_status = 'active' AND NOT u.must_change_password
    FOR SHARE OF u, p
  `);

  if (!allowed.rows.length) return false;
  if (allowed.rows[0].role === "admin") return true;

  const roles = projectRolesForActions(actions);
  const membership = await tx.execute(sql`
    SELECT id FROM project_members
    WHERE project_id = ${projectId} AND user_id = ${userId} AND role IN ${roles}
    FOR SHARE
  `);

  return membership.rows.length > 0;
}

export async function isProjectVisibleToActorInTx(
  tx: SpaceDb,
  projectId: string,
  actor: Pick<SessionUser, "id" | "role">,
  options: { allowArchived?: boolean } = {},
): Promise<boolean> {
  const [project] = await tx
    .select({ id: projects.id, archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId));

  if (!project) return false;
  if (!options.allowArchived && project.archivedAt !== null) {
    return false;
  }
  if (actor.role === "admin") return true;

  const [member] = await tx
    .select({ id: projectMembers.id })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, actor.id),
      ),
    );

  return member !== undefined;
}

export interface SpaceReferenceAccessInput {
  refKind: SpaceReferenceKind;
  projectId: string | null;
  targetId: string;
  targetRevision: number | null;
}

export function isSpaceExternalReferenceUrl(value: string): boolean {
  const url = URL.parse(value);

  return url !== null && ["https:", "http:"].includes(url.protocol);
}

export async function hasProjectActionInTx(
  tx: SpaceDb,
  projectId: string,
  viewer: Pick<SessionUser, "id" | "role">,
  actions: readonly ProjectAction[],
): Promise<boolean> {
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));

  if (!project) return false;
  if (viewer.role === "admin") return true;

  const allowedRoles = projectRolesForActions(actions);
  const [member] = await tx
    .select({ id: projectMembers.id })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.projectId, projectId),
        eq(projectMembers.userId, viewer.id),
        inArray(projectMembers.role, allowedRoles),
      ),
    );

  return member !== undefined;
}

async function visibleSourceRun(
  tx: SpaceDb,
  runId: string,
  userId: string,
  tokenId?: string,
) {
  try {
    await assertScratchRunVisibleForActor(tx, runId, userId);
    if (tokenId) {
      const protectedSource = await tx.execute(
        sql`SELECT 1 FROM scratch_runs WHERE run_id=${runId} AND personal_memory_protected_at IS NOT NULL`,
      );

      if (protectedSource.rows.length) return false;
    }

    return true;
  } catch (error) {
    if (isRunUnavailableError(error)) return false;
    throw error;
  }
}
export async function evaluateSpaceReferenceAccess(
  tx: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  ref: SpaceReferenceAccessInput,
  tokenId?: string,
): Promise<boolean> {
  if (ref.refKind === "external") {
    return ref.projectId === null && isSpaceExternalReferenceUrl(ref.targetId);
  }

  if (ref.refKind === "task") {
    if (!ref.projectId) return false;

    const canRead = await hasProjectActionInTx(tx, ref.projectId, viewer, [
      "readBoard",
    ]);

    if (!canRead) return false;

    const [taskRow] = await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.id, ref.targetId), eq(tasks.projectId, ref.projectId)),
      );

    return taskRow !== undefined;
  }

  if (ref.refKind === "discussion") {
    const [runRow] = await tx
      .select({
        id: runs.id,
        projectId: runs.projectId,
        governed: runDisclosureGovernedSql({
          id: runs.id,
          knowledgeAccess: runs.knowledgeAccess,
          resultContract: runs.resultContract,
        }),
      })
      .from(runs)
      .innerJoin(
        projects,
        and(eq(projects.id, runs.projectId), isNull(projects.archivedAt)),
      )
      .where(
        and(
          eq(runs.id, ref.targetId),
          isNull(runs.companyId),
          isNull(runs.localPackageId),
          ref.projectId ? eq(runs.projectId, ref.projectId) : undefined,
        ),
      );

    if (!runRow || !runRow.projectId) return false;

    const canRead = await hasProjectActionInTx(tx, runRow.projectId, viewer, [
      "readRepoFiles",
    ]);

    if (!canRead) return false;

    if (!(await visibleSourceRun(tx, runRow.id, viewer.id, tokenId)))
      return false;
    if (runRow.governed) {
      const readable = await filterDisclosableRunIds(
        tx as unknown as SqlDatabase,
        tokenId
          ? { kind: "token", tokenId }
          : { kind: "user", userId: viewer.id },
        [runRow.id],
      );

      return readable.has(runRow.id);
    }

    return true;
  }

  if (ref.refKind === "artifact") {
    const [artRow] = await tx
      .select({
        runId: runs.id,
        projectId: runs.projectId,
        governed: runDisclosureGovernedSql({
          id: runs.id,
          knowledgeAccess: runs.knowledgeAccess,
          resultContract: runs.resultContract,
        }),
      })
      .from(productArtifactRevisions)
      .innerJoin(runs, eq(runs.id, productArtifactRevisions.runId))
      .innerJoin(
        projects,
        and(eq(projects.id, runs.projectId), isNull(projects.archivedAt)),
      )
      .where(
        and(
          eq(productArtifactRevisions.id, ref.targetId),
          ref.targetRevision !== null
            ? eq(productArtifactRevisions.revision, ref.targetRevision)
            : undefined,
          isNull(runs.companyId),
          isNull(runs.localPackageId),
          ref.projectId ? eq(runs.projectId, ref.projectId) : undefined,
        ),
      );

    if (!artRow || !artRow.projectId) return false;

    const canRead = await hasProjectActionInTx(tx, artRow.projectId, viewer, [
      "readRepoFiles",
    ]);

    if (!canRead) return false;

    if (!(await visibleSourceRun(tx, artRow.runId, viewer.id, tokenId)))
      return false;
    if (artRow.governed) {
      const readable = await filterDisclosableRunIds(
        tx as unknown as SqlDatabase,
        tokenId
          ? { kind: "token", tokenId }
          : { kind: "user", userId: viewer.id },
        [artRow.runId],
      );

      return readable.has(artRow.runId);
    }

    return true;
  }

  // refKind === "knowledge"
  const regCheck = await tx.execute<{ t: string | null }>(
    sql`SELECT to_regclass('public.brain_items') AS t`,
  );

  if (!regCheck.rows[0]?.t) return false;

  try {
    const kTx = tx as unknown as KnowledgeTransaction;
    const principal = tokenId
      ? { kind: "token" as const, tokenId }
      : { kind: "user" as const, userId: viewer.id };

    if (ref.targetRevision !== null) {
      const rec = await authorizeKnowledgeRecordRead(
        kTx,
        principal,
        ref.targetId,
      );

      if (ref.projectId !== null && rec.record.project_id !== ref.projectId) {
        return false;
      }

      await authorizeKnowledgeRevisionRead(
        kTx,
        principal,
        ref.targetId,
        ref.targetRevision,
      );
    } else {
      const rec = await authorizeKnowledgeRecordRead(
        kTx,
        principal,
        ref.targetId,
      );

      if (ref.projectId !== null && rec.record.project_id !== ref.projectId) {
        return false;
      }
    }

    return true;
  } catch (err) {
    if (
      isMaisterError(err) &&
      (err.code === "PRECONDITION" || err.code === "UNAUTHORIZED")
    ) {
      return false;
    }
    throw err;
  }
}
