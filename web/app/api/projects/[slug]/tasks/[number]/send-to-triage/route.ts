import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { taskMutationStatus } from "@/lib/api/task-mutation-status";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { isMaisterError } from "@/lib/errors";
import { readOptionalBoundedJson } from "@/lib/http/bounded-json";
import { getProjectBySlug } from "@/lib/queries/project";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { sendTaskToTriage } from "@/lib/services/triage";
import { resolveProjectTaskByNumber } from "@/lib/social/task-lookup";

const bodySchema = z
  .object({
    allowReassignment: z.boolean().optional(),
    expectedInputRevision: z.number().int().min(1).max(2_147_483_647).optional(),
    expectedTargetRevision: z.number().int().min(0).max(2_147_483_647).optional(),
    idempotencyKey: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

const log = pino({
  name: "api-task-send-to-triage",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ slug: string; number: string }> };

function parseTaskNumber(raw: string): number | null {
  const parsed = Number.parseInt(raw, 10);

  return Number.isInteger(parsed) && parsed >= 1 && String(parsed) === raw
    ? parsed
    : null;
}

// M34 (ADR-089 D13) + ADR-255 (DAR-03, EDGE-DAR-02): the task.triage_requeued
// emitter — ONE transaction clears the triage stamp, optionally records one-use
// session reassignment consent bound to current target/input revisions & round,
// emits the domain event, and records the activity entry.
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

    const parsed = bodySchema.safeParse(
      await readOptionalBoundedJson(req, 4096),
    );

    if (!parsed.success)
      return NextResponse.json(
        { code: "CONFIG", message: "Invalid triage request" },
        { status: 422 },
      );
    const parsedBody = parsed.data;

    const headerIdempotencyKey = req.headers.get("idempotency-key")?.trim();

    if (headerIdempotencyKey && headerIdempotencyKey.length > 128) {
      return NextResponse.json(
        { code: "CONFIG", message: "Invalid idempotency-key header" },
        { status: 422 },
      );
    }
    const idempotencyKey =
      parsedBody.idempotencyKey ??
      (headerIdempotencyKey && headerIdempotencyKey.length > 0
        ? headerIdempotencyKey
        : undefined);

    await sendTaskToTriage({
      taskId: resolved.task.id,
      projectId: resolved.project.id,
      taskRef: `${resolved.project.taskKey}-${resolved.task.number}`,
      title: resolved.task.title,
      actor: { type: "user", id: user.id },
      ...(parsedBody.allowReassignment !== undefined
        ? { allowReassignment: parsedBody.allowReassignment }
        : {}),
      ...(parsedBody.expectedInputRevision !== undefined
        ? { expectedInputRevision: parsedBody.expectedInputRevision }
        : {}),
      ...(parsedBody.expectedTargetRevision !== undefined
        ? { expectedTargetRevision: parsedBody.expectedTargetRevision }
        : {}),
      ...(idempotencyKey !== undefined ? { idempotencyKey } : {}),
    });

    log.info(
      {
        slug,
        taskNumber,
        allowReassignment: parsedBody.allowReassignment === true,
      },
      "task re-queued for triage",
    );

    return NextResponse.json({ ok: true });
  } catch (err) {
    if (isMaisterError(err)) {
      return NextResponse.json(
        {
          code: err.code,
          message: err.message,
          ...(err.details !== undefined ? { details: err.details } : {}),
        },
        { status: taskMutationStatus(err) },
      );
    }
    log.error(
      { slug, ...queryErrorDiagnostics(err) },
      "send-to-triage unhandled error",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
