import { spaceResponse } from "@/lib/spaces/external-http";

type Route = { params: Promise<{ spaceId: string; referenceId: string }> };

export async function POST(request: Request, { params }: Route) {
  return spaceResponse(request, await params, "reference_unlink");
}
