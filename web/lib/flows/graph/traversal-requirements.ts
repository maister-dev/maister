import type { RetryPolicy } from "@/lib/config.schema";
import type { CompiledNode, FlowGraph } from "./compile";

export function hasMutationGate(node: CompiledNode): boolean {
  return (
    node.output?.changes?.required === true ||
    node.gates.some(
      (gate) =>
        gate.must_touch !== undefined || gate.must_not_touch !== undefined,
    )
  );
}

/** The same pre-attempt witnesses drive admission and the actual graph traversal. */
export function workspaceCheckpointTargets(graph: FlowGraph): ReadonlySet<string> {
  const targets = new Set<string>();
  for (const node of graph.nodes.values()) {
    const retry = (node.source.node as { retry_policy?: RetryPolicy }).retry_policy;
    if ((retry && retry.workspace !== "keep") || hasMutationGate(node))
      targets.add(node.id);
    if (!node.rework?.workspacePolicies.some((policy) => policy !== "keep")) continue;
    for (const target of node.rework.allowedTargets) targets.add(target);
    if (node.output?.result?.on_mismatch === "retry") targets.add(node.id);
  }
  return targets;
}

/** Classify the actual action/gate dispatch paths before selecting traversal ownership. */
export function flowTraversalRequirements(graph: FlowGraph): Readonly<{
  ownedPrompts: boolean;
  cliActions: boolean;
}> {
  const nodes = [...graph.nodes.values()];

  return {
    ownedPrompts: nodes.some(
      (node) =>
        ["ai_coding", "judge", "orchestrator", "consensus"].includes(
          node.nodeType,
        ) ||
        node.gates.some(
          (gate) => gate.kind === "ai_judgment" || gate.kind === "skill_check",
        ),
    ),
    cliActions: nodes.some(
      (node) =>
        node.nodeType === "cli" ||
        node.nodeType === "check" ||
        node.gates.some((gate) => gate.kind === "command_check"),
    ),
  };
}
