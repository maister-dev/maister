import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { adminErrorResponse } from "@/lib/api/admin-error-response";
import { requireGlobalRole } from "@/lib/authz";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { isSchedulerJobErrorReason } from "@/lib/scheduler/job-error";
import {
  deleteSchedulerJob,
  updateSchedulerJob,
} from "@/lib/scheduler/job-admin";
import { updateSchedulerJobSchema } from "@/lib/scheduler/job-admin-schema";

const log = pino({
  name: "api-admin-scheduler-job",
  level: process.env.LOG_LEVEL ?? "info",
});

type RouteParams = { params: Promise<{ jobId: string }> };

function errorResponse(err: unknown, jobId: string): NextResponse {
  if (isMaisterError(err))
    return adminErrorResponse(err, isSchedulerJobErrorReason);

  log.error(
    { jobId, err: err instanceof Error ? err.message : String(err) },
    "scheduler job admin mutation error",
  );

  return NextResponse.json(
    { code: "CRASH", message: "internal error" },
    { status: 500 },
  );
}

async function parseJson(req: NextRequest): Promise<unknown> {
  try {
    return await req.json();
  } catch (err) {
    throw new MaisterError(
      "CONFIG",
      `invalid JSON body: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { jobId } = await params;

  try {
    await requireGlobalRole("admin");

    if (jobId.includes("\0") || jobId.length === 0 || jobId.length > 128) {
      throw new MaisterError("CONFIG", "invalid jobId");
    }

    const body = await parseJson(req);
    const parsed = updateSchedulerJobSchema.safeParse(body);

    if (!parsed.success) {
      throw new MaisterError(
        "CONFIG",
        `invalid PATCH body: ${parsed.error.message}`,
      );
    }

    await updateSchedulerJob(jobId, {
      target: parsed.data.target,
      cadenceIntervalSeconds: parsed.data.cadenceIntervalSeconds,
      cronExpr: parsed.data.cronExpr,
      timezone: parsed.data.timezone,
      maxFailures: parsed.data.maxFailures,
      nextRunAt: parsed.data.nextRunAt
        ? new Date(parsed.data.nextRunAt)
        : undefined,
      enabled: parsed.data.enabled,
    });

    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err, jobId);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: RouteParams,
): Promise<NextResponse> {
  const { jobId } = await params;

  try {
    await requireGlobalRole("admin");

    if (jobId.includes("\0") || jobId.length === 0 || jobId.length > 128) {
      throw new MaisterError("CONFIG", "invalid jobId");
    }

    await deleteSchedulerJob(jobId);

    return NextResponse.json({ ok: true });
  } catch (err) {
    return errorResponse(err, jobId);
  }
}
