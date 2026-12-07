import "server-only";

import { and, eq, isNull } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { adminErrorResponse } from "@/lib/api/admin-error-response";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  getProjectScheduleDTO,
  listAdminSchedules,
} from "@/lib/run-schedules/queries";
import { createSchedule } from "@/lib/run-schedules/service";
import { postgresTextSchema } from "@/lib/text-schema";

const log = pino({
  name: "api-admin-run-schedules",
  level: process.env.LOG_LEVEL ?? "info",
});

const postBodySchema = z
  .object({
    projectId: postgresTextSchema.min(1),
    taskId: postgresTextSchema.min(1),
    name: postgresTextSchema.max(120).nullable().optional(),
    cronExpr: z.string().min(1).max(100),
    timezone: z.string().min(1).max(64),
    overlapPolicy: z.enum(["skip", "queue_one", "start_anyway"]).optional(),
    runnerId: postgresTextSchema.min(1).max(128).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict();

function errorResponse(err: unknown): NextResponse {
  if (isMaisterError(err)) {
    return adminErrorResponse(err, (_code, _reason): _reason is string => false);
  }

  log.error(
    { err: err instanceof Error ? err.message : String(err) },
    "admin run-schedules API error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    await requireGlobalRole("admin");

    const projectId = req.nextUrl.searchParams.get("projectId") ?? undefined;
    const rawState = req.nextUrl.searchParams.get("state");
    const state =
      rawState === "active" || rawState === "disabled" ? rawState : undefined;

    const schedules = await listAdminSchedules({ projectId, state });

    return NextResponse.json({ schedules });
  } catch (err) {
    return errorResponse(err);
  }
}

export async function POST(req: NextRequest): Promise<NextResponse> {
  try {
    // Auth-first before JSON body parsing.
    const admin = await requireGlobalRole("admin");

    let body: z.infer<typeof postBodySchema>;

    try {
      body = postBodySchema.parse(await req.json());
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `invalid POST body: ${(err as Error).message}`,
      );
    }

    const projectRows = await getDb()
      .select({ id: projects.id })
      .from(projects)
      .where(
        and(eq(projects.id, body.projectId), isNull(projects.archivedAt)),
      );

    if (projectRows.length === 0) {
      throw new MaisterError(
        "PRECONDITION",
        `Active project not found: ${body.projectId}`,
      );
    }

    const created = await createSchedule({
      projectId: body.projectId,
      taskId: body.taskId,
      name: body.name,
      cronExpr: body.cronExpr,
      timezone: body.timezone,
      overlapPolicy: body.overlapPolicy,
      runnerId: body.runnerId,
      enabled: body.enabled,
      actorUserId: admin.id,
    });
    const schedule = await getProjectScheduleDTO(body.projectId, created.id);

    log.info(
      {
        adminId: admin.id,
        projectId: body.projectId,
        scheduleId: created.id,
        taskId: body.taskId,
      },
      "admin run schedule created",
    );

    return NextResponse.json({ schedule }, { status: 201 });
  } catch (err) {
    return errorResponse(err);
  }
}
