import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { Owner } from "@/lib/company/types";
import type { SqlTransaction } from "@/lib/db/sql-types";
import type { KnowledgeAttribution } from "./record-types";

import { sql } from "drizzle-orm";

import { MaisterError } from "@/lib/errors";

export type KnowledgeUserIdentity = Readonly<{
  kind: "user";
  user: SessionUser;
  boundProjectId: string | null;
  suppressVaultSources?: true;
  ownerGrantsOnly?: true;
  actor: KnowledgeAttribution & {
    kind: "user";
    id: string;
    runId: null;
    attemptId: null;
  };
}>;

export function knowledgeOwner(row: Readonly<Record<string, unknown>>): Owner {
  if (typeof row.company_id === "string" && row.project_id === null)
    return { kind: "company", companyId: row.company_id };
  if (typeof row.project_id === "string" && row.company_id === null)
    return { kind: "project", projectId: row.project_id };
  throw new MaisterError("CONFIG", "Knowledge ownership is invalid");
}

export async function resolveCurrentKnowledgeUser(
  tx: SqlTransaction,
  userId: string,
): Promise<KnowledgeUserIdentity> {
  const user = (
    await tx.execute(
      sql`SELECT id,role,account_status AS "accountStatus",must_change_password AS "mustChangePassword" FROM users WHERE id=${userId} FOR SHARE`,
    )
  ).rows[0] as unknown as SessionUser | undefined;

  if (!user)
    throw new MaisterError(
      "UNAUTHENTICATED",
      "Current knowledge principal is unavailable",
    );
  if (user.accountStatus !== "active")
    throw new MaisterError(
      "ACCOUNT_INACTIVE",
      "Current knowledge principal is inactive",
    );
  if (user.mustChangePassword)
    throw new MaisterError(
      "PASSWORD_CHANGE_REQUIRED",
      "Change the password before using knowledge",
    );

  return {
    kind: "user",
    user,
    boundProjectId: null,
    actor: { kind: "user", id: user.id, runId: null, attemptId: null },
  };
}
