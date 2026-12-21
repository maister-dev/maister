import type { NextResponse } from "next/server";

import { operationResponse } from "@/lib/tokens/external-operation-http";

export async function POST(request: Request): Promise<NextResponse> {
  return operationResponse(request);
}
