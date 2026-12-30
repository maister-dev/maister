import { randomUUID } from "node:crypto";

import { expect, it, vi, beforeEach, afterEach } from "vitest";

import { seedReviewableTurn } from "@/test-support/conversation-changes";
import { withSelectedHostCase } from "@/test-support/selected-host-case";
import { commitConversationWrite } from "@/test-support/project-agent-conversation";
import { decideVaultProposal } from "@/lib/agent-memory-vault/review";
import { getProposalReviewDetail } from "@/lib/queries/inbox-review-actions";
import {
  listProposalReviews,
  readProposalReviewCounter,
} from "@/lib/queries/knowledge-memory-reviews";

import {
  previewProjectAgentChange,
  confirmProjectAgentChange,
} from "../changes";
beforeEach(() => {
  vi.stubEnv("AUTH_SECRET", randomUUID());
});
afterEach(() => {
  vi.unstubAllEnvs();
});

function deploymentLesson(sourceHandles: string[]) {
  return {
    sourceHandles,
    action: "vault_create" as const,
    path: "deployment.md",
    base: null,
    rationale: "Require a reviewed release convention.",
    body: "Verify the release manifest before deployment.",
  };
}

it("IT-EDGE-PAI-03 retains native decisions and conceals inaccessible review history when the private Run pair is deleted", async () => {
  await withSelectedHostCase("change_origin_delete", async ({ database }) => {
    const { db, owner, sourceHandles } = await seedReviewableTurn(database);
    const submit = async (path: string) => {
      const intent = { ...deploymentLesson(sourceHandles), path };
      const { proof } = await previewProjectAgentChange(db, owner, intent);

      return (
        await confirmProjectAgentChange(db, owner, randomUUID(), {
          intent,
          proof,
        })
      ).receipt.id;
    };
    const accepted = await submit("reviewed.md");
    const pending = await submit("pending.md");
    const { userId, projectId, turnId, conversationId } = owner;
    const approve = (proposalId: string) =>
      decideVaultProposal(db, {
        userId,
        proposalId,
        decision: "accept",
        expectedVersion: 1,
        requestKey: randomUUID(),
      });

    await approve(accepted);
    const inbox = (view: "pending" | "history") =>
      listProposalReviews(db, userId, {
        kind: "vault",
        limit: 10,
        projectId,
        view,
      });

    expect((await inbox("pending")).items.map((item) => item.id)).toEqual([
      pending,
    ]);
    expect((await inbox("history")).items.map((item) => item.id)).toEqual([
      accepted,
    ]);
    await commitConversationWrite(database, async (client) => {
      await client.query("DELETE FROM runs WHERE id=$1", [turnId]);
      await client.query(
        "DELETE FROM project_agent_conversations WHERE id=$1",
        [conversationId],
      );
    });
    expect(
      (
        await database.pool.query(
          "SELECT id FROM project_agent_conversation_change_receipts",
        )
      ).rows,
    ).toEqual([]);
    expect(
      (
        await database.pool.query(
          "SELECT id,state FROM agent_memory_proposals ORDER BY state",
        )
      ).rows,
    ).toEqual([
      { id: accepted, state: "accepted" },
      { id: pending, state: "pending" },
    ]);
    for (const view of ["pending", "history"] as const)
      expect(await inbox(view)).toEqual({
        items: [],
        total: 0,
        nextCursor: null,
      });
    expect(await readProposalReviewCounter(db, userId)).toMatchObject({
      reviews: 0,
    });
    await expect(approve(pending)).rejects.toMatchObject({
      code: "PRECONDITION",
    });
    await expect(
      getProposalReviewDetail(db, userId, { kind: "vault", id: accepted }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });
}, 120_000);

it("IT-PAI-01 previews and dismisses a convention without provisioning a vault or carrying a private exception into its proposed text", async () => {
  await withSelectedHostCase("change_preview", async ({ database }) => {
    const { db, owner, sourceHandles, sources } =
      await seedReviewableTurn(database);
    const intent = deploymentLesson(sourceHandles);
    const proposal = await previewProjectAgentChange(db, owner, intent);

    expect(proposal).toMatchObject({
      intent,
      before: null,
      after: intent.body,
      destination: "vault",
      transferableSources: [{ handle: sourceHandles[0], kind: "result" }],
    });
    expect(JSON.stringify(proposal)).not.toContain("PRIVATE");
    const privateAnswer = sources.find(
      (source) => source.kind === "human_answer",
    )!;

    await expect(
      previewProjectAgentChange(db, owner, {
        ...intent,
        body: privateAnswer.excerpt!,
        sourceHandles: [privateAnswer.handle],
      }),
    ).rejects.toMatchObject({ details: { reason: "source_not_exportable" } });
    await expect(
      previewProjectAgentChange(db, owner, {
        ...intent,
        body: "PRIVATE reason?",
      }),
    ).rejects.toMatchObject({ details: { reason: "source_not_exportable" } });
    await database.pool.query(
      "UPDATE agent_project_links SET link_revision=link_revision+1 WHERE id=(SELECT agent_link_id FROM project_agent_conversations WHERE id=$1)",
      [owner.conversationId],
    );
    await expect(
      confirmProjectAgentChange(db, owner, randomUUID(), {
        intent,
        proof: proposal.proof,
      }),
    ).rejects.toMatchObject({ details: { reason: "preview_mismatch" } });
    await expect(
      previewProjectAgentChange(db, owner, {
        ...intent,
        sourceHandles: ["E24"],
      }),
    ).rejects.toMatchObject({
      details: { reason: "conversation_resource_not_found" },
    });
    await expect(
      previewProjectAgentChange(db, owner, {
        ...intent,
        action: "vault_edit",
        base: {
          noteId: "absent",
          revisionId: "absent",
          contentSha256: "b".repeat(64),
        },
      }),
    ).rejects.toMatchObject({ details: { reason: "base_revision_stale" } });
    expect(
      (
        await database.pool.query(
          "SELECT id FROM agent_memory_vaults UNION ALL SELECT id FROM project_agent_conversation_change_receipts",
        )
      ).rows,
    ).toEqual([]);
  });
}, 120_000);

it("IT-EDGE-PAI-03 binds one forced-review proposal to a private receipt, rolls back both and rechecks authority before replay", async () => {
  await withSelectedHostCase("change_confirm", async ({ database }) => {
    const { db, owner, sourceHandles, hitlId } =
      await seedReviewableTurn(database);
    const { pool } = database;
    const intent = deploymentLesson(sourceHandles);
    const { proof } = await previewProjectAgentChange(db, owner, intent);
    const key = randomUUID();
    const confirm = () =>
      confirmProjectAgentChange(db, owner, key, { intent, proof });
    const effects = async () =>
      (
        await pool.query(
          "SELECT (SELECT count(*)::int FROM agent_memory_vaults) vaults,(SELECT count(*)::int FROM agent_memory_operations) operations,(SELECT count(*)::int FROM agent_memory_proposals) proposals,(SELECT count(*)::int FROM project_agent_conversation_change_receipts) receipts,(SELECT count(*)::int FROM agent_memory_notes) notes",
        )
      ).rows[0];

    await expect(
      confirmProjectAgentChange(db, owner, key, {
        intent: { ...intent, body: "Unreviewed text" },
        proof,
      }),
    ).rejects.toMatchObject({ details: { reason: "preview_mismatch" } });
    await pool.query(
      "ALTER TABLE project_agent_conversation_change_receipts ADD CONSTRAINT injected_failure CHECK (false)",
    );
    await expect(confirm()).rejects.toThrow();
    expect(await effects()).toEqual({
      vaults: 0,
      operations: 0,
      proposals: 0,
      receipts: 0,
      notes: 0,
    });
    await pool.query(
      "ALTER TABLE project_agent_conversation_change_receipts DROP CONSTRAINT injected_failure",
    );
    const pair = await Promise.all([confirm(), confirm()]);

    expect(pair.map((item) => item.replayed).sort()).toEqual([false, true]);
    const receipt = pair[0].receipt;

    expect(pair[1].receipt).toEqual(receipt);
    expect(receipt).toMatchObject({
      destination: "vault",
      state: "pending",
      revision: null,
    });
    expect(await effects()).toEqual({
      vaults: 1,
      operations: 1,
      proposals: 1,
      receipts: 1,
      notes: 0,
    });
    const {
      rows: [published],
    } = await pool.query(
      "SELECT p.*,c.command FROM agent_memory_proposals p JOIN agent_memory_proposal_payloads c ON c.proposal_id=p.id WHERE p.id=$1",
      [receipt.id],
    );

    expect(published.source_restrictions).toContainEqual({
      kind: "project_context",
      projectId: owner.projectId,
    });
    expect(JSON.stringify(published)).toContain(intent.body);
    for (const privateData of [
      owner.turnId,
      owner.conversationId,
      intent.rationale,
      "PRIVATE",
      hitlId,
    ])
      expect(JSON.stringify(published)).not.toContain(privateData);
    await expect(
      confirmProjectAgentChange(db, owner, key, {
        intent: { ...intent, body: "Changed after response loss" },
        proof,
      }),
    ).rejects.toMatchObject({
      details: { reason: "idempotency_payload_mismatch" },
    });
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      vi.setSystemTime(Date.now() + 600_000);
      await expect(confirm()).resolves.toEqual({ receipt, replayed: true });
      await expect(
        confirmProjectAgentChange(db, owner, randomUUID(), { intent, proof }),
      ).rejects.toMatchObject({ details: { reason: "preview_expired" } });
    } finally {
      vi.useRealTimers();
    }
    await pool.query("DELETE FROM hitl_requests WHERE id=$1", [hitlId]);
    await expect(confirm()).rejects.toMatchObject({
      details: { reason: "conversation_resource_not_found" },
    });
  });
}, 120_000);
