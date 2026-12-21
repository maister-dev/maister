import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AccountStatus, GlobalRole, ProjectRole } from "@/lib/db/schema";
import type { CompanyAction, ConfirmationClass } from "@/lib/company/types";

import { cache } from "react";
import { and, eq, isNotNull, isNull, or } from "drizzle-orm";
import pino from "pino";

import { isLocalLoginEnabled } from "@/lib/auth/config";
import { isOidcSessionRevokedCached } from "@/lib/auth/revocation";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

const log = pino({ name: "authz", level: process.env.LOG_LEVEL ?? "info" });

const { projectMembers, users } = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export interface SessionUser {
  id: string;
  accountStatus: AccountStatus;
  role: GlobalRole;
  mustChangePassword: boolean;
  hasLocalPassword?: boolean;
  email?: string | null;
  name?: string | null;
}

const GLOBAL_ORDER: Record<GlobalRole, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
};

const PROJECT_ORDER: Record<ProjectRole, number> = {
  viewer: 0,
  member: 1,
  admin: 2,
  owner: 3,
};

/** Minimum project role required per project-scoped action. */
export const PROJECT_ACTION_MIN = {
  readBoard: "viewer",
  readScratchRun: "viewer",
  readRepoFiles: "member",
  launchRun: "member",
  operateLivePreview: "admin",
  launchUnattended: "member",
  operateScratchRun: "member",
  renameScratchRun: "member",
  promoteRun: "member",
  recoverRun: "member",
  operateWait: "member",
  createTask: "member",
  editTask: "member",
  commentTask: "member",
  manageTaskRelations: "member",
  // Evaluation Lab (M46, ADR-142..145). Global `manageEvaluationConfig`
  // (Method activation, Panels, Profiles) is a global-admin action guarded by
  // requireGlobalRole in the admin routes, NOT a project action.
  readEvaluationStudies: "viewer",
  readEvaluationEvidence: "member",
  manageEvaluationStudies: "member",
  launchEvaluationRuns: "member",
  runEvaluations: "member",
  resolveEvaluationReview: "admin",
  concludeEvaluationStudy: "member",
  manageProjectEvaluationOverrides: "admin",
  answerHitl: "member",
  // ADR-122 (Project Brain): recall / retain over the project-memory substrate.
  // brain_enabled + the can_read_brain/can_write_brain link axes gate further.
  readBrain: "member",
  writeBrain: "member",
  // ADR-152 (agent memory): a SEPARATE store from Brain, so a distinct action —
  // sharing `writeBrain` would make a future Brain-permission change silently
  // move agent memory too.
  writeAgentMemory: "member",
  manageSchedules: "member",
  manageLocalPackages: "member",
  editSettings: "admin",
  managePackages: "admin",
  manageCatalog: "admin",
  manageMembers: "admin",
} as const satisfies Record<string, ProjectRole>;

export type ProjectAction = keyof typeof PROJECT_ACTION_MIN;

/**
 * Every project role that can perform ALL of `actions`, derived from the one
 * rank map rather than hand-listed by a caller.
 *
 * A read model that wants "projects this reader can act in" needs the role SET,
 * not a per-row `requireProjectAction` call. Deriving it here keeps
 * `PROJECT_ORDER` private and makes two things automatic: `owner` (which ranks
 * ABOVE `admin`, and which a hand-written `["admin","member"]` list silently
 * drops) is always included, and raising an action's floor narrows every caller
 * without anyone remembering to follow.
 */
export function projectRolesForActions(
  actions: readonly ProjectAction[],
): ProjectRole[] {
  const floor = actions.reduce(
    (highest, action) =>
      PROJECT_ORDER[PROJECT_ACTION_MIN[action]] > PROJECT_ORDER[highest]
        ? PROJECT_ACTION_MIN[action]
        : highest,
    "viewer" as ProjectRole,
  );

  return (Object.keys(PROJECT_ORDER) as ProjectRole[]).filter(
    (role) => PROJECT_ORDER[role] >= PROJECT_ORDER[floor],
  );
}

async function loadUser(id: string, connection?: ReturnType<typeof db>) {
  log.debug({ userId: id }, "[authz] loadUser");
  const rows = await (connection ?? db())
    .select({
      id: users.id,
      role: users.role,
      accountStatus: users.accountStatus,
      email: users.email,
      name: users.name,
      mustChangePassword: users.mustChangePassword,
      hasLocalPassword: isNotNull(users.passwordHash).mapWith(Boolean),
    })
    .from(users)
    .where(eq(users.id, id));

  return rows[0] ?? null;
}

/**
 * Per-render memoized user lookup (MEMO-04). Shared with the Auth.js `jwt`
 * callback so `users` is queried at most once per RSC render, while every call
 * outside a render (route handlers, server actions) hits Postgres directly.
 */
export const loadUserCached = cache(loadUser);

export function isPasswordChangeEnforced(
  user: Pick<SessionUser, "mustChangePassword" | "hasLocalPassword">,
): boolean {
  return (
    user.mustChangePassword &&
    user.hasLocalPassword !== false &&
    isLocalLoginEnabled()
  );
}

export function canChangeLocalPassword(
  user: Pick<SessionUser, "hasLocalPassword">,
): boolean {
  return user.hasLocalPassword === true && isLocalLoginEnabled();
}

export function hasActiveGlobalRole(
  user: Pick<
    SessionUser,
    "accountStatus" | "mustChangePassword" | "hasLocalPassword" | "role"
  >,
  min: GlobalRole,
): boolean {
  return (
    user.accountStatus === "active" &&
    !isPasswordChangeEnforced(user) &&
    GLOBAL_ORDER[user.role] >= GLOBAL_ORDER[min]
  );
}

export async function hasActiveGlobalRoleById(
  userId: string,
  min: GlobalRole,
): Promise<boolean> {
  const user = await loadUser(userId);

  return user !== null && hasActiveGlobalRole(user, min);
}

type SessionContext = Readonly<{
  user: SessionUser;
  issuedAt?: number;
  provider?: string;
  oidcSub?: string;
  oidcSid?: string;
}>;

/**
 * Resolve the current user. DB-authoritative: the JWT supplies only the user
 * id (server-issued); role, mustChangePassword, and existence are re-read from
 * the database so a demoted/deleted user loses authority immediately rather
 * than at JWT expiry. Returns null when unauthenticated OR the user is gone.
 */
const getSessionContext = cache(
  async function getSessionContext(): Promise<SessionContext | null> {
    const { auth } = await import("@/auth");
    const session = await auth();
    const id = session?.user?.id;

    if (!id) return null;

    const row = await loadUserCached(id);

    if (!row) {
      log.warn({ userId: id }, "session references a missing user — denying");

      return null;
    }

    const authProvider = session?.user?.authProvider;

    if (authProvider && authProvider !== "credentials") {
      const revoked = await isOidcSessionRevokedCached(
        authProvider,
        session.user.oidcSub,
        session.user.oidcSid,
        session.user.sessionIssuedAtMs,
      );

      if (revoked) {
        log.warn(
          { userId: id, authProvider },
          "session revoked via OIDC back-channel logout — denying",
        );

        return null;
      }
    }

    const user: SessionUser = {
      id: row.id,
      role: row.role,
      accountStatus: row.accountStatus,
      mustChangePassword: row.mustChangePassword,
      hasLocalPassword: row.hasLocalPassword,
      email: row.email,
      name: row.name,
    };

    return {
      user,
      issuedAt: session.user.sessionIssuedAtMs,
      provider: authProvider,
      oidcSub: session.user.oidcSub,
      oidcSid: session.user.oidcSid,
    };
  },
);

export const getSessionUser = cache(
  async (): Promise<SessionUser | null> =>
    (await getSessionContext())?.user ?? null,
);

async function requireSessionContext(): Promise<SessionContext> {
  const context = await getSessionContext();

  if (!context) {
    log.debug("denied: unauthenticated");
    throw new MaisterError("UNAUTHENTICATED", "Sign in required");
  }

  return context;
}

export async function requireSession(): Promise<SessionUser> {
  return (await requireSessionContext()).user;
}

/**
 * Authenticated AND cleared for action. Every protected, role-gated API funnels
 * through here (via requireGlobalRole / requireProjectRole), so a user whose
 * account still requires a password change (seeded admin, admin-forced reset)
 * is rejected on ALL of them — the page-level redirect is not the only gate.
 * `requireSession` / `getSessionUser` stay permissive on purpose: the
 * change-password page + `changePassword` action need the session to clear it.
 */
function assertActiveSessionUser(user: SessionUser): void {
  if (user.accountStatus !== "active") {
    log.warn(
      { userId: user.id, status: user.accountStatus },
      "denied: inactive account",
    );
    throw new MaisterError(
      "ACCOUNT_INACTIVE",
      "Account is not active. Ask an admin to approve or re-enable it.",
    );
  }

  if (isPasswordChangeEnforced(user)) {
    log.warn({ userId: user.id }, "denied: password change required");
    throw new MaisterError(
      "PASSWORD_CHANGE_REQUIRED",
      "Password change required before any action",
    );
  }
}

export async function requireActiveSession(): Promise<SessionUser> {
  const user = await requireSession();

  assertActiveSessionUser(user);

  return user;
}

export async function requireActiveSessionWithIssueTime(): Promise<SessionContext> {
  const context = await requireSessionContext();

  assertActiveSessionUser(context.user);

  return context;
}

export async function requireGlobalRole(min: GlobalRole): Promise<SessionUser> {
  const user = await requireActiveSession();
  const granted = hasActiveGlobalRole(user, min);

  log.debug({ userId: user.id, role: user.role, min, granted }, "global role");

  if (!granted) {
    throw new MaisterError("UNAUTHORIZED", `Requires global role: ${min}`);
  }

  return user;
}

export async function getProjectRole(
  userId: string,
  projectId: string,
  connection?: ReturnType<typeof db>,
): Promise<ProjectRole | null> {
  const rows = await (connection ?? db())
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(
      and(
        eq(projectMembers.userId, userId),
        eq(projectMembers.projectId, projectId),
      ),
    );

  return rows[0]?.role ?? null;
}

/**
 * Per-render memoized project-role lookup. Shared between `generateMetadata`
 * and the page body so `project_members` is queried at most once per RSC
 * render while route handlers / server actions outside a render hit Postgres
 * directly.
 */
export const getProjectRoleCached = cache(getProjectRole);

export interface ProjectAccess {
  user: SessionUser;
  role: ProjectRole;
}

export type CompanyAccess = Readonly<{
  companyId: string;
  user: SessionUser;
  grantId: string;
  policyRevision: number;
  confirmationClasses: readonly ConfirmationClass[];
}>;

/** Company administration never implies access to company content. */
export async function requireCompanyActionForUser(
  userId: string,
  companyId: string,
  action: CompanyAction,
): Promise<CompanyAccess> {
  const user = await requireActiveUserById(userId);
  const { companyGrants } = schema;
  const [grant] = await db()
    .select({
      id: companyGrants.id,
      revision: companyGrants.revision,
      confirmationClasses: companyGrants.confirmationClasses,
    })
    .from(companyGrants)
    .innerJoin(users, eq(users.id, companyGrants.principalId))
    .where(
      and(
        eq(companyGrants.companyId, companyId),
        eq(companyGrants.principalType, "user"),
        eq(companyGrants.principalId, userId),
        eq(companyGrants.action, action),
        isNull(companyGrants.revokedAt),
        eq(users.accountStatus, "active"),
        isLocalLoginEnabled()
          ? or(eq(users.mustChangePassword, false), isNull(users.passwordHash))
          : undefined,
      ),
    );

  log.debug(
    {
      userId,
      companyId,
      action,
      granted: grant !== undefined,
      policyRevision: grant?.revision,
    },
    "company authorization",
  );
  if (!grant) {
    throw new MaisterError(
      "UNAUTHORIZED",
      "An explicit current company grant is required",
      {
        details: { reason: "company_grant_required" },
      },
    );
  }

  return {
    companyId,
    user,
    grantId: grant.id,
    policyRevision: grant.revision,
    confirmationClasses: grant.confirmationClasses,
  };
}

export async function requireActiveUserById(
  userId: string,
  connection?: ReturnType<typeof db>,
): Promise<SessionUser> {
  const row = await loadUser(userId, connection);

  if (!row) {
    log.warn({ userId }, "denied: missing user");
    throw new MaisterError("UNAUTHENTICATED", "User not found");
  }

  const user: SessionUser = {
    id: row.id,
    role: row.role,
    accountStatus: row.accountStatus,
    mustChangePassword: row.mustChangePassword,
    hasLocalPassword: row.hasLocalPassword,
    email: row.email,
    name: row.name,
  };

  if (user.accountStatus !== "active") {
    log.warn(
      { userId: user.id, status: user.accountStatus },
      "denied: inactive account",
    );
    throw new MaisterError(
      "ACCOUNT_INACTIVE",
      "Account is not active. Ask an admin to approve or re-enable it.",
    );
  }

  if (isPasswordChangeEnforced(user)) {
    log.warn({ userId: user.id }, "denied: password change required");
    throw new MaisterError(
      "PASSWORD_CHANGE_REQUIRED",
      "Password change required before any action",
    );
  }

  return user;
}

async function requireProjectRoleForActiveUser(
  user: SessionUser,
  projectId: string,
  min: ProjectRole,
  connection?: ReturnType<typeof db>,
): Promise<ProjectAccess> {
  // ADR-185: a project-less run (a librarian conversation, a local-package
  // assistant) has no project to grant access to. A route that cast its NULL
  // `project_id` to a string must not turn a global admin's implicit ownership
  // of every project into access to another user's private run.
  if (!projectId) {
    log.warn({ userId: user.id, min }, "project access refused: no project");
    throw new MaisterError("UNAUTHORIZED", "This run belongs to no project", {
      details: { reason: "project_less_run" },
    });
  }
  if (user.role === "admin") {
    log.debug(
      { userId: user.id, projectId },
      "project access via global admin",
    );

    return { user, role: "owner" };
  }

  const role = await getProjectRole(user.id, projectId, connection);
  const granted = role !== null && PROJECT_ORDER[role] >= PROJECT_ORDER[min];

  log.debug({ userId: user.id, projectId, role, min, granted }, "project role");

  if (!granted) {
    throw new MaisterError(
      "UNAUTHORIZED",
      `Requires project role ${min} for ${projectId}`,
    );
  }

  return { user, role: role as ProjectRole };
}

/**
 * Authorize the current session against a project. `projectId` MUST be a
 * server-derived value (url-param resolved to a row, or server-state) — never
 * a raw body field. Global admins are implicit owners of every project.
 */
export async function requireProjectRole(
  projectId: string,
  min: ProjectRole,
): Promise<ProjectAccess> {
  const user = await requireActiveSession();

  return requireProjectRoleForActiveUser(user, projectId, min);
}

export async function requireProjectRoleForUser(
  userId: string,
  projectId: string,
  min: ProjectRole,
  connection?: ReturnType<typeof db>,
): Promise<ProjectAccess> {
  const user = await requireActiveUserById(userId, connection);

  return requireProjectRoleForActiveUser(user, projectId, min, connection);
}

export function requireProjectAction(
  projectId: string,
  action: ProjectAction,
): Promise<ProjectAccess> {
  return requireProjectRole(projectId, PROJECT_ACTION_MIN[action]);
}

export function requireProjectActionForUser(
  userId: string,
  projectId: string,
  action: ProjectAction,
  connection?: ReturnType<typeof db>,
): Promise<ProjectAccess> {
  return requireProjectRoleForUser(
    userId,
    projectId,
    PROJECT_ACTION_MIN[action],
    connection,
  );
}

export function httpStatusForAuthz(code: string): number | null {
  if (code === "UNAUTHENTICATED") return 401;
  if (code === "UNAUTHORIZED") return 403;
  if (code === "PASSWORD_CHANGE_REQUIRED") return 403;
  if (code === "ACCOUNT_INACTIVE") return 403;

  return null;
}
