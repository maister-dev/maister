import type { Db } from "./db";
import type {
  AssignmentId,
  PlacementReason,
} from "./types";

import { randomUUID } from "node:crypto";

import { and, eq, getTableColumns, isNotNull, isNull, max, sql } from "drizzle-orm";
import pino, { type Logger } from "pino";

import {
  getActiveAssignment,
  getAssignmentById,
  getLatestAssignment,
} from "./assignment-queries";

import {
  executionAssignments,
  executionCommands,
  retainedWorkspaceCaptures,
  runs,
  type ExecutionAssignment,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { isUniqueViolation } from "@/lib/db/pg-error";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";

import { assertCapacityOwnerQuiescent } from "./host-capacity";
import { assertRetainedProjectDemand } from "./project-admission";

const defaultLog = pino({
  name: "execution-host",
  level: process.env.LOG_LEVEL ?? "info",
}).child({ component: "assignments" });

const retainedPlacementReasons = new Set<PlacementReason>([
  "resume", "recover", "wait_resume", "rework_return", "gate_chat",
  "scratch_recover", "node_interrupt", "node_restart",
]);

export { isAdmissible, TEARDOWN_COMMAND_KINDS } from "./command-authority";
export {
  getActiveAssignment,
  getAssignmentById,
  getLatestAssignment,
};

// Mint the next driver-ownership epoch for a run. MUST run inside the caller's
// placement-claim transaction. The run row is the serialization point (a
// stable parent — the new row does not exist yet, so locking it cannot
// serialize); the unique constraints are the backstop and map to CONFLICT.
export async function mintAssignment(
  tx: Pick<Db, "select" | "insert" | "update" | "execute">,
  input: {
    runId: string;
    hostId: string;
    reason: PlacementReason;
    id?: string;
    now?: Date;
    logger?: Logger;
  },
): Promise<ExecutionAssignment> {
  const now = input.now ?? new Date();
  const logger = input.logger ?? defaultLog;

  // NO KEY UPDATE serializes assignment minting on the parent run row without
  // blocking behind concurrent child-table FK checks (FOR KEY SHARE).
  const locked = await tx
    .select({ id: runs.id, privateTurn: isNotNull(runs.agentConversationId) })
    .from(runs)
    .where(eq(runs.id, input.runId))
    .for("no key update");

  if (locked.length === 0) {
    throw new MaisterError(
      "PRECONDITION",
      `cannot mint an execution assignment for unknown run ${input.runId}`,
    );
  }

  const privateTurn = locked[0].privateTurn;
  const active = await getActiveAssignment(tx, input.runId);
  // D3/D7: the adopted handle is copied forward from the run's NEWEST prior
  // generation on the same host — released included (a resume follows a
  // checkpoint that released it), so a re-entry never re-adopts. A stale
  // handle is harmless: the host answers `unknown_workspace` and the client
  // re-adopts once.
  const previous = await getLatestAssignment(tx, input.runId);
  if (previous) {
    // A pre-slot assignment can still own a checkout. Keep its disposal
    // authority on the Run until the original preparation has settled.
    const [pending] = await tx.select({ id: executionCommands.id })
      .from(executionCommands)
      .where(and(
        eq(executionCommands.executionAssignmentId, previous.id),
        sql`${executionCommands.kind} IN ('workspace.prepare', 'workspace.materialize')`,
        sql`(${executionCommands.state} NOT IN ('succeeded','failed')
          OR ${executionCommands.transportState} IN ('unknown','reconciliation_required')
          OR ${executionCommands.result}->>'cleanupOnly' = 'true')`,
      ))
      .limit(1);
    if (pending)
      throw new MaisterError("CONFLICT", "The original workspace preparation still owns this Run", {
        details: { reason: "workspace_preparation_pending", assignmentId: previous.id },
      });
  }
  if (previous?.state === "released" && previous.executionWorkspaceId) {
    const [held] = await tx.select({ id: retainedWorkspaceCaptures.commandId })
      .from(retainedWorkspaceCaptures)
      .where(and(
        eq(retainedWorkspaceCaptures.workspaceHandle, previous.executionWorkspaceId),
        eq(retainedWorkspaceCaptures.executionHostId, previous.executionHostId),
        isNull(retainedWorkspaceCaptures.settledAt),
      )).limit(1);
    if (held)
      throw new MaisterError("CONFLICT", "A retained capture still owns the workspace", {
        details: { reason: "retained_workspace_capture_pending", assignmentId: previous.id },
      });
  }
  if (previous && retainedPlacementReasons.has(input.reason)) {
    if (previous.executionHostId !== input.hostId)
      throw new MaisterError("CONFLICT", "The Run's retained supervisor changed before the placement claim", {
        details: { reason: "assignment_owner_changed", assignmentId: previous.id },
      });
    await assertRetainedProjectDemand(tx, input.runId, input.hostId, {
      assignmentId: previous.id,
      operation: input.reason === "wait_resume" ? "sendWorkspaceWorkload" : "createSession",
    });
  }
  if (previous) await assertCapacityOwnerQuiescent(tx, input.runId);
  const inherited =
    previous && previous.executionHostId === input.hostId
      ? {
          executionWorkspaceId: previous.executionWorkspaceId,
          workspaceAdoptedAt: previous.workspaceAdoptedAt,
        }
      : { executionWorkspaceId: null, workspaceAdoptedAt: null };
  const [agg] = await tx
    .select({ maxEpoch: max(executionAssignments.epoch) })
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, input.runId));
  const epoch = (agg?.maxEpoch ?? 0) + 1;
  const id = input.id ?? randomUUID();

  // The partial "one active per run" index forces the old row out of `active`
  // BEFORE the new row can be inserted, and the self-FK forces the pointer to
  // be written only AFTER the new row exists — hence three statements.
  if (active) {
    await tx
      .update(executionAssignments)
      .set({ state: "superseded", endedAt: now, updatedAt: now })
      .where(
        and(
          eq(executionAssignments.id, active.id),
          eq(executionAssignments.state, "active"),
        ),
      );
  }

  let row: ExecutionAssignment;

  try {
    await declareStageDHostRegistryWriter(tx);
    [row] = await tx
      .insert(executionAssignments)
      .values({
        id,
        runId: input.runId,
        executionHostId: input.hostId,
        epoch,
        state: "active",
        placementReason: input.reason,
        // Stage A: the host never changes, so the handle carries forward.
        executionWorkspaceId: inherited.executionWorkspaceId,
        workspaceAdoptedAt: inherited.workspaceAdoptedAt,
        createdAt: now,
        updatedAt: now,
      })
      .returning();
  } catch (err) {
    if (isUniqueViolation(err)) {
      throw new MaisterError(
        "CONFLICT",
        `a concurrent placement minted an execution assignment for run ${input.runId}`,
        { cause: err, details: { reason: "assignment_mint_race" } },
      );
    }

    throw err;
  }

  if (active) {
    await tx
      .update(executionAssignments)
      .set({ supersededById: id })
      .where(eq(executionAssignments.id, active.id));
  }

  await tx
    .update(runs)
    .set({
      executionAssignmentId: id,
      flowDriverToken: null,
      flowDriverLeaseExpiresAt: null,
    })
    .where(eq(runs.id, input.runId));

  if (previous) {
    const { rows } = await tx.execute(sql`
      UPDATE project_tokens token SET revoked_at=clock_timestamp(),revocation_reason='revoked'
      WHERE (token.company_run_id=${input.runId} OR token.bound_run_id=${input.runId})
        AND token.revoked_at IS NULL
        AND token.scopes ?| ARRAY['assignments:update','assignments:accept']
        AND EXISTS (
          SELECT 1 FROM specialist_run_links link WHERE link.run_id=${input.runId}
            AND (link.work_id IS NOT NULL OR link.role IN ('specialist','coordinator','continuation'))
        )
      RETURNING token.id
    `);

    if (rows.length)
      logger.info(
        {
          ...(privateTurn ? {} : { runId: input.runId, assignmentId: id }),
          assignmentEpoch: epoch,
          revoked: rows.length,
        },
        "native mutation credentials retired at execution ownership change",
      );
  }

  logger.info(
    {
      ...(privateTurn ? {} : {
        runId: input.runId,
        assignmentId: id,
        supersededId: active?.id ?? null,
      }),
      assignmentEpoch: epoch,
      reason: input.reason,
    },
    active ? "assignment-superseded" : "assignment-minted",
  );

  return row;
}

// Advisory for fencing (the next mint supersedes anything); idempotent.
export async function releaseAssignmentForRun(
  tx: Pick<Db, "update">,
  runId: string,
  reason: string,
  opts: { now?: Date; logger?: Logger } = {},
): Promise<ExecutionAssignment | null> {
  const now = opts.now ?? new Date();
  const [released] = await tx
    .update(executionAssignments)
    .set({
      state: "released",
      releasedReason: reason,
      endedAt: now,
      updatedAt: now,
    })
    .where(
      and(
        eq(executionAssignments.runId, runId),
        eq(executionAssignments.state, "active"),
      ),
    )
    .returning({
      ...getTableColumns(executionAssignments),
      privateTurn: sql<boolean>`EXISTS (
        SELECT 1 FROM runs owner WHERE owner.id=${runId} AND owner.agent_conversation_id IS NOT NULL
      )`,
    });

  if (!released) return null;
  const { privateTurn, ...row } = released;
  (opts.logger ?? defaultLog).info(
    privateTurn
      ? { assignmentEpoch: row.epoch }
      : { runId, assignmentId: row.id, assignmentEpoch: row.epoch, reason },
    "assignment-released",
  );
  return row;
}

export async function setAssignmentWorkspace(
  tx: Db,
  assignmentId: AssignmentId | string,
  executionWorkspaceId: string,
  now: Date = new Date(),
): Promise<{ changed: boolean }> {
  const rows = await tx
    .update(executionAssignments)
    .set({ executionWorkspaceId, workspaceAdoptedAt: now, updatedAt: now })
    .where(eq(executionAssignments.id, assignmentId))
    .returning({ id: executionAssignments.id });

  return { changed: rows.length > 0 };
}
