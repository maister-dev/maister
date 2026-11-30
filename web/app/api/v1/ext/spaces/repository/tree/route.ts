import type { NextResponse } from "next/server";

import {
  handleSpaceRepositoryRead,
  spaceRepositoryTreeQuery,
} from "@/lib/spaces/repository-http";
import { listSpaceRepositoryTree } from "@/lib/spaces/repository-sources";

export function GET(request: Request): Promise<NextResponse> {
  return handleSpaceRepositoryRead(
    request,
    "/api/v1/ext/spaces/repository/tree",
    spaceRepositoryTreeQuery,
    listSpaceRepositoryTree,
  );
}
