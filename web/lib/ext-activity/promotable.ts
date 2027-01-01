import "server-only";

import type { PromotionReadyItem } from "@/lib/ext-activity/types";
import type { ReadinessState } from "@/lib/flows/graph/readiness-core";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import {
  and,
  desc,
  eq,
  inArray,
  isNull,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { launchedLineageRunIds } from "@/lib/evaluations/membership";
import { isPhaseReady } from "@/lib/flows/graph/readiness-core";
import { computeReadinessByRun } from "@/lib/queries/readiness-batch";
import {
  evaluateAgentTaskResultEvidence,
  ownsTaskTargetRevision,
} from "@/lib/tasks/completion-evidence";
import { acceptedCorrectionSql } from "@/lib/tasks/primary-execution";

const {
  projects,
  runResults,
  runs,
  tasks,
  workspaces,
} = schema;

type DbClient = NodePgDatabase<typeof schema>;

const log = pino({
  name: "ext-activity-promotable",
  level: process.env.LOG_LEVEL ?? "info",
});

// Allow-list, never a `!terminal` deny-list: an unrecognized kind or status is
// refused by default, so a future `runs.status` value cannot silently become a
// promote recommendation.
export const PROMOTABLE_RUN_KINDS = ["flow"] as const;
export const PROMOTABLE_RUN_STATUSES = ["Review"] as const;

// Layer 1 of D5' — mechanical acceptance. This layer, and only this layer, is
// equivalent to what `promoteRun` unconditionally enforces (the status CAS plus
// readiness), which is why T-A6 asserts it biconditionally against
// `assertEvidenceReady`. `isPhaseReady` is the SSOT and is never re-spelled:
// `overridden` outranks `ready` in READINESS_PRIORITY, so a `state === "ready"`
// comparison would silently drop a run whose blocking gate a human waived.
export function isMechanicallyPromotable(input: {
  runKind: string;
  executionRole?: string | null;
  agentTaskCompletable?: boolean;
  status: string;
  readiness: ReadinessState | undefined;
}): boolean {
  const allowedKind =
    (PROMOTABLE_RUN_KINDS as readonly string[]).includes(input.runKind) ||
    (input.runKind === "agent" &&
      input.executionRole === "primary" &&
      input.agentTaskCompletable === true);

  if (!allowedKind) {
    return false;
  }
  if (!(PROMOTABLE_RUN_STATUSES as readonly string[]).includes(input.status)) {
    return false;
  }
  if (input.readiness === undefined) return false;

  return isPhaseReady(input.readiness);
}

export function comparePromotable(
  a: PromotionReadyItem,
  b: PromotionReadyItem,
): number {
  const at = a.inReviewSince?.getTime() ?? null;
  const bt = b.inReviewSince?.getTime() ?? null;

  if (at !== bt) {
    if (at === null) return 1;
    if (bt === null) return -1;

    return at - bt;
  }

  return a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0;
}

type CandidateRow = {
  runId: string;
  projectId: string | null;
  runKind: string;
  executionRole?: string | null;
  executionWitness?: { targetRevision?: number } | null;
  resultContract?: { kind?: string; sha256?: string } | null;
  status: string;
  promotionHold: unknown;
  taskId: string | null;
  taskTitle: string | null;
  taskTargetRevision?: number | null;
  projectTaskKey: string | null;
  taskNumber: number | null;
  targetBranch: string | null;
  reviewEnteredAt: Date | null;
};

export interface ClassifiedPromotable extends PromotionReadyItem {
  // The owning project, needed only by the cross-project queue. Deliberately
  // absent from `PromotionReadyItem`, whose shape is a frozen ext contract.
  projectId: string;
}

// SOLID: the loader knows how rows are fetched; the classifier knows what makes
// a row promotable. Splitting them is what lets ONE readiness pass cover many
// projects — the classifier no longer has to be told which project it is in.
async function loadPromotableCandidates(
  client: DbClient,
  projectIds: readonly string[],
): Promise<CandidateRow[]> {
  if (projectIds.length === 0) return [];

  const newerFlowRun = alias(runs, "newer_promotable_flow_run");

  const joined: CandidateRow[] = await client
    .select({
      runId: runs.id,
      projectId: runs.projectId,
      runKind: runs.runKind,
      executionRole: runs.executionRole,
      executionWitness: runs.executionWitness,
      resultContract: runs.resultContract,
      status: runs.status,
      promotionHold: runs.promotionHold,
      taskId: runs.taskId,
      taskTitle: tasks.title,
      taskTargetRevision: tasks.targetRevision,
      projectTaskKey: projects.taskKey,
      taskNumber: tasks.number,
      targetBranch: workspaces.targetBranch,
      reviewEnteredAt: runs.reviewEnteredAt,
    })
    .from(runs)
    .innerJoin(projects, eq(projects.id, runs.projectId))
    .leftJoin(tasks, eq(tasks.id, runs.taskId))
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(
      and(
        inArray(runs.projectId, [...projectIds]),
        or(
          inArray(runs.runKind, [...PROMOTABLE_RUN_KINDS]),
          and(eq(runs.runKind, "agent"), eq(runs.executionRole, "primary")),
        ),
        inArray(runs.status, [...PROMOTABLE_RUN_STATUSES]),
        // A decision must still be actionable for the task it belongs to.
        // Completing/abandoning a task does not rewrite historical attempts,
        // so an older Review run may legitimately remain in the runs table.
        // Likewise, relaunching, returning for corrections, or reserving a
        // competing ordinary attempt supersedes the reviewed attempt.
        // Auxiliary helpers never displace a primary run.
        or(
          isNull(runs.taskId),
          and(
            notInArray(tasks.status, ["Done", "Abandoned"]),
            sql`NOT (${acceptedCorrectionSql()})`,
            sql`NOT EXISTS (
              SELECT 1 FROM task_launch_intents competing_intent
              WHERE competing_intent.task_id = ${runs.taskId}
                AND competing_intent.reservation_lane = 'ordinary'
                AND competing_intent.state IN ('queued', 'preparing', 'run_bound', 'held')
                AND (${runs.taskLaunchIntentId} IS NULL OR competing_intent.id <> ${runs.taskLaunchIntentId})
            )`,
            sql`NOT EXISTS (
              SELECT 1 FROM task_launch_requests competing_request
              WHERE competing_request.task_id = ${runs.taskId}
                AND competing_request.policy_version = 2
                AND competing_request.reservation_lane = 'ordinary'
                AND competing_request.state IN ('pending_source', 'held')
                AND (${runs.taskLaunchIntentId} IS NULL OR competing_request.id <> ${runs.taskLaunchIntentId})
            )`,
            notExists(
              client
                .select({ id: newerFlowRun.id })
                .from(newerFlowRun)
                .where(
                  and(
                    eq(newerFlowRun.projectId, runs.projectId),
                    eq(newerFlowRun.taskId, runs.taskId),
                    sql`(
                      (${newerFlowRun.executionRole} = 'primary' AND ${newerFlowRun.primaryAttemptNumber} IS NOT NULL)
                      OR (${newerFlowRun.executionRole} IS NULL AND ${newerFlowRun.runKind} = 'flow')
                    )`,
                    sql`(
                      (${runs.executionRole} = 'primary' AND ${newerFlowRun.executionRole} = 'primary'
                        AND (${newerFlowRun.primaryAttemptNumber}, ${newerFlowRun.id}) > (${runs.primaryAttemptNumber}, ${runs.id}))
                      OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND ${newerFlowRun.executionRole} = 'primary')
                      OR (${runs.executionRole} IS DISTINCT FROM 'primary' AND ${newerFlowRun.executionRole} IS NULL
                        AND (${newerFlowRun.startedAt}, ${newerFlowRun.id}) > (${runs.startedAt}, ${runs.id}))
                    )`,
                  ),
                ),
            ),
          ),
        ),
      ),
    );

  // `workspaces.run_id` carries no UNIQUE constraint (only `worktree_path` does),
  // and the orphan-worktree reconcilers can insert a second row for a run — so
  // the left join is one-to-MANY in principle and would emit the same runId
  // twice. Collapse to the first row per run: the list is a set of runs, and a
  // duplicate would also break the deterministic ordering REQ-A2 AC4 promises.
  const deduped = [...new Map(joined.map((row) => [row.runId, row])).values()];

  return deduped.filter((row) => {
    if (row.taskId === null) return true;
    if (row.taskTargetRevision === undefined) return true;
    if (row.taskTargetRevision === null) return false;

    return ownsTaskTargetRevision(
      {
        executionWitness: row.executionWitness,
        executionRole: row.executionRole,
        runKind: row.runKind,
      },
      row.taskTargetRevision,
    );
  });
}

async function classifyPromotable(
  client: DbClient,
  candidates: readonly CandidateRow[],
  logScope: Record<string, unknown>,
): Promise<ClassifiedPromotable[]> {
  if (candidates.length === 0) {
    log.debug(
      { ...logScope, candidateCount: 0 },
      "[ext-activity.promotable] classified",
    );

    return [];
  }

  const agentTaskCandidateIds = candidates
    .filter(
      (row) =>
        row.runKind === "agent" &&
        row.executionRole === "primary" &&
        row.resultContract?.kind === "agent_task",
    )
    .map((row) => row.runId);
  const newestAgentResultByRun = new Map<
    string,
    { revision: number; validity: string; schemaSha256: string; value: unknown }
  >();

  if (agentTaskCandidateIds.length > 0) {
    const resultRows = await client
      .select({
        runId: runResults.runId,
        revision: runResults.revision,
        validity: runResults.validity,
        schemaSha256: runResults.schemaSha256,
        value: runResults.value,
      })
      .from(runResults)
      .where(inArray(runResults.runId, agentTaskCandidateIds))
      .orderBy(runResults.runId, desc(runResults.revision));

    for (const row of resultRows) {
      if (!newestAgentResultByRun.has(row.runId)) {
        newestAgentResultByRun.set(row.runId, {
          revision: row.revision,
          validity: row.validity,
          schemaSha256: row.schemaSha256,
          value: row.value,
        });
      }
    }
  }

  const readinessByRun = await computeReadinessByRun(
    client,
    candidates.map((row) => row.runId),
  );
  const mechanical: Array<{ row: CandidateRow; readiness: ReadinessState }> =
    [];

  for (const row of candidates) {
    const readiness = readinessByRun.get(row.runId);

    if (readiness === undefined) {
      log.warn(
        { ...logScope, runId: row.runId },
        "[ext-activity.promotable] no readiness entry for a candidate run",
      );
      continue;
    }

    const agentTaskCompletable =
      row.runKind === "agent" && row.executionRole === "primary"
        ? row.resultContract?.kind === "agent_task" &&
          evaluateAgentTaskResultEvidence({
            id: row.runId,
            resultContract: row.resultContract,
            newestResult: newestAgentResultByRun.get(row.runId) ?? null,
          }).ok
        : undefined;

    if (
      isMechanicallyPromotable({
        runKind: row.runKind,
        executionRole: row.executionRole,
        agentTaskCompletable,
        status: row.status,
        readiness,
      })
    ) {
      mechanical.push({ row, readiness });
    }
  }

  // Layer 2 of D5' — operator-intent suppression. This is a DELIBERATE
  // divergence from `promoteRun`, not a mirror of it: `promoteRun` refuses on a
  // hold only for `attribution.source === "auto_promotion"` and on launched
  // lineage only under `isUnattendedPromotion`, so a HUMAN promote of either
  // succeeds. The pulse withholds them anyway — a hold means an operator said
  // stop, and a launched-lineage participant is decided by its study. Do not
  // "simplify" this into the candidate SQL: keeping it here is what makes the
  // divergence legible, and what lets the counters below answer "why is my green
  // Review run missing from the list?" without a debugger.
  const unheld = mechanical.filter((entry) => entry.row.promotionHold == null);
  // ONE batched query, not one per candidate: the pulse is a polling endpoint,
  // and an N-query here would reintroduce exactly the per-run cost REQ-A3
  // forbids for readiness two lines above.
  const lineageRunIds = await launchedLineageRunIds(
    client,
    unheld.map((entry) => entry.row.runId),
  );
  const surviving = unheld.filter(
    (entry) => !lineageRunIds.has(entry.row.runId),
  );

  const items = surviving
    // `runs.project_id` is nullable in the schema (projectless assistant runs),
    // but the candidate SQL filters `project_id IN (...)`, which excludes NULL
    // by SQL semantics. This narrows the type; it removes no reachable row.
    .filter(
      (
        entry,
      ): entry is {
        row: CandidateRow & { projectId: string };
        readiness: ReadinessState;
      } => entry.row.projectId !== null,
    )
    .map(({ row, readiness }) => ({
      runId: row.runId,
      projectId: row.projectId,
      taskId: row.taskId ?? null,
      taskKey:
        row.projectTaskKey && row.taskNumber !== null
          ? `${row.projectTaskKey}-${row.taskNumber}`
          : null,
      taskTitle: row.taskTitle ?? null,
      targetBranch: row.targetBranch ?? null,
      readiness,
      inReviewSince: row.reviewEnteredAt ?? null,
    }))
    .sort(comparePromotable);

  log.debug(
    {
      ...logScope,
      candidateCount: candidates.length,
      readyCount: items.length,
      excludedHold: mechanical.length - unheld.length,
      excludedLineage: unheld.length - surviving.length,
    },
    "[ext-activity.promotable] classified",
  );

  return items;
}

/**
 * Cross-project promotable runs in ONE readiness pass (T2.3).
 *
 * Calling `listProjectPromotable` per project would restore the per-project N
 * the cross-project decision queue exists to avoid.
 */
export async function listPromotableForProjects(
  projectIds: readonly string[],
  deps?: { db?: DbClient },
): Promise<ClassifiedPromotable[]> {
  const client = deps?.db ?? (getDb() as DbClient);
  const candidates = await loadPromotableCandidates(client, projectIds);

  return classifyPromotable(client, candidates, {
    projectCount: projectIds.length,
  });
}

export async function listProjectPromotable(
  projectId: string,
  deps?: { db?: DbClient },
): Promise<PromotionReadyItem[]> {
  const client = deps?.db ?? (getDb() as DbClient);
  const candidates = await loadPromotableCandidates(client, [projectId]);
  const classified = await classifyPromotable(client, candidates, {
    projectId,
  });

  // Project to the EXACT public shape. `projectId` is an internal convenience
  // for the cross-project caller and must not ride out on a frozen ext contract
  // just because it happens to be on the object.
  return classified.map((item) => ({
    runId: item.runId,
    taskId: item.taskId,
    taskKey: item.taskKey,
    taskTitle: item.taskTitle,
    targetBranch: item.targetBranch,
    readiness: item.readiness,
    inReviewSince: item.inReviewSince,
  }));
}
