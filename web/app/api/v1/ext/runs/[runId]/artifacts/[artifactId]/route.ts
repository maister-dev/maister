import "server-only";

import type { NextResponse } from "next/server";

import { readExternalArtifact } from "@/lib/runs/external-artifacts";
import { handleExternalEvidence } from "@/lib/runs/external-evidence";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ runId: string; artifactId: string }> },
): Promise<NextResponse> {
  const { runId, artifactId } = await params;

  return handleExternalEvidence(
    req,
    {
      runId,
      scope: "runs:artifacts:read",
      endpoint: "GET /api/v1/ext/runs/[runId]/artifacts/[artifactId]",
    },
    ({ db, authorizeWindow }) => readExternalArtifact(db, runId, artifactId, req.signal, authorizeWindow),
  );
}
