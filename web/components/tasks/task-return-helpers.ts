import type { ApiErrorBody } from "@/lib/api-error";
import type { DeliveryPolicyStrategy } from "@/lib/runs/delivery-policy";

export type TaskReturnActionLabels = {
  refreshPreview: string;
  refreshRequired: string;
  prAutomaticPush: string;
  prManualPush: string;
  branchManualPush: string;
  newBranch: string;
  integrationTarget: string;
  pushOnSuccess: string;
  pushNever: string;
  branchReasons: Record<string, string>;
  feedbackTooLong: string;
  refusalReasons: Record<string, string>;
  authorKinds: Record<"former_user" | "agent" | "system", string>;
  commentLimit: string;
  deliveryLabel: string;
  automatic: string;
  manual: string;
  strategies: Record<DeliveryPolicyStrategy, string>;
  branchUnavailable: string;
  button: string;
  dialogTitle: string;
  loadingPreview: string;
  responsibleAgent: string;
  seedLabel: string;
  seedKinds: {
    retained_result: string;
    delivered_base: string;
    verified_head: string;
    preserved_snapshot: string;
  };
  seedBlocked: string;
  feedbackHeading: string;
  feedbackEmpty: string;
  instructionsLabel: string;
  instructionsPlaceholder: string;
  reopenConfirm: string;
  continueExistingBranch?: string;
  continueExistingBranchPr?: string;
  continueExistingBranchUnavailable?: string;
  cancel: string;
  submit: string;
  submitting: string;
  submittedQueued: string;
  errorPreview: string;
  errorSubmit: string;
};

export type ReturnPreviewResponse = {
  deliveryObligation: "non_code_report" | "code_delivery";
  destination: {
    strategy: DeliveryPolicyStrategy;
    trigger: "auto_on_ready" | "manual";
    push: "never" | "on_success";
    targetBranch: string;
  };
  runId: string;
  taskId: string;
  taskRevision: number;
  targetRevision: number;
  attachmentId: string;
  agentId: string;
  agentName: string;
  seedKind:
    | "retained_result"
    | "delivered_base"
    | "verified_head"
    | "preserved_snapshot";
  seedReady: boolean;
  verifiedSeedSha: string | null;
  blockers: string[];
  availableActions: Array<"preserve" | "inspect" | "return">;
  reopenRequired: boolean;
  existingBranchOption?: {
    eligible: boolean;
    remote: string;
    remoteBranch: string;
    prNumber: number | null;
    prUrl: string | null;
    baseBranch: string | null;
    priorHeadSha: string | null;
    unavailableReason?: string | null;
  } | null;
  branchContinuation?: {
    witnessDigest: string;
    preparation: { commitSha: string; remote: string; ref: string };
    published: { remote: string; branch: string; expectedPriorHead: string };
    target: { branch: string; ref: string };
    predecessor: {
      pr: { number: number; url: string; baseBranch: string } | null;
    };
  } | null;
  availableComments: Array<{
    id: string;
    kind: "review_comment" | "task_comment";
    excerpt: string;
    authorLabel: string;
    authorKind?: keyof TaskReturnActionLabels["authorKinds"];
  }>;
  previewDigest: string;
};

export function createRequestKey(): string {
  if (
    typeof crypto !== "undefined" &&
    typeof crypto.randomUUID === "function"
  ) {
    return crypto.randomUUID();
  }

  return `ret-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

export function deliveryEffect(
  destination: ReturnPreviewResponse["destination"],
  labels: TaskReturnActionLabels,
): string {
  if (destination.strategy === "pull_request")
    return destination.trigger === "auto_on_ready"
      ? labels.prAutomaticPush
      : labels.prManualPush;
  if (destination.strategy === "publish_branch")
    return destination.trigger === "auto_on_ready"
      ? labels.automatic
      : labels.branchManualPush;

  return `${labels.manual} · ${destination.push === "on_success" ? labels.pushOnSuccess : labels.pushNever}`;
}

export function refusalMessage(
  failure: ApiErrorBody,
  labels: TaskReturnActionLabels,
  generic: string,
): string {
  const reason = failure?.details?.reason;

  if (reason === "feedback_too_large") return labels.feedbackTooLong;
  if (reason && Object.hasOwn(labels.refusalReasons, reason))
    return labels.refusalReasons[reason];
  if (failure?.code === "EXECUTOR_UNAVAILABLE")
    return labels.refusalReasons.EXECUTOR_UNAVAILABLE;

  return generic;
}
