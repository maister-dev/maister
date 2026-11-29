import "server-only";

import type { SpaceDb } from "./access";

import { and, asc, eq, lt } from "drizzle-orm";
import pino from "pino";

import { recoverSpaceReleaseStep } from "./release-steps";

import { spaceReleaseClaims, spaceReleaseSteps, users } from "@/lib/db/schema";

const log = pino({
  name: "spaces.release-recovery",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function recoverExpiredReleaseClaims(
  db: SpaceDb,
): Promise<{ scanned: number; errors: string[] }> {
  const now = new Date();
  const due = await db
    .select({
      claim: spaceReleaseClaims,
      step: spaceReleaseSteps,
      viewer: users,
    })
    .from(spaceReleaseClaims)
    .innerJoin(
      spaceReleaseSteps,
      eq(spaceReleaseSteps.id, spaceReleaseClaims.releaseStepId),
    )
    .leftJoin(users, eq(users.id, spaceReleaseClaims.claimedByUserId))
    .where(
      and(
        eq(spaceReleaseClaims.claimState, "active"),
        lt(spaceReleaseClaims.leaseExpiresAt, now),
        lt(spaceReleaseSteps.updatedAt, new Date(now.getTime() - 60_000)),
      ),
    )
    .orderBy(asc(spaceReleaseSteps.updatedAt), asc(spaceReleaseSteps.id))
    .limit(25);
  const errors: string[] = [];

  for (const { claim, step, viewer } of due) {
    if (
      !viewer ||
      viewer.accountStatus !== "active" ||
      viewer.mustChangePassword
    )
      continue;
    try {
      await recoverSpaceReleaseStep(
        db,
        viewer,
        claim.releaseSetId,
        claim.releaseStepId,
        {
          revision: step.revision,
          mode: "reconcile",
          key: `expiry-${claim.id}-${step.revision}`,
        },
      );
    } catch (error) {
      const reason = error instanceof Error ? error.name : "Unknown";

      log.warn(
        {
          releaseId: claim.releaseSetId,
          stepId: step.id,
          leaseEpoch: claim.leaseEpoch,
          reason,
        },
        "expired release claim still requires recovery",
      );
      errors.push(step.id);
    }
  }

  return { scanned: due.length, errors };
}
