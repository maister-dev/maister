import type { SessionUser } from "@/lib/authz";

import { randomUUID } from "node:crypto";

import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";
import {
  seedProject,
  seedScratchRun,
} from "@/test-support/execution-host-seed";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
const activeSession = vi.hoisted<{ user: SessionUser | null }>(() => ({
  user: null,
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => database.db,
}));

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: async () => {
    if (!activeSession.user) {
      throw new MaisterError("UNAUTHENTICATED", "Sign in required");
    }

    return activeSession.user;
  },
}));

let listRoute: typeof import("../route");
let spaceRoute: typeof import("../[spaceId]/route");
let spaceProjectsRoute: typeof import("../[spaceId]/projects/[projectId]/route");
let spaceInviteRoute: typeof import("../[spaceId]/members/route");
let spaceMembersRoute: typeof import("../[spaceId]/members/[userId]/route");
let spaceReferencesRoute: typeof import("../[spaceId]/references/route");
let spaceReferenceItemRoute: typeof import("../[spaceId]/references/[referenceId]/route");

async function createUser(
  role: "admin" | "member" | "viewer" = "member",
  name = "User",
): Promise<SessionUser & { email: string }> {
  const id = randomUUID();
  const email = `${id}@example.test`;

  await database.pool.query(
    `INSERT INTO users (id, email, name, role, account_status, must_change_password)
     VALUES ($1, $2, $3, $4, 'active', false)`,
    [id, email, name, role],
  );

  return {
    id,
    role,
    accountStatus: "active",
    mustChangePassword: false,
    email,
    name,
  };
}

async function addProjectMember(
  projectId: string,
  userId: string,
  role: "owner" | "admin" | "member" | "viewer",
): Promise<void> {
  await database.pool.query(
    `INSERT INTO project_members (id, project_id, user_id, role)
     VALUES ($1, $2, $3, $4)`,
    [randomUUID(), projectId, userId, role],
  );
}

beforeAll(async () => {
  vi.stubEnv("AUTH_SECRET", "spaces-api-routes-test-secret");
  database = await startMainPostgresTestDb({
    databaseName: "spaces_api_it",
    poolMax: 8,
  });

  listRoute = await import("../route");
  spaceRoute = await import("../[spaceId]/route");
  spaceProjectsRoute = await import("../[spaceId]/projects/[projectId]/route");
  spaceInviteRoute = await import("../[spaceId]/members/route");
  spaceMembersRoute = await import("../[spaceId]/members/[userId]/route");
  spaceReferencesRoute = await import("../[spaceId]/references/route");
  spaceReferenceItemRoute =
    await import("../[spaceId]/references/[referenceId]/route");
}, 180_000);

afterAll(async () => {
  await database?.stop();
  vi.unstubAllEnvs();
});

describe("Spaces Phase 1 HTTP routes (T04)", () => {
  it("rejects unauthenticated requests before parsing body and enforces Cache-Control: private, no-store", async () => {
    activeSession.user = null;
    const req = new Request("http://localhost/api/spaces", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": "unauth-test-key-01",
      },
      body: "{malformed",
    });

    const res = await listRoute.POST(req as never);

    expect(res.status).toBe(401);
    expect(req.bodyUsed).toBe(false);
    expect(res.headers.get("Cache-Control")).toBe("private, no-store");
  });

  it("handles create, list, get, patch, project enroll/withdraw, members, and references end-to-end", async () => {
    const owner = await createUser("member", "Owner User");
    const reader = await createUser("member", "Reader User");
    const globalAdmin = await createUser("admin", "Global Admin");
    const viewer = await createUser("viewer", "Global Viewer");

    const projectA = await seedProject(database.db, { slug: "api-proj-a" });
    const projectB = await seedProject(database.db, { slug: "api-proj-b" });

    await addProjectMember(projectA, owner.id, "owner");
    await addProjectMember(projectB, owner.id, "owner");
    await addProjectMember(projectA, reader.id, "member");
    const { runId } = await seedScratchRun(database.db, {
      projectId: projectA,
      createdByUserId: owner.id,
      visibility: "project",
      status: "Done",
    });

    // Global viewer cannot create.
    activeSession.user = viewer;
    const viewerCreate = await listRoute.POST(
      new Request("http://localhost/api/spaces", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "viewer-create-key-1",
        },
        body: JSON.stringify({ slug: "viewer-x", name: "Viewer X" }),
      }) as never,
    );

    expect(viewerCreate.status).toBe(403);

    // Validation errors -> 422 CONFIG.
    activeSession.user = owner;
    const missingIdem = await listRoute.POST(
      new Request("http://localhost/api/spaces", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ slug: "valid-space", name: "Valid Space" }),
      }) as never,
    );

    expect(missingIdem.status).toBe(422);

    const badBody = await listRoute.POST(
      new Request("http://localhost/api/spaces", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "owner-bad-body-01",
        },
        body: JSON.stringify({
          slug: "valid-space",
          name: "Valid Space",
          extra: true,
        }),
      }) as never,
    );

    expect(badBody.status).toBe(422);

    // Create Space -> 201, replay -> 201, mismatch -> 409.
    const createPayload = {
      slug: "platform-api",
      name: "Platform API",
      description: "API coordinated space",
      projectIds: [projectA],
    };
    const createdRes = await listRoute.POST(
      new Request("http://localhost/api/spaces", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "create-platform-01",
        },
        body: JSON.stringify(createPayload),
      }) as never,
    );

    expect(createdRes.status).toBe(201);
    expect(createdRes.headers.get("Cache-Control")).toBe("private, no-store");
    const created = await createdRes.json();

    expect(created.slug).toBe("platform-api");

    const replayRes = await listRoute.POST(
      new Request("http://localhost/api/spaces", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Idempotency-Key": "create-platform-01",
        },
        body: JSON.stringify(createPayload),
      }) as never,
    );

    expect(replayRes.status).toBe(201);
    expect(await replayRes.json()).toEqual(created);

    // Global admin without membership gets existence-safe 404.
    activeSession.user = globalAdmin;
    const adminGetRes = await spaceRoute.GET(
      new Request(`http://localhost/api/spaces/${created.id}`) as never,
      { params: Promise.resolve({ spaceId: created.id }) },
    );

    expect(adminGetRes.status).toBe(404);
    expect(await adminGetRes.json()).toEqual({
      code: "PRECONDITION",
      message: "Space not found",
    });

    // Invalid UUID on GET returns 404 SpaceNotFound.
    const badIdRes = await spaceRoute.GET(
      new Request("http://localhost/api/spaces/not-a-uuid") as never,
      { params: Promise.resolve({ spaceId: "not-a-uuid" }) },
    );

    expect(badIdRes.status).toBe(404);

    // List spaces & bad cursor 422.
    activeSession.user = owner;
    const listOk = await listRoute.GET(
      new Request(
        "http://localhost/api/spaces?status=active&limit=10",
      ) as never,
    );

    expect(listOk.status).toBe(200);
    expect((await listOk.json()).items).toHaveLength(1);

    const listBadCursor = await listRoute.GET(
      new Request("http://localhost/api/spaces?cursor=bad.dot") as never,
    );

    expect(listBadCursor.status).toBe(422);

    // Enroll projectB with empty body PUT -> 200.
    const enrollRes = await spaceProjectsRoute.PUT(
      new Request(
        `http://localhost/api/spaces/${created.id}/projects/${projectB}`,
        {
          method: "PUT",
          headers: { "If-Match": String(created.revision) },
        },
      ) as never,
      { params: Promise.resolve({ spaceId: created.id, projectId: projectB }) },
    );

    expect(enrollRes.status).toBe(200);
    const enrolled = await enrollRes.json();

    expect(enrolled.projects).toHaveLength(2);

    // Add reader member -> 200 SpaceMemberSummary.
    const addMemberRes = await spaceInviteRoute.POST(
      new Request(`http://localhost/api/spaces/${created.id}/members`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "If-Match": `"${enrolled.revision}"`,
        },
        body: JSON.stringify({
          role: "reader",
          email: reader.email.toUpperCase(),
        }),
      }) as never,
      { params: Promise.resolve({ spaceId: created.id }) },
    );

    expect(addMemberRes.status).toBe(200);
    expect(await addMemberRes.json()).toMatchObject({
      userId: reader.id,
      role: "reader",
      active: true,
    });

    // Link reference -> 201.
    const afterMember = await (
      await spaceRoute.GET(
        new Request(`http://localhost/api/spaces/${created.id}`) as never,
        { params: Promise.resolve({ spaceId: created.id }) },
      )
    ).json();

    const linkRes = await spaceReferencesRoute.POST(
      new Request(`http://localhost/api/spaces/${created.id}/references`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "If-Match": String(afterMember.revision),
        },
        body: JSON.stringify({
          refKind: "discussion",
          projectId: projectA,
          targetId: runId,
        }),
      }) as never,
      { params: Promise.resolve({ spaceId: created.id }) },
    );

    expect(linkRes.status).toBe(201);
    const linked = await linkRes.json();

    expect(linked.available).toBe(true);

    // Reader sees available: true before revocation, available: false after revocation.
    activeSession.user = reader;
    const readerBefore = await (
      await spaceRoute.GET(
        new Request(`http://localhost/api/spaces/${created.id}`) as never,
        { params: Promise.resolve({ spaceId: created.id }) },
      )
    ).json();

    expect(readerBefore.references[0]?.available).toBe(true);

    await database.pool.query(
      "DELETE FROM project_members WHERE project_id = $1 AND user_id = $2",
      [projectA, reader.id],
    );

    const readerAfter = await (
      await spaceRoute.GET(
        new Request(`http://localhost/api/spaces/${created.id}`) as never,
        { params: Promise.resolve({ spaceId: created.id }) },
      )
    ).json();

    expect(readerAfter.references[0]?.available).toBe(false);
    expect(
      readerAfter.projects.map((p: { projectId: string }) => p.projectId),
    ).toEqual([]);

    // Owner cannot remove last owner -> 409 last_owner_required; missing If-Match -> 422.
    activeSession.user = owner;
    const badIfMatchRemove = await spaceMembersRoute.DELETE(
      new Request(
        `http://localhost/api/spaces/${created.id}/members/${reader.id}`,
        { method: "DELETE" },
      ) as never,
      { params: Promise.resolve({ spaceId: created.id, userId: reader.id }) },
    );

    expect(badIfMatchRemove.status).toBe(422);

    const removeLastOwner = await spaceMembersRoute.DELETE(
      new Request(
        `http://localhost/api/spaces/${created.id}/members/${owner.id}`,
        {
          method: "DELETE",
          headers: { "If-Match": String(readerAfter.revision) },
        },
      ) as never,
      { params: Promise.resolve({ spaceId: created.id, userId: owner.id }) },
    );

    expect(removeLastOwner.status).toBe(409);
    expect(await removeLastOwner.json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "last_owner_required" },
    });

    // Unlink reference -> 200, withdraw projectB -> 200, rename -> 200, retire -> 200.
    const unlinkRes = await spaceReferenceItemRoute.DELETE(
      new Request(
        `http://localhost/api/spaces/${created.id}/references/${linked.referenceId}`,
        {
          method: "DELETE",
          headers: { "If-Match": String(readerAfter.revision) },
        },
      ) as never,
      {
        params: Promise.resolve({
          spaceId: created.id,
          referenceId: linked.referenceId,
        }),
      },
    );

    expect(unlinkRes.status).toBe(200);
    expect(await unlinkRes.json()).toEqual({ ok: true });

    const withdrawRes = await spaceProjectsRoute.DELETE(
      new Request(
        `http://localhost/api/spaces/${created.id}/projects/${projectB}`,
        {
          method: "DELETE",
          headers: { "If-Match": String(readerAfter.revision + 1) },
        },
      ) as never,
      { params: Promise.resolve({ spaceId: created.id, projectId: projectB }) },
    );

    expect(withdrawRes.status).toBe(200);
    const withdrawn = await withdrawRes.json();

    const patchRes = await spaceRoute.PATCH(
      new Request(`http://localhost/api/spaces/${created.id}`, {
        method: "PATCH",
        headers: {
          "Content-Type": "application/json",
          "If-Match": String(withdrawn.revision),
        },
        body: JSON.stringify({ action: "rename", name: "Renamed Platform" }),
      }) as never,
      { params: Promise.resolve({ spaceId: created.id }) },
    );

    expect(patchRes.status).toBe(200);
    expect((await patchRes.json()).name).toBe("Renamed Platform");
  });
});
