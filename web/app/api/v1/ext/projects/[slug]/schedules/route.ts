import { recurringResponse } from "@/lib/run-schedules/external";

type Route = { params: Promise<{ slug: string }> };

export async function GET(request: Request, { params }: Route) {
  return recurringResponse(request, await params, "list");
}

export async function POST(request: Request, { params }: Route) {
  return recurringResponse(request, await params, "create");
}
