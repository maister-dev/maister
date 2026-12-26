import type { Db } from "@/lib/execution-host/db";
import type { TaskLaunchHostSelection } from "@/lib/execution-host/project-preference";
import type {
  LegacyPromotionMode,
  StoredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";

// Admission callers only need the accepted identity and audit contract.
// Keep server launch resolution and execution snapshots out of this dependency.
export type TaskExecutionChildProof = {
  version: 1;
  parentRunId: string;
  parentTaskId: string | null;
  parentAdmissionDigest: string;
  parentLegacy: boolean;
  planRevision: string;
  childInputDigest: string;
  relationId: string | null;
};

export const TASK_LAUNCH_STATES = [
  "queued",
  "preparing",
  "run_bound",
  "held",
  "cancelled",
  "failed",
  "settled",
] as const;
export type TaskLaunchState = (typeof TASK_LAUNCH_STATES)[number];
export type TaskLaunchTokenOrigin = Readonly<{
  version: 1;
  kind: "token";
  tokenId: string;
  tokenKind: "project" | "user" | "agent" | "librarian";
  projectId: string | null;
  ownerUserId: string | null;
  agentId: string | null;
  boundRunId: string | null;
  librarianTurnId: string | null;
}>;
export type TaskLaunchBasis =
  | Readonly<{ kind: "manual"; userId: string }>
  | Readonly<{
      kind: "automatic";
      qualificationId: string;
      qualificationRevision: number;
      qualificationInputDigest: string;
      evidenceTarget: string;
      evidenceSha: string;
      origin?: TaskLaunchTokenOrigin;
    }>
  | Readonly<{ kind: "execution_child"; parent: TaskExecutionChildProof }>;

export type TaskLaunchReceipt = Readonly<{
  schemaVersion: 1;
  intentId: string;
  taskId: string;
  state: TaskLaunchState;
  stateVersion: number;
  basis: TaskLaunchBasis["kind"];
  acceptedAt: string;
  taskRevision: number;
  inputRevision: number;
  settingsDigest: string;
  runId: string | null;
  reason: string | null;
  supersedesIntentId?: string;
  runStatus?: string;
  queuePosition?: number;
  queueReason?: string;
  executionHostSelection?: TaskLaunchHostSelection;
  executionHostPlacement?: Readonly<{
    savedDisplayName: string | null;
    actual: Readonly<{
      executionHostId: string;
      displayName: string;
      assignmentEpoch: number;
    }> | null;
  }>;
  snapshot: Readonly<{
    kind: "flow" | "agent";
    workspace: "none" | "repo_read" | "worktree";
    flowId: string | null;
    flowRevisionId: string | null;
    agentId: string | null;
    runnerIds: readonly string[];
    sessions?: ReadonlyArray<
      Readonly<{
        sessionName: string;
        runnerId: string;
        capabilityAgent: string;
        model: string;
      }>
    >;
    flowRefId?: string | null;
    deliveryPolicy?: StoredDeliveryPolicy;
    baseCommit: string | null;
    targetBranch: string;
    promotionMode: LegacyPromotionMode;
    autoPromote: boolean;
  }>;
  terminalOutcome?: "Done" | "Failed" | "Crashed" | "Abandoned";
}>;

export type TaskLaunchAuditContext = Readonly<{
  recordSuccessAudit: (db: Db, receipt: TaskLaunchReceipt) => Promise<void>;
}>;
