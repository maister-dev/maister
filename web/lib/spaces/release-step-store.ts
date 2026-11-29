import "server-only";

import type { SpaceDb } from "./access";
import type { spaceReleaseSets } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";

import { and, asc, eq, inArray } from "drizzle-orm";

import {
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
  return rows.map(releaseStepSummary);
}

export async function initializeQualifiedReleaseSteps(
  tx: SpaceDb,
  release: Release,
  order: string[],
): Promise<boolean> {
  const existing = await tx
    .select({ id: spaceReleaseSteps.id })
    .from(spaceReleaseSteps)
    .where(eq(spaceReleaseSteps.releaseSetId, release.id))
    .limit(1);
  if (existing.length) return true;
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
  const pending = [];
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
