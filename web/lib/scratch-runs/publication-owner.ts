import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, isNull, sql } from "drizzle-orm";

import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import {
  executionAssignments,
  runs,
  scratchRuns,
  scratchTurnInputCaptures,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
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
      executionHostId: executionAssignments.executionHostId,
    })
    .from(scratchTurnInputCaptures)
    .innerJoin(runs, eq(runs.id, scratchTurnInputCaptures.runId))
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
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
        sql`${scratchRuns.dialogStatus} NOT IN ('Done', 'Abandoned', 'Crashed')`,
        sql`(${scratchTurnInputCaptures.turnScopeKey} <> 'launch' OR ${scratchRuns.preCreateStage} = 'pending_inputs')`,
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
    if (owner.createdByUserId !== actorUserId) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "this assistant run belongs to another user",
      );
    }
    if (!owner.localPackageId) {
      throw new MaisterError(
        "PRECONDITION",
        "assistant run has no local package to lock",
      );
    }
    const result = await tx.execute<{
      role: string;
      account_status: string;
      must_change_password: boolean;
      package_status: string;
      lock_held: boolean;
    }>(sql`
      SELECT u.role,
             u.account_status,
             u.must_change_password,
             lp.status AS package_status,
             coalesce(
               lp.locked_by_user_id = ${actorUserId}
                 AND lp.lock_expires_at > clock_timestamp(),
               false
             ) AS lock_held
      FROM users u
      JOIN local_packages lp ON lp.id = ${owner.localPackageId}
      WHERE u.id = ${actorUserId}
      FOR SHARE OF u, lp
    `);
    const row = result.rows[0];

    if (!row) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current assistant actor or local package is unavailable",
        { details: { reason: "launch_authority_revoked" } },
      );
    }
    if (row.account_status !== "active") {
      throw new MaisterError(
        "ACCOUNT_INACTIVE",
        "Account is not active. Ask an admin to approve or re-enable it.",
      );
    }
    if (row.must_change_password) {
      throw new MaisterError(
        "PASSWORD_CHANGE_REQUIRED",
        "Password change required before any action",
      );
    }
    if (row.role !== "member" && row.role !== "admin") {
      throw new MaisterError("UNAUTHORIZED", "Requires global role: member", {
        details: { reason: "launch_authority_revoked" },
      });
    }
    if (row.package_status !== "active") {
      throw new MaisterError("PRECONDITION", "Local package is unavailable", {
        details: { reason: "run_unavailable" },
      });
    }
    if (!row.lock_held) {
      throw new MaisterError(
        "CONFLICT",
        "edit-lock not held — reopen the package editor to continue",
        { details: { reason: "edit_lock_not_held" } },
      );
    }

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
