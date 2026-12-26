import type {
  EvaluationRecipeDefinition,
  EvaluationRunIdentitySnapshot,
  EvaluationMethodCompat,
  EvaluationPanelRoleBinding,
  EvaluationPanelPolicy,
} from "@/lib/evaluations/types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  jsonb,
  timestamp,
  index,
  unique,
  check,
  type AnyPgColumn,
  uniqueIndex,
  boolean,
  numeric,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { projects } from "./projects";
import { packageInstalls } from "./flows-packages";
import { agents } from "./agents-catalog";
import { tasks, runs } from "./runs-core";

// --- Evaluation Lab (M46, ADR-142..145) ------------------------------------
// The neutral Study/participant/recipe model that supersedes the task-bound
// Experiment coupling (ADR-124). Foundational tables only — the platform-config
// (0105) and execution/evidence (0106) tables land in later migrations. A
// migrated legacy Experiment keeps its id as the Study id and records
// `legacy_experiment_id` (ADR-139 D1/D2).

export const evaluationStudies = pgTable(
  "evaluation_studies",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // RESTRICT: a task cannot be deleted while a Study references it — the Study
    // must be archived/deleted first (ADR-139 D2). Distinct from experiments,
    // which cascade.
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    title: text("title").notNull(),
    purpose: text("purpose"),
    status: text("status", {
      enum: ["draft", "open", "decided", "archived"],
    })
      .notNull()
      .default("draft"),
    // Optimistic-concurrency guard; PATCH/DELETE require If-Match on this.
    version: integer("version").notNull().default(1),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Set only for Studies migrated from a legacy Experiment; UNIQUE so the
    // 0090->0104 backfill is one-to-one. Nullable columns allow many NULLs in a
    // Postgres UNIQUE, so new Studies (NULL) never collide.
    legacyExperimentId: text("legacy_experiment_id"),
    archivedReason: text("archived_reason"),
    // The original Experiment row preserved verbatim at backfill time so the
    // Study stays self-contained now that migration 0120 (ADR-150) has dropped
    // the experiments table. Null for natively-created Studies.
    legacySnapshot: jsonb("legacy_snapshot").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true, mode: "date" }),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    idxProjectStatus: index("evaluation_studies_project_status_idx").on(
      t.projectId,
      t.status,
    ),
    idxTask: index("evaluation_studies_task_idx").on(t.taskId),
    uniqLegacyExperiment: unique("evaluation_studies_legacy_experiment_uq").on(
      t.legacyExperimentId,
    ),
    statusCheck: check(
      "evaluation_studies_status_check",
      sql`${t.status} in ('draft', 'open', 'decided', 'archived')`,
    ),
  }),
);

export const evaluationRecipes = pgTable(
  "evaluation_recipes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    key: text("key").notNull(),
    label: text("label").notNull(),
    // Immutable recipe definition. M46 carries legacy variant configs; the fully
    // typed controlled recipe (slot bindings, execution policy) is M47 (ADR-143).
    // Never rewritten after first launch — tombstone + add instead.
    definition: jsonb("definition")
      .$type<EvaluationRecipeDefinition>()
      .notNull(),
    definitionDigest: text("definition_digest").notNull(),
    replicateGroup: text("replicate_group"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    tombstonedAt: timestamp("tombstoned_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    uniqStudyKey: unique("evaluation_recipes_study_key_uq").on(
      t.studyId,
      t.key,
    ),
    idxStudy: index("evaluation_recipes_study_idx").on(t.studyId),
  }),
);

export const evaluationParticipants = pgTable(
  "evaluation_participants",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    // SET NULL: a participant survives Run deletion via its copied
    // `run_identity` snapshot; the live link just becomes unavailable (D3).
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    sourceType: text("source_type", {
      enum: ["observed", "launched"],
    }).notNull(),
    // Only set for launched participants (the owning recipe lineage).
    recipeId: text("recipe_id").references(() => evaluationRecipes.id, {
      onDelete: "set null",
    }),
    label: text("label").notNull(),
    displayOrder: integer("display_order").notNull().default(0),
    replicateGroup: text("replicate_group"),
    replicateOrdinal: integer("replicate_ordinal"),
    launchReason: text("launch_reason", {
      enum: ["initial", "manual_relaunch", "replicate"],
    }),
    // Crash-safe adoption anchor for controlled launches: the owning batch
    // item. The partial unique below makes participant creation convergent —
    // a re-driven item adopts its existing participant, never duplicates it.
    batchItemId: text("batch_item_id").references(
      (): AnyPgColumn => {
        return evaluationLaunchBatchItems.id;
      },
      { onDelete: "set null" },
    ),
    // Copied provenance so history survives Run deletion. Bounded, opaque —
    // never a private path, session id, adapter env, or credential.
    runIdentity: jsonb("run_identity").$type<EvaluationRunIdentitySnapshot>(),
    joinedAt: timestamp("joined_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    frozenAt: timestamp("frozen_at", { withTimezone: true, mode: "date" }),
    // Tombstone: once referenced by a sealed evidence snapshot, removal keeps
    // the row for queryable history (D3).
    removedAt: timestamp("removed_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    idxStudy: index("evaluation_participants_study_idx").on(t.studyId),
    idxRun: index("evaluation_participants_run_idx").on(t.runId),
    // One live participant per (study, run): partial UNIQUE excludes tombstones
    // so a removed Run can be re-added as a fresh participant.
    uniqLiveStudyRun: uniqueIndex("evaluation_participants_live_run_uq")
      .on(t.studyId, t.runId)
      .where(sql`${t.runId} is not null and ${t.removedAt} is null`),
    // One participant per launch-batch item (crash-safe adoption target).
    uniqBatchItem: uniqueIndex("evaluation_participants_batch_item_uq")
      .on(t.batchItemId)
      .where(sql`${t.batchItemId} is not null`),
    sourceTypeCheck: check(
      "evaluation_participants_source_type_check",
      sql`${t.sourceType} in ('observed', 'launched')`,
    ),
    // Observed participants never carry a recipe/launch lineage; launched ones
    // must (the owning recipe is set at launch).
    observedNoRecipeCheck: check(
      "evaluation_participants_observed_no_recipe_check",
      sql`(${t.sourceType} = 'launched') or (${t.recipeId} is null and ${t.launchReason} is null and ${t.replicateOrdinal} is null)`,
    ),
    replicatePositiveCheck: check(
      "evaluation_participants_replicate_positive_check",
      sql`${t.replicateOrdinal} is null or ${t.replicateOrdinal} >= 1`,
    ),
  }),
);

// --- Evaluation platform configuration (M46, ADR-143/145; 0108) ------------
// Immutable package-derived Method revisions + mutable admin Panels/Profiles
// and project overrides (D6, D8). Package content NEVER contains credentials,
// concrete runner ids, host model ids, or executable scripts (D7); portable
// method definitions resolve checks/aggregators only through closed registries.

// A package install's projected Evaluation Method revision. The immutable
// version is the containing install's versionLabel + resolvedRevision/digests —
// there is deliberately NO method-local version field (D6, avoids skew).
export const evaluationMethodRevisions = pgTable(
  "evaluation_method_revisions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    // RESTRICT: a package install cannot be deleted while a projected method
    // revision references it (usage-guarded, D6). Detach happens first.
    packageInstallId: text("package_install_id")
      .notNull()
      .references(() => packageInstalls.id, { onDelete: "restrict" }),
    // The method id within the package (e.g. "sdd-quality").
    methodId: text("method_id").notNull(),
    // `<packageName>:<methodId>` (D6).
    qualifiedId: text("qualified_id").notNull(),
    // Denormalized for the Methodologies list (package/version/SHA display).
    packageName: text("package_name").notNull(),
    versionLabel: text("version_label").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    // The normalized method definition (opaque, closed-registry refs only).
    normalizedDefinition: jsonb("normalized_definition")
      .$type<Record<string, unknown>>()
      .notNull(),
    definitionDigest: text("definition_digest").notNull(),
    promptDigest: text("prompt_digest").notNull(),
    schemaDigest: text("schema_digest").notNull(),
    compat: jsonb("compat").$type<EvaluationMethodCompat>().notNull(),
    // Mutable activation state; health (ready|degraded|incompatible) is derived.
    activation: text("activation", { enum: ["enabled", "disabled"] })
      .notNull()
      .default("disabled"),
    // Non-empty only for a projection that failed strict validation; such a
    // revision is never selectable.
    validationErrors: jsonb("validation_errors").$type<string[]>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqInstallMethod: unique(
      "evaluation_method_revisions_install_method_uq",
    ).on(t.packageInstallId, t.methodId),
    idxQualified: index("evaluation_method_revisions_qualified_idx").on(
      t.qualifiedId,
    ),
    activationCheck: check(
      "evaluation_method_revisions_activation_check",
      sql`${t.activation} in ('enabled', 'disabled')`,
    ),
  }),
);

// Mutable admin Judge Panel with optimistic revision. Maps logical roles to
// package-qualified platform agents ONLY in M46 (D8); project-linked bindings
// are deferred. Historical executions snapshot the effective panel at start, so
// editing a panel never mutates an in-flight or completed execution.
export const evaluationJudgePanels = pgTable(
  "evaluation_judge_panels",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    // Optimistic-concurrency guard; PATCH/DELETE require If-Match.
    revision: integer("revision").notNull().default(1),
    roleBindings: jsonb("role_bindings")
      .$type<EvaluationPanelRoleBinding[]>()
      .notNull(),
    policy: jsonb("policy").$type<EvaluationPanelPolicy>().notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedByUserId: text("updated_by_user_id").references(() => users.id, {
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
    idxEnabled: index("evaluation_judge_panels_enabled_idx").on(t.enabled),
  }),
);

// Mutable admin Evaluation Profile: one Method revision + one Panel + defaults,
// hard limits, and an explicit allow-list of project/study overrides (D8).
export const evaluationProfiles = pgTable(
  "evaluation_profiles",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    // RESTRICT on both refs — the Profile is usage that guards deletion of a
    // Method revision / Panel; historical executions use snapshots (D8).
    methodRevisionId: text("method_revision_id")
      .notNull()
      .references(() => evaluationMethodRevisions.id, { onDelete: "restrict" }),
    panelId: text("panel_id")
      .notNull()
      .references(() => evaluationJudgePanels.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull().default(1),
    defaults: jsonb("defaults").$type<Record<string, unknown>>(),
    hardLimits: jsonb("hard_limits").$type<Record<string, unknown>>(),
    // Which fields a project/study may override, and the bounds on each.
    allowedOverrides:
      jsonb("allowed_overrides").$type<Record<string, unknown>>(),
    enabled: boolean("enabled").notNull().default(true),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    updatedByUserId: text("updated_by_user_id").references(() => users.id, {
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
    idxMethod: index("evaluation_profiles_method_idx").on(t.methodRevisionId),
    idxPanel: index("evaluation_profiles_panel_idx").on(t.panelId),
  }),
);

// Optional per-project saved override values, constrained to the Profile's
// allowed-override allow-list. SET/CLEAR/re-set symmetry is service-enforced.
export const evaluationProjectProfileOverrides = pgTable(
  "evaluation_project_profile_overrides",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // RESTRICT: an override counts as usage guarding Profile deletion (D8).
    profileId: text("profile_id")
      .notNull()
      .references(() => evaluationProfiles.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull().default(1),
    overrides: jsonb("overrides").$type<Record<string, unknown>>().notNull(),
    updatedByUserId: text("updated_by_user_id").references(() => users.id, {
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
    uniqProjectProfile: unique(
      "evaluation_project_profile_overrides_project_profile_uq",
    ).on(t.projectId, t.profileId),
  }),
);

// --- Evaluation execution + immutable evidence (M46, ADR-144/145; 0109) -----
// The runtime record of an Evaluation Execution over a sealed evidence
// snapshot, its objective checks/metrics, multi-judge attempts, aggregation,
// disagreement reviews, human verdicts, and the replayable Study event log.
// Evidence payloads live on the host content-addressed store (D9); only bounded
// metadata is normalized here. No client-visible column carries a private path,
// session id, adapter env, credential, or evidence/rationale body.

// An immutable evidence snapshot (D5, D9). A `sealed` snapshot may be attached
// to multiple executions when participant-set + evidence-protocol digests
// match; later Run progress never mutates it — a new execution captures later
// state. Deletion is two-stage (pending_delete → deleted) and reference-guarded.
export const evaluationEvidenceSnapshots = pgTable(
  "evaluation_evidence_snapshots",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["preparing", "sealed", "pending_delete", "deleted"],
    })
      .notNull()
      .default("preparing"),
    // The frozen participant id list + each participant's resolved Run/event
    // watermark (branch tip SHA + append-only log offset) at capture time.
    participantWatermarks: jsonb("participant_watermarks")
      .$type<Record<string, unknown>>()
      .notNull(),
    // Digest of the method/profile evidence protocol this snapshot satisfies —
    // an execution may attach only when its protocol digest matches (D5).
    evidenceProtocolDigest: text("evidence_protocol_digest").notNull(),
    // Digest over the sealed manifest (all item rows); the attach/reuse key.
    manifestDigest: text("manifest_digest"),
    coverageSummary: jsonb("coverage_summary").$type<Record<string, unknown>>(),
    warnings: jsonb("warnings").$type<string[]>(),
    // Host content-store generation (root rotation marker) for GC.
    storageGeneration: text("storage_generation"),
    sealedAt: timestamp("sealed_at", { withTimezone: true, mode: "date" }),
    preparedByUserId: text("prepared_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    pendingDeleteAt: timestamp("pending_delete_at", {
      withTimezone: true,
      mode: "date",
    }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    idxStudy: index("evaluation_evidence_snapshots_study_idx").on(t.studyId),
    // Sealed snapshots with the same participant-set + protocol digest are
    // reusable; the digest index backs the attach lookup.
    idxProtocolDigest: index(
      "evaluation_evidence_snapshots_protocol_digest_idx",
    ).on(t.evidenceProtocolDigest),
    statusCheck: check(
      "evaluation_evidence_snapshots_status_check",
      sql`${t.status} in ('preparing', 'sealed', 'pending_delete', 'deleted')`,
    ),
  }),
);

// One bounded evidence item in a snapshot manifest (D9). Public DTOs expose the
// opaque id + logical label only — never `locator` (a logical path) as a real
// filesystem path, and never the payload (which lives on the content store).
export const evaluationEvidenceItems = pgTable(
  "evaluation_evidence_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    snapshotId: text("snapshot_id")
      .notNull()
      .references(() => evaluationEvidenceSnapshots.id, {
        onDelete: "cascade",
      }),
    // Nullable for items shared across participants (e.g. the task/ground-truth).
    participantId: text("participant_id").references(
      () => evaluationParticipants.id,
      { onDelete: "set null" },
    ),
    kind: text("kind").notNull(),
    // Logical locator (opaque label), NOT a host filesystem path.
    locator: text("locator").notNull(),
    digest: text("digest").notNull(),
    bytes: integer("bytes"),
    coverageClass: text("coverage_class").notNull(),
    inclusionReason: text("inclusion_reason"),
    truncation: jsonb("truncation").$type<Record<string, unknown>>(),
    redaction: jsonb("redaction").$type<Record<string, unknown>>(),
    // Content-store key for the immutable payload (server-only; never in a DTO).
    blobKey: text("blob_key"),
    retention: text("retention"),
    capturedAt: timestamp("captured_at", { withTimezone: true, mode: "date" }),
    sourceWatermark: text("source_watermark"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxSnapshot: index("evaluation_evidence_items_snapshot_idx").on(
      t.snapshotId,
    ),
    idxParticipant: index("evaluation_evidence_items_participant_idx").on(
      t.participantId,
    ),
  }),
);

// The append-only identity of one Evaluation Execution (D4, D5). State
// transitions are CAS/version-guarded; retry never re-enters a terminal row
// (a new execution with `retry_of` starts at queued). `evidence_snapshot_id`
// is required before Checking.
export const evaluationExecutions = pgTable(
  "evaluation_executions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    // RESTRICT: method revision usage guard (historical executions snapshot the
    // effective profile, but the revision row itself stays referenceable).
    // Nullable ONLY to represent legacy synthesized executions honestly — the
    // old hardcoded judge had no package method (never fabricate one). The
    // service REQUIRES a method revision for every new (non-legacy) execution.
    methodRevisionId: text("method_revision_id").references(
      () => evaluationMethodRevisions.id,
      { onDelete: "restrict" },
    ),
    // Nullable until sealed; RESTRICT so a sealed snapshot citing this execution
    // cannot be hard-deleted (deletion is reference-guarded, D5).
    evidenceSnapshotId: text("evidence_snapshot_id").references(
      () => evaluationEvidenceSnapshots.id,
      { onDelete: "restrict" },
    ),
    status: text("status", {
      enum: [
        "queued",
        "capturing",
        "checking",
        "judging",
        "aggregating",
        "review_required",
        "cancelling",
        "completed",
        "partial",
        "failed",
        "cancelled",
      ],
    })
      .notNull()
      .default("queued"),
    version: integer("version").notNull().default(1),
    // The complete resolved effective profile snapshotted at start (D8): method
    // hard constraints, profile bounds, panel binding, project/study overrides,
    // resolved agents/runners/models, MCP allow-list, prompt/schema digests.
    effectiveProfileSnapshot: jsonb("effective_profile_snapshot").$type<
      Record<string, unknown>
    >(),
    randomizationSeed: text("randomization_seed"),
    objectivePolicySnapshot: jsonb("objective_policy_snapshot").$type<
      Record<string, unknown>
    >(),
    judgePolicySnapshot: jsonb("judge_policy_snapshot").$type<
      Record<string, unknown>
    >(),
    aggregationPolicySnapshot: jsonb("aggregation_policy_snapshot").$type<
      Record<string, unknown>
    >(),
    idempotencyKey: text("idempotency_key"),
    // Digest of the semantic request (profile + overrides). Same key + same
    // digest replays the original execution; same key + different digest is a
    // CONFLICT — a reused key never silently returns a different request's row.
    requestDigest: text("request_digest"),
    // Terminal/failure reason (typed code), never a private body.
    terminalReason: text("terminal_reason"),
    retryOf: text("retry_of").references(
      (): AnyPgColumn => {
        return evaluationExecutions.id;
      },
      { onDelete: "set null" },
    ),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    cancelledByUserId: text("cancelled_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    requestedAt: timestamp("requested_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    cancelledAt: timestamp("cancelled_at", {
      withTimezone: true,
      mode: "date",
    }),
    terminalAt: timestamp("terminal_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    idxStudyStatus: index("evaluation_executions_study_status_idx").on(
      t.studyId,
      t.status,
    ),
    // Same idempotency key within a Study returns the original execution.
    uniqStudyIdem: uniqueIndex("evaluation_executions_study_idem_uq")
      .on(t.studyId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    statusCheck: check(
      "evaluation_executions_status_check",
      sql`${t.status} in ('queued', 'capturing', 'checking', 'judging', 'aggregating', 'review_required', 'cancelling', 'completed', 'partial', 'failed', 'cancelled')`,
    ),
  }),
);

// One objective check attempt over a participant in an execution (D11). No PASS
// without an executed/recorded fact; nonterminal/absence statuses need a reason.
export const evaluationObjectiveCheckRuns = pgTable(
  "evaluation_objective_check_runs",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    executionId: text("execution_id")
      .notNull()
      .references(() => evaluationExecutions.id, { onDelete: "cascade" }),
    participantId: text("participant_id").references(
      () => evaluationParticipants.id,
      { onDelete: "set null" },
    ),
    checkId: text("check_id").notNull(),
    checkVersion: text("check_version").notNull(),
    attempt: integer("attempt").notNull().default(1),
    status: text("status", {
      enum: [
        "queued",
        "running",
        "passed",
        "failed",
        "error",
        "cancelled",
        "not_run",
        "unavailable",
      ],
    })
      .notNull()
      .default("queued"),
    reason: text("reason"),
    inputDigest: text("input_digest"),
    outputDigest: text("output_digest"),
    // Which trusted host check profile executed this (platform-owned), if any.
    trustedProfileProvenance: jsonb("trusted_profile_provenance").$type<
      Record<string, unknown>
    >(),
    logEvidenceItemId: text("log_evidence_item_id").references(
      () => evaluationEvidenceItems.id,
      { onDelete: "set null" },
    ),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqExecParticipantCheckAttempt: unique(
      "evaluation_objective_check_runs_unique",
    ).on(t.executionId, t.participantId, t.checkId, t.attempt),
    idxExecution: index("evaluation_objective_check_runs_execution_idx").on(
      t.executionId,
    ),
    statusCheck: check(
      "evaluation_objective_check_runs_status_check",
      sql`${t.status} in ('queued', 'running', 'passed', 'failed', 'error', 'cancelled', 'not_run', 'unavailable')`,
    ),
  }),
);

// A normalized objective metric per participant/execution (D11, D18). Missing
// is explicit with a reason; never converted to numeric zero.
export const evaluationMetricResults = pgTable(
  "evaluation_metric_results",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    executionId: text("execution_id")
      .notNull()
      .references(() => evaluationExecutions.id, { onDelete: "cascade" }),
    participantId: text("participant_id").references(
      () => evaluationParticipants.id,
      { onDelete: "set null" },
    ),
    metricId: text("metric_id").notNull(),
    metricVersion: text("metric_version").notNull(),
    status: text("status", {
      enum: ["measured", "unavailable", "not_run"],
    }).notNull(),
    reason: text("reason"),
    value: jsonb("value").$type<Record<string, unknown>>(),
    unit: text("unit"),
    provenance: jsonb("provenance").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxExecution: index("evaluation_metric_results_execution_idx").on(
      t.executionId,
    ),
    statusCheck: check(
      "evaluation_metric_results_status_check",
      sql`${t.status} in ('measured', 'unavailable', 'not_run')`,
    ),
  }),
);

// One independent judge attempt (D12). Each attempt is a separate agent Run
// with a dedicated attempt-bound token; results are sealed from peers until
// quorum/terminal. All attribution is server-derived at launch/seal.
export const evaluationJudgeAttempts = pgTable(
  "evaluation_judge_attempts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    executionId: text("execution_id")
      .notNull()
      .references(() => evaluationExecutions.id, { onDelete: "cascade" }),
    role: text("role").notNull(),
    ordinal: integer("ordinal").notNull(),
    // 0 for a primary attempt; > 0 for a bounded repair child (retry_of set).
    retryOrdinal: integer("retry_ordinal").notNull().default(0),
    // ADR-150 (pairwise): the unordered participant PAIR this attempt judges.
    // NULL for every non-pairwise attempt. Part of the unique key with
    // NULLS NOT DISTINCT so non-pairwise dedup survives the widening.
    matchA: text("match_a"),
    matchB: text("match_b"),
    retryOf: text("retry_of").references(
      (): AnyPgColumn => {
        return evaluationJudgeAttempts.id;
      },
      { onDelete: "set null" },
    ),
    agentId: text("agent_id").references(() => agents.id, {
      onDelete: "set null",
    }),
    agentRevision: text("agent_revision"),
    agentRunId: text("agent_run_id").references(() => runs.id, {
      onDelete: "set null",
    }),
    // Crash-safe launch intent: the pre-generated run id recorded BEFORE the
    // spawn side effect. On recovery, a queued attempt with an intent either
    // adopts the run (if the crashed spawn created it) or re-spawns with the
    // SAME id — never a duplicate Run. No FK: the run may not exist yet.
    intendedRunId: text("intended_run_id"),
    // Ephemeral attempt-bound token id (revoked at terminal); opaque, no FK to
    // keep the token lifecycle independent of this ledger.
    tokenId: text("token_id"),
    runnerSnapshot: jsonb("runner_snapshot").$type<Record<string, unknown>>(),
    modelSnapshot: jsonb("model_snapshot").$type<Record<string, unknown>>(),
    status: text("status", {
      enum: [
        "queued",
        "running",
        "completed",
        "invalid",
        "timed_out",
        "cancelled",
        "error",
      ],
    })
      .notNull()
      .default("queued"),
    reason: text("reason"),
    // The sealed strict result body (member-visible via DTO; never streamed).
    sealedResult: jsonb("sealed_result").$type<Record<string, unknown>>(),
    resultDigest: text("result_digest"),
    promptDigest: text("prompt_digest"),
    schemaDigest: text("schema_digest"),
    evidenceDigest: text("evidence_digest"),
    usage: jsonb("usage").$type<Record<string, unknown>>(),
    cost: jsonb("cost").$type<Record<string, unknown>>(),
    enqueuedAt: timestamp("enqueued_at", { withTimezone: true, mode: "date" }),
    // Timeout clock anchors here (session Running), never at enqueue (D12).
    runningAt: timestamp("running_at", { withTimezone: true, mode: "date" }),
    terminalAt: timestamp("terminal_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqExecRoleOrdinal: unique("evaluation_judge_attempts_unique")
      .on(t.executionId, t.role, t.ordinal, t.retryOrdinal, t.matchA, t.matchB)
      // NULLS NOT DISTINCT: non-pairwise attempts carry NULL match columns;
      // without this Postgres treats each NULL pair as distinct and the widened
      // key would stop deduping them (ADR-150).
      .nullsNotDistinct(),
    idxExecution: index("evaluation_judge_attempts_execution_idx").on(
      t.executionId,
    ),
    statusCheck: check(
      "evaluation_judge_attempts_status_check",
      sql`${t.status} in ('queued', 'running', 'completed', 'invalid', 'timed_out', 'cancelled', 'error')`,
    ),
  }),
);

// One per-criterion result inside a sealed judge attempt (D12). A null score
// pairs with insufficient_evidence | not_applicable — missing never becomes 0.
export const evaluationCriterionResults = pgTable(
  "evaluation_criterion_results",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    attemptId: text("attempt_id")
      .notNull()
      .references(() => evaluationJudgeAttempts.id, { onDelete: "cascade" }),
    participantId: text("participant_id").references(
      () => evaluationParticipants.id,
      { onDelete: "set null" },
    ),
    criterionId: text("criterion_id").notNull(),
    state: text("state", {
      enum: ["scored", "insufficient_evidence", "not_applicable"],
    }).notNull(),
    score: numeric("score"),
    rationale: text("rationale"),
    confidence: numeric("confidence"),
    evidenceRefs: jsonb("evidence_refs").$type<string[]>(),
    objectiveRefs: jsonb("objective_refs").$type<string[]>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // One row per (attempt, criterion, participant). NULLS NOT DISTINCT so the
    // holistic case (participant_id null) is also single-writer — a duplicate
    // seal can never double-write a criterion cell (belt; the seal CAS is the
    // suspenders).
    uniqAttemptCriterionParticipant: unique(
      "evaluation_criterion_results_attempt_criterion_uq",
    )
      .on(t.attemptId, t.criterionId, t.participantId)
      .nullsNotDistinct(),
    idxAttempt: index("evaluation_criterion_results_attempt_idx").on(
      t.attemptId,
    ),
    stateCheck: check(
      "evaluation_criterion_results_state_check",
      sql`${t.state} in ('scored', 'insufficient_evidence', 'not_applicable')`,
    ),
    // scored ⇒ numeric score present; non-scored ⇒ score is null (D12).
    scoreStateCheck: check(
      "evaluation_criterion_results_score_state_check",
      sql`(${t.state} = 'scored' and ${t.score} is not null) or (${t.state} <> 'scored' and ${t.score} is null)`,
    ),
  }),
);

// The single deterministic aggregate for one execution (D13). Persists exact
// included attempt ids, unrounded calculations, display rounding, exclusions,
// caps, quorum, dispersion, and digests; never overwrites raw attempts.
export const evaluationAggregateResults = pgTable(
  "evaluation_aggregate_results",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    executionId: text("execution_id")
      .notNull()
      .references(() => evaluationExecutions.id, { onDelete: "cascade" }),
    algorithmId: text("algorithm_id").notNull(),
    algorithmVersion: text("algorithm_version").notNull(),
    inputs: jsonb("inputs").$type<Record<string, unknown>>().notNull(),
    calculations: jsonb("calculations")
      .$type<Record<string, unknown>>()
      .notNull(),
    displayValues: jsonb("display_values").$type<Record<string, unknown>>(),
    caps: jsonb("caps").$type<Record<string, unknown>>(),
    quorum: jsonb("quorum").$type<Record<string, unknown>>(),
    exclusions: jsonb("exclusions").$type<Record<string, unknown>>(),
    dispersion: jsonb("dispersion").$type<Record<string, unknown>>(),
    warnings: jsonb("warnings").$type<string[]>(),
    digest: text("digest").notNull(),
    // Append-only: a review adjudication writes a new revision, never a rewrite.
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // Append-only revisions are strictly sequential per execution; concurrent
    // persists race on this unique and the loser re-reads + retries (persist.ts).
    uniqExecutionRevision: unique(
      "evaluation_aggregate_results_execution_revision_uq",
    ).on(t.executionId, t.revision),
    idxExecution: index("evaluation_aggregate_results_execution_idx").on(
      t.executionId,
    ),
  }),
);

// Durable disagreement/escalation review ledger (D13).
export const evaluationReviews = pgTable(
  "evaluation_reviews",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    executionId: text("execution_id")
      .notNull()
      .references(() => evaluationExecutions.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["disagreement", "escalation"] }).notNull(),
    status: text("status", { enum: ["required", "resolved"] })
      .notNull()
      .default("required"),
    version: integer("version").notNull().default(1),
    flags: jsonb("flags").$type<Record<string, unknown>>(),
    reviewerUserId: text("reviewer_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    resolution: text("resolution"),
    rationale: text("rationale"),
    adjudicatedResult:
      jsonb("adjudicated_result").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    idxExecution: index("evaluation_reviews_execution_idx").on(t.executionId),
    kindCheck: check(
      "evaluation_reviews_kind_check",
      sql`${t.kind} in ('disagreement', 'escalation')`,
    ),
    statusCheck: check(
      "evaluation_reviews_status_check",
      sql`${t.status} in ('required', 'resolved')`,
    ),
  }),
);

// Append-only, human-auth-only conclusive verdict (D14). A verdict may cite zero
// executions only with an explicit no-evaluation-evidence acknowledgement. A
// correction is a superseding row; judge code can never write one.
export const evaluationHumanVerdicts = pgTable(
  "evaluation_human_verdicts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    supersedesId: text("supersedes_id").references(
      (): AnyPgColumn => {
        return evaluationHumanVerdicts.id;
      },
      { onDelete: "set null" },
    ),
    outcome: text("outcome", {
      enum: ["winner", "tie", "inconclusive"],
    }).notNull(),
    participantIds: jsonb("participant_ids").$type<string[]>().notNull(),
    executionIds: jsonb("execution_ids").$type<string[]>().notNull(),
    noEvaluationEvidenceAck: boolean("no_evaluation_evidence_ack")
      .notNull()
      .default(false),
    rationale: text("rationale"),
    acknowledgedWarnings: jsonb("acknowledged_warnings").$type<string[]>(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxStudy: index("evaluation_human_verdicts_study_idx").on(t.studyId),
    outcomeCheck: check(
      "evaluation_human_verdicts_outcome_check",
      sql`${t.outcome} in ('winner', 'tie', 'inconclusive')`,
    ),
    // Zero-citation verdict requires the explicit acknowledgement (D14).
    zeroCitationAckCheck: check(
      "evaluation_human_verdicts_zero_citation_check",
      sql`jsonb_array_length(${t.executionIds}) > 0 or ${t.noEvaluationEvidenceAck} = true`,
    ),
  }),
);

// The replayable per-Study event log backing Study SSE (D17). Payloads carry
// bounded ids/status/counts only — never evidence or rationale bodies.
export const evaluationEvents = pgTable(
  "evaluation_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    executionId: text("execution_id").references(
      () => evaluationExecutions.id,
      { onDelete: "set null" },
    ),
    sequence: integer("sequence").notNull(),
    eventType: text("event_type").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqStudySequence: unique("evaluation_events_study_sequence_uq").on(
      t.studyId,
      t.sequence,
    ),
    idxStudy: index("evaluation_events_study_idx").on(t.studyId),
  }),
);

// M47 (ADR-143 D17): a durable controlled-launch batch intent. Persisted BEFORE
// any run-launch side effect so a crash mid-fan-out leaves a recoverable intent,
// never a silent partial batch. An immediate in-process kick drives it; the
// scheduler is the durable backstop (same handler). Idempotency-keyed so a
// duplicate submit (double click) returns the original batch, never a second.
export const evaluationLaunchBatches = pgTable(
  "evaluation_launch_batches",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    status: text("status", {
      enum: ["queued", "launching", "completed", "partial", "failed"],
    })
      .notNull()
      .default("queued"),
    idempotencyKey: text("idempotency_key"),
    // Digest of the semantic request (items). Same key + same digest replays
    // the original batch; same key + different digest is a CONFLICT.
    requestDigest: text("request_digest"),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // CAS guard for batch-level status transitions.
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    idxStudy: index("evaluation_launch_batches_study_idx").on(t.studyId),
    // Same idempotency key within a Study returns the original batch (scoped
    // like evaluation_executions — a key reused in another Study is unrelated).
    uniqStudyIdem: uniqueIndex("evaluation_launch_batches_study_idem_uq")
      .on(t.studyId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} is not null`),
    statusCheck: check(
      "evaluation_launch_batches_status_check",
      sql`${t.status} in ('queued', 'launching', 'completed', 'partial', 'failed')`,
    ),
  }),
);

// M47 (ADR-143 D17): one durable item per (recipe × replicate) in a batch. Its
// per-item status FSM (queued → launching → launched | failed) with a CAS
// `version` is the crash-recovery unit: a launched item records its owning
// run + launched participant; a failed item records the reason and a bounded
// attempt count for retry/adopt.
export const evaluationLaunchBatchItems = pgTable(
  "evaluation_launch_batch_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    batchId: text("batch_id")
      .notNull()
      .references(() => evaluationLaunchBatches.id, { onDelete: "cascade" }),
    recipeId: text("recipe_id")
      .notNull()
      .references(() => evaluationRecipes.id, { onDelete: "restrict" }),
    replicateOrdinal: integer("replicate_ordinal").notNull(),
    status: text("status", {
      enum: ["queued", "launching", "launched", "failed"],
    })
      .notNull()
      .default("queued"),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    participantId: text("participant_id").references(
      () => evaluationParticipants.id,
      { onDelete: "set null" },
    ),
    attempt: integer("attempt").notNull().default(0),
    errorReason: text("error_reason"),
    // CAS guard: queued → launching is the claim; launching → launched|failed is
    // the terminal write. A stale version loses the race (idempotent no-op).
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxBatch: index("evaluation_launch_batch_items_batch_idx").on(t.batchId),
    idxStatus: index("evaluation_launch_batch_items_status_idx").on(t.status),
    // One item per (batch, recipe, replicate) — the durable dedup unit.
    uniqItem: unique("evaluation_launch_batch_items_item_uq").on(
      t.batchId,
      t.recipeId,
      t.replicateOrdinal,
    ),
    statusCheck: check(
      "evaluation_launch_batch_items_status_check",
      sql`${t.status} in ('queued', 'launching', 'launched', 'failed')`,
    ),
    replicatePositiveCheck: check(
      "evaluation_launch_batch_items_replicate_positive_check",
      sql`${t.replicateOrdinal} >= 1`,
    ),
  }),
);

// M48 (ADR-147 T7.2): a versioned Evaluation Suite — the benchmark/regression
// PARENT that sits OUTSIDE the one-task Study boundary. It names a task set +
// profile; each scheduled scan generates ONE one-task Study per task (every
// generated Study stays one project/task, D2). A `regression` suite is triggered
// by a package-revision change; a `scheduled` suite by its cadence. The M24
// scheduler drives it — no second clock.
export const evaluationSuites = pgTable(
  "evaluation_suites",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    kind: text("kind", { enum: ["scheduled", "regression"] })
      .notNull()
      .default("scheduled"),
    // Immutable-per-version definition: { taskIds, profileId, trigger? }. Bumped
    // (version+1) on any edit so longitudinal metrics can attribute drift to a
    // definition revision (calibration/drift versioning).
    definition: jsonb("definition").$type<Record<string, unknown>>().notNull(),
    definitionDigest: text("definition_digest").notNull(),
    version: integer("version").notNull().default(1),
    enabled: boolean("enabled").notNull().default(true),
    // For a `regression` suite: the package revision last scanned, so a scan only
    // fires when the revision actually changed (package-revision-change trigger).
    lastTriggerRevision: text("last_trigger_revision"),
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
    idxProject: index("evaluation_suites_project_idx").on(t.projectId),
    kindCheck: check(
      "evaluation_suites_kind_check",
      sql`${t.kind} in ('scheduled', 'regression')`,
    ),
  }),
);

// M48 (ADR-144 T7.2): the immutable link from a suite scan round to the one-task
// Study it generated. The (suite, task, scan_key) UNIQUE is the capped-scan dedup
// unit — a re-scan of the same round never generates a duplicate Study (poison-
// suite / at-least-once safe).
export const evaluationSuiteStudies = pgTable(
  "evaluation_suite_studies",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    suiteId: text("suite_id")
      .notNull()
      .references(() => evaluationSuites.id, { onDelete: "cascade" }),
    studyId: text("study_id")
      .notNull()
      .references(() => evaluationStudies.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "restrict" }),
    // The suite definition version this Study was generated under (drift attrib).
    suiteVersion: integer("suite_version").notNull(),
    // Deterministic scan-round key (e.g. `${suiteVersion}:${triggerRevision}`) —
    // the idempotency unit for a capped scan.
    scanKey: text("scan_key").notNull(),
    generatedAt: timestamp("generated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxSuite: index("evaluation_suite_studies_suite_idx").on(t.suiteId),
    uniqScan: unique("evaluation_suite_studies_scan_uq").on(
      t.suiteId,
      t.taskId,
      t.scanKey,
    ),
  }),
);

// M48 (ADR-144 T7.3): the append-only audit ledger of human-approved recipe
// standardizations. NOT automatic Run promotion — a project admin copies a
// winning immutable recipe into a project-default slot ONLY after a conclusive
// human verdict + a fresh compatibility/trust preflight. Each row is a revision
// (standardize or rollback); the CURRENT project default is the highest revision
// for a slot. Rollback appends a revision restoring a prior definition — the two-
// phase/supersede/rollback contract, fully audited (source study/recipe/verdict).
export const evaluationStandardizedRecipes = pgTable(
  "evaluation_standardized_recipes",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    // The project-default slot this revision targets (default `default`).
    slot: text("slot").notNull().default("default"),
    revision: integer("revision").notNull(),
    action: text("action", { enum: ["standardize", "rollback"] }).notNull(),
    // Provenance of the standardized recipe (nullable so history survives source
    // deletion; the copied definition below is self-contained).
    sourceStudyId: text("source_study_id").references(
      () => evaluationStudies.id,
      { onDelete: "set null" },
    ),
    sourceRecipeId: text("source_recipe_id").references(
      () => evaluationRecipes.id,
      { onDelete: "set null" },
    ),
    sourceVerdictId: text("source_verdict_id").references(
      () => evaluationHumanVerdicts.id,
      { onDelete: "set null" },
    ),
    // The copied immutable recipe definition + digest (self-contained snapshot).
    definition: jsonb("definition").$type<Record<string, unknown>>().notNull(),
    definitionDigest: text("definition_digest").notNull(),
    // For a `rollback` action: the revision whose definition was restored.
    rolledBackToRevision: integer("rolled_back_to_revision"),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxProjectSlot: index(
      "evaluation_standardized_recipes_project_slot_idx",
    ).on(t.projectId, t.slot),
    uniqRevision: unique("evaluation_standardized_recipes_revision_uq").on(
      t.projectId,
      t.slot,
      t.revision,
    ),
    actionCheck: check(
      "evaluation_standardized_recipes_action_check",
      sql`${t.action} in ('standardize', 'rollback')`,
    ),
  }),
);
