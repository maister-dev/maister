import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { chunkedRecordingDeclaration, publishChunkedRecording } from "@/lib/execution-host/chunked-recordings";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { authorizeRunBoundPublisher, RUN_ATTACHMENT_PUBLISH_SCOPE } from "@/lib/product-workspace/artifact-publisher";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

export async function POST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  return handleOwnedExt(request, { endpoint: "Publish chunked recording", method: "POST",
    scopeLabel: RUN_ATTACHMENT_PUBLISH_SCOPE }, async ({ actor }) => {
    const db = getDb();
    const publisher = await authorizeRunBoundPublisher(db, actor, runId, RUN_ATTACHMENT_PUBLISH_SCOPE);
    const declaration = chunkedRecordingDeclaration.safeParse(await readBoundedJson(request, 65536));
    if (!declaration.success) return privateJson({ message: "Invalid recording declaration" }, 422);
    const { recording, replayed } = await publishChunkedRecording(db, runId, declaration.data, publisher.recheck, request.signal);
    return privateJson({ recordingId: recording.id, sha256: recording.sha256, sizeBytes: recording.sizeBytes,
      manifestDigest: recording.manifestDigest }, replayed ? 200 : 201);
  }, (error) => isMaisterError(error) && error.details?.reason === "invalid_media"
    ? privateJson({ message: error.message, details: { reason: "invalid_media" } }, 422)
    : privateErrorResponse(error, "Publish chunked recording"));
}
