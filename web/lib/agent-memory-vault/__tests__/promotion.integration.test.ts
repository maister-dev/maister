import { randomUUID } from "node:crypto";

import { sql } from "drizzle-orm";
import { expect, it, vi } from "vitest";

import { reviewKnowledgeProposal } from "@/lib/brain/knowledge-proposals";
import { getKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { getKnowledgeWitness } from "@/lib/brain/knowledge-witnesses";
import { concludeBrainProposal } from "@/lib/brain/proposals";
import {
  decideProposalReview,
  decideProposalReviewBatch,
  getProposalReviewDetail,
} from "@/lib/queries/inbox-review-actions";
import {
  listProposalReviews,
  readProposalReviewCounter,
  readProposalReviewMetadata,
} from "@/lib/queries/knowledge-memory-reviews";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { seedActiveUser } from "@/test-support/librarian-seed";
import { startMainAndBrainPostgresTestDb } from "@/test-support/pg-container";
import { seedReviewableTurn } from "@/test-support/conversation-changes";
import { seedPromotionSource } from "@/test-support/conversation-promotion";

import { applyVaultMutation } from "../store";
import { redactMemoryRevision } from "../redaction";
import { parseMemoryPromotion, promoteMemory } from "../promotion";
import { prepareHumanProjectVault } from "../project-access";
import { agentMemoryVaultLimits } from "../limits";
import { parseAgentMemoryMutation } from "../commands";

it("AV-16 promotes an exact vault revision, requires review, and revokes derived reads on redaction", async () => {
  const db = await startMainAndBrainPostgresTestDb({
    databaseName: "memory_promotion",
  });

  try {
    const project = await seedProjectRow(db.db);
    const admin = await seedActiveUser(db.db, { role: "admin" });
    const principal = { kind: "user" as const, userId: admin };
    const agentId = "fixture:evidence";
    const path = "/memories/notes/evidence.md";
    const content = `${"Restricted witness\n".repeat(500)}Final retained line`;
    const prepare = prepareHumanProjectVault({
      userId: admin,
      slug: project.slug,
      agentId,
      action: "editSettings",
    });

    await db.pool.query(
      "INSERT INTO agent_memory_cutover(generation) VALUES (1)",
    );
    await db.pool.query("UPDATE projects SET brain_enabled=true WHERE id=$1", [
      project.id,
    ]);
    await db.pool.query(
      `INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path)
      VALUES ($1,'fixture','v1','git','Evidence author','Fixture','none','session','[]','read_only','/unused/evidence.md')`,
      [agentId],
    );
    await db.pool.query(
      `INSERT INTO agent_project_links(id,project_id,agent_id,memory_enabled)
      VALUES (gen_random_uuid()::text,$1,$2,true)`,
      [project.id, agentId],
    );
    const saved = await applyVaultMutation(
      db.db,
      parseAgentMemoryMutation({
        command: "create",
        path,
        file_text: content,
        ifHash: null,
        ifRevisionId: null,
        requestKey: "promote-source",
      }),
      prepare,
      agentMemoryVaultLimits(),
    );

    if (saved.status !== "applied")
      throw new Error("Expected project vault source to apply");
    const note = saved.affected[0]!;
    const input = {
      path,
      ifRevisionId: note.revisionId,
      ifHash: note.hash,
      requestKey: "promote-brain",
      target: { kind: "brain", ownerKind: "project", ownerId: project.id },
    };
    const brain = await promoteMemory(
      db.db,
      principal,
      parseMemoryPromotion(input),
      prepare,
    );

    expect(
      await promoteMemory(
        db.db,
        principal,
        parseMemoryPromotion(input),
        prepare,
      ),
    ).toEqual(brain);
    const structured = await promoteMemory(
      db.db,
      principal,
      parseMemoryPromotion({
        ...input,
        requestKey: "promote-knowledge",
        target: { ...input.target, kind: "knowledge" },
      }),
      prepare,
    );

    const initial = await db.pool.query<{ status: string; origin: string }>(
      `SELECT status,autonomy_decision AS origin FROM brain_proposals
      WHERE id IN ($1,$2) ORDER BY id`,
      [brain.proposalId, structured.proposalId],
    );

    expect(initial.rows.map(({ status }) => status)).toEqual([
      "pending",
      "pending",
    ]);
    const pending = await applyVaultMutation(
      db.db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/notes/proposed.md",
        file_text: "Pending vault assertion",
        ifRevisionId: null,
        ifHash: null,
        requestKey: "promote-pending",
      }),
      async (tx) => ({
        ...(await prepare(tx)),
        writeAdmission: "review_required",
      }),
      agentMemoryVaultLimits(),
    );

    if (pending.status !== "pending")
      throw new Error("Expected a vault review proposal");
    const reviewPage = await listProposalReviews(db.db, admin, { limit: 20 });
    const reviewCounter = await readProposalReviewCounter(db.db, admin);

    expect(new Set(reviewPage.items.map(({ kind }) => kind))).toEqual(
      new Set(["vault", "brain", "knowledge"]),
    );
    expect(reviewCounter.reviews).toBe(3);
    expect(
      (
        await getProposalReviewDetail(db.db, admin, {
          kind: "vault",
          id: pending.proposalId,
        })
      ).summary,
    ).toContain("+Pending vault assertion");
    const vaultDecision = {
      kind: "vault",
      id: pending.proposalId,
      expectedVersion: "1",
      decision: "accept",
      requestKey: "inbox-vault-decision",
    } as const;
    const batch = await decideProposalReviewBatch(db.db, admin, [
      vaultDecision,
      { ...vaultDecision, id: "missing-proposal", requestKey: "inbox-missing" },
    ]);

    expect(batch.results).toMatchObject([
      { status: "applied", replayed: false },
      { status: "unavailable", receiptId: null },
    ]);
    expect(
      (await decideProposalReviewBatch(db.db, admin, [vaultDecision]))
        .results[0],
    ).toMatchObject({
      status: "applied",
      replayed: true,
      receiptId: batch.results[0]?.receiptId,
    });
    expect((await readProposalReviewCounter(db.db, admin)).reviews).toBe(2);
    const witness = (
      await db.pool.query<{ id: string }>(
        "SELECT id FROM brain_evidence_witnesses WHERE selector='vault:revision'",
      )
    ).rows[0]!;

    expect(
      await getKnowledgeWitness(db.db, principal, witness.id),
    ).toMatchObject({
      excerpt: content.slice(0, 8192),
      excerptTruncated: true,
    });
    expect(
      await getProposalReviewDetail(db.db, admin, {
        kind: "brain",
        id: brain.proposalId,
      }),
    ).toMatchObject({
      summary: expect.stringMatching(/Final retained line$/),
      nextCursor: null,
    });
    const decision = await reviewKnowledgeProposal(db.db, {
      proposalId: structured.proposalId,
      principal,
      expectedRevision: 1,
      decision: "accept",
      reason: "Read exact witness",
      idempotencyKey: "promote-accept",
    });

    expect(decision.acceptedRecordId).toEqual(expect.any(String));
    const selector = { recordId: decision.acceptedRecordId! };

    expect(await getKnowledgeRecord(db.db, principal, selector)).toMatchObject({
      assertion: content,
    });
    await redactMemoryRevision(db.db, admin, note.revisionId, {
      reason: "Withdraw source",
      requestKey: "promote-redact",
    });
    await expect(
      getKnowledgeRecord(db.db, principal, selector),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    await expect(
      getKnowledgeWitness(db.db, principal, witness.id),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    await expect(
      concludeBrainProposal(db.db, {
        projectId: project.id,
        projectSlug: project.slug,
        proposalId: brain.proposalId,
        action: "accept",
        actor: { type: "user", id: admin },
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  } finally {
    await db.stop();
  }
}, 180_000);

it("IT-PAI-05 distinguishes accepted Brain state from one authorized, published knowledge revision and revokes derived reads", async () => {
  const database = await startMainAndBrainPostgresTestDb({
    databaseName: "conversation_promotion",
  });

  vi.stubEnv("AUTH_SECRET", randomUUID());
  try {
    const seed = await seedReviewableTurn(database);
    const { db, owner, projectId, userId, anchor } = seed;
    const { pool } = database;
    const origin = await seed.openThread();
    const { intent, wording } = await seedPromotionSource(database, {
      ...seed,
      owner: origin,
    });
    const { previewProjectAgentChange, confirmProjectAgentChange } =
      await import("@/lib/agent-conversations/changes");
    const principal = { kind: "user" as const, userId };
    const unreviewed = await applyVaultMutation(
      db,
      parseAgentMemoryMutation({
        command: "create",
        path: "/memories/direct.md",
        file_text: "An unreviewed local convention.",
        ifRevisionId: null,
        ifHash: null,
        requestKey: randomUUID(),
      }),
      prepareHumanProjectVault({
        userId,
        slug: anchor.primary.slug,
        agentId: owner.agentId,
        action: "editSettings",
      }),
      agentMemoryVaultLimits(),
    );

    if (unreviewed.status !== "applied")
      throw new Error("Expected automatic write without review");
    const [direct] = unreviewed.affected;

    await expect(
      previewProjectAgentChange(db, owner, {
        ...intent,
        path: "direct.md",
        base: {
          noteId: direct.noteId,
          revisionId: direct.revisionId,
          contentSha256: direct.hash!,
        },
      }),
    ).rejects.toMatchObject({ details: { reason: "source_not_exportable" } });
    const publications = async () =>
      (
        await pool.query(
          "SELECT i.id,r.revision FROM brain_items i JOIN brain_record_revisions r ON r.record_id=i.id AND i.current_revision=r.revision WHERE i.project_id=$1",
          [projectId],
        )
      ).rows;
    const submit = async (destination: "brain" | "knowledge_add") => {
      const selected = { ...intent, destination };
      const preview = await previewProjectAgentChange(db, owner, selected);

      expect(preview).toMatchObject({
        destination,
        before: null,
        after: wording,
      });
      const key = randomUUID();

      return () =>
        confirmProjectAgentChange(db, owner, key, {
          intent: selected,
          proof: preview.proof,
        });
    };
    const state = await submit("brain");
    const { receipt: stateProposal } = await state();

    expect(stateProposal).toMatchObject({
      destination: "brain",
      state: "pending",
      revision: null,
    });
    expect(
      (await pool.query("SELECT kind,status FROM brain_proposals")).rows,
    ).toEqual([{ kind: "state", status: "pending" }]);
    const reviewer = await seedActiveUser(database.db, { role: "admin" });
    const selection = { kind: "brain" as const, id: stateProposal.id };

    // Losing the approval's original evidence is independent of the later promotion receipt.
    await db.transaction(async (tx) => {
      const page = () =>
        listProposalReviews(tx, reviewer, {
          projectId,
          kind: "brain",
          limit: 10,
        });

      expect((await page()).items.map((item) => item.id)).toContain(
        stateProposal.id,
      );
      await tx.execute(sql`SAVEPOINT before_origin_loss`);
      await tx.execute(sql`DELETE FROM runs WHERE id=${origin.turnId}`);
      await tx.execute(
        sql`DELETE FROM project_agent_conversations WHERE id=${origin.conversationId}`,
      );
      expect(
        (
          await tx.execute(
            sql`SELECT destination_id FROM project_agent_conversation_change_receipts`,
          )
        ).rows,
      ).toEqual([{ destination_id: stateProposal.id }]);
      expect(await page()).toMatchObject({
        items: [],
        total: 0,
        nextCursor: null,
      });
      expect(await readProposalReviewCounter(tx, reviewer)).toMatchObject({
        reviews: 0,
      });
      await expect(
        readProposalReviewMetadata(tx, reviewer, selection),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "agent_memory_unavailable" },
      });
      await expect(
        getProposalReviewDetail(tx, reviewer, selection, {
          cursor: "invalid-cursor",
          outcomeCursor: "invalid-outcome",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "agent_memory_unavailable" },
      });
      await tx.execute(sql`ROLLBACK TO SAVEPOINT before_origin_loss`);
    });
    const detail = await getProposalReviewDetail(db, reviewer, selection);

    expect(detail).toMatchObject({
      summary: wording,
      detail: {
        origin: "vault_promotion",
        expectedEffect: "accepted_proposal",
      },
    });
    for (const hidden of [
      owner.turnId,
      owner.conversationId,
      intent.rationale,
      "PRIVATE",
    ])
      expect(JSON.stringify(detail)).not.toContain(hidden);
    const brainRequestKey = randomUUID();
    const decision = await decideProposalReviewBatch(db, reviewer, [
      {
        ...selection,
        decision: "accept",
        expectedVersion: detail.version,
        requestKey: brainRequestKey,
      },
    ]);

    expect(decision.results).toMatchObject([
      { status: "applied", replayed: false },
    ]);
    await db.transaction(async (tx) => {
      await tx.execute(sql`SAVEPOINT before_brain_replay_revoke`);
      await tx.execute(sql`DELETE FROM runs WHERE id=${origin.turnId}`);
      await tx.execute(
        sql`DELETE FROM project_agent_conversations WHERE id=${origin.conversationId}`,
      );
      await expect(
        decideProposalReview(tx, reviewer, {
          ...selection,
          decision: "reject",
          reason: "mismatched replay after revocation",
          expectedVersion: detail.version,
          requestKey: brainRequestKey,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "agent_memory_unavailable" },
      });
      await expect(
        decideProposalReviewBatch(tx, reviewer, [
          {
            ...selection,
            decision: "reject",
            reason: "mismatched replay after revocation",
            expectedVersion: detail.version,
            requestKey: brainRequestKey,
          },
        ]),
      ).resolves.toEqual({
        results: [{ status: "unavailable", replayed: false, receiptId: null }],
      });
      await tx.execute(sql`ROLLBACK TO SAVEPOINT before_brain_replay_revoke`);
    });
    expect(await state()).toMatchObject({
      replayed: true,
      receipt: { ...stateProposal, state: "accepted", revision: null },
    });
    expect(await publications()).toEqual([]);
    const knowledge = await submit("knowledge_add");
    const { receipt } = await knowledge();

    expect(receipt).toMatchObject({
      destination: "knowledge_add",
      state: "pending",
      revision: null,
    });
    expect(await publications()).toEqual([]);
    const [shared] = (
      await pool.query("SELECT * FROM brain_proposals WHERE id=$1", [
        receipt.id,
      ])
    ).rows;

    expect(JSON.stringify(shared)).toContain(wording);
    for (const privateData of [
      owner.turnId,
      owner.conversationId,
      intent.rationale,
      "PRIVATE",
    ])
      expect(JSON.stringify(shared)).not.toContain(privateData);
    const review = {
      principal: { kind: "user" as const, userId: reviewer },
      proposalId: receipt.id,
      decision: "accept" as const,
      expectedRevision: 1,
      reason: "Reviewed the release convention.",
      idempotencyKey: randomUUID(),
    };
    const accepted = await reviewKnowledgeProposal(db, review);
    const replayed = await reviewKnowledgeProposal(db, review);

    expect(replayed.acceptedRecordId).toEqual(accepted.acceptedRecordId);
    const recordId = accepted.acceptedRecordId!;

    expect(await publications()).toEqual([{ id: recordId, revision: 1 }]);
    expect(
      await getKnowledgeRecord(db, principal, { recordId, revision: 1 }),
    ).toMatchObject({ assertion: wording });
    expect(await knowledge()).toMatchObject({
      replayed: true,
      receipt: { ...receipt, state: "applied", revision: "1" },
    });
    // Native Knowledge can reuse an identical draft even with a fresh request key.
    // It must never acquire another conversation's source closure or regress to pending.
    const duplicate = await submit("knowledge_add");

    await expect(duplicate()).rejects.toMatchObject({
      details: { reason: "base_revision_stale" },
    });
    expect(
      (
        await pool.query(
          "SELECT proposal_id FROM agent_memory_promotions WHERE proposal_id=$1",
          [receipt.id],
        )
      ).rows,
    ).toEqual([{ proposal_id: receipt.id }]);
    await redactMemoryRevision(db, reviewer, intent.base.revisionId, {
      reason: "Source withdrawn.",
      requestKey: randomUUID(),
    });
    await expect(
      getKnowledgeRecord(db, principal, { recordId, revision: 1 }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
    for (const read of [knowledge, state])
      await expect(read()).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "conversation_resource_not_found" },
      });
  } finally {
    vi.unstubAllEnvs();
    await database.stop();
  }
}, 180_000);
