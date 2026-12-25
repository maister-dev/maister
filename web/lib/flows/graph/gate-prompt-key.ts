import "server-only";

export type GatePromptOwner = Readonly<{
  variant: "gate_skill" | "gate_ai";
  nodeAttemptId: string;
  gateId: string;
  evaluationId: string;
  promptOrdinal: number;
}>;

export function gatePromptOperationKey(owner: GatePromptOwner): string {
  return `flow_node_attempt:${owner.variant}:${owner.evaluationId}:${owner.promptOrdinal}`;
}
