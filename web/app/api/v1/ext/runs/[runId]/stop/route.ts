import "server-only";

import { and, eq } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import {
  extResourceNotFoundResponse,
  assertTokenControl,
  extRunUnavailableTo404,
  visibleRunProjectResolver,
} from "../ext-run-visibility";

import {
  isJsonBodyTooLargeError,
  readBoundedJson,
} from "@/lib/http/bounded-json";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { tokenAuditIdentity } from "@/lib/tokens/audit";
import {
  handleExt,
  httpStatusForExtCode,
  recordRequiredTokenAudit,
  unknownLibrarianEffectResponse,
} from "@/lib/tokens/ext-handler";
import { actorUserIdForToken } from "@/lib/tokens/verify";
import { stopWorkbenchRunForToken } from "@/lib/workbench-lifecycle/service";
import { isStoppableRunStatus } from "@/lib/workbench-lifecycle/policy";

const ENDPOINT = "POST /api/v1/ext/runs/[runId]/stop";
const bodySchema = z.object({}).strict();

type RouteParams = { params: Promise<{ runId: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      scopeLabel: "runs:cancel",
      endpoint: ENDPOINT,
      method: "POST",
      admitLibrarian: true,
      checkPublicAction: true,
      resolveProjectId: visibleRunProjectResolver(runId),
      resolveLibrarianProjectId: visibleRunProjectResolver(runId),
      successAuditInWork: true,
      idempotency: {
        kind: "run_stop",
        target: { runId },
        parseBody: async (request) =>
          bodySchema.parse(
            await readBoundedJson(request, 16 * 1024, undefined, {
              requireContentType: false,
            }),
          ),
      },
      db,
    },
    async (ctx) => {
      try {
        bodySchema.parse(
          await readBoundedJson(req, 16 * 1024, undefined, {
            requireContentType: false,
          }),
        );
      } catch (err) {
        if (isJsonBodyTooLargeError(err)) {
          return NextResponse.json(
            {
              code: "CONFIG",
              message: err instanceof Error ? err.message : "body too large",
              details: { reason: "json_body_too_large" },
            },
            { status: 413 },
          );
        }

        return NextResponse.json(
          {
            code: "CONFIG",
            message: `invalid body: ${(err as Error).message}`,
          },
          { status: 422 },
        );
      }

      const [run] = await db
        .select({ id: runs.id, status: runs.status })
        .from(runs)
        .where(and(eq(runs.id, runId), eq(runs.projectId, ctx.projectId)));

      if (!run) {
        return extResourceNotFoundResponse();
      }

      const ownerUserId = actorUserIdForToken(ctx.actor);

      try {
        await assertTokenControl(db, runId, ctx.actor);
      } catch (err) {
        const unavailable = extRunUnavailableTo404(err);

        if (unavailable) return unavailable;

        throw err;
      }

      if (!isStoppableRunStatus(run.status)) {
        return NextResponse.json(
          {
            code: "PRECONDITION",
            message: `run ${runId} cannot be stopped from ${run.status}`,
          },
          { status: httpStatusForExtCode("PRECONDITION") },
        );
      }

      try {
        const stopped = await stopWorkbenchRunForToken(runId, {
          projectId: ctx.projectId,
          ...(ownerUserId !== null ? { ownerUserId } : {}),
        });
        const receipt = { runId, status: stopped.runStatus };

        await db.transaction(async (tx) => {
          await recordRequiredTokenAudit(
            {
              ...tokenAuditIdentity(ctx.actor),
              projectId: ctx.projectId,
              scopeUsed: "runs:cancel",
              endpoint: ENDPOINT,
              method: "POST",
              result: "ok",
              statusCode: 200,
              operationId: ctx.operationId,
              operation: ctx.operationId
                ? {
                    id: ctx.operationId,
                    result: { statusCode: 200, body: receipt },
                  }
                : undefined,
            },
            tx,
          );
        });

        return NextResponse.json(receipt);
      } catch (err) {
        const unavailable = extRunUnavailableTo404(err);

        if (unavailable) return unavailable;
        if (ctx.operationId) {
          return unknownLibrarianEffectResponse(
            {
              actor: ctx.actor,
              projectId: ctx.projectId,
              operationId: ctx.operationId,
              scopeLabel: "runs:cancel",
              endpoint: ENDPOINT,
              method: "POST",
              error: err,
            },
            db,
          );
        }
        if (!isMaisterError(err)) throw err;

        return NextResponse.json(
          { code: err.code, message: err.message, details: err.details },
          {
            status: httpStatusForExtCode(err.code),
          },
        );
      }
    },
  );
}
