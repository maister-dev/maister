import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";

import { callExt, restResponseToToolError, readToolResponse } from "@/rest";

const BASE_URL = "http://localhost:3000";
const AUTH = "Bearer mai_test";

let fetchSpy: MockInstance<typeof fetch>;

function mockOnce(response: Response): void {
  fetchSpy.mockResolvedValueOnce(response);
}

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch") as unknown as MockInstance<
    typeof fetch
  >;
});

describe("UT-EDGE-EXTM-03 bounded REST conversion", () => {
  it("preserves safe details without code and strips diagnostics", async () => {
    const details = { reason: "delivery_unavailable", retryAllowed: true, currentRevision: 0 };
    const result = await restResponseToToolError(Response.json({
      message: "Bearer secret", stack: "secret",
      details: { ...details, token: "secret", handoff: "//secret", ownerId: "secret" },
    }, { status: 503 }));
    expect(result).toMatchObject({ status: 503, publicBody: { details } });
    expect(JSON.stringify(result)).not.toContain("secret");
    const invalid = await restResponseToToolError(new Response("private-stack", { status: 502 }));
    expect(JSON.stringify(invalid)).not.toContain("private-stack");
  });

  it("accepts a documented 204 only and keeps business outcomes distinct", async () => {
    for(const name of ["agent_attach","agent_update","agent_detach"]){
      expect(await readToolResponse(Response.json({status:"stored"}),name,"POST"))
        .toMatchObject({isError:true,publicBody:{details:{outcome:"unknown"}}});
    }
    const incomplete = await readToolResponse(Response.json({ runId: "r" }, { status: 202 }), "run_operator_message", "POST");
    expect(incomplete).toMatchObject({
      isError: true, publicBody: { details: { outcome: "unknown", nextAction: "reconcile" } },
    });
    const empty = () => new Response(null, { status: 204 });
    expect(await readToolResponse(empty(), "notification_subscription_delete", "DELETE"))
      .toEqual({ status: 204 });
    for (const [status, outcome] of [[202, "refused_requires_rework"], [200, "launch_failed"]] as const) {
      expect(await readToolResponse(Response.json({ outcome }, { status }), "operation", "POST"))
        .toEqual({ outcome });
    }
    for (const res of [empty(), new Response(""), new Response("{"), Response.json({ intentId: "only" })]) {
      expect(await readToolResponse(res, "task_launch", "POST")).toMatchObject({
        isError: true, code: "UPSTREAM", publicBody: {
          details: { reason: "invalid_upstream_response", outcome: "unknown", nextAction: "reconcile" },
        },
      });
    }
  });
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("callExt — outbound request shape", () => {
  it("issues a GET to the interpolated URL with the forwarded Authorization", async () => {
    mockOnce(new Response(JSON.stringify({ tasks: [] }), { status: 200 }));

    await callExt({
      baseUrl: BASE_URL,
      authHeader: AUTH,
      method: "GET",
      path: "/api/v1/ext/projects/demo/tasks",
    });

    const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];

    expect(url).toBe(`${BASE_URL}/api/v1/ext/projects/demo/tasks`);
    expect(init.method).toBe("GET");
    expect((init.headers as Record<string, string>).Authorization).toBe(AUTH);
    expect(init.body).toBeUndefined();
  });

  it("serializes the JSON body and sets a JSON content-type on POST", async () => {
    mockOnce(new Response(JSON.stringify({ taskId: "t1" }), { status: 201 }));

    await callExt({
      baseUrl: BASE_URL,
      authHeader: AUTH,
      method: "POST",
      path: "/api/v1/ext/projects/demo/tasks",
      body: { title: "T", prompt: "P", flowId: "bugfix" },
    });

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
    const headers = init.headers as Record<string, string>;

    expect(init.method).toBe("POST");
    expect(headers.Authorization).toBe(AUTH);
    expect(headers["Content-Type"]).toMatch(/application\/json/);
    expect(JSON.parse(init.body as string)).toEqual({
      title: "T",
      prompt: "P",
      flowId: "bugfix",
    });
  });

  it("forwards the AbortSignal to fetch", async () => {
    mockOnce(new Response(JSON.stringify({ tasks: [] }), { status: 200 }));

    const controller = new AbortController();

    await callExt({
      baseUrl: BASE_URL,
      authHeader: AUTH,
      method: "GET",
      path: "/api/v1/ext/projects/demo/tasks",
      signal: controller.signal,
    });

    const [, init] = fetchSpy.mock.calls[0] as [string, RequestInit];

    expect(init.signal).toBe(controller.signal);
  });
});

describe("restResponseToToolError — faithful upstream surfacing", () => {
  it("preserves a 401 status and upstream code", async () => {
    const res = new Response(
      JSON.stringify({ code: "UNAUTHORIZED", message: "bad token" }),
      { status: 401 },
    );

    const err = await restResponseToToolError(res);

    expect(err.isError).toBe(true);
    expect(err.status).toBe(401);
    expect(err.code).toBe("UNAUTHORIZED");
    expect(err.message).not.toContain("bad token");
  });

  it("preserves a 404 status and upstream code (existence-hide)", async () => {
    const res = new Response(
      JSON.stringify({ code: "NOT_FOUND", message: "no such task" }),
      { status: 404 },
    );

    const err = await restResponseToToolError(res);

    expect(err.isError).toBe(true);
    expect(err.status).toBe(404);
    expect(err.code).toBe("NOT_FOUND");
  });

  it("preserves a 422 status and upstream code", async () => {
    const res = new Response(
      JSON.stringify({ code: "VALIDATION", message: "flowId not in project" }),
      { status: 422 },
    );

    const err = await restResponseToToolError(res);

    expect(err.isError).toBe(true);
    expect(err.status).toBe(422);
    expect(err.code).toBe("VALIDATION");
  });

  // MEDIUM-1 regression: non-JSON upstream body (e.g. nginx 502 HTML) must not throw
  it("returns fallback error with correct status on non-JSON upstream body", async () => {
    const res = new Response("<html>Bad Gateway</html>", { status: 502 });

    const err = await restResponseToToolError(res);

    expect(err.isError).toBe(true);
    expect(err.status).toBe(502);
    expect(err.code).toBe("UPSTREAM");
  });

  it("preserves extended safeDetails fields and falls back to Retry-After header", async () => {
    const res = new Response(
      JSON.stringify({
        code: "CONFLICT",
        message: "rate limited / duplicate",
        details: {
          reason: "upload_quota_exceeded",
          existingTaskId: "task-42",
          requiredScope: "scratch:start",
          requiredAction: "launchRun",
          operation: "externalScratchStart",
          operationId: "op-99",
          slotKey: "slot-1",
          label: "primary",
          integrityLimit: 100,
          secretLeak: "must-strip",
        },
      }),
      { status: 429, headers: { "Retry-After": "17" } },
    );

    const err = await restResponseToToolError(res);

    expect(err.status).toBe(429);
    expect(err.publicBody?.details).toEqual({
      reason: "upload_quota_exceeded",
      retryAfterSeconds: 17,
      existingTaskId: "task-42",
      requiredScope: "scratch:start",
      requiredAction: "launchRun",
      operation: "externalScratchStart",
      operationId: "op-99",
      slotKey: "slot-1",
      label: "primary",
      integrityLimit: 100,
    });
    expect(JSON.stringify(err)).not.toContain("must-strip");
  });

  it("parses HTTP-date Retry-After headers into retryAfterSeconds", async () => {
    const future = new Date(Date.now() + 25_000).toUTCString();
    const res = new Response(JSON.stringify({ code: "RATE_LIMIT" }), {
      status: 429,
      headers: { "Retry-After": future },
    });

    const err = await restResponseToToolError(res);
    const details = err.publicBody?.details as
      | { retryAfterSeconds?: unknown }
      | undefined;

    expect(err.status).toBe(429);
    expect(typeof details?.retryAfterSeconds).toBe("number");
    expect(details?.retryAfterSeconds).toBeGreaterThanOrEqual(1);
    expect(details?.retryAfterSeconds).toBeLessThanOrEqual(30);
  });

  it("drops oversized (>32 KiB) error bodies safely and returns UPSTREAM", async () => {
    const huge = JSON.stringify({
      code: "CONFLICT",
      message: "x".repeat(40_000),
    });
    const res = new Response(huge, { status: 409 });

    const err = await restResponseToToolError(res);

    expect(err.isError).toBe(true);
    expect(err.status).toBe(409);
    expect(err.code).toBe("UPSTREAM");
    expect(JSON.stringify(err).length).toBeLessThan(1024);
  });

  it("keeps only the local task review link for session-required and non-code acceptance refusals", async () => {
    const reviewUrl = "/projects/demo/tasks/42";
    const refused = (reason: string, url: string) => restResponseToToolError(Response.json({
      code: "PRECONDITION",
      details: { reason, reviewUrl: url },
    }, { status: 409 }), "task_complete");

    for (const reason of [
      "non_code_acceptance_requires_session",
      "non_code_acceptance_required",
    ]) {
      expect((await refused(reason, reviewUrl)).publicBody.details).toMatchObject({
        reason,
        reviewUrl,
      });
      expect(
        (await refused(reason, "//untrusted/tasks/42")).publicBody.details,
      ).not.toHaveProperty("reviewUrl");
    }
  });

  it("suppresses details.handoff on 401/403/404 but preserves valid relative handoff on 409", async () => {
    for (const status of [401, 403, 404]) {
      const res = new Response(
        JSON.stringify({
          code: "FORBIDDEN",
          details: { reason: "denied", handoff: "/runs/run-1" },
        }),
        { status },
      );
      const err = await restResponseToToolError(res);

      expect(err.publicBody?.details).toEqual({ reason: "denied" });
    }

    const conflict = new Response(
      JSON.stringify({
        code: "CONFLICT",
        details: { reason: "rework_required", handoff: "/runs/run-1" },
      }),
      { status: 409 },
    );
    const err = await restResponseToToolError(conflict);

    expect(err.publicBody?.details).toEqual({
      reason: "rework_required",
      handoff: "/runs/run-1",
    });
  });
});
