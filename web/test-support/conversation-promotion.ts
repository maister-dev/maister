import type { PromotionChange } from "@/lib/agent-conversations/change-contract";
import type { StartedPostgresTestDb } from "./pg-container";
import type { seedReviewableTurn } from "./conversation-changes";

import { randomUUID } from "node:crypto";

import {
  confirmProjectAgentChange,
  previewProjectAgentChange,
} from "@/lib/agent-conversations/changes";
import { decideVaultProposal } from "@/lib/agent-memory-vault/review";

/** Start at the independently reviewed vault revision, before any Brain request. */
export async function seedPromotionSource(
  database: StartedPostgresTestDb,
  seed: Awaited<ReturnType<typeof seedReviewableTurn>>,
) {
  const { db, pool } = database;
  const { owner, sourceHandles } = seed;
  const path = "release.md";
  const wording =
    "Check the exact release manifest before deploying to production.";
  await pool.query("UPDATE projects SET brain_enabled=true WHERE id=$1", [
    owner.projectId,
  ]);
  const lesson = {
    action: "vault_create" as const,
    path,
    base: null,
    body: wording,
    rationale: "Review the release convention.",
    sourceHandles,
  };
  const { proof } = await previewProjectAgentChange(db, owner, lesson);
  const { receipt } = await confirmProjectAgentChange(db, owner, randomUUID(), {
    intent: lesson,
    proof,
  });
  if (receipt.state !== "pending")
    throw new Error("Expected review of the proposed lesson");
  const applied = await decideVaultProposal(db, {
    proposalId: receipt.id,
    decision: "accept",
    userId: owner.userId,
    expectedVersion: 1,
    requestKey: randomUUID(),
  });
  const [base] = (
    await pool.query<PromotionChange["base"]>(
      'SELECT note_id AS "noteId",id AS "revisionId",content_sha256 AS "contentSha256" FROM agent_memory_revisions WHERE operation_id=$1',
      [applied.operationId],
    )
  ).rows;
  if (!base) throw new Error("Expected the approved revision witness");
  const intent: PromotionChange = {
    action: "promote",
    base,
    path,
    destination: "knowledge_add",
    sourceHandles,
    rationale: "Share the approved convention across project agents.",
  };
  return { intent, wording };
}
