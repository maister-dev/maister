import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { authorizeRunBoundPublisher, RUN_ATTACHMENT_PUBLISH_SCOPE } from "@/lib/product-workspace/artifact-publisher";
import { publishWebPreviewBundle, webPreviewDeclaration } from "@/lib/product-workspace/web-preview-bundles";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

export async function POST(request: Request, { params }: { params: Promise<{ runId: string }> }) {
  const { runId } = await params;
  return handleOwnedExt(request, {
    endpoint: "POST /api/v1/ext/runs/{runId}/web-previews", method: "POST",
    scopeLabel: RUN_ATTACHMENT_PUBLISH_SCOPE,
  }, async ({ actor }) => {
    const db = getDb();
    const producer = await authorizeRunBoundPublisher(db, actor, runId, RUN_ATTACHMENT_PUBLISH_SCOPE);
    const input = webPreviewDeclaration.safeParse(await readBoundedJson(request, 64 * 1024));
    if (!input.success) return privateJson({ message: "Invalid preview manifest" }, 422);
    const { bundle, replayed } = await publishWebPreviewBundle(db, runId, input.data, { authorize: producer.recheck });
    return privateJson({ bundleId: bundle.id, manifestDigest: bundle.manifestDigest }, replayed ? 200 : 201);
  }, (error) => privateErrorResponse(error, "Publish Run web preview"));
}
