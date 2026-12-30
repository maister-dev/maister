import "server-only";

import type { TaskAgentFiles } from "./launch-agent-files";
import type { Db } from "@/lib/execution-host/db";
import type { AttachmentEligibilityBlocker } from "./execution-target-schema";
import type {
  TaskLaunchBasis,
  TaskLaunchSettingsSnapshot,
} from "./launch-types";
import type { TaskQualificationRouting } from "./qualification-types";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import { countOpenBlockingClarifications } from "./clarification-gate";
import { evaluateAttachmentTaskEligibility } from "./execution-target";
import { launchRefusal } from "./launch-refusal";
import { loadTaskQualificationInput } from "./qualification-snapshot";
import { resolveAllowAgentAutoLaunch } from "./queue-settings";

import {
  agentProjectLinks,
  projects,
  taskQualifications,
  tasks,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { getOpenRelationBlockers } from "@/lib/social/relations";

const log = pino({
  name: "task-launch-automatic",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * ADR-255 (P5/DAR-07): target-revision-versioned idempotency key for automatic
 * qualification launch admission. Reassigning a task bumps `targetRevision`,
 * yielding a distinct key without colliding with prior attempts or breaking
 * replay of historical unversioned keys.
 */
export function automaticQualificationRequestKey(
  input: Readonly<{
    qualificationId: string;
    targetRevision: number;
    attemptNumber: number;
  }>,
): string {
  return `qualification:${input.qualificationId}:target:${input.targetRevision}:attempt:${input.attemptNumber}`;
}

/** Recheck under the task lock, including when deferred source resolution completes. */
export function assertAutomaticRequestKey(
  task: Pick<typeof tasks.$inferSelect, "currentQualificationId" | "attemptNumber" | "targetRevision">,
  requestKey: string,
): void {
  const qualificationId = task.currentQualificationId;
  if (!qualificationId || (
    requestKey !== automaticQualificationRequestKey({ qualificationId, ...task }) &&
    requestKey !== `qualification:${qualificationId}:attempt:${task.attemptNumber}`
  )) throw launchRefusal("qualification_stale", "PRECONDITION");
}

export type AgentAutomaticAuthorizationAxes = Readonly<{
  projectOptIn: boolean;
  linkEnabled: boolean;
  linkParticipationAutomatic: boolean;
  linkEligible: boolean;
  assessmentAcceptedReady: boolean;
  taskIntentPermitted: boolean;
  explicitEnqueueOrArm: boolean;
  targetMatchesProposal: boolean;
  linkRevisionMatchesProposal: boolean;
}>;

export type AgentAutomaticAuthorizationDecision = Readonly<{
  authorized: boolean;
  axes: AgentAutomaticAuthorizationAxes;
  reason:
    | null
    | "automatic_participation_unavailable"
    | "target_ineligible"
    | "qualification_stale"
    | "launch_automation_not_armed"
    | "assignment_changed";
  blockers: readonly AttachmentEligibilityBlocker[];
}>;

function assessmentAuthorizesFlowAutoLaunch(
  routing: TaskQualificationRouting | null | undefined,
  flowId: string,
): boolean {
  if (!routing) return false;
  // A subsequent triage verdict can arm the same Flow independently of the
  // assessment. Replacing that assessment clears the arm at publication.
  if (routing.schemaVersion === 2) {
    return routing.targetKind === "flow" && routing.flowId === flowId;
  }

  return routing.flowId == null || routing.flowId === flowId;
}

function extractAgentRoutingProposal(
  routing: TaskQualificationRouting | null | undefined,
): Readonly<{
  targetKind: "flow" | "agent" | "none";
  attachmentId: string | null;
  expectedLinkRevision: number | null;
  enqueue: boolean;
}> {
  if (!routing) {
    return {
      targetKind: "none",
      attachmentId: null,
      expectedLinkRevision: null,
      enqueue: false,
    };
  }
  const targetKind =
    routing.targetKind ??
    (routing.attachmentId ? "agent" : routing.flowId ? "flow" : "none");

  return {
    targetKind,
    attachmentId: routing.attachmentId ?? null,
    expectedLinkRevision: routing.expectedLinkRevision ?? null,
    enqueue: Boolean(routing.enqueue),
  };
}

/**
 * ADR-255 (P5/DAR-06): evaluates the joint five-axis authorization gate for
 * automatic direct-agent launch. Never infers authority from `edgeDrain` or
 * advisory qualification confidence scores.
 */
export async function evaluateAgentAutomaticLaunchAuthorization(
  db: Db,
  input: Readonly<{
    projectId: string;
    taskId: string;
    attachmentId: string;
    launchIntent: typeof tasks.$inferSelect.launchIntent;
    assessmentAcceptedReady: boolean;
    explicitEnqueueOrArm: boolean;
    proposal: Readonly<{
      targetKind: "flow" | "agent" | "none";
      attachmentId: string | null;
      expectedLinkRevision: number | null;
      enqueue: boolean;
    }>;
    stage: "qualification_arm" | "pre_effect";
    agentFiles?: TaskAgentFiles;
  }>,
): Promise<AgentAutomaticAuthorizationDecision> {
  const [project] = await db
    .select()
    .from(projects)
    .where(eq(projects.id, input.projectId));
  const [link] = await db
    .select()
    .from(agentProjectLinks)
    .where(
      and(
        eq(agentProjectLinks.id, input.attachmentId),
        eq(agentProjectLinks.projectId, input.projectId),
      ),
    );

  const projectOptIn = Boolean(
    project && !project.archivedAt && resolveAllowAgentAutoLaunch(project),
  );
  const linkEnabled = Boolean(link?.enabled);
  const linkParticipationAutomatic = link?.taskParticipation === "automatic";
  const taskIntentPermitted =
    input.launchIntent === null || input.launchIntent === "triage_then_launch";
  const targetMatchesProposal =
    input.proposal.targetKind === "agent" &&
    input.proposal.attachmentId === input.attachmentId;
  const linkRevisionMatchesProposal =
    link != null &&
    input.proposal.expectedLinkRevision !== null &&
    input.proposal.expectedLinkRevision === link.linkRevision;

  let linkEligible = false;
  let blockers: readonly AttachmentEligibilityBlocker[] = [];

  if (link) {
    const evaluated = await evaluateAttachmentTaskEligibility(db, {
      projectId: input.projectId,
      linkId: link.id,
      requireOptIn: true,
      agentFiles: input.agentFiles,
    });

    linkEligible = evaluated.eligible;
    blockers = evaluated.blockers;
  } else {
    blockers = ["link_not_found"];
  }

  const axes: AgentAutomaticAuthorizationAxes = {
    projectOptIn,
    linkEnabled,
    linkParticipationAutomatic,
    linkEligible,
    assessmentAcceptedReady: input.assessmentAcceptedReady,
    taskIntentPermitted,
    explicitEnqueueOrArm:
      input.explicitEnqueueOrArm && input.proposal.enqueue,
    targetMatchesProposal,
    linkRevisionMatchesProposal,
  };

  let reason: AgentAutomaticAuthorizationDecision["reason"] = null;

  if (!axes.assessmentAcceptedReady) {
    reason = "qualification_stale";
  } else if (!axes.taskIntentPermitted || !axes.explicitEnqueueOrArm) {
    reason = "launch_automation_not_armed";
  } else if (!axes.targetMatchesProposal || !axes.linkRevisionMatchesProposal) {
    reason = "assignment_changed";
  } else if (!axes.projectOptIn || !axes.linkParticipationAutomatic) {
    reason = "automatic_participation_unavailable";
  } else if (!axes.linkEnabled || !axes.linkEligible) {
    reason = "target_ineligible";
  }

  const authorized = reason === null;

  log.debug(
    {
      stage: input.stage,
      projectId: input.projectId,
      taskId: input.taskId,
      attachmentId: input.attachmentId,
      authorized,
      reason,
      axes,
      blockers,
    },
    "agent-automatic-launch-axes-evaluated",
  );

  return { authorized, axes, reason, blockers };
}

async function loadAutomaticTaskLaunchBasis(
  db: Db,
  task: typeof tasks.$inferSelect,
  settings: TaskLaunchSettingsSnapshot,
  currentBaseCommit: string | null,
): Promise<{
  basis: Extract<TaskLaunchBasis, { kind: "automatic" }>;
  assessment: typeof taskQualifications.$inferSelect;
}> {
  const input = await loadTaskQualificationInput(db, task.projectId, task.id);

  if (input.mode === "execution_child")
    throw launchRefusal("launch_execution_parent_required", "PRECONDITION");
  if (!input.currentQualificationId)
    throw launchRefusal("qualification_required", "PRECONDITION");
  const [assessment] = await db
    .select()
    .from(taskQualifications)
    .where(
      and(
        eq(taskQualifications.id, input.currentQualificationId),
        eq(taskQualifications.taskId, task.id),
        eq(taskQualifications.projectId, task.projectId),
      ),
    );

  if (
    !assessment ||
    assessment.publicationState !== "accepted" ||
    assessment.value.decision !== "ready" ||
    assessment.revision !== input.currentQualificationRevision ||
    assessment.inputRevision !== input.inputRevision ||
    assessment.inputDigest !== input.inputDigest ||
    assessment.evidenceTarget !== input.target ||
    !assessment.evidenceSha
  )
    throw launchRefusal("qualification_stale", "PRECONDITION");
  if (
    (settings.workspace !== "none" &&
      assessment.evidenceSha !== settings.baseCommit) ||
    assessment.evidenceSha !== currentBaseCommit ||
    assessment.evidenceTarget !== settings.baseBranch
  )
    throw launchRefusal("qualification_evidence_stale", "PRECONDITION");

  return {
    basis: {
      kind: "automatic",
      qualificationId: assessment.id,
      qualificationRevision: assessment.revision,
      qualificationInputDigest: assessment.inputDigest,
      evidenceTarget: assessment.evidenceTarget,
      evidenceSha: assessment.evidenceSha,
    },
    assessment,
  };
}

/** Every automated root, including legacy tasks, needs this exact current positive assessment. */
export async function automaticTaskLaunchBasis(
  db: Db,
  task: typeof tasks.$inferSelect,
  settings: TaskLaunchSettingsSnapshot,
  currentBaseCommit: string | null,
): Promise<Extract<TaskLaunchBasis, { kind: "automatic" }>> {
  const { basis } = await loadAutomaticTaskLaunchBasis(
    db,
    task,
    settings,
    currentBaseCommit,
  );

  return basis;
}

/** A current assessment is necessary, and the task must independently opt into automatic execution. */
export async function armedAutomaticTaskLaunchBasis(
  db: Db,
  task: typeof tasks.$inferSelect,
  settings: TaskLaunchSettingsSnapshot,
  currentBaseCommit: string | null,
  agentFiles?: TaskAgentFiles,
): Promise<Extract<TaskLaunchBasis, { kind: "automatic" }>> {
  if (task.assignedAgentLinkId !== null) {
    if (task.queuePaused) {
      throw launchRefusal("queue_paused", "PRECONDITION");
    }
    const openClarifications = await countOpenBlockingClarifications(
      task.id,
      db,
    );

    if (openClarifications > 0) {
      throw launchRefusal("clarification_pending", "PRECONDITION");
    }
    const openBlockers = await getOpenRelationBlockers([task.id], db);

    if ((openBlockers.get(task.id)?.length ?? 0) > 0) {
      throw launchRefusal("blocked", "PRECONDITION");
    }
  }

  const { basis, assessment } = await loadAutomaticTaskLaunchBasis(
    db,
    task,
    settings,
    currentBaseCommit,
  );

  if (
    task.launchMode !== "auto" ||
    task.triageStatus !== "triaged" ||
    (task.launchIntent !== null && task.launchIntent !== "triage_then_launch")
  )
    throw launchRefusal("launch_automation_not_armed", "PRECONDITION");

  if (
    task.flowId !== null &&
    task.assignedAgentLinkId === null &&
    !assessmentAuthorizesFlowAutoLaunch(assessment.routing, task.flowId)
  ) {
    throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
  }

  if (task.assignedAgentLinkId !== null) {
    if (task.launchArmedAt === null) {
      throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
    }

    const decision = await evaluateAgentAutomaticLaunchAuthorization(db, {
      projectId: task.projectId,
      taskId: task.id,
      attachmentId: task.assignedAgentLinkId,
      launchIntent: task.launchIntent,
      assessmentAcceptedReady: true,
      explicitEnqueueOrArm: true,
      proposal: extractAgentRoutingProposal(assessment.routing),
      stage: "pre_effect",
      agentFiles,
    });

    if (!decision.authorized) {
      const reason = decision.reason ?? "launch_automation_not_armed";

      throw new MaisterError(
        "PRECONDITION",
        "Automatic launch for this assigned project agent is not authorized",
        {
          details: {
            reason,
            ...(decision.blockers.length > 0
              ? { blockers: decision.blockers }
              : {}),
          },
        },
      );
    }
  }

  return basis;
}

/**
 * ADR-255 (P5/DAR-07): synchronous non-Git automatic readiness verification
 * before creating a Stage D `pending_source` request (scheduler or PAT/MCP).
 * Prevents un-armed, paused, blocked, or unauthorized automatic requests from
 * lingering in `pending_source` while still allowing remote-host SHA probes
 * to run during `resolvePendingSource`.
 */
export async function assertPendingSourceAutomaticReadiness(
  db: Db,
  task: typeof tasks.$inferSelect,
  agentFiles?: TaskAgentFiles,
): Promise<void> {
  if (task.queuePaused) {
    throw launchRefusal("queue_paused", "PRECONDITION");
  }
  const openClarifications = await countOpenBlockingClarifications(task.id, db);

  if (openClarifications > 0) {
    throw launchRefusal("clarification_pending", "PRECONDITION");
  }
  const openBlockers = await getOpenRelationBlockers([task.id], db);

  if ((openBlockers.get(task.id)?.length ?? 0) > 0) {
    throw launchRefusal("blocked", "PRECONDITION");
  }

  const input = await loadTaskQualificationInput(db, task.projectId, task.id);

  if (input.mode === "execution_child") {
    throw launchRefusal("launch_execution_parent_required", "PRECONDITION");
  }
  if (!input.currentQualificationId) {
    throw launchRefusal("qualification_required", "PRECONDITION");
  }
  const [assessment] = await db
    .select()
    .from(taskQualifications)
    .where(
      and(
        eq(taskQualifications.id, input.currentQualificationId),
        eq(taskQualifications.taskId, task.id),
        eq(taskQualifications.projectId, task.projectId),
      ),
    );

  if (
    !assessment ||
    assessment.publicationState !== "accepted" ||
    assessment.value.decision !== "ready" ||
    assessment.revision !== input.currentQualificationRevision ||
    assessment.inputRevision !== input.inputRevision ||
    assessment.inputDigest !== input.inputDigest ||
    assessment.evidenceTarget !== input.target ||
    !assessment.evidenceSha
  ) {
    throw launchRefusal("qualification_stale", "PRECONDITION");
  }

  if (
    task.launchMode !== "auto" ||
    task.triageStatus !== "triaged" ||
    (task.launchIntent !== null && task.launchIntent !== "triage_then_launch")
  ) {
    throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
  }

  if (
    task.flowId !== null &&
    task.assignedAgentLinkId === null &&
    !assessmentAuthorizesFlowAutoLaunch(assessment.routing, task.flowId)
  ) {
    throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
  }

  if (task.assignedAgentLinkId !== null) {
    if (task.launchArmedAt === null) {
      throw launchRefusal("launch_automation_not_armed", "PRECONDITION");
    }
    const decision = await evaluateAgentAutomaticLaunchAuthorization(db, {
      projectId: task.projectId,
      taskId: task.id,
      attachmentId: task.assignedAgentLinkId,
      launchIntent: task.launchIntent,
      assessmentAcceptedReady: true,
      explicitEnqueueOrArm: true,
      proposal: extractAgentRoutingProposal(assessment.routing),
      stage: "pre_effect",
      agentFiles,
    });

    if (!decision.authorized) {
      const reason = decision.reason ?? "launch_automation_not_armed";

      throw new MaisterError(
        "PRECONDITION",
        "Automatic launch for this assigned project agent is not authorized",
        {
          details: {
            reason,
            ...(decision.blockers.length > 0
              ? { blockers: decision.blockers }
              : {}),
          },
        },
      );
    }
  }
}
