import { randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";

import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it, vi, onTestFinished } from "vitest";

import { POST } from "@/app/api/v1/ext/task-launch-intents/route";
import { GET as OPTIONS } from "@/app/api/v1/ext/task-launch-intents/options/route";
import { GET } from "@/app/api/v1/ext/task-launch-intents/[intentId]/route";
import { POST as CANCEL } from "@/app/api/v1/ext/task-launch-intents/[intentId]/cancel/route";
import { POST as REPLACE } from "@/app/api/v1/ext/task-launch-intents/[intentId]/replace/route";
import { getDb } from "@/lib/db/client";
import { executionHosts, platformAcpRunners, tasks } from "@/lib/db/schema";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { seedLocalHost } from "@/test-support/execution-host-seed";
import { issueToken } from "@/lib/tokens/issue";
import { issueLibrarianTurnToken } from "@/lib/librarian/authority";
import { prepareTaskQualification } from "@/lib/tasks/qualification";
import { taskLaunchSettingsToken } from "@/lib/tasks/launch-intent";
import { TASK_LAUNCH_V2_MEDIA_TYPE } from "@/lib/tasks/launch-v2-receipt";
import * as worktree from "@/lib/worktree";
import {
  seedActiveUser,
  seedLibrarianTurn,
} from "@/test-support/librarian-seed";
import { seedAgentDefinition } from "@/test-support/durable-workers-seed";
import { readAgentCatalog } from "@/lib/agents/external-catalog";
import { verifyToken } from "@/lib/tokens/verify";
import { qualificationFixture } from "@/test-support/task-qualification";
import {
  seedTaskLaunchFixture,
  type TaskLaunchFixture,
} from "@/test-support/task-launch-admission";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import {
  declareCurrentTestDatabaseWriter,
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;
let fixture: TaskLaunchFixture;
let root: string;
let sequence = 0;

// The real Next request lifecycle runs these callbacks in the browser lane.
// Direct handler tests exercise admission without starting autonomous workers.
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => null),
}));

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_external",
  });
  await declareCurrentTestDatabaseWriter(database);
  root = await mkdtempReal("task-launch-external-");
  fixture = await seedTaskLaunchFixture(database, root);
}, 180_000);
afterAll(async () => {
  await database?.stop();
  if (root) await rm(root, { recursive: true, force: true });
});

async function input() {
  const taskId = randomUUID();

  await database.db.insert(tasks).values({
    id: taskId,
    projectId: fixture.projectId,
    number: ++sequence,
    title: "External launch",
    prompt: "Private task source sentinel",
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
  });

  return {
    taskId,
    expectedTaskRevision: 0,
    expectedSettingsToken: await taskLaunchSettingsToken(database.db, taskId),
  };
}
async function ready(taskId: string): Promise<void> {
  const prepared = await prepareTaskQualification(database.db, {
    projectId: fixture.projectId,
    taskId,
    author: { kind: "user", identity: fixture.userId, userId: fixture.userId },
    request: {
      requestKey: randomUUID(),
      expectedInputRevision: 1,
      expectedQualificationRevision: null,
      qualification: qualificationFixture(),
      enqueue: false,
    },
  });

  await database.db.transaction(prepared.apply);
  await database.db
    .update(tasks)
    .set({ launchIntent: "triage_then_launch", launchMode: "auto" })
    .where(eq(tasks.id, taskId));
}
function request(
  body: unknown,
  secret: string | null,
  key: string = randomUUID(),
): Request {
  return new Request("http://localhost/api/v1/ext/task-launch-intents", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Idempotency-Key": key,
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
    },
    body: JSON.stringify(body),
  });
}
function read(intentId: string, secret: string): Promise<Response> {
  return GET(
    new Request(`http://localhost/api/v1/ext/task-launch-intents/${intentId}`, {
      headers: { Authorization: `Bearer ${secret}` },
    }),
    { params: Promise.resolve({ intentId }) },
  );
}

it("LA13 a launch-only bearer cancels through the scoped HTTP contract and retains its cancellation audit", async () => {
  const token = await issueToken(
    {
      projectId: fixture.projectId,
      name: "Cancel intent API",
      scopes: ["runs:launch"],
    },
    database.db,
  );
  const body = await input();

  await ready(body.taskId);
  const accepted = await POST(request(body, token.secret));
  const receipt = await accepted.json();
  const params = { params: Promise.resolve({ intentId: receipt.intentId }) };
  const payload = { expectedStateVersion: receipt.stateVersion };
  const key = randomUUID();
  const response = await CANCEL(request(payload, token.secret, key), params);
  const cancelled = await response.json();

  expect(response.status).toBe(200);
  expect(cancelled).toMatchObject({
    intentId: receipt.intentId,
    basis: "automatic",
    state: "cancelled",
  });
  expect(response.headers.get("location")).toBe(
    accepted.headers.get("location"),
  );
  expect(
    await (await CANCEL(request(payload, token.secret, key), params)).json(),
  ).toEqual(cancelled);
  expect(
    (
      await CANCEL(
        request(
          { expectedStateVersion: cancelled.stateVersion },
          token.secret,
          key,
        ),
        params,
      )
    ).status,
  ).toBe(409);
  const audits = await database.pool.query(
    "SELECT status_code FROM token_audit_log WHERE token_id=$1 AND endpoint LIKE '%/cancel' ORDER BY created_at",
    [token.tokenId],
  );

  expect(
    audits.rows.map((row: { status_code: number }) => row.status_code),
  ).toEqual([200, 200, 409]);
  expect((await read(receipt.intentId, token.secret)).status).toBe(403);
});

it("LA13 Librarian replace and cancel replay retain their distinct receipts and operation identities", async () => {
  const turnId = await seedLibrarianTurn(database.db, fixture.userId);
  const token = await issueLibrarianTurnToken(
    {
      ownerUserId: fixture.userId,
      turnId,
      scopes: ["runs:launch"],
      expiresAt: new Date(Date.now() + 60_000),
    },
    database.db,
  );
  const body = await input();

  await ready(body.taskId);
  const original = await (await POST(request(body, token.secret))).json();
  const key = randomUUID();
  const payload = {
    ...body,
    expectedStateVersion: original.stateVersion,
    autoPromote: true,
  };
  const params = { params: Promise.resolve({ intentId: original.intentId }) };
  const response = await REPLACE(request(payload, token.secret, key), params);
  const successor = await response.json();

  expect(response.status).toBe(202);
  expect(successor).toMatchObject({
    basis: "automatic",
    state: "queued",
    supersedesIntentId: original.intentId,
    snapshot: { autoPromote: true },
  });
  expect(successor.intentId).not.toBe(original.intentId);
  const replay = await REPLACE(request(payload, token.secret, key), params);

  expect(replay.status).toBe(202);
  expect(replay.headers.get("location")).toBe(response.headers.get("location"));
  expect(await replay.json()).toEqual(successor);
  const cancellation = { expectedStateVersion: successor.stateVersion };
  const cancelKey = randomUUID();
  const successorParams = {
    params: Promise.resolve({ intentId: successor.intentId }),
  };
  const cancelledResponse = await CANCEL(
    request(cancellation, token.secret, cancelKey),
    successorParams,
  );
  const cancelled = await cancelledResponse.json();

  expect(cancelledResponse.status).toBe(200);
  const cancelReplay = await CANCEL(
    request(cancellation, token.secret, cancelKey),
    successorParams,
  );

  expect(cancelReplay.status).toBe(200);
  expect(cancelReplay.headers.get("cache-control")).toBe("no-store");
  expect(await cancelReplay.json()).toEqual(cancelled);
  expect(
    (
      await database.pool.query(
        "SELECT kind,status,result->>'statusCode' AS status_code FROM librarian_operations WHERE turn_id=$1 ORDER BY created_at",
        [turnId],
      )
    ).rows,
  ).toEqual([
    { kind: "run_launch", status: "succeeded", status_code: "202" },
    { kind: "task_launch_replace", status: "succeeded", status_code: "202" },
    { kind: "task_launch_cancel", status: "succeeded", status_code: "200" },
  ]);
});

it("LA13 required mutation audit failures preserve the old intent and allow same-key recovery", async () => {
  const turnId = await seedLibrarianTurn(database.db, fixture.userId);
  const token = await issueLibrarianTurnToken(
    {
      ownerUserId: fixture.userId,
      turnId,
      scopes: ["runs:launch"],
      expiresAt: new Date(Date.now() + 60_000),
    },
    database.db,
  );
  const cancelInput = await input();
  const replaceInput = await input();

  await ready(cancelInput.taskId);
  await ready(replaceInput.taskId);
  const cancelIntent = await (
    await POST(request(cancelInput, token.secret))
  ).json();
  const replaceIntent = await (
    await POST(request(replaceInput, token.secret))
  ).json();
  const cancelParams = {
    params: Promise.resolve({ intentId: cancelIntent.intentId }),
  };
  const replaceParams = {
    params: Promise.resolve({ intentId: replaceIntent.intentId }),
  };
  const cancelBody = { expectedStateVersion: cancelIntent.stateVersion };
  const replaceBody = {
    ...replaceInput,
    expectedStateVersion: replaceIntent.stateVersion,
    autoPromote: true,
  };
  const cancelKey = randomUUID();
  const replaceKey = randomUUID();

  await database.pool.query(
    `CREATE FUNCTION launch_mutation_audit_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.token_id='${token.tokenId}' AND NEW.result='ok' THEN RAISE EXCEPTION 'fixture mutation audit outage' USING ERRCODE='40001'; END IF; RETURN NEW; END; $$`,
  );
  await database.pool.query(
    "CREATE TRIGGER launch_mutation_audit_fault BEFORE INSERT ON token_audit_log FOR EACH ROW EXECUTE FUNCTION launch_mutation_audit_fault()",
  );
  try {
    expect(
      (await CANCEL(request(cancelBody, token.secret, cancelKey), cancelParams))
        .status,
    ).toBe(503);
    expect(
      (
        await REPLACE(
          request(replaceBody, token.secret, replaceKey),
          replaceParams,
        )
      ).status,
    ).toBe(503);
    const retained = await database.pool.query(
      "SELECT id,state,state_version,cancellation_receipt FROM task_launch_intents WHERE task_id=ANY($1::text[]) ORDER BY id",
      [[cancelInput.taskId, replaceInput.taskId]],
    );

    expect(retained.rows).toHaveLength(2);
    expect(
      retained.rows.every(
        (row: {
          state: string;
          state_version: number;
          cancellation_receipt: unknown;
        }) =>
          row.state === "queued" &&
          row.state_version === 1 &&
          row.cancellation_receipt === null,
      ),
    ).toBe(true);
    expect(
      (
        await database.pool.query(
          "SELECT count(*)::int AS n FROM librarian_operations WHERE turn_id=$1 AND status='admitted'",
          [turnId],
        )
      ).rows[0].n,
    ).toBe(2);
  } finally {
    await database.pool.query(
      "DROP TRIGGER launch_mutation_audit_fault ON token_audit_log",
    );
    await database.pool.query("DROP FUNCTION launch_mutation_audit_fault()");
  }
  expect(
    (await CANCEL(request(cancelBody, token.secret, cancelKey), cancelParams))
      .status,
  ).toBe(200);
  const replacement = await REPLACE(
    request(replaceBody, token.secret, replaceKey),
    replaceParams,
  );

  expect(replacement.status).toBe(202);
  expect(await replacement.json()).toMatchObject({
    supersedesIntentId: replaceIntent.intentId,
    basis: "automatic",
  });
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM librarian_operations WHERE turn_id=$1 AND status='admitted'",
        [turnId],
      )
    ).rows[0].n,
  ).toBe(0);
});

it("LA07 external auth precedes validation; bearer metadata cannot forge manual admission", async () => {
  expect((await POST(request({ mode: "manual" }, null))).status).toBe(401);
  const token = await issueToken(
    {
      projectId: fixture.projectId,
      name: "Launch external",
      scopes: ["runs:launch", "runs:read"],
    },
    database.db,
  );
  const body = await input();
  const forged = await POST(
    request(
      { ...body, mode: "manual", actorUserId: fixture.userId },
      token.secret,
    ),
  );

  expect(forged.status).toBe(422);
  const missing = await POST(request(body, token.secret));

  expect(missing.status).toBe(409);
  expect(await missing.json()).toMatchObject({
    details: { reason: "qualification_required" },
  });
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
        [body.taskId],
      )
    ).rows[0].n,
  ).toBe(0);
  expect(
    (
      await database.pool.query(
        "SELECT status_code FROM token_audit_log WHERE token_id=$1 ORDER BY created_at",
        [token.tokenId],
      )
    ).rows.map((row: { status_code: number }) => row.status_code),
  ).toEqual([422, 409]);
});

it("LA13 external acceptance returns an automatic intent, preserves replay audit and scopes metadata", async () => {
  const token = await issueToken(
    {
      projectId: fixture.projectId,
      name: "Qualified launch",
      scopes: ["runs:launch", "runs:read"],
    },
    database.db,
  );
  const body = await input();

  await ready(body.taskId);
  const key = randomUUID();
  const response = await POST(request(body, token.secret, key));
  const receipt = await response.json();

  expect(response.status).toBe(202);
  expect(receipt).toMatchObject({
    basis: "automatic",
    runId: null,
    state: "queued",
  });
  expect(response.headers.get("location")).toBe(
    `/api/v1/ext/task-launch-intents/${receipt.intentId}`,
  );
  expect(await (await POST(request(body, token.secret, key))).json()).toEqual(
    receipt,
  );
  expect(await (await read(receipt.intentId, token.secret)).json()).toEqual(
    receipt,
  );
  expect(JSON.stringify(receipt)).not.toContain("Private task source sentinel");
  expect(JSON.stringify(receipt)).not.toContain(token.secret);
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM token_audit_log WHERE token_id=$1 AND method='POST' AND result='ok'",
        [token.tokenId],
      )
    ).rows[0].n,
  ).toBe(2);
  expect(
    (await POST(request({ ...body, autoPromote: true }, token.secret, key)))
      .status,
  ).toBe(409);

  const readOnly = await issueToken(
    { projectId: fixture.projectId, name: "Read only", scopes: ["runs:read"] },
    database.db,
  );

  expect((await read(receipt.intentId, readOnly.secret)).status).toBe(200);
  expect((await POST(request(body, readOnly.secret))).status).toBe(403);
  const launchOnly = await issueToken(
    {
      projectId: fixture.projectId,
      name: "Launch only",
      scopes: ["runs:launch"],
    },
    database.db,
  );

  expect((await read(receipt.intentId, launchOnly.secret)).status).toBe(403);
  const outsideUser = await seedActiveUser(database.db);
  const other = await issueToken(
    {
      projectId: null,
      tokenKind: "user",
      ownerUserId: outsideUser,
      name: "Outside project",
      scopes: ["runs:read"],
    },
    database.db,
  );

  expect((await read(receipt.intentId, other.secret)).status).toBe(404);
  expect((await read(randomUUID(), other.secret)).status).toBe(404);
  await database.pool.query(
    "UPDATE project_tokens SET revoked_at=clock_timestamp() WHERE id=$1",
    [token.tokenId],
  );
  expect((await POST(request(body, token.secret, key))).status).toBe(401);
});

it("LA13 Librarian acceptance settles the source-bound operation and audit atomically with the intent", async () => {
  const turnId = await seedLibrarianTurn(database.db, fixture.userId);
  const token = await issueLibrarianTurnToken(
    {
      ownerUserId: fixture.userId,
      turnId,
      scopes: ["runs:launch", "runs:read"],
      expiresAt: new Date(Date.now() + 60_000),
    },
    database.db,
  );
  const body = await input();

  await ready(body.taskId);
  const key = `librarian-launch-${randomUUID()}${"x".repeat(120)}`;
  const response = await POST(request(body, token.secret, key));
  const receipt = await response.json();

  expect(response.status).toBe(202);
  expect(receipt).toMatchObject({ basis: "automatic", runId: null });
  const replay = await POST(request(body, token.secret, key));

  expect(await replay.json()).toEqual(receipt);
  expect(replay.headers.get("location")).toBe(response.headers.get("location"));
  expect(replay.headers.get("cache-control")).toBe("no-store");
  const operations = await database.pool.query(
    "SELECT status,result FROM librarian_operations WHERE turn_id=$1",
    [turnId],
  );

  expect(operations.rows).toHaveLength(1);
  expect(operations.rows[0]).toMatchObject({
    status: "succeeded",
    result: { statusCode: 202, body: receipt },
  });
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
        [body.taskId],
      )
    ).rows[0].n,
  ).toBe(1);
  const nextTurnId = await seedLibrarianTurn(database.db, fixture.userId);
  const nextToken = await issueLibrarianTurnToken(
    {
      ownerUserId: fixture.userId,
      turnId: nextTurnId,
      scopes: ["runs:launch"],
      expiresAt: new Date(Date.now() + 60_000),
    },
    database.db,
  );
  const nextTurnReplay = await POST(request(body, nextToken.secret, key));

  expect(nextTurnReplay.status).toBe(202);
  expect(await nextTurnReplay.json()).toEqual(receipt);
  expect(
    (
      await database.pool.query(
        "SELECT principal_id FROM task_launch_intents WHERE id=$1",
        [receipt.intentId],
      )
    ).rows[0].principal_id,
  ).toBe(token.tokenId);
  await database.pool.query(
    "UPDATE librarian_turns SET status='completed',ended_at=clock_timestamp() WHERE id=$1",
    [nextTurnId],
  );
  expect((await POST(request(body, token.secret, key))).status).toBe(401);
});

it("LA13 concurrent Librarian replay recovers an admitted operation into one truthful launch receipt", async () => {
  const turnId = await seedLibrarianTurn(database.db, fixture.userId);
  const token = await issueLibrarianTurnToken(
    {
      ownerUserId: fixture.userId,
      turnId,
      scopes: ["runs:launch"],
      expiresAt: new Date(Date.now() + 60_000),
    },
    database.db,
  );
  const body = await input();

  await ready(body.taskId);
  const key = randomUUID();
  let entered: () => void = () => {};
  let resume: () => void = () => {};
  const paused = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const released = new Promise<void>((resolve) => {
    resume = resolve;
  });
  const original = worktree.listBranches;
  const probe = vi
    .spyOn(worktree, "listBranches")
    .mockImplementationOnce(async (...args) => {
      entered();
      await released;

      return original(...args);
    });
  const first = POST(request(body, token.secret, key));

  try {
    await Promise.race([
      paused,
      first.then(() => {
        throw new Error("First request ended before Git preflight");
      }),
    ]);
    const second = await POST(request(body, token.secret, key));
    const receipt = await second.json();

    expect(second.status).toBe(202);
    expect(receipt).toMatchObject({
      schemaVersion: 1,
      taskId: body.taskId,
      basis: "automatic",
      runId: null,
      state: "queued",
    });
    expect(second.headers.get("location")).toBe(
      `/api/v1/ext/task-launch-intents/${receipt.intentId}`,
    );
    resume();
    const originalResponse = await first;

    expect(originalResponse.status).toBe(202);
    expect(await originalResponse.json()).toEqual(receipt);
    expect(
      (
        await database.pool.query(
          "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
          [body.taskId],
        )
      ).rows[0].n,
    ).toBe(1);
  } finally {
    resume();
    probe.mockRestore();
    await first;
  }
});

it("LA13 a real transient audit failure permits same-key Librarian recovery without accepting unaudited work", async () => {
  const turnId = await seedLibrarianTurn(database.db, fixture.userId);
  const token = await issueLibrarianTurnToken(
    {
      ownerUserId: fixture.userId,
      turnId,
      scopes: ["runs:launch", "runs:read"],
      expiresAt: new Date(Date.now() + 60_000),
    },
    database.db,
  );
  const body = await input();

  await ready(body.taskId);
  const key = randomUUID();
  const faultFunction = `CREATE FUNCTION launch_audit_fault() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.token_id='${token.tokenId}' AND NEW.result='ok' THEN RAISE EXCEPTION 'fixture audit outage' USING ERRCODE='40001'; END IF; RETURN NEW; END; $$`;
  const faultTrigger =
    "CREATE TRIGGER launch_audit_fault BEFORE INSERT ON token_audit_log FOR EACH ROW EXECUTE FUNCTION launch_audit_fault()";

  await database.pool.query(faultFunction);
  await database.pool.query(faultTrigger);
  try {
    expect((await POST(request(body, token.secret, key))).status).toBe(503);
    expect(
      (
        await database.pool.query(
          "SELECT count(*)::int AS n FROM task_launch_intents WHERE task_id=$1",
          [body.taskId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await database.pool.query(
          "SELECT status FROM librarian_operations WHERE turn_id=$1",
          [turnId],
        )
      ).rows[0].status,
    ).toBe("admitted");
  } finally {
    await database.pool.query(
      "DROP TRIGGER launch_audit_fault ON token_audit_log",
    );
    await database.pool.query("DROP FUNCTION launch_audit_fault()");
  }
  const recovered = await POST(request(body, token.secret, key));
  const receipt = await recovered.json();

  expect(recovered.status).toBe(202);
  expect(receipt).toMatchObject({
    schemaVersion: 1,
    basis: "automatic",
    taskId: body.taskId,
  });
  expect(
    (
      await database.pool.query(
        "SELECT status FROM librarian_operations WHERE turn_id=$1",
        [turnId],
      )
    ).rows[0].status,
  ).toBe("succeeded");
  await database.pool.query(faultFunction);
  await database.pool.query(faultTrigger);
  try {
    const unavailable = await read(receipt.intentId, token.secret);

    expect(unavailable.status).toBe(503);
    expect(await unavailable.json()).toMatchObject({
      details: { reason: "launch_storage_unavailable" },
    });
  } finally {
    await database.pool.query(
      "DROP TRIGGER launch_audit_fault ON token_audit_log",
    );
    await database.pool.query("DROP FUNCTION launch_audit_fault()");
  }
  expect(await (await read(receipt.intentId, token.secret)).json()).toEqual(
    receipt,
  );
});

it.each([1, 2])(
  "IT-EXAS-03 routes qualified task work through the real token intent owner v%i",
  async (schemaVersion) => {
    const { taskId } = await input();

    if (schemaVersion === 2) {
      const setPlacement = (value: boolean) =>
        database.pool.query(
          "UPDATE projects SET execution_host_auto_placement=$1 WHERE id=$2",
          [value, fixture.projectId],
        );

      await setPlacement(true);
      onTestFinished(async () => {
        await setPlacement(false);
      });
    }
    const { POST: launch } =
      await import("@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route");
    const db = database.db;
    const { projectId, userId } = fixture;
    const { agentId } = await seedAgentDefinition(db, {
      projectId,
      installedPath: root + "/assistant-agent-" + schemaVersion,
      terminalDelayMs: 0,
    });
    const { secret, tokenId } = await issueToken(
      {
        tokenKind: "user",
        ownerUserId: userId,
        projectId: null,
        name: "Assistant launch",
        scopes: [
          "agents:launch",
          "agents:read",
          "runs:launch",
          "runs:read",
          "tasks:update",
        ],
      },
      db,
    );
    const {
      items: [agent],
    } = await readAgentCatalog(db, projectId, await verifyToken(secret, db), {
      agentId,
      limit: 1,
    });

    await ready(taskId);
    const key = randomUUID();
    const body = {
      taskId,
      schemaVersion,
      expectedTaskRevision: 0,
      intent: "automatic",
      effectiveRevision: agent.effectiveRevision,
    };
    const send = () =>
      launch(request(body, secret, key), {
        params: Promise.resolve({ slug: projectId, agentId }),
      });
    const first = await send();
    const receipt = await first.json();

    expect(receipt).toMatchObject({
      nativeKind: "task_launch",
      nativeId: expect.any(String),
      status: "queued",
    });
    expect(first.status).toBe(202);
    expect(await (await send()).json()).toEqual(receipt);
    if (schemaVersion === 2) {
      const { rows } = await database.pool.query(
        "SELECT principal_kind,principal_id,state FROM task_launch_requests WHERE task_id=$1 AND id=$2",
        [taskId, receipt.nativeId],
      );

      expect(rows).toEqual([
        {
          principal_kind: "project_token",
          principal_id: tokenId,
          state: "pending_source",
        },
      ]);

      return;
    }
    const { rows } = await database.pool.query(
      "SELECT principal_kind,principal_id,basis->>'kind' AS admission FROM task_launch_intents WHERE task_id=$1 AND id=$2",
      [taskId, receipt.nativeId],
    );

    expect(rows).toEqual([
      {
        principal_kind: "project_token",
        principal_id: tokenId,
        admission: "automatic",
      },
    ]);
    const { assertTaskLaunchDispatchAuthority } =
      await import("@/lib/tasks/launch-dispatch-authority");
    const { taskLaunchIntents } = await import("@/lib/db/schema");
    const [intent] = await db
      .select()
      .from(taskLaunchIntents)
      .where(eq(taskLaunchIntents.id, receipt.nativeId));

    await database.pool.query(
      "UPDATE project_tokens SET scopes=$1 WHERE id=$2",
      [
        JSON.stringify([
          "runs:launch",
          "runs:read",
          "tasks:update",
          "agents:read",
        ]),
        tokenId,
      ],
    );
    await expect(
      getDb().transaction((tx) =>
        assertTaskLaunchDispatchAuthority(tx, intent),
      ),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });
    expect(
      (
        await database.pool.query(
          "SELECT id FROM runs WHERE task_launch_intent_id=$1",
          [receipt.nativeId],
        )
      ).rows,
    ).toHaveLength(0);
  },
  60000,
);

it("IT-EDGE-ISO-21 binds a v2 source-pending replay to its issuer and rechecks live receipt access", async () => {
  const host = await seedLocalHost(database.db);
  const [{ capabilities }] = await database.db
    .select({ capabilities: executionHosts.capabilities })
    .from(executionHosts)
    .where(eq(executionHosts.id, host.id));
  const [runner] = await database.db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, fixture.runnerId));
  await database.db
    .update(executionHosts)
    .set({
      capabilities: {
        ...capabilities,
        workspaceProtocol: [1],
        directProjectRunners: {
          checkedAt: new Date().toISOString(),
          revisions: { [runner.id]: projectRunnerRevision(runner) },
        },
      },
    })
    .where(eq(executionHosts.id, host.id));
  vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.hostKey);
  vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:1");
  onTestFinished(() => {
    vi.unstubAllEnvs();
  });
  const body = await input();

  await ready(body.taskId);
  const issuer = await issueToken(
    {
      projectId: fixture.projectId,
      name: randomUUID(),
      scopes: ["runs:launch", "runs:read"],
    },
    database.db,
  );
  const reader = await issueToken(
    {
      projectId: fixture.projectId,
      name: randomUUID(),
      scopes: ["runs:read"],
    },
    database.db,
  );
  const url = "http://localhost/api/v1/ext/task-launch-intents";
  const headers = (secret: string) => ({
    Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
    Authorization: `Bearer ${secret}`,
  });
  const preview = await OPTIONS(
    new Request(
      `${url}/options?${new URLSearchParams({
        taskId: body.taskId,
        flowId: fixture.flowId,
        runnerId: fixture.runnerId,
        placement: "pinned",
        executionHostId: host.id,
      })}`,
      { headers: headers(issuer.secret) },
    ),
  );

  expect(preview.status, await preview.clone().text()).toBe(200);
  const candidate = await preview.json();
  const launch = {
    taskId: body.taskId,
    flowId: fixture.flowId,
    runnerId: fixture.runnerId,
    placement: candidate.placement,
    expectedTaskRevision: candidate.taskRevision,
    expectedSettingsToken: candidate.settingsToken,
  };

  const key = randomUUID();
  const mutation = (
    path: string,
    secret: string,
    requestId: string,
    payload: unknown,
  ) =>
    new Request(url + path, {
      method: "POST",
      headers: {
        ...headers(secret),
        "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
        "Idempotency-Key": requestId,
      },
      body: JSON.stringify(payload),
    });
  const submit = (secret = issuer.secret, payload = launch) =>
    POST(mutation("", secret, key, payload));
  const accepted = await submit();

  expect(accepted.status, await accepted.clone().text()).toBe(202);
  const receipt = await accepted.json();
  expect(receipt).toMatchObject({
    schemaVersion: 2,
    kind: "pendingSource",
    stateVersion: 1,
  });
  expect(await (await submit()).json()).toEqual(receipt);
  expect(
    (
      await submit(issuer.secret, {
        ...launch,
        expectedTaskRevision: launch.expectedTaskRevision + 1,
      })
    ).status,
  ).toBe(409);

  const [row] = (
    await database.pool.query(
      "SELECT id, principal_id, state, policy_version FROM task_launch_requests WHERE task_id=$1",
      [body.taskId],
    )
  ).rows;
  expect(row).toMatchObject({
    id: receipt.requestId,
    principal_id: issuer.tokenId,
    state: "pending_source",
    policy_version: 2,
  });
  expect(
    (
      await database.pool.query("SELECT id FROM runs WHERE task_id=$1", [
        body.taskId,
      ])
    ).rowCount,
  ).toBe(0);

  const params = { params: Promise.resolve({ intentId: receipt.requestId }) };
  const path = "/" + receipt.requestId;
  const lookup = (secret: string) =>
    GET(new Request(url + path, { headers: headers(secret) }), params);
  expect((await lookup(issuer.secret)).status).toBe(200);
  expect(await (await lookup(reader.secret)).json()).toEqual(receipt);
  const cancelKey = randomUUID();
  const cancel = (secret: string) =>
    CANCEL(
      mutation(path + "/cancel", secret, cancelKey, {
        expectedStateVersion: 1,
      }),
      params,
    );

  expect((await cancel(reader.secret)).status).toBe(403);
  const cancelled = await cancel(issuer.secret);
  expect(cancelled.status, await cancelled.clone().text()).toBe(200);
  expect(await (await cancel(issuer.secret)).json()).toEqual(
    await cancelled.json(),
  );
  const after = await database.pool.query(
    "SELECT state, state_version FROM task_launch_requests WHERE task_id=$1",
    [body.taskId],
  );
  expect(after.rows).toEqual([{ state: "cancelled", state_version: "2" }]);
  await database.pool.query(
    "UPDATE project_tokens SET revoked_at=clock_timestamp() WHERE id=$1",
    [issuer.tokenId],
  );
  expect((await lookup(issuer.secret)).status).toBe(401);
  expect((await submit()).status).toBe(401);
});

it(
  "IT-EDGE-ISO-21 enforces protected external task launch ownership, lost-202 replay, reauthorization, and native retirement",
  async () => {
    const bootHostForPlatform = async (
      hostRoot: string,
      runnerId: string,
    ): Promise<{
      url: string;
      capability: { hostKey: string; bootId: string; storeId: string };
      launches: () => number;
      stop: () => Promise<void>;
    }> => {
      if (process.platform === "darwin") {
        const nativeHostModule = fileURLToPath(
          new URL(
            "../../../test-support/darwin-isolation/host.mts",
            import.meta.url,
          ),
        );
        const { bootNativeHost } = (await import(
          /* @vite-ignore */ nativeHostModule
        )) as typeof import("@/test-support/darwin-isolation/host-contract.d.mts");

        return bootNativeHost(hostRoot, runnerId);
      }
      const { startRealSupervisor } = await import(
        "@/test-support/real-supervisor"
      );
      const sup = await startRealSupervisor({
        runtimeRoot: path.join(hostRoot, "runtime"),
        stateDir: path.join(hostRoot, "db"),
        workspaceRoots: [path.join(hostRoot, "worktrees"), fixture.repo],
        fixtureAdapters: ["codex"],
      });
      const stateDbPath = path.join(hostRoot, "db", "state.sqlite");
      const capResponse = await fetch(new URL("/capabilities", sup.url), {
        headers: { "x-maister-capability-profile": "2" },
      });

      expect(capResponse.ok).toBe(true);
      const capabilities = (await capResponse.json()) as {
        identity: { hostKey: string; bootId: string; storeId: string };
      };

      expect(capabilities.identity).toMatchObject({
        hostKey: expect.any(String),
        bootId: expect.any(String),
        storeId: expect.any(String),
      });

      return {
        url: sup.url,
        capability: capabilities.identity,
        launches: () => {
          const hostDb = new DatabaseSync(stateDbPath, { readOnly: true });

          try {
            const row = hostDb
              .prepare(
                "SELECT COUNT(*) AS count FROM command_receipts WHERE kind IN ('session.create', 'workspace.run') AND phase IN ('accepted', 'completed')",
              )
              .get() as { count: number };

            return Number(row.count);
          } finally {
            hostDb.close();
          }
        },
        stop: () => sup.stop(),
      };
    };
    const { declareExecutionHostRegistryWriter } = await import(
      "@/lib/db/stage-d-writer-capability"
    );
    const { ensurePrimaryExecutionDataPlane } = await import(
      "@/lib/execution-host/event-plane"
    );
    const { stopRuntimeEventConsumers } = await import(
      "@/lib/execution-host/events/consumer"
    );
    const { canonicalProjectors } = await import(
      "@/lib/execution-host/events/projection-runtime"
    );
    const { startProjectionWorker } = await import(
      "@/lib/execution-host/events/projection-worker"
    );
    const { resetRegistrarStateForTests } = await import(
      "@/lib/execution-host/registrar"
    );
    const { resetResolverForTests } = await import(
      "@/lib/execution-host/resolver"
    );
    const {
      platformRuntimeSettings,
      projects,
      runs,
      taskLaunchIntents,
      taskLaunchRequests,
    } = await import("@/lib/db/schema");
    const { acceptVersionedInteractiveTaskLaunch, taskLaunchV2Preview } =
      await import("@/lib/tasks/launch-v2");
    const { reconcilePendingTaskLaunchSources } = await import(
      "@/lib/tasks/launch-v2-source"
    );
    const { dispatchTaskLaunchIntent } = await import(
      "@/lib/tasks/launch-dispatch"
    );
    const { POST: launchAgentExt } = await import(
      "@/app/api/v1/ext/projects/[slug]/agents/[agentId]/launches/route"
    );
    const { POST: opLookup } = await import(
      "@/app/api/v1/ext/operations/lookup/route"
    );
    const { GET: opGet } = await import(
      "@/app/api/v1/ext/operations/[operationId]/route"
    );
    const { operationIdentity } = await import(
      "@/lib/tokens/external-operation-key"
    );

    const { mkdtemp, realpath } = await import("node:fs/promises");
    const nativeRoot = await realpath(await mkdtemp("/tmp/ms-t33."));

    await mkdir(path.join(nativeRoot, "worktrees"), { recursive: true });
    await mkdir(path.join(nativeRoot, "runtime"), { recursive: true });

    vi.stubEnv("DB_URL", database.databaseUrl);
    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ [fixture.projectId]: fixture.repo }),
    );
    vi.stubEnv("MAISTER_WORKTREES_ROOT", path.join(nativeRoot, "worktrees"));
    vi.stubEnv("MAISTER_RUNTIME_ROOT", path.join(nativeRoot, "runtime"));

    const host = await bootHostForPlatform(nativeRoot, fixture.runnerId);
    const projection = startProjectionWorker({
      db: database.db,
      projectors: canonicalProjectors,
    });
    const [baselineSettings] = await database.db
      .select()
      .from(platformRuntimeSettings)
      .where(eq(platformRuntimeSettings.id, "singleton"));
    const [baselineProject] = await database.db
      .select({
        defaultExecutionHostId: projects.defaultExecutionHostId,
        isolationPolicy: projects.isolationPolicy,
        isolationRevision: projects.isolationRevision,
      })
      .from(projects)
      .where(eq(projects.id, fixture.projectId));

    try {
      resetRegistrarStateForTests();
      resetResolverForTests();
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", host.capability.hostKey);
      vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS", "1");
      vi.stubEnv("MAISTER_SUPERVISOR_URL", host.url);

      const registered = await ensurePrimaryExecutionDataPlane({
        db: database.db,
        refreshDirectRunners: false,
      });

      expect(registered.status).toBe("registered");
      if (registered.status !== "registered")
        throw new Error("Expected native host registration");
      const [runner] = await database.db
        .select()
        .from(platformAcpRunners)
        .where(eq(platformAcpRunners.id, fixture.runnerId));

      await database.db.transaction(async (tx) => {
        await declareExecutionHostRegistryWriter(tx);
        await tx
          .update(executionHosts)
          .set({
            capabilities: {
              ...registered.host.capabilities,
              directProjectRunners: {
                checkedAt: new Date().toISOString(),
                revisions: { [runner.id]: projectRunnerRevision(runner) },
              },
            },
          })
          .where(eq(executionHosts.id, registered.host.id));
      });
      await database.db
        .update(projects)
        .set({ defaultExecutionHostId: registered.host.id })
        .where(eq(projects.id, fixture.projectId));

      const v1Token = await issueToken(
        {
          projectId: fixture.projectId,
          name: "T33 v1 token",
          scopes: ["runs:launch", "runs:read"],
        },
        database.db,
      );
      const launchOnlyToken = await issueToken(
        {
          projectId: fixture.projectId,
          name: "T33 launch only",
          scopes: ["runs:launch"],
        },
        database.db,
      );
      const outsideUser = await seedActiveUser(database.db);
      const outsideToken = await issueToken(
        {
          projectId: null,
          tokenKind: "user",
          ownerUserId: outsideUser,
          name: "T33 outside",
          scopes: ["runs:read", "runs:launch"],
        },
        database.db,
      );
      const userLaunchToken = await issueToken(
        {
          tokenKind: "user",
          ownerUserId: fixture.userId,
          projectId: null,
          name: "T33 user agent launch",
          scopes: [
            "agents:launch",
            "agents:read",
            "runs:launch",
            "runs:read",
            "tasks:update",
          ],
        },
        database.db,
      );
      const { agentId } = await seedAgentDefinition(database.db, {
        projectId: fixture.projectId,
        installedPath: path.join(nativeRoot, "t33-agent-pkg"),
        terminalDelayMs: 0,
      });
      const {
        items: [catalogAgent],
      } = await readAgentCatalog(
        database.db,
        fixture.projectId,
        await verifyToken(userLaunchToken.secret, database.db),
        { agentId, limit: 1 },
      );

      // 1. Admit v1 intent, v2 request, and task-bound external agent launch prior to active protection.
      const v1Input = await input();
      const v2Input = await input();
      const agentTaskInput = await input();

      await ready(v1Input.taskId);
      await ready(v2Input.taskId);
      await ready(agentTaskInput.taskId);

      const v1Key = randomUUID();
      const v1Res = await POST(request(v1Input, v1Token.secret, v1Key));

      expect(v1Res.status, await v1Res.clone().text()).toBe(202);
      const v1Receipt = await v1Res.json();

      const v2Url = "http://localhost/api/v1/ext/task-launch-intents";
      const v2Headers = (secret: string) => ({
        Accept: TASK_LAUNCH_V2_MEDIA_TYPE,
        Authorization: `Bearer ${secret}`,
      });
      const v2Preview = await OPTIONS(
        new Request(
          `${v2Url}/options?${new URLSearchParams({
            taskId: v2Input.taskId,
            flowId: fixture.flowId,
            runnerId: fixture.runnerId,
            placement: "pinned",
            executionHostId: registered.host.id,
          })}`,
          { headers: v2Headers(v1Token.secret) },
        ),
      );

      expect(v2Preview.status, await v2Preview.clone().text()).toBe(200);
      const v2Options = await v2Preview.json();
      const v2Body = {
        taskId: v2Input.taskId,
        flowId: fixture.flowId,
        runnerId: fixture.runnerId,
        placement: v2Options.placement,
        expectedTaskRevision: v2Options.taskRevision,
        expectedSettingsToken: v2Options.settingsToken,
      };
      const v2Key = randomUUID();
      const v2Req = (
        pathSuffix: string,
        secret: string,
        key: string,
        payload: unknown,
      ) =>
        new Request(v2Url + pathSuffix, {
          method: "POST",
          headers: {
            ...v2Headers(secret),
            "Content-Type": TASK_LAUNCH_V2_MEDIA_TYPE,
            "Idempotency-Key": key,
          },
          body: JSON.stringify(payload),
        });
      const v2Res = await POST(v2Req("", v1Token.secret, v2Key, v2Body));

      expect(v2Res.status, await v2Res.clone().text()).toBe(202);
      const v2Receipt = await v2Res.json();

      const agentKey = randomUUID();
      const agentDestination = `/api/v1/ext/projects/${fixture.projectId}/agents/${encodeURIComponent(agentId)}/launches`;
      const agentBody = {
        taskId: agentTaskInput.taskId,
        schemaVersion: 2,
        expectedTaskRevision: 0,
        intent: "automatic",
        effectiveRevision: catalogAgent.effectiveRevision,
      };
      const agentRes = await launchAgentExt(
        request(agentBody, userLaunchToken.secret, agentKey),
        { params: Promise.resolve({ slug: fixture.projectId, agentId }) },
      );

      expect(agentRes.status, await agentRes.clone().text()).toBe(202);
      const agentReceipt = await agentRes.json();
      const expectedOpIdentity = operationIdentity(userLaunchToken.tokenId, {
        kind: "externalAgentLaunch",
        version: 1,
        destination: agentDestination,
        key: agentKey,
      });

      const [opRow] = (
        await database.pool.query(
          `SELECT integration_scope_key, operation_kind, operation_version, destination_key, idempotency_key
           FROM external_operations WHERE id = $1`,
          [agentReceipt.operationId],
        )
      ).rows;

      expect(opRow).toEqual({
        integration_scope_key: expectedOpIdentity.integrationScopeKey,
        operation_kind: "externalAgentLaunch",
        operation_version: 1,
        destination_key: agentDestination,
        idempotency_key: expectedOpIdentity.idempotencyKey,
      });

      // 2. Activate platform & project isolation on the real Darwin native host.
      await database.db.transaction(async (tx) => {
        await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
        await tx.execute(sql`
          UPDATE platform_runtime_settings
          SET isolation_admission_state = 'active'
          WHERE id = 'singleton'
        `);
        await tx.execute(sql`
          UPDATE projects
          SET isolation_revision = ${baselineProject.isolationRevision + 1n},
              isolation_policy = '{"required":true,"network":"none"}'::jsonb
          WHERE id = ${fixture.projectId}
        `);
      });

      // Fresh external v1 and v2 task launches refuse pre-checkout with 409 launch_isolation_unavailable.
      const freshV1 = await input();
      const freshV2 = await input();

      await ready(freshV1.taskId);
      await ready(freshV2.taskId);
      const refusedV1 = await POST(request(freshV1, v1Token.secret));

      expect(refusedV1.status).toBe(409);
      expect(await refusedV1.json()).toMatchObject({
        details: { reason: "launch_isolation_unavailable" },
      });
      const refusedV2Preview = await OPTIONS(
        new Request(
          `${v2Url}/options?${new URLSearchParams({
            taskId: freshV2.taskId,
            flowId: fixture.flowId,
            runnerId: fixture.runnerId,
            placement: "pinned",
            executionHostId: registered.host.id,
          })}`,
          { headers: v2Headers(v1Token.secret) },
        ),
      );
      const refusedV2Opts = await refusedV2Preview.json();
      const refusedV2 = await POST(
        v2Req("", v1Token.secret, randomUUID(), {
          taskId: freshV2.taskId,
          flowId: fixture.flowId,
          runnerId: fixture.runnerId,
          placement: refusedV2Opts.placement,
          expectedTaskRevision: refusedV2Opts.taskRevision,
          expectedSettingsToken: refusedV2Opts.settingsToken,
        }),
      );

      expect(refusedV2.status).toBe(409);
      expect(await refusedV2.json()).toMatchObject({
        details: { reason: "launch_isolation_unavailable" },
      });
      expect(host.launches()).toBe(0);
      expect(
        (
          await database.pool.query(
            "SELECT id FROM runs WHERE task_id = ANY($1::text[])",
            [[freshV1.taskId, freshV2.taskId]],
          )
        ).rowCount,
      ).toBe(0);

      // Lost-202 replay & changed-content 409 under active isolation.
      expect(await (await POST(request(v1Input, v1Token.secret, v1Key))).json()).toEqual(
        v1Receipt,
      );
      expect(
        (
          await POST(
            request({ ...v1Input, autoPromote: true }, v1Token.secret, v1Key),
          )
        ).status,
      ).toBe(409);
      expect(
        await (await POST(v2Req("", v1Token.secret, v2Key, v2Body))).json(),
      ).toEqual(v2Receipt);
      expect(
        (
          await POST(
            v2Req("", v1Token.secret, v2Key, {
              ...v2Body,
              expectedTaskRevision: v2Body.expectedTaskRevision + 1,
            }),
          )
        ).status,
      ).toBe(409);
      expect(
        await (
          await launchAgentExt(
            request(agentBody, userLaunchToken.secret, agentKey),
            { params: Promise.resolve({ slug: fixture.projectId, agentId }) },
          )
        ).json(),
      ).toEqual(agentReceipt);
      expect(
        (
          await launchAgentExt(
            request(
              { ...agentBody, expectedTaskRevision: 1 },
              userLaunchToken.secret,
              agentKey,
            ),
            { params: Promise.resolve({ slug: fixture.projectId, agentId }) },
          )
        ).status,
      ).toBe(409);

      // Lookup reauthorization: 403 missing scope, 404 outside/role-downgraded, 401 revoked.
      expect((await read(v1Receipt.intentId, launchOnlyToken.secret)).status).toBe(403);
      expect((await read(v1Receipt.intentId, outsideToken.secret)).status).toBe(404);
      expect(
        (
          await GET(
            new Request(`${v2Url}/${v2Receipt.requestId}`, {
              headers: v2Headers(launchOnlyToken.secret),
            }),
            { params: Promise.resolve({ intentId: v2Receipt.requestId }) },
          )
        ).status,
      ).toBe(403);
      expect(
        (
          await GET(
            new Request(`${v2Url}/${v2Receipt.requestId}`, {
              headers: v2Headers(outsideToken.secret),
            }),
            { params: Promise.resolve({ intentId: v2Receipt.requestId }) },
          )
        ).status,
      ).toBe(404);

      const lookupTuple = {
        kind: "externalAgentLaunch",
        version: 1,
        destination: agentDestination,
        key: agentKey,
      };
      const lookupOp = (secret: string) =>
        opLookup(
          new Request("http://localhost/api/v1/ext/operations/lookup", {
            method: "POST",
            headers: {
              Authorization: `Bearer ${secret}`,
              "Content-Type": "application/json",
            },
            body: JSON.stringify(lookupTuple),
          }),
        );
      const getOp = (secret: string) =>
        opGet(
          new Request(
            `http://localhost/api/v1/ext/operations/${agentReceipt.operationId}`,
            { headers: { Authorization: `Bearer ${secret}` } },
          ),
          { params: Promise.resolve({ operationId: agentReceipt.operationId }) },
        );

      expect((await lookupOp(userLaunchToken.secret)).status).toBe(200);
      expect((await getOp(outsideToken.secret)).status).toBe(404);

      const [{ role: originalGlobalRole }] = (
        await database.pool.query("SELECT role FROM users WHERE id=$1", [
          fixture.userId,
        ])
      ).rows;
      await database.pool.query(
        "UPDATE users SET role='member' WHERE id=$1",
        [fixture.userId],
      );
      await database.pool.query(
        "UPDATE project_members SET role='viewer' WHERE user_id=$1 AND project_id=$2",
        [fixture.userId, fixture.projectId],
      );
      try {
        expect((await lookupOp(userLaunchToken.secret)).status).toBe(404);
        expect((await getOp(userLaunchToken.secret)).status).toBe(404);
      } finally {
        await database.pool.query(
          "UPDATE project_members SET role='admin' WHERE user_id=$1 AND project_id=$2",
          [fixture.userId, fixture.projectId],
        );
        await database.pool.query(
          "UPDATE users SET role=$1 WHERE id=$2",
          [originalGlobalRole, fixture.userId],
        );
      }

      // Cancel v1 intent & v2 request cleanly.
      const v1Cancel = await CANCEL(
        request({ expectedStateVersion: v1Receipt.stateVersion }, v1Token.secret),
        { params: Promise.resolve({ intentId: v1Receipt.intentId }) },
      );

      expect(v1Cancel.status).toBe(200);
      expect(await v1Cancel.json()).toMatchObject({ state: "cancelled" });

      const v2Cancel = await CANCEL(
        v2Req(`/${v2Receipt.requestId}/cancel`, v1Token.secret, randomUUID(), {
          expectedStateVersion: 1,
        }),
        { params: Promise.resolve({ intentId: v2Receipt.requestId }) },
      );

      expect(v2Cancel.status).toBe(200);
      const [cancelledV2] = await database.db
        .select({ state: taskLaunchRequests.state })
        .from(taskLaunchRequests)
        .where(eq(taskLaunchRequests.id, v2Receipt.requestId));

      expect(cancelledV2.state).toBe("cancelled");

      // Revoke tokens -> 401 on subsequent lookup & replay.
      await database.pool.query(
        "UPDATE project_tokens SET revoked_at = clock_timestamp() WHERE id = ANY($1::text[])",
        [[v1Token.tokenId, userLaunchToken.tokenId]],
      );
      expect((await read(v1Receipt.intentId, v1Token.secret)).status).toBe(401);
      expect((await lookupOp(userLaunchToken.secret)).status).toBe(401);
      expect((await POST(request(v1Input, v1Token.secret, v1Key))).status).toBe(401);

      // 3. Protected interactive v2 Flow launch executes on the real Darwin native host and retires cleanly.
      const authzModule = await import("@/lib/authz");
      const { interactiveTaskLaunchPrincipal } = await import(
        "@/lib/tasks/admission-types"
      );
      const { recoverExecutionCommands } = await import(
        "@/lib/execution-host/recovery"
      );
      const { mkdir: mkdirFs, writeFile } = await import("node:fs/promises");

      const offlinePkgInstallId = randomUUID();
      const offlinePkgDir = path.join(nativeRoot, "offline-package");
      const offlineAgentSource = path.join(
        offlinePkgDir,
        "maister-agents",
        "coder.md",
      );
      const offlineAgentId = "offline-qualification:coder";

      await mkdirFs(path.dirname(offlineAgentSource), { recursive: true });
      await writeFile(
        offlineAgentSource,
        "---\nname: Coder\ndescription: Qualification editor\nkind: code_delivery\nmode: session\nworkspace: worktree\nplatform_mcp: false\ntriggers: [manual]\nrisk_tier: read_only\n---\nEdit the assigned workspace.\n",
      );
      await database.pool.query(
        "INSERT INTO package_installs(id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status) VALUES($1,'local','offline-qualification','v1','fixture-revision','{}','fixture',$2,'Installed','trusted')",
        [offlinePkgInstallId, offlinePkgDir],
      );
      await database.pool.query(
        "INSERT INTO project_package_attachments(id,project_id,package_install_id,package_name) VALUES($1,$2,$3,'offline-qualification')",
        [randomUUID(), fixture.projectId, offlinePkgInstallId],
      );
      await database.pool.query(
        "INSERT INTO agents(id,package_name,version_label,origin,name,description,workspace,mode,triggers,risk_tier,source_path,enabled) VALUES($1,'offline-qualification','v1','authored','Coder','Qualification editor','worktree','session','[\"manual\"]','read_only',$2,true)",
        [offlineAgentId, offlineAgentSource],
      );
      await database.pool.query(
        "INSERT INTO agent_project_links(id,agent_id,project_id) VALUES($1,$2,$3)",
        [randomUUID(), offlineAgentId, fixture.projectId],
      );

      vi.spyOn(authzModule, "requireActiveSession").mockResolvedValueOnce({
        id: fixture.userId,
        accountStatus: "active",
        role: "admin",
        mustChangePassword: false,
      });
      const interactivePrincipal = await interactiveTaskLaunchPrincipal();
      const protectedTaskId = randomUUID();

      await database.db.insert(tasks).values({
        id: protectedTaskId,
        projectId: fixture.projectId,
        number: ++sequence,
        title: "Protected interactive launch",
        prompt: "Edit the assigned file.",
        qualificationMode: "required",
      });
      await ready(protectedTaskId);

      const protectedSelection = {
        agentId: offlineAgentId,
        runnerId: fixture.runnerId,
        workspace: "worktree" as const,
        placement: {
          kind: "pinned" as const,
          executionHostId: registered.host.id,
        },
      };
      const protectedPreview = await taskLaunchV2Preview(
        database.db,
        protectedTaskId,
        protectedSelection,
      );

      if (process.platform === "darwin") {
        expect(
          protectedPreview.isolation.slots[0],
          JSON.stringify({
            isolation: protectedPreview.isolation,
            workspaceProtocol: registered.host.capabilities.workspaceProtocol,
          }),
        ).toMatchObject({ eligible: true });
        const protectedReceipt = await acceptVersionedInteractiveTaskLaunch(
          database.db,
          interactivePrincipal,
          {
            taskId: protectedTaskId,
            agentId: offlineAgentId,
            runnerId: fixture.runnerId,
            workspace: "worktree",
            placement: protectedPreview.placement,
            expectedTaskRevision: protectedPreview.taskRevision,
            expectedSettingsToken: protectedPreview.settingsToken,
          },
          randomUUID(),
        );

        await reconcilePendingTaskLaunchSources(database.db);
        await dispatchTaskLaunchIntent(
          database.db,
          protectedReceipt.requestId,
        );
        const [protectedIntent] = await database.db
          .select({ runId: taskLaunchIntents.runId })
          .from(taskLaunchIntents)
          .where(eq(taskLaunchIntents.id, protectedReceipt.requestId));

        expect(protectedIntent.runId).toBeTruthy();
        const protectedRunId = protectedIntent.runId!;

        await vi.waitUntil(
          async () => {
            const [row] = await database.db
              .select({ status: runs.status })
              .from(runs)
              .where(eq(runs.id, protectedRunId));

            if (row?.status === "Pending") {
              await recoverExecutionCommands({ db: database.db, graceMs: 0 });
              await dispatchTaskLaunchIntent(
                database.db,
                protectedReceipt.requestId,
              );

              return false;
            }

            return row?.status === "Review" || row?.status === "Done";
          },
          { timeout: 25_000, interval: 150 },
        );

        const retirementModule = fileURLToPath(
          new URL(
            "../../../test-support/darwin-isolation/retirement.mts",
            import.meta.url,
          ),
        );
        const { verifyNativeRetirement } = (await import(
          /* @vite-ignore */ retirementModule
        )) as {
          verifyNativeRetirement: (
            db: typeof database.db,
            supervisor: typeof host,
            runId: string,
          ) => Promise<void>;
        };

        await verifyNativeRetirement(database.db, host, protectedRunId);
        expect(host.launches()).toBeGreaterThanOrEqual(1);

        // Outside principal cannot read the protected interactive receipt (404 concealment),
        // and a same-project read-only token reads 200 without mutation rights.
        const validReadToken = await issueToken(
          {
            projectId: fixture.projectId,
            name: "T33 valid read",
            scopes: ["runs:read"],
          },
          database.db,
        );
        const foreignRead = await GET(
          new Request(`${v2Url}/${protectedReceipt.requestId}`, {
            headers: v2Headers(outsideToken.secret),
          }),
          { params: Promise.resolve({ intentId: protectedReceipt.requestId }) },
        );

        expect(foreignRead.status).toBe(404);
        const sameProjectRead = await GET(
          new Request(`${v2Url}/${protectedReceipt.requestId}`, {
            headers: v2Headers(validReadToken.secret),
          }),
          { params: Promise.resolve({ intentId: protectedReceipt.requestId }) },
        );

        expect(sameProjectRead.status).toBe(200);
        expect(
          (
            await CANCEL(
              v2Req(
                `/${protectedReceipt.requestId}/cancel`,
                validReadToken.secret,
                randomUUID(),
                { expectedStateVersion: 1 },
              ),
              {
                params: Promise.resolve({
                  intentId: protectedReceipt.requestId,
                }),
              },
            )
          ).status,
        ).toBe(403);
      } else {
        expect(protectedPreview.isolation.slots[0]).toMatchObject({
          eligible: false,
          reason: "launch_isolation_unavailable",
        });
        await expect(
          acceptVersionedInteractiveTaskLaunch(
            database.db,
            interactivePrincipal,
            {
              taskId: protectedTaskId,
              agentId: offlineAgentId,
              runnerId: fixture.runnerId,
              workspace: "worktree",
              placement: protectedPreview.placement,
              expectedTaskRevision: protectedPreview.taskRevision,
              expectedSettingsToken: protectedPreview.settingsToken,
            },
            randomUUID(),
          ),
        ).rejects.toMatchObject({
          code: "PRECONDITION",
          details: { reason: "launch_isolation_unavailable" },
        });
        expect(host.launches()).toBe(0);
        expect(
          (
            await database.pool.query(
              "SELECT id FROM runs WHERE task_id = $1",
              [protectedTaskId],
            )
          ).rowCount,
        ).toBe(0);
        expect((await GET(new Request(`${v2Url}/${v2Receipt.requestId}`, { headers: v2Headers(outsideToken.secret) }), { params: Promise.resolve({ intentId: v2Receipt.requestId }) })).status).toBe(404);
      }
    } finally {
      await stopRuntimeEventConsumers().catch(() => {});
      await projection.stop().catch(() => {});
      await host.stop().catch(() => {});
      resetRegistrarStateForTests();
      resetResolverForTests();
      try {
        await database.db.transaction(async (tx) => {
          const [currentProject] = await tx
            .select({
              isolationRevision: projects.isolationRevision,
              isolationPolicy: projects.isolationPolicy,
              defaultExecutionHostId: projects.defaultExecutionHostId,
            })
            .from(projects)
            .where(eq(projects.id, fixture.projectId));

          if (currentProject) {
            await tx.execute(sql`SET LOCAL maister.isolation_writer = 'v1'`);
            const policyChanged =
              currentProject.isolationPolicy !== null ||
              baselineProject.isolationPolicy !== null;
            if (policyChanged) {
              await tx.execute(sql`
                UPDATE projects
                SET default_execution_host_id = ${baselineProject.defaultExecutionHostId},
                    isolation_revision = ${currentProject.isolationRevision + 1n},
                    isolation_policy = ${baselineProject.isolationPolicy === null ? null : JSON.stringify(baselineProject.isolationPolicy)}::jsonb
                WHERE id = ${fixture.projectId}
              `);
            } else if (
              currentProject.defaultExecutionHostId !==
              baselineProject.defaultExecutionHostId
            ) {
              await tx.execute(sql`
                UPDATE projects
                SET default_execution_host_id = ${baselineProject.defaultExecutionHostId}
                WHERE id = ${fixture.projectId}
              `);
            }
          }
          await tx.execute(sql`TRUNCATE platform_runtime_settings`);
          await tx.insert(platformRuntimeSettings).values(baselineSettings);
        });
      } finally {
        vi.unstubAllEnvs();
        await rm(nativeRoot, { recursive: true, force: true }).catch(() => {});
      }
    }
  },
  120_000,
);
