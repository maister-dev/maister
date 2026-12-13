import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type { LibrarianMemorySourceRef } from "@/lib/db/schema";
import type {
  ScratchEvidenceSelection,
  ScratchLessonActor,
} from "@/lib/knowledge-learning/scratch-evidence";

import { randomUUID } from "node:crypto";

import { and, eq, isNull, sql } from "drizzle-orm";
import { createTwoFilesPatch } from "diff";
import pino from "pino";
import { z } from "zod";

import { openPersonalMemoryPage } from "./page-reader";

import { getBrainSettings, isEmbeddingConfigured } from "@/lib/brain/settings";
import {
  librarianCards,
  librarianConversations,
  librarianMemoryItems,
  librarianScratchLessonDeliveries,
  librarianScratchLessonReceipts,
  scratchRuns,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { parseCursorPayload, signCursorPayload } from "@/lib/keyset-cursor";
import {
  distillLessonPacket,
  lessonContent,
  requireLessonProvider,
} from "@/lib/knowledge-learning/distill-packet";
import {
  lockScratchEvidence,
  readScratchEvidence,
} from "@/lib/knowledge-learning/scratch-evidence";
import {
  assertMemorySuggestionNotForgotten,
  editPersonalMemory,
  rememberAcceptedSuggestion,
} from "@/lib/librarian/memory";
import {
  readMemoryAuthoringRevision,
  readMemoryAuthoringSettings,
} from "@/lib/memory-authoring/settings";
import { postgresTextSchema } from "@/lib/text-schema";
import { truncateUtf16 } from "@/lib/utf8";

const log = pino({ name: "personal-memory.scratch-lessons" });
const namespace = "maister.private-scratch-lesson.v1";
const id = z.string().min(1).max(128);
const key = z.string().regex(/^[a-f0-9]{64}$/);
const revision = z.number().int().positive().max(2147483647);
const targetPage = z.strictObject({
  kind: z.literal("personal"),
  id,
  revision,
  label: z.string().optional(),
});

export const personalScratchLessonSubmission = z.strictObject({
  previewToken: z.string().min(1).max(2048),
  idempotencyKey: z.string().regex(/^[A-Za-z0-9._:-]{8,128}$/),
  selected: z
    .array(
      z.strictObject({
        candidateId: key,
        target: targetPage.optional(),
        editedTitle: postgresTextSchema.min(1).max(256).optional(),
        editedContent: postgresTextSchema
          .min(1)
          .max(32000)
          .regex(/\S/)
          .optional(),
      }),
    )
    .min(1)
    .max(12),
});
export const personalScratchLessonEdits = z.strictObject({
  candidateVersion: revision,
  title: postgresTextSchema.min(1).max(256).optional(),
  content: postgresTextSchema.min(1).max(32000).regex(/\S/).optional(),
  target: targetPage.nullable().optional(),
});
const selector = z.object({
  key,
  kind: z.enum(["message", "result"]),
  id,
  digest: key,
});
const retained = z.object({
  source: selector,
  guideRevision: id,
  language: z.enum(["en", "ru"]),
  draft: lessonContent.nullable(),
});
const previewToken = z.object({
  runId: id,
  userId: id,
  keys: z.array(key).max(12),
  expiration: z.number(),
});

type Entry = Awaited<ReturnType<typeof readScratchEvidence>>[number];
type Stored = z.infer<typeof retained>;
type Target = z.infer<typeof targetPage>;
export type ScratchLessonEdits = z.infer<typeof personalScratchLessonEdits>;

function unavailable(): MaisterError {
  return new MaisterError(
    "UNAUTHORIZED",
    "The personal lesson source is unavailable",
  );
}

function stale(): MaisterError {
  return new MaisterError("CONFLICT", "Refresh the lesson proposal", {
    details: { reason: "stale_lesson_preview" },
  });
}

async function acquireConversation(tx: Db, actor: ScratchLessonActor) {
  await tx
    .insert(librarianConversations)
    .values({ userId: actor.userId })
    .onConflictDoNothing({ target: librarianConversations.userId });
  const [conversation] = await tx
    .select()
    .from(librarianConversations)
    .where(eq(librarianConversations.userId, actor.userId))
    .for("update");

  if (
    !conversation ||
    conversation.resetState !== "none" ||
    (actor.generation &&
      conversation.personalLessonGeneration !== actor.generation)
  )
    throw stale();

  return conversation;
}

function queryReceipt(userId: string, episodeKey: string) {
  return and(
    eq(librarianScratchLessonReceipts.userId, userId),
    eq(librarianScratchLessonReceipts.episodeKey, episodeKey),
    eq(librarianScratchLessonReceipts.candidateSlot, 0),
  );
}

async function confirmSource(
  tx: Db,
  actor: ScratchLessonActor,
  captured: Stored["source"],
) {
  const [source] = await readScratchEvidence(
    tx,
    actor,
    "personal",
    captured.kind === "message"
      ? { messageId: captured.id }
      : { resultRevision: Number(captured.id) },
  );

  if (
    !source ||
    source.key !== captured.key ||
    source.digest !== captured.digest
  )
    throw unavailable();

  return source;
}

async function protectScratchLessonSource(
  tx: Db,
  runId: string,
): Promise<void> {
  const changed = await tx
    .update(scratchRuns)
    .set({ personalMemoryProtectedAt: new Date() })
    .where(
      and(
        eq(scratchRuns.runId, runId),
        isNull(scratchRuns.personalMemoryProtectedAt),
      ),
    )
    .returning({ runId: scratchRuns.runId });

  if (changed.length)
    log.debug(
      { runId },
      "[FIX:scratch-lesson-source] explicit personal lesson protects the Scratch source",
    );
}

async function generate(db: Db, actor: ScratchLessonActor, entry: Entry) {
  const settings = await readMemoryAuthoringSettings(db);
  const leaseToken = randomUUID();
  const claim = await db.transaction(async (tx) => {
    const source = await confirmSource(tx, actor, entry);
    const conversation = await acquireConversation(tx, actor);
    const draft = {
      source: selector.parse(source),
      guideRevision: settings.authoringGuide.revision,
      language:
        conversation.personalMemoryLanguage ?? settings.knowledgeLanguage,
      draft: null,
    };

    await tx
      .insert(librarianScratchLessonReceipts)
      .values({
        userId: actor.userId,
        episodeKey: entry.key,
        candidateSlot: 0,
        sourceRunId: actor.runId,
        candidate: draft,
      })
      .onConflictDoNothing();
    const where = queryReceipt(actor.userId, entry.key);
    const [row] = await tx
      .select()
      .from(librarianScratchLessonReceipts)
      .where(where)
      .for("update");

    if (!row || row.suppressedAt) return null;
    const candidate = retained.parse(row.candidate);

    await confirmSource(tx, actor, candidate.source);
    if (row.generatedAt) return { candidate, generated: true };
    if (row.leaseUntil && row.leaseUntil.valueOf() > Date.now()) throw stale();
    await tx
      .update(librarianScratchLessonReceipts)
      .set({ leaseToken, leaseUntil: new Date(Date.now() + 180_000) })
      .where(where);

    return { candidate, generated: false };
  });

  if (!claim || claim.generated) return claim?.candidate ?? null;
  try {
    const guide = await readMemoryAuthoringRevision(
      db,
      claim.candidate.guideRevision,
    );
    const complete = await requireLessonProvider(db);
    const draft = await distillLessonPacket(
      { guide, language: claim.candidate.language },
      [entry],
      async (prompt) => {
        await db.transaction(async (tx) => {
          await confirmSource(tx, actor, claim.candidate.source);
          await acquireConversation(tx, actor);
          if (!actor.generation)
            await protectScratchLessonSource(tx, actor.runId);
        });

        return complete(prompt);
      },
    );

    return await db.transaction(async (tx) => {
      await confirmSource(tx, actor, claim.candidate.source);
      await acquireConversation(tx, actor);
      const next = { ...claim.candidate, draft };
      const [wrote] = await tx
        .update(librarianScratchLessonReceipts)
        .set({
          candidate: next,
          generatedAt: new Date(),
          leaseToken: null,
          leaseUntil: null,
        })
        .where(
          and(
            queryReceipt(actor.userId, entry.key),
            eq(librarianScratchLessonReceipts.leaseToken, leaseToken),
            sql`${librarianScratchLessonReceipts.leaseUntil}>clock_timestamp() AND ${librarianScratchLessonReceipts.suppressedAt} IS NULL`,
          ),
        )
        .returning({ episodeKey: librarianScratchLessonReceipts.episodeKey });

      if (!wrote) throw stale();

      return next;
    });
  } catch (error) {
    await db
      .update(librarianScratchLessonReceipts)
      .set({ leaseToken: null, leaseUntil: null })
      .where(
        and(
          queryReceipt(actor.userId, entry.key),
          eq(librarianScratchLessonReceipts.leaseToken, leaseToken),
        ),
      );
    throw error;
  }
}

export async function previewPersonalScratchLessons(
  db: Db,
  actor: ScratchLessonActor,
  selection: ScratchEvidenceSelection,
) {
  const entries = await db.transaction((tx) =>
    readScratchEvidence(tx, actor, "personal", selection),
  );
  const candidates = [];

  for (const source of entries) {
    const candidate = await generate(db, actor, source);

    if (!candidate?.draft) continue;
    candidates.push({
      candidateId: source.key,
      title: candidate.draft.title,
      content: candidate.draft.markdown,
      candidateVersion: 1,
      diff: truncateUtf16(
        createTwoFilesPatch(
          "",
          candidate.draft.title,
          "",
          candidate.draft.markdown,
        ),
        32000,
      ),
      evidence: [
        {
          kind: source.kind,
          href: source.href,
          excerpt: truncateUtf16(source.excerpt, 2000),
          anchor: source.identity,
        },
      ],
    });
  }
  const selected = new Set(candidates.map(({ candidateId }) => candidateId));

  await db.transaction(async (tx) => {
    const current = await readScratchEvidence(tx, actor, "personal", selection);
    const live = new Map(current.map(({ key, digest }) => [key, digest]));

    if (
      entries.some(
        ({ key, digest }) => selected.has(key) && live.get(key) !== digest,
      )
    )
      throw unavailable();
    if (!actor.generation && selected.size)
      await protectScratchLessonSource(tx, actor.runId);
  });

  return candidates.length
    ? {
        outcome: "ready" as const,
        candidates,
        previewToken: signCursorPayload(namespace, {
          runId: actor.runId,
          userId: actor.userId,
          keys: candidates.map(({ candidateId }) => candidateId),
          expiration: Date.now() + 30 * 60_000,
        }),
      }
    : { outcome: "insufficient_evidence" as const, candidates };
}

async function readTarget(tx: Db, userId: string, target: Target) {
  const page = await openPersonalMemoryPage(tx, userId, { itemId: target.id });

  if (page.revision !== target.revision) throw stale();

  return page;
}

function targetIdentity(target?: Pick<Target, "id" | "revision"> | null) {
  return target ? { id: target.id, revision: target.revision } : null;
}

async function retainDeliveryKey(
  tx: Db,
  actor: ScratchLessonActor,
  deliveryKey: string,
  requestDigest: string,
): Promise<boolean> {
  const [created] = await tx
    .insert(librarianScratchLessonDeliveries)
    .values({
      userId: actor.userId,
      sourceRunId: actor.runId,
      deliveryKey,
      requestDigest,
    })
    .onConflictDoNothing()
    .returning({ deliveryKey: librarianScratchLessonDeliveries.deliveryKey });

  if (created) return false;
  const [original] = await tx
    .select({ requestDigest: librarianScratchLessonDeliveries.requestDigest })
    .from(librarianScratchLessonDeliveries)
    .where(
      and(
        eq(librarianScratchLessonDeliveries.userId, actor.userId),
        eq(librarianScratchLessonDeliveries.sourceRunId, actor.runId),
        eq(librarianScratchLessonDeliveries.deliveryKey, deliveryKey),
      ),
    );

  if (original?.requestDigest !== requestDigest)
    throw new MaisterError(
      "CONFLICT",
      "The lesson submission key has already been used",
      {
        details: { reason: "idempotency_payload_mismatch" },
      },
    );

  return true;
}

export async function submitPersonalScratchLessons(
  db: Db,
  actor: ScratchLessonActor,
  input: z.infer<typeof personalScratchLessonSubmission>,
) {
  const token = previewToken.safeParse(
    parseCursorPayload(namespace, input.previewToken),
  );

  if (
    !token.success ||
    token.data.runId !== actor.runId ||
    token.data.userId !== actor.userId ||
    token.data.expiration < Date.now() ||
    input.selected.some(
      ({ candidateId }) => !token.data.keys.includes(candidateId),
    )
  )
    throw stale();
  const selected = [...input.selected].sort((left, right) =>
    left.candidateId.localeCompare(right.candidateId),
  );

  if (
    new Set(selected.map(({ candidateId }) => candidateId)).size !==
    selected.length
  )
    throw new MaisterError(
      "CONFIG",
      "Lesson selections must not repeat a candidate",
    );
  const requestDigest = contentDigest(
    selected.map(({ candidateId, target, editedTitle, editedContent }) => ({
      candidateId,
      target: targetIdentity(target),
      title: editedTitle ?? null,
      content: editedContent ?? null,
    })),
  );

  return db.transaction(async (tx) => {
    await lockScratchEvidence(tx, actor, "personal");
    const conversation = await acquireConversation(tx, actor);
    const replaying = await retainDeliveryKey(
      tx,
      actor,
      actor.generation
        ? `automatic:${input.idempotencyKey}`
        : `manual:${input.idempotencyKey}`,
      requestDigest,
    );
    const response = [];

    for (const item of selected) {
      const where = queryReceipt(actor.userId, item.candidateId);
      const [row] = await tx
        .select()
        .from(librarianScratchLessonReceipts)
        .where(where)
        .for("update");

      if (!row || row.suppressedAt || !row.generatedAt) throw unavailable();
      const candidate = retained.parse(row.candidate);

      await confirmSource(tx, actor, candidate.source);
      if (!candidate.draft) throw unavailable();
      const memory = {
        kind: "preference" as const,
        scope: "general" as const,
        title: item.editedTitle ?? candidate.draft.title,
        content: item.editedContent ?? candidate.draft.markdown,
      };
      const submittedDigest = contentDigest({
        memory,
        target: targetIdentity(item.target),
      });

      if (row.cardId) {
        const [card] = await tx
          .select()
          .from(librarianCards)
          .where(eq(librarianCards.id, row.cardId))
          .for("update");

        if (!card) throw unavailable();
        if (
          card.status === "expired" ||
          (card.status === "pending" && card.expiresAt < new Date())
        ) {
          if (replaying) throw stale();
          if (card.status === "pending")
            await tx
              .update(librarianCards)
              .set({ status: "expired", decidedAt: new Date() })
              .where(eq(librarianCards.id, card.id));
        } else {
          if (item.target)
            await openPersonalMemoryPage(tx, actor.userId, {
              itemId: item.target.id,
            });
          if (
            card.targetMemoryItemId &&
            card.targetMemoryItemId !== item.target?.id
          )
            await openPersonalMemoryPage(tx, actor.userId, {
              itemId: card.targetMemoryItemId,
            });
          if (
            row.publishedItemId &&
            row.publishedItemId !== card.targetMemoryItemId
          )
            await openPersonalMemoryPage(tx, actor.userId, {
              itemId: row.publishedItemId,
            });
          const priorDigest =
            card.target.scratchSubmissionDigest ??
            contentDigest({
              memory: { ...memory, ...cardMemory.parse(card.payload).memory },
              target:
                card.targetMemoryItemId && card.targetMemoryRevision
                  ? {
                      id: card.targetMemoryItemId,
                      revision: card.targetMemoryRevision,
                    }
                  : null,
            });

          if (!actor.generation && priorDigest !== submittedDigest)
            throw stale();
          response.push({
            candidateId: item.candidateId,
            reviewId: row.cardId,
            destination: "personal_review",
            status: card.status,
            reused: true,
          });
          continue;
        }
      }
      if (replaying) throw stale();
      if (item.target) await readTarget(tx, actor.userId, item.target);
      const cardId = randomUUID();
      const payload = { action: "memory_suggest", memory };

      try {
        await assertMemorySuggestionNotForgotten(
          tx,
          actor.userId,
          memory.content,
        );
      } catch (error) {
        if (
          !actor.generation ||
          !isMaisterError(error) ||
          error.details?.reason !== "forgotten_memory"
        )
          throw error;
        await tx
          .update(librarianScratchLessonReceipts)
          .set({ suppressedAt: new Date(), candidate: null })
          .where(where);
        log.info(
          { runId: actor.runId, outcome: "forgotten_memory" },
          "automatic personal lesson suppressed",
        );
        continue;
      }
      await tx.insert(librarianCards).values({
        id: cardId,
        conversationId: conversation.id,
        segmentId: null,
        sourceScratchRunId: actor.runId,
        sourceEpisodeKey: item.candidateId,
        candidateVersion: 1,
        targetMemoryItemId: item.target?.id,
        targetMemoryRevision: item.target?.revision,
        kind: "memory_suggestion",
        status: "pending",
        target: { scratchSubmissionDigest: submittedDigest },
        payload,
        payloadDigest: contentDigest(payload),
        requiresOwner: true,
        expiresAt: new Date(Date.now() + 30 * 24 * 60 * 60_000),
      });
      await tx
        .update(librarianScratchLessonReceipts)
        .set({ cardId })
        .where(where);
      response.push({
        candidateId: item.candidateId,
        reviewId: cardId,
        destination: "personal_review",
        status: "pending",
        reused: false,
      });
    }

    return { items: response };
  });
}

const cardMemory = z.object({
  memory: z.object({ title: z.string(), content: z.string() }),
});

function acceptedReviewMatches(
  card: typeof librarianCards.$inferSelect,
  edits: ScratchLessonEdits | undefined,
): boolean {
  if (!edits) return true;
  const { memory } = cardMemory.parse(card.payload);

  return (
    edits.candidateVersion === card.candidateVersion &&
    (edits.title === undefined || edits.title === memory.title) &&
    (edits.content === undefined || edits.content === memory.content) &&
    (edits.target === undefined ||
      ((edits.target?.id ?? null) === card.targetMemoryItemId &&
        (edits.target?.revision ?? null) === card.targetMemoryRevision))
  );
}

export async function inspectPersonalScratchLesson(
  db: Db,
  actor: ScratchLessonActor,
  cardId: string,
) {
  return db.transaction(async (tx) => {
    await lockScratchEvidence(tx, actor, "personal");
    const [card] = await tx
      .select()
      .from(librarianCards)
      .innerJoin(
        librarianConversations,
        eq(librarianConversations.id, librarianCards.conversationId),
      )
      .where(
        and(
          eq(librarianCards.id, cardId),
          eq(librarianCards.sourceScratchRunId, actor.runId),
          eq(librarianConversations.userId, actor.userId),
        ),
      );

    if (!card?.librarian_cards.sourceEpisodeKey) throw unavailable();
    const record = card.librarian_cards;
    const [receipt] = await tx
      .select()
      .from(librarianScratchLessonReceipts)
      .where(queryReceipt(actor.userId, record.sourceEpisodeKey!));

    if (!receipt || receipt.suppressedAt || receipt.cardId !== cardId)
      throw unavailable();
    const evidence = await confirmSource(
      tx,
      actor,
      retained.parse(receipt.candidate).source,
    );
    const { memory } = cardMemory.parse(record.payload);

    if (record.targetMemoryItemId)
      await openPersonalMemoryPage(tx, actor.userId, {
        itemId: record.targetMemoryItemId,
      });
    if (
      receipt.publishedItemId &&
      receipt.publishedItemId !== record.targetMemoryItemId
    )
      await openPersonalMemoryPage(tx, actor.userId, {
        itemId: receipt.publishedItemId,
      });

    return {
      id: cardId,
      memory,
      evidence,
      status: record.status,
      candidateVersion: record.candidateVersion,
      targetId: record.targetMemoryItemId,
      targetRevision: record.targetMemoryRevision,
      published: receipt.publishedItemId,
    };
  });
}

export async function decidePersonalScratchLesson(
  db: Db,
  input: {
    cardId: string;
    runId: string;
    userId: string;
    decision: "accept" | "reject";
    edits?: ScratchLessonEdits;
  },
) {
  return db.transaction(async (tx) => {
    await lockScratchEvidence(tx, input, "personal");
    const conversation = await acquireConversation(tx, input);
    const [card] = await tx
      .select()
      .from(librarianCards)
      .where(
        and(
          eq(librarianCards.id, input.cardId),
          eq(librarianCards.conversationId, conversation.id),
          eq(librarianCards.sourceScratchRunId, input.runId),
        ),
      )
      .for("update");

    if (!card?.sourceEpisodeKey) throw unavailable();
    const where = queryReceipt(input.userId, card.sourceEpisodeKey);
    const [receipt] = await tx
      .select()
      .from(librarianScratchLessonReceipts)
      .where(where)
      .for("update");

    if (!receipt || receipt.suppressedAt || receipt.cardId !== card.id)
      throw unavailable();
    const source = await confirmSource(
      tx,
      input,
      retained.parse(receipt.candidate).source,
    );
    const response = { cardId: card.id };

    if (
      card.status === "accepted" &&
      receipt.publishedItemId &&
      input.decision === "accept"
    ) {
      await openPersonalMemoryPage(tx, input.userId, {
        itemId: receipt.publishedItemId,
      });
      if (!acceptedReviewMatches(card, input.edits)) throw stale();

      return {
        statusCode: 200,
        body: {
          ...response,
          status: "accepted",
          memoryItemId: receipt.publishedItemId,
          revision: card.targetMemoryRevision
            ? card.targetMemoryRevision + 1
            : 1,
        },
      };
    }
    if (card.status === "rejected" && input.decision === "reject") {
      if (input.edits && input.edits.candidateVersion !== card.candidateVersion)
        throw stale();

      return { statusCode: 200, body: { ...response, status: "rejected" } };
    }
    if (
      !input.edits ||
      card.status !== "pending" ||
      card.expiresAt < new Date() ||
      input.edits?.candidateVersion !== card.candidateVersion
    )
      throw stale();
    if (input.decision === "reject") {
      await tx
        .update(librarianCards)
        .set({ status: "rejected", decidedAt: new Date() })
        .where(eq(librarianCards.id, card.id));

      return { statusCode: 200, body: { ...response, status: "rejected" } };
    }
    const { memory: base } = cardMemory.parse(card.payload);
    const memory = {
      kind: "preference" as const,
      scope: "general" as const,
      title: input.edits.title ?? base.title,
      content: input.edits.content ?? base.content,
    };
    const target =
      input.edits.target === undefined
        ? card.targetMemoryItemId && card.targetMemoryRevision
          ? {
              kind: "personal" as const,
              id: card.targetMemoryItemId,
              revision: card.targetMemoryRevision,
            }
          : null
        : input.edits.target;

    await assertMemorySuggestionNotForgotten(tx, input.userId, memory.content);
    let itemId: string;

    if (target) {
      await readTarget(tx, input.userId, target);
      await editPersonalMemory(
        input.userId,
        target.id,
        {
          expectedRevision: target.revision,
          title: memory.title,
          content: memory.content,
        },
        tx,
        { scratchRunId: input.runId },
      );
      itemId = target.id;
    } else {
      itemId = await rememberAcceptedSuggestion(
        tx,
        input.userId,
        memory,
        conversation.contextEpoch,
      );
    }
    const refs: LibrarianMemorySourceRef[] = [
      {
        scratchRunId: input.runId,
        evidenceKey: source.key,
        digest: source.digest,
        projectId: source.projectId,
      },
    ];

    for (const page of source.personalSources ?? [])
      refs.push({ kind: "personal_revision", projectId: null, ...page });
    for (const projectId of source.sourceMemberProjectIds ?? [])
      refs.push({ kind: "project_action", action: "readRepoFiles", projectId });
    for (const projectId of source.sourceBrainProjectIds ?? [])
      refs.push({ kind: "project_action", action: "readBrain", projectId });
    const projects = [
      ...new Set([
        ...(source.projectId ? [source.projectId] : []),
        ...(source.sourceProjectIds ?? []),
      ]),
    ];

    await tx
      .update(librarianMemoryItems)
      .set({
        sourceRefs: sql`(SELECT jsonb_agg(DISTINCT reference)
          FROM jsonb_array_elements(${librarianMemoryItems.sourceRefs} || ${JSON.stringify(refs)}::jsonb) reference)`,
        sourceProjectIds: sql`ARRAY(SELECT unnest(${librarianMemoryItems.sourceProjectIds})
          UNION SELECT jsonb_array_elements_text(${JSON.stringify(projects)}::jsonb))`,
      })
      .where(eq(librarianMemoryItems.id, itemId));
    await protectScratchLessonSource(tx, input.runId);
    await tx
      .update(librarianCards)
      .set({
        status: "accepted",
        decidedAt: new Date(),
        targetMemoryItemId: target?.id ?? null,
        targetMemoryRevision: target?.revision ?? null,
        payload: { action: "memory_suggest", memory },
        payloadDigest: contentDigest({ action: "memory_suggest", memory }),
      })
      .where(eq(librarianCards.id, card.id));
    await tx
      .update(librarianScratchLessonReceipts)
      .set({ publishedItemId: itemId })
      .where(where);
    log.info(
      { cardId: card.id, outcome: "accepted", baseRevision: target?.revision },
      "personal lesson reviewed",
    );

    return {
      statusCode: 200,
      body: {
        ...response,
        status: "accepted",
        memoryItemId: itemId,
        revision: target ? target.revision + 1 : 1,
      },
    };
  });
}

export async function runPrivateScratchLessonSweep(db: Db): Promise<number> {
  const settings = await getBrainSettings(db);

  if (!isEmbeddingConfigured(settings) || !settings.distillModel) return 0;

  const { rows } = await db.execute(sql`
    WITH due AS (
      SELECT s.run_id FROM scratch_runs s
      JOIN librarian_conversations c ON c.user_id=s.created_by_user_id AND c.personal_lesson_generation=s.personal_lesson_generation
      JOIN users u ON u.id=s.created_by_user_id AND u.account_status='active' AND NOT u.must_change_password
      WHERE s.visibility='private' AND s.personal_lesson_processed_at IS NULL
        AND s.personal_lesson_generation IS NOT NULL AND s.dialog_status IN ('Review','Done','Abandoned')
        AND c.reset_state='none' AND coalesce(s.personal_lesson_retry_at,s.updated_at)<=statement_timestamp()
      ORDER BY coalesce(s.personal_lesson_retry_at,s.updated_at),s.run_id
      LIMIT 2 FOR UPDATE OF s SKIP LOCKED
    )
    UPDATE scratch_runs s
    SET personal_lesson_retry_at=statement_timestamp()+interval '40 minutes'
    FROM due WHERE s.run_id=due.run_id
    RETURNING s.run_id,s.created_by_user_id,s.personal_lesson_generation,s.personal_lesson_retry_at::text AS claimed_until
  `);
  let processed = 0;

  for (const row of z
    .array(
      z.object({
        run_id: id,
        created_by_user_id: id,
        personal_lesson_generation: id,
        claimed_until: z.string(),
      }),
    )
    .parse(rows)) {
    const actor = {
      runId: row.run_id,
      userId: row.created_by_user_id,
      generation: row.personal_lesson_generation,
    };
    const claim = and(
      eq(scratchRuns.runId, actor.runId),
      eq(scratchRuns.personalLessonGeneration, actor.generation),
      sql`${scratchRuns.personalLessonRetryAt}=${row.claimed_until}::timestamptz`,
      isNull(scratchRuns.personalLessonProcessedAt),
    );

    try {
      const preview = await previewPersonalScratchLessons(db, actor, {
        selection: "completed_run",
      });

      if (preview.outcome === "ready" && preview.previewToken) {
        const selected = preview.candidates
          .map(({ candidateId }) => ({ candidateId }))
          .sort((left, right) =>
            left.candidateId.localeCompare(right.candidateId),
          );

        await submitPersonalScratchLessons(db, actor, {
          previewToken: preview.previewToken,
          idempotencyKey: `private-lesson:${contentDigest(selected)}`,
          selected,
        });
      }
    } catch (error) {
      if (
        !isMaisterError(error) ||
        !(
          [
            "UNAUTHORIZED",
            "ACCOUNT_INACTIVE",
            "PASSWORD_CHANGE_REQUIRED",
          ].includes(error.code) || error.details?.reason === "run_unavailable"
        )
      ) {
        await db
          .update(scratchRuns)
          .set({
            personalLessonRetryAt: sql`clock_timestamp()+interval '5 minutes'`,
          })
          .where(claim);
        log.warn(
          {
            runId: actor.runId,
            code: isMaisterError(error) ? error.code : "unexpected",
            reason: isMaisterError(error) ? error.details?.reason : undefined,
          },
          "[FIX:scratch-lesson-sweep] automatic personal lesson deferred",
        );
        continue;
      }
      log.info(
        { runId: actor.runId, code: error.code, outcome: "source_unavailable" },
        "automatic personal lesson skipped",
      );
    }
    const settled = await db
      .update(scratchRuns)
      .set({
        personalLessonProcessedAt: new Date(),
        personalLessonRetryAt: null,
      })
      .where(claim)
      .returning({ id: scratchRuns.runId });

    processed += settled.length;
  }

  return processed;
}

export async function listPrivateScratchLessonCards(db: Db, userId: string) {
  const { rows } = await db.execute(sql`
    SELECT c.id,s.run_id FROM librarian_cards c JOIN librarian_conversations l ON l.id=c.conversation_id
    JOIN scratch_runs s ON s.run_id=c.source_scratch_run_id AND s.created_by_user_id=l.user_id AND s.visibility='private'
    JOIN librarian_scratch_lesson_receipts r ON r.card_id=c.id AND r.user_id=l.user_id AND r.suppressed_at IS NULL
    WHERE l.user_id=${userId} AND c.status='pending' AND c.expires_at>clock_timestamp()
    ORDER BY c.created_at DESC,c.id LIMIT 30
  `);
  const candidates = z.array(z.object({ id, run_id: id })).parse(rows);
  const cards = [];

  for (const candidate of candidates) {
    try {
      const card = await inspectPersonalScratchLesson(
        db,
        { runId: candidate.run_id, userId },
        candidate.id,
      );

      if (card.status === "pending")
        cards.push({
          id: card.id,
          runId: candidate.run_id,
          title: card.memory.title,
        });
    } catch (error) {
      if (
        !isMaisterError(error) ||
        (error.code !== "UNAUTHORIZED" && error.code !== "PRECONDITION")
      )
        throw error;
    }
  }

  return cards;
}
