import { agentStartResponse } from "@/lib/agents/external-launch";
export async function POST(
  request: Request,
  { params }: { params: Promise<{ slug: string; agentId: string }> },
) {
  return agentStartResponse(request, await params, "preflight");
}
