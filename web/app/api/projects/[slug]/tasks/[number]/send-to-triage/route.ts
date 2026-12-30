import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { readBoundedJson } from "@/lib/http/bounded-json";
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

function httpStatusForCode(code: string): number {
  switch (code) {
    case "UNAUTHENTICATED":
      return 401;
    case "UNAUTHORIZED":
    case "PASSWORD_CHANGE_REQUIRED":
      return 403;
    case "PRECONDITION":
    case "CONFLICT":
      return 409;
    case "CONFIG":
      return 422;
    default:
      return 500;
  }
}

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

    const resolved = await resolveProjectTaskByNumber(slug, taskNumber);

    if (!resolved) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    await requireProjectAction(resolved.project.id, "editTask");

    const parsed = bodySchema.safeParse(
      req.body === null ? {} : await readBoundedJson(req, 4096),
    );

    if (!parsed.success)
      return NextResponse.json(
        { code: "CONFIG", message: "Invalid triage request" },
        { status: 422 },
      );
    const parsedBody = parsed.data;

    const headerIdempotencyKey = req.headers.get("idempotency-key")?.trim();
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
        { status: httpStatusForCode(err.code) },
      );
    }
    const message = err instanceof Error ? err.message : String(err);

    log.error({ slug, err: message }, "send-to-triage unhandled error");

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
