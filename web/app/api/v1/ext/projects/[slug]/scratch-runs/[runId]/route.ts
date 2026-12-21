import { scratchResponse } from "@/lib/scratch-runs/external";

type Route = { params: Promise<{ slug: string; runId: string }> };

export async function GET(request: Request, { params }: Route) {
  return scratchResponse(request, await params, "get");
}
