import { TASK_LAUNCH_HOST_READINESS_DETAILS } from "../../../runtime/execution-host-project-binding";
import type { RecoveryClaim } from "../../../runtime/workspace-recovery";
import type { ExecutionHostDescriptor } from "../../../runtime/execution-host-descriptor";
import type { ExecutionHostHello } from "../../../runtime/execution-host-hello";
import type { ExecutionHostRelayOperation } from "../../../runtime/execution-host-control";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { OidcSyncedClaimsSummary } from "@/lib/auth/types";
import type {
  SpaceProposalPayload,
  SpaceProposalDiff,
  SpaceProposalConfirmReceipt,
} from "@/lib/spaces/proposal-contract";
import type { ProjectAgentProfileSnapshot } from "@/lib/agents/project-instance-profile";
import type {
  SpaceQuestion,
  SpaceQuestionAnswer,
} from "@/lib/spaces/structured-ask-contract";
import type { FlowPublicationGrant } from "@/lib/workbench-git/flow-publication-grant";
import type { ImageRevisionAnchor } from "@/lib/media-review/image-anchor";
import type {
  CompletionGitAnchor,
  CompletionGrant,
  CompletionSettings,
} from "@/lib/auto-promotion/completion-policy";
import type {
  WaitConditionSnapshot,
  WaitJson,
  WaitResult,
  WaitSignal,
} from "@/lib/waits/contracts";
import type {
  AgentMemoryAuthor,
  AgentMemoryHashFormat,
  AgentMemoryProposedChange,
  AgentMemoryRestriction,
  AgentMemoryTreeDescriptor,
} from "@/lib/agent-memory-vault/types";
import type { DirectHostConversion } from "../../../runtime/execution-host-conversion";
import type { StandInspectionAppointment } from "@/lib/stand-operations/scheduled-inspection-types";
import type {
  AssignmentWorkDefinition,
  AssignmentWorkBounds,
  AssignmentWorkWitness,
  SpecialistWorkDecisionState,
} from "@/lib/specialist-assignments/work-types";
import type { ProjectSourceHandoff } from "@/lib/specialist-assignments/project-source-types";
import type { CoordinatorChildLaunchContext } from "@/lib/orchestrator/child-launch-context";
import type { AssignmentResultWitness } from "@/lib/specialist-assignments/delivery-types";
import type { AssignmentContextSnapshot } from "@/lib/specialist-assignments/context-types";
import type { CompanyRunCancellationIntent } from "@/lib/runs/cancellation-types";
import type { CompanyExecutionSnapshot } from "@/lib/agents/company-execution-types";
import type { CompanyFlowBindingSnapshot } from "@/lib/agents/company-flow-binding-types";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";
import type { AgentSpecialist } from "@/lib/agents/specialist";
import type {
  CompanySpecialistBindingSnapshot,
  CompanyBindingAuthoritySnapshot,
} from "@/lib/agents/company-binding-types";
import type {
  AssignmentOrigin,
  AssignmentDestination,
  AssignmentObjectiveInput,
  AssignmentStandingSnapshot,
  AssignmentAuthoritySnapshot,
  SpecialistRunRole,
} from "@/lib/specialist-assignments/types";
import type { KnowledgeAttribution } from "@/lib/brain/record-types";
import type {
  CompanyGrantWitness,
  KnowledgeAccessCapture,
  KnowledgeAccessRestriction,
  NativeKnowledgeActor,
} from "@/lib/company/types";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { OperationalFailureDiagnostic } from "@/lib/agents/operational-diagnostics";
import type {
  TaskLaunchBasis,
  TaskLaunchInputSnapshot,
  TaskLaunchSettingsSnapshot,
  TaskLaunchCancellationReceipt,
  TaskLaunchPreparationIdentity,
  TaskLaunchPreparationPhase,
  TaskLaunchDispatchReceipt,
} from "@/lib/tasks/launch-types";
import type {
  TaskQualificationMode,
  TaskQualificationValue,
  TaskQualificationRouting,
  TaskExecutionChildProof,
  TaskAdmissionSnapshot,
  TaskQualificationLaunchSnapshot,
} from "@/lib/tasks/qualification-types";
import type {
  ConfigPersistSnapshot,
  ConfigPushSnapshot,
  ManagedConfigSnapshot,
  ManagedPushSnapshot,
} from "@/lib/project-config-persistence/types";
import type { GatePermissionResume } from "@/lib/flows/graph/gate-permission-resume";
import type {
  DeliveryPolicy,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";
import type {
  ContextMountSnapshot,
  ContextRepoDecl,
} from "@/lib/context-mounts/types";
import type {
  DelegationBounds,
  ResultProfileMap,
  RunResultArtifactRef,
  RunResultContract,
  RunResultInvalidReason,
  RunResultProducerKind,
  RunResultValidity,
} from "@/lib/run-results/types";
import type { BudgetState, ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskQueueSettings } from "@/lib/tasks/queue-settings";
import type { StandTargetReceipt } from "@/lib/stand-operations/operation-types";
import type {
  AutoPromotionConfig,
  LaneClass,
} from "@/lib/auto-promotion/config";
import type { PromotionHold } from "@/lib/auto-promotion/types";
import type { RunnerResolutionWarning } from "@/lib/acp-runners/resolve";
import type { ScheduledLaunchRequest } from "@/lib/scheduled-launches/types";
import type {
  EvaluationMethodCompat,
  EvaluationPanelPolicy,
  EvaluationPanelRoleBinding,
  EvaluationRecipeDefinition,
  EvaluationRunIdentitySnapshot,
} from "@/lib/evaluations/types";
import type { PromptOwnerReference } from "@/lib/execution-host/prompt-owner-contract";
import type { CommandApplicationError } from "@/lib/execution-host/types";
import type { CommandReceipt } from "@/lib/execution-host/contracts";
import type { SessionCreateIntent } from "@/lib/execution-host/create-intent";
import type { FlowActionCompletion } from "@/lib/flows/graph/action-completion";
import type { FlowFinishContinuation } from "@/lib/flows/graph/finish-continuation";
import type { FlowActionResume } from "@/lib/flows/graph/action-resume";
import type {
  NodeAttemptOutputRepair,
  NodeAttemptOutputRepairSnapshot,
} from "@/lib/flows/graph/output-repair";
import type { LibrarianSubject } from "@/lib/librarian/types";
import type {
  AgentTriggerAttemptOutcome,
  AgentTriggerBindingSnapshot,
} from "@/lib/agents/trigger-attempt-types";
import type {
  AgentKind,
  OperationalCompletion,
  AgentTaskQualification,
} from "@/lib/agents/kind";
import type {
  OperationalRunIntegrityBaseline,
  OperationalTerminal,
  OperationalCleanup,
  OperationalAttentionReason,
} from "@/lib/run-results/operational-types";
import type {
  AgentActivitySnapshot,
  AgentActivityTimestampProvenance,
  AgentIncidentScopeKind,
  AgentIncidentChannel,
} from "@/lib/agents/activity-types";
import type {
  AgentRetryRecipe,
  AgentRetryAllocation,
} from "@/lib/agents/retry-types";
import type { JsonValue } from "@/lib/hitl-response-contract";
import type { ProjectSourceReview } from "@/lib/agents/project-source-review-types";
import type {
  StandComponentConfig,
  StandTargetConnection,
} from "@/lib/stand-operations/target-types";
import type { HumanAnswerAttribution } from "@/lib/hitl-response-contract";

import type { IsolationPolicyRestriction } from "../../../runtime/isolation-access-policy";
import type {
  StoredIsolationCapture,
  StoredIsolationDecision,
  StoredIsolationIntent,
} from "./isolation-storage-types";

import { sql } from "drizzle-orm";
import {
  bigint,
  boolean,
  type AnyPgColumn,
  check,
  customType,
  date,
  foreignKey,
  index,
  integer,
  jsonb,
  numeric,
  pgTable,
  primaryKey,
  real,
  smallint,
  text,
  timestamp,
  unique,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";

import {
  dependencyAttemptStatuses,
  dependencyKinds,
  dependencyStages,
  type ProjectDependencyPin,
  type DependencyCheckpoint,
} from "@/lib/project-dependencies/types";
import {
  companyAgentSnapshotShape,
  companyFlowSnapshotShape,
} from "@/lib/agents/company-agent-scope-schema";
import { agentRetryRecipeScopeShape } from "@/lib/agents/retry-scope-schema";
import {
  scratchTranscriptAssistantPredicate,
  scratchTranscriptClearPredicate,
} from "@/lib/db/scratch-transcript-predicates";
import type {
  AgentEventMatch,
  AgentEventMatchFilters,
} from "@/lib/agents/event-match";
import { triggerBindingScopeShape } from "@/lib/agents/trigger-scope-schema";
import { projectSourceReviewShape } from "@/lib/agents/project-source-review-schema";
import { projectSourceHandoffShape } from "@/lib/specialist-assignments/project-source-handoff-schema";
import { scheduledRequestShape } from "@/lib/agents/scheduled-request-schema";
import { TASK_LAUNCH_STATES } from "@/lib/tasks/launch-types";
import {
  specialistActorShape,
  specialistInputPlanesShape,
} from "@/lib/specialist-assignments/schema";
import { SPECIALIST_ASSIGNMENT_STATUSES } from "@/lib/specialist-assignments/types";
import {
  CONFIG_PERSIST_STATES,
  CONFIG_PUSH_STATES,
} from "@/lib/project-config-persistence/types";
import { ADAPTER_IDS, type AdapterId } from "@/lib/acp-runners/adapter-support";
import { DOMAIN_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import { ADDITIONAL_CREATE_OWNER_SHAPES } from "@/lib/execution-host/create-owner-contract";
import {
  COMPANY_ACTIONS,
  type CompanyAction,
  type ConfirmationClass,
} from "@/lib/company/types";
import {
  STAND_ACTIONS,
  STAND_PERMIT_PURPOSES,
  STAND_DISPOSITIONS,
  STAND_EFFECT_STATES,
  STAND_VERIFICATION_STATES,
} from "@/lib/stand-operations/operation-types";
import { PROMPT_OWNER_SHAPES } from "@/lib/execution-host/prompt-owner-contract";
import {
  SPACE_DISCUSSION_CHANGE_KINDS,
  SPACE_DISCUSSION_EVENT_TYPES,
  SPACE_DISCUSSION_MESSAGE_ROLES,
  SPACE_DISCUSSION_SCOPE_KINDS,
  SPACE_DISCUSSION_SOURCE_KINDS,
  SPACE_DISCUSSION_STATUSES,
  SPACE_DISCUSSION_TARGET_SCOPE_KINDS,
  SPACE_DISCUSSION_TURN_STATUSES,
  SPACE_IDEMPOTENCY_SCOPES,
  SPACE_PROJECT_STATUSES,
  SPACE_REFERENCE_KINDS,
  SPACE_ROLES,
  SPACE_STATUSES,
  type SpaceDiscussionVisibilityRef,
} from "@/lib/spaces/types";
import {
  ASSIGNMENT_STATES,
  COMMAND_KINDS,
  COMMAND_STATES,
  COMMAND_APPLICATION_STATES,
  COMMAND_TRANSPORT_STATES,
  EXECUTION_HOST_KINDS,
  EXECUTION_HOST_READINESS,
  OPEN_COMMAND_STATES,
  PLACEMENT_REASONS,
  PROMPT_SETTLEMENT_FEEDS,
  HOST_SPAN_VERDICTS,
  RUNTIME_OBJECT_KINDS,
  RUNTIME_OBJECT_RETENTION_CLASSES,
  type RuntimeObjectRetentionHold,
  RUNTIME_OBJECT_STATES,
  TERMINAL_COMMAND_STATES,
} from "@/lib/execution-host/types";

export const users = pgTable(
  "users",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name"),
    email: text("email").notNull().unique(),
    emailVerified: timestamp("email_verified", {
      withTimezone: true,
      mode: "date",
    }),
    image: text("image"),
    passwordHash: text("password_hash"),
    role: text("role", { enum: ["admin", "member", "viewer"] })
      .notNull()
      .default("member"),
    workspaceMode: text("workspace_mode", { enum: ["engineering", "product"] })
      .notNull()
      .default("engineering"),
    accountStatus: text("account_status", {
      enum: ["pending", "active", "disabled"],
    })
      .notNull()
      .default("pending"),
    accountStatusUpdatedAt: timestamp("account_status_updated_at", {
      withTimezone: true,
      mode: "date",
    }),
    accountStatusUpdatedBy: text("account_status_updated_by"),
    mustChangePassword: boolean("must_change_password")
      .notNull()
      .default(false),
    accountSecurityRevision: bigint("account_security_revision", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
    lastLoginAt: timestamp("last_login_at", {
      withTimezone: true,
      mode: "date",
    }),
    roleManagedByProvider: text("role_managed_by_provider"),
    lastAuthProvider: text("last_auth_provider"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    createdBy: text("created_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" }),
    updatedBy: text("updated_by"),
  },
  (t) => ({
    idxAccountStatus: index("users_account_status_idx").on(t.accountStatus),
    accountSecurityRevisionCheck: check("users_account_security_revision_ck", sql`${t.accountSecurityRevision} > 0`),
    workspaceModeCheck: check(
      "users_workspace_mode_check",
      sql`${t.workspaceMode} IN ('engineering', 'product')`,
    ),
  }),
);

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

export const companies = pgTable(
  "companies",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    installationSingleton: boolean("installation_singleton")
      .notNull()
      .default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    defaultExecutionHostId: text("default_execution_host_id").references(
      (): AnyPgColumn => executionHosts.id,
      { onDelete: "set null" },
    ),
    executionHostPreferenceRevision: integer(
      "execution_host_preference_revision",
    )
      .notNull()
      .default(1),
    executionHostAutoPlacement: boolean("execution_host_auto_placement")
      .notNull()
      .default(false),
  },
  (t) => ({
    singleton: unique("companies_installation_singleton_unique").on(
      t.installationSingleton,
    ),
    singletonCheck: check(
      "companies_singleton_check",
      sql`${t.installationSingleton} = true`,
    ),
    executionHostPreferenceRevisionCheck: check(
      "companies_execution_host_preference_revision_check",
      sql`${t.executionHostPreferenceRevision} >= 1`,
    ),
    executionHostAutoPlacementCheck: check(
      "companies_execution_host_auto_placement_check",
      sql`NOT ${t.executionHostAutoPlacement} OR ${t.defaultExecutionHostId} IS NULL`,
    ),
  }),
);

export const companyGrants = pgTable(
  "company_grants",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "restrict" }),
    principalType: text("principal_type", {
      enum: ["user", "agent", "system"],
    }).notNull(),
    principalId: text("principal_id").notNull(),
    action: text("action", { enum: COMPANY_ACTIONS })
      .$type<CompanyAction>()
      .notNull(),
    revision: integer("revision").notNull().default(1),
    confirmationClasses: jsonb("confirmation_classes")
      .$type<ConfirmationClass[]>()
      .notNull()
      .default([]),
    createdBy: text("created_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    creationKey: text("creation_key"),
    creationDigest: text("creation_digest"),
    revocationKey: text("revocation_key"),
    revocationDigest: text("revocation_digest"),
    revokedBy: text("revoked_by").references(() => users.id, {
      onDelete: "restrict",
    }),
    revocationReason: text("revocation_reason"),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => ({
    livePrincipalAction: uniqueIndex(
      "company_grants_live_principal_action_unique",
    )
      .on(t.companyId, t.principalType, t.principalId, t.action)
      .where(sql`${t.revokedAt} IS NULL`),
    creationRequestAction: uniqueIndex(
      "company_grants_creation_request_action_unique",
    )
      .on(t.companyId, t.createdBy, t.creationKey, t.action)
      .where(sql`${t.creationKey} IS NOT NULL`),
    creationReceiptCheck: check(
      "company_grants_creation_receipt_check",
      sql`((${t.creationKey} IS NULL AND ${t.creationDigest} IS NULL) OR (length(${t.creationKey}) BETWEEN 8 AND 128 AND ${t.creationDigest} ~ '^[a-f0-9]{64}$')) IS TRUE`,
    ),
    revocationReceiptCheck: check(
      "company_grants_revocation_receipt_check",
      sql`(((${t.revocationKey} IS NULL AND ${t.revocationDigest} IS NULL AND ${t.revokedBy} IS NULL AND ${t.revocationReason} IS NULL) OR (${t.revokedAt} IS NOT NULL AND ${t.revokedBy} IS NOT NULL AND length(${t.revocationKey}) BETWEEN 8 AND 128 AND ${t.revocationDigest} ~ '^[a-f0-9]{64}$' AND length(${t.revocationReason}) BETWEEN 1 AND 2000 AND ${t.revision}>1)) AND (${t.creationKey} IS NULL OR ${t.revokedAt} IS NULL OR ${t.revocationKey} IS NOT NULL)) IS TRUE`,
    ),
    principalCheck: check(
      "company_grants_principal_check",
      sql`${t.principalType} IN ('user','agent','system') AND length(${t.principalId}) BETWEEN 1 AND 192`,
    ),
    actionCheck: check(
      "company_grants_action_check",
      sql`${t.action} IN (${sql.raw(COMPANY_ACTIONS.map((action) => "'" + action + "'").join(", "))})`,
    ),
    revisionCheck: check(
      "company_grants_revision_check",
      sql`${t.revision} > 0`,
    ),
    confirmationCheck: check(
      "company_grants_confirmation_check",
      sql`jsonb_typeof(${t.confirmationClasses}) = 'array' AND ${t.confirmationClasses} <@ '["assertion","observation","decision","procedure"]'::jsonb AND (${t.action} = 'knowledge:confirm' OR ${t.confirmationClasses} = '[]'::jsonb)`,
    ),
  }),
);

export const accounts = pgTable(
  "accounts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    refresh_token: text("refresh_token"),
    access_token: text("access_token"),
    expires_at: integer("expires_at"),
    token_type: text("token_type"),
    scope: text("scope"),
    id_token: text("id_token"),
    session_state: text("session_state"),
    issuer: text("issuer"),
    providerEmail: text("provider_email"),
    providerUsername: text("provider_username"),
    lastSyncedAt: timestamp("last_synced_at", {
      withTimezone: true,
      mode: "date",
    }),
    syncedClaimsSummary: jsonb(
      "synced_claims_summary",
    ).$type<OidcSyncedClaimsSummary>(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.provider, t.providerAccountId] }),
    idxUser: index("accounts_user_id_idx").on(t.userId),
  }),
);

export const oidcLogoutHints = pgTable(
  "oidc_logout_hints",
  {
    id: uuid("id").primaryKey(),
    userId: text("user_id").notNull(),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id").notNull(),
    issuer: text("issuer").notNull(),
    encryptedIdToken: text("encrypted_id_token").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => ({
    account: foreignKey({
      name: "oidc_logout_hints_account_fk",
      columns: [t.provider, t.providerAccountId],
      foreignColumns: [accounts.provider, accounts.providerAccountId],
    }).onDelete("cascade"),
    idxAccount: index("oidc_logout_hints_account_idx").on(
      t.provider,
      t.providerAccountId,
    ),
    idxExpires: index("oidc_logout_hints_expires_idx").on(t.expiresAt),
  }),
);

export const oidcLogoutRevocations = pgTable(
  "oidc_logout_revocations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    provider: text("provider").notNull(),
    providerAccountId: text("provider_account_id"),
    oidcSid: text("oidc_sid"),
    revokedBefore: timestamp("revoked_before", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    targetCheck: check(
      "oidc_logout_revocations_target_check",
      sql`${t.providerAccountId} IS NOT NULL OR ${t.oidcSid} IS NOT NULL`,
    ),
    idxSid: index("oidc_logout_revocations_sid_idx")
      .on(t.provider, t.oidcSid)
      .where(sql`${t.oidcSid} IS NOT NULL`),
    idxSub: index("oidc_logout_revocations_sub_idx")
      .on(t.provider, t.providerAccountId, t.revokedBefore)
      .where(sql`${t.providerAccountId} IS NOT NULL`),
    idxExpires: index("oidc_logout_revocations_expires_idx").on(t.expiresAt),
  }),
);

export const oidcLogoutJtiCache = pgTable(
  "oidc_logout_jti_cache",
  {
    provider: text("provider").notNull(),
    jti: text("jti").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.provider, t.jti] }),
    idxExpires: index("oidc_logout_jti_cache_expires_idx").on(t.expiresAt),
  }),
);

export const sessions = pgTable("sessions", {
  sessionToken: text("session_token").primaryKey(),
  userId: text("user_id")
    .notNull()
    .references(() => users.id, { onDelete: "cascade" }),
  expires: timestamp("expires", { withTimezone: true, mode: "date" }).notNull(),
});

export const verificationTokens = pgTable(
  "verification_tokens",
  {
    identifier: text("identifier").notNull(),
    token: text("token").notNull(),
    expires: timestamp("expires", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.identifier, t.token] }),
  }),
);

// Renders `<col> in ('a', 'b')` for a CHECK from a shared constant array so the
// DB constraint aliases the TypeScript vocabulary instead of hand-mirroring it.
function inLiteralList(
  column: AnyPgColumn,
  values: readonly string[],
): ReturnType<typeof sql> {
  return sql`${column} in (${sql.raw(values.map((v) => `'${v}'`).join(", "))})`;
}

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
    sourceKind: text("source_kind", { enum: ["local", "remote"] }).notNull().default("local"),
    sourceLocatorDigest: text("source_locator_digest"),
    managedCheckoutGeneration: integer("managed_checkout_generation").notNull().default(0),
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
    }).notNull().default(sql`0`),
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
    executionPolicyDefault: jsonb(
      "execution_policy_default",
    ).$type<ExecutionPolicy | null>(),
    // ADR-121: per-project queue settings (`{ edgeDrain?, maxInFlightAuto? }`).
    // NULL ⇒ env defaults apply (resolved live at admission, never snapshotted).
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
    check("projects_source_kind_shape_ck", sql`((
      (${t.sourceKind}='local' AND ${t.repoPath} IS NOT NULL AND btrim(${t.repoPath})<>'' AND ${t.sourceLocatorDigest} IS NULL)
      OR (${t.sourceKind}='remote' AND ${t.repoPath} IS NULL AND ${t.maisterYamlPath} IS NULL AND
        btrim(${t.repoUrl})<>'' AND ${t.sourceLocatorDigest} ~ '^[a-f0-9]{64}$')
    ) AND ${t.managedCheckoutGeneration}>=0) IS TRUE`),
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
  ],
);

export type PlatformRunnerProvider =
  | { kind: "anthropic" }
  | { kind: "anthropic_compatible"; baseUrl?: string; authToken?: string }
  | { kind: "openai" }
  | {
      kind: "openai_compatible";
      baseUrl?: string;
      apiKey?: string;
      wireApi?: "responses";
    }
  | { kind: "google_gemini"; apiKey?: string }
  | {
      kind: "google_vertex";
      projectId?: string;
      location?: string;
      apiKey?: string;
    }
  | { kind: "google_gateway"; baseUrl?: string; apiKey?: string }
  | { kind: "agent_native" };

export type RunnerSnapshot = {
  id: string;
  adapter: string;
  capabilityAgent: string;
  model: string;
  env?: Record<string, string>;
  provider?: PlatformRunnerProvider;
  providerKind: string;
  permissionPolicy: string;
};

export const platformAcpRunners = pgTable(
  "platform_acp_runners",
  {
    isolationRevision: bigint("isolation_revision", { mode: "bigint" }).notNull().default(sql`0`),
    isolationPolicy: jsonb("isolation_policy").$type<IsolationPolicyRestriction>(),
    id: text("id").primaryKey(),
    adapter: text("adapter", { enum: ADAPTER_IDS }).notNull(),
    capabilityAgent: text("capability_agent", {
      enum: ADAPTER_IDS,
    }).notNull(),
    model: text("model").notNull(),
    provider: jsonb("provider").$type<PlatformRunnerProvider>().notNull(),
    env: jsonb("env").$type<Record<string, string>>().notNull().default({}),
    permissionPolicy: text("permission_policy", {
      enum: ["default", "dangerously_skip_permissions"],
    })
      .notNull()
      .default("default"),
    readinessStatus: text("readiness_status", {
      enum: ["Unknown", "Ready", "NotReady"],
    })
      .notNull()
      .default("Unknown"),
    readinessReasons: jsonb("readiness_reasons")
      .$type<string[]>()
      .notNull()
      .default([]),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    isolationPolicyCheck: check("runners_isolation_policy_ck", sql`${t.isolationRevision} BETWEEN 0 AND 9007199254740991 AND (${t.isolationPolicy} IS NULL OR (${t.isolationRevision} > 0 AND public.valid_isolation_policy(${t.isolationPolicy}, false)))`),
    idxAdapterEnabled: index("platform_acp_runners_adapter_enabled_idx").on(
      t.adapter,
      t.enabled,
    ),
  }),
);

export const memoryAuthoringRevisions = pgTable(
  "memory_authoring_revisions",
  {
    id: text("id").primaryKey(),
    source: text("source", { enum: ["builtin", "override"] }).notNull(),
    digest: text("digest").notNull(),
    content: text("content").notNull(),
    applicationVersion: text("application_version").notNull(),
    builtinBaseId: text("builtin_base_id").references(
      (): AnyPgColumn => memoryAuthoringRevisions.id,
    ),
    createdBy: text("created_by"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "memory_authoring_revision_source_check",
      sql`(${t.source} = 'builtin' AND ${t.builtinBaseId} IS NULL) OR (${t.source} = 'override' AND ${t.builtinBaseId} IS NOT NULL)`,
    ),
    check(
      "memory_authoring_revision_payload_check",
      sql`${t.digest} ~ '^[0-9a-f]{64}$' AND length(${t.content}) BETWEEN 1 AND 32000`,
    ),
  ],
);

export const memoryAuthoringDecisions = pgTable(
  "memory_authoring_decisions",
  {
    installationRevision: integer("installation_revision").primaryKey(),
    action: text("action", {
      enum: ["activate_builtin", "publish", "restore"],
    }).notNull(),
    revisionId: text("revision_id")
      .notNull()
      .references(() => memoryAuthoringRevisions.id),
    actorUserId: text("actor_user_id"),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "memory_authoring_decision_action_check",
      sql`${t.action} IN ('activate_builtin', 'publish', 'restore')`,
    ),
  ],
);

export const platformRuntimeSettings = pgTable(
  "platform_runtime_settings",
  {
    isolationRevision: bigint("isolation_revision", { mode: "bigint" }).notNull().default(sql`0`),
    isolationPolicy: jsonb("isolation_policy").$type<IsolationPolicyRestriction>(),
    isolationAdmissionState: text("isolation_admission_state", { enum: ["prepare", "active", "drain"] }).notNull().default("prepare"),
    id: text("id").primaryKey().default("singleton"),
    defaultRunnerId: text("default_runner_id").references(
      () => platformAcpRunners.id,
    ),
    webhooksEnabled: boolean("webhooks_enabled").notNull().default(true),
    autonomousCompletionEnabled: boolean("autonomous_completion_enabled")
      .notNull()
      .default(false),
    autonomousCompletionRevision: integer("autonomous_completion_revision")
      .notNull()
      .default(0),
    // ADR-122 (Project Brain): OpenAI-compatible embedding + distillation provider
    // config. All nullable. API keys are `env:NAME` references only — never the
    // raw secret. Changing embedding_model/embedding_dimensions is a reindex
    // generation, never a schema migration.
    embeddingBaseUrl: text("embedding_base_url"),
    embeddingModel: text("embedding_model"),
    embeddingDimensions: integer("embedding_dimensions"),
    embeddingApiKeyRef: text("embedding_api_key_ref"),
    distillBaseUrl: text("distill_base_url"),
    distillModel: text("distill_model"),
    distillApiKeyRef: text("distill_api_key_ref"),
    // ADR-185 (migration 0184): the personal librarian is off until an admin
    // enables it and names a read-only-capable runner.
    librarianEnabled: boolean("librarian_enabled").notNull().default(false),
    librarianRunnerId: text("librarian_runner_id").references(
      (): AnyPgColumn => platformAcpRunners.id,
      { onDelete: "set null" },
    ),
    ambientMemoryEnabled: boolean("ambient_memory_enabled")
      .notNull()
      .default(true),
    knowledgeLanguage: text("knowledge_language", { enum: ["en", "ru"] })
      .notNull()
      .default("en"),
    authoringSettingsRevision: integer("authoring_settings_revision")
      .notNull()
      .default(1),
    builtinMemoryAuthoringRevisionId: text(
      "builtin_memory_authoring_revision_id",
    ).references(() => memoryAuthoringRevisions.id),
    overrideMemoryAuthoringRevisionId: text(
      "override_memory_authoring_revision_id",
    ).references(() => memoryAuthoringRevisions.id),
    workspaceIntegrityMaxSizeMiB: integer("workspace_integrity_max_size_mib"),
    workspaceIntegrityMaxDurationSeconds: integer(
      "workspace_integrity_max_duration_seconds",
    ),
    workspaceIntegrityMaxEntries: integer("workspace_integrity_max_entries"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("platform_isolation_policy_ck", sql`${t.isolationRevision} BETWEEN 0 AND 9007199254740991 AND (${t.isolationPolicy} IS NULL OR (${t.isolationRevision} > 0 AND public.valid_isolation_policy(${t.isolationPolicy}, false)))`),
    check("platform_isolation_state_ck", sql`(${t.isolationAdmissionState} IN ('prepare','active','drain') AND (${t.id} = 'singleton' OR (${t.isolationAdmissionState} = 'prepare' AND ${t.isolationRevision} = 0))) IS TRUE`),
    check(
      "platform_knowledge_language_check",
      sql`${t.knowledgeLanguage} IN ('en', 'ru')`,
    ),
    check(
      "platform_authoring_settings_revision_check",
      sql`${t.authoringSettingsRevision} > 0`,
    ),
    check(
      "platform_memory_authoring_override_check",
      sql`${t.overrideMemoryAuthoringRevisionId} IS NULL OR ${t.builtinMemoryAuthoringRevisionId} IS NOT NULL`,
    ),
    check(
      "platform_workspace_integrity_size_range",
      sql`${t.workspaceIntegrityMaxSizeMiB} BETWEEN 1 AND 8192`,
    ),
    check(
      "platform_workspace_integrity_duration_range",
      sql`${t.workspaceIntegrityMaxDurationSeconds} BETWEEN 1 AND 240`,
    ),
    check(
      "platform_workspace_integrity_entries_range",
      sql`${t.workspaceIntegrityMaxEntries} BETWEEN 1 AND 500000`,
    ),
  ],
);

// Platform-scoped MCP capability catalog (M27/T-C2, ADR-067). Admin CRUD mirrors
// platform_acp_runners (ADR-065). ADR-179: `env`/`headers` are
// `Record<name, value>` maps keyed by the name the SERVER reads, and each value
// is whole-value `literal | env:NAME`. The value behind a REFERENCE is never
// stored — the execution host resolves it. A LITERAL is the operator's
// declaration that the value is not a secret.
export const platformMcpServers = pgTable(
  "platform_mcp_servers",
  {
    id: text("id").primaryKey(),
    description: text("description"),
    transport: text("transport", { enum: ["stdio", "sse", "http"] })
      .notNull()
      .default("stdio"),
    command: text("command"),
    args: jsonb("args").$type<string[]>().notNull().default([]),
    env: jsonb("env").$type<Record<string, string>>().notNull().default({}),
    url: text("url"),
    headers: jsonb("headers")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    // `env:NAME`, sse/http only; the host composes `Authorization: Bearer` and
    // appends it LAST. Refused beside an `Authorization` header row.
    bearerTokenEnv: text("bearer_token_env"),
    supportedAgents: jsonb("supported_agents")
      .$type<AdapterId[]>()
      .notNull()
      .default([...ADAPTER_IDS]),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    readinessStatus: text("readiness_status", {
      enum: ["Unknown", "Ready", "NotReady"],
    })
      .notNull()
      .default("Unknown"),
    readinessReasons: jsonb("readiness_reasons")
      .$type<string[]>()
      .notNull()
      .default([]),
    lastProbeStatus: text("last_probe_status", { enum: ["Ok", "Failed"] }),
    lastProbeAt: timestamp("last_probe_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastProbeReason: text("last_probe_reason"),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTransportEnabled: index("platform_mcp_servers_transport_enabled_idx").on(
      t.transport,
      t.enabled,
    ),
  }),
);
export type PlatformMcpServer = typeof platformMcpServers.$inferSelect;

// Immutable, globally content-addressed Flow package revision (M10, ADR-021).
// One row per (flow_ref_id, resolved_revision); the system cache
// ~/.maister/flows/<id>@<sha>/ is shared across projects, so revisions are not
// project-scoped. `package_status` is the GLOBAL revision lifecycle; per-project
// enablement lives on `flows`.
export const flowRevisions = pgTable(
  "flow_revisions",
  {
    id: text("id").primaryKey(),
    flowRefId: text("flow_ref_id").notNull(),
    source: text("source").notNull(),
    versionLabel: text("version_label").notNull(),
    resolvedRevision: text("resolved_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    manifest: jsonb("manifest").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    engineMin: text("engine_min"),
    engineMax: text("engine_max"),
    defaultRunnerId: text("default_runner_id").references(
      () => platformAcpRunners.id,
      { onDelete: "set null" },
    ),
    contract: jsonb("contract"),
    installedPath: text("installed_path").notNull(),
    setupStatus: text("setup_status", {
      enum: ["not_required", "pending", "done", "failed"],
    })
      .notNull()
      .default("pending"),
    packageStatus: text("package_status", {
      enum: ["Discovered", "Installing", "Installed", "Failed", "Removed"],
    })
      .notNull()
      .default("Installing"),
    // Two-axis trust (§4.2): exec_trust gates setup.sh and MCP stdio spawn.
    // Default 'untrusted'; flipped to 'trusted' via POST trust-executable (T-B3).
    execTrust: text("exec_trust", { enum: ["untrusted", "trusted"] })
      .notNull()
      .default("untrusted"),
    installedAt: timestamp("installed_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    // ADR-165 (0129): the package's NAMED agent result contracts, resolved at
    // install for EVERY member flow in the same statement that writes the
    // revision. A delegated agent child's `resultProfile` resolves against THIS
    // map on the parent run's PINNED revision. NULL = the package declares none.
    resultProfiles: jsonb("result_profiles").$type<ResultProfileMap>(),
  },
  (t) => ({
    uniqRefRevision: unique("flow_revisions_ref_revision_uq").on(
      t.flowRefId,
      t.resolvedRevision,
    ),
  }),
);

// Project-scoped enablement pointer for a Flow id. Keeps the denormalized
// source/version/revision/manifest/... columns as a cache of the CURRENTLY
// ENABLED revision (refreshed on enable/upgrade/rollback); runtime byte
// authority is `flow_revisions` via runs.flow_revision_id.
export const flows = pgTable(
  "flows",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    flowRefId: text("flow_ref_id").notNull(),
    source: text("source").notNull(),
    version: text("version").notNull(),
    revision: text("revision").notNull().default("unknown"),
    installedPath: text("installed_path").notNull(),
    manifest: jsonb("manifest").notNull(),
    schemaVersion: integer("schema_version").notNull(),
    enabledRevisionId: text("enabled_revision_id").references(
      () => flowRevisions.id,
      { onDelete: "set null" },
    ),
    enablementState: text("enablement_state", {
      enum: [
        "Installed",
        "Enabled",
        "UpdateAvailable",
        "Deprecated",
        "Disabled",
        "Failed",
      ],
    })
      .notNull()
      .default("Installed"),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    versionBinding: text("version_binding", { enum: ["pinned", "latest"] })
      .notNull()
      .default("latest"),
    // ADR-088: membership in an attached package group (null = standalone).
    // Detach removes the group in its own transaction — no ON DELETE action.
    packageInstallId: text("package_install_id").references(
      () => packageInstalls.id,
    ),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqFlowRefPerProject: unique("flows_project_ref_uq").on(
      t.projectId,
      t.flowRefId,
    ),
  }),
);

// M22 flow-graph layout: authored node positions live in the flow.yaml
// `presentation` section (ADR-064), NOT a DB store. The dropped
// `flow_graph_layouts` table (migration 0024) is reverted in migration 0030.

// M13 (ADR-040): Flow roles are project-scoped routing labels, not RBAC.
// Authorization still comes from project_members.role through authz.ts.
export const projectFlowRoles = pgTable(
  "project_flow_roles",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    roleRef: text("role_ref").notNull(),
    label: text("label").notNull(),
    description: text("description"),
    source: text("source", { enum: ["config", "flow", "system"] })
      .notNull()
      .default("config"),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectRole: unique("project_flow_roles_project_key_uq").on(
      t.projectId,
      t.roleRef,
    ),
    idxProject: index("project_flow_roles_project_idx").on(t.projectId),
  }),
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

export type CapabilityKind =
  | "mcp"
  | "skill"
  | "rule"
  | "setting"
  | "restriction"
  | "tool"
  | "agent_definition"
  | "env_profile";
export type CapabilitySource = "platform" | "project" | "flow-package";
export type CapabilityEnforceability =
  "enforced" | "instructed" | "unsupported";
export type CapabilityAgent = AdapterId;
export type CapabilityAgents =
  CapabilityAgent[] | Partial<Record<CapabilityAgent, string>>;

export const capabilityRecords = pgTable(
  "capability_records",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    capabilityRefId: text("capability_ref_id").notNull(),
    kind: text("kind", {
      enum: [
        "mcp",
        "skill",
        "rule",
        "setting",
        "restriction",
        "tool",
        "agent_definition",
        "env_profile",
      ],
    }).notNull(),
    label: text("label").notNull(),
    source: text("source", {
      enum: ["platform", "project", "flow-package"],
    }).notNull(),
    version: text("version"),
    revision: text("revision"),
    agents: jsonb("agents").$type<CapabilityAgents>().notNull(),
    enforceability: text("enforceability", {
      enum: ["enforced", "instructed", "unsupported"],
    })
      .notNull()
      .default("instructed"),
    selectedByDefault: boolean("selected_by_default").notNull().default(true),
    selectable: boolean("selectable").notNull().default(true),
    material: jsonb("material")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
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
    uniqCapabilityRefPerProject: unique("capability_records_project_ref_uq").on(
      t.projectId,
      t.source,
      t.kind,
      t.capabilityRefId,
    ),
    idxProjectKindSelectable: index("capability_records_project_kind_idx").on(
      t.projectId,
      t.kind,
      t.selectable,
    ),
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

export type AgentRow = typeof agents.$inferSelect;
export type AgentInsert = typeof agents.$inferInsert;
export type AgentProjectLinkRow = typeof agentProjectLinks.$inferSelect;
export type AgentScheduleRow = typeof agentSchedules.$inferSelect;

export type AuthoredCapabilityKind = "rule" | "skill" | "flow";
export type AuthoredCapabilityLifecycle = "DRAFT" | "PUBLISHED" | "ARCHIVED";

export const authoredCapabilities = pgTable(
  "authored_capabilities",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["rule", "skill", "flow"] }).notNull(),
    slug: text("slug").notNull(),
    title: text("title").notNull(),
    lifecycle: text("lifecycle", {
      enum: ["DRAFT", "PUBLISHED", "ARCHIVED"],
    })
      .notNull()
      .default("DRAFT"),
    draftVersion: integer("draft_version").notNull().default(1),
    currentDraftRevisionId: text("current_draft_revision_id"),
    currentPublishedRevisionId: text("current_published_revision_id"),
    sourceFlowRefId: text("source_flow_ref_id"),
    lockedByUserId: text("locked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lockedBySession: text("locked_by_session"),
    lockExpiresAt: timestamp("lock_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectKindSlug: unique(
      "authored_capabilities_project_kind_slug_uq",
    ).on(t.projectId, t.kind, t.slug),
    idxProjectKind: index("authored_capabilities_project_kind_idx").on(
      t.projectId,
      t.kind,
    ),
  }),
);

export const authoredCapabilityRevisions = pgTable(
  "authored_capability_revisions",
  {
    id: text("id").primaryKey(),
    capabilityId: text("capability_id")
      .notNull()
      .references(() => authoredCapabilities.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["rule", "skill", "flow"] }).notNull(),
    revisionNumber: integer("revision_number").notNull(),
    lifecycle: text("lifecycle", {
      enum: ["DRAFT", "PUBLISHED", "ARCHIVED"],
    })
      .notNull()
      .default("DRAFT"),
    draftVersion: integer("draft_version").notNull(),
    title: text("title").notNull(),
    body: jsonb("body").$type<Record<string, unknown>>().notNull().default({}),
    manifest: jsonb("manifest").$type<Record<string, unknown> | null>(),
    schemaVersion: integer("schema_version").notNull().default(1),
    contentHash: text("content_hash").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    publishedAt: timestamp("published_at", {
      withTimezone: true,
      mode: "date",
    }),
    archivedAt: timestamp("archived_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    uniqCapabilityRevision: unique(
      "authored_capability_revisions_capability_revision_uq",
    ).on(t.capabilityId, t.revisionNumber),
    uniqActiveDraft: uniqueIndex(
      "authored_capability_revisions_active_draft_uq",
    )
      .on(t.capabilityId)
      .where(sql`${t.lifecycle} = 'DRAFT'`),
    idxCapabilityLifecycle: index(
      "authored_capability_revisions_capability_lifecycle_idx",
    ).on(t.capabilityId, t.lifecycle),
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
  }),
);

export const projectFlowRunnerDefaults = pgTable(
  "project_flow_runner_defaults",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    flowId: text("flow_id")
      .notNull()
      .references(() => flows.id, { onDelete: "cascade" }),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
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
    uniqProjectFlow: unique("project_flow_runner_defaults_project_flow_uq").on(
      t.projectId,
      t.flowId,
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

export const flowRunnerRemaps = pgTable(
  "flow_runner_remaps",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    flowRevisionId: text("flow_revision_id")
      .notNull()
      .references(() => flowRevisions.id, { onDelete: "cascade" }),
    // M42 (ADR-114): per-slot binding key — `session:<name>` |
    // `consensus:<nodeId>:<participantId>` | `consensus:<nodeId>:synthesizer`.
    // Replaces the per-step (step_id, source_runner_id) key; slots are NEVER
    // deduped by intent.
    slotKey: text("slot_key").notNull(),
    mappedRunnerId: text("mapped_runner_id").references(
      () => platformAcpRunners.id,
      { onDelete: "set null" },
    ),
    status: text("status", { enum: ["Pending", "Mapped"] })
      .notNull()
      .default("Pending"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectRevisionSlot: unique(
      "flow_runner_remaps_project_revision_slot_uq",
    ).on(t.projectId, t.flowRevisionId, t.slotKey),
    idxMappedRunner: index("flow_runner_remaps_mapped_runner_idx").on(
      t.mappedRunnerId,
    ),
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

export type RepoDeliveryRef = {
  sha: string;
  parentCount: number;
  runIds: string[];
  prNumber?: number;
  diffStat?: DeliveryDiffStat;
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
  delivery?: import("@/lib/capabilities/package-delivery").FlowDeliverySnapshot;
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
  },
  (t) => ({
    isolationCaptureCheck: check("runs_isolation_capture_ck", sql`public.valid_isolation_run_capture(${t.isolationCaptureVersion}, ${t.taskLaunchIntentId}, ${t.isolationDecisions})`),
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
      .where(sql`${t.status}='NeedsInputIdle' AND ${t.resumeRequestedAt} IS NOT NULL`),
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

// --- Execution hosts (ADR-166, migration 0130) ------------------------------
// Postgres is the SSOT for hosts, assignments, and commands; the supervisor
// keeps its own private state (identity, fences, handles, receipts) in a
// node:sqlite file that is NOT part of this schema. All three tables are
// additive and never data-dependent.

export const executionHosts = pgTable(
  "execution_hosts",
  {
    id: text("id").primaryKey(),
    // Supervisor-minted `eh_<uuid>` or the MAISTER_EXECUTION_HOST_KEY pin.
    hostKey: text("host_key").notNull().unique(),
    kind: text("kind", { enum: EXECUTION_HOST_KINDS }).notNull(),
    displayName: text("display_name").notNull(),
    // The operator configures addresses outside the database.
    transport: jsonb("transport")
      .$type<{ kind: "local_direct"; role?: "secondary" } | { kind: "outbound"; role?: never }>()
      .notNull(),
    capabilities: jsonb("capabilities")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    readiness: text("readiness", { enum: EXECUTION_HOST_READINESS })
      .notNull()
      .default("unknown"),
    readinessReason: text("readiness_reason"),
    lastBootId: text("last_boot_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" }),
    registeredAt: timestamp("registered_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    // E-EH-01: at most one live legacy default.
    uniqLocalActive: uniqueIndex("execution_hosts_local_active_uq")
      .on(t.kind)
      .where(
        sql`${t.kind} = 'local_direct' AND ${t.retiredAt} IS NULL AND coalesce(${t.transport}->>'role', 'default') = 'default'`,
      ),
    kindCheck: check(
      "execution_hosts_kind_check",
      inLiteralList(t.kind, EXECUTION_HOST_KINDS),
    ),
    readinessCheck: check(
      "execution_hosts_readiness_check",
      inLiteralList(t.readiness, EXECUTION_HOST_READINESS),
    ),
  }),
);

export const executionHostEnrollments = pgTable(
  "execution_host_enrollments",
  {
    hostId: text("host_id").primaryKey().references(() => executionHosts.id, { onDelete: "restrict" }),
    instanceId: text("instance_id").notNull(),
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "restrict" }),
    storeId: text("store_id").notNull(),
    credentialRevokedAt: timestamp("credential_revoked_at", { withTimezone: true }),
    drainRequestedAt: timestamp("drain_requested_at", { withTimezone: true }),
    slotCeiling: integer("slot_ceiling"),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(sql`1`),
    enrolledAt: timestamp("enrolled_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    storeIdentity: unique("execution_host_enrollments_instance_store_uq").on(t.instanceId, t.storeId),
    revisionBounds: check("execution_host_enrollments_revision_ck", sql`${t.revision} > 0`),
    slotBounds: check("execution_host_enrollments_slots_ck", sql`${t.slotCeiling} BETWEEN 0 AND 1024`),
  }),
);

export const executionHostCredentials = pgTable(
  "execution_host_credentials",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id").notNull().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    publicKey: text("public_key").notNull(),
    keyFingerprint: text("key_fingerprint").notNull().unique(),
    rotationAttempt: text("rotation_attempt"),
    state: text("state", { enum: ["pending", "active", "revoked"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => ({
    generationUnique: unique("execution_host_credentials_generation_uq").on(t.hostId, t.generation),
    liveGeneration: uniqueIndex("execution_host_credentials_live_state_uq").on(t.hostId, t.state)
      .where(sql`${t.state} IN ('pending', 'active')`),
    rotation: unique("execution_host_credentials_rotation_uq").on(t.hostId, t.rotationAttempt),
    shape: check("execution_host_credentials_shape_ck", sql`(
      ${t.generation} > 0 AND ${t.keyFingerprint} ~ '^[a-f0-9]{64}$'
      AND char_length(${t.publicKey}) BETWEEN 1 AND 256
      AND ((${t.state} = 'active' AND ${t.revokedAt} IS NULL)
        OR (${t.state} = 'pending' AND ${t.expiresAt} > ${t.createdAt} AND ${t.rotationAttempt} IS NOT NULL AND ${t.revokedAt} IS NULL)
        OR (${t.state} = 'revoked' AND ${t.revokedAt} IS NOT NULL))
    ) IS TRUE`),
  }),
);

export const executionHostInstances = pgTable(
  "execution_host_instances",
  {
    id: text("id").primaryKey().default("singleton"),
    instanceId: text("instance_id").notNull().unique(),
    origin: text("origin").notNull(),
    personalRegistrationEnabled: boolean("personal_registration_enabled").notNull().default(false),
    personalRegistrationPolicyRevision: bigint("personal_registration_policy_revision", { mode: "bigint" }).notNull().default(sql`1`),
    personalRegistrationUpdatedAt: timestamp("personal_registration_updated_at", { withTimezone: true }),
    personalRegistrationUpdatedByUserId: text("personal_registration_updated_by_user_id")
      .references(() => users.id, { onDelete: "restrict" }),
  },
  (t) => ({
    singleton: check("execution_host_instances_singleton_ck", sql`${t.id} = 'singleton'`),
    policyRevision: check("execution_host_instances_personal_policy_revision_ck", sql`${t.personalRegistrationPolicyRevision} > 0`),
  }),
);

const executionHostChallengeActions = [
  "enroll", "recoverEnrollment", "authenticate", "beginRotation", "confirmRotation", "recoverRotation", "unpair",
  "browserBegin", "browserBind", "browserStatus", "browserComplete", "browserCancel",
] as const;

export const executionHostChallenges = pgTable(
  "execution_host_challenges",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id").notNull()
      .references(() => executionHostInstances.instanceId, { onDelete: "restrict" }),
    action: text("action", { enum: executionHostChallengeActions }).notNull(),
    attemptId: text("attempt_id").notNull(),
    nonce: text("nonce").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    attemptScope: unique("execution_host_challenges_attempt_uq").on(t.instanceId, t.action, t.attemptId),
    expiry: index("execution_host_challenges_expiry_idx").on(t.expiresAt),
    action: check("execution_host_challenges_action_ck", inLiteralList(t.action, executionHostChallengeActions)),
  }),
);

const browserAuthorizationOpenStates = ["pending", "browser_bound", "reviewing", "approved"] as const;
const browserAuthorizationUnusedStates = ["rejected", "cancelled", "expired", "policy_invalid"] as const;

export const executionHostBrowserAuthorizations = pgTable(
  "execution_host_browser_authorizations",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id").notNull().references(() => executionHostInstances.instanceId, { onDelete: "restrict" }),
    attemptId: text("attempt_id").notNull(),
    publicLaunchRef: text("public_launch_ref").notNull().unique(),
    hostKey: text("host_key").notNull(),
    storeId: text("store_id").notNull(),
    publicKey: text("public_key").notNull(),
    keyFingerprint: text("key_fingerprint").notNull(),
    displayLabel: text("display_label").notNull(),
    platform: text("platform", { enum: ["darwin", "linux", "win32"] }).notNull(),
    arch: text("arch", { enum: ["arm64", "x64"] }).notNull(),
    protocolVersion: integer("protocol_version").notNull(),
    displayDigest: text("display_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    discoveryAt: timestamp("discovery_at", { withTimezone: true }).notNull(),
    policyRevision: bigint("policy_revision", { mode: "bigint" }).notNull(),
    presentationMode: text("presentation_mode", { enum: ["manual", "loopback"] }).notNull(),
    presentationGeneration: integer("presentation_generation").notNull().default(1),
    launchGeneration: text("launch_generation"),
    loopbackPort: integer("loopback_port"),
    userCodeLookupDigest: text("user_code_lookup_digest"),
    state: text("state", { enum: [...browserAuthorizationOpenStates, ...browserAuthorizationUnusedStates, "committed"] }).notNull(),
    revision: integer("revision").notNull().default(1),
    browserCookieDigest: text("browser_cookie_digest"),
    sessionBindingDigest: text("session_binding_digest"),
    decisionNonceDigest: text("decision_nonce_digest"),
    decisionWitnessDigest: text("decision_witness_digest"),
    reviewedByUserId: text("reviewed_by_user_id").references(() => users.id, { onDelete: "restrict" }),
    reviewedAccountSecurityRevision: bigint("reviewed_account_security_revision", { mode: "bigint" }),
    approvedByUserId: text("approved_by_user_id").references(() => users.id, { onDelete: "restrict" }),
    approvedAccountSecurityRevision: bigint("approved_account_security_revision", { mode: "bigint" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    committedHostId: text("committed_host_id").unique().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    committedCredentialId: text("committed_credential_id").unique().references(() => executionHostCredentials.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    outcomeExpiresAt: timestamp("outcome_expires_at", { withTimezone: true }),
  },
  (t) => ({
    attempt: unique("execution_host_browser_auth_attempt_uq").on(t.instanceId, t.attemptId),
    activeCode: uniqueIndex("execution_host_browser_auth_code_uq").on(t.userCodeLookupDigest)
      .where(sql`${inLiteralList(t.state, ["pending", "browser_bound", "reviewing"])} AND ${t.userCodeLookupDigest} IS NOT NULL`),
    activeExpiry: index("execution_host_browser_auth_active_exp_idx").on(t.expiresAt, t.id)
      .where(inLiteralList(t.state, browserAuthorizationOpenStates)),
    unusedRetention: index("execution_host_browser_auth_tombstone_idx").on(t.settledAt, t.id)
      .where(inLiteralList(t.state, browserAuthorizationUnusedStates)),
    reviewOwner: index("execution_host_browser_auth_review_owner_idx").on(t.reviewedByUserId)
      .where(sql`${t.reviewedByUserId} IS NOT NULL`),
    approvalOwner: index("execution_host_browser_auth_approval_owner_idx").on(t.approvedByUserId, t.settledAt)
      .where(sql`${t.approvedByUserId} IS NOT NULL`),
    presentation: check("execution_host_browser_auth_presentation_ck", sql`(
      (${t.presentationMode} = 'manual' AND ${t.loopbackPort} IS NULL AND ${t.launchGeneration} IS NULL)
      OR (${t.presentationMode} = 'loopback' AND ${t.loopbackPort} BETWEEN 1024 AND 65535 AND ${t.launchGeneration} IS NOT NULL)
    ) IS TRUE`),
    values: check("execution_host_browser_auth_values_ck", sql`
      ${t.protocolVersion} > 0 AND ${t.policyRevision} > 0 AND ${t.revision} > 0 AND ${t.presentationGeneration} > 0
      AND ${inLiteralList(t.platform, ["darwin", "linux", "win32"])}
      AND ${inLiteralList(t.arch, ["arm64", "x64"])}
      AND char_length(${t.displayLabel}) BETWEEN 1 AND 128
      AND ${t.expiresAt} > ${t.createdAt}`),
    stateShape: check("execution_host_browser_auth_state_shape_ck", sql`(
      CASE WHEN ${inLiteralList(t.state, browserAuthorizationOpenStates)} THEN
        ${t.committedHostId} IS NULL AND ${t.committedCredentialId} IS NULL AND ${t.settledAt} IS NULL
        AND (${t.state} NOT IN ('browser_bound','reviewing') OR ${t.browserCookieDigest} IS NOT NULL)
        AND (${t.state} NOT IN ('reviewing','approved') OR (${t.reviewedByUserId} IS NOT NULL
          AND ${t.reviewedAccountSecurityRevision} IS NOT NULL AND ${t.sessionBindingDigest} IS NOT NULL))
        AND (${t.state} <> 'approved' OR (${t.reviewedByUserId} = ${t.approvedByUserId}
          AND ${t.reviewedAccountSecurityRevision} = ${t.approvedAccountSecurityRevision}
          AND ${t.approvedAt} IS NOT NULL AND ${t.decisionWitnessDigest} IS NOT NULL))
      WHEN ${t.state} = 'committed' THEN
        ${t.committedHostId} IS NOT NULL AND ${t.committedCredentialId} IS NOT NULL
        AND ${t.approvedByUserId} IS NOT NULL AND ${t.settledAt} IS NOT NULL
        AND ${t.userCodeLookupDigest} IS NULL AND ${t.browserCookieDigest} IS NULL
        AND ${t.sessionBindingDigest} IS NULL AND ${t.decisionNonceDigest} IS NULL AND ${t.decisionWitnessDigest} IS NULL
      WHEN ${inLiteralList(t.state, browserAuthorizationUnusedStates)} THEN
        ${t.committedHostId} IS NULL AND ${t.committedCredentialId} IS NULL AND ${t.settledAt} IS NOT NULL
        AND ${t.userCodeLookupDigest} IS NULL AND ${t.browserCookieDigest} IS NULL
        AND ${t.sessionBindingDigest} IS NULL AND ${t.decisionNonceDigest} IS NULL AND ${t.decisionWitnessDigest} IS NULL
      ELSE false END
    ) IS TRUE`),
  }),
);

export const executionHostBrowserCandidates = pgTable(
  "execution_host_browser_candidates",
  {
    id: text("id").primaryKey(),
    authorizationId: text("authorization_id").notNull().references(() => executionHostBrowserAuthorizations.id, { onDelete: "cascade" }),
    launchGeneration: text("launch_generation").notNull(),
    cookieDigest: text("cookie_digest").notNull().unique(),
    publicChallenge: text("public_challenge").notNull().unique(),
    loopbackPort: integer("loopback_port").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    boundAt: timestamp("bound_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => ({
    generation: index("execution_host_browser_candidates_generation_idx").on(t.authorizationId, t.launchGeneration),
    expiry: index("execution_host_browser_candidates_expiration_idx").on(t.expiresAt, t.id),
    port: check("execution_host_browser_candidates_loopback_port_ck", sql`${t.loopbackPort} BETWEEN 1024 AND 65535`),
  }),
);

export const executionHostBrowserRateLimits = pgTable(
  "execution_host_browser_rate_limits",
  {
    bucketKind: text("bucket_kind").notNull(),
    bucketKeyHash: text("bucket_key_hash").notNull(),
    windowStart: timestamp("window_start", { withTimezone: true }).notNull(),
    hits: integer("hits").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.bucketKind, t.bucketKeyHash, t.windowStart] }),
    expiry: index("execution_host_browser_rate_limits_expiry_idx").on(t.expiresAt),
    activeByKind: index("execution_host_browser_rate_limits_kind_expiry_idx").on(t.bucketKind, t.expiresAt),
    hits: check("execution_host_browser_rate_limits_hits_ck", sql`${t.hits} > 0`),
  }),
);

export const executionHostInvitations = pgTable(
  "execution_host_invitations",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id").notNull(),
    issuedByUserId: text("issued_by_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
    ownerUserId: text("owner_user_id").references(() => users.id, { onDelete: "restrict" }),
    label: text("label").notNull(),
    secretDigest: text("secret_digest").notNull().unique(),
    revision: integer("revision").notNull().default(1),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    redeemedHostId: text("redeemed_host_id").unique().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    redeemedCredentialId: text("redeemed_credential_id").unique().references(() => executionHostCredentials.id, { onDelete: "restrict" }),
    attemptId: text("attempt_id"),
    directConversion: jsonb("direct_conversion").$type<DirectHostConversion>(),
  },
  (t) => ({
    expire: index("execution_host_invitations_expiry_idx").on(t.expiresAt)
      .where(sql`${t.consumedAt} IS NULL AND ${t.revokedAt} IS NULL`),
    revisionBounds: check("execution_host_invitations_revision_ck", sql`${t.revision} > 0`),
    conversionShape: check("execution_host_invitations_direct_conversion_ck", sql`
      ${t.directConversion} IS NULL OR (${t.ownerUserId} IS NULL
        AND jsonb_typeof(${t.directConversion}) = 'object'
        AND octet_length(${t.directConversion}::text) <= 2048
        AND ${t.directConversion} ?& ARRAY['hostKey','storeId','streamId','acknowledgedThrough','publicKey'])
    `),
    shape: check("execution_host_invitations_shape_ck", sql`(
      ${t.secretDigest} ~ '^[a-f0-9]{64}$' AND char_length(${t.label}) BETWEEN 1 AND 128
      AND ${t.expiresAt} > ${t.issuedAt}
      AND ((${t.consumedAt} IS NULL AND ${t.redeemedHostId} IS NULL AND ${t.redeemedCredentialId} IS NULL AND ${t.attemptId} IS NULL)
        OR (${t.consumedAt} < ${t.expiresAt} AND ${t.redeemedHostId} IS NOT NULL AND ${t.redeemedCredentialId} IS NOT NULL AND ${t.attemptId} IS NOT NULL AND ${t.revokedAt} IS NULL))
    ) IS TRUE`),
  }),
);

export const executionHostDelivery = pgTable(
  "execution_host_delivery",
  {
    hostId: text("host_id").primaryKey().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    credentialGeneration: bigint("credential_generation", { mode: "bigint" }).notNull(),
    sessionId: text("session_id").notNull().unique(),
    bootId: text("boot_id").notNull(),
    gatewayId: text("gateway_id").notNull(),
    mode: text("mode", { enum: ["wss", "httpsPoll"] }).notNull(),
    wireVersion: integer("wire_version").notNull().default(1),
    effectiveOperations: jsonb("effective_operations").$type<string[]>().notNull().default([]),
    attemptId: text("attempt_id").notNull(),
    attemptDigest: text("attempt_digest").notNull(),
    successorPublicKey: text("successor_public_key").notNull(),
    attachmentId: text("attachment_id"),
    pollNonce: text("poll_nonce"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastContactAt: timestamp("last_contact_at", { withTimezone: true }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    live: index("execution_host_delivery_expiry_idx").on(t.expiresAt)
      .where(sql`${t.closedAt} IS NULL`),
    credential: foreignKey({
      name: "execution_host_delivery_credential_fk",
      columns: [t.hostId, t.credentialGeneration],
      foreignColumns: [executionHostCredentials.hostId, executionHostCredentials.generation],
    }).onDelete("restrict"),
    shape: check("execution_host_delivery_shape_ck", sql`(
      ${t.generation} > 0 AND ${t.attemptDigest} ~ '^[a-f0-9]{64}$'
      AND ${t.wireVersion} BETWEEN 1 AND 65535
      AND jsonb_typeof(${t.effectiveOperations}) = 'array' AND octet_length(${t.effectiveOperations}::text) <= 32768
      AND ${t.expiresAt} > ${t.lastContactAt}
      AND ((${t.mode} = 'wss' AND ${t.attachmentId} IS NOT NULL AND ${t.pollNonce} IS NULL)
        OR (${t.mode} = 'httpsPoll' AND ${t.attachmentId} IS NULL))
    ) IS TRUE`),
  }),
);

export const executionHostSessionOffers = pgTable(
  "execution_host_session_offers",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id").notNull().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    credentialGeneration: bigint("credential_generation", { mode: "bigint" }).notNull(),
    attemptId: text("attempt_id").notNull(),
    mode: text("mode", { enum: ["wss", "httpsPoll"] }).notNull(),
    hello: jsonb("hello").$type<ExecutionHostHello>().notNull(),
    helloDigest: text("hello_digest").notNull(),
    wireVersion: integer("wire_version").notNull(),
    effectiveOperations: jsonb("effective_operations").$type<string[]>().notNull(),
    attachmentId: text("attachment_id"),
    gatewayId: text("gateway_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    hostMode: unique("execution_host_session_offers_mode_uq").on(t.hostId, t.mode),
    credential: foreignKey({
      name: "execution_host_session_offers_credential_fk",
      columns: [t.hostId, t.credentialGeneration],
      foreignColumns: [executionHostCredentials.hostId, executionHostCredentials.generation],
    }).onDelete("restrict"),
    shape: check("execution_host_session_offers_shape_ck", sql`(
      ${t.mode} IN ('wss', 'httpsPoll') AND ${t.wireVersion} BETWEEN 1 AND 65535
      AND ${t.helloDigest} ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(${t.hello}) = 'object' AND octet_length(${t.hello}::text) <= 32768
      AND jsonb_typeof(${t.effectiveOperations}) = 'array' AND octet_length(${t.effectiveOperations}::text) <= 32768
      AND ((${t.gatewayId} IS NULL AND ${t.attachmentId} IS NULL)
        OR (${t.gatewayId} IS NOT NULL AND ${t.attachmentId} IS NOT NULL AND ${t.mode} = 'wss'))
    ) IS TRUE`),
  }),
);

export const executionHostDeliveryNonces = pgTable(
  "execution_host_delivery_nonces",
  {
    sessionId: text("session_id").notNull(),
    nonce: text("nonce").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    id: primaryKey({ columns: [t.sessionId, t.nonce] }),
    expiry: index("execution_host_delivery_nonces_expiry_idx").on(t.expiresAt),
  }),
);

const executionTransferBytes = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const executionHostReadRelays = pgTable(
  "execution_host_read_relays",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id").notNull().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    sessionId: text("session_id").notNull(),
    ownerGatewayId: text("owner_gateway_id").notNull(),
    requesterGatewayId: text("requester_gateway_id").notNull(),
    state: text("state", { enum: ["queued", "running", "done", "failed"] }).notNull().default("queued"),
    request: jsonb("request").$type<ExecutionHostRelayOperation>().notNull(),
    result: jsonb("result").$type<ExecutionHostReadResult>(),
    transferBytes: executionTransferBytes("transfer_bytes"),
    transferClaimed: boolean("transfer_claimed").notNull().default(false),
    attemptId: uuid("attempt_id"),
    windowIndex: integer("window_index").notNull().default(0),
    windowOffset: bigint("window_offset", { mode: "bigint" }).notNull().default(sql`0`),
    windowLength: integer("window_length"),
    windowSha256: text("window_sha256"),
    windowState: text("window_state", {
      enum: ["single", "awaiting_producer", "window_ready", "window_claimed", "awaiting_final_reply"],
    }).notNull().default("single"),
    windowExpiresAt: timestamp("window_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    queue: index("execution_host_read_relays_queue_idx").on(t.ownerGatewayId, t.createdAt)
      .where(sql`${t.state} = 'queued'`),
    expiry: index("execution_host_read_relays_expiry_idx").on(t.expiresAt),
    host: index("execution_host_read_relays_host_idx").on(t.hostId, t.expiresAt),
    activeSlots: index("execution_host_read_relays_active_slots_idx").on(t.hostId, t.expiresAt)
      .where(sql`${t.state} IN ('queued', 'running')`),
    windowDispatch: index("execution_host_read_relays_window_dispatch_idx").on(t.ownerGatewayId, t.windowExpiresAt)
      .where(sql`${t.state} = 'running' AND ${t.windowState} = 'window_ready'`),
    mwTransferUnique: uniqueIndex("execution_host_read_relays_mw_transfer_uq")
      .on(sql`(${t.request}->'multiWindow'->'windowOffer'->>'transferId')`)
      .where(
        sql`${t.state} IN ('queued', 'running') AND ${t.windowState} <> 'single' AND (${t.request}->'multiWindow'->'windowOffer'->>'transferId') IS NOT NULL`,
      ),
    transferShape: check("execution_host_read_relays_transfer_ck", sql`(
      ${t.windowState} IN ('single', 'awaiting_producer', 'window_ready', 'window_claimed', 'awaiting_final_reply')
      AND ${t.windowIndex} BETWEEN 0 AND 3
      AND ${t.windowOffset} = ${t.windowIndex}::bigint * 8388608
      AND (${t.windowLength} IS NULL OR (
        ${t.windowLength} BETWEEN 0 AND 8388608
        AND ${t.windowOffset} + ${t.windowLength} <= 26214400
        AND (${t.windowIndex} = 0 OR ${t.windowLength} > 0)
      ))
      AND (${t.transferBytes} IS NOT NULL OR ${t.windowLength} IS NULL)
      AND (${t.windowLength} IS NULL) = (${t.windowSha256} IS NULL)
      AND (${t.windowSha256} IS NULL OR ${t.windowSha256} ~ '^[a-f0-9]{64}$')
      AND (${t.windowExpiresAt} IS NULL OR ${t.windowExpiresAt} <= ${t.expiresAt})
      AND (${t.transferBytes} IS NULL OR octet_length(${t.transferBytes}) <= 8388608)
      AND (
        (
          ${t.windowState} = 'single'
          AND ${t.attemptId} IS NULL
          AND ${t.windowIndex} = 0
          AND ${t.windowOffset} = 0
          AND ${t.windowLength} IS NULL
          AND ${t.windowSha256} IS NULL
          AND ${t.windowExpiresAt} IS NULL
          AND (
            ${t.transferBytes} IS NULL OR (
              ((${t.request}->>'operation' = 'openRuntimeObjectContent' AND ${t.state} IN ('running', 'done'))
                OR (${t.request}->>'operation' = 'uploadRuntimeObject' AND ${t.state} IN ('queued', 'running')))
              AND octet_length(${t.transferBytes})::text = ${t.request}->'transfer'->>'length'
            ) IS TRUE
          )
          AND (NOT ${t.transferClaimed} OR (
            ${t.state} = 'running'
            AND ((${t.request}->>'operation' = 'openRuntimeObjectContent' AND ${t.transferBytes} IS NULL)
              OR (${t.request}->>'operation' = 'uploadRuntimeObject' AND ${t.transferBytes} IS NOT NULL))
          ) IS TRUE)
        )
        OR (
          ${t.windowState} IN ('awaiting_producer', 'window_ready', 'window_claimed', 'awaiting_final_reply')
          AND ${t.request}->>'operation' = 'uploadRuntimeObject'
          AND ${t.attemptId} IS NOT NULL
          AND (
            (
              ${t.state} IN ('queued', 'running')
              AND (${t.state} = 'running' OR (${t.windowState} = 'window_ready' AND ${t.windowIndex} = 0))
              AND ${t.windowExpiresAt} IS NOT NULL
              AND (
                (${t.windowState} IN ('window_ready', 'window_claimed')
                  AND ${t.transferBytes} IS NOT NULL
                  AND ${t.windowLength} IS NOT NULL
                  AND octet_length(${t.transferBytes}) = ${t.windowLength})
                OR (${t.windowState} IN ('awaiting_producer', 'awaiting_final_reply')
                  AND ${t.transferBytes} IS NULL)
              )
              AND ${t.transferClaimed} = (${t.windowState} = 'window_claimed')
            )
            OR (
              ${t.state} IN ('done', 'failed')
              AND ${t.transferBytes} IS NULL
              AND NOT ${t.transferClaimed}
            )
          )
        )
      )
    ) IS TRUE`),
    shape: check("execution_host_read_relays_shape_ck", sql`(
      ${t.generation} > 0 AND ${t.expiresAt} > ${t.createdAt}
      AND ${t.state} IN ('queued','running','done','failed')
      AND jsonb_typeof(${t.request}) = 'object' AND octet_length(${t.request}::text) <= 4096
      AND ((${t.state} = 'done' AND jsonb_typeof(${t.result}) = 'object'
        AND octet_length(${t.result}::text) <= 2097152)
        OR (${t.state} <> 'done' AND ${t.result} IS NULL))
    ) IS TRUE`),
  }),
);

export const executionHostObservations = pgTable(
  "execution_host_observations",
  {
    hostId: text("host_id").primaryKey().references(() => executionHosts.id, { onDelete: "restrict" }),
    observationId: text("observation_id").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    bootId: text("boot_id"),
    descriptor: jsonb("descriptor").$type<ExecutionHostDescriptor>().notNull(),
    ownerSlots: integer("owner_slots"),
  },
  (t) => ({
    observed: index("execution_host_observations_time_idx").on(t.observedAt, t.hostId),
    limits: check("execution_host_observations_limits_ck", sql`
      jsonb_typeof(${t.descriptor}) = 'object' AND octet_length(${t.descriptor}::text) <= 32768
      AND (${t.ownerSlots} IS NULL OR ${t.ownerSlots} BETWEEN 0 AND 1024)
    `),
  }),
);

export const executionHostInventoryRevision = pgTable(
  "execution_host_inventory_revision",
  {
    id: text("id").primaryKey(),
    revision: bigint("revision", { mode: "bigint" }).notNull().default(sql`0`),
  },
  (t) => ({ singleton: check("execution_host_inventory_revision_singleton_ck", sql`${t.id} = 'singleton' AND ${t.revision} >= 0`) }),
);

export const executionHostProjectOffers = pgTable(
  "execution_host_project_offers",
  {
    hostId: text("host_id").notNull().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    offeredAt: timestamp("offered_at", { withTimezone: true }).notNull(),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  },
  (t) => ({
    id: primaryKey({ columns: [t.hostId, t.projectId, t.revision] }),
    live: uniqueIndex("execution_host_project_offers_current_uq").on(t.hostId, t.projectId)
      .where(sql`${t.withdrawnAt} IS NULL`),
    revision: check("execution_host_project_offers_revision_ck", sql`${t.revision} > 0`),
  }),
);

export const executionHostProjectGrants = pgTable(
  "execution_host_project_grants",
  {
    hostId: text("host_id").notNull().references(() => executionHostEnrollments.hostId, { onDelete: "restrict" }),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    offerRevision: bigint("offer_revision", { mode: "bigint" }),
    approvedByUserId: text("approved_by_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
    approvedAt: timestamp("approved_at", { withTimezone: true }).notNull().defaultNow(),
    repositoryId: text("repository_id").notNull(),
    sourceRevision: text("source_revision").notNull(),
    bindingDigest: text("binding_digest").notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    bindingAckGeneration: bigint("binding_ack_generation", { mode: "bigint" }),
    bindingAckAction: text("binding_ack_action", { enum: ["install", "remove"] }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => ({
    id: primaryKey({ columns: [t.hostId, t.projectId, t.revision] }),
    live: uniqueIndex("execution_host_project_grants_current_uq").on(t.projectId, t.hostId)
      .where(sql`${t.revokedAt} IS NULL`),
    offer: foreignKey({
      name: "execution_host_project_grants_offer_fk",
      columns: [t.hostId, t.projectId, t.offerRevision],
      foreignColumns: [executionHostProjectOffers.hostId, executionHostProjectOffers.projectId, executionHostProjectOffers.revision],
    }).onDelete("restrict"),
    shape: check("execution_host_project_grants_shape_ck", sql`${t.revision} > 0 AND ${t.bindingDigest} ~ '^[a-f0-9]{64}$'`),
    bindingAck: check("execution_host_project_grants_binding_ack_ck", sql`
      (${t.bindingAckGeneration} IS NULL AND ${t.bindingAckAction} IS NULL)
      OR (${t.bindingAckGeneration} IS NOT NULL AND ${t.bindingAckGeneration} > 0
        AND ${t.bindingAckAction} IS NOT NULL AND ${t.bindingAckAction} IN ('install', 'remove'))
    `),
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
    id: primaryKey({ columns: [t.hostId, t.projectId, t.grantRevision, t.runnerId] }),
    grant: foreignKey({
      name: "execution_host_project_readiness_grant_fk",
      columns: [t.hostId, t.projectId, t.grantRevision],
      foreignColumns: [executionHostProjectGrants.hostId, executionHostProjectGrants.projectId, executionHostProjectGrants.revision],
    }).onDelete("cascade"),
    expiry: index("execution_host_project_readiness_selection_idx").on(t.projectId, t.runnerId, t.expiresAt, t.hostId),
    smokeDigest: check("execution_host_project_readiness_smoke_digest_ck",
      sql`${t.runnerSmokeProfileDigest} IS NULL OR ${t.runnerSmokeProfileDigest} ~ '^[a-f0-9]{64}$'`),
    evidence: check("execution_host_project_readiness_evidence_ck", sql`${t.expiresAt} > ${t.checkedAt} AND ${t.effectiveProfileDigest} ~ '^[a-f0-9]{64}$'`),
  }),
);

export const executionHostCompanyOffers = pgTable(
  "execution_host_company_offers",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "restrict" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    offeredByUserId: text("offered_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    offeredAt: timestamp("offered_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    withdrawnAt: timestamp("withdrawn_at", { withTimezone: true }),
  },
  (t) => ({
    id: primaryKey({ columns: [t.hostId, t.companyId, t.revision] }),
    live: uniqueIndex("execution_host_company_offers_current_uq")
      .on(t.hostId, t.companyId)
      .where(sql`${t.withdrawnAt} IS NULL`),
    revision: check(
      "execution_host_company_offers_revision_ck",
      sql`${t.revision} > 0`,
    ),
  }),
);

export const executionHostCompanyGrants = pgTable(
  "execution_host_company_grants",
  {
    hostId: text("host_id")
      .notNull()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "restrict" }),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    offerRevision: bigint("offer_revision", { mode: "bigint" }),
    approvedByUserId: text("approved_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    approvedAt: timestamp("approved_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    bindingDigest: text("binding_digest").notNull(),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    bindingAckGeneration: bigint("binding_ack_generation", { mode: "bigint" }),
    bindingAckAction: text("binding_ack_action", {
      enum: ["install", "remove"],
    }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    revokedByUserId: text("revoked_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
  },
  (t) => ({
    id: primaryKey({ columns: [t.hostId, t.companyId, t.revision] }),
    live: uniqueIndex("execution_host_company_grants_current_uq")
      .on(t.companyId, t.hostId)
      .where(sql`${t.revokedAt} IS NULL`),
    offer: foreignKey({
      name: "execution_host_company_grants_offer_fk",
      columns: [t.hostId, t.companyId, t.offerRevision],
      foreignColumns: [
        executionHostCompanyOffers.hostId,
        executionHostCompanyOffers.companyId,
        executionHostCompanyOffers.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "execution_host_company_grants_shape_ck",
      sql`${t.revision} > 0 AND ${t.bindingDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    bindingAck: check(
      "execution_host_company_grants_binding_ack_ck",
      sql`
      (${t.bindingAckGeneration} IS NULL AND ${t.bindingAckAction} IS NULL)
      OR (${t.bindingAckGeneration} IS NOT NULL AND ${t.bindingAckGeneration} > 0
        AND ${t.bindingAckAction} IS NOT NULL AND ${t.bindingAckAction} IN ('install', 'remove'))
    `,
    ),
    revokedShape: check(
      "execution_host_company_grants_revoked_ck",
      sql`(${t.revokedAt} IS NULL AND ${t.revokedByUserId} IS NULL) OR ${t.revokedAt} IS NOT NULL`,
    ),
  }),
);

export const executionHostCompanyReadiness = pgTable(
  "execution_host_company_readiness",
  {
    hostId: text("host_id").notNull(),
    companyId: text("company_id").notNull(),
    grantRevision: bigint("grant_revision", { mode: "bigint" }).notNull(),
    runnerId: text("runner_id").notNull(),
    runnerSmokeProfileDigest: text("runner_smoke_profile_digest"),
    effectiveProfileDigest: text("effective_profile_digest").notNull(),
    ready: boolean("ready").notNull(),
    reason: text("reason"),
    observedAt: timestamp("observed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    id: primaryKey({
      columns: [t.hostId, t.companyId, t.grantRevision, t.runnerId],
    }),
    grant: foreignKey({
      name: "execution_host_company_readiness_grant_fk",
      columns: [t.hostId, t.companyId, t.grantRevision],
      foreignColumns: [
        executionHostCompanyGrants.hostId,
        executionHostCompanyGrants.companyId,
        executionHostCompanyGrants.revision,
      ],
    }).onDelete("cascade"),
    selectionIdx: index("execution_host_company_readiness_selection_idx").on(
      t.companyId,
      t.runnerId,
      t.observedAt,
      t.hostId,
    ),
    smokeDigest: check(
      "execution_host_company_readiness_smoke_digest_ck",
      sql`${t.runnerSmokeProfileDigest} IS NULL OR ${t.runnerSmokeProfileDigest} ~ '^[a-f0-9]{64}$'`,
    ),
    effectiveDigest: check(
      "execution_host_company_readiness_evidence_ck",
      sql`${t.effectiveProfileDigest} ~ '^[a-f0-9]{64}$'`,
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
    id: primaryKey({ columns: [t.hostId, t.projectId, t.grantRevision, t.runnerId] }),
    grant: foreignKey({
      name: "execution_host_runner_check_locks_grant_fk",
      columns: [t.hostId, t.projectId, t.grantRevision],
      foreignColumns: [executionHostProjectGrants.hostId, executionHostProjectGrants.projectId, executionHostProjectGrants.revision],
    }).onDelete("cascade"),
    evidence: check("execution_host_runner_check_locks_shape_ck", sql`
      ${t.profileDigest} ~ '^[a-f0-9]{64}$'
      AND (${t.inFlightToken} IS NULL) = (${t.inFlightUntil} IS NULL)`),
  }),
);

export const executionHostInteractiveRunnerDemand = pgTable(
  "execution_host_interactive_runner_demand",
  {
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
    runnerId: text("runner_id").notNull().references(() => platformAcpRunners.id, { onDelete: "cascade" }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    id: primaryKey({ columns: [t.projectId, t.runnerId] }),
    runner: index("execution_host_interactive_runner_demand_runner_idx").on(t.runnerId),
  }),
);

export const executionHostLosses = pgTable(
  "execution_host_losses",
  {
    executionHostId: text("execution_host_id")
      .primaryKey()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    hostKey: text("host_key").notNull(),
    observedBootId: text("observed_boot_id").notNull(),
    operatorId: text("operator_id").notNull(),
    isolationEvidenceRef: text("isolation_evidence_ref").notNull(),
    recordedAt: timestamp("recorded_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    evidenceRef: check(
      "execution_host_losses_evidence_ref_check",
      sql`${t.isolationEvidenceRef} ~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{2,159}$'`,
    ),
  }),
);

// ADR-183 D-M0: the host's outbox-pressure record. A row exists exactly while
// the manager believes the host is pressured: written by a health sample with
// `stream.pressured=true` or by an `event_outbox_backpressure` refusal, deleted
// only by a `pressured=false` sample. Its own table, not `execution_hosts`
// columns: the staged upgrade runs the current registrar against the additive
// stage's `execution_hosts`, whose shape must not change after 0133.
export const executionHostPressure = pgTable(
  "execution_host_pressure",
  {
    executionHostId: text("execution_host_id")
      .primaryKey()
      .references(() => executionHosts.id, { onDelete: "cascade" }),
    pressuredSince: timestamp("pressured_since", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    unacknowledgedAtStart: integer("unacknowledged_at_start"),
  },
  (t) => ({
    unacknowledgedAtStartCheck: check(
      "execution_host_pressure_unacknowledged_at_start_check",
      sql`${t.unacknowledgedAtStart} IS NULL OR ${t.unacknowledgedAtStart} >= 0`,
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

export const executionCommands = pgTable(
  "execution_commands",
  {
    // The wire `command.id` — the host's receipt dedup key.
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionAssignmentId: text("execution_assignment_id")
      .notNull()
      .references(() => executionAssignments.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    kind: text("kind", { enum: COMMAND_KINDS }).notNull(),
    targetSessionId: text("target_session_id"),
    // A per-kind ALLOW-list projection written at insert (`redactPayload`):
    // ids, names, adapter/model, counts — never a prompt body, a path, an env
    // value, or an argv/URL secret (E-EH-12).
    payload: jsonb("payload")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    // Private pre-prompt replay source, independent of prompt-owner fields.
    createIntent: jsonb("create_intent").$type<SessionCreateIntent>(),
    // ADR-167 prompt continuation identity. The digest is over canonical
    // unredacted request bytes; payload remains the existing redacted view.
    ownerKind: text("owner_kind", {
      enum: [
        "flow_node_attempt",
        "scratch_message",
        "gate_chat",
        "agent_turn",
        "sync_resolution",
        "librarian_turn",
        "space_discussion_turn",
      ],
    }),
    ownerRef: jsonb("owner_ref").$type<PromptOwnerReference>(),
    logicalOperationKey: text("logical_operation_key"),
    requestSchema: text("request_schema"),
    requestSha256: text("request_sha256"),
    // Private immutable replay source. Never select into browser DTOs or logs.
    requestCanonicalJson: text("request_canonical_json"),
    coordinatorChildLaunchContext: jsonb(
      "coordinator_child_launch_context",
    ).$type<CoordinatorChildLaunchContext>(),
    receiptEvidence: jsonb("receipt_evidence").$type<CommandReceipt>(),
    terminalEventId: text("terminal_event_id").references(
      (): AnyPgColumn => executionEvents.id,
      { onDelete: "restrict" },
    ),
    terminalEvidenceSha256: text("terminal_evidence_sha256"),
    // Written once, by the reducer, in the UPDATE that first sets the digest.
    settledFrom: text("settled_from", { enum: PROMPT_SETTLEMENT_FEEDS }),
    hostSpanVerdict: text("host_span_verdict", { enum: HOST_SPAN_VERDICTS }),
    transportState: text("transport_state", { enum: COMMAND_TRANSPORT_STATES })
      .notNull()
      .default("not_sent"),
    applicationState: text("application_state", {
      enum: COMMAND_APPLICATION_STATES,
    })
      .notNull()
      .default("pending"),
    applicationClaimOwner: text("application_claim_owner"),
    applicationClaimExpiresAt: timestamp("application_claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    applicationAttempts: integer("application_attempts").notNull().default(0),
    applicationNextRetryAt: timestamp("application_next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    applicationError:
      jsonb("application_error").$type<CommandApplicationError>(),
    completionAppliedAt: timestamp("completion_applied_at", {
      withTimezone: true,
      mode: "date",
    }),
    // D6 tombstone marker. Set only after the host durably acknowledged the
    // same retirement, so a NULL here always means the row is still protected
    // evidence — including for the run-deletion guard.
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
    state: text("state", { enum: COMMAND_STATES }).notNull().default("queued"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull(),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }),
    deliveringSince: timestamp("delivering_since", {
      withTimezone: true,
      mode: "date",
    }),
    acceptedAt: timestamp("accepted_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    result: jsonb("result").$type<Record<string, unknown>>(),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    // Startup recovery re-delivers ONLY driverless rows (delete, release).
    driverless: boolean("driverless").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    isolationOwner: unique("isolation_command_owner_uq").on(t.id, t.runId, t.executionAssignmentId, t.executionHostId, t.assignmentEpoch),
    // The recovery pass + deliverer due scan; `loadOpenCommands` mirrors it.
    idxOpen: index("execution_commands_open_idx")
      .on(t.state, t.nextAttemptAt)
      .where(inLiteralList(t.state, OPEN_COMMAND_STATES)),
    idxRunCreated: index("execution_commands_run_created_idx").on(
      t.runId,
      t.createdAt,
    ),
    // The D6 retirement scan's keyset order. Partial on the un-retired
    // terminal rows so a growing tombstone table never slows the scan.
    idxRetirement: index("execution_commands_retirement_idx")
      .on(t.completedAt, t.id)
      .where(
        sql`${t.retiredAt} IS NULL AND ${inLiteralList(t.state, TERMINAL_COMMAND_STATES)}`,
      ),
    // Per-host host-span settlement counts on /admin/execution-host.
    idxHostSpanSettled: index("execution_commands_host_span_settled_idx")
      .on(t.executionHostId, t.completedAt)
      .where(sql`${t.settledFrom} = 'host_span'`),
    uniqCreateOperation: uniqueIndex("execution_commands_create_operation_uq")
      .on(
        t.runId,
        t.executionAssignmentId,
        sql`(${t.createIntent}->>'operationKey')`,
        sql`(${t.createIntent}->>'generation')`,
      )
      .where(sql`${t.createIntent} IS NOT NULL`),
    createIntentCheck: check(
      "execution_commands_create_intent_check",
      sql`${t.createIntent} IS NULL OR (${t.kind} = 'session.create'
        AND jsonb_typeof(${t.createIntent}) = 'object' AND ${t.createIntent}->'version' = '1'::jsonb
        AND jsonb_typeof(${t.createIntent}->'owner') = 'object'
        AND ${t.createIntent}->'owner'->>'variant' IN ('node', 'gate_ai', 'gate_skill', 'agent', 'librarian', 'consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion')
        AND (${t.createIntent} - ARRAY['version','owner','operationKey','generation','supersedesCommandId','sessionFallback','requestCanonicalJson','requestSha256','continuation','isolationIntent']) = '{}'::jsonb
        AND jsonb_typeof(${t.createIntent}->'sessionFallback') = 'boolean'
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' IN ('consensus_verifier', 'consensus_synthesis', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion') THEN
          (${sql.join(
            ADDITIONAL_CREATE_OWNER_SHAPES.map(
              ({ variant, keys, operation }) => {
                const owner = sql`(${t.createIntent}->'owner')`;
                const allowed = sql.raw(
                  `ARRAY[${keys.map((key) => `'${key}'`).join(",")}]::text[]`,
                );
                const fields = keys.map((key) => {
                  const name = sql.raw(`'${key}'`);

                  return ["round", "promptOrdinal"].includes(key)
                    ? sql`CASE WHEN jsonb_typeof(${owner}->${name}) = 'number' THEN (${owner}->>${name})::numeric BETWEEN 0 AND 9007199254740991 AND (${owner}->>${name}) ~ '^[0-9]+$' ELSE false END`
                    : sql`jsonb_typeof(${owner}->${name}) = 'string' AND length(${owner}->>${name}) BETWEEN 1 AND 128`;
                });
                const operationParts = operation.fields.map(
                  (field) => sql`(${owner}->>${sql.raw(`'${field}'`)})`,
                );
                const expectedKey = sql`${sql.raw(`'${operation.prefix}'`)} || ${sql.join(operationParts, sql` || ':' || `)}`;

                return sql`(${owner}->>'variant' = ${sql.raw(`'${variant}'`)} AND ${owner} ?& ${allowed} AND ${owner} - ${allowed} = '{}'::jsonb AND ${sql.join(fields, sql` AND `)} AND ${t.createIntent}->>'operationKey' = ${expectedKey})`;
              },
            ),
            sql` OR `,
          )})
        WHEN ${t.createIntent}->'owner'->>'variant' = 'agent' THEN
          ((${t.createIntent}->'owner') - ARRAY['variant','turnId','promptOrdinal']) = '{}'::jsonb
          AND jsonb_typeof(${t.createIntent}->'owner'->'turnId') = 'string'
          AND length(${t.createIntent}->'owner'->>'turnId') BETWEEN 1 AND 128
          AND (${t.createIntent}->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND ${t.createIntent}->>'operationKey' = 'agent-create:' || (${t.createIntent}->'owner'->>'turnId') || ':' || (${t.createIntent}->'owner'->>'promptOrdinal')
        WHEN ${t.createIntent}->'owner'->>'variant' = 'librarian' THEN
          ((${t.createIntent}->'owner') - ARRAY['variant','turnId','promptOrdinal']) = '{}'::jsonb
          AND jsonb_typeof(${t.createIntent}->'owner'->'turnId') = 'string'
          AND length(${t.createIntent}->'owner'->>'turnId') BETWEEN 1 AND 128
          AND (${t.createIntent}->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND ${t.createIntent}->>'operationKey' = 'librarian-create:' || (${t.createIntent}->'owner'->>'turnId') || ':' || (${t.createIntent}->'owner'->>'promptOrdinal')
        ELSE jsonb_typeof(${t.createIntent}->'owner'->'nodeAttemptId') = 'string'
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' = 'node' THEN
          ((${t.createIntent}->'owner') - ARRAY['variant','nodeAttemptId','promptOrdinal']) = '{}'::jsonb
          AND (${t.createIntent}->'owner'->>'promptOrdinal') ~ '^(0|[1-9][0-9]*)$'
          AND ${t.createIntent}->>'operationKey' = 'flow-create:node:' || (${t.createIntent}->'owner'->>'nodeAttemptId') || ':' || (${t.createIntent}->'owner'->>'promptOrdinal')
        ELSE ((${t.createIntent}->'owner') - ARRAY['variant','nodeAttemptId','gateId','evaluationId']) = '{}'::jsonb
          AND jsonb_typeof(${t.createIntent}->'owner'->'gateId') = 'string'
          AND jsonb_typeof(${t.createIntent}->'owner'->'evaluationId') = 'string'
          AND ${t.createIntent}->>'operationKey' = 'flow-create:' || (${t.createIntent}->'owner'->>'variant') || ':' || (${t.createIntent}->'owner'->>'evaluationId') END END
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' IN ('scratch', 'package_scratch') THEN
          jsonb_typeof(${t.createIntent}->'continuation') = 'object'
          AND ${t.createIntent}->'continuation' ?& ARRAY['version','kind','sourceMessageId','payload']
          AND ((${t.createIntent}->'continuation') - ARRAY['version','kind','sourceMessageId','payload','recoveryState']) = '{}'::jsonb
          AND ${t.createIntent}->'continuation'->'version' = '1'::jsonb
          AND CASE WHEN ${t.createIntent}->'owner'->>'variant' = 'scratch' THEN ${t.createIntent}->'continuation'->>'kind' IN ('initial','recovery') ELSE ${t.createIntent}->'continuation'->>'kind' IN ('package_initial','package_recovery') END
          AND CASE WHEN ${t.createIntent}->'continuation'->>'kind' IN ('recovery','package_recovery') THEN
            jsonb_typeof(${t.createIntent}->'continuation'->'recoveryState') = 'object'
            AND ${t.createIntent}->'continuation'->'recoveryState' ?& ARRAY['status','currentStepId','resumeRequestedAt']
            AND ((${t.createIntent}->'continuation'->'recoveryState') - ARRAY['status','currentStepId','resumeRequestedAt']) = '{}'::jsonb
            AND ${t.createIntent}->'continuation'->'recoveryState'->>'status' IN ('Crashed','NeedsInputIdle')
            AND (${t.createIntent}->'continuation'->'recoveryState'->'currentStepId' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'recoveryState'->'currentStepId') = 'string')
            AND (${t.createIntent}->'continuation'->'recoveryState'->'resumeRequestedAt' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'recoveryState'->'resumeRequestedAt') = 'string')
          ELSE NOT (${t.createIntent}->'continuation' ? 'recoveryState') END
          AND (${t.createIntent}->'continuation'->'sourceMessageId' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'sourceMessageId') = 'string' AND length(${t.createIntent}->'continuation'->>'sourceMessageId') BETWEEN 1 AND 128)
          AND (${t.createIntent}->'continuation'->'payload' = 'null'::jsonb OR jsonb_typeof(${t.createIntent}->'continuation'->'payload') = 'object'
            AND ${t.createIntent}->'continuation'->'payload' ?& ARRAY['stepId','prompt']
            AND ((${t.createIntent}->'continuation'->'payload') - ARRAY['stepId','prompt','contentBlocks','readOnlyTurn','nodeAttemptId']) = '{}'::jsonb
            AND jsonb_typeof(${t.createIntent}->'continuation'->'payload'->'stepId') = 'string'
            AND jsonb_typeof(${t.createIntent}->'continuation'->'payload'->'prompt') = 'string'
            AND length(${t.createIntent}->'continuation'->'payload'->>'prompt') <= 1000000)
        WHEN ${t.createIntent}->'owner'->>'variant' = 'sync_resolver' THEN
          jsonb_typeof(${t.createIntent}->'continuation') = 'object'
          AND ${t.createIntent}->'continuation' ?& ARRAY['version','kind','prompt','runnerTier']
          AND ((${t.createIntent}->'continuation') - ARRAY['version','kind','prompt','runnerTier']) = '{}'::jsonb
          AND ${t.createIntent}->'continuation'->'version' = '1'::jsonb
          AND ${t.createIntent}->'continuation'->>'kind' = 'sync_resolver'
          AND jsonb_typeof(${t.createIntent}->'continuation'->'runnerTier') = 'string'
          AND length(${t.createIntent}->'continuation'->>'runnerTier') BETWEEN 1 AND 128
          AND jsonb_typeof(${t.createIntent}->'continuation'->'prompt') = 'object'
          AND ${t.createIntent}->'continuation'->'prompt' ?& ARRAY['stepId','prompt']
          AND ((${t.createIntent}->'continuation'->'prompt') - ARRAY['stepId','prompt']) = '{}'::jsonb
          AND ${t.createIntent}->'continuation'->'prompt'->>'stepId' = 'sync'
          AND jsonb_typeof(${t.createIntent}->'continuation'->'prompt'->'prompt') = 'string'
          AND length(${t.createIntent}->'continuation'->'prompt'->>'prompt') <= 1000000
        ELSE NOT (${t.createIntent} ? 'continuation') END
        AND length(${t.createIntent}->>'operationKey') BETWEEN 1 AND 256
        AND (${t.createIntent}->>'generation') ~ '^(0|[1-9][0-9]*)$'
        AND (${t.createIntent}->>'generation')::numeric <= 2147483647
        AND ((${t.createIntent}->'generation' = '0'::jsonb AND ${t.createIntent}->'supersedesCommandId' = 'null'::jsonb)
          OR (${t.createIntent}->>'generation')::numeric > 0 AND jsonb_typeof(${t.createIntent}->'supersedesCommandId') = 'string')
        AND ${t.createIntent}->>'requestSha256' = encode(sha256(convert_to(${t.createIntent}->>'requestCanonicalJson', 'UTF8')), 'hex')
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'command'->>'id' = ${t.id}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'command'->>'kind' = ${t.kind}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'fence'->>'runId' = ${t.runId}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'fence'->>'assignmentId' = ${t.executionAssignmentId}
        AND (${t.createIntent}->>'requestCanonicalJson')::jsonb->'fence'->'assignmentEpoch' = to_jsonb(${t.assignmentEpoch})
        AND CASE WHEN ${t.createIntent}->'owner'->>'variant' IN ('agent', 'librarian', 'scratch', 'package_scratch', 'gate_chat', 'sync_resolver', 'flow_resume', 'scratch_resume', 'space_discussion') THEN
          NOT ((${t.createIntent}->>'requestCanonicalJson')::jsonb->'payload' ? 'nodeAttemptId')
        ELSE (${t.createIntent}->>'requestCanonicalJson')::jsonb->'payload'->>'nodeAttemptId' = ${t.createIntent}->'owner'->>'nodeAttemptId' END
      ) IS TRUE`,
    ),
    terminalEvidenceCheck: check(
      "execution_commands_terminal_evidence_check",
      sql`${t.terminalEvidenceSha256} IS NULL OR (${t.terminalEvidenceSha256} ~ '^[a-f0-9]{64}$' AND (${t.terminalEventId} IS NOT NULL OR ${t.settledFrom} IS NOT DISTINCT FROM 'host_span') AND (${t.receiptEvidence} IS NOT NULL OR ${t.retiredAt} IS NOT NULL))`,
    ),
    settledFromCheck: check(
      "execution_commands_settled_from_check",
      sql`${t.settledFrom} IS NULL OR (${inLiteralList(t.settledFrom, PROMPT_SETTLEMENT_FEEDS)} AND ${t.terminalEvidenceSha256} IS NOT NULL)`,
    ),
    hostSpanVerdictCheck: check(
      "execution_commands_host_span_verdict_check",
      sql`${t.hostSpanVerdict} IS NULL OR ${inLiteralList(t.hostSpanVerdict, HOST_SPAN_VERDICTS)}`,
    ),
    receiptEvidenceCheck: check(
      "execution_commands_receipt_evidence_check",
      sql`${t.receiptEvidence} IS NULL OR (jsonb_typeof(${t.receiptEvidence}) = 'object' AND ${t.receiptEvidence}->>'commandId' = ${t.id} AND ${t.receiptEvidence}->>'runId' = ${t.runId} AND ${t.receiptEvidence}->>'kind' = ${t.kind} AND ${t.receiptEvidence}->>'assignmentEpoch' = ${t.assignmentEpoch}::text AND ${t.receiptEvidence}->>'phase' IN ('completed', 'rejected')) IS TRUE`,
    ),
    idxTerminalEvent: index("execution_commands_terminal_event_idx")
      .on(t.terminalEventId)
      .where(sql`${t.terminalEventId} IS NOT NULL`),
    idxAssignment: index("execution_commands_assignment_idx").on(
      t.executionAssignmentId,
    ),
    uniqWorkspaceMaterialization: uniqueIndex(
      "execution_commands_workspace_materialize_uq",
    )
      .on(t.executionAssignmentId)
      .where(sql`${t.kind} = 'workspace.materialize'`),
    idxReconciliation: index("execution_commands_reconciliation_idx")
      .on(t.transportState, t.nextAttemptAt, t.id)
      .where(
        sql`${t.requestSchema} = 'maister.command.request.v2' AND ${t.transportState} IN ('unknown', 'reconciliation_required')`,
      ),
    idxApplication: index("execution_commands_application_idx")
      .on(
        t.applicationState,
        t.applicationNextRetryAt,
        t.applicationClaimExpiresAt,
        t.id,
      )
      .where(
        sql`${t.requestSchema} = 'maister.command.request.v2' AND ${t.kind} = 'session.prompt' AND ${t.applicationState} IN ('pending', 'applying')`,
      ),
    uniqPromptLogicalOperation: uniqueIndex(
      "execution_commands_prompt_logical_operation_uq",
    )
      .on(t.runId, t.logicalOperationKey)
      .where(
        sql`${t.kind} = 'session.prompt' AND ${t.logicalOperationKey} IS NOT NULL`,
      ),
    kindCheck: check(
      "execution_commands_kind_check",
      inLiteralList(t.kind, COMMAND_KINDS),
    ),
    stateCheck: check(
      "execution_commands_state_check",
      inLiteralList(t.state, COMMAND_STATES),
    ),
    terminalShapeCheck: check(
      "execution_commands_terminal_shape_check",
      sql`(${inLiteralList(t.state, TERMINAL_COMMAND_STATES)}) = (${t.completedAt} IS NOT NULL)`,
    ),
    // S2.12 activation. NOT VALID in the migration: it binds every NEW prompt
    // row and every update (the old-writer rejection) while leaving pre-v2
    // history exactly as written, which is what "preserve, never reconstruct"
    // requires.
    promptOwnerRequiredCheck: check(
      "execution_commands_prompt_owner_required",
      sql`${t.kind} <> 'session.prompt' OR ${t.ownerKind} IS NOT NULL`,
    ),
    ownerShapeCheck: check(
      "execution_commands_owner_shape_check",
      sql`(${t.ownerKind} IS NULL AND ${t.ownerRef} IS NULL AND ${t.logicalOperationKey} IS NULL AND ${t.requestSchema} IS NULL AND ${t.requestSha256} IS NULL) OR (${t.ownerKind} IN ('flow_node_attempt', 'scratch_message', 'gate_chat', 'agent_turn', 'sync_resolution', 'librarian_turn', 'space_discussion_turn') AND jsonb_typeof(${t.ownerRef}) = 'object' AND ${t.logicalOperationKey} IS NOT NULL AND ${t.requestSchema} IS NOT NULL AND ${t.requestSha256} ~ '^[a-f0-9]{64}$')`,
    ),
    requestShapeCheck: check(
      "execution_commands_request_v2_check",
      sql`(((${t.requestSchema} IS DISTINCT FROM 'maister.command.request.v2') AND ${t.requestCanonicalJson} IS NULL) OR
        (${t.requestSchema} = 'maister.command.request.v2' AND ${t.kind} = 'session.prompt'
        AND ${t.targetSessionId} IS NOT NULL
        AND ${t.ownerKind} IS NOT NULL AND ${t.ownerRef} IS NOT NULL
        AND length(${t.logicalOperationKey}) BETWEEN 1 AND 256
        AND ((${t.retiredAt} IS NOT NULL AND ${t.requestCanonicalJson} IS NULL AND ${t.requestSha256} ~ '^[a-f0-9]{64}$')
        OR (${t.requestCanonicalJson} IS NOT NULL
        AND ${t.requestSha256} = encode(sha256(convert_to(${t.requestCanonicalJson}, 'UTF8')), 'hex')
        AND (${t.requestCanonicalJson}::jsonb->'requestVersion') = '2'::jsonb
        AND (${t.requestCanonicalJson}::jsonb->'command'->>'id') = ${t.id}
        AND (${t.requestCanonicalJson}::jsonb->'command'->>'kind') = ${t.kind}
        AND (${t.requestCanonicalJson}::jsonb->'fence'->>'runId') = ${t.runId}
        AND (${t.requestCanonicalJson}::jsonb->'fence'->>'assignmentId') = ${t.executionAssignmentId}
        AND (${t.requestCanonicalJson}::jsonb->'fence'->'assignmentEpoch') = to_jsonb(${t.assignmentEpoch})
        AND (${t.requestCanonicalJson}::jsonb->'target'->>'hostSessionId') = ${t.targetSessionId}))
        AND (${t.ownerRef}->>'runId') = ${t.runId}
        AND (${t.ownerRef}->>'assignmentId') = ${t.executionAssignmentId}
        AND (${t.ownerRef}->'assignmentEpoch') = to_jsonb(${t.assignmentEpoch})
        AND (${t.ownerRef}->'version') = '1'::jsonb
        AND (${sql.join(
          PROMPT_OWNER_SHAPES.map(({ kind, variant, keys }) => {
            const allowed = sql.raw(
              `ARRAY[${keys.map((key) => `'${key}'`).join(",")}]::text[]`,
            );
            const fields = keys.map((key) => {
              const name = sql.raw(`'${key}'`);

              if (key === "scopeGeneration") {
                return sql`CASE WHEN jsonb_typeof(${t.ownerRef}->${name}) = 'number' THEN (${t.ownerRef}->>${name})::numeric BETWEEN 1 AND 2147483647 AND (${t.ownerRef}->>${name}) ~ '^[1-9][0-9]*$' ELSE false END`;
              }

              return [
                "version",
                "assignmentEpoch",
                "promptOrdinal",
                "round",
              ].includes(key)
                ? sql`CASE WHEN jsonb_typeof(${t.ownerRef}->${name}) = 'number' THEN (${t.ownerRef}->>${name})::numeric BETWEEN 0 AND 9007199254740991 AND (${t.ownerRef}->>${name}) ~ '^[0-9]+$' ELSE false END`
                : sql`jsonb_typeof(${t.ownerRef}->${name}) = 'string' AND length(${t.ownerRef}->>${name}) BETWEEN 1 AND 128`;
            });

            return sql`(${t.ownerKind} = ${sql.raw(`'${kind}'`)} AND ${t.ownerRef}->>'variant' = ${sql.raw(`'${variant}'`)} AND ${t.ownerRef} ?& ${allowed} AND ${t.ownerRef} - ${allowed} = '{}'::jsonb AND ${sql.join(fields, sql` AND `)}${variant === "resolver" ? sql` AND ${t.ownerRef}->>'expectedPhase' = 'agent_running'` : sql``})`;
          }),
          sql` OR `,
        )}))) IS TRUE`,
    ),
    coordinatorChildContextCheck: check(
      "execution_commands_coordinator_child_context_check",
      sql`${t.coordinatorChildLaunchContext} IS NULL OR (${t.kind}='session.prompt' AND ${t.ownerKind}='flow_node_attempt' AND ${t.ownerRef}->>'variant' IN ('node','permission_resume') AND jsonb_typeof(${t.coordinatorChildLaunchContext})='object' AND ${t.coordinatorChildLaunchContext}->'version'='1'::jsonb AND ${t.coordinatorChildLaunchContext}->>'nodeAttemptId'=${t.ownerRef}->>'nodeAttemptId' AND ${t.coordinatorChildLaunchContext}->'promptOrdinal'=${t.ownerRef}->'promptOrdinal' AND ${t.coordinatorChildLaunchContext}->>'requestSha256'=${t.requestSha256} AND jsonb_typeof(${t.coordinatorChildLaunchContext}->'receipts')='array' AND jsonb_array_length(${t.coordinatorChildLaunchContext}->'receipts') BETWEEN 1 AND 64 AND ${t.coordinatorChildLaunchContext}-ARRAY['version','nodeAttemptId','promptOrdinal','requestSha256','receipts']='{}'::jsonb AND octet_length(${t.coordinatorChildLaunchContext}::text)<=65536) IS TRUE`,
    ),
    transportStateCheck: check(
      "execution_commands_transport_state_check",
      inLiteralList(t.transportState, COMMAND_TRANSPORT_STATES),
    ),
    applicationStateCheck: check(
      "execution_commands_application_state_check",
      inLiteralList(t.applicationState, COMMAND_APPLICATION_STATES),
    ),
    applicationShapeCheck: check(
      "execution_commands_application_shape_check",
      sql`
      (${t.applicationState} = 'applied') = (${t.completionAppliedAt} IS NOT NULL)
      AND (${t.applicationState} = 'applying') = (${t.applicationClaimOwner} IS NOT NULL AND ${t.applicationClaimExpiresAt} IS NOT NULL)
      AND (${t.applicationClaimOwner} IS NULL) = (${t.applicationClaimExpiresAt} IS NULL)
      AND ${t.applicationAttempts} >= 0
      AND (${t.applicationState} != 'poisoned' OR ${t.applicationNextRetryAt} IS NULL)`,
    ),
  }),
);

export const taskLaunchRequestBackfill = pgTable(
  "task_launch_request_backfill",
  {
    id: text("id").primaryKey(),
    afterIntentId: text("after_intent_id"),
    scanned: bigint("scanned", { mode: "bigint" }).notNull().default(sql`0`),
    complete: boolean("complete").notNull().default(false),
    completedAt: timestamp("completed_at", { withTimezone: true }),
  },
  (t) => ({
    singleton: check("task_launch_request_backfill_singleton_ck", sql`${t.id} = 'singleton'`),
    state: check("task_launch_request_backfill_state_ck", sql`${t.scanned} >= 0 AND ${t.complete} = (${t.completedAt} IS NOT NULL)`),
  }),
);

export const taskLaunchRequests = pgTable(
  "task_launch_requests",
  {
    isolationCaptureVersion: smallint("isolation_capture_version"),
    id: text("id").primaryKey(),
    projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "restrict" }),
    taskId: text("task_id").notNull().references(() => tasks.id, { onDelete: "restrict" }),
    principalKind: text("principal_kind", { enum: ["session_user", "project_token", "agent", "system"] }).notNull(),
    principalId: text("principal_id").notNull(),
    operation: text("operation", { enum: ["launch", "retry", "replace"] }).notNull(),
    requestKey: text("request_key").notNull(),
    payloadDigest: text("payload_digest").notNull(),
    state: text("state", { enum: ["pending_source", "accepted", "held", "cancelled", "expired", "replaced"] }).notNull(),
    reservationLane: text("reservation_lane", { enum: ["ordinary", "concurrent"] }).notNull(),
    stateVersion: bigint("state_version", { mode: "bigint" }).notNull(),
    policyVersion: integer("policy_version").notNull(),
    policyKind: text("policy_kind", { enum: ["anyEligible", "pinned"] }),
    policyHostId: text("policy_host_id").references(() => executionHosts.id, { onDelete: "restrict" }),
    requestedAt: timestamp("requested_at", { withTimezone: true }).notNull(),
    sourceDeadline: timestamp("source_deadline", { withTimezone: true }),
    requestWitness: jsonb("request_witness").$type<Record<string, unknown>>(),
    terminalWitness: jsonb("terminal_witness").$type<Record<string, unknown>>(),
    sourceWitness: jsonb("source_witness").$type<Record<string, unknown>>(),
  },
  (t) => ({
    isolationCaptureCheck: check("task_launch_requests_isolation_capture_ck", sql`public.valid_isolation_launch_witness(${t.isolationCaptureVersion}, ${t.requestWitness}->'isolation')`),
    requestIdentity: unique("task_launch_requests_key_uq").on(t.principalKind, t.principalId, t.projectId, t.operation, t.requestKey),
    activeSource: uniqueIndex("task_launch_requests_pending_ordinary_uq").on(t.taskId)
      .where(sql`${t.reservationLane} = 'ordinary' AND ${t.state} IN ('pending_source','held')`),
    dueSource: index("task_launch_requests_source_due_idx").on(t.sourceDeadline, t.id)
      .where(sql`${t.state} = 'pending_source'`),
    terminalReceipt: check("task_launch_requests_terminal_receipt_ck", sql`(
      (${t.terminalWitness} IS NULL AND ${t.state} NOT IN ('cancelled', 'expired', 'replaced'))
      OR (${t.policyVersion} = 2 AND ${t.state} IN ('cancelled', 'expired', 'replaced', 'held')
        AND jsonb_typeof(${t.terminalWitness}) = 'object'
        AND octet_length(${t.terminalWitness}::text) <= 2048
        AND length(${t.terminalWitness}->>'reason') BETWEEN 1 AND 128
        AND ${t.terminalWitness} - ARRAY['reason', 'requestKey', 'actorId', 'successorRequestId'] = '{}'::jsonb)
    ) IS TRUE`),
    verifiedSource: check("task_launch_requests_verified_source_ck", sql`(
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
    ) IS TRUE`),
    policy: check("task_launch_requests_policy_ck", sql`(
      ${t.stateVersion} > 0 AND ${t.payloadDigest} ~ '^[a-f0-9]{64}$'
      AND ${t.state} IN ('pending_source','accepted','held','cancelled','expired','replaced')
      AND ${t.reservationLane} IN ('ordinary','concurrent')
      AND ((${t.policyVersion} = 1 AND ${t.policyKind} IS NULL AND ${t.policyHostId} IS NULL AND ${t.state} = 'accepted')
        OR (${t.policyVersion} = 2 AND ${t.requestWitness} IS NOT NULL
          AND ((${t.policyKind} = 'anyEligible' AND ${t.policyHostId} IS NULL)
            OR (${t.policyKind} = 'pinned' AND ${t.policyHostId} IS NOT NULL))))
      AND (${t.state} <> 'pending_source' OR ${t.sourceDeadline} > ${t.requestedAt})
    ) IS TRUE`),
  }),
);

// A transient source probe never mutates the immutable launch request or its replay receipt.
export const taskLaunchSourceWaits = pgTable("task_launch_source_waits", {
  requestId: text("request_id").primaryKey().references(() => taskLaunchRequests.id, { onDelete: "cascade" }),
  detail: text("detail").notNull(),
  observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
}, (table) => ({
  detailCheck: check("task_launch_source_waits_detail_ck",
    inLiteralList(table.detail, TASK_LAUNCH_HOST_READINESS_DETAILS.filter((detail) => detail !== "ready"))),
}));

export const taskLaunchIntents = pgTable(
  "task_launch_intents",
  {
    isolationCaptureVersion: smallint("isolation_capture_version"),
    id: text("id").primaryKey().references(() => taskLaunchRequests.id, { onDelete: "restrict" }),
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

export type ExecutionHost = typeof executionHosts.$inferSelect;
export type ExecutionAssignment = typeof executionAssignments.$inferSelect;

export const taskLaunchHostReservations = pgTable(
  "task_launch_host_reservations",
  {
    intentId: text("intent_id").primaryKey().references(() => taskLaunchIntents.id, { onDelete: "restrict" }),
    runId: text("run_id").notNull().unique(),
    hostId: text("host_id").notNull().references(() => executionHosts.id, { onDelete: "restrict" }),
    assignmentId: text("assignment_id").unique(),
    pool: text("pool", { enum: ["flow", "agent"] }).notNull(),
    state: text("state", { enum: ["provisional", "transferred", "released"] }).notNull(),
    witness: jsonb("witness").$type<Record<string, unknown>>().notNull(),
    reservedAt: timestamp("reserved_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    owner: foreignKey({
      name: "task_launch_host_reservations_assignment_fk",
      columns: [t.assignmentId, t.runId, t.hostId],
      foreignColumns: [executionAssignments.id, executionAssignments.runId, executionAssignments.executionHostId],
    }).onDelete("restrict"),
    occupancy: index("task_launch_host_reservations_provisional_idx").on(t.hostId, t.pool)
      .where(sql`${t.state} = 'provisional'`),
    transitionShape: check("task_launch_host_reservations_shape_ck", sql`${t.pool} IN ('flow','agent') AND
      ((${t.state} = 'provisional' AND ${t.assignmentId} IS NULL) OR
       (${t.state} = 'transferred' AND ${t.assignmentId} IS NOT NULL) OR ${t.state} = 'released')`),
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

export type ExecutionCommand = typeof executionCommands.$inferSelect;

// Only the original delivery owner can reconstruct these private command bodies.
export const executionCommandRequests = pgTable(
  "execution_command_requests",
  {
    commandId: text("command_id").primaryKey()
      .references(() => executionCommands.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: ["session.steer", "mcp.prepare", "workspace.publication"] }).notNull(),
    requestVersion: integer("request_version").notNull().default(1),
    requestSha256: text("request_sha256").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => ({
    kindCheck: check("execution_command_requests_kind", sql`${t.kind} IN ('session.steer','mcp.prepare','workspace.publication')`),
    versionCheck: check("execution_command_requests_version", sql`${t.requestVersion} >= 1`),
    digestCheck: check("execution_command_requests_digest", sql`${t.requestSha256} ~ '^[a-f0-9]{64}$'`),
    payloadCheck: check("execution_command_requests_payload",
      sql`jsonb_typeof(${t.payload}) = 'object' AND octet_length(${t.payload}::text) <= 1048576`),
  }),
);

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

// M42 (ADR-114): per-(run, session) runner state — the SOLE source of truth for
// a run's runner(s). One row per logical session (`default` / solo / named) for a
// flow run; exactly one `default` row for a scratch/agent run. The run-level
// runner columns (runs.{runner_id, runner_resolution_tier, capability_agent,
// runner_snapshot, acp_session_id}) were dropped in the M42 contract migration
// after every reader moved to this table.
export const runSessions = pgTable(
  "run_sessions",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    sessionName: text("session_name").notNull(),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    runnerResolutionTier: text("runner_resolution_tier", {
      enum: [
        "launchOverride",
        "runDefault",
        "stepTarget",
        // M42 (ADR-114) per-slot binding + unique host auto-match tiers.
        "binding",
        "autoMatch",
        "projectFlowDefault",
        "platformFlowDefault",
        "projectDefault",
        "platformDefault",
        // M34 (ADR-089) standalone agent chain tiers.
        "agentLinkOverride",
        "agentDefault",
        // ADR-141: branch-sync AI-resolver default (projects.sync_runner_id).
        "syncDefault",
        // ADR-185: platform_runtime_settings.librarian_runner_id.
        "librarianDefault",
      ],
    }),
    capabilityAgent: text("capability_agent", { enum: ADAPTER_IDS }),
    runnerSnapshot: jsonb("runner_snapshot").$type<RunnerSnapshot>(),
    acpSessionId: text("acp_session_id"),
    // Audit descriptor of the concrete source that resolved this session's
    // runner (the slot_key for a binding/auto-match, the chain scope for the
    // default chain, or "launch-dialog" for an ephemeral per-run override).
    resolutionSource: text("resolution_source"),
    resolutionWarning: jsonb(
      "resolution_warning",
    ).$type<RunnerResolutionWarning | null>(),
    // ADR-166 (migration 0130): which assignment epoch spawned this session's
    // current process (updated per spawn), and the SUPERVISOR session id —
    // written by the session.create acknowledgement, so it is present from
    // spawn, unlike acp_session_id which lands only after the first prompt.
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    hostSessionId: text("host_session_id"),
    // ADR-185 (migration 0185): the librarian conversation's context_epoch
    // this session's ACP context was created under; session/resume is used
    // only while it still matches.
    librarianContextEpoch: integer("librarian_context_epoch"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRunSession: unique("run_sessions_run_session_uq").on(
      t.runId,
      t.sessionName,
    ),
    idxRunner: index("run_sessions_runner_idx").on(t.runnerId),
    idxHostSession: index("run_sessions_host_session_idx").on(t.hostSessionId),
    idxAssignment: index("run_sessions_assignment_idx").on(
      t.executionAssignmentId,
    ),
  }),
);

export type RunSession = typeof runSessions.$inferSelect;

// Accepted agent input outlives its submitting process and capacity wait.
// Transcript rows remain the canonical ACP projection, not dispatch authority.
export const agentTurns = pgTable(
  "agent_turns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    variant: text("variant", {
      enum: [
        "initial",
        "resume",
        "rework",
        "live_message",
        "persistent_message",
        "consensus_draft",
        // ADR-182: a message injected into the running parent turn. It owns no
        // prompt and is invisible to every owned-turn reader.
        "steer",
      ],
    }).notNull(),
    logicalKey: text("logical_key").notNull(),
    prompt: text("prompt").notNull(),
    parentTurnId: text("parent_turn_id").references(
      (): AnyPgColumn => agentTurns.id,
      { onDelete: "cascade" },
    ),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    state: text("state", {
      enum: ["queued", "claimed", "dispatched", "applied", "superseded"],
    })
      .notNull()
      .default("queued"),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "restrict" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    runSessionId: text("run_session_id").references(() => runSessions.id, {
      onDelete: "restrict",
    }),
    incarnationId: text("incarnation_id").references(
      () => runSessionIncarnations.id,
      { onDelete: "restrict" },
    ),
    commandId: text("command_id").references(() => executionCommands.id, {
      onDelete: "restrict",
    }),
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
    ordinalUnique: unique("agent_turns_run_ordinal_uq").on(t.runId, t.ordinal),
    logicalKeyUnique: unique("agent_turns_run_logical_key_uq").on(
      t.runId,
      t.logicalKey,
    ),
    commandUnique: unique("agent_turns_command_uq").on(t.commandId),
    // ADR-182: a dispatched steer sits beside its dispatched parent.
    activeUnique: uniqueIndex("agent_turns_active_run_uq")
      .on(t.runId)
      .where(
        sql`${t.state} IN ('claimed', 'dispatched') AND ${t.variant} <> 'steer'`,
      ),
    dueIndex: index("agent_turns_due_idx")
      .on(t.state, t.createdAt, t.runId)
      .where(sql`${t.state} IN ('queued', 'claimed', 'dispatched')`),
    sourceCheck: check(
      "agent_turns_source_check",
      sql`${t.ordinal} >= 0
      AND ${t.variant} IN ('initial', 'resume', 'rework', 'live_message', 'persistent_message', 'consensus_draft', 'steer')
      AND length(${t.logicalKey}) BETWEEN 1 AND 256 AND length(${t.prompt}) BETWEEN 1 AND 1000000`,
    ),
    steerParentCheck: check(
      "agent_turns_steer_parent_check",
      sql`(${t.variant} = 'steer') = (${t.parentTurnId} IS NOT NULL)`,
    ),
    stateCheck: check(
      "agent_turns_state_check",
      sql`${t.state} IN ('queued', 'claimed', 'dispatched', 'applied', 'superseded')
      AND ((${t.completedAt} IS NOT NULL) = (${t.state} IN ('applied', 'superseded')))
      AND ((num_nonnulls(${t.executionAssignmentId}, ${t.assignmentEpoch}, ${t.runSessionId}) = 0)
        OR (num_nonnulls(${t.executionAssignmentId}, ${t.assignmentEpoch}, ${t.runSessionId}) = 3 AND ${t.assignmentEpoch} > 0))
      AND num_nonnulls(${t.incarnationId}, ${t.commandId}) IN (0, 2)
      AND (${t.commandId} IS NULL OR ${t.executionAssignmentId} IS NOT NULL)
      AND (${t.state} = 'superseded'
        OR (${t.state} = 'queued' AND ${t.executionAssignmentId} IS NULL AND ${t.commandId} IS NULL)
        OR (${t.state} = 'claimed' AND ${t.executionAssignmentId} IS NOT NULL AND ${t.commandId} IS NULL)
        OR (${t.state} IN ('dispatched', 'applied') AND ${t.executionAssignmentId} IS NOT NULL AND ${t.commandId} IS NOT NULL))`,
    ),
  }),
);

export type AgentTurn = typeof agentTurns.$inferSelect;

// ADR-167 canonical execution event plane. These tables deliberately do not
// reuse domain_events: host stream order and acknowledgement retention are a
// separate protocol concern.
export const executionEventStreams = pgTable(
  "execution_event_streams",
  {
    id: text("id").primaryKey(),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    streamId: text("stream_id").notNull(),
    state: text("state", { enum: ["observed", "active", "closed", "lost"] })
      .notNull()
      .default("observed"),
    lastReceivedSequence: bigint("last_received_sequence", { mode: "bigint" }),
    lastContiguousSequence: bigint("last_contiguous_sequence", {
      mode: "bigint",
    }),
    lastAckConfirmedSequence: bigint("last_ack_confirmed_sequence", {
      mode: "bigint",
    }),
    replayFloorSequence: bigint("replay_floor_sequence", { mode: "bigint" }),
    lastBootId: text("last_boot_id"),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" }),
    firstGapSequence: bigint("first_gap_sequence", { mode: "bigint" }),
    gapDetectedAt: timestamp("gap_detected_at", {
      withTimezone: true,
      mode: "date",
    }),
    gapStatus: text("gap_status", { enum: ["open", "unrecoverable"] }),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    nextRetryAt: timestamp("next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    claimOwner: text("claim_owner"),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    closedAt: timestamp("closed_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    uniqHostStream: unique("execution_event_streams_host_stream_uq").on(
      t.executionHostId,
      t.streamId,
    ),
    uniqActiveHost: uniqueIndex("execution_event_streams_active_host_uq")
      .on(t.executionHostId)
      .where(sql`${t.state} = 'active'`),
    idxRetry: index("execution_event_streams_retry_idx").on(
      t.nextRetryAt,
      t.claimExpiresAt,
    ),
  }),
);

// A host event whose run this manager does not know can never become
// ingestable: `execution_events.run_id` is a real FK, and a run id is never
// created retroactively. Refusing such an event permanently wedged the whole
// stream — the contiguity walk stops at the first missing sequence, so every
// later event of a live run stayed locked behind it. This ledger lets the walk
// step over the sequence while keeping an auditable record of exactly what was
// dropped and why. `run_id` is deliberately plain text: the run it names does
// not exist here, so it cannot carry a foreign key.
export const executionEventSkips = pgTable(
  "execution_event_skips",
  {
    id: text("id").primaryKey(),
    eventStreamId: text("event_stream_id")
      .notNull()
      .references(() => executionEventStreams.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "cascade" }),
    hostSequence: bigint("host_sequence", { mode: "bigint" }).notNull(),
    eventId: text("event_id").notNull(),
    runId: text("run_id"),
    workspaceCommandId: text("workspace_command_id"),
    envelopeSha256: text("envelope_sha256"),
    eventType: text("event_type").notNull(),
    reason: text("reason", {
      enum: ["unknown_run", "payload_unstorable", "workspace_owner_unverified"],
    }).notNull(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    ownerShape: check(
      "execution_event_skips_owner_shape_check",
      sql`(
      (${t.reason} = 'workspace_owner_unverified' AND ${t.runId} IS NULL
        AND ${t.workspaceCommandId} IS NOT NULL AND ${t.envelopeSha256} ~ '^[a-f0-9]{64}$'
        AND ${t.envelopeSha256} IS NOT NULL)
      OR (${t.reason} <> 'workspace_owner_unverified' AND ${t.runId} IS NOT NULL
        AND ${t.workspaceCommandId} IS NULL AND ${t.envelopeSha256} IS NULL)
    )`,
    ),
    uniqStreamSequence: unique(
      "execution_event_skips_stream_sequence_unique",
    ).on(t.eventStreamId, t.hostSequence),
    uniqEvent: unique("execution_event_skips_event_unique").on(t.eventId),
    idxScan: index("execution_event_skips_stream_scan_idx").on(
      t.eventStreamId,
      t.hostSequence,
    ),
  }),
);

export const runSessionIncarnations = pgTable(
  "run_session_incarnations",
  {
    id: text("id").primaryKey(),
    runSessionId: text("run_session_id")
      .notNull()
      .references(() => runSessions.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    hostSessionId: text("host_session_id").notNull(),
    hostBootId: text("host_boot_id"),
    acpSessionId: text("acp_session_id"),
    state: text("state", {
      enum: [
        "created",
        "active",
        "checkpointed",
        "exited",
        "crashed",
        "lost",
        "deleted",
      ],
    }).notNull(),
    contextNodeAttemptId: text("context_node_attempt_id").references(
      (): AnyPgColumn => nodeAttempts.id,
      { onDelete: "set null" },
    ),
    origin: text("origin", { enum: ["native", "legacy_backfill"] }).notNull(),
    // ADR-182: this incarnation's `initialize` steering advertisement. NULL =
    // not observed (pre-contract rows, older hosts) and reads as unsupported.
    steeringSupported: boolean("steering_supported"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    activatedAt: timestamp("activated_at", {
      withTimezone: true,
      mode: "date",
    }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    terminalReason: jsonb("terminal_reason").$type<Record<string, unknown>>(),
  },
  (t) => ({
    isolationOwner: unique("isolation_incarnation_owner_uq").on(t.id, t.runId, t.executionAssignmentId, t.executionHostId, t.assignmentEpoch),
    uniqRunIncarnation: unique(
      "run_session_incarnations_run_incarnation_uq",
    ).on(t.runId, t.id),
    uniqHostSession: unique("run_session_incarnations_host_session_uq").on(
      t.executionHostId,
      t.hostSessionId,
    ),
    uniqActiveRunSession: uniqueIndex(
      "run_session_incarnations_active_run_session_uq",
    )
      .on(t.runSessionId)
      .where(sql`${t.state} IN ('created', 'active', 'checkpointed')`),
    byContextAttempt: index("run_session_incarnations_context_attempt_idx")
      .on(t.runId, t.contextNodeAttemptId, t.createdAt.desc(), t.id.desc())
      .where(sql`${t.contextNodeAttemptId} IS NOT NULL`),
    byCurrentContext: index("run_session_incarnations_current_context_idx").on(
      t.runId,
      sql`(${t.state} IN ('created', 'active', 'checkpointed')) DESC`,
      t.createdAt.desc(),
      t.id.desc(),
    ),
  }),
);

export const executionEvents = pgTable(
  "execution_events",
  {
    id: text("id").primaryKey(),
    source: text("source", {
      enum: ["host", "manager", "legacy_import"],
    }).notNull(),
    sourceKey: text("source_key"),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id").references(
      () => executionHosts.id,
      { onDelete: "restrict" },
    ),
    eventStreamId: text("event_stream_id").references(
      () => executionEventStreams.id,
      { onDelete: "restrict" },
    ),
    hostSequence: bigint("host_sequence", { mode: "bigint" }),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    runSessionIncarnationId: text("run_session_incarnation_id").references(
      () => runSessionIncarnations.id,
      { onDelete: "set null" },
    ),
    hostBootId: text("host_boot_id"),
    hostSessionId: text("host_session_id"),
    envelopeVersion: integer("envelope_version"),
    eventType: text("event_type").notNull(),
    payloadSchema: text("payload_schema").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    payloadSha256: text("payload_sha256"),
    payloadBytes: integer("payload_bytes"),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    runSequence: bigint("run_sequence", { mode: "bigint" }),
    ingestDisposition: text("ingest_disposition", {
      enum: ["pending_gap", "accepted", "stale_epoch", "quarantined"],
    }).notNull(),
    ingestError: jsonb("ingest_error").$type<Record<string, unknown>>(),
  },
  (t) => ({
    uniqHostPosition: uniqueIndex("execution_events_host_position_uq")
      .on(t.eventStreamId, t.hostSequence)
      .where(sql`${t.eventStreamId} IS NOT NULL`),
    uniqSourceKey: uniqueIndex("execution_events_source_run_key_uq")
      .on(t.source, t.runId, t.sourceKey)
      .where(sql`${t.sourceKey} IS NOT NULL`),
    uniqRunSequence: uniqueIndex("execution_events_run_sequence_uq")
      .on(t.runId, t.runSequence)
      .where(sql`${t.runSequence} IS NOT NULL`),
    idxRunSequence: index("execution_events_run_sequence_idx").on(
      t.runId,
      t.runSequence,
    ),
    idxAcceptedUsage: index("execution_events_accepted_usage_run_sequence_idx")
      .on(t.runId, t.runSequence)
      .where(
        sql`${t.eventType} = 'usage.recorded' AND ${t.ingestDisposition} = 'accepted' AND ${t.runSequence} IS NOT NULL`,
      ),
    sourceShapeCheck: check(
      "execution_events_source_shape_check",
      sql`(${t.source} = 'host' AND ${t.eventStreamId} IS NOT NULL AND ${t.hostSequence} IS NOT NULL) OR (${t.source} IN ('manager', 'legacy_import') AND ${t.sourceKey} IS NOT NULL AND ${t.eventStreamId} IS NULL AND ${t.hostSequence} IS NULL)`,
    ),
    protocolBoundsCheck: check(
      "execution_events_protocol_bounds_check",
      sql`(${t.hostSequence} IS NULL OR ${t.hostSequence} >= 0) AND (${t.runSequence} IS NULL OR ${t.runSequence} >= 0) AND (${t.assignmentEpoch} IS NULL OR ${t.assignmentEpoch} >= 1) AND (${t.payloadBytes} IS NULL OR ${t.payloadBytes} BETWEEN 0 AND 1048576) AND (${t.source} <> 'host' OR (${t.executionHostId} IS NOT NULL AND ${t.hostBootId} IS NOT NULL AND (${t.envelopeVersion} = 1 OR (${t.envelopeVersion} = 2 AND ${t.eventType} = 'workspace.command.terminal' AND ${t.payloadSchema} = 'maister.workspace.command.terminal.v1'))))`,
    ),
  }),
);

// ADR-167 D8: manager-owned metadata for host-owned runtime bytes. The private
// host path exists only in supervisor SQLite; the web tier addresses content by
// this opaque ID and derives the host/run binding from this catalog.
export const executionRuntimeObjects = pgTable(
  "execution_runtime_objects",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    executionAssignmentId: text("execution_assignment_id").references(
      () => executionAssignments.id,
      { onDelete: "set null" },
    ),
    assignmentEpoch: integer("assignment_epoch"),
    runSessionIncarnationId: text("run_session_incarnation_id").references(
      () => runSessionIncarnations.id,
      { onDelete: "set null" },
    ),
    kind: text("kind", { enum: RUNTIME_OBJECT_KINDS }).notNull(),
    logicalName: text("logical_name").notNull(),
    mimeType: text("mime_type").notNull(),
    declaredSizeBytes: bigint("declared_size_bytes", { mode: "bigint" }),
    declaredSha256: text("declared_sha256"),
    sizeBytes: bigint("size_bytes", { mode: "bigint" }),
    sha256: text("sha256"),
    generation: integer("generation").notNull(),
    retentionClass: text("retention_class", {
      enum: RUNTIME_OBJECT_RETENTION_CLASSES,
    }).notNull(),
    state: text("state", { enum: RUNTIME_OBJECT_STATES }).notNull(),
    sourceEventId: text("source_event_id").references(
      () => executionEvents.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    sealedAt: timestamp("sealed_at", { withTimezone: true, mode: "date" }),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    deletedAt: timestamp("deleted_at", { withTimezone: true, mode: "date" }),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    // S3.6 (D5): the last reason the retention sweep kept this object — an
    // actionable hold, never an error. Cleared by nothing; overwritten per sweep.
    retentionHold: jsonb("retention_hold").$type<RuntimeObjectRetentionHold>(),
  },
  (t) => ({
    runGeneration: unique("execution_runtime_objects_run_generation_uq").on(t.runId, t.id, t.generation),
    uniqSourceEvent: uniqueIndex("execution_runtime_objects_source_event_uq")
      .on(t.sourceEventId)
      .where(sql`${t.sourceEventId} IS NOT NULL`),
    idxRunState: index("execution_runtime_objects_run_state_idx").on(
      t.runId,
      t.state,
    ),
    idxExpiry: index("execution_runtime_objects_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.expiresAt} IS NOT NULL`),
    // S3.6 (D5): the fair sweep walks candidates in (created_at, id) keyset
    // order so protected rows at the front cannot starve later eligible ones.
    idxRetentionScan: index("execution_runtime_objects_retention_scan_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.state} IN ('available', 'deleting')`),
    idxPendingAttachments: index("execution_runtime_objects_pending_attachments_idx")
      .on(t.createdAt, t.id)
      .where(sql`${t.state} = 'pending' AND ${t.kind} = 'attachment'`),
    idxDiagnosticAvailable: index("execution_runtime_objects_diagnostic_available_idx")
      .on(t.runId)
      .where(sql`${t.kind} = 'diagnostic' AND ${t.state} = 'available'`),
    sizeCheck: check(
      "execution_runtime_objects_size_check",
      sql`${t.sizeBytes} IS NULL OR ${t.sizeBytes} >= 0`,
    ),
    generationCheck: check(
      "execution_runtime_objects_generation_check",
      sql`${t.generation} >= 1`,
    ),
    logicalNameCheck: check(
      "execution_runtime_objects_logical_name_check",
      sql`char_length(${t.logicalName}) BETWEEN 1 AND 255 AND ${t.logicalName} NOT IN ('.', '..') AND ${t.logicalName} !~ '[\\\\/]'`,
    ),
    metadataStateCheck: check(
      "execution_runtime_objects_metadata_state_check",
      sql`((${t.state} = 'pending' OR (${t.state} IN ('deleting', 'deleted') AND ${t.kind} = 'attachment' AND ${t.retentionClass} = 'run' AND ${t.declaredSizeBytes} IS NOT NULL AND ${t.declaredSha256} IS NOT NULL)) AND ${t.sizeBytes} IS NULL AND ${t.sha256} IS NULL AND ${t.sealedAt} IS NULL) OR (${t.state} IN ('pending', 'available', 'deleting', 'missing', 'deleted', 'expired', 'corrupt') AND ${t.sizeBytes} IS NOT NULL AND ${t.sha256} IS NOT NULL AND ${t.sha256} ~ '^[a-f0-9]{64}$' AND ${t.sealedAt} IS NOT NULL)`,
    ),
    declarationCheck: check(
      "execution_runtime_objects_declaration_check",
      sql`(${t.declaredSizeBytes} IS NULL AND ${t.declaredSha256} IS NULL) OR (${t.declaredSizeBytes} IS NOT NULL AND ${t.declaredSizeBytes} >= 0 AND ${t.declaredSha256} IS NOT NULL AND ${t.declaredSha256} ~ '^[a-f0-9]{64}$')`,
    ),
    ephemeralExpiryCheck: check(
      "execution_runtime_objects_ephemeral_expiry_check",
      sql`(${t.retentionClass} = 'ephemeral') = (${t.expiresAt} IS NOT NULL)`,
    ),
  }),
);

// S3.6 (D5): one durable keyset marker for the fair runtime-object retention
// sweep. It advances past protected rows too, so every later eligible object is
// reached; a sweep that examines fewer rows than its page wraps to the start.
export const executionRuntimeObjectRetentionProgress = pgTable(
  "execution_runtime_object_retention_progress",
  {
    id: text("id").primaryKey(),
    cursorCreatedAt: timestamp("cursor_created_at", {
      withTimezone: true,
      mode: "date",
    }),
    cursorId: text("cursor_id"),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    cursorCheck: check(
      "execution_runtime_object_retention_progress_cursor_check",
      sql`(${t.cursorCreatedAt} IS NULL AND ${t.cursorId} IS NULL) OR (${t.cursorCreatedAt} IS NOT NULL AND ${t.cursorId} IS NOT NULL)`,
    ),
  }),
);
export type ExecutionRuntimeObjectRetentionProgress =
  typeof executionRuntimeObjectRetentionProgress.$inferSelect;

export const executionEventConsumers = pgTable(
  "execution_event_consumers",
  {
    consumerName: text("consumer_name").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    lastRunSequence: bigint("last_run_sequence", { mode: "bigint" }),
    maxAvailableSequence: bigint("max_available_sequence", { mode: "bigint" })
      .notNull()
      .default(sql`-1`),
    state: text("state", { enum: ["ready", "retrying", "poisoned"] })
      .notNull()
      .default("ready"),
    attempts: integer("attempts").notNull().default(0),
    nextRetryAt: timestamp("next_retry_at", {
      withTimezone: true,
      mode: "date",
    }),
    poisonEventId: text("poison_event_id").references(
      () => executionEvents.id,
      { onDelete: "set null" },
    ),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    claimOwner: text("claim_owner"),
    claimExpiresAt: timestamp("claim_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    lastServedAt: timestamp("last_served_at", {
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
    primary: primaryKey({ columns: [t.consumerName, t.runId] }),
    idxRetry: index("execution_event_consumers_retry_idx").on(
      t.nextRetryAt,
      t.claimExpiresAt,
    ),
    idxService: index("execution_event_consumers_service_idx")
      .on(t.lastServedAt.asc().nullsFirst(), t.runId, t.consumerName)
      .where(sql`${t.state} <> 'poisoned'`),
    idxDueService: index("execution_event_consumers_due_service_idx")
      .on(t.lastServedAt.asc().nullsFirst(), t.runId, t.consumerName)
      .where(
        sql`${t.state} <> 'poisoned' AND ${t.maxAvailableSequence} > COALESCE(${t.lastRunSequence}, -1)`,
      ),
    chkMaxAvailableSequence: check(
      "execution_event_consumers_max_available_sequence_check",
      sql`${t.maxAvailableSequence} >= -1`,
    ),
    // The service index is partial on `state <> 'poisoned'`, so the operator
    // poison count and its keyset page had no index at all. Complement, in the
    // page's own keyset order.
    idxPoisoned: index("execution_event_consumers_poisoned_idx")
      .on(t.runId, t.consumerName)
      .where(sql`${t.state} = 'poisoned'`),
  }),
);

export const executionProjectionBackfills = pgTable(
  "execution_projection_backfills",
  {
    consumerName: text("consumer_name").primaryKey(),
    afterRunId: text("after_run_id"),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
);

export const executionDataPlaneImports = pgTable(
  "execution_data_plane_imports",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    sourceKind: text("source_kind", {
      enum: [
        "events",
        "transcript",
        "cost",
        "runtime_objects",
        "scratch_session",
      ],
    }).notNull(),
    state: text("state", { enum: ["pending", "complete", "missing", "failed"] })
      .notNull()
      .default("pending"),
    sourceFingerprint: text("source_fingerprint"),
    lastSourcePosition: text("last_source_position"),
    importedCount: integer("imported_count").notNull().default(0),
    lastError: jsonb("last_error").$type<Record<string, unknown>>(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    completedAt: timestamp("completed_at", {
      withTimezone: true,
      mode: "date",
    }),
    attempts: integer("attempts").notNull().default(0),
  },
  (t) => ({
    primary: primaryKey({ columns: [t.runId, t.sourceKind] }),
    // S4.7 / D9 step 10: 0135's five-lane preflight, made permanent. A
    // `complete` record carries its proof or it is not a record.
    completeProofCheck: check(
      "execution_data_plane_imports_complete_proof_check",
      sql`${t.state} <> 'complete' OR (${t.sourceFingerprint} IS NOT NULL AND ${t.lastSourcePosition} IS NOT NULL AND ${t.startedAt} IS NOT NULL AND ${t.completedAt} IS NOT NULL AND ${t.attempts} > 0 AND ${t.lastError} IS NULL)`,
    ),
  }),
);

export const executionEventIngestFailures = pgTable(
  "execution_event_ingest_failures",
  {
    id: text("id").primaryKey(),
    executionHostId: text("execution_host_id")
      .notNull()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    streamId: text("stream_id"),
    eventIdText: text("event_id_text"),
    sequenceText: text("sequence_text"),
    reason: text("reason").notNull(),
    details: jsonb("details").$type<Record<string, unknown>>(),
    encodedBytes: integer("encoded_bytes").notNull().default(0),
    occurrences: integer("occurrences").notNull().default(1),
    firstSeenAt: timestamp("first_seen_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqFailure: unique("execution_event_ingest_failures_identity_uq").on(
      t.executionHostId,
      t.streamId,
      t.eventIdText,
      t.sequenceText,
      t.reason,
    ),
  }),
);

export type ExecutionEvent = typeof executionEvents.$inferSelect;
export type ExecutionEventStream = typeof executionEventStreams.$inferSelect;
export type RunSessionIncarnation = typeof runSessionIncarnations.$inferSelect;
export type ExecutionRuntimeObject =
  typeof executionRuntimeObjects.$inferSelect;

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
  "not_needed" | "ref_created" | "snapshot_created" | "diagnostic_archived" | "legacy_unknown";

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
    retainedFence: bigint("retained_fence", { mode: "number" }).notNull().default(0),
    workspaceGeneration: integer("workspace_generation"),
    workspaceMaterializationGeneration: integer(
      "workspace_materialization_generation",
    ),
    workspaceInputDigest: text("workspace_input_digest"),
    preparationSource: jsonb("preparation_source").$type<Record<string, unknown>>(),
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
    branchDelivery: jsonb("branch_delivery").$type<{
      target: { remote: string; remoteBranch: string } | null;
      error: string | null;
    }>(),
  },
  (t) => ({
    retainedFenceRange: check("workspaces_retained_fence_range", sql`${t.retainedFence} BETWEEN 0 AND 9007199254740991`),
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
    dependencySetupKeys: text("dependency_setup_keys").array().notNull().default(sql`'{}'::text[]`),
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
      .references(() => workspaceInputCaptures.workspaceId, { onDelete: "cascade" }),
    token: uuid("token").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true, mode: "date" }).notNull(),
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
    preCreateIntent: jsonb("pre_create_intent").$type<Record<string, unknown>>(),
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
      .where(sql`${t.launchRequestId} IS NOT NULL AND ${t.projectId} IS NOT NULL`),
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
      foreignColumns: [scratchTurnCheckpoints.runId, scratchTurnCheckpoints.sourceMessageId],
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
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    sourceMessageId: text("source_message_id").notNull().references(() => runMessages.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    checkpointCommit: text("checkpoint_commit").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ name: "scratch_turn_checkpoints_pk", columns: [t.runId, t.sourceMessageId] }),
    ordinal: unique("scratch_turn_checkpoints_run_ordinal_uq").on(t.runId, t.ordinal),
    shape: check("scratch_turn_checkpoints_shape", sql`${t.ordinal} >= 1 AND ${t.checkpointCommit} ~ '^([a-f0-9]{40}|[a-f0-9]{64})$'`),
  }),
);

// Store changed content once per boundary. A later tool update cannot rewrite the prefix of an older turn.
export const scratchCheckpointMessageVersions = pgTable(
  "scratch_checkpoint_message_versions",
  {
    runId: text("run_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    messageId: text("message_id").notNull(),
    role: text("role", { enum: ["user", "assistant", "tool", "system"] }).notNull(),
    content: text("content").notNull(),
    sequence: integer("sequence").notNull(),
    firstOrdinal: integer("first_ordinal").notNull(),
    firstInTurn: boolean("first_in_turn").notNull(),
    messageCreatedAt: timestamp("message_created_at", { withTimezone: true, mode: "date" }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ name: "scratch_checkpoint_message_versions_pk", columns: [t.runId, t.messageId, t.ordinal] }),
    checkpoint: foreignKey({
      name: "scratch_checkpoint_message_versions_checkpoint_fk",
      columns: [t.runId, t.ordinal],
      foreignColumns: [scratchTurnCheckpoints.runId, scratchTurnCheckpoints.ordinal],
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
    sourceProvenance: jsonb("source_provenance")
      .$type<import("@/lib/product-workspace/live-preview-capture").LivePreviewCapture>(),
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
    sourceProvenance: jsonb("source_provenance").$type<Record<string, unknown>>(),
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
      externalTextPreview?: import("../../../runtime/workspace-change-preview").TextPreview;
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
      errorReason?: import("../../../runtime/acp-context-failure").AcpContextFailureReason;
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
      errorReason?: import("../../../runtime/acp-context-failure").AcpContextFailureReason;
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

function humanAnswerAttributionShape(column: AnyPgColumn) {
  return sql`(${column} IS NULL OR (
    jsonb_typeof(${column})='object' AND ${column}->'version'='1'::jsonb
    AND jsonb_typeof(${column}->'ownerUserId')='string'
    AND length(${column}->>'ownerUserId') BETWEEN 1 AND 192
    AND (
      (${column}->>'answeredVia'='session'
        AND ${column}-ARRAY['version','answeredVia','ownerUserId']='{}'::jsonb)
      OR (${column}->>'answeredVia'='personal_token'
        AND jsonb_typeof(${column}->'tokenId')='string' AND length(${column}->>'tokenId') BETWEEN 1 AND 192
        AND jsonb_typeof(${column}->'tokenLabel')='string' AND length(${column}->>'tokenLabel') BETWEEN 1 AND 256
        AND ${column}-ARRAY['version','answeredVia','ownerUserId','tokenId','tokenLabel']='{}'::jsonb)
    )
  )) IS TRUE`;
}

function humanAnswerNoteShape(column: AnyPgColumn) {
  return sql`(${column} IS NULL OR (length(${column}) BETWEEN 1 AND 2000 AND ${column} ~ '[^[:space:]]')) IS TRUE`;
}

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
    closedUndeliveredAt: timestamp("closed_undelivered_at", { withTimezone: true }),
    deliveryAttemptCount: integer("delivery_attempt_count").notNull().default(0),
    deliveryCommandId: text("delivery_command_id"),
    lastDeliveryErrorCode: text("last_delivery_error_code"),
    lastDeliveryErrorReason: text("last_delivery_error_reason"),
    // Retain witnesses after event and Run retention removes the source.
    retriggerEventId: bigint("retrigger_event_id", { mode: "number" }),
    successorRunId: text("successor_run_id"),
    continuationOutcome: text("continuation_outcome", {
      enum: ["pending", "queued", "continued", "refused", "skipped", "terminal"],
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
    scratchQuestionSource: jsonb("scratch_question_source").$type<
      import("@/lib/scratch-runs/structured-ask-contract").ScratchQuestionSource
    >(),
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
    acceptedPair: check("hitl_accepted_pair", sql`(${t.acceptedId} IS NULL) = (${t.answerAcceptedAt} IS NULL)`),
    attempts: check("hitl_delivery_attempts", sql`${t.deliveryAttemptCount} >= 0`),
    continuation: check("hitl_continuation_outcome", sql`${t.continuationOutcome} IN ('pending','queued','continued','refused','skipped','terminal')`),
    deliveryOwner: uniqueIndex("hitl_delivery_command_uq").on(t.deliveryCommandId).where(sql`${t.deliveryCommandId} IS NOT NULL`),
    retrigger: index("hitl_retrigger_event_idx").on(t.retriggerEventId).where(sql`${t.retriggerEventId} IS NOT NULL`),
    successor: index("hitl_successor_run_idx").on(t.successorRunId).where(sql`${t.successorRunId} IS NOT NULL`),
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
  }),
);

export const hitlApiAnswerReceipts = pgTable(
  "hitl_api_answer_receipts",
  {
    hitlRequestId: text("hitl_request_id").primaryKey().references(() => hitlRequests.id, { onDelete: "cascade" }),
    tokenId: text("token_id").notNull(),
    ownerUserId: text("owner_user_id"),
    credentialClass: text("credential_class", { enum: ["P", "U", "S"] }).notNull(),
    acceptedAt: timestamp("accepted_at", { withTimezone: true }).notNull(),
    answerDigest: text("answer_digest").notNull(),
  },
  (t) => ({
    owner: check("hitl_api_answer_owner", sql`(${t.credentialClass} IN ('P','U') AND ${t.ownerUserId} IS NOT NULL)
      OR (${t.credentialClass} = 'S' AND ${t.ownerUserId} IS NULL)`),
    digest: check("hitl_api_answer_digest", sql`${t.answerDigest} ~ '^[a-f0-9]{64}$'`),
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
  packageSkills?: import("@/lib/capabilities/package-delivery").PackageSkillWitness[];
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

// Immutable per-(project, capabilityRefId, resolvedRevision) capability bundle record.
// Mirrors flowRevisions in structure: one row per resolved git revision,
// globally content-addressed, project-scoped (capabilities live per project).
export const capabilityImports = pgTable(
  "capability_imports",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    capabilityRefId: text("capability_ref_id").notNull(),
    source: text("source").notNull(),
    versionTag: text("version_tag").notNull(),
    resolvedRevision: text("resolved_revision").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    manifest: jsonb("manifest").notNull(),
    installedPath: text("installed_path").notNull(),
    setupStatus: text("setup_status", {
      enum: ["not_required", "pending", "done", "failed"],
    })
      .notNull()
      .default("pending"),
    packageStatus: text("package_status", {
      enum: ["Discovered", "Installing", "Installed", "Failed", "Removed"],
    })
      .notNull()
      .default("Installing"),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    // ADR-088: membership in an attached package group (null = standalone).
    packageInstallId: text("package_install_id").references(
      () => packageInstalls.id,
    ),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqProjectRefRevision: unique(
      "capability_imports_project_ref_revision_uq",
    ).on(t.projectId, t.capabilityRefId, t.resolvedRevision),
  }),
);

// --- Package management (ADR-088, migration 0048) ---------------------------
// Platform catalog of package monorepo sources. `discovered` caches the last
// successful refresh ([{name, tags[]}]); failures keep the stale snapshot.
export const packageSources = pgTable("package_sources", {
  id: text("id").primaryKey(),
  // ADR-132: a git URL for kind 'git'; the ABSOLUTE host directory path for
  // kind 'local' (admin-registered, digest-as-version discovery).
  url: text("url").notNull().unique("package_sources_url_uq"),
  kind: text("kind", { enum: ["git", "local"] })
    .notNull()
    .default("git"),
  // ADR-132: per-source publish PR base (git sources only). NULL =
  // auto-detect the remote default branch, fallback "main".
  baseBranch: text("base_branch"),
  enabled: boolean("enabled").notNull().default(true),
  note: text("note"),
  discovered: jsonb("discovered")
    .$type<DiscoveredPackageEntry[]>()
    .notNull()
    .default([]),
  lastCheckedAt: timestamp("last_checked_at", {
    withTimezone: true,
    mode: "date",
  }),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});

export type DiscoveredPackageEntry = {
  name: string;
  // packages/<dir> subdir in the source monorepo (may differ from name).
  dir: string;
  tags: string[];
  // ADR-132: `local-<digest12>` of the package dir's CURRENT bytes — local
  // sources only (digest-as-version; git sources keep tags).
  digestVersionLabel?: string;
};

// Immutable installed package revision (two-phase Installing → Installed).
// `manifest` holds the parsed maister-package.yaml plus the skills/agents
// inventory; `installed_path` is NEVER projected to clients.
export const packageInstalls = pgTable(
  "package_installs",
  {
    id: text("id").primaryKey(),
    sourceUrl: text("source_url").notNull(),
    name: text("name").notNull(),
    versionLabel: text("version_label").notNull(),
    resolvedRevision: text("resolved_revision").notNull(),
    manifest: jsonb("manifest").notNull(),
    manifestDigest: text("manifest_digest").notNull(),
    installedPath: text("installed_path").notNull(),
    packageStatus: text("package_status", {
      enum: ["Discovered", "Installing", "Installed", "Failed", "Removed"],
    })
      .notNull()
      .default("Installing"),
    trustStatus: text("trust_status", {
      enum: ["untrusted", "trusted", "trusted_by_policy"],
    })
      .notNull()
      .default("untrusted"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    // M39 Stream B (ADR-107, migration 0074): the back-edge from a cut install
    // to the centralized local package + working-dir commit it was cut from, so
    // a project's attached cut can detect a newer available cut at launch.
    sourceLocalPackageId: text("source_local_package_id").references(
      (): AnyPgColumn => localPackages.id,
      { onDelete: "set null" },
    ),
    sourceCommitSha: text("source_commit_sha"),
  },
  (t) => ({
    uniqSourceNameRevision: unique("package_installs_source_name_rev_uq").on(
      t.sourceUrl,
      t.name,
      t.resolvedRevision,
    ),
  }),
);

// Per-project package enablement: at most one attached version of a package
// name per project. Group membership rides flows.package_install_id +
// capability_imports.package_install_id (one attach/detach transaction).
export const projectPackageAttachments = pgTable(
  "project_package_attachments",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    packageInstallId: text("package_install_id")
      .notNull()
      .references(() => packageInstalls.id, { onDelete: "restrict" }),
    packageName: text("package_name").notNull(),
    attachedAt: timestamp("attached_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    scopeRevision: integer("scope_revision").notNull().default(1),
  },
  (t) => ({
    projectAttachment: unique("project_package_attachments_owner_id_uq").on(
      t.projectId,
      t.id,
    ),
    uniqProjectPackage: unique(
      "project_package_attachments_project_name_uq",
    ).on(t.projectId, t.packageName),
  }),
);

export const projectDependencyDeclarations = pgTable(
  "project_dependency_declarations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: dependencyKinds }).notNull(),
    logicalId: text("logical_id").notNull(),
    ordinal: integer("ordinal").notNull(),
    generation: integer("generation").notNull().default(1),
    desired: jsonb("desired").$type<ProjectDependencyPin>().notNull(),
    effectiveAttachmentId: text("effective_attachment_id"),
    effectiveRevision: text("effective_revision"),
    effectiveGeneration: integer("effective_generation"),
  },
  (t) => ({
    owner: unique("dependency_head_owner_uq").on(t.projectId, t.id),
    attachmentOwner: foreignKey({
      name: "dependency_attachment_owner_fk",
      columns: [t.projectId, t.effectiveAttachmentId],
      foreignColumns: [
        projectPackageAttachments.projectId,
        projectPackageAttachments.id,
      ],
    }),
    attachment: unique("dependency_effective_attachment_uq").on(
      t.effectiveAttachmentId,
    ),
    flowNamespace: uniqueIndex("dependency_flow_namespace_uq")
      .on(t.projectId, t.logicalId)
      .where(sql`${t.kind} IN ('flow','package')`),
    importNamespace: uniqueIndex("dependency_import_namespace_uq")
      .on(t.projectId, t.logicalId)
      .where(sql`${t.kind} IN ('capability_import','package')`),
    shape: check(
      "dependency_head_shape",
      sql`
      ${t.kind} IN ('package','flow','capability_import') AND length(${t.logicalId}) > 0 AND ${t.ordinal} >= 0 AND ${t.generation} >= 1
      AND jsonb_typeof(${t.desired}) = 'object' AND ${t.desired} ?& ARRAY['source','version']
      AND jsonb_typeof(${t.desired}->'source') = 'string' AND length(${t.desired}->>'source') > 0
      AND jsonb_typeof(${t.desired}->'version') = 'string' AND length(${t.desired}->>'version') > 0
      AND (${t.effectiveGeneration} IS NULL) = (${t.effectiveRevision} IS NULL)
      AND (${t.effectiveGeneration} IS NULL OR ${t.effectiveGeneration} BETWEEN 1 AND ${t.generation})
      AND (${t.effectiveAttachmentId} IS NULL OR (${t.kind} = 'package' AND ${t.effectiveRevision} IS NOT NULL))`,
    ),
  }),
);

export const projectDependencyAttempts = pgTable(
  "project_dependency_attempts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    projectId: text("project_id").notNull(),
    declarationId: text("declaration_id").notNull(),
    generation: integer("generation").notNull(),
    attemptNo: integer("attempt_no").notNull(),
    desired: jsonb("desired").$type<ProjectDependencyPin>().notNull(),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    status: text("status", { enum: dependencyAttemptStatuses })
      .notNull()
      .default("pending"),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
    claimToken: text("claim_token"),
    leaseExpiresAt: timestamp("lease_expires_at", { withTimezone: true }),
    stage: text("stage", { enum: dependencyStages }),
    reason: text("reason"),
    resolvedRevision: text("resolved_revision"),
    memberRef: text("member_ref"),
    retryOfAttemptId: text("retry_of_attempt_id"),
    checkpoint: jsonb("checkpoint")
      .$type<DependencyCheckpoint>()
      .notNull()
      .default({}),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    owner: foreignKey({
      name: "dependency_attempt_owner_fk",
      columns: [t.projectId, t.declarationId],
      foreignColumns: [
        projectDependencyDeclarations.projectId,
        projectDependencyDeclarations.id,
      ],
    }).onDelete("cascade"),
    identity: unique("dependency_attempt_number_uq").on(
      t.declarationId,
      t.generation,
      t.attemptNo,
    ),
    retryOwner: unique("dependency_attempt_owner_generation_uq").on(
      t.declarationId,
      t.generation,
      t.id,
    ),
    retrySource: foreignKey({
      name: "dependency_retry_owner_fk",
      columns: [t.declarationId, t.generation, t.retryOfAttemptId],
      foreignColumns: [t.declarationId, t.generation, t.id],
    }),
    retryReceipt: unique("dependency_retry_receipt_uq").on(t.retryOfAttemptId),
    claim: uniqueIndex("dependency_single_claim_uq")
      .on(t.declarationId)
      .where(sql`${t.status} = 'running'`),
    due: index("dependency_attempt_due_idx")
      .on(t.dueAt, t.projectId)
      .where(sql`${t.status} = 'pending'`),
    expired: index("dependency_attempt_expiry_idx")
      .on(t.leaseExpiresAt)
      .where(sql`${t.status} = 'running'`),
    shape: check(
      "dependency_attempt_shape",
      sql`
      ${t.generation} >= 1 AND ${t.attemptNo} >= 1
      AND ${t.status} IN ('pending','running','failed','succeeded','recovery_required')
      AND (${t.status} = 'running') = (${t.claimToken} IS NOT NULL)
      AND (${t.status} = 'running') = (${t.leaseExpiresAt} IS NOT NULL)
      AND (${t.stage} IS NULL OR ${t.stage} IN ('resolve','install','attach','setup','projection'))
      AND (${t.reason} IS NULL OR length(${t.reason}) BETWEEN 1 AND 512)
      AND (${t.status} NOT IN ('failed','recovery_required') OR (${t.reason} IS NOT NULL AND ${t.stage} IS NOT NULL))
      AND (${t.status} <> 'recovery_required' OR (${t.stage} = 'setup' AND ${t.memberRef} IS NOT NULL AND ${t.resolvedRevision} IS NOT NULL))`,
    ),
  }),
);

// Effective Flow rows and detach decisions commit together with their pending filesystem projections.
export const projectFlowLinkPublications = pgTable(
  "project_flow_link_publications",
  {
    operationId: text("operation_id").notNull(),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    flowRefId: text("flow_ref_id").notNull(),
    workspaceRoot: text("workspace_root"),
    targetKind: text("target_kind", { enum: ["local_path", "host_managed"] }).notNull().default("local_path"),
    parentOperationId: text("parent_operation_id"),
    executionHostId: text("execution_host_id").references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id"),
    hostOperationId: uuid("host_operation_id").references(() => projectHostOperations.id, { onDelete: "restrict" }),
    checkoutGeneration: integer("checkout_generation"),
    projectionRevision: bigint("projection_revision", { mode: "bigint" }).notNull().default(sql`1`),
    action: text("action", { enum: ["publish", "detach"] }),
    pinDigest: text("pin_digest"),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    dueAt: timestamp("due_at", { withTimezone: true }).notNull().defaultNow(),
    reason: text("reason"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.operationId, t.flowRefId] }),
    due: index("project_flow_link_publication_due_idx").on(t.dueAt).where(sql`${t.settledAt} IS NULL`),
    hostOperation: uniqueIndex("flow_link_host_operation").on(t.hostOperationId).where(sql`${t.hostOperationId} IS NOT NULL`),
    target: uniqueIndex("flow_link_projection_revision")
      .on(t.projectId, t.flowRefId, t.executionHostId, t.hostStoreId, t.projectionRevision)
      .where(sql`${t.targetKind} = 'host_managed'`),
    intent: uniqueIndex("flow_link_parent_target")
      .on(t.parentOperationId, t.flowRefId, t.executionHostId, t.hostStoreId)
      .where(sql`${t.targetKind} = 'host_managed'`),
    shape: check("flow_link_projection_scope", sql`(${t.projectionRevision} > 0 AND (
      (${t.targetKind} = 'local_path' AND ${t.workspaceRoot} <> '' AND
        num_nonnulls(${t.executionHostId}, ${t.hostStoreId}, ${t.hostOperationId}, ${t.checkoutGeneration},
          ${t.action}, ${t.pinDigest}, ${t.parentOperationId}, ${t.settledAt}) = 0)
      OR (${t.targetKind} = 'host_managed' AND ${t.workspaceRoot} IS NULL AND
        ${t.executionHostId} IS NOT NULL AND ${t.hostStoreId} <> '' AND ${t.parentOperationId} <> '' AND
        ${t.action} IN ('publish','detach') AND ${t.pinDigest} ~ '^[a-f0-9]{64}$' AND
        ((${t.hostOperationId} IS NULL AND ${t.checkoutGeneration} IS NULL)
          OR (${t.hostOperationId} IS NOT NULL AND ${t.checkoutGeneration} > 0)))
    )) IS TRUE`),
  }),
);

export const projectDependencySetupReceipts = pgTable(
  "project_dependency_setup_receipts",
  {
    materialKey: text("material_key").primaryKey(),
    physicalKey: text("physical_key"),
    executionHostId: text("execution_host_id").references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id"),
    hostOperationId: uuid("host_operation_id").references(() => projectHostOperations.id, { onDelete: "restrict" }),
    installGeneration: integer("install_generation"),
    scriptDigest: text("script_digest"),
    contentWitness: text("content_witness"),
    status: text("status", {
      enum: ["running", "succeeded", "failed"],
    }).notNull(),
    claimToken: text("claim_token").notNull(),
    ownerHost: text("owner_host"),
    ownerPid: integer("owner_pid"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    localResource: uniqueIndex("setup_local_resource").on(t.physicalKey).where(sql`${t.executionHostId} IS NULL`),
    hostResource: uniqueIndex("setup_host_resource")
      .on(t.executionHostId, t.hostStoreId, t.physicalKey)
      .where(sql`${t.executionHostId} IS NOT NULL AND ${t.status} = 'running'`),
    hostOperation: uniqueIndex("setup_host_operation").on(t.hostOperationId).where(sql`${t.hostOperationId} IS NOT NULL`),
    owner: check("dependency_setup_owner", sql`(
      num_nonnulls(${t.executionHostId}, ${t.hostStoreId}, ${t.hostOperationId}, ${t.installGeneration}) = 0
      OR (${t.executionHostId} IS NOT NULL AND ${t.hostStoreId} <> '' AND ${t.hostOperationId} IS NOT NULL
        AND ${t.installGeneration} > 0 AND ${t.physicalKey} ~ '^[a-f0-9]{64}$'
        AND ${t.scriptDigest} ~ '^[a-f0-9]{64}$' AND ${t.contentWitness} ~ '^[a-f0-9]{64}$'
        AND ${t.ownerHost} IS NULL AND ${t.ownerPid} IS NULL)
    ) IS TRUE`),
    shape: check(
      "dependency_setup_shape",
      sql`${t.status} IN ('running','succeeded','failed') AND (${t.ownerPid} IS NULL OR ${t.ownerPid} > 0)`,
    ),
  }),
);

export const projectPackageMcpScopeOverrides = pgTable(
  "project_package_mcp_scope_overrides",
  {
    attachmentId: text("attachment_id")
      .notNull()
      .references(() => projectPackageAttachments.id, { onDelete: "cascade" }),
    refId: text("ref_id").notNull(),
    scope: text("scope", { enum: ["package", "project"] }).notNull(),
  },
  (t) => ({
    identity: primaryKey({ columns: [t.attachmentId, t.refId] }),
    refCheck: check(
      "project_package_mcp_scope_ref_check",
      sql`length(${t.refId}) BETWEEN 1 AND 128 AND ${t.refId} ~ '^[A-Za-z0-9._-]+$' AND ${t.refId} <> '.' AND position('..' IN ${t.refId}) = 0`,
    ),
    validScope: check(
      "project_package_mcp_scope_valid",
      sql`${t.scope} IN ('package', 'project')`,
    ),
  }),
);

// Editable local package (Flow Studio Phase C, Variant B, ADR-096): a
// platform-scoped, git-backed working directory authored/forked artifacts live
// in and `cut version` installs from. `working_dir` is NEVER projected to
// clients. The lock columns mirror runs.keepalive_until for a session edit-lock.
export const localPackages = pgTable(
  "local_packages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    name: text("name").notNull(),
    slug: text("slug").notNull().unique(),
    workingDir: text("working_dir").notNull(),
    status: text("status", { enum: ["active", "archived"] })
      .notNull()
      .default("active"),
    sourceInstallId: text("source_install_id").references(
      () => packageInstalls.id,
      { onDelete: "set null" },
    ),
    sourceRepoUrl: text("source_repo_url"),
    sourceRef: text("source_ref"),
    branchName: text("branch_name"),
    lastCutInstallId: text("last_cut_install_id").references(
      () => packageInstalls.id,
      { onDelete: "set null" },
    ),
    lockedByUserId: text("locked_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    lockedBySession: text("locked_by_session"),
    lockExpiresAt: timestamp("lock_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdBy: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    // M36 (ADR-096): per-project default "virtual" local package for element-level
    // forks. project_id is NULL for named, platform-scoped local packages; a
    // default always names its owning project (CASCADE: a deleted project drops
    // its default). The partial-unique index enforces <=1 default per project.
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    isDefault: boolean("is_default").notNull().default(false),
    // M39 Stream B (ADR-113, migration 0074): the PR-to-source publish result —
    // the stable `maister/<pkg-slug>` branch last pushed and the opened PR URL.
    lastPushedBranch: text("last_pushed_branch"),
    lastPrUrl: text("last_pr_url"),
    // M39 Stream B (ADR-113, migration 0075): publish mutex. A non-null timestamp
    // means a publish of THIS package is in progress; a value older than the mutex
    // TTL is reclaimable so a crashed publish never wedges the package. Set by
    // acquirePublishLock, cleared by releasePublishLock (publish.ts critical section).
    publishingStartedAt: timestamp("publishing_started_at", {
      withTimezone: true,
      mode: "date",
    }),
    // ADR-132 (migration 0097): durable upstream-sync intent. Persisted in a tx
    // BEFORE the first merge disk write; cleared in the SAME tx that advances
    // the fork lineage (source_install_id/source_ref). NULL = no sync in flight;
    // pending + tree state is the single crash-window discriminant.
    syncState: jsonb("sync_state").$type<LocalPackageSyncState | null>(),
    // Canonical Studio Flow creation uses this private, durable operation
    // journal across the DB + filesystem + git boundary. It is never projected
    // to a client; a non-null value blocks concurrent package mutations until
    // recovery deterministically completes or reports a conflict.
    creationState: jsonb(
      "creation_state",
    ).$type<LocalPackageCreationState | null>(),
  },
  (t) => ({
    defaultPerProject: uniqueIndex("local_packages_default_per_project")
      .on(t.projectId)
      .where(sql`${t.isDefault}`),
  }),
);

// ADR-132: the sync_state jsonb contract — {targetInstallId, targetRef,
// conflictedFiles, startedAt(ISO)}. conflictedFiles empty = "syncing";
// non-empty = "conflicted"; the resolve marker scan is the UNION of these
// files' current bytes and the dirty set (the list is a display hint).
export type LocalPackageSyncState = {
  targetInstallId: string;
  targetRef: string;
  conflictedFiles: string[];
  startedAt: string;
};

export type LocalPackageCreationState = {
  operationId: string;
  kind: "create_package_with_flow" | "add_flow";
  phase: "claimed" | "scaffolded" | "git_initialized" | "recovery_required";
  flowId: string;
  manifestHash: string;
  flowHash: string;
  originalManifestHash?: string;
  startedAt: string;
};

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

export type User = typeof users.$inferSelect;
export type LocalPackage = typeof localPackages.$inferSelect;
export type AccountStatus = User["accountStatus"];
export type Account = typeof accounts.$inferSelect;
export type Session = typeof sessions.$inferSelect;
export type VerificationToken = typeof verificationTokens.$inferSelect;
export type ProjectMember = typeof projectMembers.$inferSelect;
export type ProjectRole = ProjectMember["role"];
export type GlobalRole = User["role"];
export type Project = typeof projects.$inferSelect;
export type PlatformAcpRunner = typeof platformAcpRunners.$inferSelect;
export type PlatformRuntimeSettings =
  typeof platformRuntimeSettings.$inferSelect;
export type ProjectFlowRunnerDefault =
  typeof projectFlowRunnerDefaults.$inferSelect;
export type FlowRunnerRemap = typeof flowRunnerRemaps.$inferSelect;
export type Flow = typeof flows.$inferSelect;
export type FlowRevision = typeof flowRevisions.$inferSelect;
export type FlowEnablementState = Flow["enablementState"];
export type FlowTrustStatus = Flow["trustStatus"];
export type FlowPackageStatus = FlowRevision["packageStatus"];
export type FlowSetupStatus = FlowRevision["setupStatus"];
export type FlowRevisionExecTrust = FlowRevision["execTrust"];
export type ProjectFlowRole = typeof projectFlowRoles.$inferSelect;
export type ActorIdentity = typeof actorIdentities.$inferSelect;
export type ActorIdentityKind = ActorIdentity["kind"];
export type Task = typeof tasks.$inferSelect;
export type TaskStatus = Task["status"];
export type TaskStage = Task["stage"];
export type Run = typeof runs.$inferSelect;
export type RunStatus = Run["status"];
export type Workspace = typeof workspaces.$inferSelect;
export type ScratchRun = typeof scratchRuns.$inferSelect;
export type RunMessage = typeof runMessages.$inferSelect;
export type RunMessageInsert = typeof runMessages.$inferInsert;
// Back-compat alias (T-B1b) — historical name kept for scratch importers.
export type ScratchMessage = RunMessage;
export type ScratchAttachment = typeof scratchAttachments.$inferSelect;
export type ScratchCapabilityProfile =
  typeof scratchCapabilityProfiles.$inferSelect;
export type HitlRequest = typeof hitlRequests.$inferSelect;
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
export type Assignment = typeof assignments.$inferSelect;
export type AssignmentStatus = Assignment["status"];
export type AssignmentEvent = typeof assignmentEvents.$inferSelect;
export type CapabilityImport = typeof capabilityImports.$inferSelect;
export type CapabilityImportInsert = typeof capabilityImports.$inferInsert;
export type PackageSource = typeof packageSources.$inferSelect;
export type PackageInstall = typeof packageInstalls.$inferSelect;
export type ProjectPackageAttachment =
  typeof projectPackageAttachments.$inferSelect;

// M16 (ADR-046): project-scoped API tokens (session-managed, sha256 at rest).
// Snake_case JS keys (matching the accounts table pattern) so that column
// accessors (eq(projectTokens.token_hash, ...)) and raw row keys align.
export const projectTokens = pgTable(
  "project_tokens",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    company_id: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    company_run_id: text("company_run_id").references(() => runs.id, {
      onDelete: "cascade",
    }),
    installation_run_id: text("installation_run_id").references(
      (): AnyPgColumn => agentInstallationRunAuthorities.runId,
      { onDelete: "restrict" },
    ),
    name: text("name").notNull(),
    token_kind: text("token_kind", {
      enum: ["project", "user", "agent", "librarian", "space_librarian"],
    })
      .notNull()
      .default("project"),
    owner_user_id: text("owner_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // M34 (ADR-089): per-launch ephemeral agent tokens carry the agent
    // identity; CHECK pairs it with token_kind='agent'.
    agent_id: text("agent_id").references(() => agents.id, {
      onDelete: "cascade",
    }),
    // ADR-186: a librarian token is minted for exactly one librarian turn and
    // revoked when that turn ends.
    librarian_turn_id: text("librarian_turn_id"),
    // ADR-229: a space_librarian token is minted for one scoped discussion turn
    // and revoked when that turn ends.
    space_discussion_turn_id: text("space_discussion_turn_id"),
    // Native coordinator authority is bound to the exact attempt that received this token.
    knowledge_node_attempt_id: text("knowledge_node_attempt_id").references(
      () => nodeAttempts.id,
      { onDelete: "cascade" },
    ),
    prefix: text("prefix").notNull(),
    token_hash: text("token_hash").notNull(),
    scopes: jsonb("scopes").$type<string[]>().notNull().default(["*"]),
    created_by: text("created_by").references(() => users.id, {
      onDelete: "set null",
    }),
    created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    last_used_at: timestamp("last_used_at", {
      withTimezone: true,
      mode: "date",
    }),
    expires_at: timestamp("expires_at", { withTimezone: true, mode: "date" }),
    revoked_at: timestamp("revoked_at", { withTimezone: true, mode: "date" }),
    // Machine INSERT-only opaque binding; retained independently of Run pruning.
    bound_run_id: text("bound_run_id"),
    origin_kind: text("origin_kind", {
      enum: [
        "orchestrator_run",
        "agent_run",
        "product_scratch",
        "scratch_question",
        "scratch_knowledge",
        "scratch_personal_memory",
      ],
    }),
    revocation_reason: text("revocation_reason", {
      enum: ["rotation", "revoked"],
    }),
  },
  (t) => ({
    companyScopeCheck: check(
      "project_tokens_company_scope_check",
      sql`((${t.company_id} IS NULL AND ${t.company_run_id} IS NULL AND ${t.installation_run_id} IS NULL) OR (${t.company_id} IS NOT NULL AND ${t.company_run_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.token_kind}='agent' AND ${t.agent_id} IS NOT NULL AND ${t.name}='agent-run:'||${t.company_run_id} AND ${t.expires_at} IS NOT NULL AND ${t.librarian_turn_id} IS NULL AND jsonb_typeof(${t.scopes})='array' AND (
        (${t.installation_run_id} IS NULL AND ${t.scopes}<@'["knowledge:read","knowledge:propose","assignments:read","assignments:update","assignments:accept","targets:read","targets:logs","targets:restart"]'::jsonb)
        OR (${t.installation_run_id}=${t.company_run_id} AND ${t.knowledge_node_attempt_id} IS NULL AND ${t.bound_run_id} IS NULL AND ${t.origin_kind} IS NULL
          AND ${t.scopes}<@'["projects:read","tasks:read","runs:read","activity:read","observatory:read","memory:read","memory:propose","knowledge:read","knowledge:propose","agent_memory:read","agent_memory:propose"]'::jsonb)
      ))) IS TRUE`,
    ),
    companyLiveRunIndex: uniqueIndex("project_tokens_company_live_run_uq")
      .on(t.company_run_id)
      .where(sql`${t.company_id} IS NOT NULL AND ${t.revoked_at} IS NULL`),
    idxPrefix: index("project_tokens_prefix_idx").on(t.prefix),
    idxProject: index("project_tokens_project_idx").on(t.project_id),
    idxOwner: index("project_tokens_owner_idx").on(t.owner_user_id),
    idxAgent: index("project_tokens_agent_idx").on(t.agent_id),
    idxRunOrigin: index("project_tokens_run_origin_idx")
      .on(t.project_id, t.origin_kind, t.bound_run_id)
      .where(sql`${t.bound_run_id} IS NOT NULL`),
    idxKnowledgeNodeAttempt: index(
      "project_tokens_knowledge_node_attempt_idx",
    ).on(t.knowledge_node_attempt_id),
    knowledgeNodeAttemptCheck: check(
      "project_tokens_knowledge_node_attempt_check",
      sql`${t.knowledge_node_attempt_id} IS NULL OR (${t.token_kind}='project' AND ${t.name} ~ '^orchestrator-run:.+$') OR (${t.company_id} IS NOT NULL AND ${t.company_run_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.token_kind}='agent' AND ${t.name}='agent-run:'||${t.company_run_id})`,
    ),
    idxOwnerCreated: index("project_tokens_owner_created_idx").on(
      t.owner_user_id,
      t.created_at,
    ),
    projectKindProjectCheck: check(
      "project_tokens_project_kind_project_check",
      sql`${t.token_kind} != 'project' OR ${t.project_id} IS NOT NULL`,
    ),
    agentProjectCheck: check(
      "project_tokens_agent_project_check",
      sql`${t.token_kind} != 'agent' OR (${t.agent_id} IS NOT NULL AND ((${t.project_id} IS NOT NULL AND ${t.company_id} IS NULL AND ${t.company_run_id} IS NULL) OR (${t.project_id} IS NULL AND ${t.company_id} IS NOT NULL AND ${t.company_run_id} IS NOT NULL)))`,
    ),
    userOwnerCheck: check(
      "project_tokens_user_owner_check",
      sql`${t.token_kind} != 'user' OR ${t.owner_user_id} IS NOT NULL`,
    ),
    agentKindCheck: check(
      "project_tokens_agent_kind_check",
      sql`(${t.token_kind} = 'agent') = (${t.agent_id} IS NOT NULL)`,
    ),
    kindCheck: check(
      "project_tokens_kind_check",
      sql`${t.token_kind} IN ('project', 'user', 'agent', 'librarian', 'space_librarian')`,
    ),
    originBindingCheck: check(
      "project_tokens_origin_binding_check",
      sql`((${t.origin_kind} IS NULL AND ${t.bound_run_id} IS NULL) OR (
        ${t.bound_run_id} IS NOT NULL AND length(${t.bound_run_id}) > 0
        AND ((${t.project_id} IS NOT NULL AND ((${t.origin_kind} = 'orchestrator_run' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL)
          OR (${t.origin_kind} = 'agent_run' AND ${t.token_kind} = 'agent' AND ${t.agent_id} IS NOT NULL)
          OR (${t.origin_kind} = 'product_scratch' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL
            AND ${t.owner_user_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL
            AND ${t.scopes} IN ('["product_artifact:publish"]'::jsonb, '["product_artifact:publish","run_attachment:publish"]'::jsonb))
          OR (${t.origin_kind} = 'scratch_question' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL
            AND ${t.owner_user_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL
            AND ${t.scopes} = '["hitl:scratch:request"]'::jsonb)
          OR (${t.origin_kind} = 'scratch_knowledge' AND ${t.token_kind} = 'project' AND ${t.agent_id} IS NULL
            AND ${t.owner_user_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL
            AND ${t.scopes} = '["scratch:knowledge:read"]'::jsonb)))
          OR (${t.origin_kind} = 'scratch_personal_memory' AND ${t.project_id} IS NULL
            AND ${t.token_kind} = 'user' AND ${t.agent_id} IS NULL AND ${t.owner_user_id} IS NOT NULL
            AND ${t.expires_at} IS NOT NULL AND ${t.scopes} = '["scratch:personal-memory:read"]'::jsonb)))) IS TRUE`,
    ),
    revocationReasonCheck: check(
      "project_tokens_revocation_reason_check",
      sql`${t.revocation_reason} IS NULL OR (${t.revocation_reason} IN ('rotation','revoked') AND ${t.revoked_at} IS NOT NULL)`,
    ),
    rotationOriginCheck: check(
      "project_tokens_rotation_origin_check",
      sql`(${t.revocation_reason} IS DISTINCT FROM 'rotation' OR (${t.origin_kind} = 'orchestrator_run' AND ${t.bound_run_id} IS NOT NULL AND jsonb_typeof(${t.scopes})='array' AND (${t.scopes} ? 'runs:delegate' OR ${t.scopes} ? '*'))) IS TRUE`,
    ),
    // ADR-186 (migration 0184): the token dies with its turn.
    librarianTurnFk: foreignKey({
      name: "project_tokens_librarian_turn_fk",
      columns: [t.librarian_turn_id],
      foreignColumns: [librarianTurns.id],
    }).onDelete("cascade"),
    // ADR-186: owner-bound, project-less, agent-less, turn-bound, expiring.
    librarianCheck: check(
      "project_tokens_librarian_check",
      sql`${t.token_kind} <> 'librarian' OR (${t.owner_user_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.agent_id} IS NULL AND ${t.librarian_turn_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL)`,
    ),
    idxLibrarianTurn: index("project_tokens_librarian_turn_idx").on(
      t.librarian_turn_id,
    ),
    // ADR-229 (migration 0422): scoped Space Librarian turn token.
    spaceDiscussionTurnFk: foreignKey({
      name: "project_tokens_space_discussion_turn_fk",
      columns: [t.space_discussion_turn_id],
      foreignColumns: [spaceDiscussionTurns.id],
    }).onDelete("cascade"),
    spaceLibrarianCheck: check(
      "project_tokens_space_librarian_check",
      sql`(${t.token_kind} <> 'space_librarian' AND ${t.space_discussion_turn_id} IS NULL) OR (${t.token_kind} = 'space_librarian' AND ${t.owner_user_id} IS NOT NULL AND ${t.project_id} IS NULL AND ${t.agent_id} IS NULL AND ${t.librarian_turn_id} IS NULL AND ${t.space_discussion_turn_id} IS NOT NULL AND ${t.expires_at} IS NOT NULL)`,
    ),
    idxSpaceDiscussionTurn: index(
      "project_tokens_space_discussion_turn_idx",
    ).on(t.space_discussion_turn_id),
  }),
);

// M16 (ADR-046): per-call audit trail for token-authenticated requests.
// Columns use snake_case JS keys (matching the accounts table pattern) so that
// eq(schema.tokenAuditLog.token_id, ...) works in tests and returned row keys
// (which are always SQL column names) align with the JS property names.
export const executionHostRunTokenGrants = pgTable(
  "execution_host_run_token_grants",
  {
    tokenId: text("token_id").primaryKey().references(() => projectTokens.id, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    projectId: text("project_id").notNull(),
    grantRevision: bigint("grant_revision", { mode: "bigint" }).notNull(),
  },
  (t) => ({
    grant: foreignKey({
      name: "execution_host_run_token_grants_grant_fk",
      columns: [t.hostId, t.projectId, t.grantRevision],
      foreignColumns: [
        executionHostProjectGrants.hostId,
        executionHostProjectGrants.projectId,
        executionHostProjectGrants.revision,
      ],
    }),
  }),
);

// ADR-249: retain identity independently of the token and the effect's lifecycle.
export const externalOperations = pgTable(
  "external_operations",
  {
    id: text("id").primaryKey().default(sql`gen_random_uuid()::text`),
    integrationScopeKey: text("integration_scope_key").notNull(),
    operationKind: text("operation_kind").notNull(),
    operationVersion: integer("operation_version").notNull(),
    destinationKey: text("destination_key").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    actorUserId: text("actor_user_id"),
    projectId: text("project_id"),
    sourceProjectId: text("source_project_id"),
    status: text("status", {
      enum: ["admitted", "pending", "succeeded", "refused", "unknown", "expired"],
    }).notNull().default("admitted"),
    nativeReceiptKind: text("native_receipt_kind"),
    nativeReceiptId: text("native_receipt_id"),
    httpStatus: integer("http_status"),
    projection: jsonb("projection").$type<Record<string, unknown>>(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
  },
  (t) => ({
    identity: unique("external_operations_identity").on(
      t.integrationScopeKey, t.operationKind, t.operationVersion, t.destinationKey, t.idempotencyKey,
    ),
    nativeEffect: index("external_operations_native")
      .on(t.nativeReceiptId, t.operationKind)
      .where(sql`${t.nativeReceiptId} IS NOT NULL`),
    expiry: index("external_operations_expiry").on(t.expiresAt, t.id)
      .where(sql`${t.expiresAt} IS NOT NULL`),
    shape: check("external_operations_shape", sql`
      ${t.integrationScopeKey} LIKE 'token:_%' AND ${t.operationVersion}>0
      AND length(${t.operationKind}) BETWEEN 1 AND 256 AND length(${t.destinationKey}) BETWEEN 1 AND 512
      AND ${t.idempotencyKey} ~ '^v1:[0-9a-f]{64}$' AND ${t.requestDigest} ~ '^[0-9a-f]{64}$'
      AND (${t.nativeReceiptKind} IS NULL)=(${t.nativeReceiptId} IS NULL)
      AND (${t.httpStatus} IS NULL OR ${t.httpStatus} BETWEEN 200 AND 599)
      AND (${t.projection} IS NULL OR (jsonb_typeof(${t.projection})='object' AND octet_length(${t.projection}::text)<=4096))
      AND ${t.status} IN ('admitted','pending','succeeded','refused','unknown','expired')
      AND (${t.expiresAt} IS NOT NULL)=(${t.status} IN ('succeeded','refused'))
      AND (${t.status}<>'expired' OR (${t.nativeReceiptId} IS NULL AND ${t.projection} IS NULL AND ${t.httpStatus} IS NULL))
      AND (${t.status}<>'succeeded' OR ${t.nativeReceiptId} IS NOT NULL)`),
  }),
);

// ADR-245 / ADR-247: transient personal Scratch file upload drafts staged over HTTP
// before turn admission. Raw bytes are cleared atomically upon consumption into SID
// scratch_turn_input_bytes or on expiry/failure.
export const externalScratchInputDrafts = pgTable(
  "external_scratch_input_drafts",
  {
    id: text("id").primaryKey().default(sql`gen_random_uuid()::text`),
    tokenId: text("token_id")
      .notNull()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => scratchRuns.runId, {
      onDelete: "cascade",
    }),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    fileName: text("file_name").notNull(),
    safeName: text("safe_name").notNull(),
    mediaType: text("media_type").notNull(),
    declaredSize: integer("declared_size").notNull(),
    declaredSha256: text("declared_sha256").notNull(),
    maxBytesAllowed: integer("max_bytes_allowed").notNull(),
    status: text("status", {
      enum: ["reserved", "staged", "sealed", "expired", "failed"],
    })
      .notNull()
      .default("reserved"),
    inputId: text("input_id").unique(),
    bytes: executionTransferBytes("bytes"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    consumedOperationId: text("consumed_operation_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idemUq: uniqueIndex("external_scratch_input_drafts_idem_uq").on(
      t.tokenId,
      t.projectId,
      t.idempotencyKey,
    ),
    ownerIdx: index("external_scratch_input_drafts_owner_idx").on(
      t.ownerUserId,
      t.projectId,
      t.expiresAt,
    ),
    activeQuotaIdx: index("external_scratch_input_drafts_active_quota_idx")
      .on(t.ownerUserId, t.expiresAt)
      .where(
        sql`${t.consumedAt} IS NULL AND ${t.status} IN ('reserved','staged','sealed')`,
      ),
    expiryIdx: index("external_scratch_input_drafts_expiry_idx")
      .on(t.expiresAt)
      .where(
        sql`${t.consumedAt} IS NULL AND (${t.bytes} IS NOT NULL OR ${t.status} IN ('reserved','staged','sealed'))`,
      ),
    pruneIdx: index("external_scratch_input_drafts_prune_idx")
      .on(t.updatedAt)
      .where(
        sql`${t.bytes} IS NULL AND (${t.status} IN ('expired','failed') OR ${t.consumedAt} IS NOT NULL)`,
      ),
    runIdx: index("external_scratch_input_drafts_run_idx")
      .on(t.runId)
      .where(sql`${t.runId} IS NOT NULL`),
    projectIdx: index("external_scratch_input_drafts_project_idx").on(
      t.projectId,
    ),
    shapeCheck: check(
      "external_scratch_input_drafts_shape_check",
      sql`${t.idempotencyKey} ~ '^v1:[0-9a-f]{64}$' AND ${t.requestDigest} ~ '^[0-9a-f]{64}$' AND ${t.declaredSize} BETWEEN 0 AND 26214400 AND ${t.maxBytesAllowed} BETWEEN 0 AND 26214400 AND ${t.declaredSha256} ~ '^[0-9a-f]{64}$' AND ${t.status} IN ('reserved','staged','sealed','expired','failed') AND (${t.status}<>'sealed' OR ${t.inputId} IS NOT NULL) AND (${t.bytes} IS NULL OR octet_length(${t.bytes}) <= 26214400)`,
    ),
  }),
);

export const executionHostCompanyRunTokenGrants = pgTable(
  "execution_host_company_run_token_grants",
  {
    tokenId: text("token_id")
      .primaryKey()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    hostId: text("host_id").notNull(),
    companyId: text("company_id").notNull(),
    grantRevision: bigint("grant_revision", { mode: "bigint" }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    runIdx: index("execution_host_company_run_token_grants_run_idx").on(
      t.runId,
    ),
    grantIdx: index("execution_host_company_run_token_grants_grant_idx").on(
      t.hostId,
      t.companyId,
      t.grantRevision,
    ),
    grant: foreignKey({
      name: "execution_host_company_run_token_grants_grant_fk",
      columns: [t.hostId, t.companyId, t.grantRevision],
      foreignColumns: [
        executionHostCompanyGrants.hostId,
        executionHostCompanyGrants.companyId,
        executionHostCompanyGrants.revision,
      ],
    }),
  }),
);

export const tokenAuditLog = pgTable(
  "token_audit_log",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    token_id: text("token_id")
      .notNull()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    actor_label: text("actor_label").notNull(),
    scope_used: text("scope_used").notNull(),
    endpoint: text("endpoint").notNull(),
    method: text("method").notNull(),
    result: text("result", { enum: ["ok", "error"] }).notNull(),
    status_code: integer("status_code").notNull(),
    // ADR-186: delegated-authority attribution. A librarian-token request names
    // the human it acted for, the turn that issued it and, for an effect, the
    // librarian operation it settled.
    on_behalf_of_user_id: text("on_behalf_of_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    librarian_turn_id: text("librarian_turn_id"),
    space_discussion_turn_id: text("space_discussion_turn_id").references(
      (): AnyPgColumn => spaceDiscussionTurns.id,
      { onDelete: "set null" },
    ),
    operation_id: text("operation_id"),
    human_answer_target_kind: text("human_answer_target_kind", {
      enum: ["hitl", "task_clarification"],
    }),
    human_answer_target_id: text("human_answer_target_id"),
    human_answer_owner_user_id: text("human_answer_owner_user_id"),
    created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    humanAnswerShape: check(
      "token_audit_human_answer_check",
      sql`((
        ${t.human_answer_target_kind} IS NULL AND ${t.human_answer_target_id} IS NULL AND ${t.human_answer_owner_user_id} IS NULL
      ) OR (
        ${t.human_answer_target_kind} IN ('hitl','task_clarification')
        AND length(${t.human_answer_target_id}) BETWEEN 1 AND 192
        AND length(${t.human_answer_owner_user_id}) BETWEEN 1 AND 192
      )) IS TRUE`,
    ),
    idxToken: index("token_audit_token_idx").on(t.token_id),
    idxLibrarianTurn: index("token_audit_librarian_turn_idx").on(
      t.librarian_turn_id,
    ),
    idxSpaceDiscussionTurn: index("token_audit_space_discussion_turn_idx").on(
      t.space_discussion_turn_id,
    ),
    idxProjectCreated: index("token_audit_project_created_idx").on(
      t.project_id,
      t.created_at,
    ),
  }),
);

// ADR-168: append-only lifecycle trail for MANAGED tokens — issuance, each
// post-issuance field edit, and revocation. One row per CHANGED field, written
// in the same transaction as the project_tokens INSERT/UPDATE that caused it.
// Non-managed tokens (token_kind='agent', and the run-bound `orchestrator-run:`
// / `agent-run:` names minted by lib/agents/tokens.ts) are NEVER in this table;
// recordTokenLifecycleEvent refuses them so no call site can forget the rule.
// before/after carry ONLY the one changed field — never token_hash, prefix, or
// the plaintext secret.
export const tokenLifecycleEvents = pgTable(
  "token_lifecycle_events",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    token_id: text("token_id")
      .notNull()
      .references(() => projectTokens.id, { onDelete: "cascade" }),
    project_id: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    event: text("event", {
      enum: [
        "issued",
        "scopes_changed",
        "renamed",
        "expiry_changed",
        "revoked",
      ],
    }).notNull(),
    actor_user_id: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    // Survives actor_user_id being nulled by a user deletion, so a departed
    // admin's edits stay attributable.
    actor_label: text("actor_label").notNull(),
    before: jsonb("before"),
    after: jsonb("after"),
    created_at: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTokenCreated: index("token_lifecycle_token_created_idx").on(
      t.token_id,
      t.created_at,
    ),
    idxProjectCreated: index("token_lifecycle_project_created_idx").on(
      t.project_id,
      t.created_at,
    ),
  }),
);

export type ProjectToken = typeof projectTokens.$inferSelect;
export type ProjectTokenInsert = typeof projectTokens.$inferInsert;
export type TokenAuditLogRow = typeof tokenAuditLog.$inferSelect;
export type TokenAuditLogInsert = typeof tokenAuditLog.$inferInsert;
export type TokenLifecycleEventRow = typeof tokenLifecycleEvents.$inferSelect;
export type TokenLifecycleEventInsert =
  typeof tokenLifecycleEvents.$inferInsert;

// Outbound webhooks (ADR-077). Transactional-outbox capture + singleton-drainer
// fanout/delivery. Secrets are NEVER stored: signing_secret_ref and header values
// are `env:NAME` references resolved server-side, never plaintext.
// The event-type union lives in `lib/webhooks/taxonomy.ts`, which is the single
// source of truth every emitter and the drainer import. A second copy here went
// 10 entries stale before anyone noticed, so it is deliberately not restored.
export type WebhookErrorKind = "timeout" | "network" | "http" | "config";

export const webhookSubscriptions = pgTable(
  "webhook_subscriptions",
  {
    id: text("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    /**
     * ADR-173: the SECOND, independent scope axis. `NULL`
     * means "not owned by a person" — a project or platform subscription. A
     * non-null owner makes the row user-scoped, and a user-scoped subscription
     * never matches a project event (see `subscriptionMatches`).
     */
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    name: text("name").notNull(),
    url: text("url").notNull(),
    method: text("method", { enum: ["POST", "PUT"] })
      .notNull()
      .default("POST"),
    headers: jsonb("headers")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    eventTypes: jsonb("event_types").$type<string[]>().notNull(),
    signingSecretRef: text("signing_secret_ref").notNull(),
    secondarySigningSecretRef: text("secondary_signing_secret_ref"),
    purpose: text("purpose", { enum: ["attention", "reference"] }),
    destinationRevision: integer("destination_revision").notNull().default(1),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revisionCheck: check(
      "webhook_subscriptions_revision_check",
      sql`${t.destinationRevision} >= 1`,
    ),
    purposeCheck: check(
      "webhook_subscriptions_purpose_check",
      sql`${t.purpose} IS NULL OR
      (${t.ownerUserId} IS NOT NULL AND ${t.projectId} IS NULL AND ${t.purpose} IN ('attention','reference'))`,
    ),
    idxProject: index("webhook_subscriptions_project_idx").on(t.projectId),
    idxOwner: index("webhook_subscriptions_owner_idx").on(t.ownerUserId),
  }),
);
export type WebhookSubscription = typeof webhookSubscriptions.$inferSelect;
export type WebhookSubscriptionInsert =
  typeof webhookSubscriptions.$inferInsert;

// Transactional outbox: rows captured at emit; fanout_at IS NULL is the entire
// fanout cursor. `payload` is the frozen envelope, built at fanout.
export const webhookEvents = pgTable(
  "webhook_events",
  {
    id: text("id").primaryKey(),
    /**
     * NULLABLE since the ADR-173 widening: a user-scoped `attention.*`
     * event has no project and no run. Every reader of these two columns is
     * enumerated in ADR-173 D2 and covered by `IT-NTF-02` — a reader that
     * structurally cannot see a NULL row is the defect shape.
     */
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    type: text("type").notNull(),
    data: jsonb("data").$type<Record<string, unknown>>().notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    fanoutAt: timestamp("fanout_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxPendingFanout: index("webhook_events_pending_fanout_idx")
      .on(t.createdAt)
      .where(sql`${t.fanoutAt} IS NULL`),
    idxNeedsInputAttention: index("webhook_events_needs_input_attention_idx")
      .on(t.projectId, t.occurredAt)
      .where(sql`${t.type} = 'run.needs_input'`),
    // IDX-09 (migration 0410): bounded prune pass over fanned-out events.
    idxFanoutPrune: index("webhook_events_fanout_prune_idx")
      .on(t.fanoutAt)
      .where(sql`${t.fanoutAt} IS NOT NULL`),
  }),
);
export type WebhookEvent = typeof webhookEvents.$inferSelect;
export type WebhookEventInsert = typeof webhookEvents.$inferInsert;

export const webhookDeliveries = pgTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    eventId: text("event_id")
      .notNull()
      .references(() => webhookEvents.id, { onDelete: "cascade" }),
    /**
     * NULLABLE since the ADR-173 widening: a `web_push` delivery targets a
     * browser endpoint, not an HTTP subscription. Exactly one of
     * `subscription_id` / `push_subscription_id` is set, enforced by
     * `webhook_deliveries_one_target`.
     */
    subscriptionId: text("subscription_id").references(
      () => webhookSubscriptions.id,
      { onDelete: "cascade" },
    ),
    /**
     * The push endpoint this delivery targets. `ON DELETE CASCADE` is the other
     * half of `NTF-05`: a `410 Gone` deletes the endpoint, and its attempt rows
     * go with it rather than dangling.
     */
    pushSubscriptionId: text("push_subscription_id").references(
      () => pushSubscriptions.id,
      { onDelete: "cascade" },
    ),
    targetDestinationRevision: integer("target_destination_revision"),
    targetIntentRevision: integer("target_intent_revision"),
    connectionId: text("connection_id"),
    specialistDeliveryId: text("specialist_delivery_id").references(
      () => specialistDeliveryReceipts.id,
      { onDelete: "restrict" },
    ),
    status: text("status", { enum: ["pending", "delivered", "dead"] })
      .notNull()
      .default("pending"),
    attemptCount: integer("attempt_count").notNull().default(0),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
      mode: "date",
    }),
    idempotencyKey: text("idempotency_key").notNull(),
    lastHttpStatus: integer("last_http_status"),
    lastErrorKind: text("last_error_kind", {
      enum: ["timeout", "network", "http", "config"],
    }),
    lastErrorMessage: text("last_error_message"),
    deliveredAt: timestamp("delivered_at", {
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
    // Exactly one target. A row with both would be delivered twice; a row with
    // neither has nowhere to go and would be claimed forever by the drain pass.
    oneTarget: check(
      "webhook_deliveries_one_target",
      sql`num_nonnulls(${t.subscriptionId},${t.pushSubscriptionId},${t.specialistDeliveryId})=1`,
    ),
    snapshotCheck: check(
      "webhook_deliveries_snapshot_check",
      sql`num_nonnulls(${t.targetDestinationRevision},${t.targetIntentRevision},${t.connectionId}) = 0 OR
      (${t.subscriptionId} IS NOT NULL AND ${t.connectionId} IS NOT NULL AND ${t.targetDestinationRevision} IS NOT NULL AND ${t.targetIntentRevision} IS NOT NULL AND ${t.targetDestinationRevision}>=1 AND ${t.targetIntentRevision}>=1)`,
    ),
    uniqSpecialistTarget: unique("webhook_deliveries_specialist_target_uq").on(
      t.specialistDeliveryId,
    ),
    uniqSubscriptionEvent: uniqueIndex("webhook_deliveries_sub_event_uq").on(
      t.subscriptionId,
      t.eventId,
    ),
    uniqPushEvent: uniqueIndex("webhook_deliveries_push_event_uq").on(
      t.pushSubscriptionId,
      t.eventId,
    ),
    idxDue: index("webhook_deliveries_due_idx")
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
    idxSubscriptionLog: index("webhook_deliveries_subscription_log_idx").on(
      t.subscriptionId,
      t.createdAt.desc(),
    ),
    // IDX-07 & IDX-08 (migration 0410): prune NOT EXISTS / cascade probe and
    // settled-delivery scans (attention stream, activity feed).
    idxEvent: index("webhook_deliveries_event_idx").on(t.eventId),
    idxSettledUpdated: index("webhook_deliveries_settled_updated_idx")
      .on(t.updatedAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(sql`${t.status} IN ('delivered', 'dead')`),
  }),
);
export type WebhookDelivery = typeof webhookDeliveries.$inferSelect;
export type WebhookDeliveryInsert = typeof webhookDeliveries.$inferInsert;

export const webhookDeliveryAttempts = pgTable(
  "webhook_delivery_attempts",
  {
    id: text("id").primaryKey(),
    deliveryId: text("delivery_id")
      .notNull()
      .references(() => webhookDeliveries.id, { onDelete: "cascade" }),
    attemptNo: integer("attempt_no").notNull(),
    requestedAt: timestamp("requested_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    durationMs: integer("duration_ms").notNull(),
    httpStatus: integer("http_status"),
    errorKind: text("error_kind", {
      enum: ["timeout", "network", "http", "config"],
    }),
    errorDetail: text("error_detail"),
    responseSnippet: text("response_snippet"),
  },
  (t) => ({
    uniqDeliveryAttempt: uniqueIndex(
      "webhook_delivery_attempts_delivery_attempt_uq",
    ).on(t.deliveryId, t.attemptNo),
    idxDelivery: index("webhook_delivery_attempts_delivery_idx").on(
      t.deliveryId,
    ),
  }),
);
export type WebhookDeliveryAttempt =
  typeof webhookDeliveryAttempts.$inferSelect;
export type WebhookDeliveryAttemptInsert =
  typeof webhookDeliveryAttempts.$inferInsert;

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
      sql`${t.eventKind} in ('task_created', 'comment_added', 'task_mentioned', 'relation_added', 'relation_removed', 'run_launched', 'triage_set', 'triage_requeued', 'agent_quarantined', 'experiment_concluded', 'run_pr_merged', 'evaluation_decided', 'agent_summon_suppressed', 'statement_accepted', 'clarification_requested', 'clarification_answered', 'clarification_cancelled', 'task_completed', 'delivery_completion_not_applied', 'source_detached', 'backlog_admitted')`,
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

// Domain-event outbox (ADR-086): append-only fact log + per-consumer cursor
// rows — the shared trigger bus. Emission rides the domain write's transaction
// (`emitDomainEvent`, CAS-winner path only). Dispatch reads are PK-range scans
// gated by the xid8 commit horizon (`tx_id < pg_snapshot_xmin(...)`) so a
// late-committing lower id is never skipped. No UPDATE/DELETE app paths; no
// pruning in this stage (a future prune must honor min(cursor_event_id)).
const xid8 = customType<{ data: string }>({
  dataType() {
    return "xid8";
  },
});

export const domainEvents = pgTable(
  "domain_events",
  {
    id: bigint("id", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    kind: text("kind", { enum: DOMAIN_EVENT_KINDS }).notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "cascade",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    actorType: text("actor_type", { enum: ["user", "system", "agent"] }),
    actorId: text("actor_id"),
    assignmentResult:
      jsonb("assignment_result").$type<AssignmentResultWitness>(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    occurredAt: timestamp("occurred_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    txId: xid8("tx_id")
      .notNull()
      .default(sql`pg_current_xact_id()`),
  },
  (t) => ({
    kindCheck: check(
      "domain_events_kind_check",
      sql`${t.kind} in ('knowledge.record_changed', 'specialist.assignment_changed', 'agent.activity_changed', 'agent.incident_changed', 'task.qualification_changed', 'task.launch_changed', 'task.created', 'task.comment_added', 'task.triage_requeued', 'task.clarification_requested', 'task.clarification_answered', 'task.clarification_cancelled', 'run.done', 'run.failed', 'run.crashed', 'run.abandoned', 'run.review', 'run.review_opened', 'run.needs_input', 'run.escalated', 'run.rework_claimed', 'run.rework_returned', 'gate.failed', 'run.operational_attention_acknowledged', 'run.operational_cleanup_changed', 'run.pr_merged', 'run.wait_registered', 'run.wait_delivery_recorded', 'run.wait_resolved', 'run.wait_closed', 'run.workspace_head_changed', 'run.publication_observed', 'run.ci_observed', 'run.pr_observed', 'run.autonomous_decision')`,
    ),
    ownerCheck: check(
      "domain_events_owner_check",
      sql`(${t.projectId} IS NULL) <> (${t.companyId} IS NULL)`,
    ),
    companyKindCheck: check(
      "domain_events_company_kind_check",
      sql`(${t.companyId} IS NULL OR (${t.taskId} IS NULL AND ((${t.kind} IN ('knowledge.record_changed','specialist.assignment_changed') AND ${t.runId} IS NULL) OR (${t.kind} IN ('run.done','run.failed','run.crashed','run.abandoned','run.needs_input','run.escalated','run.operational_attention_acknowledged','run.operational_cleanup_changed') AND ${t.runId} IS NOT NULL)))) IS TRUE`,
    ),
    specialistAssignmentIdx: index("domain_events_specialist_assignment_idx")
      .on(sql`(${t.payload}->>'assignmentId')`, t.id)
      .where(sql`${t.kind}='specialist.assignment_changed'`),
    companyKindIdIdx: index("domain_events_company_kind_id_idx")
      .on(t.companyId, t.kind, t.id)
      .where(sql`${t.companyId} IS NOT NULL`),
    projectSequenceIdx: index("domain_events_project_sequence_idx")
      .on(t.projectId, t.id)
      .where(sql`${t.projectId} IS NOT NULL`),
    waitCommentIdx: index("domain_events_wait_comment_idx")
      .on(t.projectId, t.taskId, t.occurredAt, t.id)
      .where(sql`${t.kind} = 'task.comment_added'`),
    waitRunSettleIdx: index("domain_events_wait_run_settle_idx")
      .on(t.projectId, t.runId, t.occurredAt, t.id)
      .where(
        sql`${t.kind} IN ('run.done','run.failed','run.review','run.review_opened','run.crashed','run.abandoned')`,
      ),
    actorTypeCheck: check(
      "domain_events_actor_type_check",
      sql`${t.actorType} in ('user', 'system', 'agent')`,
    ),
    // M43 read models resolve cut-over history by run and stale C2 claims by
    // task. Keep their JSONB predicates bounded without imposing a broad GIN
    // index on the append-only event log.
    m43CutoverRunOccurredIdx: index(
      "domain_events_m43_cutover_run_occurred_idx",
    )
      .on(t.runId, t.occurredAt)
      .where(
        sql`${t.kind} = 'run.failed' AND ${t.payload}->>'reason' = 'legacy_steps_engine_3_cutover' AND ${t.payload}->>'source' = 'upgrade_cutover'`,
      ),
    m43CutoverTaskOccurredIdx: index(
      "domain_events_m43_cutover_task_occurred_idx",
    )
      .on(t.taskId, t.occurredAt)
      .where(
        sql`${t.kind} = 'run.failed' AND ${t.payload}->>'reason' = 'legacy_steps_engine_3_cutover' AND ${t.payload}->>'source' = 'upgrade_cutover' AND ${t.taskId} IS NOT NULL`,
      ),
    // B6 (ADR-177 amendment 2026-09-26): the run page's terminal-cause read —
    // the newest terminal event of one run, kind-matched to its status.
    runTerminalIdx: index("domain_events_run_terminal_idx")
      // NULLS FIRST is plain `DESC`: the reader's ORDER BY, so the index
      // serves the ordering (drizzle's `desc()` alone emits NULLS LAST).
      .on(t.runId, t.occurredAt.desc().nullsFirst(), t.id.desc().nullsFirst())
      .where(
        sql`${t.kind} IN ('run.done', 'run.failed', 'run.crashed', 'run.abandoned')`,
      ),
    // IDX-06 (migration 0410): activity feed, Observatory budget summary, and
    // attention-stream scan.
    projectOccurredIdx: index("domain_events_project_occurred_idx")
      .on(
        t.projectId,
        t.occurredAt.desc().nullsFirst(),
        t.id.desc().nullsFirst(),
      )
      .where(sql`${t.projectId} IS NOT NULL`),
  }),
);
export type DomainEventRow = Omit<
  typeof domainEvents.$inferSelect,
  "companyId" | "assignmentResult"
> & {
  companyId?: string | null;
  assignmentResult?: AssignmentResultWitness | null;
};
export type ProjectDomainEventRow = Omit<
  DomainEventRow,
  "projectId" | "companyId"
> & { projectId: string; companyId?: null };
export type DomainEventInsert = typeof domainEvents.$inferInsert;

export const domainEventConsumers = pgTable("domain_event_consumers", {
  consumerId: text("consumer_id").primaryKey(),
  cursorEventId: bigint("cursor_event_id", { mode: "number" })
    .notNull()
    .default(0),
  leaseExpiresAt: timestamp("lease_expires_at", {
    withTimezone: true,
    mode: "date",
  }),
  lastDispatchedAt: timestamp("last_dispatched_at", {
    withTimezone: true,
    mode: "date",
  }),
  lastError: text("last_error"),
  consecutiveFailures: integer("consecutive_failures").notNull().default(0),
  createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});
export type DomainEventConsumerRow = typeof domainEventConsumers.$inferSelect;
export type DomainEventConsumerInsert =
  typeof domainEventConsumers.$inferInsert;

// M51 (ADR-169 D3): one read cursor per user, global rather than per project.
// An ABSENT row means "never looked" — deliberately not seeded with a constant
// default, which would look populated while permanently excluding every
// pre-migration user from the fallback window.
export const userActivityCursors = pgTable("user_activity_cursors", {
  userId: text("user_id")
    .primaryKey()
    .references(() => users.id, { onDelete: "cascade" }),
  seenThrough: timestamp("seen_through", {
    withTimezone: true,
    mode: "date",
  }).notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
    .notNull()
    .defaultNow(),
});
export type UserActivityCursorRow = typeof userActivityCursors.$inferSelect;
export type UserActivityCursorInsert = typeof userActivityCursors.$inferInsert;

/**
 * ADR-173: the four user-scoped notification facts. Deltas and the digest only —
 * never a per-event stream, which is the anti-pattern that trains a reader to
 * mute the channel within a week (`NTF-08`).
 */
export const ATTENTION_NOTIFICATION_TYPES = [
  "attention.decision_opened",
  "attention.decision_closed",
  "attention.decisions_changed",
  "attention.digest",
] as const;

export type AttentionNotificationType =
  (typeof ATTENTION_NOTIFICATION_TYPES)[number];

export const NOTIFICATION_TRANSPORTS = ["web_push", "webhook"] as const;

export type NotificationTransport = (typeof NOTIFICATION_TRANSPORTS)[number];

/**
 * A browser push endpoint (ADR-173). `endpoint`, `p256dh` and `auth`
 * are stored OPAQUE: never parsed for routing, never used to derive a host,
 * never logged. A reader may hold several (one per browser), so delivery fans
 * out per owner.
 */
export const pushSubscriptions = pgTable(
  "push_subscriptions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    endpoint: text("endpoint").notNull(),
    p256dh: text("p256dh").notNull(),
    auth: text("auth").notNull(),
    expirationTime: bigint("expiration_time", { mode: "number" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    // Re-registering the same browser is idempotent.
    uniqOwnerEndpoint: uniqueIndex("push_subscriptions_owner_endpoint_key").on(
      t.ownerUserId,
      t.endpoint,
    ),
    idxOwner: index("push_subscriptions_owner_idx").on(t.ownerUserId),
  }),
);
export type PushSubscriptionRow = typeof pushSubscriptions.$inferSelect;
export type PushSubscriptionInsert = typeof pushSubscriptions.$inferInsert;

/**
 * Per-user delivery INTENT (ADR-173): which `attention.*` types, over
 * which transport. One intent per owner per transport, so two rows cannot
 * disagree.
 *
 * There is deliberately no FK to a transport row. A `web_push` intent means
 * "notify me on EVERY browser I have registered"; pointing it at one
 * `push_subscriptions` row would silently stop notifying the others the moment
 * a second browser appeared. The owner column is the join.
 */
export const notificationSubscriptions = pgTable(
  "notification_subscriptions",
  {
    id: text("id").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    transport: text("transport", { enum: NOTIFICATION_TRANSPORTS }).notNull(),
    connectionId: text("connection_id"),
    webhookSubscriptionId: text("webhook_subscription_id").references(
      () => webhookSubscriptions.id,
      { onDelete: "restrict" },
    ),
    intentRevision: integer("intent_revision").notNull().default(1),
    purpose: text("purpose", { enum: ["attention", "reference"] })
      .notNull()
      .default("attention"),
    filters: jsonb("filters").$type<{
      events: string[];
      projectIds: string[];
    }>(),
    issuerTokenId: text("issuer_token_id"),
    heldReason: text("held_reason"),
    eventTypes: jsonb("event_types")
      .$type<AttentionNotificationType[]>()
      .notNull(),
    enabled: boolean("enabled").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    connection: uniqueIndex("notification_connection_uq")
      .on(t.connectionId)
      .where(sql`${t.connectionId} IS NOT NULL`),
    target: uniqueIndex("notification_personal_target_uq")
      .on(t.webhookSubscriptionId)
      .where(sql`${t.webhookSubscriptionId} IS NOT NULL`),
    referenceEnabled: index("notification_subscriptions_reference_enabled_idx")
      .on(t.id)
      .where(sql`${t.purpose} = 'reference' AND ${t.enabled}`),
    intentCheck: check(
      "notification_intent_check",
      sql`${t.intentRevision} >= 1 AND ${t.purpose} IN ('attention','reference')`,
    ),
    pushOwner: uniqueIndex("notification_subscriptions_push_owner_uq")
      .on(t.ownerUserId, t.transport)
      .where(sql`${t.transport} = 'web_push'`),
    bindingCheck: check(
      "notification_subscription_binding_check",
      sql`
      (${t.transport}='web_push' AND ${t.connectionId} IS NULL AND ${t.webhookSubscriptionId} IS NULL AND ${t.purpose}='attention')
      OR (${t.transport}='webhook' AND ((${t.heldReason} IS NOT NULL AND NOT ${t.enabled})
        OR (${t.connectionId} IS NOT NULL AND ${t.webhookSubscriptionId} IS NOT NULL AND ${t.heldReason} IS NULL)))`,
    ),
    idxOwner: index("notification_subscriptions_owner_idx").on(t.ownerUserId),
  }),
);
// ADR-250. These histories deliberately survive both outbox pruning and destination deletion.
export const notificationDeliveryReceipts = pgTable(
  "notification_delivery_receipts",
  {
    deliveryId: text("delivery_id").primaryKey(),
    ownerUserId: text("owner_user_id").notNull(),
    subscriptionId: text("subscription_id").notNull(),
    targetId: text("target_id").notNull(),
    connectionId: text("connection_id").notNull(),
    eventId: text("event_id").notNull(),
    purpose: text("purpose", { enum: ["attention", "reference"] }).notNull(),
    destinationRevision: integer("destination_revision").notNull(),
    intentRevision: integer("intent_revision").notNull(),
    eventType: text("event_type").notNull(),
    sourceReference: jsonb("source_reference")
      .$type<Record<string, string>>()
      .notNull(),
    state: text("state", {
      enum: ["queued", "sent", "failed", "cancelled", "unknown"],
    })
      .notNull()
      .default("queued"),
    reason: text("reason"),
    attemptCount: integer("attempt_count").notNull().default(0),
    replayOf: text("replay_of"),
    occurredAt: timestamp("occurred_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    history: index("notification_receipt_history_idx").on(
      t.ownerUserId,
      t.subscriptionId,
      t.createdAt.desc(),
      t.deliveryId.desc(),
    ),
    queuedEvent: index("notification_receipt_queued_event_idx")
      .on(t.eventId)
      .where(sql`${t.state} = 'queued'`),
    retention: index("notification_receipt_retention_idx")
      .on(t.updatedAt)
      .where(sql`${t.state} IN ('sent','failed','cancelled')`),
    event: uniqueIndex("notification_receipt_event_uq").on(
      t.connectionId,
      t.eventId,
      t.destinationRevision,
    ),
    stateCheck: check(
      "notification_delivery_state_check",
      sql`${t.purpose} IN ('attention','reference') AND ${t.state} IN ('queued','sent','failed','cancelled','unknown') AND ${t.attemptCount}>=0 AND ${t.intentRevision}>=1 AND ${t.destinationRevision}>=1`,
    ),
  }),
);

export const notificationDeliveryAttempts = pgTable(
  "notification_delivery_attempts",
  {
    deliveryId: text("delivery_id")
      .notNull()
      .references(() => notificationDeliveryReceipts.deliveryId, {
        onDelete: "cascade",
      }),
    attempt: integer("attempt").notNull(),
    dispatchedAt: timestamp("dispatched_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    finishedAt: timestamp("finished_at", { withTimezone: true }),
    resultCode: text("result_code"),
    replayAllowed: boolean("replay_allowed").notNull().default(false),
  },
  (t) => ({ pk: primaryKey({ columns: [t.deliveryId, t.attempt] }) }),
);

export const notificationDestinationReviews = pgTable(
  "notification_destination_reviews",
  {
    consentDigest: text("consent_digest").primaryKey(),
    ownerUserId: text("owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    issuerTokenId: text("issuer_token_id").notNull(),
    inputDigest: text("input_digest").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    subscriptionId: text("subscription_id"),
  },
  (t) => ({ expiry: index("notification_review_expiry_idx").on(t.expiresAt) }),
);

export const initiativeHoldTransitions = pgTable(
  "initiative_hold_transitions",
  {
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    reviewBasisId: text("review_basis_id").notNull(),
    proofVersion: text("proof_version").notNull(),
    reason: text("reason").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    eventId: text("event_id").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [
        t.initiativeId,
        t.agreementRevision,
        t.reviewBasisId,
        t.proofVersion,
      ],
    }),
    event: uniqueIndex("initiative_hold_event_uq").on(t.eventId),
  }),
);

export type NotificationSubscriptionRow =
  typeof notificationSubscriptions.$inferSelect;
export type NotificationSubscriptionInsert =
  typeof notificationSubscriptions.$inferInsert;

export const attentionPublicationStates = pgTable(
  "attention_publication_states",
  {
    ownerUserId: text("owner_user_id")
      .primaryKey()
      .references(() => users.id, { onDelete: "cascade" }),
    projectionVersion: integer("projection_version").notNull().default(1),
    decisions: integer("decisions").notNull(),
    ordinaryDecisions: integer("ordinary_decisions").notNull(),
    notificationEventId: text("notification_event_id"),
    initializedAt: timestamp("initialized_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", {
      withTimezone: true,
      mode: "date",
    })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    counters: check(
      "attention_publication_state_check",
      sql`${t.projectionVersion} = 1 AND ${t.decisions} >= 0 AND ${t.ordinaryDecisions} >= 0 AND ${t.ordinaryDecisions} <= ${t.decisions}`,
    ),
  }),
);

// ADR-185 / ADR-190 (migration 0184): the personal librarian's durable
// conversation. One conversation per user; the ACP session is only a cache of
// what these rows hold.
const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

export const LIBRARIAN_RESET_STATES = [
  "none",
  "resetting",
  "clearing",
] as const;
export const LIBRARIAN_MESSAGE_AUTHOR_KINDS = [
  "owner",
  "librarian",
  "update",
  "system",
] as const;
export const LIBRARIAN_MESSAGE_DELIVERY_STATES = [
  "accepted",
  "queued",
  "withdrawn",
  "withdrawn_by_reset",
  "processed",
] as const;
export const LIBRARIAN_TURN_VARIANTS = [
  "owner_message",
  "explain",
  "summary",
] as const;
export const LIBRARIAN_TURN_STATUSES = [
  "queued",
  "admitted",
  "running",
  "awaiting_answer",
  "completed",
  "stopped",
  "failed",
  "withdrawn",
] as const;

export const librarianConversations = pgTable(
  "librarian_conversations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    contextEpoch: integer("context_epoch").notNull().default(0),
    forgetGeneration: integer("forget_generation").notNull().default(0),
    historyGeneration: integer("history_generation").notNull().default(0),
    // No FK: the segment references the conversation.
    currentSegmentId: text("current_segment_id"),
    resetState: text("reset_state", { enum: LIBRARIAN_RESET_STATES })
      .notNull()
      .default("none"),
    subject: jsonb("subject").$type<LibrarianSubject>(),
    readThroughSeq: bigint("read_through_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    // The seq allocator: a deleted message never frees its seq, so the next
    // value cannot be derived from the surviving max(seq).
    lastSeq: bigint("last_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    memoryEnabledNextSegment: boolean("memory_enabled_next_segment")
      .notNull()
      .default(true),
    personalMemoryLanguage: text("personal_memory_language", {
      enum: ["en", "ru"],
    }),
    personalLessonGeneration: text("personal_lesson_generation"),
    personalLessonEnabledAt: timestamp("personal_lesson_enabled_at", {
      withTimezone: true,
    }),
    dailyTurnDate: date("daily_turn_date", { mode: "string" }),
    dailyTurnCount: integer("daily_turn_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    personalMemoryLanguageCheck: check(
      "librarian_personal_language_check",
      sql`${t.personalMemoryLanguage} IN ('en', 'ru')`,
    ),
    personalLessonGenerationCheck: check(
      "librarian_personal_lesson_generation_check",
      sql`(${t.personalLessonGeneration} IS NULL) = (${t.personalLessonEnabledAt} IS NULL)`,
    ),
    uniqUser: unique("librarian_conversations_user_uq").on(t.userId),
    uniqRun: unique("librarian_conversations_run_uq").on(t.runId),
    resetStateCheck: check(
      "librarian_conversations_reset_state_check",
      sql`${t.resetState} IN ('none', 'resetting', 'clearing')`,
    ),
  }),
);
export type LibrarianConversationRow =
  typeof librarianConversations.$inferSelect;

export const librarianSegments = pgTable(
  "librarian_segments",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    ordinal: integer("ordinal").notNull(),
    startedAt: timestamp("started_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    uniqOrdinal: unique("librarian_segments_ordinal_uq").on(
      t.conversationId,
      t.ordinal,
    ),
  }),
);
export type LibrarianSegmentRow = typeof librarianSegments.$inferSelect;

export const librarianMessages = pgTable(
  "librarian_messages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id),
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    authorKind: text("author_kind", {
      enum: LIBRARIAN_MESSAGE_AUTHOR_KINDS,
    }).notNull(),
    clientMessageId: text("client_message_id"),
    body: text("body").notNull(),
    bodyTsv: tsvector("body_tsv").generatedAlwaysAs(
      sql`to_tsvector('simple', "librarian_messages"."body")`,
    ),
    subject: jsonb("subject").$type<LibrarianSubject>(),
    deliveryState: text("delivery_state", {
      enum: LIBRARIAN_MESSAGE_DELIVERY_STATES,
    })
      .notNull()
      .default("accepted"),
    // Plain references: the turn, card and update each reference the message.
    turnId: text("turn_id"),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    cardId: text("card_id"),
    updateId: text("update_id"),
    attachmentDigest: text("attachment_digest"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqSeq: unique("librarian_messages_seq_uq").on(t.conversationId, t.seq),
    uniqClientId: uniqueIndex("librarian_messages_client_id_uq")
      .on(t.conversationId, t.clientMessageId)
      .where(sql`${t.clientMessageId} IS NOT NULL`),
    idxBodyTsv: index("librarian_messages_body_tsv_idx").using(
      "gin",
      t.bodyTsv,
    ),
    // IDX-10 (migration 0410): segment message retrieval in retrieveLibrarianContext.
    idxSegmentSeq: index("librarian_messages_segment_seq_idx").on(
      t.segmentId,
      t.seq,
    ),
    authorKindCheck: check(
      "librarian_messages_author_kind_check",
      sql`${t.authorKind} IN ('owner', 'librarian', 'update', 'system')`,
    ),
    deliveryStateCheck: check(
      "librarian_messages_delivery_state_check",
      sql`${t.deliveryState} IN ('accepted', 'queued', 'withdrawn', 'withdrawn_by_reset', 'processed')`,
    ),
  }),
);
export type LibrarianMessageRow = typeof librarianMessages.$inferSelect;

export const librarianTurns = pgTable(
  "librarian_turns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id),
    messageId: text("message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    variant: text("variant", { enum: LIBRARIAN_TURN_VARIANTS }).notNull(),
    status: text("status", { enum: LIBRARIAN_TURN_STATUSES }).notNull(),
    // Closed vocabulary (application-enforced): start_failed, host_lost,
    // deadline, capability_trip, summary_invalid.
    failureReason: text("failure_reason"),
    // No FK: the snapshot references its turn.
    knowledgeAccess: jsonb("knowledge_access").$type<KnowledgeAccessCapture>(),
    memoryAuthoringRevisionId: text("memory_authoring_revision_id").references(
      () => memoryAuthoringRevisions.id,
    ),
    memoryAuthoringCommandId: text("memory_authoring_command_id"),
    knowledgeLanguage: text("knowledge_language", { enum: ["en", "ru"] }),
    contextSnapshotId: text("context_snapshot_id"),
    runnerSnapshot: jsonb("runner_snapshot").$type<RunnerSnapshot>(),
    // No FK: the token references its turn.
    tokenId: text("token_id"),
    // Start attempts spent on this turn; the D19 re-issue arm stops at 3.
    startAttempts: integer("start_attempts").notNull().default(0),
    startLeaseAt: timestamp("start_lease_at", {
      withTimezone: true,
      mode: "date",
    }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }),
    admittedAt: timestamp("admitted_at", { withTimezone: true, mode: "date" }),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    endedAt: timestamp("ended_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqOwner: unique("librarian_turns_owner_uq").on(
      t.id,
      t.conversationId,
      t.segmentId,
    ),
    uniqOneActive: uniqueIndex("librarian_turns_one_active_uq")
      .on(t.conversationId)
      .where(sql`${t.status} IN ('admitted', 'running', 'awaiting_answer')`),
    uniqOneSummary: uniqueIndex("librarian_turns_one_summary_uq")
      .on(t.segmentId)
      .where(
        sql`${t.variant} = 'summary' AND ${t.status} IN ('queued', 'admitted', 'running')`,
      ),
    idxConversationStatus: index("librarian_turns_conversation_status_idx").on(
      t.conversationId,
      t.status,
    ),
    // IDX-11 (migration 0410): segment knowledge-turn retrieval in retrieveLibrarianContext.
    idxSegmentKnowledge: index("librarian_turns_segment_knowledge_idx")
      .on(t.segmentId)
      .where(sql`${t.knowledgeAccess} IS NOT NULL`),
    variantCheck: check(
      "librarian_turns_variant_check",
      sql`${t.variant} IN ('owner_message', 'explain', 'summary')`,
    ),
    statusCheck: check(
      "librarian_turns_status_check",
      sql`${t.status} IN ('queued', 'admitted', 'running', 'awaiting_answer', 'completed', 'stopped', 'failed', 'withdrawn')`,
    ),
    runningHasSnapshot: check(
      "librarian_turns_running_has_snapshot_check",
      sql`${t.status} <> 'running' OR ${t.contextSnapshotId} IS NOT NULL`,
    ),
    failedHasReason: check(
      "librarian_turns_failed_has_reason_check",
      sql`${t.status} <> 'failed' OR ${t.failureReason} IS NOT NULL`,
    ),
  }),
);
export type LibrarianTurnRow = typeof librarianTurns.$inferSelect;

export const librarianContextSnapshots = pgTable(
  "librarian_context_snapshots",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    turnId: text("turn_id")
      .notNull()
      .references(() => librarianTurns.id, { onDelete: "cascade" }),
    instructionsVersion: text("instructions_version").notNull(),
    messageIds: text("message_ids").array().notNull(),
    summaryRevisions: jsonb("summary_revisions")
      .$type<Record<string, number>>()
      .notNull(),
    memoryItemRevisions: jsonb("memory_item_revisions")
      .$type<Record<string, number>>()
      .notNull(),
    authzFingerprint: text("authz_fingerprint").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    charCount: integer("char_count").notNull(),
    truncated: boolean("truncated").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxTurn: index("librarian_context_snapshots_turn_idx").on(t.turnId),
  }),
);
export type LibrarianContextSnapshotRow =
  typeof librarianContextSnapshots.$inferSelect;

export const librarianOperations = pgTable(
  "librarian_operations",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id),
    turnId: text("turn_id").references(() => librarianTurns.id, {
      onDelete: "set null",
    }),
    cardId: text("card_id"),
    idempotencyKey: text("idempotency_key").notNull(),
    kind: text("kind").notNull(),
    requestDigest: text("request_digest").notNull(),
    target: jsonb("target").$type<Record<string, string>>().notNull(),
    status: text("status", {
      enum: ["admitted", "succeeded", "refused", "failed", "unknown"],
    }).notNull(),
    result: jsonb("result").$type<Record<string, unknown>>(),
    errorCode: text("error_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    settledAt: timestamp("settled_at", { withTimezone: true, mode: "date" }),
  },
  (t) => ({
    uniqKey: unique("librarian_operations_key_uq").on(
      t.conversationId,
      t.idempotencyKey,
    ),
    idxHistory: index("librarian_operations_history_idx").on(
      t.conversationId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    idxSegmentDigest: index("librarian_operations_segment_digest_idx").on(
      t.segmentId,
      t.requestDigest,
    ),
    statusCheck: check(
      "librarian_operations_status_check",
      sql`${t.status} IN ('admitted', 'succeeded', 'refused', 'failed', 'unknown')`,
    ),
    terminalShapeCheck: check(
      "librarian_operations_terminal_shape_check",
      sql`${t.status} NOT IN ('refused', 'failed') OR ${t.errorCode} IS NOT NULL`,
    ),
  }),
);
export type LibrarianOperationRow = typeof librarianOperations.$inferSelect;

export const librarianCards = pgTable(
  "librarian_cards",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    segmentId: text("segment_id").references(() => librarianSegments.id),
    sourceScratchRunId: text("source_scratch_run_id").references(
      () => scratchRuns.runId,
      { onDelete: "cascade" },
    ),
    sourceEpisodeKey: text("source_episode_key"),
    candidateVersion: integer("candidate_version"),
    targetMemoryItemId: text("target_memory_item_id"),
    targetMemoryRevision: integer("target_memory_revision"),
    messageId: text("message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    kind: text("kind", {
      enum: [
        "statement_proposal",
        "confirmation",
        "memory_suggestion",
        "knowledge_proposal",
        "brain_proposal",
        "vault_edit",
        "question",
      ],
    }).notNull(),
    status: text("status", {
      enum: [
        "pending",
        "accepted",
        "rejected",
        "expired",
        "superseded",
        "cleared_by_reset",
      ],
    }).notNull(),
    target: jsonb("target").$type<Record<string, string>>().notNull(),
    targetRevision: text("target_revision"),
    questionTurnId: text("question_turn_id"),
    questionKey: text("question_key"),
    questionCheckpointAt: timestamp("question_checkpoint_at", {
      withTimezone: true,
      mode: "date",
    }),
    questionAnswer: jsonb("question_answer").$type<Record<string, unknown>>(),
    additionalNote: text("additional_note"),
    questionDeliveredAt: timestamp("question_delivered_at", {
      withTimezone: true,
      mode: "date",
    }),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    effectContext: jsonb("effect_context").$type<Record<string, unknown>>(),
    payloadDigest: text("payload_digest").notNull(),
    requiresOwner: boolean("requires_owner").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    scratchSourceShape: check(
      "librarian_cards_scratch_source_shape_check",
      sql`(
      (${t.sourceScratchRunId} IS NULL AND ${t.segmentId} IS NOT NULL AND ${t.sourceEpisodeKey} IS NULL AND ${t.candidateVersion} IS NULL
        AND ${t.targetMemoryItemId} IS NULL AND ${t.targetMemoryRevision} IS NULL)
      OR (${t.kind} = 'memory_suggestion' AND ${t.sourceScratchRunId} IS NOT NULL AND ${t.segmentId} IS NULL
        AND ${t.sourceEpisodeKey} IS NOT NULL AND ${t.candidateVersion} IS NOT NULL AND ${t.candidateVersion} > 0
        AND ((${t.targetMemoryItemId} IS NULL AND ${t.targetMemoryRevision} IS NULL)
          OR (${t.targetMemoryItemId} IS NOT NULL AND ${t.targetMemoryRevision} IS NOT NULL AND ${t.targetMemoryRevision} > 0)))
      ) IS TRUE`,
    ),
    questionOwner: foreignKey({
      name: "librarian_cards_question_owner_fk",
      columns: [t.questionTurnId, t.conversationId, t.segmentId],
      foreignColumns: [
        librarianTurns.id,
        librarianTurns.conversationId,
        librarianTurns.segmentId,
      ],
    }).onDelete("cascade"),
    questionKeyUnique: uniqueIndex("librarian_cards_question_key_uq")
      .on(t.questionTurnId, t.questionKey)
      .where(sql`${t.kind} = 'question'`),
    additionalNoteShape: check(
      "librarian_cards_additional_note_shape_check",
      sql`(${t.additionalNote} IS NULL OR (${t.kind} = 'question' AND ${t.status} = 'accepted' AND length(${t.additionalNote}) BETWEEN 1 AND 2000)) IS TRUE`,
    ),
    pendingQuestion: uniqueIndex("librarian_cards_pending_question_uq")
      .on(t.questionTurnId)
      .where(sql`${t.kind} = 'question' AND ${t.status} = 'pending'`),
    questionShape: check(
      "librarian_cards_question_shape_check",
      sql`(
      (${t.kind} <> 'question' AND ${t.questionTurnId} IS NULL AND ${t.questionKey} IS NULL
        AND ${t.questionCheckpointAt} IS NULL AND ${t.questionAnswer} IS NULL AND ${t.questionDeliveredAt} IS NULL)
      OR (${t.kind} = 'question' AND ${t.questionTurnId} IS NOT NULL
        AND length(${t.questionKey}) BETWEEN 1 AND 128 AND ${t.requiresOwner}
        AND (${t.status} <> 'pending' OR (${t.questionAnswer} IS NULL AND ${t.decidedAt} IS NULL))
        AND (${t.status} <> 'accepted' OR (${t.questionCheckpointAt} IS NOT NULL
          AND jsonb_typeof(${t.questionAnswer}) = 'object' AND ${t.decidedAt} IS NOT NULL))
        AND (${t.questionDeliveredAt} IS NULL OR ${t.status} = 'accepted'))
    ) IS TRUE`,
    ),
    idxHistory: index("librarian_cards_history_idx").on(
      t.conversationId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    idxPendingExpiry: index("librarian_cards_pending_expiry_idx")
      .on(t.conversationId, t.expiresAt)
      .where(sql`${t.status} = 'pending'`),
    idxPendingTarget: index("librarian_cards_pending_target_idx")
      .using("gin", t.target.op("jsonb_path_ops"))
      .where(sql`${t.status} = 'pending'`),
    kindCheck: check(
      "librarian_cards_kind_check",
      sql`${t.kind} IN ('statement_proposal', 'confirmation', 'memory_suggestion', 'knowledge_proposal', 'brain_proposal', 'vault_edit', 'question')`,
    ),
    statusCheck: check(
      "librarian_cards_status_check",
      sql`${t.status} IN ('pending', 'accepted', 'rejected', 'expired', 'superseded', 'cleared_by_reset')`,
    ),
  }),
);
export type LibrarianCardRow = typeof librarianCards.$inferSelect;

export const librarianTaskSelections = pgTable(
  "librarian_task_selections",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    ownerId: text("owner_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    conversationId: text("conversation_id").notNull(),
    segmentId: text("segment_id").notNull(),
    turnId: text("turn_id").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    cardId: text("card_id")
      .notNull()
      .unique()
      .references(() => librarianCards.id, { onDelete: "cascade" }),
    operationId: text("operation_id")
      .notNull()
      .unique()
      .references(() => librarianOperations.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    audienceDigest: text("audience_digest").notNull(),
    contentDigest: text("content_digest").notNull(),
    taskId: text("task_id").references(() => tasks.id, { onDelete: "cascade" }),
    taskRevision: integer("task_revision"),
    statementRevision: integer("statement_revision"),
    manifestDigest: text("manifest_digest"),
    sourceRefs: jsonb("source_refs")
      .$type<ReadonlyArray<Record<string, unknown>>>()
      .notNull(),
    state: text("state", {
      enum: ["pending", "selected", "consumed"],
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    turn: foreignKey({
      name: "librarian_task_selection_turn_fk",
      columns: [t.turnId, t.conversationId, t.segmentId],
      foreignColumns: [
        librarianTurns.id,
        librarianTurns.conversationId,
        librarianTurns.segmentId,
      ],
    }).onDelete("cascade"),
    expiry: index("librarian_task_selection_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.state} <> 'consumed'`),
    turnIdx: index("librarian_task_selection_turn_idx").on(
      t.turnId,
      t.conversationId,
      t.segmentId,
    ),
    ownerIdx: index("librarian_task_selection_owner_idx").on(t.ownerId),
    taskIdx: index("librarian_task_selection_task_idx")
      .on(t.taskId)
      .where(sql`${t.taskId} IS NOT NULL`),
    target: check(
      "librarian_task_selection_target_check",
      sql`(
      (${t.taskId} IS NULL AND ${t.taskRevision} IS NULL AND ${t.statementRevision} IS NULL AND ${t.manifestDigest} IS NULL)
      OR (${t.taskId} IS NOT NULL AND ${t.taskRevision} >= 0 AND ${t.manifestDigest} ~ '^[a-f0-9]{64}$'
          AND (${t.statementRevision} IS NULL OR ${t.statementRevision} >= 0))
    ) IS TRUE`,
    ),
    source: check(
      "librarian_task_selection_source_check",
      sql`(
      ${t.state} IN ('pending','selected','consumed') AND ${t.expiresAt} > ${t.createdAt}
      AND ${t.audienceDigest} ~ '^[a-f0-9]{64}$' AND ${t.contentDigest} ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(${t.sourceRefs}) = 'array'
      AND jsonb_array_length(${t.sourceRefs}) BETWEEN 1 AND 6
    ) IS TRUE`,
    ),
  }),
);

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

export const librarianTaskLinks = pgTable(
  "librarian_task_links",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    taskId: text("task_id")
      .notNull()
      .references(() => tasks.id, { onDelete: "cascade" }),
    meaning: text("meaning", {
      enum: ["created_from", "refined_in", "mentioned"],
    }).notNull(),
    fromMessageId: text("from_message_id").references(
      () => librarianMessages.id,
      {
        onDelete: "set null",
      },
    ),
    toMessageId: text("to_message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    statementRevision: integer("statement_revision"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    idxHistory: index("librarian_task_links_history_idx").on(
      t.conversationId,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    idxTask: index("librarian_task_links_task_idx").on(t.taskId),
    meaningCheck: check(
      "librarian_task_links_meaning_check",
      sql`${t.meaning} IN ('created_from', 'refined_in', 'mentioned')`,
    ),
  }),
);
export type LibrarianTaskLinkRow = typeof librarianTaskLinks.$inferSelect;

export const librarianUpdates = pgTable(
  "librarian_updates",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => librarianConversations.id, { onDelete: "cascade" }),
    domainEventId: bigint("domain_event_id", { mode: "number" })
      .notNull()
      .references(() => domainEvents.id),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    kind: text("kind", { enum: DOMAIN_EVENT_KINDS }).notNull(),
    status: text("status", {
      enum: ["pending", "delivered", "skipped_no_access", "failed"],
    }).notNull(),
    attempts: integer("attempts").notNull().default(0),
    messageId: text("message_id").references(() => librarianMessages.id, {
      onDelete: "set null",
    }),
    lastErrorCode: text("last_error_code"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    deliveredAt: timestamp("delivered_at", {
      withTimezone: true,
      mode: "date",
    }),
  },
  (t) => ({
    uniqEvent: unique("librarian_updates_event_uq").on(
      t.conversationId,
      t.domainEventId,
    ),
    idxConversation: index("librarian_updates_conversation_created_idx").on(
      t.conversationId,
      t.createdAt,
    ),
    statusCheck: check(
      "librarian_updates_status_check",
      sql`${t.status} IN ('pending', 'delivered', 'skipped_no_access', 'failed')`,
    ),
    attemptsCheck: check(
      "librarian_updates_attempts_check",
      sql`${t.attempts} >= 0`,
    ),
    failedHasErrorCheck: check(
      "librarian_updates_failed_has_error_check",
      sql`${t.status} <> 'failed' OR ${t.lastErrorCode} IS NOT NULL`,
    ),
  }),
);
export type LibrarianUpdateRow = typeof librarianUpdates.$inferSelect;

export const LIBRARIAN_MEMORY_KINDS = [
  "preference",
  "goal",
  "commitment",
  "fact",
] as const;
export const LIBRARIAN_MEMORY_SCOPES = ["general", "project"] as const;
export const LIBRARIAN_MEMORY_ORIGINS = [
  "explicit",
  "accepted_suggestion",
] as const;

export type LibrarianMemorySourceRef = {
  projectId: string | null;
} & (
  | { messageId: string }
  | { scratchRunId: string; evidenceKey: string; digest: string }
  | { kind: "personal_revision"; itemId: string; revision: number }
  | { kind: "unknown_scratch_lineage"; evidenceKey: string }
  | { kind: "unknown_folder_sources"; turnId: string }
  | { kind: "project_action"; action: "readRepoFiles" | "readBrain" }
);

export type LibrarianSummaryContent = {
  decisions: string[];
  proposals: string[];
  uncertainties: string[];
};

export const librarianMemoryItems = pgTable(
  "librarian_memory_items",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    kind: text("kind", { enum: LIBRARIAN_MEMORY_KINDS }).notNull(),
    content: text("content").notNull(),
    scope: text("scope", { enum: LIBRARIAN_MEMORY_SCOPES }).notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    sourceRefs: jsonb("source_refs")
      .$type<LibrarianMemorySourceRef[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    origin: text("origin", { enum: LIBRARIAN_MEMORY_ORIGINS }).notNull(),
    validUntil: timestamp("valid_until", { withTimezone: true, mode: "date" }),
    revision: integer("revision").notNull().default(1),
    path: text("path"),
    pathKey: text("path_key"),
    forgottenAt: timestamp("forgotten_at", {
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
    userPathUnique: uniqueIndex("librarian_memory_items_user_path_uq")
      .on(t.userId, t.pathKey)
      .where(sql`${t.forgottenAt} IS NULL AND ${t.pathKey} IS NOT NULL`),
    pathShape: check(
      "librarian_memory_items_path_check",
      sql`(${t.path} IS NULL AND ${t.pathKey} IS NULL) OR (${t.path} IS NOT NULL AND ${t.pathKey} IS NOT NULL AND octet_length(${t.path}) BETWEEN 1 AND 512 AND octet_length(${t.pathKey}) BETWEEN 1 AND 512)`,
    ),
    userActiveIdx: index("librarian_memory_items_user_active_idx")
      .on(t.userId)
      .where(sql`${t.forgottenAt} IS NULL`),
    kindCheck: check(
      "librarian_memory_items_kind_check",
      sql`${t.kind} IN ('preference', 'goal', 'commitment', 'fact')`,
    ),
    scopeCheck: check(
      "librarian_memory_items_scope_check",
      sql`${t.scope} IN ('general', 'project')`,
    ),
    originCheck: check(
      "librarian_memory_items_origin_check",
      sql`${t.origin} IN ('explicit', 'accepted_suggestion')`,
    ),
    revisionCheck: check(
      "librarian_memory_items_revision_check",
      sql`${t.revision} >= 1`,
    ),
    projectScopeCheck: check(
      "librarian_memory_items_project_scope_check",
      sql`(${t.scope} = 'project') = (${t.projectId} IS NOT NULL)`,
    ),
  }),
);
export type LibrarianMemoryItemRow = typeof librarianMemoryItems.$inferSelect;

export const librarianMemoryItemRevisions = pgTable(
  "librarian_memory_item_revisions",
  {
    itemId: text("item_id")
      .notNull()
      .references(() => librarianMemoryItems.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    content: text("content").notNull(),
    title: text("title"),
    path: text("path"),
    tags: jsonb("tags").$type<readonly string[]>(),
    aliases: jsonb("aliases").$type<readonly string[]>(),
    frontmatter: text("frontmatter"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.itemId, t.revision] }),
    revisionCheck: check(
      "librarian_memory_item_revisions_revision_check",
      sql`${t.revision} >= 1`,
    ),
  }),
);
export const librarianMemoryLinks = pgTable(
  "librarian_memory_links",
  {
    itemId: text("item_id").notNull(),
    revision: integer("revision").notNull(),
    occurrence: integer("occurrence").notNull(),
    kind: text("kind", { enum: ["mention", "relation"] }).notNull(),
    targetKind: text("target_kind", {
      enum: ["personal", "knowledge"],
    }).notNull(),
    targetId: text("target_id").notNull(),
    targetRevision: integer("target_revision"),
    startOffset: integer("start_offset"),
    endOffset: integer("end_offset"),
    property: text("property", { enum: ["depends_on", "related_to"] }),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.itemId, t.revision, t.occurrence] }),
    item: foreignKey({
      columns: [t.itemId, t.revision],
      foreignColumns: [
        librarianMemoryItemRevisions.itemId,
        librarianMemoryItemRevisions.revision,
      ],
      name: "librarian_memory_links_revision_fk",
    }).onDelete("cascade"),
    incoming: index("librarian_memory_links_incoming_idx").on(
      t.targetKind,
      t.targetId,
      t.targetRevision,
    ),
  }),
);

export const librarianMemoryReadReceipts = pgTable(
  "librarian_memory_read_receipts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    consumerKind: text("consumer_kind", {
      enum: ["librarian", "scratch"],
    }).notNull(),
    consumerId: text("consumer_id").notNull(),
    turnId: text("turn_id").notNull(),
    itemId: text("item_id").notNull(),
    revision: integer("revision").notNull(),
    forgetGeneration: integer("forget_generation").notNull(),
    readAt: timestamp("read_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => ({
    pk: primaryKey({
      columns: [
        t.userId,
        t.consumerKind,
        t.consumerId,
        t.turnId,
        t.itemId,
        t.revision,
        t.forgetGeneration,
      ],
    }),
    // A deleted source must still be identifiable when a derived reply is read.
    revisionCheck: check(
      "librarian_memory_read_revision_check",
      sql`${t.revision} >= 1`,
    ),
    consumerCheck: check(
      "librarian_memory_read_consumer_check",
      sql`${t.consumerKind} IN ('librarian','scratch') AND ${t.forgetGeneration} >= 0`,
    ),
  }),
);

export const librarianScratchLessonReceipts = pgTable(
  "librarian_scratch_lesson_receipts",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    episodeKey: text("episode_key").notNull(),
    candidateSlot: integer("candidate_slot").notNull(),
    sourceRunId: text("source_run_id").references(() => scratchRuns.runId, {
      onDelete: "set null",
    }),
    cardId: text("card_id").references(() => librarianCards.id, {
      onDelete: "set null",
    }),
    publishedItemId: text("published_item_id").references(
      () => librarianMemoryItems.id,
      { onDelete: "set null" },
    ),
    candidate: jsonb("candidate").$type<Readonly<Record<string, unknown>>>(),
    leaseToken: text("lease_token"),
    leaseUntil: timestamp("lease_until", { withTimezone: true }),
    generatedAt: timestamp("generated_at", { withTimezone: true }),
    suppressedAt: timestamp("suppressed_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.episodeKey, t.candidateSlot] }),
    byPublishedItem: index("librarian_scratch_lessons_item_idx").on(
      t.publishedItemId,
    ),
    identityCheck: check(
      "librarian_scratch_lesson_receipt_identity_check",
      sql`${t.episodeKey} ~ '^[0-9a-f]{64}$' AND ${t.candidateSlot} >= 0`,
    ),
  }),
);

export const librarianScratchLessonDeliveries = pgTable(
  "librarian_scratch_lesson_deliveries",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    sourceRunId: text("source_run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    deliveryKey: text("delivery_key").notNull(),
    requestDigest: text("request_digest").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.userId, t.sourceRunId, t.deliveryKey] }),
    byRun: index("librarian_scratch_lesson_deliveries_run_idx").on(
      t.sourceRunId,
    ),
    digestShape: check(
      "librarian_scratch_lesson_delivery_digest_check",
      sql`${t.requestDigest} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

export const knowledgeNavigationReceipts = pgTable(
  "knowledge_navigation_receipts",
  {
    ordinal: bigint("ordinal", { mode: "number" })
      .primaryKey()
      .generatedAlwaysAsIdentity(),
    runId: text("run_id").references(() => runs.id, { onDelete: "cascade" }),
    librarianTurnId: text("librarian_turn_id").references(
      () => librarianTurns.id,
      { onDelete: "cascade" },
    ),
    nodeAttemptId: text("node_attempt_id").references(() => nodeAttempts.id, {
      onDelete: "cascade",
    }),
    scratchTurnKey: text("scratch_turn_key"),
    operation: text("operation", {
      enum: ["search", "get", "folders", "connections", "result", "witness"],
    }).notNull(),
    selection: jsonb("selection")
      .$type<Readonly<Record<string, unknown>>>()
      .notNull(),
    references: jsonb("references")
      .$type<readonly Readonly<Record<string, unknown>>[]>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    runOrder: index("knowledge_navigation_receipts_run_idx").on(
      t.runId,
      t.ordinal.desc(),
    ),
    librarianOrder: index("knowledge_navigation_receipts_librarian_idx").on(
      t.librarianTurnId,
      t.ordinal.desc(),
    ),
    consumerShape: check(
      "knowledge_navigation_receipt_consumer_check",
      sql`(${t.runId} IS NOT NULL) <> (${t.librarianTurnId} IS NOT NULL)`,
    ),
  }),
);

export const scratchLessonSourceAudiences = pgTable(
  "scratch_lesson_source_audiences",
  {
    runId: text("run_id")
      .notNull()
      .references(() => scratchRuns.runId, { onDelete: "cascade" }),
    sourceKind: text("source_kind", { enum: ["message", "result"] }).notNull(),
    sourceId: text("source_id").notNull(),
    digest: text("digest").notNull(),
    visibility: text("visibility", { enum: ["private", "project"] }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.runId, t.sourceKind, t.sourceId] }),
    shape: check(
      "scratch_lesson_source_audience_shape",
      sql`${t.sourceKind} IN ('message','result') AND ${t.visibility} IN ('private','project') AND ${t.digest} ~ '^[0-9a-f]{64}$'`,
    ),
  }),
);

export type LibrarianMemoryItemRevisionRow =
  typeof librarianMemoryItemRevisions.$inferSelect;

export const librarianMemoryTombstones = pgTable(
  "librarian_memory_tombstones",
  {
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    contentDigest: text("content_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({ pk: primaryKey({ columns: [t.userId, t.contentDigest] }) }),
);
export type LibrarianMemoryTombstoneRow =
  typeof librarianMemoryTombstones.$inferSelect;

export const librarianSegmentSummaries = pgTable(
  "librarian_segment_summaries",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    segmentId: text("segment_id")
      .notNull()
      .references(() => librarianSegments.id, { onDelete: "cascade" }),
    revision: integer("revision").notNull(),
    fromSeq: bigint("from_seq", { mode: "bigint" }).notNull(),
    toSeq: bigint("to_seq", { mode: "bigint" }).notNull(),
    content: jsonb("content").$type<LibrarianSummaryContent>().notNull(),
    knowledgeAccess: jsonb("knowledge_access").$type<KnowledgeAccessCapture>(),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    forgetGeneration: integer("forget_generation").notNull(),
    historyGeneration: integer("history_generation").notNull(),
    invalidatedAt: timestamp("invalidated_at", {
      withTimezone: true,
      mode: "date",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    uniqRevision: unique("librarian_segment_summaries_revision_uq").on(
      t.segmentId,
      t.revision,
    ),
    rangeCheck: check(
      "librarian_segment_summaries_range_check",
      sql`${t.fromSeq} <= ${t.toSeq}`,
    ),
  }),
);
export type LibrarianSegmentSummaryRow =
  typeof librarianSegmentSummaries.$inferSelect;

export const projectRegistrationIntents = pgTable(
  "project_registration_intents",
  {
    id: text("id").primaryKey(),
    reservedProjectId: text("reserved_project_id").notNull().unique(),
    idempotencyKey: uuid("idempotency_key").notNull(),
    actorUserId: text("actor_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
    executionHostId: text("execution_host_id").notNull().references(() => executionHosts.id, { onDelete: "restrict" }),
    expectedStoreId: text("expected_store_id").notNull(),
    locator: text("locator").notNull(),
    locatorDigest: text("locator_digest").notNull(),
    canonicalDigest: text("canonical_digest").notNull(),
    confirmationDigest: text("confirmation_digest"),
    state: text("state", { enum: ["pending_consent","inspecting","reviewed","committed","cancelled","expired","failed"] }).notNull(),
    consentRequired: boolean("consent_required").notNull(),
    consentEpoch: bigint("consent_epoch", { mode: "bigint" }).notNull().default(sql`0`),
    consentOwnerUserId: text("consent_owner_user_id").references(() => users.id, { onDelete: "restrict" }),
    consentGrantedAt: timestamp("consent_granted_at", { withTimezone: true }),
    consentRevokedAt: timestamp("consent_revoked_at", { withTimezone: true }),
    previewRevision: integer("preview_revision").notNull().default(1),
    observedDefaultRef: text("observed_default_ref"),
    observedCommit: text("observed_commit"),
    manifestState: text("manifest_state", { enum: ["present","absent"] }),
    manifestDigest: text("manifest_digest"),
    manifestSnapshot: jsonb("manifest_snapshot").$type<Record<string, unknown>>(),
    committedProjectId: text("committed_project_id").references(() => projects.id, { onDelete: "restrict" }),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique().on(t.actorUserId, t.idempotencyKey),
    index("project_registration_expiry").on(t.expiresAt, t.id).where(sql`${t.state} IN ('pending_consent','inspecting','reviewed','failed')`),
    index("project_registration_intent_host").on(t.executionHostId),
    index("project_registration_intent_consent_owner")
      .on(t.consentOwnerUserId)
      .where(sql`${t.consentOwnerUserId} IS NOT NULL`),
    index("project_registration_intent_committed_project")
      .on(t.committedProjectId)
      .where(sql`${t.committedProjectId} IS NOT NULL`),
    check("project_registration_intents_shape", sql`(${t.locatorDigest} ~ '^[a-f0-9]{64}$')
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
       (${t.state}='committed' OR ${t.manifestSnapshot} IS NOT NULL))))) IS TRUE)`),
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
    check("project_registration_tombstones_shape", sql`(${t.actorKeyDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.actorIntentDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.canonicalDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.confirmationDigest} IS NULL OR ${t.confirmationDigest} ~ '^[a-f0-9]{64}$')`),
  ],
);

export const projectHostOperations = pgTable(
  "project_host_operations",
  {
    isolationCaptureVersion: smallint("isolation_capture_version"),
    isolationDecision: jsonb("isolation_decision").$type<StoredIsolationDecision>(),
    id: uuid("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, { onDelete: "restrict" }),
    registrationIntentId: text("registration_intent_id").references(() => projectRegistrationIntents.id, { onDelete: "restrict" }),
    scopedKey: text("scoped_key").notNull(),
    purpose: text("purpose", { enum: ["registration_inspect","remote_mutation","config_commit","config_push","flow_link_sync",
     "dependency_setup","mcp_probe","provider_observation","checkout_disposal"] }).notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, { onDelete: "restrict" }),
    serviceOwnerRef: text("service_owner_ref"),
    executionHostId: text("execution_host_id").notNull().references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id").notNull(),
    consentEpoch: bigint("consent_epoch", { mode: "bigint" }),
    grantRevision: bigint("grant_revision", { mode: "bigint" }),
    sourceRevision: bigint("source_revision", { mode: "bigint" }),
    checkoutGeneration: integer("checkout_generation"),
    requestDigest: text("request_digest").notNull(),
    requestPayload: jsonb("request_payload").$type<Record<string, unknown>>().notNull(),
    state: text("state", { enum: ["queued","delivering","accepted","succeeded","failed","reconciliation_required","cancelled"] }).notNull(),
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
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    unique("isolation_operation_owner_uq").on(t.id, t.executionHostId, t.hostStoreId),
    check("project_host_operations_isolation_capture_ck", sql`public.valid_isolation_operation_capture(${t.isolationCaptureVersion}, ${t.purpose}, ${t.isolationDecision})`),
    uniqueIndex("project_operation_once").on(t.projectId, t.purpose, t.scopedKey).where(sql`${t.projectId} IS NOT NULL`),
    uniqueIndex("registration_operation_once").on(t.registrationIntentId, t.purpose, t.scopedKey).where(sql`${t.registrationIntentId} IS NOT NULL`),
    index("project_operation_due")
      .on(sql`greatest(${t.nextAttemptAt}, ${t.updatedAt})`, t.id)
      .where(sql`${t.retiredAt} IS NULL AND ${t.nextAttemptAt} IS NOT NULL`),
    index("project_operation_actor")
      .on(t.actorUserId)
      .where(sql`${t.actorUserId} IS NOT NULL`),
    index("project_operation_host").on(t.executionHostId),
    check("project_host_operations_shape", sql`(${t.purpose} IN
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
      AND (${t.retiredAt} IS NULL OR ${t.appliedAt} IS NOT NULL OR ${t.state}='cancelled')`),
  ],
);

export const projectTransferObjects = pgTable(
  "project_transfer_objects",
  {
    id: uuid("id").primaryKey(),
    projectId: text("project_id").references(() => projects.id, { onDelete: "restrict" }),
    registrationIntentId: text("registration_intent_id").references(() => projectRegistrationIntents.id, { onDelete: "restrict" }),
    operationId: uuid("operation_id").references(() => projectHostOperations.id, { onDelete: "restrict" }),
    readScope: jsonb("read_scope").$type<Record<string, unknown>>(),
    executionHostId: text("execution_host_id").notNull().references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id").notNull(),
    direction: text("direction", { enum: ["toHost","fromHost"] }).notNull(),
    authorityDigest: text("authority_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    sha256: text("sha256").notNull(),
    byteLength: bigint("byte_length", { mode: "bigint" }).notNull(),
    sealedAt: timestamp("sealed_at", { withTimezone: true }),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => [
    index("project_transfer_operation").on(t.operationId).where(sql`${t.operationId} IS NOT NULL`),
    index("project_transfer_expiry").on(t.expiresAt),
    index("project_transfer_project")
      .on(t.projectId)
      .where(sql`${t.projectId} IS NOT NULL`),
    index("project_transfer_registration_intent")
      .on(t.registrationIntentId)
      .where(sql`${t.registrationIntentId} IS NOT NULL`),
    index("project_transfer_host").on(t.executionHostId),
    check("project_transfer_read_scope", sql`${t.readScope} IS NULL OR (
      ${t.operationId} IS NULL AND ${t.projectId} IS NOT NULL AND ${t.direction}='fromHost'
      AND jsonb_typeof(${t.readScope})='object' AND octet_length(${t.readScope}::text)<=8192
      AND ${t.readScope}#>>'{arguments,1,projectId}'=${t.projectId}
      AND ${t.readScope}#>>'{arguments,1,hostId}'=${t.executionHostId}
      AND ${t.readScope}#>>'{arguments,1,storeId}'=${t.hostStoreId}) IS TRUE`),
    check("project_transfer_objects_shape", sql`(${t.direction} IN ('toHost','fromHost'))
      AND (${t.authorityDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.requestDigest} ~ '^[a-f0-9]{64}$')
      AND (${t.sha256} ~ '^[a-f0-9]{64}$')
      AND (${t.byteLength} BETWEEN 0 AND 9007199254740991)
      AND (num_nonnulls(${t.projectId},${t.registrationIntentId})=1)
      AND (${t.registrationIntentId} IS NULL OR ${t.operationId} IS NOT NULL)`),
  ],
);

export const projectTransferWindows = pgTable(
  "project_transfer_windows",
  {
    ticketId: uuid("ticket_id").primaryKey(),
    objectId: uuid("object_id").notNull().references(() => projectTransferObjects.id, { onDelete: "cascade" }),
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
    check("project_transfer_windows_shape", sql`(${t.generation}>0)
      AND (${t.startByte}>=0)
      AND (${t.byteLength} BETWEEN 1 AND 8388608)
      AND (${t.sha256} ~ '^[a-f0-9]{64}$')
      AND (${t.body} IS NULL OR octet_length(${t.body})=${t.byteLength})`),
  ],
);

function hostOperationColumns() {
  return {
    executionHostId: text("execution_host_id").references(() => executionHosts.id, { onDelete: "restrict" }),
    hostStoreId: text("host_store_id"),
    hostOperationId: uuid("host_operation_id").references(() => projectHostOperations.id, { onDelete: "restrict" }),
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
    snapshot: jsonb("snapshot").$type<ConfigPersistSnapshot | ManagedConfigSnapshot>().notNull(),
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
    index("config_persist_host_operation").on(t.hostOperationId).where(sql`${t.hostOperationId} IS NOT NULL`),
    check("config_persist_host_scope", sql`(((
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
      AND (${t.settledOperationDigest} IS NULL OR ${t.settledOperationDigest} ~ '^[a-f0-9]{64}$')`),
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
    snapshot: jsonb("snapshot").$type<ConfigPushSnapshot | ManagedPushSnapshot>().notNull(),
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
    index("config_push_host_operation").on(t.hostOperationId).where(sql`${t.hostOperationId} IS NOT NULL`),
    check("config_push_host_scope", sql`(((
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
      AND (${t.settledOperationDigest} IS NULL OR ${t.settledOperationDigest} ~ '^[a-f0-9]{64}$')`),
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

export const standTargets = pgTable(
  "stand_targets",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    companyId: text("company_id")
      .notNull()
      .references(() => companies.id, { onDelete: "restrict" }),
    incarnationId: text("incarnation_id").notNull(),
    configRevision: integer("config_revision").notNull().default(1),
    enabled: boolean("enabled").notNull().default(false),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    incarnation: unique("stand_targets_company_incarnation_unique").on(
      t.companyId,
      t.incarnationId,
    ),
    listing: index("stand_targets_company_created_idx").on(
      t.companyId,
      t.createdAt,
      t.id,
    ),
    revision: check("stand_targets_revision_check", sql`${t.configRevision}>0`),
    identity: check(
      "stand_targets_incarnation_check",
      sql`${t.incarnationId} ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'`,
    ),
  }),
);

export const standTargetRevisions = pgTable(
  "stand_target_revisions",
  {
    targetId: text("target_id")
      .notNull()
      .references(() => standTargets.id, { onDelete: "restrict" }),
    revision: integer("revision").notNull(),
    enabled: boolean("enabled").notNull(),
    connection: jsonb("connection").$type<StandTargetConnection>().notNull(),
    componentIds: jsonb("component_ids").$type<readonly string[]>().notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    authority: jsonb("authority").$type<CompanyGrantWitness>().notNull(),
    deliveryKey: text("delivery_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.targetId, t.revision] }),
    delivery: unique("stand_target_revisions_actor_delivery_unique").on(
      t.actorId,
      t.deliveryKey,
    ),
    shape: check(
      "stand_target_revisions_shape_check",
      sql`${t.revision}>0 AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.deliveryKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND jsonb_typeof(${t.connection})='object' AND jsonb_typeof(${t.authority})='object' AND jsonb_typeof(${t.componentIds})='array' AND jsonb_array_length(${t.componentIds}) BETWEEN 1 AND 32`,
    ),
  }),
);

export const standComponents = pgTable(
  "stand_components",
  {
    targetId: text("target_id").notNull(),
    configRevision: integer("config_revision").notNull(),
    componentId: text("component_id").notNull(),
    canonicalResourceKey: text("canonical_resource_key").notNull(),
    config: jsonb("config").$type<StandComponentConfig>().notNull(),
    runbookSha256: text("runbook_sha256").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.targetId, t.configRevision, t.componentId] }),
    targetRevision: foreignKey({
      name: "stand_components_target_revision_fk",
      columns: [t.targetId, t.configRevision],
      foreignColumns: [
        standTargetRevisions.targetId,
        standTargetRevisions.revision,
      ],
    }).onDelete("restrict"),
    shape: check(
      "stand_components_shape_check",
      sql`(${t.componentId} ~ '^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$' AND ${t.canonicalResourceKey} ~ '^[a-f0-9]{64}$' AND ${t.runbookSha256} ~ '^[a-f0-9]{64}$' AND ${t.config}->>'id'=${t.componentId}) IS TRUE`,
    ),
  }),
);

export const standOperations = pgTable(
  "stand_operations",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    assignmentId: text("assignment_id").notNull(),
    inputRevision: integer("input_revision").notNull(),
    inputSha256: text("input_sha256").notNull(),
    assignmentRevision: integer("assignment_revision").notNull(),
    targetId: text("target_id").notNull(),
    configRevision: integer("config_revision").notNull(),
    componentId: text("component_id").notNull(),
    resourceKey: text("resource_key").notNull(),
    targetIncarnation: text("target_incarnation").notNull(),
    action: text("action", { enum: STAND_ACTIONS }).notNull(),
    initiatingUserId: text("initiating_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    initiatingExecution: jsonb("initiating_execution").$type<
      Readonly<{ agentId: string; runId: string; nodeAttemptId: string | null }>
    >(),
    deliveryKey: text("delivery_key").notNull(),
    deliveryDigest: text("delivery_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    authority: jsonb("authority")
      .$type<readonly CompanyGrantWitness[]>()
      .notNull(),
    effectState: text("effect_state", { enum: STAND_EFFECT_STATES })
      .notNull()
      .default("not_dispatched"),
    verificationState: text("verification_state", {
      enum: STAND_VERIFICATION_STATES,
    })
      .notNull()
      .default("not_checked"),
    disposition: text("disposition", { enum: STAND_DISPOSITIONS })
      .notNull()
      .default("pending"),
    revision: integer("revision").notNull().default(1),
    predecessorId: text("predecessor_id").references(
      (): AnyPgColumn => standOperations.id,
      { onDelete: "restrict" },
    ),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    delivery: unique("stand_operations_assignment_delivery_unique").on(
      t.assignmentId,
      t.initiatingUserId,
      t.deliveryKey,
    ),
    resource: unique("stand_operations_id_resource_unique").on(
      t.id,
      t.resourceKey,
    ),
    observation: unique("stand_operations_observation_identity_unique").on(
      t.id,
      t.targetIncarnation,
      t.resourceKey,
      t.requestDigest,
    ),
    successor: unique("stand_operations_predecessor_unique").on(
      t.predecessorId,
    ),
    assignmentInput: foreignKey({
      name: "stand_operations_input_fk",
      columns: [t.assignmentId, t.inputRevision],
      foreignColumns: [
        specialistInputRevisions.assignmentId,
        specialistInputRevisions.revision,
      ],
    }).onDelete("restrict"),
    component: foreignKey({
      name: "stand_operations_component_fk",
      columns: [t.targetId, t.configRevision, t.componentId],
      foreignColumns: [
        standComponents.targetId,
        standComponents.configRevision,
        standComponents.componentId,
      ],
    }).onDelete("restrict"),
    revisions: check(
      "stand_operations_revisions_check",
      sql`${t.inputRevision}>0 AND ${t.assignmentRevision}>0 AND ${t.revision}>0`,
    ),
    digests: check(
      "stand_operations_digests_check",
      sql`${t.inputSha256} ~ '^[a-f0-9]{64}$' AND ${t.resourceKey} ~ '^[a-f0-9]{64}$' AND ${t.deliveryDigest} ~ '^[a-f0-9]{64}$' AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.deliveryKey} ~ '^[A-Za-z0-9._:-]{8,128}$'`,
    ),
    states: check(
      "stand_operations_states_check",
      sql`${t.action} IN ('inspect','logs','restart','verify') AND ${t.effectState} IN ('not_dispatched','dispatching','confirmed_applied','confirmed_not_applied','unknown') AND ${t.verificationState} IN ('not_checked','healthy','unhealthy','inconclusive') AND ${t.disposition} IN ('pending','proved_applied','proved_not_applied','unresolved_hold','authorized_successor') AND jsonb_typeof(${t.authority})='array'`,
    ),
  }),
);

export const standResourceClaims = pgTable(
  "stand_resource_claims",
  {
    resourceKey: text("canonical_resource_key").primaryKey(),
    operationId: text("operation_id").notNull(),
    ownerId: text("owner_id").notNull(),
    ownerEpoch: bigint("owner_epoch", { mode: "number" }).notNull().default(1),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    unresolved: boolean("unresolved").notNull().default(true),
  },
  (t) => ({
    operation: foreignKey({
      name: "stand_resource_claims_exact_operation_fk",
      columns: [t.operationId, t.resourceKey],
      foreignColumns: [standOperations.id, standOperations.resourceKey],
    }).onDelete("restrict"),
    expiry: index("stand_resource_claims_expiry_idx").on(
      t.unresolved,
      t.expiresAt,
    ),
    epoch: check(
      "stand_resource_claims_epoch_check",
      sql`${t.ownerEpoch} BETWEEN 1 AND 9007199254740991`,
    ),
  }),
);

export const standOperationObservations = pgTable(
  "stand_operation_observations",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    operationId: text("operation_id").notNull(),
    targetIncarnation: text("target_incarnation").notNull(),
    resourceKey: text("resource_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    targetSequence: bigint("target_sequence", { mode: "number" }).notNull(),
    invocationId: text("invocation_id"),
    observedState: text("observed_state", {
      enum: ["active", "inactive", "failed", "unknown"],
    }).notNull(),
    recoveryRevision: integer("recovery_revision"),
    recoveryReadEpoch: bigint("recovery_read_epoch", { mode: "number" }),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    operation: foreignKey({
      name: "stand_operation_observations_identity_fk",
      columns: [
        t.operationId,
        t.targetIncarnation,
        t.resourceKey,
        t.requestDigest,
      ],
      foreignColumns: [
        standOperations.id,
        standOperations.targetIncarnation,
        standOperations.resourceKey,
        standOperations.requestDigest,
      ],
    }).onDelete("restrict"),
    sequence: unique("stand_operation_observations_sequence_unique").on(
      t.operationId,
      t.targetSequence,
    ),
    shape: check(
      "stand_operation_observations_shape_check",
      sql`${t.targetSequence} BETWEEN 1 AND 9007199254740991
        AND (${t.invocationId} IS NULL OR ${t.invocationId} ~ '^[A-Za-z0-9._:-]{1,128}$')
        AND ${t.observedState} IN ('active','inactive','failed','unknown')`,
    ),
    recoveryWitness: check(
      "stand_operation_observations_recovery_check",
      sql`((${t.recoveryRevision} IS NULL AND ${t.recoveryReadEpoch} IS NULL)
        OR (${t.recoveryRevision}>0 AND ${t.recoveryReadEpoch} BETWEEN 1 AND 9007199254740991)) IS TRUE`,
    ),
  }),
);

export const standRecoveryDecisions = pgTable(
  "stand_recovery_decisions",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    operationId: text("operation_id")
      .notNull()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    operationRevision: integer("operation_revision").notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    decision: text("decision", {
      enum: ["hold", "authorize_successor"],
    }).notNull(),
    inspectionIds: jsonb("inspection_ids").$type<readonly string[]>().notNull(),
    reason: text("reason").notNull(),
    authority: jsonb("authority").$type<CompanyGrantWitness>().notNull(),
    deliveryKey: text("delivery_key").notNull(),
    decisionDigest: text("decision_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    delivery: unique("stand_recovery_decisions_delivery_unique").on(
      t.operationId,
      t.actorId,
      t.deliveryKey,
    ),
    revision: unique("stand_recovery_decisions_revision_unique").on(
      t.operationId,
      t.operationRevision,
    ),
    shape: check(
      "stand_recovery_decisions_shape_check",
      sql`${t.operationRevision}>0 AND ${t.decision} IN ('hold','authorize_successor')
        AND ${t.decisionDigest} ~ '^[a-f0-9]{64}$'
        AND ${t.deliveryKey} ~ '^[A-Za-z0-9._:-]{8,128}$'
        AND char_length(${t.reason})<=2000 AND ${t.reason} ~ '[^[:space:]]'
        AND jsonb_typeof(${t.authority})='object'
        AND jsonb_typeof(${t.inspectionIds})='array' AND jsonb_array_length(${t.inspectionIds})<=16`,
    ),
  }),
);

export const standReadClaims = pgTable(
  "stand_read_claims",
  {
    operationId: text("operation_id")
      .notNull()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    purpose: text("purpose", {
      enum: ["reconcile", "logs", "verify"],
    }).notNull(),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    tokenId: text("token_id").references(() => projectTokens.id, {
      onDelete: "cascade",
    }),
    ownerEpoch: bigint("owner_epoch", { mode: "number" }).notNull(),
    authority: jsonb("authority").$type<CompanyGrantWitness>().notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    identity: primaryKey({ columns: [t.operationId, t.purpose] }),
    shape: check(
      "stand_read_claims_shape_check",
      sql`${t.purpose} IN ('reconcile','logs','verify') AND ${t.ownerEpoch} BETWEEN 1 AND 9007199254740991 AND jsonb_typeof(${t.authority})='object'`,
    ),
  }),
);

/** Scheduler-only backoff marker: a refused or unsettled sweep attempt rotates the candidate out of the bounded head. */
export const standRecoveryAttempts = pgTable(
  "stand_recovery_attempts",
  {
    operationId: text("operation_id")
      .primaryKey()
      .references(() => standOperations.id, { onDelete: "cascade" }),
    attempts: integer("attempts").notNull(),
    lastAttemptAt: timestamp("last_attempt_at", {
      withTimezone: true,
    }).notNull(),
    nextAttemptAt: timestamp("next_attempt_at", {
      withTimezone: true,
    }).notNull(),
  },
  (t) => ({
    due: index("stand_recovery_attempts_due_idx").on(t.nextAttemptAt),
    shape: check(
      "stand_recovery_attempts_shape_check",
      sql`${t.attempts} BETWEEN 1 AND 2147483647 AND ${t.nextAttemptAt}>=${t.lastAttemptAt}`,
    ),
  }),
);

export const standAuthorizationPermits = pgTable(
  "stand_authorization_permits",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    operationId: text("operation_id")
      .notNull()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    nonce: text("nonce").notNull(),
    purpose: text("purpose", { enum: STAND_PERMIT_PURPOSES }).notNull(),
    ownerEpoch: bigint("owner_epoch", { mode: "number" }).notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    nonce: unique("stand_authorization_permits_operation_nonce_unique").on(
      t.operationId,
      t.nonce,
    ),
    dispatch: uniqueIndex("stand_authorization_permits_dispatch_unique")
      .on(t.operationId)
      .where(sql`${t.purpose}='dispatch'`),
    shape: check(
      "stand_authorization_permits_shape_check",
      sql`${t.ownerEpoch} BETWEEN 1 AND 9007199254740991 AND ${t.purpose} IN ('dispatch','reconcile','logs','verify')
        AND ${t.nonce} ~ '^[A-Za-z0-9._:-]{8,128}$'
        AND ${t.expiresAt} > ${t.issuedAt} AND ${t.expiresAt} <= ${t.issuedAt} + interval '5 seconds'`,
    ),
  }),
);

export const standOperationReceipts = pgTable(
  "stand_operation_receipts",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    operationId: text("operation_id")
      .notNull()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    targetReceiptRevision: integer("target_receipt_revision").notNull(),
    targetSequence: bigint("target_sequence", { mode: "number" }).notNull(),
    permitId: text("permit_id").references(() => standAuthorizationPermits.id, {
      onDelete: "restrict",
    }),
    receipt: jsonb("receipt").$type<StandTargetReceipt>().notNull(),
    receiptDigest: text("receipt_digest").notNull(),
    capturedAt: timestamp("captured_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revision: unique("stand_operation_receipts_revision_unique").on(
      t.operationId,
      t.targetReceiptRevision,
    ),
    sequence: unique("stand_operation_receipts_sequence_unique").on(
      t.operationId,
      t.targetSequence,
    ),
    shape: check(
      "stand_operation_receipts_shape_check",
      sql`${t.targetReceiptRevision} BETWEEN 1 AND 3
      AND ${t.targetSequence} BETWEEN 1 AND 9007199254740991
      AND ${t.receiptDigest} ~ '^[a-f0-9]{64}$' AND jsonb_typeof(${t.receipt})='object'`,
    ),
  }),
);

export const standVerifications = pgTable(
  "stand_verifications",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    operationId: text("operation_id")
      .notNull()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    effectReceiptId: text("effect_receipt_id").references(
      () => standOperationReceipts.id,
      { onDelete: "restrict" },
    ),
    actorId: text("actor_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    nonce: text("nonce").notNull().unique(),
    ownerEpoch: bigint("owner_epoch", { mode: "number" }).notNull(),
    targetProbeId: text("target_probe_id").notNull().unique(),
    targetSequence: bigint("target_sequence", { mode: "number" }).notNull(),
    state: text("state", {
      enum: ["healthy", "unhealthy", "inconclusive"],
    }).notNull(),
    issuedAt: timestamp("issued_at", { withTimezone: true }).notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    receivedAt: timestamp("received_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    sequence: unique("stand_verifications_operation_sequence_unique").on(
      t.operationId,
      t.targetSequence,
    ),
    shape: check(
      "stand_verifications_shape_check",
      sql`${t.state} IN ('healthy','unhealthy','inconclusive')
      AND ${t.ownerEpoch} BETWEEN 1 AND 9007199254740991 AND ${t.targetSequence} BETWEEN 1 AND 9007199254740991`,
    ),
  }),
);

export const standIncidentEpisodes = pgTable(
  "stand_incident_episodes",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    resourceKey: text("resource_key").notNull(),
    reason: text("reason", {
      enum: ["verification_unhealthy", "verification_inconclusive"],
    }).notNull(),
    state: text("state", { enum: ["open", "resolved"] })
      .notNull()
      .default("open"),
    firstOperationId: text("first_operation_id")
      .notNull()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    lastOperationId: text("last_operation_id")
      .notNull()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    occurrenceCount: integer("occurrence_count").notNull().default(1),
    firstAt: timestamp("first_at", { withTimezone: true }).notNull(),
    lastAt: timestamp("last_at", { withTimezone: true }).notNull(),
    resolvedAt: timestamp("resolved_at", { withTimezone: true }),
    recoveryVerificationId: text("recovery_verification_id").references(
      () => standVerifications.id,
      { onDelete: "restrict" },
    ),
  },
  (t) => ({
    active: uniqueIndex("stand_incident_open_resource_reason_uq")
      .on(t.resourceKey, t.reason)
      .where(sql`${t.state}='open'`),
    timeline: index("stand_incident_resource_timeline_idx").on(
      t.resourceKey,
      t.lastAt,
      t.id,
    ),
    shape: check(
      "stand_incident_episode_shape_check",
      sql`${t.resourceKey} ~ '^[a-f0-9]{64}$'
      AND ${t.reason} IN ('verification_unhealthy','verification_inconclusive')
      AND ${t.occurrenceCount}>0 AND ${t.lastAt}>=${t.firstAt}
      AND ((${t.state}='open' AND ${t.resolvedAt} IS NULL AND ${t.recoveryVerificationId} IS NULL)
        OR (${t.state}='resolved' AND ${t.resolvedAt}>=${t.lastAt} AND ${t.recoveryVerificationId} IS NOT NULL))`,
    ),
  }),
);

export const standRestartApprovals = pgTable(
  "stand_restart_approvals",
  {
    operationId: text("operation_id")
      .primaryKey()
      .references(() => standOperations.id, { onDelete: "restrict" }),
    approvedBy: text("approved_by")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    requestDigest: text("request_digest").notNull(),
    operationRevision: integer("operation_revision").notNull(),
    approvalDigest: text("approval_digest").notNull(),
    deliveryKey: text("delivery_key").notNull(),
    reason: text("reason").notNull(),
    authority: jsonb("authority").$type<CompanyGrantWitness>().notNull(),
    approvedAt: timestamp("approved_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    shape: check(
      "stand_restart_approvals_shape_check",
      sql`${t.operationRevision}>0 AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.approvalDigest} ~ '^[a-f0-9]{64}$' AND ${t.deliveryKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND char_length(${t.reason})<=2000 AND ${t.reason} ~ '[^[:space:]]' AND jsonb_typeof(${t.authority})='object'`,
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

export const agentMemoryVaults = pgTable(
  "agent_memory_vaults",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    agentId: text("agent_id").notNull(),
    projectId: text("project_id"),
    companyId: text("company_id").references(() => companies.id, {
      onDelete: "restrict",
    }),
    generation: bigint("generation", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    noteCount: integer("note_count").notNull().default(0),
    contentChars: integer("content_chars").notNull().default(0),
    contentBytes: integer("content_bytes").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    owner: check(
      "agent_memory_vault_owner_check",
      sql`num_nonnulls(${t.projectId}, ${t.companyId}) = 1 AND ${t.agentId} ~ '^[A-Za-z0-9._-]+:[A-Za-z0-9._-]+$'`,
    ),
    totals: check(
      "agent_memory_vault_totals_check",
      sql`${t.generation} >= 0 AND ${t.noteCount} >= 0 AND ${t.contentChars} >= 0 AND ${t.contentBytes} >= 0`,
    ),
    project: uniqueIndex("agent_memory_vault_project_uq")
      .on(t.projectId, t.agentId)
      .where(sql`${t.projectId} IS NOT NULL`),
    company: uniqueIndex("agent_memory_vault_company_uq")
      .on(t.companyId, t.agentId)
      .where(sql`${t.companyId} IS NOT NULL`),
  }),
);

export const agentMemoryNotes = pgTable(
  "agent_memory_notes",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id")
      .notNull()
      .references(() => agentMemoryVaults.id, {
        onDelete: "restrict",
      }),
    path: text("path").notNull(),
    headRevisionId: text("head_revision_id").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  },
  (t) => ({
    inVault: unique("agent_memory_note_vault_id_uq").on(t.vaultId, t.id),
    activePath: uniqueIndex("agent_memory_note_live_path_uq")
      .on(t.vaultId, sql`${t.path} COLLATE "C"`)
      .where(sql`${t.deletedAt} IS NULL`),
    path: check(
      "agent_memory_note_path_check",
      sql`left(${t.path}, 10) = '/memories/' AND right(${t.path}, 3) = '.md' AND octet_length(${t.path}) <= 512`,
    ),
  }),
);

export const agentMemoryOperations = pgTable(
  "agent_memory_operations",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id")
      .notNull()
      .references(() => agentMemoryVaults.id, {
        onDelete: "restrict",
      }),
    principalKey: text("principal_key").notNull(),
    requestKey: text("request_key").notNull(),
    commandKind: text("command_kind").notNull(),
    commandDigest: text("command_digest").notNull(),
    outcome: text("outcome", { enum: ["applied", "pending"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    inVault: unique("agent_memory_operation_vault_id_uq").on(t.vaultId, t.id),
    request: unique("agent_memory_operation_request_uq").on(
      t.vaultId,
      t.principalKey,
      t.requestKey,
    ),
    receipt: check(
      "agent_memory_operation_receipt_check",
      sql`${t.outcome} IN ('applied', 'pending')
        AND ${t.commandDigest} ~ '^[0-9a-f]{64}$'
        AND ${t.requestKey} ~ '^[A-Za-z0-9_.:-]{8,128}$'`,
    ),
  }),
);

export const agentMemoryRevisions = pgTable(
  "agent_memory_revisions",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    parentRevisionId: text("parent_revision_id"),
    operationId: text("operation_id"),
    path: text("path").notNull(),
    kind: text("kind", {
      enum: ["created", "edited", "renamed", "deleted", "reverted", "redacted"],
    }).notNull(),
    contentSha256: text("content_sha256"),
    sizeChars: integer("size_chars").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    author: jsonb("author").$type<AgentMemoryAuthor>().notNull(),
    sourceRestrictions: jsonb("source_restrictions")
      .$type<AgentMemoryRestriction[]>()
      .notNull()
      .default(sql`'[]'::jsonb`),
    sourceProjectIds: text("source_project_ids")
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    exact: unique("agent_memory_revision_owner_uq").on(
      t.vaultId,
      t.noteId,
      t.id,
    ),
    note: foreignKey({
      name: "agent_memory_revision_note_fk",
      columns: [t.vaultId, t.noteId],
      foreignColumns: [agentMemoryNotes.vaultId, agentMemoryNotes.id],
    }).onDelete("restrict"),
    parent: foreignKey({
      name: "agent_memory_revision_parent_fk",
      columns: [t.vaultId, t.noteId, t.parentRevisionId],
      foreignColumns: [t.vaultId, t.noteId, t.id],
    }).onDelete("restrict"),
    operation: foreignKey({
      name: "agent_memory_revision_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    first: uniqueIndex("agent_memory_revision_first_uq")
      .on(t.noteId)
      .where(sql`${t.parentRevisionId} IS NULL`),
    successor: uniqueIndex("agent_memory_revision_child_uq")
      .on(t.parentRevisionId)
      .where(sql`${t.parentRevisionId} IS NOT NULL`),
    history: index("agent_memory_revision_history_idx").on(
      t.vaultId,
      t.noteId,
      t.createdAt,
      t.id,
    ),
    revision: check(
      "agent_memory_revision_content_check",
      sql`(${t.kind} = 'created') = (${t.parentRevisionId} IS NULL)
        AND (${t.parentRevisionId} IS NULL OR ${t.id} <> ${t.parentRevisionId})
        AND ${t.kind} IN ('created', 'edited', 'renamed', 'deleted', 'reverted', 'redacted')
        AND CASE WHEN ${t.kind} IN ('deleted', 'redacted')
          THEN ${t.contentSha256} IS NULL AND ${t.sizeChars} = 0 AND ${t.sizeBytes} = 0
          ELSE (${t.contentSha256} ~ '^[0-9a-f]{64}$') IS TRUE
            AND ${t.sizeChars} BETWEEN 0 AND 262144 AND ${t.sizeBytes} BETWEEN 0 AND 1048576
          END`,
    ),
    provenance: check(
      "agent_memory_revision_provenance_check",
      sql`jsonb_typeof(${t.author}) = 'object'
        AND (${t.author}->>'kind' IN ('human', 'librarian', 'agent_session', 'operator_import')) IS TRUE
        AND jsonb_typeof(${t.sourceRestrictions}) = 'array'
        AND octet_length(${t.sourceRestrictions}::text) <= 65536
        AND cardinality(${t.sourceProjectIds}) <= 256`,
    ),
  }),
);

export const agentMemoryRevisionPayloads = pgTable(
  "agent_memory_revision_payloads",
  {
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    content: text("content").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.noteId, t.revisionId] }),
    revision: foreignKey({
      name: "agent_memory_payload_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    bytes: check(
      "agent_memory_payload_bytes_check",
      sql`octet_length(${t.content}) <= 1048576`,
    ),
  }),
);

export const agentMemoryRedactions = pgTable(
  "agent_memory_redactions",
  {
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    id: text("id")
      .notNull()
      .default(sql`gen_random_uuid()::text`),
    administratorId: text("administrator_id").notNull(),
    requestKey: text("request_key"),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.noteId, t.revisionId] }),
    id: unique("agent_memory_redaction_id_uq").on(t.id),
    request: unique("agent_memory_redaction_request_uq").on(
      t.administratorId,
      t.requestKey,
    ),
    revision: foreignKey({
      name: "agent_memory_redaction_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    reason: check(
      "agent_memory_redaction_reason_check",
      sql`char_length(btrim(${t.reason})) BETWEEN 1 AND 1024 AND (${t.requestKey} IS NULL OR ${t.requestKey} ~ '^[A-Za-z0-9_.:-]{8,128}$')`,
    ),
  }),
);

export const agentMemoryOperationRevisions = pgTable(
  "agent_memory_operation_revisions",
  {
    vaultId: text("vault_id").notNull(),
    operationId: text("operation_id").notNull(),
    role: text("role", { enum: ["base", "result"] }).notNull(),
    ordinal: integer("ordinal").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.operationId, t.role, t.ordinal] }),
    operation: foreignKey({
      name: "agent_memory_operation_ref_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    revision: foreignKey({
      name: "agent_memory_operation_ref_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    ref: check(
      "agent_memory_operation_ref_check",
      sql`${t.role} IN ('base', 'result') AND ${t.ordinal} BETWEEN 0 AND 1023`,
    ),
  }),
);

export const agentMemoryInjections = pgTable(
  "agent_memory_injections",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id")
      .notNull()
      .references(() => agentMemoryVaults.id, {
        onDelete: "restrict",
      }),
    runId: text("run_id").notNull(),
    nodeAttemptId: text("node_attempt_id"),
    sessionKey: text("session_key").notNull(),
    protocolVersion: text("protocol_version").notNull(),
    protocolSha256: text("protocol_sha256").notNull(),
    tree: jsonb("tree").$type<AgentMemoryTreeDescriptor>().notNull(),
    indexNoteId: text("index_note_id"),
    indexRevisionId: text("index_revision_id"),
    descriptorDigest: text("descriptor_digest").notNull(),
    renderedChars: integer("rendered_chars").notNull(),
    applicationState: text("application_state", {
      enum: ["staged", "applied", "retired"],
    })
      .notNull()
      .default("staged"),
    applicationReceiptId: text("application_receipt_id"),
    requiresReviewAtLaunch: boolean("requires_review_at_launch")
      .notNull()
      .default(true),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    session: unique("agent_memory_injection_session_uq").on(
      t.runId,
      t.sessionKey,
    ),
    indexRevision: foreignKey({
      name: "agent_memory_injection_index_fk",
      columns: [t.vaultId, t.indexNoteId, t.indexRevisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    descriptor: check(
      "agent_memory_injection_descriptor_check",
      sql`(${t.indexNoteId} IS NULL) = (${t.indexRevisionId} IS NULL)
        AND ${t.protocolSha256} ~ '^[0-9a-f]{64}$'
        AND ${t.descriptorDigest} ~ '^[0-9a-f]{64}$'
        AND ${t.renderedChars} BETWEEN 1 AND 262144
        AND jsonb_typeof(${t.tree}) = 'object'`,
    ),
    application: check(
      "agent_memory_injection_application_check",
      sql`${t.applicationState} IN ('staged', 'applied', 'retired')
        AND (${t.applicationState} = 'applied') = (${t.applicationReceiptId} IS NOT NULL)`,
    ),
  }),
);

export const agentMemoryCutover = pgTable(
  "agent_memory_cutover",
  {
    singleton: boolean("singleton").primaryKey().default(true),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    activatedAt: timestamp("activated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    active: check(
      "agent_memory_cutover_active_check",
      sql`${t.singleton} AND ${t.generation} > 0`,
    ),
  }),
);

export const agentMemoryImportReceipts = pgTable(
  "agent_memory_import_receipts",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    sourceKind: text("source_kind", {
      enum: ["note", "run_snapshot"],
    }).notNull(),
    sourceIdentity: text("source_identity").notNull(),
    sourceProjectId: text("source_project_id"),
    sourceAgentId: text("source_agent_id"),
    sourceDigest: text("source_digest"),
    sourceBytes: integer("source_bytes"),
    state: text("state", {
      enum: [
        "inventoried",
        "imported",
        "verified",
        "cleaned",
        "missing",
        "mismatched",
      ],
    }).notNull(),
    vaultId: text("vault_id"),
    noteId: text("note_id"),
    revisionId: text("revision_id"),
    runId: text("run_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    source: unique("agent_memory_import_source_uq").on(
      t.generation,
      t.sourceKind,
      t.sourceIdentity,
    ),
    revision: foreignKey({
      name: "agent_memory_import_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    noteOwner: check(
      "agent_memory_import_note_owner_check",
      sql`num_nonnulls(${t.sourceProjectId}, ${t.sourceAgentId}) = 0
        OR (${t.sourceKind} = 'note' AND coalesce(length(${t.sourceProjectId}), 0) > 0
          AND coalesce(length(${t.sourceAgentId}), 0) > 0)`,
    ),
    witness: check(
      "agent_memory_import_witness_check",
      sql`${t.generation} > 0
        AND ${t.sourceKind} IN ('note', 'run_snapshot')
        AND ${t.state} IN ('inventoried', 'imported', 'verified', 'cleaned', 'missing', 'mismatched')
        AND num_nonnulls(${t.vaultId}, ${t.noteId}, ${t.revisionId}) IN (0, 3)
        AND (${t.sourceKind} = 'run_snapshot') = (${t.runId} IS NOT NULL)
        AND (${t.sourceDigest} IS NULL OR ${t.sourceDigest} ~ '^[0-9a-f]{64}$')
        AND (${t.sourceBytes} IS NULL OR ${t.sourceBytes} >= 0)`,
    ),
  }),
);

export const agentMemoryImportPayloads = pgTable(
  "agent_memory_import_payloads",
  {
    receiptId: text("receipt_id")
      .primaryKey()
      .references(() => agentMemoryImportReceipts.id, {
        onDelete: "restrict",
      }),
    content: text("content").notNull(),
  },
);

export const agentMemoryNoteIndex = pgTable(
  "agent_memory_note_index",
  {
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    path: text("path").notNull(),
    basenameKey: text("basename_key").notNull(),
    tags: jsonb("tags").$type<string[]>().notNull(),
    aliases: jsonb("aliases").$type<string[]>().notNull(),
    aliasKeys: jsonb("alias_keys").$type<string[]>().notNull(),
    headings: jsonb("headings").$type<string[]>().notNull(),
    state: text("state", { enum: ["ready", "repair"] }).notNull(),
    document: tsvector("document").notNull(),
    // 4000-char prefix indexed by 0441 GIN FTS/trigram expression indexes (which live in SQL because @dbml/core rejects expression indexes).
    bodySnippet: text("body_snippet"),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.noteId] }),
    ownedVersion: unique("agent_memory_index_head_version_uq").on(
      t.vaultId,
      t.noteId,
      t.revisionId,
    ),
    path: unique("agent_memory_index_live_path_uq").on(t.vaultId, t.path),
    lookup: index("agent_memory_index_basename_idx").on(
      t.vaultId,
      t.basenameKey,
    ),
    tags: index("agent_memory_index_tags_gin").using("gin", t.tags),
    aliases: index("agent_memory_index_alias_keys_gin").using(
      "gin",
      t.aliasKeys,
    ),
    lexical: index("agent_memory_index_document_gin").using("gin", t.document),
    exactRevision: foreignKey({
      name: "agent_memory_index_revision_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    metadata: check(
      "agent_memory_index_metadata_check",
      sql`
      ${t.state} IN ('ready','repair')
      AND jsonb_typeof(${t.tags})='array' AND jsonb_array_length(${t.tags}) <= 64
      AND jsonb_typeof(${t.aliases})='array' AND jsonb_array_length(${t.aliases}) <= 64
      AND jsonb_typeof(${t.aliasKeys})='array' AND jsonb_array_length(${t.aliasKeys}) = jsonb_array_length(${t.aliases})
      AND jsonb_typeof(${t.headings})='array' AND jsonb_array_length(${t.headings}) <= 512`,
    ),
  }),
);

export const agentMemoryNoteLinks = pgTable(
  "agent_memory_note_links",
  {
    vaultId: text("vault_id").notNull(),
    sourceNoteId: text("source_note_id").notNull(),
    sourceRevisionId: text("source_revision_id").notNull(),
    raw: text("raw").notNull(),
    kind: text("kind", {
      enum: ["note", "task", "run", "brain", "knowledge", "repo", "unresolved"],
    }).notNull(),
    target: text("target").notNull(),
    fragment: text("fragment"),
    lookupPath: text("lookup_path"),
    lookupKey: text("lookup_key"),
    targetNoteId: text("target_note_id"),
    state: text("state", {
      enum: ["resolved", "unresolved", "pointer"],
    }).notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.sourceNoteId, t.raw] }),
    backlinks: index("agent_memory_link_target_idx").on(
      t.vaultId,
      t.targetNoteId,
    ),
    liveSource: foreignKey({
      name: "agent_memory_link_projection_fk",
      columns: [t.vaultId, t.sourceNoteId, t.sourceRevisionId],
      foreignColumns: [
        agentMemoryNoteIndex.vaultId,
        agentMemoryNoteIndex.noteId,
        agentMemoryNoteIndex.revisionId,
      ],
    }).onDelete("cascade"),
    targetNote: foreignKey({
      name: "agent_memory_link_same_vault_target_fk",
      columns: [t.vaultId, t.targetNoteId],
      foreignColumns: [agentMemoryNotes.vaultId, agentMemoryNotes.id],
    }).onDelete("restrict"),
    shape: check(
      "agent_memory_link_shape_check",
      sql`
      octet_length(${t.raw}) BETWEEN 1 AND 512
      AND ${t.kind} IN ('note','task','run','brain','knowledge','repo','unresolved')
      AND ${t.state} IN ('resolved','unresolved','pointer')
      AND ((${t.kind}='note')=(num_nonnulls(${t.lookupPath},${t.lookupKey})=2))
      AND ((${t.state}='resolved')=(${t.targetNoteId} IS NOT NULL))
      AND (${t.targetNoteId} IS NULL OR ${t.kind}='note')`,
    ),
  }),
);

export const agentMemoryProposals = pgTable(
  "agent_memory_proposals",
  {
    id: text("id")
      .primaryKey()
      .default(sql`gen_random_uuid()::text`),
    vaultId: text("vault_id").notNull(),
    operationId: text("operation_id").notNull(),
    author: jsonb("author").$type<AgentMemoryAuthor>().notNull(),
    sourceProjectIds: text("source_project_ids").array().notNull(),
    sourceRestrictions: jsonb("source_restrictions")
      .$type<AgentMemoryRestriction[]>()
      .notNull(),
    changes: jsonb("changes").$type<AgentMemoryProposedChange[]>().notNull(),
    state: text("state", {
      enum: ["pending", "accepted", "rejected", "redacted"],
    })
      .notNull()
      .default("pending"),
    version: integer("version").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    decidedAt: timestamp("decided_at", { withTimezone: true }),
    reviewerId: text("reviewer_id"),
    decisionKey: text("decision_key"),
    decisionReason: text("decision_reason"),
    appliedOperationId: text("applied_operation_id"),
  },
  (t) => ({
    inVault: unique("agent_memory_proposal_vault_id_uq").on(t.vaultId, t.id),
    operation: unique("agent_memory_proposal_operation_uq").on(t.operationId),
    operationOwner: foreignKey({
      name: "agent_memory_proposal_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    appliedOperation: foreignKey({
      name: "agent_memory_proposal_applied_operation_fk",
      columns: [t.vaultId, t.appliedOperationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
    queue: index("agent_memory_proposal_queue_idx")
      .on(t.vaultId, t.createdAt, t.id)
      .where(sql`${t.state}='pending'`),
    decisionReasonShape: check(
      "agent_memory_proposal_decision_reason_check",
      sql`${t.decisionReason} IS NULL OR (
        ${t.state} IN ('accepted','rejected')
        AND char_length(${t.decisionReason}) BETWEEN 1 AND 2000
        AND ${t.decisionReason} !~ '^[[:space:]]|[[:space:]]$'
      )`,
    ),
    shape: check(
      "agent_memory_proposal_shape_check",
      sql`
      ${t.state} IN ('pending','accepted','rejected','redacted')
      AND (${t.state}='pending')=(${t.version}=1)
      AND ${t.version} BETWEEN 1 AND 2
      AND (${t.state}='pending')=(${t.decidedAt} IS NULL)
      AND (${t.state}='accepted')=(${t.appliedOperationId} IS NOT NULL)
      AND ((${t.state} IN ('accepted','rejected'))=(num_nonnulls(${t.reviewerId}, ${t.decisionKey})=2))
      AND cardinality(${t.sourceProjectIds})<=256
      AND jsonb_typeof(${t.author})='object'
      AND jsonb_typeof(${t.sourceRestrictions})='array' AND octet_length(${t.sourceRestrictions}::text)<=65536
      AND jsonb_typeof(${t.changes})='array' AND jsonb_array_length(${t.changes}) BETWEEN 1 AND 1024
    `,
    ),
  }),
);

export const agentMemoryProposalPayloads = pgTable(
  "agent_memory_proposal_payloads",
  {
    vaultId: text("vault_id").notNull(),
    proposalId: text("proposal_id").notNull(),
    command: jsonb("command").notNull(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.vaultId, t.proposalId] }),
    proposal: foreignKey({
      name: "agent_memory_proposal_payload_owner_fk",
      columns: [t.vaultId, t.proposalId],
      foreignColumns: [agentMemoryProposals.vaultId, agentMemoryProposals.id],
    }).onDelete("restrict"),
    commandBound: check(
      "agent_memory_proposal_command_check",
      sql`jsonb_typeof(${t.command})='object' AND octet_length(${t.command}::text)<=4200000`,
    ),
  }),
);

export const agentMemoryTaintedRuns = pgTable("agent_memory_tainted_runs", {
  runId: text("run_id").primaryKey(),
});

export const agentMemoryExternalTasks = pgTable("agent_memory_external_tasks", {
  taskId: text("task_id").primaryKey(),
});

export const agentMemoryPromotions = pgTable(
  "agent_memory_promotions",
  {
    operationId: text("operation_id").primaryKey(),
    vaultId: text("vault_id").notNull(),
    noteId: text("note_id").notNull(),
    revisionId: text("revision_id").notNull(),
    proposalId: text("proposal_id").notNull(),
  },
  (t) => ({
    source: foreignKey({
      name: "agent_memory_promotion_source_fk",
      columns: [t.vaultId, t.noteId, t.revisionId],
      foreignColumns: [
        agentMemoryRevisions.vaultId,
        agentMemoryRevisions.noteId,
        agentMemoryRevisions.id,
      ],
    }).onDelete("restrict"),
    operation: foreignKey({
      name: "agent_memory_promotion_operation_fk",
      columns: [t.vaultId, t.operationId],
      foreignColumns: [agentMemoryOperations.vaultId, agentMemoryOperations.id],
    }).onDelete("restrict"),
  }),
);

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

export const spaces = pgTable(
  "spaces",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    slug: text("slug").notNull().unique(),
    name: text("name").notNull(),
    description: text("description").notNull().default(""),
    status: text("status", { enum: SPACE_STATUSES })
      .notNull()
      .default("active"),
    scopeGeneration: integer("scope_generation").notNull().default(1),
    revision: integer("revision").notNull().default(1),
    retiredAt: timestamp("retired_at", { withTimezone: true, mode: "date" }),
    retiredByUserId: text("retired_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    ownerFrozenAt: timestamp("owner_frozen_at", {
      withTimezone: true,
      mode: "date",
    }),
    ambientCompanyKnowledgeEnabled: boolean("ambient_company_knowledge_enabled")
      .notNull()
      .default(true),
    createdByUserId: text("created_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    statusUpdatedIdx: index("spaces_status_updated_idx").on(
      t.status,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    statusCheck: check(
      "spaces_status_check",
      sql`${t.status} IN ('active','retired')`,
    ),
    shapeCheck: check(
      "spaces_shape_check",
      sql`(${t.slug} ~ '^[a-z0-9][a-z0-9-]{0,62}[a-z0-9]$' AND length(trim(${t.name})) BETWEEN 1 AND 120 AND length(${t.description}) <= 4000 AND ${t.scopeGeneration} >= 1 AND ${t.revision} >= 1 AND ((${t.status} = 'retired') = (${t.retiredAt} IS NOT NULL))) IS TRUE`,
    ),
  }),
);

export const spaceMembers = pgTable(
  "space_members",
  {
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    role: text("role", { enum: SPACE_ROLES }).notNull(),
    addedByUserId: text("added_by_user_id").references(() => users.id, {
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
    pk: primaryKey({ columns: [t.spaceId, t.userId] }),
    userIdx: index("space_members_user_idx").on(t.userId, t.spaceId),
    roleCheck: check(
      "space_members_role_check",
      sql`${t.role} IN ('owner','contributor','reader')`,
    ),
  }),
);

export const spaceProjects = pgTable(
  "space_projects",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    status: text("status", { enum: SPACE_PROJECT_STATUSES })
      .notNull()
      .default("active"),
    roleLabel: text("role_label"),
    addedByUserId: text("added_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    addedInGeneration: integer("added_in_generation").notNull(),
    withdrawnAt: timestamp("withdrawn_at", {
      withTimezone: true,
      mode: "date",
    }),
    withdrawnByUserId: text("withdrawn_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceProjectUq: unique("space_projects_space_project_uq").on(
      t.spaceId,
      t.projectId,
    ),
    projectIdx: index("space_projects_project_idx").on(
      t.projectId,
      t.spaceId,
      t.status,
    ),
    statusCheck: check(
      "space_projects_status_check",
      sql`${t.status} IN ('active','withdrawn')`,
    ),
    shapeCheck: check(
      "space_projects_shape_check",
      sql`(${t.addedInGeneration} >= 1 AND (${t.roleLabel} IS NULL OR length(trim(${t.roleLabel})) BETWEEN 1 AND 64) AND ((${t.status} = 'withdrawn') = (${t.withdrawnAt} IS NOT NULL))) IS TRUE`,
    ),
  }),
);

export const spaceReferences = pgTable(
  "space_references",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    refKind: text("ref_kind", { enum: SPACE_REFERENCE_KINDS }).notNull(),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    targetId: text("target_id").notNull(),
    targetRevision: integer("target_revision"),
    targetDigest: text("target_digest"),
    addedByUserId: text("added_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceIdx: index("space_references_space_idx").on(
      t.spaceId,
      t.createdAt.desc(),
    ),
    kindCheck: check(
      "space_references_kind_check",
      sql`${t.refKind} IN ('knowledge','artifact','discussion','task','external')`,
    ),
    shapeCheck: check(
      "space_references_shape_check",
      sql`(length(trim(${t.targetId})) BETWEEN 1 AND 256 AND (${t.targetRevision} IS NULL OR ${t.targetRevision} >= 1) AND (${t.targetDigest} IS NULL OR ${t.targetDigest} ~ '^[a-f0-9]{64}$')) IS TRUE`,
    ),
  }),
);

export const spaceOrphanRecoveries = pgTable(
  "space_orphan_recoveries",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    recoveredByAdminId: text("recovered_by_admin_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    grantedOwnerUserId: text("granted_owner_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    reason: text("reason").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    spaceIdx: index("space_orphan_recoveries_space_idx").on(
      t.spaceId,
      t.createdAt.desc(),
    ),
    reasonCheck: check(
      "space_orphan_recoveries_reason_check",
      sql`length(trim(${t.reason})) BETWEEN 1 AND 2000`,
    ),
  }),
);

export const spaceIdempotencyRecords = pgTable(
  "space_idempotency_records",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    principalUserId: text("principal_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    spaceId: text("space_id").references(() => spaces.id, {
      onDelete: "cascade",
    }),
    scopeKind: text("scope_kind", { enum: SPACE_IDEMPOTENCY_SCOPES }).notNull(),
    resourceId: text("resource_id").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    responseStatus: integer("response_status").notNull(),
    responseJson: jsonb("response_json")
      .$type<Record<string, unknown>>()
      .notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    keyUq: unique("space_idempotency_records_key_uq").on(
      t.principalUserId,
      t.scopeKind,
      t.resourceId,
      t.idempotencyKey,
    ),
    expiresIdx: index("space_idempotency_records_expires_idx").on(t.expiresAt),
    shapeCheck: check(
      "space_idempotency_records_shape_check",
      sql`(${t.scopeKind} IN ('space','discussion','proposal','initiative','review','release_set','release_step','relation') AND length(trim(${t.resourceId})) BETWEEN 1 AND 128 AND ${t.idempotencyKey} ~ '^[A-Za-z0-9._:-]{8,128}$' AND ${t.requestDigest} ~ '^[a-f0-9]{64}$') IS TRUE`,
    ),
  }),
);

// Phase 2 (0421, ADR-229): durable Product discussions (unbound | project | space),
// seq-ordered messages, per-viewer archive/read cursor, and idle-only bind preview/receipt.
export const spaceDiscussions = pgTable(
  "space_discussions",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    scopeKind: text("scope_kind", {
      enum: SPACE_DISCUSSION_SCOPE_KINDS,
    }).notNull(),
    spaceId: text("space_id").references(() => spaces.id, {
      onDelete: "cascade",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "cascade",
    }),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "cascade",
    }),
    title: text("title").notNull(),
    status: text("status", { enum: SPACE_DISCUSSION_STATUSES })
      .notNull()
      .default("open"),
    scopeGeneration: integer("scope_generation").notNull().default(1),
    contextEpoch: integer("context_epoch").notNull().default(1),
    lastEventSeq: bigint("last_event_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    revision: integer("revision").notNull().default(1),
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
    spaceIdx: index("space_discussions_space_idx").on(
      t.spaceId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    projectIdx: index("space_discussions_project_idx").on(
      t.projectId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    ownerIdx: index("space_discussions_owner_idx").on(
      t.ownerUserId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    scopeKindCheck: check(
      "space_discussions_scope_kind_check",
      sql`${t.scopeKind} IN ('unbound','project','space')`,
    ),
    statusCheck: check(
      "space_discussions_status_check",
      sql`${t.status} IN ('open','closed')`,
    ),
    shapeCheck: check(
      "space_discussions_shape_check",
      sql`(length(trim(${t.title})) BETWEEN 1 AND 200 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND ${t.lastEventSeq} >= 0 AND ${t.revision} >= 1 AND ((${t.scopeKind} = 'unbound' AND ${t.ownerUserId} IS NOT NULL AND ${t.spaceId} IS NULL AND ${t.projectId} IS NULL) OR (${t.scopeKind} = 'project' AND ${t.projectId} IS NOT NULL AND ${t.spaceId} IS NULL) OR (${t.scopeKind} = 'space' AND ${t.spaceId} IS NOT NULL AND ${t.projectId} IS NULL))) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionMessages = pgTable(
  "space_discussion_messages",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    role: text("role", { enum: SPACE_DISCUSSION_MESSAGE_ROLES }).notNull(),
    authorUserId: text("author_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    turnId: text("turn_id"),
    scopeGeneration: integer("scope_generation").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    body: text("body").notNull(),
    visibilityRefs: jsonb("visibility_refs")
      .$type<SpaceDiscussionVisibilityRef[]>()
      .notNull()
      .default([]),
    restrictedOnBind: boolean("restricted_on_bind").notNull().default(false),
    clientMessageId: text("client_message_id"),
    structuredAsk: jsonb("structured_ask").$type<SpaceQuestion>(),
    structuredAskRecipientId: text("structured_ask_recipient_id"),
    structuredAskAnswer: jsonb(
      "structured_ask_answer",
    ).$type<SpaceQuestionAnswer>(),
    askResponseToId: text("ask_response_to_id"),
    hasAttachments: boolean("has_attachments").notNull().default(false),
    attachmentDigest: text("attachment_digest"),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    discSeqUq: unique("space_discussion_messages_disc_seq_uq").on(
      t.discussionId,
      t.seq,
    ),
    discIdUq: unique("space_discussion_messages_disc_id_uq").on(
      t.discussionId,
      t.id,
    ),
    clientMsgUq: uniqueIndex("space_discussion_messages_client_msg_uq")
      .on(t.discussionId, t.authorUserId, t.clientMessageId)
      .where(sql`${t.clientMessageId} IS NOT NULL`),
    askResponseOwner: foreignKey({
      name: "space_discussion_messages_ask_response_fk",
      columns: [t.discussionId, t.askResponseToId],
      foreignColumns: [t.discussionId, t.id],
    }).onDelete("cascade"),
    askResponseUnique: uniqueIndex("space_discussion_messages_ask_response_uq")
      .on(t.discussionId, t.askResponseToId)
      .where(sql`${t.askResponseToId} IS NOT NULL`),
    structuredAskShape: check(
      "space_discussion_messages_structured_ask_shape_check",
      sql`(((${t.structuredAsk} IS NULL AND ${t.structuredAskRecipientId} IS NULL AND ${t.structuredAskAnswer} IS NULL)
        OR (${t.role} = 'assistant' AND ${t.turnId} IS NOT NULL AND length(${t.structuredAskRecipientId}) BETWEEN 1 AND 192
          AND jsonb_typeof(${t.structuredAsk}) = 'object' AND jsonb_typeof(${t.structuredAsk}->'schema') = 'object'
          AND ${t.structuredAsk}->'schema'->>'kind' = 'structured_ask'
          AND (${t.structuredAskAnswer} IS NULL OR (jsonb_typeof(${t.structuredAskAnswer}->'response'->'answers') = 'object'
            AND ${t.structuredAskAnswer}->>'userId' = ${t.structuredAskRecipientId}
            AND (${t.structuredAskAnswer}->'additionalNote' = 'null'::jsonb OR length(${t.structuredAskAnswer}->>'additionalNote') BETWEEN 1 AND 2000)))))
        AND (${t.askResponseToId} IS NULL OR (${t.role} = 'user' AND ${t.structuredAsk} IS NULL AND ${t.askResponseToId} <> ${t.id}))) IS TRUE`,
    ),
    seqIdx: index("space_discussion_messages_seq_idx").on(
      t.discussionId,
      t.seq.desc(),
    ),
    roleCheck: check(
      "space_discussion_messages_role_check",
      sql`${t.role} IN ('user','assistant','system')`,
    ),
    shapeCheck: check(
      "space_discussion_messages_shape_check",
      sql`(${t.seq} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND ((length(${t.body}) BETWEEN 1 AND 60000) OR (${t.hasAttachments} = true AND length(${t.body}) = 0)) AND jsonb_typeof(${t.visibilityRefs}) = 'array') IS TRUE`,
    ),
  }),
);

export const spaceDiscussionViewerStates = pgTable(
  "space_discussion_viewer_states",
  {
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
    readThroughSeq: bigint("read_through_seq", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    revision: integer("revision").notNull().default(1),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.discussionId, t.userId] }),
    userIdx: index("space_discussion_viewer_user_idx").on(
      t.userId,
      t.archivedAt,
      t.updatedAt.desc(),
    ),
    shapeCheck: check(
      "space_discussion_viewer_states_shape_check",
      sql`(${t.readThroughSeq} >= 0 AND ${t.revision} >= 1) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionBindPreviews = pgTable(
  "space_discussion_bind_previews",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    actorUserId: text("actor_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    oldScopeGeneration: integer("old_scope_generation").notNull(),
    targetScopeKind: text("target_scope_kind", {
      enum: SPACE_DISCUSSION_TARGET_SCOPE_KINDS,
    }).notNull(),
    targetScopeId: text("target_scope_id").notNull(),
    targetAudienceGeneration: integer("target_audience_generation").notNull(),
    watermarkSeq: bigint("watermark_seq", { mode: "bigint" }).notNull(),
    eligibleMessageIdsDigest: text("eligible_message_ids_digest").notNull(),
    tokenDigest: text("token_digest").notNull(),
    expiresAt: timestamp("expires_at", {
      withTimezone: true,
      mode: "date",
    }).notNull(),
    consumedAt: timestamp("consumed_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    tokenUq: unique("space_discussion_bind_previews_token_uq").on(
      t.tokenDigest,
    ),
    discIdx: index("space_discussion_bind_previews_disc_idx").on(
      t.discussionId,
      t.createdAt.desc(),
    ),
    expiresIdx: index("space_discussion_bind_previews_expires_idx").on(
      t.expiresAt,
    ),
    shapeCheck: check(
      "space_discussion_bind_previews_shape_check",
      sql`(${t.oldScopeGeneration} >= 1 AND ${t.targetScopeKind} IN ('project','space') AND length(trim(${t.targetScopeId})) BETWEEN 1 AND 128 AND ${t.targetAudienceGeneration} >= 1 AND ${t.watermarkSeq} >= 0 AND ${t.eligibleMessageIdsDigest} ~ '^[a-f0-9]{64}$' AND ${t.tokenDigest} ~ '^[a-f0-9]{64}$') IS TRUE`,
    ),
  }),
);

export const spaceDiscussionBindReceipts = pgTable(
  "space_discussion_bind_receipts",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    previewId: text("preview_id").references(
      () => spaceDiscussionBindPreviews.id,
      { onDelete: "set null" },
    ),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    oldScopeKind: text("old_scope_kind", { enum: ["unbound"] }).notNull(),
    oldScopeGeneration: integer("old_scope_generation").notNull(),
    newScopeKind: text("new_scope_kind", {
      enum: SPACE_DISCUSSION_TARGET_SCOPE_KINDS,
    }).notNull(),
    newScopeId: text("new_scope_id").notNull(),
    newScopeGeneration: integer("new_scope_generation").notNull(),
    watermarkSeq: bigint("watermark_seq", { mode: "bigint" }).notNull(),
    restrictedCount: integer("restricted_count").notNull().default(0),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    discGenUq: unique("space_discussion_bind_receipts_disc_gen_uq").on(
      t.discussionId,
      t.newScopeGeneration,
    ),
    discIdx: index("space_discussion_bind_receipts_disc_idx").on(
      t.discussionId,
      t.createdAt.desc(),
    ),
    shapeCheck: check(
      "space_discussion_bind_receipts_shape_check",
      sql`(${t.oldScopeKind} = 'unbound' AND ${t.oldScopeGeneration} >= 1 AND ${t.newScopeKind} IN ('project','space') AND length(trim(${t.newScopeId})) BETWEEN 1 AND 128 AND ${t.newScopeGeneration} > ${t.oldScopeGeneration} AND ${t.watermarkSeq} >= 0 AND ${t.restrictedCount} >= 0) IS TRUE`,
    ),
  }),
);

// Phase 2 (0422, ADR-229): isolated scoped Space Librarian turns, observed source disclosure sets,
// and pointer-only SSE event log.
export const spaceDiscussionTurns = pgTable(
  "space_discussion_turns",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    triggerMessageId: text("trigger_message_id").notNull(),
    attemptSeq: integer("attempt_seq").notNull().default(1),
    retriedFromTurnId: text("retried_from_turn_id").references(
      (): AnyPgColumn => spaceDiscussionTurns.id,
      { onDelete: "set null" },
    ),
    requestedByUserId: text("requested_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    runId: text("run_id").references(() => runs.id, { onDelete: "set null" }),
    status: text("status", { enum: SPACE_DISCUSSION_TURN_STATUSES })
      .notNull()
      .default("queued"),
    scopeGeneration: integer("scope_generation").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    selectedProjectIds: jsonb("selected_project_ids")
      .$type<string[]>()
      .notNull()
      .default([]),
    runnerId: text("runner_id").references(() => platformAcpRunners.id, {
      onDelete: "set null",
    }),
    responseMessageId: text("response_message_id"),
    errorCode: text("error_code"),
    errorReason: text("error_reason"),
    stopOutcome: jsonb("stop_outcome_json").$type<{
      status: "failed" | "cancelled" | "timed_out" | "stale_scope";
      errorCode: string;
      errorReason: string;
    }>(),
    startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
    finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
    deadlineAt: timestamp("deadline_at", { withTimezone: true, mode: "date" }),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    triggerMessageFk: foreignKey({
      name: "space_discussion_turns_trigger_msg_fk",
      columns: [t.discussionId, t.triggerMessageId],
      foreignColumns: [
        spaceDiscussionMessages.discussionId,
        spaceDiscussionMessages.id,
      ],
    }).onDelete("cascade"),
    attemptUq: unique("space_discussion_turns_attempt_uq").on(
      t.discussionId,
      t.triggerMessageId,
      t.attemptSeq,
    ),
    oneActiveUq: uniqueIndex("space_discussion_turns_one_active_uq")
      .on(t.discussionId)
      .where(sql`${t.status} IN ('queued','running')`),
    discIdx: index("space_discussion_turns_disc_idx").on(
      t.discussionId,
      t.createdAt.desc(),
    ),
    userDayIdx: index("space_discussion_turns_user_day_idx").on(
      t.requestedByUserId,
      t.createdAt.desc(),
    ),
    statusCheck: check(
      "space_discussion_turns_status_check",
      sql`${t.status} IN ('queued','running','completed','failed','cancelled','timed_out','stale_scope')`,
    ),
    shapeCheck: check(
      "space_discussion_turns_shape_check",
      sql`(${t.attemptSeq} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND jsonb_typeof(${t.selectedProjectIds}) = 'array') IS TRUE`,
    ),
    stopOutcomeCheck: check(
      "space_discussion_turns_stop_outcome_check",
      sql`(${t.stopOutcome} IS NULL OR (${t.status} = 'running' AND jsonb_typeof(${t.stopOutcome}) = 'object' AND ${t.stopOutcome}->>'status' IN ('failed','cancelled','timed_out','stale_scope') AND jsonb_typeof(${t.stopOutcome}->'errorCode') = 'string' AND jsonb_typeof(${t.stopOutcome}->'errorReason') = 'string')) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionTurnSources = pgTable(
  "space_discussion_turn_sources",
  {
    id: text("id")
      .primaryKey()
      .$defaultFn(() => crypto.randomUUID()),
    turnId: text("turn_id")
      .notNull()
      .references(() => spaceDiscussionTurns.id, { onDelete: "cascade" }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    sourceKind: text("source_kind", {
      enum: SPACE_DISCUSSION_SOURCE_KINDS,
    }).notNull(),
    sourceId: text("source_id").notNull(),
    sourceRevision: text("source_revision"),
    sourceDigest: text("source_digest"),
    knowledgeRestrictions: jsonb("knowledge_restrictions").$type<
      readonly KnowledgeAccessRestriction[]
    >(),
    restrictionClass: text("restriction_class").notNull(),
    disclosed: boolean("disclosed").notNull().default(true),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    turnIdx: index("space_discussion_turn_sources_turn_idx").on(t.turnId),
    sourceKindCheck: check(
      "space_discussion_turn_sources_kind_check",
      sql`${t.sourceKind} IN ('board','repo_file','brain','company_knowledge','artifact','discussion','reference')`,
    ),
    shapeCheck: check(
      "space_discussion_turn_sources_shape_check",
      sql`(length(trim(${t.sourceId})) BETWEEN 1 AND 256 AND length(trim(${t.restrictionClass})) BETWEEN 1 AND 128) IS TRUE`,
    ),
  }),
);

export const spaceDiscussionEvents = pgTable(
  "space_discussion_events",
  {
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    seq: bigint("seq", { mode: "bigint" }).notNull(),
    eventType: text("event_type", {
      enum: SPACE_DISCUSSION_EVENT_TYPES,
    }).notNull(),
    changeKind: text("change_kind", {
      enum: SPACE_DISCUSSION_CHANGE_KINDS,
    }),
    entityId: text("entity_id"),
    scopeGeneration: integer("scope_generation").notNull(),
    contextEpoch: integer("context_epoch").notNull(),
    occurredAt: timestamp("occurred_at", { withTimezone: true, mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pk: primaryKey({ columns: [t.discussionId, t.seq] }),
    occurredIdx: index("space_discussion_events_occurred_idx").on(t.occurredAt),
    eventTypeCheck: check(
      "space_discussion_events_type_check",
      sql`${t.eventType} IN ('discussion.changed','discussion.reset')`,
    ),
    changeKindCheck: check(
      "space_discussion_events_change_kind_check",
      sql`${t.changeKind} IS NULL OR ${t.changeKind} IN ('message_created','turn_started','turn_settled','proposal_updated','initiative_confirmed','scope_updated','access_revoked')`,
    ),
    shapeCheck: check(
      "space_discussion_events_shape_check",
      sql`(${t.seq} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.contextEpoch} >= 1 AND (${t.entityId} IS NULL OR length(${t.entityId}) BETWEEN 1 AND 128)) IS TRUE`,
    ),
  }),
);

// Shared Space drafts, immutable agreements and the native work they materialize.
export const spaceProposals = pgTable(
  "space_proposals",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    discussionId: text("discussion_id")
      .notNull()
      .references(() => spaceDiscussions.id, { onDelete: "cascade" }),
    status: text("status", { enum: ["draft", "confirmed", "superseded"] })
      .notNull()
      .default("draft"),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    currentRevision: integer("current_revision").notNull().default(1),
    proposedOwnerUserId: text("proposed_owner_user_id").references(
      () => users.id,
      { onDelete: "set null" },
    ),
    linkedInitiativeId: text("linked_initiative_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    discussionIdx: index("space_proposals_discussion_idx").on(
      t.discussionId,
      t.updatedAt.desc(),
      t.id.desc(),
    ),
    oneDraft: uniqueIndex("space_proposals_discussion_draft_uq")
      .on(t.discussionId)
      .where(sql`${t.status} = 'draft'`),
    shape: check(
      "space_proposals_shape_check",
      sql`${t.status} IN ('draft','confirmed','superseded') AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND ${t.currentRevision} >= 1`,
    ),
  }),
);

export const spaceProposalRevisions = pgTable(
  "space_proposal_revisions",
  {
    id: text("id").primaryKey(),
    proposalId: text("proposal_id")
      .notNull()
      .references(() => spaceProposals.id, { onDelete: "cascade" }),
    sourceMessageId: text("source_message_id")
      .notNull()
      .references(() => spaceDiscussionMessages.id, { onDelete: "no action" }),
    turnId: text("turn_id").references(() => spaceDiscussionTurns.id, {
      onDelete: "set null",
    }),
    revision: integer("revision").notNull(),
    scopeGeneration: integer("scope_generation").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    title: text("title").notNull(),
    outcomeSummary: text("outcome_summary").notNull(),
    criteria: jsonb("criteria_json")
      .$type<SpaceProposalPayload["criteria"]>()
      .notNull(),
    items: jsonb("items_json").$type<SpaceProposalPayload["items"]>().notNull(),
    edges: jsonb("edges_json").$type<SpaceProposalPayload["edges"]>().notNull(),
    visibilityRefs: jsonb("visibility_refs")
      .$type<SpaceDiscussionVisibilityRef[]>()
      .notNull(),
    diff: jsonb("diff_json").$type<SpaceProposalDiff>(),
    payloadDigest: text("payload_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    revisionUq: unique("space_proposal_revisions_revision_uq").on(
      t.proposalId,
      t.revision,
    ),
    turnUq: unique("space_proposal_revisions_turn_uq").on(t.turnId),
    shape: check(
      "space_proposal_revisions_shape_check",
      sql`${t.revision} >= 1 AND ${t.scopeGeneration} >= 1 AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND length(trim(${t.title})) BETWEEN 1 AND 200 AND length(${t.outcomeSummary}) <= 8000 AND ${t.payloadDigest} ~ '^[a-f0-9]{64}$' AND jsonb_array_length(${t.criteria}) BETWEEN 1 AND 32 AND jsonb_array_length(${t.items}) BETWEEN 1 AND 100 AND jsonb_array_length(${t.edges}) <= 100`,
    ),
  }),
);

export const spaceInitiatives = pgTable(
  "space_initiatives",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    keySeq: integer("key_seq").notNull(),
    title: text("title").notNull(),
    outcomeSummary: text("outcome_summary").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    status: text("status", {
      enum: [
        "active",
        "held",
        "ready_for_review",
        "returned",
        "accepted",
        "retired",
      ],
    })
      .notNull()
      .default("active"),
    currentAgreementRevision: integer("current_agreement_revision")
      .notNull()
      .default(1),
    currentReviewGeneration: integer("current_review_generation")
      .notNull()
      .default(1),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    originDiscussionId: text("origin_discussion_id").references(
      () => spaceDiscussions.id,
      { onDelete: "set null" },
    ),
    originMessageId: text("origin_message_id").references(
      () => spaceDiscussionMessages.id,
      { onDelete: "set null" },
    ),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    keyUq: unique("space_initiatives_space_key_uq").on(t.spaceId, t.keySeq),
    shape: check(
      "space_initiatives_shape_check",
      sql`${t.keySeq} >= 1 AND ${t.currentAgreementRevision} >= 1 AND ${t.currentReviewGeneration} >= 1 AND ${t.revision} >= 1 AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND ${t.status} IN ('active','held','ready_for_review','returned','accepted','retired')`,
    ),
  }),
);

export const spaceAgreementRevisions = pgTable(
  "space_agreement_revisions",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => spaceInitiatives.id, { onDelete: "cascade" }),
    agreementRevision: integer("agreement_revision").notNull(),
    proposalId: text("proposal_id")
      .notNull()
      .references(() => spaceProposals.id, { onDelete: "no action" }),
    proposalRevision: integer("proposal_revision").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    participatingProjectIds: jsonb("participating_project_ids")
      .$type<string[]>()
      .notNull(),
    criteria: jsonb("criteria_json")
      .$type<SpaceProposalPayload["criteria"]>()
      .notNull(),
    amendmentDiff: jsonb("amendment_diff_json").$type<SpaceProposalDiff>(),
    confirmedByUserId: text("confirmed_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    agreementUq: unique("space_agreement_revisions_revision_uq").on(
      t.initiativeId,
      t.agreementRevision,
    ),
    proposalRevisionFk: foreignKey({
      columns: [t.proposalId, t.proposalRevision],
      foreignColumns: [
        spaceProposalRevisions.proposalId,
        spaceProposalRevisions.revision,
      ],
      name: "space_agreement_proposal_revision_fk",
    }),
    shape: check(
      "space_agreement_revisions_shape_check",
      sql`${t.agreementRevision} >= 1 AND ${t.coverageKind} IN ('deliverable_only','release_coupled')`,
    ),
  }),
);

export const spaceInitiativeConfirmations = pgTable(
  "space_initiative_confirmations",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    proposalId: text("proposal_id").notNull(),
    proposalRevision: integer("proposal_revision").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    confirmedByUserId: text("confirmed_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    receipt: jsonb("receipt_json")
      .$type<SpaceProposalConfirmReceipt>()
      .notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    proposalUq: unique("space_initiative_confirmations_proposal_uq").on(
      t.proposalId,
      t.proposalRevision,
    ),
    agreementFk: foreignKey({
      columns: [t.initiativeId, t.agreementRevision],
      foreignColumns: [
        spaceAgreementRevisions.initiativeId,
        spaceAgreementRevisions.agreementRevision,
      ],
      name: "space_confirmation_agreement_revision_fk",
    }).onDelete("cascade"),
    proposalFk: foreignKey({
      columns: [t.proposalId, t.proposalRevision],
      foreignColumns: [
        spaceProposalRevisions.proposalId,
        spaceProposalRevisions.revision,
      ],
      name: "space_confirmation_proposal_revision_fk",
    }),
    shape: check(
      "space_initiative_confirmations_digest_check",
      sql`${t.requestDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const spaceInitiativeTasks = pgTable(
  "space_initiative_tasks",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    proposalItemId: text("proposal_item_id").notNull(),
    taskId: text("task_id").references(() => tasks.id, {
      onDelete: "set null",
    }),
    projectId: text("project_id").references(() => projects.id, {
      onDelete: "set null",
    }),
    state: text("state", { enum: ["active", "retained", "superseded"] })
      .notNull()
      .default("active"),
    supersededByRevision: integer("superseded_by_revision"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    itemUq: unique("space_initiative_tasks_item_uq").on(
      t.initiativeId,
      t.proposalItemId,
      t.agreementRevision,
    ),
    taskIdx: index("space_initiative_tasks_task_idx").on(t.taskId),
    agreementFk: foreignKey({
      columns: [t.initiativeId, t.agreementRevision],
      foreignColumns: [
        spaceAgreementRevisions.initiativeId,
        spaceAgreementRevisions.agreementRevision,
      ],
      name: "space_initiative_task_agreement_revision_fk",
    }).onDelete("cascade"),
    shape: check(
      "space_initiative_tasks_shape_check",
      sql`${t.state} IN ('active','retained','superseded') AND (${t.supersededByRevision} IS NULL OR ${t.supersededByRevision} > ${t.agreementRevision})`,
    ),
  }),
);

export const spaceReviewBases = pgTable(
  "space_review_bases",
  {
    id: text("id").primaryKey(),
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    reviewGeneration: integer("review_generation").notNull(),
    coverageKind: text("coverage_kind", {
      enum: ["deliverable_only", "release_coupled"],
    }).notNull(),
    releaseSetId: text("release_set_id"),
    releaseSetDigest: text("release_set_digest"),
    status: text("status", { enum: ["open", "accepted", "returned", "stale"] })
      .notNull()
      .default("open"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    generationUq: unique("space_review_bases_generation_uq").on(
      t.initiativeId,
      t.agreementRevision,
      t.reviewGeneration,
    ),
    agreementFk: foreignKey({
      name: "space_review_bases_agreement_fk",
      columns: [t.initiativeId, t.agreementRevision],
      foreignColumns: [
        spaceAgreementRevisions.initiativeId,
        spaceAgreementRevisions.agreementRevision,
      ],
    }).onDelete("cascade"),
    shape: check(
      "space_review_bases_shape_check",
      sql`${t.reviewGeneration} >= 1 AND ${t.status} IN ('open','accepted','returned','stale') AND ${t.coverageKind} IN ('deliverable_only','release_coupled') AND ((${t.releaseSetId} IS NULL AND ${t.releaseSetDigest} IS NULL) OR (${t.coverageKind} = 'release_coupled' AND ${t.releaseSetId} IS NOT NULL AND ${t.releaseSetDigest} ~ '^[a-f0-9]{64}$'))`,
    ),
  }),
);

export const spaceCriterionEvidence = pgTable(
  "space_criterion_evidence",
  {
    id: text("id").primaryKey(),
    reviewBasisId: text("review_basis_id")
      .notNull()
      .references(() => spaceReviewBases.id, { onDelete: "cascade" }),
    criterionId: text("criterion_id").notNull(),
    evidenceKind: text("evidence_kind", {
      enum: [
        "artifact_revision",
        "run_result",
        "report_sample",
        "release_observation",
      ],
    }).notNull(),
    producerProjectId: text("producer_project_id").references(
      () => projects.id,
      { onDelete: "set null" },
    ),
    sourceId: text("source_id").notNull(),
    sourceRevision: text("source_revision"),
    contentDigest: text("content_digest").notNull(),
    restrictionMeta: jsonb("restriction_meta")
      .$type<{ runId?: string }>()
      .notNull()
      .default({}),
    validity: text("validity", {
      enum: ["valid", "stale", "revoked", "unavailable"],
    })
      .notNull()
      .default("valid"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    pinUq: unique("space_criterion_evidence_pin_uq").on(
      t.reviewBasisId,
      t.criterionId,
      t.sourceId,
    ),
    shape: check(
      "space_criterion_evidence_shape_check",
      sql`length(${t.criterionId}) BETWEEN 1 AND 64 AND length(${t.sourceId}) BETWEEN 1 AND 256 AND ${t.contentDigest} ~ '^[a-f0-9]{64}$' AND ${t.evidenceKind} IN ('artifact_revision','run_result','report_sample','release_observation') AND ${t.validity} IN ('valid','stale','revoked','unavailable')`,
    ),
  }),
);

export const spaceReviewDecisions = pgTable(
  "space_review_decisions",
  {
    id: text("id").primaryKey(),
    reviewBasisId: text("review_basis_id")
      .notNull()
      .references(() => spaceReviewBases.id, { onDelete: "cascade" }),
    initiativeId: text("initiative_id")
      .notNull()
      .references(() => spaceInitiatives.id, { onDelete: "cascade" }),
    decision: text("decision", { enum: ["accept", "return"] }).notNull(),
    reviewerUserId: text("reviewer_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    comment: text("comment"),
    affectedIds: jsonb("affected_ids_json")
      .$type<string[]>()
      .notNull()
      .default([]),
    discussionMessageId: text("discussion_message_id").references(
      () => spaceDiscussionMessages.id,
      { onDelete: "set null" },
    ),
    requestDigest: text("request_digest").notNull(),
    decidedAt: timestamp("decided_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    basisUq: unique("space_review_decisions_basis_uq").on(t.reviewBasisId),
    initiativeIdx: index("space_review_decisions_initiative_idx").on(
      t.initiativeId,
      t.decidedAt.desc(),
    ),
    shape: check(
      "space_review_decisions_shape_check",
      sql`(${t.decision} = 'accept' OR (${t.decision} = 'return' AND ${t.comment} IS NOT NULL AND length(trim(${t.comment})) > 0)) AND (${t.comment} IS NULL OR length(${t.comment}) <= 4000) AND ${t.requestDigest} ~ '^[a-f0-9]{64}$'`,
    ),
  }),
);

export const spaceReleaseTargets = pgTable(
  "space_release_targets",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    targetKey: text("target_key").notNull(),
    displayName: text("display_name").notNull(),
    targetKind: text("target_kind", {
      enum: ["native_project_package", "external_environment"],
    }).notNull(),
    environmentTier: text("environment_tier", {
      enum: ["dev", "staging", "canary", "production"],
    })
      .notNull()
      .default("staging"),
    packageName: text("package_name"),
    canonicalTargetRef: text("canonical_target_ref"),
    deploymentScopeKey: text("deployment_scope_key").notNull(),
    observerPrincipalId: text("observer_principal_id"),
    status: text("status", { enum: ["active", "disabled"] })
      .notNull()
      .default("active"),
    revision: integer("revision").notNull().default(1),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    keyUq: unique("space_release_targets_space_key_uq").on(
      t.spaceId,
      t.targetKey,
    ),
    installationIdx: index("space_release_targets_scope_idx").on(
      t.deploymentScopeKey,
    ),
    shape: check(
      "space_release_targets_shape_check",
      sql`
    ${t.targetKey} ~ '^[a-z0-9][a-z0-9._-]{0,63}$' AND length(trim(${t.displayName})) BETWEEN 1 AND 120
    AND length(trim(${t.deploymentScopeKey})) BETWEEN 1 AND 256
    AND ${t.environmentTier} IN ('dev','staging','canary','production')
    AND ${t.status} IN ('active','disabled') AND ${t.revision} >= 1
    AND ((${t.targetKind} = 'native_project_package' AND ${t.packageName} IS NOT NULL AND ${t.canonicalTargetRef} IS NULL)
      OR (${t.targetKind} = 'external_environment' AND ${t.packageName} IS NULL
        AND ${t.canonicalTargetRef} IS NOT NULL AND length(trim(${t.canonicalTargetRef})) BETWEEN 1 AND 256))`,
    ),
  }),
);

export const spaceReleaseSets = pgTable(
  "space_release_sets",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    initiativeId: text("initiative_id").notNull(),
    agreementRevision: integer("agreement_revision").notNull(),
    environmentTier: text("environment_tier", {
      enum: ["dev", "staging", "canary", "production"],
    }).notNull(),
    contractVersion: text("contract_version").notNull(),
    baselineTuple: jsonb("baseline_tuple_json")
      .$type<import("@/lib/spaces/release-matrix").ReleaseTuple>()
      .notNull(),
    candidateTuple: jsonb("candidate_tuple_json")
      .$type<import("@/lib/spaces/release-matrix").ReleaseTuple>()
      .notNull(),
    declaredOrders: jsonb("declared_orders_json")
      .$type<string[][]>()
      .notNull()
      .default([]),
    requestedSteps: jsonb("requested_steps_json")
      .$type<import("@/lib/spaces/release-contract").RequestedReleaseStep[]>()
      .notNull(),
    requiredChecks: jsonb("required_checks_json").$type<string[]>().notNull(),
    qualificationGeneration: integer("qualification_generation")
      .notNull()
      .default(1),
    qualificationRequestedAt: timestamp("qualification_requested_at", {
      withTimezone: true,
    }),
    tupleDigest: text("tuple_digest").notNull(),
    status: text("status", {
      enum: [
        "pending",
        "qualified",
        "target_failed",
        "no_safe_order",
        "held",
        "stale",
      ],
    })
      .notNull()
      .default("pending"),
    selectedOrder: jsonb("selected_order_json").$type<string[]>(),
    createdByUserId: text("created_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    agreementFk: foreignKey({
      name: "space_release_sets_agreement_fk",
      columns: [t.initiativeId, t.agreementRevision],
      foreignColumns: [
        spaceAgreementRevisions.initiativeId,
        spaceAgreementRevisions.agreementRevision,
      ],
    }).onDelete("cascade"),
    initiativeIdx: index("space_release_sets_init_idx").on(
      t.initiativeId,
      t.agreementRevision,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    shape: check(
      "space_release_sets_shape_check",
      sql`
    ${t.tupleDigest} ~ '^[a-f0-9]{64}$' AND ${t.status} IN ('pending','qualified','target_failed','no_safe_order','held','stale')
    AND ${t.environmentTier} IN ('dev','staging','canary','production')
    AND length(${t.contractVersion}) BETWEEN 1 AND 64`,
    ),
  }),
);

export const spaceReleaseMatrixCells = pgTable(
  "space_release_matrix_cells",
  {
    id: text("id").primaryKey(),
    releaseSetId: text("release_set_id")
      .notNull()
      .references(() => spaceReleaseSets.id, { onDelete: "cascade" }),
    cellKey: text("cell_key").notNull(),
    cellRole: text("cell_role", {
      enum: ["baseline", "intermediate", "target", "graph_transition"],
    }).notNull(),
    combination: jsonb("combination_json")
      .$type<import("@/lib/spaces/release-matrix").ReleaseTuple>()
      .notNull(),
    combinationDigest: text("combination_digest").notNull(),
    outcome: text("outcome", {
      enum: ["pending", "passed", "failed", "guarded_refusal", "stale"],
    })
      .notNull()
      .default("pending"),
    summary: text("summary"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    cellUq: unique("space_release_matrix_cells_key_uq").on(
      t.releaseSetId,
      t.cellKey,
    ),
    shape: check(
      "space_release_matrix_cells_shape_check",
      sql`
    length(${t.cellKey}) BETWEEN 1 AND 128 AND ${t.combinationDigest} ~ '^[a-f0-9]{64}$'
    AND ${t.cellRole} IN ('baseline','intermediate','target','graph_transition')
    AND ${t.outcome} IN ('pending','passed','failed','guarded_refusal','stale')`,
    ),
  }),
);

export const spaceReleaseChecks = pgTable(
  "space_release_checks",
  {
    id: text("id").primaryKey(),
    cellId: text("cell_id")
      .notNull()
      .references(() => spaceReleaseMatrixCells.id, { onDelete: "cascade" }),
    checkName: text("check_name").notNull(),
    qualificationGeneration: integer("qualification_generation")
      .notNull()
      .default(1),
    combinationDigest: text("combination_digest").notNull(),
    platformSha: text("platform_sha").notNull(),
    packagePeeledSha: text("package_peeled_sha"),
    materialDigest: text("material_digest"),
    engineVersion: text("engine_version"),
    outcome: text("outcome", {
      enum: ["passed", "failed", "guarded_refusal", "expired", "error"],
    }).notNull(),
    refusalReason: text("refusal_reason"),
    evidence: jsonb("evidence_json")
      .$type<Record<string, string>>()
      .notNull()
      .default({}),
    executedAt: timestamp("executed_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    cellIdx: index("space_release_checks_cell_idx").on(
      t.cellId,
      t.executedAt.desc(),
    ),
    shape: check(
      "space_release_checks_shape_check",
      sql`
    ${t.combinationDigest} ~ '^[a-f0-9]{64}$' AND ${t.platformSha} ~ '^[a-f0-9]{40}$'
    AND (${t.packagePeeledSha} IS NULL OR ${t.packagePeeledSha} ~ '^[a-f0-9]{40}$')
    AND (${t.materialDigest} IS NULL OR ${t.materialDigest} ~ '^[a-f0-9]{64}$')
    AND ${t.outcome} IN ('passed','failed','guarded_refusal','expired','error')`,
    ),
  }),
);

export const spaceReleaseSteps = pgTable(
  "space_release_steps",
  {
    id: text("id").primaryKey(),
    releaseSetId: text("release_set_id")
      .notNull()
      .references(() => spaceReleaseSets.id, { onDelete: "cascade" }),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    targetId: text("target_id")
      .notNull()
      .references(() => spaceReleaseTargets.id, { onDelete: "no action" }),
    projectId: text("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    stepOrder: integer("step_order").notNull(),
    stepKind: text("step_kind", {
      enum: [
        "native_package_adopt",
        "external_deploy",
        "joint_verify",
        "rollback",
      ],
    }).notNull(),
    expectedRef: text("expected_ref").notNull(),
    expectedDigest: text("expected_digest"),
    expectedPackageInstallId: text("expected_package_install_id").references(
      () => packageInstalls.id,
      { onDelete: "set null" },
    ),
    status: text("status", {
      enum: [
        "pending",
        "ready",
        "claimed",
        "dispatched",
        "unknown",
        "verified",
        "failed",
        "held",
        "skipped",
      ],
    })
      .notNull()
      .default("pending"),
    failureReason: text("failure_reason"),
    revision: integer("revision").notNull().default(1),
    verifiedAt: timestamp("verified_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    orderUq: unique("space_release_steps_order_uq").on(
      t.releaseSetId,
      t.stepOrder,
    ),
    targetIdx: index("space_release_steps_target_idx").on(t.targetId, t.status),
    shape: check(
      "space_release_steps_shape_check",
      sql`${t.stepOrder} BETWEEN 1 AND 50 AND ${t.revision} >= 1
    AND length(${t.expectedRef}) BETWEEN 1 AND 256 AND (${t.expectedDigest} IS NULL OR ${t.expectedDigest} ~ '^[a-f0-9]{64}$')
    AND ${t.stepKind} IN ('native_package_adopt','external_deploy','joint_verify','rollback')
    AND ${t.status} IN ('pending','ready','claimed','dispatched','unknown','verified','failed','held','skipped')`,
    ),
  }),
);

export const spaceReleaseStepDependencies = pgTable(
  "space_release_step_dependencies",
  {
    releaseSetId: text("release_set_id")
      .notNull()
      .references(() => spaceReleaseSets.id, { onDelete: "cascade" }),
    stepId: text("step_id")
      .notNull()
      .references(() => spaceReleaseSteps.id, { onDelete: "cascade" }),
    dependsOnStepId: text("depends_on_step_id")
      .notNull()
      .references(() => spaceReleaseSteps.id, { onDelete: "cascade" }),
  },
  (t) => ({
    key: primaryKey({ columns: [t.stepId, t.dependsOnStepId] }),
    nonreflexive: check(
      "space_release_step_dep_nonreflexive",
      sql`${t.stepId} <> ${t.dependsOnStepId}`,
    ),
  }),
);

export const spaceReleaseClaims = pgTable(
  "space_release_claims",
  {
    id: text("id").primaryKey(),
    targetId: text("target_id")
      .notNull()
      .references(() => spaceReleaseTargets.id, { onDelete: "cascade" }),
    nativeAttachmentId: text("native_attachment_id").references(
      () => projectPackageAttachments.id,
      { onDelete: "set null" },
    ),
    deploymentScopeKey: text("deployment_scope_key").notNull(),
    releaseSetId: text("release_set_id")
      .notNull()
      .references(() => spaceReleaseSets.id, { onDelete: "cascade" }),
    releaseStepId: text("release_step_id")
      .notNull()
      .references(() => spaceReleaseSteps.id, { onDelete: "cascade" }),
    leaseEpoch: bigint("lease_epoch", { mode: "number" }).notNull().default(1),
    claimState: text("claim_state", { enum: ["active", "released", "expired"] })
      .notNull()
      .default("active"),
    claimedByUserId: text("claimed_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    leaseExpiresAt: timestamp("lease_expires_at", {
      withTimezone: true,
    }).notNull(),
    releasedAt: timestamp("released_at", { withTimezone: true }),
    lastRecoveryAttemptAt: timestamp("last_recovery_attempt_at", {
      withTimezone: true,
    }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    targetUq: uniqueIndex("space_release_claims_active_target_uq")
      .on(t.targetId)
      .where(sql`${t.claimState} = 'active'`),
    attachmentUq: uniqueIndex("space_release_claims_active_attachment_uq")
      .on(t.nativeAttachmentId)
      .where(
        sql`${t.claimState} = 'active' AND ${t.nativeAttachmentId} IS NOT NULL`,
      ),
    scopeUq: uniqueIndex("space_release_claims_active_scope_uq")
      .on(t.deploymentScopeKey)
      .where(sql`${t.claimState} = 'active'`),
    epochUq: unique("space_release_claims_step_epoch_uq").on(
      t.releaseStepId,
      t.leaseEpoch,
    ),
    expirationIdx: index("space_release_claims_expiry_idx")
      .on(t.leaseExpiresAt)
      .where(sql`${t.claimState} = 'active'`),
    shape: check(
      "space_release_claims_shape_check",
      sql`${t.leaseEpoch} >= 1 AND length(trim(${t.deploymentScopeKey})) BETWEEN 1 AND 256
    AND ${t.claimState} IN ('active','released','expired')`,
    ),
  }),
);

export const spaceReleaseStepAttempts = pgTable(
  "space_release_step_attempts",
  {
    id: text("id").primaryKey(),
    releaseStepId: text("release_step_id")
      .notNull()
      .references(() => spaceReleaseSteps.id, { onDelete: "cascade" }),
    attemptSeq: integer("attempt_seq").notNull(),
    leaseEpoch: bigint("lease_epoch", { mode: "number" }).notNull(),
    operationKey: text("operation_key").notNull(),
    actorUserId: text("actor_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    priorState: jsonb("prior_state_json")
      .$type<import("@/lib/spaces/release-step-contract").InstalledState>()
      .notNull(),
    status: text("status", {
      enum: [
        "intent_committed",
        "dispatched",
        "unknown",
        "reconciled_verified",
        "reconciled_retryable",
        "failed",
        "held",
      ],
    }).notNull(),
    errorReason: text("error_reason"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    attemptUq: unique("space_release_attempts_sequence_uq").on(
      t.releaseStepId,
      t.attemptSeq,
    ),
    operationUq: unique("space_release_attempts_operation_uq").on(
      t.operationKey,
    ),
    shape: check(
      "space_release_attempts_shape_check",
      sql`${t.attemptSeq} >= 1 AND ${t.leaseEpoch} >= 1
    AND ${t.status} IN ('intent_committed','dispatched','unknown','reconciled_verified','reconciled_retryable','failed','held')`,
    ),
  }),
);

export const spaceReleaseObservations = pgTable(
  "space_release_observations",
  {
    id: text("id").primaryKey(),
    spaceId: text("space_id")
      .notNull()
      .references(() => spaces.id, { onDelete: "cascade" }),
    releaseSetId: text("release_set_id")
      .notNull()
      .references(() => spaceReleaseSets.id, { onDelete: "cascade" }),
    releaseStepId: text("release_step_id")
      .notNull()
      .references(() => spaceReleaseSteps.id, { onDelete: "cascade" }),
    targetId: text("target_id")
      .notNull()
      .references(() => spaceReleaseTargets.id, { onDelete: "no action" }),
    sourceKind: text("source_kind", {
      enum: [
        "native_package_attachment",
        "external_observer",
        "human_attestation",
      ],
    }).notNull(),
    verdict: text("verdict", {
      enum: ["verified", "mismatch", "failed"],
    }).notNull(),
    observedRef: text("observed_ref").notNull(),
    observedDigest: text("observed_digest"),
    observedPackageInstallId: text("observed_package_install_id"),
    effectiveGeneration: integer("effective_generation"),
    summary: text("summary").notNull(),
    evidence: jsonb("evidence_json")
      .$type<Record<string, unknown>>()
      .notNull()
      .default({}),
    evidenceDigest: text("evidence_digest").notNull(),
    leaseEpoch: bigint("lease_epoch", { mode: "number" }).notNull(),
    idempotencyKey: text("idempotency_key"),
    observedByUserId: text("observed_by_user_id").references(() => users.id, {
      onDelete: "set null",
    }),
    tokenId: text("token_id").references(() => projectTokens.id, {
      onDelete: "set null",
    }),
    observedAt: timestamp("observed_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    replayUq: uniqueIndex("space_release_observations_replay_uq")
      .on(t.releaseStepId, t.idempotencyKey)
      .where(sql`${t.idempotencyKey} IS NOT NULL`),
    stepIdx: index("space_release_observations_step_idx").on(
      t.releaseStepId,
      t.observedAt.desc(),
    ),
    shape: check(
      "space_release_observations_shape_check",
      sql`${t.leaseEpoch} >= 1 AND ${t.evidenceDigest} ~ '^[a-f0-9]{64}$'
    AND ${t.sourceKind} IN ('native_package_attachment','external_observer','human_attestation')
    AND ${t.verdict} IN ('verified','mismatch','failed') AND length(${t.observedRef}) BETWEEN 1 AND 256`,
    ),
  }),
);

export const mediaPublications = pgTable(
  "media_publications",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id, { onDelete: "cascade" }),
    producerScope: text("producer_scope").notNull(),
    intentKey: text("intent_key").notNull(),
    requestDigest: text("request_digest").notNull(),
    sourceKind: text("source_kind", {
      enum: ["named_output", "workspace_capture", "responder_upload"],
    }).notNull(),
    sourceWitness: jsonb("source_witness")
      .$type<Record<string, unknown>>()
      .notNull(),
    reservedObjectId: text("reserved_object_id").notNull(),
    objectId: text("object_id"),
    generation: integer("generation"),
    sizeBytes: bigint("size_bytes", { mode: "bigint" }),
    sha256: text("sha256"),
    verifiedMediaType: text("verified_media_type"),
    storageProfile: text("storage_profile").default("host-filesystem").notNull(),
    state: text("state", { enum: ["pending", "available"] })
      .notNull()
      .default("pending"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    producerIntent: uniqueIndex("media_publications_producer_intent_uq").on(
      t.runId,
      t.producerScope,
      t.intentKey,
    ),
    runOwner: unique("media_publications_run_id_uq").on(t.runId, t.id),
    reservedObject: unique("media_publications_reserved_object_uq").on(
      t.reservedObjectId,
    ),
    objectGeneration: foreignKey({
      name: "media_publications_object_generation_fk",
      columns: [t.runId, t.objectId, t.generation],
      foreignColumns: [
        executionRuntimeObjects.runId,
        executionRuntimeObjects.id,
        executionRuntimeObjects.generation,
      ],
    }).onDelete("cascade"),
    digest: check(
      "media_publications_request_digest_check",
      sql`${t.requestDigest} ~ '^[0-9a-f]{64}$'`,
    ),
    source: check(
      "media_publications_source_check",
      sql`jsonb_typeof(${t.sourceWitness}) = 'object' AND
        CASE ${t.sourceKind}
          WHEN 'named_output' THEN ${t.sourceWitness} ?| array['attemptId', 'turnId']
          WHEN 'workspace_capture' THEN ${t.sourceWitness} ?& array['workspaceId', 'workspaceGeneration', 'witness', 'path', 'side']
          WHEN 'responder_upload' THEN ${t.sourceWitness} ?& array['requestId', 'fieldId', 'responderId']
          ELSE false
        END`,
    ),
    seal: check(
      "media_publications_seal_check",
      sql`(${t.state} = 'pending' AND ${t.objectId} IS NULL AND ${t.generation} IS NULL
          AND ${t.sizeBytes} IS NULL AND ${t.sha256} IS NULL AND ${t.verifiedMediaType} IS NULL)
        OR (${t.state} = 'available' AND ${t.objectId} IS NOT NULL AND ${t.objectId} = ${t.reservedObjectId}
          AND ${t.generation} IS NOT NULL AND ${t.generation} >= 1
          AND ${t.sizeBytes} IS NOT NULL AND ${t.sizeBytes} >= 0
          AND ${t.sha256} IS NOT NULL AND ${t.sha256} ~ '^[0-9a-f]{64}$'
          AND ${t.verifiedMediaType} IS NOT NULL)`,
    ),
  }),
);

/** One pending retained capture owns its checkout until the original host settles it. */
export const retainedWorkspaceCaptures = pgTable(
  "retained_workspace_captures",
  {
    commandId: uuid("command_id").primaryKey(),
    claimId: text("claim_id").notNull().unique(),
    actorUserId: text("actor_user_id").notNull().references(() => users.id, { onDelete: "restrict" }),
    assignmentId: text("assignment_id").notNull().references(() => executionAssignments.id, { onDelete: "cascade" }),
    assignmentEpoch: integer("assignment_epoch").notNull(),
    hostStoreId: text("host_store_id").notNull(),
    requestDigest: text("request_digest").notNull(),
    objectId: text("object_id").notNull().references(() => executionRuntimeObjects.id, { onDelete: "cascade" }),
    workspaceId: text("workspace_id").notNull().references(() => workspaces.id, { onDelete: "cascade" }),
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    executionHostId: text("execution_host_id").notNull().references(() => executionHosts.id, { onDelete: "restrict" }),
    workspaceHandle: text("workspace_handle").notNull(),
    generation: integer("generation").notNull(),
    fence: bigint("fence", { mode: "number" }).notNull(),
    publicationId: text("publication_id").notNull().unique(),
    state: text("state", { enum: ["claimed", "uncertain", "sealed", "failed"] }).notNull().default("claimed"),
    claimedAt: timestamp("claimed_at", { withTimezone: true }).notNull().defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
  },
  (t) => ({
    captureOwner: foreignKey({
      name: "retained_workspace_capture_publication_fk",
      columns: [t.runId, t.publicationId],
      foreignColumns: [mediaPublications.runId, mediaPublications.id],
    }).onDelete("cascade"),
    physicalFence: unique("retained_workspace_capture_fence").on(t.workspaceId, t.generation, t.fence),
    exclusive: uniqueIndex("retained_capture_active")
      .on(t.workspaceId)
      .where(sql`${t.settledAt} IS NULL`),
    pending: index("retained_capture_physical_pending")
      .on(t.executionHostId, t.workspaceHandle)
      .where(sql`${t.settledAt} IS NULL`),
    run: index("retained_capture_run").on(t.runId),
    object: index("retained_capture_object").on(t.objectId),
    assignment: index("retained_capture_assignment").on(t.assignmentId),
    actor: index("retained_capture_actor").on(t.actorUserId),
    host: index("retained_capture_host").on(t.executionHostId),
    shape: check("retained_workspace_capture_shape", sql`
      ${t.commandId}::text = ${t.objectId} AND ${t.assignmentEpoch} > 0
      AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND length(${t.hostStoreId}) > 0
      AND ${t.claimId} ~ '^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$'
      AND ${t.fence} BETWEEN 1 AND 9007199254740991 AND ${t.generation} > 0
      AND ${t.expiresAt} > ${t.claimedAt} AND ${t.expiresAt} <= ${t.claimedAt} + interval '5 minutes'
      AND ((${t.state} IN ('claimed', 'uncertain') AND ${t.settledAt} IS NULL)
        OR (${t.state} IN ('sealed', 'failed') AND ${t.settledAt} IS NOT NULL))
    `),
  }),
);

export const productGalleryFeedback = pgTable(
  "product_gallery_feedback",
  {
    id: text("id").primaryKey(),
    targetRunId: text("target_run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    actorId: text("actor_id").notNull().references(() => users.id, { onDelete: "cascade" }),
    sourcePublicationId: text("source_publication_id").references(() => mediaPublications.id, { onDelete: "set null" }),
    sourceRunId: text("source_run_id").notNull(),
    messageId: text("message_id").notNull().references(() => runMessages.id, { onDelete: "cascade" }),
    imageAnchor: jsonb("image_anchor").$type<ImageRevisionAnchor>().notNull(),
    requestDigest: text("request_digest").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true, mode: "date" }).defaultNow().notNull(),
  },
  (t) => ({
    message: uniqueIndex("product_gallery_feedback_message_uq").on(t.messageId),
    publication: index("product_gallery_feedback_publication_idx").on(t.sourcePublicationId),
    shape: check("product_gallery_feedback_shape_check", sql`${t.requestDigest} ~ '^[a-f0-9]{64}$'
      and (${t.imageAnchor}->>'kind' = 'image') is true
      and (${t.sourcePublicationId} is null or (${t.imageAnchor}->>'attachmentId' = ${t.sourcePublicationId}) is true)`),
  }),
);

export const mediaSharedLocations = pgTable("media_shared_locations", {
  publicationId: text("publication_id").notNull(),
  livePublicationId: text("live_publication_id").references(() => mediaPublications.id, { onDelete: "set null" }),
  profileId: text("profile_id").notNull(),
  priorProfileId: text("prior_profile_id").notNull(),
  fingerprint: text("fingerprint").notNull(),
  objectId: text("object_id").notNull(),
  generation: integer("generation").notNull(),
  sha256: text("sha256").notNull(),
  sizeBytes: bigint("size_bytes", { mode: "number" }).notNull(),
  versionId: text("version_id"),
  state: text("state", { enum: ["queued", "available", "retiring", "retired"] }).notNull(),
  attempts: integer("attempts").default(0).notNull(),
  nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true }).defaultNow().notNull(),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  key: primaryKey({ columns: [t.publicationId, t.profileId] }),
  generation: index("media_shared_locations_generation_idx").on(t.objectId, t.generation),
  pending: index("media_shared_locations_next_attempt_idx").on(t.nextAttemptAt)
    .where(sql`${t.state} <> 'retired'`),
  seal: check("media_shared_locations_exact_seal_check",
    sql`${t.generation} > 0 and ${t.sizeBytes} between 0 and 26214400 and
      ${t.fingerprint} ~ '^[a-f0-9]{64}$' and ${t.sha256} ~ '^[a-f0-9]{64}$'
      and (${t.livePublicationId} is null or ${t.livePublicationId} = ${t.publicationId})
      and (${t.versionId} is null or length(${t.versionId}) between 1 and 1024)
      and (${t.state} not in ('available','retiring','retired') or ${t.versionId} is not null)`),
}));

export const mediaQuestionSubjects = pgTable(
  "media_question_subjects",
  {
    id: text("id").primaryKey(),
    runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
    hitlRequestId: text("hitl_request_id"),
    librarianCardId: text("librarian_card_id").references(() => librarianCards.id, { onDelete: "cascade" }),
    spaceMessageId: text("space_message_id").references(() => spaceDiscussionMessages.id, { onDelete: "cascade" }),
    referenceWorktree: jsonb("reference_worktree").$type<{ runId: string; workspaceId: string; sourceWitness: string }>(),
  },
  (t) => ({
    scope: unique("media_question_subjects_run_id_uq").on(t.runId, t.id),
    card: index("media_question_subjects_card_idx").on(t.librarianCardId)
      .where(sql`${t.librarianCardId} IS NOT NULL`),
    message: index("media_question_subjects_message_idx").on(t.spaceMessageId)
      .where(sql`${t.spaceMessageId} IS NOT NULL`),
    hitl: foreignKey({
      name: "media_question_subjects_hitl_fk",
      columns: [t.runId, t.hitlRequestId],
      foreignColumns: [hitlRequests.runId, hitlRequests.id],
    }).onDelete("cascade"),
    nativeOwner: check("media_question_subjects_native_owner_check",
      sql`num_nonnulls(${t.hitlRequestId},${t.librarianCardId},${t.spaceMessageId})=1
        AND ${t.id}=coalesce(${t.hitlRequestId},${t.librarianCardId},${t.spaceMessageId})`),
    conversationWorktree: check("media_question_subjects_reference_worktree_check",
      sql`${t.referenceWorktree} is null or (${t.hitlRequestId} is null
        and jsonb_typeof(${t.referenceWorktree}->'runId') = 'string'
        and jsonb_typeof(${t.referenceWorktree}->'workspaceId') = 'string'
        and ${t.referenceWorktree}->>'sourceWitness' ~ '^[a-f0-9]{64}$') is true`),
  }),
);

export const webPreviewBundles = pgTable("web_preview_bundles", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  authorId: text("author_id").references(() => users.id, { onDelete: "set null" }),
  label: text("label").notNull(),
  intentKey: text("intent_key").notNull(),
  profile: text("profile", { enum: ["static", "interactive"] }).notNull(),
  entryPath: text("entry_path").notNull(),
  manifestDigest: text("manifest_digest").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  intent: unique("web_preview_bundles_intent_uq").on(t.runId, t.intentKey),
  runOwner: unique("web_preview_bundles_run_id_uq").on(t.runId, t.id),
  shape: check("web_preview_bundles_shape_check", sql`${t.profile} in ('static', 'interactive')
    and ${t.manifestDigest} ~ '^[a-f0-9]{64}$'`),
}));

export const webPreviewMembers = pgTable("web_preview_members", {
  runId: text("run_id").notNull(),
  bundleId: text("bundle_id").notNull(),
  path: text("path").notNull(),
  publicationId: text("publication_id").notNull(),
  generation: integer("generation").notNull(),
  sha256: text("sha256").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  mediaType: text("media_type").notNull(),
}, (t) => ({
  key: primaryKey({ columns: [t.bundleId, t.path] }),
  bundle: foreignKey({ name: "web_preview_members_bundle_fk", columns: [t.runId, t.bundleId],
    foreignColumns: [webPreviewBundles.runId, webPreviewBundles.id] }).onDelete("cascade"),
  source: foreignKey({ name: "web_preview_members_publication_fk", columns: [t.runId, t.publicationId],
    foreignColumns: [mediaPublications.runId, mediaPublications.id] }).onDelete("cascade"),
  shape: check("web_preview_members_shape_check", sql`${t.generation} > 0
    and ${t.sizeBytes} between 0 and 8388608 and ${t.sha256} ~ '^[a-f0-9]{64}$'`),
}));

export const webPreviewSessions = pgTable("web_preview_sessions", {
  id: text("id").primaryKey(),
  bundleId: text("bundle_id").notNull().references(() => webPreviewBundles.id, { onDelete: "cascade" }),
  reviewerId: text("reviewer_id").notNull().references(() => users.id, { onDelete: "cascade" }),
  origin: text("origin").notNull(),
  embedderOrigin: text("embedder_origin").notNull(),
  exchangeDigest: text("exchange_digest").notNull(),
  exchangeExpiresAt: timestamp("exchange_expires_at", { withTimezone: true }).notNull(),
  accessDigest: text("access_digest"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  revokedAt: timestamp("revoked_at", { withTimezone: true }),
}, (t) => ({
  expiry: index("web_preview_sessions_expiry_idx").on(t.expiresAt),
  shape: check("web_preview_sessions_secrets_check", sql`${t.exchangeDigest} ~ '^[a-f0-9]{64}$'
    and (${t.accessDigest} is null or ${t.accessDigest} ~ '^[a-f0-9]{64}$')`),
}));

export const livePreviewProfiles = pgTable("live_preview_profiles", {
  id: text("id").notNull(),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  label: text("label").notNull(),
  declaration: jsonb("declaration").$type<import("../../../runtime/live-preview-profile").LivePreviewProfile>().notNull(),
  digest: text("digest").notNull(),
  approvedDigest: text("approved_digest"),
  approvedBy: text("approved_by").references(() => users.id, { onDelete: "set null" }),
  approvedAt: timestamp("approved_at", { withTimezone: true }),
  updatedAt: timestamp("updated_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  key: primaryKey({ columns: [t.projectId, t.id] }),
  approval: check("live_preview_profiles_approval_check", sql`${t.digest} ~ '^[a-f0-9]{64}$'
    and (${t.approvedDigest} is null or ${t.approvedDigest} = ${t.digest})`),
}));

export const livePreviewLeases = pgTable("live_preview_leases", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  projectId: text("project_id").notNull().references(() => projects.id, { onDelete: "cascade" }),
  hostId: text("host_id").notNull().references(() => executionHosts.id),
  assignmentId: text("assignment_id").notNull().references(() => executionAssignments.id),
  assignmentEpoch: integer("assignment_epoch").notNull(),
  workspaceId: text("workspace_id").notNull(),
  profileId: text("profile_id").notNull(),
  profileDigest: text("profile_digest").notNull(),
  profile: jsonb("profile").$type<import("../../../runtime/live-preview-profile").LivePreviewProfile>().notNull(),
  createdBy: text("created_by").references(() => users.id, { onDelete: "set null" }),
  intentKey: text("intent_key").notNull(),
  state: text("state", { enum: ["starting", "ready", "stopping", "stopped", "failed"] }).notNull(),
  containerId: text("container_id"),
  expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  touchedAt: timestamp("touched_at", { withTimezone: true }).defaultNow().notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  intent: unique("live_preview_leases_intent_uq").on(t.runId, t.intentKey),
  active: uniqueIndex("live_preview_leases_active_run_idx").on(t.runId)
    .where(sql`${t.state} in ('starting', 'ready', 'stopping')`),
  host: index("live_preview_leases_host_idx").on(t.hostId, t.state),
  expiry: index("live_preview_leases_expiry_idx").on(t.expiresAt),
  shape: check("live_preview_leases_incarnation_check", sql`${t.assignmentEpoch} > 0
    and ${t.state} in ('starting', 'ready', 'stopping', 'stopped', 'failed')
    and ${t.profileDigest} ~ '^[a-f0-9]{64}$'
    and (${t.state} <> 'ready' or ${t.containerId} ~ '^[a-f0-9]{64}$') is true`),
}));

export const chunkedRecordings = pgTable("chunked_recordings", {
  id: text("id").primaryKey(),
  runId: text("run_id").notNull().references(() => runs.id, { onDelete: "cascade" }),
  intentKey: text("intent_key").notNull(),
  name: text("name").notNull(),
  generation: integer("generation").default(1).notNull(),
  sha256: text("sha256").notNull(),
  manifestDigest: text("manifest_digest").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  createdAt: timestamp("created_at", { withTimezone: true }).defaultNow().notNull(),
}, (t) => ({
  intent: unique("chunked_recordings_run_intent_uq").on(t.runId, t.intentKey),
  owner: unique("chunked_recordings_run_id_uq").on(t.runId, t.id),
  shape: check("chunked_recordings_seal_check", sql`${t.generation} = 1 and ${t.sizeBytes} > 8388608
    and ${t.sizeBytes} <= 262144000 and ${t.sha256} ~ '^[a-f0-9]{64}$' and ${t.manifestDigest} ~ '^[a-f0-9]{64}$'`),
}));

export const recordingChunks = pgTable("recording_chunks", {
  runId: text("run_id").notNull(),
  recordingId: text("recording_id").notNull(),
  ordinal: integer("ordinal").notNull(),
  publicationId: text("publication_id").notNull(),
  generation: integer("generation").notNull(),
  sha256: text("sha256").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
}, (t) => ({
  key: primaryKey({ columns: [t.recordingId, t.ordinal] }),
  recording: foreignKey({ name: "recording_chunks_recording_fk", columns: [t.runId, t.recordingId],
    foreignColumns: [chunkedRecordings.runId, chunkedRecordings.id] }).onDelete("cascade"),
  source: foreignKey({ name: "recording_chunks_publication_fk", columns: [t.runId, t.publicationId],
    foreignColumns: [mediaPublications.runId, mediaPublications.id] }).onDelete("cascade"),
  shape: check("recording_chunks_seal_check", sql`${t.ordinal} between 0 and 63 and ${t.generation} > 0
    and ${t.sizeBytes} between 1 and 4194304 and ${t.sha256} ~ '^[a-f0-9]{64}$'`),
}));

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

const dialogueAttachmentBytes = customType<{
  data: Buffer;
  driverData: Buffer;
}>({
  dataType: () => "bytea",
});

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
    uniqCleanGen: uniqueIndex(
      "operational_integrity_observations_clean_gen_uq",
    )
      .on(t.resourceId, t.generation)
      .where(sql`${t.stage} IN ('capture', 'advance') AND ${t.verdict} = 'clean'`),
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

export const runnerIsolationRevisionFloors = pgTable(
  "runner_isolation_revision_floors",
  {
    runnerId: text("runner_id").primaryKey(),
    minRevision: bigint("min_revision", { mode: "bigint" }).notNull(),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check(
      "runner_isolation_revision_floors_shape_ck",
      sql`length(${t.runnerId}) BETWEEN 1 AND 256 AND ${t.minRevision} BETWEEN 1 AND 9007199254740991`,
    ),
  ],
);

export const executionIsolationSettingEdits = pgTable(
  "execution_isolation_setting_edits",
  {
    id: bigint("id", { mode: "bigint" }).primaryKey().generatedAlwaysAsIdentity(),
    scope: text("scope", { enum: ["platform", "runner", "project"] }).notNull(),
    ownerId: text("owner_id").notNull(),
    revision: bigint("revision", { mode: "bigint" }).notNull(),
    actorUserId: text("actor_user_id").notNull(),
    cleared: boolean("cleared").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    check("isolation_setting_edit_shape_ck", sql`
      ${t.scope} IN ('platform', 'runner', 'project')
      AND (${t.scope} <> 'platform' OR ${t.ownerId} = 'singleton')
      AND length(${t.ownerId}) BETWEEN 1 AND 256
      AND length(${t.actorUserId}) BETWEEN 1 AND 256
      AND ${t.revision} BETWEEN 1 AND 9007199254740991
    `),
  ],
);

export const executionIsolationBindings = pgTable(
  "execution_isolation_bindings",
  {
    id: uuid("id").primaryKey(),
    ownerKind: text("owner_kind", { enum: ["acp_session", "workspace_command", "project_setup", "mcp_probe"] }).notNull(),
    commandId: text("command_id"),
    runId: text("run_id"),
    assignmentId: text("assignment_id"),
    assignmentEpoch: integer("assignment_epoch"),
    operationId: uuid("operation_id"),
    executionHostId: text("execution_host_id").notNull(),
    hostKey: text("host_key").notNull(),
    hostStoreId: text("host_store_id").notNull(),
    hostBootId: text("host_boot_id").notNull(),
    capabilityDigest: text("capability_digest").notNull(),
    workspaceHandle: text("workspace_handle"),
    workspaceGeneration: integer("workspace_generation"),
    slotKey: text("slot_key"),
    sessionName: text("session_name"),
    createGeneration: integer("create_generation"),
    policyDigest: text("policy_digest").notNull(),
    authorityDigest: text("authority_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    isolationIntent: jsonb("isolation_intent").$type<StoredIsolationIntent>(),
    executionId: uuid("execution_id"),
    incarnationId: text("incarnation_id"),
    driver: text("driver", { enum: ["darwin_seatbelt", "linux_bwrap"] }),
    appliedDigest: text("applied_digest"),
    appliedAt: timestamp("applied_at", { withTimezone: true }),
    state: text("state", { enum: ["pending", "applied", "retiring", "held", "retired"] }).notNull(),
    holdReason: text("hold_reason", { enum: ["receipt_unavailable", "proof_mismatch", "scope_unverified", "owner_conflict"] }),
    stopRequestedAt: timestamp("stop_requested_at", { withTimezone: true }),
    retirementKind: text("retirement_kind", { enum: ["scope_empty", "boot_changed", "no_start"] }),
    retirementDigest: text("retirement_digest"),
    physicalRetiredAt: timestamp("physical_retired_at", { withTimezone: true }),
    nextRetryAt: timestamp("next_retry_at", { withTimezone: true }),
    retryDeadlineAt: timestamp("retry_deadline_at", { withTimezone: true }).notNull(),
    claimToken: uuid("claim_token"),
    claimExpiresAt: timestamp("claim_expires_at", { withTimezone: true }),
    compactedAt: timestamp("compacted_at", { withTimezone: true }),
  },
  (t) => [
    foreignKey({
      name: "isolation_binding_command_fk",
      columns: [t.commandId, t.runId, t.assignmentId, t.executionHostId, t.assignmentEpoch],
      foreignColumns: [executionCommands.id, executionCommands.runId, executionCommands.executionAssignmentId, executionCommands.executionHostId, executionCommands.assignmentEpoch],
    }).onDelete("cascade"),
    foreignKey({
      name: "isolation_binding_assignment_fk",
      columns: [t.assignmentId, t.runId, t.executionHostId, t.assignmentEpoch],
      foreignColumns: [executionAssignments.id, executionAssignments.runId, executionAssignments.executionHostId, executionAssignments.epoch],
    }),
    foreignKey({
      name: "isolation_binding_incarnation_fk",
      columns: [t.incarnationId, t.runId, t.assignmentId, t.executionHostId, t.assignmentEpoch],
      foreignColumns: [runSessionIncarnations.id, runSessionIncarnations.runId, runSessionIncarnations.executionAssignmentId, runSessionIncarnations.executionHostId, runSessionIncarnations.assignmentEpoch],
    }),
    foreignKey({
      name: "isolation_binding_operation_fk",
      columns: [t.operationId, t.executionHostId, t.hostStoreId],
      foreignColumns: [projectHostOperations.id, projectHostOperations.executionHostId, projectHostOperations.hostStoreId],
    }).onDelete("cascade"),
    uniqueIndex("isolation_binding_command_uq").on(t.commandId).where(sql`${t.commandId} IS NOT NULL`),
    uniqueIndex("isolation_binding_operation_uq").on(t.operationId).where(sql`${t.operationId} IS NOT NULL`),
    uniqueIndex("isolation_binding_incarnation_uq").on(t.incarnationId).where(sql`${t.incarnationId} IS NOT NULL`),
    uniqueIndex("isolation_binding_execution_uq").on(t.executionHostId, t.hostStoreId, t.executionId).where(sql`${t.executionId} IS NOT NULL`),
    index("isolation_binding_due_idx").on(t.executionHostId, t.hostStoreId, t.nextRetryAt, t.id).where(sql`${t.state} <> 'retired' AND ${t.nextRetryAt} IS NOT NULL`),
    index("isolation_binding_workspace_idx").on(t.executionHostId, t.workspaceHandle, t.hostStoreId, t.workspaceGeneration).where(sql`${t.state} <> 'retired' AND ${t.workspaceHandle} IS NOT NULL`),
    index("isolation_binding_run_idx").on(t.runId, t.assignmentId, t.id).where(sql`${t.runId} IS NOT NULL AND ${t.state} <> 'retired'`),
    index("isolation_binding_run_projection_idx").on(t.runId, t.assignmentId, t.slotKey),
    check("isolation_binding_owner_ck", sql`(
      num_nonnulls(${t.commandId}, ${t.operationId}) = 1
      AND ((${t.commandId} IS NOT NULL AND num_nonnulls(${t.runId}, ${t.assignmentId}, ${t.assignmentEpoch}) = 3 AND ${t.assignmentEpoch} > 0
            AND ${t.ownerKind} IN ('acp_session', 'workspace_command'))
        OR (${t.operationId} IS NOT NULL AND num_nonnulls(${t.runId}, ${t.assignmentId}, ${t.assignmentEpoch}) = 0
            AND ${t.ownerKind} IN ('project_setup', 'mcp_probe')))
      AND ((${t.ownerKind} = 'acp_session' AND ${t.slotKey} ~ '^[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$'
            AND length(${t.sessionName}) BETWEEN 1 AND 256 AND ${t.createGeneration} >= 0)
        OR (${t.ownerKind} <> 'acp_session' AND num_nonnulls(${t.slotKey}, ${t.sessionName}, ${t.createGeneration}) = 0))
    ) IS TRUE`),
    check("isolation_binding_target_ck", sql`(
      ${t.hostKey} ~ '^[A-Za-z0-9_-]{8,64}$' AND ${t.hostStoreId} ~ '^[A-Za-z0-9_-]{1,128}$'
      AND public.isolation_uuid_text(${t.hostBootId})
      AND ${t.policyDigest} ~ '^[a-f0-9]{64}$' AND ${t.authorityDigest} ~ '^[a-f0-9]{64}$'
      AND ${t.requestDigest} ~ '^[a-f0-9]{64}$' AND ${t.capabilityDigest} ~ '^[a-f0-9]{64}$'
      AND (num_nonnulls(${t.workspaceHandle}, ${t.workspaceGeneration}) = 0
        OR (${t.workspaceHandle} ~ '^ws_[a-f0-9]{32}$' AND ${t.workspaceGeneration} > 0))
      AND (${t.isolationIntent} IS NULL OR public.valid_isolation_dispatch_intent(${t.isolationIntent}))
      AND ((${t.isolationIntent} IS NULL) = (${t.compactedAt} IS NOT NULL))
    ) IS TRUE`),
    check("isolation_binding_application_ck", sql`(
      (num_nonnulls(${t.driver}, ${t.appliedDigest}, ${t.appliedAt}) = 0 AND ${t.incarnationId} IS NULL
        AND ${t.state} <> 'applied'
        OR (${t.driver} IN ('darwin_seatbelt', 'linux_bwrap') AND ${t.appliedDigest} ~ '^[a-f0-9]{64}$'
          AND ${t.appliedAt} IS NOT NULL AND ${t.executionId} IS NOT NULL AND ${t.state} <> 'pending'
          AND ((${t.ownerKind} = 'acp_session') = (${t.incarnationId} IS NOT NULL))))
    ) IS TRUE`),
    check("isolation_binding_lifecycle_ck", sql`(
      ${t.state} IN ('pending','applied','retiring','held','retired')
      AND ((${t.state} = 'held') = (${t.holdReason} IS NOT NULL))
      AND (${t.holdReason} IS NULL OR ${t.holdReason} IN ('receipt_unavailable','proof_mismatch','scope_unverified','owner_conflict'))
      AND (${t.state} <> 'retiring' OR ${t.stopRequestedAt} IS NOT NULL)
      AND (${t.state} <> 'applied' OR ${t.stopRequestedAt} IS NULL)
      AND ((${t.claimToken} IS NULL) = (${t.claimExpiresAt} IS NULL))
      AND (${t.compactedAt} IS NULL OR ${t.state} = 'retired')
      AND ((${t.state} <> 'retired' AND num_nonnulls(${t.retirementKind}, ${t.retirementDigest}, ${t.physicalRetiredAt}) = 0)
        OR (${t.state} = 'retired' AND ${t.nextRetryAt} IS NULL AND ${t.claimToken} IS NULL
            AND ${t.retirementDigest} ~ '^[a-f0-9]{64}$' AND ${t.physicalRetiredAt} IS NOT NULL
            AND ((${t.retirementKind} = 'no_start' AND ${t.executionId} IS NULL AND ${t.appliedAt} IS NULL)
              OR (${t.retirementKind} IN ('scope_empty','boot_changed') AND ${t.executionId} IS NOT NULL))))
    ) IS TRUE`),
  ],
);
