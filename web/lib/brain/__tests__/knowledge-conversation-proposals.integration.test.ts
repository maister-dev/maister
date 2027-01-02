import { randomUUID } from "node:crypto";

import { afterEach, beforeEach, expect, it, vi } from "vitest";

import {
  confirmProjectAgentChange,
  previewProjectAgentChange,
} from "@/lib/agent-conversations/changes";
import { reviewedNotePath } from "@/lib/agent-conversations/change-contract";
import { prepareHumanProjectVault } from "@/lib/agent-memory-vault/project-access";
import {
  parseMemoryPromotion,
  promoteMemory,
} from "@/lib/agent-memory-vault/promotion";
import { readProposalReviewCounter } from "@/lib/queries/knowledge-memory-reviews";
import { listKnowledgeProposals } from "@/lib/brain/knowledge-proposal-read";
import { issueAgentRunToken } from "@/lib/agents/tokens";
import { issueUserAccessToken } from "@/lib/tokens/issue";
import { seedReviewableTurn } from "@/test-support/conversation-changes";
import { seedPromotionSource } from "@/test-support/conversation-promotion";
import { commitConversationWrite } from "@/test-support/project-agent-conversation";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { withSelectedHostCase } from "@/test-support/selected-host-case";

beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
});

afterEach(() => {
  vi.unstubAllEnvs();
});

it("listKnowledgeProposals conceals revoked conversation-origin promotions without cursor leaks and denies non-user tokens", async () => {
  await withSelectedHostCase(
    "knowledge_conv_proposals",
    async ({ database }) => {
      const seed = await seedReviewableTurn(database);
      const { db, owner, userId, projectId, agentId, hitlId } = seed;
      const { pool } = database;
      const promote = async (actor: typeof owner, path: string) => {
        const { intent } = await seedPromotionSource(
          database,
          { ...seed, owner: actor },
          path,
        );
        const { proof } = await previewProjectAgentChange(db, actor, intent);
        const { receipt } = await confirmProjectAgentChange(
          db,
          actor,
          randomUUID(),
          { intent, proof },
        );

        expect(receipt.destination).toBe("knowledge_add");
        return receipt.id;
      };
      const older = await promote(owner, "release-gate.md");
      const newer = await promote(await seed.openThread(), "manifest.md");
      const reviewer = { kind: "user" as const, userId };
      const listFor = (
        principal: Parameters<typeof listKnowledgeProposals>[1],
        cursor?: string,
      ) =>
        listKnowledgeProposals(db, principal, {
          owner: { kind: "project", projectId },
          status: "pending",
          limit: 1,
          cursor,
        });

      const first = await listFor(reviewer);
      expect(first.items.map((item) => item.id)).toEqual([newer]);
      if (!first.nextCursor)
        throw new Error("Expected a second authorized proposal");
      const second = await listFor(reviewer, first.nextCursor);
      expect(second.items.map((item) => item.id)).toEqual([older]);
      expect(second.nextCursor).toBeNull();

      // Non-user API tokens (personal_read PAT and agent run token) must NOT see
      // conversation-origin proposals or get a leaking nextCursor.
      const pat = await issueUserAccessToken(
        { ownerUserId: userId, name: "Read token", scopes: ["knowledge:read"] },
        db,
      );
      const ordinaryRunId = randomUUID();

      await pool.query(
        `INSERT INTO runs(id,project_id,agent_id,run_kind,status,flow_version,flow_revision,isolation_capture_version,isolation_decisions,
           source_agent_id,agent_activity_snapshot,launched_at,activity_sort_at,activity_timestamp_provenance,knowledge_access)
         SELECT $1,$2,$3,'agent','Running','agent','manual',isolation_capture_version,isolation_decisions,
           source_agent_id,agent_activity_snapshot,now(),now(),'launch',
           '{"schemaVersion":2,"state":"complete","generation":1,"restrictions":[]}'::jsonb
         FROM runs WHERE id=$4`,
        [ordinaryRunId, projectId, agentId, owner.turnId],
      );
      const runToken = await issueAgentRunToken({
        projectId,
        agentId,
        runId: ordinaryRunId,
        db,
      });

      for (const tokenPrincipal of [
        { kind: "personal_read" as const, userId, tokenId: pat.tokenId },
        { kind: "token" as const, tokenId: runToken.tokenId },
      ]) {
        await expect(listFor(tokenPrincipal)).rejects.toMatchObject({
          code: "UNAUTHORIZED",
        });
      }

      const dropOrigin = (origin: typeof owner) =>
        commitConversationWrite(database, async (client) => {
          await client.query("DELETE FROM runs WHERE id=$1", [origin.turnId]);
          await client.query(
            "DELETE FROM project_agent_conversations WHERE id=$1",
            [origin.conversationId],
          );
        });
      // The inaccessible lookahead cannot leak a continuation.
      await dropOrigin(owner);
      const partial = await listFor(reviewer);
      expect(partial.items.map((item) => item.id)).toEqual([newer]);
      expect(partial.nextCursor).toBeNull();
      expect(await listFor(reviewer, first.nextCursor)).toEqual({
        items: [],
        nextCursor: null,
      });

      // Eight full batches of two unavailable rows must not truncate older visible work.
      const batchOwner = await seed.openThread();
      const { intent } = await seedPromotionSource(database, {
        ...seed,
        owner: batchOwner,
      });
      const prepare = prepareHumanProjectVault({
        userId,
        slug: seed.anchor.primary.slug,
        agentId,
        action: "editSettings",
      });
      // Ordinary promotions still depend on the reviewed source approval.
      for (let i = 0; i < 16; i++) {
        await promoteMemory(
          db,
          reviewer,
          parseMemoryPromotion({
              title: `Release check ${i + 1}`,
            path: reviewedNotePath(intent.path),
            ifRevisionId: intent.base.revisionId,
            ifHash: intent.base.contentSha256,
            requestKey: randomUUID(),
            target: {
              kind: "knowledge",
              ownerKind: "project",
              ownerId: projectId,
            },
          }),
          prepare,
        );
      }
      expect((await readProposalReviewCounter(db, userId)).reviews).toBe(17);
      await dropOrigin(batchOwner);
      expect((await readProposalReviewCounter(db, userId)).reviews).toBe(1);
      const scanned = await listFor(reviewer);
      expect(scanned.items).toEqual([]);
      if (!scanned.nextCursor)
        throw new Error("Expected a scan-budget continuation");
      expect(await listFor(reviewer, scanned.nextCursor)).toEqual(partial);

      // Replaying the same cursor must revalidate its remaining HITL dependency.
      await pool.query("DELETE FROM hitl_requests WHERE id=$1", [hitlId]);
      const revoked = await listFor(reviewer, scanned.nextCursor);

      expect(revoked).toEqual({ items: [], nextCursor: null });
    },
    (options) => startMainAndBrainPostgresTestDb(options),
  );
}, 120_000);
