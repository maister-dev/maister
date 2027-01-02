import "server-only";

import type { AdminUserErrorReason } from "@/lib/admin-user-error";
import type { AccountStatus, GlobalRole, ProjectRole } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { randomUUID } from "node:crypto";

import {
  and,
  count,
  desc,
  eq,
  ilike,
  inArray,
  isNotNull,
  or,
  sql,
} from "drizzle-orm";
import pino from "pino";

import {
  findProviderById,
  isLocalLoginEnabled,
  isSyncOnLoginProvider,
  loadAuthConfig,
} from "@/lib/auth/config";
import { hasOtherUsableAdmin } from "@/lib/auth/identity-policy";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { cancelClarificationsForDeactivatedRecipient } from "@/lib/tasks/clarification-requests";
import { freezeOrphanedSpacesForUser } from "@/lib/spaces/access";
import {
  generateTempPassword,
  hashPassword,
  verifyPassword,
} from "@/lib/password";
import { isUniqueViolation } from "@/lib/db/pg-error";

const log = pino({ name: "users", level: process.env.LOG_LEVEL ?? "info" });
const {
  accounts,
  actorIdentities,
  nodeAttempts,
  projectMembers,
  projectTokens,
  projects,
  runs,
  scratchRuns,
  scratchTurnInputCaptures,
  tasks,
  users,
  workspaces,
} = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export type CredentialFailureReason = "invalid" | "pending" | "disabled";

export type CredentialAccountResult =
  | {
      ok: true;
      user: {
        id: string;
        email: string;
        image: string | null;
        mustChangePassword: boolean;
        name: string | null;
        role: GlobalRole;
      };
    }
  | { ok: false; reason: CredentialFailureReason };

export interface RegisteredPendingUser {
  email: string;
  id: string;
  status: "pending";
}

export interface AdminUserProject {
  id: string;
  name: string;
  role: ProjectRole;
  slug: string;
}

export interface AdminUserProviderItem {
  id: string;
  name: string;
}

export interface AdminUserListItem {
  createdAt: Date;
  email: string;
  hasLocalPassword: boolean;
  id: string;
  isRoleIdpManaged: boolean;
  lastLoginAt: Date | null;
  mustChangePassword: boolean;
  name: string | null;
  projects: AdminUserProject[];
  providerItems: AdminUserProviderItem[];
  providers: string[];
  role: GlobalRole;
  roleManagedByProvider: string | null;
  roleManagedByProviderName: string | null;
  status: AccountStatus;
  statusUpdatedAt: Date | null;
  statusUpdatedBy: string | null;
}

export interface RegisterPendingUserInput {
  email: string;
  name: string;
  password: string;
}

export interface VerifyCredentialAccountInput {
  email: string;
  password: string;
}

export interface ListAdminUsersInput {
  limit?: number;
  offset?: number;
  projectId?: string;
  q?: string;
  role?: GlobalRole;
  status?: AccountStatus;
}

export interface UpdateAdminUserInput {
  adminUserId: string;
  email?: string;
  mustChangePassword?: boolean;
  name?: string;
  password?: string;
  role?: GlobalRole;
  status?: "active" | "disabled";
  targetUserId: string;
}

export interface CreateAdminUserInput {
  adminUserId: string;
  email: string;
  name: string;
  password?: string;
  role: GlobalRole;
  status: "active" | "pending";
}

export interface HardDeleteAdminUserInput {
  adminUserId: string;
  targetUserId: string;
}

export async function registerPendingUser(
  input: RegisterPendingUserInput,
): Promise<RegisteredPendingUser> {
  const email = input.email.toLowerCase();
  const existing = await db()
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, email));

  if (existing.length > 0) {
    throw new MaisterError("CONFLICT", `User already exists: ${email}`);
  }

  const id = randomUUID();
  const passwordHash = await hashPassword(input.password);

  try {
    await db().insert(users).values({
      id,
      name: input.name,
      email,
      passwordHash,
      role: "member",
      accountStatus: "pending",
    });
  } catch (err) {
    if (isUniqueViolation(err, "users_email_unique")) {
      throw new MaisterError("CONFLICT", `User already exists: ${email}`);
    }
    throw err;
  }

  log.info({ email, userId: id }, "public user registration pending");

  return { id, email, status: "pending" };
}

export async function verifyCredentialAccount(
  input: VerifyCredentialAccountInput,
): Promise<CredentialAccountResult> {
  if (!isLocalLoginEnabled()) {
    log.warn("credential verification rejected: local login is disabled");

    return { ok: false, reason: "invalid" };
  }

  const email = input.email.toLowerCase();
  const rows = await db().select().from(users).where(eq(users.email, email));
  const user = rows[0];

  if (!user?.passwordHash) {
    log.warn({ email }, "credential verification failed: unknown user");

    return { ok: false, reason: "invalid" };
  }

  const passwordOk = await verifyPassword(input.password, user.passwordHash);

  if (!passwordOk) {
    log.warn({ email }, "credential verification failed: bad password");

    return { ok: false, reason: "invalid" };
  }

  if (user.accountStatus !== "active") {
    log.warn(
      { email, status: user.accountStatus },
      "credential verification failed: inactive account",
    );

    return {
      ok: false,
      reason: user.accountStatus === "disabled" ? "disabled" : "pending",
    };
  }

  await db()
    .update(users)
    .set({ lastLoginAt: new Date(), lastAuthProvider: "credentials" })
    .where(eq(users.id, user.id));

  return {
    ok: true,
    user: {
      id: user.id,
      email: user.email,
      name: user.name,
      image: user.image,
      role: user.role,
      mustChangePassword: user.mustChangePassword,
    },
  };
}

// Returns resolved memberIds (null = no projectId filter; empty array = early-empty).
async function resolveMemberIds(
  client: NodePgDatabase<typeof schema>,
  projectId: string | undefined,
): Promise<string[] | null> {
  if (!projectId) return null;

  const memberRows = await client
    .select({ userId: projectMembers.userId })
    .from(projectMembers)
    .where(eq(projectMembers.projectId, projectId));

  return memberRows.map((r) => r.userId);
}

// Shared WHERE clause builder for listAdminUsers and countAdminUsers.
// Returns null when the early-empty condition is detected (projectId given but no members).
async function buildUserFilters(
  client: NodePgDatabase<typeof schema>,
  input: ListAdminUsersInput,
): Promise<
  | {
      earlyEmpty: true;
    }
  | {
      earlyEmpty: false;
      // FIXME(any): drizzle SQL condition type varies by version; use unknown here.

      where: any;
    }
> {
  const memberIds = await resolveMemberIds(client, input.projectId);

  if (memberIds !== null && memberIds.length === 0) {
    return { earlyEmpty: true };
  }

  const filters = [
    input.status ? eq(users.accountStatus, input.status) : undefined,
    input.role ? eq(users.role, input.role) : undefined,
    input.q
      ? or(
          ilike(users.email, `%${input.q}%`),
          ilike(users.name, `%${input.q}%`),
        )
      : undefined,
    memberIds ? inArray(users.id, memberIds) : undefined,
  ].filter((f): f is NonNullable<typeof f> => Boolean(f));

  return {
    earlyEmpty: false,
    where: filters.length > 0 ? and(...filters) : undefined,
  };
}

export async function listExecutionHostOwnerOptions(): Promise<Array<{ value: string; label: string }>> {
  return db().select({ value: users.id, label: users.email }).from(users)
    .where(eq(users.accountStatus, "active")).orderBy(users.email, users.id);
}

export async function listAdminUsers(
  input: ListAdminUsersInput = {},
): Promise<AdminUserListItem[]> {
  const client = db();
  const built = await buildUserFilters(client, input);

  if (built.earlyEmpty) return [];

  let query = client
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      role: users.role,
      status: users.accountStatus,
      mustChangePassword: users.mustChangePassword,
      lastLoginAt: users.lastLoginAt,
      statusUpdatedAt: users.accountStatusUpdatedAt,
      statusUpdatedBy: users.accountStatusUpdatedBy,
      createdAt: users.createdAt,
      roleManagedByProvider: users.roleManagedByProvider,
      hasLocalPassword: sql<boolean>`${users.passwordHash} IS NOT NULL`,
    })
    .from(users)
    .where(built.where)
    .orderBy(desc(users.createdAt), desc(users.id))
    .$dynamic();

  if (input.limit !== undefined) query = query.limit(input.limit);
  if (input.offset !== undefined) query = query.offset(input.offset);

  const rows = await query;

  if (rows.length === 0) return [];

  const userIds = rows.map((r) => r.id);

  const [membershipRows, accountRows] = await Promise.all([
    client
      .select({
        userId: projectMembers.userId,
        role: projectMembers.role,
        id: projects.id,
        name: projects.name,
        slug: projects.slug,
      })
      .from(projectMembers)
      .innerJoin(projects, eq(projects.id, projectMembers.projectId))
      .where(inArray(projectMembers.userId, userIds)),
    client
      .select({
        userId: accounts.userId,
        provider: accounts.provider,
      })
      .from(accounts)
      .where(inArray(accounts.userId, userIds)),
  ]);

  const byUser = new Map<string, AdminUserProject[]>();

  for (const m of membershipRows) {
    const list = byUser.get(m.userId) ?? [];

    list.push({ id: m.id, name: m.name, slug: m.slug, role: m.role });
    byUser.set(m.userId, list);
  }

  const providersByUser = new Map<string, string[]>();

  for (const a of accountRows) {
    const list = providersByUser.get(a.userId) ?? [];

    if (!list.includes(a.provider)) {
      list.push(a.provider);
    }
    providersByUser.set(a.userId, list);
  }

  const authConfig = loadAuthConfig();

  return rows.map((row) => {
    const providerIds = providersByUser.get(row.id) ?? [];
    const roleProvider = row.roleManagedByProvider
      ? findProviderById(authConfig, row.roleManagedByProvider)
      : undefined;

    return {
      ...row,
      hasLocalPassword: Boolean(row.hasLocalPassword),
      isRoleIdpManaged: isSyncOnLoginProvider(
        authConfig,
        row.roleManagedByProvider,
      ),
      roleManagedByProviderName:
        roleProvider?.name ?? row.roleManagedByProvider,
      providers: providerIds,
      providerItems: providerIds.map((id) => ({
        id,
        name: findProviderById(authConfig, id)?.name ?? id,
      })),
      projects: byUser.get(row.id) ?? [],
    };
  });
}

export async function countAdminUsers(
  input: ListAdminUsersInput = {},
): Promise<number> {
  const client = db();
  const built = await buildUserFilters(client, input);

  if (built.earlyEmpty) return 0;

  const result = await client
    .select({ value: count() })
    .from(users)
    .where(built.where);

  return Number(result[0]?.value ?? 0);
}

/**
 * Apply a partial admin edit (role / status / password) to one user in a single
 * transaction. Role and status edits share a transaction-scoped lock so an
 * edit checks backup administrator access after the preceding edit commits.
 * The target row lock also coordinates edits with hard deletion.
 */
export async function updateAdminUser(
  input: UpdateAdminUserInput,
): Promise<void> {
  const { adminUserId, targetUserId } = input;
  const isSelf = adminUserId === targetUserId;

  if (isSelf && input.status === "disabled") {
    throw new MaisterError("PRECONDITION", "Admins cannot disable themselves", {
      details: {
        reason: "admin_user_self_disable" satisfies AdminUserErrorReason,
      },
    });
  }

  if (isSelf && input.role !== undefined && input.role !== "admin") {
    throw new MaisterError("PRECONDITION", "Admins cannot demote themselves", {
      details: {
        reason: "admin_user_self_demote" satisfies AdminUserErrorReason,
      },
    });
  }

  const authConfig = loadAuthConfig();
  const passwordHash =
    authConfig.localLoginEnabled && input.password !== undefined
      ? await hashPassword(input.password)
      : undefined;

  await db().transaction(
    async (tx) => {
      if (input.role !== undefined || input.status !== undefined) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtextextended(${"admin-user-active-admin"}, 0))`,
        );
      }

      const rows = await tx
        .select({
          role: users.role,
          accountStatus: users.accountStatus,
          passwordHash: users.passwordHash,
          roleManagedByProvider: users.roleManagedByProvider,
        })
        .from(users)
        .where(eq(users.id, targetUserId))
        .for("update");
      const target = rows[0];

      if (!target) {
        throw new MaisterError(
          "PRECONDITION",
          `User not found: ${targetUserId}`,
          {
            details: {
              reason: "admin_user_missing" satisfies AdminUserErrorReason,
            },
          },
        );
      }

      if (
        input.role !== undefined &&
        input.role !== target.role &&
        isSyncOnLoginProvider(authConfig, target.roleManagedByProvider)
      ) {
        log.warn(
          {
            adminUserId,
            targetUserId,
            reason: "admin_user_role_idp_managed",
          },
          "[users.updateAdminUser] refused IdP-managed role edit",
        );
        throw new MaisterError(
          "PRECONDITION",
          "Global role is managed by an active identity provider",
          {
            details: {
              reason:
                "admin_user_role_idp_managed" satisfies AdminUserErrorReason,
            },
          },
        );
      }

      if (
        !authConfig.localLoginEnabled &&
        target.passwordHash !== null &&
        (input.password !== undefined ||
          input.mustChangePassword !== undefined)
      ) {
        log.warn(
          { adminUserId, targetUserId, reason: "local_auth_disabled" },
          "[FIX:local-password-disabled] refused local password edit",
        );
        throw new MaisterError(
          "PRECONDITION",
          "Local password changes are disabled when local sign-in is off",
          {
            details: {
              reason: "local_auth_disabled" satisfies AdminUserErrorReason,
            },
          },
        );
      }

      if (
        (input.password !== undefined || input.mustChangePassword === true) &&
        !target.passwordHash
      ) {
        log.warn(
          {
            adminUserId,
            targetUserId,
            reason: "admin_user_password_idp_managed",
          },
          "[users.updateAdminUser] refused password edit for OIDC-only account",
        );
        throw new MaisterError(
          "PRECONDITION",
          "Password reset is not available for identity-provider-only accounts",
          {
            details: {
              reason:
                "admin_user_password_idp_managed" satisfies AdminUserErrorReason,
            },
          },
        );
      }

      const isActiveAdmin =
        target.role === "admin" && target.accountStatus === "active";
      const losesAdmin =
        isActiveAdmin &&
        (input.status === "disabled" ||
          (input.role !== undefined && input.role !== "admin"));

      if (
        losesAdmin &&
        !(await hasOtherUsableAdmin(tx, targetUserId, authConfig))
      ) {
        throw new MaisterError(
          "PRECONDITION",
          "At least one active admin must retain an enabled sign-in method",
          {
            details: {
              reason:
                "admin_user_last_active_admin" satisfies AdminUserErrorReason,
            },
          },
        );
      }

      const patch: Partial<typeof users.$inferInsert> = {};

      if (input.name !== undefined) patch.name = input.name;

      if (input.email !== undefined) {
        patch.email = input.email.toLowerCase();
      }

      if (input.role !== undefined && input.role !== target.role) {
        patch.role = input.role;
        // Manual admin role change passed the active-IdP lock guard; clear any
        // stale provider ownership marker so future re-enablement does not surprise.
        patch.roleManagedByProvider = null;
      }

      if (input.status !== undefined) {
        patch.accountStatus = input.status;
        patch.accountStatusUpdatedAt = new Date();
        patch.accountStatusUpdatedBy = adminUserId;
      }

      if (passwordHash !== undefined) {
        patch.passwordHash = passwordHash;
        patch.mustChangePassword = input.mustChangePassword ?? false;
      } else if (input.mustChangePassword !== undefined) {
        patch.mustChangePassword = input.mustChangePassword;
      }

      if (Object.keys(patch).length === 0) return;

      patch.updatedAt = new Date();
      patch.updatedBy = adminUserId;

      try {
        await tx.update(users).set(patch).where(eq(users.id, targetUserId));
        if (input.status === "disabled" && target.accountStatus === "active") {
          await cancelClarificationsForDeactivatedRecipient(
            tx as unknown as ReturnType<typeof getDb>,
            targetUserId,
          );
        }
        if (input.status === "disabled" || input.mustChangePassword === true) {
          await freezeOrphanedSpacesForUser(
            tx as unknown as ReturnType<typeof getDb>,
            targetUserId,
          );
        }
      } catch (err) {
        if (isUniqueViolation(err, "users_email_unique")) {
          throw new MaisterError(
            "CONFLICT",
            `Email already in use: ${patch.email}`,
            {
              details: {
                reason:
                  "admin_user_email_in_use" satisfies AdminUserErrorReason,
              },
            },
          );
        }

        throw err;
      }
    },
    { isolationLevel: "read committed" },
  );

  log.info(
    {
      adminUserId,
      targetUserId,
      role: input.role,
      status: input.status,
      passwordReset: input.password !== undefined,
    },
    "admin updated user",
  );
}

export async function createAdminUser(
  input: CreateAdminUserInput,
): Promise<{ id: string; tempPassword: string | null }> {
  const email = input.email.toLowerCase();
  const localEnabled = isLocalLoginEnabled();
  const tempPassword = localEnabled
    ? (input.password ?? generateTempPassword())
    : null;
  const passwordHash =
    tempPassword !== null ? await hashPassword(tempPassword) : null;
  const id = randomUUID();

  try {
    await db().insert(users).values({
      id,
      name: input.name,
      email,
      passwordHash,
      role: input.role,
      accountStatus: input.status,
      mustChangePassword: localEnabled,
      createdBy: input.adminUserId,
    });
  } catch (err) {
    if (isUniqueViolation(err, "users_email_unique")) {
      throw new MaisterError("CONFLICT", `User already exists: ${email}`, {
        details: {
          reason: "admin_user_email_in_use" satisfies AdminUserErrorReason,
        },
      });
    }

    throw err;
  }

  log.info(
    {
      adminUserId: input.adminUserId,
      userId: id,
      role: input.role,
      status: input.status,
      generated: input.password === undefined,
    },
    "admin created user",
  );

  return { id, tempPassword };
}

export async function hardDeleteAdminUser(
  input: HardDeleteAdminUserInput,
): Promise<void> {
  const { adminUserId, targetUserId } = input;

  if (adminUserId === targetUserId) {
    throw new MaisterError("PRECONDITION", "Admins cannot delete themselves", {
      details: {
        reason: "admin_user_self_delete" satisfies AdminUserErrorReason,
      },
    });
  }

  await db().transaction(async (tx) => {
    const rows = await tx
      .select({
        accountStatus: users.accountStatus,
        lastLoginAt: users.lastLoginAt,
      })
      .from(users)
      .where(eq(users.id, targetUserId))
      .for("update");

    const target = rows[0];

    if (!target) {
      throw new MaisterError(
        "PRECONDITION",
        `User not found: ${targetUserId}`,
        {
          details: {
            reason: "admin_user_missing" satisfies AdminUserErrorReason,
          },
        },
      );
    }

    if (target.accountStatus !== "pending" || target.lastLoginAt !== null) {
      throw new MaisterError(
        "PRECONDITION",
        "Only unused pending accounts can be hard-deleted; disable instead",
        {
          details: {
            reason:
              "admin_user_delete_ineligible" satisfies AdminUserErrorReason,
          },
        },
      );
    }

    // Reference checks: count FK references across all content tables.
    // FIXME(any): drizzle table/column types are complex generics; any is safe here.

    const refChecks: Array<{ table: any; column: any }> = [
      { table: schema.projectAgentConversations, column: schema.projectAgentConversations.ownerUserId },
      { table: schema.executionHostInstances, column: schema.executionHostInstances.personalRegistrationUpdatedByUserId },
      { table: schema.executionHostBrowserAuthorizations, column: schema.executionHostBrowserAuthorizations.reviewedByUserId },
      { table: schema.executionHostBrowserAuthorizations, column: schema.executionHostBrowserAuthorizations.approvedByUserId },
      { table: runs, column: runs.createdByUserId },
      { table: scratchRuns, column: scratchRuns.createdByUserId },
      {
        table: scratchTurnInputCaptures,
        column: scratchTurnInputCaptures.actorUserId,
      },
      { table: nodeAttempts, column: nodeAttempts.ownerUserId },
      { table: actorIdentities, column: actorIdentities.userId },
      { table: projectTokens, column: projectTokens.created_by },
      { table: projectTokens, column: projectTokens.owner_user_id },
      { table: schema.spaces, column: schema.spaces.createdByUserId },
      {
        table: schema.spaceDiscussions,
        column: schema.spaceDiscussions.ownerUserId,
      },
      {
        table: schema.spaceOrphanRecoveries,
        column: schema.spaceOrphanRecoveries.recoveredByAdminId,
      },
      {
        table: schema.spaceOrphanRecoveries,
        column: schema.spaceOrphanRecoveries.grantedOwnerUserId,
      },
      {
        table: schema.spaceAgreementRevisions,
        column: schema.spaceAgreementRevisions.confirmedByUserId,
      },
      {
        table: schema.spaceInitiativeConfirmations,
        column: schema.spaceInitiativeConfirmations.confirmedByUserId,
      },
      {
        table: schema.spaceReviewDecisions,
        column: schema.spaceReviewDecisions.reviewerUserId,
      },
      { table: tasks, column: tasks.createdByUserId },
      { table: workspaces, column: workspaces.promotionOwnerUserId },
    ];

    for (const { table, column } of refChecks) {
      const result = await tx
        .select({ value: count() })
        .from(table)
        .where(eq(column, targetUserId));
      const n = Number(result[0]?.value ?? 0);

      if (n > 0) {
        throw new MaisterError(
          "PRECONDITION",
          "User has referenced records; disable instead",
          {
            details: {
              reason:
                "admin_user_delete_referenced" satisfies AdminUserErrorReason,
            },
          },
        );
      }
    }

    await tx.delete(users).where(eq(users.id, targetUserId));

    log.info(
      { adminUserId, targetUserId },
      "admin hard-deleted unused pending user",
    );
  });
}

export interface LinkedIdentityProviderSummary {
  providerId: string;
  providerName: string;
  providerEmail: string | null;
  providerUsername: string | null;
  lastSyncedAt: Date | null;
}

export interface UserAuthSummary {
  hasLocalPassword: boolean;
  lastAuthProvider: string | null;
  roleManagedByProvider: string | null;
  roleManagedByProviderName: string | null;
  isRoleIdpManaged: boolean;
  linkedProviders: LinkedIdentityProviderSummary[];
}

export async function getUserAuthSummary(
  userId: string,
): Promise<UserAuthSummary> {
  const [userRows, accountRows] = await Promise.all([
    db()
      .select({
        passwordHash: users.passwordHash,
        lastAuthProvider: users.lastAuthProvider,
        roleManagedByProvider: users.roleManagedByProvider,
      })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1),
    db()
      .select({
        provider: accounts.provider,
        providerEmail: accounts.providerEmail,
        providerUsername: accounts.providerUsername,
        lastSyncedAt: accounts.lastSyncedAt,
      })
      .from(accounts)
      .where(eq(accounts.userId, userId)),
  ]);

  const user = userRows[0];
  const roleManagedByProvider = user?.roleManagedByProvider ?? null;
  const authConfig = loadAuthConfig();
  const roleProvider = roleManagedByProvider
    ? findProviderById(authConfig, roleManagedByProvider)
    : undefined;

  return {
    hasLocalPassword: Boolean(user?.passwordHash),
    lastAuthProvider: user?.lastAuthProvider ?? null,
    roleManagedByProvider,
    roleManagedByProviderName: roleProvider?.name ?? roleManagedByProvider,
    isRoleIdpManaged: isSyncOnLoginProvider(authConfig, roleManagedByProvider),
    linkedProviders: accountRows.map((row) => ({
      providerId: row.provider,
      providerName:
        findProviderById(authConfig, row.provider)?.name ?? row.provider,
      providerEmail: row.providerEmail ?? null,
      providerUsername: row.providerUsername ?? null,
      lastSyncedAt: row.lastSyncedAt ?? null,
    })),
  };
}

export async function updateOwnProfileName(
  userId: string,
  name: string,
  client?: NodePgDatabase<typeof schema>,
): Promise<void> {
  await (client ?? db())
    .update(users)
    .set({ name })
    .where(eq(users.id, userId));
}

export async function changeOwnLocalPassword(
  userId: string,
  newPassword: string,
): Promise<void> {
  if (!isLocalLoginEnabled()) {
    log.warn(
      { userId, reason: "local_auth_disabled" },
      "[users.changeOwnLocalPassword] refused: local auth disabled",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Local password changes are disabled when local sign-in is off",
      { details: { reason: "local_auth_disabled" } },
    );
  }

  const rows = await db()
    .select({ passwordHash: users.passwordHash })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  if (!rows[0]?.passwordHash) {
    log.warn(
      { userId, reason: "oidc_only_account" },
      "[users.changeOwnLocalPassword] refused: OIDC-only account",
    );
    throw new MaisterError(
      "PRECONDITION",
      "This account signs in through an external identity provider and has no local password",
      { details: { reason: "oidc_only_account" } },
    );
  }

  const passwordHash = await hashPassword(newPassword);

  const updated = await db()
    .update(users)
    .set({ passwordHash, mustChangePassword: false, updatedAt: new Date() })
    .where(and(eq(users.id, userId), isNotNull(users.passwordHash)))
    .returning({ id: users.id });

  if (updated.length === 0) {
    log.warn(
      { userId, reason: "oidc_only_account" },
      "[FIX:change-password-toctou] refused password update because passwordHash was concurrently cleared",
    );
    throw new MaisterError(
      "PRECONDITION",
      "This account signs in through an external identity provider and has no local password",
      { details: { reason: "oidc_only_account" } },
    );
  }
}
