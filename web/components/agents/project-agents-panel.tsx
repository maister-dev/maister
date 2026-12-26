import type { ReactElement } from "react";

import { AgentsAttachPanel } from "@/components/board/panels/agents-attach-panel";
import {
  loadProjectAgentsPanelData,
  type ProjectAgentsMcpRequirement,
} from "@/lib/agents/project-agents-view";
import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";

export async function ProjectAgentsPanel({
  slug,
  projectId,
  canManage,
  canReadRepoFiles,
  runners,
  mcpRequirements,
  agentId,
}: {
  slug: string;
  projectId: string;
  canManage: boolean;
  canReadRepoFiles: boolean;
  agentId?: string;
  runners: Array<{ id: string; label: string }>;
  mcpRequirements: ProjectAgentsMcpRequirement[];
}): Promise<ReactElement> {
  const { attached, available, availableFlows } =
    await loadProjectAgentsPanelData({
      projectId,
      canReadRepoFiles,
      mcpRequirements,
      agentId,
    });

  return (
    <AgentsAttachPanel
      attached={attached}
      available={available}
      availableFlows={availableFlows}
      canManage={canManage}
      eventKinds={[...AGENT_TRIGGER_EVENT_KINDS]}
      runners={runners}
      slug={slug}
    />
  );
}
