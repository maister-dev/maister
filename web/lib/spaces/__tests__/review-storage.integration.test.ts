import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", crypto.randomUUID());
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_review_storage_it",
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await database?.stop();
});

it("stores a single terminal decision per exact frozen review basis", async () => {
  const result = await database.pool.query<{ key: string }>(
    "SELECT conname AS key FROM pg_constraint WHERE conname = 'space_review_decisions_basis_uq'",
  );

  expect(result.rows.map(({ key }) => key)).toEqual([
    "space_review_decisions_basis_uq",
  ]);
});

it("IT-SPC-10 IT-EDGE-SPC-05 IT-CRL-01 returns with retained evidence history, requires a fresh sample, and records one acceptance", async () => {
  const { randomUUID } = await import("node:crypto");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const { eq, sql } = await import("drizzle-orm");
  const schema = await import("@/lib/db/schema");
  const { seedProject, seedScratchRun } =
    await import("@/test-support/execution-host-seed");
  const { contentDigest } = await import("@/lib/evaluations/digest");
  const { confirmSpaceProposal } = await import("../confirm");
  const { bindArtifactCriterionEvidence, readSpaceReviewBasis } =
    await import("../evidence");
  const { decideSpaceReview } = await import("../review");
  const db = drizzle(database.pool, { schema });
  const actor = {
    id: randomUUID(),
    role: "admin" as const,
    accountStatus: "active" as const,
    name: "Space reviewer",
    email: "review-owner@example.test",
    mustChangePassword: false,
  };

  await db.insert(schema.users).values(actor);
  const projectId = await seedProject(database.db, { slug: "export-phrasing" });
  const spaceId = randomUUID();
  const discussionId = randomUUID();
  const sourceMessageId = randomUUID();
  const proposalId = randomUUID();

  await db.insert(schema.spaces).values({
    id: spaceId,
    name: "Export",
    slug: "export-review",
    createdByUserId: actor.id,
  });
  await db
    .insert(schema.spaceMembers)
    .values({ spaceId, userId: actor.id, role: "owner" });
  await db
    .insert(schema.spaceProjects)
    .values({ spaceId, projectId, addedInGeneration: 1 });
  await db.insert(schema.spaceDiscussions).values({
    id: discussionId,
    spaceId,
    scopeKind: "space",
    title: "Export wording",
    createdByUserId: actor.id,
  });
  await db.insert(schema.spaceDiscussionMessages).values({
    id: sourceMessageId,
    discussionId,
    role: "assistant",
    seq: 1n,
    body: "Propose specific export copy.",
    scopeGeneration: 1,
    contextEpoch: 1,
  });
  const payload = {
    title: "Export wording",
    outcomeSummary: "Clear export copy",
    coverageKind: "deliverable_only" as const,
    criteria: [{ criterionId: "copy", summary: "Names the file format" }],
    items: [
      {
        itemId: "export",
        projectId,
        title: "Improve export copy",
        summary: "Mention CSV",
      },
    ],
    edges: [],
  };

  await db.insert(schema.spaceProposals).values({
    id: proposalId,
    spaceId,
    discussionId,
    coverageKind: payload.coverageKind,
    proposedOwnerUserId: actor.id,
  });
  const payloadDigest = contentDigest(payload);

  await db.insert(schema.spaceProposalRevisions).values({
    id: randomUUID(),
    proposalId,
    revision: 1,
    scopeGeneration: 1,
    visibilityRefs: [],
    sourceMessageId,
    ...payload,
    payloadDigest,
  });
  const { previewSpaceProposal } = await import("@/lib/spaces/confirm");
  const publication = {
    expectedRevision: 1,
    contextEpoch: 1,
    expectedScopeGeneration: 1,
    payloadDigest,
    taskPublications: payload.items.map(({ itemId, projectId }) => ({
      itemId,
      projectId,
      title: "Review the product result",
      summary: "Verify the example provided for the project team.",
    })),
  };
  const { previewId } = await previewSpaceProposal(
    db,
    actor,
    discussionId,
    proposalId,
    publication,
  );
  const receipt = await confirmSpaceProposal(
    db,
    actor,
    discussionId,
    proposalId,
    { ...publication, previewId },
    "review-fixture",
  );
  const { initiativeId } = receipt;
  const taskId = receipt.tasks[0]!.taskId;
  const { runId } = await seedScratchRun(database.db, {
    projectId,
    createdByUserId: actor.id,
    visibility: "project",
    status: "Done",
  });
  const resultId = randomUUID();

  async function sample(
    revision: number,
    prior: string | null,
    body: string,
  ): Promise<string> {
    const artifactId = randomUUID();
    const id = randomUUID();
    const digest = contentDigest(body);

    await db.insert(schema.artifactInstances).values({
      id: artifactId,
      runId,
      kind: "preview",
      producer: "human",
      visibility: "shared",
      locator: { kind: "inline", text: body },
    });
    await db.insert(schema.productArtifactRevisions).values({
      id,
      runId,
      artifactId,
      resultId,
      revision,
      predecessorId: prior,
      intentKey: randomUUID(),
      requestDigest: digest,
      contentDigest: digest,
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
      turnId: randomUUID(),
      title: body,
      objectId: randomUUID(),
    });
    await db.insert(schema.productTaskMaterials).values({
      id: randomUUID(),
      taskId,
      runId,
      kind: "artifact",
      revisionId: id,
      fingerprint: digest,
    });

    return id;
  }
  const prior = await sample(1, null, "Save CSV");
  const firstBasis = await bindArtifactCriterionEvidence(
    db,
    actor,
    spaceId,
    initiativeId,
    {
      criterionIds: ["copy"],
      artifactRevisionId: prior,
      expectedAgreementRevision: 1,
      expectedReviewGeneration: 1,
    },
  );

  expect(
    await readSpaceReviewBasis(db, actor, spaceId, initiativeId),
  ).toMatchObject({ eligibleToDecide: false });
  await db
    .update(schema.tasks)
    .set({ status: "Done" })
    .where(eq(schema.tasks.id, taskId));
  expect(
    await readSpaceReviewBasis(db, actor, spaceId, initiativeId),
  ).toMatchObject({ eligibleToDecide: true });
  // IT-EXPW-09. A newer task attempt invalidates an earlier producer even with unchanged bytes.
  const { seedRun } = await import("@/test-support/execution-host-seed");
  const replacement = await seedRun(database.db, {
    projectId,
    runKind: "flow",
    status: "Done",
  });

  await database.pool.query(
    "UPDATE runs SET task_id=$1, started_at=now()+interval '1 second' WHERE id=$2",
    [taskId, replacement],
  );
  await database.pool.query(
    "UPDATE runs SET task_id=$1, run_kind='flow' WHERE id=$2",
    [taskId, runId],
  );
  expect(
    await readSpaceReviewBasis(db, actor, spaceId, initiativeId),
  ).toMatchObject({ eligibleToDecide: false, evidence: [] });
  await database.pool.query(
    "UPDATE runs SET task_id=NULL WHERE id IN ($1,$2)",
    [replacement, runId],
  );
  await database.pool.query("UPDATE runs SET run_kind='scratch' WHERE id=$1", [
    runId,
  ]);
  const returnBody = {
    reviewBasisId: firstBasis,
    decision: "return" as const,
    comment: "Name it Export CSV",
    affectedIds: ["copy"],
  };
  const otherReviewer = {
    ...actor,
    id: randomUUID(),
    email: "other-space-reviewer@example.test",
  };

  await db.insert(schema.users).values(otherReviewer);
  await db.insert(schema.spaceMembers).values({
    spaceId,
    userId: otherReviewer.id,
    role: "owner",
  });
  const firstAccept = {
    reviewBasisId: firstBasis,
    decision: "accept" as const,
  };

  await expect(
    decideSpaceReview(
      db,
      otherReviewer,
      spaceId,
      initiativeId,
      firstAccept,
      "other-reviewer",
    ),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

  let competed: Promise<unknown> | undefined;
  const returned = await db.transaction(async (tx) => {
    const {
      rows: [connection],
    } = await tx.execute<{ pid: number }>(sql`SELECT pg_backend_pid() AS pid`);
    const receipt = await decideSpaceReview(
      tx,
      actor,
      spaceId,
      initiativeId,
      returnBody,
      "return-request",
    );

    competed = decideSpaceReview(
      db,
      actor,
      spaceId,
      initiativeId,
      firstAccept,
      "same-basis-accept",
    ).then(
      (unexpectedReceipt) => ({ unexpectedReceipt }),
      (error: unknown) => error,
    );
    await expect
      .poll(async () => {
        const {
          rows: [observation],
        } = await database.pool.query<{ blocked: boolean }>(
          `SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE
          datname=current_database() AND $1::integer=ANY(pg_blocking_pids(pid))) AS blocked`,
          [connection!.pid],
        );

        return observation?.blocked;
      })
      .toBe(true);

    return receipt;
  });

  expect(await competed).toMatchObject({ code: "CONFLICT" });
  const decisions = await db
    .select({ decision: schema.spaceReviewDecisions.decision })
    .from(schema.spaceReviewDecisions)
    .where(eq(schema.spaceReviewDecisions.reviewBasisId, firstBasis));

  expect(decisions).toEqual([{ decision: "return" }]);

  expect(returned.discussionMessageId).not.toBeNull();
  expect(
    await decideSpaceReview(
      db,
      actor,
      spaceId,
      initiativeId,
      returnBody,
      "return-after-lost-response",
    ),
  ).toMatchObject({ decisionId: returned.decisionId, replayed: true });
  await expect(
    bindArtifactCriterionEvidence(db, actor, spaceId, initiativeId, {
      criterionIds: ["copy"],
      artifactRevisionId: prior,
      expectedAgreementRevision: 1,
      expectedReviewGeneration: 2,
    }),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "evidence_missing_or_stale" },
  });
  const next = await sample(2, prior, "Export CSV");
  const latestBasis = await bindArtifactCriterionEvidence(
    db,
    actor,
    spaceId,
    initiativeId,
    {
      criterionIds: ["copy"],
      artifactRevisionId: next,
      expectedAgreementRevision: 1,
      expectedReviewGeneration: 2,
    },
  );
  const accept = { reviewBasisId: latestBasis, decision: "accept" as const };
  const outcomes = await Promise.all([
    decideSpaceReview(db, actor, spaceId, initiativeId, accept, "accept-a"),
    decideSpaceReview(db, actor, spaceId, initiativeId, accept, "accept-b"),
  ]);

  expect(outcomes.filter(({ replayed }) => !replayed)).toHaveLength(1);
  expect(outcomes[0].decisionId).toBe(outcomes[1].decisionId);
  expect(
    await readSpaceReviewBasis(db, actor, spaceId, initiativeId, firstBasis),
  ).toMatchObject({
    status: "returned",
    eligibleToDecide: false,
    evidence: [{ sourceId: prior }],
  });
  expect(
    await readSpaceReviewBasis(db, actor, spaceId, initiativeId),
  ).toMatchObject({
    status: "accepted",
    eligibleToDecide: false,
    evidence: [{ sourceId: next }],
  });
  await db
    .update(schema.users)
    .set({ accountStatus: "pending" })
    .where(eq(schema.users.id, actor.id));
  await expect(
    decideSpaceReview(db, actor, spaceId, initiativeId, accept, "accept-a"),
  ).rejects.toMatchObject({ code: "ACCOUNT_INACTIVE" });
});
