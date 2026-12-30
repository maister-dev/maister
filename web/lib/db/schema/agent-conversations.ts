import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  unique,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { projects } from "./projects";
import { users } from "./auth";
import { inLiteralList } from "./shared";

export const CONVERSATION_DISPOSITIONS = [
  "queued",
  "running",
  "answered",
  "invalid_answer",
  "cancelled",
  "queue_expired",
  "exec_expired",
  "failed",
  "crashed",
  "reconciliation_required",
] as const;

export type ConversationDisposition =
  (typeof CONVERSATION_DISPOSITIONS)[number];

export const projectAgentConversations = pgTable(
  "project_agent_conversations",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id").notNull(),
    sourceAgentId: text("source_agent_id").notNull(),
    agentLinkId: text("agent_link_id").notNull(),
    creationKey: text("creation_key").notNull(),
    creationDigest: text("creation_digest").notNull(),
    version: bigint("version", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
    archivedAt: timestamp("archived_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    owner: foreignKey({
      name: "agent_conversation_owner_fk",
      columns: [t.ownerUserId],
      foreignColumns: [users.id],
    }).onDelete("restrict"),
    creation: unique("agent_conversation_creation_uq").on(
      t.ownerUserId,
      t.projectId,
      t.agentLinkId,
      t.creationKey,
    ),
    list: index("agent_conversation_list_idx").on(
      t.ownerUserId,
      t.projectId,
      t.sourceAgentId,
      t.agentLinkId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    shape: check(
      "agent_conversation_shape",
      sql`
    length(${t.id}) BETWEEN 1 AND 128 AND ${t.version} >= 1
    AND ${t.creationKey} ~ '^[A-Za-z0-9_.:-]{8,128}$'
    AND ${t.creationDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

// The mutual Run/turn references are DEFERRABLE INITIALLY DEFERRED in SQL.
export const projectAgentConversationTurns = pgTable(
  "project_agent_conversation_turns",
  {
    runId: text("run_id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => projectAgentConversations.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    requestKey: text("request_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    priorTurnRunId: text("prior_turn_run_id"),
    retryOfTurnRunId: text("retry_of_turn_run_id"),
    requestEnvelope: jsonb("request_envelope").notNull(),
    contextManifest: jsonb("context_manifest").notNull(),
    answerPayload: jsonb("answer_payload"),
    disposition: text("disposition", {
      enum: CONVERSATION_DISPOSITIONS,
    }).notNull(),
    stopRequestedAt: timestamp("stop_requested_at", { withTimezone: true }),
    stopReason: text("stop_reason"),
    queueDeadlineAt: timestamp("queue_deadline_at", {
      withTimezone: true,
    }).notNull(),
    execDeadlineAt: timestamp("exec_deadline_at", { withTimezone: true }),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    ordinal: unique("agent_turn_ordinal_uq").on(t.conversationId, t.ordinal),
    request: unique("agent_turn_request_uq").on(t.conversationId, t.requestKey),
    pair: unique("agent_turn_pair_uq").on(t.runId, t.conversationId),
    prior: foreignKey({
      name: "agent_turn_prior_fk",
      columns: [t.conversationId, t.priorTurnRunId],
      foreignColumns: [t.conversationId, t.runId],
    }),
    retry: foreignKey({
      name: "agent_turn_retry_fk",
      columns: [t.conversationId, t.retryOfTurnRunId],
      foreignColumns: [t.conversationId, t.runId],
    }),
    open: uniqueIndex("agent_turn_open_uq")
      .on(t.conversationId)
      .where(sql`${t.releasedAt} IS NULL`),
    queue: index("agent_turn_deadline_idx")
      .on(t.queueDeadlineAt, t.runId)
      .where(sql`${t.releasedAt} IS NULL`),
    kind: check(
      "agent_turn_disposition",
      inLiteralList(t.disposition, CONVERSATION_DISPOSITIONS),
    ),
    shape: check(
      "agent_turn_shape",
      sql`(
    length(${t.runId}) BETWEEN 1 AND 128 AND ${t.ordinal} BETWEEN 1 AND 64
    AND ${t.requestKey} ~ '^[A-Za-z0-9_.:-]{8,128}$'
    AND ${t.requestDigest} ~ '^[a-f0-9]{64}$'
    AND public.valid_agent_conversation_inputs(${t.requestEnvelope},${t.contextManifest})
    AND (${t.answerPayload} IS NULL OR public.valid_agent_conversation_answer(${t.answerPayload}))
    AND (${t.disposition}='answered')=(${t.answerPayload} IS NOT NULL)
    AND (${t.disposition} IN ('queued','running','reconciliation_required'))=(${t.settledAt} IS NULL)
    AND (${t.releasedAt} IS NULL OR ${t.settledAt} IS NOT NULL AND ${t.releasedAt} >= ${t.settledAt})
    AND (${t.stopRequestedAt} IS NULL)=(${t.stopReason} IS NULL)
    AND (${t.disposition}<>'queued' OR ${t.execDeadlineAt} IS NULL)
    AND (${t.disposition} NOT IN ('running','answered','invalid_answer','exec_expired') OR ${t.execDeadlineAt} IS NOT NULL)
  ) IS TRUE`,
    ),
  }),
);

export const CONVERSATION_CHANGE_ACTIONS = [
  "vault_create",
  "vault_edit",
  "vault_retire",
  "prompt_replace",
  "prompt_restore",
  "promote",
] as const;
export const CONVERSATION_CHANGE_DESTINATIONS = [
  "vault",
  "project_instructions",
  "brain",
  "knowledge_add",
] as const;

/** Private idempotency link only. The destination owns the review, published content and decision. */
export const projectAgentConversationChangeReceipts = pgTable(
  "project_agent_conversation_change_receipts",
  {
    id: text("id").primaryKey(),
    turnRunId: text("turn_run_id").notNull(),
    conversationId: text("conversation_id").notNull(),
    requestKey: text("request_key").notNull(),
    actionKind: text("action_kind", {
      enum: CONVERSATION_CHANGE_ACTIONS,
    }).notNull(),
    canonicalDigest: text("canonical_digest").notNull(),
    sourceClosure: jsonb("source_closure").notNull(),
    baseRevisionId: text("base_revision_id"),
    baseHash: text("base_hash"),
    destinationKind: text("destination_kind", {
      enum: CONVERSATION_CHANGE_DESTINATIONS,
    }).notNull(),
    destinationId: text("destination_id").notNull(),
    destinationRevision: text("destination_revision"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    turn: foreignKey({
      name: "agent_change_turn_fk",
      columns: [t.turnRunId, t.conversationId],
      foreignColumns: [
        projectAgentConversationTurns.runId,
        projectAgentConversationTurns.conversationId,
      ],
    }).onDelete("cascade"),
    request: unique("agent_change_request_uq").on(t.turnRunId, t.requestKey),
    destination: index("agent_change_destination_idx").on(
      t.destinationKind,
      t.destinationId,
    ),
    shape: check(
      "agent_change_shape",
      sql`(
      length(${t.id}) BETWEEN 1 AND 128 AND ${t.requestKey} ~ '^[A-Za-z0-9_.:-]{8,128}$'
      AND ${t.canonicalDigest} ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(${t.sourceClosure})='object' AND ${t.sourceClosure}->>'version'='1'
      AND (${t.baseHash} IS NULL OR ${t.baseHash} ~ '^[a-f0-9]{64}$')
      AND (${t.baseRevisionId} IS NULL OR length(${t.baseRevisionId}) BETWEEN 1 AND 256)
      AND length(${t.destinationId}) BETWEEN 1 AND 256
      AND (${t.destinationRevision} IS NULL OR length(${t.destinationRevision}) BETWEEN 1 AND 256)
      AND (CASE
        WHEN ${t.actionKind}='vault_create' THEN ${t.destinationKind}='vault' AND ${t.baseRevisionId} IS NULL AND ${t.baseHash} IS NULL
        WHEN ${t.actionKind} IN ('vault_edit','vault_retire') THEN ${t.destinationKind}='vault' AND ${t.baseRevisionId} IS NOT NULL AND ${t.baseHash} IS NOT NULL
        WHEN ${t.actionKind} IN ('prompt_replace','prompt_restore') THEN ${t.destinationKind}='project_instructions' AND ${t.baseRevisionId} IS NOT NULL
        WHEN ${t.actionKind}='promote' THEN ${t.destinationKind} IN ('brain','knowledge_add') AND ${t.baseRevisionId} IS NOT NULL AND ${t.baseHash} IS NOT NULL
        ELSE false END)
    ) IS TRUE`,
    ),
  }),
);
