import "server-only";

import type { ProjectRole } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ProjectMemberErrorReason } from "@/lib/project-member-error";

import { randomUUID } from "node:crypto";

import { and, asc, eq, ilike, notInArray, or } from "drizzle-orm";
import pino from "pino";

import {
  findProviderById,
  isActiveSyncOnLoginProvider,
  isSyncOnLoginProvider,
  loadAuthConfig,
} from "@/lib/auth/config";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { cancelClarificationsForRecipientWithoutProjectAccess } from "@/lib/tasks/clarification-requests";
import { isUniqueViolation } from "@/lib/db/pg-error";

const log = pino({
  name: "project-members",
  level: process.env.LOG_LEVEL ?? "info",
});

const { projectMembers, users } = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export interface ProjectMemberRow {
  memberId: string;
  userId: string;
  name: string | null;
  email: string;
  role: ProjectRole;
  createdAt: Date;
  addedBy: string | null;
  managedByProvider: string | null;
  managedByProviderName: string | null;
  isIdpManaged: boolean;
}

export interface MemberCandidate {
  id: string;
  name: string | null;
  email: string;
}

export interface AddProjectMemberInput {
  projectId: string;
  userId: string;
  role: ProjectRole;
  actorId: string;
}

export interface ChangeProjectMemberRoleInput {
  projectId: string;
  memberId: string;
  role: ProjectRole;
  expectedRole: ProjectRole;
  actorId: string;
}

export interface RemoveProjectMemberInput {
  projectId: string;
  memberId: string;
  expectedRole: ProjectRole;
  actorId: string;
}

export async function listProjectMembers(
  projectId: string,
): Promise<ProjectMemberRow[]> {
  const rows = await db()
    .select({
      memberId: projectMembers.id,
      userId: projectMembers.userId,
      name: users.name,
      email: users.email,
      role: projectMembers.role,
      createdAt: projectMembers.createdAt,
      addedBy: projectMembers.addedBy,
      managedByProvider: projectMembers.managedByProvider,
    })
    .from(projectMembers)
    .innerJoin(users, eq(users.id, projectMembers.userId))
    .where(eq(projectMembers.projectId, projectId))
    .orderBy(asc(projectMembers.createdAt));

  const authConfig = loadAuthConfig();

  return rows.map((row) => {
    const provider = row.managedByProvider
      ? findProviderById(authConfig, row.managedByProvider)
      : undefined;

    return {
      ...row,
      managedByProviderName: provider?.name ?? row.managedByProvider,
      isIdpManaged: isSyncOnLoginProvider(authConfig, row.managedByProvider),
    };
  });
}

export async function searchMemberCandidates(
  projectId: string,
  q: string,
  limit = 10,
): Promise<MemberCandidate[]> {
  const existingMemberRows = await db()
    .select({ userId: projectMembers.userId })
    .from(projectMembers)
    .where(eq(projectMembers.projectId, projectId));

  const existingUserIds = existingMemberRows.map((r) => r.userId);

  const pattern = `%${q}%`;

  let query = db()
    .select({ id: users.id, name: users.name, email: users.email })
    .from(users)
    .where(
      and(
        existingUserIds.length > 0
          ? notInArray(users.id, existingUserIds)
          : undefined,
        or(ilike(users.email, pattern), ilike(users.name, pattern)),
      ),
    )
    .limit(limit)
    .$dynamic();

  return query;
}

export async function addProjectMember(
  input: AddProjectMemberInput,
): Promise<{ memberId: string }> {
  const { projectId, userId, role, actorId } = input;

  const existing = await db()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.id, userId));

  if (existing.length === 0) {
    throw new MaisterError("PRECONDITION", "User not found");
  }

  const memberId = randomUUID();

  try {
    await db().insert(projectMembers).values({
      id: memberId,
      projectId,
      userId,
      role,
      addedBy: actorId,
    });
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new MaisterError("CONFLICT", "User is already a member");
    }

    throw err;
  }

  log.info(
    { projectId, userId, actorId, action: "addProjectMember" },
    "member added",
  );

  return { memberId };
}

export async function changeProjectMemberRole(
  input: ChangeProjectMemberRoleInput,
): Promise<void> {
  const { projectId, memberId, role, expectedRole, actorId } = input;

  // Optimistic CAS: the update only lands when the row still holds the role the
  // caller observed in the roster. A concurrent role-change (or remove) shifts
  // the row off `expectedRole`, so this matches 0 rows and surfaces as CONFLICT
  // instead of silently clobbering the other admin's write.
  await db().transaction(async (tx) => {
    const existing = await tx
      .select({
        id: projectMembers.id,
        managedByProvider: projectMembers.managedByProvider,
      })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.id, memberId),
          eq(projectMembers.projectId, projectId),
        ),
      )
      .for("update");

    if (
      existing[0] &&
      isActiveSyncOnLoginProvider(existing[0].managedByProvider)
    ) {
      log.warn(
        {
          projectId,
          memberId,
          managedByProvider: existing[0].managedByProvider,
          reason: "project_member_idp_managed",
        },
        "[project-members.changeProjectMemberRole] refused IdP-managed membership edit",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Project membership is managed by an active identity provider",
        {
          details: {
            reason:
              "project_member_idp_managed" satisfies ProjectMemberErrorReason,
          },
        },
      );
    }

    const updated = await tx
      .update(projectMembers)
      .set({
        role,
        managedByProvider: null,
        updatedBy: actorId,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(projectMembers.id, memberId),
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.role, expectedRole),
        ),
      )
      .returning({ userId: projectMembers.userId });

    if (updated.length === 0) {
      throw new MaisterError(
        "CONFLICT",
        "Member not found or changed concurrently",
      );
    }

    if (role === "viewer") {
      await cancelClarificationsForRecipientWithoutProjectAccess(
        tx as unknown as ReturnType<typeof getDb>,
        updated[0].userId,
        projectId,
      );
    }
  });

  log.info(
    { projectId, memberId, actorId, action: "changeProjectMemberRole", role },
    "member role changed",
  );
}

export async function removeProjectMember(
  input: RemoveProjectMemberInput,
): Promise<void> {
  const { projectId, memberId, expectedRole, actorId } = input;

  // Optimistic CAS: only delete the row the caller observed. If another admin
  // re-roled or removed it first, the role predicate matches 0 rows and we
  // surface CONFLICT rather than silently dropping a row that changed underneath.
  await db().transaction(async (tx) => {
    const existing = await tx
      .select({
        id: projectMembers.id,
        managedByProvider: projectMembers.managedByProvider,
      })
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.id, memberId),
          eq(projectMembers.projectId, projectId),
        ),
      )
      .for("update");

    if (
      existing[0] &&
      isActiveSyncOnLoginProvider(existing[0].managedByProvider)
    ) {
      log.warn(
        {
          projectId,
          memberId,
          managedByProvider: existing[0].managedByProvider,
          reason: "project_member_idp_managed",
        },
        "[project-members.removeProjectMember] refused IdP-managed membership removal",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Project membership is managed by an active identity provider",
        {
          details: {
            reason:
              "project_member_idp_managed" satisfies ProjectMemberErrorReason,
          },
        },
      );
    }

    const removed = await tx
      .delete(projectMembers)
      .where(
        and(
          eq(projectMembers.id, memberId),
          eq(projectMembers.projectId, projectId),
          eq(projectMembers.role, expectedRole),
        ),
      )
      .returning({ userId: projectMembers.userId });

    if (removed.length === 0) {
      throw new MaisterError(
        "CONFLICT",
        "Member not found or changed concurrently",
      );
    }

    await cancelClarificationsForRecipientWithoutProjectAccess(
      tx as unknown as ReturnType<typeof getDb>,
      removed[0].userId,
      projectId,
    );
  });

  log.info(
    { projectId, memberId, actorId, action: "removeProjectMember" },
    "member removed",
  );
}
