import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { z } from "zod";

import { requireActiveSession } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { structuredAskNoteSchema } from "@/lib/structured-ask";
import { resolveProjectTaskByNumber } from "@/lib/social/task-lookup";
import { answerClarification } from "@/lib/tasks/clarification-requests";

const bodySchema = z
  .object({
    answer: z.union([z.string(), z.boolean()]),
    additionalNote: structuredAskNoteSchema,
  })
  .strict();

type RouteParams = {
  params: Promise<{ slug: string; number: string; id: string }>;
};

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, number, id } = await params;

  try {
    const user = await requireActiveSession();
    const taskNumber = Number(number);
    const resolved =
      Number.isSafeInteger(taskNumber) &&
      taskNumber > 0 &&
      String(taskNumber) === number
        ? await resolveProjectTaskByNumber(slug, taskNumber)
        : null;

    if (!resolved)
      return NextResponse.json(
        { code: "NOT_FOUND", message: "task not found" },
        { status: 404 },
      );
    const { answer, additionalNote } = bodySchema.parse(
      await readBoundedJson(req, 32_768),
    );
    const receipt = await answerClarification({
      taskId: resolved.task.id,
      clarificationId: id,
      recipientUserId: user.id,
      answer,
      additionalNote,
    });

    return NextResponse.json({ clarificationId: receipt.clarificationId, status: receipt.status });
  } catch (err) {
    if (err instanceof z.ZodError) {
      return NextResponse.json(
        { code: "CONFIG", message: "invalid clarification answer" },
        { status: 422 },
      );
    }
    if (!isMaisterError(err)) throw err;

    const status =
      err.details?.reason === "json_body_too_large"
        ? 413
        : err.code === "UNAUTHENTICATED"
        ? 401
        : err.code === "UNAUTHORIZED"
          ? 403
          : err.code === "CONFIG"
            ? 422
            : 409;

    return NextResponse.json(
      { code: err.code, message: err.message, details: err.details },
      { status },
    );
  }
}
