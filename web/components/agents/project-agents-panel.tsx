import type { ReactElement } from "react";

import Link from "next/link";
import { getTranslations } from "next-intl/server";

import { listDetachedProjectAgents } from "@/lib/agents/activity-access";
import { AgentsAttachPanel } from "@/components/board/panels/agents-attach-panel";
import {
  loadProjectAgentsPanelData,
  type ProjectAgentsMcpRequirement,
} from "@/lib/agents/project-agents-view";
import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";
import { requireActiveSession } from "@/lib/authz";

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
  const actor = await requireActiveSession();
  const [t, detached, { attached, available, availableFlows }] =
    await Promise.all([
      getTranslations("agentWork"),
      agentId === undefined ? listDetachedProjectAgents(projectId) : [],
      loadProjectAgentsPanelData({
        projectId,
        userId: actor.id,
        canReadRepoFiles,
        mcpRequirements,
        agentId,
      }),
    ]);

  return (
    <>
      <AgentsAttachPanel
        attached={attached}
        available={available}
        availableFlows={availableFlows}
        canManage={canManage}
        eventKinds={[...AGENT_TRIGGER_EVENT_KINDS]}
        runners={runners}
        slug={slug}
      />
      {detached.length ? (
        <section aria-label={t("detached")} className="mt-6 space-y-2">
          <h2 className="text-sm font-semibold">{t("detached")}</h2>
          <ul className="divide-y divide-line rounded-lg border border-line bg-paper px-4">
            {detached.map((agent) => (
              <li
                key={agent.agentId}
                className="flex flex-wrap items-baseline justify-between gap-2 py-3"
              >
                <Link
                  className="text-sm underline"
                  data-testid="detached-agent-link"
                  href={`/projects/${encodeURIComponent(slug)}/agents/${encodeURIComponent(agent.agentId)}`}
                >
                  {agent.displayName}
                </Link>
                <code className="break-all text-xs text-mute">
                  {agent.agentId}
                </code>
              </li>
            ))}
          </ul>
        </section>
      ) : null}
    </>
  );
}
