import { NextResponse } from "next/server";

import { productPublicationError } from "@/lib/product-workspace/artifact-http";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import {
  productPublicationSchema,
  publishProductArtifact,
} from "@/lib/product-workspace/artifact-publication";
import {
  authorizeProductPublisher,
  PRODUCT_ARTIFACT_SCOPE,
} from "@/lib/product-workspace/artifact-publisher";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";

export async function POST(
  request: Request,
  {
    params,
  }: {
    params: Promise<{ runId: string }>;
  },
): Promise<Response> {
  const { runId } = await params;

  return handleOwnedExt(
    request,
    {
      endpoint: "/api/v1/ext/runs/[runId]/product-artifacts",
      method: "POST",
      scopeLabel: PRODUCT_ARTIFACT_SCOPE,
    },
    async ({ actor }) => {
      const db = getDb();
      const publisher = await authorizeProductPublisher(db, actor, runId);
      const parsed = productPublicationSchema.safeParse(
        await readBoundedJson(request, 400_000),
      );

      if (!parsed.success)
        throw new MaisterError("CONFIG", "Invalid Product publication");
      const result = await publishProductArtifact(db, publisher, parsed.data);

      return NextResponse.json(result.receipt, {
        status:
          result.receipt.state === "pending"
            ? 202
            : result.replayed
              ? 200
              : 201,
        headers: { "Cache-Control": "private, no-store" },
      });
    },
    productPublicationError,
  );
}
