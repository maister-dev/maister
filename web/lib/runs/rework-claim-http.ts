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

// Allow-listed client-safe `MaisterError.details` keys for rework-claim HTTP
// responses. Internal host keys or cross-project run lists (`liveRunIds`,
// `hostKey`) are stripped at this boundary so they never leak across projects.
const SAFE_REWORK_CLAIM_DETAIL_KEYS = new Set<string>([
  "reason",
  "reasons",
  "nodeType",
  "artifactId",
  "path",
  "requestedRemote",
  "handoffRemote",
  "operatorCommitCount",
  "claimHeadSha",
  "remote",
  "trackingRef",
  "localSha",
  "remoteSha",
  "aheadBy",
  "behindBy",
  "command",
  "instructions",
  "liveCount",
  "cap",
  "blockingIntentId",
]);

function sanitizeReworkClaimDetails(
  details: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!details) return undefined;

  const filtered: Record<string, unknown> = {};
  let hasKeys = false;

  for (const [key, value] of Object.entries(details)) {
    if (SAFE_REWORK_CLAIM_DETAIL_KEYS.has(key)) {
      filtered[key] = value;
      hasKeys = true;
    }
  }

  return hasKeys ? filtered : undefined;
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
    const safeDetails = sanitizeReworkClaimDetails(
      err.details as Record<string, unknown> | undefined,
    );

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
        ...(safeDetails ? { details: safeDetails } : {}),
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
