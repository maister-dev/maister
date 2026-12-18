import "server-only";

import { and, eq, isNull } from "drizzle-orm";

import {
  getProjectRole,
  projectRolesForActions,
  requireActiveSession,
} from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projects } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

export type ProjectBindingRouteContext = { params: Promise<{ slug: string }> };

const editSettingsRoles = new Set(projectRolesForActions(["editSettings"]));

function projectNotFound(): MaisterError {
  return new MaisterError("PRECONDITION", "Project is not available", {
    details: { reason: "project_not_found" },
  });
}

export async function projectBindingRouteAuthority(
  params: ProjectBindingRouteContext["params"],
  request: Request,
) {
  if (request.headers.has("authorization"))
    throw new MaisterError("UNAUTHORIZED", "Session authorization is required");
  const actor = await requireActiveSession();
  const { slug } = await params;
  const [project] = await getDb()
    .select({ id: projects.id })
    .from(projects)
    .where(and(eq(projects.slug, slug), isNull(projects.archivedAt)))
    .limit(1);
  if (!project) throw projectNotFound();
  if (actor.role !== "admin") {
    const role = await getProjectRole(actor.id, project.id);
    if (role === null) throw projectNotFound();
    if (!editSettingsRoles.has(role))
      throw new MaisterError(
        "UNAUTHORIZED",
        "Current project permission is required",
        { details: { reason: "launch_authority_revoked" } },
      );
  }
  return { projectId: project.id, actorId: actor.id };
}
