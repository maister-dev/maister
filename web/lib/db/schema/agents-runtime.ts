import type {
  AgentIncidentScopeKind,
  AgentIncidentChannel,
} from "@/lib/agents/activity-types";
import type { OperationalFailureDiagnostic } from "@/lib/agents/operational-diagnostics";
import type {
  AgentRetryRecipe,
  AgentRetryAllocation,
} from "@/lib/agents/retry-types";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type {
  AgentTriggerBindingSnapshot,
  AgentTriggerAttemptOutcome,
} from "@/lib/agents/trigger-attempt-types";
import type { ProjectSourceHandoff } from "@/lib/specialist-assignments/project-source-types";
import type { StandInspectionAppointment } from "@/lib/stand-operations/scheduled-inspection-types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  integer,
  bigint,
  type AnyPgColumn,
  timestamp,
  foreignKey,
  index,
  check,
  unique,
  uniqueIndex,
  primaryKey,
} from "drizzle-orm/pg-core";

import { inLiteralList } from "./shared";
import { users } from "./auth";
import { companies } from "./execution-hosts";
import { projects } from "./projects";
import {
  agentEventClaims,
  companySpecialistBindingRevisions,
} from "./agents-catalog";
import { runs, executionAssignments } from "./runs-core";

import { agentRetryRecipeScopeShape } from "@/lib/agents/retry-scope-schema";
import { scheduledRequestShape } from "@/lib/agents/scheduled-request-schema";
import { triggerBindingScopeShape } from "@/lib/agents/trigger-scope-schema";
import { projectSourceHandoffShape } from "@/lib/specialist-assignments/project-source-handoff-schema";

export const agentTriggerAttempts = pgTable(
  "agent_trigger_attempts",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    companyId: text("company_id"),
    sourceAgentId: text("source_agent_id").notNull(),
    scheduleId: text("schedule_id").notNull(),
    bindingSnapshot: jsonb("binding_snapshot")
      .$type<AgentTriggerBindingSnapshot>()
      .notNull(),
    specialistAssignment: jsonb(
      "specialist_assignment",
    ).$type<ProjectSourceHandoff>(),
    scheduledRequestSnapshot: jsonb(
      "scheduled_request_snapshot",
    ).$type<ScheduledAgentRequestSnapshot>(),
    standInspection:
      jsonb("stand_inspection").$type<StandInspectionAppointment>(),
    fence: integer("fence").notNull(),
    deliveryKey: text("delivery_key").notNull(),
    triggerSource: text("trigger_source", {
      enum: ["cron", "domain_event"],
    }).notNull(),
    triggerEventId: bigint("trigger_event_id", { mode: "number" }),
    agentEventClaimId: text("agent_event_claim_id").references(
      () => agentEventClaims.id,
      { onDelete: "no action" },
    ),
    provenance: text("provenance", { enum: ["claim", "legacy_latest"] })
      .notNull()
      .default("claim"),
    reservedRunId: text("reserved_run_id").notNull(),
    runId: text("run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    originalRunId: text("original_run_id"),
    claimedAt: timestamp("claimed_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "date" }),
    outcome: text("outcome").$type<AgentTriggerAttemptOutcome>(),
    reasonCode: text("reason_code"),
    scopeKey: text("scope_key").notNull().default("unknown"),
  },
  (t) => ({
    company: foreignKey({
      name: "agent_trigger_attempts_company_fk",
      columns: [t.companyId],
      foreignColumns: [companies.id],
    }).onDelete("restrict"),
    claimIndex: index("agent_trigger_attempt_claim_idx").on(
      t.agentEventClaimId,
    ),
    companyHistory: index("agent_trigger_attempt_company_history_idx")
      .on(t.companyId, t.sourceAgentId, t.claimedAt.desc(), t.id.desc())
      .where(sql`${t.companyId} IS NOT NULL`),
    projectDue: index("agent_trigger_attempt_project_due_idx")
      .on(t.dueAt, t.id)
      .where(
        sql`${t.projectId} IS NOT NULL AND (${t.outcome} IS NULL OR ${t.outcome}='unknown')`,
      ),
    companyDue: index("agent_trigger_attempt_company_due_idx")
      .on(t.companyId, t.dueAt, t.id)
      .where(
        sql`${t.companyId} IS NOT NULL AND (${t.outcome} IS NULL OR ${t.outcome}='unknown')`,
      ),
    specialistAssignmentLookup: index("agent_trigger_attempt_assignment_idx")
      .on(sql`(${t.specialistAssignment}->'assignment'->>'id')`)
      .where(sql`${t.specialistAssignment} IS NOT NULL`),
    specialistAssignment: check(
      "agent_trigger_attempts_specialist_assignment_shape",
      projectSourceHandoffShape(t.specialistAssignment),
    ),
    requestShape: check(
      "agent_trigger_attempts_scheduled_request_shape",
      sql`${scheduledRequestShape(t.scheduledRequestSnapshot)} AND (${t.scheduledRequestSnapshot} IS NULL OR (${t.triggerSource} = 'cron' AND ${t.scheduledRequestSnapshot}->>'scheduleId' = ${t.scheduleId} AND ${t.scheduledRequestSnapshot}->>'triggerAttemptId' = ${t.id})) IS TRUE`,
    ),
    delivery: unique("agent_trigger_attempt_delivery_uq").on(
      t.scheduleId,
      t.deliveryKey,
    ),
    fence: unique("agent_trigger_attempt_fence_uq").on(t.scheduleId, t.fence),
    reserved: unique("agent_trigger_attempt_reserved_run_uq").on(
      t.reservedRunId,
    ),
    history: index("agent_trigger_attempt_history_idx").on(
      t.projectId,
      t.sourceAgentId,
      t.claimedAt.desc(),
      t.id.desc(),
    ),
    due: index("agent_trigger_attempt_due_idx")
      .on(t.dueAt)
      .where(sql`${t.outcome} IS NULL OR ${t.outcome} = 'unknown'`),
    shape: check(
      "agent_trigger_attempt_shape_check",
      sql`(${t.fence} > 0 AND ${t.triggerSource} IN ('cron','domain_event') AND ${t.provenance} IN ('claim','legacy_latest') AND jsonb_typeof(${t.bindingSnapshot}) = 'object' AND ${triggerBindingScopeShape(t.bindingSnapshot, t.projectId, t.companyId)} AND ${t.bindingSnapshot}->>'scheduleId' = ${t.scheduleId} AND ((${t.settledAt} IS NULL AND ${t.outcome} IS NULL) OR (${t.settledAt} IS NOT NULL AND ${t.outcome} IN ('launched','queued','refused','deduplicated','suppressed','failed','unknown'))) AND (${t.runId} IS NULL OR ${t.originalRunId} = ${t.runId})) IS TRUE`,
    ),
  }),
);

export const AGENT_PREPARATION_PHASES = [
  "claimed",
  "checkout_ready",
  "baseline_ready",
  "materialized",
  "handed_off",
  "fenced",
  "failed",
  "cancelled",
] as const;

export const agentPreparationOperations = pgTable(
  "agent_preparation_operations",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => executionAssignments.id, { onDelete: "restrict" }),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    resourceId: text("resource_id").notNull(),
    incarnation: text("incarnation").notNull(),
    resolvedCommit: text("resolved_commit"),
    phase: text("phase", { enum: AGENT_PREPARATION_PHASES }).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    generation: integer("generation"),
    turnId: text("turn_id"),
    failure: jsonb("failure").$type<OperationalFailureDiagnostic>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    activeResource: uniqueIndex("agent_preparation_active_resource_uq")
      .on(t.resourceId)
      .where(
        sql`${t.phase} IN ('claimed','checkout_ready','baseline_ready','materialized')`,
      ),
    runHistory: index("agent_preparation_run_idx").on(t.runId, t.createdAt),
    phaseCheck: check(
      "agent_preparation_phase_check",
      inLiteralList(t.phase, AGENT_PREPARATION_PHASES),
    ),
    shapeCheck: check(
      "agent_preparation_shape_check",
      sql`(${t.assignmentEpoch} > 0 AND length(${t.resourceId}) = 64 AND ${t.resourceId} ~ '^[0-9a-f]{64}$' AND length(${t.incarnation}) BETWEEN 1 AND 256 AND (${t.resolvedCommit} IS NULL OR ${t.resolvedCommit} ~ '^[0-9a-f]{40,64}$') AND (${t.generation} IS NULL OR ${t.generation} >= 0) AND ((${t.phase} IN ('claimed','checkout_ready','baseline_ready','materialized')) = (${t.leaseExpiresAt} IS NOT NULL)) AND (${t.phase} NOT IN ('baseline_ready','materialized','handed_off') OR ${t.generation} IS NOT NULL) AND (${t.phase} <> 'handed_off' OR ${t.turnId} IS NOT NULL)) IS TRUE`,
    ),
  }),
);

export const AGENT_CONTINUATION_STATES = [
  "eligible",
  "claimed",
  "backoff",
  "settlement",
  "attention",
  "closed",
] as const;

export const agentContinuationEpisodes = pgTable(
  "agent_continuation_episodes",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    logicalKey: text("logical_key").notNull(),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => executionAssignments.id, { onDelete: "restrict" }),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    preparationId: text("preparation_id").references(
      () => agentPreparationOperations.id,
      { onDelete: "restrict" },
    ),
    state: text("state", { enum: AGENT_CONTINUATION_STATES }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    firstFailureAt: timestamp("first_failure_at", {
      withTimezone: true,
      mode: "date",
    }),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }),
    claimToken: text("claim_token"),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    failure: jsonb("failure").$type<{
      code: string;
      reason: string;
      reasons?: string[];
      infrastructureFailure?: OperationalFailureDiagnostic;
      blockedReason?: string;
      blockedAssignmentId?: string;
      dispatch?: {
        assignmentId: string;
        turnId: string;
        hostSessionId: string;
      };
    }>(),
    settlementAttempts: integer("settlement_attempts").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    identity: primaryKey({ columns: [t.runId, t.logicalKey] }),
    oneOpen: uniqueIndex("agent_continuation_open_run_uq")
      .on(t.runId)
      .where(sql`${t.state} <> 'closed'`),
    due: index("agent_continuation_due_idx")
      .on(t.dueAt, t.runId)
      .where(sql`${t.state} IN ('backoff','settlement')`),
    stateCheck: check(
      "agent_continuation_state_check",
      inLiteralList(t.state, AGENT_CONTINUATION_STATES),
    ),
    shapeCheck: check(
      "agent_continuation_shape_check",
      sql`(length(${t.logicalKey}) BETWEEN 1 AND 256
        AND ${t.assignmentEpoch} > 0
        AND ${t.attempts} BETWEEN 0 AND 5
        AND ${t.settlementAttempts} BETWEEN 0 AND 5
        AND ((${t.claimToken} IS NULL) = (${t.claimExpiresAt} IS NULL))
        AND (${t.state} <> 'claimed' OR ${t.claimToken} IS NOT NULL)
        AND (${t.state} IN ('claimed','settlement') OR ${t.claimToken} IS NULL)
        AND ((${t.state} IN ('backoff','settlement')) = (${t.dueAt} IS NOT NULL))
        AND (${t.state} NOT IN ('backoff','settlement','attention') OR ${t.failure} IS NOT NULL)
        AND (${t.failure} IS NULL OR (
          jsonb_typeof(${t.failure}) = 'object'
          AND ${t.failure}->>'code' ~ '^[A-Z_]{1,64}$'
          AND ${t.failure}->>'reason' ~ '^[a-z_]{1,128}$'
          AND pg_column_size(${t.failure}) <= 4096
        ) IS TRUE)) IS TRUE`,
    ),
  }),
);

export type AgentContinuationEpisode =
  typeof agentContinuationEpisodes.$inferSelect;

export const agentIncidentEpisodes = pgTable(
  "agent_incident_episodes",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    sourceAgentId: text("source_agent_id").notNull(),
    scopeKey: text("scope_key").notNull(),
    scopeKind: text("scope_kind").$type<AgentIncidentScopeKind>().notNull(),
    fingerprint: text("fingerprint").notNull(),
    reasonCode: text("reason_code").notNull(),
    state: text("state", { enum: ["open", "resolved"] })
      .notNull()
      .default("open"),
    attentionRevision: integer("attention_revision").notNull().default(1),
    contentRevision: integer("content_revision").notNull().default(1),
    firstAt: timestamp("first_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    lastAt: timestamp("last_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
    recoveryRunId: text("recovery_run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
  },
  (t) => ({
    openCause: uniqueIndex("agent_incident_open_cause_uq")
      .on(t.projectId, t.sourceAgentId, t.scopeKey, t.fingerprint)
      .where(sql`${t.state} = 'open'`),
    agentIndex: index("agent_incident_agent_idx").on(
      t.projectId,
      t.sourceAgentId,
      t.lastAt.desc(),
      t.id,
    ),
    stateCheck: check(
      "agent_incident_state_check",
      sql`${t.state} IN ('open','resolved') AND ${t.scopeKind} IN ('business','infrastructure','unknown') AND ${t.attentionRevision} > 0 AND ${t.contentRevision} > 0 AND ${t.lastAt} >= ${t.firstAt} AND ((${t.state} = 'open' AND ${t.resolvedAt} IS NULL) OR (${t.state} = 'resolved' AND ${t.resolvedAt} IS NOT NULL))`,
    ),
  }),
);

export const agentIncidentOccurrences = pgTable(
  "agent_incident_occurrences",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    episodeId: text("episode_id")
      .notNull()
      .references(() => agentIncidentEpisodes.id, { onDelete: "cascade" }),
    sourceFactKey: text("source_fact_key").notNull(),
    fingerprint: text("fingerprint").notNull(),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    originalRunId: text("original_run_id"),
    channel: text("channel").$type<AgentIncidentChannel>().notNull(),
    observedAt: timestamp("observed_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    reasonCode: text("reason_code"),
    sourceResolvedAt: timestamp("source_resolved_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    sourceFact: unique("agent_incident_occurrence_fact_uq").on(
      t.sourceFactKey,
      t.fingerprint,
    ),
    episodeIndex: index("agent_incident_occurrence_episode_idx").on(
      t.episodeId,
      t.observedAt,
      t.id,
    ),
    runIndex: index("agent_incident_occurrence_run_idx").on(t.runId),
    channelCheck: check(
      "agent_incident_occurrence_channel_check",
      sql`${t.channel} IN ('operational_terminal','execution_failure','admission_refusal','cleanup') AND (${t.runId} IS NULL OR ${t.originalRunId} = ${t.runId})`,
    ),
  }),
);

export const agentIncidentOccurrenceReaders = pgTable(
  "agent_incident_occurrence_readers",
  {
    occurrenceId: text("occurrence_id")
      .notNull()
      .references(() => agentIncidentOccurrences.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    acknowledgedAt: timestamp("acknowledged_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => ({ primary: primaryKey({ columns: [t.occurrenceId, t.userId] }) }),
);

export const agentActivityCutovers = pgTable(
  "agent_activity_cutovers",
  {
    version: integer("version").primaryKey(),
    phase: text("phase", {
      enum: ["identity", "facts", "schedules", "baseline", "complete"],
    }).notNull(),
    afterRunId: text("after_run_id"),
    afterScheduleId: text("after_schedule_id"),
    afterEpisodeId: text("after_episode_id"),
    processed: integer("processed").notNull().default(0),
    unresolved: integer("unresolved").notNull().default(0),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    shape: check(
      "agent_activity_cutover_shape_check",
      sql`${t.version} = 1 AND ${t.phase} IN ('identity','facts','schedules','baseline','complete') AND ${t.processed} >= 0 AND ${t.unresolved} >= 0 AND ((${t.phase} = 'complete') = (${t.completedAt} IS NOT NULL))`,
    ),
  }),
);

export const agentIncidentReaderStates = pgTable(
  "agent_incident_reader_states",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    episodeId: text("episode_id")
      .notNull()
      .references(() => agentIncidentEpisodes.id, { onDelete: "cascade" }),
    attentionRevision: integer("attention_revision").notNull(),
    acknowledgedAt: timestamp("acknowledged_at", {
      withTimezone: true,
      mode: "date",
    }),
    notificationRecordedAt: timestamp("notification_recorded_at", {
      withTimezone: true,
      mode: "date",
    }),
    notificationMode: text("notification_mode", {
      enum: ["published", "baseline"],
    }),
    notificationEventId: text("notification_event_id"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.episodeId, t.attentionRevision] }),
    revisionCheck: check(
      "agent_incident_reader_receipt_check",
      sql`${t.attentionRevision} > 0 AND ((${t.notificationRecordedAt} IS NULL AND ${t.notificationMode} IS NULL AND ${t.notificationEventId} IS NULL) OR (${t.notificationRecordedAt} IS NOT NULL AND ${t.notificationMode} IN ('published','baseline') AND (${t.notificationMode} <> 'published' OR ${t.notificationEventId} IS NOT NULL)))`,
    ),
  }),
);

export const agentRetryIntents = pgTable(
  "agent_retry_intents",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    sourceAgentId: text("source_agent_id").notNull(),
    sourceRunId: text("source_run_id").notNull(),
    actorIdentity: text("actor_identity").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    requestKey: text("request_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    selectedRunnerId: text("selected_runner_id").notNull(),
    recipe: jsonb("recipe").$type<AgentRetryRecipe>().notNull(),
    previewFingerprint: text("preview_fingerprint").notNull(),
    successorRunId: text("successor_run_id").notNull(),
    createdRunId: text("created_run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    state: text("state", { enum: ["accepted", "launched", "refused"] })
      .notNull()
      .default("accepted"),
    refusalReason: text("refusal_reason"),
    leaseOwner: text("lease_owner"),
    leaseFence: integer("lease_fence").notNull().default(0),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    attempts: integer("attempts").notNull().default(0),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    allocation: jsonb("allocation").$type<AgentRetryAllocation>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    requestKey: unique("agent_retry_actor_request_uq").on(
      t.actorIdentity,
      t.requestKey,
    ),
    successorIdentity: unique("agent_retry_successor_uq").on(t.successorRunId),
    sourceClaim: uniqueIndex("agent_retry_source_claim_uq")
      .on(t.sourceRunId)
      .where(
        sql`${t.state} IN ('accepted','launched') OR (${t.allocation} IS NOT NULL AND ${t.allocation}->>'disposition' <> 'released')`,
      ),
    dueIndex: index("agent_retry_due_idx")
      .on(t.dueAt, t.id)
      .where(sql`${t.state} = 'accepted'`),
    agentIndex: index("agent_retry_agent_idx").on(
      t.projectId,
      t.sourceAgentId,
      t.createdAt.desc(),
    ),
    companyIndex: index("agent_retry_company_idx")
      .on(t.companyId, t.sourceAgentId, t.createdAt.desc())
      .where(sql`${t.companyId} IS NOT NULL`),
    ownerCheck: check(
      "agent_retry_owner_check",
      sql`((${t.projectId} IS NOT NULL AND ${t.companyId} IS NULL) OR (${t.projectId} IS NULL AND ${t.companyId} IS NOT NULL))`,
    ),
    recipeCheck: check(
      "agent_retry_recipe_check",
      agentRetryRecipeScopeShape(
        t.recipe,
        t.projectId,
        t.companyId,
        t.sourceAgentId,
        t.requestDigest,
        t.previewFingerprint,
      ),
    ),
    stateCheck: check(
      "agent_retry_state_check",
      sql`${t.state} IN ('accepted','launched','refused') AND ${t.attempts} BETWEEN 0 AND 3 AND ${t.leaseFence} >= 0 AND ((${t.leaseOwner} IS NULL) = (${t.leaseExpiresAt} IS NULL)) AND (${t.state} <> 'refused' OR ${t.refusalReason} IS NOT NULL) AND (${t.createdRunId} IS NULL OR (${t.state} = 'launched' AND ${t.createdRunId} = ${t.successorRunId}))`,
    ),
    allocationCheck: check(
      "agent_retry_allocation_check",
      sql`${t.allocation} IS NULL OR (jsonb_typeof(${t.allocation}) = 'object' AND ${t.allocation}->'version' = '1'::jsonb AND ${t.allocation}->>'disposition' IN ('armed','released','exhausted') AND jsonb_typeof(${t.allocation}->'resources') = 'array' AND pg_column_size(${t.allocation}) <= 1048576) IS TRUE`,
    ),
  }),
);

export const agentInstallationRunAuthorities = pgTable(
  "agent_installation_run_authorities",
  {
    runId: text("run_id").primaryKey(),
    bindingId: text("binding_id").notNull(),
    bindingRevision: integer("binding_revision").notNull(),
    bindingDigest: text("binding_digest").notNull(),
    grantSnapshot: jsonb("grant_snapshot").notNull(),
    principal: jsonb("principal").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    binding: foreignKey({
      name: "agent_installation_authority_revision_fk",
      columns: [t.bindingId, t.bindingRevision],
      foreignColumns: [
        companySpecialistBindingRevisions.bindingId,
        companySpecialistBindingRevisions.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "agent_installation_authority_shape_check",
      sql`
      ${t.bindingDigest} ~ '^[a-f0-9]{64}$' AND ${t.bindingRevision}>0 AND
      jsonb_typeof(${t.grantSnapshot})='object' AND ${t.grantSnapshot}->>'reach'='active_projects' AND
      jsonb_typeof(${t.principal})='object' AND
      ((${t.principal}->>'kind'='manual' AND char_length(${t.principal}->>'userId') BETWEEN 1 AND 192)
       OR (${t.principal}->>'kind'='unattended' AND ${t.principal}->>'trigger' IN ('cron','domain_event'))) IS TRUE
    `,
    ),
  }),
);

export const agentInstallationRunSources = pgTable(
  "agent_installation_run_sources",
  {
    runId: text("run_id")
      .notNull()
      .references(() => agentInstallationRunAuthorities.runId, {
        onDelete: "restrict",
      }),
    projectId: text("project_id").notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.runId, t.projectId] }) }),
);
