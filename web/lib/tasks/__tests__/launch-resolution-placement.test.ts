import { beforeEach, describe, expect, it, vi } from "vitest";

const mockResolveFlowRef = vi.hoisted(() => vi.fn());
const mockSelectedTaskLaunchRevision = vi.hoisted(() => vi.fn());
const mockAssertFlowLaunchable = vi.hoisted(() => vi.fn());
const mockParseManifest = vi.hoisted(() => vi.fn());
const mockAssertProjectFlowCapabilities = vi.hoisted(() => vi.fn());
const mockRequireReadyDeclaredFlowRunner = vi.hoisted(() => vi.fn());
const mockReadFlowRunnerBinding = vi.hoisted(() => vi.fn());
const mockLoadProjectRunnerCatalog = vi.hoisted(() => vi.fn());
const mockLoadFlowRunnerBindings = vi.hoisted(() => vi.fn());
const mockInspectFlowRunners = vi.hoisted(() => vi.fn());
const mockResolveConsensusAgentSlots = vi.hoisted(() => vi.fn());
const mockAssertFlowStaticEnforcement = vi.hoisted(() => vi.fn());
const mockResolveTaskLaunchCapabilities = vi.hoisted(() => vi.fn());

vi.mock("@/lib/flows/resolve-flow-ref", () => ({
  resolveFlowRef: mockResolveFlowRef,
}));
vi.mock("@/lib/tasks/launch-package-selection", () => ({
  selectedTaskLaunchRevision: mockSelectedTaskLaunchRevision,
}));
vi.mock("@/lib/flows/launchability-gate", () => ({
  assertFlowLaunchable: mockAssertFlowLaunchable,
}));
vi.mock("@/lib/flows/manifest-parser", () => ({
  parseExecutableStoredFlowManifest: mockParseManifest,
}));
vi.mock("@/lib/flows/project-capability-refs", () => ({
  assertProjectFlowCapabilities: mockAssertProjectFlowCapabilities,
}));
vi.mock("@/lib/acp-runners/declared-flow-runner", () => ({
  requireReadyDeclaredFlowRunner: mockRequireReadyDeclaredFlowRunner,
  readFlowRunnerBinding: mockReadFlowRunnerBinding,
}));
vi.mock("@/lib/acp-runners/catalog", () => ({
  loadProjectRunnerCatalog: mockLoadProjectRunnerCatalog,
  loadFlowRunnerBindings: mockLoadFlowRunnerBindings,
}));
vi.mock("@/lib/acp-runners/flow-preflight", () => ({
  inspectFlowRunners: mockInspectFlowRunners,
}));
vi.mock("@/lib/flows/graph/consensus/agent-slots", () => ({
  resolveConsensusAgentSlots: mockResolveConsensusAgentSlots,
}));
vi.mock("@/lib/acp-runners/enforcement-preflight", () => ({
  assertFlowStaticEnforcement: mockAssertFlowStaticEnforcement,
}));
vi.mock("@/lib/tasks/launch-capabilities", () => ({
  resolveTaskLaunchCapabilities: mockResolveTaskLaunchCapabilities,
}));

import {
  executionHosts,
  flowRevisions,
  flows,
  platformAcpRunners,
  platformRuntimeSettings,
  projects,
  tasks,
} from "@/lib/db/schema";
import { resolveFlowLaunchSettings } from "@/lib/tasks/launch-resolution";

const localProject = {
  id: "proj-1",
  sourceKind: "local",
  defaultExecutionHostId: null,
  executionHostAutoPlacement: false,
  mainBranch: "main",
  defaultRunnerId: "runner-1",
  promotionMode: "pr",
  deliveryPolicyDefault: null,
  executionPolicyDefault: null,
  repoUrl: null,
  publicBranchTemplate: null,
  autonomousCompletion: null,
  autonomousCompletionRevision: 0,
} as never;

const sampleTask = {
  id: "task-1",
  projectId: "proj-1",
  flowId: "flow-1",
  runnerId: null,
  baseBranch: "main",
  targetBranch: "main",
  promotionMode: null,
  executionPolicy: null,
} as never;

const sampleFlow = {
  id: "flow-1",
  projectId: "proj-1",
  flowRefId: "pkg/consensus-flow",
  enabledRevisionId: "rev-1",
  enablementState: "enabled",
  trustStatus: "trusted",
};

const sampleRevision = {
  id: "rev-1",
  flowRefId: "pkg/consensus-flow",
  resolvedRevision: "1.0.0",
  manifest: { nodes: [] },
  manifestDigest: "m".repeat(64),
  defaultRunnerId: null,
  source: "package",
  packageStatus: "Installed",
  setupStatus: "pending",
  execTrust: "trusted",
};

const runnerSnapshot = {
  id: "runner-1",
  adapter: "codex",
  capabilityAgent: "codex",
  model: "gpt-5",
  env: {},
  provider: { kind: "openai" },
  permissionPolicy: "default",
};

function createFakeDb(hostRow: Record<string, unknown> | null) {
  return {
    select: vi.fn(() => ({
      from: (table: unknown) => {
        let rows: unknown[] = [];

        if (table === flows) rows = [sampleFlow];
        else if (table === flowRevisions) rows = [sampleRevision];
        else if (table === platformRuntimeSettings)
          rows = [
            {
              id: "singleton",
              defaultRunnerId: "runner-1",
              revision: 0n,
              policy: null,
              admissionState: "prepare",
            },
          ];
        else if (table === projects)
          rows = [{ id: "proj-1", revision: 0n, policy: null }];
        else if (table === platformAcpRunners)
          rows = [{ id: "runner-1", revision: 0n, policy: null }];
        else if (table === executionHosts) rows = hostRow ? [hostRow] : [];
        else if (table === tasks) rows = [{ task: sampleTask, project: localProject }];

        const chain: Record<string, unknown> = {
          innerJoin: () => chain,
          where: () => chain,
          orderBy: () => chain,
          limit: () => Promise.resolve(rows),
          for: () => Promise.resolve(rows),
          then: (
            onFulfilled?: (v: unknown[]) => unknown,
            onRejected?: (r: unknown) => unknown,
          ) => Promise.resolve(rows).then(onFulfilled, onRejected),
        };

        return chain;
      },
    })),
  };
}

describe("resolveFlowLaunchSettings Task Launch v2 placement parity", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockResolveFlowRef.mockResolvedValue({ ok: true, flowId: sampleFlow.id });
    mockSelectedTaskLaunchRevision.mockResolvedValue({
      revision: sampleRevision,
      packageInstallId: "pkg-install-1",
    });
    mockParseManifest.mockReturnValue({
      nodes: [
        {
          id: "c1",
          type: "consensus",
          participants: [{ kind: "agent", agent: "reviewer" }],
        },
      ],
    });
    mockAssertProjectFlowCapabilities.mockResolvedValue(undefined);
    mockRequireReadyDeclaredFlowRunner.mockResolvedValue(null);
    mockReadFlowRunnerBinding.mockResolvedValue(null);
    mockLoadFlowRunnerBindings.mockResolvedValue([]);
    mockLoadProjectRunnerCatalog.mockResolvedValue([
      { ...runnerSnapshot, enabled: true, ready: true },
    ]);
    mockInspectFlowRunners.mockReturnValue({
      primarySessionName: "default",
      sessions: [
        {
          sessionName: "default",
          slotKey: "default",
          label: "default",
          status: "resolved",
          resolution: {
            runnerId: "runner-1",
            runnerSnapshot,
            runnerResolutionTier: "platform_default",
          },
        },
      ],
      consensus: [],
    });
    mockResolveConsensusAgentSlots.mockResolvedValue([
      {
        slotKey: "consensus:c1:agent:reviewer",
        label: "reviewer",
        status: "resolved",
        resolution: {
          runnerId: "runner-1",
          runnerSnapshot,
          runnerResolutionTier: "platform_default",
        },
      },
    ]);
    mockResolveTaskLaunchCapabilities.mockResolvedValue({
      capabilityResolutionDigest: "c".repeat(64),
      capabilitiesSnapshot: {},
    });
  });

  it("honors v2 placement pinned to an outbound host on a local project with consensus agent slots", async () => {
    const db = createFakeDb({
      id: "host-outbound-1",
      hostKey: "remote-sup-1",
      kind: "outbound",
      capabilities: { workspaceProtocol: [1] },
    });

    const settings = await resolveFlowLaunchSettings(
      db as never,
      sampleTask,
      localProject,
      {
        flowId: sampleFlow.id,
        placement: { kind: "pinned", executionHostId: "host-outbound-1" },
      },
    );

    expect(mockAssertFlowLaunchable).toHaveBeenCalledWith(
      sampleFlow.flowRefId,
      sampleFlow,
      sampleRevision,
      "selectedHost",
    );
    expect(mockLoadProjectRunnerCatalog).toHaveBeenCalledWith(
      db,
      {
        sourceKind: "local",
        defaultExecutionHostId: "host-outbound-1",
        executionHostAutoPlacement: false,
      },
      { executionHostId: "host-outbound-1" },
    );
    expect(mockResolveConsensusAgentSlots).toHaveBeenCalledOnce();
    expect(settings.sessions.map((s) => s.sessionName)).toEqual([
      "default",
      "consensus:c1:agent:reviewer",
    ]);
  });

  it("honors v2 placement anyEligible on a local project with consensus agent slots", async () => {
    const db = createFakeDb(null);

    const settings = await resolveFlowLaunchSettings(
      db as never,
      sampleTask,
      localProject,
      {
        flowId: sampleFlow.id,
        placement: { kind: "anyEligible" },
      },
    );

    expect(mockAssertFlowLaunchable).toHaveBeenCalledWith(
      sampleFlow.flowRefId,
      sampleFlow,
      sampleRevision,
      "selectedHost",
    );
    expect(mockLoadProjectRunnerCatalog).toHaveBeenCalledWith(
      db,
      {
        sourceKind: "local",
        defaultExecutionHostId: null,
        executionHostAutoPlacement: true,
      },
      { executionHostId: null },
    );
    expect(mockResolveConsensusAgentSlots).toHaveBeenCalledOnce();
    expect(settings.sessions.map((s) => s.sessionName)).toEqual([
      "default",
      "consensus:c1:agent:reviewer",
    ]);
  });

  it("keeps manager setup and omits consensus agent slots when no v2 placement is specified on a local project", async () => {
    const db = createFakeDb(null);

    const settings = await resolveFlowLaunchSettings(
      db as never,
      sampleTask,
      localProject,
      { flowId: sampleFlow.id },
    );

    expect(mockAssertFlowLaunchable).toHaveBeenCalledWith(
      sampleFlow.flowRefId,
      sampleFlow,
      sampleRevision,
      "manager",
    );
    expect(mockResolveConsensusAgentSlots).not.toHaveBeenCalled();
    expect(settings.sessions.map((s) => s.sessionName)).toEqual(["default"]);
  });
});
