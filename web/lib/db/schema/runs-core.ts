import type {
  ExecutionRole,
  TaskLaunchExecutionWitness,
  TaskTargetSource,
} from "@/lib/tasks/execution-witness-types";
import type { StoredIsolationCapture } from "../isolation-storage-types";
import type { AgentMemoryHashFormat } from "@/lib/agent-memory-vault/types";
import type {
  AgentActivityTimestampProvenance,
  AgentActivitySnapshot,
} from "@/lib/agents/activity-types";
import type { CompanyExecutionSnapshot } from "@/lib/agents/company-execution-types";
import type { AgentKind } from "@/lib/agents/kind";
import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { CompletionGrant } from "@/lib/auto-promotion/completion-policy";
import type { PromotionHold } from "@/lib/auto-promotion/types";
import type { FlowDeliverySnapshot } from "@/lib/capabilities/package-delivery";
import type { KnowledgeAccessCapture } from "@/lib/company/types";
import type { ContextMountSnapshot } from "@/lib/context-mounts/types";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";
import type {
  OperationalRunIntegrityBaseline,
  OperationalTerminal,
  OperationalCleanup,
  OperationalAttentionReason,
} from "@/lib/run-results/operational-types";
import type {
  RunResultContract,
  DelegationBounds,
} from "@/lib/run-results/types";
import type { CompanyRunCancellationIntent } from "@/lib/runs/cancellation-types";
import type { DeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy, BudgetState } from "@/lib/runs/execution-policy";
import type { ScheduledLaunchRequest } from "@/lib/scheduled-launches/types";
import type {
  TaskExecutionChildProof,
  TaskQualificationLaunchSnapshot,
  TaskAdmissionSnapshot,
  TaskQualificationValue,
  TaskQualificationRouting,
  TaskReassignmentConsent,
} from "@/lib/tasks/qualification-types";
import type { FlowPublicationGrant } from "@/lib/workbench-git/flow-publication-grant";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  type AnyPgColumn,
  timestamp,
  primaryKey,
  index,
  integer,
  jsonb,
  bigint,
  smallint,
  unique,
  check,
  uniqueIndex,
  numeric,
  boolean,
  foreignKey,
} from "drizzle-orm/pg-core";

import { TASK_LAUNCH_HOST_READINESS_DETAILS } from "../../../../runtime/execution-host-project-binding";

import { inLiteralList } from "./shared";
import { users } from "./auth";
import { companies, executionHosts } from "./execution-hosts";
import { platformAcpRunners, memoryAuthoringRevisions } from "./platform";
import { projects } from "./projects";
import { flows, localPackages, flowRevisions } from "./flows-packages";
import { agents, agentEventClaims, agentSchedules } from "./agents-catalog";

import {
  companyAgentSnapshotShape,
  companyFlowSnapshotShape,
} from "@/lib/agents/company-agent-scope-schema";
import { scheduledRequestShape } from "@/lib/agents/scheduled-request-schema";
import {
  ASSIGNMENT_STATES,
  PLACEMENT_REASONS,
} from "@/lib/execution-host/types";
import {
  type TaskLaunchInputSnapshot,
  type TaskLaunchSettingsSnapshot,
  type TaskLaunchBasis,
  TASK_LAUNCH_STATES,
  type TaskLaunchCancellationReceipt,
  type TaskLaunchPreparationIdentity,
  type TaskLaunchPreparationPhase,
  type TaskLaunchDispatchReceipt,
} from "@/lib/tasks/launch-types";

export const productRunArchives = pgTable(
  "product_run_archives",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references((): AnyPgColumn => runs.id, { onDelete: "cascade" }),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.runId] }),
    run: index("product_run_archives_run_idx").on(t.runId),
    userOrder: index("product_run_archives_user_order_idx").on(
      t.userId,
      t.archivedAt.desc(),
      t.runId.desc(),
    ),
  }),
);

export const scheduledTaskLaunches = pgTable(
  "scheduled_task_launches",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    taskKey: text("task_key").notNull(),
    taskNumber: integer("task_number").notNull(),
    taskTitle: text("task_title").notNull(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lastActorUserId: text("last_actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    scheduledLocalTime: text("scheduled_local_time").notNull(),
    timezone: text("timezone").notNull(),
    disambiguation: text("disambiguation", {
      enum: ["earlier", "later"],
    }),
    scheduledForAt: timestamp("scheduled_for_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    armedAt: timestamp("armed_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    launchRequest: jsonb("launch_request")
      .$type<ScheduledLaunchRequest>()
      .notNull(),
    requestHash: text("request_hash").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    state: text("state", {
      enum: [
        "Scheduled",
        "Dispatching",
        "RetryWaiting",
        "Launched",
        "Failed",
        "Cancelled",
      ],
    })
      .notNull()
      .default("Scheduled"),
    revision: integer("revision").notNull().default(1),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    attemptCount: integer("attempt_count").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    claimId: text("claim_id"),
    claimFence: integer("claim_fence"),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    claimOrigin: text("claim_origin", { enum: ["tick", "run_now"] }),
    latestOutcome: text("latest_outcome", {
      enum: [
        "created",
        "rearmed",
        "claimed",
        "retry_scheduled",
        "cancelled",
        "launched",
        "failed",
      ],
    }),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    lateByMs: bigint("late_by_ms", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectCreatorIdempotency: unique(
      "scheduled_task_launches_project_creator_idempotency_uq",
    ).on(t.projectId, t.createdByUserId, t.idempotencyKey),
    idxProject: index("scheduled_task_launches_project_idx").on(
      t.projectId,
      t.updatedAt,
    ),
    idxDue: index("scheduled_task_launches_due_idx")
      .on(t.nextAttemptAt, t.id)
      .where(sql`${t.state} IN ('Scheduled', 'RetryWaiting')`),
    stateShapeCheck: check(
      "scheduled_task_launches_state_shape_check",
      sql`(
        ${t.state} = 'Dispatching'
        AND ${t.claimId} IS NOT NULL
        AND ${t.claimFence} IS NOT NULL
        AND ${t.claimExpiresAt} IS NOT NULL
        AND ${t.claimOrigin} IS NOT NULL
      ) OR (
        ${t.state} <> 'Dispatching'
        AND ${t.claimId} IS NULL
        AND ${t.claimFence} IS NULL
        AND ${t.claimExpiresAt} IS NULL
        AND ${t.claimOrigin} IS NULL
      )`,
    ),
    attemptsCheck: check(
      "scheduled_task_launches_attempts_check",
      sql`${t.attemptCount} >= 0 AND ${t.attemptCount} <= ${t.maxAttempts} AND ${t.maxAttempts} = 3`,
    ),
    revisionCheck: check(
      "scheduled_task_launches_revision_check",
      sql`${t.revision} >= 1`,
    ),
  }),
);

export const scheduledTaskLaunchAttempts = pgTable(
  "scheduled_task_launch_attempts",
  {
    id: text("id").primaryKey(),
    scheduledLaunchId: text("scheduled_launch_id")
      .notNull()
      .references(() => scheduledTaskLaunches.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull(),
    taskAttemptNumber: integer("task_attempt_number").notNull(),
    branch: text("branch").notNull(),
    worktreePath: text("worktree_path").notNull(),
    requestHash: text("request_hash").notNull(),
    claimFence: integer("claim_fence").notNull(),
    state: text("state", {
      enum: ["Reserved", "Materialized", "RunLinked", "Cleaned", "Failed"],
    })
      .notNull()
      .default("Reserved"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRun: unique("scheduled_task_launch_attempts_run_id_uq").on(t.runId),
    uniqLiveLaunch: uniqueIndex("scheduled_task_launch_attempts_launch_live_uq")
      .on(t.scheduledLaunchId)
      .where(sql`${t.state} IN ('Reserved', 'Materialized')`),
    idxLaunch: index("scheduled_task_launch_attempts_launch_idx").on(
      t.scheduledLaunchId,
      t.createdAt,
    ),
    taskAttemptCheck: check(
      "scheduled_task_launch_attempts_task_attempt_check",
      sql`${t.taskAttemptNumber} >= 1`,
    ),
  }),
);

export const scheduledTaskLaunchEvents = pgTable(
  "scheduled_task_launch_events",
  {
    id: text("id").primaryKey(),
    scheduledLaunchId: text("scheduled_launch_id")
      .notNull()
      .references(() => scheduledTaskLaunches.id, { onDelete: "cascade" }),
    kind: text("kind", {
      enum: [
        "created",
        "edited_rearmed",
        "claimed",
        "retry_scheduled",
        "cancelled",
        "launched",
        "failed",
      ],
    }).notNull(),
    actorType: text("actor_type", { enum: ["user", "system"] }).notNull(),
    actorId: text("actor_id"),
    claimFence: integer("claim_fence"),
    errorCode: text("error_code"),
    message: text("message"),
    metadata: jsonb("metadata").$type<Record<string, string>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxLaunchCreated: index(
      "scheduled_task_launch_events_launch_created_idx",
    ).on(t.scheduledLaunchId, t.createdAt),
  }),
);

export const tasks = pgTable(
  "tasks",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    number: integer("number").notNull(),
    title: text("title").notNull(),
    prompt: text("prompt").notNull(),
    revision: integer("revision").notNull().default(0),
    qualificationMode: text("qualification_mode", {
      enum: ["legacy", "required", "execution_child"],
    })
      .notNull()
      .default("legacy"),
    qualificationInputRevision: integer("qualification_input_revision")
      .notNull()
      .default(1),
    qualificationRevisionCounter: integer("qualification_revision_counter")
      .notNull()
      .default(0),
    currentQualificationId: text("current_qualification_id").references(
      (): AnyPgColumn => taskQualifications.id,
      { onDelete: "restrict" },
    ),
    currentQualificationRevision: integer("current_qualification_revision"),
    qualificationChildProof: jsonb(
      "qualification_child_proof",
    ).$type<TaskExecutionChildProof>(),
    qualificationSourceVersion: text("qualification_source_version"),
    statementRevision: integer("statement_revision"),
    launchIntent: text("launch_intent", {
      enum: ["none", "triage_only", "triage_then_launch"],
    }),
    createdViaOperationId: text("created_via_operation_id"),
    // M34 (ADR-089): NULLABLE — simple-intent tasks are created flowless and
    // classify `unconfigured` until a triage verdict or the launch popover
    // fills the flow.
    flowId: text("flow_id").references(() => flows.id),
    // ADR-255: mutually exclusive with flow_id. Same-project FK
    // `tasks_project_assigned_agent_link_fk` is SQL-authored DEFERRABLE INITIALLY
    // DEFERRED in migration 0553 (like 0344's deferred FK) so Drizzle-kit does not
    // drop/recreate it as non-deferrable while project deletions cascade cleanly.
    assignedAgentLinkId: text("assigned_agent_link_id"),
    targetRevision: integer("target_revision").notNull().default(0),
    targetSource: text("target_source", {
      enum: ["legacy", "explicit", "triage"],
    })
      .$type<TaskTargetSource>()
      .notNull()
      .default("legacy"),
    // ADR-255 (DAR-03, EDGE-DAR-02): one-use human reassignment consent minted
    // exclusively by session send-to-triage. Bound to actor, task, targetRevision,
    // inputRevision, and triageRound; cleared on consumption or intervening edit.
    reassignmentConsent: jsonb(
      "reassignment_consent",
    ).$type<TaskReassignmentConsent | null>(),
    status: text("status", {
      enum: ["Backlog", "InFlight", "Done", "Abandoned"],
    })
      .notNull()
      .default("Backlog"),
    stage: text("stage", { enum: ["Backlog", "Prepare"] })
      .notNull()
      .default("Backlog"),
    attemptNumber: integer("attempt_number").notNull().default(1),
    // M34 (ADR-089) launch-verdict columns: written by the ext triage op /
    // the card popover PATCH; runner rides the launchOverride tier at launch.
    triageStatus: text("triage_status", { enum: ["triaged", "flagged"] }),
    triageFlagOrigin: text("triage_flag_origin", {
      enum: ["qualification", "explicit", "dispatch_failure", "unknown"],
    }),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    baseBranch: text("base_branch"),
    targetBranch: text("target_branch"),
    promotionMode: text("promotion_mode", {
      enum: ["local_merge", "pull_request"],
    }),
    // M37 (ADR-098, migration 0060): as-plan auto-launch. launch_mode='auto'
    // marks a task whose run the auto-launcher creates once its `requires`
    // blockers clear; delegation_spec carries the catalog-agent target + params.
    launchMode: text("launch_mode", { enum: ["auto", "manual"] }),
    // ADR-112 (migration 0073): the current enqueue intent boundary — set to
    // now() whenever launch_mode is armed 'auto' by a triage verdict, cleared
    // with it. The auto_launch_triaged retry cap counts ONLY failed flow runs
    // started at/after this instant, so a re-triage (new flow / re-arm after a
    // give-up) gets a fresh attempt budget instead of inheriting stale failures.
    launchArmedAt: timestamp("launch_armed_at", {
      withTimezone: true,
      mode: "date",
    }),
    delegationSpec: jsonb("delegation_spec").$type<TaskDelegationSpec | null>(),
    executionPolicy: jsonb("execution_policy").$type<ExecutionPolicy | null>(),
    // ADR-121: first-class priority backing the criticality dictionary. Read LIVE
    // at admission (never snapshotted onto runs) so a re-prioritization takes effect
    // for not-yet-admitted work. Closed set enforced by `tasks_priority_check`.
    priority: text("priority", {
      enum: ["low", "normal", "high", "urgent"],
    })
      .notNull()
      .default("normal"),
    // ADR-121: advisory triage confidence (0..1). NEVER read by any admission/
    // launch/routing path (INV-5) — Observatory-fed only. The DB CHECK bounds the
    // domain because numeric(4,3) precision alone permits 1.001/negatives (F4).
    triageConfidence: numeric("triage_confidence", { precision: 4, scale: 3 }),
    // ADR-121: operator pause valve — excludes the task from auto-admission (C2),
    // auto-resume (C3), and the 60s poll backstop; reversible, config-preserving.
    queuePaused: boolean("queue_paused").notNull().default(false),
    // ADR-121 F1: the two-phase C2 admission CLAIM. CAS-set under the scheduler lock
    // BEFORE `launchRun` (which is worktree-first, so no run row exists yet); cleared
    // once the run row exists or on launch failure; stale claims are reconcile-swept.
    queueClaimedAt: timestamp("queue_claimed_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-255 (P5/EDGE-DAR-03): monotonic claim generation incremented on every
    // C2 admission claim so delayed clearC2Claim or stale sweep cleanup cannot
    // erase a replacement claim for the same task ID.
    queueClaimGeneration: integer("queue_claim_generation")
      .notNull()
      .default(0),
    // ADR-248. Source provenance for generated Flow carriers.
    agentId: text("agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    triggerEventId: bigint("trigger_event_id", { mode: "number" }),
    agentEventClaimId: text("agent_event_claim_id").references(
      () => agentEventClaims.id,
      { onDelete: "no action" },
    ),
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
    qualificationPartition: index("tasks_qualification_partition_idx").on(
      t.projectId,
      t.qualificationMode,
      t.currentQualificationId,
      t.id,
    ),
    qualificationShape: check(
      "tasks_qualification_shape_check",
      sql`(${t.qualificationMode} IN ('legacy','required','execution_child') AND ${t.qualificationInputRevision} >= 1 AND ${t.qualificationRevisionCounter} >= 0 AND ((${t.currentQualificationId} IS NULL AND ${t.currentQualificationRevision} IS NULL) OR (${t.currentQualificationId} IS NOT NULL AND ${t.currentQualificationRevision} >= 1 AND ${t.currentQualificationRevision} <= ${t.qualificationRevisionCounter})) AND ((${t.qualificationMode} = 'execution_child' AND jsonb_typeof(${t.qualificationChildProof}) = 'object' AND ${t.qualificationChildProof}->'version' = '1'::jsonb) OR (${t.qualificationMode} <> 'execution_child' AND ${t.qualificationChildProof} IS NULL))) IS TRUE`,
    ),
    uniqAttempt: unique("tasks_id_attempt_uq").on(t.id, t.attemptNumber),
    uniqCreatedViaOperation: unique("tasks_created_via_operation_uq").on(
      t.createdViaOperationId,
    ),
    uniqProjectNumber: unique("tasks_project_number_uq").on(
      t.projectId,
      t.number,
    ),
    idxProjectStatus: index("tasks_project_status_idx").on(
      t.projectId,
      t.status,
    ),
    // One generated carrier per scoped event.
    uniqAgentEventClaim: uniqueIndex("tasks_agent_event_claim_uq")
      .on(t.agentEventClaimId)
      .where(sql`${t.agentEventClaimId} IS NOT NULL`),

    // ADR-121: priority closed-set guard (mirrors the triageStatus text-enum
    // convention; the column enum gives TS types, the CHECK gives DB integrity).
    priorityCheck: check(
      "tasks_priority_check",
      sql`${t.priority} in ('low', 'normal', 'high', 'urgent')`,
    ),
    // ADR-121 F4: numeric(4,3) precision permits out-of-domain values; bound it.
    triageConfidenceCheck: check(
      "tasks_triage_confidence_check",
      sql`${t.triageConfidence} is null or (${t.triageConfidence} >= 0 and ${t.triageConfidence} <= 1)`,
    ),
    launchIntentCheck: check(
      "tasks_launch_intent_check",
      sql`${t.launchIntent} IS NULL OR ${t.launchIntent} IN ('none', 'triage_only', 'triage_then_launch')`,
    ),
    triageFlagOriginCheck: check(
      "tasks_triage_flag_origin_check",
      sql`((${t.triageStatus}='flagged' AND ${t.triageFlagOrigin} IN ('qualification','explicit','dispatch_failure','unknown')) OR (${t.triageStatus} IS DISTINCT FROM 'flagged' AND ${t.triageFlagOrigin} IS NULL)) IS TRUE`,
    ),
    // ADR-255: exclusive execution target & same-project Flow binding.
    projectFlowFk: foreignKey({
      name: "tasks_project_flow_fk",
      columns: [t.projectId, t.flowId],
      foreignColumns: [flows.projectId, flows.id],
    }),
    executionTargetExclusiveCheck: check(
      "tasks_execution_target_exclusive_check",
      sql`NOT (${t.flowId} IS NOT NULL AND ${t.assignedAgentLinkId} IS NOT NULL)`,
    ),
    targetRevisionCheck: check(
      "tasks_target_revision_check",
      sql`${t.targetRevision} >= 0`,
    ),
    targetSourceCheck: check(
      "tasks_target_source_check",
      sql`${t.targetSource} IN ('legacy', 'explicit', 'triage')`,
    ),
    reassignmentConsentCheck: check(
      "tasks_reassignment_consent_check",
      sql`(${t.reassignmentConsent} IS NULL OR (jsonb_typeof(${t.reassignmentConsent}) = 'object' AND ${t.reassignmentConsent}->'version' = '1'::jsonb AND jsonb_typeof(${t.reassignmentConsent}->'actorUserId') = 'string' AND length(trim(${t.reassignmentConsent}->>'actorUserId')) BETWEEN 1 AND 128 AND jsonb_typeof(${t.reassignmentConsent}->'targetRevision') = 'number' AND ${t.reassignmentConsent}->'targetRevision' <= '2147483647'::jsonb AND (${t.reassignmentConsent}->>'targetRevision') ~ '^[0-9]+$' AND jsonb_typeof(${t.reassignmentConsent}->'inputRevision') = 'number' AND ${t.reassignmentConsent}->'inputRevision' <= '2147483647'::jsonb AND (${t.reassignmentConsent}->>'inputRevision') ~ '^[1-9][0-9]*$' AND jsonb_typeof(${t.reassignmentConsent}->'triageRound') = 'string' AND (${t.reassignmentConsent}->>'triageRound') ~ '^[0-9a-f-]{36}$' AND jsonb_typeof(${t.reassignmentConsent}->'grantedAt') = 'string' AND length(trim(${t.reassignmentConsent}->>'grantedAt')) BETWEEN 10 AND 64)) IS TRUE`,
    ),
    idxProjectAssignedAgentLink: index("tasks_project_assigned_agent_link_idx")
      .on(t.projectId, t.assignedAgentLinkId)
      .where(sql`${t.assignedAgentLinkId} IS NOT NULL`),
  }),
);

// ADR-185: `librarian` is the personal librarian's project-less conversation run.
// ADR-229: `space_librarian` is the isolated, non-persistent scoped Space discussion turn run.
export const RUN_KINDS = [
  "flow",
  "scratch",
  "agent",
  "librarian",
  "space_librarian",
] as const;

export type RunKind = (typeof RUN_KINDS)[number];

export type DeliveryDiffStat = {
  files: number;
  additions: number;
  deletions: number;
};

// M27/T-C8 (§3.1, ADR-069): the capability set resolved at launch, frozen onto
// the run so an edit/publish mid-run cannot mutate it. `flowOrigin` records
// whether the resolved flow revision came from the authored bridge or git.
// ADR-130, extended by ADR-179: an MCP excluded from the executable set.
// `reason` distinguishes the three withhold causes, applied in the order listed
// so the STRONGEST refusal names the withhold; NEVER carries a secret value.
// jsonb-only — widening the union takes no migration.
export type WithheldMcp = {
  refId: string;
  transport: "stdio" | "sse" | "http";
  reason:
    | "platform-untrusted"
    | "exec-untrusted-stdio"
    | "agent-unsupported-transport";
  scope: string;
};

export type ResolvedCapabilitySet = {
  delivery?: FlowDeliverySnapshot;
  flowRevisionId: string;
  flowOrigin: "authored" | "git";
  // `scope` is the winning record's source (project | platform | flow-package);
  // the runner pins its materialization universe to (kind, refId, scope) so a
  // mid-run record added at another scope cannot override the frozen winner
  // (M27/T-B5 in-flight immutability).
  capabilities: Array<{
    refId: string;
    kind: string;
    sha: string | null;
    scope: string;
  }>;
  mcps: Array<{
    refId: string;
    sha: string | null;
    scope: string;
    // ADR-130: how this MCP won its slot. Optional so pre-migration snapshots
    // deserialize without the field.
    provenance?: "binding" | "precedence";
    boundTarget?: { kind: "platform" | "project" | "package"; id: string };
  }>;
  // ADR-130: MCPs excluded from the executable set at launch (trust / exec-trust),
  // snapshotted for run-detail visibility. Optional for pre-migration runs.
  withheldMcps?: WithheldMcp[];
};

// M37 (ADR-098): launch-time effective definition of a delegated child. Catalog
// agents keep the historical `{agentDefinitionId,revisionId}` shape; M41
// consensus runner participants use an explicit runner discriminator because
// they are server-launched and do not require catalog agent rows.
export type DelegationSnapshot =
  | {
      kind?: "agent";
      agentDefinitionId: string;
      revisionId: string;
      nativeInput?: NativeDelegationInput;
    }
  | {
      kind: "runner";
      runnerId: string;
      participantId: string;
      nodeId: string;
      nodeAttemptId: string;
      round: number;
      workspaceMode: "repo_read";
    }
  // ADR-163: a delegated FLOW child. Carries every launch-time decision a
  // terminal or recovery path reads, so none of them has to be re-derived from
  // a live projection that may have moved since. `baseBranch`/`targetBranch`
  // both resolve to the project's main branch (a delegated child never branches
  // off its parent). `flowRevisionId` / `resolvedRevision` / the engine range
  // are written by the LAUNCHER from the revision it selected and mirror
  // `runs.flow_revision_id` (what the runner loads the manifest from) — never a
  // pin the caller resolved earlier — so advancing the project's enabled
  // revision cannot re-point a live child and the snapshot cannot disagree with
  // the run row. No DDL: the column is jsonb and this is a `$type<>` widening
  // only.
  | {
      kind: "flow";
      nativeInput?: NativeDelegationInput;
      flowId: string;
      flowRefId: string;
      flowRevisionId: string;
      resolvedRevision: string;
      engineMin: string | null;
      engineMax: string | null;
      carrierTaskId: string;
      mode: "task" | "run";
      runnerOverride: string | null;
      baseBranch: string;
      targetBranch: string;
    };

// M37 (ADR-098, migration 0060): an as-plan task's launch intent — the
// catalog-agent target + params the auto-launcher uses when the task's
// `requires` blockers clear. Distinct from runs.delegation_snapshot (what a
// child actually launched with).
// ADR-163: a discriminated union on `kind`. Rows written before that change
// carry NO `kind`, so the agent arm's discriminant is optional and absent reads
// as "agent" — every reader goes through `delegationSpecKind` rather than
// sniffing `!spec.agentId`, which would misread a flow spec as a malformed
// agent one. No DDL: a `$type<>` widening on an existing jsonb column.
export type TaskDelegationSpec =
  | {
      kind?: "agent";
      nativeInput?: NativeDelegationInput;
      agentId: string;
      workspace?: "none" | "repo_read" | "worktree";
      runnerOverride?: string;
      // ADR-165: the NAME the as-plan auto-launcher re-resolves at ITS launch,
      // against the parent's pinned revision. The NAME is recorded, never the
      // resolved schema, so the candidate launch and the source launch go
      // through the identical allow-list.
      resultProfile?: string;
    }
  | {
      kind: "flow";
      nativeInput?: NativeDelegationInput;
      flowId: string;
      runnerOverride?: string;
    };

export const runs = pgTable(
  "runs",
  {
    isolationCaptureVersion: smallint("isolation_capture_version"),
    isolationDecisions: jsonb("isolation_decisions").$type<StoredIsolationCapture>(),
    agentConversationId: text("agent_conversation_id"),
    memoryAuthoringRevisionId: text("memory_authoring_revision_id").references(
      () => memoryAuthoringRevisions.id,
    ),
    memoryAuthoringCommandId: text("memory_authoring_command_id"),
    knowledgeLanguage: text("knowledge_language", { enum: ["en", "ru"] }),
    lessonSuggestionGeneration: text("lesson_suggestion_generation"),
    id: text("id").primaryKey(),
    runKind: text("run_kind", { enum: RUN_KINDS }).notNull().default("flow"),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    companyExecutionSnapshot: jsonb(
      "company_execution_snapshot",
    ).$type<CompanyExecutionSnapshot>(),
    taskQualificationSnapshot: jsonb(
      "task_qualification_snapshot",
    ).$type<TaskQualificationLaunchSnapshot>(),
    taskAdmissionCheckedAt: timestamp("task_admission_checked_at", {
      withTimezone: true,
      mode: "date",
    }),
    taskAdmissionSnapshot: jsonb(
      "task_admission_snapshot",
    ).$type<TaskAdmissionSnapshot>(),
    taskLaunchIntentId: text("task_launch_intent_id").references(
      (): AnyPgColumn => taskLaunchIntents.id,
      { onDelete: "restrict" },
    ),
    retryOfRunId: text("retry_of_run_id"),
    sourceAgentId: text("source_agent_id"),
    launchedAt: timestamp("launched_at", { withTimezone: true, mode: "date" }),
    activitySortAt: timestamp("activity_sort_at", {
      withTimezone: true,
      mode: "date",
    }),
    activityTimestampProvenance: text(
      "activity_timestamp_provenance",
    ).$type<AgentActivityTimestampProvenance>(),
    knowledgeAccess: jsonb("knowledge_access").$type<KnowledgeAccessCapture>(),
    projectAgentProfile: jsonb(
      "project_agent_profile",
    ).$type<ProjectAgentProfileSnapshot>(),
    agentActivitySnapshot: jsonb(
      "agent_activity_snapshot",
    ).$type<AgentActivitySnapshot>(),
    agentKind: text("agent_kind", {
      enum: ["code_delivery", "operational"],
    }).$type<AgentKind>(),
    operationalIntegrityBaseline: jsonb(
      "operational_integrity_baseline",
    ).$type<OperationalRunIntegrityBaseline>(),
    operationalTerminal: jsonb(
      "operational_terminal",
    ).$type<OperationalTerminal>(),
    operationalCleanup: jsonb(
      "operational_cleanup",
    ).$type<OperationalCleanup>(),
    // M34 (ADR-089): set iff runKind='agent'. SET NULL so run history
    // survives catalog deletes (deletes are usage-guarded for live runs).
    agentId: text("agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    // ADR-255 (P2): immutable attachment witness for per-attachment concurrency
    // limits on project standalone agent runs; no cascade FK so detach never
    // removes run history and legacy unstamped rows stay NULL.
    agentLinkId: text("agent_link_id"),
    triggerSource: text("trigger_source", {
      enum: ["manual", "cron", "domain_event", "webhook", "flow", "scheduled"],
    }),
    // The event number is meaningful only in its source namespace.
    triggerEventId: bigint("trigger_event_id", { mode: "number" }),
    agentEventClaimId: text("agent_event_claim_id").references(
      () => agentEventClaims.id,
      { onDelete: "no action" },
    ),
    scheduledRequestSnapshot: jsonb(
      "scheduled_request_snapshot",
    ).$type<ScheduledAgentRequestSnapshot>(),
    triggerPayload: jsonb("trigger_payload").$type<Record<string, unknown>>(),
    scheduledLaunchId: text("scheduled_launch_id").references(
      () => scheduledTaskLaunches.id,
      { onDelete: "set null" },
    ),
    agentScheduleId: text("agent_schedule_id").references(
      () => agentSchedules.id,
      { onDelete: "set null" },
    ),
    // ADR-150: controlled-launch idempotency handle. Written INSIDE the run
    // INSERT so a re-driven batch item adopts its existing run (partial UNIQUE
    // `runs_evaluation_batch_item_uq`) rather than minting a second — a post-hoc
    // batch_item_id -> run_id lookup double-launches across the crash window.
    // No FK: a claim token, not a relation (the batch item may be GC'd apart).
    evaluationBatchItemId: text("evaluation_batch_item_id"),
    // ADR-187 (migration 0185): the librarian launch operation that created
    // this flow/agent run — never set on the librarian run itself. No FK: the
    // operation ledger lands later and references outlive a history clear.
    librarianOperationId: text("librarian_operation_id"),
    // M34 (ADR-090): the workspace axis the run ACTUALLY launched with,
    // snapshotted from the project's pinned (effective) definition at insert.
    // Terminal L3 enforcement reads this, NOT the agents catalog index (which
    // projects the newest revision and can diverge from a project's pin).
    agentWorkspace: text("agent_workspace", {
      enum: ["none", "repo_read", "worktree"],
    }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "cascade",
    }),
    // M36 Phase 5 (ADR-097): NULLABLE — a scratch-at-local-package assistant run
    // has NO project (it is rooted at a local-package working dir). Every other
    // run kind (flow/agent/project scratch) still carries a project_id; the
    // project-less variant is the ONLY null case and carries local_package_id
    // instead. Consumers branch on run_kind/null BEFORE dereferencing a project.
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    // M36 Phase 5 (ADR-097): launch-time snapshot of the local-package the
    // assistant session is rooted at; set iff this is a project-less scratch
    // run. Terminal/read paths read THIS snapshot, never re-deriving.
    localPackageId: text("local_package_id").references(
      () => localPackages.id,
      { onDelete: "cascade" },
    ),
    // ADR-122 (Project Brain): the launch-time decision to include ambient Brain
    // context for this run. NULL = inherit flow/agent config. Snapshots are
    // written at consumption (T4.2/T4.3), NEVER here (no recall/embedding at
    // launch). A dedicated column is required — runs.runner_snapshot no longer
    // exists post-M42 (moved to run_sessions).
    brainContext: boolean("brain_context"),
    flowId: text("flow_id").references(() => flows.id, {
      onDelete: "cascade",
    }),
    // M42 (ADR-114, migration 0082): the per-run runner mirror columns
    // (runner_id, runner_resolution_tier, capability_agent, runner_snapshot,
    // acp_session_id) + `runs_runner_idx` are DROPPED — `run_sessions` is the
    // SOLE source of truth. Every reader resolves the run's runner/resume state
    // via `loadActiveRunSession` / `loadRunSessions` / the activeSession* scalar
    // subqueries.
    status: text("status", {
      enum: [
        "Pending",
        "Running",
        "NeedsInput",
        "NeedsInputIdle",
        "HumanWorking",
        "WaitingOnChildren",
        "Waiting",
        "Review",
        "Crashed",
        "Done",
        "Abandoned",
        "Failed",
      ],
    })
      .notNull()
      .default("Pending"),
    // ADR-167: immutable at admission. B4 rejects unimported legacy rows
    // before migrations make the canonical contract the only legal mode.
    executionDataPlaneMode: text("execution_data_plane_mode", {
      enum: ["canonical_events_v1"],
    })
      .notNull()
      .default("canonical_events_v1"),
    // Allocated under the run-row lock when a contiguous canonical event is
    // accepted. Stored as bigint, never serialized through JavaScript number.
    nextExecutionEventSequence: bigint("next_execution_event_sequence", {
      mode: "bigint",
    })
      .notNull()
      .default(sql`0`),
    currentStepId: text("current_step_id"),
    flowVersion: text("flow_version").notNull(),
    flowRevision: text("flow_revision").notNull().default("unknown"),
    // Pinned immutable package revision (M10, ADR-021). Nullable for
    // pre-migration legacy rows; new runs always set it and the runner reads
    // the manifest + install path from this revision, not from live flows.*.
    flowRevisionId: text("flow_revision_id").references(
      () => flowRevisions.id,
      {
        onDelete: "set null",
      },
    ),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    checkpointAt: timestamp("checkpoint_at", {
      withTimezone: true,
      mode: "date",
    }),
    keepaliveUntil: timestamp("keepalive_until", {
      withTimezone: true,
      mode: "date",
    }),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    resumeStartedAt: timestamp("resume_started_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-176: the per-run bound ADR-175 declined to pre-empt. `driveResume`
    // deliberately returns `transient` without rolling back, which is correct
    // against the sweep's <=60 s cadence and a hot loop against the ~1 s
    // continuation worker. Both columns are reset in the SAME transaction that
    // stamps `resume_started_at`, so every new intent starts from zero — the
    // two repark release sites would otherwise strand a count into an
    // unrelated future intent.
    crashRecoverNextRetryAt: timestamp("crash_recover_next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    crashRecoverAttempts: integer("crash_recover_attempts")
      .notNull()
      .default(0),
    // Flow traversal coordination, separate from execution-host assignment and
    // prompt application. Every continuation write checks this renewable token.
    companyCancellationIntent: jsonb(
      "company_cancellation_intent",
    ).$type<CompanyRunCancellationIntent>(),
    flowDriverToken: text("flow_driver_token"),
    flowDriverLeaseExpiresAt: timestamp("flow_driver_lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-121 (G4): set when an idle run's HITL is answered and it awaits a slot;
    // the C3 admission FIFO key. Cleared when the run is admitted (status flips to
    // Running) so a re-idled run re-arms cleanly.
    resumeRequestedAt: timestamp("resume_requested_at", {
      withTimezone: true,
      mode: "date",
    }),
    // P0-5: a failed child of the current orchestrator node wakes its parked
    // coordinator even while siblings are pending. Kept apart from
    // `resumeRequestedAt`, which C3 admission reads as "HITL answered".
    failedChildWakeAt: timestamp("failed_child_wake_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-121 (INV-9): auto-drain ORIGIN marker — set at the run-INSERT inside
    // `launchRun` for queue-admitted (C2) runs. The precise `liveAuto` counter;
    // immutable launch-origin snapshot. NULL ⇒ manual/scratch/resume run (incl. an
    // ADR-119 force-relaunch of an auto task), which must NOT count as auto-drained.
    queueAdmittedAt: timestamp("queue_admitted_at", {
      withTimezone: true,
      mode: "date",
    }),
    // M19 crash-recover (ADR-034): the node id retained when a Running run is
    // crashed (current_step_id is nulled for a clean terminal read). Recover
    // re-dispatches THIS node; null → no resumable target → discard-only.
    resumeTargetStepId: text("resume_target_step_id"),
    // M27/T-C8: capability set resolved + frozen at launch (read by the runner
    // for in-flight immutability). Nullable for pre-migration / legacy runs.
    resolvedCapabilitySet: jsonb(
      "resolved_capability_set",
    ).$type<ResolvedCapabilitySet>(),
    // ADR-130: run-level withheld-MCP sink for flow AND agent launches (agent
    // runs persist no node_attempts materialization_plan). Nullable; never a secret.
    withheldMcps: jsonb("withheld_mcps").$type<WithheldMcp[]>(),
    deliveryPolicySnapshot: jsonb(
      "delivery_policy_snapshot",
    ).$type<DeliveryPolicy | null>(),
    // M37 (ADR-098, migration 0060): orchestrator run-tree. parent_run_id is the
    // delegator; root_run_id the tree root; delegation_snapshot the child's
    // launch-time effective agent-def; launch_mode distinguishes auto-DAG launches.
    parentRunId: text("parent_run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    rootRunId: text("root_run_id").references((): AnyPgColumn => runs.id, {
      onDelete: "set null",
    }),
    delegationSnapshot: jsonb(
      "delegation_snapshot",
    ).$type<DelegationSnapshot | null>(),
    launchMode: text("launch_mode", { enum: ["auto", "manual"] }),
    // M37 Phase 8 (ADR-099, migration 0060): a persistent swarm member parks
    // between turns (clean end_turn → NeedsInputIdle, acp_session_id retained)
    // instead of finalizing, and is re-messaged by addressable_key within its
    // orchestrator tree.
    persistent: boolean("persistent").notNull().default(false),
    addressableKey: text("addressable_key"),
    // M37 Phase 10 (ADR-099, migration 0060): worktree allocation mode for a
    // delegated child. null/`own` = today's per-run worktree from the base
    // branch; `shared` = N children of one root_run_id point at a single
    // pre-allocated tree with serialized writers (the promote-time guard keeps
    // at most one shared sibling Running per root). A shared-mode delegation
    // with no root_run_id is refused at launch (CONFIG).
    workspaceMode: text("workspace_mode", { enum: ["own", "shared"] }),
    // ADR-134: final target delivery evidence. Kept on the run because a shared
    // workspace can serve N runs; only the root run receives a shared-tree stat.
    promotedHeadSha: text("promoted_head_sha"),
    mergeCommitSha: text("merge_commit_sha"),
    diffStat: jsonb("diff_stat").$type<DeliveryDiffStat>(),
    executionPolicy: jsonb("execution_policy")
      .$type<ExecutionPolicy>()
      .notNull()
      .default({ preset: "supervised" }),
    flowPublicationGrant: jsonb(
      "flow_publication_grant",
    ).$type<FlowPublicationGrant>(),
    autonomousCompletionGrant: jsonb(
      "autonomous_completion_grant",
    ).$type<CompletionGrant>(),
    // ADR-126: auto-promotion hold. NULL ⇒ no hold. Survives rework by
    // construction (never cleared by state transitions). `launch` source is
    // written at run INSERT when the launcher opts out; `system` on give-up.
    promotionHold: jsonb("promotion_hold").$type<PromotionHold | null>(),
    // ADR-126: grace-window anchor, stamped alongside status='Review' at every
    // flow Review-flip site. NULL ⇒ no anchor ⇒ fail-closed (legacy runs stay
    // manual). Re-stamped on rework re-entry ⇒ grace window restarts. Consumed
    // by no domain-event consumer (D-3 — a column, NOT a run.review emit).
    reviewEnteredAt: timestamp("review_entered_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Cost-budget governance (migration 0061): per-run mutable budget state —
    // raise-and-resume ceiling override + per-scope notified rung (idempotency).
    // Nullable: a run with no budget interaction never writes this column.
    budgetState: jsonb("budget_state").$type<BudgetState>(),
    // (ADR-111, migration 0071) The launch-time snapshot of the resolved agent
    // config (declared defaults ← instance values). Written ONCE at spawn; the
    // prompt injection reads THIS column, never re-resolving from the mutable
    // definition/link. Nullable: only agent runs with declared config write it.
    agentConfig: jsonb("agent_config").$type<Record<string, unknown>>(),
    // ADR-117 (migration 0084): durable marker for the system_sweep cost-rollup
    // backstop — the last time it ATTEMPTED a cost reconcile for this run
    // (stamped on EVERY outcome: reconciled / missing-cost / error). Decouples
    // the sweep candidate set from rollup row state so (a) a run with no
    // durable usage events is attempted once and settled instead of monopolizing the
    // bounded oldest-first scan forever, and (b) a pre-0083 rollup with empty
    // by_runner (NULL marker) is re-reconciled once to backfill it. NULL = never
    // attempted by the sweep.
    costReconciledAt: timestamp("cost_reconciled_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-152: sha256 of the agent memory injected into THIS run's prompt at
    // initial spawn; NULL = none injected (the honest seed for every pre-0122
    // row and every flow/scratch run). The sibling memory-snapshot.md in the
    // run dir is GC'd with that dir after 7 days, so the durable, queryable
    // answer to "what did this agent remember when it acted" has to live here.
    // Deliberately NOT folded into runner_snapshot, which resume/recover reads
    // and which must stay runner identity only.
    agentMemoryHash: text("agent_memory_hash"),
    agentMemoryHashFormat: text(
      "agent_memory_hash_format",
    ).$type<AgentMemoryHashFormat>(),
    // ADR-156: how many agent→agent trigger hops this run is deep, snapshotted
    // at launch and never re-derived. A run launched from a domain event whose
    // actor_type='agent' inherits the producing run's depth + 1; every other
    // trigger source seeds 0. Bounds BOTH the cross-project ping-pong and the
    // same-project one that `tasks:create` opens (self-exclusion only filters
    // an agent's OWN events, so an A↔B pair loops freely without this).
    // DEFAULT 0 is the honest seed for every pre-0123 row: no chain spent.
    agentChainDepth: integer("agent_chain_depth").notNull().default(0),
    // ADR-157: what this launch actually mounted, snapshotted at spawn. The
    // terminal release and crash recovery read THIS and never re-derive from the
    // manifest or the attachment, either of which can change after launch and
    // point cleanup at paths this run never created. NULL = no mounts.
    contextMounts: jsonb("context_mounts").$type<ContextMountSnapshot[]>(),
    // ADR-165 (0129): the run's PUBLIC result contract, snapshotted by the
    // launcher in the run-insert transaction — from the pinned revision's
    // `result.export` for a flow run, from the parent's pinned
    // `flow_revisions.result_profiles` for a delegated agent child. The seam,
    // the finalizer and the collect route read ONLY this snapshot, never a live
    // catalog row. NULL = no public result contract.
    resultContract: jsonb("result_contract").$type<RunResultContract>(),
    // ADR-165 (0129): the EFFECTIVE delegation bounds an orchestrator node
    // computed at its start, keyed by node attempt. Admission and the scheduler
    // read it; an env change after the snapshot cannot alter a running tree.
    // NULL = env-only bounds (a pre-3.7.0 manifest, or no orchestrator started).
    delegationBounds: jsonb("delegation_bounds").$type<DelegationBounds>(),
    // ADR-166 (migration 0130): the run's ACTIVE execution assignment (the
    // driver-ownership epoch). Circular like parent_run_id. NULL means
    // "pre-Stage-A, never placed" — historical rows keep it forever.
    executionAssignmentId: text("execution_assignment_id").references(
      (): AnyPgColumn => executionAssignments.id,
      { onDelete: "set null" },
    ),
    // ADR-255: server-derived authoritative primary/auxiliary role, write-once
    // allocated primary attempt number, and immutable versioned witness.
    executionRole: text("execution_role", {
      enum: ["primary", "auxiliary"],
    }).$type<ExecutionRole>(),
    primaryAttemptNumber: integer("primary_attempt_number"),
    executionWitness: jsonb(
      "execution_witness",
    ).$type<TaskLaunchExecutionWitness | null>(),
  },
  (t) => ({
    isolationCaptureCheck: check("runs_isolation_capture_ck", sql`public.valid_isolation_run_capture(${t.isolationCaptureVersion}, ${t.taskLaunchIntentId}, ${t.isolationDecisions})`),
    conversationCheck: check("private_agent_run_shape", sql`${t.agentConversationId} IS NULL OR (
      ${t.runKind}='agent' AND ${t.agentKind}='code_delivery' AND NOT ${t.persistent}
      AND ${t.agentWorkspace}='none' AND ${t.flowVersion}='agent' AND ${t.flowRevision}='manual'
      AND ${t.triggerSource}='manual' AND ${t.projectId} IS NOT NULL AND ${t.createdByUserId} IS NOT NULL
      AND ${t.sourceAgentId} IS NOT NULL AND ${t.agentLinkId} IS NOT NULL
      AND (${t.agentId} IS NULL OR ${t.agentId}=${t.sourceAgentId})
      AND ${t.activitySortAt} IS NOT NULL AND ${t.activityTimestampProvenance}='launch'
      AND ${t.launchedAt} IS NOT NULL AND ${t.agentActivitySnapshot} IS NOT NULL
      AND ${t.taskId} IS NULL AND ${t.flowId} IS NULL AND ${t.flowRevisionId} IS NULL
      AND ${t.taskLaunchIntentId} IS NULL AND ${t.parentRunId} IS NULL AND ${t.rootRunId} IS NULL
      AND ${t.executionRole} IS NULL AND ${t.primaryAttemptNumber} IS NULL AND ${t.executionWitness} IS NULL
      AND ${t.resultContract} IS NULL AND ${t.agentEventClaimId} IS NULL AND ${t.scheduledLaunchId} IS NULL
      AND ${t.evaluationBatchItemId} IS NULL AND ${t.retryOfRunId} IS NULL AND ${t.localPackageId} IS NULL
      AND ${t.delegationSnapshot} IS NULL AND ${t.librarianOperationId} IS NULL AND ${t.agentScheduleId} IS NULL
      AND ${t.scheduledRequestSnapshot} IS NULL AND ${t.triggerEventId} IS NULL AND ${t.triggerPayload} IS NULL
      AND ${t.status} IN ('Pending','Running','Done','Failed','Crashed','Abandoned')
      AND ${t.isolationCaptureVersion}=1 AND ${t.isolationDecisions}->'workspace'='null'::jsonb
      AND jsonb_array_length(${t.isolationDecisions}->'slots')=1
      AND ${t.isolationDecisions}#>>'{slots,0,slot}'='default'
      AND ${t.isolationDecisions}#>'{slots,0,required}'='true'::jsonb
      AND ${t.isolationDecisions}#>>'{slots,0,policy,workspace}'='none'
    ) IS TRUE`),
    companyAgentShape: check(
      "runs_company_agent_shape_check",
      sql`((${t.companyId} IS NULL AND ${t.companyExecutionSnapshot} IS NULL) OR (${t.companyId} IS NOT NULL AND ${t.companyExecutionSnapshot} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.taskId} IS NULL AND ${t.flowId} IS NULL AND ${t.flowRevisionId} IS NULL AND ${t.localPackageId} IS NULL AND ${t.runKind}='agent' AND ${t.agentKind}='operational' AND ${t.agentWorkspace}='none' AND ${t.persistent}=false AND ${t.sourceAgentId} IS NOT NULL AND (${t.agentId} IS NULL OR ${t.agentId}=${t.sourceAgentId}) AND ${t.resultContract}->'definition'->>'id'=${t.sourceAgentId} AND ${companyAgentSnapshotShape(t.companyExecutionSnapshot, t.companyId)}) OR (${t.companyId} IS NOT NULL AND ${t.companyExecutionSnapshot} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.taskId} IS NULL AND ${t.flowId} IS NULL AND ${t.localPackageId} IS NULL AND ${t.runKind}='flow' AND ${t.agentKind} IS NULL AND ${t.agentWorkspace}='none' AND ${t.persistent}=false AND ${t.sourceAgentId} IS NOT NULL AND (${t.agentId} IS NULL OR ${t.agentId}=${t.sourceAgentId}) AND ${t.flowRevisionId} IS NOT NULL AND ${t.resultContract}->>'kind'='flow_export' AND ${t.resultContract}->'required'='true'::jsonb AND ${t.resultContract}->>'flowRevisionId'=${t.flowRevisionId} AND ${t.resultContract}->>'sha256' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${t.resultContract}->'schema')='object' AND ${companyFlowSnapshotShape(t.companyExecutionSnapshot, t.companyId)})) IS TRUE`,
    ),
    companyPendingPool: index("runs_company_pending_pool_idx")
      .on(t.runKind)
      .where(sql`${t.companyId} IS NOT NULL AND ${t.status}='Pending'`),
    companyHistoryIndex: index("runs_company_agent_history_idx")
      .on(t.companyId, t.sourceAgentId, t.activitySortAt.desc(), t.id.desc())
      .where(sql`${t.companyId} IS NOT NULL`),

    taskQualificationShape: check(
      "runs_task_qualification_snapshot_check",
      sql`${t.taskQualificationSnapshot} IS NULL OR (${t.runKind} = 'agent' AND ${t.agentKind} = 'operational' AND jsonb_typeof(${t.taskQualificationSnapshot}) = 'object' AND ${t.taskQualificationSnapshot}->'version' = '1'::jsonb AND ${t.taskQualificationSnapshot}->>'role' IN ('intake','qualifier') AND (${t.taskQualificationSnapshot}->>'role' <> 'qualifier' OR ${t.agentWorkspace} = 'repo_read' AND ${t.taskQualificationSnapshot}->>'taskId' = ${t.taskId} AND length(${t.taskQualificationSnapshot}->>'target') BETWEEN 1 AND 255 AND ${t.taskQualificationSnapshot}->>'sha' ~ '^[a-f0-9]{40}([a-f0-9]{24})?$')) IS TRUE`,
    ),
    taskAdmissionShape: check(
      "runs_task_admission_snapshot_check",
      sql`${t.taskAdmissionSnapshot} IS NULL OR (${t.taskId} IS NOT NULL AND jsonb_typeof(${t.taskAdmissionSnapshot})='object' AND jsonb_typeof(${t.taskAdmissionSnapshot}->'inputRevision')='number' AND (${t.taskAdmissionSnapshot}->>'mode'<>'required' OR jsonb_typeof(${t.taskAdmissionSnapshot}->'qualificationId')='string' AND jsonb_typeof(${t.taskAdmissionSnapshot}->'qualificationRevision')='number' AND ${t.taskAdmissionSnapshot}->>'evidenceSha' ~ '^[a-f0-9]{40}([a-f0-9]{24})?$') AND (${t.taskAdmissionSnapshot}->>'mode'<>'execution_child' OR jsonb_typeof(${t.taskAdmissionSnapshot}->'parent')='object') AND ((${t.taskLaunchIntentId} IS NULL AND ${t.taskAdmissionSnapshot}->'version'='1'::jsonb AND ${t.taskAdmissionSnapshot}->'policyVersion'='1'::jsonb AND ${t.taskAdmissionSnapshot}->>'mode' IN ('legacy','required','execution_child')) OR (${t.taskLaunchIntentId} IS NOT NULL AND ${t.taskAdmissionSnapshot}->'version'='2'::jsonb AND ${t.taskAdmissionSnapshot}->'policyVersion'='2'::jsonb AND ${t.taskAdmissionSnapshot}->>'intentId'=${t.taskLaunchIntentId} AND ${t.taskAdmissionSnapshot}->>'mode' IN ('manual','required','execution_child') AND ${t.taskAdmissionSnapshot}->>'basis'=CASE ${t.taskAdmissionSnapshot}->>'mode' WHEN 'manual' THEN 'manual' WHEN 'required' THEN 'automatic' ELSE 'execution_child' END AND ${t.taskAdmissionSnapshot}-ARRAY['version','policyVersion','mode','inputRevision','qualificationId','qualificationRevision','evidenceTarget','evidenceSha','parent','intentId','basis']='{}'::jsonb AND (${t.taskAdmissionSnapshot}->>'mode'<>'manual' OR ${t.taskAdmissionSnapshot}->'qualificationId'='null'::jsonb AND ${t.taskAdmissionSnapshot}->'qualificationRevision'='null'::jsonb AND ${t.taskAdmissionSnapshot}->'parent'='null'::jsonb AND (${t.taskAdmissionSnapshot}->>'evidenceSha' ~ '^[a-f0-9]{40}([a-f0-9]{24})?$' OR ${t.runKind}='agent' AND ${t.agentWorkspace}='none' AND ${t.taskAdmissionSnapshot}->'evidenceSha'='null'::jsonb))) OR (${t.taskLaunchIntentId} IS NULL AND ${t.runKind}='agent' AND ${t.persistent}=false
        AND ${t.taskAdmissionSnapshot}->'version'='3'::jsonb AND ${t.taskAdmissionSnapshot}->'policyVersion'='3'::jsonb
        AND ${t.taskAdmissionSnapshot}->>'mode'='execution_child' AND ${t.taskAdmissionSnapshot}->>'basis'='execution_child' AND ${t.taskAdmissionSnapshot}->>'scope'='consensus_draft'
        AND (${t.taskAdmissionSnapshot}->>'inputRevision')::numeric>0 AND (${t.taskAdmissionSnapshot}->>'inputRevision')::numeric=trunc((${t.taskAdmissionSnapshot}->>'inputRevision')::numeric)
        AND ${t.taskAdmissionSnapshot}->'parent'->>'parentRunId'=${t.parentRunId} AND ${t.taskAdmissionSnapshot}->'parent'->>'parentTaskId'=${t.taskId}
        AND ${t.taskAdmissionSnapshot}->'parent'->>'rootRunId'=${t.rootRunId}
        AND ${t.taskAdmissionSnapshot}->'parent'->>'parentAdmissionDigest' ~ '^[0-9a-f]{64}$'
        AND length(${t.taskAdmissionSnapshot}->'parent'->>'nodeAttemptId') BETWEEN 1 AND 256 AND length(${t.taskAdmissionSnapshot}->'parent'->>'nodeId') BETWEEN 1 AND 256
        AND jsonb_typeof(${t.taskAdmissionSnapshot}->'parent'->'round')='number' AND (${t.taskAdmissionSnapshot}->'parent'->>'round')::numeric>0 AND (${t.taskAdmissionSnapshot}->'parent'->>'round')::numeric=trunc((${t.taskAdmissionSnapshot}->'parent'->>'round')::numeric)
        AND length(${t.taskAdmissionSnapshot}->'parent'->>'participantId') BETWEEN 1 AND 256 AND ${t.taskAdmissionSnapshot}->'parent'->>'participantKind' IN ('runner','agent')
        AND length(${t.taskAdmissionSnapshot}->'parent'->>'runnerId') BETWEEN 1 AND 256
        AND (${t.taskAdmissionSnapshot}->'parent'->>'agentId' IS NOT DISTINCT FROM ${t.agentId})
        AND ${t.taskAdmissionSnapshot}->'parent'->>'promptDigest' ~ '^[0-9a-f]{64}$' AND ${t.taskAdmissionSnapshot}->'parent'->>'manifestDigest' ~ '^[0-9a-f]{64}$'
        AND ${t.taskAdmissionSnapshot}-ARRAY['version','policyVersion','mode','basis','scope','inputRevision','parent']='{}'::jsonb
        AND (${t.taskAdmissionSnapshot}->'parent')-ARRAY['parentRunId','parentTaskId','rootRunId','parentAdmissionDigest','nodeAttemptId','nodeId','round','participantId','participantKind','runnerId','agentId','promptDigest','manifestDigest']='{}'::jsonb
      ))) IS TRUE`,
    ),
    waitOwnerUnique: unique("runs_wait_owner_uq").on(t.projectId, t.id),
    launchIntentUnique: unique("runs_task_launch_intent_uq").on(
      t.taskLaunchIntentId,
    ),
    idxProjectStatus: index("runs_project_status_idx").on(
      t.projectId,
      t.status,
    ),
    agentRetryChildIndex: uniqueIndex("runs_agent_retry_child_uq")
      .on(t.retryOfRunId)
      .where(sql`${t.retryOfRunId} IS NOT NULL`),
    scheduledRequestShape: check(
      "runs_scheduled_request_shape",
      scheduledRequestShape(t.scheduledRequestSnapshot),
    ),
    agentActivityHistoryIndex: index("runs_agent_activity_history_idx")
      .on(t.projectId, t.sourceAgentId, t.activitySortAt.desc(), t.id.desc())
      .where(sql`${t.sourceAgentId} IS NOT NULL`),
    knowledgeAccessCheck: check(
      "runs_knowledge_access_check",
      sql`${t.knowledgeAccess} IS NULL OR (jsonb_typeof(${t.knowledgeAccess})='object' AND ${t.knowledgeAccess}->'schemaVersion' IN ('1'::jsonb,'2'::jsonb) AND ${t.knowledgeAccess}->>'state' IN ('capturing','complete','unknown') AND jsonb_typeof(${t.knowledgeAccess}->'generation')='number' AND ${t.knowledgeAccess}->>'generation' ~ '^[1-9][0-9]*$' AND jsonb_typeof(${t.knowledgeAccess}->'restrictions')='array' AND (${t.knowledgeAccess}->'schemaVersion'='2'::jsonb OR NOT (${t.knowledgeAccess}->'restrictions' @> '[{"kind":"agent_vault_revision_v1"}]'::jsonb))) IS TRUE`,
    ),
    agentActivitySnapshotCheck: check(
      "runs_agent_activity_snapshot_check",
      sql`(${t.sourceAgentId} IS NULL AND ${t.agentActivitySnapshot} IS NULL AND ${t.activitySortAt} IS NULL AND ${t.activityTimestampProvenance} IS NULL) OR (${t.sourceAgentId} IS NOT NULL AND ${t.activitySortAt} IS NOT NULL AND ${t.activityTimestampProvenance} IN ('launch','verified_creation','legacy_estimate','migration_estimate') AND (${t.activityTimestampProvenance} <> 'launch' OR ${t.launchedAt} IS NOT NULL) AND (${t.agentActivitySnapshot} IS NULL OR (jsonb_typeof(${t.agentActivitySnapshot}) = 'object' AND ${t.agentActivitySnapshot}->'version' = '1'::jsonb AND ${t.agentActivitySnapshot}->>'agentId' = ${t.sourceAgentId} AND ${t.agentActivitySnapshot}->>'definitionSha256' ~ '^[a-f0-9]{64}$'))) IS TRUE`,
    ),
    operationalDueIndex: index("runs_operational_cleanup_due_idx")
      .on(sql`(${t.operationalCleanup}->>'dueAt')`, t.id)
      .where(
        sql`(${t.agentKind} = 'operational' OR (${t.runKind}='flow' AND ${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.agentKind} IS NULL AND ${t.agentWorkspace}='none' AND ${t.companyExecutionSnapshot}->>'schemaVersion'='2' AND ${t.resultContract}->>'kind'='flow_export' AND ${t.resultContract}->'required'='true'::jsonb)) AND ${t.operationalCleanup}->>'state' IN ('armed','retry','removed','preserving')`,
      ),
    operationalContractCheck: check(
      "runs_operational_contract_check",
      sql`((${t.agentKind} IS NULL OR ${t.agentKind} = 'code_delivery') AND coalesce(${t.resultContract}->>'kind', '') <> 'agent_operational' OR ${t.agentKind} = 'operational' AND ${t.runKind} = 'agent' AND ${t.persistent} = false AND NOT (coalesce(${t.workspaceMode}, 'own') = 'shared' AND ${t.agentWorkspace} = 'worktree') AND ${t.agentWorkspace} IN ('none','repo_read','worktree') AND ${t.resultContract}->>'kind' = 'agent_operational' AND
        ((${t.resultContract}->'schemaVersion' = '1'::jsonb AND ${t.resultContract}->'semanticVersion' = '1'::jsonb)
        OR (${t.resultContract}->>'contractName'='operational_evidence_v2' AND ${t.resultContract}->'schemaVersion'='2'::jsonb AND ${t.resultContract}->'semanticVersion'='2'::jsonb
          AND ${t.resultContract}->'definition'->'completion'->>'contract'='operational_evidence_v2'
          AND ${t.resultContract}->>'schemaRef'='maister:operational_evidence_v2@'||(${t.resultContract}->>'sha256')))
        AND ${t.resultContract}->'required' = 'true'::jsonb AND ${t.resultContract}->>'sha256' ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${t.resultContract}->'schema') = 'object' AND jsonb_typeof(${t.resultContract}->'definition') = 'object' AND jsonb_typeof(${t.resultContract}->'provenance') = 'object') IS TRUE`,
    ),
    operationalTerminalCheck: check(
      "runs_operational_terminal_check",
      sql`(CASE WHEN ${t.agentKind} = 'operational' THEN ${t.status} <> 'Review' AND ${t.promotedHeadSha} IS NULL AND ${t.mergeCommitSha} IS NULL AND CASE WHEN ${t.status} IN ('Done','Failed','Crashed','Abandoned') THEN jsonb_typeof(${t.operationalTerminal}) = 'object' AND ${t.operationalTerminal}->'version' = '1'::jsonb AND ${t.operationalTerminal}->>'status' = ${t.status} AND ${t.operationalTerminal}->>'validation' IN ('valid','invalid','unchecked') AND ${t.operationalTerminal}->>'integrity' IN ('clean','changed','indeterminate','unchecked') AND jsonb_typeof(${t.operationalTerminal}->'reasonCodes') = 'array' AND jsonb_typeof(${t.operationalTerminal}->'evidenceIds') = 'array' AND (${t.operationalTerminal}->'successful' = 'false'::jsonb AND ${t.status} <> 'Done' AND ${t.operationalTerminal}->>'effectiveOutcome' IN ('partial','blocked','failed','cancelled','crashed') OR ${t.status} = 'Done' AND ${t.operationalTerminal}->'successful' = 'true'::jsonb AND ${t.operationalTerminal}->>'effectiveOutcome' = 'success' AND ${t.operationalTerminal}->>'validation' = 'valid' AND ${t.operationalTerminal}->>'integrity' = 'clean' AND jsonb_typeof(${t.operationalTerminal}->'resultRevision') = 'number') ELSE ${t.operationalTerminal} IS NULL END ELSE ${t.operationalTerminal} IS NULL END) IS TRUE`,
    ),
    operationalBaselineCheck: check(
      "runs_operational_baseline_check",
      sql`${t.operationalIntegrityBaseline} IS NULL OR ((${t.agentKind} = 'operational' OR (${t.runKind}='agent' AND ${t.agentKind}='code_delivery' AND ${t.taskLaunchIntentId} IS NOT NULL) OR (${t.runKind}='flow' AND ${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.agentKind} IS NULL AND ${t.agentWorkspace}='none')) AND jsonb_typeof(${t.operationalIntegrityBaseline}) = 'object' AND (
        (
          (
            (${t.operationalIntegrityBaseline}->'version' = '1'::jsonb AND
              (${t.agentKind} = 'operational' OR NOT jsonb_path_exists(${t.operationalIntegrityBaseline}, '$.contextMounts[*].baseline ? (@.version == 2)')))
            OR (${t.agentKind} = 'operational' AND operational_ephemeral_baseline_v2_valid(${t.operationalIntegrityBaseline}))
          )
          AND NOT jsonb_path_exists(${t.operationalIntegrityBaseline}, '$.contextMounts[*].baseline ? (@.version != 1 && @.version != 2)')
          AND operational_nested_baselines_valid(${t.operationalIntegrityBaseline}->'contextMounts')
          AND jsonb_typeof(${t.operationalIntegrityBaseline}->'generation') = 'number'
          AND jsonb_typeof(${t.operationalIntegrityBaseline}->'source') = 'array'
          AND jsonb_typeof(${t.operationalIntegrityBaseline}->'platform') = 'array'
        )
        OR (
          (${t.agentKind} = 'operational' OR (${t.runKind}='flow' AND ${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.agentKind} IS NULL AND ${t.agentWorkspace}='none'))
          AND operational_host_baseline_v3_valid(${t.operationalIntegrityBaseline})
        )
      ) AND pg_column_size(${t.operationalIntegrityBaseline}) <= 16777216) IS TRUE`,
    ),
    companyCancellationIntentCheck: check(
      "runs_company_cancellation_intent_check",
      sql`${t.companyCancellationIntent} IS NULL OR (${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL AND jsonb_typeof(${t.companyCancellationIntent})='object' AND ${t.companyCancellationIntent}->'version'='1'::jsonb AND ${t.companyCancellationIntent} ?& array['version','userId','requestedAt','assignmentId','driverToken'] AND ${t.companyCancellationIntent} - array['version','userId','requestedAt','assignmentId','driverToken']='{}'::jsonb AND jsonb_typeof(${t.companyCancellationIntent}->'userId')='string' AND char_length(${t.companyCancellationIntent}->>'userId') BETWEEN 1 AND 128 AND ${t.companyCancellationIntent}->>'requestedAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\\.[0-9]{3}Z$' AND (${t.companyCancellationIntent}->'assignmentId'='null'::jsonb OR jsonb_typeof(${t.companyCancellationIntent}->'assignmentId')='string') AND (${t.companyCancellationIntent}->'driverToken'='null'::jsonb OR jsonb_typeof(${t.companyCancellationIntent}->'driverToken')='string')) IS TRUE`,
    ),
    operationalCleanupCheck: check(
      "runs_operational_cleanup_check",
      sql`${t.operationalCleanup} IS NULL OR ((${t.agentKind} = 'operational' OR (${t.runKind}='flow' AND ${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.agentKind} IS NULL AND ${t.agentWorkspace}='none' AND ${t.companyExecutionSnapshot}->>'schemaVersion'='2' AND ${t.resultContract}->>'kind'='flow_export' AND ${t.resultContract}->'required'='true'::jsonb)) AND jsonb_typeof(${t.operationalCleanup}) = 'object' AND ${t.operationalCleanup}->'version' = '1'::jsonb AND ${t.operationalCleanup}->>'state' IN ('retained','armed','preserving','removed','released','retry','exhausted') AND ${t.operationalCleanup}->>'resourceKind' IN ('worktree','ephemeral_checkout','plain_directory','shared_repository') AND ${t.operationalCleanup}->>'workspace' IN ('none','repo_read','worktree') AND ${t.operationalCleanup}->'attempts' IN ('0'::jsonb,'1'::jsonb,'2'::jsonb,'3'::jsonb,'4'::jsonb,'5'::jsonb) AND jsonb_typeof(${t.operationalCleanup}->'revision') = 'number' AND ${t.operationalCleanup}->>'revision' ~ '^[1-9][0-9]*$' AND jsonb_typeof(${t.operationalCleanup}->'evidenceIds') = 'array' AND (${t.operationalCleanup}->'lease' = 'null'::jsonb OR jsonb_typeof(${t.operationalCleanup}->'lease') = 'object' AND ${t.operationalCleanup}->'lease' ?& array['id','owner','expiresAt']) AND (${t.operationalCleanup}->>'state' <> 'released' OR jsonb_typeof(${t.operationalCleanup}->'releasedAt') = 'string') AND (${t.operationalCleanup}->>'state' NOT IN ('removed','released') OR jsonb_typeof(${t.operationalCleanup}->'removedAt') = 'string')) IS TRUE`,
    ),
    flowDriverClaim: check(
      "runs_flow_driver_claim_check",
      sql`(${t.flowDriverToken} IS NULL AND ${t.flowDriverLeaseExpiresAt} IS NULL) OR (${t.runKind} = 'flow' AND ${t.flowDriverToken} IS NOT NULL AND ${t.flowDriverLeaseExpiresAt} IS NOT NULL)`,
    ),
    // ADR-176: a negative budget would make the worker's `<` predicate serve a
    // run forever, which is the unbounded retry the column exists to prevent.
    crashRecoverAttemptsCheck: check(
      "runs_crash_recover_attempts_check",
      sql`${t.crashRecoverAttempts} >= 0`,
    ),
    runKindCheck: check(
      "runs_run_kind_check",
      inLiteralList(t.runKind, RUN_KINDS),
    ),
    // ADR-185: a librarian run is project-less, task-less, persistent (never
    // TTL-abandoned while parked), owned by its user and workspace-less.
    librarianShapeCheck: check(
      "runs_librarian_shape_check",
      sql`${t.runKind} <> 'librarian' OR (${t.projectId} IS NULL AND ${t.taskId} IS NULL AND ${t.persistent} = true AND ${t.createdByUserId} IS NOT NULL AND ${t.agentWorkspace} IS NOT DISTINCT FROM 'none')`,
    ),
    // ADR-229: a space_librarian run is project-less, task-less, non-persistent,
    // owned by its initiating actor, workspace-less and tagged flow_version='space_librarian'.
    spaceLibrarianShapeCheck: check(
      "runs_space_librarian_shape_check",
      sql`${t.runKind} <> 'space_librarian' OR (${t.projectId} IS NULL AND ${t.taskId} IS NULL AND ${t.persistent} = false AND ${t.createdByUserId} IS NOT NULL AND ${t.agentWorkspace} IS NOT DISTINCT FROM 'none' AND ${t.flowVersion} IS NOT DISTINCT FROM 'space_librarian')`,
    ),
    uniqLibrarianOperation: unique("runs_librarian_operation_uq").on(
      t.librarianOperationId,
    ),
    idxFlowDriverLease: index("runs_flow_driver_lease_idx")
      .on(t.flowDriverLeaseExpiresAt, t.id)
      .where(sql`${t.flowDriverToken} IS NOT NULL`),
    idxIdleResumePool: index("runs_idle_resume_pool_idx")
      .on(t.runKind, t.resumeRequestedAt)
      .where(
        sql`${t.status}='NeedsInputIdle' AND ${t.resumeRequestedAt} IS NOT NULL`,
      ),
    idxProjectStatusKind: index("runs_project_status_kind_idx").on(
      t.projectId,
      t.status,
      t.runKind,
    ),
    idxTask: index("runs_task_idx").on(t.taskId),
    idxKindTask: index("runs_kind_task_idx").on(t.runKind, t.taskId),
    idxPeekParentLaunch: index("runs_peek_parent_launch_idx").on(
      t.parentRunId,
      t.launchedAt.asc().nullsLast(),
      t.id,
    ),
    idxParentRun: index("runs_parent_run_id_idx").on(t.parentRunId),
    idxRootRun: index("runs_root_run_id_idx").on(t.rootRunId),
    idxPromotedHeadSha: index("runs_promoted_head_sha_idx")
      .on(t.promotedHeadSha)
      .where(sql`${t.promotedHeadSha} IS NOT NULL`),
    idxMergeCommitSha: index("runs_merge_commit_sha_idx")
      .on(t.mergeCommitSha)
      .where(sql`${t.mergeCommitSha} IS NOT NULL`),
    // M34 (ADR-089): outbox→spawn no-dup claim under at-least-once redelivery.
    uniqAgentEventClaim: uniqueIndex("runs_agent_event_claim_uq")
      .on(t.agentEventClaimId)
      .where(
        sql`${t.agentEventClaimId} IS NOT NULL AND ${t.companyId} IS NULL AND ${t.retryOfRunId} IS NULL`,
      ),

    uniqCompanyTriggerEvent: uniqueIndex("runs_company_trigger_event_uq")
      .on(t.companyId, t.sourceAgentId, t.agentScheduleId, t.triggerEventId)
      .where(
        sql`${t.companyId} IS NOT NULL AND ${t.triggerEventId} IS NOT NULL AND ${t.retryOfRunId} IS NULL`,
      ),
    uniqScheduledLaunch: unique("runs_scheduled_launch_id_unique").on(
      t.scheduledLaunchId,
    ),
    // ADR-150: the controlled-launch seam's idempotency backstop. The run
    // INSERT's onConflictDoNothing targets this index, so a re-driven batch item
    // adopts the winner instead of double-launching.
    uniqEvaluationBatchItem: uniqueIndex("runs_evaluation_batch_item_uq")
      .on(t.evaluationBatchItemId)
      .where(sql`${t.evaluationBatchItemId} IS NOT NULL`),
    idxAgentSchedule: index("runs_agent_schedule_idx").on(t.agentScheduleId),
    // M37 Phase 8 (ADR-099): an addressable_key is unique within one
    // orchestrator tree among persistent children — the partial-index backstop
    // behind the launch.ts pre-insert check.
    uniqRootAddressableKey: uniqueIndex("runs_root_addressable_key_uq")
      .on(t.rootRunId, t.addressableKey)
      .where(sql`${t.persistent} = true`),
    // M37 (ADR-100): an as-plan/auto-DAG task launches EXACTLY ONCE over its
    // lifetime. This partial unique index is the DB backstop behind the
    // auto-launcher's hasAnyRun check-then-act — under concurrent dispatch the
    // second insert hits 23505 and launchAgentRun's onConflictDoNothing() dedups
    // it (returns {deduped}), so a released dependent can never double-launch.
    uniqAutoTask: uniqueIndex("runs_auto_task_uq")
      .on(t.taskId)
      .where(sql`${t.launchMode} = 'auto'`),
    // ADR-117 (migration 0083): supports the system_sweep cost-rollup backstop
    // reconcile's bounded `order by ended_at limit n` scan over finished runs.
    idxEndedAt: index("runs_ended_at_idx")
      .on(t.endedAt)
      .where(sql`ended_at is not null`),
    idxExecutionAssignment: index("runs_execution_assignment_idx").on(
      t.executionAssignmentId,
    ),
    // Migration 0410 (docs/database-schema.md §Hot-path query plan contract):
    // IDX-02..IDX-05 — Observatory run groups, /runs ledger ordering, Flow &
    // agent continuation candidate scans, and host-restart recovery.
    idxProjectStarted: index("runs_project_started_idx").on(
      t.projectId,
      t.startedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    idxStartedId: index("runs_started_id_idx").on(
      t.startedAt.desc().nullsFirst(),
      t.id.desc().nullsFirst(),
    ),
    idxContinuationActive: index("runs_continuation_active_idx")
      .on(t.runKind, t.id)
      .where(
        sql`${t.status} IN ('Running', 'NeedsInput', 'NeedsInputIdle', 'WaitingOnChildren')`,
      ),
    idxHostRestartRecovery: index("runs_host_restart_recovery_idx")
      .on(t.id)
      .where(
        sql`${t.status} = 'Crashed' AND ${t.runKind} = 'flow' AND ${t.parentRunId} IS NULL AND ${t.agentKind} IS NULL`,
      ),
    // ADR-255: primary attempt identity, standalone agent_task contract bounds,
    // partial unique (task_id, primary_attempt_number), and latest-primary scan.
    primaryAttemptShapeCheck: check(
      "runs_primary_attempt_shape_check",
      sql`((${t.executionRole} IS NULL AND ${t.primaryAttemptNumber} IS NULL AND ${t.executionWitness} IS NULL) OR (${t.executionRole} = 'primary' AND ${t.taskId} IS NOT NULL AND ${t.taskLaunchIntentId} IS NOT NULL AND ${t.primaryAttemptNumber} IS NOT NULL AND ${t.primaryAttemptNumber} >= 1 AND ${t.executionWitness} IS NOT NULL AND public.valid_task_execution_witness(${t.executionWitness}) AND ${t.executionWitness}->>'role' = 'primary' AND ${t.executionWitness}->>'targetKind' = ${t.runKind} AND (${t.runKind} <> 'flow' OR ${t.executionWitness}->>'flowId' = ${t.flowId} OR (${t.flowId} IS NULL AND ${t.flowRevisionId} IS NOT NULL)) AND (${t.runKind} <> 'agent' OR (${t.agentKind} = 'code_delivery' AND ${t.persistent} = false))) OR (${t.executionRole} = 'auxiliary' AND ${t.primaryAttemptNumber} IS NULL AND (${t.executionWitness} IS NULL OR (public.valid_task_execution_witness(${t.executionWitness}) AND ${t.executionWitness}->>'role' = 'auxiliary')))) IS TRUE`,
    ),
    agentTaskContractCheck: check(
      "runs_agent_task_contract_check",
      sql`((coalesce(${t.resultContract}->>'kind', '') <> 'agent_task' OR (${t.runKind} = 'agent' AND ${t.agentKind} = 'code_delivery' AND ${t.executionRole} = 'primary' AND ${t.taskId} IS NOT NULL AND ${t.taskLaunchIntentId} IS NOT NULL AND ${t.persistent} = false AND ${t.resultContract}->'schemaVersion' = '1'::jsonb AND ${t.resultContract}->'required' = 'true'::jsonb AND ${t.resultContract}->>'sha256' ~ '^[a-f0-9]{64}$' AND ${t.resultContract}->>'schemaRef' = 'maister:agent_task@' || (${t.resultContract}->>'sha256') AND jsonb_typeof(${t.resultContract}->'schema') = 'object')) AND NOT (${t.executionRole} = 'primary' AND ${t.runKind} = 'agent' AND ${t.executionWitness}->>'resultContractSha256' IS NOT NULL AND (coalesce(${t.resultContract}->>'kind', '') <> 'agent_task' OR ${t.resultContract}->>'sha256' IS DISTINCT FROM ${t.executionWitness}->>'resultContractSha256'))) IS TRUE`,
    ),
    uniqTaskPrimaryAttempt: uniqueIndex("runs_task_primary_attempt_uq")
      .on(t.taskId, t.primaryAttemptNumber)
      .where(
        sql`${t.executionRole} = 'primary' AND ${t.taskId} IS NOT NULL AND ${t.primaryAttemptNumber} IS NOT NULL`,
      ),
    idxTaskPrimaryLatest: index("runs_task_primary_latest_idx")
      .on(t.taskId, t.primaryAttemptNumber.desc(), t.id.desc())
      .where(sql`${t.executionRole} = 'primary' AND ${t.taskId} IS NOT NULL`),
    // ADR-255 (P2): partial slot indexes for single-debit attachment capacity.
    idxAgentLinkSlot: index("runs_agent_link_slot_idx")
      .on(t.agentLinkId)
      .where(
        sql`${t.runKind} = 'agent' AND ${t.companyId} IS NULL AND ${t.agentLinkId} IS NOT NULL AND ${t.status} IN ('Running', 'NeedsInput', 'HumanWorking')`,
      ),
    idxProjectSourceAgentLegacySlot: index(
      "runs_project_source_agent_legacy_slot_idx",
    )
      .on(t.projectId, sql`(coalesce(${t.sourceAgentId}, ${t.agentId}))`)
      .where(
        sql`${t.runKind} = 'agent' AND ${t.companyId} IS NULL AND ${t.agentLinkId} IS NULL AND ${t.projectId} IS NOT NULL AND coalesce(${t.sourceAgentId}, ${t.agentId}) IS NOT NULL AND ${t.status} IN ('Running', 'NeedsInput', 'HumanWorking')`,
      ),
    idxProjectPending: index("runs_project_pending_idx")
      .on(t.runKind, t.projectId, t.launchedAt, t.id)
      .where(sql`${t.status} = 'Pending' AND ${t.projectId} IS NOT NULL`),
  }),
);

export const operationalRunAcknowledgements = pgTable(
  "operational_run_acknowledgements",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    reason: text("reason", { enum: ["operation_failure", "cleanup_failure"] })
      .$type<OperationalAttentionReason>()
      .notNull(),
    revision: integer("revision").notNull(),
    acknowledgedAt: timestamp("acknowledged_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (table) => ({
    pk: primaryKey({
      columns: [table.userId, table.runId, table.reason, table.revision],
    }),
    runIndex: index("operational_ack_run_idx").on(table.runId),
    reasonRevisionCheck: check(
      "operational_ack_reason_revision_check",
      sql`${table.reason} IN ('operation_failure','cleanup_failure') AND ${table.revision} > 0`,
    ),
  }),
);

export const executionAssignments = pgTable(
  "execution_assignments",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    // RESTRICT: a host with placement history is retired, never deleted.
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    // The driver-ownership generation; strictly increasing per run.
    epoch: integer("epoch").notNull(),
    state: text("state", { enum: ASSIGNMENT_STATES }).notNull(),
    placementReason: text("placement_reason", {
      enum: PLACEMENT_REASONS,
    }).notNull(),
    // Host-scoped opaque `ws_<uuid>` handle, copied forward on a same-host mint.
    executionWorkspaceId: text("execution_workspace_id"),
    workspaceAdoptedAt: timestamp("workspace_adopted_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Reserved for Stage C lease renewal; always NULL in Stage A.
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    supersededById: text("superseded_by_id").references(
      (): AnyPgColumn => executionAssignments.id,
      { onDelete: "set null" },
    ),
    releasedReason: text("released_reason"),
    addressedStopRequestedAt: timestamp("addressed_stop_requested_at", {
      withTimezone: true,
      mode: "date",
    }),
    addressedStopRequestedBy: text("addressed_stop_requested_by"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    isolationOwner: unique("isolation_assignment_owner_uq").on(t.id, t.runId, t.executionHostId, t.epoch),
    workspaceOwner: unique("execution_assignments_workspace_owner_uq").on(
      t.id,
      t.runId,
      t.executionHostId,
    ),
    // E-EH-02: a mint never reuses an epoch (race backstop, 23505 → CONFLICT).
    uniqRunEpoch: unique("execution_assignments_run_epoch_uq").on(
      t.runId,
      t.epoch,
    ),
    // E-EH-02: at most one active assignment per run.
    uniqRunActive: uniqueIndex("execution_assignments_run_active_uq")
      .on(t.runId)
      .where(sql`${t.state} = 'active'`),
    idxHostState: index("execution_assignments_host_state_idx").on(
      t.executionHostId,
      t.state,
    ),
    epochCheck: check(
      "execution_assignments_epoch_check",
      sql`${t.epoch} >= 1`,
    ),
    addressedStopCheck: check(
      "execution_assignments_addressed_stop_check",
      sql`((${t.addressedStopRequestedAt} IS NULL AND ${t.addressedStopRequestedBy} IS NULL) OR (${t.addressedStopRequestedAt} IS NOT NULL AND char_length(${t.addressedStopRequestedBy}) BETWEEN 1 AND 128)) IS TRUE`,
    ),
    stateCheck: check(
      "execution_assignments_state_check",
      inLiteralList(t.state, ASSIGNMENT_STATES),
    ),
    placementReasonCheck: check(
      "execution_assignments_placement_reason_check",
      inLiteralList(t.placementReason, PLACEMENT_REASONS),
    ),
    // An active row never carries ended_at; a terminal row always does.
    activeShapeCheck: check(
      "execution_assignments_active_shape_check",
      sql`(${t.state} = 'active') = (${t.endedAt} IS NULL)`,
    ),
  }),
);

export const executionHostSlotReservations = pgTable(
  "execution_host_slot_reservations",
  {
    assignmentId: text("assignment_id")
      .primaryKey()
      .references(() => executionAssignments.id, { onDelete: "cascade" }),
    reservedAt: timestamp("reserved_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
);

export const taskLaunchRequestBackfill = pgTable(
  "task_launch_request_backfill",
  {
    id: text("id").primaryKey(),
    afterIntentId: text("after_intent_id"),
    scanned: bigint("scanned", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    complete: boolean("complete").notNull().default(false),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => ({
    singleton: check(
      "task_launch_request_backfill_singleton_ck",
      sql`${t.id} = 'singleton'`,
    ),
    state: check(
      "task_launch_request_backfill_state_ck",
      sql`${t.scanned} >= 0 AND ${t.complete} = (${t.completedAt} IS NOT NULL)`,
    ),
  }),
);

export const taskLaunchRequests = pgTable(
  "task_launch_requests",
  {
    isolationCaptureVersion: smallint("isolation_capture_version"),
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    principalKind: text("principal_kind", {
      enum: ["session_user", "project_token", "agent", "system"],
    }).notNull(),
    principalId: text("principal_id").notNull(),
    operation: text("operation", {
      enum: ["launch", "retry", "replace"],
    }).notNull(),
    requestKey: text("request_key").notNull(),
    payloadDigest: text("payload_digest").notNull(),
    state: text("state", {
      enum: [
        "pending_source",
        "accepted",
        "held",
        "cancelled",
        "expired",
        "replaced",
      ],
    }).notNull(),
    reservationLane: text("reservation_lane", {
      enum: ["ordinary", "concurrent"],
    }).notNull(),
    stateVersion: bigint("state_version", { mode: "bigint" }).notNull(),
    policyVersion: integer("policy_version").notNull(),
    policyKind: text("policy_kind", { enum: ["anyEligible", "pinned"] }),
    policyHostId: text("policy_host_id").references(() => executionHosts.id, {
      onDelete: "restrict",
    }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    sourceDeadline: timestamp("source_deadline", { withTimezone: true }),
    requestWitness: jsonb("request_witness").$type<Record<string, unknown>>(),
    executionWitness: jsonb(
      "execution_witness",
    ).$type<TaskLaunchExecutionWitness | null>(),
    terminalWitness: jsonb("terminal_witness").$type<Record<string, unknown>>(),
    sourceWitness: jsonb("source_witness").$type<Record<string, unknown>>(),
  },
  (t) => ({
    isolationCaptureCheck: check("task_launch_requests_isolation_capture_ck", sql`public.valid_isolation_launch_witness(${t.isolationCaptureVersion}, ${t.requestWitness}->'isolation')`),
    executionWitnessCheck: check(
      "task_launch_requests_execution_witness_ck",
      sql`(${t.executionWitness} IS NULL OR (public.valid_task_execution_witness(${t.executionWitness}) AND NOT (${t.reservationLane} = 'concurrent' AND ${t.executionWitness}->>'role' = 'primary' AND ${t.executionWitness}->>'targetKind' = 'agent'))) IS TRUE`,
    ),
    requestIdentity: unique("task_launch_requests_key_uq").on(
      t.principalKind,
      t.principalId,
      t.projectId,
      t.operation,
      t.requestKey,
    ),
    activeSource: uniqueIndex("task_launch_requests_pending_ordinary_uq")
      .on(t.taskId)
      .where(
        sql`${t.reservationLane} = 'ordinary' AND ${t.state} IN ('pending_source','held')`,
      ),
    dueSource: index("task_launch_requests_source_due_idx")
      .on(t.sourceDeadline, t.id)
      .where(sql`${t.state} = 'pending_source'`),
    terminalReceipt: check(
      "task_launch_requests_terminal_receipt_ck",
      sql`(
      (${t.terminalWitness} IS NULL AND ${t.state} NOT IN ('cancelled', 'expired', 'replaced'))
      OR (${t.policyVersion} = 2 AND ${t.state} IN ('cancelled', 'expired', 'replaced', 'held')
        AND jsonb_typeof(${t.terminalWitness}) = 'object'
        AND octet_length(${t.terminalWitness}::text) <= 2048
        AND length(${t.terminalWitness}->>'reason') BETWEEN 1 AND 128
        AND ${t.terminalWitness} - ARRAY['reason', 'requestKey', 'actorId', 'successorRequestId'] = '{}'::jsonb)
    ) IS TRUE`,
    ),
    verifiedSource: check(
      "task_launch_requests_verified_source_ck",
      sql`(
      (${t.sourceWitness} IS NULL AND (${t.policyVersion} = 1 OR ${t.state} <> 'accepted'))
      OR (${t.policyVersion} = 2 AND ${t.state} = 'accepted'
        AND jsonb_typeof(${t.sourceWitness}) = 'object'
        AND octet_length(${t.sourceWitness}::text) <= 2048
        AND ${t.sourceWitness} ?& ARRAY['commit', 'sourceRevision', 'hostId', 'binding']
        AND ${t.sourceWitness} - ARRAY['commit', 'sourceRevision', 'hostId', 'binding'] = '{}'::jsonb
        AND (${t.sourceWitness}->'commit' = 'null'::jsonb OR ${t.sourceWitness}->>'commit' ~ '^[a-f0-9]{40,64}$')
        AND ${t.sourceWitness}->>'sourceRevision' = ${t.requestWitness}->>'sourceRevision'
        AND length(${t.sourceWitness}->>'hostId') BETWEEN 1 AND 128
        AND (${t.policyKind} <> 'pinned' OR ${t.sourceWitness}->>'hostId' = ${t.policyHostId}))
    ) IS TRUE`,
    ),
    policy: check(
      "task_launch_requests_policy_ck",
      sql`(
      ${t.stateVersion} > 0 AND ${t.payloadDigest} ~ '^[a-f0-9]{64}$'
      AND ${t.state} IN ('pending_source','accepted','held','cancelled','expired','replaced')
      AND ${t.reservationLane} IN ('ordinary','concurrent')
      AND ((${t.policyVersion} = 1 AND ${t.policyKind} IS NULL AND ${t.policyHostId} IS NULL AND ${t.state} = 'accepted')
        OR (${t.policyVersion} = 2 AND ${t.requestWitness} IS NOT NULL
          AND ((${t.policyKind} = 'anyEligible' AND ${t.policyHostId} IS NULL)
            OR (${t.policyKind} = 'pinned' AND ${t.policyHostId} IS NOT NULL))))
      AND (${t.state} <> 'pending_source' OR ${t.sourceDeadline} > ${t.requestedAt})
    ) IS TRUE`,
    ),
  }),
);

// A transient source probe never mutates the immutable launch request or its replay receipt.
export const taskLaunchSourceWaits = pgTable(
  "task_launch_source_waits",
  {
    requestId: text("request_id")
      .primaryKey()
      .references(() => taskLaunchRequests.id, { onDelete: "cascade" }),
    detail: text("detail").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (table) => ({
    detailCheck: check(
      "task_launch_source_waits_detail_ck",
      inLiteralList(
        table.detail,
        TASK_LAUNCH_HOST_READINESS_DETAILS.filter(
          (detail) => detail !== "ready",
        ),
      ),
    ),
  }),
);

export const taskLaunchIntents = pgTable(
  "task_launch_intents",
  {
    isolationCaptureVersion: smallint("isolation_capture_version"),
    id: text("id")
      .primaryKey()
      .references(() => taskLaunchRequests.id, { onDelete: "restrict" }),
    schemaVersion: integer("schema_version").notNull().default(1),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "restrict" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    principalKind: text("principal_kind", {
      enum: ["session_user", "project_token", "agent", "system"],
    }).notNull(),
    principalId: text("principal_id").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    launchSource: text("launch_source", {
      enum: [
        "web",
        "api",
        "mcp",
        "scheduler",
        "retry",
        "execution_child",
        "recovery",
      ],
    }).notNull(),
    operation: text("operation", {
      enum: ["launch", "retry", "replace"],
    }).notNull(),
    requestKey: text("request_key").notNull(),
    payloadDigest: text("payload_digest").notNull(),
    taskRevision: integer("task_revision").notNull(),
    inputRevision: integer("input_revision").notNull(),
    inputDigest: text("input_digest").notNull(),
    inputSnapshot: jsonb("input_snapshot")
      .$type<TaskLaunchInputSnapshot>()
      .notNull(),
    settingsDigest: text("settings_digest").notNull(),
    settingsSnapshot: jsonb("settings_snapshot")
      .$type<TaskLaunchSettingsSnapshot>()
      .notNull(),
    requestedExecutionHostId: text("requested_execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    effectiveExecutionHostId: text("effective_execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    executionHostProvenance: text("execution_host_provenance", {
      enum: ["explicit", "projectDefault", "instanceDefault", "sharedRoot"],
    }),
    executionHostEligibilityRevision: text(
      "execution_host_eligibility_revision",
    ),
    basis: jsonb("basis").$type<TaskLaunchBasis>().notNull(),
    executionWitness: jsonb(
      "execution_witness",
    ).$type<TaskLaunchExecutionWitness | null>(),
    // ADR-255 (P2): immutable attachment witness for per-attachment capacity
    // accounting across preparing -> run_bound -> Running transitions.
    agentLinkId: text("agent_link_id"),
    reservationLane: text("reservation_lane", {
      enum: ["ordinary", "concurrent"],
    })
      .notNull()
      .default("ordinary"),
    replacesIntentId: text("replaces_intent_id").references(
      (): AnyPgColumn => taskLaunchIntents.id,
      { onDelete: "restrict" },
    ),
    sourceRunId: text("source_run_id").references(() => runs.id, {
      onDelete: "restrict",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    originalRunId: text("original_run_id"),
    state: text("state", { enum: TASK_LAUNCH_STATES })
      .notNull()
      .default("queued"),
    stateVersion: integer("state_version").notNull().default(1),
    parentObservedVersion: integer("parent_observed_version"),
    attempts: integer("attempts").notNull().default(0),
    dueAt: timestamp("due_at", { withTimezone: true, mode: "date" }),
    leaseToken: text("lease_token"),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    reason: text("reason"),
    terminalOutcome: text("terminal_outcome", {
      enum: ["Done", "Failed", "Crashed", "Abandoned"],
    }),
    dispatchCommittedAt: timestamp("dispatch_committed_at", {
      withTimezone: true,
      mode: "date",
    }),
    cancellationReceipt: jsonb(
      "cancellation_receipt",
    ).$type<TaskLaunchCancellationReceipt>(),
    preparationIdentity: jsonb(
      "preparation_identity",
    ).$type<TaskLaunchPreparationIdentity>(),
    preparationPhase:
      text("preparation_phase").$type<TaskLaunchPreparationPhase>(),
    cleanupState: text("cleanup_state", {
      enum: ["pending", "removed", "retained"],
    }),
    dispatchReceipt:
      jsonb("dispatch_receipt").$type<TaskLaunchDispatchReceipt>(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    isolationCaptureCheck: check("task_launch_intents_isolation_capture_ck", sql`public.valid_isolation_task_settings(${t.isolationCaptureVersion}, ${t.settingsSnapshot})`),
    executionWitnessCheck: check(
      "task_launch_intents_execution_witness_ck",
      sql`(${t.executionWitness} IS NULL OR public.valid_task_execution_witness(${t.executionWitness})) IS TRUE`,
    ),
    hostSelectionShape: check(
      "task_launch_intents_host_selection_shape_check",
      sql`(
        (${t.requestedExecutionHostId} IS NULL AND ${t.effectiveExecutionHostId} IS NULL
          AND ${t.executionHostProvenance} IS NULL AND ${t.executionHostEligibilityRevision} IS NULL)
        OR
        (${t.effectiveExecutionHostId} IS NOT NULL
          AND ${t.executionHostEligibilityRevision} ~ '^[0-9a-f]{64}$'
          AND ((${t.executionHostProvenance} = 'explicit'
              AND ${t.requestedExecutionHostId} = ${t.effectiveExecutionHostId})
            OR (${t.executionHostProvenance} IN ('projectDefault', 'instanceDefault')
              AND ${t.requestedExecutionHostId} IS NULL)
            OR (${t.executionHostProvenance} = 'sharedRoot'
              AND (${t.requestedExecutionHostId} IS NULL OR ${t.requestedExecutionHostId} = ${t.effectiveExecutionHostId}))))
      ) IS TRUE`,
    ),
    requestKeyUnique: unique("task_launch_intents_request_key_uq").on(
      t.principalKind,
      t.principalId,
      t.projectId,
      t.operation,
      t.requestKey,
    ),
    cancellationKey: uniqueIndex("task_launch_intents_cancel_key_uq")
      .on(
        t.projectId,
        sql`(${t.cancellationReceipt}->>'principalKind')`,
        sql`(${t.cancellationReceipt}->>'principalId')`,
        sql`(${t.cancellationReceipt}->>'requestKey')`,
      )
      .where(sql`${t.cancellationReceipt} IS NOT NULL`),
    activeTask: uniqueIndex("task_launch_intents_active_task_uq")
      .on(t.taskId)
      .where(
        sql`${t.reservationLane}='ordinary' AND ${t.state} IN ('queued','preparing','run_bound','held')`,
      ),
    runBinding: unique("task_launch_intents_run_binding_uq").on(
      t.originalRunId,
    ),
    replaceBinding: unique("task_launch_intents_replace_uq").on(
      t.replacesIntentId,
    ),
    recovery: index("task_launch_intents_recovery_idx").on(
      t.state,
      t.dueAt,
      t.id,
    ),
    history: index("task_launch_intents_history_idx").on(
      t.projectId,
      t.taskId,
      t.acceptedAt,
    ),
    idxAgentLinkSlot: index("task_launch_intents_agent_link_slot_idx")
      .on(t.agentLinkId)
      .where(
        sql`${t.preparationIdentity} IS NOT NULL AND ${t.agentLinkId} IS NOT NULL AND (${t.state} = 'preparing' OR (${t.state} = 'run_bound' AND ${t.dispatchCommittedAt} IS NULL))`,
      ),
    idxProjectAgentLegacySlot: index(
      "task_launch_intents_project_agent_legacy_slot_idx",
    )
      .on(t.projectId, sql`(${t.settingsSnapshot}->>'agentId')`)
      .where(
        sql`${t.preparationIdentity} IS NOT NULL AND ${t.agentLinkId} IS NULL AND ${t.settingsSnapshot}->>'kind' = 'agent' AND (${t.state} = 'preparing' OR (${t.state} = 'run_bound' AND ${t.dispatchCommittedAt} IS NULL))`,
      ),
    parentObligations: index("task_launch_intents_parent_obligations_idx")
      .on(
        t.projectId,
        sql`(${t.basis}->'parent'->>'parentRunId')`,
        t.acceptedAt,
        t.id,
      )
      .where(
        sql`${t.basis}->>'kind'='execution_child' AND ${t.runId} IS NULL AND ${t.originalRunId} IS NULL`,
      ),
    parentObservationCheck: check(
      "task_launch_intents_parent_observation_check",
      sql`${t.parentObservedVersion} IS NULL OR (${t.parentObservedVersion}>0 AND ${t.parentObservedVersion}<=${t.stateVersion} AND ${t.basis}->>'kind'='execution_child' AND ${t.runId} IS NULL AND ${t.originalRunId} IS NULL AND ${t.state} IN ('failed','cancelled')) IS TRUE`,
    ),
    stateCheck: check(
      "task_launch_intents_state_check",
      inLiteralList(t.state, TASK_LAUNCH_STATES),
    ),
    cancellationCheck: check(
      "task_launch_intents_cancellation_check",
      sql`${t.cancellationReceipt} IS NULL OR (${t.state}='cancelled' AND jsonb_typeof(${t.cancellationReceipt})='object' AND ${t.cancellationReceipt}->'version'='1'::jsonb AND ${t.cancellationReceipt}->>'principalKind' IN ('session_user','project_token','agent','system') AND length(${t.cancellationReceipt}->>'principalId') BETWEEN 1 AND 256 AND length(${t.cancellationReceipt}->>'requestKey') BETWEEN 1 AND 256 AND ${t.cancellationReceipt}->>'payloadDigest' ~ '^[0-9a-f]{64}$' AND jsonb_typeof(${t.cancellationReceipt}->'expectedStateVersion')='number' AND (${t.cancellationReceipt}->>'expectedStateVersion')::numeric>0 AND (${t.cancellationReceipt}->>'expectedStateVersion')::numeric=trunc((${t.cancellationReceipt}->>'expectedStateVersion')::numeric) AND jsonb_typeof(${t.cancellationReceipt}->'cancelledAt')='string' AND ${t.cancellationReceipt}->>'cancelledAt' ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}T' AND ${t.cancellationReceipt}->'actorUserId' IS NOT NULL AND octet_length(${t.cancellationReceipt}::text)<=8192 AND ${t.cancellationReceipt}-ARRAY['version','principalKind','principalId','actorUserId','requestKey','payloadDigest','expectedStateVersion','cancelledAt']='{}'::jsonb) IS TRUE`,
    ),
    shapeCheck: check(
      "task_launch_intents_shape_check",
      sql`(${t.schemaVersion}=1 AND ${t.taskRevision}>=0 AND ${t.inputRevision}>0 AND ${t.stateVersion}>0 AND ${t.attempts} BETWEEN 0 AND 3 AND length(${t.requestKey}) BETWEEN 1 AND 256 AND length(${t.principalId}) BETWEEN 1 AND 256 AND ${t.payloadDigest} ~ '^[0-9a-f]{64}$' AND ${t.inputDigest} ~ '^[0-9a-f]{64}$' AND ${t.settingsDigest} ~ '^[0-9a-f]{64}$' AND ${t.principalKind} IN ('session_user','project_token','agent','system') AND ${t.launchSource} IN ('web','api','mcp','scheduler','retry','execution_child','recovery') AND ${t.operation} IN ('launch','retry','replace') AND ${t.reservationLane} IN ('ordinary','concurrent') AND (${t.reason} IS NULL OR length(${t.reason}) BETWEEN 1 AND 256) AND ((${t.state}='preparing')=(${t.leaseToken} IS NOT NULL AND ${t.leaseExpiresAt} IS NOT NULL)) AND ((${t.leaseToken} IS NULL)=(${t.leaseExpiresAt} IS NULL)) AND (${t.state}<>'queued' OR ${t.dueAt} IS NOT NULL) AND (${t.state} NOT IN ('held','failed') OR ${t.reason} IS NOT NULL) AND (${t.state}<>'run_bound' OR ${t.runId} IS NOT NULL AND ${t.originalRunId}=${t.runId}) AND (${t.runId} IS NULL OR ${t.originalRunId}=${t.runId}) AND ((${t.state}='settled')=(${t.terminalOutcome} IS NOT NULL)) AND (${t.terminalOutcome} IS NULL OR ${t.terminalOutcome} IN ('Done','Failed','Crashed','Abandoned'))) IS TRUE`,
    ),
    snapshotCheck: check(
      "task_launch_intents_snapshot_check",
      sql`(jsonb_typeof(${t.inputSnapshot})='object' AND ${t.inputSnapshot}->'version' IN ('1'::jsonb,'2'::jsonb) AND ${t.inputSnapshot}->>'projectId'=${t.projectId} AND ${t.inputSnapshot}->>'taskId'=${t.taskId} AND jsonb_typeof(${t.inputSnapshot}->'title')='string' AND jsonb_typeof(${t.inputSnapshot}->'prompt')='string' AND jsonb_typeof(${t.inputSnapshot}->'clarifications')='array' AND jsonb_array_length(${t.inputSnapshot}->'clarifications')<=1000 AND octet_length(${t.inputSnapshot}::text)<=262144 AND jsonb_typeof(${t.settingsSnapshot})='object' AND ${t.settingsSnapshot}->'version' IN ('1'::jsonb,'2'::jsonb) AND (${t.settingsSnapshot}->>'kind'='flow' AND jsonb_typeof(${t.settingsSnapshot}->'flowId')='string' AND jsonb_typeof(${t.settingsSnapshot}->'flowRevisionId')='string' AND ${t.settingsSnapshot}->'agentId'='null'::jsonb AND ${t.settingsSnapshot}->'definitionSha256'='null'::jsonb OR ${t.settingsSnapshot}->>'kind'='agent' AND ${t.settingsSnapshot}->'flowId'='null'::jsonb AND ${t.settingsSnapshot}->'flowRefId'='null'::jsonb AND ${t.settingsSnapshot}->'flowRevisionId'='null'::jsonb AND jsonb_typeof(${t.settingsSnapshot}->'agentId')='string' AND ${t.settingsSnapshot}->>'definitionSha256' ~ '^[0-9a-f]{64}$') AND jsonb_typeof(${t.settingsSnapshot}->'sessions')='array' AND jsonb_array_length(${t.settingsSnapshot}->'sessions') BETWEEN 1 AND 64 AND (${t.settingsSnapshot}->>'baseCommit' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$' OR ${t.settingsSnapshot}->>'kind'='agent' AND ${t.settingsSnapshot}->>'workspace'='none' AND ${t.settingsSnapshot}->'baseCommit'='null'::jsonb) AND jsonb_typeof(${t.settingsSnapshot}->'autoPromote')='boolean' AND jsonb_typeof(${t.settingsSnapshot}->'executionPolicy')='object' AND jsonb_typeof(${t.settingsSnapshot}->'deliveryPolicy')='object' AND octet_length(${t.settingsSnapshot}::text)<=131072 AND jsonb_typeof(${t.basis})='object' AND ${t.basis}->>'kind' IN ('manual','automatic','execution_child') AND (${t.basis}->>'kind'<>'manual' OR ${t.principalKind}='session_user' AND ${t.actorUserId}=${t.principalId} AND ${t.basis}->>'userId'=${t.actorUserId}) AND (${t.basis}->>'kind'<>'automatic' OR jsonb_typeof(${t.basis}->'qualificationId')='string' AND jsonb_typeof(${t.basis}->'qualificationRevision')='number' AND ${t.basis}->>'qualificationInputDigest' ~ '^[0-9a-f]{64}$' AND ${t.basis}->>'evidenceSha' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$') AND (${t.basis}->>'kind'<>'execution_child' OR jsonb_typeof(${t.basis}->'parent')='object')) IS TRUE`,
    ),
    preparationCheck: check(
      "task_launch_intents_preparation_check",
      sql`((${t.preparationIdentity} IS NULL AND ${t.preparationPhase} IS NULL) OR (
        jsonb_typeof(${t.preparationIdentity})='object' AND ${t.preparationIdentity} ?& ARRAY['runId','taskAttemptNumber','branch','parentRepoPath','worktreePath','resourceId','incarnationId','baseCommit','inputDigest','settingsDigest']
        AND length(${t.preparationIdentity}->>'runId') BETWEEN 1 AND 256
        AND jsonb_typeof(${t.preparationIdentity}->'taskAttemptNumber')='number' AND (${t.preparationIdentity}->>'taskAttemptNumber')::numeric>0 AND (${t.preparationIdentity}->>'taskAttemptNumber')::numeric=trunc((${t.preparationIdentity}->>'taskAttemptNumber')::numeric)
        AND ${t.preparationIdentity}->>'resourceId' ~ '^[0-9a-f]{64}$' AND length(${t.preparationIdentity}->>'incarnationId') BETWEEN 1 AND 256
        AND (
          ${t.preparationIdentity}->'version' IN ('3'::jsonb,'4'::jsonb) AND ${t.preparationIdentity}->'worktreePath'='null'::jsonb
          OR jsonb_typeof(${t.preparationIdentity}->'worktreePath')='string' AND length(${t.preparationIdentity}->>'worktreePath') BETWEEN 1 AND 4096
        )
        AND (${t.preparationIdentity}->>'baseCommit' IS NOT DISTINCT FROM ${t.settingsSnapshot}->>'baseCommit')
        AND ${t.preparationIdentity}->>'inputDigest'=${t.inputDigest} AND ${t.preparationIdentity}->>'settingsDigest'=${t.settingsDigest}
        AND (${t.preparationIdentity}->'version'='1'::jsonb AND ${t.settingsSnapshot}->>'kind'='flow'
          AND jsonb_typeof(${t.preparationIdentity}->'branch')='string' AND jsonb_typeof(${t.preparationIdentity}->'parentRepoPath')='string'
          AND ${t.preparationIdentity}->>'baseCommit' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'
          OR ${t.preparationIdentity}->'version'='2'::jsonb AND ${t.preparationIdentity}->>'kind'='agent' AND ${t.settingsSnapshot}->>'kind'='agent'
          AND ${t.preparationIdentity}->>'workspace'=${t.settingsSnapshot}->>'workspace'
          AND jsonb_typeof(${t.preparationIdentity}->'runtimePath')='string' AND length(${t.preparationIdentity}->>'runtimePath') BETWEEN 1 AND 4096
          AND (${t.preparationIdentity}->>'workspace'='none' AND ${t.preparationIdentity}->'parentRepoPath'='null'::jsonb AND ${t.preparationIdentity}->'branch'='null'::jsonb AND ${t.preparationIdentity}->'baseCommit'='null'::jsonb
            OR ${t.preparationIdentity}->>'workspace' IN ('repo_read','worktree') AND jsonb_typeof(${t.preparationIdentity}->'parentRepoPath')='string'
              AND ${t.preparationIdentity}->>'baseCommit' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'
              AND (${t.preparationIdentity}->>'workspace'='repo_read' AND ${t.preparationIdentity}->'branch'='null'::jsonb OR ${t.preparationIdentity}->>'workspace'='worktree' AND jsonb_typeof(${t.preparationIdentity}->'branch')='string'))
          OR ${t.preparationIdentity}->'version'='3'::jsonb AND ${t.settingsSnapshot}->>'kind'='flow'
          AND ${t.preparationIdentity}->'parentRepoPath'='null'::jsonb AND ${t.preparationIdentity}->'worktreePath'='null'::jsonb
          AND jsonb_typeof(${t.preparationIdentity}->'executionHostId')='string'
          AND length(${t.preparationIdentity}->>'executionHostId') BETWEEN 1 AND 128
          AND (${t.effectiveExecutionHostId} IS NULL OR ${t.preparationIdentity}->>'executionHostId'=${t.effectiveExecutionHostId})
          AND jsonb_typeof(${t.preparationIdentity}->'branch')='string' AND length(${t.preparationIdentity}->>'branch') BETWEEN 1 AND 256
          AND ${t.preparationIdentity}->>'baseCommit' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'
          OR ${t.preparationIdentity}->'version'='4'::jsonb AND ${t.preparationIdentity}->>'kind'='agent' AND ${t.settingsSnapshot}->>'kind'='agent'
          AND ${t.preparationIdentity}->>'workspace'=${t.settingsSnapshot}->>'workspace'
          AND ${t.preparationIdentity}->'parentRepoPath'='null'::jsonb AND ${t.preparationIdentity}->'worktreePath'='null'::jsonb AND ${t.preparationIdentity}->'runtimePath'='null'::jsonb
          AND jsonb_typeof(${t.preparationIdentity}->'executionHostId')='string'
          AND length(${t.preparationIdentity}->>'executionHostId') BETWEEN 1 AND 128
          AND (${t.effectiveExecutionHostId} IS NULL OR ${t.preparationIdentity}->>'executionHostId'=${t.effectiveExecutionHostId})
          AND (${t.preparationIdentity}->>'workspace'='none' AND ${t.preparationIdentity}->'baseCommit'='null'::jsonb AND ${t.preparationIdentity}->'branch'='null'::jsonb
            OR ${t.preparationIdentity}->>'workspace' IN ('repo_read','worktree') AND ${t.preparationIdentity}->>'baseCommit' ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'
              AND (${t.preparationIdentity}->>'workspace'='repo_read' AND ${t.preparationIdentity}->'branch'='null'::jsonb
                OR ${t.preparationIdentity}->>'workspace'='worktree' AND jsonb_typeof(${t.preparationIdentity}->'branch')='string' AND length(${t.preparationIdentity}->>'branch') BETWEEN 1 AND 256)))
        AND ${t.preparationPhase} IN ('reserved','checkout_ready','materializing','materialized','run_bound') AND octet_length(${t.preparationIdentity}::text)<=16384
      )) IS TRUE AND (${t.cleanupState} IS NULL OR ${t.cleanupState} IN ('pending','removed','retained'))`,
    ),
  }),
);

export type ExecutionAssignment = typeof executionAssignments.$inferSelect;

export const taskLaunchHostReservations = pgTable(
  "task_launch_host_reservations",
  {
    intentId: text("intent_id")
      .primaryKey()
      .references(() => taskLaunchIntents.id, { onDelete: "restrict" }),
    runId: text("run_id").notNull().unique(),
    hostId: text("host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    assignmentId: text("assignment_id").unique(),
    pool: text("pool", { enum: ["flow", "agent"] }).notNull(),
    state: text("state", {
      enum: ["provisional", "transferred", "released"],
    }).notNull(),
    witness: jsonb("witness").$type<Record<string, unknown>>().notNull(),
    reservedAt: timestamp("reserved_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    owner: foreignKey({
      name: "task_launch_host_reservations_assignment_fk",
      columns: [t.assignmentId, t.runId, t.hostId],
      foreignColumns: [
        executionAssignments.id,
        executionAssignments.runId,
        executionAssignments.executionHostId,
      ],
    }).onDelete("restrict"),
    occupancy: index("task_launch_host_reservations_provisional_idx")
      .on(t.hostId, t.pool)
      .where(sql`${t.state} = 'provisional'`),
    transitionShape: check(
      "task_launch_host_reservations_shape_ck",
      sql`${t.pool} IN ('flow','agent') AND
      ((${t.state} = 'provisional' AND ${t.assignmentId} IS NULL) OR
       (${t.state} = 'transferred' AND ${t.assignmentId} IS NOT NULL) OR ${t.state} = 'released')`,
    ),
  }),
);

export type Task = typeof tasks.$inferSelect;

export type TaskStatus = Task["status"];

export type TaskStage = Task["stage"];

export type Run = typeof runs.$inferSelect;

export type RunStatus = Run["status"];

export const taskQualifications = pgTable(
  "task_qualifications",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    policyVersion: integer("policy_version").notNull().default(1),
    inputRevision: integer("input_revision").notNull(),
    inputDigest: text("input_digest").notNull(),
    requestKey: text("request_key").notNull(),
    payloadDigest: text("payload_digest").notNull(),
    expectedQualificationRevision: integer("expected_qualification_revision"),
    authorKind: text("author_kind", {
      enum: ["user", "project_token", "agent_run"],
    }).notNull(),
    authorIdentity: text("author_identity").notNull(),
    authorTokenId: text("author_token_id"),
    authorUserId: text("author_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    authorRunId: text("author_run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    originalRunId: text("original_run_id"),
    evidenceTarget: text("evidence_target").notNull(),
    evidenceSha: text("evidence_sha"),
    value: jsonb("value").$type<TaskQualificationValue>().notNull(),
    routing: jsonb("routing").$type<TaskQualificationRouting>().notNull(),
    publicationState: text("publication_state", {
      enum: ["candidate", "accepted", "rejected"],
    }).notNull(),
    publicationReason: text("publication_reason"),
    publishedAt: timestamp("published_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revisionUnique: unique("task_qualification_revision_uq").on(
      t.taskId,
      t.revision,
    ),
    requestUnique: unique("task_qualification_request_uq").on(
      t.taskId,
      t.inputRevision,
      t.requestKey,
    ),
    candidateUnique: uniqueIndex("task_qualification_run_input_uq")
      .on(t.taskId, t.originalRunId, t.inputRevision)
      .where(sql`${t.originalRunId} IS NOT NULL`),
    history: index("task_qualification_history_idx").on(
      t.projectId,
      t.taskId,
      t.revision.desc(),
    ),
    pending: index("task_qualification_candidate_idx")
      .on(t.originalRunId, t.taskId)
      .where(sql`${t.publicationState} = 'candidate'`),
    shape: check(
      "task_qualification_shape_check",
      sql`(${t.policyVersion} = 1 AND ${t.inputRevision} >= 1 AND ${t.revision} >= 1 AND ${t.inputDigest} ~ '^[a-f0-9]{64}$' AND ${t.payloadDigest} ~ '^[a-f0-9]{64}$' AND ((${t.evidenceSha} IS NULL AND ${t.value}->>'decision' <> 'ready') OR ${t.evidenceSha} ~ '^[a-f0-9]{40}([a-f0-9]{24})?$') AND ${t.authorKind} IN ('user','project_token','agent_run') AND (${t.authorKind} <> 'agent_run' OR ${t.originalRunId} IS NOT NULL AND ${t.authorTokenId} IS NOT NULL) AND (${t.authorRunId} IS NULL OR ${t.authorRunId} = ${t.originalRunId}) AND pg_column_size(${t.value}) <= 131072 AND validate_task_qualification_v1(${t.value}) AND ((${t.publicationState} = 'candidate' AND ${t.publishedAt} IS NULL AND ${t.publicationReason} IS NULL AND ${t.authorKind} = 'agent_run') OR (${t.publicationState} = 'accepted' AND ${t.publishedAt} IS NOT NULL AND ${t.publicationReason} IS NULL) OR (${t.publicationState} = 'rejected' AND ${t.publishedAt} IS NOT NULL AND length(${t.publicationReason}) BETWEEN 1 AND 256))) IS TRUE`,
    ),
  }),
);
