import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { Agent, fetch as undiciFetch } from "undici";
import { z } from "zod";

vi.mock("undici", async (importOriginal) => {
  const actual = await importOriginal<typeof import("undici")>();

  return { ...actual, fetch: vi.fn() };
});

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";

import {
  checkSupervisorDiagnostics,
  checkSupervisorHealth,
  createSessionEnveloped,
  getWorkspaceChangeSummary,
  ExecutionHostIdentitySchema,
  listSessions,
  resolveModelSuggestions,
  streamSession,
  withPinnedSupervisorEndpoint,
  type SupervisorEvent,
  type SupervisorModelCatalogDraft,
} from "@/lib/supervisor-client";
import { MaisterError } from "@/lib/errors";
import { assertConversationPolicySupported } from "@/lib/agents/execution-policy";

let fetchSpy: MockInstance<typeof fetch>;
let undiciFetchSpy: MockInstance<typeof undiciFetch>;

function mockOnce(response: Response): void {
  fetchSpy.mockResolvedValueOnce(response);
}

function mockReject(err: unknown): void {
  fetchSpy.mockRejectedValueOnce(err);
}

function mockLongLivedOnce(response: Response): void {
  undiciFetchSpy.mockResolvedValueOnce(response as never);
}

beforeEach(() => {
  fetchSpy = vi.spyOn(globalThis, "fetch") as unknown as MockInstance<
    typeof fetch
  >;
  undiciFetchSpy = vi.mocked(undiciFetch) as unknown as MockInstance<
    typeof undiciFetch
  >;
  undiciFetchSpy.mockReset();
  process.env.MAISTER_SUPERVISOR_URL = "http://supervisor:7777";
});

afterEach(() => {
  vi.restoreAllMocks();
  delete process.env.MAISTER_SUPERVISOR_URL;
  delete process.env.MAISTER_EVENT_STREAM_LAG_SECONDS;
});

// ADR-166 (strict): the create is an enveloped, handle-form command.
const validEnvelope = {
  command: {
    id: "2c3d4e5f-6a7b-4c8d-9e0f-1a2b3c4d5e6f",
    kind: "session.create",
    issuedAt: "2026-09-02T10:00:01.000Z",
  },
  fence: {
    hostKey: "eh_0f1e2d3c4b5a69788796a5b4c3d2e1f0",
    assignmentId: "6a7b8c9d-0e1f-4a2b-8c3d-4e5f6a7b8c9d",
    assignmentEpoch: 1,
    runId: "run-1",
  },
  payload: {
    executionWorkspaceId: "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c",
    stepId: "plan",
    executor: { agent: "claude" as const, model: "claude-sonnet-4-6" },
  },
};

it("honors the writable fingerprint deadline through direct transport while retaining caller cancellation", async () => {
  const handle = validEnvelope.payload.executionWorkspaceId;
  const head = "a".repeat(40);
  const body = {
    handle, runId: "run-1", generation: 1, baseCommit: head, files: [],
    restart: { checkpointHead: head, head, tree: head, indexDigest: "a".repeat(64), writableDigest: "b".repeat(64) },
  };
  vi.useFakeTimers();
  try {
    const read = async (budget: number) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), budget);
      fetchSpy.mockImplementationOnce((_url, init) => new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(() => resolve(Response.json(body)), 12_000);
        init?.signal?.addEventListener("abort", () => {
          clearTimeout(timer);
          reject(new DOMException("Aborted", "AbortError"));
        });
      }));
      return getWorkspaceChangeSummary(handle, { generation: 1, fingerprint: "writable" }, controller.signal);
    };
    await Promise.all([
      expect(read(30_000)).resolves.toEqual(body),
      vi.advanceTimersByTimeAsync(12_000),
    ]);
    await Promise.all([
      expect(read(11_000)).rejects.toMatchObject({ code: "EXECUTOR_UNAVAILABLE" }),
      vi.advanceTimersByTimeAsync(11_000),
    ]);
  } finally {
    vi.useRealTimers();
  }
});

describe("createSessionEnveloped", () => {
  it("returns sessionId+pid+acpSessionId on 201", async () => {
    mockOnce(
      new Response(
        JSON.stringify({
          sessionId: "s1",
          pid: 4242,
          acpSessionId: "acp-1",
        }),
        { status: 201 },
      ),
    );

    const result = await createSessionEnveloped(validEnvelope);

    expect(result).toEqual({
      sessionId: "s1",
      pid: 4242,
      acpSessionId: "acp-1",
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://supervisor:7777/sessions",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("serializes opaque capability and output bindings without runtime paths", async () => {
    mockOnce(
      new Response(
        JSON.stringify({ sessionId: "s1", pid: 4242, acpSessionId: "acp-1" }),
        { status: 201 },
      ),
    );

    await createSessionEnveloped({
      ...validEnvelope,
      payload: {
        ...validEnvelope.payload,
        capabilityProfileObjectId: "f7f4ea9b-598b-4f97-97b5-5ca52d46056e",
        capabilityInstructionsObjectId: "50ba2f75-bc42-4968-bbd0-1ac0a50ec840",
        outputObjects: [
          {
            objectId: "75cb17b1-ea05-45af-9209-15f181b10925",
            kind: "plan_review",
            logicalName: "plan-review.json",
            mimeType: "application/json",
            generation: 1,
            retentionClass: "run",
            envName: "MAISTER_PLAN_REVIEW_FILE",
          },
        ],
        adapterLaunch: {
          env: { MAISTER_PROFILE_MODE: "strict" },
          preArgs: ["--capability-profile"],
        },
      },
    });

    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;

    expect(body).toMatchObject({
      command: { id: validEnvelope.command.id, kind: "session.create" },
      fence: validEnvelope.fence,
      payload: {
        executionWorkspaceId: "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c",
        capabilityProfileObjectId: "f7f4ea9b-598b-4f97-97b5-5ca52d46056e",
        capabilityInstructionsObjectId: "50ba2f75-bc42-4968-bbd0-1ac0a50ec840",
        outputObjects: [
          expect.objectContaining({
            objectId: "75cb17b1-ea05-45af-9209-15f181b10925",
            envName: "MAISTER_PLAN_REVIEW_FILE",
          }),
        ],
        adapterLaunch: {
          env: { MAISTER_PROFILE_MODE: "strict" },
          preArgs: ["--capability-profile"],
        },
      },
    });
    expect(body.payload).not.toHaveProperty("worktreePath");
    expect(body.payload).not.toHaveProperty("capabilityProfilePath");
  });

  it("translates 409 PRECONDITION to MaisterError", async () => {
    mockOnce(
      new Response(JSON.stringify({ code: "PRECONDITION", message: "bad" }), {
        status: 409,
      }),
    );

    await expect(createSessionEnveloped(validEnvelope)).rejects.toMatchObject({
      code: "PRECONDITION",
      message: "bad",
    });
  });

  it("translates 503 EXECUTOR_UNAVAILABLE to MaisterError", async () => {
    mockOnce(
      new Response(
        JSON.stringify({
          code: "EXECUTOR_UNAVAILABLE",
          message: "no executor",
        }),
        { status: 503 },
      ),
    );

    await expect(createSessionEnveloped(validEnvelope)).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
  });

  it("translates 500 SPAWN to MaisterError", async () => {
    mockOnce(
      new Response(JSON.stringify({ code: "SPAWN", message: "ENOENT" }), {
        status: 500,
      }),
    );

    await expect(createSessionEnveloped(validEnvelope)).rejects.toMatchObject({
      code: "SPAWN",
    });
  });

  it("falls back to ACP_PROTOCOL on unknown code", async () => {
    mockOnce(
      new Response(JSON.stringify({ code: "BANANAS", message: "?" }), {
        status: 500,
      }),
    );

    await expect(createSessionEnveloped(validEnvelope)).rejects.toMatchObject({
      code: "ACP_PROTOCOL",
    });
  });

  it("translates network failure to EXECUTOR_UNAVAILABLE", async () => {
    mockReject(new TypeError("fetch failed"));

    const promise = createSessionEnveloped(validEnvelope);

    await expect(promise).rejects.toBeInstanceOf(MaisterError);
    await expect(promise).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
  });
});

it("pins session creation to the selected host identity and rejects redirects", async () => {
  const endpoint = {
    url: "https://supervisor.example.invalid",
    hostKey: "supervisor-secondary",
  };

  mockOnce(
    new Response(
      JSON.stringify({ sessionId: "s1", pid: 4242, acpSessionId: "a1" }),
      { status: 201 },
    ),
  );

  await expect(
    withPinnedSupervisorEndpoint(endpoint, () =>
      createSessionEnveloped(validEnvelope, { timeoutMs: 60_000 }),
    ),
  ).resolves.toMatchObject({ sessionId: "s1" });
  expect(fetchSpy).toHaveBeenCalledWith(
    endpoint.url + "/sessions",
    expect.objectContaining({
      headers: expect.objectContaining({
        [EXECUTION_HOST_KEY_HEADER]: endpoint.hostKey,
      }),
      redirect: "error",
      signal: expect.any(AbortSignal),
    }),
  );
});

describe("listSessions", () => {
  it("returns the array body", async () => {
    const records = [{ sessionId: "s1", status: "live" }];

    mockOnce(new Response(JSON.stringify(records), { status: 200 }));

    const result = await listSessions();

    expect(result).toEqual(records);
  });

  it("classifies a supervisor 5xx as retryable", async () => {
    mockOnce(
      new Response(
        JSON.stringify({ code: "PRECONDITION", message: "supervisor restart" }),
        { status: 500 },
      ),
    );

    await expect(listSessions()).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
      message: "supervisor restart",
    });
  });
});

describe("supervisor base URL under a test runner", () => {
  // Regression: three integration tests reached the real transport without
  // naming a host, fell through to the well-known dev port, and drove a live
  // supervisor on the developer's machine. That host then emitted runtime
  // events carrying run ids only the test database knew, and the developer's
  // manager wedged its event stream on them permanently. Under a test runner
  // the implicit default must be a loud refusal, never a live host.
  it("refuses the implicit default instead of reaching localhost:7777", async () => {
    delete process.env.MAISTER_SUPERVISOR_URL;

    await expect(checkSupervisorHealth()).rejects.toMatchObject({
      code: "CONFIG",
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("still honours an explicitly configured host", async () => {
    process.env.MAISTER_SUPERVISOR_URL = "http://127.0.0.1:59999";
    fetchSpy.mockResolvedValueOnce(
      new Response(JSON.stringify({ status: "ready" }), { status: 200 }),
    );

    await checkSupervisorHealth();

    expect(String(fetchSpy.mock.calls[0]?.[0])).toContain("127.0.0.1:59999");
  });
});

describe("checkSupervisorHealth", () => {
  const readyHealth = {
    status: "ready",
    version: "0.0.1",
    uptimeMs: 42,
    checkedAt: "2026-05-30T12:00:00.000Z",
    sessions: { live: 1, exited: 2, crashed: 3 },
  };

  // The pre-P0-7 parser VERBATIM (`git show master:web/lib/supervisor-client.ts`
  // -> SupervisorHealthSchema): `host` optional, no `stream`, `.strict()`. The
  // identity member is reused from production rather than re-typed so this
  // fixture cannot drift away from the parser it stands in for.
  const baselineStrictHealthSchema = z
    .object({
      status: z.literal("ready"),
      host: ExecutionHostIdentitySchema.optional(),
      version: z.string().min(1),
      uptimeMs: z.number().int().nonnegative(),
      checkedAt: z.string().datetime(),
      sessions: z
        .object({
          live: z.number().int().nonnegative(),
          exited: z.number().int().nonnegative(),
          crashed: z.number().int().nonnegative(),
        })
        .strict(),
    })
    .strict();

  it("maps a valid health response to ready", async () => {
    mockOnce(new Response(JSON.stringify(readyHealth), { status: 200 }));

    await expect(checkSupervisorHealth()).resolves.toEqual({
      kind: "ready",
      health: readyHealth,
      lag: {
        scope: "host_backlog",
        status: "unknown",
        sampledAt: readyHealth.checkedAt,
      },
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://supervisor:7777/health?includeStream=false",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("asks for the stream only when the caller opts in", async () => {
    mockOnce(new Response(JSON.stringify(readyHealth), { status: 200 }));
    await checkSupervisorHealth({ includeStream: true });

    expect(fetchSpy).toHaveBeenLastCalledWith(
      "http://supervisor:7777/health?includeStream=true",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("accepts absent stream telemetry and future response fields", async () => {
    const newerHealth = {
      ...readyHealth,
      futureTopLevel: "ignored",
      stream: {
        streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
        headSequence: "42",
        unacknowledgedCount: 3,
        retainedCount: 8,
        pressured: false,
        oldestUnacknowledgedAgeMs: 2_500,
        futureStreamField: "ignored",
      },
    };

    mockOnce(new Response(JSON.stringify(newerHealth), { status: 200 }));

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "ready",
      health: { stream: newerHealth.stream },
      lag: { scope: "host_backlog", status: "clear" },
    });

    mockOnce(new Response(JSON.stringify(readyHealth), { status: 200 }));

    await expect(checkSupervisorHealth()).resolves.toEqual({
      kind: "ready",
      health: readyHealth,
      lag: {
        scope: "host_backlog",
        status: "unknown",
        sampledAt: readyHealth.checkedAt,
      },
    });
  });

  it("passes a current host's subscriber counters through", async () => {
    const stream = {
      streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
      headSequence: "42",
      unacknowledgedCount: 0,
      retainedCount: 8,
      pressured: false,
      oldestUnacknowledgedAgeMs: null,
      subscriberPauses: 3,
      closes: { disconnect: 1, protocol: 0, floor: 0, shutdown: 2 },
    };

    mockOnce(
      new Response(JSON.stringify({ ...readyHealth, stream }), { status: 200 }),
    );

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "ready",
      health: { stream },
    });
  });

  it("passes a current host's pressure episode through, and tolerates its absence (ADR-183)", async () => {
    const base = {
      streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
      headSequence: "80011",
      unacknowledgedCount: 80_012,
      retainedCount: 96_431,
      oldestUnacknowledgedAgeMs: 212_000,
    };
    const pressured = {
      ...base,
      pressured: true,
      pressure: {
        since: "2026-09-26T08:57:10.000Z",
        unacknowledgedCountAtStart: 80_000,
        unacknowledgedBytesAtStart: 101_234_567,
        episodes: 2,
      },
    };

    for (const stream of [
      pressured,
      { ...base, pressured: false, pressure: null },
      { ...base, pressured: true },
    ]) {
      mockOnce(
        new Response(JSON.stringify({ ...readyHealth, stream }), {
          status: 200,
        }),
      );
      await expect(checkSupervisorHealth()).resolves.toMatchObject({
        kind: "ready",
        health: { stream },
      });
    }
  });

  it("summarizes an aged host backlog without changing ready status", async () => {
    const health = {
      ...readyHealth,
      stream: {
        streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
        headSequence: "100",
        unacknowledgedCount: 101,
        retainedCount: 101,
        pressured: false,
        oldestUnacknowledgedAgeMs: 120_000,
      },
    };

    mockOnce(new Response(JSON.stringify(health), { status: 200 }));

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "ready",
      lag: {
        scope: "host_backlog",
        status: "behind",
        sampledAt: readyHealth.checkedAt,
      },
    });
  });

  it("uses the injected lag threshold without reading invalid runtime env", async () => {
    process.env.MAISTER_EVENT_STREAM_LAG_SECONDS = "invalid";
    const health = {
      ...readyHealth,
      stream: {
        streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
        headSequence: "100",
        unacknowledgedCount: 101,
        retainedCount: 101,
        pressured: false,
        oldestUnacknowledgedAgeMs: 120_000,
      },
    };

    mockOnce(new Response(JSON.stringify(health), { status: 200 }));

    await expect(
      checkSupervisorHealth({ lagAgeMs: 121_000 }),
    ).resolves.toMatchObject({ lag: { status: "clear" } });
  });

  it("reports a fully acknowledged host as clear, not unknown", async () => {
    const health = {
      ...readyHealth,
      stream: {
        streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
        headSequence: "42",
        unacknowledgedCount: 0,
        retainedCount: 8,
        pressured: false,
        oldestUnacknowledgedAgeMs: null,
      },
    };

    mockOnce(new Response(JSON.stringify(health), { status: 200 }));

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "ready",
      lag: {
        scope: "host_backlog",
        status: "clear",
        sampledAt: readyHealth.checkedAt,
      },
    });
  });

  it("lets the pre-P0-7 parser accept a real new-host legacy body", async () => {
    const legacyBodyFromNewHost = {
      ...readyHealth,
      host: {
        hostKey: "1d243f70-235f-47bd-804b-33aa3c8c78db",
        bootId: "2f6a1c58-0a1e-4a9b-9f0a-2b7c6d4e5f10",
        protocolVersion: 1,
      },
    };

    expect(
      baselineStrictHealthSchema.safeParse(legacyBodyFromNewHost).success,
    ).toBe(true);

    mockOnce(
      new Response(JSON.stringify(legacyBodyFromNewHost), { status: 200 }),
    );

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "ready",
      health: { host: legacyBodyFromNewHost.host },
      lag: { scope: "host_backlog", status: "unknown" },
    });
  });

  it("keeps known stream fields strict and the baseline parser isolated", async () => {
    const streamHealth = {
      ...readyHealth,
      stream: {
        streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
        headSequence: "01",
        unacknowledgedCount: 0,
        retainedCount: 0,
        pressured: false,
        oldestUnacknowledgedAgeMs: null,
      },
    };

    expect(baselineStrictHealthSchema.safeParse(readyHealth).success).toBe(
      true,
    );
    expect(baselineStrictHealthSchema.safeParse(streamHealth).success).toBe(
      false,
    );
    mockOnce(new Response(JSON.stringify(streamHealth), { status: 200 }));

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "malformed",
    });
  });

  it("rejects unsafe or internally inconsistent stream counters", async () => {
    const validStream = {
      streamId: "1d243f70-235f-47bd-804b-33aa3c8c78db",
      headSequence: "0",
      unacknowledgedCount: 1,
      retainedCount: 1,
      pressured: false,
      oldestUnacknowledgedAgeMs: 0,
    };
    const invalidStreams = [
      { ...validStream, unacknowledgedCount: 2 },
      {
        ...validStream,
        unacknowledgedCount: 0,
        oldestUnacknowledgedAgeMs: 0,
      },
      { ...validStream, oldestUnacknowledgedAgeMs: null },
      { ...validStream, retainedCount: 1.5 },
      { ...validStream, retainedCount: Number.MAX_SAFE_INTEGER + 1 },
      { ...validStream, oldestUnacknowledgedAgeMs: -1 },
      // ADR-167 amendment 2026-09-25: optional, but validated when present.
      { ...validStream, subscriberPauses: -1 },
      { ...validStream, subscriberPauses: 1.5 },
      {
        ...validStream,
        closes: { disconnect: 0, protocol: -1, floor: 0, shutdown: 0 },
      },
      { ...validStream, closes: { disconnect: 0 } },
      // ADR-183: optional, but consistent with `pressured` when present.
      {
        ...validStream,
        pressure: {
          since: "2026-09-26T08:57:10.000Z",
          unacknowledgedCountAtStart: 1,
          unacknowledgedBytesAtStart: 10,
          episodes: 0,
        },
      },
      { ...validStream, pressured: true, pressure: null },
      {
        ...validStream,
        pressured: true,
        pressure: {
          since: "not-a-date",
          unacknowledgedCountAtStart: 1,
          unacknowledgedBytesAtStart: 10,
          episodes: 0,
        },
      },
    ];

    for (const stream of invalidStreams) {
      mockOnce(
        new Response(JSON.stringify({ ...readyHealth, stream }), {
          status: 200,
        }),
      );
      await expect(checkSupervisorHealth()).resolves.toMatchObject({
        kind: "unavailable",
        reason: "malformed",
      });
    }
  });

  it("maps network failure to unavailable", async () => {
    mockReject(new TypeError("fetch failed"));

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "network",
    });
  });

  it("maps timeout to unavailable", async () => {
    fetchSpy.mockImplementationOnce(
      (...args: Parameters<typeof fetch>) =>
        new Promise<Response>((_resolve, reject) => {
          args[1]?.signal?.addEventListener("abort", () => {
            reject(new DOMException("aborted", "AbortError"));
          });
        }),
    );

    await expect(
      checkSupervisorHealth({ timeoutMs: 1 }),
    ).resolves.toMatchObject({
      kind: "unavailable",
      reason: "timeout",
    });
  });

  it("maps non-200 response to unavailable", async () => {
    mockOnce(new Response(JSON.stringify({ code: "CRASH" }), { status: 503 }));

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "http",
    });
  });

  it("maps malformed body to unavailable", async () => {
    mockOnce(
      new Response(JSON.stringify({ status: "ready" }), { status: 200 }),
    );

    await expect(checkSupervisorHealth()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "malformed",
    });
  });
});

describe("checkSupervisorDiagnostics", () => {
  const diagnostics = {
    status: "ready",
    version: "0.0.1",
    checkedAt: "2026-06-03T12:00:00.000Z",
    adapters: [
      {
        id: "claude",
        binary: "claude-agent-acp",
        source: "path",
        path: "/bin/claude-agent-acp",
        available: true,
        version: null,
        error: null,
        smoke: {
          status: "not_required",
          reason: null,
          checkedAt: null,
          protocolVersion: null,
          readOnlySession: {
            status: "not_required",
            reason: null,
            checkedAt: null,
            protocolVersion: null,
            probeVersion: null,
            staleReason: null,
          },
          capabilityEnforcement: {
            status: "pending",
            reason: null,
            checkedAt: null,
            protocolVersion: null,
          },
        },
      },
      {
        id: "codex",
        binary: "codex-acp",
        source: "path",
        path: null,
        available: false,
        version: null,
        error: "adapter binary not found on PATH: codex-acp",
        smoke: {
          status: "not_required",
          reason: null,
          checkedAt: null,
          protocolVersion: null,
          readOnlySession: {
            status: "not_required",
            reason: null,
            checkedAt: null,
            protocolVersion: null,
            probeVersion: null,
            staleReason: null,
          },
          capabilityEnforcement: {
            status: "pending",
            reason: null,
            checkedAt: null,
            protocolVersion: null,
          },
        },
      },
      {
        id: "gemini",
        binary: "gemini",
        source: "path",
        path: null,
        available: false,
        version: null,
        error: "adapter binary not found on PATH: gemini",
        smoke: {
          status: "pending",
          reason: "gemini ACP compatibility smoke has not been cached",
          checkedAt: null,
          protocolVersion: null,
          readOnlySession: {
            status: "pending",
            reason: "gemini read-only-session smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
            probeVersion: null,
            staleReason: null,
          },
          capabilityEnforcement: {
            status: "pending",
            reason: "gemini capability-enforcement smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
          },
        },
      },
      {
        id: "opencode",
        binary: "opencode",
        source: "path",
        path: null,
        available: false,
        version: null,
        error: "adapter binary not found on PATH: opencode",
        smoke: {
          status: "pending",
          reason: "opencode ACP compatibility smoke has not been cached",
          checkedAt: null,
          protocolVersion: null,
          readOnlySession: {
            status: "pending",
            reason: "opencode read-only-session smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
            probeVersion: null,
            staleReason: null,
          },
          capabilityEnforcement: {
            status: "pending",
            reason: "opencode capability-enforcement smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
          },
        },
      },
      {
        id: "mimo",
        binary: "mimo",
        source: "path",
        path: null,
        available: false,
        version: null,
        error: "adapter binary not found on PATH: mimo",
        smoke: {
          status: "pending",
          reason: "mimo ACP compatibility smoke has not been cached",
          checkedAt: null,
          protocolVersion: null,
          readOnlySession: {
            status: "pending",
            reason: "mimo read-only-session smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
            probeVersion: null,
            staleReason: null,
          },
          capabilityEnforcement: {
            status: "pending",
            reason: "mimo capability-enforcement smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
          },
        },
      },
      {
        id: "agy",
        binary: "agy",
        source: "path",
        path: null,
        available: false,
        version: null,
        error: "adapter binary not found on PATH: agy",
        smoke: {
          status: "pending",
          reason: "agy ACP compatibility smoke has not been cached",
          checkedAt: null,
          protocolVersion: null,
          readOnlySession: {
            status: "pending",
            reason: "agy read-only-session smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
            probeVersion: null,
            staleReason: null,
          },
          capabilityEnforcement: {
            status: "pending",
            reason: "agy capability-enforcement smoke has not been cached",
            checkedAt: null,
            protocolVersion: null,
          },
        },
      },
    ],
    envRefs: [{ name: "ZAI_API_KEY", present: true }],
  };

  it("maps valid diagnostics to ready", async () => {
    mockOnce(new Response(JSON.stringify(diagnostics), { status: 200 }));

    await expect(checkSupervisorDiagnostics()).resolves.toEqual({
      kind: "ready",
      diagnostics,
    });
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://supervisor:7777/diagnostics",
      expect.objectContaining({ method: "GET" }),
    );
  });

  it("requires negotiated, exact and current conversation evidence even for an otherwise healthy adapter", async () => {
    const evaluatedAt = new Date("2026-12-30T12:00:00.000Z");
    const binding = {
      hostKey: "host_active_1",
      runnerProfileDigest: "e".repeat(64),
      policyDigest: "a".repeat(64),
    };
    const smoke = {
      ...binding,
      purpose: "project_agent_conversation",
      status: "ok",
      adapter: "claude",
      adapterVersion: "0.109.1",
      mode: "isolated",
      permissionMode: "default",
      os: "linux",
      homePolicy: "ephemeral",
      environmentPolicy: "provider_only",
      toolsDenied: true,
      mcpDenied: true,
      nativeSubagentsDenied: true,
      probeVersion: 1,
      checkedAt: evaluatedAt.toISOString(),
    };
    const wire = async (conversationV1: unknown) => {
      const [first] = diagnostics.adapters;
      mockOnce(Response.json({
        ...diagnostics,
        checkedAt: evaluatedAt.toISOString(),
        adapters: [{ ...first, version: "0.109.1", smoke: { ...first.smoke, conversationV1 } }],
      }));
      return checkSupervisorDiagnostics({ refresh: true, conversationV1: true });
    };
    const ready = await wire(smoke);
    expect(ready.kind).toBe("ready");
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://supervisor:7777/diagnostics?refresh=1",
      expect.objectContaining({ headers: { "X-MAIster-Conversation-Diagnostics": "1" } }),
    );
    expect(() => assertConversationPolicySupported({ ...binding, evaluatedAt, diagnostics: ready })).not.toThrow();
    for (const mismatch of [
      undefined, { status: "error" }, { status: "stale" }, { hostKey: "host_other" },
      { runnerProfileDigest: "b".repeat(64) }, { policyDigest: "b".repeat(64) },
      { adapterVersion: "0.109.2" }, { checkedAt: "2026-12-30T12:00:00.001Z" },
      { checkedAt: "2026-12-23T12:00:00.000Z" },
    ]) {
      const reply = await wire(mismatch && { ...smoke, ...mismatch });
      expect(reply.kind).toBe("ready");
      expect(() => assertConversationPolicySupported({ ...binding, evaluatedAt, diagnostics: reply }))
        .toThrow(expect.objectContaining({
          code: "EXECUTOR_UNAVAILABLE", details: { reason: "native_subagent_prohibition_unproven" },
        }));
    }
    for (const invalid of [
      { purpose: "agent" }, { os: "darwin" }, { toolsDenied: false }, { mcpDenied: false },
      { nativeSubagentsDenied: false }, { probeVersion: 2 }, { permissionMode:"bypassPermissions" },
      { homePolicy: "persistent" }, { environmentPolicy:"host" }, { adapterVersion: "/hidden/path" }, { extra: true },
    ]) {
      expect(await wire({ ...smoke, ...invalid })).toMatchObject({kind:"unavailable",reason:"malformed"});
    }
  });

  it("rejects diagnostics bodies that include raw env values", async () => {
    mockOnce(
      new Response(
        JSON.stringify({
          ...diagnostics,
          envRefs: [
            {
              name: "ZAI_API_KEY",
              present: true,
              value: "secret",
            },
          ],
        }),
        { status: 200 },
      ),
    );

    await expect(checkSupervisorDiagnostics()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "malformed",
    });
  });

  it("rejects diagnostics bodies missing read-only-session smoke evidence", async () => {
    const [first, ...rest] = diagnostics.adapters;
    const smoke: Partial<typeof first.smoke> = { ...first.smoke };

    delete smoke.readOnlySession;

    mockOnce(
      new Response(
        JSON.stringify({
          ...diagnostics,
          adapters: [{ ...first, smoke }, ...rest],
        }),
        { status: 200 },
      ),
    );

    await expect(checkSupervisorDiagnostics()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "malformed",
    });
  });

  it("rejects diagnostics bodies missing capability-enforcement smoke evidence (ADR-130)", async () => {
    const [first, ...rest] = diagnostics.adapters;
    const smoke: Partial<typeof first.smoke> = { ...first.smoke };

    delete smoke.capabilityEnforcement;

    mockOnce(
      new Response(
        JSON.stringify({
          ...diagnostics,
          adapters: [{ ...first, smoke }, ...rest],
        }),
        { status: 200 },
      ),
    );

    await expect(checkSupervisorDiagnostics()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "malformed",
    });
  });

  it("rejects diagnostics bodies with an omitted read-only stale reason", async () => {
    const [first, ...rest] = diagnostics.adapters;
    const readOnlySession: Partial<typeof first.smoke.readOnlySession> = {
      ...first.smoke.readOnlySession,
    };

    delete readOnlySession.staleReason;

    mockOnce(
      new Response(
        JSON.stringify({
          ...diagnostics,
          adapters: [
            {
              ...first,
              smoke: { ...first.smoke, readOnlySession },
            },
            ...rest,
          ],
        }),
        { status: 200 },
      ),
    );

    await expect(checkSupervisorDiagnostics()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "malformed",
    });
  });

  // ADR-182: a host older than the steering contract omits `smoke.steering`
  // (the fixture above); a current host sends it. Both parse to ready.
  it("accepts smoke.steering evidence when the host sends it", async () => {
    const [first, second, ...rest] = diagnostics.adapters;
    const withSteering = {
      ...diagnostics,
      adapters: [
        {
          ...first,
          smoke: {
            ...first.smoke,
            steering: {
              supported: true,
              checkedAt: "2026-09-25T10:00:00.000Z",
            },
          },
        },
        {
          ...second,
          smoke: {
            ...second.smoke,
            steering: { supported: null, checkedAt: null },
          },
        },
        ...rest,
      ],
    };

    mockOnce(new Response(JSON.stringify(withSteering), { status: 200 }));

    await expect(checkSupervisorDiagnostics()).resolves.toEqual({
      kind: "ready",
      diagnostics: withSteering,
    });
  });

  it("rejects a smoke.steering block with an unknown key", async () => {
    const [first, ...rest] = diagnostics.adapters;

    mockOnce(
      new Response(
        JSON.stringify({
          ...diagnostics,
          adapters: [
            {
              ...first,
              smoke: {
                ...first.smoke,
                steering: {
                  supported: true,
                  checkedAt: null,
                  adapter: "claude",
                },
              },
            },
            ...rest,
          ],
        }),
        { status: 200 },
      ),
    );

    await expect(checkSupervisorDiagnostics()).resolves.toMatchObject({
      kind: "unavailable",
      reason: "malformed",
    });
  });

  it("DIAG-11 appends ?refresh=1 when refresh: true and omits the query by default", async () => {
    const fetchMock = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValueOnce(
        new Response(JSON.stringify(diagnostics), { status: 200 }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify(diagnostics), { status: 200 }),
      );

    await checkSupervisorDiagnostics();
    await checkSupervisorDiagnostics({ refresh: true });

    expect(fetchMock).toHaveBeenNthCalledWith(
      1,
      expect.stringMatching(/\/diagnostics$/),
      expect.any(Object),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      expect.stringMatching(/\/diagnostics\?refresh=1$/),
      expect.any(Object),
    );
  });
});

describe("streamSession", () => {
  it("parses SSE events with id, event, and JSON data", async () => {
    const event1 = {
      type: "session.line" as const,
      sessionId: "s1",
      monotonicId: 1,
      line: "hello",
    };
    const event2 = {
      type: "session.exited" as const,
      sessionId: "s1",
      monotonicId: 2,
      exitCode: 0,
    };
    const wire =
      `id: 1\nevent: session.line\ndata: ${JSON.stringify(event1)}\n\n` +
      `id: 2\nevent: session.exited\ndata: ${JSON.stringify(event2)}\n\n`;

    mockLongLivedOnce(
      new Response(wire, {
        status: 200,
        headers: { "content-type": "text/event-stream" },
      }),
    );

    const events: SupervisorEvent[] = [];

    for await (const evt of streamSession("s1")) {
      events.push(evt);
    }

    expect(events).toHaveLength(2);
    expect(events[0].type).toBe("session.line");
    expect(events[1].type).toBe("session.exited");
  });

  it("sends Last-Event-ID header when lastEventId is provided", async () => {
    mockLongLivedOnce(new Response("", { status: 200 }));

    const iter = streamSession("s1", { lastEventId: 42 });

    await iter.next();

    expect(undiciFetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/sessions/s1/stream"),
      expect.objectContaining({
        dispatcher: expect.any(Agent),
        headers: expect.objectContaining({ "Last-Event-ID": "42" }),
      }),
    );
  });

  it("throws ACP_PROTOCOL on non-200 SSE response", async () => {
    mockLongLivedOnce(
      new Response(JSON.stringify({ code: "ACP_PROTOCOL", message: "bad" }), {
        status: 500,
      }),
    );

    const iter = streamSession("s1");

    await expect(iter.next()).rejects.toMatchObject({ code: "ACP_PROTOCOL" });
  });

  it("forwards AbortSignal to fetch", async () => {
    mockLongLivedOnce(new Response("", { status: 200 }));

    const controller = new AbortController();
    const iter = streamSession("s1", { signal: controller.signal });

    await iter.next();

    expect(undiciFetchSpy).toHaveBeenCalledWith(
      expect.stringContaining("/sessions/s1/stream"),
      expect.objectContaining({
        dispatcher: expect.any(Agent),
        signal: controller.signal,
      }),
    );
  });
});

describe("resolveModelSuggestions (T4.1)", () => {
  const draft = {
    adapter: "claude" as const,
    provider: {
      kind: "anthropic_compatible",
      baseUrl: "https://api.z.ai/api/anthropic",
      authTokenEnv: "ZAI_API_KEY",
    },
  };

  const catalog = {
    models: [
      { id: "glm-5.1", displayName: "GLM 5.1", origins: ["acp_probe"] },
      { id: "claude-sonnet-4-6", origins: ["provider_api"] },
    ],
    sources: [
      { kind: "acp_probe", status: "ok", count: 1 },
      { kind: "codex_probe", status: "skipped", reason: "no auth" },
    ],
    resolvedAt: "2026-06-11T12:00:00.000Z",
    ttlSeconds: 300,
  };

  it("accepts a Gemini model-catalog draft shape", async () => {
    const geminiDraft = {
      adapter: "gemini",
      provider: { kind: "google_gemini", apiKeyEnv: "GEMINI_API_KEY" },
    } satisfies SupervisorModelCatalogDraft;

    mockOnce(new Response(JSON.stringify(catalog), { status: 200 }));

    await resolveModelSuggestions(geminiDraft);

    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;

    expect(body).toMatchObject({ ...geminiDraft, force: false });
  });

  it("POSTs to /model-catalog/resolve and maps a 200 body to SupervisorModelCatalog", async () => {
    mockOnce(new Response(JSON.stringify(catalog), { status: 200 }));

    const result = await resolveModelSuggestions(draft);

    expect(result).toEqual(catalog);
    expect(fetchSpy).toHaveBeenCalledWith(
      "http://supervisor:7777/model-catalog/resolve",
      expect.objectContaining({ method: "POST" }),
    );
  });

  it("sends force:false by default in the body", async () => {
    mockOnce(new Response(JSON.stringify(catalog), { status: 200 }));

    await resolveModelSuggestions(draft);

    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;

    expect(body).toMatchObject({ ...draft, force: false });
  });

  it("includes force:true in the body when opts.force is set", async () => {
    mockOnce(new Response(JSON.stringify(catalog), { status: 200 }));

    await resolveModelSuggestions(draft, { force: true });

    const init = fetchSpy.mock.calls[0]?.[1] as RequestInit;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;

    expect(body.force).toBe(true);
  });

  it("translates supervisor 409 PRECONDITION to a MaisterError carrying that code", async () => {
    mockOnce(
      new Response(
        JSON.stringify({
          code: "PRECONDITION",
          message:
            "provider.authTokenEnv: must be an environment variable name",
        }),
        { status: 409 },
      ),
    );

    const promise = resolveModelSuggestions(draft);

    await expect(promise).rejects.toBeInstanceOf(MaisterError);
    await expect(promise).rejects.toMatchObject({
      code: "PRECONDITION",
      message: "provider.authTokenEnv: must be an environment variable name",
    });
  });

  it("falls back to EXECUTOR_UNAVAILABLE on a non-2xx body without a known code", async () => {
    mockOnce(
      new Response(JSON.stringify({ code: "BANANAS", message: "?" }), {
        status: 500,
      }),
    );

    await expect(resolveModelSuggestions(draft)).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
  });

  it("translates a network failure to EXECUTOR_UNAVAILABLE", async () => {
    mockReject(new TypeError("fetch failed"));

    const promise = resolveModelSuggestions(draft);

    await expect(promise).rejects.toBeInstanceOf(MaisterError);
    await expect(promise).rejects.toMatchObject({
      code: "EXECUTOR_UNAVAILABLE",
    });
  });
});
