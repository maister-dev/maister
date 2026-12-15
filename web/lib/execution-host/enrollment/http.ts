import "server-only";

import pino from "pino";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError } from "@/lib/errors";

import { EnrollmentProblem } from "./problem";

const browserOperation = /^browser(?:Options|Begin|Bind|Status|Complete|Cancel)$/u;

const log = pino({ name: "execution-host-enrollment-http" });

export function enrollmentJson(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

export function enrollmentError(
  error: unknown,
  operation:
    | "challenge"
    | "enroll"
    | "recoverEnrollment"
    | "rotate"
    | "session"
    | "unpair"
    | "receive"
    | "transfer"
    | "slotReleases"
    | "facadeProbe"
    | "send"
    | "browserOptions"
    | "browserBegin"
    | "browserBind"
    | "browserStatus"
    | "browserComplete"
    | "browserCancel",
): Response {
  if (error instanceof EnrollmentProblem) {
    const response = enrollmentJson(
      { reason: error.reason, message: error.message },
      error.status,
    );
    if (error.status === 429 || error.status === 503) {
      const delay = error.retryAfterSeconds ?? (error.status === 429 ? 5 : 2);
      response.headers.set("Retry-After", String(Math.max(1, Math.min(60, Math.ceil(delay)))));
    }
    return response;
  }
  if (isMaisterError(error)) {
    if (error.code === "UNAUTHORIZED")
      return enrollmentJson(
        { reason: "invitation_authority_changed", message: error.message },
        403,
      );
    if (error.details?.reason === "json_body_too_large")
      return enrollmentJson(
        { reason: "enrollment_body_too_large", message: error.message },
        413,
      );
    if (error.code === "CONFIG")
      return enrollmentJson(
        { reason: browserOperation.test(operation) && error.details?.reason === "instance_origin_invalid"
            ? "instance_origin_invalid"
            : "invalid_enrollment_request", message: error.message },
        400,
      );
  }
  log.error(
    { operation, ...queryErrorDiagnostics(error) },
    "execution host enrollment request failed",
  );
  const response = enrollmentJson(
    {
      reason: "enrollment_unavailable",
      message: "The enrollment service is temporarily unavailable",
    },
    503,
  );
  if (browserOperation.test(operation)) response.headers.set("Retry-After", "5");
  return response;
}
