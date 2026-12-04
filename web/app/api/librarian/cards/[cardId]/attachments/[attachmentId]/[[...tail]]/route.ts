import "server-only";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { authorizePrivateQuestionAttachment } from "@/lib/librarian/questions";
import { serveConversationQuestionAttachment } from "@/lib/services/conversation-question-media";
import { questionUploadError } from "@/lib/services/structured-ask-upload-http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ cardId: string; attachmentId: string; tail?: string[] }> },
): Promise<Response> {
  try {
    const { cardId, attachmentId, tail = [] } = await params;
    const actor = await requireActiveSession();
    return await serveConversationQuestionAttachment(getDb(), request, attachmentId, tail,
      (tx) => authorizePrivateQuestionAttachment(tx, actor.id, cardId));
  } catch (error) {
    return questionUploadError(error, "Librarian question attachment");
  }
}
