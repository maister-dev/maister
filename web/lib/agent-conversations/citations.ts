import "server-only";

import type { ConversationActor } from "./access";
import type { EvidencePacket } from "./packet";
import type { EvidenceSource } from "./source";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, asc, eq } from "drizzle-orm";
import pino from "pino";

import { requireConversationReader } from "./access";
import { assembleTurnContext } from "./context";
import { conversationRefusal } from "./http-errors";
import { retrySourceContention } from "./retry-contention";
import {
  contextManifest,
  conversationEnvelope,
  evidenceHandle,
} from "./inputs";

import {
  projectAgentConversations as threads,
  projectAgentConversationTurns as turns,
} from "@/lib/db/schema";

const log = pino({
  name: "private-agent-source",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ThreadOwner = ConversationActor & { conversationId: string };
export type TurnSourceRequest = ThreadOwner & {
  turnId: string;
  handle: string;
};

function hidden(): never {
  log.warn({ reason: "unavailable" }, "Withheld private conversation source");
  throw conversationRefusal("conversation_resource_not_found");
}

export function ownedThreads(actor: ConversationActor) {
  return and(
    eq(threads.projectId, actor.projectId),
    eq(threads.ownerUserId, actor.userId),
    eq(threads.sourceAgentId, actor.agentId),
  );
}

export async function requireOwnedThread(
  db: Db,
  owner: ThreadOwner,
): Promise<void> {
  await requireConversationReader(db, owner);
  const [thread] = await db
    .select({ id: threads.id })
    .from(threads)
    .where(and(ownedThreads(owner), eq(threads.id, owner.conversationId)))
    .limit(1);
  if (!thread) return hidden();
}

export async function readAuthorizedThread(
  tx: ExecutionDbTransaction,
  owner: ThreadOwner,
) {
  const authorize = await threadReader(tx, owner);
  const [thread] = await tx
    .select()
    .from(threads)
    .where(and(ownedThreads(owner), eq(threads.id, owner.conversationId)))
    .for("share");
  if (!thread) return hidden();
  const history = await tx
    .select()
    .from(turns)
    .where(eq(turns.conversationId, thread.id))
    .orderBy(asc(turns.ordinal));
  return authorize(thread, history);
}

/** Check reader authority once per transaction and every source of each owned history. */
export async function threadReader(
  tx: ExecutionDbTransaction,
  actor: ConversationActor,
) {
  await requireConversationReader(tx, actor);
  const { userId, projectId, agentId } = actor;
  return async (
    thread: typeof threads.$inferSelect,
    history: (typeof turns.$inferSelect)[],
  ) => {
    if (
      thread.ownerUserId !== userId ||
      thread.projectId !== projectId ||
      thread.sourceAgentId !== agentId ||
      history.some((row) => row.conversationId !== thread.id)
    )
      return hidden();
    if (!history.length || history.length > 64) return hidden();
    const packets = new Map<string, EvidencePacket>();
    for (const turn of history) {
      const envelope = conversationEnvelope.safeParse(turn.requestEnvelope);
      const manifest = contextManifest.safeParse(turn.contextManifest);
      if (!envelope.success || !manifest.success) return hidden();
      const prior = { history: history.slice(0, packets.size), packets };
      const packet = await assembleTurnContext(
        tx,
        { userId, projectId, agentId, agentLinkId: thread.agentLinkId },
        envelope.data,
        prior,
        manifest.data,
      );
      packets.set(turn.runId, packet);
    }
    return { thread, history, packets };
  };
}

function sourceDto(source: EvidenceSource) {
  const {
    handle,
    kind,
    label,
    taskId,
    runId,
    revision,
    recordedAt,
    truncated,
    excerpt,
    sha256,
    range,
    author,
    provenance,
    memoryEvidence,
    limitation,
    href,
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
    excerpt,
    sha256,
    range,
    author,
    provenance,
    memoryEvidence,
    limitation,
    href,
  };
}

export async function readTurnSource(db: Db, input: TurnSourceRequest) {
  return retrySourceContention(() =>
    db.transaction(async (tx) => {
      const { packets } = await readAuthorizedThread(tx, input);
      const handle = evidenceHandle.safeParse(input.handle);
      if (!handle.success) return hidden();
      const source = packets
        .get(input.turnId)
        ?.sources.find((s) => s.handle === handle.data);
      if (!source) return hidden();
      log.debug(
        { kind: source.kind, truncated: source.truncated },
        "Resolved exact private source",
      );
      return sourceDto(source);
    }),
  );
}
