import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { SpaceDb } from "@/lib/spaces/access";
import type { SessionUser } from "@/lib/authz";

import { randomUUID } from "node:crypto";

import { expect } from "vitest";

export async function seedProposal(
  db: SpaceDb,
  {
    owner,
    visible,
    hidden,
    spaceId,
  }: { owner: SessionUser; visible: string; hidden: string; spaceId: string },
  coverageKind: "release_coupled" | "deliverable_only" = "deliverable_only",
) {
  const {
    createSpaceDiscussion,
    appendSpaceDiscussionMessage,
    getSpaceDiscussion,
  } = await import("@/lib/spaces/conversations");
  const { settleSpaceDiscussionTurnInTx } =
    await import("@/lib/spaces/scoped-turns");
  const { spaceProposalOpening } =
    await import("@/lib/spaces/proposal-contract");
  const { getSpaceProposal } = await import("@/lib/spaces/proposals");
  const { discussion } = await createSpaceDiscussion(db, owner, randomUUID(), {
    scopeKind: "space",
    spaceId,
    title: "Release coordination",
  });
  const discussionId = discussion.id;
  const proposal = {
    title: "Deployment",
    outcomeSummary: "Verify both services",
    coverageKind,
    criteria: [{ criterionId: "c1", summary: "Review" }],
    items: [visible, hidden].map((projectId, i) => ({
      projectId,
      itemId: "t" + i,
      title: "Service " + i,
      summary: "Verify service " + i,
    })),
    edges: [
      {
        fromItemId: "t0",
        toItemId: "t1",
        kind: "blocks" as const,
        reason: "Dependency",
      },
    ],
  };

  async function start() {
    let id = "";

    await appendSpaceDiscussionMessage(
      db,
      owner,
      discussionId,
      randomUUID(),
      {
        clientMessageId: randomUUID(),
        invokeLibrarian: true,
        body: "Please coordinate",
        selectedProjectIds: [visible, hidden],
        expectedScopeGeneration: discussion.scopeGeneration,
      },
      {
        onTurnQueued: (turnId) => {
          id = turnId;
        },
      },
    );
    expect(id).toBeTruthy();

    return id;
  }
  async function settle(
    turnId: string,
    expectedRevision: number | null,
    amendsInitiativeId?: string,
    replacement = proposal,
  ) {
    const reply =
      "Ready." +
      spaceProposalOpening +
      "\n" +
      JSON.stringify({
        expectedRevision,
        amendsInitiativeId,
        proposal: replacement,
      }) +
      "\n```";

    await db.transaction((tx) =>
      settleSpaceDiscussionTurnInTx(tx, {
        turnId,
        fromStatuses: ["queued"],
        outcome: { status: "completed", reply },
      }),
    );
    const id = (await getSpaceDiscussion(db, owner, discussionId))
      .currentProposalId;

    expect(id).toBeTruthy();

    return id!;
  }
  const proposalId = await settle(await start(), null);
  const head = await getSpaceProposal(db, owner, discussionId, proposalId);
  const publish = async () => {
    const { confirmSpaceProposal } = await import("@/lib/spaces/confirm");

    const { previewSpaceProposal } = await import("@/lib/spaces/confirm");
    const publication = {
      expectedRevision: 1,
      contextEpoch: 1,
      expectedScopeGeneration: discussion.scopeGeneration,
      payloadDigest: head.payloadDigest,
      taskPublications: proposal.items,
    };
    const { previewId } = await previewSpaceProposal(
      db,
      owner,
      discussionId,
      proposalId,
      publication,
    );

    return confirmSpaceProposal(
      db,
      owner,
      discussionId,
      proposalId,
      { ...publication, previewId },
      randomUUID(),
    );
  };

  return {
    db,
    discussion,
    discussionId,
    proposalId,
    proposal,
    head,
    publish,
    start,
    settle,
  };
}

export async function evidenceFixture(
  db: NodePgDatabase,
  actor: SessionUser,
  projectId: string,
  taskId: string,
) {
  const { seedScratchRun } = await import("@/test-support/execution-host-seed");
  const { contentDigest } = await import("@/lib/evaluations/digest");
  const schema = await import("@/lib/db/schema");
  const { runId } = await seedScratchRun(db, {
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

  return sample;
}
