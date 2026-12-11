import "server-only";

import { type NextRequest, type NextResponse } from "next/server";

import { handlePersonalMemoryRead } from "@/lib/personal-memory/ext-read";
import { personalRevisionFromUrl } from "@/lib/personal-memory/page-http";
import { openPersonalMemoryPage } from "@/lib/personal-memory/page-reader";

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ itemId: string }> },
): Promise<NextResponse> {
  return handlePersonalMemoryRead(
    request,
    "GET /api/v1/ext/librarian/memory/[itemId]",
    async (db, ownerId, authorize) =>
      openPersonalMemoryPage(
        db,
        ownerId,
        {
          ...(await params),
          revision: personalRevisionFromUrl(request.nextUrl.searchParams),
        },
        authorize,
      ),
  );
}
