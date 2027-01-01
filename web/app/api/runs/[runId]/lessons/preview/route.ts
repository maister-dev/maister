import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { previewTaskRunLessons } from "@/lib/knowledge-learning/project-lessons";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(request);

    return privateJson(
      await previewTaskRunLessons(getDb(), {
        ...(await params),
        userId: user.id,
      }),
    );
  } catch (error) {
    return privateErrorResponse(
      error,
      "POST /api/runs/[runId]/lessons/preview",
    );
  }
}
