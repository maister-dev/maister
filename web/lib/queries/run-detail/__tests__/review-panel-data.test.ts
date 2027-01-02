import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  readAddressedWorkspaceStatusMock,
  readAddressedWorkspacePublicationTargetMock,
  readAddressedReviewSourceMock,
  prepareDiffMock,
  prepareDiffSummaryMock,
  getCachedPreparedDiffMock,
  setCachedPreparedDiffMock,
  resolveBaseRefMock,
  resolveRefShaMock,
  diffRangeMock,
  diffNameStatusMock,
  resolveBaseCommitMock,
  warnMock,
} = vi.hoisted(() => ({
  readAddressedWorkspaceStatusMock: vi.fn(),
  readAddressedWorkspacePublicationTargetMock: vi.fn(),
  readAddressedReviewSourceMock: vi.fn(),
  prepareDiffMock: vi.fn(),
  prepareDiffSummaryMock: vi.fn(),
  getCachedPreparedDiffMock: vi.fn(),
  setCachedPreparedDiffMock: vi.fn(),
  resolveBaseRefMock: vi.fn(),
  resolveRefShaMock: vi.fn(),
  diffRangeMock: vi.fn(),
  diffNameStatusMock: vi.fn(),
  resolveBaseCommitMock: vi.fn(),
  warnMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("pino", () => ({
  default: () => ({
    warn: warnMock,
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock("@/lib/execution-host/workspace-preparation", () => ({
  readAddressedWorkspaceStatus: readAddressedWorkspaceStatusMock,
  readAddressedWorkspacePublicationTarget:
    readAddressedWorkspacePublicationTargetMock,
}));
vi.mock("@/lib/runs/review-source", () => ({
  readAddressedReviewSource: readAddressedReviewSourceMock,
}));
vi.mock("@/lib/diff/prepare", () => ({
  prepareDiff: prepareDiffMock,
  prepareDiffSummary: prepareDiffSummaryMock,
}));
vi.mock("@/lib/diff/cache", () => ({
  buildPreparedDiffCacheEntry: (entry: unknown) => entry,
  getCachedPreparedDiff: getCachedPreparedDiffMock,
  setCachedPreparedDiff: setCachedPreparedDiffMock,
}));
vi.mock("@/lib/worktree", () => ({
  resolveBaseRef: resolveBaseRefMock,
  resolveRefSha: resolveRefShaMock,
  diffRange: diffRangeMock,
  diffNameStatus: diffNameStatusMock,
  resolveBaseCommit: resolveBaseCommitMock,
}));

import { MaisterError } from "@/lib/errors";
import { buildAndVerifyBranchContinuationWitness } from "@/lib/workbench-git/branch-continuation";
import {
  buildAddressedReviewPanelData,
  buildReviewPanelData,
  type RunDetailForReview,
} from "@/lib/queries/run-detail/review-panel-data";

function baseDetail(
  overrides: Partial<RunDetailForReview> = {},
): RunDetailForReview {
  return {
    runId: "run-1",
    projectId: "proj-1",
    projectMainBranch: "main",
    baseBranch: "main",
    baseCommit: "aaa111",
    targetBranch: "main",
    branch: "maister/task-1",
    promotionMode: "merge",
    deliveryPolicySnapshot: null,
    worktreePath: "/tmp/wt/run-1",
    projectRepoPath: "/tmp/repo/proj-1",
    addressedCheckout: null,
    ...overrides,
  } as RunDetailForReview;
}

function makeWorkspaceDb(row: unknown) {
  return {
    select: () => ({
      from: () => ({
        where: async () => (row ? [row] : []),
      }),
    }),
  } as never;
}

describe("Phase 4a review-panel-data builders", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("buildAddressedReviewPanelData throws CONFLICT when observedCommit drifts between before and after status reads", async () => {
    const db = makeWorkspaceDb({
      runId: "run-1",
      projectId: "proj-1",
      executionWorkspaceId: "ws-handle-1",
    });

    readAddressedWorkspaceStatusMock
      .mockResolvedValueOnce({
        workspace: { observedCommit: "commit-before" },
        workingTree: "clean",
      })
      .mockResolvedValueOnce({
        workspace: { observedCommit: "commit-after" },
        workingTree: "clean",
      });
    readAddressedReviewSourceMock.mockResolvedValueOnce({
      baseCommit: "base-sha",
      diff: "diff --git a/a b/a",
      truncated: false,
      fingerprint: "fp-1",
    });
    readAddressedWorkspacePublicationTargetMock.mockResolvedValueOnce({
      priorTarget: "target-sha",
    });

    await expect(
      buildAddressedReviewPanelData(
        baseDetail({
          addressedCheckout: { handle: "ws-handle-1" } as never,
        }),
        db,
      ),
    ).rejects.toMatchObject({
      code: "CONFLICT",
      message: "The selected workspace HEAD changed during Review",
    });
  });

  it("buildAddressedReviewPanelData returns reviewedSource and addressedDirty when before/after HEAD matches", async () => {
    const db = makeWorkspaceDb({
      runId: "run-1",
      projectId: "proj-1",
      executionWorkspaceId: "ws-handle-1",
    });

    readAddressedWorkspaceStatusMock
      .mockResolvedValueOnce({
        workspace: { observedCommit: "commit-same" },
        workingTree: "clean",
      })
      .mockResolvedValueOnce({
        workspace: { observedCommit: "commit-same" },
        workingTree: "dirty",
      });
    readAddressedReviewSourceMock.mockResolvedValueOnce({
      baseCommit: "base-sha",
      diff: "diff --git a/a b/a",
      truncated: false,
      fingerprint: "fp-123",
    });
    readAddressedWorkspacePublicationTargetMock.mockResolvedValueOnce({
      priorTarget: "target-sha",
    });
    prepareDiffMock.mockResolvedValueOnce({
      files: [{ path: "a" }],
      perFile: [],
      truncated: false,
    });

    const result = await buildAddressedReviewPanelData(
      baseDetail({
        addressedCheckout: { handle: "ws-handle-1" } as never,
      }),
      db,
    );

    expect(result.reviewedSource).toEqual({
      head: "commit-same",
      fingerprint: "fp-123",
    });
    expect(result.addressedDirty).toBe(true);
    expect(result.reviewedTargetCommit).toBe("target-sha");
  });

  it("derives addressed confirmation from the recorded PR even with a branch default", async () => {
    const prior = "a".repeat(40);
    const witness = buildAndVerifyBranchContinuationWitness({
      preparationRemote: "origin",
      preparationBranch: "feature/cart",
      preparationCommitSha: prior,
      localBranch: null,
      localDetached: true,
      logicalRunId: "run-1",
      publishedRemote: "origin",
      publishedBranch: "feature/cart",
      expectedPriorHead: prior,
      targetRemote: "origin",
      targetBranch: "main",
      expectedTargetCommit: "b".repeat(40),
      protectedBranches: ["main"],
      predecessor: {
        runId: "previous-run",
        workspaceId: "previous-workspace",
        publicationReceiptKind: "workspace_published",
        publicationGeneration: null,
        repositoryIdentity: "example.org/team/project",
        publishedAt: new Date().toISOString(),
        pr: {
          url: "https://example.org/team/project/pull/42",
          number: 42,
          headBranch: "feature/cart",
          baseBranch: "main",
        },
      },
    });
    const db = makeWorkspaceDb({
      runId: "run-1",
      projectId: "proj-1",
      executionWorkspaceId: "ws-handle-1",
      branchDelivery: { continuationWitness: witness },
    });

    readAddressedWorkspaceStatusMock.mockResolvedValue({
      workspace: { observedCommit: "c".repeat(40) },
      workingTree: "clean",
    });
    readAddressedReviewSourceMock.mockResolvedValueOnce({
      baseCommit: prior,
      diff: "",
      truncated: false,
      fingerprint: "fp-123",
    });
    readAddressedWorkspacePublicationTargetMock.mockResolvedValueOnce({
      priorTarget: "b".repeat(40),
    });
    prepareDiffMock.mockResolvedValueOnce({ files: [], perFile: [], truncated: false });

    const result = await buildAddressedReviewPanelData(baseDetail({
      addressedCheckout: { handle: "ws-handle-1" } as never,
      deliveryPolicySnapshot: {
        strategy: "publish_branch",
        targetBranch: "main",
        trigger: "manual",
        push: "never",
      },
    }), db);

    expect(result).toMatchObject({
      promotionMode: "pull_request",
      reviewedTargetCommit: "b".repeat(40),
      reviewedSource: { head: "c".repeat(40), fingerprint: "fp-123" },
      continuation: {
        predecessorRunId: "previous-run",
        remote: "origin",
        remoteBranch: "feature/cart",
        expectedPriorHead: prior,
        expectedPrNumber: 42,
      },
    });
  });

  it("buildReviewPanelData degrades to prepareDiffSummary and logs warn when prepareDiff throws a non-Maister error", async () => {
    resolveRefShaMock.mockResolvedValueOnce("head-sha");
    getCachedPreparedDiffMock.mockReturnValueOnce(undefined);
    diffRangeMock.mockResolvedValueOnce({
      text: "diff --git a/f.ts b/f.ts",
      truncated: false,
    });
    diffNameStatusMock.mockResolvedValueOnce("M\tf.ts");
    prepareDiffMock.mockRejectedValueOnce(new Error("shiki highlighter boom"));
    prepareDiffSummaryMock.mockReturnValueOnce({
      files: [{ path: "f.ts" }],
      truncated: false,
    });
    resolveBaseCommitMock.mockResolvedValueOnce("target-head-sha");

    const result = await buildReviewPanelData(
      baseDetail(),
      makeWorkspaceDb({ branchDelivery: null }),
    );

    expect(result.diff).toEqual({
      files: [{ path: "f.ts" }],
      perFile: [],
      truncated: false,
    });
    expect(result.reviewedTargetCommit).toBe("target-head-sha");
    expect(warnMock).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: "run-1",
        err: "shiki highlighter boom",
        fileCount: 1,
      }),
      "review panel diff preparation failed — degrading to summary without rich bundles",
    );
  });

  it("buildReviewPanelData reuses cached prepared diff without calling diffRange", async () => {
    resolveRefShaMock.mockResolvedValueOnce("head-sha");
    const cachedDiff = {
      files: [{ path: "cached.ts" }],
      perFile: [],
      truncated: false,
    };

    getCachedPreparedDiffMock.mockReturnValueOnce({ prepared: cachedDiff });
    resolveBaseCommitMock.mockResolvedValueOnce("target-sha");

    const result = await buildReviewPanelData(
      baseDetail(),
      makeWorkspaceDb({ branchDelivery: null }),
    );

    expect(result.diff).toBe(cachedDiff);
    expect(diffRangeMock).not.toHaveBeenCalled();
    expect(prepareDiffMock).not.toHaveBeenCalled();
  });

  it("buildReviewPanelData returns legacyNeedsRelaunch when baseCommit and baseBranch are null and resolveBaseRef throws", async () => {
    resolveBaseRefMock.mockRejectedValueOnce(
      new MaisterError("PRECONDITION", "no merge base"),
    );

    const result = await buildReviewPanelData(
      baseDetail({ baseCommit: null, baseBranch: null }),
      makeWorkspaceDb({ branchDelivery: null }),
    );

    expect(result.legacyNeedsRelaunch).toBe(true);
    expect(result.diff).toEqual({ files: [], perFile: [], truncated: false });
  });
});
