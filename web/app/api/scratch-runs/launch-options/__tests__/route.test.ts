import type { NextRequest } from "next/server";

import { MaisterError } from "@/lib/errors";
import { activePrincipal } from "@/test-support/active-principal";
import { getTableName } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  listBranches: vi.fn(),
  listAddressedWorkspaceRefs: vi.fn(),
  transportForSelectedHostId: vi.fn(),
  loadSelectableCapabilities: vi.fn(),
  readPackageMcpScopes: vi.fn(),
  requireActiveSession: vi.fn(),
}));

const member = activePrincipal({
  id: "user-1",
  name: "Scratch member",
  email: "scratch-member@example.test",
  role: "member",
});

type FakeDb = {
  transaction: <T>(work: (db: FakeDb) => Promise<T>) => Promise<T>;
  select: (fields?: unknown) => {
    from: (table: unknown) => {
      where: (predicate: unknown) => {
        limit: (n: number) => Promise<Record<string, unknown>[]>;
        orderBy: (...args: unknown[]) => {
          for: (mode: string) => Promise<Record<string, unknown>[]>;
          then: PromiseLike<Record<string, unknown>[]>["then"];
        };
        for: (mode: string) => Promise<Record<string, unknown>[]>;
        then: PromiseLike<Record<string, unknown>[]>["then"];
      };
      then: PromiseLike<Record<string, unknown>[]>["then"];
    };
  };
  execute: (query: unknown) => Promise<{ rows: Record<string, unknown>[] }>;
};

const state: {
  selectCalls: number;
  memberships: Record<string, unknown>[];
  visibleProjects: Record<string, unknown>[];
  runners: Record<string, unknown>[];
  runtimeSettings: Record<string, unknown>[];
  executionHosts: Record<string, unknown>[];
  enrolledChoices: Record<string, unknown>[];
} = {
  selectCalls: 0,
  memberships: [],
  visibleProjects: [],
  runners: [],
  runtimeSettings: [],
  executionHosts: [],
  enrolledChoices: [],
};

function rowsForTable(table: unknown): Record<string, unknown>[] {
  const tableName = getTableName(table as never);

  if (tableName === "users") return [member];
  if (tableName === "project_members") return state.memberships;
  if (tableName === "projects") return state.visibleProjects;
  if (tableName === "platform_acp_runners") return state.runners;
  if (tableName === "platform_runtime_settings") return state.runtimeSettings;
  if (tableName === "execution_hosts") return state.executionHosts;

  return [];
}

function chainableRows(getRows: () => Promise<Record<string, unknown>[]>) {
  const result = {
    limit: async () => getRows(),
    for: async () => getRows(),
    orderBy: () => ({
      for: async () => getRows(),
      then: <TResult1 = Record<string, unknown>[], TResult2 = never>(
        onfulfilled?:
          | ((
              value: Record<string, unknown>[],
            ) => TResult1 | PromiseLike<TResult1>)
          | null,
        onrejected?:
          ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
      ) => getRows().then(onfulfilled, onrejected),
    }),
    then: <TResult1 = Record<string, unknown>[], TResult2 = never>(
      onfulfilled?:
        | ((
            value: Record<string, unknown>[],
          ) => TResult1 | PromiseLike<TResult1>)
        | null,
      onrejected?:
        ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
    ) => getRows().then(onfulfilled, onrejected),
  };

  return result;
}

const fakeDb: FakeDb = {
  transaction: (work) => work(fakeDb),
  select: () => ({
    from: (table: unknown) => {
      const nextRows = async () => {
        state.selectCalls += 1;

        return rowsForTable(table);
      };
      return {
        where: () => chainableRows(nextRows),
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
  execute: async () => ({ rows: state.enrolledChoices }),
};

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: mocks.requireActiveSession,
}));
vi.mock("@/lib/project-action-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-action-authority")>()),
  lockProjectRepositoryReadGrant: async () => true,
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => fakeDb }));
vi.mock("@/lib/scratch-runs/project-git-visibility", () => ({
  listVisibleProjectBranches: ({ repoPath }: { repoPath: string }) =>
    mocks.listBranches(repoPath, { includeRemotes: true }),
  filterVisibleProjectBranchNames: async ({
    refs,
  }: {
    refs: readonly string[];
  }) =>
    refs
      .map((ref) =>
        ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : ref,
      )
      .filter(
        (branch) =>
          !branch.startsWith("maister/private-scratch/") &&
          !branch.startsWith("maister/archive/"),
      ),
}));
vi.mock("@/lib/execution-host/default-transport", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/execution-host/default-transport")
  >();
  return {
    ...actual,
    transportForSelectedHostId: mocks.transportForSelectedHostId,
  };
});
vi.mock("@/lib/execution-host/workspace-preparation", async (importOriginal) => {
  const actual = await importOriginal<
    typeof import("@/lib/execution-host/workspace-preparation")
  >();
  return {
    ...actual,
    listAddressedWorkspaceRefs: mocks.listAddressedWorkspaceRefs,
  };
});
vi.mock("@/lib/capabilities/resolver", () => ({
  loadSelectableCapabilities: mocks.loadSelectableCapabilities,
}));
vi.mock("@/lib/packages/mcp-scope", () => ({
  readPackageMcpScopes: mocks.readPackageMcpScopes,
}));
vi.mock("@/lib/mcp/binding-service", () => ({
  loadProjectMcpBindings: vi.fn(async () => []),
}));

let GET: (req: NextRequest) => Promise<Response>;

const projectA = {
  id: "11111111-1111-4111-8111-111111111111",
  slug: "alpha",
  name: "Alpha",
  repoPath: "/repos/alpha",
  mainBranch: "main",
  branchPrefix: "maister/",
  defaultRunnerId: "codex-high",
  defaultExecutionHostId: null,
  executionHostAutoPlacement: false,
  executionHostPreferenceRevision: 1,
  executionHostSourceRevision: 1n,
  archivedAt: null,
};
const projectB = {
  id: "22222222-2222-4222-8222-222222222222",
  slug: "beta",
  name: "Beta",
  repoPath: "/repos/beta",
  mainBranch: "trunk",
  branchPrefix: "maister/",
  defaultRunnerId: null,
  defaultExecutionHostId: null,
  executionHostAutoPlacement: false,
  executionHostPreferenceRevision: 1,
  executionHostSourceRevision: 1n,
  archivedAt: null,
};

beforeEach(async () => {
  state.selectCalls = 0;
  state.memberships = [{ projectId: projectA.id, role: "member" }];
  state.visibleProjects = [projectA];
  state.executionHosts = [];
  state.enrolledChoices = [];
  state.runners = [
    {
      id: "claude-code",
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic_compatible", authToken: "env:SECRET_TOKEN" },
      permissionPolicy: "default",
      readinessStatus: "Ready",
      enabled: true,
    },
    {
      id: "codex-high",
      adapter: "codex",
      capabilityAgent: "codex",
      model: "gpt-5",
      provider: { kind: "openai_compatible", apiKey: "env:OPENAI_SECRET" },
      permissionPolicy: "default",
      readinessStatus: "Ready",
      enabled: true,
    },
  ];
  state.runtimeSettings = [{ id: "singleton", defaultRunnerId: "claude-code" }];
  mocks.requireActiveSession.mockResolvedValue(member);
  mocks.listBranches.mockResolvedValue(["main", "release"]);
  mocks.readPackageMcpScopes.mockResolvedValue([]);
  mocks.loadSelectableCapabilities.mockResolvedValue([
    {
      id: "cap-row-1",
      projectId: projectA.id,
      capabilityRefId: "filesystem",
      kind: "mcp",
      label: "Filesystem",
      source: "platform",
      enforceability: "enforced",
      selectedByDefault: true,
      agents: ["codex", "claude"],
    },
    {
      id: "cap-row-2",
      projectId: projectA.id,
      capabilityRefId: "repo-rules",
      kind: "rule",
      label: "Repo rules",
      source: "project",
      enforceability: "instructed",
      selectedByDefault: false,
      agents: ["codex"],
    },
  ]);

  ({ GET } = await import("../route"));
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
  vi.clearAllMocks();
});

function request(
  projectId?: string,
  params?: Record<string, string>,
): NextRequest {
  const url = new URL("http://x/api/scratch-runs/launch-options");

  if (projectId) url.searchParams.set("projectId", projectId);
  for (const [key, value] of Object.entries(params ?? {})) {
    url.searchParams.set(key, value);
  }

  return new Request(url) as NextRequest;
}

describe("GET /api/scratch-runs/launch-options", () => {
  it("rejects an unauthenticated request with 401 and never reaches listBranches (M18 §3.1)", async () => {

    mocks.requireActiveSession.mockRejectedValueOnce(
      new MaisterError("UNAUTHENTICATED", "no active session"),
    );

    const res = await GET(request());
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(401);
    expect(body.code).toBe("UNAUTHENTICATED");
    expect(mocks.listBranches).not.toHaveBeenCalled();
  });

  it("returns only member-visible project options and project-scoped capabilities", async () => {
    const res = await GET(request());
    const body = (await res.json()) as {
      projects: Array<{ id: string }>;
      branches: string[];
      defaultRunnerId: string;
      runners: Array<{ id: string; displayLabel: string }>;
      workModes: Array<{ id: string; selectedByDefault: boolean }>;
      reasoningEfforts: Array<{ id: string; selectedByDefault: boolean }>;
      capabilities: {
        defaultSelectedMcpIds: string[];
        mcps: Array<{ id: string }>;
        rules: Array<{ id: string }>;
      };
    };

    expect(res.status).toBe(200);
    expect(body.projects.map((project) => project.id)).toEqual([projectA.id]);
    expect(body.branches).toEqual(["main", "release"]);
    expect(body.defaultRunnerId).toBe("codex-high");
    expect(body.runners.map((runner) => runner.id)).toEqual([
      "claude-code",
      "codex-high",
    ]);
    expect(body.runners[1]?.displayLabel).toContain("codex-high");
    expect("executors" in body).toBe(false);
    expect("defaultExecutorId" in body).toBe(false);
    expect(JSON.stringify(body)).not.toMatch(
      /authToken|apiKey|SECRET_TOKEN|OPENAI_SECRET/,
    );
    expect(body.workModes.map((mode) => mode.id)).toEqual([
      "auto",
      "plan_first",
      "manual_approval",
    ]);
    expect(body.reasoningEfforts.map((effort) => effort.id)).toEqual([
      "low",
      "high",
      "extra",
      "ultra",
    ]);
    expect(
      body.reasoningEfforts.find((effort) => effort.id === "high")
        ?.selectedByDefault,
    ).toBe(true);
    expect(body.capabilities.defaultSelectedMcpIds).toEqual(["filesystem"]);
    expect(body.capabilities.mcps).toEqual([
      expect.objectContaining({ id: "filesystem" }),
    ]);
    expect(body.capabilities.rules).toEqual([
      expect.objectContaining({ id: "repo-rules" }),
    ]);
    expect(mocks.listBranches).toHaveBeenCalledWith("/repos/alpha", {
      includeRemotes: true,
    });
    expect(mocks.loadSelectableCapabilities).toHaveBeenCalledWith(
      projectA.id,
      fakeDb,
    );
  });

  it("rejects a project id outside the visible project set", async () => {
    state.visibleProjects = [projectA];

    const res = await GET(request(projectB.id));
    const body = (await res.json()) as { code?: string; message?: string };

    expect(res.status).toBe(409);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    expect(body.code).toBe("PRECONDITION");
    expect(body.message).toBe("Project is not available");
    expect(body.message).not.toContain(projectB.id);
    expect(mocks.listBranches).not.toHaveBeenCalled();
  });

  it("excludes viewer-only memberships, returns 409 for requestedProjectId with zero launchable projects, sets Cache-Control: private, no-store, and forwards placement error reasons", async () => {
    // 1. Viewer membership is excluded because launchRun requires member+.
    state.memberships = [{ projectId: projectA.id, role: "viewer" }];
    state.visibleProjects = [projectA];

    const emptyRes = await GET(request());
    const emptyBody = (await emptyRes.json()) as {
      projects: unknown[];
      selectedProjectId: string | null;
    };

    expect(emptyRes.status).toBe(200);
    expect(emptyRes.headers.get("cache-control")).toBe("private, no-store");
    expect(emptyBody.projects).toEqual([]);
    expect(emptyBody.selectedProjectId).toBeNull();
    expect(mocks.listBranches).not.toHaveBeenCalled();

    // 2. Requesting a specific projectId when user has zero launchable projects returns 409 without echoing the id.
    const missingReqRes = await GET(request(projectB.id));
    const missingReqBody = (await missingReqRes.json()) as {
      code?: string;
      message?: string;
    };

    expect(missingReqRes.status).toBe(409);
    expect(missingReqRes.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(missingReqBody.code).toBe("PRECONDITION");
    expect(missingReqBody.message).not.toContain(projectB.id);

    // 3. Invalid placement selector returns 400 CONFIG with details.reason = invalid_placement.
    state.memberships = [{ projectId: projectA.id, role: "member" }];
    const invalidPlacementRes = await GET(
      request(projectA.id, { placementKind: "pinned" }),
    );
    const invalidPlacementBody = (await invalidPlacementRes.json()) as {
      code?: string;
      details?: { reason?: string };
    };

    expect(invalidPlacementRes.status).toBe(400);
    expect(invalidPlacementRes.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(invalidPlacementBody).toMatchObject({
      code: "CONFIG",
      details: { reason: "invalid_placement" },
    });

    // 4. Pinned unknown/ineligible host returns 409 PRECONDITION with details.reason = host_ineligible.
    const unknownHostId = "99999999-9999-4999-8999-999999999999";
    const ineligibleRes = await GET(
      request(projectA.id, {
        placementKind: "pinned",
        executionHostId: unknownHostId,
      }),
    );
    const ineligibleBody = (await ineligibleRes.json()) as {
      code?: string;
      details?: { reason?: string };
    };

    expect(ineligibleRes.status).toBe(409);
    expect(ineligibleRes.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(ineligibleBody).toMatchObject({
      code: "PRECONDITION",
      details: { reason: "host_ineligible" },
    });
  });

  it("surfaces branch listing failures without leaking another repo path", async () => {

    mocks.listBranches.mockRejectedValue(
      new MaisterError("CONFLICT", "git branch list failed"),
    );

    const res = await GET(request(projectA.id));
    const body = (await res.json()) as { code?: string };

    expect(res.status).toBe(409);
    expect(body.code).toBe("CONFLICT");
    expect(mocks.listBranches).toHaveBeenCalledWith("/repos/alpha", {
      includeRemotes: true,
    });
  });

  it("keeps package-private MCPs selectable but defaults only project-shared MCPs", async () => {
    mocks.loadSelectableCapabilities.mockResolvedValueOnce([
      {
        id: "private-row",
        projectId: projectA.id,
        capabilityRefId: "design",
        kind: "mcp",
        label: "Design",
        source: "flow-package",
        selectedByDefault: true,
        agents: ["codex", "claude"],
      },
      {
        id: "shared-row",
        projectId: projectA.id,
        capabilityRefId: "building",
        kind: "mcp",
        label: "Building",
        source: "flow-package",
        selectedByDefault: true,
        agents: ["codex", "claude"],
      },
    ]);
    mocks.readPackageMcpScopes.mockResolvedValueOnce([
      { refId: "design", effective: "package" },
      { refId: "building", effective: "project" },
    ]);

    const response = await GET(request(projectA.id));
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.capabilities.defaultSelectedMcpIds).toEqual(["building"]);
    expect(body.capabilities.mcps).toMatchObject([
      { id: "design", selectedByDefault: false },
      { id: "building", selectedByDefault: true },
    ]);
  });

  it("paginates supervisor Git refs beyond 100 entries and avoids local Git for implicit direct-default supervisors (B5)", async () => {
    const directHostId = "33333333-3333-4333-8333-333333333333";
    const directHostKey = "eh_direct00000000000000000000000001";
    vi.stubEnv("MAISTER_SELECTED_EXECUTION_HOST_KEY", directHostKey);
    vi.stubEnv("MAISTER_SUPERVISOR_URL", "http://127.0.0.1:4199");

    state.executionHosts = [
      {
        id: directHostId,
        hostKey: directHostKey,
        kind: "local_direct",
        displayName: "Remote Direct Supervisor",
        transport: { kind: "local_direct" },
        readiness: "ready",
        readinessReason: null,
        retiredAt: null,
        lastBootId: "boot-1",
        capabilities: {
          protocolVersion: 1,
          supervisorVersion: "1.0.0",
          adapters: [],
          workspaceProtocol: [1],
          workspaceFileRefV1: false,
          dataPlane: {
            version: "execution-host-data-plane.v1",
            eventStream: true,
            asyncPrompt: true,
            runtimeObjects: true,
            limits: {
              maxEventBytes: 1_048_576,
              maxObjectBytes: 26_214_400,
              maxReplayBatch: 500,
            },
          },
          capabilityEvidence: {
            evidenceVersion: 1,
            sourceMode: "direct",
            bootId: "boot-1",
            storeId: null,
            observedAt: new Date().toISOString(),
          },
        },
      },
    ];
    mocks.transportForSelectedHostId.mockResolvedValue({ kind: "fake" });
    mocks.listAddressedWorkspaceRefs
      .mockResolvedValueOnce({
        refs: [
          "refs/heads/main",
          "refs/heads/maister/private-scratch/secret",
          ...Array.from(
            { length: 98 },
            (_, i) => `refs/heads/feature/page1-${i}`,
          ),
        ],
        nextCursor: "cursor-page-2",
      })
      .mockResolvedValueOnce({
        refs: ["refs/heads/feature/page2-final"],
        nextCursor: null,
      });

    const response = await GET(request(projectA.id));
    const body = (await response.json()) as {
      branches: string[];
      placementOptions: {
        candidates: Array<{
          id: string;
          transport: string;
          ready: boolean;
          supportsUploads: boolean;
          supportsWorkspaceFileRef: boolean;
        }>;
      };
    };

    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(mocks.listBranches).not.toHaveBeenCalled();
    expect(mocks.listAddressedWorkspaceRefs).toHaveBeenCalledTimes(2);
    expect(body.branches).toContain("main");
    expect(body.branches).toContain("feature/page1-97");
    expect(body.branches).toContain("feature/page2-final");
    expect(body.branches).not.toContain("maister/private-scratch/secret");
    mocks.listAddressedWorkspaceRefs.mockRejectedValueOnce(
      new MaisterError("EXECUTOR_UNAVAILABLE", "offline"),
    );
    const unavailable = await GET(request(projectA.id));
    expect(unavailable.status).toBe(200);
    expect(await unavailable.json()).toMatchObject({
      branches: [],
      branchesUnavailable: true,
      defaultBaseBranch: null,
    });
    expect(mocks.listBranches).not.toHaveBeenCalled();
    // Shared capability evaluator: runtimeObjects=true -> supportsUploads=true,
    // workspaceFileRefV1=false -> supportsWorkspaceFileRef=false (never derived solely from ready).
    expect(body.placementOptions.candidates).toEqual([
      expect.objectContaining({
        id: directHostId,
        transport: "addressed_direct",
        ready: true,
        supportsUploads: true,
        supportsWorkspaceFileRef: false,
      }),
    ]);
  });
});
