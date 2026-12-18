import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { eq, isNotNull, sql } from "drizzle-orm";

import { projectTokens, users } from "@/lib/db/schema";
import { classifyPublicCredential } from "@/lib/tokens/verify";
import { tokenHasScope } from "@/lib/tokens/scopes";
import { isPasswordChangeEnforced } from "@/lib/authz";

export async function lockNotificationAuthority(
  tx: Db,
  owner: string,
  issuer: string | null,
  purpose: "attention" | "reference",
): Promise<boolean> {
  if (issuer) {
    const [token] = await tx
      .select()
      .from(projectTokens)
      .where(eq(projectTokens.id, issuer))
      .for("share");

    if (
      !token ||
      token.revoked_at ||
      (token.expires_at && token.expires_at <= new Date()) ||
      classifyPublicCredential(token) !== "P" ||
      token.owner_user_id !== owner ||
      !tokenHasScope(token.scopes, "notifications:subscriptions") ||
      (purpose === "reference" &&
        !token.scopes.includes("notifications:events"))
    )
      return false;
  } else if (purpose === "reference") return false;
  const [user] = await tx
    .select({
      accountStatus: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
      hasLocalPassword: isNotNull(users.passwordHash).mapWith(Boolean),
    })
    .from(users)
    .where(eq(users.id, owner))
    .for("share");

  return user?.accountStatus === "active" && !isPasswordChangeEnforced(user);
}

// A row lock on the delivery may have waited behind another worker. Lock
// the granting rows, then evaluate visibility in a fresh statement snapshot.
export async function lockNotificationSource(
  tx: Db,
  delivery: string,
  owner: string,
  issuer: string | null,
): Promise<boolean> {
  const [row] = (
    await tx.execute(sql`SELECT purpose,source_reference->>'projectId' AS project,
    source_reference->>'resourceId' AS resource FROM notification_delivery_receipts
    WHERE delivery_id=${delivery} AND owner_user_id=${owner}`)
  ).rows;

  if (!row) return false;
  if (row.purpose === "attention") return true;
  if (!issuer) return false;
  if (row.project) {
    await tx.execute(
      sql`SELECT id FROM projects WHERE id=${row.project} FOR SHARE`,
    );
    await tx.execute(
      sql`SELECT id FROM project_members WHERE project_id=${row.project} AND user_id=${owner} FOR SHARE`,
    );
  } else {
    await tx.execute(sql`SELECT i.id FROM space_initiatives i JOIN spaces s ON s.id=i.space_id
      JOIN space_members m ON m.space_id=s.id AND m.user_id=${owner} WHERE i.id=${row.resource} FOR SHARE OF i,s,m`);
    await tx.execute(sql`SELECT sp.project_id FROM space_initiative_tasks l JOIN space_initiatives i ON i.id=l.initiative_id
      JOIN space_projects sp ON sp.space_id=i.space_id AND sp.project_id=l.project_id
      WHERE i.id=${row.resource} ORDER BY sp.project_id FOR SHARE OF l,sp`);
    // An agreement can cite a repository outside the projects receiving tasks.
    // Lock exactly the project and membership sources used by notification_reference_target.
    const sources = sql`WITH agreement AS (
      SELECT a.participating_project_ids, r.visibility_refs
      FROM space_initiatives i JOIN space_agreement_revisions a
        ON a.initiative_id=i.id AND a.agreement_revision=i.current_agreement_revision
      JOIN space_proposal_revisions r ON r.proposal_id=a.proposal_id AND r.revision=a.proposal_revision
      WHERE i.id=${row.resource}
    )
    SELECT jsonb_array_elements_text(participating_project_ids) FROM agreement
    UNION SELECT ref->>'projectId' FROM agreement, jsonb_array_elements(visibility_refs) refs(ref)`;

    await tx.execute(
      sql`SELECT id FROM projects WHERE id IN (${sources}) ORDER BY id FOR SHARE`,
    );
    await tx.execute(sql`SELECT id FROM project_members WHERE user_id=${owner}
      AND project_id IN (${sources}) ORDER BY project_id FOR SHARE`);
  }
  const result =
    await tx.execute(sql`SELECT 1 FROM notification_delivery_receipts
    WHERE delivery_id=${delivery} AND source_reference->>'issuer'=${issuer}
      AND notification_reference_target(${owner},${issuer},event_type,source_reference) IS NOT NULL`);

  return result.rows.length === 1;
}
