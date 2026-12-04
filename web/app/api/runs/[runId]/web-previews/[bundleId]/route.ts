import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { resolveRequestPublicOrigin } from "@/lib/auth/safe-redirect";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { readStaticWebPreview } from "@/lib/product-workspace/web-preview-bundles";
import { createWebPreviewSession, revokeWebPreviewSession } from "@/lib/product-workspace/web-preview-sessions";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type Context = { params: Promise<{ runId: string; bundleId: string }> };

function failure(error: unknown) {
  if (isMaisterError(error)) {
    const reason = error.details?.reason;
    if (reason === "resource_unavailable") return privateJson({ message: "Preview unavailable" }, 404);
    if (reason === "preview_origin_unavailable")
      return privateJson({ code: error.code, message: error.message, details: { reason } }, 412);
  }
  return privateErrorResponse(error, "Run web preview");
}

export async function GET(request: Request, { params }: Context) {
  try {
    const [{ runId, bundleId }, user] = await Promise.all([params, requireActiveSession()]);
    return await readStaticWebPreview(runId, bundleId, user.id, request.signal);
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const [{ runId, bundleId }, user] = await Promise.all([params, requireActiveSession()]);
    const session = await createWebPreviewSession(getDb(), {
      runId, bundleId, reviewerId: user.id,
      appOrigin: resolveRequestPublicOrigin({ headers: request.headers, nextUrl: new URL(request.url) }),
    });
    return privateJson(session, 201);
  } catch (error) {
    return failure(error);
  }
}

export async function DELETE(request: Request, { params }: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const [{ runId, bundleId }, user] = await Promise.all([params, requireActiveSession()]);
    const sessionId = new URL(request.url).searchParams.get("sessionId");
    if (!sessionId) return privateJson({ message: "Preview session is required" }, 400);
    await revokeWebPreviewSession(getDb(), { runId, bundleId, reviewerId: user.id, sessionId });
    return new Response(null, { status: 204, headers: { "Cache-Control": "private, no-store" } });
  } catch (error) {
    return failure(error);
  }
}
