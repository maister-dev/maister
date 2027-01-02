import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import { privateErrorResponse, privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { readKnowledgeJson } from "@/lib/brain/knowledge-http";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import {
  projectLessonSelection,
  submitTaskRunLessons,
} from "@/lib/knowledge-learning/project-lessons";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  try {
    const user = await requireActiveSession();
    assertInteractiveLaunchOrigin(request);
    const input = projectLessonSelection.safeParse(
      await readKnowledgeJson(request),
    );

    if (!input.success)
      throw new MaisterError(
        "CONFIG",
        "Choose a lesson from the current preview",
      );

    return privateJson(
      await submitTaskRunLessons(
        getDb(),
        { ...(await params), userId: user.id },
        input.data,
      ),
    );
  } catch (error) {
    return privateErrorResponse(error, "POST /api/runs/[runId]/lessons/submit");
  }
}
