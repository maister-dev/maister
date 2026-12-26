import type { KnowledgeAccessRestriction } from "@/lib/company/types";
import type {
  SpaceProposalPayload,
  SpaceProposalDiff,
  SpaceProposalConfirmReceipt,
} from "@/lib/spaces/proposal-contract";
import type {
  SpaceQuestion,
  SpaceQuestionAnswer,
} from "@/lib/spaces/structured-ask-contract";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  timestamp,
  boolean,
  index,
  check,
  primaryKey,
  unique,
  jsonb,
  bigint,
  uniqueIndex,
  foreignKey,
  type AnyPgColumn,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { platformAcpRunners } from "./platform";
import { projects } from "./projects";
import { runs, tasks } from "./runs-core";

import {
  SPACE_STATUSES,
  SPACE_ROLES,
  SPACE_PROJECT_STATUSES,
  SPACE_REFERENCE_KINDS,
  SPACE_IDEMPOTENCY_SCOPES,
  SPACE_DISCUSSION_SCOPE_KINDS,
  SPACE_DISCUSSION_STATUSES,
  SPACE_DISCUSSION_MESSAGE_ROLES,
  type SpaceDiscussionVisibilityRef,
  SPACE_DISCUSSION_TARGET_SCOPE_KINDS,
  SPACE_DISCUSSION_TURN_STATUSES,
  SPACE_DISCUSSION_SOURCE_KINDS,
  SPACE_DISCUSSION_EVENT_TYPES,
  SPACE_DISCUSSION_CHANGE_KINDS,
} from "@/lib/spaces/types";

export const spaces = pgTable(
  "spaces",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    status: text("status", { enum: SPACE_STATUSES })
      .notNull()
      .default("active"),
    scopeGeneration: integer("scope_generation").notNull().default(1),
    revision: integer("revision").notNull().default(1),
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
    retiredByUserId: text("retired_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ownerFrozenAt: timestamp("owner_frozen_at", {
      withTimezone: true,
      mode: "date",
    }),
    ambientCompanyKnowledgeEnabled: boolean("ambient_company_knowledge_enabled")
      .notNull()
      .default(true),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    statusUpdatedIdx: index("spaces_status_updated_idx").on(
      t.status,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    statusCheck: check(
      "spaces_status_check",
      sql`${t.status} IN ('active','retired')`,
    ),
    shapeCheck: check(
      "spaces_shape_check",
      sql`(${t.slug} ~ '^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$' AND length(trim(${t.name})) BETWEEN 1 AND 120 AND length(${t.description}) <= 4000 AND ${t.scopeGeneration} >= 1 AND ${t.revision} >= 1 AND ((${t.status} = 'retired') = (${t.retiredAt} IS NOT NULL))) IS TRUE`,
    ),
  }),
);

export const spaceMembers = pgTable(
  "space_members",
  {
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: SPACE_ROLES }).notNull(),
    addedByUserId: text("added_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.spaceId, t.userId] }),
    userIdx: index("space_members_user_idx").on(t.userId, t.spaceId),
    roleCheck: check(
      "space_members_role_check",
      sql`${t.role} IN ('owner','contributor','reader')`,
    ),
  }),
);

export const spaceProjects = pgTable(
  "space_projects",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status", { enum: SPACE_PROJECT_STATUSES })
      .notNull()
      .default("active"),
    roleLabel: text("role_label"),
    addedByUserId: text("added_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    addedInGeneration: integer("added_in_generation").notNull(),
    withdrawnAt: timestamp("withdrawn_at", {
      withTimezone: true,
      mode: "date",
    }),
    withdrawnByUserId: text("withdrawn_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceProjectUq: unique("space_projects_space_project_uq").on(
      t.spaceId,
      t.projectId,
    ),
    projectIdx: index("space_projects_project_idx").on(
      t.projectId,
      t.spaceId,
      t.status,
    ),
    statusCheck: check(
      "space_projects_status_check",
      sql`${t.status} IN ('active','withdrawn')`,
    ),
    shapeCheck: check(
      "space_projects_shape_check",
      sql`(${t.addedInGeneration} >= 1 AND (${t.roleLabel} IS NULL OR length(trim(${t.roleLabel})) BETWEEN 1 AND 64) AND ((${t.status} = 'withdrawn') = (${t.withdrawnAt} IS NOT NULL))) IS TRUE`,
    ),
  }),
);

export const spaceReferences = pgTable(
  "space_references",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    refKind: text("ref_kind", { enum: SPACE_REFERENCE_KINDS }).notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    targetId: text("target_id").notNull(),
    targetRevision: integer("target_revision"),
    targetDigest: text("target_digest"),
    addedByUserId: text("added_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceIdx: index("space_references_space_idx").on(
      t.spaceId,
      t.createdAt.desc(),
    ),
    kindCheck: check(
      "space_references_kind_check",
      sql`${t.refKind} IN ('knowledge','artifact','discussion','task','external')`,
    ),
    shapeCheck: check(
      "space_references_shape_check",
      sql`(length(trim(${t.targetId})) BETWEEN 1 AND 256 AND (${t.targetRevision} IS NULL OR ${t.targetRevision} >= 1) AND (${t.targetDigest} IS NULL OR ${t.targetDigest} ~ '^[a-f0-9]{64}$')) IS TRUE`,
    ),
  }),
);

export const spaceOrphanRecoveries = pgTable(
  "space_orphan_recoveries",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    recoveredByAdminId: text("recovered_by_admin_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    grantedOwnerUserId: text("granted_owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceIdx: index("space_orphan_recoveries_space_idx").on(
      t.spaceId,
      t.createdAt.desc(),
    ),
    reasonCheck: check(
      "space_orphan_recoveries_reason_check",
      sql`length(trim(${t.reason})) BETWEEN 1 AND 2000`,
    ),
  }),
);

export const spaceIdempotencyRecords = pgTable(
  "space_idempotency_records",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    principalUserId: text("principal_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    spaceId: text("space_id").references(() => spaces.id, {
      onDelete: "cascade",
    }),
    scopeKind: text("scope_kind", { enum: SPACE_IDEMPOTENCY_SCOPES }).notNull(),
    resourceId: text("resource_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    responseStatus: integer("response_status").notNull(),
    responseJson: jsonb("response_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    keyUq: unique("space_idempotency_records_key_uq").on(
      t.principalUserId,
      t.scopeKind,
      t.resourceId,
      t.idempotencyKey,
    ),
    expiresIdx: index("space_idempotency_records_expires_idx").on(t.expiresAt),
    shapeCheck: check(
      "space_idempotency_records_shape_check",
      sql`(${t.scopeKind} IN ('space','discussion','proposal','initiative','review','release_set','release_step','relation') AND length(trim(${t.resourceId})) BETWEEN 1 AND 128 AND ${t.idempotencyKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.requestDigest} ~ '^[a-f0-9]{64}$') IS TRUE`,
    ),
  }),
);

// Phase 2 (0421, ADR-229): durable Product discussions (unbound | project | space),
// seq-ordered messages, per-viewer archive/read cursor, and idle-only bind preview/receipt.
export const spaceDiscussions = pgTable(
  "space_discussions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    scopeKind: text("scope_kind", {
      enum: SPACE_DISCUSSION_SCOPE_KINDS,
    }).notNull(),
    spaceId: text("space_id").references(() => spaces.id, {
      onDelete: "cascade",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    title: text("title").notNull(),
    status: text("status", { enum: SPACE_DISCUSSION_STATUSES })
      .notNull()
      .default("open"),
    scopeGeneration: integer("scope_generation").notNull().default(1),
    contextEpoch: integer("context_epoch").notNull().default(1),
    lastEventSeq: bigint("last_event_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    revision: integer("revision").notNull().default(1),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceIdx: index("space_discussions_space_idx").on(
      t.spaceId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    projectIdx: index("space_discussions_project_idx").on(
      t.projectId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    ownerIdx: index("space_discussions_owner_idx").on(
      t.ownerUserId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    scopeKindCheck: check(
      "space_discussions_scope_kind_check",
      sql`${t.scopeKind} IN ('unbound','project','space')`,
    ),
    statusCheck: check(
      "space_discussions_status_check",
      sql`${t.status} IN ('open','closed')`,
    ),
    shapeCheck: check(
      "space_discussions_shape_check",
      sql`(length(trim(${t.title})) BETWEEN 1 AND 200 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND ${t.lastEventSeq} >= 0 AND ${t.revision} >= 1 AND ((${t.scopeKind} = 'unbound' AND ${t.ownerUserId} IS NOT NULL AND ${t.spaceId} IS NULL AND ${t.projectId} IS NULL) OR (${t.scopeKind} = 'project' AND ${t.projectId} IS NOT NULL AND ${t.spaceId} IS NULL) OR (${t.scopeKind} = 'space' AND ${t.spaceId} IS NOT NULL AND ${t.projectId} IS NULL))) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionMessages = pgTable(
  "space_discussion_messages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    role: text("role", { enum: SPACE_DISCUSSION_MESSAGE_ROLES }).notNull(),
    authorUserId: text("author_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    turnId: text("turn_id"),
    scopeGeneration: integer("scope_generation").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    body: text("body").notNull(),
    visibilityRefs: jsonb("visibility_refs")
      .$type<SpaceDiscussionVisibilityRef[]>()
      .notNull()
      .default([]),
    restrictedOnBind: boolean("restricted_on_bind").notNull().default(false),
    clientMessageId: text("client_message_id"),
    structuredAsk: jsonb("structured_ask").$type<SpaceQuestion>(),
    structuredAskRecipientId: text("structured_ask_recipient_id"),
    structuredAskAnswer: jsonb(
      "structured_ask_answer",
    ).$type<SpaceQuestionAnswer>(),
    askResponseToId: text("ask_response_to_id"),
    hasAttachments: boolean("has_attachments").notNull().default(false),
    attachmentDigest: text("attachment_digest"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    discSeqUq: unique("space_discussion_messages_disc_seq_uq").on(
      t.discussionId,
      t.seq,
    ),
    discIdUq: unique("space_discussion_messages_disc_id_uq").on(
      t.discussionId,
      t.id,
    ),
    clientMsgUq: uniqueIndex("space_discussion_messages_client_msg_uq")
      .on(t.discussionId, t.authorUserId, t.clientMessageId)
      .where(sql`${t.clientMessageId} IS NOT NULL`),
    askResponseOwner: foreignKey({
      name: "space_discussion_messages_ask_response_fk",
      columns: [t.discussionId, t.askResponseToId],
      foreignColumns: [t.discussionId, t.id],
    }).onDelete("cascade"),
    askResponseUnique: uniqueIndex("space_discussion_messages_ask_response_uq")
      .on(t.discussionId, t.askResponseToId)
      .where(sql`${t.askResponseToId} IS NOT NULL`),
    structuredAskShape: check(
      "space_discussion_messages_structured_ask_shape_check",
      sql`(((${t.structuredAsk} IS NULL AND ${t.structuredAskRecipientId} IS NULL AND ${t.structuredAskAnswer} IS NULL)
        OR (${t.role} = 'assistant' AND ${t.turnId} IS NOT NULL AND length(${t.structuredAskRecipientId}) BETWEEN 1 AND 192
          AND jsonb_typeof(${t.structuredAsk}) = 'object' AND jsonb_typeof(${t.structuredAsk}->'schema') = 'object'
          AND ${t.structuredAsk}->'schema'->>'kind' = 'structured_ask'
          AND (${t.structuredAskAnswer} IS NULL OR (jsonb_typeof(${t.structuredAskAnswer}->'response'->'answers') = 'object'
            AND ${t.structuredAskAnswer}->>'userId' = ${t.structuredAskRecipientId}
            AND (${t.structuredAskAnswer}->'additionalNote' = 'null'::jsonb OR length(${t.structuredAskAnswer}->>'additionalNote') BETWEEN 1 AND 2000)))))
        AND (${t.askResponseToId} IS NULL OR (${t.role} = 'user' AND ${t.structuredAsk} IS NULL AND ${t.askResponseToId} <> ${t.id}))) IS TRUE`,
    ),
    seqIdx: index("space_discussion_messages_seq_idx").on(
      t.discussionId,
      t.seq.desc(),
    ),
    roleCheck: check(
      "space_discussion_messages_role_check",
      sql`${t.role} IN ('user','assistant','system')`,
    ),
    shapeCheck: check(
      "space_discussion_messages_shape_check",
      sql`(${t.seq} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND ((length(${t.body}) BETWEEN 1 AND 60000) OR (${t.hasAttachments} = true AND length(${t.body}) = 0)) AND jsonb_typeof(${t.visibilityRefs}) = 'array') IS TRUE`,
    ),
  }),
);

export const spaceDiscussionViewerStates = pgTable(
  "space_discussion_viewer_states",
  {
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    readThroughSeq: bigint("read_through_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    revision: integer("revision").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.discussionId, t.userId] }),
    userIdx: index("space_discussion_viewer_user_idx").on(
      t.userId,
      t.archivedAt,
      t.updatedAt.desc(),
    ),
    shapeCheck: check(
      "space_discussion_viewer_states_shape_check",
      sql`(${t.readThroughSeq} >= 0 AND ${t.revision} >= 1) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionBindPreviews = pgTable(
  "space_discussion_bind_previews",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    oldScopeGeneration: integer("old_scope_generation").notNull(),
    targetScopeKind: text("target_scope_kind", {
      enum: SPACE_DISCUSSION_TARGET_SCOPE_KINDS,
    }).notNull(),
    targetScopeId: text("target_scope_id").notNull(),
    targetAudienceGeneration: integer("target_audience_generation").notNull(),
    watermarkSeq: bigint("watermark_seq", { mode: "bigint" }).notNull(),
    eligibleMessageIdsDigest: text("eligible_message_ids_digest").notNull(),
    tokenDigest: text("token_digest").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    tokenUq: unique("space_discussion_bind_previews_token_uq").on(
      t.tokenDigest,
    ),
    discIdx: index("space_discussion_bind_previews_disc_idx").on(
      t.discussionId,
      t.createdAt.desc(),
    ),
    expiresIdx: index("space_discussion_bind_previews_expires_idx").on(
      t.expiresAt,
    ),
    shapeCheck: check(
      "space_discussion_bind_previews_shape_check",
      sql`(${t.oldScopeGeneration} >= 1 AND ${t.targetScopeKind} IN ('project','space') AND length(trim(${t.targetScopeId})) BETWEEN 1 AND 128 AND ${t.targetAudienceGeneration} >= 1 AND ${t.watermarkSeq} >= 0 AND ${t.eligibleMessageIdsDigest} ~ '^[a-f0-9]{64}$' AND ${t.tokenDigest} ~ '^[a-f0-9]{64}$') IS TRUE`,
    ),
  }),
);

export const spaceDiscussionBindReceipts = pgTable(
  "space_discussion_bind_receipts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    previewId: text("preview_id").references(
      () => spaceDiscussionBindPreviews.id,
      { onDelete: "set null" },
    ),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    oldScopeKind: text("old_scope_kind", { enum: ["unbound"] }).notNull(),
    oldScopeGeneration: integer("old_scope_generation").notNull(),
    newScopeKind: text("new_scope_kind", {
      enum: SPACE_DISCUSSION_TARGET_SCOPE_KINDS,
    }).notNull(),
    newScopeId: text("new_scope_id").notNull(),
    newScopeGeneration: integer("new_scope_generation").notNull(),
    watermarkSeq: bigint("watermark_seq", { mode: "bigint" }).notNull(),
    restrictedCount: integer("restricted_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    discGenUq: unique("space_discussion_bind_receipts_disc_gen_uq").on(
      t.discussionId,
      t.newScopeGeneration,
    ),
    discIdx: index("space_discussion_bind_receipts_disc_idx").on(
      t.discussionId,
      t.createdAt.desc(),
    ),
    shapeCheck: check(
      "space_discussion_bind_receipts_shape_check",
      sql`(${t.oldScopeKind} = 'unbound' AND ${t.oldScopeGeneration} >= 1 AND ${t.newScopeKind} IN ('project','space') AND length(trim(${t.newScopeId})) BETWEEN 1 AND 128 AND ${t.newScopeGeneration} > ${t.oldScopeGeneration} AND ${t.watermarkSeq} >= 0 AND ${t.restrictedCount} >= 0) IS TRUE`,
    ),
  }),
);

// Phase 2 (0422, ADR-229): isolated scoped Space Librarian turns, observed source disclosure sets,
// and pointer-only SSE event log.
export const spaceDiscussionTurns = pgTable(
  "space_discussion_turns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    triggerMessageId: text("trigger_message_id").notNull(),
    attemptSeq: integer("attempt_seq").notNull().default(1),
    retriedFromTurnId: text("retried_from_turn_id").references(
      (): AnyPgColumn => spaceDiscussionTurns.id,
      { onDelete: "set null" },
    ),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    status: text("status", { enum: SPACE_DISCUSSION_TURN_STATUSES })
      .notNull()
      .default("queued"),
    scopeGeneration: integer("scope_generation").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    selectedProjectIds: jsonb("selected_project_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    responseMessageId: text("response_message_id"),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    stopOutcome: jsonb("stop_outcome_json").$type<{
      status: "failed" | "cancelled" | "timed_out" | "stale_scope";
      errorCode: string;
      errorReason: string;
    }>(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    triggerMessageFk: foreignKey({
      name: "space_discussion_turns_trigger_msg_fk",
      columns: [t.discussionId, t.triggerMessageId],
      foreignColumns: [
        spaceDiscussionMessages.discussionId,
        spaceDiscussionMessages.id,
      ],
    }).onDelete("cascade"),
    attemptUq: unique("space_discussion_turns_attempt_uq").on(
      t.discussionId,
      t.triggerMessageId,
      t.attemptSeq,
    ),
    oneActiveUq: uniqueIndex("space_discussion_turns_one_active_uq")
      .on(t.discussionId)
      .where(sql`${t.status} IN ('queued','running')`),
    discIdx: index("space_discussion_turns_disc_idx").on(
      t.discussionId,
      t.createdAt.desc(),
    ),
    userDayIdx: index("space_discussion_turns_user_day_idx").on(
      t.requestedByUserId,
      t.createdAt.desc(),
    ),
    statusCheck: check(
      "space_discussion_turns_status_check",
      sql`${t.status} IN ('queued','running','completed','failed','cancelled','timed_out','stale_scope')`,
    ),
    shapeCheck: check(
      "space_discussion_turns_shape_check",
      sql`(${t.attemptSeq} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND jsonb_typeof(${t.selectedProjectIds}) = 'array') IS TRUE`,
    ),
    stopOutcomeCheck: check(
      "space_discussion_turns_stop_outcome_check",
      sql`(${t.stopOutcome} IS NULL OR (${t.status} = 'running' AND jsonb_typeof(${t.stopOutcome}) = 'object' AND ${t.stopOutcome}->>'status' IN ('failed','cancelled','timed_out','stale_scope') AND jsonb_typeof(${t.stopOutcome}->'errorCode') = 'string' AND jsonb_typeof(${t.stopOutcome}->'errorReason') = 'string')) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionTurnSources = pgTable(
  "space_discussion_turn_sources",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    turnId: text("turn_id")
      .notNull()
      .references(() => spaceDiscussionTurns.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    sourceKind: text("source_kind", {
      enum: SPACE_DISCUSSION_SOURCE_KINDS,
    }).notNull(),
    sourceId: text("source_id").notNull(),
    sourceRevision: text("source_revision"),
    sourceDigest: text("source_digest"),
    knowledgeRestrictions: jsonb("knowledge_restrictions").$type<
      readonly KnowledgeAccessRestriction[]
    >(),
    restrictionClass: text("restriction_class").notNull(),
    disclosed: boolean("disclosed").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    turnIdx: index("space_discussion_turn_sources_turn_idx").on(t.turnId),
    sourceKindCheck: check(
      "space_discussion_turn_sources_kind_check",
      sql`${t.sourceKind} IN ('board','repo_file','brain','company_knowledge','artifact','discussion','reference')`,
    ),
    shapeCheck: check(
      "space_discussion_turn_sources_shape_check",
      sql`(length(trim(${t.sourceId})) BETWEEN 1 AND 256 AND length(trim(${t.restrictionClass})) BETWEEN 1 AND 128) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionEvents = pgTable(
  "space_discussion_events",
  {
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    eventType: text("event_type", {
      enum: SPACE_DISCUSSION_EVENT_TYPES,
    }).notNull(),
    changeKind: text("change_kind", {
      enum: SPACE_DISCUSSION_CHANGE_KINDS,
    }),
    entityId: text("entity_id"),
    scopeGeneration: integer("scope_generation").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.discussionId, t.seq] }),
    occurredIdx: index("space_discussion_events_occurred_idx").on(t.occurredAt),
    eventTypeCheck: check(
      "space_discussion_events_type_check",
      sql`${t.eventType} IN ('discussion.changed','discussion.reset')`,
    ),
    changeKindCheck: check(
      "space_discussion_events_change_kind_check",
      sql`${t.changeKind} IS NULL OR ${t.changeKind} IN ('message_created','turn_started','turn_settled','proposal_updated','initiative_confirmed','scope_updated','access_revoked')`,
    ),
    shapeCheck: check(
      "space_discussion_events_shape_check",
      sql`(${t.seq} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND (${t.entityId} IS NULL OR length(${t.entityId}) BETWEEN 1 AND 128)) IS TRUE`,
    ),
  }),
);

// Shared Space drafts, immutable agreements and the native work they materialize.
export const spaceProposals = pgTable(
  "space_proposals",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["draft", "confirmed", "superseded"] })
      .notNull()
      .default("draft"),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    currentRevision: integer("current_revision").notNull().default(1),
    proposedOwnerUserId: text("proposed_owner_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    linkedInitiativeId: text("linked_initiative_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    discussionIdx: index("space_proposals_discussion_idx").on(
      t.discussionId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    oneDraft: uniqueIndex("space_proposals_discussion_draft_uq")
      .on(t.discussionId)
      .where(sql`${t.status} = 'draft'`),
    shape: check(
      "space_proposals_shape_check",
      sql`${t.status} IN ('draft','confirmed','superseded') AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND ${t.currentRevision} >= 1`,
    ),
  }),
);

export const spaceProposalRevisions = pgTable(
  "space_proposal_revisions",
  {
    id: text("id").primaryKey(),
    proposalId: text("proposal_id")
      .notNull()
      .references(() => spaceProposals.id, { onDelete: "cascade" }),
    sourceMessageId: text("source_message_id")
      .notNull()
      .references(() => spaceDiscussionMessages.id, { onDelete: "no action" }),
    turnId: text("turn_id").references(() => spaceDiscussionTurns.id, {
      onDelete: "set null",
    }),
    revision: integer("revision").notNull(),
    scopeGeneration: integer("scope_generation").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    title: text("title").notNull(),
    outcomeSummary: text("outcome_summary").notNull(),
    criteria: jsonb("criteria_json")
      .$type<SpaceProposalPayload["criteria"]>()
      .notNull(),
    items: jsonb("items_json").$type<SpaceProposalPayload["items"]>().notNull(),
    edges: jsonb("edges_json").$type<SpaceProposalPayload["edges"]>().notNull(),
    visibilityRefs: jsonb("visibility_refs")
      .$type<SpaceDiscussionVisibilityRef[]>()
      .notNull(),
    diff: jsonb("diff_json").$type<SpaceProposalDiff>(),
    payloadDigest: text("payload_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revisionUq: unique("space_proposal_revisions_revision_uq").on(
      t.proposalId,
      t.revision,
    ),
    turnUq: unique("space_proposal_revisions_turn_uq").on(t.turnId),
    shape: check(
      "space_proposal_revisions_shape_check",
      sql`${t.revision} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND length(trim(${t.title})) BETWEEN 1 AND 200 AND length(${t.outcomeSummary}) <= 8000 AND ${t.payloadDigest} ~ '^[a-f0-9]{64}$' AND jsonb_array_length(${t.criteria}) BETWEEN 1 AND 32 AND jsonb_array_length(${t.items}) BETWEEN 1 AND 100 AND jsonb_array_length(${t.edges}) <= 100`,
    ),
  }),
);

export const spaceInitiatives = pgTable(
  "space_initiatives",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    keySeq: integer("key_seq").notNull(),
    title: text("title").notNull(),
    outcomeSummary: text("outcome_summary").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    status: text("status", {
      enum: [
        "active",
        "held",
        "ready_for_review",
        "returned",
        "accepted",
        "retired",
      ],
    })
      .notNull()
      .default("active"),
    currentAgreementRevision: integer("current_agreement_revision")
      .notNull()
      .default(1),
    currentReviewGeneration: integer("current_review_generation")
      .notNull()
      .default(1),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    originDiscussionId: text("origin_discussion_id").references(
      () => spaceDiscussions.id,
      { onDelete: "set null" },
    ),
    originMessageId: text("origin_message_id").references(
      () => spaceDiscussionMessages.id,
      { onDelete: "set null" },
    ),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    keyUq: unique("space_initiatives_space_key_uq").on(t.spaceId, t.keySeq),
    shape: check(
      "space_initiatives_shape_check",
      sql`${t.keySeq} >= 1 AND ${t.currentAgreementRevision} >= 1 AND ${t.currentReviewGeneration} >= 1 AND ${t.revision} >= 1 AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND ${t.status} IN ('active','held','ready_for_review','returned','accepted','retired')`,
    ),
  }),
);

export const spaceAgreementRevisions = pgTable(
  "space_agreement_revisions",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => spaceInitiatives.id, { onDelete: "cascade" }),
    agreementRevision: integer("agreement_revision").notNull(),
    proposalId: text("proposal_id")
      .notNull()
      .references(() => spaceProposals.id, { onDelete: "no action" }),
    proposalRevision: integer("proposal_revision").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    participatingProjectIds: jsonb("participating_project_ids")
      .$type<string[]>()
      .notNull(),
    criteria: jsonb("criteria_json")
      .$type<SpaceProposalPayload["criteria"]>()
      .notNull(),
    amendmentDiff: jsonb("amendment_diff_json").$type<SpaceProposalDiff>(),
    confirmedByUserId: text("confirmed_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    agreementUq: unique("space_agreement_revisions_revision_uq").on(
      t.initiativeId,
      t.agreementRevision,
    ),
    proposalRevisionFk: foreignKey({
      columns: [t.proposalId, t.proposalRevision],
      foreignColumns: [
        spaceProposalRevisions.proposalId,
        spaceProposalRevisions.revision,
      ],
      name: "space_agreement_proposal_revision_fk",
    }),
    shape: check(
      "space_agreement_revisions_shape_check",
      sql`${t.agreementRevision} >= 1 AND ${t.coverageKind} IN ('deliverable_only','release_coupled')`,
    ),
  }),
);

export const spaceInitiativeConfirmations = pgTable(
  "space_initiative_confirmations",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    proposalId: text("proposal_id").notNull(),
    proposalRevision: integer("proposal_revision").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    confirmedByUserId: text("confirmed_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    receipt: jsonb("receipt_json")
      .$type<SpaceProposalConfirmReceipt>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    proposalUq: unique("space_initiative_confirmations_proposal_uq").on(
      t.proposalId,
      t.proposalRevision,
    ),
    agreementFk: foreignKey({
      columns: [t.initiativeId, t.agreementRevision],
      foreignColumns: [
        spaceAgreementRevisions.initiativeId,
        spaceAgreementRevisions.agreementRevision,
      ],
      name: "space_confirmation_agreement_revision_fk",
    }).onDelete("cascade"),
    proposalFk: foreignKey({
      columns: [t.proposalId, t.proposalRevision],
      foreignColumns: [
        spaceProposalRevisions.proposalId,
        spaceProposalRevisions.revision,
      ],
      name: "space_confirmation_proposal_revision_fk",
    }),
    shape: check(
      "space_initiative_confirmations_digest_check",
      sql`${t.requestDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const spaceInitiativeTasks = pgTable(
  "space_initiative_tasks",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    proposalItemId: text("proposal_item_id").notNull(),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    state: text("state", { enum: ["active", "retained", "superseded"] })
      .notNull()
      .default("active"),
    supersededByRevision: integer("superseded_by_revision"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    itemUq: unique("space_initiative_tasks_item_uq").on(
      t.initiativeId,
      t.proposalItemId,
      t.agreementRevision,
    ),
    taskIdx: index("space_initiative_tasks_task_idx").on(t.taskId),
    agreementFk: foreignKey({
      columns: [t.initiativeId, t.agreementRevision],
      foreignColumns: [
        spaceAgreementRevisions.initiativeId,
        spaceAgreementRevisions.agreementRevision,
      ],
      name: "space_initiative_task_agreement_revision_fk",
    }).onDelete("cascade"),
    shape: check(
      "space_initiative_tasks_shape_check",
      sql`${t.state} IN ('active','retained','superseded') AND (${t.supersededByRevision} IS NULL OR ${t.supersededByRevision} > ${t.agreementRevision})`,
    ),
  }),
);

export const spaceReviewBases = pgTable(
  "space_review_bases",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    reviewGeneration: integer("review_generation").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    releaseSetId: text("release_set_id"),
    releaseSetDigest: text("release_set_digest"),
    status: text("status", { enum: ["open", "accepted", "returned", "stale"] })
      .notNull()
      .default("open"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    generationUq: unique("space_review_bases_generation_uq").on(
      t.initiativeId,
      t.agreementRevision,
      t.reviewGeneration,
    ),
    agreementFk: foreignKey({
      name: "space_review_bases_agreement_fk",
      columns: [t.initiativeId, t.agreementRevision],
      foreignColumns: [
        spaceAgreementRevisions.initiativeId,
        spaceAgreementRevisions.agreementRevision,
      ],
    }).onDelete("cascade"),
    shape: check(
      "space_review_bases_shape_check",
      sql`${t.reviewGeneration} >= 1 AND ${t.status} IN ('open','accepted','returned','stale') AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND ((${t.releaseSetId} IS NULL AND ${t.releaseSetDigest} IS NULL) OR (${t.coverageKind} = 'release_coupled' AND ${t.releaseSetId} IS NOT NULL AND ${t.releaseSetDigest} ~ '^[a-f0-9]{64}$'))`,
    ),
  }),
);

export const spaceCriterionEvidence = pgTable(
  "space_criterion_evidence",
  {
    id: text("id").primaryKey(),
    reviewBasisId: text("review_basis_id")
      .notNull()
      .references(() => spaceReviewBases.id, { onDelete: "cascade" }),
    criterionId: text("criterion_id").notNull(),
    evidenceKind: text("evidence_kind", {
      enum: [
        "artifact_revision",
        "run_result",
        "report_sample",
        "release_observation",
      ],
    }).notNull(),
    producerProjectId: text("producer_project_id").references(
      () => projects.id,
      { onDelete: "set null" },
    ),
    sourceId: text("source_id").notNull(),
    sourceRevision: text("source_revision"),
    contentDigest: text("content_digest").notNull(),
    restrictionMeta: jsonb("restriction_meta")
      .$type<{ runId?: string }>()
      .notNull()
      .default({}),
    validity: text("validity", {
      enum: ["valid", "stale", "revoked", "unavailable"],
    })
      .notNull()
      .default("valid"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pinUq: unique("space_criterion_evidence_pin_uq").on(
      t.reviewBasisId,
      t.criterionId,
      t.sourceId,
    ),
    shape: check(
      "space_criterion_evidence_shape_check",
      sql`length(${t.criterionId}) BETWEEN 1 AND 64 AND length(${t.sourceId}) BETWEEN 1 AND 256 AND ${t.contentDigest} ~ '^[a-f0-9]{64}$' AND ${t.evidenceKind} IN ('artifact_revision','run_result','report_sample','release_observation') AND ${t.validity} IN ('valid','stale','revoked','unavailable')`,
    ),
  }),
);

export const spaceReviewDecisions = pgTable(
  "space_review_decisions",
  {
    id: text("id").primaryKey(),
    reviewBasisId: text("review_basis_id")
      .notNull()
      .references(() => spaceReviewBases.id, { onDelete: "cascade" }),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => spaceInitiatives.id, { onDelete: "cascade" }),
    decision: text("decision", { enum: ["accept", "return"] }).notNull(),
    reviewerUserId: text("reviewer_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    comment: text("comment"),
    affectedIds: jsonb("affected_ids_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    discussionMessageId: text("discussion_message_id").references(
      () => spaceDiscussionMessages.id,
      { onDelete: "set null" },
    ),
    requestDigest: text("request_digest").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    basisUq: unique("space_review_decisions_basis_uq").on(t.reviewBasisId),
    initiativeIdx: index("space_review_decisions_initiative_idx").on(
      t.initiativeId,
      t.decidedAt.desc(),
    ),
    shape: check(
      "space_review_decisions_shape_check",
      sql`(${t.decision} = 'accept' OR (${t.decision} = 'return' AND ${t.comment} IS NOT NULL AND length(trim(${t.comment})) > 0)) AND (${t.comment} IS NULL OR length(${t.comment}) <= 4000) AND ${t.requestDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);
