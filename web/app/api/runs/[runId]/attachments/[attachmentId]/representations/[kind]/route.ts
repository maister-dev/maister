import "server-only";

import { z } from "zod";

import { objectDigest } from "../../../../../../../../../runtime/object-integrity";
import { isPdfReviewCandidate } from "../../../../../../../../../runtime/passive-media-profile";
import { isRecordingMediaType } from "../../../../../../../../../runtime/recording-media";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import {
  mediaPreviewResponse,
  pdfMediaPreviewResponse,
  validatePassiveMediaQueued,
} from "@/lib/execution-host/media-representation";
import { retryBusyRuntimeObjectRead } from "@/lib/execution-host/runtime-object-content";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { recordingRepresentation } from "@/lib/execution-host/recording-representation";
import { readPublishedRunMedia } from "@/lib/services/workspace-media";
import { safeDownloadHeaders } from "@/lib/http/safe-download";

const passiveType = z.enum([
  "image/png",
  "image/jpeg",
  "text/plain",
  "application/json",
  "text/html",
  "text/csv",
  "text/tab-separated-values",
]);

export async function GET(
  request: Request,
  {
    params,
  }: { params: Promise<{ runId: string; attachmentId: string; kind: string }> },
) {
  try {
    const { runId, attachmentId, kind } = await params;
    const user = await requireActiveSession();
    if (!z.uuid().safeParse(attachmentId).success)
      return privateJson({ message: "not found" }, 404);
    const db = getDb();
    const publication = await readPublishedRunMedia(db, {
      runId,
      attachmentId,
      userId: user.id,
    });
    if (kind === "original" && publication.sourceKind !== "responder_upload")
      return new Response(null, {
        status: 307,
        headers: {
          "Cache-Control": "private, no-store",
          Vary: "Cookie, Authorization",
          Location: `/api/runs/${encodeURIComponent(runId)}/runtime-objects/${encodeURIComponent(publication.objectId)}/content`,
        },
      });

    const readContent = () =>
      retryBusyRuntimeObjectRead(
        () =>
          readRuntimeObjectContent({
            db,
            runId,
            objectId: publication.objectId,
            signal: request.signal,
            authorizeWindow: () => db.transaction(publication.authorize),
          }),
        { runId, objectId: publication.objectId },
        request.signal,
      );
    if (kind === "original") {
      const { content } = await readContent();
      await db.transaction(publication.authorize);

      return new Response(new Uint8Array(content.bytes), {
        headers: {
          ...safeDownloadHeaders({
            fileName: publication.name,
            mediaClass: "opaque",
          }),
          "Content-Digest": objectDigest(publication.sha256),
          Vary: "Cookie, Authorization",
        },
      });
    }
    const type = passiveType.safeParse(publication.mediaType);
    if (kind === "preview" && isRecordingMediaType(publication.mediaType)) {
      const { object, content } = await readContent();
      await db.transaction(publication.authorize);
      return recordingRepresentation(request, content.bytes, publication.mediaType, {
        generation: object.generation, sha256: publication.sha256,
      });
    }
    if (kind === "preview" && isPdfReviewCandidate(publication.name)) {
      const { content } = await readContent();
      const response = await pdfMediaPreviewResponse(Buffer.from(content.bytes), request);
      await db.transaction(publication.authorize);

      return response;
    }
    if (kind !== "preview" || !type.success)
      return privateJson(
        {
          message: "Representation is unavailable",
          details: { reason: "unsupported_representation" },
        },
        415,
      );

    const { content } = await readContent();
    const representation = await validatePassiveMediaQueued(
      Buffer.from(content.bytes),
      type.data,
      request.signal,
    );
    await db.transaction(publication.authorize);

    return mediaPreviewResponse(representation);
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.details?.reason === "resource_unavailable" ||
        error.details?.reason === "source_access_revoked")
    )
      return privateJson({ message: "not found" }, 404);
    if (isMaisterError(error) && error.details?.reason === "invalid_media")
      return privateJson(
        {
          code: error.code,
          message: error.message,
          details: { reason: "invalid_media" },
        },
        422,
      );

    return privateErrorResponse(
      error,
      "GET /api/runs/[runId]/attachments/[attachmentId]/representations/[kind]",
    );
  }
}
