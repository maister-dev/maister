import { beforeEach, describe, expect, it, vi } from "vitest";

const {
  getRunDetailMock,
  authorizeProjectScratchRunMock,
  getProjectRoleMock,
  assertRunKnowledgeDisclosureMock,
  lockProjectReadGrantMock,
  lockProjectRepositoryReadGrantMock,
  readPersonalReviewAnswerMock,
  loadNativeInputForUserMock,
  loadRunScheduledRequestMock,
  getRunTimelineAndCostSummaryMock,
  getRunSettingsMock,
  getRunCapabilityProfilesMock,
  getRunResolvedCapabilitySetMock,
  readOptionalRunEvidenceMock,
  getFlowRunVerificationMock,
  getRunPackageProvenanceMock,
  readRunPeekChildrenMock,
  loadRunPublicResultMock,
  loadOperationalOutcomeMock,
  getWorkspaceModeMock,
  loadRunTimingsMock,
  getRunChangeSummaryMock,
  statusPorcelainMock,
  getReviewGateThreadCountsMock,
  readIsolationForViewerMock,
  loadRunInjectedMemoryForViewerMock,
  loadRunManifestMock,
  loadLatestRunSyncAttemptMock,
  nextPendingTaskMock,
  latestRunWaitIdMock,
} = vi.hoisted(() => ({
  getRunDetailMock: vi.fn(),
  authorizeProjectScratchRunMock: vi.fn(),
  getProjectRoleMock: vi.fn(),
  assertRunKnowledgeDisclosureMock: vi.fn(),
  lockProjectReadGrantMock: vi.fn(),
  lockProjectRepositoryReadGrantMock: vi.fn(),
  readPersonalReviewAnswerMock: vi.fn(),
  loadNativeInputForUserMock: vi.fn(),
  loadRunScheduledRequestMock: vi.fn(),
  getRunTimelineAndCostSummaryMock: vi.fn(),
  getRunSettingsMock: vi.fn(),
  getRunCapabilityProfilesMock: vi.fn(),
  getRunResolvedCapabilitySetMock: vi.fn(),
  readOptionalRunEvidenceMock: vi.fn(),
  getFlowRunVerificationMock: vi.fn(),
  getRunPackageProvenanceMock: vi.fn(),
  readRunPeekChildrenMock: vi.fn(),
  loadRunPublicResultMock: vi.fn(),
  loadOperationalOutcomeMock: vi.fn(),
  getWorkspaceModeMock: vi.fn(),
  loadRunTimingsMock: vi.fn(),
  getRunChangeSummaryMock: vi.fn(),
  statusPorcelainMock: vi.fn(),
  getReviewGateThreadCountsMock: vi.fn(),
  readIsolationForViewerMock: vi.fn(),
  loadRunInjectedMemoryForViewerMock: vi.fn(),
  loadRunManifestMock: vi.fn(),
  loadLatestRunSyncAttemptMock: vi.fn(),
  nextPendingTaskMock: vi.fn(),
  latestRunWaitIdMock: vi.fn(),
}));

vi.mock("server-only", () => ({}));
vi.mock("@/lib/queries/run", () => ({
  getRunDetail: getRunDetailMock,
  getRunTimelineAndCostSummary: getRunTimelineAndCostSummaryMock,
  getRunSettings: getRunSettingsMock,
  getRunCapabilityProfiles: getRunCapabilityProfilesMock,
  getRunResolvedCapabilitySet: getRunResolvedCapabilitySetMock,
  lifecycleActionsForViewer: () => [],
}));
vi.mock("@/lib/scratch-runs/visibility", () => ({
  authorizeProjectScratchRun: authorizeProjectScratchRunMock,
  isRunUnavailableError: (err: unknown) =>
    err instanceof Error && err.message === "SCRATCH_UNAVAILABLE",
}));
vi.mock("@/lib/authz", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/authz")>();

  return {
    ...actual,
    getProjectRole: getProjectRoleMock,
  };
});
vi.mock("@/lib/brain/knowledge-run-disclosure", () => ({
  assertRunKnowledgeDisclosure: assertRunKnowledgeDisclosureMock,
  isRunKnowledgeUnavailable: (err: unknown) =>
    err instanceof Error && err.message === "DISCLOSURE_UNAVAILABLE",
}));
vi.mock("@/lib/project-action-authority", () => ({
  lockProjectReadGrant: lockProjectReadGrantMock,
  lockProjectRepositoryReadGrant: lockProjectRepositoryReadGrantMock,
}));
vi.mock("@/lib/services/personal-hitl-review", () => ({
  readPersonalReviewAnswer: readPersonalReviewAnswerMock,
}));
vi.mock("@/lib/orchestrator/native-input-read", () => ({
  loadNativeInputForUser: loadNativeInputForUserMock,
}));
vi.mock("@/lib/agents/activity-queries", () => ({
  loadRunScheduledRequest: loadRunScheduledRequestMock,
}));
vi.mock("@/lib/runs/flow-result-read-model", () => ({
  readOptionalRunEvidence: readOptionalRunEvidenceMock,
  buildFlowRunResultReadModel: () => ({
    graph: { kind: "none" },
    timeline: { entries: [] },
  }),
}));
vi.mock("@/lib/queries/readiness", () => ({
  getFlowRunVerification: getFlowRunVerificationMock,
  getRunReadiness: vi.fn(),
}));
vi.mock("@/lib/local-packages/provenance", () => ({
  getRunPackageProvenance: getRunPackageProvenanceMock,
}));
vi.mock("@/lib/runs/peek-read-model", () => ({
  readRunPeekChildren: readRunPeekChildrenMock,
  readRunAttentionProjects: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/runs/run-result-dto", () => ({
  loadRunPublicResult: loadRunPublicResultMock,
}));
vi.mock("@/lib/run-results/operational-projection", () => ({
  loadOperationalOutcome: loadOperationalOutcomeMock,
}));
vi.mock("@/lib/product-workspace/preferences", () => ({
  getWorkspaceMode: getWorkspaceModeMock,
}));
vi.mock("@/lib/runs/active-run-session", () => ({
  loadActiveRunSession: vi.fn().mockResolvedValue(null),
}));
vi.mock("@/lib/product-workspace/artifact-read", () => ({
  listProductArtifactLinks: vi.fn().mockResolvedValue([]),
}));
vi.mock("@/lib/product-workspace/task-material", () => ({
  loadProductTaskHandoff: vi.fn().mockResolvedValue(undefined),
}));
vi.mock("@/lib/queries/run-timing", () => ({
  loadRunTimings: loadRunTimingsMock,
}));
vi.mock("@/lib/runs/change-summary", () => ({
  getRunChangeSummary: getRunChangeSummaryMock,
}));
vi.mock("@/lib/worktree", () => ({
  statusPorcelain: statusPorcelainMock,
}));
vi.mock("@/lib/review-comments/run-diff-source", () => ({
  getReviewGateThreadCounts: getReviewGateThreadCountsMock,
}));
vi.mock("@/lib/execution-isolation/run-projection-access", () => ({
  readRunIsolationSnapshotForViewer: readIsolationForViewerMock,
}));
vi.mock("@/lib/brain/injected-memory-read", () => ({
  loadRunInjectedMemoryForViewer: loadRunInjectedMemoryForViewerMock,
}));
vi.mock("@/lib/queries/run-manifest", () => ({
  loadRunManifest: loadRunManifestMock,
}));
vi.mock("@/lib/runs/sync-panel-data", () => ({
  loadLatestRunSyncAttempt: loadLatestRunSyncAttemptMock,
  buildRunSyncPanelData: vi.fn(),
}));
vi.mock("@/lib/inbox/next-pending-task", () => ({
  nextPendingTask: nextPendingTaskMock,
}));
vi.mock("@/lib/waits/session", () => ({
  latestRunWaitId: latestRunWaitIdMock,
}));

import { loadRunDetailLayoutData } from "@/lib/queries/run-detail/run-detail-loader";

function makeFakeDb() {
  return {
    transaction: async <T>(fn: (tx: unknown) => Promise<T>) => fn({}),
  } as never;
}

describe("loadRunDetailLayoutData invariants (ADR-071 D5, readRepoFiles, TOCTOU)", () => {
  const user = {
    id: "user-1",
    role: "member" as const,
    accountStatus: "active" as const,
    mustChangePassword: false,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    getRunDetailMock.mockResolvedValue({
      runId: "run-1",
      projectId: "proj-1",
      projectSlug: "demo",
      runKind: "flow",
      status: "Running",
      agentKind: "code_delivery",
      pendingHitl: null,
      pendingHitls: [],
      startedAt: new Date("2026-01-01T00:00:00Z"),
      endedAt: null,
      taskNumber: 1,
      cutoverFailure: null,
      addressedCheckout: null,
      worktreePath: "/tmp/wt-1",
      pruned: false,
      archived: false,
    });
    authorizeProjectScratchRunMock.mockResolvedValue(undefined);
    getProjectRoleMock.mockResolvedValue("viewer");
    assertRunKnowledgeDisclosureMock.mockResolvedValue(undefined);
    lockProjectReadGrantMock.mockResolvedValue(true);
    lockProjectRepositoryReadGrantMock.mockResolvedValue(true);
    getWorkspaceModeMock.mockResolvedValue("product");
    getRunTimelineAndCostSummaryMock.mockResolvedValue({
      timeline: { entries: [], assignmentEvents: [] },
      costSummary: { total: 0 },
    });
    getRunSettingsMock.mockResolvedValue(null);
    getRunCapabilityProfilesMock.mockResolvedValue(null);
    getRunResolvedCapabilitySetMock.mockResolvedValue(null);
    getRunPackageProvenanceMock.mockResolvedValue(null);
    readRunPeekChildrenMock.mockResolvedValue({ items: [], totalCount: 0 });
    loadRunPublicResultMock.mockResolvedValue({
      resultStatus: "valid",
      operationalOutcome: {
        state: "terminal",
        successful: true,
        cleanup: { state: "done", evidenceIds: ["secret-ev-1"] },
      },
    });
    loadRunTimingsMock.mockResolvedValue(new Map());
    getRunChangeSummaryMock.mockResolvedValue({ files: [] });
    readIsolationForViewerMock.mockResolvedValue({
      isolation: { version: 1, slots: [] },
      canRetryVerification: false,
    });
    loadRunInjectedMemoryForViewerMock.mockResolvedValue({ blocks: [] });
    loadRunManifestMock.mockResolvedValue(null);
    loadLatestRunSyncAttemptMock.mockResolvedValue(null);
    nextPendingTaskMock.mockResolvedValue(null);
    latestRunWaitIdMock.mockResolvedValue(null);
  });

  it("enforces ADR-071 D5 (zero statusPorcelain/thread queries without a human review gate) and redacts readRepoFiles data for viewer role", async () => {
    const result = await loadRunDetailLayoutData(user, "run-1", makeFakeDb());

    expect(result.kind).toBe("ok");
    if (result.kind === "ok") {
      expect(result.canReadRepoFiles).toBe(false);
      expect(result.canRetryIsolationVerification).toBe(false);
      expect(result.isolationEvidence).toEqual({ version: 1, slots: [] });
      expect(result.productPresentation).toBe(false);
      expect(result.personalReview).toBeNull();
      expect(result.nativeInput).toBeNull();
      expect(result.scheduledRequest).toBeNull();
      expect(result.evidence).toBeNull();
      expect(result.verification).toBeNull();
      expect(result.operational?.cleanup?.evidenceIds).toEqual([]);
    }
    expect(statusPorcelainMock).not.toHaveBeenCalled();
    expect(getReviewGateThreadCountsMock).not.toHaveBeenCalled();
    expect(readPersonalReviewAnswerMock).not.toHaveBeenCalled();
    expect(loadNativeInputForUserMock).not.toHaveBeenCalled();
    expect(loadRunScheduledRequestMock).not.toHaveBeenCalled();
    expect(readOptionalRunEvidenceMock).not.toHaveBeenCalled();
    expect(getFlowRunVerificationMock).not.toHaveBeenCalled();
    expect(lockProjectReadGrantMock).toHaveBeenCalledTimes(1);
    expect(lockProjectRepositoryReadGrantMock).not.toHaveBeenCalled();
  });

  it("returns source_unavailable when pre-render TOCTOU assertRunKnowledgeDisclosure fails after load", async () => {
    assertRunKnowledgeDisclosureMock
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error("DISCLOSURE_UNAVAILABLE"));

    const result = await loadRunDetailLayoutData(user, "run-1", makeFakeDb());

    expect(result).toEqual({ kind: "source_unavailable" });
    expect(assertRunKnowledgeDisclosureMock).toHaveBeenCalledTimes(2);
    expect(readIsolationForViewerMock).not.toHaveBeenCalled();
    expect(loadRunInjectedMemoryForViewerMock).not.toHaveBeenCalled();
  });

  it.each([
    ["DISCLOSURE_UNAVAILABLE", "source_unavailable"],
    ["SCRATCH_UNAVAILABLE", "not_found"],
  ])(
    "stops rendering if isolation access changes (%s)",
    async (error, kind) => {
      readIsolationForViewerMock.mockRejectedValueOnce(new Error(error));
      const db = makeFakeDb();

      expect(await loadRunDetailLayoutData(user, "run-1", db)).toEqual({
        kind,
      });
      expect(readIsolationForViewerMock).toHaveBeenCalledWith(
        db,
        user.id,
        "run-1",
      );
      expect(loadRunInjectedMemoryForViewerMock).not.toHaveBeenCalled();
    },
  );

  it("returns not_found when pre-render transactional grant recheck fails", async () => {
    getProjectRoleMock.mockResolvedValue("member");
    lockProjectRepositoryReadGrantMock.mockResolvedValueOnce(false);
    readPersonalReviewAnswerMock.mockResolvedValue(null);
    loadNativeInputForUserMock.mockResolvedValue(null);
    loadRunScheduledRequestMock.mockResolvedValue(null);
    readOptionalRunEvidenceMock.mockResolvedValue(null);
    getFlowRunVerificationMock.mockResolvedValue(null);

    const result = await loadRunDetailLayoutData(user, "run-1", makeFakeDb());

    expect(result).toEqual({ kind: "not_found" });
    expect(lockProjectRepositoryReadGrantMock).toHaveBeenCalledTimes(1);
    expect(readIsolationForViewerMock).not.toHaveBeenCalled();
    expect(loadRunInjectedMemoryForViewerMock).not.toHaveBeenCalled();
  });
});
