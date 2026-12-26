import type { LivePreviewCapture } from "@/lib/product-workspace/live-preview-capture";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  boolean,
  jsonb,
  timestamp,
  uuid,
  integer,
  index,
  uniqueIndex,
  check,
  foreignKey,
  unique,
  primaryKey,
} from "drizzle-orm/pg-core";

import { executionTransferBytes } from "./shared";
import { users } from "./auth";
import { projects } from "./projects";
import { localPackages } from "./flows-packages";
import { runs, tasks, executionAssignments } from "./runs-core";
import { nodeAttempts, artifactInstances } from "./run-attempts-outcomes";
import {
  executionCommands,
  executionRuntimeObjects,
} from "./execution-data-plane";
import { workspaces } from "./workspaces";

import {
  scratchTranscriptClearPredicate,
  scratchTranscriptAssistantPredicate,
} from "@/lib/db/scratch-transcript-predicates";

export type ScratchDialogStatus =
  | "Starting"
  | "WaitingForUser"
  | "Running"
  | "NeedsInput"
  | "Review"
  | "Crashed"
  | "Done"
  | "Abandoned";

export type ScratchMessageRole = "user" | "assistant" | "tool" | "system";

export type ScratchAttachmentKind =
  "issue_url" | "file_path" | "text_note" | "uploaded_file";

export type ScratchPlanMode = "off" | "plan-first";

export type ScratchWorkMode = "auto" | "plan_first" | "manual_approval";

export type ScratchReasoningEffort = "low" | "high" | "extra" | "ultra";

export type ScratchAdapterLaunch = {
  env?: Record<string, string>;
  preArgs?: string[];
  postArgs?: string[];
};

export type ScratchAmbientSource =
  | { tier: "owned"; recordId: string; revision: number }
  | { tier: "indexed"; projectId: string; chunkId: string };

export const scratchRuns = pgTable(
  "scratch_runs",
  {
    runId: text("run_id")
      .primaryKey()
      .references(() => runs.id, { onDelete: "cascade" }),
    // M36 Phase 5 (ADR-097): NULLABLE — exactly one of project_id /
    // local_package_id is set (DB CHECK). A project scratch run keeps
    // project_id; a docked-assistant run rooted at a local-package working dir
    // sets local_package_id and leaves project_id NULL.
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    localPackageId: text("local_package_id").references(
      () => localPackages.id,
      { onDelete: "cascade" },
    ),
    name: text("name"),
    lessonSourcesFromLaunch: boolean("lesson_sources_from_launch")
      .notNull()
      .default(false),
    ambientSources:
      jsonb("ambient_sources").$type<
        readonly (ScratchAmbientSource | null)[]
      >(),
    personalMemoryProtectedAt: timestamp("personal_memory_protected_at", {
      withTimezone: true,
    }),
    personalLessonGeneration: text("personal_lesson_generation"),
    personalLessonProcessedAt: timestamp("personal_lesson_processed_at", {
      withTimezone: true,
    }),
    personalLessonRetryAt: timestamp("personal_lesson_retry_at", {
      withTimezone: true,
    }),
    initialPrompt: text("initial_prompt").notNull(),
    launchKey: text("launch_key"),
    launchDigest: text("launch_digest"),
    // ADR-245: ordinary launch idempotency key — strictly separate from launch_key
    // so product_scratch token origin guards can never fire on ordinary retries.
    launchRequestId: uuid("launch_request_id"),
    launchRequestDigest: text("launch_request_digest"),
    preCreateStage: text("pre_create_stage", {
      enum: [
        "pending_workspace",
        "pending_inputs",
        "ready_for_create",
        "claimed_for_create",
        "create_issued",
        "blocked",
      ],
    }),
    preCreateLeaseToken: uuid("pre_create_lease_token"),
    preCreateLeaseExpiresAt: timestamp("pre_create_lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    preCreateAttempts: integer("pre_create_attempts").notNull().default(0),
    preCreateNextAttemptAt: timestamp("pre_create_next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    preCreateDeadlineAt: timestamp("pre_create_deadline_at", {
      withTimezone: true,
      mode: "date",
    }),
    preCreateIntent:
      jsonb("pre_create_intent").$type<Record<string, unknown>>(),
    branchSourceRunId: text("branch_source_run_id"),
    branchSourceMessageId: text("branch_source_message_id"),
    productSource: jsonb("product_source").$type<{
      runId: string;
      revisionId: string;
      digest: string;
      targetId: string;
      targetLabel: string;
    }>(),
    workMode: text("work_mode", {
      enum: ["auto", "plan_first", "manual_approval"],
    })
      .notNull()
      .default("auto"),
    reasoningEffort: text("reasoning_effort", {
      enum: ["low", "high", "extra", "ultra"],
    })
      .notNull()
      .default("high"),
    planMode: text("plan_mode", { enum: ["off", "plan-first"] })
      .notNull()
      .default("off"),
    linkedTaskId: text("linked_task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    linkedIssueUrl: text("linked_issue_url"),
    baseBranch: text("base_branch").notNull(),
    baseCommit: text("base_commit").notNull(),
    targetBranch: text("target_branch"),
    dialogStatus: text("dialog_status", {
      enum: [
        "Starting",
        "WaitingForUser",
        "Running",
        "NeedsInput",
        "Review",
        "Crashed",
        "Done",
        "Abandoned",
      ],
    })
      .notNull()
      .default("Starting"),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id),
    // ADR-231: per-conversation visibility ('private' | 'project'), default 'private'.
    visibility: text("visibility", { enum: ["private", "project"] })
      .notNull()
      .default("private"),
    visibilityChangedAt: timestamp("visibility_changed_at", {
      withTimezone: true,
      mode: "date",
    }),
    visibilityChangedBy: text("visibility_changed_by").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    errorMetadata: jsonb("error_metadata").$type<Record<string, unknown>>(),
    activePromptIntent: jsonb("active_prompt_intent").$type<
      Record<string, unknown>
    >(),
    lastUserMessageAt: timestamp("last_user_message_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastAgentMessageAt: timestamp("last_agent_message_at", {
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
    // Partial — still serves project scratch rows; the project-less
    // (local_package_id) rows are excluded so a NULL project_id never widens it.
    idxProjectStatus: index("scratch_runs_project_status_idx")
      .on(t.projectId, t.dialogStatus)
      .where(sql`${t.projectId} IS NOT NULL`),
    idxProjectVisibilityOwner: index(
      "scratch_runs_project_visibility_owner_idx",
    )
      .on(t.projectId, t.visibility, t.createdByUserId)
      .where(sql`${t.projectId} IS NOT NULL`),
    idxLocalPackage: index("scratch_runs_local_package_idx")
      .on(t.localPackageId, t.dialogStatus)
      .where(sql`${t.localPackageId} IS NOT NULL`),
    idxRunningIntentSweep: index("scratch_runs_running_intent_sweep_idx")
      .on(t.updatedAt, t.runId)
      .where(sql`${t.dialogStatus} = 'Running'`),
    launchKeyUnique: uniqueIndex("scratch_runs_launch_key_unique")
      .on(t.projectId, t.createdByUserId, t.launchKey)
      .where(sql`${t.launchKey} IS NOT NULL`),
    launchRequestIdUnique: uniqueIndex("scratch_runs_launch_request_id_uq")
      .on(t.projectId, t.createdByUserId, t.launchRequestId)
      .where(
        sql`${t.launchRequestId} IS NOT NULL AND ${t.projectId} IS NOT NULL`,
      ),
    launchRequestLocalPkgUnique: uniqueIndex(
      "scratch_runs_launch_request_local_pkg_uq",
    )
      .on(t.localPackageId, t.createdByUserId, t.launchRequestId)
      .where(
        sql`${t.launchRequestId} IS NOT NULL AND ${t.localPackageId} IS NOT NULL`,
      ),
    preCreateDueIdx: index("scratch_runs_pre_create_due_idx")
      .on(t.preCreateNextAttemptAt, t.runId)
      .where(
        sql`${t.preCreateStage} IN ('pending_workspace', 'pending_inputs', 'ready_for_create', 'claimed_for_create')`,
      ),
    launchRequestIdCheck: check(
      "scratch_runs_launch_request_id_check",
      sql`(${t.launchRequestId} IS NULL) = (${t.launchRequestDigest} IS NULL)
        AND (${t.launchRequestDigest} IS NULL OR ${t.launchRequestDigest} ~ '^[a-f0-9]{64}$')
        AND NOT (${t.launchKey} IS NOT NULL AND ${t.launchRequestId} IS NOT NULL)`,
    ),
    preCreateStageCheck: check(
      "scratch_runs_pre_create_stage_check",
      sql`${t.preCreateStage} IS NULL OR ${t.preCreateStage} IN ('pending_workspace', 'pending_inputs', 'ready_for_create', 'claimed_for_create', 'create_issued', 'blocked')`,
    ),
    preCreateLeaseCheck: check(
      "scratch_runs_pre_create_lease_check",
      sql`${t.preCreateAttempts} >= 0
        AND (${t.preCreateLeaseToken} IS NULL) = (${t.preCreateLeaseExpiresAt} IS NULL)
        AND (${t.preCreateStage} IS DISTINCT FROM 'claimed_for_create' OR ${t.preCreateLeaseToken} IS NOT NULL)`,
    ),
    preCreateIntentCheck: check(
      "scratch_runs_pre_create_intent_check",
      sql`${t.preCreateIntent} IS NULL OR coalesce((
        jsonb_typeof(${t.preCreateIntent}) = 'object'
        AND ${t.preCreateIntent}->'version' = '1'::jsonb
        AND octet_length(${t.preCreateIntent}::text) <= 4194304
      ), false)`,
    ),
    branchSource: foreignKey({
      name: "scratch_runs_branch_source_fk",
      columns: [t.branchSourceRunId, t.branchSourceMessageId],
      foreignColumns: [
        scratchTurnCheckpoints.runId,
        scratchTurnCheckpoints.sourceMessageId,
      ],
    }).onDelete("restrict"),
    branchSourcePair: check(
      "scratch_runs_branch_source_pair",
      sql`(${t.branchSourceRunId} IS NULL) = (${t.branchSourceMessageId} IS NULL) AND ${t.runId} IS DISTINCT FROM ${t.branchSourceRunId}`,
    ),
    branchSourceIndex: index("scratch_runs_branch_source_idx")
      .on(t.branchSourceRunId, t.branchSourceMessageId)
      .where(sql`${t.branchSourceRunId} IS NOT NULL`),
    launchKeyCheck: check(
      "scratch_runs_launch_key_check",
      sql`(${t.launchKey} IS NULL AND ${t.launchDigest} IS NULL) OR
        (${t.projectId} IS NOT NULL AND ${t.launchKey} IS NOT NULL AND
         ${t.launchDigest} IS NOT NULL AND ${t.launchDigest} ~ '^[a-f0-9]{64}$')`,
    ),
    promptIntentShapeCheck: check(
      "scratch_runs_prompt_intent_shape_check",
      sql`${t.activePromptIntent} IS NULL OR coalesce((
        jsonb_typeof(${t.activePromptIntent}) = 'object'
        AND ${t.activePromptIntent}->'version' = '1'::jsonb
        AND octet_length(${t.activePromptIntent}::text) <= 4194304
      ), false)`,
    ),
    // ADR-097: exactly one of project_id / local_package_id (never both, never
    // neither). Mirrors local_packages' own (project_id XOR named) intent.
    ownerXorCheck: check(
      "scratch_runs_owner_xor_check",
      sql`(${t.projectId} IS NOT NULL) <> (${t.localPackageId} IS NOT NULL)`,
    ),
    visibilityCheck: check(
      "scratch_runs_visibility_check",
      sql`${t.visibility} IN ('private', 'project')`,
    ),
    personalLessonDue: index("scratch_runs_personal_lesson_due_idx").on(
      sql`coalesce(${t.personalLessonRetryAt},${t.updatedAt})`,
      t.runId,
    )
      .where(sql`${t.visibility} = 'private' AND ${t.personalLessonGeneration} IS NOT NULL
        AND ${t.personalLessonProcessedAt} IS NULL AND ${t.dialogStatus} IN ('Review','Done','Abandoned')`),
    linkedTaskVisibilityCheck: check(
      "scratch_runs_linked_task_visibility_check",
      sql`${t.linkedTaskId} IS NULL OR ${t.visibility} = 'project'`,
    ),
  }),
);

// Run-detail transparency (T-B1b, migration 0085): generalized from
// `scratch_messages`. Run-kind-agnostic transcript store shared by scratch AND
// flow `ai_coding` node sessions. `run_id` references the general `runs` table
// (scratch_runs.run_id == runs.id, so the rename preserved every existing row);
// `node_attempt_id` is NULL for scratch / single-session runs and set per node
// attempt for flow runs. The unique `(run_id, node_attempt_id, sequence)` uses
// NULLS NOT DISTINCT so scratch (NULL attempt) keeps its `(run_id, sequence)`
// invariant while flow rows are unique per node attempt.
export const runMessages = pgTable(
  "run_messages",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "cascade",
    }),
    sequence: integer("sequence").notNull(),
    senderUserId: text("sender_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    role: text("role", {
      enum: ["user", "assistant", "tool", "system"],
    }).notNull(),
    content: text("content").notNull(),
    // Immutable creation-event anchor for paged node history. The existing
    // supervisorEventId remains the last content mutation for activity feeds.
    firstSupervisorEventId: text("first_supervisor_event_id"),
    supervisorEventId: text("supervisor_event_id"),
    projectionToolKey: text("projection_tool_key"),
    // TRC-06: the per-dispatch identity of a recorded prompt, derived from the
    // owner's existing operation-key function. NULL on every transcript-
    // projector row, which the partial index below leaves unconstrained.
    promptDispatchKey: text("prompt_dispatch_key"),
    // ADR-182: how a USER row reached the agent. The scratch row IS the queued
    // message; `steer_command_id` names the steer that carried a steered row.
    delivery: text("delivery", { enum: ["queued", "prompted", "steered"] }),
    steerCommandId: text("steer_command_id").references(
      () => executionCommands.id,
      { onDelete: "restrict" },
    ),
    viaOperationId: text("via_operation_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxPeekNodeOrder: index("run_messages_peek_node_order_idx")
      .on(
        t.runId,
        t.nodeAttemptId,
        sql`(coalesce(${t.supervisorEventId}, '0')::bigint)`,
        sql`(${t.promptDispatchKey} IS NOT NULL)`,
        t.sequence,
        t.id,
      )
      .where(sql`${t.nodeAttemptId} IS NOT NULL`),
    idxPeekNodeCreationOrder: index("run_messages_peek_node_creation_order_idx")
      .on(
        t.runId,
        t.nodeAttemptId,
        sql`(coalesce(${t.firstSupervisorEventId}, ${t.supervisorEventId}, '0')::bigint)`,
        sql`(${t.promptDispatchKey} IS NOT NULL)`,
        t.sequence,
        t.id,
      )
      .where(sql`${t.nodeAttemptId} IS NOT NULL`),
    idxPeekRunOrder: index("run_messages_peek_run_order_idx").on(
      t.runId,
      t.createdAt,
      t.sequence,
      t.id,
    ),
    idxScratchClear: index("run_messages_scratch_clear_idx")
      .on(t.runId, t.sequence.desc().nullsFirst())
      .where(scratchTranscriptClearPredicate(t)),
    idxScratchAssistant: index("run_messages_scratch_assistant_idx")
      .on(t.runId, t.sequence.desc().nullsFirst())
      .where(scratchTranscriptAssistantPredicate(t)),
    idxProjectionTool: index("run_messages_projection_tool_idx")
      .on(t.runId, t.nodeAttemptId, t.projectionToolKey, t.sequence.desc())
      .where(sql`${t.projectionToolKey} IS NOT NULL`),
    uniqRunNodeAttemptSequence: unique(
      "run_messages_run_node_attempt_sequence_uq",
    )
      .on(t.runId, t.nodeAttemptId, t.sequence)
      .nullsNotDistinct(),
    uniqIdRun: unique("run_messages_id_run_uq").on(t.id, t.runId),
    uniqViaOperation: unique("run_messages_via_operation_uq").on(
      t.viaOperationId,
    ),
    // TRC-06 / EDGE-TRC-03. Idempotency is a CONSTRAINT, not application
    // ordering: a retry from another process must not double-write.
    //
    // The migration declares this index `NULLS NOT DISTINCT`, which drizzle
    // offers only on `unique()` constraints — and a constraint cannot be
    // partial. The clause keeps this index in step with its sequence-key
    // sibling above: under the default NULLS DISTINCT a row whose
    // `node_attempt_id` is NULL would be unique regardless of its dispatch
    // key, silently exempting it. Only the flow dispatcher records prompts
    // today and it always names an attempt, so no such row exists yet — the
    // clause is what stops that from becoming a correctness hole the day one
    // does. Do not "simplify" this to a `unique()` and do not regenerate the
    // migration's DDL from this declaration alone.
    uniqPromptDispatchKey: uniqueIndex("run_messages_prompt_dispatch_key_uq")
      .on(t.runId, t.nodeAttemptId, t.promptDispatchKey)
      .where(sql`${t.promptDispatchKey} IS NOT NULL`),
    deliveryCheck: check(
      "run_messages_delivery_check",
      sql`${t.delivery} IS NULL OR (${t.role} = 'user' AND ${t.delivery} IN ('queued', 'prompted', 'steered'))`,
    ),
    queuedIdx: index("run_messages_queued_idx")
      .on(t.runId, t.sequence)
      .where(sql`${t.delivery} = 'queued'`),
    steerCommandUnique: uniqueIndex("run_messages_steer_command_uq")
      .on(t.steerCommandId)
      .where(sql`${t.steerCommandId} IS NOT NULL`),
  }),
);

// One immutable workspace and transcript boundary per eligible dispatched Scratch prompt.
export const scratchTurnCheckpoints = pgTable(
  "scratch_turn_checkpoints",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    sourceMessageId: text("source_message_id")
      .notNull()
      .references(() => runMessages.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    checkpointCommit: text("checkpoint_commit").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({
      name: "scratch_turn_checkpoints_pk",
      columns: [t.runId, t.sourceMessageId],
    }),
    ordinal: unique("scratch_turn_checkpoints_run_ordinal_uq").on(
      t.runId,
      t.ordinal,
    ),
    shape: check(
      "scratch_turn_checkpoints_shape",
      sql`${t.ordinal} >= 1 AND ${t.checkpointCommit} ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'`,
    ),
  }),
);

// Store changed content once per boundary. A later tool update cannot rewrite the prefix of an older turn.
export const scratchCheckpointMessageVersions = pgTable(
  "scratch_checkpoint_message_versions",
  {
    runId: text("run_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    messageId: text("message_id").notNull(),
    role: text("role", {
      enum: ["user", "assistant", "tool", "system"],
    }).notNull(),
    content: text("content").notNull(),
    sequence: integer("sequence").notNull(),
    firstOrdinal: integer("first_ordinal").notNull(),
    firstInTurn: boolean("first_in_turn").notNull(),
    messageCreatedAt: timestamp("message_created_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => ({
    pk: primaryKey({
      name: "scratch_checkpoint_message_versions_pk",
      columns: [t.runId, t.messageId, t.ordinal],
    }),
    checkpoint: foreignKey({
      name: "scratch_checkpoint_message_versions_checkpoint_fk",
      columns: [t.runId, t.ordinal],
      foreignColumns: [
        scratchTurnCheckpoints.runId,
        scratchTurnCheckpoints.ordinal,
      ],
    }).onDelete("cascade"),
  }),
);

export const runTranscriptStates = pgTable(
  "run_transcript_states",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "cascade",
    }),
    nextSequence: integer("next_sequence").notNull().default(0),
    openTextSequence: integer("open_text_sequence"),
    openThoughtSequence: integer("open_thought_sequence"),
    usageSequence: integer("usage_sequence"),
  },
  (t) => ({
    uniqScope: unique("run_transcript_states_run_attempt_uq")
      .on(t.runId, t.nodeAttemptId)
      .nullsNotDistinct(),
  }),
);

// Back-compat alias (T-B1b). Scratch code reads/writes the same table under the
// historical name (node_attempt_id stays NULL for scratch). The canonical name
// is `runMessages`; the flow transcript projector uses it directly.
export const scratchMessages = runMessages;

export const scratchAttachments = pgTable(
  "scratch_attachments",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    messageId: text("message_id"),
    kind: text("kind", {
      enum: ["issue_url", "file_path", "text_note", "uploaded_file"],
    }).notNull(),
    label: text("label"),
    value: text("value").notNull(),
    fileName: text("file_name"),
    mimeType: text("mime_type"),
    byteSize: integer("byte_size"),
    sha256: text("sha256"),
    storagePath: text("storage_path"),
    ordinal: integer("ordinal"),
    runtimeObjectId: text("runtime_object_id").references(
      () => executionRuntimeObjects.id,
      { onDelete: "set null" },
    ),
    sourceProvenance: jsonb("source_provenance").$type<LivePreviewCapture>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxRun: index("scratch_attachments_run_idx").on(t.runId),
    idxMessage: index("scratch_attachments_message_idx").on(t.messageId),
    idxRuntimeObject: index("scratch_attachments_runtime_object_idx")
      .on(t.runtimeObjectId)
      .where(sql`${t.runtimeObjectId} IS NOT NULL`),
    uqMessageOrdinal: uniqueIndex("scratch_attachments_message_ordinal_uq")
      .on(t.runId, t.messageId, t.ordinal)
      .where(sql`${t.messageId} IS NOT NULL AND ${t.ordinal} IS NOT NULL`),
    uqLaunchOrdinal: uniqueIndex("scratch_attachments_launch_ordinal_uq")
      .on(t.runId, t.ordinal)
      .where(sql`${t.messageId} IS NULL AND ${t.ordinal} IS NOT NULL`),
    ordinalCheck: check(
      "scratch_attachments_ordinal_check",
      sql`${t.ordinal} IS NULL OR ${t.ordinal} >= 0`,
    ),
    messageRunFk: foreignKey({
      name: "scratch_attachments_message_run_fk",
      columns: [t.messageId, t.runId],
      foreignColumns: [runMessages.id, runMessages.runId],
    }).onDelete("cascade"),
  }),
);

// ADR-245 (Migration B 0507): per-turn durable input manifest & publication lease.
export const scratchTurnInputCaptures = pgTable(
  "scratch_turn_input_captures",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    messageId: text("message_id"),
    turnScopeKey: text("turn_scope_key").notNull(),
    requestId: uuid("request_id"),
    requestDigest: text("request_digest"),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "no action" }),
    captureVersion: integer("capture_version").notNull().default(1),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    workspaceId: text("workspace_id").references(() => workspaces.id, {
      onDelete: "set null",
    }),
    workspaceHandle: text("workspace_handle"),
    workspaceGeneration: integer("workspace_generation"),
    manifestDigest: text("manifest_digest").notNull(),
    state: text("state", {
      enum: ["staged", "publishing", "published", "abandoned", "blocked"],
    })
      .notNull()
      .default("staged"),
    leaseToken: uuid("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    deadlineAt: timestamp("deadline_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    lastErrorCode: text("last_error_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uqIdRun: unique("scratch_turn_input_captures_id_run_uq").on(t.id, t.runId),
    uqRunTurnScope: unique("scratch_turn_input_captures_run_scope_uq").on(
      t.runId,
      t.turnScopeKey,
    ),
    messageRunFk: foreignKey({
      name: "scratch_turn_input_captures_message_run_fk",
      columns: [t.messageId, t.runId],
      foreignColumns: [runMessages.id, runMessages.runId],
    }).onDelete("cascade"),
    uqRequestId: uniqueIndex("scratch_turn_input_captures_request_uq")
      .on(t.runId, t.actorUserId, t.requestId)
      .where(sql`${t.requestId} IS NOT NULL`),
    idxDue: index("scratch_turn_input_captures_due_idx")
      .on(t.nextAttemptAt, t.id)
      .where(sql`${t.state} IN ('staged', 'publishing')`),
    idxMessage: index("scratch_turn_input_captures_message_idx")
      .on(t.messageId)
      .where(sql`${t.messageId} IS NOT NULL`),
    idxExecutionAssignment: index(
      "scratch_turn_input_captures_execution_assignment_idx",
    )
      .on(t.executionAssignmentId)
      .where(sql`${t.executionAssignmentId} IS NOT NULL`),
    idxWorkspace: index("scratch_turn_input_captures_workspace_idx")
      .on(t.workspaceId)
      .where(sql`${t.workspaceId} IS NOT NULL`),
    idxActorUser: index("scratch_turn_input_captures_actor_user_idx").on(
      t.actorUserId,
    ),
    stateCheck: check(
      "scratch_turn_input_captures_state_check",
      sql`${t.state} IN ('staged', 'publishing', 'published', 'abandoned', 'blocked')`,
    ),
    digestCheck: check(
      "scratch_turn_input_captures_digest_check",
      sql`${t.manifestDigest} ~ '^[a-f0-9]{64}$'
        AND (${t.requestId} IS NULL) = (${t.requestDigest} IS NULL)
        AND (${t.requestDigest} IS NULL OR ${t.requestDigest} ~ '^[a-f0-9]{64}$')`,
    ),
    shapeCheck: check(
      "scratch_turn_input_captures_shape_check",
      sql`${t.captureVersion} >= 1
        AND ${t.attemptCount} >= 0
        AND char_length(${t.turnScopeKey}) >= 1
        AND (${t.assignmentEpoch} IS NULL OR ${t.executionAssignmentId} IS NOT NULL)
        AND (${t.workspaceGeneration} IS NULL OR ${t.workspaceId} IS NOT NULL)`,
    ),
    leaseCheck: check(
      "scratch_turn_input_captures_lease_check",
      sql`(${t.leaseToken} IS NULL) = (${t.leaseExpiresAt} IS NULL)
        AND (${t.state} <> 'publishing' OR ${t.leaseToken} IS NOT NULL)`,
    ),
  }),
);

// ADR-245 (Migration B 0507): ordered input descriptors + runtime-object proof.
export const scratchTurnInputItems = pgTable(
  "scratch_turn_input_items",
  {
    id: text("id").primaryKey(),
    captureId: text("capture_id").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    kind: text("kind", {
      enum: ["issue_url", "file_path", "text_note", "uploaded_file"],
    }).notNull(),
    label: text("label"),
    value: text("value").notNull(),
    fileName: text("file_name"),
    mimeType: text("mime_type"),
    byteSize: integer("byte_size"),
    sha256: text("sha256"),
    sourceProvenance:
      jsonb("source_provenance").$type<Record<string, unknown>>(),
    runtimeObjectId: text("runtime_object_id").references(
      () => executionRuntimeObjects.id,
      { onDelete: "set null" },
    ),
    runtimeObjectGeneration: integer("runtime_object_generation"),
    publicationState: text("publication_state", {
      enum: ["pending", "reserved", "uploaded", "verified", "failed"],
    })
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uqIdRun: unique("scratch_turn_input_items_id_run_uq").on(t.id, t.runId),
    uqCaptureOrdinal: unique("scratch_turn_input_items_capture_ordinal_uq").on(
      t.captureId,
      t.ordinal,
    ),
    captureRunFk: foreignKey({
      name: "scratch_turn_input_items_capture_run_fk",
      columns: [t.captureId, t.runId],
      foreignColumns: [
        scratchTurnInputCaptures.id,
        scratchTurnInputCaptures.runId,
      ],
    }).onDelete("cascade"),
    idxRuntimeObject: index("scratch_turn_input_items_runtime_object_idx")
      .on(t.runtimeObjectId)
      .where(sql`${t.runtimeObjectId} IS NOT NULL`),
    idxRun: index("scratch_turn_input_items_run_idx").on(t.runId),
    ordinalCheck: check(
      "scratch_turn_input_items_ordinal_check",
      sql`${t.ordinal} >= 0 AND ${t.ordinal} <= 29`,
    ),
    kindCheck: check(
      "scratch_turn_input_items_kind_check",
      sql`${t.kind} IN ('issue_url', 'file_path', 'text_note', 'uploaded_file')`,
    ),
    byteSizeCheck: check(
      "scratch_turn_input_items_byte_size_check",
      sql`${t.byteSize} IS NULL OR (${t.byteSize} >= 0 AND ${t.byteSize} <= 26214400)`,
    ),
    fileMetadataCheck: check(
      "scratch_turn_input_items_file_metadata_check",
      sql`(${t.sha256} IS NULL OR ${t.sha256} ~ '^[a-f0-9]{64}$')
        AND ((${t.kind} = 'uploaded_file' AND ${t.byteSize} IS NOT NULL AND ${t.sha256} IS NOT NULL)
          OR (${t.kind} <> 'uploaded_file' AND ${t.byteSize} IS NULL AND ${t.sha256} IS NULL))`,
    ),
    runtimeObjectCheck: check(
      "scratch_turn_input_items_runtime_object_check",
      sql`${t.runtimeObjectGeneration} IS NULL OR (${t.runtimeObjectId} IS NOT NULL AND ${t.runtimeObjectGeneration} >= 1)`,
    ),
    publicationStateCheck: check(
      "scratch_turn_input_items_pub_state_check",
      sql`${t.publicationState} IN ('pending', 'reserved', 'uploaded', 'verified', 'failed')`,
    ),
  }),
);

// ADR-245 (Migration B 0507): transient bytea staging deleted atomically upon verified publication.
export const scratchTurnInputBytes = pgTable(
  "scratch_turn_input_bytes",
  {
    itemId: text("item_id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    bytes: executionTransferBytes("bytes").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    itemRunFk: foreignKey({
      name: "scratch_turn_input_bytes_item_run_fk",
      columns: [t.itemId, t.runId],
      foreignColumns: [scratchTurnInputItems.id, scratchTurnInputItems.runId],
    }).onDelete("cascade"),
    idxRun: index("scratch_turn_input_bytes_run_idx").on(t.runId),
    bytesLimitCheck: check(
      "scratch_turn_input_bytes_limit_check",
      sql`octet_length(${t.bytes}) <= 26214400 AND ${t.sha256} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const scratchCapabilityProfiles = pgTable(
  "scratch_capability_profiles",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .unique()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    profileDigest: text("profile_digest").notNull(),
    materializedPath: text("materialized_path"),
    selectedMcpIds: jsonb("selected_mcp_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    selectedSkillIds: jsonb("selected_skill_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    selectedRuleIds: jsonb("selected_rule_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    restrictions: jsonb("restrictions")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    adapterLaunch: jsonb("adapter_launch")
      .$type<ScratchAdapterLaunch>()
      .notNull()
      .default({}),
    downgradeNotes: jsonb("downgrade_notes").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
);

export const productArtifactRevisions = pgTable(
  "product_artifact_revisions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    resultId: text("result_id").notNull(),
    revision: integer("revision").notNull(),
    predecessorId: text("predecessor_id"),
    intentKey: text("intent_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    contentDigest: text("content_digest").notNull(),
    assignmentId: text("assignment_id").notNull(),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    turnId: text("turn_id").notNull(),
    title: text("title").notNull(),
    objectId: text("object_id").notNull(),
    artifactId: text("artifact_id").references(() => artifactInstances.id, {
      onDelete: "set null",
    }),
    abandonedAt: timestamp("abandoned_at", {
      withTimezone: true,
      mode: "date",
    }),
    reconcileAfter: timestamp("reconcile_after", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    intent: uniqueIndex("product_artifact_revisions_intent_idx").on(
      t.runId,
      t.intentKey,
    ),
    series: uniqueIndex("product_artifact_revisions_series_idx").on(
      t.runId,
      t.resultId,
      t.revision,
    ),
    artifact: uniqueIndex("product_artifact_revisions_artifact_idx").on(
      t.artifactId,
    ),
    settlement: check(
      "product_artifact_revisions_settlement_check",
      sql`${t.artifactId} IS NULL OR ${t.abandonedAt} IS NULL`,
    ),
    identity: check(
      "product_artifact_revisions_identity_check",
      sql`${t.assignmentEpoch} > 0 AND ${t.revision} > 0 AND
        ((${t.revision} = 1 AND ${t.predecessorId} IS NULL) OR
         (${t.revision} > 1 AND ${t.predecessorId} IS NOT NULL)) AND
        ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.contentDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const productArtifactFeedback = pgTable(
  "product_artifact_feedback",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    revisionId: text("revision_id")
      .notNull()
      .references(() => productArtifactRevisions.id, { onDelete: "cascade" }),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    messageId: text("message_id")
      .notNull()
      .references(() => runMessages.id, { onDelete: "cascade" }),
    targetId: text("target_id").notNull(),
    targetLabel: text("target_label").notNull(),
    requestDigest: text("request_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revision: index("product_artifact_feedback_revision_idx").on(t.revisionId),
    run: index("product_artifact_feedback_run_idx").on(t.runId),
    actor: index("product_artifact_feedback_actor_idx").on(t.actorId),
    message: uniqueIndex("product_artifact_feedback_message_idx").on(
      t.messageId,
    ),
    shape: check(
      "product_artifact_feedback_shape_check",
      sql`${t.targetId} ~ '^[1-9][0-9]{0,2}$' AND length(${t.targetLabel}) BETWEEN 1 AND 96 AND ${t.requestDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const productTaskMaterials = pgTable(
  "product_task_materials",
  {
    id: text("id").primaryKey(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    revisionId: text("revision_id").references(
      () => productArtifactRevisions.id,
      { onDelete: "set null" },
    ),
    kind: text("kind", { enum: ["artifact", "discussion"] }).notNull(),
    fingerprint: text("fingerprint").notNull(),
    discussion:
      jsonb("discussion").$type<
        readonly { id: string; role: "assistant" | "user"; content: string }[]
      >(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    identity: uniqueIndex("product_task_materials_source_idx").on(
      t.taskId,
      t.fingerprint,
    ),
    run: index("product_task_materials_run_idx").on(t.runId),
    revision: index("product_task_materials_revision_idx").on(t.revisionId),
    payload: check(
      "product_task_materials_payload_check",
      sql`((${t.kind}='artifact' AND ${t.discussion} IS NULL) OR
        (${t.kind}='discussion' AND ${t.revisionId} IS NULL AND ${t.discussion} IS NOT NULL AND
          jsonb_typeof(${t.discussion})='array' AND octet_length(${t.discussion}::text) <= 65536)) IS TRUE`,
    ),
  }),
);

export const productTaskMaterialReceipts = pgTable(
  "product_task_material_receipts",
  {
    id: text("id").primaryKey(),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    intentKey: text("intent_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    materialIds: jsonb("material_ids").$type<readonly string[]>().notNull(),
  },
  (t) => ({
    identity: uniqueIndex("product_task_material_receipts_intent_idx").on(
      t.actorId,
      t.projectId,
      t.intentKey,
    ),
    task: index("product_task_material_receipts_task_idx").on(t.taskId),
    project: index("product_task_material_receipts_project_idx").on(
      t.projectId,
    ),
    shape: check(
      "product_task_material_receipts_shape_check",
      sql`${t.requestDigest} ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${t.materialIds})='array' AND jsonb_array_length(${t.materialIds}) BETWEEN 1 AND 2`,
    ),
  }),
);

// S2.9 (ADR-167 D2): a local-package assistant turn extracts at most one
// action, and extracting it SANITIZES the assistant message. The parsed action
// therefore becomes durable intent in that same transaction, so a process that
// dies before the package apply recovers the action instead of losing it, and a
// re-entry can never apply an already settled one twice.
export const flowAssistantActions = pgTable(
  "flow_assistant_actions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    localPackageId: text("local_package_id")
      .notNull()
      .references(() => localPackages.id, { onDelete: "cascade" }),
    // The edit-lock session that authorized this action; a takeover changes it
    // and a pending action is then settled `skipped`, never applied.
    lockGeneration: text("lock_generation").notNull(),
    messageId: text("message_id")
      .notNull()
      .references(() => runMessages.id, { onDelete: "restrict" }),
    action: jsonb("action").$type<Record<string, unknown>>().notNull(),
    state: text("state", {
      enum: ["pending", "applied", "rejected", "skipped"],
    })
      .notNull()
      .default("pending"),
    result: jsonb("result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    messageUnique: unique("flow_assistant_actions_message_uq").on(t.messageId),
    dueIndex: index("flow_assistant_actions_due_idx")
      .on(t.createdAt, t.runId)
      .where(sql`${t.state} = 'pending'`),
    stateCheck: check(
      "flow_assistant_actions_state_check",
      sql`${t.state} IN ('pending', 'applied', 'rejected', 'skipped')
      AND ((${t.completedAt} IS NOT NULL) = (${t.state} <> 'pending'))
      AND length(${t.lockGeneration}) BETWEEN 1 AND 128`,
    ),
  }),
);

export type FlowAssistantActionRow = typeof flowAssistantActions.$inferSelect;

export type ScratchRun = typeof scratchRuns.$inferSelect;

export type RunMessage = typeof runMessages.$inferSelect;

export type RunMessageInsert = typeof runMessages.$inferInsert;

// Back-compat alias (T-B1b) — historical name kept for scratch importers.
export type ScratchMessage = RunMessage;

export type ScratchAttachment = typeof scratchAttachments.$inferSelect;

export type ScratchCapabilityProfile =
  typeof scratchCapabilityProfiles.$inferSelect;
