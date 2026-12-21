import { scratchInputResponse } from "@/lib/scratch-runs/external-inputs";

type Route = { params: Promise<{ slug: string; uploadId: string }> };

export async function GET(request: Request, { params }: Route) {
  return scratchInputResponse(request, await params, "status");
}
