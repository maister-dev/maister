import type { BoundClient } from "@/lib/execution-host/client";

import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  localPackages as localPackagesTable,
  hitlRequests as hitlRequestsTable,
  flowAssistantActions as flowAssistantActionsTable,
  projectMembers as projectMembersTable,
  projects as projectsTable,
  runMessages as runMessagesTable,
  runs as runsTable,
  scratchCapabilityProfiles as scratchCapabilityProfilesTable,
  scratchRuns as scratchRunsTable,
  users as usersTable,
  workspaces as workspacesTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { sendScratchPromptAndProjectEvents } from "@/lib/scratch-runs/events";
import { checkSupervisorHealth, listSessions } from "@/lib/supervisor-client";

// ADR-166 (strict): the wire client no longer exports a bare `createSession`;
// the execution-host module mock still routes the fake's create to this spy.
// `releaseAssignmentForRunSpy` observes the claim rollback after a failed
// create (the module mock's own release is an inert stub).
const { createSession, releaseAssignmentForRunSpy } = vi.hoisted(() => ({
  createSession: vi.fn(async () => ({
    sessionId: "sup-new",
    pid: 123,
    acpSessionId: "acp-new",
  })),
  releaseAssignmentForRunSpy: vi.fn(async () => null),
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

type Row = Record<string, unknown>;
type Tables = {
  runs: Row[];
  scratch_runs: Row[];
  workspaces: Row[];
  projects: Row[];
  project_members: Row[];
  users: Row[];
  scratch_capability_profiles: Row[];
  local_packages: Row[];
  // ADR-182: Recover asks whether messages are still queued from before the
  // crash; none are in these cases.
  run_messages: Row[];
  hitl_requests: Row[];
  flow_assistant_actions: Row[];
};
type FakeDb = {
  execute: (query: unknown) => Promise<{ rows: unknown[] }>;
  select: () => ReturnType<typeof selectChain>;
  update: (table: unknown) => ReturnType<typeof updateChain>;
  transaction: <T>(fn: (tx: FakeDb) => Promise<T>) => Promise<T>;
};

const dbState: { tables: Tables } = {
  tables: {
    runs: [],
    scratch_runs: [],
    workspaces: [],
    projects: [],
    project_members: [],
    users: [],
    scratch_capability_profiles: [],
    local_packages: [],
    run_messages: [],
    hitl_requests: [],
    flow_assistant_actions: [],
  },
};

function tableOf(t: unknown): keyof Tables {
  if (t === runsTable) return "runs";
  if (t === scratchRunsTable) return "scratch_runs";
  if (t === workspacesTable) return "workspaces";
  if (t === projectsTable) return "projects";
  if (t === projectMembersTable) return "project_members";
  if (t === usersTable) return "users";
  if (t === scratchCapabilityProfilesTable) {
    return "scratch_capability_profiles";
  }
  if (t === localPackagesTable) return "local_packages";
  if (t === runMessagesTable) return "run_messages";
  if (t === hitlRequestsTable) return "hitl_requests";
  if (t === flowAssistantActionsTable) return "flow_assistant_actions";
  throw new Error("unknown table");
}

const selectChain = () => ({
  from: (table: unknown) => {
    const rows = async () =>
      dbState.tables[tableOf(table)].map((row) => ({ ...row }));
    const query = {
      for: async () => rows(),
      limit: async () => rows(),
      orderBy: () => query,
      then: <TResult1 = Row[], TResult2 = never>(
        onfulfilled?:
          ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
        onrejected?:
          ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) => rows().then(onfulfilled, onrejected),
    };

    return { where: () => query };
  },
});

// `where` ignores its predicate (every row of the table matches); a status
// CAS therefore "wins" whenever the table is non-empty, and `returning` hands
// the touched rows back the way drizzle does.
const updateChain = (table: unknown) => ({
  set: (vals: Row) => ({
    where: () => {
      const rows = dbState.tables[tableOf(table)];

      for (const row of rows) {
        Object.assign(row, vals);
      }
      const result: Promise<void> & { returning?: () => Promise<Row[]> } =
        Promise.resolve();

      result.returning = async () => rows;

      return result;
    },
  }),
});

const fakeDb: FakeDb = {
  execute: async () => ({ rows: [] }),
  select: selectChain,
  update: updateChain,
  transaction: async <T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> =>
    fn(fakeDb),
};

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
vi.mock("@/lib/execution-host/host-capacity", () => ({
  reserveRunHostCapacity: vi.fn(async () => null),
}));

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

// M42 (ADR-114): the recover route reads runner identity + resume handle from
// the run's active run_sessions row; the fake DB models only `runs`, so derive
// the session from the run fixture (which still carries the runner fields).
vi.mock("@/lib/runs/active-run-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runs/active-run-session")>()),
  loadActiveRunSession: vi.fn(async (_db: unknown, runId: string) => {
    const run = dbState.tables.runs.find((r) => r.id === runId);

    return run
      ? {
          sessionName: "default",
          id: `logical:${runId}`,
          executionAssignmentId: null,
          acpSessionId: (run.acpSessionId ?? null) as string | null,
          hostSessionId: (run.hostSessionId ?? null) as string | null,
          runnerSnapshot: (run.runnerSnapshot ?? null) as never,
          capabilityAgent: (run.capabilityAgent ?? null) as string | null,
          runnerId: (run.runnerId ?? null) as string | null,
          runnerResolutionTier: (run.runnerResolutionTier ?? null) as
            string | null,
        }
      : null;
  }),
}));

// The fixture stores its logical binding on the run. The create ACK below
// updates it; post-create writes must assert the exact acknowledged binding.
vi.mock("@/lib/execution-host/session-binding", () => ({
  assertCurrentSessionBinding: vi.fn(
    async (
      _db: unknown,
      input: {
        runId: string;
        sessionName: string;
        assignmentId: string;
        hostSessionId: string;
        acpSessionId: string;
      },
    ) => {
      const run = dbState.tables.runs.find((r) => r.id === input.runId);

      expect(input.sessionName).toBe("default");
      expect(run).toMatchObject({
        executionAssignmentId: input.assignmentId,
        hostSessionId: input.hostSessionId,
        acpSessionId: input.acpSessionId,
      });
    },
  ),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({
    id: "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  })),
  requireProjectAction: vi.fn(async () => ({
    user: {
      id: "user-1",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    role: "member",
  })),
}));

vi.mock("@/lib/supervisor-client", () => ({
  checkSupervisorHealth: vi.fn(async () => ({
    kind: "ready",
    health: {
      status: "ready",
      version: "test",
      uptimeMs: 1,
      checkedAt: new Date().toISOString(),
      sessions: { live: 0, exited: 0, crashed: 0 },
    },
  })),
  createSession,
  listSessions: vi.fn(async () => []),
}));

// ADR-166: the service talks to the host through the execution-host client;
// route every host-bound call to this suite's supervisor-client mocks so the
// wire-level assertions stay as they are.
vi.mock("@/lib/execution-host", async () => {
  const sup = await import("@/lib/supervisor-client");
  const { executionHostModuleMock } =
    await import("@/test-support/execution-host-module-mock");
  const mock = executionHostModuleMock(sup as never);
  const { scratchOwnedCreateFixture } =
    await import("@/test-support/scratch-owned-create-fixture");

  ownedCreate.fixture ??= scratchOwnedCreateFixture();
  // The driver binding (`executionFor`) composes the mock's bound client with
  // its admin surface until the module mock exports it itself.
  const hosts = {
    ...mock.executionHosts,
    forRun: async (runId: string) => {
      const client = await mock.executionHosts.forRun(runId);

      const acknowledgedClient = {
        ...client,
        createSession: async (payload: unknown) => {
          const result = await client.createSession(payload);
          const run = dbState.tables.runs.find((r) => r.id === runId);

          if (!run) throw new Error("create ACK fixture has no run");
          if (!("acpSessionId" in result))
            throw new Error("create ACK fixture has no ACP handle");
          Object.assign(run, {
            executionAssignmentId: client.assignment.id,
            hostSessionId: result.sessionId,
            acpSessionId: result.acpSessionId,
          });

          return result;
        },
      };

      return {
        ...acknowledgedClient,
        createOwnedSession: (
          ...args: Parameters<BoundClient["createOwnedSession"]>
        ) =>
          ownedCreate.fixture!.create(
            fakeDb as never,
            acknowledgedClient,
            ...args,
          ),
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
        .update(runsTable)
        .set({ executionAssignmentId: assignment.id })
        .where();

      return assignment;
    },
    executionHosts: hosts,
    createExecutionHosts: () => hosts,
    releaseAssignmentForRun: releaseAssignmentForRunSpy,
  };
});

// These route cases use one fixture host and an in-memory DB without
// assignment history. Keep placement at the existing fixture host seam.
vi.mock(import("@/lib/execution-host/resolver"), async (importOriginal) => {
  const actual = await importOriginal();
  const { localHost } = await import("@/lib/execution-host");

  return {
    ...actual,
    resolveRunPlacementHost: (db, _runId, opts) => localHost({ ...opts, db }),
  };
});

// The transcript allocator locks and inserts, which this predicate-blind fake
// cannot model; record the rows instead. Recover persists its own text (A4).
vi.mock("@/lib/scratch-runs/question-facade", () => ({
  scratchQuestionFacade: async () => null,
  prepareScratchQuestionFacade: async () => null,
  issueScratchQuestionFacadeInTx: async () => null,
}));
vi.mock("@/lib/scratch-runs/knowledge-credential", () => ({
  issueScratchKnowledgeFacade: async () => null,
  prepareScratchKnowledgeFacade: async () => null,
  issueScratchKnowledgeFacadeInTx: async () => null,
}));

vi.mock("@/lib/scratch-runs/messages", () => ({
  appendScratchMessage: vi.fn(
    async (
      _tx: unknown,
      input: {
        id?: string;
        runId: string;
        role: string;
        content: string;
        delivery?: string;
      },
    ) => {
      const sequence = dbState.tables.run_messages.length + 1;
      const id = input.id ?? `message-${sequence}`;

      dbState.tables.run_messages.push({
        id,
        runId: input.runId,
        role: input.role,
        content: input.content,
        delivery: input.delivery ?? null,
        sequence,
      });

      return { id, sequence };
    },
  ),
  userScratchMessageDraft: (args: { content: string }) => ({
    role: "user",
    content: args.content,
  }),
}));

vi.mock("@/lib/scratch-runs/events", () => ({
  sendScratchPromptAndProjectEvents: vi.fn(async () => ({
    stopReason: "end_turn",
  })),
  normalizeScratchPrompt: (prompt: string) => prompt,
}));

function emptyTables(): Tables {
  return {
    runs: [],
    scratch_runs: [],
    workspaces: [],
    projects: [],
    project_members: [],
    users: [],
    scratch_capability_profiles: [],
    local_packages: [],
    run_messages: [],
    hitl_requests: [],
    flow_assistant_actions: [],
  };
}

function seedScratchRun(
  overrides: Partial<{
    runKind: "flow" | "scratch";
    runStatus: string;
    acpSessionId: string | null;
    dialogStatus: string;
    supervisorSessionId: string | null;
    removedAt: Date | null;
  }> = {},
): string {
  const runId = "run-recover";

  dbState.tables.users.push({
    id: "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });
  dbState.tables.project_members.push({
    projectId: "project-1",
    userId: "user-1",
    role: "member",
  });
  dbState.tables.runs.push({
    id: runId,
    runKind: overrides.runKind ?? "scratch",
    projectId: "project-1",
    createdByUserId: "user-1",
    runnerId: "claude-runner",
    capabilityAgent: "claude",
    runnerSnapshot: {
      id: "claude-runner",
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet",
      provider: { kind: "anthropic" },
      providerKind: "anthropic",
      permissionPolicy: "default",
    },
    status: overrides.runStatus ?? "Crashed",
    acpSessionId: Object.hasOwn(overrides, "acpSessionId")
      ? overrides.acpSessionId
      : "acp-old",
    hostSessionId: Object.hasOwn(overrides, "supervisorSessionId")
      ? overrides.supervisorSessionId
      : "sup-old",
    currentStepId: null,
  });
  if ((overrides.runKind ?? "scratch") === "scratch") {
    dbState.tables.scratch_runs.push({
      runId,
      projectId: "project-1",
      createdByUserId: "user-1",
      visibility: "private",
      dialogStatus: overrides.dialogStatus ?? "Crashed",
      supervisorSessionId: Object.hasOwn(overrides, "supervisorSessionId")
        ? overrides.supervisorSessionId
        : "sup-old",
      updatedAt: null,
    });
  }
  dbState.tables.workspaces.push({
    id: "workspace-1",
    runId,
    projectId: "project-1",
    branch: "scratch/demo",
    parentRepoPath: "/repos/demo",
    worktreePath: "/worktrees/demo/run-recover",
    removedAt: overrides.removedAt ?? null,
  });
  dbState.tables.projects.push({
    id: "project-1",
    slug: "demo",
  });
  dbState.tables.scratch_capability_profiles.push({
    id: "profile-1",
    runId,
    selectedMcpIds: [],
    materializedPath: "/worktrees/demo/run-recover/.maister/profile.json",
    adapterLaunch: { postArgs: ["--profile"] },
  });

  return runId;
}

// ADR-097: a project-less local-package assistant run — NO workspace row, NO
// project row; its workspace-like view + confineRoot come from the local
// package's working_dir. `created_by_user_id` binds it to the launching user.
function seedAssistantRun(
  overrides: { createdByUserId?: string } = {},
): string {
  const runId = "run-assistant";

  dbState.tables.runs.push({
    id: runId,
    runKind: "scratch",
    projectId: null,
    localPackageId: "lp1",
    createdByUserId: overrides.createdByUserId ?? "user-1",
    runnerId: "claude-runner",
    capabilityAgent: "claude",
    runnerSnapshot: {
      id: "claude-runner",
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet",
      provider: { kind: "anthropic" },
      providerKind: "anthropic",
      permissionPolicy: "default",
    },
    status: "Crashed",
    acpSessionId: "acp-old",
    hostSessionId: "sup-old",
    currentStepId: null,
  });
  dbState.tables.scratch_runs.push({
    runId,
    projectId: null,
    localPackageId: "lp1",
    createdByUserId: overrides.createdByUserId ?? "user-1",
    visibility: "private",
    dialogStatus: "Crashed",
    supervisorSessionId: "sup-old",
    updatedAt: null,
  });
  // Present row ⇒ assertUserHoldsLock sees the live lock (the fake ignores the
  // predicate); loadScratchRecoveryRows reads working_dir + slug from it.
  dbState.tables.users.push({
    id: overrides.createdByUserId ?? "user-1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });
  dbState.tables.local_packages.push({
    id: "lp1",
    slug: "my-package",
    workingDir: "/home/.maister/local/my-package",
    status: "active",
    lockedByUserId: overrides.createdByUserId ?? "user-1",
    lockedBySession: "lock-assistant",
    lockExpiresAt: new Date(Date.now() + 60_000),
  });
  dbState.tables.scratch_capability_profiles.push({
    id: "profile-1",
    runId,
    selectedMcpIds: [],
    materializedPath: "/home/.maister/local/my-package/.maister/profile.json",
    adapterLaunch: { postArgs: ["--profile"] },
  });

  return runId;
}

// Loading the route pulls in a large module graph — ~780 ms on an idle machine.
// Charged lazily to whichever test called invokePost first, that sat inside a
// 5 s test budget and timed out under machine contention. Load it once in a
// hook, where the cost is outside every test budget.
let routeModule: typeof import("../route");

beforeAll(async () => {
  routeModule = await import("../route");
}, 60_000);

async function invokePost(runId: string, body: unknown) {
  const { POST } = routeModule;
  const req = new NextRequest(
    new Request(`http://localhost/api/scratch-runs/${runId}/recover`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        origin: "http://localhost",
      },
      body: JSON.stringify(body),
    }),
  );

  return POST(req, { params: Promise.resolve({ runId }) });
}

beforeEach(() => {
  ownedCreate.fixture?.clear();
  dbState.tables = emptyTables();
  vi.mocked(checkSupervisorHealth).mockClear();
  vi.mocked(checkSupervisorHealth).mockResolvedValue({
    kind: "ready",
    health: {
      status: "ready",
      version: "test",
      uptimeMs: 1,
      checkedAt: new Date().toISOString(),
      sessions: { live: 0, exited: 0, crashed: 0 },
    },
  });
  vi.mocked(createSession).mockClear();
  vi.mocked(createSession).mockResolvedValue({
    sessionId: "sup-new",
    pid: 123,
    acpSessionId: "acp-new",
  });
  vi.mocked(listSessions).mockClear();
  vi.mocked(listSessions).mockResolvedValue([]);
  vi.mocked(sendScratchPromptAndProjectEvents).mockClear();
  // S2.9: the dialog returns to WaitingForUser inside the owned prompt's
  // application (part of sendScratchPromptAndProjectEvents), not in the route.
  vi.mocked(sendScratchPromptAndProjectEvents).mockImplementation(async () => {
    for (const row of dbState.tables.scratch_runs) {
      row.dialogStatus = "WaitingForUser";
    }

    return { stopReason: "end_turn" };
  });
  releaseAssignmentForRunSpy.mockClear();
});

describe("POST /api/scratch-runs/[runId]/recover", () => {
  // Auth-first (review 2026-09-27): an unauthenticated caller with a malformed
  // body learns neither the body schema (422/400) nor whether the run exists.
  it("refuses an unauthenticated caller before parsing the body or reading the run", async () => {
    const { requireActiveSession } = await import("@/lib/authz");

    vi.mocked(requireActiveSession).mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "no session"),
    );
    const res = await invokePost("no-such-run", { prompt: 42 });

    expect(res.status).toBe(401);
    await expect(res.json()).resolves.toMatchObject({
      code: "UNAUTHENTICATED",
    });
  });

  it("authorizes before the full load can refuse with the run's state", async () => {
    const { requireProjectAction } = await import("@/lib/authz");
    const runId = seedScratchRun({ dialogStatus: "Crashed" });

    // A run whose workspace row is gone would refuse PRECONDITION — but only
    // to a caller allowed to operate it.
    dbState.tables.workspaces = [];
    vi.mocked(requireProjectAction).mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "not a member"),
    );
    const res = await invokePost(runId, {});

    expect(res.status).toBe(403);
  });

  it("returns open when the stored supervisor session is still live", async () => {
    const runId = seedScratchRun({ dialogStatus: "WaitingForUser" });

    vi.mocked(listSessions).mockResolvedValueOnce([
      {
        sessionId: "sup-old",
        runId,
        projectSlug: "demo",
        stepId: "scratch-dialog",
        status: "live",
        pid: 123,
        startedAt: new Date().toISOString(),
        monotonicId: 1,
        acpSessionId: "acp-old",
      },
    ]);

    const res = await invokePost(runId, {});
    const body = (await res.json()) as { action?: string };

    expect(res.status).toBe(200);
    expect(body.action).toBe("open");
    expect(createSession).not.toHaveBeenCalled();
    expect(sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
  });

  it("resumes a missing supervisor session from the stored ACP session id", async () => {
    const runId = seedScratchRun();

    const res = await invokePost(runId, { prompt: "continue from here" });
    const body = (await res.json()) as { action?: string };

    expect(res.status).toBe(202);
    expect(body.action).toBe("recover");
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        stepId: "dialog",
        executor: {
          agent: "claude",
          model: "claude-sonnet",
          router: undefined,
        },
        resumeSessionId: "acp-old",
        capabilityProfileObjectId: "f7f4ea9b-598b-4f97-97b5-5ca52d46056e",
        adapterLaunch: { postArgs: ["--profile"] },
        runner: {
          version: 1,
          runnerId: "claude-runner",
          adapter: "claude",
          capabilityAgent: "claude",
          model: "claude-sonnet",
          provider: { kind: "anthropic" },
          permissionPolicy: "default",
        },
      }),
    );
    expect(sendScratchPromptAndProjectEvents).toHaveBeenCalledWith(
      expect.objectContaining({
        runId,
        sessionId: "sup-new",
        stepId: "dialog",
        prompt: "continue from here",
      }),
    );
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Running",
      acpSessionId: "acp-new",
      currentStepId: "dialog",
    });
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "WaitingForUser",
      supervisorSessionId: "sup-old",
    });
    // A4: the operator's Recover text is a transcript row before it is a
    // prompt, so the transcript shows it.
    expect(dbState.tables.run_messages).toEqual([
      expect.objectContaining({
        role: "user",
        content: "continue from here",
        delivery: "prompted",
      }),
    ]);
  });

  // ADR-175 2026-09-26: Recover is a CAS on `Crashed`. Every other status is
  // refused with a token naming why, before any claim, placement or create.
  it.each([
    {
      name: "a budget-Failed run",
      runStatus: "Failed",
      dialogStatus: "Crashed",
      details: { reason: "scratch_not_recoverable", status: "Failed" },
    },
    {
      name: "a host-parked NeedsInputIdle run (answer it instead)",
      runStatus: "NeedsInputIdle",
      dialogStatus: "NeedsInput",
      details: {
        reason: "scratch_not_recoverable",
        status: "NeedsInputIdle",
        next: "respond",
      },
    },
    {
      name: "a Running dialog whose host session is dead",
      runStatus: "Running",
      dialogStatus: "WaitingForUser",
      details: { reason: "scratch_not_recoverable", status: "Running" },
    },
  ])(
    "refuses $name with 409 scratch_not_recoverable and writes nothing",
    async ({ runStatus, dialogStatus, details }) => {
      const runId = seedScratchRun({ runStatus, dialogStatus });

      const res = await invokePost(runId, { prompt: "continue from here" });
      const body = (await res.json()) as {
        code?: string;
        details?: Record<string, unknown>;
      };

      expect(res.status).toBe(409);
      expect(body).toMatchObject({ code: "CONFLICT", details });
      expect(dbState.tables.runs[0].status).toBe(runStatus);
      expect(dbState.tables.scratch_runs[0].dialogStatus).toBe(dialogStatus);
      expect(createSession).not.toHaveBeenCalled();
      expect(sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
      expect(dbState.tables.run_messages).toEqual([]);
    },
  );

  // ADR-166: the claim (CAS + `scratch_recover` mint) commits BEFORE the create;
  // a failed create rolls it back — Running → the observed status, the minted
  // generation released — and the stored supervisor session id is untouched.
  it("rolls the claim back when the session create fails", async () => {
    const runId = seedScratchRun();

    vi.mocked(createSession).mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "supervisor 503"),
    );

    const res = await invokePost(runId, { prompt: "continue from here" });

    expect(res.status).toBe(503);
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Crashed",
      currentStepId: null,
    });
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Crashed",
      supervisorSessionId: "sup-old",
    });
    expect(releaseAssignmentForRunSpy).toHaveBeenCalledWith(
      expect.anything(),
      runId,
      "scratch_recover_rollback",
    );
    expect(sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
  });

  // ADR-166 E-EH-11: a fenced create means a newer generation owns the run —
  // nothing is rolled back or crashed; the route answers 409.
  it("yields without a rollback when the session create is fenced", async () => {
    const runId = seedScratchRun();

    vi.mocked(createSession).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "fenced", {
        details: { reason: "assignment_fenced", runId },
      }),
    );

    const res = await invokePost(runId, { prompt: "continue from here" });

    expect(res.status).toBe(409);
    expect(dbState.tables.runs[0].status).toBe("Running");
    expect(releaseAssignmentForRunSpy).not.toHaveBeenCalled();
    expect(sendScratchPromptAndProjectEvents).not.toHaveBeenCalled();
  });

  // The recovery prompt was issued and awaits its owner's durable
  // application: the recovery is under way, so the answer is 202 — never a 409
  // that reads as a refused recovery — and the run is not crashed.
  it("answers 202 in progress when the recovery prompt awaits its owner's application", async () => {
    const { ScratchPromptContinuationPending } =
      await import("@/lib/scratch-runs/prompt-owner");
    const runId = seedScratchRun();

    vi.mocked(sendScratchPromptAndProjectEvents).mockRejectedValueOnce(
      new ScratchPromptContinuationPending("cmd-recover", new Error("pending")),
    );
    const res = await invokePost(runId, { prompt: "continue from here" });

    expect(res.status).toBe(202);
    await expect(res.json()).resolves.toMatchObject({
      runId,
      action: "recover",
    });
    expect(dbState.tables.runs[0].status).toBe("Running");
  });

  // ADR-167 D5 amendment (2026-09-23): an admission fence timeout after the
  // create succeeded is a yield. The recovered session is live and nothing was
  // admitted, so the run is not crashed. ADR-182 A4 (2026-09-26): the Recover
  // text was persisted before the prompt, so it goes back to the queue for the
  // continuation worker's re-drive and the answer is the accepted state — a
  // 503 would invite the operator to send it twice.
  it("keeps the Recover text as a queued row and answers 202 queued when prompt admission yields", async () => {
    const runId = seedScratchRun();
    const pending = new PromptIncarnationPending({
      runId,
      assignmentId: "assignment-recover",
      hostSessionId: "sup-new",
    });

    vi.mocked(sendScratchPromptAndProjectEvents).mockRejectedValueOnce(pending);

    const res = await invokePost(runId, { prompt: "continue from here" });

    expect(sendScratchPromptAndProjectEvents).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(202);
    expect(await res.json()).toEqual({
      runId,
      action: "recover",
      dialogStatus: "WaitingForUser",
      delivery: "queued",
    });
    expect(dbState.tables.run_messages).toEqual([
      expect.objectContaining({
        runId,
        role: "user",
        content: "continue from here",
        delivery: "queued",
      }),
    ]);
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Running",
      acpSessionId: "acp-new",
      currentStepId: "dialog",
    });
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "WaitingForUser",
      errorCode: "EXECUTOR_UNAVAILABLE",
      errorMessage: pending.message,
    });
    expect(releaseAssignmentForRunSpy).not.toHaveBeenCalled();
  });

  it("requires a prompt for recovery", async () => {
    const runId = seedScratchRun();

    const res = await invokePost(runId, {});

    expect(res.status).toBe(400);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("classifies rows without ACP resume handles as discard-only", async () => {
    const runId = seedScratchRun({ acpSessionId: null });

    const res = await invokePost(runId, { prompt: "continue" });

    expect(res.status).toBe(409);
    expect(createSession).not.toHaveBeenCalled();
  });

  it("rejects non-scratch runs with 404 run_unavailable", async () => {
    const runId = seedScratchRun({ runKind: "flow" });

    const res = await invokePost(runId, { prompt: "continue" });

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("recovers a project-less assistant run from the local package working dir", async () => {
    const runId = seedAssistantRun();

    const res = await invokePost(runId, { prompt: "continue authoring" });
    const body = (await res.json()) as { action?: string };

    expect(res.status).toBe(202);
    expect(body.action).toBe("recover");
    // No workspace/project row exists — the slug, cwd, AND confineRoot are the
    // local package's working_dir (the assistant's sole confinement root).
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        resumeSessionId: "acp-old",
      }),
    );
  });

  it("rejects recovery from a user who did not launch the assistant run", async () => {
    const runId = seedAssistantRun({ createdByUserId: "someone-else" });

    const res = await invokePost(runId, { prompt: "continue authoring" });
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(403);
    expect(body.code).toBe("UNAUTHORIZED");
    expect(createSession).not.toHaveBeenCalled();
  });

  it("rejects missing Origin with 403 launch_interactive_origin_required", async () => {
    const runId = seedScratchRun();
    const req = new NextRequest(
      new Request(`http://localhost/api/scratch-runs/${runId}/recover`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt: "continue" }),
      }),
    );

    const res = await routeModule.POST(req, {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });
    expect(createSession).not.toHaveBeenCalled();
  });

  it("rejects oversized JSON body (>512 KiB) with 413 after authorization and rejects unauthorized oversized bodies with 403", async () => {
    const { requireProjectAction } = await import("@/lib/authz");
    const runId = seedScratchRun();
    const oversized = { prompt: "x".repeat(520 * 1024) };

    vi.mocked(requireProjectAction).mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "not a member"),
    );
    const unauthRes = await invokePost(runId, oversized);

    expect(unauthRes.status).toBe(403);

    const overRes = await invokePost(runId, oversized);

    expect(overRes.status).toBe(413);
    expect(await overRes.json()).toMatchObject({
      code: "CONFIG",
      details: { reason: "json_body_too_large" },
    });
    expect(createSession).not.toHaveBeenCalled();
  });
});
