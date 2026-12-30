import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { RunStatus, TaskStatus } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, desc, eq, inArray, isNull, sql } from "drizzle-orm";

import { getProjectAgentsView } from "@/lib/agents/project-links";
import { listMentionCandidateAgents } from "@/lib/agents/summonability";
import { getProjectRole } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projectMembers, taskLaunchIntents, users } from "@/lib/db/schema";
import { getPlatformStatus } from "@/lib/execution-host/platform-status";
import { compileManifest } from "@/lib/flows/graph/compile";
import { buildFlowNodeTooltipsFromManifest } from "@/lib/flows/graph/node-tooltips";
import { presentationLayout } from "@/lib/flows/graph/presentation-layout";
import { readProductTaskMaterials } from "@/lib/product-workspace/task-material";
import { buildGraphTopology } from "@/lib/queries/flow-graph-view";
import { loadRunManifest } from "@/lib/queries/run-manifest";
import { getRunNodeStatuses } from "@/lib/queries/run-node-status";
import { getTaskDetail } from "@/lib/queries/task-detail";
import {
  classifyForceRelaunchLaunchability,
  classifyManualTaskLaunchability,
} from "@/lib/runs/launchability";
import { resolveTaskLaunchConfig } from "@/lib/runs/task-launch-config";
import {
  ATTACHMENT_CAPACITY_WAIT_REASON,
  intentAttachmentCapacityAvailableSql,
} from "@/lib/scheduler/attachment-capacity";
import { listTaskSpaceInitiatives } from "@/lib/spaces/initiatives";
import { countOpenBlockingClarifications } from "@/lib/tasks/clarification-gate";
import {
  getTaskQualificationSummaries,
  readTaskQualificationExecutionContext,
} from "@/lib/tasks/qualification-queries";

export type TaskClarificationParticipants = {
  nameById: Record<string, string>;
  recipientEligibleById: Record<string, boolean>;
};

export type TaskManualAgentOption = {
  id: string;
  name: string;
  flowRef: string | null;
  kind: "operational" | "code_delivery";
  workspace: "none" | "repo_read" | "worktree";
};

export async function loadTaskClarificationParticipants(
  projectId: string,
  userIds: ReadonlyArray<string>,
  db: Db = getDb(),
): Promise<TaskClarificationParticipants> {
  const uniqueIds = [...new Set(userIds)];

  if (uniqueIds.length === 0) {
    return { nameById: {}, recipientEligibleById: {} };
  }

  const clarificationPeople = await db
    .select({
      id: users.id,
      name: users.name,
      email: users.email,
      globalRole: users.role,
      accountStatus: users.accountStatus,
      projectRole: projectMembers.role,
    })
    .from(users)
    .leftJoin(
      projectMembers,
      and(
        eq(projectMembers.userId, users.id),
        eq(projectMembers.projectId, projectId),
      ),
    )
    .where(inArray(users.id, uniqueIds));

  const nameById = Object.fromEntries(
    clarificationPeople.map((person) => [
      person.id,
      person.name ?? person.email,
    ]),
  );
  const recipientEligibleById = Object.fromEntries(
    clarificationPeople.map((person) => [
      person.id,
      person.accountStatus === "active" &&
        (person.globalRole === "admin" ||
          person.projectRole === "member" ||
          person.projectRole === "admin" ||
          person.projectRole === "owner"),
    ]),
  );

  return { nameById, recipientEligibleById };
}

export async function loadTaskDetailPageData(
  slug: string,
  taskNumber: number,
  user: SessionUser,
  db: Db = getDb(),
) {
  const detail = await getTaskDetail(slug, taskNumber, user.id);

  if (!detail) return null;

  const role =
    user.role === "admin"
      ? "owner"
      : await getProjectRole(user.id, detail.project.id);

  // Hide existence from non-members (mirrors the project board page).
  if (!role) return null;

  const canAct = role === "owner" || role === "admin" || role === "member";
  const clarificationUserIds = detail.task.clarifications.flatMap((row) =>
    [row.requesterUserId, row.recipientUserId].filter(
      (id): id is string => id !== null,
    ),
  );

  const [
    reviewed,
    initiatives,
    participants,
    platformStatus,
    launchConfig,
    openBlocking,
    qualificationMap,
    mentionCandidatesRaw,
    projectAgentsView,
    loadedGraph,
    activeLaunchIntentRows,
  ] = await Promise.all([
    readProductTaskMaterials(detail.task.id, detail.project.id, user.id),
    listTaskSpaceInitiatives(db, user, detail.task.id),
    loadTaskClarificationParticipants(
      detail.project.id,
      clarificationUserIds,
      db,
    ),
    getPlatformStatus(),
    resolveTaskLaunchConfig(detail.task.id),
    countOpenBlockingClarifications(detail.task.id),
    getTaskQualificationSummaries(db, [detail.task.id]),
    canAct ? listMentionCandidateAgents(undefined, detail.project.id) : [],
    canAct ? getProjectAgentsView(detail.project.id, db) : null,
    detail.latestFlowRun && detail.latestFlowRun.runKind !== "agent"
      ? loadRunManifest(detail.latestFlowRun.id).then(async (loaded) => {
          if (!loaded?.compatible || !detail.latestFlowRun) return null;
          const statuses = await getRunNodeStatuses(detail.latestFlowRun.id);

          return {
            runId: detail.latestFlowRun.id,
            topology: buildGraphTopology(compileManifest(loaded.manifest)),
            layout: presentationLayout(loaded.manifest),
            statuses,
            nodeTooltips: buildFlowNodeTooltipsFromManifest(loaded.manifest),
            currentStepId: detail.latestFlowRun.currentStepId,
            runStatus: detail.latestFlowRun.status,
          };
        })
      : Promise.resolve(null),
    db
      .select({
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
          eq(taskLaunchIntents.taskId, detail.task.id),
          isNull(taskLaunchIntents.dispatchCommittedAt),
          inArray(taskLaunchIntents.state, [
            "queued",
            "preparing",
            "run_bound",
            "held",
          ]),
        ),
      )
      .orderBy(desc(taskLaunchIntents.acceptedAt), desc(taskLaunchIntents.id))
      .limit(1),
  ]);
  const activeLaunchIntent = activeLaunchIntentRows[0]
    ? {
        state: activeLaunchIntentRows[0].state as
          | "queued"
          | "preparing"
          | "run_bound"
          | "held",
        basisKind:
          activeLaunchIntentRows[0].basisKind === "manual" ||
          activeLaunchIntentRows[0].basisKind === "automatic" ||
          activeLaunchIntentRows[0].basisKind === "execution_child"
            ? (activeLaunchIntentRows[0].basisKind as
                | "manual"
                | "automatic"
                | "execution_child")
            : null,
        blockerReason: activeLaunchIntentRows[0].blockerReason,
      }
    : null;

  const qualification = qualificationMap.get(detail.task.id);
  const qualificationExecutionContext =
    qualification && canAct
      ? await readTaskQualificationExecutionContext(
          db,
          detail.project.id,
          detail.task.id,
          qualification,
        )
      : null;

  const taskLaunchabilityInput = {
    status: detail.task.status as TaskStatus,
    triageStatus: detail.task.triageStatus,
    triageFlagOrigin: detail.task.triageFlagOrigin,
    queuePaused: detail.task.queuePaused,
  };
  const latestFlowStatus = detail.latestFlowRun
    ? { status: detail.latestFlowRun.status as RunStatus }
    : null;

  const manualLaunchability = classifyManualTaskLaunchability(
    taskLaunchabilityInput,
    latestFlowStatus,
    { relationBlocked: detail.relationBlocked },
    { openBlocking },
  );
  const forceLaunchability = classifyForceRelaunchLaunchability(
    taskLaunchabilityInput,
    latestFlowStatus,
    { relationBlocked: detail.relationBlocked },
    { openBlocking },
  );

  // (ADR-151) Composer mention candidates — SUMMONABLE agents only.
  const mentionCandidates = mentionCandidatesRaw
    .filter((agent) => agent.summonable)
    .map((agent) => ({ id: agent.id, name: agent.name }));

  // M34: attached agents with the `manual` trigger — "Run agent" candidates.
  const manualAgents: TaskManualAgentOption[] = projectAgentsView
    ? projectAgentsView.attached
        .filter(
          (row) =>
            row.enabled &&
            Boolean(row.agent.enabled) &&
            row.agent.quarantinedAt == null &&
            Array.isArray(row.agent.triggers) &&
            row.agent.triggers.includes("manual"),
        )
        .map((row) => ({
          id: String(row.agent.id),
          name: String(row.agent.name),
          flowRef:
            typeof row.agent.flowRef === "string" ? row.agent.flowRef : null,
          kind:
            row.agent.kind === "operational" ? "operational" : "code_delivery",
          workspace:
            row.agent.workspace === "none" ||
            row.agent.workspace === "repo_read" ||
            row.agent.workspace === "worktree"
              ? row.agent.workspace
              : "worktree",
        }))
    : [];

  return {
    detail,
    role,
    canAct,
    reviewed,
    initiatives,
    nameById: participants.nameById,
    recipientEligibleById: participants.recipientEligibleById,
    platformStatus,
    launchConfig,
    manualLaunchability,
    forceLaunchability,
    qualification,
    qualificationExecutionContext,
    mentionCandidates,
    manualAgents,
    graph: loadedGraph,
    activeLaunchIntent,
  };
}
