import "server-only";

import type { KnowledgePrincipal } from "@/lib/brain/knowledge-types";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { Db } from "@/lib/execution-host/db";
import type { StructuredAsk } from "@/lib/structured-ask";

import { and, eq } from "drizzle-orm";
import { z } from "zod";

import { requireProjectActionForUser } from "@/lib/authz";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { readKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { parseDiffLineIndex } from "@/lib/diff/line-index";
import { knowledgeRevisionSchema } from "@/lib/brain/knowledge-types";
import { hitlRequests, projects, runs, tasks } from "@/lib/db/schema";
import {
  lockProjectReadGrant,
  lockProjectRepositoryReadGrant,
} from "@/lib/project-action-authority";
import {
  isUnavailableReferenceSource,
  readExternalWorktree,
} from "@/lib/runs/external-worktree";
import {
  projectStructuredAskAnswer,
  projectStructuredAskDefaults,
} from "@/lib/services/structured-ask-options";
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

async function pinnedWorktreeReader(
  db: Db,
  input: {
    runId: string;
    projectId: string | null;
    userId: string;
    principal: KnowledgeRecipient;
    storedSchema: unknown;
  },
): Promise<((ref: WorktreeReference) => Promise<string | null>) | undefined> {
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

    if (!patch) return null;
    if (ref.kind === "file") return patch;

    const headerEnd = patch.indexOf("\n@@ ");

    if (headerEnd === -1) return null;
    const header = patch.slice(0, headerEnd + 1);
    const hunks = patch.slice(headerEnd + 1).split(/(?<=\n)(?=@@ )/u);

    for (const hunk of hunks) {
      const lines = parseDiffLineIndex(header + hunk).files.get(
        ref.path,
      )?.newLines;

      if (!lines?.has(ref.startLine) || !lines.has(ref.endLine)) continue;

      return header + hunk;
    }

    return null;
  };
}

export async function authorizePinnedWorktreeReferences(
  db: Db,
  input: Parameters<typeof pinnedWorktreeReader>[1],
): Promise<((ref: WorktreeReference) => Promise<boolean>) | undefined> {
  const read = await pinnedWorktreeReader(db, input);

  return read && (async (ref) => Boolean(await read(ref)));
}

/** Session navigation resolves the original declaration and pin before reading any bytes. */
export async function readPinnedStructuredAskContext(
  db: Db,
  userId: string,
  runId: string,
  requestId: string,
  input: { path?: string; startLine?: string; endLine?: string },
): Promise<{ ref: WorktreeReference; patch: string } | null> {
  const [row] = await db
    .select({
      schema: hitlRequests.schema,
      projectId: runs.projectId,
    })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .where(and(eq(hitlRequests.id, requestId), eq(runs.id, runId)));

  if (!row?.projectId) return null;
  await requireProjectActionForUser(userId, row.projectId, "readRepoFiles");
  const principal = { kind: "user" as const, userId };

  await assertRunKnowledgeDisclosure(db, principal, runId);
  const form = structuredAskSchema.safeParse(
    structuredAskDeclaration(row.schema),
  );

  if (!form.success) return null;
  const ref = form.data.contextRefs?.find(
    (value): value is WorktreeReference =>
      (value.kind === "file" || value.kind === "hunk") &&
      value.path === input.path &&
      (value.kind === "file"
        ? input.startLine === undefined && input.endLine === undefined
        : String(value.startLine) === input.startLine &&
          String(value.endLine) === input.endLine),
  );

  if (!ref) return null;
  const read = await pinnedWorktreeReader(db, {
    runId,
    projectId: row.projectId,
    storedSchema: row.schema,
    userId,
    principal,
  });
  const patch = await read?.(ref);

  if (!patch) return null;
  await assertRunKnowledgeDisclosure(db, principal, runId);

  return { ref, patch };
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
  response?: unknown,
) {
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

  const reader = {
    version: 1 as const,
    answeredVia: "session" as const,
    ownerUserId: userId,
  };
  const owner = {
    id: scope.runId,
    projectId: scope.projectId,
    companyId: scope.companyId,
  };
  const [schema, answer] = await Promise.all([
    projectStructuredAskDefaults(db, reader, owner, form.data, definition),
    projectStructuredAskAnswer(db, reader, owner, form.data, response),
  ]);

  return {
    schema,
    ...(answer && {
      displayedAskResponse: answer.response,
      lookupLabels: answer.lookupLabels,
    }),
  };
}
