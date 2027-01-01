import type { Pool } from "pg";
import type { DelegationSeedCtx } from "@/test-support/delegation-seed";
import type { PostgresTestDbTemplate } from "@/test-support/pg-container";

import { AsyncLocalStorage } from "node:async_hooks";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { rm } from "node:fs/promises";

import { Ajv } from "ajv";
import { parse } from "yaml";
import { encode, getToken } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi, onTestFinished } from "vitest";

import { retryDigest } from "@/lib/agents/retry-digest";
import { mkdtempReal } from "@/test-support/worktree-test-root";
import { insertActivePrincipal } from "@/test-support/active-principal";
import { insertAssignedTask } from "@/test-support/assigned-task";
import { seedAgent, startDelegationCase } from "@/test-support/delegation-seed";
import { raceBehindLock } from "@/test-support/fault-barriers";
import {
  addProjectMember,
  removeProjectMember,
} from "@/test-support/librarian-seed";
import { startMainAndBrainPostgresTestDbTemplate } from "@/test-support/pg-container";
import { expectWebApiContract } from "@/test-support/web-api-contract";

const origin = "http://localhost:3100";
const secret = randomUUID();
let template: PostgresTestDbTemplate;
let currentDb: DelegationSeedCtx["db"];
const requestHeadersStore = new AsyncLocalStorage<Headers>();
let search: typeof import("@/app/api/projects/[slug]/agents/[agentId]/work/search/route").POST;
let detail: typeof import("@/app/api/projects/[slug]/agents/[agentId]/work/[taskId]/route").GET;

function bindRoute<TReq extends Request, TContext, TRes extends Response>(
  handler: (req: TReq, context: TContext) => Promise<TRes>,
): (req: TReq, context: TContext) => Promise<TRes> {
  return (req, context) =>
    requestHeadersStore.run(req.headers, () => handler(req, context));
}

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => currentDb,
}));

// Supply per-request headers via AsyncLocalStorage at the Auth.js boundary so
// concurrent requests with distinct cookies never overwrite each other.
// Keep the real JWT decoder, account and project membership checks.
vi.mock("@/auth", () => ({
  auth: async () => {
    const headers = new Headers({
      cookie: requestHeadersStore.getStore()?.get("cookie") ?? "",
    });
    const user = await getToken({ req: { headers }, secret });

    return user ? { user } : null;
  },
}));

// Guard against Vitest's concurrent dynamic import("@/auth") race falling
// through to real web/auth.ts -> next-auth/lib/env.js.
vi.mock("next-auth", () => ({
  default: () => ({
    auth: async () => {
      const headers = new Headers({
        cookie: requestHeadersStore.getStore()?.get("cookie") ?? "",
      });
      const user = await getToken({ req: { headers }, secret });

      return user ? { user } : null;
    },
    signIn: vi.fn(),
    signOut: vi.fn(),
    handlers: {},
  }),
}));

/** Synchronize both HTTP change confirmations behind the real PostgreSQL advisory lock. */
async function raceConfirmBehindLock(
  pool: Pool,
  turnId: string,
  key: string,
  submit: () => Promise<Response>,
): Promise<[Response, Response]> {
  const operationKey = retryDigest([
    "maister.project-agent-conversation.change.v1",
    turnId,
    key,
  ]);
  const settled = await raceBehindLock(
    pool,
    "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
    [operationKey],
    [submit, submit],
  );
  const responses = settled.map((result) => {
    if (result.status !== "fulfilled") throw result.reason;

    return result.value;
  });

  return [responses[0]!, responses[1]!];
}

beforeAll(async () => {
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  search = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/work/search/route")
    ).POST,
  );
  detail = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/work/[taskId]/route")
    ).GET,
  );
  template = await startMainAndBrainPostgresTestDbTemplate({
    databaseName: "agent_conversation_http",
    poolMax: 8,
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
  return new NextRequest(new URL(path, origin), init);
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
  const { actor, taskId, fake } = await seedConversationAdmission(
    database,
    root,
  );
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
  const preview = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/preview/route")
    ).POST,
  );
  const create = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/route")
    ).POST,
  );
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
  const threadRoute =
    await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/route");
  const get = bindRoute(threadRoute.GET);
  const patch = bindRoute(threadRoute.PATCH);
  const sse = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/stream/route")
    ).GET,
  );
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
    taskId,
    fake,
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

it("IT-PAC-02 withholds stale previews on profile drift or membership loss during diagnostics", async () => {
  const { preview, post, subject, context, fake, database, actor, taskId } =
    await privateWireCase();
  const diagnostics = fake.transport.diagnostics.bind(fake.transport);

  const review = () =>
    preview(
      post("/preview", { ...subject, scope: { kind: "task", taskId } }),
      context,
    );

  vi.spyOn(fake.transport, "diagnostics")
    .mockImplementationOnce(async (opts) => {
      await database.pool.query(
        "UPDATE agent_project_links SET link_revision=link_revision+1 WHERE id=$1",
        [actor.agentLinkId],
      );

      return diagnostics(opts);
    })
    .mockImplementationOnce(async (opts) => {
      await database.pool.query(
        "DELETE FROM project_members WHERE project_id=$1 AND user_id=$2",
        [actor.projectId, actor.userId],
      );

      return diagnostics(opts);
    });
  await expectRefusal(await review(), 409, "CONFLICT", "preview_mismatch");
  const revoked = await hiddenResponse(await review());

  expect(revoked).toEqual(await hiddenResponse(await review()));
});

it("IT-PAI-01 binds a task exception to the reviewed scope and echoes it only on the protected turn", async () => {
  const {
    preview,
    create,
    get,
    post,
    context,
    params,
    subject,
    taskId,
    headers,
    basePath,
  } = await privateWireCase();
  const scope = { kind: "task", taskId, taskException: true };
  const intent = { ...subject, scope };
  const review = (body: unknown) => preview(post("/preview", body), context);

  expectWebApiContract("ProjectAgentConversationPreviewRequest", intent);
  const reviewed = (await expectJson(
    await review(intent),
    200,
    "ProjectAgentConversationPreview",
  )) as { proof: string };

  expect(reviewed).toMatchObject({ taskException: true });
  await expectRefusal(
    await review({
      ...subject,
      scope: { kind: "general", taskException: true },
    }),
    400,
    "CONFIG",
    "unknown_field",
  );
  for (const invalid of [
    { ...intent, scope: { ...scope, taskException: false } },
    { ...intent, references: [{ kind: "task", taskId: randomUUID() }] },
    {
      ...intent,
      references: [{ kind: "memory", noteId: "other", revisionId: "private" }],
    },
  ])
    await expectRefusal(await review(invalid), 400, "CONFIG", "invalid_body");
  const key = { "idempotency-key": randomUUID() };
  const send = (scope: unknown) =>
    create(
      post("", { intent: { ...intent, scope }, proof: reviewed.proof }, key),
      context,
    );

  await expectRefusal(
    await send({ kind: "task", taskId }),
    409,
    "CONFLICT",
    "preview_mismatch",
  );
  const receipt = (await expectJson(
    await send(scope),
    202,
    "ProjectAgentConversationTurnReceipt",
  )) as { conversationId: string };
  const thread = { ...params, conversationId: receipt.conversationId };

  expect(
    await expectJson(
      await get(request(basePath + "/" + thread.conversationId, { headers }), {
        params: Promise.resolve(thread),
      }),
      200,
      "ProjectAgentConversationDetail",
    ),
  ).toMatchObject({
    turns: {
      items: [{ scope, taskHref: "/projects/" + params.slug + "/tasks/1" }],
    },
  });
});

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
  const append = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/route")
    ).POST,
  );
  const find = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/search/route")
    ).POST,
  );
  const source = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/sources/[handle]/route")
    ).GET,
  );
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
  const cancel = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/cancel/route")
    ).POST,
  );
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
  const repeated = (await expectJson(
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
  )) as { turnId: string; version: string };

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

  const { holdPrivatePreparation } =
    await import("@/test-support/private-agent-execution");
  await holdPrivatePreparation(database.db, repeated.turnId);
  const stopPending = async () =>
    expectJson(
      await cancel(
        post(url + "/turns/" + repeated.turnId + "/cancel", {
          expectedVersion: repeated.version,
        }),
        { params: Promise.resolve({ ...owner, turnId: repeated.turnId }) },
      ),
      202,
      "ProjectAgentConversationTurnReceipt",
    );
  const pending = await stopPending();

  expect(pending).toMatchObject({
    runStatus: "Pending",
    stopRequested: true,
    released: false,
  });
  expect(await stopPending()).toEqual(pending);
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
    const checked = vi.spyOn(access, "readAuthorizedThread");
    const pending = readFrame(reader, "changed");

    // An idle pull has no wake to consume. The heartbeat must reauthorize
    // before emitting the change that the suppressed wake failed to announce.
    await advance();
    expect(checked).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(15000);
    expect(await pending).toMatchObject({ version: "3" });
    expect(checked).toHaveBeenCalledTimes(1);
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

  currentDb = database.db;
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  vi.stubEnv("DB_URL", database.databaseUrl);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await database.stop();
  });
  const { seedHistoricalThread } =
    await import("@/test-support/conversation-changes");
  const {
    anchor,
    agentId,
    userId,
    conversationId,
    turnId,
    result,
    fixture,
    hitlId,
    sources,
  } = await seedHistoricalThread(database);

  expect(sources.some((source) => source.kind === "human_answer")).toBe(true);
  const history = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/route")
    ).GET,
  );
  const source = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/sources/[handle]/route")
    ).GET,
  );
  const search = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/search/route")
    ).POST,
  );
  const stream = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/stream/route")
    ).GET,
  );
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
    const streamWake = await import("@/lib/agent-conversations/stream-wake");
    const subscribeSpy = vi.spyOn(streamWake, "subscribeConversationWake");

    try {
      const missingId = randomUUID();
      const revokedInvalid = await stream(
        request(url + "/stream?lastEventId=invalid", { headers }),
        { params: Promise.resolve(owner) },
      );
      const missingInvalid = await stream(
        request(path + "/" + missingId + "/stream?lastEventId=invalid", {
          headers,
        }),
        { params: Promise.resolve({ slug, agentId, conversationId: missingId }) },
      );

      const hiddenRevokedInvalid = await hiddenResponse(revokedInvalid);

      expect(hiddenRevokedInvalid).toEqual(
        await hiddenResponse(missingInvalid),
      );
      expect(hiddenRevokedInvalid).toEqual(hidden);
      expect(subscribeSpy).not.toHaveBeenCalled();
    } finally {
      subscribeSpy.mockRestore();
    }
    expect(
      await expectJson(await lookup(), 200, "ProjectAgentConversationPage"),
    ).toEqual({ items: [], nextCursor: null, limitation: null });
  } finally {
    await reader.cancel();
  }
}, 120_000);

async function changeWireCase() {
  const database = await template.createDatabase();

  currentDb = database.db;
  vi.stubEnv("AUTH_URL", origin);
  vi.stubEnv("AUTH_SECRET", secret);
  vi.stubEnv("MAISTER_AUTH_LOCAL_ENABLED", "true");
  vi.stubEnv("DB_URL", database.databaseUrl);
  onTestFinished(async () => {
    vi.unstubAllEnvs();
    await database.stop();
  });
  const { seedReviewableTurn } =
    await import("@/test-support/conversation-changes");
  const seed = await seedReviewableTurn(database);
  const { agentId, conversationId, turnId, userId, anchor } = seed;
  const { slug } = anchor.primary;
  const params = Promise.resolve({ slug, agentId, conversationId, turnId });
  const url =
    "/api/projects/" +
    slug +
    "/agents/" +
    encodeURIComponent(agentId) +
    "/conversations/" +
    conversationId +
    "/turns/" +
    turnId +
    "/changes/";
  const headers = {
    cookie: await sessionCookie(userId),
    origin,
    "content-type": "application/json",
  };
  const previewRoute = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/changes/preview/route")
    ).POST,
  );
  const confirmRoute = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/changes/confirm/route")
    ).POST,
  );
  const preview = (intent: unknown) =>
    previewRoute(
      request(url + "preview", {
        method: "POST",
        headers,
        body: JSON.stringify(intent),
      }),
      { params },
    );
  const confirm = (input: unknown, key?: string) =>
    confirmRoute(
      request(url + "confirm", {
        method: "POST",
        headers: key ? { ...headers, "Idempotency-Key": key } : headers,
        body: JSON.stringify(input),
      }),
      { params },
    );

  return { database, seed, preview, confirm };
}

it("IT-PAI-01 IT-EDGE-PAI-03 authenticates change previews and confirmation replays on the wire", async () => {
  const { database, seed, preview, confirm } = await changeWireCase();
  const note = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/memory/notes/route")
    ).GET,
  );

  await database.pool.query(
    "ALTER TABLE agent_memory_vaults ADD CONSTRAINT forbid_provisioning CHECK(false)",
  );
  const slug = seed.anchor.primary.slug;
  const lookup = await note(
    request(
      "/api/projects/" +
        slug +
        "/agents/" +
        encodeURIComponent(seed.agentId) +
        "/memory/notes?path=/memories/deploy.md",
      {
        headers: { cookie: await sessionCookie(seed.userId) },
      },
    ),
    { params: Promise.resolve({ slug, agentId: seed.agentId }) },
  );

  expect(lookup.status).toBe(404);
  expect(
    (await database.pool.query("SELECT id FROM agent_memory_vaults")).rows,
  ).toEqual([]);
  await database.pool.query(
    "ALTER TABLE agent_memory_vaults DROP CONSTRAINT forbid_provisioning",
  );
  const intent = {
    action: "vault_create",
    path: "deploy.md",
    rationale: "Reviewed workflow.",
    sourceHandles: seed.sourceHandles,
    base: null,
    body: "Always verify deployed versions.",
  };

  await expectRefusal(
    await preview({ ...intent, agentId: seed.agentId }),
    400,
    "CONFIG",
    "unknown_field",
  );
  await expectRefusal(
    await preview({ ...intent, base: {} }),
    400,
    "CONFIG",
    "invalid_body",
  );
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };
  const key = randomUUID();
  const input = { intent, proof: proposed.proof };

  await expectRefusal(
    await confirm(input),
    400,
    "CONFIG",
    "missing_idempotency_key",
  );
  await expectRefusal(
    await confirm(input, "key"),
    400,
    "CONFIG",
    "invalid_idempotency_key",
  );
  const receipt = await expectJson(
    await confirm(input, key),
    200,
    "ProjectAgentConversationChangeReceipt",
  );

  expect(
    await expectJson(
      await confirm(input, key),
      200,
      "ProjectAgentConversationChangeReceipt",
    ),
  ).toEqual(receipt);
  await expectRefusal(
    await confirm({ ...input, intent: { ...intent, body: "Replaced" } }, key),
    409,
    "CONFLICT",
    "idempotency_payload_mismatch",
  );
  await database.pool.query(
    "UPDATE project_members SET role='member' WHERE project_id=$1",
    [seed.projectId],
  );
  await expectRefusal(
    await confirm(input, key),
    403,
    "UNAUTHORIZED",
    "forbidden_action",
  );
  await database.pool.query("DELETE FROM hitl_requests WHERE id=$1", [
    seed.hitlId,
  ]);
  expect(await hiddenResponse(await preview(intent))).toEqual(
    await hiddenResponse(await confirm(input, key)),
  );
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
  const find = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/search/route")
    ).POST,
  );
  const append = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/route")
    ).POST,
  );
  const cancel = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/turns/[turnId]/cancel/route")
    ).POST,
  );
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
  const stream = bindRoute(
    (
      await import("@/app/api/projects/[slug]/agents/[agentId]/conversations/[conversationId]/stream/route")
    ).GET,
  );
  const listener = await import("@/lib/agent-conversations/stream-wake");
  const subscribe = vi.spyOn(listener, "subscribeConversationWake");

  try {
    const response = await stream(
      request(basePath + url + "/stream", { headers: { cookie: otherCookie } }),
      thread,
    );
    expect(await hiddenResponse(response)).toEqual(hidden);
    expect(subscribe).not.toHaveBeenCalled();
  } finally {
    subscribe.mockRestore();
  }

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

it("IT-PAR-01 refuses oversize comparisons on preview and send without accepting a partial selection", async () => {
  const { preview, create, post, context, subject, database } =
    await privateWireCase();
  const intent = {
    ...subject,
    scope: {
      kind: "comparison",
      from: "2025-01-01T00:00:00Z",
      to: "2025-01-10T00:00:00Z",
      pairs: Array.from({ length: 21 }, () => ({
        taskId: "one",
        runId: randomUUID(),
      })),
    },
  };

  await expectRefusal(
    await preview(post("/preview", intent), context),
    422,
    "CONFIG",
    "selection_limit_exceeded",
  );
  await expectRefusal(
    await create(
      post(
        "",
        { intent, proof: "opaque" },
        { "idempotency-key": randomUUID() },
      ),
      context,
    ),
    422,
    "CONFIG",
    "selection_limit_exceeded",
  );
  expect(
    (
      await database.pool.query(
        "SELECT count(*)::int AS turns FROM project_agent_conversation_turns",
      )
    ).rows,
  ).toEqual([{ turns: 1 }]);
}, 120_000);

async function installPromptPackage({
  database,
  seed,
}: Awaited<ReturnType<typeof changeWireCase>>) {
  const { pool } = database;
  const { projectId, agentId } = seed;
  const { renderAgentDefinition } = await import("@/lib/agents/definition");
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = await mkdtempReal("review-package-");

  onTestFinished(() => rm(root, { recursive: true, force: true }));
  const [packageName, name] = agentId.split(":");
  const install = randomUUID();
  const inherited = "Verify the change against the project contract.\n";

  await mkdir(root + "/maister-agents");
  await writeFile(
    root + "/maister-agents/" + name + ".md",
    renderAgentDefinition({
      id: agentId,
      name: "Designer",
      description: "Spec report",
      mode: "session",
      workspace: "repo_read",
      riskTier: "read_only",
      triggers: ["manual"],
      prompt: inherited,
    }),
  );
  await pool.query(
    `INSERT INTO package_installs
    (id,source_url,name,version_label,resolved_revision,manifest,manifest_digest,installed_path,package_status,trust_status)
    VALUES ($1,'github.com/test/review',$2,'v2.0.0','pin-2','{}','digest',$3,'Installed','trusted')`,
    [install, packageName, root],
  );
  await pool.query(
    `INSERT INTO project_package_attachments(id,project_id,package_name,package_install_id)
    VALUES ($1,$2,$3,$4)`,
    [randomUUID(), projectId, packageName, install],
  );

  return inherited;
}

it("IT-PAI-04 permits extending verified current instructions without exporting historical-only or private text", async () => {
  const wire = await changeWireCase();
  const { database, seed, preview, confirm } = wire;
  const { readBindingImpact } = await import("@/lib/agents/binding-review");
  const { prompt, promptSha256 } = seed.anchor.primary.projectAgentProfile;
  const replacement = async (priorPromptSha256: string | null) => ({
    action: "prompt_replace",
    base: {
      ...(await readBindingImpact(seed.db, seed.actor)).guard,
      priorPromptSha256,
    },
    rationale: "Require evidence when handing off.",
    prompt: prompt + "\nCite the exact verification check.",
    sourceHandles: seed.sourceHandles,
  });
  const refused = async (change: unknown) =>
    expectRefusal(
      await preview(change),
      422,
      "PRECONDITION",
      "source_not_exportable",
    );

  await installPromptPackage(wire);
  await refused(await replacement(null));
  await database.pool.query(
    "UPDATE agent_project_links SET prompt_override=$2,link_revision=link_revision+1 WHERE id=$1",
    [seed.fixture.linkId, prompt],
  );
  const intent = await replacement(promptSha256);

  for (const text of [
    "PRIVATE reason?",
    "No recorded reason",
    "https://user:password@example.com",
  ])
    await refused({ ...intent, prompt: intent.prompt + "\n" + text });
  await refused({
    action: "vault_create",
    base: null,
    path: "review.md",
    body: intent.prompt,
    rationale: intent.rationale,
    sourceHandles: intent.sourceHandles,
  });
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };

  expect(proposed).toMatchObject({
    before: prompt,
    after: intent.prompt,
    instructions: {
      currentSha256: promptSha256,
      historicalSha256: promptSha256,
    },
  });
  expect(
    await expectJson(
      await confirm({ intent, proof: proposed.proof }, randomUUID()),
      200,
      "ProjectAgentConversationChangeReceipt",
    ),
  ).toMatchObject({ destination: "project_instructions", state: "applied" });
  expect(
    (
      await database.pool.query(
        "SELECT prompt_override FROM agent_project_links WHERE id=$1",
        [seed.fixture.linkId],
      )
    ).rows,
  ).toEqual([{ prompt_override: intent.prompt }]);
}, 120_000);

it("IT-EDGE-PAI-03 binds prompt confirmation and its private receipt atomically across concurrent HTTP replay, failure and revocation", async () => {
  const wire = await changeWireCase();
  const { database, seed, preview, confirm } = wire;
  const { pool } = database;
  const { projectId, fixture, db, userId } = seed;
  const { getConversation } =
    await import("@/lib/agent-conversations/thread-store");
  const offeredActions = async () =>
    (await getConversation(db, seed.owner, () => ({ limit: 1 }))).turns.items[0]
      .actions;

  expect(await offeredActions()).toContain("preview_change");
  const { readBindingImpact } = await import("@/lib/agents/binding-review");
  const inherited = await installPromptPackage(wire);
  const { guard } = await readBindingImpact(db, seed.actor);
  const intent = {
    action: "prompt_replace",
    base: { ...guard, priorPromptSha256: null },
    rationale: "Establish a project-wide verification rule.",
    prompt: "Cite the exact verification check before handing work off.",
    sourceHandles: seed.sourceHandles,
  };
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };

  expect(proposed).toMatchObject({
    before: inherited,
    after: intent.prompt,
    instructions: {
      inherited,
      historical: "Original persona",
      historicalOrigin: "project",
      currentOrigin: "package",
    },
  });
  const key = randomUUID();
  const submit = () => confirm({ intent, proof: proposed.proof }, key);
  const effects = async () =>
    (
      await pool.query(
        `SELECT l.prompt_override AS prompt,l.link_revision AS revision,
      (SELECT count(*)::int FROM project_agent_conversation_change_receipts) receipts
    FROM agent_project_links l WHERE id=$1`,
        [fixture.linkId],
      )
    ).rows[0];
  const original = await effects();

  expect(original).toEqual({
    prompt: null,
    revision: guard.expectedRevision,
    receipts: 0,
  });
  await expectRefusal(
    await preview({ ...intent, toolAuthorityOverride: {} }),
    400,
    "CONFIG",
    "unknown_field",
  );
  await expectRefusal(
    await confirm(
      {
        intent: { ...intent, prompt: "Unreviewed override" },
        proof: proposed.proof,
      },
      key,
    ),
    409,
    "CONFLICT",
    "preview_mismatch",
  );
  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts ADD CONSTRAINT fail_after_override CHECK(false)",
  );
  const failure = await expectJson(
    await submit(),
    500,
    "ProjectAgentConversationErrorBody",
  );

  expect(JSON.stringify(failure)).not.toContain(intent.prompt);
  expect(await effects()).toEqual(original);
  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts DROP CONSTRAINT fail_after_override",
  );
  const [response, concurrent] = await raceConfirmBehindLock(
    pool,
    seed.owner.turnId,
    key,
    submit,
  );
  const receipt = await expectJson(
    response,
    200,
    "ProjectAgentConversationChangeReceipt",
  );

  expect(receipt).toEqual({
    destination: "project_instructions",
    state: "applied",
    id: fixture.linkId,
    revision: String(original.revision + 1),
  });
  expect(
    await expectJson(concurrent, 200, "ProjectAgentConversationChangeReceipt"),
  ).toEqual(receipt);
  expect(
    await expectJson(
      await submit(),
      200,
      "ProjectAgentConversationChangeReceipt",
    ),
  ).toEqual(receipt);
  await expectRefusal(
    await confirm(
      {
        intent: { ...intent, prompt: "Changed after commit" },
        proof: proposed.proof,
      },
      key,
    ),
    409,
    "CONFLICT",
    "idempotency_payload_mismatch",
  );
  await expectRefusal(
    await preview(intent),
    409,
    "CONFLICT",
    "binding_changed",
  );
  await pool.query(
    "UPDATE project_members SET role='member' WHERE project_id=$1 AND user_id=$2",
    [projectId, userId],
  );
  expect(await offeredActions()).not.toContain("preview_change");
  await expectRefusal(await submit(), 403, "UNAUTHORIZED", "forbidden_action");
  expect(await effects()).toEqual({
    prompt: intent.prompt,
    revision: original.revision + 1,
    receipts: 1,
  });
}, 120_000);

it("IT-PAI-05 IT-EDGE-PAI-03 binds exact vault promotion to one HTTP receipt and refuses native review after a missing dependency", async () => {
  const { database, seed, preview, confirm } = await changeWireCase();
  const { pool } = database;
  const { seedPromotionSource } =
    await import("@/test-support/conversation-promotion");
  const { intent, wording } = await seedPromotionSource(database, seed);
  const effects = async () =>
    (
      await pool.query(`SELECT
    (SELECT count(*)::int FROM agent_memory_promotions) promotions,
    (SELECT count(*)::int FROM brain_evidence_witnesses) witnesses,
    (SELECT count(*)::int FROM brain_proposals) proposals,
    (SELECT count(*)::int FROM project_agent_conversation_change_receipts WHERE action_kind='promote') receipts`)
    ).rows[0];

  await expectRefusal(
    await preview({
      ...intent,
      base: { ...intent.base, contentSha256: "f".repeat(64) },
    }),
    409,
    "CONFLICT",
    "base_revision_stale",
  );
  const proposed = (await expectJson(
    await preview(intent),
    200,
    "ProjectAgentConversationChangePreview",
  )) as { proof: string };

  expect(proposed).toMatchObject({
    destination: "knowledge_add",
    before: null,
    after: wording,
  });
  const key = randomUUID();
  const submit = () => confirm({ intent, proof: proposed.proof }, key);

  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts ADD CONSTRAINT fail_promotion CHECK(action_kind<>'promote')",
  );
  const failed = await expectJson(
    await submit(),
    500,
    "ProjectAgentConversationErrorBody",
  );

  expect(JSON.stringify(failed)).not.toContain(wording);
  expect(await effects()).toEqual({
    promotions: 0,
    witnesses: 0,
    proposals: 0,
    receipts: 0,
  });
  await pool.query(
    "ALTER TABLE project_agent_conversation_change_receipts DROP CONSTRAINT fail_promotion",
  );
  const pair = await raceConfirmBehindLock(
    pool,
    seed.owner.turnId,
    key,
    submit,
  );
  const receipt = (await expectJson(
    pair[0],
    200,
    "ProjectAgentConversationChangeReceipt",
  )) as { id: string };

  expect(receipt).toMatchObject({
    destination: "knowledge_add",
    state: "pending",
    revision: null,
  });
  for (const response of [pair[1], await submit()])
    expect(
      await expectJson(response, 200, "ProjectAgentConversationChangeReceipt"),
    ).toEqual(receipt);
  await expectRefusal(
    await confirm(
      { intent: { ...intent, destination: "brain" }, proof: proposed.proof },
      key,
    ),
    409,
    "CONFLICT",
    "idempotency_payload_mismatch",
  );
  expect(await effects()).toEqual({
    promotions: 1,
    witnesses: 1,
    proposals: 1,
    receipts: 1,
  });
  const { listProposalReviews, readProposalReviewCounter } =
    await import("@/lib/queries/knowledge-memory-reviews");
  const pending = async () =>
    (await listProposalReviews(seed.db, seed.userId, { limit: 10 })).items;
  const count = async () =>
    (await readProposalReviewCounter(seed.db, seed.userId)).reviews;

  expect(await pending()).toMatchObject([
    { id: receipt.id, kind: "knowledge" },
  ]);
  expect(await count()).toBe(1);
  await pool.query("DELETE FROM hitl_requests WHERE id=$1", [seed.hitlId]);
  expect(await pending()).toEqual([]);
  expect(await count()).toBe(0);
  expect(await hiddenResponse(await submit())).toEqual(
    await hiddenResponse(await preview(intent)),
  );
  const { reviewKnowledgeProposal } =
    await import("@/lib/brain/knowledge-proposals");

  await expect(
    reviewKnowledgeProposal(seed.db, {
      principal: { kind: "user", userId: seed.userId },
      proposalId: receipt.id,
      expectedRevision: 1,
      decision: "accept",
      reason: "Review after withdrawal",
      idempotencyKey: randomUUID(),
    }),
  ).rejects.toMatchObject({ code: "PRECONDITION" });
  expect(
    (
      await pool.query(
        "SELECT status,published_record_id FROM brain_proposals WHERE id=$1",
        [receipt.id],
      )
    ).rows,
  ).toEqual([{ status: "pending", published_record_id: null }]);
}, 120_000);

it("POST .../preview returns 422 purpose_isolation_unavailable on an unqualified host without mutating execution_hosts", async () => {
  const { database, preview, post, subject, context } = await privateWireCase();
  const { pool } = database;

  await pool.query(
    `UPDATE execution_hosts
        SET capabilities = jsonb_set(
          jsonb_set(capabilities, '{isolation,driver}', '"darwin_seatbelt"'::jsonb),
          '{isolation,os}',
          '"darwin"'::jsonb
        )`,
  );
  const beforeHosts = (
    await pool.query(
      "SELECT id, readiness, capabilities, updated_at FROM execution_hosts ORDER BY id",
    )
  ).rows;

  await expectRefusal(
    await preview(post("/preview", subject), context),
    422,
    "PRECONDITION",
    "purpose_isolation_unavailable",
  );

  const afterHosts = (
    await pool.query(
      "SELECT id, readiness, capabilities, updated_at FROM execution_hosts ORDER BY id",
    )
  ).rows;

  expect(afterHosts).toEqual(beforeHosts);
}, 120_000);
