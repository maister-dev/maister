import "server-only";

import type { NextRequest, NextResponse } from "next/server";

import pino from "pino";

import { scratchRouteErrorResponse } from "../../../scratch-route-error";

import { privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { readKnowledgeJson } from "@/lib/brain/knowledge-http";
import { getDb } from "@/lib/db/client";
import { MaisterError } from "@/lib/errors";
import { previewTaskRunLessons } from "@/lib/knowledge-learning/project-lessons";
import { scratchSelectedEvidenceSchema } from "@/lib/knowledge-learning/scratch-evidence";

const route = "POST /api/scratch-runs/[runId]/lessons/preview";
const log = pino({ name: "scratch.lessons" });

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ runId: string }> },
): Promise<NextResponse> {
  const { runId } = await params;

  try {
    const actor = { runId, userId: (await requireActiveSession()).id };
    const input = scratchSelectedEvidenceSchema.safeParse(
      await readKnowledgeJson(request),
    );

    if (!input.success)
      throw new MaisterError("CONFIG", "Choose valid Scratch lesson evidence");

    return privateJson(
      await previewTaskRunLessons(getDb(), { ...actor, scratch: input.data }),
    );
  } catch (error) {
    return scratchRouteErrorResponse(error, { log, route, runId });
  }
}
