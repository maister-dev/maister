import type {
  CompanySpecialistBindingSnapshot,
  CompanyBindingAuthoritySnapshot,
} from "@/lib/agents/company-binding-types";
import type { CompanyFlowBindingSnapshot } from "@/lib/agents/company-flow-binding-types";
import type {
  AgentEventMatchFilters,
  AgentEventMatch,
} from "@/lib/agents/event-match";
import type {
  AgentKind,
  OperationalCompletion,
  AgentTaskQualification,
} from "@/lib/agents/kind";
import type { ProjectSourceReview } from "@/lib/agents/project-source-review-types";
import type { AgentSpecialist } from "@/lib/agents/specialist";
import type { KnowledgeAttribution } from "@/lib/brain/record-types";
import type {
  AgentSelectedSkillPin,
  AgentToolAuthorityOverride,
  NativeSubagentPolicy,
} from "@/lib/agents/capability-controls-schema";
import type { ContextRepoDecl } from "@/lib/context-mounts/types";
import type { DeliveryPolicyOverride } from "@/lib/runs/delivery-policy";
import type { StandInspectionAppointment } from "@/lib/stand-operations/scheduled-inspection-types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  boolean,
  timestamp,
  index,
  check,
  integer,
  unique,
  primaryKey,
  foreignKey,
  uniqueIndex,
  bigint,
} from "drizzle-orm/pg-core";

import { companies } from "./execution-hosts";
import { platformAcpRunners } from "./platform";
import { projects } from "./projects";
import { packageInstalls, flowRevisions } from "./flows-packages";

import { projectSourceReviewShape } from "@/lib/agents/project-source-review-schema";
import { specialistActorShape } from "@/lib/specialist-assignments/schema";

export type AgentWorkspace = "none" | "repo_read" | "worktree";

export type AgentMode = "session" | "subagent";

export type AgentRiskTier = "read_only" | "standard" | "destructive";

export type AgentTriggerKind =
  "manual" | "cron" | "domain_event" | "webhook" | "flow";

export type AgentOrigin = "git" | "authored";

// Per-agent runner-policy recommendation (ADR-106): a simplified projection
// over the rich ExecutionPolicy (lib/runs/execution-policy.ts). `autoApply`
// maps to the B1 permissions + B2 humanGate axes; `onBudgetBreach` is the new
// budget terminal-handling axis. It seeds the per-project agent instance; the
// effective resolution + enforcement land in Phase 5.
export type AgentExecutionPolicyRecommendation = {
  autoApply?: "off" | "permissions" | "full";
  onBudgetBreach?: "escalate" | "terminate" | "terminate_restorable";
};

// ADR-111: a generic agent-config parameter the package declares. Projected
// onto `agents.config_schema`; the per-project instance value lives on
// `agent_project_links.config`; the resolved map is snapshotted onto
// `runs.agent_config` at launch. `values` is meaningful only for `enum`.
export type AgentConfigParam = {
  key: string;
  type: "boolean" | "enum" | "string" | "number";
  default?: boolean | string | number;
  label?: string;
  description?: string;
  values?: string[];
};

// Package-recommended bindings (ADR-089 rework, extended ADR-106): pre-fill the
// attach panel and seed the per-project agent instance defaults.
export type AgentRecommended = {
  runner?: string;
  branch_base?: string;
  cron?: { expr: string; timezone: string };
  events?: string[];
  eventFilters?: AgentEventMatchFilters;
  // ADR-151: prefills a trigger_type='mention' binding row in the attach
  // modal. A recommendation, never an implicit grant — only a project admin
  // saving that row actually makes the agent summonable.
  mention?: boolean;
  executionPolicy?: AgentExecutionPolicyRecommendation;
};

export const agents = pgTable(
  "agents",
  {
    // Package-qualified id `<packageName>:<file-stem>` (ADR-106 re-key) — the
    // definition is `maister-agents/<stem>.md` at the providing package ROOT,
    // so two packages shipping the same stem register as distinct agents.
    id: text("id").primaryKey(),
    // Provenance: the providing package name (= package_installs.name) + the
    // newest registered version. The catalog row is a projection; the
    // per-project EFFECTIVE definition resolves through that project's attached
    // package install's pinned revision at launch (ADR-106; was flowRefId).
    packageName: text("package_name").notNull(),
    versionLabel: text("version_label").notNull(),
    origin: text("origin", { enum: ["git", "authored"] }).notNull(),
    name: text("name").notNull(),
    description: text("description").notNull(),
    // ADR-255 (DAR-01): optional bounded untrusted routing guidance projected
    // from `maister-agents/<stem>.md` (SET/CLEAR symmetric).
    routeWhen: text("route_when"),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    kind: text("kind", { enum: ["code_delivery", "operational"] })
      .$type<AgentKind>()
      .notNull()
      .default("code_delivery"),
    completionContract: jsonb(
      "completion_contract",
    ).$type<OperationalCompletion>(),
    taskQualification:
      jsonb("task_qualification").$type<AgentTaskQualification>(),
    specialist: jsonb("specialist").$type<AgentSpecialist>(),
    workspace: text("workspace", {
      enum: ["none", "repo_read", "worktree"],
    }).notNull(),
    mode: text("mode", { enum: ["session", "subagent"] }).notNull(),
    triggers: jsonb("triggers").$type<AgentTriggerKind[]>().notNull(),
    capabilityProfile:
      jsonb("capability_profile").$type<Record<string, unknown>>(),
    riskTier: text("risk_tier", {
      enum: ["read_only", "standard", "destructive"],
    }).notNull(),
    recommended: jsonb("recommended").$type<AgentRecommended>(),
    // (ADR-111) The declared generic config params, projected from the .md's
    // `config:` block on every resync (SET/CLEAR symmetric: absent → null).
    configSchema: jsonb("config_schema").$type<AgentConfigParam[]>(),
    // (ADR-106) The same-package flow this agent drives (a manifest flow id);
    // null → standalone ACP-session agent. WITH it, launching runs that flow
    // (run_kind='flow') with the agent's .md augmenting every ai_coding node.
    flowRef: text("flow_ref"),
    // (ADR-106) Agent branch base; null → defaults to the project main branch.
    // Seeded from recommended.branch_base, overridable per-instance.
    branchBase: text("branch_base"),
    // `trigger` or a literal branch name; only valid with workspace=repo_read
    // (ADR-090 rework — ephemeral read-only checkout at the resolved ref).
    workspaceRef: text("workspace_ref"),
    sourcePath: text("source_path").notNull(),
    enabled: boolean("enabled").notNull().default(true),
    quarantinedAt: timestamp("quarantined_at", {
      withTimezone: true,
      mode: "date",
    }),
    quarantineReason: text("quarantine_reason"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxPackageName: index("agents_package_name_idx").on(t.packageName),
    specialistCheck: check(
      "agents_specialist_check",
      sql`${t.specialist} IS NULL OR (CASE WHEN jsonb_typeof(${t.specialist})='object' AND jsonb_typeof(${t.specialist}->'responsibilities')='array' AND jsonb_typeof(${t.specialist}->'targetClasses')='array' THEN
        ${t.specialist} ?& ARRAY['responsibilities','targetClasses']
        AND ${t.specialist}-ARRAY['responsibilities','targetClasses']='{}'::jsonb
        AND jsonb_array_length(${t.specialist}->'responsibilities') BETWEEN 1 AND 32
        AND jsonb_array_length(${t.specialist}->'targetClasses') BETWEEN 1 AND 32
        AND NOT jsonb_path_exists(${t.specialist}, '$.*[*] ? (@.type() != "string" || !(@ like_regex "^.{1,255}.?$" flag "s") || !(@ like_regex "[^[:space:]]"))')
        ELSE false END) IS TRUE`,
    ),
    taskQualificationCheck: check(
      "agents_task_qualification_check",
      sql`${t.taskQualification} IS NULL OR (jsonb_typeof(${t.taskQualification})='object' AND ${t.taskQualification}->>'contract'='v1' AND ${t.taskQualification}->>'role' IN ('intake','qualifier') AND ${t.taskQualification}-ARRAY['contract','role']='{}'::jsonb AND ${t.kind}='operational' AND ${t.mode}='session' AND (${t.taskQualification}->>'role'<>'qualifier' OR ${t.workspace}='repo_read' AND ${t.workspaceRef}='task_target')) IS TRUE`,
    ),
    kindCompletionCheck: check(
      "agents_kind_completion_check",
      sql`((${t.kind} = 'code_delivery' AND ${t.completionContract} IS NULL) OR (${t.kind} = 'operational' AND ${t.completionContract} IN ('{"contract":"operational_v1"}'::jsonb,'{"contract":"operational_evidence_v2"}'::jsonb) AND ${t.mode} = 'session' AND ${t.flowRef} IS NULL)) IS TRUE`,
    ),
    routeWhenCheck: check(
      "agents_route_when_check",
      sql`${t.routeWhen} IS NULL OR (char_length(${t.routeWhen}) <= 2000 AND char_length(btrim(${t.routeWhen})) >= 1)`,
    ),
  }),
);

export const agentProjectLinks = pgTable(
  "agent_project_links",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    agentId: text("agent_id")
      .notNull()
      .references(() => agents.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    enabled: boolean("enabled").notNull().default(true),
    runnerOverrideId: text("runner_override_id").references(
      () => platformAcpRunners.id,
      { onDelete: "set null" },
    ),
    // (ADR-106) Per-instance overrides: branch base + the {autoApply,
    // onBudgetBreach} policy. null → fall back to the agent `recommended`
    // (then project/platform default). Effective resolution is Phase 5.
    branchBase: text("branch_base"),
    executionPolicyOverride: jsonb(
      "execution_policy_override",
    ).$type<AgentExecutionPolicyRecommendation>(),
    // (ADR-111) Per-instance config values keyed by the declared param key;
    // null → all declared defaults. Sparse: only keys the operator set. The
    // resolved (defaults ← instance) map is snapshotted onto runs.agent_config.
    config: jsonb("config").$type<Record<string, unknown>>(),
    // ADR-122 (Project Brain): per-link access axes. can_read_brain gates
    // recall; can_write_brain gates retain (separate axis — a read grant NEVER
    // opens retain, the memory-poisoning guard). can_propose_brain = Sub-project C.
    canReadBrain: boolean("can_read_brain").notNull().default(false),
    canWriteBrain: boolean("can_write_brain").notNull().default(false),
    // ADR-152: a SEPARATE store from Brain. Neither can_read_brain nor
    // can_write_brain implies it, and the `agent_memory:write` token scope
    // alone does not authorize a write — both must pass.
    memoryEnabled: boolean("memory_enabled").notNull().default(false),
    memoryWritePolicy: text("memory_write_policy", { enum: ["auto", "review"] })
      .notNull()
      .default("auto"),
    // ADR-156: lets an agent token minted in ANOTHER project act in this one,
    // limited to CROSS_PROJECT_AGENT_SCOPES. The owner's per-project attach
    // confirmation is the consent event, so the grant lives on the attachment
    // rather than in a new table. DEFAULT false = deny-by-default, the honest
    // meaning for every pre-0123 row.
    crossProjectReach: boolean("cross_project_reach").notNull().default(false),
    // ADR-157: read-only sibling repos this attachment's runs may READ. The
    // ATTACHMENT is the config point because a project admin confirms it per
    // project; the definition's `recommended.context_repos` is prefill only,
    // since package slugs are not portable across installations. NULL = none
    // declared (the honest meaning for every pre-0124 row).
    contextRepos: jsonb("context_repos").$type<ContextRepoDecl[]>(),
    promptOverride: text("prompt_override"),
    // ADR-255: explicit opt-in for direct task assignment. Default 'off'.
    // P5 widens DB CHECK to ('off', 'manual', 'automatic'); 'automatic' also
    // requires projects.task_queue_settings.allowAgentAutoLaunch = true.
    taskParticipation: text("task_participation", {
      enum: ["off", "manual", "automatic"],
    })
      .notNull()
      .default("off"),
    // ADR-255 (P2): optional positive integer cap on concurrent project
    // standalone sessions attributed to this attachment; null inherits pool cap.
    maxConcurrentRuns: integer("max_concurrent_runs"),
    // ADR-255 (P4/DAR-01): nullable per-project routing guidance replacement;
    // explicit null restores the effective package definition's `route_when`.
    routeWhenOverride: text("route_when_override"),
    // ADR-255 (P6/DAD-04): sparse explicit package skill pins; null inherits
    // provider skills (preserving omitted=all vs explicit []).
    selectedSkillPins: jsonb("selected_skill_pins").$type<
      AgentSelectedSkillPin[]
    >(),
    // ADR-255 (P6/DAD-06): sparse per-attachment MCP/tool authority tightening
    // within current ceilings; null inherits declared defaults.
    toolAuthorityOverride: jsonb(
      "tool_authority_override",
    ).$type<AgentToolAuthorityOverride>(),
    // ADR-255 (P6/EDGE-DAD-01): native runner subagent control policy;
    // 'forbidden' requires fresh verified runtime evidence before launch/resume.
    nativeSubagentPolicy: text("native_subagent_policy", {
      enum: ["inherited", "allowed", "forbidden"],
    })
      .$type<NativeSubagentPolicy>()
      .notNull()
      .default("inherited"),
    // ADR-255 (P7/DAD-07): sparse per-attachment delivery policy override;
    // null inherits project delivery defaults within mandatory restrictions.
    deliveryPolicyOverride: jsonb(
      "delivery_policy_override",
    ).$type<DeliveryPolicyOverride | null>(),
    // ADR-140: fences full-replacement binding saves so a stale editor cannot
    // erase telemetry or bindings added after it loaded the attachment.
    schedulesRevision: integer("schedules_revision").notNull().default(1),
    linkRevision: integer("link_revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    promptCheck: check(
      "agent_project_links_prompt_check",
      sql`${t.promptOverride} IS NULL OR (length(${t.promptOverride}) <= 65536 AND ${t.promptOverride} ~ '[^[:space:]]')`,
    ),
    linkRevisionCheck: check(
      "agent_project_links_revision_check",
      sql`${t.linkRevision} >= 1`,
    ),
    taskParticipationCheck: check(
      "agent_project_links_task_participation_check",
      sql`${t.taskParticipation} IN ('off', 'manual', 'automatic')`,
    ),
    maxConcurrentRunsCheck: check(
      "agent_project_links_max_concurrent_runs_check",
      sql`${t.maxConcurrentRuns} IS NULL OR ${t.maxConcurrentRuns} >= 1`,
    ),
    routeWhenOverrideCheck: check(
      "agent_project_links_route_when_override_check",
      sql`${t.routeWhenOverride} IS NULL OR (char_length(${t.routeWhenOverride}) <= 2000 AND char_length(btrim(${t.routeWhenOverride})) >= 1)`,
    ),
    selectedSkillPinsCheck: check(
      "agent_project_links_selected_skill_pins_check",
      sql`${t.selectedSkillPins} IS NULL OR jsonb_typeof(${t.selectedSkillPins}) = 'array'`,
    ),
    toolAuthorityCheck: check(
      "agent_project_links_tool_authority_check",
      sql`${t.toolAuthorityOverride} IS NULL OR jsonb_typeof(${t.toolAuthorityOverride}) = 'object'`,
    ),
    nativeSubagentPolicyCheck: check(
      "agent_project_links_native_subagent_policy_check",
      sql`${t.nativeSubagentPolicy} IN ('inherited', 'allowed', 'forbidden')`,
    ),
    deliveryPolicyOverrideCheck: check(
      "agent_project_links_delivery_policy_override_check",
      sql`${t.deliveryPolicyOverride} IS NULL OR jsonb_typeof(${t.deliveryPolicyOverride}) = 'object'`,
    ),
    uniqProjectId: unique("agent_project_links_project_id_uq").on(
      t.projectId,
      t.id,
    ),
    uniqAgentProject: unique("agent_project_links_agent_project_uq").on(
      t.agentId,
      t.projectId,
    ),
    idxProject: index("agent_project_links_project_idx").on(t.projectId),
    memoryWritePolicy: check(
      "agent_project_links_memory_write_policy_check",
      sql`${t.memoryWritePolicy} IN ('auto','review')`,
    ),
  }),
);

export const agentProjectMcpAdditions = pgTable(
  "agent_project_mcp_additions",
  {
    linkId: text("link_id")
      .notNull()
      .references(() => agentProjectLinks.id, { onDelete: "cascade" }),
    refId: text("ref_id").notNull(),
  },
  (t) => ({
    identity: primaryKey({ columns: [t.linkId, t.refId] }),
    refCheck: check(
      "agent_project_mcp_additions_ref_check",
      sql`length(${t.refId}) BETWEEN 1 AND 128 AND ${t.refId} ~ '^[A-Za-z0-9._-]+$' AND ${t.refId} <> '.' AND position('..' IN ${t.refId}) = 0`,
    ),
  }),
);

// M34 (ADR-089) rework of the dead M24 shape: real agents FK (was text
// agent_ref), cron fields claimed atomically by the agent_tick.dispatcher,
// event rows consumed by the agent_triggers outbox consumer. The M24
// scheduler_job_id bridge and desired_state ('continuous' = future Mγ) are
// dropped.
export const agentSchedules = pgTable(
  "agent_schedules",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    agentId: text("agent_id").notNull(),
    projectAgentId: text("project_agent_id").generatedAlwaysAs(
      sql`CASE WHEN project_id IS NOT NULL THEN agent_id ELSE NULL END`,
    ),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    companyId: text("company_id"),
    companySpecialistBindingId: text("company_specialist_binding_id"),
    companyFlowBindingId: text("company_flow_binding_id"),
    companyConfigRevision: integer("company_config_revision"),
    createdBy: text("created_by"),
    creationKey: text("creation_key"),
    creationDigest: text("creation_digest"),
    projectSourceReview: jsonb(
      "project_source_review",
    ).$type<ProjectSourceReview>(),
    installationReview: jsonb("installation_review"),
    // ADR-151: `mention` rows carry no cron and no event_match — both shape
    // CHECKs are `<>`-guarded, and the column itself has no value CHECK, so
    // the third value needed no migration.
    triggerType: text("trigger_type", {
      enum: ["cron", "event", "mention"],
    }).notNull(),
    standInspection:
      jsonb("stand_inspection").$type<StandInspectionAppointment>(),
    requestAtLaunch: text("request_at_launch"),
    cronExpr: text("cron_expr"),
    timezone: text("timezone"),
    nextFireAt: timestamp("next_fire_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastFiredAt: timestamp("last_fired_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastAttemptAt: timestamp("last_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastAttemptFence: integer("last_attempt_fence"),
    lastOutcome: text("last_outcome", {
      enum: [
        "launched",
        "queued",
        "refused",
        "deduplicated",
        "suppressed",
        "failed",
      ],
    }),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    // The run link is intentionally an audit pointer. The owning Run keeps the
    // actual nullable FK to this binding, avoiding a circular schema initializer.
    lastRunId: text("last_run_id"),
    eventMatch: jsonb("event_match").$type<AgentEventMatch>(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    projectAgent: foreignKey({
      name: "agent_schedules_project_agent_fk",
      columns: [t.projectAgentId],
      foreignColumns: [agents.id],
    }).onDelete("cascade"),
    company: foreignKey({
      name: "agent_schedules_company_fk",
      columns: [t.companyId],
      foreignColumns: [companies.id],
    }).onDelete("restrict"),
    companySpecialist: foreignKey({
      name: "agent_schedules_company_specialist_fk",
      columns: [t.companySpecialistBindingId],
      foreignColumns: [companySpecialistBindings.id],
    }).onDelete("restrict"),
    companyFlow: foreignKey({
      name: "agent_schedules_company_flow_fk",
      columns: [t.companyFlowBindingId],
      foreignColumns: [companyFlowBindings.id],
    }).onDelete("restrict"),
    owner: check(
      "agent_schedules_owner_check",
      sql`((${t.projectId} IS NOT NULL AND ${t.companyId} IS NULL AND ${t.companySpecialistBindingId} IS NULL AND ${t.companyFlowBindingId} IS NULL AND ${t.companyConfigRevision} IS NULL AND ${t.createdBy} IS NULL AND ${t.creationKey} IS NULL AND ${t.creationDigest} IS NULL) OR (${t.projectId} IS NULL AND ${t.companyId} IS NOT NULL AND ${t.companySpecialistBindingId} IS NOT NULL AND ${t.companyConfigRevision}>0 AND char_length(${t.createdBy}) BETWEEN 1 AND 192 AND ${t.creationKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.creationDigest} ~ '^[a-f0-9]{64}$' AND ${t.triggerType} IN ('cron','event'))) IS TRUE`,
    ),
    projectSourceReviewShape: check(
      "agent_schedules_project_review_check",
      sql`(${t.projectSourceReview} IS NULL OR (${t.projectId} IS NOT NULL AND ${t.companyId} IS NULL AND ${t.triggerType} IN ('cron','event') AND (${t.projectSourceReview}->'schemaVersion'<>'2'::jsonb OR ${t.triggerType}='event') AND ${projectSourceReviewShape(sql`${t.projectSourceReview}`)})) IS TRUE`,
    ),
    companyCreation: uniqueIndex("agent_schedules_company_creation_uq")
      .on(t.companyId, t.createdBy, t.creationKey)
      .where(sql`${t.companyId} IS NOT NULL`),
    companyAgent: index("agent_schedules_company_agent_idx").on(
      t.companyId,
      t.agentId,
      t.id,
    ),
    projectDue: index("agent_schedules_project_due_idx")
      .on(t.nextFireAt, t.id)
      .where(
        sql`${t.projectId} IS NOT NULL AND ${t.triggerType}='cron' AND ${t.enabled}=true`,
      ),
    companyDue: index("agent_schedules_company_due_idx")
      .on(t.companyId, t.nextFireAt, t.id)
      .where(
        sql`${t.companyId} IS NOT NULL AND ${t.triggerType}='cron' AND ${t.enabled}=true`,
      ),
    requestShape: check(
      "agent_schedules_request_shape",
      sql`${t.requestAtLaunch} IS NULL OR (${t.triggerType} = 'cron' AND char_length(${t.requestAtLaunch}) BETWEEN 1 AND 8000)`,
    ),
    idxProjectAgent: index("agent_schedules_project_agent_idx").on(
      t.projectId,
      t.agentId,
    ),
    idxDueCron: index("agent_schedules_due_cron_idx").on(
      t.triggerType,
      t.enabled,
      t.nextFireAt,
    ),
    cronShapeCheck: check(
      "agent_schedules_cron_shape_check",
      sql`(${t.triggerType} <> 'cron') OR (${t.cronExpr} IS NOT NULL AND ${t.timezone} IS NOT NULL AND ${t.nextFireAt} IS NOT NULL)`,
    ),
    eventShapeCheck: check(
      "agent_schedules_event_shape_check",
      sql`(${t.triggerType} <> 'event') OR (${t.eventMatch} IS NOT NULL AND jsonb_typeof(${t.eventMatch}) = 'object' AND (NOT (${t.eventMatch} ? 'filters') OR (jsonb_typeof(${t.eventMatch}->'filters') = 'object' AND ${t.eventMatch}->'filters' <> '{}'::jsonb)))`,
    ),
  }),
);

// ADR-248. These identifiers survive token rotation, source removal and effect retention.
export const agentEventClaims = pgTable(
  "agent_event_claims",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sourceAgentId: text("source_agent_id").notNull(),
    triggerSource: text("trigger_source", {
      enum: ["domain_event", "webhook"],
    }).notNull(),
    issuerKind: text("issuer_kind", { enum: ["native", "S", "U"] }).notNull(),
    issuerKey: text("issuer_key").notNull(),
    issuerTokenId: text("issuer_token_id"),
    externalEventId: bigint("external_event_id", { mode: "number" }).notNull(),
    payloadDigest: text("payload_digest").notNull(),
    taskId: text("task_id"),
    runId: text("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    identity: unique("agent_event_claim_identity").on(
      t.projectId,
      t.sourceAgentId,
      t.triggerSource,
      t.issuerKey,
      t.externalEventId,
    ),
    shape: check(
      "agent_event_claim_shape",
      sql`${t.externalEventId} > 0 AND ${t.payloadDigest} ~ '^[0-9a-f]{64}$' AND
      ((${t.triggerSource}='domain_event' AND ${t.issuerKind}='native' AND ${t.issuerKey}='domain_events' AND ${t.issuerTokenId} IS NULL)
       OR (${t.triggerSource}='webhook' AND ${t.issuerKind} IN ('S','U') AND ${t.issuerTokenId} IS NOT NULL
        AND ${t.issuerKey}=${t.issuerTokenId} AND length(${t.issuerKey})>0))`,
    ),
  }),
);

export const agentEventQuarantine = pgTable(
  "agent_event_quarantine",
  {
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sourceAgentId: text("source_agent_id").notNull(),
    externalEventId: bigint("external_event_id", { mode: "number" }).notNull(),
    triggerSource: text("trigger_source", {
      enum: ["domain_event", "webhook", "*"],
    }).notNull(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [
        t.projectId,
        t.sourceAgentId,
        t.externalEventId,
        t.triggerSource,
      ],
    }),
    source: check(
      "agent_event_quarantine_source",
      sql`${t.triggerSource} IN ('domain_event','webhook','*')`,
    ),
  }),
);

export type AgentRow = typeof agents.$inferSelect;

export type AgentInsert = typeof agents.$inferInsert;

export type AgentProjectLinkRow = typeof agentProjectLinks.$inferSelect;

export type AgentScheduleRow = typeof agentSchedules.$inferSelect;

export const companySpecialistBindings = pgTable(
  "company_specialist_bindings",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "restrict" }),
    agentId: text("agent_id").notNull(),
    packageInstallId: text("package_install_id"),
    revision: integer("revision").notNull().default(1),
    enabled: boolean("enabled").notNull().default(false),
    detachedAt: timestamp("detached_at", { withTimezone: true, mode: "date" }),
    createdBy: text("created_by").notNull(),
    creationKey: text("creation_key").notNull(),
    creationDigest: text("creation_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    identity: check(
      "company_specialist_bindings_identity_check",
      sql`char_length(${t.agentId}) BETWEEN 1 AND 192 AND ${t.agentId} ~ '^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$' AND char_length(${t.createdBy}) BETWEEN 1 AND 192`,
    ),
    revision: check(
      "company_specialist_bindings_revision_check",
      sql`${t.revision}>0`,
    ),
    lifecycle: check(
      "company_specialist_bindings_lifecycle_check",
      sql`(${t.detachedAt} IS NULL AND ${t.packageInstallId} IS NOT NULL) OR (${t.detachedAt} IS NOT NULL AND ${t.packageInstallId} IS NULL AND ${t.enabled}=false)`,
    ),
    creation: check(
      "company_specialist_bindings_creation_check",
      sql`${t.creationKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.creationDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    liveRole: uniqueIndex("company_specialist_bindings_live_role_uq")
      .on(t.companyId, t.agentId)
      .where(sql`${t.detachedAt} IS NULL`),
    creationReceipt: unique("company_specialist_bindings_creation_uq").on(
      t.companyId,
      t.createdBy,
      t.creationKey,
    ),
    package: foreignKey({
      name: "company_specialist_bindings_package_fk",
      columns: [t.packageInstallId],
      foreignColumns: [packageInstalls.id],
    }).onDelete("restrict"),
    companyPage: index("company_specialist_bindings_company_idx").on(
      t.companyId,
      t.agentId,
      t.id,
    ),
    currentPin: index("company_specialist_bindings_package_idx").on(
      t.packageInstallId,
      t.id,
    ),
  }),
);

export const companySpecialistBindingRevisions = pgTable(
  "company_specialist_binding_revisions",
  {
    bindingId: text("binding_id").notNull(),
    revision: integer("revision").notNull(),
    snapshot: jsonb("snapshot")
      .$type<CompanySpecialistBindingSnapshot>()
      .notNull(),
    authoritySnapshot: jsonb("authority_snapshot")
      .$type<CompanyBindingAuthoritySnapshot>()
      .notNull(),
    actor: jsonb("actor").$type<KnowledgeAttribution>().notNull(),
    requestActorId: text("request_actor_id").notNull(),
    operation: text("operation")
      .$type<"created" | "updated" | "detached">()
      .notNull(),
    requestKey: text("request_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    snapshotDigest: text("snapshot_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.bindingId, t.revision] }),
    binding: foreignKey({
      name: "company_specialist_binding_revisions_head_fk",
      columns: [t.bindingId],
      foreignColumns: [companySpecialistBindings.id],
    }).onDelete("restrict"),
    version: check(
      "company_specialist_binding_revisions_version_check",
      sql`${t.revision}>0 AND ${t.operation} IN ('created','updated','detached')`,
    ),
    actor: check(
      "company_specialist_binding_revisions_actor_check",
      sql`${specialistActorShape(t.actor)} AND (${t.actor}->>'kind'='user' AND ${t.actor}->>'id'=${t.requestActorId} AND ${t.actor}->'runId'='null'::jsonb AND ${t.actor}->'attemptId'='null'::jsonb AND char_length(${t.requestActorId}) BETWEEN 1 AND 192) IS TRUE`,
    ),
    receipt: check(
      "company_specialist_binding_revisions_receipt_check",
      sql`${t.requestKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.snapshotDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    snapshot: check(
      "company_specialist_binding_revisions_snapshot_check",
      sql`(jsonb_typeof(${t.snapshot})='object' AND ${t.snapshot}->'schemaVersion'='1'::jsonb AND jsonb_typeof(${t.snapshot}->'definition')='object' AND jsonb_typeof(${t.snapshot}->'configuration')='object' AND jsonb_typeof(${t.snapshot}->'effectiveConfiguration')='object' AND jsonb_typeof(${t.snapshot}->'grantActions')='array' AND jsonb_typeof(${t.snapshot}->'executionPolicy')='object' AND pg_column_size(${t.snapshot})<=2097152 AND jsonb_typeof(${t.authoritySnapshot})='object' AND ${t.authoritySnapshot}->'schemaVersion'='1'::jsonb AND ${t.authoritySnapshot}->'actor'=${t.actor} AND jsonb_typeof(${t.authoritySnapshot}->'witness')='object' AND pg_column_size(${t.authoritySnapshot})<=32768) IS TRUE`,
    ),
    request: unique("company_specialist_binding_revisions_request_uq").on(
      t.bindingId,
      t.requestActorId,
      t.requestKey,
    ),
  }),
);

export const companyFlowBindings = pgTable(
  "company_flow_bindings",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "restrict" }),
    flowRefId: text("flow_ref_id").notNull(),
    flowRevisionId: text("flow_revision_id"),
    packageInstallId: text("package_install_id"),
    specialistBindingId: text("specialist_binding_id"),
    revision: integer("revision").notNull().default(1),
    enabled: boolean("enabled").notNull().default(false),
    detachedAt: timestamp("detached_at", { withTimezone: true, mode: "date" }),
    createdBy: text("created_by").notNull(),
    creationKey: text("creation_key").notNull(),
    creationDigest: text("creation_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    identity: check(
      "company_flow_bindings_identity_check",
      sql`char_length(${t.flowRefId}) BETWEEN 1 AND 128 AND char_length(${t.createdBy}) BETWEEN 1 AND 192 AND ${t.revision}>0`,
    ),
    lifecycle: check(
      "company_flow_bindings_lifecycle_check",
      sql`(${t.detachedAt} IS NULL AND ${t.flowRevisionId} IS NOT NULL AND ${t.packageInstallId} IS NOT NULL AND ${t.specialistBindingId} IS NOT NULL) OR (${t.detachedAt} IS NOT NULL AND ${t.flowRevisionId} IS NULL AND ${t.packageInstallId} IS NULL AND ${t.specialistBindingId} IS NULL AND ${t.enabled}=false)`,
    ),
    creation: check(
      "company_flow_bindings_creation_check",
      sql`${t.creationKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.creationDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    liveFlow: uniqueIndex("company_flow_bindings_live_flow_uq")
      .on(t.companyId, t.flowRefId)
      .where(sql`${t.detachedAt} IS NULL`),
    creationReceipt: unique("company_flow_bindings_creation_uq").on(
      t.companyId,
      t.createdBy,
      t.creationKey,
    ),
    companyPage: index("company_flow_bindings_company_idx").on(
      t.companyId,
      t.flowRefId,
      t.id,
    ),
    currentFlow: foreignKey({
      name: "company_flow_bindings_flow_fk",
      columns: [t.flowRevisionId],
      foreignColumns: [flowRevisions.id],
    }).onDelete("restrict"),
    currentPackage: foreignKey({
      name: "company_flow_bindings_package_fk",
      columns: [t.packageInstallId],
      foreignColumns: [packageInstalls.id],
    }).onDelete("restrict"),
    currentSpecialist: foreignKey({
      name: "company_flow_bindings_specialist_fk",
      columns: [t.specialistBindingId],
      foreignColumns: [companySpecialistBindings.id],
    }).onDelete("restrict"),
    flowPin: index("company_flow_bindings_flow_idx").on(t.flowRevisionId),
    packagePin: index("company_flow_bindings_package_idx").on(
      t.packageInstallId,
    ),
    rolePin: index("company_flow_bindings_specialist_idx").on(
      t.specialistBindingId,
    ),
  }),
);

export const companyFlowBindingRevisions = pgTable(
  "company_flow_binding_revisions",
  {
    bindingId: text("binding_id").notNull(),
    revision: integer("revision").notNull(),
    snapshot: jsonb("snapshot").$type<CompanyFlowBindingSnapshot>().notNull(),
    authoritySnapshot: jsonb("authority_snapshot")
      .$type<CompanyBindingAuthoritySnapshot>()
      .notNull(),
    requestActorId: text("request_actor_id").notNull(),
    operation: text("operation")
      .$type<"created" | "updated" | "detached">()
      .notNull(),
    requestKey: text("request_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    snapshotDigest: text("snapshot_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.bindingId, t.revision] }),
    binding: foreignKey({
      name: "company_flow_binding_revisions_head_fk",
      columns: [t.bindingId],
      foreignColumns: [companyFlowBindings.id],
    }).onDelete("restrict"),
    version: check(
      "company_flow_binding_revisions_version_check",
      sql`${t.revision}>0 AND ${t.operation} IN ('created','updated','detached')`,
    ),
    receipt: check(
      "company_flow_binding_revisions_receipt_check",
      sql`char_length(${t.requestActorId}) BETWEEN 1 AND 192 AND ${t.requestKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.snapshotDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    snapshot: check(
      "company_flow_binding_revisions_snapshot_check",
      sql`(jsonb_typeof(${t.snapshot})='object' AND ${t.snapshot}->'schemaVersion'='1'::jsonb AND jsonb_typeof(${t.snapshot}->'manifest')='object' AND jsonb_typeof(${t.snapshot}->'specialist')='object' AND jsonb_typeof(${t.snapshot}->'roleMappings')='object' AND ${t.snapshot}->'execution'='{"workspace":"none","completion":"result"}'::jsonb AND pg_column_size(${t.snapshot})<=4194304 AND jsonb_typeof(${t.authoritySnapshot})='object' AND ${t.authoritySnapshot}->'schemaVersion'='1'::jsonb AND ${t.authoritySnapshot}->'actor'->>'kind'='user' AND ${t.authoritySnapshot}->'actor'->>'id'=${t.requestActorId} AND ${t.authoritySnapshot}->'actor'->'runId'='null'::jsonb AND ${t.authoritySnapshot}->'actor'->'attemptId'='null'::jsonb AND pg_column_size(${t.authoritySnapshot})<=32768) IS TRUE`,
    ),
    request: unique("company_flow_binding_revisions_request_uq").on(
      t.bindingId,
      t.requestActorId,
      t.requestKey,
    ),
  }),
);
