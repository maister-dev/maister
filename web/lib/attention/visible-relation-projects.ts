import "server-only";

import type { AttentionWake } from "@/lib/attention/stream-wake";

import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { isMaisterError } from "@/lib/errors";
import { authorizePeekRun } from "@/lib/runs/peek-read-model";
import { isRunUnavailableError } from "@/lib/scratch-runs/visibility";

type RelationWake = Extract<AttentionWake, { relatedProjectId: string }>;

/** Verify both endpoints of newly linked or unlinked Runs before naming a project. */
export async function visibleRelationProjects(
  hints: readonly RelationWake[],
  userId: string,
): Promise<Set<string>> {
  const projects = new Set<string>();
  const checked = new Map<string, string | null>();
  const runProject = async (id: string): Promise<string | null> => {
    if (checked.has(id)) return checked.get(id) ?? null;
    let project: string | null;

    try {
      project = (await authorizePeekRun(userId, id)).run.projectId;
    } catch (error) {
      if (
        !isRunUnavailableError(error) &&
        !isRunKnowledgeUnavailable(error) &&
        !(isMaisterError(error) && error.code === "UNAUTHORIZED")
      )
        throw error;
      project = null;
    }
    checked.set(id, project);

    return project;
  };

  for (const hint of hints) {
    if (
      hint.kind === "run_relation" &&
      ((await runProject(hint.parentRunId)) !== hint.projectId ||
        (await runProject(hint.runId)) !== hint.relatedProjectId)
    )
      continue;
    projects.add(hint.projectId);
    projects.add(hint.relatedProjectId);
  }

  return projects;
}
