import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AgentExecutionPolicyRecommendation } from "@/lib/db/schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { LaunchRunInput } from "@/lib/services/runs";
import type {
  AllocatedAgentRunResult,
  LaunchAgentRunInput,
  LoadedAgentContext,
} from "./launch-types";

import { and, eq } from "drizzle-orm";

import { buildAgentActivitySnapshot } from "./activity-snapshot";
import {
  createTasklessAgentFlowCarrier,
  type TasklessAgentFlowCarrierAdmission,
} from "./carrier-launch-authority";
import { AgentLaunchError } from "./launch-types";
import { resolveScheduledRequestFlowRevision } from "./scheduled-request-flow";

import { flows } from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { interactiveProjectPlacementPolicy } from "@/lib/execution-host/project-placement";
import {
  flowDelegationSnapshot,
  resolveDelegatableFlow,
} from "@/lib/flows/delegatable-flow";
import {
  launchSourceHostIds,
  readLaunchSourceHost,
} from "@/lib/tasks/launch-source-authority";

export function buildAgentFlowLaunchOverlay(ctx: LoadedAgentContext): {
  agentPolicyOverlay: AgentExecutionPolicyRecommendation | null;
  declaredBranchBase: string | null;
} {
  const instance = ctx.link
    .executionPolicyOverride as AgentExecutionPolicyRecommendation | null;
  const recommended = ctx.effective.parsed.recommended?.executionPolicy;
  const autoApply = instance?.autoApply ?? recommended?.autoApply;
  const onBudgetBreach =
    instance?.onBudgetBreach ?? recommended?.onBudgetBreach;
  const agentPolicyOverlay: AgentExecutionPolicyRecommendation | null =
    autoApply || onBudgetBreach
      ? {
          ...(autoApply ? { autoApply } : {}),
          ...(onBudgetBreach ? { onBudgetBreach } : {}),
        }
      : null;
  const declaredBranchBase =
    ctx.link.branchBase ??
    ctx.effective.parsed.recommended?.branch_base ??
    null;

  return { agentPolicyOverlay, declaredBranchBase };
}

// A taskless Flow owns one fresh carrier. Start the scheduler only after commit.
export async function launchAgentDrivenFlowRun(
  dbHandle: ExecutionDb | NodePgDatabase,
  ctx: LoadedAgentContext,
  input: LaunchAgentRunInput,
  eventClaimId?: string,
): Promise<
  Extract<AllocatedAgentRunResult, { status: string }> & {
    startAfterCommit?: true;
  }
> {
  const db = dbHandle as ExecutionDb;
  const flowRef = ctx.effective.parsed.flow as string;

  // flows.flow_ref_id IS the manifest flow id, and a package install enables its
  // member flows — so the attached+trusted agent's flow resolves to the
  // project's enabled flow row of the same ref.
  const flowRows = await db
    .select()
    .from(flows)
    .where(
      and(eq(flows.projectId, input.projectId), eq(flows.flowRefId, flowRef)),
    );
  const flow = flowRows[0];

  if (!flow) {
    throw new AgentLaunchError(
      "flow_unconfigured",
      "PRECONDITION",
      `agent "${input.agentId}" declares flow "${flowRef}", but that flow is not configured in project ${input.projectId}`,
    );
  }

  const scheduledFlowRevisionId = input.scheduledRequestSnapshot
    ?.requestAtLaunch
    ? await resolveScheduledRequestFlowRevision(db, flow)
    : undefined;
  const nativeFlow = input.nativeInput
    ? await resolveDelegatableFlow(
        { projectId: input.projectId, flowId: flow.id },
        db,
      )
    : null;
  let taskId = input.taskId ?? null;
  let carrierAdmission: TasklessAgentFlowCarrierAdmission | null = null;

  if (input.specialistAssignment)
    throw new MaisterError(
      "PRECONDITION",
      "Project coordinator assignments require their canonical accepted task launch intent",
      { details: { reason: "launch_source_authority_required" } },
    );

  if (!taskId) {
    if (input.trigger.source === "manual" && !input.parentRunId) {
      const placement = await interactiveProjectPlacementPolicy(
        db,
        ctx.project,
      );

      if (placement?.kind === "pinned") {
        await readLaunchSourceHost(
          db,
          ctx.project.id,
          placement.executionHostId,
        );
      } else if (
        placement &&
        (await launchSourceHostIds(db, ctx.project.id, placement)).length === 0
      ) {
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "No supervisor has the current approved project source",
          {
            details: { reason: "launch_source_host_unavailable" },
          },
        );
      }
    }
    const created = await createTasklessAgentFlowCarrier(
      db,
      ctx,
      input,
      flow.id,
    );

    carrierAdmission = created.admission;

    taskId = created.taskId;
  }

  // M39 Phase 5 (ADR-106): a flow-driving agent imposes ITS runner policy on the
  // flow run (autoApply → the flow's existing B1/B2 enforcement, onBudgetBreach →
  // the budget axis). Pass it as an OVERLAY (not a wholesale launch override) so
  // launchRun resolves its own task/project base first and the agent axes fold on
  // top — inherited axes such as budget limits survive. null when the agent
  // declares neither axis, so the flow keeps its task/project default untouched.
  //
  // ADR-106: the flow run forks from the agent's branch base (instance override →
  // recommended → the flow's own task/project default when the agent declares
  // none). launchRun validates a declared base against the project's branches.
  const { agentPolicyOverlay, declaredBranchBase } =
    buildAgentFlowLaunchOverlay(ctx);

  if (!carrierAdmission)
    throw new MaisterError(
      "PRECONDITION",
      "Task-bound Flow agent requires its canonical accepted launch intent",
      { details: { reason: "launch_source_authority_required" } },
    );
  const { launchTasklessAgentCarrierRun } = await import("@/lib/services/runs");
  const flowInput: LaunchRunInput = {
    taskId,
    flowId: flow.id,
    agentId: input.agentId,
    ...(nativeFlow && input.nativeInput
      ? {
          parentRunId: input.parentRunId ?? undefined,
          rootRunId: input.rootRunId ?? undefined,
          launchMode: input.launchMode,
          delegationSnapshot: flowDelegationSnapshot(nativeFlow, {
            carrierTaskId: taskId,
            mode: "task",
            runnerOverride: input.launchOverrideRunnerId ?? null,
            nativeInput: input.nativeInput,
          }),
        }
      : {}),
    agentActivity: buildAgentActivitySnapshot(input.agentId, ctx.effective),
    agentEventClaimId: eventClaimId,
    eventIssuer: input.trigger.issuer,
    triggerSource: input.trigger.source,
    triggerEventId: input.trigger.eventId ?? null,
    triggerPayload: input.trigger.payload ?? null,
    scheduledRequestSnapshot: input.scheduledRequestSnapshot ?? null,
    agentTriggerReservation: input.agentTriggerReservation
      ? {
          ...input.agentTriggerReservation,
          flowRevisionId: scheduledFlowRevisionId,
        }
      : undefined,
    scheduledFlowRevisionId,
    agentScheduleId: input.agentScheduleId ?? null,
    ...(declaredBranchBase ? { baseBranch: declaredBranchBase } : {}),
    ...(agentPolicyOverlay ? { agentPolicyOverlay } : {}),
  };
  const result = await launchTasklessAgentCarrierRun(
    flowInput,
    carrierAdmission,
    db,
  );

  return {
    ...(result.startAfterCommit ? { startAfterCommit: true as const } : {}),
    runId: result.runId,
    status: result.status as "Running" | "Pending",
    ...(result.queuePosition !== undefined
      ? { queuePosition: result.queuePosition }
      : {}),
    ...(result.queueReason ? { queueReason: result.queueReason } : {}),
  };
}
