import "server-only";

import type { KnowledgePrincipal } from "@/lib/brain/knowledge-types";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { Db } from "@/lib/execution-host/db";
import type { StructuredAsk } from "@/lib/structured-ask";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { isRunKnowledgeUnavailable } from "@/lib/brain/knowledge-run-disclosure";
import { readKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { knowledgeRevisionSchema } from "@/lib/brain/knowledge-types";
import { projects, runs, tasks } from "@/lib/db/schema";
import {
  lockProjectReadGrant,
  lockProjectRepositoryReadGrant,
} from "@/lib/project-action-authority";
import {
  isUnavailableReferenceSource,
  readExternalWorktree,
} from "@/lib/runs/external-worktree";
import { projectStructuredAskDefaults } from "@/lib/services/structured-ask-options";
import {
  projectUnresolvedStructuredAsk,
  structuredAskDeclaration,
  structuredAskSchema,
} from "@/lib/structured-ask";

type Reference = NonNullable<StructuredAsk["contextRefs"]>[number];
type WorktreeReference = Extract<Reference, { kind: "file" | "hunk" }>;

const pinnedSource = z.strictObject({
  workspaceId: z.string().min(1).max(192),
  sourceWitness: z.string().regex(/^[a-f0-9]{64}$/),
});

export async function authorizePinnedWorktreeReferences(
  db: Db,
  input: {
    runId: string;
    projectId: string | null;
    userId: string;
    principal: KnowledgeRecipient;
    storedSchema: unknown;
  },
): Promise<((ref: WorktreeReference) => Promise<boolean>) | undefined> {
  const { runId, projectId, userId, principal, storedSchema } = input;
  const parsed = pinnedSource.safeParse(
    storedSchema &&
      typeof storedSchema === "object" &&
      "referenceWorktree" in storedSchema
      ? storedSchema.referenceWorktree
      : null,
  );
  if (!projectId || !parsed.success) return undefined;
  const canRead = () =>
    db.transaction((tx) =>
      lockProjectRepositoryReadGrant(tx, projectId, userId),
    );
  if (!(await canRead())) return undefined;
  const [run] = await db
    .select()
    .from(runs)
    .where(and(eq(runs.id, runId), eq(runs.projectId, projectId)));
  if (!run) return undefined;
  const patches = new Map<string, string | null>();

  return async (ref) => {
    if (!patches.has(ref.path)) {
      try {
        const result = await readExternalWorktree({
          db,
          run,
          principal,
          resource: "diff",
          params: new URLSearchParams({ ...parsed.data, path: ref.path }),
          signal: AbortSignal.timeout(5_000),
        });
        patches.set(
          ref.path,
          "preview" in result && (await canRead()) ? result.preview.text : null,
        );
      } catch (error) {
        if (!isUnavailableReferenceSource(error)) throw error;
        patches.set(ref.path, null);
      }
    }
    const patch = patches.get(ref.path);
    if (!patch) return false;
    if (ref.kind === "file") return true;

    return [...patch.matchAll(/^@@ [^\n]+ \+(\d+)(?:,(\d+))? @@/gm)].some(
      (match) => {
        const start = Number(match[1]);
        const size = Number(match[2] ?? 1);

        return size > 0 && ref.startLine >= start && ref.endLine < start + size;
      },
    );
  };
}

export async function projectStructuredAskReferences(
  db: Db,
  form: StructuredAsk,
  authority: {
    userId: string;
    principal: KnowledgePrincipal;
    projectIds: readonly string[];
    companyId?: string | null;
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

      const withinOrigin =
        record.owner.kind === "project"
          ? authority.projectIds.includes(record.owner.projectId)
          : record.owner.kind === "company" &&
            record.owner.companyId === authority.companyId;

      if (withinOrigin) contextRefs.push(ref);
    } catch (error) {
      if (!isRunKnowledgeUnavailable(error)) throw error;
    }
  }

  return contextRefs.length ? { ...definition, contextRefs } : definition;
}

export async function projectSessionRunStructuredAsk(
  db: Db,
  userId: string,
  scope: { runId: string; projectId: string | null; companyId?: string | null },
  storedSchema: unknown,
): Promise<StructuredAsk | undefined> {
  const form = structuredAskSchema.safeParse(
    structuredAskDeclaration(storedSchema),
  );
  if (!form.success) return undefined;
  const principal = { kind: "user" as const, userId };
  const definition = await projectStructuredAskReferences(db, form.data, {
    userId,
    principal,
    projectIds: scope.projectId ? [scope.projectId] : [],
    companyId: scope.companyId,
    allowTasks: true,
    allowBrain: true,
    allowWorktree: await authorizePinnedWorktreeReferences(db, {
      ...scope,
      userId,
      principal,
      storedSchema,
    }),
  });

  return projectStructuredAskDefaults(
    db,
    { version: 1, answeredVia: "session", ownerUserId: userId },
    { id: scope.runId, projectId: scope.projectId, companyId: scope.companyId },
    form.data,
    definition,
  );
}
