import { and, eq, isNull } from "drizzle-orm";
import { z } from "zod";

import { privateJson } from "@/lib/api/private-json";
import { requireActiveSession } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projects, tasks } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { projectEnrolledLaunchChoices } from "@/lib/tasks/launch-v2";
import { launchRefusal } from "@/lib/tasks/launch-resolution";
import { taskLaunchErrorResponse } from "@/lib/tasks/launch-http";

const projectTaskId = z.string().min(1).max(256);

export async function GET(request: Request): Promise<Response> {
  try {
    if (request.headers.has("authorization")) throw new MaisterError("UNAUTHORIZED", "Session authorization is required");
    const actor = await requireActiveSession();
    const task = projectTaskId.safeParse(new URL(request.url).searchParams.get("taskId"));
    if (!task.success) throw new MaisterError("CONFIG", "Supply the task ID whose eligible supervisors are requested");
    return await getDb().transaction(async (tx) => {
      const [project] = await tx.select({ id: projects.id, executionHostSourceRevision: projects.executionHostSourceRevision })
        .from(tasks).innerJoin(projects, eq(tasks.projectId, projects.id))
        .where(and(eq(tasks.id, task.data), isNull(projects.archivedAt)));
      if (!project) throw launchRefusal("launch_not_found", "PRECONDITION");
      try {
        await assertTaskLaunchUserAuthority(tx, project.id, actor.id, ["launchRun"]);
      } catch (error) {
        if (isMaisterError(error) && error.code === "UNAUTHORIZED") throw launchRefusal("launch_not_found", "PRECONDITION");
        throw error;
      }
      return privateJson(await projectEnrolledLaunchChoices(tx, project, actor.id, request.url));
    });
  } catch (error) {
    return taskLaunchErrorResponse(error);
  }
}
