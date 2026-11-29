import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";

import { and, desc, eq, inArray, isNull, or } from "drizzle-orm";

import { canReadProposalRevision } from "./proposals";

import {
  spaceInitiativeConfirmations,
  spaceDiscussions,
  spaceInitiatives,
  spaceMembers,
  spaceProposalRevisions,
  spaceProposals,
  spaceProjects,
  spaceReviewBases,
  spaces,
} from "@/lib/db/schema";
import { requireProjectActionForUser } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { readSpaceReviewBasis } from "./evidence";

type SpaceAttentionItem = { id: string; title: string; href: string };

export async function listSpacePendingDecisions(
  db: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  spaceId?: string,
): Promise<SpaceAttentionItem[]> {
  const [proposals, candidates] = await Promise.all([
    listSpaceProposalDecisions(db, viewer, spaceId),
    db
      .select({
        id: spaceInitiatives.id,
        spaceId: spaceInitiatives.spaceId,
        title: spaceInitiatives.title,
      })
      .from(spaceInitiatives)
      .innerJoin(
        spaceReviewBases,
        and(
          eq(spaceReviewBases.initiativeId, spaceInitiatives.id),
          eq(
            spaceReviewBases.agreementRevision,
            spaceInitiatives.currentAgreementRevision,
          ),
          eq(
            spaceReviewBases.reviewGeneration,
            spaceInitiatives.currentReviewGeneration,
          ),
          eq(spaceReviewBases.status, "open"),
        ),
      )
      .where(
        and(
          eq(spaceInitiatives.ownerUserId, viewer.id),
          spaceId ? eq(spaceInitiatives.spaceId, spaceId) : undefined,
        ),
      )
      .orderBy(desc(spaceInitiatives.updatedAt))
      .limit(50),
  ]);
  const reviews: SpaceAttentionItem[] = [];
  for (const candidate of candidates) {
    try {
      const basis = await readSpaceReviewBasis(
        db,
        viewer,
        candidate.spaceId,
        candidate.id,
      );
      if (basis?.eligibleToDecide)
        reviews.push({
          id: basis.reviewBasisId,
          title: candidate.title,
          href: `/product/spaces/${candidate.spaceId}/initiatives/${candidate.id}#initiative-review`,
        });
    } catch (error) {
      if (!(isMaisterError(error) && error.code === "PRECONDITION"))
        throw error;
    }
  }
  return [...reviews, ...proposals];
}

export async function listSpaceProposalDecisions(
  db: SpaceDb,
  viewer: Pick<SessionUser, "id" | "role">,
  spaceId?: string,
): Promise<SpaceAttentionItem[]> {
  const rows = await db
    .select({ head: spaceProposals, revision: spaceProposalRevisions })
    .from(spaceProposals)
    .innerJoin(spaces, eq(spaces.id, spaceProposals.spaceId))
    .innerJoin(
      spaceDiscussions,
      eq(spaceDiscussions.id, spaceProposals.discussionId),
    )
    .innerJoin(
      spaceMembers,
      and(
        eq(spaceMembers.spaceId, spaces.id),
        eq(spaceMembers.userId, viewer.id),
      ),
    )
    .innerJoin(
      spaceProposalRevisions,
      and(
        eq(spaceProposalRevisions.proposalId, spaceProposals.id),
        eq(spaceProposalRevisions.revision, spaceProposals.currentRevision),
      ),
    )
    .where(
      and(
        eq(spaceProposals.status, "draft"),
        eq(spaces.status, "active"),
        isNull(spaces.ownerFrozenAt),
        eq(spaceDiscussions.status, "open"),
        eq(
          spaceDiscussions.scopeGeneration,
          spaceProposalRevisions.scopeGeneration,
        ),
        spaceId ? eq(spaces.id, spaceId) : undefined,
        or(
          eq(spaceMembers.role, "owner"),
          and(
            eq(spaceMembers.role, "contributor"),
            eq(spaceProposals.proposedOwnerUserId, viewer.id),
          ),
        ),
      ),
    )
    .orderBy(desc(spaceProposals.updatedAt))
    .limit(50);

  const items: SpaceAttentionItem[] = [];
  for (const { head, revision } of rows) {
    if (!(await canReadProposalRevision(db, viewer, revision))) continue;
    try {
      const projectByItem = new Map(
        revision.items.map((item) => [item.itemId, item.projectId]),
      );
      const projectIds = new Set(projectByItem.values());
      const enrolled = await db
        .select({ id: spaceProjects.projectId })
        .from(spaceProjects)
        .where(
          and(
            eq(spaceProjects.spaceId, head.spaceId),
            eq(spaceProjects.status, "active"),
            inArray(spaceProjects.projectId, [...projectIds]),
          ),
        );
      if (enrolled.length !== projectIds.size) continue;
      const edgeProjects = new Set(
        revision.edges.flatMap((edge) => [
          projectByItem.get(edge.fromItemId),
          projectByItem.get(edge.toItemId),
        ]),
      );
      for (const projectId of projectIds) {
        await requireProjectActionForUser(viewer.id, projectId, "createTask");
        if (edgeProjects.has(projectId))
          await requireProjectActionForUser(
            viewer.id,
            projectId,
            "manageTaskRelations",
          );
      }
    } catch (error) {
      if (
        isMaisterError(error) &&
        ["UNAUTHORIZED", "PRECONDITION"].includes(error.code)
      )
        continue;
      throw error;
    }
    items.push({
      id: head.id,
      title: revision.title,
      href: `/product/discussions/${head.discussionId}?anchor=${revision.sourceMessageId}`,
    });
  }
  return items;
}

export async function listSpaceConfirmationActivity(
  db: SpaceDb,
  viewer: SessionUser,
): Promise<SpaceAttentionItem[]> {
  const rows = await db
    .select({
      receipt: spaceInitiativeConfirmations,
      revision: spaceProposalRevisions,
      spaceId: spaceInitiatives.spaceId,
    })
    .from(spaceInitiativeConfirmations)
    .innerJoin(
      spaceInitiatives,
      eq(spaceInitiatives.id, spaceInitiativeConfirmations.initiativeId),
    )
    .innerJoin(
      spaceMembers,
      and(
        eq(spaceMembers.spaceId, spaceInitiatives.spaceId),
        eq(spaceMembers.userId, viewer.id),
      ),
    )
    .innerJoin(
      spaceProposalRevisions,
      and(
        eq(
          spaceProposalRevisions.proposalId,
          spaceInitiativeConfirmations.proposalId,
        ),
        eq(
          spaceProposalRevisions.revision,
          spaceInitiativeConfirmations.proposalRevision,
        ),
      ),
    )
    .orderBy(desc(spaceInitiativeConfirmations.createdAt))
    .limit(40);
  const items: SpaceAttentionItem[] = [];
  for (const { receipt, revision, spaceId } of rows) {
    if (!(await canReadProposalRevision(db, viewer, revision))) continue;
    items.push({
      id: receipt.id,
      title: revision.title,
      href: `/product/spaces/${spaceId}/initiatives/${receipt.initiativeId}`,
    });
  }
  return items;
}
