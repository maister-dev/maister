import type { OidcSyncedClaimsSummary } from "@/lib/auth/types";

import { sql } from "drizzle-orm";
import {
  pgTable,
  text,
  timestamp,
  boolean,
  bigint,
  index,
  check,
  integer,
  jsonb,
  primaryKey,
  uuid,
  foreignKey,
} from "drizzle-orm/pg-core";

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
    accountSecurityRevision: bigint("account_security_revision", {
      mode: "bigint",
    })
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
    accountSecurityRevisionCheck: check(
      "users_account_security_revision_ck",
      sql`${t.accountSecurityRevision} > 0`,
    ),
    workspaceModeCheck: check(
      "users_workspace_mode_check",
      sql`${t.workspaceMode} IN ('engineering', 'product')`,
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

export type User = typeof users.$inferSelect;

export type AccountStatus = User["accountStatus"];

export type Account = typeof accounts.$inferSelect;

export type Session = typeof sessions.$inferSelect;

export type VerificationToken = typeof verificationTokens.$inferSelect;

export type GlobalRole = User["role"];
