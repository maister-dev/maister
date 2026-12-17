import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  executionAssignments,
  runs,
  scratchTurnInputCaptures,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";

export type PublicationClaim = Readonly<{
  capture: typeof scratchTurnInputCaptures.$inferSelect;
  leaseToken: string;
  assignmentId: string;
  assignmentEpoch: number;
}>;

/** Call under the Run lock. Never use an earlier read as authority for settlement. */
export async function lockPublicationOwner(
  tx: Db,
  captureId: string,
  leaseToken: string,
) {
  const [owner] = await tx
    .select({
      capture: scratchTurnInputCaptures,
      projectId: runs.projectId,
      createdByUserId: runs.createdByUserId,
      localPackageId: runs.localPackageId,
    })
    .from(scratchTurnInputCaptures)
    .innerJoin(runs, eq(runs.id, scratchTurnInputCaptures.runId))
    .innerJoin(
      executionAssignments,
      and(
        eq(executionAssignments.id, runs.executionAssignmentId),
        eq(executionAssignments.runId, runs.id),
        eq(
          executionAssignments.id,
          scratchTurnInputCaptures.executionAssignmentId,
        ),
        eq(
          executionAssignments.epoch,
          scratchTurnInputCaptures.assignmentEpoch,
        ),
      ),
    )
    .where(
      and(
        eq(scratchTurnInputCaptures.id, captureId),
        eq(scratchTurnInputCaptures.state, "publishing"),
        eq(scratchTurnInputCaptures.leaseToken, leaseToken),
        sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`,
        sql`${scratchTurnInputCaptures.deadlineAt} > clock_timestamp()`,
        inArray(runs.status, [
          "Pending",
          "Running",
          "NeedsInput",
          "NeedsInputIdle",
          "HumanWorking",
        ]),
        eq(executionAssignments.state, "active"),
        isNull(executionAssignments.addressedStopRequestedAt),
      ),
    )
    .for("update", { of: [executionAssignments, scratchTurnInputCaptures] });

  return owner;
}

export function publicationFenced(): MaisterError {
  return new MaisterError("CONFLICT", "Scratch publication ownership changed", {
    details: { reason: "assignment_fenced" },
  });
}

export async function assertScratchPublicationOwner(
  tx: Db,
  captureId: string,
  leaseToken: string,
): Promise<void> {
  const owner = await lockPublicationOwner(tx, captureId, leaseToken);

  if (!owner) throw publicationFenced();
  await authorizePublicationOwner(tx, owner);
}

export async function authorizePublicationOwner(
  tx: Db,
  owner: NonNullable<Awaited<ReturnType<typeof lockPublicationOwner>>>,
): Promise<void> {
  const {
    capture: { actorUserId, runId, turnScopeKey },
    projectId,
  } = owner;

  if (!projectId) {
    await assertLocalPackageAssistantActor(
      owner,
      actorUserId,
      { requireLock: true },
      tx,
    );

    return;
  }
  if (turnScopeKey === "launch") {
    if (owner.createdByUserId !== actorUserId) throw publicationFenced();
    await assertAddressedWorkspaceSessionAuthority(tx, runId);
  }
  await assertTaskLaunchUserAuthority(tx, projectId, actorUserId, [
    turnScopeKey === "launch" ? "launchRun" : "operateScratchRun",
  ]);
  await assertScratchRunVisibleForActor(tx, runId, actorUserId);
  await authorizeRunsKnowledgeDisclosure(
    tx,
    { kind: "user", userId: actorUserId },
    [runId],
  );
}

export async function withPublicationOwner<T>(
  db: Db,
  claim: PublicationClaim,
  action: (tx: Db) => Promise<T>,
): Promise<T> {
  return db.transaction(async (tx) => {
    await lockScratchRunRows(tx, claim.capture.runId);
    await assertScratchPublicationOwner(tx, claim.capture.id, claim.leaseToken);

    return action(tx);
  });
}
