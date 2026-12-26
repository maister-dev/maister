import "server-only";

import type { ProjectAction } from "@/lib/authz";
import type { SqlTransaction } from "@/lib/db/sql-types";

import { sql } from "drizzle-orm";

import { isPasswordChangeEnforced, projectRolesForActions } from "@/lib/authz";

type Connection = SqlTransaction;

/** Lock actor, project and required membership for the action's transaction. */
async function lockProjectGrant(
  db: Connection,
  projectId: string,
  userId: string,
  actions: readonly ProjectAction[],
  availability: ReturnType<typeof sql>,
  rowLocks = sql`FOR SHARE OF u,p`,
): Promise<boolean> {
  const { rows: [actor] } =
    await db.execute(sql`SELECT u.role, u.must_change_password,
      u.password_hash IS NOT NULL AS has_local_password
    FROM users u JOIN projects p ON p.id=${projectId}
    WHERE u.id=${userId} AND u.account_status='active'
    AND ${availability} ${rowLocks}`);

  if (!actor || typeof actor.must_change_password !== "boolean" ||
      typeof actor.has_local_password !== "boolean" ||
      isPasswordChangeEnforced({
        mustChangePassword: actor.must_change_password,
        hasLocalPassword: actor.has_local_password,
      })) return false;
  if (actor.role === "admin") return true;
  const roles = projectRolesForActions(actions);
  const membership = await db.execute(sql`SELECT id FROM project_members
    WHERE project_id=${projectId} AND user_id=${userId} AND role IN ${roles} FOR SHARE`);

  return membership.rows.length > 0;
}

export function lockProjectReadGrant(
  db: Connection,
  projectId: string,
  userId: string,
): Promise<boolean> {
  return lockProjectGrant(db, projectId, userId, ["readBoard"], sql`TRUE`);
}

export function lockProjectRepositoryReadGrant(
  db: Connection,
  projectId: string,
  userId: string,
): Promise<boolean> {
  return lockProjectGrant(db, projectId, userId, ["readRepoFiles"], sql`TRUE`);
}

/** Recovering retained work is permitted even after project archival. */
export function lockProjectRecoveryGrant(
  db: Connection,
  projectId: string,
  userId: string,
): Promise<boolean> {
  return lockProjectGrant(db, projectId, userId, ["recoverRun"], sql`TRUE`);
}

export function lockProjectWriteGrant(
  db: Connection,
  projectId: string,
  userId: string,
  actions: readonly ProjectAction[],
): Promise<boolean> {
  return lockProjectGrant(
    db,
    projectId,
    userId,
    actions,
    sql`p.archived_at IS NULL`,
  );
}

/** Settings edits update the project itself. Never upgrade a shared grant lock. */
export function lockProjectSettingsGrant(
  db: Connection,
  projectId: string,
  userId: string,
): Promise<boolean> {
  return lockProjectGrant(
    db,
    projectId,
    userId,
    ["editSettings"],
    sql`p.archived_at IS NULL`,
    sql`FOR SHARE OF u FOR UPDATE OF p`,
  );
}
