import "server-only";

import type { SpaceDb } from "./access";

import { and, asc, eq, inArray, lt, sql } from "drizzle-orm";
import pino from "pino";

import { reconcileExpiredReleaseClaim } from "./release-steps";

import {
  spaceMembers,
  spaceReleaseClaims,
  spaceReleaseSteps,
  users,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

const log = pino({
  name: "spaces.release-recovery",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function recoverExpiredReleaseClaims(
  db: SpaceDb,
): Promise<{ scanned: number; errors: string[] }> {
  const now = new Date();
  const due = await db.transaction(async (tx) => {
    const nextCheck = sql<Date>`coalesce(${spaceReleaseClaims.lastRecoveryAttemptAt}, ${spaceReleaseClaims.leaseExpiresAt})`;
    const entries = await tx
      .select({ claim: spaceReleaseClaims, spaceId: spaceReleaseSteps.spaceId })
      .from(spaceReleaseClaims)
      .innerJoin(
        spaceReleaseSteps,
        eq(spaceReleaseSteps.id, spaceReleaseClaims.releaseStepId),
      )
      .where(
        and(
          eq(spaceReleaseClaims.claimState, "active"),
          lt(spaceReleaseClaims.leaseExpiresAt, now),
          lt(nextCheck, new Date(now.getTime() - 60_000)),
        ),
      )
      .orderBy(asc(nextCheck), asc(spaceReleaseClaims.id))
      .limit(25)
      .for("update", { of: spaceReleaseClaims, skipLocked: true });

    if (entries.length > 0)
      await tx
        .update(spaceReleaseClaims)
        .set({ lastRecoveryAttemptAt: now })
        .where(
          inArray(
            spaceReleaseClaims.id,
            entries.map(({ claim }) => claim.id),
          ),
        );

    return entries;
  });
  const errors: string[] = [];

  for (const { claim, spaceId } of due) {
    const candidates = await db
      .select({ id: users.id, role: users.role })
      .from(spaceMembers)
      .innerJoin(users, eq(users.id, spaceMembers.userId))
      .where(
        and(
          eq(spaceMembers.spaceId, spaceId),
          eq(users.accountStatus, "active"),
          eq(users.mustChangePassword, false),
          sql`(${spaceMembers.role} = 'owner' OR ${users.id} = ${claim.claimedByUserId})`,
        ),
      )
      .orderBy(
        sql`(${users.id} = ${claim.claimedByUserId}) DESC NULLS LAST`,
        asc(users.id),
      );

    let reconciled = false;

    for (const viewer of candidates) {
      try {
        await reconcileExpiredReleaseClaim(db, viewer, claim);
        reconciled = true;
        break;
      } catch (error) {
        if (
          isMaisterError(error) &&
          ["UNAUTHORIZED", "PRECONDITION"].includes(error.code)
        )
          continue;

        log.warn(
          {
            releaseId: claim.releaseSetId,
            stepId: claim.releaseStepId,
            leaseEpoch: claim.leaseEpoch,
            errorType: error instanceof Error ? error.name : "Unknown",
          },
          "expired release claim still requires recovery",
        );
        break;
      }
    }
    if (!reconciled) errors.push(claim.releaseStepId);
  }

  return { scanned: due.length, errors };
}
