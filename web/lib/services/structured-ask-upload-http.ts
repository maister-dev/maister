import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { QuestionUploadOwner } from "./structured-ask-uploads";

import pino from "pino";
import { NextResponse } from "next/server";

import { privateErrorResponse, privateJson, readPrivateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import {
  abandonStructuredAskUpload, questionUploadDraftInput, readStructuredAskUpload,
  reserveStructuredAskUpload, uploadStructuredAskMedia,
} from "./structured-ask-uploads";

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
): NextResponse {
  if (!isMaisterError(error)) return privateErrorResponse(error, endpoint);
  const reason = error.details?.reason;
  questionUploadLog.debug({ endpoint, code: error.code, reason }, "upload-refused");
  if (reason === "upload_unavailable" || reason === "not_found" || reason === "discussion_not_found" || reason === "resource_unavailable")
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

/** Serve the shared field-upload protocol after a native conversation owner is resolved. */
export async function serveAuthorizedQuestionUpload(
  db: Db,
  request: Request,
  tail: readonly string[],
  authorize: () => Promise<QuestionUploadOwner>,
): Promise<NextResponse> {
  try {
    const owner = await authorize();
    const [id, action] = tail;
    const url = new URL(request.url);
    if (request.method === "GET" && tail.length <= 1) {
      const initial = await readStructuredAskUpload(db, owner, id);
      if (initial.state !== "uploading" || url.searchParams.get("settle") !== "1")
        return privateJson(initial);
      await runEventWakeBus.wait(owner.runId, 2_500, request.signal);
      return privateJson(await readStructuredAskUpload(db, owner, id));
    }
    if (request.method === "POST" && tail.length === 0) {
      const parsed = questionUploadDraftInput.safeParse(await readPrivateJson(request));
      if (!parsed.success) {
        const tooLarge = parsed.error.issues.some(({ path, code }) => code === "too_big" && path[0] === "byteSize");
        return privateJson({ message: "Invalid upload declaration", details: {
          reason: tooLarge ? "too_large" : "invalid_request",
        } }, tooLarge ? 413 : 400);
      }
      const { receipt, replayed } = await reserveStructuredAskUpload(db, owner, parsed.data);
      const location = receipt.uploadId
        ? url.pathname.replace(/\/$/, "") + "/" + encodeURIComponent(receipt.uploadId)
        : undefined;
      return privateJson({
        ...receipt,
        ...(location && { statusPath: location, contentPath: location + "/content" }),
      }, replayed ? 200 : 201);
    }
    if (request.method === "PUT" && id && action === "content" && tail.length === 2)
      return privateJson(await uploadStructuredAskMedia(db, owner, id, request));
    if (request.method === "DELETE" && id && tail.length === 1) {
      const version = url.searchParams.get("expectedDraftVersion");
      if (version === null || !/^\d{1,10}$/.test(version))
        throw new MaisterError("CONFIG", "A valid draft version is required");
      await abandonStructuredAskUpload(db, owner, id, Number(version));
      return new NextResponse(null, { status: 204, headers: { "Cache-Control": "no-store" } });
    }
    return privateJson({ message: "not found" }, 404);
  } catch (error) {
    return questionUploadError(error, "conversation question upload");
  }
}
