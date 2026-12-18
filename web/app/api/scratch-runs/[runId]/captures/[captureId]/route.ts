import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { objectDigest } from "../../../../../../../runtime/object-integrity";
import { safeDownloadHeaders } from "../../../../../../../runtime/safe-download";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { scratchAttachments } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { readRuntimeObjectContent } from "@/lib/execution-host/runtime-objects";
import { authorizeRunMediaReader } from "@/lib/services/workspace-media";

type Context = { params: Promise<{ runId: string; captureId: string }> };
const unavailable = () => privateJson({ message: "Capture unavailable" }, 404);

export async function GET(request: Request, { params }: Context) {
  try {
    const [{ runId, captureId }, user] = await Promise.all([params, requireActiveSession()]);
    if (!z.guid().safeParse(captureId).success) return unavailable();
    const db = getDb();
    const authorize = authorizeRunMediaReader(runId, user.id);
    const capture = await db.transaction(async (tx) => {
      await authorize(tx);
      const [row] = await tx.select().from(scratchAttachments).where(and(
        eq(scratchAttachments.id, captureId), eq(scratchAttachments.runId, runId),
      ));
      return row;
    });
    if (!capture?.sourceProvenance || !capture.messageId || capture.kind !== "uploaded_file" ||
        capture.sha256 !== capture.sourceProvenance.sha256 || capture.mimeType !== "image/png") return unavailable();
    const { object, content } = await readRuntimeObjectContent({
      db, runId, objectId: capture.value, signal: request.signal,
      authorizeWindow: () => db.transaction(authorize),
    });
    if (object.sha256 !== capture.sha256 || content.bytes.byteLength !== capture.byteSize) return unavailable();
    await db.transaction(authorize);
    const original = new URL(request.url).searchParams.get("view") === "original";
    const headers = new Headers(safeDownloadHeaders({ fileName: capture.fileName ?? "live-preview.png", mediaClass: "opaque" }));
    if (!original) {
      headers.delete("content-disposition");
      headers.set("content-type", "image/png");
    }
    headers.set("Content-Digest", objectDigest(capture.sha256));
    headers.set("Content-Length", String(content.bytes.byteLength));
    return new Response(new Uint8Array(content.bytes), { headers });
  } catch (error) {
    if (isMaisterError(error) && error.details?.reason === "resource_unavailable") return unavailable();
    return privateErrorResponse(error, "Read retained Scratch live preview capture");
  }
}
