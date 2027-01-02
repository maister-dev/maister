import "server-only";

import type { AnswerV1 } from "./answer";
import type { ConversationEnvelope, ContextManifest } from "./inputs";
import type { EvidencePacket } from "./packet";
import type { ConversationProfileActor } from "./profile";
import type { EvidenceSource } from "./source";
import type { ExecutionDbTransaction } from "@/lib/execution-host/db";

import { answerV1 } from "./answer";
import { concealUnavailable } from "./access";
import { selectedWorkPacket } from "./selected-work";
import { conversationRefusal } from "./http-errors";
import { conversationEnvelope, taskExceptionId } from "./inputs";
import { contextPacket, requireContextBudget, sourceIdentity } from "./packet";
import { reflectionContext, reflectionEvidence } from "./reflection";
import { sourceLimitations } from "./reflection-support";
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
  envelope: ConversationEnvelope,
): EvidencePacket {
  const sources: EvidenceSource[] = [];
  const local = new Map<string, string>();
  function localHandle(source: EvidenceSource) {
    const id = sourceIdentity(source);
    const previous = local.get(id);
    if (previous) return previous;
    const handle = `E${sources.length + 1}`;
    sources.push({ ...source, handle });
    local.set(id, handle);
    return handle;
  }
  for (const part of parts)
    for (const source of part.sources) localHandle(source);
  // Authorize the whole thread first. Scope both inherited text and its source
  // restrictions before applying the six-exchange limit or remapping handles.
  const exceptionId = taskExceptionId(envelope.scope);
  const included = prior.history.flatMap((turn) => {
    const { scope, question } = conversationEnvelope.parse(
      turn.requestEnvelope,
    );
    const taskId = taskExceptionId(scope);

    if (taskId && taskId !== exceptionId) return [];
    const packet = prior.packets.get(turn.runId);

    if (!packet) return unavailable();

    return [{ question, answerPayload: turn.answerPayload, packet }];
  });
  const exchanges = included
    .filter(({ answerPayload }) => answerPayload !== null)
    .slice(-6)
    .map(({ question, answerPayload, packet }) => {
      const answer = answerV1.parse(answerPayload);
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
        question,
        answer: {
          ...answer,
          facts: remap(answer.facts),
          rationale: remap(answer.rationale),
          interpretations: remap(answer.interpretations),
          suggestions: remap(answer.suggestions),
        },
      };
    });
  const restrictions = [
    ...parts,
    ...included.map(({ packet }) => packet),
  ].flatMap((p) => p.manifest.restrictions);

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
      case "completed_attempt":
      case "settled_run":
      case "run":
        parts.push(await selectedWorkPacket(tx, actor, ref, retained));
        break;
      case "task":
        parts.push(await readWorkReference(tx, actor, ref, retained?.sources));
        break;
      case "knowledge":
      case "memory":
        parts.push(await selectedKnowledge(tx, actor, ref));
        break;
      case "comparison":
        parts.push(...(await reflectionContext(tx, actor, ref, retained)));
        break;
    }
  }
  const explicitCount = retained
    ? new Set(parts.flatMap((part) => part.sources.map(sourceIdentity))).size
    : 0;
  parts.push(
    ...(await knowledgeReferences(
      tx,
      actor,
      envelope,
      explicitCount,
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
  return validateContext(tx, actor, envelope, prior, parts, retained);
}

/**
 * Each caller owns one thread in one transaction. Retained selection is independent
 * of question text. Only reuse the identical witnesses, never the prior exchanges
 * or the authorization decision for an inherited restriction.
 */
export function retainedContextReader(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
) {
  const selections = new Map<string, EvidencePacket[]>();
  return async (
    envelope: ConversationEnvelope,
    prior: PriorContext,
    retained: ContextManifest,
  ): Promise<EvidencePacket> => {
    const key = retryDigest([envelope.scope, envelope.references, retained]);
    let parts = selections.get(key);
    if (!parts) {
      parts = await readTurnContextSources(tx, actor, envelope, retained);
      selections.set(key, parts);
    }
    return validateContext(tx, actor, envelope, prior, parts, retained);
  };
}

async function validateContext(
  tx: ExecutionDbTransaction,
  actor: ConversationProfileActor,
  envelope: ConversationEnvelope,
  prior: PriorContext,
  parts: readonly EvidencePacket[],
  retained?: ContextManifest,
): Promise<EvidencePacket> {
  const packet = combineContext(parts, prior, envelope);

  if (retained && retryDigest(retained) !== retryDigest(packet.manifest))
    return unavailable();
  await authorizeSourceRestrictions(
    tx,
    { kind: "user", userId: actor.userId },
    packet.manifest.restrictions,
  ).catch(concealUnavailable);
  const limitations = sourceLimitations(envelope.scope, packet.sources);
  requireContextBudget({
    question: envelope.question,
    scope: envelope.scope.kind,
    ...(limitations.length ? { limitations } : {}),
    sources: reflectionEvidence(envelope.scope, packet.sources),
    ...(packet.exchanges?.length ? { priorExchanges: packet.exchanges } : {}),
  });
  return packet;
}
