import type { SessionUser } from "@/lib/authz";
import type { GlobalRole } from "@/lib/db/schema";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

import { MaisterError } from "@/lib/errors";
import { resetAuthConfigCache } from "@/lib/auth/config";
import { users } from "@/lib/db/schema";
import {
  activePrincipal,
  insertActivePrincipal,
} from "@/test-support/active-principal";
import { seedProjectRow } from "@/test-support/execution-host-seed";
import { startIsolationDatabaseCase } from "@/test-support/isolation-case";
import {
  startMainPostgresTestDbTemplate,
  type PostgresTestDbTemplate,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const actor = vi.hoisted((): SessionUser => ({
  id: "isolation-admin",
  role: "admin",
  accountStatus: "active",
  mustChangePassword: false,
}));
const sessionRef = vi.hoisted((): { userId: string | null } => ({
  userId: actor.id,
}));
const requireAdmin = vi.hoisted(() =>
  vi.fn(async (_minRole: GlobalRole) => actor),
);

vi.mock("@/auth", () => ({
  auth: vi.fn(async () =>
    sessionRef.userId ? { user: { id: sessionRef.userId } } : null,
  ),
  signIn: vi.fn(),
  signOut: vi.fn(),
  handlers: {},
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
vi.mock("@/lib/authz", async (load) => ({
  ...(await load<typeof import("@/lib/authz")>()),
  requireGlobalRole: requireAdmin,
  requireActiveSession: async () => actor,
  requireProjectAction: async () => actor,
}));

let template: PostgresTestDbTemplate;
let database: StartedPostgresTestDb;
const origin = "http://localhost:3999";

function edit(body: unknown, source: string | null = origin): NextRequest {
  return new NextRequest(`${origin}/api/admin/execution-isolation`, {
    method: "PATCH",
    headers: {
      "content-type": "application/json",
      ...(source === null ? {} : { origin: source }),
    },
    body: JSON.stringify(body),
  });
}

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  template = await startMainPostgresTestDbTemplate({
    databaseName: "isolation_settings",
    poolMax: 4,
  });
}, 120_000);

beforeEach(async () => {
  const current = await startIsolationDatabaseCase(template);

  database = current.database;
  await database.db.insert(users).values(
    activePrincipal({
      id: actor.id,
      name: "Isolation administrator",
      email: "isolation@example.test",
      role: "admin",
    }),
  );
});

afterAll(async () => {
  vi.unstubAllEnvs();
  await template?.stop();
});

describe("IT-EDGE-ISO-14 isolation settings", () => {
  it("denies non-admin roles (403) and inactive accounts (403) via real requireGlobalRole on GET and PATCH without reading body or mutating settings", async () => {
    const actualAuthz =
      await vi.importActual<typeof import("@/lib/authz")>("@/lib/authz");
    const { GET, PATCH } = await import("../route");
    const { id: memberId } = await insertActivePrincipal(database.db, {
      role: "member",
    });
    const { id: viewerId } = await insertActivePrincipal(database.db, {
      role: "viewer",
    });
    const disabledId = randomUUID();

    await database.db.insert(users).values({
      id: disabledId,
      email: "disabled-admin@example.test",
      role: "admin",
      accountStatus: "disabled",
      mustChangePassword: false,
    });
    const prevSession = sessionRef.userId;

    requireAdmin.mockImplementation((minRole: GlobalRole) =>
      actualAuthz.requireGlobalRole(minRole),
    );
    try {
      for (const userId of [memberId, viewerId, disabledId]) {
        sessionRef.userId = userId;
        const getRes = await GET();

        expect(getRes.status).toBe(403);
        expect(await getRes.json()).toMatchObject({
          code: userId === disabledId ? "ACCOUNT_INACTIVE" : "UNAUTHORIZED",
        });

        const patchReq = edit({
          expectedRevision: 0,
          value: { network: "none" },
        });
        const patchRes = await PATCH(patchReq);

        expect(patchRes.status).toBe(403);
        expect(patchReq.bodyUsed).toBe(false);
        expect(await patchRes.json()).toMatchObject({
          code: userId === disabledId ? "ACCOUNT_INACTIVE" : "UNAUTHORIZED",
        });
      }

      sessionRef.userId = null;
      const anonGet = await GET();

      expect(anonGet.status).toBe(401);
    } finally {
      sessionRef.userId = prevSession;
      requireAdmin.mockImplementation(async () => actor);
    }

    const verifyUnchanged = await GET();

    expect(verifyUnchanged.status).toBe(200);
    expect(await verifyUnchanged.json()).toEqual({
      version: 1,
      revision: 0,
      value: null,
    });
  });

  it("authorizes before reading and refuses invalid or unqualified settings without changing the ceiling", async () => {
    const { GET, PATCH } = await import("../route");
    const foreign = edit({ bad: true }, "https://foreign.example");
    const anonymous = edit({ bad: true });

    requireAdmin.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "private session context", {
        details: { reason: "private_reason", raw: "private data" },
      }),
    );
    const refused = await PATCH(anonymous);

    expect(refused.status).toBe(401);
    expect(anonymous.bodyUsed).toBe(false);
    expect(await refused.json()).toEqual({
      code: "UNAUTHENTICATED",
      message: "Sign in required",
    });
    requireAdmin.mockRejectedValueOnce(
      new MaisterError("CONFIG", "private error", {
        details: { reason: "isolation_settings_invalid", raw: "private data" },
      }),
    );
    expect(await (await GET()).json()).toEqual({
      code: "CONFIG",
      message: "Invalid execution isolation settings",
      details: { reason: "isolation_settings_invalid" },
    });

    expect((await PATCH(foreign)).status).toBe(403);
    expect(foreign.bodyUsed).toBe(false);
    for (const value of [
      { network: "none", serviceIds: ["svc"] },
      { rawRoot: "/private" },
      { toolIds: ["x".repeat(33000)] },
    ]) {
      const result = await PATCH(edit({ expectedRevision: 0, value }));

      expect(result.status).toBe(422);
      expect(await result.json()).toMatchObject({
        details: { reason: "isolation_settings_invalid" },
      });
    }
    const denied = await PATCH(
      edit({ expectedRevision: 0, value: { required: true } }),
    );

    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({
      details: { reason: "isolation_settings_unavailable" },
    });
    const current = await GET();

    expect(current.headers.get("cache-control")).toContain("no-store");
    expect(await current.json()).toEqual({
      version: 1,
      revision: 0,
      value: null,
    });
  });

  it("keeps malformed JSON and unknown fields out of every settings response", async () => {
    const platform = await import("../route");
    const runners = await import("@/app/api/admin/acp-runners/route");
    const runner = await import("@/app/api/admin/acp-runners/[runnerId]/route");
    const project = await import("@/app/api/projects/[slug]/settings/route");
    const { slug } = await seedProjectRow(database.db, { id: randomUUID() });
    const routes = [
      ["PATCH", platform.PATCH],
      ["POST", runners.POST],
      [
        "PATCH",
        (req: NextRequest) =>
          runner.PATCH(req, {
            params: Promise.resolve({ runnerId: "fixture" }),
          }),
      ],
      [
        "PATCH",
        (req: NextRequest) =>
          project.PATCH(req, { params: Promise.resolve({ slug }) }),
      ],
    ] as const;

    for (const body of ["PRIVATE", '{"isolation":{},"PRIVATE":true}']) {
      for (const [method, dispatch] of routes) {
        const req = new NextRequest(origin, {
          method,
          headers: { "content-type": "application/json", origin },
          body,
        });
        const result = await dispatch(req);

        expect(result.status).toBe(422);
        expect(await result.json()).toEqual(
          dispatch === platform.PATCH
            ? {
                code: "CONFIG",
                message: "Invalid execution isolation settings",
                details: { reason: "isolation_settings_invalid" },
              }
            : { code: "CONFIG", message: "Invalid settings request" },
        );
      }
    }
  });

  it("serializes two independent edits and preserves the clear tombstone across an equal re-set", async () => {
    const { GET, PATCH } = await import("../route");
    const value = { network: "none", toolIds: [] };
    // Hold the row both writers re-authorize against. Observe two actual
    // PostgreSQL backends waiting before letting either edit proceed.
    const blocker = await database.pool.connect();
    const pending: Promise<Response>[] = [];

    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM users WHERE id=$1 FOR UPDATE", [
        actor.id,
      ]);
      for (const proposal of [value, { workspace: "none" }])
        pending.push(PATCH(edit({ expectedRevision: 0, value: proposal })));
      await expect
        .poll(
          async () => {
            const { rows } = await database.pool.query(
              `SELECT pid FROM pg_stat_activity
            WHERE datname = current_database() AND wait_event_type = 'Lock'
              AND query ILIKE '%from "users"%for share%'`,
            );

            return rows.length;
          },
          { timeout: 5_000 },
        )
        .toBe(2);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await Promise.allSettled(pending);
    }
    const results = await Promise.all(pending);

    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    const winner = await (results[0].ok ? results[0] : results[1]).json();
    const loser = await (results[0].ok ? results[1] : results[0]).json();

    expect(loser).toMatchObject({
      code: "CONFLICT",
      details: { reason: "isolation_settings_revision_changed" },
    });

    expect(winner).toEqual({
      version: 1,
      revision: 1,
      value: results[0].ok ? value : { workspace: "none" },
    });
    expect(await (await GET()).json()).toEqual(winner);
    expect(
      await (await PATCH(edit({ expectedRevision: 1, value: null }))).json(),
    ).toEqual({ version: 1, revision: 2, value: null });
    expect(
      await (
        await PATCH(edit({ expectedRevision: 2, value: winner.value }))
      ).json(),
    ).toEqual({ ...winner, revision: 3 });
    expect(
      (await PATCH(edit({ expectedRevision: 1, value: null }))).status,
    ).toBe(409);
    const { rows: edits } = await database.pool.query(
      `SELECT revision::int, cleared FROM execution_isolation_setting_edits
        WHERE scope='platform' AND owner_id='singleton' AND actor_user_id=$1 ORDER BY id`,
      [actor.id],
    );

    expect(edits).toEqual([
      { revision: 1, cleared: false },
      { revision: 2, cleared: true },
      { revision: 3, cleared: false },
    ]);
  });

  it("serializes competing project revisions and records only the winning edit", async () => {
    const { PATCH } = await import("@/app/api/projects/[slug]/settings/route");
    const { id, slug } = await seedProjectRow(database.db, { id: randomUUID() });
    const proposals = [{ mcpIds: [] }, { mcpIds: ["maister"] }];
    const blocker = await database.pool.connect();
    const pending: Promise<Response>[] = [];

    // SHARE permits both grants but blocks UPDATE. A SHARE → UPDATE upgrade
    // deadlocks here if both editors acquire a weak project lock first.
    try {
      await blocker.query("BEGIN");
      await blocker.query("SELECT id FROM projects WHERE id=$1 FOR SHARE", [id]);
      for (const value of proposals)
        pending.push(
          PATCH(edit({ isolation: { expectedRevision: 0, value } }), {
            params: Promise.resolve({ slug }),
          }),
        );
      await expect
        .poll(
          async () => {
            const { rows } = await database.pool.query(
              `SELECT pid FROM pg_stat_activity
               WHERE datname = current_database() AND wait_event_type = 'Lock'
                 AND query ILIKE '%projects%for%update%'`,
            );

            return rows.length;
          },
          { timeout: 5_000 },
        )
        .toBe(2);
    } finally {
      await blocker.query("ROLLBACK");
      blocker.release();
      await Promise.allSettled(pending);
    }
    const results = await Promise.all(pending);

    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(await (results[0].ok ? results[1] : results[0]).json()).toMatchObject({
      code: "CONFLICT",
      details: { reason: "isolation_settings_revision_changed" },
    });
    const { rows } = await database.pool.query(
      `SELECT p.isolation_revision::int, p.isolation_policy, e.revision::int
       FROM projects p JOIN execution_isolation_setting_edits e ON e.owner_id=p.id
       WHERE p.id=$1 AND e.scope='project'`, [id],
    );

    expect(rows).toEqual([{
      isolation_revision: 1,
      isolation_policy: results[0].ok ? proposals[0] : proposals[1],
      revision: 1,
    }]);
  });

  it("rechecks password rotation under lock when local login resumes after SSO-only mode", async () => {
    const platform = await import("../route");
    const project = await import("@/app/api/projects/[slug]/settings/route");
    const { slug } = await seedProjectRow(database.db, { id: randomUUID() });
    const params = { params: Promise.resolve({ slug }) };
    const writeBoth = async (expectedRevision: number) => {
      const isolation = { expectedRevision, value: { network: "none" } };
      const platformResponse = await platform.PATCH(edit(isolation));
      const projectResponse = await project.PATCH(edit({ isolation }), params);

      return [platformResponse.status, projectResponse.status];
    };

    await database.pool.query(
      "UPDATE users SET must_change_password=true, password_hash='local' WHERE id=$1",
      [actor.id],
    );
    vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "false");
    vi.stubEnv("MAISTER_OIDC_ISSUER", "https://idp.example.test/realms/maister");
    vi.stubEnv("MAISTER_OIDC_CLIENT_ID", "client");
    vi.stubEnv("MAISTER_OIDC_CLIENT_SECRET", "test-secret");
    resetAuthConfigCache();
    try {
      expect(await writeBoth(0)).toEqual([200, 200]);
      vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
      resetAuthConfigCache();
      expect(await writeBoth(1)).toEqual([403, 403]);
      await database.pool.query(
        "UPDATE users SET password_hash=NULL WHERE id=$1",
        [actor.id],
      );
      expect(await writeBoth(1)).toEqual([200, 200]);
    } finally {
      vi.unstubAllEnvs();
      vi.stubEnv("AUTH_URL", origin);
      resetAuthConfigCache();
    }
  });

  it("rechecks the editor inside the write and rolls back unrelated project fields on stale or revoked edits", async () => {
    const { PATCH } = await import("@/app/api/projects/[slug]/settings/route");
    const { id, slug } = await seedProjectRow(database.db, {
      id: randomUUID(),
    });
    const params = { params: Promise.resolve({ slug }) };
    const isolation = { expectedRevision: 0, value: { mcpIds: [] } };
    const invalid = await PATCH(
      edit({ isolation, runnerId: "PRIVATE" }),
      params,
    );

    expect(invalid.status).toBe(409);
    expect(await invalid.json()).toEqual({
      code: "PRECONDITION",
      message: "Settings precondition failed",
    });
    const saved = await PATCH(edit({ isolation }), params);

    expect(saved.status).toBe(200);
    expect(await saved.json()).toMatchObject({
      isolation: { version: 1, revision: 1, value: isolation.value },
    });
    expect(
      (await PATCH(edit({ isolation, syncStrategyDefault: "merge" }), params))
        .status,
    ).toBe(409);
    const { getProjectBySlug } = await import("@/lib/queries/project");
    const { isolationState } =
      await import("@/lib/execution-isolation/settings");
    const project = await getProjectBySlug(slug);

    expect(project && isolationState(project)).toEqual({
      version: 1,
      revision: 1,
      value: isolation.value,
    });
    await database.pool.query("UPDATE users SET role='viewer' WHERE id=$1", [
      actor.id,
    ]);
    const refused = await PATCH(
      edit({
        isolation: { expectedRevision: 1, value: null },
        syncStrategyDefault: "merge",
      }),
      params,
    );

    expect(refused.status).toBe(403);
    const { rows } = await database.pool.query(
      "SELECT isolation_revision, isolation_policy, sync_strategy_default FROM projects WHERE id=$1",
      [id],
    );

    expect(rows).toEqual([
      {
        isolation_revision: "1",
        isolation_policy: isolation.value,
        sync_strategy_default: "rebase",
      },
    ]);
  });

  it("requires the interactive origin for aggregate auto-promotion and isolation set and clear", async () => {
    const { PATCH } = await import("@/app/api/projects/[slug]/settings/route");
    const { id, slug } = await seedProjectRow(database.db, {
      id: randomUUID(),
    });
    const params = { params: Promise.resolve({ slug }) };
    const autoPromotion = {
      enabled: true,
      lanes: [
        { class: "docs", enabled: true, mode: "pull_request", delayMinutes: 0 },
      ],
    };
    expect((await PATCH(edit({ autoPromotion }, null), params)).status).toBe(403);
    const response = await PATCH(edit({ autoPromotion }), params);

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ ok: true, autoPromotion });
    const value = { network: "none" };
    const isolation = { expectedRevision: 0, value };

    expect((await PATCH(edit({ isolation }, null), params)).status).toBe(403);
    expect((await PATCH(edit({ isolation }), params)).status).toBe(200);
    const clear = {
      isolation: { expectedRevision: 1, value: null },
      syncStrategyDefault: "merge",
    };

    for (const source of [null, "https://foreign.example"]) {
      expect((await PATCH(edit(clear, source), params)).status).toBe(403);
    }
    const { rows } = await database.pool.query(
      "SELECT isolation_revision, isolation_policy, sync_strategy_default FROM projects WHERE id=$1",
      [id],
    );

    expect(rows).toEqual([
      {
        isolation_revision: "1",
        isolation_policy: value,
        sync_strategy_default: "rebase",
      },
    ]);
    const cleared = await PATCH(edit(clear), params);

    expect(cleared.status).toBe(200);
    expect(await cleared.json()).toMatchObject({
      isolation: { version: 1, revision: 2, value: null },
    });
  });
});
