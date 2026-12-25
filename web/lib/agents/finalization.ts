import "server-only";

import type {
  AgentFinalStatus,
  AgentFinalizeOptions,
  AgentTerminalOutcome,
  PreparedAgentFinalization,
} from "./finalization/types";

import pino from "pino";

import {
  prepareAgentFinalization,
  teardownOperationalAgentBeforeFinalize,
} from "./finalization/prepare";
import { TERMINAL_CAS_SOURCE } from "./finalization/types";
import { getDb } from "@/lib/db/client";

export {
  TERMINAL_CAS_SOURCE,
  type AgentFinalStatus,
  type AgentFinalizationApplication,
  type AgentFinalizeOptions,
  type AgentTerminalOutcome,
  type PreparedAgentFinalization,
} from "./finalization/types";
export {
  finalizeRevokedIdleAgentRun,
  prepareCheckpointedAgentFailure,
  prepareUndispatchedAgentFailure,
} from "./finalization/undispatched-failure";

const log = pino({
  name: "agent-finalization",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Prepare external reads before entering the atomic terminal application. */
export async function prepareAgentRunFinalization(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: AgentFinalizeOptions = {},
): Promise<PreparedAgentFinalization> {
  return prepareAgentFinalization(
    runId,
    outcome,
    opts,
    TERMINAL_CAS_SOURCE[outcome],
  );
}

/** Terminal entrypoint for callers that own the complete transaction. */
export async function finalizeAgentRun(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: AgentFinalizeOptions = {},
): Promise<{
  finalized: boolean;
  status?: AgentFinalStatus;
  supervisorStopped?: boolean;
}> {
  const db = opts.db ?? getDb();
  const teardown = await teardownOperationalAgentBeforeFinalize(
    runId,
    outcome,
    { ...opts, db },
  );

  if (teardown.kind === "skip") return { finalized: false };

  const prepared = await prepareAgentRunFinalization(runId, outcome, {
    ...opts,
    db,
    executionHosts: teardown.executionHosts,
    expectedAssignmentId: teardown.expectedAssignmentId,
    ...(teardown.undispatchedCancellation
      ? { undispatchedCancellation: true }
      : {}),
  });
  const result = await db.transaction(prepared.apply);

  await prepared.afterCommit(result);
  if (result.finalized && teardown.undispatchedCancellation)
    log.info(
      { runId, assignmentId: teardown.expectedAssignmentId },
      "agent-stop-undispatched",
    );

  return result.finalized
    ? {
        finalized: true,
        status: result.status,
        ...(teardown.supervisorStopped === undefined
          ? {}
          : { supervisorStopped: teardown.supervisorStopped }),
      }
    : { finalized: false };
}
