import { scratchInputResponse } from "@/lib/scratch-runs/external-inputs";

type Route = { params: Promise<{ slug: string }> };

export async function POST(request: Request, { params }: Route) {
  return scratchInputResponse(request, await params, "reserve");
}
