import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { librarianErrorResponse } from "@/lib/librarian/http";
import { personalFolderFromUrl } from "@/lib/personal-memory/page-http";
import { browsePersonalMemoryFolders } from "@/lib/personal-memory/page-reader";

export async function GET(request: NextRequest): Promise<NextResponse> {
  try {
    const owner = await requireActiveSession();
    const { path, limit, cursor } = personalFolderFromUrl(
      request.nextUrl.searchParams,
    );

    return privateJson(
      await browsePersonalMemoryFolders(getDb(), owner.id, path, limit, cursor),
    );
  } catch (error) {
    return librarianErrorResponse(error, "GET /api/librarian/memory/folders");
  }
}
