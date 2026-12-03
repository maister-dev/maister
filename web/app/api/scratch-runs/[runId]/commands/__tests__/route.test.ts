import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import {
  projectMembers as projectMembersTable,
  runs as runsTable,
  scratchRuns as scratchRunsTable,
  users as usersTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors-core";

const mocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(),
  requireProjectAction: vi.fn(),
  readScratchAvailableCommands: vi.fn(),
}));

type Row = Record<string, unknown>;
type Tables = {
  runs: Row[];
  scratch_runs: Row[];
  project_members: Row[];
  users: Row[];
};

const state: { tables: Tables } = {
  tables: {
    runs: [],
    scratch_runs: [],
    project_members: [],
    users: [],
  },
};

function tableOf(table: unknown): keyof Tables {
  if (table === runsTable) return "runs";
  if (table === scratchRunsTable) return "scratch_runs";
  if (table === projectMembersTable) return "project_members";
  if (table === usersTable) return "users";
  throw new Error("unknown table");
}

const fakeDb = {
  select: () => ({
    from: (table: unknown) => ({
      where: async () => state.tables[tableOf(table)],
    }),
  }),
};

vi.mock("@/lib/authz", () => ({
  requireActiveSession: mocks.requireActiveSession,
  requireProjectAction: mocks.requireProjectAction,
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => fakeDb }));
vi.mock("@/lib/scratch-runs/available-commands", () => ({
  readScratchAvailableCommands: mocks.readScratchAvailableCommands,
}));

const ctx = { params: Promise.resolve({ runId: "run-1" }) };

let GET: typeof import("../route").GET;

beforeAll(async () => {
  ({ GET } = await import("../route"));
}, 60_000);

function req(): Request {
  return new Request("http://localhost/api/scratch-runs/run-1/commands");
}

beforeEach(() => {
  vi.clearAllMocks();
  state.tables = {
    runs: [
      {
        id: "run-1",
        projectId: "proj-1",
        runKind: "scratch",
        createdByUserId: "u1",
      },
    ],
    scratch_runs: [
      {
        runId: "run-1",
        projectId: "proj-1",
        createdByUserId: "u1",
        visibility: "private",
      },
    ],
    project_members: [{ projectId: "proj-1", userId: "u1", role: "viewer" }],
    users: [
      {
        id: "u1",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
    ],
  };
  mocks.requireActiveSession.mockResolvedValue({
    id: "u1",
    role: "member",
    accountStatus: "active",
    mustChangePassword: false,
  });
  mocks.requireProjectAction.mockResolvedValue({
    user: { id: "u1", role: "member" },
    role: "viewer",
  });
  mocks.readScratchAvailableCommands.mockResolvedValue([
    { name: "$aif-plan", description: "Plan", hint: "<x>" },
  ]);
});

describe("GET /api/scratch-runs/[runId]/commands (FR-A2)", () => {
  it("returns the availableCommands snapshot for a scratch run (viewer gate)", async () => {
    const res = await GET(req(), ctx);

    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      commands: [{ name: "$aif-plan", description: "Plan", hint: "<x>" }],
    });
    expect(mocks.requireProjectAction).toHaveBeenCalledWith(
      "proj-1",
      "readScratchRun",
    );
  });

  it("404 run_unavailable when the run does not exist", async () => {
    state.tables.runs = [];
    state.tables.scratch_runs = [];

    const res = await GET(req(), ctx);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
    expect(mocks.readScratchAvailableCommands).not.toHaveBeenCalled();
  });

  it("404 run_unavailable when the run is not a scratch run", async () => {
    state.tables.runs = [
      {
        id: "run-1",
        projectId: "proj-1",
        runKind: "flow",
        createdByUserId: "u1",
      },
    ];
    state.tables.scratch_runs = [];

    const res = await GET(req(), ctx);

    expect(res.status).toBe(404);
    expect(await res.json()).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "run_unavailable" },
    });
  });

  it("403 when project access is denied (demoted private author)", async () => {
    mocks.requireProjectAction.mockRejectedValue(
      new MaisterError("UNAUTHORIZED", "no access"),
    );

    expect((await GET(req(), ctx)).status).toBe(403);
  });
});
