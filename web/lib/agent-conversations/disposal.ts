import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, isNotNull, ne } from "drizzle-orm";
import pino from "pino";

import {
  executionAssignments,
  executionCommands,
  executionIsolationBindings,
  projectAgentConversationTurns as turns,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { wasProvenUnsent } from "@/lib/execution-host/outbound-command-continuity";
import { isTerminalRunStatus } from "@/lib/runs/run-status-sets";
import { disposeAddressedWorkbench } from "@/lib/workbench-lifecycle/addressed-disposal";

const log = pino({
  name: "conversation-disposal",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Outside scheduler/turn locks. A failed check retains the original claim for reconciliation. */
export async function disposeConversationWorkspace(
  db: Db,
  runId: string,
): Promise<boolean> {
  const [turn] = await db
    .select({
      conversationId: turns.conversationId,
      status: runs.status,
      assignmentId: runs.executionAssignmentId,
    })
    .from(runs)
    .innerJoin(
      turns,
      and(
        eq(turns.runId, runs.id),
        eq(turns.conversationId, runs.agentConversationId),
      ),
    )
    .where(
      and(
        eq(runs.id, runId),
        eq(runs.runKind, "agent"),
        eq(runs.agentWorkspace, "none"),
        isNotNull(turns.settledAt),
      ),
    );

  if (!turn || !isTerminalRunStatus(turn.status)) return false;
  const [unretired] = await db
    .select({ id: executionIsolationBindings.id })
    .from(executionIsolationBindings)
    .where(
      and(
        eq(executionIsolationBindings.runId, runId),
        ne(executionIsolationBindings.state, "retired"),
      ),
    )
    .limit(1);
  if (unretired) return false;
  const assignments = await db
    .select()
    .from(executionAssignments)
    .where(eq(executionAssignments.runId, runId));
  const [assignment] = assignments;

  if (
    assignments.length > 1 ||
    (assignment?.id ?? null) !== turn.assignmentId ||
    (assignment && assignment.state !== "released")
  )
    return false;

  const candidates = await db
    .select()
    .from(workspaces)
    .where(eq(workspaces.runId, runId));
  const [workspace] = candidates;

  if (candidates.length > 1) return false;
  if (!workspace?.executionWorkspaceId) {
    if (assignment?.executionWorkspaceId) return false;
    const commands = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.runId, runId));

    if (!workspace) return commands.length === 0;
    const [preparation] = commands;
    if (
      commands.length !== 1 ||
      preparation.kind !== "workspace.prepare" ||
      preparation.targetSessionId !== workspace.id ||
      preparation.executionAssignmentId !== assignment?.id
    )
      return false;
    const provenUnsent =
      (preparation.state === "failed" || preparation.state === "fenced") &&
      wasProvenUnsent(preparation);
    const receipt = preparation.receiptEvidence;
    const provenHostRejected =
      preparation.state === "failed" &&
      preparation.transportState === "acknowledged" &&
      receipt?.commandId === preparation.id &&
      receipt.runId === preparation.runId &&
      receipt.kind === "workspace.prepare" &&
      receipt.phase === "rejected" &&
      !receipt.inflight &&
      receipt.httpStatus >= 400 &&
      receipt.httpStatus <= 599 &&
      Boolean(receipt.completedAt || receipt.evidenceV2?.terminal);

    return provenUnsent || provenHostRejected;
  }
  if (
    !assignment ||
    assignment.executionWorkspaceId !== workspace.executionWorkspaceId ||
    workspace.preparationAssignmentId !== assignment.id ||
    workspace.executionHostId !== assignment.executionHostId ||
    workspace.ownershipKind !== "host_owned"
  )
    return false;

  try {
    const owner = {
      kind: "retention_gc" as const,
      now: new Date(),
      conversationId: turn.conversationId,
    };
    const result = await disposeAddressedWorkbench(db, workspace, owner);

    return (
      result.preservationOutcome === "not_needed" &&
      result.runStatus === turn.status
    );
  } catch (error) {
    if (!isMaisterError(error)) throw error;
    log.error({ code: error.code }, "Private workspace retirement unconfirmed");

    return false;
  }
}
