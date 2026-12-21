import { spaceResponse } from "@/lib/spaces/external-http";

type Route = { params: Promise<{ spaceId: string }> };

export async function GET(request: Request, { params }: Route) {
  return spaceResponse(request, await params, "references");
}

export async function POST(request: Request, { params }: Route) {
  return spaceResponse(request, await params, "reference_link");
}
