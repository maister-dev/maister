import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { LibrarianMemoryItemRow } from "@/lib/db/schema";

import { createHash } from "node:crypto";

import {
  and,
  eq,
  getTableColumns,
  inArray,
  isNotNull,
  isNull,
  lt,
  sql,
} from "drizzle-orm";
import pino from "pino";
import { z } from "zod";

import { knowledgeAccessCaptureSchema } from "@/lib/company/types";
import { getDb } from "@/lib/db/client";
import {
  librarianCards,
  librarianContextSnapshots,
  librarianConversations,
  librarianMemoryItemRevisions,
  librarianMemoryLinks,
  librarianScratchLessonReceipts,
  librarianMemoryItems,
  librarianMemoryTombstones,
  librarianSegmentSummaries,
  librarianSegments,
  librarianTurns,
  projects,
  users,
  tokenAuditLog,
} from "@/lib/db/schema";
import { lockOwnerConversation } from "@/lib/librarian/conversation";
import { MaisterError } from "@/lib/errors";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import { postgresTextSchema } from "@/lib/text-schema";
import { normalizeKnowledgePath } from "@/lib/knowledge-markdown/codec";
import {
  knowledgePageAliasSchema,
  knowledgePageTagSchema,
} from "@/lib/knowledge-markdown/page-metadata-schema";
import {
  authoredPageFields,
  samePageList,
} from "@/lib/knowledge-markdown/page-fields";
import { isUniqueViolation } from "@/lib/db/pg-error";
import { bindPersonalMemoryLinks } from "@/lib/personal-memory/links";
import {
  personalMemoryDependenciesReadable,
  personalMemoryHasGovernedSource,
} from "@/lib/personal-memory/dependencies";

const log = pino({
  name: "librarian.memory",
  level: process.env.LOG_LEVEL ?? "info",
});

const personalPageFields = {
  title: postgresTextSchema.min(1).max(256).optional(),
  path: postgresTextSchema.min(1).max(512).nullable().optional(),
  tags: z.array(knowledgePageTagSchema).max(10).optional(),
  aliases: z.array(knowledgePageAliasSchema).max(20).optional(),
  frontmatter: postgresTextSchema.max(16000).optional(),
};
const memoryBody = postgresTextSchema.min(1).max(32000).regex(/\S/);

type PersonalPageFields = z.infer<z.ZodObject<typeof personalPageFields>>;

function handleMemoryPathConflict(error: unknown): never {
  if (isUniqueViolation(error, "librarian_memory_items_user_path_uq"))
    throw new MaisterError(
      "CONFLICT",
      "The personal page path is already in use",
      {
        details: { reason: "knowledge_path_conflict" },
      },
    );
  throw error;
}

export const memoryDraftSchema = z
  .object({
    kind: z.enum(["preference", "goal", "commitment", "fact"]),
    content: memoryBody,
    ...personalPageFields,
    scope: z.enum(["general", "project"]),
    projectSlug: z.string().min(1).optional(),
    validUntil: z.string().datetime().optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if ((value.scope === "project") !== !!value.projectSlug)
      context.addIssue({
        code: "custom",
        path: ["projectSlug"],
        message: "projectSlug is required only for project scope",
      });
  });

export const memoryPatchSchema = z
  .object({
    expectedRevision: z.number().int().positive(),
    kind: z.enum(["preference", "goal", "commitment", "fact"]).optional(),
    content: memoryBody.optional(),
    ...personalPageFields,
    validUntil: z.string().datetime().nullable().optional(),
  })
  .strict()
  .refine(
    (value) =>
      value.kind !== undefined ||
      value.content !== undefined ||
      value.validUntil !== undefined ||
      Object.keys(personalPageFields).some(
        (key) => value[key as keyof PersonalPageFields] !== undefined,
      ),
    {
      message: "at least one memory field must change",
    },
  );

export type MemoryDraft = z.infer<typeof memoryDraftSchema>;
export type MemoryPatch = z.infer<typeof memoryPatchSchema>;

export type MemoryItemView = {
  id: string;
  kind: LibrarianMemoryItemRow["kind"];
  content: string;
  scope: LibrarianMemoryItemRow["scope"];
  projectSlug: string | null;
  origin: LibrarianMemoryItemRow["origin"];
  validUntil: string | null;
  revision: number;
  excludedReason: "expired" | "source_unavailable" | null;
  createdAt: string;
  updatedAt: string;
  title?: string;
  path?: string | null;
  tags?: readonly string[];
  aliases?: readonly string[];
  frontmatter?: string;
};

export function memoryContentDigest(content: string): string {
  const normalized = content
    .normalize("NFC")
    .trim()
    .toLowerCase()
    .replace(/\s+/gu, " ");

  return createHash("sha256").update(normalized).digest("hex");
}

function unavailable(): MaisterError {
  return new MaisterError("PRECONDITION", "memory item not found", {
    details: { reason: "not_found" },
  });
}

async function visibleProjectIds(tx: Db, ownerId: string): Promise<string[]> {
  const [owner] = await tx
    .select({ role: users.role })
    .from(users)
    .where(eq(users.id, ownerId));

  return owner ? getVisibleProjectIds(ownerId, owner.role, tx) : [];
}

export async function projectForDraft(
  tx: Db,
  ownerId: string,
  draft: MemoryDraft,
): Promise<string | null> {
  if (draft.scope === "general") return null;
  const [project] = await tx
    .select({ id: projects.id })
    .from(projects)
    .where(eq(projects.slug, draft.projectSlug!));
  const visible = await visibleProjectIds(tx, ownerId);

  if (!project || !visible.includes(project.id)) throw unavailable();

  return project.id;
}

export async function assertMemorySuggestionNotForgotten(
  tx: Db,
  ownerId: string,
  content: string,
): Promise<void> {
  const [tombstone] = await tx
    .select({ contentDigest: librarianMemoryTombstones.contentDigest })
    .from(librarianMemoryTombstones)
    .where(
      and(
        eq(librarianMemoryTombstones.userId, ownerId),
        eq(
          librarianMemoryTombstones.contentDigest,
          memoryContentDigest(content),
        ),
      ),
    );

  if (tombstone)
    throw new MaisterError(
      "CONFLICT",
      "a forgotten memory cannot be suggested again",
      {
        details: { reason: "forgotten_memory" },
      },
    );
}

export async function assertMemoryTurnFence(
  tx: Db,
  ownerId: string,
  turnId: string,
): Promise<{
  conversationId: string;
  segmentId: string;
  messageId: string | null;
}> {
  const { conversation } = await lockOwnerConversation(tx, ownerId);
  const [turn] = await tx
    .select()
    .from(librarianTurns)
    .where(
      and(
        eq(librarianTurns.id, turnId),
        eq(librarianTurns.conversationId, conversation.id),
      ),
    );
  const [snapshot] = turn?.contextSnapshotId
    ? await tx
        .select({ contextEpoch: librarianContextSnapshots.contextEpoch })
        .from(librarianContextSnapshots)
        .where(eq(librarianContextSnapshots.id, turn.contextSnapshotId))
    : [];

  if (turn?.variant !== "owner_message" || turn.status !== "running")
    throw new MaisterError(
      "UNAUTHORIZED",
      "only an owner-message turn can write memory",
    );
  if (
    conversation.resetState !== "none" ||
    conversation.currentSegmentId !== turn.segmentId ||
    snapshot?.contextEpoch !== conversation.contextEpoch
  ) {
    log.warn({ turnId, ownerId }, "librarian memory write fenced");
    throw new MaisterError(
      "CONFLICT",
      "memory write lost its generation fence",
      {
        details: { reason: "generation_changed" },
      },
    );
  }
  const capture = knowledgeAccessCaptureSchema
    .nullable()
    .safeParse(turn.knowledgeAccess);
  const guarded = await tx.execute(sql`
    SELECT FROM librarian_memory_read_receipts rr
    LEFT JOIN librarian_memory_items i ON i.id=rr.item_id AND i.user_id=rr.user_id
    WHERE rr.consumer_kind='librarian' AND rr.user_id=${ownerId} AND rr.turn_id=${turnId}
      AND (i.id IS NULL OR ${personalMemoryHasGovernedSource(sql`i.source_refs`)}) LIMIT 1
  `);

  // The conversation lock orders source capture and personal-memory writes.
  // Personal memory can retain project visibility only.
  if (
    guarded.rows.length > 0 ||
    !capture.success ||
    (capture.data !== null &&
      (capture.data.state !== "complete" ||
        capture.data.restrictions.length > 0))
  ) {
    log.warn({ turnId, ownerId }, "[FIX] personal memory source fenced");
    throw new MaisterError(
      "PRECONDITION",
      "A turn with governed source context cannot write or suggest personal memory",
      { details: { reason: "governed_memory_source" } },
    );
  }

  return {
    conversationId: conversation.id,
    segmentId: turn.segmentId,
    messageId: turn.messageId,
  };
}

async function insertMemory(
  tx: Db,
  ownerId: string,
  draft: MemoryDraft,
  input: {
    origin: LibrarianMemoryItemRow["origin"];
    sourceMessageId: string | null;
    sourceProjectIds: string[];
  },
): Promise<string> {
  const projectId = await projectForDraft(tx, ownerId, draft);
  const page = authoredPageFields(draft);
  const path = draft.path ? normalizeKnowledgePath(draft.path) : null;
  const [item] = await tx
    .insert(librarianMemoryItems)
    .values({
      userId: ownerId,
      kind: draft.kind,
      path: path?.path ?? null,
      pathKey: path?.key ?? null,
      content: draft.content,
      scope: draft.scope,
      projectId,
      sourceRefs: input.sourceMessageId
        ? [{ messageId: input.sourceMessageId, projectId }]
        : [],
      sourceProjectIds: [
        ...new Set([
          ...input.sourceProjectIds,
          ...(projectId ? [projectId] : []),
        ]),
      ],
      origin: input.origin,
      validUntil: draft.validUntil ? new Date(draft.validUntil) : null,
    })
    .returning({ id: librarianMemoryItems.id })
    .catch(handleMemoryPathConflict);

  await tx.insert(librarianMemoryItemRevisions).values({
    itemId: item.id,
    revision: 1,
    content: draft.content,
    title: draft.title,
    path: path?.path ?? null,
    tags: page.tags,
    aliases: page.aliases,
    frontmatter: page.frontmatter,
  });
  await bindPersonalMemoryLinks(tx, {
    ownerId,
    itemId: item.id,
    revision: 1,
    path: path?.path ?? null,
    snapshot: { content: draft.content, frontmatter: page.frontmatter ?? null },
    projectIds: await visibleProjectIds(tx, ownerId),
  });
  log.info({ itemId: item.id, action: "remember" }, "librarian memory changed");

  return item.id;
}

/** Owner UI explicit memory write; the transaction itself is the generation boundary. */
export async function rememberPersonalMemory(
  ownerId: string,
  raw: MemoryDraft,
  db: Db = getDb() as unknown as Db,
): Promise<string> {
  const draft = memoryDraftSchema.parse(raw);

  return db.transaction(async (tx) => {
    const { conversation } = await lockOwnerConversation(tx, ownerId);

    if (conversation.resetState !== "none")
      throw new MaisterError("CONFLICT", "conversation is being reset", {
        details: { reason: "reset_in_progress" },
      });

    return insertMemory(tx, ownerId, draft, {
      origin: "explicit",
      sourceMessageId: null,
      sourceProjectIds: [],
    });
  });
}

/** A tool write must still be from the owner-message turn and the epoch it started under. */
export async function rememberFromLibrarianTurn(
  ownerId: string,
  turnId: string,
  raw: MemoryDraft,
  recordCreated: (tx: Db, itemId: string) => Promise<void>,
  db: Db = getDb() as unknown as Db,
): Promise<string> {
  const draft = memoryDraftSchema.parse(raw);

  return db.transaction(async (tx) => {
    const fence = await assertMemoryTurnFence(tx, ownerId, turnId);

    const sources = await tx
      .selectDistinct({ projectId: tokenAuditLog.project_id })
      .from(tokenAuditLog)
      .where(
        and(
          eq(tokenAuditLog.librarian_turn_id, turnId),
          isNotNull(tokenAuditLog.project_id),
        ),
      );
    const itemId = await insertMemory(tx, ownerId, draft, {
      origin: "explicit",
      sourceMessageId: fence.messageId,
      sourceProjectIds: sources
        .map((source) => source.projectId)
        .filter((id): id is string => id !== null),
    });

    await recordCreated(tx, itemId);

    return itemId;
  });
}

export async function rememberAcceptedSuggestion(
  tx: Db,
  ownerId: string,
  raw: MemoryDraft,
  expectedEpoch: number,
  sourceProjectIds: string[] = [],
): Promise<string> {
  const draft = memoryDraftSchema.parse(raw);
  const { conversation } = await lockOwnerConversation(tx, ownerId);

  if (
    conversation.resetState !== "none" ||
    conversation.contextEpoch !== expectedEpoch
  )
    throw new MaisterError(
      "CONFLICT",
      "memory suggestion lost its generation fence",
      {
        details: { reason: "generation_changed" },
      },
    );
  await assertMemorySuggestionNotForgotten(tx, ownerId, draft.content);

  return insertMemory(tx, ownerId, draft, {
    origin: "accepted_suggestion",
    sourceMessageId: null,
    sourceProjectIds,
  });
}

async function currentMemoryRevision(tx: Db, item: LibrarianMemoryItemRow) {
  const [revision] = await tx
    .select()
    .from(librarianMemoryItemRevisions)
    .where(
      and(
        eq(librarianMemoryItemRevisions.itemId, item.id),
        eq(librarianMemoryItemRevisions.revision, item.revision),
      ),
    );

  if (!revision)
    throw new Error(`memory revision ${item.id}:${item.revision} missing`);

  return revision;
}

export async function listPersonalMemory(
  ownerId: string,
  db: Db = getDb() as unknown as Db,
): Promise<{ items: MemoryItemView[]; memoryEnabledNextSegment: boolean }> {
  const { conversation } = await db.transaction((tx) =>
    lockOwnerConversation(tx, ownerId),
  );
  const visible = new Set(await visibleProjectIds(db, ownerId));
  const items = await db
    .select({
      ...getTableColumns(librarianMemoryItems),
      dependenciesReadable: personalMemoryDependenciesReadable(
        librarianMemoryItems.sourceRefs,
        librarianMemoryItems.userId,
      ),
    })
    .from(librarianMemoryItems)
    .where(
      and(
        eq(librarianMemoryItems.userId, ownerId),
        isNull(librarianMemoryItems.forgottenAt),
      ),
    );
  const projectIds = items
    .map((item) => item.projectId)
    .filter((id): id is string => !!id);
  const projectRows =
    projectIds.length > 0
      ? await db
          .select({ id: projects.id, slug: projects.slug })
          .from(projects)
          .where(inArray(projects.id, projectIds))
      : [];
  const slugById = new Map(
    projectRows.map((project) => [project.id, project.slug]),
  );
  const revisionRows =
    items.length > 0
      ? await db
          .select()
          .from(librarianMemoryItemRevisions)
          .where(
            inArray(
              librarianMemoryItemRevisions.itemId,
              items.map((item) => item.id),
            ),
          )
      : [];
  const revisionsByKey = new Map(
    revisionRows.map((revision) => [
      `${revision.itemId}:${revision.revision}`,
      revision,
    ]),
  );
  const now = new Date();

  return {
    memoryEnabledNextSegment: conversation.memoryEnabledNextSegment,
    items: items.map((item) => {
      const unavailableSource =
        !item.dependenciesReadable ||
        item.sourceProjectIds.some((id) => !visible.has(id));
      const expired = item.validUntil !== null && item.validUntil <= now;
      const head = revisionsByKey.get(`${item.id}:${item.revision}`);

      if (!head)
        throw new Error(`memory revision ${item.id}:${item.revision} missing`);

      return {
        id: item.id,
        kind: item.kind,
        content: unavailableSource ? "" : head.content,
        ...(!unavailableSource && {
          ...(head.title !== null && { title: head.title }),
          path: head.path,
          ...(head.tags !== null && { tags: head.tags }),
          ...(head.aliases !== null && { aliases: head.aliases }),
          ...(head.frontmatter !== null && { frontmatter: head.frontmatter }),
        }),
        scope: item.scope,
        projectSlug:
          item.projectId && !unavailableSource
            ? (slugById.get(item.projectId) ?? null)
            : null,
        origin: item.origin,
        validUntil: item.validUntil?.toISOString() ?? null,
        revision: item.revision,
        excludedReason: unavailableSource
          ? "source_unavailable"
          : expired
            ? "expired"
            : null,
        createdAt: item.createdAt.toISOString(),
        updatedAt: item.updatedAt.toISOString(),
      };
    }),
  };
}

export async function editPersonalMemory(
  ownerId: string,
  itemId: string,
  raw: MemoryPatch,
  db: Db = getDb() as unknown as Db,
  publication?: Readonly<{ scratchRunId: string }>,
): Promise<void> {
  const patch = memoryPatchSchema.parse(raw);

  await db.transaction(async (tx) => {
    await lockOwnerConversation(tx, ownerId);
    const [item] = await tx
      .select()
      .from(librarianMemoryItems)
      .where(
        and(
          eq(librarianMemoryItems.id, itemId),
          eq(librarianMemoryItems.userId, ownerId),
          isNull(librarianMemoryItems.forgottenAt),
          personalMemoryDependenciesReadable(
            librarianMemoryItems.sourceRefs,
            librarianMemoryItems.userId,
          ),
        ),
      )
      .for("update");

    if (!item) throw unavailable();
    if (item.revision !== patch.expectedRevision)
      throw new MaisterError("CONFLICT", "memory revision changed", {
        details: { reason: "stale_revision" },
      });
    const visible = new Set(await visibleProjectIds(tx, ownerId));

    if (
      item.sourceProjectIds.some((projectId) => !visible.has(projectId)) ||
      (item.projectId && !visible.has(item.projectId))
    )
      throw unavailable();
    const previous = await currentMemoryRevision(tx, item);
    const page = authoredPageFields(patch, previous);
    const selectedPath =
      patch.path == null ? patch.path : normalizeKnowledgePath(patch.path);
    const path =
      selectedPath === undefined ? previous.path : (selectedPath?.path ?? null);
    const revision = item.revision + 1;

    const next = {
      itemId,
      revision,
      content: patch.content ?? previous.content,
      title: patch.title ?? previous.title,
      path,
      tags: page.tags ?? previous.tags,
      aliases: page.aliases ?? previous.aliases,
      frontmatter: page.frontmatter ?? previous.frontmatter,
    };

    const validUntil =
      patch.validUntil === undefined
        ? item.validUntil
        : patch.validUntil === null
          ? null
          : new Date(patch.validUntil);
    const kind = patch.kind ?? item.kind;

    if (
      !publication &&
      kind === item.kind &&
      validUntil?.getTime() === item.validUntil?.getTime() &&
      next.content === previous.content &&
      next.title === previous.title &&
      next.path === previous.path &&
      samePageList(next.tags, previous.tags) &&
      samePageList(next.aliases, previous.aliases) &&
      (next.frontmatter ?? "") === (previous.frontmatter ?? "")
    ) {
      log.debug(
        { itemId, revision: item.revision },
        "[FIX] unchanged personal page kept its revision",
      );

      return;
    }

    await tx.insert(librarianMemoryItemRevisions).values(next);
    await tx
      .update(librarianMemoryItems)
      .set({
        revision,
        kind,
        path,
        pathKey:
          selectedPath === undefined
            ? item.pathKey
            : (selectedPath?.key ?? null),
        validUntil,
        updatedAt: new Date(),
      })
      .where(eq(librarianMemoryItems.id, itemId))
      .catch(handleMemoryPathConflict);
    await bindPersonalMemoryLinks(tx, {
      ownerId,
      itemId,
      revision,
      path,
      snapshot: next,
      previous,
      projectIds: [...visible],
    });
    log.info(
      {
        itemId,
        revision,
        action: "edit",
        sourceRunId: publication?.scratchRunId,
      },
      "librarian memory changed",
    );
  });
}

export async function forgetPersonalMemory(
  ownerId: string,
  itemId: string,
  db: Db = getDb() as unknown as Db,
): Promise<void> {
  await db.transaction(async (tx) => {
    const { conversation } = await lockOwnerConversation(tx, ownerId);
    const [item] = await tx
      .select()
      .from(librarianMemoryItems)
      .where(
        and(
          eq(librarianMemoryItems.id, itemId),
          eq(librarianMemoryItems.userId, ownerId),
          isNull(librarianMemoryItems.forgottenAt),
        ),
      )
      .for("update");

    if (!item) throw unavailable();
    const revisions = await tx
      .select({ content: librarianMemoryItemRevisions.content })
      .from(librarianMemoryItemRevisions)
      .where(eq(librarianMemoryItemRevisions.itemId, itemId));

    await tx
      .insert(librarianMemoryTombstones)
      .values(
        revisions.map((revision) => ({
          userId: ownerId,
          contentDigest: memoryContentDigest(revision.content),
        })),
      )
      .onConflictDoNothing();
    await tx
      .update(librarianMemoryItems)
      .set({ forgottenAt: new Date(), updatedAt: new Date() })
      .where(eq(librarianMemoryItems.id, itemId));
    await tx.delete(librarianMemoryLinks).where(sql`
      ${librarianMemoryLinks.itemId}=${itemId}
      OR (${librarianMemoryLinks.targetKind}='personal' AND ${librarianMemoryLinks.targetId}=${itemId})
    `);
    await tx
      .update(librarianScratchLessonReceipts)
      .set({ suppressedAt: new Date(), candidate: null })
      .where(
        and(
          eq(librarianScratchLessonReceipts.userId, ownerId),
          eq(librarianScratchLessonReceipts.publishedItemId, itemId),
        ),
      );
    const expiredCards = await tx
      .update(librarianCards)
      .set({ status: "expired", decidedAt: new Date() })
      .where(
        and(
          eq(librarianCards.conversationId, conversation.id),
          eq(librarianCards.targetMemoryItemId, itemId),
          eq(librarianCards.status, "pending"),
        ),
      )
      .returning({ id: librarianCards.id });

    if (expiredCards.length)
      await tx
        .update(librarianScratchLessonReceipts)
        .set({ cardId: null })
        .where(
          and(
            eq(librarianScratchLessonReceipts.userId, ownerId),
            inArray(
              librarianScratchLessonReceipts.cardId,
              expiredCards.map(({ id }) => id),
            ),
          ),
        );
    await tx
      .update(librarianConversations)
      .set({
        forgetGeneration: conversation.forgetGeneration + 1,
        contextEpoch: conversation.contextEpoch + 1,
        updatedAt: new Date(),
      })
      .where(eq(librarianConversations.id, conversation.id));
    await tx
      .update(librarianSegmentSummaries)
      .set({ invalidatedAt: new Date() })
      .where(
        and(
          inArray(
            librarianSegmentSummaries.segmentId,
            tx
              .select({ id: librarianSegments.id })
              .from(librarianSegments)
              .where(eq(librarianSegments.conversationId, conversation.id)),
          ),
          isNull(librarianSegmentSummaries.invalidatedAt),
          lt(
            librarianSegmentSummaries.forgetGeneration,
            conversation.forgetGeneration + 1,
          ),
        ),
      );
    log.info({ itemId, action: "forget" }, "librarian memory changed");
  });
}
