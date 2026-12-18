import type { AgentEventMatchFilters } from "@/lib/agents/event-match";
import type { ReactElement } from "react";
import type { AgentActivitySummary } from "@/lib/agents/activity-queries";
import type { AgentConfigParam } from "@/lib/agents/definition";

import { eq } from "drizzle-orm";

import {
  AgentsAttachPanel,
  type AgentRecommendedView,
} from "@/components/board/panels/agents-attach-panel";
import { readDivergentAgentIds } from "@/lib/agents/project-instance-profile";
import { getDb } from "@/lib/db/client";
import { flows } from "@/lib/db/schema";
import { reviewedProjectAgents } from "@/lib/agents/project-links";
import { AGENT_TRIGGER_EVENT_KINDS } from "@/lib/domain-events/taxonomy";

function toRecommendedView(rec: unknown): AgentRecommendedView | null {
  if (!rec || typeof rec !== "object") return null;
  const r = rec as {
    runner?: string;
    branch_base?: string;
    cron?: { expr: string; timezone: string };
    events?: string[];
    eventFilters?: AgentEventMatchFilters;
    mention?: boolean;
    executionPolicy?: {
      autoApply?: "off" | "permissions" | "full";
      onBudgetBreach?: "escalate" | "terminate" | "terminate_restorable";
    };
  };

  return {
    ...(r.runner !== undefined ? { runner: r.runner } : {}),
    ...(r.branch_base !== undefined ? { branchBase: r.branch_base } : {}),
    ...(r.cron !== undefined ? { cron: r.cron } : {}),
    ...(r.events !== undefined ? { events: r.events } : {}),
    ...(r.eventFilters !== undefined ? { eventFilters: r.eventFilters } : {}),
    ...(r.mention !== undefined ? { mention: r.mention } : {}),
    ...(r.executionPolicy !== undefined
      ? { executionPolicy: r.executionPolicy }
      : {}),
  };
}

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
  mcpRequirements: Array<{
    refId: string;
    declaredBy: string[];
    classification: string;
  }>;
}): Promise<ReactElement> {
  const view = await reviewedProjectAgents(projectId);
  const projectFlows = await getDb()
    .select({ id: flows.flowRefId, label: flows.flowRefId })
    .from(flows)
    .where(eq(flows.projectId, projectId));
  const visibleRows = view.attached.filter(
    (row) => agentId === undefined || row.agent.id === agentId,
  );
  const diverged = canReadRepoFiles
    ? await readDivergentAgentIds(
        getDb(),
        projectId,
        visibleRows.map((row) => row.agent.id as string),
      )
    : new Set<string>();
  // ADR-129 (W-G, T7.2): an agent's effective MCPs = the refs it declares,
  // resolved through the project's bindings. The hub already threads bindings
  // into `requirements` and stamps `declaredBy: ["agent:<id>", …]`, so filtering
  // by that label yields each agent's effective set (D5 — one resolution path).
  const effectiveMcpsFor = (
    agentId: string,
  ): Array<{ refId: string; classification: string }> =>
    mcpRequirements
      .filter((r) => r.declaredBy.includes(`agent:${agentId}`))
      .map((r) => ({ refId: r.refId, classification: r.classification }));

  return (
    <AgentsAttachPanel
      attached={visibleRows.map((row) => ({
        linkId: row.linkId,
        review: view.reviews.get(String(row.agent.id))?.guard,
        promptDiverged: diverged.has(row.agent.id as string),
        activity: row.agent.activity as AgentActivitySummary | undefined,
        enabled: row.enabled,
        runnerOverrideId: row.runnerOverrideId,
        branchBase: row.branchBase,
        executionPolicyOverride: row.executionPolicyOverride,
        config: row.config,
        canReadBrain: row.canReadBrain,
        canWriteBrain: row.canWriteBrain,
        memoryEnabled: row.memoryEnabled,
        memoryWritePolicy: row.memoryWritePolicy,
        crossProjectReach: row.crossProjectReach,
        schedulesRevision: row.schedulesRevision,
        schedules: canReadRepoFiles
          ? row.schedules
          : row.schedules.map(
              ({
                requestAtLaunch: _request,
                assignmentReview: _review,
                ...schedule
              }) => schedule,
            ),
        agent: {
          id: row.agent.id as string,
          name: row.agent.name as string,
          packageName: row.agent.packageName as string,
          kind: row.agent.kind as "operational" | "code_delivery",
          workspace: row.agent.workspace as string,
          mode: row.agent.mode as string,
          triggers: row.agent.triggers as string[],
          riskTier: row.agent.riskTier as string,
          enabled: row.agent.enabled as boolean,
          quarantinedAt: row.agent.quarantinedAt
            ? new Date(row.agent.quarantinedAt as Date).toISOString()
            : null,
          flowRef: (row.agent.flowRef as string | null) ?? null,
          recommended: toRecommendedView(row.agent.recommended),
          configSchema:
            (row.agent.configSchema as AgentConfigParam[] | null) ?? null,
          effectiveMcps: effectiveMcpsFor(row.agent.id as string),
        },
      }))}
      available={(agentId === undefined ? view.available : []).map((agent) => ({
        id: agent.id as string,
        review: view.reviews.get(String(agent.id))?.guard,
        name: agent.name as string,
        packageName: agent.packageName as string,
        recommended: toRecommendedView(agent.recommended),
        configSchema: (agent.configSchema as AgentConfigParam[] | null) ?? null,
      }))}
      availableFlows={projectFlows}
      canManage={canManage}
      eventKinds={[...AGENT_TRIGGER_EVENT_KINDS]}
      runners={runners}
      slug={slug}
    />
  );
}
