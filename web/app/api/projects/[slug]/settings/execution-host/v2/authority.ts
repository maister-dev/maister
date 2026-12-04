import "server-only";

import { resolveProject } from "@/lib/api/project-route-helpers";
import { requireActiveSession } from "@/lib/authz";
import { MaisterError } from "@/lib/errors";

export type ProjectBindingRouteContext = { params: Promise<{ slug: string }> };

export async function projectBindingRouteAuthority(params: ProjectBindingRouteContext["params"], request: Request) {
  if (request.headers.has("authorization"))
    throw new MaisterError("UNAUTHORIZED", "Session authorization is required");
  const actor = await requireActiveSession();
  const { slug } = await params;
  const project = await resolveProject(slug);
  return { projectId: project.id, actorId: actor.id };
}
