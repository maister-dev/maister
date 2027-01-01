import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { readOptionalBoundedJson } from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import pino from "pino";
import { z } from "zod";

import { taskMutationStatus } from "@/lib/api/task-mutation-status";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError } from "@/lib/errors";
import { getProjectBySlug } from "@/lib/queries/project";
import { nonCodeResultAcceptanceSchema } from "@/lib/run-results/retained-result-digest";
import { completeTask } from "@/lib/services/task-completion";
import { resolveProjectTaskByNumber } from "@/lib/social/task-lookup";

const log = pino({
  name: "api-task-complete",
  level: process.env.LOG_LEVEL ?? "info",
});

const bodySchema = z
  .object({
    expectedRevision: z.number().int().nonnegative().optional(),
    nonCodeAcceptance: nonCodeResultAcceptanceSchema.optional(),
  })
  .strict();

type RouteParams = { params: Promise<{ slug: string; number: string }> };

function parseTaskNumber(raw: string): number | null {
  const parsed = Number.parseInt(raw, 10);

  return Number.isInteger(parsed) && parsed >= 1 && String(parsed) === raw
    ? parsed
    : null;
}

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug, number } = await params;

  try {
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);
    const taskNumber = parseTaskNumber(number);

    if (taskNumber === null) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    const project = await getProjectBySlug(slug);

    if (!project) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    await requireProjectAction(project.id, "editTask");

    const resolved = await resolveProjectTaskByNumber(slug, taskNumber);

    if (resolved?.project.id !== project.id) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    let body: z.infer<typeof bodySchema>;

    try {
      body = bodySchema.parse(await readOptionalBoundedJson(req, 65_536));
    } catch (err) {
      if (isMaisterError(err)) throw err;
      return NextResponse.json(
        { code: "CONFIG", message: "Invalid task completion request" },
        { status: 422 },
      );
    }

    const result = await completeTask(resolved.task.id, resolved.project.id, {
      expectedRevision: body.expectedRevision,
      nonCodeAcceptance: body.nonCodeAcceptance,
      sessionConfirmed: true,
      actor: { type: "user", id: user.id },
    });

    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    if (isMaisterError(err)) {
      return NextResponse.json(
        { code: err.code, message: err.message, details: err.details },
        { status: taskMutationStatus(err) },
      );
    }

    log.error(
      { slug, number, ...queryErrorDiagnostics(err) },
      "task completion failed",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
