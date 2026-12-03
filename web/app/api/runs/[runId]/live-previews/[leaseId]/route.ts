import { z } from "zod";

import { objectDigest } from "../../../../../../../runtime/object-integrity";
import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { readManagedLivePreviewLogs, stopManagedLivePreview } from "@/lib/execution-host/live-preview-leases";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { closeLivePreviewBrowser, inputLivePreviewBrowser, livePreviewFrameEvents, livePreviewInput,
  openLivePreviewBrowser, readLivePreviewFrame, StaleLivePreviewFrameError } from "@/lib/product-workspace/live-preview-browser";
import { issueLivePreviewCapture } from "@/lib/product-workspace/live-preview-capture";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type Context = { params: Promise<{ runId: string; leaseId: string }> };
const input = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("open") }),
  z.strictObject({ kind: z.literal("input"), sessionId: z.guid(), action: livePreviewInput }),
]);

async function owner({ params }: Context) {
  const [{ runId, leaseId }, actor] = await Promise.all([params, requireActiveSession()]);
  return { runId, leaseId, userId: actor.id };
}

export async function GET(request: Request, context: Context) {
  try {
    const scope = await owner(context);
    const db = getDb();
    const query = new URL(request.url).searchParams;
    if (query.get("logs") === "1")
      return privateJson({ text: await readManagedLivePreviewLogs(db, scope.runId, scope.leaseId, scope.userId) });
    const sessionId = z.guid().safeParse(query.get("sessionId"));
    if (!sessionId.success) return privateJson({ message: "Live preview browser session is required" }, 400);
    if (query.get("events") === "1")
      return new Response(await livePreviewFrameEvents(db, scope, sessionId.data, request.signal), {
        headers: { "Content-Type": "text/event-stream", "Cache-Control": "private, no-store", "X-Accel-Buffering": "no" },
      });
    const frame = z.guid().safeParse(query.get("frame"));
    if (!frame.success) return privateJson({ message: "The displayed frame is required" }, 400);
    const image = await readLivePreviewFrame(db, scope, sessionId.data, frame.data);
    const receipt = query.get("capture") === "1" ? issueLivePreviewCapture({
      runId: scope.runId, userId: scope.userId, capture: {
        kind: "live_preview_frame", leaseId: scope.leaseId, sessionId: sessionId.data, frameId: frame.data,
        viewport: image.viewport, sha256: image.digest,
      },
    }) : undefined;
    return new Response(new Uint8Array(image.png), { headers: {
      "Content-Type": "image/png", "Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff",
      "Content-Length": String(image.png.byteLength),
      "Content-Digest": objectDigest(image.digest),
      "X-Maister-Viewport": `${image.viewport.width}x${image.viewport.height}`,
      ...(receipt ? { "X-Maister-Capture-Receipt": receipt } : {}),
    } });
  } catch (error) {
    return privateErrorResponse(error, "Read Run live preview");
  }
}

export async function POST(request: Request, context: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const scope = await owner(context);
    const db = getDb();
    const action = input.safeParse(await readBoundedJson(request, 16 * 1024));
    if (!action.success) return privateJson({ message: "Invalid live preview input" }, 422);
    if (action.data.kind === "open") return privateJson(await openLivePreviewBrowser(db, scope), 201);
    return privateJson(await inputLivePreviewBrowser(db, scope, action.data.sessionId, action.data.action));
  } catch (error) {
    if (error instanceof StaleLivePreviewFrameError) return privateJson({
      code: error.code, message: error.message, details: error.details, frame: error.frame,
    }, 409);
    return privateErrorResponse(error, "Operate Run live preview browser");
  }
}

export async function DELETE(request: Request, context: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const scope = await owner(context);
    const db = getDb();
    const sessionId = new URL(request.url).searchParams.get("sessionId");
    if (sessionId) await closeLivePreviewBrowser(db, scope, sessionId);
    else await stopManagedLivePreview(db, scope.runId, scope.leaseId, scope.userId);
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return privateErrorResponse(error, "Stop Run live preview");
  }
}
