import "server-only";

import type { ContextManifest } from "./inputs";
import type { EvidencePacket } from "./packet";
import type { EvidenceAnchor, EvidenceItem } from "./source";
import type { Db, ExecutionDbTransaction } from "@/lib/execution-host/db";

import pino from "pino";

import { authorizeCompletedAttempt, concealUnavailable } from "./access";
import { decisionEvidence } from "./decision-evidence";
import { executionEvidence } from "./execution-evidence";
import { conversationRefusal } from "./http-errors";
import { memoryEvidence } from "./memory-evidence";
import { packWorkEvidence } from "./work-packet";
import { resultEvidence } from "./result-evidence";
import { retrospectiveEvidence } from "./retrospective-evidence";

import { retryDigest } from "@/lib/agents/retry-digest";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";

const log = pino({
  name: "private-agent-evidence",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function completedPacket(
  tx: ExecutionDbTransaction,
  anchor: EvidenceAnchor,
  manifest?: ContextManifest,
): Promise<EvidencePacket> {
  const selected = manifest?.sources;
  const activityId =
    selected?.find((s) => s.kind === "delivery")?.sourceId ?? null;
  if (selected && !activityId)
    throw conversationRefusal("conversation_resource_not_found");
  const { closure, restrictions } = await authorizeCompletedAttempt(
    tx,
    anchor,
    activityId,
  );

  const items: EvidenceItem[] = [
    ...(await executionEvidence(tx, anchor)),
    {
      kind: "delivery",
      label: "closure",
      recordedAt: closure.recordedAt,
      sourceId: closure.activityId,
      revision: null,
      author: closure.author,
      provenance: "task_completed",
      excerpt: JSON.stringify({
        cause: closure.cause,
        actorType: closure.actorType,
        acceptedRevision: closure.resultRevision,
      }),
    },
    ...(await resultEvidence(tx, anchor, closure)),
    ...(await decisionEvidence(
      tx,
      anchor,
      selected?.filter((s) =>
        ["human_answer", "review", "correction", "decision"].includes(s.kind),
      ),
    )),
    ...(await retrospectiveEvidence(tx, anchor, selected)),
    ...(await memoryEvidence(
      tx,
      anchor,
      selected?.filter((s) => s.kind === "memory"),
      closure,
    )),
  ];

  const packet = packWorkEvidence(anchor, items, restrictions, selected);
  await authorizeSourceRestrictions(
    tx,
    { kind: "user", userId: anchor.userId },
    packet.manifest.restrictions,
  );
  log.debug(
    {
      sourceClasses: items.map((item) => item.kind),
      truncated: packet.sources.some((item) => item.truncated),
    },
    "Resolved authorized historical sources",
  );
  return packet;
}

export function assembleCompletedEvidence(
  db: Db,
  anchor: EvidenceAnchor,
): Promise<EvidencePacket> {
  return db
    .transaction((tx) => completedPacket(tx, anchor))
    .catch(concealUnavailable);
}

export function rehydrateCompletedEvidence(
  db: Db,
  anchor: EvidenceAnchor,
  manifest: ContextManifest,
): Promise<EvidencePacket> {
  return db
    .transaction(async (tx) => {
      const packet = await completedPacket(tx, anchor, manifest);
      if (retryDigest(manifest) !== retryDigest(packet.manifest))
        throw conversationRefusal("conversation_resource_not_found");
      return packet;
    })
    .catch(concealUnavailable);
}
