import type { Db } from "@/lib/execution-host/db";

import { beforeEach, describe, expect, it, vi } from "vitest";

const { workEventPageMock } = vi.hoisted(() => ({
  workEventPageMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/agents/work-outcome-pages", () => ({
  workEventPage: workEventPageMock,
}));

import { readWorkClosurePage } from "@/lib/agents/work-outcome-events";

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
