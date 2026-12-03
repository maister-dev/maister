import "server-only";

import { NextRequest, NextResponse } from "next/server";

import {
  extResourceNotFoundResponse,
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "../ext-run-visibility";

import { getDb } from "@/lib/db/client";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";
import { getRunReadiness } from "@/lib/queries/readiness";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { runProjectResolver } from "@/lib/tokens/run-project";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { actorUserIdForToken } from "@/lib/tokens/verify";

const ENDPOINT = "GET /api/v1/ext/runs/[runId]/readiness";

type RouteParams = { params: Promise<{ runId: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      scopeLabel: "readiness:read",
      admitLibrarian: true,
      resolveProjectId: visibleRunProjectResolver(runId),
      endpoint: ENDPOINT,
      method: "GET",
      db,
    },
    async (ctx) => {
      try {
        if ((await runProjectResolver(runId)({ db })) !== ctx.projectId)
          return extResourceNotFoundResponse();

        await assertScratchRunVisibleForActor(
          db,
          runId,
          actorUserIdForToken(ctx.actor),
        );

        const recipient = {
          kind: "token" as const,
          tokenId: ctx.actor.tokenId,
        };

        await assertRunKnowledgeDisclosure(db, recipient, runId);
        const readiness = await getRunReadiness(runId, ctx.projectId, db);

        if (!readiness) {
          return extResourceNotFoundResponse();
        }

        await assertRunKnowledgeDisclosure(db, recipient, runId);
        await assertScratchRunVisibleForActor(
          db,
          runId,
          actorUserIdForToken(ctx.actor),
        );

        return NextResponse.json(readiness, { status: 200 });
      } catch (error) {
        const unavailable = extRunUnavailableTo404(error);

        if (unavailable) return unavailable;
        if (isMaisterError(error))
          return NextResponse.json(
            { code: error.code, message: error.message },
            { status: httpStatusForExtCode(error.code) },
          );
        throw error;
      }
    },
  );
}
