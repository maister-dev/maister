import type { FlowYamlV1 } from "@/lib/config.schema";

export type OfflineCommand = Readonly<{
  nodeId: string;
  workload: "cli" | "check";
}>;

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
  if (manifest.nodes.at(-1)?.type !== "ai_coding") return null;
  for (const [index, node] of manifest.nodes.slice(0, -1).entries()) {
    if (
      (node.type !== "cli" && node.type !== "check") ||
      Object.keys(node).some(
        (key) => !["id", "type", "action", "transitions"].includes(key),
      ) ||
      Object.keys(node.action).some((key) => key !== "command") ||
      !literal(node.action.command) ||
      Object.keys(node.transitions ?? {}).length !== 1 ||
      node.transitions?.success !== manifest.nodes[index + 1].id
    )
      return null;
    commands.push({ nodeId: node.id, workload: node.type });
  }
  return commands;
}

export function hasWorkspaceCommands(manifest: FlowYamlV1): boolean {
  return Boolean(manifest.requirements?.length || manifest.nodes.length > 1);
}
