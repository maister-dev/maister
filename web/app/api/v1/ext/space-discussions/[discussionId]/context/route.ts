import { discussionResponse } from "@/lib/spaces/external-discussions";

type Route = { params: Promise<{ discussionId: string }> };

export async function GET(request: Request, { params }: Route) {
  return discussionResponse(request, await params, "context");
}
