import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { serveWebPreviewResource } from "@/lib/product-workspace/web-preview-sessions";

export async function GET(
  request: Request, { params }: { params: Promise<{ sessionId: string; parts: string[] }> },
) {
  try {
    const { sessionId, parts } = await params;
    return await serveWebPreviewResource(getDb(), request, sessionId, parts);
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "resource_unavailable")
      return privateJson({ message: "Preview unavailable" }, 404);
    return privateErrorResponse(error, "Isolated preview resource");
  }
}
