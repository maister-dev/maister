import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { requireProjectAction } from "@/lib/authz";
import {
  executionAssignments as executionAssignmentsTable,
  hitlRequests as hitlRequestsTable,
  projectMembers as projectMembersTable,
  runSessions as runSessionsTable,
  runs as runsTable,
  scratchAttachments as scratchAttachmentsTable,
  scratchRuns as scratchRunsTable,
  scratchTurnInputBytes as scratchTurnInputBytesTable,
  scratchTurnInputCaptures as scratchTurnInputCapturesTable,
  scratchTurnInputItems as scratchTurnInputItemsTable,
  users as usersTable,
  workspaces as workspacesTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type Row = Record<string, unknown>;
type Tables = {
  execution_assignments: Row[];
  hitl_requests: Row[];
  project_members: Row[];
  run_sessions: Row[];
  runs: Row[];
  scratch_attachments: Row[];
  scratch_runs: Row[];
  scratch_turn_input_bytes: Row[];
  scratch_turn_input_captures: Row[];
  scratch_turn_input_items: Row[];
  users: Row[];
  workspaces: Row[];
};
type FakeDb = {
  select: () => ReturnType<typeof selectChain>;
  update: (table: unknown) => ReturnType<typeof updateChain>;
  // The stop's row locks (`SELECT … FOR UPDATE`): nothing to lock here.
  execute: () => Promise<{ rows: Row[] }>;
  transaction: <T>(fn: (tx: FakeDb) => Promise<T>) => Promise<T>;
};

const dbState: { tables: Tables } = {
  tables: {
    execution_assignments: [],
    hitl_requests: [],
    project_members: [],
    run_sessions: [],
    runs: [],
    scratch_attachments: [],
    scratch_runs: [],
    scratch_turn_input_bytes: [],
    scratch_turn_input_captures: [],
    scratch_turn_input_items: [],
    users: [],
    workspaces: [],
  },
};

function tableOf(t: unknown): keyof Tables {
  if (t === executionAssignmentsTable) return "execution_assignments";
  if (t === projectMembersTable) return "project_members";
  if (t === runSessionsTable) return "run_sessions";
  if (t === hitlRequestsTable) return "hitl_requests";
  if (t === runsTable) return "runs";
  if (t === scratchAttachmentsTable) return "scratch_attachments";
  if (t === scratchRunsTable) return "scratch_runs";
  if (t === scratchTurnInputBytesTable) return "scratch_turn_input_bytes";
  if (t === scratchTurnInputCapturesTable) return "scratch_turn_input_captures";
  if (t === scratchTurnInputItemsTable) return "scratch_turn_input_items";
  if (t === usersTable) return "users";
  if (t === workspacesTable) return "workspaces";
  throw new Error("unknown table");
}

function selectedRows(table: unknown): Row[] {
  return dbState.tables[tableOf(table)];
}

const selectChain = () => ({
  from: (table: unknown) => {
    const query = {
      then: <TResult1 = Row[], TResult2 = never>(
        onFulfilled?:
          ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
        onRejected?:
          ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ): Promise<TResult1 | TResult2> =>
        Promise.resolve(selectedRows(table)).then(onFulfilled, onRejected),
      orderBy: () => query,
      for: () => query,
      limit: async (count: number) => selectedRows(table).slice(0, count),
    };

    return { where: () => query };
  },
});

const updateChain = (table: unknown) => ({
  set: (vals: Row) => ({
    where: () => {
      const rows = dbState.tables[tableOf(table)];

      for (const row of rows) Object.assign(row, vals);

      return Object.assign(Promise.resolve(), {
        returning: async () => rows.map((row) => ({ id: row.id })),
      });
    },
  }),
});

const fakeDb: FakeDb = {
  select: selectChain,
  update: updateChain,
  execute: async () => ({ rows: [] }),
  transaction: async <T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> =>
    fn(fakeDb),
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/lib/authz", () => {
  const requireProjectAction = vi.fn(
    async (_projectId: string, _action: string) => ({
      user: { id: "user-1", role: "member" },
      role: "member",
    }),
  );

  return {
    requireActiveSession: vi.fn(async () => ({
      id: "user-1",
      role: "member",
      mustChangePassword: false,
    })),
    requireProjectAction,
    requireProjectActionForUser: vi.fn(
      async (_userId: string, projectId: string, action: string) =>
        requireProjectAction(projectId, action),
    ),
  };
});

// ADR-166 (strict): the wire client no longer exports a bare `deleteSession`;
// the execution-host module mock routes the bound client's `session.delete` to
// this spy so the wire-level assertions keep their shape.
const { deleteSession } = vi.hoisted(() => ({
  deleteSession: vi.fn(async (_sessionId: string) => undefined),
}));

vi.mock("@/lib/supervisor-client", () => ({
  checkSupervisorHealth: vi.fn(),
}));

vi.mock("@/lib/execution-host", async () => {
  const { executionHostModuleMock } =
    await import("@/test-support/execution-host-module-mock");

  return executionHostModuleMock({ deleteSession });
});

// The route now delegates to stopScratchWorkbench (scratch-runs/service), which
// statically pulls a wide module graph; stub the modules it imports at eval so
// the unit env can load the real primitive under test (mirrors the scratch
// launch route test).
vi.mock("@/lib/scheduler", () => ({
  assertScratchCapacityAvailable: vi.fn(),
  assertScratchCapacityAvailableInTransaction: vi.fn(),
}));
vi.mock(import("@/lib/instance-config"), async (original) => ({
  ...(await original()),
  runtimeRoot: vi.fn(),
  worktreesRoot: vi.fn(),
}));
vi.mock("@/lib/worktree", () => ({
  addWorktree: vi.fn(),
  branchExists: vi.fn(),
  removeBranch: vi.fn(),
  removeWorktree: vi.fn(),
  resolveBaseCommit: vi.fn(),
}));
vi.mock("@/lib/capabilities/resolver", () => ({
  loadSelectableCapabilities: vi.fn(),
  resolveCapabilityProfile: vi.fn(),
}));
vi.mock("@/lib/capabilities/materialize", () => ({
  materializeCapabilityProfile: vi.fn(),
}));
vi.mock("@/lib/scratch-runs/events", () => ({
  sendScratchPromptAndProjectEvents: vi.fn(),
}));

function seedScratchRun(
  overrides: Partial<{
    runKind: "flow" | "scratch";
    runStatus: string;
    dialogStatus: string;
    hostSessionId: string | null;
    removedAt: Date | null;
  }> = {},
): string {
  const runId = "run-stop";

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
    status: overrides.runStatus ?? "Running",
    acpSessionId: "acp-1",
    currentStepId: "scratch-dialog",
    endedAt: null,
  });
  if ((overrides.runKind ?? "scratch") === "scratch") {
    dbState.tables.scratch_runs.push({
      runId,
      projectId: "project-1",
      createdByUserId: "user-1",
      visibility: "private",
      dialogStatus: overrides.dialogStatus ?? "Running",
      updatedAt: null,
    });
    dbState.tables.run_sessions.push({
      id: "run-session-1",
      runId,
      sessionName: "scratch-dialog",
      acpSessionId: "acp-1",
      hostSessionId: Object.hasOwn(overrides, "hostSessionId")
        ? overrides.hostSessionId
        : "sup-1",
      updatedAt: new Date(),
    });
  }
  dbState.tables.workspaces.push({
    id: "workspace-1",
    runId,
    projectId: "project-1",
    removedAt: overrides.removedAt ?? null,
  });

  return runId;
}

let routeMod: typeof import("../route");

beforeAll(async () => {
  routeMod = await import("../route");
}, 60_000);

async function invokePost(runId: string) {
  const { POST } = routeMod;
  const req = new NextRequest(
    new Request(`http://localhost/api/scratch-runs/${runId}/stop`, {
      method: "POST",
      headers: { origin: "http://localhost" },
    }),
  );

  return POST(req, { params: Promise.resolve({ runId }) });
}

beforeEach(() => {
  dbState.tables = {
    execution_assignments: [],
    hitl_requests: [],
    project_members: [],
    run_sessions: [],
    runs: [],
    scratch_attachments: [],
    scratch_runs: [],
    scratch_turn_input_bytes: [],
    scratch_turn_input_captures: [],
    scratch_turn_input_items: [],
    users: [],
    workspaces: [],
  };
  vi.mocked(deleteSession).mockClear();
  vi.mocked(requireProjectAction).mockClear();
  vi.mocked(requireProjectAction).mockResolvedValue({
    user: {
      id: "user-1",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    role: "member",
  });
});

describe("POST /api/scratch-runs/[runId]/stop", () => {
  it("stops a live supervisor session and moves the scratch run to Review", async () => {
    const runId = seedScratchRun();

    const res = await invokePost(runId);
    const body = (await res.json()) as { supervisorStopped?: boolean };

    expect(res.status).toBe(200);
    expect(deleteSession).toHaveBeenCalledWith("sup-1");
    expect(body.supervisorStopped).toBe(true);
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Review",
    });
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Review",
      currentStepId: null,
    });
    expect(dbState.tables.runs[0].endedAt).toBeInstanceOf(Date);
  });

  it("is idempotent for an already stopped scratch run", async () => {
    const runId = seedScratchRun({
      runStatus: "Review",
      dialogStatus: "Review",
      hostSessionId: null,
    });

    const res = await invokePost(runId);
    const body = (await res.json()) as { supervisorStopped?: boolean };

    expect(res.status).toBe(200);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(body.supervisorStopped).toBe(false);
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Review");
  });

  it("does not resurrect completed scratch runs", async () => {
    const runId = seedScratchRun({
      runStatus: "Done",
      dialogStatus: "Done",
      hostSessionId: null,
    });

    const res = await invokePost(runId);
    const body = (await res.json()) as {
      dialogStatus?: string;
      runStatus?: string;
      supervisorStopped?: boolean;
    };

    expect(res.status).toBe(200);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      dialogStatus: "Done",
      runStatus: "Done",
      supervisorStopped: false,
    });
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Done");
    expect(dbState.tables.runs[0].status).toBe("Done");
    expect(dbState.tables.runs[0].endedAt).toBeNull();
  });

  it("treats a missing supervisor session as already stopped", async () => {
    const runId = seedScratchRun({ hostSessionId: "sup-gone" });

    vi.mocked(deleteSession).mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "unknown session", {
        details: { httpStatus: 404 },
      }),
    );

    const res = await invokePost(runId);
    const body = (await res.json()) as { supervisorStopped?: boolean };

    expect(res.status).toBe(200);
    expect(body.supervisorStopped).toBe(false);
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Review",
    });
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Review",
      currentStepId: null,
    });
  });

  // ADR-166 E-EH-11: a fenced `session.delete` means a newer driver generation
  // owns the run — the stop yields (409) and writes no scratch/run state.
  it("a fenced session delete yields with 409 and writes nothing", async () => {
    const runId = seedScratchRun();

    deleteSession.mockRejectedValueOnce(
      new MaisterError("CONFLICT", "fenced", {
        details: { reason: "assignment_fenced", runId },
      }),
    );

    const res = await invokePost(runId);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("CONFLICT");
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Running",
    });
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Running",
      currentStepId: "scratch-dialog",
      endedAt: null,
    });
  });

  it("rejects non-scratch runs with 404 run_unavailable", async () => {
    const runId = seedScratchRun({ runKind: "flow" });

    const res = await invokePost(runId);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it("enforces project authorization before supervisor side effects", async () => {
    const runId = seedScratchRun();

    vi.mocked(requireProjectAction).mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "not a project member"),
    );

    const res = await invokePost(runId);

    expect(res.status).toBe(403);
    expect(deleteSession).not.toHaveBeenCalled();
  });

  it("rejects missing Origin with 403 launch_interactive_origin_required", async () => {
    const runId = seedScratchRun();
    const req = new NextRequest(
      new Request(`http://localhost/api/scratch-runs/${runId}/stop`, {
        method: "POST",
      }),
    );

    const res = await routeMod.POST(req, {
      params: Promise.resolve({ runId }),
    });

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });
    expect(deleteSession).not.toHaveBeenCalled();
  });
});
