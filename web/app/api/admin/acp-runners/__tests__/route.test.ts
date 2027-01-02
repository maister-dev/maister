import type { NextRequest } from "next/server";

import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { MaisterError } from "@/lib/errors";

const mocks = vi.hoisted(() => ({
  checkSupervisorDiagnostics: vi.fn(),
  requireGlobalRole: vi.fn(),
}));

type FakeQuery = {
  where: () => Promise<Record<string, unknown>[]>;
  then: PromiseLike<Record<string, unknown>[]>["then"];
};

const state: {
  runners: Record<string, unknown>[];
  settings: Record<string, unknown>[];
  runs: Record<string, unknown>[];
  sessions: Record<string, unknown>[];
  inserts: Array<{ tableName: string; values: unknown }>;
  updates: Array<{ tableName: string; values: unknown }>;
  deletes: Array<{ tableName: string }>;
} = {
  runners: [],
  settings: [],
  runs: [],
  sessions: [],
  inserts: [],
  updates: [],
  deletes: [],
};

function rowsForTable(table: unknown): Record<string, unknown>[] {
  const tableName = getTableName(table as never);

  if (tableName === "platform_acp_runners") return state.runners;
  if (tableName === "platform_runtime_settings") return state.settings;
  if (tableName === "runs") return state.runs;
  if (tableName === "run_sessions") return state.sessions;

  return [];
}

function queryFor(table: unknown): FakeQuery {
  const nextRows = async () => rowsForTable(table);

  return {
    where: nextRows,
    then: <TResult1 = Record<string, unknown>[], TResult2 = never>(
      onfulfilled?:
        | ((
            value: Record<string, unknown>[],
          ) => TResult1 | PromiseLike<TResult1>)
        | null,
      onrejected?:
        ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) => nextRows().then(onfulfilled, onrejected),
  };
}

const fakeDb = {
  select: () => ({
    from: (table: unknown) => queryFor(table),
  }),
  insert: (table: unknown) => ({
    values: (values: unknown) => {
      const tableName = getTableName(table as never);

      state.inserts.push({ tableName, values });
      const id = (values as { id?: string }).id;
      const conflict =
        tableName === "platform_acp_runners" &&
        state.runners.some((r) => (r as { id?: string }).id === id);

      return {
        onConflictDoUpdate: async () => undefined,
        onConflictDoNothing: () => ({
          returning: async () => (conflict ? [] : [{ id }]),
        }),
      };
    },
  }),
  update: (table: unknown) => ({
    set: (values: unknown) => {
      const tableName = getTableName(table as never);

      state.updates.push({ tableName, values });

      return {
        where: async () => undefined,
      };
    },
  }),
  delete: (table: unknown) => ({
    where: async () => {
      state.deletes.push({ tableName: getTableName(table as never) });
    },
  }),
};

vi.mock("@/lib/authz", () => ({
  requireGlobalRole: mocks.requireGlobalRole,
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    ...fakeDb,
    transaction: (write: (tx: typeof fakeDb) => Promise<unknown>) =>
      write(fakeDb),
  }),
}));
vi.mock("@/lib/supervisor-client", () => ({
  checkSupervisorDiagnostics: mocks.checkSupervisorDiagnostics,
}));

function jsonRequest(body: unknown): NextRequest {
  const origin = new URL(process.env.AUTH_URL || "http://x").origin;

  return new Request(`${origin}/api/admin/acp-runners`, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify(body),
  }) as NextRequest;
}

describe("admin ACP runner API", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.runners = [
      {
        id: "claude-code",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "claude-sonnet-4-6",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
        readinessStatus: "Ready",
        readinessReasons: [],
        enabled: true,
        isolationRevision: 0n,
        isolationPolicy: null,
      },
    ];
    state.settings = [{ id: "singleton", defaultRunnerId: "claude-code" }];
    state.runs = [];
    state.sessions = [];
    state.inserts = [];
    state.updates = [];
    state.deletes = [];
    mocks.checkSupervisorDiagnostics.mockResolvedValue({
      kind: "ready",
      diagnostics: {
        status: "ready",
        version: "test",
        checkedAt: new Date().toISOString(),
        adapters: [
          { id: "claude", binary: "claude-agent-acp", available: true },
          { id: "codex", binary: "codex-acp", available: true },
        ],
        envRefs: [{ name: "ZAI_API_KEY", present: false }],
      },
    });
    mocks.requireGlobalRole.mockResolvedValue({ id: "admin", role: "admin" });
  });

  it("lists platform runners for admins", async () => {
    const { GET } = await import("../route");
    const res = await GET();
    const body = (await res.json()) as {
      defaultRunnerId: string;
      presets: Array<{ id: string; readinessStatus: string }>;
      runners: Array<{ id: string }>;
    };

    expect(res.status).toBe(200);
    expect(mocks.requireGlobalRole).toHaveBeenCalledWith("admin");
    expect(body.defaultRunnerId).toBe("claude-code");
    expect(body.presets.map((preset) => preset.id)).toContain(
      "claude-code-dangerous",
    );
    expect(
      body.presets.find((preset) => preset.id === "codex-zai-glm")
        ?.readinessStatus,
    ).toBe("NotReady");
    expect(body.runners.map((runner) => runner.id)).toEqual(["claude-code"]);
    expect(body.runners[0]).toMatchObject({
      isolation: { version: 1, revision: 0, value: null },
    });
    expect(res.headers.get("cache-control")).toContain("no-store");
  });

  it("rejects non-admin callers before exposing runner catalog", async () => {
    mocks.requireGlobalRole.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "Requires global role: admin"),
    );

    const { GET } = await import("../route");
    const res = await GET();
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(403);
    expect(body.code).toBe("UNAUTHORIZED");
  });

  it("rejects raw provider tokens and accepts env secret refs only", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      jsonRequest({
        id: "codex-zai",
        adapter: "codex",
        model: "glm-5.1",
        provider: {
          kind: "openai_compatible",
          baseUrl: "https://api.z.ai/api/paas/v4",
          apiKey: "raw-token",
        },
      }),
    );
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(422);
    expect(body.code).toBe("CONFIG");
    expect(state.inserts).toEqual([]);
  });

  it("derives readiness server-side on create (readiness is not a client field)", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      jsonRequest({
        id: "codex-zai",
        adapter: "codex",
        model: "glm-5.1",
        provider: {
          kind: "openai_compatible",
          apiKey: "env:ZAI_API_KEY",
          baseUrl: "https://api.z.ai/api/paas/v4",
          wireApi: "responses",
        },
      }),
    );

    expect(res.status).toBe(201);
    expect(state.inserts).toEqual([
      expect.objectContaining({
        tableName: "platform_acp_runners",
        values: expect.objectContaining({
          readinessStatus: "NotReady",
          readinessReasons: expect.arrayContaining([
            "Codex OpenAI-compatible provider materialization is not verified",
          ]),
        }),
      }),
    ]);
  });

  it("stores Anthropic-compatible env refs without raw secret values", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      jsonRequest({
        id: "claude-zai-env",
        adapter: "claude",
        model: "glm-5.1",
        provider: {
          kind: "anthropic_compatible",
          authToken: "env:ZAI_API_KEY",
          baseUrl: "https://api.z.ai/api/anthropic",
        },
      }),
    );

    expect(res.status).toBe(201);
    expect(state.inserts).toEqual([
      expect.objectContaining({
        tableName: "platform_acp_runners",
        values: expect.objectContaining({
          provider: expect.objectContaining({
            authToken: "env:ZAI_API_KEY",
          }),
          readinessStatus: "NotReady",
          readinessReasons: expect.arrayContaining([
            "env ref is missing: ZAI_API_KEY",
          ]),
        }),
      }),
    ]);
  });

  it("accepts raw generic runner env values and supervisor env refs", async () => {
    const { POST } = await import("../route");
    const rawRes = await POST(
      jsonRequest({
        id: "claude-raw-env",
        adapter: "claude",
        model: "claude-sonnet-4-6",
        provider: { kind: "anthropic" },
        env: { ANTHROPIC_MODEL: "claude-opus-4-1" },
      }),
    );

    expect(rawRes.status).toBe(201);

    const refRes = await POST(
      jsonRequest({
        id: "claude-env-ref",
        adapter: "claude",
        model: "claude-sonnet-4-6",
        provider: { kind: "anthropic" },
        env: { ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV" },
      }),
    );

    expect(refRes.status).toBe(201);
    expect(state.inserts).toEqual([
      expect.objectContaining({
        tableName: "platform_acp_runners",
        values: expect.objectContaining({
          env: { ANTHROPIC_MODEL: "claude-opus-4-1" },
        }),
      }),
      expect.objectContaining({
        tableName: "platform_acp_runners",
        values: expect.objectContaining({
          env: { ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV" },
        }),
      }),
    ]);
  });

  it("rejects malformed env-prefixed generic runner env values", async () => {
    const { POST } = await import("../route");
    const res = await POST(
      jsonRequest({
        id: "claude-bad-env-ref",
        adapter: "claude",
        model: "claude-sonnet-4-6",
        provider: { kind: "anthropic" },
        env: { ANTHROPIC_MODEL: "env:bad-dash" },
      }),
    );
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(422);
    expect(body.code).toBe("CONFIG");
    expect(state.inserts).toEqual([]);
  });

  it("updates the platform default runner only when the runner exists", async () => {
    const { PATCH } = await import("../route");
    const res = await PATCH(jsonRequest({ defaultRunnerId: "claude-code" }));

    expect(res.status).toBe(200);
    expect(state.inserts).toEqual([
      expect.objectContaining({
        tableName: "platform_runtime_settings",
        values: { id: "singleton", defaultRunnerId: "claude-code" },
      }),
    ]);
  });

  it("rejects not-ready platform default runners", async () => {
    state.runners = [
      { id: "codex-zai-glm", enabled: true, readinessStatus: "NotReady" },
    ];

    const { PATCH } = await import("../route");
    const res = await PATCH(jsonRequest({ defaultRunnerId: "codex-zai-glm" }));
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("PRECONDITION");
    expect(state.inserts).toEqual([]);
  });

  it("derives readiness server-side on runner PATCH (readiness is not a client field)", async () => {
    const { PATCH } = await import("../[runnerId]/route");
    const res = await PATCH(
      jsonRequest({
        provider: {
          kind: "anthropic_compatible",
          authToken: "env:ZAI_API_KEY",
          baseUrl: "https://api.z.ai/api/anthropic",
        },
      }),
      { params: Promise.resolve({ runnerId: "claude-code" }) },
    );

    expect(res.status).toBe(200);
    expect(state.updates).toEqual([
      expect.objectContaining({
        tableName: "platform_acp_runners",
        values: expect.objectContaining({
          provider: expect.objectContaining({
            kind: "anthropic_compatible",
          }),
          readinessStatus: "NotReady",
          readinessReasons: expect.arrayContaining([
            "env ref is missing: ZAI_API_KEY",
          ]),
        }),
      }),
    ]);
  });

  it("stores generic runner env refs on runner PATCH", async () => {
    const { PATCH } = await import("../[runnerId]/route");
    const res = await PATCH(
      jsonRequest({
        env: { ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV" },
      }),
      { params: Promise.resolve({ runnerId: "claude-code" }) },
    );

    expect(res.status).toBe(200);
    expect(state.updates).toEqual([
      expect.objectContaining({
        tableName: "platform_acp_runners",
        values: expect.objectContaining({
          env: { ANTHROPIC_MODEL: "env:CLAUDE_MODEL_ENV" },
        }),
      }),
    ]);
  });

  it("rejects unsupported provider updates on runner PATCH", async () => {
    const { PATCH } = await import("../[runnerId]/route");
    const res = await PATCH(
      jsonRequest({
        provider: {
          kind: "openai_compatible",
          apiKey: "env:ZAI_API_KEY",
          baseUrl: "https://api.z.ai/api/paas/v4",
          wireApi: "responses",
        },
      }),
      { params: Promise.resolve({ runnerId: "claude-code" }) },
    );
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(422);
    expect(body.code).toBe("CONFIG");
    expect(state.updates).toEqual([]);
  });

  it("rejects disabling the current platform default runner", async () => {
    const { PATCH } = await import("../[runnerId]/route");
    const res = await PATCH(jsonRequest({ enabled: false }), {
      params: Promise.resolve({ runnerId: "claude-code" }),
    });
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("CONFLICT");
    expect(state.updates).toEqual([]);
  });

  describe("POST duplicate id", () => {
    it("rejects creating a runner whose id already exists", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        jsonRequest({
          id: "claude-code",
          adapter: "claude",
          model: "m",
          provider: { kind: "anthropic" },
        }),
      );
      const body = (await res.json()) as { code?: string };

      expect(res.status).toBe(409);
      expect(body.code).toBe("CONFLICT");
      // The race-safe insert is attempted (onConflictDoNothing) and no-ops on the
      // id constraint; the empty returning() yields the 409 — no row persisted.
    });

    it("derives readiness server-side and rejects a caller-provided readiness field", async () => {
      const { POST } = await import("../route");
      const res = await POST(
        jsonRequest({
          id: "codex-new",
          adapter: "codex",
          model: "glm-5.1",
          provider: { kind: "openai" },
          readinessStatus: "Ready",
        }),
      );
      const body = (await res.json()) as { code?: string };

      expect(res.status).toBe(422);
      expect(body.code).toBe("CONFIG");
      expect(state.inserts).toEqual([]);
    });
  });

  describe("DELETE platform ACP runner", () => {
    function deleteRequest(
      source: string | null = new URL(process.env.AUTH_URL || "http://x").origin,
    ): NextRequest {
      const origin = new URL(process.env.AUTH_URL || "http://x").origin;

      return new Request(`${origin}/api/admin/acp-runners/claude-code`, {
        method: "DELETE",
        headers: source === null ? {} : { origin: source },
      }) as NextRequest;
    }

    it("rejects missing or cross-origin DELETE and non-isolation PATCH with 403", async () => {
      const { DELETE, PATCH } = await import("../[runnerId]/route");

      for (const badOrigin of [null, "https://foreign.example"]) {
        const delRes = await DELETE(deleteRequest(badOrigin), {
          params: Promise.resolve({ runnerId: "claude-code" }),
        });

        expect(delRes.status).toBe(403);
        expect(state.deletes).toEqual([]);

        const patchOrigin = new URL(process.env.AUTH_URL || "http://x").origin;
        const patchReq = new Request(
          `${patchOrigin}/api/admin/acp-runners/claude-code`,
          {
            method: "PATCH",
            headers: {
              "content-type": "application/json",
              ...(badOrigin === null ? {} : { origin: badOrigin }),
            },
            body: JSON.stringify({ model: "claude-opus-4-1" }),
          },
        ) as NextRequest;
        const patchRes = await PATCH(patchReq, {
          params: Promise.resolve({ runnerId: "claude-code" }),
        });

        expect(patchRes.status).toBe(403);
        expect(state.updates).toEqual([]);
      }
    });

    it("rejects non-admin callers", async () => {
      mocks.requireGlobalRole.mockRejectedValue(
        new MaisterError("UNAUTHORIZED", "Requires global role: admin"),
      );

      const { DELETE } = await import("../[runnerId]/route");
      const res = await DELETE(deleteRequest(), {
        params: Promise.resolve({ runnerId: "claude-code" }),
      });

      expect(res.status).toBe(403);
    });

    it("returns 409 PRECONDITION for an unknown runner id", async () => {
      state.runners = [];

      const { DELETE } = await import("../[runnerId]/route");
      const res = await DELETE(deleteRequest(), {
        params: Promise.resolve({ runnerId: "nope" }),
      });
      const body = (await res.json()) as { code?: string };

      expect(res.status).toBe(409);
      expect(body.code).toBe("PRECONDITION");
      expect(state.deletes).toEqual([]);
    });

    it("returns 409 CONFLICT when the runner is still referenced", async () => {
      const { DELETE } = await import("../[runnerId]/route");
      const res = await DELETE(deleteRequest(), {
        params: Promise.resolve({ runnerId: "claude-code" }),
      });
      const body = (await res.json()) as { code?: string };

      expect(res.status).toBe(409);
      expect(body.code).toBe("CONFLICT");
      expect(state.deletes).toEqual([]);
    });

    it("summarizes only visible named session references on a blocked delete", async () => {
      state.settings = [];
      state.runs = [
        { id: "shared", projectId: "demo", status: "Running", agentConversationId: null },
        { id: "private", projectId: "demo", status: "Running", agentConversationId: "thread" },
      ];
      state.sessions = state.runs.map(({ id }) => ({
        runId: id,
        sessionName: "judge",
        runnerId: "claude-code",
      }));
      const { DELETE } = await import("../[runnerId]/route");
      const res = await DELETE(deleteRequest(), {
        params: Promise.resolve({ runnerId: "claude-code" }),
      });
      const text = await res.text();

      expect(res.status).toBe(409);
      expect(text).toContain("activeRunSession:shared:judge");
      expect(text).not.toContain("private");
      expect(state.deletes).toEqual([]);
    });

    it("deletes an unreferenced runner and returns 204", async () => {
      state.settings = [{ id: "singleton", defaultRunnerId: "claude-code" }];
      state.runners = [
        ...state.runners,
        {
          id: "extra",
          adapter: "claude",
          capabilityAgent: "claude",
          model: "m",
          provider: { kind: "anthropic" },
          permissionPolicy: "default",
          readinessStatus: "Ready",
          readinessReasons: [],
          enabled: true,
        },
      ];

      const { DELETE } = await import("../[runnerId]/route");
      const res = await DELETE(deleteRequest(), {
        params: Promise.resolve({ runnerId: "extra" }),
      });

      expect(res.status).toBe(204);
      expect(state.deletes).toContainEqual({
        tableName: "platform_acp_runners",
      });
    });
  });
});
