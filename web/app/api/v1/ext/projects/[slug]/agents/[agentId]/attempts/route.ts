import { attemptsResponse } from "@/lib/agents/external-attempts";
export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; agentId: string }> },
) {
  return attemptsResponse(request, await params);
}
