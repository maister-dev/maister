import { createHash } from "node:crypto";

/** The supervisor selects a single sealed persona by step id. A verifier can
 * rotate across targets, but two participants must never share this key. */
export function consensusRoleStep(
  nodeId: string,
  role: { verifier: string } | { synthesizer: true },
): string {
  const digest = createHash("sha256")
    .update(JSON.stringify([nodeId, role]))
    .digest("hex");

  return `consensus-${digest}`;
}
