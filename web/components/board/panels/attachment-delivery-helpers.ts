import type {
  DeliveryPolicy,
  DeliveryPolicyOverride,
  DeliveryPolicyPush,
  DeliveryPolicyStrategy,
  DeliveryPolicyTrigger,
} from "@/lib/runs/delivery-policy";
import type { AttachedAgentRow } from "./agents-attach-panel";

import { isMaisterError } from "@/lib/errors-core";
import {
  deliveryPolicyForLaunch,
  resolveLayeredDeliveryPolicy,
} from "@/lib/runs/delivery-policy";

export type AttachedAgentProjectDeliveryContext = Readonly<{
  strategy: DeliveryPolicyStrategy;
  push: DeliveryPolicyPush;
  trigger: DeliveryPolicyTrigger;
  targetBranch: string | null;
  allowedStrategies: readonly DeliveryPolicyStrategy[] | null;
  mainBranch: string;
  baseBranch?: string;
  reportOnly?: boolean;
  flowBacked?: boolean;
  allowedTargetBranches?: readonly string[];
  requirePullRequestForProtectedTargets?: boolean;
  allowAutoPush: boolean;
  allowAutoTrigger: boolean;
}>;

export function isReportOnlyAttachment(agent: AttachedAgentRow["agent"]): boolean {
  return (
    !agent.flowRef &&
    agent.kind === "code_delivery" &&
    (agent.workspace === "none" || agent.workspace === "repo_read")
  );
}

export function normalizeDeliveryOverride(
  next: DeliveryPolicyOverride,
): DeliveryPolicyOverride | null {
  const cleaned: DeliveryPolicyOverride = {
    ...(next.strategy !== undefined ? { strategy: next.strategy } : {}),
    ...(next.push !== undefined ? { push: next.push } : {}),
    ...(next.trigger !== undefined ? { trigger: next.trigger } : {}),
    ...(next.targetBranch !== undefined && next.targetBranch !== null
      ? { targetBranch: next.targetBranch }
      : {}),
  };

  return Object.keys(cleaned).length > 0 ? cleaned : null;
}

export type AttachmentDeliveryPreviewResult =
  | Readonly<{ policy: DeliveryPolicy; error: null }>
  | Readonly<{
      policy: null;
      error: Readonly<{
        code: string | null;
        reason: string | null;
        field: string | null;
        message: string | null;
      }>;
    }>;

export function evaluateAttachmentDeliveryPreview(
  project: AttachedAgentProjectDeliveryContext | undefined,
  override: DeliveryPolicyOverride | null,
): AttachmentDeliveryPreviewResult {
  if (!project) {
    return {
      policy: null,
      error: { code: null, reason: null, field: null, message: null },
    };
  }
  if (
    !project.flowBacked &&
    (override?.strategy ?? project.strategy) === "ai_rebase_merge"
  ) {
    return {
      policy: null,
      error: {
        code: "PRECONDITION",
        reason: "delivery_ai_rebase_flow_only",
        field: "strategy",
        message: null,
      },
    };
  }
  try {
    const { policy } = resolveLayeredDeliveryPolicy({
      projectMainBranch: project.mainBranch,
      baseFallbackBranch: project.baseBranch ?? project.mainBranch,
      projectDefault: project,
      projectRestrictions: {
        allowedStrategies: project.allowedStrategies
          ? [...project.allowedStrategies]
          : undefined,
        allowedTargetBranches: project.allowedTargetBranches
          ? [...project.allowedTargetBranches]
          : undefined,
        requirePullRequestForProtectedTargets:
          project.requirePullRequestForProtectedTargets,
        allowAutoPush: project.allowAutoPush,
        allowAutoTrigger: project.allowAutoTrigger,
      },
      linkOverride: override,
      isDirectAgent: !project.flowBacked,
    });

    return { policy: deliveryPolicyForLaunch(policy), error: null };
  } catch (error) {
    if (isMaisterError(error)) {
      const details =
        error.details && typeof error.details === "object"
          ? (error.details as Record<string, unknown>)
          : null;
      const reason =
        typeof details?.reason === "string" ? details.reason : null;
      const field = typeof details?.field === "string" ? details.field : null;

      return {
        policy: null,
        error: {
          code: error.code,
          reason,
          field,
          message: error.message || null,
        },
      };
    }
    throw error;
  }
}

export function attachmentDeliveryPreview(
  project: AttachedAgentProjectDeliveryContext | undefined,
  override: DeliveryPolicyOverride | null,
): DeliveryPolicy | null {
  return evaluateAttachmentDeliveryPreview(project, override).policy;
}
