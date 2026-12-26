import type { AcpContextFailureReason } from "../../../../runtime/acp-context-failure";
import type { TextPreview } from "../../../../runtime/workspace-change-preview";
import type { CompletionGitAnchor } from "@/lib/auto-promotion/completion-policy";
import type { PackageSkillWitness } from "@/lib/capabilities/package-delivery";
import type { NativeKnowledgeActor } from "@/lib/company/types";
import type { FlowActionCompletion } from "@/lib/flows/graph/action-completion";
import type { FlowActionResume } from "@/lib/flows/graph/action-resume";
import type { FlowFinishContinuation } from "@/lib/flows/graph/finish-continuation";
import type { GatePermissionResume } from "@/lib/flows/graph/gate-permission-resume";
import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
} from "@/lib/flows/graph/output-repair";
import type {
  RunResultValidity,
  RunResultProducerKind,
  RunResultInvalidReason,
  RunResultArtifactRef,
} from "@/lib/run-results/types";
import type { WaitJson } from "@/lib/waits/contracts";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  type AnyPgColumn,
  index,
  integer,
  jsonb,
  timestamp,
  bigint,
  boolean,
  unique,
  check,
  foreignKey,
  primaryKey,
  uniqueIndex,
  real,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { platformAcpRunners } from "./platform";
import { projects } from "./projects";
import { flows } from "./flows-packages";
import {
  type DeliveryDiffStat,
  executionAssignments,
  runs,
  tasks,
  type WithheldMcp,
} from "./runs-core";

export type RepoDeliveryRef = {
  sha: string;
  parentCount: number;
  runIds: string[];
  prNumber?: number;
  diffStat?: DeliveryDiffStat;
};

export const flowNodeRestartCheckpoints = pgTable(
  "flow_node_restart_checkpoints",
  {
    assignmentId: text("assignment_id")
      .primaryKey()
      .references((): AnyPgColumn => executionAssignments.id, {
        onDelete: "cascade",
      }),
    attemptId: text("attempt_id")
      .notNull()
      .references((): AnyPgColumn => nodeAttempts.id),
    checkpointSha: text("checkpoint_sha").notNull(),
    previewToken: text("preview_token").notNull(),
    rescueRef: text("rescue_ref"),
  },
  (t) => ({
    byAttempt: index("flow_node_restart_checkpoints_attempt_idx").on(
      t.attemptId,
    ),
  }),
);

export const runCostRollups = pgTable(
  "run_cost_rollups",
  {
    runId: text("run_id")
      .primaryKey()
      .references(() => runs.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    flowId: text("flow_id").references(() => flows.id, {
      onDelete: "set null",
    }),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheCreationTokens: integer("cache_creation_tokens").notNull().default(0),
    resumeInputTokens: integer("resume_input_tokens").notNull().default(0),
    resumeOutputTokens: integer("resume_output_tokens").notNull().default(0),
    resumeCacheReadTokens: integer("resume_cache_read_tokens")
      .notNull()
      .default(0),
    resumeCacheCreationTokens: integer("resume_cache_creation_tokens")
      .notNull()
      .default(0),
    byModel: jsonb("by_model")
      .$type<Record<string, Record<string, number>>>()
      .notNull()
      .default({}),
    bySession: jsonb("by_session")
      .$type<Record<string, Record<string, number>>>()
      .notNull()
      .default({}),
    // ADR-117 (migration 0083): per-runner token breakdown, keyed by the
    // snapshot-derived stable label "<adapter>/<model>" (or "unknown" for cost
    // with no matching run_sessions row). Symmetric to by_model.
    byRunner: jsonb("by_runner")
      .$type<Record<string, Record<string, number>>>()
      .notNull()
      .default({}),
    sourceEventCount: integer("source_event_count").notNull().default(0),
    sourceCursor: text("source_cursor"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxProjectFlow: index("run_cost_rollups_project_flow_idx").on(
      t.projectId,
      t.flowId,
    ),
  }),
);

export const repoDeliveryRollups = pgTable(
  "repo_delivery_rollups",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    branch: text("branch").notNull(),
    bucketStart: timestamp("bucket_start", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    bucketEnd: timestamp("bucket_end", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    commits: integer("commits").notNull().default(0),
    mergePrUnits: integer("merge_pr_units").notNull().default(0),
    additions: bigint("additions", { mode: "number" }).notNull().default(0),
    deletions: bigint("deletions", { mode: "number" }).notNull().default(0),
    deliveryRefs: jsonb("delivery_refs")
      .$type<RepoDeliveryRef[]>()
      .notNull()
      .default([]),
    providerComplete: boolean("provider_complete").notNull().default(true),
    fetchedAt: timestamp("fetched_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    headSha: text("head_sha").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectBranchBucket: unique(
      "repo_delivery_rollups_project_branch_bucket_uq",
    ).on(t.projectId, t.branch, t.bucketStart, t.bucketEnd),
    idxProjectBranchBucket: index(
      "repo_delivery_rollups_project_branch_bucket_idx",
    ).on(t.projectId, t.branch, t.bucketStart),
    idxProjectFetched: index("repo_delivery_rollups_project_fetched_idx").on(
      t.projectId,
      t.fetchedAt,
    ),
    nonNegativeCheck: check(
      "repo_delivery_rollups_non_negative_check",
      sql`${t.commits} >= 0 AND ${t.mergePrUnits} >= 0 AND ${t.additions} >= 0 AND ${t.deletions} >= 0`,
    ),
    bucketOrderCheck: check(
      "repo_delivery_rollups_bucket_order_check",
      sql`${t.bucketEnd} > ${t.bucketStart}`,
    ),
  }),
);

export type RunScheduleOverlapPolicy = "skip" | "queue_one" | "start_anyway";

export type RunScheduleFireOutcome =
  | "launched"
  | "queued_pending"
  | "catchup_queued"
  | "skipped_task_busy"
  | "skipped_cap"
  | "skipped_target_terminal"
  | "skipped_crashed"
  | "skipped_flagged"
  | "skipped_clarification_pending"
  | "skipped_blocked"
  | "skipped_unconfigured"
  | "launch_failed"
  | "incompatible_disabled"
  | "dispatching";

export const runSchedules = pgTable(
  "run_schedules",
  {
    revision: integer("revision").notNull().default(1),
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    cronExpr: text("cron_expr").notNull(),
    timezone: text("timezone").notNull(),
    overlapPolicy: text("overlap_policy", {
      enum: ["skip", "queue_one", "start_anyway"],
    })
      .notNull()
      .default("skip"),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    enabled: boolean("enabled").notNull().default(true),
    nextFireAt: timestamp("next_fire_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    queueOnePending: boolean("queue_one_pending").notNull().default(false),
    queuedFireAt: timestamp("queued_fire_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastFiredAt: timestamp("last_fired_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastFireOutcome: text("last_fire_outcome", {
      enum: [
        "launched",
        "queued_pending",
        "catchup_queued",
        "skipped_task_busy",
        "skipped_cap",
        "skipped_target_terminal",
        "skipped_crashed",
        "skipped_flagged",
        "skipped_clarification_pending",
        "skipped_blocked",
        "skipped_unconfigured",
        "launch_failed",
        "incompatible_disabled",
        "dispatching",
      ],
    }),
    lastFireError: text("last_fire_error"),
    lastRunId: text("last_run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revisionCheck: check(
      "run_schedules_revision_check",
      sql`${t.revision} >= 1`,
    ),
    idxProject: index("run_schedules_project_idx").on(t.projectId),
    idxTask: index("run_schedules_task_idx").on(t.taskId),
    idxDue: index("run_schedules_due_idx").on(t.enabled, t.nextFireAt),
    idxLastRun: index("run_schedules_last_run_idx").on(t.lastRunId),
  }),
);

export type RunSchedule = typeof runSchedules.$inferSelect;

export const runScheduleAttempts = pgTable(
  "run_schedule_attempts",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    originalScheduleId: text("original_schedule_id").notNull(),
    scheduleId: text("schedule_id").references(() => runSchedules.id, {
      onDelete: "set null",
    }),
    scheduleRevision: integer("schedule_revision").notNull(),
    triggerKind: text("trigger_kind", {
      enum: ["legacy", "cron", "manual"],
    }).notNull(),
    occurrenceStamp: text("occurrence_stamp").notNull(),
    manualOperationId: text("manual_operation_id"),
    outcome: text("outcome").$type<RunScheduleFireOutcome>().notNull(),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    runId: text("run_id"),
    createdAt: timestamp("created_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => ({
    history: index("run_schedule_attempt_history_idx").on(
      t.projectId,
      t.originalScheduleId,
      t.createdAt,
      t.id,
    ),
    scheduleIdx: index("run_schedule_attempt_schedule_idx")
      .on(t.scheduleId)
      .where(sql`${t.scheduleId} IS NOT NULL`),
    activeIdx: index("run_schedule_attempt_active_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.outcome} IN ('dispatching','catchup_queued')`),
    occurrence: unique("run_schedule_attempt_occurrence_uq").on(
      t.originalScheduleId,
      t.occurrenceStamp,
    ),
    operation: unique("run_schedule_attempt_manual_uq").on(t.manualOperationId),
    shape: check(
      "run_schedule_attempt_shape_check",
      sql`
      ${t.scheduleRevision} > 0 AND ${t.triggerKind} IN ('legacy','cron','manual')
      AND (${t.manualOperationId} IS NULL OR ${t.triggerKind} = 'manual')
      AND (${t.scheduleId} IS NULL OR ${t.scheduleId} = ${t.originalScheduleId})
      AND ${t.outcome} IN ('launched','queued_pending','catchup_queued','skipped_task_busy','skipped_cap',
        'skipped_target_terminal','skipped_crashed','skipped_flagged','skipped_clarification_pending',
        'skipped_blocked','skipped_unconfigured','launch_failed','incompatible_disabled','dispatching')`,
    ),
  }),
);

// --- M11a: Flow graph v1 execution ledger (ADR-027 / ADR-028) -------------

// M11c (ADR-032): one resolved verdict per declared capability class, captured
// in node_attempts.enforcement_snapshot at launch/first-attempt.
export type EnforcementSnapshotEntry = {
  class:
    | "mcps"
    | "tools"
    | "skills"
    | "restrictions"
    | "permissionMode"
    | "workspaceAccess"
    | "hooks";
  declared: "strict" | "instruct" | "off";
  capability: "enforced" | "instructed" | "unsupported";
  verdict: "enforced" | "instructed" | "refused";
};

// Append-only per-node-attempt ledger written by the graph runner. `attempt`
// auto-increments per (run, node); rework never mutates a prior row.
export const nodeAttempts = pgTable(
  "node_attempts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    // The DB column is plain text (no CHECK), so this enum is TS-level only.
    nodeType: text("node_type", {
      enum: [
        "ai_coding",
        "cli",
        "check",
        "judge",
        "human",
        "form",
        "orchestrator",
        "consensus",
        "wait",
        "publish",
      ],
    }).notNull(),
    attempt: integer("attempt").notNull().default(1),
    // PascalCase node-lifecycle vocabulary. Distinct from gate_results.status.
    status: text("status", {
      enum: [
        "Pending",
        "Running",
        "Succeeded",
        "Failed",
        "NeedsInput",
        "Reworked",
        "Stale",
      ],
    })
      .notNull()
      .default("Pending"),
    decision: text("decision"),
    workspacePolicy: text("workspace_policy", {
      enum: ["keep", "rewind-to-node-checkpoint", "fresh-attempt"],
    }),
    reworkFromNode: text("rework_from_node"),
    acpSessionId: text("acp_session_id"),
    // M30 (ADR-079): namespaced dangling checkpoint ref
    // (refs/maister/checkpoints/<runId>/<nodeAttemptId>) captured before the
    // attempt; rewind target is `<ref>^`. Nullable for pre-M30 rows and node
    // types without workspace capture.
    checkpointRef: text("checkpoint_ref"),
    // ADR-160: the branch HEAD at the instant a human CLAIM row was appended
    // (ADR-030 takeover and ADR-160 rework claim alike). Written only on claim
    // rows — the return compares it against the live tip to tell whether the
    // operator actually committed anything, which the merge-base range cannot:
    // a finished run's branch already carries every commit the flow made.
    // Nullable: rows claimed before this column existed, and claims where the
    // SHA could not be read, fall back to the historical merge-base count.
    claimHeadSha: text("claim_head_sha"),
    // M30 (ADR-081): effective session policy snapshot for this attempt
    // (rework-transition > node > flow defaults > engine default `resume`).
    // The DB column is plain text (no CHECK), so this enum is TS-level only.
    sessionPolicy: text("session_policy", {
      enum: ["resume", "new_session"],
    }),
    // M30 (ADR-081): true when `resume` was requested but the prior session
    // was gone/unresumable and the engine fell back to a new session.
    sessionFallback: boolean("session_fallback").notNull().default(false),
    // M30 (ADR-080): true when this attempt was auto-scheduled by
    // retry_policy after a retryable failure (vs user/rework initiated).
    autoRetry: boolean("auto_retry").notNull().default(false),
    stdout: text("stdout"),
    actionCompletion: jsonb("action_completion").$type<FlowActionCompletion>(),
    actionPromptOrdinal: integer("action_prompt_ordinal").notNull().default(0),
    actionResume: jsonb("action_resume").$type<FlowActionResume>(),
    finishContinuation: jsonb(
      "finish_continuation",
    ).$type<FlowFinishContinuation>(),
    completionGitAnchor: jsonb(
      "completion_git_anchor",
    ).$type<CompletionGitAnchor>(),
    // The final Mustache-resolved prompt sent to an ai_coding/judge node,
    // captured at dispatch (migration 0053). Null for cli/check/human nodes and
    // for attempts created before the column shipped.
    resolvedPrompt: text("resolved_prompt"),
    // ADR-118 (migration 0086): the attempt number at which this node's CURRENT
    // rework epoch began. NULL ⇒ baseline 0 (byte-identical to pre-ADR-118). The
    // effective attempt count the loop bounds against is
    // `attempt - (rework_baseline ?? 0)`; appendNodeAttempt carries it forward,
    // a human-node rework with `resetTargets` re-stamps it to the target's
    // current attempt count → a fresh maxLoops budget.
    reworkBaseline: integer("rework_baseline"),
    vars: jsonb("vars").$type<Record<string, unknown>>().notNull().default({}),
    exitCode: integer("exit_code"),
    errorCode: text("error_code"),
    errorReason: text("error_reason", {
      enum: ["context_exhausted", "max_output_tokens"],
    }),
    // M11b (ADR-030): takeover columns — populated ONLY on the human_review
    // node's takeover attempt. `owner_user_id` records the claiming user;
    // `base_ref`/`returned_commits`/`returned_diff` capture the raw
    // `git merge-base`/`git log`/`git diff` text on return. All nullable.
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    baseRef: text("base_ref"),
    returnedCommits: text("returned_commits"),
    returnedDiff: text("returned_diff"),
    // M11c (ADR-032): append-only audit of the resolved per-capability-class
    // enforcement verdicts at launch/first-attempt. Written on BOTH the pass
    // and refusal paths; never a mutable mirror of a YAML field. Nullable for
    // pre-M11c rows and non-capability nodes (cli/check/human).
    enforcementSnapshot: jsonb("enforcement_snapshot").$type<
      EnforcementSnapshotEntry[]
    >(),
    // M14 (ADR-041): scoped capability materialization plan written by the
    // launch pipeline before ACP session spawn. Null for pre-M14 rows and
    // node types that do not trigger capability materialization (cli/check).
    materializationPlan: jsonb(
      "materialization_plan",
    ).$type<MaterializationPlan | null>(),
    // Native role attribution belongs to this attempt, independently of the Flow's launch source agent.
    knowledgeActor: jsonb(
      "knowledge_actor",
    ).$type<NativeKnowledgeActor | null>(),
    // ADR-162 (migration 0127): which structured-output contract judged this
    // attempt. Written on the SAME ledger UPDATE that closes the attempt, on
    // the success path AND on the seam-failure path; markNodeReworked never
    // clears it. NULL means the node declared no `output.result`, the row
    // predates the column, or the seam failed before the schema was resolved
    // (no identity exists then). Engine metadata — deliberately NOT in `vars`,
    // which is the flow-visible plane, and not projected into any client DTO.
    outputContract: jsonb(
      "output_contract",
    ).$type<NodeAttemptOutputContract | null>(),
    // ADR-252 (migration 0544): compact, public-safe bounded metadata for
    // same-attempt AI output repair (<= 65,536 bytes; no raw prompt text).
    outputRepair: jsonb(
      "output_repair",
    ).$type<NodeAttemptOutputRepair | null>(),
    // ADR-252 (migration 0544): private ephemeral working state for output
    // repair (baseline hashes, retained structured output, current pending
    // prompt/verification). Never projected into client DTOs.
    outputRepairSnapshot: jsonb(
      "output_repair_snapshot",
    ).$type<NodeAttemptOutputRepairSnapshot | null>(),
    // ADR-166 (migration 0130): the assignment epoch this attempt ran under —
    // stamped at attempt start, immutable.
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    waitOwnerUnique: unique("node_attempts_wait_owner_uq").on(t.runId, t.id),
    uniqRunNodeAttempt: unique("node_attempts_run_node_attempt_uq").on(
      t.runId,
      t.nodeId,
      t.attempt,
    ),
    knowledgeActorCheck: check(
      "node_attempts_knowledge_actor_check",
      sql`${t.knowledgeActor} IS NULL OR (jsonb_typeof(${t.knowledgeActor})='object' AND ${t.knowledgeActor}->'schemaVersion'='1'::jsonb AND jsonb_typeof(${t.knowledgeActor}->'agentId')='string' AND length(${t.knowledgeActor}->>'agentId') BETWEEN 1 AND 192 AND jsonb_typeof(${t.knowledgeActor}->'packageInstallId')='string' AND length(${t.knowledgeActor}->>'packageInstallId') BETWEEN 1 AND 128 AND jsonb_typeof(${t.knowledgeActor}->'packageName')='string' AND length(${t.knowledgeActor}->>'packageName') BETWEEN 1 AND 128 AND jsonb_typeof(${t.knowledgeActor}->'definitionSha256')='string' AND ${t.knowledgeActor}->>'definitionSha256' ~ '^[a-f0-9]{64}$' AND ${t.knowledgeActor} - ARRAY['schemaVersion','agentId','packageInstallId','packageName','definitionSha256']='{}'::jsonb AND pg_column_size(${t.knowledgeActor})<=8192) IS TRUE`,
    ),
    actionPromptOrdinalCheck: check(
      "node_attempts_action_prompt_ordinal_check",
      sql`${t.actionPromptOrdinal} >= 0`,
    ),
    actionCompletionCheck: check(
      "node_attempts_action_completion_check",
      sql`${t.actionCompletion} IS NULL OR (jsonb_typeof(${t.actionCompletion}) = 'object' AND ${t.actionCompletion}->'version' = '1'::jsonb AND ${t.actionCompletion}->'promptOrdinal' = to_jsonb(${t.actionPromptOrdinal}) AND jsonb_typeof(${t.actionCompletion}->'result') = 'object' AND jsonb_typeof(${t.actionCompletion}->'result'->'ok') = 'boolean' AND jsonb_typeof(${t.actionCompletion}->'originalOutput') = 'object') IS TRUE`,
    ),
    finishContinuationCheck: check(
      "node_attempts_finish_continuation_check",
      sql`${t.finishContinuation} IS NULL OR (jsonb_typeof(${t.finishContinuation}) = 'object' AND ${t.finishContinuation}->'version' = '1'::jsonb AND jsonb_typeof(${t.finishContinuation}->'targetNodeId') IN ('string', 'null') AND jsonb_typeof(${t.finishContinuation}->'injectedVars') = 'object' AND (${t.finishContinuation}->'sessionPolicy' = 'null'::jsonb OR ${t.finishContinuation}->>'sessionPolicy' IN ('resume', 'new_session')) AND jsonb_typeof(${t.finishContinuation}->'autoRetry') = 'boolean') IS TRUE`,
    ),
    actionResumeCheck: check(
      "node_attempts_action_resume_check",
      sql`${t.actionResume} IS NULL OR (jsonb_typeof(${t.actionResume}) = 'object' AND ${t.actionResume}->'version' = '1'::jsonb AND ((${t.actionResume}->>'kind' = 'clarification' AND jsonb_typeof(${t.actionResume}->'questionId')='string' AND jsonb_typeof(${t.actionResume}->'sourceIncarnationId')='string' AND (${t.actionResume}->'answer'='null'::jsonb OR (jsonb_typeof(${t.actionResume}->'answer')='object' AND jsonb_typeof(${t.actionResume}->'answer'->'inputRevision')='number' AND ${t.actionResume}->'answer'->>'inputSha256' ~ '^[a-f0-9]{64}$' AND ${t.actionResume}->'answer'->>'receiptSha256' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${t.actionResume}->'answer'->'checkpointCommandId')='string'))) OR (${t.actionResume}->>'kind' = 'node_question' AND jsonb_typeof(${t.actionResume}->'questionId')='string' AND jsonb_typeof(${t.actionResume}->'checkpointCommandId')='string' AND jsonb_typeof(${t.actionResume}->'sourceIncarnationId')='string') OR (${t.actionResume}->>'kind' = 'interrupt' AND ${t.actionResume}->>'cause' IN ('operator', 'host_pressure')) OR (${t.actionResume}->>'kind' = 'orchestrator' AND (NOT (${t.actionResume} ? 'permissionResult') OR (jsonb_typeof(${t.actionResume}->'permissionResult') = 'object' AND ${t.actionResume}->'permissionResult'->'version' = '1'::jsonb AND ${t.actionResume}->'permissionResult'->>'kind' = 'permission_result' AND ${t.actionPromptOrdinal} > 0 AND ${t.actionResume}->'permissionResult'->'promptOrdinal' = to_jsonb(${t.actionPromptOrdinal} - 1) AND ${t.actionResume}->'permissionResult'->>'sourceCommandId' = ${t.actionResume}->>'sourceCommandId' AND ${t.actionResume}->'permissionResult'->>'sourceAssignmentId' = ${t.actionResume}->>'sourceAssignmentId' AND ${t.actionResume}->'permissionResult'->>'resumeSessionId' = ${t.actionResume}->>'resumeSessionId' AND jsonb_typeof(${t.actionResume}->'permissionResult'->'assignmentId') = 'string' AND jsonb_typeof(${t.actionResume}->'permissionResult'->'hitlRequestId') = 'string' AND jsonb_typeof(${t.actionResume}->'permissionResult'->'sourceRequestId') = 'string' AND jsonb_typeof(${t.actionResume}->'permissionResult'->'optionId') = 'string' AND jsonb_typeof(${t.actionResume}->'permissionResult'->'inputCommandId') = 'string' AND jsonb_typeof(${t.actionResume}->'permissionResult'->'checkpointCommandId') = 'string' AND jsonb_typeof(${t.actionResume}->'permissionResult'->'sourceIncarnationId') = 'string'))) OR ((${t.actionResume}->>'kind' = 'permission' OR (${t.actionResume}->>'kind' = 'permission_continue' AND ${t.actionPromptOrdinal} > 0 AND jsonb_typeof(${t.actionResume}->'checkpointCommandId') = 'string' AND jsonb_typeof(${t.actionResume}->'inputCommandId') = 'string' AND jsonb_typeof(${t.actionResume}->'sourceIncarnationId') = 'string') OR (${t.actionResume}->>'kind' = 'permission_result' AND ${t.actionCompletion}->>'commandId' = ${t.actionResume}->>'sourceCommandId' AND jsonb_typeof(${t.actionResume}->'checkpointCommandId') = 'string' AND jsonb_typeof(${t.actionResume}->'inputCommandId') = 'string' AND jsonb_typeof(${t.actionResume}->'sourceIncarnationId') = 'string')) AND jsonb_typeof(${t.actionResume}->'hitlRequestId') = 'string' AND jsonb_typeof(${t.actionResume}->'sourceRequestId') = 'string' AND jsonb_typeof(${t.actionResume}->'optionId') = 'string') OR (${t.actionResume}->>'kind' = 'output_repair' AND ${t.actionPromptOrdinal} > 0 AND jsonb_typeof(${t.actionResume}->'round') = 'number' AND (${t.actionResume}->>'round') ~ '^[1-5]$' AND jsonb_typeof(${t.actionResume}->'sourceIncarnationId') = 'string' AND length(${t.actionResume}->>'sourceIncarnationId') BETWEEN 1 AND 128 AND ${t.actionResume}->>'promptSha256' ~ '^[a-f0-9]{64}$' AND ${t.actionResume}->>'onSessionUnavailable' IN ('fail', 'new_session') AND ${t.actionResume}->>'workspacePreserved' = 'true' AND ${t.actionResume}->>'dispatchMode' IN ('live_reuse', 'session_resume', 'fresh_fallback') AND (NOT (${t.actionResume} ? 'fallbackPromptSha256') OR ${t.actionResume}->>'fallbackPromptSha256' ~ '^[a-f0-9]{64}$') AND (${t.actionResume}->>'dispatchMode' <> 'fresh_fallback' OR (${t.actionResume}->>'onSessionUnavailable' = 'new_session' AND ${t.actionResume}->>'fallbackPromptSha256' ~ '^[a-f0-9]{64}$')))) AND jsonb_typeof(${t.actionResume}->'sourceCommandId') = 'string' AND jsonb_typeof(${t.actionResume}->'sourceAssignmentId') = 'string' AND ${t.actionResume}->>'assignmentId' = ${t.executionAssignmentId} AND ${t.actionResume}->'promptOrdinal' = to_jsonb(${t.actionPromptOrdinal}) AND jsonb_typeof(${t.actionResume}->'resumeSessionId') = 'string') IS TRUE`,
    ),
    contextFailureReasonCheck: check(
      "node_attempts_context_failure_reason_check",
      sql`${t.errorReason} IS NULL OR (${t.errorCode} = 'ACP_PROTOCOL' AND ${t.errorReason} IN ('context_exhausted', 'max_output_tokens')) IS TRUE`,
    ),
    outputRepairCheck: check(
      "node_attempts_output_repair_check",
      sql`${t.outputRepair} IS NULL OR (jsonb_typeof(${t.outputRepair}) = 'object' AND ${t.outputRepair}->'schemaVersion' = '1'::jsonb AND ${t.outputRepair}->>'status' IN ('pending','running','repaired','exhausted','session_unavailable','non_recoverable','cancelled') AND jsonb_typeof(${t.outputRepair}->'maxTurns') = 'number' AND (${t.outputRepair}->>'maxTurns') ~ '^[0-5]$' AND jsonb_typeof(${t.outputRepair}->'usedTurns') = 'number' AND (${t.outputRepair}->>'usedTurns') ~ '^[0-5]$' AND (${t.outputRepair}->>'usedTurns')::int <= (${t.outputRepair}->>'maxTurns')::int AND jsonb_typeof(${t.outputRepair}->'originalFailure') = 'object' AND jsonb_typeof(${t.outputRepair}->'rounds') = 'array' AND jsonb_array_length(${t.outputRepair}->'rounds') = (${t.outputRepair}->>'usedTurns')::int AND pg_column_size(${t.outputRepair}) <= 65536) IS TRUE`,
    ),
    outputRepairSnapshotCheck: check(
      "node_attempts_output_repair_snapshot_check",
      sql`${t.outputRepairSnapshot} IS NULL OR (jsonb_typeof(${t.outputRepairSnapshot}) = 'object' AND ${t.outputRepairSnapshot}->'schemaVersion' = '1'::jsonb AND (${t.outputRepairSnapshot} - ARRAY['schemaVersion','validStructuredOutput','workspaceFileBaseline','pendingPrompt','pendingVerification']) = '{}'::jsonb) IS TRUE`,
    ),
    idxRun: index("node_attempts_run_idx").on(t.runId),
    idxAssignment: index("node_attempts_assignment_idx").on(
      t.executionAssignmentId,
    ),
  }),
);

// ADR-216: an occurrence belongs to one exact project, run and Flow attempt.
export const runAutonomousDecisions = pgTable(
  "run_autonomous_decisions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull(),
    projectId: text("project_id").notNull(),
    action: text("action", {
      enum: ["promote", "finalize_pr", "fail"],
    }).notNull(),
    phase: text("phase", {
      enum: ["refused", "claimed", "observed"],
    }).notNull(),
    reason: text("reason").notNull(),
    projectRevision: integer("project_revision").notNull(),
    platformRevision: integer("platform_revision").notNull(),
    witness: jsonb("witness").$type<Record<string, WaitJson>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    owner: foreignKey({
      columns: [t.projectId, t.runId],
      foreignColumns: [runs.projectId, runs.id],
      name: "run_autonomous_decisions_owner_fk",
    }).onDelete("cascade"),
    scope: unique("run_autonomous_decisions_scope_uq").on(
      t.projectId,
      t.runId,
      t.id,
    ),
    runHistory: index("run_autonomous_decisions_history_idx").on(
      t.runId,
      t.createdAt,
      t.id,
    ),
    realized: index("run_autonomous_decisions_realized_idx")
      .on(t.projectId, t.createdAt, t.id)
      .where(sql`${t.phase} = 'observed'`),
    shape: check(
      "run_autonomous_decisions_shape_chk",
      sql`
      ${t.action} IN ('promote','finalize_pr','fail') AND ${t.phase} IN ('refused','claimed','observed')
      AND ${t.projectRevision} >= 0 AND ${t.platformRevision} >= 0
      AND jsonb_typeof(${t.witness}) = 'object' AND octet_length(${t.witness}::text) <= 16384
      AND length(${t.reason}) BETWEEN 1 AND 128
    `,
    ),
  }),
);

export const runAutonomousReversals = pgTable(
  "run_autonomous_reversals",
  {
    id: text("id").primaryKey(),
    decisionId: text("decision_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    reportedBy: text("reported_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    providerActorId: text("provider_actor_id").notNull(),
    providerPrNumber: integer("provider_pr_number").notNull(),
    deliveredCommit: text("delivered_commit").notNull(),
    revertCommit: text("revert_commit").notNull(),
    verifiedAt: timestamp("verified_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    reversedAt: timestamp("reversed_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    owner: foreignKey({
      columns: [t.projectId, t.runId, t.decisionId],
      foreignColumns: [
        runAutonomousDecisions.projectId,
        runAutonomousDecisions.runId,
        runAutonomousDecisions.id,
      ],
      name: "run_autonomous_reversals_owner_fk",
    }).onDelete("cascade"),
    logicalReversal: unique("run_autonomous_reversals_commit_uq").on(
      t.decisionId,
      t.revertCommit,
    ),
    period: index("run_autonomous_reversals_period_idx").on(
      t.projectId,
      t.reversedAt,
      t.id,
    ),
    shape: check(
      "run_autonomous_reversals_shape_chk",
      sql`
      ${t.providerPrNumber} > 0 AND
      ${t.deliveredCommit} ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' AND
      ${t.revertCommit} ~ '^([0-9a-f]{40}|[0-9a-f]{64})$' AND
      ${t.deliveredCommit} <> ${t.revertCommit}
    `,
    ),
  }),
);

export const nodeAttemptCostRollups = pgTable(
  "node_attempt_cost_rollups",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    nodeAttemptId: text("node_attempt_id")
      .notNull()
      .references(() => nodeAttempts.id, { onDelete: "cascade" }),
    nodeId: text("node_id").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
    cacheCreationTokens: integer("cache_creation_tokens").notNull().default(0),
    resumeInputTokens: integer("resume_input_tokens").notNull().default(0),
    resumeOutputTokens: integer("resume_output_tokens").notNull().default(0),
    resumeCacheReadTokens: integer("resume_cache_read_tokens")
      .notNull()
      .default(0),
    resumeCacheCreationTokens: integer("resume_cache_creation_tokens")
      .notNull()
      .default(0),
    sourceEventCount: integer("source_event_count").notNull().default(0),
    sourceCursor: text("source_cursor"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqAttemptModel: unique("node_attempt_cost_rollups_attempt_model_uq").on(
      t.nodeAttemptId,
      t.model,
    ),
    idxRunAttempt: index("node_attempt_cost_rollups_run_attempt_idx").on(
      t.runId,
      t.nodeAttemptId,
    ),
  }),
);

// Structured AI/skill gate verdict (ADR-028). Stored in gate_results.verdict.
// M16: external_check reports carry CI metadata in the same jsonb (no migration).
export type GateVerdict = {
  verdict?: string;
  confidence?: number;
  risk?: "low" | "medium" | "high";
  reasons?: string[];
  recommendedAction?: string;
  calibration?: {
    confidenceMin: number;
    rawVerdict: string;
    outcome:
      | "above_threshold"
      | "below_threshold"
      | "no_confidence"
      | "missing_confidence_allowed"
      | "invalid_confidence";
  };
  // M16 §B: external_check report metadata.
  externalRunUrl?: string;
  commitSha?: string;
  reporterTokenId?: string;
  reportedAt?: string;
  summary?: string | null;
  payload?: Record<string, unknown> | null;
};

// One row per gate execution. lowercase status (gate-verdict vocabulary,
// distinct from node_attempts.status PascalCase). M11a executes
// command_check/ai_judgment/human_review (+ skill_check best-effort);
// artifact_required -> skipped, external_check -> pending (deferred).
export const gateResults = pgTable(
  "gate_results",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeAttemptId: text("node_attempt_id")
      .notNull()
      .references(() => nodeAttempts.id, { onDelete: "cascade" }),
    gateId: text("gate_id").notNull(),
    kind: text("kind", {
      enum: [
        "command_check",
        "skill_check",
        "ai_judgment",
        "artifact_required",
        "external_check",
        "human_review",
      ],
    }).notNull(),
    mode: text("mode", { enum: ["blocking", "advisory"] })
      .notNull()
      .default("blocking"),
    status: text("status", {
      enum: [
        "pending",
        "running",
        "passed",
        "failed",
        "stale",
        "skipped",
        "overridden",
      ],
    })
      .notNull()
      .default("pending"),
    promptOrdinal: integer("prompt_ordinal").notNull().default(0),
    permissionResume: jsonb("permission_resume").$type<GatePermissionResume>(),
    verdict: jsonb("verdict").$type<GateVerdict>(),
    promptFailureReason: text("prompt_failure_reason", {
      enum: ["context_exhausted", "max_output_tokens"],
    }),
    inputArtifactRefs: jsonb("input_artifact_refs").$type<string[]>(),
    outputArtifactRef: text("output_artifact_ref"),
    staleFrom: jsonb("stale_from").$type<string[]>(),
    overriddenBy: text("overridden_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    promptOrdinalCheck: check(
      "gate_results_prompt_ordinal_check",
      sql`${t.promptOrdinal} >= 0`,
    ),
    promptFailureReasonCheck: check(
      "gate_results_context_failure_reason_check",
      sql`${t.promptFailureReason} IS NULL OR ${t.promptFailureReason} IN ('context_exhausted', 'max_output_tokens')`,
    ),
    permissionResumeCheck: check(
      "gate_results_permission_resume_check",
      sql`(${t.permissionResume} IS NULL AND ${t.promptOrdinal} = 0) OR (jsonb_typeof(${t.permissionResume}) = 'object' AND ${t.permissionResume}->'version' = '1'::jsonb AND ${t.kind} IN ('ai_judgment', 'skill_check') AND (((${t.permissionResume}->>'kind' = 'permission' OR (${t.permissionResume}->>'kind' = 'permission_continue' AND jsonb_typeof(${t.permissionResume}->'inputCommandId') = 'string' AND jsonb_typeof(${t.permissionResume}->'checkpointCommandId') = 'string')) AND ${t.promptOrdinal} > 0) OR (${t.permissionResume}->>'kind' = 'permission_result' AND ${t.promptOrdinal} >= 0 AND jsonb_typeof(${t.permissionResume}->'inputCommandId') = 'string' AND jsonb_typeof(${t.permissionResume}->'checkpointCommandId') = 'string' AND ${t.permissionResume}->>'verdictSha256' ~ '^[a-f0-9]{64}$')) AND ${t.permissionResume}->'promptOrdinal' = to_jsonb(${t.promptOrdinal}) AND ${t.permissionResume}->>'parentActionSha256' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${t.permissionResume}->'sourceCommandId') = 'string' AND jsonb_typeof(${t.permissionResume}->'sourceAssignmentId') = 'string' AND jsonb_typeof(${t.permissionResume}->'sourceIncarnationId') = 'string' AND jsonb_typeof(${t.permissionResume}->'assignmentId') = 'string' AND jsonb_typeof(${t.permissionResume}->'resumeSessionId') = 'string' AND jsonb_typeof(${t.permissionResume}->'hitlRequestId') = 'string' AND jsonb_typeof(${t.permissionResume}->'sourceRequestId') = 'string' AND jsonb_typeof(${t.permissionResume}->'optionId') = 'string') IS TRUE`,
    ),
    idxRun: index("gate_results_run_idx").on(t.runId),
    idxNodeAttempt: index("gate_results_node_attempt_idx").on(t.nodeAttemptId),
  }),
);

// ADR-216: available before the independent lifecycle consumer binds an incarnation.
const runContextIdentity = () => ({
  runId: text("run_id")
    .notNull()
    .references(() => runs.id, { onDelete: "cascade" }),
  executionHostId: text("execution_host_id").notNull(),
  assignmentId: text("assignment_id").notNull(),
  assignmentEpoch: integer("assignment_epoch").notNull(),
  hostSessionId: text("host_session_id").notNull(),
  nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
    onDelete: "cascade",
  }),
});

export const runContextUsage = pgTable(
  "run_context_usage",
  {
    ...runContextIdentity(),
    usedTokens: bigint("used_tokens", { mode: "number" }),
    sizeTokens: bigint("size_tokens", { mode: "number" }),
    observedAt: timestamp("observed_at", { withTimezone: true, mode: "date" }),
    usageRunSequence: bigint("usage_run_sequence", { mode: "bigint" }),
    lastRunSequence: bigint("last_run_sequence", { mode: "bigint" }).notNull(),
    createdRunSequence: bigint("created_run_sequence", { mode: "bigint" }),
    coverageIncomplete: boolean("coverage_incomplete").notNull().default(false),
    activeCompactions: integer("active_compactions").notNull().default(0),
    completedCompactions: integer("completed_compactions").notNull().default(0),
    compactionRunSequence: bigint("compaction_run_sequence", {
      mode: "bigint",
    }),
  },
  (t) => ({
    scope: unique("run_context_usage_scope_uq")
      .on(
        t.runId,
        t.executionHostId,
        t.assignmentId,
        t.assignmentEpoch,
        t.hostSessionId,
        t.nodeAttemptId,
      )
      .nullsNotDistinct(),
    byAttempt: index("run_context_usage_attempt_idx").on(
      t.runId,
      t.nodeAttemptId,
      t.lastRunSequence,
    ),
    measurement: check(
      "run_context_usage_measurement_check",
      sql`
      (num_nonnulls(${t.usedTokens}, ${t.sizeTokens}, ${t.observedAt}, ${t.usageRunSequence}) = 0 OR
        (num_nonnulls(${t.usedTokens}, ${t.sizeTokens}, ${t.observedAt}, ${t.usageRunSequence}) = 4 AND
         ${t.usedTokens} BETWEEN 0 AND 9007199254740991 AND
         ${t.sizeTokens} BETWEEN 1 AND 9007199254740991 AND
         ${t.usageRunSequence} BETWEEN 0 AND ${t.lastRunSequence}))
      AND ${t.lastRunSequence} >= 0 AND ${t.assignmentEpoch} > 0`,
    ),
    compactionCounts: check(
      "run_context_usage_compaction_counts_check",
      sql`${t.activeCompactions} >= 0 AND ${t.completedCompactions} >= 0
        AND (${t.compactionRunSequence} IS NULL OR ${t.compactionRunSequence} >= 0)`,
    ),
  }),
);

type ContextTokenPair = { used: number; size: number };

export const runContextTranscriptRevisions = pgTable(
  "run_context_transcript_revisions",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    // A NULL attempt is the rollup for the entire run, including node markers.
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "cascade",
    }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    lastRunSequence: bigint("last_run_sequence", { mode: "bigint" }).notNull(),
  },
  (t) => ({
    scope: unique("run_context_transcript_revisions_scope_uq")
      .on(t.runId, t.nodeAttemptId)
      .nullsNotDistinct(),
    clock: check(
      "run_context_transcript_revisions_clock_check",
      sql`${t.revision} > 0 AND ${t.lastRunSequence} >= 0`,
    ),
  }),
);

export const runContextCompactions = pgTable(
  "run_context_compactions",
  {
    ...runContextIdentity(),
    compactionId: text("compaction_id").notNull(),
    status: text("status", {
      enum: ["in_progress", "completed", "failed", "cancelled", "interrupted"],
    }).notNull(),
    firstRunSequence: bigint("first_run_sequence", {
      mode: "bigint",
    }).notNull(),
    lastRunSequence: bigint("last_run_sequence", { mode: "bigint" }).notNull(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    commandId: text("command_id"),
    beforeUsage: jsonb("before_usage").$type<ContextTokenPair>(),
    afterUsage: jsonb("after_usage").$type<ContextTokenPair>(),
  },
  (t) => ({
    identity: primaryKey({
      name: "run_context_compactions_pk",
      columns: [
        t.runId,
        t.executionHostId,
        t.assignmentId,
        t.assignmentEpoch,
        t.hostSessionId,
        t.compactionId,
      ],
    }),
    byScopeStatus: index("run_context_compactions_status_idx").on(
      t.runId,
      t.executionHostId,
      t.assignmentId,
      t.assignmentEpoch,
      t.hostSessionId,
      t.status,
    ),
    byAttempt: index("run_context_compactions_attempt_idx").on(
      t.runId,
      t.nodeAttemptId,
    ),
    lifecycle: check(
      "run_context_compactions_lifecycle_check",
      sql`
      ${t.assignmentEpoch} > 0 AND length(${t.compactionId}) BETWEEN 1 AND 256
      AND ${t.firstRunSequence} BETWEEN 0 AND ${t.lastRunSequence}
      AND ((${t.status} = 'in_progress' AND ${t.startedAt} IS NOT NULL AND ${t.endedAt} IS NULL)
        OR (${t.status} IN ('completed', 'failed', 'cancelled', 'interrupted') AND ${t.endedAt} IS NOT NULL))`,
    ),
  }),
);

// M12: typed artifact locator discriminated union (ADR-037).
// Server-written only; payload route re-confines file paths to the run dir.
export type ArtifactLocator =
  | { kind: "git-range"; baseCommit: string; headRef: string }
  | { kind: "git-log"; baseRef: string; headRef: string }
  | {
      kind: "file";
      path: string;
      externalTextPreview?: TextPreview;
    }
  | { kind: "execution-object"; objectId: string; mediaName?: string }
  | { kind: "gate-verdict"; gateResultId: string }
  | { kind: "hitl-response"; hitlRequestId: string }
  | {
      kind: "inline";
      text: string;
      // ADR-138 (additive, OpenAPI ArtifactLocatorInline): set on the
      // composed-rework-payload evidence row (kind human_note, producer
      // runner) — the authoring review-gate id, thread ids, and an immutable
      // fingerprint of the packet serialized into `text` at compose time.
      hitlRequestId?: string;
      threadIds?: string[];
      feedbackFingerprint?: string;
      // P0-5: consensus evidence stays in existing artifact locator JSON.
      partial?: boolean;
      stopReason?: string;
      errorReason?: AcpContextFailureReason;
      reason?: string;
      truncated?: boolean;
      textBounds?: ArtifactTextBounds;
      inputTextBounds?: ArtifactTextBounds;
    };

// P0-5: one byte-accounting shape for every bounded consensus text
// (`bytes = retainedBytes + droppedBytes`, `cap` includes any marker).
export type ArtifactTextBounds = {
  bytes: number;
  retainedBytes: number;
  droppedBytes: number;
  cap: number;
};

// ADR-165 (0129): the PUBLIC result plane — one row per result REVISION of a
// run, any run kind. `invalid` rows are first-class: they are the ONE durable
// source for a coordinator's `resultFailure` reason. Plane-separated from
// `artifact_instances` on purpose (ADR-162 D7): artifacts are node-keyed
// evidence with a currency FSM; a result is a run-level public contract with
// revisions and a supersession chain, and an agent run has no node identity at
// all.
export const runResults = pgTable(
  "run_results",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    // 1-based, unique per run. The revision sequence is a database fact.
    revision: integer("revision").notNull(),
    validity: text("validity").$type<RunResultValidity>().notNull(),
    // `<flowRefId>@<resolvedRevision[:12]>:<schemaStem>` — derived from server
    // state alone, never from a request body.
    schemaRef: text("schema_ref").notNull(),
    // sha256 over the schema document's EXACT bytes, so a schema edited under a
    // stable package ref is detectable from this row after the fact.
    schemaSha256: text("schema_sha256").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    producerKind: text("producer_kind")
      .$type<RunResultProducerKind>()
      .notNull(),
    // A flow node id, or `session:default` for an agent session.
    producerRef: text("producer_ref").notNull(),
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "set null",
    }),
    // NULL iff validity = 'invalid' (CHECK). Open JSON: undeclared nested keys
    // are preserved exactly as the producer emitted them.
    value: jsonb("value"),
    valueBytes: integer("value_bytes").notNull(),
    // NOT NULL iff validity = 'invalid' (CHECK).
    invalidReason: text("invalid_reason").$type<RunResultInvalidReason>(),
    // The engine artifact manifest AT PUBLISH (audit). `run_collect.artifacts`
    // is deliberately the LIVE manifest instead.
    artifactManifest: jsonb("artifact_manifest")
      .$type<RunResultArtifactRef[]>()
      .notNull()
      .default([]),
    engineVersion: text("engine_version").notNull(),
    supersededById: text("superseded_by_id").references(
      (): AnyPgColumn => runResults.id,
      { onDelete: "set null" },
    ),
    supersededAt: timestamp("superseded_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Write-once: `markRunResultCollected` guards on IS NULL, so repeated
    // collects never move it. This is half of the Lab's "did the parent USE the
    // results?" intersection metric.
    firstCollectedAt: timestamp("first_collected_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRunRevision: unique("run_results_run_revision_uq").on(
      t.runId,
      t.revision,
    ),
    // "At most one CURRENT result per run" as a database fact — a second
    // `valid` INSERT that bypasses the publish helper violates this rather than
    // silently winning.
    uniqOneValidPerRun: uniqueIndex("run_results_one_valid_per_run_uq")
      .on(t.runId)
      .where(sql`${t.validity} = 'valid'`),
    idxRun: index("run_results_run_idx").on(t.runId),
    validityCheck: check(
      "run_results_validity_check",
      sql`${t.validity} IN ('valid','stale','superseded','invalid')`,
    ),
    producerKindCheck: check(
      "run_results_producer_kind_check",
      sql`${t.producerKind} IN ('flow_node','agent_session')`,
    ),
    // The mutual exclusion, both directions. A CHECK the schema never learned
    // makes `drizzle-kit generate` propose reverting it, so both live here.
    valueShapeCheck: check(
      "run_results_value_shape_check",
      sql`(${t.validity} = 'invalid') = (${t.value} IS NULL)`,
    ),
    invalidReasonCheck: check(
      "run_results_invalid_reason_check",
      sql`(${t.validity} = 'invalid') = (${t.invalidReason} IS NOT NULL)`,
    ),
  }),
);

// M12 (ADR-037): queryable evidence index. Payloads live on disk/git.
// Two write paths: runner-inline (majority) and ADR-022 projector (event-stream).
// Validity FSM: current → superseded (new attempt) / stale (rework) / failed / skipped.
// Deterministic PK for idempotent upsert on replay.
export const artifactInstances = pgTable(
  "artifact_instances",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    // NULL for task-input / run-level artifacts
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "cascade",
    }),
    // Denormalized for grouping/query without joining node_attempts
    nodeId: text("node_id"),
    attempt: integer("attempt"),
    // manifest output.produces[].id; NULL for defaults / projector-derived
    artifactDefId: text("artifact_def_id"),
    kind: text("kind", {
      enum: [
        "diff",
        "log",
        "test_report",
        "lint_report",
        "ai_judgment",
        "human_note",
        "commit_set",
        "checkpoint",
        "preview",
        "generic_file",
        "mutation_report",
        "plan",
        "wait-result",
      ],
    }).notNull(),
    producer: text("producer", {
      enum: ["runner", "projector", "takeover", "gate", "human"],
    }).notNull(),
    locator: jsonb("locator").$type<ArtifactLocator>().notNull(),
    uri: text("uri"),
    hash: text("hash"),
    sizeBytes: integer("size_bytes"),
    validity: text("validity", {
      enum: ["current", "stale", "superseded", "failed", "skipped"],
    })
      .notNull()
      .default("current"),
    // Snapshot of manifest requiredFor at record time
    requiredFor: jsonb("required_for").$type<("review" | "merge")[]>(),
    visibility: text("visibility", { enum: ["internal", "shared"] })
      .notNull()
      .default("internal"),
    retention: text("retention", { enum: ["run", "ephemeral"] })
      .notNull()
      .default("run"),
    // Supervisor event id for projector rows; NULL for inline runner-recorded
    monotonicId: integer("monotonic_id"),
    // ON DELETE SET NULL — keeps the audit row but clears the forward pointer
    supersededById: text("superseded_by_id").references(
      (): AnyPgColumn => artifactInstances.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxRun: index("artifact_instances_run_idx").on(t.runId),
    idxNodeAttempt: index("artifact_instances_node_attempt_idx").on(
      t.nodeAttemptId,
    ),
    idxRunKind: index("artifact_instances_run_kind_idx").on(t.runId, t.kind),
    idxRunValidity: index("artifact_instances_run_validity_idx").on(
      t.runId,
      t.validity,
    ),
  }),
);

export type ConsensusVerdictParseStatus =
  | "parsed"
  | "invalid_json"
  | "invalid_schema"
  | "missing_axes"
  | "unknown_axes";

export type ConsensusRoundDisagreement = {
  axis: string;
  claim: string;
  counterEvidence: string;
};

export type ConsensusRoundDisagreementStorage =
  | ConsensusRoundDisagreement[]
  | {
      version: 1;
      rows: ConsensusRoundDisagreement[];
      truncated: boolean;
      textBounds?: ArtifactTextBounds;
      errorReason?: AcpContextFailureReason;
    };

export const consensusRoundVerdicts = pgTable(
  "consensus_round_verdicts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    nodeAttemptId: text("node_attempt_id")
      .notNull()
      .references(() => nodeAttempts.id, { onDelete: "cascade" }),
    round: integer("round").notNull(),
    verifierKey: text("verifier_key").notNull(),
    targetKey: text("target_key").notNull(),
    parseStatus: text("parse_status", {
      enum: [
        "parsed",
        "invalid_json",
        "invalid_schema",
        "missing_axes",
        "unknown_axes",
      ],
    }).notNull(),
    verdict: text("verdict", { enum: ["agree", "disagree"] }).notNull(),
    axes: jsonb("axes").$type<Record<string, boolean>>().notNull().default({}),
    disagreements: jsonb("disagreements")
      .$type<ConsensusRoundDisagreementStorage>()
      .notNull()
      .default([]),
    confidence: real("confidence"),
    rawOutputArtifactId: text("raw_output_artifact_id").references(
      () => artifactInstances.id,
      { onDelete: "set null" },
    ),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqAttemptRoundPair: unique(
      "consensus_round_verdicts_attempt_round_pair_uq",
    ).on(t.nodeAttemptId, t.round, t.verifierKey, t.targetKey),
    idxRun: index("consensus_round_verdicts_run_idx").on(t.runId),
    idxNodeAttempt: index("consensus_round_verdicts_node_attempt_idx").on(
      t.nodeAttemptId,
    ),
  }),
);

// --- M14 (ADR-041): scoped capability materialization -------------------------------------

// Written by the launch pipeline; records what was resolved and applied for an
// ai_coding / judge node attempt. Stored in node_attempts.materialization_plan.
// ADR-162: the per-attempt structured-output contract identity persisted on
// `node_attempts.output_contract`. `sha256` hashes the RAW bytes of the
// resolved `output.result.schema` document, so a package edit under a stable
// ref is detectable after the fact.
export type NodeAttemptOutputContract = {
  schemaRef: string;
  schemaVersion: number;
  sha256: string;
  transport: "sentinel" | "file" | "engine_vars";
  engineVersion: string;
};

export type MaterializationPlan = {
  packageSkills?: PackageSkillWitness[];
  profileDigest: string;
  resolvedRevisions: { refId: string; kind: string; sha: string }[];
  materializedFiles: string[];
  enforcedClasses: string[];
  instructedClasses: string[];
  refusedClasses: string[];
  // ADR-130: per-node MCPs withheld from materialization (trust / exec-trust).
  // Optional so pre-migration plans deserialize without the field.
  withheldMcps?: WithheldMcp[];
  // ADR-130: the derived capability-enforcement set delivered to the supervisor
  // (jsonb, no migration). Null when the node enforces no strict tools/mcps. The
  // Durable launch-time AUDIT snapshot of what was delivered. Not read back on
  // resume — a fresh attempt re-derives it (deterministic on stable inputs).
  enforcementProfile?: {
    tools?: { allow: string[] };
    mcps?: { allowServers: string[] };
    enforcedClasses: ("tools" | "mcps")[];
    escalationThreshold: number;
  } | null;
  cleanup: {
    status: "pending" | "done" | "failed";
    error?: string;
    at?: string;
  };
};

export type NodeAttempt = typeof nodeAttempts.$inferSelect;

export type NodeAttemptStatus = NodeAttempt["status"];

export type NodeAttemptType = NodeAttempt["nodeType"];

export type GateResult = typeof gateResults.$inferSelect;

export type GateResultStatus = GateResult["status"];

export type GateKind = GateResult["kind"];

export type ArtifactInstance = typeof artifactInstances.$inferSelect;

export type ArtifactInstanceInsert = typeof artifactInstances.$inferInsert;

export type ArtifactValidity = ArtifactInstance["validity"];

export type ArtifactKind = ArtifactInstance["kind"];

export type ArtifactProducer = ArtifactInstance["producer"];

export type ConsensusRoundVerdict = typeof consensusRoundVerdicts.$inferSelect;

export type ConsensusRoundVerdictInsert =
  typeof consensusRoundVerdicts.$inferInsert;
