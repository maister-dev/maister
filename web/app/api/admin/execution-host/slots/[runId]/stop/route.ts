import "server-only";

import { NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { maisterErrorBody } from "@/app/api/runs/[runId]/workbench-lifecycle/route-utils";
import { httpStatusForAuthz, requireGlobalRole } from "@/lib/authz";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError } from "@/lib/errors";
import { SETTLED_RUN_STATUSES } from "@/lib/runs/run-status-sets";
import { stopOperationalSlotAsAdmin } from "@/lib/runs/stop";
import {
  isRunUnavailableError,
  unavailableScratchRun,
} from "@/lib/scratch-runs/visibility";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

const log = pino({
  name: "api-admin-slot-stop",
  level: process.env.LOG_LEVEL ?? "info",
});

const runIdSchema = z.string().uuid();
const settledRunStatus = z.enum(SETTLED_RUN_STATUSES);

type RouteParams = { params: Promise<{ runId: string }> };

function httpStatusForAdminStop(code: string, reason?: unknown): number {
  if (code === "PRECONDITION" && reason === "run_unavailable") return 404;

  const authz = httpStatusForAuthz(
    code as Parameters<typeof httpStatusForAuthz>[0],
  );

  if (authz !== null) return authz;

  switch (code) {
    case "CONFIG":
      return 400;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "EXECUTOR_UNAVAILABLE":
    case "ACP_PROTOCOL":
      return 503;
    default:
      return 500;
  }
}

export async function POST(
  req: Request,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    await requireGlobalRole("admin");
    assertInteractiveLaunchOrigin(req);

    if (!runIdSchema.safeParse(runId).success) {
      throw unavailableScratchRun();
    }

    const result = await stopOperationalSlotAsAdmin(runId);

    return NextResponse.json(
      {
        ok: result.ok,
        runId: result.runId,
        runStatus: result.runStatus,
        supervisorStopped: result.supervisorStopped,
      },
      {
        status: 200,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  } catch (err) {
    if (isRunUnavailableError(err)) {
      log.warn({ status: 404, reason: "run_unavailable" }, "admin operational stop rejected");
      return NextResponse.json(
        maisterErrorBody(err as Parameters<typeof maisterErrorBody>[0]),
        {
          status: 404,
          headers: { "Cache-Control": "private, no-store" },
        },
      );
    }

    if (isMaisterError(err)) {
      const status = httpStatusForAdminStop(err.code, err.details?.reason);

      log.warn(
        {
          code: err.code,
          reason: err.details?.reason,
          status,
        },
        "admin operational stop rejected",
      );

      const body = maisterErrorBody(err);
      const runStatus = settledRunStatus.safeParse(err.details?.runStatus);
      const publicBody =
        err.code === "CONFLICT" &&
        body.details?.reason === "slot_already_settled" &&
        runStatus.success
          ? { ...body, details: { ...body.details, runStatus: runStatus.data } }
          : body;

      return NextResponse.json(publicBody, {
        status,
        headers: { "Cache-Control": "private, no-store" },
      });
    }

    log.error(
      queryErrorDiagnostics(err),
      "admin operational stop unhandled error",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500, headers: { "Cache-Control": "private, no-store" } },
    );
  }
}
