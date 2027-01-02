import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { lockCurrentSessionAssignmentMock } = vi.hoisted(() => ({
  lockCurrentSessionAssignmentMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/execution-host/session-binding", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/execution-host/session-binding")
  >()),
  lockCurrentSessionAssignment: lockCurrentSessionAssignmentMock,
}));

import { admitInitialAgentPrompt } from "@/lib/agents/initial-prompt-admission";
import { PromptOwnerInvariantError } from "@/lib/execution-host/prompt-owner-errors";

function fakeTx(rowsQueue: unknown[][]): Db {
  let call = 0;
  const nextRows = () => rowsQueue[call++] ?? [];

  return {
    select: () => ({
      from: () => {
        const result = nextRows();
        const chain = {
          where: () => {
            const whereChain = {
              for: () => ({
                limit: () => Promise.resolve(result),
              }),
              then: (resolve: (v: unknown) => void) => resolve(result),
            };

            return whereChain;
          },
          innerJoin: () => ({
            where: () => ({
              for: () => ({
                limit: () => Promise.resolve(result),
              }),
            }),
          }),
        };

        return chain;
      },
    }),
  } as unknown as Db;
}

function fakeClient(): BoundClient {
  return {
    assignment: {
      id: "asgn-1",
      runId: "run-1",
      epoch: 1,
      executionHostId: "host-1",
    },
  } as unknown as BoundClient;
}

describe("initial-prompt-admission pure leaf", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("fails closed when run.companyId is non-null and verifyCompanyRun is absent", async () => {
    lockCurrentSessionAssignmentMock.mockResolvedValue({
      id: "asgn-1",
      epoch: 1,
      executionHostId: "host-1",
      placementReason: "launch",
    });
    const tx = fakeTx([
      [
        {
          id: "run-1",
          runKind: "agent",
          status: "Running",
          companyId: "co-1",
          agentConversationId: null,
        },
      ],
    ]);

    await expect(
      admitInitialAgentPrompt(tx, fakeClient(), "sess-1"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PromptOwnerInvariantError &&
        err.details?.causeCode === "company_session_context_required",
    );
  });

  it("invokes verifyCompanyRun when provided and admits the initial prompt", async () => {
    lockCurrentSessionAssignmentMock.mockResolvedValue({
      id: "asgn-1",
      epoch: 1,
      executionHostId: "host-1",
      placementReason: "launch",
    });
    const tx = fakeTx([
      [
        {
          id: "run-1",
          runKind: "agent",
          status: "Running",
          companyId: "co-1",
          agentConversationId: null,
        },
      ],
      [
        {
          session: { id: "rs-1" },
          incarnation: { id: "inc-1" },
        },
      ],
    ]);
    const verifyCompanyRun = vi.fn(async () => {});

    const admitted = await admitInitialAgentPrompt(tx, fakeClient(), "sess-1", {
      verifyCompanyRun,
    });

    expect(verifyCompanyRun).toHaveBeenCalledWith(tx, "run-1");
    expect(admitted).toMatchObject({
      owner: {
        kind: "agent_turn",
        ref: {
          variant: "initial",
          runId: "run-1",
          assignmentId: "asgn-1",
          runSessionId: "rs-1",
          incarnationId: "inc-1",
        },
      },
    });
  });

  it("forbids legacy_backfill placement on private conversation turns", async () => {
    lockCurrentSessionAssignmentMock.mockResolvedValue({
      id: "asgn-1",
      epoch: 1,
      executionHostId: "host-1",
      placementReason: "legacy_backfill",
    });
    const tx = fakeTx([
      [
        {
          id: "run-1",
          runKind: "agent",
          status: "Running",
          companyId: null,
          agentConversationId: "conv-1",
        },
      ],
      [
        {
          session: { id: "rs-1" },
          incarnation: { id: "inc-1" },
        },
      ],
    ]);

    await expect(
      admitInitialAgentPrompt(tx, fakeClient(), "sess-1"),
    ).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof PromptOwnerInvariantError &&
        err.details?.causeCode === "agent_initial_admission_generation",
    );
  });
});
