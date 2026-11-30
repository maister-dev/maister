import "server-only";

import type { SpaceDb } from "./access";
import type { spaceReleaseSets } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";

import { and, asc, desc, eq, gt, inArray, lte, or, sql } from "drizzle-orm";

import {
  spaceMembers,
  spaceReleaseClaims,
  spaceReleaseObservations,
  spaceReleaseStepAttempts,
  spaceReleaseStepDependencies,
  spaceReleaseSteps,
  spaceReleaseTargets,
} from "@/lib/db/schema";

type Step = typeof spaceReleaseSteps.$inferSelect;
type Release = typeof spaceReleaseSets.$inferSelect;

export function releaseStepSummary(step: Step) {
  return {
    stepId: step.id,
    targetId: step.targetId,
    projectId: step.projectId,
    stepOrder: step.stepOrder,
    stepKind: step.stepKind,
    expectedRef: step.expectedRef,
    expectedDigest: step.expectedDigest,
    status: step.status,
    failureReason: step.failureReason,
    revision: step.revision,
  };
}

export async function listReleaseSteps(db: SpaceDb, releaseSetId: string) {
  const rows = await db
    .select()
    .from(spaceReleaseSteps)
    .where(eq(spaceReleaseSteps.releaseSetId, releaseSetId))
    .orderBy(asc(spaceReleaseSteps.stepOrder));

  const readbacks =
    rows.length > 0
      ? await db
          .selectDistinctOn([spaceReleaseObservations.releaseStepId], {
            stepId: spaceReleaseObservations.releaseStepId,
            ref: spaceReleaseObservations.observedRef,
            digest: spaceReleaseObservations.observedDigest,
            verdict: spaceReleaseObservations.verdict,
            effectiveGeneration: spaceReleaseObservations.effectiveGeneration,
            observedAt: spaceReleaseObservations.observedAt,
          })
          .from(spaceReleaseObservations)
          .where(eq(spaceReleaseObservations.releaseSetId, releaseSetId))
          .orderBy(
            asc(spaceReleaseObservations.releaseStepId),
            desc(spaceReleaseObservations.observedAt),
            desc(spaceReleaseObservations.id),
          )
      : [];
  const byStep = new Map(
    readbacks.map(({ stepId, observedAt, ...value }) => [
      stepId,
      { ...value, observedAt: observedAt.toISOString() },
    ]),
  );

  return rows.map((step) => ({
    ...releaseStepSummary(step),
    latestReadback: byStep.get(step.id) ?? null,
  }));
}

export async function listViewerRestoreTargets(
  db: SpaceDb,
  releaseSetId: string,
  viewerId: string,
) {
  const now = new Date();
  const rows = await db
    .select({
      stepId: spaceReleaseSteps.id,
      prior: spaceReleaseStepAttempts.priorState,
    })
    .from(spaceReleaseClaims)
    .innerJoin(
      spaceReleaseSteps,
      eq(spaceReleaseSteps.id, spaceReleaseClaims.releaseStepId),
    )
    .innerJoin(
      spaceReleaseStepAttempts,
      and(
        eq(
          spaceReleaseStepAttempts.releaseStepId,
          spaceReleaseClaims.releaseStepId,
        ),
        eq(spaceReleaseStepAttempts.leaseEpoch, spaceReleaseClaims.leaseEpoch),
      ),
    )
    .where(
      and(
        eq(spaceReleaseClaims.releaseSetId, releaseSetId),
        eq(spaceReleaseClaims.claimState, "active"),
        inArray(spaceReleaseSteps.status, ["dispatched", "unknown"]),
        or(
          and(
            eq(spaceReleaseClaims.claimedByUserId, viewerId),
            gt(spaceReleaseClaims.leaseExpiresAt, now),
          ),
          and(
            lte(spaceReleaseClaims.leaseExpiresAt, now),
            sql`EXISTS (
            SELECT 1 FROM ${spaceMembers}
            WHERE ${spaceMembers.spaceId} = ${spaceReleaseSteps.spaceId}
              AND ${spaceMembers.userId} = ${viewerId}
              AND ${spaceMembers.role} = 'owner'
          )`,
          ),
        ),
      ),
    );

  return new Map(rows.map(({ stepId, prior }) => [stepId, prior.ref]));
}

export async function initializeQualifiedReleaseSteps(
  tx: SpaceDb,
  release: Release,
  order: string[],
): Promise<boolean> {
  const targets = await tx
    .select()
    .from(spaceReleaseTargets)
    .where(
      and(
        inArray(
          spaceReleaseTargets.id,
          release.requestedSteps.map((step) => step.targetId),
        ),
        eq(spaceReleaseTargets.spaceId, release.spaceId),
        eq(spaceReleaseTargets.status, "active"),
      ),
    );

  if (targets.length !== release.requestedSteps.length) return false;
  const orderByProject = new Map(
    order.map((projectId, index) => [projectId, index]),
  );
  const pending: {
    step: Release["requestedSteps"][number];
    target: typeof spaceReleaseTargets.$inferSelect;
    position: number;
  }[] = [];

  for (const step of release.requestedSteps) {
    const target = targets.find((row) => row.id === step.targetId);

    if (!target) return false;
    const componentId =
      step.stepKind === "native_package_adopt"
        ? release.candidateTuple.pins.find(
            (pin) => pin.packageName === target.packageName,
          )?.projectId
        : target.projectId;
    const position =
      step.stepKind === "joint_verify"
        ? order.length
        : componentId
          ? orderByProject.get(componentId)
          : undefined;

    if (position === undefined) return false;
    pending.push({ step, target, position });
  }
  if (
    order.some(
      (_project, index) => !pending.some((item) => item.position === index),
    )
  )
    return false;

  const rows = pending
    .sort((a, b) => a.position - b.position)
    .map(({ step, target }, index) => ({
      ...step,
      id: randomUUID(),
      releaseSetId: release.id,
      spaceId: release.spaceId,
      projectId: target.projectId,
      stepOrder: index + 1,
      status: index === 0 ? ("ready" as const) : ("pending" as const),
    }));

  const existing = await tx
    .select()
    .from(spaceReleaseSteps)
    .where(eq(spaceReleaseSteps.releaseSetId, release.id))
    .orderBy(asc(spaceReleaseSteps.stepOrder));

  if (existing.length > 0) {
    return (
      existing.length === rows.length &&
      rows.every((row, index) => {
        const saved = existing[index];

        return (
          saved.targetId === row.targetId &&
          saved.projectId === row.projectId &&
          saved.stepKind === row.stepKind &&
          saved.stepOrder === row.stepOrder
        );
      })
    );
  }

  await tx.insert(spaceReleaseSteps).values(rows);
  if (rows.length > 1) {
    await tx.insert(spaceReleaseStepDependencies).values(
      rows.slice(1).map((row, index) => ({
        releaseSetId: release.id,
        stepId: row.id,
        dependsOnStepId: rows[index]!.id,
      })),
    );
  }

  return true;
}
