import type { DelegationSeedCtx } from "@/test-support/delegation-seed";
import type { PostgresTestDbTemplate } from "@/test-support/pg-container";

import { randomUUID } from "node:crypto";

import { encode, getToken } from "next-auth/jwt";
import { NextRequest } from "next/server";
import { afterAll, beforeAll, expect, it, vi } from "vitest";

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
let ctx: DelegationSeedCtx;
let requestHeaders: Headers;
let search: typeof import("@/app/api/projects/[slug]/agents/[agentId]/work/search/route").POST;
let detail: typeof import("@/app/api/projects/[slug]/agents/[agentId]/work/[taskId]/route").GET;

vi.mock("@/lib/db/client", async (original) => ({
  ...(await original<typeof import("@/lib/db/client")>()),
  getDb: () => ctx.db,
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
  ctx = await startDelegationCase(template);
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
  ctx = await startDelegationCase(template);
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
