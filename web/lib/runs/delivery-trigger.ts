import type { DeliveryPolicyTrigger } from "@/lib/runs/delivery-policy";

import { promotionFromSnapshot } from "@/lib/runs/execution-policy";

/** The launch form's manual choice creates a durable hold in either launch path. */
export function launchAutoPromote(policy: { trigger: DeliveryPolicyTrigger }): boolean {
  return policy.trigger === "auto_on_ready";
}

/**
 * Flow-backed agents do not submit the ordinary launch form's hold. Keep
 * their reviewed trigger authoritative even on a Flow that promotes on
 * readiness, including when binding a previously accepted decision.
 */
export function flowLaunchAutoPromote(input: {
  agentId?: string | null;
  autoPromote?: boolean;
  deliveryPolicy: { trigger: DeliveryPolicyTrigger };
}): boolean {
  return input.autoPromote !== false &&
    (!input.agentId || launchAutoPromote(input.deliveryPolicy));
}

/** Promotion holds take precedence. This is the trigger once the hold is absent. */
export function unheldDeliveryTrigger(run: {
  runKind: string;
  deliveryPolicySnapshot: { trigger?: string | null; strategy?: string } | null;
  executionPolicy: unknown;
}): DeliveryPolicyTrigger {
  const policy = run.deliveryPolicySnapshot;

  if (policy?.trigger === "auto_on_ready") return "auto_on_ready";
  if (run.runKind === "agent" || policy?.strategy === "publish_branch") return "manual";

  return promotionFromSnapshot(run.executionPolicy);
}
