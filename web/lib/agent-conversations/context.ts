import "server-only";

import type { AnswerV1 } from "./answer";
import type { ConversationEnvelope, ContextManifest } from "./inputs";
import type { EvidencePacket } from "./packet";
import type { ConversationProfileActor } from "./profile";
import type { EvidenceSource } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { answerV1 } from "./answer";
import { concealUnavailable } from "./access";
import { completedPacket } from "./evidence";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope } from "./inputs";
import { contextPacket, modelEvidence, requireContextBudget } from "./packet";
import { readWorkReference } from "./work-reference";
import { knowledgeReferences, selectedKnowledge } from "./knowledge-context";

import { retryDigest } from "@/lib/agents/retry-digest";
import { authorizeSourceRestrictions } from "@/lib/brain/knowledge-restrictions";

type PriorTurn = {
  runId: string;
  requestEnvelope: unknown;
  answerPayload: unknown;
};
export type PriorContext = {
  history: readonly PriorTurn[];
  packets: Map<string, EvidencePacket>;
};

function unavailable(): never {
  throw conversationRefusal("conversation_resource_not_found");
}

function combineContext(
  parts: readonly EvidencePacket[],
  prior: PriorContext,
): EvidencePacket {
  const sources: EvidenceSource[] = [];
  const local = new Map<string, string>();
  function localHandle(source: EvidenceSource) {
    const id = retryDigest({ ...source, handle: "" });
    const previous = local.get(id);
    if (previous) return previous;
    const handle = `E${sources.length + 1}`;
    sources.push({ ...source, handle });
    local.set(id, handle);
    return handle;
  }
  for (const part of parts)
    for (const source of part.sources) localHandle(source);
  const exchanges = prior.history
    .filter((turn) => turn.answerPayload !== null)
    .slice(-6)
    .map((turn) => {
      const answer = answerV1.parse(turn.answerPayload);
      const packet = prior.packets.get(turn.runId);
      if (!packet) return unavailable();
      const remap = (claims: AnswerV1["facts"]) =>
        claims.map((claim) => ({
          ...claim,
          citations: claim.citations.map((ref) => {
            const source = packet.sources.find((s) => s.handle === ref.handle);
            if (!source) return unavailable();
            return { ...ref, handle: localHandle(source) };
          }),
        }));
      return {
        question: conversationEnvelope.parse(turn.requestEnvelope).question,
        answer: {
          ...answer,
          facts: remap(answer.facts),
          rationale: remap(answer.rationale),
          interpretations: remap(answer.interpretations),
          suggestions: remap(answer.suggestions),
        },
      };
    });
  const restrictions = [...parts, ...prior.packets.values()].flatMap(
    (p) => p.manifest.restrictions,
  );
  return { ...contextPacket(sources, restrictions), exchanges };
}

export async function readTurnContextSources(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  envelope: ConversationEnvelope,
  retained?: ContextManifest,
  ambientDefault?: boolean | null,
): Promise<EvidencePacket[]> {
  const parts: EvidencePacket[] = [];
  for (const ref of [envelope.scope, ...envelope.references]) {
    switch (ref.kind) {
      case "general":
        break;
      case "completed_attempt": {
        const witnesses = retained
          ? {
              ...retained,
              sources: retained.sources.filter(
                (s) => s.taskId === ref.taskId && s.runId === ref.runId,
              ),
            }
          : undefined;
        parts.push(
          await completedPacket(tx, { ...actor, ...ref }, witnesses).catch(
            concealUnavailable,
          ),
        );
        break;
      }
      case "task":
      case "settled_run":
      case "run":
        parts.push(await readWorkReference(tx, actor, ref, retained?.sources));
        break;
      case "knowledge":
      case "memory":
        parts.push(await selectedKnowledge(tx, actor, ref));
        break;
      case "comparison":
        throw conversationRefusal("unsupported_scope");
    }
  }
  parts.push(
    ...(await knowledgeReferences(
      tx,
      actor,
      envelope,
      retained,
      ambientDefault,
    )),
  );
  return parts;
}

export async function assembleTurnContext(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  envelope: ConversationEnvelope,
  prior: PriorContext,
  retained?: ContextManifest,
  ambientDefault?: boolean | null,
): Promise<EvidencePacket> {
  const parts = await readTurnContextSources(
    tx,
    actor,
    envelope,
    retained,
    ambientDefault,
  );
  const packet = combineContext(parts, prior);
  if (retained && retryDigest(retained) !== retryDigest(packet.manifest))
    return unavailable();
  await authorizeSourceRestrictions(
    tx,
    { kind: "user", userId: actor.userId },
    packet.manifest.restrictions,
  ).catch(concealUnavailable);
  requireContextBudget({
    question: envelope.question,
    scope: envelope.scope.kind,
    sources: packet.sources.map(modelEvidence),
    ...(packet.exchanges?.length ? { priorExchanges: packet.exchanges } : {}),
  });
  return packet;
}
