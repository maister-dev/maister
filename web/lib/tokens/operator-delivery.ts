import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, sql } from "drizzle-orm";

import { agentTurns, executionCommands, runMessages } from "@/lib/db/schema";
import { steerRequeueKey } from "@/lib/execution-host/steer-settlement";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { MaisterError } from "@/lib/errors";

function unavailable(): never {
  throw new MaisterError("UNAUTHORIZED", "Message receipt unavailable");
}

// A pending steer may still be refused, a prompt may be frozen but unsent,
// and an agent turn may only have been claimed. Require native confirmation.
export async function operatorDelivery(
  tx: Db,
  kind: string,
  id: string,
  userId: string,
  projectId: string,
): Promise<"delivered" | "queued" | "failed" | "unknown"> {
  if (kind === "agent_turn") {
    const [turn] = await tx
      .select({
        runId: agentTurns.runId,
        state: agentTurns.state,
        commandId: agentTurns.commandId,
      })
      .from(agentTurns)
      .where(
        and(eq(agentTurns.id, id), eq(agentTurns.requestedByUserId, userId)),
      );

    if (!turn) unavailable();
    const [effective] =
      turn.state === "superseded"
        ? await tx
            .select({
              state: agentTurns.state,
              commandId: agentTurns.commandId,
            })
            .from(agentTurns)
            .where(
              and(
                eq(agentTurns.runId, turn.runId),
                eq(agentTurns.logicalKey, steerRequeueKey(id)),
              ),
            )
        : [turn];

    if (!effective?.commandId || effective.state !== "applied") return "queued";
    const [command] = await tx
      .select({ state: executionCommands.state })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.id, effective.commandId),
          eq(executionCommands.runId, turn.runId),
        ),
      );

    if (command?.state === "succeeded") return "delivered";
    if (command?.state === "failed" || command?.state === "fenced")
      return "failed";

    return "queued";
  }
  if (kind !== "scratch_message") unavailable();
  // The steer settlement can return the row to the queue and fence its old
  // command atomically. Read the active pair from a single statement snapshot.
  const [row] = await tx
    .select({
      delivery: runMessages.delivery,
      runId: runMessages.runId,
      state: executionCommands.state,
      transport: executionCommands.transportState,
    })
    .from(runMessages)
    .leftJoin(
      executionCommands,
      and(
        eq(executionCommands.runId, runMessages.runId),
        sql`((${runMessages.delivery}='steered' AND ${executionCommands.id}=${runMessages.steerCommandId})
      OR (${runMessages.delivery}='prompted' AND ${executionCommands.kind}='session.prompt'
        AND ${executionCommands.logicalOperationKey}='scratch_message:message:'||${runMessages.id}||':'||${runMessages.sequence}))`,
      ),
    )
    .where(and(eq(runMessages.id, id), eq(runMessages.senderUserId, userId)));

  if (!row) unavailable();
  const access = await authorizeProjectScratchRun(
    tx,
    row.runId,
    userId,
    "operateScratchRun",
  );

  if (
    access.createdByUserId !== userId ||
    access.projectId !== projectId ||
    access.personalMemoryProtectedAt
  )
    unavailable();
  if (!row.state || row.delivery === "queued") return "queued";
  if (row.state === "succeeded") return "delivered";
  if (row.state === "failed" || row.state === "fenced") return "failed";

  return row.transport === "unknown" ||
    row.transport === "reconciliation_required"
    ? "unknown"
    : "queued";
}
