import "server-only";

import type { SpaceDb } from "./access";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { readNativeReleaseState } from "./release-adapters/native-package";
import { readExternalReleaseState } from "./release-adapters/observers";
import {
  deriveReleaseQualification,
  planReleaseMatrix,
} from "./release-matrix";

import {
  spaceCriterionEvidence,
  spaceInitiatives,
  spaceReleaseClaims,
  spaceReleaseMatrixCells,
  spaceReleaseObservations,
  spaceReleaseSets,
  spaceReleaseSteps,
  spaceReleaseTargets,
  spaceReviewBases,
} from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";

const log = pino({
  name: "spaces.release-review",
  level: process.env.LOG_LEVEL ?? "info",
});
const INSTALLATION_CRITERION = "@installation";

type ReleaseIdentity = {
  releaseId: string;
  spaceId: string;
  initiativeId: string;
  agreementRevision: number;
};

export async function readConfirmedReleasePin(
  db: SpaceDb,
  identity: ReleaseIdentity,
) {
  const [release] = await db
    .select()
    .from(spaceReleaseSets)
    .where(
      and(
        eq(spaceReleaseSets.id, identity.releaseId),
        eq(spaceReleaseSets.spaceId, identity.spaceId),
        eq(spaceReleaseSets.initiativeId, identity.initiativeId),
        eq(spaceReleaseSets.agreementRevision, identity.agreementRevision),
        eq(spaceReleaseSets.status, "qualified"),
      ),
    );

  if (!release?.selectedOrder) return null;
  const cells = await db
    .select()
    .from(spaceReleaseMatrixCells)
    .where(eq(spaceReleaseMatrixCells.releaseSetId, release.id));
  const decision = deriveReleaseQualification(
    planReleaseMatrix(
      release.baselineTuple,
      release.candidateTuple,
      release.declaredOrders,
    ),
    cells,
  );

  if (
    decision.status !== "qualified" ||
    contentDigest(decision.selectedOrder) !==
      contentDigest(release.selectedOrder)
  )
    return null;

  const steps = await db
    .select({ step: spaceReleaseSteps, target: spaceReleaseTargets })
    .from(spaceReleaseSteps)
    .innerJoin(
      spaceReleaseTargets,
      eq(spaceReleaseTargets.id, spaceReleaseSteps.targetId),
    )
    .where(eq(spaceReleaseSteps.releaseSetId, release.id))
    .orderBy(asc(spaceReleaseSteps.stepOrder));

  if (
    !steps.length ||
    steps.some(
      ({ step, target }) =>
        step.status !== "verified" || target.status !== "active",
    )
  )
    return null;
  const conflicts = await db
    .select({ id: spaceReleaseClaims.id })
    .from(spaceReleaseClaims)
    .where(
      and(
        eq(spaceReleaseClaims.claimState, "active"),
        inArray(
          spaceReleaseClaims.deploymentScopeKey,
          steps.map(({ target }) => target.deploymentScopeKey),
        ),
      ),
    )
    .limit(1);

  if (conflicts.length) return null;
  const observed = await db
    .selectDistinctOn([spaceReleaseObservations.releaseStepId])
    .from(spaceReleaseObservations)
    .where(
      and(
        eq(spaceReleaseObservations.releaseSetId, release.id),
        eq(spaceReleaseObservations.verdict, "verified"),
      ),
    )
    .orderBy(
      asc(spaceReleaseObservations.releaseStepId),
      desc(spaceReleaseObservations.createdAt),
      desc(spaceReleaseObservations.id),
    );
  const observations = steps.flatMap(({ step, target }) => {
    const proof = observed.find((entry) => entry.releaseStepId === step.id);

    if (
      !proof ||
      proof.targetId !== target.id ||
      proof.observedRef !== step.expectedRef ||
      proof.observedDigest !== step.expectedDigest ||
      (step.expectedPackageInstallId &&
        proof.observedPackageInstallId !== step.expectedPackageInstallId) ||
      (target.targetKind === "native_project_package" &&
        (proof.sourceKind !== "native_package_attachment" ||
          !proof.effectiveGeneration)) ||
      (target.targetKind === "external_environment" &&
        proof.sourceKind !== "external_observer")
    )
      return [];

    return [{ step, target, proof }];
  });

  if (observations.length !== steps.length) return null;
  const pinDigest = contentDigest({
    version: 1,
    tupleDigest: release.tupleDigest,
    order: release.selectedOrder,
    observations: observations.map(({ proof, target }) => ({
      id: proof.id,
      digest: proof.evidenceDigest,
      targetRevision: target.revision,
    })),
  });

  return { release, observations, pinDigest };
}

export async function verifyCurrentReleaseReadback(
  db: SpaceDb,
  identity: ReleaseIdentity,
) {
  const pin = await readConfirmedReleasePin(db, identity);

  if (!pin) return null;
  for (const { target, step, proof } of pin.observations) {
    const latest =
      target.targetKind === "native_project_package"
        ? await readNativeReleaseState(db, target)
        : await readExternalReleaseState(target);

    if (
      !latest ||
      latest.state.ref !== proof.observedRef ||
      latest.state.digest !== proof.observedDigest ||
      latest.state.installId !== proof.observedPackageInstallId ||
      latest.state.effectiveGeneration !== proof.effectiveGeneration ||
      latest.sourceKind !== proof.sourceKind ||
      latest.producer !== proof.evidence.producer
    ) {
      log.warn(
        {
          releaseId: identity.releaseId,
          stepId: step.id,
          targetId: target.id,
          reason: "release_ref_mismatch",
        },
        "installed release no longer matches review pin",
      );

      return null;
    }
  }

  return { pinDigest: pin.pinDigest, verifiedAt: new Date() };
}

export async function sealReleaseReviewBasis(
  tx: SpaceDb,
  identity: ReleaseIdentity,
): Promise<void> {
  const pin = await readConfirmedReleasePin(tx, identity);

  if (!pin) return;
  const [initiative] = await tx
    .select()
    .from(spaceInitiatives)
    .where(
      and(
        eq(spaceInitiatives.id, identity.initiativeId),
        eq(spaceInitiatives.spaceId, identity.spaceId),
      ),
    )
    .for("update");

  if (
    !initiative ||
    initiative.currentAgreementRevision !== identity.agreementRevision ||
    initiative.coverageKind !== "release_coupled" ||
    initiative.status === "accepted"
  )
    return;
  const [previous] = await tx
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

  if (
    previous?.releaseSetId === identity.releaseId &&
    previous.releaseSetDigest === pin.pinDigest
  )
    return;
  const id = randomUUID();
  const generation = previous
    ? initiative.currentReviewGeneration + 1
    : initiative.currentReviewGeneration;

  await tx.insert(spaceReviewBases).values({
    id,
    initiativeId: initiative.id,
    agreementRevision: identity.agreementRevision,
    reviewGeneration: generation,
    coverageKind: "release_coupled",
    releaseSetId: identity.releaseId,
    releaseSetDigest: pin.pinDigest,
  });
  if (previous) {
    // For a different already-deployed candidate require a fresh product artifact.
    // Existing samples submitted while awaiting this deployment can still be judged against it.
    if (!previous.releaseSetId) {
      const rows = await tx
        .select()
        .from(spaceCriterionEvidence)
        .where(
          and(
            eq(spaceCriterionEvidence.reviewBasisId, previous.id),
            eq(spaceCriterionEvidence.evidenceKind, "artifact_revision"),
          ),
        )
        .limit(32);

      if (rows.length)
        await tx.insert(spaceCriterionEvidence).values(
          rows.map((row) => ({
            ...row,
            id: randomUUID(),
            reviewBasisId: id,
          })),
        );
    }
    if (previous.status === "open")
      await tx
        .update(spaceReviewBases)
        .set({ status: "stale", updatedAt: new Date() })
        .where(eq(spaceReviewBases.id, previous.id));
  }
  await tx.insert(spaceCriterionEvidence).values(
    pin.observations.map(({ step, proof }) => ({
      id: randomUUID(),
      reviewBasisId: id,
      criterionId: INSTALLATION_CRITERION,
      evidenceKind: "release_observation" as const,
      producerProjectId: step.projectId,
      sourceId: proof.id,
      sourceRevision: String(proof.leaseEpoch),
      contentDigest: proof.evidenceDigest,
    })),
  );
  await tx
    .update(spaceInitiatives)
    .set({ currentReviewGeneration: generation, updatedAt: new Date() })
    .where(eq(spaceInitiatives.id, initiative.id));
  log.info(
    {
      releaseId: identity.releaseId,
      initiativeId: initiative.id,
      reviewBasisId: id,
      generation,
    },
    "verified release bound to initiative review",
  );
}
