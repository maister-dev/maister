import "server-only";

/**
 * The cross-project decision queue and the `decisions` counter (ADR-169).
 *
 * Four populations, one list, one number: respondable HITL, mechanically
 * promotable runs, `Crashed` runs owing recover/discard, and triage-flagged
 * tasks. Everything here is answerable, promotable, recoverable or clearable by
 * the reader NOW — which is what earns the badge its attention tone (D7).
 *
 * The count is the length of the list, derived from the same read (D8). A
 * separate `COUNT(*)` would be cheaper and would be free to disagree with the
 * list it labels, which is precisely the bug the one-number rule exists to
 * prevent.
 */

import type { TaskDisplayStatus } from "@/lib/tasks/task-display-status";
import type { GlobalRole } from "@/lib/db/schema";
import type { ClassifiedPromotable } from "@/lib/ext-activity/promotable";
import type {
  CrashedDecisionItem,
  FlaggedDecisionItem,
} from "@/lib/queries/decision-sources";
import type { CrossProjectHitlItem } from "@/lib/queries/portfolio";
import type { RecipientClarification } from "@/lib/queries/recipient-clarifications";
import type { WorkStage } from "@/lib/work/stage";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { getTaskDisplayStatuses, requireTaskDisplayStatus } from "@/lib/tasks/task-display-status-queries";
import { inArray } from "drizzle-orm";
import { cache } from "react";
import pino from "pino";

import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import { listPromotableForProjects } from "@/lib/ext-activity/promotable";
import {
  listCrashedForProjects,
  listFlaggedForProjects,
} from "@/lib/queries/decision-sources";
import { getCrossProjectHitlInbox } from "@/lib/queries/portfolio";
import { listOpenClarificationsForRecipient } from "@/lib/queries/recipient-clarifications";
import {
  decisionQueueGrants,
  getActionableProjectIds,
} from "@/lib/queries/visible-projects";
import { getOpenRelationBlockers } from "@/lib/social/relations";
import { listWaitDecisions } from "@/lib/waits/attention";
import {
  listOperationalAttention,
  listUngroupedOperationalAttention,
  type OperationalAttention,
} from "@/lib/runs/operational-attention";
import {
  listAgentIncidentGroups,
  type AgentIncidentGroupRecord,
} from "@/lib/runs/agent-incident-projection";

const { projects } = schema;

const log = pino({
  name: "queries-decisions",
  level: process.env.LOG_LEVEL ?? "info",
});

export const DECISION_KINDS = [
  "hitl",
  "crashed",
  "promotable",
  "flagged",
  "clarification",
  "operational",
  "wait",
] as const;

export type DecisionKind = (typeof DECISION_KINDS)[number];

export type DecisionCriticality = "low" | "medium" | "high" | "critical";

/** The subset the comparator reads — nothing else may influence the order. */
export interface DecisionOrderKey {
  kind: DecisionKind;
  criticality: DecisionCriticality | null;
  since: Date | null;
  id: string;
}

export interface DecisionBase extends DecisionOrderKey {
  /**
   * Where the work sits in the ADR-170 vocabulary. Derived from the kind, not
   * re-derived per surface: a decision-queue item is by definition parked at
   * exactly one of these four stages, and every surface must name it the same.
   */
  stage: WorkStage;
  displayStatus?: TaskDisplayStatus;
  projectId: string;
  projectSlug: string;
  projectName: string;
  taskId: string | null;
  taskKey: string | null;
  taskTitle: string | null;
  runId: string | null;
}

export type DecisionItem =
  | (DecisionBase & {
      kind: "wait";
      wait: { reason: "overdue" | "timeout_handoff" };
    })
  | (DecisionBase & {
      kind: "operational";
      operational: OperationalAttention | AgentIncidentGroupRecord;
    })
  | (Omit<DecisionBase, "projectId" | "projectSlug" | "projectName"> &
      Pick<
        CrossProjectHitlItem,
        "projectId" | "projectSlug" | "projectName"
      > & { kind: "hitl"; companyId?: string; hitl: CrossProjectHitlItem })
  | (DecisionBase & { kind: "crashed"; crashed: CrashedDecisionItem })
  | (DecisionBase & { kind: "promotable"; promotable: ClassifiedPromotable })
  | (DecisionBase & { kind: "flagged"; flagged: FlaggedDecisionItem })
  | (DecisionBase & {
      kind: "clarification";
      clarification: RecipientClarification;
    });

export interface DecisionsQueue {
  items: DecisionItem[];
  count: number;
}

/**
 * What the CALLER asks for. Distinct from `CrossProjectHitlScope`, which is the
 * RESOLVED id set the sources receive: this narrows to one project, that says
 * exactly which projects may contribute after visibility, actionability and
 * this narrowing have all been applied.
 */
export interface DecisionsScope {
  /** Narrows to one project, intersected with reach — never widens it. */
  projectId?: string;
  /** Explicit owner narrowing used by project-only compatibility readers. */
  companyIds?: readonly string[];
}

const CRITICALITY_RANK = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
} as const satisfies Record<DecisionCriticality, number>;

// ADR-169 D6: the non-HITL kinds carry a FIXED rank on the same scale. They have
// no criticality of their own, and `tasks.priority` is deliberately not
// consulted — it governs admission, and borrowing it here would create a second
// ordering authority over the same queue.
const NON_HITL_RANK = {
  crashed: CRITICALITY_RANK.high,
  promotable: CRITICALITY_RANK.medium,
  flagged: CRITICALITY_RANK.low,
  clarification: CRITICALITY_RANK.medium,
  operational: CRITICALITY_RANK.high,
  wait: CRITICALITY_RANK.medium,
} as const satisfies Record<Exclude<DecisionKind, "hitl">, number>;

export function decisionRank(
  key: Pick<DecisionOrderKey, "kind" | "criticality">,
): number {
  // A null criticality ranks WITH medium — below an explicitly raised item,
  // above an explicitly lowered one. Ranking it last would bury every HITL row
  // that no one bothered to grade, which is most of them.
  return key.kind === "hitl"
    ? CRITICALITY_RANK[key.criticality ?? "medium"]
    : NON_HITL_RANK[key.kind];
}

export function compareDecisions(
  a: DecisionOrderKey,
  b: DecisionOrderKey,
): number {
  const byRank = decisionRank(b) - decisionRank(a);

  if (byRank !== 0) return byRank;

  const at = a.since?.getTime() ?? null;
  const bt = b.since?.getTime() ?? null;

  if (at !== bt) {
    // An unknown age sorts LAST within its rank: "we do not know how long this
    // has waited" is not evidence that it has waited longest.
    if (at === null) return 1;
    if (bt === null) return -1;

    return at - bt;
  }

  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

const STAGE_BY_KIND = {
  hitl: "WaitingOnHuman",
  crashed: "Crashed",
  promotable: "Review",
  flagged: "Held",
  clarification: "WaitingOnHuman",
  operational: "WaitingOnHuman",
  wait: "WaitingOnHuman",
} as const satisfies Record<DecisionKind, WorkStage>;

function isCriticality(value: string | null): value is DecisionCriticality {
  return value !== null && value in CRITICALITY_RANK;
}

/**
 * The uncached queue. Callers that live INSIDE one render want
 * `getDecisionsQueue`; callers that run for the lifetime of a request and must
 * see the database move — the attention stream's poll loop — want this one,
 * because a request-scoped memo would freeze their counter at the value it had
 * when the connection opened (ADR-171 D2).
 */
type DecisionReadContext = {
  client: NodePgDatabase<typeof schema>;
  userId: string;
  startedAt: number;
  projectIds: string[];
  projectRows: Array<{ id: string; slug: string; name: string }>;
  hitlInbox: Awaited<ReturnType<typeof getCrossProjectHitlInbox>>;
  promotable: Awaited<ReturnType<typeof listPromotableForProjects>>;
  crashed: Awaited<ReturnType<typeof listCrashedForProjects>>;
  flagged: Awaited<ReturnType<typeof listFlaggedForProjects>>;
  waits: Awaited<ReturnType<typeof listWaitDecisions>>;
  clarifications: Awaited<
    ReturnType<typeof listOpenClarificationsForRecipient>
  >;
};

async function readDecisionContext(
  userId: string,
  globalRole: GlobalRole,
  scope: DecisionsScope,
  client: NodePgDatabase<typeof schema>,
): Promise<DecisionReadContext> {
  const startedAt = Date.now();
  // ACTIONABLE, not merely visible (ADR-169 D7). Every one of the four
  // populations asks the reader to DO something — answer, promote, recover or
  // clear — and all four require project `member`. A viewer was being handed
  // items whose inline actions answer 403, which is the opposite of what the
  // attention tone promises.
  const actionableIds = await getActionableProjectIds(
    userId,
    globalRole,
    client,
  );
  const projectIds =
    scope.projectId === undefined
      ? actionableIds
      : actionableIds.filter((id) => id === scope.projectId);

  const companyIds =
    scope.projectId !== undefined
      ? []
      : (scope.companyIds ??
        (
          await client
            .select({ id: schema.companies.id })
            .from(schema.companies)
        ).map((row) => row.id));

  if (projectIds.length === 0 && companyIds.length === 0)
    return {
      client,
      userId,
      startedAt,
      projectIds,
      projectRows: [],
      hitlInbox: { items: [], count: 0 },
      promotable: [],
      crashed: [],
      flagged: [],
      waits: [],
      clarifications: [],
    };

  const [
    projectRows,
    hitlInbox,
    promotable,
    crashed,
    flagged,
    clarifications,
    waits,
  ] = await Promise.all([
    client
      .select({ id: projects.id, slug: projects.slug, name: projects.name })
      .from(projects)
      .where(inArray(projects.id, projectIds)),
    // The resolved set goes to ALL FOUR sources. This one would otherwise
    // resolve its own — wider — visibility set, which is what made a
    // project-scoped count include every other project's HITL and a viewer's
    // count include projects they cannot act in.
    getCrossProjectHitlInbox(
      userId,
      globalRole,
      { projectIds, companyIds, flowQuestionState: "awaiting_answer" },
      client,
    ),
    listPromotableForProjects(projectIds, { db: client }),
    listCrashedForProjects(projectIds, { db: client }),
    listFlaggedForProjects(projectIds, { db: client }),
    listOpenClarificationsForRecipient(
      userId,
      projectIds,
      client as ReturnType<typeof getDb>,
    ),
    listWaitDecisions(client, projectIds),
  ]);

  return {
    client,
    userId,
    startedAt,
    projectIds,
    projectRows,
    hitlInbox,
    promotable,
    crashed,
    flagged,
    clarifications,
    waits,
  };
}

export async function computeDecisionsQueue(
  userId: string,
  globalRole: GlobalRole,
  scope: DecisionsScope = {},
  client: NodePgDatabase<typeof schema> = getDb() as NodePgDatabase<
    typeof schema
  >,
): Promise<DecisionsQueue> {
  const context = await readDecisionContext(userId, globalRole, scope, client);
  const [groups, ungrouped] = await Promise.all([
    listAgentIncidentGroups(context.client, userId, context.projectIds),
    listUngroupedOperationalAttention(
      context.client,
      userId,
      context.projectIds,
    ),
  ]);

  return assembleDecisionsQueue(context, [...groups, ...ungrouped]);
}

/** Compatibility wire readers preserve the exact per-run operational population. */
export async function computeLegacyDecisionsQueue(
  userId: string,
  globalRole: GlobalRole,
  scope: DecisionsScope = {},
  client: NodePgDatabase<typeof schema> = getDb() as NodePgDatabase<
    typeof schema
  >,
): Promise<DecisionsQueue> {
  const context = await readDecisionContext(
    userId,
    globalRole,
    { ...scope, companyIds: [] },
    client,
  );
  const operational = await listOperationalAttention(
    context.client,
    userId,
    context.projectIds,
  );

  return assembleDecisionsQueue(context, operational);
}

async function assembleDecisionsQueue(
  context: DecisionReadContext,
  operational: ReadonlyArray<OperationalAttention | AgentIncidentGroupRecord>,
): Promise<DecisionsQueue> {
  const {
    client,
    userId,
    startedAt,
    projectIds,
    projectRows,
    hitlInbox,
    promotable,
    crashed,
    flagged,
    clarifications,
    waits,
  } = context;
  const projectById = new Map(projectRows.map((row) => [row.id, row]));

  function project(projectId: string): { slug: string; name: string } {
    return projectById.get(projectId) ?? { slug: projectId, name: projectId };
  }

  const unfiltered: DecisionItem[] = [
    ...waits.map((item): DecisionItem => ({
      kind: "wait",
      stage: STAGE_BY_KIND.wait,
      id: `wait:${item.waitId}`,
      projectId: item.projectId,
      projectSlug: project(item.projectId).slug,
      projectName: project(item.projectId).name,
      taskId: item.taskId,
      taskKey: null,
      taskTitle: null,
      runId: item.runId,
      criticality: null,
      since: item.since,
      wait: { reason: item.reason },
    })),
    ...operational.map((item): DecisionItem => ({
      kind: "operational",
      stage: STAGE_BY_KIND.operational,
      id:
        "aggregation" in item
          ? item.groupId
          : `operational:${item.runId}:${item.reason}:${item.revision}`,
      projectId: item.projectId,
      projectSlug: project(item.projectId).slug,
      projectName: project(item.projectId).name,
      taskId: "aggregation" in item ? null : item.taskId,
      taskKey: null,
      taskTitle: null,
      runId: "aggregation" in item ? item.representativeRunId : item.runId,
      criticality: null,
      since: item.since,
      operational: item,
    })),
    ...hitlInbox.items.map((item): DecisionItem => ({
      kind: "hitl",
      stage: STAGE_BY_KIND.hitl,
      id: `hitl:${item.hitlRequestId}`,
      projectId: item.projectId,
      projectSlug: item.projectSlug,
      projectName: item.projectName,
      ...(item.projectId === null ? { companyId: item.companyId } : {}),
      taskId: item.taskId,
      taskKey: item.taskRef,
      taskTitle: item.taskTitle,
      runId: item.runId,
      criticality: isCriticality(item.criticality) ? item.criticality : null,
      since: new Date(item.createdAt),
      hitl: item,
    })),
    ...crashed.map((item): DecisionItem => ({
      kind: "crashed",
      stage: STAGE_BY_KIND.crashed,
      id: `crashed:${item.runId}`,
      projectId: item.projectId,
      projectSlug: item.projectSlug,
      projectName: project(item.projectId).name,
      taskId: item.taskId,
      taskKey: item.taskKey,
      taskTitle: item.taskTitle,
      runId: item.runId,
      criticality: null,
      since: item.crashedAt,
      crashed: item,
    })),
    ...promotable.map((item): DecisionItem => ({
      kind: "promotable",
      stage: STAGE_BY_KIND.promotable,
      id: `promotable:${item.runId}`,
      projectId: item.projectId,
      projectSlug: project(item.projectId).slug,
      projectName: project(item.projectId).name,
      taskId: item.taskId,
      taskKey: item.taskKey,
      taskTitle: item.taskTitle,
      runId: item.runId,
      criticality: null,
      since: item.inReviewSince,
      promotable: item,
    })),
    ...flagged.map((item): DecisionItem => ({
      kind: "flagged",
      stage: STAGE_BY_KIND.flagged,
      id: `flagged:${item.taskId}`,
      projectId: item.projectId,
      projectSlug: item.projectSlug,
      projectName: project(item.projectId).name,
      taskId: item.taskId,
      taskKey: item.taskKey,
      taskTitle: item.taskTitle,
      runId: null,
      criticality: null,
      since: item.flaggedAt,
      flagged: item,
    })),
    ...clarifications.map((item): DecisionItem => ({
      kind: "clarification",
      stage: STAGE_BY_KIND.clarification,
      id: `clarification:${item.id}`,
      projectId: item.projectId,
      projectSlug: item.projectSlug,
      projectName: item.projectName,
      taskId: item.taskId,
      taskKey: item.taskKey,
      taskTitle: item.taskTitle,
      runId: null,
      criticality: null,
      since: item.createdAt,
      clarification: item,
    })),
  ];

  // ADR-169 D5: a task held by a blocking relation looks like it needs a human
  // and does not — nothing the reader can do advances it until its blocker
  // moves. It belongs to a `/work` filter, not to a badge.
  const taskIds = [
    ...new Set(
      unfiltered.flatMap((item) => (item.taskId ? [item.taskId] : [])),
    ),
  ];
  const blockersByTask = await getOpenRelationBlockers(taskIds, client);
  const items = unfiltered
    .filter(
      (item) =>
        item.kind === "clarification" ||
        item.kind === "operational" ||
        item.kind === "wait" ||
        item.taskId === null ||
        (blockersByTask.get(item.taskId)?.length ?? 0) === 0,
    )
    .sort(compareDecisions);

  log.debug(
    {
      userId,
      projectCount: projectIds.length,
      hitlCount: hitlInbox.items.length,
      promotableCount: promotable.length,
      crashedCount: crashed.length,
      flaggedCount: flagged.length,
      clarificationCount: clarifications.length,
      blockedOut: unfiltered.length - items.length,
      count: items.length,
      elapsedMs: Date.now() - startedAt,
    },
    "decisions queue",
  );

  const visibleProjects = new Set(projectIds);
  const taskIdsWithStatus = new Set(items.flatMap((item) =>
    item.taskId && item.projectId && visibleProjects.has(item.projectId) ? [item.taskId] : [],
  ));
  const statuses = await getTaskDisplayStatuses([...taskIdsWithStatus], client);
  const enriched = items.map((item): DecisionItem => {
    if (!item.taskId || !taskIdsWithStatus.has(item.taskId) ||
        !item.projectId || !visibleProjects.has(item.projectId)) return item;

    const displayStatus = requireTaskDisplayStatus(statuses, item.taskId);

    return item.kind === "hitl"
      ? { ...item, displayStatus, hitl: { ...item.hitl, displayStatus } }
      : { ...item, displayStatus };
  });

  return { items: enriched, count: enriched.length };
}

/**
 * The HITL entries of the canonical queue, in queue order.
 *
 * Both decision surfaces render HITL cards beside `DecisionSections`, and both
 * used to source them from `getCrossProjectHitlInbox` DIRECTLY — a query that
 * narrows by visibility rather than actionability and drops no
 * relation-blocked task. The cards it produced were therefore outside the
 * `decisions` count printed above them, which is exactly the disagreement
 * `ATN-01` forbids: a viewer saw HITL cards whose actions answer 403, and a
 * blocked task's card was rendered while the badge refused to count it.
 *
 * The queue already carries the whole item, so the second query bought nothing.
 */
export function hitlDecisionsOf(
  items: readonly DecisionItem[],
): CrossProjectHitlItem[] {
  return items.flatMap((item) => (item.kind === "hitl" ? [item.hitl] : []));
}

// One codec per `DecisionsScope` field: a new field fails typecheck until it has
// a codec here, so adding one is a visible decision next to the key builder.
const scopeKeyCodecs = {
  projectId: (value?: string): string => value ?? "",
  companyIds: (value?: readonly string[]): string =>
    value === undefined ? "*" : JSON.stringify([...new Set(value)].sort()),
} satisfies Record<keyof DecisionsScope, (value: never) => string>;

/**
 * Normalizes a `DecisionsScope` into primitive positional React-`cache()` keys
 * (ATN-05 / MEMO-01 / MEMO-02). `companyIds: []` (explicit project-only) MUST
 * NOT collapse into `"*"` (all companies) — see EDGE-ATN-09.
 */
export function decisionsCacheKey(
  scope?: DecisionsScope,
): readonly [projectId: string, companyKey: string] {
  return [
    scopeKeyCodecs.projectId(scope?.projectId),
    scopeKeyCodecs.companyIds(scope?.companyIds),
  ];
}

export function decodeDecisionsScope(
  projectId: string,
  companyKey: string,
): DecisionsScope {
  const scope: DecisionsScope = {};

  if (projectId !== "") scope.projectId = projectId;
  if (companyKey !== "*") {
    scope.companyIds = JSON.parse(companyKey) as string[];
  }

  return scope;
}

const getDecisionsQueueCached = cache(
  (
    userId: string,
    globalRole: GlobalRole,
    projectId: string,
    companyKey: string,
  ): Promise<DecisionsQueue> =>
    computeDecisionsQueue(
      userId,
      globalRole,
      decodeDecisionsScope(projectId, companyKey),
    ),
);

/**
 * Per-render memoized decision queue (ATN-05 / MEMO-01..03). Equivalent scopes
 * share one computation within a render; an explicit `client` bypasses the
 * render cache.
 */
export function getDecisionsQueue(
  userId: string,
  globalRole: GlobalRole,
  scope?: DecisionsScope,
  client?: NodePgDatabase<typeof schema>,
): Promise<DecisionsQueue> {
  if (client !== undefined) {
    return computeDecisionsQueue(userId, globalRole, scope, client);
  }

  const [projectId, companyKey] = decisionsCacheKey(scope);

  log.debug({ userId, projectId, companyKey }, "[decisions.cache] key");

  return getDecisionsQueueCached(userId, globalRole, projectId, companyKey);
}

// Every reader this queue admits holds `readRepoFiles` exactly when this is
// true, so a queue surface may render repository-content affordances from it
// without a per-item role read.
export function decisionQueueReadsRepoFiles(): boolean {
  return decisionQueueGrants("readRepoFiles");
}

/**
 * The canonical `decisions` number. Deliberately the length of the same list
 * every surface renders rather than its own `COUNT(*)` — see D8.
 */
export async function getDecisionsCount(
  userId: string,
  globalRole: GlobalRole,
  scope?: DecisionsScope,
): Promise<number> {
  return (await getDecisionsQueue(userId, globalRole, scope)).count;
}
