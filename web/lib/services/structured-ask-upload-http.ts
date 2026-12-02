import "server-only";

import type { QuestionUploadOwner } from "./structured-ask-uploads";

import pino from "pino";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export const questionUploadLog = pino({
  name: "structured-ask-upload",
  level: process.env.LOG_LEVEL ?? "info",
});

export type QuestionUploadParams = {
  runId: string;
  hitlRequestId: string;
  fieldId: string;
};

export async function questionUploadSession(
  params: QuestionUploadParams,
): Promise<QuestionUploadOwner> {
  const user = await requireActiveSession();

  return {
    runId: params.runId,
    requestId: params.hitlRequestId,
    fieldId: params.fieldId,
    userId: user.id,
  };
}

export async function questionUploadMutation(
  request: Request,
  params: QuestionUploadParams,
): Promise<QuestionUploadOwner> {
  const owner = await questionUploadSession(params);
  assertInteractiveLaunchOrigin(request);

  return owner;
}

export function questionUploadError(
  error: unknown,
  endpoint: string,
): Response {
  if (!isMaisterError(error)) return privateErrorResponse(error, endpoint);
  const reason = error.details?.reason;
  questionUploadLog.debug({ endpoint, code: error.code, reason }, "upload-refused");
  if (reason === "upload_unavailable")
    return privateJson({ message: "not found" }, 404);
  const response = {
    code: error.code,
    message: error.message,
    details: { reason },
  };
  if (reason === "stage_expired") return privateJson(response, 410);
  if (reason === "too_large" || reason === "upload_quota")
    return privateJson(response, 413);
  if (reason === "invalid_media") return privateJson(response, 422);

  return privateErrorResponse(error, endpoint);
}
