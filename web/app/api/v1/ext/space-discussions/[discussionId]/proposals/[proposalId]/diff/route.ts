import { proposalResponse } from "@/lib/spaces/external-proposals";

type Route = { params: Promise<{ discussionId: string; proposalId: string }> };

export async function POST(request: Request, { params }: Route) {
  return proposalResponse(request, await params, "diff");
}
