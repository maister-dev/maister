import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ScratchDialogStatus } from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";

import { and, eq, inArray, isNull, or, sql } from "drizzle-orm";

import {
  asExecutionDb,
  log,
  SCRATCH_ACTIVE_STATUSES,
  type ScratchDb,
} from "./service-types";

import {
  executionAssignments,
  executionCommands,
  runMessages,
  runs,
  scratchRuns,
} from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { causeReason } from "@/lib/domain-events/taxonomy";
import { isMaisterError } from "@/lib/errors";
import { isHostPressureFailure } from "@/lib/execution-host/host-pressure";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { currentBudgetTermination } from "@/lib/runs/budget-termination";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import {
  cleanupAbandonedProvisionalObjects,
  settleScratchTerminalInTx,
  type AbandonedProvisionalObjectBatch,
} from "@/lib/scratch-runs/pending-settlement";
import {
  isYieldedScratchTurn,
  ScratchPromptQuarantined,
} from "@/lib/scratch-runs/prompt-owner";
import { lockScratchRunRows } from "@/lib/scratch-runs/turn-completion";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";

async function releaseAssistantSessionOnTurnFailure(
  sessionId: string,
  runId: string,
  db: ExecutionDb,
): Promise<void> {
  const client = await createExecutionHosts({ db }).forRun(runId, {
    teardown: true,
  });

  try {
    const { outcome } = await client.deleteSession(sessionId);

    if (outcome === "gone") {
      log.info(
        { runId, sessionId },
        "scratch stop treated missing supervisor session as already stopped",
      );
    }
  } catch (err) {
    if (isFencedError(err)) {
      log.warn({ runId, sessionId }, "driver-yielded");
    }
    throw err;
  }
}

export async function markScratchCrashed(args: {
  db?: ScratchDb;
  runId: string;
  err: unknown;
  expectedAssignmentId?: string;
  budgetTerminationId?: string;
  executionHosts?: ExecutionHosts;
  // Cost-budget governance: a budget-kill is a DELIBERATE terminal, not a crash,
  // so it must be NON-recoverable (Recover gates on runs.status='Crashed'). With
  // `terminal:"failed"` the run goes terminal `Failed` (+ emits `run.failed`),
  // matching the flow/agent budget-terminate; the scratch dialog FSM has no
  // `Failed` state, so `dialog_status` stays `Crashed` (the scratch-UI terminal).
  terminal?: "crashed" | "failed";
  // Pre-create lease fencing for host-owned Scratch Runs: checked atomically
  // inside this transaction AFTER locking `runs ... FOR UPDATE` (canonical
  // `runs -> scratch_runs` lock order) so a stale lease holder or racing
  // deadline sweep can never kill a live/reclaimed Run or split its blocked
  // transition across transactions.
  preCreateFence?:
    | {
        mode: "claimed_for_create" | "pending_inputs" | "ready_for_create";
        leaseToken?: string | null;
      }
    | {
        mode: "create_failed";
        leaseToken?: string | null;
      };
}): Promise<{ applied: boolean }> {
  const db = asExecutionDb(args.db);
  const errorCode = isMaisterError(args.err) ? args.err.code : "CRASH";
  const runStatus = args.terminal === "failed" ? "Failed" : "Crashed";
  const eventKind = args.terminal === "failed" ? "run.failed" : "run.crashed";
  const errorMessage =
    args.terminal === "failed"
      ? "Scratch run failed"
      : "Scratch run terminated unexpectedly";
  const rawErrReason =
    isMaisterError(args.err) && typeof args.err.details?.reason === "string"
      ? args.err.details.reason
      : null;
  const safePreCreateReason =
    rawErrReason && /^[a-z0-9_]{1,128}$/i.test(rawErrReason)
      ? rawErrReason
      : null;
  const endedAt = new Date();
  const scratchUpdate = {
    dialogStatus: "Crashed" as const,
    errorCode,
    errorMessage,
    updatedAt: endedAt,
    ...(args.preCreateFence
      ? {
          preCreateStage: "blocked" as const,
          preCreateLeaseToken: null,
          preCreateLeaseExpiresAt: null,
          ...(safePreCreateReason
            ? {
                errorMetadata: {
                  reason: safePreCreateReason,
                  stage: args.preCreateFence.mode,
                },
              }
            : {}),
        }
      : {
          preCreateStage: sql<
            typeof scratchRuns.$inferSelect.preCreateStage
          >`CASE WHEN ${scratchRuns.preCreateStage} IN ('pending_workspace','pending_inputs','ready_for_create','claimed_for_create') THEN 'blocked' ELSE ${scratchRuns.preCreateStage} END`,
          preCreateLeaseToken: null,
          preCreateLeaseExpiresAt: null,
        }),
  };

  let abandonedBatches: AbandonedProvisionalObjectBatch[] = [];

  const result = await db.transaction(async (tx) => {
    const [run] = await tx
      .select()
      .from(runs)
      .where(eq(runs.id, args.runId))
      .for("update");

    if (run?.executionAssignmentId) {
      const [assignment] = await tx
        .select({
          state: executionAssignments.state,
          addressedStopRequestedAt:
            executionAssignments.addressedStopRequestedAt,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, run.executionAssignmentId))
        .for("share");

      if (
        assignment?.state === "active" &&
        assignment.addressedStopRequestedAt !== null
      ) {
        log.warn(
          { runId: args.runId, errorCode },
          "markScratchCrashed: active addressed stop pending — skipped",
        );

        return { applied: false };
      }
    }
    const budgetTermination = run
      ? await currentBudgetTermination(tx, run)
      : null;

    if (budgetTermination && budgetTermination.id !== args.budgetTerminationId)
      return { applied: false };
    if (
      args.budgetTerminationId &&
      budgetTermination?.id !== args.budgetTerminationId
    )
      return { applied: false };
    if (args.preCreateFence) {
      const [scratch] = await tx
        .select({
          preCreateStage: scratchRuns.preCreateStage,
          preCreateLeaseToken: scratchRuns.preCreateLeaseToken,
          dialogStatus: scratchRuns.dialogStatus,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, args.runId))
        .for("update");

      if (!scratch) return { applied: false };
      const leaseMatches =
        args.preCreateFence.leaseToken === undefined ||
        scratch.preCreateLeaseToken === args.preCreateFence.leaseToken;
      const fenceMatches =
        args.preCreateFence.mode !== "create_failed"
          ? scratch.preCreateStage === args.preCreateFence.mode && leaseMatches
          : (scratch.preCreateStage === "claimed_for_create" && leaseMatches) ||
            (scratch.preCreateStage === "create_issued" &&
              scratch.dialogStatus === "Starting");

      if (!fenceMatches) {
        log.warn(
          {
            runId: args.runId,
            fenceMode: args.preCreateFence.mode,
            actualStage: scratch.preCreateStage,
            actualDialogStatus: scratch.dialogStatus,
          },
          "markScratchCrashed: pre-create lease fence mismatch — skipped",
        );

        return { applied: false };
      }

      // B3: Never terminate a Run from pre-create lease/deadline recovery once a
      // session.create command has already been durably admitted for this assignment.
      if (args.preCreateFence.mode !== "create_failed") {
        const assignmentId =
          args.expectedAssignmentId ?? run?.executionAssignmentId ?? null;
        const [existingCreate] = await tx
          .select({ id: executionCommands.id })
          .from(executionCommands)
          .where(
            and(
              eq(executionCommands.runId, args.runId),
              assignmentId
                ? eq(executionCommands.executionAssignmentId, assignmentId)
                : undefined,
              eq(executionCommands.kind, "session.create"),
            ),
          )
          .limit(1);

        if (existingCreate) {
          log.warn(
            {
              runId: args.runId,
              commandId: existingCreate.id,
            },
            "markScratchCrashed: session.create already admitted — refusing pre-create termination",
          );

          return { applied: false };
        }
      }
    }
    // CAS-before-write: only flip a still-live scratch run to Crashed. The
    // allow-list (never `!terminal`) lets the reconcile sweep crash a Running
    // scratch run, while a duplicate call on an already-terminal row is a
    // safe no-op that leaves the run record untouched. Only the CAS winner
    // stamps the scratch metadata.
    const rows = await tx
      .update(runs)
      .set({
        status: runStatus,
        endedAt,
        currentStepId: null,
        resumeStartedAt: null,
      })
      .where(
        and(
          eq(runs.id, args.runId),
          args.expectedAssignmentId
            ? eq(runs.executionAssignmentId, args.expectedAssignmentId)
            : undefined,
          inArray(runs.status, [...SCRATCH_ACTIVE_STATUSES]),
        ),
      )
      .returning({ id: runs.id, projectId: runs.projectId });

    if (rows.length === 0) {
      log.warn(
        { runId: args.runId, errorCode },
        "markScratchCrashed: status-guard mismatch — already terminal or gone",
      );

      return { applied: false };
    }

    await tx
      .update(scratchRuns)
      .set(scratchUpdate)
      .where(eq(scratchRuns.runId, args.runId));
    abandonedBatches = await settleScratchTerminalInTx(tx, {
      runId: args.runId,
      releaseReason: args.terminal === "failed" ? "failed" : "crashed",
      captureReason: errorCode,
      now: endedAt,
    });

    // ADR-097: a project-less local-package assistant run has no project to
    // attribute domain/webhook events to (both require a non-null projectId,
    // and the consumers are project-scoped). Skip the emits for it; the run's
    // own scratch_runs/runs terminal rows are the record.
    if (rows[0].projectId) {
      const projectId = rows[0].projectId;

      await emitWebhookEvent({
        db: tx,
        type: eventKind,
        projectId,
        runId: args.runId,
        data: { errorCode },
      });

      await emitDomainEvent({
        db: tx,
        kind: eventKind,
        projectId,
        runId: args.runId,
        actor: { type: "system", id: null },
        // scratch runs are never delegated children
        parentRunId: null,
        payload: {
          runId: args.runId,
          taskId: null,
          flowId: null,
          runKind: "scratch",
          reason: errorCode ?? null,
        },
        cause: {
          code: errorCode,
          ...(isMaisterError(args.err) &&
          typeof args.err.details?.reason === "string"
            ? { reason: causeReason(args.err.details.reason) }
            : {}),
          source: "scratch",
        },
      });
    }

    return { applied: true };
  });

  if (result.applied && abandonedBatches.length > 0) {
    await cleanupAbandonedProvisionalObjects(db, abandonedBatches, {
      executionHosts: args.executionHosts,
    });
  }

  return result;
}

/** A prompt-admission fence timeout is a yield: the message stays persisted
 * and the dialog retryable. Logged once per yield at every scratch caller. */
export function noteScratchAdmissionYield(runId: string, err: unknown): void {
  if (err instanceof PromptIncarnationPending)
    log.warn(
      { runId, hostSessionId: err.details?.hostSessionId },
      "scratch-prompt-admission-yielded",
    );
}

export async function markScratchPromptRetryable(args: {
  db?: ScratchDb;
  runId: string;
  err: unknown;
  // The failed turn's `run_messages` row. It goes back to the queue at its own
  // `sequence` (ADR-182 A4) when the failure is the admission yield, so the
  // continuation worker's scratch arm sends it again oldest-first instead of
  // the operator having to resend it.
  messageId?: string | null;
  // The failure came before any prompt command existed (the queued dispatch
  // could not bind its host), so the row goes back like an admission yield.
  nothingIssued?: boolean;
}): Promise<{ requeued: boolean }> {
  const db = asExecutionDb(args.db);
  const errorCode = isMaisterError(args.err)
    ? args.err.code
    : "EXECUTOR_UNAVAILABLE";
  const errorMessage =
    args.err instanceof Error ? args.err.message : String(args.err);
  const hostPressured = isHostPressureFailure(args.err);
  const now = new Date();

  const outcome = await db.transaction(async (tx) => {
    await lockScratchRunRows(tx, args.runId);

    const rows = await tx
      .select({
        dialogStatus: scratchRuns.dialogStatus,
        projectId: scratchRuns.projectId,
      })
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, args.runId));
    const current = rows[0]?.dialogStatus as ScratchDialogStatus | undefined;

    // Fence: only an IN-FLIGHT prompt (dialogStatus Starting/Running) is
    // retryable. `session_ready` is emitted BEFORE the prompt is posted, so a
    // concurrent discard/stop/recover or a live supervisor event may already
    // have moved the run to a terminal / NeedsInput / WaitingForUser state while
    // the prompt was in flight — a late EXECUTOR_UNAVAILABLE must NOT resurrect
    // or clobber that newer state. The run lock serializes those writers;
    // the guard is re-read under it (sibling pattern:
    // applyScratchPromptCompletion / markScratchCrashed).
    // ADR-183: the host's park exits the session, and that event may idle the
    // dialog to WaitingForUser before this failure arrives. That is the same
    // retryable state, so the cause is still recorded — no status is touched.
    if (current === "WaitingForUser" && hostPressured) {
      await tx
        .update(scratchRuns)
        .set({
          errorCode,
          errorMessage,
          errorMetadata: { cause: "host_pressure" },
          updatedAt: now,
        })
        .where(eq(scratchRuns.runId, args.runId));

      return { requeued: false };
    }
    if (current !== "Starting" && current !== "Running") {
      log.warn(
        { runId: args.runId, dialogStatus: current ?? "(missing)", errorCode },
        "scratch prompt failed but dialog already moved; retryable marking skipped",
      );

      return null;
    }

    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: "WaitingForUser",
        errorCode,
        errorMessage,
        // ADR-183 D-M3s: the host's outbox pressure ended this turn — the
        // dialog says so instead of showing a bare failure. ADR-184 amendment
        // 2026-09-28: so does a quarantine no feed will ever settle.
        errorMetadata: hostPressured
          ? { cause: "host_pressure" }
          : args.err instanceof ScratchPromptQuarantined
            ? {
                reason: "prompt_terminal_conflict",
                causeCode: args.err.causeCode,
              }
            : null,
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, args.runId));
    await tx
      .update(runs)
      .set({ status: "Running", currentStepId: scratchStepId() })
      .where(eq(runs.id, args.runId));

    // Only a turn that issued nothing returns its row — the admission yield,
    // or a queued dispatch that could not bind its host — so a re-drive mints
    // a fresh prompt command. After an issued command's unknown
    // or exhausted outcome, a re-send under the same logical key would only
    // re-attach to that command, which its own recovery settles. And only a
    // project dialog re-drives its queue: a local-package assistant turn is a
    // `package_*` owner bound to the operator's edit-lock generation, which no
    // background dispatcher holds (ADR-097, ADR-182 D-D5).
    if (
      !args.messageId ||
      !(args.err instanceof PromptIncarnationPending || args.nothingIssued) ||
      !rows[0]?.projectId
    )
      return { requeued: false };
    const moved = await tx
      .update(runMessages)
      .set({ delivery: "queued" })
      .where(
        and(
          eq(runMessages.id, args.messageId),
          eq(runMessages.runId, args.runId),
          eq(runMessages.role, "user"),
          or(
            eq(runMessages.delivery, "prompted"),
            isNull(runMessages.delivery),
          ),
        ),
      )
      .returning({ id: runMessages.id, sequence: runMessages.sequence });

    return { requeued: moved.length > 0, sequence: moved[0]?.sequence };
  });

  if (outcome) {
    log.warn(
      {
        runId: args.runId,
        errorCode,
        errorMessage,
        messageId: args.messageId ?? null,
        requeued: outcome.requeued,
        hostPressured,
      },
      "scratch prompt failed after message persistence; dialog left retryable",
    );
    if (outcome.requeued)
      log.info(
        {
          runId: args.runId,
          messageId: args.messageId,
          sequence: outcome.sequence,
          errorCode,
        },
        "scratch-message-returned-to-queue",
      );
  }

  return { requeued: outcome?.requeued ?? false };
}

/** The shared failure path of a scratch message turn (sent directly or
 * dispatched from the queue). `requeued` says the retryable failure returned
 * the message to the queue, where the continuation worker's scratch arm
 * re-drives it; otherwise the caller rethrows. */
export async function failScratchMessageTurn(args: {
  db: ScratchDb;
  runId: string;
  // The failed turn's row, when it may go back to the queue.
  messageId: string | null;
  hostSessionId: string;
  isLocalPackageAssistant: boolean;
  err: unknown;
  // No prompt command exists yet (see `markScratchPromptRetryable`).
  nothingIssued?: boolean;
}): Promise<{ requeued: boolean }> {
  const db = asExecutionDb(args.db);
  const { runId, err } = args;

  // ADR-166 E-EH-11: a fenced, superseded or owner-retained turn belongs to
  // another owner — no teardown, no terminal write from this driver.
  if (isYieldedScratchTurn(err)) {
    log.warn(
      { runId, reason: isMaisterError(err) ? err.details?.reason : undefined },
      "driver-yielded",
    );

    return { requeued: false };
  }
  const unavailable =
    isMaisterError(err) &&
    (err.code === "EXECUTOR_UNAVAILABLE" || isHostPressureFailure(err));

  // Nothing was issued (the host could not be bound, whatever the code), so
  // nothing can have reached the agent: the row goes back to the queue rather
  // than read as sent under a dialog that nobody will pick up.
  if (unavailable || args.nothingIssued) {
    if (unavailable) noteScratchAdmissionYield(runId, err);

    return markScratchPromptRetryable({
      db,
      runId,
      err,
      messageId: args.messageId,
      nothingIssued: args.nothingIssued,
    }).catch((markErr) => {
      log.error(
        {
          runId,
          markErr: markErr instanceof Error ? markErr.message : String(markErr),
        },
        "failed to mark scratch message prompt retryable",
      );

      return { requeued: false };
    });
  }

  // ADR-097: a local-package assistant turn failure explicitly releases any
  // open permission deferred by tearing down the supervisor session
  // (purgeSession cancels all pending deferreds), THEN marks crashed —
  // idempotent on an already-gone session. Project scratch runs keep their
  // prior behavior (supervisor purge on the natural session exit).
  if (args.isLocalPackageAssistant) {
    await releaseAssistantSessionOnTurnFailure(
      args.hostSessionId,
      runId,
      db,
    ).catch((delErr) =>
      log.error(
        {
          runId,
          delErr: delErr instanceof Error ? delErr.message : String(delErr),
        },
        "failed to release supervisor session on assistant turn failure",
      ),
    );
  }
  await markScratchCrashed({ db, runId, err }).catch((markErr) =>
    log.error(
      {
        runId,
        markErr: markErr instanceof Error ? markErr.message : String(markErr),
      },
      "failed to mark scratch message prompt failure",
    ),
  );

  return { requeued: false };
}
