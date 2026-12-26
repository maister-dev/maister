import type { ResolvedRoute } from "./types";

import { z } from "zod";

import { agentRoute, isAgentTool } from "../agent-tools";
import { initiativeRoute, isInitiativeTool } from "../initiative-tools";
import { isKnowledgeTool, knowledgeToolRouting } from "../knowledge-tools";
import { librarianVaultRoute } from "../librarian-vault-tools";
import { isScheduleTool, scheduleRoute } from "../schedule-tools";
import { isScratchTool, scratchRoute } from "../scratch-tools";
import { isSignalTool, signalRoute } from "../signal-tools";
import { isSpaceTool, spaceRoute } from "../space-tools";
import { installationPaging } from "../specs";
import { isTaskLaunchTool, taskLaunchRouting } from "../task-launch-tools";

import { resolveHitlRoute } from "./hitl-routing";
import { resolveMemoryEvalOpsRoute } from "./memory-eval-ops-routing";
import { resolveProjectsTasksRoute } from "./projects-tasks-routing";
import { resolveRunsArtifactsRoute } from "./runs-artifacts-routing";

export function resolveRouting(
  name: string,
  args: Record<string, unknown>,
): ResolvedRoute {
  if (isInitiativeTool(name)) return initiativeRoute(name, args);
  if (isSpaceTool(name)) return spaceRoute(name, args);
  if (isScratchTool(name)) return scratchRoute(name, args);
  if (isSignalTool(name)) return signalRoute(name, args);
  if (isScheduleTool(name)) return scheduleRoute(name, args);
  if (isAgentTool(name)) return agentRoute(name, args);
  if (isTaskLaunchTool(name)) return taskLaunchRouting(name, args);
  if (isKnowledgeTool(name)) return knowledgeToolRouting(name, args);
  if (name.startsWith("agent_vault_")) return librarianVaultRoute(name, args);

  const routed =
    resolveMemoryEvalOpsRoute(name, args) ??
    resolveProjectsTasksRoute(name, args) ??
    resolveRunsArtifactsRoute(name, args) ??
    resolveHitlRoute(name, args);

  if (routed) return routed;

  throw new Error(`Unknown tool: ${name}`);
}

export function routeInstallationPage(
  name: string,
  input: z.infer<typeof installationPaging> & {
    slug?: string;
    runId?: string;
  },
): ResolvedRoute {
  const { cursor, limit, ...selector } = input;
  const { path } = resolveRouting(name, selector);
  const query = new URLSearchParams();

  if (cursor !== undefined) query.set("cursor", cursor);
  if (limit !== undefined) query.set("limit", String(limit));

  return { method: "GET", path: query.size ? `${path}?${query}` : path };
}
