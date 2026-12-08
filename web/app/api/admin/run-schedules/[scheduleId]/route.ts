import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";
import { z } from "zod";

import { adminErrorResponse } from "@/lib/api/admin-error-response";
import { requireGlobalRole } from "@/lib/authz";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  getActiveScheduleProjectId,
  getProjectScheduleDTO,
  getScheduleById,
} from "@/lib/run-schedules/queries";
import { deleteSchedule, updateSchedule } from "@/lib/run-schedules/service";
import { postgresTextSchema } from "@/lib/text-schema";

const log = pino({
  name: "api-admin-run-schedule",
  level: process.env.LOG_LEVEL ?? "info",
});

const patchBodySchema = z
  .object({
    name: postgresTextSchema.max(120).nullable().optional(),
    cronExpr: postgresTextSchema.trim().min(1).max(100).optional(),
    timezone: postgresTextSchema.trim().min(1).max(64).optional(),
    overlapPolicy: z.enum(["skip", "queue_one", "start_anyway"]).optional(),
    runnerId: postgresTextSchema.trim().min(1).max(128).nullable().optional(),
    enabled: z.boolean().optional(),
  })
  .strict()
  .refine((patch) => Object.keys(patch).length > 0, {
    message: "empty PATCH body",
  });

type RouteParams = { params: Promise<{ scheduleId: string }> };

function errorResponse(err: unknown, scheduleId: string): NextResponse {
  if (isMaisterError(err)) {
    return adminErrorResponse(
      err,
      (_code, _reason): _reason is string => false,
    );
  }

  log.error(
    { scheduleId, err: err instanceof Error ? err.message : String(err) },
    "admin run-schedule item API error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

function notFound(): NextResponse {
  return NextResponse.json({ message: "schedule not found" }, { status: 404 });
}

function assertValidScheduleId(scheduleId: string): void {
  if (
    scheduleId.includes("\0") ||
    scheduleId.length === 0 ||
    scheduleId.length > 128
  ) {
    throw new MaisterError("CONFIG", "invalid scheduleId");
  }
}

export async function GET(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { scheduleId } = await params;

  try {
    await requireGlobalRole("admin");
    assertValidScheduleId(scheduleId);

    const found = await getScheduleById(scheduleId);

    if (!found) return notFound();

    return NextResponse.json({ schedule: found.schedule });
  } catch (err) {
    return errorResponse(err, scheduleId);
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { scheduleId } = await params;

  try {
    // Auth-first before JSON body parsing.
    const admin = await requireGlobalRole("admin");

    assertValidScheduleId(scheduleId);

    let body: z.infer<typeof patchBodySchema>;

    try {
      body = patchBodySchema.parse(await req.json());
    } catch (err) {
      throw new MaisterError(
        "CONFIG",
        `invalid PATCH body: ${(err as Error).message}`,
      );
    }

    const projectId = await getActiveScheduleProjectId(scheduleId);

    if (!projectId) return notFound();

    const updated = await updateSchedule(projectId, scheduleId, body, {
      actorUserId: admin.id,
    });

    if (!updated) return notFound();

    const schedule = await getProjectScheduleDTO(projectId, scheduleId);

    if (!schedule) return notFound();

    return NextResponse.json({ schedule });
  } catch (err) {
    return errorResponse(err, scheduleId);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { scheduleId } = await params;

  try {
    const admin = await requireGlobalRole("admin");

    assertValidScheduleId(scheduleId);

    const projectId = await getActiveScheduleProjectId(scheduleId);

    if (!projectId) return notFound();

    const deleted = await deleteSchedule(projectId, scheduleId, {
      actorUserId: admin.id,
    });

    if (!deleted) return notFound();

    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err, scheduleId);
  }
}
