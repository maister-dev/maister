import "server-only";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { authorizeRunBoundPublisher, RUN_ATTACHMENT_PUBLISH_SCOPE } from "@/lib/product-workspace/artifact-publisher";
import { readScopedRunMediaSources } from "@/lib/services/scoped-media-publication";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

const endpoint = "/api/v1/ext/runs/[runId]/attachments/sources";

export async function GET(request: Request, { params }: { params: Promise<{ runId: string }> }): Promise<Response> {
  const { runId } = await params;

  return handleOwnedExt(request, { endpoint, method: "GET", scopeLabel: RUN_ATTACHMENT_PUBLISH_SCOPE }, async ({ actor }) => {
    const db = getDb();
    const publisher = await authorizeRunBoundPublisher(db, actor, runId, RUN_ATTACHMENT_PUBLISH_SCOPE);

    return privateJson(await readScopedRunMediaSources(db, publisher, request.signal));
  }, (error) => isMaisterError(error) && error.details?.reason === "resource_unavailable"
    ? privateJson({ message: "not found" }, 404)
    : privateErrorResponse(error, endpoint));
}
