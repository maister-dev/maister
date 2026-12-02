import "server-only";

import type { QuestionUploadParams } from "@/lib/services/structured-ask-upload-http";

import { z } from "zod";

import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import {
  questionUploadError,
  questionUploadLog,
  questionUploadMutation,
} from "@/lib/services/structured-ask-upload-http";
import { uploadStructuredAskMedia } from "@/lib/services/structured-ask-uploads";

type Params = { params: Promise<QuestionUploadParams & { uploadId: string }> };

export async function PUT(
  request: Request,
  { params }: Params,
): Promise<Response> {
  try {
    const path = await params;
    const owner = await questionUploadMutation(request, path);
    if (!z.uuid().safeParse(path.uploadId).success)
      return privateJson({ message: "not found" }, 404);
    const receipt = await uploadStructuredAskMedia(
      getDb(),
      owner,
      path.uploadId,
      request,
    );
    questionUploadLog.debug({
      runId: owner.runId,
      requestId: owner.requestId,
      uploadId: path.uploadId,
      state: receipt.state,
    }, "upload-content-accepted");

    const response = privateJson(
      receipt,
      receipt.state === "sealed" ? 200 : 202,
    );
    if (response.status === 202)
      response.headers.set(
        "location",
        new URL(".", request.url).pathname.replace(/\/$/u, ""),
      );

    return response;
  } catch (error) {
    return questionUploadError(
      error,
      "PUT /api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads/[uploadId]/content",
    );
  }
}
