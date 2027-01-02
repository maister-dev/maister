import "server-only";

import type { ContextManifest, EvidenceWitness } from "./inputs";
import type { EvidencePacket } from "./packet";
import type { EvidenceAnchor, EvidenceItem, EvidenceSource } from "./source";

import pino from "pino";

import { conversationRefusal } from "./http-errors";
import {
  contextPacket,
  MAX_CONTEXT_BYTES,
  MAX_EVIDENCE_ITEMS,
  modelEvidence,
  projectSource,
} from "./packet";

const log = pino({
  name: "private-agent-work-evidence",
  level: process.env.LOG_LEVEL ?? "info",
});

// Only automatically expanded, independently optional material is eligible
// for narrowing. Never discard a Run, closure, result, memory or decision.
const optional: readonly EvidenceSource["kind"][] = [
  "check",
  "diff",
  "commit",
  "configuration",
  "task",
  "instructions",
  "artifact",
  "transcript",
  "tool_activity",
];

function markSubset(sources: EvidenceSource[]): EvidenceSource[] {
  return sources.map((source) =>
    source.kind === "execution_witness"
      ? { ...source, evidenceSubset: true }
      : source,
  );
}

/** Select by evidence class across Runs, then restore the original order for stable handles. */
export function selectWorkSources(
  groups: EvidenceSource[][],
): EvidenceSource[][] {
  const sources = groups.flat();
  const rows = sources.map((source) => ({
    source,
    priority: optional.indexOf(source.kind),
    bytes: Buffer.byteLength(JSON.stringify(modelEvidence(source))) + 1,
  }));

  if (
    rows.length <= MAX_EVIDENCE_ITEMS &&
    rows.reduce((sum, row) => sum + row.bytes, 1) <= MAX_CONTEXT_BYTES
  )
    return groups;

  const keep = new Set<EvidenceSource>();
  let bytes = 1;

  for (const row of rows.toSorted((a, b) => a.priority - b.priority)) {
    if (keep.size === MAX_EVIDENCE_ITEMS) {
      if (row.priority < 0)
        throw conversationRefusal("selection_limit_exceeded");
      break;
    }
    if (bytes + row.bytes > MAX_CONTEXT_BYTES) {
      if (row.priority < 0)
        throw conversationRefusal("context_budget_exceeded");
      continue;
    }
    keep.add(row.source);
    bytes += row.bytes;
  }
  log.debug(
    {
      attempts: groups.length,
      selected: keep.size,
      omitted: rows.length - keep.size,
    },
    "[FIX:PAR-01] Bounded supporting evidence",
  );

  return groups.map((group) => {
    const selected = group.filter((source) => keep.has(source));

    return selected.length === group.length ? group : markSubset(selected);
  });
}

export function packWorkEvidence(
  anchor: EvidenceAnchor,
  items: readonly EvidenceItem[],
  restrictions: readonly ContextManifest["restrictions"][number][],
  retained?: readonly EvidenceWitness[],
): EvidencePacket {
  const sources = items.map((item, index) =>
    projectSource(anchor, item, `E${index + 1}`),
  );
  let selected = sources;

  if (!retained) {
    [selected] = selectWorkSources([sources]);
  } else if (retained.some((s) => s.evidenceSubset)) {
    // Replay precisely the admitted subset. In particular, the launch reader
    // always returns configuration and instructions even when omitted.
    selected = markSubset(
      sources.filter(
        (s) =>
          !optional.includes(s.kind) ||
          retained.some(
            (w) =>
              s.kind === w.kind &&
              s.sourceId === w.sourceId &&
              s.revision === w.revision,
          ),
      ),
    );
  }

  return contextPacket(
    selected.map((source, i) => ({ ...source, handle: `E${i + 1}` })),
    [...restrictions, ...items.flatMap((item) => item.restrictions ?? [])],
  );
}
