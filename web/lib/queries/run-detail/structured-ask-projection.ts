import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { getRunDetail, RunPendingHitl } from "@/lib/queries/run";

import { and, eq, inArray } from "drizzle-orm";

import { hitlRequests } from "@/lib/db/schema";
import { projectSessionRunStructuredAsk } from "@/lib/services/structured-ask-references";
import { structuredAskDeclaration } from "@/lib/structured-ask";

type RunDetail = NonNullable<Awaited<ReturnType<typeof getRunDetail>>>;

export type ProjectedStructuredAsk = NonNullable<
  Awaited<ReturnType<typeof projectSessionRunStructuredAsk>>
>;

export type RunStructuredAskProjection = {
  structuredAskIds: string[];
  structuredAsks: Map<string, ProjectedStructuredAsk>;
};

export async function loadRunStructuredAskProjections(
  db: Db,
  userId: string,
  detail: Pick<RunDetail, "runId" | "projectId"> & {
    pendingHitls: readonly Pick<RunPendingHitl, "hitlRequestId" | "schema">[];
  },
): Promise<RunStructuredAskProjection> {
  const structuredAskIds = detail.pendingHitls
    .filter(({ schema }) => structuredAskDeclaration(schema) !== undefined)
    .map(({ hitlRequestId }) => hitlRequestId);
  const structuredAsks = new Map<string, ProjectedStructuredAsk>();

  if (structuredAskIds.length === 0) {
    return { structuredAskIds, structuredAsks };
  }

  const rows = await db
    .select({
      id: hitlRequests.id,
      schema: hitlRequests.schema,
      response: hitlRequests.response,
    })
    .from(hitlRequests)
    .where(
      and(
        eq(hitlRequests.runId, detail.runId),
        inArray(hitlRequests.id, structuredAskIds),
      ),
    );

  await Promise.all(
    rows.map(async ({ id, schema, response }) => {
      const definition = await projectSessionRunStructuredAsk(
        db,
        userId,
        { runId: detail.runId, projectId: detail.projectId },
        schema,
        response,
      );

      if (definition) structuredAsks.set(id, definition);
    }),
  );

  return { structuredAskIds, structuredAsks };
}
