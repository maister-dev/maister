import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { authorizePrivateQuestionAttachment } from "@/lib/librarian/questions";
import { serveConversationWorktreeContext } from "@/lib/services/structured-ask-references";
import { questionUploadError } from "@/lib/services/structured-ask-upload-http";

export async function GET(
  request: Request, { params }: { params: Promise<{ cardId: string }> },
): Promise<Response> {
  try {
    const [{ cardId }, actor] = await Promise.all([params, requireActiveSession()]);
    return await serveConversationWorktreeContext(getDb(), request,
      (tx) => authorizePrivateQuestionAttachment(tx, actor.id, cardId));
  } catch (error) {
    return questionUploadError(error, "Librarian question context");
  }
}
