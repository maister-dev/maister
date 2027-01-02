import { NextRequest } from "next/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(),
  assertInteractiveLaunchOrigin: vi.fn(),
  interactiveTaskLaunchPrincipal: vi.fn(),
  getDb: vi.fn(),
  authorizeAgentTaskReturnAccess: vi.fn(),
  previewAgentTaskReturn: vi.fn(),
  submitAgentTaskReturn: vi.fn(),
  wakeAcceptedTaskLaunch: vi.fn(),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: mocks.requireActiveSession,
}));
vi.mock("@/lib/tasks/launch-http", () => ({
  assertInteractiveLaunchOrigin: mocks.assertInteractiveLaunchOrigin,
}));
vi.mock("@/lib/tasks/admission-types", () => ({
  interactiveTaskLaunchPrincipal: mocks.interactiveTaskLaunchPrincipal,
}));
vi.mock("@/lib/db/client", () => ({
  getDb: mocks.getDb,
}));
vi.mock("@/lib/tasks/launch-wake", () => ({
  wakeAcceptedTaskLaunch: mocks.wakeAcceptedTaskLaunch,
}));
vi.mock("@/lib/tasks/return-for-corrections", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/tasks/return-for-corrections")>();

  return {
    ...actual,
    authorizeAgentTaskReturnAccess: mocks.authorizeAgentTaskReturnAccess,
    previewAgentTaskReturn: mocks.previewAgentTaskReturn,
    submitAgentTaskReturn: mocks.submitAgentTaskReturn,
  };
});

import { POST as postReturn } from "@/app/api/runs/[runId]/return/route";
import { POST as postReturnPreview } from "@/app/api/runs/[runId]/return-preview/route";

const RUN_ID = "00000000-0000-4000-8000-000000000001";
const PARAMS = { params: Promise.resolve({ runId: RUN_ID }) };

function makeRequest(
  path: string,
  body: string,
  headers: Record<string, string> = {},
): NextRequest {
  return new NextRequest(`http://localhost${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...headers,
    },
    body,
  });
}

describe("return and return-preview Cache-Control headers", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.requireActiveSession.mockResolvedValue({ id: "user-1" });
    mocks.assertInteractiveLaunchOrigin.mockReturnValue(undefined);
    mocks.interactiveTaskLaunchPrincipal.mockResolvedValue({
      kind: "user",
      userId: "user-1",
    });
    mocks.getDb.mockReturnValue({});
    mocks.authorizeAgentTaskReturnAccess.mockResolvedValue(undefined);
  });

  it("sets Cache-Control: private, no-store on all /return error and success responses", async () => {
    // 422 missing Idempotency-Key
    const missingKey = await postReturn(
      makeRequest(`/api/runs/${RUN_ID}/return`, "{}"),
      PARAMS,
    );

    expect(missingKey.status).toBe(422);
    expect(missingKey.headers.get("cache-control")).toBe("private, no-store");

    // 422 invalid body
    const invalidBody = await postReturn(
      makeRequest(`/api/runs/${RUN_ID}/return`, "{}", {
        "idempotency-key": "key-1",
      }),
      PARAMS,
    );

    expect(invalidBody.status).toBe(422);
    expect(invalidBody.headers.get("cache-control")).toBe("private, no-store");

    // 404 unavailable run
    mocks.authorizeAgentTaskReturnAccess.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Run is unavailable", {
        details: { reason: "run_unavailable" },
      }),
    );
    const notFound = await postReturn(
      makeRequest(`/api/runs/${RUN_ID}/return`, "{}", {
        "idempotency-key": "key-1",
      }),
      PARAMS,
    );

    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("cache-control")).toBe("private, no-store");

    // 401 unauthenticated
    mocks.requireActiveSession.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "Sign in required"),
    );
    const unauth = await postReturn(
      makeRequest(`/api/runs/${RUN_ID}/return`, "{}", {
        "idempotency-key": "key-1",
      }),
      PARAMS,
    );

    expect(unauth.status).toBe(401);
    expect(unauth.headers.get("cache-control")).toBe("private, no-store");

    // 413 body too large
    const huge = await postReturn(
      makeRequest(
        `/api/runs/${RUN_ID}/return`,
        JSON.stringify({ pad: "a".repeat(130 * 1024) }),
        { "idempotency-key": "key-1" },
      ),
      PARAMS,
    );

    expect(huge.status).toBe(413);
    expect(huge.headers.get("cache-control")).toBe("private, no-store");

    // 500 internal error
    mocks.authorizeAgentTaskReturnAccess.mockRejectedValueOnce(
      new Error("unexpected"),
    );
    const internal = await postReturn(
      makeRequest(`/api/runs/${RUN_ID}/return`, "{}", {
        "idempotency-key": "key-1",
      }),
      PARAMS,
    );

    expect(internal.status).toBe(500);
    expect(internal.headers.get("cache-control")).toBe("private, no-store");

    const validReturnBody = JSON.stringify({
      expectedPreviewDigest: "a".repeat(64),
      expectedTaskRevision: 3,
      expectedTargetRevision: 2,
      instructions: "Address review comment",
    });

    // 201 created
    mocks.submitAgentTaskReturn.mockResolvedValueOnce({
      kind: "transferred",
      receipt: { intentId: "intent-1", state: "accepted" },
    });
    const created = await postReturn(
      makeRequest(`/api/runs/${RUN_ID}/return`, validReturnBody, {
        "idempotency-key": "key-created",
      }),
      PARAMS,
    );

    expect(created.status).toBe(201);
    expect(created.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.wakeAcceptedTaskLaunch).toHaveBeenCalledTimes(1);

    // 200 replayed
    mocks.submitAgentTaskReturn.mockResolvedValueOnce({
      kind: "replayed",
      receipt: { intentId: "intent-1", state: "accepted" },
    });
    const replayed = await postReturn(
      makeRequest(`/api/runs/${RUN_ID}/return`, validReturnBody, {
        "idempotency-key": "key-created",
      }),
      PARAMS,
    );

    expect(replayed.status).toBe(200);
    expect(replayed.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.wakeAcceptedTaskLaunch).toHaveBeenCalledTimes(2);
  });

  it("sets Cache-Control: private, no-store on all /return-preview error and success responses", async () => {
    // 422 invalid body
    const invalidBody = await postReturnPreview(
      makeRequest(
        `/api/runs/${RUN_ID}/return-preview`,
        JSON.stringify({ unknownField: true }),
      ),
      PARAMS,
    );

    expect(invalidBody.status).toBe(422);
    expect(invalidBody.headers.get("cache-control")).toBe("private, no-store");

    // 403 unauthorized
    mocks.authorizeAgentTaskReturnAccess.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "Forbidden"),
    );
    const forbidden = await postReturnPreview(
      makeRequest(`/api/runs/${RUN_ID}/return-preview`, "{}"),
      PARAMS,
    );

    expect(forbidden.status).toBe(403);
    expect(forbidden.headers.get("cache-control")).toBe("private, no-store");

    // 404 unavailable run
    mocks.authorizeAgentTaskReturnAccess.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "Run is unavailable", {
        details: { reason: "run_unavailable" },
      }),
    );
    const notFound = await postReturnPreview(
      makeRequest(`/api/runs/${RUN_ID}/return-preview`, "{}"),
      PARAMS,
    );

    expect(notFound.status).toBe(404);
    expect(notFound.headers.get("cache-control")).toBe("private, no-store");

    // 500 internal error
    mocks.previewAgentTaskReturn.mockRejectedValueOnce(new Error("unexpected"));
    const internal = await postReturnPreview(
      makeRequest(`/api/runs/${RUN_ID}/return-preview`, "{}"),
      PARAMS,
    );

    expect(internal.status).toBe(500);
    expect(internal.headers.get("cache-control")).toBe("private, no-store");

    // 200 success
    mocks.previewAgentTaskReturn.mockResolvedValueOnce({ ok: true });
    const ok = await postReturnPreview(
      makeRequest(`/api/runs/${RUN_ID}/return-preview`, "{}"),
      PARAMS,
    );

    expect(ok.status).toBe(200);
    expect(ok.headers.get("cache-control")).toBe("private, no-store");
  });
});
