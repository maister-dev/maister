import type { Db } from "@/lib/execution-host/db";
import type { DelegationSeedCtx } from "@/test-support/delegation-seed";
import type { PostgresTestDbTemplate } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";

import { Ajv } from "ajv";
import { parse } from "yaml";

import { encode, getToken } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi, onTestFinished } from "vitest";

import { mkdtempReal } from "@/test-support/worktree-test-root";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { seedAgent, startDelegationCase } from "@/test-support/delegation-seed";
import {
  addProjectMember,
  removeProjectMember,
} from "@/test-support/librarian-seed";
import { startMainPostgresTestDbTemplate } from "@/test-support/pg-container";
import { expectWebApiContract } from "@/test-support/web-api-contract";

const origin = "http://localhost:3100";
const secret = randomUUID();
let template: PostgresTestDbTemplate;
let currentDb: DelegationSeedCtx["db"];
let requestHeaders: Headers;
let search: typeof import("@/app/api/projects/[slug]/agents/[agentId]/work/search/route").POST;
let detail: typeof import("@/app/api/projects/[slug]/agents/[agentId]/work/[taskId]/route").GET;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => currentDb,
}));

// Supply the cookie at the Auth.js boundary without a running Next request.
// Keep the real JWT decoder, account and project membership checks.
vi.mock("@/auth", () => ({
  auth: async () => {
    const headers = new Headers({ cookie: requestHeaders.get("cookie") ?? "" });
    const user = await getToken({ req: { headers }, secret });

    return user ? { user } : null;
  },
}));

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  ({ POST: search } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/work/search/route"));
  ({ GET: detail } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/work/[taskId]/route"));
  template = await startMainPostgresTestDbTemplate({
    databaseName: "agent_conversation_http",
  });
}, 180_000);

afterAll(async () => {
  vi.unstubAllEnvs();
  await template?.stop();
});

async function sessionCookie(id: string): Promise<string> {
  const salt = "authjs.session-token";
  const value = await encode({
    secret,
    salt,
    token: { id, authProvider: "credentials" },
  });

  return `${salt}=${value}`;
}

function request(
  path: string,
  init: ConstructorParameters<typeof NextRequest>[1],
): NextRequest {
  const req = new NextRequest(new URL(path, origin), init);

  requestHeaders = req.headers;

  return req;
}

async function expectJson(
  response: Response,
  status: number,
  contract: string,
): Promise<unknown> {
  expect(response.status, await response.clone().text()).toBe(status);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("vary")).toBe("Cookie, Authorization");
  const body: unknown = await response.json();

  expectWebApiContract(contract, body);

  return body;
}

async function expectRefusal(
  response: Response,
  status: number,
  code: string,
  reason: string,
): Promise<void> {
  const body = await expectJson(
    response,
    status,
    "ProjectAgentConversationErrorBody",
  );

  expect(body).toEqual({
    code,
    message: expect.any(String),
    details: { reason },
  });
  expect(JSON.stringify(body)).not.toContain("PRIVATE");
}

async function hiddenResponse(
  response: Response,
): Promise<{ headers: [string, string][]; bytes: string }> {
  const bytes = await response.clone().text();

  await expectJson(response, 404, "ProjectAgentConversationNotFoundBody");

  return { headers: [...response.headers.entries()], bytes };
}

it("Work API returns only authorized task facts and conceals missing, mismatched and revoked details identically", async () => {
  const ctx = await startDelegationCase(template);
  currentDb = ctx.db;
  const { db, pool, projectId } = ctx;
  const actor = await insertActivePrincipal(db, { role: "member" });
  const principal = { userId: actor.id, projectId };

  await addProjectMember(db, { ...principal, role: "member" });
  const agentId = await seedAgent(ctx, { id: "work" });
  const other = await seedAgent(ctx, { id: "elsewhere" });
  const {
    rows: [parent],
  } = await pool.query<{ slug: string; id: string }>(
    "SELECT p.slug, l.id FROM projects p JOIN agent_project_links l ON l.project_id = p.id WHERE p.id=$1 AND l.agent_id=$2",
    [projectId, agentId],
  );
  const taskId = randomUUID();

  await insertAssignedTask(db, {
    id: taskId,
    projectId,
    number: 1,
    title: "Deployment",
    prompt: "PRIVATE task input",
    assignedAgentLinkId: parent.id,
    targetRevision: 1,
    targetSource: "explicit",
  });
  const cookie = await sessionCookie(actor.id);
  const path = (agent: string) =>
    `/api/projects/${parent.slug}/agents/${encodeURIComponent(agent)}/work`;
  const read = (id: string, agent: string, query = "") =>
    detail(request(`${path(agent)}/${id}${query}`, { headers: { cookie } }), {
      params: Promise.resolve({
        slug: parent.slug,
        agentId: agent,
        taskId: id,
      }),
    });
  const post = (body: string) =>
    search(
      request(`${path(agentId)}/search`, {
        method: "POST",
        body,
        headers: { cookie, origin, "content-type": "application/json" },
      }),
      { params: Promise.resolve({ slug: parent.slug, agentId }) },
    );
  const page = await expectJson(
    await post('{"role":"assigned","limit":1}'),
    200,
    "ProjectAgentWorkPage",
  );

  expect(page).toMatchObject({
    items: [{ taskId, canInspect: true, title: "Deployment" }],
  });
  const task = await expectJson(
    await read(taskId, agentId, "?limit=1"),
    200,
    "ProjectAgentWorkDetail",
  );

  expect(task).toMatchObject({
    task: { taskId },
    currentAgentId: agentId,
    assignments: { items: [expect.any(Object)] },
  });
  expect(JSON.stringify(task)).not.toContain("PRIVATE");
  for (const [query, reason] of [
    ["?limit=1&limit=1", "duplicate_query_param"],
    ["?query=PRIVATE", "invalid_query"],
    ["?limit=1e2", "invalid_query"],
    ["?limit=101", "invalid_query"],
    ["?attemptCursor=bad", "invalid_cursor"],
    ["?assignmentCursor=", "invalid_cursor"],
    ["?closureCursor=bad", "invalid_cursor"],
  ]) {
    await expectRefusal(
      await read(taskId, agentId, query),
      400,
      "CONFIG",
      reason,
    );
  }

  const missing = await hiddenResponse(await read(randomUUID(), agentId));

  expect(await hiddenResponse(await read(taskId, other))).toEqual(missing);
  expect(await hiddenResponse(await read(taskId, "missing"))).toEqual(missing);
  expect(
    await hiddenResponse(await read(taskId, encodeURIComponent(agentId))),
  ).toEqual(missing);
  expect(await hiddenResponse(await read("\0", agentId))).toEqual(missing);
  await removeProjectMember(db, principal);
  await addProjectMember(db, { ...principal, role: "viewer" });
  expect(
    await expectJson(await post("{}"), 200, "ProjectAgentWorkPage"),
  ).toMatchObject({
    items: [{ taskId, canInspect: false }],
  });
  expect(
    await hiddenResponse(await read(taskId, agentId, "?limit=bad")),
  ).toEqual(missing);
  await removeProjectMember(db, principal);
  expect(await hiddenResponse(await read(taskId, agentId))).toEqual(missing);
  expect(await hiddenResponse(await post("PRIVATE invalid json"))).toEqual(
    missing,
  );
});

it("Work search checks the live session, origin, strict fields and 64 KiB UTF-8 boundary before querying", async () => {
  const ctx = await startDelegationCase(template);
  currentDb = ctx.db;
  const { db, pool, projectId } = ctx;
  const actor = await insertActivePrincipal(db, { role: "member" });

  await addProjectMember(db, { userId: actor.id, projectId, role: "member" });
  const agentId = await seedAgent(ctx, { id: "filters" });
  const {
    rows: [{ slug }],
  } = await pool.query<{ slug: string }>(
    "SELECT slug FROM projects WHERE id=$1",
    [projectId],
  );
  const path = `/api/projects/${slug}/agents/${encodeURIComponent(agentId)}/work/search`;
  const params = { params: Promise.resolve({ slug, agentId }) };
  const post = (headers: Record<string, string>, body: BodyInit, query = "") =>
    search(request(path + query, { method: "POST", headers, body }), params);
  const content = { "content-type": "application/json" };
  const authenticated = { ...content, cookie: await sessionCookie(actor.id) };
  const valid = { ...authenticated, origin };

  await expectRefusal(
    await post({ ...content, origin }, "{}"),
    401,
    "UNAUTHENTICATED",
    "session_required",
  );
  await expectRefusal(
    await post(authenticated, "{}"),
    403,
    "UNAUTHORIZED",
    "invalid_origin",
  );
  await expectRefusal(
    await post({ ...valid, origin: "https://foreign.test" }, "{}"),
    403,
    "UNAUTHORIZED",
    "invalid_origin",
  );
  await expectRefusal(
    await post(valid, "{}", "?role=primary"),
    400,
    "CONFIG",
    "invalid_query",
  );
  for (const [body, reason] of [
    ['{"owner":"PRIVATE"}', "unknown_field"],
    ['{"cursor":"PRIVATE"}', "invalid_cursor"],
    ['{"limit":101}', "invalid_body"],
    [
      '{"from":"2026-05-05T09:15:00.000002Z","to":"2026-05-05T09:15:00.000001Z"}',
      "invalid_body",
    ],
  ]) {
    await expectRefusal(await post(valid, body), 400, "CONFIG", reason);
  }
  await expectRefusal(
    await post(valid, new Uint8Array([0xff])),
    400,
    "CONFIG",
    "invalid_body",
  );
  await expectRefusal(
    await post({ ...valid, "content-type": "text/plain" }, "{}"),
    400,
    "CONFIG",
    "invalid_body",
  );
  await expectJson(
    await post(valid, "{}".padEnd(65_536)),
    200,
    "ProjectAgentWorkPage",
  );
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('{"query":"'));
      controller.enqueue(new TextEncoder().encode("Я".repeat(32_768)));
      controller.close();
    },
  });

  await expectRefusal(
    await post(valid, stream),
    413,
    "CONFIG",
    "payload_too_large",
  );
  vi.stubEnv("AUTH_URL", "https://user:PRIVATE@example.test");
  try {
    const failure = await expectJson(
      await post(valid, "{}"),
      500,
      "ProjectAgentConversationErrorBody",
    );

    expect(failure).toEqual({
      code: "CRASH",
      message: "Internal error",
      details: { reason: "internal_error", correlationId: expect.any(String) },
    });
  } finally {
    vi.stubEnv("AUTH_URL", origin);
  }
  await pool.query("UPDATE users SET account_status='disabled' WHERE id=$1", [
    actor.id,
  ]);
  await expectRefusal(
    await post(valid, "{}"),
    403,
    "ACCOUNT_INACTIVE",
    "account_inactive",
  );
  await pool.query(
    "UPDATE users SET account_status='active', password_hash='fixture', must_change_password=true WHERE id=$1",
    [actor.id],
  );
  await expectRefusal(
    await post(valid, "{}"),
    403,
    "PASSWORD_CHANGE_REQUIRED",
    "password_change_required",
  );
});

const eventSchemas = (
  parse(
    readFileSync(
      new URL(
        "../../../../docs/api/async/project-agent-conversations.asyncapi.yaml",
        import.meta.url,
      ),
      "utf8",
    ),
  ) as {
    components: { schemas: Record<string, object> };
  }
).components.schemas;
const frames = new Ajv({ strict: false });

async function readFrame(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  type: "changed" | "reset" | "heartbeat",
) {
  const next = await reader.read();
  expect(next.done).toBe(false);
  const raw = new TextDecoder().decode(next.value);
  const lines = raw.trimEnd().split("\n");
  const value = JSON.parse(lines.at(-1)!.slice("data: ".length));
  const name = "Conversation" + type[0].toUpperCase() + type.slice(1) + "Frame";
  expect(
    frames.validate(eventSchemas[name], value),
    JSON.stringify(frames.errors),
  ).toBe(true);
  expect(lines).toEqual([
    ...(type === "heartbeat" ? [] : ["id: " + value.version]),
    "event: conversation." + type,
    "data: " + JSON.stringify(value),
  ]);
  return value;
}

async function privateWireCase() {
  const database = await template.createDatabase();
  const root = await mkdtempReal("private-wire-");
  currentDb = database.db;
  vi.stubEnv("DB_URL", database.databaseUrl);
  onTestFinished(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await database.stop();
    await rm(root, { force: true, recursive: true });
  });
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  const { seedConversationAdmission } =
    await import("@/test-support/conversation-admission");
  const { actor } = await seedConversationAdmission(database, root);
  const {
    rows: [{ slug }],
  } = await database.pool.query<{ slug: string }>(
    "SELECT slug FROM projects WHERE id=$1",
    [actor.projectId],
  );
  const { agentId, userId } = actor;
  const params = { slug, agentId };
  const basePath =
    "/api/projects/" +
    slug +
    "/agents/" +
    encodeURIComponent(agentId) +
    "/conversations";
  const cookie = await sessionCookie(userId);
  const headers = { cookie, origin, "content-type": "application/json" };
  const subject = {
    kind: "new",
    question: "PRIVATE context?",
    scope: { kind: "general" },
    references: [],
  };
  const { POST: preview } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/preview/route");
  const { POST: create } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/route");
  const post = (
    path: string,
    body: unknown,
    extra: Record<string, string> = {},
  ) =>
    request(basePath + path, {
      method: "POST",
      headers: { ...headers, ...extra },
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
  const scheduler = await import("@/lib/scheduler");
  // A real Pending turn, with the dispatch wake observed before any worker can launch.
  const wake = vi
    .spyOn(scheduler, "promoteNextPending")
    .mockResolvedValue({ promotedRunId: null });
  const context = { params: Promise.resolve(params) };
  const previewed = (await expectJson(
    await preview(post("/preview", subject), context),
    200,
    "ProjectAgentConversationPreview",
  )) as { proof: string };
  const send = { intent: subject, proof: previewed.proof };
  const key = { "idempotency-key": randomUUID() };
  const receipt = (await expectJson(
    await create(post("", send, key), context),
    202,
    "ProjectAgentConversationTurnReceipt",
  )) as { conversationId: string; turnId: string; version: string };
  expect(wake).toHaveBeenCalledWith(
    expect.objectContaining({ pool: "agent", db: database.db }),
  );
  const { conversationId, turnId } = receipt;
  const owner = { ...params, conversationId };
  const url = "/" + conversationId;
  const { GET: get, PATCH: patch } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/route");
  const { GET: sse } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/stream/route");
  const thread = { params: Promise.resolve(owner) };
  const open = (
    query = "",
    extra: Record<string, string> = {},
    signal?: AbortSignal,
  ) =>
    sse(
      request(basePath + url + "/stream" + query, {
        headers: { cookie, ...extra },
        signal,
      }),
      thread,
    );
  return {
    actor,
    database,
    receipt,
    owner,
    params,
    post,
    context,
    thread,
    headers,
    basePath,
    get,
    patch,
    url,
    turnId,
    subject,
    send,
    key,
    preview,
    create,
    open,
  };
}

it("IT-PAC-10 authorizes and validates each private handler before changing or revealing a turn", async () => {
  const {
    actor,
    database,
    receipt,
    owner,
    post,
    context,
    thread,
    headers,
    basePath,
    get,
    patch,
    url,
    turnId,
    subject,
    send,
    key,
    preview,
    create,
    open,
  } = await privateWireCase();
  const { POST: append } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/route");
  const { POST: find } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/search/route");
  const { GET: source } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/sources/[handle]/route");
  const read = (suffix = "", path = owner) =>
    get(request(basePath + url + suffix, { headers }), {
      params: Promise.resolve(path),
    });
  const update = (action: string, expectedVersion: string) =>
    patch(
      request(basePath + url, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ action, expectedVersion }),
      }),
      thread,
    );
  expect(
    await expectJson(
      await create(post("", send, key), context),
      200,
      "ProjectAgentConversationTurnReceipt",
    ),
  ).toEqual(receipt);
  await expectRefusal(
    await create(post("", send), context),
    400,
    "CONFIG",
    "missing_idempotency_key",
  );
  await expectRefusal(
    await create(post("", send, { "idempotency-key": "short" }), context),
    400,
    "CONFIG",
    "invalid_idempotency_key",
  );
  await expectRefusal(
    await preview(post("/preview", { ...subject, debug: "PRIVATE" }), context),
    400,
    "CONFIG",
    "unknown_field",
  );
  await expectRefusal(
    await preview(
      post("/preview", { ...subject, question: "Я".repeat(33_280) }),
      context,
    ),
    413,
    "CONFIG",
    "payload_too_large",
  );
  await expectRefusal(
    await preview(
      post("/preview", subject, { origin: "https://foreign.test" }),
      context,
    ),
    403,
    "UNAUTHORIZED",
    "invalid_origin",
  );
  for (const [query, reason] of [
    ["?lastEventId=1&lastEventId=1", "duplicate_query_param"],
    ["?foo=PRIVATE", "invalid_query"],
    ["?lastEventId=-1", "invalid_cursor"],
  ]) {
    await expectRefusal(await open(query), 400, "CONFIG", reason);
  }
  const hidden = await hiddenResponse(
    await read("", { ...owner, conversationId: randomUUID() }),
  );
  expect(
    await hiddenResponse(await read("", { ...owner, agentId: "other" })),
  ).toEqual(hidden);
  expect(
    await hiddenResponse(
      await source(
        request(basePath + url + "/turns/" + turnId + "/sources/E1", {
          headers,
        }),
        { params: Promise.resolve({ ...owner, turnId, handle: "E1" }) },
      ),
    ),
  ).toEqual(hidden);
  expect(
    await expectJson(await read(), 200, "ProjectAgentConversationDetail"),
  ).toMatchObject({
    conversation: {
      conversationId: owner.conversationId,
      attachmentState: "attached",
    },
    turns: {
      items: [{ question: subject.question, receipt, actions: ["cancel"] }],
    },
  });
  expect(
    await expectJson(
      await find(post("/search", { query: "context" }), context),
      200,
      "ProjectAgentConversationPage",
    ),
  ).toMatchObject({ items: [{ conversationId: owner.conversationId }] });
  await expectRefusal(
    await update("archive", receipt.version),
    409,
    "CONFLICT",
    "active_turn_exists",
  );
  const { POST: cancel } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/cancel/route");
  const target = { params: Promise.resolve({ ...owner, turnId }) };
  const stopped = (await expectJson(
    await cancel(
      post(url + "/turns/" + turnId + "/cancel", {
        expectedVersion: receipt.version,
      }),
      target,
    ),
    200,
    "ProjectAgentConversationTurnReceipt",
  )) as { version: string };
  expect(stopped).toMatchObject({ runStatus: "Abandoned", released: true });
  const archived = (await expectJson(
    await update("archive", stopped.version),
    200,
    "ProjectAgentConversationSummary",
  )) as { version: string };
  await expectRefusal(
    await update("reopen", stopped.version),
    409,
    "CONFLICT",
    "version_conflict",
  );
  const reopened = (await expectJson(
    await update("reopen", archived.version),
    200,
    "ProjectAgentConversationSummary",
  )) as { version: string };
  const retry = {
    kind: "retry",
    expectedVersion: reopened.version,
    retryOfTurnId: turnId,
  };
  const { proof } = (await expectJson(
    await preview(
      post("/preview", { ...retry, conversationId: owner.conversationId }),
      context,
    ),
    200,
    "ProjectAgentConversationPreview",
  )) as { proof: string };
  const repeated = await expectJson(
    await append(
      post(
        url + "/turns",
        { intent: retry, proof },
        { "idempotency-key": randomUUID() },
      ),
      thread,
    ),
    202,
    "ProjectAgentConversationTurnReceipt",
  );
  expect(repeated).toMatchObject({
    conversationId: owner.conversationId,
    turnId: expect.not.stringMatching(turnId),
  });
  const latest = (await expectJson(
    await read("?limit=1"),
    200,
    "ProjectAgentConversationDetail",
  )) as { turns: { nextCursor: string } };
  expect(latest.turns).toMatchObject({
    items: [{ ordinal: 2, retryOfTurnId: turnId }],
    nextCursor: expect.any(String),
  });
  expect(
    await expectJson(
      await read(
        "?limit=1&cursor=" + encodeURIComponent(latest.turns.nextCursor),
      ),
      200,
      "ProjectAgentConversationDetail",
    ),
  ).toMatchObject({ turns: { items: [{ ordinal: 1 }], nextCursor: null } });
  await database.pool.query(
    "UPDATE agent_project_links SET enabled=false WHERE id=$1",
    [actor.agentLinkId],
  );
  expect(
    await expectJson(await read(), 200, "ProjectAgentConversationDetail"),
  ).toMatchObject({
    conversation: { readOnly: true, attachmentState: "disabled" },
    actions: [],
  });
  await removeProjectMember(database.db, actor);
  expect(await hiddenResponse(await read())).toEqual(hidden);
  expect(await hiddenResponse(await open())).toEqual(hidden);
}, 120_000);

it("IT-PAC-10 subscribes before replay, repairs lost wakes, and closes immediately on revoked membership", async () => {
  const { open, database, actor, receipt } = await privateWireCase();
  const response = await open();
  expect(response.status).toBe(200);
  expect(response.headers.get("content-type")).toContain("text/event-stream");
  expect(response.headers.get("cache-control")).toBe(
    "private, no-cache, no-store, no-transform",
  );
  expect(response.headers.get("vary")).toBe("Cookie, Authorization");
  expect(response.headers.get("x-accel-buffering")).toBe("no");
  const reader = response.body!.getReader();
  expect(await readFrame(reader, "reset")).toMatchObject({
    version: receipt.version,
    reason: "cursor_missing",
  });
  await database.pool.query(
    "UPDATE project_agent_conversations SET version=version+1 WHERE id=$1",
    [receipt.conversationId],
  );
  expect(await readFrame(reader, "changed")).toMatchObject({ version: "2" });
  await reader.cancel();
  for (const [cursor, reason] of [
    ["0", "cursor_stale"],
    ["3", "cursor_ahead"],
  ]) {
    const replay = (
      await open("?lastEventId=1", { "Last-Event-ID": cursor })
    ).body!.getReader();
    expect(await readFrame(replay, "reset")).toMatchObject({
      version: "2",
      reason,
    });
    await replay.cancel();
  }
  const signal = new AbortController();
  const reconnect = (
    await open("?lastEventId=2", {}, signal.signal)
  ).body!.getReader();
  signal.abort();
  expect((await reconnect.read()).done).toBe(true);
  const live = (await open("?lastEventId=2")).body!.getReader();
  await removeProjectMember(database.db, actor);
  expect((await live.read()).done).toBe(true);
}, 120_000);

it("IT-PAC-10 catches a subscribe race, repairs a lost wake and keeps the quiet timer separate from heartbeats", async () => {
  const { open, database, receipt } = await privateWireCase();
  const listener = await import("@/lib/agent-conversations/stream-wake");
  const access = await import("@/lib/agent-conversations/citations");
  const original = listener.subscribeConversationWake;
  const checked = access.readAuthorizedThread;
  const advance = () =>
    database.pool.query(
      "UPDATE project_agent_conversations SET version=version+1 WHERE id=$1",
      [receipt.conversationId],
    );
  const released = Promise.withResolvers<void>();
  vi.spyOn(listener, "subscribeConversationWake").mockImplementationOnce(
    async (subscriber) => {
      const release = await original({
        ...subscriber,
        wake() {
          /* Deliberately lose every wake after subscription. */
        },
      });
      await advance();
      return async () => {
        await release();
        released.resolve();
      };
    },
  );
  vi.useFakeTimers({
    toFake: ["setInterval", "clearInterval", "setTimeout", "clearTimeout"],
  });
  const response = await open("?lastEventId=1");
  const reader = response.body!.getReader();
  try {
    expect(await readFrame(reader, "changed")).toMatchObject({ version: "2" });
    const confirmed = Promise.withResolvers<void>();
    vi.spyOn(access, "readAuthorizedThread").mockImplementationOnce(
      async (tx, owner) => {
        const state = await checked(tx, owner);
        confirmed.resolve();
        return state;
      },
    );
    const pending = readFrame(reader, "changed");
    await confirmed.promise;
    await advance();
    await vi.advanceTimersByTimeAsync(15000);
    expect(await pending).toMatchObject({ version: "3" });
    for (let cycle = 0; cycle < 19; cycle++) {
      const heartbeat = readFrame(reader, "heartbeat");
      await vi.advanceTimersByTimeAsync(15000);
      expect(await heartbeat).toEqual({ type: "conversation.heartbeat" });
    }
    const end = reader.read();
    await vi.advanceTimersByTimeAsync(15000);
    expect((await end).done).toBe(true);
    await released.promise;
  } finally {
    vi.useRealTimers();
    await reader.cancel();
  }
}, 120_000);

it("IT-EDGE-PAC-04 withholds answered history, search, source and replay after an uncited dependency is withdrawn", async () => {
  const database = await template.createDatabase();
  const { pool } = database;
  const db: Db = database.db;
  currentDb = database.db;
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  vi.stubEnv("DB_URL", database.databaseUrl);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await database.stop();
  });
  const { seedCompletedAgentAttempt } =
    await import("@/test-support/agent-completion");
  const { privateSessionFixture, commitConversationWrite } =
    await import("@/test-support/project-agent-conversation");
  const { assembleCompletedEvidence } =
    await import("@/lib/agent-conversations/evidence");
  const { insertPrivateTurn } = await import("@/lib/agent-conversations/store");
  const anchor = await seedCompletedAgentAttempt(database);
  const { projectId, agentId, userId, taskId, runId } = anchor;
  const fixture = await privateSessionFixture(database, {
    ...anchor,
    snapshot: {
      version: 1,
      agentId,
      packageName: agentId.split(":")[0],
      packageInstallId: "pkg-1",
      definitionSha256: "a".repeat(64),
      displayName: "Designer",
      packageVersion: "v1",
      packageRevision: "commit-1",
    },
  });
  const hitlId = randomUUID();
  await pool.query(
    `INSERT INTO hitl_requests
    (id,run_id,step_id,kind,prompt,schema,response,answer_attribution,responded_at,additional_note)
    VALUES($1,$2,'review','form','Approve?','{}','"yes"',$3,now(),'PRIVATE one-off exception')`,
    [
      hitlId,
      runId,
      { version: 1, answeredVia: "session", ownerUserId: userId },
    ],
  );
  const { manifest, sources } = await assembleCompletedEvidence(db, anchor);
  expect(sources.some((source) => source.kind === "human_answer")).toBe(true);
  const result = sources.find((source) => source.kind === "result");
  if (!result) throw new Error("Expected a retained result");
  const { conversationId, runId: turnId } = await db.transaction((tx) =>
    insertPrivateTurn(tx, {
      ownerUserId: userId,
      projectId,
      sourceAgentId: agentId,
      agentLinkId: fixture.linkId,
      activity: fixture.snapshot,
      profile: anchor.primary.projectAgentProfile,
      configuration: null,
      resolution: {
        runnerId: fixture.runner.id,
        runnerSnapshot: fixture.runner,
        capabilityAgent: "codex",
        runnerResolutionTier: "platformDefault",
        isolationDecision: fixture.capture.slots[0],
      },
      receipt: { key: randomUUID(), digest: "a".repeat(64) },
      envelope: {
        version: 1,
        kind: "new",
        question: "PRIVATE reason?",
        scope: { kind: "completed_attempt", taskId, runId },
        references: [],
      },
      manifest,
    }),
  );
  await commitConversationWrite(database, async (client) => {
    await client.query("UPDATE runs SET status='Running' WHERE id=$1", [
      turnId,
    ]);
    await client.query(
      "UPDATE project_agent_conversation_turns SET disposition='running',exec_deadline_at=now()+interval '2 minutes' WHERE run_id=$1",
      [turnId],
    );
    await client.query("UPDATE runs SET status='Done' WHERE id=$1", [turnId]);
    await client.query(
      `UPDATE project_agent_conversation_turns SET disposition='answered',answer_payload=$2,
      settled_at=now(),released_at=now() WHERE run_id=$1`,
      [
        turnId,
        {
          version: 1,
          facts: [],
          rationale: [],
          interpretations: [],
          suggestions: [],
          generalAdvice: null,
          clarification: null,
          missingEvidence: ["No recorded reason"],
        },
      ],
    );
  });
  const { GET: history } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/route");
  const { GET: source } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/sources/[handle]/route");
  const { POST: search } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/search/route");
  const { GET: stream } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/stream/route");
  const { slug } = anchor.primary;
  const path =
    "/api/projects/" +
    slug +
    "/agents/" +
    encodeURIComponent(agentId) +
    "/conversations";
  const headers = {
    cookie: await sessionCookie(userId),
    origin,
    "content-type": "application/json",
  };
  const owner = { slug, agentId, conversationId };
  const url = path + "/" + conversationId;
  const read = () =>
    history(request(url, { headers }), { params: Promise.resolve(owner) });
  const cite = () =>
    source(
      request(url + "/turns/" + turnId + "/sources/" + result.handle, {
        headers,
      }),
      {
        params: Promise.resolve({ ...owner, turnId, handle: result.handle }),
      },
    );
  const lookup = () =>
    search(
      request(path + "/search", {
        method: "POST",
        headers,
        body: JSON.stringify({ query: "recorded reason" }),
      }),
      {
        params: Promise.resolve({ slug, agentId }),
      },
    );
  const open = () =>
    stream(request(url + "/stream", { headers }), {
      params: Promise.resolve(owner),
    });
  expect(
    await expectJson(await read(), 200, "ProjectAgentConversationDetail"),
  ).toMatchObject({
    turns: { items: [{ answer: { missingEvidence: ["No recorded reason"] } }] },
  });
  await expectJson(await cite(), 200, "ProjectAgentConversationSource");
  expect(
    await expectJson(await lookup(), 200, "ProjectAgentConversationPage"),
  ).toMatchObject({ items: [{ conversationId }] });
  const reader = (await open()).body!.getReader();
  try {
    await readFrame(reader, "reset");
    await pool.query(
      "UPDATE agent_project_links SET enabled=false WHERE id=$1",
      [fixture.linkId],
    );
    expect(await readFrame(reader, "reset")).toMatchObject({
      reason: "authority_resync",
    });
    expect(
      await expectJson(await read(), 200, "ProjectAgentConversationDetail"),
    ).toMatchObject({
      conversation: { readOnly: true, attachmentState: "disabled" },
    });
    await pool.query("DELETE FROM hitl_requests WHERE id=$1", [hitlId]);
    await pool.query(
      "UPDATE project_agent_conversations SET version=version+1 WHERE id=$1",
      [conversationId],
    );
    expect((await reader.read()).done).toBe(true);
    const hidden = await hiddenResponse(await read());
    expect(await hiddenResponse(await cite())).toEqual(hidden);
    expect(await hiddenResponse(await open())).toEqual(hidden);
    expect(
      await expectJson(await lookup(), 200, "ProjectAgentConversationPage"),
    ).toEqual({ items: [], nextCursor: null, limitation: null });
  } finally {
    await reader.cancel();
  }
}, 120_000);

it("IT-PAC-07 separates personal threads, search cursors and appended turns even for two members of the same project", async () => {
  const {
    actor,
    database,
    post,
    headers,
    owner,
    preview,
    create,
    context,
    thread,
    url,
    basePath,
    receipt,
    get,
    subject,
  } = await privateWireCase();
  const { pool } = database;
  const other = await insertActivePrincipal(database.db, { role: "member" });
  await addProjectMember(database.db, {
    projectId: actor.projectId,
    userId: other.id,
    role: "member",
  });
  const otherCookie = await sessionCookie(other.id);
  const { POST: find } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/search/route");
  const { POST: append } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/route");
  const { POST: cancel } =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/cancel/route");
  const read = (cookie: string) =>
    get(request(basePath + url, { headers: { cookie } }), thread);
  const query = (cookie: string, filter: object) =>
    find(post("/search", filter, { cookie }), context);
  const page = async (cookie: string, filter: object) =>
    (await expectJson(
      await query(cookie, filter),
      200,
      "ProjectAgentConversationPage",
    )) as { items: { conversationId: string }[]; nextCursor: string | null };
  const createPrivateThread = async (question: string, cookie: string) => {
    const intent = { ...subject, question };
    const { proof } = (await expectJson(
      await preview(post("/preview", intent, { cookie }), context),
      200,
      "ProjectAgentConversationPreview",
    )) as { proof: string };
    return (await expectJson(
      await create(
        post(
          "",
          { intent, proof },
          { cookie, "idempotency-key": randomUUID() },
        ),
        context,
      ),
      202,
      "ProjectAgentConversationTurnReceipt",
    )) as { conversationId: string };
  };
  const firstOther = await createPrivateThread("PRIVATE other 1", otherCookie);
  const secondOwner = await createPrivateThread(
    "PRIVATE additional",
    headers.cookie,
  );
  const secondOther = await createPrivateThread("PRIVATE other 2", otherCookie);
  const { nextCursor: cursor, items } = await page(headers.cookie, {
    limit: 1,
  });
  expect(items.map((item) => item.conversationId)).toEqual([
    secondOwner.conversationId,
  ]);
  expect(cursor).toEqual(expect.any(String));
  expect(await page(headers.cookie, { limit: 1, cursor })).toMatchObject({
    items: [{ conversationId: receipt.conversationId }],
    nextCursor: null,
  });
  expect(
    (await page(otherCookie, {})).items.map((item) => item.conversationId),
  ).toEqual([secondOther.conversationId, firstOther.conversationId]);
  await expectRefusal(
    await query(otherCookie, { limit: 1, cursor }),
    400,
    "CONFIG",
    "invalid_cursor",
  );
  await expectRefusal(
    await query(headers.cookie, { limit: 1, archive: "all", cursor }),
    400,
    "CONFIG",
    "invalid_cursor",
  );
  expect(await page(otherCookie, { query: "context" })).toMatchObject({
    items: [],
    nextCursor: null,
  });
  const hidden = await hiddenResponse(await read(otherCookie));
  const target = {
    params: Promise.resolve({ ...owner, turnId: receipt.turnId }),
  };
  const stop = (cookie: string) =>
    cancel(
      post(
        url + "/turns/" + receipt.turnId + "/cancel",
        { expectedVersion: receipt.version },
        { cookie },
      ),
      target,
    );
  expect(await hiddenResponse(await stop(otherCookie))).toEqual(hidden);
  const { version: expectedVersion } = (await expectJson(
    await stop(headers.cookie),
    200,
    "ProjectAgentConversationTurnReceipt",
  )) as { version: string };
  const intent = {
    ...subject,
    kind: "append",
    question: "PRIVATE follow-up?",
    expectedVersion,
  };
  const { proof } = (await expectJson(
    await preview(
      post("/preview", { ...intent, conversationId: receipt.conversationId }),
      context,
    ),
    200,
    "ProjectAgentConversationPreview",
  )) as { proof: string };
  const key = { "idempotency-key": randomUUID() };
  const send = () =>
    append(post(url + "/turns", { intent, proof }, key), thread);
  const followup = await expectJson(
    await send(),
    202,
    "ProjectAgentConversationTurnReceipt",
  );
  expect(
    await expectJson(await send(), 200, "ProjectAgentConversationTurnReceipt"),
  ).toEqual(followup);
  expect(
    await expectJson(
      await read(headers.cookie),
      200,
      "ProjectAgentConversationDetail",
    ),
  ).toMatchObject({
    turns: {
      items: [
        { ordinal: 1, question: subject.question },
        { ordinal: 2, question: intent.question, receipt: followup },
      ],
    },
  });
  await pool.query("UPDATE users SET account_status='disabled' WHERE id=$1", [
    actor.userId,
  ]);
  await expectRefusal(
    await read(headers.cookie),
    403,
    "ACCOUNT_INACTIVE",
    "account_inactive",
  );
  await pool.query(
    "UPDATE users SET account_status='active', password_hash='fixture', must_change_password=true WHERE id=$1",
    [actor.userId],
  );
  await expectRefusal(
    await read(headers.cookie),
    403,
    "PASSWORD_CHANGE_REQUIRED",
    "password_change_required",
  );
}, 120_000);
