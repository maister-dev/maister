import { beforeEach, describe, expect, it, vi } from "vitest";

const { allocateLocalWorktreeMock, buildAdmittedRunRowMock, persistMock } =
  vi.hoisted(() => ({
    allocateLocalWorktreeMock: vi.fn(),
    buildAdmittedRunRowMock: vi.fn(),
    persistMock: vi.fn(),
  }));

vi.mock("@/lib/agents/admission-worktree", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agents/admission-worktree")>();

  return {
    ...actual,
    allocateLocalWorktreeIfNeeded: allocateLocalWorktreeMock,
  };
});

vi.mock("@/lib/agents/admission-persist", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("@/lib/agents/admission-persist")>();

  return {
    ...actual,
    buildAdmittedRunRow: buildAdmittedRunRowMock,
    persistAdmittedAgentRunTx: persistMock,
  };
});

import { allocateAndPersistAdmittedRun } from "@/lib/agents/admission";
import { releaseDriverSessionResources } from "@/lib/agents/session-driver";

describe("agent admission allocation ordering and session driver cleanup", () => {
  beforeEach(() => {
    allocateLocalWorktreeMock.mockReset();
    buildAdmittedRunRowMock.mockReset();
    persistMock.mockReset();
  });

  it("allocateAndPersistAdmittedRun executes buildAdmittedRunRow before allocateLocalWorktreeIfNeeded so DB failure never leaks a local git worktree", async () => {
    buildAdmittedRunRowMock.mockRejectedValueOnce(
      new Error("ambient brain lookup failed"),
    );

    await expect(
      allocateAndPersistAdmittedRun(
        {} as never,
        {
          input: {},
          ctx: { project: { slug: "demo" } },
          replacementEvent: false,
          eventClaim: null,
          isShared: false,
          runId: "run-1",
          workspace: "worktree",
          hostPreparesWorkspace: false,
        } as never,
      ),
    ).rejects.toThrow("ambient brain lookup failed");

    expect(allocateLocalWorktreeMock).not.toHaveBeenCalled();
    expect(persistMock).not.toHaveBeenCalled();
  });

  it("releaseDriverSessionResources still releases preparation when packageCapture.release throws", async () => {
    const prepRelease = vi.fn().mockResolvedValue(undefined);
    const pkgRelease = vi.fn().mockRejectedValue(new Error("rm failed"));

    await expect(
      releaseDriverSessionResources(
        { release: pkgRelease },
        { release: prepRelease },
      ),
    ).rejects.toThrow("rm failed");

    expect(pkgRelease).toHaveBeenCalledTimes(1);
    expect(prepRelease).toHaveBeenCalledTimes(1);
  });
});
