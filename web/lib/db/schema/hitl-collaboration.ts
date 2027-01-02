import type {
  HumanAnswerAttribution,
  JsonValue,
} from "@/lib/hitl-response-contract";
import type { ImageRevisionAnchor } from "@/lib/media-review/image-anchor";
import type { ScratchQuestionSource } from "@/lib/scratch-runs/structured-ask-contract";
import type { AgentTargetWitness } from "@/lib/tasks/execution-witness-types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  integer,
  timestamp,
  check,
  index,
  unique,
  bigint,
  type AnyPgColumn,
  real,
  uniqueIndex,
  foreignKey,
  boolean,
  primaryKey,
} from "drizzle-orm/pg-core";

import {
  humanAnswerAttributionShape,
  humanAnswerNoteShape,
  dialogueAttachmentBytes,
} from "./shared";
import { users } from "./auth";
import { companies } from "./execution-hosts";
import { projects, actorIdentities } from "./projects";
import { runs, tasks } from "./runs-core";
import { nodeAttempts, artifactInstances } from "./run-attempts-outcomes";
import { runSessionIncarnations } from "./execution-data-plane";
import { spaces, spaceInitiatives, spaceDiscussionMessages } from "./spaces";
import {
  specialistAssignments,
  specialistInputRevisions,
  specialistDeliveryReceipts,
} from "./specialists";
import { productArtifactRevisions } from "./scratch-product";
import { librarianMessages, librarianCards } from "./librarian";
import { mediaPublications } from "./media-previews";
import { standIncidentEpisodes } from "./stands";

export const assignments = pgTable(
  "assignments",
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
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    nodeId: text("node_id"),
    stepId: text("step_id"),
    hitlRequestId: text("hitl_request_id").references(() => hitlRequests.id, {
      onDelete: "cascade",
    }),
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "cascade",
    }),
    actionKind: text("action_kind", {
      enum: [
        "permission",
        "form",
        "agent_question",
        "human_review",
        "manual_takeover",
        "merge_conflict",
        "infra_recovery",
        "budget_breach",
        "hook_trip",
        // ADR-161: the assignment for a node_interrupt HITL. TS-only —
        // `assignments.action_kind` carries no DB CHECK
        // (0018_m13_assignment_actors.sql), so this value needs no migration.
        "node_interrupt",
        "decision_request",
      ],
    }).notNull(),
    status: text("status", {
      enum: ["open", "claimed", "completed", "cancelled"],
    })
      .notNull()
      .default("open"),
    roleRefs: jsonb("role_refs").$type<string[]>().notNull().default([]),
    title: text("title").notNull(),
    assigneeActorId: text("assignee_actor_id").references(
      () => actorIdentities.id,
      { onDelete: "set null" },
    ),
    createdByActorId: text("created_by_actor_id").references(
      () => actorIdentities.id,
      { onDelete: "set null" },
    ),
    completedByActorId: text("completed_by_actor_id").references(
      () => actorIdentities.id,
      { onDelete: "set null" },
    ),
    evidenceArtifactId: text("evidence_artifact_id").references(
      () => artifactInstances.id,
      { onDelete: "set null" },
    ),
    branch: text("branch"),
    ref: text("ref"),
    slaHours: integer("sla_hours"),
    staleEvidenceSummary: jsonb("stale_evidence_summary").$type<
      Record<string, unknown>
    >(),
    claimedAt: timestamp("claimed_at", { withTimezone: true, mode: "date" }),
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
    ownerShape: check(
      "assignments_owner_shape",
      sql`(${t.projectId} IS NOT NULL) <> (${t.companyId} IS NOT NULL)`,
    ),
    companyShape: check(
      "assignments_company_shape",
      sql`${t.companyId} IS NULL OR (${t.taskId} IS NULL AND ${t.branch} IS NULL AND ${t.ref} IS NULL)`,
    ),
    companyStatus: index("assignments_company_status_idx")
      .on(t.companyId, t.status, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.companyId} IS NOT NULL`),
    uniqHitlRequest: unique("assignments_hitl_request_uq").on(t.hitlRequestId),
    idxProjectStatus: index("assignments_project_status_idx").on(
      t.projectId,
      t.status,
    ),
    idxRunStatus: index("assignments_run_status_idx").on(t.runId, t.status),
    idxCurrentActor: index("assignments_current_actor_idx").on(
      t.assigneeActorId,
    ),
    idxHitl: index("assignments_hitl_request_idx").on(t.hitlRequestId),
  }),
);

export const assignmentEvents = pgTable(
  "assignment_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => assignments.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    eventKind: text("event_kind", {
      enum: [
        "created",
        "claimed",
        "released",
        "taken_over",
        "responded",
        "returned",
        "completed",
        "cancelled",
        "superseded",
        "system_closed",
      ],
    }).notNull(),
    actorId: text("actor_id").references(() => actorIdentities.id, {
      onDelete: "set null",
    }),
    fromStatus: text("from_status"),
    toStatus: text("to_status"),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    ownerShape: check(
      "assignment_events_owner_shape",
      sql`(${t.projectId} IS NOT NULL) <> (${t.companyId} IS NOT NULL)`,
    ),
    companyCreated: index("assignment_events_company_created_idx")
      .on(t.companyId, t.createdAt, t.id)
      .where(sql`${t.companyId} IS NOT NULL`),
    idxAssignment: index("assignment_events_assignment_idx").on(t.assignmentId),
    idxProjectCreated: index("assignment_events_project_created_idx").on(
      t.projectId,
      t.createdAt,
    ),
  }),
);

export const hitlRequests = pgTable(
  "hitl_requests",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    stepId: text("step_id").notNull(),
    kind: text("kind", {
      enum: [
        "permission",
        "form",
        "human",
        "agent_question",
        "infra_recovery",
        "budget_breach",
        "hook_trip",
        // ADR-161: an operator paused a live agent node mid-turn. TS-only —
        // `hitl_requests.kind` carries no DB CHECK (0000_clumsy_nightshade.sql),
        // so this value needs no migration.
        "node_interrupt",
        "decision_request",
      ],
    }).notNull(),
    schema: jsonb("schema"),
    prompt: text("prompt").notNull(),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "cascade",
    }),
    specialistAssignmentId: text("specialist_assignment_id").references(
      () => specialistAssignments.id,
      { onDelete: "restrict" },
    ),
    flowNodeAttemptId: text("flow_node_attempt_id"),
    flowRequestKey: text("flow_request_key"),
    flowAnswerAcceptedAt: timestamp("flow_answer_accepted_at", {
      withTimezone: true,
    }),
    acceptedId: text("accepted_id").unique(),
    answerAcceptedAt: timestamp("answer_accepted_at", { withTimezone: true }),
    closedUndeliveredAt: timestamp("closed_undelivered_at", {
      withTimezone: true,
    }),
    deliveryAttemptCount: integer("delivery_attempt_count")
      .notNull()
      .default(0),
    deliveryCommandId: text("delivery_command_id"),
    lastDeliveryErrorCode: text("last_delivery_error_code"),
    lastDeliveryErrorReason: text("last_delivery_error_reason"),
    // Retain witnesses after event and Run retention removes the source.
    retriggerEventId: bigint("retrigger_event_id", { mode: "number" }),
    successorRunId: text("successor_run_id"),
    continuationOutcome: text("continuation_outcome", {
      enum: [
        "pending",
        "queued",
        "continued",
        "refused",
        "skipped",
        "terminal",
      ],
    }),
    continuationReason: text("continuation_reason"),
    flowAnswerUserId: text("flow_answer_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    flowReconciledAt: timestamp("flow_reconciled_at", { withTimezone: true }),
    specialistInputRevision: integer("specialist_input_revision"),
    specialistAnswerInputRevision: integer("specialist_answer_input_revision"),
    specialistAnswer: jsonb("specialist_answer"),
    activationState: text("activation_state", {
      enum: ["pending_termination", "active", "failed"],
    }),
    reTriggerMode: text("retrigger_mode", {
      enum: ["agent", "triage"],
    }),
    // ADR-256 (P3): orthogonal versioned continuation fields for assigned
    // primary task-agent questions. NULL for all legacy, operational, flow,
    // scratch, and specialist questions.
    assignedQuestionVersion: integer("assigned_question_version"),
    assignedQuestionTurnOrdinal: integer("assigned_question_turn_ordinal"),
    assignedQuestionRequestKey: text("assigned_question_request_key"),
    assignedQuestionPayloadDigest: text("assigned_question_payload_digest"),
    requestedDisposition: text("requested_disposition", {
      enum: ["resume", "new_attempt", "record_only", "human_choice"],
    }),
    chosenDisposition: text("chosen_disposition", {
      enum: ["resume", "new_attempt", "record_only"],
    }),
    continuationInstruction: text("continuation_instruction"),
    supersededAt: timestamp("superseded_at", {
      withTimezone: true,
      mode: "date",
    }),
    supersededByHitlRequestId: text("superseded_by_hitl_request_id"),
    supersededByRunId: text("superseded_by_run_id"),
    response: jsonb("response"),
    parentHitlRequestId: text("parent_hitl_request_id").references(
      (): AnyPgColumn => hitlRequests.id,
      { onDelete: "cascade" },
    ),
    sourceArtifactId: text("source_artifact_id").references(
      () => artifactInstances.id,
      { onDelete: "cascade" },
    ),
    decisionId: text("decision_id"),
    // M11a (ADR-028): review-decision fields claimed from response.decision for
    // a graph human_review HITL, validated against schema's allow-list.
    decision: text("decision"),
    workspacePolicy: text("workspace_policy"),
    // ADR-252 (migration 0544): optional operator-chosen session policy on a
    // human Gate rework response; NULL preserves prior/manifest resolution.
    sessionPolicy: text("session_policy", {
      enum: ["resume", "new_session"],
    }),
    reworkTarget: text("rework_target"),
    // M30 (ADR-082): run-branch tip SHA stamped when this review-gate visit
    // opens — the base for the `since-last-review` diff scope. Nullable for
    // non-review HITLs and pre-M30 rows.
    reviewTipSha: text("review_tip_sha"),
    // M30 (ADR-082): the reviewer's explicit dirty-worktree resolution for
    // this review visit. TS-level enum (no CHECK), validated by allow-list
    // at the route boundary.
    dirtyResolution: text("dirty_resolution", {
      enum: ["commit", "discard", "proceed"],
    }),
    // M17 ADR-054: flow-author-declared criticality; write-once at INSERT.
    criticality: text("criticality", {
      enum: ["low", "medium", "high", "critical"],
    }),
    // M17 ADR-054: responder self-reported confidence in [0,1]; set at response time.
    humanConfidence: real("human_confidence"),
    respondedAt: timestamp("responded_at", {
      withTimezone: true,
      mode: "date",
    }),
    answerAttribution:
      jsonb("answer_attribution").$type<HumanAnswerAttribution>(),
    additionalNote: text("additional_note"),
    scratchQuestionSource: jsonb(
      "scratch_question_source",
    ).$type<ScratchQuestionSource>(),
    scratchQuestionIncarnationId: text("scratch_question_incarnation_id"),
    scratchQuestionReadyAt: timestamp("scratch_question_ready_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    runOwner: unique("hitl_requests_run_id_uq").on(t.runId, t.id),
    acceptedPair: check(
      "hitl_accepted_pair",
      sql`(${t.acceptedId} IS NULL) = (${t.answerAcceptedAt} IS NULL)`,
    ),
    attempts: check(
      "hitl_delivery_attempts",
      sql`${t.deliveryAttemptCount} >= 0`,
    ),
    continuation: check(
      "hitl_continuation_outcome",
      sql`${t.continuationOutcome} IN ('pending','queued','continued','refused','skipped','terminal')`,
    ),
    deliveryOwner: uniqueIndex("hitl_delivery_command_uq")
      .on(t.deliveryCommandId)
      .where(sql`${t.deliveryCommandId} IS NOT NULL`),
    retrigger: index("hitl_retrigger_event_idx")
      .on(t.retriggerEventId)
      .where(sql`${t.retriggerEventId} IS NOT NULL`),
    successor: index("hitl_successor_run_idx")
      .on(t.successorRunId)
      .where(sql`${t.successorRunId} IS NOT NULL`),
    answerAttributionShape: check(
      "hitl_requests_answer_attribution_check",
      humanAnswerAttributionShape(t.answerAttribution),
    ),
    additionalNoteShape: check(
      "hitl_requests_additional_note_check",
      humanAnswerNoteShape(t.additionalNote),
    ),
    sessionPolicyCheck: check(
      "hitl_requests_session_policy_check",
      sql`${t.sessionPolicy} IS NULL OR ${t.sessionPolicy} IN ('resume', 'new_session')`,
    ),
    idxRun: index("hitl_requests_run_idx").on(t.runId),
    scratchQuestionOwner: foreignKey({
      name: "hitl_scratch_question_owner_fk",
      columns: [t.runId, t.scratchQuestionIncarnationId],
      foreignColumns: [runSessionIncarnations.runId, runSessionIncarnations.id],
    }).onDelete("cascade"),
    scratchQuestionPrompt: uniqueIndex("hitl_scratch_question_prompt_uq")
      .on(t.runId, sql`(${t.scratchQuestionSource}->>'commandId')`)
      .where(sql`${t.scratchQuestionSource} IS NOT NULL`),
    scratchQuestionShape: check(
      "hitl_scratch_question_source_shape_check",
      sql`((${t.scratchQuestionSource} IS NULL AND ${t.scratchQuestionIncarnationId} IS NULL AND ${t.scratchQuestionReadyAt} IS NULL)
        OR (${t.kind}='form' AND ${t.stepId}='scratch' AND ${t.scratchQuestionIncarnationId} IS NOT NULL
          AND jsonb_typeof(${t.scratchQuestionSource})='object'
          AND ${t.scratchQuestionSource}->'version'='1'::jsonb
          AND ${t.scratchQuestionSource}->>'incarnationId'=${t.scratchQuestionIncarnationId}
          AND jsonb_typeof(${t.scratchQuestionSource}->'commandId')='string'
          AND jsonb_typeof(${t.scratchQuestionSource}->'assignmentId')='string'
          AND jsonb_typeof(${t.scratchQuestionSource}->'assignmentEpoch')='number'
          AND jsonb_typeof(${t.scratchQuestionSource}->'promptOrdinal')='number'
          AND length(${t.scratchQuestionSource}->>'requestKey') BETWEEN 1 AND 128
          AND ${t.scratchQuestionSource}->>'requestDigest' ~ '^[a-f0-9]{64}$'
          AND ${t.schema}->'structuredAsk'->>'kind'='structured_ask'
          AND (${t.response} IS NULL OR ${t.scratchQuestionReadyAt} IS NOT NULL))) IS TRUE`,
    ),
    flowQuestionOwner: foreignKey({
      name: "hitl_flow_question_owner_fk",
      columns: [t.runId, t.flowNodeAttemptId],
      foreignColumns: [nodeAttempts.runId, nodeAttempts.id],
    }).onDelete("cascade"),
    flowQuestionTurn: uniqueIndex("hitl_flow_question_turn_uq")
      .on(
        t.flowNodeAttemptId,
        sql`(${t.schema}->'flowQuestion'->>'promptOrdinal')`,
      )
      .where(sql`${t.flowNodeAttemptId} IS NOT NULL`),
    flowQuestionShape: check(
      "hitl_flow_question_shape_check",
      sql`(
      (${t.flowNodeAttemptId} IS NULL AND ${t.flowRequestKey} IS NULL AND ${t.flowAnswerAcceptedAt} IS NULL AND ${t.flowAnswerUserId} IS NULL AND ${t.flowReconciledAt} IS NULL)
      OR (${t.flowNodeAttemptId} IS NOT NULL AND ${t.kind}='agent_question' AND length(${t.flowRequestKey}) BETWEEN 1 AND 128
        AND jsonb_typeof(${t.schema}->'flowQuestion'->'promptOrdinal')='number'
        AND ${t.schema}->'flowQuestion'->>'nodeAttemptId'=${t.flowNodeAttemptId}
        AND jsonb_typeof(${t.schema}->'flowQuestion'->'commandId')='string'
        AND jsonb_typeof(${t.schema}->'flowQuestion'->'assignmentId')='string'
        AND jsonb_typeof(${t.schema}->'flowQuestion'->'incarnationId')='string'
        AND jsonb_typeof(${t.schema}->'supervisorSessionId')='string' AND jsonb_typeof(${t.schema}->'tokenId')='string'
        AND ${t.schema}->>'requestDigest' ~ '^[a-f0-9]{64}$'
        AND ${t.taskId} IS NULL AND ${t.specialistAssignmentId} IS NULL AND ${t.reTriggerMode} IS NULL
        AND ((${t.flowAnswerAcceptedAt} IS NULL AND ${t.flowAnswerUserId} IS NULL AND ${t.response} IS NULL AND ${t.respondedAt} IS NULL)
          OR (${t.flowAnswerAcceptedAt} IS NOT NULL AND ${t.flowAnswerUserId} IS NOT NULL AND ${t.response} IS NOT NULL AND ${t.activationState}='active')))
      ) IS TRUE`,
    ),
    specialistInput: foreignKey({
      name: "hitl_specialist_input_fk",
      columns: [t.specialistAssignmentId, t.specialistInputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    specialistAnswerInput: foreignKey({
      name: "hitl_specialist_answer_input_fk",
      columns: [t.specialistAssignmentId, t.specialistAnswerInputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    specialistSubject: check(
      "hitl_specialist_subject_check",
      sql`((${t.specialistAssignmentId} IS NULL AND ${t.specialistInputRevision} IS NULL AND ${t.specialistAnswerInputRevision} IS NULL) OR (${t.specialistAssignmentId} IS NOT NULL AND ${t.specialistInputRevision}>0 AND ${t.kind}='agent_question' AND ${t.taskId} IS NULL AND (${t.specialistAnswerInputRevision} IS NULL OR (${t.specialistAnswerInputRevision}>${t.specialistInputRevision} AND ${t.respondedAt} IS NOT NULL)))) IS TRUE`,
    ),
    specialistRequest: uniqueIndex("hitl_specialist_question_request_uq")
      .on(
        t.specialistAssignmentId,
        sql`(${t.schema}->'assignmentQuestion'->>'principalKey')`,
        sql`(${t.schema}->'assignmentQuestion'->>'requestKey')`,
      )
      .where(sql`${t.specialistAssignmentId} IS NOT NULL`),
    specialistHistory: index("hitl_specialist_question_history_idx")
      .on(t.specialistAssignmentId, t.createdAt, t.id)
      .where(sql`${t.specialistAssignmentId} IS NOT NULL`),
    uniqDecisionRequest: uniqueIndex("hitl_requests_decision_request_uq")
      .on(t.runId, t.sourceArtifactId, t.decisionId)
      .where(sql`${t.kind} = 'decision_request'`),
    idxPendingDecisionRequests: index("hitl_requests_pending_decision_idx")
      .on(t.parentHitlRequestId, t.respondedAt, t.createdAt)
      .where(sql`${t.kind} = 'decision_request'`),
    decisionRequestShapeCheck: check(
      "hitl_requests_decision_request_shape_check",
      sql`(
        ${t.kind} = 'decision_request'
        AND ${t.parentHitlRequestId} IS NOT NULL
        AND ${t.sourceArtifactId} IS NOT NULL
        AND ${t.decisionId} IS NOT NULL
        AND ${t.schema} IS NOT NULL
      ) OR (
        ${t.kind} <> 'decision_request'
        AND ${t.parentHitlRequestId} IS NULL
        AND ${t.sourceArtifactId} IS NULL
        AND ${t.decisionId} IS NULL
      )`,
    ),
    idxAgentQuestionActive: index("hitl_requests_agent_question_active_idx")
      .on(t.taskId, t.createdAt)
      .where(
        sql`${t.kind} = 'agent_question' AND ${t.activationState} = 'active' AND ${t.respondedAt} IS NULL AND ${t.supersededAt} IS NULL`,
      ),
    agentQuestionShapeCheck: check(
      "hitl_requests_agent_question_shape_check",
      sql`(
        ${t.kind} = 'agent_question'
        AND ((${t.flowNodeAttemptId} IS NULL AND (${t.taskId} IS NULL) <> (${t.specialistAssignmentId} IS NULL) AND ${t.reTriggerMode} IS NOT NULL) OR ${t.flowNodeAttemptId} IS NOT NULL)
        AND ${t.activationState} IS NOT NULL
        AND ${t.schema} IS NOT NULL
      ) OR (
        ${t.kind} <> 'agent_question'
        AND ${t.taskId} IS NULL
        AND ${t.activationState} IS NULL
        AND ${t.reTriggerMode} IS NULL
      )`,
    ),
    agentQuestionSupersessionCheck: check(
      "hitl_requests_agent_question_supersession_check",
      sql`(
        ${t.kind} <> 'agent_question'
        AND ${t.supersededAt} IS NULL
        AND ${t.supersededByHitlRequestId} IS NULL
        AND ${t.supersededByRunId} IS NULL
      ) OR (
        ${t.kind} = 'agent_question'
        AND (
          (
            ${t.supersededAt} IS NULL
            AND ${t.supersededByHitlRequestId} IS NULL
            AND ${t.supersededByRunId} IS NULL
          ) OR (
            ${t.supersededAt} IS NOT NULL
            AND (
              (${t.supersededByHitlRequestId} IS NOT NULL AND ${t.supersededByRunId} IS NULL)
              OR (${t.supersededByHitlRequestId} IS NULL AND ${t.supersededByRunId} IS NOT NULL)
              OR (
                ${t.flowNodeAttemptId} IS NOT NULL
                AND ${t.respondedAt} IS NULL
                AND ${t.supersededByHitlRequestId} IS NULL
                AND ${t.supersededByRunId} IS NULL
              )
              OR (
                ${t.assignedQuestionVersion} IS NOT NULL
                AND ${t.respondedAt} IS NULL
                AND ${t.supersededByHitlRequestId} IS NULL
                AND ${t.supersededByRunId} IS NULL
              )
            )
          )
        )
      ) OR (
        ${t.kind} = 'permission'
        AND ${t.supersededAt} IS NOT NULL
        AND ${t.supersededByHitlRequestId} IS NOT NULL
        AND ${t.supersededByRunId} IS NULL
        AND ${t.respondedAt} IS NULL
        AND coalesce(${t.schema}->'agentPrompt'->>'version', '') = '1'
      )`,
    ),
    agentQuestionActivationStateCheck: check(
      "hitl_requests_agent_question_activation_state_check",
      sql`${t.activationState} IS NULL OR ${t.activationState} IN ('pending_termination', 'active', 'failed')`,
    ),
    agentQuestionRetriggerModeCheck: check(
      "hitl_requests_agent_question_retrigger_mode_check",
      sql`${t.reTriggerMode} IS NULL OR ${t.reTriggerMode} IN ('agent', 'triage')`,
    ),
    assignedQuestionShapeCheck: check(
      "hitl_assigned_question_shape_check",
      sql`(
        (
          ${t.assignedQuestionVersion} IS NULL
          AND ${t.assignedQuestionTurnOrdinal} IS NULL
          AND ${t.assignedQuestionRequestKey} IS NULL
          AND ${t.assignedQuestionPayloadDigest} IS NULL
          AND ${t.requestedDisposition} IS NULL
          AND ${t.chosenDisposition} IS NULL
          AND ${t.continuationInstruction} IS NULL
        )
        OR (
          ${t.assignedQuestionVersion} = 1
          AND ${t.kind} = 'agent_question'
          AND ${t.taskId} IS NOT NULL
          AND ${t.flowNodeAttemptId} IS NULL
          AND ${t.specialistAssignmentId} IS NULL
          AND ${t.reTriggerMode} IS DISTINCT FROM 'triage'
          AND ${t.assignedQuestionTurnOrdinal} >= 0
          AND length(${t.assignedQuestionRequestKey}) BETWEEN 1 AND 128
          AND ${t.assignedQuestionPayloadDigest} ~ '^[a-f0-9]{64}$'
          AND ${t.requestedDisposition} IN ('resume', 'new_attempt', 'record_only', 'human_choice')
          AND (
            ${t.continuationInstruction} IS NULL
            OR (
              length(${t.continuationInstruction}) <= 2000
              AND length(btrim(${t.continuationInstruction})) >= 1
            )
          )
          AND (
            ${t.chosenDisposition} IS NULL
            OR (
              ${t.respondedAt} IS NOT NULL
              AND ${t.chosenDisposition} IN ('resume', 'new_attempt', 'record_only')
              AND (
                ${t.requestedDisposition} = 'human_choice'
                OR ${t.chosenDisposition} = ${t.requestedDisposition}
                OR ${t.chosenDisposition} = 'record_only'
              )
            )
          )
        )
      ) IS TRUE`,
    ),
    assignedQuestionTurnRequestUq: uniqueIndex(
      "hitl_assigned_question_turn_request_uq",
    )
      .on(
        t.runId,
        t.assignedQuestionTurnOrdinal,
        t.assignedQuestionRequestKey,
      )
      .where(sql`${t.assignedQuestionVersion} IS NOT NULL`),
    assignedQuestionOpenRunUq: uniqueIndex("hitl_assigned_question_open_run_uq")
      .on(t.runId)
      .where(
        sql`${t.assignedQuestionVersion} IS NOT NULL AND ${t.respondedAt} IS NULL AND ${t.supersededAt} IS NULL AND ${t.activationState} IN ('pending_termination', 'active')`,
      ),
  }),
);

export const hitlApiAnswerReceipts = pgTable(
  "hitl_api_answer_receipts",
  {
    hitlRequestId: text("hitl_request_id")
      .primaryKey()
      .references(() => hitlRequests.id, { onDelete: "cascade" }),
    tokenId: text("token_id").notNull(),
    ownerUserId: text("owner_user_id"),
    credentialClass: text("credential_class", {
      enum: ["P", "U", "S"],
    }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull(),
    answerDigest: text("answer_digest").notNull(),
  },
  (t) => ({
    owner: check(
      "hitl_api_answer_owner",
      sql`(${t.credentialClass} IN ('P','U') AND ${t.ownerUserId} IS NOT NULL)
      OR (${t.credentialClass} = 'S' AND ${t.ownerUserId} IS NULL)`,
    ),
    digest: check(
      "hitl_api_answer_digest",
      sql`${t.answerDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const taskClarifications = pgTable(
  "task_clarifications",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    sourceHitlRequestId: text("source_hitl_request_id"),
    originRunId: text("origin_run_id"),
    originAgentId: text("origin_agent_id"),
    originKind: text("origin_kind", { enum: ["agent_run", "user"] }).notNull(),
    question: text("question").notNull(),
    questionSchema: jsonb("question_schema"),
    reTriggerMode: text("retrigger_mode", {
      enum: ["agent", "triage", "none"],
    }).notNull(),
    requesterUserId: text("requester_user_id"),
    recipientUserId: text("recipient_user_id"),
    reason: text("reason"),
    answerFormat: text("answer_format", { enum: ["text", "choice", "yes_no"] }),
    blocking: boolean("blocking").notNull().default(false),
    status: text("status", {
      enum: ["open", "answered", "cancelled", "superseded"],
    })
      .notNull()
      .default("open"),
    cancelReason: text("cancel_reason"),
    supersededByClarificationId: text("superseded_by_clarification_id"),
    sourceMessageId: text("source_message_id").references(
      () => librarianMessages.id,
      {
        onDelete: "set null",
      },
    ),
    requestedViaOperationId: text("requested_via_operation_id"),
    answeredViaOperationId: text("answered_via_operation_id").unique(),
    answer: jsonb("answer").$type<JsonValue>(),
    answeredByUserId: text("answered_by_user_id"),
    answeredAt: timestamp("answered_at", {
      withTimezone: true,
      mode: "date",
    }),
    supersededAt: timestamp("superseded_at", {
      withTimezone: true,
      mode: "date",
    }),
    supersededByHitlRequestId: text("superseded_by_hitl_request_id"),
    supersededByRunId: text("superseded_by_run_id"),
    answerAttribution:
      jsonb("answer_attribution").$type<HumanAnswerAttribution>(),
    additionalNote: text("additional_note"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    answerAttributionShape: check(
      "task_clarifications_answer_attribution_check",
      humanAnswerAttributionShape(t.answerAttribution),
    ),
    additionalNoteShape: check(
      "task_clarifications_additional_note_check",
      humanAnswerNoteShape(t.additionalNote),
    ),
    uniqTaskSequence: unique("task_clarifications_task_seq_uq").on(
      t.taskId,
      t.seq,
    ),
    uniqSourceHitlRequest: unique(
      "task_clarifications_source_hitl_request_uq",
    ).on(t.sourceHitlRequestId),
    uniqRequestedViaOperation: unique(
      "task_clarifications_requested_via_operation_uq",
    ).on(t.requestedViaOperationId),
    idxAnsweredContext: index("task_clarifications_answered_context_idx")
      .on(t.taskId, t.seq, t.id)
      .where(sql`${t.answeredAt} IS NOT NULL AND ${t.supersededAt} IS NULL`),
    sequenceCheck: check(
      "task_clarifications_seq_positive_check",
      sql`${t.seq} > 0`,
    ),
    answerShapeCheck: check(
      "task_clarifications_answer_shape_check",
      sql`(
        ${t.answeredAt} IS NULL
        AND ${t.answer} IS NULL
        AND ${t.answeredByUserId} IS NULL
      ) OR (
        ${t.answeredAt} IS NOT NULL
        AND ${t.answer} IS NOT NULL
        AND ${t.answeredByUserId} IS NOT NULL
      )`,
    ),
    supersessionCheck: check(
      "task_clarifications_supersession_check",
      sql`(
        ${t.supersededAt} IS NULL
        AND num_nonnulls(${t.supersededByHitlRequestId}, ${t.supersededByRunId}, ${t.supersededByClarificationId}) = 0
      ) OR (
        ${t.supersededAt} IS NOT NULL
        AND num_nonnulls(${t.supersededByHitlRequestId}, ${t.supersededByRunId}, ${t.supersededByClarificationId}) = 1
      )`,
    ),
    reTriggerModeCheck: check(
      "task_clarifications_retrigger_mode_check",
      sql`${t.reTriggerMode} IN ('agent', 'triage', 'none')`,
    ),
    originKindCheck: check(
      "task_clarifications_origin_kind_check",
      sql`${t.originKind} IN ('agent_run', 'user')`,
    ),
    originShapeCheck: check(
      "task_clarifications_origin_shape_check",
      sql`(
        ${t.originKind} = 'agent_run'
        AND ${t.sourceHitlRequestId} IS NOT NULL
        AND ${t.originRunId} IS NOT NULL
        AND ${t.originAgentId} IS NOT NULL
        AND ${t.questionSchema} IS NOT NULL
        AND ${t.reTriggerMode} <> 'none'
      ) OR (
        ${t.originKind} = 'user'
        AND ${t.sourceHitlRequestId} IS NULL
        AND ${t.originRunId} IS NULL
        AND ${t.originAgentId} IS NULL
        AND ${t.requesterUserId} IS NOT NULL
        AND ${t.recipientUserId} IS NOT NULL
        AND ${t.reason} IS NOT NULL
        AND ${t.answerFormat} IS NOT NULL
        AND ${t.reTriggerMode} = 'none'
      )`,
    ),
    answerFormatCheck: check(
      "task_clarifications_answer_format_check",
      sql`${t.answerFormat} IS NULL OR ${t.answerFormat} IN ('text', 'choice', 'yes_no')`,
    ),
    statusCheck: check(
      "task_clarifications_status_check",
      sql`${t.status} IN ('open', 'answered', 'cancelled', 'superseded')`,
    ),
    statusShapeCheck: check(
      "task_clarifications_status_shape_check",
      sql`(${t.status} <> 'answered' OR ${t.answeredAt} IS NOT NULL)
        AND (${t.status} NOT IN ('open', 'cancelled') OR ${t.answeredAt} IS NULL)
        AND (${t.status} <> 'cancelled' OR ${t.cancelReason} IS NOT NULL)
        AND ((${t.status} = 'superseded') = (${t.supersededAt} IS NOT NULL))`,
    ),
  }),
);

// ADR-072 (migration 0039): PR-grade, line-anchored, 1-level-threaded review
// comments drafted at an open review gate. A root (parent_id NULL) carries the
// anchor + status; a reply carries neither — enforced by the anchor CHECK
// below. file_path is opaque anchor data, NEVER a filesystem path component.
export const reviewComments = pgTable(
  "review_comments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    // The review-gate visit (pending hitl_requests row) of authoring.
    hitlRequestId: text("hitl_request_id")
      .notNull()
      .references(() => hitlRequests.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    // 1-based gate visit number — iteration tag for re-review carry.
    gateAttempt: integer("gate_attempt").notNull(),
    parentId: text("parent_id").references(
      (): AnyPgColumn => reviewComments.id,
      { onDelete: "cascade" },
    ),
    authorUserId: text("author_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Snapshot — keeps the thread attributable after author deletion.
    authorLabel: text("author_label").notNull(),
    filePath: text("file_path"),
    side: text("side", { enum: ["old", "new"] }),
    line: integer("line"),
    // Server-extracted at POST time; the client value is never trusted.
    lineContent: text("line_content"),
    imagePublicationId: text("image_publication_id"),
    imageAnchor: jsonb("image_anchor").$type<ImageRevisionAnchor>(),
    imageIntent: text("image_intent"),
    imageRequestDigest: text("image_request_digest"),
    body: text("body").notNull(),
    status: text("status", { enum: ["open", "resolved"] })
      .notNull()
      .default("open"),
    resolvedByUserId: text("resolved_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    idxRunCreated: index("review_comments_run_created_idx").on(
      t.runId,
      t.createdAt,
    ),
    idxRunStatus: index("review_comments_run_status_idx").on(t.runId, t.status),
    idxHitlRequest: index("review_comments_hitl_request_idx").on(
      t.hitlRequestId,
    ),
    idxParent: index("review_comments_parent_idx").on(t.parentId),
    imageIntent: uniqueIndex("review_comments_image_intent_uq")
      .on(t.runId, t.authorUserId, t.imageIntent)
      .where(sql`${t.imageIntent} is not null`),
    imagePublication: foreignKey({
      name: "review_comments_media_publication_fk",
      columns: [t.runId, t.imagePublicationId],
      foreignColumns: [mediaPublications.runId, mediaPublications.id],
    }),
    // Each root has one native anchor. Replies inherit their parent's anchor.
    anchorRootCheck: check(
      "review_comments_anchor_root_check",
      sql`(${t.parentId} is null and ${t.filePath} is not null and ${t.side} is not null and ${t.line} is not null and ${t.lineContent} is not null
            and ${t.imagePublicationId} is null and ${t.imageAnchor} is null and ${t.imageIntent} is null and ${t.imageRequestDigest} is null)
          or (${t.parentId} is null and ${t.filePath} is null and ${t.side} is null and ${t.line} is null and ${t.lineContent} is null
            and ${t.imagePublicationId} is not null and ${t.imageAnchor} is not null and ${t.imageIntent} is not null and ${t.imageRequestDigest} is not null
            and jsonb_typeof(${t.imageAnchor}) = 'object' and (${t.imageAnchor}->>'kind' = 'image') is true
            and (${t.imageAnchor}->>'attachmentId' = ${t.imagePublicationId}) is true and ${t.imageRequestDigest} ~ '^[a-f0-9]{64}$')
          or (${t.parentId} is not null and ${t.filePath} is null and ${t.side} is null and ${t.line} is null and ${t.lineContent} is null
            and ${t.imagePublicationId} is null and ${t.imageAnchor} is null and ${t.imageIntent} is null and ${t.imageRequestDigest} is null)`,
    ),
    sideCheck: check(
      "review_comments_side_check",
      sql`${t.side} in ('old', 'new')`,
    ),
    statusCheck: check(
      "review_comments_status_check",
      sql`${t.status} in ('open', 'resolved')`,
    ),
  }),
);

// M30 (ADR-078, migration 0041): answer-only gate-chat transcript at a
// `human`/`form` HITL pause. Sibling of review_comments by design (DD1):
// review_comments' anchor CHECK requires file/line and has no agent author
// role, so chat rows live here. Chat NEVER resolves the HITL and never
// drives status -> Running; `mutation_reverted` flags turns where the L3
// neutrality sensor restored the workspace (ADR-078/DD11).
export const gateChatMessages = pgTable(
  "gate_chat_messages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    hitlRequestId: text("hitl_request_id")
      .notNull()
      .references(() => hitlRequests.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    // 1-based gate visit number — mirrors review_comments.gate_attempt.
    gateAttempt: integer("gate_attempt").notNull(),
    role: text("role", { enum: ["user", "agent"] }).notNull(),
    authorUserId: text("author_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Snapshot — keeps the transcript attributable after author deletion.
    authorLabel: text("author_label").notNull(),
    body: text("body").notNull(),
    acpSessionId: text("acp_session_id"),
    // Monotonic per hitl_request_id — transcript ordering. The
    // UNIQUE(hitl_request_id, seq) below makes a concurrent live-path
    // double-submit a catchable 23505 (-> CONFLICT) instead of a
    // silent duplicate-seq insert + double-prompt.
    seq: integer("seq").notNull(),
    mutationReverted: boolean("mutation_reverted").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxRun: index("gate_chat_messages_run_idx").on(t.runId),
    idxHitlRequest: index("gate_chat_messages_hitl_request_idx").on(
      t.hitlRequestId,
    ),
    roleCheck: check(
      "gate_chat_messages_role_check",
      sql`${t.role} in ('user', 'agent')`,
    ),
    // Serializes concurrent turns at one HITL pause: the second racing insert
    // hits this constraint (23505) and is surfaced as CONFLICT, not a dup row.
    uniqHitlSeq: unique("gate_chat_messages_hitl_seq_unique").on(
      t.hitlRequestId,
      t.seq,
    ),
  }),
);

// ADR-138: a durable coordinator for one ACP-backed gate-chat turn. The
// transcript remains in gate_chat_messages; this table records only ownership
// and terminal outcome so an interrupted prompt can be fenced before a review
// decision freezes its feedback packet.
export const gateChatTurns = pgTable(
  "gate_chat_turns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    hitlRequestId: text("hitl_request_id")
      .notNull()
      .references(() => hitlRequests.id, { onDelete: "cascade" }),
    userMessageId: text("user_message_id")
      .notNull()
      .references(() => gateChatMessages.id, { onDelete: "cascade" }),
    agentMessageId: text("agent_message_id").references(
      () => gateChatMessages.id,
      { onDelete: "set null" },
    ),
    state: text("state", {
      enum: ["pending", "completed", "failed", "aborted"],
    }).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    errorCode: text("error_code"),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxHitlState: index("gate_chat_turns_hitl_state_idx").on(
      t.hitlRequestId,
      t.state,
    ),
    // PostgreSQL is the final concurrency backstop. Reconciliation owns an
    // expired row until cancellation and L3 restore finish, so expiry alone
    // never reopens chat admission or response claim.
    uniqPendingHitl: uniqueIndex("gate_chat_turns_pending_hitl_uq")
      .on(t.hitlRequestId)
      .where(sql`${t.state} = 'pending'`),
    stateCheck: check(
      "gate_chat_turns_state_check",
      sql`${t.state} in ('pending', 'completed', 'failed', 'aborted')`,
    ),
    pendingLeaseCheck: check(
      "gate_chat_turns_pending_lease_check",
      sql`(${t.state} = 'pending' and ${t.leaseExpiresAt} is not null and ${t.completedAt} is null and ${t.errorCode} is null) or (${t.state} <> 'pending' and ${t.leaseExpiresAt} is null)`,
    ),
    terminalStateCheck: check(
      "gate_chat_turns_terminal_state_check",
      sql`(${t.state} = 'pending' and ${t.agentMessageId} is null) or (${t.state} = 'completed' and ${t.agentMessageId} is not null and ${t.completedAt} is not null and ${t.errorCode} is null) or (${t.state} in ('failed', 'aborted') and ${t.agentMessageId} is null and ${t.completedAt} is not null and ${t.errorCode} is not null)`,
    ),
  }),
);

export type HitlRequest = typeof hitlRequests.$inferSelect;

export type Assignment = typeof assignments.$inferSelect;

export type AssignmentStatus = Assignment["status"];

export type AssignmentEvent = typeof assignmentEvents.$inferSelect;

// --- ADR-083: social board substrate ----------------------------------------

// Polymorphic actor pair on all four social tables: no FK to users (a deleted
// user renders as a "former user" fallback); Stage 1 writes user/system only.

export const taskRelations = pgTable(
  "task_relations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    spaceId: text("space_id").references(() => spaces.id, {
      onDelete: "set null",
    }),
    initiativeId: text("initiative_id").references(() => spaceInitiatives.id, {
      onDelete: "set null",
    }),
    fromTaskId: text("from_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: ["blocks", "depends_on", "parent_of", "requires", "duplicate_of"],
    }).notNull(),
    toTaskId: text("to_task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    actorType: text("actor_type", {
      enum: ["user", "agent", "system"],
    }).notNull(),
    actorId: text("actor_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceIdx: index("task_relations_space_idx")
      .on(t.spaceId)
      .where(sql`${t.spaceId} IS NOT NULL`),
    uniqRelation: unique("task_relations_from_kind_to_uq").on(
      t.fromTaskId,
      t.kind,
      t.toTaskId,
    ),
    idxToTask: index("task_relations_to_task_idx").on(t.toTaskId),
    kindCheck: check(
      "task_relations_kind_check",
      sql`${t.kind} in ('blocks', 'depends_on', 'parent_of', 'requires', 'duplicate_of')`,
    ),
    noSelfCheck: check(
      "task_relations_no_self_check",
      sql`${t.fromTaskId} <> ${t.toTaskId}`,
    ),
    actorTypeCheck: check(
      "task_relations_actor_type_check",
      sql`${t.actorType} in ('user', 'agent', 'system')`,
    ),
    actorPairCheck: check(
      "task_relations_actor_pair_check",
      sql`(${t.actorType} = 'system') = (${t.actorId} is null)`,
    ),
  }),
);

export const taskComments = pgTable(
  "task_comments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    actorType: text("actor_type", {
      enum: ["user", "agent", "system"],
    }).notNull(),
    actorId: text("actor_id"),
    body: text("body").notNull(),
    viaOperationId: text("via_operation_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTaskCreated: index("task_comments_task_created_idx").on(
      t.taskId,
      t.createdAt,
    ),
    uniqViaOperation: unique("task_comments_via_operation_uq").on(
      t.viaOperationId,
    ),
    actorTypeCheck: check(
      "task_comments_actor_type_check",
      sql`${t.actorType} in ('user', 'agent', 'system')`,
    ),
    actorPairCheck: check(
      "task_comments_actor_pair_check",
      sql`(${t.actorType} = 'system') = (${t.actorId} is null)`,
    ),
  }),
);

export const TASK_ACTIVITY_EVENT_KINDS = [
  "task_created",
  "comment_added",
  "task_mentioned",
  "relation_added",
  "relation_removed",
  "run_launched",
  // M34 (ADR-089/090): triage verdict / re-queue / dirty-watchdog quarantine.
  "triage_set",
  "triage_requeued",
  "agent_quarantined",
  "experiment_concluded",
  // ADR-140 (migration 0105): PR merged onto target — merged-only board feed
  // (closed/conflict surface via chip + webhook, not task_activity).
  "run_pr_merged",
  // M46 (ADR-142): a conclusive human Evaluation Study verdict was recorded.
  "evaluation_decided",
  // ADR-151: a mentioned agent already held an active run on the task, so the
  // summon was skipped. Written by the agent_triggers consumer (system actor),
  // idempotent by construction — see task_activity_agent_summon_uq.
  "agent_summon_suppressed",
  "statement_accepted",
  "clarification_requested",
  "clarification_answered",
  "clarification_cancelled",
  "task_completed",
  // ADR-207: automatic completion after a confirmed PR merge was refused;
  // deduplicated per (task, run, reason) by task_activity_delivery_refusal_uq.
  "delivery_completion_not_applied",
  // ADR-206: an audited human detach of the task's external source binding.
  "source_detached",
  "backlog_admitted",
  // ADR-255: explicit or verified triage update to a task's execution target.
  "execution_target_changed",
] as const;

export type TaskActivityEventKind = (typeof TASK_ACTIVITY_EVENT_KINDS)[number];

export const taskActivity = pgTable(
  "task_activity",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    actorType: text("actor_type", {
      enum: ["user", "agent", "system"],
    }).notNull(),
    actorId: text("actor_id"),
    eventKind: text("event_kind", {
      enum: TASK_ACTIVITY_EVENT_KINDS,
    }).notNull(),
    agentTargetWitness: jsonb("agent_target_witness").$type<AgentTargetWitness>(),
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTaskCreated: index("task_activity_task_created_idx").on(
      t.taskId,
      t.createdAt,
    ),
    idxProjectCreated: index("task_activity_project_created_idx").on(
      t.projectId,
      t.createdAt,
    ),
    eventKindCheck: check(
      "task_activity_event_kind_check",
      sql`${t.eventKind} in ('task_created', 'comment_added', 'task_mentioned', 'relation_added', 'relation_removed', 'run_launched', 'triage_set', 'triage_requeued', 'agent_quarantined', 'experiment_concluded', 'run_pr_merged', 'evaluation_decided', 'agent_summon_suppressed', 'statement_accepted', 'clarification_requested', 'clarification_answered', 'clarification_cancelled', 'task_completed', 'delivery_completion_not_applied', 'source_detached', 'backlog_admitted', 'execution_target_changed')`,
    ),
    agentTargetWitnessShape: check(
      "task_agent_target_witness_shape",
      sql`${t.agentTargetWitness} IS NULL OR public.valid_task_agent_target_witness(${t.eventKind}, ${t.payload}, ${t.agentTargetWitness}) IS TRUE`,
    ),
    agentTargetRevision: uniqueIndex("task_activity_agent_target_revision_uq")
      .on(t.taskId, sql`(${t.agentTargetWitness}->>'nextTargetRevision')`)
      .where(sql`${t.agentTargetWitness} IS NOT NULL`),
    previousAgentTarget: index("task_activity_previous_agent_idx")
      .on(t.projectId, sql`(${t.agentTargetWitness}#>>'{previous,agentId}')`, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.agentTargetWitness}#>>'{previous,agentId}' IS NOT NULL`),
    nextAgentTarget: index("task_activity_next_agent_idx")
      .on(t.projectId, sql`(${t.agentTargetWitness}#>>'{next,agentId}')`, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.agentTargetWitness}#>>'{next,agentId}' IS NOT NULL`),
    unwitnessedTargetChange: index("task_activity_unwitnessed_target_change_idx")
      .on(t.projectId, t.taskId, t.createdAt.desc(), t.id.desc())
      .where(
        sql`${t.eventKind} = 'execution_target_changed' AND ${t.agentTargetWitness} IS NULL`,
      ),
    uniqBacklogAdmission: uniqueIndex("task_activity_backlog_admission_uq")
      .on(t.taskId, sql`(${t.payload}->>'inputRevision')`)
      .where(sql`${t.eventKind} = 'backlog_admitted'`),
    // ADR-151: the structural backstop for at-least-once event redelivery —
    // the consumer inserts with onConflictDoNothing instead of reading first,
    // so there is no TOCTOU window between "already noted?" and the insert.
    uniqAgentSummon: uniqueIndex("task_activity_agent_summon_uq")
      .on(
        t.taskId,
        sql`(${t.payload}->>'agentId')`,
        sql`(${t.payload}->>'triggerEventId')`,
      )
      .where(sql`${t.eventKind} = 'agent_summon_suppressed'`),
    // ADR-207: one refusal record per (task, run, reason) under at-least-once
    // redelivery of run.pr_merged / run.done.
    uniqDeliveryRefusal: uniqueIndex("task_activity_delivery_refusal_uq")
      .on(
        t.taskId,
        sql`(${t.payload}->>'runId')`,
        sql`(${t.payload}->>'reason')`,
      )
      .where(sql`${t.eventKind} = 'delivery_completion_not_applied'`),
    actorTypeCheck: check(
      "task_activity_actor_type_check",
      sql`${t.actorType} in ('user', 'agent', 'system')`,
    ),
    actorPairCheck: check(
      "task_activity_actor_pair_check",
      sql`(${t.actorType} = 'system') = (${t.actorId} is null)`,
    ),
  }),
);

export const taskSubscribers = pgTable(
  "task_subscribers",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    subscriberType: text("subscriber_type", {
      enum: ["user", "agent"],
    }).notNull(),
    subscriberId: text("subscriber_id").notNull(),
    reason: text("reason", {
      enum: ["creator", "commenter", "mentioned", "manual"],
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqPair: unique("task_subscribers_task_pair_uq").on(
      t.taskId,
      t.subscriberType,
      t.subscriberId,
    ),
    subscriberTypeCheck: check(
      "task_subscribers_type_check",
      sql`${t.subscriberType} in ('user', 'agent')`,
    ),
    reasonCheck: check(
      "task_subscribers_reason_check",
      sql`${t.reason} in ('creator', 'commenter', 'mentioned', 'manual')`,
    ),
  }),
);

export type InboxSourceRef =
  | {
      kind: "stand_incident";
      incidentId: string;
      operationId: string;
      assignmentId: string;
    }
  | {
      kind: "assignment_delivery";
      assignmentId: string;
      deliveryId: string;
      runId: string;
      resultRevision: number;
    }
  | {
      kind: "comment" | "mention";
      taskId: string;
      commentId: string;
      activityId: string;
    }
  | {
      kind: "clarification";
      taskId: string;
      clarificationId: string;
      activityId: string;
    }
  // ADR-207: a confirmed merge whose automatic completion was refused.
  | {
      kind: "delivery_refusal";
      taskId: string;
      runId: string;
      activityId: string;
    };

export const inboxItems = pgTable(
  "inbox_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    recipientType: text("recipient_type", {
      enum: ["user", "agent"],
    }).notNull(),
    recipientId: text("recipient_id").notNull(),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    assignmentDeliveryId: text("assignment_delivery_id").references(
      () => specialistDeliveryReceipts.id,
      { onDelete: "restrict" },
    ),
    standIncidentId: text("stand_incident_id").references(
      () => standIncidentEpisodes.id,
      { onDelete: "restrict" },
    ),
    eventKind: text("event_kind", {
      enum: [
        ...TASK_ACTIVITY_EVENT_KINDS,
        "assignment_result_available",
        "stand_incident_opened",
        "stand_incident_resolved",
      ],
    }).notNull(),
    sourceRef: jsonb("source_ref").$type<InboxSourceRef>().notNull(),
    readAt: timestamp("read_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    nativeIdentity: unique("inbox_items_assignment_delivery_uq").on(
      t.assignmentDeliveryId,
    ),
    incidentIdentity: unique("inbox_items_stand_incident_transition_uq").on(
      t.standIncidentId,
      t.recipientId,
      t.eventKind,
    ),
    owner: check(
      "inbox_items_owner_check",
      sql`(CASE WHEN ${t.standIncidentId} IS NOT NULL THEN
        ${t.assignmentDeliveryId} IS NULL AND ${t.recipientType}='user' AND ${t.taskId} IS NULL
        AND (${t.companyId} IS NULL)<>(${t.projectId} IS NULL)
        AND ${t.eventKind} IN ('stand_incident_opened','stand_incident_resolved')
      ELSE ((${t.assignmentDeliveryId} IS NULL AND ${t.companyId} IS NULL
        AND ${t.projectId} IS NOT NULL AND ${t.taskId} IS NOT NULL
        AND ${t.eventKind} NOT IN ('assignment_result_available','stand_incident_opened','stand_incident_resolved'))
        OR (${t.assignmentDeliveryId} IS NOT NULL AND ${t.eventKind}='assignment_result_available'
        AND ${t.recipientType}='user' AND ((${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.taskId} IS NULL)
        OR (${t.companyId} IS NULL AND ${t.projectId} IS NOT NULL)))) END) IS TRUE`,
    ),
    idxRecipient: index("inbox_items_recipient_idx").on(
      t.recipientType,
      t.recipientId,
      t.readAt,
      t.createdAt,
    ),
    recipientTypeCheck: check(
      "inbox_items_recipient_type_check",
      sql`${t.recipientType} in ('user', 'agent')`,
    ),
    eventKindCheck: check(
      "inbox_items_event_kind_check",
      sql`${t.eventKind} in ('task_created', 'comment_added', 'task_mentioned', 'relation_added', 'relation_removed', 'run_launched', 'triage_set', 'triage_requeued', 'agent_quarantined', 'experiment_concluded', 'run_pr_merged', 'clarification_requested', 'assignment_result_available', 'stand_incident_opened', 'stand_incident_resolved', 'delivery_completion_not_applied')`,
    ),
  }),
);

export type TaskRelationRow = typeof taskRelations.$inferSelect;

export type TaskRelationInsert = typeof taskRelations.$inferInsert;

export type TaskCommentRow = typeof taskComments.$inferSelect;

export type TaskCommentInsert = typeof taskComments.$inferInsert;

export type TaskActivityRow = typeof taskActivity.$inferSelect;

export type TaskActivityInsert = typeof taskActivity.$inferInsert;

export type TaskSubscriberRow = typeof taskSubscribers.$inferSelect;

export type TaskSubscriberInsert = typeof taskSubscribers.$inferInsert;

export type InboxItemRow = typeof inboxItems.$inferSelect;

export type InboxItemInsert = typeof inboxItems.$inferInsert;

export type TaskClarificationRow = typeof taskClarifications.$inferSelect;

export type TaskClarificationInsert = typeof taskClarifications.$inferInsert;

export const taskStatementRevisions = pgTable(
  "task_statement_revisions",
  {
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    statement: jsonb("statement").$type<Record<string, unknown>>().notNull(),
    authorActorType: text("author_actor_type").notNull(),
    authorActorId: text("author_actor_id"),
    viaOperationId: text("via_operation_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.taskId, t.revision] }),
  }),
);

export type TaskStatementRevisionRow =
  typeof taskStatementRevisions.$inferSelect;

// ADR-206: provider-neutral external source identity of a task. Identity is
// (project, kind, instance, external_id); key/scope/url are display inputs only.
export const taskExternalSources = pgTable(
  "task_external_sources",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    sourceKind: text("source_kind").notNull(),
    sourceInstance: text("source_instance").notNull(),
    scopeKey: text("scope_key").notNull(),
    externalId: text("external_id").notNull(),
    externalKey: text("external_key"),
    externalUrl: text("external_url"),
    origin: text("origin", {
      enum: ["import", "backfill", "manual"],
    }).notNull(),
    createdByActorType: text("created_by_actor_type", {
      enum: ["user", "agent", "system"],
    }).notNull(),
    createdByActorId: text("created_by_actor_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    identityUnique: unique("task_external_sources_identity_uq").on(
      t.projectId,
      t.sourceKind,
      t.sourceInstance,
      t.externalId,
    ),
    taskUnique: unique("task_external_sources_task_uq").on(t.taskId),
    shapeCheck: check(
      "task_external_sources_shape_check",
      sql`(${t.sourceKind} ~ '^[a-z][a-z0-9_-]{1,31}$' AND length(${t.sourceInstance}) BETWEEN 1 AND 253 AND ${t.sourceInstance} ~ '^[a-z0-9][a-z0-9._-]*$' AND length(${t.scopeKey}) BETWEEN 1 AND 256 AND length(${t.externalId}) BETWEEN 1 AND 256 AND (${t.externalKey} IS NULL OR length(${t.externalKey}) BETWEEN 1 AND 64) AND (${t.externalUrl} IS NULL OR (length(${t.externalUrl}) <= 2048 AND ${t.externalUrl} ~ '^https://[^/@[:space:]]+(/|$)')) AND ${t.origin} IN ('import','backfill','manual') AND ${t.createdByActorType} IN ('user','agent','system')) IS TRUE`,
    ),
  }),
);

export type TaskExternalSourceRow = typeof taskExternalSources.$inferSelect;

export const inboxReviewReceipts = pgTable(
  "inbox_review_receipts",
  {
    id: text("id")
      .notNull()
      .default(sql`gen_random_uuid()::text`)
      .unique(),
    userId: text("user_id").notNull(),
    requestKey: text("request_key").notNull(),
    digest: text("digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.requestKey] }),
    digest: check(
      "inbox_review_receipt_digest_check",
      sql`${t.digest} ~ '^[a-f0-9]{64}$' AND ${t.requestKey} ~ '^[A-Za-z0-9_.:-]{8,128}$'`,
    ),
  }),
);

export const mediaQuestionSubjects = pgTable(
  "media_question_subjects",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    hitlRequestId: text("hitl_request_id"),
    librarianCardId: text("librarian_card_id").references(
      () => librarianCards.id,
      { onDelete: "cascade" },
    ),
    spaceMessageId: text("space_message_id").references(
      () => spaceDiscussionMessages.id,
      { onDelete: "cascade" },
    ),
    referenceWorktree: jsonb("reference_worktree").$type<{
      runId: string;
      workspaceId: string;
      sourceWitness: string;
    }>(),
  },
  (t) => ({
    scope: unique("media_question_subjects_run_id_uq").on(t.runId, t.id),
    card: index("media_question_subjects_card_idx")
      .on(t.librarianCardId)
      .where(sql`${t.librarianCardId} IS NOT NULL`),
    message: index("media_question_subjects_message_idx")
      .on(t.spaceMessageId)
      .where(sql`${t.spaceMessageId} IS NOT NULL`),
    hitl: foreignKey({
      name: "media_question_subjects_hitl_fk",
      columns: [t.runId, t.hitlRequestId],
      foreignColumns: [hitlRequests.runId, hitlRequests.id],
    }).onDelete("cascade"),
    nativeOwner: check(
      "media_question_subjects_native_owner_check",
      sql`num_nonnulls(${t.hitlRequestId},${t.librarianCardId},${t.spaceMessageId})=1
        AND ${t.id}=coalesce(${t.hitlRequestId},${t.librarianCardId},${t.spaceMessageId})`,
    ),
    conversationWorktree: check(
      "media_question_subjects_reference_worktree_check",
      sql`${t.referenceWorktree} is null or (${t.hitlRequestId} is null
        and jsonb_typeof(${t.referenceWorktree}->'runId') = 'string'
        and jsonb_typeof(${t.referenceWorktree}->'workspaceId') = 'string'
        and ${t.referenceWorktree}->>'sourceWitness' ~ '^[a-f0-9]{64}$') is true`,
    ),
  }),
);

export const hitlMediaUses = pgTable(
  "hitl_media_uses",
  {
    requestId: text("request_id")
      .notNull()
      .references(() => mediaQuestionSubjects.id, { onDelete: "cascade" }),
    fieldId: text("field_id").notNull(),
    role: text("role", { enum: ["author", "answer"] }).notNull(),
    ordinal: integer("ordinal").notNull(),
    sourceKind: text("source_kind", {
      enum: ["publication", "product_revision"],
    }).notNull(),
    sourceId: text("source_id").notNull(),
    publicationId: text("publication_id").references(
      () => mediaPublications.id,
      { onDelete: "set null" },
    ),
    productRevisionId: text("product_revision_id").references(
      () => productArtifactRevisions.id,
      { onDelete: "set null" },
    ),
  },
  (t) => ({
    position: primaryKey({
      name: "hitl_media_uses_position_pk",
      columns: [t.requestId, t.fieldId, t.role, t.ordinal],
    }),
    publication: index("hitl_media_uses_publication_idx").on(t.publicationId),
    productRevision: index("hitl_media_uses_revision_idx").on(
      t.productRevisionId,
    ),
    target: check(
      "hitl_media_uses_source_check",
      sql`${t.ordinal} >= 0 AND ${t.role} IN ('author','answer')
        AND ((${t.sourceKind} = 'publication' AND ${t.productRevisionId} IS NULL
          AND (${t.publicationId} IS NULL OR ${t.publicationId} = ${t.sourceId}))
        OR (${t.sourceKind} = 'product_revision' AND ${t.role} = 'author' AND ${t.publicationId} IS NULL
          AND (${t.productRevisionId} IS NULL OR ${t.productRevisionId} = ${t.sourceId})))`,
    ),
  }),
);

export const hitlMediaUploads = pgTable(
  "hitl_media_uploads",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    requestId: text("request_id").notNull(),
    fieldId: text("field_id").notNull(),
    responderId: text("responder_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    publicationId: text("publication_id").notNull(),
    intentKey: text("intent_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    sha256: text("sha256").notNull(),
    state: text("state", {
      enum: [
        "reserved",
        "uploading",
        "sealed",
        "claimed",
        "released",
        "superseded",
        "expired",
      ],
    }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    ingressUntil: timestamp("ingress_until", { withTimezone: true }),
  },
  (t) => ({
    owner: foreignKey({
      name: "hitl_media_uploads_request_fk",
      columns: [t.runId, t.requestId],
      foreignColumns: [mediaQuestionSubjects.runId, mediaQuestionSubjects.id],
    }).onDelete("cascade"),
    publication: foreignKey({
      name: "hitl_media_uploads_publication_fk",
      columns: [t.runId, t.publicationId],
      foreignColumns: [mediaPublications.runId, mediaPublications.id],
    }).onDelete("cascade"),
    intent: unique("hitl_media_uploads_intent_uq").on(
      t.requestId,
      t.fieldId,
      t.responderId,
      t.intentKey,
    ),
    draftOwner: unique("hitl_media_uploads_draft_owner_uq").on(
      t.requestId,
      t.fieldId,
      t.responderId,
      t.id,
    ),
    publicationIndex: index("hitl_media_uploads_publication_idx").on(
      t.publicationId,
    ),
    deadline: index("hitl_media_uploads_deadline_idx")
      .on(t.expiresAt, t.id)
      .where(sql`${t.state} IN ('reserved','uploading','sealed')`),
    claimed: uniqueIndex("hitl_media_uploads_claimed_uq")
      .on(t.requestId, t.fieldId)
      .where(sql`${t.state} = 'claimed'`),
    shape: check(
      "hitl_media_uploads_shape_check",
      sql`${t.sizeBytes} BETWEEN 0 AND 8388608 AND ${t.sha256} ~ '^[0-9a-f]{64}$' AND
        ${t.requestDigest} ~ '^[0-9a-f]{64}$' AND
        ${t.state} IN ('reserved','uploading','sealed','claimed','released','superseded','expired')`,
    ),
  }),
);

export const hitlMediaDrafts = pgTable(
  "hitl_media_drafts",
  {
    requestId: text("request_id")
      .notNull()
      .references(() => mediaQuestionSubjects.id, { onDelete: "cascade" }),
    fieldId: text("field_id").notNull(),
    responderId: text("responder_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    uploadId: text("upload_id"),
    version: integer("version").notNull().default(0),
  },
  (t) => ({
    owner: primaryKey({
      name: "hitl_media_drafts_owner_pk",
      columns: [t.requestId, t.fieldId, t.responderId],
    }),
    stage: foreignKey({
      name: "hitl_media_drafts_upload_fk",
      columns: [t.requestId, t.fieldId, t.responderId, t.uploadId],
      foreignColumns: [
        hitlMediaUploads.requestId,
        hitlMediaUploads.fieldId,
        hitlMediaUploads.responderId,
        hitlMediaUploads.id,
      ],
    }),
    version: check("hitl_media_drafts_version_check", sql`${t.version} >= 0`),
  }),
);

export const DIALOGUE_ATTACHMENT_OWNER_KINDS = [
  "librarian_message",
  "space_message",
  "specialist_input",
  "gate_chat_message",
] as const;

export type DialogueAttachmentOwnerKind =
  (typeof DIALOGUE_ATTACHMENT_OWNER_KINDS)[number];

export const DIALOGUE_ATTACHMENT_MEDIA_TYPES = [
  "image/png",
  "image/jpeg",
] as const;

export type DialogueAttachmentMediaType =
  (typeof DIALOGUE_ATTACHMENT_MEDIA_TYPES)[number];

export const dialogueAttachments = pgTable(
  "dialogue_attachments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    ownerKind: text("owner_kind", {
      enum: DIALOGUE_ATTACHMENT_OWNER_KINDS,
    }).notNull(),
    librarianMessageId: text("librarian_message_id").references(
      () => librarianMessages.id,
      { onDelete: "cascade" },
    ),
    spaceDiscussionId: text("space_discussion_id"),
    spaceMessageId: text("space_message_id"),
    specialistAssignmentId: text("specialist_assignment_id"),
    specialistInputRevision: integer("specialist_input_revision"),
    gateChatMessageId: text("gate_chat_message_id").references(
      () => gateChatMessages.id,
      { onDelete: "cascade" },
    ),
    ordinal: integer("ordinal").notNull(),
    fileName: text("file_name").notNull(),
    verifiedMediaType: text("verified_media_type", {
      enum: DIALOGUE_ATTACHMENT_MEDIA_TYPES,
    }).notNull(),
    byteSize: integer("byte_size").notNull(),
    sha256: text("sha256").notNull(),
    width: integer("width").notNull(),
    height: integer("height").notNull(),
    contentBytes: dialogueAttachmentBytes("content_bytes"),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceMessageFk: foreignKey({
      name: "dialogue_attachments_space_message_fk",
      columns: [t.spaceDiscussionId, t.spaceMessageId],
      foreignColumns: [
        spaceDiscussionMessages.discussionId,
        spaceDiscussionMessages.id,
      ],
    }).onDelete("cascade"),
    specialistInputFk: foreignKey({
      name: "dialogue_attachments_specialist_input_fk",
      columns: [t.specialistAssignmentId, t.specialistInputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("cascade"),
    ownerKindCheck: check(
      "dialogue_attachments_owner_kind_check",
      sql`${t.ownerKind} IN ('librarian_message', 'space_message', 'specialist_input', 'gate_chat_message')`,
    ),
    ownerXorCheck: check(
      "dialogue_attachments_owner_xor_check",
      sql`(
        (${t.ownerKind} = 'librarian_message'
          AND ${t.librarianMessageId} IS NOT NULL
          AND ${t.spaceDiscussionId} IS NULL
          AND ${t.spaceMessageId} IS NULL
          AND ${t.specialistAssignmentId} IS NULL
          AND ${t.specialistInputRevision} IS NULL
          AND ${t.gateChatMessageId} IS NULL)
        OR (${t.ownerKind} = 'space_message'
          AND ${t.librarianMessageId} IS NULL
          AND ${t.spaceDiscussionId} IS NOT NULL
          AND ${t.spaceMessageId} IS NOT NULL
          AND ${t.specialistAssignmentId} IS NULL
          AND ${t.specialistInputRevision} IS NULL
          AND ${t.gateChatMessageId} IS NULL)
        OR (${t.ownerKind} = 'specialist_input'
          AND ${t.librarianMessageId} IS NULL
          AND ${t.spaceDiscussionId} IS NULL
          AND ${t.spaceMessageId} IS NULL
          AND ${t.specialistAssignmentId} IS NOT NULL
          AND ${t.specialistInputRevision} IS NOT NULL
          AND ${t.gateChatMessageId} IS NULL)
        OR (${t.ownerKind} = 'gate_chat_message'
          AND ${t.librarianMessageId} IS NULL
          AND ${t.spaceDiscussionId} IS NULL
          AND ${t.spaceMessageId} IS NULL
          AND ${t.specialistAssignmentId} IS NULL
          AND ${t.specialistInputRevision} IS NULL
          AND ${t.gateChatMessageId} IS NOT NULL)
      )`,
    ),
    mediaBoundsCheck: check(
      "dialogue_attachments_media_bounds_check",
      sql`(
        ${t.ordinal} >= 0 AND ${t.ordinal} < 6
        AND char_length(${t.fileName}) BETWEEN 1 AND 160
        AND ${t.verifiedMediaType} IN ('image/png', 'image/jpeg')
        AND ${t.byteSize} BETWEEN 1 AND 8388608
        AND (${t.contentBytes} IS NULL OR octet_length(${t.contentBytes}) = ${t.byteSize})
        AND ${t.sha256} ~ '^[a-f0-9]{64}$'
        AND ${t.width} BETWEEN 1 AND 4096
        AND ${t.height} BETWEEN 1 AND 4096
      )`,
    ),
    uniqLibrarianOrd: uniqueIndex("dialogue_attachments_librarian_ord_uq")
      .on(t.librarianMessageId, t.ordinal)
      .where(sql`${t.librarianMessageId} IS NOT NULL`),
    uniqSpaceOrd: uniqueIndex("dialogue_attachments_space_ord_uq")
      .on(t.spaceDiscussionId, t.spaceMessageId, t.ordinal)
      .where(sql`${t.spaceMessageId} IS NOT NULL`),
    uniqSpecialistOrd: uniqueIndex("dialogue_attachments_specialist_ord_uq")
      .on(t.specialistAssignmentId, t.specialistInputRevision, t.ordinal)
      .where(sql`${t.specialistAssignmentId} IS NOT NULL`),
    uniqGateChatOrd: uniqueIndex("dialogue_attachments_gate_chat_ord_uq")
      .on(t.gateChatMessageId, t.ordinal)
      .where(sql`${t.gateChatMessageId} IS NOT NULL`),
    idxCreatedBy: index("dialogue_attachments_created_by_idx").on(
      t.createdByUserId,
    ),
  }),
);

export type DialogueAttachmentRow = typeof dialogueAttachments.$inferSelect;
