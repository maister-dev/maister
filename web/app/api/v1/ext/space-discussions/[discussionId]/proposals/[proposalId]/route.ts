import { proposalResponse } from "@/lib/spaces/external-proposals";

type Route = { params: Promise<{ discussionId: string; proposalId: string }> };

export async function GET(request: Request, { params }: Route) {
  return proposalResponse(request, await params, "get");
}

export async function PATCH(request: Request, { params }: Route) {
  return proposalResponse(request, await params, "edit");
}
