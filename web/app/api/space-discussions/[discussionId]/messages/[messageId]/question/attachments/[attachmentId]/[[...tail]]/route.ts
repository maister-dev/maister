import "server-only";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { authorizeSpaceQuestionAttachment } from "@/lib/spaces/conversations";
import { serveConversationQuestionAttachment } from "@/lib/services/conversation-question-media";
import { questionUploadError } from "@/lib/services/structured-ask-upload-http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ discussionId: string; messageId: string; attachmentId: string; tail?: string[] }> },
): Promise<Response> {
  try {
    const { discussionId, messageId, attachmentId, tail = [] } = await params;
    const actor = await requireActiveSession();
    return await serveConversationQuestionAttachment(getDb(), request, attachmentId, tail,
      (tx) => authorizeSpaceQuestionAttachment(tx, actor, discussionId, messageId));
  } catch (error) {
    return questionUploadError(error, "Space question attachment");
  }
}
