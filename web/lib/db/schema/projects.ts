import type { IsolationPolicyRestriction } from "../../../../runtime/isolation-access-policy";
import type { StoredIsolationDecision } from "../isolation-storage-types";
import type { CompletionSettings } from "@/lib/auto-promotion/completion-policy";
import type { AutoPromotionConfig } from "@/lib/auto-promotion/config";
import type {
  ProjectDeliveryPolicyRestrictions,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskQualificationMode } from "@/lib/tasks/qualification-types";
import type { TaskQueueSettings } from "@/lib/tasks/queue-settings";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  bigint,
  smallint,
  integer,
  boolean,
  jsonb,
  timestamp,
  check,
  uniqueIndex,
  index,
  unique,
  primaryKey,
  foreignKey,
  uuid,
} from "drizzle-orm/pg-core";

import { executionTransferBytes } from "./shared";
import { users } from "./auth";
import {
  executionHosts,
  companies,
  executionHostEnrollments,
} from "./execution-hosts";
import { platformAcpRunners } from "./platform";

import {
  CONFIG_PERSIST_STATES,
  type ConfigPersistSnapshot,
  type ManagedConfigSnapshot,
  CONFIG_PUSH_STATES,
  type ConfigPushSnapshot,
  type ManagedPushSnapshot,
} from "@/lib/project-config-persistence/types";

export const projects = pgTable(
  "projects",
  {
    isolationRevision: bigint("isolation_revision", { mode: "bigint" }).notNull().default(sql`0`),
    isolationPolicy: jsonb("isolation_policy").$type<IsolationPolicyRestriction>(),
    taskQualificationBaseline: text("task_qualification_baseline")
      .$type<TaskQualificationMode>()
      .notNull()
      .default("legacy"),
    taskQualificationOverride: text(
      "task_qualification_override",
    ).$type<TaskQualificationMode>(),
    configExportRevision: bigint("config_export_revision", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    id: text("id").primaryKey(),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    repoPath: text("repo_path").unique(),
    sourceKind: text("source_kind", { enum: ["local", "remote"] })
      .notNull()
      .default("local"),
    sourceLocatorDigest: text("source_locator_digest"),
    managedCheckoutGeneration: integer("managed_checkout_generation")
      .notNull()
      .default(0),
    repoUrl: text("repo_url"),
    provider: text("provider"),
    mainBranch: text("main_branch").notNull().default("main"),
    branchPrefix: text("branch_prefix").notNull().default("maister/"),
    // ADR-181 (migration 0179): the template for the PUBLIC name a run branch is
    // published under (`{task_key}`, `{slug}`, `{attempt}`); the internal branch
    // stays the run's identity. Mirrored as `project.public_branch_template`.
    publicBranchTemplate: text("public_branch_template")
      .notNull()
      .default("feature/{task_key}-{slug}"),
    // ADR-093: nullable — NULL = config lives only in the DB (registered with no
    // maister.yaml on disk; the manifest is optional at manual registration).
    maisterYamlPath: text("maister_yaml_path"),
    defaultRunnerId: text("default_runner_id"),
    defaultExecutionHostId: text("default_execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    executionHostPreferenceRevision: bigint(
      "execution_host_preference_revision",
      {
        mode: "number",
      },
    )
      .notNull()
      .default(1),
    executionHostSourceRevision: bigint("execution_host_source_revision", {
      mode: "bigint",
    })
      .notNull()
      .default(sql`0`),
    executionHostAutoPlacement: boolean("execution_host_auto_placement")
      .notNull()
      .default(false),
    // ADR-141 (migration 0106): branch-sync defaults. `sync_strategy_default` is
    // the project's default rebase|merge strategy; `sync_runner_id` is the resolver
    // runner (nullable FK, SET NULL on runner delete — mirrors
    // flowRevisions.defaultRunnerId, NOT the plain-text projects.default_runner_id).
    syncStrategyDefault: text("sync_strategy_default", {
      enum: ["rebase", "merge"],
    })
      .notNull()
      .default("rebase"),
    syncRunnerId: text("sync_runner_id").references(
      () => platformAcpRunners.id,
      {
        onDelete: "set null",
      },
    ),
    promotionMode: text("promotion_mode"),
    deliveryPolicyDefault: jsonb(
      "delivery_policy_default",
    ).$type<StoredDeliveryPolicy | null>(),
    // ADR-255 (P7/DAD-07): mandatory project delivery restrictions enforced
    // across attachment overrides, launch preview/acceptance, and effect time.
    deliveryPolicyRestrictions: jsonb(
      "delivery_policy_restrictions",
    ).$type<ProjectDeliveryPolicyRestrictions | null>(),
    executionPolicyDefault: jsonb(
      "execution_policy_default",
    ).$type<ExecutionPolicy | null>(),
    // ADR-121 / ADR-255 (P5/DAR-06): per-project queue settings
    // (`{ edgeDrain?, maxInFlightAuto?, allowAgentAutoLaunch? }`).
    // NULL ⇒ env defaults apply (`allowAgentAutoLaunch` defaults false, never
    // inferred from `edgeDrain`). Resolved live at admission, never snapshotted.
    taskQueueSettings: jsonb(
      "task_queue_settings",
    ).$type<TaskQueueSettings | null>(),
    // ADR-126: auto-promotion lane config. NULL ⇒ shipped defaults with master OFF
    // (resolved live via resolveAutoPromotionConfig, never snapshotted — the sweep
    // enforces current operator intent, D-8).
    autoPromotion: jsonb("auto_promotion").$type<AutoPromotionConfig | null>(),
    autonomousCompletion: jsonb(
      "autonomous_completion",
    ).$type<CompletionSettings>(),
    autonomousCompletionRevision: integer("autonomous_completion_revision")
      .notNull()
      .default(0),
    // ADR-122 (Project Brain): Brain on for this repo. Enable-gate refuses CONFIG
    // unless platform embedding + distill config are set (a project can never be
    // enabled into an unharvest-able state).
    brainEnabled: boolean("brain_enabled").notNull().default(false),
    ambientMemoryEnabled: boolean("ambient_memory_enabled"),
    knowledgeLanguage: text("knowledge_language", { enum: ["en", "ru"] }),
    lessonSuggestionGeneration: text("lesson_suggestion_generation"),
    lessonSuggestionEnabledAt: timestamp("lesson_suggestion_enabled_at", {
      withTimezone: true,
    }),
    taskKey: text("task_key").notNull().unique(),
    nextTaskNumber: integer("next_task_number").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
  },
  (t) => [
    check("projects_isolation_policy_ck", sql`${t.isolationRevision} BETWEEN 0 AND 9007199254740991 AND (${t.isolationPolicy} IS NULL OR (${t.isolationRevision} > 0 AND public.valid_isolation_policy(${t.isolationPolicy}, false)))`),
    check(
      "projects_source_kind_shape_ck",
      sql`((
      (${t.sourceKind}='local' AND ${t.repoPath} IS NOT NULL AND btrim(${t.repoPath})<>'' AND ${t.sourceLocatorDigest} IS NULL)
      OR (${t.sourceKind}='remote' AND ${t.repoPath} IS NULL AND ${t.maisterYamlPath} IS NULL AND
        btrim(${t.repoUrl})<>'' AND ${t.sourceLocatorDigest} ~ '^[a-f0-9]{64}$')
    ) AND ${t.managedCheckoutGeneration}>=0) IS TRUE`,
    ),
    check(
      "projects_knowledge_language_check",
      sql`${t.knowledgeLanguage} IN ('en', 'ru')`,
    ),
    check(
      "projects_lesson_suggestion_generation_check",
      sql`(${t.lessonSuggestionGeneration} IS NULL) = (${t.lessonSuggestionEnabledAt} IS NULL)`,
    ),
    check(
      "projects_execution_host_auto_placement_check",
      sql`NOT ${t.executionHostAutoPlacement} OR ${t.defaultExecutionHostId} IS NULL`,
    ),
    check(
      "projects_task_qualification_policy_check",
      sql`${t.taskQualificationBaseline} IN ('legacy','required') AND (${t.taskQualificationOverride} IS NULL OR ${t.taskQualificationOverride} IN ('legacy','required'))`,
    ),
    check(
      "projects_config_export_revision_check",
      sql`${t.configExportRevision} >= 0`,
    ),
    check(
      "projects_execution_host_preference_revision_check",
      sql`${t.executionHostPreferenceRevision} BETWEEN 1 AND 9007199254740991`,
    ),
    check(
      "projects_delivery_policy_restrictions_check",
      sql`${t.deliveryPolicyRestrictions} IS NULL OR jsonb_typeof(${t.deliveryPolicyRestrictions}) = 'object'`,
    ),
  ],
);

// M13 (ADR-040): actor attribution. M13 web writes resolve only kind="user";
// api_token/internal_agent/system are schema-supported for future attribution.
export const actorIdentities = pgTable(
  "actor_identities",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    kind: text("kind", {
      enum: ["user", "api_token", "internal_agent", "system"],
    }).notNull(),
    label: text("label").notNull(),
    userId: text("user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    tokenId: text("token_id"),
    internalAgentRef: text("internal_agent_ref"),
    systemKey: text("system_key"),
    disabledAt: timestamp("disabled_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    ownerShape: check(
      "actor_identities_owner_shape",
      sql`(${t.projectId} IS NOT NULL) <> (${t.companyId} IS NOT NULL)`,
    ),
    companyKind: check(
      "actor_identities_company_kind",
      sql`${t.companyId} IS NULL OR ${t.kind} IN ('user','system')`,
    ),
    companyUser: uniqueIndex("actor_identities_company_user_uq")
      .on(t.companyId, t.userId)
      .where(sql`${t.companyId} IS NOT NULL AND ${t.kind}='user'`),
    companySystem: uniqueIndex("actor_identities_company_system_uq")
      .on(t.companyId, t.systemKey)
      .where(sql`${t.companyId} IS NOT NULL AND ${t.kind}='system'`),
    companyIndex: index("actor_identities_company_idx").on(t.companyId),
    uniqProjectUserActor: uniqueIndex("actor_identities_project_user_uq")
      .on(t.projectId, t.userId)
      .where(sql`${t.kind} = 'user'`),
    // M17 (0026): a project's api_token actor is unique per (project, token) so
    // ensureApiTokenActor upserts. Partial — user/system rows (NULL token_id)
    // stay distinct and unaffected.
    uniqProjectTokenActor: uniqueIndex("actor_identities_project_token_uq")
      .on(t.projectId, t.tokenId)
      .where(sql`${t.kind} = 'api_token'`),
    idxProject: index("actor_identities_project_idx").on(t.projectId),
  }),
);

export type SchedulerJobKind =
  | "system_sweep"
  | "command"
  | "agent_tick"
  | "flow_run"
  | "run_schedule"
  | "webhook_delivery"
  | "domain_event_dispatch"
  | "auto_launch_triaged"
  | "auto_promote"
  | "repo_delivery_scan"
  | "pr_state_scan"
  | "evaluation_dispatch"
  | "evaluation_suite_scan";

export type SchedulerJobRunStatus =
  "Claimed" | "Running" | "Succeeded" | "Failed" | "Skipped";

export const schedulerJobs = pgTable(
  "scheduler_jobs",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    jobKind: text("job_kind", {
      enum: [
        "system_sweep",
        "command",
        "agent_tick",
        "flow_run",
        "run_schedule",
        "webhook_delivery",
        "domain_event_dispatch",
        "auto_launch_triaged",
        "auto_promote",
        "repo_delivery_scan",
        "pr_state_scan",
        "evaluation_dispatch",
        "evaluation_suite_scan",
      ],
    }).notNull(),
    target: jsonb("target")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    cadenceIntervalSeconds: integer("cadence_interval_seconds"),
    cronExpr: text("cron_expr"),
    timezone: text("timezone"),
    nextRunAt: timestamp("next_run_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    lastFiredAt: timestamp("last_fired_at", {
      withTimezone: true,
      mode: "date",
    }),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    consecutiveFailures: integer("consecutive_failures").notNull().default(0),
    maxFailures: integer("max_failures").notNull().default(3),
    disabledAt: timestamp("disabled_at", {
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
    idxDue: index("scheduler_jobs_due_idx").on(t.disabledAt, t.nextRunAt),
    idxKindDue: index("scheduler_jobs_kind_due_idx").on(t.jobKind, t.nextRunAt),
    idxProjectKind: index("scheduler_jobs_project_kind_idx").on(
      t.projectId,
      t.jobKind,
    ),
    scheduleShapeCheck: check(
      "scheduler_jobs_schedule_shape_check",
      sql`((${t.cronExpr} IS NULL AND ${t.timezone} IS NULL AND ${t.cadenceIntervalSeconds} IS NOT NULL AND ${t.cadenceIntervalSeconds} > 0) OR (${t.cronExpr} IS NOT NULL AND ${t.timezone} IS NOT NULL AND ${t.cadenceIntervalSeconds} IS NULL AND btrim(${t.cronExpr}, E' \\t\\r\\n') <> '' AND char_length(${t.cronExpr}) <= 100 AND btrim(${t.timezone}, E' \\t\\r\\n') <> '' AND char_length(${t.timezone}) <= 64))`,
    ),
  }),
);

export const schedulerJobRuns = pgTable(
  "scheduler_job_runs",
  {
    id: text("id").primaryKey(),
    jobId: text("job_id")
      .notNull()
      .references(() => schedulerJobs.id, { onDelete: "cascade" }),
    jobKind: text("job_kind", {
      enum: [
        "system_sweep",
        "command",
        "agent_tick",
        "flow_run",
        "run_schedule",
        "webhook_delivery",
        "domain_event_dispatch",
        "auto_launch_triaged",
        "auto_promote",
        "repo_delivery_scan",
        "pr_state_scan",
        "evaluation_dispatch",
        "evaluation_suite_scan",
      ],
    }).notNull(),
    status: text("status", {
      enum: ["Claimed", "Running", "Succeeded", "Failed", "Skipped"],
    })
      .notNull()
      .default("Claimed"),
    claimedAt: timestamp("claimed_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", {
      withTimezone: true,
      mode: "date",
    }),
    finishedAt: timestamp("finished_at", {
      withTimezone: true,
      mode: "date",
    }),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    summary: jsonb("summary")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxJob: index("scheduler_job_runs_job_idx").on(t.jobId),
    idxJobClaimed: index("scheduler_job_runs_job_claimed_idx").on(
      t.jobId,
      t.claimedAt,
      t.id,
    ),
    idxLease: index("scheduler_job_runs_lease_idx").on(
      t.status,
      t.leaseExpiresAt,
    ),
  }),
);

// ADR-130, amended by ADR-179: per-binding config overlay. Application replaces
// the VALUE for a slot the target declares and PRESERVES the slot's name — the
// name is the SERVER's contract. Validated against the target's declared slots
// (the KEYS of its `env`/`headers` maps) at write AND materialization (unknown
// slot -> CONFIG). A value uses the same `literal | env:NAME` grammar as a
// server value; stored pre-ADR-179 rows stay valid unchanged.
export type McpConfigOverlay = {
  envRemap?: Record<string, string>; // declared slot NAME -> literal | env:NAME
  headerRemap?: Record<string, string>; // declared slot NAME -> literal | env:NAME
  bearerTokenEnv?: string; // env:NAME; http/sse targets only
  argsOverride?: string[];
  urlOverride?: string;
};

// ADR-130: the explicit binding of a capability ref to a concrete MCP target in
// one project. An enabled binding wins over SOURCE_PRECEDENCE for its ref; a
// disabled binding makes the ref unresolvable (opt-out); an absent binding is
// grandfather (unchanged). target_id is polymorphic (validated app-side against
// target_kind), so it carries no DB FK — only project_id does.
export const projectMcpBindings = pgTable(
  "project_mcp_bindings",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    refId: text("ref_id").notNull(),
    targetKind: text("target_kind", {
      enum: ["platform", "project", "package"],
    }).notNull(),
    targetId: text("target_id").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    configOverlay: jsonb("config_overlay")
      .$type<McpConfigOverlay>()
      .notNull()
      .default({}),
    recommendedHint: text("recommended_hint"),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectRef: unique("project_mcp_bindings_project_ref_uq").on(
      t.projectId,
      t.refId,
    ),
    idxProject: index("project_mcp_bindings_project_idx").on(t.projectId),
    targetKindCheck: check(
      "project_mcp_bindings_target_kind_check",
      sql`${t.targetKind} in ('platform', 'project', 'package')`,
    ),
  }),
);

export type ProjectMcpBinding = typeof projectMcpBindings.$inferSelect;

export const executionHostProjectOffers = pgTable(
  "execution_host_project_offers",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    offeredAt: timestamp("offered_at", { withTimezone: true }).notNull(),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  },
  (t) => ({
    id: primaryKey({ columns: [t.hostId, t.projectId, t.revision] }),
    live: uniqueIndex("execution_host_project_offers_current_uq")
      .on(t.hostId, t.projectId)
      .where(sql`${t.withdrawnAt} IS NULL`),
    revision: check(
      "execution_host_project_offers_revision_ck",
      sql`${t.revision} > 0`,
    ),
  }),
);

export const executionHostProjectGrants = pgTable(
  "execution_host_project_grants",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    offerRevision: bigint("offer_revision", { mode: "bigint" }),
    approvedByUserId: text("approved_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    approvedAt: timestamp("approved_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    repositoryId: text("repository_id").notNull(),
    sourceRevision: text("source_revision").notNull(),
    bindingDigest: text("binding_digest").notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    bindingAckGeneration: bigint("binding_ack_generation", { mode: "bigint" }),
    bindingAckAction: text("binding_ack_action", {
      enum: ["install", "remove"],
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => ({
    id: primaryKey({ columns: [t.hostId, t.projectId, t.revision] }),
    live: uniqueIndex("execution_host_project_grants_current_uq")
      .on(t.projectId, t.hostId)
      .where(sql`${t.revokedAt} IS NULL`),
    offer: foreignKey({
      name: "execution_host_project_grants_offer_fk",
      columns: [t.hostId, t.projectId, t.offerRevision],
      foreignColumns: [
        executionHostProjectOffers.hostId,
        executionHostProjectOffers.projectId,
        executionHostProjectOffers.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "execution_host_project_grants_shape_ck",
      sql`${t.revision} > 0 AND ${t.bindingDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    bindingAck: check(
      "execution_host_project_grants_binding_ack_ck",
      sql`
      (${t.bindingAckGeneration} IS NULL AND ${t.bindingAckAction} IS NULL)
      OR (${t.bindingAckGeneration} IS NOT NULL AND ${t.bindingAckGeneration} > 0
        AND ${t.bindingAckAction} IS NOT NULL AND ${t.bindingAckAction} IN ('install', 'remove'))
    `,
    ),
  }),
);

export const executionHostProjectReadiness = pgTable(
  "execution_host_project_readiness",
  {
    hostId: text("host_id").notNull(),
    projectId: text("project_id").notNull(),
    grantRevision: bigint("grant_revision", { mode: "bigint" }).notNull(),
    runnerId: text("runner_id").notNull(),
    runnerRevision: text("runner_revision").notNull(),
    observationId: text("observation_id").notNull(),
    effectiveProfileDigest: text("effective_profile_digest").notNull(),
    runnerSmokeProfileDigest: text("runner_smoke_profile_digest"),
    reason: text("reason"),
    checkedAt: timestamp("checked_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    id: primaryKey({
      columns: [t.hostId, t.projectId, t.grantRevision, t.runnerId],
    }),
    grant: foreignKey({
      name: "execution_host_project_readiness_grant_fk",
      columns: [t.hostId, t.projectId, t.grantRevision],
      foreignColumns: [
        executionHostProjectGrants.hostId,
        executionHostProjectGrants.projectId,
        executionHostProjectGrants.revision,
      ],
    }).onDelete("cascade"),
    expiry: index("execution_host_project_readiness_selection_idx").on(
      t.projectId,
      t.runnerId,
      t.expiresAt,
      t.hostId,
    ),
    smokeDigest: check(
      "execution_host_project_readiness_smoke_digest_ck",
      sql`${t.runnerSmokeProfileDigest} IS NULL OR ${t.runnerSmokeProfileDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    evidence: check(
      "execution_host_project_readiness_evidence_ck",
      sql`${t.expiresAt} > ${t.checkedAt} AND ${t.effectiveProfileDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const executionHostRunnerCheckLocks = pgTable(
  "execution_host_runner_check_locks",
  {
    hostId: text("host_id").notNull(),
    projectId: text("project_id").notNull(),
    grantRevision: bigint("grant_revision", { mode: "bigint" }).notNull(),
    runnerId: text("runner_id").notNull(),
    profileDigest: text("profile_digest").notNull(),
    inFlightToken: text("in_flight_token"),
    inFlightUntil: timestamp("in_flight_until", { withTimezone: true }),
    cooldownUntil: timestamp("cooldown_until", { withTimezone: true }),
    lastReason: text("last_reason"),
    lastCheckedAt: timestamp("last_checked_at", { withTimezone: true }),
  },
  (t) => ({
    id: primaryKey({
      columns: [t.hostId, t.projectId, t.grantRevision, t.runnerId],
    }),
    grant: foreignKey({
      name: "execution_host_runner_check_locks_grant_fk",
      columns: [t.hostId, t.projectId, t.grantRevision],
      foreignColumns: [
        executionHostProjectGrants.hostId,
        executionHostProjectGrants.projectId,
        executionHostProjectGrants.revision,
      ],
    }).onDelete("cascade"),
    evidence: check(
      "execution_host_runner_check_locks_shape_ck",
      sql`
      ${t.profileDigest} ~ '^[a-f0-9]{64}$'
      AND (${t.inFlightToken} IS NULL) = (${t.inFlightUntil} IS NULL)`,
    ),
  }),
);

export const executionHostInteractiveRunnerDemand = pgTable(
  "execution_host_interactive_runner_demand",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    runnerId: text("runner_id")
      .notNull()
      .references(() => platformAcpRunners.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    id: primaryKey({ columns: [t.projectId, t.runnerId] }),
    runner: index("execution_host_interactive_runner_demand_runner_idx").on(
      t.runnerId,
    ),
  }),
);

export const projectMembers = pgTable(
  "project_members",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", {
      enum: ["owner", "admin", "member", "viewer"],
    }).notNull(),
    managedByProvider: text("managed_by_provider"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    addedBy: text("added_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }),
    updatedBy: text("updated_by"),
  },
  (t) => ({
    uniqMembership: unique("project_members_project_user_uq").on(
      t.projectId,
      t.userId,
    ),
    idxUser: index("project_members_user_idx").on(t.userId),
    idxManagedByProvider: index("project_members_managed_by_provider_idx")
      .on(t.userId, t.managedByProvider)
      .where(sql`${t.managedByProvider} IS NOT NULL`),
  }),
);

export type ProjectMember = typeof projectMembers.$inferSelect;

export type ProjectRole = ProjectMember["role"];

export type Project = typeof projects.$inferSelect;

export type ActorIdentity = typeof actorIdentities.$inferSelect;

export type ActorIdentityKind = ActorIdentity["kind"];

export const projectRegistrationIntents = pgTable(
  "project_registration_intents",
  {
    id: text("id").primaryKey(),
    reservedProjectId: text("reserved_project_id").notNull().unique(),
    idempotencyKey: uuid("idempotency_key").notNull(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    expectedStoreId: text("expected_store_id").notNull(),
    locator: text("locator").notNull(),
    locatorDigest: text("locator_digest").notNull(),
    canonicalDigest: text("canonical_digest").notNull(),
    confirmationDigest: text("confirmation_digest"),
    state: text("state", {
      enum: [
        "pending_consent",
        "inspecting",
        "reviewed",
        "committed",
        "cancelled",
        "expired",
        "failed",
      ],
    }).notNull(),
    consentRequired: boolean("consent_required").notNull(),
    consentEpoch: bigint("consent_epoch", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    consentOwnerUserId: text("consent_owner_user_id").references(
      () => users.id,
      { onDelete: "restrict" },
    ),
    consentGrantedAt: timestamp("consent_granted_at", { withTimezone: true }),
    consentRevokedAt: timestamp("consent_revoked_at", { withTimezone: true }),
    previewRevision: integer("preview_revision").notNull().default(1),
    observedDefaultRef: text("observed_default_ref"),
    observedCommit: text("observed_commit"),
    manifestState: text("manifest_state", { enum: ["present", "absent"] }),
    manifestDigest: text("manifest_digest"),
    manifestSnapshot:
      jsonb("manifest_snapshot").$type<Record<string, unknown>>(),
    committedProjectId: text("committed_project_id").references(
      () => projects.id,
      { onDelete: "restrict" },
    ),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique().on(t.actorUserId, t.idempotencyKey),
    index("project_registration_expiry")
      .on(t.expiresAt, t.id)
      .where(
        sql`${t.state} IN ('pending_consent','inspecting','reviewed','failed')`,
      ),
    index("project_registration_intent_host").on(t.executionHostId),
    index("project_registration_intent_consent_owner")
      .on(t.consentOwnerUserId)
      .where(sql`${t.consentOwnerUserId} IS NOT NULL`),
    index("project_registration_intent_committed_project")
      .on(t.committedProjectId)
      .where(sql`${t.committedProjectId} IS NOT NULL`),
    check(
      "project_registration_intents_shape",
      sql`(${t.locatorDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.canonicalDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.confirmationDigest} IS NULL OR ${t.confirmationDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.state} IN ('pending_consent','inspecting','reviewed','committed','cancelled','expired','failed'))
      AND (${t.consentEpoch} >= 0)
      AND (${t.previewRevision} > 0)
      AND (${t.manifestState} IS NULL OR ${t.manifestState} IN ('present','absent'))
      AND (${t.manifestDigest} IS NULL OR ${t.manifestDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.manifestSnapshot} IS NULL OR
    (jsonb_typeof(${t.manifestSnapshot})='object' AND octet_length(${t.manifestSnapshot}::text)<=1048576) IS TRUE)
      AND ((${t.state}='committed') = (${t.committedProjectId} IS NOT NULL))
      AND ((${t.state}='committed') = (${t.confirmationDigest} IS NOT NULL))
      AND (${t.committedProjectId} IS NULL OR (${t.committedProjectId} = ${t.reservedProjectId}) IS TRUE)
      AND (${t.state}<>'pending_consent' OR ${t.consentRequired})
      AND ((${t.state}='failed')=(${t.errorCode} IS NOT NULL) AND (${t.state}='failed')=(${t.errorReason} IS NOT NULL))
      AND (NOT ${t.consentRequired} OR ${t.consentOwnerUserId} IS NOT NULL)
      AND ((${t.state} NOT IN ('inspecting','reviewed','committed') OR NOT ${t.consentRequired} OR
    (${t.consentEpoch} > 0 AND ${t.consentGrantedAt} IS NOT NULL AND ${t.consentRevokedAt} IS NULL)) IS TRUE)
      AND ((${t.state} NOT IN ('reviewed','committed') OR (
    length(${t.observedDefaultRef})>0 AND ${t.observedCommit} ~ '^[a-f0-9]{40}([a-f0-9]{24})?$' AND
    ((${t.manifestState}='absent' AND ${t.manifestSnapshot} IS NULL AND ${t.manifestDigest} IS NULL) OR
     (${t.manifestState}='present' AND ${t.manifestDigest} IS NOT NULL AND
       (${t.state}='committed' OR ${t.manifestSnapshot} IS NOT NULL))))) IS TRUE)`,
    ),
  ],
);

export const projectRegistrationTombstones = pgTable(
  "project_registration_tombstones",
  {
    actorKeyDigest: text("actor_key_digest").primaryKey(),
    actorIntentDigest: text("actor_intent_digest").notNull().unique(),
    canonicalDigest: text("canonical_digest").notNull(),
    confirmationDigest: text("confirmation_digest"),
    replayUntil: timestamp("replay_until", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("project_registration_tombstone_expiry").on(t.replayUntil),
    check(
      "project_registration_tombstones_shape",
      sql`(${t.actorKeyDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.actorIntentDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.canonicalDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.confirmationDigest} IS NULL OR ${t.confirmationDigest} ~ '^[a-f0-9]{64}$')`,
    ),
  ],
);

export const projectHostOperations = pgTable(
  "project_host_operations",
  {
    isolationCaptureVersion: smallint("isolation_capture_version"),
    isolationDecision: jsonb("isolation_decision").$type<StoredIsolationDecision>(),
    id: uuid("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    registrationIntentId: text("registration_intent_id").references(
      () => projectRegistrationIntents.id,
      { onDelete: "restrict" },
    ),
    scopedKey: text("scoped_key").notNull(),
    purpose: text("purpose", {
      enum: [
        "registration_inspect",
        "remote_mutation",
        "config_commit",
        "config_push",
        "flow_link_sync",
        "dependency_setup",
        "mcp_probe",
        "provider_observation",
        "checkout_disposal",
      ],
    }).notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    serviceOwnerRef: text("service_owner_ref"),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id").notNull(),
    consentEpoch: bigint("consent_epoch", { mode: "bigint" }),
    grantRevision: bigint("grant_revision", { mode: "bigint" }),
    sourceRevision: bigint("source_revision", { mode: "bigint" }),
    checkoutGeneration: integer("checkout_generation"),
    requestDigest: text("request_digest").notNull(),
    requestPayload: jsonb("request_payload")
      .$type<Record<string, unknown>>()
      .notNull(),
    state: text("state", {
      enum: [
        "queued",
        "delivering",
        "accepted",
        "succeeded",
        "failed",
        "reconciliation_required",
        "cancelled",
      ],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    claimToken: uuid("claim_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }).notNull(),
    receiptRef: jsonb("receipt_ref").$type<Record<string, unknown>>(),
    receiptDigest: text("receipt_digest"),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    retiredAt: timestamp("retired_at", { withTimezone: true }),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    unique("isolation_operation_owner_uq").on(t.id, t.executionHostId, t.hostStoreId),
    check("project_host_operations_isolation_capture_ck", sql`public.valid_isolation_operation_capture(${t.isolationCaptureVersion}, ${t.purpose}, ${t.isolationDecision})`),
    uniqueIndex("project_operation_once")
      .on(t.projectId, t.purpose, t.scopedKey)
      .where(sql`${t.projectId} IS NOT NULL`),
    uniqueIndex("registration_operation_once")
      .on(t.registrationIntentId, t.purpose, t.scopedKey)
      .where(sql`${t.registrationIntentId} IS NOT NULL`),
    index("project_operation_due")
      .on(sql`greatest(${t.nextAttemptAt}, ${t.updatedAt})`, t.id)
      .where(sql`${t.retiredAt} IS NULL AND ${t.nextAttemptAt} IS NOT NULL`),
    index("project_operation_actor")
      .on(t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
    index("project_operation_host").on(t.executionHostId),
    check(
      "project_host_operations_shape",
      sql`(${t.purpose} IN
    ('registration_inspect','remote_mutation','config_commit','config_push','flow_link_sync',
     'dependency_setup','mcp_probe','provider_observation','checkout_disposal'))
      AND (${t.consentEpoch} IS NULL OR ${t.consentEpoch}>=0)
      AND (${t.grantRevision} IS NULL OR ${t.grantRevision}>=1)
      AND (${t.sourceRevision} IS NULL OR ${t.sourceRevision}>=0)
      AND (${t.checkoutGeneration} IS NULL OR ${t.checkoutGeneration} > 0)
      AND (${t.requestDigest} ~ '^[a-f0-9]{64}$')
      AND (jsonb_typeof(${t.requestPayload})='object' AND octet_length(${t.requestPayload}::text)<=1048576)
      AND (${t.state} IN ('queued','delivering','accepted','succeeded','failed','reconciliation_required','cancelled'))
      AND (${t.maxAttempts} > 0)
      AND (${t.receiptDigest} IS NULL OR ${t.receiptDigest} ~ '^[a-f0-9]{64}$')
      AND (num_nonnulls(${t.projectId}, ${t.registrationIntentId})=1 AND num_nonnulls(${t.actorUserId},${t.serviceOwnerRef})=1)
      AND ((${t.purpose}='registration_inspect')=(${t.registrationIntentId} IS NOT NULL))
      AND (((${t.registrationIntentId} IS NOT NULL AND ${t.actorUserId} IS NOT NULL AND ${t.consentEpoch} IS NOT NULL
          AND ${t.grantRevision} IS NULL AND ${t.sourceRevision} IS NULL)
      OR (${t.projectId} IS NOT NULL AND ${t.grantRevision} IS NOT NULL AND ${t.sourceRevision} IS NOT NULL AND ${t.consentEpoch} IS NULL)) IS TRUE)
      AND (${t.purpose} NOT IN ('remote_mutation','config_commit','config_push','flow_link_sync','checkout_disposal')
      OR ${t.checkoutGeneration} IS NOT NULL)
      AND (${t.attempts} BETWEEN 0 AND ${t.maxAttempts})
      AND ((${t.claimToken} IS NULL)=(${t.leaseExpiresAt} IS NULL))
      AND (${t.state}<>'delivering' OR ${t.claimToken} IS NOT NULL)
      AND (${t.state}<>'accepted' OR ${t.acceptedAt} IS NOT NULL)
      AND (${t.state} NOT IN ('succeeded','failed','cancelled') OR ${t.claimToken} IS NULL)
      AND (${t.state} IN ('succeeded','failed','cancelled') OR ${t.nextAttemptAt} IS NOT NULL)
      AND (${t.state}<>'cancelled' OR ${t.acceptedAt} IS NULL)
      AND (${t.state}<>'succeeded' OR (${t.acceptedAt} IS NOT NULL AND ${t.appliedAt} IS NOT NULL AND ${t.receiptDigest} IS NOT NULL))
      AND (${t.appliedAt} IS NULL OR ${t.completedAt} IS NOT NULL)
      AND (${t.retiredAt} IS NULL OR ${t.appliedAt} IS NOT NULL OR ${t.state}='cancelled')`,
    ),
  ],
);

export const projectTransferObjects = pgTable(
  "project_transfer_objects",
  {
    id: uuid("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    registrationIntentId: text("registration_intent_id").references(
      () => projectRegistrationIntents.id,
      { onDelete: "restrict" },
    ),
    operationId: uuid("operation_id").references(
      () => projectHostOperations.id,
      { onDelete: "restrict" },
    ),
    readScope: jsonb("read_scope").$type<Record<string, unknown>>(),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id").notNull(),
    direction: text("direction", { enum: ["toHost", "fromHost"] }).notNull(),
    authorityDigest: text("authority_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    sha256: text("sha256").notNull(),
    byteLength: bigint("byte_length", { mode: "bigint" }).notNull(),
    sealedAt: timestamp("sealed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("project_transfer_operation")
      .on(t.operationId)
      .where(sql`${t.operationId} IS NOT NULL`),
    index("project_transfer_expiry").on(t.expiresAt),
    index("project_transfer_project")
      .on(t.projectId)
      .where(sql`${t.projectId} IS NOT NULL`),
    index("project_transfer_registration_intent")
      .on(t.registrationIntentId)
      .where(sql`${t.registrationIntentId} IS NOT NULL`),
    index("project_transfer_host").on(t.executionHostId),
    check(
      "project_transfer_read_scope",
      sql`${t.readScope} IS NULL OR (
      ${t.operationId} IS NULL AND ${t.projectId} IS NOT NULL AND ${t.direction}='fromHost'
      AND jsonb_typeof(${t.readScope})='object' AND octet_length(${t.readScope}::text)<=8192
      AND ${t.readScope}#>>'{arguments,1,projectId}'=${t.projectId}
      AND ${t.readScope}#>>'{arguments,1,hostId}'=${t.executionHostId}
      AND ${t.readScope}#>>'{arguments,1,storeId}'=${t.hostStoreId}) IS TRUE`,
    ),
    check(
      "project_transfer_objects_shape",
      sql`(${t.direction} IN ('toHost','fromHost'))
      AND (${t.authorityDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.requestDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.sha256} ~ '^[a-f0-9]{64}$')
      AND (${t.byteLength} BETWEEN 0 AND 9007199254740991)
      AND (num_nonnulls(${t.projectId},${t.registrationIntentId})=1)
      AND (${t.registrationIntentId} IS NULL OR ${t.operationId} IS NOT NULL)`,
    ),
  ],
);

export const projectTransferWindows = pgTable(
  "project_transfer_windows",
  {
    ticketId: uuid("ticket_id").primaryKey(),
    objectId: uuid("object_id")
      .notNull()
      .references(() => projectTransferObjects.id, { onDelete: "cascade" }),
    sessionId: text("session_id").notNull(),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    correlationId: uuid("correlation_id").notNull(),
    startByte: bigint("start_byte", { mode: "bigint" }).notNull(),
    byteLength: integer("byte_length").notNull(),
    sha256: text("sha256").notNull(),
    body: executionTransferBytes("body"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => [
    unique().on(t.objectId, t.startByte),
    check(
      "project_transfer_windows_shape",
      sql`(${t.generation}>0)
      AND (${t.startByte}>=0)
      AND (${t.byteLength} BETWEEN 1 AND 8388608)
      AND (${t.sha256} ~ '^[a-f0-9]{64}$')
      AND (${t.body} IS NULL OR octet_length(${t.body})=${t.byteLength})`,
    ),
  ],
);

function hostOperationColumns() {
  return {
    executionHostId: text("execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    hostStoreId: text("host_store_id"),
    hostOperationId: uuid("host_operation_id").references(
      () => projectHostOperations.id,
      { onDelete: "restrict" },
    ),
    settledOperationDigest: text("settled_operation_digest"),
    checkoutGeneration: integer("checkout_generation"),
  };
}

export const projectConfigPersistOperations = pgTable(
  "project_config_persist_operations",
  {
    ...hostOperationColumns(),
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    repositoryKey: text("repository_key").notNull(),
    state: text("state", { enum: CONFIG_PERSIST_STATES })
      .notNull()
      .default("previewed"),
    snapshot: jsonb("snapshot")
      .$type<ConfigPersistSnapshot | ManagedConfigSnapshot>()
      .notNull(),
    snapshotDigest: text("snapshot_digest").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    ownerToken: text("owner_token"),
    ownerProcessId: integer("owner_process_id"),
    preparedSha: text("prepared_sha"),
    committedSha: text("committed_sha"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    errorReason: text("error_reason"),
    cleanupState: text("cleanup_state", {
      enum: ["pending", "complete", "retained"],
    })
      .notNull()
      .default("pending"),
    cleanupCheckedAt: timestamp("cleanup_checked_at", { withTimezone: true }),
    cleanupReason: text("cleanup_reason", {
      enum: [
        "unexpected_private_content",
        "cleanup_failed",
        "operation_busy",
        "recovery_required",
        "authority_changed",
      ],
    }),
    usedDefaultAuthor: boolean("used_default_author").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("config_persist_host_operation")
      .on(t.hostOperationId)
      .where(sql`${t.hostOperationId} IS NOT NULL`),
    check(
      "config_persist_host_scope",
      sql`(((
    num_nonnulls(${t.executionHostId},${t.hostStoreId},${t.checkoutGeneration},${t.hostOperationId},${t.settledOperationDigest})=0
    OR (${t.executionHostId} IS NOT NULL AND ${t.hostStoreId} IS NOT NULL AND ${t.ownerProcessId} IS NULL AND (
      (${t.acceptedAt} IS NULL AND ${t.state} IN ('previewed','noop','stale','failed')
        AND ${t.hostOperationId} IS NULL AND ${t.settledOperationDigest} IS NULL)
      OR (${t.acceptedAt} IS NOT NULL AND ${t.state}<>'previewed' AND ${t.checkoutGeneration} IS NOT NULL AND
        ((${t.hostOperationId} IS NOT NULL AND ${t.settledOperationDigest} IS NULL)
         OR (${t.state} IN ('committed','noop','stale','failed') AND ${t.hostOperationId} IS NULL
             AND ${t.settledOperationDigest} IS NOT NULL))))
  )) IS TRUE))
      AND (${t.checkoutGeneration} IS NULL OR ${t.checkoutGeneration}>0)
      AND (${t.settledOperationDigest} IS NULL OR ${t.settledOperationDigest} ~ '^[a-f0-9]{64}$')`,
    ),
    unique("project_config_persist_identity_uq").on(
      t.id,
      t.projectId,
      t.actorUserId,
    ),
    uniqueIndex("project_config_persist_active_repo_uq")
      .on(t.repositoryKey)
      .where(
        sql`${t.state} IN ('preparing', 'prepared', 'publishing', 'recovery_required')`,
      ),
    index("project_config_persist_project_created_idx").on(
      t.projectId,
      t.createdAt,
    ),
    index("project_config_persist_recovery_idx").on(t.state, t.id),
    check(
      "project_config_persist_cleanup_check",
      sql`
      ${t.cleanupState} IN ('pending','complete','retained')
      AND (${t.cleanupState} = 'pending' OR ${t.cleanupCheckedAt} IS NOT NULL)
      AND (${t.cleanupState} <> 'retained' OR ${t.cleanupReason} IS NOT NULL)
      AND (${t.cleanupReason} IS NULL OR ${t.cleanupReason} IN ('unexpected_private_content','cleanup_failed','operation_busy','recovery_required','authority_changed'))`,
    ),
    check(
      "project_config_persist_state_check",
      sql`${t.state} IN ('previewed','preparing','prepared','publishing','committed','noop','stale','failed','recovery_required')`,
    ),
    check(
      "project_config_persist_digest_check",
      sql`${t.snapshotDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "project_config_persist_receipt_check",
      sql`
      (${t.state} NOT IN ('preparing','prepared','publishing','committed','recovery_required') OR ${t.acceptedAt} IS NOT NULL)
      AND (${t.state} NOT IN ('prepared','publishing','committed') OR ${t.preparedSha} IS NOT NULL)
      AND (${t.state} <> 'committed' OR (${t.committedSha} IS NOT NULL AND ${t.completedAt} IS NOT NULL))
      AND (${t.state} NOT IN ('noop','stale','failed') OR ${t.completedAt} IS NOT NULL)
      AND (${t.state} NOT IN ('stale','failed','recovery_required') OR ${t.errorReason} IS NOT NULL)`,
    ),
  ],
);

export const projectConfigPushIntents = pgTable(
  "project_config_push_intents",
  {
    ...hostOperationColumns(),
    id: text("id").primaryKey(),
    operationId: text("operation_id").notNull(),
    projectId: text("project_id").notNull(),
    actorUserId: text("actor_user_id").notNull(),
    state: text("state", { enum: CONFIG_PUSH_STATES })
      .notNull()
      .default("previewed"),
    snapshot: jsonb("snapshot")
      .$type<ConfigPushSnapshot | ManagedPushSnapshot>()
      .notNull(),
    snapshotDigest: text("snapshot_digest").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }),
    ownerToken: text("owner_token"),
    ownerProcessId: integer("owner_process_id"),
    processGroup: integer("process_group"),
    completedAt: timestamp("completed_at", { withTimezone: true }),
    errorReason: text("error_reason"),
    cleanupState: text("cleanup_state", {
      enum: ["pending", "complete", "retained"],
    })
      .notNull()
      .default("pending"),
    cleanupCheckedAt: timestamp("cleanup_checked_at", { withTimezone: true }),
    cleanupReason: text("cleanup_reason", {
      enum: [
        "unexpected_private_content",
        "cleanup_failed",
        "operation_busy",
        "recovery_required",
        "authority_changed",
      ],
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("config_push_host_operation")
      .on(t.hostOperationId)
      .where(sql`${t.hostOperationId} IS NOT NULL`),
    check(
      "config_push_host_scope",
      sql`(((
    num_nonnulls(${t.executionHostId},${t.hostStoreId},${t.checkoutGeneration},${t.hostOperationId},${t.settledOperationDigest})=0
    OR (${t.executionHostId} IS NOT NULL AND ${t.hostStoreId} IS NOT NULL AND ${t.ownerProcessId} IS NULL AND (
      (${t.acceptedAt} IS NULL AND ${t.state} IN ('previewed','stale')
        AND ${t.hostOperationId} IS NULL AND ${t.settledOperationDigest} IS NULL AND ${t.checkoutGeneration} IS NOT NULL)
      OR (${t.acceptedAt} IS NOT NULL AND ${t.state}<>'previewed' AND ${t.checkoutGeneration} IS NOT NULL AND
        ((${t.hostOperationId} IS NOT NULL AND ${t.settledOperationDigest} IS NULL)
         OR (${t.state} IN ('succeeded','stale','failed') AND ${t.hostOperationId} IS NULL
             AND ${t.settledOperationDigest} IS NOT NULL))))
  )) IS TRUE))
      AND (${t.checkoutGeneration} IS NULL OR ${t.checkoutGeneration}>0)
      AND (${t.settledOperationDigest} IS NULL OR ${t.settledOperationDigest} ~ '^[a-f0-9]{64}$')`,
    ),
    foreignKey({
      name: "project_config_push_operation_identity_fk",
      columns: [t.operationId, t.projectId, t.actorUserId],
      foreignColumns: [
        projectConfigPersistOperations.id,
        projectConfigPersistOperations.projectId,
        projectConfigPersistOperations.actorUserId,
      ],
    }).onDelete("restrict"),
    uniqueIndex("project_config_push_active_destination_uq")
      .on(t.operationId, sql`(${t.snapshot}->>'destinationFingerprint')`)
      .where(sql`${t.state} IN ('pending', 'unknown')`),
    index("project_config_push_operation_created_idx").on(
      t.operationId,
      t.createdAt,
    ),
    check(
      "project_config_push_cleanup_check",
      sql`
      ${t.cleanupState} IN ('pending','complete','retained')
      AND (${t.cleanupState} = 'pending' OR ${t.cleanupCheckedAt} IS NOT NULL)
      AND (${t.cleanupState} <> 'retained' OR ${t.cleanupReason} IS NOT NULL)
      AND (${t.cleanupReason} IS NULL OR ${t.cleanupReason} IN ('unexpected_private_content','cleanup_failed','operation_busy','recovery_required','authority_changed'))`,
    ),
    check(
      "project_config_push_state_check",
      sql`${t.state} IN ('previewed','pending','succeeded','failed','unknown','stale')`,
    ),
    check(
      "project_config_push_digest_check",
      sql`${t.snapshotDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    check(
      "project_config_push_owner_check",
      sql`(
    (${t.executionHostId} IS NULL AND (${t.processGroup} IS NULL OR ${t.processGroup}>0)
     AND (${t.state} NOT IN ('pending','unknown') OR
       (${t.ownerToken} IS NOT NULL AND ${t.ownerProcessId} IS NOT NULL AND ${t.ownerProcessId}>0)))
    OR (${t.executionHostId} IS NOT NULL AND ${t.ownerProcessId} IS NULL AND ${t.processGroup} IS NULL
      AND (${t.state} NOT IN ('pending','unknown') OR (${t.ownerToken} IS NOT NULL AND ${t.hostOperationId} IS NOT NULL))))`,
    ),
    check(
      "project_config_push_receipt_check",
      sql`
      (${t.state} NOT IN ('pending','succeeded','failed','unknown') OR ${t.acceptedAt} IS NOT NULL)
      AND (${t.state} NOT IN ('succeeded','failed','stale') OR ${t.completedAt} IS NOT NULL)
      AND (${t.state} NOT IN ('failed','unknown','stale') OR ${t.errorReason} IS NOT NULL)`,
    ),
  ],
);

// Fair progress is independent of cleanup leases and execution ownership.
export const operationalCleanupProgress = pgTable(
  "operational_cleanup_progress",
  {
    id: text("id").primaryKey(),
    cursorId: text("cursor_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
);
