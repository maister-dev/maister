import { visibleRunProjectResolver } from "../ext-run-visibility";

import { retryResponse } from "@/lib/agents/external-attempts";
export async function POST(
  request: Request,
  { params }: { params: Promise<{ runId: string }> },
) {
  const { runId } = await params;

  return retryResponse(request, runId, visibleRunProjectResolver(runId));
}
