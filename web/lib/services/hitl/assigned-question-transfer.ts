import "server-only";

import type { Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { CommittedAttemptSeed } from "@/lib/tasks/host-owned-attempt-seed";
import type { TransferPredecessorTaskLaunchResult } from "@/lib/tasks/launch-handoff";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  assertRunKnowledgeDisclosure,
  authorizeRunKnowledgeDisclosure,
} from "@/lib/brain/knowledge-run-disclosure";
import {
  hitlRequests,
  projects,
  runs,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { assertInteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { verifyHostOwnedAttemptSeed } from "@/lib/tasks/host-owned-attempt-seed";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { transferPredecessorTaskLaunchReservation } from "@/lib/tasks/launch-handoff";
import { withHandoffReplay } from "@/lib/tasks/launch-handoff-replay";
import {
  prepareInteractiveTaskLaunchHandoff,
  taskLaunchHandoffSettingsToken,
} from "@/lib/tasks/launch-intent";
import { verifyLocalCommittedWorktreeSeed } from "@/lib/tasks/return-seed";

import { assertAssignedQuestionOwnsCurrentParkedTurn } from "./assigned-question-ownership";

const log = pino({
  name: "assigned-question-actions",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * Verify that a parked primary Run's writable worktree has a reachable exact
 * committed seed with ZERO unpreserved uncommitted/untracked changes before
 * executing a `new_attempt` handoff (ADR-256 Turn and transfer rule #2).
 */
export async function verifyCleanCommittedSeedForNewAttempt(
  db: Db,
  run: Run,
): Promise<CommittedAttemptSeed | null> {
  if ((run.agentWorkspace ?? "none") !== "worktree") {
    return null;
  }

  const [ws] = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, run.id))
    .limit(1);

  if (ws?.ownershipKind === "host_owned") {
    if (!run.projectId)
      throw new MaisterError(
        "PRECONDITION",
        "Missing project for parked workspace",
      );
    const [project] = await db
      .select({ mainBranch: projects.mainBranch })
      .from(projects)
      .where(eq(projects.id, run.projectId));

    if (!project)
      throw new MaisterError(
        "PRECONDITION",
        "Missing project for parked workspace",
      );

    return verifyHostOwnedAttemptSeed(
      db,
      ws,
      run.projectId,
      project.mainBranch,
    );
  }

  if (!ws || ws.removedAt || !ws.parentRepoPath || !ws.worktreePath) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree is unavailable; preserve or end the attempt before starting a new one",
      { details: { reason: "seed_unavailable" } },
    );
  }

  if (!ws.branch) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree branch is missing; cannot verify committed seed custody",
      { details: { reason: "worktree_seed_unavailable" } },
    );
  }

  return verifyLocalCommittedWorktreeSeed({
    worktreePath: ws.worktreePath,
    parentRepoPath: ws.parentRepoPath,
    branch: ws.branch,
    requireReachable: true,
  });
}

/**
 * Explicitly confirm and execute an atomic `new_attempt` successor handoff for
 * a parked assigned primary question (ADR-256 / DAC-04 / Turn and transfer
 * rules #2 & #3).
 *
 * Requires an interactive browser session principal with current `answerHitl`
 * and `launchRun` grants, verifies clean committed seed custody (never losing
 * unpreserved worktree edits), and transfers the exclusive task reservation
 * atomically via `transferPredecessorTaskLaunchReservation`.
 */
export async function confirmAssignedQuestionSuccessorTransfer(
  db: Db,
  input: Readonly<{
    projectId: string;
    runId: string;
    hitlRequestId: string;
    principal: InteractiveTaskLaunchPrincipal;
    requestKey: string;
    recordSuccessAudit?: (tx: Db, statusCode: number) => Promise<void>;
  }>,
): Promise<TransferPredecessorTaskLaunchResult> {
  assertInteractiveTaskLaunchPrincipal(input.principal);

  await assertRunKnowledgeDisclosure(
    db,
    { kind: "user", userId: input.principal.userId },
    input.runId,
  );

  const [run] = await db
    .select()
    .from(runs)
    .where(eq(runs.id, input.runId))
    .limit(1);
  const [hitl] = await db
    .select()
    .from(hitlRequests)
    .where(eq(hitlRequests.id, input.hitlRequestId))
    .limit(1);

  if (
    !run?.taskId ||
    run.projectId !== input.projectId ||
    !hitl ||
    hitl.runId !== run.id ||
    hitl.taskId !== run.taskId ||
    hitl.chosenDisposition !== "new_attempt" ||
    !hitl.acceptedId
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Successor handoff requires an answered question with chosenDisposition=new_attempt",
      { details: { reason: "new_attempt_disposition_required" } },
    );
  }

  const authorize = async (tx: Db) => {
    await assertTaskLaunchUserAuthority(
      tx,
      input.projectId,
      input.principal.userId,
      ["answerHitl", "launchRun"],
    );
    await authorizeRunKnowledgeDisclosure(
      tx,
      { kind: "user", userId: input.principal.userId },
      input.runId,
    );
  };

  const taskId = run.taskId;
  const acceptedAnswerId = hitl.acceptedId;

  return withHandoffReplay(
    db,
    {
      ...input,
      taskId,
      authorize,
      matches: (prior) => {
        const witness = prior.executionWitness?.predecessorHandoff;

        return (
          witness?.kind === "question_new_attempt" &&
          witness.predecessorRunId === run.id &&
          witness.hitlRequestId === hitl.id &&
          witness.acceptedAnswerId === acceptedAnswerId
        );
      },
    },
    async () => {
      await assertAssignedQuestionOwnsCurrentParkedTurn(
        db,
        run,
        hitl,
        input.projectId,
        input.runId,
      );
      const [task] = await db
        .select({
          id: tasks.id,
          revision: tasks.revision,
          targetRevision: tasks.targetRevision,
        })
        .from(tasks)
        .where(and(eq(tasks.id, taskId), eq(tasks.projectId, input.projectId)));

      if (!task)
        throw new MaisterError(
          "PRECONDITION",
          "Task not found for new attempt",
        );
      const [workspace] = await db
        .select({ version: sql<string>`xmin::text` })
        .from(workspaces)
        .where(eq(workspaces.runId, run.id));
      const verifiedSeed = await verifyCleanCommittedSeedForNewAttempt(db, run);
      const expectedSettingsToken = await taskLaunchHandoffSettingsToken(
        db,
        task.id,
        {
          relaunchOfRunId: run.id,
          ...(verifiedSeed ? { baseCommit: verifiedSeed.headSha } : {}),
        },
      );

      const prepared = await prepareInteractiveTaskLaunchHandoff(
        db,
        input.principal,
        {
          taskId: task.id,
          expectedTaskRevision: task.revision,
          expectedTargetRevision: task.targetRevision,
          expectedSettingsToken,
          relaunchOfRunId: run.id,
          ...(verifiedSeed ? { baseCommit: verifiedSeed.headSha } : {}),
        },
        input.requestKey,
        undefined,
        undefined,
        {
          version: 1,
          kind: "question_new_attempt",
          predecessorRunId: run.id,
          hitlRequestId: hitl.id,
          acceptedAnswerId,
          verifiedSeedSha: verifiedSeed?.headSha ?? null,
          preservedSnapshotRef: verifiedSeed?.preservedSnapshotRef ?? null,
        },
      );

      const transfer = await transferPredecessorTaskLaunchReservation(db, {
        prepared,
        predecessorRunId: run.id,
        allowedPredecessorStatuses: ["NeedsInputIdle"],
        handoffCause: "question_new_attempt",
        abandonReason:
          "superseded by confirmed new-attempt human clarification",
        verifySeed: verifiedSeed
          ? async () => {
              const current = await verifyCleanCommittedSeedForNewAttempt(
                db,
                run,
              );

              if (
                current?.headSha !== verifiedSeed.headSha ||
                current.preservedSnapshotRef !==
                  verifiedSeed.preservedSnapshotRef
              ) {
                throw new MaisterError(
                  "CONFLICT",
                  "The parked checkout changed before transfer",
                  {
                    details: { reason: "worktree_seed_unavailable" },
                  },
                );
              }
            }
          : undefined,
        hooks: {
          authorize,
          beforeSettlement: async (
            tx,
            { predecessor, workspaceVersion, predecessorQuestion },
          ) => {
            if (workspaceVersion !== (workspace?.version ?? null)) {
              throw new MaisterError(
                "CONFLICT",
                "The parked workspace changed before transfer",
                {
                  details: { reason: "transfer_precondition_changed" },
                },
              );
            }
            const lockedHitl = predecessorQuestion ?? undefined;

            await assertAssignedQuestionOwnsCurrentParkedTurn(
              tx,
              predecessor,
              lockedHitl,
              input.projectId,
              run.id,
            );

            if (
              !lockedHitl ||
              lockedHitl.acceptedId !== acceptedAnswerId ||
              lockedHitl.chosenDisposition !== "new_attempt" ||
              lockedHitl.successorRunId !== null ||
              lockedHitl.continuationOutcome === "queued"
            ) {
              throw new MaisterError(
                "CONFLICT",
                "Assigned question state changed before successor handoff",
                { details: { reason: "transfer_precondition_changed" } },
              );
            }
          },
          afterSuccessorInsert: async (tx, { receipt }) => {
            await tx
              .update(hitlRequests)
              .set({
                continuationOutcome: "queued",
                continuationReason: "new_attempt_accepted",
              })
              .where(
                and(
                  eq(hitlRequests.id, hitl.id),
                  isNull(hitlRequests.successorRunId),
                ),
              );
            await recordTaskActivity(tx, {
              taskId: run.taskId!,
              projectId: input.projectId,
              actor: actorForUserId(input.principal.userId),
              eventKind: "clarification_answered",
              payload: {
                action: "new_attempt_transferred",
                hitlRequestId: hitl.id,
                predecessorRunId: run.id,
                successorIntentId: receipt.intentId,
              },
            });
            await input.recordSuccessAudit?.(tx, 202);
          },
        },
      });

      log.info(
        {
          predecessorRunId: run.id,
          hitlRequestId: hitl.id,
          successorIntentId: transfer.receipt.intentId,
          kind: transfer.kind,
        },
        "assigned-question-successor-transfer-completed",
      );

      return transfer;
    },
  );
}
