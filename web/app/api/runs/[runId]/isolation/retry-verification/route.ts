import "server-only";

import { NextResponse } from "next/server";

import { getDb } from "@/lib/db/client";
import { isMaisterError } from "@/lib/errors";
import { retryRunIsolationVerificationForViewer } from "@/lib/execution-isolation/retry-verification";
import { parsePeekRunId, peekFailure } from "@/lib/runs/peek-http";
import { interactiveTaskLaunchPrincipal } from "@/lib/tasks/admission-types";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  try {
    const principal = await interactiveTaskLaunchPrincipal();

    assertInteractiveLaunchOrigin(request);
    const runId = parsePeekRunId((await params).runId);
    const result = await retryRunIsolationVerificationForViewer(
      getDb(),
      principal.userId,
      runId,
    );

    return NextResponse.json(
      { isolation: result.isolation },
      {
        status: result.status,
        headers: { "Cache-Control": "private, no-store" },
      },
    );
  } catch (error) {
    if (
      isMaisterError(error) &&
      error.code === "UNAUTHORIZED" &&
      error.details?.reason === "launch_interactive_origin_required"
    ) {
      return NextResponse.json(
        {
          code: "UNAUTHORIZED",
          reason: "launch_interactive_origin_required",
          message: "An interactive request must use the same origin",
        },
        { status: 403, headers: { "Cache-Control": "private, no-store" } },
      );
    }

    return peekFailure(error, {
      requestId: "retry-verification",
      operation: "retry_verification",
    });
  }
}
