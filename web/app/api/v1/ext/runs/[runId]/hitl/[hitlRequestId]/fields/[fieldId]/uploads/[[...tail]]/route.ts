import "server-only";

import { getDb } from "@/lib/db/client";
import { lockPersonalMediaGrant, PERSONAL_ANSWER_UPLOAD_SCOPE } from "@/lib/services/human-hitl-authority";
import { questionUploadError, serveAuthorizedQuestionUpload } from "@/lib/services/structured-ask-upload-http";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const endpoint = "/api/v1/ext/runs/[runId]/hitl/[hitlRequestId]/fields/[fieldId]/uploads";
type Params = { params: Promise<{ runId: string; hitlRequestId: string; fieldId: string; tail?: string[] }> };

async function upload(request: Request, { params }: Params): Promise<Response> {
  const { runId, hitlRequestId, fieldId, tail = [] } = await params;
  const db = getDb();
  return handleOwnedExt(request, { endpoint, method: request.method, scopeLabel: PERSONAL_ANSWER_UPLOAD_SCOPE, publicCredentials: ["P"] },
    ({ actor }) => serveAuthorizedQuestionUpload(db, request, tail, async () => ({
      runId, requestId: hitlRequestId, fieldId, personalTokenId: actor.tokenId,
      userId: await db.transaction((tx) => lockPersonalMediaGrant(tx, actor.tokenId, PERSONAL_ANSWER_UPLOAD_SCOPE)),
    })),
    (error) => questionUploadError(error, endpoint));
}

export { upload as DELETE, upload as GET, upload as POST, upload as PUT };
