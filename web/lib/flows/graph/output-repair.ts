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

import { semverGte } from "../semver";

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

export function manifestSupportsOutputRepair(
  engineMin: string | null | undefined,
): boolean {
  return (
    typeof engineMin === "string" &&
    semverGte(engineMin, OUTPUT_REPAIR_ENGINE_MIN)
  );
}

/**
 * Returns the first ADR-247 feature declared in a manifest (requiring
 * `compat.engine_min >= "3.18.0"`), or `null` when none are present.
 * Shared between `web/lib/config.ts` and client-safe Flow Studio linters.
 */
export function firstOutputRepairFeature(manifest: {
  defaults?: { output_repair?: unknown };
  nodes?: ReadonlyArray<{
    id: string;
    type?: string;
    output?: {
      repair?: unknown;
      changes?: unknown;
      produces?: ReadonlyArray<{
        id?: string;
        allow_empty?: unknown;
        required_sections?: unknown;
        root?: unknown;
        path?: unknown;
        visual_evidence?: unknown;
      }>;
    };
    rework?: { allow_session_override?: unknown };
  }>;
}): string | null {
  if (manifest.defaults?.output_repair !== undefined) {
    return "defaults.output_repair";
  }
  for (const n of manifest.nodes ?? []) {
    if (n.output?.repair !== undefined) return `node "${n.id}" output.repair`;
    if (n.output?.changes !== undefined) return `node "${n.id}" output.changes`;
    if (n.rework?.allow_session_override !== undefined) {
      return `node "${n.id}" rework.allow_session_override`;
    }
    const isAi =
      n.type === "ai_coding" || n.type === "judge" || n.type === "orchestrator";

    for (const p of n.output?.produces ?? []) {
      const pid = p.id ?? "";

      if (p.allow_empty !== undefined) {
        return `node "${n.id}" produces "${pid}" allow_empty`;
      }
      if (p.required_sections !== undefined) {
        return `node "${n.id}" produces "${pid}" required_sections`;
      }
      if (p.root !== undefined) {
        return `node "${n.id}" produces "${pid}" root`;
      }
      if (isAi && p.path !== undefined && p.visual_evidence === undefined) {
        return `node "${n.id}" produces "${pid}" path`;
      }
    }
  }

  return null;
}

export type NodeAttemptOutputRepairPublic = NodeAttemptOutputRepair;

/**
 * Project persisted `node_attempts.output_repair` into the strictly allow-listed
 * public DTO shape, never forwarding `outputRepairSnapshot` or private fields.
 */
export function toPublicOutputRepair(
  raw: unknown,
): NodeAttemptOutputRepairPublic | null {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const value = raw as Record<string, unknown>;

  if (value.schemaVersion !== 1 || typeof value.status !== "string") {
    return null;
  }
  if (
    typeof value.maxTurns !== "number" ||
    typeof value.usedTurns !== "number" ||
    value.originalFailure === null ||
    typeof value.originalFailure !== "object" ||
    !Array.isArray(value.rounds)
  ) {
    return null;
  }

  return {
    schemaVersion: 1,
    status: value.status as OutputRepairStatus,
    maxTurns: value.maxTurns,
    usedTurns: value.usedTurns,
    originalFailure: value.originalFailure as OutputRepairFailureSummary,
    rounds: value.rounds as OutputRepairRound[],
    ...(typeof value.disposition === "string"
      ? { disposition: value.disposition }
      : {}),
  };
}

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
  disabledByCeiling?: boolean;
}

export interface OutputRepairPolicyLike {
  enabled: boolean;
  max_turns?: number;
  on_session_unavailable?: OutputRepairSessionUnavailablePolicy;
  on_exhaustion?: OutputRepairExhaustionPolicy;
}

export interface OutputRepairDeficiencyInput {
  code: OutputDeficiencyCode;
  summary: string;
  fieldPath?: string;
  artifactId?: string;
  logicalPath?: string;
  missingSections?: readonly string[];
  errorCode?: string;
}

export interface ClassifiedOutputDeficiencies {
  ok: boolean;
  /** True only when at least one deficiency exists AND every single one is recoverable. */
  recoverable: boolean;
  primaryErrorCode: string | null;
  deficiencyCodes: OutputDeficiencyCode[];
  deficiencies: OutputRepairDeficiencyRecord[];
  truncated: boolean;
}

export const OUTPUT_REPAIR_MAX_RECORDED_DEFICIENCIES = 25 as const;
const MAX_MISSING_SECTIONS = 25;
const MAX_SECTION_CHARS = 160;

export const RECOVERABLE_DEFICIENCY_CODES: ReadonlySet<OutputDeficiencyCode> =
  new Set<OutputDeficiencyCode>([
    "structured_missing",
    "structured_malformed",
    "structured_too_large",
    "structured_field_missing",
    "structured_schema_violation",
    "routing_value_invalid",
    "plan_review_missing",
    "plan_review_invalid",
    "file_missing",
    "file_empty",
    "file_stale_unchanged",
    "file_disappeared",
    "file_missing_sections",
    "file_invalid_encoding",
    "file_too_large",
    "changes_missing",
  ]);

export function isRecoverableDeficiency(code: OutputDeficiencyCode): boolean {
  return RECOVERABLE_DEFICIENCY_CODES.has(code);
}

export function terminalErrorCodeForDeficiency(
  code: OutputDeficiencyCode,
): string {
  switch (code) {
    case "structured_missing":
    case "structured_malformed":
    case "structured_too_large":
    case "structured_field_missing":
    case "structured_schema_violation":
    case "routing_value_invalid":
    case "plan_review_invalid":
    case "schema_unresolvable":
    case "manifest_config_invalid":
      return "CONFIG";
    case "evidence_storage_unavailable":
      return "EXECUTOR_UNAVAILABLE";
    case "workspace_fenced":
      return "FENCED";
    case "context_exhausted":
    case "max_output_tokens":
      return "ACP_PROTOCOL";
    default:
      return "PRECONDITION";
  }
}

export function truncateSummary(
  text: string,
  maxChars: number = OUTPUT_REPAIR_MAX_SUMMARY_CHARS,
): string {
  const singleLine = text.replace(/[\r\n\t\u0000-\u001f\u007f]+/g, " ").trim();

  if (singleLine.length <= maxChars) return singleLine;
  if (maxChars <= 1) return singleLine.slice(0, Math.max(0, maxChars));

  return `${singleLine.slice(0, maxChars - 1)}…`;
}

export function compactDeficiencyRecord(
  input: OutputRepairDeficiencyInput,
): OutputRepairDeficiencyRecord {
  const recoverable = isRecoverableDeficiency(input.code);
  const errorCode = input.errorCode ?? terminalErrorCodeForDeficiency(input.code);

  return {
    code: input.code,
    recoverable,
    summary: truncateSummary(input.summary, OUTPUT_REPAIR_MAX_SUMMARY_CHARS),
    ...(input.fieldPath ? { fieldPath: truncateSummary(input.fieldPath, 160) } : {}),
    ...(input.artifactId ? { artifactId: truncateSummary(input.artifactId, 128) } : {}),
    ...(input.logicalPath ? { logicalPath: truncateSummary(input.logicalPath, 256) } : {}),
    ...(input.missingSections && input.missingSections.length > 0
      ? {
          missingSections: input.missingSections
            .slice(0, MAX_MISSING_SECTIONS)
            .map((s) => truncateSummary(s, MAX_SECTION_CHARS)),
        }
      : {}),
    errorCode,
  };
}

function compareDeficiencies(
  a: OutputRepairDeficiencyRecord,
  b: OutputRepairDeficiencyRecord,
): number {
  // Non-recoverable entries sort first so truncation never hides an abort cause.
  if (a.recoverable !== b.recoverable) return a.recoverable ? 1 : -1;

  return (
    a.code.localeCompare(b.code) ||
    (a.artifactId ?? "").localeCompare(b.artifactId ?? "") ||
    (a.logicalPath ?? "").localeCompare(b.logicalPath ?? "") ||
    (a.fieldPath ?? "").localeCompare(b.fieldPath ?? "") ||
    a.summary.localeCompare(b.summary)
  );
}

export function classifyOutputDeficiencies(
  inputs: readonly OutputRepairDeficiencyInput[],
  opts: { maxRecorded?: number } = {},
): ClassifiedOutputDeficiencies {
  if (inputs.length === 0) {
    return {
      ok: true,
      recoverable: false,
      primaryErrorCode: null,
      deficiencyCodes: [],
      deficiencies: [],
      truncated: false,
    };
  }
  const limit = Math.max(1, opts.maxRecorded ?? OUTPUT_REPAIR_MAX_RECORDED_DEFICIENCIES);
  const compacted = inputs.map(compactDeficiencyRecord).sort(compareDeficiencies);
  const recoverable = compacted.every((d) => d.recoverable);
  const primary = compacted[0];
  const primaryErrorCode =
    primary.errorCode ?? terminalErrorCodeForDeficiency(primary.code);
  const deficiencyCodes = [...new Set(compacted.map((d) => d.code))].sort();
  const truncated = compacted.length > limit;

  return {
    ok: false,
    recoverable,
    primaryErrorCode,
    deficiencyCodes,
    deficiencies: truncated ? compacted.slice(0, limit) : compacted,
    truncated,
  };
}

export function toOriginalFailureSummary(
  classified: ClassifiedOutputDeficiencies,
  recordedAt: string,
): OutputRepairFailureSummary {
  const summary = truncateSummary(
    classified.deficiencies.map((d) => `${d.code}: ${d.summary}`).join("; "),
    OUTPUT_REPAIR_MAX_SUMMARY_CHARS,
  );

  return {
    recordedAt,
    errorCode: classified.primaryErrorCode ?? "PRECONDITION",
    summary,
    deficiencies: classified.deficiencies,
    ...(classified.truncated ? { truncated: true } : {}),
  };
}

export function classifyRoutingOutcome(input: {
  decideFrom?: string;
  outcome: string | undefined;
  transitionKeys: readonly string[];
}): OutputRepairDeficiencyRecord | null {
  if (!input.decideFrom?.startsWith("output.") || input.outcome === undefined) {
    return null;
  }
  if (input.transitionKeys.includes(input.outcome)) {
    return null;
  }
  const fieldPath = input.decideFrom.slice("output.".length);

  return compactDeficiencyRecord({
    code: "routing_value_invalid",
    fieldPath,
    summary: `routing outcome "${input.outcome}" is not in declared transitions [${input.transitionKeys.join(", ")}]`,
  });
}

export function resolveEffectiveRepairPolicy(input: {
  isAiNode: boolean;
  hasVerifiableOutput: boolean;
  nodePolicy?: OutputRepairPolicyLike;
  defaultsPolicy?: OutputRepairPolicyLike;
  envCeiling: number;
}): EffectiveOutputRepairPolicy {
  const disabled = (
    source: "node" | "defaults" | "none",
    disabledByCeiling?: boolean,
  ): EffectiveOutputRepairPolicy => ({
    enabled: false,
    maxTurns: 0,
    onSessionUnavailable: "fail",
    onExhaustion: "fail",
    source,
    ...(disabledByCeiling ? { disabledByCeiling: true } : {}),
  });

  if (!input.isAiNode) return disabled("none");

  const source: "node" | "defaults" | "none" =
    input.nodePolicy !== undefined
      ? "node"
      : input.defaultsPolicy !== undefined && input.hasVerifiableOutput
        ? "defaults"
        : "none";
  const chosen =
    source === "node"
      ? input.nodePolicy
      : source === "defaults"
        ? input.defaultsPolicy
        : undefined;

  if (!chosen || !chosen.enabled) return disabled(source);

  const ceiling = Math.max(
    0,
    Math.min(Math.floor(input.envCeiling), OUTPUT_REPAIR_HARD_MAX_TURNS),
  );
  const requested = chosen.max_turns ?? OUTPUT_REPAIR_DEFAULT_MAX_TURNS;
  const maxTurns = Math.min(requested, ceiling);

  if (maxTurns <= 0) return disabled(source, true);

  return {
    enabled: true,
    maxTurns,
    onSessionUnavailable: chosen.on_session_unavailable ?? "fail",
    onExhaustion: chosen.on_exhaustion ?? "fail",
    source,
  };
}
