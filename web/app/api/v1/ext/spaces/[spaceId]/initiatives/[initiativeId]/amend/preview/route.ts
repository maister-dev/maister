import { agreementResponse } from "@/lib/spaces/external-agreements";

type Route = { params: Promise<{ spaceId: string; initiativeId: string }> };

export async function POST(request: Request, { params }: Route) {
  return agreementResponse(request, await params, "amendPreview");
}
