import "server-only";

import type { ConversationActor } from "./access";
import type { EvidencePacket } from "./packet";
import type { EvidenceSource } from "./source";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import { and, asc, eq } from "drizzle-orm";
import pino from "pino";

import { requireConversationReader } from "./access";
import { rehydrateCompletedEvidence } from "./evidence";
import { conversationRefusal } from "./http-errors";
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

/** Check all turns, including the sources a model received but chose not to cite. */
export async function readAuthorizedThread(
  tx: ExecutionDbTransaction,
  owner: ThreadOwner,
) {
  const { conversationId, userId, projectId, agentId } = owner;
  await requireConversationReader(tx, owner);
  const [thread] = await tx
    .select()
    .from(threads)
    .where(
      and(
        eq(threads.id, conversationId),
        eq(threads.projectId, projectId),
        eq(threads.ownerUserId, userId),
        eq(threads.sourceAgentId, agentId),
      ),
    )
    .for("share");
  if (!thread) return hidden();

  const history = await tx
    .select()
    .from(turns)
    .where(eq(turns.conversationId, conversationId))
    .orderBy(asc(turns.ordinal));
  if (!history.length || history.length > 64) return hidden();
  const packets = new Map<string, EvidencePacket>();
  for (const turn of history) {
    const envelope = conversationEnvelope.safeParse(turn.requestEnvelope);
    const manifest = contextManifest.safeParse(turn.contextManifest);
    if (!envelope.success || !manifest.success) return hidden();
    const { scope } = envelope.data;
    if (scope.kind === "completed_attempt") {
      const anchor = {
        userId,
        projectId,
        agentId,
        agentLinkId: thread.agentLinkId,
        taskId: scope.taskId,
        runId: scope.runId,
      };
      packets.set(
        turn.runId,
        await rehydrateCompletedEvidence(tx, anchor, manifest.data),
      );
    } else if (
      scope.kind === "general" &&
      !envelope.data.references.length &&
      !manifest.data.sources.length &&
      !manifest.data.restrictions.length
    ) {
      packets.set(turn.runId, { sources: [], manifest: manifest.data });
    } else return hidden();
  }
  return { thread, history, packets };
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
  return db.transaction(async (tx) => {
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
  });
}
