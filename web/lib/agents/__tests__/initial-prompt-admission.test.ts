import type { BoundClient } from "@/lib/execution-host/client";
import type { Db } from "@/lib/execution-host/db";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { lockCurrentSessionAssignmentMock, workEventPageMock } = vi.hoisted(
  () => ({
    lockCurrentSessionAssignmentMock: vi.fn(),
    workEventPageMock: vi.fn(),
  }),
);

vi.mock("server-only", () => ({}));
vi.mock("@/lib/execution-host/session-binding", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("@/lib/execution-host/session-binding")
  >()),
  lockCurrentSessionAssignment: lockCurrentSessionAssignmentMock,
}));
vi.mock("@/lib/agents/work-outcome-pages", () => ({
  workEventPage: workEventPageMock,
}));

import { admitInitialAgentPrompt } from "@/lib/agents/initial-prompt-admission";
import { readWorkClosurePage } from "@/lib/agents/work-outcome-events";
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

describe("work-outcome-events artifactVersion 512-char bound", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retains a valid 300-character artifactVersion without downgrading current to false", async () => {
    const longVersion = `set:${"a".repeat(296)}`;

    workEventPageMock.mockResolvedValue({
      items: [
        {
          id: "act-1",
          at: "2027-01-01T12:00:00.000Z",
          runId: "run-1",
          actor: { type: "user", id: "user-1" },
          cause: "non_code_acceptance",
          current: true,
          targetRevision: 2,
          acceptance: {
            actorUserId: "user-1",
            acceptedAt: "2027-01-01T12:00:00.000Z",
            targetRevision: 2,
            resultRevision: 1,
            resultSha256: "b".repeat(64),
            artifactVersion: longVersion,
          },
        },
      ],
      nextCursor: null,
      truncated: false,
    });

    const page = await readWorkClosurePage({} as Db, {
      projectId: "p1",
      agentId: "pkg:a",
      taskId: "t1",
      userId: "u1",
      highWater: "2027-01-01T13:00:00.000Z",
      allowedRunIds: ["run-1"],
      identity: {
        kind: "user",
        user: {
          id: "u1",
          role: "admin",
        },
      },
      limit: 20,
      cursor: null,
    } as never);

    expect(page.items).toHaveLength(1);
    expect(page.items[0]).toMatchObject({
      activityId: "act-1",
      current: true,
      acceptance: {
        artifactVersion: longVersion,
        targetRevision: 2,
      },
    });
  });
});
