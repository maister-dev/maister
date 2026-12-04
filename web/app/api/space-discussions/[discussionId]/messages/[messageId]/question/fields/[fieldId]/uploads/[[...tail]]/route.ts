import "server-only";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { spaceQuestionUploadOwner } from "@/lib/spaces/conversations";
import { serveAuthorizedQuestionUpload } from "@/lib/services/structured-ask-upload-http";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type Params = Readonly<{
  params: Promise<{ discussionId: string; messageId: string; fieldId: string; tail?: string[] }>;
}>;

async function upload(request: Request, { params }: Params): Promise<Response> {
  const { discussionId, messageId, fieldId, tail = [] } = await params;
  const db = getDb();
  return serveAuthorizedQuestionUpload(db, request, tail, async () => {
    const actor = await requireActiveSession();
    if (request.method !== "GET") assertInteractiveLaunchOrigin(request);
    return spaceQuestionUploadOwner(db, actor, discussionId, messageId, fieldId);
  });
}

export { upload as DELETE, upload as GET, upload as POST, upload as PUT };
