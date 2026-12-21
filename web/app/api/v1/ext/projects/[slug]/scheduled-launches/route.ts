import { onceResponse } from "@/lib/scheduled-launches/external-once";

type Route = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Route) {
  return onceResponse(request, await params, "list");
}

export async function POST(request: Request, { params }: Route) {
  return onceResponse(request, await params, "create");
}
