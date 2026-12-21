import { agreementResponse } from "@/lib/spaces/external-agreements";

type Route = { params: Promise<{ discussionId: string; proposalId: string }> };

export async function POST(request: Request, { params }: Route) {
  return agreementResponse(request, await params, "confirm");
}
