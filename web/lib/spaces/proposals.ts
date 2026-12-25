import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type {
  DirectProposal,
  SpaceProposalDiff,
  SpaceProposalEnvelope,
  SpaceProposalItem,
  SpaceProposalPayload,
} from "./proposal-contract";
import type { SpaceDiscussionVisibilityRef } from "./types";

import { randomUUID } from "node:crypto";

import { and, desc, eq, inArray, isNotNull, or, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertSpaceWritable,
  isProjectVisibleToActorInTx,
  spaceNotFound,
} from "./access";
import {
  emitSpaceDiscussionEventInTx,
  authorizeDiscussionAccessInTx,
} from "./discussion-access";
import { proposalEdgeKey } from "./proposal-contract";
import { evaluateVisibilityRefForViewer } from "./visibility-refs";

import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  spaceAgreementRevisions,
  spaceDiscussionMessages,
  spaceDiscussions,
  spaceInitiativeTasks,
  spaceInitiatives,
  spaceProposalRevisions,
  spaceProposals,
} from "@/lib/db/schema";

const log = pino({
  name: "spaces.proposals",
  level: process.env.LOG_LEVEL ?? "info",
});

type ProposalRow = typeof spaceProposals.$inferSelect;
type RevisionRow = typeof spaceProposalRevisions.$inferSelect;

export function changesNativeTaskText(
  current: SpaceProposalItem,
  previous: SpaceProposalItem | undefined,
): boolean {
  return (
    !previous ||
    current.title !== previous.title ||
    current.summary !== previous.summary
  );
}

async function nativeTaskPublicationItems(
  tx: SpaceDb,
  proposal: RevisionRow,
  initiative: { id: string; agreementRevision: number } | undefined,
): Promise<string[]> {
  const [retained, previous] = initiative
    ? await Promise.all([
        tx
          .select({ itemId: spaceInitiativeTasks.proposalItemId })
          .from(spaceInitiativeTasks)
          .where(
            and(
              eq(spaceInitiativeTasks.initiativeId, initiative.id),
              eq(
                spaceInitiativeTasks.agreementRevision,
                initiative.agreementRevision,
              ),
              isNotNull(spaceInitiativeTasks.taskId),
            ),
          ),
        tx
          .select({ items: spaceProposalRevisions.items })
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
              eq(spaceAgreementRevisions.initiativeId, initiative.id),
              eq(
                spaceAgreementRevisions.agreementRevision,
                initiative.agreementRevision,
              ),
            ),
          ),
      ])
    : [[], []];
  const taskIds = new Set(retained.map(({ itemId }) => itemId));
  const oldItems = new Map(
    previous[0]?.items.map((item) => [item.itemId, item]),
  );

  return proposal.items
    .filter(
      (item) =>
        !taskIds.has(item.itemId) ||
        changesNativeTaskText(item, oldItems.get(item.itemId)),
    )
    .map(({ itemId }) => itemId);
}

export async function canReadProposalRevision(
  tx: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  revision: RevisionRow,
): Promise<boolean> {
  for (const projectId of new Set(
    revision.items.map((item) => item.projectId),
  )) {
    if (
      !(await isProjectVisibleToActorInTx(tx, projectId, viewer, {
        allowArchived: true,
      }))
    )
      return false;
  }
  for (const ref of revision.visibilityRefs) {
    if (!(await evaluateVisibilityRefForViewer(tx, viewer, ref))) return false;
  }

  return true;
}

function diffProposal(
  previous: RevisionRow,
  current: SpaceProposalPayload,
): SpaceProposalDiff {
  const difference = <T>(
    before: T[],
    after: T[],
    key: (entry: T) => string,
  ): [string[], string[], string[]] => {
    const existing = new Map(
      before.map((item) => [key(item), contentDigest(item)]),
    );
    const next = new Set(after.map(key));

    return [
      after.map(key).filter((id) => !existing.has(id)),
      before.map(key).filter((id) => !next.has(id)),
      after
        .filter(
          (item) =>
            existing.has(key(item)) &&
            existing.get(key(item)) !== contentDigest(item),
        )
        .map(key),
    ];
  };
  const [addedCriteria, removedCriteria, changedCriteria] = difference(
    previous.criteria,
    current.criteria,
    (criterion) => criterion.criterionId,
  );
  const [addedItems, removedItems, updatedItems] = difference(
    previous.items,
    current.items,
    (item) => item.itemId,
  );
  const [addedEdges, removedEdges, changedEdges] = difference(
    previous.edges,
    current.edges,
    proposalEdgeKey,
  );
  const summary = [];

  if (previous.title !== current.title) summary.push("title");
  if (previous.outcomeSummary !== current.outcomeSummary)
    summary.push("outcome");
  if (previous.coverageKind !== current.coverageKind) summary.push("coverage");
  if (addedCriteria.length || removedCriteria.length || changedCriteria.length)
    summary.push("criteria");
  if (addedItems.length || removedItems.length || updatedItems.length)
    summary.push("tasks");
  if (addedEdges.length || removedEdges.length || changedEdges.length)
    summary.push("dependencies");

  return {
    previousRevision: previous.revision,
    addedCriteria,
    removedCriteria,
    addedItems,
    updatedItems,
    removedItems,
    addedEdges,
    removedEdges,
    summary: summary.join(", ") || "reordered",
  };
}

async function readHeadRevision(
  tx: SpaceDb,
  head: ProposalRow,
): Promise<RevisionRow | undefined> {
  const [revision] = await tx
    .select()
    .from(spaceProposalRevisions)
    .where(
      and(
        eq(spaceProposalRevisions.proposalId, head.id),
        eq(spaceProposalRevisions.revision, head.currentRevision),
      ),
    );

  return revision;
}

export async function findVisibleProposalHead(
  tx: SpaceDb,
  discussionId: string,
  viewer: Pick<SessionUser, "id" | "role">,
): Promise<{ head: ProposalRow; revision: RevisionRow } | null> {
  const candidates = await tx
    .select()
    .from(spaceProposals)
    .where(
      and(
        eq(spaceProposals.discussionId, discussionId),
        or(
          eq(spaceProposals.status, "draft"),
          eq(spaceProposals.status, "confirmed"),
        ),
      ),
    )
    .orderBy(
      desc(eq(spaceProposals.status, "draft")),
      desc(spaceProposals.updatedAt),
    )
    .limit(2);

  for (const head of candidates) {
    const revision = await readHeadRevision(tx, head);

    if (revision && (await canReadProposalRevision(tx, viewer, revision)))
      return { head, revision };
  }

  return null;
}

export async function getSpaceProposal(
  db: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  proposalId: string,
  requestedRevision?: number,
) {
  return db.transaction(async (tx) => {
    const access = await authorizeDiscussionAccessInTx(
      tx,
      viewer,
      discussionId,
    );
    const [head] = await tx
      .select()
      .from(spaceProposals)
      .where(
        and(
          eq(spaceProposals.id, proposalId),
          eq(spaceProposals.discussionId, discussionId),
        ),
      );

    if (!head) throw spaceNotFound();

    const revisionNumber = requestedRevision ?? head.currentRevision;
    const revisions = await tx
      .select()
      .from(spaceProposalRevisions)
      .where(
        and(
          eq(spaceProposalRevisions.proposalId, head.id),
          or(
            eq(spaceProposalRevisions.revision, revisionNumber),
            eq(spaceProposalRevisions.revision, head.currentRevision),
          ),
        ),
      );
    const revision = revisions.find(
      (entry) => entry.revision === revisionNumber,
    );

    if (!revision || !(await canReadProposalRevision(tx, viewer, revision)))
      throw spaceNotFound();
    const visibleRevisionIds = new Set<number>();
    const history = await tx
      .select()
      .from(spaceProposalRevisions)
      .where(eq(spaceProposalRevisions.proposalId, head.id))
      .orderBy(desc(spaceProposalRevisions.revision))
      .limit(51);
    const changeLog = [];

    for (const row of history.reverse()) {
      if (
        row.revision > revisionNumber ||
        !(await canReadProposalRevision(tx, viewer, row))
      )
        continue;
      visibleRevisionIds.add(row.revision);
      changeLog.push({
        revision: row.revision,
        sourceMessageId: row.sourceMessageId,
        changeKind: row.revision === 1 ? "initial" : "task_graph_updated",
        summary:
          row.diff && visibleRevisionIds.has(row.diff.previousRevision)
            ? row.diff.summary
            : "updated",
        createdAt: row.createdAt.toISOString(),
      });
    }

    const [initiative] = head.linkedInitiativeId
      ? await tx
          .select({
            id: spaceInitiatives.id,
            agreementRevision: spaceInitiatives.currentAgreementRevision,
          })
          .from(spaceInitiatives)
          .where(
            and(
              eq(spaceInitiatives.id, head.linkedInitiativeId),
              eq(spaceInitiatives.spaceId, head.spaceId),
            ),
          )
      : [];

    return {
      canConfirm:
        access.canSend &&
        (head.proposedOwnerUserId === viewer.id ||
          access.spaceRole === "owner"),
      linkedInitiative: initiative ?? null,
      proposalId: head.id,
      spaceId: head.spaceId,
      discussionId: head.discussionId,
      status:
        revisionNumber === head.currentRevision ? head.status : "superseded",
      revision: revision.revision,
      scopeGeneration: revision.scopeGeneration,
      contextEpoch: access.discussion.contextEpoch,
      sourceMessageId: revision.sourceMessageId,
      coverageKind: revision.coverageKind,
      title: revision.title,
      outcomeSummary: revision.outcomeSummary,
      criteria: revision.criteria,
      items: revision.items,
      nativeTaskPublicationRequiredItemIds:
        head.status === "draft" && revisionNumber === head.currentRevision
          ? await nativeTaskPublicationItems(tx, revision, initiative)
          : [],
      edges: revision.edges,
      diff:
        revision.diff && visibleRevisionIds.has(revision.diff.previousRevision)
          ? revision.diff
          : null,
      changeLog: changeLog.slice(-50),
      payloadDigest: revision.payloadDigest,
    };
  });
}

// Both callers hold the Space and discussion locks through revision persistence.
export async function storeSpaceProposalInTx(
  tx: SpaceDb,
  discussion: typeof spaceDiscussions.$inferSelect,
  input: {
    actor: Pick<SessionUser, "id" | "role">;
    turnId: string | null;
    expectedProposalId?: string;
    sourceMessageId: string;
    projectIds: readonly string[];
    envelope: SpaceProposalEnvelope;
    visibilityRefs: SpaceDiscussionVisibilityRef[];
  },
): Promise<string | null> {
  if (discussion.scopeKind !== "space" || !discussion.spaceId) return null;
  const { proposal, expectedRevision, amendsInitiativeId } = input.envelope;

  if (Buffer.byteLength(JSON.stringify(proposal)) > 32768) return null;
  if (proposal.items.some((item) => !input.projectIds.includes(item.projectId)))
    return null;

  const [source] = await tx
    .select()
    .from(spaceDiscussionMessages)
    .where(
      and(
        eq(spaceDiscussionMessages.discussionId, discussion.id),
        eq(spaceDiscussionMessages.id, input.sourceMessageId),
      ),
    );

  if (!source || source.restrictedOnBind) return null;

  const [head] = await tx
    .select()
    .from(spaceProposals)
    .where(
      and(
        eq(spaceProposals.discussionId, discussion.id),
        eq(spaceProposals.status, "draft"),
      ),
    )
    .for("update");

  if (
    (head?.currentRevision ?? null) !== expectedRevision ||
    (input.expectedProposalId && head?.id !== input.expectedProposalId)
  ) {
    log.warn(
      { discussionId: discussion.id, turnId: input.turnId, expectedRevision },
      "proposal_revision_stale",
    );

    return null;
  }

  const previous = head ? await readHeadRevision(tx, head) : undefined;

  if (
    head &&
    (!previous || !(await canReadProposalRevision(tx, input.actor, previous)))
  )
    return null;
  if (input.turnId && previous) {
    const [parent] = await tx
      .select({ seq: spaceDiscussionMessages.seq })
      .from(spaceDiscussionMessages)
      .where(eq(spaceDiscussionMessages.id, previous.sourceMessageId));

    if (!parent || parent.seq >= source.seq) return null;
  }
  const payloadDigest = contentDigest(proposal);

  if (previous?.payloadDigest === payloadDigest) return null;

  const refs = new Map<string, SpaceDiscussionVisibilityRef>();

  for (const ref of [
    ...(previous?.visibilityRefs ?? []),
    ...source.visibilityRefs,
    ...input.visibilityRefs,
  ]) {
    refs.set(contentDigest(ref), ref);
    if (!(await evaluateVisibilityRefForViewer(tx, input.actor, ref)))
      return null;
  }
  if (refs.size > 250) return null;
  const id = head?.id ?? randomUUID();
  const revision = (previous?.revision ?? 0) + 1;

  if (!head) {
    if (amendsInitiativeId) {
      const confirmed = await findVisibleProposalHead(
        tx,
        discussion.id,
        input.actor,
      );

      if (
        confirmed?.head.status !== "confirmed" ||
        confirmed.head.linkedInitiativeId !== amendsInitiativeId
      )
        return null;
    }
    await tx.insert(spaceProposals).values({
      id,
      spaceId: discussion.spaceId,
      discussionId: discussion.id,
      coverageKind: proposal.coverageKind,
      proposedOwnerUserId: input.actor.id,
      linkedInitiativeId: amendsInitiativeId,
    });
  } else {
    await tx
      .update(spaceProposals)
      .set({
        currentRevision: revision,
        coverageKind: proposal.coverageKind,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(spaceProposals.id, id),
          eq(spaceProposals.currentRevision, expectedRevision!),
        ),
      );
  }
  await tx.insert(spaceProposalRevisions).values({
    ...proposal,
    id: randomUUID(),
    proposalId: id,
    revision,
    sourceMessageId: input.sourceMessageId,
    turnId: input.turnId,
    scopeGeneration: discussion.scopeGeneration,
    visibilityRefs: [...refs.values()],
    diff: previous ? diffProposal(previous, proposal) : null,
    payloadDigest,
  });
  log.info(
    {
      proposalId: id,
      revision,
      discussionId: discussion.id,
      turnId: input.turnId,
    },
    "space proposal revised",
  );

  return id;
}

export async function readableProposalIds(
  tx: SpaceDb,
  actor: Pick<SessionUser, "id" | "role">,
  ids: string[],
): Promise<Set<string>> {
  const available = new Set<string>();

  if (ids.length === 0) return available;
  const rows = await tx
    .select({ revision: spaceProposalRevisions, head: spaceProposals })
    .from(spaceProposals)
    .innerJoin(
      spaceProposalRevisions,
      and(
        eq(spaceProposalRevisions.proposalId, spaceProposals.id),
        eq(spaceProposalRevisions.revision, spaceProposals.currentRevision),
      ),
    )
    .where(inArray(spaceProposals.id, ids));

  for (const row of rows) {
    if (await canReadProposalRevision(tx, actor, row.revision))
      available.add(row.head.id);
  }

  return available;
}

function staleProposal(): never {
  throw new MaisterError(
    "CONFLICT",
    "Reload the current draft before editing",
    { details: { reason: "proposal_revision_stale" } },
  );
}

async function lockDirectProposal(
  tx: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  proposalId: string,
  body: DirectProposal,
) {
  const access = await authorizeDiscussionAccessInTx(tx, viewer, discussionId, {
    forUpdate: true,
  });
  const { discussion, space } = access;

  if (!space || discussion.scopeKind !== "space") throw spaceNotFound();
  assertSpaceWritable(space);
  const [head] = await tx
    .select()
    .from(spaceProposals)
    .where(
      and(
        eq(spaceProposals.id, proposalId),
        eq(spaceProposals.discussionId, discussionId),
        eq(spaceProposals.spaceId, space.id),
      ),
    )
    .for("update");

  if (!head) throw spaceNotFound();
  const prior = await readHeadRevision(tx, head);

  if (!prior || !(await canReadProposalRevision(tx, viewer, prior)))
    throw spaceNotFound();
  if (
    !access.canSend ||
    (viewer.id !== head.proposedOwnerUserId && access.spaceRole !== "owner")
  )
    throw new MaisterError(
      "UNAUTHORIZED",
      "Proposal author or Space owner required",
    );
  if (
    head.status !== "draft" ||
    String(head.currentRevision) !== body.expectedHead ||
    discussion.contextEpoch !== body.contextEpoch ||
    discussion.scopeGeneration !== body.expectedScopeGeneration ||
    prior.scopeGeneration !== discussion.scopeGeneration
  )
    staleProposal();
  if (Buffer.byteLength(JSON.stringify(body.payload)) > 32768)
    throw new MaisterError("CONFIG", "Proposal exceeds 32768 bytes");
  const ids = new Set(
    [...prior.items, ...body.payload.items].map((item) => item.projectId),
  );

  if ([...ids].some((id) => !access.authorizedProjectIds.includes(id)))
    throw spaceNotFound();
  for (const item of body.payload.items)
    if (
      prior.items.some(
        (old) => old.itemId === item.itemId && old.projectId !== item.projectId,
      )
    )
      staleProposal();
  const visibilityRefs: SpaceDiscussionVisibilityRef[] = [
    ...prior.visibilityRefs,
  ];

  for (const projectId of ids)
    if (
      !visibilityRefs.some(
        (ref) => ref.sourceKind === "board" && ref.projectId === projectId,
      )
    )
      visibilityRefs.push({
        sourceKind: "board",
        projectId,
        sourceId: projectId,
        sourceRevision: null,
      });

  return { access, prior, visibilityRefs };
}
export function proposalPayload({
  title,
  outcomeSummary,
  coverageKind,
  items,
  criteria,
  edges,
}: SpaceProposalPayload) {
  return { title, outcomeSummary, coverageKind, items, criteria, edges };
}
export async function previewProposalEdit(
  tx: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  proposalId: string,
  body: DirectProposal,
) {
  const { prior } = await lockDirectProposal(
    tx,
    viewer,
    discussionId,
    proposalId,
    body,
  );

  return {
    before: proposalPayload(prior),
    after: body.payload,
    impacts: diffProposal(prior, body.payload).summary.split(", "),
    digest: contentDigest(body.payload),
    blockers: [],
    audience: [...new Set(body.payload.items.map((item) => item.projectId))],
  };
}
export async function editProposalInTx(
  tx: SpaceDb,
  viewer: SessionUser,
  discussionId: string,
  proposalId: string,
  body: DirectProposal,
) {
  const { prior, access, visibilityRefs } = await lockDirectProposal(
    tx,
    viewer,
    discussionId,
    proposalId,
    body,
  );
  const { discussion } = access;
  const [last] = await tx
    .select({
      seq: sql<string>`COALESCE(MAX(${spaceDiscussionMessages.seq}),0)::text`,
    })
    .from(spaceDiscussionMessages)
    .where(eq(spaceDiscussionMessages.discussionId, discussion.id));
  const [message] = await tx
    .insert(spaceDiscussionMessages)
    .values({
      discussionId,
      seq: BigInt(last.seq) + 1n,
      role: "user",
      authorUserId: viewer.id,
      scopeGeneration: discussion.scopeGeneration,
      contextEpoch: discussion.contextEpoch,
      body: JSON.stringify(body.payload),
      visibilityRefs,
    })
    .returning({ id: spaceDiscussionMessages.id });
  const saved = await storeSpaceProposalInTx(tx, discussion, {
    actor: viewer,
    turnId: null,
    sourceMessageId: message.id,
    projectIds: access.authorizedProjectIds,
    expectedProposalId: proposalId,
    envelope: { expectedRevision: prior.revision, proposal: body.payload },
    visibilityRefs,
  });

  if (!saved) staleProposal();
  await emitSpaceDiscussionEventInTx(tx, discussion, {
    eventType: "discussion.changed",
    changeKind: "message_created",
    entityId: message.id,
  });

  return { revision: prior.revision + 1, messageId: message.id };
}
