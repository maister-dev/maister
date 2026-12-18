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
import pino from "pino";
import { z } from "zod";

import { isPublicChangePath } from "../../../runtime/workspace-change-preview";

import { requireProjectActionForUser } from "@/lib/authz";
import {
  assertRunKnowledgeDisclosure,
  authorizeRunKnowledgeDisclosure,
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
  authorizeExternalWorktreeSource,
  captureRunWorktreeReference,
  isUnavailableReferenceSource,
  readExternalWorktree,
} from "@/lib/runs/external-worktree";
import {
  assertScratchRunVisibleForActor,
  isRunUnavailableError,
} from "@/lib/scratch-runs/visibility";
import {
  projectStructuredAskAnswer,
  projectStructuredAskDefaults,
} from "@/lib/services/structured-ask-options";
import {
  projectUnresolvedStructuredAsk,
  structuredAskDeclaration,
  readStoredStructuredAskResponse,
  versionedStructuredAskSchema,
} from "@/lib/structured-ask";
import { authorizeRunMediaReader } from "./workspace-media";
import { lockPersonalMediaGrant, PERSONAL_MEDIA_READ_SCOPE } from "./human-hitl-authority";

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
const log = pino({ name: "question-context", level: process.env.LOG_LEVEL ?? "info" });

type PinnedWorktreeInput = {
  runId: string;
  projectId: string | null;
  userId: string;
  principal: KnowledgeRecipient;
  storedSchema: unknown;
};

async function resolvePinnedWorktree(
  db: Db,
  { runId, projectId, userId, storedSchema }: PinnedWorktreeInput,
) {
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

  return run && { run, pin: parsed.data, canRead };
}

type PinnedWorktree = NonNullable<Awaited<ReturnType<typeof resolvePinnedWorktree>>>;

async function canOpenPinnedWorktree(db: Db, input: PinnedWorktreeInput): Promise<boolean> {
  const source = await resolvePinnedWorktree(db, input);
  if (!source) return false;
  try {
    await authorizeExternalWorktreeSource(db, source.run, input.principal, source.pin.workspaceId);
    return true;
  } catch (error) {
    if (!isUnavailableReferenceSource(error)) throw error;
    return false;
  }
}

async function readBoundedWorktreeText(
  db: Db,
  source: PinnedWorktree,
  principal: KnowledgeRecipient,
  ref: StoredWorktreeReference,
): Promise<string | null> {
  const result = await readExternalWorktree({
    db,
    run: source.run,
    principal,
    resource: ref.kind === "workspace_file" ? "literal" : "diff",
    params: new URLSearchParams({ ...source.pin, path: ref.path }),
    signal: AbortSignal.timeout(5_000),
  });

  return "preview" in result ? result.preview.text : null;
}

function selectedWorktreeText(ref: StoredWorktreeReference, patch: string): string | null {
  if (ref.kind !== "hunk") return patch;

  const headerEnd = patch.indexOf("\n@@ ");
  if (headerEnd === -1) return null;

  const header = patch.slice(0, headerEnd + 1);
  const hunks = patch.slice(headerEnd + 1).split(/(?<=\n)(?=@@ )/u);

  for (const hunk of hunks) {
    const lines = parseDiffLineIndex(header + hunk).files.get(ref.path)?.newLines;
    if (lines?.has(ref.startLine) && lines.has(ref.endLine)) return header + hunk;
  }

  return null;
}

async function pinnedWorktreeReader(
  db: Db,
  input: PinnedWorktreeInput,
): Promise<((ref: StoredWorktreeReference) => Promise<string | null>) | undefined> {
  const source = await resolvePinnedWorktree(db, input);
  if (!source) return undefined;
  const patches = new Map<string, string | null>();

  return async (ref) => {
    const resource = ref.kind === "workspace_file" ? "literal" : "diff";
    const key = resource + ":" + ref.path;
    if (!patches.has(key)) {
      try {
        const patch = await readBoundedWorktreeText(db, source, input.principal, ref);
        patches.set(key, patch !== null && await source.canRead() ? patch : null);
      } catch (error) {
        if (!isUnavailableReferenceSource(error)) throw error;
        patches.set(key, null);
      }
    }
    const patch = patches.get(key);

    return patch == null ? null : selectedWorktreeText(ref, patch);
  };
}

export function isStaleQuestionContext(error: unknown): boolean {
  return isMaisterError(error) && error.code === "CONFLICT" && error.details?.reason === "stale_witness";
}

async function readMediaWorktreeContext(
  db: Db,
  input: PinnedWorktreeInput,
  ref: StoredWorktreeReference,
  reauthorizeOwner: () => Promise<boolean>,
): Promise<string | null> {
  if (!isPublicChangePath(ref.path)) return null;
  const source = await resolvePinnedWorktree(db, input);
  if (!source) return null;

  let patch: string | null;
  try {
    patch = await readBoundedWorktreeText(db, source, input.principal, ref);
  } catch (error) {
    if (!isUnavailableReferenceSource(error)) throw error;
    const reason = isMaisterError(error) ? error.details?.reason : undefined;
    if ((reason === "stale_source" || reason === "stale_workspace_generation") &&
        await reauthorizeOwner() && await canOpenPinnedWorktree(db, input)) {
      log.debug({ runId: input.runId, reason }, "[FIX:R3] question context witness is stale");
      throw new MaisterError("CONFLICT", "The pinned question context has changed", {
        details: { reason: "stale_witness" },
      });
    }
    return null;
  }

  return patch !== null && await reauthorizeOwner() && await source.canRead()
    ? selectedWorktreeText(ref, patch)
    : null;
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
  if (!pin) return false;
  const projectId = await db.transaction((tx) => conversationSourceProject(tx, pin.runId, userId, projectIds));
  return !!projectId && canOpenPinnedWorktree(db, {
    runId: pin.runId, projectId, userId, principal: { kind: "user", userId },
    storedSchema: { referenceWorktree: { workspaceId: pin.workspaceId, sourceWitness: pin.sourceWitness } },
  });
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
    const { runId } = subject.pin;
    const projectId = await conversationSourceProject(tx, runId, userId, projectIds);
    return projectId ? { pin: subject.pin, projectId, userId, ref } : null;
  });
  const source = await readAuthority();
  if (!source) return null;
  const { pin: { runId, workspaceId, sourceWitness }, projectId, userId, ref } = source;
  const patch = await readMediaWorktreeContext(db, {
    runId, projectId, userId, principal: { kind: "user", userId },
    storedSchema: { referenceWorktree: { workspaceId, sourceWitness } },
  }, ref, async () => {
    const current = await readAuthority();
    return current?.pin.runId === runId && current.pin.workspaceId === workspaceId &&
      current.pin.sourceWitness === sourceWitness && current.projectId === projectId && current.userId === userId;
  });
  return patch === null ? null : { ref, patch };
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
  const form = versionedStructuredAskSchema.safeParse(
    structuredAskDeclaration(row.schema),
  );
  if (!form.success) return null;
  const principal = { kind: "user" as const, userId };
  const canReadMedia = () =>
    db.transaction((tx) => canReadRunQuestionMedia(tx, runId, userId));

  if (form.data.version === 2) {
    if (!(await canReadMedia())) return null;
  } else {
    if (row.kind === "scratch" && row.scratchOwner !== userId)
      throw new MaisterError("UNAUTHORIZED", "Question context is unavailable");
    await requireProjectActionForUser(userId, row.projectId, "readRepoFiles");
    await assertRunKnowledgeDisclosure(db, principal, runId);
  }
  const ref = selectedContext(form.data, input);
  if (!ref) return null;
  const source = {
    runId,
    projectId: row.projectId,
    storedSchema: row.schema,
    userId,
    principal,
  };
  if (form.data.version === 2) {
    const patch = await readMediaWorktreeContext(db, source, ref, canReadMedia);
    return patch === null ? null : { ref, patch };
  }

  const read = await pinnedWorktreeReader(db, source);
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
  mediaRunId?: string;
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
    const currentAuthority = {
      ...authority,
      allowWorktree: async (ref: StoredWorktreeReference) =>
        isPublicChangePath(ref.path) && (await authority.allowWorktree?.(ref) ?? false),
    };
    const contextRefs = await visibleReferences(db, form.contextRefs, currentAuthority);
    const media = authority.mediaRunId && authority.principal.kind === "token" && hasAuthorMaterial(form)
      ? await db.transaction(async (tx) => {
          const { mediaRunId: runId, userId, principal } = authority;
          if (!runId || principal.kind !== "token" || !(await canReadRunQuestionMedia(tx, runId, userId))) return null;
          if (await lockPersonalMediaGrant(tx, principal.tokenId, PERSONAL_MEDIA_READ_SCOPE) !== userId) return null;
          await authorizeRunKnowledgeDisclosure(tx, principal, runId);
          return readRunQuestionAuthorMedia(tx, runId, form);
        })
      : null;
    const sections = await Promise.all(definition.sections.map(async (section, index) => ({
      ...section,
      questions: await Promise.all(section.questions.map(async (question, questionIndex) => {
        const field = form.sections[index].questions[questionIndex];
        const refs = await visibleReferences(db, field.contextRefs, currentAuthority);
        const attachments = visibleAuthorMaterial(field, media);
        return {
          ...question,
          ...(refs.length ? { contextRefs: refs } : {}),
          ...(attachments?.length ? { attachments } : {}),
        };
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

async function canReadRunQuestionMedia(
  tx: Db,
  runId: string,
  userId: string,
): Promise<boolean> {
  try {
    await authorizeRunMediaReader(runId, userId)(tx);
    return true;
  } catch (error) {
    if (!isUnavailableReferenceSource(error)) throw error;
    log.debug({ runId }, "[FIX:R3] Run question media withheld by source authority");
    return false;
  }
}

async function readRunQuestionAuthorMedia(db: Db, runId: string, form: MediaStructuredAsk) {
  const attachments = form.sections.flatMap(({ questions }) => questions.flatMap((field) => field.attachments ?? []));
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
  const publications = publicationIds.length
    ? await db
        .select({ id: mediaPublications.id })
        .from(mediaPublications)
        .innerJoin(
          executionRuntimeObjects,
          and(
            eq(executionRuntimeObjects.id, mediaPublications.objectId),
            eq(executionRuntimeObjects.runId, runId),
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
            eq(mediaPublications.runId, runId),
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
            eq(productArtifactRevisions.runId, runId),
            eq(artifactInstances.runId, runId),
            inArray(productArtifactRevisions.id, revisionIds),
            isNotNull(productArtifactRevisions.artifactId),
            isNull(productArtifactRevisions.abandonedAt),
          ),
        )
    : [];
  return {
    publications: new Set(publications.map(({ id }) => id)),
    revisions: new Set(revisions.map(({ id }) => id)),
  };
}

function hasAuthorMaterial(form: MediaStructuredAsk): boolean {
  return form.sections.some(({ questions }) => questions.some(({ attachments }) => attachments?.length));
}

function visibleAuthorMaterial(
  field: MediaStructuredAsk["sections"][number]["questions"][number],
  media: Awaited<ReturnType<typeof readRunQuestionAuthorMedia>> | null,
) {
  return field.attachments?.filter((item) => item.kind === "run_attachment"
    ? media?.publications.has(item.attachmentId)
    : media?.revisions.has(item.revisionId));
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
  const worktreeAccessible = worktreeContext(form).length > 0 &&
    await canOpenPinnedWorktree(db, { ...scope, userId, principal, storedSchema });
  const authority = {
    principal,
    userId,
    companyId: scope.companyId,
    projectIds: scope.projectId ? [scope.projectId] : [],
    allowTasks: true,
    allowBrain: true,
    allowWorktree: async (ref: StoredWorktreeReference) => worktreeAccessible && isPublicChangePath(ref.path),
  };
  const { contextRefs: header, ...declaration } = form;
  const resolvedHeader = await visibleReferences(db, header, authority);
  const resolvedSections = await Promise.all(declaration.sections.map(async (section) => ({
    ...section,
    questions: await Promise.all(section.questions.map(async (question) => ({
      question,
      references: await visibleReferences(db, question.contextRefs, authority),
    }))),
  })));
  const hasAuthorMedia = hasAuthorMaterial(form);
  await assertRunKnowledgeDisclosure(db, principal, scope.runId);
  const { worktreeAllowed, media } = await db.transaction(async (tx) => {
    const hasRepositoryAccess = (worktreeAccessible || hasAuthorMedia) && await canReadRunQuestionMedia(tx, scope.runId, userId);
    return {
      worktreeAllowed: worktreeAccessible && hasRepositoryAccess,
      media: hasAuthorMedia && hasRepositoryAccess ? await readRunQuestionAuthorMedia(tx, scope.runId, form) : null,
    };
  });
  const currentReferences = (refs: MediaReference[]) =>
    worktreeAllowed ? refs : refs.filter((ref) => !("path" in ref));
  const visible = currentReferences(resolvedHeader);
  const sections = resolvedSections.map((section) => ({
    ...section,
    questions: section.questions.map(({ question, references }) => {
      const {
        contextRefs: _refs,
        attachments: _attachments,
        ...definition
      } = question;
      const contextRefs = currentReferences(references);
      const author = visibleAuthorMaterial(question, media);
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
  const form = versionedStructuredAskSchema.safeParse(
    structuredAskDeclaration(storedSchema),
  );

  if (!form.success) return undefined;
  const reader = { version: 1 as const, answeredVia: "session" as const, ownerUserId: userId };
  const owner = { id: scope.runId, projectId: scope.projectId, companyId: scope.companyId };
  if (form.data.version === 2) {
    try {
      await assertScratchRunVisibleForActor(db, scope.runId, userId);
    } catch (error) {
      if (isRunUnavailableError(error)) return undefined;
      throw error;
    }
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
      const raw = readStoredStructuredAskResponse(response);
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
