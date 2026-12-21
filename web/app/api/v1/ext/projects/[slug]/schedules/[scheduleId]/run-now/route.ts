import { recurringResponse } from "@/lib/run-schedules/external";

type Route = { params: Promise<{ slug: string; scheduleId: string }> };

export async function POST(request: Request, { params }: Route) {
  return recurringResponse(request, await params, "run-now");
}
