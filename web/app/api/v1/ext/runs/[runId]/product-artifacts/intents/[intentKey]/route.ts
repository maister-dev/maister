import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  productPublicationIntentKeySchema,
  readProductPublication,
} from "@/lib/product-workspace/artifact-publication";
import {
  authorizeProductPublisher,
  PRODUCT_ARTIFACT_SCOPE,
} from "@/lib/product-workspace/artifact-publisher";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { productPublicationError } from "@/lib/product-workspace/artifact-http";

export async function GET(
  request: Request,
  {
    params,
  }: {
    params: Promise<{ runId: string; intentKey: string }>;
  },
): Promise<Response> {
  const { runId, intentKey } = await params;

  return handleOwnedExt(
    request,
    {
      scopeLabel: PRODUCT_ARTIFACT_SCOPE,
      method: "GET",
      endpoint:
        "/api/v1/ext/runs/[runId]/product-artifacts/intents/[intentKey]",
    },
    async ({ actor }) => {
      const db = getDb();
      const publisher = await authorizeProductPublisher(db, actor, runId);

      if (!productPublicationIntentKeySchema.safeParse(intentKey).success)
        throw new MaisterError("CONFIG", "Invalid publication intent key");
      const receipt = await readProductPublication(db, publisher, intentKey);

      if (!receipt)
        throw new MaisterError("PRECONDITION", "Publication unavailable");

      return NextResponse.json(receipt, {
        headers: { "Cache-Control": "private, no-store" },
      });
    },
    productPublicationError,
  );
}
