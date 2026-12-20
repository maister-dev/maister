import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { TokenActor } from "./verify";

import { and, eq, sql } from "drizzle-orm";

import { operatorDelivery } from "./operator-delivery";
import { lockPublicProjectAuthority } from "./public-project-authority";
import { tokenHasScope } from "./scopes";

import { externalOperations as ops } from "@/lib/db/schema";
import { isTerminalRunStatus } from "@/lib/runs/run-status-sets";

export type ExternalOperationRow = typeof ops.$inferSelect;

export type ReconcilerOutcomeStatus =
  | "stored"
  | "delivered"
  | "accepted"
  | "blocked"
  | "queued"
  | "running"
  | "refused"
  | "refused_requires_rework"
  | "failed"
  | "launch_failed"
  | "unknown";

export type ReconcilerReceipt = {
  operationId: string;
  nativeKind: string;
  nativeId: string;
  httpStatus: number;
  status: ReconcilerOutcomeStatus;
  revision?: number;
  reason?: string;
};

export type StoredProjection = {
  status: ReconcilerOutcomeStatus;
  revision?: number;
  reason?: string;
  spaceProof?: unknown;
  controlAttempt?: string;
  controlCommand?: string;
  agentId?: string;
  agentRevision?: string;
};

export type ReconcilerDeps = Readonly<{
  hidden: () => never;
  scopeForKind: (kind: string) => string;
  parseProjection: (raw: unknown) => StoredProjection;
  storageState: (
    status: ReconcilerOutcomeStatus,
  ) => "pending" | "unknown" | "refused" | "succeeded" | "expired" | "admitted";
  toReceipt: (row: ExternalOperationRow) => ReconcilerReceipt;
  settleScratchControl: (
    tx: Db,
    id: string,
    runId: string,
    applied: boolean,
    settled?: { status?: ReconcilerOutcomeStatus; httpStatus?: number },
  ) => Promise<ReconcilerReceipt>;
}>;

export async function reconcileScratchReceipt(
  tx: Db,
  row: ExternalOperationRow,
  actor: TokenActor,
  value: ReconcilerReceipt,
  deps: ReconcilerDeps,
): Promise<ReconcilerReceipt> {
  if (
    row.operationKind.startsWith("externalScratch") &&
    row.operationKind !== "externalScratchStart"
  ) {
    if (!row.projectId || !actor.ownerUserId) deps.hidden();
    const encoded = row.destinationKey.match(
      /\/scratch-runs\/([^/]+)\/[a-z]+$/,
    )?.[1];

    if (!encoded) deps.hidden();
    const runId = decodeURIComponent(encoded);
    const { ownScratch } = await import("@/lib/scratch-runs/external-view");
    const context = {
      actor,
      projectId: row.projectId,
      scopeLabel: deps.scopeForKind(row.operationKind),
    };

    await ownScratch(tx, context, runId);
    if (row.operationKind === "externalScratchBranch")
      await ownScratch(tx, context, value.nativeId);
    if (value.nativeKind === "scratch_excerpt") {
      await lockPublicProjectAuthority(
        tx,
        { kind: "P", ownerUserId: actor.ownerUserId, tokenId: actor.tokenId },
        row.projectId,
        ["comments:create"],
        ["commentTask"],
      );
      const target = await tx.execute(
        sql`SELECT c.id FROM task_comments c JOIN tasks t ON t.id=c.task_id AND c.project_id=t.project_id
        WHERE c.id=${value.nativeId} AND t.project_id=${row.projectId} AND c.actor_type='user' AND c.actor_id=${actor.ownerUserId} FOR SHARE OF t,c`,
      );

      if (!target.rows.length) deps.hidden();
    } else if (row.operationKind === "externalScratchHandoff") {
      const target = await tx.execute(
        sql`SELECT t.id FROM scratch_runs s JOIN tasks t ON t.id=s.linked_task_id
        WHERE s.run_id=${runId} AND t.project_id=${row.projectId} FOR SHARE OF s,t`,
      );

      if (!target.rows.length) deps.hidden();
    }
  }

  let settledValue = value;

  if (value.nativeKind === "scratch_run" && value.status === "unknown") {
    const { controlAttempt, controlCommand } = deps.parseProjection(
      row.projection,
    );

    if (row.operationKind === "externalScratchRecover") {
      const {
        rows: [runState],
      } = await tx.execute<{
        status: string;
        execution_assignment_id: string | null;
        assignment_state: string | null;
        released_reason: string | null;
        respawn_committed: boolean;
      }>(sql`
        SELECT r.status,
               r.execution_assignment_id,
               ea.state AS assignment_state,
               ea.released_reason,
               (
                 EXISTS (
                   SELECT 1 FROM run_sessions rs
                   WHERE rs.run_id = r.id
                     AND rs.execution_assignment_id = r.execution_assignment_id
                 )
                 OR EXISTS (
                   SELECT 1 FROM execution_commands ec
                   WHERE ec.run_id = r.id
                     AND ec.execution_assignment_id = r.execution_assignment_id
                     AND ec.kind = 'session.create'
                     AND ec.state = 'succeeded'
                 )
               ) AS respawn_committed
        FROM runs r
        LEFT JOIN execution_assignments ea ON ea.id = r.execution_assignment_id
        WHERE r.id = ${value.nativeId}
      `);
      const rolledBack =
        runState?.assignment_state === "released" &&
        runState.released_reason === "scratch_recover_rollback";

      if (
        runState?.status === "Crashed" &&
        (!controlAttempt ||
          !runState.execution_assignment_id ||
          runState.execution_assignment_id === controlAttempt ||
          rolledBack)
      ) {
        settledValue = await deps.settleScratchControl(
          tx,
          row.id,
          value.nativeId,
          false,
        );
      } else if (
        runState &&
        controlAttempt &&
        runState.execution_assignment_id &&
        runState.execution_assignment_id !== controlAttempt &&
        !rolledBack &&
        runState.respawn_committed
      ) {
        settledValue = await deps.settleScratchControl(
          tx,
          row.id,
          value.nativeId,
          true,
          { status: "accepted", httpStatus: 202 },
        );
      }
    } else if (controlAttempt && controlCommand) {
      const interrupt = row.operationKind === "externalScratchInterrupt";
      const {
        rows: [command],
      } = await tx.execute<{
        state: string;
        cancelled: boolean | null;
      }>(sql`SELECT state,(result->>'cancelled')::boolean as cancelled
        FROM execution_commands WHERE id=${controlCommand} AND run_id=${value.nativeId}
        AND execution_assignment_id=${controlAttempt} AND kind=${interrupt ? "session.cancel" : "session.delete"}`);

      if (command?.state === "fenced" || command?.state === "failed")
        return deps.settleScratchControl(tx, row.id, value.nativeId, false);
      if (
        interrupt &&
        command?.state === "succeeded" &&
        typeof command.cancelled === "boolean"
      )
        return deps.settleScratchControl(
          tx,
          row.id,
          value.nativeId,
          command.cancelled,
        );
    }
  }

  if (value.nativeKind === "scratch_run") {
    const { rows } = await tx.execute(
      sql`SELECT s.run_id FROM scratch_runs s JOIN runs r ON r.id=s.run_id
      WHERE s.run_id=${value.nativeId} AND s.created_by_user_id=${row.actorUserId} AND s.personal_memory_protected_at IS NULL
      AND r.created_by_user_id=s.created_by_user_id AND s.project_id=${row.projectId} AND r.project_id=s.project_id`,
    );

    if (!rows.length) deps.hidden();
  }

  return settledValue;
}

export async function reconcileScheduleReceipt(
  tx: Db,
  row: ExternalOperationRow,
  value: ReconcilerReceipt,
  deps: ReconcilerDeps,
): Promise<ReconcilerReceipt | null> {
  if (
    row.operationKind === "externalTaskScheduleRunNow" &&
    row.status === "pending"
  ) {
    const {
      rows: [attempt],
    } = await tx.execute<{
      outcome: string;
      error_reason: string | null;
    }>(sql`SELECT outcome,error_reason FROM run_schedule_attempts
      WHERE id=${value.nativeId} AND project_id=${row.projectId} AND manual_operation_id=${row.id}`);

    if (!attempt) deps.hidden();
    if (
      attempt.outcome === "dispatching" ||
      attempt.outcome === "catchup_queued"
    )
      return value;
    const status: ReconcilerOutcomeStatus = [
      "launch_failed",
      "incompatible_disabled",
    ].includes(attempt.outcome)
      ? "launch_failed"
      : attempt.outcome.startsWith("skipped_")
        ? "refused"
        : "stored";
    const reason = attempt.error_reason ?? attempt.outcome;
    const projection = { status, reason, revision: value.revision };

    await tx
      .update(ops)
      .set({
        status: deps.storageState(status),
        projection,
        updatedAt: sql`now()`,
        expiresAt: sql`now()+interval '30 days'`,
      })
      .where(eq(ops.id, row.id));

    return { ...value, ...projection };
  }

  if (
    row.operationKind === "externalAgentScheduleRunNow" &&
    row.status === "pending"
  ) {
    const {
      rows: [attempt],
    } = await tx.execute<{
      outcome: string | null;
      reason_code: string | null;
    }>(sql`SELECT outcome, reason_code FROM agent_trigger_attempts
      WHERE id=${value.nativeId} AND project_id=${row.projectId}`);

    if (!attempt) deps.hidden();
    if (!attempt.outcome || attempt.outcome === "queued") return value;
    const status: ReconcilerOutcomeStatus =
      attempt.outcome === "failed"
        ? "launch_failed"
        : attempt.outcome === "refused" ||
            attempt.outcome === "suppressed" ||
            attempt.outcome === "deduplicated"
          ? "refused"
          : attempt.outcome === "unknown"
            ? "unknown"
            : "stored";
    const reason =
      attempt.reason_code && /^[a-z0-9_]{1,128}$/.test(attempt.reason_code)
        ? attempt.reason_code
        : undefined;
    const projection = {
      status,
      ...(reason ? { reason } : {}),
      ...(value.revision !== undefined ? { revision: value.revision } : {}),
    };

    if (status !== "unknown") {
      await tx
        .update(ops)
        .set({
          status: deps.storageState(status),
          projection,
          updatedAt: sql`now()`,
          expiresAt: sql`now()+interval '30 days'`,
        })
        .where(eq(ops.id, row.id));
    }

    return { ...value, ...projection };
  }

  return null;
}

export async function reconcileAgentOperationReceipt(
  tx: Db,
  row: ExternalOperationRow,
  actor: TokenActor,
  value: ReconcilerReceipt,
  deps: ReconcilerDeps,
): Promise<ReconcilerReceipt | null> {
  if (row.operationKind === "externalAgentRetry") {
    if (
      !tokenHasScope(actor.scopes, "agents:launch") ||
      !tokenHasScope(actor.scopes, "runs:read") ||
      !tokenHasScope(actor.scopes, "agents:read")
    )
      deps.hidden();
    const {
      rows: [intent],
    } = await tx.execute(
      sql`SELECT i.state,r.status FROM agent_retry_intents i LEFT JOIN runs r ON r.id=i.created_run_id
        WHERE i.id=${value.nativeId} AND i.project_id=${row.projectId} AND i.actor_user_id=${row.actorUserId}`,
    );

    if (!intent) deps.hidden();
    if (value.status === "queued" && intent.state !== "accepted") {
      // Preserve the originating credential until the successor settles.
      if (
        intent.state === "launched" &&
        !isTerminalRunStatus(String(intent.status))
      ) {
        if (!intent.status) return { ...value, status: "unknown" };

        return {
          ...value,
          status: intent.status === "Pending" ? "queued" : "running",
        };
      }
      const status: ReconcilerOutcomeStatus =
        intent.state === "launched" ? "stored" : "refused";

      await tx
        .update(ops)
        .set({
          status: status === "stored" ? "succeeded" : "refused",
          projection: { status },
          updatedAt: sql`now()`,
          expiresAt: sql`now()+interval '30 days'`,
        })
        .where(eq(ops.id, row.id));

      return { ...value, status };
    }

    return value;
  }

  if (row.operationKind === "externalAgentLaunch") {
    const task = value.nativeKind === "task_launch";

    if (task && !tokenHasScope(actor.scopes, "runs:launch")) deps.hidden();
    const {
      rows: [current],
    } = await tx.execute(
      task
        ? sql`SELECT coalesce(i.state,q.state) AS state,r.status FROM task_launch_requests q
      LEFT JOIN task_launch_intents i ON i.id=q.id LEFT JOIN runs r ON r.id=i.run_id
      WHERE q.id=${value.nativeId} AND q.project_id=${row.projectId} AND q.principal_id=${actor.tokenId}`
        : sql`SELECT status FROM runs WHERE id=${value.nativeId} AND project_id=${row.projectId}`,
    );
    const status: ReconcilerOutcomeStatus = !current
      ? "unknown"
      : ["cancelled", "expired", "replaced", "failed"].includes(
            String(current.state),
          )
        ? "launch_failed"
        : current.state === "held"
          ? "blocked"
          : !current.status || current.status === "Pending"
            ? "queued"
            : ["Failed", "Crashed", "Abandoned"].includes(
                  String(current.status),
                )
              ? "failed"
              : ["Done", "Review"].includes(String(current.status))
                ? "stored"
                : "running";

    if (
      row.status === "pending" &&
      (status === "launch_failed" ||
        isTerminalRunStatus(String(current?.status)))
    )
      await tx
        .update(ops)
        .set({
          status: "succeeded",
          projection: { ...deps.parseProjection(row.projection), status },
          updatedAt: sql`now()`,
          expiresAt: sql`now()+interval '30 days'`,
        })
        .where(eq(ops.id, row.id));

    return {
      ...value,
      status: tokenHasScope(actor.scopes, "runs:read") ? status : "accepted",
    };
  }

  return null;
}

export async function reconcileOperatorMessageReceipt(
  tx: Db,
  row: ExternalOperationRow,
  value: ReconcilerReceipt,
  deps: ReconcilerDeps,
): Promise<ReconcilerReceipt> {
  if (
    (row.operationKind !== "extSendOperatorMessage" &&
      row.operationKind !== "externalScratchSend") ||
    value.status === "refused_requires_rework"
  )
    return value;
  if (!row.actorUserId || !row.projectId) deps.hidden();
  const delivery = await operatorDelivery(
    tx,
    value.nativeKind,
    value.nativeId,
    row.actorUserId,
    row.projectId,
  );

  if (value.status !== "queued" || delivery === "queued") return value;
  if (delivery === "unknown") {
    return row.operationKind === "externalScratchSend"
      ? { ...value, status: "unknown" }
      : value;
  }
  const [updated] = await tx
    .update(ops)
    .set({
      status: delivery === "delivered" ? "succeeded" : "refused",
      projection: { status: delivery },
      updatedAt: sql`clock_timestamp()`,
      expiresAt: sql`clock_timestamp()+interval '30 days'`,
    })
    .where(and(eq(ops.id, row.id), eq(ops.status, "pending")))
    .returning();

  if (!updated) deps.hidden();

  // Preserve the legacy operator-message endpoint's historical response shape
  // while still settling terminal failed rows so expires_at is populated.
  if (row.operationKind !== "externalScratchSend" && delivery !== "delivered") {
    return { ...deps.toReceipt(updated), status: "queued" };
  }

  return deps.toReceipt(updated);
}
