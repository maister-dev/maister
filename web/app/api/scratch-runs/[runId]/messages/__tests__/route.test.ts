import { deterministicRuntimeObjectId } from "@/lib/execution-host/runtime-objects";
import type { NextRequest } from "next/server";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import {
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";

const mocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
  runtimeRoot: vi.fn(),
  sendScratchPromptAndProjectEvents: vi.fn(),
  sendPrompt: vi.fn(),
}));

// These route controls use an in-memory DB seam. Allocator locking, retained
// history and concurrent sequence claims are covered with real PostgreSQL in
// run-message-allocation.integration.test.ts and transcript.integration.test.ts.
vi.mock("@/lib/brain/knowledge-run-disclosure", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/brain/knowledge-run-disclosure")
  >()),
  authorizeRunsKnowledgeDisclosure: vi.fn(async () => undefined),
}));
vi.mock(
  "@/lib/execution-host/events/run-message-store",
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import("@/lib/execution-host/events/run-message-store")
      >();

    return {
      ...actual,
      lockTranscriptState: async (
        _tx: unknown,
        runId: string,
        nodeAttemptId: string | null,
      ) => ({
        id: actual.transcriptStateId(runId, nodeAttemptId),
        runId,
        nodeAttemptId,
        nextSequence: 3,
        openTextSequence: null,
        openThoughtSequence: null,
        usageSequence: null,
      }),
    };
  },
);

type FakeDb = {
  execute: (query: unknown) => Promise<{ rows: Record<string, unknown>[] }>;
  select: (fields?: unknown) => {
    from: (table: unknown) => {
      where: (predicate: unknown) => {
        for: (mode: string) => Promise<Record<string, unknown>[]>;
        limit: (count: number) => Promise<Record<string, unknown>[]>;
        orderBy: (...order: unknown[]) => {
          for: (mode: string) => Promise<Record<string, unknown>[]>;
          limit: (count: number) => Promise<Record<string, unknown>[]>;
          then: PromiseLike<Record<string, unknown>[]>["then"];
        };
        then: PromiseLike<Record<string, unknown>[]>["then"];
      };
    };
  };
  insert: (table: unknown) => {
    values: (values: unknown) => Promise<void>;
  };
  update: (table: unknown) => {
    set: (values: unknown) => {
      where: (predicate: unknown) => Promise<void>;
    };
  };
  delete: (table: unknown) => {
    where: (predicate: unknown) => Promise<void>;
  };
  transaction: <T>(fn: (tx: FakeDb) => Promise<T>) => Promise<T>;
};

const runId = "11111111-1111-4111-8111-111111111111";
const projectId = "22222222-2222-4222-8222-222222222222";
const state: {
  scratchStatus: string;
  inserts: unknown[];
  updates: unknown[];
  runtimeRoot: string | null;
  stagedItems: Array<Record<string, unknown>>;
  stagedBytes: Map<string, Buffer>;
  publicationLeases: Map<string, string>;
} = {
  scratchStatus: "WaitingForUser",
  inserts: [],
  updates: [],
  runtimeRoot: null,
  stagedItems: [],
  stagedBytes: new Map(),
  publicationLeases: new Map(),
};
const tableNameSymbol = Symbol.for("drizzle:Name");

function tableName(table: unknown): string | null {
  if (!table || typeof table !== "object") return null;

  return (table as Record<symbol, unknown>)[tableNameSymbol] as string | null;
}

const fakeDb: FakeDb = {
  execute: async () => ({ rows: [] }),
  select: () => ({
    from: (table: unknown) => {
      const rows = async () => {
        const name = tableName(table);

        if (name === "runs") {
          return [
            {
              id: runId,
              runKind: "scratch",
              projectId,
              createdByUserId: "user-1",
              status: "Running",
              executionAssignmentId: `assignment-${runId}`,
            },
          ];
        }
        if (name === "scratch_runs") {
          // The row reflects the route's own writes (below) and the owner's
          // flip emulated by the prompt stub — not a read-count schedule.
          return [
            {
              runId,
              projectId,
              createdByUserId: "user-1",
              visibility: "private",
              dialogStatus: state.scratchStatus,
              supervisorSessionId: "supervisor-session-1",
            },
          ];
        }
        if (name === "project_members") {
          return [{ projectId, userId: "user-1", role: "member" }];
        }
        if (name === "users") {
          return [
            {
              id: "user-1",
              role: "member",
              accountStatus: "active",
              mustChangePassword: false,
            },
          ];
        }
        if (name === "workspaces") {
          return [
            {
              runId,
              parentRepoPath: "/repos/demo",
              worktreePath: "/tmp/worktrees/demo/run",
            },
          ];
        }
        if (name === "run_messages") {
          return [{ sequence: 1 }, { sequence: 2 }];
        }
        if (name === "projects") {
          return [{ id: projectId, slug: "demo" }];
        }
        if (name === "execution_runtime_objects") {
          return [...(hostCatalogue.objects?.values() ?? [])].map((object) => ({
            id: object.objectId,
            state: object.state,
          }));
        }

        return [];
      };
      // ADR-182: the only LIMITed reads on the send path are the queued-ahead
      // probe (run_messages) and the busy arm's parent-prompt lookup
      // (execution_commands); neither finds a row in this fake.
      const limited = async () =>
        ["run_messages", "execution_commands"].includes(tableName(table) ?? "")
          ? []
          : rows();
      const query = {
        for: async () => rows(),
        limit: limited,
        orderBy: () => ({
          for: async () => rows(),
          limit: limited,
          then: <TResult1 = Record<string, unknown>[], TResult2 = never>(
            onfulfilled?:
              | ((
                  value: Record<string, unknown>[],
                ) => TResult1 | PromiseLike<TResult1>)
              | null,
            onrejected?:
              ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
          ) => rows().then(onfulfilled, onrejected),
        }),
        then: <TResult1 = Record<string, unknown>[], TResult2 = never>(
          onfulfilled?:
            | ((
                value: Record<string, unknown>[],
              ) => TResult1 | PromiseLike<TResult1>)
            | null,
          onrejected?:
            ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) => rows().then(onfulfilled, onrejected),
      };

      return { where: () => query };
    },
  }),
  insert: (table: unknown) => ({
    values: async (values: unknown) => {
      const name = tableName(table);

      if (name === "scratch_turn_input_items" && Array.isArray(values)) {
        state.stagedItems.push(...(values as Array<Record<string, unknown>>));
        return;
      }
      if (name === "scratch_turn_input_bytes" && Array.isArray(values)) {
        for (const row of values as Array<{ itemId: string; bytes: Buffer }>) {
          state.stagedBytes.set(row.itemId, row.bytes);
        }
        return;
      }
      if (name === "scratch_turn_input_captures") {
        return;
      }
      state.inserts.push(values);
    },
  }),
  update: () => ({
    set: (values: unknown) => ({
      where: async () => {
        state.updates.push(values);
        const patch = values as { dialogStatus?: string } | null;

        if (patch && typeof patch.dialogStatus === "string") {
          state.scratchStatus = patch.dialogStatus;
        }
      },
    }),
  }),
  delete: () => ({
    where: async () => undefined,
  }),
  transaction: async <T>(fn: (tx: FakeDb) => Promise<T>) => fn(fakeDb),
};

vi.mock("@/lib/authz", () => ({
  requireActiveSession: mocks.requireActiveSession,
  requireProjectAction: mocks.requireProjectAction,
}));
vi.mock("@/lib/scratch-runs/prompt-intent", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/scratch-runs/prompt-intent")>();
  const { scratchPromptIntentFixture } =
    await import("@/test-support/scratch-prompt-intent-fixture");

  return {
    ...actual,
    freezeScratchPromptIntent: (async (_tx, input) =>
      actual.readScratchPromptIntent(
        scratchPromptIntentFixture(input),
      )) satisfies typeof actual.freezeScratchPromptIntent,
  };
});
vi.mock("@/lib/scratch-runs/input-publication", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/scratch-runs/input-publication")
    >();
  return {
    ...actual,
    abandonScratchTurnInputCapture: vi.fn(async () => undefined),
    assertScratchPublicationOwner: async (
      _db: unknown,
      captureId: string,
      leaseToken: string,
    ) => {
      if (!leaseToken || state.publicationLeases.get(captureId) !== leaseToken)
        throw new Error("Message commit must own the published capture");
    },
    publishScratchTurnInputCaptureById: vi.fn(
      async (
        _db: unknown,
        captureId: string,
        opts: {
          leaseToken: string;
          client?: {
            reserveRuntimeObject: (p: Record<string, unknown>) => Promise<{
              generation: number;
              state: string;
            }>;
            uploadRuntimeObject: (
              p: Record<string, unknown>,
            ) => Promise<unknown>;
          };
        },
      ) => {
        state.publicationLeases.set(captureId, opts.leaseToken);
        const items = state.stagedItems.filter(
          (item) =>
            item.captureId === captureId && item.kind === "uploaded_file",
        );
        const uploaded = [];

        for (const item of items) {
          const itemId = String(item.id);
          const bytes = state.stagedBytes.get(itemId) ?? Buffer.alloc(0);
          const sha256 = String(item.sha256);
          const objectId = deterministicRuntimeObjectId({
            runId,
            sourceKey: `scratch-turn:${captureId}:${String(item.ordinal)}`,
            sha256,
          });

          if (opts.client) {
            await opts.client.reserveRuntimeObject({
              objectId,
              kind: "attachment",
              logicalName: String(item.fileName),
              mimeType: String(item.mimeType),
              generation: 1,
              retentionClass: "run",
              sizeBytes: Number(item.byteSize),
              sha256,
            });
            await opts.client.uploadRuntimeObject({
              objectId,
              generation: 1,
              sha256,
              sizeBytes: Number(item.byteSize),
              bytes,
            });
          }

          uploaded.push({
            itemId,
            ordinal: Number(item.ordinal),
            objectId,
            generation: 1,
            fileName: String(item.fileName),
            label: (item.label as string | null) ?? null,
            mimeType: String(item.mimeType),
            byteSize: Number(item.byteSize),
            sha256,
            sourceProvenance: (item.sourceProvenance ?? null) as never,
          });
        }

        return { outcome: "published" as const, captureId, runId, uploaded };
      },
    ),
  };
});

vi.mock("@/lib/db/client", () => ({ getDb: () => fakeDb }));

// M42 (ADR-114): the scratch service reads runner identity + writes the resume
// handle on the run's active run_sessions row; the fake DB models only the
// legacy tables, so stub the helper with a single default session.
vi.mock("@/lib/runs/active-run-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runs/active-run-session")>()),
  loadActiveRunSession: vi.fn(async () => ({
    sessionName: "default",
    hostSessionId: "supervisor-session-1",
    acpSessionId: null,
    runnerSnapshot: null,
    capabilityAgent: "claude",
    runnerId: null,
    runnerResolutionTier: null,
  })),
  persistRunSessionAcpSessionId: vi.fn(async () => {}),
}));
vi.mock("@/lib/supervisor-client", () => ({
  sendPrompt: mocks.sendPrompt,
}));

// ADR-166: the service talks to the host through the execution-host client;
// route every host-bound call to this suite's supervisor-client mocks so the
// wire-level assertions stay as they are.
// S3.6: the reference lock reads the object catalogue; the fake db answers
// from the host mock's registry captured here (hoisted above the mocks).
const hostCatalogue = vi.hoisted(() => ({
  objects: null as Map<string, { objectId: string; state: string }> | null,
}));

vi.mock("@/lib/execution-host", async () => {
  const sup = await import("@/lib/supervisor-client");
  const { executionHostModuleMock } =
    await import("@/test-support/execution-host-module-mock");
  const mock = executionHostModuleMock(sup as never);

  hostCatalogue.objects = mock.runtimeObjects;
  // The driver binding (`executionFor`) composes the mock's bound client with
  // its admin surface until the module mock exports it itself.
  const hosts = {
    ...mock.executionHosts,
    executionFor: async (runId: string) => ({
      client: await mock.executionHosts.forRun(runId),
      admin: mock.executionHosts.local(),
    }),
  };

  return {
    ...mock,
    executionHosts: hosts,
    createExecutionHosts: () => hosts,
  };
});
vi.mock("@/lib/instance-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-config")>()),
  runtimeRoot: mocks.runtimeRoot,
}));
vi.mock("@/lib/scratch-runs/events", () => ({
  sendScratchPromptAndProjectEvents: mocks.sendScratchPromptAndProjectEvents,
  normalizeScratchPrompt: (prompt: string) => prompt,
}));

let POST: (
  req: NextRequest,
  ctx: { params: Promise<{ runId: string }> },
) => Promise<Response>;
let MaisterError: typeof import("@/lib/errors").MaisterError;

beforeAll(async () => {
  ({ POST } = await import("../route"));
  ({ MaisterError } = await import("@/lib/errors"));
}, 60_000);

beforeEach(async () => {
  hostCatalogue.objects?.clear();
  state.scratchStatus = "WaitingForUser";
  state.inserts = [];
  state.updates = [];
  state.stagedItems = [];
  state.stagedBytes = new Map();
  state.publicationLeases.clear();
  state.runtimeRoot = await mkdtemp(
    path.join(tmpdir(), "maister-scratch-message-"),
  );
  mocks.requireActiveSession.mockResolvedValue({ id: "user-1" });
  mocks.requireProjectAction.mockResolvedValue({ role: "member" });
  mocks.runtimeRoot.mockReturnValue(state.runtimeRoot);
  mocks.sendPrompt.mockResolvedValue({ stopReason: "end_turn" });
  // S2.9: the dialog returns to WaitingForUser inside the owned prompt's
  // application (part of sendScratchPromptAndProjectEvents), not in the route.
  mocks.sendScratchPromptAndProjectEvents.mockImplementation(async () => {
    state.scratchStatus = "WaitingForUser";

    return { stopReason: "end_turn" };
  });
});

afterEach(async () => {
  vi.clearAllMocks();
  if (state.runtimeRoot) {
    await rm(state.runtimeRoot, { recursive: true, force: true });
    state.runtimeRoot = null;
  }
});

function request(content = "Continue"): NextRequest {
  return new Request("http://x/api/scratch-runs/run/messages", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://x",
    },
    body: JSON.stringify({ content, attachments: [] }),
  }) as NextRequest;
}

function multipartRequest(args: {
  content: string;
  attachments?: Array<Record<string, unknown>>;
  files?: File[];
}): NextRequest {
  const formData = new FormData();

  formData.set(
    "payload",
    JSON.stringify({
      content: args.content,
      attachments: args.attachments ?? [],
    }),
  );
  for (const file of args.files ?? []) formData.append("files", file);

  return new Request("http://x/api/scratch-runs/run/messages", {
    method: "POST",
    headers: { origin: "http://x" },
    body: formData,
  }) as NextRequest;
}

function ctx() {
  return { params: Promise.resolve({ runId }) };
}

describe("POST /api/scratch-runs/[runId]/messages", () => {
  it("appends the next user message and sends a supervisor prompt", async () => {
    const res = await POST(request("Continue please"), ctx());
    const body = (await res.json()) as {
      ok?: boolean;
      sequence?: number;
      dialogStatus?: string;
    };

    expect(res.status).toBe(202);
    expect(body.ok).toBe(true);
    expect(body.sequence).toBe(3);
    expect(body.dialogStatus).toBe("WaitingForUser");
    expect(state.inserts[0]).toEqual(
      expect.objectContaining({
        runId,
        sequence: 3,
        role: "user",
        content: "Continue please",
      }),
    );
    expect(mocks.sendScratchPromptAndProjectEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        runId,
        sessionId: "supervisor-session-1",
        stepId: "dialog",
        prompt: "Continue please",
      }),
    );
  });

  it("accepts file_path as the only follow-up input and sends the reference to the supervisor", async () => {
    const response = await POST(
      new Request("http://x/api/scratch-runs/run/messages", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "http://x",
        },
        body: JSON.stringify({
          content: "",
          attachments: [{ kind: "file_path", value: "README.md" }],
        }),
      }) as NextRequest,
      ctx(),
    );

    expect(response.status, await response.clone().text()).toBe(202);
    expect(mocks.sendScratchPromptAndProjectEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        contentBlocks: [
          expect.objectContaining({ type: "resource_link", name: "README.md" }),
        ],
      }),
    );
  });

  it("refuses an empty follow-up containing only history metadata", async () => {
    const response = await POST(
      multipartRequest({
        content: " ",
        attachments: [
          { kind: "text_note", value: "note" },
          { kind: "issue_url", value: "https://example.test" },
        ],
      }),
      ctx(),
    );

    expect(response.status).toBe(400);
    expect(state.inserts).toHaveLength(0);
    expect(mocks.sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
  });

  it("accepts multipart messages with mixed metadata and uploaded files", async () => {
    const res = await POST(
      multipartRequest({
        content: "Continue with file",
        attachments: [{ kind: "text_note", value: "note" }],
        files: [new File(["hello"], "notes.txt", { type: "text/plain" })],
      }),
      ctx(),
    );
    const body = (await res.json()) as { ok?: boolean; sequence?: number };
    const attachmentRows =
      state.inserts.find((values) => {
        if (!Array.isArray(values)) return false;

        return values.some(
          (row: Record<string, unknown>) => row.kind === "uploaded_file",
        );
      }) ?? [];
    const uploaded = Array.isArray(attachmentRows)
      ? attachmentRows.find(
          (row: Record<string, unknown>) => row.kind === "uploaded_file",
        )
      : null;

    expect(res.status).toBe(202);
    expect(body).toMatchObject({ ok: true, sequence: 3 });
    expect(uploaded).toMatchObject({
      kind: "uploaded_file",
      fileName: "notes.txt",
      mimeType: "text/plain",
      byteSize: 5,
    });
    // Stage B: an upload crosses the manager/host boundary only as an opaque
    // runtime-object reference. The supervisor resolves it inside its local
    // runtime root just before handing it to ACP.
    expect(mocks.sendScratchPromptAndProjectEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        prompt: "Continue with file",
        contentBlocks: expect.arrayContaining([
          { type: "text", text: "Continue with file" },
          expect.objectContaining({
            type: "runtime_object",
            objectId: expect.stringMatching(
              /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
            ),
            name: "notes.txt",
            mimeType: "text/plain",
          }),
        ]),
      }),
    );
  });

  // ADR-182 D-D1/D-D2: a message sent while the agent is busy is accepted —
  // here the running turn is not steerable, so it is queued behind it. The
  // dialog status is untouched and no turn is started.
  it("accepts while running and reports delivery", async () => {
    state.scratchStatus = "Running";

    const res = await POST(request("also check the migration"), ctx());
    const body = (await res.json()) as {
      ok?: boolean;
      delivery?: string;
      dialogStatus?: string;
      stopReason?: string;
    };

    expect(res.status).toBe(202);
    expect(body).toMatchObject({
      ok: true,
      delivery: "queued",
      dialogStatus: "Running",
    });
    expect(body.stopReason).toBeUndefined();
    expect(state.inserts[0]).toEqual(
      expect.objectContaining({
        runId,
        role: "user",
        content: "also check the migration",
        delivery: "queued",
        steerCommandId: null,
      }),
    );
    expect(
      state.updates.some(
        (patch) =>
          typeof (patch as { dialogStatus?: unknown }).dialogStatus ===
          "string",
      ),
    ).toBe(false);
    expect(mocks.sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
  });

  it("still refuses a dialog blocked on a permission", async () => {
    state.scratchStatus = "NeedsInput";

    const res = await POST(request(), ctx());
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("CONFLICT");
    expect(state.inserts).toHaveLength(0);
    expect(mocks.sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
  });

  it("leaves the dialog retryable when supervisor prompt delivery fails", async () => {
    mocks.sendScratchPromptAndProjectEvents.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor unavailable"),
    );

    const res = await POST(request("Retryable prompt"), ctx());
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(503);
    expect(body.code).toBe("EXECUTOR_UNAVAILABLE");
    expect(state.inserts[0]).toEqual(
      expect.objectContaining({
        runId,
        sequence: 3,
        role: "user",
        content: "Retryable prompt",
      }),
    );
    expect(state.updates).toContainEqual(
      expect.objectContaining({
        dialogStatus: "WaitingForUser",
        errorCode: "EXECUTOR_UNAVAILABLE",
      }),
    );
    expect(state.updates).not.toContainEqual(
      expect.objectContaining({ dialogStatus: "Crashed" }),
    );
  });

  it("rejects JSON requests without Origin with 403 launch_interactive_origin_required", async () => {
    const res = await POST(
      new Request("http://x/api/scratch-runs/run/messages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ content: "Continue", attachments: [] }),
      }) as NextRequest,
      ctx(),
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });
    expect(state.inserts).toHaveLength(0);
    expect(mocks.sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
  });
});
