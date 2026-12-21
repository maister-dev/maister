import { scratchHandoffResponse } from "@/lib/scratch-runs/external-handoff";

type Route = { params: Promise<{ slug: string; runId: string }> };

export async function POST(request: Request, { params }: Route) {
  return scratchHandoffResponse(request, await params, "preview");
}
