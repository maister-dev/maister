import type { TaskExecutionChildProof } from "./launch-receipt-types";
import type { TaskLaunchInputV2Snapshot } from "./launch-types";
import type { ConsensusDraftAdmissionSnapshot } from "@/lib/flows/graph/consensus/admission";

export const QUALIFICATION_DIMENSIONS = [
  "goal_scope",
  "acceptance",
  "consistency",
  "constraints_dependencies",
  "duplicates",
  "relevance",
  "bug_evidence",
] as const;
export type TaskQualificationMode = "legacy" | "required";
export type TaskQualificationDecision =
  "ready" | "needs_information" | "needs_review" | "not_actionable";
export type TaskQualificationValue = {
  schemaVersion: 1;
  requestType: "bug" | "feature" | "maintenance" | "question";
  decision: TaskQualificationDecision;
  checks: Array<{
    dimension: (typeof QUALIFICATION_DIMENSIONS)[number];
    state: "pass" | "fail" | "unknown" | "not_applicable";
    rationale: string;
    evidenceIds: string[];
  }>;
  reasonCodes: string[];
  nextActions: string[];
  evidenceRefs: Array<{
    id: string;
    kind: "repository" | "task" | "run" | "source" | "human_attestation";
    reference: string;
  }>;
};
export type TaskReassignmentConsent = Readonly<{
  version: 1;
  actorUserId: string;
  targetRevision: number;
  inputRevision: number;
  triageRound: string;
  grantedAt: string;
  idempotencyKey?: string | null;
  sourceInputRevision?: number | null;
  /** A nonblocking answer carries the grant only on the original qualifier. */
  continuedByRunId?: string;
}>;

export type TaskQualificationRoutingTargetKind = "flow" | "agent" | "none";

export type TaskQualificationRoutingExpected = {
  flowId: string | null;
  assignedAgentLinkId?: string | null;
  targetRevision?: number;
  runnerId: string | null;
  baseBranch: string | null;
  triageRound?: string | null;
};

export type TaskQualificationRouting = {
  schemaVersion?: 2;
  targetKind?: TaskQualificationRoutingTargetKind;
  flowId: string | null;
  attachmentId?: string | null;
  expectedLinkRevision?: number | null;
  runnerId: string | null;
  baseBranch: string | null;
  enqueue: boolean;
  routeDigest?: string;
  expected?: TaskQualificationRoutingExpected;
};

export type TaskQualificationRoutingOutcome =
  | "applied"
  | "not_applied_active_launch"
  | "not_applied_independent_hold"
  | "not_applied_target_protected"
  | "not_applied_no_route"
  | "not_applied_lock_contended";

export type TaskQualificationRoutingProposalSummary = Readonly<{
  targetKind: TaskQualificationRoutingTargetKind;
  flowId: string | null;
  attachmentId: string | null;
  expectedLinkRevision: number | null;
  runnerId: string | null;
  baseBranch: string | null;
  enqueue: boolean;
  routeDigest: string | null;
}>;

export type TaskQualificationRoutingApplication = Readonly<{
  outcome: TaskQualificationRoutingOutcome;
  intentId: string | null;
  consumedConsent: boolean;
  proposal: TaskQualificationRoutingProposalSummary;
}>;
export type { TaskExecutionChildProof };
export type TaskCarrierInputWitness = Readonly<{
  inputSnapshot: TaskLaunchInputV2Snapshot;
  inputDigest: string;
  agentId: string;
  metadataDigest: string;
}>;
export type TaskAdmissionV1Snapshot = {
  version: 1;
  carrier?: TaskCarrierInputWitness;
  mode: "legacy" | "required" | "execution_child";
  policyVersion: 1;
  inputRevision: number;
  qualificationId: string | null;
  qualificationRevision: number | null;
  evidenceTarget: string | null;
  evidenceSha: string | null;
  parent: TaskExecutionChildProof | null;
};

export type TaskAdmissionSnapshot =
  | TaskAdmissionV1Snapshot
  | (Omit<
      TaskAdmissionV1Snapshot,
      "version" | "policyVersion" | "mode" | "carrier"
    > & {
      version: 2;
      policyVersion: 2;
      mode: "manual" | "required" | "execution_child";
      intentId: string;
      basis: "manual" | "automatic" | "execution_child";
    })
  | ConsensusDraftAdmissionSnapshot;

export type TaskQualificationLaunchSnapshot = {
  version: 1;
  role: "intake" | "qualifier";
  taskId: string | null;
  target: string | null;
  sha: string | null;
  /** New qualifier launches bind diagnostics to this exact semantic input; legacy snapshots omit both fields. */
  inputRevision?: number;
  inputDigest?: string;
  /** Bound triage round from the triggering task.triage_requeued event (F15); null when unconsented. */
  triageRound?: string | null;
};
