import { automationResponse } from "@/lib/scheduled-launches/external-automations";

type Route = { params: Promise<{ slug: string }> };

export async function POST(request: Request, { params }: Route) {
  return automationResponse(request, await params, "preview");
}
