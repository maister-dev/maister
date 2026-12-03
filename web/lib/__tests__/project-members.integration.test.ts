import { randomUUID } from "node:crypto";

import { and, eq } from "drizzle-orm";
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
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;
const { projectMembers, projects, users } = schema;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
let api: typeof import("@/lib/project-members");

const ACTOR = "usr_actor_admin";

vi.mock("@/lib/db/client", () => ({
  getDb: () => db,
}));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "members_test",
  });
  db = testDatabase.db;

  api = await import("@/lib/project-members");
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

beforeEach(async () => {
  await db.delete(projectMembers);
  await db.delete(projects);
  await db.delete(users);
});

async function seedProject(): Promise<string> {
  const id = randomUUID();

  await db.insert(projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id,
    slug: `pm-${id.slice(0, 8)}`,
    name: `PM ${id.slice(0, 4)}`,
    repoPath: `/repos/pm-${id}`,
    maisterYamlPath: `/repos/pm-${id}/maister.yaml`,
  });

  return id;
}

async function seedUser(tag: string): Promise<string> {
  const id = randomUUID();

  await db.insert(users).values({
    id,
    name: `User ${tag}`,
    email: `${tag}-${id.slice(0, 8)}@example.com`,
    role: "member",
    accountStatus: "active",
  });

  return id;
}

describe("addProjectMember + listProjectMembers", () => {
  it("attaches an existing user and lists them with audit + identity fields", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("attach");

    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    const members = await api.listProjectMembers(projectId);

    expect(members).toHaveLength(1);
    expect(members[0]).toMatchObject({
      memberId,
      userId,
      role: "member",
      addedBy: ACTOR,
    });
    expect(members[0].email).toContain("attach-");
  });

  it("is scoped per project", async () => {
    const projectA = await seedProject();
    const projectB = await seedProject();
    const userId = await seedUser("scope");

    await api.addProjectMember({
      projectId: projectA,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    expect(await api.listProjectMembers(projectB)).toHaveLength(0);
  });

  it("rejects a duplicate membership with CONFLICT", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("dup");

    await api.addProjectMember({
      projectId,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    await expect(
      api.addProjectMember({
        projectId,
        userId,
        role: "admin",
        actorId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects adding a non-existent user with PRECONDITION", async () => {
    const projectId = await seedProject();

    await expect(
      api.addProjectMember({
        projectId,
        userId: randomUUID(),
        role: "member",
        actorId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "PRECONDITION" });
  });
});

describe("changeProjectMemberRole", () => {
  it("changes role and stamps updated_by/updated_at", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("role");
    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    await api.changeProjectMemberRole({
      projectId,
      memberId,
      role: "admin",
      expectedRole: "member",
      actorId: "usr_other_admin",
    });

    const rows = await db
      .select()
      .from(projectMembers)
      .where(eq(projectMembers.id, memberId));

    expect(rows[0].role).toBe("admin");
    expect(rows[0].updatedBy).toBe("usr_other_admin");
    expect(rows[0].updatedAt).toBeInstanceOf(Date);
  });

  it("allows demoting an owner (no last-owner guard, D8)", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("owner");
    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "owner",
      actorId: ACTOR,
    });

    await api.changeProjectMemberRole({
      projectId,
      memberId,
      role: "viewer",
      expectedRole: "owner",
      actorId: ACTOR,
    });

    const rows = await db
      .select()
      .from(projectMembers)
      .where(eq(projectMembers.id, memberId));

    expect(rows[0].role).toBe("viewer");
  });

  it("rejects an unknown memberId with CONFLICT", async () => {
    const projectId = await seedProject();

    await expect(
      api.changeProjectMemberRole({
        projectId,
        memberId: randomUUID(),
        role: "admin",
        expectedRole: "member",
        actorId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects a memberId from another project with CONFLICT", async () => {
    const projectA = await seedProject();
    const projectB = await seedProject();
    const userId = await seedUser("xproj");
    const { memberId } = await api.addProjectMember({
      projectId: projectA,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    await expect(
      api.changeProjectMemberRole({
        projectId: projectB,
        memberId,
        role: "admin",
        expectedRole: "member",
        actorId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects a stale role-change (expectedRole no longer matches) with CONFLICT and keeps the winner's write", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("race-role");
    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    // First admin wins: member -> admin.
    await api.changeProjectMemberRole({
      projectId,
      memberId,
      role: "admin",
      expectedRole: "member",
      actorId: ACTOR,
    });

    // Second admin acted on the stale roster (still saw "member") -> CONFLICT.
    await expect(
      api.changeProjectMemberRole({
        projectId,
        memberId,
        role: "viewer",
        expectedRole: "member",
        actorId: "usr_loser_admin",
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    const rows = await db
      .select()
      .from(projectMembers)
      .where(eq(projectMembers.id, memberId));

    expect(rows[0].role).toBe("admin");
  });
});

describe("removeProjectMember", () => {
  it("removes a member, including an owner (no last-owner guard, D8)", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("rm-owner");
    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "owner",
      actorId: ACTOR,
    });

    await api.removeProjectMember({
      projectId,
      memberId,
      expectedRole: "owner",
      actorId: ACTOR,
    });

    expect(await api.listProjectMembers(projectId)).toHaveLength(0);
  });

  it("rejects a second removal (already gone) with CONFLICT", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("rm-twice");
    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    await api.removeProjectMember({
      projectId,
      memberId,
      expectedRole: "member",
      actorId: ACTOR,
    });

    await expect(
      api.removeProjectMember({
        projectId,
        memberId,
        expectedRole: "member",
        actorId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });
  });

  it("rejects a stale remove after a concurrent role-change, then succeeds with the current role", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("rm-stale");
    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "member",
      actorId: ACTOR,
    });

    // Another admin re-roled the member out from under the stale roster.
    await api.changeProjectMemberRole({
      projectId,
      memberId,
      role: "admin",
      expectedRole: "member",
      actorId: ACTOR,
    });

    // Stale remove (saw "member") -> CONFLICT, row survives.
    await expect(
      api.removeProjectMember({
        projectId,
        memberId,
        expectedRole: "member",
        actorId: ACTOR,
      }),
    ).rejects.toMatchObject({ code: "CONFLICT" });

    expect(await api.listProjectMembers(projectId)).toHaveLength(1);

    // Remove with the current role succeeds.
    await api.removeProjectMember({
      projectId,
      memberId,
      expectedRole: "admin",
      actorId: ACTOR,
    });

    expect(await api.listProjectMembers(projectId)).toHaveLength(0);
  });
});

describe("searchMemberCandidates", () => {
  it("returns non-member users matching the query and excludes existing members", async () => {
    const projectId = await seedProject();
    const token = `cand${randomUUID().slice(0, 6)}`;
    const memberUser = await seedUser(token);
    const freeUser = await seedUser(token);

    await api.addProjectMember({
      projectId,
      userId: memberUser,
      role: "member",
      actorId: ACTOR,
    });

    const candidates = await api.searchMemberCandidates(projectId, token);

    expect(candidates.map((c) => c.id)).toContain(freeUser);
    expect(candidates.map((c) => c.id)).not.toContain(memberUser);
  });
});

describe("schema audit columns reachable", () => {
  it("stores added_by on insert", async () => {
    const projectId = await seedProject();
    const userId = await seedUser("audit");
    const { memberId } = await api.addProjectMember({
      projectId,
      userId,
      role: "member",
      actorId: ACTOR,
    });
    const rows = await db
      .select()
      .from(projectMembers)
      .where(
        and(
          eq(projectMembers.id, memberId),
          eq(projectMembers.projectId, projectId),
        ),
      );

    expect(rows[0].addedBy).toBe(ACTOR);
  });
});

describe("IdP-managed project membership locks (T18)", () => {
  it("lists managedByProvider and blocks role change/removal while provider is active sync_on_login, releasing when provider removed", async () => {
    const { resetAuthConfigCache } = await import("@/lib/auth/config");
    const projectId = await seedProject();
    const userId = await seedUser("idp-managed");
    const memberId = randomUUID();

    await db.insert(projectMembers).values({
      id: memberId,
      projectId,
      userId,
      role: "member",
      addedBy: "oidc:keycloak",
      managedByProvider: "keycloak",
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
      const listed = await api.listProjectMembers(projectId);

      expect(listed[0]).toMatchObject({
        memberId,
        managedByProvider: "keycloak",
        isIdpManaged: true,
      });

      await expect(
        api.changeProjectMemberRole({
          projectId,
          memberId,
          role: "admin",
          expectedRole: "member",
          actorId: ACTOR,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "project_member_idp_managed" },
      });

      await expect(
        api.removeProjectMember({
          projectId,
          memberId,
          expectedRole: "member",
          actorId: ACTOR,
        }),
      ).rejects.toMatchObject({
        code: "PRECONDITION",
        details: { reason: "project_member_idp_managed" },
      });
    } finally {
      if (prevProviders === undefined) {
        delete process.env.MAISTER_AUTH_PROVIDERS;
      } else {
        process.env.MAISTER_AUTH_PROVIDERS = prevProviders;
      }
      resetAuthConfigCache();
    }

    // Provider removed from config -> lock released, role edit succeeds and clears stale managedByProvider
    await expect(
      api.changeProjectMemberRole({
        projectId,
        memberId,
        role: "admin",
        expectedRole: "member",
        actorId: ACTOR,
      }),
    ).resolves.toBeUndefined();

    const [afterEdit] = await db
      .select({
        role: projectMembers.role,
        managedByProvider: projectMembers.managedByProvider,
      })
      .from(projectMembers)
      .where(eq(projectMembers.id, memberId));

    expect(afterEdit).toEqual({ role: "admin", managedByProvider: null });

    await expect(
      api.removeProjectMember({
        projectId,
        memberId,
        expectedRole: "admin",
        actorId: ACTOR,
      }),
    ).resolves.toBeUndefined();
  });
});
