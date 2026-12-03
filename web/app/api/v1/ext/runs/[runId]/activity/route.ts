import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import {
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "../ext-run-visibility";

import { installationReadAdapter } from "@/lib/agents/installation-facade";
import { getDb } from "@/lib/db/client";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";
import {
  parseRunActivityLimit,
  parseRunSinceId,
} from "@/lib/ext-activity/cursor";
import { parseActivitySalience } from "@/lib/ext-activity/salience";
import {
  getRunActivityResponse,
  serializeRunActivityResponse,
} from "@/lib/ext-activity/service";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { runProjectResolver } from "@/lib/tokens/run-project";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { actorUserIdForToken } from "@/lib/tokens/verify";

const ENDPOINT = "GET /api/v1/ext/runs/[runId]/activity";
const log = pino({
  name: "ext-run-activity-route",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

function extError(err: unknown): NextResponse {
  const unavailable = extRunUnavailableTo404(err);

  if (unavailable) return unavailable;
  if (isMaisterError(err)) {
    return NextResponse.json(
      { code: err.code, message: err.message },
      { status: httpStatusForExtCode(err.code) },
    );
  }

  throw err;
}

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;
  const db = getDb();
  const baseInstallation = installationReadAdapter(req, "activity", { runId });
  const installation: typeof baseInstallation = {
    ...baseInstallation,
    work: async (ctx) => {
      try {
        await assertScratchRunVisibleForActor(db, runId, null);
      } catch (error) {
        return extError(error);
      }

      return baseInstallation.work(ctx);
    },
  };

  return handleExt(
    req,
    {
      scopeLabel: "runs:read",
      installation,
      admitLibrarian: true,
      resolveProjectId: visibleRunProjectResolver(runId),
      endpoint: ENDPOINT,
      method: "GET",
      db,
    },
    async (ctx) => {
      try {
        const sinceId = parseRunSinceId(
          req.nextUrl.searchParams.get("sinceId"),
        );
        const limit = parseRunActivityLimit(
          req.nextUrl.searchParams.get("limit"),
        );
        const salience = parseActivitySalience(
          req.nextUrl.searchParams.get("salience"),
        );

        if ((await runProjectResolver(runId)({ db })) !== ctx.projectId)
          return NextResponse.json(
            { code: "NOT_FOUND", message: "run not found" },
            { status: 404 },
          );

        const viewerUserId = actorUserIdForToken(ctx.actor);

        await assertScratchRunVisibleForActor(db, runId, viewerUserId);

        const recipient = {
          kind: "token" as const,
          tokenId: ctx.actor.tokenId,
        };

        await assertRunKnowledgeDisclosure(db, recipient, runId);
        const response = await getRunActivityResponse(ctx.projectId, runId, {
          sinceId,
          limit,
          salience,
          client: db,
          recipient,
          viewerUserId,
        });

        if (!response) {
          return NextResponse.json(
            { code: "NOT_FOUND", message: "run not found" },
            { status: 404 },
          );
        }

        log.debug(
          {
            projectId: ctx.projectId,
            runId,
            sinceId,
            limit,
            salience,
            itemCount: response.items.length,
            hasMore: response.hasMore,
          },
          "served ext run activity",
        );

        await assertRunKnowledgeDisclosure(db, recipient, runId);
        await assertScratchRunVisibleForActor(db, runId, viewerUserId);

        return NextResponse.json(serializeRunActivityResponse(response), {
          status: 200,
        });
      } catch (err) {
        return extError(err);
      }
    },
  );
}
