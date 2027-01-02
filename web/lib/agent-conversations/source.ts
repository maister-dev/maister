import type { ContextManifest, EvidenceWitness } from "./inputs";

export type EvidenceAnchor = Readonly<{
  userId: string;
  projectId: string;
  agentId: string;
  agentLinkId: string;
  taskId: string;
  runId: string;
}>;

export type MemoryEvidence =
  "available" | "injected" | "consulted" | "applied" | "unknown";

/** Internal, authorized material. Only the turn-local handle is exposed to a model. */
export type EvidenceItem = Readonly<{
  kind: EvidenceWitness["kind"];
  sourceId: string;
  revision: string | null;
  recordedAt: string | null;
  label: string;
  excerpt: string | null;
  provenance: string;
  author?: string | null;
  range?: string | null;
  href?: string | null;
  limitation?: string | null;
  memoryEvidence?: MemoryEvidence[];
  restrictions?: ContextManifest["restrictions"];
  truncated?: boolean;
  recordedRationale?: boolean;
  rationaleText?: string;
}>;

export type EvidenceSource = EvidenceWitness & {
  label: string;
  excerpt: string | null;
  provenance: string;
  author: string | null;
  recordedAt: string | null;
  truncated: boolean;
  range: string | null;
  href: string | null;
  limitation: string | null;
  memoryEvidence: MemoryEvidence[];
  recordedRationale: boolean;
  rationaleStart?: number;
};

/** Normalize legacy search receipts only after checking their immutable binding. */
export function disclosedSource(source: EvidenceSource): EvidenceSource {
  if (source.limitation !== "snippet_only") return source;

  return {
    ...source,
    label: "memory_search_hit",
    memoryEvidence: source.memoryEvidence.filter(
      (state) => state === "available" || state === "injected",
    ),
  };
}

function privateSource(kind: EvidenceSource["kind"]): boolean {
  return kind === "human_answer" || kind === "transcript" || kind === "tool_activity";
}

/** Instruction provenance can be cited without granting permission to copy the text. */
export function canReferenceChangeSource(source: EvidenceSource): boolean {
  return Boolean(source.excerpt?.trim()) && !privateSource(source.kind);
}

export function isProtectedExcerpt(source: EvidenceSource): boolean {
  return source.kind === "instructions" || privateSource(source.kind);
}
