import type { NextRequest } from "next/server";

import { getTableName } from "drizzle-orm";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { GET } from "../route";

import { MaisterError } from "@/lib/errors";
import { LEGACY_STEPS_REFUSAL_MESSAGE } from "@/lib/flows/manifest-shape";

const TASK_ID = "11111111-1111-4111-8111-111111111111";
const PROJECT_ID = "22222222-2222-4222-8222-222222222222";
const FLOW_1_ID = "33333333-3333-4333-8333-333333333331";
const FLOW_2_ID = "33333333-3333-4333-8333-333333333332";
const REVISION_1_ID = "44444444-4444-4444-8444-444444444441";
const REVISION_2_ID = "44444444-4444-4444-8444-444444444442";
const FLOW_UNREADY_ID = "33333333-3333-4333-8333-333333333333";
const FLOW_DEPENDENCY_ID = "33333333-3333-4333-8333-333333333334";
const REVISION_NEEDS_CAP_ID = "44444444-4444-4444-8444-444444444443";

const mocks = vi.hoisted(() => ({
  requireActiveSession: vi.fn(),
  requireProjectActionForUser: vi.fn(),
  getLatestFlowRun: vi.fn(),
  getOpenRelationBlockers: vi.fn(),
  listBranches: vi.fn(),
}));

type TableName =
  | "capability_records"
  | "project_mcp_bindings"
  | "flow_revisions"
  | "flow_runner_remaps"
  | "flows"
  | "platform_acp_runners"
  | "platform_runtime_settings"
  | "projects"
  | "task_clarifications"
  | "tasks";
type Row = Record<string, unknown>;

const state: Record<TableName, Row[]> = {
  capability_records: [],
  project_mcp_bindings: [],
  flow_revisions: [],
  flow_runner_remaps: [],
  flows: [],
  platform_acp_runners: [],
  platform_runtime_settings: [],
  projects: [],
  task_clarifications: [{ count: 0 }],
  tasks: [],
};

function tableNameOf(table: unknown): TableName {
  const tableName = getTableName(table as never);

  if (tableName in state) return tableName as TableName;

  throw new Error(`unknown table: ${tableName}`);
}

const fakeQueries = {
  execute: async () => ({ rows: [] }),
  select: () => ({
    from: (table: unknown) => {
      const chain = {
        innerJoin: () => chain,
        where: () => chain,
        orderBy: () => chain,
        limit: () => chain,
        for: () => chain,
        then: <TResult1 = Row[], TResult2 = never>(
          onfulfilled?:
            ((value: Row[]) => TResult1 | PromiseLike<TResult1>) | null,
          onrejected?:
            ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
        ) =>
          Promise.resolve(state[tableNameOf(table)]).then(
            onfulfilled,
            onrejected,
          ),
      };

      return chain;
    },
  }),
};

const fakeDb = {
  ...fakeQueries,
  transaction: <T>(work: (db: typeof fakeQueries) => Promise<T>): Promise<T> => work(fakeQueries),
};

vi.mock("@/lib/authz", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/authz")>()),
  requireActiveSession: mocks.requireActiveSession,
  requireProjectActionForUser: mocks.requireProjectActionForUser,
}));
vi.mock("@/lib/acp-runners/declared-flow-runner", () => ({
  declaredFlowRunnerUnavailable: () => false,
  readFlowRunnerBinding: async () => ({
    defaultRunnerId: null,
    unavailable: false,
  }),
}));
vi.mock("@/lib/project-action-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/project-action-authority")>()),
  lockProjectRepositoryReadGrant: async () => true,
}));
vi.mock("@/lib/db/client", () => ({ getDb: () => fakeDb }));
vi.mock("@/lib/runs/launchability", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/runs/launchability")>();

  return {
    ...actual,
    getLatestFlowRun: mocks.getLatestFlowRun,
    getLatestPrimaryRun: mocks.getLatestFlowRun,
  };
});
vi.mock(import("@/lib/social/relations"), async (importOriginal) => ({
  ...await importOriginal(),
  getOpenRelationBlockers: mocks.getOpenRelationBlockers,
}));
vi.mock("@/lib/scratch-runs/project-git-visibility", () => ({
  listVisibleProjectBranches: () => mocks.listBranches(),
}));
vi.mock("@/lib/local-packages/versions", () => ({
  detectAvailablePackageVersions: async () => [],
}));
vi.mock("@/lib/tasks/launch-resolution", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tasks/launch-resolution")>()),
  prepareTaskLaunchPreviewPackageDelivery: async () => undefined,
  taskLaunchSettingsMetadataToken: async () => "preview-resolution",
}));
vi.mock("@/lib/tasks/launch-flow-assets", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tasks/launch-flow-assets")>()),
  captureTaskLaunchFlowAssetsFromRevision: async () => null,
}));
vi.mock("@/lib/tasks/launch-isolation", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tasks/launch-isolation")>()),
  previewTaskIsolation: async () => ({ slots: [] }),
}));
vi.mock("@/lib/tasks/launch-preview", () => ({
  taskLaunchPreviewState: async () => ({
    qualification: null,
    activeLaunch: null,
  }),
}));
vi.mock("@/lib/queries/task-launch-status", () => ({
  activeTaskLaunches: async () => new Map(),
}));
vi.mock("@/lib/tasks/launch-authority", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tasks/launch-authority")>()),
  assertTaskLaunchUserAuthority: async () => undefined,
}));
vi.mock("@/lib/tasks/launch-v2", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tasks/launch-v2")>()),
  activeVersionedTaskLaunch: async () => null,
}));
vi.mock("@/lib/tasks/execution-target", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/tasks/execution-target")>()),
  evaluateProjectAttachmentsTaskEligibility: async () => new Map(),
  evaluateAttachmentTaskEligibility: async () => ({
    linkId: "",
    agentId: "",
    name: "",
    packageName: "",
    linkRevision: 1,
    taskParticipation: "off",
    runnerId: null,
    runnerOverrideId: null,
    packageInstallId: null,
    canParticipate: false,
    eligible: false,
    blockers: ["link_not_found"],
  }),
}));
vi.mock("@/lib/tasks/launch-package-selection", () => ({
  selectedTaskLaunchRevision: async (
    _db: unknown,
    _projectId: string,
    flow: { enabledRevisionId: string; packageInstallId?: string },
  ) => ({
    revision:
      state.flow_revisions.find((row) => row.id === flow.enabledRevisionId) ??
      null,
    packageInstallId: flow.packageInstallId ?? null,
  }),
}));

// A runner-bearing node with no `settings.runner` joins the implicit `default`
// session (resolved via the project/platform default chain). A node with
// `settings.runner` becomes its own SOLO session keyed by node id.
function aiNode(id: string, runner?: string, next = "done"): Row {
  return {
    id,
    type: "ai_coding",
    action: { prompt: id },
    settings: { runner_type: "acp", ...(runner ? { runner } : {}) },
    transitions: { success: next },
  };
}

function manifest(nodes: Row[]): Row {
  return {
    schemaVersion: 1,
    name: "Bugfix",
    compat: { engine_min: "1.1.0" },
    nodes,
  };
}

function request(query: Record<string, string> = {}): NextRequest {
  const url = new URL(`http://x/api/runs/launch-options?taskId=${TASK_ID}`);

  for (const [key, value] of Object.entries(query))
    url.searchParams.set(key, value);

  return { nextUrl: url } as NextRequest;
}

async function invoke(query: Record<string, string> = {}): Promise<Response> {
  return GET(request(query));
}

it("projects an isolation preview refusal through the safe launch contract", async () => {
  seedBase();
  mocks.getLatestFlowRun.mockRejectedValueOnce(
    new MaisterError("EXECUTOR_UNAVAILABLE", "private executor state", {
      details: { reason: "isolation_unavailable", path: "private host path" },
    }),
  );

  const res = await invoke();

  expect(res.status).toBe(503);
  expect(await res.json()).toEqual({
    code: "EXECUTOR_UNAVAILABLE",
    message: "The selected executor is temporarily unavailable",
    details: { reason: "launch_isolation_executor_unavailable" },
  });
});

it("disables a sibling Flow when its declared runner is unavailable in the launch chooser", async () => {
  seedBase();
  state.flows.push({
    ...state.flows[0],
    id: FLOW_UNREADY_ID,
    flowRefId: "unready",
    runnerUnavailable: true,
  });
  state.flows.push({
    ...state.flows[0],
    id: FLOW_DEPENDENCY_ID,
    flowRefId: "dependency",
    enabledRevisionId: REVISION_NEEDS_CAP_ID,
  });
  state.flow_revisions.push({
    ...state.flow_revisions[0],
    id: REVISION_NEEDS_CAP_ID,
    manifest: manifest([
      { ...aiNode("use"), settings: { skills: ["absent"] } },
    ]),
  });
  const response = await invoke();

  expect(response.status).toBe(200);
  const { flows } = await response.json();

  expect(flows).toContainEqual(
    expect.objectContaining({
      id: FLOW_DEPENDENCY_ID,
      enabled: false,
      disabledReason: "flow_capability_unavailable",
    }),
  );
  expect(flows).toContainEqual(
    expect.objectContaining({
      id: FLOW_UNREADY_ID,
      enabled: false,
      disabledReason: "runner_unresolved",
    }),
  );
});

function consensusManifest(): Row {
  return {
    schemaVersion: 1,
    name: "Planning",
    compat: { engine_min: "3.8.0" },
    nodes: [
      aiNode("intake", undefined, "plan_consensus"),
      {
        id: "plan_consensus",
        type: "consensus",
        prompt: "Produce a plan.",
        participants: [
          {
            id: "architect",
            runner: { runner_type: "acp", capability_agent: "claude" },
          },
          {
            id: "reviewer",
            runner: { runner_type: "acp", capability_agent: "codex" },
          },
        ],
        workspace: { mode: "repo_read" },
        material_axes: ["scope"],
        rounds: { mode: "single_pass", max: 1 },
        on_no_consensus: "escalate",
        synthesizer: {
          runner: { runner_type: "acp", capability_agent: "claude" },
        },
        output: {
          produces: [
            { id: "consensus_plan", kind: "plan", current: true },
            { id: "debate_log", kind: "human_note", current: true },
          ],
        },
        transitions: { on_success: "done" },
      },
    ],
  };
}

describe("consensus runner preview", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedBase();
    state.flow_revisions[0].manifest = consensusManifest();
    state.platform_acp_runners.push({
      ...state.platform_acp_runners[1],
      id: "codex-other",
    });
  });

  it("reports the ambiguous role and blocks normal and force launch without exposing raw diagnostics", async () => {
    const response = await invoke();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.launchability).toMatchObject({
      launchable: false,
      reason: "runner_unresolved",
    });
    expect(body.relaunch).toMatchObject({
      launchable: false,
      reason: "runner_unresolved",
    });
    expect(body.consensusRunnerSlots).toEqual([
      {
        slotKey: "consensus:plan_consensus:architect",
        label: "plan_consensus · architect",
        kind: "consensus_participant",
        runnerId: "claude-platform",
        errorCode: null,
        mappedRunnerId: null,
      },
      {
        slotKey: "consensus:plan_consensus:reviewer",
        label: "plan_consensus · reviewer",
        kind: "consensus_participant",
        runnerId: null,
        errorCode: "CONFIG",
        mappedRunnerId: null,
      },
      {
        slotKey: "consensus:plan_consensus:synthesizer",
        label: "plan_consensus · synthesizer",
        kind: "consensus_synthesizer",
        runnerId: "claude-platform",
        errorCode: null,
        mappedRunnerId: null,
      },
    ]);
    expect(body.selectedFlowRevisionId).toBe(REVISION_1_ID);
    expect(body.canConfigureRunnerBindings).toBe(false);
    expect(JSON.stringify(body.consensusRunnerSlots)).not.toContain(
      "requires a per-project binding",
    );

    const { resolveTaskLaunchConfig } =
      await import("@/lib/runs/task-launch-config");
    const config = await resolveTaskLaunchConfig(TASK_ID);

    expect(config).toMatchObject({
      launchable: false,
      launchReason: "runner_unresolved",
      consensusRunnerSlots: body.consensusRunnerSlots,
    });
  });

  it("refreshes roles for the selected primary runner and preserves explicit role bindings", async () => {
    const response = await invoke({ runnerId: "codex-ready" });
    const body = await response.json();

    expect(body.selectedRunnerId).toBe("codex-ready");
    expect(body.launchability.launchable).toBe(true);
    expect(body.relaunch.launchable).toBe(true);
    expect(body.consensusRunnerSlots[1].runnerId).toBe("codex-ready");
    state.flow_runner_remaps = [
      {
        slotKey: "consensus:plan_consensus:reviewer",
        status: "Mapped",
        mappedRunnerId: "codex-other",
      },
    ];

    const bound = await (await invoke({ runnerId: "codex-ready" })).json();

    expect(bound.consensusRunnerSlots[1].runnerId).toBe("codex-other");
    expect(bound.consensusRunnerSlots[1].mappedRunnerId).toBe("codex-other");
  });

  it("blocks both previews for an ambiguous logical session even when all consensus roles are mapped", async () => {
    const planning = consensusManifest();

    state.flow_revisions[0].manifest = {
      ...planning,
      runner_profiles: {
        cross: { runner_type: "acp", capability_agent: "codex" },
      },
      nodes: [
        (planning.nodes as Row[])[0],
        {
          ...(planning.nodes as Row[])[1],
          transitions: { on_success: "cross" },
        },
        aiNode("cross", "cross"),
      ],
    };
    state.flow_runner_remaps = ["architect", "reviewer", "synthesizer"].map(
      (role) => ({
        slotKey: `consensus:plan_consensus:${role}`,
        status: "Mapped",
        mappedRunnerId: role === "reviewer" ? "codex-ready" : "claude-platform",
      }),
    );

    const body = await (await invoke()).json();

    expect(
      body.consensusRunnerSlots.every((slot: Row) => !slot.errorCode),
    ).toBe(true);
    expect(body.launchability).toMatchObject({
      launchable: false,
      reason: "runner_unresolved",
    });
    expect(body.relaunch).toMatchObject({
      launchable: false,
      reason: "runner_unresolved",
    });
    expect(body.runnerSlots).toContainEqual({
      slotKey: "session:cross",
      label: "cross",
      kind: "session",
      mappedRunnerId: null,
      runnerId: null,
      errorCode: "CONFIG",
    });

    const { resolveTaskLaunchConfig } =
      await import("@/lib/runs/task-launch-config");
    const config = await resolveTaskLaunchConfig(TASK_ID);

    expect(config).toMatchObject({
      launchable: false,
      launchReason: "runner_unresolved",
      runnerSlots: body.runnerSlots,
    });

    state.flow_runner_remaps.push({
      slotKey: "session:cross",
      status: "Mapped",
      mappedRunnerId: "codex-other",
    });
    const bound = await (await invoke()).json();

    expect(bound.launchability.launchable).toBe(true);
    expect(bound.relaunch.launchable).toBe(true);
    expect(bound.runnerSlots).toContainEqual({
      slotKey: "session:cross",
      label: "cross",
      kind: "session",
      mappedRunnerId: "codex-other",
      runnerId: "codex-other",
      errorCode: null,
    });
    expect(await resolveTaskLaunchConfig(TASK_ID)).toMatchObject({
      launchable: true,
      runnerSlots: bound.runnerSlots,
    });
  });

  it.each(["owner", "admin"])(
    "allows the %s to configure bindings without widening launch authorization",
    async (role) => {
      mocks.requireProjectActionForUser.mockResolvedValue({ role });

      const body = await (await invoke()).json();

      expect(body.canConfigureRunnerBindings).toBe(true);
      expect(mocks.requireProjectActionForUser).toHaveBeenNthCalledWith(
        1,
        "user-1",
        PROJECT_ID,
        "launchRun",
        fakeDb,
      );
      expect(mocks.requireProjectActionForUser).toHaveBeenNthCalledWith(
        2,
        "user-1",
        PROJECT_ID,
        "launchRun",
        fakeQueries,
      );
      expect(mocks.requireProjectActionForUser).toHaveBeenCalledTimes(2);
    },
  );

  it("refreshes the manifest when a different project flow is selected", async () => {
    state.flows.push({
      ...state.flows[0],
      id: FLOW_2_ID,
      flowRefId: "simple",
      enabledRevisionId: REVISION_2_ID,
    });
    state.flow_revisions.push({
      ...state.flow_revisions[0],
      id: REVISION_2_ID,
      manifest: manifest([aiNode("implement")]),
    });

    const body = await (await invoke({ flowId: FLOW_2_ID })).json();

    expect(body.selectedFlowId).toBe(FLOW_2_ID);
    expect(body.consensusRunnerSlots).toEqual([]);
    expect(body.launchability.launchable).toBe(true);
    expect(body.task.flowId).toBe(FLOW_1_ID);
  });

  it("uses the primary runner override for a consensus-only flow in the preview and task card", async () => {
    const planning = consensusManifest();

    state.flow_revisions[0].manifest = {
      ...planning,
      nodes: (planning.nodes as Row[]).slice(1),
    };
    state.projects[0].defaultRunnerId = "claude-platform";

    const overrideBody = await (
      await invoke({ runnerId: "codex-ready" })
    ).json();

    expect(overrideBody.selectedRunnerId).toBe("codex-ready");
    expect(overrideBody.launchability.launchable).toBe(true);
    expect(overrideBody.consensusRunnerSlots[1].runnerId).toBe("codex-ready");

    state.tasks[0].runnerId = "codex-ready";
    const taskBody = await (await invoke()).json();
    const { resolveTaskLaunchConfig } =
      await import("@/lib/runs/task-launch-config");
    const config = await resolveTaskLaunchConfig(TASK_ID);

    expect(config).toMatchObject({
      launchable: true,
      runner: { id: "codex-ready" },
      consensusRunnerSlots: taskBody.consensusRunnerSlots,
    });
    expect(config?.consensusRunnerSlots[1].runnerId).toBe("codex-ready");
  });
});

function seedBase(): void {
  state.task_clarifications = [{ count: 0 }];
  state.tasks = [{ id: TASK_ID, projectId: PROJECT_ID, flowId: FLOW_1_ID }];
  state.projects = [
    {
      id: PROJECT_ID,
      slug: "demo",
      mainBranch: "main",
      branchPrefix: "maister/",
      defaultRunnerId: null,
      deliveryPolicyDefault: {
        strategy: "merge",
        push: "never",
        trigger: "manual",
        targetBranch: null,
      },
      archivedAt: null,
      executionHostSourceRevision: 0n,
    },
  ];
  state.flows = [
    {
      id: FLOW_1_ID,
      flowRefId: "bugfix",
      enabledRevisionId: REVISION_1_ID,
      enablementState: "Enabled",
    },
  ];
  state.flow_revisions = [
    {
      id: REVISION_1_ID,
      manifest: manifest([aiNode("implement")]),
      packageStatus: "Installed",
      setupStatus: "not_required",
      schemaVersion: 1,
      defaultRunnerId: null,
    },
  ];
  state.platform_runtime_settings = [
    {
      id: "singleton",
      defaultRunnerId: "claude-platform",
      isolationAdmissionState: "prepare",
    },
  ];
  state.platform_acp_runners = [
    {
      id: "claude-platform",
      adapter: "claude",
      capabilityAgent: "claude",
      model: "claude-sonnet-4-6",
      provider: { kind: "anthropic_compatible", authToken: "env:SECRET_TOKEN" },
      permissionPolicy: "default",
      readinessStatus: "Ready",
      readinessReasons: [],
      enabled: true,
    },
    {
      id: "codex-ready",
      adapter: "codex",
      capabilityAgent: "codex",
      model: "gpt-5",
      provider: { kind: "openai_compatible", apiKey: "env:OPENAI_SECRET" },
      permissionPolicy: "default",
      readinessStatus: "Ready",
      readinessReasons: [],
      enabled: true,
    },
  ];
  state.flow_runner_remaps = [];
  mocks.requireActiveSession.mockResolvedValue({
    id: "user-1",
    role: "member",
  });
  mocks.requireProjectActionForUser.mockResolvedValue({ role: "member" });
  mocks.getLatestFlowRun.mockResolvedValue(null);
  mocks.getOpenRelationBlockers.mockResolvedValue(new Map());
  mocks.listBranches.mockResolvedValue(["main", "release"]);
}

describe("GET /api/runs/launch-options per-session resolution (M42)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedBase();
  });

  it("resolves the default session via the platform default chain", async () => {
    const res = await invoke();
    const body = (await res.json()) as {
      selectedRunnerId?: string;
      sessions?: unknown[];
    };

    expect(res.status).toBe(200);
    // Single default session -> the single selectedRunnerId selector covers it.
    expect(body.selectedRunnerId).toBe("claude-platform");
    expect(body.sessions).toEqual([]);
  });

  it("holds launch and relaunch while a blocking user clarification is open", async () => {
    state.task_clarifications = [{ count: 1 }];
    const response = await invoke();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.launchability).toMatchObject({
      launchable: false,
      reason: "clarification_pending",
    });
    expect(body.relaunch).toMatchObject({
      launchable: false,
      reason: "clarification_pending",
    });
  });

  it.each([
    { source: "platform", projectDefault: null, runnerId: "claude-platform" },
    {
      source: "project",
      projectDefault: "codex-ready",
      runnerId: "codex-ready",
    },
  ])(
    "allows explicit selection and binding equal to the $source default",
    async ({ projectDefault, runnerId }) => {
      state.projects[0].defaultRunnerId = projectDefault;
      const initial = await (await invoke()).json();

      expect(initial.selectedRunnerId).toBe(runnerId);

      const response = await invoke({ runnerId });
      const selected = await response.json();

      expect(response.status).toBe(200);
      expect(selected.selectedRunnerId).toBe(runnerId);
      expect(selected.launchability.launchable).toBe(true);
      expect(selected.relaunch.launchable).toBe(true);
      expect(selected.runnerSlots).toEqual(initial.runnerSlots);

      state.flow_runner_remaps = [
        {
          slotKey: "session:default",
          status: "Mapped",
          mappedRunnerId: runnerId,
        },
      ];
      const bound = await (await invoke({ runnerId })).json();

      expect(bound.launchability.launchable).toBe(true);
      expect(bound.relaunch.launchable).toBe(true);
      expect(bound.runnerSlots).toContainEqual({
        slotKey: "session:default",
        label: "default",
        kind: "session",
        mappedRunnerId: runnerId,
        runnerId,
        errorCode: null,
      });
    },
  );

  it("returns a warning preview for same-capability model fallback", async () => {
    state.platform_acp_runners = [
      {
        ...state.platform_acp_runners[0],
        id: "claude-code",
        model: "claude-opus-4-8[1m]",
        provider: { kind: "anthropic" },
      },
      state.platform_acp_runners[1],
    ];
    state.platform_runtime_settings = [
      {
        id: "singleton",
        defaultRunnerId: "claude-code",
        isolationAdmissionState: "prepare",
      },
    ];
    state.flow_revisions[0].manifest = {
      ...manifest([aiNode("implement", "flow-claude")]),
      runner_profiles: {
        "flow-claude": {
          runner_type: "acp",
          capability_agent: "claude",
          model: "claude-opus-4-8",
          provider: { kind: "anthropic" },
          permission_policy: "default",
        },
      },
    };

    const res = await invoke();
    const body = (await res.json()) as {
      selectedRunnerId?: string;
      selectedRunnerWarning?: {
        code?: string;
        requested?: { model?: string };
        launched?: { runnerId?: string; model?: string };
        message?: string;
      };
      sessions?: unknown[];
    };

    expect(res.status).toBe(200);
    expect(body.selectedRunnerId).toBe("claude-code");
    expect(body.sessions).toEqual([]);
    expect(body.selectedRunnerWarning).toMatchObject({
      code: "runner_intent_soft_mismatch",
      requested: { model: "claude-opus-4-8" },
      launched: { runnerId: "claude-code", model: "claude-opus-4-8[1m]" },
    });
    expect(body.selectedRunnerWarning?.message).toContain(
      "flow requested model=claude-opus-4-8",
    );
  });

  it("does not synthesize a fallback runner for an unresolved declared single session", async () => {
    state.platform_acp_runners = [state.platform_acp_runners[1]];
    state.platform_runtime_settings = [
      {
        id: "singleton",
        defaultRunnerId: "codex-ready",
        isolationAdmissionState: "prepare",
      },
    ];
    state.flow_revisions[0].manifest = {
      ...manifest([aiNode("implement", "flow-claude")]),
      runner_profiles: {
        "flow-claude": {
          runner_type: "acp",
          capability_agent: "claude",
          model: "claude-opus-4-8",
          provider: { kind: "anthropic" },
          permission_policy: "default",
        },
      },
    };

    const res = await invoke();
    const body = (await res.json()) as {
      selectedRunnerId?: string | null;
      selectedRunnerWarning?: unknown;
      sessions?: unknown[];
    };

    expect(res.status).toBe(200);
    expect(body.selectedRunnerId).toBeNull();
    expect(body.selectedRunnerWarning).toBeNull();
    expect(body.sessions).toEqual([]);
  });

  it("binds a solo session runner via a Mapped slot binding", async () => {
    state.flow_revisions[0].manifest = manifest([
      aiNode("implement", "flow-claude"),
    ]);
    state.flow_runner_remaps = [
      {
        slotKey: "session:implement",
        mappedRunnerId: "codex-ready",
        status: "Mapped",
      },
    ];

    const res = await invoke();
    const body = (await res.json()) as { selectedRunnerId?: string };

    expect(res.status).toBe(200);
    expect(body.selectedRunnerId).toBe("codex-ready");
  });

  it("honors a valid session binding without first requiring the unused platform default runner", async () => {
    state.platform_runtime_settings[0].defaultRunnerId = "removed-runner";
    state.flow_runner_remaps = [
      {
        slotKey: "session:default",
        mappedRunnerId: "codex-ready",
        status: "Mapped",
      },
    ];

    const response = await invoke();
    const body = await response.json();

    expect(response.status).toBe(200);
    expect(body.selectedRunnerId).toBe("codex-ready");
    expect(body.launchability.launchable).toBe(true);
    expect(body.runnerSlots).toContainEqual({
      slotKey: "session:default",
      label: "default",
      kind: "session",
      mappedRunnerId: "codex-ready",
      runnerId: "codex-ready",
      errorCode: null,
    });

    const { resolveTaskLaunchConfig } =
      await import("@/lib/runs/task-launch-config");

    expect(await resolveTaskLaunchConfig(TASK_ID)).toMatchObject({
      launchable: true,
      runner: { id: "codex-ready" },
      runnerSlots: body.runnerSlots,
    });
  });

  it("returns one session entry per logical session for a multi-session flow", async () => {
    state.flow_revisions[0].manifest = manifest([
      aiNode("plan", undefined, "implement"),
      aiNode("implement", "codex-ready"),
    ]);

    const res = await invoke();
    const body = (await res.json()) as {
      sessions?: {
        sessionName: string;
        runnerId: string | null;
        overridable: boolean;
      }[];
    };

    expect(res.status).toBe(200);
    expect(body.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionName: "default",
          runnerId: "claude-platform",
          overridable: true,
        }),
        expect.objectContaining({
          sessionName: "implement",
          runnerId: "codex-ready",
          overridable: true,
        }),
      ]),
    );
  });

  it("degrades an unbound session to runnerId null instead of 5xx", async () => {
    state.flow_revisions[0].manifest = manifest([
      aiNode("plan", undefined, "implement"),
      aiNode("implement", "ghost-profile"),
    ]);

    const res = await invoke();
    const body = (await res.json()) as {
      sessions?: { sessionName: string; runnerId: string | null }[];
    };

    expect(res.status).toBe(200);
    expect(body.sessions).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          sessionName: "implement",
          runnerId: null,
        }),
      ]),
    );
  });

  it("never leaks provider secrets and omits the dropped runner fields", async () => {
    const res = await invoke();
    const body = (await res.json()) as Record<string, unknown>;

    expect(res.status).toBe(200);
    expect(body).not.toHaveProperty("defaultRunnerId");
    expect(body).not.toHaveProperty("runnerResolutionTier");
    expect(body).not.toHaveProperty("flowRef");
    expect(JSON.stringify(body)).not.toMatch(
      /authToken|apiKey|SECRET_TOKEN|OPENAI_SECRET/,
    );
  });

  it("returns the launch dialog DTO (task, flows, runners, branches, policy)", async () => {
    const res = await invoke();
    const body = (await res.json()) as {
      task?: { id?: string; projectSlug?: string; flowId?: string };
      launchability?: { launchable?: boolean; reason?: string };
      flows?: Array<{ id: string; enabled: boolean; isTaskDefault: boolean }>;
      selectedFlowId?: string;
      runners?: Array<{ id: string; model: string; pinnedModel?: object }>;
      branches?: string[];
      defaultBaseBranch?: string | null;
      deliveryPolicyDefault?: { strategy?: string; targetBranch?: string };
    };

    expect(res.status).toBe(200);
    expect(body.task).toMatchObject({
      id: TASK_ID,
      projectSlug: "demo",
      flowId: FLOW_1_ID,
    });
    expect(body.launchability).toEqual({
      launchable: true,
      reason: "launchable",
      incompatibilityReason: null,
      blockers: [],
    });
    expect(body.selectedFlowId).toBe(FLOW_1_ID);
    expect(body.runners).toEqual([
      expect.objectContaining({
        id: "claude-platform",
        pinnedModel: expect.objectContaining({ model: "claude-sonnet-4-6" }),
      }),
      expect.objectContaining({ id: "codex-ready", model: "gpt-5" }),
    ]);
    expect(body.branches).toContain("main");
    expect(body.defaultBaseBranch).toBe("main");
    expect(body.deliveryPolicyDefault).toMatchObject({
      strategy: "merge",
      targetBranch: "main",
    });
  });
});

describe("GET /api/runs/launch-options — launchability (ADR-089)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    seedBase();
    // Provider with no secret fields for these launchability-focused cases.
    state.platform_acp_runners = state.platform_acp_runners.map((runner) => ({
      ...runner,
      provider: {
        kind: runner.capabilityAgent === "claude" ? "anthropic" : "openai",
      },
    }));
  });

  it("a hidden relation blocks launch without disclosing the private task", async () => {
    mocks.getOpenRelationBlockers.mockResolvedValue(new Map([[TASK_ID, []]]));
    const response = await invoke();

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      launchability: { launchable: false, reason: "blocked", blockers: [] },
    });
  });

  it("a flowless task gets options with launchability=unconfigured and no selected flow", async () => {
    state.tasks = [{ id: TASK_ID, projectId: PROJECT_ID, flowId: null }];

    const res = await invoke();
    const body = (await res.json()) as {
      launchability?: { launchable: boolean; reason: string };
      selectedFlowId?: string;
      flows?: Array<{ id: string; isTaskDefault: boolean }>;
    };

    expect(res.status).toBe(200);
    expect(body.launchability).toMatchObject({
      launchable: false,
      reason: "unconfigured",
    });
    expect(body.selectedFlowId).toBe("");
    expect(body.flows).toEqual([
      expect.objectContaining({ id: FLOW_1_ID, isTaskDefault: false }),
    ]);
  });

  it("returns edit/setup options for a selected flow with no enabled revision", async () => {
    state.flows = [
      { id: FLOW_1_ID, flowRefId: "bugfix", enabledRevisionId: null },
    ];

    const res = await invoke();
    const body = (await res.json()) as {
      launchability?: { launchable: boolean; reason: string };
      selectedFlowId?: string;
      flows?: Array<{ id: string; disabledReason: string }>;
      runners?: unknown[];
    };

    expect(res.status).toBe(200);
    expect(body.launchability).toMatchObject({
      launchable: false,
      reason: "no_revision",
    });
    expect(body.selectedFlowId).toBe(FLOW_1_ID);
    expect(body.runners).toEqual([
      expect.objectContaining({ id: "claude-platform" }),
      expect.objectContaining({ id: "codex-ready" }),
    ]);
  });

  it("does not mark an installed-but-not-enabled flow as launchable", async () => {
    state.flows = [
      {
        id: FLOW_1_ID,
        flowRefId: "bugfix",
        enabledRevisionId: REVISION_1_ID,
        enablementState: "Installed",
      },
    ];

    const res = await invoke();
    const body = (await res.json()) as {
      launchability?: { launchable: boolean; reason: string };
    };

    expect(res.status).toBe(200);
    expect(body.launchability).toMatchObject({
      launchable: false,
      reason: "not_enabled",
    });
  });

  it("returns a typed legacy incompatibility and no runner bypass", async () => {
    state.flow_revisions[0].manifest = {
      schemaVersion: 1,
      name: "Bugfix",
      steps: [{ id: "old", type: "cli", command: "true" }],
    };

    const res = await invoke();
    const body = (await res.json()) as {
      launchability?: {
        launchable: boolean;
        reason: string;
        incompatibilityReason: string | null;
      };
      sessions?: unknown[];
      runners?: unknown[];
      selectedRunnerId?: string;
      flows?: Array<{
        id: string;
        enabled: boolean;
        disabledReason: string | null;
        disabledReasonMessage: string | null;
      }>;
    };

    expect(res.status).toBe(200);
    expect(body.launchability).toEqual({
      launchable: false,
      reason: "incompatible",
      incompatibilityReason: LEGACY_STEPS_REFUSAL_MESSAGE,
      blockers: [],
    });
    expect(body.sessions).toEqual([]);
    expect(body.runners).toEqual([]);
    expect(body.selectedRunnerId).toBe("");
    expect(body.flows).toContainEqual(
      expect.objectContaining({
        id: FLOW_1_ID,
        enabled: false,
        disabledReason: "incompatible",
        disabledReasonMessage: LEGACY_STEPS_REFUSAL_MESSAGE,
      }),
    );
  });

  it("the triage verdict pre-fills runner, target branch, and promotion mode", async () => {
    state.tasks = [
      {
        id: TASK_ID,
        projectId: PROJECT_ID,
        flowId: FLOW_1_ID,
        runnerId: "codex-ready",
        targetBranch: "release",
        promotionMode: "pull_request",
      },
    ];

    const res = await invoke();
    const body = (await res.json()) as {
      selectedRunnerId?: string;
      defaultTargetBranch?: string;
      deliveryPolicyDefault?: { strategy: string; targetBranch: string };
    };

    expect(res.status).toBe(200);
    expect(body.selectedRunnerId).toBe("codex-ready");
    expect(body.defaultTargetBranch).toBe("release");
    expect(body.deliveryPolicyDefault).toMatchObject({
      strategy: "pull_request",
      targetBranch: "release",
    });
  });

  it("sets Cache-Control: private, no-store, rejects non-UUID query identifiers with 400, and conceals unauthorized or missing tasks as 404", async () => {
    const okRes = await invoke();

    expect(okRes.status).toBe(200);
    expect(okRes.headers.get("cache-control")).toBe("private, no-store");

    const badQueries: Record<string, string>[] = [
      { taskId: "not-a-uuid" },
      { flowId: "not-a-uuid" },
      { executionHostId: "host-1" },
      { relaunchOfRunId: "run-1" },
      { editorTarget: "agent:" },
      { editorTarget: "flow:\u0000" },
      { editorTarget: "flow:a b" },
      { editorTarget: "agent:" + "a".repeat(129) },
      { editorTarget: "unassigned", flowId: FLOW_1_ID },
      { editorTarget: "flow:" + FLOW_1_ID, runnerId: "codex-ready" },
    ];

    for (const badQuery of badQueries) {
      const badRes = await invoke(badQuery);

      expect(badRes.status).toBe(400);
      expect(badRes.headers.get("cache-control")).toBe("private, no-store");
    }

    for (const editorTarget of ["agent:unavailable", "flow:" + FLOW_2_ID]) {
      const hidden = await invoke({ editorTarget });

      expect(hidden.status).toBe(404);
      expect(await hidden.json()).toMatchObject({ details: { reason: "launch_not_found" } });
    }

    state.tasks = [];
    const missingTaskRes = await invoke();

    expect(missingTaskRes.status).toBe(404);
    expect(missingTaskRes.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(await missingTaskRes.json()).toMatchObject({
      details: { reason: "launch_not_found" },
    });

    seedBase();
    mocks.requireProjectActionForUser.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "forbidden"),
    );
    const unauthorizedRes = await invoke();

    expect(unauthorizedRes.status).toBe(404);
    expect(unauthorizedRes.headers.get("cache-control")).toBe(
      "private, no-store",
    );
    expect(await unauthorizedRes.json()).toMatchObject({
      details: { reason: "launch_not_found" },
    });
  });
});
