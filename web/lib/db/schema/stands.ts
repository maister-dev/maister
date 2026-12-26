import type { CompanyGrantWitness } from "@/lib/company/types";
import type {
  StandTargetConnection,
  StandComponentConfig,
} from "@/lib/stand-operations/target-types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  integer,
  boolean,
  timestamp,
  unique,
  index,
  check,
  jsonb,
  primaryKey,
  foreignKey,
  type AnyPgColumn,
  bigint,
  uniqueIndex,
} from "drizzle-orm/pg-core";

import { users } from "./auth";
import { companies } from "./execution-hosts";
import { specialistInputRevisions } from "./specialists";
import { projectTokens } from "./tokens-webhooks-notifications";

import {
  STAND_ACTIONS,
  STAND_EFFECT_STATES,
  STAND_VERIFICATION_STATES,
  STAND_DISPOSITIONS,
  STAND_PERMIT_PURPOSES,
  type StandTargetReceipt,
} from "@/lib/stand-operations/operation-types";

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
