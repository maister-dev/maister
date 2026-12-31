import "server-only";

import { assertChangeOriginAvailable } from "@/lib/agent-conversations/change-origin";
import { reviewedVaultPrincipalPrefix } from "@/lib/agent-memory-vault/reviewed-principal";

import type { SqlTransaction } from "@/lib/db/sql-types";
import type { Db } from "@/lib/execution-host/db";

import { sql, type SQL } from "drizzle-orm";

import { unavailableKnowledgeReference } from "./knowledge-reference-error";

function hasWebAuthorityReaders(tx: SqlTransaction): tx is Db {
  return "select" in tx && "transaction" in tx;
}

/** A conversation-origin proposal can depend on an earlier, independently
 * reviewed vault change. Recheck both exports without showing a private thread. */
export async function assertPromotionSources(
  tx: SqlTransaction,
  destination: "brain" | "knowledge_add",
  proposalId: string,
  reviewerId: string | null,
  restrictions: unknown,
): Promise<void> {
  if (
    !Array.isArray(restrictions) ||
    !restrictions.some(
      (ref: unknown) =>
        typeof ref === "object" &&
        ref !== null &&
        "kind" in ref &&
        ref.kind === "agent_vault_revision_v1",
    )
  )
    return;
  await assertVaultPromotionOrigins(tx, destination, proposalId, reviewerId);
}

/** Only reviewed promotions or their reviewed source approvals need private-origin checks. */
export function reviewedVaultPromotionOriginsSql(): SQL {
  return sql`
    SELECT promotion.proposal_id, starts_with(op.principal_key,${reviewedVaultPrincipalPrefix}) AS promoted,
      CASE WHEN starts_with(original.principal_key,${reviewedVaultPrincipalPrefix}) THEN approval.id END AS approval_id
    FROM agent_memory_promotions promotion
    JOIN agent_memory_operations op ON op.id=promotion.operation_id
    JOIN agent_memory_revisions r ON r.id=promotion.revision_id AND r.vault_id=promotion.vault_id
    LEFT JOIN agent_memory_proposals approval ON approval.applied_operation_id=r.operation_id AND approval.vault_id=r.vault_id
    LEFT JOIN agent_memory_operations original ON original.id=approval.operation_id
    WHERE (starts_with(op.principal_key,${reviewedVaultPrincipalPrefix})
        OR starts_with(original.principal_key,${reviewedVaultPrincipalPrefix}))
  `;
}

export async function assertVaultPromotionOrigins(
  tx: SqlTransaction,
  destination: "brain" | "knowledge_add",
  proposalId: string,
  reviewerId: string | null,
): Promise<void> {
  const [origin] = (
    await tx.execute(sql`
    SELECT * FROM (${reviewedVaultPromotionOriginsSql()}) origin
    WHERE origin.proposal_id=${proposalId}
    ORDER BY promoted DESC LIMIT 1
  `)
  ).rows;
  if (!origin) return;
  if (!reviewerId || !hasWebAuthorityReaders(tx))
    throw unavailableKnowledgeReference();
  const input = { required: true, reviewerId };
  if (typeof origin.approval_id === "string")
    await assertChangeOriginAvailable(tx, "vault", origin.approval_id, input);
  if (origin.promoted)
    await assertChangeOriginAvailable(tx, destination, proposalId, input);
}
