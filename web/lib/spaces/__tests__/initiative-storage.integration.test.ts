import { afterAll, beforeAll, expect, it } from "vitest";

import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

beforeAll(async () => {
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_initiative_storage_it",
  });
});

afterAll(async () => {
  await database?.stop();
});

it("installs the durable initiative agreement and confirmation relations", async () => {
  const expected = [
    "space_agreement_revisions",
    "space_initiative_confirmations",
    "space_initiative_tasks",
    "space_initiatives",
    "space_proposal_revisions",
    "space_proposals",
  ];
  const result = await database.pool.query<{ tablename: string }>(
    "SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename = ANY($1) ORDER BY tablename",
    [expected],
  );

  expect(result.rows.map(({ tablename }) => tablename)).toEqual(expected);
});

it("refines a project-scoped draft and materializes one batch under two concurrent keys", async () => {
  const { randomUUID } = await import("node:crypto");
  const schema = await import("@/lib/db/schema");
  const { seedProjectRow } = await import("@/test-support/execution-host-seed");
  const { getSpaceProposal } = await import("../proposals");
  const { getSpaceDiscussion } = await import("../conversations");
  const { settleSpaceDiscussionTurnInTx } = await import("../scoped-turns");
  const { spaceProposalOpening } = await import("../proposal-contract");
  const { amendSpaceInitiative, confirmSpaceProposal } =
    await import("../confirm");
  const { getSpaceInitiative } = await import("../initiatives");
  const { getSpaceOverview } = await import("../overview");
  const { listSpacePendingDecisions } = await import("../attention");
  const { eq } = await import("drizzle-orm");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const db = drizzle(database.pool, { schema });
  const actor = {
    id: randomUUID(),
    role: "admin" as const,
    accountStatus: "active" as const,
    mustChangePassword: false,
    name: "Reviewer",
    email: `${randomUUID()}@example.test`,
  };

  await db.insert(schema.users).values({
    id: actor.id,
    role: actor.role,
    name: actor.name,
    email: actor.email,
    accountStatus: actor.accountStatus,
    mustChangePassword: false,
  });
  const core = await seedProjectRow(database.db, {
    slug: "space-initiative-core",
  });
  const plugins = await seedProjectRow(database.db, {
    slug: "space-initiative-plugins",
  });
  const [space] = await db
    .insert(schema.spaces)
    .values({
      id: randomUUID(),
      name: "Platform",
      slug: "space-initiative-platform",
      createdByUserId: actor.id,
    })
    .returning();

  await db
    .insert(schema.spaceMembers)
    .values({ spaceId: space.id, userId: actor.id, role: "owner" });
  await db.insert(schema.spaceProjects).values(
    [core.id, plugins.id].map((projectId) => ({
      spaceId: space.id,
      projectId,
      addedInGeneration: 1,
    })),
  );
  const [discussion] = await db
    .insert(schema.spaceDiscussions)
    .values({
      id: randomUUID(),
      scopeKind: "space",
      spaceId: space.id,
      title: "Package compatibility",
      createdByUserId: actor.id,
    })
    .returning();
  const proposal = {
    title: "Compatibility before launch",
    outcomeSummary: "Show the supported MAIster version",
    coverageKind: "release_coupled" as const,
    criteria: [
      { criterionId: "compatibility", summary: "Show required version" },
    ],
    items: [
      {
        itemId: "platform",
        projectId: core.id,
        title: "Explain required version",
        summary: "Show the engine limit before launch",
      },
      {
        itemId: "manifest",
        projectId: plugins.id,
        title: "Declare package minimum",
        summary: "Set compat.engine_min",
      },
      {
        itemId: "joint",
        projectId: plugins.id,
        title: "Check the combination",
        summary: "Exercise both platform versions",
      },
    ],
    edges: [
      {
        fromItemId: "platform",
        toItemId: "joint",
        kind: "blocks" as const,
        reason: "Needs platform behavior",
      },
      {
        fromItemId: "manifest",
        toItemId: "joint",
        kind: "blocks" as const,
        reason: "Needs package declaration",
      },
    ],
  };

  async function propose(
    number: number,
    text: string,
    draft: typeof proposal | null,
    expectedRevision: number | null,
    amendsInitiativeId?: string,
  ) {
    const sourceMessageId = randomUUID();
    const turnId = randomUUID();

    await db.insert(schema.spaceDiscussionMessages).values({
      id: sourceMessageId,
      discussionId: discussion.id,
      seq: BigInt(number * 2 - 1),
      role: "user",
      authorUserId: actor.id,
      body: text,
      contextEpoch: 1,
      scopeGeneration: 1,
    });
    await db.insert(schema.spaceDiscussionTurns).values({
      id: turnId,
      discussionId: discussion.id,
      triggerMessageId: sourceMessageId,
      requestedByUserId: actor.id,
      contextEpoch: 1,
      scopeGeneration: 1,
      selectedProjectIds: [core.id, plugins.id],
      status: "running",
    });
    const reply = draft
      ? `I prepared the proposal.${spaceProposalOpening}\n${JSON.stringify({ expectedRevision, amendsInitiativeId, proposal: draft })}\n\`\`\``
      : "Which target environment should we use?";
    const result = await db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx, {
        turnId,
        outcome: { status: "completed", reply },
      }),
    );

    expect(result?.status).toBe("completed");

    return (await getSpaceDiscussion(db, actor, discussion.id))
      .currentProposalId;
  }

  const proposalId = await propose(
    1,
    "How do we explain compatibility?",
    proposal,
    null,
  );

  expect(proposalId).not.toBeNull();
  const correction = "Atlas requires 4.2. Old runs remain read-only.";

  expect(
    await propose(
      2,
      correction,
      {
        ...proposal,
        criteria: [{ criterionId: "compatibility", summary: correction }],
      },
      1,
    ),
  ).toBe(proposalId);
  expect(await propose(3, "Stale edit", proposal, 1)).toBe(proposalId);
  expect(await propose(4, "Which environment did you mean?", null, null)).toBe(
    proposalId,
  );
  const [exportDiscussion] = await db
    .insert(schema.spaceDiscussions)
    .values({
      id: randomUUID(),
      scopeKind: "space",
      spaceId: space.id,
      title: "Export wording",
      createdByUserId: actor.id,
    })
    .returning();

  expect(
    (await getSpaceDiscussion(db, actor, exportDiscussion!.id))
      .currentProposalId,
  ).toBeNull();
  const draft = await getSpaceProposal(db, actor, discussion.id, proposalId!);

  expect(draft).toMatchObject({
    revision: 2,
    diff: { previousRevision: 1 },
    criteria: [{ summary: correction }],
  });
  const body = {
    expectedRevision: 2,
    expectedScopeGeneration: 1,
    payloadDigest: draft.payloadDigest,
  };

  const before = await database.pool.query(
    "SELECT (SELECT count(*) FROM tasks) AS tasks, (SELECT count(*) FROM task_relations) AS edges, (SELECT count(*) FROM domain_events) AS events",
  );

  await db
    .update(schema.projects)
    .set({ archivedAt: new Date() })
    .where(eq(schema.projects.id, plugins.id));
  await expect(
    confirmSpaceProposal(
      db,
      actor,
      discussion.id,
      proposalId!,
      body,
      "archived-project",
    ),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "project_withdrawn" },
  });
  await db
    .update(schema.projects)
    .set({ archivedAt: null })
    .where(eq(schema.projects.id, plugins.id));
  class InterruptedBeforeCommit extends Error {}
  await expect(
    db.transaction(async (tx) => {
      await confirmSpaceProposal(
        tx,
        actor,
        discussion.id,
        proposalId!,
        body,
        "crash-before-commit",
      );
      throw new InterruptedBeforeCommit(
        "Controlled rollback just before outer commit",
      );
    }),
  ).rejects.toBeInstanceOf(InterruptedBeforeCommit);
  const after = await database.pool.query(
    "SELECT (SELECT count(*) FROM tasks) AS tasks, (SELECT count(*) FROM task_relations) AS edges, (SELECT count(*) FROM domain_events) AS events",
  );

  expect(after.rows).toEqual(before.rows);
  const requests = await Promise.all([
    confirmSpaceProposal(
      db,
      actor,
      discussion.id,
      proposalId!,
      body,
      "concurrent-intent-a",
    ),
    confirmSpaceProposal(
      db,
      actor,
      discussion.id,
      proposalId!,
      body,
      "concurrent-intent-b",
    ),
  ]);

  expect(requests.filter((receipt) => receipt.created)).toHaveLength(1);
  expect(requests[0].confirmationId).toBe(requests[1].confirmationId);
  const detail = await getSpaceInitiative(
    db,
    actor,
    space.id,
    requests[0].initiativeId,
  );

  expect(detail.tasks).toHaveLength(3);
  expect(detail.tasks.find(({ itemId }) => itemId === "joint")?.blocked).toBe(
    true,
  );
  expect(detail.originDiscussionId).toBe(discussion.id);
  await expect(
    confirmSpaceProposal(
      db,
      actor,
      discussion.id,
      proposalId!,
      { ...body, payloadDigest: "a".repeat(64) },
      "concurrent-intent-a",
    ),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "idempotency_payload_mismatch" },
  });
  const newDraft = await propose(
    5,
    "Reverse the dependency",
    {
      ...proposal,
      edges: [
        ...proposal.edges,
        {
          fromItemId: "joint",
          toItemId: "platform",
          kind: "blocks",
          reason: "Conflicting prerequisite",
        },
      ],
    },
    null,
    requests[0].initiativeId,
  );

  expect(newDraft).not.toBe(proposalId);
  const amendment = await getSpaceProposal(db, actor, discussion.id, newDraft!);

  await expect(
    amendSpaceInitiative(
      db,
      actor,
      space.id,
      requests[0].initiativeId,
      {
        expectedAgreementRevision: 1,
        proposalId: newDraft!,
        expectedProposalRevision: amendment.revision,
        payloadDigest: amendment.payloadDigest,
      },
      "cycle-amendment",
    ),
  ).rejects.toMatchObject({
    code: "CONFLICT",
    details: { reason: "gating_cycle_detected" },
  });
  const afterCycle = await getSpaceInitiative(
    db,
    actor,
    space.id,
    requests[0].initiativeId,
  );

  expect(afterCycle.initiative.currentAgreementRevision).toBe(1);
  expect(afterCycle.tasks).toEqual(detail.tasks);
  const third = await seedProjectRow(database.db, { slug: "later-enrollment" });
  await db
    .insert(schema.spaceProjects)
    .values({ spaceId: space.id, projectId: third.id, addedInGeneration: 2 });
  await db
    .update(schema.spaces)
    .set({ scopeGeneration: 2 })
    .where(eq(schema.spaces.id, space.id));
  const mappedPlatform = detail.tasks.find(
    (item) => item.itemId === "platform",
  )!;
  await db
    .update(schema.tasks)
    .set({ status: "Done" })
    .where(eq(schema.tasks.id, mappedPlatform.taskId));
  const advanced = await getSpaceInitiative(
    db,
    actor,
    space.id,
    requests[0].initiativeId,
  );
  expect(advanced.participatingProjectIds).not.toContain(third.id);
  expect(
    new Set(advanced.tasks.map(({ stage }) => stage)).size,
  ).toBeGreaterThan(1);
  const overview = await getSpaceOverview(db, actor, space.id);
  expect(
    overview.standaloneProjects.map(({ projectId }) => projectId),
  ).toContain(third.id);
  expect(overview.pendingDecisionCount).toBe(
    (await listSpacePendingDecisions(db, actor, space.id)).length,
  );
});
