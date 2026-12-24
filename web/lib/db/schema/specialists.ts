import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { KnowledgeAttribution } from "@/lib/brain/record-types";
import type {
  KnowledgeAccessCapture,
  KnowledgeAccessRestriction,
} from "@/lib/company/types";
import type { AssignmentContextSnapshot } from "@/lib/specialist-assignments/context-types";
import type { AssignmentResultWitness } from "@/lib/specialist-assignments/delivery-types";
import type {
  SpecialistWorkDecisionState,
  AssignmentWorkDefinition,
  AssignmentWorkBounds,
  AssignmentWorkWitness,
} from "@/lib/specialist-assignments/work-types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  integer,
  timestamp,
  check,
  index,
  primaryKey,
  uniqueIndex,
  foreignKey,
  bigint,
  unique,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { companies } from "./execution-hosts";
import { projects } from "./projects";
import { tasks, runs, executionAssignments } from "./runs-core";
import { runResults } from "./run-attempts-outcomes";
import { executionCommands } from "./execution-data-plane";

import { scheduledRequestShape } from "@/lib/agents/scheduled-request-schema";
import {
  specialistActorShape,
  specialistInputPlanesShape,
} from "@/lib/specialist-assignments/schema";
import {
  SPECIALIST_ASSIGNMENT_STATUSES,
  type AssignmentOrigin,
  type AssignmentDestination,
  type AssignmentObjectiveInput,
  type AssignmentStandingSnapshot,
  type AssignmentAuthoritySnapshot,
  type SpecialistRunRole,
} from "@/lib/specialist-assignments/types";

// Durable business work links the existing run/result plane; it never owns execution attempts.
export const specialistAssignments = pgTable(
  "specialist_assignments",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    specialistBindingId: text("specialist_binding_id").notNull(),
    projectTaskId: text("project_task_id").references(() => tasks.id, {
      onDelete: "restrict",
    }),
    requester: jsonb("requester").$type<KnowledgeAttribution>().notNull(),
    responsible: jsonb("responsible").$type<KnowledgeAttribution>().notNull(),
    status: text("status", { enum: SPECIALIST_ASSIGNMENT_STATUSES })
      .notNull()
      .default("queued"),
    revision: integer("revision").notNull().default(1),
    inputRevision: integer("input_revision").notNull().default(1),
    contextRevision: integer("context_revision").notNull().default(0),
    origin: jsonb("origin").$type<AssignmentOrigin>().notNull(),
    destination: jsonb("destination").$type<AssignmentDestination>().notNull(),
    blockers: jsonb("blockers")
      .$type<readonly string[]>()
      .notNull()
      .default([]),
    acceptanceId: text("acceptance_id"),
    terminalReason: text("terminal_reason"),
    completedAt: timestamp("completed_at", {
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
    owner: check(
      "specialist_assignments_owner_check",
      sql`(${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL) OR (${t.companyId} IS NULL AND ${t.projectId} IS NOT NULL)`,
    ),
    revisions: check(
      "specialist_assignments_revision_check",
      sql`${t.revision}>0 AND ${t.inputRevision}>0 AND ${t.contextRevision}>=0`,
    ),
    state: check(
      "specialist_assignments_state_check",
      sql`${t.status} IN ('queued','active','waiting_input','waiting_children','waiting_resource','reconciling','awaiting_acceptance','completed','failed','cancelled')`,
    ),
    requester: check(
      "specialist_assignments_requester_check",
      specialistActorShape(t.requester),
    ),
    responsible: check(
      "specialist_assignments_responsible_check",
      sql`${specialistActorShape(t.responsible)} AND ${t.responsible}->>'kind'='agent' AND ${t.responsible}->'runId'='null'::jsonb AND ${t.responsible}->'attemptId'='null'::jsonb`,
    ),
    binding: check(
      "specialist_assignments_binding_check",
      sql`char_length(${t.specialistBindingId}) BETWEEN 1 AND 128`,
    ),
    projectTaskOwner: check(
      "specialist_assignments_project_task_owner_check",
      sql`${t.projectTaskId} IS NULL OR ${t.projectId} IS NOT NULL`,
    ),
    projectTask: index("specialist_assignments_project_task_idx")
      .on(t.projectTaskId)
      .where(sql`${t.projectTaskId} IS NOT NULL`),
    metadata: check(
      "specialist_assignments_metadata_check",
      sql`(jsonb_typeof(${t.origin})='object' AND jsonb_typeof(${t.destination})='object' AND jsonb_typeof(${t.blockers})='array' AND pg_column_size(${t.origin})<=8192 AND pg_column_size(${t.destination})<=8192 AND pg_column_size(${t.blockers})<=131072) IS TRUE`,
    ),
    terminal: check(
      "specialist_assignments_terminal_check",
      sql`((${t.status}='completed' AND ${t.acceptanceId} IS NOT NULL AND ${t.completedAt} IS NOT NULL AND ${t.terminalReason} IS NULL) OR (${t.status} IN ('failed','cancelled') AND ${t.acceptanceId} IS NULL AND ${t.completedAt} IS NULL AND ${t.terminalReason} ~ '[^[:space:]]' AND char_length(${t.terminalReason})<=2000) OR (${t.status} NOT IN ('completed','failed','cancelled') AND ${t.acceptanceId} IS NULL AND ${t.completedAt} IS NULL AND ${t.terminalReason} IS NULL)) IS TRUE`,
    ),
    companyStatus: index("specialist_assignments_company_status_idx").on(
      t.companyId,
      t.status,
      t.updatedAt,
      t.id,
    ),
    projectQueued: index("specialist_assignments_project_queued_idx")
      .on(t.updatedAt, t.id)
      .where(sql`${t.projectId} IS NOT NULL AND ${t.status}='queued'`),
    projectStatus: index("specialist_assignments_project_status_idx").on(
      t.projectId,
      t.status,
      t.updatedAt,
      t.id,
    ),
    responsibleActivity: index("specialist_assignments_responsible_idx").on(
      sql`(${t.responsible}->>'id')`,
      t.updatedAt,
      t.id,
    ),
  }),
);

/** Exact-replay receipts for operator input, continue and cancel controls on one assignment. */
export const specialistAssignmentControlReceipts = pgTable(
  "specialist_assignment_control_receipts",
  {
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => specialistAssignments.id, { onDelete: "cascade" }),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    action: text("action").$type<"input" | "continue" | "cancel">().notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestSha256: text("request_sha256").notNull(),
    revision: integer("revision").notNull(),
    status: text("status").notNull(),
    reason: text("reason"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({
      name: "specialist_assignment_control_receipts_pk",
      columns: [t.assignmentId, t.actorUserId, t.action, t.idempotencyKey],
    }),
    pendingCancel: uniqueIndex("specialist_assignment_pending_cancel")
      .on(t.assignmentId)
      .where(sql`${t.nextAttemptAt} IS NOT NULL`),
    dueCancel: index("specialist_assignment_due_cancel")
      .on(t.nextAttemptAt, t.assignmentId)
      .where(sql`${t.nextAttemptAt} IS NOT NULL`),
    pendingShape: check(
      "specialist_assignment_pending_cancel_shape",
      sql`${t.nextAttemptAt} IS NULL OR (${t.action}='cancel' AND ${t.status}='active' AND ${t.reason} IS NOT NULL)`,
    ),
    shape: check(
      "specialist_assignment_control_receipts_shape_check",
      sql`${t.action} IN ('input','continue','cancel') AND ${t.revision} BETWEEN 1 AND 2147483647 AND ${t.requestSha256} ~ '^[0-9a-f]{64}$' AND ${t.idempotencyKey} ~ '^[A-Za-z0-9._:-]{8,128}$'`,
    ),
  }),
);

export const specialistOwnerClaims = pgTable(
  "specialist_owner_claims",
  {
    assignmentId: text("assignment_id")
      .primaryKey()
      .references(() => specialistAssignments.id, { onDelete: "restrict" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "restrict" }),
    placementId: text("placement_id")
      .notNull()
      .references(() => executionAssignments.id, { onDelete: "restrict" }),
    epoch: integer("epoch").notNull(),
    epochStartedAt: timestamp("epoch_started_at", { withTimezone: true }),
    renewedAt: timestamp("renewed_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    valid: check(
      "specialist_owner_claims_valid",
      sql`${t.epoch}>0 AND ${t.expiresAt}>${t.renewedAt}`,
    ),
  }),
);

export const specialistInputRevisions = pgTable(
  "specialist_input_revisions",
  {
    assignmentId: text("assignment_id").notNull(),
    revision: integer("revision").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    objectiveInput: jsonb("objective_input")
      .$type<AssignmentObjectiveInput>()
      .notNull(),
    standingDefinition: jsonb("standing_definition")
      .$type<AssignmentStandingSnapshot>()
      .notNull(),
    scheduledRequest:
      jsonb("scheduled_request").$type<ScheduledAgentRequestSnapshot>(),
    authoritySnapshot: jsonb("authority_snapshot")
      .$type<AssignmentAuthoritySnapshot>()
      .notNull(),
    sourceRestrictions: jsonb("source_restrictions")
      .$type<KnowledgeAccessCapture["restrictions"]>()
      .notNull(),
    actor: jsonb("actor").$type<KnowledgeAttribution>().notNull(),
    digest: text("digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.assignmentId, t.revision] }),
    assignment: foreignKey({
      name: "specialist_input_revisions_assignment_fk",
      columns: [t.assignmentId],
      foreignColumns: [specialistAssignments.id],
    }).onDelete("restrict"),
    version: check(
      "specialist_input_revisions_version_check",
      sql`${t.revision}>0 AND ${t.schemaVersion}=1`,
    ),
    planes: check(
      "specialist_input_revisions_planes_check",
      specialistInputPlanesShape(
        t.objectiveInput,
        t.standingDefinition,
        t.authoritySnapshot,
        t.sourceRestrictions,
      ),
    ),
    actor: check(
      "specialist_input_revisions_actor_check",
      specialistActorShape(t.actor),
    ),
    digest: check(
      "specialist_input_revisions_digest_check",
      sql`${t.digest} ~ '^[a-f0-9]{64}$'`,
    ),
    scheduledRequest: check(
      "specialist_input_revisions_scheduled_check",
      scheduledRequestShape(t.scheduledRequest),
    ),
  }),
);

/** Immutable working context is business evidence, never a parallel execution ledger. */
export const specialistContextRevisions = pgTable(
  "specialist_context_revisions",
  {
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => specialistAssignments.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    baseRevision: integer("base_revision").notNull(),
    inputRevision: integer("input_revision").notNull(),
    schemaVersion: integer("schema_version").notNull().default(1),
    context: jsonb("context").$type<AssignmentContextSnapshot>().notNull(),
    sourceRestrictions: jsonb("source_restrictions")
      .$type<readonly KnowledgeAccessRestriction[]>()
      .notNull(),
    actor: jsonb("actor").$type<KnowledgeAttribution>().notNull(),
    ownerEpoch: bigint("owner_epoch", { mode: "number" }),
    executionEpoch: integer("execution_epoch"),
    principalKey: text("principal_key").notNull(),
    requestKey: text("request_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    contentDigest: text("content_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.assignmentId, t.revision] }),
    request: unique("specialist_context_request_uq").on(
      t.assignmentId,
      t.principalKey,
      t.requestKey,
    ),
    input: foreignKey({
      name: "specialist_context_input_fk",
      columns: [t.assignmentId, t.inputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    revision: check(
      "specialist_context_revision_check",
      sql`(${t.schemaVersion}=1 AND ${t.revision}>0 AND ${t.baseRevision}>=0 AND ${t.revision}=${t.baseRevision}+1 AND ${t.inputRevision}>0 AND (${t.ownerEpoch} IS NULL OR ${t.ownerEpoch} BETWEEN 1 AND 9007199254740991)) IS TRUE`,
    ),
    identity: check(
      "specialist_context_identity_check",
      sql`(${t.principalKey} ~ '^[a-f0-9]{64}$' AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.contentDigest} ~ '^[a-f0-9]{64}$' AND char_length(${t.requestKey}) BETWEEN 8 AND 128 AND ${t.requestKey} ~ '^[A-Za-z0-9._:-]+$') IS TRUE`,
    ),
    actor: check(
      "specialist_context_actor_check",
      sql`(${specialistActorShape(t.actor)} AND (${t.actor}->>'kind'<>'user' OR ${t.ownerEpoch} IS NULL)) IS TRUE`,
    ),
    executionEpochShape: check(
      "specialist_context_execution_epoch_check",
      sql`(${t.executionEpoch} IS NULL OR (${t.actor}->>'kind'='agent' AND ${t.executionEpoch}>0)) IS TRUE`,
    ),
    snapshot: check(
      "specialist_context_snapshot_check",
      sql`(jsonb_typeof(${t.context})='object'
    AND ${t.context} ?& ARRAY['schemaVersion','inputRevision','inputSha256','entries']
    AND ${t.context}-ARRAY['schemaVersion','inputRevision','inputSha256','entries']='{}'::jsonb
    AND ${t.context}->'schemaVersion'='1'::jsonb AND ${t.context}->'inputRevision'=to_jsonb(${t.inputRevision})
    AND jsonb_typeof(${t.context}->'inputSha256')='string' AND ${t.context}->>'inputSha256' ~ '^[a-f0-9]{64}$'
    AND CASE WHEN jsonb_typeof(${t.context}->'entries')='array' THEN jsonb_array_length(${t.context}->'entries')<=256 ELSE false END
    AND octet_length(${t.context}::text)<=131072 AND jsonb_typeof(${t.sourceRestrictions})='array'
    AND octet_length(${t.sourceRestrictions}::text)<=131072) IS TRUE`,
    ),
  }),
);

/** Logical request revisions and business decisions; execution attempts remain on Runs. */
export const specialistWork = pgTable(
  "specialist_work",
  {
    id: text("id")
      .notNull()
      .default(sql`gen_random_uuid()::text`),
    workRevision: integer("work_revision").notNull(),
    assignmentId: text("assignment_id").notNull(),
    inputRevision: integer("input_revision").notNull(),
    inputSha256: text("input_sha256").notNull(),
    logicalWorkId: text("logical_work_id").notNull(),
    revision: integer("revision").notNull().default(1),
    decisionState: text("decision_state")
      .$type<SpecialistWorkDecisionState>()
      .notNull()
      .default("open"),
    parentRunId: text("parent_run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "restrict" }),
    definition: jsonb("definition").$type<AssignmentWorkDefinition>().notNull(),
    definitionSha256: text("definition_sha256").notNull(),
    actor: jsonb("actor").$type<KnowledgeAttribution>().notNull(),
    authoritySnapshot: jsonb("authority_snapshot")
      .$type<AssignmentAuthoritySnapshot>()
      .notNull(),
    bounds: jsonb("bounds").$type<AssignmentWorkBounds>().notNull(),
    sourceRestrictions: jsonb("source_restrictions")
      .$type<readonly KnowledgeAccessRestriction[]>()
      .notNull(),
    requestSha256: text("request_sha256").notNull(),
    sourceKey: text("source_key").notNull(),
    reservedRunId: text("reserved_run_id").notNull(),
    childRunId: text("child_run_id").references(() => runs.id, {
      onDelete: "restrict",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.id, t.workRevision] }),
    logicalRevision: unique("specialist_work_logical_revision_uq").on(
      t.assignmentId,
      t.logicalWorkId,
      t.workRevision,
    ),
    sourceIdentity: unique("specialist_work_source_uq").on(t.sourceKey),
    reservation: unique("specialist_work_reserved_run_uq").on(t.reservedRunId),
    childIdentity: uniqueIndex("specialist_work_child_run_uq")
      .on(t.childRunId)
      .where(sql`${t.childRunId} IS NOT NULL`),
    input: foreignKey({
      name: "specialist_work_input_fk",
      columns: [t.assignmentId, t.inputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "specialist_work_shape_check",
      sql`(
      char_length(${t.id}) BETWEEN 1 AND 128 AND ${t.workRevision}>0 AND ${t.inputRevision}>0 AND ${t.revision}>0
      AND char_length(${t.logicalWorkId}) BETWEEN 1 AND 128 AND ${t.logicalWorkId} ~ '^[A-Za-z0-9._:-]+$'
      AND ${t.decisionState} IN ('open','clarification_requested','accepted','rejected','rework_requested','cancelled')
      AND ${t.inputSha256} ~ '^[a-f0-9]{64}$' AND ${t.definitionSha256} ~ '^[a-f0-9]{64}$'
      AND ${t.requestSha256} ~ '^[a-f0-9]{64}$' AND ${t.sourceKey} ~ '^[a-f0-9]{64}$'
      AND char_length(${t.reservedRunId}) BETWEEN 1 AND 128 AND ${t.reservedRunId}<>${t.parentRunId}
      AND (${t.childRunId} IS NULL OR ${t.childRunId}=${t.reservedRunId})
    ) IS TRUE`,
    ),
    actor: check(
      "specialist_work_actor_check",
      sql`(${specialistActorShape(t.actor)} AND ${t.actor}->>'kind'='agent' AND ${t.actor}->>'runId'=${t.parentRunId}) IS TRUE`,
    ),
    definition: check(
      "specialist_work_definition_check",
      sql`(
      jsonb_typeof(${t.definition})='object' AND ${t.definition}->'schemaVersion'='1'::jsonb
      AND ${t.definition} ?& ARRAY['schemaVersion','objectiveInput','target','context','parent']
      AND ${t.definition}-ARRAY['schemaVersion','objectiveInput','target','context','parent']='{}'::jsonb
      AND jsonb_typeof(${t.definition}->'objectiveInput')='object' AND jsonb_typeof(${t.definition}->'target')='object'
      AND ${t.definition}->'target'->>'kind' IN ('project_agent','project_flow','company_agent','company_flow')
      AND jsonb_typeof(${t.definition}->'context')='object' AND jsonb_typeof(${t.definition}->'parent')='object'
      AND ${t.definition}->'parent'->>'runId'=${t.parentRunId}
      AND ${t.definition}->'parent'->'nodeAttemptId'=${t.actor}->'attemptId'
      AND octet_length(${t.definition}::text)<=131072
    ) IS TRUE`,
    ),
    authority: check(
      "specialist_work_authority_check",
      sql`(
      jsonb_typeof(${t.authoritySnapshot})='object' AND ${t.authoritySnapshot}->'schemaVersion'='1'::jsonb
      AND ${t.authoritySnapshot}->'actor'=${t.actor} AND jsonb_typeof(${t.authoritySnapshot}->'witnesses')='array'
      AND jsonb_typeof(${t.authoritySnapshot}->'executionPolicy')='object'
      AND jsonb_typeof(${t.authoritySnapshot}->'capturedAt')='string' AND octet_length(${t.authoritySnapshot}::text)<=32768
      AND jsonb_typeof(${t.sourceRestrictions})='array' AND octet_length(${t.sourceRestrictions}::text)<=65536
    ) IS TRUE`,
    ),
    bounds: check(
      "specialist_work_bounds_check",
      sql`(
      jsonb_typeof(${t.bounds})='object' AND ${t.bounds}->'schemaVersion'='1'::jsonb
      AND ${t.bounds} ?& ARRAY['schemaVersion','maxDepth','maxFanout','maxActiveChildren','maxChildRuns','maxTokens','wallClockMinutes','consecutiveFailures']
      AND ${t.bounds}-ARRAY['schemaVersion','maxDepth','maxFanout','maxActiveChildren','maxChildRuns','maxTokens','wallClockMinutes','consecutiveFailures']='{}'::jsonb
      AND CASE WHEN jsonb_typeof(${t.bounds}->'maxDepth')='number' THEN (${t.bounds}->>'maxDepth')::numeric BETWEEN 1 AND 2147483647 AND trunc((${t.bounds}->>'maxDepth')::numeric)=(${t.bounds}->>'maxDepth')::numeric ELSE false END
      AND CASE WHEN jsonb_typeof(${t.bounds}->'maxFanout')='number' THEN (${t.bounds}->>'maxFanout')::numeric BETWEEN 1 AND 2147483647 AND trunc((${t.bounds}->>'maxFanout')::numeric)=(${t.bounds}->>'maxFanout')::numeric ELSE false END
      AND CASE WHEN jsonb_typeof(${t.bounds}->'maxActiveChildren')='number' THEN (${t.bounds}->>'maxActiveChildren')::numeric BETWEEN 1 AND 2147483647 AND trunc((${t.bounds}->>'maxActiveChildren')::numeric)=(${t.bounds}->>'maxActiveChildren')::numeric ELSE false END
      AND CASE WHEN jsonb_typeof(${t.bounds}->'maxChildRuns')='number' THEN (${t.bounds}->>'maxChildRuns')::numeric BETWEEN 1 AND 2147483647 AND trunc((${t.bounds}->>'maxChildRuns')::numeric)=(${t.bounds}->>'maxChildRuns')::numeric ELSE false END
      AND CASE WHEN jsonb_typeof(${t.bounds}->'maxTokens')='number' THEN (${t.bounds}->>'maxTokens')::numeric BETWEEN 1 AND 9007199254740991 AND trunc((${t.bounds}->>'maxTokens')::numeric)=(${t.bounds}->>'maxTokens')::numeric ELSE false END
      AND CASE WHEN jsonb_typeof(${t.bounds}->'wallClockMinutes')='number' THEN (${t.bounds}->>'wallClockMinutes')::numeric BETWEEN 1 AND 2147483647 AND trunc((${t.bounds}->>'wallClockMinutes')::numeric)=(${t.bounds}->>'wallClockMinutes')::numeric ELSE false END
      AND CASE WHEN jsonb_typeof(${t.bounds}->'consecutiveFailures')='number' THEN (${t.bounds}->>'consecutiveFailures')::numeric BETWEEN 1 AND 2147483647 AND trunc((${t.bounds}->>'consecutiveFailures')::numeric)=(${t.bounds}->>'consecutiveFailures')::numeric ELSE false END
      AND octet_length(${t.bounds}::text)<=8192
    ) IS TRUE`,
    ),
    assignmentHistory: index("specialist_work_assignment_idx").on(
      t.assignmentId,
      t.createdAt,
      t.id,
      t.workRevision,
    ),
    parentWork: index("specialist_work_parent_idx").on(
      t.parentRunId,
      t.id,
      t.workRevision,
    ),
  }),
);

/** Final business acceptance references the exact existing root result and input. */
export const specialistAcceptances = pgTable(
  "specialist_acceptances",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    assignmentId: text("assignment_id").notNull().unique(),
    expectedRevision: integer("expected_revision").notNull(),
    inputRevision: integer("input_revision").notNull(),
    contextRevision: integer("context_revision").notNull(),
    resultId: text("result_id")
      .notNull()
      .references(() => runResults.id, { onDelete: "restrict" }),
    resultRevision: integer("result_revision").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "restrict" }),
    actor: jsonb("actor").$type<KnowledgeAttribution>().notNull(),
    authoritySnapshot: jsonb("authority_snapshot")
      .$type<AssignmentAuthoritySnapshot>()
      .notNull(),
    verificationIds: jsonb("verification_ids")
      .$type<readonly string[]>()
      .notNull(),
    requestKey: text("request_key").notNull(),
    requestSha256: text("request_sha256").notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    input: foreignKey({
      name: "specialist_acceptances_input_fk",
      columns: [t.assignmentId, t.inputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "specialist_acceptances_shape_check",
      sql`(
        ${t.expectedRevision}>0 AND ${t.inputRevision}>0 AND ${t.contextRevision}>=0 AND ${t.resultRevision}>0
        AND ${specialistActorShape(t.actor)} AND ${t.actor}->>'kind'='user'
        AND ${t.actor}->'runId'='null'::jsonb AND ${t.actor}->'attemptId'='null'::jsonb
        AND ${t.authoritySnapshot}->'schemaVersion'='1'::jsonb AND ${t.authoritySnapshot}->'actor'=${t.actor}
        AND pg_column_size(${t.authoritySnapshot})<=32768
        AND (CASE WHEN jsonb_typeof(${t.verificationIds})='array' THEN jsonb_array_length(${t.verificationIds})<=16 ELSE false END)
        AND ${t.requestKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.requestSha256} ~ '^[a-f0-9]{64}$'
        AND char_length(${t.reason}) BETWEEN 1 AND 2000
      ) IS TRUE`,
    ),
  }),
);

/** Immutable decisions about exact collected results from an appointed child. */
export const specialistWorkDecisions = pgTable(
  "specialist_work_decisions",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    workId: text("work_id").notNull(),
    workRevision: integer("work_revision").notNull(),
    expectedRevision: integer("expected_revision").notNull(),
    inputRevision: integer("input_revision").notNull(),
    actor: jsonb("actor").$type<KnowledgeAttribution>().notNull(),
    authoritySnapshot: jsonb("authority_snapshot")
      .$type<AssignmentAuthoritySnapshot>()
      .notNull(),
    decision: text("decision")
      .$type<"rework" | "accept" | "reject">()
      .notNull(),
    resultId: text("result_id")
      .notNull()
      .references(() => runResults.id, { onDelete: "restrict" }),
    resultRevision: integer("result_revision").notNull(),
    interruptionCommandId: text("interruption_command_id").references(
      () => executionCommands.id,
      { onDelete: "restrict" },
    ),
    requestKey: text("request_key").notNull(),
    requestSha256: text("request_sha256").notNull(),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    work: foreignKey({
      name: "specialist_work_decisions_work_fk",
      columns: [t.workId, t.workRevision],
      foreignColumns: [specialistWork.id, specialistWork.workRevision],
    }).onDelete("restrict"),
    delivery: unique("specialist_work_decisions_delivery_uq").on(
      t.workId,
      t.requestKey,
    ),
    terminalDecision: unique("specialist_work_decisions_revision_uq").on(
      t.workId,
      t.workRevision,
    ),
    shape: check(
      "specialist_work_decisions_shape_check",
      sql`(
        ${t.workRevision}>0 AND ${t.expectedRevision}>0 AND ${t.inputRevision}>0
        AND ${t.resultRevision}>0 AND ${t.decision} IN ('rework','accept','reject')
        AND ${t.requestKey} ~ '^[A-Za-z0-9._:-]{8,128}$'
        AND ${t.requestSha256} ~ '^[a-f0-9]{64}$'
        AND char_length(${t.reason}) BETWEEN 1 AND 8000
        AND ${specialistActorShape(t.actor)}
        AND ((${t.decision}='rework' AND ${t.actor}->>'kind'='agent')
          OR (${t.decision} IN ('accept','reject') AND (
            (${t.actor}->>'kind'='user' AND ${t.actor}->'runId'='null'::jsonb AND ${t.actor}->'attemptId'='null'::jsonb)
            OR (${t.actor}->>'kind'='agent' AND jsonb_typeof(${t.actor}->'runId')='string')
          )))
        AND ${t.authoritySnapshot}->'schemaVersion'='1'::jsonb
        AND ${t.authoritySnapshot}->'actor'=${t.actor}
        AND pg_column_size(${t.authoritySnapshot})<=32768
      ) IS TRUE`,
    ),
  }),
);

export const specialistRunLinks = pgTable(
  "specialist_run_links",
  {
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => specialistAssignments.id, { onDelete: "restrict" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "restrict" }),
    inputRevision: integer("input_revision").notNull(),
    role: text("role").$type<SpecialistRunRole>().notNull(),
    workId: text("work_id"),
    workRevision: integer("work_revision"),
    workWitness: jsonb("work_witness").$type<AssignmentWorkWitness>(),
    rootAppointmentEpoch: integer("root_appointment_epoch"),
    linkedAt: timestamp("linked_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.assignmentId, t.runId] }),
    oneAssignment: unique("specialist_run_links_run_uq").on(t.runId),
    rootAppointment: uniqueIndex("specialist_run_links_root_appointment_uq")
      .on(t.assignmentId, t.rootAppointmentEpoch)
      .where(sql`${t.rootAppointmentEpoch} IS NOT NULL`),
    rootAppointmentShape: check(
      "specialist_run_links_root_appointment_check",
      sql`${t.rootAppointmentEpoch} IS NULL OR (${t.rootAppointmentEpoch}>0 AND ${t.workId} IS NULL AND ${t.role} IN ('specialist','coordinator','continuation'))`,
    ),
    input: foreignKey({
      name: "specialist_run_links_input_fk",
      columns: [t.assignmentId, t.inputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "specialist_run_links_shape_check",
      sql`(${t.inputRevision}>0 AND ${t.role} IN ('coordinator','specialist','child','continuation') AND ((${t.workId} IS NULL AND ${t.workRevision} IS NULL) OR (${t.workId} IS NOT NULL AND ${t.workRevision} IS NOT NULL AND char_length(${t.workId}) BETWEEN 1 AND 128 AND ${t.workRevision}>0))) IS TRUE`,
    ),
    nativeWork: check(
      "specialist_run_links_work_witness_check",
      sql`(${t.workWitness} IS NULL OR (
      jsonb_typeof(${t.workWitness})='object' AND ${t.workWitness}->'schemaVersion'='1'::jsonb
      AND ${t.workWitness}-ARRAY['schemaVersion','id','workRevision','definitionSha256']='{}'::jsonb
      AND ${t.workWitness}->>'id'=${t.workId} AND ${t.workWitness}->'workRevision'=to_jsonb(${t.workRevision})
      AND ${t.workWitness}->>'definitionSha256' ~ '^[a-f0-9]{64}$'
      AND ${t.role} IN ('child','continuation') AND octet_length(${t.workWitness}::text)<=1024
    )) IS TRUE`,
    ),
    assignmentInput: index("specialist_run_links_input_idx").on(
      t.assignmentId,
      t.inputRevision,
      t.linkedAt,
      t.runId,
    ),
  }),
);

/** Immutable source-delivery receipt; execution remains on the existing Run ledgers. */
export const specialistIntakeReceipts = pgTable(
  "specialist_intake_receipts",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    sourceKind: text("source_kind").$type<AssignmentOrigin["kind"]>().notNull(),
    sourceKey: text("source_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    disposition: text("disposition")
      .$type<"created" | "delegated">()
      .notNull()
      .default("created"),
    assignmentId: text("assignment_id").notNull(),
    inputRevision: integer("input_revision").notNull(),
    actor: jsonb("actor").$type<KnowledgeAttribution>().notNull(),
    workId: text("work_id"),
    workRevision: integer("work_revision"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    delivery: unique("specialist_intake_receipts_delivery_uq").on(
      t.sourceKind,
      t.sourceKey,
    ),
    input: foreignKey({
      name: "specialist_intake_receipts_input_fk",
      columns: [t.assignmentId, t.inputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "specialist_intake_receipts_shape_check",
      sql`(${t.sourceKind} IN ('manual','task_comment','schedule','event','webhook','delegation') AND ${t.sourceKey} ~ '^[a-f0-9]{64}$' AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ((${t.disposition}='created' AND ${t.workId} IS NULL AND ${t.workRevision} IS NULL) OR (${t.disposition}='delegated' AND ${t.sourceKind}='delegation' AND ${t.workId} IS NOT NULL AND ${t.workRevision}>0)) AND ${t.inputRevision}>0 AND char_length(${t.assignmentId}) BETWEEN 1 AND 128) IS TRUE`,
    ),
    work: foreignKey({
      name: "specialist_intake_receipts_work_fk",
      columns: [t.workId, t.workRevision],
      foreignColumns: [specialistWork.id, specialistWork.workRevision],
    }).onDelete("restrict"),
    attribution: check(
      "specialist_intake_receipts_actor_check",
      specialistActorShape(t.actor),
    ),
    assignmentHistory: index("specialist_intake_receipts_assignment_idx").on(
      t.assignmentId,
      t.createdAt,
      t.id,
    ),
  }),
);

/** Immutable origin-routing receipt; transport attempts stay on webhook_deliveries. */
export const specialistDeliveryReceipts = pgTable(
  "specialist_delivery_receipts",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    assignmentId: text("assignment_id").notNull(),
    inputRevision: integer("input_revision").notNull(),
    runId: text("run_id").notNull(),
    resultRevision: integer("result_revision").notNull(),
    signal: text("signal").$type<"result_available">().notNull(),
    sourceEventId: text("source_event_id").notNull(),
    outboxEventId: text("outbox_event_id").notNull(),
    snapshot: jsonb("snapshot").$type<AssignmentResultWitness>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    signalIdentity: unique("specialist_delivery_receipts_signal_uq").on(
      t.assignmentId,
      t.runId,
      t.resultRevision,
      t.signal,
    ),
    outboxIdentity: unique("specialist_delivery_receipts_outbox_uq").on(
      t.outboxEventId,
    ),
    input: foreignKey({
      name: "specialist_delivery_receipts_input_fk",
      columns: [t.assignmentId, t.inputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "specialist_delivery_receipts_shape_check",
      sql`(${t.signal}='result_available' AND ${t.inputRevision}>0 AND ${t.resultRevision}>0 AND ${t.sourceEventId} ~ '^[1-9][0-9]{0,23}$' AND jsonb_typeof(${t.snapshot})='object' AND pg_column_size(${t.snapshot})<=131072 AND ${t.snapshot}->'schemaVersion'='1'::jsonb AND ${t.snapshot}->>'assignmentId'=${t.assignmentId} AND ${t.snapshot}->>'runId'=${t.runId} AND ${t.snapshot}->'inputRevision'=to_jsonb(${t.inputRevision}) AND ${t.snapshot}->'resultRevision'=to_jsonb(${t.resultRevision})) IS TRUE`,
    ),
    assignmentHistory: index("specialist_delivery_receipts_assignment_idx").on(
      t.assignmentId,
      t.createdAt,
      t.id,
    ),
    sourceRun: index("specialist_delivery_receipts_run_idx").on(
      t.runId,
      t.resultRevision,
    ),
  }),
);
