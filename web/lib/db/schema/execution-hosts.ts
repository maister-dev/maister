import type { ExecutionHostRelayOperation } from "../../../../runtime/execution-host-control";
import type { DirectHostConversion } from "../../../../runtime/execution-host-conversion";
import type { ExecutionHostDescriptor } from "../../../../runtime/execution-host-descriptor";
import type { ExecutionHostHello } from "../../../../runtime/execution-host-hello";
import type { ExecutionHostReadResult } from "../../../../runtime/execution-host-reads";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  boolean,
  timestamp,
  type AnyPgColumn,
  integer,
  unique,
  check,
  jsonb,
  uniqueIndex,
  bigint,
  index,
  primaryKey,
  foreignKey,
  uuid,
} from "drizzle-orm/pg-core";

import { inLiteralList, executionTransferBytes } from "./shared";
import { users } from "./auth";

import {
  COMPANY_ACTIONS,
  type CompanyAction,
  type ConfirmationClass,
} from "@/lib/company/types";
import {
  EXECUTION_HOST_KINDS,
  EXECUTION_HOST_READINESS,
} from "@/lib/execution-host/types";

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
      .$type<
        | { kind: "local_direct"; role?: "secondary" }
        | { kind: "outbound"; role?: never }
      >()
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
    hostId: text("host_id")
      .primaryKey()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    instanceId: text("instance_id").notNull(),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    storeId: text("store_id").notNull(),
    credentialRevokedAt: timestamp("credential_revoked_at", {
      withTimezone: true,
    }),
    drainRequestedAt: timestamp("drain_requested_at", { withTimezone: true }),
    slotCeiling: integer("slot_ceiling"),
    revision: bigint("revision", { mode: "bigint" })
      .notNull()
      .default(sql`1`),
    enrolledAt: timestamp("enrolled_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => ({
    storeIdentity: unique("execution_host_enrollments_instance_store_uq").on(
      t.instanceId,
      t.storeId,
    ),
    revisionBounds: check(
      "execution_host_enrollments_revision_ck",
      sql`${t.revision} > 0`,
    ),
    slotBounds: check(
      "execution_host_enrollments_slots_ck",
      sql`${t.slotCeiling} BETWEEN 0 AND 1024`,
    ),
  }),
);

export const executionHostCredentials = pgTable(
  "execution_host_credentials",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    publicKey: text("public_key").notNull(),
    keyFingerprint: text("key_fingerprint").notNull().unique(),
    rotationAttempt: text("rotation_attempt"),
    state: text("state", { enum: ["pending", "active", "revoked"] }).notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
  },
  (t) => ({
    generationUnique: unique("execution_host_credentials_generation_uq").on(
      t.hostId,
      t.generation,
    ),
    liveGeneration: uniqueIndex("execution_host_credentials_live_state_uq")
      .on(t.hostId, t.state)
      .where(sql`${t.state} IN ('pending', 'active')`),
    rotation: unique("execution_host_credentials_rotation_uq").on(
      t.hostId,
      t.rotationAttempt,
    ),
    shape: check(
      "execution_host_credentials_shape_ck",
      sql`(
      ${t.generation} > 0 AND ${t.keyFingerprint} ~ '^[a-f0-9]{64}$'
      AND char_length(${t.publicKey}) BETWEEN 1 AND 256
      AND ((${t.state} = 'active' AND ${t.revokedAt} IS NULL)
        OR (${t.state} = 'pending' AND ${t.expiresAt} > ${t.createdAt} AND ${t.rotationAttempt} IS NOT NULL AND ${t.revokedAt} IS NULL)
        OR (${t.state} = 'revoked' AND ${t.revokedAt} IS NOT NULL))
    ) IS TRUE`,
    ),
  }),
);

export const executionHostInstances = pgTable(
  "execution_host_instances",
  {
    id: text("id").primaryKey().default("singleton"),
    instanceId: text("instance_id").notNull().unique(),
    origin: text("origin").notNull(),
    personalRegistrationEnabled: boolean("personal_registration_enabled")
      .notNull()
      .default(false),
    personalRegistrationPolicyRevision: bigint(
      "personal_registration_policy_revision",
      { mode: "bigint" },
    )
      .notNull()
      .default(sql`1`),
    personalRegistrationUpdatedAt: timestamp(
      "personal_registration_updated_at",
      { withTimezone: true },
    ),
    personalRegistrationUpdatedByUserId: text(
      "personal_registration_updated_by_user_id",
    ).references(() => users.id, { onDelete: "restrict" }),
  },
  (t) => ({
    singleton: check(
      "execution_host_instances_singleton_ck",
      sql`${t.id} = 'singleton'`,
    ),
    policyRevision: check(
      "execution_host_instances_personal_policy_revision_ck",
      sql`${t.personalRegistrationPolicyRevision} > 0`,
    ),
  }),
);

const executionHostChallengeActions = [
  "enroll",
  "recoverEnrollment",
  "authenticate",
  "beginRotation",
  "confirmRotation",
  "recoverRotation",
  "unpair",
  "browserBegin",
  "browserBind",
  "browserStatus",
  "browserComplete",
  "browserCancel",
] as const;

export const executionHostChallenges = pgTable(
  "execution_host_challenges",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id")
      .notNull()
      .references(() => executionHostInstances.instanceId, {
        onDelete: "restrict",
      }),
    action: text("action", { enum: executionHostChallengeActions }).notNull(),
    attemptId: text("attempt_id").notNull(),
    nonce: text("nonce").notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    attemptScope: unique("execution_host_challenges_attempt_uq").on(
      t.instanceId,
      t.action,
      t.attemptId,
    ),
    expiry: index("execution_host_challenges_expiry_idx").on(t.expiresAt),
    action: check(
      "execution_host_challenges_action_ck",
      inLiteralList(t.action, executionHostChallengeActions),
    ),
  }),
);

const browserAuthorizationOpenStates = [
  "pending",
  "browser_bound",
  "reviewing",
  "approved",
] as const;

const browserAuthorizationUnusedStates = [
  "rejected",
  "cancelled",
  "expired",
  "policy_invalid",
] as const;

export const executionHostBrowserAuthorizations = pgTable(
  "execution_host_browser_authorizations",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id")
      .notNull()
      .references(() => executionHostInstances.instanceId, {
        onDelete: "restrict",
      }),
    attemptId: text("attempt_id").notNull(),
    publicLaunchRef: text("public_launch_ref").notNull().unique(),
    hostKey: text("host_key").notNull(),
    storeId: text("store_id").notNull(),
    publicKey: text("public_key").notNull(),
    keyFingerprint: text("key_fingerprint").notNull(),
    displayLabel: text("display_label").notNull(),
    platform: text("platform", {
      enum: ["darwin", "linux", "win32"],
    }).notNull(),
    arch: text("arch", { enum: ["arm64", "x64"] }).notNull(),
    protocolVersion: integer("protocol_version").notNull(),
    displayDigest: text("display_digest").notNull(),
    requestDigest: text("request_digest").notNull(),
    discoveryAt: timestamp("discovery_at", { withTimezone: true }).notNull(),
    policyRevision: bigint("policy_revision", { mode: "bigint" }).notNull(),
    presentationMode: text("presentation_mode", {
      enum: ["manual", "loopback"],
    }).notNull(),
    presentationGeneration: integer("presentation_generation")
      .notNull()
      .default(1),
    launchGeneration: text("launch_generation"),
    loopbackPort: integer("loopback_port"),
    userCodeLookupDigest: text("user_code_lookup_digest"),
    state: text("state", {
      enum: [
        ...browserAuthorizationOpenStates,
        ...browserAuthorizationUnusedStates,
        "committed",
      ],
    }).notNull(),
    revision: integer("revision").notNull().default(1),
    browserCookieDigest: text("browser_cookie_digest"),
    sessionBindingDigest: text("session_binding_digest"),
    decisionNonceDigest: text("decision_nonce_digest"),
    decisionWitnessDigest: text("decision_witness_digest"),
    reviewedByUserId: text("reviewed_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    reviewedAccountSecurityRevision: bigint(
      "reviewed_account_security_revision",
      { mode: "bigint" },
    ),
    approvedByUserId: text("approved_by_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    approvedAccountSecurityRevision: bigint(
      "approved_account_security_revision",
      { mode: "bigint" },
    ),
    approvedAt: timestamp("approved_at", { withTimezone: true }),
    committedHostId: text("committed_host_id")
      .unique()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    committedCredentialId: text("committed_credential_id")
      .unique()
      .references(() => executionHostCredentials.id, { onDelete: "restrict" }),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    settledAt: timestamp("settled_at", { withTimezone: true }),
    outcomeExpiresAt: timestamp("outcome_expires_at", { withTimezone: true }),
  },
  (t) => ({
    attempt: unique("execution_host_browser_auth_attempt_uq").on(
      t.instanceId,
      t.attemptId,
    ),
    activeCode: uniqueIndex("execution_host_browser_auth_code_uq")
      .on(t.userCodeLookupDigest)
      .where(
        sql`${inLiteralList(t.state, ["pending", "browser_bound", "reviewing"])} AND ${t.userCodeLookupDigest} IS NOT NULL`,
      ),
    activeExpiry: index("execution_host_browser_auth_active_exp_idx")
      .on(t.expiresAt, t.id)
      .where(inLiteralList(t.state, browserAuthorizationOpenStates)),
    unusedRetention: index("execution_host_browser_auth_tombstone_idx")
      .on(t.settledAt, t.id)
      .where(inLiteralList(t.state, browserAuthorizationUnusedStates)),
    reviewOwner: index("execution_host_browser_auth_review_owner_idx")
      .on(t.reviewedByUserId)
      .where(sql`${t.reviewedByUserId} IS NOT NULL`),
    approvalOwner: index("execution_host_browser_auth_approval_owner_idx")
      .on(t.approvedByUserId, t.settledAt)
      .where(sql`${t.approvedByUserId} IS NOT NULL`),
    presentation: check(
      "execution_host_browser_auth_presentation_ck",
      sql`(
      (${t.presentationMode} = 'manual' AND ${t.loopbackPort} IS NULL AND ${t.launchGeneration} IS NULL)
      OR (${t.presentationMode} = 'loopback' AND ${t.loopbackPort} BETWEEN 1024 AND 65535 AND ${t.launchGeneration} IS NOT NULL)
    ) IS TRUE`,
    ),
    values: check(
      "execution_host_browser_auth_values_ck",
      sql`
      ${t.protocolVersion} > 0 AND ${t.policyRevision} > 0 AND ${t.revision} > 0 AND ${t.presentationGeneration} > 0
      AND ${inLiteralList(t.platform, ["darwin", "linux", "win32"])}
      AND ${inLiteralList(t.arch, ["arm64", "x64"])}
      AND char_length(${t.displayLabel}) BETWEEN 1 AND 128
      AND ${t.expiresAt} > ${t.createdAt}`,
    ),
    stateShape: check(
      "execution_host_browser_auth_state_shape_ck",
      sql`(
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
    ) IS TRUE`,
    ),
  }),
);

export const executionHostBrowserCandidates = pgTable(
  "execution_host_browser_candidates",
  {
    id: text("id").primaryKey(),
    authorizationId: text("authorization_id")
      .notNull()
      .references(() => executionHostBrowserAuthorizations.id, {
        onDelete: "cascade",
      }),
    launchGeneration: text("launch_generation").notNull(),
    cookieDigest: text("cookie_digest").notNull().unique(),
    publicChallenge: text("public_challenge").notNull().unique(),
    loopbackPort: integer("loopback_port").notNull(),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    boundAt: timestamp("bound_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
  },
  (t) => ({
    generation: index("execution_host_browser_candidates_generation_idx").on(
      t.authorizationId,
      t.launchGeneration,
    ),
    expiry: index("execution_host_browser_candidates_expiration_idx").on(
      t.expiresAt,
      t.id,
    ),
    port: check(
      "execution_host_browser_candidates_loopback_port_ck",
      sql`${t.loopbackPort} BETWEEN 1024 AND 65535`,
    ),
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
    primary: primaryKey({
      columns: [t.bucketKind, t.bucketKeyHash, t.windowStart],
    }),
    expiry: index("execution_host_browser_rate_limits_expiry_idx").on(
      t.expiresAt,
    ),
    activeByKind: index(
      "execution_host_browser_rate_limits_kind_expiry_idx",
    ).on(t.bucketKind, t.expiresAt),
    hits: check(
      "execution_host_browser_rate_limits_hits_ck",
      sql`${t.hits} > 0`,
    ),
  }),
);

export const executionHostInvitations = pgTable(
  "execution_host_invitations",
  {
    id: text("id").primaryKey(),
    instanceId: text("instance_id").notNull(),
    issuedByUserId: text("issued_by_user_id")
      .notNull()
      .references(() => users.id, { onDelete: "restrict" }),
    ownerUserId: text("owner_user_id").references(() => users.id, {
      onDelete: "restrict",
    }),
    label: text("label").notNull(),
    secretDigest: text("secret_digest").notNull().unique(),
    revision: integer("revision").notNull().default(1),
    issuedAt: timestamp("issued_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    revokedAt: timestamp("revoked_at", { withTimezone: true }),
    consumedAt: timestamp("consumed_at", { withTimezone: true }),
    redeemedHostId: text("redeemed_host_id")
      .unique()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    redeemedCredentialId: text("redeemed_credential_id")
      .unique()
      .references(() => executionHostCredentials.id, { onDelete: "restrict" }),
    attemptId: text("attempt_id"),
    directConversion: jsonb("direct_conversion").$type<DirectHostConversion>(),
  },
  (t) => ({
    expire: index("execution_host_invitations_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.consumedAt} IS NULL AND ${t.revokedAt} IS NULL`),
    revisionBounds: check(
      "execution_host_invitations_revision_ck",
      sql`${t.revision} > 0`,
    ),
    conversionShape: check(
      "execution_host_invitations_direct_conversion_ck",
      sql`
      ${t.directConversion} IS NULL OR (${t.ownerUserId} IS NULL
        AND jsonb_typeof(${t.directConversion}) = 'object'
        AND octet_length(${t.directConversion}::text) <= 2048
        AND ${t.directConversion} ?& ARRAY['hostKey','storeId','streamId','acknowledgedThrough','publicKey'])
    `,
    ),
    shape: check(
      "execution_host_invitations_shape_ck",
      sql`(
      ${t.secretDigest} ~ '^[a-f0-9]{64}$' AND char_length(${t.label}) BETWEEN 1 AND 128
      AND ${t.expiresAt} > ${t.issuedAt}
      AND ((${t.consumedAt} IS NULL AND ${t.redeemedHostId} IS NULL AND ${t.redeemedCredentialId} IS NULL AND ${t.attemptId} IS NULL)
        OR (${t.consumedAt} < ${t.expiresAt} AND ${t.redeemedHostId} IS NOT NULL AND ${t.redeemedCredentialId} IS NOT NULL AND ${t.attemptId} IS NOT NULL AND ${t.revokedAt} IS NULL))
    ) IS TRUE`,
    ),
  }),
);

export const executionHostDelivery = pgTable(
  "execution_host_delivery",
  {
    hostId: text("host_id")
      .primaryKey()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    credentialGeneration: bigint("credential_generation", {
      mode: "bigint",
    }).notNull(),
    sessionId: text("session_id").notNull().unique(),
    bootId: text("boot_id").notNull(),
    gatewayId: text("gateway_id").notNull(),
    mode: text("mode", { enum: ["wss", "httpsPoll"] }).notNull(),
    wireVersion: integer("wire_version").notNull().default(1),
    effectiveOperations: jsonb("effective_operations")
      .$type<string[]>()
      .notNull()
      .default([]),
    attemptId: text("attempt_id").notNull(),
    attemptDigest: text("attempt_digest").notNull(),
    successorPublicKey: text("successor_public_key").notNull(),
    attachmentId: text("attachment_id"),
    pollNonce: text("poll_nonce"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
    lastContactAt: timestamp("last_contact_at", {
      withTimezone: true,
    }).notNull(),
    closedAt: timestamp("closed_at", { withTimezone: true }),
  },
  (t) => ({
    live: index("execution_host_delivery_expiry_idx")
      .on(t.expiresAt)
      .where(sql`${t.closedAt} IS NULL`),
    credential: foreignKey({
      name: "execution_host_delivery_credential_fk",
      columns: [t.hostId, t.credentialGeneration],
      foreignColumns: [
        executionHostCredentials.hostId,
        executionHostCredentials.generation,
      ],
    }).onDelete("restrict"),
    shape: check(
      "execution_host_delivery_shape_ck",
      sql`(
      ${t.generation} > 0 AND ${t.attemptDigest} ~ '^[a-f0-9]{64}$'
      AND ${t.wireVersion} BETWEEN 1 AND 65535
      AND jsonb_typeof(${t.effectiveOperations}) = 'array' AND octet_length(${t.effectiveOperations}::text) <= 32768
      AND ${t.expiresAt} > ${t.lastContactAt}
      AND ((${t.mode} = 'wss' AND ${t.attachmentId} IS NOT NULL AND ${t.pollNonce} IS NULL)
        OR (${t.mode} = 'httpsPoll' AND ${t.attachmentId} IS NULL))
    ) IS TRUE`,
    ),
  }),
);

export const executionHostSessionOffers = pgTable(
  "execution_host_session_offers",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    credentialGeneration: bigint("credential_generation", {
      mode: "bigint",
    }).notNull(),
    attemptId: text("attempt_id").notNull(),
    mode: text("mode", { enum: ["wss", "httpsPoll"] }).notNull(),
    hello: jsonb("hello").$type<ExecutionHostHello>().notNull(),
    helloDigest: text("hello_digest").notNull(),
    wireVersion: integer("wire_version").notNull(),
    effectiveOperations: jsonb("effective_operations")
      .$type<string[]>()
      .notNull(),
    attachmentId: text("attachment_id"),
    gatewayId: text("gateway_id"),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    hostMode: unique("execution_host_session_offers_mode_uq").on(
      t.hostId,
      t.mode,
    ),
    credential: foreignKey({
      name: "execution_host_session_offers_credential_fk",
      columns: [t.hostId, t.credentialGeneration],
      foreignColumns: [
        executionHostCredentials.hostId,
        executionHostCredentials.generation,
      ],
    }).onDelete("restrict"),
    shape: check(
      "execution_host_session_offers_shape_ck",
      sql`(
      ${t.mode} IN ('wss', 'httpsPoll') AND ${t.wireVersion} BETWEEN 1 AND 65535
      AND ${t.helloDigest} ~ '^[a-f0-9]{64}$'
      AND jsonb_typeof(${t.hello}) = 'object' AND octet_length(${t.hello}::text) <= 32768
      AND jsonb_typeof(${t.effectiveOperations}) = 'array' AND octet_length(${t.effectiveOperations}::text) <= 32768
      AND ((${t.gatewayId} IS NULL AND ${t.attachmentId} IS NULL)
        OR (${t.gatewayId} IS NOT NULL AND ${t.attachmentId} IS NOT NULL AND ${t.mode} = 'wss'))
    ) IS TRUE`,
    ),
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

export const executionHostReadRelays = pgTable(
  "execution_host_read_relays",
  {
    id: text("id").primaryKey(),
    hostId: text("host_id")
      .notNull()
      .references(() => executionHostEnrollments.hostId, {
        onDelete: "restrict",
      }),
    generation: bigint("generation", { mode: "bigint" }).notNull(),
    sessionId: text("session_id").notNull(),
    ownerGatewayId: text("owner_gateway_id").notNull(),
    requesterGatewayId: text("requester_gateway_id").notNull(),
    state: text("state", { enum: ["queued", "running", "done", "failed"] })
      .notNull()
      .default("queued"),
    request: jsonb("request").$type<ExecutionHostRelayOperation>().notNull(),
    result: jsonb("result").$type<ExecutionHostReadResult>(),
    transferBytes: executionTransferBytes("transfer_bytes"),
    transferClaimed: boolean("transfer_claimed").notNull().default(false),
    attemptId: uuid("attempt_id"),
    windowIndex: integer("window_index").notNull().default(0),
    windowOffset: bigint("window_offset", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
    windowLength: integer("window_length"),
    windowSha256: text("window_sha256"),
    windowState: text("window_state", {
      enum: [
        "single",
        "awaiting_producer",
        "window_ready",
        "window_claimed",
        "awaiting_final_reply",
      ],
    })
      .notNull()
      .default("single"),
    windowExpiresAt: timestamp("window_expires_at", { withTimezone: true }),
    createdAt: timestamp("created_at", { withTimezone: true }).notNull(),
    expiresAt: timestamp("expires_at", { withTimezone: true }).notNull(),
  },
  (t) => ({
    queue: index("execution_host_read_relays_queue_idx")
      .on(t.ownerGatewayId, t.createdAt)
      .where(sql`${t.state} = 'queued'`),
    expiry: index("execution_host_read_relays_expiry_idx").on(t.expiresAt),
    host: index("execution_host_read_relays_host_idx").on(
      t.hostId,
      t.expiresAt,
    ),
    activeSlots: index("execution_host_read_relays_active_slots_idx")
      .on(t.hostId, t.expiresAt)
      .where(sql`${t.state} IN ('queued', 'running')`),
    windowDispatch: index("execution_host_read_relays_window_dispatch_idx")
      .on(t.ownerGatewayId, t.windowExpiresAt)
      .where(sql`${t.state} = 'running' AND ${t.windowState} = 'window_ready'`),
    mwTransferUnique: uniqueIndex("execution_host_read_relays_mw_transfer_uq")
      .on(sql`(${t.request}->'multiWindow'->'windowOffer'->>'transferId')`)
      .where(
        sql`${t.state} IN ('queued', 'running') AND ${t.windowState} <> 'single' AND (${t.request}->'multiWindow'->'windowOffer'->>'transferId') IS NOT NULL`,
      ),
    transferShape: check(
      "execution_host_read_relays_transfer_ck",
      sql`(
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
    ) IS TRUE`,
    ),
    shape: check(
      "execution_host_read_relays_shape_ck",
      sql`(
      ${t.generation} > 0 AND ${t.expiresAt} > ${t.createdAt}
      AND ${t.state} IN ('queued','running','done','failed')
      AND jsonb_typeof(${t.request}) = 'object' AND octet_length(${t.request}::text) <= 4096
      AND ((${t.state} = 'done' AND jsonb_typeof(${t.result}) = 'object'
        AND octet_length(${t.result}::text) <= 2097152)
        OR (${t.state} <> 'done' AND ${t.result} IS NULL))
    ) IS TRUE`,
    ),
  }),
);

export const executionHostObservations = pgTable(
  "execution_host_observations",
  {
    hostId: text("host_id")
      .primaryKey()
      .references(() => executionHosts.id, { onDelete: "restrict" }),
    observationId: text("observation_id").notNull(),
    observedAt: timestamp("observed_at", { withTimezone: true }).notNull(),
    bootId: text("boot_id"),
    descriptor: jsonb("descriptor").$type<ExecutionHostDescriptor>().notNull(),
    ownerSlots: integer("owner_slots"),
  },
  (t) => ({
    observed: index("execution_host_observations_time_idx").on(
      t.observedAt,
      t.hostId,
    ),
    limits: check(
      "execution_host_observations_limits_ck",
      sql`
      jsonb_typeof(${t.descriptor}) = 'object' AND octet_length(${t.descriptor}::text) <= 32768
      AND (${t.ownerSlots} IS NULL OR ${t.ownerSlots} BETWEEN 0 AND 1024)
    `,
    ),
  }),
);

export const executionHostInventoryRevision = pgTable(
  "execution_host_inventory_revision",
  {
    id: text("id").primaryKey(),
    revision: bigint("revision", { mode: "bigint" })
      .notNull()
      .default(sql`0`),
  },
  (t) => ({
    singleton: check(
      "execution_host_inventory_revision_singleton_ck",
      sql`${t.id} = 'singleton' AND ${t.revision} >= 0`,
    ),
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

export type ExecutionHost = typeof executionHosts.$inferSelect;
