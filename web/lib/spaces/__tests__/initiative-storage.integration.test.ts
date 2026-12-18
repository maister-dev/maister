import { afterAll, beforeAll, expect, it, vi } from "vitest";

import {
  startMainAndBrainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", crypto.randomUUID());
  database = await startMainAndBrainPostgresTestDb({
    databaseName: "space_initiative_storage_it",
  });
});

afterAll(async () => {
  vi.unstubAllEnvs();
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

it("IT-SPC-08 IT-SPC-09 IT-SDS-08 IT-EDGE-SPC-03 IT-EDGE-SPC-04 refines a project-scoped draft and materializes one batch under two concurrent keys", async () => {
  const { randomUUID } = await import("node:crypto");
  const schema = await import("@/lib/db/schema");
  const { seedProjectRow } = await import("@/test-support/execution-host-seed");
  const { getSpaceProposal } = await import("../proposals");
  const { getSpaceDiscussion } = await import("../conversations");
  const { settleSpaceDiscussionTurnInTx } = await import("../scoped-turns");
  const { spaceProposalOpening } = await import("../proposal-contract");
  const {
    amendSpaceInitiative,
    confirmSpaceProposal,
    previewSpaceProposal,
    previewSpaceAmendment,
  } = await import("../confirm");
  const { getSpaceInitiative } = await import("../initiatives");
  const { getSpaceOverview } = await import("../overview");
  const { listSpacePendingDecisions } = await import("../attention");
  const { eq } = await import("drizzle-orm");
  const { drizzle } = await import("drizzle-orm/node-postgres");
  const db = drizzle(database.pool, { schema });
  const actor = {
    id: randomUUID(),
    role: "member" as const,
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

  await db.insert(schema.projectMembers).values(
    [core.id, plugins.id].map((projectId) => ({
      projectId,
      userId: actor.id,
      role: "owner" as const,
    })),
  );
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
    if (number === 1 || number === 6) {
      await db.insert(schema.spaceDiscussionTurnSources).values({
        turnId,
        projectId: core.id,
        sourceKind: "repo_file",
        sourceId: "docs/compatibility.md",
        sourceRevision: "a".repeat(40),
        restrictionClass: "project_repo_file",
        disclosed: true,
      });
    }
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
    nativeTaskPublicationRequiredItemIds: ["platform", "manifest", "joint"],
  });
  const body = {
    contextEpoch: 1,
    expectedRevision: 2,
    expectedScopeGeneration: 1,
    payloadDigest: draft.payloadDigest,
  };

  await expect(
    confirmSpaceProposal(
      db,
      actor,
      discussion.id,
      proposalId!,
      { ...body, previewId: "unreviewed" },
      "publication-required",
    ),
  ).rejects.toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "task_publication_required" },
  });
  const taskPublications = draft.items.map(({ itemId, projectId }, index) => ({
    itemId,
    projectId,
    title: `Compatibility follow-up ${index + 1}`,
    summary: "Verify the version messaging on the board.",
  }));
  const selection = { ...body, taskPublications };
  const authorizedBody = {
    ...selection,
    previewId: (
      await previewSpaceProposal(
        db,
        actor,
        discussion.id,
        proposalId!,
        selection,
      )
    ).previewId,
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
      authorizedBody,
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
        authorizedBody,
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
      authorizedBody,
      "concurrent-intent-a",
    ),
    confirmSpaceProposal(
      db,
      actor,
      discussion.id,
      proposalId!,
      authorizedBody,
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
  const pluginNativeTasks = await database.pool.query(
    "SELECT title, prompt FROM tasks WHERE project_id=$1 ORDER BY title",
    [plugins.id],
  );

  expect(pluginNativeTasks.rows).toEqual(
    taskPublications
      .filter(({ projectId }) => projectId === plugins.id)
      .map(({ title, summary }) => ({ title, prompt: summary })),
  );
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
      {
        ...authorizedBody,
        taskPublications: [
          ...taskPublications.slice(0, 2),
          {
            ...taskPublications[2]!,
            title: "Different native title",
          },
        ],
      },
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

  const cyclic = {
    expectedScopeGeneration: 1,
    contextEpoch: 1,
    expectedAgreementRevision: 1,
    proposalId: newDraft!,
    expectedProposalRevision: amendment.revision,
    payloadDigest: amendment.payloadDigest,
  };
  const cyclePreview = await previewSpaceAmendment(
    db,
    actor,
    space.id,
    requests[0].initiativeId,
    cyclic,
  );

  await expect(
    amendSpaceInitiative(
      db,
      actor,
      space.id,
      requests[0].initiativeId,
      {
        contextEpoch: 1,
        expectedScopeGeneration: 1,
        previewId: cyclePreview.previewId,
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

  await db.insert(schema.projectMembers).values({
    projectId: third.id,
    userId: actor.id,
    role: "owner",
  });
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
  const corrected = await propose(
    6,
    "Clarify the shared outcome and keep the valid dependencies",
    {
      ...proposal,
      outcomeSummary: "Show the exact compatible version",
      items: proposal.items.map((item) =>
        item.itemId === "manifest"
          ? { ...item, summary: "Review the current manifest field" }
          : item,
      ),
    },
    amendment.revision,
    requests[0].initiativeId,
  );

  expect(corrected).toBe(newDraft);
  const revision = await getSpaceProposal(db, actor, discussion.id, corrected!);

  expect(revision.nativeTaskPublicationRequiredItemIds).toEqual(["manifest"]);
  const amendmentBody = {
    contextEpoch: 1,
    expectedScopeGeneration: 1,
    expectedAgreementRevision: 1,
    proposalId: corrected!,
    expectedProposalRevision: revision.revision,
    payloadDigest: revision.payloadDigest,
  };
  const identity = [db, actor, space.id, requests[0].initiativeId] as const;

  await expect(
    amendSpaceInitiative(
      ...identity,
      { ...amendmentBody, previewId: "unreviewed" },
      "amend-publication-required",
    ),
  ).rejects.toMatchObject({
    code: "UNAUTHORIZED",
    details: { reason: "task_publication_required" },
  });
  const amendmentSelection = {
    ...amendmentBody,
    taskPublications: [
      {
        itemId: "manifest",
        projectId: plugins.id,
        title: "Review the published package",
        summary: "Verify the version stated on the package board.",
      },
    ],
  };
  const authorizedAmendment = {
    ...amendmentSelection,
    previewId: (await previewSpaceAmendment(...identity, amendmentSelection))
      .previewId,
  };
  const saved = await amendSpaceInitiative(
    ...identity,
    authorizedAmendment,
    "amend-agreement",
  );

  expect(saved).toMatchObject({
    agreementRevision: 2,
    initiativeId: requests[0].initiativeId,
    created: true,
  });
  expect(saved.tasks.map((row) => row.taskId).sort()).toEqual(
    detail.tasks.map((row) => row.taskId).sort(),
  );
  expect(
    await amendSpaceInitiative(
      ...identity,
      authorizedAmendment,
      "amend-agreement",
    ),
  ).toMatchObject({
    confirmationId: saved.confirmationId,
    created: false,
  });
  const published = await database.pool.query(
    "SELECT title, prompt FROM tasks WHERE id=$1",
    [saved.tasks.find(({ itemId }) => itemId === "manifest")?.taskId],
  );

  expect(published.rows).toEqual([
    {
      title: authorizedAmendment.taskPublications[0]!.title,
      prompt: authorizedAmendment.taskPublications[0]!.summary,
    },
  ]);
  expect(await getSpaceInitiative(...identity)).toMatchObject({
    outcomeSummary: "Show the exact compatible version",
    initiative: { currentAgreementRevision: 2 },
  });
});
