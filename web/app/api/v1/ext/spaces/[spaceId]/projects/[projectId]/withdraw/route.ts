import { spaceResponse } from "@/lib/spaces/external-http";

type Route = { params: Promise<{ spaceId: string; projectId: string }> };

export async function POST(request: Request, { params }: Route) {
  return spaceResponse(request, await params, "project_withdraw");
}
