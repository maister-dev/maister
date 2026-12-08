import "server-only";

import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { adminErrorResponse } from "@/lib/api/admin-error-response";
import { requireGlobalRole } from "@/lib/authz";
import { isMaisterError } from "@/lib/errors";
import { getAdminRunScheduleOptions } from "@/lib/run-schedules/queries";

const log = pino({
  name: "api-admin-run-schedule-options",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    await requireGlobalRole("admin");

    const projectId = req.nextUrl.searchParams.get("projectId")?.trim() ?? "";

    if (!projectId || projectId.includes("\0") || projectId.length > 128) {
      return NextResponse.json(
        { code: "CONFIG", message: "projectId query parameter is required" },
        { status: 422 },
      );
    }

    const options = await getAdminRunScheduleOptions(projectId);

    if (!options) {
      return NextResponse.json(
        { message: "project not found" },
        { status: 404 },
      );
    }

    return NextResponse.json(options);
  } catch (err) {
    if (isMaisterError(err)) {
      return adminErrorResponse(
        err,
        (_code, _reason): _reason is string => false,
      );
    }

    log.error(
      { err: err instanceof Error ? err.message : String(err) },
      "admin run-schedules options API error",
    );

    return NextResponse.json(
      { code: "CRASH", message: "internal error" },
      { status: 500 },
    );
  }
}
