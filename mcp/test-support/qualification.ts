export const readyQualification = {
  schemaVersion: 1,
  requestType: "feature",
  decision: "ready",
  checks: [
    "goal_scope",
    "acceptance",
    "consistency",
    "constraints_dependencies",
    "duplicates",
    "relevance",
    "bug_evidence",
  ].map((dimension) => ({
    dimension,
    state: dimension === "bug_evidence" ? "not_applicable" : "pass",
    rationale:
      dimension === "bug_evidence"
        ? "This feature request does not report a bug."
        : "The request is supported by the current repository assessment.",
    evidenceIds: dimension === "bug_evidence" ? [] : ["repository-1"],
  })),
  reasonCodes: [],
  nextActions: [],
  evidenceRefs: [
    {
      id: "repository-1",
      kind: "repository",
      reference: "src/feature.ts@0123456789abcdef",
    },
  ],
};
