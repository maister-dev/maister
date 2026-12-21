import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";

import { afterAll, beforeAll, it, expect, vi, onTestFinished } from "vitest";

import { seedPushCallback } from "@/test-support/external-callback";
import { seedPlacedGraphRun } from "@/test-support/graph-run-seed";
import { issueToken } from "@/lib/tokens/issue";
import {
  startMainPostgresTestDb,
  type StartedPostgresTestDb,
} from "@/test-support/pg-container";

let database: StartedPostgresTestDb;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => database.db,
}));
vi.mock("next/server", async (original) => ({
  ...(await original<typeof import("next/server")>()),
  after: vi.fn(),
}));

beforeAll(async () => {
  database = await startMainPostgresTestDb({
    databaseName: "external_signals",
  });
}, 180000);

afterAll(async () => {
  await database?.stop();
});

it("IT-EXSG-02 binds push callbacks to the issuer, publication generation and current deadline", async () => {
  const { GET: lookup } =
    await import("@/app/api/v1/ext/projects/[slug]/waits/callback/route");
  const { GET: status } =
    await import("@/app/api/v1/ext/runs/[runId]/waits/[waitId]/status/route");
  const { POST: signal } =
    await import("@/app/api/v1/ext/runs/[runId]/waits/[waitId]/signal/route");
  const { slug, runId, projectId, runtimeRoot, worktreePath } =
    await seedPlacedGraphRun(database.db, {}, { flowRevision: true });

  onTestFinished(async () => {
    await Promise.all(
      [runtimeRoot, worktreePath].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });
  const { pool } = database;
  const issue = (name: string) =>
    issueToken({ projectId, name, scopes: ["waits:signal"] }, database.db);
  const token = await issue("CI");
  const other = await issue("unrelated");
  const { head, ref, reserve } = await seedPushCallback(
    pool,
    projectId,
    runId,
    token.tokenId,
  );
  const waitId = await reserve(1);
  const url = "http://localhost/api/v1/ext/";
  const headers = (secret: string) => ({
    authorization: "Bearer " + secret,
    "X-Maister-MCP-Profile": "project-integration",
  });
  const callback = (secret: string) =>
    lookup(
      new Request(
        url +
          "projects/" +
          slug +
          "/waits/callback?" +
          new URLSearchParams({
            signal: "build",
            ref,
            headSha: head,
            providerExecutionId: "one",
          }),
        { headers: headers(secret) },
      ),
      { params: Promise.resolve({ slug }) },
    );
  const context = { params: Promise.resolve({ runId, waitId }) };
  const base = url + "runs/" + runId + "/waits/" + waitId;
  const send = (secret: string, headSha: string) =>
    signal(
      new Request(base + "/signal", {
        method: "POST",
        headers: {
          ...headers(secret),
          "Idempotency-Key": randomUUID(),
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ name: "build", outcome: "success", headSha }),
      }),
      context,
    );
  const read = (secret: string) =>
    status(
      new Request(base + "/status", { headers: headers(secret) }),
      context,
    );

  expect(await (await callback(token.secret)).json()).toEqual({
    runId,
    waitId,
  });
  expect((await callback(other.secret)).status).toBe(404);
  expect((await send(other.secret, head)).status).toBe(403);
  expect((await read(other.secret)).status).toBe(404);
  expect(await (await read(token.secret)).json()).toMatchObject({
    reservation: "reserved",
    head,
    delivery: "pending",
  });
  expect(await (await send(token.secret, "b".repeat(40))).json()).toMatchObject(
    { details: { reason: "wait_wrong_head" } },
  );
  await pool.query(
    "UPDATE run_waits SET reserved_until=clock_timestamp()-interval '1 second' WHERE id=$1",
    [waitId],
  );
  expect((await callback(token.secret)).status).toBe(404);
  expect(await (await read(token.secret)).json()).toMatchObject({
    reservation: "expired",
    delivery: "failed",
    application: "not_applied",
  });
  expect((await send(token.secret, head)).status).toBe(409);
  await reserve(2);
  expect(await (await callback(token.secret)).json()).toMatchObject({
    details: { reason: "wait_callback_ambiguous" },
  });
});

it("IT-EXSG-03 binds preview to the credential, endpoint, action and both revisions", async () => {
  const { NextRequest } = await import("next/server");
  const { seedActiveUser } = await import("@/test-support/librarian-seed");
  const { issueUserAccessToken } = await import("@/lib/tokens/issue");
  const { GET, POST } =
    await import("@/app/api/v1/ext/notification-subscriptions/route");
  const { PATCH, DELETE } =
    await import("@/app/api/v1/ext/notification-subscriptions/[subscriptionId]/route");
  const ownerUserId = await seedActiveUser(database.db);
  const issue = (name: string) =>
    issueUserAccessToken(
      { ownerUserId, name, scopes: ["notifications:subscriptions"] },
      database.db,
    );
  const token = await issue("agent one"),
    other = await issue("agent two");
  const base = "http://localhost/api/v1/ext/notification-subscriptions";
  const req = (
    method: string,
    body?: unknown,
    path = "",
    secret = token.secret,
    headers: Record<string, string> = {},
  ) =>
    new NextRequest(base + path, {
      method,
      body: JSON.stringify(body),
      headers: {
        authorization: "Bearer " + secret,
        "content-type": "application/json",
        ...headers,
      },
    });
  const webhook = {
    url: "https://example.org/private-segment",
    signingSecretRef: "env:PRIVATE_KEY_NAME",
  };
  const input = {
    action: "create",
    purpose: "attention",
    eventTypes: ["attention.digest"],
    webhook,
  };

  expect(
    (
      await POST(
        req("POST", {
          transport: "webhook",
          eventTypes: input.eventTypes,
          webhook,
        }),
      )
    ).status,
  ).toBe(409);
  const { POST: preview } =
    await import("@/app/api/v1/ext/notification-subscriptions/preview/route");
  const review = async (body: unknown) => {
    const response = await preview(req("POST", body, "/preview"));

    expect(response.status).toBe(200);
    const receipt = await response.json();

    expect(JSON.stringify(receipt)).not.toMatch(
      /private-segment|PRIVATE_KEY_NAME/u,
    );

    return receipt.consentDigest as string;
  };
  const consentDigest = await review(input);
  const create = { ...input, consentDigest };

  expect((await POST(req("POST", create, "", other.secret))).status).toBe(409);
  expect(
    (
      await POST(
        req("POST", {
          ...create,
          webhook: { ...webhook, url: webhook.url + "/other" },
        }),
      )
    ).status,
  ).toBe(409);
  const previous = await (await POST(req("POST", create))).json();

  expect(previous).toMatchObject({
    enabled: true,
    maskedDestination: "example.org",
    intentRevision: 1,
    destinationRevision: 1,
  });
  expect(await (await POST(req("POST", create))).json()).toEqual(previous);
  const item = "/" + previous.subscriptionId;
  const ctx = {
    params: Promise.resolve({ subscriptionId: previous.subscriptionId }),
  };
  const replace = {
    ...input,
    action: "replace",
    previous,
    webhook: { ...webhook, url: webhook.url + "2" },
  };
  const reviewed = await Promise.all([review(replace), review(replace)]);
  const updates = await Promise.all(
    reviewed.map((digest) =>
      PATCH(req("PATCH", { ...replace, consentDigest: digest }, item), ctx),
    ),
  );

  expect(updates.map((r) => r.status).sort()).toEqual([200, 409]);
  const list = await (await GET(req("GET"))).json();

  expect(JSON.stringify(list)).not.toMatch(/private-segment|PRIVATE_KEY_NAME/u);
  expect(list.items).toHaveLength(1);
  const current = list.items[0];

  expect(current).toMatchObject({
    intentRevision: 2,
    destinationRevision: 2,
    connectionId: previous.connectionId,
  });
  const digest = await review({ action: "delete", previous: current });

  expect((await DELETE(req("DELETE", undefined, item), ctx)).status).toBe(409);
  expect(
    (
      await DELETE(
        req("DELETE", undefined, item, token.secret, {
          "if-match": '"2"',
          "X-Maister-Destination-Revision": "2",
          "X-Maister-Consent-Digest": digest,
        }),
        ctx,
      )
    ).status,
  ).toBe(204);
  expect((await (await GET(req("GET"))).json()).items).toHaveLength(0);
  const latest = { ...input, consentDigest: await review(input) };
  const confirmed = await (await POST(req("POST", latest))).json();

  await database.pool.query(
    "UPDATE webhook_subscriptions SET url=url||'/changed' WHERE id=(SELECT webhook_subscription_id FROM notification_subscriptions WHERE id=$1)",
    [confirmed.subscriptionId],
  );
  expect((await POST(req("POST", latest))).status).toBe(409);
});

it("IT-EXSG-04 keeps failed deliveries across replay and rechecks history, redemption and issuer rights", async () => {
  const { seedActiveUser, addProjectMember } =
    await import("@/test-support/librarian-seed");
  const { issueUserAccessToken } = await import("@/lib/tokens/issue");
  const { insertPersonalTarget } =
    await import("@/lib/notifications/subscriptions");
  const { runWebhookDeliveryJob } =
    await import("@/lib/scheduler/handlers/webhook-delivery");
  const owner = await seedActiveUser(database.db);
  const { projectId, taskId, runtimeRoot, worktreePath } =
    await seedPlacedGraphRun(database.db, {}, { flowRevision: true });

  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      [runtimeRoot, worktreePath].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });
  vi.stubEnv("MAISTER_WEBHOOK_MAX_ATTEMPTS", "1");
  vi.stubEnv("AUTH_SECRET", randomUUID());
  await addProjectMember(database.db, {
    projectId,
    userId: owner,
    role: "viewer",
  });
  const issue = (name: string) =>
    issueUserAccessToken(
      {
        ownerUserId: owner,
        name,
        scopes: [
          "notifications:subscriptions",
          "notifications:events",
          "tasks:read",
        ],
      },
      database.db,
    );
  const token = await issue("original"),
    other = await issue("other");
  const sub = await insertPersonalTarget(database.db, owner, {
    purpose: "reference",
    enabled: true,
    issuerTokenId: token.tokenId,
    webhook: {
      url: "https://example.org/test",
      signingSecretRef: "env:TEST_UNAVAILABLE_WEBHOOK_SECRET",
    },
    filters: { events: ["task.changed"], projectIds: [projectId] },
    eventTypes: [],
  });

  for (let i = 0; i < 2; i++)
    await database.pool.query(
      "UPDATE tasks SET revision=revision+1 WHERE id=$1",
      [taskId],
    );
  expect((await runWebhookDeliveryJob({ db: database.db })).dead).toBe(2);
  const { GET: list } =
    await import("@/app/api/v1/ext/notification-subscriptions/[subscriptionId]/deliveries/route");
  const { GET: get } =
    await import("@/app/api/v1/ext/notification-subscriptions/[subscriptionId]/deliveries/[deliveryId]/route");
  const { POST: replay } =
    await import("@/app/api/v1/ext/notification-subscriptions/[subscriptionId]/deliveries/[deliveryId]/replay/route");
  const { POST: resolve } =
    await import("@/app/api/v1/ext/event-references/resolve/route");
  const base = "http://localhost/api/v1/ext/";
  const path = "notification-subscriptions/" + sub.id + "/deliveries";
  const req = (route: string, body?: unknown, secret = token.secret) =>
    new Request(base + route, {
      method: body ? "POST" : "GET",
      headers: {
        authorization: "Bearer " + secret,
        "content-type": "application/json",
        "Idempotency-Key": "event-replay-1",
      },
      body: JSON.stringify(body),
    });
  const params = { subscriptionId: sub.id };
  const page = async (cursor = "") =>
    (
      await list(req(path + "?limit=1" + (cursor ? "&cursor=" + cursor : "")), {
        params: Promise.resolve(params),
      })
    ).json();
  const first = await page();
  const failed = first.items[0];

  expect(failed).toMatchObject({
    state: "failed",
    replayAllowed: true,
    attemptCount: 1,
  });
  expect((await page(first.nextCursor)).items[0].eventId).not.toEqual(
    failed.eventId,
  );
  const ctx = {
    params: Promise.resolve({ ...params, deliveryId: failed.deliveryId }),
  };
  const item = path + "/" + failed.deliveryId;
  const probe = (secret = token.secret) =>
    resolve(
      req("event-references/resolve", { reference: failed.deliveryId }, secret),
    );

  expect((await get(req(item, undefined, other.secret), ctx)).status).toBe(404);
  expect((await probe(other.secret)).status).toBe(404);
  expect(await (await probe()).json()).toMatchObject({
    kind: "task.changed",
    resourceId: taskId,
  });
  const retry = () =>
    replay(
      req(item + "/replay", {
        connectionId: sub.connectionId,
        intentRevision: 1,
        destinationRevision: 1,
      }),
      ctx,
    );

  vi.stubEnv("MAISTER_EXTERNAL_WRITE_DRAIN", "signals");
  try {
    expect((await probe()).status).toBe(200);
    expect((await retry()).status).toBe(503);
    const { POST: previewSub } =
      await import("@/app/api/v1/ext/notification-subscriptions/preview/route");
    const previewRes = await previewSub(
      req("notification-subscriptions/preview", {
        action: "create",
        purpose: "attention",
        eventTypes: ["attention.digest"],
        webhook: {
          url: "https://example.org/drain-preview",
          signingSecretRef: "env:WH_TEST_SECRET",
        },
      }),
    );

    expect(previewRes.status, await previewRes.clone().text()).toBe(200);
  } finally {
    vi.unstubAllEnvs();
  }
  const fresh = await (await retry()).json();

  expect(fresh).toMatchObject({
    replayOf: failed.deliveryId,
    state: "queued",
    eventId: failed.eventId,
  });
  expect(await (await retry()).json()).toEqual(fresh);
  expect(await (await get(req(item), ctx)).json()).toMatchObject({
    state: "failed",
    replayAllowed: false,
  });
  await database.pool.query(
    "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
    [projectId, owner],
  );
  expect((await get(req(item), ctx)).status).toBe(404);
  expect((await probe()).status).toBe(404);
  expect((await retry()).status).toBe(404);
});

it("IT-EXSG-05 recovers tied task and activity pages, rejects drift and resumes a committed change", async () => {
  const { NextRequest } = await import("next/server");
  const { seedActiveUser, addProjectMember } =
    await import("@/test-support/librarian-seed");
  const { issueUserAccessToken } = await import("@/lib/tokens/issue");
  const { GET: feed } = await import("@/app/api/v1/ext/activity/feed/route");
  const { GET: tasks } =
    await import("@/app/api/v1/ext/projects/[slug]/tasks/route");
  const owner = await seedActiveUser(database.db);
  const { pool } = database;
  const { slug, projectId, taskId, runId, runtimeRoot, worktreePath } =
    await seedPlacedGraphRun(database.db, {}, { flowRevision: true });

  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await Promise.all(
      [runtimeRoot, worktreePath].map((path) =>
        rm(path, { recursive: true, force: true }),
      ),
    );
  });
  vi.stubEnv("AUTH_SECRET", randomUUID());
  vi.stubEnv("DB_URL", database.databaseUrl);
  await addProjectMember(database.db, {
    projectId,
    userId: owner,
    role: "viewer",
  });
  const issue = (name: string) =>
    issueUserAccessToken(
      { ownerUserId: owner, name, scopes: ["tasks:read", "activity:read"] },
      database.db,
    );
  const token = await issue("original"),
    other = await issue("another");
  const base = "http://localhost/api/v1/ext/";
  const req = (
    url: string,
    secret = token.secret,
    headers: Record<string, string> = {},
    signal?: AbortSignal,
  ) =>
    new NextRequest(base + url, {
      headers: { authorization: "Bearer " + secret, ...headers },
      signal,
    });
  const route =
    "activity/feed?pagination=snapshot&limit=2&projectId=" + projectId;
  const page = (cursor = "", secret = token.secret) =>
    feed(req(route + (cursor ? "&cursor=" + cursor : ""), secret));
  const taskPage = (cursor = "") =>
    tasks(
      req(
        "projects/" +
          slug +
          "/tasks?pagination=snapshot&limit=2&status=Backlog" +
          (cursor ? "&cursor=" + cursor : ""),
      ),
      { params: Promise.resolve({ slug }) },
    );

  await pool.query(
    `INSERT INTO tasks(id,project_id,number,title,prompt,status,stage,created_at)
    SELECT gen_random_uuid()::text,$1,100+n,'t','p','Backlog','Backlog',now() FROM generate_series(1,6) n`,
    [projectId],
  );
  const emit = () =>
    pool.query(
      `INSERT INTO task_activity(id,task_id,project_id,actor_type,event_kind,payload,created_at)
    SELECT gen_random_uuid()::text,$1,$2,'system','run_launched','{}',now() FROM generate_series(1,6) n`,
      [taskId, projectId],
    );

  await emit();
  const first = await (await page()).json();

  expect(first.rows).toHaveLength(2);
  expect(first.nextCursor).toBeTruthy();
  const second = await (await page(first.nextCursor)).json();

  expect(
    new Set([...first.rows, ...second.rows].map((row) => row.id)).size,
  ).toBe(4);
  expect(second.resumeCursor).toBe(first.resumeCursor);
  expect((await page(first.nextCursor, other.secret)).status).toBe(409);
  expect(
    (await feed(req(route + "&kind=run_launched&cursor=" + first.nextCursor)))
      .status,
  ).toBe(409);
  const batch = await (await taskPage()).json();
  const more = await (await taskPage(batch.nextCursor)).json();

  expect(
    new Set([...batch.tasks, ...more.tasks].map((row) => row.id)).size,
  ).toBe(4);
  await pool.query(
    "UPDATE tasks SET status='Done' WHERE project_id=$1 AND number=104",
    [projectId],
  );
  expect((await taskPage(batch.nextCursor)).status).toBe(409);
  const id = randomUUID(),
    event = randomUUID(),
    job = randomUUID();

  await pool.query(
    "INSERT INTO webhook_subscriptions(id,project_id,name,url,event_types,signing_secret_ref) VALUES($1,$2,'test','https://example.org','[\"run.done\"]','env:TEST')",
    [id, projectId],
  );
  await pool.query(
    "INSERT INTO webhook_events(id,project_id,run_id,type,data,occurred_at,fanout_at) VALUES($1,$2,$3,'run.done','{}',now(),now())",
    [event, projectId, runId],
  );
  await pool.query(
    "INSERT INTO webhook_deliveries(id,event_id,subscription_id,status,next_attempt_at,idempotency_key) VALUES($1,$2,$3,'dead',now(),$4)",
    [job, event, id, randomUUID()],
  );
  const before = await (await page()).json();
  const { replayDelivery } = await import("@/lib/webhooks/replay");

  await replayDelivery(job, database.db);
  const stale = await page(before.nextCursor);

  expect(stale.status).toBe(409);
  expect(await stale.json()).toMatchObject({
    details: { reason: "external_resync_required" },
  });
  const { GET: stream } =
    await import("@/app/api/v1/ext/activity/stream/route");
  const snapshot = await (await page()).json();

  const open = (cursor: string, signal: AbortSignal) =>
    stream(
      req(
        "activity/stream?projectId=" + projectId,
        token.secret,
        { "Last-Event-ID": cursor },
        signal,
      ),
    );
  const abort = new AbortController();
  const quiet = await open(snapshot.resumeCursor, abort.signal);
  const quietReader = quiet.body!.getReader();

  expect(new TextDecoder().decode((await quietReader.read()).value)).toBe(
    ": ready\n\n",
  );
  await quietReader.cancel();
  await emit();
  const response = await open(snapshot.resumeCursor, abort.signal);

  expect(response.status).toBe(200);
  const reader = response.body!.getReader();
  const next = async () => {
    for (;;) {
      const frame = await reader.read();

      if (frame.done) return null;
      const line = new TextDecoder()
        .decode(frame.value)
        .split("\n")
        .find((text) => text.startsWith("data:"));

      if (line) return JSON.parse(line.slice(5));
    }
  };

  try {
    const change = await next();

    expect(change).toMatchObject({
      type: "changed",
      cursor: expect.any(String),
      eventId: expect.any(String),
    });
    const waiting = await feed(
      req(route + "&resumeCursor=" + change.cursor + "&waitMs=50"),
    );

    expect((await waiting.json()).changed).toBe(false);
    await pool.query(
      "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
      [projectId, owner],
    );
    await emit();
    expect(await next()).toBeNull();
    expect((await page(snapshot.nextCursor)).status).toBe(409);
  } finally {
    abort.abort();
    await reader.cancel();
  }
}, 25000);

it("rejects combining initiative.hold_changed with non-empty projectIds with 422 CONFIG", async () => {
  const { NextRequest } = await import("next/server");
  const { issueUserAccessToken } = await import("@/lib/tokens/issue");
  const { POST: preview } =
    await import("@/app/api/v1/ext/notification-subscriptions/preview/route");
  const holdOwner = randomUUID();
  const holdProject = randomUUID();

  await database.pool.query(
    "INSERT INTO users(id,email,role,account_status,password_hash) VALUES ($1,$2,'member','active','test')",
    [holdOwner, holdOwner + "@test.local"],
  );
  const { secret } = await issueUserAccessToken(
    {
      ownerUserId: holdOwner,
      name: randomUUID(),
      scopes: ["notifications:subscriptions", "notifications:events"],
    },
    database.db,
  );
  const res = await preview(
    new NextRequest(
      "http://localhost/api/v1/ext/notification-subscriptions/preview",
      {
        method: "POST",
        headers: {
          authorization: "Bearer " + secret,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          action: "create",
          purpose: "reference_events",
          webhook: {
            url: "https://hooks.example.org/holds",
            signingSecretRef: "env:WH_TEST_SECRET",
          },
          eventTypes: ["initiative.hold_changed"],
          projectIds: [holdProject],
        }),
      },
    ),
  );

  expect(res.status, await res.clone().text()).toBe(422);
  expect(await res.json()).toMatchObject({ code: "CONFIG" });
});
