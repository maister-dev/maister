import { recurringResponse } from "@/lib/run-schedules/external";

type Route = { params: Promise<{ slug: string; scheduleId: string }> };

export async function GET(request: Request, { params }: Route) {
  return recurringResponse(request, await params, "get");
}

export async function PATCH(request: Request, { params }: Route) {
  return recurringResponse(request, await params, "update");
}
