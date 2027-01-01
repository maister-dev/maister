// Two-racer concurrency contract for POST /api/admin/acp-runners against a real
// testcontainer postgres. Proves the id-conflict path is race-safe: two
// simultaneous creates with the same id MUST resolve to exactly one 201 + one
// 409 (the typed CONFLICT) and NEVER a raw 23505 -> 500. A fake-DB unit test
// cannot exercise this — the unique constraint is the only race arbiter.
// Docker-only (skipped where the daemon is absent), like the other
// *.integration.test.ts suites.
import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";
import { type NodePgDatabase } from "drizzle-orm/node-postgres";
import { type NextRequest } from "next/server";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

import * as schemaModule from "@/lib/db/schema";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

const schema = schemaModule as unknown as Record<string, any>;
const { platformAcpRunners } = schema;

// Keep the first check successful after demotion so only the real
// transaction-time authority check can reject a stale admin grant.
vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireGlobalRole: vi.fn(async () => ({
    id: "runner-admin",
    role: "admin",
    mustChangePassword: false,
  })),
}));

// No live supervisor in the test; readiness is derived from null diagnostics.
vi.mock("@/lib/supervisor-client", () => ({
  checkSupervisorDiagnostics: vi.fn(async () => ({ kind: "unavailable" })),
}));

// The route's getDb() must resolve to the test pool (graph route pattern).
// Letting the real client module build its own pool via DB_URL leaks it: it is
// never ended, and container.stop() then kills its still-idle clients →
// unhandled 57P01 "terminating connection due to administrator command".
vi.mock("@/lib/db/client", () => ({ getDb: () => db }));

let testDatabase: StartedPostgresTestDb;
let db: NodePgDatabase;
const origin = "http://localhost:3999";
let routes: typeof import("../route");
let runner: typeof import("../[runnerId]/route");

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  testDatabase = await startMainPostgresTestDb({
    databaseName: "acp_runner_race_test",
  });
  db = testDatabase.db;
  await declareCurrentTestDatabaseWriter(testDatabase);
  await testDatabase.pool.query(
    "INSERT INTO users (id,email,role,account_status) VALUES ('runner-admin','runner-admin@example.test','admin','active')",
  );
  routes = await import("../route");
  runner = await import("../[runnerId]/route");
}, 120_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await testDatabase?.stop();
});

function mutation(
  body: unknown,
  runnerId?: string,
  source: string | null = origin,
): NextRequest {
  return new Request(
    `${origin}/api/admin/acp-runners${runnerId ? "/" + runnerId : ""}`,
    {
      method: runnerId ? "PATCH" : "POST",
      headers: {
        "content-type": "application/json",
        ...(source === null ? {} : { origin: source }),
      },
      body: JSON.stringify(body),
    },
  ) as unknown as NextRequest;
}

describe("POST /api/admin/acp-runners — concurrency (real postgres)", () => {
  it("two concurrent creates of the same id resolve to exactly one 201 + one 409, never 500", async () => {
    const body = {
      id: `race-${randomUUID().slice(0, 8)}`,
      adapter: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic" },
    };

    const [r1, r2] = await Promise.all([
      routes.POST(mutation(body, undefined, null)),
      routes.POST(mutation(body, undefined, null)),
    ]);

    const statuses = [r1.status, r2.status].sort();

    expect(statuses).toEqual([201, 409]);
    // The loser must be the typed CONFLICT, not a raw unique-violation 500.
    const conflict = r1.status === 409 ? r1 : r2;
    const conflictBody = (await conflict.json()) as { code?: string };

    expect(conflictBody.code).toBe("CONFLICT");

    // Exactly one row persisted.
    const rows = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, body.id));

    expect(rows).toHaveLength(1);
  });

  it("runner isolation revisions serialize concurrent edits and protect unrelated runner fields", async () => {
    const id = `isolation-${randomUUID()}`;
    const params = { params: Promise.resolve({ runnerId: id }) };
    const patch = (body: unknown, source: string | null = origin) =>
      runner.PATCH(mutation(body, id, source), params);
    const read = async () => {
      const response = await routes.GET();

      expect(response.status).toBe(200);
      const { runners } = (await response.json()) as {
        runners: { id: string }[];
      };
      const row = runners.find((value) => value.id === id);

      expect(row).not.toHaveProperty("isolationPolicy");
      expect(row).not.toHaveProperty("isolationRevision");

      return row;
    };
    const value = { network: "none", toolIds: [] };
    const body = {
      id,
      adapter: "claude",
      model: "initial",
      provider: { kind: "anthropic" },
    };
    const proposal = { ...body, isolation: { expectedRevision: 0, value } };

    expect(
      (await routes.POST(mutation(proposal, undefined, null))).status,
    ).toBe(403);
    const created = await routes.POST(mutation(proposal));

    expect(created.status).toBe(201);
    expect((await routes.POST(mutation(proposal))).status).toBe(409);
    expect(await read()).toMatchObject({
      isolation: { version: 1, revision: 1, value },
    });
    expect((await patch({ model: "legacy" }, null)).status).toBe(403);
    expect((await patch({ model: "legacy" })).status).toBe(200);
    for (const source of [null, "https://foreign.example"]) {
      expect(
        (
          await patch(
            {
              model: "refused",
              isolation: { expectedRevision: 1, value: null },
            },
            source,
          )
        ).status,
      ).toBe(403);
    }
    expect(await read()).toMatchObject({
      model: "legacy",
      isolation: { revision: 1, value },
    });
    const results = await Promise.all(
      ["first", "second"].map((model) =>
        patch({ model, isolation: { expectedRevision: 1, value: null } }),
      ),
    );

    expect(results.map((res) => res.status).sort()).toEqual([200, 409]);
    expect(
      await results.find((res) => res.status === 409)!.json(),
    ).toMatchObject({
      details: { reason: "isolation_settings_revision_changed" },
    });
    const winner = {
      model: results[0].ok ? "first" : "second",
      isolation: { revision: 2, value: null },
    };

    expect(await read()).toMatchObject(winner);
    const denied = await patch({
      model: "refused",
      isolation: { expectedRevision: 2, value: { required: true } },
    });

    expect(denied.status).toBe(409);
    expect(await denied.json()).toMatchObject({
      details: { reason: "isolation_settings_unavailable" },
    });
    expect(await read()).toMatchObject(winner);
    const invalid = await patch({
      isolation: { expectedRevision: 2, value: { rawPath: "/tmp" } },
    });

    expect(invalid.status).toBe(422);
    expect(await invalid.json()).toMatchObject({
      details: { reason: "isolation_settings_invalid" },
    });
    expect(
      (await patch({ isolation: { expectedRevision: 2, value } })).status,
    ).toBe(200);
    expect(await read()).toMatchObject({ isolation: { revision: 3, value } });
    const { rows } = await testDatabase.pool.query(
      `SELECT revision, actor_user_id, cleared FROM execution_isolation_setting_edits
       WHERE scope = 'runner' AND owner_id = $1 ORDER BY id`,
      [id],
    );

    expect(rows).toEqual([
      { revision: "1", actor_user_id: "runner-admin", cleared: false },
      { revision: "2", actor_user_id: "runner-admin", cleared: true },
      { revision: "3", actor_user_id: "runner-admin", cleared: false },
    ]);
  });

  it("checks origin before validating isolation and rechecks admin authority before a runner write", async () => {
    const id = `revoked-${randomUUID()}`;
    const params = { params: Promise.resolve({ runnerId: id }) };
    const foreign = mutation(
      { isolation: { invalid: true } },
      id,
      "https://foreign.example",
    );

    expect((await runner.PATCH(foreign, params)).status).toBe(403);
    const body = {
      id,
      adapter: "claude",
      model: "initial",
      provider: { kind: "anthropic" },
      isolation: { expectedRevision: 0, value: { network: "none" } },
    };

    await testDatabase.pool.query(
      "UPDATE users SET role='viewer' WHERE id='runner-admin'",
    );
    try {
      expect((await routes.POST(mutation(body))).status).toBe(403);
    } finally {
      await testDatabase.pool.query(
        "UPDATE users SET role='admin' WHERE id='runner-admin'",
      );
    }
    expect(
      await db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, id)),
    ).toHaveLength(0);
  });

  it("rolls back runner creation when the audit identity exceeds its bound", async () => {
    const id = "r".repeat(257);
    const response = await routes.POST(
      mutation({
        id,
        adapter: "claude",
        model: "initial",
        provider: { kind: "anthropic" },
        isolation: { expectedRevision: 0, value: { network: "none" } },
      }),
    );

    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({
      details: { reason: "isolation_settings_invalid" },
    });
    expect(
      await db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, id)),
    ).toHaveLength(0);
  });

  it("F13: runner isolation revisions stay strictly monotonic across delete and recreate of the same runner ID", async () => {
    const deleteRequest = (id: string) =>
      new Request(`${origin}/api/admin/acp-runners/${id}`, {
        method: "DELETE",
        headers: { origin },
      }) as unknown as NextRequest;

    // Case A: Rev 0 -> Delete -> Recreate (no policy) -> stale PATCH with expectedRevision: 0 must fail 409
    const idA = `recreate-rev0-${randomUUID().slice(0, 8)}`;
    const paramsA = { params: Promise.resolve({ runnerId: idA }) };

    expect(
      (
        await routes.POST(
          mutation({
            id: idA,
            adapter: "claude",
            model: "v1",
            provider: { kind: "anthropic" },
          }),
        )
      ).status,
    ).toBe(201);
    const delA = await runner.DELETE(deleteRequest(idA), paramsA);

    expect(delA.status, await delA.clone().text()).toBe(204);
    expect(
      (
        await routes.POST(
          mutation({
            id: idA,
            adapter: "claude",
            model: "v2",
            provider: { kind: "anthropic" },
          }),
        )
      ).status,
    ).toBe(201);

    const [recreatedA] = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, idA));

    expect(recreatedA.isolationRevision).toBe(1n);

    const stalePatchA = await runner.PATCH(
      mutation(
        { isolation: { expectedRevision: 0, value: { network: "none" } } },
        idA,
      ),
      paramsA,
    );

    expect(stalePatchA.status).toBe(409);
    expect(await stalePatchA.json()).toMatchObject({
      details: { reason: "isolation_settings_revision_changed" },
    });

    // Case B: Rev 1 -> Delete -> Recreate with isolation -> stale clear PATCH (expectedRevision: 1) must fail 409
    const idB = `recreate-rev1-${randomUUID().slice(0, 8)}`;
    const paramsB = { params: Promise.resolve({ runnerId: idB }) };

    expect(
      (
        await routes.POST(
          mutation({
            id: idB,
            adapter: "claude",
            model: "v1",
            provider: { kind: "anthropic" },
            isolation: { expectedRevision: 0, value: { network: "none" } },
          }),
        )
      ).status,
    ).toBe(201);
    expect((await runner.DELETE(deleteRequest(idB), paramsB)).status).toBe(204);
    expect(
      (
        await routes.POST(
          mutation({
            id: idB,
            adapter: "claude",
            model: "v2",
            provider: { kind: "anthropic" },
            isolation: {
              expectedRevision: 0,
              value: { workspace: "repo_read", network: "none" },
            },
          }),
        )
      ).status,
    ).toBe(201);

    const [recreatedB] = await db
      .select()
      .from(platformAcpRunners)
      .where(eq(platformAcpRunners.id, idB));

    expect(recreatedB.isolationRevision).toBe(3n);

    const staleClearB = await runner.PATCH(
      mutation({ isolation: { expectedRevision: 1, value: null } }, idB),
      paramsB,
    );

    expect(staleClearB.status).toBe(409);
    expect(await staleClearB.json()).toMatchObject({
      details: { reason: "isolation_settings_revision_changed" },
    });

    const { rows: editRows } = await testDatabase.pool.query(
      `SELECT revision, cleared FROM execution_isolation_setting_edits
       WHERE scope = 'runner' AND owner_id = $1 ORDER BY id`,
      [idB],
    );

    expect(editRows).toEqual([
      { revision: "1", cleared: false },
      { revision: "3", cleared: false },
    ]);
  });
});
