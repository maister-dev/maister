/**
 * Pure (client- and server-safe) contracts for ADR-247 AI output repair.
 *
 * `NodeAttemptOutputRepair` holds compact, public-safe metadata persisted in
 * `node_attempts.output_repair` (<= 65,536 bytes; no raw prompt text, secrets,
 * file contents, or host paths).
 *
 * `NodeAttemptOutputRepairSnapshot` holds private/ephemeral working state in
 * `node_attempts.output_repair_snapshot` (never projected into client DTOs).
 */

export const OUTPUT_REPAIR_ENGINE_MIN = "3.18.0" as const;
export const OUTPUT_REPAIR_SCHEMA_VERSION = 1 as const;
export const OUTPUT_REPAIR_DEFAULT_MAX_TURNS = 2 as const;
export const OUTPUT_REPAIR_HARD_MAX_TURNS = 5 as const;
/** Mirrors WORKSPACE_MAX_ARTIFACTS without pulling Node builtins into client bundles. */
export const OUTPUT_REPAIR_MAX_ARTIFACTS = 13 as const;
export const OUTPUT_REPAIR_MAX_SUMMARY_CHARS = 160 as const;

export type OutputRepairStatus =
  | "pending"
  | "running"
  | "repaired"
  | "exhausted"
  | "session_unavailable"
  | "non_recoverable"
  | "cancelled";

export type OutputRepairDispatchMode =
  | "live_reuse"
  | "session_resume"
  | "fresh_fallback";

export type OutputRepairSessionUnavailablePolicy = "fail" | "new_session";
export type OutputRepairExhaustionPolicy = "fail" | "on_mismatch";

export type OutputDeficiencyCode =
  // Recoverable
  | "structured_missing"
  | "structured_malformed"
  | "structured_too_large"
  | "structured_field_missing"
  | "structured_schema_violation"
  | "routing_value_invalid"
  | "plan_review_missing"
  | "plan_review_invalid"
  | "file_missing"
  | "file_empty"
  | "file_stale_unchanged"
  | "file_disappeared"
  | "file_missing_sections"
  | "file_invalid_encoding"
  | "file_too_large"
  | "changes_missing"
  // Non-recoverable
  | "schema_unresolvable"
  | "manifest_config_invalid"
  | "file_symlink_or_escape"
  | "file_hardlink_anomaly"
  | "file_not_regular"
  | "file_changed_during_read"
  | "workspace_root_unverified"
  | "file_unreadable"
  | "evidence_storage_unavailable"
  | "workspace_fenced"
  | "context_exhausted"
  | "max_output_tokens"
  | "quality_gate_failed";

export interface OutputRepairDeficiencyRecord {
  code: OutputDeficiencyCode;
  recoverable: boolean;
  /** Compact redacted summary (<= 160 chars). */
  summary: string;
  fieldPath?: string;
  artifactId?: string;
  logicalPath?: string;
  missingSections?: string[];
  errorCode?: string;
}

export interface OutputRepairFailureSummary {
  recordedAt: string;
  errorCode: string;
  summary: string;
  deficiencies: OutputRepairDeficiencyRecord[];
  truncated?: boolean;
}

export interface OutputRepairVerifiedArtifact {
  id: string;
  path: string;
  objectId: string;
  sha256: string;
  sizeBytes: number;
  mimeType: string;
  verifiedAtRound: number;
  reusedCandidate?: boolean;
}

export interface OutputRepairRound {
  round: number;
  promptOrdinal: number;
  promptSha256: string;
  promptBytes: number;
  sessionMode: OutputRepairDispatchMode;
  workspacePreserved: true;
  authorizedAt: string;
  dispatchedAt?: string;
  completedAt?: string;
  commandId?: string;
  durationMs?: number;
  outcome?:
    | "repaired"
    | "still_deficient"
    | "non_recoverable"
    | "session_unavailable"
    | "cancelled"
    | "failed";
  deficiencies: OutputRepairDeficiencyRecord[];
  resolvedCodes?: OutputDeficiencyCode[];
  remainingCodes?: OutputDeficiencyCode[];
  verifiedArtifacts?: OutputRepairVerifiedArtifact[];
  truncated?: boolean;
}

export interface NodeAttemptOutputRepair {
  schemaVersion: 1;
  status: OutputRepairStatus;
  maxTurns: number;
  usedTurns: number;
  originalFailure: OutputRepairFailureSummary;
  rounds: OutputRepairRound[];
  disposition?: string;
}

export type NodeAttemptOutputRepairPublic = NodeAttemptOutputRepair;

export interface OutputRepairWorkspaceBaselineEntry {
  present: boolean;
  sha256: string | null;
  sizeBytes?: number;
}

export interface OutputRepairPendingPrompt {
  round: number;
  deltaText: string;
  deltaSha256: string;
  fallbackText?: string;
  fallbackSha256?: string;
}

export interface OutputRepairPendingVerification {
  commandId: string;
  mode: "baseline" | "verify";
  promptOrdinal: number;
  requestDigest: string;
  startedAt: string;
}

export interface OutputRepairRetainedStructuredOutput {
  value: unknown;
  raw?: string;
  capturedAtOrdinal: number;
  contract?: unknown;
}

export interface NodeAttemptOutputRepairSnapshot {
  schemaVersion: 1;
  validStructuredOutput?: OutputRepairRetainedStructuredOutput | null;
  workspaceFileBaseline?: Record<
    string,
    OutputRepairWorkspaceBaselineEntry
  > | null;
  pendingPrompt?: OutputRepairPendingPrompt | null;
  pendingVerification?: OutputRepairPendingVerification | null;
}

export interface EffectiveOutputRepairPolicy {
  enabled: boolean;
  maxTurns: number;
  onSessionUnavailable: OutputRepairSessionUnavailablePolicy;
  onExhaustion: OutputRepairExhaustionPolicy;
  source: "node" | "defaults" | "none";
}
