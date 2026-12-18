import { z } from "zod";
import {
  privateErrorResponse,
  privateJson,
  readPrivateJson,
} from "@/lib/api/private-json";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isRegistrationReason, registrationRefusals, type RegistrationReason } from "@/lib/registration-refusal";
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
      { details: { reason: "interactive_origin_required" } },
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

function refusalReason(error: MaisterError): RegistrationReason | undefined {
  const reason = error.details?.reason;
  if (error.code === "UNAUTHENTICATED") return "session_required";
  if (error.code === "PASSWORD_CHANGE_REQUIRED") return "password_change_required";
  if (error.code === "ACCOUNT_INACTIVE") return "account_inactive";
  if (reason === "launch_interactive_origin_required") return "interactive_origin_required";
  if (isRegistrationReason(reason)) return reason;
  if (error.code === "UNAUTHORIZED") return "registration_forbidden";
  if (error.code === "CONFIG") return "invalid_project_request";
}

export function registrationError(error: unknown): ReturnType<typeof privateJson> {
  if (isMaisterError(error)) {
    const reason = refusalReason(error);
    if (reason) {
      const { status } = registrationRefusals[reason];
      const code = reason === "invalid_project_request" ? "PRECONDITION" : error.code;
      return privateJson({ status, code, reason }, status);
    }
  }
  return privateErrorResponse(error, "/api/projects/registrations");
}
