import { initiativeResponse } from "@/lib/spaces/external-initiatives";

type Route = { params: Promise<{ spaceId: string }> };

export async function GET(request: Request, { params }: Route) {
  return initiativeResponse(request, await params, "list");
}
