import type { NextResponse } from "next/server";

import {
  handleSpaceRepositoryRead,
  spaceRepositoryFileQuery,
} from "@/lib/spaces/repository-http";
import { readSpaceRepositoryFile } from "@/lib/spaces/repository-sources";

export function GET(request: Request): Promise<NextResponse> {
  return handleSpaceRepositoryRead(
    request,
    "/api/v1/ext/spaces/repository/file",
    spaceRepositoryFileQuery,
    readSpaceRepositoryFile,
  );
}
