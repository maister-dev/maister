import "server-only";

import { NextRequest, NextResponse } from "next/server";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import pino from "pino";
import { z } from "zod";

import { taskEditStatus } from "@/lib/api/task-mutation-status";
import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { getProjectBySlug } from "@/lib/queries/project";
import { executionPolicySchema } from "@/lib/runs/execution-policy";
import { updateTask, type UpdateTaskInput } from "@/lib/services/tasks";
import { resolveProjectTaskByNumber } from "@/lib/social/task-lookup";
import { executionTargetSchema } from "@/lib/tasks/execution-target-schema";

const log = pino({
  name: "api-task-patch",
  level: process.env.LOG_LEVEL ?? "info",
});

// Board/card edits are PATCH-shaped: SET/CLEAR symmetric for nullable launch
// defaults, and content fields can be patched independently for inline edits.
// Never touches triage_status.
const patchBodySchema = z
  .object({
    title: z.string().trim().min(1).optional(),
    prompt: z.string().trim().min(1).optional(),
    flowId: z.string().min(1).nullable().optional(),
    executionTarget: executionTargetSchema.optional(),
    runnerId: z.string().min(1).nullable().optional(),
    baseBranch: z.string().min(1).max(255).nullable().optional(),
    targetBranch: z.string().min(1).max(255).nullable().optional(),
    promotionMode: z
      .enum(["local_merge", "pull_request"])
      .nullable()
      .optional(),
    executionPolicy: executionPolicySchema.nullable().optional(),
    // ADR-121: priority CLEAR (null) → 'normal'; confidence is advisory (0..1),
    // CLEAR (null) → NULL; queuePaused is the pause valve.
    priority: z.enum(["low", "normal", "high", "urgent"]).nullable().optional(),
    triageConfidence: z.number().min(0).max(1).nullable().optional(),
    queuePaused: z.boolean().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedTargetRevision: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine(
    (body) =>
      Object.keys(body).some(
        (key) => key !== "expectedRevision" && key !== "expectedTargetRevision",
      ),
    {
      message: "at least one field is required",
    },
  );

// The full card editor is PUT-shaped: it writes the first-level editable task
// fields as one issue-style save. Lifecycle fields stay owned by the run state.
const putBodySchema = z
  .object({
    title: z.string().trim().min(1),
    prompt: z.string().trim().min(1),
    flowId: z.string().min(1).nullable().optional(),
    executionTarget: executionTargetSchema.optional(),
    runnerId: z.string().min(1).nullable(),
    baseBranch: z.string().min(1).max(255).nullable(),
    targetBranch: z.string().min(1).max(255).nullable(),
    promotionMode: z.enum(["local_merge", "pull_request"]).nullable(),
    executionPolicy: executionPolicySchema.nullable(),
    // ADR-121: optional in the full save so pre-existing PUT clients stay valid;
    // the card editor includes them when the user edits priority/pause.
    priority: z.enum(["low", "normal", "high", "urgent"]).nullable().optional(),
    triageConfidence: z.number().min(0).max(1).nullable().optional(),
    queuePaused: z.boolean().optional(),
    expectedRevision: z.number().int().nonnegative().optional(),
    expectedTargetRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

function errorResponse(err: unknown, slug: string): NextResponse {
  if (isMaisterError(err)) {
    if (err.code === "UNAUTHORIZED") {
      if (err.details?.reason === "launch_interactive_origin_required") {
        return NextResponse.json(
          {
            code: err.code,
            message: err.message,
            details: { reason: "launch_interactive_origin_required" },
          },
          { status: 403 },
        );
      }

      return NextResponse.json(
        { code: err.code, message: "Project access denied" },
        { status: 403 },
      );
    }
    return NextResponse.json(
      { code: err.code, message: err.message, details: err.details },
      { status: taskEditStatus(err) },
    );
  }
  log.error({ slug, error: err instanceof Error ? err.name : "unknown" }, "task PATCH unhandled error");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

function parseTaskNumber(raw: string): number | null {
  const parsed = Number.parseInt(raw, 10);

  return Number.isInteger(parsed) && parsed >= 1 && String(parsed) === raw
    ? parsed
    : null;
}

type RouteParams = { params: Promise<{ slug: string; number: string }> };

async function handleTaskUpdate<T extends z.ZodType<UpdateTaskInput>>(
  req: NextRequest,
  { params }: RouteParams,
  bodySchema: T,
  label: string,
  options?: Readonly<{ isPut?: boolean }>,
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

    if (!project) return NextResponse.json({ message: "not found" }, { status: 404 });

    await requireProjectAction(project.id, "editTask");
    const resolved = await resolveProjectTaskByNumber(slug, taskNumber);

    if (resolved?.project.id !== project.id) {
      return NextResponse.json({ message: "not found" }, { status: 404 });
    }

    let body: z.infer<T>;

    try {
      body = bodySchema.parse(await readBoundedJson(req, 1_048_576));
    } catch (err) {
      if (isMaisterError(err)) throw err;
      return errorResponse(
        new MaisterError("CONFIG", `invalid body: ${(err as Error).message}`),
        slug,
      );
    }

    const updated = await updateTask(resolved.task.id, resolved.project.id, {
      ...body,
      sessionUserId: user.id,
      ...(options?.isPut && body.executionTarget === undefined
        ? { legacyPutPreserveAgent: true }
        : {}),
    });

    log.info({ slug, taskNumber, fields: Object.keys(body) }, label);

    return NextResponse.json({
      ok: true,
      revision: updated.revision,
      targetRevision: updated.targetRevision,
      executionTarget: updated.executionTarget,
    });
  } catch (err) {
    return errorResponse(err, slug);
  }
}

export async function PATCH(
  req: NextRequest,
  ctx: RouteParams,
): Promise<NextResponse> {
  return handleTaskUpdate(req, ctx, patchBodySchema, "task patched");
}

export async function PUT(
  req: NextRequest,
  ctx: RouteParams,
): Promise<NextResponse> {
  return handleTaskUpdate(req, ctx, putBodySchema, "task replaced", {
    isPut: true,
  });
}
