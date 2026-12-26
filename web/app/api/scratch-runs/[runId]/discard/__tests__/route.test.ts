import { NextRequest } from "next/server";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  localPackages as localPackagesTable,
  hitlRequests as hitlRequestsTable,
  projectMembers as projectMembersTable,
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
import { preserveWorktree } from "@/lib/gc/preserve";
import { worktreesRoot } from "@/lib/instance-config";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/service";
import { cleanupLocalPackageAssistantMaterialization } from "@/lib/scratch-runs/local-package-materialization";
import { removeOwnedWorktree } from "@/lib/worktree";
import { stopThenDrop } from "@/lib/workbench-lifecycle/service";

type Row = Record<string, unknown>;
type Tables = {
  hitl_requests: Row[];
  local_packages: Row[];
  project_members: Row[];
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
  execute: () => Promise<{ rows: Row[] }>;
  select: () => ReturnType<typeof selectChain>;
  update: (table: unknown) => ReturnType<typeof updateChain>;
  insert: (table: unknown) => { values: (row: Row) => Promise<void> };
  transaction: <T>(fn: (tx: FakeDb) => Promise<T>) => Promise<T>;
};

const dbState: { tables: Tables; inserted: Row[] } = {
  tables: {
    hitl_requests: [],
    local_packages: [],
    project_members: [],
    runs: [],
    scratch_attachments: [],
    scratch_runs: [],
    scratch_turn_input_bytes: [],
    scratch_turn_input_captures: [],
    scratch_turn_input_items: [],
    users: [],
    workspaces: [],
  },
  // Only the domain-event outbox inserts on this route.
  inserted: [],
};

function tableOf(t: unknown): keyof Tables {
  if (t === localPackagesTable) return "local_packages";
  if (t === hitlRequestsTable) return "hitl_requests";
  if (t === projectMembersTable) return "project_members";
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

// A `where` result is awaitable and, like a Drizzle builder, lockable.
const rowsOf = (table: unknown) => {
  const rows = Promise.resolve(dbState.tables[tableOf(table)]);

  return Object.assign(rows, { for: () => rows });
};

const selectChain = () => ({
  from: (table: unknown) => ({
    where: () => rowsOf(table),
  }),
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
  execute: async () => ({ rows: [] }),
  select: selectChain,
  update: updateChain,
  insert: () => ({
    values: async (row: Row) => {
      dbState.inserted.push(row);
    },
  }),
  transaction: async <T>(fn: (tx: FakeDb) => Promise<T>): Promise<T> => {
    return fn(fakeDb);
  },
};

vi.mock("@/lib/db/client", () => ({
  getDb: () => fakeDb,
}));

vi.mock("@/lib/runs/active-run-session", () => ({
  loadActiveRunSession: vi.fn(async (_db: unknown, runId: string) => {
    const run = dbState.tables.runs.find((row) => row.id === runId);

    return run
      ? {
          id: `logical:${runId}`,
          executionAssignmentId: null,
          sessionName: "default",
          acpSessionId: (run.acpSessionId ?? null) as string | null,
          hostSessionId: (run.hostSessionId ?? null) as string | null,
          runnerSnapshot: null,
          capabilityAgent: null,
          runnerId: null,
          runnerResolutionTier: null,
        }
      : null;
  }),
}));

vi.mock("@/lib/authz", () => ({
  requireActiveSession: vi.fn(async () => ({
    id: "user-1",
    role: "member",
    mustChangePassword: false,
  })),
  requireProjectAction: vi.fn(async () => ({
    user: { id: "user-1", role: "member" },
    role: "member",
  })),
}));

vi.mock("@/lib/instance-config", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/instance-config")>()),
  worktreesRoot: vi.fn(() => "/tmp/maister-worktrees"),
}));

// ADR-166 (strict): the wire client no longer exports a bare `deleteSession`;
// the execution-host module mock routes the bound client's `session.delete` to
// this spy so the wire-level assertions keep their shape.
const { deleteSession } = vi.hoisted(() => ({
  deleteSession: vi.fn(async (_sessionId: string) => undefined),
}));

vi.mock("@/lib/execution-host", async () => {
  const { executionHostModuleMock } =
    await import("@/test-support/execution-host-module-mock");

  return executionHostModuleMock({ deleteSession });
});

vi.mock("@/lib/execution-host/assignments", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-host/assignments")>();

  return {
    ...actual,
    releaseAssignmentForRun: vi.fn(async () => null),
  };
});

vi.mock("@/lib/worktree", () => ({
  removeOwnedWorktree: vi.fn(async () => undefined),
}));

vi.mock("@/lib/gc/preserve", () => ({
  preserveWorktree: vi.fn(async () => ({
    ok: true,
    preservationOutcome: "not_needed",
  })),
}));

vi.mock("@/lib/workbench-lifecycle/service", () => ({
  stopThenDrop: vi.fn(async () => ({
    ok: true,
    runId: "run-discard",
    operation: "drop",
    runStatus: "Abandoned",
    workspaceRemoved: true,
    idempotent: false,
    preservationOutcome: "not_needed",
    archivedBranch: null,
    supervisorStopped: false,
  })),
}));

// Only assertLocalPackageAssistantActor is consumed from the (heavy) service —
// stub it so the route's project-less authz branch is exercised without pulling
// the full scratch-runs service dependency graph into this lightweight test.
vi.mock("@/lib/scratch-runs/service", () => ({
  assertLocalPackageAssistantActor: vi.fn(async () => undefined),
}));

vi.mock("@/lib/scratch-runs/local-package-materialization", () => ({
  cleanupLocalPackageAssistantMaterialization: vi.fn(async () => ({
    released: true,
    capabilityRootRemoved: true,
  })),
}));

function seedScratchRun(
  overrides: Partial<{
    runKind: "flow" | "scratch";
    runStatus: string;
    dialogStatus: string;
    supervisorSessionId: string | null;
    removedAt: Date | null;
    projectId: string | null;
    localPackageId: string | null;
    createdByUserId: string | null;
    visibility: "private" | "project";
    workspace: boolean;
  }> = {},
): string {
  const runId = "run-discard";
  const projectId =
    overrides.projectId === undefined ? "project-1" : overrides.projectId;
  const createdByUserId =
    overrides.createdByUserId === undefined
      ? projectId
        ? "user-1"
        : null
      : overrides.createdByUserId;
  const hasWorkspace = overrides.workspace ?? true;

  if (projectId) {
    dbState.tables.users.push({
      id: "user-1",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    });
    dbState.tables.project_members.push({
      projectId,
      userId: "user-1",
      role: "member",
    });
  }
  dbState.tables.runs.push({
    id: runId,
    runKind: overrides.runKind ?? "scratch",
    projectId,
    localPackageId: overrides.localPackageId ?? null,
    createdByUserId,
    status: overrides.runStatus ?? "Running",
    acpSessionId: "acp-1",
    hostSessionId: overrides.supervisorSessionId ?? null,
    currentStepId: "scratch-dialog",
    endedAt: null,
  });
  if ((overrides.runKind ?? "scratch") === "scratch") {
    dbState.tables.scratch_runs.push({
      runId,
      projectId,
      createdByUserId,
      visibility: overrides.visibility ?? "project",
      dialogStatus: overrides.dialogStatus ?? "Running",
      updatedAt: null,
    });
  }
  if (hasWorkspace) {
    dbState.tables.workspaces.push({
      id: "workspace-1",
      runId,
      projectId,
      parentRepoPath: "/repos/demo",
      branch: "maister/run-discard",
      worktreePath: "/tmp/maister-worktrees/demo/run-discard",
      removedAt: overrides.removedAt ?? null,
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
    new Request(`http://localhost/api/scratch-runs/${runId}/discard`, {
      method: "POST",
      headers: { origin: "http://localhost" },
    }),
  );

  return POST(req, { params: Promise.resolve({ runId }) });
}

beforeEach(() => {
  dbState.tables = {
    hitl_requests: [],
    local_packages: [],
    project_members: [],
    runs: [],
    scratch_attachments: [],
    scratch_runs: [],
    scratch_turn_input_bytes: [],
    scratch_turn_input_captures: [],
    scratch_turn_input_items: [],
    users: [],
    workspaces: [],
  };
  dbState.inserted = [];
  vi.mocked(deleteSession).mockClear();
  vi.mocked(removeOwnedWorktree).mockClear();
  vi.mocked(preserveWorktree).mockReset();
  vi.mocked(preserveWorktree).mockResolvedValue({
    ok: true,
    preservationOutcome: "not_needed",
  });
  vi.mocked(worktreesRoot).mockClear();
  vi.mocked(worktreesRoot).mockReturnValue("/tmp/maister-worktrees");
  vi.mocked(assertLocalPackageAssistantActor).mockClear();
  vi.mocked(assertLocalPackageAssistantActor).mockResolvedValue(undefined);
  vi.mocked(cleanupLocalPackageAssistantMaterialization).mockClear();
  vi.mocked(stopThenDrop).mockClear();
  vi.mocked(stopThenDrop).mockResolvedValue({
    ok: true,
    runId: "run-discard",
    operation: "drop",
    runStatus: "Abandoned",
    workspaceRemoved: true,
    idempotent: false,
    preservationOutcome: "not_needed",
    archivedBranch: null,
    supervisorStopped: false,
  });
});

describe("POST /api/scratch-runs/[runId]/discard", () => {
  it("delegates a project scratch workspace discard to the common lifecycle coordinator", async () => {
    const runId = seedScratchRun();

    const res = await invokePost(runId);
    const body = (await res.json()) as { workspaceRemoved?: boolean };

    expect(res.status).toBe(200);
    expect(stopThenDrop).toHaveBeenCalledWith(runId);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
    expect(preserveWorktree).not.toHaveBeenCalled();
    expect(body.workspaceRemoved).toBe(true);
    expect(dbState.tables.workspaces[0].removedAt).toBeNull();
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Running",
    });
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Running",
      currentStepId: "scratch-dialog",
    });
  });

  it("leaves supervisor lifecycle ownership to the common coordinator", async () => {
    const runId = seedScratchRun({ supervisorSessionId: "sup-live" });

    const res = await invokePost(runId);

    expect(res.status).toBe(200);
    expect(stopThenDrop).toHaveBeenCalledWith(runId);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
  });

  it("surfaces common coordinator failures without mutating the scratch rows", async () => {
    const runId = seedScratchRun({ supervisorSessionId: "sup-gone" });

    vi.mocked(stopThenDrop).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "lifecycle claim lost"),
    );

    const res = await invokePost(runId);

    expect(res.status).toBe(409);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Running");
  });

  it("is idempotent when the workspace was already removed", async () => {
    const removedAt = new Date("2026-05-31T00:00:00.000Z");
    const runId = seedScratchRun({
      runStatus: "Abandoned",
      dialogStatus: "Abandoned",
      removedAt,
    });

    const res = await invokePost(runId);
    const body = (await res.json()) as { workspaceRemoved?: boolean };

    expect(res.status).toBe(200);
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
    expect(body.workspaceRemoved).toBe(false);
    expect(dbState.tables.workspaces[0].removedAt).toBe(removedAt);
  });

  // B6 (C17 c): the discard is a terminal writer — on master it emitted
  // nothing, so a discarded run had no event to read its cause from.
  it("abandons a Crashed project run whose workspace is gone and emits run.abandoned naming the discard", async () => {
    const runId = seedScratchRun({
      runStatus: "Crashed",
      dialogStatus: "Crashed",
      removedAt: new Date("2026-05-31T00:00:00.000Z"),
    });

    const res = await invokePost(runId);

    expect(res.status).toBe(200);
    expect(dbState.tables.runs[0].status).toBe("Abandoned");
    expect(dbState.inserted).toEqual([
      expect.objectContaining({
        kind: "run.abandoned",
        projectId: "project-1",
        runId,
        payload: expect.objectContaining({
          reason: "discard",
          parentRunId: null,
          cause: { code: null, reason: "discard", source: "operator" },
        }),
      }),
    ]);
  });

  it("does not abandon or remove completed scratch runs", async () => {
    const runId = seedScratchRun({
      runStatus: "Done",
      dialogStatus: "Done",
      supervisorSessionId: null,
    });

    const res = await invokePost(runId);
    const body = (await res.json()) as {
      dialogStatus?: string;
      runStatus?: string;
      workspaceRemoved?: boolean;
    };

    expect(res.status).toBe(200);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
    expect(body).toMatchObject({
      dialogStatus: "Done",
      runStatus: "Done",
      workspaceRemoved: false,
    });
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Done");
    expect(dbState.tables.runs[0].status).toBe("Done");
    expect(dbState.tables.workspaces[0].removedAt).toBeNull();
  });

  it("does not mutate project scratch rows when the common coordinator rejects", async () => {
    const runId = seedScratchRun();

    vi.mocked(stopThenDrop).mockRejectedValueOnce(
      new MaisterError("CONFLICT", "preservation failed"),
    );

    const res = await invokePost(runId);

    expect(res.status).toBe(409);
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
    expect(dbState.tables.workspaces[0].removedAt).toBeNull();
    expect(dbState.tables.scratch_runs[0].dialogStatus).toBe("Running");
  });

  it("rejects non-scratch runs with 404 run_unavailable before worktree removal", async () => {
    const runId = seedScratchRun({ runKind: "flow" });

    const res = await invokePost(runId);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    expect(deleteSession).not.toHaveBeenCalled();
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
  });

  it("drops a project-less assistant run via the created-by gate (no worktree)", async () => {
    const runId = seedScratchRun({
      projectId: null,
      localPackageId: "lp-1",
      createdByUserId: "user-1",
      workspace: false,
      supervisorSessionId: "sup-live",
    });

    dbState.tables.local_packages.push({
      id: "lp-1",
      workingDir: "/local-packages/lp-1",
    });

    const res = await invokePost(runId);
    const body = (await res.json()) as {
      dialogStatus?: string;
      supervisorStopped?: boolean;
      workspaceRemoved?: boolean;
    };

    expect(res.status).toBe(200);
    // Authorized by the assistant created-by gate, not requireProjectAction.
    expect(assertLocalPackageAssistantActor).toHaveBeenCalledWith(
      expect.objectContaining({
        createdByUserId: "user-1",
        localPackageId: "lp-1",
        projectId: null,
      }),
      "user-1",
      { requireLock: false },
    );
    expect(deleteSession).toHaveBeenCalledWith("sup-live");
    // A project-less assistant run has no workspace — nothing to remove.
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
    expect(cleanupLocalPackageAssistantMaterialization).toHaveBeenCalledWith({
      workingDir: "/local-packages/lp-1",
      runId,
    });
    expect(body).toMatchObject({
      dialogStatus: "Abandoned",
      supervisorStopped: true,
      workspaceRemoved: false,
    });
    expect(dbState.tables.runs[0].status).toBe("Abandoned");
  });

  // ADR-166 E-EH-11: a fenced `session.delete` means a newer driver generation
  // owns the run — the discard yields (409): no status write, no worktree
  // removal, no materialization cleanup.
  it("a fenced session delete yields with 409 and removes nothing", async () => {
    const runId = seedScratchRun({
      projectId: null,
      localPackageId: "lp-1",
      createdByUserId: "user-1",
      workspace: false,
      supervisorSessionId: "sup-live",
    });

    dbState.tables.local_packages.push({
      id: "lp-1",
      workingDir: "/local-packages/lp-1",
    });
    deleteSession.mockRejectedValueOnce(
      new MaisterError("CONFLICT", "fenced", {
        details: { reason: "assignment_fenced", runId },
      }),
    );

    const res = await invokePost(runId);

    expect(res.status).toBe(409);
    expect(((await res.json()) as { code: string }).code).toBe("CONFLICT");
    expect(dbState.tables.runs[0]).toMatchObject({
      status: "Running",
      endedAt: null,
    });
    expect(dbState.tables.scratch_runs[0]).toMatchObject({
      dialogStatus: "Running",
    });
    expect(removeOwnedWorktree).not.toHaveBeenCalled();
    expect(cleanupLocalPackageAssistantMaterialization).not.toHaveBeenCalled();
  });

  it("rejects a project-less assistant drop by a non-owner before any side-effect", async () => {
    const runId = seedScratchRun({
      projectId: null,
      localPackageId: "lp-1",
      createdByUserId: "someone-else",
      workspace: false,
      supervisorSessionId: "sup-live",
    });

    vi.mocked(assertLocalPackageAssistantActor).mockRejectedValueOnce(
      new MaisterError(
        "UNAUTHORIZED",
        "this assistant run belongs to another user",
      ),
    );

    const res = await invokePost(runId);

    expect(res.status).toBe(403);
    expect(deleteSession).not.toHaveBeenCalled();
    expect(dbState.tables.runs[0].status).toBe("Running");
  });

  it("rejects missing Origin with 403 launch_interactive_origin_required", async () => {
    const runId = seedScratchRun();
    const req = new NextRequest(
      new Request(`http://localhost/api/scratch-runs/${runId}/discard`, {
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
    expect(stopThenDrop).not.toHaveBeenCalled();
  });
});
