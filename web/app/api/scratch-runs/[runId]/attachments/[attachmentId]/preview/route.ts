import { and, eq } from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
} from "../../../../../../../../runtime/object-integrity";

import { safeDownloadHeaders } from "@/lib/http/safe-download";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { sniffRasterMediaType } from "@/lib/attachments/dialogue-attachments";
import {
  hasActiveGlobalRole,
  requireActiveSession,
  requireActiveUserById,
} from "@/lib/authz";
import { protectRunKnowledgeStream } from "@/lib/brain/knowledge-run-disclosure";
import { getDb } from "@/lib/db/client";
import { runs, scratchAttachments } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  mediaPreviewResponse,
  validatePassiveMediaQueued,
} from "@/lib/execution-host/media-representation";
import { retryBusyRuntimeObjectRead } from "@/lib/execution-host/runtime-object-content";
import {
  getRuntimeObjectForRun,
  openRuntimeObjectContent,
  readRuntimeObjectContent,
} from "@/lib/execution-host/runtime-objects";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import {
  authorizeProjectScratchRun,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

const log = pino({
  name: "scratch.attachment-preview",
  level: process.env.LOG_LEVEL ?? "info",
});

type Context = { params: Promise<{ runId: string; attachmentId: string }> };

const unavailable = () =>
  privateJson({ message: "Attachment unavailable" }, 404);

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

    log.debug(
      { runId, attachmentId, view },
      "scratch attachment preview entry",
    );

    const db = getDb();
    // Stream pulls can run outside Next's request context. Bind the session
    // once, then load current account and project grants by that user's ID.
    const authorizeForRun = async (
      tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
    ) => {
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
        await authorizeProjectScratchRun(tx, runId, user.id, "readScratchRun", {
          authMode: "user",
        });
        await authorizeRunMediaReader(runId, user.id)(tx);
      } else if (run.localPackageId) {
        const current = await requireActiveUserById(user.id);

        if (!hasActiveGlobalRole(current, "member")) return null;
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

    const loadAttachment = () => db.transaction(async (tx) => {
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

    const attachment = await loadAttachment();
    if (!attachment || attachment.kind !== "uploaded_file") {
      log.warn(
        { runId, attachmentId, reason: "attachment_not_found" },
        "scratch attachment preview refused",
      );

      return unavailable();
    }

    const authorizeWindow = async (): Promise<void> => {
      const current = await loadAttachment();
      if (!current || current.kind !== attachment.kind || current.value !== attachment.value ||
          current.sha256 !== attachment.sha256 || current.byteSize !== attachment.byteSize ||
          current.fileName !== attachment.fileName)
        throw new MaisterError("UNAUTHORIZED", "The attachment changed during transfer", {
          details: { reason: "source_access_revoked" },
        });
    };

    // ADR-245: Check passive-preview 8 MiB ceiling from metadata BEFORE fetching
    // any bytes from the execution host.
    if (view === "preview") {
      let knownByteSize: number | null = attachment.byteSize;

      if (knownByteSize === null) {
        const meta = await getRuntimeObjectForRun({
          db,
          runId,
          objectId: attachment.value,
        });

        knownByteSize =
          meta?.object.sizeBytes !== null &&
          meta?.object.sizeBytes !== undefined
            ? Number(meta.object.sizeBytes)
            : null;
      }
      if (knownByteSize !== null && knownByteSize > MAX_OBJECT_RESPONSE_BYTES) {
        log.warn(
          { runId, attachmentId, reason: "preview_too_large" },
          "scratch attachment exceeds passive preview size limit",
        );

        return privateJson(
          {
            code: "PRECONDITION",
            message:
              "Attachment exceeds inline preview size limit; use view=original",
            details: { reason: "preview_too_large" },
          },
          413,
        );
      }
    }

    if (view === "original") {
      // Stream verified original bytes directly without readRuntimeObjectContent + new Uint8Array double-buffering.
      const { object, content, recheck } = await openRuntimeObjectContent({
        authorizeWindow,
        db,
        runId,
        objectId: attachment.value,
        signal: request.signal,
      });

      if (
        (attachment.sha256 && object.sha256 !== attachment.sha256) ||
        (attachment.byteSize !== null &&
          content.contentLength !== null &&
          content.contentLength !== attachment.byteSize)
      ) {
        await content.body.cancel().catch(() => undefined);
        log.warn(
          { runId, attachmentId, reason: "integrity_mismatch" },
          "scratch attachment integrity mismatch",
        );

        return unavailable();
      }

      const body = await protectRunKnowledgeStream(
        db,
        { kind: "user", userId: user.id },
        runId,
        content.body,
        recheck,
      );
      const headers = new Headers(
        safeDownloadHeaders({
          fileName: attachment.fileName ?? "attachment",
          mediaClass: "opaque",
        }),
      );

      if (attachment.sha256) {
        headers.set("Repr-Digest", objectDigest(attachment.sha256));
      }
      if (content.contentLength !== null) {
        headers.set("Content-Length", String(content.contentLength));
      }
      headers.set("Vary", "Cookie, Authorization");
      headers.set("Referrer-Policy", "no-referrer");
      log.info(
        {
          runId,
          attachmentId,
          view,
          byteSize: content.contentLength,
        },
        "guarded Scratch attachment download",
      );

      return new Response(body, { headers });
    }

    const { object, content } = await retryBusyRuntimeObjectRead(
      () =>
        readRuntimeObjectContent({
          authorizeWindow,
          db,
          runId,
          objectId: attachment.value,
          signal: request.signal,
        }),
      { runId, objectId: attachment.value },
      request.signal,
    );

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

    const rawBytes = Buffer.from(content.bytes);
    const rasterMediaType = sniffRasterMediaType(rawBytes);

    if (!rasterMediaType) {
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

    const representation = await validatePassiveMediaQueued(
      rawBytes,
      rasterMediaType,
      request.signal,
    );

    // Re-check current authorization after any decode-queue wait before emitting bytes.
    const stillAuthorized = await db.transaction((tx) => authorizeForRun(tx));

    if (!stillAuthorized) return unavailable();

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
    const reason = isMaisterError(error) ? error.details?.reason : undefined;

    if (
      isRunUnavailableError(error) ||
      (isMaisterError(error) &&
        (error.code === "UNAUTHORIZED" ||
          reason === "resource_unavailable" ||
          reason === "knowledge_reference_unavailable" ||
          reason === "runtime_object_missing" ||
          reason === "runtime_object_deleted"))
    ) {
      log.warn(
        {
          runId,
          attachmentId,
          reason:
            reason ?? (isMaisterError(error) ? error.code : "unavailable"),
        },
        "scratch attachment preview unavailable",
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
