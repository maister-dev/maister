import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  parseOptionalSpaceJson,
  requireSpaceIfMatch,
  spaceErrorResponse,
  spaceJson,
} from "@/lib/spaces/http";
import {
  spaceProjectEnrollBodySchema,
  spaceUuidSchema,
} from "@/lib/spaces/schemas";
import { enrollSpaceProject, withdrawSpaceProject } from "@/lib/spaces/store";

type RouteParams = { params: Promise<{ spaceId: string; projectId: string }> };

export async function PUT(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId, projectId } = await params;

    if (
      !spaceUuidSchema.safeParse(spaceId).success ||
      !spaceUuidSchema.safeParse(projectId).success
    ) {
      throw new MaisterError("CONFIG", "Invalid spaceId or projectId");
    }

    const expectedRevision = requireSpaceIfMatch(req);
    const raw = await parseOptionalSpaceJson(req);
    let body;

    if (raw !== undefined) {
      const parsed = spaceProjectEnrollBodySchema.safeParse(raw);

      if (!parsed.success) {
        throw new MaisterError(
          "CONFIG",
          "Invalid Space project enroll payload",
        );
      }
      body = parsed.data;
    }

    const updated = await enrollSpaceProject(
      getDb(),
      actor,
      spaceId,
      projectId,
      expectedRevision,
      body,
    );

    return spaceJson(updated, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "PUT /api/spaces/[spaceId]/projects/[projectId]",
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  try {
    const actor = await requireActiveSession();
    const { spaceId, projectId } = await params;

    if (
      !spaceUuidSchema.safeParse(spaceId).success ||
      !spaceUuidSchema.safeParse(projectId).success
    ) {
      throw new MaisterError("CONFIG", "Invalid spaceId or projectId");
    }

    const expectedRevision = requireSpaceIfMatch(req);
    const updated = await withdrawSpaceProject(
      getDb(),
      actor,
      spaceId,
      projectId,
      expectedRevision,
    );

    return spaceJson(updated, 200);
  } catch (error) {
    return spaceErrorResponse(
      error,
      "DELETE /api/spaces/[spaceId]/projects/[projectId]",
    );
  }
}
