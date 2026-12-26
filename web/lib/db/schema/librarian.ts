import type { KnowledgeAccessCapture } from "@/lib/company/types";
import type { LibrarianSubject } from "@/lib/librarian/types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  jsonb,
  bigint,
  boolean,
  timestamp,
  date,
  check,
  unique,
  uniqueIndex,
  index,
  foreignKey,
  primaryKey,
} from "drizzle-orm/pg-core";

import { tsvector } from "./shared";
import { users } from "./auth";
import { memoryAuthoringRevisions, type RunnerSnapshot } from "./platform";
import { projects } from "./projects";
import { runs, tasks } from "./runs-core";
import { domainEvents } from "./domain-events";
import { nodeAttempts } from "./run-attempts-outcomes";
import { scratchRuns } from "./scratch-product";

import { DOMAIN_EVENT_KINDS } from "@/lib/domain-events/taxonomy";

export const LIBRARIAN_RESET_STATES = [
  "none",
  "resetting",
  "clearing",
] as const;

export const LIBRARIAN_MESSAGE_AUTHOR_KINDS = [
  "owner",
  "librarian",
  "update",
  "system",
] as const;

export const LIBRARIAN_MESSAGE_DELIVERY_STATES = [
  "accepted",
  "queued",
  "withdrawn",
  "withdrawn_by_reset",
  "processed",
] as const;

export const LIBRARIAN_TURN_VARIANTS = [
  "owner_message",
  "explain",
  "summary",
] as const;

export const LIBRARIAN_TURN_STATUSES = [
  "queued",
  "admitted",
  "running",
  "awaiting_answer",
  "completed",
  "stopped",
  "failed",
  "withdrawn",
] as const;

export const librarianConversations = pgTable(
  "librarian_conversations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    contextEpoch: integer("context_epoch").notNull().default(0),
    forgetGeneration: integer("forget_generation").notNull().default(0),
    historyGeneration: integer("history_generation").notNull().default(0),
    // No FK: the segment references the conversation.
    currentSegmentId: text("current_segment_id"),
    resetState: text("reset_state", { enum: LIBRARIAN_RESET_STATES })
      .notNull()
      .default("none"),
    subject: jsonb("subject").$type<LibrarianSubject>(),
    readThroughSeq: bigint("read_through_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    // The seq allocator: a deleted message never frees its seq, so the next
    // value cannot be derived from the surviving max(seq).
    lastSeq: bigint("last_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    memoryEnabledNextSegment: boolean("memory_enabled_next_segment")
      .notNull()
      .default(true),
    personalMemoryLanguage: text("personal_memory_language", {
      enum: ["en", "ru"],
    }),
    personalLessonGeneration: text("personal_lesson_generation"),
    personalLessonEnabledAt: timestamp("personal_lesson_enabled_at", {
      withTimezone: true,
    }),
    dailyTurnDate: date("daily_turn_date", { mode: "string" }),
    dailyTurnCount: integer("daily_turn_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    personalMemoryLanguageCheck: check(
      "librarian_personal_language_check",
      sql`${t.personalMemoryLanguage} IN ('en', 'ru')`,
    ),
    personalLessonGenerationCheck: check(
      "librarian_personal_lesson_generation_check",
      sql`(${t.personalLessonGeneration} IS NULL) = (${t.personalLessonEnabledAt} IS NULL)`,
    ),
    uniqUser: unique("librarian_conversations_user_uq").on(t.userId),
    uniqRun: unique("librarian_conversations_run_uq").on(t.runId),
    resetStateCheck: check(
      "librarian_conversations_reset_state_check",
      sql`${t.resetState} IN ('none', 'resetting', 'clearing')`,
    ),
  }),
);

export type LibrarianConversationRow =
  typeof librarianConversations.$inferSelect;

export const librarianSegments = pgTable(
  "librarian_segments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    startedAt: timestamp("started_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    uniqOrdinal: unique("librarian_segments_ordinal_uq").on(
      t.conversationId,
      t.ordinal,
    ),
  }),
);

export type LibrarianSegmentRow = typeof librarianSegments.$inferSelect;

export const librarianMessages = pgTable(
  "librarian_messages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id),
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    authorKind: text("author_kind", {
      enum: LIBRARIAN_MESSAGE_AUTHOR_KINDS,
    }).notNull(),
    clientMessageId: text("client_message_id"),
    body: text("body").notNull(),
    bodyTsv: tsvector("body_tsv").generatedAlwaysAs(
      sql`to_tsvector('simple', "librarian_messages"."body")`,
    ),
    subject: jsonb("subject").$type<LibrarianSubject>(),
    deliveryState: text("delivery_state", {
      enum: LIBRARIAN_MESSAGE_DELIVERY_STATES,
    })
      .notNull()
      .default("accepted"),
    // Plain references: the turn, card and update each reference the message.
    turnId: text("turn_id"),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    cardId: text("card_id"),
    updateId: text("update_id"),
    attachmentDigest: text("attachment_digest"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqSeq: unique("librarian_messages_seq_uq").on(t.conversationId, t.seq),
    uniqClientId: uniqueIndex("librarian_messages_client_id_uq")
      .on(t.conversationId, t.clientMessageId)
      .where(sql`${t.clientMessageId} IS NOT NULL`),
    idxBodyTsv: index("librarian_messages_body_tsv_idx").using(
      "gin",
      t.bodyTsv,
    ),
    // IDX-10 (migration 0410): segment message retrieval in retrieveLibrarianContext.
    idxSegmentSeq: index("librarian_messages_segment_seq_idx").on(
      t.segmentId,
      t.seq,
    ),
    authorKindCheck: check(
      "librarian_messages_author_kind_check",
      sql`${t.authorKind} IN ('owner', 'librarian', 'update', 'system')`,
    ),
    deliveryStateCheck: check(
      "librarian_messages_delivery_state_check",
      sql`${t.deliveryState} IN ('accepted', 'queued', 'withdrawn', 'withdrawn_by_reset', 'processed')`,
    ),
  }),
);

export type LibrarianMessageRow = typeof librarianMessages.$inferSelect;

export const librarianTurns = pgTable(
  "librarian_turns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id),
    messageId: text("message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    variant: text("variant", { enum: LIBRARIAN_TURN_VARIANTS }).notNull(),
    status: text("status", { enum: LIBRARIAN_TURN_STATUSES }).notNull(),
    // Closed vocabulary (application-enforced): start_failed, host_lost,
    // deadline, capability_trip, summary_invalid.
    failureReason: text("failure_reason"),
    // No FK: the snapshot references its turn.
    knowledgeAccess: jsonb("knowledge_access").$type<KnowledgeAccessCapture>(),
    memoryAuthoringRevisionId: text("memory_authoring_revision_id").references(
      () => memoryAuthoringRevisions.id,
    ),
    memoryAuthoringCommandId: text("memory_authoring_command_id"),
    knowledgeLanguage: text("knowledge_language", { enum: ["en", "ru"] }),
    contextSnapshotId: text("context_snapshot_id"),
    runnerSnapshot: jsonb("runner_snapshot").$type<RunnerSnapshot>(),
    // No FK: the token references its turn.
    tokenId: text("token_id"),
    // Start attempts spent on this turn; the D19 re-issue arm stops at 3.
    startAttempts: integer("start_attempts").notNull().default(0),
    startLeaseAt: timestamp("start_lease_at", {
      withTimezone: true,
      mode: "date",
    }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }),
    admittedAt: timestamp("admitted_at", { withTimezone: true, mode: "date" }),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqOwner: unique("librarian_turns_owner_uq").on(
      t.id,
      t.conversationId,
      t.segmentId,
    ),
    uniqOneActive: uniqueIndex("librarian_turns_one_active_uq")
      .on(t.conversationId)
      .where(sql`${t.status} IN ('admitted', 'running', 'awaiting_answer')`),
    uniqOneSummary: uniqueIndex("librarian_turns_one_summary_uq")
      .on(t.segmentId)
      .where(
        sql`${t.variant} = 'summary' AND ${t.status} IN ('queued', 'admitted', 'running')`,
      ),
    idxConversationStatus: index("librarian_turns_conversation_status_idx").on(
      t.conversationId,
      t.status,
    ),
    // IDX-11 (migration 0410): segment knowledge-turn retrieval in retrieveLibrarianContext.
    idxSegmentKnowledge: index("librarian_turns_segment_knowledge_idx")
      .on(t.segmentId)
      .where(sql`${t.knowledgeAccess} IS NOT NULL`),
    variantCheck: check(
      "librarian_turns_variant_check",
      sql`${t.variant} IN ('owner_message', 'explain', 'summary')`,
    ),
    statusCheck: check(
      "librarian_turns_status_check",
      sql`${t.status} IN ('queued', 'admitted', 'running', 'awaiting_answer', 'completed', 'stopped', 'failed', 'withdrawn')`,
    ),
    runningHasSnapshot: check(
      "librarian_turns_running_has_snapshot_check",
      sql`${t.status} <> 'running' OR ${t.contextSnapshotId} IS NOT NULL`,
    ),
    failedHasReason: check(
      "librarian_turns_failed_has_reason_check",
      sql`${t.status} <> 'failed' OR ${t.failureReason} IS NOT NULL`,
    ),
  }),
);

export type LibrarianTurnRow = typeof librarianTurns.$inferSelect;

export const librarianContextSnapshots = pgTable(
  "librarian_context_snapshots",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    turnId: text("turn_id")
      .notNull()
      .references(() => librarianTurns.id, { onDelete: "cascade" }),
    instructionsVersion: text("instructions_version").notNull(),
    messageIds: text("message_ids").array().notNull(),
    summaryRevisions: jsonb("summary_revisions")
      .$type<Record<string, number>>()
      .notNull(),
    memoryItemRevisions: jsonb("memory_item_revisions")
      .$type<Record<string, number>>()
      .notNull(),
    authzFingerprint: text("authz_fingerprint").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    charCount: integer("char_count").notNull(),
    truncated: boolean("truncated").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTurn: index("librarian_context_snapshots_turn_idx").on(t.turnId),
  }),
);

export type LibrarianContextSnapshotRow =
  typeof librarianContextSnapshots.$inferSelect;

export const librarianOperations = pgTable(
  "librarian_operations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id),
    turnId: text("turn_id").references(() => librarianTurns.id, {
      onDelete: "set null",
    }),
    cardId: text("card_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    kind: text("kind").notNull(),
    requestDigest: text("request_digest").notNull(),
    target: jsonb("target").$type<Record<string, string>>().notNull(),
    status: text("status", {
      enum: ["admitted", "succeeded", "refused", "failed", "unknown"],
    }).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    uniqKey: unique("librarian_operations_key_uq").on(
      t.conversationId,
      t.idempotencyKey,
    ),
    idxHistory: index("librarian_operations_history_idx").on(
      t.conversationId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    idxSegmentDigest: index("librarian_operations_segment_digest_idx").on(
      t.segmentId,
      t.requestDigest,
    ),
    statusCheck: check(
      "librarian_operations_status_check",
      sql`${t.status} IN ('admitted', 'succeeded', 'refused', 'failed', 'unknown')`,
    ),
    terminalShapeCheck: check(
      "librarian_operations_terminal_shape_check",
      sql`${t.status} NOT IN ('refused', 'failed') OR ${t.errorCode} IS NOT NULL`,
    ),
  }),
);

export type LibrarianOperationRow = typeof librarianOperations.$inferSelect;

export const librarianCards = pgTable(
  "librarian_cards",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id").references(() => librarianSegments.id),
    sourceScratchRunId: text("source_scratch_run_id").references(
      () => scratchRuns.runId,
      { onDelete: "cascade" },
    ),
    sourceEpisodeKey: text("source_episode_key"),
    candidateVersion: integer("candidate_version"),
    targetMemoryItemId: text("target_memory_item_id"),
    targetMemoryRevision: integer("target_memory_revision"),
    messageId: text("message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    kind: text("kind", {
      enum: [
        "statement_proposal",
        "confirmation",
        "memory_suggestion",
        "knowledge_proposal",
        "brain_proposal",
        "vault_edit",
        "question",
      ],
    }).notNull(),
    status: text("status", {
      enum: [
        "pending",
        "accepted",
        "rejected",
        "expired",
        "superseded",
        "cleared_by_reset",
      ],
    }).notNull(),
    target: jsonb("target").$type<Record<string, string>>().notNull(),
    targetRevision: text("target_revision"),
    questionTurnId: text("question_turn_id"),
    questionKey: text("question_key"),
    questionCheckpointAt: timestamp("question_checkpoint_at", {
      withTimezone: true,
      mode: "date",
    }),
    questionAnswer: jsonb("question_answer").$type<Record<string, unknown>>(),
    additionalNote: text("additional_note"),
    questionDeliveredAt: timestamp("question_delivered_at", {
      withTimezone: true,
      mode: "date",
    }),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    effectContext: jsonb("effect_context").$type<Record<string, unknown>>(),
    payloadDigest: text("payload_digest").notNull(),
    requiresOwner: boolean("requires_owner").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    scratchSourceShape: check(
      "librarian_cards_scratch_source_shape_check",
      sql`(
      (${t.sourceScratchRunId} IS NULL AND ${t.segmentId} IS NOT NULL AND ${t.sourceEpisodeKey} IS NULL AND ${t.candidateVersion} IS NULL
        AND ${t.targetMemoryItemId} IS NULL AND ${t.targetMemoryRevision} IS NULL)
      OR (${t.kind} = 'memory_suggestion' AND ${t.sourceScratchRunId} IS NOT NULL AND ${t.segmentId} IS NULL
        AND ${t.sourceEpisodeKey} IS NOT NULL AND ${t.candidateVersion} IS NOT NULL AND ${t.candidateVersion} > 0
        AND ((${t.targetMemoryItemId} IS NULL AND ${t.targetMemoryRevision} IS NULL)
          OR (${t.targetMemoryItemId} IS NOT NULL AND ${t.targetMemoryRevision} IS NOT NULL AND ${t.targetMemoryRevision} > 0)))
      ) IS TRUE`,
    ),
    questionOwner: foreignKey({
      name: "librarian_cards_question_owner_fk",
      columns: [t.questionTurnId, t.conversationId, t.segmentId],
      foreignColumns: [
        librarianTurns.id,
        librarianTurns.conversationId,
        librarianTurns.segmentId,
      ],
    }).onDelete("cascade"),
    questionKeyUnique: uniqueIndex("librarian_cards_question_key_uq")
      .on(t.questionTurnId, t.questionKey)
      .where(sql`${t.kind} = 'question'`),
    additionalNoteShape: check(
      "librarian_cards_additional_note_shape_check",
      sql`(${t.additionalNote} IS NULL OR (${t.kind} = 'question' AND ${t.status} = 'accepted' AND length(${t.additionalNote}) BETWEEN 1 AND 2000)) IS TRUE`,
    ),
    pendingQuestion: uniqueIndex("librarian_cards_pending_question_uq")
      .on(t.questionTurnId)
      .where(sql`${t.kind} = 'question' AND ${t.status} = 'pending'`),
    questionShape: check(
      "librarian_cards_question_shape_check",
      sql`(
      (${t.kind} <> 'question' AND ${t.questionTurnId} IS NULL AND ${t.questionKey} IS NULL
        AND ${t.questionCheckpointAt} IS NULL AND ${t.questionAnswer} IS NULL AND ${t.questionDeliveredAt} IS NULL)
      OR (${t.kind} = 'question' AND ${t.questionTurnId} IS NOT NULL
        AND length(${t.questionKey}) BETWEEN 1 AND 128 AND ${t.requiresOwner}
        AND (${t.status} <> 'pending' OR (${t.questionAnswer} IS NULL AND ${t.decidedAt} IS NULL))
        AND (${t.status} <> 'accepted' OR (${t.questionCheckpointAt} IS NOT NULL
          AND jsonb_typeof(${t.questionAnswer}) = 'object' AND ${t.decidedAt} IS NOT NULL))
        AND (${t.questionDeliveredAt} IS NULL OR ${t.status} = 'accepted'))
    ) IS TRUE`,
    ),
    idxHistory: index("librarian_cards_history_idx").on(
      t.conversationId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    idxPendingExpiry: index("librarian_cards_pending_expiry_idx")
      .on(t.conversationId, t.expiresAt)
      .where(sql`${t.status} = 'pending'`),
    idxPendingTarget: index("librarian_cards_pending_target_idx")
      .using("gin", t.target.op("jsonb_path_ops"))
      .where(sql`${t.status} = 'pending'`),
    kindCheck: check(
      "librarian_cards_kind_check",
      sql`${t.kind} IN ('statement_proposal', 'confirmation', 'memory_suggestion', 'knowledge_proposal', 'brain_proposal', 'vault_edit', 'question')`,
    ),
    statusCheck: check(
      "librarian_cards_status_check",
      sql`${t.status} IN ('pending', 'accepted', 'rejected', 'expired', 'superseded', 'cleared_by_reset')`,
    ),
  }),
);

export type LibrarianCardRow = typeof librarianCards.$inferSelect;

export const librarianTaskSelections = pgTable(
  "librarian_task_selections",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id").notNull(),
    segmentId: text("segment_id").notNull(),
    turnId: text("turn_id").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    cardId: text("card_id")
      .notNull()
      .unique()
      .references(() => librarianCards.id, { onDelete: "cascade" }),
    operationId: text("operation_id")
      .notNull()
      .unique()
      .references(() => librarianOperations.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    audienceDigest: text("audience_digest").notNull(),
    contentDigest: text("content_digest").notNull(),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    taskRevision: integer("task_revision"),
    statementRevision: integer("statement_revision"),
    manifestDigest: text("manifest_digest"),
    sourceRefs: jsonb("source_refs")
      .$type<ReadonlyArray<Record<string, unknown>>>()
      .notNull(),
    state: text("state", {
      enum: ["pending", "selected", "consumed"],
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    turn: foreignKey({
      name: "librarian_task_selection_turn_fk",
      columns: [t.turnId, t.conversationId, t.segmentId],
      foreignColumns: [
        librarianTurns.id,
        librarianTurns.conversationId,
        librarianTurns.segmentId,
      ],
    }).onDelete("cascade"),
    expiry: index("librarian_task_selection_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.state} <> 'consumed'`),
    turnIdx: index("librarian_task_selection_turn_idx").on(
      t.turnId,
      t.conversationId,
      t.segmentId,
    ),
    ownerIdx: index("librarian_task_selection_owner_idx").on(t.ownerId),
    taskIdx: index("librarian_task_selection_task_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    target: check(
      "librarian_task_selection_target_check",
      sql`(
      (${t.taskId} IS NULL AND ${t.taskRevision} IS NULL AND ${t.statementRevision} IS NULL AND ${t.manifestDigest} IS NULL)
      OR (${t.taskId} IS NOT NULL AND ${t.taskRevision} >= 0 AND ${t.manifestDigest} ~ '^[a-f0-9]{64}$'
          AND (${t.statementRevision} IS NULL OR ${t.statementRevision} >= 0))
    ) IS TRUE`,
    ),
    source: check(
      "librarian_task_selection_source_check",
      sql`(
      ${t.state} IN ('pending','selected','consumed') AND ${t.expiresAt} > ${t.createdAt}
      AND ${t.audienceDigest} ~ '^[a-f0-9]{64}$' AND ${t.contentDigest} ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(${t.sourceRefs}) = 'array'
      AND jsonb_array_length(${t.sourceRefs}) BETWEEN 1 AND 6
    ) IS TRUE`,
    ),
  }),
);

export const librarianTaskLinks = pgTable(
  "librarian_task_links",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    meaning: text("meaning", {
      enum: ["created_from", "refined_in", "mentioned"],
    }).notNull(),
    fromMessageId: text("from_message_id").references(
      () => librarianMessages.id,
      {
        onDelete: "set null",
      },
    ),
    toMessageId: text("to_message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    statementRevision: integer("statement_revision"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxHistory: index("librarian_task_links_history_idx").on(
      t.conversationId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    idxTask: index("librarian_task_links_task_idx").on(t.taskId),
    meaningCheck: check(
      "librarian_task_links_meaning_check",
      sql`${t.meaning} IN ('created_from', 'refined_in', 'mentioned')`,
    ),
  }),
);

export type LibrarianTaskLinkRow = typeof librarianTaskLinks.$inferSelect;

export const librarianUpdates = pgTable(
  "librarian_updates",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    domainEventId: bigint("domain_event_id", { mode: "number" })
      .notNull()
      .references(() => domainEvents.id),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    kind: text("kind", { enum: DOMAIN_EVENT_KINDS }).notNull(),
    status: text("status", {
      enum: ["pending", "delivered", "skipped_no_access", "failed"],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    messageId: text("message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    lastErrorCode: text("last_error_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    deliveredAt: timestamp("delivered_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    uniqEvent: unique("librarian_updates_event_uq").on(
      t.conversationId,
      t.domainEventId,
    ),
    idxConversation: index("librarian_updates_conversation_created_idx").on(
      t.conversationId,
      t.createdAt,
    ),
    statusCheck: check(
      "librarian_updates_status_check",
      sql`${t.status} IN ('pending', 'delivered', 'skipped_no_access', 'failed')`,
    ),
    attemptsCheck: check(
      "librarian_updates_attempts_check",
      sql`${t.attempts} >= 0`,
    ),
    failedHasErrorCheck: check(
      "librarian_updates_failed_has_error_check",
      sql`${t.status} <> 'failed' OR ${t.lastErrorCode} IS NOT NULL`,
    ),
  }),
);

export type LibrarianUpdateRow = typeof librarianUpdates.$inferSelect;

export const LIBRARIAN_MEMORY_KINDS = [
  "preference",
  "goal",
  "commitment",
  "fact",
] as const;

export const LIBRARIAN_MEMORY_SCOPES = ["general", "project"] as const;

export const LIBRARIAN_MEMORY_ORIGINS = [
  "explicit",
  "accepted_suggestion",
] as const;

export type LibrarianMemorySourceRef = {
  projectId: string | null;
} & (
  | { messageId: string }
  | { scratchRunId: string; evidenceKey: string; digest: string }
  | { kind: "personal_revision"; itemId: string; revision: number }
  | { kind: "unknown_scratch_lineage"; evidenceKey: string }
  | { kind: "unknown_folder_sources"; turnId: string }
  | { kind: "project_action"; action: "readRepoFiles" | "readBrain" }
);

export type LibrarianSummaryContent = {
  decisions: string[];
  proposals: string[];
  uncertainties: string[];
};

export const librarianMemoryItems = pgTable(
  "librarian_memory_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: LIBRARIAN_MEMORY_KINDS }).notNull(),
    content: text("content").notNull(),
    scope: text("scope", { enum: LIBRARIAN_MEMORY_SCOPES }).notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    sourceRefs: jsonb("source_refs")
      .$type<LibrarianMemorySourceRef[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    origin: text("origin", { enum: LIBRARIAN_MEMORY_ORIGINS }).notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true, mode: "date" }),
    revision: integer("revision").notNull().default(1),
    path: text("path"),
    pathKey: text("path_key"),
    forgottenAt: timestamp("forgotten_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    userPathUnique: uniqueIndex("librarian_memory_items_user_path_uq")
      .on(t.userId, t.pathKey)
      .where(sql`${t.forgottenAt} IS NULL AND ${t.pathKey} IS NOT NULL`),
    pathShape: check(
      "librarian_memory_items_path_check",
      sql`(${t.path} IS NULL AND ${t.pathKey} IS NULL) OR (${t.path} IS NOT NULL AND ${t.pathKey} IS NOT NULL AND octet_length(${t.path}) BETWEEN 1 AND 512 AND octet_length(${t.pathKey}) BETWEEN 1 AND 512)`,
    ),
    userActiveIdx: index("librarian_memory_items_user_active_idx")
      .on(t.userId)
      .where(sql`${t.forgottenAt} IS NULL`),
    kindCheck: check(
      "librarian_memory_items_kind_check",
      sql`${t.kind} IN ('preference', 'goal', 'commitment', 'fact')`,
    ),
    scopeCheck: check(
      "librarian_memory_items_scope_check",
      sql`${t.scope} IN ('general', 'project')`,
    ),
    originCheck: check(
      "librarian_memory_items_origin_check",
      sql`${t.origin} IN ('explicit', 'accepted_suggestion')`,
    ),
    revisionCheck: check(
      "librarian_memory_items_revision_check",
      sql`${t.revision} >= 1`,
    ),
    projectScopeCheck: check(
      "librarian_memory_items_project_scope_check",
      sql`(${t.scope} = 'project') = (${t.projectId} IS NOT NULL)`,
    ),
  }),
);

export type LibrarianMemoryItemRow = typeof librarianMemoryItems.$inferSelect;

export const librarianMemoryItemRevisions = pgTable(
  "librarian_memory_item_revisions",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => librarianMemoryItems.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    content: text("content").notNull(),
    title: text("title"),
    path: text("path"),
    tags: jsonb("tags").$type<readonly string[]>(),
    aliases: jsonb("aliases").$type<readonly string[]>(),
    frontmatter: text("frontmatter"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.itemId, t.revision] }),
    revisionCheck: check(
      "librarian_memory_item_revisions_revision_check",
      sql`${t.revision} >= 1`,
    ),
  }),
);

export const librarianMemoryLinks = pgTable(
  "librarian_memory_links",
  {
    itemId: text("item_id").notNull(),
    revision: integer("revision").notNull(),
    occurrence: integer("occurrence").notNull(),
    kind: text("kind", { enum: ["mention", "relation"] }).notNull(),
    targetKind: text("target_kind", {
      enum: ["personal", "knowledge"],
    }).notNull(),
    targetId: text("target_id").notNull(),
    targetRevision: integer("target_revision"),
    startOffset: integer("start_offset"),
    endOffset: integer("end_offset"),
    property: text("property", { enum: ["depends_on", "related_to"] }),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.itemId, t.revision, t.occurrence] }),
    item: foreignKey({
      columns: [t.itemId, t.revision],
      foreignColumns: [
        librarianMemoryItemRevisions.itemId,
        librarianMemoryItemRevisions.revision,
      ],
      name: "librarian_memory_links_revision_fk",
    }).onDelete("cascade"),
    incoming: index("librarian_memory_links_incoming_idx").on(
      t.targetKind,
      t.targetId,
      t.targetRevision,
    ),
  }),
);

export const librarianMemoryReadReceipts = pgTable(
  "librarian_memory_read_receipts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    consumerKind: text("consumer_kind", {
      enum: ["librarian", "scratch"],
    }).notNull(),
    consumerId: text("consumer_id").notNull(),
    turnId: text("turn_id").notNull(),
    itemId: text("item_id").notNull(),
    revision: integer("revision").notNull(),
    forgetGeneration: integer("forget_generation").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [
        t.userId,
        t.consumerKind,
        t.consumerId,
        t.turnId,
        t.itemId,
        t.revision,
        t.forgetGeneration,
      ],
    }),
    // A deleted source must still be identifiable when a derived reply is read.
    revisionCheck: check(
      "librarian_memory_read_revision_check",
      sql`${t.revision} >= 1`,
    ),
    consumerCheck: check(
      "librarian_memory_read_consumer_check",
      sql`${t.consumerKind} IN ('librarian','scratch') AND ${t.forgetGeneration} >= 0`,
    ),
  }),
);

export const librarianScratchLessonReceipts = pgTable(
  "librarian_scratch_lesson_receipts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    episodeKey: text("episode_key").notNull(),
    candidateSlot: integer("candidate_slot").notNull(),
    sourceRunId: text("source_run_id").references(() => scratchRuns.runId, {
      onDelete: "set null",
    }),
    cardId: text("card_id").references(() => librarianCards.id, {
      onDelete: "set null",
    }),
    publishedItemId: text("published_item_id").references(
      () => librarianMemoryItems.id,
      { onDelete: "set null" },
    ),
    candidate: jsonb("candidate").$type<Readonly<Record<string, unknown>>>(),
    leaseToken: text("lease_token"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
    suppressedAt: timestamp("suppressed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.episodeKey, t.candidateSlot] }),
    byPublishedItem: index("librarian_scratch_lessons_item_idx").on(
      t.publishedItemId,
    ),
    identityCheck: check(
      "librarian_scratch_lesson_receipt_identity_check",
      sql`${t.episodeKey} ~ '^[0-9a-f]{64}$' AND ${t.candidateSlot} >= 0`,
    ),
  }),
);

export const librarianScratchLessonDeliveries = pgTable(
  "librarian_scratch_lesson_deliveries",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceRunId: text("source_run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    deliveryKey: text("delivery_key").notNull(),
    requestDigest: text("request_digest").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.sourceRunId, t.deliveryKey] }),
    byRun: index("librarian_scratch_lesson_deliveries_run_idx").on(
      t.sourceRunId,
    ),
    digestShape: check(
      "librarian_scratch_lesson_delivery_digest_check",
      sql`${t.requestDigest} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

export const knowledgeNavigationReceipts = pgTable(
  "knowledge_navigation_receipts",
  {
    ordinal: bigint("ordinal", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    librarianTurnId: text("librarian_turn_id").references(
      () => librarianTurns.id,
      { onDelete: "cascade" },
    ),
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "cascade",
    }),
    scratchTurnKey: text("scratch_turn_key"),
    operation: text("operation", {
      enum: ["search", "get", "folders", "connections", "result", "witness"],
    }).notNull(),
    selection: jsonb("selection")
      .$type<Readonly<Record<string, unknown>>>()
      .notNull(),
    references: jsonb("references")
      .$type<readonly Readonly<Record<string, unknown>>[]>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    runOrder: index("knowledge_navigation_receipts_run_idx").on(
      t.runId,
      t.ordinal.desc(),
    ),
    librarianOrder: index("knowledge_navigation_receipts_librarian_idx").on(
      t.librarianTurnId,
      t.ordinal.desc(),
    ),
    consumerShape: check(
      "knowledge_navigation_receipt_consumer_check",
      sql`(${t.runId} IS NOT NULL) <> (${t.librarianTurnId} IS NOT NULL)`,
    ),
  }),
);

export const scratchLessonSourceAudiences = pgTable(
  "scratch_lesson_source_audiences",
  {
    runId: text("run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    sourceKind: text("source_kind", { enum: ["message", "result"] }).notNull(),
    sourceId: text("source_id").notNull(),
    digest: text("digest").notNull(),
    visibility: text("visibility", { enum: ["private", "project"] }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.runId, t.sourceKind, t.sourceId] }),
    shape: check(
      "scratch_lesson_source_audience_shape",
      sql`${t.sourceKind} IN ('message','result') AND ${t.visibility} IN ('private','project') AND ${t.digest} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

export type LibrarianMemoryItemRevisionRow =
  typeof librarianMemoryItemRevisions.$inferSelect;

export const librarianMemoryTombstones = pgTable(
  "librarian_memory_tombstones",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    contentDigest: text("content_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.userId, t.contentDigest] }) }),
);

export type LibrarianMemoryTombstoneRow =
  typeof librarianMemoryTombstones.$inferSelect;

export const librarianSegmentSummaries = pgTable(
  "librarian_segment_summaries",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    fromSeq: bigint("from_seq", { mode: "bigint" }).notNull(),
    toSeq: bigint("to_seq", { mode: "bigint" }).notNull(),
    content: jsonb("content").$type<LibrarianSummaryContent>().notNull(),
    knowledgeAccess: jsonb("knowledge_access").$type<KnowledgeAccessCapture>(),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    forgetGeneration: integer("forget_generation").notNull(),
    historyGeneration: integer("history_generation").notNull(),
    invalidatedAt: timestamp("invalidated_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRevision: unique("librarian_segment_summaries_revision_uq").on(
      t.segmentId,
      t.revision,
    ),
    rangeCheck: check(
      "librarian_segment_summaries_range_check",
      sql`${t.fromSeq} <= ${t.toSeq}`,
    ),
  }),
);

export type LibrarianSegmentSummaryRow =
  typeof librarianSegmentSummaries.$inferSelect;
