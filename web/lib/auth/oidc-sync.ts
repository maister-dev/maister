import "server-only";

import type { ExternalProviderConfig } from "@/lib/auth/config";
import type {
  OidcSignInErrorCode,
  OidcSyncedClaimsSummary,
} from "@/lib/auth/types";
import type { AccountStatus, GlobalRole, ProjectRole } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import { and, eq, inArray, ne, sql } from "drizzle-orm";
import pino from "pino";

import { loadAuthConfig } from "@/lib/auth/config";
import {
  conflictingProviderBinding,
  hasOtherUsableAdmin,
  providerAccountBinding,
} from "@/lib/auth/identity-policy";
import {
  buildSyncedClaimsSummary,
  evaluateAccessFilters,
  resolveGlobalRole,
  resolveProjectRoles,
  type ResolvedProjectRole,
} from "@/lib/auth/oidc-claims";
import { encryptAccountToken } from "@/lib/auth/token-crypto";
import { getDb } from "@/lib/db/client";
import { isUniqueViolation } from "@/lib/db/pg-error";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { cancelClarificationsForRecipientWithoutProjectAccess } from "@/lib/tasks/clarification-requests";

const log = pino({
  name: "auth-oidc-sync",
  level: process.env.LOG_LEVEL ?? "info",
});

const { accounts, projectMembers, projects, users } = schema;

type Db = NodePgDatabase<typeof schema>;
type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

function db(): Db {
  return getDb();
}

export interface ReconcileOidcTokensInput {
  type?: string;
  accessToken?: string | null;
  refreshToken?: string | null;
  idToken?: string | null;
  expiresAt?: number | null;
  tokenType?: string | null;
  scope?: string | null;
  sessionState?: string | null;
}

export interface ReconcileOidcSignInInput {
  provider: ExternalProviderConfig;
  providerAccountId: string;
  email: string | null | undefined;
  emailVerified: boolean;
  name?: string | null;
  image?: string | null;
  providerUsername?: string | null;
  issuer?: string | null;
  claims: Record<string, unknown>;
  tokens: ReconcileOidcTokensInput;
  /** Internal test-only hooks for deterministic two-racer lock verification. */
  _testHooks?: {
    afterEmailLock?: () => Promise<void>;
    afterAdminLock?: () => Promise<void>;
  };
}

export interface ReconciledOidcUser {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  role: GlobalRole;
  accountStatus: AccountStatus;
  mustChangePassword: boolean;
}

export type ReconcileOidcSignInResult =
  | {
      ok: true;
      user: ReconciledOidcUser;
      action: "created" | "linked" | "updated";
      roleManagedByProvider: string | null;
    }
  | {
      ok: false;
      error: OidcSignInErrorCode;
    };

interface EncryptedTokens {
  accessToken: string | null;
  refreshToken: string | null;
  idToken: string | null;
}

function encryptIncomingTokens(
  providerId: string,
  providerAccountId: string,
  tokens: ReconcileOidcTokensInput,
): EncryptedTokens {
  return {
    accessToken: tokens.accessToken
      ? encryptAccountToken(tokens.accessToken, {
          provider: providerId,
          providerAccountId,
          field: "access_token",
        })
      : null,
    refreshToken: tokens.refreshToken
      ? encryptAccountToken(tokens.refreshToken, {
          provider: providerId,
          providerAccountId,
          field: "refresh_token",
        })
      : null,
    idToken: tokens.idToken
      ? encryptAccountToken(tokens.idToken, {
          provider: providerId,
          providerAccountId,
          field: "id_token",
        })
      : null,
  };
}

async function resolveNextGlobalRole(
  tx: Tx,
  params: {
    userId: string;
    currentRole: GlobalRole;
    currentStatus: AccountStatus;
    currentManagedBy: string | null;
    desiredRole: GlobalRole;
    provider: ExternalProviderConfig;
    adminLockHeld: boolean;
    afterAdminLock?: () => Promise<void>;
  },
): Promise<{ role: GlobalRole; roleManagedByProvider: string | null }> {
  const {
    userId,
    currentRole,
    currentStatus,
    currentManagedBy,
    desiredRole,
    provider,
    adminLockHeld,
    afterAdminLock,
  } = params;

  if (provider.roleSyncMode !== "sync_on_login") {
    // Multi-provider isolation: only clear the lock if THIS provider owned it.
    const nextManagedBy =
      currentManagedBy === provider.id ? null : currentManagedBy;

    return { role: currentRole, roleManagedByProvider: nextManagedBy };
  }

  let nextRole: GlobalRole = desiredRole;

  if (
    currentRole === "admin" &&
    currentStatus === "active" &&
    desiredRole !== "admin"
  ) {
    if (!adminLockHeld) {
      throw new MaisterError(
        "CRASH",
        "Invariant violated: admin-user-active-admin advisory lock must be acquired before users FOR UPDATE",
      );
    }
    await afterAdminLock?.();

    if (!(await hasOtherUsableAdmin(tx, userId, loadAuthConfig()))) {
      log.error(
        {
          userId,
          providerId: provider.id,
          requestedRole: desiredRole,
        },
        "[FIX:usable-admin] OIDC demotion would remove the last available admin",
      );
      nextRole = "admin";
    }
  }

  return { role: nextRole, roleManagedByProvider: provider.id };
}

async function reconcileProjectMemberships(
  tx: Tx,
  params: {
    userId: string;
    provider: ExternalProviderConfig;
    action: "created" | "linked" | "updated";
    resolvedProjects: ResolvedProjectRole[];
    now: Date;
  },
): Promise<void> {
  const { userId, provider, action, resolvedProjects, now } = params;

  const shouldApply =
    provider.roleSyncMode === "sync_on_login" ||
    (provider.roleSyncMode === "initial_only" && action === "created");

  if (!shouldApply) {
    // Release stale provider ownership markers when this provider is no longer sync_on_login
    // so manual admin edits stay decoupled if sync_on_login is later re-enabled.
    if (provider.roleSyncMode !== "sync_on_login" && action !== "created") {
      await tx
        .update(projectMembers)
        .set({ managedByProvider: null, updatedAt: now })
        .where(
          and(
            eq(projectMembers.userId, userId),
            eq(projectMembers.managedByProvider, provider.id),
          ),
        );
    }

    return;
  }

  const hasMappingConfigured =
    Boolean(provider.projectRolePattern) ||
    Object.keys(provider.projectRoleMap).length > 0;

  const existingRows = await tx
    .select({
      id: projectMembers.id,
      projectId: projectMembers.projectId,
      role: projectMembers.role,
      managedByProvider: projectMembers.managedByProvider,
    })
    .from(projectMembers)
    .where(eq(projectMembers.userId, userId));

  const hasExistingManaged = existingRows.some(
    (r) => r.managedByProvider === provider.id,
  );

  if (!hasMappingConfigured && !hasExistingManaged) return;

  const slugs = resolvedProjects.map((p) => p.projectSlug);
  const projectRows =
    slugs.length > 0
      ? await tx
          .select({ id: projects.id, slug: projects.slug })
          .from(projects)
          .where(inArray(projects.slug, slugs))
      : [];

  const projectIdBySlug = new Map(projectRows.map((p) => [p.slug, p.id]));
  const desiredByProjectId = new Map<string, ProjectRole>();
  let unknownSlugs = 0;

  for (const mapped of resolvedProjects) {
    const projectId = projectIdBySlug.get(mapped.projectSlug);

    if (!projectId) {
      unknownSlugs += 1;
      continue;
    }

    desiredByProjectId.set(projectId, mapped.role);
  }

  const existingByProjectId = new Map(
    existingRows.map((r) => [r.projectId, r]),
  );
  const actorTag = `oidc:${provider.id}`;

  let added = 0;
  let updated = 0;
  let removed = 0;
  let skippedManual = 0;

  for (const [projectId, desiredRole] of desiredByProjectId.entries()) {
    const existing = existingByProjectId.get(projectId);

    if (!existing) {
      const inserted = await tx
        .insert(projectMembers)
        .values({
          id: randomUUID(),
          projectId,
          userId,
          role: desiredRole,
          addedBy: actorTag,
          managedByProvider:
            provider.roleSyncMode === "sync_on_login" ? provider.id : null,
        })
        .onConflictDoNothing({
          target: [projectMembers.projectId, projectMembers.userId],
        })
        .returning({ id: projectMembers.id });

      if (inserted.length > 0) {
        added += 1;
      } else {
        skippedManual += 1;
      }
      continue;
    }

    if (existing.managedByProvider !== provider.id) {
      skippedManual += 1;
      continue;
    }

    if (existing.role !== desiredRole) {
      await tx
        .update(projectMembers)
        .set({
          role: desiredRole,
          updatedBy: actorTag,
          updatedAt: now,
        })
        .where(eq(projectMembers.id, existing.id));
      updated += 1;

      if (desiredRole === "viewer" && existing.role !== "viewer") {
        await cancelClarificationsForRecipientWithoutProjectAccess(
          tx as unknown as ReturnType<typeof getDb>,
          userId,
          projectId,
        );
      }
    }
  }

  if (provider.roleSyncMode === "sync_on_login") {
    for (const existing of existingRows) {
      if (
        existing.managedByProvider === provider.id &&
        !desiredByProjectId.has(existing.projectId)
      ) {
        await tx
          .delete(projectMembers)
          .where(eq(projectMembers.id, existing.id));
        await cancelClarificationsForRecipientWithoutProjectAccess(
          tx as unknown as ReturnType<typeof getDb>,
          userId,
          existing.projectId,
        );
        removed += 1;
      }
    }
  }

  log.debug(
    {
      userId,
      providerId: provider.id,
      added,
      updated,
      removed,
      skippedManual,
      unknownSlugs,
    },
    "[auth-oidc-sync.reconcileProjectMemberships] synced project memberships",
  );
}

async function upsertEncryptedAccount(
  tx: Tx,
  params: {
    userId: string;
    provider: ExternalProviderConfig;
    providerAccountId: string;
    normalizedEmail: string;
    providerUsername: string | null;
    tokens: ReconcileOidcTokensInput;
    encrypted: EncryptedTokens;
    summary: OidcSyncedClaimsSummary;
    now: Date;
  },
): Promise<void> {
  const {
    userId,
    provider,
    providerAccountId,
    normalizedEmail,
    providerUsername,
    tokens,
    encrypted,
    summary,
    now,
  } = params;

  const binding = providerAccountBinding(provider);

  const updated = await tx
    .insert(accounts)
    .values({
      userId,
      type: binding.type,
      provider: provider.id,
      providerAccountId,
      access_token: encrypted.accessToken,
      refresh_token: encrypted.refreshToken,
      id_token: encrypted.idToken,
      expires_at: tokens.expiresAt ?? null,
      token_type: tokens.tokenType ?? null,
      scope: tokens.scope ?? null,
      session_state: tokens.sessionState ?? null,
      issuer: binding.issuer,
      providerEmail: normalizedEmail,
      providerUsername,
      lastSyncedAt: now,
      syncedClaimsSummary: summary,
    })
    .onConflictDoUpdate({
      target: [accounts.provider, accounts.providerAccountId],
      set: {
        access_token: encrypted.accessToken,
        ...(encrypted.refreshToken !== null
          ? { refresh_token: encrypted.refreshToken }
          : {}),
        ...(encrypted.idToken !== null ? { id_token: encrypted.idToken } : {}),
        expires_at: tokens.expiresAt ?? null,
        token_type: tokens.tokenType ?? null,
        scope: tokens.scope ?? null,
        session_state: tokens.sessionState ?? null,
        providerEmail: normalizedEmail,
        providerUsername,
        lastSyncedAt: now,
        syncedClaimsSummary: summary,
      },
      setWhere: and(
        eq(accounts.userId, userId),
        eq(accounts.type, binding.type),
        sql`${accounts.issuer} IS NOT DISTINCT FROM ${binding.issuer}`,
      ),
    })
    .returning({ userId: accounts.userId });

  if (updated.length === 0) {
    throw new MaisterError(
      "CONFLICT",
      "The external account binding changed during sign-in",
    );
  }
}

type ExistingUserRow = typeof users.$inferSelect;

async function reconcileExistingUser(
  tx: Tx,
  params: {
    action: "updated" | "linked";
    existingUser: ExistingUserRow;
    input: ReconcileOidcSignInInput;
    normalizedEmail: string;
    desiredRole: GlobalRole;
    resolvedProjects: ResolvedProjectRole[];
    summary: OidcSyncedClaimsSummary;
    encrypted: EncryptedTokens;
    adminLockHeld: boolean;
    now: Date;
    actorTag: string;
  },
): Promise<ReconcileOidcSignInResult> {
  const {
    action,
    existingUser,
    input,
    normalizedEmail,
    desiredRole,
    resolvedProjects,
    summary,
    encrypted,
    adminLockHeld,
    now,
    actorTag,
  } = params;
  const { provider, providerAccountId, tokens } = input;

  const promotedToActive =
    existingUser.accountStatus === "pending" &&
    provider.provisioningMode === "auto_active";
  const finalStatus: AccountStatus = promotedToActive
    ? "active"
    : existingUser.accountStatus;

  // Minimal-friction pre-account-takeover guard: whenever a verified external
  // identity reconciles against an unapproved pending local row that already
  // had a passwordHash (under ANY provisioningMode — auto_active,
  // pending_approval, or existing_only), wipe the unverified local password so
  // the pre-registrant cannot sign in locally after approval or auto-activation.
  const wipePendingLocalPassword =
    existingUser.accountStatus === "pending" &&
    existingUser.passwordHash !== null;

  if (wipePendingLocalPassword) {
    log.info(
      { userId: existingUser.id, providerId: provider.id, action },
      "[FIX:oidc-pending-takeover] clearing unapproved local passwordHash upon verified external reconciliation",
    );
  }

  // Pass pre-promotion DB status so a pending admin synced to member is not
  // erroneously kept as admin by the last-active-admin guard.
  const { role: nextRole, roleManagedByProvider } = await resolveNextGlobalRole(
    tx,
    {
      userId: existingUser.id,
      currentRole: existingUser.role,
      currentStatus: existingUser.accountStatus,
      currentManagedBy: existingUser.roleManagedByProvider,
      desiredRole,
      provider,
      adminLockHeld,
      afterAdminLock: input._testHooks?.afterAdminLock,
    },
  );

  const nextName = provider.syncProfileOnLogin
    ? action === "updated"
      ? (input.name ?? existingUser.name)
      : (existingUser.name ?? input.name ?? null)
    : existingUser.name;
  const nextImage = provider.syncProfileOnLogin
    ? (input.image ?? existingUser.image)
    : existingUser.image;
  const nextEmail = action === "updated" ? normalizedEmail : existingUser.email;
  const emailChanged = action === "updated" && existingUser.email !== nextEmail;
  const stampEmailVerified =
    emailChanged ||
    (action === "linked" &&
      input.emailVerified &&
      existingUser.emailVerified === null);
  const nextMustChangePassword =
    !wipePendingLocalPassword && existingUser.mustChangePassword;

  try {
    await tx
      .update(users)
      .set({
        ...(action === "updated" ? { email: nextEmail } : {}),
        ...(stampEmailVerified ? { emailVerified: now } : {}),
        name: nextName,
        image: nextImage,
        ...(wipePendingLocalPassword
          ? { passwordHash: null, mustChangePassword: false }
          : {}),
        role: nextRole,
        roleManagedByProvider,
        accountStatus: finalStatus,
        ...(promotedToActive
          ? {
              accountStatusUpdatedAt: now,
              accountStatusUpdatedBy: actorTag,
            }
          : {}),
        lastAuthProvider: provider.id,
        lastLoginAt: finalStatus === "active" ? now : existingUser.lastLoginAt,
        updatedAt: now,
      })
      .where(eq(users.id, existingUser.id));
  } catch (err) {
    if (isUniqueViolation(err, "users_email_unique")) {
      return { ok: false, error: "email_conflict" };
    }
    throw err;
  }

  await upsertEncryptedAccount(tx, {
    userId: existingUser.id,
    provider,
    providerAccountId,
    normalizedEmail,
    providerUsername: input.providerUsername ?? null,
    tokens,
    encrypted,
    summary,
    now,
  });

  await reconcileProjectMemberships(tx, {
    userId: existingUser.id,
    provider,
    action,
    resolvedProjects,
    now,
  });

  if (finalStatus !== "active") {
    log.warn(
      {
        userId: existingUser.id,
        providerId: provider.id,
        reason: "pending",
      },
      "[auth-oidc-sync.reconcileOidcSignIn] account awaiting approval",
    );

    return { ok: false, error: "pending" };
  }

  log.info(
    {
      userId: existingUser.id,
      providerId: provider.id,
      action,
      status: finalStatus,
      role: nextRole,
      roleManagedByProvider,
    },
    "[auth-oidc-sync.reconcileOidcSignIn] reconciled sign-in",
  );

  return {
    ok: true,
    action,
    roleManagedByProvider,
    user: {
      id: existingUser.id,
      email: nextEmail,
      name: nextName,
      image: nextImage,
      role: nextRole,
      accountStatus: finalStatus,
      mustChangePassword: nextMustChangePassword,
    },
  };
}

export async function reconcileOidcSignIn(
  input: ReconcileOidcSignInInput,
): Promise<ReconcileOidcSignInResult> {
  const { provider, providerAccountId, claims, tokens } = input;
  const normalizedEmail = input.email?.trim().toLowerCase() ?? "";
  const binding = providerAccountBinding(provider);

  log.debug(
    { providerId: provider.id, hasEmail: Boolean(normalizedEmail) },
    "[auth-oidc-sync.reconcileOidcSignIn] entry",
  );

  if (
    (tokens.type !== undefined && tokens.type !== binding.type) ||
    (input.issuer != null && input.issuer !== binding.issuer)
  ) {
    log.warn(
      { providerId: provider.id, reason: "provider_binding_mismatch" },
      "[FIX:oidc-issuer-binding] callback disagrees with the configured provider",
    );

    return { ok: false, error: "link_conflict" };
  }

  if (!normalizedEmail) {
    log.warn(
      { providerId: provider.id, reason: "email_missing" },
      "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
    );

    return { ok: false, error: "email_missing" };
  }

  // Domain allow-lists require an IdP-verified email so an unverified email
  // cannot bypass allowedDomains on new provisioning or squat an org address.
  if (provider.allowedDomains.length > 0 && !input.emailVerified) {
    log.warn(
      { providerId: provider.id, reason: "email_unverified" },
      "[FIX:oidc-unverified-domain] rejected unverified email with allowedDomains configured",
    );

    return { ok: false, error: "email_unverified" };
  }

  const filterRes = evaluateAccessFilters(provider, {
    email: normalizedEmail,
    claims,
  });

  if (!filterRes.allowed) {
    log.warn(
      { providerId: provider.id, reason: filterRes.reason },
      "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
    );

    return { ok: false, error: filterRes.reason };
  }

  const roleRes = resolveGlobalRole(provider, claims);

  if (!roleRes.ok) {
    log.warn(
      { providerId: provider.id, reason: "role_required" },
      "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
    );

    return { ok: false, error: "role_required" };
  }

  const resolvedProjects = resolveProjectRoles(provider, claims);
  const summary = buildSyncedClaimsSummary(
    roleRes.matchedRoles,
    resolvedProjects,
    filterRes.groups,
  );
  const encrypted = encryptIncomingTokens(
    provider.id,
    providerAccountId,
    tokens,
  );
  const now = new Date();
  const actorTag = `oidc:${provider.id}`;
  const mayDemoteAdmin =
    provider.roleSyncMode === "sync_on_login" && roleRes.role !== "admin";

  return db().transaction(
    async (tx) => {
      // Take the admin lock before identity locks so admin edits can lock users in the same order.
      if (mayDemoteAdmin) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${"admin-user-active-admin"}, 0))`,
        );
      }

      // Serialize the first binding across subjects during a configuration rollout.
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-provider:${provider.id}`}, 0))`,
      );
      const mismatchedBindings = await tx
        .select({ provider: accounts.provider })
        .from(accounts)
        .where(conflictingProviderBinding(provider))
        .limit(1);

      if (mismatchedBindings.length > 0) {
        log.warn(
          { providerId: provider.id, reason: "persisted_provider_binding_mismatch" },
          "[FIX:oidc-issuer-binding] configured provider conflicts with existing account bindings",
        );

        return { ok: false, error: "link_conflict" };
      }

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-sub:${provider.id}:${providerAccountId}`}, 0))`,
      );
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${`oidc-email:${normalizedEmail}`}, 0))`,
      );
      await input._testHooks?.afterEmailLock?.();

      const existingAcctRows = await tx
        .select({ userId: accounts.userId })
        .from(accounts)
        .where(
          and(
            eq(accounts.provider, provider.id),
            eq(accounts.providerAccountId, providerAccountId),
          ),
        );

      const existingAcct = existingAcctRows[0];

      if (existingAcct) {
        const userRows = await tx
          .select()
          .from(users)
          .where(eq(users.id, existingAcct.userId))
          .for("update");
        const existingUser = userRows[0];

        if (!existingUser) {
          return { ok: false, error: "oidc_error" };
        }

        if (existingUser.accountStatus === "disabled") {
          log.warn(
            {
              userId: existingUser.id,
              providerId: provider.id,
              reason: "disabled",
            },
            "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
          );

          return { ok: false, error: "disabled" };
        }

        if (existingUser.email !== normalizedEmail) {
          if (!input.emailVerified) {
            log.warn(
              {
                userId: existingUser.id,
                providerId: provider.id,
                reason: "email_unverified",
              },
              "[FIX:oidc-unverified-email-change] rejected unverified IdP email change",
            );

            return { ok: false, error: "email_unverified" };
          }

          const emailCollision = await tx
            .select({ id: users.id })
            .from(users)
            .where(
              and(
                eq(users.email, normalizedEmail),
                ne(users.id, existingUser.id),
              ),
            );

          if (emailCollision.length > 0) {
            log.warn(
              {
                userId: existingUser.id,
                providerId: provider.id,
                reason: "email_conflict",
              },
              "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
            );

            return { ok: false, error: "email_conflict" };
          }
        }

        return reconcileExistingUser(tx, {
          action: "updated",
          existingUser,
          input,
          normalizedEmail,
          desiredRole: roleRes.role,
          resolvedProjects,
          summary,
          encrypted,
          adminLockHeld: mayDemoteAdmin,
          now,
          actorTag,
        });
      }

      // No existing (provider, sub): check for an existing user by normalized email
      const emailUserRows = await tx
        .select()
        .from(users)
        .where(eq(users.email, normalizedEmail))
        .for("update");
      const existingByEmail = emailUserRows[0];

      if (existingByEmail) {
        // Check linking policy and email verification BEFORE inspecting accountStatus
        // so unverified/disallowed callers cannot probe local disabled status.
        if (provider.linkByEmail === "never") {
          log.warn(
            {
              userId: existingByEmail.id,
              providerId: provider.id,
              reason: "link_conflict",
            },
            "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
          );

          return { ok: false, error: "link_conflict" };
        }

        if (!input.emailVerified) {
          log.warn(
            {
              userId: existingByEmail.id,
              providerId: provider.id,
              reason: "email_unverified",
            },
            "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
          );

          return { ok: false, error: "email_unverified" };
        }

        if (existingByEmail.emailVerified === null) {
          const existingExternalLinks = await tx
            .select({ provider: accounts.provider })
            .from(accounts)
            .where(eq(accounts.userId, existingByEmail.id))
            .limit(1);

          if (existingExternalLinks.length > 0) {
            log.warn(
              {
                userId: existingByEmail.id,
                providerId: provider.id,
                reason: "link_conflict",
              },
              "[FIX:oidc-unverified-squat] refused linking verified identity onto an unverified external account",
            );

            return { ok: false, error: "link_conflict" };
          }
        }

        if (existingByEmail.accountStatus === "disabled") {
          log.warn(
            {
              userId: existingByEmail.id,
              providerId: provider.id,
              reason: "disabled",
            },
            "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
          );

          return { ok: false, error: "disabled" };
        }

        return reconcileExistingUser(tx, {
          action: "linked",
          existingUser: existingByEmail,
          input,
          normalizedEmail,
          desiredRole: roleRes.role,
          resolvedProjects,
          summary,
          encrypted,
          adminLockHeld: mayDemoteAdmin,
          now,
          actorTag,
        });
      }

      // Brand-new identity: enforce provisioningMode
      if (provider.provisioningMode === "existing_only") {
        log.warn(
          { providerId: provider.id, reason: "account_not_provisioned" },
          "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
        );

        return { ok: false, error: "account_not_provisioned" };
      }

      const newUserId = randomUUID();
      const finalStatus: AccountStatus =
        provider.provisioningMode === "auto_active" ? "active" : "pending";
      const initialRole: GlobalRole =
        provider.roleSyncMode === "manual" && !provider.requireMappedRole
          ? provider.defaultRole
          : roleRes.role;
      const roleManagedByProvider =
        provider.roleSyncMode === "sync_on_login" ? provider.id : null;

      try {
        await tx.insert(users).values({
          id: newUserId,
          name: input.name ?? null,
          email: normalizedEmail,
          emailVerified: input.emailVerified ? now : null,
          image: input.image ?? null,
          passwordHash: null,
          role: initialRole,
          accountStatus: finalStatus,
          mustChangePassword: false,
          roleManagedByProvider,
          lastAuthProvider: provider.id,
          lastLoginAt: finalStatus === "active" ? now : null,
          createdBy: actorTag,
        });
      } catch (err) {
        if (isUniqueViolation(err, "users_email_unique")) {
          log.warn(
            { providerId: provider.id, reason: "email_conflict" },
            "[FIX:oidc-concurrent-email] concurrent email collision on brand-new OIDC insert",
          );

          return { ok: false, error: "email_conflict" };
        }
        throw err;
      }

      await upsertEncryptedAccount(tx, {
        userId: newUserId,
        provider,
        providerAccountId,
        normalizedEmail,
        providerUsername: input.providerUsername ?? null,
        tokens,
        encrypted,
        summary,
        now,
      });

      await reconcileProjectMemberships(tx, {
        userId: newUserId,
        provider,
        action: "created",
        resolvedProjects,
        now,
      });

      if (finalStatus !== "active") {
        log.info(
          {
            userId: newUserId,
            providerId: provider.id,
            action: "created",
            status: finalStatus,
            role: initialRole,
            roleManagedByProvider,
          },
          "[auth-oidc-sync.reconcileOidcSignIn] created pending OIDC user",
        );

        return { ok: false, error: "pending" };
      }

      log.info(
        {
          userId: newUserId,
          providerId: provider.id,
          action: "created",
          status: finalStatus,
          role: initialRole,
          roleManagedByProvider,
        },
        "[auth-oidc-sync.reconcileOidcSignIn] reconciled sign-in",
      );

      return {
        ok: true,
        action: "created",
        roleManagedByProvider,
        user: {
          id: newUserId,
          email: normalizedEmail,
          name: input.name ?? null,
          image: input.image ?? null,
          role: initialRole,
          accountStatus: finalStatus,
          mustChangePassword: false,
        },
      };
    },
    { isolationLevel: "read committed" },
  );
}
