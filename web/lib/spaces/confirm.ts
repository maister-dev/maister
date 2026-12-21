import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { ProjectAction } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type {
  SpaceInitiativeAmendmentInput,
  SpaceProposalConfirmInput,
  SpaceProposalConfirmReceipt,
  SpaceProposalEdge,
  SpaceProposalItem,
} from "./proposal-contract";

import { randomUUID, timingSafeEqual } from "node:crypto";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { assertSpaceWritable, requireSpaceRole, spaceNotFound } from "./access";
import {
  authorizeDiscussionAccessInTx,
  emitSpaceDiscussionEventInTx,
} from "./conversations";
import { proposalEdgeKey } from "./proposal-contract";
import { canReadProposalRevision, changesNativeTaskText } from "./proposals";

import {
  projects,
  spaceAgreementRevisions,
  spaceIdempotencyRecords,
  spaceInitiativeConfirmations,
  spaceInitiativeTasks,
  spaceInitiatives,
  spaceProposalRevisions,
  spaceProposals,
  spaceProjects,
  spaceReviewBases,
  taskRelations,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { cursorSignature } from "@/lib/cursor-signature";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { createTaskInTransaction, updateTask } from "@/lib/services/tasks";
import { addTaskRelation, removeTaskRelation } from "@/lib/social/relations";

const log = pino({
  name: "spaces.confirm",
  level: process.env.LOG_LEVEL ?? "info",
});

type Receipt = SpaceProposalConfirmReceipt;
type TaskRef = Receipt["tasks"][number];

function conflict(reason: string): never {
  throw new MaisterError(
    "CONFLICT",
    "Initiative confirmation is no longer applicable",
    { details: { reason } },
  );
}

export async function lockRelationProjects(
  tx: SpaceDb,
  viewerId: string,
  spaceId: string,
  requirements: Map<string, Set<ProjectAction>>,
): Promise<void> {
  const ids = [...requirements.keys()].sort();

  if (!ids.length) return;
  const visible = await tx.execute(sql`SELECT p.id FROM projects p
    JOIN users u ON u.id=${viewerId} AND u.account_status='active' AND NOT u.must_change_password
    WHERE p.id IN ${ids} AND p.archived_at IS NULL AND (u.role='admin' OR EXISTS(
      SELECT 1 FROM project_members pm WHERE pm.user_id=u.id AND pm.project_id=p.id))`);

  if (visible.rows.length !== ids.length) throw spaceNotFound();
  await lockEligibleProjects(tx, viewerId, spaceId, requirements);
}

async function lockEligibleProjects(
  tx: SpaceDb,
  viewerId: string,
  spaceId: string,
  requirements: Map<string, Set<ProjectAction>>,
): Promise<void> {
  const ids = [...requirements.keys()].sort();

  if (!ids.length) return;
  const projectRows = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(and(inArray(projects.id, ids), isNull(projects.archivedAt)))
    .orderBy(asc(projects.id))
    .for("update");
  const enrolled = await tx
    .select({ id: spaceProjects.projectId })
    .from(spaceProjects)
    .where(
      and(
        eq(spaceProjects.spaceId, spaceId),
        eq(spaceProjects.status, "active"),
        inArray(spaceProjects.projectId, ids),
      ),
    );

  if (projectRows.length !== ids.length || enrolled.length !== ids.length)
    conflict("project_withdrawn");
  for (const id of ids) {
    if (
      !(await lockProjectWriteGrant(tx, id, viewerId, [
        ...requirements.get(id)!,
      ]))
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current task and relation grants are required in the affected projects",
      );
    }
  }
}

async function addOwnedRelation(
  tx: SpaceDb,
  actorId: string,
  spaceId: string,
  initiativeId: string | null,
  from: Pick<TaskRef, "taskId" | "projectId">,
  to: Pick<TaskRef, "taskId" | "projectId">,
  kind: SpaceProposalEdge["kind"],
): Promise<string> {
  try {
    const result = await addTaskRelation(
      {
        projectId: from.projectId,
        fromTaskId: from.taskId,
        toTaskId: to.taskId,
        kind,
        actor: { type: "user", id: actorId },
      },
      tx,
    );
    const predicate = and(
      eq(taskRelations.fromTaskId, from.taskId),
      eq(taskRelations.toTaskId, to.taskId),
      eq(taskRelations.kind, kind),
    );

    if (result.created) {
      const [owned] = await tx
        .update(taskRelations)
        .set({ spaceId, initiativeId })
        .where(predicate)
        .returning({ id: taskRelations.id });

      if (owned) return owned.id;
    }
    const [existing] = await tx
      .select({
        id: taskRelations.id,
        spaceId: taskRelations.spaceId,
        initiativeId: taskRelations.initiativeId,
      })
      .from(taskRelations)
      .where(predicate);

    if (!existing)
      throw new MaisterError("CRASH", "Created relation disappeared");
    if (existing.spaceId !== spaceId || existing.initiativeId !== initiativeId)
      conflict("relation_already_owned");

    return existing.id;
  } catch (error) {
    if (isMaisterError(error) && error.code === "CONFLICT") {
      conflict(
        error.details?.reason === "relation_already_owned"
          ? "relation_already_owned"
          : error.details?.reason === "dependency_graph_too_large"
            ? "dependency_graph_too_large"
            : "gating_cycle_detected",
      );
    }
    throw error;
  }
}

type PublicationActor = SessionUser & { knowledgeTokenId?: string };
type Selection = Omit<SpaceProposalConfirmInput, "previewId"> & {
  discussionId: string;
  proposalId: string;
  amendment?: {
    initiativeId: string;
    spaceId: string;
    expectedAgreementRevision: number;
  };
};
type Consent = { key: string; previewId: string };
type Preview = {
  previewId: string;
  digest: string;
  expiresAt: string;
  taskPublications: SpaceProposalItem[];
  audience: string[];
  expectedScopeGeneration: number;
  expectedHead: string;
};

function publicationProof(digest: string, expires: number) {
  return (
    String(expires) +
    "." +
    cursorSignature(
      "initiative-publication-v2",
      digest + "." + expires,
    ).toString("hex")
  );
}
function checkProof(digest: string, previewId: string) {
  const expires = Number(previewId.split(".")[0]);
  const actual = Buffer.from(previewId);
  const expected = Buffer.from(publicationProof(digest, expires));

  if (
    !Number.isSafeInteger(expires) ||
    expires <= Date.now() ||
    actual.length !== expected.length ||
    !timingSafeEqual(actual, expected)
  )
    conflict("proposal_revision_stale");
}

async function materialize(
  db: SpaceDb,
  viewer: PublicationActor,
  request: Selection,
): Promise<Preview>;
async function materialize(
  db: SpaceDb,
  viewer: PublicationActor,
  request: Selection,
  consent: Consent,
): Promise<Receipt>;
async function materialize(
  db: SpaceDb,
  viewer: PublicationActor,
  request: Selection,
  consent?: Consent,
): Promise<Receipt | Preview> {
  return db.transaction(async (tx) => {
    const { discussion, space, spaceRole } =
      await authorizeDiscussionAccessInTx(tx, viewer, request.discussionId, {
        forUpdate: true,
        requireWrite: true,
        projectLock: "deferred",
      });

    if (
      !space ||
      discussion.scopeKind !== "space" ||
      (request.amendment && request.amendment.spaceId !== space.id)
    )
      throw spaceNotFound();
    assertSpaceWritable(space);
    const [head] = await tx
      .select()
      .from(spaceProposals)
      .where(
        and(
          eq(spaceProposals.id, request.proposalId),
          eq(spaceProposals.discussionId, discussion.id),
        ),
      )
      .for("update");

    if (!head) throw spaceNotFound();
    const [revision] = await tx
      .select()
      .from(spaceProposalRevisions)
      .where(
        and(
          eq(spaceProposalRevisions.proposalId, head.id),
          eq(spaceProposalRevisions.revision, request.expectedRevision),
        ),
      );

    if (!revision) conflict("proposal_revision_stale");
    if (!(await canReadProposalRevision(tx, viewer, revision)))
      throw spaceNotFound();
    if (head.proposedOwnerUserId !== viewer.id && spaceRole !== "owner") {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Only the proposal owner or a Space owner can confirm",
      );
    }

    const publications = [...(request.taskPublications ?? [])].sort((a, b) =>
      a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0,
    );
    const legacy = {
      v: 1,
      proposalId: head.id,
      expectedRevision: request.expectedRevision,
      expectedScopeGeneration: request.expectedScopeGeneration,
      payloadDigest: request.payloadDigest,
      amendment: request.amendment,
      ...(publications.length ? { taskPublications: publications } : {}),
    };
    const digest = contentDigest({
      ...legacy,
      v: 2,
      contextEpoch: request.contextEpoch,
    });
    const legacyDigest = contentDigest({
      ...legacy,
      expectedScopeGeneration: request.amendment
        ? undefined
        : request.expectedScopeGeneration,
    });
    const matches = (stored: string) =>
      stored === digest || stored === legacyDigest;
    const idemWhere = and(
      eq(spaceIdempotencyRecords.principalUserId, viewer.id),
      eq(spaceIdempotencyRecords.scopeKind, "proposal"),
      eq(spaceIdempotencyRecords.resourceId, head.id),
      eq(spaceIdempotencyRecords.idempotencyKey, consent?.key ?? ""),
    );
    const [replay] = await tx
      .select()
      .from(spaceIdempotencyRecords)
      .where(idemWhere);

    if (replay && !matches(replay.requestDigest))
      conflict("idempotency_payload_mismatch");
    if (revision.payloadDigest !== request.payloadDigest)
      conflict("proposal_revision_stale");

    const [logical] = await tx
      .select()
      .from(spaceInitiativeConfirmations)
      .where(
        and(
          eq(spaceInitiativeConfirmations.proposalId, head.id),
          eq(spaceInitiativeConfirmations.proposalRevision, revision.revision),
        ),
      );

    if (logical && !matches(logical.requestDigest))
      conflict("proposal_revision_stale");
    const amendment = request.amendment;

    if (!replay) {
      if (
        discussion.scopeGeneration !== request.expectedScopeGeneration ||
        discussion.contextEpoch !== request.contextEpoch
      )
        conflict("scope_generation_mismatch");
      if (
        head.currentRevision !== revision.revision ||
        revision.scopeGeneration !== discussion.scopeGeneration
      )
        conflict("proposal_revision_stale");
    }
    if (!logical && head.status !== "draft")
      conflict("proposal_revision_stale");
    if (
      !logical &&
      (head.linkedInitiativeId ?? null) !== (amendment?.initiativeId ?? null)
    )
      conflict("stale_revision");

    const itemMap = new Map(revision.items.map((item) => [item.itemId, item]));
    const grants = new Map<string, Set<ProjectAction>>();
    const grant = (id: string, action: ProjectAction): void => {
      const actions = grants.get(id) ?? new Set();

      actions.add(action);
      grants.set(id, actions);
    };

    for (const item of revision.items) grant(item.projectId, "createTask");
    for (const edge of revision.edges) {
      grant(itemMap.get(edge.fromItemId)!.projectId, "manageTaskRelations");
      grant(itemMap.get(edge.toItemId)!.projectId, "manageTaskRelations");
    }
    for (const ref of revision.visibilityRefs) {
      if (ref.projectId) {
        grant(
          ref.projectId,
          ref.sourceKind === "board" ||
            ref.sourceKind === "discussion" ||
            ref.sourceKind === "reference"
            ? "readBoard"
            : ref.sourceKind === "brain"
              ? "readBrain"
              : "readRepoFiles",
        );
      }
    }

    const initiativeId = amendment?.initiativeId ?? randomUUID();
    const prior = amendment
      ? await tx
          .select()
          .from(spaceInitiatives)
          .where(
            and(
              eq(spaceInitiatives.id, initiativeId),
              eq(spaceInitiatives.spaceId, space.id),
            ),
          )
          .for("update")
      : [];
    const previous = prior[0];

    if (amendment) {
      if (!previous) throw spaceNotFound();
      if (previous.ownerUserId !== viewer.id && spaceRole !== "owner")
        throw new MaisterError(
          "UNAUTHORIZED",
          "Only the initiative owner or a Space owner can amend",
        );
      if (previous.originDiscussionId !== discussion.id) throw spaceNotFound();
      if (
        !logical &&
        previous.currentAgreementRevision !==
          amendment.expectedAgreementRevision
      )
        conflict("stale_revision");
    }
    const previousMappings = previous
      ? await tx
          .select()
          .from(spaceInitiativeTasks)
          .where(
            and(
              eq(spaceInitiativeTasks.initiativeId, previous.id),
              eq(
                spaceInitiativeTasks.agreementRevision,
                amendment!.expectedAgreementRevision,
              ),
            ),
          )
      : [];
    const mappingByItem = new Map(
      previousMappings.map((mapping) => [mapping.proposalItemId, mapping]),
    );
    const [previousDraft] = previous
      ? await tx
          .select({
            items: spaceProposalRevisions.items,
            edges: spaceProposalRevisions.edges,
          })
          .from(spaceAgreementRevisions)
          .innerJoin(
            spaceProposalRevisions,
            and(
              eq(
                spaceProposalRevisions.proposalId,
                spaceAgreementRevisions.proposalId,
              ),
              eq(
                spaceProposalRevisions.revision,
                spaceAgreementRevisions.proposalRevision,
              ),
            ),
          )
          .where(
            and(
              eq(spaceAgreementRevisions.initiativeId, previous.id),
              eq(
                spaceAgreementRevisions.agreementRevision,
                amendment!.expectedAgreementRevision,
              ),
            ),
          )
      : [];
    const newEdgeKeys = new Set(revision.edges.map(proposalEdgeKey));
    const withdrawnEdges = (previousDraft?.edges ?? []).filter(
      (edge) => !newEdgeKeys.has(proposalEdgeKey(edge)),
    );

    for (const edge of withdrawnEdges) {
      for (const item of [edge.fromItemId, edge.toItemId]) {
        const projectId = mappingByItem.get(item)?.projectId;

        if (projectId) grant(projectId, "manageTaskRelations");
      }
    }
    const oldItems = new Map(
      previousDraft?.items.map((item) => [item.itemId, item]),
    );
    const required = new Map<string, string>();

    for (const item of revision.items) {
      const mapping = mappingByItem.get(item.itemId);

      if (mapping && mapping.projectId !== item.projectId)
        conflict("stale_revision");
      if (
        !mapping?.taskId ||
        changesNativeTaskText(item, oldItems.get(item.itemId))
      ) {
        required.set(item.itemId, item.projectId);
        if (mapping?.taskId) grant(item.projectId, "editTask");
      }
    }
    await lockEligibleProjects(tx, viewer.id, space.id, grants);
    if (!(await canReadProposalRevision(tx, viewer, revision)))
      throw spaceNotFound();

    const audience = [
      ...new Set(revision.items.map((item) => item.projectId)),
    ].sort();
    const proofDigest = async () =>
      contentDigest({
        action: amendment ? "amend" : "confirm",
        actor: viewer.id,
        token: viewer.knowledgeTokenId ?? null,
        discussion: discussion.id,
        digest,
        audience,
        spaceId: space.id,
        generation: space.scopeGeneration,
        scope: discussion.scopeGeneration,
        epoch: discussion.contextEpoch,
        members: (
          await tx.execute(
            sql`SELECT project_id,user_id,role FROM project_members WHERE project_id=ANY(${sql.param(audience)}::text[]) ORDER BY project_id,user_id FOR SHARE`,
          )
        ).rows,
      });

    if (consent && logical) {
      if (amendment && amendment.initiativeId !== logical.initiativeId)
        throw spaceNotFound();
      if (!replay && logical.idempotencyKey !== consent.key)
        checkProof(await proofDigest(), consent.previewId);
      const receipt: Receipt = {
        ...logical.receipt,
        created: false,
        tasks: logical.receipt.tasks.map((item) => ({
          ...item,
          taskKey: item.taskKey ?? null,
        })),
        edges:
          logical.receipt.edges ??
          revision.edges.map(({ fromItemId, toItemId, kind }) => ({
            fromItemId,
            toItemId,
            kind,
            relationId: null,
          })),
      };

      await remember(receipt);

      return receipt;
    }
    if (logical) conflict("proposal_revision_stale");
    async function remember(receipt: Receipt): Promise<void> {
      if (!consent || !space || !head)
        throw new MaisterError("CRASH", "Missing agreement identity");
      if (replay) return;
      await tx.insert(spaceIdempotencyRecords).values({
        principalUserId: viewer.id,
        spaceId: space.id,
        scopeKind: "proposal",
        resourceId: head.id,
        idempotencyKey: consent.key,
        requestDigest: digest,
        responseStatus: 200,
        responseJson: receipt,
        expiresAt: new Date(Date.now() + 90 * 86400_000),
      });
    };

    // A Space transcript can shape generated task text independently of the
    // recorded sources. Only an explicit destination statement may cross into
    // a native task whose own project readers are a different audience.
    const nativeWrites = new Map<string, SpaceProposalItem>();

    for (const publication of publications) {
      if (required.get(publication.itemId) !== publication.projectId)
        conflict("stale_revision");
      required.delete(publication.itemId);
      nativeWrites.set(publication.itemId, publication);
    }
    if (required.size > 0) {
      log.warn(
        {
          proposalId: head.id,
          revision: revision.revision,
          itemCount: required.size,
        },
        "space proposal requires destination task statements",
      );
      throw new MaisterError(
        "UNAUTHORIZED",
        "Supply a destination task title and statement for each required proposal item",
        { details: { reason: "task_publication_required" } },
      );
    }

    const proof = await proofDigest();

    if (!consent) {
      const expires = Date.now() + 300_000;

      return {
        previewId: publicationProof(proof, expires),
        expiresAt: new Date(expires).toISOString(),
        digest: proof,
        taskPublications: publications,
        audience,
        expectedScopeGeneration: discussion.scopeGeneration,
        expectedHead: String(revision.revision),
      };
    }
    checkProof(proof, consent.previewId);
    const agreementRevision = (previous?.currentAgreementRevision ?? 0) + 1;

    if (!previous) {
      const [next] = await tx
        .select({
          key: sql<number>`COALESCE(max(${spaceInitiatives.keySeq}), 0)::int + 1`,
        })
        .from(spaceInitiatives)
        .where(eq(spaceInitiatives.spaceId, space.id));

      await tx.insert(spaceInitiatives).values({
        id: initiativeId,
        spaceId: space.id,
        keySeq: next.key,
        title: revision.title,
        outcomeSummary: revision.outcomeSummary,
        coverageKind: revision.coverageKind,
        ownerUserId: head.proposedOwnerUserId ?? viewer.id,
        originDiscussionId: discussion.id,
        originMessageId: revision.sourceMessageId,
      });
    } else {
      await tx
        .update(spaceReviewBases)
        .set({ status: "stale", updatedAt: new Date() })
        .where(
          and(
            eq(spaceReviewBases.initiativeId, initiativeId),
            eq(
              spaceReviewBases.agreementRevision,
              previous.currentAgreementRevision,
            ),
            eq(spaceReviewBases.status, "open"),
          ),
        );
      await tx
        .update(spaceInitiatives)
        .set({
          title: revision.title,
          outcomeSummary: revision.outcomeSummary,
          coverageKind: revision.coverageKind,
          status: "active",
          currentAgreementRevision: agreementRevision,
          currentReviewGeneration: previous.currentReviewGeneration + 1,
          revision: previous.revision + 1,
          updatedAt: new Date(),
        })
        .where(eq(spaceInitiatives.id, previous.id));
    }
    await tx.insert(spaceAgreementRevisions).values({
      id: randomUUID(),
      initiativeId,
      agreementRevision,
      proposalId: head.id,
      proposalRevision: revision.revision,
      coverageKind: revision.coverageKind,
      participatingProjectIds: [
        ...new Set(revision.items.map((item) => item.projectId)),
      ],
      criteria: revision.criteria,
      confirmedByUserId: viewer.id,
      amendmentDiff: revision.diff,
    });

    const confirmationId = randomUUID();
    const taskRefsByItem = new Map<string, TaskRef>();

    for (const item of revision.items) {
      const previousMapping = mappingByItem.get(item.itemId);
      const nativeWrite = nativeWrites.get(item.itemId);
      let taskId = previousMapping?.taskId;

      if (nativeWrite) {
        const text = {
          title: nativeWrite.title,
          prompt: nativeWrite.summary || nativeWrite.title,
        };

        if (taskId) {
          await updateTask(taskId, item.projectId, text, tx);
        } else {
          taskId = (
            await createTaskInTransaction(
              text,
              {
                projectId: item.projectId,
                actorUserId: viewer.id,
              },
              tx,
            )
          ).taskId;
        }
      }
      if (!taskId) conflict("stale_revision");
      const [published] = await tx
        .select({ number: tasks.number, prefix: projects.taskKey })
        .from(tasks)
        .innerJoin(projects, eq(projects.id, tasks.projectId))
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, item.projectId)));

      if (!published) conflict("stale_revision");
      const ref = {
        itemId: item.itemId,
        taskId,
        projectId: item.projectId,
        taskKey: published.prefix + "-" + published.number,
      };

      taskRefsByItem.set(item.itemId, ref);
      await tx.insert(spaceInitiativeTasks).values({
        id: randomUUID(),
        initiativeId,
        agreementRevision,
        proposalItemId: item.itemId,
        taskId,
        projectId: item.projectId,
        state: previousMapping?.taskId ? "retained" : "active",
      });
    }

    for (const old of previousMappings) {
      if (taskRefsByItem.has(old.proposalItemId)) continue;
      await tx
        .update(spaceInitiativeTasks)
        .set({ state: "superseded", supersededByRevision: agreementRevision })
        .where(eq(spaceInitiativeTasks.id, old.id));
    }
    for (const edge of withdrawnEdges) {
      const from = mappingByItem.get(edge.fromItemId);
      const to = mappingByItem.get(edge.toItemId);

      if (!from?.taskId || !from.projectId || !to?.taskId) continue;
      const [owned] = await tx
        .select({ id: taskRelations.id })
        .from(taskRelations)
        .where(
          and(
            eq(taskRelations.initiativeId, initiativeId),
            eq(taskRelations.fromTaskId, from.taskId),
            eq(taskRelations.toTaskId, to.taskId),
            eq(taskRelations.kind, edge.kind),
          ),
        )
        .for("update");

      if (!owned) continue;
      await removeTaskRelation(
        {
          projectId: from.projectId,
          fromTaskId: from.taskId,
          toTaskId: to.taskId,
          kind: edge.kind,
          actor: { type: "user", id: viewer.id },
        },
        tx,
      );
    }
    const edges: NonNullable<Receipt["edges"]> = [];

    for (const edge of revision.edges) {
      const relationId = await addOwnedRelation(
        tx,
        viewer.id,
        space.id,
        initiativeId,
        taskRefsByItem.get(edge.fromItemId)!,
        taskRefsByItem.get(edge.toItemId)!,
        edge.kind,
      );

      edges.push({
        fromItemId: edge.fromItemId,
        toItemId: edge.toItemId,
        kind: edge.kind,
        relationId,
      });
    }
    const receipt: Receipt = {
      version: 2,
      edges,
      initiativeId,
      agreementRevision,
      confirmationId,
      created: true,
      tasks: [...taskRefsByItem.values()],
    };

    await tx.insert(spaceInitiativeConfirmations).values({
      id: confirmationId,
      initiativeId,
      agreementRevision,
      proposalId: head.id,
      proposalRevision: revision.revision,
      confirmedByUserId: viewer.id,
      idempotencyKey: consent.key,
      requestDigest: digest,
      receipt,
    });
    await tx
      .update(spaceProposals)
      .set({
        status: "confirmed",
        linkedInitiativeId: initiativeId,
        updatedAt: new Date(),
      })
      .where(eq(spaceProposals.id, head.id));
    await remember(receipt);
    await emitSpaceDiscussionEventInTx(tx, discussion, {
      eventType: "discussion.changed",
      changeKind: "initiative_confirmed",
      entityId: head.id,
    });
    log.info(
      {
        confirmationId,
        initiativeId,
        agreementRevision,
        itemCount: receipt.tasks.length,
      },
      "space proposal materialized",
    );

    return receipt;
  });
}

export function confirmSpaceProposal(
  db: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  proposalId: string,
  input: SpaceProposalConfirmInput,
  key: string,
): Promise<Receipt> {
  return materialize(
    db,
    viewer,
    { discussionId, proposalId, ...input },
    { key, previewId: input.previewId },
  );
}

export function previewSpaceProposal(
  db: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  proposalId: string,
  input: Omit<SpaceProposalConfirmInput, "previewId">,
) {
  return materialize(db, viewer, { discussionId, proposalId, ...input });
}

type Amendment = Omit<SpaceInitiativeAmendmentInput, "previewId">;
async function amendmentRequest(
  db: SpaceDb,
  spaceId: string,
  initiativeId: string,
  input: Amendment,
): Promise<Selection> {
  const [proposal] = await db
    .select({ discussionId: spaceProposals.discussionId })
    .from(spaceProposals)
    .where(
      and(
        eq(spaceProposals.id, input.proposalId),
        eq(spaceProposals.spaceId, spaceId),
      ),
    );

  if (!proposal) throw spaceNotFound();

  return {
    discussionId: proposal.discussionId,
    proposalId: input.proposalId,
    expectedRevision: input.expectedProposalRevision,
    expectedScopeGeneration: input.expectedScopeGeneration,
    contextEpoch: input.contextEpoch,
    payloadDigest: input.payloadDigest,
    taskPublications: input.taskPublications,
    amendment: {
      initiativeId,
      spaceId,
      expectedAgreementRevision: input.expectedAgreementRevision,
    },
  };
}
export async function previewSpaceAmendment(
  db: SpaceDb,
  viewer: SessionUser,
  spaceId: string,
  initiativeId: string,
  input: Amendment,
) {
  return materialize(
    db,
    viewer,
    await amendmentRequest(db, spaceId, initiativeId, input),
  );
}
export async function amendSpaceInitiative(
  db: SpaceDb,
  viewer: SessionUser,
  spaceId: string,
  initiativeId: string,
  input: SpaceInitiativeAmendmentInput,
  key: string,
) {
  return materialize(
    db,
    viewer,
    await amendmentRequest(db, spaceId, initiativeId, input),
    { key, previewId: input.previewId },
  );
}

export function createSpaceRelation(
  db: SpaceDb,
  viewer: SessionUser,
  spaceId: string,
  input: {
    fromTaskId: string;
    toTaskId: string;
    kind: SpaceProposalEdge["kind"];
    expectedScopeGeneration: number;
  },
  key: string,
): Promise<typeof input & { relationId: string; spaceId: string }> {
  return db.transaction(async (tx) => {
    const { space } = await requireSpaceRole(
      tx,
      spaceId,
      viewer.id,
      "contributor",
      { forUpdate: true },
    );

    assertSpaceWritable(space);
    if (space.scopeGeneration !== input.expectedScopeGeneration)
      conflict("scope_generation_mismatch");
    const endpoints = await tx
      .select({ id: tasks.id, projectId: tasks.projectId })
      .from(tasks)
      .where(inArray(tasks.id, [input.fromTaskId, input.toTaskId]));
    const from = endpoints.find((task) => task.id === input.fromTaskId);
    const to = endpoints.find((task) => task.id === input.toTaskId);

    if (!from || !to) throw spaceNotFound();
    await lockRelationProjects(
      tx,
      viewer.id,
      spaceId,
      new Map(
        [from.projectId, to.projectId].map((id) => [
          id,
          new Set<ProjectAction>(["manageTaskRelations"]),
        ]),
      ),
    );
    const digest = contentDigest(input);
    const [existing] = await tx
      .select()
      .from(spaceIdempotencyRecords)
      .where(
        and(
          eq(spaceIdempotencyRecords.principalUserId, viewer.id),
          eq(spaceIdempotencyRecords.scopeKind, "relation"),
          eq(spaceIdempotencyRecords.resourceId, spaceId),
          eq(spaceIdempotencyRecords.idempotencyKey, key),
        ),
      );

    if (existing) {
      if (existing.requestDigest !== digest)
        conflict("idempotency_payload_mismatch");
      if (typeof existing.responseJson.relationId !== "string")
        throw new MaisterError("CRASH", "Invalid relation receipt");

      return {
        ...input,
        spaceId,
        relationId: existing.responseJson.relationId,
      };
    }
    const relationId = await addOwnedRelation(
      tx,
      viewer.id,
      spaceId,
      null,
      { taskId: from.id, projectId: from.projectId },
      { taskId: to.id, projectId: to.projectId },
      input.kind,
    );

    await tx.insert(spaceIdempotencyRecords).values({
      principalUserId: viewer.id,
      spaceId,
      scopeKind: "relation",
      resourceId: spaceId,
      idempotencyKey: key,
      requestDigest: digest,
      responseStatus: 201,
      responseJson: { relationId },
      expiresAt: new Date(Date.now() + 90 * 86400_000),
    });

    return { ...input, spaceId, relationId };
  });
}

export async function deleteSpaceRelation(
  db: SpaceDb,
  viewer: SessionUser,
  spaceId: string,
  relationId: string,
  expectedScopeGeneration: number,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { space } = await requireSpaceRole(
      tx,
      spaceId,
      viewer.id,
      "contributor",
      { forUpdate: true },
    );

    assertSpaceWritable(space);
    if (space.scopeGeneration !== expectedScopeGeneration)
      conflict("scope_generation_mismatch");
    const [relation] = await tx
      .select()
      .from(taskRelations)
      .where(
        and(
          eq(taskRelations.id, relationId),
          eq(taskRelations.spaceId, spaceId),
        ),
      )
      .for("update");

    if (!relation || relation.initiativeId) throw spaceNotFound();
    const [to] = await tx
      .select({ projectId: tasks.projectId })
      .from(tasks)
      .where(eq(tasks.id, relation.toTaskId));

    if (!to) throw spaceNotFound();
    await lockRelationProjects(
      tx,
      viewer.id,
      spaceId,
      new Map(
        [relation.projectId, to.projectId].map((id) => [
          id,
          new Set<ProjectAction>(["manageTaskRelations"]),
        ]),
      ),
    );
    await removeTaskRelation(
      {
        projectId: relation.projectId,
        fromTaskId: relation.fromTaskId,
        toTaskId: relation.toTaskId,
        kind: relation.kind,
        actor: { type: "user", id: viewer.id },
      },
      tx,
    );
  });
}
