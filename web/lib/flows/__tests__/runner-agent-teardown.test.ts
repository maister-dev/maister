import { beforeEach, describe, expect, it, vi } from "vitest";

const mockAdmitNodePrompt = vi.hoisted(() => vi.fn());
const mockRecordDispatchedPrompt = vi.hoisted(() => vi.fn());
const mockWaitForPromptIncarnation = vi.hoisted(() => vi.fn());
const mockFindOwnedPrompt = vi.hoisted(() => vi.fn());
const mockLoadRunPrompt = vi.hoisted(() => vi.fn());

vi.mock("@/lib/flows/graph/node-prompt-owner", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/flows/graph/node-prompt-owner")
    >();

  return {
    ...actual,
    admitNodePrompt: mockAdmitNodePrompt,
  };
});

vi.mock("@/lib/flows/graph/prompt-record", () => ({
  recordDispatchedPrompt: mockRecordDispatchedPrompt,
  promptDispatchKey: vi.fn(() => "dispatch-key"),
}));

vi.mock("@/lib/flows/graph/prompt-owner", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/flows/graph/prompt-owner")>();

  return {
    ...actual,
    waitForPromptIncarnation: mockWaitForPromptIncarnation,
  };
});

vi.mock("@/lib/execution-host/prompt-owners", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/execution-host/prompt-owners")
    >();

  return {
    ...actual,
    findOwnedPrompt: mockFindOwnedPrompt,
  };
});

vi.mock("@/lib/execution-host/deliverer", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/execution-host/deliverer")>();

  return {
    ...actual,
    waitForPromptOwnerApplication: vi.fn().mockResolvedValue({
      stopReason: "end_turn",
      meta: null,
    }),
  };
});

import { executionAssignments, executionCommands, nodeAttempts } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { FlowPromptContinuationPending } from "@/lib/flows/graph/prompt-owner";
import { runAgentStep } from "@/lib/flows/runner-agent";

function createFakeDb(commandId: string) {
  let promptDispatched = false;
  const makeSelectChain = (rows: unknown[]) => {
    const chain: Record<string, unknown> = {
      innerJoin: () => chain,
      leftJoin: () => chain,
      where: () => chain,
      orderBy: () => chain,
      for: () => Promise.resolve(rows),
      limit: () => Promise.resolve(rows),
      then: (
        onFulfilled?: (v: unknown[]) => unknown,
        onRejected?: (r: unknown) => unknown,
      ) => Promise.resolve(rows).then(onFulfilled, onRejected),
    };

    return chain;
  };

  return {
    markPromptDispatched: () => {
      promptDispatched = true;
    },
    select: vi.fn((shape?: Record<string, unknown>) => ({
      from: (table: unknown) => {
        if (table === executionAssignments) {
          return makeSelectChain([
            {
              id: "assign-1",
              runId: "run-1",
              state: "active",
              epoch: 1,
            },
          ]);
        }
        if (table === executionCommands) {
          return makeSelectChain(
            promptDispatched
              ? [
                  {
                    id: commandId,
                    runId: "run-1",
                    executionAssignmentId: "assign-1",
                    applicationState: "applied",
                    completionAppliedAt: new Date(),
                    state: "succeeded",
                  },
                ]
              : [],
          );
        }
        if (
          table === nodeAttempts &&
          shape &&
          "attempt" in shape &&
          "run" in shape &&
          "command" in shape
        ) {
          return makeSelectChain([
            {
              attempt: {
                id: "attempt-1",
                nodeId: "step-1",
                executionAssignmentId: "assign-1",
                actionCompletion: {
                  commandId,
                  promptOrdinal: 1,
                  result: {
                    ok: true,
                    stdout: "invalid json output",
                    vars: {},
                    durationMs: 42,
                  },
                  originalOutput: "invalid json output",
                },
              },
              run: {
                id: "run-1",
                status: "Running",
                currentStepId: "step-1",
                executionAssignmentId: "assign-1",
              },
              command: {
                id: commandId,
                runId: "run-1",
                executionAssignmentId: "assign-1",
                applicationState: "applied",
              },
            },
          ]);
        }

        return makeSelectChain([]);
      },
    })),
    update: vi.fn(() => ({
      set: () => ({
        where: () => ({
          returning: () => Promise.resolve([{ id: "attempt-1" }]),
          then: (onFulfilled?: (v: unknown) => unknown) =>
            Promise.resolve(undefined).then(onFulfilled),
        }),
      }),
    })),
    transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) =>
      fn({
        select: () => ({ from: () => makeSelectChain([]) }),
      }),
    ),
  };
}

function createExecution(opts: {
  hostKind: "outbound" | "local_direct";
  deleteSessionImpl: () => Promise<void>;
  commandId: string;
  onPromptSent?: () => void;
}) {
  const client = {
    assignment: { id: "assign-1", runId: "run-1", epoch: 1 },
    host: {
      id: "host-1",
      hostKey: "sup-1",
      kind: opts.hostKind,
      capabilities: { workspaceProtocol: opts.hostKind === "outbound" ? [1] : [] },
    },
    createOwnedSession: vi.fn().mockResolvedValue({
      sessionId: "sess-1",
      hostSessionId: "host-sess-1",
      acpSessionId: "acp-sess-1",
      commandId: "cmd-create-1",
    }),
    prompt: vi.fn().mockImplementation(async () => {
      opts.onPromptSent?.();

      return {
        commandId: opts.commandId,
        sessionId: "host-sess-1",
      };
    }),
    waitForPrompt: vi.fn().mockResolvedValue({
      stopReason: "end_turn",
      meta: null,
    }),
    deleteSession: vi.fn(opts.deleteSessionImpl),
  };

  const admin = {
    streamSession: async function* () {
      // Empty stream — completion arrives through waitForPromptOwnerApplication.
    },
  };

  return { client, admin };
}

function baseCtx(opts: { db: unknown; worktreePath: string | undefined }) {
  return {
    runtimeRoot: "/tmp/runtime",
    projectSlug: "proj-1",
    runId: "run-1",
    stepId: "step-1",
    nodeAttemptId: "attempt-1",
    promptOwner: {
      variant: "node" as const,
      nodeId: "step-1",
      nodeAttemptId: "attempt-1",
      promptOrdinal: 1,
    },
    worktreePath: opts.worktreePath,
    executor: {
      id: "runner-1",
      agent: "codex" as const,
      model: "gpt-5",
    },
    sessionName: "default",
    context: {
      run: { id: "run-1", projectId: "proj-1", branch: "main", baseBranch: "main" },
      task: { id: "task-1", title: "Test", description: "" },
      inputs: {},
      steps: {},
    } as never,
    db: opts.db,
  };
}

describe("runNewSession host-owned deleteSession teardown", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockFindOwnedPrompt.mockResolvedValue(null);
    mockRecordDispatchedPrompt.mockResolvedValue(undefined);
    mockWaitForPromptIncarnation.mockResolvedValue("inc-1");
    mockAdmitNodePrompt.mockResolvedValue({
      id: "cmd-prompt-1",
      state: "queued",
      applicationState: "pending",
    });
    mockLoadRunPrompt.mockResolvedValue(undefined);
  });

  it("yields FlowPromptContinuationPending on host-owned workspace when deleteSession fails after applied nodeCompletion", async () => {
    const db = createFakeDb("cmd-prompt-1");
    const execution = createExecution({
      hostKind: "outbound",
      commandId: "cmd-prompt-1",
      onPromptSent: db.markPromptDispatched,
      deleteSessionImpl: async () => {
        throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transient teardown disconnect");
      },
    });

    await expect(
      runAgentStep(
        { id: "step-1", type: "agent", mode: "new-session", prompt: "Do work" },
        baseCtx({ db, worktreePath: undefined }),
        execution as never,
      ),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(FlowPromptContinuationPending);
      expect((err as FlowPromptContinuationPending).details?.commandId).toBe(
        "cmd-prompt-1",
      );
      expect((err as FlowPromptContinuationPending).cause).toMatchObject({
        code: "EXECUTOR_UNAVAILABLE",
        message: "Transient teardown disconnect",
      });

      return true;
    });
    expect(execution.client.deleteSession).toHaveBeenCalledWith("host-sess-1");
  });

  it("keeps deleteSession failure non-fatal on legacy local worktree workspaces", async () => {
    const db = createFakeDb("cmd-prompt-1");
    const execution = createExecution({
      hostKind: "local_direct",
      commandId: "cmd-prompt-1",
      onPromptSent: db.markPromptDispatched,
      deleteSessionImpl: async () => {
        throw new MaisterError("EXECUTOR_UNAVAILABLE", "Transient teardown disconnect");
      },
    });

    const result = await runAgentStep(
      { id: "step-1", type: "agent", mode: "new-session", prompt: "Do work" },
      baseCtx({ db, worktreePath: "/tmp/legacy-worktree" }),
      execution as never,
    );

    expect(result.ok).toBe(true);
    expect(execution.client.deleteSession).toHaveBeenCalledWith("host-sess-1");
  });

  it("does not turn an assignment_fenced deleteSession failure into FlowPromptContinuationPending", async () => {
    const db = createFakeDb("cmd-prompt-1");
    const execution = createExecution({
      hostKind: "outbound",
      commandId: "cmd-prompt-1",
      onPromptSent: db.markPromptDispatched,
      deleteSessionImpl: async () => {
        throw new MaisterError("CONFLICT", "Fenced", {
          details: { reason: "assignment_fenced" },
        });
      },
    });

    const result = await runAgentStep(
      { id: "step-1", type: "agent", mode: "new-session", prompt: "Do work" },
      baseCtx({ db, worktreePath: undefined }),
      execution as never,
    );

    expect(result.ok).toBe(true);
  });
});
