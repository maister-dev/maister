import "server-only";

import type { KnowledgePrincipal } from "@/lib/brain/knowledge-types";
import type { KnowledgeRecipient } from "@/lib/brain/knowledge-run-disclosure";
import type { Db } from "@/lib/execution-host/db";
import type {
  MediaStructuredAsk,
  StructuredAsk,
  VersionedStructuredAsk,
  VersionedStructuredAskQuestion,
} from "@/lib/structured-ask";

import { and, eq, inArray, isNotNull, isNull, ne } from "drizzle-orm";
import { z } from "zod";

import { requireProjectActionForUser } from "@/lib/authz";
import {
  assertRunKnowledgeDisclosure,
  isRunKnowledgeUnavailable,
} from "@/lib/brain/knowledge-run-disclosure";
import { readKnowledgeRecord } from "@/lib/brain/knowledge-records";
import { parseDiffLineIndex } from "@/lib/diff/line-index";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { knowledgeRevisionSchema } from "@/lib/brain/knowledge-types";
import {
  artifactInstances,
  executionRuntimeObjects,
  hitlRequests,
  mediaPublications,
  mediaQuestionSubjects,
  productArtifactRevisions,
  projects,
  runs,
  scratchRuns,
  tasks,
} from "@/lib/db/schema";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  lockProjectReadGrant,
  lockProjectRepositoryReadGrant,
} from "@/lib/project-action-authority";
import {
  isUnavailableReferenceSource,
  captureRunWorktreeReference,
  readExternalWorktree,
} from "@/lib/runs/external-worktree";
import {
  projectStructuredAskAnswer,
  projectStructuredAskDefaults,
} from "@/lib/services/structured-ask-options";
import {
  projectUnresolvedStructuredAsk,
  structuredAskDeclaration,
  structuredAskResponseSchema,
  versionedStructuredAskPublicationSchema,
} from "@/lib/structured-ask";
import { authorizeRunMediaReader } from "./workspace-media";

type Reference = NonNullable<StructuredAsk["contextRefs"]>[number];
type MediaReference = NonNullable<MediaStructuredAsk["contextRefs"]>[number];
type WorktreeReference = Extract<Reference, { kind: "file" | "hunk" }>;
type LiteralReference = Extract<
  NonNullable<MediaStructuredAsk["contextRefs"]>[number],
  { kind: "workspace_file" }
>;
type StoredWorktreeReference = WorktreeReference | LiteralReference;
type ContextSelection = {
  path?: string;
  startLine?: string;
  endLine?: string;
  representation?: string;
};
type ConversationWorktree = NonNullable<(typeof mediaQuestionSubjects.$inferSelect)["referenceWorktree"]>;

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
): Promise<
  ((ref: StoredWorktreeReference) => Promise<string | null>) | undefined
> {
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
    const resource = ref.kind === "workspace_file" ? "literal" : "diff";
    const key = resource + ":" + ref.path;
    if (!patches.has(key)) {
      try {
        const result = await readExternalWorktree({
          db,
          run,
          principal,
          resource,
          params: new URLSearchParams({ ...parsed.data, path: ref.path }),
          signal: AbortSignal.timeout(5_000),
        });

        patches.set(
          key,
          "preview" in result && (await canRead()) ? result.preview.text : null,
        );
      } catch (error) {
        if (!isUnavailableReferenceSource(error)) throw error;
        patches.set(key, null);
      }
    }
    const patch = patches.get(key);

    if (patch == null) return null;
    if (ref.kind !== "hunk") return patch;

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
): Promise<((ref: StoredWorktreeReference) => Promise<boolean>) | undefined> {
  const read = await pinnedWorktreeReader(db, input);

  return read && (async (ref) => Boolean(await read(ref)));
}

function worktreeContext(form: VersionedStructuredAsk): StoredWorktreeReference[] {
  const fields = form.version === 2
    ? form.sections.flatMap(({ questions }) => questions.flatMap(({ contextRefs }) => contextRefs ?? []))
    : [];
  return [...(form.contextRefs ?? []), ...fields].filter(
    (value): value is StoredWorktreeReference => "path" in value,
  );
}

function selectedContext(form: VersionedStructuredAsk, input: ContextSelection) {
  return worktreeContext(form).find((ref) => {
    if (ref.path !== input.path) return false;
    if (ref.kind === "workspace_file") return input.representation === "file";
    if (input.representation !== undefined) return false;
    return ref.kind === "file" ? input.startLine === undefined && input.endLine === undefined
      : String(ref.startLine) === input.startLine && String(ref.endLine) === input.endLine;
  });
}

async function conversationSourceProject(tx: Db, runId: string, userId: string, projectIds: readonly string[]) {
  const [source] = await tx.select({ projectId: runs.projectId }).from(runs).where(eq(runs.id, runId));
  if (!source?.projectId || !projectIds.includes(source.projectId)) return null;
  try {
    await authorizeRunMediaReader(runId, userId)(tx);
    return source.projectId;
  } catch (error) {
    if (isUnavailableReferenceSource(error) || isRunKnowledgeUnavailable(error)) return null;
    throw error;
  }
}

export async function pinConversationWorktree(
  tx: Db, form: MediaStructuredAsk, userId: string, projectIds: readonly string[], runId?: string,
): Promise<ConversationWorktree | null> {
  if (!runId || !worktreeContext(form).length || !await conversationSourceProject(tx, runId, userId, projectIds))
    return null;
  const pin = await captureRunWorktreeReference(tx, runId);
  return pin && { runId, ...pin };
}

export async function canOpenConversationWorktree(
  db: Db, requestId: string, userId: string, projectIds: readonly string[],
): Promise<boolean> {
  const [subject] = await db.select({ pin: mediaQuestionSubjects.referenceWorktree })
    .from(mediaQuestionSubjects).where(eq(mediaQuestionSubjects.id, requestId));
  const pin = subject?.pin;
  return !!pin && !!await db.transaction((tx) =>
    conversationSourceProject(tx, pin.runId, userId, projectIds),
  );
}

export async function readConversationWorktreeContext(
  db: Db, input: ContextSelection, authorize: (tx: Db) => Promise<{
    requestId: string; userId: string; projectIds: readonly string[]; schema: VersionedStructuredAsk;
  }>,
) {
  const readAuthority = () => db.transaction(async (tx) => {
    const { requestId, userId, projectIds, schema } = await authorize(tx);
    const ref = selectedContext(schema, input);
    if (!ref || schema.version !== 2) return null;
    const [subject] = await tx.select({ pin: mediaQuestionSubjects.referenceWorktree })
      .from(mediaQuestionSubjects).where(eq(mediaQuestionSubjects.id, requestId));
    if (!subject?.pin) return null;
    const { runId, workspaceId, sourceWitness } = subject.pin;
    const projectId = await conversationSourceProject(tx, runId, userId, projectIds);
    return projectId ? {
      runId, projectId, userId, ref,
      storedSchema: { referenceWorktree: { workspaceId, sourceWitness } },
    } : null;
  });
  const source = await readAuthority();
  if (!source) return null;
  const reader = await pinnedWorktreeReader(db, {
    ...source, principal: { kind: "user", userId: source.userId },
  });
  const patch = await reader?.(source.ref);
  if (patch == null || !await readAuthority()) return null;
  return { ref: source.ref, patch };
}

export async function serveConversationWorktreeContext(
  db: Db, request: Request, authorize: Parameters<typeof readConversationWorktreeContext>[2],
): Promise<Response> {
  const query = new URL(request.url).searchParams;
  const context = await readConversationWorktreeContext(db, {
    path: query.get("path") ?? undefined,
    startLine: query.get("startLine") ?? undefined,
    endLine: query.get("endLine") ?? undefined,
    representation: query.get("representation") ?? undefined,
  }, authorize);
  const headers = {
    "Cache-Control": "private, no-store",
    Vary: "Cookie, Authorization",
    "Content-Type": "text/plain; charset=utf-8",
    "Content-Security-Policy": "default-src 'none'; sandbox",
    "X-Content-Type-Options": "nosniff",
  };
  return context ? new Response(context.patch, { headers }) : new Response(null, { status: 404, headers });
}

/** Session navigation resolves the original declaration and pin before reading any bytes. */
export async function readPinnedStructuredAskContext(
  db: Db,
  userId: string,
  runId: string,
  requestId: string,
  input: ContextSelection,
): Promise<{ ref: StoredWorktreeReference; patch: string } | null> {
  const [row] = await db
    .select({
      schema: hitlRequests.schema,
      projectId: runs.projectId,
      kind: runs.runKind,
      scratchOwner: scratchRuns.createdByUserId,
    })
    .from(hitlRequests)
    .innerJoin(runs, eq(runs.id, hitlRequests.runId))
    .leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
    .where(and(eq(hitlRequests.id, requestId), eq(runs.id, runId)));

  if (!row?.projectId) return null;
  if (row.kind === "scratch" && row.scratchOwner !== userId)
    throw new MaisterError("UNAUTHORIZED", "Question context is unavailable");
  await requireProjectActionForUser(userId, row.projectId, "readRepoFiles");
  const principal = { kind: "user" as const, userId };

  await assertRunKnowledgeDisclosure(db, principal, runId);
  const form = versionedStructuredAskPublicationSchema.safeParse(
    structuredAskDeclaration(row.schema),
  );

  if (!form.success) return null;
  const ref = selectedContext(form.data, input);
  if (!ref) return null;
  const read = await pinnedWorktreeReader(db, {
    runId,
    projectId: row.projectId,
    storedSchema: row.schema,
    userId,
    principal,
  });
  const patch = await read?.(ref);

  if (patch == null) return null;
  await requireProjectActionForUser(userId, row.projectId, "readRepoFiles");
  await assertRunKnowledgeDisclosure(db, principal, runId);

  return { ref, patch };
}

type ReferenceAuthority = {
  userId: string;
  principal: KnowledgePrincipal;
  projectIds: readonly string[];
  companyId?: string | null;
  allowTasks: boolean;
  allowBrain: boolean;
};

type ConversationReferenceAuthority = ReferenceAuthority & {
  allowWorktree?: (ref: StoredWorktreeReference) => Promise<boolean>;
};

export async function projectStructuredAskReferences(
  db: Db, form: StructuredAsk, authority: ConversationReferenceAuthority,
): Promise<StructuredAsk>;
export async function projectStructuredAskReferences(
  db: Db, form: VersionedStructuredAsk, authority: ConversationReferenceAuthority,
): Promise<VersionedStructuredAsk>;
export async function projectStructuredAskReferences(
  db: Db,
  form: VersionedStructuredAsk,
  authority: ConversationReferenceAuthority,
): Promise<VersionedStructuredAsk> {
  if (form.version === 2) {
    const definition = projectUnresolvedStructuredAsk(form) as MediaStructuredAsk;
    const contextRefs = await visibleReferences(db, form.contextRefs, authority);
    const sections = await Promise.all(definition.sections.map(async (section, index) => ({
      ...section,
      questions: await Promise.all(section.questions.map(async (question, questionIndex) => {
        const field = form.sections[index].questions[questionIndex];
        const refs = await visibleReferences(db, field.contextRefs, authority);
        return refs.length ? { ...question, contextRefs: refs } : question;
      })),
    })));
    return { ...definition, sections, ...(contextRefs.length && { contextRefs }) };
  }
  const definition = projectUnresolvedStructuredAsk(form);
  const contextRefs = await visibleReferences(db, form.contextRefs, {
    ...authority,
    allowWorktree: (ref) =>
      ref.kind === "workspace_file"
        ? Promise.resolve(false)
        : (authority.allowWorktree?.(ref) ?? Promise.resolve(false)),
  });

  return contextRefs.length ? { ...definition, contextRefs } : definition;
}

async function visibleReferences<Ref extends MediaReference>(
  db: Db,
  refs: readonly Ref[] | undefined,
  authority: ReferenceAuthority & {
    allowWorktree?: (ref: StoredWorktreeReference) => Promise<boolean>;
  },
): Promise<Ref[]> {
  const contextRefs: Ref[] = [];

  for (const ref of refs ?? []) {
    if (
      ref.kind === "file" ||
      ref.kind === "hunk" ||
      ref.kind === "workspace_file"
    ) {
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

  return contextRefs;
}

async function projectSessionMediaDefinition(
  db: Db,
  userId: string,
  scope: { runId: string; projectId: string | null; companyId?: string | null },
  storedSchema: unknown,
  form: MediaStructuredAsk,
): Promise<MediaStructuredAsk> {
  const principal = { kind: "user" as const, userId };
  await assertRunKnowledgeDisclosure(db, principal, scope.runId);
  const reader = await pinnedWorktreeReader(db, {
    ...scope,
    userId,
    principal,
    storedSchema,
  });
  const authority = {
    principal,
    userId,
    companyId: scope.companyId,
    projectIds: scope.projectId ? [scope.projectId] : [],
    allowTasks: true,
    allowBrain: true,
    allowWorktree: async (ref: StoredWorktreeReference) =>
      (await reader?.(ref)) != null,
  };
  const questions = form.sections.flatMap(({ questions }) => questions);
  const attachments = questions.flatMap((field) => field.attachments ?? []);
  const publicationIds = [
    ...new Set(
      attachments.flatMap((item) =>
        item.kind === "run_attachment" ? [item.attachmentId] : [],
      ),
    ),
  ];
  const revisionIds = [
    ...new Set(
      attachments.flatMap((item) =>
        item.kind === "product_artifact_revision" ? [item.revisionId] : [],
      ),
    ),
  ];
  const projectId = scope.projectId;
  const canReadRepository = () =>
    projectId
      ? db.transaction((tx) =>
          lockProjectRepositoryReadGrant(tx, projectId, userId),
        )
      : Promise.resolve(false);
  const publications = publicationIds.length
    ? await db
        .select({
          id: mediaPublications.id,
          kind: mediaPublications.sourceKind,
        })
        .from(mediaPublications)
        .innerJoin(
          executionRuntimeObjects,
          and(
            eq(executionRuntimeObjects.id, mediaPublications.objectId),
            eq(executionRuntimeObjects.runId, scope.runId),
            eq(
              executionRuntimeObjects.generation,
              mediaPublications.generation,
            ),
            eq(executionRuntimeObjects.sha256, mediaPublications.sha256),
            eq(executionRuntimeObjects.sizeBytes, mediaPublications.sizeBytes),
          ),
        )
        .where(
          and(
            eq(mediaPublications.runId, scope.runId),
            inArray(mediaPublications.id, publicationIds),
            eq(mediaPublications.state, "available"),
            eq(executionRuntimeObjects.state, "available"),
            ne(mediaPublications.sourceKind, "responder_upload"),
          ),
        )
    : [];
  const revisions = revisionIds.length
    ? await db
        .select({ id: productArtifactRevisions.id })
        .from(productArtifactRevisions)
        .innerJoin(
          artifactInstances,
          eq(artifactInstances.id, productArtifactRevisions.artifactId),
        )
        .where(
          and(
            eq(productArtifactRevisions.runId, scope.runId),
            eq(artifactInstances.runId, scope.runId),
            inArray(productArtifactRevisions.id, revisionIds),
            isNotNull(productArtifactRevisions.artifactId),
            isNull(productArtifactRevisions.abandonedAt),
          ),
        )
    : [];
  const { contextRefs: header, ...declaration } = form;
  const contextRefs = await visibleReferences(db, header, authority);
  const resolvedSections = await Promise.all(
    declaration.sections.map(async (section) => ({
      ...section,
      questions: await Promise.all(
        section.questions.map(async (question) => ({
          ...question,
          contextRefs: await visibleReferences(
            db,
            question.contextRefs,
            authority,
          ),
        })),
      ),
    })),
  );

  await assertRunKnowledgeDisclosure(db, principal, scope.runId);
  const repositoryAllowed = await canReadRepository();
  const visiblePublications = new Set(
    publications
      .filter(({ kind }) => kind !== "workspace_capture" || repositoryAllowed)
      .map(({ id }) => id),
  );
  const visibleRevisions = new Set(revisions.map(({ id }) => id));
  const currentReferences = (refs: MediaReference[]) =>
    repositoryAllowed ? refs : refs.filter((ref) => !("path" in ref));
  const visible = currentReferences(contextRefs);
  const sections = resolvedSections.map((section) => ({
    ...section,
    questions: section.questions.map((question) => {
      const {
        contextRefs: refs,
        attachments: material,
        ...definition
      } = question;
      const contextRefs = currentReferences(refs);
      const author = material?.filter((item) =>
        item.kind === "run_attachment"
          ? visiblePublications.has(item.attachmentId)
          : visibleRevisions.has(item.revisionId),
      );
      const safe =
        definition.type === "lookup" && definition.source.kind === "server"
          ? { ...definition, defaultValue: undefined, recommended: undefined }
          : definition;

      return {
        ...safe,
        ...(contextRefs.length ? { contextRefs } : {}),
        ...(author?.length ? { attachments: author } : {}),
      };
    }),
  }));

  return {
    ...declaration,
    ...(visible.length ? { contextRefs: visible } : {}),
    sections,
  };
}

export async function projectSessionRunStructuredAsk(
  db: Db,
  userId: string,
  scope: { runId: string; projectId: string | null; companyId?: string | null },
  storedSchema: unknown,
  response?: unknown,
) {
  const form = versionedStructuredAskPublicationSchema.safeParse(
    structuredAskDeclaration(storedSchema),
  );

  if (!form.success) return undefined;
  const reader = { version: 1 as const, answeredVia: "session" as const, ownerUserId: userId };
  const owner = { id: scope.runId, projectId: scope.projectId, companyId: scope.companyId };
  if (form.data.version === 2) {
    const [native] = await db.select({ kind: runs.runKind, scratchOwner: scratchRuns.createdByUserId })
      .from(runs).leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id)).where(eq(runs.id, scope.runId));
    if (!native || (native.kind === "scratch" && native.scratchOwner !== userId)) return undefined;
    const definition = await projectSessionMediaDefinition(
      db,
      userId,
      scope,
      storedSchema,
      form.data,
    );
    const [schema, answer] = await Promise.all([
      projectStructuredAskDefaults(db, reader, owner, form.data, definition),
      projectStructuredAskAnswer(db, reader, owner, form.data, response),
    ]);

    if (answer) {
      const raw = structuredAskResponseSchema.safeParse(response);
      const { readPublishedRunMedia } = await import("./workspace-media");
      for (const field of schema.sections.flatMap<VersionedStructuredAskQuestion>(
        ({ questions }) => questions,
      )) {
        if (field.type !== "file" && field.type !== "image") continue;
        const value = raw.success ? raw.data.answers[field.id] : undefined;
        if (!value || typeof value !== "object" || !("attachmentId" in value) || typeof value.attachmentId !== "string") continue;
        try {
          await readPublishedRunMedia(db, { runId: scope.runId, userId, attachmentId: value.attachmentId });
          answer.response.answers[field.id] = { attachmentId: value.attachmentId };
        } catch (error) {
          if (!isMaisterError(error) || (error.details?.reason !== "resource_unavailable" && !isRunKnowledgeUnavailable(error))) throw error;
        }
      }
    }

    return {
      schema,
      declarationFingerprint: contentDigest(projectUnresolvedStructuredAsk(form.data)),
      displayedAskResponse: answer?.response,
      lookupLabels: answer?.lookupLabels,
    };
  }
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

  const [schema, answer] = await Promise.all([
    projectStructuredAskDefaults(db, reader, owner, form.data, definition),
    projectStructuredAskAnswer(db, reader, owner, form.data, response),
  ]);

  return {
    schema,
    declarationFingerprint: undefined,
    ...(answer && {
      displayedAskResponse: answer.response,
      lookupLabels: answer.lookupLabels,
    }),
  };
}
