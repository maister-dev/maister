import "server-only";

import type { NextResponse } from "next/server";

import { handleExternalEvidence } from "@/lib/runs/external-evidence";
import { readExternalWorktree } from "@/lib/runs/external-worktree";

export async function GET(
  req: Request,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;

  return handleExternalEvidence(
    req,
    {
      runId,
      scope: "runs:changes:read",
      endpoint: "GET /api/v1/ext/runs/[runId]/changes",
    },
    ({ db, run, tokenId }) =>
      readExternalWorktree({
        db,
        run,
        principal: { kind: "token", tokenId },
        resource: "changes",
        params: new URL(req.url).searchParams,
        signal: req.signal,
      }),
  );
}
