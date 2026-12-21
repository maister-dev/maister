import { onceResponse } from "@/lib/scheduled-launches/external-once";

type Route = { params: Promise<{ slug: string; scheduleId: string }> };

export async function POST(request: Request, { params }: Route) {
  return onceResponse(request, await params, "run-now");
}
