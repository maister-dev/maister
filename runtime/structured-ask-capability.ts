import { EXECUTION_HOST_KEY_PATTERN } from "./execution-host-address.ts";
import { IsolationCapabilitySchema, type IsolationCapability } from "./execution-isolation.ts";
import {
  OperationalWorkspaceCapabilitySchema,
  type OperationalWorkspaceCapability,
} from "./operational-workspace.ts";

export type { OperationalWorkspaceCapability };

/** An operator pins the actual ACP adapter and model that passed the file-reading receipt. */
export const STRUCTURED_ASK_FILE_RUNNER =
  /^(?:claude|codex|gemini|opencode|mimo|agy):[A-Za-z0-9][A-Za-z0-9_.:/-]{0,127}$/u;

export const STRUCTURED_ASK_FILE_RUNNER_MIN = 1;
export const STRUCTURED_ASK_FILE_RUNNER_MAX = 20;

export const EXECUTION_HOST_DATA_PLANE_VERSION =
  "execution-host-data-plane.v1" as const;

export const EXECUTION_HOST_CAPABILITY_LIMITS = {
  maxEventBytes: 1_048_576,
  maxObjectBytes: 26_214_400,
  maxReplayBatch: 500,
} as const;

export const CAPABILITY_EVIDENCE_VERSION = 1 as const;

export type ExecutionHostCapabilityLimits = {
  maxEventBytes: typeof EXECUTION_HOST_CAPABILITY_LIMITS.maxEventBytes;
  maxObjectBytes: typeof EXECUTION_HOST_CAPABILITY_LIMITS.maxObjectBytes;
  maxReplayBatch: typeof EXECUTION_HOST_CAPABILITY_LIMITS.maxReplayBatch;
};

export type ExecutionHostCapabilitiesWire = {
  dataPlaneVersion: typeof EXECUTION_HOST_DATA_PLANE_VERSION;
  hostKey?: string;
  bootId?: string;
  storeId?: string;
  workspaceProtocol?: [1];
  conversationWorkspace?: 1;
  workspaceSyncResolver?: 1;
  workspaceGitRecovery?: 1;
  workspaceBranchUpdate?: 1;
  operationalWorkspace?: OperationalWorkspaceCapability;
  isolation?: IsolationCapability;
  workspaceOutputVerification?: 1;
  multiWindowUploadV2?: boolean;
  workspaceFileRefV1?: boolean;
  eventStream: boolean;
  asyncPrompt: boolean;
  runtimeObjects: boolean;
  structuredAskMediaVersion?: 2;
  structuredAskFileRunners?: string[];
  limits: ExecutionHostCapabilityLimits;
};

export type CapabilityEvidenceEnvelope = {
  evidenceVersion: typeof CAPABILITY_EVIDENCE_VERSION;
  sourceMode: "direct" | "outbound";
  bootId: string;
  storeId?: string | null;
  observationId?: string | null;
  deliveryGeneration?: string | null;
  credentialGeneration?: string | number | null;
  sessionId?: string | null;
  mode?: "wss" | "httpsPoll" | null;
  effectiveProfileDigest?: string | null;
  observedAt: string;
};

const ALLOWED_CAPABILITY_KEYS = new Set([
  "dataPlaneVersion",
  "hostKey",
  "bootId",
  "storeId",
  "workspaceProtocol",
  "conversationWorkspace",
  "workspaceSyncResolver",
  "workspaceGitRecovery",
  "workspaceBranchUpdate",
  "operationalWorkspace",
  "isolation",
  "workspaceOutputVerification",
  "multiWindowUploadV2",
  "workspaceFileRefV1",
  "eventStream",
  "asyncPrompt",
  "runtimeObjects",
  "structuredAskMediaVersion",
  "structuredAskFileRunners",
  "limits",
]);

const ALLOWED_LIMIT_KEYS = new Set([
  "maxEventBytes",
  "maxObjectBytes",
  "maxReplayBatch",
]);

const ALLOWED_CAPABILITY_EVIDENCE_KEYS = new Set([
  "evidenceVersion",
  "sourceMode",
  "bootId",
  "storeId",
  "observationId",
  "deliveryGeneration",
  "credentialGeneration",
  "sessionId",
  "mode",
  "effectiveProfileDigest",
  "observedAt",
]);

const IDENTITY_TOKEN_RE = /^[A-Za-z0-9_-]{1,128}$/u;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Parse comma-separated `MAISTER_STRUCTURED_ASK_FILE_RUNNERS` fail-closed.
 * Never throws and never embeds raw env values in the returned reason.
 */
export function parseStructuredAskFileRunnersEnv(
  raw: string | undefined,
):
  | { ok: true; runners: string[] | undefined }
  | { ok: false; reason: string } {
  if (raw === undefined) return { ok: true, runners: undefined };
  const trimmed = raw.trim();

  if (trimmed.length === 0) return { ok: true, runners: undefined };

  const parts = trimmed.split(",").map((entry) => entry.trim());

  if (
    parts.length < STRUCTURED_ASK_FILE_RUNNER_MIN ||
    parts.length > STRUCTURED_ASK_FILE_RUNNER_MAX
  ) {
    return { ok: false, reason: "structured_ask_runners_count_out_of_range" };
  }

  const seen = new Set<string>();

  for (const runner of parts) {
    if (!STRUCTURED_ASK_FILE_RUNNER.test(runner)) {
      return { ok: false, reason: "structured_ask_runner_format_invalid" };
    }
    if (seen.has(runner)) {
      return { ok: false, reason: "structured_ask_runner_duplicate" };
    }
    seen.add(runner);
  }

  return { ok: true, runners: parts };
}

/**
 * Validate the coupled `(structuredAskMediaVersion, structuredAskFileRunners)` tuple.
 * Both must be absent together, or version === 2 paired with 1..20 unique valid `adapter:model` entries.
 */
export function parseStructuredAskTuple(
  version: unknown,
  runners: unknown,
):
  | {
      ok: true;
      structuredAskMediaVersion?: 2;
      structuredAskFileRunners?: string[];
    }
  | { ok: false; reason: string } {
  if (version === undefined && runners === undefined) {
    return { ok: true };
  }
  if (version !== 2) {
    return { ok: false, reason: "structured_ask_media_version_invalid" };
  }
  if (!Array.isArray(runners)) {
    return { ok: false, reason: "structured_ask_runners_missing" };
  }
  if (
    runners.length < STRUCTURED_ASK_FILE_RUNNER_MIN ||
    runners.length > STRUCTURED_ASK_FILE_RUNNER_MAX
  ) {
    return { ok: false, reason: "structured_ask_runners_count_out_of_range" };
  }

  const seen = new Set<string>();
  const validated: string[] = [];

  for (const item of runners) {
    if (typeof item !== "string" || !STRUCTURED_ASK_FILE_RUNNER.test(item)) {
      return { ok: false, reason: "structured_ask_runner_format_invalid" };
    }
    if (seen.has(item)) {
      return { ok: false, reason: "structured_ask_runner_duplicate" };
    }
    seen.add(item);
    validated.push(item);
  }

  return {
    ok: true,
    structuredAskMediaVersion: 2,
    structuredAskFileRunners: validated,
  };
}

/**
 * Single authoritative parser for `/capabilities` payloads across supervisor,
 * Web client, registrar, and outbound read-authority.
 */
export function parseExecutionHostCapabilities(
  raw: unknown,
):
  | { ok: true; value: ExecutionHostCapabilitiesWire }
  | { ok: false; reason: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, reason: "capabilities_not_object" };
  }
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CAPABILITY_KEYS.has(key)) {
      return { ok: false, reason: "capabilities_unknown_field" };
    }
  }
  if (raw.dataPlaneVersion !== EXECUTION_HOST_DATA_PLANE_VERSION) {
    return { ok: false, reason: "capabilities_data_plane_version_invalid" };
  }
  if (
    typeof raw.eventStream !== "boolean" ||
    typeof raw.asyncPrompt !== "boolean" ||
    typeof raw.runtimeObjects !== "boolean"
  ) {
    return { ok: false, reason: "capabilities_flags_invalid" };
  }

  for (const idField of ["hostKey", "bootId", "storeId"] as const) {
    const val = raw[idField];
    const pattern =
      idField === "hostKey" ? EXECUTION_HOST_KEY_PATTERN : IDENTITY_TOKEN_RE;

    if (val !== undefined && (typeof val !== "string" || !pattern.test(val))) {
      return { ok: false, reason: `capabilities_${idField}_invalid` };
    }
  }

  if (
    raw.multiWindowUploadV2 !== undefined ||
    raw.workspaceFileRefV1 !== undefined ||
    raw.workspaceGitRecovery !== undefined ||
    raw.workspaceBranchUpdate !== undefined ||
    raw.operationalWorkspace !== undefined ||
    raw.isolation !== undefined ||
    raw.conversationWorkspace !== undefined ||
    raw.workspaceOutputVerification !== undefined ||
    raw.hostKey !== undefined ||
    raw.bootId !== undefined ||
    raw.storeId !== undefined
  ) {
    if (
      raw.hostKey === undefined ||
      raw.bootId === undefined ||
      raw.storeId === undefined
    ) {
      return { ok: false, reason: "capabilities_identity_incomplete" };
    }
  }

  if (raw.conversationWorkspace !== undefined && raw.conversationWorkspace !== 1)
    return { ok: false, reason: "capabilities_conversation_workspace_invalid" };
  if (raw.workspaceProtocol !== undefined) {
    if (
      !Array.isArray(raw.workspaceProtocol) ||
      raw.workspaceProtocol.length !== 1 ||
      raw.workspaceProtocol[0] !== 1
    ) {
      return { ok: false, reason: "capabilities_workspace_protocol_invalid" };
    }
  }
  if (
    raw.workspaceGitRecovery !== undefined &&
    (raw.workspaceGitRecovery !== 1 || !raw.workspaceProtocol)
  )
    return { ok: false, reason: "capabilities_workspace_git_recovery_invalid" };
  if (
    raw.workspaceBranchUpdate !== undefined &&
    (raw.workspaceBranchUpdate !== 1 || !raw.workspaceProtocol)
  )
    return { ok: false, reason: "capabilities_workspace_branch_update_invalid" };
  let isolation: IsolationCapability | undefined;
  if (raw.isolation !== undefined) {
    const result = IsolationCapabilitySchema.safeParse(raw.isolation);
    if (!result.success ||
        result.data.hostKey !== raw.hostKey ||
        result.data.storeId !== raw.storeId ||
        result.data.bootId !== raw.bootId)
      return { ok: false, reason: "capabilities_isolation_invalid" };
    isolation = result.data;
  }
  let operationalWorkspace: OperationalWorkspaceCapability | undefined;
  if (raw.operationalWorkspace !== undefined) {
    const parsedOp = OperationalWorkspaceCapabilitySchema.safeParse(
      raw.operationalWorkspace,
    );
    if (!parsedOp.success || !raw.workspaceProtocol) {
      return {
        ok: false,
        reason: "capabilities_operational_workspace_invalid",
      };
    }
    operationalWorkspace = parsedOp.data;
  }
  if (
    raw.workspaceSyncResolver !== undefined &&
    raw.workspaceSyncResolver !== 1
  ) {
    return { ok: false, reason: "capabilities_workspace_sync_resolver_invalid" };
  }
  if (
    raw.workspaceOutputVerification !== undefined &&
    raw.workspaceOutputVerification !== 1
  ) {
    return {
      ok: false,
      reason: "capabilities_workspace_output_verification_invalid",
    };
  }
  if (
    raw.multiWindowUploadV2 !== undefined &&
    typeof raw.multiWindowUploadV2 !== "boolean"
  ) {
    return { ok: false, reason: "capabilities_multi_window_flag_invalid" };
  }
  if (
    raw.workspaceFileRefV1 !== undefined &&
    typeof raw.workspaceFileRefV1 !== "boolean"
  ) {
    return { ok: false, reason: "capabilities_workspace_file_ref_flag_invalid" };
  }

  if (!isPlainObject(raw.limits)) {
    return { ok: false, reason: "capabilities_limits_invalid" };
  }
  for (const key of Object.keys(raw.limits)) {
    if (!ALLOWED_LIMIT_KEYS.has(key)) {
      return { ok: false, reason: "capabilities_limits_unknown_field" };
    }
  }
  if (
    raw.limits.maxEventBytes !== EXECUTION_HOST_CAPABILITY_LIMITS.maxEventBytes ||
    raw.limits.maxObjectBytes !==
      EXECUTION_HOST_CAPABILITY_LIMITS.maxObjectBytes ||
    raw.limits.maxReplayBatch !==
      EXECUTION_HOST_CAPABILITY_LIMITS.maxReplayBatch
  ) {
    return { ok: false, reason: "capabilities_limits_mismatch" };
  }

  const tuple = parseStructuredAskTuple(
    raw.structuredAskMediaVersion,
    raw.structuredAskFileRunners,
  );

  if (!tuple.ok) return tuple;

  const value: ExecutionHostCapabilitiesWire = {
    dataPlaneVersion: EXECUTION_HOST_DATA_PLANE_VERSION,
    ...(raw.hostKey !== undefined ? { hostKey: raw.hostKey as string } : {}),
    ...(raw.bootId !== undefined ? { bootId: raw.bootId as string } : {}),
    ...(raw.storeId !== undefined ? { storeId: raw.storeId as string } : {}),
    ...(raw.conversationWorkspace === 1 ? { conversationWorkspace: 1 as const } : {}),
    ...(raw.workspaceProtocol !== undefined
      ? { workspaceProtocol: [1] as [1] }
      : {}),
    ...(raw.workspaceGitRecovery === 1
      ? { workspaceGitRecovery: 1 as const }
      : {}),
    ...(raw.workspaceBranchUpdate === 1
      ? { workspaceBranchUpdate: 1 as const }
      : {}),
    ...(operationalWorkspace ? { operationalWorkspace } : {}),
    ...(isolation ? { isolation } : {}),
    ...(raw.workspaceSyncResolver !== undefined
      ? { workspaceSyncResolver: 1 as const }
      : {}),
    ...(raw.workspaceOutputVerification === 1
      ? { workspaceOutputVerification: 1 as const }
      : {}),
    ...(raw.multiWindowUploadV2 !== undefined
      ? { multiWindowUploadV2: raw.multiWindowUploadV2 as boolean }
      : {}),
    ...(raw.workspaceFileRefV1 !== undefined
      ? { workspaceFileRefV1: raw.workspaceFileRefV1 as boolean }
      : {}),
    eventStream: raw.eventStream,
    asyncPrompt: raw.asyncPrompt,
    runtimeObjects: raw.runtimeObjects,
    ...(tuple.structuredAskMediaVersion === 2 && tuple.structuredAskFileRunners
      ? {
          structuredAskMediaVersion: 2 as const,
          structuredAskFileRunners: tuple.structuredAskFileRunners,
        }
      : {}),
    limits: {
      maxEventBytes: EXECUTION_HOST_CAPABILITY_LIMITS.maxEventBytes,
      maxObjectBytes: EXECUTION_HOST_CAPABILITY_LIMITS.maxObjectBytes,
      maxReplayBatch: EXECUTION_HOST_CAPABILITY_LIMITS.maxReplayBatch,
    },
  };

  return { ok: true, value };
}

export function parseCapabilityEvidenceEnvelope(
  raw: unknown,
): CapabilityEvidenceEnvelope | null {
  if (!isPlainObject(raw)) return null;
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_CAPABILITY_EVIDENCE_KEYS.has(key)) return null;
  }
  if (raw.evidenceVersion !== CAPABILITY_EVIDENCE_VERSION) return null;
  if (raw.sourceMode !== "direct" && raw.sourceMode !== "outbound") return null;
  if (typeof raw.bootId !== "string" || !IDENTITY_TOKEN_RE.test(raw.bootId)) {
    return null;
  }
  if (typeof raw.observedAt !== "string" || Number.isNaN(Date.parse(raw.observedAt))) {
    return null;
  }
  const optionalNullableString = (val: unknown): string | null | undefined => {
    if (val === undefined || val === null) return val;
    return typeof val === "string" && val.length > 0 && val.length <= 128
      ? val
      : undefined;
  };
  const storeId = optionalNullableString(raw.storeId);
  const observationId = optionalNullableString(raw.observationId);
  const deliveryGeneration = optionalNullableString(raw.deliveryGeneration);
  const sessionId = optionalNullableString(raw.sessionId);
  const effectiveProfileDigest = optionalNullableString(
    raw.effectiveProfileDigest,
  );
  if (
    (raw.storeId !== undefined && storeId === undefined) ||
    (raw.observationId !== undefined && observationId === undefined) ||
    (raw.deliveryGeneration !== undefined && deliveryGeneration === undefined) ||
    (raw.sessionId !== undefined && sessionId === undefined) ||
    (raw.effectiveProfileDigest !== undefined &&
      effectiveProfileDigest === undefined)
  ) {
    return null;
  }
  const credentialGeneration =
    raw.credentialGeneration === undefined || raw.credentialGeneration === null
      ? raw.credentialGeneration
      : typeof raw.credentialGeneration === "number" &&
          Number.isSafeInteger(raw.credentialGeneration) &&
          raw.credentialGeneration >= 0
        ? raw.credentialGeneration
        : typeof raw.credentialGeneration === "string" &&
            /^[0-9]{1,20}$/u.test(raw.credentialGeneration)
          ? raw.credentialGeneration
          : undefined;
  if (
    raw.credentialGeneration !== undefined &&
    credentialGeneration === undefined
  ) {
    return null;
  }
  const mode =
    raw.mode === undefined || raw.mode === null
      ? raw.mode
      : raw.mode === "wss" || raw.mode === "httpsPoll"
        ? raw.mode
        : undefined;
  if (raw.mode !== undefined && mode === undefined) {
    return null;
  }

  return {
    evidenceVersion: CAPABILITY_EVIDENCE_VERSION,
    sourceMode: raw.sourceMode,
    bootId: raw.bootId,
    ...(storeId !== undefined ? { storeId } : {}),
    ...(observationId !== undefined ? { observationId } : {}),
    ...(deliveryGeneration !== undefined ? { deliveryGeneration } : {}),
    ...(credentialGeneration !== undefined ? { credentialGeneration } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(effectiveProfileDigest !== undefined ? { effectiveProfileDigest } : {}),
    observedAt: raw.observedAt,
  };
}
