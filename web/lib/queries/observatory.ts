import "server-only";

import type { GlobalRole } from "@/lib/db/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type {
  AgentizationSummary,
  ObservatoryFunnel,
} from "@/lib/queries/observatory-agentization-core";
import type {
  DeliveryRunKind,
  ObservatoryRunKind,
} from "@/lib/observatory/run-kind";

import { and, eq, gte, inArray, isNull, lt, sql, type SQL } from "drizzle-orm";
import pino from "pino";

import {
  CRASHED_REWORK_CLAIM_DECISION,
  FAILED_REWORK_CLAIM_DECISION,
} from "@/lib/flows/graph/attempt-decisions";
import { getDb } from "@/lib/db/client";
import { getVisibleProjectIds } from "@/lib/queries/visible-projects";
import * as schema from "@/lib/db/schema";
import { harnessNeverFiredMin } from "@/lib/instance-config";
import { getProjectAgentization } from "@/lib/queries/observatory-agentization";
import {
  rollupAgentization,
  rollupObservatoryFunnel,
} from "@/lib/queries/observatory-agentization-core";
import { observatoryPeriodBounds } from "@/lib/observatory/period";
import {
  emptyOverviewTable,
  getObservatoryOverview,
  type OverviewTable,
} from "@/lib/queries/observatory-overview";
import {
  getAutonomousCompletionCounts,
  type AutonomousCompletionCounts,
} from "@/lib/queries/autonomous-completion";
import { isDeliveryRunKind } from "@/lib/observatory/run-kind";
import { requireRunProjectId } from "@/lib/runs/run-kind-invariants";
import {
  runIdVisibleToViewerSql,
  scratchRunVisibleSql,
} from "@/lib/scratch-runs/visibility-sql";
import {
  buildCoverageMap,
  declaredGatesFromManifests,
  detectNeverFired,
  flowNodeKey,
  groupArtifactContributions,
  groupBy,
  rollupAutonomyMetrics,
  rollupCapabilityEffectiveness,
  rollupControlEffectiveness,
  rollupCorrectionMetrics,
  rollupGateFiringStats,
  uniqueSorted,
  type ArtifactContribution,
  type AutonomyMetric,
  type CorrectionMetric,
  type FlowManifestInput,
  type HarnessGateInput,
  type ManifestNodeInput,
  type ObservatoryArtifactInput,
  type ObservatoryHarness,
  type ObservatoryHitlInput,
  type ObservatoryNodeAttemptInput,
  type ObservatoryRunInput,
  type ObservatoryTimedRunInput,
} from "@/lib/queries/observatory-core";
import {
  clusterGateSignals,
  clusterRetrySignals,
  clusterReworkSignals,
  rankSignals,
  type SignalCluster,
} from "@/lib/queries/observatory-signals";

const {
  artifactInstances,
  domainEvents,
  flowRevisions,
  flows,
  gateResults,
  hitlRequests,
  nodeAttemptCostRollups,
  nodeAttempts,
  projects,
  runCostRollups,
  runs,
  scratchRuns,
} = schema;

type ArtifactKind = (typeof schema.artifactInstances.$inferSelect)["kind"];
type RunStatus = (typeof schema.runs.$inferSelect)["status"];

const log = pino({
  name: "observatory-queries",
  level: process.env.LOG_LEVEL ?? "info",
});

export interface ObservatoryFilters {
  now?: Date;
  // ADR-178 D1: the half-open UTC-day window every windowed read shares.
  // Absent falls back to the 30-day day-aligned default derived from `now`.
  since?: Date;
  until?: Date;
  flowId?: string;
  nodeId?: string;
  artifactKind?: ArtifactKind;
  artifactDefId?: string;
  // Candidate slug from the URL; narrows the portfolio scope only when it
  // resolves against the caller's visible projects — never a raw predicate.
  projectSlug?: string;
  runKind?: ObservatoryRunKind;
  // VIS-12 permits private Scratch aggregates for admins. Private agent turns are always excluded.
  viewer?: { userId: string | null; globalRole: GlobalRole };
}

export interface ObservatoryProjectSummary {
  projectId: string;
  projectSlug: string;
  projectName: string;
  correction: CorrectionMetric;
  autonomy: AutonomyMetric;
}

export interface ObservatoryFlowSummary {
  flowId: string;
  flowRefId: string;
  correction: CorrectionMetric;
  autonomy: AutonomyMetric;
}

export interface ObservatoryNodeSummary {
  flowId: string;
  nodeId: string;
  nodeType: string;
  runCount: number;
  reworkCount: number;
  retryCount: number;
  correctionRate: number;
}

export interface ObservatoryArtifactSummary {
  artifactKey: string;
  artifactDefId: string | null;
  kind: string;
  artifactCount: number;
  runCount: number;
}

// ADR-117: one row of a cost breakdown (by model or by runner). `key` is the
// model string, the "<adapter>/<model>" runner label, or "unknown".
export interface CostDimensionRow {
  key: string;
  label: string;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  totalTokens: number;
}

export interface CostKindRow {
  kind: DeliveryRunKind;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  resumeTokens: number;
  totalTokens: number;
}

export interface ObservatoryCostSummary {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  resumeTokens: number;
  totalTokens: number;
  projectCount: number;
  flowCount: number;
  nodeCount: number;
  // ADR-117: per-model + per-runner breakdowns over the persisted rollup jsonb
  // columns, each sorted by totalTokens desc then key.
  byModel: CostDimensionRow[];
  byRunner: CostDimensionRow[];
  // ADR-178 D5: keyed by `flows.flow_ref_id` for flow runs, with `scratch` and
  // `agent` pseudo-rows carrying the flow-less kinds.
  byFlow: CostDimensionRow[];
  byKind: CostKindRow[];
}

export type BudgetKind = DeliveryRunKind | "unattributed_legacy";

export interface BudgetKindRow {
  kind: BudgetKind;
  budgetEscalations: number;
  budgetTerminations: number;
  hookTripEscalations: number;
}

export interface ObservatoryBudgetSummary {
  budgetEscalations: number;
  budgetTerminations: number;
  // ADR-108 (M40): run.escalated events with reason "hook_trip" — a guardrail
  // liveness breaker (repetition / no_progress) halted + escalated a run.
  hookTripEscalations: number;
  byKind: BudgetKindRow[];
}

export interface ObservatoryTotals {
  correction: CorrectionMetric;
  autonomy: AutonomyMetric;
}

export interface ObservatoryPortfolio {
  // ADR-178 D2/D4: launched work per visible project, plus the Platform row.
  overview: OverviewTable;
  totals: ObservatoryTotals;
  projects: ObservatoryProjectSummary[];
  flows: ObservatoryFlowSummary[];
  nodes: ObservatoryNodeSummary[];
  artifacts: ObservatoryArtifactSummary[];
  cost: ObservatoryCostSummary;
  budget: ObservatoryBudgetSummary;
  autonomous: AutonomousCompletionCounts;
  topSignals: SignalCluster[];
  harness: ObservatoryHarness;
}

export interface ObservatoryProject {
  projectId: string;
  overview: OverviewTable;
  totals: ObservatoryTotals;
  flows: ObservatoryFlowSummary[];
  nodes: ObservatoryNodeSummary[];
  artifacts: ObservatoryArtifactSummary[];
  cost: ObservatoryCostSummary;
  budget: ObservatoryBudgetSummary;
  autonomous: AutonomousCompletionCounts;
  topSignals: SignalCluster[];
  harness: ObservatoryHarness;
  agentization: AgentizationSummary;
  funnel: ObservatoryFunnel;
}

export interface ObservatoryNodeDetail {
  projectId: string;
  nodeId: string;
  correction: CorrectionMetric;
  autonomy: AutonomyMetric;
  runs: {
    runId: string;
    flowId: string;
    startedAt: Date;
    endedAt: Date | null;
    volatile: boolean;
  }[];
  attempts: {
    id: string;
    runId: string;
    attempt: number;
    status: string;
    errorCode: string | null;
    exitCode: number | null;
  }[];
  gates: {
    id: string;
    runId: string;
    gateId: string;
    kind: string;
    status: string;
  }[];
  hitlWaits: {
    id: string;
    runId: string;
    createdAt: Date;
    respondedAt: Date | null;
  }[];
  artifacts: ObservatoryArtifactSummary[];
  signals: SignalCluster[];
}

type ProjectScopeRow = {
  id: string;
  slug: string;
  name: string;
  mainBranch?: string;
};

type RunRow = {
  id: string;
  projectId: string;
  flowId: string;
  flowRefId: string;
  flowRevisionId: string | null;
  resolvedCapabilitySet: schema.ResolvedCapabilitySet | null;
  startedAt: Date;
  endedAt: Date | null;
  status: RunStatus;
};

type AttemptRow = ObservatoryNodeAttemptInput;
type HitlRow = ObservatoryHitlInput & {
  stepId: string;
  decision: string | null;
  reworkTarget: string | null;
  workspacePolicy: string | null;
};
type GateRow = {
  id: string;
  runId: string;
  nodeAttemptId: string;
  gateId: string;
  kind: string;
  mode: string;
  status: string;
  verdict: schema.GateVerdict | null;
};
type ArtifactRow = ObservatoryArtifactInput;
type RevisionRow = {
  id: string;
  manifest: unknown;
};

const DELIVERY_COST_KINDS: readonly DeliveryRunKind[] = [
  "flow",
  "scratch",
  "agent",
];

function emptyCostSummary(): ObservatoryCostSummary {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    resumeTokens: 0,
    totalTokens: 0,
    projectCount: 0,
    flowCount: 0,
    nodeCount: 0,
    byModel: [],
    byRunner: [],
    byFlow: [],
    byKind: emptyCostKinds(),
  };
}

// ADR-117: fold the persisted per-key token buckets of every in-scope rollup
// into sorted CostDimensionRow[] (by totalTokens desc, then key). Pure — the
// jsonb columns are the derived source of truth; no reconcile, no disk read.
function foldCostDimension(
  buckets: ReadonlyArray<Record<string, Record<string, number>> | null>,
): CostDimensionRow[] {
  const acc = new Map<
    string,
    {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
    }
  >();

  for (const byKey of buckets) {
    if (!byKey) continue;

    for (const [key, totals] of Object.entries(byKey)) {
      const current = acc.get(key) ?? {
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheCreationTokens: 0,
      };

      current.inputTokens += totals.inputTokens ?? 0;
      current.outputTokens += totals.outputTokens ?? 0;
      current.cacheReadTokens += totals.cacheReadTokens ?? 0;
      current.cacheCreationTokens += totals.cacheCreationTokens ?? 0;
      acc.set(key, current);
    }
  }

  return [...acc.entries()]
    .map(([key, totals]) => ({
      key,
      label: key,
      ...totals,
      totalTokens:
        totals.inputTokens +
        totals.outputTokens +
        totals.cacheReadTokens +
        totals.cacheCreationTokens,
    }))
    .sort(
      (a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key),
    );
}

/**
 * ADR-178 D5. Unlike `byModel`/`byRunner`, which fold the per-key jsonb
 * buckets, this folds the ROW totals: a flow-less run has no jsonb key to
 * group by, so `scratch` and `agent` become pseudo-rows of their own.
 */
function foldCostByFlow(
  rows: ReadonlyArray<{
    runKind: string;
    flowRefId: string | null;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
  }>,
): CostDimensionRow[] {
  const acc = new Map<
    string,
    {
      inputTokens: number;
      outputTokens: number;
      cacheReadTokens: number;
      cacheCreationTokens: number;
    }
  >();

  for (const row of rows) {
    const key =
      row.runKind === "flow" ? (row.flowRefId ?? "unknown") : row.runKind;
    const current = acc.get(key) ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
    };

    current.inputTokens += row.inputTokens;
    current.outputTokens += row.outputTokens;
    current.cacheReadTokens += row.cacheReadTokens;
    current.cacheCreationTokens += row.cacheCreationTokens;
    acc.set(key, current);
  }

  return [...acc.entries()]
    .map(([key, totals]) => ({
      key,
      label: key,
      ...totals,
      totalTokens:
        totals.inputTokens +
        totals.outputTokens +
        totals.cacheReadTokens +
        totals.cacheCreationTokens,
    }))
    .sort(
      (a, b) => b.totalTokens - a.totalTokens || a.key.localeCompare(b.key),
    );
}

export async function getCostSummary(
  client: NodePgDatabase<typeof schema>,
  projectScope: readonly ProjectScopeRow[],
  filters: ObservatoryFilters,
): Promise<ObservatoryCostSummary> {
  if (projectScope.length === 0) return emptyCostSummary();

  const projectIds = projectScope.map((project) => project.id);

  // ADR-178 D5: cost is windowed by the RUN's start, like every other
  // Observatory read — it is no longer a stored lifetime total.
  const { since, until } = observatoryPeriodBounds(
    filters,
    filters.now ?? new Date(),
  );
  const runCostConditions: SQL[] = [
    inArray(runCostRollups.projectId, projectIds),
    gte(runs.startedAt, since),
    lt(runs.startedAt, until),
  ];
  const nodeCostConditions: SQL[] = [
    inArray(nodeAttemptCostRollups.projectId, projectIds),
    gte(runs.startedAt, since),
    lt(runs.startedAt, until),
  ];

  if (filters.flowId) {
    runCostConditions.push(eq(runCostRollups.flowId, filters.flowId));
  }
  if (filters.nodeId) {
    nodeCostConditions.push(eq(nodeAttemptCostRollups.nodeId, filters.nodeId));
  }
  if (filters.runKind && filters.runKind !== "all") {
    runCostConditions.push(eq(runs.runKind, filters.runKind));
    nodeCostConditions.push(eq(runs.runKind, filters.runKind));
  }

  const filterPrivateScratches =
    Boolean(filters.viewer) && filters.viewer!.globalRole !== "admin";

  const visibleClause = filterPrivateScratches
    ? scratchRunVisibleSql(filters.viewer!.userId)
    : isNull(runs.agentConversationId);

  runCostConditions.push(visibleClause);
  nodeCostConditions.push(visibleClause);

  const [runRows, nodeRows] = await Promise.all([
    (() => {
      const base = client
        .select({
          projectId: runCostRollups.projectId,
          flowId: runCostRollups.flowId,
          runKind: runs.runKind,
          inputTokens: runCostRollups.inputTokens,
          outputTokens: runCostRollups.outputTokens,
          cacheReadTokens: runCostRollups.cacheReadTokens,
          cacheCreationTokens: runCostRollups.cacheCreationTokens,
          resumeInputTokens: runCostRollups.resumeInputTokens,
          resumeOutputTokens: runCostRollups.resumeOutputTokens,
          resumeCacheReadTokens: runCostRollups.resumeCacheReadTokens,
          resumeCacheCreationTokens: runCostRollups.resumeCacheCreationTokens,
          byModel: runCostRollups.byModel,
          byRunner: runCostRollups.byRunner,
          flowRefId: flows.flowRefId,
        })
        .from(runCostRollups)
        .innerJoin(runs, eq(runs.id, runCostRollups.runId))
        .leftJoin(flows, eq(flows.id, runCostRollups.flowId));

      return (
        filterPrivateScratches
          ? base.leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
          : base
      ).where(and(...runCostConditions));
    })(),
    (() => {
      const base = client
        .select({ nodeId: nodeAttemptCostRollups.nodeId })
        .from(nodeAttemptCostRollups)
        .innerJoin(runs, eq(runs.id, nodeAttemptCostRollups.runId));

      return (
        filterPrivateScratches
          ? base.leftJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
          : base
      ).where(and(...nodeCostConditions));
    })(),
  ]);

  const projectsWithCost = new Set<string>();
  const flowsWithCost = new Set<string>();
  const nodesWithCost = new Set<string>();

  const totals = runRows.reduce(
    (acc, row) => {
      if (row.projectId) projectsWithCost.add(row.projectId);
      if (row.flowId) flowsWithCost.add(row.flowId);

      return {
        inputTokens: acc.inputTokens + row.inputTokens,
        outputTokens: acc.outputTokens + row.outputTokens,
        cacheReadTokens: acc.cacheReadTokens + row.cacheReadTokens,
        cacheCreationTokens: acc.cacheCreationTokens + row.cacheCreationTokens,
        resumeTokens:
          acc.resumeTokens +
          row.resumeInputTokens +
          row.resumeOutputTokens +
          row.resumeCacheReadTokens +
          row.resumeCacheCreationTokens,
      };
    },
    {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheCreationTokens: 0,
      resumeTokens: 0,
    },
  );

  for (const row of nodeRows) nodesWithCost.add(row.nodeId);

  log.debug(
    {
      projectCount: projectScope.length,
      since,
      until,
      runCostRowCount: runRows.length,
      nodeCostRowCount: nodeRows.length,
    },
    "[FIX:observatory-cost-read] cost summary read from stored rollups",
  );

  const byKind = foldCostKinds(runRows);

  return {
    ...totals,
    totalTokens:
      totals.inputTokens +
      totals.outputTokens +
      totals.cacheReadTokens +
      totals.cacheCreationTokens,
    projectCount: projectsWithCost.size,
    flowCount: flowsWithCost.size,
    nodeCount: nodesWithCost.size,
    byModel: foldCostDimension(runRows.map((row) => row.byModel)),
    byRunner: foldCostDimension(runRows.map((row) => row.byRunner)),
    byFlow: foldCostByFlow(runRows),
    byKind:
      filters.runKind && filters.runKind !== "all"
        ? byKind.filter((row) => row.kind === filters.runKind)
        : byKind,
  };
}

function emptyBudgetSummary(): ObservatoryBudgetSummary {
  return {
    budgetEscalations: 0,
    budgetTerminations: 0,
    hookTripEscalations: 0,
    byKind: emptyBudgetKinds(),
  };
}

function emptyCostKinds(): CostKindRow[] {
  return DELIVERY_COST_KINDS.map((kind) => ({
    kind,
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreationTokens: 0,
    resumeTokens: 0,
    totalTokens: 0,
  }));
}

function foldCostKinds(
  rows: ReadonlyArray<{
    runKind: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheCreationTokens: number;
    resumeInputTokens: number;
    resumeOutputTokens: number;
    resumeCacheReadTokens: number;
    resumeCacheCreationTokens: number;
  }>,
): CostKindRow[] {
  return emptyCostKinds().map((empty) => {
    const totals = rows
      .filter((row) => row.runKind === empty.kind)
      .reduce(
        (acc, row) => ({
          inputTokens: acc.inputTokens + row.inputTokens,
          outputTokens: acc.outputTokens + row.outputTokens,
          cacheReadTokens: acc.cacheReadTokens + row.cacheReadTokens,
          cacheCreationTokens:
            acc.cacheCreationTokens + row.cacheCreationTokens,
          resumeTokens:
            acc.resumeTokens +
            row.resumeInputTokens +
            row.resumeOutputTokens +
            row.resumeCacheReadTokens +
            row.resumeCacheCreationTokens,
        }),
        {
          inputTokens: 0,
          outputTokens: 0,
          cacheReadTokens: 0,
          cacheCreationTokens: 0,
          resumeTokens: 0,
        },
      );

    return {
      kind: empty.kind,
      ...totals,
      totalTokens:
        totals.inputTokens +
        totals.outputTokens +
        totals.cacheReadTokens +
        totals.cacheCreationTokens,
    };
  });
}

function emptyBudgetKinds(): BudgetKindRow[] {
  return ["flow", "scratch", "agent", "unattributed_legacy"].map((kind) => ({
    kind: kind as BudgetKind,
    budgetEscalations: 0,
    budgetTerminations: 0,
    hookTripEscalations: 0,
  }));
}

async function getBudgetSummary(
  client: NodePgDatabase<typeof schema>,
  projectScope: readonly ProjectScopeRow[],
  filters: ObservatoryFilters,
  now: Date,
): Promise<ObservatoryBudgetSummary> {
  if (projectScope.length === 0) return emptyBudgetSummary();

  const projectIds = projectScope.map((project) => project.id);
  const { since, until } = observatoryPeriodBounds(filters, now);

  const conditions: SQL[] = [
    inArray(domainEvents.projectId, projectIds),
    gte(domainEvents.occurredAt, since),
    lt(domainEvents.occurredAt, until),
    inArray(domainEvents.kind, ["run.escalated", "run.failed"]),
  ];

  if (filters.runKind && filters.runKind !== "all") {
    conditions.push(eq(runs.runKind, filters.runKind));
  }
  conditions.push(
    filters.viewer && filters.viewer.globalRole !== "admin"
      ? runIdVisibleToViewerSql(domainEvents.runId, filters.viewer.userId)
      : isNull(runs.agentConversationId),
  );

  const rows = await client
    .select({
      kind: domainEvents.kind,
      payload: domainEvents.payload,
      runKind: runs.runKind,
    })
    .from(domainEvents)
    .leftJoin(runs, eq(runs.id, domainEvents.runId))
    .where(and(...conditions));

  const summary = foldBudgetRows(rows);

  return {
    ...summary,
    byKind:
      filters.runKind && filters.runKind !== "all"
        ? summary.byKind.filter((row) => row.kind === filters.runKind)
        : summary.byKind,
  };
}

function foldBudgetRows(
  rows: ReadonlyArray<{
    kind: string;
    payload: Record<string, unknown>;
    runKind: string | null;
  }>,
): ObservatoryBudgetSummary {
  const byKind = emptyBudgetKinds();

  for (const row of rows) {
    const kind = isDeliveryRunKind(row.runKind ?? "")
      ? row.runKind
      : "unattributed_legacy";
    const bucket = byKind.find((candidate) => candidate.kind === kind);

    if (!bucket) continue;

    const reason = row.payload.reason;

    if (row.kind === "run.escalated" && reason === "budget_exceeded") {
      bucket.budgetEscalations += 1;
    }
    if (row.kind === "run.escalated" && reason === "hook_trip") {
      bucket.hookTripEscalations += 1;
    }
    if (
      row.kind === "run.failed" &&
      typeof reason === "string" &&
      [
        "budget_exceeded",
        "BUDGET_EXCEEDED",
        "budget_breach",
        "budget_restart",
        "budget_abandoned",
      ].includes(reason)
    ) {
      bucket.budgetTerminations += 1;
    }
  }

  return byKind.reduce(
    (summary, bucket) => ({
      budgetEscalations: summary.budgetEscalations + bucket.budgetEscalations,
      budgetTerminations:
        summary.budgetTerminations + bucket.budgetTerminations,
      hookTripEscalations:
        summary.hookTripEscalations + bucket.hookTripEscalations,
      byKind: summary.byKind,
    }),
    {
      budgetEscalations: 0,
      budgetTerminations: 0,
      hookTripEscalations: 0,
      byKind,
    },
  );
}

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export async function getPortfolioObservatory(
  userId: string,
  globalRole: GlobalRole,
  filters: ObservatoryFilters = {},
  client: NodePgDatabase<typeof schema> = db(),
): Promise<ObservatoryPortfolio> {
  const now = filters.now ?? new Date();
  const allVisible = await getVisibleProjects(client, userId, globalRole);
  // ADR-178 D7: an unknown `project` slug is DROPPED, never used as a raw
  // predicate — the scope stays whole rather than silently emptying.
  const scoped = filters.projectSlug
    ? allVisible.filter((project) => project.slug === filters.projectSlug)
    : [];
  const visibleProjects = scoped.length > 0 ? scoped : allVisible;
  const period = observatoryPeriodBounds(filters, now);

  log.debug(
    {
      projectCount: visibleProjects.length,
      projectSlug: filters.projectSlug,
      projectSlugResolved: scoped.length > 0,
      since: period.since,
      until: period.until,
    },
    "getPortfolioObservatory scope and period resolved",
  );

  const effectiveFilters: ObservatoryFilters = {
    ...filters,
    viewer: filters.viewer ?? { userId, globalRole },
  };
  const readModel = await loadObservatoryRows(
    client,
    visibleProjects,
    effectiveFilters,
    now,
  );
  const portfolio = buildPortfolio(
    readModel,
    visibleProjects,
    now,
    harnessNeverFiredMin(),
  );
  const [cost, budget, overview, autonomous] = await Promise.all([
    getCostSummary(client, visibleProjects, effectiveFilters),
    getBudgetSummary(client, visibleProjects, effectiveFilters, now),
    getObservatoryOverview(client, visibleProjects, {
      since: period.since,
      until: period.until,
      runKind: filters.runKind ?? "all",
      // D4: project-less runs carry no membership to scope by, so only a
      // global admin reads them — and only while the reader has NOT narrowed
      // to one project. A Platform row beside a single-project filter answers
      // a question nobody asked.
      includePlatform: globalRole === "admin" && scoped.length === 0,
      includeBreakdown: false,
      viewer: effectiveFilters.viewer,
    }),
    getAutonomousCompletionCounts(
      client,
      visibleProjects.map(({ id }) => id),
      period,
      filters.runKind,
    ),
  ]);

  log.info(
    {
      projectCount: portfolio.projects.length,
      runCount: portfolio.totals.correction.runCount,
      nodeCount: portfolio.nodes.length,
      overviewRows: overview.rows.length + (overview.platform ? 1 : 0),
    },
    "getPortfolioObservatory aggregated",
  );

  return { ...portfolio, cost, budget, overview, autonomous };
}

export async function getProjectObservatory(
  projectId: string,
  filters: ObservatoryFilters = {},
  client: NodePgDatabase<typeof schema> = db(),
): Promise<ObservatoryProject> {
  const now = filters.now ?? new Date();
  const projectRows = await client
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
      mainBranch: projects.mainBranch,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));
  const project = projectRows[0];

  if (!project) {
    return emptyProject(projectId, now, filters.runKind ?? "all");
  }

  const period = observatoryPeriodBounds(filters, now);

  log.debug(
    { projectId, since: period.since, until: period.until },
    "getProjectObservatory period resolved",
  );

  const readModel = await loadObservatoryRows(client, [project], filters, now);
  const portfolio = buildPortfolio(
    readModel,
    [project],
    now,
    harnessNeverFiredMin(),
  );
  const [cost, budget, delivery, overview, autonomous] = await Promise.all([
    getCostSummary(client, [project], filters),
    getBudgetSummary(client, [project], filters, now),
    getProjectAgentization(client, {
      projectId: project.id,
      mainBranch: project.mainBranch,
      filters: { ...filters, runKind: filters.runKind ?? "all" },
      now,
    }),
    getObservatoryOverview(client, [project], {
      since: period.since,
      until: period.until,
      runKind: filters.runKind ?? "all",
      includePlatform: false,
      includeBreakdown: true,
      viewer: filters.viewer,
    }),
    getAutonomousCompletionCounts(client, [projectId], period, filters.runKind),
  ]);

  log.info(
    {
      projectId,
      runCount: portfolio.totals.correction.runCount,
      nodeCount: portfolio.nodes.length,
      runKind: filters.runKind ?? "all",
      overviewRows: overview.rows.length + overview.subRows.length,
      agentizationAvailability: delivery.agentization.availability,
      agentizationFetchedAt: delivery.agentization.fetchedAt,
    },
    "getProjectObservatory aggregated",
  );

  return {
    projectId,
    overview,
    totals: portfolio.totals,
    flows: portfolio.flows,
    nodes: portfolio.nodes,
    artifacts: portfolio.artifacts,
    cost,
    budget,
    autonomous,
    topSignals: portfolio.topSignals,
    harness: portfolio.harness,
    agentization: delivery.agentization,
    funnel: delivery.funnel,
  };
}

export async function getNodeObservatoryDetail(
  projectId: string,
  nodeId: string,
  filters: ObservatoryFilters = {},
  client: NodePgDatabase<typeof schema> = db(),
): Promise<ObservatoryNodeDetail> {
  const now = filters.now ?? new Date();
  // Callers that drilled in from a heatmap/signal row pass the originating
  // `flowId` so this detail reconciles with the per-flow portfolio row; without
  // it, a node id reused across flows aggregates across all of them.
  const effectiveFilters = { ...filters, nodeId };
  const projectRows = await client
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
      mainBranch: projects.mainBranch,
    })
    .from(projects)
    .where(and(eq(projects.id, projectId), isNull(projects.archivedAt)));
  const project = projectRows[0];

  if (!project) {
    return emptyNodeDetail(projectId, nodeId);
  }

  const period = observatoryPeriodBounds(filters, now);

  log.debug(
    { projectId, nodeId, since: period.since, until: period.until },
    "getNodeObservatoryDetail period resolved",
  );

  const readModel = await loadObservatoryRows(
    client,
    [project],
    effectiveFilters,
    now,
  );
  const nodeAttemptsForDetail = readModel.attempts.filter(
    (attempt) => attempt.nodeId === nodeId,
  );
  const detailRunIds = uniqueSorted(
    nodeAttemptsForDetail.map((row) => row.runId),
  );
  const detailRunSet = new Set(detailRunIds);
  const runsForDetail = readModel.runs.filter((run) =>
    detailRunSet.has(run.id),
  );
  const gatesForDetail = readModel.gates.filter((gate) =>
    nodeAttemptsForDetail.some((attempt) => attempt.id === gate.nodeAttemptId),
  );
  const hitlForDetail = readModel.hitl.filter((hitl) =>
    detailRunSet.has(hitl.runId),
  );
  const artifactsForDetail = summarizeArtifacts(
    groupArtifactContributions(
      readModel.artifacts.filter((artifact) =>
        detailRunSet.has(artifact.runId),
      ),
    ),
  );
  const signalsForDetail = buildTopSignals({
    runs: runsForDetail,
    attempts: nodeAttemptsForDetail,
    gates: gatesForDetail,
    hitl: hitlForDetail.filter((hitl) => hitl.stepId === nodeId),
    artifacts: readModel.artifacts.filter((artifact) =>
      detailRunSet.has(artifact.runId),
    ),
  });

  log.debug(
    {
      projectId,
      nodeId,
      runCount: runsForDetail.length,
      attemptCount: nodeAttemptsForDetail.length,
    },
    "getNodeObservatoryDetail aggregated",
  );

  return {
    projectId,
    nodeId,
    correction: rollupCorrectionMetrics({
      runs: runsForDetail.map(toCorrectionRun),
      nodeAttempts: nodeAttemptsForDetail,
    }),
    autonomy: rollupAutonomyMetrics({
      now,
      runs: runsForDetail.map(toTimedRun),
      hitlRequests: hitlForDetail,
    }),
    runs: runsForDetail.map((run) => ({
      runId: run.id,
      flowId: run.flowId,
      startedAt: run.startedAt,
      endedAt: run.endedAt,
      volatile: run.endedAt === null,
    })),
    attempts: nodeAttemptsForDetail
      .map((attempt) => ({
        id: attempt.id,
        runId: attempt.runId,
        attempt: attempt.attempt,
        status: attempt.status,
        errorCode: attempt.errorCode ?? null,
        exitCode: attempt.exitCode ?? null,
      }))
      .sort((left, right) => left.attempt - right.attempt),
    gates: gatesForDetail.map((gate) => ({
      id: gate.id,
      runId: gate.runId,
      gateId: gate.gateId,
      kind: gate.kind,
      status: gate.status,
    })),
    hitlWaits: hitlForDetail.map((hitl) => ({
      id: hitl.id,
      runId: hitl.runId,
      createdAt: hitl.createdAt,
      respondedAt: hitl.respondedAt,
    })),
    artifacts: artifactsForDetail,
    signals: signalsForDetail,
  };
}

async function getVisibleProjects(
  client: NodePgDatabase<typeof schema>,
  userId: string,
  globalRole: GlobalRole,
): Promise<ProjectScopeRow[]> {
  const visibleIds = await getVisibleProjectIds(userId, globalRole, client);

  if (visibleIds.length === 0) return [];

  return client
    .select({
      id: projects.id,
      slug: projects.slug,
      name: projects.name,
      mainBranch: projects.mainBranch,
    })
    .from(projects)
    .where(inArray(projects.id, visibleIds));
}

async function loadObservatoryRows(
  client: NodePgDatabase<typeof schema>,
  projectScope: readonly ProjectScopeRow[],
  filters: ObservatoryFilters,
  now: Date,
): Promise<{
  runs: RunRow[];
  attempts: AttemptRow[];
  gates: GateRow[];
  hitl: HitlRow[];
  artifacts: ArtifactRow[];
  revisions: RevisionRow[];
}> {
  const emptyRows = {
    runs: [],
    attempts: [],
    gates: [],
    hitl: [],
    artifacts: [],
    revisions: [],
  };

  if (projectScope.length === 0) {
    return emptyRows;
  }

  const projectIds = projectScope.map((project) => project.id);
  const { since, until } = observatoryPeriodBounds(filters, now);
  const runPredicates: SQL[] = [
    inArray(runs.projectId, projectIds),
    eq(runs.runKind, "flow"),
    gte(runs.startedAt, since),
    lt(runs.startedAt, until),
  ];

  if (filters.flowId) runPredicates.push(eq(runs.flowId, filters.flowId));

  const runRows = await client
    .select({
      id: runs.id,
      projectId: runs.projectId,
      flowId: runs.flowId,
      flowRefId: flows.flowRefId,
      flowRevisionId: runs.flowRevisionId,
      resolvedCapabilitySet: runs.resolvedCapabilitySet,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      status: runs.status,
    })
    .from(runs)
    .innerJoin(flows, eq(flows.id, runs.flowId))
    .where(and(...runPredicates));
  const typedRuns: RunRow[] = runRows
    .flatMap((run) =>
      run.flowId === null
        ? []
        : [
            {
              ...run,
              flowId: run.flowId,
              // Inner join on flows ⇒ a flow run ⇒ non-null project (ADR-097).
              projectId: requireRunProjectId(run.projectId, run.id),
            },
          ],
    )
    .sort(
      (left, right) => left.startedAt.getTime() - right.startedAt.getTime(),
    );
  const runIds = typedRuns.map((run) => run.id);

  if (runIds.length === 0) {
    return emptyRows;
  }

  const attemptPredicates: SQL[] = [inArray(nodeAttempts.runId, runIds)];

  if (filters.nodeId) {
    attemptPredicates.push(eq(nodeAttempts.nodeId, filters.nodeId));
  }

  const attemptRows: AttemptRow[] = await client
    .select({
      id: nodeAttempts.id,
      runId: nodeAttempts.runId,
      nodeId: nodeAttempts.nodeId,
      nodeType: nodeAttempts.nodeType,
      attempt: nodeAttempts.attempt,
      status: nodeAttempts.status,
      errorCode: nodeAttempts.errorCode,
      exitCode: nodeAttempts.exitCode,
      // ADR-161: threaded so rollupCorrectionMetrics can exclude operator
      // restarts from BOTH correction counters.
      decision: nodeAttempts.decision,
      isHumanReworkCompletion: sql<boolean>`coalesce(${nodeAttempts.actionCompletion}->>'source' = 'human_rework', false)`,
    })
    .from(nodeAttempts)
    .where(and(...attemptPredicates));

  const humanReworkExcludedCount = attemptRows.filter(
    (row) =>
      row.isHumanReworkCompletion === true ||
      row.decision === FAILED_REWORK_CLAIM_DECISION ||
      row.decision === CRASHED_REWORK_CLAIM_DECISION,
  ).length;

  if (humanReworkExcludedCount > 0) {
    log.debug(
      {
        humanReworkExcludedCount,
        projectCount: projectScope.length,
      },
      "observatory excluded failed/crashed rework claim and human_rework attempts",
    );
  }

  if (!filters.nodeId) {
    const attemptRunIds = new Set(attemptRows.map((attempt) => attempt.runId));
    const noLedgerRunIds = runIds.filter((runId) => !attemptRunIds.has(runId));

    if (noLedgerRunIds.length > 0) {
      log.warn(
        {
          runCount: noLedgerRunIds.length,
          projectCount: projectScope.length,
        },
        "observatory excluded legacy flow runs without node_attempts",
      );
    }
  }

  const scopedRunIds = uniqueSorted(
    attemptRows.map((attempt) => attempt.runId),
  );

  if (scopedRunIds.length === 0) {
    return emptyRows;
  }

  const artifactPredicates: SQL[] = [
    inArray(artifactInstances.runId, scopedRunIds),
  ];
  const artifactFilterApplied = Boolean(
    filters.artifactKind || filters.artifactDefId,
  );

  if (filters.artifactKind) {
    artifactPredicates.push(eq(artifactInstances.kind, filters.artifactKind));
  }
  if (filters.artifactDefId) {
    artifactPredicates.push(
      eq(artifactInstances.artifactDefId, filters.artifactDefId),
    );
  }

  const artifactRows: ArtifactRow[] = await client
    .select({
      id: artifactInstances.id,
      runId: artifactInstances.runId,
      nodeAttemptId: artifactInstances.nodeAttemptId,
      artifactDefId: artifactInstances.artifactDefId,
      kind: artifactInstances.kind,
    })
    .from(artifactInstances)
    .where(and(...artifactPredicates));
  const effectiveRunIds = artifactFilterApplied
    ? uniqueSorted(artifactRows.map((artifact) => artifact.runId))
    : scopedRunIds;

  if (effectiveRunIds.length === 0) {
    return emptyRows;
  }

  const effectiveRunSet = new Set(effectiveRunIds);
  const effectiveAttempts = attemptRows.filter((attempt) =>
    effectiveRunSet.has(attempt.runId),
  );

  log.debug(
    {
      since,
      until,
      candidateRunCount: runIds.length,
      eligibleRunCount: effectiveRunIds.length,
      artifactFilterApplied,
      artifactRunCount: uniqueSorted(
        artifactRows.map((artifact) => artifact.runId),
      ).length,
      nodeFilterApplied: Boolean(filters.nodeId),
    },
    "observatory eligible run scope resolved",
  );

  const scopedRevisionIds = uniqueSorted(
    typedRuns.flatMap((run) =>
      effectiveRunSet.has(run.id) && run.flowRevisionId !== null
        ? [run.flowRevisionId]
        : [],
    ),
  );
  const [gateRows, hitlRows, revisionRows] = await Promise.all([
    client
      .select({
        id: gateResults.id,
        runId: gateResults.runId,
        nodeAttemptId: gateResults.nodeAttemptId,
        gateId: gateResults.gateId,
        kind: gateResults.kind,
        mode: gateResults.mode,
        status: gateResults.status,
        verdict: gateResults.verdict,
      })
      .from(gateResults)
      .where(inArray(gateResults.runId, effectiveRunIds)),
    client
      .select({
        id: hitlRequests.id,
        runId: hitlRequests.runId,
        stepId: hitlRequests.stepId,
        createdAt: hitlRequests.createdAt,
        respondedAt: hitlRequests.respondedAt,
        decision: hitlRequests.decision,
        reworkTarget: hitlRequests.reworkTarget,
        workspacePolicy: hitlRequests.workspacePolicy,
      })
      .from(hitlRequests)
      .where(inArray(hitlRequests.runId, effectiveRunIds)),
    scopedRevisionIds.length === 0
      ? Promise.resolve([] as RevisionRow[])
      : client
          .select({
            id: flowRevisions.id,
            manifest: flowRevisions.manifest,
          })
          .from(flowRevisions)
          .where(inArray(flowRevisions.id, scopedRevisionIds)),
  ]);

  log.debug(
    {
      projectCount: projectScope.length,
      runCount: typedRuns.length,
      attemptCount: effectiveAttempts.length,
      gateCount: gateRows.length,
      hitlCount: hitlRows.length,
      artifactCount: artifactRows.length,
    },
    "loadObservatoryRows fetched",
  );

  return {
    runs: typedRuns.filter((run) => effectiveRunSet.has(run.id)),
    attempts: effectiveAttempts,
    gates: gateRows,
    hitl: hitlRows,
    artifacts: artifactRows,
    revisions: revisionRows,
  };
}

function buildPortfolio(
  rows: {
    runs: RunRow[];
    attempts: AttemptRow[];
    gates: GateRow[];
    hitl: HitlRow[];
    artifacts: ArtifactRow[];
    revisions: RevisionRow[];
  },
  projectScope: readonly ProjectScopeRow[],
  now: Date,
  minExecutions: number,
): Omit<ObservatoryPortfolio, "cost" | "budget" | "overview" | "autonomous"> {
  const projectsById = new Map(
    projectScope.map((project) => [project.id, project]),
  );
  const flowGroups = groupBy(rows.runs, (run) => run.flowId);
  const runById = new Map(rows.runs.map((run) => [run.id, run]));
  const nodeGroups = groupBy(rows.attempts, (attempt) => {
    const run = runById.get(attempt.runId);

    return `${run?.projectId ?? "unknown"}::${run?.flowId ?? "unknown"}::${attempt.nodeId}::${attempt.nodeType}`;
  });
  const topSignals = buildTopSignals(rows);
  const projectSummaries = projectScope.map((project) => {
    const projectRuns = rows.runs.filter((run) => run.projectId === project.id);
    const projectRunSet = new Set(projectRuns.map((run) => run.id));

    return {
      projectId: project.id,
      projectSlug: project.slug,
      projectName: project.name,
      correction: rollupCorrectionMetrics({
        runs: projectRuns.map(toCorrectionRun),
        nodeAttempts: rows.attempts.filter((attempt) =>
          projectRunSet.has(attempt.runId),
        ),
      }),
      autonomy: rollupAutonomyMetrics({
        now,
        runs: projectRuns.map(toTimedRun),
        hitlRequests: rows.hitl.filter((hitl) => projectRunSet.has(hitl.runId)),
      }),
    };
  });

  return {
    totals: {
      correction: rollupCorrectionMetrics({
        runs: rows.runs.map(toCorrectionRun),
        nodeAttempts: rows.attempts,
      }),
      autonomy: rollupAutonomyMetrics({
        now,
        runs: rows.runs.map(toTimedRun),
        hitlRequests: rows.hitl,
      }),
    },
    projects: projectSummaries.filter((project) =>
      projectsById.has(project.projectId),
    ),
    flows: [...flowGroups.entries()].map(([flowId, flowRuns]) => {
      const flowRunSet = new Set(flowRuns.map((run) => run.id));
      const flowRefId = flowRuns[0]?.flowRefId ?? flowId;

      return {
        flowId,
        flowRefId,
        correction: rollupCorrectionMetrics({
          runs: flowRuns.map(toCorrectionRun),
          nodeAttempts: rows.attempts.filter((attempt) =>
            flowRunSet.has(attempt.runId),
          ),
        }),
        autonomy: rollupAutonomyMetrics({
          now,
          runs: flowRuns.map(toTimedRun),
          hitlRequests: rows.hitl.filter((hitl) => flowRunSet.has(hitl.runId)),
        }),
      };
    }),
    nodes: [...nodeGroups.entries()]
      .flatMap(([, attempts]) => {
        const firstAttempt = attempts[0];
        const firstRun = firstAttempt ? runById.get(firstAttempt.runId) : null;

        if (!firstAttempt || !firstRun) return [];

        const correction = rollupCorrectionMetrics({
          runs: rows.runs.map(toCorrectionRun),
          nodeAttempts: attempts,
        });

        return [
          {
            flowId: firstRun.flowId,
            nodeId: firstAttempt.nodeId,
            nodeType: firstAttempt.nodeType,
            runCount: correction.runCount,
            reworkCount: correction.reworkCount,
            retryCount: correction.retryCount,
            correctionRate: correction.correctionRate,
          },
        ];
      })
      .sort(
        (left, right) =>
          left.nodeId.localeCompare(right.nodeId) ||
          left.flowId.localeCompare(right.flowId) ||
          left.nodeType.localeCompare(right.nodeType),
      ),
    artifacts: summarizeArtifacts(groupArtifactContributions(rows.artifacts)),
    topSignals,
    harness: buildHarness(rows, minExecutions),
  };
}

function buildHarness(
  rows: {
    runs: RunRow[];
    attempts: AttemptRow[];
    gates: GateRow[];
    revisions: RevisionRow[];
  },
  minExecutions: number,
): ObservatoryHarness {
  const runById = new Map(rows.runs.map((run) => [run.id, run]));
  const attemptById = new Map(
    rows.attempts.map((attempt) => [attempt.id, attempt]),
  );
  const harnessGates: HarnessGateInput[] = rows.gates.flatMap((gate) => {
    const run = runById.get(gate.runId);
    const attempt = attemptById.get(gate.nodeAttemptId);

    if (!run || !attempt) return [];

    return [
      {
        projectId: run.projectId,
        flowId: run.flowId,
        flowRefId: run.flowRefId,
        nodeId: attempt.nodeId,
        nodeAttemptId: gate.nodeAttemptId,
        gateId: gate.gateId,
        kind: gate.kind,
        mode: gate.mode,
        status: gate.status,
      },
    ];
  });
  const firing = rollupGateFiringStats(harnessGates);
  const manifests = parseRevisionManifests(rows.revisions, rows.runs);

  return {
    firing,
    neverFired: detectNeverFired({
      declaredGates: declaredGatesFromManifests(manifests),
      firingStats: firing.groups,
      minExecutions,
    }),
    effectiveness: {
      gates: rollupControlEffectiveness({
        gates: harnessGates,
        attempts: rows.attempts,
      }),
      capabilities: rollupCapabilityEffectiveness({
        runs: rows.runs.map((run) => ({
          id: run.id,
          active: run.endedAt === null,
          capabilities:
            run.resolvedCapabilitySet === null
              ? null
              : run.resolvedCapabilitySet.capabilities.map((capability) => ({
                  refId: capability.refId,
                  kind: capability.kind,
                })),
        })),
        attempts: rows.attempts,
      }),
    },
    coverage: buildCoverageMap({
      manifests,
      nodeAttemptCounts: countNodeAttempts(rows.attempts, runById),
    }),
  };
}

function isHumanReworkOrFailedClaimAttempt(attempt: AttemptRow): boolean {
  return (
    attempt.isHumanReworkCompletion === true ||
    attempt.decision === FAILED_REWORK_CLAIM_DECISION ||
    attempt.decision === CRASHED_REWORK_CLAIM_DECISION
  );
}

function countNodeAttempts(
  attempts: readonly AttemptRow[],
  runById: ReadonlyMap<string, RunRow>,
): Map<string, number> {
  const counts = new Map<string, number>();

  for (const attempt of attempts) {
    if (isHumanReworkOrFailedClaimAttempt(attempt)) continue;
    const run = runById.get(attempt.runId);

    if (!run) continue;
    const key = flowNodeKey(run.flowId, attempt.nodeId);

    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  return counts;
}

function parseRevisionManifests(
  revisions: readonly RevisionRow[],
  runRows: readonly RunRow[],
): FlowManifestInput[] {
  const flowsByRevision = new Map<string, Map<string, string>>();

  for (const run of runRows) {
    if (run.flowRevisionId === null) continue;

    const flowRefIds =
      flowsByRevision.get(run.flowRevisionId) ?? new Map<string, string>();

    flowRefIds.set(run.flowId, run.flowRefId);
    flowsByRevision.set(run.flowRevisionId, flowRefIds);
  }

  return revisions.flatMap((revision) => {
    const flowRefIds = flowsByRevision.get(revision.id);

    if (!flowRefIds) return [];

    const nodes = parseManifestNodes(revision.manifest);

    if (nodes === null) {
      log.warn(
        { flowRevisionId: revision.id },
        "coverage: manifest parse failed — revision skipped",
      );

      return [];
    }

    return [...flowRefIds.entries()].map(([flowId, flowRefId]) => ({
      flowId,
      flowRefId,
      revisionId: revision.id,
      nodes,
    }));
  });
}

function parseManifestNodes(manifest: unknown): ManifestNodeInput[] | null {
  if (manifest === null || typeof manifest !== "object") return null;

  const nodes = (manifest as Record<string, unknown>).nodes;

  // Legacy linear (steps-only) manifests have no graph nodes — and nothing
  // declared for the coverage map.
  if (nodes === undefined) return [];
  if (!Array.isArray(nodes)) return null;

  const parsed: ManifestNodeInput[] = [];

  for (const node of nodes) {
    if (node === null || typeof node !== "object") return null;

    const record = node as Record<string, unknown>;

    if (typeof record.id !== "string") return null;

    const gates = parseManifestGates(record.pre_finish);

    if (gates === null) return null;

    parsed.push({
      nodeId: record.id,
      gates,
      guideCount: countGuides(record.settings),
    });
  }

  return parsed;
}

function parseManifestGates(
  preFinish: unknown,
): { gateId: string; kind: string; mode: string }[] | null {
  if (preFinish === undefined || preFinish === null) return [];
  if (typeof preFinish !== "object") return null;

  const gates = (preFinish as Record<string, unknown>).gates;

  if (gates === undefined || gates === null) return [];
  if (!Array.isArray(gates)) return null;

  const parsed: { gateId: string; kind: string; mode: string }[] = [];

  for (const gate of gates) {
    if (gate === null || typeof gate !== "object") return null;

    const record = gate as Record<string, unknown>;

    if (typeof record.id !== "string" || typeof record.kind !== "string") {
      return null;
    }

    parsed.push({
      gateId: record.id,
      kind: record.kind,
      // mirrors the gateSchema zod default
      mode: record.mode === "advisory" ? "advisory" : "blocking",
    });
  }

  return parsed;
}

function countGuides(settings: unknown): number {
  if (settings === null || typeof settings !== "object") return 0;

  const record = settings as Record<string, unknown>;

  return ["skills", "rules", "restrictions"].reduce((sum, key) => {
    const value = record[key];

    return sum + (Array.isArray(value) ? value.length : 0);
  }, 0);
}

function emptyHarness(): ObservatoryHarness {
  return {
    firing: { groups: [], byKind: [] },
    neverFired: [],
    effectiveness: { gates: [], capabilities: [] },
    coverage: [],
  };
}

function buildTopSignals(rows: {
  runs: RunRow[];
  attempts: AttemptRow[];
  gates: GateRow[];
  hitl: HitlRow[];
  artifacts: ArtifactRow[];
}): SignalCluster[] {
  const runById = new Map(rows.runs.map((run) => [run.id, run]));
  const attemptById = new Map(
    rows.attempts.map((attempt) => [attempt.id, attempt]),
  );
  const artifactsByAttemptId = groupBy(
    rows.artifacts.filter((artifact) => artifact.nodeAttemptId !== null),
    (artifact) => artifact.nodeAttemptId ?? "",
  );
  const reworkSignals = clusterReworkSignals(
    rows.hitl.flatMap((hitl) => {
      const run = runById.get(hitl.runId);

      if (!run) return [];

      return [
        {
          id: hitl.id,
          projectId: run.projectId,
          runId: hitl.runId,
          flowId: run.flowId,
          stepId: hitl.stepId,
          decision: hitl.decision,
          reworkTarget: hitl.reworkTarget,
          workspacePolicy: hitl.workspacePolicy,
        },
      ];
    }),
  );
  const gateSignals = clusterGateSignals(
    rows.gates.flatMap((gate) => {
      const run = runById.get(gate.runId);
      const attempt = attemptById.get(gate.nodeAttemptId);

      if (!run || !attempt) return [];

      return [
        {
          id: gate.id,
          projectId: run.projectId,
          runId: gate.runId,
          flowId: run.flowId,
          nodeId: attempt.nodeId,
          gateId: gate.gateId,
          kind: gate.kind,
          mode: gate.mode,
          status: gate.status,
          verdict: gate.verdict,
        },
      ];
    }),
  );
  const retrySignals = clusterRetrySignals(
    rows.attempts.flatMap((attempt) => {
      if (isHumanReworkOrFailedClaimAttempt(attempt)) return [];
      const run = runById.get(attempt.runId);

      if (!run) return [];

      const firstArtifact = artifactsByAttemptId.get(attempt.id)?.[0];

      return [
        {
          id: attempt.id,
          projectId: run.projectId,
          runId: attempt.runId,
          flowId: run.flowId,
          nodeId: attempt.nodeId,
          nodeType: attempt.nodeType,
          attempt: attempt.attempt,
          errorCode: attempt.errorCode ?? null,
          exitCode: attempt.exitCode ?? null,
          artifactKind: firstArtifact?.kind ?? null,
          artifactDefId: firstArtifact?.artifactDefId ?? null,
        },
      ];
    }),
  );
  const topSignals = rankSignals([
    ...reworkSignals,
    ...gateSignals,
    ...retrySignals,
  ]).slice(0, 10);

  log.debug(
    {
      reworkCandidateCount: reworkSignals.length,
      gateCandidateCount: gateSignals.length,
      retryCandidateCount: retrySignals.length,
      returnedSignalCount: topSignals.length,
      discardedUnsafeTextCount: 0,
    },
    "observatory signal clusters ranked",
  );

  return topSignals;
}

function summarizeArtifacts(
  contributions: readonly ArtifactContribution[],
): ObservatoryArtifactSummary[] {
  return contributions.map((artifact) => ({
    artifactKey: artifact.key,
    artifactDefId: artifact.artifactDefId,
    kind: artifact.kind,
    artifactCount: artifact.artifactCount,
    runCount: artifact.runIds.length,
  }));
}

function emptyProject(
  projectId: string,
  now: Date,
  runKind: ObservatoryRunKind,
): ObservatoryProject {
  return {
    projectId,
    overview: emptyOverviewTable(),
    totals: {
      correction: rollupCorrectionMetrics({ runs: [], nodeAttempts: [] }),
      autonomy: rollupAutonomyMetrics({ now, runs: [], hitlRequests: [] }),
    },
    flows: [],
    nodes: [],
    artifacts: [],
    cost: emptyCostSummary(),
    budget: emptyBudgetSummary(),
    autonomous: { done: 0, failed: 0, reverted: 0 },
    topSignals: [],
    harness: emptyHarness(),
    agentization: rollupAgentization({ runKind, runs: [], buckets: [] }),
    funnel: rollupObservatoryFunnel({ runKind, runs: [] }),
  };
}

function emptyNodeDetail(
  projectId: string,
  nodeId: string,
): ObservatoryNodeDetail {
  return {
    projectId,
    nodeId,
    correction: rollupCorrectionMetrics({ runs: [], nodeAttempts: [] }),
    autonomy: rollupAutonomyMetrics({
      now: new Date(0),
      runs: [],
      hitlRequests: [],
    }),
    runs: [],
    attempts: [],
    gates: [],
    hitlWaits: [],
    artifacts: [],
    signals: [],
  };
}

function toCorrectionRun(run: RunRow): ObservatoryRunInput {
  return {
    id: run.id,
    active: run.endedAt === null,
  };
}

function toTimedRun(run: RunRow): ObservatoryTimedRunInput {
  return {
    id: run.id,
    active: run.endedAt === null,
    startedAt: run.startedAt,
    endedAt: run.endedAt,
  };
}
