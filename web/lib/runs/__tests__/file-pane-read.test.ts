import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  requireProjectActionMock,
  getRunDetailMock,
  assertRunKnowledgeDisclosureMock,
  authorizeProjectScratchRunMock,
  readBlobMock,
} = vi.hoisted(() => ({
  requireProjectActionMock: vi.fn(),
  getRunDetailMock: vi.fn(),
  assertRunKnowledgeDisclosureMock: vi.fn(),
  authorizeProjectScratchRunMock: vi.fn(),
  readBlobMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/authz", () => ({
  requireProjectAction: requireProjectActionMock,
}));
vi.mock("@/lib/queries/run", () => ({
  getRunDetail: getRunDetailMock,
}));
vi.mock("@/lib/brain/knowledge-run-disclosure", () => ({
  assertRunKnowledgeDisclosure: assertRunKnowledgeDisclosureMock,
  isRunKnowledgeUnavailable: (err: unknown) =>
    err instanceof Error && err.message === "DISCLOSURE_UNAVAILABLE",
}));
vi.mock("@/lib/scratch-runs/visibility", () => ({
  authorizeProjectScratchRun: authorizeProjectScratchRunMock,
  isRunUnavailableError: (err: unknown) =>
    err instanceof Error && err.message === "SCRATCH_UNAVAILABLE",
}));
vi.mock("@/lib/worktree", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/worktree")>();

  return {
    ...actual,
    readBlob: readBlobMock,
  };
});

import { readAuthorizedRunFilePane } from "@/lib/runs/file-pane-read";

describe("readAuthorizedRunFilePane TOCTOU and path-sink guards", () => {
  const fakeDb = {} as never;

  beforeEach(() => {
    vi.clearAllMocks();
    requireProjectActionMock.mockResolvedValue({ user: { id: "user-1" } });
    getRunDetailMock.mockResolvedValue({
      projectId: "proj-1",
      runKind: "scratch",
      agentKind: "code_delivery",
      addressedCheckout: null,
      worktreePath: "/tmp/worktree-1",
      branch: "maister/test",
    });
    assertRunKnowledgeDisclosureMock.mockResolvedValue(undefined);
    authorizeProjectScratchRunMock.mockResolvedValue({ visibility: "project" });
    readBlobMock.mockResolvedValue({ kind: "text", content: "secret-code" });
  });

  it("checks readRepoFiles auth and rejects invalid paths BEFORE readBlob", async () => {
    const result = await readAuthorizedRunFilePane(
      { runId: "run-1", file: "../etc/passwd" },
      fakeDb,
    );

    expect(result).toEqual({ kind: "invalid_path" });
    expect(requireProjectActionMock).toHaveBeenCalledWith(
      "proj-1",
      "readRepoFiles",
    );
    expect(readBlobMock).not.toHaveBeenCalled();
  });

  it("enforces post-read TOCTOU knowledge disclosure recheck before returning blob bytes", async () => {
    assertRunKnowledgeDisclosureMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("DISCLOSURE_UNAVAILABLE"));

    const result = await readAuthorizedRunFilePane(
      { runId: "run-1", file: "src/index.ts" },
      fakeDb,
    );

    expect(result).toEqual({ kind: "source_unavailable" });
    expect(assertRunKnowledgeDisclosureMock).toHaveBeenCalledTimes(2);
    expect(readBlobMock).toHaveBeenCalledTimes(1);
  });

  it("enforces post-read TOCTOU scratch visibility recheck before returning blob bytes", async () => {
    authorizeProjectScratchRunMock
      .mockResolvedValueOnce({ visibility: "project" })
      .mockRejectedValueOnce(new Error("SCRATCH_UNAVAILABLE"));

    const result = await readAuthorizedRunFilePane(
      { runId: "run-1", file: "src/index.ts" },
      fakeDb,
    );

    expect(result).toEqual({ kind: "not_found" });
    expect(authorizeProjectScratchRunMock).toHaveBeenCalledTimes(2);
    expect(readBlobMock).toHaveBeenCalledTimes(1);
  });
});
