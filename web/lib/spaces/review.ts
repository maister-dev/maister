import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type {
  ReviewDecisionInput,
  ReviewDecisionReceipt,
} from "./review-contract";
import type { SpaceDiscussionVisibilityRef } from "./types";

import { randomUUID } from "node:crypto";

import { and, asc, eq, sql } from "drizzle-orm";
import pino from "pino";

import { recordReviewReturn } from "./initiative-holds";
import { assertSpaceWritable, requireSpaceRole, spaceNotFound } from "./access";
import {
  authorizeDiscussionAccessInTx,
  emitSpaceDiscussionEventInTx,
} from "./conversations";
import {
  readAuthorizedInitiativeAgreement,
  readBasisEvidence,
  readReviewWork,
  reviewBasisConflict,
} from "./evidence";
import {
  readConfirmedReleasePin,
  verifyCurrentReleaseReadback,
  verifyLockedNativeReleaseReadback,
} from "./release-review-proof";

import {
  spaceCriterionEvidence,
  spaceDiscussionMessages,
  spaceIdempotencyRecords,
  spaceInitiativeTasks,
  spaceInitiatives,
  spaceReleaseSets,
  spaceReviewBases,
  spaceReviewDecisions,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

const log = pino({
  name: "spaces.review",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function prepareReviewReadback(
  db: SpaceDb,
  viewer: SessionUser,
  spaceId: string,
  initiativeId: string,
  body: ReviewDecisionInput,
) {
  const [requested] = await db
    .select()
    .from(spaceReviewBases)
    .where(
      and(
        eq(spaceReviewBases.id, body.reviewBasisId),
        eq(spaceReviewBases.initiativeId, initiativeId),
      ),
    );
  let readback: Awaited<ReturnType<typeof verifyCurrentReleaseReadback>> = null;

  if (requested?.releaseSetId && requested.status === "open") {
    const { initiative } = await readAuthorizedInitiativeAgreement(
      db,
      viewer,
      spaceId,
      initiativeId,
    );

    if (
      initiative.ownerUserId === viewer.id &&
      initiative.currentAgreementRevision === requested.agreementRevision &&
      initiative.currentReviewGeneration === requested.reviewGeneration
    ) {
      readback = await verifyCurrentReleaseReadback(db, {
        releaseId: requested.releaseSetId,
        spaceId,
        initiativeId,
        agreementRevision: requested.agreementRevision,
      });
    }
  }

  return readback;
}

export async function decideSpaceReview(
  db: SpaceDb,
  viewer: SessionUser,
  spaceId: string,
  initiativeId: string,
  body: ReviewDecisionInput,
  key: string,
): Promise<ReviewDecisionReceipt> {
  const readback = await prepareReviewReadback(
    db,
    viewer,
    spaceId,
    initiativeId,
    body,
  );

  return commitSpaceReview(
    db,
    viewer,
    spaceId,
    initiativeId,
    body,
    key,
    readback,
  );
}

export async function commitSpaceReview(
  db: SpaceDb,
  viewer: SessionUser,
  spaceId: string,
  initiativeId: string,
  body: ReviewDecisionInput,
  key: string,
  readback: Awaited<ReturnType<typeof prepareReviewReadback>>,
): Promise<ReviewDecisionReceipt> {
  return db.transaction(async (tx) => {
    const { space } = await requireSpaceRole(tx, spaceId, viewer.id, "reader", {
      forUpdate: true,
    });

    assertSpaceWritable(space);
    const [origin] = await tx
      .select({ id: spaceInitiatives.originDiscussionId })
      .from(spaceInitiatives)
      .where(
        and(
          eq(spaceInitiatives.id, initiativeId),
          eq(spaceInitiatives.spaceId, spaceId),
        ),
      );

    if (!origin?.id) throw spaceNotFound();
    const { discussion } = await authorizeDiscussionAccessInTx(
      tx,
      viewer,
      origin.id,
      { forUpdate: true },
    );
    const [basis] = await tx
      .select()
      .from(spaceReviewBases)
      .where(
        and(
          eq(spaceReviewBases.id, body.reviewBasisId),
          eq(spaceReviewBases.initiativeId, initiativeId),
        ),
      );

    if (!basis) throw spaceNotFound();
    const { initiative, agreement, proposal } =
      await readAuthorizedInitiativeAgreement(
        tx,
        viewer,
        spaceId,
        initiativeId,
        { forUpdate: true, agreementRevision: basis.agreementRevision },
      );

    if (initiative.ownerUserId !== viewer.id)
      throw new MaisterError(
        "UNAUTHORIZED",
        "The initiative reviewer must decide",
      );
    for (const projectId of [...agreement.participatingProjectIds].sort()) {
      if (
        !(await lockProjectWriteGrant(tx, projectId, viewer.id, [
          "readRepoFiles",
        ]))
      )
        reviewBasisConflict("evidence_missing_or_stale");
    }
    let evidence = await readBasisEvidence(tx, viewer, basis);

    if (
      !evidence.complete ||
      !agreement.criteria.every((criterion) =>
        evidence.readable.some(
          ({ row }) => row.criterionId === criterion.criterionId,
        ),
      )
    ) {
      reviewBasisConflict("evidence_missing_or_stale");
    }
    const digest = contentDigest({ version: 1, ...body });
    const [memo] = await tx
      .select()
      .from(spaceIdempotencyRecords)
      .where(
        and(
          eq(spaceIdempotencyRecords.scopeKind, "review"),
          eq(spaceIdempotencyRecords.principalUserId, viewer.id),
          eq(spaceIdempotencyRecords.resourceId, initiativeId),
          eq(spaceIdempotencyRecords.idempotencyKey, key),
        ),
      );

    if (memo && memo.requestDigest !== digest)
      reviewBasisConflict("idempotency_payload_mismatch");
    const [existing] = await tx
      .select()
      .from(spaceReviewDecisions)
      .where(eq(spaceReviewDecisions.reviewBasisId, basis.id));

    if (
      existing &&
      (existing.requestDigest !== digest ||
        existing.reviewerUserId !== viewer.id)
    )
      reviewBasisConflict();
    const remember = async (receipt: ReviewDecisionReceipt): Promise<void> => {
      if (memo) return;
      await tx.insert(spaceIdempotencyRecords).values({
        principalUserId: viewer.id,
        scopeKind: "review",
        spaceId,
        resourceId: initiativeId,
        requestDigest: digest,
        idempotencyKey: key,
        responseStatus: 200,
        responseJson: receipt,
        expiresAt: new Date(Date.now() + 90 * 86400_000),
      });
    };

    if (existing) {
      const receipt = {
        decisionId: existing.id,
        reviewBasisId: basis.id,
        decision: existing.decision,
        discussionMessageId: existing.discussionMessageId,
        decidedAt: existing.decidedAt.toISOString(),
        replayed: true,
      };

      await remember(receipt);

      return receipt;
    }
    if (
      basis.status !== "open" ||
      basis.agreementRevision !== initiative.currentAgreementRevision ||
      basis.reviewGeneration !== initiative.currentReviewGeneration
    )
      reviewBasisConflict();

    const { mappings, ready } = await readReviewWork(tx, agreement, spaceId);

    if (!ready || mappings.length !== proposal.items.length)
      reviewBasisConflict("evidence_missing_or_stale");
    const lockedWork = await tx
      .select({ status: tasks.status })
      .from(tasks)
      .innerJoin(
        spaceInitiativeTasks,
        eq(spaceInitiativeTasks.taskId, tasks.id),
      )
      .where(
        and(
          eq(spaceInitiativeTasks.initiativeId, initiativeId),
          eq(spaceInitiativeTasks.agreementRevision, basis.agreementRevision),
        ),
      )
      .orderBy(asc(tasks.id))
      .for("share", { of: tasks });

    if (
      lockedWork.length !== proposal.items.length ||
      lockedWork.some((item) => item.status !== "Done")
    )
      reviewBasisConflict("evidence_missing_or_stale");
    if (basis.coverageKind === "release_coupled") {
      const pin =
        basis.releaseSetId &&
        (await readConfirmedReleasePin(tx, {
          releaseId: basis.releaseSetId,
          spaceId,
          initiativeId,
          agreementRevision: basis.agreementRevision,
        }));

      if (
        !pin ||
        !readback ||
        readback.pinDigest !== pin.pinDigest ||
        basis.releaseSetDigest !== pin.pinDigest ||
        Date.now() - readback.verifiedAt.getTime() > 120_000 ||
        !(await verifyLockedNativeReleaseReadback(tx, pin))
      ) {
        log.warn(
          {
            initiativeId,
            reviewBasisId: basis.id,
            releaseSetId: basis.releaseSetId,
            reason: "release_ref_mismatch",
          },
          "release-coupled review held",
        );
        reviewBasisConflict("evidence_missing_or_stale");
      }
    }
    evidence = await readBasisEvidence(tx, viewer, basis);
    if (
      !evidence.complete ||
      !agreement.criteria.every((criterion) =>
        evidence.readable.some(
          ({ row }) => row.criterionId === criterion.criterionId,
        ),
      )
    ) {
      reviewBasisConflict("evidence_missing_or_stale");
    }
    if (
      body.affectedIds?.some(
        (id) =>
          !mappings.some((item) => item.id === id) &&
          !agreement.criteria.some((entry) => entry.criterionId === id),
      )
    ) {
      throw new MaisterError(
        "CONFIG",
        "An affected criterion or work item is not in the agreement",
      );
    }

    const now = new Date();
    const decisionId = randomUUID();
    let discussionMessageId: string | null = null;
    const returning = body.decision === "return";

    if (returning) {
      await recordReviewReturn(tx, initiativeId, basis.id);
      if (!body.comment)
        throw new MaisterError(
          "CONFIG",
          "Returning the outcome requires a comment",
        );
      const [current] = await tx
        .select({
          seq: sql<bigint>`COALESCE(max(${spaceDiscussionMessages.seq}),0)::text`,
        })
        .from(spaceDiscussionMessages)
        .where(eq(spaceDiscussionMessages.discussionId, discussion.id));

      discussionMessageId = randomUUID();
      const refs: SpaceDiscussionVisibilityRef[] = [
        ...proposal.visibilityRefs,
        ...evidence.readable.flatMap(({ row }) =>
          row.evidenceKind === "artifact_revision"
            ? [
                {
                  sourceKind: "artifact" as const,
                  projectId: row.producerProjectId,
                  sourceId: row.sourceId,
                  sourceRevision: row.sourceRevision,
                },
              ]
            : [],
        ),
      ];

      await tx.insert(spaceDiscussionMessages).values({
        id: discussionMessageId,
        discussionId: discussion.id,
        seq: BigInt(current.seq) + 1n,
        role: "user",
        authorUserId: viewer.id,
        body: body.comment,
        scopeGeneration: discussion.scopeGeneration,
        contextEpoch: discussion.contextEpoch,
        visibilityRefs: refs,
      });
      await emitSpaceDiscussionEventInTx(tx, discussion, {
        eventType: "discussion.changed",
        changeKind: "message_created",
        entityId: discussionMessageId,
      });
      const carry = evidence.readable.filter(
        ({ row }) =>
          row.evidenceKind === "artifact_revision" &&
          body.affectedIds?.length &&
          body.affectedIds.every((item) =>
            agreement.criteria.some(
              (criterion) => criterion.criterionId === item,
            ),
          ) &&
          !body.affectedIds.includes(row.criterionId),
      );

      if (basis.releaseSetId) {
        await tx
          .update(spaceReleaseSets)
          .set({ status: "stale", updatedAt: now })
          .where(eq(spaceReleaseSets.id, basis.releaseSetId));
      }
      const nextId = randomUUID();

      await tx.insert(spaceReviewBases).values({
        id: nextId,
        initiativeId,
        agreementRevision: basis.agreementRevision,
        reviewGeneration: basis.reviewGeneration + 1,
        coverageKind: basis.coverageKind,
      });
      for (const { row } of carry) {
        await tx
          .insert(spaceCriterionEvidence)
          .values({ ...row, id: randomUUID(), reviewBasisId: nextId });
      }
    }
    await tx.insert(spaceReviewDecisions).values({
      id: decisionId,
      reviewBasisId: basis.id,
      initiativeId,
      decision: body.decision,
      reviewerUserId: viewer.id,
      comment: body.comment ?? null,
      affectedIds: body.affectedIds ?? [],
      discussionMessageId,
      decidedAt: now,
      requestDigest: digest,
    });
    await tx
      .update(spaceReviewBases)
      .set({ status: returning ? "returned" : "accepted", updatedAt: now })
      .where(eq(spaceReviewBases.id, basis.id));
    await tx
      .update(spaceInitiatives)
      .set({
        status: returning ? "returned" : "accepted",
        currentReviewGeneration: basis.reviewGeneration + Number(returning),
        updatedAt: now,
      })
      .where(eq(spaceInitiatives.id, initiativeId));
    const receipt = {
      decisionId,
      reviewBasisId: basis.id,
      decision: body.decision,
      discussionMessageId,
      decidedAt: now.toISOString(),
      replayed: false,
    };

    await remember(receipt);
    log.info(
      {
        decisionId,
        initiativeId,
        reviewBasisId: basis.id,
        decision: body.decision,
      },
      "space review decision committed",
    );

    return receipt;
  });
}
