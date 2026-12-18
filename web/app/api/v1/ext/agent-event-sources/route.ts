import type { NextResponse } from "next/server";

import {
  concealedSource,
  discoverEventSources,
  eventSourceQuery,
} from "@/lib/agents/external-event-sources";
import { handleOwnedExt } from "@/lib/tokens/owned-ext-handler";
import { privateJson, privateErrorResponse } from "@/lib/api/private-json";
import { getDb } from "@/lib/db/client";
import { tokenHasScope } from "@/lib/tokens/scopes";

const endpoint = "GET /api/v1/ext/agent-event-sources";
const missing = () =>
  privateJson({ code: "NOT_FOUND", message: "Event source unavailable" }, 404);

export async function GET(request: Request): Promise<NextResponse> {
  const params = new URL(request.url).searchParams;
  const parsed = eventSourceQuery.safeParse(Object.fromEntries(params));
  const legacy =
    parsed.success && parsed.data.variant === "legacy_project_webhook";

  return handleOwnedExt(
    request,
    {
      endpoint,
      method: "GET",
      scopeLabel: "agents:trigger",
      publicCredentials: parsed.success
        ? legacy
          ? ["U", "S"]
          : ["P"]
        : ["U", "S", "P"],
    },
    async ({ actor }) => {
      if (!parsed.success || new Set(params.keys()).size !== params.size)
        return privateJson(
          { code: "CONFIG", message: "Invalid event source query" },
          400,
        );
      if (!legacy && !tokenHasScope(actor.scopes, "assignments:submit"))
        return privateJson(
          {
            code: "UNAUTHORIZED",
            message: "Native webhook discovery requires assignments:submit",
          },
          403,
        );
      try {
        const sources = await getDb().transaction((tx) =>
          discoverEventSources(tx, actor, parsed.data),
        );

        return sources.length ? privateJson({ sources }) : missing();
      } catch (error) {
        if (concealedSource(error)) return missing();
        throw error;
      }
    },
    (error) => privateErrorResponse(error, endpoint),
  );
}
