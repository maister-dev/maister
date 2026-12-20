import type { Db } from "@/lib/execution-host/db";
import type { IssuedToken } from "@/lib/tokens/issue";
import type { StartedPostgresTestDb } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

import { GET } from "@/app/api/v1/ext/operations/[operationId]/route";
import { POST } from "@/app/api/v1/ext/operations/lookup/route";
import { createTaskInTransaction } from "@/lib/services/tasks";
import { issueOrchestratorRunToken } from "@/lib/agents/tokens";
import {
  claimExternalOperation,
  bindExternalOperation,
  expireExternalOperations,
} from "@/lib/tokens/external-operation";
import { issueToken, issueUserAccessToken } from "@/lib/tokens/issue";
import { verifyToken } from "@/lib/tokens/verify";
import { seedProject, seedRun } from "@/test-support/execution-host-seed";
import { startMainPostgresTestDb } from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let projectId: string;
let ownerUserId: string;
let services: IssuedToken[];
let personal: IssuedToken[];

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "external_receipts",
  });
  projectId = await seedProject(database.db);
  ownerUserId = randomUUID();
  await database.pool.query(
    "INSERT INTO users(id,email,account_status,role) VALUES($1,'ops@example.org','active','member')",
    [ownerUserId],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES('member',$1,$2,'member')",
    [projectId, ownerUserId],
  );
  services = await Promise.all(
    ["first", "second"].map((name) =>
      issueToken(
        { projectId, name, tokenKind: "project", scopes: ["tasks:create"] },
        database.db,
      ),
    ),
  );
  personal = await Promise.all(
    ["one", "two"].map((name) =>
      issueUserAccessToken(
        { ownerUserId, name, scopes: ["tasks:create"] },
        database.db,
      ),
    ),
  );
}, 120000);
afterAll(async () => {
  await database?.stop();
});

const tuple = (key: string) => ({
  kind: "extCreateTask" as const,
  version: 1 as const,
  destination: projectId,
  key,
});

async function write(
  token: IssuedToken,
  key: string,
  title = "sensitive original",
  crash = false,
) {
  const actor = await verifyToken(token.secret, database.db);

  return (database.db as Db).transaction(async (tx) => {
    const claim = await claimExternalOperation(tx, actor, {
      ...tuple(key),
      projectId,
      body: { title },
    });

    if (claim.replay) return claim.replay;
    const { taskId: id } = await createTaskInTransaction(
      { title, prompt: "private prompt" },
      { projectId, actorUserId: actor.ownerUserId },
      tx,
    );

    if (crash) throw new Error("lost before commit");

    return bindExternalOperation(tx, claim, {
      nativeKind: "task",
      nativeId: id,
      status: "stored",
      httpStatus: 201,
    });
  });
}
function lookup(secret: string, body: unknown) {
  return POST(
    new NextRequest("http://localhost/api/v1/ext/operations/lookup", {
      method: "POST",
      headers: {
        authorization: "Bearer " + secret,
        "content-type": "application/json",
      },
      body: JSON.stringify(body),
    }),
  );
}
function fetchReceipt(secret: string, operationId: string) {
  return GET(
    new NextRequest("http://localhost/api/v1/ext/operations/" + operationId, {
      headers: { authorization: "Bearer " + secret },
    }),
    { params: Promise.resolve({ operationId }) },
  );
}

it("IT-EXTI-04 binds exactly one native effect per authenticated integration and recovers both lost responses", async () => {
  const key = "replay-001";
  const receipts = await Promise.all(
    [...services, ...personal].map(async (token) => {
      const [a, b] = await Promise.all([write(token, key), write(token, key)]);

      expect(a).toEqual(b);
      await expect(write(token, key, "divergent")).rejects.toMatchObject({
        code: "CONFLICT",
      });

      return a;
    }),
  );

  expect(new Set(receipts.map((r) => r.nativeId)).size).toBe(4);
  expect(
    (await database.pool.query("SELECT count(*)::int n FROM tasks")).rows,
  ).toEqual([{ n: 4 }]);
  const rows = await database.pool.query("SELECT * FROM external_operations");

  expect(rows.rows.filter((row) => row.actor_user_id === null)).toHaveLength(2);
  for (const forbidden of [
    key,
    "private prompt",
    "sensitive original",
    services[0].secret,
  ])
    expect(JSON.stringify(rows.rows)).not.toContain(forbidden);
  for (const [i, token] of [...services, ...personal].entries()) {
    const item = receipts[i];

    for (const res of [
      await fetchReceipt(token.secret, item.operationId),
      await lookup(token.secret, tuple(key)),
    ]) {
      expect(res.status, await res.clone().text()).toBe(200);
      expect(await res.json()).toEqual({
        operationId: item.operationId,
        nativeKind: "task",
        nativeId: item.nativeId,
        status: "stored",
      });
    }
    expect(
      (await fetchReceipt(token.secret, receipts[(i + 1) % 4].operationId))
        .status,
    ).toBe(404);
  }
  expect((await lookup(services[0].secret, { key })).status).toBe(422);
  expect((await lookup(services[0].secret, tuple("unknown-001"))).status).toBe(
    404,
  );
  await database.pool.query(
    "UPDATE projects SET archived_at=now() WHERE id=$1",
    [projectId],
  );
  try {
    expect(
      (await fetchReceipt(services[0].secret, receipts[0].operationId)).status,
    ).toBe(404);
  } finally {
    await database.pool.query(
      "UPDATE projects SET archived_at=NULL WHERE id=$1",
      [projectId],
    );
  }
  const runId = await seedRun(database.db, {
    projectId,
    status: "Running",
    runKind: "flow",
  });
  const runtime = await issueOrchestratorRunToken({
    projectId,
    runId,
    db: database.db,
  });

  expect((await lookup(runtime.secret, tuple(key))).status).toBe(403);
  await database.pool.query(
    "UPDATE project_members SET role='viewer' WHERE user_id=$1",
    [ownerUserId],
  );
  expect(
    (await fetchReceipt(personal[0].secret, receipts[2].operationId)).status,
  ).toBe(404);
  await database.pool.query(
    "UPDATE project_tokens SET revoked_at=now() WHERE id=$1",
    [services[1].tokenId],
  );
  expect((await lookup(services[1].secret, tuple(key))).status).toBe(401);
});

it("IT-EXTI-04 retains an unresolved native command across retries and sweeps", async () => {
  const actor = await verifyToken(services[0].secret, database.db);
  const identity = tuple("uncertain-1");
  const replay = () =>
    (database.db as Db).transaction(async (tx) => {
      const claim = await claimExternalOperation(tx, actor, {
        ...identity,
        projectId,
        body: {},
      });

      return (
        claim.replay ??
        bindExternalOperation(tx, claim, {
          nativeKind: "command",
          nativeId: randomUUID(),
          httpStatus: 202,
          status: "unknown",
        })
      );
    });
  const accepted = await replay();

  await expireExternalOperations(database.db as Db);
  expect(await replay()).toEqual(accepted);
  expect(
    await (await lookup(services[0].secret, identity)).json(),
  ).toMatchObject({
    operationId: accepted.operationId,
    nativeId: accepted.nativeId,
    status: "unknown",
  });
});

it("IT-EDGE-EXTI-04 rolls back uncommitted effects and serializes cleanup with reuse", async () => {
  const token = services[0];
  const key = "expiry-001";

  await expect(write(token, key, "transient", true)).rejects.toThrow(
    "lost before commit",
  );
  expect((await lookup(token.secret, tuple(key))).status).toBe(404);
  const result = await write(token, key, "transient");

  await database.pool.query(
    "UPDATE external_operations SET expires_at=now()-interval '1 second' WHERE id=$1",
    [result.operationId],
  );
  await Promise.all([
    expireExternalOperations(database.db as Db),
    expect(write(token, key, "transient")).rejects.toMatchObject({
      code: "CONFLICT",
    }),
  ]);
  expect(await (await lookup(token.secret, tuple(key))).json()).toEqual({
    operationId: result.operationId,
    status: "expired",
  });
  await expect(write(token, key, "different")).rejects.toMatchObject({
    code: "CONFLICT",
  });
  expect(
    (
      await database.pool.query(
        "SELECT native_receipt_id,projection FROM external_operations WHERE id=$1",
        [result.operationId],
      )
    ).rows,
  ).toEqual([{ native_receipt_id: null, projection: null }]);
  expect(
    (await database.pool.query("SELECT id FROM tasks WHERE title='transient'"))
      .rowCount,
  ).toBe(1);
});

it("IT-EDGE-EXTI-04 drains new writes independently while retaining receipt lookup and compatible resume", async () => {
  const { POST: create } =
    await import("@/app/api/v1/ext/projects/[slug]/tasks/route");
  const {
    rows: [{ slug }],
  } = await database.pool.query<{ slug: string }>(
    "SELECT slug FROM projects WHERE id=$1",
    [projectId],
  );
  const { secret } = await issueToken(
    {
      projectId,
      name: "rehearsal",
      tokenKind: "project",
      scopes: ["tasks:create"],
    },
    database.db,
  );
  const post = (key: string) =>
    create(
      new NextRequest(
        "http://localhost/api/v1/ext/projects/" + slug + "/tasks",
        {
          method: "POST",
          headers: {
            authorization: "Bearer " + secret,
            "content-type": "application/json",
            "idempotency-key": key,
          },
          body: JSON.stringify({
            title: "Admission rehearsal",
            prompt: "Verify drain",
          }),
        },
      ),
      { params: Promise.resolve({ slug }) },
    );
  const key = randomUUID();

  try {
    vi.stubEnv("MAISTER_EXTERNAL_WRITE_DRAIN", "agents,schedules");
    const original = await post(key);

    expect(original.status, await original.clone().text()).toBe(201);
    const id = original.headers.get("x-maister-operation-id")!;

    expect(id).toBeTruthy();
    for (const selection of ["tasks", "all", "typo"]) {
      vi.stubEnv("MAISTER_EXTERNAL_WRITE_DRAIN", selection);
      const blocked = await post(randomUUID());

      expect(blocked.status).toBe(503);
      expect(await blocked.json()).toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        details: { reason: "external_write_paused" },
      });
      expect((await fetchReceipt(secret, id)).status).toBe(200);
      expect(
        (
          await lookup(secret, {
            ...tuple(key),
            destination: "/api/v1/ext/projects/" + slug + "/tasks",
          })
        ).status,
      ).toBe(200);
    }

    // Fail-closed check across newly mapped write families (memory, assignments,
    // decisions, knowledge, targets) under MAISTER_EXTERNAL_WRITE_DRAIN=all.
    vi.stubEnv("MAISTER_EXTERNAL_WRITE_DRAIN", "all");
    const { externalWritePaused } =
      await import("@/lib/tokens/external-write-drain");

    for (const [method, endpoint, scopeLabel] of [
      ["POST", "/api/v1/ext/projects/:slug/memory", "memory:write"],
      ["POST", "/api/v1/ext/projects/:slug/assignments", "assignments:submit"],
      ["POST", "/api/v1/ext/decisions/:decisionId/review", "decisions:review"],
      ["POST", "/api/v1/ext/knowledge/proposals", "knowledge:propose"],
      [
        "POST",
        "/api/v1/ext/projects/:slug/targets/:id/restart",
        "targets:restart",
      ],
      ["POST", "/api/v1/ext/future/unmapped-mutation", "future:write"],
    ] as const) {
      expect(
        externalWritePaused({ method, endpoint, scopeLabel }),
        scopeLabel,
      ).toBe(true);
    }
    // POST /api/v1/ext/operations/lookup stays allowed even under drain=all.
    expect(
      externalWritePaused({
        method: "POST",
        endpoint: "POST /api/v1/ext/operations/lookup",
        scopeLabel: "",
      }),
    ).toBe(false);

    vi.stubEnv("MAISTER_EXTERNAL_WRITE_DRAIN", "");
    expect((await post(key)).headers.get("x-maister-operation-id")).toBe(id);
    expect(
      (
        await database.pool.query(
          "SELECT id FROM tasks WHERE title='Admission rehearsal'",
        )
      ).rowCount,
    ).toBe(1);
  } finally {
    vi.unstubAllEnvs();
  }
});
