import "server-only";

import { agentCatalogResponse } from "@/lib/agents/external-http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ slug: string }> },
) {
  const { slug } = await params;

  return agentCatalogResponse(request, slug);
}
