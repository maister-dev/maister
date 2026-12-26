export const RUN_ISOLATION_CHANGED = "execution.isolation_changed";

export type RunIsolationSlot = Readonly<{
  slotKey: string;
  class: "isolated" | "legacy";
  os: "darwin" | "linux" | null;
  workspace: "none" | "repo_read" | "worktree" | null;
  status: "requested" | "verified" | "unavailable" | "unverified";
  retirement:
    "not_started" | "active" | "pending" | "verified" | "held" | "unknown";
  limitingLayer: "host" | null;
  action: "choose_host" | "retry_verification" | "wait_for_host" | null;
}>;

export type RunIsolationProjection = Readonly<{
  version: 1;
  slots: readonly RunIsolationSlot[];
}>;

export type RunIsolationSnapshot = Readonly<{
  isolation: RunIsolationProjection;
  canRetryVerification: boolean;
}>;

export function awaitsIsolationRetirement(
  projection: RunIsolationProjection,
): boolean {
  return projection.slots.some(
    ({ retirement }) =>
      retirement === "active" ||
      retirement === "pending" ||
      retirement === "held",
  );
}
