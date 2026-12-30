import "server-only";

import type { TriageFlagOrigin } from "@/lib/tasks/manual-launch-hold";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { BoardColumn, CrashAction } from "@/lib/board";
import type { RunStatus } from "@/lib/db/schema";
import type { ReadinessState } from "@/lib/flows/graph/readiness-core";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskRelationView } from "@/lib/social/relations";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { FlowManifestIncompatibility } from "@/lib/flows/manifest-parser";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";

import { and, count, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { crashActionFor, deriveStage } from "@/lib/board";
import {
  deriveWorkStage,
  type PromotedKind,
  type WorkStage,
} from "@/lib/work/stage";
import { automaticArmStateSql, boardTaskPredicate } from "@/lib/tasks/qualification-predicates";
import { isNonCodeReportRunEvidence } from "@/lib/tasks/completion-evidence";
import { isRetryBacklogTask } from "@/lib/tasks/execution-target-schema";
import { getDb } from "@/lib/db/client";
import * as schema from "@/lib/db/schema";
import {
  activeSessionAcpSessionId,
  activeSessionCapabilityAgent,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import { classifyStoredFlowManifest } from "@/lib/flows/manifest-parser";
import { isEngineCompatible } from "@/lib/flows/engine-version";
import {
  buildFlightProgress,
  type ProgressNodeAttempt,
} from "@/lib/queries/board-progress";
import {
  lifecycleActionsForWorkspace,
  presenceForRows,
  type WorkbenchLifecycleAction,
} from "@/lib/queries/portfolio";
import {
  latestWorkRunOrder,
  primaryRunCountFilter,
  primaryWorkRunFilter,
} from "@/lib/queries/latest-work-run-order";
import { computeReadinessByRun } from "@/lib/queries/readiness-batch";
import { runnerAgentFromFields } from "@/lib/queries/runner-agent";
import {
  getOpenRelationBlockers,
  getTaskRelationsByTaskIds,
  visibleRelationProject,
} from "@/lib/social/relations";
import { countOpenBlockingClarificationsByTask } from "@/lib/tasks/clarification-gate";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  intentAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";
import { resolveAllowAgentAutoLaunch } from "@/lib/tasks/queue-settings";
import {
  classifyTaskLaunchStatus,
  type TaskLaunchStatusCode,
} from "@/lib/tasks/task-next-action";

const {
  agentProjectLinks,
  agents,
  flowRevisions,
  flows,
  hitlRequests,
  nodeAttempts,
  projects,
  runs,
  taskLaunchIntents,
  taskRelations,
  tasks,
  users,
  workspaces,
} = schema;

function db(): NodePgDatabase<typeof schema> {
  return getDb();
}

export type BoardAgent = AdapterId | "dev";
export type CardStatus =
  | "running"
  | "needs"
  | "queued"
  | "done"
  | "crashed"
  | "humanworking"
  // M37 (ADR-098): a parked orchestrator (WaitingOnChildren) — distinct from a
  // normal Running card so the board shows it is blocked on its children.
  | "waiting";
export type CardPriority = "high" | "med" | "low";

export interface SpineSegment {
  state: "done" | "active" | "skip" | "todo";
  tone?: ActiveNodeState;
}

export type ActiveNodeState = "running" | "needs" | "failed" | "waiting";

export interface ActiveNodeStatus {
  label: string;
  state: ActiveNodeState;
}

// M37 Phase 6 (ADR-098): a child task of a `parent_of` SOURCE (orchestrator)
// task — its KEY-N ref + title + the latest run's status (null if never run).
export interface ChildTaskRef {
  taskId: string;
  number: number;
  keyRef: string;
  title: string;
  latestRunStatus: RunStatus | null;
  // ADR-155: a child may live in another project, so the card must link to
  // THAT project's board. Same-project children carry the board's own slug.
  projectSlug: string;
}

export interface BacklogCard {
  taskId: string;
  revision: number;
  targetOnly: boolean;
  number: number;
  keyRef: string;
  title: string;
  prompt: string;
  // M34: null on a flowless simple-intent task (renders the unconfigured chip).
  flowRef: string | null;
  // The enabled revision is not executable on this host. This is deliberately
  // distinct from the launch dialog's detailed options response: the board
  // must expose an early, visible reason beside the disabled affordance.
  flowIncompatibility: BoardFlowIncompatibility | null;
  priority: CardPriority;
  // ADR-121: the task's first-class criticality priority (distinct from the
  // cosmetic positional `priority` stripe above). Drives the priority badge and
  // the queue-pause control on the card.
  taskPriority: TaskPriority;
  queuePaused: boolean;
  triageConfidence: number | null;
  // Derived from an active terminal-origin agent question; it does not change
  // the task or run lifecycle state.
  awaitingClarification: boolean;
  runCount: number;
  // ADR-078 D5: private dependencies still gate Launch.
  relationBlocked: boolean;
  blockedBy: Array<{ key: string; number: number }>;
  clarificationPending: boolean;
  // M34 (ADR-089) launch-verdict fields — pre-fill the card's launch popover.
  flowId: string | null;
  assignedAgentLinkId?: string | null;
  assignedAgentId?: string | null;
  assignedAgentName?: string | null;
  targetRevision: number;
  launchStatus?: TaskLaunchStatusCode | null;
  triageStatus: "triaged" | "flagged" | null;
  triageFlagOrigin?: TriageFlagOrigin | null;
  runnerId: string | null;
  baseBranch: string | null;
  targetBranch: string | null;
  promotionMode: "local_merge" | "pull_request" | null;
  executionPolicy: ExecutionPolicy | null;
  relations: TaskRelationView[];
  // M37 Phase 6 (ADR-098): non-empty when this task is a `parent_of` SOURCE —
  // the run-plan children rendered as a collapsible decomposition group.
  childTasks: ChildTaskRef[];
  // ADR-163: set when this task is a `parent_of` TARGET (a delegated child's
  // carrier or an as-plan task) — the orchestrator task it belongs to, so the
  // card carries its own provenance and a relaunch can be warned about.
  parentTask: ParentTaskRef | null;
  // ADR-181 D14: a task whose latest run is Failed/Abandoned derives to
  // Backlog, where its work used to be reachable only by URL. Set ONLY while
  // that run's worktree is usable (row not removed AND the path exists) — a
  // card never offers a git action against a worktree that is gone.
  latestRun: BacklogLatestRun | null;
}

export interface BacklogLatestRun {
  id: string;
  kind: "flow" | "agent";
  status: RunStatus;
  lifecycleActions: WorkbenchLifecycleAction[];
}

export interface ParentTaskRef {
  keyRef: string;
  number: number;
  projectSlug: string;
}

export interface FlightCard {
  taskId: string;
  number: number;
  keyRef: string;
  title: string;
  // null on a flowless simple-intent task.
  flowRef: string | null;
  assignedAgentLinkId?: string | null;
  assignedAgentId?: string | null;
  assignedAgentName?: string | null;
  latestRunKind?: "flow" | "agent" | null;
  flowIncompatibility: BoardFlowIncompatibility | null;
  // ADR-121: the task's first-class criticality priority + queue-pause flag.
  taskPriority: TaskPriority;
  queuePaused: boolean;
  awaitingClarification: boolean;
  runCount: number;
  runStatus: RunStatus;
  // ADR-112: held state — a `flagged` flight card (e.g. a Review/Crashed run on a
  // task flagged for review) suppresses the "Run again" affordance and shows the
  // chip; non-launchable even with a flow set (mirrors the backlog card).
  triageStatus: "triaged" | "flagged" | null;
  triageFlagOrigin?: TriageFlagOrigin | null;
  runId: string;
  agent: BoardAgent | null;
  status: CardStatus;
  stepLabel: string;
  spine: SpineSegment[];
  activeNode: ActiveNodeStatus | null;
  time: string;
  // M11a: the latest run has at least one Reworked node attempt (review-driven
  // rework loop in flight). Minimal hint; the full timeline is M11b.
  reworking: boolean;
  // M11b (ADR-030): for a `humanworking` card, the takeover owner
  // (`users.name ?? users.email`). Null on every non-takeover card.
  owner: string | null;
  // M11c (ADR-032) Phase 4.3: the latest run had a node attempt whose
  // enforcement_snapshot recorded a `refused` verdict (a strict intent the
  // resolved agent could not honor at launch). Links to the run-detail panel.
  refused: boolean;
  // M19: the recover/discard affordance for a Crashed flow run. DTO-projected
  // from `acpSessionId` presence (`recover` if a checkpoint survives, else
  // `discard`); null on every non-Crashed card. The raw session id is NEVER
  // surfaced to the client.
  crashAction: CrashAction | null;
  lifecycleActions: WorkbenchLifecycleAction[];
  // T15 (M15): unified readiness summary badge, replacing the three separate
  // booleans (evidenceStale, mergeBlocked, externalGatePending). Computed over
  // the same bulk-fetched gate_results + artifact_instances + node_attempts rows
  // using readiness-core.ts (SSOT shared with assertEvidenceReady,
  // getRunReadiness) — no per-run getRunReadiness call, no N+1.
  // State = "ready" | "blocked" | "stale" | "failed" | "waiting" | "overridden".
  // Only rendered when readiness !== "ready" AND status !== "done".
  // Done cards always read "ready" (mirrors the old done-zeroing).
  readiness: ReadinessState;
  // M18 (T4.4): a flow run at `Review` whose unified readiness verdict is
  // "ready" — the operator can promote it. Done cards read false.
  readyToPromote: boolean;
  // Provider identity recorded on the latest run's workspace.
  prNumber: number | null;
  prUrl: string | null;
  // ADR-140 PR lifecycle: provider PR state + conflict flag from the workspace
  // row, driving the PR-state chip on Done/InDelivery/OnReview cards. Null until
  // the pr_state_scan records them.
  prState: "open" | "merged" | "closed" | null;
  prHasConflicts: boolean | null;
  // ADR-126: the lane class an auto-promotion promoted this run through
  // (workspaces.promotion_lane). Non-null ⇒ the run was promoted by the sweep,
  // driving the "auto" glyph on the Done card. Null on manual/pending runs.
  autoPromotedLane: string | null;
  blockedBy: Array<{ key: string; number: number }>;
  // ADR-170: the cross-project work stage, rendered BESIDE the node stage chip
  // because they answer different questions ("where is this task" vs "which
  // node is asking"). Derived per read; never persisted.
  workStage: WorkStage;
  workStageBlocked: boolean;
  workStageClarificationPending: boolean;
  workStagePromotedKind: PromotedKind | null;
  // M37 Phase 6 (ADR-098): the orchestrator decomposition group (see BacklogCard).
  childTasks: ChildTaskRef[];
  // ADR-163: the orchestrator task this card belongs to (see BacklogCard).
  parentTask: ParentTaskRef | null;
}

export interface BoardColumnData {
  column: BoardColumn;
  backlog: BacklogCard[];
  flight: FlightCard[];
  total: number;
}

export interface BoardRelationCandidate {
  taskId: string;
  key: string;
  number: number;
  title: string;
  prompt: string;
  status: string;
}

export interface BoardData {
  columns: Record<BoardColumn, BoardColumnData>;
  relationCandidates: BoardRelationCandidate[];
  usesProjectHostPlacement: boolean;
  totalTasks: number;
  inProd: number;
  backlog: number;
  merged7d: number;
}

export type BoardFlowIncompatibility = {
  kind: FlowManifestIncompatibility["kind"];
  reason: string;
};

// Board cards launch the project's enabled revision, not the mutable
// `flows.manifest` cache. Keep the early visual gate aligned with that
// authoritative launch target so a stale cache cannot disable a valid graph
// revision (or hide an incompatible one).
export function boardFlowIncompatibility(
  enabledRevisionManifest: unknown | null,
  engineMin: string | null = null,
  engineMax: string | null = null,
): BoardFlowIncompatibility | null {
  if (enabledRevisionManifest === null) return null;

  const engineCompatibility = isEngineCompatible(
    engineMin ?? undefined,
    engineMax ?? undefined,
  );

  if (!engineCompatibility.compatible) {
    return {
      kind: "engine_incompatible",
      reason: engineCompatibility.reason ?? "engine compatibility check failed",
    };
  }

  const compatibility = classifyStoredFlowManifest(enabledRevisionManifest);

  if (compatibility.compatible) return null;

  return {
    kind: compatibility.reason.kind,
    reason: compatibility.reason.message,
  };
}

function relativeTime(from: Date, now: Date): string {
  const seconds = Math.max(
    0,
    Math.round((now.getTime() - from.getTime()) / 1000),
  );

  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);

  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);

  if (hours < 24) return `${hours}h`;
  const days = Math.round(hours / 24);

  return `${days}d`;
}

function runStatusToCard(status: RunStatus): CardStatus {
  if (status === "HumanWorking") return "humanworking";
  if (status === "NeedsInput" || status === "NeedsInputIdle") return "needs";
  if (status === "Pending") return "queued";
  if (status === "Done") return "done";
  if (status === "Crashed") return "crashed";
  if (status === "WaitingOnChildren" || status === "Waiting") return "waiting";

  return "running";
}

// ADR-121: `tasks.triage_confidence` is a `numeric` column → drizzle returns it
// as a string. Coerce to a 0..1 number, null when absent or unparseable.
function parseConfidence(raw: string | null): number | null {
  if (raw == null) return null;
  const value = Number.parseFloat(raw);

  return Number.isFinite(value) ? value : null;
}

function priorityFor(index: number): CardPriority {
  if (index === 0) return "high";
  if (index <= 2) return "med";

  return "low";
}

function emptyColumn(column: BoardColumn): BoardColumnData {
  return { column, backlog: [], flight: [], total: 0 };
}

const boardReadLog = pino({
  name: "board-query",
  level: process.env.LOG_LEVEL ?? "info",
});

export async function getBoardTaskCount(projectId: string): Promise<number> {
  const [row] = await db()
    .select({ total: count() })
    .from(tasks)
    .where(and(eq(tasks.projectId, projectId), boardTaskPredicate()));

  return row.total;
}

export async function getBoardData(projectId: string, viewerId?: string): Promise<BoardData> {
  return (await readBoardWithTaskRelations(projectId, viewerId)).board;
}

/** Keep foreign relation IDs on the server until the page authorizes them. */
export async function readBoardWithTaskRelations(projectId: string, viewerId?: string): Promise<{
  board: BoardData;
  relatedProjectIds: string[];
}> {
  boardReadLog.debug({ projectId }, "full board read");
  const now = new Date();
  const client = db();

  // M34: leftJoin — a flowless simple-intent task still shows on the board
  // (it classifies as `unconfigured` until triage fills the flow).
  const taskRows = await client
    .select({
      taskId: tasks.id,
      number: tasks.number,
      revision: tasks.revision,
      title: tasks.title,
      prompt: tasks.prompt,
      status: tasks.status,
      stage: tasks.stage,
      createdAt: tasks.createdAt,
      flowRef: flows.flowRefId,
      flowManifest: flows.manifest,
      enabledRevisionManifest: flowRevisions.manifest,
      enabledRevisionEngineMin: flowRevisions.engineMin,
      enabledRevisionEngineMax: flowRevisions.engineMax,
      flowId: tasks.flowId,
      assignedAgentLinkId: tasks.assignedAgentLinkId,
      assignedAgentId: agentProjectLinks.agentId,
      assignedAgentName: agents.name,
      linkTaskParticipation: agentProjectLinks.taskParticipation,
      launchMode: tasks.launchMode,
      launchArmedAt: tasks.launchArmedAt,
      automaticArmState: automaticArmStateSql(),
      qualificationStale: sql<boolean>`(${tasks.currentQualificationId} IS NULL AND EXISTS(
        SELECT 1 FROM task_qualifications q
        WHERE q.task_id = ${tasks.id}
          AND q.publication_state = 'accepted'
          AND q.input_revision < ${tasks.qualificationInputRevision}
      ))`,
      targetRevision: tasks.targetRevision,
      triageStatus: tasks.triageStatus,
      triageFlagOrigin: tasks.triageFlagOrigin,
      priority: tasks.priority,
      queuePaused: tasks.queuePaused,
      triageConfidence: tasks.triageConfidence,
      runnerId: tasks.runnerId,
      baseBranch: tasks.baseBranch,
      targetBranch: tasks.targetBranch,
      promotionMode: tasks.promotionMode,
      executionPolicy: tasks.executionPolicy,
    })
    .from(tasks)
    .leftJoin(flows, eq(flows.id, tasks.flowId))
    .leftJoin(flowRevisions, eq(flowRevisions.id, flows.enabledRevisionId))
    .leftJoin(
      agentProjectLinks,
      eq(agentProjectLinks.id, tasks.assignedAgentLinkId),
    )
    .leftJoin(agents, eq(agents.id, agentProjectLinks.agentId))
    .where(and(eq(tasks.projectId, projectId), boardTaskPredicate()))
    .orderBy(desc(tasks.createdAt));

  const columns: Record<BoardColumn, BoardColumnData> = {
    Backlog: emptyColumn("Backlog"),
    Prepare: emptyColumn("Prepare"),
    InProduction: emptyColumn("InProduction"),
    OnReview: emptyColumn("OnReview"),
    InDelivery: emptyColumn("InDelivery"),
    Crashed: emptyColumn("Crashed"),
    Done: emptyColumn("Done"),
  };

  if (taskRows.length === 0) {
    return {
      board: {
        columns,
        relationCandidates: [],
        usesProjectHostPlacement: false,
        totalTasks: 0,
        inProd: 0,
        backlog: 0,
        merged7d: 0,
      },
      relatedProjectIds: [],
    };
  }

  const taskIds = taskRows.map((t) => t.taskId);
  const activeClarificationRows = await client
    .select({ taskId: hitlRequests.taskId })
    .from(hitlRequests)
    .where(
      and(
        inArray(hitlRequests.taskId, taskIds),
        eq(hitlRequests.kind, "agent_question"),
        eq(hitlRequests.activationState, "active"),
        isNull(hitlRequests.respondedAt),
        isNull(hitlRequests.supersededAt),
      ),
    );
  const awaitingClarificationTaskIds = new Set(
    activeClarificationRows.flatMap((row) => (row.taskId ? [row.taskId] : [])),
  );

  const [projectKeyRow] = await client
    .select({
      taskKey: projects.taskKey,
      autoPlacement: projects.executionHostAutoPlacement,
      pinnedHostId: projects.defaultExecutionHostId,
      taskQueueSettings: projects.taskQueueSettings,
    })
    .from(projects)
    .where(eq(projects.id, projectId));
  const projectTaskKey = projectKeyRow?.taskKey ?? "";
  const allowAgentAutoLaunch = resolveAllowAgentAutoLaunch({
    taskQueueSettings: projectKeyRow?.taskQueueSettings ?? null,
  });
  const activeIntentRows = await client
    .select({
      taskId: taskLaunchIntents.taskId,
      state: taskLaunchIntents.state,
      basisKind: sql<string | null>`${taskLaunchIntents.basis}->>'kind'`,
      blockerReason: sql<string | null>`CASE
        WHEN ${taskLaunchIntents.reason} IS NOT NULL THEN ${taskLaunchIntents.reason}
        WHEN ${taskLaunchIntents.state} = 'queued'
          AND ${taskLaunchIntents.settingsSnapshot}->>'kind' = 'agent'
          AND NOT (${intentAttachmentCapacityAvailableSql()})
          THEN ${ATTACHMENT_CAPACITY_WAIT_REASON}
        ELSE NULL
      END`,
    })
    .from(taskLaunchIntents)
    .where(
      and(
        inArray(taskLaunchIntents.taskId, taskIds),
        isNull(taskLaunchIntents.dispatchCommittedAt),
        inArray(taskLaunchIntents.state, [
          "queued",
          "preparing",
          "run_bound",
          "held",
        ]),
      ),
    )
    .orderBy(desc(taskLaunchIntents.acceptedAt), desc(taskLaunchIntents.id));
  const activeIntentByTask = new Map<
    string,
    {
      state: "queued" | "preparing" | "run_bound" | "held";
      basisKind: "manual" | "automatic" | "execution_child" | null;
      blockerReason: string | null;
    }
  >();

  for (const intentRow of activeIntentRows) {
    if (!activeIntentByTask.has(intentRow.taskId)) {
      activeIntentByTask.set(intentRow.taskId, {
        state: intentRow.state as "queued" | "preparing" | "run_bound" | "held",
        basisKind:
          intentRow.basisKind === "manual" ||
          intentRow.basisKind === "automatic" ||
          intentRow.basisKind === "execution_child"
            ? intentRow.basisKind
            : null,
        blockerReason: intentRow.blockerReason,
      });
    }
  }
  const relationCandidates: BoardRelationCandidate[] = taskRows.map((task) => ({
    taskId: task.taskId,
    key: projectTaskKey,
    number: task.number,
    title: task.title,
    prompt: task.prompt,
    status: task.status,
  }));
  const visible = visibleRelationProject(projectId, viewerId);
  const openBlockers = await getOpenRelationBlockers(taskIds, client, visible);
  const relationsByTask = await getTaskRelationsByTaskIds(taskIds, client);

  const relatedProjectIds = new Set<string>();

  for (const relations of relationsByTask.values()) {
    for (const { other } of relations) {
      if (other.projectId !== projectId) relatedProjectIds.add(other.projectId);
    }
  }

  // The page needs the complete set to refuse incomplete live subscriptions.
  // Strip foreign content before constructing any client-facing card.
  if (relatedProjectIds.size > 0) {
    const allowed = await client
      .select({ id: projects.id })
      .from(projects)
      .where(and(inArray(projects.id, [...relatedProjectIds]), visible));
    const ids = new Set([projectId, ...allowed.map((row) => row.id)]);

    for (const [taskId, relations] of relationsByTask) {
      relationsByTask.set(taskId, relations.filter(({ other }) => ids.has(other.projectId)));
    }
  }

  // M37 Phase 6 (ADR-098): the `parent_of` decomposition children of every task
  // on the board, with each child's latest-run status. Zero-impact on a task
  // with no children (its map entry is absent → the card carries []).
  const childTasksByTask = new Map<string, ChildTaskRef[]>();
  const childRelRows = await client
    .select({
      parentTaskId: taskRelations.fromTaskId,
      childTaskId: tasks.id,
      childNumber: tasks.number,
      childTitle: tasks.title,
      // ADR-155: the child's OWN project, not the board's — baking the board's
      // task_key into a cross-project child's keyRef names a task that does
      // not exist and links to the wrong board.
      childTaskKey: projects.taskKey,
      childProjectSlug: projects.slug,
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.toTaskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        visible,
        eq(taskRelations.kind, "parent_of"),
        inArray(taskRelations.fromTaskId, taskIds),
      ),
    )
    .orderBy(tasks.number);
  const childTaskIds = childRelRows.map((r) => r.childTaskId);
  const childLatestStatus = new Map<string, RunStatus>();

  if (childTaskIds.length > 0) {
    const childRunRows = await client
      .selectDistinctOn([runs.taskId], {
        taskId: runs.taskId,
        status: runs.status,
      })
      .from(runs)
      .where(and(primaryRunCountFilter(), inArray(runs.taskId, childTaskIds)))
      .orderBy(
        runs.taskId,
        sql`CASE WHEN ${runs.executionRole} = 'primary' AND ${runs.primaryAttemptNumber} IS NOT NULL THEN 0 ELSE 1 END`,
        desc(runs.primaryAttemptNumber),
        desc(runs.startedAt),
        desc(runs.id),
      );

    for (const row of childRunRows) {
      if (row.taskId) childLatestStatus.set(row.taskId, row.status);
    }
  }

  for (const rel of childRelRows) {
    const list = childTasksByTask.get(rel.parentTaskId) ?? [];

    list.push({
      taskId: rel.childTaskId,
      number: rel.childNumber,
      keyRef: `${rel.childTaskKey}-${rel.childNumber}`,
      title: rel.childTitle,
      latestRunStatus: childLatestStatus.get(rel.childTaskId) ?? null,
      projectSlug: rel.childProjectSlug,
    });
    childTasksByTask.set(rel.parentTaskId, list);
  }

  // ADR-163: the inverse edge — for every board task that is a `parent_of`
  // TARGET, the orchestrator task it belongs to (its own project's key, so a
  // cross-project parent links to the right board).
  const parentRelRows = await client
    .select({
      childTaskId: taskRelations.toTaskId,
      parentNumber: tasks.number,
      parentTaskKey: projects.taskKey,
      parentProjectSlug: projects.slug,
    })
    .from(taskRelations)
    .innerJoin(tasks, eq(tasks.id, taskRelations.fromTaskId))
    .innerJoin(projects, eq(projects.id, tasks.projectId))
    .where(
      and(
        visible,
        eq(taskRelations.kind, "parent_of"),
        inArray(taskRelations.toTaskId, taskIds),
      ),
    );
  const parentTaskByTask = new Map<string, ParentTaskRef>(
    parentRelRows.map((rel) => [
      rel.childTaskId,
      {
        keyRef: `${rel.parentTaskKey}-${rel.parentNumber}`,
        number: rel.parentNumber,
        projectSlug: rel.parentProjectSlug,
      },
    ]),
  );

  const boardPrimaryCounts = and(
    primaryRunCountFilter(),
    inArray(runs.taskId, taskIds),
  );
  const runCountRows = await client
    .select({ taskId: runs.taskId, runCount: count() })
    .from(runs)
    .where(boardPrimaryCounts)
    .groupBy(runs.taskId);
  const runCountByTask = new Map(
    runCountRows.map((r) => [r.taskId, r.runCount]),
  );

  // Select keys first so session lookups run once per card, including on retry-heavy boards.
  // Workspace is optional for stamped primary runs (e.g. workspace-free primary attempts).
  const latest = client
    .selectDistinctOn([runs.taskId], {
      runId: sql<string>`${runs.id}`.as("latest_run_id"),
      workspaceId: sql<string | null>`${workspaces.id}`.as(
        "latest_workspace_id",
      ),
    })
    .from(runs)
    .leftJoin(workspaces, eq(workspaces.runId, runs.id))
    .where(and(primaryWorkRunFilter(), inArray(runs.taskId, taskIds)))
    .orderBy(...latestWorkRunOrder)
    .as("latest");
  const runRows = await client
    .select({
      runId: runs.id,
      taskId: runs.taskId,
      runKind: runs.runKind,
      agentWorkspace: runs.agentWorkspace,
      resultContractKind: sql<string | null>`${runs.resultContract}->>'kind'`,
      deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
      status: runs.status,
      acpSessionId: activeSessionAcpSessionId(runs.id),
      currentStepId: runs.currentStepId,
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      workspaceId: workspaces.id,
      worktreePath: workspaces.worktreePath,
      archivedBranch: workspaces.archivedBranch,
      removedAt: workspaces.removedAt,
      publishedBranch: workspaces.publishedBranch,
      prUrl: workspaces.prUrl,
      prNumber: workspaces.prNumber,
      prState: workspaces.prState,
      prHasConflicts: workspaces.prHasConflicts,
      promotionLane: workspaces.promotionLane,
      promotionState: workspaces.promotionState,
    })
    .from(latest)
    .innerJoin(runs, eq(runs.id, latest.runId))
    .leftJoin(workspaces, eq(workspaces.id, latest.workspaceId));

  const latestRunByTask = new Map(runRows.map((row) => [row.taskId, row]));
  const latestRunIds = runRows.map((r) => r.runId);
  const openBlockingClarificationsByTask =
    await countOpenBlockingClarificationsByTask(
      taskRows.map((task) => task.taskId),
      client as ReturnType<typeof getDb>,
    );
  const nodeAttemptsByRun = new Map<string, ProgressNodeAttempt[]>();

  if (latestRunIds.length > 0) {
    const nodeAttemptRows = await client
      .select({
        attempt: nodeAttempts.attempt,
        nodeId: nodeAttempts.nodeId,
        runId: nodeAttempts.runId,
        startedAt: nodeAttempts.startedAt,
        status: nodeAttempts.status,
      })
      .from(nodeAttempts)
      .where(inArray(nodeAttempts.runId, latestRunIds));

    for (const attempt of nodeAttemptRows) {
      const list = nodeAttemptsByRun.get(attempt.runId) ?? [];

      list.push(attempt);
      nodeAttemptsByRun.set(attempt.runId, list);
    }
  }

  // M11a: which latest runs have a Reworked node attempt (rework loop in
  // flight). Cheap projection — just the runId of any Reworked row.
  const reworkingRunIds = new Set<string>();

  if (latestRunIds.length > 0) {
    const reworkedRows: Array<{ runId: string }> = await client
      .select({ runId: nodeAttempts.runId })
      .from(nodeAttempts)
      .where(
        and(
          inArray(nodeAttempts.runId, latestRunIds),
          eq(nodeAttempts.status, "Reworked"),
        ),
      );

    for (const r of reworkedRows) reworkingRunIds.add(r.runId);
  }

  // M11c (ADR-032): which latest runs carry a recorded `refused` enforcement
  // verdict on any node attempt (a strict intent refused at launch). Cheap
  // projection over the persisted enforcement_snapshot audit.
  const refusedRunIds = new Set<string>();

  if (latestRunIds.length > 0) {
    const snapshotRows = await client
      .select({
        runId: nodeAttempts.runId,
        enforcementSnapshot: nodeAttempts.enforcementSnapshot,
      })
      .from(nodeAttempts)
      .where(inArray(nodeAttempts.runId, latestRunIds));

    for (const r of snapshotRows) {
      if (r.enforcementSnapshot?.some((e) => e.verdict === "refused")) {
        refusedRunIds.add(r.runId);
      }
    }
  }

  // T15 (M15, ADR-048): the unified readiness state per latest run, replacing
  // the M12 evidenceStale/mergeBlocked + M16 externalGatePending booleans, via
  // the shared computeReadinessByRun (readiness-batch) — no per-run
  // getRunReadiness call, no N+1. A required def with no validity="current" row
  // contributes "blocked" (never "stale"); the "stale" state comes only from a
  // blocking gate with status="stale".
  const readinessByRun = await computeReadinessByRun(client, latestRunIds);

  // M11b (ADR-030): the active takeover claim per latest run — owner + the
  // claim time (the takeover node_attempts.started_at). Drives the
  // `humanworking` card's "claimed by <owner>" badge and elapsed time. The
  // open takeover row is the un-ended human attempt carrying an owner.
  const takeoverByRun = new Map<string, { owner: string; claimedAt: Date }>();

  if (latestRunIds.length > 0) {
    const takeoverRows = await client
      .select({
        runId: nodeAttempts.runId,
        startedAt: nodeAttempts.startedAt,
        attempt: nodeAttempts.attempt,
        ownerName: users.name,
        ownerEmail: users.email,
      })
      .from(nodeAttempts)
      .innerJoin(users, eq(users.id, nodeAttempts.ownerUserId))
      .where(
        and(
          inArray(nodeAttempts.runId, latestRunIds),
          isNull(nodeAttempts.endedAt),
        ),
      )
      .orderBy(desc(nodeAttempts.attempt));

    for (const r of takeoverRows) {
      if (takeoverByRun.has(r.runId)) continue;
      takeoverByRun.set(r.runId, {
        owner: r.ownerName ?? r.ownerEmail,
        claimedAt: r.startedAt,
      });
    }
  }

  const presence = await presenceForRows([...latestRunByTask.values()]);
  const workspaceFacts = (row: (typeof runRows)[number]) => ({
    runKind: row.runKind,
    runStatus: row.status,
    dialogStatus: null,
    hasWorkspace: Boolean(row.workspaceId),
    removedAt: row.removedAt,
    archivedBranch: row.archivedBranch,
    claimOwnerUserId: null,
    viewerUserId: null,
    worktreePresent:
      row.worktreePath !== null && presence.get(row.worktreePath) === true,
    publishedBranch: row.publishedBranch,
    prUrl: row.prUrl,
    prState: row.prState ?? null,
    promotionState: row.promotionState,
  });

  let backlogPos = 0;
  let merged7d = 0;
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

  for (const task of taskRows) {
    const run = latestRunByTask.get(task.taskId) ?? null;
    const column = deriveStage({
      taskStatus: task.status,
      taskStage: task.stage,
      runStatus: run?.status ?? null,
      workspaceRemoved: run?.removedAt != null,
      nonCodeReport: run?.runKind === "agent" && isNonCodeReportRunEvidence({
        agentWorkspace: run.agentWorkspace,
        resultContract: { kind: run.resultContractKind ?? undefined },
        deliveryPolicySnapshot: run.deliveryPolicySnapshot,
      }),
    });
    const bucket = columns[column];

    bucket.total += 1;

    if (run === null || column === "Backlog" || column === "Prepare") {
      const activeIntent = activeIntentByTask.get(task.taskId) ?? null;
      const launchStatus = classifyTaskLaunchStatus({
        taskStatus: task.status,
        hasActiveRun:
          run !== null &&
          !["Done", "Failed", "Abandoned", "Crashed"].includes(run.status),
        queuePaused: task.queuePaused ?? false,
        assignedAgentLinkId: task.assignedAgentLinkId ?? null,
        launchMode:
          task.launchMode === "auto" || task.launchMode === "manual"
            ? task.launchMode
            : null,
        launchArmedAt: task.launchArmedAt ?? null,
        automaticArmState: task.automaticArmState,
        allowAgentAutoLaunch,
        linkTaskParticipation:
          task.linkTaskParticipation === "off" ||
          task.linkTaskParticipation === "manual" ||
          task.linkTaskParticipation === "automatic"
            ? task.linkTaskParticipation
            : null,
        qualificationFreshness: task.qualificationStale ? "stale" : "current",
        activeIntentReason: activeIntent?.blockerReason ?? null,
        activeIntentState: activeIntent?.state ?? null,
        activeIntentBasis: activeIntent?.basisKind ?? null,
      });

      bucket.backlog.push({
        taskId: task.taskId,
        revision: task.revision,
        targetOnly: !activeIntent && isRetryBacklogTask(task.status, run?.status ?? null),
        number: task.number,
        keyRef: `${projectTaskKey}-${task.number}`,
        title: task.title,
        prompt: task.prompt,
        flowRef: task.flowRef ?? null,
        flowIncompatibility: boardFlowIncompatibility(
          task.enabledRevisionManifest ?? null,
          task.enabledRevisionEngineMin ?? null,
          task.enabledRevisionEngineMax ?? null,
        ),
        priority: priorityFor(backlogPos),
        taskPriority: (task.priority ?? "normal") as TaskPriority,
        queuePaused: task.queuePaused ?? false,
        triageConfidence: parseConfidence(task.triageConfidence),
        awaitingClarification: awaitingClarificationTaskIds.has(task.taskId),
        runCount: runCountByTask.get(task.taskId) ?? 0,
        relationBlocked: openBlockers.has(task.taskId),
        blockedBy: openBlockers.get(task.taskId) ?? [],
        clarificationPending:
          (openBlockingClarificationsByTask.get(task.taskId) ?? 0) > 0,
        flowId: task.flowId ?? null,
        assignedAgentLinkId: task.assignedAgentLinkId ?? null,
        assignedAgentId: task.assignedAgentId ?? null,
        assignedAgentName: task.assignedAgentName ?? null,
        targetRevision: task.targetRevision,
        ...(launchStatus ? { launchStatus } : {}),
        triageStatus: (task.triageStatus ?? null) as
          "triaged" | "flagged" | null,
        triageFlagOrigin: task.triageFlagOrigin,
        runnerId: task.runnerId ?? null,
        baseBranch: task.baseBranch ?? null,
        targetBranch: task.targetBranch ?? null,
        promotionMode: (task.promotionMode ?? null) as
          "local_merge" | "pull_request" | null,
        executionPolicy:
          (task.executionPolicy as ExecutionPolicy | null) ?? null,
        relations: relationsByTask.get(task.taskId) ?? [],
        childTasks: childTasksByTask.get(task.taskId) ?? [],
        parentTask: parentTaskByTask.get(task.taskId) ?? null,
        latestRun:
          run !== null &&
          run.removedAt === null &&
          run.worktreePath !== null &&
          presence.get(run.worktreePath) === true
            ? {
                id: run.runId,
                kind: run.runKind === "agent" ? "agent" : "flow",
                status: run.status as RunStatus,
                lifecycleActions: lifecycleActionsForWorkspace(
                  workspaceFacts(run),
                ),
              }
            : null,
      });
      backlogPos += 1;
      continue;
    }

    const cardStatus = runStatusToCard(run.status);
    const progress = buildFlightProgress({
      currentStepId: run.currentStepId,
      manifest: task.flowManifest,
      nodeAttempts: nodeAttemptsByRun.get(run.runId) ?? [],
      runStatus: run.status,
    });
    const takeover =
      cardStatus === "humanworking"
        ? (takeoverByRun.get(run.runId) ?? null)
        : null;
    const derivedWorkStage = deriveWorkStage({
      taskStatus: task.status,
      taskStage: task.stage,
      triageStatus: (task.triageStatus ?? null) as "triaged" | "flagged" | null,
      runStatus: run.status,
      runKind: run.runKind,
      promotionState: run.promotionState ?? null,
      workspaceRemoved: run.removedAt != null,
      blockingRelationCount: Number(openBlockers.has(task.taskId)),
      openBlockingClarificationCount:
        openBlockingClarificationsByTask.get(task.taskId) ?? 0,
      progress: null,
    });
    const workStageFields = {
      workStage: derivedWorkStage.stage,
      workStageBlocked: derivedWorkStage.blocked,
      workStageClarificationPending: derivedWorkStage.clarificationPending,
      workStagePromotedKind: derivedWorkStage.promotedKind,
    };

    bucket.flight.push({
      taskId: task.taskId,
      number: task.number,
      keyRef: `${projectTaskKey}-${task.number}`,
      title: task.title,
      flowRef: task.flowRef ?? null,
      assignedAgentLinkId: task.assignedAgentLinkId ?? null,
      assignedAgentId: task.assignedAgentId ?? null,
      assignedAgentName: task.assignedAgentName ?? null,
      latestRunKind: run.runKind === "agent" ? "agent" : "flow",
      flowIncompatibility: boardFlowIncompatibility(
        task.enabledRevisionManifest ?? null,
        task.enabledRevisionEngineMin ?? null,
        task.enabledRevisionEngineMax ?? null,
      ),
      taskPriority: (task.priority ?? "normal") as TaskPriority,
      queuePaused: task.queuePaused ?? false,
      awaitingClarification: awaitingClarificationTaskIds.has(task.taskId),
      runCount: runCountByTask.get(task.taskId) ?? 0,
      runStatus: run.status,
      triageStatus: (task.triageStatus ?? null) as "triaged" | "flagged" | null,
      triageFlagOrigin: task.triageFlagOrigin,
      ...workStageFields,
      runId: run.runId,
      agent: takeover
        ? "dev"
        : runnerAgentFromFields({
            capabilityAgent: run.capabilityAgent,
            runnerSnapshot: run.runnerSnapshot,
            context: run.runId,
          }),
      status: cardStatus,
      stepLabel: progress.stepLabel,
      spine: progress.spine,
      activeNode: progress.activeNode,
      // Elapsed: a takeover card counts from the claim time; a done card from
      // its end time; everything else from the run start.
      time: takeover
        ? relativeTime(takeover.claimedAt, now)
        : cardStatus === "done" && run.endedAt
          ? relativeTime(run.endedAt, now)
          : relativeTime(run.startedAt, now),
      reworking: cardStatus !== "done" && reworkingRunIds.has(run.runId),
      owner: takeover?.owner ?? null,
      refused: refusedRunIds.has(run.runId),
      crashAction: crashActionFor({
        runKind: run.runKind,
        runStatus: run.status,
        acpSessionId: run.acpSessionId,
      }),
      lifecycleActions: lifecycleActionsForWorkspace(workspaceFacts(run)),
      // Done cards always read "ready" — terminal, no actionable readiness badge.
      readiness:
        cardStatus === "done"
          ? "ready"
          : (readinessByRun.get(run.runId) ?? "ready"),
      // M18 (T4.4): promotable = a non-done Review run whose unified readiness
      // verdict is "ready" (the M15 unification of the old !merge-blocked &&
      // !evidence-stale && !external-gate-pending check).
      readyToPromote:
        cardStatus !== "done" &&
        run.status === "Review" &&
        (readinessByRun.get(run.runId) ?? "ready") === "ready",
      prNumber: run.prNumber ?? null,
      prUrl: run.prUrl ?? null,
      prState: run.prState ?? null,
      prHasConflicts: run.prHasConflicts ?? null,
      autoPromotedLane: run.promotionLane ?? null,
      blockedBy: openBlockers.get(task.taskId) ?? [],
      childTasks: childTasksByTask.get(task.taskId) ?? [],
      parentTask: parentTaskByTask.get(task.taskId) ?? null,
    });

    if (
      run.status === "Done" &&
      run.endedAt &&
      now.getTime() - run.endedAt.getTime() <= SEVEN_DAYS_MS
    ) {
      merged7d += 1;
    }
  }

  return {
    board: {
      columns,
      relationCandidates,
      usesProjectHostPlacement: Boolean(projectKeyRow?.autoPlacement || projectKeyRow?.pinnedHostId),
      totalTasks: taskRows.length,
      inProd: columns.InProduction.total,
      backlog: columns.Backlog.total,
      merged7d,
    },
    relatedProjectIds: [...relatedProjectIds],
  };
}
