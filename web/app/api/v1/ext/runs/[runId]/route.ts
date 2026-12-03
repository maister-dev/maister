import "server-only";

import { NextRequest, NextResponse } from "next/server";

import {
  extResourceNotFoundResponse,
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "./ext-run-visibility";

import { installationReadAdapter } from "@/lib/agents/installation-facade";
import { getDb } from "@/lib/db/client";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";
import { assertScratchRunVisibleForActor } from "@/lib/scratch-runs/visibility";
import { getRunDTO } from "@/lib/services/runs";
import { runProjectResolver } from "@/lib/tokens/run-project";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";
import { actorUserIdForToken } from "@/lib/tokens/verify";

const ENDPOINT = "GET /api/v1/ext/runs/[runId]";

type RouteParams = { params: Promise<{ runId: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;
  const db = getDb();
  const baseInstallation = installationReadAdapter(req, "runs", { id: runId });
  const installation: typeof baseInstallation = {
    ...baseInstallation,
    work: async (ctx) => {
      try {
        await assertScratchRunVisibleForActor(db, runId, null);
      } catch (error) {
        const unavailable = extRunUnavailableTo404(error);

        if (unavailable) return unavailable;

        throw error;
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
        const run = await getRunDTO(runId, ctx.projectId, db);

        if (!run) {
          return extResourceNotFoundResponse();
        }

        await assertRunKnowledgeDisclosure(db, recipient, runId);
        await assertScratchRunVisibleForActor(
          db,
          runId,
          actorUserIdForToken(ctx.actor),
        );

        return NextResponse.json(run, { status: 200 });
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
