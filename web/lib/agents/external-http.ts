import "server-only";

import { NextResponse } from "next/server";
import { z } from "zod";

import { readAgentCatalog } from "./external-catalog";

import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";

const pagination = z.strictObject({
  cursor: z.string().min(1).max(2048).optional(),
  limit: z
    .string()
    .regex(/^[1-9][0-9]?$|^100$/)
    .transform(Number)
    .optional(),
});

export function agentError(error: unknown) {
  if (!isMaisterError(error)) throw error;
  if (error.details?.reason === "activity_not_found")
    return NextResponse.json(
      { code: "NOT_FOUND", message: "Agent unavailable" },
      { status: 404 },
    );

  return NextResponse.json(
    {
      code: error.code,
      message: "Agent operation unavailable",
      details: { reason: error.details?.reason },
    },
    { status: httpStatusForExtCode(error.code) },
  );
}

export async function agentCatalogResponse(
  request: Request,
  slug: string,
  agentId?: string,
) {
  const db = getDb();

  return handleExt(
    request,
    {
      slug,
      scopeLabel: "agents:read",
      publicCredentials: ["P", "U", "S"],
      db,
      method: "GET",
      endpoint:
        "GET /api/v1/ext/projects/[slug]/agents" +
        (agentId ? "/[agentId]" : ""),
    },
    async (ctx) => {
      const params = new URL(request.url).searchParams;
      const query = pagination.safeParse(Object.fromEntries(params));

      if (
        !query.success ||
        (agentId !== undefined &&
          (!agentId || agentId.length > 256 || params.size)) ||
        params.size !== Object.keys(query.data).length
      )
        return NextResponse.json(
          { code: "CONFIG", message: "Invalid catalog request" },
          { status: 400 },
        );
      try {
        const result = await readAgentCatalog(db, ctx.projectId, ctx.actor, {
          ...query.data,
          limit: query.data.limit ?? 50,
          agentId,
        });

        if (agentId && !result.items.length)
          return NextResponse.json(
            { code: "NOT_FOUND", message: "Agent unavailable" },
            { status: 404 },
          );

        return NextResponse.json(agentId ? result.items[0] : result);
      } catch (error) {
        return agentError(error);
      }
    },
  );
}
