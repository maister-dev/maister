import "server-only";

import type { HitlRequest, Run } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type { InteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import type { TransferPredecessorTaskLaunchResult } from "@/lib/tasks/launch-handoff";

import { and, desc, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  hitlRequests,
  projects,
  runs,
  taskLaunchIntents,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { agentCheckpointEnvelopeSchema } from "@/lib/execution-host/agent-permission-handoff";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { getHostById } from "@/lib/execution-host/hosts";
import {
  readAddressedWorkspaceStatus,
  resolveAddressedWorkspaceRevision,
} from "@/lib/execution-host/workspace-preparation";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { abandonRunInTransaction } from "@/lib/runs/state-transitions";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { actorForUserId, recordTaskActivity } from "@/lib/social/activity";
import { assertInteractiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { hostOwnedAttemptSeed, type CommittedAttemptSeed } from "@/lib/tasks/host-owned-attempt-seed";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { emitTaskLaunchChanged } from "@/lib/tasks/launch-events";
import { transferPredecessorTaskLaunchReservation } from "@/lib/tasks/launch-handoff";
import {
  interactiveTaskLaunchAuthority,
  prepareInteractiveTaskLaunchHandoff,
  replayTaskLaunch,
  taskLaunchHandoffSettingsToken,
} from "@/lib/tasks/launch-intent";
import { lockTaskLaunchReservation } from "@/lib/tasks/launch-locks";
import {
  assertBaseCommitReachable,
  resolveBaseCommit,
  statusPorcelain,
} from "@/lib/worktree";
import { currentBranchName } from "@/lib/worktree/branches";

export {
  assignedQuestionResumeAllowedSql,
  clearSuppressedAssignedQuestionWakes,
  confirmAssignedQuestionPromptAccepted,
  isAssignedQuestionResumable,
  isAssignedQuestionResumeGrantEligible,
} from "./assigned-question-state";

const log = pino({
  name: "assigned-question-actions",
  level: process.env.LOG_LEVEL ?? "info",
});

function hasConsumedAgentResumeGrant(response: unknown): boolean {
  if (!response || typeof response !== "object" || Array.isArray(response)) {
    return false;
  }
  const grant = (response as Record<string, unknown>)._agentResume;

  return grant !== null && typeof grant === "object" && !Array.isArray(grant);
}

function assertAssignedQuestionMatchesParkedRun(
  run: Run | undefined,
  hitl: HitlRequest | undefined,
  projectId: string,
  runId: string,
): asserts run is Run {
  if (!run || run.projectId !== projectId || !run.taskId) {
    throw new MaisterError("PRECONDITION", "Assigned question Run not found");
  }
  if (
    !hitl ||
    hitl.runId !== runId ||
    hitl.taskId !== run.taskId ||
    hitl.kind !== "agent_question" ||
    hitl.assignedQuestionVersion === null
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned question does not match the specified Run",
    );
  }
  if (
    !hitl.respondedAt ||
    hitl.supersededAt ||
    hitl.activationState !== "active"
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Assigned question is not an answered active checkpoint",
    );
  }
  if (
    hasConsumedAgentResumeGrant(hitl.response) ||
    hitl.continuationOutcome === "continued" ||
    hitl.continuationOutcome === "terminal"
  ) {
    throw new MaisterError(
      "CONFLICT",
      "This checkpoint question has already been consumed by a continuation or terminal transition",
      { details: { reason: "checkpoint_already_consumed" } },
    );
  }
  if (
    run.status !== "NeedsInputIdle" ||
    (hitl.successorRunId !== null && hitl.successorRunId !== runId)
  ) {
    throw new MaisterError(
      "CONFLICT",
      "A successor transfer or terminal transition has already committed for this checkpoint",
      {
        details: {
          reason:
            hitl.successorRunId && hitl.successorRunId !== runId
              ? "transfer_already_committed"
              : "checkpoint_no_longer_paused",
        },
      },
    );
  }
}

function extractCheckpointAssignmentId(schema: unknown): string | null {
  const envelope = agentCheckpointEnvelopeSchema.safeParse(schema);

  if (envelope.success) {
    return envelope.data.agentPrompt.assignmentId;
  }
  if (schema && typeof schema === "object" && !Array.isArray(schema)) {
    const agentPrompt = (schema as Record<string, unknown>).agentPrompt;

    if (
      agentPrompt &&
      typeof agentPrompt === "object" &&
      !Array.isArray(agentPrompt) &&
      typeof (agentPrompt as Record<string, unknown>).assignmentId === "string"
    ) {
      const id = ((agentPrompt as Record<string, unknown>).assignmentId as string).trim();

      if (id.length > 0) return id;
    }
  }

  return null;
}

/**
 * Bind an explicit Resume / End / New Attempt action strictly to the Run's
 * CURRENT parked checkpoint generation so a delayed action for Question A can
 * never terminate or resume a later parked turn on Question B (F12).
 */
export async function assertAssignedQuestionOwnsCurrentParkedTurn(
  tx: Db,
  run: Run | undefined,
  hitl: HitlRequest | undefined,
  projectId: string,
  runId: string,
): Promise<void> {
  assertAssignedQuestionMatchesParkedRun(run, hitl, projectId, runId);

  // Confirm this question is the Run's latest non-superseded HITL request
  // (whether a newer Question B is still open or already answered).
  const [latestHitl] = await tx
    .select({ id: hitlRequests.id })
    .from(hitlRequests)
    .where(
      and(eq(hitlRequests.runId, run.id), isNull(hitlRequests.supersededAt)),
    )
    .orderBy(desc(hitlRequests.createdAt), desc(hitlRequests.id))
    .limit(1);

  if (!latestHitl || latestHitl.id !== hitl!.id) {
    log.warn(
      {
        runId: run.id,
        hitlRequestId: hitl!.id,
        latestHitlRequestId: latestHitl?.id ?? null,
      },
      "assigned question action refused: question is not the run's latest checkpoint",
    );
    throw new MaisterError(
      "CONFLICT",
      "A newer question is active on this Run; reload before acting",
      { details: { reason: "stale_checkpoint_question" } },
    );
  }

  // Verify the question's checkpoint envelope matches the Run's latest
  // execution assignment (and that assignment is currently released/checkpointed).
  const questionAssignmentId = extractCheckpointAssignmentId(hitl!.schema);

  if (!questionAssignmentId) {
    throw new MaisterError("CONFLICT", "Assigned question has no checkpoint owner", {
      details: { reason: "stale_checkpoint_question" },
    });
  }
  const [latestAssignment] = await tx
    .select({
      id: executionAssignments.id,
      state: executionAssignments.state,
      releasedReason: executionAssignments.releasedReason,
    })
    .from(executionAssignments)
    .where(and(
      eq(executionAssignments.runId, run.id),
      // A refused pre-create claim issued no host command. Its epoch
      // never replaced the checkpoint which still owns this question.
      sql`NOT (${executionAssignments.state} = 'released'
        AND ${executionAssignments.placementReason} = 'resume'
        AND ${executionAssignments.releasedReason} IS NOT DISTINCT FROM 'resume_blocked')`,
    ))
    .orderBy(desc(executionAssignments.epoch), desc(executionAssignments.id))
    .limit(1);

  if (
    !latestAssignment ||
    latestAssignment.id !== questionAssignmentId ||
    latestAssignment.state !== "released" ||
    latestAssignment.releasedReason !== "checkpointed"
  ) {
    log.warn(
      {
        runId: run.id,
        hitlRequestId: hitl!.id,
        questionAssignmentId,
        latestAssignmentId: latestAssignment?.id ?? null,
        latestAssignmentState: latestAssignment?.state ?? null,
      },
      "assigned question action refused: question does not own latest parked assignment",
    );
    throw new MaisterError(
      "CONFLICT",
      "This question belongs to an earlier turn and no longer owns the parked checkpoint",
      { details: { reason: "stale_checkpoint_question" } },
    );
  }
}

/**
 * Explicit audited Resume action on a paused `record_only` or unconfirmed/failed
 * `new_attempt` checkpoint (ADR-256 / DAC-04 / EDGE-DAC-02).
 *
 * Acquires the canonical scheduler + task reservation lock, verifies current
 * continuation authority (`answerHitl` + `recoverRun`), ensures no successor
 * transfer has committed, queues the parked source Run without mutating
 * immutable `chosen_disposition`, and records durable task activity.
 */
export async function resumePausedAssignedQuestion(
  db: Db,
  input: Readonly<{
    projectId: string;
    runId: string;
    hitlRequestId: string;
    actorUserId: string;
    recordSuccessAudit?: (tx: Db, statusCode: number) => Promise<void>;
  }>,
): Promise<Readonly<{ runId: string; state: "resume-queued" }>> {
  const result = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);

    const [preRun] = await tx
      .select({ taskId: runs.taskId, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, input.runId));

    if (!preRun?.taskId || preRun.projectId !== input.projectId) {
      throw new MaisterError("PRECONDITION", "Assigned question Run not found");
    }

    const authorized = await lockProjectWriteGrant(
      tx,
      input.projectId,
      input.actorUserId,
      ["answerHitl", "recoverRun"],
    );

    if (!authorized) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current continuation authority is required to resume a paused checkpoint",
        { details: { reason: "continuation_authority_required" } },
      );
    }

    await lockTaskLaunchReservation(tx, preRun.taskId);

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");
    const [hitl] = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, input.hitlRequestId))
      .for("update");

    await assertAssignedQuestionOwnsCurrentParkedTurn(
      tx,
      run,
      hitl,
      input.projectId,
      input.runId,
    );

    // Check that no successor intent has already claimed this task.
    const [otherActiveIntent] = await tx
      .select({ id: taskLaunchIntents.id })
      .from(taskLaunchIntents)
      .where(
        and(
          eq(taskLaunchIntents.taskId, run.taskId!),
          eq(taskLaunchIntents.reservationLane, "ordinary"),
          sql`${taskLaunchIntents.state} IN ('queued','preparing','run_bound')`,
          run.taskLaunchIntentId
            ? sql`${taskLaunchIntents.id} <> ${run.taskLaunchIntentId}`
            : sql`true`,
        ),
      )
      .limit(1);

    if (otherActiveIntent) {
      throw new MaisterError(
        "CONFLICT",
        "A successor launch has already claimed this task reservation",
        { details: { reason: "transfer_already_committed" } },
      );
    }

    await tx
      .update(hitlRequests)
      .set({
        // A new-attempt answer may still transfer if this explicit resume
        // is refused before dispatch. Bind its immutable successor on ACK.
        ...(hitl.chosenDisposition === "new_attempt" ? {} : { successorRunId: run.id }),
        continuationOutcome: "queued",
        continuationReason: "explicit_resume",
      })
      .where(eq(hitlRequests.id, hitl.id));

    await tx
      .update(runs)
      .set({
        resumeRequestedAt: sql`coalesce(${runs.resumeRequestedAt}, clock_timestamp())`,
      })
      .where(and(eq(runs.id, run.id), eq(runs.status, "NeedsInputIdle")));

    await recordTaskActivity(tx, {
      taskId: run.taskId!,
      projectId: input.projectId,
      actor: actorForUserId(input.actorUserId),
      eventKind: "clarification_answered",
      payload: {
        action: "explicit_resume",
        hitlRequestId: hitl.id,
        runId: run.id,
        chosenDisposition: hitl.chosenDisposition,
      },
    });

    await input.recordSuccessAudit?.(tx, 202);

    return { runId: run.id, state: "resume-queued" as const };
  });

  log.info(
    {
      runId: input.runId,
      hitlRequestId: input.hitlRequestId,
      actorUserId: input.actorUserId,
    },
    "assigned-question-explicit-resume-queued",
  );
  runEventWakeBus.wake(input.runId);

  return result;
}

/**
 * Explicit audited End action on a paused `record_only` or unconfirmed/failed
 * `new_attempt` checkpoint (ADR-256 / DAC-04 / EDGE-DAC-02).
 *
 * Acquires the canonical scheduler + task reservation lock, verifies current
 * stop authority (`cancelRun`), ensures no successor transfer has committed,
 * transitions the parked Run to `Abandoned`, settles its `run_bound` intent,
 * preserves the saved answer and prior evidence immutably, and records durable
 * task activity.
 */
export async function endPausedAssignedQuestion(
  db: Db,
  input: Readonly<{
    projectId: string;
    runId: string;
    hitlRequestId: string;
    actorUserId: string;
    recordSuccessAudit?: (tx: Db, statusCode: number) => Promise<void>;
  }>,
): Promise<Readonly<{ runId: string; runStatus: "Abandoned" }>> {
  const result = await db.transaction(async (tx) => {
    await takeSchedulerLock(tx);

    const [preRun] = await tx
      .select({ taskId: runs.taskId, projectId: runs.projectId })
      .from(runs)
      .where(eq(runs.id, input.runId));

    if (!preRun?.taskId || preRun.projectId !== input.projectId) {
      throw new MaisterError("PRECONDITION", "Assigned question Run not found");
    }

    const authorized = await lockProjectWriteGrant(
      tx,
      input.projectId,
      input.actorUserId,
      ["recoverRun"],
    );

    if (!authorized) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current stop authority is required to end a paused checkpoint",
        { details: { reason: "stop_authority_required" } },
      );
    }

    await lockTaskLaunchReservation(tx, preRun.taskId);

    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, input.runId))
      .for("update");
    const [hitl] = await tx
      .select()
      .from(hitlRequests)
      .where(eq(hitlRequests.id, input.hitlRequestId))
      .for("update");

    await assertAssignedQuestionOwnsCurrentParkedTurn(
      tx,
      run,
      hitl,
      input.projectId,
      input.runId,
    );

    const [otherActiveIntent] = await tx
      .select({ id: taskLaunchIntents.id })
      .from(taskLaunchIntents)
      .where(
        and(
          eq(taskLaunchIntents.taskId, run.taskId!),
          eq(taskLaunchIntents.reservationLane, "ordinary"),
          sql`${taskLaunchIntents.state} IN ('queued','preparing','run_bound')`,
          run.taskLaunchIntentId
            ? sql`${taskLaunchIntents.id} <> ${run.taskLaunchIntentId}`
            : sql`true`,
        ),
      )
      .limit(1);

    if (otherActiveIntent) {
      throw new MaisterError(
        "CONFLICT",
        "A successor launch has already claimed this task reservation",
        { details: { reason: "transfer_already_committed" } },
      );
    }

    const abandoned = await abandonRunInTransaction(
      tx,
      run.id,
      { code: null, reason: "assigned_question_ended", source: "operator" },
      { assignmentReleaseReason: "abandoned" },
    );

    if (!abandoned) {
      throw new MaisterError(
        "CONFLICT",
        "Parked checkpoint could not be ended because its Run state changed",
      );
    }

    if (run.taskLaunchIntentId) {
      const [origin] = await tx
        .select()
        .from(taskLaunchIntents)
        .where(eq(taskLaunchIntents.id, run.taskLaunchIntentId))
        .for("update");

      if (
        origin &&
        ["run_bound", "held", "queued", "preparing"].includes(origin.state)
      ) {
        const [settled] = await tx
          .update(taskLaunchIntents)
          .set({
            state: "settled",
            stateVersion: origin.stateVersion + 1,
            terminalOutcome: "Abandoned",
            leaseToken: null,
            leaseExpiresAt: null,
            updatedAt: sql`clock_timestamp()`,
          })
          .where(
            and(
              eq(taskLaunchIntents.id, origin.id),
              eq(taskLaunchIntents.stateVersion, origin.stateVersion),
            ),
          )
          .returning();

        if (settled) {
          await emitTaskLaunchChanged(tx, settled, {
            type: "user",
            id: input.actorUserId,
          });
        }
      }
    }

    await tx
      .update(hitlRequests)
      .set({
        continuationOutcome: "skipped",
        continuationReason: "explicit_end",
      })
      .where(
        and(
          eq(hitlRequests.id, hitl.id),
          sql`${hitlRequests.continuationOutcome} IS DISTINCT FROM 'continued'`,
        ),
      );

    await recordTaskActivity(tx, {
      taskId: run.taskId!,
      projectId: input.projectId,
      actor: actorForUserId(input.actorUserId),
      eventKind: "clarification_answered",
      payload: {
        action: "explicit_end",
        hitlRequestId: hitl.id,
        runId: run.id,
        chosenDisposition: hitl.chosenDisposition,
      },
    });

    await input.recordSuccessAudit?.(tx, 200);

    return { runId: run.id, runStatus: "Abandoned" as const };
  });

  log.info(
    {
      runId: input.runId,
      hitlRequestId: input.hitlRequestId,
      actorUserId: input.actorUserId,
    },
    "assigned-question-explicit-end-committed",
  );

  return result;
}

/**
 * Verify that a parked primary Run's writable worktree has a reachable exact
 * committed seed with ZERO unpreserved uncommitted/untracked changes before
 * executing a `new_attempt` handoff (ADR-256 Turn and transfer rule #2).
 */
async function verifyCleanCommittedSeedForNewAttempt(
  db: Db,
  run: Run,
): Promise<CommittedAttemptSeed | null> {
  if ((run.agentWorkspace ?? "none") !== "worktree") {
    return null;
  }

  const [ws] = await db
    .select()
    .from(workspaces)
    .where(and(eq(workspaces.runId, run.id), isNull(workspaces.removedAt)))
    .limit(1);

  if (ws?.ownershipKind === "host_owned") {
    const seed = hostOwnedAttemptSeed(
      ws,
      await readAddressedWorkspaceStatus(db, ws),
    );

    if (ws.executionHostId && run.projectId) {
      const [host, projectRow] = await Promise.all([
        getHostById(db, ws.executionHostId),
        db
          .select({ mainBranch: projects.mainBranch })
          .from(projects)
          .where(eq(projects.id, run.projectId))
          .limit(1)
          .then((rows) => rows[0] ?? null),
      ]);

      if (!host) {
        throw new MaisterError(
          "PRECONDITION",
          "The owning execution host is unavailable to verify the committed seed",
          { details: { reason: "seed_preservation_unavailable" } },
        );
      }

      const transport = transportForExecutionHost(host);
      const candidateRefs = [
        ...(ws.publishedBranch ? [`refs/heads/${ws.publishedBranch}`] : []),
        ...(ws.archivedBranch ? [ws.archivedBranch] : []),
        ws.baseBranch ?? projectRow?.mainBranch ?? "main",
      ];
      let remoteVerifiedRef: string | null = null;

      for (const ref of [...new Set(candidateRefs)]) {
        try {
          const obs = await resolveAddressedWorkspaceRevision(
            run.projectId,
            ref,
            seed.headSha,
            transport,
          );

          if (obs.pinnedCommit?.toLowerCase() === seed.headSha.toLowerCase()) {
            remoteVerifiedRef = ref;
            break;
          }
        } catch {
          // Try next remote ref.
        }
      }

      if (!remoteVerifiedRef) {
        throw new MaisterError(
          "PRECONDITION",
          "Committed changes on the host-owned checkout must be published or preserved before starting a new attempt",
          { details: { reason: "seed_preservation_unavailable" } },
        );
      }

      return {
        headSha: seed.headSha,
        preservedSnapshotRef:
          ws.publishedBranch &&
          remoteVerifiedRef === `refs/heads/${ws.publishedBranch}`
            ? remoteVerifiedRef
            : ws.archivedBranch && remoteVerifiedRef === ws.archivedBranch
              ? remoteVerifiedRef
              : seed.preservedSnapshotRef,
      };
    }

    return seed;
  }

  if (!ws || ws.removedAt || !ws.parentRepoPath || !ws.worktreePath) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree is unavailable; preserve or end the attempt before starting a new one",
      { details: { reason: "seed_unavailable" } },
    );
  }

  const dirty = (await statusPorcelain({ worktreePath: ws.worktreePath })).trim();

  if (dirty.length > 0) {
    throw new MaisterError(
      "PRECONDITION",
      "Unpreserved local changes exist in the parked worktree; preserve changes, resume the session, or end the attempt explicitly",
      { details: { reason: "unpreserved_workspace_changes" } },
    );
  }

  const headSha = await resolveBaseCommit({
    projectRepoPath: ws.worktreePath,
    baseRef: "HEAD",
  });

  if (!ws.branch) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree branch is missing; cannot verify committed seed custody",
      { details: { reason: "worktree_seed_unavailable" } },
    );
  }

  // S10: Verify checkout branch-tip custody (not just ancestry) matches ws.branch.
  const checkedOutBranch = await currentBranchName(ws.worktreePath);

  if (checkedOutBranch !== ws.branch) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree is not checked out on its recorded branch",
      { details: { reason: "worktree_seed_unavailable" } },
    );
  }

  const branchTip = await resolveBaseCommit({
    projectRepoPath: ws.parentRepoPath,
    baseRef: `refs/heads/${ws.branch}`,
  });

  if (branchTip.toLowerCase() !== headSha.toLowerCase()) {
    throw new MaisterError(
      "PRECONDITION",
      "The parked worktree branch tip diverged from HEAD",
      { details: { reason: "worktree_seed_unavailable" } },
    );
  }

  await assertBaseCommitReachable({
    projectRepoPath: ws.parentRepoPath,
    baseRef: ws.branch,
    baseCommit: headSha,
  });

  return {
    headSha: headSha.toLowerCase(),
    preservedSnapshotRef: `refs/heads/${ws.branch}`,
  };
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
    !run?.taskId || run.projectId !== input.projectId ||
    !hitl || hitl.runId !== run.id || hitl.taskId !== run.taskId ||
    hitl.chosenDisposition !== "new_attempt" || !hitl.acceptedId
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Successor handoff requires an answered question with chosenDisposition=new_attempt",
      { details: { reason: "new_attempt_disposition_required" } },
    );
  }

  // The interactive request contains only the question identity and key.
  // Replay its original frozen request before deriving any live launch settings.
  const replayed = await db.transaction(async (tx) => {
    await assertTaskLaunchUserAuthority(
      tx,
      input.projectId,
      input.principal.userId,
      ["answerHitl", "launchRun"],
    );
    const authority = interactiveTaskLaunchAuthority(input.principal);
    const [prior] = await tx.select().from(taskLaunchIntents).where(and(
      eq(taskLaunchIntents.principalKind, authority.principalKind),
      eq(taskLaunchIntents.principalId, authority.principalId),
      eq(taskLaunchIntents.projectId, input.projectId),
      eq(taskLaunchIntents.operation, authority.operation),
      eq(taskLaunchIntents.requestKey, input.requestKey),
    ));
    if (!prior) return null;
    const witness = prior.executionWitness?.predecessorHandoff;
    if (
      prior.taskId !== run.taskId || prior.sourceRunId !== run.id ||
      witness?.kind !== "question_new_attempt" ||
      witness.predecessorRunId !== run.id || witness.hitlRequestId !== hitl.id ||
      witness.acceptedAnswerId !== hitl.acceptedId
    ) {
      throw new MaisterError("CONFLICT", "Request key was already used for another launch", {
        details: { reason: "launch_request_key_conflict" },
      });
    }
    return replayTaskLaunch(tx, authority, input.projectId, input.requestKey, prior.payloadDigest);
  });

  if (replayed) {
    return {
      kind: "replayed", receipt: replayed, predecessorRunId: run.id,
      predecessorStatus: run.status, predecessorSettledIntentId: null,
    };
  }
  await assertAssignedQuestionOwnsCurrentParkedTurn(db, run, hitl, input.projectId, input.runId);
  const [task] = await db.select({
    id: tasks.id, revision: tasks.revision, targetRevision: tasks.targetRevision,
  }).from(tasks).where(and(eq(tasks.id, run.taskId), eq(tasks.projectId, input.projectId)));
  if (!task) throw new MaisterError("PRECONDITION", "Task not found for new attempt");
  const verifiedSeed = await verifyCleanCommittedSeedForNewAttempt(db, run);
  const expectedSettingsToken = await taskLaunchHandoffSettingsToken(db, task.id, {
    relaunchOfRunId: run.id,
    ...(verifiedSeed ? { baseCommit: verifiedSeed.headSha } : {}),
  });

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
      acceptedAnswerId: hitl.acceptedId,
      verifiedSeedSha: verifiedSeed?.headSha ?? null,
      preservedSnapshotRef: verifiedSeed?.preservedSnapshotRef ?? null,
    },
  );

  const transfer = await transferPredecessorTaskLaunchReservation(db, {
    prepared,
    predecessorRunId: run.id,
    allowedPredecessorStatuses: ["NeedsInputIdle"],
    handoffCause: "question_new_attempt",
    abandonReason: "superseded by confirmed new-attempt human clarification",
    hooks: {
      beforeSettlement: async (tx) => {
        const [lockedRun] = await tx
          .select()
          .from(runs)
          .where(eq(runs.id, run.id))
          .for("update");
        const [lockedHitl] = await tx
          .select()
          .from(hitlRequests)
          .where(eq(hitlRequests.id, hitl.id))
          .for("update");

        await assertAssignedQuestionOwnsCurrentParkedTurn(
          tx,
          lockedRun,
          lockedHitl,
          input.projectId,
          run.id,
        );

        if (
          !lockedHitl ||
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
}
