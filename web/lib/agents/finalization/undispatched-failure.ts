import "server-only";

import type {
  AgentFinalStatus,
  AgentFinalizeOptions,
  PreparedAgentFinalization,
} from "./types";

import { and, eq, inArray } from "drizzle-orm";
import pino from "pino";

import { readAgentDispatchEvidence } from "../execution-quiescence";
import { preparationFenced } from "@/lib/agents/preparation-ownership";
import { getDb } from "@/lib/db/client";
import { agentPreparationOperations, runs } from "@/lib/db/schema";

import { prepareAgentFinalization } from "./prepare";

const log = pino({
  name: "agent-finalization",
  level: process.env.LOG_LEVEL ?? "info",
});

/** Settle a checkpointed NeedsInputIdle agent run as Failed when resume authority is permanently revoked. */
export async function finalizeRevokedIdleAgentRun(
  runId: string,
  opts: AgentFinalizeOptions = {},
): Promise<{ finalized: boolean; status?: AgentFinalStatus }> {
  const db = opts.db ?? getDb();
  const prepared = await prepareAgentFinalization(
    runId,
    "Failed",
    { ...opts, db },
    ["NeedsInputIdle"],
    { failurePhase: "before_dispatch" },
  );
  const result = await db.transaction((tx) => prepared.apply(tx));

  await prepared.afterCommit(result);

  return result;
}

/** A launch preparation failed before any session or prompt was dispatched. */
export async function prepareUndispatchedAgentFailure(
  runId: string,
  opts: AgentFinalizeOptions,
): Promise<PreparedAgentFinalization> {
  const prepared = await prepareAgentFinalization(
    runId,
    "Failed",
    opts,
    ["Pending", "Running"],
    { failurePhase: "before_dispatch" },
  );

  return {
    afterCommit: prepared.afterCommit,
    apply: async (tx) => {
      const [run] = await tx
        .select({
          status: runs.status,
          assignmentId: runs.executionAssignmentId,
        })
        .from(runs)
        .where(eq(runs.id, runId))
        .for("update");

      if (!run || (run.status !== "Pending" && run.status !== "Running"))
        return { finalized: false };
      if (opts.expectedPreparation) {
        if (
          opts.expectedPreparation.operation.runId !== runId ||
          opts.expectedPreparation.operation.assignmentId !== run.assignmentId
        )
          throw preparationFenced(runId);
        opts.expectedPreparation.assertHeld();
      } else if (run.assignmentId) {
        const [preparation] = await tx
          .select({ id: agentPreparationOperations.id })
          .from(agentPreparationOperations)
          .where(
            and(
              eq(agentPreparationOperations.runId, runId),
              eq(agentPreparationOperations.assignmentId, run.assignmentId),
              inArray(agentPreparationOperations.phase, [
                "claimed",
                "checkout_ready",
                "baseline_ready",
                "materialized",
                "failed",
                "handed_off",
              ]),
            ),
          )
          .limit(1);

        if (preparation) throw preparationFenced(runId);
      }
      const evidence = await readAgentDispatchEvidence(tx, runId);

      if (evidence.hasOwnedCommand || evidence.hasBoundSession) {
        log.warn(
          {
            runId,
            hasOwnedCommand: evidence.hasOwnedCommand,
            hasLiveSession: evidence.hasBoundSession,
          },
          "agent-undispatched-failure-retained-for-owner",
        );

        return { finalized: false };
      }

      return prepared.apply(tx);
    },
  };
}

/** A proven checkpointed input rejection has no live slot to reclaim. */
export async function prepareCheckpointedAgentFailure(
  runId: string,
  opts: AgentFinalizeOptions,
): Promise<PreparedAgentFinalization> {
  return prepareAgentFinalization(runId, "Failed", opts, ["NeedsInputIdle"]);
}
