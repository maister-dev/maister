import "server-only";

import type { SessionUser } from "@/lib/authz";
import type { RunStatus, TaskStatus } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";

import { and, eq, inArray } from "drizzle-orm";

import { conversationDefinitionRefusal } from "@/lib/agents/discussion-eligibility";
import { projectAgentDefinitionReader } from "@/lib/agents/effective";
import { getProjectAgentsView } from "@/lib/agents/project-links";
import { listMentionCandidateAgents } from "@/lib/agents/summonability";
import { getProjectRole, projectRolesForActions } from "@/lib/authz";
import { getDb } from "@/lib/db/client";
import { projectMembers, users } from "@/lib/db/schema";
import { isMaisterError } from "@/lib/errors";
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
import { canOfferTaskReturn } from "@/lib/tasks/return-eligibility";
import { activeTaskLaunches } from "@/lib/queries/task-launch-status";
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

async function taskPageAgents(
  db: Db,
  projectId: string,
): Promise<{ manualAgents: TaskManualAgentOption[]; discussionCandidates: string[] }> {
  const [view, readPin] = await Promise.all([
    getProjectAgentsView(projectId, db),
    projectAgentDefinitionReader(db, projectId),
  ]);
  const options = await Promise.all(view.attached.map(async (row) => {
    if (!row.enabled || !row.agent.enabled || row.agent.quarantinedAt != null) return null;
    const id = String(row.agent.id);

    try {
      const effective = await readPin(id);
      const { parsed } = effective;

      const option: TaskManualAgentOption = {
        id,
        name: parsed.name,
        flowRef: parsed.flow,
        kind: parsed.kind,
        workspace: parsed.workspace,
      };

      return {
        option,
        manual: parsed.triggers.includes("manual"),
        discussable: row.agent.kind === "code_delivery" && conversationDefinitionRefusal(effective) === null,
      };
    } catch (error) {
      // An unreadable pin remains manageable in project settings, but cannot launch.
      if (isMaisterError(error) && ["PRECONDITION", "CONFIG"].includes(error.code)) return null;
      throw error;
    }
  }));

  return {
    manualAgents: options.flatMap((row) => row?.manual ? [row.option] : []),
    discussionCandidates: options.flatMap((row) =>
      row?.discussable ? [row.option.id] : [],
    ),
  };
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
  const canReadRepoFiles = projectRolesForActions(["readRepoFiles"]).includes(
    role,
  );
  const clarificationUserIds = detail.task.clarifications.flatMap((row) =>
    [row.requesterUserId, row.recipientUserId].filter(
      (id): id is string => id !== null,
    ),
  );

  const [
    canReturn,
    reviewed,
    initiatives,
    participants,
    platformStatus,
    launchConfig,
    openBlocking,
    qualificationMap,
    mentionCandidatesRaw,
    { manualAgents, discussionCandidates },
    loadedGraph,
    activeLaunches,
  ] = await Promise.all([
    detail.latestFlowRun && detail.runs[0]
      ? canOfferTaskReturn(db, role, user.id, detail.latestFlowRun.id, detail.runs[0])
      : false,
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
    canAct
      ? taskPageAgents(db, detail.project.id)
      : { manualAgents: [], discussionCandidates: [] },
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
    activeTaskLaunches(db, [detail.task.id]),
  ]);
  const activeLaunchIntent = activeLaunches.get(detail.task.id) ?? null;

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
  // Admission distinguishes a completed predecessor from an InFlight task
  // which has never bound a Run, even when that predecessor is history only.
  const latestPrimaryStatus = detail.runs[0]
    ? { status: detail.runs[0].status as RunStatus }
    : null;

  const manualLaunchability = classifyManualTaskLaunchability(
    taskLaunchabilityInput,
    latestPrimaryStatus,
    { relationBlocked: detail.relationBlocked },
    { openBlocking },
  );
  const forceLaunchability = classifyForceRelaunchLaunchability(
    taskLaunchabilityInput,
    latestPrimaryStatus,
    { relationBlocked: detail.relationBlocked },
    { openBlocking },
  );

  // (ADR-151) Composer mention candidates — SUMMONABLE agents only.
  const mentionCandidates = mentionCandidatesRaw
    .filter((agent) => agent.summonable)
    .map((agent) => ({ id: agent.id, name: agent.name }));

  return {
    detail,
    canReturn,
    role,
    canAct,
    discussableAgentIds: canReadRepoFiles ? discussionCandidates : [],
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
    launchStatusInput: {
      awaitingReportAcceptance: detail.task.status === "InFlight" &&
        detail.latestFlowRun !== null && detail.runs[0]?.status === "Done" && detail.latestAgentReport?.obligation === "non_code_report",
      queuePaused: detail.task.queuePaused,
      assignedAgentLinkId: detail.task.assignedAgentLinkId ?? null,
      launchMode: detail.task.launchMode ?? null,
      launchArmedAt: detail.task.launchArmedAt ?? null,
      automaticArmState: detail.task.automaticArmState,
      routingStatus: qualification?.routingStatus,
      allowAgentAutoLaunch: detail.project.allowAgentAutoLaunch ?? false,
      linkTaskParticipation:
        detail.task.assignedAgent?.taskParticipation ?? null,
      qualificationFreshness: qualification?.freshness ?? null,
      activeIntentReason: activeLaunchIntent?.blockerReason ?? null,
      activeIntentState: activeLaunchIntent?.state ?? null,
      activeIntentBasis: activeLaunchIntent?.basisKind ?? null,
    },
  };
}
