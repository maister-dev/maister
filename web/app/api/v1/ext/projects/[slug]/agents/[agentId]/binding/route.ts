import "server-only";

import { bindingResponse } from "@/lib/agents/external-binding";

type Params = { params: Promise<{ slug: string; agentId: string }> };

export async function POST(request: Request, { params }: Params) {
  return bindingResponse(request, await params, "externalAgentAttach");
}

export async function PATCH(request: Request, { params }: Params) {
  return bindingResponse(request, await params, "externalAgentUpdate");
}
