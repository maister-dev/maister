import { agentScheduleResponse } from "@/lib/agents/external-schedules";

type Route = { params: Promise<{ slug: string; agentId: string }> };

export async function GET(request: Request, { params }: Route) {
  return agentScheduleResponse(request, await params, "list");
}

export async function POST(request: Request, { params }: Route) {
  return agentScheduleResponse(request, await params, "create");
}
