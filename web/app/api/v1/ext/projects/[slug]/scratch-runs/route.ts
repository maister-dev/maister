import { scratchResponse } from "@/lib/scratch-runs/external";

type Route = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Route) {
  return scratchResponse(request, await params, "list");
}

export async function POST(request: Request, { params }: Route) {
  return scratchResponse(request, await params, "start");
}
