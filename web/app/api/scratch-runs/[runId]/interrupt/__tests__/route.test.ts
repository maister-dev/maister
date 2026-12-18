import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { requireProjectActionForUser } from "@/lib/authz";
import {
  projectMembers as projectMembersTable,
  runSessions as runSessionsTable,
  runs as runsTable,
  scratchRuns as scratchRunsTable,
  users as usersTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type Row = Record<string, unknown>;
type Tables = {
  project_members: Row[];
  run_sessions: Row[];
  runs: Row[];
  scratch_runs: Row[];
  users: Row[];
};

const dbState: { tables: Tables } = {
  tables: {
    project_members: [],
    run_sessions: [],
    runs: [],
    scratch_runs: [],
    users: [],
  },
};

function tableOf(t: unknown): keyof Tables {
  if (t === projectMembersTable) return "project_members";
  if (t === runSessionsTable) return "run_sessions";
  if (t === runsTable) return "runs";
  if (t === scratchRunsTable) return "scratch_runs";
  if (t === usersTable) return "users";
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
      limit: async (count: number) => selectedRows(table).slice(0, count),
    };

    return { where: () => query };
  },
});

const fakeDb = { select: selectChain };

vi.mock("@/lib/db/client", () => ({ getDb: () => fakeDb }));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({
    id: "user-1",
    role: "member",
    mustChangePassword: false,
  })),
  requireProjectActionForUser: vi.fn(async () => ({
    user: { id: "user-1", role: "member" },
    role: "member",
  })),
}));

// ADR-166 (strict): the wire client no longer exports a bare `cancelPrompt`;
// the execution-host module mock routes the bound client's `session.cancel` to
// this spy so the wire-level assertions keep their shape.
const { cancelPrompt } = vi.hoisted(() => ({
  cancelPrompt: vi.fn(async (_sessionId: string) => ({ cancelled: true })),
}));

vi.mock("@/lib/supervisor-client", () => ({
  checkSupervisorHealth: vi.fn(),
}));

vi.mock("@/lib/execution-host", async () => {
  const { executionHostModuleMock } =
    await import("@/test-support/execution-host-module-mock");

  return executionHostModuleMock({ cancelPrompt });
});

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
    dialogStatus: string;
    hostSessionId: string | null;
  }> = {},
): string {
  const runId = "run-interrupt";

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
    status: "Running",
  });
  if ((overrides.runKind ?? "scratch") === "scratch") {
    dbState.tables.scratch_runs.push({
      runId,
      projectId: "project-1",
      createdByUserId: "user-1",
      visibility: "private",
      dialogStatus: overrides.dialogStatus ?? "Running",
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

  return runId;
}

let routeMod: typeof import("../route");

beforeAll(async () => {
  routeMod = await import("../route");
}, 60_000);

async function invokePost(runId: string) {
  const { POST } = routeMod;
  const req = new NextRequest(
    new Request(`http://localhost/api/scratch-runs/${runId}/interrupt`, {
      method: "POST",
      headers: { origin: "http://localhost" },
    }),
  );

  return POST(req, { params: Promise.resolve({ runId }) });
}

beforeEach(() => {
  dbState.tables = {
    project_members: [],
    run_sessions: [],
    runs: [],
    scratch_runs: [],
    users: [],
  };
  vi.mocked(cancelPrompt).mockClear();
  vi.mocked(cancelPrompt).mockResolvedValue({ cancelled: true });
  vi.mocked(requireProjectActionForUser).mockClear();
  vi.mocked(requireProjectActionForUser).mockResolvedValue({
    user: {
      id: "user-1",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
    role: "member",
  });
});

describe("POST /api/scratch-runs/[runId]/interrupt", () => {
  it("cancels the live turn without mutating the dialog status", async () => {
    const runId = seedScratchRun();

    const res = await invokePost(runId);
    const body = (await res.json()) as {
      cancelled?: boolean;
      dialogStatus?: string;
    };

    expect(res.status).toBe(200);
    expect(cancelPrompt).toHaveBeenCalledWith("sup-1");
    expect(body).toMatchObject({ cancelled: true, dialogStatus: "Running" });
  });

  it("is a no-op for a terminal run", async () => {
    const runId = seedScratchRun({
      dialogStatus: "Done",
      hostSessionId: null,
    });

    const res = await invokePost(runId);
    const body = (await res.json()) as { cancelled?: boolean };

    expect(res.status).toBe(200);
    expect(cancelPrompt).not.toHaveBeenCalled();
    expect(body.cancelled).toBe(false);
  });

  it("rejects non-scratch runs with 404 run_unavailable", async () => {
    const runId = seedScratchRun({ runKind: "flow" });

    const res = await invokePost(runId);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    expect(cancelPrompt).not.toHaveBeenCalled();
  });

  it("enforces project authorization before any supervisor call", async () => {
    const runId = seedScratchRun();

    vi.mocked(requireProjectActionForUser).mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "not a project member"),
    );

    const res = await invokePost(runId);

    expect(res.status).toBe(403);
    expect(cancelPrompt).not.toHaveBeenCalled();
  });

  it("rejects missing Origin with 403 launch_interactive_origin_required", async () => {
    const runId = seedScratchRun();
    const req = new NextRequest(
      new Request(`http://localhost/api/scratch-runs/${runId}/interrupt`, {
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
    expect(cancelPrompt).not.toHaveBeenCalled();
  });
});
