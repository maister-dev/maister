import "server-only";

import { and, eq } from "drizzle-orm";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projects as projectRows, tasks } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
import { readProductArtifactTarget } from "@/lib/product-workspace/artifact-target";
import { getVisibleProjects } from "@/lib/queries/visible-projects";

export type ProjectConversationDraftSearch = {
  basedOn?: string;
  target?: string;
  task?: string;
};

export type ProjectConversationDraftViewResult =
  | { kind: "not_found" }
  | {
      kind: "ok";
      project: { id: string; slug: string; name: string };
      linkedTask?: { id: string; number: number; projectKey: string };
      selection?: { revisionId: string; targetId: string };
      label?: string;
    };

export async function loadProjectConversationDraftView(
  slug: string,
  search: ProjectConversationDraftSearch,
): Promise<ProjectConversationDraftViewResult> {
  const user = await requireActiveSession();
  const visibleProjects = await getVisibleProjects(user.id, user.role);
  const project = visibleProjects.find((candidate) => candidate.slug === slug);

  if (!project) return { kind: "not_found" };

  try {
    await requireProjectAction(project.id, "operateScratchRun");
  } catch (error) {
    if (isMaisterError(error) && error.code === "UNAUTHORIZED") {
      return { kind: "not_found" };
    }
    throw error;
  }

  let linkedTask:
    { id: string; number: number; projectKey: string } | undefined;

  if (search.task !== undefined) {
    if (
      typeof search.task !== "string" ||
      !/^[1-9]\d{0,9}$/.test(search.task)
    ) {
      return { kind: "not_found" };
    }
    const number = Number(search.task);

    if (number > 2_147_483_647) return { kind: "not_found" };

    [linkedTask] = await getDb()
      .select({
        id: tasks.id,
        number: tasks.number,
        projectKey: projectRows.taskKey,
      })
      .from(tasks)
      .innerJoin(projectRows, eq(projectRows.id, tasks.projectId))
      .where(and(eq(tasks.projectId, project.id), eq(tasks.number, number)))
      .limit(1);

    if (!linkedTask) return { kind: "not_found" };
  }

  const selection =
    typeof search.basedOn === "string" &&
    typeof search.target === "string" &&
    /^[0-9a-f-]{36}$/i.test(search.basedOn) &&
    /^[1-9][0-9]{0,2}$/.test(search.target)
      ? { revisionId: search.basedOn, targetId: search.target }
      : undefined;

  let label: string | undefined;

  if (selection) {
    try {
      const { target } = await readProductArtifactTarget({
        ...selection,
        actorId: user.id,
        projectId: project.id,
      });

      label = target.label;
    } catch (error) {
      if (isMaisterError(error)) return { kind: "not_found" };
      throw error;
    }
  }

  return {
    kind: "ok",
    project: { id: project.id, slug: project.slug, name: project.name },
    linkedTask,
    selection,
    label,
  };
}
