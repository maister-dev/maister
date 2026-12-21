import type { SafeErrorCause } from "../../../runtime/safe-error-cause";
import type { OperationalCleanup } from "@/lib/run-results/operational-types";

import { safeErrorCauseChain as operationalCauseChain } from "../../../runtime/safe-error-cause";
import {
  parseWorkspaceIntegrityLimit,
  readWorkspaceIntegrityLimit,
  type OperationalProbeContext,
  type WorkspaceIntegrityLimit,
} from "../../../runtime/operational-integrity-types";

import {
  describeOperationalSafeReason,
  isAllowlistedOperationalReason,
  operationalReasonApiErrorKey,
  operationalSafeReasonMessageKey,
  type OperationalReasonCategory,
  type OperationalSafeReasonCode,
  type OperationalSafeReasonSpec,
} from "./operational-reason-presenter";

export {
  describeOperationalSafeReason,
  isAllowlistedOperationalReason,
  operationalCauseChain,
  operationalReasonApiErrorKey,
  operationalSafeReasonMessageKey,
  parseWorkspaceIntegrityLimit,
  readWorkspaceIntegrityLimit,
};
export type {
  OperationalProbeContext,
  OperationalReasonCategory,
  OperationalSafeReasonCode,
  OperationalSafeReasonSpec,
  WorkspaceIntegrityLimit,
};
export type SafeOperationalCause = SafeErrorCause;

export function currentCleanupIntegrityLimit(
  cleanup: OperationalCleanup | null,
): WorkspaceIntegrityLimit | undefined {
  if (
    !cleanup ||
    !cleanup.errorCode ||
    (cleanup.state !== "retry" && cleanup.state !== "exhausted")
  )
    return undefined;

  const limit = parseWorkspaceIntegrityLimit(cleanup.integrityLimit);

  return limit?.stage === "cleanup" || limit?.stage === "evidence_capture"
    ? limit
    : undefined;
}

export type OperationalFailureDiagnostic = OperationalProbeContext &
  Readonly<{
    probeOperation?: string;
    integrityLimit?: WorkspaceIntegrityLimit;
    causeChain: readonly SafeOperationalCause[];
  }>;

export function operationalFailureDiagnostic(
  error: unknown,
  context: OperationalProbeContext,
): OperationalFailureDiagnostic {
  const details =
    error &&
    typeof error === "object" &&
    "details" in error &&
    error.details &&
    typeof error.details === "object"
      ? error.details
      : null;
  const operation =
    details && "probeOperation" in details ? details.probeOperation : null;
  const cause =
    error && typeof error === "object" && "cause" in error
      ? error.cause
      : error;

  const integrityLimit = readWorkspaceIntegrityLimit(error);

  return {
    ...context,
    ...(integrityLimit ? { integrityLimit } : {}),
    ...(typeof operation === "string" && /^[a-z.-]{1,64}$/.test(operation)
      ? { probeOperation: operation }
      : {}),
    causeChain: operationalCauseChain(cause),
  };
}
