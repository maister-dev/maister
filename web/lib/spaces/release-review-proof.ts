import "server-only";

import type { SpaceDb } from "./access";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { readNativeReleaseState } from "./release-adapters/native-package";
import { readExternalReleaseState } from "./release-adapters/observers";
import { readCurrentReleaseQualification } from "./release-qualification-evidence";

import {
  spaceCriterionEvidence,
  spaceInitiatives,
  spaceReleaseClaims,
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

export const releaseObservationLifetimeMs = 120_000;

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

  if (!release) return null;
  const checkIds = await readCurrentReleaseQualification(db, release);

  if (!checkIds) return null;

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
    .where(eq(spaceReleaseObservations.releaseSetId, release.id))
    .orderBy(
      asc(spaceReleaseObservations.releaseStepId),
      desc(spaceReleaseObservations.createdAt),
      desc(spaceReleaseObservations.id),
    );
  const observations = steps.flatMap(({ step, target }) => {
    const proof = observed.find((entry) => entry.releaseStepId === step.id);

    if (
      !proof ||
      proof.verdict !== "verified" ||
      Date.now() - proof.observedAt.getTime() > releaseObservationLifetimeMs ||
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
    version: 2,
    tupleDigest: release.tupleDigest,
    order: release.selectedOrder,
    qualificationGeneration: release.qualificationGeneration,
    checkIds,
    observations: observations.map(({ proof, target }) => ({
      id: proof.id,
      digest: proof.evidenceDigest,
      targetRevision: target.revision,
    })),
  });

  return { release, observations, pinDigest };
}

function matchesReleaseReadback(
  proof: typeof spaceReleaseObservations.$inferSelect,
  latest: Awaited<ReturnType<typeof readNativeReleaseState>>,
): boolean {
  return (
    latest !== null &&
    latest.state.ref === proof.observedRef &&
    latest.state.digest === proof.observedDigest &&
    latest.state.installId === proof.observedPackageInstallId &&
    latest.state.effectiveGeneration === proof.effectiveGeneration &&
    latest.sourceKind === proof.sourceKind &&
    latest.producer === proof.evidence.producer
  );
}

/** The review transaction holds project SHARE locks against the native package writers. */
export async function verifyLockedNativeReleaseReadback(
  tx: SpaceDb,
  pin: NonNullable<Awaited<ReturnType<typeof readConfirmedReleasePin>>>,
): Promise<boolean> {
  for (const { target, proof } of pin.observations) {
    if (
      target.targetKind === "native_project_package" &&
      !matchesReleaseReadback(proof, await readNativeReleaseState(tx, target))
    )
      return false;
  }

  return true;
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

    if (!matchesReleaseReadback(proof, latest)) {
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
    const previousReceipts =
      previous.releaseSetId === identity.releaseId
        ? await tx
            .select({ id: spaceCriterionEvidence.sourceId })
            .from(spaceCriterionEvidence)
            .where(
              and(
                eq(spaceCriterionEvidence.reviewBasisId, previous.id),
                eq(spaceCriterionEvidence.evidenceKind, "release_observation"),
              ),
            )
        : [];
    const unchangedInstallation =
      previous.releaseSetId === identity.releaseId &&
      contentDigest(previousReceipts.map(({ id }) => id).sort()) ===
        contentDigest(pin.observations.map(({ proof }) => proof.id).sort());

    // Samples remain valid when only qualification evidence changes.
    if (!previous.releaseSetId || unchangedInstallation) {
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
