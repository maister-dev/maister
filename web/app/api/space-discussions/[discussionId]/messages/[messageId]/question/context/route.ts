import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { authorizeSpaceQuestionAttachment } from "@/lib/spaces/conversations";
import { serveConversationWorktreeContext } from "@/lib/services/structured-ask-references";
import { questionUploadError } from "@/lib/services/structured-ask-upload-http";

export async function GET(
  request: Request, { params }: { params: Promise<{ discussionId: string; messageId: string }> },
): Promise<Response> {
  try {
    const [{ discussionId, messageId }, actor] = await Promise.all([params, requireActiveSession()]);
    return await serveConversationWorktreeContext(getDb(), request,
      (tx) => authorizeSpaceQuestionAttachment(tx, actor, discussionId, messageId));
  } catch (error) {
    return questionUploadError(error, "Space question context");
  }
}
