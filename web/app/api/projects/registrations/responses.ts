import { z } from "zod";
import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export type IntentContext = { params: Promise<{ intentId: string }> };

export function assertRegistrationOrigin(request: Request): void {
  const site = request.headers.get("sec-fetch-site");
  if (request.method !== "GET" || request.headers.has("origin"))
    assertInteractiveLaunchOrigin(request);
  if (site && site !== "same-origin" && site !== "none")
    throw new MaisterError(
      "UNAUTHORIZED",
      "Registration requires same-origin interaction",
      { details: { reason: "source_access_revoked" } },
    );
}

export async function registrationBody<T>(
  request: Request,
  schema: z.ZodType<T>,
): Promise<T> {
  const input = schema.safeParse(await readPrivateJson(request));
  if (!input.success)
    throw new MaisterError("PRECONDITION", "Invalid registration request", {
      details: { reason: "invalid_project_request" },
    });
  return input.data;
}

const codes = new Map<string, number>([
  ["invalid_project_request", 400],
  ["session_required", 401],
  ["source_access_revoked", 403],
  ["registration_consent_required", 403],
  ["source_not_visible", 404],
  ["registration_preview_stale", 409],
  ["registration_intent_expired", 409],
  ["idempotency_payload_mismatch", 409],
  ["source_limit_exceeded", 413],
  ["source_locator_unapproved", 422],
  ["source_manifest_invalid", 422],
  ["non_run_operation_conflict", 409],
  ["project_operation_busy", 429],
  ["source_unavailable", 503],
]);
export function registrationError(error: unknown): ReturnType<typeof privateJson> {
  if (isMaisterError(error)) {
    const reason =
      error.code === "UNAUTHENTICATED"
        ? "session_required"
        : error.details?.reason;
    if (typeof reason === "string" && codes.has(reason)) {
      const status = codes.get(reason)!;
      return privateJson({ status, code: error.code, reason }, status);
    }
    if (
      error.code === "UNAUTHORIZED" ||
      error.code === "PASSWORD_CHANGE_REQUIRED"
    )
      return privateJson(
        { status: 403, code: "UNAUTHORIZED", reason: "source_access_revoked" },
        403,
      );
    if (error.code === "CONFIG")
      return privateJson(
        {
          status: 400,
          code: "PRECONDITION",
          reason: "invalid_project_request",
        },
        400,
      );
  }
  return privateErrorResponse(error, "/api/projects/registrations");
}
