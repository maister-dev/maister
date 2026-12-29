import type { RecoveryClaim } from "../../../../runtime/workspace-recovery";
import type { LaneClass } from "@/lib/auto-promotion/config";
import type { WorkspaceBranchDeliveryRecord } from "@/lib/workbench-git/branch-continuation";
import type {
  WaitJson,
  WaitConditionSnapshot,
  WaitResult,
  WaitSignal,
} from "@/lib/waits/contracts";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  jsonb,
  bigint,
  integer,
  timestamp,
  boolean,
  check,
  index,
  unique,
  uniqueIndex,
  foreignKey,
  uuid,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { companies, executionHosts } from "./execution-hosts";
import { projects } from "./projects";
import { runs, executionAssignments } from "./runs-core";
import { nodeAttempts } from "./run-attempts-outcomes";
import { executionCommands } from "./execution-data-plane";

export type WorkspaceLifecycleOperationName =
  | "archive"
  | "drop"
  | "discard"
  | "retention_gc"
  | "reconciliation"
  | "exportBranch"
  | "snapshotCommit"
  | "handoffBranch"
  | "sync"
  // ADR-181: the run git panel's own operations (publish reuses `exportBranch`,
  // update reuses `sync`; a PR finalize takes the promotion claim). `discardChanges`
  // resets a tree; `discard` removes a workspace — two different questions.
  | "discardChanges"
  | "reattach"
  | "prOpen";

export type WorkspacePreservationOutcome =
  | "not_needed"
  | "ref_created"
  | "snapshot_created"
  | "diagnostic_archived"
  | "legacy_unknown";

export type WorkspaceRemovalKind =
  "archive" | "drop" | "discard" | "retention_gc" | "reconciliation" | "legacy";

export type WorkspaceReconciliationFindingState =
  "observed" | "held" | "retry_waiting" | "failed" | "quarantined" | "resolved";

export type WorkspaceReconciliationCandidateKind =
  "row_missing_path" | "row_removed_path" | "rowless_managed" | "untrusted";

export const workspaces = pgTable(
  "workspaces",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    branch: text("branch"),
    worktreePath: text("worktree_path").unique(),
    parentRepoPath: text("parent_repo_path"),
    ownershipKind: text("ownership_kind", {
      enum: ["legacy_path", "host_owned"],
    })
      .notNull()
      .default("legacy_path"),
    executionHostId: text("execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    executionWorkspaceId: text("execution_workspace_id"),
    preparationAssignmentId: text("preparation_assignment_id"),
    gitRecoveryClaim: jsonb("git_recovery_claim").$type<{
      commandId: string;
      turnId?: string;
      reverted?: boolean;
      attemptId: string;
      recovery: RecoveryClaim;
    }>(),
    retainedFence: bigint("retained_fence", { mode: "number" })
      .notNull()
      .default(0),
    workspaceGeneration: integer("workspace_generation"),
    workspaceMaterializationGeneration: integer(
      "workspace_materialization_generation",
    ),
    workspaceInputDigest: text("workspace_input_digest"),
    preparationSource:
      jsonb("preparation_source").$type<Record<string, unknown>>(),
    rootWorkspaceId: text("root_workspace_id"),
    legacyHostAdoptionIssue: text("legacy_host_adoption_issue", {
      enum: ["owner_unverified"],
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    removedAt: timestamp("removed_at", { withTimezone: true, mode: "date" }),
    scheduledRemovalAt: timestamp("scheduled_removal_at", {
      withTimezone: true,
      mode: "date",
    }),
    archivedBranch: text("archived_branch"),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    archivedCommit: text("archived_commit"),
    preservationOutcome: text(
      "preservation_outcome",
    ).$type<WorkspacePreservationOutcome | null>(),
    removalKind: text("removal_kind").$type<WorkspaceRemovalKind | null>(),
    baseBranch: text("base_branch"),
    baseCommit: text("base_commit"),
    targetBranch: text("target_branch"),
    promotionMode: text("promotion_mode"),
    prUrl: text("pr_url"),
    prNumber: integer("pr_number"),
    promotedAt: timestamp("promoted_at", { withTimezone: true, mode: "date" }),
    promotionState: text("promotion_state").notNull().default("none"),
    // ADR-126: lane class written by promoteRun finalize when the input carries
    // auto-promotion attribution — the queryable "auto" glyph datum. NULL ⇒ the
    // run was promoted manually (or not yet promoted).
    promotionLane: text("promotion_lane").$type<LaneClass | null>(),
    promotionClaimedAt: timestamp("promotion_claimed_at", {
      withTimezone: true,
      mode: "date",
    }),
    promotionOwnerUserId: text("promotion_owner_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    promotionAttemptId: text("promotion_attempt_id"),
    lifecycleOperationState: text("lifecycle_operation_state")
      .notNull()
      .default("none"),
    lifecycleOperationClaimedAt: timestamp("lifecycle_operation_claimed_at", {
      withTimezone: true,
      mode: "date",
    }),
    lifecycleOperationLeaseExpiresAt: timestamp(
      "lifecycle_operation_lease_expires_at",
      { withTimezone: true, mode: "date" },
    ),
    lifecycleOperationAttemptId: text("lifecycle_operation_attempt_id"),
    lifecycleOperationName: text(
      "lifecycle_operation_name",
    ).$type<WorkspaceLifecycleOperationName | null>(),
    lifecycleOperationExpectedRunStatus: text(
      "lifecycle_operation_expected_run_status",
    ),
    // ADR-140 (migration 0105): PR lifecycle tracking. `pr_state` NULL = never
    // scanned, and is written ONLY from a SUCCESSFUL provider read — a failed
    // read leaves it untouched, because no writer here could ever undo a wrong
    // `closed` (the scan's candidate query selects NULL/'open' only).
    // `pr_merge_commit_sha` is the PROVIDER merge commit (provenance only) —
    // distinct from `runs.merge_commit_sha`, which stays owned by the
    // repo_delivery_scan (ADR-134).
    prState: text("pr_state", { enum: ["open", "merged", "closed"] }),
    prHasConflicts: boolean("pr_has_conflicts"),
    prMergedAt: timestamp("pr_merged_at", { withTimezone: true, mode: "date" }),
    prMergeCommitSha: text("pr_merge_commit_sha"),
    // ADR-181 (migration 0179): the name the internal branch carries on the
    // remote. Written ONLY after a successful push, by one writer
    // (`recordPublished`); the three are all set or all null (CHECK below).
    publishedBranch: text("published_branch"),
    publishedRemote: text("published_remote"),
    publishedAt: timestamp("published_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-228 (migration 0419): operator handoff branch recorded after push
    // succeeds; all three are set or all null (CHECK below).
    handoffBranch: text("handoff_branch"),
    handoffRemote: text("handoff_remote"),
    handoffAt: timestamp("handoff_at", {
      withTimezone: true,
      mode: "date",
    }),
    // Pin the destination before pushing so a reclaimed attempt can find it
    // even when the remote update landed without a local upstream.
    // ADR-257 (P9): also holds optional versioned cross-run continuation witness
    // and promotion continuation receipt without adding new DB columns.
    branchDelivery: jsonb("branch_delivery").$type<WorkspaceBranchDeliveryRecord>(),
  },
  (t) => ({
    retainedFenceRange: check(
      "workspaces_retained_fence_range",
      sql`${t.retainedFence} BETWEEN 0 AND 9007199254740991`,
    ),
    scopeOwnerCheck: check(
      "workspaces_scope_owner_check",
      sql`(
        (${t.ownershipKind} = 'legacy_path' AND ${t.projectId} IS NOT NULL AND ${t.companyId} IS NULL AND ${t.branch} IS NOT NULL)
        OR (${t.ownershipKind} = 'host_owned' AND ${t.projectId} IS NOT NULL AND ${t.companyId} IS NULL AND ${t.branch} IS NOT NULL)
        OR (${t.ownershipKind} = 'host_owned' AND ${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.branch} IS NULL AND ${t.baseCommit} IS NULL)
      )`,
    ),
    companyIdx: index("workspaces_company_id_idx")
      .on(t.companyId)
      .where(sql`${t.companyId} IS NOT NULL`),
    gitRecoveryClaimExclusive: check(
      "workspaces_git_recovery_claim_exclusive",
      sql`${t.gitRecoveryClaim} IS NULL OR (${t.promotionState} <> 'claiming' AND ${t.lifecycleOperationState} <> 'claiming')`,
    ),
    hostScopedIdentity: unique("workspaces_host_scoped_identity_uq").on(
      t.id,
      t.executionHostId,
    ),
    activeHostHandle: uniqueIndex("workspaces_active_host_handle_uq")
      .on(t.executionHostId, t.executionWorkspaceId)
      .where(
        sql`${t.removedAt} IS NULL AND ${t.executionWorkspaceId} IS NOT NULL`,
      ),
    activeHostRun: uniqueIndex("workspaces_active_host_run_uq")
      .on(t.runId)
      .where(sql`${t.removedAt} IS NULL AND ${t.ownershipKind} = 'host_owned'`),
    preparationAssignment: foreignKey({
      name: "workspaces_preparation_assignment_fk",
      columns: [t.preparationAssignmentId, t.runId, t.executionHostId],
      foreignColumns: [
        executionAssignments.id,
        executionAssignments.runId,
        executionAssignments.executionHostId,
      ],
    }),
    rootWorkspace: foreignKey({
      name: "workspaces_root_host_fk",
      columns: [t.rootWorkspaceId, t.executionHostId],
      foreignColumns: [t.id, t.executionHostId],
    }),
    hostOwnershipShape: check(
      "workspaces_host_ownership_shape_check",
      sql`(
        (${t.ownershipKind} = 'legacy_path'
          AND ${t.worktreePath} IS NOT NULL AND ${t.parentRepoPath} IS NOT NULL
          AND ${t.executionHostId} IS NULL AND ${t.executionWorkspaceId} IS NULL
          AND ${t.preparationAssignmentId} IS NULL AND ${t.workspaceGeneration} IS NULL
          AND ${t.workspaceInputDigest} IS NULL AND ${t.rootWorkspaceId} IS NULL
          AND (${t.legacyHostAdoptionIssue} IS NULL OR ${t.legacyHostAdoptionIssue} = 'owner_unverified'))
        OR
        (${t.ownershipKind} = 'host_owned'
          AND ${t.worktreePath} IS NULL AND ${t.parentRepoPath} IS NULL
          AND ${t.executionHostId} IS NOT NULL AND ${t.preparationAssignmentId} IS NOT NULL
          AND ${t.legacyHostAdoptionIssue} IS NULL
          AND ${t.workspaceGeneration} > 0 AND ${t.workspaceInputDigest} ~ '^[0-9a-f]{64}$'
          AND (${t.executionWorkspaceId} IS NULL OR ${t.executionWorkspaceId} ~ '^ws_[0-9a-f]{32}$')
          AND (${t.rootWorkspaceId} IS NULL
            OR (${t.rootWorkspaceId} <> ${t.id} AND ${t.executionWorkspaceId} IS NULL)))
      ) IS TRUE`,
    ),
    hostMaterializationShape: check(
      "workspaces_host_materialization_shape_check",
      sql`${t.workspaceMaterializationGeneration} IS NULL OR (
        ${t.ownershipKind} = 'host_owned' AND ${t.workspaceMaterializationGeneration} > 0
        AND (${t.executionWorkspaceId} IS NOT NULL OR ${t.rootWorkspaceId} IS NOT NULL)
      )`,
    ),
    publicationOwner: unique("workspaces_publication_owner_uq").on(
      t.projectId,
      t.runId,
      t.id,
    ),
    lifecycleClaimIndex: index("workspaces_lifecycle_claim_idx").on(
      t.lifecycleOperationState,
      t.lifecycleOperationLeaseExpiresAt,
    ),
    lifecycleClaimShapeCheck: check(
      "workspaces_lifecycle_claim_shape_check",
      sql`(
        (${t.lifecycleOperationState} = 'none'
          AND ${t.lifecycleOperationAttemptId} IS NULL
          AND ${t.lifecycleOperationName} IS NULL
          AND ${t.lifecycleOperationExpectedRunStatus} IS NULL
          AND ${t.lifecycleOperationLeaseExpiresAt} IS NULL)
        OR
        (${t.lifecycleOperationState} = 'claiming'
          AND ${t.lifecycleOperationAttemptId} IS NOT NULL
          AND ${t.lifecycleOperationName} IS NOT NULL
          AND ${t.lifecycleOperationExpectedRunStatus} IS NOT NULL
          AND ${t.lifecycleOperationLeaseExpiresAt} IS NOT NULL)
        OR
        (${t.lifecycleOperationState} = 'failed'
          AND ${t.lifecycleOperationAttemptId} IS NOT NULL
          AND ${t.lifecycleOperationName} IS NOT NULL
          AND ${t.lifecycleOperationExpectedRunStatus} IS NOT NULL
          AND ${t.lifecycleOperationLeaseExpiresAt} IS NULL)
      )`,
    ),
    preservationOutcomeCheck: check(
      "workspaces_preservation_outcome_check",
      sql`${t.preservationOutcome} IS NULL OR ${t.preservationOutcome} IN ('not_needed', 'ref_created', 'snapshot_created', 'diagnostic_archived', 'legacy_unknown')`,
    ),
    removalKindCheck: check(
      "workspaces_removal_kind_check",
      sql`${t.removalKind} IS NULL OR ${t.removalKind} IN ('archive', 'drop', 'discard', 'retention_gc', 'reconciliation', 'legacy')`,
    ),
    removedWorkspaceResultCheck: check(
      "workspaces_removed_result_check",
      sql`${t.removedAt} IS NULL OR ${t.removalKind} IS NOT NULL`,
    ),
    prStateCheck: check(
      "workspaces_pr_state_check",
      sql`${t.prState} in ('open', 'merged', 'closed')`,
    ),
    publishedShapeCheck: check(
      "workspaces_published_shape_check",
      sql`(${t.publishedBranch} IS NULL) = (${t.publishedRemote} IS NULL) AND (${t.publishedBranch} IS NULL) = (${t.publishedAt} IS NULL)`,
    ),
    handoffShapeCheck: check(
      "workspaces_handoff_shape_check",
      sql`((${t.handoffBranch} IS NULL AND ${t.handoffRemote} IS NULL AND ${t.handoffAt} IS NULL) OR (${t.handoffBranch} IS NOT NULL AND ${t.handoffRemote} IS NOT NULL AND ${t.handoffAt} IS NOT NULL))`,
    ),
    // Partial index backing the pr_state_scan candidate query (decision 2).
    prStateScanIdx: index("workspaces_pr_state_scan_idx")
      .on(t.projectId)
      .where(
        sql`${t.prUrl} is not null and (${t.prState} is null or ${t.prState} = 'open')`,
      ),
    // IDX-01 (migration 0410): latest-workspace lateral, getRunDetail join, and
    // runs ON DELETE CASCADE.
    runCreatedIdx: index("workspaces_run_created_idx").on(
      t.runId,
      t.createdAt.desc().nullsFirst(),
      t.id,
    ),
  }),
);

export const workspaceInputCaptures = pgTable(
  "workspace_input_captures",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    originUserId: text("origin_user_id"),
    files: jsonb("files")
      .$type<readonly { path: string; base64: string; executable?: true }[]>()
      .notNull(),
    contentDigest: text("content_digest").notNull(),
    requirementProbeCount: integer("requirement_probe_count")
      .default(0)
      .notNull(),
    flowSetupRevisionId: text("flow_setup_revision_id"),
    dependencySetupKeys: text("dependency_setup_keys")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
  },
  (t) => ({
    boundedFiles: check(
      "workspace_input_captures_files_check",
      sql`
      CASE WHEN jsonb_typeof(${t.files}) = 'array'
        THEN jsonb_array_length(${t.files}) <= 255 AND octet_length(${t.files}::text) <= 90 * 1024 * 1024
        ELSE false
      END`,
    ),
    digestShape: check(
      "workspace_input_captures_digest_check",
      sql`${t.contentDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    boundedProbes: check(
      "workspace_input_captures_probe_count_check",
      sql`${t.requirementProbeCount} BETWEEN 0 AND 128`,
    ),
    setupRevisionShape: check(
      "workspace_input_captures_setup_revision_check",
      sql`${t.flowSetupRevisionId} ~ '^[A-Za-z0-9_-]{1,128}$'`,
    ),
  }),
);

export const workspaceInputPublicationLeases = pgTable(
  "workspace_input_publication_leases",
  {
    workspaceId: text("workspace_id")
      .primaryKey()
      .references(() => workspaceInputCaptures.workspaceId, {
        onDelete: "cascade",
      }),
    token: uuid("token").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
);

// ADR-141 (migration 0106): append-only branch-sync attempt ledger, one row per
// sync/resolver attempt on a run. Shaped like node_attempts — `phase` is the
// single plain-text lifecycle column (TS-only enum, NO DB CHECK), written BEFORE
// each side effect.
export const RUN_SYNC_PHASES = [
  "starting",
  "rebasing",
  "agent_running",
  "verifying",
  "pushing",
  "already_in_target",
  "succeeded",
  "failed",
  "aborted",
] as const;

export type RunSyncPhase = (typeof RUN_SYNC_PHASES)[number];

// The terminal subset. `satisfies` ties it to the phase enum above, so a rename
// there fails HERE rather than silently leaving a filter matching nothing. This
// exact array was re-listed in five modules (sync-target, sync-recovery,
// sync-panel-data, reconcile, keepalive-sweeper) with no shared definition.
export const RUN_SYNC_TERMINAL_PHASES = [
  "already_in_target",
  "succeeded",
  "failed",
  "aborted",
] as const satisfies readonly RunSyncPhase[];

export const runSyncAttempts = pgTable(
  "run_sync_attempts",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "cascade" }),
    attempt: integer("attempt").notNull(),
    strategy: text("strategy", { enum: ["rebase", "merge"] }).notNull(),
    mode: text("mode", { enum: ["mechanical", "agent"] }).notNull(),
    phase: text("phase", { enum: RUN_SYNC_PHASES })
      .notNull()
      .default("starting"),
    targetRef: text("target_ref"),
    targetSha: text("target_sha"),
    headShaBefore: text("head_sha_before"),
    headShaAfter: text("head_sha_after"),
    // captured via `git ls-remote` BEFORE the fetch, for the explicit-SHA
    // force-with-lease (decision 11). The fetch is `git fetch origin` with NO
    // refspec, so it DOES refresh `origin/<branch>` — which is exactly why this
    // is captured first and why the lease names a SHA instead of relying on the
    // tracking ref.
    remoteShaBefore: text("remote_sha_before"),
    conflictedFiles: jsonb("conflicted_files").$type<string[]>(),
    // resolved runner SNAPSHOT (plain text, no FK — the terminal path reads this,
    // never re-resolves; runner deletion must not mutate a historical attempt).
    runnerId: text("runner_id"),
    sessionName: text("session_name"),
    // active-time duration cap: stamped at Review->Running launch, re-stamped on
    // every NeedsInput->Running HITL resume (decision 16).
    agentRunningSince: timestamp("agent_running_since", {
      withTimezone: true,
      mode: "date",
    }),
    // the ai_rebase_merge autoFinalize toggle (decision 19), default OFF.
    autoFinalize: boolean("auto_finalize").notNull().default(false),
    pushed: boolean("pushed").notNull().default(false),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    actorType: text("actor_type", { enum: ["user", "agent", "system"] }),
    actorId: text("actor_id"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRunAttempt: unique("run_sync_attempts_run_attempt_uq").on(
      t.runId,
      t.attempt,
    ),
    idxRun: index("run_sync_attempts_run_idx").on(t.runId),
  }),
);

export type RunSyncAttemptRow = typeof runSyncAttempts.$inferSelect;

export type RunSyncAttemptInsert = typeof runSyncAttempts.$inferInsert;

// ADR-148: bounded operational state for filesystem/DB convergence. This is
// deliberately not run history and stores a root-relative path only.
export const workspaceReconciliationFindings = pgTable(
  "workspace_reconciliation_findings",
  {
    id: text("id").primaryKey(),
    identityFingerprint: text("identity_fingerprint").notNull().unique(),
    candidateKind: text("candidate_kind")
      .$type<WorkspaceReconciliationCandidateKind>()
      .notNull(),
    relativePath: text("relative_path").notNull(),
    provenanceVersion: integer("provenance_version"),
    provenanceFingerprint: text("provenance_fingerprint"),
    provenanceRunId: text("provenance_run_id"),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    workspaceId: text("workspace_id").references(() => workspaces.id, {
      onDelete: "set null",
    }),
    state: text("state").$type<WorkspaceReconciliationFindingState>().notNull(),
    firstSeenAt: timestamp("first_seen_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    armedAt: timestamp("armed_at", { withTimezone: true, mode: "date" }),
    nextRetryAt: timestamp("next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    attemptCount: integer("attempt_count").notNull().default(0),
    retryGeneration: integer("retry_generation").notNull().default(0),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    attemptId: text("attempt_id"),
    lastErrorCode: text("last_error_code"),
    lastErrorMessage: text("last_error_message"),
    resultCode: text("result_code"),
    rescueRef: text("rescue_ref"),
    rescueCommit: text("rescue_commit"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true, mode: "date" }),
  },
  (table) => ({
    dueStateIndex: index("workspace_reconciliation_findings_due_idx").on(
      table.state,
      table.nextRetryAt,
      table.firstSeenAt,
    ),
    provenanceRunIndex: index(
      "workspace_reconciliation_findings_provenance_run_idx",
    ).on(table.provenanceRunId),
    correlationIndex: index(
      "workspace_reconciliation_findings_correlation_idx",
    ).on(table.projectId, table.runId, table.workspaceId),
    candidateKindCheck: check(
      "workspace_reconciliation_findings_candidate_kind_check",
      sql`${table.candidateKind} IN ('row_missing_path', 'row_removed_path', 'rowless_managed', 'untrusted')`,
    ),
    stateCheck: check(
      "workspace_reconciliation_findings_state_check",
      sql`${table.state} IN ('observed', 'held', 'retry_waiting', 'failed', 'quarantined', 'resolved')`,
    ),
    rescueEvidenceCheck: check(
      "workspace_reconciliation_findings_rescue_evidence_check",
      sql`(${table.rescueRef} IS NULL) = (${table.rescueCommit} IS NULL)`,
    ),
    claimShapeCheck: check(
      "workspace_reconciliation_findings_claim_shape_check",
      sql`(${table.attemptId} IS NULL) = (${table.leaseExpiresAt} IS NULL)`,
    ),
    attemptCountCheck: check(
      "workspace_reconciliation_findings_attempt_count_check",
      sql`${table.attemptCount} >= 0`,
    ),
    resolvedShapeCheck: check(
      "workspace_reconciliation_findings_resolved_shape_check",
      sql`(${table.state} = 'resolved') = (${table.resolvedAt} IS NOT NULL)`,
    ),
  }),
);

export const runPublications = pgTable(
  "run_publications",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    nodeAttemptId: text("node_attempt_id").notNull(),
    workspaceId: text("workspace_id").notNull(),
    operationKey: text("operation_key").notNull(),
    generation: integer("generation").notNull().default(1),
    flowRevision: text("flow_revision").notNull(),
    assignmentId: text("assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "restrict" },
    ),
    remoteName: text("remote_name").notNull(),
    repoIdentity: text("repo_identity").notNull(),
    headRef: text("head_ref").notNull(),
    baseRef: text("base_ref").notNull(),
    sourceHead: text("source_head").notNull(),
    expectedRemoteHead: text("expected_remote_head"),
    observedHead: text("observed_head"),
    prMode: text("pr_mode", { enum: ["none", "draft", "ready"] }).notNull(),
    prNumber: integer("pr_number"),
    prUrl: text("pr_url"),
    phase: text("phase", {
      enum: ["claimed", "observed", "refused", "uncertain"],
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .defaultNow()
      .notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }),
  },
  (t) => ({
    runOwner: foreignKey({
      name: "run_publications_run_owner_fk",
      columns: [t.projectId, t.runId],
      foreignColumns: [runs.projectId, runs.id],
    }).onDelete("cascade"),
    nodeOwner: foreignKey({
      name: "run_publications_node_owner_fk",
      columns: [t.runId, t.nodeAttemptId],
      foreignColumns: [nodeAttempts.runId, nodeAttempts.id],
    }).onDelete("cascade"),
    workspaceOwner: foreignKey({
      name: "run_publications_workspace_owner_fk",
      columns: [t.projectId, t.runId, t.workspaceId],
      foreignColumns: [workspaces.projectId, workspaces.runId, workspaces.id],
    }).onDelete("cascade"),
    observationOwner: unique("run_publications_observation_owner_uq").on(
      t.projectId,
      t.runId,
      t.id,
    ),
    operation: unique("run_publications_operation_uq").on(
      t.runId,
      t.nodeAttemptId,
      t.operationKey,
    ),
    generation: unique("run_publications_generation_uq").on(
      t.runId,
      t.generation,
    ),
    state: check(
      "run_publications_shape_check",
      sql`(
      ${t.generation} >= 1 AND length(${t.operationKey}) BETWEEN 1 AND 256 AND
      ${t.sourceHead} ~ '^([a-f0-9]{40}|[a-f0-9]{64})$' AND
      (${t.expectedRemoteHead} IS NULL OR ${t.expectedRemoteHead} ~ '^([a-f0-9]{40}|[a-f0-9]{64})$') AND
      ${t.prMode} IN ('none','draft','ready') AND ${t.phase} IN ('claimed','observed','refused','uncertain') AND
      ${t.headRef} LIKE 'refs/heads/%' AND ${t.baseRef} LIKE 'refs/heads/%' AND
      (${t.prNumber} IS NULL) = (${t.prUrl} IS NULL) AND
      (${t.prNumber} IS NULL OR ${t.prNumber} > 0 AND ${t.prMode} <> 'none') AND
      ((${t.phase} = 'observed' AND ${t.observedAt} IS NOT NULL AND ${t.observedHead} = ${t.sourceHead} AND (${t.prMode} = 'none' OR ${t.prNumber} IS NOT NULL))
        OR (${t.phase} <> 'observed' AND ${t.observedAt} IS NULL AND ${t.observedHead} IS NULL))
    ) IS TRUE`,
    ),
  }),
);

export const runPublicationObservations = pgTable(
  "run_publication_observations",
  {
    id: text("id").primaryKey(),
    publicationId: text("publication_id").notNull(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    kind: text("kind", { enum: ["ci", "pr", "ref"] }).notNull(),
    sourceRevision: text("source_revision").notNull(),
    headSha: text("head_sha").notNull(),
    fact: jsonb("fact").$type<WaitJson>().notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    owner: foreignKey({
      name: "run_publication_observations_owner_fk",
      columns: [t.projectId, t.runId, t.publicationId],
      foreignColumns: [
        runPublications.projectId,
        runPublications.runId,
        runPublications.id,
      ],
    }).onDelete("cascade"),
    receipt: unique("run_publication_observations_receipt_uq").on(
      t.publicationId,
      t.kind,
      t.sourceRevision,
    ),
    latest: index("run_publication_observations_latest_idx").on(
      t.publicationId,
      t.kind,
      t.observedAt.desc(),
      t.id.desc(),
    ),
    shape: check(
      "run_publication_observations_shape_check",
      sql`(
      ${t.kind} IN ('ci','pr','ref') AND ${t.headSha} ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'
      AND length(${t.sourceRevision}) BETWEEN 1 AND 256 AND jsonb_typeof(${t.fact}) = 'object'
      AND ${t.fact}->'schemaVersion' = '1'::jsonb AND octet_length(${t.fact}::text) <= 32768
    ) IS TRUE`,
    ),
  }),
);

export const runWaits = pgTable(
  "run_waits",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull(),
    runId: text("run_id").notNull(),
    ownerKind: text("owner_kind", { enum: ["flow"] }).notNull(),
    occurrenceKey: text("occurrence_key").notNull(),
    nodeAttemptId: text("node_attempt_id"),
    flowRevision: text("flow_revision").notNull(),
    conditionKind: text("condition_kind", {
      enum: ["timer", "comment", "run", "signal", "ci", "pr"],
    }).notNull(),
    condition: jsonb("condition").$type<WaitConditionSnapshot>().notNull(),
    sourceTargetId: text("source_target_id"),
    publicationId: text("publication_id"),
    providerScannedAt: timestamp("provider_scanned_at", { withTimezone: true }),
    providerVerifiedAt: timestamp("provider_verified_at", {
      withTimezone: true,
    }),
    reservedUntil: timestamp("reserved_until", { withTimezone: true }),
    bindingHeadSha: text("binding_head_sha"),
    registrationSnapshot: text("registration_snapshot"),
    state: text("state", {
      enum: ["reserved", "parking", "open", "resolved", "closed"],
    }).notNull(),
    version: integer("version").notNull().default(0),
    openedAt: timestamp("opened_at", { withTimezone: true }),
    timerAt: timestamp("timer_at", { withTimezone: true }),
    nextDueAt: timestamp("next_due_at", { withTimezone: true }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true }),
    absoluteCapAt: timestamp("absolute_cap_at", { withTimezone: true }),
    deadlineRetryAt: timestamp("deadline_retry_at", { withTimezone: true }),
    result: jsonb("result").$type<WaitResult>(),
    resultDigest: text("result_digest"),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    closedAt: timestamp("closed_at", { withTimezone: true }),
    queuedAt: timestamp("queued_at", { withTimezone: true }),
    resumeState: text("resume_state", {
      enum: ["queued", "admitted", "applied", "invalidated"],
    }),
    resumeAssignmentId: text("resume_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "restrict" },
    ),
  },
  (t) => ({
    runOwner: foreignKey({
      name: "run_waits_owner_run_fk",
      columns: [t.projectId, t.runId],
      foreignColumns: [runs.projectId, runs.id],
    }).onDelete("cascade"),
    publicationOwner: foreignKey({
      name: "run_waits_publication_owner_fk",
      columns: [t.projectId, t.runId, t.publicationId],
      foreignColumns: [
        runPublications.projectId,
        runPublications.runId,
        runPublications.id,
      ],
    }).onDelete("cascade"),
    attemptOwner: foreignKey({
      name: "run_waits_owner_attempt_fk",
      columns: [t.runId, t.nodeAttemptId],
      foreignColumns: [nodeAttempts.runId, nodeAttempts.id],
    }).onDelete("cascade"),
    attemptUnique: unique("run_waits_attempt_unique").on(t.nodeAttemptId),
    occurrenceUnique: unique("run_waits_occurrence_unique").on(
      t.runId,
      t.ownerKind,
      t.occurrenceKey,
    ),
    due: index("run_waits_due_idx")
      .on(sql`greatest(${t.nextDueAt}, ${t.deadlineRetryAt})`, t.id)
      .where(sql`state = 'open'`),
    reservedDue: index("run_waits_reserved_due_idx")
      .on(t.reservedUntil, t.id)
      .where(sql`state = 'reserved'`),
    source: index("run_waits_open_source_idx")
      .on(t.projectId, t.conditionKind, t.sourceTargetId)
      .where(sql`state = 'open'`),
    queued: uniqueIndex("run_waits_resume_in_progress_uq")
      .on(t.runId)
      .where(sql`resume_state IN ('queued', 'admitted')`),
    stateCheck: check(
      "run_waits_state_check",
      sql`
      ${t.ownerKind} = 'flow' AND ${t.state} IN ('reserved','parking','open','resolved','closed')
      AND ${t.version} >= 0
      AND (${t.state} = 'closed') = (${t.closedAt} IS NOT NULL)
      AND (${t.nodeAttemptId} IS NOT NULL OR (${t.state} IN ('reserved','closed') AND ${t.publicationId} IS NOT NULL AND ${t.reservedUntil} IS NOT NULL))
      AND (${t.state} <> 'reserved' OR (${t.nodeAttemptId} IS NULL AND ${t.reservedUntil} IS NOT NULL))
    `,
    ),
    conditionCheck: check(
      "run_waits_condition_check",
      sql`
      (${t.conditionKind} IN ('timer','comment','run','signal','ci','pr')
      AND (${t.conditionKind} IN ('ci','pr')) = (${t.publicationId} IS NOT NULL)
      AND jsonb_typeof(${t.condition}) = 'object'
      AND ${t.condition}->'schemaVersion' = '1'::jsonb
      AND ${t.condition}->>'kind' = ${t.conditionKind}
      AND pg_column_size(${t.condition}) <= 32768
      AND (${t.bindingHeadSha} IS NULL OR ${t.bindingHeadSha} ~ '^([0-9a-f]{40}|[0-9a-f]{64})$')) IS TRUE
    `,
    ),
    deadlineCheck: check(
      "run_waits_deadline_check",
      sql`
      ((${t.state} IN ('reserved','parking','closed') AND ${t.openedAt} IS NULL AND
        ${t.nextDueAt} IS NULL AND ${t.deadlineAt} IS NULL AND ${t.absoluteCapAt} IS NULL) OR
       (${t.openedAt} IS NOT NULL AND ${t.nextDueAt} IS NOT NULL
        AND ${t.openedAt} <= ${t.deadlineAt} AND ${t.deadlineAt} <= ${t.absoluteCapAt}
        AND (${t.conditionKind} = 'timer') = (${t.timerAt} IS NOT NULL)
        AND ${t.nextDueAt} = least(${t.timerAt}, ${t.deadlineAt}))) IS TRUE
    `,
    ),
    resultCheck: check(
      "run_waits_result_check",
      sql`
      ((${t.state} = 'resolved' AND
          ${t.resolvedAt} IS NOT NULL AND ${t.resolvedAt} >= ${t.openedAt} AND
          jsonb_typeof(${t.result}) = 'object' AND ${t.result}->'schemaVersion' = '1'::jsonb AND
          jsonb_typeof(${t.result}->'outcome') = 'string' AND
          ${t.result}->>'source' IN ('timer','comment','run','signal','operator','head','provider') AND
          jsonb_typeof(${t.result}->'sourceId') = 'string' AND
          pg_column_size(${t.result}) <= 65536 AND
          ${t.resultDigest} ~ '^[0-9a-f]{64}$' AND ${t.queuedAt} IS NOT NULL AND
          ${t.resumeState} IN ('queued','admitted','applied','invalidated') AND
          (${t.resumeState} NOT IN ('admitted','applied') OR ${t.resumeAssignmentId} IS NOT NULL))
        OR (${t.state} <> 'resolved' AND ${t.resolvedAt} IS NULL AND
          ${t.result} IS NULL AND ${t.resultDigest} IS NULL AND ${t.queuedAt} IS NULL AND
          ${t.resumeState} IS NULL AND ${t.resumeAssignmentId} IS NULL)) IS TRUE
    `,
    ),
  }),
);

export const runWaitDeliveries = pgTable(
  "run_wait_deliveries",
  {
    id: text("id").primaryKey(),
    waitId: text("wait_id")
      .notNull()
      .references(() => runWaits.id, { onDelete: "cascade" }),
    sourceKind: text("source_kind", {
      enum: ["project_token", "operator"],
    }).notNull(),
    sourceId: text("source_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payloadDigest: text("payload_digest").notNull(),
    body: jsonb("body").$type<WaitSignal>().notNull(),
    disposition: text("disposition", {
      enum: ["accepted", "stale", "rejected"],
    }).notNull(),
    reason: text("reason"),
    receivedAt: timestamp("received_at", { withTimezone: true }).notNull(),
    application: text("application", {
      enum: ["pending", "applied", "not_applied"],
    }).notNull(),
  },
  (t) => ({
    receiptUnique: unique("run_wait_deliveries_receipt_uq").on(
      t.waitId,
      t.sourceKind,
      t.sourceId,
      t.idempotencyKey,
    ),
    backlog: index("run_wait_deliveries_pending_idx")
      .on(t.waitId, t.receivedAt, t.id)
      .where(sql`application = 'pending'`),
    shape: check(
      "run_wait_deliveries_shape_check",
      sql`
      ${t.sourceKind} IN ('project_token','operator') AND
      length(${t.idempotencyKey}) BETWEEN 1 AND 128 AND ${t.payloadDigest} ~ '^[0-9a-f]{64}$' AND
      pg_column_size(${t.body}) <= 65536 AND
      ((${t.disposition} = 'accepted' AND ${t.reason} IS NULL AND ${t.application} IN ('pending','applied','not_applied'))
       OR (${t.disposition} IN ('stale','rejected') AND ${t.reason} IS NOT NULL AND ${t.application} = 'not_applied'))
    `,
    ),
  }),
);

export const runWaitActions = pgTable(
  "run_wait_actions",
  {
    id: text("id").primaryKey(),
    waitId: text("wait_id")
      .notNull()
      .references(() => runWaits.id, { onDelete: "cascade" }),
    userId: text("user_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    payloadDigest: text("payload_digest").notNull(),
    action: text("action", {
      enum: ["deliver_signal", "resolve_now", "extend", "cancel"],
    }).notNull(),
    reason: text("reason").notNull(),
    expectedVersion: integer("expected_version").notNull(),
    resultingVersion: integer("resulting_version").notNull(),
    response: jsonb("response").$type<WaitJson>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    actionUnique: unique("run_wait_actions_intent_uq").on(
      t.waitId,
      t.userId,
      t.idempotencyKey,
    ),
    shape: check(
      "run_wait_actions_shape_check",
      sql`
      ${t.action} IN ('deliver_signal','resolve_now','extend','cancel') AND
      length(${t.idempotencyKey}) BETWEEN 1 AND 128 AND
      length(${t.reason}) BETWEEN 1 AND 1024 AND ${t.payloadDigest} ~ '^[0-9a-f]{64}$' AND
      ${t.expectedVersion} >= 0 AND ${t.resultingVersion} >= ${t.expectedVersion}
    `,
    ),
  }),
);

export type Workspace = typeof workspaces.$inferSelect;

// ADR-251 / Bundle OA (0541): Canonical resource registry for host-owned operational
// workspaces (primary + ordered context mounts) and append-only integrity observations.
export const operationalWorkspaceResources = pgTable(
  "operational_workspace_resources",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    ownerKind: text("owner_kind").notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    role: text("role").notNull(),
    ordinal: integer("ordinal").notNull(),
    workspaceId: text("workspace_id")
      .notNull()
      .references(() => workspaces.id, { onDelete: "restrict" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id").notNull(),
    executionWorkspaceId: text("execution_workspace_id"),
    workspaceGeneration: integer("workspace_generation").notNull(),
    resourceKind: text("resource_kind").notNull(),
    contextProjectId: text("context_project_id").references(() => projects.id, {
      onDelete: "restrict",
    }),
    contextSlug: text("context_slug"),
    ownedBranchRef: text("owned_branch_ref"),
    pinnedCommit: text("pinned_commit"),
    contextVectorDigest: text("context_vector_digest"),
    removedAt: timestamp("removed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRunRoleOrdinal: uniqueIndex(
      "operational_workspace_resources_run_role_ordinal_uq",
    ).on(t.runId, t.role, t.ordinal),
    idxWorkspaceRole: index(
      "operational_workspace_resources_workspace_role_idx",
    ).on(t.workspaceId, t.role),
    idxHost: index("operational_workspace_resources_host_idx").on(
      t.executionHostId,
    ),
    ownerCheck: check(
      "operational_workspace_resources_owner_check",
      sql`((${t.ownerKind} = 'project' AND ${t.projectId} IS NOT NULL AND ${t.companyId} IS NULL) OR (${t.ownerKind} = 'company' AND ${t.companyId} IS NOT NULL AND ${t.projectId} IS NULL)) IS TRUE`,
    ),
    roleCheck: check(
      "operational_workspace_resources_role_check",
      sql`((${t.role} = 'primary' AND ${t.ordinal} = 0 AND ${t.contextProjectId} IS NULL AND ${t.contextSlug} IS NULL) OR (${t.role} = 'context' AND ${t.ordinal} >= 0 AND ${t.contextProjectId} IS NOT NULL AND length(${t.contextSlug}) BETWEEN 1 AND 128)) IS TRUE`,
    ),
    shapeCheck: check(
      "operational_workspace_resources_shape_check",
      sql`(length(${t.hostStoreId}) BETWEEN 1 AND 128 AND (${t.executionWorkspaceId} IS NULL OR ${t.executionWorkspaceId} ~ '^ws_[0-9a-f]{32}$') AND ${t.workspaceGeneration} >= 1 AND ${t.resourceKind} IN ('worktree', 'ephemeral_checkout', 'plain_directory') AND (${t.ownedBranchRef} IS NULL OR ${t.ownedBranchRef} ~ '^refs/heads/maister-op/[A-Za-z0-9._-]{1,128}$') AND (${t.pinnedCommit} IS NULL OR ${t.pinnedCommit} ~ '^([0-9a-f]{40}|[0-9a-f]{64})$') AND (${t.contextVectorDigest} IS NULL OR ${t.contextVectorDigest} ~ '^[0-9a-f]{64}$')) IS TRUE`,
    ),
  }),
);

export type OperationalWorkspaceResource =
  typeof operationalWorkspaceResources.$inferSelect;

export type NewOperationalWorkspaceResource =
  typeof operationalWorkspaceResources.$inferInsert;

export const operationalIntegrityObservations = pgTable(
  "operational_integrity_observations",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "restrict" }),
    resourceId: text("resource_id")
      .notNull()
      .references(() => operationalWorkspaceResources.id, {
        onDelete: "restrict",
      }),
    commandId: text("command_id")
      .notNull()
      .references(() => executionCommands.id, { onDelete: "restrict" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id").notNull(),
    bootId: text("boot_id").notNull(),
    assignmentId: text("assignment_id")
      .notNull()
      .references(() => executionAssignments.id, { onDelete: "restrict" }),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    retainedClaimId: text("retained_claim_id"),
    stage: text("stage").notNull(),
    verifyPhase: text("verify_phase"),
    attempt: integer("attempt").notNull(),
    priorGeneration: integer("prior_generation"),
    generation: integer("generation").notNull(),
    baselineDigest: text("baseline_digest").notNull(),
    materializationDigest: text("materialization_digest"),
    contextVectorDigest: text("context_vector_digest"),
    limitsSnapshot: jsonb("limits_snapshot")
      .$type<Record<string, unknown>>()
      .notNull(),
    limitsDigest: text("limits_digest").notNull(),
    verdict: text("verdict").notNull(),
    reasonCodes: text("reason_codes")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    integrityLimit: jsonb("integrity_limit").$type<Record<
      string,
      unknown
    > | null>(),
    counters: jsonb("counters").$type<Record<string, unknown>>().notNull(),
    receiptDigest: text("receipt_digest").notNull(),
    outboxSequence: bigint("outbox_sequence", { mode: "bigint" }).notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    uniqCommand: uniqueIndex(
      "operational_integrity_observations_command_uq",
    ).on(t.commandId),
    uniqResourceStageAttempt: unique(
      "operational_integrity_observations_resource_stage_attempt_uq",
    )
      .on(t.resourceId, t.stage, t.verifyPhase, t.attempt)
      .nullsNotDistinct(),
    uniqCleanGen: uniqueIndex("operational_integrity_observations_clean_gen_uq")
      .on(t.resourceId, t.generation)
      .where(
        sql`${t.stage} IN ('capture', 'advance') AND ${t.verdict} = 'clean'`,
      ),
    idxRunObserved: index(
      "operational_integrity_observations_run_observed_idx",
    ).on(t.runId, t.observedAt),
    idxHost: index("operational_integrity_observations_host_idx").on(
      t.executionHostId,
    ),
    idxAssignment: index(
      "operational_integrity_observations_assignment_idx",
    ).on(t.assignmentId),
    shapeCheck: check(
      "operational_integrity_observations_shape_check",
      sql`(length(${t.hostStoreId}) BETWEEN 1 AND 128 AND length(${t.bootId}) BETWEEN 1 AND 128 AND ${t.assignmentEpoch} >= 1 AND (${t.retainedClaimId} IS NULL OR length(${t.retainedClaimId}) BETWEEN 1 AND 128) AND ${t.stage} IN ('capture', 'advance', 'verify') AND ((${t.stage} = 'verify' AND ${t.verifyPhase} IN ('pre_create', 'pre_prompt', 'post_checkpoint', 'pre_resume', 'terminal', 'cleanup')) OR (${t.stage} <> 'verify' AND ${t.verifyPhase} IS NULL)) AND ${t.attempt} >= 1 AND ((${t.stage} = 'capture' AND ${t.priorGeneration} IS NULL AND ${t.generation} = 0) OR (${t.stage} = 'advance' AND ${t.priorGeneration} IS NOT NULL AND ${t.priorGeneration} >= 0 AND ((${t.verdict} = 'clean' AND ${t.generation} = ${t.priorGeneration} + 1) OR (${t.verdict} IN ('changed', 'indeterminate') AND ${t.generation} = ${t.priorGeneration}))) OR (${t.stage} = 'verify' AND ${t.priorGeneration} IS NULL AND ${t.generation} >= 0)) AND ${t.baselineDigest} ~ '^[0-9a-f]{64}$' AND (${t.materializationDigest} IS NULL OR ${t.materializationDigest} ~ '^[0-9a-f]{64}$') AND (${t.contextVectorDigest} IS NULL OR ${t.contextVectorDigest} ~ '^[0-9a-f]{64}$') AND jsonb_typeof(${t.limitsSnapshot}) = 'object' AND ${t.limitsDigest} ~ '^[0-9a-f]{64}$' AND ${t.verdict} IN ('clean', 'changed', 'indeterminate') AND (${t.integrityLimit} IS NULL OR jsonb_typeof(${t.integrityLimit}) = 'object') AND jsonb_typeof(${t.counters}) = 'object' AND ${t.receiptDigest} ~ '^[0-9a-f]{64}$' AND ${t.outboxSequence} >= 0) IS TRUE`,
    ),
  }),
);

export type OperationalIntegrityObservation =
  typeof operationalIntegrityObservations.$inferSelect;

export type NewOperationalIntegrityObservation =
  typeof operationalIntegrityObservations.$inferInsert;
