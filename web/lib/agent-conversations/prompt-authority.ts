import "server-only";

import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, eq, isNull, sql } from "drizzle-orm";

import { readAuthorizedThread } from "./citations";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope } from "./inputs";
import { assertConversationProfileCurrent } from "./profile";
import { conversationPrompt } from "./prompt";

import { isMaisterError, type MaisterError } from "@/lib/errors";
import {
  runs,
  projectAgentConversations as threads,
  projectAgentConversationTurns as turns,
} from "@/lib/db/schema";

/** Infrastructure failures remain retryable by the command/recovery owner. */
export function isConversationAuthorityDriftError(
  error: unknown,
): error is MaisterError {
  return (
    isMaisterError(error) &&
    [
      "PRECONDITION",
      "UNAUTHORIZED",
      "UNAUTHENTICATED",
      "CONFLICT",
      "CONFIG",
      "ACCOUNT_INACTIVE",
      "PASSWORD_CHANGE_REQUIRED",
    ].includes(error.code)
  );
}

export async function turnIdentity(db: Db, runId: string) {
  const [row] = await db
    .select({
      userId: threads.ownerUserId,
      projectId: threads.projectId,
      agentId: threads.sourceAgentId,
      agentLinkId: threads.agentLinkId,
      conversationId: threads.id,
      status: runs.status,
      disposition: turns.disposition,
    })
    .from(runs)
    .innerJoin(threads, eq(threads.id, runs.agentConversationId))
    .innerJoin(
      turns,
      and(eq(turns.runId, runs.id), eq(turns.conversationId, threads.id)),
    )
    .where(
      and(
        eq(runs.id, runId),
        isNull(turns.settledAt),
        isNull(turns.stopRequestedAt),
        isNull(threads.archivedAt),
        sql`(CASE WHEN ${turns.disposition}='queued' THEN ${turns.queueDeadlineAt} ELSE ${turns.execDeadlineAt} END)>clock_timestamp()`,
      ),
    );
  if (!row) throw conversationRefusal("turn_not_active");
  const { conversationId, status, disposition, ...actor } = row;
  return { actor, conversationId, status, disposition };
}

/** Order after Run and placement locks. Recheck every source before using any retained bytes. */
export async function buildAuthorizedPrompt(
  tx: ExecutionDbTransaction,
  runId: string,
) {
  // Recovery can overlap a session create. Take its Run fence before reading
  // the thread so neither path has to upgrade a shared lock behind the other.
  await tx
    .select({ id: runs.id })
    .from(runs)
    .where(eq(runs.id, runId))
    .for("no key update");
  const current = await turnIdentity(tx, runId);
  const { actor, conversationId } = current;
  const { packets, history } = await readAuthorizedThread(tx, {
    ...actor,
    conversationId,
  });
  const latest = history.at(-1);
  const packet = packets.get(runId);
  if (!packet || latest?.runId !== runId)
    throw conversationRefusal("turn_not_active");
  const profile = await assertConversationProfileCurrent(tx, actor, {
    turnRunId: runId,
    manifest: packet.manifest,
  });
  return {
    ...current,
    profile,
    packet,
    prompt: conversationPrompt(
      profile,
      conversationEnvelope.parse(latest.requestEnvelope),
      packet,
    ),
  };
}

export async function assertConversationPromptCurrent(
  db: Db,
  runId: string,
  prompt: string,
): Promise<void> {
  await db.transaction(async (tx) => {
    const current = await buildAuthorizedPrompt(tx, runId);
    if (
      current.status !== "Running" ||
      current.disposition !== "running" ||
      current.prompt !== prompt
    )
      throw conversationRefusal("preview_mismatch");
  });
}
