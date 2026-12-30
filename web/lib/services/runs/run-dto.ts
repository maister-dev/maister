import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { RunDTO, RunsDb } from "./types";

import { and, desc, eq } from "drizzle-orm";

import { sharedRunById } from "@/lib/agent-conversations/shared-run";
import { getDb } from "@/lib/db/client";
import { runs, runSyncAttempts, workspaces } from "@/lib/db/schema";
import { loadRunTerminalCause } from "@/lib/runs/terminal-cause";
import { activeSessionRunnerId } from "@/lib/runs/active-run-session";

export async function getRunDTO(
  runId: string,
  projectId: string,
  db?: RunsDb | NodePgDatabase<Record<string, never>>,
): Promise<RunDTO | null> {
  const activeDb = (db ?? getDb()) as RunsDb;
  const rows = await activeDb
    .select({
      id: runs.id,
      taskId: runs.taskId,
      projectId: runs.projectId,
      status: runs.status,
      flowId: runs.flowId,
      runnerId: activeSessionRunnerId(runs.id),
      currentStepId: runs.currentStepId,
      startedAt: runs.startedAt,
      finishedAt: runs.endedAt,
      executionWitness: runs.executionWitness,
      prState: workspaces.prState,
      prHasConflicts: workspaces.prHasConflicts,
      branchDelivery: workspaces.branchDelivery,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(and(sharedRunById(runId), eq(runs.projectId, projectId)));

  if (rows.length === 0) return null;

  const row = rows[0];
  const syncRows = await activeDb
    .select({
      attempt: runSyncAttempts.attempt,
      strategy: runSyncAttempts.strategy,
      mode: runSyncAttempts.mode,
      phase: runSyncAttempts.phase,
      pushed: runSyncAttempts.pushed,
      errorCode: runSyncAttempts.errorCode,
    })
    .from(runSyncAttempts)
    .where(eq(runSyncAttempts.runId, runId))
    .orderBy(desc(runSyncAttempts.attempt))
    .limit(1);
  const sync = syncRows[0];
  const terminalCause = await loadRunTerminalCause(activeDb, runId, row.status);
  const witness = row.executionWitness;
  const handoff = witness?.predecessorHandoff ?? null;
  const predecessorRunId =
    handoff?.predecessorRunId ?? witness?.predecessorRunId ?? null;
  const returnLineage = predecessorRunId
    ? {
        predecessorRunId,
        handoffKind:
          handoff?.kind === "return_for_corrections" ||
          handoff?.kind === "question_new_attempt"
            ? handoff.kind
            : null,
        feedbackCount: Array.isArray(handoff?.feedbackIds)
          ? handoff.feedbackIds.length
          : 0,
        reopenedCompletedTask: handoff?.reopenedCompletedTask === true,
      }
    : undefined;

  const contWitness = row.branchDelivery?.continuationWitness ?? null;
  const contReceipt = row.branchDelivery?.continuationReceipt ?? null;
  const branchContinuation = contWitness
    ? {
        predecessorRunId: contWitness.predecessor.runId,
        remote: contWitness.published.remote,
        remoteBranch: contWitness.published.branch,
        expectedPriorHead: contWitness.published.expectedPriorHead,
        targetBranch: contWitness.target.branch,
        originalPrUrl: contWitness.predecessor.pr?.url ?? null,
        originalPrNumber: contWitness.predecessor.pr?.number ?? null,
        receiptState: contReceipt?.state ?? null,
      }
    : undefined;

  return {
    id: row.id,
    taskId: row.taskId ?? null,
    projectId: row.projectId ?? projectId,
    status: row.status,
    flowId: row.flowId ?? null,
    runnerId: row.runnerId,
    currentStepId: row.currentStepId ?? null,
    startedAt: row.startedAt ?? null,
    finishedAt: row.finishedAt ?? null,
    prState: row.prState ?? null,
    prHasConflicts: row.prHasConflicts ?? null,
    syncAttempt: sync
      ? {
          attempt: sync.attempt,
          strategy: sync.strategy,
          mode: sync.mode,
          phase: sync.phase,
          pushed: sync.pushed,
          errorCode: sync.errorCode ?? null,
        }
      : null,
    terminalCause,
    ...(returnLineage ? { returnLineage } : {}),
    ...(branchContinuation ? { branchContinuation } : {}),
  };
}
