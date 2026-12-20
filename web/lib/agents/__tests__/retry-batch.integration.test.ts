import type { Db } from "@/lib/execution-host/db";

import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import path from "node:path";

import { eq } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { NextRequest } from "next/server";

import {
  acceptAgentRetryBatch,
  getAgentRetryBatchOptions,
} from "@/lib/agents/retry-batch";
import { prepareUndispatchedAgentFailure } from "@/lib/agents/finalization";
import { runs, runSessions } from "@/lib/db/schema";
import { issueToken } from "@/lib/tokens/issue";
import { seedAgentRun } from "@/test-support/agent-run-seed";
import { fakeExecutionHosts } from "@/test-support/fake-execution-host";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

vi.mock(
  import("@/lib/scheduler/start-allocated-run"),
  () => import("@/test-support/queued-allocated-run"),
);
vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));
let database: StartedPostgresTestDb;
let root: string;
const previousRoot = process.env.MAISTER_WORKTREES_ROOT;
const previousSecret = process.env.AUTH_SECRET;

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "agent_retry_batch",
  });
  root = await mkdtempReal("agent-retry-batch-");
  process.env.MAISTER_WORKTREES_ROOT = path.join(root, "worktrees");
  process.env.AUTH_SECRET = "retry-batch-test-cursor-secret";
  await fakeExecutionHosts(database.db);
}, 180_000);

afterAll(async () => {
  if (previousRoot === undefined) delete process.env.MAISTER_WORKTREES_ROOT;
  else process.env.MAISTER_WORKTREES_ROOT = previousRoot;
  if (previousSecret === undefined) delete process.env.AUTH_SECRET;
  else process.env.AUTH_SECRET = previousSecret;
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

async function fixture(): Promise<{
  projectId: string;
  agentId: string;
  userId: string;
  runnerId: string;
  runId: string;
}> {
  const runId = await seedAgentRun(database.db, {
    runtimeRoot: root,
    definition:
      "---\nname: Inspector\ndescription: inspect\nmode: session\nworkspace: none\ntriggers: [manual]\nrisk_tier: read_only\nplatform_mcp: false\n---\nInspect the task.",
    workspace: "none",
    resultContract: null,
  });
  const [run] = await database.db.select().from(runs).where(eq(runs.id, runId));
  const [session] = await database.db
    .select()
    .from(runSessions)
    .where(eq(runSessions.runId, runId));
  const userId = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status,must_change_password) VALUES ($1,$2,'member','active',false)",
    [userId, `${userId}@example.test`],
  );
  await database.pool.query(
    "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
    [randomUUID(), run.projectId, userId],
  );
  await database.pool.query(
    "INSERT INTO platform_runtime_settings(id,default_runner_id) VALUES ('singleton',$1) ON CONFLICT(id) DO UPDATE SET default_runner_id=excluded.default_runner_id",
    [session.runnerId],
  );
  const failure = await prepareUndispatchedAgentFailure(runId, {
    db: database.db,
    reason: "agent_dispatch_failed",
  });

  await database.db.transaction(failure.apply);

  return {
    projectId: run.projectId!,
    agentId: run.agentId!,
    userId,
    runnerId: session.runnerId!,
    runId,
  };
}

it("previews scoped failures, accepts independent keyed items, and reconciles lost batch responses without duplicate intents", async () => {
  const source = await fixture();
  const secondId = randomUUID();

  await database.pool.query(
    "INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,to_jsonb(r)||jsonb_build_object('id',$2::text))).* FROM runs r WHERE r.id=$1",
    [source.runId, secondId],
  );
  await database.pool.query(
    "INSERT INTO domain_events(kind,project_id,run_id,actor_type,occurred_at,payload) VALUES ('run.failed',$1,$2,'system',now(),$3)",
    [
      source.projectId,
      secondId,
      { cause: { source: "agent", reason: "agent_dispatch_failed" } },
    ],
  );
  const options = await getAgentRetryBatchOptions(database.db, source);

  expect(options.items.map((item) => item.runId).sort()).toEqual(
    [source.runId, secondId].sort(),
  );
  expect(options.items.every((item) => item.options?.eligible)).toBe(true);
  expect(options.selectedRunnerId).toBe(source.runnerId);
  const body = {
    runnerId: source.runnerId,
    items: options.items.map((item) => ({
      runId: item.runId,
      requestKey: randomUUID(),
      previewFingerprint: item.options!.previewFingerprint,
      strategy: item.options!.strategy,
    })),
  };
  const first = await acceptAgentRetryBatch(database.db, source, body);
  const replay = await acceptAgentRetryBatch(database.db, source, body);

  expect(first.items.map((item) => item.state)).toEqual([
    "accepted",
    "accepted",
  ]);
  expect(replay).toEqual(first);
  expect(
    (
      await database.pool.query(
        "SELECT id FROM agent_retry_intents WHERE project_id=$1",
        [source.projectId],
      )
    ).rows,
  ).toHaveLength(2);
  await expect(
    acceptAgentRetryBatch(database.db, source, {
      ...body,
      items: [body.items[0], body.items[0]],
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });
});

it("IT-EXAS-04 and IT-EDGE-EXAS-04 separate token retry keys and serialize one source", async () => {
  const { GET } =
    await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/attempts/route");
  const { POST } = await import("@/app/api/v1/ext/runs/[runId]/retry/route");
  const { runId, userId, agentId, projectId } = await fixture();
  const slug = "p-" + runId;
  const delayed = randomUUID();
  const other = randomUUID(),
    racing = randomUUID();

  for (const id of [other, racing, delayed]) {
    await database.pool.query(
      "INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,to_jsonb(r)||jsonb_build_object('id',$2::text))).* FROM runs r WHERE r.id=$1",
      [runId, id],
    );
    await database.pool.query(
      "INSERT INTO domain_events(kind,project_id,run_id,actor_type,occurred_at,payload) VALUES ('run.failed',$1,$2,'system',now(),$3)",
      [
        projectId,
        id,
        { cause: { source: "agent", reason: "agent_dispatch_failed" } },
      ],
    );
  }
  const token = () =>
    issueToken(
      {
        tokenKind: "user",
        ownerUserId: userId,
        name: "retry",
        projectId: null,
        scopes: [
          "agents:read",
          "agents:launch",
          "runs:launch",
          "runs:recover",
          "runs:read",
        ],
      },
      database.db,
    );
  const [a, b] = await Promise.all([token(), token()]);
  const key = randomUUID();
  const headers = (secret: string) => ({
    authorization: "Bearer " + secret,
    "idempotency-key": key,
    "content-type": "application/json",
  });
  const history = (secret: string) =>
    GET(
      new NextRequest(
        "http://localhost/api/v1/ext/projects/" +
          slug +
          "/agents/" +
          agentId +
          "/attempts",
        { headers: headers(secret) },
      ),
      { params: Promise.resolve({ slug, agentId }) },
    );
  const list = async (secret: string) => {
    const response = await history(secret);

    expect(response.status).toBe(200);
    const { items } = await response.json();

    expect(items).toHaveLength(4);

    return new Map<string, { attemptId: string; retrySelector: string }>(
      items.map(
        (item: {
          runId: string;
          attemptId: string;
          retrySelector: string;
          resultValidity: string;
          outcome: string;
        }) => {
          expect(item).toMatchObject({
            outcome: "failed",
            resultValidity: "missing",
            retrySelector: expect.any(String),
          });

          return [
            item.runId,
            { attemptId: item.attemptId, retrySelector: item.retrySelector },
          ];
        },
      ),
    );
  };
  const left = await list(a.secret),
    right = await list(b.secret);
  const retry = (secret: string, id: string, body: unknown) =>
    POST(
      new NextRequest("http://localhost/api/v1/ext/runs/" + id + "/retry", {
        method: "POST",
        headers: headers(secret),
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ runId: id }) },
    );

  const protectedId = randomUUID();
  const taskId = randomUUID();

  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES ($1,$2,111,'Protected','Manual')",
    [taskId, projectId],
  );
  await database.pool.query(
    "INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,to_jsonb(r)||jsonb_build_object('id',$2::text,'task_id',$3::text,'agent_kind','code_delivery'))).* FROM runs r WHERE r.id=$1",
    [runId, protectedId, taskId],
  );
  const handoff = await retry(a.secret, protectedId, {
    attemptId: protectedId,
    retrySelector: "no-interactive-session",
  });

  expect(handoff.status).toBe(409);
  expect(await handoff.json()).toMatchObject({
    details: {
      reason: "retry_launch_upgrade_required",
      nextAction: "open_web",
    },
  });
  expect((await retry(b.secret, runId, left.get(runId))).status).toBe(409);
  const first = await retry(a.secret, runId, left.get(runId));

  expect(first.status).toBe(202);
  expect(await (await retry(a.secret, runId, left.get(runId))).json()).toEqual(
    await first.json(),
  );
  expect((await retry(b.secret, other, right.get(other))).status).toBe(202);
  const pair = await Promise.all([
    retry(a.secret, racing, left.get(racing)),
    retry(b.secret, racing, right.get(racing)),
  ]);

  expect(pair.map((res) => res.status).sort()).toEqual([202, 409]);
  const { rows } = await database.pool.query(
    "SELECT actor_identity,request_key FROM agent_retry_intents WHERE project_id=$1",
    [projectId],
  );

  expect(rows).toHaveLength(3);
  expect(new Set(rows.map((row) => row.request_key)).size).toBe(3);
  expect(rows.every((row) => row.actor_identity === "user:" + userId)).toBe(
    true,
  );
  const queued = await (
    await retry(a.secret, delayed, left.get(delayed))
  ).json();

  await database.pool.query(
    "UPDATE agent_retry_intents SET due_at=now()+interval '1 hour' WHERE source_run_id<>$1",
    [delayed],
  );
  const { runAgentRetryAdmissionSweep } = await import("@/lib/agents/retry");
  const { assertExternalAgentDispatch } =
    await import("@/lib/agents/external-launch");
  const { lookupExternalOperation, expireExternalOperations } =
    await import("@/lib/tokens/external-operation");
  const { verifyToken } = await import("@/lib/tokens/verify");

  await runAgentRetryAdmissionSweep(database.db);
  const child = await database.pool.query(
    "SELECT id,status FROM runs WHERE retry_of_run_id=$1",
    [delayed],
  );

  expect(child.rows).toEqual([{ id: expect.any(String), status: "Pending" }]);
  const actor = await verifyToken(a.secret, database.db);
  const db: Db = database.db;
  const observed = await db.transaction((tx) =>
    lookupExternalOperation(tx, actor, queued.operationId),
  );

  await database.pool.query(
    "UPDATE external_operations SET expires_at=expires_at-interval '31 days' WHERE id=$1",
    [queued.operationId],
  );
  await expireExternalOperations(database.db);
  await database.pool.query(
    "UPDATE project_tokens SET revoked_at=now() WHERE id IN ($1,$2)",
    [a.tokenId, b.tokenId],
  );
  await expect(
    assertExternalAgentDispatch(database.db, child.rows[0].id),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  expect(observed.result.status).toBe("queued");

  const revocationSweepAt = new Date();

  await database.pool.query(
    "UPDATE agent_retry_intents SET due_at=$2 WHERE project_id=$1 AND state='accepted'",
    [projectId, revocationSweepAt],
  );

  await runAgentRetryAdmissionSweep(database.db, revocationSweepAt);
  const revoked = await database.pool.query(
    "SELECT state,created_run_id FROM agent_retry_intents WHERE project_id=$1 AND source_run_id<>$2",
    [projectId, delayed],
  );

  expect(revoked.rows).toEqual(
    Array(3).fill({ state: "refused", created_run_id: null }),
  );
  const fresh = await token();

  await database.pool.query(
    "UPDATE projects SET archived_at=now() WHERE id=$1",
    [projectId],
  );
  expect([403, 404]).toContain((await history(fresh.secret)).status);
}, 60000);

it("rejects a foreign source before accepting any prefix and reports per-item precondition refusals", async () => {
  const source = await fixture();
  const foreign = await fixture();
  const preview = await getAgentRetryBatchOptions(database.db, source, {
    runIds: [source.runId],
  });
  const request = {
    runnerId: source.runnerId,
    items: [source.runId, foreign.runId].map((runId) => ({
      runId,
      requestKey: randomUUID(),
      previewFingerprint: preview.items[0].options!.previewFingerprint,
      strategy: preview.items[0].options!.strategy,
    })),
  };

  await expect(
    acceptAgentRetryBatch(database.db, source, request),
  ).rejects.toMatchObject({
    details: { reason: "retry_batch_source_unavailable" },
  });
  expect(
    (
      await database.pool.query(
        "SELECT id FROM agent_retry_intents WHERE project_id=$1",
        [source.projectId],
      )
    ).rows,
  ).toHaveLength(0);
  const result = await acceptAgentRetryBatch(database.db, source, {
    ...request,
    items: [{ ...request.items[0], previewFingerprint: "0".repeat(64) }],
  });

  expect(result.items[0]).toMatchObject({
    state: "refused",
    reason: "retry_preview_stale",
    receipt: null,
  });
});

it("deduplicates selected failures for one task and checks launch authority before preview", async () => {
  const source = await fixture();
  const taskId = randomUUID();
  const secondId = randomUUID();

  await database.pool.query(
    "INSERT INTO tasks(id,project_id,number,title,prompt) VALUES ($1,$2,1,'Current request','Inspect current inputs')",
    [taskId, source.projectId],
  );
  await database.pool.query("UPDATE runs SET task_id=$2 WHERE id=$1", [
    source.runId,
    taskId,
  ]);
  await database.pool.query(
    "INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,to_jsonb(r)||jsonb_build_object('id',$2::text))).* FROM runs r WHERE r.id=$1",
    [source.runId, secondId],
  );
  await database.pool.query(
    "INSERT INTO domain_events(kind,project_id,run_id,actor_type,occurred_at,payload) VALUES ('run.failed',$1,$2,'system',now(),$3)",
    [
      source.projectId,
      secondId,
      { cause: { source: "agent", reason: "agent_dispatch_failed" } },
    ],
  );
  await expect(
    getAgentRetryBatchOptions(database.db, { ...source, userId: randomUUID() }),
  ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
  const preview = await getAgentRetryBatchOptions(database.db, source);

  expect(preview.items.filter((item) => item.options?.eligible)).toHaveLength(
    1,
  );
  expect(
    preview.items.filter((item) => item.reason === "retry_duplicate_task"),
  ).toHaveLength(1);
  const results = await acceptAgentRetryBatch(database.db, source, {
    runnerId: source.runnerId,
    items: preview.items.map((item) => ({
      runId: item.runId,
      requestKey: randomUUID(),
      previewFingerprint: item.options!.previewFingerprint,
      strategy: item.options!.strategy,
    })),
  });

  expect(results.items.map((item) => item.state)).toEqual([
    "accepted",
    "refused",
  ]);
  expect(results.items[1].reason).toBe("retry_duplicate_task");
  expect(
    (
      await database.pool.query(
        "SELECT id FROM agent_retry_intents WHERE project_id=$1",
        [source.projectId],
      )
    ).rows,
  ).toHaveLength(1);
});

it("pages a large failed backlog with scoped signed cursors and does not lose unknown-evidence rows", async () => {
  const source = await fixture();

  await database.pool.query(
    "INSERT INTO runs SELECT (jsonb_populate_record(NULL::runs,to_jsonb(r)||jsonb_build_object('id',gen_random_uuid()::text))).* FROM runs r CROSS JOIN generate_series(1,52) WHERE r.id=$1",
    [source.runId],
  );
  const first = await getAgentRetryBatchOptions(database.db, source);

  expect(first).toMatchObject({ totalFailed: 53, hasMore: true });
  expect(first.items).toHaveLength(50);
  const second = await getAgentRetryBatchOptions(database.db, source, {
    cursor: first.nextCursor!,
  });

  expect(second).toMatchObject({
    totalFailed: 53,
    hasMore: false,
    nextCursor: null,
  });
  expect(second.items).toHaveLength(3);
  expect(
    new Set([...first.items, ...second.items].map((item) => item.runId)).size,
  ).toBe(53);
  const foreign = await fixture();

  await expect(
    getAgentRetryBatchOptions(database.db, foreign, {
      cursor: first.nextCursor!,
    }),
  ).rejects.toMatchObject({ code: "CONFIG" });
});
