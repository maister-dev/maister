import "server-only";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Run } from "@/lib/db/schema";
import type {
  AgentFinalizeOptions,
  AgentTerminalOutcome,
  PreparedAgentFinalization,
} from "./types";

import { and, eq, is } from "drizzle-orm";
import { NodePgTransaction } from "drizzle-orm/node-postgres";
import pino from "pino";

import { hasAgentContinuationSettlement } from "../continuation-episode";
import {
  lockUndispatchedAgentAssignment,
  stopCurrentAgentExecution,
  waitForAgentCancellationExecutionQuiescent,
} from "../execution-quiescence";
import { getDb } from "@/lib/db/client";
import { executionAssignments, runs } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { staleSessionBinding } from "@/lib/execution-host/session-binding";

import {
  finalizationProvenance,
  loadFinalizationContext,
  prepareFinalizationEvidence,
} from "./context-and-evidence";
import { runAgentFinalizationAfterCommit } from "./post-commit-cleanup";
import { applyAgentFinalizationInTx } from "./transaction-apply";
import { TERMINAL_CAS_SOURCE } from "./types";

const log = pino({
  name: "agent-finalization",
  level: process.env.LOG_LEVEL ?? "info",
});

export type OperationalPreTeardownResult =
  | { kind: "skip" }
  | {
      kind: "proceed";
      executionHosts?: ExecutionHosts;
      expectedAssignmentId?: string | null;
      undispatchedCancellation?: boolean;
      supervisorStopped?: boolean;
    };

/** Stop live operational execution before transactional finalization when an active assignment exists. */
export async function teardownOperationalAgentBeforeFinalize(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: AgentFinalizeOptions,
): Promise<OperationalPreTeardownResult> {
  const db = opts.db ?? getDb();
  const [run] = await db
    .select({
      id: runs.id,
      agentKind: runs.agentKind,
      projectId: runs.projectId,
      executionAssignmentId: runs.executionAssignmentId,
      status: runs.status,
    })
    .from(runs)
    .where(sharedRunById(runId));

  let supervisorStopped: boolean | undefined;
  let undispatchedCancellation: boolean | undefined =
    opts.undispatchedCancellation;
  let expectedAssignmentId = opts.expectedAssignmentId;
  let executionHosts = opts.executionHosts;
  const assignmentActive = run?.executionAssignmentId
    ? (
        await db
          .select({ state: executionAssignments.state })
          .from(executionAssignments)
          .where(
            and(
              eq(executionAssignments.id, run.executionAssignmentId),
              eq(executionAssignments.runId, runId),
            ),
          )
          .limit(1)
      )[0]?.state === "active"
    : false;

  if (
    run?.agentKind === "operational" &&
    run.executionAssignmentId &&
    assignmentActive &&
    TERMINAL_CAS_SOURCE[outcome].includes(run.status)
  ) {
    if (
      expectedAssignmentId !== undefined &&
      run.executionAssignmentId !== expectedAssignmentId
    )
      throw staleSessionBinding(
        runId,
        expectedAssignmentId ?? run.executionAssignmentId,
      );
    expectedAssignmentId = run.executionAssignmentId;

    const projectCancellation = outcome === "Abandoned" && !!run.projectId;

    if (
      projectCancellation &&
      (opts.projectOperatorUserId || opts.reason === "operator") &&
      !undispatchedCancellation
    )
      undispatchedCancellation = await db.transaction((tx) =>
        lockUndispatchedAgentAssignment(tx, run),
      );
    if (undispatchedCancellation) {
      supervisorStopped = false;
    } else {
      if (
        outcome !== "Abandoned" &&
        run.projectId &&
        (await hasAgentContinuationSettlement(db, runId))
      )
        return { kind: "skip" };
      try {
        executionHosts ??= createExecutionHosts({ db });
        const stopped = await stopCurrentAgentExecution(
          db,
          run,
          executionHosts,
        );

        if (projectCancellation) {
          supervisorStopped = stopped;
          await waitForAgentCancellationExecutionQuiescent(
            db,
            run,
            performance.now() + 5_000,
            executionHosts,
          );
        }
      } catch (error) {
        log.error(
          { runId, errorType: error instanceof Error ? error.name : "unknown" },
          "operational-terminal-teardown-unconfirmed",
        );
        throw error;
      }
    }
  }

  return {
    kind: "proceed",
    executionHosts,
    expectedAssignmentId,
    undispatchedCancellation,
    supervisorStopped,
  };
}

export async function prepareAgentFinalization(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: AgentFinalizeOptions,
  sourceStatuses: Run["status"][],
  failureEvidence?: { failurePhase: "before_dispatch" },
): Promise<PreparedAgentFinalization> {
  const db = opts.db ?? getDb();

  if (is(db, NodePgTransaction))
    throw new MaisterError(
      "PRECONDITION",
      "prepare agent finalization on a pooled connection before opening its application transaction",
      { details: { reason: "agent_finalization_requires_pooled_db", runId } },
    );
  const original = await loadFinalizationContext(db, runId);

  if (!original || !sourceStatuses.includes(original.run.status))
    return {
      apply: async () => ({ finalized: false }),
      afterCommit: async () => {},
    };
  const provenance = finalizationProvenance(original);
  const evidence = await prepareFinalizationEvidence({
    db,
    runId,
    outcome,
    opts,
    original,
    failureEvidence,
  });

  if (evidence.kind === "superseded")
    return {
      apply: async () => ({ finalized: false }),
      afterCommit: async () => {},
    };

  return {
    apply: (tx, unsupportedAcpMessage) =>
      applyAgentFinalizationInTx({
        tx,
        runId,
        outcome,
        opts,
        sourceStatuses,
        failureEvidence,
        original,
        provenance,
        evidence,
        unsupportedAcpMessage,
      }),
    afterCommit: (result) =>
      runAgentFinalizationAfterCommit({
        db,
        runId,
        outcome,
        opts,
        original,
        materializationCleanup: evidence.materializationCleanup,
        ephemeralCleanup: evidence.ephemeralCleanup,
        result,
      }),
  };
}
