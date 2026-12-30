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
