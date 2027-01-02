import { randomUUID } from "node:crypto";

import { eq, sql } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schemaModule from "@/lib/db/schema";
import { verifyPassword } from "@/lib/password";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let usersApi: typeof import("@/lib/users");

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
}));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "users_test",
  });

  db = testDatabase.db;

  usersApi = await import("@/lib/users");
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

async function userByEmail(email: string): Promise<Record<string, any>> {
  const rows = await db
    .select()
    .from(schema.users)
    .where(eq(schema.users.email, email));

  expect(rows).toHaveLength(1);

  return rows[0];
}

async function activate(targetUserId: string): Promise<void> {
  await usersApi.updateAdminUser({
    adminUserId: "usr_bootstrap_admin",
    targetUserId,
    status: "active",
  });
}

describe("user lifecycle persistence (integration)", () => {
  it("migration marks the bootstrap admin active", async () => {
    const rows = await db.execute(
      sql`select account_status, must_change_password from users where email = 'admin@maister.local'`,
    );
    const row = rows.rows[0] as {
      account_status: string;
      must_change_password: boolean;
    };

    expect(row.account_status).toBe("active");
    expect(row.must_change_password).toBe(true);
  });

  it("public registration creates a pending member and stores a hashed password", async () => {
    const result = await usersApi.registerPendingUser({
      name: "Pending User",
      email: "Pending@TEST.COM",
      password: "SecurePassword123",
    });

    expect(result.status).toBe("pending");
    expect(result.email).toBe("pending@test.com");

    const row = await userByEmail("pending@test.com");

    expect(row.role).toBe("member");
    expect(row.accountStatus).toBe("pending");
    expect(row.mustChangePassword).toBe(false);
    expect(row.passwordHash).not.toBe("SecurePassword123");
    await expect(
      verifyPassword("SecurePassword123", row.passwordHash),
    ).resolves.toBe(true);

    const { POST } = await import("@/app/api/auth/register/route");
    const duplicate = await POST(
      new NextRequest("http://localhost/api/auth/register", {
        method: "POST",
        body: JSON.stringify({
          name: "Duplicate",
          email: "pending@TEST.COM",
          password: "SecurePassword123",
        }),
      }),
    );

    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toEqual({
      code: "CONFLICT",
      message: "User already exists: pending@test.com",
    });
  });

  it("credential verification distinguishes pending and disabled accounts", async () => {
    await usersApi.registerPendingUser({
      name: "Lifecycle User",
      email: "lifecycle@test.com",
      password: "SecurePassword123",
    });

    await expect(
      usersApi.verifyCredentialAccount({
        email: "lifecycle@test.com",
        password: "SecurePassword123",
      }),
    ).resolves.toEqual({ ok: false, reason: "pending" });

    const row = await userByEmail("lifecycle@test.com");

    await activate(row.id);

    await expect(
      usersApi.verifyCredentialAccount({
        email: "lifecycle@test.com",
        password: "SecurePassword123",
      }),
    ).resolves.toMatchObject({ ok: true });

    await usersApi.updateAdminUser({
      adminUserId: "usr_bootstrap_admin",
      targetUserId: row.id,
      status: "disabled",
    });

    await expect(
      usersApi.verifyCredentialAccount({
        email: "lifecycle@test.com",
        password: "SecurePassword123",
      }),
    ).resolves.toEqual({ ok: false, reason: "disabled" });
  });

  it("stamps lastLoginAt only on a successful credential login", async () => {
    const created = await usersApi.registerPendingUser({
      name: "Last Login",
      email: "last-login@test.com",
      password: "SecurePassword123",
    });

    let row = await userByEmail("last-login@test.com");

    expect(row.lastLoginAt).toBeNull();

    // Pending → verification fails → no stamp.
    await usersApi.verifyCredentialAccount({
      email: "last-login@test.com",
      password: "SecurePassword123",
    });
    row = await userByEmail("last-login@test.com");
    expect(row.lastLoginAt).toBeNull();

    await activate(created.id);

    await usersApi.verifyCredentialAccount({
      email: "last-login@test.com",
      password: "SecurePassword123",
    });
    row = await userByEmail("last-login@test.com");
    expect(row.lastLoginAt).toBeInstanceOf(Date);
  });

  it("status transitions update metadata and support re-enable", async () => {
    const created = await usersApi.registerPendingUser({
      name: "Status Metadata",
      email: "status-metadata@test.com",
      password: "SecurePassword123",
    });

    await activate(created.id);

    await usersApi.updateAdminUser({
      adminUserId: "usr_bootstrap_admin",
      targetUserId: created.id,
      status: "disabled",
    });

    await activate(created.id);

    const row = await userByEmail("status-metadata@test.com");

    expect(row.accountStatus).toBe("active");
    expect(row.accountStatusUpdatedBy).toBe("usr_bootstrap_admin");
    expect(row.accountStatusUpdatedAt).toBeInstanceOf(Date);
  });
});

describe("admin user management invariants (integration)", () => {
  it("lists users without password hashes and exposes lastLoginAt + projects", async () => {
    await usersApi.registerPendingUser({
      name: "List Pending",
      email: "list-pending@test.com",
      password: "SecurePassword123",
    });

    const rows = await usersApi.listAdminUsers({ status: "pending" });
    const listed = rows.find((u) => u.email === "list-pending@test.com");

    expect(listed).toBeDefined();
    expect(rows.every((u) => !("passwordHash" in u))).toBe(true);
    expect(rows.every((u) => u.status === "pending")).toBe(true);
    expect(listed).toHaveProperty("lastLoginAt");
    expect(listed?.projects).toEqual([]);
  });

  it("filters by global role", async () => {
    const rows = await usersApi.listAdminUsers({ role: "admin" });

    expect(rows.length).toBeGreaterThanOrEqual(1);
    expect(rows.every((u) => u.role === "admin")).toBe(true);
    expect(rows.some((u) => u.email === "admin@maister.local")).toBe(true);
  });

  it("filters by explicit project membership and returns per-user projects", async () => {
    const created = await usersApi.registerPendingUser({
      name: "Project Member",
      email: "proj-member@test.com",
      password: "SecurePassword123",
    });

    await activate(created.id);

    const projectId = "prj_filter_test";

    await db.insert(schema.projects).values({
      taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
      id: projectId,
      slug: "filter-test",
      name: "Filter Test",
      repoPath: "/tmp/filter-test",
      maisterYamlPath: "/tmp/filter-test/maister.yaml",
    });
    await db.insert(schema.projectMembers).values({
      projectId,
      userId: created.id,
      role: "member",
    });

    const rows = await usersApi.listAdminUsers({ projectId });

    expect(rows.map((u) => u.email)).toEqual(["proj-member@test.com"]);
    // Global admins are NOT implicit matches of a per-project filter.
    expect(rows.some((u) => u.email === "admin@maister.local")).toBe(false);
    expect(rows[0].projects).toEqual([
      {
        id: projectId,
        slug: "filter-test",
        name: "Filter Test",
        role: "member",
      },
    ]);
  });

  it("prevents self-disable and self-demotion", async () => {
    await expect(
      usersApi.updateAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: "usr_bootstrap_admin",
        status: "disabled",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_self_disable" },
    });

    await expect(
      usersApi.updateAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: "usr_bootstrap_admin",
        role: "member",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_self_demote" },
    });
  });

  it("changes roles and prevents removing the last active admin", async () => {
    const created = await usersApi.registerPendingUser({
      name: "Role Target",
      email: "role-target@test.com",
      password: "SecurePassword123",
    });

    await activate(created.id);

    await usersApi.updateAdminUser({
      adminUserId: "usr_bootstrap_admin",
      targetUserId: created.id,
      role: "admin",
    });

    let row = await userByEmail("role-target@test.com");

    expect(row.role).toBe("admin");

    await usersApi.updateAdminUser({
      adminUserId: "usr_bootstrap_admin",
      targetUserId: created.id,
      role: "member",
    });

    row = await userByEmail("role-target@test.com");

    expect(row.role).toBe("member");

    await expect(
      usersApi.updateAdminUser({
        adminUserId: created.id,
        targetUserId: "usr_bootstrap_admin",
        role: "member",
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_last_active_admin" },
    });
  });

  it("retains one active administrator through overlapping administrator edits", async () => {
    const firstId = "usr_bootstrap_admin";
    const { id: secondId } = await usersApi.createAdminUser({
      adminUserId: firstId,
      email: "parallel-admin@test.com",
      name: "Parallel admin",
      role: "admin",
      status: "active",
    });

    try {
      const blocker = await testDatabase.pool.connect();
      const outcomes = await (async () => {
        await blocker.query("BEGIN");
        await blocker.query(
          "SELECT id FROM users WHERE id = ANY($1) FOR UPDATE",
          [[firstId, secondId]],
        );
        const settled = Promise.allSettled([
          usersApi.updateAdminUser({
            adminUserId: firstId,
            targetUserId: secondId,
            role: "member",
          }),
          usersApi.updateAdminUser({
            adminUserId: secondId,
            targetUserId: firstId,
            status: "disabled",
          }),
        ]);

        try {
          // Both updates must reach the transaction while the target rows are locked.
          await vi.waitFor(
            async () => {
              const result = await testDatabase.pool.query<{ waiting: number }>(
                "SELECT count(*)::int AS waiting FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
              );

              expect(result.rows[0]?.waiting).toBe(2);
            },
            { timeout: 5_000 },
          );
        } finally {
          await blocker.query("ROLLBACK");
          blocker.release();
          await settled;
        }

        return settled;
      })();

      expect(outcomes).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ status: "fulfilled" }),
          expect.objectContaining({
            status: "rejected",
            reason: expect.objectContaining({
              code: "PRECONDITION",
              details: { reason: "admin_user_last_active_admin" },
            }),
          }),
        ]),
      );
      const result = await db.execute(
        sql`SELECT count(*)::int AS active_count FROM users WHERE role = 'admin' AND account_status = 'active'`,
      );

      expect(result.rows).toEqual([{ active_count: 1 }]);
    } finally {
      await db.execute(
        sql`UPDATE users SET role = 'admin', account_status = 'active' WHERE id = ${firstId}`,
      );
      await db.execute(sql`DELETE FROM users WHERE id = ${secondId}`);
    }
  });

  it("applies role + status + password in a single call", async () => {
    const created = await usersApi.registerPendingUser({
      name: "Combined Edit",
      email: "combined@test.com",
      password: "SecurePassword123",
    });

    await usersApi.updateAdminUser({
      adminUserId: "usr_bootstrap_admin",
      targetUserId: created.id,
      role: "viewer",
      status: "active",
      password: "TemporaryPassword123",
      mustChangePassword: true,
    });

    const row = await userByEmail("combined@test.com");

    expect(row.role).toBe("viewer");
    expect(row.accountStatus).toBe("active");
    expect(row.mustChangePassword).toBe(true);
    await expect(
      verifyPassword("TemporaryPassword123", row.passwordHash),
    ).resolves.toBe(true);
  });
});

describe("createAdminUser (integration)", () => {
  it("creates an active user with a supplied password, stamps created_by, forces change", async () => {
    const res = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Ada Create",
      email: "Ada.Create@Example.com",
      role: "member",
      status: "active",
      password: "supplied-pass-123",
    });

    expect(res.tempPassword).toBe("supplied-pass-123");

    const row = await userByEmail("ada.create@example.com");

    expect(row.id).toBe(res.id);
    expect(row.role).toBe("member");
    expect(row.accountStatus).toBe("active");
    expect(row.mustChangePassword).toBe(true);
    expect(row.createdBy).toBe("usr_bootstrap_admin");
    await expect(
      verifyPassword("supplied-pass-123", row.passwordHash),
    ).resolves.toBe(true);
  });

  it("auto-generates a >=12 char temp password that verifies when none supplied", async () => {
    const res = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Gen Create",
      email: "gen.create@example.com",
      role: "viewer",
      status: "pending",
    });

    expect(res.tempPassword).not.toBeNull();
    expect(res.tempPassword!.length).toBeGreaterThanOrEqual(12);

    const row = await userByEmail("gen.create@example.com");

    expect(row.accountStatus).toBe("pending");
    await expect(
      verifyPassword(res.tempPassword!, row.passwordHash),
    ).resolves.toBe(true);
  });

  it("rejects a duplicate email (case-insensitive) with CONFLICT", async () => {
    await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Dup One",
      email: "dup.create@example.com",
      role: "member",
      status: "active",
      password: "first-pass-1234",
    });

    await expect(
      usersApi.createAdminUser({
        adminUserId: "usr_bootstrap_admin",
        name: "Dup Two",
        email: "DUP.CREATE@example.com",
        role: "member",
        status: "active",
        password: "second-pass-123",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "admin_user_email_in_use" },
    });
  });
});

describe("updateAdminUser identity edits (integration)", () => {
  it("edits name and email (lowercased) and stamps updated_by/updated_at", async () => {
    const { id } = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Old Identity",
      email: "old.identity@example.com",
      role: "member",
      status: "active",
      password: "init-pass-12345",
    });

    await usersApi.updateAdminUser({
      adminUserId: "usr_bootstrap_admin",
      targetUserId: id,
      name: "New Identity",
      email: "New.Identity@Example.com",
    });

    const row = await userByEmail("new.identity@example.com");

    expect(row.id).toBe(id);
    expect(row.name).toBe("New Identity");
    expect(row.updatedBy).toBe("usr_bootstrap_admin");
    expect(row.updatedAt).toBeInstanceOf(Date);
  });

  it("rejects an email edit colliding with another user (CONFLICT)", async () => {
    await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Taken",
      email: "taken.identity@example.com",
      role: "member",
      status: "active",
      password: "init-pass-12345",
    });
    const { id } = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Free",
      email: "free.identity@example.com",
      role: "member",
      status: "active",
      password: "init-pass-67890",
    });

    await expect(
      usersApi.updateAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: id,
        email: "TAKEN.IDENTITY@example.com",
      }),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      details: { reason: "admin_user_email_in_use" },
    });
  });
});

describe("hardDeleteAdminUser (integration)", () => {
  async function seedPendingUnused(): Promise<string> {
    const { id } = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Pending Unused",
      email: `pend-${randomUUID().slice(0, 8)}@example.com`,
      role: "member",
      status: "pending",
    });

    return id;
  }

  async function seedProject(): Promise<string> {
    const id = randomUUID();

    await db.insert(schema.projects).values({
      taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
      id,
      slug: `hd-${id.slice(0, 8)}`,
      name: `HardDelete ${id.slice(0, 4)}`,
      repoPath: `/repos/hd-${id}`,
      maisterYamlPath: `/repos/hd-${id}/maister.yaml`,
    });

    return id;
  }

  it("deletes an unused pending user and cascades project_members", async () => {
    const id = await seedPendingUnused();
    const projectId = await seedProject();

    await db.insert(schema.projectMembers).values({
      id: randomUUID(),
      projectId,
      userId: id,
      role: "member",
    });

    await usersApi.hardDeleteAdminUser({
      adminUserId: "usr_bootstrap_admin",
      targetUserId: id,
    });

    const gone = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, id));

    expect(gone).toHaveLength(0);

    const members = await db
      .select()
      .from(schema.projectMembers)
      .where(eq(schema.projectMembers.userId, id));

    expect(members).toHaveLength(0);
  });

  it("preserves a pending account's authored Space and owned discussion", async () => {
    const id = await seedPendingUnused();

    await db.insert(schema.spaces).values({
      slug: `hd-space-${id.slice(0, 8)}`,
      name: "Referenced Space",
      createdByUserId: id,
    });

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_referenced" },
    });

    await db.delete(schema.spaces).where(eq(schema.spaces.createdByUserId, id));
    await db.insert(schema.spaceDiscussions).values({
      scopeKind: "unbound",
      title: "Owned discussion",
      ownerUserId: id,
    });

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_referenced" },
    });
  });

  it("refuses with PRECONDITION when the user is referenced by content", async () => {
    const id = await seedPendingUnused();
    const projectId = await seedProject();

    await db.insert(schema.actorIdentities).values({
      id: randomUUID(),
      projectId,
      kind: "user",
      label: "ref",
      userId: id,
    });

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_referenced" },
    });

    const still = await db
      .select()
      .from(schema.users)
      .where(eq(schema.users.id, id));

    expect(still).toHaveLength(1);
  });

  it("refuses with PRECONDITION when the user owns a personal token", async () => {
    const id = await seedPendingUnused();
    const projectId = await seedProject();

    await db.insert(schema.projectTokens).values({
      id: randomUUID(),
      project_id: projectId,
      name: "Pending personal token",
      token_kind: "user",
      owner_user_id: id,
      prefix: "mai_pending",
      token_hash: "sha256-placeholder",
      scopes: ["tasks:create"],
    });

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_referenced" },
    });
  });

  it("refuses with PRECONDITION when the account is not pending", async () => {
    const { id } = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Active NoDelete",
      email: "active.nodelete@example.com",
      role: "member",
      status: "active",
      password: "init-pass-12345",
    });

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_ineligible" },
    });
  });

  it("refuses with PRECONDITION when the user has logged in", async () => {
    const id = await seedPendingUnused();

    await db
      .update(schema.users)
      .set({ lastLoginAt: new Date() })
      .where(eq(schema.users.id, id));

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_ineligible" },
    });
  });

  it("refuses self-delete with PRECONDITION", async () => {
    const id = await seedPendingUnused();

    await expect(
      usersApi.hardDeleteAdminUser({ adminUserId: id, targetUserId: id }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_self_delete" },
    });
  });
});

describe("listAdminUsers + countAdminUsers pagination (integration)", () => {
  it("paginates with limit/offset and counts the filtered set", async () => {
    const token = `pg${randomUUID().slice(0, 8)}`;

    for (let i = 0; i < 5; i++) {
      await usersApi.createAdminUser({
        adminUserId: "usr_bootstrap_admin",
        name: `Pager ${token} ${i}`,
        email: `${token}-${i}@example.com`,
        role: i === 0 ? "admin" : "member",
        status: "active",
        password: `pw-${i}-abcdefgh`,
      });
    }

    expect(await usersApi.countAdminUsers({ q: token })).toBe(5);
    expect(await usersApi.countAdminUsers({ q: token, role: "admin" })).toBe(1);

    const page1 = await usersApi.listAdminUsers({
      q: token,
      limit: 2,
      offset: 0,
    });
    const page2 = await usersApi.listAdminUsers({
      q: token,
      limit: 2,
      offset: 2,
    });
    const page3 = await usersApi.listAdminUsers({
      q: token,
      limit: 2,
      offset: 4,
    });

    expect(page1).toHaveLength(2);
    expect(page2).toHaveLength(2);
    expect(page3).toHaveLength(1);

    const ids = new Set([...page1, ...page2, ...page3].map((u) => u.id));

    expect(ids.size).toBe(5);
    expect(page1.every((u) => !("passwordHash" in u))).toBe(true);
  });
});

describe("getUserAuthSummary & OIDC-only password guard (T17)", () => {
  it("distinguishes local-only, OIDC-only, and hybrid accounts without leaking secrets", async () => {
    const localUser = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Local Only",
      email: `local-${randomUUID().slice(0, 8)}@example.com`,
      role: "member",
      status: "active",
      password: "LocalPassword1234!",
    });

    const oidcOnlyId = randomUUID();

    await db.insert(schema.users).values({
      id: oidcOnlyId,
      name: "OIDC Only",
      email: `oidc-only-${oidcOnlyId.slice(0, 8)}@example.com`,
      passwordHash: null,
      role: "member",
      accountStatus: "active",
      roleManagedByProvider: "keycloak",
      lastAuthProvider: "keycloak",
    });
    await db.insert(schema.accounts).values({
      userId: oidcOnlyId,
      type: "oidc",
      provider: "keycloak",
      providerAccountId: `sub-${oidcOnlyId}`,
      access_token: "enc:v1:secret-cipher",
      id_token: "enc:v1:id-cipher",
      providerEmail: "oidc-only@example.com",
      lastSyncedAt: new Date(),
    });

    const hybridId = randomUUID();

    await db.insert(schema.users).values({
      id: hybridId,
      name: "Hybrid User",
      email: `hybrid-${hybridId.slice(0, 8)}@example.com`,
      passwordHash: "hashed-pw",
      role: "member",
      accountStatus: "active",
      lastAuthProvider: "keycloak",
    });
    await db.insert(schema.accounts).values({
      userId: hybridId,
      type: "oidc",
      provider: "keycloak",
      providerAccountId: `sub-${hybridId}`,
      providerEmail: "hybrid@example.com",
      lastSyncedAt: new Date(),
    });

    const localSummary = await usersApi.getUserAuthSummary(localUser.id);
    const oidcSummary = await usersApi.getUserAuthSummary(oidcOnlyId);
    const hybridSummary = await usersApi.getUserAuthSummary(hybridId);

    expect(localSummary).toMatchObject({
      hasLocalPassword: true,
      linkedProviders: [],
      roleManagedByProvider: null,
    });
    expect(JSON.stringify(localSummary)).not.toContain("passwordHash");

    expect(oidcSummary).toMatchObject({
      hasLocalPassword: false,
      roleManagedByProvider: "keycloak",
      linkedProviders: [
        expect.objectContaining({
          providerId: "keycloak",
          providerEmail: "oidc-only@example.com",
        }),
      ],
    });
    expect(JSON.stringify(oidcSummary)).not.toContain("enc:v1:");

    expect(hybridSummary).toMatchObject({
      hasLocalPassword: true,
      linkedProviders: [
        expect.objectContaining({
          providerId: "keycloak",
          providerEmail: "hybrid@example.com",
        }),
      ],
    });
  });

  it("refuses self-service password change for OIDC-only accounts and when local login is disabled", async () => {
    const oidcOnlyId = randomUUID();

    await db.insert(schema.users).values({
      id: oidcOnlyId,
      name: "OIDC No Password",
      email: `oidc-nopw-${oidcOnlyId.slice(0, 8)}@example.com`,
      passwordHash: null,
      role: "member",
      accountStatus: "active",
    });

    await expect(
      usersApi.changeOwnLocalPassword(oidcOnlyId, "NewSecurePassword123!"),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "oidc_only_account" },
    });

    const [unchanged] = await db
      .select({ passwordHash: schema.users.passwordHash })
      .from(schema.users)
      .where(eq(schema.users.id, oidcOnlyId));

    expect(unchanged.passwordHash).toBeNull();

    // Local user blocked when MAISTER_AUTH_LOCAL_ENABLED=false
    const localUser = await usersApi.createAdminUser({
      adminUserId: "usr_bootstrap_admin",
      name: "Local Blocked",
      email: `local-blk-${randomUUID().slice(0, 8)}@example.com`,
      role: "member",
      status: "active",
      password: "OldSecurePassword123!",
    });

    const { resetAuthConfigCache } = await import("@/lib/auth/config");
    const prevLocal = process.env.MAISTER_AUTH_LOCAL_ENABLED;
    const prevProviders = process.env.MAISTER_AUTH_PROVIDERS;

    process.env.MAISTER_AUTH_LOCAL_ENABLED = "false";
    process.env.MAISTER_AUTH_PROVIDERS = JSON.stringify([
      {
        id: "keycloak",
        kind: "oidc",
        name: "Keycloak",
        issuer: "https://idp.example.com/realms/maister",
        clientId: "maister-web",
        clientSecret: "kc-secret",
      },
    ]);
    resetAuthConfigCache();

    try {
      await expect(
        usersApi.changeOwnLocalPassword(localUser.id, "NewSecurePassword123!"),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "local_auth_disabled" },
      });
    } finally {
      if (prevLocal === undefined) {
        delete process.env.MAISTER_AUTH_LOCAL_ENABLED;
      } else {
        process.env.MAISTER_AUTH_LOCAL_ENABLED = prevLocal;
      }
      if (prevProviders === undefined) {
        delete process.env.MAISTER_AUTH_PROVIDERS;
      } else {
        process.env.MAISTER_AUTH_PROVIDERS = prevProviders;
      }
      resetAuthConfigCache();
    }
  });
});

describe("admin IdP-managed user guards & listAdminUsers providers (T18)", () => {
  it("blocks role edit while provider is active sync_on_login and blocks password reset for OIDC-only user, while allowing Disable/Activate", async () => {
    const { resetAuthConfigCache } = await import("@/lib/auth/config");
    const userId = randomUUID();

    await db.insert(schema.users).values({
      id: userId,
      name: "Synced OIDC Member",
      email: `synced-admin-${userId.slice(0, 8)}@example.com`,
      passwordHash: null,
      role: "member",
      accountStatus: "active",
      roleManagedByProvider: "keycloak",
      lastAuthProvider: "keycloak",
    });
    await db.insert(schema.accounts).values({
      userId,
      type: "oidc",
      provider: "keycloak",
      providerAccountId: `sub-${userId}`,
    });

    const prevProviders = process.env.MAISTER_AUTH_PROVIDERS;

    process.env.MAISTER_AUTH_PROVIDERS = JSON.stringify([
      {
        id: "keycloak",
        kind: "oidc",
        name: "Keycloak",
        issuer: "https://idp.example.com/realms/maister",
        clientId: "maister-web",
        clientSecret: "kc-secret",
        roleSyncMode: "sync_on_login",
        roleMap: { member: ["maister-member"] },
      },
    ]);
    resetAuthConfigCache();

    try {
      const listed = await usersApi.listAdminUsers({
        q: `synced-admin-${userId.slice(0, 8)}`,
      });

      expect(listed).toHaveLength(1);
      expect(listed[0]).toMatchObject({
        id: userId,
        hasLocalPassword: false,
        providers: ["keycloak"],
        roleManagedByProvider: "keycloak",
        isRoleIdpManaged: true,
      });

      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          role: "admin",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_role_idp_managed" },
      });

      // Two-request lock-bypass regression: sending the unchanged current role
      // MUST NOT clear roleManagedByProvider; a subsequent role edit must still fail.
      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          role: "member",
          name: "Keycloak User Renamed",
        }),
      ).resolves.toBeUndefined();

      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          role: "admin",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_role_idp_managed" },
      });

      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          password: "ResetPassword1234!",
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_password_idp_managed" },
      });

      const summary = await usersApi.getUserAuthSummary(userId);

      expect(summary.roleManagedByProvider).toBe("keycloak");
      expect(summary.roleManagedByProviderName).toBe("Keycloak");

      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          mustChangePassword: true,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_password_idp_managed" },
      });

      // Clearing stale mustChangePassword: false on an OIDC-only user MUST succeed
      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          mustChangePassword: false,
        }),
      ).resolves.toBeUndefined();

      // In SSO-only mode, createAdminUser omits passwordHash and mustChangePassword
      const prevLocal = process.env.MAISTER_AUTH_LOCAL_ENABLED;

      try {
        process.env.MAISTER_AUTH_LOCAL_ENABLED = "false";
        resetAuthConfigCache();

        const localAdmin = await userByEmail("admin@maister.local");

        for (const passwordEdit of [
          { password: "ResetPassword1234!" },
          { mustChangePassword: true },
          { mustChangePassword: false },
        ]) {
          await expect(
            usersApi.updateAdminUser({
              adminUserId: "usr_bootstrap_admin",
              targetUserId: "usr_bootstrap_admin",
              ...passwordEdit,
            }),
          ).rejects.toMatchObject({
            code: "PRECONDITION",
            details: { reason: "local_auth_disabled" },
          });
        }

        expect(await userByEmail("admin@maister.local")).toMatchObject({
          passwordHash: localAdmin.passwordHash,
          mustChangePassword: localAdmin.mustChangePassword,
        });

        const preProvisioned = await usersApi.createAdminUser({
          adminUserId: "usr_bootstrap_admin",
          name: "Pre-provisioned SSO User",
          email: "pre-sso@example.com",
          role: "member",
          status: "active",
        });

        expect(preProvisioned.tempPassword).toBeNull();
        const [preRow] = await db
          .select({
            passwordHash: schema.users.passwordHash,
            mustChangePassword: schema.users.mustChangePassword,
          })
          .from(schema.users)
          .where(eq(schema.users.id, preProvisioned.id));

        expect(preRow).toEqual({
          passwordHash: null,
          mustChangePassword: false,
        });
      } finally {
        if (prevLocal === undefined) {
          delete process.env.MAISTER_AUTH_LOCAL_ENABLED;
        } else {
          process.env.MAISTER_AUTH_LOCAL_ENABLED = prevLocal;
        }
        resetAuthConfigCache();
      }

      // Local Disable and Activate MUST still work!
      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          status: "disabled",
        }),
      ).resolves.toBeUndefined();

      await expect(
        usersApi.updateAdminUser({
          adminUserId: "usr_bootstrap_admin",
          targetUserId: userId,
          status: "active",
        }),
      ).resolves.toBeUndefined();
    } finally {
      if (prevProviders === undefined) {
        delete process.env.MAISTER_AUTH_PROVIDERS;
      } else {
        process.env.MAISTER_AUTH_PROVIDERS = prevProviders;
      }
      resetAuthConfigCache();
    }

    // Once provider removed from config, role edit succeeds and clears stale roleManagedByProvider
    await expect(
      usersApi.updateAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: userId,
        role: "viewer",
      }),
    ).resolves.toBeUndefined();

    const [updatedRow] = await db
      .select({
        role: schema.users.role,
        roleManagedByProvider: schema.users.roleManagedByProvider,
      })
      .from(schema.users)
      .where(eq(schema.users.id, userId));

    expect(updatedRow).toEqual({
      role: "viewer",
      roleManagedByProvider: null,
    });
  });

  it("IT-PAC-07 hardDeleteAdminUser refuses deleting a user who owns a private project agent conversation", async () => {
    const email = `conv-owner-${randomUUID().slice(0, 8)}@test.com`;
    const created = await usersApi.registerPendingUser({
      name: "Conversation Owner",
      email,
      password: "SecurePassword123",
    });
    const projectId = randomUUID();
    const agentId = `pac07-pkg:agent-${randomUUID().slice(0, 8)}`;
    const linkId = randomUUID();

    await testDatabase.pool.query(
      "INSERT INTO projects(id,slug,name,repo_path,task_key) VALUES($1,$2,'PAC07','/tmp/pac07',$3)",
      [projectId, `pac07-${projectId.slice(0, 8)}`, `P${projectId.slice(0, 6).toUpperCase()}`],
    );
    await testDatabase.pool.query(
      "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'pac07-pkg','v1','authored','PAC07','d','none','session','[\"manual\"]','read_only','/tmp/a.md',true)",
      [agentId],
    );
    await testDatabase.pool.query(
      "INSERT INTO agent_project_links(id,project_id,agent_id) VALUES($1,$2,$3)",
      [linkId, projectId, agentId],
    );
    const writer = await testDatabase.pool.connect();
    try {
      await writer.query("BEGIN");
      await writer.query(
        "SET LOCAL maister.project_agent_conversation_writer = 'v1'",
      );
      await writer.query(
        `INSERT INTO project_agent_conversations(id,project_id,agent_link_id,source_agent_id,owner_user_id,creation_key,creation_digest)
         VALUES($1,$2,$3,$4,$5,$6,$7)`,
        [
          randomUUID(),
          projectId,
          linkId,
          agentId,
          created.id,
          randomUUID(),
          "a".repeat(64),
        ],
      );
      await writer.query("COMMIT");
    } catch (error) {
      await writer.query("ROLLBACK");
      throw error;
    } finally {
      writer.release();
    }

    await expect(
      usersApi.hardDeleteAdminUser({
        adminUserId: "usr_bootstrap_admin",
        targetUserId: created.id,
      }),
    ).rejects.toMatchObject({
      code: "PRECONDITION",
      details: { reason: "admin_user_delete_referenced" },
    });

    const { DELETE } = await import("@/app/api/admin/users/[userId]/route");
    const authz = await import("@/lib/authz");
    const roleSpy = vi.spyOn(authz, "requireGlobalRole").mockResolvedValue({
      id: "usr_bootstrap_admin",
      role: "admin",
      accountStatus: "active",
      mustChangePassword: false,
    });
    try {
      const response = await DELETE(
        new NextRequest(`http://localhost/api/admin/users/${created.id}`, {
          method: "DELETE",
        }),
        { params: Promise.resolve({ userId: created.id }) },
      );

      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({
        code: "PRECONDITION",
        details: { reason: "admin_user_delete_referenced" },
      });
    } finally {
      roleSpy.mockRestore();
    }
  });
});
