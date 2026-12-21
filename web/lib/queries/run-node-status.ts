import "server-only";

import type { RunTimeline, TimelineEntry } from "@/lib/queries/run";
import type { WaitConditionKind } from "@/lib/waits/contracts";

import { and, desc, eq, sql } from "drizzle-orm";

import { getDb } from "@/lib/db/client";
import {
  gateResults,
  nodeAttempts,
  runWaits,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { toPublicOutputRepair } from "@/lib/flows/graph/output-repair";
import { derivePreparationStage } from "@/lib/run-results/operational-projection";

export interface GraphGateStatus {
  blocking: boolean;
  status: string;
}

export interface RuntimeGateSummary {
  total: number;
  blockingTotal: number;
  advisoryTotal: number;
  worstBlockingStatus: string | null;
  failedBlocking: number;
  staleBlocking: number;
}

export interface GraphNodeStatus {
  status: string;
  attempt: number;
  // M30 (ADR-080): the latest attempt was auto-scheduled by retry_policy.
  autoRetry: boolean;
  gates: GraphGateStatus[];
  rollup: string;
  gateSummary: RuntimeGateSummary;
  wait?: GraphNodeWait;
}

export interface GraphNodeWait {
  kind: WaitConditionKind;
  label?: string;
  deadline: string;
}

export interface RunNodeStatuses {
  currentStepId: string | null;
  runStatus: string;
  preparationStage?: string | null;
  nodes: Record<string, GraphNodeStatus>;
  outputRepairKey?: string;
}

export function outputRepairKeyFor(value: unknown): string | null {
  const pub = toPublicOutputRepair(value);

  if (!pub) return null;
  const lastRound = pub.rounds[pub.rounds.length - 1];

  return [
    pub.status,
    pub.usedTurns,
    pub.rounds.length,
    lastRound?.promptOrdinal ?? "",
    lastRound?.sessionMode ?? "",
    lastRound?.outcome ?? "",
    pub.disposition ?? "",
  ].join(":");
}

const GATE_STATUS_PRIORITY: Record<string, number> = {
  failed: 6,
  stale: 5,
  running: 4,
  pending: 3,
  overridden: 2,
  skipped: 1,
  passed: 0,
};

function blockingRollup(gates: GraphGateStatus[]): string {
  let worst: string | null = null;
  let worstPriority = -1;

  for (const gate of gates) {
    if (!gate.blocking) continue;

    const priority = GATE_STATUS_PRIORITY[gate.status] ?? -1;

    if (priority > worstPriority) {
      worstPriority = priority;
      worst = gate.status;
    }
  }

  return worst ?? "none";
}

function gateSummary(gates: GraphGateStatus[]): RuntimeGateSummary {
  const blocking = gates.filter((gate) => gate.blocking);
  const worstBlockingStatus = blockingRollup(gates);

  return {
    total: gates.length,
    blockingTotal: blocking.length,
    advisoryTotal: gates.length - blocking.length,
    worstBlockingStatus:
      worstBlockingStatus === "none" ? null : worstBlockingStatus,
    failedBlocking: blocking.filter((gate) => gate.status === "failed").length,
    staleBlocking: blocking.filter((gate) => gate.status === "stale").length,
  };
}

function highestAttemptByNode(
  entries: TimelineEntry[],
): Map<string, TimelineEntry> {
  const winners = new Map<string, TimelineEntry>();

  for (const entry of entries) {
    const current = winners.get(entry.nodeId);

    if (!current || entry.attempt > current.attempt) {
      winners.set(entry.nodeId, entry);
    }
  }

  return winners;
}

function graphNode(
  entry: Pick<TimelineEntry, "status" | "attempt" | "autoRetry">,
  gates: GraphGateStatus[],
): GraphNodeStatus {
  const summary = gateSummary(gates);

  return {
    status: entry.status,
    attempt: entry.attempt,
    autoRetry: entry.autoRetry,
    gates,
    rollup: summary.worstBlockingStatus ?? "none",
    gateSummary: summary,
  };
}

const waitFields = {
  attemptId: runWaits.nodeAttemptId,
  kind: runWaits.conditionKind,
  label: sql<string | null>`${runWaits.condition}->'parameters'->>'name'`,
  deadline: runWaits.deadlineAt,
};

function graphWait(
  kind: WaitConditionKind,
  label: string | null,
  deadline: Date,
): GraphNodeWait {
  return {
    kind,
    ...(label ? { label } : {}),
    deadline: deadline.toISOString(),
  };
}

function openRunWait() {
  return and(
    eq(runWaits.runId, runs.id),
    eq(runWaits.projectId, runs.projectId),
    eq(runWaits.state, "open"),
    eq(runs.status, "Waiting"),
  );
}

/** Only current node attempts and their gates belong in a graph refresh. */
export async function getRunNodeStatuses(
  runId: string,
): Promise<RunNodeStatuses> {
  const client = getDb();
  const latest = client
    .selectDistinctOn([nodeAttempts.nodeId], {
      id: nodeAttempts.id,
      runId: nodeAttempts.runId,
      nodeId: nodeAttempts.nodeId,
      nodeType: nodeAttempts.nodeType,
      status: nodeAttempts.status,
      attempt: nodeAttempts.attempt,
      autoRetry: nodeAttempts.autoRetry,
      outputRepair: nodeAttempts.outputRepair,
    })
    .from(nodeAttempts)
    .where(eq(nodeAttempts.runId, runId))
    .orderBy(nodeAttempts.nodeId, desc(nodeAttempts.attempt))
    .as("latest");
  const rows = await client
    .select({
      runStatus: runs.status,
      currentStepId: runs.currentStepId,
      operationalIntegrityBaseline: runs.operationalIntegrityBaseline,
      workspaceOwnershipKind: workspaces.ownershipKind,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      materializationGeneration: workspaces.workspaceMaterializationGeneration,
      node: {
        nodeId: latest.nodeId,
        status: latest.status,
        attempt: latest.attempt,
        autoRetry: latest.autoRetry,
        outputRepair: latest.outputRepair,
      },
      gates: sql<GraphGateStatus[]>`(
        select coalesce(json_agg(json_build_object(
          'blocking', ${gateResults.mode} = 'blocking', 'status', ${gateResults.status}
        ) order by ${gateResults.createdAt}, ${gateResults.id}), '[]'::json)
        from ${gateResults}
        where ${gateResults.nodeAttemptId} = ${latest.id} and ${gateResults.runId} = ${runs.id}
      )`,
      wait: waitFields,
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .leftJoin(latest, eq(latest.runId, runs.id))
    .leftJoin(
      runWaits,
      and(
        openRunWait(),
        eq(runWaits.nodeAttemptId, latest.id),
        eq(latest.nodeId, runs.currentStepId),
        eq(latest.nodeType, "wait"),
      ),
    )
    .where(eq(runs.id, runId));
  const nodes: Record<string, GraphNodeStatus> = {};
  const currentStepId = rows[0]?.currentStepId ?? null;
  let outputRepairKey: string | null = null;

  for (const { node, gates, wait } of rows) {
    if (!node) continue;
    nodes[node.nodeId] = graphNode(node, gates);
    if (wait?.deadline)
      nodes[node.nodeId].wait = graphWait(wait.kind, wait.label, wait.deadline);
    if (currentStepId && node.nodeId === currentStepId) {
      outputRepairKey = outputRepairKeyFor(node.outputRepair);
    }
  }

  const head = rows[0];
  const preparationStage = head
    ? derivePreparationStage({
        status: head.runStatus,
        workspaceOwnershipKind: head.workspaceOwnershipKind,
        executionWorkspaceId: head.executionWorkspaceId,
        materializationGeneration: head.materializationGeneration,
        baseline: head.operationalIntegrityBaseline,
      })
    : null;

  return {
    nodes,
    currentStepId: head?.currentStepId ?? null,
    runStatus: head?.runStatus ?? "",
    preparationStage,
    ...(outputRepairKey ? { outputRepairKey } : {}),
  };
}

export async function getRunNodeStatusesFromTimeline(
  runId: string,
  timeline: RunTimeline,
): Promise<RunNodeStatuses> {
  const winners = highestAttemptByNode(timeline.entries);

  const nodes: Record<string, GraphNodeStatus> = {};

  for (const [nodeId, entry] of winners) {
    const gates: GraphGateStatus[] = entry.gates.map((g) => ({
      blocking: g.mode === "blocking",
      status: g.status,
    }));

    nodes[nodeId] = graphNode(entry, gates);
  }

  const runRows = await getDb()
    .select({
      status: runs.status,
      currentStepId: runs.currentStepId,
      wait: waitFields,
    })
    .from(runs)
    .leftJoin(runWaits, openRunWait())
    .where(eq(runs.id, runId));
  const run = runRows[0];
  const current = run?.currentStepId;
  const currentAttempt = current ? winners.get(current) : undefined;
  const wait =
    currentAttempt?.nodeType === "wait"
      ? runRows.find(
          (row) => row.wait?.attemptId === currentAttempt.nodeAttemptId,
        )?.wait
      : undefined;

  if (current && wait?.deadline) {
    nodes[current].wait = graphWait(wait.kind, wait.label, wait.deadline);
  }

  const outputRepairKey = currentAttempt
    ? outputRepairKeyFor(currentAttempt.outputRepair)
    : null;

  return {
    currentStepId: run?.currentStepId ?? null,
    runStatus: run?.status ?? "",
    preparationStage: null,
    nodes,
    ...(outputRepairKey ? { outputRepairKey } : {}),
  };
}
