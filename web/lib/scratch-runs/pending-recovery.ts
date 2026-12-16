import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { SQL } from "drizzle-orm";

import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionCommands,
  runs,
  scratchCapabilityProfiles,
  scratchRuns,
  scratchTurnInputCaptures,
  workspaceInputCaptures,
  workspaceInputPublicationLeases,
  workspaces,
} from "@/lib/db/schema";
import { emitDomainEvent } from "@/lib/domain-events/outbox";
import { isMaisterError, type MaisterErrorCode } from "@/lib/errors";
import { abandonActiveScratchCapturesInTx } from "./pending-settlement";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { defaultTransport } from "@/lib/execution-host/default-transport";
import { advanceAddressedWorkspaceAdmission } from "@/lib/execution-host/workspace-dispatch";
import { recoverWorkspacePreparation } from "@/lib/execution-host/workspace-prepare-delivery";
import {
  advancePendingScratchInputPublications,
  publishScratchTurnInputCaptureById,
} from "@/lib/scratch-runs/input-publication";
import { closeOpenScratchPermissions } from "@/lib/scratch-runs/open-permissions";
import { recoverExpiredScratchPreCreateClaims } from "@/lib/scratch-runs/owned-create-dispatch";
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
export function pendingScratchActionableSql(nowExpr: SQL = sql`clock_timestamp()`): SQL {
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
              cmd.transport_state IN ('not_sent', 'reconciliation_required')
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
    OR EXISTS (
      SELECT 1 FROM ${scratchTurnInputCaptures} turn_cap
      WHERE turn_cap.run_id = ${runs.id}
        AND turn_cap.turn_scope_key = 'launch'
        AND ${scratchRuns.preCreateStage} = 'pending_inputs'
        AND turn_cap.state IN ('staged', 'publishing')
        AND (turn_cap.lease_expires_at IS NULL OR turn_cap.lease_expires_at <= ${nowExpr})
        AND (turn_cap.next_attempt_at IS NULL OR turn_cap.next_attempt_at <= ${nowExpr})
    )
  ))`;
}

export type SettlePendingScratchResult =
  | { settled: true }
  | {
      settled: false;
      reason:
        | "not_pending"
        | "stage_mismatch"
        | "create_already_admitted"
        | "uncertain_external_effect";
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
  localOwner?: Readonly<{ assignmentId: string; workspaceId: string }>;
  errorCode: MaisterErrorCode;
  reason: string;
  err?: unknown;
  now?: Date;
  jitterRatio?: number;
}): Promise<SettlePendingScratchResult> {
  const now = args.now ?? new Date();

  return args.db.transaction(async (tx) => {
    // Canonical `runs -> scratch_runs` lock order.
    const [run] = await tx
      .select()
      .from(runs)
      .where(and(eq(runs.id, args.runId), eq(runs.runKind, "scratch")))
      .for("update");

    const expectedStatus = args.localOwner ? "Running" : "Pending";
    if (!run || run.status !== expectedStatus) {
      return { settled: false as const, reason: "not_pending" as const };
    }

    if (run.executionAssignmentId) {
      const [stopped] = await tx.select({ id: executionAssignments.id })
        .from(executionAssignments)
        .where(and(eq(executionAssignments.id, run.executionAssignmentId),
          isNotNull(executionAssignments.addressedStopRequestedAt)));
      if (stopped) return { settled: false, reason: "uncertain_external_effect" } as const;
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

    if (args.localOwner) {
      const { workspaceId, assignmentId } = args.localOwner;
      if (run.executionAssignmentId !== assignmentId ||
          (scratch.preCreateStage !== "pending_inputs" && scratch.preCreateStage !== "ready_for_create"))
        return { settled: false, reason: "stage_mismatch" } as const;
      const [owner] = await tx.select({ id: workspaces.id }).from(workspaces)
        .innerJoin(executionAssignments, eq(executionAssignments.runId, workspaces.runId))
        .where(and(eq(workspaces.id, workspaceId), eq(workspaces.runId, run.id),
          eq(workspaces.ownershipKind, "legacy_path"), isNull(workspaces.removedAt),
          eq(executionAssignments.id, assignmentId), eq(executionAssignments.state, "active"),
          isNull(executionAssignments.addressedStopRequestedAt))).for("update");
      if (!owner) return { settled: false, reason: "stage_mismatch" } as const;
      const [capture] = await tx.select().from(scratchTurnInputCaptures)
        .where(and(eq(scratchTurnInputCaptures.runId, run.id), eq(scratchTurnInputCaptures.turnScopeKey, "launch")))
        .for("update");
      const expired = (scratch.preCreateDeadlineAt && scratch.preCreateDeadlineAt <= now) ||
        (capture && capture.state !== "published" && capture.deadlineAt <= now);
      if (capture && (capture.executionAssignmentId !== assignmentId ||
          (!expired && capture.state !== "blocked" && capture.state !== "abandoned")))
        return { settled: false, reason: "stage_mismatch" } as const;
    }

    // Never terminate a Run if a session.create command already exists.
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
    // external effect (`attempts > 0` and still active/unknown). Defer to receipt
    // reconciliation with bounded backoff.
    if (run.executionAssignmentId) {
      const [uncertain] = await tx
        .select({ id: executionCommands.id })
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
        )
        .limit(1);

      if (uncertain) {
        const nextAttempts = scratch.preCreateAttempts + 1;
        const nextAt = new Date(
          now.getTime() +
            computePreCreateBackoffMs(nextAttempts, args.jitterRatio),
        );

        await tx
          .update(scratchRuns)
          .set({
            preCreateAttempts: nextAttempts,
            preCreateNextAttemptAt: nextAt,
            updatedAt: now,
          })
          .where(eq(scratchRuns.runId, args.runId));

        log.info(
          {
            runId: args.runId,
            commandId: uncertain.id,
            reason: args.reason,
          },
          "pending scratch settlement deferred due to uncertain workspace command",
        );

        return {
          settled: false as const,
          reason: "uncertain_external_effect" as const,
        };
      }
    }

    const [publishing] = await tx.select({ id: scratchTurnInputCaptures.id }).from(scratchTurnInputCaptures)
      .where(and(eq(scratchTurnInputCaptures.runId, args.runId), eq(scratchTurnInputCaptures.state, "publishing"),
        sql`${scratchTurnInputCaptures.leaseExpiresAt} > clock_timestamp()`)).limit(1);
    if (publishing) return { settled: false, reason: "uncertain_external_effect" } as const;
    const updatedRun = await tx
      .update(runs)
      .set({
        status: "Failed",
        endedAt: now,
        currentStepId: null,
        resumeStartedAt: null,
      })
      .where(and(eq(runs.id, args.runId), eq(runs.status, expectedStatus)))
      .returning({ id: runs.id, projectId: runs.projectId });

    if (updatedRun.length !== 1) {
      return { settled: false as const, reason: "not_pending" as const };
    }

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
        updatedAt: now,
      })
      .where(eq(scratchRuns.runId, args.runId));

    await closeOpenScratchPermissions(tx, args.runId, now);

    await abandonActiveScratchCapturesInTx(tx, args.runId, args.reason, now);
    await releaseAssignmentForRun(tx, args.runId, args.reason, { now });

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
  const now = opts.now ?? new Date();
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
            updatedAt: now,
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
          updatedAt: now,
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
  }> = {},
): Promise<number> {
  const now = opts.now ?? new Date();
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
        noPendingStop,
        inArray(scratchRuns.preCreateStage, [
          "pending_workspace",
          "pending_inputs",
          "ready_for_create",
        ]),
        isNotNull(scratchRuns.preCreateDeadlineAt),
        lte(scratchRuns.preCreateDeadlineAt, now),
        or(
          isNull(scratchRuns.preCreateNextAttemptAt),
          lte(scratchRuns.preCreateNextAttemptAt, now),
        ),
      ),
    )
    .orderBy(asc(scratchRuns.preCreateDeadlineAt), asc(runs.id))
    .limit(opts.limit ?? PENDING_SCRATCH_BATCH_LIMIT);

  let handled = 0;

  for (const row of expired) {
    const result = await settlePendingScratchPreCreateTerminal({
      db,
      runId: row.runId,
      expectedStage: row.stage as
        "pending_workspace" | "pending_inputs" | "ready_for_create",
      errorCode: "EXECUTOR_UNAVAILABLE",
      reason: "pre_create_deadline_exceeded",
      now,
      jitterRatio: opts.jitterRatio,
    });

    if (result.settled) {
      handled += 1;
    }
  }

  return handled;
}

async function recoverPendingScratchWorkspaceCommand(
  db: Db,
  runId: string,
  now: Date,
): Promise<boolean> {
  const [row] = await db
    .select({ command: executionCommands })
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
          lte(executionCommands.nextAttemptAt, now),
        ),
        or(
          eq(executionCommands.state, "queued"),
          and(
            eq(executionCommands.state, "delivering"),
            or(
              inArray(executionCommands.transportState, [
                "not_sent",
                "reconciliation_required",
              ]),
              sql`coalesce(${executionCommands.deliveringSince}, ${executionCommands.updatedAt}) <= ((${now})::timestamptz - interval '60 seconds')`,
            ),
          ),
        ),
      ),
    )
    .orderBy(asc(executionCommands.createdAt), asc(executionCommands.id))
    .limit(1);

  if (!row) return false;

  return recoverWorkspacePreparation(db, row.command, defaultTransport(), now);
}

/**
 * B7: Fair bounded Pending Scratch advancement & recovery pass.
 *
 * 1. Classifies any legacy pre-0507 Pending host-owned Runs.
 * 2. Settles expired pre-create deadlines across all Pending stages.
 * 3. Reclaims expired `claimed_for_create` leases (inspecting create evidence first).
 * 4. Advances a fair bounded batch of due `pending_workspace` / `pending_inputs`
 *    Runs ordered by `coalesce(pre_create_next_attempt_at, runs.started_at), runs.id`,
 *    persisting bounded jittered backoff on transient failures so failing older
 *    Runs never starve healthy newer Runs, and settling definitive refusals cleanly.
 */
/**
 * Recover locally Running pre-create Scratch owners whose process died after
 * `persistScratchRun` committed with unpublished staged inputs (`pending_inputs`
 * or `ready_for_create`), WITHOUT re-running local worktree or capability setup.
 */
export async function recoverLocalPendingScratchRuns(
  db: Db,
  opts: Readonly<{
    limit?: number;
    now?: Date;
    executionHosts?: ExecutionHosts;
  }> = {},
): Promise<number> {
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? PENDING_SCRATCH_BATCH_LIMIT;

  const candidates = await db
    .select({
      runId: runs.id,
      stage: scratchRuns.preCreateStage,
      deadline: scratchRuns.preCreateDeadlineAt,
      assignmentId: runs.executionAssignmentId,
      workspaceId: workspaces.id,
    })
    .from(runs)
    .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .innerJoin(
      workspaces,
      and(eq(workspaces.runId, runs.id), isNull(workspaces.removedAt)),
    )
    .innerJoin(
      scratchCapabilityProfiles,
      eq(scratchCapabilityProfiles.runId, runs.id),
    )
    .where(
      and(
        eq(runs.runKind, "scratch"),
        eq(runs.status, "Running"),
        eq(workspaces.ownershipKind, "legacy_path"),
        isNotNull(scratchCapabilityProfiles.materializedPath),
        inArray(scratchRuns.preCreateStage, [
          "pending_inputs",
          "ready_for_create",
        ]),
        or(
          isNull(scratchRuns.preCreateNextAttemptAt),
          lte(scratchRuns.preCreateNextAttemptAt, now),
        ),
        sql`NOT EXISTS (
          SELECT 1 FROM ${executionCommands} cmd
          WHERE cmd.run_id = ${runs.id}
            AND cmd.kind = 'session.create'
        )`,
      ),
    )
    .orderBy(asc(runs.startedAt), asc(runs.id))
    .limit(limit);

  let recovered = 0;

  for (const row of candidates) {
    try {
      if (!row.assignmentId || (row.stage !== "pending_inputs" && row.stage !== "ready_for_create")) continue;
      const [cap] = await db
          .select({
            id: scratchTurnInputCaptures.id,
            state: scratchTurnInputCaptures.state,
            deadline: scratchTurnInputCaptures.deadlineAt,
          })
          .from(scratchTurnInputCaptures)
          .where(
            and(
              eq(scratchTurnInputCaptures.runId, row.runId),
              eq(scratchTurnInputCaptures.turnScopeKey, "launch"),
            ),
          )
          .limit(1);

      const expired = (row.deadline && row.deadline <= now) ||
        (cap && cap.state !== "published" && cap.deadline <= now);
      if (expired || !cap || cap.state === "blocked" || cap.state === "abandoned") {
        const result = await settlePendingScratchPreCreateTerminal({
          db, runId: row.runId, expectedStage: row.stage, now,
          localOwner: { workspaceId: row.workspaceId, assignmentId: row.assignmentId },
          errorCode: expired ? "EXECUTOR_UNAVAILABLE" : "PRECONDITION",
          reason: expired ? "pre_create_deadline_exceeded" : "launch_inputs_unavailable",
        });
        if (result.settled) recovered += 1;
        continue;
      }
      if (row.stage === "pending_inputs") {
        if (cap.state === "staged" || cap.state === "publishing") {
          const pub = await publishScratchTurnInputCaptureById(db, cap.id, {
            executionHosts: opts.executionHosts,
            now,
          });

          if (pub.outcome !== "published") continue;
        } else if (cap?.state === "published") {
          await db
            .update(scratchRuns)
            .set({ preCreateStage: "ready_for_create", updatedAt: now })
            .where(
              and(
                eq(scratchRuns.runId, row.runId),
                eq(scratchRuns.preCreateStage, "pending_inputs"),
              ),
            );
        }
      }

      const { finishLocalCommittedScratchLaunch } =
        await import("@/lib/scratch-runs/service");
      const finished = await finishLocalCommittedScratchLaunch(db, row.runId, {
        executionHosts: opts.executionHosts,
      });

      if (finished) recovered += 1;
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
  const now = opts.now ?? new Date();
  const limit = opts.limit ?? PENDING_SCRATCH_BATCH_LIMIT;
  const maxAttempts = opts.maxAttempts ?? PENDING_SCRATCH_MAX_ATTEMPTS;
  const advanceAdmission =
    opts.advanceAdmission ?? advanceAddressedWorkspaceAdmission;

  let progressed = false;

  const legacyClassified = await reconcileLegacyPendingScratchRuns(db, {
    limit,
    now,
  });

  if (legacyClassified > 0) progressed = true;

  const deadlinesSettled = await reconcileExpiredPendingScratchDeadlines(db, {
    limit,
    now,
    jitterRatio: opts.jitterRatio,
  });

  if (deadlinesSettled > 0) progressed = true;

  const reclaimed = await recoverExpiredScratchPreCreateClaims(db, {
    limit,
    now,
  });

  if (reclaimed > 0) progressed = true;

  const publishedInputs = await advancePendingScratchInputPublications(db, {
    limit,
    now,
    executionHosts: opts.executionHosts,
  });

  if (publishedInputs) progressed = true;

  const localRecovered = await recoverLocalPendingScratchRuns(db, {
    limit,
    now,
    executionHosts: opts.executionHosts,
  });

  if (localRecovered > 0) progressed = true;

  const dueRows = await db
    .select({
      runId: runs.id,
      stage: scratchRuns.preCreateStage,
      attempts: scratchRuns.preCreateAttempts,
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
          lte(scratchRuns.preCreateNextAttemptAt, now),
        ),
        or(
          isNull(scratchRuns.preCreateDeadlineAt),
          sql`${scratchRuns.preCreateDeadlineAt} > ${now}`,
        ),
        pendingScratchActionableSql(sql`${now}`),
      ),
    )
    .orderBy(
      sql`coalesce(${scratchRuns.preCreateNextAttemptAt}, ${runs.startedAt}) ASC`,
      asc(runs.id),
    )
    .limit(limit);

  for (const row of dueRows) {
    try {
      let advanced = await advanceAdmission(db, row.runId);

      if (!advanced && opts.advanceAdmission === undefined) {
        advanced = await recoverPendingScratchWorkspaceCommand(
          db,
          row.runId,
          now,
        );
      }
      if (advanced) {
        progressed = true;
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
          expectedStage: row.stage as "pending_workspace" | "pending_inputs",
          errorCode: code,
          reason,
          err: error,
          now,
          jitterRatio: opts.jitterRatio,
        });

        if (settled.settled) {
          progressed = true;
        }
        continue;
      }

      const nextAttempts = row.attempts + 1;

      if (nextAttempts >= maxAttempts) {
        const settled = await settlePendingScratchPreCreateTerminal({
          db,
          runId: row.runId,
          expectedStage: row.stage as "pending_workspace" | "pending_inputs",
          errorCode: isMaisterError(error)
            ? error.code
            : "EXECUTOR_UNAVAILABLE",
          reason: "pre_create_retry_exhausted",
          err: error,
          now,
          jitterRatio: opts.jitterRatio,
        });

        if (settled.settled) {
          progressed = true;
        }
        continue;
      }

      const backoffMs = computePreCreateBackoffMs(
        nextAttempts,
        opts.jitterRatio,
      );
      const rawNextAt = new Date(now.getTime() + backoffMs);
      const nextAttemptAt =
        row.deadlineAt && row.deadlineAt.getTime() < rawNextAt.getTime()
          ? row.deadlineAt
          : rawNextAt;

      const backedOff = await db
        .update(scratchRuns)
        .set({
          preCreateAttempts: nextAttempts,
          preCreateNextAttemptAt: nextAttemptAt,
          updatedAt: now,
        })
        .where(
          and(
            eq(scratchRuns.runId, row.runId),
            inArray(scratchRuns.preCreateStage, [
              "pending_workspace",
              "pending_inputs",
            ]),
          ),
        )
        .returning({ runId: scratchRuns.runId });

      if (backedOff.length === 1) {
        progressed = true;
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

  return progressed;
}
