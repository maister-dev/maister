import "server-only";

import {
  acceptedCorrectionSql,
  primaryAttemptOrder,
  primaryExecutionFilterSql,
} from "@/lib/tasks/primary-execution";
import { reportDeliveryStateSql, type ReportDeliveryState } from "./report-delivery";

import { automaticArmStateSql } from "@/lib/tasks/qualification-predicates";

import type { TriageFlagOrigin } from "@/lib/tasks/manual-launch-hold";
import type { ActorDTO } from "@/lib/social/actors";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type { TaskPriority } from "@/lib/tasks/criticality";
import type { RunTiming } from "@/lib/runs/run-timing";
import type { TaskSource } from "@/lib/tasks/external-source/model";
import type { ProjectAgentWorkRole } from "@/lib/agents/work-history-contract";

import { and, asc, desc, eq, ne, sql } from "drizzle-orm";
import pino from "pino";

import { requireProjectActionForUser } from "@/lib/authz";
import { completedAgentTaskSql } from "@/lib/agents/work-outcome-sources";
import { authorizedWorkRunIds, projectAgentParticipationSql } from "@/lib/agents/work-history-sources";
import { isMaisterError } from "@/lib/errors";
import { assertRunKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { librarianCommentSource } from "@/lib/social/comments";
import { getDb } from "@/lib/db/client";
import { loadRunTimings } from "@/lib/queries/run-timing";
import { loadTaskSources } from "@/lib/tasks/external-source/service";
import * as schemaModule from "@/lib/db/schema";
import {
  activeSessionCapabilityAgent,
  activeSessionRunnerId,
  activeSessionRunnerSnapshot,
} from "@/lib/runs/active-run-session";
import { readTaskFlowCosts } from "@/lib/queries/task-flow-costs";
import {
  computeBoundResultArtifactSetToken,
  computeRetainedResultDigest,
  extractRequiredResultArtifactRefs,
} from "@/lib/run-results/retained-result-digest";
import {
  snapshotDeliveryObligation,
  type DeliveryObligation,
} from "@/lib/runs/delivery-policy";
import { actorDTO, resolveActorLabels } from "@/lib/social/actors";
import {
  getOpenRelationBlockers,
  getTaskRelations,
  visibleRelationActivity,
  visibleRelationProject,
  type TaskRelationView,
} from "@/lib/social/relations";
import { resolveProjectTaskByNumber } from "@/lib/social/task-lookup";
import {
  getTaskClarificationProjection,
  type TaskClarificationHistory,
} from "@/lib/queries/task-clarifications";
import {
  evaluateAgentTaskResultEvidence,
  isNonCodeReportRunEvidence,
  ownsTaskTargetRevision,
  taskCompletionEvidence,
  type TaskCompletionNewestResult,
} from "@/lib/tasks/completion-evidence";
import { resolveAllowAgentAutoLaunch } from "@/lib/tasks/queue-settings";

// FIXME(any): dual drizzle-orm peer-dep variants (matches lib/services/tasks.ts).
const {
  agentProjectLinks,
  agents,
  artifactInstances,
  flows,
  runResults,
  runs,
  taskActivity,
  taskComments,
  taskSubscribers,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

const log = pino({
  name: "queries-task-detail",
  level: process.env.LOG_LEVEL ?? "info",
});

/** (ADR-151) One agent handle that resolved when the comment was written. */
export type TimelineMentionedAgent = {
  id: string;
  name: string;
  summonable: boolean;
};

export type TimelineItem =
  | {
      kind: "comment";
      id: string;
      body: string;
      actor: ActorDTO;
      via?: "librarian";
      createdAt: Date;
      mentionedAgents?: TimelineMentionedAgent[];
    }
  | {
      kind: "activity";
      id: string;
      eventKind: string;
      payload: Record<string, unknown>;
      actor: ActorDTO;
      createdAt: Date;
    };

function mentionedAgentsOf(
  payload: Record<string, unknown>,
): TimelineMentionedAgent[] | undefined {
  const raw = payload.mentionedAgents;

  if (!Array.isArray(raw) || raw.length === 0) return undefined;

  return raw.flatMap((entry) => {
    if (!entry || typeof entry !== "object") return [];
    const row = entry as Record<string, unknown>;

    return typeof row.id === "string"
      ? [
          {
            id: row.id,
            name: typeof row.name === "string" ? row.name : row.id,
            summonable: row.summonable === true,
          },
        ]
      : [];
  });
}

// Merge comments and activity ascending by (createdAt, id). `comment_added`
// activity rows are SKIPPED — the comment itself renders in their place; the
// duplicate row exists for the Log page and analytics, not the timeline.
// (ADR-151) Their payload still carries the write-time agent-mention truth, so
// it is lifted onto the comment before the row is dropped.
export function interleaveTimeline(
  comments: Array<{
    id: string;
    body: string;
    actor: ActorDTO;
    via?: "librarian";
    createdAt: Date;
  }>,
  activity: Array<{
    id: string;
    eventKind: string;
    payload: Record<string, unknown>;
    actor: ActorDTO;
    createdAt: Date;
  }>,
): TimelineItem[] {
  const mentionsByComment = new Map<string, TimelineMentionedAgent[]>();

  for (const row of activity) {
    if (row.eventKind !== "comment_added") continue;

    const commentId = row.payload.commentId;
    const mentioned = mentionedAgentsOf(row.payload);

    if (typeof commentId === "string" && mentioned) {
      mentionsByComment.set(commentId, mentioned);
    }
  }

  const items: TimelineItem[] = [
    ...comments.map((c) => {
      const mentioned = mentionsByComment.get(c.id);

      return {
        kind: "comment" as const,
        ...c,
        ...(mentioned ? { mentionedAgents: mentioned } : {}),
      };
    }),
    ...activity
      .filter((a) => a.eventKind !== "comment_added")
      .map((a) => ({ kind: "activity" as const, ...a })),
  ];

  return items.sort((a, b) => {
    const delta = a.createdAt.getTime() - b.createdAt.getTime();

    return delta !== 0 ? delta : a.id.localeCompare(b.id);
  });
}

export type TaskRunRow = {
  id: string;
  status: string;
  runKind?: "flow" | "agent";
  executionRole?: "primary" | "auxiliary" | null;
  completedTask?: boolean;
  primaryAttemptNumber?: number | null;
  predecessorRunId?: string | null;
  handoffKind?: "return_for_corrections" | "question_new_attempt" | null;
  feedbackCount?: number;
  agentName?: string | null;
  sourceAgentId?: string | null;
  flowRef: string | null;
  flowVersion: string | null;
  runnerModel: string | null;
  // D10: intended strategy (muted) vs what actually happened.
  delivery: TaskRunDelivery;
  // The attempt named by the latest task_completed activity.
  resolving: boolean;
  startedAt: Date | null;
  endedAt: Date | null;
  // ADR-208: Duration + Execution (with quality and breakdown).
  timing: RunTiming | null;
  tokenTotal: number | null;
};

export type TaskRunArtifact =
  | { kind: "report"; state: ReportDeliveryState }
  | { kind: "pr"; number: number | null; url: string; state: string | null }
  | { kind: "published"; branch: string }
  | { kind: "merged"; commit: string | null }
  | { kind: "none" };

export type TaskRunDelivery = {
  strategy: string | null;
  artifact: TaskRunArtifact;
};

export type TaskRunTotals = {
  runCount: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheCreationTokens: number;
  tokenTotal: number;
};

export type TaskRelationCandidate = {
  taskId: string;
  key: string;
  number: number;
  title: string;
  prompt: string;
  status: string;
};

export type TaskLatestAgentReport =
  | {
      runId: string;
      obligation: DeliveryObligation;
      outcome: "complete" | "partial" | "blocked" | null;
      summary: string;
      workSummary: string | null;
      limitations: string[];
      boundArtifactIds?: string[];
      verificationChecks?: Array<{
        name: string;
        status: string;
        source: "reported" | "observed";
      }>;
      revision: number;
      validity: string;
      resultSha256: string;
      targetRevision: number;
      artifactVersion: string | null;
      canAcceptNonCode: boolean;
      evidenceAuthorized: true;
    }
  | {
      runId: string;
      obligation: DeliveryObligation;
      outcome: null;
      summary: "";
      workSummary: null;
      limitations: [];
      boundArtifactIds?: undefined;
      verificationChecks?: undefined;
      revision: null;
      validity: null;
      resultSha256: "";
      targetRevision: number;
      artifactVersion: null;
      canAcceptNonCode: false;
      evidenceAuthorized: false;
    };

export type TaskDetailData = {
  project: {
    id: string;
    slug: string;
    name: string;
    taskKey: string;
    usesProjectHostPlacement: boolean;
    allowAgentAutoLaunch?: boolean;
  };
  task: {
    id: string;
    number: number;
    title: string;
    prompt: string;
    flowId: string | null;
    flowRef?: string | null;
    assignedAgentLinkId?: string | null;
    assignedAgent?: {
      linkId: string;
      agentId: string;
      name: string;
      taskParticipation?: "off" | "manual" | "automatic";
    } | null;
    targetRevision?: number;
    targetSource?: "explicit" | "triage" | null;
    qualificationInputRevision?: number;
    launchMode?: "auto" | "manual" | null;
    launchArmedAt?: Date | null;
    automaticArmState?: "stale" | "consumed" | "ready" | null;
    runnerId: string | null;
    baseBranch: string | null;
    targetBranch: string | null;
    promotionMode: "local_merge" | "pull_request" | null;
    executionPolicy: ExecutionPolicy | null;
    revision: number;
    status: string;
    // M34: the triager's verdict mark (nullable 'triaged').
    triageStatus: "triaged" | "flagged" | null;
    triageFlagOrigin?: TriageFlagOrigin | null;
    // ADR-121: first-class criticality priority + queue-pause + advisory triage
    // confidence (0..1, null when unscored).
    priority: TaskPriority;
    queuePaused: boolean;
    triageConfidence: number | null;
    clarifications: TaskClarificationHistory[];
    awaitingClarification: boolean;
    // ADR-206: structured external source binding, or null.
    source: TaskSource | null;
  };
  keyRef: string;
  // D10: run id from the latest task_completed activity; null when unknown.
  resolvingRunId: string | null;
  // ADR-207: a refused automatic completion for the newest flow Run.
  completionRefusal: { runId: string; reason: string } | null;
  relations: TaskRelationView[];
  relationCandidates: TaskRelationCandidate[];
  relationBlocked: boolean;
  openBlockers: Array<{ key: string; number: number }>;
  timeline: TimelineItem[];
  isFollowing: boolean;
  runs: TaskRunRow[];
  totals: TaskRunTotals;
  latestFlowRun: {
    id: string;
    runKind?: "flow" | "agent";
    hasDiff: boolean;
    status: string;
    currentStepId: string | null;
    completionReady: boolean;
  } | null;
  latestAgentReport: TaskLatestAgentReport | null;
};

function runnerModelLabel(row: {
  runnerId: string | null;
  capabilityAgent: string | null;
  runnerSnapshot: unknown | null;
}): string | null {
  const snapshot =
    row.runnerSnapshot !== null &&
    typeof row.runnerSnapshot === "object" &&
    !Array.isArray(row.runnerSnapshot)
      ? (row.runnerSnapshot as Record<string, unknown>)
      : {};
  const model = typeof snapshot.model === "string" ? snapshot.model : null;
  const runner = row.runnerId ?? row.capabilityAgent;

  if (runner && model) return `${runner} · ${model}`;
  if (runner) return runner;

  return model;
}

function runDelivery(row: {
  reportDeliveryState: ReportDeliveryState | null;
  promotionMode: string | null;
  promotionState: string | null;
  prUrl: string | null;
  prNumber: number | null;
  prState: string | null;
  publishedBranch: string | null;
  mergeCommitSha: string | null;
  deliveryPolicySnapshot: unknown | null;
}): TaskRunDelivery {
  if (row.reportDeliveryState) {
    return { strategy: null, artifact: { kind: "report", state: row.reportDeliveryState } };
  }
  const snapshot =
    row.deliveryPolicySnapshot !== null &&
    typeof row.deliveryPolicySnapshot === "object" &&
    !Array.isArray(row.deliveryPolicySnapshot)
      ? (row.deliveryPolicySnapshot as Record<string, unknown>)
      : null;
  const strategy =
    typeof snapshot?.strategy === "string"
      ? snapshot.strategy
      : row.promotionMode;
  const artifact: TaskRunArtifact = row.prUrl
    ? { kind: "pr", number: row.prNumber, url: row.prUrl, state: row.prState }
    : row.publishedBranch
      ? { kind: "published", branch: row.publishedBranch }
      : row.promotionState === "done" && strategy !== "publish_branch"
        ? { kind: "merged", commit: row.mergeCommitSha }
        : { kind: "none" };

  return { strategy, artifact };
}

function latestPayloadRunId(
  rows: Array<{ eventKind: string; payload: Record<string, unknown> }>,
  eventKind: string,
): { runId: string; payload: Record<string, unknown> } | null {
  const row = rows.filter((r) => r.eventKind === eventKind).at(-1);
  const runId = row?.payload?.runId;

  return row && typeof runId === "string"
    ? { runId, payload: row.payload }
    : null;
}

type TaskParticipant = {agentId:string;role:ProjectAgentWorkRole};

/** Non-primary participants never enter the task's primary Run list or totals. */
export async function readTaskAgentParticipants(input:{
  userId:string;projectId:string;taskId:string;
}):Promise<TaskParticipant[]>{
  const {userId,projectId,taskId}=input;

  return getDb().transaction(async tx=>{
    try {
      await requireProjectActionForUser(userId,projectId,"readRepoFiles",tx);
    } catch(error) {
      if(isMaisterError(error)&&error.code==="UNAUTHORIZED") return [];
      throw error;
    }
    const {rows}=await tx.execute<TaskParticipant & {id:string}>(sql`
      SELECT DISTINCT r.id, participation.agent_id AS "agentId", participation.role
      FROM runs r ${projectAgentParticipationSql({projectId})}
      WHERE r.project_id=${projectId} AND participation.task_id=${taskId} AND participation.role<>'primary'
      ORDER BY "agentId", participation.role, r.id LIMIT 500`);
    const allowed=await authorizedWorkRunIds(tx,userId,rows.map(r=>r.id));
    const participants=new Map<string,TaskParticipant>();
    for(const {id,agentId,role} of rows){
      if(allowed.has(id))participants.set(JSON.stringify([agentId,role]),{agentId,role});
    }
    return [...participants.values()];
  });
}

export async function getTaskDetail(
  slug: string,
  number: number,
  userId: string,
): Promise<TaskDetailData | null> {
  const db = getDb();
  const resolved = await resolveProjectTaskByNumber(slug, number);

  if (!resolved) return null;

  const taskId = resolved.task.id;
  const taskExtras = await taskExtrasOf(db, taskId);
  const clarificationContext = await getTaskClarificationProjection(
    db,
    taskId,
    taskExtras.prompt,
  );

  const [projectRow] = (await db
    .select({
      name: schemaModule.projects.name,
      autoPlacement: schemaModule.projects.executionHostAutoPlacement,
      pinnedHostId: schemaModule.projects.defaultExecutionHostId,
      taskQueueSettings: schemaModule.projects.taskQueueSettings,
    })
    .from(schemaModule.projects)
    .where(eq(schemaModule.projects.id, resolved.project.id))) as Array<{
    name: string;
    autoPlacement: boolean;
    pinnedHostId: string | null;
    taskQueueSettings: unknown;
  }>;

  const commentRows = (await db
    .select()
    .from(taskComments)
    .where(eq(taskComments.taskId, taskId))
    .orderBy(taskComments.createdAt, taskComments.id)) as Array<{
    id: string;
    body: string;
    actorType: string;
    actorId: string | null;
    viaOperationId: string | null;
    createdAt: Date;
  }>;
  const visible = visibleRelationProject(resolved.project.id, userId);
  const activityRows = (await db
    .select({
      id: taskActivity.id,
      eventKind: taskActivity.eventKind,
      payload: taskActivity.payload,
      actorType: taskActivity.actorType,
      actorId: taskActivity.actorId,
      createdAt: taskActivity.createdAt,
    })
    .from(taskActivity)
    .where(and(
      eq(taskActivity.taskId, taskId),
      visibleRelationActivity(visible),
    ))
    .orderBy(taskActivity.createdAt, taskActivity.id)) as Array<{
    id: string;
    eventKind: string;
    payload: Record<string, unknown>;
    actorType: string;
    actorId: string | null;
    createdAt: Date;
  }>;

  const labels = await resolveActorLabels([...commentRows, ...activityRows]);

  const timeline = interleaveTimeline(
    commentRows.map((c) => ({
      id: c.id,
      body: c.body,
      actor: actorDTO(c, labels),
      ...librarianCommentSource(c.viaOperationId),
      createdAt: c.createdAt,
    })),
    activityRows.map((a) => ({
      id: a.id,
      eventKind: a.eventKind,
      payload: a.payload,
      actor: actorDTO(a, labels),
      createdAt: a.createdAt,
    })),
  );

  const relations = await getTaskRelations(taskId, db, visible);
  const relationCandidates = await relationCandidatesOf(
    db,
    resolved.project.id,
    taskId,
    resolved.project.taskKey,
  );
  const blockers = await getOpenRelationBlockers([taskId], db, visible);

  const following = (await db
    .select({ id: taskSubscribers.id })
    .from(taskSubscribers)
    .where(
      and(
        eq(taskSubscribers.taskId, taskId),
        eq(taskSubscribers.subscriberType, "user"),
        eq(taskSubscribers.subscriberId, userId),
      ),
    )) as Array<{ id: string }>;

  const latestWorkspace = db
    .select({
      id: workspaces.id,
      removedAt: workspaces.removedAt,
      promotionMode: workspaces.promotionMode,
      promotionState: workspaces.promotionState,
      prState: workspaces.prState,
      prUrl: workspaces.prUrl,
      prNumber: workspaces.prNumber,
      publishedBranch: workspaces.publishedBranch,
    })
    .from(workspaces)
    .where(eq(workspaces.runId, runs.id))
    .orderBy(desc(workspaces.createdAt), asc(workspaces.id))
    .limit(1)
    .as("latest_workspace");

  const runRows = (await db
    .select({
      id: runs.id,
      status: runs.status,
      runKind: runs.runKind,
      agentWorkspace: runs.agentWorkspace,
      executionRole: runs.executionRole,
      completedTask: completedAgentTaskSql(runs.id),
      primaryAttemptNumber: runs.primaryAttemptNumber,
      agentId: runs.agentId,
      sourceAgentId: runs.sourceAgentId,
      agentName: sql<string | null>`coalesce(${runs.agentActivitySnapshot}->>'displayName', ${agents.name})`,
      resultContract: runs.resultContract,
      executionWitness: runs.executionWitness,
      supersededByCorrection: acceptedCorrectionSql(),
      hasDiff: sql<boolean>`${latestWorkspace.id} IS NOT NULL AND ${latestWorkspace.removedAt} IS NULL`,
      flowRef: flows.flowRefId,
      flowVersion: runs.flowVersion,
      runnerId: activeSessionRunnerId(runs.id),
      capabilityAgent: activeSessionCapabilityAgent(runs.id),
      runnerSnapshot: activeSessionRunnerSnapshot(runs.id),
      promotionMode: latestWorkspace.promotionMode,
      promotionState: latestWorkspace.promotionState,
      prState: latestWorkspace.prState,
      prUrl: latestWorkspace.prUrl,
      prNumber: latestWorkspace.prNumber,
      publishedBranch: latestWorkspace.publishedBranch,
      mergeCommitSha: runs.mergeCommitSha,
      deliveryPolicySnapshot: runs.deliveryPolicySnapshot,
      reportDeliveryState: reportDeliveryStateSql(),
      startedAt: runs.startedAt,
      endedAt: runs.endedAt,
      currentStepId: runs.currentStepId,
    })
    .from(runs)
    .leftJoin(flows, eq(flows.id, runs.flowId))
    .leftJoin(agents, eq(agents.id, runs.agentId))
    .leftJoinLateral(latestWorkspace, sql`true`)
    .where(
      and(
        eq(runs.taskId, taskId),
        primaryExecutionFilterSql(),
      ),
    )
    .orderBy(
      ...primaryAttemptOrder,
    )
    .limit(10)) as Array<{
    id: string;
    status: string;
    runKind: string;
    agentWorkspace: string | null;
    executionRole: "primary" | "auxiliary" | null;
    completedTask: boolean;
    primaryAttemptNumber: number | null;
    agentId: string | null;
    sourceAgentId: string | null;
    agentName: string | null;
    resultContract: { kind?: string; sha256?: string } | null;
    supersededByCorrection: boolean;
    hasDiff: boolean;
    executionWitness: {
      targetRevision: number;
      predecessorRunId?: string | null;
      predecessorHandoff?: {
        kind?: string;
        predecessorRunId?: string;
        feedbackIds?: string[];
      } | null;
    } | null;
    flowRef: string | null;
    flowVersion: string | null;
    runnerId: string | null;
    capabilityAgent: string | null;
    runnerSnapshot: unknown | null;
    promotionMode: string | null;
    promotionState: string | null;
    prState: string | null;
    prUrl: string | null;
    prNumber: number | null;
    publishedBranch: string | null;
    mergeCommitSha: string | null;
    deliveryPolicySnapshot: unknown | null;
    reportDeliveryState: ReportDeliveryState | null;
    startedAt: Date | null;
    endedAt: Date | null;
    currentStepId: string | null;
  }>;

  const visibleRunIds = runRows.map((row) => row.id);
  const [timings, sources, { totals, visibleTokens }] = await Promise.all([
    loadRunTimings(db, visibleRunIds),
    loadTaskSources(db, [taskId]),
    readTaskFlowCosts(taskId, visibleRunIds),
  ]);
  const resolvingRunId =
    resolved.task.status === "Done"
      ? latestPayloadRunId(activityRows, "task_completed")?.runId ?? null
      : null;
  const refusal = latestPayloadRunId(
    activityRows,
    "delivery_completion_not_applied",
  );
  // Keep the predecessor in history while retiring its report and actions.
  // Cancellation before the correction binds cannot restore the old result.
  const latest = runRows[0]?.supersededByCorrection ? null : runRows[0] ?? null;
  const ownsTarget = latest != null && ownsTaskTargetRevision(latest, taskExtras.targetRevision);
  let latestNewestResult: TaskCompletionNewestResult | null = null;
  let latestAgentReport: TaskLatestAgentReport | null = null;
  let latestAgentEvidenceAuthorized = true;

  if (latest?.resultContract?.kind === "agent_task") {
    latestAgentEvidenceAuthorized = false;
    const [resultRow] = (await db
      .select({
        revision: runResults.revision,
        validity: runResults.validity,
        schemaSha256: runResults.schemaSha256,
        value: runResults.value,
      })
      .from(runResults)
      .where(eq(runResults.runId, latest.id))
      .orderBy(desc(runResults.revision))
      .limit(1)) as TaskCompletionNewestResult[];

    latestNewestResult = resultRow ?? null;

    if (latestNewestResult) {
      const obligation = snapshotDeliveryObligation(
        latest.deliveryPolicySnapshot,
      );
      const isNonCode = isNonCodeReportRunEvidence(latest);
      let evidenceAuthorized = false;

      if (userId) {
        try {
          await requireProjectActionForUser(
            userId,
            resolved.project.id,
            "readRepoFiles",
            db,
          );
          await assertRunKnowledgeDisclosure(
            db,
            { kind: "user", userId },
            latest.id,
          );
          evidenceAuthorized = true;
        } catch {
          evidenceAuthorized = false;
        }
      }

      latestAgentEvidenceAuthorized = evidenceAuthorized;

      const rawValue =
        latestNewestResult.value &&
        typeof latestNewestResult.value === "object" &&
        !Array.isArray(latestNewestResult.value)
          ? (latestNewestResult.value as Record<string, unknown>)
          : null;
      const rawOutcome = rawValue?.outcome;
      const outcome =
        rawOutcome === "complete" ||
        rawOutcome === "partial" ||
        rawOutcome === "blocked"
          ? rawOutcome
          : null;
      const workObj =
        rawValue?.work &&
        typeof rawValue.work === "object" &&
        !Array.isArray(rawValue.work)
          ? (rawValue.work as Record<string, unknown>)
          : null;
      const limitations = Array.isArray(rawValue?.limitations)
        ? rawValue.limitations.filter(
            (entry): entry is string => typeof entry === "string",
          )
        : [];

      let artifactVersion: string | null = null;
      let boundArtifactsValid = true;
      let boundArtifactIds: string[] = [];

      if (evidenceAuthorized && isNonCode) {
        const runArtifacts = (await db
          .select({
            id: artifactInstances.id,
            kind: artifactInstances.kind,
            validity: artifactInstances.validity,
            hash: artifactInstances.hash,
            locator: artifactInstances.locator,
          })
          .from(artifactInstances)
          .where(eq(artifactInstances.runId, latest.id))) as Array<{
          id: string;
          kind: string;
          validity: string;
          hash: string | null;
          locator: unknown;
        }>;
        const requiredRefs = extractRequiredResultArtifactRefs(
          latestNewestResult.value,
        );
        const bound = computeBoundResultArtifactSetToken(
          requiredRefs,
          runArtifacts,
        );

        boundArtifactsValid = bound.ok;
        if (bound.ok) {
          artifactVersion = bound.token;
          boundArtifactIds =
            requiredRefs.length > 0
              ? requiredRefs.map((ref) => ref.artifactId)
              : runArtifacts
                  .filter(
                    (a) => a.kind === "report" && a.validity === "current",
                  )
                  .map((a) => a.id);
        }
      }

      const rawVerification =
        rawValue?.verification &&
        typeof rawValue.verification === "object" &&
        !Array.isArray(rawValue.verification)
          ? (rawValue.verification as Record<string, unknown>)
          : null;
      const verificationChecks: Array<{ name: string; status: string; source: "reported" | "observed" }> =
        evidenceAuthorized && rawVerification
          ? (["observed", "reported"] as const).flatMap((source) => {
              const checks = rawVerification[`${source}Checks`];

              if (!Array.isArray(checks)) return [];

              return checks.flatMap((entry: unknown) => {
                if (!entry || typeof entry !== "object") return [];
                const item = entry as Record<string, unknown>;
                const name = source === "observed" ? item.verificationId : item.name;

                // The retained artifact proves its identity. The submitted verdict is agent-authored.
                const status = source === "reported" && typeof item.status === "string"
                  ? item.status
                  : "recorded";

                return typeof name === "string" ? [{ name, status, source }] : [];
              });
            })
          : [];

      const resultValidComplete = evaluateAgentTaskResultEvidence({
        id: latest.id,
        resultContract: latest.resultContract,
        newestResult: latestNewestResult,
      }).ok;
      const canAcceptNonCode =
        ownsTarget &&
        evidenceAuthorized &&
        isNonCode &&
        latest.status === "Done" &&
        resultValidComplete &&
        boundArtifactsValid;

      latestAgentReport = evidenceAuthorized
        ? {
            runId: latest.id,
            obligation,
            outcome,
            summary:
              typeof rawValue?.summary === "string" ? rawValue.summary : "",
            workSummary:
              typeof workObj?.summary === "string" ? workObj.summary : null,
            limitations,
            ...(boundArtifactIds.length > 0 ? { boundArtifactIds } : {}),
            ...(verificationChecks.length > 0 ? { verificationChecks } : {}),
            revision: latestNewestResult.revision,
            validity: latestNewestResult.validity,
            resultSha256: computeRetainedResultDigest({
              runId: latest.id,
              revision: latestNewestResult.revision,
              schemaSha256: latestNewestResult.schemaSha256,
              value: latestNewestResult.value,
            }),
            targetRevision: taskExtras.targetRevision,
            artifactVersion,
            canAcceptNonCode,
            evidenceAuthorized: true,
          }
        : {
            runId: latest.id,
            obligation,
            outcome: null,
            summary: "",
            workSummary: null,
            limitations: [],
            revision: null,
            validity: null,
            resultSha256: "",
            targetRevision: taskExtras.targetRevision,
            artifactVersion: null,
            canAcceptNonCode: false,
            evidenceAuthorized: false,
          };

      log.debug(
        {
          taskId,
          runId: latest.id,
          obligation,
          evidenceAuthorized,
          canAcceptNonCode,
          revision: evidenceAuthorized ? latestNewestResult.revision : null,
        },
        "task detail evidence projection",
      );
    }
  }

  log.debug(
    {
      taskId,
      primaryRunCount: runRows.length,
      hasAssignedAgent: Boolean(taskExtras.assignedAgentLinkId),
    },
    "task detail projected",
  );

  return {
    project: {
      id: resolved.project.id,
      slug: resolved.project.slug,
      name: projectRow?.name ?? resolved.project.slug,
      taskKey: resolved.project.taskKey,
      usesProjectHostPlacement: Boolean(projectRow?.autoPlacement || projectRow?.pinnedHostId),
      allowAgentAutoLaunch: resolveAllowAgentAutoLaunch({
        taskQueueSettings: (projectRow?.taskQueueSettings as never) ?? null,
      }),
    },
    task: {
      id: taskId,
      number: resolved.task.number,
      title: resolved.task.title,
      ...taskExtras,
      clarifications: clarificationContext.history,
      awaitingClarification: clarificationContext.awaitingClarification,
      status: resolved.task.status,
      source: sources.get(taskId) ?? null,
    },
    keyRef: `${resolved.project.taskKey}-${resolved.task.number}`,
    resolvingRunId,
    completionRefusal:
      refusal && refusal.runId === latest?.id
        ? { runId: refusal.runId, reason: String(refusal.payload.reason) }
        : null,
    relations,
    relationCandidates,
    relationBlocked: blockers.has(taskId),
    openBlockers: blockers.get(taskId) ?? [],
    timeline,
    isFollowing: following.length > 0,
    totals,
    runs: runRows.map(({ currentStepId: _omit, executionWitness, ...row }) => {
      const handoff = executionWitness?.predecessorHandoff ?? null;
      const predecessorRunId =
        handoff?.predecessorRunId ?? executionWitness?.predecessorRunId ?? null;
      const handoffKind =
        handoff?.kind === "return_for_corrections" ||
        handoff?.kind === "question_new_attempt"
          ? handoff.kind
          : null;

      return {
        id: row.id,
        status: row.status,
        runKind: row.runKind === "agent" ? "agent" : "flow",
        executionRole: row.executionRole,
        completedTask: row.completedTask,
        primaryAttemptNumber: row.primaryAttemptNumber,
        ...(predecessorRunId ? { predecessorRunId } : {}),
        ...(handoffKind ? { handoffKind } : {}),
        ...(Array.isArray(handoff?.feedbackIds)
          ? { feedbackCount: handoff.feedbackIds.length }
          : {}),
        agentName: row.agentName ?? row.agentId,
        sourceAgentId: row.sourceAgentId,
        flowRef: row.flowRef,
        flowVersion: row.flowVersion,
        runnerModel: runnerModelLabel(row),
        delivery: runDelivery(row),
        resolving: row.id === resolvingRunId,
        startedAt: row.startedAt,
        endedAt: row.endedAt,
        timing: timings.get(row.id) ?? null,
        tokenTotal: visibleTokens.get(row.id) ?? null,
      };
    }),
    latestFlowRun: latest
      ? {
          id: latest.id,
          runKind: latest.runKind === "agent" ? "agent" : "flow",
          hasDiff: latest.hasDiff && (latest.runKind === "flow" || latest.agentWorkspace === "worktree"),
          status: latest.status,
          currentStepId: latest.currentStepId,
          completionReady:
            ownsTarget &&
            latestAgentEvidenceAuthorized &&
            (taskCompletionEvidence({
              ...latest,
              newestResult: latestAgentEvidenceAuthorized
                ? latestNewestResult
                : null,
            }).ok ||
              Boolean(latestAgentReport?.canAcceptNonCode)),
        }
      : null,
    latestAgentReport,
  };
}

async function relationCandidatesOf(
  db: { select: any },
  projectId: string,
  currentTaskId: string,
  taskKey: string,
): Promise<TaskRelationCandidate[]> {
  const rows = (await db
    .select({
      taskId: schemaModule.tasks.id,
      number: schemaModule.tasks.number,
      title: schemaModule.tasks.title,
      prompt: schemaModule.tasks.prompt,
      status: schemaModule.tasks.status,
      createdAt: schemaModule.tasks.createdAt,
    })
    .from(schemaModule.tasks)
    .where(
      and(
        eq(schemaModule.tasks.projectId, projectId),
        ne(schemaModule.tasks.id, currentTaskId),
      ),
    )
    .orderBy(desc(schemaModule.tasks.createdAt))
    .limit(200)) as Array<{
    taskId: string;
    number: number;
    title: string;
    prompt: string;
    status: string;
  }>;

  return rows.map((row) => ({
    taskId: row.taskId,
    key: taskKey,
    number: row.number,
    title: row.title,
    prompt: row.prompt,
    status: row.status,
  }));
}

async function taskExtrasOf(
  db: { select: any },
  taskId: string,
): Promise<{
  prompt: string;
  flowId: string | null;
  flowRef: string | null;
  assignedAgentLinkId: string | null;
  assignedAgent: {
    linkId: string;
    agentId: string;
    name: string;
    taskParticipation?: "off" | "manual" | "automatic";
  } | null;
  targetRevision: number;
  targetSource: "explicit" | "triage" | null;
  qualificationInputRevision: number;
  launchMode: "auto" | "manual" | null;
  launchArmedAt: Date | null;
  automaticArmState: "stale" | "consumed" | "ready" | null;
  runnerId: string | null;
  baseBranch: string | null;
  targetBranch: string | null;
  promotionMode: "local_merge" | "pull_request" | null;
  executionPolicy: ExecutionPolicy | null;
  revision: number;
  triageStatus: "triaged" | "flagged" | null;
  triageFlagOrigin?: TriageFlagOrigin | null;
  priority: TaskPriority;
  queuePaused: boolean;
  triageConfidence: number | null;
}> {
  const rows = (await db
    .select({
      prompt: schemaModule.tasks.prompt,
      flowId: schemaModule.tasks.flowId,
      flowRef: flows.flowRefId,
      assignedAgentLinkId: schemaModule.tasks.assignedAgentLinkId,
      assignedAgentId: agentProjectLinks.agentId,
      assignedAgentName: agents.name,
      assignedAgentParticipation: agentProjectLinks.taskParticipation,
      targetRevision: schemaModule.tasks.targetRevision,
      targetSource: schemaModule.tasks.targetSource,
      qualificationInputRevision: schemaModule.tasks.qualificationInputRevision,
      launchMode: schemaModule.tasks.launchMode,
      launchArmedAt: schemaModule.tasks.launchArmedAt,
      automaticArmState: automaticArmStateSql(),
      runnerId: schemaModule.tasks.runnerId,
      baseBranch: schemaModule.tasks.baseBranch,
      targetBranch: schemaModule.tasks.targetBranch,
      promotionMode: schemaModule.tasks.promotionMode,
      executionPolicy: schemaModule.tasks.executionPolicy,
      revision: schemaModule.tasks.revision,
      triageStatus: schemaModule.tasks.triageStatus,
      triageFlagOrigin: schemaModule.tasks.triageFlagOrigin,
      priority: schemaModule.tasks.priority,
      queuePaused: schemaModule.tasks.queuePaused,
      triageConfidence: schemaModule.tasks.triageConfidence,
    })
    .from(schemaModule.tasks)
    .leftJoin(flows, eq(flows.id, schemaModule.tasks.flowId))
    .leftJoin(
      agentProjectLinks,
      eq(agentProjectLinks.id, schemaModule.tasks.assignedAgentLinkId),
    )
    .leftJoin(agents, eq(agents.id, agentProjectLinks.agentId))
    .where(eq(schemaModule.tasks.id, taskId))) as Array<{
    prompt: string;
    flowId: string | null;
    flowRef: string | null;
    assignedAgentLinkId: string | null;
    assignedAgentId: string | null;
    assignedAgentName: string | null;
    assignedAgentParticipation: "off" | "manual" | "automatic" | null;
    targetRevision: number;
    targetSource: "explicit" | "triage" | null;
    qualificationInputRevision: number;
    launchMode: "auto" | "manual" | null;
    launchArmedAt: Date | null;
    automaticArmState: "stale" | "consumed" | "ready" | null;
    runnerId: string | null;
    baseBranch: string | null;
    targetBranch: string | null;
    promotionMode: "local_merge" | "pull_request" | null;
    executionPolicy: ExecutionPolicy | null;
    revision: number;
    triageStatus: "triaged" | "flagged" | null;
    triageFlagOrigin?: TriageFlagOrigin | null;
    priority: TaskPriority | null;
    queuePaused: boolean | null;
    triageConfidence: string | null;
  }>;

  const confidenceRaw = rows[0]?.triageConfidence ?? null;
  const confidence =
    confidenceRaw == null ? null : Number.parseFloat(confidenceRaw);
  const assignedAgentLinkId = rows[0]?.assignedAgentLinkId ?? null;
  const assignedAgent =
    assignedAgentLinkId && rows[0]?.assignedAgentId
      ? {
          linkId: assignedAgentLinkId,
          agentId: rows[0].assignedAgentId,
          name: rows[0].assignedAgentName ?? rows[0].assignedAgentId,
          ...(rows[0].assignedAgentParticipation
            ? { taskParticipation: rows[0].assignedAgentParticipation }
            : {}),
        }
      : null;

  return {
    prompt: rows[0]?.prompt ?? "",
    flowId: rows[0]?.flowId ?? null,
    flowRef: rows[0]?.flowRef ?? null,
    assignedAgentLinkId,
    assignedAgent,
    targetRevision: rows[0]?.targetRevision ?? 0,
    targetSource: rows[0]?.targetSource ?? null,
    qualificationInputRevision: rows[0]?.qualificationInputRevision ?? 1,
    launchMode: rows[0]?.launchMode ?? null,
    launchArmedAt: rows[0]?.launchArmedAt ?? null,
    automaticArmState: rows[0]?.automaticArmState ?? null,
    runnerId: rows[0]?.runnerId ?? null,
    baseBranch: rows[0]?.baseBranch ?? null,
    targetBranch: rows[0]?.targetBranch ?? null,
    promotionMode: rows[0]?.promotionMode ?? null,
    executionPolicy: rows[0]?.executionPolicy ?? null,
    revision: rows[0]?.revision ?? 0,
    triageStatus: rows[0]?.triageStatus ?? null,
    triageFlagOrigin: rows[0]?.triageFlagOrigin ?? null,
    priority: rows[0]?.priority ?? "normal",
    queuePaused: rows[0]?.queuePaused ?? false,
    triageConfidence:
      confidence != null && Number.isFinite(confidence) ? confidence : null,
  };
}
