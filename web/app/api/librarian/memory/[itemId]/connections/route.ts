import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { librarianErrorResponse } from "@/lib/librarian/http";
import { personalConnectionFromUrl } from "@/lib/personal-memory/page-http";
import { traversePersonalMemoryConnections } from "@/lib/personal-memory/page-reader";

type RouteContext = { params: Promise<{ itemId: string }> };

export async function GET(
  request: NextRequest,
  context: RouteContext,
): Promise<NextResponse> {
  try {
    const owner = await requireActiveSession();
    const { itemId } = await context.params;
    const query = personalConnectionFromUrl(request.nextUrl.searchParams);

    return privateJson(
      await traversePersonalMemoryConnections(getDb(), owner.id, {
        itemId,
        ...query,
      }),
    );
  } catch (error) {
    return librarianErrorResponse(
      error,
      "GET /api/librarian/memory/[itemId]/connections",
    );
  }
}
