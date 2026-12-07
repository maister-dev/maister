// Shared client-safe one-time scheduled launch draft normalization & stable
// per-draft Idempotency-Key helper (ADR-240). Reused by `LaunchPopover` and
// `AutomationScheduleModal`.

import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type {
  ScheduledLaunchDisambiguation,
  ScheduledLaunchRequest,
} from "@/lib/scheduled-launches/types";

export type ScheduledLaunchVersionChoice =
  | "keep"
  | "adopt"
  | "cut_and_adopt"
  | "try_once";

export type ScheduledLaunchRequestDraft = {
  flowId?: string;
  runnerId?: string;
  initialRunnerId?: string | null;
  baseBranch?: string;
  baseCommit?: string;
  targetBranch?: string;
  deliveryPolicy?: StoredDeliveryPolicy;
  executionPolicy?: ExecutionPolicy;
  packageVersions?: Record<string, ScheduledLaunchVersionChoice>;
  brainContext?: boolean | null;
  autoPromote?: boolean;
};

export type ScheduledLaunchPatchDraft = ScheduledLaunchRequestDraft & {
  scheduledLocalTime: string;
  timezone: string;
  disambiguation?: ScheduledLaunchDisambiguation;
  isAmbiguous?: boolean;
};

export type ScheduledLaunchCreateDraft = ScheduledLaunchPatchDraft & {
  taskId: string;
};

export type ScheduledLaunchPatchPayload = {
  scheduledLocalTime: string;
  timezone: string;
  disambiguation?: ScheduledLaunchDisambiguation;
  launchRequest: ScheduledLaunchRequest;
};

export type ScheduledLaunchCreatePayload = ScheduledLaunchPatchPayload & {
  taskId: string;
};

function nonKeepPackageVersions(
  choices: Record<string, ScheduledLaunchVersionChoice> | undefined,
): Record<string, ScheduledLaunchVersionChoice> | undefined {
  if (!choices) return undefined;
  const entries = Object.entries(choices).filter(([, v]) => v !== "keep");

  return entries.length > 0 ? Object.fromEntries(entries) : undefined;
}

export function buildScheduledLaunchRequest(
  draft: ScheduledLaunchRequestDraft,
): ScheduledLaunchRequest {
  const req: ScheduledLaunchRequest = {};

  if (draft.flowId && draft.flowId.trim().length > 0) {
    req.flowId = draft.flowId.trim();
  }
  if (
    draft.runnerId &&
    draft.runnerId.trim().length > 0 &&
    draft.runnerId !== draft.initialRunnerId
  ) {
    req.runnerId = draft.runnerId.trim();
  }
  if (draft.baseBranch && draft.baseBranch.trim().length > 0) {
    req.baseBranch = draft.baseBranch.trim();
  }
  if (draft.baseCommit && draft.baseCommit.trim().length > 0) {
    req.baseCommit = draft.baseCommit.trim();
  }
  if (draft.targetBranch && draft.targetBranch.trim().length > 0) {
    req.targetBranch = draft.targetBranch.trim();
  }
  if (draft.deliveryPolicy !== undefined) {
    req.deliveryPolicy = draft.deliveryPolicy;
  }
  if (draft.executionPolicy !== undefined) {
    req.executionPolicy = draft.executionPolicy;
  }

  const pkg = nonKeepPackageVersions(draft.packageVersions);

  if (pkg !== undefined) {
    req.packageVersions = pkg;
  }
  if (draft.brainContext !== undefined) {
    req.brainContext = draft.brainContext;
  }
  if (draft.autoPromote !== undefined) {
    req.autoPromote = draft.autoPromote;
  }

  return req;
}

export function buildScheduledLaunchPatchBody(
  draft: ScheduledLaunchPatchDraft,
): ScheduledLaunchPatchPayload {
  const launchRequest = buildScheduledLaunchRequest(draft);
  const includeDisambiguation =
    draft.disambiguation !== undefined && draft.isAmbiguous !== false;

  return {
    scheduledLocalTime: draft.scheduledLocalTime.trim(),
    timezone: draft.timezone.trim(),
    ...(includeDisambiguation ? { disambiguation: draft.disambiguation } : {}),
    launchRequest,
  };
}

export function buildScheduledLaunchBody(
  draft: ScheduledLaunchCreateDraft,
): ScheduledLaunchCreatePayload {
  return {
    taskId: draft.taskId,
    ...buildScheduledLaunchPatchBody(draft),
  };
}

function canonicalStringify(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalStringify(item)).join(",")}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => a.localeCompare(b));

  return `{${entries
    .map(([k, v]) => `${JSON.stringify(k)}:${canonicalStringify(v)}`)
    .join(",")}}`;
}

function createOpaqueId(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }

  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/**
 * Returns the exact same bounded opaque Idempotency-Key across retries of an
 * identical normalized draft, and mints a fresh key when any input changes.
 */
export function stableDraftIdempotencyKey(
  payload: unknown,
  cache: Map<string, string>,
  prefix = "sl",
): string {
  const fingerprint = canonicalStringify(payload);
  const existing = cache.get(fingerprint);

  if (existing) return existing;

  const key = `${prefix}-${createOpaqueId()}`.slice(0, 128);

  cache.set(fingerprint, key);

  return key;
}
