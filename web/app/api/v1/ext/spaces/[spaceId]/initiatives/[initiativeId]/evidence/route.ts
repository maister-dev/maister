import { reviewResponse } from "@/lib/spaces/external-review";

type Route = { params: Promise<{ spaceId: string; initiativeId: string }> };

export async function POST(request: Request, { params }: Route) {
  return reviewResponse(request, await params, "evidence");
}
