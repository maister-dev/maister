import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type { AgentExecution } from "./launch-types";

export async function bindAgentExecution(
  hosts: ExecutionHosts,
  runId: string,
  // The generation the caller's claim minted (or the run's active pointer read
  // at entry); null = a never-placed legacy run.
  assignmentId: string | null,
): Promise<AgentExecution> {
  return hosts.executionFor(runId, { assignmentId });
}
