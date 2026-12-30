import "server-only";

import type { ContextManifest } from "./inputs";
import type { EvidencePacket } from "./packet";
import type { ConversationProfileActor } from "./profile";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { sql } from "drizzle-orm";

import { concealUnavailable } from "./access";
import { completedPacket } from "./evidence";
import { conversationRefusal } from "./http-errors";
import { contextPacket } from "./packet";
import { readWorkReference } from "./work-reference";

type Selection = {
  kind: "completed_attempt" | "run" | "settled_run";
  taskId: string;
  runId: string;
};

/** Resolve the original attachment only for explicit work evidence. It cannot authorize a
 * conversation, a provider call, a current vault or a previous discussion. */
export async function selectedWorkPacket(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  ref: Selection,
  retained?: ContextManifest,
): Promise<EvidencePacket> {
  const { taskId, runId } = ref;
  const {
    rows: [run],
  } = await tx.execute<{ attachment: string | null }>(sql`
    SELECT COALESCE(r.execution_witness->>'attachmentId',r.agent_link_id) AS attachment
    FROM runs r WHERE r.id=${runId} AND r.project_id=${actor.projectId}
      AND r.source_agent_id=${actor.agentId} AND r.agent_conversation_id IS NULL
      AND (r.agent_link_id IS NULL OR r.execution_witness->>'attachmentId' IS NULL
        OR r.execution_witness->>'attachmentId'=r.agent_link_id)
    FOR SHARE OF r NOWAIT`);
  if (!run?.attachment)
    throw conversationRefusal("conversation_resource_not_found");
  const historical = { ...actor, agentLinkId: run.attachment };
  const witnesses = retained && {
    ...retained,
    sources: retained.sources.filter(
      (source) => source.taskId === taskId && source.runId === runId,
    ),
  };
  const packet = await (
    ref.kind === "completed_attempt"
      ? completedPacket(tx, { ...historical, taskId, runId }, witnesses)
      : readWorkReference(
          tx,
          historical,
          { kind: ref.kind, taskId, runId },
          witnesses?.sources,
        )
  ).catch(concealUnavailable);
  if (actor.agentLinkId === run.attachment) return packet;

  // A replacement may discuss a shared Run, but must never borrow the previous link's memory authority.
  if (
    packet.manifest.restrictions.some(
      (source) =>
        source.kind === "agent_vault_revision_v1" ||
        source.kind === "agent_memory",
    )
  )
    throw conversationRefusal("conversation_resource_not_found");

  return contextPacket(
    packet.sources.map((source) =>
      source.kind === "execution_witness"
        ? { ...source, limitation: "historical_attachment_changed" }
        : source,
    ),
    packet.manifest.restrictions,
  );
}
