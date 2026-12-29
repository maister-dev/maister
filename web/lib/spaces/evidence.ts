import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { SpaceDb } from "./access";
import type { CriterionEvidenceInput } from "./review-contract";

import { randomUUID } from "node:crypto";

import {
  and,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  assertSpaceWritable,
  evaluateSpaceReferenceAccess,
  hasProjectActionInTx,
  requireSpaceRole,
  spaceNotFound,
} from "./access";
import { canReadProposalRevision } from "./proposals";
import { readConfirmedReleasePin } from "./release-review-pin";

import {
  artifactInstances,
  productArtifactRevisions,
  productTaskMaterials,
  projects,
  spaceProjects,
  runs,
  spaceAgreementRevisions,
  spaceCriterionEvidence,
  spaceInitiatives,
  spaceInitiativeTasks,
  spaceProposalRevisions,
  spaceReleaseObservations,
  spaceReviewBases,
  spaceReviewDecisions,
  tasks,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";

type Viewer = Pick<SessionUser, "id" | "role"> & { knowledgeTokenId?: string };
type Basis = typeof spaceReviewBases.$inferSelect;
type Evidence = typeof spaceCriterionEvidence.$inferSelect;
type Agreement = typeof spaceAgreementRevisions.$inferSelect;
const log = pino({
  name: "spaces.review.evidence",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function readReviewWork(
  db: SpaceDb,
  agreement: Agreement,
  spaceId: string,
) {
  const [mappings, enrolled] = await Promise.all([
    db
      .select({ id: spaceInitiativeTasks.proposalItemId, status: tasks.status })
      .from(spaceInitiativeTasks)
      .leftJoin(tasks, eq(tasks.id, spaceInitiativeTasks.taskId))
      .where(
        and(
          eq(spaceInitiativeTasks.initiativeId, agreement.initiativeId),
          eq(
            spaceInitiativeTasks.agreementRevision,
            agreement.agreementRevision,
          ),
        ),
      ),
    db
      .select({ id: spaceProjects.projectId })
      .from(spaceProjects)
      .innerJoin(projects, eq(projects.id, spaceProjects.projectId))
      .where(
        and(
          eq(spaceProjects.spaceId, spaceId),
          eq(spaceProjects.status, "active"),
          isNull(projects.archivedAt),
          inArray(spaceProjects.projectId, agreement.participatingProjectIds),
        ),
      ),
  ]);

  return {
    mappings,
    enrolled: enrolled.length === agreement.participatingProjectIds.length,
    ready:
      mappings.length > 0 &&
      mappings.every((entry) => entry.status === "Done") &&
      enrolled.length === agreement.participatingProjectIds.length,
  };
}

export function reviewBasisConflict(reason = "review_basis_stale"): never {
  throw new MaisterError(
    "CONFLICT",
    "The initiative review basis is unavailable for this action",
    { details: { reason } },
  );
}

export async function readAuthorizedInitiativeAgreement(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
  options: { forUpdate?: boolean; agreementRevision?: number } = {},
) {
  const { space, memberRole } = await requireSpaceRole(
    db,
    spaceId,
    viewer.id,
    "reader",
    { forUpdate: options.forUpdate },
  );
  const lookup = db
    .select()
    .from(spaceInitiatives)
    .where(
      and(
        eq(spaceInitiatives.id, initiativeId),
        eq(spaceInitiatives.spaceId, space.id),
      ),
    );
  const [initiative] = options.forUpdate
    ? await lookup.for("update")
    : await lookup;

  if (!initiative) throw spaceNotFound();
  const [entry] = await db
    .select({
      agreement: spaceAgreementRevisions,
      proposal: spaceProposalRevisions,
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
        eq(spaceAgreementRevisions.initiativeId, initiative.id),
        eq(
          spaceAgreementRevisions.agreementRevision,
          options.agreementRevision ?? initiative.currentAgreementRevision,
        ),
      ),
    );

  if (!entry || !(await canReadProposalRevision(db, viewer, entry.proposal)))
    throw spaceNotFound();

  return { space, memberRole, initiative, ...entry };
}

export async function readArtifactEvidence(
  db: SpaceDb,
  viewer: Viewer,
  id: string,
) {
  const [source] = await db
    .select({
      id: productArtifactRevisions.id,
      runId: productArtifactRevisions.runId,
      revision: productArtifactRevisions.revision,
      digest: productArtifactRevisions.contentDigest,
      projectId: runs.projectId,
      taskId: runs.taskId,
      capturedAt: productArtifactRevisions.createdAt,
      title: productArtifactRevisions.title,
      current: sql<boolean>`${artifactInstances.validity} = 'current' AND NOT EXISTS (
        SELECT 1 FROM runs AS newer
        WHERE newer.task_id = ${runs.taskId} AND newer.parent_run_id IS NULL
          AND (
            (newer.execution_role = 'primary' AND newer.primary_attempt_number IS NOT NULL)
            OR (newer.execution_role IS NULL AND newer.run_kind = 'flow')
          )
          AND (
            (${runs.executionRole} = 'primary' AND newer.execution_role = 'primary'
              AND (newer.primary_attempt_number, newer.id) > (${runs.primaryAttemptNumber}, ${runs.id}))
            OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND newer.execution_role = 'primary')
            OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND newer.execution_role IS NULL
              AND (newer.started_at, newer.id) > (${runs.startedAt}, ${runs.id}))
          )
      ) AND NOT EXISTS (
        SELECT 1 FROM product_artifact_revisions AS later
         WHERE later.run_id = ${productArtifactRevisions.runId}
           AND later.result_id = ${productArtifactRevisions.resultId}
           AND later.revision > ${productArtifactRevisions.revision}
           AND later.artifact_id IS NOT NULL AND later.abandoned_at IS NULL
      )`,
    })
    .from(productArtifactRevisions)
    .innerJoin(runs, eq(runs.id, productArtifactRevisions.runId))
    .innerJoin(
      artifactInstances,
      and(
        eq(artifactInstances.id, productArtifactRevisions.artifactId),
        eq(artifactInstances.runId, runs.id),
        inArray(artifactInstances.validity, ["current", "superseded"]),
      ),
    )
    .where(
      and(
        eq(productArtifactRevisions.id, id),
        isNull(productArtifactRevisions.abandonedAt),
      ),
    );

  if (!source?.projectId) return null;
  const readable = await evaluateSpaceReferenceAccess(
    db,
    viewer,
    {
      refKind: "artifact",
      targetId: source.id,
      targetRevision: source.revision,
      projectId: source.projectId,
    },
    viewer.knowledgeTokenId,
  );

  return readable ? { ...source, projectId: source.projectId } : null;
}

export async function readBasisEvidence(
  db: SpaceDb,
  viewer: Viewer,
  basis: Basis,
) {
  const rows = await db
    .select()
    .from(spaceCriterionEvidence)
    .where(eq(spaceCriterionEvidence.reviewBasisId, basis.id))
    .limit(101);
  const readable: { row: Evidence; previewHref: string | null }[] = [];

  for (const row of rows) {
    if (row.validity !== "valid") continue;
    if (
      row.evidenceKind === "release_observation" &&
      row.producerProjectId &&
      basis.releaseSetId
    ) {
      if (
        !(await hasProjectActionInTx(db, row.producerProjectId, viewer, [
          "readRepoFiles",
        ]))
      )
        continue;
      const [observation] = await db
        .select({ id: spaceReleaseObservations.id })
        .from(spaceReleaseObservations)
        .where(
          and(
            eq(spaceReleaseObservations.id, row.sourceId),
            eq(spaceReleaseObservations.releaseSetId, basis.releaseSetId),
            eq(spaceReleaseObservations.evidenceDigest, row.contentDigest),
            eq(spaceReleaseObservations.verdict, "verified"),
          ),
        );

      if (observation) readable.push({ row, previewHref: null });
      continue;
    }
    const source =
      row.evidenceKind === "artifact_revision"
        ? await readArtifactEvidence(db, viewer, row.sourceId)
        : null;

    if (
      !source ||
      (basis.status === "open" && !source.current) ||
      source.digest !== row.contentDigest ||
      String(source.revision) !== row.sourceRevision
    )
      continue;
    readable.push({
      row,
      previewHref: `/product/shared/${source.runId}?artifact=${source.id}`,
    });
  }

  return {
    complete: rows.length === readable.length && rows.length <= 100,
    readable,
  };
}

export async function readCurrentReviewBasis(
  db: SpaceDb,
  initiative: typeof spaceInitiatives.$inferSelect,
) {
  const [basis] = await db
    .select()
    .from(spaceReviewBases)
    .where(
      and(
        eq(spaceReviewBases.initiativeId, initiative.id),
        eq(
          spaceReviewBases.agreementRevision,
          initiative.currentAgreementRevision,
        ),
        eq(
          spaceReviewBases.reviewGeneration,
          initiative.currentReviewGeneration,
        ),
      ),
    );

  return basis;
}

export async function readSpaceReviewBasis(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
  basisId?: string,
) {
  const [requested] = basisId
    ? await db
        .select()
        .from(spaceReviewBases)
        .where(
          and(
            eq(spaceReviewBases.id, basisId),
            eq(spaceReviewBases.initiativeId, initiativeId),
          ),
        )
    : [];

  if (basisId && !requested) throw spaceNotFound();
  const { space, initiative, agreement } =
    await readAuthorizedInitiativeAgreement(db, viewer, spaceId, initiativeId, {
      agreementRevision: requested?.agreementRevision,
    });
  const basis = requested ?? (await readCurrentReviewBasis(db, initiative));

  if (!basis) return null;
  const { complete, readable } = await readBasisEvidence(db, viewer, basis);
  const missing = agreement.criteria.filter(
    (criterion) =>
      !readable.some(({ row }) => row.criterionId === criterion.criterionId),
  );
  const priorRows = await db
    .select({ decision: spaceReviewDecisions, basis: spaceReviewBases })
    .from(spaceReviewDecisions)
    .innerJoin(
      spaceReviewBases,
      eq(spaceReviewBases.id, spaceReviewDecisions.reviewBasisId),
    )
    .where(eq(spaceReviewDecisions.initiativeId, initiative.id))
    .orderBy(desc(spaceReviewDecisions.decidedAt))
    .limit(100);
  const priorDecisions = [];

  for (const item of priorRows) {
    try {
      await readAuthorizedInitiativeAgreement(
        db,
        viewer,
        spaceId,
        initiativeId,
        { agreementRevision: item.basis.agreementRevision },
      );
    } catch (error) {
      if (isMaisterError(error) && error.code === "PRECONDITION") continue;
      throw error;
    }
    const evidence = await readBasisEvidence(db, viewer, item.basis);

    if (!evidence.complete) continue;
    const { decision } = item;

    priorDecisions.push({
      decisionId: decision.id,
      reviewBasisId: item.basis.id,
      agreementRevision: item.basis.agreementRevision,
      reviewGeneration: item.basis.reviewGeneration,
      decision: decision.decision,
      reviewerUserId: decision.reviewerUserId,
      comment: decision.comment,
      decidedAt: decision.decidedAt.toISOString(),
    });
  }
  const installed =
    basis.status === "open" && basis.releaseSetId
      ? await readConfirmedReleasePin(db, {
          releaseId: basis.releaseSetId,
          spaceId,
          initiativeId,
          agreementRevision: basis.agreementRevision,
        })
      : null;
  const work = await readReviewWork(db, agreement, spaceId);
  const releaseCurrent =
    basis.coverageKind === "deliverable_only" ||
    Boolean(installed && installed.pinDigest === basis.releaseSetDigest);
  const canReview =
    initiative.ownerUserId === viewer.id &&
    (
      await Promise.all(
        agreement.participatingProjectIds.map((id) =>
          hasProjectActionInTx(db, id, viewer, ["readRepoFiles"]),
        ),
      )
    ).every(Boolean);

  log.debug(
    {
      initiativeId,
      reviewBasisId: basis.id,
      reviewGeneration: basis.reviewGeneration,
      missingCount: missing.length,
      authorizedEvidenceCount: readable.length,
    },
    "initiative review evidence evaluated",
  );

  return {
    reviewBasisId: basis.id,
    initiativeId: initiative.id,
    agreementRevision: basis.agreementRevision,
    reviewGeneration: basis.reviewGeneration,
    coverageKind: basis.coverageKind,
    releaseSetId: basis.releaseSetId,
    status: basis.status,
    eligibleToDecide:
      basis.status === "open" &&
      space.status === "active" &&
      !space.ownerFrozenAt &&
      work.ready &&
      canReview &&
      basis.agreementRevision === initiative.currentAgreementRevision &&
      basis.reviewGeneration === initiative.currentReviewGeneration &&
      releaseCurrent &&
      complete &&
      missing.length === 0,
    evidence: readable
      .filter(
        ({ row }) =>
          basis.status !== "open" ||
          releaseCurrent ||
          row.evidenceKind !== "release_observation",
      )
      .map(({ row, previewHref }) => ({
        evidenceId: row.id,
        criterionId: row.criterionId,
        evidenceKind: row.evidenceKind,
        producerProjectId: row.producerProjectId,
        sourceId: row.sourceId,
        sourceRevision: row.sourceRevision,
        contentDigest: row.contentDigest,
        validity: row.validity,
        previewHref,
      })),
    priorDecisions,
  };
}

export async function bindArtifactCriterionEvidence(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
  input: CriterionEvidenceInput,
): Promise<string> {
  return db.transaction(async (tx) => {
    const { space, memberRole, initiative, agreement } =
      await readAuthorizedInitiativeAgreement(
        tx,
        viewer,
        spaceId,
        initiativeId,
        { forUpdate: true },
      );

    assertSpaceWritable(space);
    if (!(await readReviewWork(tx, agreement, spaceId)).enrolled)
      reviewBasisConflict("project_withdrawn");
    if (memberRole === "reader")
      throw new MaisterError(
        "UNAUTHORIZED",
        "A current Space contributor grant is required",
      );
    if (
      initiative.currentAgreementRevision !== input.expectedAgreementRevision ||
      initiative.currentReviewGeneration !== input.expectedReviewGeneration ||
      initiative.status === "accepted"
    )
      reviewBasisConflict();
    if (
      input.criterionIds.some(
        (id) =>
          !agreement.criteria.some((criterion) => criterion.criterionId === id),
      )
    )
      throw spaceNotFound();
    const source = await readArtifactEvidence(
      tx,
      viewer,
      input.artifactRevisionId,
    );

    if (!source) throw spaceNotFound();
    if (!source.current) reviewBasisConflict("evidence_missing_or_stale");
    const [mapping] = await tx
      .select({ id: spaceInitiativeTasks.id })
      .from(spaceInitiativeTasks)
      .innerJoin(tasks, eq(tasks.id, spaceInitiativeTasks.taskId))
      .where(
        and(
          eq(spaceInitiativeTasks.initiativeId, initiative.id),
          eq(
            spaceInitiativeTasks.agreementRevision,
            initiative.currentAgreementRevision,
          ),
          or(
            source.taskId
              ? eq(spaceInitiativeTasks.taskId, source.taskId)
              : undefined,
            sql`EXISTS (SELECT 1 FROM ${productTaskMaterials} WHERE
            ${productTaskMaterials.taskId} = ${spaceInitiativeTasks.taskId} AND
            ${productTaskMaterials.runId} = ${source.runId} AND
            ${productTaskMaterials.revisionId} = ${source.id} AND
            ${productTaskMaterials.kind} = 'artifact')`,
          ),
          eq(tasks.projectId, source.projectId),
        ),
      );

    if (!mapping) throw spaceNotFound();
    if (
      !(await lockProjectWriteGrant(tx, source.projectId, viewer.id, [
        "readRepoFiles",
        "editTask",
      ]))
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "A current contribution grant is required to attach evidence",
      );
    }
    const basis = await readCurrentReviewBasis(tx, initiative);
    const existingEvidence = basis
      ? await readBasisEvidence(tx, viewer, basis)
      : null;
    const [returned] = await tx
      .select({
        at: spaceReviewDecisions.decidedAt,
        affected: spaceReviewDecisions.affectedIds,
      })
      .from(spaceReviewDecisions)
      .innerJoin(
        spaceReviewBases,
        eq(spaceReviewBases.id, spaceReviewDecisions.reviewBasisId),
      )
      .where(
        and(
          eq(spaceReviewDecisions.initiativeId, initiativeId),
          eq(spaceReviewDecisions.decision, "return"),
          eq(
            spaceReviewBases.agreementRevision,
            initiative.currentAgreementRevision,
          ),
        ),
      )
      .orderBy(desc(spaceReviewDecisions.decidedAt))
      .limit(1);
    const requiredFresh =
      returned &&
      (!returned.affected.length ||
        returned.affected.some(
          (item) =>
            !agreement.criteria.some(({ criterionId }) => criterionId === item),
        ) ||
        input.criterionIds.some((id) => returned.affected.includes(id)));

    if (requiredFresh && source.capturedAt <= returned.at)
      reviewBasisConflict("evidence_missing_or_stale");
    if (
      basis &&
      input.criterionIds.every((criterionId) =>
        existingEvidence?.readable.some(
          ({ row }) =>
            row.criterionId === criterionId && row.sourceId === source.id,
        ),
      )
    )
      return basis.id;
    const nextGeneration = basis
      ? initiative.currentReviewGeneration + 1
      : initiative.currentReviewGeneration;
    const id = randomUUID();

    await tx.insert(spaceReviewBases).values({
      id,
      initiativeId,
      agreementRevision: initiative.currentAgreementRevision,
      reviewGeneration: nextGeneration,
      coverageKind: agreement.coverageKind,
      releaseSetId: basis?.releaseSetId,
      releaseSetDigest: basis?.releaseSetDigest,
    });
    const retained = basis
      ? (
          await tx
            .select()
            .from(spaceCriterionEvidence)
            .where(eq(spaceCriterionEvidence.reviewBasisId, basis.id))
        ).filter((row) => !input.criterionIds.includes(row.criterionId))
      : [];

    if (retained.length > 0)
      await tx.insert(spaceCriterionEvidence).values(
        retained.map((row) => ({
          ...row,
          id: randomUUID(),
          reviewBasisId: id,
        })),
      );
    await tx.insert(spaceCriterionEvidence).values(
      input.criterionIds.map((criterionId) => ({
        id: randomUUID(),
        reviewBasisId: id,
        criterionId,
        evidenceKind: "artifact_revision" as const,
        producerProjectId: source.projectId,
        sourceId: source.id,
        sourceRevision: String(source.revision),
        contentDigest: source.digest,
        restrictionMeta: { runId: source.runId },
      })),
    );
    if (basis?.status === "open") {
      await tx
        .update(spaceReviewBases)
        .set({ status: "stale", updatedAt: new Date() })
        .where(eq(spaceReviewBases.id, basis.id));
    }
    await tx
      .update(spaceInitiatives)
      .set({
        currentReviewGeneration: nextGeneration,
        status:
          (agreement.coverageKind === "deliverable_only" ||
            Boolean(basis?.releaseSetId)) &&
          agreement.criteria.every(
            (criterion) =>
              input.criterionIds.includes(criterion.criterionId) ||
              retained.some((row) => row.criterionId === criterion.criterionId),
          )
            ? "ready_for_review"
            : "active",
        updatedAt: new Date(),
      })
      .where(eq(spaceInitiatives.id, initiative.id));
    log.info(
      {
        initiativeId,
        reviewBasisId: id,
        reviewGeneration: nextGeneration,
        criterionCount: input.criterionIds.length,
        sourceKind: "artifact_revision",
      },
      "criterion evidence revision pinned",
    );

    return id;
  });
}

export async function getSpaceReviewInputs(
  db: SpaceDb,
  viewer: Viewer,
  spaceId: string,
  initiativeId: string,
) {
  const { space, initiative, agreement, memberRole } =
    await readAuthorizedInitiativeAgreement(db, viewer, spaceId, initiativeId);
  const criteria = agreement.criteria;

  if (
    memberRole === "reader" ||
    space.status !== "active" ||
    space.ownerFrozenAt ||
    initiative.status === "accepted" ||
    !(await readReviewWork(db, agreement, spaceId)).enrolled
  )
    return { criteria, candidates: [] };
  const rows = await db
    .select({ id: productArtifactRevisions.id })
    .from(productArtifactRevisions)
    .innerJoin(
      runs,
      and(
        eq(runs.id, productArtifactRevisions.runId),
        inArray(runs.projectId, agreement.participatingProjectIds),
      ),
    )
    .where(
      and(
        isNotNull(productArtifactRevisions.artifactId),
        isNull(productArtifactRevisions.abandonedAt),
        sql`EXISTS (
        SELECT 1 FROM ${spaceInitiativeTasks}
        WHERE ${spaceInitiativeTasks.initiativeId} = ${initiative.id}
          AND ${spaceInitiativeTasks.agreementRevision} = ${agreement.agreementRevision}
          AND (${spaceInitiativeTasks.taskId} = ${runs.taskId} OR EXISTS (
            SELECT 1 FROM ${productTaskMaterials} WHERE
              ${productTaskMaterials.taskId} = ${spaceInitiativeTasks.taskId} AND
              ${productTaskMaterials.runId} = ${runs.id} AND
              ${productTaskMaterials.revisionId} = ${productArtifactRevisions.id} AND
              ${productTaskMaterials.kind} = 'artifact'
          ))
      )`,
      ),
    )
    .orderBy(desc(productArtifactRevisions.createdAt))
    .limit(50);
  const candidates: { id: string; title: string }[] = [];

  for (const { id } of rows) {
    const source = await readArtifactEvidence(db, viewer, id);

    if (source?.current)
      candidates.push({ id: source.id, title: source.title });
  }

  return { criteria, candidates };
}
