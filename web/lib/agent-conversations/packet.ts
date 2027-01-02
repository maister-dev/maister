import "server-only";

import type { ContextManifest, EvidenceWitness } from "./inputs";
import type { EvidenceItem, EvidenceSource } from "./source";
import type { AnswerV1 } from "./answer";

import { createHash } from "node:crypto";

import { conversationRefusal } from "./http-errors";
import { disclosedSource } from "./source";
import { contextManifest } from "./inputs";

import { retryDigest } from "@/lib/agents/retry-digest";
import { redactUntrustedRepairText } from "@/lib/flows/graph/repair-feedback";

export type EvidencePacket = {
  manifest: ContextManifest;
  sources: EvidenceSource[];
  exchanges?: { question: string; answer: AnswerV1 }[];
};

export const MAX_EVIDENCE_ITEMS = 24;
export const MAX_CONTEXT_BYTES = 48 * 1024;

export function requireContextBudget(payload: unknown): void {
  if (Buffer.byteLength(JSON.stringify(payload), "utf8") > MAX_CONTEXT_BYTES)
    throw conversationRefusal("context_budget_exceeded");
}

export function modelEvidence(source: EvidenceSource) {
  const {
    handle,
    kind,
    recordedAt,
    truncated,
    excerpt,
    provenance,
    limitation,
    memoryEvidence,
    recordedRationale,
    rationaleStart,
  } = disclosedSource(source);
  return {
    handle,
    kind,
    ...(source.evidenceSubset ? { evidenceSubset: true } : {}),
    recordedAt,
    truncated,
    excerpt,
    provenance,
    limitation,
    memoryEvidence,
    recordedRationale,
    ...(rationaleStart !== undefined ? { rationaleStart } : {}),
  };
}

export function sourceIdentity(source: EvidenceSource): string {
  return retryDigest({ ...source, handle: "" });
}

function sourceWitness(source: EvidenceSource): EvidenceWitness {
  const { handle, kind, taskId, runId, sourceId, revision, sha256 } = source;
  return {
    handle,
    kind,
    taskId,
    runId,
    sourceId,
    revision,
    sha256,
    ...(source.evidenceSubset ? { evidenceSubset: true } : {}),
    bindingSha256: retryDigest(source),
  };
}

export function projectSource(
  { taskId, runId }: Pick<EvidenceWitness, "taskId" | "runId">,
  item: EvidenceItem,
  handle: string,
): EvidenceSource {
  const full =
    item.excerpt === null
      ? []
      : Array.from(redactUntrustedRepairText(item.excerpt));
  const excerpt = full.length === 0 ? null : full.slice(0, 2000).join("");
  return {
    handle,
    kind: item.kind,
    taskId,
    runId,
    sourceId: item.sourceId,
    revision: item.revision,
    label: item.label,
    recordedAt: item.recordedAt,
    provenance: item.provenance,
    author: item.author ?? null,
    range: item.range ?? null,
    href: item.href ?? null,
    memoryEvidence: item.memoryEvidence ?? [],
    limitation: item.limitation ?? null,
    recordedRationale: item.recordedRationale === true,
    ...(item.rationaleText
      ? {
          rationaleStart:
            full.length -
            Array.from(redactUntrustedRepairText(item.rationaleText)).length,
        }
      : {}),
    truncated: item.truncated === true || full.length > 2000,
    excerpt,
    sha256:
      excerpt === null
        ? null
        : createHash("sha256").update(excerpt, "utf8").digest("hex"),
  };
}

/** Evaluate an older attribution using its original handle and the current authorized bytes. */
export function matchesEvidenceBinding(
  witness: EvidenceWitness,
  item: EvidenceItem,
): boolean {
  return (
    witness.bindingSha256 ===
    retryDigest(projectSource(witness, item, witness.handle))
  );
}

/** Commit to attribution and source scope separately from the exact displayed text. */
export function packEvidence(
  anchor: Pick<EvidenceWitness, "taskId" | "runId">,
  items: readonly EvidenceItem[],
  restrictions: readonly ContextManifest["restrictions"][number][],
): EvidencePacket {
  if (items.length > MAX_EVIDENCE_ITEMS)
    throw conversationRefusal("selection_limit_exceeded");
  const sources = items.map((item, index) =>
    projectSource(anchor, item, `E${index + 1}`),
  );
  return contextPacket(sources, [
    ...restrictions,
    ...items.flatMap((item) => item.restrictions ?? []),
  ]);
}

export function contextPacket(
  sources: EvidenceSource[],
  restrictions: readonly ContextManifest["restrictions"][number][],
): EvidencePacket {
  if (sources.length > MAX_EVIDENCE_ITEMS)
    throw conversationRefusal("selection_limit_exceeded");
  const dependencies = new Map(restrictions.map((r) => [retryDigest(r), r]));
  if (dependencies.size > 128)
    throw conversationRefusal("context_budget_exceeded");
  const manifest = contextManifest.parse({
    version: 1,
    sources: sources.map(sourceWitness),
    restrictions: [...dependencies.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, value]) => value),
  });
  requireContextBudget(sources.map(modelEvidence));
  return { sources, manifest };
}
