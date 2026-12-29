import type { NextRequest } from "next/server";
import type { MaisterError as RuntimeMaisterError } from "@/lib/errors";
import type { BoundClient } from "@/lib/execution-host/client";

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { getTableName, is, SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  addWorktree: vi.fn(),
  assertScratchCapacityAvailable: vi.fn(),
  assertScratchCapacityAvailableInTransaction: vi.fn(),
  branchExists: vi.fn(),
  checkSupervisorHealth: vi.fn(),
  claimLocalScratchCreate: vi.fn(),
  createSession: vi.fn(),
  loadSelectableCapabilities: vi.fn(),
  materializeCapabilityProfile: vi.fn(),
  prepareOwnedScratchCreate: vi.fn(),
  publishScratchTurnInputCaptureById: vi.fn(),
  removeBranch: vi.fn(),
  removeWorktree: vi.fn(),
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
  resolveVisibleProjectBase: vi.fn(),
  resolveCapabilityProfile: vi.fn(),
  runtimeRoot: vi.fn(),
  sendScratchPromptAndProjectEvents: vi.fn(),
  sendPrompt: vi.fn(),
  worktreesRoot: vi.fn(),
}));
const ownedCreate = vi.hoisted(() => ({
  fixture: undefined as
    | ReturnType<
        typeof import("@/test-support/scratch-owned-create-fixture").scratchOwnedCreateFixture
      >
    | undefined,
}));

vi.mock("@/lib/execution-host/owned-session-create", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/execution-host/owned-session-create")
    >();
  const { scratchOwnedCreateFixture } =
    await import("@/test-support/scratch-owned-create-fixture");

  ownedCreate.fixture ??= scratchOwnedCreateFixture();

  return {
    ...actual,
    readOwnedCreateContinuation: (
      ...args: Parameters<typeof actual.readOwnedCreateContinuation>
    ) => ownedCreate.fixture!.read(...args),
  };
});

// These route controls use an in-memory DB seam. Allocator locking, retained
// history and concurrent sequence claims are covered with real PostgreSQL in
// run-message-allocation.integration.test.ts and transcript.integration.test.ts.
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
        nextSequence: 1,
        openTextSequence: null,
        openThoughtSequence: null,
        usageSequence: null,
      }),
    };
  },
);

type InsertCall = { table: unknown; values: unknown };
type UpdateCall = { table: unknown; values: unknown };
type FakeDb = {
  select: () => {
    from: (table: unknown) => {
      where: (predicate: unknown) => {
        for: (mode: string) => Promise<Record<string, unknown>[]>;
        then: PromiseLike<Record<string, unknown>[]>["then"];
      };
      then: PromiseLike<Record<string, unknown>[]>["then"];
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
  execute: (query?: unknown) => Promise<{ rows: unknown[] }>;
};

const state: {
  inserts: InsertCall[];
  updates: UpdateCall[];
  selectCalls: number;
  runtimeRoot: string | null;
  project: Record<string, unknown>;
  runners: Record<string, unknown>[];
  runtimeSettings: Record<string, unknown>[];
  // S2.9: the owned initial prompt's application returns the dialog to
  // WaitingForUser; the prompt stub emulates that flip on this row.
  dialogStatus: string;
} = {
  inserts: [],
  updates: [],
  selectCalls: 0,
  runtimeRoot: null,
  project: {},
  runners: [],
  runtimeSettings: [],
  dialogStatus: "Running",
};

function rowsForTable(table: unknown): Record<string, unknown>[] {
  // The admission writer reads the locked platform projection through a SQL
  // function. Keep the real policy capture and project/runner reads in play.
  if (
    is(table, SQL) &&
    new PgDialect()
      .sqlToQuery(table)
      .sql.includes("public.isolation_platform_settings()")
  )
    return [{ revision: 0n, policy: null, admissionState: "prepare" }];

  const tableName = getTableName(table as never);

  if (tableName === "projects") return [state.project];
  if (tableName === "platform_acp_runners") return state.runners;
  if (tableName === "platform_runtime_settings") return state.runtimeSettings;
  if (tableName === "scratch_runs") {
    return insertedRows(tableName).map((row) => ({
      ...row,
      dialogStatus: state.dialogStatus,
    }));
  }
  if (tableName === "execution_runtime_objects") {
    return [...(hostCatalogue.objects?.values() ?? [])].map((object) => ({
      id: object.objectId,
      state: object.state,
    }));
  }

  return insertedRows(tableName);
}

function insertedRows(tableName: string): Record<string, unknown>[] {
  return state.inserts
    .filter((call) => getTableName(call.table as never) === tableName)
    .flatMap((call) =>
      Array.isArray(call.values) ? call.values : [call.values],
    )
    .map((row: Record<string, unknown>) =>
      state.updates
        .filter((call) => getTableName(call.table as never) === tableName)
        .reduce(
          (current, call) => ({
            ...current,
            ...(call.values as Record<string, unknown>),
          }),
          row,
        ),
    );
}

const fakeDb: FakeDb = {
  execute: async () => ({ rows: [] }),
  select: () => ({
    from: (table: unknown) => {
      const nextRows = async () => {
        state.selectCalls += 1;

        return rowsForTable(table);
      };

      // S2: the session-binding lock reads `…where().for("update").limit(1)`.
      const lockable = () => {
        const rows = nextRows() as Promise<Record<string, unknown>[]> & {
          limit: () => Promise<Record<string, unknown>[]>;
        };

        rows.limit = () => nextRows();

        return rows;
      };

      return {
        leftJoin: () => ({ where: () => ({ orderBy: nextRows }) }),
        where: () => {
          const rows = nextRows() as Promise<Record<string, unknown>[]> & {
            for: () => ReturnType<typeof lockable>;
            limit: () => Promise<Record<string, unknown>[]>;
            orderBy: () => {
              for: () => ReturnType<typeof lockable>;
              limit: () => Promise<Record<string, unknown>[]>;
            };
          };

          rows.for = () => lockable();
          rows.limit = () => nextRows();
          rows.orderBy = () => ({
            for: () => lockable(),
            limit: () => nextRows(),
          });

          return rows;
        },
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
    },
  }),
  insert: (table: unknown) => ({
    values: async (values: unknown) => {
      state.inserts.push({ table, values });
      if (
        getTableName(table as never) === "scratch_runs" &&
        values &&
        typeof values === "object" &&
        "dialogStatus" in values &&
        typeof values.dialogStatus === "string"
      )
        state.dialogStatus = values.dialogStatus;
    },
  }),
  update: (table: unknown) => ({
    set: (values: unknown) => ({
      where: () => {
        state.updates.push({ table, values });
        if (
          getTableName(table as never) === "scratch_runs" &&
          values &&
          typeof values === "object" &&
          "dialogStatus" in values &&
          typeof values.dialogStatus === "string"
        )
          state.dialogStatus = values.dialogStatus;
        const result = Promise.resolve(undefined) as Promise<undefined> & {
          returning: () => Promise<Record<string, unknown>[]>;
        };

        // S2: crash marking reads the row back (`.returning()`).
        result.returning = async () => [{ ...(values as object) }];

        return result;
      },
    }),
  }),
  delete: () => ({
    where: async () => undefined,
  }),
  transaction: async <T>(fn: (tx: typeof fakeDb) => Promise<T>) => fn(fakeDb),
};

// S2 (ADR-166 E-EH-11): every post-create write asserts the run's current
// session binding under the assignment lock. This fake db keeps no `runs`
// rows, so the assertion is stubbed at the seam; its semantics are covered by
// lib/execution-host/__tests__/{assignments,command-recovery}.integration.
vi.mock("@/lib/execution-host/session-binding", () => ({
  assertCurrentSessionBinding: vi.fn(async () => undefined),
  staleSessionBinding: vi.fn(),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: mocks.requireActiveSession,
  requireProjectAction: mocks.requireProjectAction,
}));
vi.mock("@/lib/project-action-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-action-authority")>()),
  lockProjectWriteGrant: async () => true,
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
  const actual = await importOriginal<typeof import("@/lib/scratch-runs/input-publication")>();
  const { scratchAttachments } = await import("@/lib/db/schema");
  const { publishRouteUploads } = await import("@/test-support/scratch-route-publication");
  return {
    ...actual,
    publishScratchTurnInputCaptureById: async (_db: unknown, id: string, opts: { client: BoundClient }) => {
      const staged = new Map(insertedRows("scratch_turn_input_bytes").map((row) =>
        [String(row.itemId), row.bytes as Buffer]));
      const result = await publishRouteUploads(opts.client, id, insertedRows("scratch_turn_input_items"), staged);
      await fakeDb.insert(scratchAttachments).values(result.uploaded.map((item) => ({
        ...item, kind: "uploaded_file", storagePath: null, value: item.objectId, runtimeObjectId: item.objectId,
      })));
      return result;
    },
  };
});
vi.mock("@/lib/db/client", () => ({ getDb: () => fakeDb }));
vi.mock("@/lib/scratch-runs/question-facade", () => ({
  scratchQuestionFacade: async () => null,
}));
vi.mock("@/lib/scratch-runs/knowledge-credential", () => ({
  issueScratchKnowledgeFacade: async () => null,
}));

// M42 (ADR-114): the scratch launch writes the resume handle on the run's
// active run_sessions row; the fake DB models only the legacy tables, so stub
// the helper (a fresh launch has a single default session).
vi.mock("@/lib/runs/active-run-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runs/active-run-session")>()),
  loadActiveRunSession: vi.fn(async () => ({
    sessionName: "default",
    acpSessionId: null,
    runnerSnapshot: null,
    capabilityAgent: "claude",
    runnerId: null,
    runnerResolutionTier: null,
  })),
  persistRunSessionAcpSessionId: vi.fn(async () => {}),
}));
vi.mock("@/lib/scheduler", () => ({
  assertScratchCapacityAvailable: mocks.assertScratchCapacityAvailable,
  assertScratchCapacityAvailableInTransaction:
    mocks.assertScratchCapacityAvailableInTransaction,
}));
vi.mock(import("@/lib/instance-config"), async (original) => ({
  ...(await original()),
  runtimeRoot: mocks.runtimeRoot,
  worktreesRoot: mocks.worktreesRoot,
}));
vi.mock("@/lib/worktree", () => ({
  addWorktree: mocks.addWorktree,
  branchExists: mocks.branchExists,
  removeBranch: mocks.removeBranch,
  removeWorktree: mocks.removeWorktree,
}));
vi.mock(
  import("@/lib/scratch-runs/project-git-visibility"),
  async (original) => ({
    ...(await original()),
    resolveVisibleProjectBase: mocks.resolveVisibleProjectBase,
  }),
);
vi.mock("@/lib/supervisor-client", () => ({
  checkSupervisorHealth: mocks.checkSupervisorHealth,
  createSession: mocks.createSession,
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
  const { scratchOwnedCreateFixture } =
    await import("@/test-support/scratch-owned-create-fixture");
  const { runs } = await import("@/lib/db/schema");

  ownedCreate.fixture ??= scratchOwnedCreateFixture();

  hostCatalogue.objects = mock.runtimeObjects;
  // The driver binding (`executionFor`) composes the mock's bound client with
  // its admin surface until the module mock exports it itself.
  const hosts = {
    ...mock.executionHosts,
    forRun: async (runId: string) => {
      const client = await mock.executionHosts.forRun(runId);

      return {
        ...client,
        createOwnedSession: (
          ...args: Parameters<BoundClient["createOwnedSession"]>
        ) => ownedCreate.fixture!.create(fakeDb as never, client, ...args),
      };
    },
    executionFor: async (runId: string) => ({
      client: await hosts.forRun(runId),
      admin: mock.executionHosts.local(),
    }),
  };

  return {
    ...mock,
    mintPlacement: async (
      tx: unknown,
      input: Parameters<typeof mock.mintPlacement>[1],
    ) => {
      const assignment = await mock.mintPlacement(tx, input);

      await fakeDb
        .update(runs)
        .set({ executionAssignmentId: assignment.id })
        .where(undefined);

      return assignment;
    },
    executionHosts: hosts,
    createExecutionHosts: () => hosts,
  };
});
vi.mock("@/lib/capabilities/resolver", () => ({
  loadSelectableCapabilities: mocks.loadSelectableCapabilities,
  resolveCapabilityProfile: mocks.resolveCapabilityProfile,
}));
vi.mock(import("@/lib/capabilities/materialize"), async (importOriginal) => ({
  ...(await importOriginal()),
  materializeCapabilityProfile: mocks.materializeCapabilityProfile,
}));
vi.mock("@/lib/capabilities/adapter-home", () => ({
  materializeAdapterCapabilityHome: vi.fn(async () => ({
    env: {},
    materializedRoots: [],
  })),
}));
vi.mock("@/lib/scratch-runs/input-publication", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/scratch-runs/input-publication")
  >()),
  publishScratchTurnInputCaptureById: mocks.publishScratchTurnInputCaptureById,
}));
vi.mock("@/lib/scratch-runs/owned-create-dispatch", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/scratch-runs/owned-create-dispatch")
  >()),
  claimLocalScratchCreate: mocks.claimLocalScratchCreate,
  prepareOwnedScratchCreate: mocks.prepareOwnedScratchCreate,
}));
vi.mock("@/lib/scratch-runs/events", () => ({
  sendScratchPromptAndProjectEvents: mocks.sendScratchPromptAndProjectEvents,
  normalizeScratchPrompt: (prompt: string) => prompt,
}));

let POST: (req: NextRequest) => Promise<Response>;

const projectId = "11111111-1111-4111-8111-111111111111";
const runnerId = "codex-openai";

beforeEach(async () => {
  ownedCreate.fixture?.clear();
  state.inserts = [];
  state.updates = [];
  state.selectCalls = 0;
  state.runtimeRoot = await mkdtemp(
    path.join(tmpdir(), "maister-scratch-route-"),
  );
  state.project = {
    id: projectId,
    revision: 0n,
    policy: null,
    slug: "demo",
    name: "Demo",
    repoPath: "/repo/demo",
    branchPrefix: "maister/",
    defaultRunnerId: null,
    archivedAt: null,
  };
  state.runners = [
    {
      id: runnerId,
      revision: 0n,
      policy: null,
      adapter: "codex",
      capabilityAgent: "codex",
      model: "gpt-5",
      provider: { kind: "openai" },
      env: {},
      permissionPolicy: "default",
      readinessStatus: "Ready",
      enabled: true,
    },
  ];
  state.runtimeSettings = [{ id: "singleton", defaultRunnerId: runnerId }];

  mocks.requireActiveSession.mockResolvedValue({ id: "user-1" });
  mocks.requireProjectAction.mockResolvedValue({ role: "member" });
  mocks.loadSelectableCapabilities.mockResolvedValue([]);
  mocks.resolveCapabilityProfile.mockReturnValue({
    projectId,
    executorAgent: "codex",
    planMode: "off",
    selectedMcpIds: ["filesystem"],
    selectedSkillIds: [],
    selectedRuleIds: [],
    selectedRestrictionIds: [],
    enforced: [],
    instructed: [],
    supported: [],
    unsupported: [],
    refused: [],
    downgraded: [],
    profileDigest: "digest",
  });
  mocks.checkSupervisorHealth.mockResolvedValue({
    kind: "ready",
    health: {
      status: "ready",
      version: "test",
      uptimeMs: 1,
      checkedAt: new Date().toISOString(),
      sessions: { live: 0, exited: 0, crashed: 0 },
    },
  });
  mocks.assertScratchCapacityAvailable.mockResolvedValue({
    allowed: true,
    cap: 3,
    liveCount: 0,
  });
  mocks.assertScratchCapacityAvailableInTransaction.mockResolvedValue({
    allowed: true,
    cap: 3,
    liveCount: 0,
  });
  mocks.resolveVisibleProjectBase.mockResolvedValue("a".repeat(40));
  mocks.branchExists.mockResolvedValue(false);
  mocks.removeBranch.mockResolvedValue(undefined);
  mocks.runtimeRoot.mockReturnValue(state.runtimeRoot);
  mocks.worktreesRoot.mockReturnValue("/tmp/maister-worktrees");
  mocks.addWorktree.mockResolvedValue(undefined);
  mocks.removeWorktree.mockResolvedValue(undefined);
  mocks.materializeCapabilityProfile.mockResolvedValue({
    rootPath: "/tmp/maister-worktrees/demo/run/.maister/capabilities/run",
    profilePath:
      "/tmp/maister-worktrees/demo/run/.maister/capabilities/run/profile.json",
    instructionsPath:
      "/tmp/maister-worktrees/demo/run/.maister/capabilities/run/instructions.md",
    settingsLocalPath: null,
    mcpServers: [],
    materializedFiles: [],
    adapterLaunch: {
      env: { MAISTER_CAPABILITY_PROFILE_PATH: "/profile.json" },
    },
  });
  mocks.createSession.mockResolvedValue({
    sessionId: "supervisor-session-1",
    pid: 123,
    acpSessionId: "acp-session-1",
  });
  mocks.sendPrompt.mockResolvedValue({ stopReason: "end_turn" });
  // S2.9: the owned initial prompt's application returns the dialog to
  // WaitingForUser inside sendScratchPromptAndProjectEvents, not in the route.
  state.dialogStatus = "Running";
  mocks.sendScratchPromptAndProjectEvents.mockImplementation(async () => {
    state.dialogStatus = "WaitingForUser";

    return { stopReason: "end_turn" };
  });

  ({ POST } = await import("../route"));
});

afterEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  if (state.runtimeRoot) {
    await rm(state.runtimeRoot, { recursive: true, force: true });
    state.runtimeRoot = null;
  }
});

function launchPayload(overrides: Record<string, unknown> = {}) {
  return {
    projectId,
    baseBranch: "main",
    branchName: "maister/demo/scratch/test",
    visibility: "project",
    runnerId,
    planMode: "off",
    prompt: "Investigate the thing",
    attachments: [],
    ...overrides,
  };
}

function launchRequest(overrides: Record<string, unknown> = {}): NextRequest {
  return new Request("http://x/api/scratch-runs", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://x",
    },
    body: JSON.stringify(launchPayload(overrides)),
  }) as NextRequest;
}

function multipartLaunchRequest(args: {
  overrides?: Record<string, unknown>;
  files?: File[];
}): NextRequest {
  const formData = new FormData();

  formData.set("payload", JSON.stringify(launchPayload(args.overrides)));
  for (const file of args.files ?? []) formData.append("files", file);

  return new Request("http://x/api/scratch-runs", {
    method: "POST",
    headers: { origin: "http://x" },
    body: formData,
  }) as NextRequest;
}

function cancelableLaunchRequest(controller: AbortController): NextRequest {
  return new Request("http://x/api/scratch-runs", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "http://x",
    },
    body: JSON.stringify(launchPayload()),
    signal: controller.signal,
  }) as NextRequest;
}

function parseSseFrames(text: string): Array<Record<string, unknown>> {
  return text
    .split("\n\n")
    .map((block) => block.trim())
    .filter((block) => block.startsWith("data:"))
    .map(
      (block) =>
        JSON.parse(block.slice(block.indexOf("data:") + 5).trim()) as Record<
          string,
          unknown
        >,
    );
}

describe("POST /api/scratch-runs", () => {
  it("launches a scratch supervisor session with persisted run rows", async () => {
    const res = await POST(launchRequest());
    const frames = parseSseFrames(await res.text());
    const body = (frames.find((f) => f.type === "scratch.launch_result")
      ?.result ?? {}) as {
      runId?: string;
      status?: { dialogStatus?: string };
    };

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(body.runId).toBeTruthy();
    expect(body.status?.dialogStatus).toBe("WaitingForUser");
    expect(mocks.addWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        branch: "maister/demo/scratch/test",
        startPoint: "a".repeat(40),
      }),
    );
    // ADR-166: the create is the handle form — no run/path fields on the wire.
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        stepId: "dialog",
        capabilityProfileObjectId: "f7f4ea9b-598b-4f97-97b5-5ca52d46056e",
      }),
    );
    expect(mocks.createSession.mock.calls[0]?.[0]).not.toHaveProperty(
      "worktreePath",
    );
    expect(mocks.createSession.mock.calls[0]?.[0]).not.toHaveProperty(
      "capabilityProfilePath",
    );
    const createArg = mocks.createSession.mock.calls[0]?.[0] as
      { readOnlySession?: boolean } | undefined;

    expect(createArg?.readOnlySession).not.toBe(true);
    expect(mocks.sendScratchPromptAndProjectEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: body.runId,
        sessionId: "supervisor-session-1",
        stepId: "dialog",
        prompt: "Investigate the thing",
      }),
    );
    expect(state.inserts.length).toBeGreaterThanOrEqual(4);
    // M42 (ADR-114): the runner identity lands on the run's `default`
    // run_sessions row (via defaultRunSessionValues), not the runs insert.
    expect(
      state.inserts.find((call) =>
        Object.prototype.hasOwnProperty.call(
          call.values as object,
          "sessionName",
        ),
      )?.values,
    ).toMatchObject({
      runnerId,
      runnerResolutionTier: "launchOverride",
      capabilityAgent: "codex",
      runnerSnapshot: {
        id: runnerId,
        capabilityAgent: "codex",
        model: "gpt-5",
        providerKind: "openai",
      },
    });
  });

  it("prepares a scratch supervisor session without sending an empty initial prompt", async () => {
    const res = await POST(launchRequest({ prompt: "" }));
    const frames = parseSseFrames(await res.text());
    const body = (frames.find((f) => f.type === "scratch.launch_result")
      ?.result ?? {}) as {
      runId?: string;
      status?: { dialogStatus?: string };
    };
    const insertedRows = state.inserts.flatMap((call) =>
      Array.isArray(call.values) ? call.values : [call.values],
    ) as Array<Record<string, unknown>>;
    const scratchRunRow = insertedRows.find(
      (row) => row.initialPrompt === "" && row.dialogStatus === "Starting",
    );
    const userMessageRow = insertedRows.find((row) => row.role === "user");

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(body.runId).toBeTruthy();
    expect(body.status?.dialogStatus).toBe("WaitingForUser");
    expect(mocks.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ stepId: "dialog" }),
    );
    expect(mocks.sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
    expect(scratchRunRow).toMatchObject({
      initialPrompt: "",
      lastUserMessageAt: null,
    });
    expect(userMessageRow).toBeUndefined();
    expect(state.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          values: expect.objectContaining({
            dialogStatus: "WaitingForUser",
          }),
        }),
      ]),
    );
  });

  it("treats an empty branch name as a managed branch for a private launch", async () => {
    const res = await POST(
      launchRequest({ branchName: "", visibility: undefined }),
    );
    const frames = parseSseFrames(await res.text());
    const body = (frames.find((f) => f.type === "scratch.launch_result")
      ?.result ?? {}) as { runId?: string };
    const addArgs = mocks.addWorktree.mock.calls[0]?.[0] as
      { branch?: string } | undefined;

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(body.runId).toBeTruthy();
    expect(addArgs?.branch).toBe(`maister/private-scratch/${body.runId}`);
  });

  it("rejects missing Origin on JSON and multipart launch requests with 403 launch_interactive_origin_required", async () => {
    const jsonNoOrigin = new Request("http://x/api/scratch-runs", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(launchPayload()),
    }) as NextRequest;
    const jsonRes = await POST(jsonNoOrigin);

    expect(jsonRes.status).toBe(403);
    expect(await jsonRes.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });

    const formData = new FormData();

    formData.set("payload", JSON.stringify(launchPayload()));
    formData.append("files", new File(["x"], "notes.txt", { type: "text/plain" }));
    const mpNoOrigin = new Request("http://x/api/scratch-runs", {
      method: "POST",
      body: formData,
    }) as NextRequest;
    const mpRes = await POST(mpNoOrigin);

    expect(mpRes.status).toBe(403);
    expect(await mpRes.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });
    expect(mocks.addWorktree).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
  });

  it("launches a multipart scratch run with an uploaded file through capture publication and owned create dispatch", async () => {
    mocks.publishScratchTurnInputCaptureById.mockResolvedValueOnce({
      outcome: "published",
      captureId: "cap-1",
      runId: "run-mp",
      uploaded: [],
    });
    mocks.claimLocalScratchCreate.mockResolvedValueOnce("create-lease-1");
    mocks.prepareOwnedScratchCreate.mockResolvedValueOnce({
      outcome: "prepared",
      sessionId: "supervisor-mp-1",
      continuation: {
        version: 1,
        kind: "initial",
        sourceMessageId: "msg-mp-1",
        payload: {
          stepId: "dialog",
          prompt: "Investigate with upload",
          contentBlocks: [
            { type: "text", text: "Investigate with upload" },
            {
              type: "runtime_object",
              objectId: "44444444-4444-4444-8444-444444444444",
              name: "notes.txt",
              mimeType: "text/plain",
            },
          ],
        },
      },
    });

    const file = new File(["hello"], "notes.txt", { type: "text/plain" });
    const res = await POST(
      multipartLaunchRequest({
        overrides: { prompt: "Investigate with upload" },
        files: [file],
      }),
    );
    const frames = parseSseFrames(await res.text());
    const result = frames.find((f) => f.type === "scratch.launch_result")
      ?.result as { runId?: string; status?: { dialogStatus?: string } } | undefined;

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(result?.runId).toBeTruthy();
    expect(result?.status?.dialogStatus).toBe("WaitingForUser");
    expect(
      frames
        .filter((f) => f.type === "scratch.launch_progress")
        .map((f) => f.stage),
    ).toEqual([
      "precondition",
      "worktree_created",
      "materializing",
      "spawning",
      "session_ready",
    ]);
    expect(insertedRows("scratch_turn_input_captures")).toHaveLength(1);
    expect(insertedRows("scratch_turn_input_items")).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          kind: "uploaded_file",
          fileName: "notes.txt",
          byteSize: 5,
        }),
      ]),
    );
    expect(mocks.publishScratchTurnInputCaptureById).toHaveBeenCalledTimes(1);
    expect(mocks.claimLocalScratchCreate).toHaveBeenCalledTimes(1);
    expect(mocks.prepareOwnedScratchCreate).toHaveBeenCalledWith(
      result?.runId,
      expect.objectContaining({ leaseToken: "create-lease-1" }),
    );
    expect(mocks.sendScratchPromptAndProjectEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: result?.runId,
        sessionId: "supervisor-mp-1",
        prompt: "Investigate with upload",
      }),
    );
  });

  it("rejects multipart upload count limits before worktree side effects", async () => {
    const files = Array.from(
      { length: 11 },
      (_, index) => new File(["x"], `notes-${index}.txt`),
    );
    const res = await POST(multipartLaunchRequest({ files }));
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("PRECONDITION");
    expect(mocks.addWorktree).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
  });

  it("rejects at capacity before worktree, DB, or supervisor side effects", async () => {
    const { MaisterError } = (await import("@/lib/errors")) as {
      MaisterError: typeof RuntimeMaisterError;
    };

    mocks.assertScratchCapacityAvailable.mockRejectedValue(
      new MaisterError("CONFLICT", "scratch run capacity is full"),
    );

    const res = await POST(launchRequest());
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("CONFLICT");
    expect(mocks.addWorktree).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
    expect(state.updates).toHaveLength(0);
  });

  it("rejects an unselected package skill before opening a Scratch session", async () => {
    const res = await POST(launchRequest({ prompt: "@skill:other:review" }));

    expect(await res.json()).toMatchObject({ code: "CONFIG" });
    expect(mocks.addWorktree).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
  });

  it("rejects invalid file attachments before worktree side effects", async () => {
    const res = await POST(
      launchRequest({
        attachments: [
          {
            kind: "file_path",
            value: "../../../../etc/passwd",
          },
        ],
      }),
    );
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("PRECONDITION");
    expect(mocks.addWorktree).not.toHaveBeenCalled();
    expect(mocks.materializeCapabilityProfile).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
  });

  it("removes the worktree when the transactional capacity recheck loses the race", async () => {
    const { MaisterError } = (await import("@/lib/errors")) as {
      MaisterError: typeof RuntimeMaisterError;
    };

    mocks.assertScratchCapacityAvailableInTransaction.mockRejectedValueOnce(
      new MaisterError("CONFLICT", "scratch run capacity is full"),
    );

    // The in-transaction recheck fires AFTER worktree_created → it is an
    // in-stream error frame + compensation, not a pre-stream JSON 409.
    const res = await POST(launchRequest());
    const frames = parseSseFrames(await res.text());

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(frames.find((f) => f.type === "error")).toMatchObject({
      type: "error",
      code: "CONFLICT",
    });
    expect(mocks.addWorktree).toHaveBeenCalledTimes(1);
    expect(mocks.removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({
        projectRepoPath: "/repo/demo",
        force: true,
      }),
    );
    expect(mocks.removeBranch).toHaveBeenCalledWith({
      projectRepoPath: "/repo/demo",
      branch: "maister/demo/scratch/test",
    });
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(state.inserts).toHaveLength(0);
  });

  // ── Phase 6 (FR-F1/F2): streaming-POST launch progress ──────────────────
  it("streams ordered launch-progress SSE frames then a result frame", async () => {
    const res = await POST(launchRequest());

    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const frames = parseSseFrames(await res.text());
    const stages = frames
      .filter((f) => f.type === "scratch.launch_progress")
      .map((f) => f.stage);

    expect(stages).toEqual([
      "precondition",
      "worktree_created",
      "materializing",
      "spawning",
      "session_ready",
    ]);
    expect(frames.find((f) => f.stage === "materializing")?.adapter).toBe(
      "codex",
    );

    const ready = frames.find((f) => f.stage === "session_ready");
    const result = frames.find((f) => f.type === "scratch.launch_result");
    const runId = (result?.result as { runId?: string } | undefined)?.runId;

    expect(runId).toBeTruthy();
    expect(ready).toMatchObject({
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });
    expect(mocks.createSession).toHaveBeenCalledTimes(1);
  });

  it("leaves the scratch dialog retryable when the initial prompt hits transient runner auth", async () => {
    const { MaisterError } = (await import("@/lib/errors")) as {
      MaisterError: typeof RuntimeMaisterError;
    };

    mocks.sendScratchPromptAndProjectEvents.mockRejectedValueOnce(
      new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "ACP prompt failed because adapter authentication is unavailable: API key not valid",
      ),
    );

    const res = await POST(launchRequest());
    const frames = parseSseFrames(await res.text());

    expect(res.headers.get("content-type")).toContain("text/event-stream");
    expect(frames.find((f) => f.stage === "session_ready")).toBeTruthy();
    expect(frames.find((f) => f.type === "error")).toMatchObject({
      type: "error",
      code: "EXECUTOR_UNAVAILABLE",
    });
    expect(state.updates).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          values: expect.objectContaining({
            dialogStatus: "WaitingForUser",
            errorCode: "EXECUTOR_UNAVAILABLE",
            errorMessage: expect.stringContaining("API key not valid"),
          }),
        }),
        expect.objectContaining({
          values: expect.objectContaining({
            status: "Running",
            currentStepId: "dialog",
          }),
        }),
      ]),
    );
    expect(state.updates).not.toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          values: expect.objectContaining({ status: "Crashed" }),
        }),
        expect.objectContaining({
          values: expect.objectContaining({ dialogStatus: "Crashed" }),
        }),
      ]),
    );
  });

  it("surfaces a typed in-stream error frame and compensates when materialization fails after worktree", async () => {
    mocks.materializeCapabilityProfile.mockRejectedValueOnce(
      new Error("materialize failed"),
    );

    const res = await POST(launchRequest());

    expect(res.headers.get("content-type")).toContain("text/event-stream");

    const frames = parseSseFrames(await res.text());

    expect(frames.map((f) => f.stage)).toContain("worktree_created");
    expect(frames.find((f) => f.type === "error")).toMatchObject({
      type: "error",
      code: "INTERNAL",
    });
    expect(mocks.removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ projectRepoPath: "/repo/demo", force: true }),
    );
    expect(mocks.removeBranch).toHaveBeenCalledWith({
      projectRepoPath: "/repo/demo",
      branch: "maister/demo/scratch/test",
    });
    expect(mocks.createSession).not.toHaveBeenCalled();
  });

  it("compensates worktree + branch on client cancel after worktree creation, before spawn", async () => {
    const controller = new AbortController();

    // Abort the launch the instant the worktree is created — the execute path
    // must detect the abort at the next stage boundary and GC, not spawn.
    mocks.addWorktree.mockImplementationOnce(async () => {
      controller.abort();
    });

    // Drain the stream so the background start() loop (and its server-side
    // compensation) completes before we assert.
    const res = await POST(cancelableLaunchRequest(controller));

    await res.text();

    expect(mocks.addWorktree).toHaveBeenCalledTimes(1);
    expect(mocks.materializeCapabilityProfile).not.toHaveBeenCalled();
    expect(mocks.createSession).not.toHaveBeenCalled();
    expect(mocks.removeWorktree).toHaveBeenCalledWith(
      expect.objectContaining({ projectRepoPath: "/repo/demo", force: true }),
    );
    expect(mocks.removeBranch).toHaveBeenCalledWith({
      projectRepoPath: "/repo/demo",
      branch: "maister/demo/scratch/test",
    });
  });

  it("keeps pre-stream precondition rejections as JSON with an HTTP status", async () => {
    mocks.checkSupervisorHealth.mockResolvedValue({
      kind: "unavailable",
      reason: "down",
      message: "no daemon",
    });

    const res = await POST(launchRequest());
    const body = (await res.json()) as { code?: string };

    expect(res.headers.get("content-type")).toContain("application/json");
    expect(res.status).toBe(503);
    expect(body.code).toBe("EXECUTOR_UNAVAILABLE");
    expect(mocks.addWorktree).not.toHaveBeenCalled();
  });
});
