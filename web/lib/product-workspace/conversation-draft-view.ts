import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { Db } from "@/lib/execution-host/db";

import { and, eq } from "drizzle-orm";

import { requireProjectActionForUser } from "@/lib/authz";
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
  user: Pick<SessionUser, "id" | "role">,
  slug: string,
  search: ProjectConversationDraftSearch,
  db: Db = getDb(),
): Promise<ProjectConversationDraftViewResult> {
  const visibleProjects = await getVisibleProjects(user.id, user.role, db);
  const project = visibleProjects.find((candidate) => candidate.slug === slug);

  if (!project) return { kind: "not_found" };

  await requireProjectActionForUser(user.id, project.id, "operateScratchRun", db);

  let linkedTask:
    | { id: string; number: number; projectKey: string }
    | undefined;

  if (search.task !== undefined) {
    if (
      typeof search.task !== "string" ||
      !/^[1-9]\d{0,9}$/.test(search.task)
    ) {
      return { kind: "not_found" };
    }
    const number = Number(search.task);

    if (number > 2_147_483_647) return { kind: "not_found" };

    [linkedTask] = await db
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
