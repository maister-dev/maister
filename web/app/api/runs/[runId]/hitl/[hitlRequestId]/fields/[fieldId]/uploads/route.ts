import "server-only";

import type { QuestionUploadParams } from "@/lib/services/structured-ask-upload-http";

import { privateJson, readPrivateJson } from "@/lib/api/private-json";
import { streamAbortSignal } from "@/lib/api/stream-abort-signal";
import { getDb } from "@/lib/db/client";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  questionUploadError,
  questionUploadLog,
  questionUploadMutation,
  questionUploadSession,
} from "@/lib/services/structured-ask-upload-http";
import {
  readStructuredAskUpload,
  reserveStructuredAskUpload,
  questionUploadDraftInput,
} from "@/lib/services/structured-ask-uploads";

type Params = { params: Promise<QuestionUploadParams> };

export async function GET(
  request: Request,
  { params }: Params,
): Promise<Response> {
  try {
    const owner = await questionUploadSession(await params);
    const db = getDb();
    if (new URL(request.url).searchParams.get("settle") !== "1")
      return privateJson(await readStructuredAskUpload(db, owner));
    const subscription = new AbortController();
    const wake = runEventWakeBus.wait(
      owner.runId,
      2_500,
      streamAbortSignal(subscription.signal, request.signal),
    );
    try {
      const draft = await readStructuredAskUpload(db, owner);
      if (draft.state !== "uploading") return privateJson(draft);
      await wake;
      return privateJson(await readStructuredAskUpload(db, owner));
    } finally {
      subscription.abort();
    }
  } catch (error) {
    return questionUploadError(
      error,
      "GET /api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads",
    );
  }
}

export async function POST(
  request: Request,
  { params }: Params,
): Promise<Response> {
  try {
    const owner = await questionUploadMutation(request, await params);
    const body = await readPrivateJson(request);
    const parsed = questionUploadDraftInput.safeParse(body);
    if (!parsed.success) {
      const tooLarge = parsed.error.issues.some(
        ({ path, code }) => code === "too_big" && path[0] === "byteSize",
      );
      return privateJson(
        {
          message: "Invalid upload declaration",
          details: { reason: tooLarge ? "too_large" : "invalid_request" },
        },
        tooLarge ? 413 : 400,
      );
    }
    const { receipt, replayed } = await reserveStructuredAskUpload(
      getDb(),
      owner,
      parsed.data,
    );
    questionUploadLog.debug({
      runId: owner.runId,
      requestId: owner.requestId,
      state: receipt.state,
      byteSize: parsed.data.byteSize,
      replayed,
    }, "upload-reservation");

    return privateJson(receipt, replayed ? 200 : 201);
  } catch (error) {
    return questionUploadError(
      error,
      "POST /api/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads",
    );
  }
}
