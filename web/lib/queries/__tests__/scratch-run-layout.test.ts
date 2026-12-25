import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  authorizeProjectScratchRunMock,
  assertRunKnowledgeDisclosureMock,
  getRunDetailMock,
  getRunCostSummaryMock,
  getRunChangeSummaryMock,
  getScratchSessionSummaryMock,
  getWorkspaceModeMock,
  loadRunPublicResultMock,
} = vi.hoisted(() => ({
  authorizeProjectScratchRunMock: vi.fn(),
  assertRunKnowledgeDisclosureMock: vi.fn(),
  getRunDetailMock: vi.fn(),
  getRunCostSummaryMock: vi.fn(),
  getRunChangeSummaryMock: vi.fn(),
  getScratchSessionSummaryMock: vi.fn(),
  getWorkspaceModeMock: vi.fn(),
  loadRunPublicResultMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/scratch-runs/visibility", () => ({
  authorizeProjectScratchRun: authorizeProjectScratchRunMock,
  isRunUnavailableError: (err: unknown) =>
    err instanceof Error && err.message === "SCRATCH_UNAVAILABLE",
}));
vi.mock("@/lib/brain/knowledge-run-disclosure", () => ({
  assertRunKnowledgeDisclosure: assertRunKnowledgeDisclosureMock,
  isRunKnowledgeUnavailable: (err: unknown) =>
    err instanceof Error && err.message === "DISCLOSURE_UNAVAILABLE",
}));
vi.mock("@/lib/queries/run", () => ({
  getRunDetail: getRunDetailMock,
  getRunCostSummary: getRunCostSummaryMock,
}));
vi.mock("@/lib/runs/change-summary", () => ({
  getRunChangeSummary: getRunChangeSummaryMock,
}));
vi.mock("@/lib/scratch-runs/session-summary", () => ({
  getScratchSessionSummary: getScratchSessionSummaryMock,
}));
vi.mock("@/lib/product-workspace/preferences", () => ({
  getWorkspaceMode: getWorkspaceModeMock,
}));
vi.mock("@/lib/runs/run-result-dto", () => ({
  loadRunPublicResult: loadRunPublicResultMock,
}));

import { loadScratchRunLayoutData } from "@/lib/queries/scratch-run-layout";

function makeFakeDb(productSource: unknown) {
  return {
    select: () => ({
      from: () => ({
        where: async () => [{ source: productSource }],
      }),
    }),
  } as never;
}

describe("loadScratchRunLayoutData pre-return TOCTOU authorization guards", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authorizeProjectScratchRunMock.mockResolvedValue({
      visibility: "project",
      linkedTaskId: null,
      isOwn: true,
      access: { role: "member" },
    });
    assertRunKnowledgeDisclosureMock.mockResolvedValue(undefined);
    getRunDetailMock.mockResolvedValue({
      runId: "run-1",
      runKind: "scratch",
      projectId: "proj-1",
      projectSlug: "demo",
    });
    getRunCostSummaryMock.mockResolvedValue({ total: 0 });
    getRunChangeSummaryMock.mockResolvedValue({ files: [] });
    getScratchSessionSummaryMock.mockResolvedValue(null);
    getWorkspaceModeMock.mockResolvedValue("engineering");
    loadRunPublicResultMock.mockResolvedValue(null);
  });

  it("returns null if scratch visibility is revoked between initial check and pre-return recheck", async () => {
    authorizeProjectScratchRunMock
      .mockResolvedValueOnce({
        visibility: "project",
        linkedTaskId: null,
        isOwn: false,
        access: { role: "member" },
      })
      .mockRejectedValueOnce(new Error("SCRATCH_UNAVAILABLE"));

    const result = await loadScratchRunLayoutData(
      { id: "user-1" },
      "run-1",
      "unavailable",
      makeFakeDb(null),
    );

    expect(result).toBeNull();
    expect(authorizeProjectScratchRunMock).toHaveBeenCalledTimes(2);
  });

  it("returns null if knowledge disclosure is revoked on a product-sourced scratch before return", async () => {
    assertRunKnowledgeDisclosureMock.mockRejectedValueOnce(
      new Error("DISCLOSURE_UNAVAILABLE"),
    );

    const result = await loadScratchRunLayoutData(
      { id: "user-1" },
      "run-1",
      "unavailable",
      makeFakeDb({ runId: "src-1", revisionId: "rev-1" }),
    );

    expect(result).toBeNull();
    expect(assertRunKnowledgeDisclosureMock).toHaveBeenCalledTimes(1);
  });
});
