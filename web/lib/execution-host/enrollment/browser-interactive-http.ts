import "server-only";

import pino from "pino";

import { configuredOrigin } from "./instance";
import { EnrollmentProblem } from "./problem";

import { privateJson } from "@/lib/api/private-json";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError, MaisterError } from "@/lib/errors";

const log = pino({
  name: "host-browser-authorization-http",
  level: process.env.LOG_LEVEL ?? "info",
});

export function assertBrowserSessionOnly(request: Request): void {
  if (request.headers.has("authorization")) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "An interactive MAIster session is required",
      { details: { reason: "interactive_origin_required" } },
    );
  }
}

export function assertHostAuthorizationOrigin(request: Request): void {
  const origin = configuredOrigin();
  const fetchSite = request.headers.get("sec-fetch-site");
  const requestedHost = request.headers.get("host");

  if (
    request.headers.get("origin") !== origin ||
    (requestedHost !== null && requestedHost !== new URL(origin).host) ||
    fetchSite !== "same-origin"
  ) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Open the configured MAIster origin",
      { details: { reason: "interactive_origin_required" } },
    );
  }
}

export function assertHostReviewRequest(request: Request): void {
  assertBrowserSessionOnly(request);
  assertHostAuthorizationOrigin(request);
  if (request.headers.get("x-maister-host-auth") !== "1") {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Use the MAIster browser authorization screen",
      { details: { reason: "interactive_origin_required" } },
    );
  }
}

export function hostBrowserPrivateError(
  error: unknown,
  route: string,
): Response {
  if (error instanceof EnrollmentProblem) {
    const code =
      error.status === 403
        ? "UNAUTHORIZED"
        : error.status === 503
          ? "EXECUTOR_UNAVAILABLE"
          : error.status === 400
            ? "CONFIG"
            : "PRECONDITION";
    const response = privateJson(
      { code, message: error.message, details: { reason: error.reason } },
      error.status,
    );

    if (error.status === 429 || error.status === 503)
      response.headers.set("Retry-After", String(error.retryAfterSeconds ?? 5));

    return response;
  }
  if (isMaisterError(error)) {
    const reason = error.details?.reason;

    if (error.code === "UNAUTHENTICATED") {
      return privateJson(
        {
          code: error.code,
          message: "Sign in required",
          details: { reason: "authentication_required" },
        },
        401,
      );
    }
    if (
      (error.code === "ACCOUNT_INACTIVE" ||
        error.code === "PASSWORD_CHANGE_REQUIRED" ||
        error.code === "UNAUTHORIZED") &&
      !reason
    ) {
      return privateJson(
        {
          code: error.code,
          message: "The current MAIster account cannot register this computer",
          details: { reason: "personal_registration_ineligible" },
        },
        403,
      );
    }

    if (reason === "policy_revision_mismatch") {
      const revision = error.details?.currentRevision;

      log.warn(
        { route, reason, status: 412 },
        "host authorization policy changed",
      );

      return privateJson(
        {
          code: error.code,
          message: error.message,
          details: {
            reason,
            ...(typeof revision === "string"
              ? { currentRevision: revision }
              : {}),
          },
        },
        412,
      );
    }
    if (reason === "interactive_origin_required") {
      log.warn(
        { route, reason, status: 403 },
        "host authorization request refused",
      );
    }
    if (error.code === "UNAUTHORIZED") {
      return privateJson(
        {
          code: error.code,
          message: error.message,
          details: { reason: reason ?? "personal_registration_ineligible" },
        },
        403,
      );
    }
    if (error.code === "CONFIG") {
      const safeReason =
        reason === "instance_origin_invalid" || reason === "json_body_too_large"
          ? reason
          : "invalid_request";
      return privateJson(
        {
          code: error.code,
          message: error.message,
          details: { reason: safeReason },
        },
        safeReason === "json_body_too_large" ? 413 : 400,
      );
    }
    if (reason === "upgrade_maintenance_fence")
      return hostBrowserPrivateError(
        new EnrollmentProblem(
          503,
          "upgrade_maintenance_fence",
          error.message,
          5,
        ),
        route,
      );
  }

  log.error(
    { route, ...queryErrorDiagnostics(error) },
    "[FIX] browser authorization service unavailable",
  );
  return hostBrowserPrivateError(
    new EnrollmentProblem(
      503,
      "enrollment_unavailable",
      "Browser authorization is temporarily unavailable",
      5,
    ),
    route,
  );
}
