import type {
  GithubProviderConfig,
  OidcProviderConfig,
} from "@/lib/auth/config";

import { randomUUID } from "node:crypto";

import { and, eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import * as schemaModule from "@/lib/db/schema";
import { hashPassword } from "@/lib/password";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as typeof schemaModule;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase<typeof schemaModule>;
let oidcSync: typeof import("@/lib/auth/oidc-sync");
let usersApi: typeof import("@/lib/users");
let authzApi: typeof import("@/lib/authz");

const mockSession = vi.hoisted(() => ({
  current: null as { user?: { id?: string; authProvider?: string } } | null,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
}));

vi.mock("@/auth", () => ({
  auth: async () => mockSession.current,
}));

function makeKeycloakProvider(
  overrides: Partial<OidcProviderConfig> = {},
): OidcProviderConfig {
  return {
    id: "keycloak",
    kind: "oidc",
    name: "Keycloak",
    clientId: "maister-web",
    clientSecret: "secret-123",
    issuer: "https://idp.example.com/realms/maister",
    scopes: "openid profile email",
    allowInsecureHttp: false,
    provisioningMode: "auto_active",
    linkByEmail: "verified_only",
    allowedDomains: [],
    requiredGroups: [],
    groupsClaim: "groups",
    roleSyncMode: "sync_on_login",
    roleClaims: ["realm_access.roles", "resource_access.maister-web.roles"],
    roleMap: {
      admin: ["maister-admin"],
      member: ["maister-member"],
      viewer: ["maister-viewer"],
    },
    defaultRole: "viewer",
    requireMappedRole: false,
    projectRoleClaims: ["groups"],
    projectRolePattern:
      "^/projects/(?<slug>[a-z0-9-]+)/(?<role>owner|admin|member|viewer)$",
    projectRoleMap: {},
    syncProfileOnLogin: true,
    federatedLogout: true,
    backchannelLogout: true,
    ...overrides,
  };
}

async function seedProject(slug: string): Promise<string> {
  const id = randomUUID();

  await db.insert(schema.projects).values({
    taskKey: `T${randomUUID().slice(0, 8)}`.toUpperCase(),
    id,
    slug,
    name: `Project ${slug}`,
    repoPath: `/repos/${slug}`,
    maisterYamlPath: `/repos/${slug}/maister.yaml`,
  });

  return id;
}

async function waitForAdvisoryWaiter(timeoutMs = 5_000): Promise<boolean> {
  const start = Date.now();

  while (Date.now() - start < timeoutMs) {
    const res = await db.execute(sql`
      SELECT pid
      FROM pg_stat_activity
      WHERE datname = current_database()
        AND wait_event_type = 'Lock'
        AND wait_event = 'advisory'
    `);

    if (res.rows.length > 0) {
      return true;
    }

    await new Promise((r) => setTimeout(r, 25));
  }

  return false;
}

beforeAll(async () => {
  process.env.AUTH_SECRET = "test-oidc-sync-auth-secret-32-chars!!";
  delete process.env.MAISTER_OIDC_TOKEN_ENCRYPTION_KEY;

  testDatabase = await startMainPostgresTestDb({
    databaseName: "oidc_sync_test",
  });
  db = testDatabase.db as NodePgDatabase<typeof schemaModule>;

  oidcSync = await import("@/lib/auth/oidc-sync");
  usersApi = await import("@/lib/users");
  authzApi = await import("@/lib/authz");
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  mockSession.current = null;
  await db.delete(schema.taskClarifications);
  await db.delete(schema.tasks);
  await db.delete(schema.projectMembers);
  await db.delete(schema.projects);
  await db.delete(schema.accounts);
  await db
    .delete(schema.users)
    .where(sql`${schema.users.id} <> 'usr_bootstrap_admin'`);
  await db
    .update(schema.users)
    .set({
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
      roleManagedByProvider: null,
    })
    .where(eq(schema.users.id, "usr_bootstrap_admin"));
});

describe("reconcileOidcSignIn (integration)", () => {
  it("keeps each provider ID bound to its established issuer before account lookup or linking", async () => {
    const provider = makeKeycloakProvider();
    const signIn = {
      provider,
      providerAccountId: "stable-issuer-sub",
      email: "stable-issuer@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-admin"] } },
      tokens: {},
    };
    const firstLogin = await oidcSync.reconcileOidcSignIn(signIn);

    expect(firstLogin).toMatchObject({ ok: true, action: "created" });

    const replacement = makeKeycloakProvider({
      issuer: "https://replacement.example.com/realms/maister",
    });

    for (const attemptedLogin of [
      { ...signIn, issuer: replacement.issuer },
      { ...signIn, provider: replacement },
      {
        ...signIn,
        provider: replacement,
        providerAccountId: "replacement-sub",
      },
    ]) {
      await expect(
        oidcSync.reconcileOidcSignIn(attemptedLogin),
      ).resolves.toEqual({ ok: false, error: "link_conflict" });
    }

    const bindings = await db
      .select({
        issuer: schema.accounts.issuer,
        providerAccountId: schema.accounts.providerAccountId,
      })
      .from(schema.accounts)
      .where(eq(schema.accounts.provider, provider.id));

    expect(bindings).toEqual([
      { issuer: provider.issuer, providerAccountId: signIn.providerAccountId },
    ]);
    await expect(oidcSync.reconcileOidcSignIn(signIn)).resolves.toMatchObject({
      ok: true,
      action: "updated",
    });
  });

  it("protects the only admin with an available sign-in method in SSO-only mode", async () => {
    const provider = makeKeycloakProvider();
    const retired = makeKeycloakProvider({
      id: "other",
      issuer: "https://retired.example.com/realms/maister",
    });
    const replacement = { ...retired, issuer: "https://current.example.com" };

    vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "false");
    vi.stubEnv("MAISTER_AUTH_LOCAL_REGISTRATION_ENABLED", "false");
    vi.stubEnv("MAISTER_AUTH_PROVIDERS", JSON.stringify([provider, replacement]));

    try {
      const signIn = {
        provider,
        providerAccountId: "sso-admin",
        email: "sso-admin@acme.com",
        emailVerified: true,
        claims: { realm_access: { roles: ["maister-admin"] } },
        tokens: {},
      };
      const firstLogin = await oidcSync.reconcileOidcSignIn(signIn);

      expect(firstLogin).toMatchObject({ ok: true, user: { role: "admin" } });
      if (!firstLogin.ok) throw new Error("SSO administrator provisioning failed");

      const otherAdminId = randomUUID();

      await db.insert(schema.users).values({
        id: otherAdminId,
        email: "other-admin@acme.com",
        accountStatus: "active",
        role: "admin",
      });
      await db.insert(schema.accounts).values({
        userId: otherAdminId,
        type: "oidc",
        provider: retired.id,
        providerAccountId: "other-admin",
        issuer: retired.issuer,
      });

      await expect(
        oidcSync.reconcileOidcSignIn({
          ...signIn,
          claims: { realm_access: { roles: ["maister-member"] } },
        }),
      ).resolves.toMatchObject({ ok: true, user: { role: "admin" } });
      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: firstLogin.user.id,
          status: "disabled",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_last_active_admin" },
      });

      vi.stubEnv("MAISTER_AUTH_PROVIDERS", JSON.stringify([provider, retired]));

      await expect(
        oidcSync.reconcileOidcSignIn({
          ...signIn,
          claims: { realm_access: { roles: ["maister-member"] } },
        }),
      ).resolves.toMatchObject({ ok: true, user: { role: "member" } });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("IT-OIDC-08: auto_active provisioning encrypts tokens at rest, sets role & project grants, and passes authz checks", async () => {
    const projectId = await seedProject("payments");
    const provider = makeKeycloakProvider();

    const res = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "kc-sub-001",
      email: "Alice@Acme.com",
      emailVerified: true,
      name: "Alice Admin",
      providerUsername: "alice",
      issuer: provider.issuer,
      claims: {
        realm_access: { roles: ["maister-admin"] },
        groups: ["/projects/payments/member"],
      },
      tokens: {
        type: "oidc",
        accessToken: "plain-access-secret-1",
        refreshToken: "plain-refresh-secret-2",
        idToken: "plain-id-secret-3",
        expiresAt: 1_900_000_000,
      },
    });

    expect(res.ok).toBe(true);
    if (!res.ok) return;

    expect(res.action).toBe("created");
    expect(res.user.email).toBe("alice@acme.com");
    expect(res.user.role).toBe("admin");
    expect(res.user.accountStatus).toBe("active");
    expect(res.user.mustChangePassword).toBe(false);
    expect(res.roleManagedByProvider).toBe("keycloak");

    // Verify encrypted tokens in raw Postgres rows
    const acctRows = await db
      .select()
      .from(schema.accounts)
      .where(
        and(
          eq(schema.accounts.provider, "keycloak"),
          eq(schema.accounts.providerAccountId, "kc-sub-001"),
        ),
      );

    expect(acctRows).toHaveLength(1);
    expect(acctRows[0].access_token).toMatch(/^enc:v1:/);
    expect(acctRows[0].refresh_token).toMatch(/^enc:v1:/);
    expect(acctRows[0].id_token).toMatch(/^enc:v1:/);
    expect(acctRows[0].access_token).not.toContain("plain-access-secret-1");
    expect(acctRows[0].id_token).not.toContain("plain-id-secret-3");
    expect(acctRows[0].syncedClaimsSummary).toEqual({
      globalRoles: ["maister-admin"],
      projectMappings: [{ slug: "payments", role: "member" }],
      groups: ["/projects/payments/member"],
    });

    // Positive authorization grants
    mockSession.current = {
      user: { id: res.user.id, authProvider: "keycloak" },
    };
    const active = await authzApi.requireActiveSession();

    expect(active.id).toBe(res.user.id);
    await expect(authzApi.requireGlobalRole("admin")).resolves.toMatchObject({
      id: res.user.id,
      role: "admin",
    });
    await expect(
      authzApi.requireProjectAction(projectId, "launchRun"),
    ).resolves.toBeDefined();
  });

  it("IT-OIDC-04: resolves immutable (provider, sub) before email and obeys linkByEmail verified_only / never", async () => {
    const provider = makeKeycloakProvider({ linkByEmail: "verified_only" });

    // Seed an existing ACTIVE local user with passwordHash (hybrid linking target)
    const localId = randomUUID();
    const pwHash = await hashPassword("LocalSecret123!");

    await db.insert(schema.users).values({
      id: localId,
      name: "Bob Local",
      email: "bob@acme.com",
      passwordHash: pwHash,
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });

    // Verified email links existing active local user and preserves passwordHash (hybrid)
    const linked = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "kc-bob-sub",
      email: "BOB@acme.com",
      emailVerified: true,
      name: "Bob Updated",
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: { idToken: "bob-id-1" },
    });

    expect(linked.ok).toBe(true);
    if (!linked.ok) return;
    expect(linked.action).toBe("linked");
    expect(linked.user.id).toBe(localId);
    expect(linked.user.accountStatus).toBe("active");

    const [bobRow] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, localId));

    expect(bobRow.passwordHash).toBe(pwHash);

    // Subsequent login where IdP changed email with emailVerified=false -> refused (H2)
    const unverifiedMove = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "kc-bob-sub",
      email: "bob.spoofed@acme.com",
      emailVerified: false,
      name: "Bob Updated",
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: { idToken: "bob-id-bad" },
    });

    expect(unverifiedMove).toEqual({ ok: false, error: "email_unverified" });

    // Subsequent login where IdP changed email with emailVerified=true: lookup by (provider, sub) updates email
    const moved = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "kc-bob-sub",
      email: "bob.new@acme.com",
      emailVerified: true,
      name: "Bob Updated",
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: { idToken: "bob-id-2" },
    });

    expect(moved.ok).toBe(true);
    if (!moved.ok) return;
    expect(moved.action).toBe("updated");
    expect(moved.user.id).toBe(localId);
    expect(moved.user.email).toBe("bob.new@acme.com");
  });

  it("removes the unapproved password when verified OIDC activates a pending local account", async () => {
    const provider = makeKeycloakProvider({
      provisioningMode: "auto_active",
      roleSyncMode: "sync_on_login",
    });

    // C1: Attacker pre-registered a local pending account with a known password
    const pendingLocalId = randomUUID();
    const attackerHash = await hashPassword("AttackerPassword123!");

    await db.insert(schema.users).values({
      id: pendingLocalId,
      name: "Victim Pre-Reg",
      email: "victim@acme.com",
      passwordHash: attackerHash,
      role: "member",
      accountStatus: "pending",
      mustChangePassword: true,
    });

    const activated = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "kc-victim-sub",
      email: "victim@acme.com",
      emailVerified: true,
      name: "Real Victim",
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: { idToken: "victim-id-1" },
    });

    expect(activated.ok).toBe(true);
    if (!activated.ok) return;
    expect(activated.action).toBe("linked");
    expect(activated.user.id).toBe(pendingLocalId);
    expect(activated.user.accountStatus).toBe("active");
    expect(activated.user.mustChangePassword).toBe(false);

    const [victimRow] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, pendingLocalId));

    expect(victimRow.passwordHash).toBeNull();
    expect(victimRow.mustChangePassword).toBe(false);
  });

  it("uses the mapped role when a pending admin becomes active", async () => {
    const provider = makeKeycloakProvider({
      provisioningMode: "auto_active",
      roleSyncMode: "sync_on_login",
    });
    const pendingAdminId = randomUUID();

    await db.insert(schema.users).values({
      id: pendingAdminId,
      name: "Pending Admin",
      email: "pending-admin@acme.com",
      passwordHash: null,
      role: "admin",
      accountStatus: "pending",
      mustChangePassword: false,
    });

    const demotedOnActivate = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "kc-pending-admin-sub",
      email: "pending-admin@acme.com",
      emailVerified: true,
      name: "Pending Admin",
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: {},
    });

    expect(demotedOnActivate.ok).toBe(true);
    if (!demotedOnActivate.ok) return;
    expect(demotedOnActivate.user.accountStatus).toBe("active");
    expect(demotedOnActivate.user.role).toBe("member");
  });

  it("requires verified email when an allowed domain is configured", async () => {
    const domainProvider = makeKeycloakProvider({
      allowedDomains: ["acme.com"],
    });

    await expect(
      oidcSync.reconcileOidcSignIn({
        provider: domainProvider,
        providerAccountId: "sub-unver-domain",
        email: "unver@acme.com",
        emailVerified: false,
        claims: { realm_access: { roles: ["maister-member"] } },
        tokens: {},
      }),
    ).resolves.toEqual({ ok: false, error: "email_unverified" });
  });

  it("refuses an ineligible email link before disclosing disabled status", async () => {
    await db.insert(schema.users).values({
      id: randomUUID(),
      name: "Disabled Target",
      email: "disabled-oracle@acme.com",
      role: "member",
      accountStatus: "disabled",
    });

    await expect(
      oidcSync.reconcileOidcSignIn({
        provider: makeKeycloakProvider({ linkByEmail: "never" }),
        providerAccountId: "sub-oracle-1",
        email: "disabled-oracle@acme.com",
        emailVerified: true,
        claims: {},
        tokens: {},
      }),
    ).resolves.toEqual({ ok: false, error: "link_conflict" });

    await expect(
      oidcSync.reconcileOidcSignIn({
        provider: makeKeycloakProvider({ linkByEmail: "verified_only" }),
        providerAccountId: "sub-oracle-2",
        email: "disabled-oracle@acme.com",
        emailVerified: false,
        claims: {},
        tokens: {},
      }),
    ).resolves.toEqual({ ok: false, error: "email_unverified" });
  });

  it("preserves local profile and role edits when those fields are provisioned only once", async () => {
    const initialProvider = makeKeycloakProvider({
      roleSyncMode: "initial_only",
      syncProfileOnLogin: false,
    });
    const created = await oidcSync.reconcileOidcSignIn({
      provider: initialProvider,
      providerAccountId: "sub-init-1",
      email: "init@acme.com",
      emailVerified: true,
      name: "Initial Name",
      image: "https://idp.example.com/avatar1.png",
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: {},
    });

    expect(created.ok).toBe(true);
    if (!created.ok) return;
    expect(created.user.role).toBe("member");
    expect(created.roleManagedByProvider).toBeNull();

    await db
      .update(schema.users)
      .set({
        name: "Local Edited Name",
        image: "https://local.example.com/custom.png",
        role: "admin",
      })
      .where(eq(schema.users.id, created.user.id));

    const repeated = await oidcSync.reconcileOidcSignIn({
      provider: initialProvider,
      providerAccountId: "sub-init-1",
      email: "init@acme.com",
      emailVerified: true,
      name: "IdP Overwrite Attempt",
      image: "https://idp.example.com/avatar2.png",
      claims: { realm_access: { roles: ["maister-viewer"] } },
      tokens: {},
    });

    expect(repeated.ok).toBe(true);
    if (!repeated.ok) return;
    expect(repeated.user.name).toBe("Local Edited Name");
    expect(repeated.user.role).toBe("admin");

    const [initRow] = await db
      .select({ image: schema.users.image })
      .from(schema.users)
      .where(eq(schema.users.id, created.user.id));

    expect(initRow.image).toBe("https://local.example.com/custom.png");
  });

  it("releases project membership ownership when provider role sync switches to manual", async () => {
    const projectId = await seedProject("m2-release");
    const synced = await oidcSync.reconcileOidcSignIn({
      provider: makeKeycloakProvider({ roleSyncMode: "sync_on_login" }),
      providerAccountId: "sub-m2",
      email: "m2@acme.com",
      emailVerified: true,
      claims: { groups: ["/projects/m2-release/admin"] },
      tokens: {},
    });

    expect(synced.ok).toBe(true);
    if (!synced.ok) return;

    await oidcSync.reconcileOidcSignIn({
      provider: makeKeycloakProvider({ roleSyncMode: "manual" }),
      providerAccountId: "sub-m2",
      email: "m2@acme.com",
      emailVerified: true,
      claims: {},
      tokens: {},
    });

    const [pmRow] = await db
      .select()
      .from(schema.projectMembers)
      .where(
        and(
          eq(schema.projectMembers.projectId, projectId),
          eq(schema.projectMembers.userId, synced.user.id),
        ),
      );

    expect(pmRow.role).toBe("admin");
    expect(pmRow.managedByProvider).toBeNull();
  });

  it("IT-EDGE-OIDC-05: refuses email_missing, email_unverified, and link_conflict before any DB mutation", async () => {
    const localId = randomUUID();

    await db.insert(schema.users).values({
      id: localId,
      name: "Existing User",
      email: "carol@acme.com",
      role: "member",
      accountStatus: "active",
    });

    const pVerified = makeKeycloakProvider({ linkByEmail: "verified_only" });
    const pNever = makeKeycloakProvider({ linkByEmail: "never" });

    // Missing email
    const missing = await oidcSync.reconcileOidcSignIn({
      provider: pVerified,
      providerAccountId: "sub-missing",
      email: "   ",
      emailVerified: true,
      claims: {},
      tokens: {},
    });

    expect(missing).toEqual({ ok: false, error: "email_missing" });

    // Unverified email on verified_only link
    const unverified = await oidcSync.reconcileOidcSignIn({
      provider: pVerified,
      providerAccountId: "sub-carol",
      email: "carol@acme.com",
      emailVerified: false,
      claims: {},
      tokens: {},
    });

    expect(unverified).toEqual({ ok: false, error: "email_unverified" });

    // linkByEmail: never
    const conflict = await oidcSync.reconcileOidcSignIn({
      provider: pNever,
      providerAccountId: "sub-carol",
      email: "carol@acme.com",
      emailVerified: true,
      claims: {},
      tokens: {},
    });

    expect(conflict).toEqual({ ok: false, error: "link_conflict" });

    // No account row created
    const accts = await db.select().from(schema.accounts);

    expect(accts).toHaveLength(0);
  });

  it("IT-OIDC-05: enforces allowedDomains, requiredGroups, requireMappedRole, existing_only, and pending_approval", async () => {
    const gated = makeKeycloakProvider({
      allowedDomains: ["acme.com"],
      requiredGroups: ["engineering"],
      requireMappedRole: true,
    });

    await expect(
      oidcSync.reconcileOidcSignIn({
        provider: gated,
        providerAccountId: "sub-1",
        email: "dave@evil.com",
        emailVerified: true,
        claims: {
          groups: ["engineering"],
          realm_access: { roles: ["maister-member"] },
        },
        tokens: {},
      }),
    ).resolves.toEqual({ ok: false, error: "domain_not_allowed" });

    await expect(
      oidcSync.reconcileOidcSignIn({
        provider: gated,
        providerAccountId: "sub-1",
        email: "dave@acme.com",
        emailVerified: true,
        claims: {
          groups: ["sales"],
          realm_access: { roles: ["maister-member"] },
        },
        tokens: {},
      }),
    ).resolves.toEqual({ ok: false, error: "group_required" });

    await expect(
      oidcSync.reconcileOidcSignIn({
        provider: gated,
        providerAccountId: "sub-1",
        email: "dave@acme.com",
        emailVerified: true,
        claims: { groups: ["engineering"], realm_access: { roles: [] } },
        tokens: {},
      }),
    ).resolves.toEqual({ ok: false, error: "role_required" });

    // existing_only refuses unknown user without inserting
    const existingOnly = makeKeycloakProvider({
      provisioningMode: "existing_only",
    });

    await expect(
      oidcSync.reconcileOidcSignIn({
        provider: existingOnly,
        providerAccountId: "sub-unknown",
        email: "nobody@acme.com",
        emailVerified: true,
        claims: {},
        tokens: {},
      }),
    ).resolves.toEqual({ ok: false, error: "account_not_provisioned" });

    const allUsers = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "nobody@acme.com"));

    expect(allUsers).toHaveLength(0);
  });

  it("IT-EDGE-OIDC-06: blocks locally disabled accounts and refuses IdP email-change collisions with email_conflict", async () => {
    const provider = makeKeycloakProvider();

    // Seed two users: u1 linked to sub-u1, u2 taking other@acme.com
    const u1 = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-u1",
      email: "u1@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: {},
    });

    expect(u1.ok).toBe(true);
    if (!u1.ok) return;

    await db.insert(schema.users).values({
      id: randomUUID(),
      name: "Other",
      email: "other@acme.com",
      role: "member",
      accountStatus: "active",
    });

    // IdP changes u1's email to other@acme.com -> email_conflict
    const collision = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-u1",
      email: "other@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: {},
    });

    expect(collision).toEqual({ ok: false, error: "email_conflict" });

    // Locally disabled user stays blocked even under auto_active
    await db
      .update(schema.users)
      .set({ accountStatus: "disabled" })
      .where(eq(schema.users.id, u1.user.id));

    const blocked = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-u1",
      email: "u1@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-admin"] } },
      tokens: {},
    });

    expect(blocked).toEqual({ ok: false, error: "disabled" });
  });

  it("IT-OIDC-07: project membership sync mutates only managed_by_provider rows, preserves manual rows, and cancels clarifications on removal/downgrade", async () => {
    const alphaId = await seedProject("alpha");
    const betaId = await seedProject("beta");
    const manualId = await seedProject("manual-proj");
    const provider = makeKeycloakProvider();

    // First login grants alpha:member and beta:admin
    const first = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-proj",
      email: "proj@acme.com",
      emailVerified: true,
      claims: {
        groups: [
          "/projects/alpha/member",
          "/projects/beta/admin",
          "/projects/nonexistent/owner",
        ],
      },
      tokens: {},
    });

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    const userId = first.user.id;

    // Add a manual membership (managed_by_provider = NULL) on manual-proj
    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId: manualId,
      userId,
      role: "owner",
      addedBy: "usr_bootstrap_admin",
      managedByProvider: null,
    });

    // Seed open clarifications on alpha and beta for this user
    const taskAlphaId = randomUUID();
    const taskBetaId = randomUUID();

    await db.insert(schema.tasks).values([
      {
        id: taskAlphaId,
        projectId: alphaId,
        number: 1,
        title: "Alpha task",
        prompt: "Alpha prompt",
      },
      {
        id: taskBetaId,
        projectId: betaId,
        number: 1,
        title: "Beta task",
        prompt: "Beta prompt",
      },
    ]);

    const clarAlphaId = randomUUID();
    const clarBetaId = randomUUID();

    await db.insert(schema.taskClarifications).values([
      {
        id: clarAlphaId,
        taskId: taskAlphaId,
        seq: 1,
        reTriggerMode: "none",
        originKind: "user",
        requesterUserId: "usr_bootstrap_admin",
        recipientUserId: userId,
        question: "Clarify alpha?",
        reason: "Need input",
        answerFormat: "text",
        blocking: false,
        status: "open",
      },
      {
        id: clarBetaId,
        taskId: taskBetaId,
        seq: 1,
        reTriggerMode: "none",
        originKind: "user",
        requesterUserId: "usr_bootstrap_admin",
        recipientUserId: userId,
        question: "Clarify beta?",
        reason: "Need input",
        answerFormat: "text",
        blocking: false,
        status: "open",
      },
    ]);

    // Second login: alpha downgraded to viewer, beta removed, manual-proj claimed as viewer (must be ignored!)
    const second = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-proj",
      email: "proj@acme.com",
      emailVerified: true,
      claims: {
        groups: ["/projects/alpha/viewer", "/projects/manual-proj/viewer"],
      },
      tokens: {},
    });

    expect(second.ok).toBe(true);

    const rows = await db
      .select()
      .from(schema.projectMembers)
      .where(eq(schema.projectMembers.userId, userId));

    const byProject = new Map(rows.map((r) => [r.projectId, r]));

    expect(byProject.get(alphaId)?.role).toBe("viewer");
    expect(byProject.get(alphaId)?.managedByProvider).toBe("keycloak");
    expect(byProject.has(betaId)).toBe(false);
    // Manual membership untouched!
    expect(byProject.get(manualId)?.role).toBe("owner");
    expect(byProject.get(manualId)?.managedByProvider).toBeNull();

    // Clarifications on both downgraded alpha and removed beta were cancelled
    const clars = await db
      .select({
        id: schema.taskClarifications.id,
        status: schema.taskClarifications.status,
      })
      .from(schema.taskClarifications)
      .where(eq(schema.taskClarifications.recipientUserId, userId));

    expect(clars.every((c) => c.status === "cancelled")).toBe(true);
  });

  it("IT-EDGE-OIDC-09: multi-provider isolation keeps role_managed_by_provider across manual secondary login and clears when owning provider switches off sync_on_login", async () => {
    const keycloak = makeKeycloakProvider({
      id: "keycloak",
      roleSyncMode: "sync_on_login",
    });
    const github: GithubProviderConfig = {
      id: "github",
      kind: "github",
      name: "GitHub",
      clientId: "gh-client",
      clientSecret: "gh-secret",
      scopes: "read:user user:email",
      provisioningMode: "auto_active",
      linkByEmail: "verified_only",
      allowedDomains: [],
      requiredGroups: [],
      groupsClaim: "groups",
      roleSyncMode: "manual",
      roleClaims: [],
      roleMap: {},
      defaultRole: "member",
      requireMappedRole: false,
      projectRoleClaims: [],
      projectRoleMap: {},
      syncProfileOnLogin: true,
      federatedLogout: false,
      backchannelLogout: false,
    };

    const first = await oidcSync.reconcileOidcSignIn({
      provider: keycloak,
      providerAccountId: "kc-multi",
      email: "multi@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-admin"] } },
      tokens: {},
    });

    expect(first.ok).toBe(true);
    if (!first.ok) return;
    expect(first.roleManagedByProvider).toBe("keycloak");

    // Logging in with secondary manual provider (github) must NOT clear keycloak's lock
    const ghLogin = await oidcSync.reconcileOidcSignIn({
      provider: github,
      providerAccountId: "gh-multi",
      email: "multi@acme.com",
      emailVerified: true,
      claims: {},
      tokens: {},
    });

    expect(ghLogin.ok).toBe(true);
    if (!ghLogin.ok) return;
    expect(ghLogin.user.role).toBe("admin");
    expect(ghLogin.roleManagedByProvider).toBe("keycloak");

    // Reconfiguring keycloak off sync_on_login clears role_managed_by_provider
    const keycloakManual = makeKeycloakProvider({
      id: "keycloak",
      roleSyncMode: "manual",
    });
    const kcManualLogin = await oidcSync.reconcileOidcSignIn({
      provider: keycloakManual,
      providerAccountId: "kc-multi",
      email: "multi@acme.com",
      emailVerified: true,
      claims: {},
      tokens: {},
    });

    expect(kcManualLogin.ok).toBe(true);
    if (!kcManualLogin.ok) return;
    expect(kcManualLogin.roleManagedByProvider).toBeNull();
  });

  it("IT-EDGE-OIDC-10: pending_approval OIDC user keeps last_login_at NULL (hard-deletable) while active OIDC user cannot be hard-deleted", async () => {
    const pendingProvider = makeKeycloakProvider({
      provisioningMode: "pending_approval",
    });

    const pendingRes = await oidcSync.reconcileOidcSignIn({
      provider: pendingProvider,
      providerAccountId: "sub-pending-del",
      email: "pending.del@acme.com",
      emailVerified: true,
      claims: {},
      tokens: {},
    });

    expect(pendingRes).toEqual({ ok: false, error: "pending" });

    const [pendingUser] = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "pending.del@acme.com"));

    expect(pendingUser).toBeDefined();
    expect(pendingUser.accountStatus).toBe("pending");
    expect(pendingUser.lastLoginAt).toBeNull();

    // Pending unused OIDC user is hard-deletable
    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: pendingUser.id,
      }),
    ).resolves.toBeUndefined();

    // Active OIDC user has lastLoginAt set and fails hardDelete with PRECONDITION
    const activeRes = await oidcSync.reconcileOidcSignIn({
      provider: makeKeycloakProvider({ provisioningMode: "auto_active" }),
      providerAccountId: "sub-active-del",
      email: "active.del@acme.com",
      emailVerified: true,
      claims: {},
      tokens: {},
    });

    expect(activeRes.ok).toBe(true);
    if (!activeRes.ok) return;

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: activeRes.user.id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_ineligible" },
    });
  });

  it("IT-EDGE-OIDC-07: concurrent first-time OIDC logins for same email/sub serialize via advisory lock with zero 23505", async () => {
    const provider = makeKeycloakProvider();
    let releaseWinner!: () => void;
    const winnerHeld = new Promise<void>((resolve) => {
      releaseWinner = resolve;
    });
    let winnerEntered!: () => void;
    const winnerInside = new Promise<void>((resolve) => {
      winnerEntered = resolve;
    });

    const racer1 = oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-race-1",
      email: "racer@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: { idToken: "id-r1" },
      _testHooks: {
        afterEmailLock: async () => {
          winnerEntered();
          await winnerHeld;
        },
      },
    });

    await winnerInside;

    const racer2 = oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-race-1",
      email: "racer@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: { idToken: "id-r2" },
    });

    const sawWaiter = await waitForAdvisoryWaiter();

    expect(sawWaiter).toBe(true);

    releaseWinner();

    const [r1, r2] = await Promise.all([racer1, racer2]);

    expect(r1.ok).toBe(true);
    expect(r2.ok).toBe(true);
    if (r1.ok && r2.ok) {
      expect(r1.user.id).toBe(r2.user.id);
      expect([r1.action, r2.action].sort()).toEqual(["created", "updated"]);
    }

    const userRows = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.email, "racer@acme.com"));
    const acctRows = await db
      .select()
      .from(schema.accounts)
      .where(eq(schema.accounts.providerAccountId, "sub-race-1"));

    expect(userRows).toHaveLength(1);
    expect(acctRows).toHaveLength(1);
  });

  it("IT-EDGE-OIDC-08: concurrent OIDC admin demotion racing updateAdminUser preserves the last active admin via shared advisory lock", async () => {
    const provider = makeKeycloakProvider();

    // Provision a second active admin via OIDC (alongside usr_bootstrap_admin -> 2 active admins)
    const provisioned = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-admin-2",
      email: "admin2@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-admin"] } },
      tokens: {},
    });

    expect(provisioned.ok).toBe(true);
    if (!provisioned.ok) return;
    const admin2Id = provisioned.user.id;

    // Hold OIDC demotion tx inside admin-user-active-admin lock while updateAdminUser races to disable usr_bootstrap_admin
    let releaseOidc!: () => void;
    const oidcHeld = new Promise<void>((resolve) => {
      releaseOidc = resolve;
    });
    let oidcEntered!: () => void;
    const oidcInside = new Promise<void>((resolve) => {
      oidcEntered = resolve;
    });

    const oidcDemotion = oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-admin-2",
      email: "admin2@acme.com",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-member"] } },
      tokens: {},
      _testHooks: {
        afterAdminLock: async () => {
          oidcEntered();
          await oidcHeld;
        },
      },
    });

    await oidcInside;

    // Concurrent admin tries to disable usr_bootstrap_admin (using admin2 as actor)
    const manualDisable = usersApi.updateAdminUser({
      adminUserId: admin2Id,
      targetUserId: "usr_bootstrap_admin",
      status: "disabled",
    });

    const sawWaiter = await waitForAdvisoryWaiter();

    expect(sawWaiter).toBe(true);

    releaseOidc();

    const oidcRes = await oidcDemotion;

    expect(oidcRes.ok).toBe(true);
    if (oidcRes.ok) {
      expect(oidcRes.user.role).toBe("member");
    }

    // Because admin2 already demoted under the shared lock, disabling usr_bootstrap_admin MUST be rejected!
    await expect(manualDisable).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_last_active_admin" },
    });

    // Also verify OIDC itself refuses to demote the sole remaining active admin
    const soloAdmin = await oidcSync.reconcileOidcSignIn({
      provider,
      providerAccountId: "sub-bootstrap",
      email: "admin@maister.local",
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-viewer"] } },
      tokens: {},
    });

    expect(soloAdmin.ok).toBe(true);
    if (soloAdmin.ok) {
      expect(soloAdmin.user.role).toBe("admin");
    }
  });

  it("removes the unapproved local password when a verified link remains pending", async () => {
    const pendingVictimEmail = `pending-gh-${randomUUID().slice(0, 8)}@corp.example.com`;
    const pendingVictimId = randomUUID();

    await db.insert(schemaModule.users).values({
      id: pendingVictimId,
      email: pendingVictimEmail,
      name: "Squatted Pending",
      passwordHash: "$2b$10$attackerpreseededhash00000000000000000000000000000",
      role: "member",
      accountStatus: "pending",
      mustChangePassword: true,
    });

    const ghProvider: GithubProviderConfig = {
      id: "github",
      kind: "github",
      name: "GitHub",
      clientId: "gh-client",
      clientSecret: "gh-secret",
      scopes: "read:user user:email",
      provisioningMode: "pending_approval",
      linkByEmail: "verified_only",
      allowedDomains: [],
      requiredGroups: [],
      groupsClaim: "groups",
      roleSyncMode: "manual",
      roleClaims: [],
      roleMap: {},
      defaultRole: "member",
      requireMappedRole: false,
      projectRoleClaims: [],
      projectRoleMap: {},
      syncProfileOnLogin: true,
      federatedLogout: false,
      backchannelLogout: false,
    };

    const ghLink = await oidcSync.reconcileOidcSignIn({
      provider: ghProvider,
      providerAccountId: `gh-victim-${randomUUID().slice(0, 6)}`,
      email: pendingVictimEmail,
      emailVerified: true,
      name: "Real Victim",
      claims: {},
      tokens: {},
    });

    expect(ghLink).toEqual({ ok: false, error: "pending" });
    const [wipedPendingRow] = await db
      .select({
        passwordHash: schemaModule.users.passwordHash,
        mustChangePassword: schemaModule.users.mustChangePassword,
        emailVerified: schemaModule.users.emailVerified,
      })
      .from(schemaModule.users)
      .where(eq(schemaModule.users.id, pendingVictimId));

    expect(wipedPendingRow.passwordHash).toBeNull();
    expect(wipedPendingRow.mustChangePassword).toBe(false);
    expect(wipedPendingRow.emailVerified).not.toBeNull();
  });

  it("refuses to link a verified identity to an earlier unverified external account", async () => {
    const squatEmail = `squat-${randomUUID().slice(0, 8)}@other.example.com`;
    const providerA = makeKeycloakProvider({
      id: "idp-a",
      allowedDomains: [],
      provisioningMode: "auto_active",
      roleSyncMode: "manual",
      roleMap: {},
    });
    const providerB = makeKeycloakProvider({
      id: "idp-b",
      allowedDomains: [],
      provisioningMode: "auto_active",
      roleSyncMode: "sync_on_login",
    });

    const unverifiedProvision = await oidcSync.reconcileOidcSignIn({
      provider: providerA,
      providerAccountId: `a-sub-${randomUUID().slice(0, 6)}`,
      email: squatEmail,
      emailVerified: false,
      claims: {},
      tokens: {},
    });

    expect(unverifiedProvision.ok).toBe(true);

    const verifiedVictim = await oidcSync.reconcileOidcSignIn({
      provider: providerB,
      providerAccountId: `b-sub-${randomUUID().slice(0, 6)}`,
      email: squatEmail,
      emailVerified: true,
      claims: { realm_access: { roles: ["maister-admin"] } },
      tokens: {},
    });

    expect(verifiedVictim).toEqual({ ok: false, error: "link_conflict" });
  });

  it("preserves a pending local password rotation during SSO-only sign-in", async () => {
    const prevLocal = process.env.MAISTER_AUTH_LOCAL_ENABLED;
    const prevProviders = process.env.MAISTER_AUTH_PROVIDERS;
    const { resetAuthConfigCache } = await import("@/lib/auth/config");

    try {
      process.env.MAISTER_AUTH_LOCAL_ENABLED = "false";
      process.env.MAISTER_AUTH_PROVIDERS = JSON.stringify([
        {
          id: "keycloak",
          kind: "oidc",
          name: "Keycloak",
          issuer: "https://idp.example.com/realms/maister",
          clientId: "maister-web",
          clientSecret: "secret",
        },
      ]);
      resetAuthConfigCache();

      const migratedId = randomUUID();
      const migratedEmail = `migrated-${randomUUID().slice(0, 8)}@corp.example.com`;
      const passwordHash =
        "$2b$10$existinghash00000000000000000000000000000000000000";

      await db.insert(schemaModule.users).values({
        id: migratedId,
        email: migratedEmail,
        name: "Migrated",
        passwordHash,
        role: "admin",
        accountStatus: "active",
        mustChangePassword: true,
      });

      const migratedRes = await oidcSync.reconcileOidcSignIn({
        provider: makeKeycloakProvider({ id: "keycloak" }),
        providerAccountId: `kc-mig-${randomUUID().slice(0, 6)}`,
        email: migratedEmail,
        emailVerified: true,
        claims: { realm_access: { roles: ["maister-admin"] } },
        tokens: {},
      });

      expect(migratedRes.ok).toBe(true);
      if (migratedRes.ok) {
        expect(migratedRes.user.mustChangePassword).toBe(true);
      }

      const [migratedUser] = await db
        .select({
          passwordHash: schema.users.passwordHash,
          mustChangePassword: schema.users.mustChangePassword,
        })
        .from(schema.users)
        .where(eq(schema.users.id, migratedId));

      expect(migratedUser).toEqual({ passwordHash, mustChangePassword: true });
    } finally {
      if (prevLocal === undefined)
        delete process.env.MAISTER_AUTH_LOCAL_ENABLED;
      else process.env.MAISTER_AUTH_LOCAL_ENABLED = prevLocal;
      if (prevProviders === undefined)
        delete process.env.MAISTER_AUTH_PROVIDERS;
      else process.env.MAISTER_AUTH_PROVIDERS = prevProviders;
      resetAuthConfigCache();
    }
  });

  it("preserves memberships owned by another synchronization provider", async () => {
    const projSlug = `iso-${randomUUID().slice(0, 6)}`;
    const projId = await seedProject(projSlug);

    const multiEmail = `multi-proj-${randomUUID().slice(0, 8)}@corp.example.com`;
    const syncA = makeKeycloakProvider({
      id: "sync-a",
      roleSyncMode: "sync_on_login",
      projectRolePattern:
        "^project:(?<slug>[a-z0-9-]+):(?<role>owner|admin|member|viewer)$",
    });
    const syncB = makeKeycloakProvider({
      id: "sync-b",
      roleSyncMode: "sync_on_login",
      projectRolePattern:
        "^project:(?<slug>[a-z0-9-]+):(?<role>owner|admin|member|viewer)$",
    });

    const resA = await oidcSync.reconcileOidcSignIn({
      provider: syncA,
      providerAccountId: `sa-${randomUUID().slice(0, 6)}`,
      email: multiEmail,
      emailVerified: true,
      claims: {
        realm_access: { roles: ["maister-member"] },
        groups: [`project:${projSlug}:admin`],
      },
      tokens: {},
    });

    expect(resA.ok).toBe(true);
    if (!resA.ok) throw new Error("expected ok");

    // Provider B logs in for the same user with NO project groups -> must preserve Provider A's row!
    const resB = await oidcSync.reconcileOidcSignIn({
      provider: syncB,
      providerAccountId: `sb-${randomUUID().slice(0, 6)}`,
      email: multiEmail,
      emailVerified: true,
      claims: {
        realm_access: { roles: ["maister-member"] },
        groups: [],
      },
      tokens: {},
    });

    expect(resB.ok).toBe(true);
    const memberRows = await db
      .select({
        role: schemaModule.projectMembers.role,
        managedByProvider: schemaModule.projectMembers.managedByProvider,
      })
      .from(schemaModule.projectMembers)
      .where(
        and(
          eq(schemaModule.projectMembers.userId, resA.user.id),
          eq(schemaModule.projectMembers.projectId, projId),
        ),
      );

    expect(memberRows).toEqual([
      { role: "admin", managedByProvider: "sync-a" },
    ]);
  });
});
