import type { FlowYamlV1 } from "@/lib/config.schema";

import { flowNodeIdSchema } from "@/lib/config.schema";

export type OfflineCommand = Readonly<{
  nodeId: string;
  workload: "cli" | "check";
  gateIds?: readonly string[];
}>;

function authorNodeIndex(manifest: FlowYamlV1): number {
  if (
    manifest.nodes.length >= 2 &&
    manifest.nodes.at(-1)?.type === "human"
  ) {
    return manifest.nodes.length - 2;
  }

  return manifest.nodes.length - 1;
}

/** Qualify the entire prefix before the first effect. The final author is checked separately. */
export function offlineCommandPrefix(
  manifest: FlowYamlV1,
): readonly OfflineCommand[] | null {
  const commands: OfflineCommand[] = [];
  const literal = (command: string) =>
    !command.includes("{{") &&
    !command.includes("MAISTER_FLOW_DIR") &&
    !command.includes("\0");

  if (manifest.requirements?.some(({ probe }) => !literal(probe))) return null;
  const authorIndex = authorNodeIndex(manifest);
  if (authorIndex < 0 || manifest.nodes[authorIndex]?.type !== "ai_coding") return null;
  for (const [index, node] of manifest.nodes.slice(0, authorIndex).entries()) {
    if (
      (node.type !== "cli" && node.type !== "check") ||
      Object.keys(node).some(
        (key) => !["id", "type", "action", "transitions", "pre_finish"].includes(key),
      ) ||
      Object.keys(node.action).some((key) => key !== "command") ||
      !literal(node.action.command) ||
      Object.keys(node.transitions ?? {}).length !== 1 ||
      node.transitions?.success !== manifest.nodes[index + 1].id
    )
      return null;
    const gateIds = new Set<string>();
    if (node.pre_finish) {
      if (Object.keys(node.pre_finish).some((key) => key !== "gates") ||
          !node.pre_finish.gates?.length)
        return null;
      for (const gate of node.pre_finish.gates) {
        if (
          Object.keys(gate).some((key) => !["id", "kind", "mode", "command"].includes(key)) ||
          gate.kind !== "command_check" ||
          gate.mode !== "blocking" ||
          !gate.command ||
          !literal(gate.command) ||
          !flowNodeIdSchema.safeParse(gate.id).success ||
          gateIds.has(gate.id)
        )
          return null;
        gateIds.add(gate.id);
      }
    }
    commands.push({
      nodeId: node.id,
      workload: node.type,
      ...(gateIds.size ? { gateIds: [...gateIds] } : {}),
    });
  }
  return commands;
}

export function hasWorkspaceCommands(manifest: FlowYamlV1): boolean {
  const authorIndex = authorNodeIndex(manifest);

  return Boolean(manifest.setup || manifest.requirements?.length || authorIndex > 0);
}
