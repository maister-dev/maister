import "server-only";

import type { ExternalProviderConfig } from "@/lib/auth/config";
import type {
  OidcSignInErrorCode,
  OidcSyncedClaimsSummary,
} from "@/lib/auth/types";
import type { AccountStatus, GlobalRole, ProjectRole } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import { and, count, eq, inArray, ne, sql } from "drizzle-orm";
import pino from "pino";

import {
  buildSyncedClaimsSummary,
  evaluateAccessFilters,
  resolveGlobalRole,
  resolveProjectRoles,
  type ResolvedProjectRole,
} from "@/lib/auth/oidc-claims";
import {
  decryptAccountToken,
  encryptAccountToken,
} from "@/lib/auth/token-crypto";
import { getDb } from "@/lib/db/client";
import { isUniqueViolation } from "@/lib/db/pg-error";
import * as schema from "@/lib/db/schema";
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
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtextextended(${"admin-user-active-admin"}, 0))`,
    );
    await afterAdminLock?.();

    const adminRows = await tx
      .select({ value: count() })
      .from(users)
      .where(and(eq(users.role, "admin"), eq(users.accountStatus, "active")));

    if (Number(adminRows[0]?.value ?? 0) <= 1) {
      log.error(
        {
          userId,
          providerId: provider.id,
          requestedRole: desiredRole,
        },
        "[auth-oidc-sync.resolveNextGlobalRole] last active admin demotion blocked",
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

  if (!shouldApply) return;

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
      await tx.insert(projectMembers).values({
        id: randomUUID(),
        projectId,
        userId,
        role: desiredRole,
        addedBy: actorTag,
        managedByProvider: provider.id,
      });
      added += 1;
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
    issuer: string | null;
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
    issuer,
    tokens,
    encrypted,
    summary,
    now,
  } = params;

  const accountType =
    tokens.type ?? (provider.kind === "github" ? "oauth" : "oidc");
  const resolvedIssuer =
    issuer ?? (provider.kind === "oidc" ? provider.issuer : null);

  await tx
    .insert(accounts)
    .values({
      userId,
      type: accountType,
      provider: provider.id,
      providerAccountId,
      access_token: encrypted.accessToken,
      refresh_token: encrypted.refreshToken,
      id_token: encrypted.idToken,
      expires_at: tokens.expiresAt ?? null,
      token_type: tokens.tokenType ?? null,
      scope: tokens.scope ?? null,
      session_state: tokens.sessionState ?? null,
      issuer: resolvedIssuer,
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
        issuer: resolvedIssuer,
        providerEmail: normalizedEmail,
        providerUsername,
        lastSyncedAt: now,
        syncedClaimsSummary: summary,
      },
    });
}

export async function reconcileOidcSignIn(
  input: ReconcileOidcSignInInput,
): Promise<ReconcileOidcSignInResult> {
  const { provider, providerAccountId, claims, tokens } = input;
  const normalizedEmail = input.email?.trim().toLowerCase() ?? "";

  log.debug(
    { providerId: provider.id, hasEmail: Boolean(normalizedEmail) },
    "[auth-oidc-sync.reconcileOidcSignIn] entry",
  );

  if (!normalizedEmail) {
    log.warn(
      { providerId: provider.id, reason: "email_missing" },
      "[auth-oidc-sync.reconcileOidcSignIn] rejected login",
    );

    return { ok: false, error: "email_missing" };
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

  return db().transaction(
    async (tx) => {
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

        const promotedToActive =
          existingUser.accountStatus === "pending" &&
          provider.provisioningMode === "auto_active";
        const finalStatus: AccountStatus = promotedToActive
          ? "active"
          : existingUser.accountStatus;

        const { role: nextRole, roleManagedByProvider } =
          await resolveNextGlobalRole(tx, {
            userId: existingUser.id,
            currentRole: existingUser.role,
            currentStatus: finalStatus,
            currentManagedBy: existingUser.roleManagedByProvider,
            desiredRole: roleRes.role,
            provider,
            afterAdminLock: input._testHooks?.afterAdminLock,
          });

        try {
          await tx
            .update(users)
            .set({
              email: normalizedEmail,
              name: input.name ?? existingUser.name,
              image: input.image ?? existingUser.image,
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
              lastLoginAt:
                finalStatus === "active" ? now : existingUser.lastLoginAt,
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
          issuer: input.issuer ?? null,
          tokens,
          encrypted,
          summary,
          now,
        });

        await reconcileProjectMemberships(tx, {
          userId: existingUser.id,
          provider,
          action: "updated",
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
            action: "updated",
            status: finalStatus,
            role: nextRole,
            roleManagedByProvider,
          },
          "[auth-oidc-sync.reconcileOidcSignIn] reconciled sign-in",
        );

        return {
          ok: true,
          action: "updated",
          roleManagedByProvider,
          user: {
            id: existingUser.id,
            email: normalizedEmail,
            name: input.name ?? existingUser.name,
            image: input.image ?? existingUser.image,
            role: nextRole,
            accountStatus: finalStatus,
            mustChangePassword: existingUser.mustChangePassword,
          },
        };
      }

      // No existing (provider, sub): check for an existing user by normalized email
      const emailUserRows = await tx
        .select()
        .from(users)
        .where(eq(users.email, normalizedEmail))
        .for("update");
      const existingByEmail = emailUserRows[0];

      if (existingByEmail) {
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

        const promotedToActive =
          existingByEmail.accountStatus === "pending" &&
          provider.provisioningMode === "auto_active";
        const finalStatus: AccountStatus = promotedToActive
          ? "active"
          : existingByEmail.accountStatus;

        const { role: nextRole, roleManagedByProvider } =
          await resolveNextGlobalRole(tx, {
            userId: existingByEmail.id,
            currentRole: existingByEmail.role,
            currentStatus: finalStatus,
            currentManagedBy: existingByEmail.roleManagedByProvider,
            desiredRole: roleRes.role,
            provider,
            afterAdminLock: input._testHooks?.afterAdminLock,
          });

        await tx
          .update(users)
          .set({
            name: existingByEmail.name ?? input.name ?? null,
            image: input.image ?? existingByEmail.image,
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
            lastLoginAt:
              finalStatus === "active" ? now : existingByEmail.lastLoginAt,
            updatedAt: now,
          })
          .where(eq(users.id, existingByEmail.id));

        await upsertEncryptedAccount(tx, {
          userId: existingByEmail.id,
          provider,
          providerAccountId,
          normalizedEmail,
          providerUsername: input.providerUsername ?? null,
          issuer: input.issuer ?? null,
          tokens,
          encrypted,
          summary,
          now,
        });

        await reconcileProjectMemberships(tx, {
          userId: existingByEmail.id,
          provider,
          action: "linked",
          resolvedProjects,
          now,
        });

        if (finalStatus !== "active") {
          log.warn(
            {
              userId: existingByEmail.id,
              providerId: provider.id,
              reason: "pending",
            },
            "[auth-oidc-sync.reconcileOidcSignIn] linked pending account",
          );

          return { ok: false, error: "pending" };
        }

        log.info(
          {
            userId: existingByEmail.id,
            providerId: provider.id,
            action: "linked",
            status: finalStatus,
            role: nextRole,
            roleManagedByProvider,
          },
          "[auth-oidc-sync.reconcileOidcSignIn] reconciled sign-in",
        );

        return {
          ok: true,
          action: "linked",
          roleManagedByProvider,
          user: {
            id: existingByEmail.id,
            email: existingByEmail.email,
            name: existingByEmail.name ?? input.name ?? null,
            image: input.image ?? existingByEmail.image,
            role: nextRole,
            accountStatus: finalStatus,
            mustChangePassword: existingByEmail.mustChangePassword,
          },
        };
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

      await upsertEncryptedAccount(tx, {
        userId: newUserId,
        provider,
        providerAccountId,
        normalizedEmail,
        providerUsername: input.providerUsername ?? null,
        issuer: input.issuer ?? null,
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

export async function getDecryptedIdTokenForLogout(
  userId: string,
  providerId: string,
  providerAccountId?: string | null,
): Promise<string | null> {
  const filters = [
    eq(accounts.userId, userId),
    eq(accounts.provider, providerId),
  ];

  if (providerAccountId) {
    filters.push(eq(accounts.providerAccountId, providerAccountId));
  }

  const rows = await db()
    .select({
      provider: accounts.provider,
      providerAccountId: accounts.providerAccountId,
      idToken: accounts.id_token,
    })
    .from(accounts)
    .where(and(...filters))
    .limit(1);

  const row = rows[0];

  if (!row?.idToken) return null;

  return decryptAccountToken(row.idToken, {
    provider: row.provider,
    providerAccountId: row.providerAccountId,
    field: "id_token",
  });
}
