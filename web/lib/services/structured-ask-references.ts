import "server-only";

import type { KnowledgePrincipal } from "@/lib/brain/knowledge-types";
import type { Db } from "@/lib/execution-host/db";
import type { StructuredAsk } from "@/lib/structured-ask";

import { and, eq } from "drizzle-orm";

import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { readKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { knowledgeRevisionSchema } from "@/lib/brain/knowledge-types";
import { projects, tasks } from "@/lib/db/schema";
import { lockProjectReadGrant } from "@/lib/project-action-authority";
import { projectUnresolvedStructuredAsk } from "@/lib/structured-ask";

type Reference = NonNullable<StructuredAsk["contextRefs"]>[number];
type WorktreeReference = Extract<Reference, { kind: "file" | "hunk" }>;

export async function projectStructuredAskReferences(
  db: Db,
  form: StructuredAsk,
  authority: {
    userId: string;
    principal: KnowledgePrincipal;
    projectIds: readonly string[];
    allowTasks: boolean;
    allowBrain: boolean;
    allowWorktree?: (ref: WorktreeReference) => Promise<boolean>;
  },
): Promise<StructuredAsk> {
  const definition = projectUnresolvedStructuredAsk(form);
  const contextRefs: Reference[] = [];

  for (const ref of form.contextRefs ?? []) {
    if (ref.kind === "file" || ref.kind === "hunk") {
      if (await authority.allowWorktree?.(ref)) contextRefs.push(ref);
      continue;
    }
    if (ref.kind === "task") {
      if (!authority.allowTasks) continue;
      const split = ref.key.lastIndexOf("-");
      const number = Number(ref.key.slice(split + 1));

      if (!Number.isInteger(number) || number > 2147483647) continue;
      const visible = await db.transaction(async (tx) => {
        const [task] = await tx
          .select({ projectId: tasks.projectId })
          .from(tasks)
          .innerJoin(projects, eq(projects.id, tasks.projectId))
          .where(
            and(
              eq(projects.taskKey, ref.key.slice(0, split)),
              eq(tasks.number, number),
            ),
          );

        return (
          task &&
          authority.projectIds.includes(task.projectId) &&
          (await lockProjectReadGrant(tx, task.projectId, authority.userId))
        );
      });

      if (visible) contextRefs.push(ref);
      continue;
    }
    const revision = knowledgeRevisionSchema.safeParse(Number(ref.revisionId));

    if (
      !authority.allowBrain ||
      !revision.success ||
      String(revision.data) !== ref.revisionId
    )
      continue;
    try {
      const { record } = await db.transaction((tx) =>
        readKnowledgeRecord(tx, authority.principal, {
          recordId: ref.recordId,
          revision: revision.data,
        }),
      );

      if (
        record.owner.kind === "project" &&
        authority.projectIds.includes(record.owner.projectId)
      )
        contextRefs.push(ref);
    } catch (error) {
      if (!isRunKnowledgeUnavailable(error)) throw error;
    }
  }

  return contextRefs.length ? { ...definition, contextRefs } : definition;
}
