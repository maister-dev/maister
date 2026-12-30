import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { EvidenceSource } from "./source";

import { eq, sql } from "drizzle-orm";

import { conversationRefusal } from "./http-errors";

import {
  projectAgentConversations as threads,
  projectAgentConversationTurns as turns,
  runs,
} from "@/lib/db/schema";

export function sourceSummary(source: EvidenceSource) {
  const {
    handle,
    kind,
    label,
    taskId,
    runId,
    revision,
    recordedAt,
    truncated,
  } = source;
  return {
    handle,
    kind,
    label,
    taskId,
    runId,
    revision,
    recordedAt,
    truncated,
  };
}

/** Inside the transaction which authorized the whole thread. Do not use for discovery. */
export async function turnReceipt(db: Db, turnId: string) {
  const [receipt] = await db
    .select({
      conversationId: threads.id,
      turnId: turns.runId,
      version: sql<string>`${threads.version}::text`,
      runStatus: runs.status,
      disposition: turns.disposition,
      stopRequested: sql<boolean>`${turns.stopRequestedAt} IS NOT NULL`,
      released: sql<boolean>`${turns.releasedAt} IS NOT NULL`,
    })
    .from(turns)
    .innerJoin(threads, eq(threads.id, turns.conversationId))
    .innerJoin(runs, eq(runs.id, turns.runId))
    .where(eq(turns.runId, turnId));
  if (!receipt) throw conversationRefusal("conversation_resource_not_found");
  return receipt;
}

export async function advanceConversation(
  db: Db,
  conversationId: string,
): Promise<void> {
  await db
    .update(threads)
    .set({
      version: sql`${threads.version}+1`,
      updatedAt: sql`clock_timestamp()`,
    })
    .where(eq(threads.id, conversationId));
}
