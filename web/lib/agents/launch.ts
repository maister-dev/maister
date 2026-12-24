import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";

import {
  finalizeAgentRun as finalizeAgentRunPrepared,
  type AgentFinalizeOptions,
  type AgentTerminalOutcome,
} from "./finalization";

export { runnerCatalogEntry } from "./runner-catalog";
export {
  agentReadOnlyWorkdirPath,
  agentWorkdirPath,
  agentWorktreeBranchName,
  sharedAgentWorktreePath,
} from "./workspace-paths";
export {
  AgentLaunchError,
  hidesAgentExistenceForLaunch,
  isAgentLaunchError,
  publicAgentLaunchMessage,
  type AgentExecution,
  type AgentLaunchErrorKind,
  type AgentLaunchRuntime,
  type AgentSessionConsumerState,
  type AgentTriggerSource,
  type AllocatedAgentRunResult,
  type LaunchAgentRunInput,
  type LaunchAgentRunResult,
  type LoadedAgentContext,
  type ReworkChildRunResult,
  type SendAgentMessageResult,
} from "./launch-types";
export {
  loadAgentContext,
  resolveAgentContextExecutionPolicy,
  resolveAgentLaunchRuntime,
  resolveRunnerForAgent,
} from "./launch-runtime";
export { agentFacadeMcpServer, agentFacadeMcpServerForRun } from "./facade-mcp";
export { parkPersistentAgent } from "./persistent-park";
export {
  applyAgentMemoryForLaunch,
  buildAgentPrompt,
  resolveAgentMemoryForLaunch,
  type AgentPromptDb,
  type AgentPromptRunInput,
  type AgentPromptSelectDb,
} from "./prompt-builder";
export {
  packageSkillMaterializationRoots,
  resolveAgentProfileMcpServers,
} from "./profile-mcp";
export {
  AGENT_CONSUMER_MAX_ATTEMPTS,
  consumeAgentSession,
  newAgentSessionConsumerState,
  observeAgentSession,
  reobserveAgentSession,
  superviseAgentSession,
} from "./session-consumer";
export {
  reworkChildRun,
  sendAgentMessage,
  sendDelegatedAgentSteer,
} from "./interactive-turns";
export { prepareAgentSpecialistInputMedia } from "./session-retained-turn";
export { startAgentSession } from "./session-driver";
export {
  launchAcceptedTaskAgentRun,
  launchAgentRun,
  launchConsensusDraftAgentRun,
  resolveWorkspaceRefCommittish,
} from "./admission";
export async function finalizeAgentRun(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: Omit<AgentFinalizeOptions, "db"> & {
    db?: ExecutionDb | NodePgDatabase;
  } = {},
): ReturnType<typeof finalizeAgentRunPrepared> {
  return finalizeAgentRunPrepared(runId, outcome, {
    ...opts,
    db: opts.db as ExecutionDb | undefined,
  });
}
