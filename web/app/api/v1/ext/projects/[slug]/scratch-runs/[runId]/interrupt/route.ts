import { scratchControlResponse } from "@/lib/scratch-runs/external-control";

type Route = { params: Promise<{ slug: string; runId: string }> };

export async function POST(request: Request, { params }: Route) {
  return scratchControlResponse(request, await params, "interrupt");
}
