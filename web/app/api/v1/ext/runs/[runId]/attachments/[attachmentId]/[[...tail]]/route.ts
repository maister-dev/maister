import "server-only";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { PERSONAL_MEDIA_READ_SCOPE } from "@/lib/services/human-hitl-authority";
import { respondPersonalRunAttachment } from "@/lib/services/personal-run-media";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const endpoint = "/api/v1/ext/runs/[runId]/attachments/[attachmentId]";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ runId: string; attachmentId: string; tail?: string[] }> },
): Promise<Response> {
  const { runId, attachmentId, tail = [] } = await params;
  return handleOwnedExt(request, { endpoint, method: "GET", scopeLabel: PERSONAL_MEDIA_READ_SCOPE, publicCredentials: ["P"] },
    async ({ actor }) => {
      if (tail.length === 2 && tail[0] === "representations" && (tail[1] === "original" || tail[1] === "preview"))
        return respondPersonalRunAttachment(getDb(), request, actor, runId, attachmentId, tail[1]);
      if (tail.length === 0) return respondPersonalRunAttachment(getDb(), request, actor, runId, attachmentId);
      return privateJson({ message: "not found" }, 404);
    },
    (error) => isMaisterError(error) && error.details?.reason === "resource_unavailable"
      ? privateJson({ message: "not found" }, 404) : privateErrorResponse(error, endpoint));
}
