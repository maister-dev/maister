import { and, desc, eq, lt } from "drizzle-orm";
import { z } from "zod";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { resolveRequestPublicOrigin } from "@/lib/auth/safe-redirect";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { runs, webPreviewBundles } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { publishWebPreviewBundle, webPreviewDeclaration } from "@/lib/product-workspace/web-preview-bundles";
import { isInteractiveWebPreviewAvailable } from "@/lib/product-workspace/web-preview-sessions";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { authorizeRunMediaPublisher, authorizeRunMediaReader } from "@/lib/services/workspace-media";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

type Context = { params: Promise<{ runId: string }> };

function failure(error: unknown) {
  return isMaisterError(error) && error.details?.reason === "resource_unavailable"
    ? privateJson({ message: "Preview unavailable" }, 404)
    : privateErrorResponse(error, "Run web previews");
}

export async function GET(request: Request, { params }: Context) {
  try {
    const [{ runId }, user] = await Promise.all([params, requireActiveSession()]);
    const url = new URL(request.url);
    const before = url.searchParams.get("before");
    if (before && !z.guid().safeParse(before).success)
      return privateJson({ message: "Invalid preview cursor" }, 400);
    const rows = await getDb().transaction(async (tx) => {
      await authorizeRunMediaReader(runId, user.id)(tx);
      return tx.select({ id: webPreviewBundles.id, label: webPreviewBundles.label, profile: webPreviewBundles.profile })
        .from(webPreviewBundles)
        .where(and(eq(webPreviewBundles.runId, runId), before ? lt(webPreviewBundles.id, before) : undefined))
        .orderBy(desc(webPreviewBundles.id)).limit(51);
    });
    const items = rows.slice(0, 50);
    return privateJson({ items, nextCursor: rows.length > 50 ? items.at(-1)?.id : null,
      interactiveAvailable: isInteractiveWebPreviewAvailable(resolveRequestPublicOrigin({ headers: request.headers, nextUrl: url })) });
  } catch (error) {
    return failure(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    assertInteractiveLaunchOrigin(request);
    const [{ runId }, user] = await Promise.all([params, requireActiveSession()]);
    const input = webPreviewDeclaration.safeParse(await readBoundedJson(request, 64 * 1024));
    if (!input.success) return privateJson({ message: "Invalid preview manifest" }, 422);
    const { bundle, replayed } = await publishWebPreviewBundle(getDb(), runId, input.data, {
      userId: user.id, authorize: async (tx) => {
        await authorizeRunMediaPublisher(tx, runId, user.id);
        const [run] = await tx.select({ projectId: runs.projectId }).from(runs).where(eq(runs.id, runId));
        if (!run?.projectId || !await lockProjectWriteGrant(tx, run.projectId, user.id, ["launchRun"]))
          throw new MaisterError("UNAUTHORIZED", "Project launch permission is required to publish a bundle");
      },
    });
    return privateJson({ bundleId: bundle.id, manifestDigest: bundle.manifestDigest }, replayed ? 200 : 201);
  } catch (error) {
    return failure(error);
  }
}
