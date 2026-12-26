import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { SQL } from "drizzle-orm";

import {
  and,
  asc,
  desc,
  eq,
  inArray,
  isNotNull,
  isNull,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  abandonActiveScratchCapturesInTx,
  cleanupAbandonedProvisionalObjects,
  type AbandonedProvisionalObjectBatch,
} from "./pending-settlement";

import {
  executionAssignments,
  executionCommands,
  runs,
  scratchRuns,
  scratchTurnInputCaptures,
  workspaceInputCaptures,
  workspaceInputPublicationLeases,
  workspaces,
} from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import {
  isMaisterError,
  MaisterError,
  type MaisterErrorCode,
} from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import { markScratchCrashed } from "@/lib/scratch-runs/crash-and-retry";
import { advancePendingScratchInputPublications } from "@/lib/scratch-runs/input-publication";
import { closeOpenScratchPermissions } from "@/lib/scratch-runs/open-permissions";
import {
  claimLocalScratchCreate,
  recoverOwnedScratchCreate,
  recoverExpiredScratchPreCreateClaims,
} from "@/lib/scratch-runs/owned-create-dispatch";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";

const log = pino({
  name: "scratch-pending-recovery",
  level: process.env.LOG_LEVEL ?? "info",
});

export const PENDING_SCRATCH_BATCH_LIMIT = 16;
export const PENDING_SCRATCH_BASE_BACKOFF_MS = 2_000;
export const PENDING_SCRATCH_MAX_BACKOFF_MS = 60_000;
export const PENDING_SCRATCH_MAX_ATTEMPTS = 24;

const DEFINITIVE_PRECONDITION_REASONS = new Set<string>([
  "workspace_preparation_refused",
  "workspace_input_changed",
  "workspace_input_unavailable",
  "workspace_protocol_unsupported",
  "host_ineligible",
  "unsafe_to_retry",
  "project_git_source_unavailable",
]);

export function computePreCreateBackoffMs(
  attempts: number,
  jitterRatio: number = Math.random(),
): number {
  const safeAttempts = Math.max(1, Math.floor(attempts));
  const raw = Math.min(
    PENDING_SCRATCH_MAX_BACKOFF_MS,
    PENDING_SCRATCH_BASE_BACKOFF_MS *
      Math.pow(2, Math.min(safeAttempts - 1, 6)),
  );
  const clampedJitter = Math.min(1, Math.max(0, jitterRatio));
  const factor = 0.8 + 0.4 * clampedJitter;

  return Math.max(
    500,
    Math.min(PENDING_SCRATCH_MAX_BACKOFF_MS, Math.round(raw * factor)),
  );
}

export function classifyPendingScratchFailure(
  error: unknown,
): "definitive_refusal" | "transient" {
  if (!isMaisterError(error)) return "transient";
  if (error.code === "UNAUTHORIZED" || error.code === "CONFIG") {
    return "definitive_refusal";
  }
  if (error.code === "PRECONDITION") {
    const reason =
      typeof error.details?.reason === "string" ? error.details.reason : null;

    if (reason === null || DEFINITIVE_PRECONDITION_REASONS.has(reason)) {
      return "definitive_refusal";
    }
  }

  return "transient";
}

const noPendingStop = sql`NOT EXISTS (
  SELECT 1 FROM ${executionAssignments} owner
  WHERE owner.id = ${runs.executionAssignmentId} AND owner.addressed_stop_requested_at IS NOT NULL
)`;

/**
 * Shared SQL predicate for actionable Pending Scratch preparation work
 * (queued workspace command, pending input capture publication, or a failed
 * workspace preparation command requiring terminal refusal settlement).
 */
export function pendingScratchActionableSql(
  nowExpr: SQL = sql`clock_timestamp()`,
  opts: Readonly<{ includeInputCaptures?: boolean }> = {},
): SQL {
  const includeInputCaptures = opts.includeInputCaptures ?? true;
  const inputCapturesClause = includeInputCaptures
    ? sql`OR EXISTS (
      SELECT 1 FROM ${scratchTurnInputCaptures} turn_cap
      WHERE turn_cap.run_id = ${runs.id}
        AND turn_cap.turn_scope_key = 'launch'
        AND ${scratchRuns.preCreateStage} = 'pending_inputs'
        AND (${scratchRuns.preCreateLeaseExpiresAt} IS NULL OR ${scratchRuns.preCreateLeaseExpiresAt} <= ${nowExpr})
        AND turn_cap.state IN ('staged', 'publishing')
        AND (turn_cap.lease_expires_at IS NULL OR turn_cap.lease_expires_at <= ${nowExpr})
        AND (turn_cap.next_attempt_at IS NULL OR turn_cap.next_attempt_at <= ${nowExpr})
    )`
    : sql``;

  return sql`(${noPendingStop} AND (
    EXISTS (
      SELECT 1 FROM ${executionCommands} cmd
      WHERE cmd.run_id = ${runs.id}
        AND cmd.execution_assignment_id = ${runs.executionAssignmentId}
        AND cmd.kind IN ('workspace.prepare','workspace.materialize','workspace.run')
        AND (
          cmd.state = 'queued'
          OR (
            cmd.state = 'delivering'
            AND (
              cmd.transport_state = 'reconciliation_required'
              OR (
                cmd.transport_state = 'not_sent'
                AND cmd.last_error->'details'->>'transport' = 'not_sent'
              )
              OR coalesce(cmd.delivering_since, cmd.updated_at) <= ((${nowExpr})::timestamptz - interval '60 seconds')
            )
          )
        )
        AND (cmd.next_attempt_at IS NULL OR cmd.next_attempt_at <= ${nowExpr})
    )
    OR EXISTS (
      SELECT 1 FROM ${workspaces} w
      JOIN ${workspaceInputCaptures} cap ON cap.workspace_id = w.id
      JOIN ${executionAssignments} ea ON ea.id = w.preparation_assignment_id
      LEFT JOIN ${workspaceInputPublicationLeases} lease ON lease.workspace_id = w.id
      WHERE w.run_id = ${runs.id}
        AND w.ownership_kind = 'host_owned'
        AND w.removed_at IS NULL
        AND w.workspace_materialization_generation IS NULL
        AND ea.id = ${runs.executionAssignmentId}
        AND ea.state = 'active'
        AND ea.addressed_stop_requested_at IS NULL
        AND ea.execution_workspace_id IS NOT NULL
        AND (lease.workspace_id IS NULL OR lease.expires_at <= ${nowExpr})
        AND NOT EXISTS (
          SELECT 1 FROM ${executionCommands} mat
          WHERE mat.execution_assignment_id = ea.id
            AND mat.kind = 'workspace.materialize'
        )
    )
    OR EXISTS (
      SELECT 1 FROM ${executionCommands} failed_cmd
      WHERE failed_cmd.run_id = ${runs.id}
        AND failed_cmd.execution_assignment_id = ${runs.executionAssignmentId}
        AND failed_cmd.kind IN ('workspace.prepare','workspace.materialize','workspace.run')
        AND failed_cmd.state = 'failed'
    )
    ${inputCapturesClause}
    OR ${refusedLaunchInputSql()})
  )`;
}

function refusedLaunchInputSql(): SQL {
  return sql`(
    ${scratchRuns.preCreateStage} = 'pending_inputs' AND NOT EXISTS (
      SELECT 1 FROM ${scratchTurnInputCaptures} c
      WHERE c.run_id = ${runs.id} AND c.turn_scope_key = 'launch'
        AND c.state IN ('staged','publishing','published')
    )
  )`;
}

export type SettlePendingScratchResult =
  | { settled: true }
  | {
      settled: false;
      reason:
        | "not_pending"
        | "stop_requested"
        | "stage_mismatch"
        | "create_already_admitted"
        | "uncertain_external_effect"
        | "quarantined_fenced";
    };

/**
 * Safely settle a Pending host-owned Scratch Run into terminal `Failed` +
 * `Crashed` + `pre_create_stage = 'blocked'`, releasing its assignment and
 * capacity slots ONLY when no `session.create` command was admitted and no
 * workspace command has an uncertain external effect.
 */
export async function settlePendingScratchPreCreateTerminal(args: {
  db: Db;
  runId: string;
  expectedStage?: "pending_workspace" | "pending_inputs" | "ready_for_create";
  errorCode: MaisterErrorCode;
  reason: string;
  err?: unknown;
  now?: Date;
  jitterRatio?: number;
  executionHosts?: ExecutionHosts;
}): Promise<SettlePendingScratchResult> {
  const nowExpr = args.now ? sql`${args.now}` : sql`clock_timestamp()`;
  let abandonedBatches: AbandonedProvisionalObjectBatch[] = [];

  const result = await args.db.transaction(async (tx) => {
    // Canonical `runs -> scratch_runs` lock order.
    const [run] = await tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, args.runId), eq(runs.runKind, "scratch")))
      .for("update");

    const expectedStatus = "Pending";
    if (!run || run.status !== expectedStatus) {
      return { settled: false as const, reason: "not_pending" as const };
    }

    const [scratch] = await tx
      .select()
      .from(scratchRuns)
      .where(eq(scratchRuns.runId, args.runId))
      .for("update");

    if (!scratch) {
      return { settled: false as const, reason: "not_pending" as const };
    }
    if (
      args.expectedStage !== undefined &&
      scratch.preCreateStage !== args.expectedStage
    ) {
      return { settled: false as const, reason: "stage_mismatch" as const };
    }

    if (run.executionAssignmentId) {
      const [assignment] = await tx
        .select({ stoppedAt: executionAssignments.addressedStopRequestedAt })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, run.executionAssignmentId))
        .for("update");

      if (assignment?.stoppedAt)
        return { settled: false as const, reason: "stop_requested" as const };
    }

    // Never terminate a Pending Run if a `session.create` command already exists.
    const [existingCreate] = await tx
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, args.runId),
          run.executionAssignmentId
            ? eq(
                executionCommands.executionAssignmentId,
                run.executionAssignmentId,
              )
            : undefined,
          eq(executionCommands.kind, "session.create"),
        ),
      )
      .limit(1);

    if (existingCreate) {
      return {
        settled: false as const,
        reason: "create_already_admitted" as const,
      };
    }

    // Never drop capacity/assignment while a workspace command has an uncertain
    // external effect (`attempts > 0` and still active/unknown). Defer open or
    // unconfirmed non-fenced commands with bounded backoff. Terminal `fenced`
    // commands are never mutated by recovery: if the host acknowledged the
    // fence, proceed to terminal settlement; otherwise quarantine the run to
    // `pre_create_stage = 'blocked'` without releasing capacity so expired
    // `Pending` runs do not loop forever.
    if (run.executionAssignmentId) {
      const uncertainRows = await tx
        .select({
          id: executionCommands.id,
          state: executionCommands.state,
          transportState: executionCommands.transportState,
        })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, args.runId),
            eq(
              executionCommands.executionAssignmentId,
              run.executionAssignmentId,
            ),
            inArray(executionCommands.kind, [
              "workspace.prepare",
              "workspace.materialize",
              "workspace.run",
              "runtime_object.reserve",
              "runtime_object.upload",
            ]),
            sql`${executionCommands.attempts} > 0`,
            or(
              inArray(executionCommands.state, [
                "queued",
                "delivering",
                "accepted",
                "fenced",
              ]),
              inArray(executionCommands.transportState, [
                "unknown",
                "reconciliation_required",
              ]),
            ),
          ),
        );

      const openOrUnconfirmed = uncertainRows.find(
        (cmd) =>
          cmd.state !== "fenced" &&
          (cmd.state === "queued" ||
            cmd.state === "delivering" ||
            cmd.state === "accepted" ||
            cmd.transportState === "unknown" ||
            cmd.transportState === "reconciliation_required"),
      );

      if (openOrUnconfirmed) {
        const nextAttempts = scratch.preCreateAttempts + 1;
        const backoffMs = computePreCreateBackoffMs(
          nextAttempts,
          args.jitterRatio,
        );

        await tx
          .update(scratchRuns)
          .set({
            preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
            preCreateNextAttemptAt: sql`(${nowExpr})::timestamptz + ${backoffMs} * interval '1 millisecond'`,
            updatedAt: sql`(${nowExpr})::timestamptz`,
          })
          .where(eq(scratchRuns.runId, args.runId));

        log.info(
          {
            runId: args.runId,
            commandId: openOrUnconfirmed.id,
            reason: args.reason,
          },
          "pending scratch settlement deferred due to uncertain workspace command",
        );

        return {
          settled: false as const,
          reason: "uncertain_external_effect" as const,
        };
      }

      const fencedUnconfirmed = uncertainRows.find(
        (cmd) =>
          cmd.state === "fenced" && cmd.transportState !== "acknowledged",
      );

      if (fencedUnconfirmed) {
        await tx
          .update(scratchRuns)
          .set({
            preCreateStage: "blocked",
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            preCreateNextAttemptAt: null,
            errorCode: args.errorCode,
            errorMessage: args.reason,
            errorMetadata: {
              reason: args.reason,
              stage: scratch.preCreateStage ?? "pending_workspace",
              quarantinedCommandId: fencedUnconfirmed.id,
              quarantinedReason: "fenced_command_unconfirmed",
            },
            updatedAt: sql`(${nowExpr})::timestamptz`,
          })
          .where(eq(scratchRuns.runId, args.runId));

        log.warn(
          {
            runId: args.runId,
            commandId: fencedUnconfirmed.id,
            transportState: fencedUnconfirmed.transportState,
            reason: args.reason,
          },
          "pending scratch quarantined to blocked after unconfirmed fenced workspace command",
        );

        return {
          settled: false as const,
          reason: "quarantined_fenced" as const,
        };
      }
    }

    const [publishing] = await tx
      .select({
        id: scratchTurnInputCaptures.id,
        leaseExpiresAt: scratchTurnInputCaptures.leaseExpiresAt,
      })
      .from(scratchTurnInputCaptures)
      .where(
        and(
          eq(scratchTurnInputCaptures.runId, args.runId),
          eq(scratchTurnInputCaptures.state, "publishing"),
          sql`${scratchTurnInputCaptures.leaseExpiresAt} > ${nowExpr}`,
        ),
      )
      .orderBy(desc(scratchTurnInputCaptures.leaseExpiresAt))
      .limit(1);

    if (publishing) {
      const nextAttempts = scratch.preCreateAttempts + 1;
      const backoffMs = computePreCreateBackoffMs(
        nextAttempts,
        args.jitterRatio,
      );
      const backoffExpr = sql`(${nowExpr})::timestamptz + ${backoffMs} * interval '1 millisecond'`;
      const nextAtExpr =
        publishing.leaseExpiresAt !== null
          ? sql`LEAST(${publishing.leaseExpiresAt}::timestamptz, ${backoffExpr})`
          : backoffExpr;

      await tx
        .update(scratchRuns)
        .set({
          preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
          preCreateNextAttemptAt: nextAtExpr,
          updatedAt: sql`(${nowExpr})::timestamptz`,
        })
        .where(eq(scratchRuns.runId, args.runId));

      return {
        settled: false as const,
        reason: "uncertain_external_effect" as const,
      };
    }
    const updatedRun = await tx
      .update(runs)
      .set({
        status: "Failed",
        endedAt: sql`(${nowExpr})::timestamptz`,
        currentStepId: null,
        resumeStartedAt: null,
      })
      .where(and(eq(runs.id, args.runId), eq(runs.status, expectedStatus)))
      .returning({
        id: runs.id,
        projectId: runs.projectId,
        endedAt: runs.endedAt,
      });

    if (updatedRun.length !== 1) {
      return { settled: false as const, reason: "not_pending" as const };
    }

    const settledAt = updatedRun[0].endedAt ?? args.now ?? new Date();
    const safeMessage = args.reason;
    const errorMetadata: Record<string, unknown> = {
      reason: args.reason,
      stage: scratch.preCreateStage ?? "pending_workspace",
    };

    await tx
      .update(scratchRuns)
      .set({
        dialogStatus: "Crashed",
        preCreateStage: "blocked",
        preCreateLeaseToken: null,
        preCreateLeaseExpiresAt: null,
        preCreateNextAttemptAt: null,
        errorCode: args.errorCode,
        errorMessage: safeMessage,
        errorMetadata,
        updatedAt: sql`(${nowExpr})::timestamptz`,
      })
      .where(eq(scratchRuns.runId, args.runId));

    await closeOpenScratchPermissions(tx, args.runId, settledAt);

    abandonedBatches = await abandonActiveScratchCapturesInTx(
      tx,
      args.runId,
      args.reason,
      settledAt,
    );
    await releaseAssignmentForRun(tx, args.runId, args.reason, {
      now: settledAt,
    });

    if (updatedRun[0].projectId) {
      const projectId = updatedRun[0].projectId;

      await emitWebhookEvent({
        db: tx,
        type: "run.failed",
        projectId,
        runId: args.runId,
        data: { errorCode: args.errorCode },
      });
      await emitDomainEvent({
        db: tx,
        kind: "run.failed",
        projectId,
        runId: args.runId,
        actor: { type: "system", id: null },
        parentRunId: null,
        payload: {
          runId: args.runId,
          taskId: null,
          flowId: null,
          runKind: "scratch",
          reason: args.errorCode,
        },
        cause: {
          code: args.errorCode,
          reason: args.reason,
          source: "reconcile",
        },
      });
    }

    return { settled: true as const };
  });

  if (result.settled && abandonedBatches.length > 0) {
    await cleanupAbandonedProvisionalObjects(args.db, abandonedBatches, {
      executionHosts: args.executionHosts,
    });
  }

  return result;
}

/**
 * M1: Classify legacy pre-0507 `Pending` host-owned Scratch Runs
 * (`pre_create_stage IS NULL`, `pre_create_intent IS NULL`).
 * Reconstructs only if an already-admitted `session.create` command exists;
 * otherwise marks an explicit `pre_create_stage = 'blocked'` state with safe
 * stop/cleanup semantics so legacy rows are never stranded or guessed.
 */
export async function reconcileLegacyPendingScratchRuns(
  db: Db,
  opts: Readonly<{ limit?: number; now?: Date; runId?: string }> = {},
): Promise<number> {
  const nowExpr = opts.now ? sql`${opts.now}` : sql`clock_timestamp()`;
  const candidates = await db
    .select({ runId: runs.id })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(
      and(
        opts.runId ? eq(runs.id, opts.runId) : undefined,
        eq(runs.runKind, "scratch"),
        eq(runs.status, "Pending"),
        noPendingStop,
        isNull(scratchRuns.preCreateStage),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
      ),
    )
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .limit(opts.limit ?? PENDING_SCRATCH_BATCH_LIMIT);

  let classified = 0;

  for (const item of candidates) {
    const applied = await db.transaction(async (tx) => {
      const [run] = await tx
        .select({
          id: runs.id,
          status: runs.status,
          executionAssignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(and(eq(runs.id, item.runId), eq(runs.status, "Pending"), noPendingStop))
        .for("update");

      if (!run) return false;

      const [scratch] = await tx
        .select({
          preCreateStage: scratchRuns.preCreateStage,
          preCreateIntent: scratchRuns.preCreateIntent,
        })
        .from(scratchRuns)
        .where(eq(scratchRuns.runId, item.runId))
        .for("update");

      if (!scratch || scratch.preCreateStage !== null) return false;

      const [existingCreate] = await tx
        .select({ id: executionCommands.id })
        .from(executionCommands)
        .where(
          and(
            eq(executionCommands.runId, item.runId),
            run.executionAssignmentId
              ? eq(
                  executionCommands.executionAssignmentId,
                  run.executionAssignmentId,
                )
              : undefined,
            eq(executionCommands.kind, "session.create"),
          ),
        )
        .limit(1);

      if (existingCreate) {
        const updated = await tx
          .update(scratchRuns)
          .set({
            preCreateStage: "create_issued",
            preCreateLeaseToken: null,
            preCreateLeaseExpiresAt: null,
            updatedAt: sql`(${nowExpr})::timestamptz`,
          })
          .where(
            and(
              eq(scratchRuns.runId, item.runId),
              isNull(scratchRuns.preCreateStage),
            ),
          )
          .returning({ runId: scratchRuns.runId });

        return updated.length === 1;
      }

      const updated = await tx
        .update(scratchRuns)
        .set({
          preCreateStage: "blocked",
          preCreateNextAttemptAt: null,
          preCreateLeaseToken: null,
          preCreateLeaseExpiresAt: null,
          errorCode: "PRECONDITION",
          errorMessage: "legacy_pending_upgrade_blocked",
          errorMetadata: {
            reason: "unsafe_to_retry",
            legacyPendingUpgrade: true,
          },
          updatedAt: sql`(${nowExpr})::timestamptz`,
        })
        .where(
          and(
            eq(scratchRuns.runId, item.runId),
            isNull(scratchRuns.preCreateStage),
          ),
        )
        .returning({ runId: scratchRuns.runId });

      return updated.length === 1;
    });

    if (applied) {
      classified += 1;
      log.info(
        { runId: item.runId },
        "reconciled legacy pre-0507 pending host-owned scratch run",
      );
    }
  }

  return classified;
}

/**
 * B7: Enforce `pre_create_deadline_at` across ALL Pending pre-create stages
 * (`pending_workspace`, `pending_inputs`, `ready_for_create`).
 */
export async function reconcileExpiredPendingScratchDeadlines(
  db: Db,
  opts: Readonly<{
    limit?: number;
    now?: Date;
    runId?: string;
    jitterRatio?: number;
    executionHosts?: ExecutionHosts;
  }> = {},
): Promise<number> {
  const nowExpr = opts.now ? sql`${opts.now}` : sql`clock_timestamp()`;
  const limit = opts.limit ?? PENDING_SCRATCH_BATCH_LIMIT;
  const maxScanned = Math.max(limit * 8, 64);
  const seenIds: string[] = [];
  let handled = 0;

  while (handled < limit && seenIds.length < maxScanned) {
    const expired = await db
      .select({
        runId: runs.id,
        stage: scratchRuns.preCreateStage,
      })
      .from(runs)
      .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .where(
        and(
          opts.runId ? eq(runs.id, opts.runId) : undefined,
          eq(runs.runKind, "scratch"),
          eq(runs.status, "Pending"),
          inArray(scratchRuns.preCreateStage, [
            "pending_workspace",
            "pending_inputs",
            "ready_for_create",
          ]),
          isNotNull(scratchRuns.preCreateDeadlineAt),
          sql`${scratchRuns.preCreateDeadlineAt} <= ${nowExpr}`,
          or(
            isNull(scratchRuns.preCreateNextAttemptAt),
            sql`${scratchRuns.preCreateNextAttemptAt} <= ${nowExpr}`,
          ),
          sql`NOT EXISTS (
            SELECT 1 FROM ${executionAssignments} stopped
            WHERE stopped.id = ${runs.executionAssignmentId}
              AND stopped.addressed_stop_requested_at IS NOT NULL
          )`,
          sql`NOT EXISTS (
            SELECT 1 FROM ${executionCommands} sc
            WHERE sc.run_id = ${runs.id} AND sc.kind = 'session.create'
          )`,
          seenIds.length > 0 ? notInArray(runs.id, seenIds) : undefined,
        ),
      )
      .orderBy(asc(scratchRuns.preCreateDeadlineAt), asc(runs.id))
      .limit(limit);

    if (expired.length === 0) break;

    for (const row of expired) {
      seenIds.push(row.runId);
      if (handled >= limit) break;
      try {
        const result = await settlePendingScratchPreCreateTerminal({
          db,
          runId: row.runId,
          expectedStage: row.stage as
            "pending_workspace" | "pending_inputs" | "ready_for_create",
          errorCode: "EXECUTOR_UNAVAILABLE",
          reason: "pre_create_deadline_exceeded",
          now: opts.now,
          jitterRatio: opts.jitterRatio,
          executionHosts: opts.executionHosts,
        });

        if (result.settled || result.reason === "quarantined_fenced") {
          handled += 1;
        }
      } catch (error) {
        log.warn(
          {
            runId: row.runId,
            code: isMaisterError(error) ? error.code : "CRASH",
          },
          "expired pending scratch deadline settlement failed",
        );
      }
    }

    if (expired.length < limit) break;
  }

  return handled;
}

async function recoverPendingScratchWorkspaceCommand(
  db: Db,
  runId: string,
  now: Date | undefined,
  transport?: ExecutionHosts["transport"],
): Promise<boolean> {
  const nowExpr = now ? sql`${now}` : sql`clock_timestamp()`;
  const [row] = await db
    .select({
      command: executionCommands,
      dbNowMs: sql<string>`floor(extract(epoch FROM (${nowExpr})::timestamptz) * 1000)::bigint`,
    })
    .from(executionCommands)
    .innerJoin(
      runs,
      eq(runs.executionAssignmentId, executionCommands.executionAssignmentId),
    )
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.status, "Pending"),
        eq(executionCommands.runId, runId),
        inArray(executionCommands.kind, [
          "workspace.prepare",
          "workspace.materialize",
          "workspace.run",
        ]),
        sql`${executionCommands.attempts} > 0`,
        or(
          isNull(executionCommands.nextAttemptAt),
          sql`${executionCommands.nextAttemptAt} <= ${nowExpr}`,
        ),
        or(
          eq(executionCommands.state, "queued"),
          and(
            eq(executionCommands.state, "delivering"),
            or(
              eq(executionCommands.transportState, "reconciliation_required"),
              and(
                eq(executionCommands.transportState, "not_sent"),
                sql`${executionCommands.lastError}->'details'->>'transport' = 'not_sent'`,
              ),
              sql`coalesce(${executionCommands.deliveringSince}, ${executionCommands.updatedAt}) <= ((${nowExpr})::timestamptz - interval '60 seconds')`,
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(executionCommands.createdAt), asc(executionCommands.id))
    .limit(1);

  if (!row) return false;

  return recoverWorkspacePreparation(
    db,
    row.command,
    transport ?? defaultTransport(),
    now ?? new Date(Number(row.dbNowMs)),
  );
}

/** Recover committed local launches using the accepted setup. The publication
 * worker alone owns transfers, retries and the atomic ready transition. */
export async function recoverLocalPendingScratchRuns(
  db: Db,
  opts: Readonly<{
    limit?: number;
    now?: Date;
    executionHosts?: ExecutionHosts;
  }> = {},
): Promise<number> {
  const nowExpr = opts.now ? sql`${opts.now}` : sql`clock_timestamp()`;
  const limit = opts.limit ?? PENDING_SCRATCH_BATCH_LIMIT;
  const maxScanned = Math.max(limit * 8, 64);
  const seenIds: string[] = [];
  let recovered = 0;

  while (recovered < limit && seenIds.length < maxScanned) {
    const candidates = await db
      .select({
        runId: runs.id,
        assignmentId: runs.executionAssignmentId,
        stage: scratchRuns.preCreateStage,
        token: scratchRuns.preCreateLeaseToken,
        deadlineExpired: sql<boolean>`${scratchRuns.preCreateDeadlineAt} IS NULL OR ${scratchRuns.preCreateDeadlineAt} <= ${nowExpr}`,
      })
      .from(runs)
      .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .innerJoin(
        executionAssignments,
        and(
          eq(executionAssignments.id, runs.executionAssignmentId),
          eq(executionAssignments.runId, runs.id),
        ),
      )
      .innerJoin(
        workspaces,
        and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
      )
      .where(
        and(
          eq(runs.runKind, "scratch"),
          eq(runs.status, "Running"),
          isNotNull(runs.executionAssignmentId),
          eq(executionAssignments.state, "active"),
          isNull(executionAssignments.addressedStopRequestedAt),
          eq(workspaces.ownershipKind, "legacy_path"),
          inArray(scratchRuns.preCreateStage, [
            "pending_inputs",
            "ready_for_create",
          ]),
          or(
            isNull(scratchRuns.preCreateLeaseExpiresAt),
            sql`${scratchRuns.preCreateLeaseExpiresAt} <= ${nowExpr}`,
          ),
          or(
            eq(scratchRuns.preCreateStage, "ready_for_create"),
            refusedLaunchInputSql(),
            isNull(scratchRuns.preCreateDeadlineAt),
            sql`${scratchRuns.preCreateDeadlineAt} <= ${nowExpr}`,
          ),
          sql`NOT EXISTS (
            SELECT 1 FROM ${executionCommands} cmd
            WHERE cmd.run_id = ${runs.id} AND cmd.kind = 'session.create'
          )`,
          seenIds.length > 0 ? notInArray(runs.id, seenIds) : undefined,
        ),
      )
      .orderBy(asc(runs.startedAt), asc(runs.id))
      .limit(limit);

    if (candidates.length === 0) break;

    for (const row of candidates) {
      seenIds.push(row.runId);
      if (recovered >= limit) break;
      if (
        !row.assignmentId ||
        (row.stage !== "pending_inputs" && row.stage !== "ready_for_create")
      )
        continue;
      try {
        // Publication alone advances pending_inputs. Recovery never infers a
        // successful publish from an absent, blocked or abandoned capture, and
        // never terminates/releases a local-upload Run while upload commands
        // are still unconfirmed.
        if (row.stage === "pending_inputs" || row.deadlineExpired) {
          const uploadUncertainty = await db.transaction(async (tx) => {
            const uncertainRows = await tx
              .select({
                id: executionCommands.id,
                state: executionCommands.state,
                transportState: executionCommands.transportState,
              })
              .from(executionCommands)
              .where(
                and(
                  eq(executionCommands.runId, row.runId),
                  eq(
                    executionCommands.executionAssignmentId,
                    row.assignmentId!,
                  ),
                  inArray(executionCommands.kind, [
                    "runtime_object.reserve",
                    "runtime_object.upload",
                  ]),
                  sql`${executionCommands.attempts} > 0`,
                  or(
                    inArray(executionCommands.state, [
                      "queued",
                      "delivering",
                      "accepted",
                      "fenced",
                    ]),
                    inArray(executionCommands.transportState, [
                      "unknown",
                      "reconciliation_required",
                    ]),
                  ),
                ),
              );

            const openOrUnconfirmed = uncertainRows.find(
              (cmd) =>
                cmd.state !== "fenced" &&
                (cmd.state === "queued" ||
                  cmd.state === "delivering" ||
                  cmd.state === "accepted" ||
                  cmd.transportState === "unknown" ||
                  cmd.transportState === "reconciliation_required"),
            );

            if (openOrUnconfirmed) {
              return "defer" as const;
            }

            const fencedUnconfirmed = uncertainRows.find(
              (cmd) =>
                cmd.state === "fenced" && cmd.transportState !== "acknowledged",
            );

            if (fencedUnconfirmed) {
              await tx
                .update(scratchRuns)
                .set({
                  preCreateStage: "blocked",
                  preCreateLeaseToken: null,
                  preCreateLeaseExpiresAt: null,
                  preCreateNextAttemptAt: null,
                  errorCode: "CONFLICT",
                  errorMessage: "unsafe_to_retry",
                  errorMetadata: {
                    reason: "unsafe_to_retry",
                    stage: row.stage,
                    quarantinedCommandId: fencedUnconfirmed.id,
                    quarantinedReason: "fenced_command_unconfirmed",
                  },
                  updatedAt: sql`(${nowExpr})::timestamptz`,
                })
                .where(
                  and(
                    eq(scratchRuns.runId, row.runId),
                    eq(scratchRuns.preCreateStage, row.stage!),
                  ),
                );

              return "quarantined" as const;
            }

            return "clear" as const;
          });

          if (uploadUncertainty === "defer") {
            continue;
          }
          if (uploadUncertainty === "quarantined") {
            recovered += 1;
            continue;
          }

          const { applied } = await markScratchCrashed({
            db,
            runId: row.runId,
            executionHosts: opts.executionHosts,
            expectedAssignmentId: row.assignmentId,
            preCreateFence: {
              mode: row.stage,
              leaseToken: row.token ?? null,
            },
            terminal: "failed",
            err: new MaisterError(
              "CONFLICT",
              "Scratch launch inputs are unavailable or expired",
              {
                details: { reason: "unsafe_to_retry" },
              },
            ),
          });

          if (applied) recovered += 1;
          continue;
        }
        const token = await claimLocalScratchCreate(db, row.runId);

        if (!token) continue;
        await recoverOwnedScratchCreate(row.runId, {
          db,
          executionHosts: opts.executionHosts,
          leaseToken: token,
        });
        recovered += 1;
      } catch (error) {
        log.warn(
          {
            runId: row.runId,
            code: isMaisterError(error) ? error.code : "CRASH",
          },
          "local pending scratch recovery attempt failed",
        );
      }
    }

    if (candidates.length < limit) break;
  }

  return recovered;
}

export async function advancePendingScratchWorkPass(
  db: Db,
  opts: Readonly<{
    limit?: number;
    now?: Date;
    maxAttempts?: number;
    jitterRatio?: number;
    executionHosts?: ExecutionHosts;
    advanceAdmission?: (db: Db, runId: string) => Promise<boolean>;
  }> = {},
): Promise<boolean> {
  const limit = opts.limit ?? PENDING_SCRATCH_BATCH_LIMIT;
  const maxAttempts = opts.maxAttempts ?? PENDING_SCRATCH_MAX_ATTEMPTS;
  const advanceAdmission =
    opts.advanceAdmission ?? advanceAddressedWorkspaceAdmission;

  let progressed = false;

  const legacyClassified = await reconcileLegacyPendingScratchRuns(db, {
    limit,
    now: opts.now,
  });

  if (legacyClassified > 0) progressed = true;

  const deadlinesSettled = await reconcileExpiredPendingScratchDeadlines(db, {
    limit,
    now: opts.now,
    jitterRatio: opts.jitterRatio,
    executionHosts: opts.executionHosts,
  });

  if (deadlinesSettled > 0) progressed = true;

  const reclaimed = await recoverExpiredScratchPreCreateClaims(db, {
    executionHosts: opts.executionHosts,
    limit,
    now: opts.now,
  });

  if (reclaimed > 0) progressed = true;

  const publishedInputs = await advancePendingScratchInputPublications(db, {
    limit,
    now: opts.now,
    executionHosts: opts.executionHosts,
  });

  if (publishedInputs) progressed = true;

  const localRecovered = await recoverLocalPendingScratchRuns(db, {
    limit,
    now: opts.now,
    executionHosts: opts.executionHosts,
  });

  if (localRecovered > 0) progressed = true;

  const nowExpr = opts.now ? sql`${opts.now}` : sql`clock_timestamp()`;
  const maxScanned = Math.max(limit * 8, 64);
  const seenIds: string[] = [];
  let processed = 0;

  while (processed < limit && seenIds.length < maxScanned) {
    const dueRows = await db
      .select({
        runId: runs.id,
        stage: scratchRuns.preCreateStage,
        attempts: scratchRuns.preCreateAttempts,
        refusedLaunch: sql<boolean>`${refusedLaunchInputSql()}`,
        deadlineAt: scratchRuns.preCreateDeadlineAt,
      })
      .from(runs)
      .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
      .where(
        and(
          eq(runs.runKind, "scratch"),
          eq(runs.status, "Pending"),
          isNotNull(runs.projectId),
          inArray(scratchRuns.preCreateStage, [
            "pending_workspace",
            "pending_inputs",
          ]),
          or(
            isNull(scratchRuns.preCreateNextAttemptAt),
            sql`${scratchRuns.preCreateNextAttemptAt} <= ${nowExpr}`,
          ),
          or(
            isNull(scratchRuns.preCreateDeadlineAt),
            sql`${scratchRuns.preCreateDeadlineAt} > ${nowExpr}`,
          ),
          sql`NOT EXISTS (
            SELECT 1 FROM ${executionCommands} sc
            WHERE sc.run_id = ${runs.id} AND sc.kind = 'session.create'
          )`,
          pendingScratchActionableSql(nowExpr, { includeInputCaptures: false }),
          seenIds.length > 0 ? notInArray(runs.id, seenIds) : undefined,
        ),
      )
      .orderBy(
        sql`coalesce(${scratchRuns.preCreateNextAttemptAt}, ${runs.startedAt}) ASC`,
        asc(runs.id),
      )
      .limit(limit);

    if (dueRows.length === 0) break;

    for (const row of dueRows) {
      seenIds.push(row.runId);
      if (processed >= limit) break;
      const expectedStage = row.stage as "pending_workspace" | "pending_inputs";

      try {
        if (row.refusedLaunch) {
          const result = await settlePendingScratchPreCreateTerminal({
            db,
            runId: row.runId,
            expectedStage: "pending_inputs",
            errorCode: "CONFLICT",
            reason: "unsafe_to_retry",
            now: opts.now,
            executionHosts: opts.executionHosts,
          });

          if (result.settled || result.reason === "quarantined_fenced") {
            progressed = true;
            processed += 1;
          }
          continue;
        }
        let advanced = await advanceAdmission(db, row.runId);

        if (!advanced && opts.advanceAdmission === undefined) {
          advanced = await recoverPendingScratchWorkspaceCommand(
            db,
            row.runId,
            opts.now,
            opts.executionHosts?.transport,
          );
        }
        if (advanced) {
          progressed = true;
          processed += 1;
        }
      } catch (error) {
        const disposition = classifyPendingScratchFailure(error);

        if (disposition === "definitive_refusal") {
          const reason =
            isMaisterError(error) && typeof error.details?.reason === "string"
              ? error.details.reason
              : "workspace_preparation_refused";
          const code: MaisterErrorCode = isMaisterError(error)
            ? error.code
            : "PRECONDITION";
          const settled = await settlePendingScratchPreCreateTerminal({
            db,
            runId: row.runId,
            expectedStage,
            errorCode: code,
            reason,
            err: error,
            now: opts.now,
            jitterRatio: opts.jitterRatio,
            executionHosts: opts.executionHosts,
          });

          if (settled.settled || settled.reason === "quarantined_fenced") {
            progressed = true;
            processed += 1;
          }
          continue;
        }

        const nextAttempts = row.attempts + 1;

        if (nextAttempts >= maxAttempts) {
          const settled = await settlePendingScratchPreCreateTerminal({
            db,
            runId: row.runId,
            expectedStage,
            errorCode: isMaisterError(error)
              ? error.code
              : "EXECUTOR_UNAVAILABLE",
            reason: "pre_create_retry_exhausted",
            err: error,
            now: opts.now,
            jitterRatio: opts.jitterRatio,
            executionHosts: opts.executionHosts,
          });

          if (settled.settled || settled.reason === "quarantined_fenced") {
            progressed = true;
            processed += 1;
          }
          continue;
        }

        const backoffMs = computePreCreateBackoffMs(
          nextAttempts,
          opts.jitterRatio,
        );
        const rawNextAtExpr = sql`(${nowExpr})::timestamptz + ${backoffMs} * interval '1 millisecond'`;
        const nextAttemptAtExpr = sql`CASE WHEN ${scratchRuns.preCreateDeadlineAt} IS NOT NULL THEN LEAST(${scratchRuns.preCreateDeadlineAt}, ${rawNextAtExpr}) ELSE ${rawNextAtExpr} END`;

        const backedOff = await db
          .update(scratchRuns)
          .set({
            preCreateAttempts: sql`${scratchRuns.preCreateAttempts} + 1`,
            preCreateNextAttemptAt: nextAttemptAtExpr,
            updatedAt: sql`(${nowExpr})::timestamptz`,
          })
          .where(
            and(
              eq(scratchRuns.runId, row.runId),
              eq(scratchRuns.preCreateStage, expectedStage),
            ),
          )
          .returning({ runId: scratchRuns.runId });

        if (backedOff.length === 1) {
          progressed = true;
          processed += 1;
        }

        log.warn(
          {
            runId: row.runId,
            attempts: nextAttempts,
            backoffMs,
            code: isMaisterError(error) ? error.code : "service_failure",
          },
          "pending scratch workspace admission attempt deferred with backoff",
        );
      }
    }

    if (dueRows.length < limit) break;
  }

  return progressed;
}
