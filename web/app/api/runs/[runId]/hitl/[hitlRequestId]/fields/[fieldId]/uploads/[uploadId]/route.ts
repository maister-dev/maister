import "server-only";

import type { QuestionUploadParams } from "@/lib/services/structured-ask-upload-http";

import { z } from "zod";

import { privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import {
  questionUploadError,
  questionUploadMutation,
  questionUploadSession,
} from "@/lib/services/structured-ask-upload-http";
import {
  abandonStructuredAskUpload,
  readStructuredAskUpload,
} from "@/lib/services/structured-ask-uploads";

type Params = { params: Promise<QuestionUploadParams & { uploadId: string }> };
const removal = z
  .string()
  .regex(/^(?:0|[1-9]\d{0,9})$/u)
  .transform(Number)
  .pipe(z.int().nonnegative().max(2_147_483_646));

export async function GET(
  _request: Request,
  { params }: Params,
): Promise<Response> {
  try {
    const path = await params;
    const owner = await questionUploadSession(path);
    if (!z.uuid().safeParse(path.uploadId).success)
      return privateJson({ message: "not found" }, 404);

    return privateJson(
      await readStructuredAskUpload(getDb(), owner, path.uploadId),
    );
  } catch (error) {
    return questionUploadError(
      error,
      "GET /api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads/[uploadId]",
    );
  }
}

export async function DELETE(
  request: Request,
  { params }: Params,
): Promise<Response> {
  try {
    const path = await params;
    const owner = await questionUploadMutation(request, path);
    if (!z.uuid().safeParse(path.uploadId).success)
      return privateJson({ message: "not found" }, 404);
    const versions = new URL(request.url).searchParams.getAll(
      "expectedDraftVersion",
    );
    const parsed = removal.safeParse(
      versions.length === 1 ? versions[0] : undefined,
    );
    if (!parsed.success)
      return privateJson(
        {
          message: "Invalid draft version",
          details: { reason: "invalid_request" },
        },
        400,
      );
    await abandonStructuredAskUpload(
      getDb(),
      owner,
      path.uploadId,
      parsed.data,
    );

    return new Response(null, {
      status: 204,
      headers: { "Cache-Control": "private, no-store" },
    });
  } catch (error) {
    return questionUploadError(
      error,
      "DELETE /api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads/[uploadId]",
    );
  }
}
