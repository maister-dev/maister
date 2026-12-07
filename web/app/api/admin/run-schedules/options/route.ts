import "server-only";

import { and, asc, eq, isNull, notInArray } from "drizzle-orm";
import { NextRequest, NextResponse } from "next/server";
import pino from "pino";

import { adminErrorResponse } from "@/lib/api/admin-error-response";
import { requireGlobalRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { platformAcpRunners, projects, tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";

const log = pino({
  name: "api-admin-run-schedule-options",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function GET(req: NextRequest): Promise<NextResponse> {
  try {
    await requireGlobalRole("admin");

    const projectId = req.nextUrl.searchParams.get("projectId")?.trim() ?? "";

    if (!projectId) {
      return NextResponse.json(
        { code: "CONFIG", message: "projectId query parameter is required" },
        { status: 422 },
      );
    }

    const db = getDb();
    const projectRows = await db
      .select({ id: projects.id, slug: projects.slug, name: projects.name })
      .from(projects)
      .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));
    const project = projectRows[0];

    if (!project) {
      return NextResponse.json(
        { code: "PRECONDITION", message: "project not found" },
        { status: 404 },
      );
    }

    const [taskRows, runnerRows] = await Promise.all([
      db
        .select({
          id: tasks.id,
          number: tasks.number,
          title: tasks.title,
          status: tasks.status,
        })
        .from(tasks)
        .where(
          and(
            eq(tasks.projectId, project.id),
            notInArray(tasks.status, ["Done", "Abandoned"]),
          ),
        )
        .orderBy(asc(tasks.number)),
      db
        .select({
          id: platformAcpRunners.id,
          adapter: platformAcpRunners.adapter,
          model: platformAcpRunners.model,
        })
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.enabled, true))
        .orderBy(asc(platformAcpRunners.id)),
    ]);

    return NextResponse.json({
      project,
      tasks: taskRows,
      runners: runnerRows.map((runner) => ({
        id: runner.id,
        label: `${runner.id} (${runner.adapter} · ${runner.model})`,
      })),
    });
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
