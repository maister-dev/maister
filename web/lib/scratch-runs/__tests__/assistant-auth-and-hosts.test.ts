import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireActiveSessionMock,
  assertHoldsLockMock,
  buildFollowUpMock,
  deleteSessionIfLiveMock,
  markCrashedMock,
  getDbMock,
} = vi.hoisted(() => ({
  requireActiveSessionMock: vi.fn(),
  assertHoldsLockMock: vi.fn(),
  buildFollowUpMock: vi.fn(),
  deleteSessionIfLiveMock: vi.fn(),
  markCrashedMock: vi.fn(),
  getDbMock: vi.fn(),
}));

vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    requireActiveSession: requireActiveSessionMock,
  };
});

vi.mock("@/lib/db/client", () => ({
  getDb: getDbMock,
}));

vi.mock("@/lib/local-packages/lock", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/local-packages/lock")>();

  return {
    ...actual,
    assertHoldsLock: assertHoldsLockMock,
  };
});

vi.mock("@/lib/studio/flow-assistant/context", async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import("@/lib/studio/flow-assistant/context")
    >();

  return {
    ...actual,
    buildFlowAssistantFollowUpContext: buildFollowUpMock,
  };
});

vi.mock("@/lib/scratch-runs/service-types", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/scratch-runs/service-types")>();

  return {
    ...actual,
    deleteScratchSupervisorSessionIfLive: deleteSessionIfLiveMock,
  };
});

import { MaisterError } from "@/lib/errors";
import { failScratchMessageTurn } from "@/lib/scratch-runs/crash-and-retry";
import { sendLocalPackageAssistantMessage } from "@/lib/scratch-runs/local-package-assistant";

describe("local package assistant auth ordering and injected executionHosts forwarding", () => {
  beforeEach(() => {
    requireActiveSessionMock.mockReset();
    assertHoldsLockMock.mockReset();
    buildFollowUpMock.mockReset();
    deleteSessionIfLiveMock.mockReset().mockResolvedValue(undefined);
    markCrashedMock.mockReset();
    getDbMock.mockReset();
  });

  it("sendLocalPackageAssistantMessage authenticates before touching DB, lock, or package files", async () => {
    requireActiveSessionMock.mockRejectedValueOnce(
      new MaisterError("UNAUTHORIZED", "sign-in required"),
    );

    await expect(
      sendLocalPackageAssistantMessage({
        runId: "run-1",
        body: {
          localPackageId: "pkg-1",
          sessionId: "sess-1",
          content: "hello",
          intent: "auto",
        },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(getDbMock).not.toHaveBeenCalled();
    expect(assertHoldsLockMock).not.toHaveBeenCalled();
    expect(buildFollowUpMock).not.toHaveBeenCalled();
  });

  it("sendLocalPackageAssistantMessage rejects non-owner before checking package lock or reading package files", async () => {
    requireActiveSessionMock.mockResolvedValueOnce({
      id: "attacker-user",
      role: "member",
    });
    getDbMock.mockReturnValue({
      select: () => ({
        from: () => ({
          where: async () => [
            {
              id: "run-1",
              runKind: "scratch",
              localPackageId: "pkg-1",
              createdByUserId: "owner-user",
              status: "Running",
            },
          ],
        }),
      }),
    });

    await expect(
      sendLocalPackageAssistantMessage({
        runId: "run-1",
        body: {
          localPackageId: "pkg-1",
          sessionId: "sess-1",
          content: "hello",
          intent: "auto",
        },
      }),
    ).rejects.toMatchObject({ code: "UNAUTHORIZED" });

    expect(assertHoldsLockMock).not.toHaveBeenCalled();
    expect(buildFollowUpMock).not.toHaveBeenCalled();
  });

  it("failScratchMessageTurn forwards caller-injected executionHosts to deleteScratchSupervisorSessionIfLive", async () => {
    const injectedHosts = { executionFor: vi.fn() } as never;
    const fakeDb = {
      transaction: vi.fn().mockRejectedValue(new Error("skip-tx-in-unit")),
    };

    await failScratchMessageTurn({
      db: fakeDb as never,
      runId: "run-1",
      messageId: "msg-1",
      hostSessionId: "host-sess-1",
      isLocalPackageAssistant: true,
      executionHosts: injectedHosts,
      err: new Error("turn crash"),
    });

    expect(deleteSessionIfLiveMock).toHaveBeenCalledWith(
      "host-sess-1",
      "run-1",
      injectedHosts,
      fakeDb,
    );
  });
});
