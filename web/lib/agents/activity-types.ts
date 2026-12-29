import type { AgentRetryStrategy } from "@/lib/agents/retry-types";

export type AgentActivitySnapshot = {
  version: 1;
  agentId: string;
  displayName: string;
  definitionSha256: string;
  packageInstallId: string;
  packageName: string;
  packageVersion: string;
  packageRevision: string | null;
  /** Standalone company and installation Runs have no project agent profile. */
  skillNamespaceVersion?: 1;
  retryOrigin?: {
    sourceRunId: string;
    intentId: string;
    originalEventId: number | null;
    strategy?: AgentRetryStrategy;
  };
  comparisonScopes?: { business: string; infrastructure: string };
};

export type AgentActivityTimestampProvenance =
  "launch" | "verified_creation" | "legacy_estimate" | "migration_estimate";

export type AgentIncidentScopeKind = "business" | "infrastructure" | "unknown";
export type AgentIncidentChannel =
  | "operational_terminal"
  | "execution_failure"
  | "admission_refusal"
  | "cleanup";
