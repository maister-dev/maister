import type { DeliveryPolicyTrigger } from "@/lib/runs/delivery-policy";

import { promotionFromSnapshot } from "@/lib/runs/execution-policy";

/** The launch form's manual choice creates a durable hold in either launch path. */
export function launchAutoPromote(policy: { trigger: DeliveryPolicyTrigger }): boolean {
  return policy.trigger === "auto_on_ready";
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
