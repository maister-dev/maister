import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  type AnyPgColumn,
  jsonb,
  timestamp,
  check,
  uniqueIndex,
  index,
  foreignKey,
  bigint,
  integer,
  unique,
  boolean,
  primaryKey,
} from "drizzle-orm/pg-core";

import { executionTransferBytes } from "./shared";
import { users } from "./auth";
import { companies, executionHostCompanyGrants } from "./execution-hosts";
import { projects, executionHostProjectGrants } from "./projects";
import { agents } from "./agents-catalog";
import { runs } from "./runs-core";
import { agentInstallationRunAuthorities } from "./agents-runtime";
import { nodeAttempts } from "./run-attempts-outcomes";
import { spaceDiscussionTurns } from "./spaces";
import { specialistDeliveryReceipts } from "./specialists";
import { scratchRuns } from "./scratch-product";
import { librarianTurns } from "./librarian";

// M16 (ADR-046): project-scoped API tokens (session-managed, sha256 at rest).
// Snake_case JS keys (matching the accounts table pattern) so that column
// accessors (eq(projectTokens.token_hash, ...)) and raw row keys align.
export const projectTokens = pgTable(
  "project_tokens",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    company_id: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    company_run_id: text("company_run_id").references(() => runs.id, {
      onDelete: "cascade",
    }),
    installation_run_id: text("installation_run_id").references(
      (): AnyPgColumn => agentInstallationRunAuthorities.runId,
      { onDelete: "restrict" },
    ),
    name: text("name").notNull(),
    token_kind: text("token_kind", {
      enum: ["project", "user", "agent", "librarian", "space_librarian"],
    })
      .notNull()
      .default("project"),
    owner_user_id: text("owner_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // M34 (ADR-089): per-launch ephemeral agent tokens carry the agent
    // identity; CHECK pairs it with token_kind='agent'.
    agent_id: text("agent_id").references(() => agents.id, {
      onDelete: "cascade",
    }),
    // ADR-186: a librarian token is minted for exactly one librarian turn and
    // revoked when that turn ends.
    librarian_turn_id: text("librarian_turn_id"),
    // ADR-229: a space_librarian token is minted for one scoped discussion turn
    // and revoked when that turn ends.
    space_discussion_turn_id: text("space_discussion_turn_id"),
    // Native coordinator authority is bound to the exact attempt that received this token.
    knowledge_node_attempt_id: text("knowledge_node_attempt_id").references(
      () => nodeAttempts.id,
      { onDelete: "cascade" },
    ),
    prefix: text("prefix").notNull(),
    token_hash: text("token_hash").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default(["*"]),
    created_by: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    last_used_at: timestamp("last_used_at", {
      withTimezone: true,
      mode: "date",
    }),
    expires_at: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    revoked_at: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    // Machine INSERT-only opaque binding; retained independently of Run pruning.
    bound_run_id: text("bound_run_id"),
    origin_kind: text("origin_kind", {
      enum: [
        "orchestrator_run",
        "agent_run",
        "product_scratch",
        "scratch_question",
        "scratch_knowledge",
        "scratch_personal_memory",
      ],
    }),
    revocation_reason: text("revocation_reason", {
      enum: ["rotation", "revoked"],
    }),
  },
  (t) => ({
    companyScopeCheck: check(
      "project_tokens_company_scope_check",
      sql`((${t.company_id} IS NULL AND ${t.company_run_id} IS NULL AND ${t.installation_run_id} IS NULL) OR (${t.company_id} IS NOT NULL AND ${t.company_run_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.token_kind}='agent' AND ${t.agent_id} IS NOT NULL AND ${t.name}='agent-run:'||${t.company_run_id} AND ${t.expires_at} IS NOT NULL AND ${t.librarian_turn_id} IS NULL AND jsonb_typeof(${t.scopes})='array' AND (
        (${t.installation_run_id} IS NULL AND ${t.scopes}<@'["knowledge:read","knowledge:propose","assignments:read","assignments:update","assignments:accept","targets:read","targets:logs","targets:restart"]'::jsonb)
        OR (${t.installation_run_id}=${t.company_run_id} AND ${t.knowledge_node_attempt_id} IS NULL AND ${t.bound_run_id} IS NULL AND ${t.origin_kind} IS NULL
          AND ${t.scopes}<@'["projects:read","tasks:read","runs:read","activity:read","observatory:read","memory:read","memory:propose","knowledge:read","knowledge:propose","agent_memory:read","agent_memory:propose"]'::jsonb)
      ))) IS TRUE`,
    ),
    companyLiveRunIndex: uniqueIndex("project_tokens_company_live_run_uq")
      .on(t.company_run_id)
      .where(sql`${t.company_id} IS NOT NULL AND ${t.revoked_at} IS NULL`),
    idxPrefix: index("project_tokens_prefix_idx").on(t.prefix),
    idxProject: index("project_tokens_project_idx").on(t.project_id),
    idxOwner: index("project_tokens_owner_idx").on(t.owner_user_id),
    idxAgent: index("project_tokens_agent_idx").on(t.agent_id),
    idxRunOrigin: index("project_tokens_run_origin_idx")
      .on(t.project_id, t.origin_kind, t.bound_run_id)
      .where(sql`${t.bound_run_id} IS NOT NULL`),
    idxKnowledgeNodeAttempt: index(
      "project_tokens_knowledge_node_attempt_idx",
    ).on(t.knowledge_node_attempt_id),
    knowledgeNodeAttemptCheck: check(
      "project_tokens_knowledge_node_attempt_check",
      sql`${t.knowledge_node_attempt_id} IS NULL OR (${t.token_kind}='project' AND ${t.name} ~ '^orchestrator-run:.+$') OR (${t.company_id} IS NOT NULL AND ${t.company_run_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.token_kind}='agent' AND ${t.name}='agent-run:'||${t.company_run_id})`,
    ),
    idxOwnerCreated: index("project_tokens_owner_created_idx").on(
      t.owner_user_id,
      t.created_at,
    ),
    projectKindProjectCheck: check(
      "project_tokens_project_kind_project_check",
      sql`${t.token_kind} != 'project' OR ${t.project_id} IS NOT NULL`,
    ),
    agentProjectCheck: check(
      "project_tokens_agent_project_check",
      sql`${t.token_kind} != 'agent' OR (${t.agent_id} IS NOT NULL AND ((${t.project_id} IS NOT NULL AND ${t.company_id} IS NULL AND ${t.company_run_id} IS NULL) OR (${t.project_id} IS NULL AND ${t.company_id} IS NOT NULL AND ${t.company_run_id} IS NOT NULL)))`,
    ),
    userOwnerCheck: check(
      "project_tokens_user_owner_check",
      sql`${t.token_kind} != 'user' OR ${t.owner_user_id} IS NOT NULL`,
    ),
    agentKindCheck: check(
      "project_tokens_agent_kind_check",
      sql`(${t.token_kind} = 'agent') = (${t.agent_id} IS NOT NULL)`,
    ),
    kindCheck: check(
      "project_tokens_kind_check",
      sql`${t.token_kind} IN ('project', 'user', 'agent', 'librarian', 'space_librarian')`,
    ),
    originBindingCheck: check(
      "project_tokens_origin_binding_check",
      sql`((${t.origin_kind} IS NULL AND ${t.bound_run_id} IS NULL) OR (
        ${t.bound_run_id} IS NOT NULL AND length(${t.bound_run_id}) > 0
        AND ((${t.project_id} IS NOT NULL AND ((${t.origin_kind} = 'orchestrator_run' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL)
          OR (${t.origin_kind} = 'agent_run' AND ${t.token_kind} = 'agent' AND ${t.agent_id} IS NOT NULL)
          OR (${t.origin_kind} = 'product_scratch' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL
            AND ${t.owner_user_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL
            AND ${t.scopes} IN ('["product_artifact:publish"]'::jsonb, '["product_artifact:publish","run_attachment:publish"]'::jsonb))
          OR (${t.origin_kind} = 'scratch_question' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL
            AND ${t.owner_user_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL
            AND ${t.scopes} = '["hitl:scratch:request"]'::jsonb)
          OR (${t.origin_kind} = 'scratch_knowledge' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL
            AND ${t.owner_user_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL
            AND ${t.scopes} = '["scratch:knowledge:read"]'::jsonb)))
          OR (${t.origin_kind} = 'scratch_personal_memory' AND ${t.project_id} IS NULL
            AND ${t.token_kind} = 'user' AND ${t.agent_id} IS NULL AND ${t.owner_user_id} IS NOT NULL
            AND ${t.expires_at} IS NOT NULL AND ${t.scopes} = '["scratch:personal-memory:read"]'::jsonb)))) IS TRUE`,
    ),
    revocationReasonCheck: check(
      "project_tokens_revocation_reason_check",
      sql`${t.revocation_reason} IS NULL OR (${t.revocation_reason} IN ('rotation','revoked') AND ${t.revoked_at} IS NOT NULL)`,
    ),
    rotationOriginCheck: check(
      "project_tokens_rotation_origin_check",
      sql`(${t.revocation_reason} IS DISTINCT FROM 'rotation' OR (${t.origin_kind} = 'orchestrator_run' AND ${t.bound_run_id} IS NOT NULL AND jsonb_typeof(${t.scopes})='array' AND (${t.scopes} ? 'runs:delegate' OR ${t.scopes} ? '*'))) IS TRUE`,
    ),
    // ADR-186 (migration 0184): the token dies with its turn.
    librarianTurnFk: foreignKey({
      name: "project_tokens_librarian_turn_fk",
      columns: [t.librarian_turn_id],
      foreignColumns: [librarianTurns.id],
    }).onDelete("cascade"),
    // ADR-186: owner-bound, project-less, agent-less, turn-bound, expiring.
    librarianCheck: check(
      "project_tokens_librarian_check",
      sql`${t.token_kind} <> 'librarian' OR (${t.owner_user_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.agent_id} IS NULL AND ${t.librarian_turn_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL)`,
    ),
    idxLibrarianTurn: index("project_tokens_librarian_turn_idx").on(
      t.librarian_turn_id,
    ),
    // ADR-229 (migration 0422): scoped Space Librarian turn token.
    spaceDiscussionTurnFk: foreignKey({
      name: "project_tokens_space_discussion_turn_fk",
      columns: [t.space_discussion_turn_id],
      foreignColumns: [spaceDiscussionTurns.id],
    }).onDelete("cascade"),
    spaceLibrarianCheck: check(
      "project_tokens_space_librarian_check",
      sql`(${t.token_kind} <> 'space_librarian' AND ${t.space_discussion_turn_id} IS NULL) OR (${t.token_kind} = 'space_librarian' AND ${t.owner_user_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.agent_id} IS NULL AND ${t.librarian_turn_id} IS NULL AND ${t.space_discussion_turn_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL)`,
    ),
    idxSpaceDiscussionTurn: index(
      "project_tokens_space_discussion_turn_idx",
    ).on(t.space_discussion_turn_id),
  }),
);

// M16 (ADR-046): per-call audit trail for token-authenticated requests.
// Columns use snake_case JS keys (matching the accounts table pattern) so that
// eq(schema.tokenAuditLog.token_id, ...) works in tests and returned row keys
// (which are always SQL column names) align with the JS property names.
export const executionHostRunTokenGrants = pgTable(
  "execution_host_run_token_grants",
  {
    tokenId: text("token_id")
      .primaryKey()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    projectId: text("project_id").notNull(),
    grantRevision: bigint("grant_revision", { mode: "bigint" }).notNull(),
  },
  (t) => ({
    grant: foreignKey({
      name: "execution_host_run_token_grants_grant_fk",
      columns: [t.hostId, t.projectId, t.grantRevision],
      foreignColumns: [
        executionHostProjectGrants.hostId,
        executionHostProjectGrants.projectId,
        executionHostProjectGrants.revision,
      ],
    }),
  }),
);

// ADR-249: retain identity independently of the token and the effect's lifecycle.
export const externalOperations = pgTable(
  "external_operations",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    integrationScopeKey: text("integration_scope_key").notNull(),
    operationKind: text("operation_kind").notNull(),
    operationVersion: integer("operation_version").notNull(),
    destinationKey: text("destination_key").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    actorUserId: text("actor_user_id"),
    projectId: text("project_id"),
    sourceProjectId: text("source_project_id"),
    status: text("status", {
      enum: [
        "admitted",
        "pending",
        "succeeded",
        "refused",
        "unknown",
        "expired",
      ],
    })
      .notNull()
      .default("admitted"),
    nativeReceiptKind: text("native_receipt_kind"),
    nativeReceiptId: text("native_receipt_id"),
    httpStatus: integer("http_status"),
    projection: jsonb("projection").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => ({
    identity: unique("external_operations_identity").on(
      t.integrationScopeKey,
      t.operationKind,
      t.operationVersion,
      t.destinationKey,
      t.idempotencyKey,
    ),
    nativeEffect: index("external_operations_native")
      .on(t.nativeReceiptId, t.operationKind)
      .where(sql`${t.nativeReceiptId} IS NOT NULL`),
    expiry: index("external_operations_expiry")
      .on(t.expiresAt, t.id)
      .where(sql`${t.expiresAt} IS NOT NULL`),
    shape: check(
      "external_operations_shape",
      sql`
      ${t.integrationScopeKey} LIKE 'token:_%' AND ${t.operationVersion}>0
      AND length(${t.operationKind}) BETWEEN 1 AND 256 AND length(${t.destinationKey}) BETWEEN 1 AND 512
      AND ${t.idempotencyKey} ~ '^v1:[0-9a-f]{64}$' AND ${t.requestDigest} ~ '^[0-9a-f]{64}$'
      AND (${t.nativeReceiptKind} IS NULL)=(${t.nativeReceiptId} IS NULL)
      AND (${t.httpStatus} IS NULL OR ${t.httpStatus} BETWEEN 200 AND 599)
      AND (${t.projection} IS NULL OR (jsonb_typeof(${t.projection})='object' AND octet_length(${t.projection}::text)<=4096))
      AND ${t.status} IN ('admitted','pending','succeeded','refused','unknown','expired')
      AND (${t.expiresAt} IS NOT NULL)=(${t.status} IN ('succeeded','refused'))
      AND (${t.status}<>'expired' OR (${t.nativeReceiptId} IS NULL AND ${t.projection} IS NULL AND ${t.httpStatus} IS NULL))
      AND (${t.status}<>'succeeded' OR ${t.nativeReceiptId} IS NOT NULL)`,
    ),
  }),
);

// ADR-245 / ADR-247: transient personal Scratch file upload drafts staged over HTTP
// before turn admission. Raw bytes are cleared atomically upon consumption into SID
// scratch_turn_input_bytes or on expiry/failure.
export const externalScratchInputDrafts = pgTable(
  "external_scratch_input_drafts",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    tokenId: text("token_id")
      .notNull()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => scratchRuns.runId, {
      onDelete: "cascade",
    }),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    fileName: text("file_name").notNull(),
    safeName: text("safe_name").notNull(),
    mediaType: text("media_type").notNull(),
    declaredSize: integer("declared_size").notNull(),
    declaredSha256: text("declared_sha256").notNull(),
    maxBytesAllowed: integer("max_bytes_allowed").notNull(),
    status: text("status", {
      enum: ["reserved", "staged", "sealed", "expired", "failed"],
    })
      .notNull()
      .default("reserved"),
    inputId: text("input_id").unique(),
    bytes: executionTransferBytes("bytes"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    consumedOperationId: text("consumed_operation_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex("external_scratch_input_drafts_idem_uq").on(
      t.tokenId,
      t.projectId,
      t.idempotencyKey,
    ),
    ownerIdx: index("external_scratch_input_drafts_owner_idx").on(
      t.ownerUserId,
      t.projectId,
      t.expiresAt,
    ),
    activeQuotaIdx: index("external_scratch_input_drafts_active_quota_idx")
      .on(t.ownerUserId, t.expiresAt)
      .where(
        sql`${t.consumedAt} IS NULL AND ${t.status} IN ('reserved','staged','sealed')`,
      ),
    expiryIdx: index("external_scratch_input_drafts_expiry_idx")
      .on(t.expiresAt)
      .where(
        sql`${t.consumedAt} IS NULL AND (${t.bytes} IS NOT NULL OR ${t.status} IN ('reserved','staged','sealed'))`,
      ),
    pruneIdx: index("external_scratch_input_drafts_prune_idx")
      .on(t.updatedAt)
      .where(
        sql`${t.bytes} IS NULL AND (${t.status} IN ('expired','failed') OR ${t.consumedAt} IS NOT NULL)`,
      ),
    runIdx: index("external_scratch_input_drafts_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} IS NOT NULL`),
    projectIdx: index("external_scratch_input_drafts_project_idx").on(
      t.projectId,
    ),
    shapeCheck: check(
      "external_scratch_input_drafts_shape_check",
      sql`${t.idempotencyKey} ~ '^v1:[0-9a-f]{64}$' AND ${t.requestDigest} ~ '^[0-9a-f]{64}$' AND ${t.declaredSize} BETWEEN 0 AND 26214400 AND ${t.maxBytesAllowed} BETWEEN 0 AND 26214400 AND ${t.declaredSha256} ~ '^[0-9a-f]{64}$' AND ${t.status} IN ('reserved','staged','sealed','expired','failed') AND (${t.status}<>'sealed' OR ${t.inputId} IS NOT NULL) AND (${t.bytes} IS NULL OR octet_length(${t.bytes}) <= 26214400)`,
    ),
  }),
);

export const executionHostCompanyRunTokenGrants = pgTable(
  "execution_host_company_run_token_grants",
  {
    tokenId: text("token_id")
      .primaryKey()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    companyId: text("company_id").notNull(),
    grantRevision: bigint("grant_revision", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    runIdx: index("execution_host_company_run_token_grants_run_idx").on(
      t.runId,
    ),
    grantIdx: index("execution_host_company_run_token_grants_grant_idx").on(
      t.hostId,
      t.companyId,
      t.grantRevision,
    ),
    grant: foreignKey({
      name: "execution_host_company_run_token_grants_grant_fk",
      columns: [t.hostId, t.companyId, t.grantRevision],
      foreignColumns: [
        executionHostCompanyGrants.hostId,
        executionHostCompanyGrants.companyId,
        executionHostCompanyGrants.revision,
      ],
    }),
  }),
);

export const tokenAuditLog = pgTable(
  "token_audit_log",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    token_id: text("token_id")
      .notNull()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    actor_label: text("actor_label").notNull(),
    scope_used: text("scope_used").notNull(),
    endpoint: text("endpoint").notNull(),
    method: text("method").notNull(),
    result: text("result", { enum: ["ok", "error"] }).notNull(),
    status_code: integer("status_code").notNull(),
    // ADR-186: delegated-authority attribution. A librarian-token request names
    // the human it acted for, the turn that issued it and, for an effect, the
    // librarian operation it settled.
    on_behalf_of_user_id: text("on_behalf_of_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    librarian_turn_id: text("librarian_turn_id"),
    space_discussion_turn_id: text("space_discussion_turn_id").references(
      (): AnyPgColumn => spaceDiscussionTurns.id,
      { onDelete: "set null" },
    ),
    operation_id: text("operation_id"),
    human_answer_target_kind: text("human_answer_target_kind", {
      enum: ["hitl", "task_clarification"],
    }),
    human_answer_target_id: text("human_answer_target_id"),
    human_answer_owner_user_id: text("human_answer_owner_user_id"),
    created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    humanAnswerShape: check(
      "token_audit_human_answer_check",
      sql`((
        ${t.human_answer_target_kind} IS NULL AND ${t.human_answer_target_id} IS NULL AND ${t.human_answer_owner_user_id} IS NULL
      ) OR (
        ${t.human_answer_target_kind} IN ('hitl','task_clarification')
        AND length(${t.human_answer_target_id}) BETWEEN 1 AND 192
        AND length(${t.human_answer_owner_user_id}) BETWEEN 1 AND 192
      )) IS TRUE`,
    ),
    idxToken: index("token_audit_token_idx").on(t.token_id),
    idxLibrarianTurn: index("token_audit_librarian_turn_idx").on(
      t.librarian_turn_id,
    ),
    idxSpaceDiscussionTurn: index("token_audit_space_discussion_turn_idx").on(
      t.space_discussion_turn_id,
    ),
    idxProjectCreated: index("token_audit_project_created_idx").on(
      t.project_id,
      t.created_at,
    ),
  }),
);

// ADR-168: append-only lifecycle trail for MANAGED tokens — issuance, each
// post-issuance field edit, and revocation. One row per CHANGED field, written
// in the same transaction as the project_tokens INSERT/UPDATE that caused it.
// Non-managed tokens (token_kind='agent', and the run-bound `orchestrator-run:`
// / `agent-run:` names minted by lib/agents/tokens.ts) are NEVER in this table;
// recordTokenLifecycleEvent refuses them so no call site can forget the rule.
// before/after carry ONLY the one changed field — never token_hash, prefix, or
// the plaintext secret.
export const tokenLifecycleEvents = pgTable(
  "token_lifecycle_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    token_id: text("token_id")
      .notNull()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    event: text("event", {
      enum: [
        "issued",
        "scopes_changed",
        "renamed",
        "expiry_changed",
        "revoked",
      ],
    }).notNull(),
    actor_user_id: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Survives actor_user_id being nulled by a user deletion, so a departed
    // admin's edits stay attributable.
    actor_label: text("actor_label").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTokenCreated: index("token_lifecycle_token_created_idx").on(
      t.token_id,
      t.created_at,
    ),
    idxProjectCreated: index("token_lifecycle_project_created_idx").on(
      t.project_id,
      t.created_at,
    ),
  }),
);

export type ProjectToken = typeof projectTokens.$inferSelect;

export type ProjectTokenInsert = typeof projectTokens.$inferInsert;

export type TokenAuditLogRow = typeof tokenAuditLog.$inferSelect;

export type TokenAuditLogInsert = typeof tokenAuditLog.$inferInsert;

export type TokenLifecycleEventRow = typeof tokenLifecycleEvents.$inferSelect;

export type TokenLifecycleEventInsert =
  typeof tokenLifecycleEvents.$inferInsert;

// Outbound webhooks (ADR-077). Transactional-outbox capture + singleton-drainer
// fanout/delivery. Secrets are NEVER stored: signing_secret_ref and header values
// are `env:NAME` references resolved server-side, never plaintext.
// The event-type union lives in `lib/webhooks/taxonomy.ts`, which is the single
// source of truth every emitter and the drainer import. A second copy here went
// 10 entries stale before anyone noticed, so it is deliberately not restored.
export type WebhookErrorKind = "timeout" | "network" | "http" | "config";

export const webhookSubscriptions = pgTable(
  "webhook_subscriptions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    /**
     * ADR-173: the SECOND, independent scope axis. `NULL`
     * means "not owned by a person" — a project or platform subscription. A
     * non-null owner makes the row user-scoped, and a user-scoped subscription
     * never matches a project event (see `subscriptionMatches`).
     */
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    method: text("method", { enum: ["POST", "PUT"] })
      .notNull()
      .default("POST"),
    headers: jsonb("headers")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    eventTypes: jsonb("event_types").$type<string[]>().notNull(),
    signingSecretRef: text("signing_secret_ref").notNull(),
    secondarySigningSecretRef: text("secondary_signing_secret_ref"),
    purpose: text("purpose", { enum: ["attention", "reference"] }),
    destinationRevision: integer("destination_revision").notNull().default(1),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revisionCheck: check(
      "webhook_subscriptions_revision_check",
      sql`${t.destinationRevision} >= 1`,
    ),
    purposeCheck: check(
      "webhook_subscriptions_purpose_check",
      sql`${t.purpose} IS NULL OR
      (${t.ownerUserId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.purpose} IN ('attention','reference'))`,
    ),
    idxProject: index("webhook_subscriptions_project_idx").on(t.projectId),
    idxOwner: index("webhook_subscriptions_owner_idx").on(t.ownerUserId),
  }),
);

export type WebhookSubscription = typeof webhookSubscriptions.$inferSelect;

export type WebhookSubscriptionInsert =
  typeof webhookSubscriptions.$inferInsert;

// Transactional outbox: rows captured at emit; fanout_at IS NULL is the entire
// fanout cursor. `payload` is the frozen envelope, built at fanout.
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: text("id").primaryKey(),
    /**
     * NULLABLE since the ADR-173 widening: a user-scoped `attention.*`
     * event has no project and no run. Every reader of these two columns is
     * enumerated in ADR-173 D2 and covered by `IT-NTF-02` — a reader that
     * structurally cannot see a NULL row is the defect shape.
     */
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    fanoutAt: timestamp("fanout_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxPendingFanout: index("webhook_events_pending_fanout_idx")
      .on(t.createdAt)
      .where(sql`${t.fanoutAt} IS NULL`),
    idxNeedsInputAttention: index("webhook_events_needs_input_attention_idx")
      .on(t.projectId, t.occurredAt)
      .where(sql`${t.type} = 'run.needs_input'`),
    // IDX-09 (migration 0410): bounded prune pass over fanned-out events.
    idxFanoutPrune: index("webhook_events_fanout_prune_idx")
      .on(t.fanoutAt)
      .where(sql`${t.fanoutAt} IS NOT NULL`),
  }),
);

export type WebhookEvent = typeof webhookEvents.$inferSelect;

export type WebhookEventInsert = typeof webhookEvents.$inferInsert;

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => webhookEvents.id, { onDelete: "cascade" }),
    /**
     * NULLABLE since the ADR-173 widening: a `web_push` delivery targets a
     * browser endpoint, not an HTTP subscription. Exactly one of
     * `subscription_id` / `push_subscription_id` is set, enforced by
     * `webhook_deliveries_one_target`.
     */
    subscriptionId: text("subscription_id").references(
      () => webhookSubscriptions.id,
      { onDelete: "cascade" },
    ),
    /**
     * The push endpoint this delivery targets. `ON DELETE CASCADE` is the other
     * half of `NTF-05`: a `410 Gone` deletes the endpoint, and its attempt rows
     * go with it rather than dangling.
     */
    pushSubscriptionId: text("push_subscription_id").references(
      () => pushSubscriptions.id,
      { onDelete: "cascade" },
    ),
    targetDestinationRevision: integer("target_destination_revision"),
    targetIntentRevision: integer("target_intent_revision"),
    connectionId: text("connection_id"),
    specialistDeliveryId: text("specialist_delivery_id").references(
      () => specialistDeliveryReceipts.id,
      { onDelete: "restrict" },
    ),
    status: text("status", { enum: ["pending", "delivered", "dead"] })
      .notNull()
      .default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    idempotencyKey: text("idempotency_key").notNull(),
    lastHttpStatus: integer("last_http_status"),
    lastErrorKind: text("last_error_kind", {
      enum: ["timeout", "network", "http", "config"],
    }),
    lastErrorMessage: text("last_error_message"),
    deliveredAt: timestamp("delivered_at", {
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
    // Exactly one target. A row with both would be delivered twice; a row with
    // neither has nowhere to go and would be claimed forever by the drain pass.
    oneTarget: check(
      "webhook_deliveries_one_target",
      sql`num_nonnulls(${t.subscriptionId},${t.pushSubscriptionId},${t.specialistDeliveryId})=1`,
    ),
    snapshotCheck: check(
      "webhook_deliveries_snapshot_check",
      sql`num_nonnulls(${t.targetDestinationRevision},${t.targetIntentRevision},${t.connectionId}) = 0 OR
      (${t.subscriptionId} IS NOT NULL AND ${t.connectionId} IS NOT NULL AND ${t.targetDestinationRevision} IS NOT NULL AND ${t.targetIntentRevision} IS NOT NULL AND ${t.targetDestinationRevision}>=1 AND ${t.targetIntentRevision}>=1)`,
    ),
    uniqSpecialistTarget: unique("webhook_deliveries_specialist_target_uq").on(
      t.specialistDeliveryId,
    ),
    uniqSubscriptionEvent: uniqueIndex("webhook_deliveries_sub_event_uq").on(
      t.subscriptionId,
      t.eventId,
    ),
    uniqPushEvent: uniqueIndex("webhook_deliveries_push_event_uq").on(
      t.pushSubscriptionId,
      t.eventId,
    ),
    idxDue: index("webhook_deliveries_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
    idxSubscriptionLog: index("webhook_deliveries_subscription_log_idx").on(
      t.subscriptionId,
      t.createdAt.desc(),
    ),
    // IDX-07 & IDX-08 (migration 0410): prune NOT EXISTS / cascade probe and
    // settled-delivery scans (attention stream, activity feed).
    idxEvent: index("webhook_deliveries_event_idx").on(t.eventId),
    idxSettledUpdated: index("webhook_deliveries_settled_updated_idx")
      .on(t.updatedAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.status} IN ('delivered', 'dead')`),
  }),
);

export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;

export type WebhookDeliveryInsert = typeof webhookDeliveries.$inferInsert;

export const webhookDeliveryAttempts = pgTable(
  "webhook_delivery_attempts",
  {
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id")
      .notNull()
      .references(() => webhookDeliveries.id, { onDelete: "cascade" }),
    attemptNo: integer("attempt_no").notNull(),
    requestedAt: timestamp("requested_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    httpStatus: integer("http_status"),
    errorKind: text("error_kind", {
      enum: ["timeout", "network", "http", "config"],
    }),
    errorDetail: text("error_detail"),
    responseSnippet: text("response_snippet"),
  },
  (t) => ({
    uniqDeliveryAttempt: uniqueIndex(
      "webhook_delivery_attempts_delivery_attempt_uq",
    ).on(t.deliveryId, t.attemptNo),
    idxDelivery: index("webhook_delivery_attempts_delivery_idx").on(
      t.deliveryId,
    ),
  }),
);

export type WebhookDeliveryAttempt =
  typeof webhookDeliveryAttempts.$inferSelect;

export type WebhookDeliveryAttemptInsert =
  typeof webhookDeliveryAttempts.$inferInsert;

/**
 * ADR-173: the four user-scoped notification facts. Deltas and the digest only —
 * never a per-event stream, which is the anti-pattern that trains a reader to
 * mute the channel within a week (`NTF-08`).
 */
export const ATTENTION_NOTIFICATION_TYPES = [
  "attention.decision_opened",
  "attention.decision_closed",
  "attention.decisions_changed",
  "attention.digest",
] as const;

export type AttentionNotificationType =
  (typeof ATTENTION_NOTIFICATION_TYPES)[number];

export const NOTIFICATION_TRANSPORTS = ["web_push", "webhook"] as const;

export type NotificationTransport = (typeof NOTIFICATION_TRANSPORTS)[number];

/**
 * A browser push endpoint (ADR-173). `endpoint`, `p256dh` and `auth`
 * are stored OPAQUE: never parsed for routing, never used to derive a host,
 * never logged. A reader may hold several (one per browser), so delivery fans
 * out per owner.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    expirationTime: bigint("expiration_time", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // Re-registering the same browser is idempotent.
    uniqOwnerEndpoint: uniqueIndex("push_subscriptions_owner_endpoint_key").on(
      t.ownerUserId,
      t.endpoint,
    ),
    idxOwner: index("push_subscriptions_owner_idx").on(t.ownerUserId),
  }),
);

export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;

export type PushSubscriptionInsert = typeof pushSubscriptions.$inferInsert;

/**
 * Per-user delivery INTENT (ADR-173): which `attention.*` types, over
 * which transport. One intent per owner per transport, so two rows cannot
 * disagree.
 *
 * There is deliberately no FK to a transport row. A `web_push` intent means
 * "notify me on EVERY browser I have registered"; pointing it at one
 * `push_subscriptions` row would silently stop notifying the others the moment
 * a second browser appeared. The owner column is the join.
 */
export const notificationSubscriptions = pgTable(
  "notification_subscriptions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    transport: text("transport", { enum: NOTIFICATION_TRANSPORTS }).notNull(),
    connectionId: text("connection_id"),
    webhookSubscriptionId: text("webhook_subscription_id").references(
      () => webhookSubscriptions.id,
      { onDelete: "restrict" },
    ),
    intentRevision: integer("intent_revision").notNull().default(1),
    purpose: text("purpose", { enum: ["attention", "reference"] })
      .notNull()
      .default("attention"),
    filters: jsonb("filters").$type<{
      events: string[];
      projectIds: string[];
    }>(),
    issuerTokenId: text("issuer_token_id"),
    heldReason: text("held_reason"),
    eventTypes: jsonb("event_types")
      .$type<AttentionNotificationType[]>()
      .notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    connection: uniqueIndex("notification_connection_uq")
      .on(t.connectionId)
      .where(sql`${t.connectionId} IS NOT NULL`),
    target: uniqueIndex("notification_personal_target_uq")
      .on(t.webhookSubscriptionId)
      .where(sql`${t.webhookSubscriptionId} IS NOT NULL`),
    referenceEnabled: index("notification_subscriptions_reference_enabled_idx")
      .on(t.id)
      .where(sql`${t.purpose} = 'reference' AND ${t.enabled}`),
    intentCheck: check(
      "notification_intent_check",
      sql`${t.intentRevision} >= 1 AND ${t.purpose} IN ('attention','reference')`,
    ),
    pushOwner: uniqueIndex("notification_subscriptions_push_owner_uq")
      .on(t.ownerUserId, t.transport)
      .where(sql`${t.transport} = 'web_push'`),
    bindingCheck: check(
      "notification_subscription_binding_check",
      sql`
      (${t.transport}='web_push' AND ${t.connectionId} IS NULL AND ${t.webhookSubscriptionId} IS NULL AND ${t.purpose}='attention')
      OR (${t.transport}='webhook' AND ((${t.heldReason} IS NOT NULL AND NOT ${t.enabled})
        OR (${t.connectionId} IS NOT NULL AND ${t.webhookSubscriptionId} IS NOT NULL AND ${t.heldReason} IS NULL)))`,
    ),
    idxOwner: index("notification_subscriptions_owner_idx").on(t.ownerUserId),
  }),
);

// ADR-250. These histories deliberately survive both outbox pruning and destination deletion.
export const notificationDeliveryReceipts = pgTable(
  "notification_delivery_receipts",
  {
    deliveryId: text("delivery_id").primaryKey(),
    ownerUserId: text("owner_user_id").notNull(),
    subscriptionId: text("subscription_id").notNull(),
    targetId: text("target_id").notNull(),
    connectionId: text("connection_id").notNull(),
    eventId: text("event_id").notNull(),
    purpose: text("purpose", { enum: ["attention", "reference"] }).notNull(),
    destinationRevision: integer("destination_revision").notNull(),
    intentRevision: integer("intent_revision").notNull(),
    eventType: text("event_type").notNull(),
    sourceReference: jsonb("source_reference")
      .$type<Record<string, string>>()
      .notNull(),
    state: text("state", {
      enum: ["queued", "sent", "failed", "cancelled", "unknown"],
    })
      .notNull()
      .default("queued"),
    reason: text("reason"),
    attemptCount: integer("attempt_count").notNull().default(0),
    replayOf: text("replay_of"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    history: index("notification_receipt_history_idx").on(
      t.ownerUserId,
      t.subscriptionId,
      t.createdAt.desc(),
      t.deliveryId.desc(),
    ),
    queuedEvent: index("notification_receipt_queued_event_idx")
      .on(t.eventId)
      .where(sql`${t.state} = 'queued'`),
    retention: index("notification_receipt_retention_idx")
      .on(t.updatedAt)
      .where(sql`${t.state} IN ('sent','failed','cancelled')`),
    event: uniqueIndex("notification_receipt_event_uq").on(
      t.connectionId,
      t.eventId,
      t.destinationRevision,
    ),
    stateCheck: check(
      "notification_delivery_state_check",
      sql`${t.purpose} IN ('attention','reference') AND ${t.state} IN ('queued','sent','failed','cancelled','unknown') AND ${t.attemptCount}>=0 AND ${t.intentRevision}>=1 AND ${t.destinationRevision}>=1`,
    ),
  }),
);

export const notificationDeliveryAttempts = pgTable(
  "notification_delivery_attempts",
  {
    deliveryId: text("delivery_id")
      .notNull()
      .references(() => notificationDeliveryReceipts.deliveryId, {
        onDelete: "cascade",
      }),
    attempt: integer("attempt").notNull(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    resultCode: text("result_code"),
    replayAllowed: boolean("replay_allowed").notNull().default(false),
  },
  (t) => ({ pk: primaryKey({ columns: [t.deliveryId, t.attempt] }) }),
);

export const notificationDestinationReviews = pgTable(
  "notification_destination_reviews",
  {
    consentDigest: text("consent_digest").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    issuerTokenId: text("issuer_token_id").notNull(),
    inputDigest: text("input_digest").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    subscriptionId: text("subscription_id"),
  },
  (t) => ({ expiry: index("notification_review_expiry_idx").on(t.expiresAt) }),
);

export const initiativeHoldTransitions = pgTable(
  "initiative_hold_transitions",
  {
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    reviewBasisId: text("review_basis_id").notNull(),
    proofVersion: text("proof_version").notNull(),
    reason: text("reason").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    eventId: text("event_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [
        t.initiativeId,
        t.agreementRevision,
        t.reviewBasisId,
        t.proofVersion,
      ],
    }),
    event: uniqueIndex("initiative_hold_event_uq").on(t.eventId),
  }),
);

export type NotificationSubscriptionRow =
  typeof notificationSubscriptions.$inferSelect;

export type NotificationSubscriptionInsert =
  typeof notificationSubscriptions.$inferInsert;

export const attentionPublicationStates = pgTable(
  "attention_publication_states",
  {
    ownerUserId: text("owner_user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    projectionVersion: integer("projection_version").notNull().default(1),
    decisions: integer("decisions").notNull(),
    ordinaryDecisions: integer("ordinary_decisions").notNull(),
    notificationEventId: text("notification_event_id"),
    initializedAt: timestamp("initialized_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    counters: check(
      "attention_publication_state_check",
      sql`${t.projectionVersion} = 1 AND ${t.decisions} >= 0 AND ${t.ordinaryDecisions} >= 0 AND ${t.ordinaryDecisions} <= ${t.decisions}`,
    ),
  }),
);
