import type { IsolationPolicyRestriction } from "../../../../runtime/isolation-access-policy";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  boolean,
  timestamp,
  index,
  type AnyPgColumn,
  check,
  integer,
  bigint,
} from "drizzle-orm/pg-core";

import { ADAPTER_IDS, type AdapterId } from "@/lib/acp-runners/adapter-support";

export type PlatformRunnerProvider =
  | { kind: "anthropic" }
  | { kind: "anthropic_compatible"; baseUrl?: string; authToken?: string }
  | { kind: "openai" }
  | {
      kind: "openai_compatible";
      baseUrl?: string;
      apiKey?: string;
      wireApi?: "responses";
    }
  | { kind: "google_gemini"; apiKey?: string }
  | {
      kind: "google_vertex";
      projectId?: string;
      location?: string;
      apiKey?: string;
    }
  | { kind: "google_gateway"; baseUrl?: string; apiKey?: string }
  | { kind: "agent_native" };

export type RunnerSnapshot = {
  id: string;
  adapter: string;
  capabilityAgent: string;
  model: string;
  env?: Record<string, string>;
  provider?: PlatformRunnerProvider;
  providerKind: string;
  permissionPolicy: string;
};

export const platformAcpRunners = pgTable(
  "platform_acp_runners",
  {
    isolationRevision: bigint("isolation_revision", { mode: "bigint" }).notNull().default(sql`0`),
    isolationPolicy: jsonb("isolation_policy").$type<IsolationPolicyRestriction>(),
    id: text("id").primaryKey(),
    adapter: text("adapter", { enum: ADAPTER_IDS }).notNull(),
    capabilityAgent: text("capability_agent", {
      enum: ADAPTER_IDS,
    }).notNull(),
    model: text("model").notNull(),
    provider: jsonb("provider").$type<PlatformRunnerProvider>().notNull(),
    env: jsonb("env").$type<Record<string, string>>().notNull().default({}),
    permissionPolicy: text("permission_policy", {
      enum: ["default", "dangerously_skip_permissions"],
    })
      .notNull()
      .default("default"),
    readinessStatus: text("readiness_status", {
      enum: ["Unknown", "Ready", "NotReady"],
    })
      .notNull()
      .default("Unknown"),
    readinessReasons: jsonb("readiness_reasons")
      .$type<string[]>()
      .notNull()
      .default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    isolationPolicyCheck: check("runners_isolation_policy_ck", sql`${t.isolationRevision} BETWEEN 0 AND 9007199254740991 AND (${t.isolationPolicy} IS NULL OR (${t.isolationRevision} > 0 AND public.valid_isolation_policy(${t.isolationPolicy}, false)))`),
    idxAdapterEnabled: index("platform_acp_runners_adapter_enabled_idx").on(
      t.adapter,
      t.enabled,
    ),
  }),
);

export const memoryAuthoringRevisions = pgTable(
  "memory_authoring_revisions",
  {
    id: text("id").primaryKey(),
    source: text("source", { enum: ["builtin", "override"] }).notNull(),
    digest: text("digest").notNull(),
    content: text("content").notNull(),
    applicationVersion: text("application_version").notNull(),
    builtinBaseId: text("builtin_base_id").references(
      (): AnyPgColumn => memoryAuthoringRevisions.id,
    ),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "memory_authoring_revision_source_check",
      sql`(${t.source} = 'builtin' AND ${t.builtinBaseId} IS NULL) OR (${t.source} = 'override' AND ${t.builtinBaseId} IS NOT NULL)`,
    ),
    check(
      "memory_authoring_revision_payload_check",
      sql`${t.digest} ~ '^[0-9a-f]{64}$' AND length(${t.content}) BETWEEN 1 AND 32000`,
    ),
  ],
);

export const memoryAuthoringDecisions = pgTable(
  "memory_authoring_decisions",
  {
    installationRevision: integer("installation_revision").primaryKey(),
    action: text("action", {
      enum: ["activate_builtin", "publish", "restore"],
    }).notNull(),
    revisionId: text("revision_id")
      .notNull()
      .references(() => memoryAuthoringRevisions.id),
    actorUserId: text("actor_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "memory_authoring_decision_action_check",
      sql`${t.action} IN ('activate_builtin', 'publish', 'restore')`,
    ),
  ],
);

export const platformRuntimeSettings = pgTable(
  "platform_runtime_settings",
  {
    isolationRevision: bigint("isolation_revision", { mode: "bigint" }).notNull().default(sql`0`),
    isolationPolicy: jsonb("isolation_policy").$type<IsolationPolicyRestriction>(),
    isolationAdmissionState: text("isolation_admission_state", { enum: ["prepare", "active", "drain"] }).notNull().default("prepare"),
    id: text("id").primaryKey().default("singleton"),
    defaultRunnerId: text("default_runner_id").references(
      () => platformAcpRunners.id,
    ),
    webhooksEnabled: boolean("webhooks_enabled").notNull().default(true),
    autonomousCompletionEnabled: boolean("autonomous_completion_enabled")
      .notNull()
      .default(false),
    autonomousCompletionRevision: integer("autonomous_completion_revision")
      .notNull()
      .default(0),
    // ADR-122 (Project Brain): OpenAI-compatible embedding + distillation provider
    // config. All nullable. API keys are `env:NAME` references only — never the
    // raw secret. Changing embedding_model/embedding_dimensions is a reindex
    // generation, never a schema migration.
    embeddingBaseUrl: text("embedding_base_url"),
    embeddingModel: text("embedding_model"),
    embeddingDimensions: integer("embedding_dimensions"),
    embeddingApiKeyRef: text("embedding_api_key_ref"),
    distillBaseUrl: text("distill_base_url"),
    distillModel: text("distill_model"),
    distillApiKeyRef: text("distill_api_key_ref"),
    // ADR-185 (migration 0184): the personal librarian is off until an admin
    // enables it and names a read-only-capable runner.
    librarianEnabled: boolean("librarian_enabled").notNull().default(false),
    librarianRunnerId: text("librarian_runner_id").references(
      (): AnyPgColumn => platformAcpRunners.id,
      { onDelete: "set null" },
    ),
    ambientMemoryEnabled: boolean("ambient_memory_enabled")
      .notNull()
      .default(true),
    knowledgeLanguage: text("knowledge_language", { enum: ["en", "ru"] })
      .notNull()
      .default("en"),
    authoringSettingsRevision: integer("authoring_settings_revision")
      .notNull()
      .default(1),
    builtinMemoryAuthoringRevisionId: text(
      "builtin_memory_authoring_revision_id",
    ).references(() => memoryAuthoringRevisions.id),
    overrideMemoryAuthoringRevisionId: text(
      "override_memory_authoring_revision_id",
    ).references(() => memoryAuthoringRevisions.id),
    workspaceIntegrityMaxSizeMiB: integer("workspace_integrity_max_size_mib"),
    workspaceIntegrityMaxDurationSeconds: integer(
      "workspace_integrity_max_duration_seconds",
    ),
    workspaceIntegrityMaxEntries: integer("workspace_integrity_max_entries"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("platform_isolation_policy_ck", sql`${t.isolationRevision} BETWEEN 0 AND 9007199254740991 AND (${t.isolationPolicy} IS NULL OR (${t.isolationRevision} > 0 AND public.valid_isolation_policy(${t.isolationPolicy}, false)))`),
    check("platform_isolation_state_ck", sql`(${t.isolationAdmissionState} IN ('prepare','active','drain') AND (${t.id} = 'singleton' OR (${t.isolationAdmissionState} = 'prepare' AND ${t.isolationRevision} = 0))) IS TRUE`),
    check(
      "platform_knowledge_language_check",
      sql`${t.knowledgeLanguage} IN ('en', 'ru')`,
    ),
    check(
      "platform_authoring_settings_revision_check",
      sql`${t.authoringSettingsRevision} > 0`,
    ),
    check(
      "platform_memory_authoring_override_check",
      sql`${t.overrideMemoryAuthoringRevisionId} IS NULL OR ${t.builtinMemoryAuthoringRevisionId} IS NOT NULL`,
    ),
    check(
      "platform_workspace_integrity_size_range",
      sql`${t.workspaceIntegrityMaxSizeMiB} BETWEEN 1 AND 8192`,
    ),
    check(
      "platform_workspace_integrity_duration_range",
      sql`${t.workspaceIntegrityMaxDurationSeconds} BETWEEN 1 AND 240`,
    ),
    check(
      "platform_workspace_integrity_entries_range",
      sql`${t.workspaceIntegrityMaxEntries} BETWEEN 1 AND 500000`,
    ),
  ],
);

// Platform-scoped MCP capability catalog (M27/T-C2, ADR-067). Admin CRUD mirrors
// platform_acp_runners (ADR-065). ADR-179: `env`/`headers` are
// `Record<name, value>` maps keyed by the name the SERVER reads, and each value
// is whole-value `literal | env:NAME`. The value behind a REFERENCE is never
// stored — the execution host resolves it. A LITERAL is the operator's
// declaration that the value is not a secret.
export const platformMcpServers = pgTable(
  "platform_mcp_servers",
  {
    id: text("id").primaryKey(),
    description: text("description"),
    transport: text("transport", { enum: ["stdio", "sse", "http"] })
      .notNull()
      .default("stdio"),
    command: text("command"),
    args: jsonb("args").$type<string[]>().notNull().default([]),
    env: jsonb("env").$type<Record<string, string>>().notNull().default({}),
    url: text("url"),
    headers: jsonb("headers")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    // `env:NAME`, sse/http only; the host composes `Authorization: Bearer` and
    // appends it LAST. Refused beside an `Authorization` header row.
    bearerTokenEnv: text("bearer_token_env"),
    supportedAgents: jsonb("supported_agents")
      .$type<AdapterId[]>()
      .notNull()
      .default([...ADAPTER_IDS]),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    readinessStatus: text("readiness_status", {
      enum: ["Unknown", "Ready", "NotReady"],
    })
      .notNull()
      .default("Unknown"),
    readinessReasons: jsonb("readiness_reasons")
      .$type<string[]>()
      .notNull()
      .default([]),
    lastProbeStatus: text("last_probe_status", { enum: ["Ok", "Failed"] }),
    lastProbeAt: timestamp("last_probe_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastProbeReason: text("last_probe_reason"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTransportEnabled: index("platform_mcp_servers_transport_enabled_idx").on(
      t.transport,
      t.enabled,
    ),
  }),
);

export type PlatformMcpServer = typeof platformMcpServers.$inferSelect;

export type PlatformAcpRunner = typeof platformAcpRunners.$inferSelect;

export type PlatformRuntimeSettings =
  typeof platformRuntimeSettings.$inferSelect;

export const runnerIsolationRevisionFloors = pgTable(
  "runner_isolation_revision_floors",
  {
    runnerId: text("runner_id").primaryKey(),
    minRevision: bigint("min_revision", { mode: "bigint" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "runner_isolation_revision_floors_shape_ck",
      sql`length(${t.runnerId}) BETWEEN 1 AND 256 AND ${t.minRevision} BETWEEN 1 AND 9007199254740991`,
    ),
  ],
);

export const executionIsolationSettingEdits = pgTable(
  "execution_isolation_setting_edits",
  {
    id: bigint("id", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
    scope: text("scope", { enum: ["platform", "runner", "project"] }).notNull(),
    ownerId: text("owner_id").notNull(),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    actorUserId: text("actor_user_id").notNull(),
    cleared: boolean("cleared").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("isolation_setting_edit_shape_ck", sql`
      ${t.scope} IN ('platform', 'runner', 'project')
      AND (${t.scope} <> 'platform' OR ${t.ownerId} = 'singleton')
      AND length(${t.ownerId}) BETWEEN 1 AND 256
      AND length(${t.actorUserId}) BETWEEN 1 AND 256
      AND ${t.revision} BETWEEN 1 AND 9007199254740991
    `),
  ],
);
