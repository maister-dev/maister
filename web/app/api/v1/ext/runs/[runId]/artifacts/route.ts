import "server-only";

import type { NextResponse } from "next/server";

import { listExternalArtifacts } from "@/lib/runs/external-artifacts";
import { handleExternalEvidence } from "@/lib/runs/external-evidence";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;

  return handleExternalEvidence(
    req,
    {
      runId,
      scope: "runs:artifacts:read",
      endpoint: "GET /api/v1/ext/runs/[runId]/artifacts",
    },
    ({ db }) => listExternalArtifacts(db, runId, new URL(req.url).searchParams),
  );
}
