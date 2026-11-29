import "server-only";

import type { Logger } from "pino";

import { NextResponse } from "next/server";

import { isMaisterError } from "@/lib/errors";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";

export function reworkClaimHttpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
    case "ACCOUNT_INACTIVE":
      return 403;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "CONFIG":
      return 400;
    case "EXECUTOR_UNAVAILABLE":
      return 503;
    default:
      return 500;
  }
}

export function reworkClaimErrorResponse(
  err: unknown,
  ctx: { runId: string; operation: "claim" | "return" | "release" },
  log: Logger,
): NextResponse {
  if (isMaisterError(err)) {
    if (
      err.details?.reason === "launch_interactive_origin_required" ||
      err.details?.reason === "launch_origin_configuration_invalid"
    ) {
      return taskLaunchErrorResponse(err);
    }

    const status = reworkClaimHttpStatusForCode(err.code);

    log.warn(
      {
        runId: ctx.runId,
        operation: ctx.operation,
        code: err.code,
        reason: err.details?.reason ?? null,
        message: err.message,
        status,
      },
      `rework ${ctx.operation} refused`,
    );

    return NextResponse.json(
      {
        code: err.code,
        message: err.message,
        ...(err.details ? { details: err.details } : {}),
      },
      { status },
    );
  }

  const message = err instanceof Error ? err.message : String(err);

  log.error(
    { runId: ctx.runId, operation: ctx.operation, err: message },
    `rework ${ctx.operation} unhandled error`,
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}
