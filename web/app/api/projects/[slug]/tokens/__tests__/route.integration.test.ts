import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schemaModule from "@/lib/db/schema";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;

const sessionRef: { value: unknown } = { value: null };

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => sessionRef.value),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

beforeAll(async () => {
  testDatabase = await startMainPostgresTestDb({
    databaseName: "tokens_route_test",
  });

  db = testDatabase.db;
}, 180_000);

afterAll(async () => {
  await testDatabase?.stop();
});

let POST: typeof import("@/app/api/projects/[slug]/tokens/route").POST;
let GET: typeof import("@/app/api/projects/[slug]/tokens/route").GET;
let DELETE_handler: typeof import("@/app/api/projects/[slug]/tokens/[tokenId]/route").DELETE;
let PATCH_handler: typeof import("@/app/api/projects/[slug]/tokens/[tokenId]/route").PATCH;

beforeAll(async () => {
  const routeModule = await import("@/app/api/projects/[slug]/tokens/route");
  const tokenIdRouteModule =
    await import("@/app/api/projects/[slug]/tokens/[tokenId]/route");

  POST = routeModule.POST;
  GET = routeModule.GET;
  DELETE_handler = tokenIdRouteModule.DELETE;
  PATCH_handler = tokenIdRouteModule.PATCH;
});

function patchRequest(slug: string, tokenId: string, body: unknown) {
  return new NextRequest(
    `http://localhost/api/projects/${slug}/tokens/${tokenId}`,
    {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    },
  );
}

async function seedProject(slug: string) {
  const projectId = randomUUID();
  const adminId = randomUUID();
  const memberId = randomUUID();

  await db.insert(schema.projects).values({
    taskKey: `T${crypto.randomUUID().slice(0, 8)}`.toUpperCase(),
    id: projectId,
    slug,
    name: `Project ${slug}`,
    repoPath: `/tmp/${slug}`,
    maisterYamlPath: `/tmp/${slug}/maister.yaml`,
  });

  await db.insert(schema.users).values([
    {
      id: adminId,
      name: `Admin ${slug}`,
      email: `admin-${slug}@example.com`,
      role: "admin",
      accountStatus: "active",
      passwordHash: "x",
    },
    {
      id: memberId,
      name: `Member ${slug}`,
      email: `member-${slug}@example.com`,
      role: "member",
      accountStatus: "active",
      passwordHash: "x",
    },
  ]);

  await db.insert(schema.projectMembers).values([
    { projectId, userId: adminId, role: "admin" },
    { projectId, userId: memberId, role: "member" },
  ]);

  return { projectId, adminId, memberId };
}

function asAdminSession(userId: string) {
  sessionRef.value = { user: { id: userId } };
}

function asMemberSession(userId: string) {
  sessionRef.value = { user: { id: userId } };
}

function clearSession() {
  sessionRef.value = null;
}

function makeRequest(body?: unknown): NextRequest {
  return new NextRequest("http://localhost/api/projects/test/tokens", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

describe("POST /api/projects/[slug]/tokens", () => {
  it("IT-EXTI-07 checks S and U grants on create and against the locked token on edit", async () => {
    const slug = `token-grants-${randomUUID().slice(0, 8)}`;
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);
    const media = "application/vnd.maister.assistant-token.v1+json";
    const create = (kind: "user" | "project", scopes?: string[]) => {
      const request = makeRequest({ name: "Integration", kind, scopes });

      request.headers.set(
        "origin",
        new URL(process.env.AUTH_URL || request.url).origin,
      );
      request.headers.set("content-type", media);

      return POST(request, { params: Promise.resolve({ slug }) });
    };

    for (const kind of ["user", "project"] as const) {
      for (const scopes of [
        undefined,
        [],
        ["*"],
        ["hitl:respond:human"],
        ["librarian:cards"],
        ["evaluations:context:read"],
        ["agent_memory:propose"],
        ["notifications:subscriptions"],
      ])
        expect((await create(kind, scopes)).status).toBe(422);
      const allowed = kind === "project" ? "waits:signal" : "runs:message";
      const denied = kind === "user" ? "waits:signal" : "runs:message";

      expect((await create(kind, [denied])).status).toBe(422);
      const created = await create(kind, [allowed]);

      expect(created.status).toBe(201);
      const token = await created.json();
      const patch = (input: Record<string, unknown>) => {
        const req = patchRequest(slug, token.id, input);

        req.headers.set(
          "origin",
          new URL(process.env.AUTH_URL || req.url).origin,
        );
        req.headers.set("content-type", media);

        return PATCH_handler(req, {
          params: Promise.resolve({ slug, tokenId: token.id }),
        });
      };

      expect((await patch({ scopes: [denied] })).status).toBe(422);
      expect((await patch({ scopes: [] })).status).toBe(422);
      const renamed = await patch({ name: "Renamed" });

      expect(renamed.status).toBe(200);
      expect(await renamed.json()).toMatchObject({ scopes: [allowed] });
    }
    clearSession();
  });
  it("admin → 201 with plaintext token exactly once and matching prefix", async () => {
    const { slug } = { slug: `tok-post-${randomUUID().slice(0, 8)}` };
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    const req = makeRequest({ name: "CI Token", scopes: ["tasks:read"] });
    const res = await POST(req, {
      params: Promise.resolve({ slug }),
    });

    expect(res.status).toBe(201);

    const body = await res.json();

    expect(body).toHaveProperty("token");
    expect(body).toHaveProperty("prefix");
    expect(typeof body.token).toBe("string");
    expect(body.token).toMatch(/^mai_/);
    expect(body.prefix).toBe(body.token.slice(0, 12));
    expect(body).toHaveProperty("id");
    expect(body).toHaveProperty("name", "CI Token");

    clearSession();
  });

  it("admin can create a user-owned scoped token and list metadata without secret", async () => {
    const { slug } = { slug: `tok-user-${randomUUID().slice(0, 8)}` };
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    const createReq = makeRequest({
      name: "Personal webhook",
      kind: "user",
      scopes: ["tasks:create"],
    });
    const createRes = await POST(createReq, {
      params: Promise.resolve({ slug }),
    });

    expect(createRes.status).toBe(201);

    const created = await createRes.json();

    expect(created).toMatchObject({
      name: "Personal webhook",
      kind: "user",
      ownerUserId: adminId,
      ownerLabel: `Admin ${slug}`,
      scopes: ["tasks:create"],
    });
    expect(created.token).toMatch(/^mai_/);

    const listReq = new NextRequest(
      `http://localhost/api/projects/${slug}/tokens`,
      { method: "GET" },
    );
    const listRes = await GET(listReq, {
      params: Promise.resolve({ slug }),
    });

    expect(listRes.status).toBe(200);

    const body = await listRes.json();
    const listed = body.tokens.find((item: any) => item.id === created.id);

    expect(listed).toMatchObject({
      kind: "user",
      ownerUserId: adminId,
      ownerLabel: `Admin ${slug}`,
      scopes: ["tasks:create"],
    });
    expect(listed).not.toHaveProperty("token");
    expect(listed).not.toHaveProperty("token_hash");

    clearSession();
  });

  it("member → 403 (editSettings requires admin)", async () => {
    const { slug } = { slug: `tok-member-${randomUUID().slice(0, 8)}` };
    const { memberId } = await seedProject(slug);

    asMemberSession(memberId);

    const req = makeRequest({ name: "CI Token", scopes: ["tasks:read"] });
    const res = await POST(req, {
      params: Promise.resolve({ slug }),
    });

    expect(res.status).toBe(403);

    clearSession();
  });
});

describe("GET /api/projects/[slug]/tokens", () => {
  it("returns 200 with token list, no hash or secret", async () => {
    const { slug } = { slug: `tok-get-${randomUUID().slice(0, 8)}` };
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    // Create a token first
    const createReq = makeRequest({
      name: "List Token",
      scopes: ["tasks:read"],
    });

    await POST(createReq, { params: Promise.resolve({ slug }) });

    const listReq = new NextRequest(
      `http://localhost/api/projects/${slug}/tokens`,
      { method: "GET" },
    );
    const res = await GET(listReq, {
      params: Promise.resolve({ slug }),
    });

    expect(res.status).toBe(200);

    const body = await res.json();

    expect(Array.isArray(body.tokens)).toBe(true);
    expect(body.tokens.length).toBeGreaterThanOrEqual(1);

    for (const item of body.tokens) {
      expect(item).not.toHaveProperty("token");
      expect(item).not.toHaveProperty("token_hash");
      expect((item as any).token).toBeUndefined();
      expect((item as any).token_hash).toBeUndefined();
    }

    clearSession();
  });
});

describe("DELETE /api/projects/[slug]/tokens/[tokenId]", () => {
  it("revoke own token → 204", async () => {
    const { slug } = { slug: `tok-del-${randomUUID().slice(0, 8)}` };
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    const createRes = await POST(
      makeRequest({ name: "Delete Me", scopes: ["tasks:read"] }),
      {
        params: Promise.resolve({ slug }),
      },
    );
    const { id: tokenId } = await createRes.json();

    const delReq = new NextRequest(
      `http://localhost/api/projects/${slug}/tokens/${tokenId}`,
      { method: "DELETE" },
    );
    const res = await DELETE_handler(delReq, {
      params: Promise.resolve({ slug, tokenId }),
    });

    expect(res.status).toBe(204);

    clearSession();
  });

  it("cross-project tokenId → 404 (existence-hide)", async () => {
    const { slug: slug1 } = { slug: `tok-cross1-${randomUUID().slice(0, 8)}` };
    const { slug: slug2 } = { slug: `tok-cross2-${randomUUID().slice(0, 8)}` };
    const { adminId: adminId1 } = await seedProject(slug1);
    const { adminId: adminId2 } = await seedProject(slug2);

    // Create a token in project 1
    asAdminSession(adminId1);
    const createRes = await POST(
      makeRequest({ name: "Project 1 Token", scopes: ["tasks:read"] }),
      {
        params: Promise.resolve({ slug: slug1 }),
      },
    );
    const { id: tokenId } = await createRes.json();

    // Try to delete it from project 2
    asAdminSession(adminId2);
    const delReq = new NextRequest(
      `http://localhost/api/projects/${slug2}/tokens/${tokenId}`,
      { method: "DELETE" },
    );
    const res = await DELETE_handler(delReq, {
      params: Promise.resolve({ slug: slug2, tokenId }),
    });

    expect(res.status).toBe(404);

    clearSession();
  });

  it("non-admin member → 403", async () => {
    const { slug } = { slug: `tok-authz-${randomUUID().slice(0, 8)}` };
    const { adminId, memberId } = await seedProject(slug);

    // Admin creates a token
    asAdminSession(adminId);
    const createRes = await POST(
      makeRequest({ name: "Auth Test Token", scopes: ["tasks:read"] }),
      {
        params: Promise.resolve({ slug }),
      },
    );
    const { id: tokenId } = await createRes.json();

    // Member tries to delete
    asMemberSession(memberId);
    const delReq = new NextRequest(
      `http://localhost/api/projects/${slug}/tokens/${tokenId}`,
      { method: "DELETE" },
    );
    const res = await DELETE_handler(delReq, {
      params: Promise.resolve({ slug, tokenId }),
    });

    expect(res.status).toBe(403);

    clearSession();
  });
});

// ADR-168. Route tests assert the HTTP contract only — status, body shape, and
// the authorization gate. The semantics behind them (diffing, the ledger, the
// CAS, the managed-token predicate) are owned at the service layer in
// lib/tokens/__tests__/update.integration.test.ts and are NOT re-asserted here.
describe("PATCH /api/projects/[slug]/tokens/[tokenId]", () => {
  it("I15: an admin widens a project token and the scope is present afterwards", async () => {
    const slug = `tok-patch-${randomUUID().slice(0, 8)}`;
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    const created = await (
      await POST(makeRequest({ name: "CI", scopes: ["tasks:read"] }), {
        params: Promise.resolve({ slug }),
      })
    ).json();

    const res = await PATCH_handler(
      patchRequest(slug, created.id, {
        scopes: ["tasks:read", "flows:read", "runners:read"],
      }),
      { params: Promise.resolve({ slug, tokenId: created.id }) },
    );

    expect(res.status).toBe(200);

    const body = await res.json();

    expect(body.scopes).toContain("flows:read");
    expect(body.scopes).toContain("runners:read");
    expect(body).not.toHaveProperty("token");

    clearSession();
  });

  it("I17: a non-admin project member is refused 403", async () => {
    const slug = `tok-patch-member-${randomUUID().slice(0, 8)}`;
    const { adminId, memberId } = await seedProject(slug);

    asAdminSession(adminId);

    const created = await (
      await POST(makeRequest({ name: "CI", scopes: ["tasks:read"] }), {
        params: Promise.resolve({ slug }),
      })
    ).json();

    asMemberSession(memberId);

    const res = await PATCH_handler(
      patchRequest(slug, created.id, { scopes: ["runs:read"] }),
      { params: Promise.resolve({ slug, tokenId: created.id }) },
    );

    expect(res.status).toBe(403);

    clearSession();
  });

  it("I22: a body with no field present is refused 422", async () => {
    const slug = `tok-patch-empty-${randomUUID().slice(0, 8)}`;
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    const created = await (
      await POST(makeRequest({ name: "CI", scopes: ["tasks:read"] }), {
        params: Promise.resolve({ slug }),
      })
    ).json();

    const res = await PATCH_handler(patchRequest(slug, created.id, {}), {
      params: Promise.resolve({ slug, tokenId: created.id }),
    });

    expect(res.status).toBe(422);
    expect((await res.json()).code).toBe("CONFIG");

    clearSession();
  });

  it("I11: a reserved run-bound name is refused 422 on PATCH and on POST", async () => {
    const slug = `tok-reserved-${randomUUID().slice(0, 8)}`;
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    const created = await (
      await POST(makeRequest({ name: "CI", scopes: ["tasks:read"] }), {
        params: Promise.resolve({ slug }),
      })
    ).json();

    const patched = await PATCH_handler(
      patchRequest(slug, created.id, {
        name: `orchestrator-run:${randomUUID()}`,
      }),
      { params: Promise.resolve({ slug, tokenId: created.id }) },
    );

    expect(patched.status).toBe(422);
    expect((await patched.json()).code).toBe("CONFIG");

    const posted = await POST(
      makeRequest({ name: `agent-run:${randomUUID()}` }),
      { params: Promise.resolve({ slug }) },
    );

    expect(posted.status).toBe(422);
    expect((await posted.json()).code).toBe("CONFIG");

    clearSession();
  });
});

// The service-level revoke test supplies an actor explicitly, so it cannot see
// whether the ROUTE passes one. It did not: the parameter was optional and both
// DELETE routes kept their old call shape, recording every UI revocation as
// `system`. Asserted here, at the seam where the session user actually exists.
describe("DELETE /api/projects/[slug]/tokens/[tokenId] — revoke attribution", () => {
  it("records the acting admin on the lifecycle row, not system", async () => {
    const slug = `tok-revoke-actor-${randomUUID().slice(0, 8)}`;
    const { adminId } = await seedProject(slug);

    asAdminSession(adminId);

    const created = await (
      await POST(makeRequest({ name: "CI", scopes: ["tasks:read"] }), {
        params: Promise.resolve({ slug }),
      })
    ).json();

    const res = await DELETE_handler(
      new NextRequest(
        `http://localhost/api/projects/${slug}/tokens/${created.id}`,
        { method: "DELETE" },
      ),
      { params: Promise.resolve({ slug, tokenId: created.id }) },
    );

    expect(res.status).toBe(204);

    const rows = await db
      .select()
      .from(schema.tokenLifecycleEvents)
      .where(eq(schema.tokenLifecycleEvents.token_id, created.id));
    const revoked = rows.filter((r: any) => r.event === "revoked");

    expect(revoked).toHaveLength(1);
    expect(revoked[0].actor_user_id).toBe(adminId);
    expect(revoked[0].actor_label).toBe(`user:${adminId}`);

    clearSession();
  });
});
