import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { eq } from "drizzle-orm";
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

vi.mock("@/lib/db/client", () => ({ getDb: () => database.db }));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "task_launch_external",
  });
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
