import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

import { requireActiveSession, requireProjectAction } from "@/lib/authz";
import {
  hitlRequests as hitlRequestsTable,
  projectMembers as projectMembersTable,
  projects as projectsTable,
  runs as runsTable,
  scratchAttachments as scratchAttachmentsTable,
  scratchCapabilityProfiles as scratchCapabilityProfilesTable,
  scratchMessages as scratchMessagesTable,
  scratchRuns as scratchRunsTable,
  users as usersTable,
  workspaces as workspacesTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";

type Row = Record<string, unknown>;
type Tables = {
  hitl_requests: Row[];
  project_members: Row[];
  projects: Row[];
  runs: Row[];
  scratch_attachments: Row[];
  scratch_capability_profiles: Row[];
  scratch_messages: Row[];
  scratch_runs: Row[];
  users: Row[];
  workspaces: Row[];
};

const dbState: { tables: Tables } = {
  tables: {
    hitl_requests: [],
    project_members: [],
    projects: [],
    runs: [],
    scratch_attachments: [],
    scratch_capability_profiles: [],
    scratch_messages: [],
    scratch_runs: [],
    users: [],
    workspaces: [],
  },
};

function tableOf(table: unknown): keyof Tables {
  if (table === hitlRequestsTable) return "hitl_requests";
  if (table === projectMembersTable) return "project_members";
  if (table === projectsTable) return "projects";
  if (table === runsTable) return "runs";
  if (table === scratchAttachmentsTable) return "scratch_attachments";
  if (table === scratchCapabilityProfilesTable) {
    return "scratch_capability_profiles";
  }
  if (table === scratchMessagesTable) return "scratch_messages";
  if (table === scratchRunsTable) return "scratch_runs";
  if (table === usersTable) return "users";
  if (table === workspacesTable) return "workspaces";
  throw new Error("unknown table");
}

const dbOperations = {
  execute: vi.fn(async () => ({ rows: [] })),
  select: () => ({
    from: (table: unknown) => ({
      where: () => {
        const rows = dbState.tables[tableOf(table)];

        return Object.assign(Promise.resolve(rows), {
          limit: (count: number) => Promise.resolve(rows.slice(0, count)),
          orderBy: () =>
            Object.assign(Promise.resolve(rows), {
              limit: (count: number) => Promise.resolve(rows.slice(0, count)),
            }),
        });
      },
    }),
  }),
  update: (table: unknown) => ({
    set: (values: Row) => ({
      where: async () => {
        for (const row of dbState.tables[tableOf(table)]) {
          Object.assign(row, values);
        }
      },
    }),
  }),
};

vi.mock("@/lib/brain/knowledge-run-disclosure", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/brain/knowledge-run-disclosure")
  >()),
  assertRunKnowledgeDisclosure: vi.fn(async () => undefined),
}));
vi.mock("@/lib/db/client", () => ({
  getDb: () => ({
    ...dbOperations,
    transaction: async <T>(
      run: (tx: typeof dbOperations) => Promise<T>,
    ): Promise<T> => run(dbOperations),
  }),
}));

// M42 (ADR-114): the routes read runner identity + resume handle from the run's
// active run_sessions row; the fake DB models only `runs`, so derive the session
// from the run fixture (which still carries the runner fields).
vi.mock("@/lib/runs/active-run-session", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/runs/active-run-session")>()),
  loadActiveRunSession: vi.fn(async (_db: unknown, runId: string) => {
    const run = dbState.tables.runs.find((r) => r.id === runId);

    return run
      ? {
          sessionName: "default",
          acpSessionId: (run.acpSessionId ?? null) as string | null,
          runnerSnapshot: (run.runnerSnapshot ?? null) as never,
          capabilityAgent: (run.capabilityAgent ?? null) as string | null,
          runnerId: (run.runnerId ?? null) as string | null,
          runnerResolutionTier: (run.runnerResolutionTier ?? null) as
            string | null,
        }
      : null;
  }),
  persistRunSessionAcpSessionId: vi.fn(
    async (_db: unknown, runId: string, _name: string, acp: string) => {
      const run = dbState.tables.runs.find((r) => r.id === runId);

      if (run) run.acpSessionId = acp;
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

let routeMod: typeof import("../route");

beforeAll(async () => {
  routeMod = await import("../route");
}, 60_000);

function seedScratchRun(): string {
  const runId = "scratch-get-run";

  dbState.tables.users = [
    {
      id: "user-1",
      name: "Alice Author",
      email: "alice@example.test",
      role: "member",
      accountStatus: "active",
      mustChangePassword: false,
    },
  ];
  dbState.tables.project_members = [
    { projectId: "project-1", userId: "user-1", role: "member" },
  ];
  dbState.tables.projects = [{ id: "project-1", slug: "demo" }];
  dbState.tables.runs = [
    {
      id: runId,
      projectId: "project-1",
      createdByUserId: "user-1",
      runnerId: "runner-claude",
      runnerResolutionTier: "projectDefault",
      capabilityAgent: "claude",
      runnerSnapshot: {
        id: "runner-claude",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "sonnet",
        providerKind: "anthropic",
        permissionPolicy: "default",
      },
      runKind: "scratch",
      status: "Running",
      acpSessionId: "acp-secret",
      currentStepId: "scratch-dialog",
      startedAt: new Date("2026-05-31T12:00:00.000Z"),
      endedAt: null,
    },
  ];
  dbState.tables.scratch_runs = [
    {
      runId,
      projectId: "project-1",
      createdByUserId: "user-1",
      visibility: "private",
      visibilityChangedAt: null,
      visibilityChangedBy: null,
      name: "Scratch",
      planMode: true,
      linkedTaskId: null,
      linkedIssueUrl: null,
      baseBranch: "main",
      baseCommit: "abc1234",
      targetBranch: "main",
      dialogStatus: "Running",
      supervisorSessionId: "supervisor-secret",
      errorCode: null,
      errorMessage: null,
      lastUserMessageAt: null,
      lastAgentMessageAt: null,
    },
  ];
  dbState.tables.workspaces = [
    {
      id: "workspace-1",
      runId,
      branch: "scratch/demo",
      worktreePath: "/tmp/scratch/demo",
      parentRepoPath: "/repo/demo",
      removedAt: null,
    },
  ];
  dbState.tables.scratch_capability_profiles = [
    {
      runId,
      profileDigest: "digest",
      materializedPath: "/tmp/scratch/demo/.maister/capabilities/run",
      selectedMcpIds: ["filesystem"],
      selectedSkillIds: ["aif-fix"],
      selectedRuleIds: ["project-rules"],
      restrictions: { selectedRestrictionIds: [] },
      adapterLaunch: {
        env: {
          MAISTER_CAPABILITY_PROFILE_PATH: "/tmp/profile.json",
        },
      },
      downgradeNotes: null,
    },
  ];
  dbState.tables.hitl_requests = [
    {
      id: "hitl-1",
      runId,
      kind: "permission",
      prompt: "Approve?",
      schema: {
        requestId: "request-secret",
        supervisorSessionId: "supervisor-secret",
        options: [{ optionId: "allow", label: "Allow" }],
      },
      respondedAt: null,
    },
  ];
  dbState.tables.scratch_messages = [
    {
      id: "message-1",
      runId,
      sequence: 1,
      role: "user",
      content: "also X",
      supervisorEventId: null,
      createdAt: new Date("2026-09-26T10:00:00.000Z"),
      delivery: "steered",
      steerCommandId: "steer-command-1",
      promptDispatchKey: null,
      nodeAttemptId: null,
    },
  ];
  dbState.tables.scratch_attachments = [
    {
      id: "attachment-1",
      runId,
      messageId: "message-1",
      kind: "uploaded_file",
      label: "notes.txt",
      value: ".maister/demo/runs/scratch-get-run/uploads/launch/notes.txt",
      fileName: "notes.txt",
      mimeType: "text/plain",
      byteSize: 5,
      sha256: "a".repeat(64),
      storagePath:
        "/runtime/.maister/demo/runs/scratch-get-run/uploads/launch/notes.txt",
      createdAt: new Date("2026-05-31T12:01:00.000Z"),
    },
  ];

  return runId;
}

describe("GET /api/scratch-runs/[runId]", () => {
  it.each([
    "messageLimit=0",
    "messageLimit=101",
    "messageLimit=1.5",
    "messageLimit=01",
    "messageLimit=1&messageLimit=2",
    "beforeSequence=0",
    "afterSequence=0",
    "messageLimit=1&beforeSequence=-1",
    "messageLimit=1&beforeSequence=2147483648",
    "messageLimit=1&beforeSequence=0&afterSequence=1",
    "messageLimit=1&afterSequence=",
    "messageLimit=1&afterSequence=1&afterSequence=1",
  ])("rejects invalid message pagination (%s)", async (query) => {
    const runId = seedScratchRun();
    const { GET } = await import("../route");
    const response = await GET(
      new Request(`http://localhost/${runId}?${query}`),
      {
        params: Promise.resolve({ runId }),
      },
    );

    expect(response.status).toBe(400);
    expect((await response.json()).code).toBe("CONFIG");
  });

  it("checks scratch read authority before revealing pagination errors", async () => {
    const runId = seedScratchRun();
    const { GET } = await import("../route");

    vi.mocked(requireProjectAction).mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "denied"),
    );
    const response = await GET(
      new Request(`http://localhost/${runId}?messageLimit=-1`),
      {
        params: Promise.resolve({ runId }),
      },
    );

    expect(response.status).toBe(403);
  });

  it("does not expose internal ACP or supervisor session handles", async () => {
    const runId = seedScratchRun();

    const res = await routeMod.GET(new Request(`http://localhost/${runId}`), {
      params: Promise.resolve({ runId }),
    });
    const body = (await res.json()) as {
      capabilityProfile: Record<string, unknown>;
      pendingHitl: { schema: Record<string, unknown> };
      run: Record<string, unknown>;
      scratch: Record<string, unknown>;
      workspace: Record<string, unknown>;
      attachments: Array<Record<string, unknown>>;
      messages: Array<Record<string, unknown>>;
    };

    expect(res.status).toBe(200);
    expect(body.run).not.toHaveProperty("acpSessionId");
    expect(body.run).not.toHaveProperty("executorId");
    expect(body.run).toMatchObject({
      projectSlug: "demo",
      isOwn: true,
      authorName: "Alice Author",
      authorInitials: "AA",
      runnerId: "runner-claude",
      runnerResolutionTier: "projectDefault",
      capabilityAgent: "claude",
      runnerSnapshot: {
        id: "runner-claude",
        adapter: "claude",
        capabilityAgent: "claude",
        model: "sonnet",
        providerKind: "anthropic",
        permissionPolicy: "default",
      },
    });
    expect(body.scratch).not.toHaveProperty("supervisorSessionId");
    expect(body.scratch).toMatchObject({
      visibility: "private",
      visibilityChangedAt: null,
      visibilityChangedBy: null,
    });
    expect(body).toMatchObject({
      workspace: {
        id: "workspace-1",
        branch: "scratch/demo",
        removedAt: null,
      },
      capabilityProfile: {
        profileDigest: "digest",
        selectedMcpIds: ["filesystem"],
        selectedSkillIds: ["aif-fix"],
        selectedRuleIds: ["project-rules"],
      },
      pendingHitl: {
        schema: {
          options: [{ optionId: "allow", label: "Allow" }],
        },
      },
    });
    expect(body.workspace).not.toHaveProperty("worktreePath");
    expect(body.workspace).not.toHaveProperty("parentRepoPath");
    expect(body.capabilityProfile).not.toHaveProperty("materializedPath");
    expect(body.capabilityProfile).not.toHaveProperty("adapterLaunch");
    expect(body.pendingHitl.schema).not.toHaveProperty("requestId");
    expect(body.pendingHitl.schema).not.toHaveProperty("supervisorSessionId");
    expect(body.attachments[0]).toMatchObject({
      kind: "uploaded_file",
      artifactRef:
        ".maister/demo/runs/scratch-get-run/uploads/launch/notes.txt",
    });
    expect(body.attachments[0]).not.toHaveProperty("storagePath");
    // ADR-182: the steer's ledger command id stays on the server.
    expect(body.messages).toEqual([
      {
        id: "message-1",
        runId,
        sequence: 1,
        role: "user",
        content: "also X",
        supervisorEventId: null,
        createdAt: "2026-09-26T10:00:00.000Z",
        delivery: "steered",
        injectedMemory: null,
      },
    ]);
  });

  it("trims whitespace-only author name before computing authorName and authorInitials", async () => {
    const runId = seedScratchRun();

    dbState.tables.users[0]!.name = "   ";
    dbState.tables.users[0]!.email = "  bob.smith@example.test  ";
    dbState.tables.scratch_runs[0]!.errorMessage =
      "raw internal stack /etc/passwd";

    const res = await routeMod.GET(new Request(`http://localhost/${runId}`), {
      params: Promise.resolve({ runId }),
    });
    const body = (await res.json()) as {
      run: { authorName: string | null; authorInitials: string | null };
      scratch: { errorMessage: string | null };
    };

    expect(res.status).toBe(200);
    expect(body.run.authorName).toBe("bob.smith@example.test");
    expect(body.run.authorInitials).toBe("BS");
    expect(body.scratch.errorMessage).toBeNull();
  });
});

describe("PATCH /api/scratch-runs/[runId]", () => {
  beforeEach(() => {
    vi.mocked(requireActiveSession).mockClear();
    vi.mocked(requireProjectAction).mockClear();
  });

  function seedScratchForRename(name = "Old name"): string {
    const runId = "scratch-patch-run";

    dbState.tables.users = [
      {
        id: "user-1",
        name: "Alice Author",
        email: "alice@example.test",
        role: "member",
        accountStatus: "active",
        mustChangePassword: false,
      },
    ];
    dbState.tables.project_members = [
      { projectId: "project-1", userId: "user-1", role: "member" },
    ];
    dbState.tables.runs = [
      {
        id: runId,
        projectId: "project-1",
        createdByUserId: "user-1",
        runKind: "scratch",
        status: "Running",
      },
    ];
    dbState.tables.scratch_runs = [
      {
        runId,
        projectId: "project-1",
        createdByUserId: "user-1",
        visibility: "private",
        name,
        dialogStatus: "Running",
      },
    ];

    return runId;
  }

  async function patch(
    runId: string,
    body: unknown,
  ): Promise<{
    status: number;
    json: {
      ok?: boolean;
      name?: string;
      code?: string;
      details?: Record<string, unknown>;
    };
  }> {
    const res = await routeMod.PATCH(
      new Request(`http://localhost/${runId}`, {
        method: "PATCH",
        headers: {
          "content-type": "application/json",
          origin: "http://localhost",
        },
        body: JSON.stringify(body),
      }),
      { params: Promise.resolve({ runId }) },
    );

    return { status: res.status, json: await res.json() };
  }

  it("renames a scratch run, persists the trimmed name, and gates on the project action", async () => {
    const runId = seedScratchForRename("Old");

    const res = await patch(runId, { name: "  New name  " });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, name: "New name" });
    expect(dbState.tables.scratch_runs[0].name).toBe("New name");
    expect(vi.mocked(requireProjectAction)).toHaveBeenCalledWith(
      "project-1",
      "renameScratchRun",
    );
  });

  it("ignores unknown body properties and renames on the trimmed name", async () => {
    const runId = seedScratchForRename("Old");

    const res = await patch(runId, { name: "  Kept  ", bogus: "x", id: 7 });

    expect(res.status).toBe(200);
    expect(res.json).toEqual({ ok: true, name: "Kept" });
    expect(dbState.tables.scratch_runs[0].name).toBe("Kept");
  });

  it("rejects an empty (whitespace-only) name with CONFIG 400 and does not write", async () => {
    const runId = seedScratchForRename("Old");

    const res = await patch(runId, { name: "   " });

    expect(res.status).toBe(400);
    expect(res.json.code).toBe("CONFIG");
    expect(dbState.tables.scratch_runs[0].name).toBe("Old");
  });

  it("rejects a name longer than 200 characters with CONFIG 400", async () => {
    const runId = seedScratchForRename("Old");

    const res = await patch(runId, { name: "x".repeat(201) });

    expect(res.status).toBe(400);
    expect(res.json.code).toBe("CONFIG");
    expect(dbState.tables.scratch_runs[0].name).toBe("Old");
  });

  it("rejects a missing name field with CONFIG 400", async () => {
    const runId = seedScratchForRename("Old");

    const res = await patch(runId, {});

    expect(res.status).toBe(400);
    expect(res.json.code).toBe("CONFIG");
  });

  it("returns PRECONDITION 404 run_unavailable for a non-scratch run", async () => {
    const runId = "flow-run";

    dbState.tables.runs = [
      { id: runId, projectId: "project-1", runKind: "flow", status: "Running" },
    ];
    dbState.tables.scratch_runs = [];

    const res = await patch(runId, { name: "Nope" });

    expect(res.status).toBe(404);
    expect(res.json.code).toBe("PRECONDITION");
    expect(res.json.details).toEqual({ reason: "run_unavailable" });
  });

  it("returns PRECONDITION 404 run_unavailable for a missing run", async () => {
    dbState.tables.runs = [];
    dbState.tables.scratch_runs = [];

    const res = await patch("ghost", { name: "Nope" });

    expect(res.status).toBe(404);
    expect(res.json.code).toBe("PRECONDITION");
    expect(res.json.details).toEqual({ reason: "run_unavailable" });
  });

  it("returns UNAUTHORIZED 403 for a viewer and does not write", async () => {
    const runId = seedScratchForRename("Old");

    vi.mocked(requireProjectAction).mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "denied"),
    );

    const res = await patch(runId, { name: "New" });

    expect(res.status).toBe(403);
    expect(res.json.code).toBe("UNAUTHORIZED");
    expect(dbState.tables.scratch_runs[0].name).toBe("Old");
  });

  it("returns UNAUTHENTICATED 401 with no session", async () => {
    const runId = seedScratchForRename("Old");

    vi.mocked(requireActiveSession).mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "sign in"),
    );

    const res = await patch(runId, { name: "New" });

    expect(res.status).toBe(401);
    expect(res.json.code).toBe("UNAUTHENTICATED");
  });

  it("rejects missing Origin with 403 launch_interactive_origin_required", async () => {
    const runId = seedScratchForRename("Old");

    const res = await routeMod.PATCH(
      new Request(`http://localhost/${runId}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "New" }),
      }),
      { params: Promise.resolve({ runId }) },
    );

    expect(res.status).toBe(403);
    expect(await res.json()).toMatchObject({
      code: "UNAUTHORIZED",
      details: { reason: "launch_interactive_origin_required" },
    });
    expect(dbState.tables.scratch_runs[0].name).toBe("Old");
  });

  it("rejects oversized PATCH bodies (>16 KiB) with 413 json_body_too_large", async () => {
    const runId = seedScratchForRename("Old");

    const res = await patch(runId, { name: "a".repeat(17_000) });

    expect(res.status).toBe(413);
    expect(res.json).toMatchObject({
      code: "CONFIG",
      details: { reason: "json_body_too_large" },
    });
    expect(dbState.tables.scratch_runs[0].name).toBe("Old");
  });
});
