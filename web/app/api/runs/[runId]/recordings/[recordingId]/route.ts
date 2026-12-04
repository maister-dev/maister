import { z } from "zod";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { streamChunkedRecording } from "@/lib/execution-host/chunked-recordings";

type Context = { params: Promise<{ runId: string; recordingId: string }> };

export async function GET(request: Request, { params }: Context) {
  try {
    const [{ runId, recordingId }, user] = await Promise.all([params, requireActiveSession()]);
    if (!z.guid().safeParse(recordingId).success) return privateJson({ message: "Recording unavailable" }, 404);
    const original = new URL(request.url).searchParams.get("view") === "original";
    return await streamChunkedRecording(getDb(), request, runId, recordingId, user.id, original);
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "resource_unavailable")
      return privateJson({ message: "Recording unavailable" }, 404);
    return privateErrorResponse(error, "Read chunked recording");
  }
}

export const HEAD = GET;
