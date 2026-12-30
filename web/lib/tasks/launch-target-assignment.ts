import "server-only";

import type { Db } from "@/lib/execution-host/db";
import type {
  agentProjectLinks,
  projects,
  tasks,
} from "@/lib/db/schema";
import type { StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type {
  TaskLaunchPlacementPolicy,
  TaskLaunchRequest,
  TaskLaunchV2Request,
} from "./launch-schema";
import type { TaskLaunchServerSourceSnapshot } from "./launch-server-source";
import type {
  PredecessorHandoffWitness,
  TaskLaunchExecutionWitness,
} from "./execution-witness-types";

import { and, eq } from "drizzle-orm";

import {
  agentProjectLinks as agentProjectLinksTable,
  projects as projectsTable,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { evaluateAttachmentTaskEligibility } from "./execution-target";
import { launchRefusal } from "./launch-refusal";
import { resolveAllowAgentAutoLaunch } from "./queue-settings";

export type AssignedTaskLaunchSelectionResult<
  T extends Partial<TaskLaunchRequest> | Partial<TaskLaunchV2Request>,
> =
  | Readonly<{
      isAssignedPrimaryAgent: false;
      effectiveSelection: T;
      assignedLink: null;
    }>
  | Readonly<{
      isAssignedPrimaryAgent: true;
      effectiveSelection: T &
        Readonly<{
          agentId: string;
          workspace: "none" | "repo_read" | "worktree";
        }>;
      assignedLink: typeof agentProjectLinks.$inferSelect;
    }>;

export type AssignedTaskSelectionOptions = Readonly<{
  helperAuxiliary?: boolean;
  serverSource?: TaskLaunchServerSourceSnapshot;
  reservationLane?: "ordinary" | "concurrent";
  basisKind?: "manual" | "automatic" | "execution_child";
  placementPolicy?: TaskLaunchPlacementPolicy;
}>;

const AUXILIARY_SERVER_SOURCE_KINDS = new Set<string>([
  "agent_trigger",
  "delegated_child",
  "execution_plan",
]);

export function assertP1AssignedPrimaryAgentDeliveryPolicy(
  deliveryPolicy: Pick<StoredDeliveryPolicy, "strategy" | "push" | "trigger">,
  autoPromote: boolean,
): void {
  // ADR-255 (P7/DAD-07 + DAD-08): direct-agent automatic merge into target is
  // never enabled in this plan; explicit publish_branch / pull_request within
  // project restrictions are permitted, while inconsistent combinations and
  // auto-merge remain refused.
  const isAutoMergeStrategy =
    deliveryPolicy.strategy === "merge" ||
    deliveryPolicy.strategy === "rebase_merge" ||
    deliveryPolicy.strategy === "ai_rebase_merge";

  if (
    autoPromote ||
    (isAutoMergeStrategy && deliveryPolicy.trigger === "auto_on_ready") ||
    (deliveryPolicy.strategy === "ai_rebase_merge" &&
      deliveryPolicy.push === "on_success")
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned project agent launches do not support automatic merge integration",
      { details: { reason: "delivery_policy_inconsistent" } },
    );
  }
}

/**
 * Resolve how a launch request binds to a task's persisted execution target
 * (ADR-255, T06). Refuses stale target revisions, mismatched targets on
 * assigned tasks, concurrent primary agent lanes, P1 automatic agent launches,
 * and ineligible attachments before reservation or dispatch.
 */
export async function resolveAssignedTaskLaunchSelection<
  T extends Partial<TaskLaunchRequest> | Partial<TaskLaunchV2Request>,
>(
  db: Db,
  task: typeof tasks.$inferSelect,
  selection: T,
  options: AssignedTaskSelectionOptions = {},
): Promise<AssignedTaskLaunchSelectionResult<T>> {
  if (
    selection.expectedTargetRevision !== undefined &&
    selection.expectedTargetRevision !== task.targetRevision
  ) {
    throw launchRefusal("assignment_changed", "CONFLICT");
  }

  if (!task.assignedAgentLinkId) {
    return {
      isAssignedPrimaryAgent: false,
      effectiveSelection: selection,
      assignedLink: null,
    };
  }

  // Auxiliary helper launches (/agents/{agentId}/launch) and explicit
  // auxiliary server sources stay auxiliary and never become primary.
  if (
    options.helperAuxiliary === true ||
    (options.serverSource &&
      AUXILIARY_SERVER_SOURCE_KINDS.has(options.serverSource.kind))
  ) {
    return {
      isAssignedPrimaryAgent: false,
      effectiveSelection: selection,
      assignedLink: null,
    };
  }

  // Scheduled or other non-auxiliary server sources targeting a Flow cannot
  // launch a task assigned to a project agent.
  if (options.serverSource?.execution.flowId) {
    throw launchRefusal("assignment_changed", "CONFLICT");
  }

  const [assignedLink] = await db
    .select()
    .from(agentProjectLinksTable)
    .where(
      and(
        eq(agentProjectLinksTable.id, task.assignedAgentLinkId),
        eq(agentProjectLinksTable.projectId, task.projectId),
      ),
    );

  if (!assignedLink) {
    throw launchRefusal("target_ineligible", "PRECONDITION");
  }

  if (selection.flowId !== undefined) {
    throw launchRefusal("assignment_changed", "CONFLICT");
  }

  if (
    selection.agentId !== undefined &&
    selection.agentId !== assignedLink.agentId
  ) {
    throw launchRefusal("assignment_changed", "CONFLICT");
  }

  if (options.reservationLane === "concurrent") {
    throw launchRefusal("concurrent_primary_agent_forbidden", "CONFLICT");
  }

  if (options.basisKind === "automatic") {
    if (selection.runnerId !== undefined) {
      throw new MaisterError(
        "CONFIG",
        "Automatic assigned agent launches derive the runner from the stored attachment",
        { details: { reason: "execution_target_runner_forbidden" } },
      );
    }
    const [project] = await db
      .select({
        archivedAt: projectsTable.archivedAt,
        taskQueueSettings: projectsTable.taskQueueSettings,
      })
      .from(projectsTable)
      .where(eq(projectsTable.id, task.projectId));

    if (
      !project ||
      project.archivedAt !== null ||
      !resolveAllowAgentAutoLaunch(project) ||
      assignedLink.taskParticipation !== "automatic"
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Automatic task launch requires project opt-in and automatic agent participation",
        { details: { reason: "automatic_participation_unavailable" } },
      );
    }
  }

  if (selection.deliveryPolicy !== undefined) {
    assertP1AssignedPrimaryAgentDeliveryPolicy(
      selection.deliveryPolicy,
      selection.autoPromote ?? false,
    );
  } else if (selection.autoPromote === true) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned project agent launches support manual delivery strategies only",
      { details: { reason: "delivery_policy_inconsistent" } },
    );
  }

  const eligibility = await evaluateAttachmentTaskEligibility(db, {
    projectId: task.projectId,
    linkId: assignedLink.id,
    requireOptIn: true,
    runnerOverrideId: selection.runnerId,
  });

  // ADR-255 (P7/DAD-09): a one-shot workspace override cannot downgrade a
  // worktree code_delivery agent's Git obligation to repo_read/none, nor flip a
  // non-writing attachment away from its reviewed workspace profile.
  if (
    eligibility.workspace === "worktree" &&
    selection.workspace !== undefined &&
    selection.workspace !== "worktree"
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Cannot downgrade a code-delivery agent's Git obligation via one-shot workspace override",
      { details: { reason: "cannot_downgrade_delivery_obligation" } },
    );
  }

  if (
    eligibility.workspace !== null &&
    selection.workspace !== undefined &&
    selection.workspace !== eligibility.workspace
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned project agent workspace must match its reviewed profile",
      { details: { reason: "target_ineligible" } },
    );
  }

  if (!eligibility.eligible || eligibility.workspace === null) {
    throw new MaisterError(
      "PRECONDITION",
      "Assigned project agent is not eligible for task execution",
      {
        details: {
          reason: "target_ineligible",
          blockers: eligibility.blockers,
        },
      },
    );
  }

  return {
    isAssignedPrimaryAgent: true,
    effectiveSelection: {
      ...selection,
      agentId: assignedLink.agentId,
      workspace: eligibility.workspace,
    },
    assignedLink,
  };
}

// The V2 request and its later intent must freeze identical revisions. Only
// ordinary interactive Flow launches persist their settings on the task.
export function projectFlowLaunchTarget(
  task: typeof tasks.$inferSelect,
  mainBranch: string,
  request: Pick<TaskLaunchRequest, "baseBranch" | "targetBranch">,
  selectedFlowId: string | null,
): Pick<typeof tasks.$inferSelect, "flowId" | "targetRevision" | "qualificationInputRevision"> {
  const explicitUnassigned =
    task.flowId === null && task.assignedAgentLinkId === null && task.targetSource === "explicit";
  const flowId = explicitUnassigned ? null : selectedFlowId;
  // Match task_qualification_input_guard's effective branch comparison.
  const inputChanged =
    (request.baseBranch ?? task.baseBranch ?? mainBranch) !== (task.baseBranch ?? mainBranch) ||
    (request.targetBranch ?? task.targetBranch ?? mainBranch) !== (task.targetBranch ?? mainBranch);

  return {
    flowId,
    targetRevision: task.targetRevision + (flowId !== task.flowId ? 1 : 0),
    qualificationInputRevision: task.qualificationInputRevision + (inputChanged ? 1 : 0),
  };
}

export function buildTaskLaunchExecutionWitness(input: Readonly<{
  role: "primary" | "auxiliary";
  task: Pick<typeof tasks.$inferSelect, "targetRevision" | "qualificationInputRevision">;
  targetKind: "flow" | "agent";
  flowId: string | null;
  attachmentId: string | null;
  attachmentDigest: string | null;
  resultContractSha256?: string | null;
  predecessorRunId?: string | null;
  predecessorHandoff?: PredecessorHandoffWitness | null;
}>): TaskLaunchExecutionWitness {
  return {
    version: 1,
    role: input.role,
    targetKind: input.targetKind,
    flowId: input.targetKind === "flow" ? input.flowId : null,
    attachmentId: input.targetKind === "agent" ? input.attachmentId : null,
    targetRevision: input.task.targetRevision,
    inputRevision: input.task.qualificationInputRevision,
    attachmentDigest:
      input.targetKind === "agent" ? input.attachmentDigest : null,
    resultContractSha256: input.resultContractSha256 ?? null,
    predecessorRunId: input.predecessorRunId ?? null,
    ...(input.predecessorHandoff
      ? { predecessorHandoff: input.predecessorHandoff }
      : {}),
  };
}

export function isProjectDefaultSafeForP1AssignedAgent(
  project: Pick<typeof projects.$inferSelect, "deliveryPolicyDefault">,
): boolean {
  const policy = project.deliveryPolicyDefault;

  if (!policy) return true;

  return (
    policy.trigger === "manual" &&
    policy.push === "never" &&
    policy.strategy !== "ai_rebase_merge" &&
    policy.strategy !== "publish_branch"
  );
}
