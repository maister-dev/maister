import "server-only";

import type {
  RunnerCatalogEntry,
  ResolvedRunnerSlot,
  RunnerSnapshot,
} from "@/lib/acp-runners/resolve";
import type { FlowYamlV1 } from "@/lib/config.schema";
import type { Db } from "@/lib/execution-host/db";

import { loadParentRunnerSlot } from "@/lib/acp-runners/catalog";
import { workspaceEvidenceDigest } from "../../../../../runtime/workspace-prepare";
import { MaisterError } from "@/lib/errors";

export async function assertParentRunnerSlot(
  db: Db,
  parentRunId: string,
  slotKey: string,
  snapshot: RunnerSnapshot,
): Promise<void> {
  const slot = await loadParentRunnerSlot(db, parentRunId, slotKey);
  if (
    slot &&
    (slot.runnerId !== snapshot.id ||
      !slot.runnerSnapshot ||
      workspaceEvidenceDigest(slot.runnerSnapshot) !==
        workspaceEvidenceDigest(snapshot))
  )
    throw new MaisterError(
      "CONFLICT",
      "The consensus runner changed after parent admission",
      {
        details: { reason: "launch_runner_changed", slotKey },
      },
    );
}

type AgentRole = Readonly<{ slotKey: string; agentId: string }>;

export function consensusAgentSlots(manifest: FlowYamlV1): AgentRole[] {
  return manifest.nodes.flatMap((node) => {
    if (node.type !== "consensus") return [];
    const roles = [
      ...node.participants,
      { id: "synthesizer", agent: node.synthesizer.agent },
    ];
    return roles.flatMap(({ id, agent }) => agent
      ? [{ slotKey: `consensus:${node.id}:${id}`, agentId: agent }]
      : []);
  });
}

/** Agent roles have no editable mapping. Their effective runners still belong to the parent's placement. */
export async function resolveConsensusAgentSlots(
  db: Db,
  manifest: FlowYamlV1,
  projectId: string,
  taskId: string | null,
  catalog: readonly RunnerCatalogEntry[],
): Promise<ReadonlyArray<{ slotKey: string; status: "resolved"; resolution: ResolvedRunnerSlot }>> {
  const roles = consensusAgentSlots(manifest);
  if (!roles.length) return [];
  const { resolveAgentLaunchRuntime } = await import("@/lib/agents/launch");
  return Promise.all(roles.map(async ({ slotKey, agentId }) => {
    const runtime = await resolveAgentLaunchRuntime({
      db, projectId, taskId, agentId, workspace: "repo_read", trigger: { source: "flow" },
    }, catalog);
    if (runtime.effective.parsed.kind !== "code_delivery" || runtime.effective.parsed.flow)
      throw new MaisterError("PRECONDITION", "Consensus requires a project delivery agent", {
        details: { reason: "consensus_participant_target_unsupported", slotKey },
      });
    return { slotKey, status: "resolved" as const, resolution: { ...runtime.resolution, resolutionSource: `agent:${agentId}` } };
  }));
}
