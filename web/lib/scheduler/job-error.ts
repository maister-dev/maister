import type { MaisterErrorCode } from "@/lib/errors-core";

import { MaisterError } from "@/lib/errors-core";

const SCHEDULER_JOB_ERRORS = {
  scheduler_job_id_in_use: { code: "CONFLICT", key: "schedulerJobIdInUse" },
  scheduler_job_missing: { code: "PRECONDITION", key: "schedulerJobMissing" },
  scheduler_job_system_managed: {
    code: "PRECONDITION",
    key: "schedulerJobSystemManaged",
  },
  scheduler_job_kind_unknown: {
    code: "PRECONDITION",
    key: "schedulerJobKindUnknown",
  },
  scheduler_job_cadence_invalid: {
    code: "CONFIG",
    key: "schedulerJobCadenceInvalid",
  },
  scheduler_job_target_invalid: {
    code: "CONFIG",
    key: "schedulerJobTargetInvalid",
  },
} as const satisfies Record<string, { code: MaisterErrorCode; key: string }>;

type SchedulerJobErrorReason = keyof typeof SCHEDULER_JOB_ERRORS;

export function schedulerJobError(
  reason: SchedulerJobErrorReason,
  message: string,
): MaisterError {
  return new MaisterError(SCHEDULER_JOB_ERRORS[reason].code, message, {
    details: { reason },
  });
}

export function isSchedulerJobErrorReason(
  code: string | undefined,
  reason: unknown,
): reason is SchedulerJobErrorReason {
  return (
    typeof reason === "string" &&
    Object.hasOwn(SCHEDULER_JOB_ERRORS, reason) &&
    SCHEDULER_JOB_ERRORS[reason as SchedulerJobErrorReason].code === code
  );
}

export function schedulerJobErrorKey(
  code: string | undefined,
  reason: unknown,
): string | undefined {
  return isSchedulerJobErrorReason(code, reason)
    ? SCHEDULER_JOB_ERRORS[reason].key
    : undefined;
}
