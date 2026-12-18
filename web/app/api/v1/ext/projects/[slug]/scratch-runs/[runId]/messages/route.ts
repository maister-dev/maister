import { dialogResponse } from "@/lib/scratch-runs/external-dialog";

type Route = { params: Promise<{ slug: string; runId: string }> };

export async function GET(request: Request, { params }: Route) {
  return dialogResponse(request, await params, "messages");
}

export async function POST(request: Request, { params }: Route) {
  return dialogResponse(request, await params, "send");
}
