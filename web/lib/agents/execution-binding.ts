import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { AgentExecution } from "./launch-types";

import { eq } from "drizzle-orm";

import { runs } from "@/lib/db/schema";
import { createExecutionHosts } from "@/lib/execution-host";

export async function bindAgentExecution(
  hosts: ExecutionHosts,
  runId: string,
  // The generation the caller's claim minted (or the run's active pointer read
  // at entry); null = a never-placed legacy run.
  assignmentId: string | null,
): Promise<AgentExecution> {
  return hosts.executionFor(runId, { assignmentId });
}

export async function resolveAgentExecution(args: {
  db: ExecutionDb;
  runId: string;
  assignmentId?: string | null;
  executionHosts?: ExecutionHosts;
}): Promise<AgentExecution> {
  const hosts = args.executionHosts ?? createExecutionHosts({ db: args.db });
  const assignmentId =
    args.assignmentId !== undefined
      ? args.assignmentId
      : ((
          await args.db
            .select({ executionAssignmentId: runs.executionAssignmentId })
            .from(runs)
            .where(eq(runs.id, args.runId))
        )[0]?.executionAssignmentId ?? null);

  return bindAgentExecution(hosts, args.runId, assignmentId);
}
