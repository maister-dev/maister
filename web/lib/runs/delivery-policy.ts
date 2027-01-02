import { z } from "zod";

import {
  DELIVERY_POLICY_PUSH_MODES,
  DELIVERY_POLICY_STRATEGIES,
  DELIVERY_POLICY_TRIGGERS,
} from "../../../runtime/agent-tool-authority";
import { MaisterError } from "@/lib/errors-core";

export type DeliveryPolicyStrategy = z.infer<
  typeof deliveryPolicyStrategySchema
>;

export type DeliveryPolicyPush = "never" | "on_success";

export type DeliveryPolicyTrigger = "manual" | "auto_on_ready";

/** Addressed repositories require human confirmation before a direct agent can publish. */
export function supportsDirectAgentAutomaticDelivery(sourceKind: "local" | "remote"): boolean {
  return sourceKind === "local";
}

export type DeliveryObligation = "code_delivery" | "non_code_report";

export type DeliveryTargetOrigin =
  | "launch_override"
  | "link_override"
  | "project_default"
  | "project_main"
  | "base_derived";

export type DeliveryPolicy = {
  strategy: DeliveryPolicyStrategy;
  push: DeliveryPolicyPush;
  trigger: DeliveryPolicyTrigger;
  targetBranch: string;
  // ADR-207: run-snapshot only (never project/flow config) — whether a
  // confirmed merge of this Run's PR may complete its task.
  resolvesTask?: boolean;
  // ADR-255 (P7/DAD-09): frozen required outcome for primary agent Runs.
  // Absent on historical runs ⇒ code_delivery. Never downgraded post-acceptance.
  deliveryObligation?: DeliveryObligation;
  // ADR-255 (P7/DAD-07): preserves explicit target-branch origin separately
  // from preparation-base fallback.
  targetBranchOrigin?: DeliveryTargetOrigin;
};

export type StoredDeliveryPolicy = Omit<
  DeliveryPolicy,
  "targetBranch" | "resolvesTask" | "deliveryObligation" | "targetBranchOrigin"
> & {
  targetBranch: string | null;
};

export type DeliveryPolicyOverride = Partial<StoredDeliveryPolicy>;

/** A fresh request must recompute Run-only authority from current settings. */
export function deliveryPolicyForRequest(
  policy: StoredDeliveryPolicy,
): StoredDeliveryPolicy {
  const { strategy, push, trigger, targetBranch } = policy;

  return { strategy, push, trigger, targetBranch };
}

export type LegacyPromotionMode =
  "local_merge" | "rebase_merge" | "pull_request";

export type EffectivePromotionMode = DeliveryPolicyStrategy;

export const deliveryPolicyStrategySchema = z.enum(DELIVERY_POLICY_STRATEGIES);

export const deliveryPolicyPushSchema = z.enum(DELIVERY_POLICY_PUSH_MODES);

export const deliveryPolicyTriggerSchema = z.enum(DELIVERY_POLICY_TRIGGERS);

export const deliveryObligationSchema = z.enum([
  "code_delivery",
  "non_code_report",
]);

export const storedDeliveryPolicySchema = z
  .object({
    strategy: deliveryPolicyStrategySchema,
    push: deliveryPolicyPushSchema,
    trigger: deliveryPolicyTriggerSchema,
    targetBranch: z.string().min(1).nullable(),
  })
  .strict();

export const deliveryPolicyOverrideSchema = storedDeliveryPolicySchema
  .partial()
  .strict();

/**
 * ADR-255 (P7/DAD-07): mandatory project-level delivery restrictions, stored
 * separately from `delivery_policy_default` so project admins can allow or
 * forbid strategies, automatic pushes, automatic triggers, and target branches
 * independently of defaults.
 */
export const projectDeliveryPolicyRestrictionsSchema = z
  .object({
    allowedStrategies: z
      .array(deliveryPolicyStrategySchema)
      .min(1)
      .max(5)
      .refine(
        (items) => new Set(items).size === items.length,
        "allowedStrategies must not repeat",
      )
      .optional(),
    allowAutoPush: z.boolean().optional(),
    allowAutoTrigger: z.boolean().optional(),
    allowedTargetBranches: z
      .array(z.string().min(1).max(255))
      .min(1)
      .max(32)
      .refine(
        (items) => new Set(items).size === items.length,
        "allowedTargetBranches must not repeat",
      )
      .optional(),
    requirePullRequestForProtectedTargets: z.boolean().optional(),
  })
  .strict();

export type ProjectDeliveryPolicyRestrictions = z.infer<
  typeof projectDeliveryPolicyRestrictionsSchema
>;

export type DeliveryPolicyFieldOrigin =
  | "launch_override"
  | "link_override"
  | "project_default"
  | "project_legacy";

export type ResolvedLayeredDeliveryPolicy = Readonly<{
  policy: DeliveryPolicy;
  origins: Readonly<{
    strategy: DeliveryPolicyFieldOrigin;
    push: DeliveryPolicyFieldOrigin;
    trigger: DeliveryPolicyFieldOrigin;
    targetBranch: DeliveryTargetOrigin;
  }>;
}>;

/** Absent on legacy snapshots: every PR delivery before ADR-207 resolved its task. */
export function snapshotResolvesTask(snapshot: unknown): boolean {
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    return (snapshot as { resolvesTask?: unknown }).resolvesTask !== false;
  }

  return true;
}

/** Absent on legacy snapshots: default obligation is reviewed code delivery. */
export function snapshotDeliveryObligation(
  snapshot: unknown,
): DeliveryObligation {
  if (snapshot && typeof snapshot === "object" && !Array.isArray(snapshot)) {
    const raw = (snapshot as { deliveryObligation?: unknown })
      .deliveryObligation;

    if (raw === "non_code_report") return "non_code_report";
  }

  return "code_delivery";
}

export function defaultDeliveryPolicy(
  projectMainBranch: string,
): DeliveryPolicy {
  return {
    strategy: "merge",
    push: "never",
    trigger: "manual",
    targetBranch: projectMainBranch,
  };
}

export function deliveryPolicyFromLegacyPromotionMode(args: {
  projectPromotionMode?: string | null;
  projectMainBranch: string;
}): DeliveryPolicy {
  return {
    ...defaultDeliveryPolicy(args.projectMainBranch),
    strategy:
      args.projectPromotionMode === "pull_request"
        ? "pull_request"
        : args.projectPromotionMode === "rebase_merge"
          ? "rebase_merge"
          : "merge",
  };
}

export function strategyFromLegacyPromotionMode(
  mode: LegacyPromotionMode,
): "merge" | "rebase_merge" | "pull_request" {
  return mode === "pull_request"
    ? "pull_request"
    : mode === "rebase_merge"
      ? "rebase_merge"
      : "merge";
}

export function legacyPromotionModeFromStrategy(
  strategy: DeliveryPolicyStrategy,
): LegacyPromotionMode {
  return strategy === "pull_request"
    ? "pull_request"
    : strategy === "rebase_merge" || strategy === "ai_rebase_merge"
      ? "rebase_merge"
      : "local_merge";
}

export function effectivePromotionModeFromPolicy(
  policy: DeliveryPolicy,
): EffectivePromotionMode {
  return policy.strategy;
}

export function resolveDeliveryPolicy(args: {
  projectDefault?: StoredDeliveryPolicy | null;
  projectPromotionMode?: string | null;
  projectMainBranch: string;
  launchOverride?: DeliveryPolicyOverride | null;
}): DeliveryPolicy {
  const base = args.projectDefault
    ? {
        ...args.projectDefault,
        targetBranch:
          args.projectDefault.targetBranch ?? args.projectMainBranch,
      }
    : deliveryPolicyFromLegacyPromotionMode({
        projectPromotionMode: args.projectPromotionMode,
        projectMainBranch: args.projectMainBranch,
      });
  const override = args.launchOverride ?? {};

  return {
    strategy: override.strategy ?? base.strategy,
    push: override.push ?? base.push,
    trigger: override.trigger ?? base.trigger,
    targetBranch:
      override.targetBranch === undefined || override.targetBranch === null
        ? base.targetBranch
        : override.targetBranch,
  };
}

/** A Flow driven by an attachment inherits its sparse policy before launch choices.
 * Ordinary Flows retain their preparation-base default for an omitted target. */
export function resolveFlowDeliveryPolicy(args: {
  project: {
    mainBranch: string;
    promotionMode: string | null;
    deliveryPolicyDefault: StoredDeliveryPolicy | null;
  };
  baseBranch: string;
  agentDeliveryPolicyOverride?: DeliveryPolicyOverride | null;
  launchOverride: DeliveryPolicyOverride;
}): DeliveryPolicy {
  const defaults = {
    projectDefault: args.project.deliveryPolicyDefault,
    projectPromotionMode: args.project.promotionMode,
    projectMainBranch: args.project.mainBranch,
  };
  const policy = args.agentDeliveryPolicyOverride !== undefined
    ? resolveLayeredDeliveryPolicy({
        ...defaults,
        linkOverride: args.agentDeliveryPolicyOverride,
        launchOverride: args.launchOverride,
        baseFallbackBranch: args.baseBranch,
      }).policy
    : resolveDeliveryPolicy({
        ...defaults,
        launchOverride: {
          ...args.launchOverride,
          targetBranch: args.launchOverride.targetBranch ?? args.baseBranch,
        },
      });
  return deliveryPolicyForLaunch(policy);
}

/**
 * ADR-255 (P7/DAD-07): resolves layered delivery policy across:
 *   project default -> sparse attachment override -> permitted launch override
 * while preserving explicit integration-target origin separately from
 * preparation-base fallback (`baseFallbackBranch`), enforcing mandatory
 * `projectRestrictions`, and rejecting inconsistent manual/auto-push combinations.
 */
export function resolveLayeredDeliveryPolicy(args: {
  projectDefault?: StoredDeliveryPolicy | null;
  projectPromotionMode?: string | null;
  projectMainBranch: string;
  projectRestrictions?: ProjectDeliveryPolicyRestrictions | null;
  linkOverride?: DeliveryPolicyOverride | null;
  launchOverride?: DeliveryPolicyOverride | null;
  baseFallbackBranch?: string | null;
  isDirectAgent?: boolean;
  isBranchContinuation?: boolean;
  isAddressedWorkspace?: boolean;
}): ResolvedLayeredDeliveryPolicy {
  const baseOrigin: DeliveryPolicyFieldOrigin = args.projectDefault
    ? "project_default"
    : "project_legacy";
  const base = args.projectDefault
    ? {
        ...args.projectDefault,
        targetBranch:
          args.projectDefault.targetBranch ?? args.projectMainBranch,
      }
    : deliveryPolicyFromLegacyPromotionMode({
        projectPromotionMode: args.projectPromotionMode,
        projectMainBranch: args.projectMainBranch,
      });
  const link = args.linkOverride ?? {};
  const launch = args.launchOverride ?? {};

  const strategy: DeliveryPolicyStrategy =
    launch.strategy ?? link.strategy ?? base.strategy;
  const strategyOrigin: DeliveryPolicyFieldOrigin =
    launch.strategy !== undefined
      ? "launch_override"
      : link.strategy !== undefined
        ? "link_override"
        : baseOrigin;

  const push: DeliveryPolicyPush = launch.push ?? link.push ?? base.push;
  const pushOrigin: DeliveryPolicyFieldOrigin =
    launch.push !== undefined
      ? "launch_override"
      : link.push !== undefined
        ? "link_override"
        : baseOrigin;

  const manualAgentDelivery = args.isDirectAgent && args.isAddressedWorkspace && !args.isBranchContinuation;
  if (manualAgentDelivery && launch.trigger === "auto_on_ready") {
    throw new MaisterError("PRECONDITION", "Remote agent publication requires manual review", {
      details: { reason: "delivery_policy_inconsistent", field: "trigger" },
    });
  }
  const trigger: DeliveryPolicyTrigger = manualAgentDelivery
    ? "manual"
    : launch.trigger ?? link.trigger ?? base.trigger;
  const triggerOrigin: DeliveryPolicyFieldOrigin =
    launch.trigger !== undefined
      ? "launch_override"
      : link.trigger !== undefined
        ? "link_override"
        : baseOrigin;

  // Preserve explicit integration target origin before any preparation-base fallback!
  let targetBranch: string;
  let targetBranchOrigin: DeliveryTargetOrigin;

  if (launch.targetBranch !== undefined && launch.targetBranch !== null) {
    targetBranch = launch.targetBranch;
    targetBranchOrigin = "launch_override";
  } else if (link.targetBranch !== undefined && link.targetBranch !== null) {
    targetBranch = link.targetBranch;
    targetBranchOrigin = "link_override";
  } else if (
    args.projectDefault?.targetBranch !== undefined &&
    args.projectDefault.targetBranch !== null
  ) {
    targetBranch = args.projectDefault.targetBranch;
    targetBranchOrigin = "project_default";
  } else if (args.baseFallbackBranch) {
    targetBranch = args.baseFallbackBranch;
    targetBranchOrigin = "base_derived";
  } else {
    targetBranch = args.projectMainBranch;
    targetBranchOrigin = "project_main";
  }

  // Validate inconsistent publish_branch combinations (never silently flip an
  // explicitly requested manual/never policy into an automatic publication grant).
  // ADR-257 (P9): existing-branch continuations are ALWAYS manual-only, even for
  // branch-only delivery, so manual trigger on publish_branch is valid there.
  if (
    !args.isBranchContinuation &&
    strategy === "publish_branch" &&
    (push === "never" || (!manualAgentDelivery && trigger === "manual"))
  ) {
    const explicitManualPush =
      launch.push === "never" ||
      (launch.push === undefined && link.push === "never");
    const explicitManualTrigger = !manualAgentDelivery && (
      launch.trigger === "manual" ||
      (launch.trigger === undefined && link.trigger === "manual")
    );

    if (explicitManualPush || explicitManualTrigger) {
      throw new MaisterError(
        "CONFIG",
        "publish_branch requires push=on_success and trigger=auto_on_ready; remove conflicting manual or push=never overrides or choose a manual strategy",
        {
          details: {
            reason: "delivery_policy_inconsistent",
            strategy,
            push,
            trigger,
          },
        },
      );
    }
  }

  // Enforce direct-agent auto-merge prohibition: no direct-agent automatic
  // integration into target branch (ADR-255 P7).
  if (
    args.isDirectAgent &&
    trigger === "auto_on_ready" &&
    (strategy === "merge" ||
      strategy === "rebase_merge" ||
      strategy === "ai_rebase_merge")
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `Direct agent delivery does not allow automatic ${strategy} integration; use manual review or publish_branch/pull_request`,
      {
        details: {
          reason: "delivery_policy_inconsistent",
          strategy,
          trigger,
        },
      },
    );
  }

  // Enforce mandatory project restrictions.
  assertDeliveryPolicyRestrictions({
    policy: {
      strategy,
      push,
      trigger,
      targetBranch,
      targetBranchOrigin,
    },
    projectMainBranch: args.projectMainBranch,
    projectRestrictions: args.projectRestrictions ?? null,
    isBranchContinuation: args.isBranchContinuation,
    isAddressedWorkspace: args.isAddressedWorkspace,
  });

  return {
    policy: {
      strategy,
      push,
      trigger,
      targetBranch,
      targetBranchOrigin,
    },
    origins: {
      strategy: strategyOrigin,
      push: pushOrigin,
      trigger: triggerOrigin,
      targetBranch: targetBranchOrigin,
    },
  };
}

/** Automatic PR and branch publication push even when the stored push axis is never. */
export function automaticDeliveryPushesRemote(
  strategy: DeliveryPolicyStrategy,
  push: DeliveryPolicyPush,
): boolean {
  return strategy === "pull_request" || strategy === "publish_branch" || push === "on_success";
}

/**
 * ADR-255 (P7/DAD-07): enforces mandatory project-level delivery restrictions
 * against the actual Git/PR operation that will execute. Shared across launch
 * resolution, project defaults validation, automatic delivery, and every
 * manual/addressed/scratch promotion path.
 */
export function assertDeliveryPolicyRestrictions(args: {
  policy: DeliveryPolicy;
  projectMainBranch: string;
  projectRestrictions: ProjectDeliveryPolicyRestrictions | null | undefined;
  isBranchContinuation?: boolean;
  isAddressedWorkspace?: boolean;
  effectiveTrigger?: DeliveryPolicyTrigger;
}): void {
  const restrictions = args.projectRestrictions ?? null;

  if (!restrictions) return;

  const { strategy, push, targetBranch } = args.policy;
  const trigger = args.effectiveTrigger ?? args.policy.trigger;

  if (
    restrictions.allowedStrategies &&
    !restrictions.allowedStrategies.includes(strategy)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `Delivery strategy "${strategy}" is disallowed by project delivery restrictions (allowed: ${restrictions.allowedStrategies.join(", ")})`,
      {
        details: {
          reason: "delivery_policy_restricted",
          field: "strategy",
          strategy,
          allowedStrategies: restrictions.allowedStrategies,
        },
      },
    );
  }

  const effectivePush =
    strategy === "publish_branch" && !args.isBranchContinuation
      ? "on_success"
      : push;
  const effectiveTrigger: DeliveryPolicyTrigger = args.isBranchContinuation
    ? "manual"
    : strategy === "publish_branch"
      ? "auto_on_ready"
      : trigger;
  // Automatic pull_request always pushes the branch before creating/updating
  // the PR even when `push` is stored as `"never"`, so `allowAutoPush: false`
  // MUST forbid automatic pull_request as well as unattended `push=on_success`
  // and `publish_branch`. Human-confirmed manual addressed PR/merge promotions
  // require remote push by protocol and remain permitted under allowAutoPush=false.
  const isManualAddressedPublish =
    args.isAddressedWorkspace === true &&
    effectiveTrigger === "manual" &&
    (strategy !== "publish_branch" || args.isBranchContinuation === true);
  const performsAutomaticPush = effectiveTrigger === "auto_on_ready"
    ? automaticDeliveryPushesRemote(strategy, effectivePush)
    : !isManualAddressedPublish && effectivePush === "on_success";

  if (restrictions.allowAutoPush === false && performsAutomaticPush) {
    throw new MaisterError(
      "PRECONDITION",
      "Automatic push (push=on_success, publish_branch, or automatic pull_request) is disallowed by project delivery restrictions",
      {
        details: {
          reason: "delivery_policy_restricted",
          field: "push",
          push: effectivePush,
          strategy,
          trigger: effectiveTrigger,
        },
      },
    );
  }

  if (
    restrictions.allowAutoTrigger === false &&
    effectiveTrigger === "auto_on_ready"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Automatic delivery trigger (auto_on_ready) is disallowed by project delivery restrictions",
      {
        details: {
          reason: "delivery_policy_restricted",
          field: "trigger",
          trigger: effectiveTrigger,
        },
      },
    );
  }

  if (
    restrictions.allowedTargetBranches &&
    !restrictions.allowedTargetBranches.includes(targetBranch)
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `Integration target branch "${targetBranch}" is disallowed by project delivery restrictions`,
      {
        details: {
          reason: "delivery_policy_restricted",
          field: "targetBranch",
          targetBranch,
          allowedTargetBranches: restrictions.allowedTargetBranches,
        },
      },
    );
  }

  if (
    restrictions.requirePullRequestForProtectedTargets === true &&
    targetBranch === args.projectMainBranch &&
    strategy !== "pull_request" &&
    strategy !== "publish_branch"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `Target branch "${targetBranch}" requires pull_request delivery under project delivery restrictions`,
      {
        details: {
          reason: "delivery_policy_restricted",
          field: "strategy",
          targetBranch,
          strategy,
        },
      },
    );
  }
}

export function switchDeliveryPolicyToManual(
  policy: DeliveryPolicy,
): DeliveryPolicy {
  return { ...policy, trigger: "manual" };
}

export function deliveryPolicyForLaunch(
  policy: DeliveryPolicy,
  options?: Readonly<{ requireManualBranchContinuation?: boolean; requireManualReview?: boolean }>,
): DeliveryPolicy {
  if (options?.requireManualBranchContinuation) {
    return { ...policy, trigger: "manual" };
  }

  const resolved: DeliveryPolicy = policy.strategy === "publish_branch"
    ? { ...policy, push: "on_success", trigger: "auto_on_ready" }
    : policy;

  return options?.requireManualReview ? switchDeliveryPolicyToManual(resolved) : resolved;
}
