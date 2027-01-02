import "server-only";

import type {
  ChangeContext,
  ChangeDraft,
  ChangeReceipt,
  PromotionChange,
} from "./change-contract";
import type {
  VaultAccess,
  VaultRevision,
} from "@/lib/agent-memory-vault/store";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { and, eq, sql } from "drizzle-orm";
import pino from "pino";

import { concealUnavailable } from "./access";
import { reviewedNotePath } from "./change-contract";
import { assertChangeOriginAvailable } from "./change-origin";
import { conversationRefusal } from "./http-errors";
import { vaultInput } from "./vault-change";
import {
  projectVaultReviewPreview,
  reviewedVaultPrincipalPrefix,
} from "@/lib/agent-memory-vault/project-access";
import {
  authorizePromotionNote,
  parseMemoryPromotion,
  promoteMemoryInTransaction,
} from "@/lib/agent-memory-vault/promotion";
import {
  loadActiveHeads,
  readVaultPayload,
  readVaultRevision,
} from "@/lib/agent-memory-vault/store";
import { requireProjectActionForUser } from "@/lib/authz";
import {
  assertBrainSchemaApplied,
  assertProjectBrainEnabled,
} from "@/lib/brain/guard";
import { authorizeKnowledge } from "@/lib/brain/knowledge-access";
import { lockKnowledgeWriteConsumer } from "@/lib/brain/knowledge-disclosure";
import { getKnowledgeProposal } from "@/lib/brain/knowledge-proposal-read";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { getBrainProposal } from "@/lib/brain/proposals";
import {
  agentMemoryOperations as operations,
  agentMemoryProposals as proposals,
} from "@/lib/db/schema";
import { redactUntrustedRepairText } from "@/lib/flows/graph/repair-feedback";

const log = pino({
  name: "conversation-promotion",
  level: process.env.LOG_LEVEL ?? "info",
});

async function promotionAccess(tx: ExecutionDbTransaction, ctx: ChangeContext) {
  const principal = { kind: "user" as const, userId: ctx.userId };
  await assertBrainSchemaApplied(tx);
  await lockKnowledgeWriteConsumer(tx, principal);
  const access = await projectVaultReviewPreview(tx, vaultInput(ctx));
  if (!access) throw conversationRefusal("base_revision_stale");
  await requireProjectActionForUser(
    ctx.userId,
    ctx.projectId,
    "writeBrain",
    tx,
  );
  await assertProjectBrainEnabled(tx, ctx.projectId);
  await authorizeKnowledge(
    tx,
    principal,
    { kind: "project", projectId: ctx.projectId },
    "knowledge:propose",
  );
  return { access, principal };
}

/** The destination carries this precise revision as a recursive ACL witness.
 * A restriction that witness cannot reproduce must not be silently dropped. */
async function approvedWording(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  access: VaultAccess,
  revision: VaultRevision,
): Promise<string> {
  const witness = await authorizePromotionNote(
    tx,
    access,
    { kind: "user", userId: ctx.userId },
    revision,
  ).catch(concealUnavailable);
  if (!revision.operationId) throw conversationRefusal("source_not_exportable");
  const [approval] = await tx
    .select({ id: proposals.id, principal: operations.principalKey })
    .from(proposals)
    .innerJoin(operations, eq(operations.id, proposals.operationId))
    .where(
      and(
        eq(proposals.vaultId, access.vaultId),
        eq(proposals.state, "accepted"),
        eq(proposals.appliedOperationId, revision.operationId),
      ),
    )
    .for("share");
  if (!approval) throw conversationRefusal("source_not_exportable");
  if (approval.principal.startsWith(reviewedVaultPrincipalPrefix)) {
    if (approval.principal !== access.principalKey)
      throw conversationRefusal("conversation_resource_not_found");
    await assertChangeOriginAvailable(tx, "vault", approval.id, {
      required: true,
      reviewerId: ctx.userId,
    });
  }
  for (const restriction of ctx.restrictions) {
    // A discussion opened from this note also carries the destination's own witness.
    if (isDeepStrictEqual(restriction, witness)) continue;
    if (
      restriction.kind === "project_context" &&
      revision.sourceProjectIds.includes(restriction.projectId)
    )
      continue;
    if (
      !revision.sourceRestrictions.some((source) =>
        isDeepStrictEqual(source, restriction),
      )
    ) {
      log.warn(
        { reason: "source_not_exportable", kind: restriction.kind },
        "[FIX] Withheld promotion with an uncovered source",
      );
      throw conversationRefusal("source_not_exportable");
    }
  }
  const wording = await readVaultPayload(tx, revision);
  if (
    !wording.trim() ||
    createHash("sha256").update(wording).digest("hex") !==
      revision.contentSha256 ||
    [wording, revision.path.slice("/memories/".length)].some(
      (value) =>
        redactUntrustedRepairText(value) !== value ||
        value.includes(ctx.conversationId) ||
        value.includes(ctx.turnId),
    )
  )
    throw conversationRefusal("source_not_exportable");
  return wording;
}

async function promotionDraft(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: PromotionChange,
) {
  const { access, principal } = await promotionAccess(tx, ctx);
  const path = reviewedNotePath(intent.path);
  const current = (await loadActiveHeads(tx, access.vaultId)).find(
    ({ revision }) => revision.path === path,
  )?.revision;
  if (
    !current ||
    current.id !== intent.base.revisionId ||
    current.noteId !== intent.base.noteId ||
    current.contentSha256 !== intent.base.contentSha256
  )
    throw conversationRefusal("base_revision_stale");
  const wording = await approvedWording(tx, ctx, access, current);
  if (wording.length > (intent.destination === "knowledge_add" ? 32000 : 65536))
    throw conversationRefusal("source_not_exportable");
  return { access, principal, path, wording };
}

export async function previewPromotionChange(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: PromotionChange,
): Promise<ChangeDraft> {
  const { wording } = await promotionDraft(tx, ctx, intent);
  return {
    destination: intent.destination,
    audience: "project_brain",
    before: null,
    after: wording,
    limitations: [
      intent.destination === "brain"
        ? "state_review_only"
        : "publication_after_review",
    ],
  };
}

export async function applyPromotionChange(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  intent: PromotionChange,
  operationKey: string,
): Promise<ChangeReceipt> {
  const { access, principal, path } = await promotionDraft(tx, ctx, intent);
  const request = parseMemoryPromotion({
    path,
    ifRevisionId: intent.base.revisionId,
    ifHash: intent.base.contentSha256,
    requestKey: operationKey,
    target: {
      kind: intent.destination === "brain" ? "brain" : "knowledge",
      ownerKind: "project",
      ownerId: ctx.projectId,
    },
  });
  const { operationId, proposalId } = await promoteMemoryInTransaction(
    tx,
    principal,
    request,
    async () => access,
  );
  // A fresh private receipt cannot adopt another export's authority. Native
  // Knowledge coalesces identical drafts even under different submission keys.
  const duplicate = await tx.execute(sql`
    SELECT 1 FROM agent_memory_promotions
    WHERE proposal_id=${proposalId} AND operation_id<>${operationId} LIMIT 1`);
  if (duplicate.rows.length) throw conversationRefusal("base_revision_stale");
  log.info(
    { destination: intent.destination, state: "pending" },
    "Prepared a reviewed promotion proposal",
  );
  return {
    destination: intent.destination,
    id: proposalId,
    state: "pending",
    revision: null,
  };
}

/** A later edited head cannot change the exact promoted revision or prove publication. */
export async function readPromotionChangeReceipt(
  tx: ExecutionDbTransaction,
  ctx: ChangeContext,
  id: string,
): Promise<ChangeReceipt> {
  const { access, principal } = await promotionAccess(tx, ctx);
  const [source] = (
    await tx.execute<{
      kind: string;
      note_id: string;
      revision_id: string;
    }>(sql`
    SELECT b.kind,p.note_id,p.revision_id FROM agent_memory_promotions p
      JOIN agent_memory_operations op ON op.id=p.operation_id
      JOIN brain_proposals b ON b.id=p.proposal_id
    WHERE p.proposal_id=${id} AND p.vault_id=${access.vaultId} AND op.principal_key=${access.principalKey}
      AND b.project_id=${ctx.projectId} AND b.kind IN ('state','knowledge_add')`)
  ).rows;
  if (!source) throw conversationRefusal("conversation_resource_not_found");
  const revision = await readVaultRevision(
    tx,
    access.vaultId,
    source.note_id,
    source.revision_id,
  );
  const wording = await approvedWording(tx, ctx, access, revision);
  if (source.kind === "state") {
    const proposal = await getBrainProposal(tx, ctx.projectId, id, {
      type: "user",
      id: ctx.userId,
    });
    return { id, destination: "brain", state: proposal.status, revision: null };
  }
  const proposal = await getKnowledgeProposal(tx, principal, id, {
    historyRead: true,
  });
  if (proposal.status !== "accepted")
    return {
      id,
      destination: "knowledge_add",
      state: proposal.status,
      revision: null,
    };
  if (!proposal.acceptedRecordId || !proposal.acceptedRecordRevision)
    throw conversationRefusal("conversation_resource_not_found");
  const record = await getKnowledgeRecord(tx, principal, {
    recordId: proposal.acceptedRecordId,
    revision: proposal.acceptedRecordRevision,
  });
  if (record.assertion !== wording)
    throw conversationRefusal("conversation_resource_not_found");
  log.info(
    { destination: "knowledge_add", revision: record.revision },
    "Verified published project knowledge revision",
  );
  return {
    id,
    destination: "knowledge_add",
    state: "applied",
    revision: String(record.revision),
  };
}
