import type { RequestedReleaseStep } from "@/lib/spaces/release-contract";
import type { ReleaseTuple } from "@/lib/spaces/release-matrix";
import type { InstalledState } from "@/lib/spaces/release-step-contract";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  timestamp,
  unique,
  index,
  check,
  jsonb,
  foreignKey,
  primaryKey,
  bigint,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { projects } from "./projects";
import { packageInstalls, projectPackageAttachments } from "./flows-packages";
import { spaces, spaceAgreementRevisions } from "./spaces";
import { projectTokens } from "./tokens-webhooks-notifications";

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
    baselineTuple: jsonb("baseline_tuple_json").$type<ReleaseTuple>().notNull(),
    candidateTuple: jsonb("candidate_tuple_json")
      .$type<ReleaseTuple>()
      .notNull(),
    declaredOrders: jsonb("declared_orders_json")
      .$type<string[][]>()
      .notNull()
      .default([]),
    requestedSteps: jsonb("requested_steps_json")
      .$type<RequestedReleaseStep[]>()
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
    combination: jsonb("combination_json").$type<ReleaseTuple>().notNull(),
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
    priorState: jsonb("prior_state_json").$type<InstalledState>().notNull(),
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
