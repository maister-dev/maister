import "server-only";

import type { Db } from "@/lib/execution-host/db";

import { NextRequest, NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { listProjectTaskTargets } from "@/lib/queries/project-catalog";
import { assertTaskTargetsCatalogAuthority } from "@/lib/tasks/qualifier-authority";
import { handleExt, httpStatusForExtCode } from "@/lib/tokens/ext-handler";

const ENDPOINT_TASK_TARGETS_GET =
  "GET /api/v1/ext/projects/[slug]/task-targets";

type RouteParams = { params: Promise<{ slug: string }> };

export async function GET(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug } = await params;
  const db = getDb();

  return handleExt(
    req,
    {
      slug,
      scopeLabel: "tasks:triage",
      checkPublicAction: true,
      endpoint: ENDPOINT_TASK_TARGETS_GET,
      method: "GET",
      db,
    },
    async (ctx) => {
      try {
        await assertTaskTargetsCatalogAuthority(db as Db, {
          projectId: ctx.projectId,
          actor: ctx.actor,
        });
      } catch (err) {
        if (isMaisterError(err)) {
          return NextResponse.json(
            {
              code: err.code,
              message: err.message,
              ...(err.details !== undefined ? { details: err.details } : {}),
            },
            {
              status: httpStatusForExtCode(err.code),
              headers: { "Cache-Control": "private, no-store" },
            },
          );
        }
        throw err;
      }

      const catalog = await listProjectTaskTargets(ctx.projectId, db as Db);

      return NextResponse.json(catalog, {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
      });
    },
  );
}
