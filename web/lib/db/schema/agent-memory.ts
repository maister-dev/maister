import type {
  AgentMemoryAuthor,
  AgentMemoryRestriction,
  AgentMemoryTreeDescriptor,
  AgentMemoryProposedChange,
} from "@/lib/agent-memory-vault/types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  bigint,
  integer,
  timestamp,
  check,
  uniqueIndex,
  unique,
  jsonb,
  foreignKey,
  index,
  primaryKey,
  boolean,
} from "drizzle-orm/pg-core";

import { tsvector } from "./shared";
import { companies } from "./execution-hosts";
import { runs } from "./runs-core";

export const agentMemoryVaults = pgTable(
  "agent_memory_vaults",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    agentId: text("agent_id").notNull(),
    projectId: text("project_id"),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    generation: bigint("generation", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    noteCount: integer("note_count").notNull().default(0),
    contentChars: integer("content_chars").notNull().default(0),
    contentBytes: integer("content_bytes").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    owner: check(
      "agent_memory_vault_owner_check",
      sql`num_nonnulls(${t.projectId}, ${t.companyId}) = 1 AND ${t.agentId} ~ '^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$'`,
    ),
    totals: check(
      "agent_memory_vault_totals_check",
      sql`${t.generation} >= 0 AND ${t.noteCount} >= 0 AND ${t.contentChars} >= 0 AND ${t.contentBytes} >= 0`,
    ),
    project: uniqueIndex("agent_memory_vault_project_uq")
      .on(t.projectId, t.agentId)
      .where(sql`${t.projectId} IS NOT NULL`),
    company: uniqueIndex("agent_memory_vault_company_uq")
      .on(t.companyId, t.agentId)
      .where(sql`${t.companyId} IS NOT NULL`),
  }),
);

export const agentMemoryNotes = pgTable(
  "agent_memory_notes",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id")
      .notNull()
      .references(() => agentMemoryVaults.id, {
        onDelete: "restrict",
      }),
    path: text("path").notNull(),
    headRevisionId: text("head_revision_id").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => ({
    inVault: unique("agent_memory_note_vault_id_uq").on(t.vaultId, t.id),
    activePath: uniqueIndex("agent_memory_note_live_path_uq")
      .on(t.vaultId, sql`${t.path} COLLATE "C"`)
      .where(sql`${t.deletedAt} IS NULL`),
    path: check(
      "agent_memory_note_path_check",
      sql`left(${t.path}, 10) = '/memories/' AND right(${t.path}, 3) = '.md' AND octet_length(${t.path}) <= 512`,
    ),
  }),
);

export const agentMemoryOperations = pgTable(
  "agent_memory_operations",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id")
      .notNull()
      .references(() => agentMemoryVaults.id, {
        onDelete: "restrict",
      }),
    principalKey: text("principal_key").notNull(),
    requestKey: text("request_key").notNull(),
    commandKind: text("command_kind").notNull(),
    commandDigest: text("command_digest").notNull(),
    outcome: text("outcome", { enum: ["applied", "pending"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    inVault: unique("agent_memory_operation_vault_id_uq").on(t.vaultId, t.id),
    request: unique("agent_memory_operation_request_uq").on(
      t.vaultId,
      t.principalKey,
      t.requestKey,
    ),
    receipt: check(
      "agent_memory_operation_receipt_check",
      sql`${t.outcome} IN ('applied', 'pending')
        AND ${t.commandDigest} ~ '^[0-9a-f]{64}$'
        AND ${t.requestKey} ~ '^[A-Za-z0-9_.:-]{8,128}$'`,
    ),
  }),
);

export const agentMemoryRevisions = pgTable(
  "agent_memory_revisions",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    parentRevisionId: text("parent_revision_id"),
    operationId: text("operation_id"),
    path: text("path").notNull(),
    kind: text("kind", {
      enum: ["created", "edited", "renamed", "deleted", "reverted", "redacted"],
    }).notNull(),
    contentSha256: text("content_sha256"),
    sizeChars: integer("size_chars").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    author: jsonb("author").$type<AgentMemoryAuthor>().notNull(),
    sourceRestrictions: jsonb("source_restrictions")
      .$type<AgentMemoryRestriction[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    exact: unique("agent_memory_revision_owner_uq").on(
      t.vaultId,
      t.noteId,
      t.id,
    ),
    note: foreignKey({
      name: "agent_memory_revision_note_fk",
      columns: [t.vaultId, t.noteId],
      foreignColumns: [agentMemoryNotes.vaultId, agentMemoryNotes.id],
    }).onDelete("restrict"),
    parent: foreignKey({
      name: "agent_memory_revision_parent_fk",
      columns: [t.vaultId, t.noteId, t.parentRevisionId],
      foreignColumns: [t.vaultId, t.noteId, t.id],
    }).onDelete("restrict"),
    operation: foreignKey({
      name: "agent_memory_revision_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    first: uniqueIndex("agent_memory_revision_first_uq")
      .on(t.noteId)
      .where(sql`${t.parentRevisionId} IS NULL`),
    successor: uniqueIndex("agent_memory_revision_child_uq")
      .on(t.parentRevisionId)
      .where(sql`${t.parentRevisionId} IS NOT NULL`),
    history: index("agent_memory_revision_history_idx").on(
      t.vaultId,
      t.noteId,
      t.createdAt,
      t.id,
    ),
    revision: check(
      "agent_memory_revision_content_check",
      sql`(${t.kind} = 'created') = (${t.parentRevisionId} IS NULL)
        AND (${t.parentRevisionId} IS NULL OR ${t.id} <> ${t.parentRevisionId})
        AND ${t.kind} IN ('created', 'edited', 'renamed', 'deleted', 'reverted', 'redacted')
        AND CASE WHEN ${t.kind} IN ('deleted', 'redacted')
          THEN ${t.contentSha256} IS NULL AND ${t.sizeChars} = 0 AND ${t.sizeBytes} = 0
          ELSE (${t.contentSha256} ~ '^[0-9a-f]{64}$') IS TRUE
            AND ${t.sizeChars} BETWEEN 0 AND 262144 AND ${t.sizeBytes} BETWEEN 0 AND 1048576
          END`,
    ),
    provenance: check(
      "agent_memory_revision_provenance_check",
      sql`jsonb_typeof(${t.author}) = 'object'
        AND (${t.author}->>'kind' IN ('human', 'librarian', 'agent_session', 'operator_import')) IS TRUE
        AND jsonb_typeof(${t.sourceRestrictions}) = 'array'
        AND octet_length(${t.sourceRestrictions}::text) <= 65536
        AND cardinality(${t.sourceProjectIds}) <= 256`,
    ),
  }),
);

export const agentMemoryRevisionPayloads = pgTable(
  "agent_memory_revision_payloads",
  {
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    content: text("content").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.noteId, t.revisionId] }),
    revision: foreignKey({
      name: "agent_memory_payload_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    bytes: check(
      "agent_memory_payload_bytes_check",
      sql`octet_length(${t.content}) <= 1048576`,
    ),
  }),
);

export const agentMemoryRedactions = pgTable(
  "agent_memory_redactions",
  {
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    id: text("id")
      .notNull()
      .default(sql`gen_random_uuid()::text`),
    administratorId: text("administrator_id").notNull(),
    requestKey: text("request_key"),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.noteId, t.revisionId] }),
    id: unique("agent_memory_redaction_id_uq").on(t.id),
    request: unique("agent_memory_redaction_request_uq").on(
      t.administratorId,
      t.requestKey,
    ),
    revision: foreignKey({
      name: "agent_memory_redaction_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    reason: check(
      "agent_memory_redaction_reason_check",
      sql`char_length(btrim(${t.reason})) BETWEEN 1 AND 1024 AND (${t.requestKey} IS NULL OR ${t.requestKey} ~ '^[A-Za-z0-9_.:-]{8,128}$')`,
    ),
  }),
);

export const agentMemoryOperationRevisions = pgTable(
  "agent_memory_operation_revisions",
  {
    vaultId: text("vault_id").notNull(),
    operationId: text("operation_id").notNull(),
    role: text("role", { enum: ["base", "result"] }).notNull(),
    ordinal: integer("ordinal").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.operationId, t.role, t.ordinal] }),
    operation: foreignKey({
      name: "agent_memory_operation_ref_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    revision: foreignKey({
      name: "agent_memory_operation_ref_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    ref: check(
      "agent_memory_operation_ref_check",
      sql`${t.role} IN ('base', 'result') AND ${t.ordinal} BETWEEN 0 AND 1023`,
    ),
  }),
);

/** Successful scoped tool results, distinct from the launch-time injection manifest. */
export const agentMemoryConsultations = pgTable(
  "agent_memory_consultations",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    operationKey: text("operation_key").notNull(),
    itemOrdinal: integer("item_ordinal").notNull(),
    itemCount: integer("item_count").notNull(),
    assignmentId: text("assignment_id").notNull(),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    incarnationId: text("incarnation_id").notNull(),
    turnId: text("turn_id").notNull(),
    promptCommandId: text("prompt_command_id").notNull(),
    operationKind: text("operation_kind", {
      enum: ["view", "search"],
    }).notNull(),
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    contentSha256: text("content_sha256").notNull(),
    returnedScope: text("returned_scope", {
      enum: ["note", "excerpt", "snippet"],
    }).notNull(),
    returnedSha256: text("returned_sha256").notNull(),
    returnedBytes: integer("returned_bytes").notNull(),
    resultSha256: text("result_sha256").notNull(),
    proofSha256: text("proof_sha256").notNull(),
    receiptId: text("receipt_id").notNull(),
    deliveredAt: timestamp("delivered_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    identity: primaryKey({ columns: [t.runId, t.operationKey, t.itemOrdinal] }),
    proof: unique("agent_memory_consultation_proof_uq").on(
      t.runId,
      t.proofSha256,
      t.itemOrdinal,
    ),
    revision: foreignKey({
      name: "agent_memory_consultation_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    bounds: check(
      "agent_memory_consultation_shape",
      sql`
      ${t.operationKey} ~ '^[a-f0-9]{64}$' AND ${t.resultSha256} ~ '^[a-f0-9]{64}$'
      AND ${t.proofSha256} ~ '^[a-f0-9]{64}$' AND ${t.contentSha256} ~ '^[a-f0-9]{64}$'
      AND ${t.returnedSha256} ~ '^[a-f0-9]{64}$' AND ${t.returnedBytes} >= 0
      AND ${t.assignmentEpoch} > 0 AND ${t.itemOrdinal} >= 0 AND ${t.itemOrdinal} < ${t.itemCount}
      AND ${t.itemCount} BETWEEN 1 AND 100
      AND ((${t.operationKind}='search' AND ${t.returnedScope}='snippet')
        OR (${t.operationKind}='view' AND ${t.itemCount}=1 AND ${t.returnedScope} IN ('note','excerpt')))
    `,
    ),
  }),
);

export const agentMemoryInjections = pgTable(
  "agent_memory_injections",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id")
      .notNull()
      .references(() => agentMemoryVaults.id, {
        onDelete: "restrict",
      }),
    runId: text("run_id").notNull(),
    nodeAttemptId: text("node_attempt_id"),
    sessionKey: text("session_key").notNull(),
    protocolVersion: text("protocol_version").notNull(),
    protocolSha256: text("protocol_sha256").notNull(),
    tree: jsonb("tree").$type<AgentMemoryTreeDescriptor>().notNull(),
    indexNoteId: text("index_note_id"),
    indexRevisionId: text("index_revision_id"),
    descriptorDigest: text("descriptor_digest").notNull(),
    renderedChars: integer("rendered_chars").notNull(),
    applicationState: text("application_state", {
      enum: ["staged", "applied", "retired"],
    })
      .notNull()
      .default("staged"),
    applicationReceiptId: text("application_receipt_id"),
    requiresReviewAtLaunch: boolean("requires_review_at_launch")
      .notNull()
      .default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    session: unique("agent_memory_injection_session_uq").on(
      t.runId,
      t.sessionKey,
    ),
    indexRevision: foreignKey({
      name: "agent_memory_injection_index_fk",
      columns: [t.vaultId, t.indexNoteId, t.indexRevisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    descriptor: check(
      "agent_memory_injection_descriptor_check",
      sql`(${t.indexNoteId} IS NULL) = (${t.indexRevisionId} IS NULL)
        AND ${t.protocolSha256} ~ '^[0-9a-f]{64}$'
        AND ${t.descriptorDigest} ~ '^[0-9a-f]{64}$'
        AND ${t.renderedChars} BETWEEN 1 AND 262144
        AND jsonb_typeof(${t.tree}) = 'object'`,
    ),
    application: check(
      "agent_memory_injection_application_check",
      sql`${t.applicationState} IN ('staged', 'applied', 'retired')
        AND (${t.applicationState} = 'applied') = (${t.applicationReceiptId} IS NOT NULL)`,
    ),
  }),
);

export const agentMemoryCutover = pgTable(
  "agent_memory_cutover",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    activatedAt: timestamp("activated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    active: check(
      "agent_memory_cutover_active_check",
      sql`${t.singleton} AND ${t.generation} > 0`,
    ),
  }),
);

export const agentMemoryImportReceipts = pgTable(
  "agent_memory_import_receipts",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    sourceKind: text("source_kind", {
      enum: ["note", "run_snapshot"],
    }).notNull(),
    sourceIdentity: text("source_identity").notNull(),
    sourceProjectId: text("source_project_id"),
    sourceAgentId: text("source_agent_id"),
    sourceDigest: text("source_digest"),
    sourceBytes: integer("source_bytes"),
    state: text("state", {
      enum: [
        "inventoried",
        "imported",
        "verified",
        "cleaned",
        "missing",
        "mismatched",
      ],
    }).notNull(),
    vaultId: text("vault_id"),
    noteId: text("note_id"),
    revisionId: text("revision_id"),
    runId: text("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    source: unique("agent_memory_import_source_uq").on(
      t.generation,
      t.sourceKind,
      t.sourceIdentity,
    ),
    revision: foreignKey({
      name: "agent_memory_import_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    noteOwner: check(
      "agent_memory_import_note_owner_check",
      sql`num_nonnulls(${t.sourceProjectId}, ${t.sourceAgentId}) = 0
        OR (${t.sourceKind} = 'note' AND coalesce(length(${t.sourceProjectId}), 0) > 0
          AND coalesce(length(${t.sourceAgentId}), 0) > 0)`,
    ),
    witness: check(
      "agent_memory_import_witness_check",
      sql`${t.generation} > 0
        AND ${t.sourceKind} IN ('note', 'run_snapshot')
        AND ${t.state} IN ('inventoried', 'imported', 'verified', 'cleaned', 'missing', 'mismatched')
        AND num_nonnulls(${t.vaultId}, ${t.noteId}, ${t.revisionId}) IN (0, 3)
        AND (${t.sourceKind} = 'run_snapshot') = (${t.runId} IS NOT NULL)
        AND (${t.sourceDigest} IS NULL OR ${t.sourceDigest} ~ '^[0-9a-f]{64}$')
        AND (${t.sourceBytes} IS NULL OR ${t.sourceBytes} >= 0)`,
    ),
  }),
);

export const agentMemoryImportPayloads = pgTable(
  "agent_memory_import_payloads",
  {
    receiptId: text("receipt_id")
      .primaryKey()
      .references(() => agentMemoryImportReceipts.id, {
        onDelete: "restrict",
      }),
    content: text("content").notNull(),
  },
);

export const agentMemoryNoteIndex = pgTable(
  "agent_memory_note_index",
  {
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    path: text("path").notNull(),
    basenameKey: text("basename_key").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull(),
    aliases: jsonb("aliases").$type<string[]>().notNull(),
    aliasKeys: jsonb("alias_keys").$type<string[]>().notNull(),
    headings: jsonb("headings").$type<string[]>().notNull(),
    state: text("state", { enum: ["ready", "repair"] }).notNull(),
    document: tsvector("document").notNull(),
    // 4000-char prefix indexed by 0441 GIN FTS/trigram expression indexes (which live in SQL because @dbml/core rejects expression indexes).
    bodySnippet: text("body_snippet"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.noteId] }),
    ownedVersion: unique("agent_memory_index_head_version_uq").on(
      t.vaultId,
      t.noteId,
      t.revisionId,
    ),
    path: unique("agent_memory_index_live_path_uq").on(t.vaultId, t.path),
    lookup: index("agent_memory_index_basename_idx").on(
      t.vaultId,
      t.basenameKey,
    ),
    tags: index("agent_memory_index_tags_gin").using("gin", t.tags),
    aliases: index("agent_memory_index_alias_keys_gin").using(
      "gin",
      t.aliasKeys,
    ),
    lexical: index("agent_memory_index_document_gin").using("gin", t.document),
    exactRevision: foreignKey({
      name: "agent_memory_index_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    metadata: check(
      "agent_memory_index_metadata_check",
      sql`
      ${t.state} IN ('ready','repair')
      AND jsonb_typeof(${t.tags})='array' AND jsonb_array_length(${t.tags}) <= 64
      AND jsonb_typeof(${t.aliases})='array' AND jsonb_array_length(${t.aliases}) <= 64
      AND jsonb_typeof(${t.aliasKeys})='array' AND jsonb_array_length(${t.aliasKeys}) = jsonb_array_length(${t.aliases})
      AND jsonb_typeof(${t.headings})='array' AND jsonb_array_length(${t.headings}) <= 512`,
    ),
  }),
);

export const agentMemoryNoteLinks = pgTable(
  "agent_memory_note_links",
  {
    vaultId: text("vault_id").notNull(),
    sourceNoteId: text("source_note_id").notNull(),
    sourceRevisionId: text("source_revision_id").notNull(),
    raw: text("raw").notNull(),
    kind: text("kind", {
      enum: ["note", "task", "run", "brain", "knowledge", "repo", "unresolved"],
    }).notNull(),
    target: text("target").notNull(),
    fragment: text("fragment"),
    lookupPath: text("lookup_path"),
    lookupKey: text("lookup_key"),
    targetNoteId: text("target_note_id"),
    state: text("state", {
      enum: ["resolved", "unresolved", "pointer"],
    }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.sourceNoteId, t.raw] }),
    backlinks: index("agent_memory_link_target_idx").on(
      t.vaultId,
      t.targetNoteId,
    ),
    liveSource: foreignKey({
      name: "agent_memory_link_projection_fk",
      columns: [t.vaultId, t.sourceNoteId, t.sourceRevisionId],
      foreignColumns: [
        agentMemoryNoteIndex.vaultId,
        agentMemoryNoteIndex.noteId,
        agentMemoryNoteIndex.revisionId,
      ],
    }).onDelete("cascade"),
    targetNote: foreignKey({
      name: "agent_memory_link_same_vault_target_fk",
      columns: [t.vaultId, t.targetNoteId],
      foreignColumns: [agentMemoryNotes.vaultId, agentMemoryNotes.id],
    }).onDelete("restrict"),
    shape: check(
      "agent_memory_link_shape_check",
      sql`
      octet_length(${t.raw}) BETWEEN 1 AND 512
      AND ${t.kind} IN ('note','task','run','brain','knowledge','repo','unresolved')
      AND ${t.state} IN ('resolved','unresolved','pointer')
      AND ((${t.kind}='note')=(num_nonnulls(${t.lookupPath},${t.lookupKey})=2))
      AND ((${t.state}='resolved')=(${t.targetNoteId} IS NOT NULL))
      AND (${t.targetNoteId} IS NULL OR ${t.kind}='note')`,
    ),
  }),
);

export const agentMemoryProposals = pgTable(
  "agent_memory_proposals",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id").notNull(),
    operationId: text("operation_id").notNull(),
    author: jsonb("author").$type<AgentMemoryAuthor>().notNull(),
    sourceProjectIds: text("source_project_ids").array().notNull(),
    sourceRestrictions: jsonb("source_restrictions")
      .$type<AgentMemoryRestriction[]>()
      .notNull(),
    changes: jsonb("changes").$type<AgentMemoryProposedChange[]>().notNull(),
    state: text("state", {
      enum: ["pending", "accepted", "rejected", "redacted"],
    })
      .notNull()
      .default("pending"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    reviewerId: text("reviewer_id"),
    decisionKey: text("decision_key"),
    decisionReason: text("decision_reason"),
    appliedOperationId: text("applied_operation_id"),
  },
  (t) => ({
    inVault: unique("agent_memory_proposal_vault_id_uq").on(t.vaultId, t.id),
    operation: unique("agent_memory_proposal_operation_uq").on(t.operationId),
    operationOwner: foreignKey({
      name: "agent_memory_proposal_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    appliedOperation: foreignKey({
      name: "agent_memory_proposal_applied_operation_fk",
      columns: [t.vaultId, t.appliedOperationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    queue: index("agent_memory_proposal_queue_idx")
      .on(t.vaultId, t.createdAt, t.id)
      .where(sql`${t.state}='pending'`),
    applied: index("agent_memory_proposal_applied_operation_idx")
      .on(t.vaultId, t.appliedOperationId)
      .where(sql`${t.appliedOperationId} IS NOT NULL`),
    decisionReasonShape: check(
      "agent_memory_proposal_decision_reason_check",
      sql`${t.decisionReason} IS NULL OR (
        ${t.state} IN ('accepted','rejected')
        AND char_length(${t.decisionReason}) BETWEEN 1 AND 2000
        AND ${t.decisionReason} !~ '^[[:space:]]|[[:space:]]$'
      )`,
    ),
    shape: check(
      "agent_memory_proposal_shape_check",
      sql`
      ${t.state} IN ('pending','accepted','rejected','redacted')
      AND (${t.state}='pending')=(${t.version}=1)
      AND ${t.version} BETWEEN 1 AND 2
      AND (${t.state}='pending')=(${t.decidedAt} IS NULL)
      AND (${t.state}='accepted')=(${t.appliedOperationId} IS NOT NULL)
      AND ((${t.state} IN ('accepted','rejected'))=(num_nonnulls(${t.reviewerId}, ${t.decisionKey})=2))
      AND cardinality(${t.sourceProjectIds})<=256
      AND jsonb_typeof(${t.author})='object'
      AND jsonb_typeof(${t.sourceRestrictions})='array' AND octet_length(${t.sourceRestrictions}::text)<=65536
      AND jsonb_typeof(${t.changes})='array' AND jsonb_array_length(${t.changes}) BETWEEN 1 AND 1024
    `,
    ),
  }),
);

export const agentMemoryProposalPayloads = pgTable(
  "agent_memory_proposal_payloads",
  {
    vaultId: text("vault_id").notNull(),
    proposalId: text("proposal_id").notNull(),
    command: jsonb("command").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.proposalId] }),
    proposal: foreignKey({
      name: "agent_memory_proposal_payload_owner_fk",
      columns: [t.vaultId, t.proposalId],
      foreignColumns: [agentMemoryProposals.vaultId, agentMemoryProposals.id],
    }).onDelete("restrict"),
    commandBound: check(
      "agent_memory_proposal_command_check",
      sql`jsonb_typeof(${t.command})='object' AND octet_length(${t.command}::text)<=4200000`,
    ),
  }),
);

export const agentMemoryTaintedRuns = pgTable("agent_memory_tainted_runs", {
  runId: text("run_id").primaryKey(),
});

export const agentMemoryExternalTasks = pgTable("agent_memory_external_tasks", {
  taskId: text("task_id").primaryKey(),
});

export const agentMemoryPromotions = pgTable(
  "agent_memory_promotions",
  {
    operationId: text("operation_id").primaryKey(),
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    proposalId: text("proposal_id").notNull(),
  },
  (t) => ({
    proposal: index("agent_memory_promotion_proposal_idx").on(t.proposalId),
    source: foreignKey({
      name: "agent_memory_promotion_source_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    operation: foreignKey({
      name: "agent_memory_promotion_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
  }),
);
