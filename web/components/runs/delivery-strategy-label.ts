import type { DeliveryPolicyStrategy } from "@/lib/runs/delivery-policy";

export type DeliveryStrategyMessageKey =
  | "strategyMerge"
  | "strategyRebaseMerge"
  | "strategyPullRequest"
  | "strategyAiRebaseMerge"
  | "strategyPublishBranch";

export const DELIVERY_STRATEGY_MESSAGE_KEY: Readonly<
  Record<DeliveryPolicyStrategy, DeliveryStrategyMessageKey>
> = {
  merge: "strategyMerge",
  rebase_merge: "strategyRebaseMerge",
  pull_request: "strategyPullRequest",
  ai_rebase_merge: "strategyAiRebaseMerge",
  publish_branch: "strategyPublishBranch",
};

export function isDeliveryPolicyStrategy(
  value: unknown,
): value is DeliveryPolicyStrategy {
  return (
    typeof value === "string" &&
    Object.hasOwn(DELIVERY_STRATEGY_MESSAGE_KEY, value)
  );
}

export function deliveryStrategyMessageKey(
  strategy: DeliveryPolicyStrategy,
): DeliveryStrategyMessageKey {
  return DELIVERY_STRATEGY_MESSAGE_KEY[strategy];
}

export function deliveryStrategyLabel(
  strategy: string | null | undefined,
  translate: (key: DeliveryStrategyMessageKey) => string,
  fallback = "—",
): string {
  if (!isDeliveryPolicyStrategy(strategy)) {
    return strategy ?? fallback;
  }

  return translate(DELIVERY_STRATEGY_MESSAGE_KEY[strategy]);
}

export function buildDeliveryStrategyLabels(
  translate: (key: DeliveryStrategyMessageKey) => string,
): Record<DeliveryPolicyStrategy, string> {
  return {
    merge: translate("strategyMerge"),
    rebase_merge: translate("strategyRebaseMerge"),
    pull_request: translate("strategyPullRequest"),
    ai_rebase_merge: translate("strategyAiRebaseMerge"),
    publish_branch: translate("strategyPublishBranch"),
  };
}
