import { describe, expect, it, vi } from "vitest";

const loadRunnerCatalog = vi.hoisted(() => vi.fn());
const loadFlowRunnerBindings = vi.hoisted(() => vi.fn());
const loadProjectPlatformRunnerDefaults = vi.hoisted(() => vi.fn());

vi.mock("@/lib/acp-runners/catalog", () => ({
  loadRunnerCatalog,
  loadFlowRunnerBindings,
  loadProjectPlatformRunnerDefaults,
}));
vi.mock(import("@/lib/acp-runners/isolation-settings"), async (original) => ({
  ...(await original()),
  loadRunnerIsolationSettings: async ({ projectId, runnerIds }) => ({
    admissionState: "active" as const,
    platform: { revision: 1, policy: null },
    project: projectId ? { id: projectId, revision: 2, policy: null } : null,
    runners: new Map(
      runnerIds.map((id) => [id, { id, revision: 3, policy: null }]),
    ),
  }),
}));
vi.mock("@/lib/flows/graph/consensus/roles", async (original) => {
  const roles =
    await original<typeof import("@/lib/flows/graph/consensus/roles")>();

  return {
    ...roles,
    // These wiring cases use legacy portable resolution; the real parent
    // snapshot and role freshness contract is covered by the PG/Git primary.
    resolveConsensusRunnerForParent: roles.resolveConsensusRunnerSlot,
  };
});
vi.mock("@/lib/flows/graph/consensus/admission", () => ({
  prepareConsensusDraftAdmission: async (
    _db: unknown,
    selection: { runnerId: string | null },
  ) => ({
    snapshot: {
      version: 3,
      parent: { runnerId: selection.runnerId ?? "agent-runner" },
    },
  }),
}));

import {
  launchConsensusDraftRuns,
  type ConsensusDraftLaunchInput,
} from "@/lib/flows/graph/consensus/drafts";

function baseInput(
  db: unknown,
  rootDb: unknown = { root: true },
): ConsensusDraftLaunchInput {
  return {
    db,
    rootDb,
    projectId: "project-1",
    taskId: "task-1",
    flowRevisionId: null,
    runnerProfiles: undefined,
    runDefaultRunnerId: "runner-parent",
    parentRunId: "parent-run",
    rootRunId: "root-run",
    nodeId: "decide",
    nodeAttemptId: "attempt-1",
    round: 1,
    prompts: [
      { participantId: "architect", prompt: "Settle the release plan." },
      { participantId: "codex", prompt: "Settle the release plan." },
    ],
    participants: [
      { id: "architect", agent: "pkg:architect" },
      { id: "codex", runner: "runner-codex" },
    ],
    workspaceMode: "repo_read",
  } as ConsensusDraftLaunchInput;
}

function fakeDb(args: {
  existingRows?: unknown[][];
  runnerRows?: unknown[];
  parentMode?: "canonical_events_v1";
  inserts?: unknown[];
}): unknown {
  let selectCall = 0;

  const value = {
    execute: async () => undefined,
    select: (shape?: Record<string, unknown>) => ({
      from: () => ({
        where: () => {
          if (shape && "executionDataPlaneMode" in shape) {
            return Promise.resolve(
              args.parentMode
                ? [
                    {
                      executionDataPlaneMode: args.parentMode,
                      knowledgeAccess: null,
                      resultContract: null,
                    },
                  ]
                : [],
            );
          }
          const existing = args.existingRows?.[selectCall];

          selectCall += 1;

          return (
            existing ??
            (shape && "triggerPayload" in shape ? [] : (args.runnerRows ?? []))
          );
        },
      }),
    }),
    insert: () => ({
      values: (row: unknown) => {
        args.inserts?.push(row);

        return Promise.resolve();
      },
    }),
  };

  return {
    ...value,
    transaction: async (work: (tx: unknown) => Promise<unknown>) => work(value),
  };
}

describe("launchConsensusDraftRuns", () => {
  it("launches agent participants through launchAgentRun and runner participants without catalog agent rows", async () => {
    const inserts: unknown[] = [];
    const db = fakeDb({
      existingRows: [[], []],
      runnerRows: [
        {
          id: "runner-codex",
          adapter: "codex",
          capabilityAgent: "codex",
          model: "gpt-5-codex",
          provider: { kind: "openai" },
          permissionPolicy: "default",
          readinessStatus: "Ready",
          enabled: true,
        },
      ],
      parentMode: "canonical_events_v1",
      inserts,
    });

    loadRunnerCatalog.mockResolvedValue([
      {
        id: "runner-codex",
        adapter: "codex",
        capabilityAgent: "codex",
        model: "gpt-5-codex",
        providerKind: "openai",
        permissionPolicy: "default",
        enabled: true,
        ready: true,
      },
    ]);
    loadFlowRunnerBindings.mockResolvedValue([]);
    loadProjectPlatformRunnerDefaults.mockResolvedValue({
      project: { defaultRunnerId: null },
      platform: { defaultRunnerId: null },
    });

    const launchAgent = vi.fn(async () => ({
      runId: "agent-child",
      status: "Pending" as const,
    }));
    const tryStartRun = vi.fn(async () => ({ started: true as const }));
    const startAgentSession = vi.fn(async () => undefined);

    const result = await launchConsensusDraftRuns(baseInput(db), {
      launchAgent,
      startAgentSession,
      tryStartRun,
    });

    expect(launchAgent).toHaveBeenCalledWith(
      expect.objectContaining({
        agentId: "pkg:architect",
        parentRunId: "parent-run",
        rootRunId: "root-run",
        workspace: "repo_read",
        trigger: {
          source: "flow",
          payload: expect.objectContaining({
            kind: "consensus_draft",
            participantId: "architect",
            participantKind: "agent",
            prompt: "Settle the release plan.",
          }),
        },
      }),
    );
    expect(result).toEqual([
      {
        participantId: "architect",
        participantKind: "agent",
        runId: "agent-child",
        status: "Pending",
      },
      {
        participantId: "codex",
        participantKind: "runner",
        runId: expect.any(String),
        status: "Running",
      },
    ]);
    // M42 (ADR-114): the consensus child run + its single `default` run_sessions row.
    expect(inserts).toHaveLength(2);
    expect(inserts[1]).toMatchObject({
      runId: expect.any(String),
      sessionName: "default",
      runnerId: "runner-codex",
    });
    expect(inserts[0]).toMatchObject({
      runKind: "agent",
      executionDataPlaneMode: "canonical_events_v1",
      isolationCaptureVersion: 1,
      isolationDecisions: {
        slots: [
          {
            slot: "default",
            runnerId: "runner-codex",
            required: false,
            sourceRevisions: {
              project: { id: "project-1", revision: 2 },
              runner: { id: "runner-codex", revision: 3 },
            },
          },
        ],
        workspace: null,
      },
      agentId: null,
      status: "Pending",
      parentRunId: "parent-run",
      rootRunId: "root-run",
      triggerPayload: expect.objectContaining({
        kind: "consensus_draft",
        participantId: "codex",
        participantKind: "runner",
      }),
      delegationSnapshot: expect.objectContaining({
        kind: "runner",
        runnerId: "runner-codex",
        participantId: "codex",
        nodeAttemptId: "attempt-1",
      }),
    });
    expect(tryStartRun).toHaveBeenCalledWith(expect.any(String), { db });
  });

  it.each([
    ["missing", [{ participantId: "architect", prompt: "only one" }]],
    [
      "foreign",
      [
        { participantId: "architect", prompt: "a" },
        { participantId: "stranger", prompt: "b" },
      ],
    ],
    [
      "duplicate",
      [
        { participantId: "architect", prompt: "a" },
        { participantId: "architect", prompt: "b" },
      ],
    ],
  ])(
    "refuses a %s participant prompt as an engine invariant before any child exists",
    async (_case, prompts) => {
      const inserts: unknown[] = [];
      const launchAgent = vi.fn();

      await expect(
        launchConsensusDraftRuns(
          { ...baseInput(fakeDb({ inserts })), prompts },
          { launchAgent } as never,
        ),
      ).rejects.toMatchObject({
        code: "CRASH",
        details: { reason: "consensus_draft_prompt_map_invalid" },
      });
      expect(inserts).toEqual([]);
      expect(launchAgent).not.toHaveBeenCalled();
    },
  );

  it("does not relaunch an already recorded participant draft", async () => {
    const db = fakeDb({
      existingRows: [
        [
          {
            id: "existing-child",
            agentId: "pkg:architect",
            status: "Running",
            triggerPayload: {
              kind: "consensus_draft",
              participantKind: "agent",
              prompt: "Settle the release plan.",
            },
          },
        ],
      ],
    });
    const input = {
      ...baseInput(db),
      participants: [{ id: "architect", agent: "pkg:architect" }],
      prompts: [
        { participantId: "architect", prompt: "Settle the release plan." },
      ],
    } as ConsensusDraftLaunchInput;
    const launchAgent = vi.fn();

    const result = await launchConsensusDraftRuns(input, { launchAgent });

    expect(launchAgent).not.toHaveBeenCalled();
    expect(result).toEqual([
      {
        participantId: "architect",
        participantKind: "agent",
        runId: "existing-child",
        status: "Running",
      },
    ]);
  });

  // The draft child outlives its parent's traversal: the coordinator parks and
  // releases its execution assignment right after fan-out, and every statement
  // on the traversal handle then dies with FlowDriverClaimLost — before the
  // child's session is ever created. Row creation stays on the traversal
  // handle (it must serialize with the parent's claim); the dispatch must not.
  it("dispatches the runner draft session on the root database handle, not the traversal handle", async () => {
    const db = fakeDb({
      existingRows: [[]],
      runnerRows: [
        {
          id: "runner-codex",
          adapter: "codex",
          capabilityAgent: "codex",
          model: "gpt-5-codex",
          provider: { kind: "openai" },
          permissionPolicy: "default",
          readinessStatus: "Ready",
          enabled: true,
        },
      ],
      parentMode: "canonical_events_v1",
    });
    const rootDb = { root: true };

    loadRunnerCatalog.mockResolvedValue([
      {
        id: "runner-codex",
        adapter: "codex",
        capabilityAgent: "codex",
        model: "gpt-5-codex",
        providerKind: "openai",
        permissionPolicy: "default",
        enabled: true,
        ready: true,
      },
    ]);
    loadFlowRunnerBindings.mockResolvedValue([]);
    loadProjectPlatformRunnerDefaults.mockResolvedValue({
      project: { defaultRunnerId: null },
      platform: { defaultRunnerId: null },
    });

    const tryStartRun = vi.fn(async () => ({ started: true as const }));
    const startAgentSession = vi.fn(async () => undefined);
    const input = {
      ...baseInput(db, rootDb),
      participants: [{ id: "codex", runner: "runner-codex" }],
      prompts: [{ participantId: "codex", prompt: "Settle the release plan." }],
    } as ConsensusDraftLaunchInput;

    await launchConsensusDraftRuns(input, { startAgentSession, tryStartRun });
    // The dispatch rides a microtask so the fan-out returns first.
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(tryStartRun).toHaveBeenCalledWith(expect.any(String), { db });
    expect(startAgentSession).toHaveBeenCalledTimes(1);
    expect(startAgentSession).toHaveBeenCalledWith(expect.any(String), {
      db: rootDb,
    });
  });
});
