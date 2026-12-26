import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray, sql } from "drizzle-orm";
import pino from "pino";

import { lockOwnerConversation } from "./conversation";
import { endLibrarianTurn } from "./runtime";
import {
  afterLibrarianTurnFinished,
  finishLibrarianTurnInTransaction,
} from "./turn-end";

import { getDb } from "@/lib/db/client";
import { executionCommands, librarianTurns, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host";

const log = pino({
  name: "librarian.recovery",
  level: process.env.LOG_LEVEL ?? "info",
});

/** The turn's newest prompt command, if its start got that far. */
export async function promptCommandOf(
  db: Db,
  turnId: string,
): Promise<{
  id: string;
  targetSessionId: string | null;
  assignmentId: string;
} | null> {
  const [row] = await db
    .select({
      id: executionCommands.id,
      targetSessionId: executionCommands.targetSessionId,
      assignmentId: executionCommands.executionAssignmentId,
    })
    .from(executionCommands)
    .innerJoin(
      runs,
      eq(runs.executionAssignmentId, executionCommands.executionAssignmentId),
    )
    .where(
      and(
        eq(executionCommands.ownerKind, "librarian_turn"),
        sql`${executionCommands.ownerRef}->>'turnId' = ${turnId}`,
      ),
    )
    .orderBy(sql`${executionCommands.createdAt} DESC`)
    .limit(1);

  return row ?? null;
}

/** "Stop response" (LCV-08): cancels the active turn's prompt, revokes its
 * token and ends it `stopped`. It never touches a task run or an operation. */
export async function stopLibrarianTurn(
  ownerId: string,
  db: Db = getDb() as unknown as Db,
): Promise<{ turnId: string }> {
  const turn = await db.transaction(async (tx) => {
    const { conversation } = await lockOwnerConversation(tx, ownerId);
    const [active] = await tx
      .select({
        id: librarianTurns.id,
        status: librarianTurns.status,
        assignmentId: runs.executionAssignmentId,
      })
      .from(librarianTurns)
      .leftJoin(runs, eq(runs.id, conversation.runId ?? ""))
      .where(
        and(
          eq(librarianTurns.conversationId, conversation.id),
          inArray(librarianTurns.status, [
            "admitted",
            "running",
            "awaiting_answer",
          ]),
        ),
      )
      .limit(1);

    if (!active) return null;

    const finished =
      active.status === "awaiting_answer"
        ? await finishLibrarianTurnInTransaction(tx, {
            turnId: active.id,
            end: { status: "stopped" },
            fromStatuses: ["awaiting_answer"],
          })
        : null;

    return { ...active, finished };
  });

  if (!turn)
    throw new MaisterError("CONFLICT", "No librarian response is running", {
      details: { reason: "no_active_turn" },
    });
  if (turn.finished) {
    await afterLibrarianTurnFinished(db, turn.finished);
    log.info(
      { ownerId, turnId: turn.id },
      "parked librarian turn stopped by its owner",
    );

    return { turnId: turn.id };
  }
  const command = await promptCommandOf(db, turn.id);

  if (command?.targetSessionId && command.assignmentId === turn.assignmentId) {
    try {
      const client = await createExecutionHosts({ db }).forAssignment({
        id: command.assignmentId,
      });

      await client.cancelPrompt(command.targetSessionId);
      await client.deleteSession(command.targetSessionId).catch(() => null);
    } catch (err) {
      log.warn(
        {
          turnId: turn.id,
          err: err instanceof Error ? err.message : String(err),
        },
        "librarian stop: prompt cancel failed; ending the turn anyway",
      );
    }
  }
  await endLibrarianTurn(
    db,
    turn.id,
    { status: "stopped" },
    ["admitted", "running"],
    turn.assignmentId,
  );
  log.warn({ ownerId, turnId: turn.id }, "librarian turn stopped by its owner");

  return { turnId: turn.id };
}
