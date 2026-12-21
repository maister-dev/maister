import "server-only";

import { agentCatalogResponse } from "@/lib/agents/external-http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string; agentId: string }> },
) {
  const { slug, agentId } = await params;

  return agentCatalogResponse(request, slug, agentId);
}
