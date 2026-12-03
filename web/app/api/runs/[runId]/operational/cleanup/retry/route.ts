import { type NextRequest, type NextResponse } from "next/server";

import { guardOperationalScratchRoute } from "../../../workbench-lifecycle/route-utils";

import { retryOperationalRoute } from "@/lib/runs/operational-route";

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;
  const blocked = await guardOperationalScratchRoute(runId, "recoverRun");

  if (blocked) return blocked;

  return retryOperationalRoute(req, runId);
}
