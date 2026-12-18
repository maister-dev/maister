import type { NextResponse } from "next/server";

import { operationResponse } from "@/lib/tokens/external-operation-http";

export async function GET(
  request: Request,
  { params }: { params: Promise<{ operationId: string }> },
): Promise<NextResponse> {
  return operationResponse(request, (await params).operationId);
}
