import "server-only";

import type { SpaceDb } from "./access";

import { and, asc, desc, eq, inArray } from "drizzle-orm";

import { readCurrentReleaseQualification } from "./release-qualification-evidence";

import {
  spaceReleaseClaims,
  spaceReleaseObservations,
  spaceReleaseSets,
  spaceReleaseSteps,
  spaceReleaseTargets,
} from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";

export type ReleaseIdentity = {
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
