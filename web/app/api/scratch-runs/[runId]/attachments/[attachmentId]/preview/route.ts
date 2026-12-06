import { and, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { objectDigest } from "../../../../../../../../runtime/object-integrity";
import { safeDownloadHeaders } from "@/lib/http/safe-download";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { runs, scratchAttachments } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import {
  mediaPreviewResponse,
  validatePassiveMediaQueued,
} from "@/lib/execution-host/media-representation";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import { authorizeProjectScratchRun } from "@/lib/scratch-runs/visibility";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

const log = pino({
  name: "scratch.attachment-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

type Context = { params: Promise<{ runId: string; attachmentId: string }> };

const unavailable = () =>
  privateJson({ message: "Attachment unavailable" }, 404);

function previewRasterType(
  mimeType: string | null | undefined,
): "image/png" | "image/jpeg" | null {
  if (mimeType === "image/png" || mimeType === "image/jpeg") return mimeType;

  return null;
}

export async function GET(request: Request, { params }: Context) {
  let runId = "";
  let attachmentId = "";

  try {
    const [resolvedParams, user] = await Promise.all([
      params,
      requireActiveSession(),
    ]);

    runId = resolvedParams.runId;
    attachmentId = resolvedParams.attachmentId;
    if (
      !z.guid().safeParse(runId).success ||
      !z.guid().safeParse(attachmentId).success
    ) {
      return unavailable();
    }

    const view =
      new URL(request.url).searchParams.get("view") === "original"
        ? "original"
        : "preview";

    log.debug({ runId, attachmentId, view }, "scratch attachment preview entry");

    const db = getDb();
    const authorizeForRun = async (tx: Parameters<Parameters<typeof db.transaction>[0]>[0]) => {
      const [run] = await tx
        .select({
          id: runs.id,
          runKind: runs.runKind,
          projectId: runs.projectId,
          localPackageId: runs.localPackageId,
          createdByUserId: runs.createdByUserId,
        })
        .from(runs)
        .where(eq(runs.id, runId));

      if (!run || run.runKind !== "scratch") return null;

      if (run.projectId) {
        await authorizeProjectScratchRun(tx, runId, user.id, "read", {
          authMode: "session",
        });
        await authorizeRunMediaReader(runId, user.id)(tx);
        await assertRunKnowledgeDisclosure(
          tx,
          { kind: "user", userId: user.id },
          runId,
        );
      } else if (run.localPackageId) {
        await assertLocalPackageAssistantActor(
          run,
          user.id,
          { requireLock: false },
          tx,
        );
      } else {
        return null;
      }

      return run;
    };

    const attachment = await db.transaction(async (tx) => {
      const run = await authorizeForRun(tx);

      if (!run) return null;
      const [row] = await tx
        .select()
        .from(scratchAttachments)
        .where(
          and(
            eq(scratchAttachments.id, attachmentId),
            eq(scratchAttachments.runId, runId),
          ),
        );

      return row ?? null;
    });

    if (!attachment || attachment.kind !== "uploaded_file") {
      log.warn(
        { runId, attachmentId, reason: "attachment_not_found" },
        "scratch attachment preview refused",
      );

      return unavailable();
    }

    const rasterMediaType = previewRasterType(attachment.mimeType);

    if (view === "preview" && !rasterMediaType) {
      log.warn(
        { runId, attachmentId, reason: "unsupported_preview_type" },
        "scratch attachment is not a previewable passive image",
      );

      return privateJson(
        {
          code: "PRECONDITION",
          message: "Attachment cannot be previewed inline; use view=original",
        },
        415,
      );
    }

    const { object, content } = await readRuntimeObjectContent({
      db,
      runId,
      objectId: attachment.value,
      signal: request.signal,
    });

    if (
      (attachment.sha256 && object.sha256 !== attachment.sha256) ||
      (attachment.byteSize !== null &&
        content.bytes.byteLength !== attachment.byteSize)
    ) {
      log.warn(
        { runId, attachmentId, reason: "integrity_mismatch" },
        "scratch attachment integrity mismatch",
      );

      return unavailable();
    }

    // Re-check current authorization before emitting bytes.
    const stillAuthorized = await db.transaction((tx) => authorizeForRun(tx));

    if (!stillAuthorized) return unavailable();

    if (view === "original") {
      const headers = new Headers(
        safeDownloadHeaders({
          fileName: attachment.fileName ?? "attachment",
          mediaClass: "opaque",
        }),
      );

      if (attachment.sha256) {
        headers.set("Content-Digest", objectDigest(attachment.sha256));
      }
      headers.set("Content-Length", String(content.bytes.byteLength));
      log.info(
        {
          runId,
          attachmentId,
          view,
          byteSize: content.bytes.byteLength,
        },
        "served scratch attachment download",
      );

      return new Response(new Uint8Array(content.bytes), { headers });
    }

    const representation = await validatePassiveMediaQueued(
      Buffer.from(content.bytes),
      rasterMediaType!,
      request.signal,
    );

    log.info(
      {
        runId,
        attachmentId,
        view,
        verifiedMediaType: representation.mediaType,
        byteSize: representation.bytes.byteLength,
      },
      "served scratch attachment preview",
    );

    return mediaPreviewResponse(representation);
  } catch (error) {
    if (
      isMaisterError(error) &&
      (error.details?.reason === "resource_unavailable" ||
        error.code === "NOT_FOUND" ||
        error.code === "FORBIDDEN")
    ) {
      log.warn(
        { runId, attachmentId, reason: error.details?.reason ?? error.code },
        "scratch attachment preview unauthorized",
      );

      return unavailable();
    }
    log.error(
      {
        runId,
        attachmentId,
        errorCode: isMaisterError(error) ? error.code : "UNKNOWN",
      },
      "scratch attachment preview failed",
    );

    return privateErrorResponse(error, "Read Scratch attachment preview");
  }
}
