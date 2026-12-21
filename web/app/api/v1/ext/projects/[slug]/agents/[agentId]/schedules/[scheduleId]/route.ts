import { agentScheduleResponse } from "@/lib/agents/external-schedules";

type Route = {
  params: Promise<{ slug: string; agentId: string; scheduleId: string }>;
};

export async function GET(request: Request, { params }: Route) {
  return agentScheduleResponse(request, await params, "get");
}

export async function PATCH(request: Request, { params }: Route) {
  return agentScheduleResponse(request, await params, "update");
}
