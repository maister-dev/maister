import "server-only";

import type { ProjectAction } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";
import type { PublicCredential } from "./verify";

import { and, eq, isNotNull } from "drizzle-orm";

import { classifyPublicCredential } from "./verify";
import { tokenHasScope } from "./scopes";

import { isPasswordChangeEnforced, projectRolesForActions } from "@/lib/authz";
import {
  projectMembers,
  projects,
  projectTokens,
  users,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

export type PublicIssuer = Readonly<{
  tokenId: string;
  kind: PublicCredential;
  ownerUserId: string | null;
}>;

function deny(): never {
  throw new MaisterError("UNAUTHORIZED", "Project access unavailable", {
    details: { reason: "public_project_grant_changed" },
  });
}

/** Recheck at the effect or receipt boundary. Keep these locks until commit. */
export async function lockPublicProjectAuthority(
  tx: Db,
  issuer: PublicIssuer,
  projectId: string,
  scopes: readonly string[],
  actions: readonly ProjectAction[],
): Promise<void> {
  const [token] = await tx
    .select()
    .from(projectTokens)
    .where(eq(projectTokens.id, issuer.tokenId))
    .for("share");

  if (
    !token ||
    token.revoked_at ||
    classifyPublicCredential(token) !== issuer.kind ||
    token.owner_user_id !== issuer.ownerUserId ||
    !projectId ||
    (issuer.kind !== "P" && token.project_id !== projectId) ||
    scopes.some((scope) => !tokenHasScope(token.scopes, scope))
  )
    deny();
  // Task and Flow carrier creation also advance projects.next_task_number.
  // Take the allocator's lock up front so competing receipts never upgrade
  // two shared locks while one waits on the other's unique operation key.
  const allocatesTask =
    actions.includes("createTask") ||
    actions.includes("launchRun") ||
    actions.includes("editSettings");
  const [project] = await tx
    .select({ archivedAt: projects.archivedAt })
    .from(projects)
    .where(eq(projects.id, projectId))
    .for(allocatesTask ? "no key update" : "share");

  if (!project || project.archivedAt) deny();
  if (issuer.kind !== "S") {
    if (!issuer.ownerUserId) deny();
    const [user] = await tx
      .select({
        role: users.role,
        accountStatus: users.accountStatus,
        mustChangePassword: users.mustChangePassword,
        hasLocalPassword: isNotNull(users.passwordHash).mapWith(Boolean),
      })
      .from(users)
      .where(eq(users.id, issuer.ownerUserId))
      .for("share");

    if (
      !user ||
      user.accountStatus !== "active" ||
      isPasswordChangeEnforced(user)
    )
      deny();
    if (user.role !== "admin") {
      const [membership] = await tx
        .select({ role: projectMembers.role })
        .from(projectMembers)
        .where(
          and(
            eq(projectMembers.projectId, projectId),
            eq(projectMembers.userId, issuer.ownerUserId),
          ),
        )
        .for("share");

      if (
        !membership ||
        !projectRolesForActions(actions).includes(membership.role)
      )
        deny();
    }
  }
  if (token.expires_at && token.expires_at.getTime() <= Date.now()) deny();
}
