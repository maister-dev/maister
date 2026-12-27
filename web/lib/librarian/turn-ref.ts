import "server-only";

import type { LibrarianTurnRow } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, asc, eq, inArray } from "drizzle-orm";

import {
  librarianConversations,
  librarianMessages,
  librarianTurns,
  runs,
} from "@/lib/db/schema";

export type LibrarianTurnRef = {
  id: string;
  status: LibrarianTurnRow["status"];
  queuePosition: number | null;
};

/** 1-based position of an admitted turn waiting for a pool slot. */
export async function librarianPoolQueuePosition(
  db: Db,
  turnId: string,
): Promise<number | null> {
  const waiting = await db
    .select({ turnId: librarianTurns.id })
    .from(librarianTurns)
    .innerJoin(
      librarianConversations,
      eq(librarianConversations.id, librarianTurns.conversationId),
    )
    .innerJoin(runs, eq(runs.id, librarianConversations.runId))
    .where(
      and(
        eq(librarianTurns.status, "admitted"),
        inArray(runs.status, ["Pending", "NeedsInputIdle"]),
      ),
    )
    .orderBy(asc(librarianTurns.admittedAt), asc(librarianTurns.id));
  const index = waiting.findIndex((row) => row.turnId === turnId);

  return index < 0 ? null : index + 1;
}

export async function librarianTurnRef(
  db: Db,
  turn: Pick<LibrarianTurnRow, "id" | "status" | "conversationId"> | null,
): Promise<LibrarianTurnRef | null> {
  if (!turn) return null;
  if (turn.status === "queued") {
    const queued = await db
      .select({ id: librarianTurns.id })
      .from(librarianTurns)
      .innerJoin(
        librarianMessages,
        eq(librarianMessages.id, librarianTurns.messageId),
      )
      .where(
        and(
          eq(librarianTurns.conversationId, turn.conversationId),
          eq(librarianTurns.status, "queued"),
        ),
      )
      .orderBy(asc(librarianMessages.seq));
    const index = queued.findIndex((row) => row.id === turn.id);

    return {
      id: turn.id,
      status: turn.status,
      queuePosition: index < 0 ? null : index + 1,
    };
  }
  if (turn.status === "admitted")
    return {
      id: turn.id,
      status: turn.status,
      queuePosition: await librarianPoolQueuePosition(db, turn.id),
    };

  return { id: turn.id, status: turn.status, queuePosition: null };
}
