import "server-only";

import pino from "pino";

import { configuredOrigin } from "./instance";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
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

  if (
    request.headers.get("origin") !== origin ||
    (fetchSite !== null && fetchSite !== "same-origin")
  ) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "Open the configured MAIster origin",
      { details: { reason: "interactive_origin_required" } },
    );
  }
}

export function hostBrowserPrivateError(
  error: unknown,
  route: string,
): Response {
  if (isMaisterError(error)) {
    const reason = error.details?.reason;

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
  }

  return privateErrorResponse(error, route);
}
