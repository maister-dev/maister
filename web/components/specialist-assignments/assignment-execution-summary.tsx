import { operationalSafeReasonMessageKey } from "@/lib/agents/operational-reason-presenter";

export type AssignmentExecutionSummaryRaw = Readonly<{
  hostDisplayName: string | null;
  workspaceProfile: "none" | "repo_read" | "worktree" | null;
  placementRefusalCodes: readonly string[];
  companyGrantStatus: "active" | "missing" | "revoked" | null;
}>;

export type AssignmentExecutionSummaryView = Readonly<{
  hostDisplayName: string | null;
  workspaceProfile: string | null;
  placementRefusalReason: string | null;
  companyGrantStatus: "active" | "missing" | "revoked" | null;
}>;

/**
 * Resolve raw assignment execution metadata into a display-safe summary,
 * filtering refusal reasons strictly through the allowlisted operational
 * reason catalog so raw backend tokens are never shown to users.
 */
export function resolveAssignmentExecutionSummary(
  raw: AssignmentExecutionSummaryRaw | null,
  translateOperational: (key: string) => string,
): AssignmentExecutionSummaryView | null {
  if (!raw) return null;

  let placementRefusalReason: string | null = null;
  for (const code of raw.placementRefusalCodes) {
    const key = operationalSafeReasonMessageKey(code);
    if (key) {
      placementRefusalReason = translateOperational(key);
      break;
    }
  }

  return {
    hostDisplayName: raw.hostDisplayName,
    workspaceProfile: raw.workspaceProfile
      ? translateOperational(`profile.${raw.workspaceProfile}`)
      : null,
    placementRefusalReason,
    companyGrantStatus: raw.companyGrantStatus,
  };
}

export function AssignmentExecutionSummaryCard({
  summary,
  labels,
}: Readonly<{
  summary: AssignmentExecutionSummaryView | null;
  labels: Readonly<{
    executionHost: string;
    workspaceProfile: string;
    companyGrantStatus: string;
    placementRefusal: string;
    companyGrantStateLabel: (
      status: "active" | "missing" | "revoked",
    ) => string;
  }>;
}>) {
  if (
    !summary ||
    (!summary.hostDisplayName &&
      !summary.workspaceProfile &&
      !summary.placementRefusalReason &&
      !summary.companyGrantStatus)
  ) {
    return null;
  }

  return (
    <div className="rounded-xl border border-line bg-paper p-5">
      <dl
        className="grid gap-2 text-xs text-mute sm:grid-cols-2"
        data-testid="assignment-execution-summary"
      >
        {summary.hostDisplayName ? (
          <div>
            <dt className="inline font-medium">{labels.executionHost}: </dt>
            <dd className="inline">{summary.hostDisplayName}</dd>
          </div>
        ) : null}
        {summary.workspaceProfile ? (
          <div>
            <dt className="inline font-medium">{labels.workspaceProfile}: </dt>
            <dd className="inline">{summary.workspaceProfile}</dd>
          </div>
        ) : null}
        {summary.companyGrantStatus ? (
          <div>
            <dt className="inline font-medium">
              {labels.companyGrantStatus}:{" "}
            </dt>
            <dd className="inline">
              {labels.companyGrantStateLabel(summary.companyGrantStatus)}
            </dd>
          </div>
        ) : null}
        {summary.placementRefusalReason ? (
          <div className="text-danger">
            <dt className="inline font-medium">{labels.placementRefusal}: </dt>
            <dd className="inline break-words">
              {summary.placementRefusalReason}
            </dd>
          </div>
        ) : null}
      </dl>
    </div>
  );
}
