import { onceResponse } from "@/lib/scheduled-launches/external-once";

type Route = { params: Promise<{ slug: string; scheduleId: string }> };

export async function GET(request: Request, { params }: Route) {
  return onceResponse(request, await params, "attempts");
}
