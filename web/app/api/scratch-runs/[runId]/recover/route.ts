import "server-only";

import type { NextRequest } from "next/server";

import { NextResponse } from "next/server";
import pino from "pino";

import { scratchRouteErrorResponse } from "@/app/api/scratch-runs/scratch-route-error";
import { requireActiveSession } from "@/lib/authz";
import { MaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { SCRATCH_MAX_JSON_BODY_BYTES } from "@/lib/scratch-runs/canonical-input";
import {
  recoverBodySchema,
  recoverScratchRun,
} from "@/lib/scratch-runs/recover";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-scratch-recover",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    // Auth-first: before the body is parsed or any row is read, so an
    // unauthenticated caller learns neither the body schema nor the run.
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    log.debug(
      {
        route: "POST /api/scratch-runs/[runId]/recover",
        runId,
        userId: user.id,
      },
      "scratch recover request",
    );

    const response = await recoverScratchRun({
      runId,
      userId: user.id,
      authMode: "session",
      parseBody: async () => {
        const rawBody = await readBoundedJson(req, SCRATCH_MAX_JSON_BODY_BYTES);
        const parsedBody = recoverBodySchema.safeParse(rawBody);

        if (!parsedBody.success) {
          throw new MaisterError("CONFIG", "Invalid recovery request body", {
            details: { reason: "invalid_request_body" },
          });
        }

        return parsedBody.data;
      },
    });

    return NextResponse.json(response.body, { status: response.status });
  } catch (err) {
    return scratchRouteErrorResponse(err, {
      log,
      route: "POST /api/scratch-runs/[runId]/recover",
      runId,
    });
  }
}
