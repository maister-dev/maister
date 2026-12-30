import "server-only";

import { eq } from "drizzle-orm";
import { readBoundedJson } from "@/lib/http/bounded-json";
import { assertInteractiveLaunchOrigin } from "@/lib/tasks/launch-http";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import * as schemaModule from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createTask } from "@/lib/services/tasks";
import { executionTargetSchema } from "@/lib/tasks/execution-target-schema";

// FIXME(any): dual drizzle-orm peer-dep variants (matches app/api/runs/route.ts).
const { projects } = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "api-project-tasks",
  level: process.env.LOG_LEVEL ?? "info",
});

const postBodySchema = z
  .object({
    title: z.string().min(1),
    prompt: z.string().min(1),
    // M34 (ADR-089): optional — simple-intent creation; the task classifies
    // as `unconfigured` until triage (or a human) fills the flow.
    flowId: z.string().min(1).optional(),
    // ADR-255: explicit mutually exclusive execution target selector.
    executionTarget: executionTargetSchema.optional(),
  })
  .strict();

function httpStatusForError(err: MaisterError): number {
  const reason = err.details?.reason;

  if (
    err.code === "PRECONDITION" &&
    (reason === "target_ineligible" || reason === "continuation_unsupported")
  ) {
    return 422;
  }

  switch (err.code) {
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

function errorResponse(err: unknown, slug: string): NextResponse {
  if (isMaisterError(err)) {
    return NextResponse.json(
      {
        code: err.code,
        message: err.message,
        ...(err.details !== undefined ? { details: err.details } : {}),
      },
      { status: httpStatusForError(err) },
    );
  }
  const message = err instanceof Error ? err.message : String(err);

  log.error({ slug, err: message }, "POST tasks unhandled error");

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

type RouteParams = { params: Promise<{ slug: string }> };

export async function POST(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { slug } = await params;

  try {
    // Auth-first: authenticate AND clear the forced-password-change gate
    // BEFORE parsing the body or resolving the URL slug, so unauthenticated or
    // must-change callers cannot probe project existence or drive body parsing.
    // Project membership is enforced below.
    const user = await requireActiveSession();

    assertInteractiveLaunchOrigin(req);

    const db = getDb() as unknown as { select: any; insert: any };

    // Resolve project from the URL slug (server-state) before authz — never
    // trust a body projectId.
    const projectRows = await db
      .select()
      .from(projects)
      .where(eq(projects.slug, slug));
    const project = projectRows[0];

    if (!project || project.archivedAt) {
      throw new MaisterError("PRECONDITION", `project not found: ${slug}`);
    }

    await requireProjectAction(project.id, "createTask");

    // Parse the body only after authz. Wrap a zod failure as CONFIG (422).
    let body: z.infer<typeof postBodySchema>;

    try {
      body = postBodySchema.parse(await readBoundedJson(req, 1_048_576));
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `invalid POST body: ${(err as Error).message}`,
      );
    }

    const { taskId, number, taskKey } = await createTask(
      {
        title: body.title,
        prompt: body.prompt,
        flowId: body.flowId,
        executionTarget: body.executionTarget,
      },
      { projectId: project.id, actorUserId: user.id },
    );

    log.info(
      {
        slug,
        taskId,
        flowId: body.flowId,
        targetKind: body.executionTarget?.kind,
      },
      "task created",
    );

    return NextResponse.json({ taskId, number, taskKey }, { status: 201 });
  } catch (err) {
    return errorResponse(err, slug);
  }
}
