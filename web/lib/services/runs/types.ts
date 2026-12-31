import "server-only";

import type { PoolCapFence } from "@/lib/scheduler/capacity";
import type { ScheduledAgentRequestSnapshot } from "@/lib/agents/scheduled-request";
import type { AgentTriggerReservation } from "@/lib/agents/scheduled-request-store";
import type { ProjectAssignmentAdmission } from "@/lib/specialist-assignments/project-admission";
import type { AgentActivitySnapshot } from "@/lib/agents/activity-types";
import type { ProjectAction } from "@/lib/authz";
import type { ScheduledLaunchReservation } from "@/lib/scheduled-launches/types";
import type { FlowDelegationSnapshotInput } from "@/lib/flows/delegatable-flow";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { RunSessionResolution } from "@/lib/acp-runners/resolve";
import type { AgentExecutionPolicyRecommendation } from "@/lib/db/schema";
import type { WebhookIssuer } from "@/lib/agents/event-claims";
import type { TerminalCause } from "@/lib/domain-events/taxonomy";
import type { DeliveryPolicyOverride, StoredDeliveryPolicy } from "@/lib/runs/delivery-policy";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";

import { MaisterError } from "@/lib/errors";

export type RunsDb = ExecutionDb;

export type RunnerResolutionWarningRecord = {
  readonly sessionName: string;
  readonly warning: NonNullable<RunSessionResolution["resolutionWarning"]>;
};

export type LaunchRunInput = {
  taskId: string;
  specialistAssignment?: ProjectAssignmentAdmission;
  flowId?: string;
  runnerId?: string;
  baseBranch?: string;
  baseCommit?: string;
  relaunchOfRunId?: string;
  targetBranch?: string;
  deliveryPolicy?: StoredDeliveryPolicy;
  executionPolicy?: ExecutionPolicy;
  // M39 (ADR-106): an agent-driven flow run records the driving agent — the
  // persona/policy source the graph runner injects on every ai_coding node.
  // null/absent for a normal board flow run.
  agentId?: string | null;
  agentActivity?: AgentActivitySnapshot;
  // M39 (ADR-106): a flow-driving agent's {autoApply, onBudgetBreach} axes,
  // OVERLAID onto the resolved task/project base policy (not a wholesale launch
  // override) so inherited axes such as budget limits survive. null/absent for a
  // normal board flow run.
  agentPolicyOverlay?: AgentExecutionPolicyRecommendation | null;
  agentDeliveryPolicyOverride?: DeliveryPolicyOverride | null;
  // Project events are scoped by the server-admitted claim.
  agentEventClaimId?: string | null;
  eventIssuer?: WebhookIssuer;
  triggerSource?:
    | "manual"
    | "cron"
    | "domain_event"
    | "webhook"
    | "flow"
    | "scheduled";
  triggerEventId?: number | null;
  triggerPayload?: Record<string, unknown> | null;
  // Owner binding for an agent cron/domain-event launch. This is server-owned
  // trigger provenance, never a browser field.
  agentScheduleId?: string | null;
  agentTriggerReservation?: AgentTriggerReservation;
  scheduledFlowRevisionId?: string;
  scheduledRequestSnapshot?: ScheduledAgentRequestSnapshot | null;
  // ADR-139: server-only durable identity allocated by the scheduled-launch
  // claim transaction. Routes never accept this shape; retaining it through the
  // ordinary launch path closes the pre-Run Git crash window without a second
  // side-channel Run insert.
  scheduledReservation?: ScheduledLaunchReservation;
  // M39 Stream B (ADR-107): per-package version-adopt choice for the project's
  // attached centralized packages (key = the attached package_install id).
  packageVersions?: Record<
    string,
    "keep" | "adopt" | "cut_and_adopt" | "try_once"
  >;
  // ADR-132 §a: ephemeral per-run package pin.
  packagePin?: { packageInstallId: string };
  // ADR-119: force-relaunch flag.
  allowConcurrent?: boolean;
  // ADR-126 T10: launch-time auto-promotion opt-out.
  autoPromote?: boolean;
  // ADR-146 D15: server-internal marker for a controlled evaluation launch.
  evaluationStudyId?: string;
  // ADR-150: the controlled-launch batch item id (idempotency handle).
  evaluationBatchItemId?: string;
  // ADR-150: per-session runner overrides `{ sessionName: runnerId }`.
  sessionRunnerOverrides?: Record<string, string>;
  // Codex-1 (ADR-150 · C): the controlled recipe's pinned flow revision.
  evaluationFlowRevisionId?: string;
  // Codex-1 (ADR-150 · C): the recipe's frozen form inputs.
  evaluationFormInputs?: Record<string, unknown>;
  // ADR-121 (INV-9): mark this run as auto-DRAINED.
  queueAdmitted?: boolean;
  // Server-owned operation identity for a librarian launch.
  librarianOperationId?: string;
  // ADR-122 (T5.3): launch-time "include ambient Project Brain context" decision.
  brainContext?: boolean | null;
  // ADR-163: delegation provenance for a flow run launched as an orchestrator's child.
  parentRunId?: string;
  rootRunId?: string;
  launchMode?: "auto" | "manual";
  delegationSnapshot?: FlowDelegationSnapshotInput;
};

export type PromotionMode = "local_merge" | "rebase_merge" | "pull_request";

// M18 §3.4: resolve the per-run promotion mode from the override chain.
export function resolvePromotionMode(args: {
  launchOverride?: string | null;
  projectPromotionMode?: string | null;
}): PromotionMode {
  const candidate = args.launchOverride ?? args.projectPromotionMode;

  if (
    candidate === "local_merge" ||
    candidate === "rebase_merge" ||
    candidate === "pull_request"
  ) {
    return candidate;
  }

  return "local_merge";
}

export type LaunchRunContext = {
  actorUserId?: string | null;
  authorize: (projectId: string, action?: ProjectAction) => Promise<void>;
  assertLaunchOwnership?: (db: RunsDb) => Promise<void>;
  recordSuccessAudit?: (db: RunsDb, runId: string) => Promise<void>;
};

export type LaunchFlowResult = {
  startAfterCommit?: true;
  runId: string;
  status: string;
  queuePosition?: number;
  queueReason?: PoolCapFence;
};

// ADR-141: the latest branch-sync attempt projection, matching the OpenAPI
// `RunDTO.syncAttempt` wire schema (docs/api/external/operations.openapi.yaml).
export type RunSyncAttemptDTO = {
  attempt: number;
  strategy: "rebase" | "merge";
  mode: "mechanical" | "agent";
  phase: string;
  pushed: boolean;
  errorCode: string | null;
};

export type RunReturnLineageDTO = {
  predecessorRunId: string;
  handoffKind: "return_for_corrections" | "question_new_attempt" | null;
  feedbackCount: number;
  reopenedCompletedTask: boolean;
};

export type RunBranchContinuationDTO = {
  predecessorRunId: string;
  remote: string;
  remoteBranch: string;
  expectedPriorHead: string;
  targetBranch: string;
  originalPrUrl: string | null;
  originalPrNumber: number | null;
  receiptState:
    | "claiming"
    | "pushed_unverified_pr"
    | "verified"
    | "conflict"
    | "indeterminate"
    | null;
};

export type RunDTO = {
  id: string;
  taskId: string | null;
  projectId: string;
  status: string;
  flowId: string | null;
  runnerId: string | null;
  currentStepId: string | null;
  startedAt: Date | null;
  finishedAt: Date | null;
  // ADR-140 PR lifecycle: provider PR state + conflict flag from the workspace.
  prState: "open" | "merged" | "closed" | null;
  prHasConflicts: boolean | null;
  // ADR-141: the latest branch-sync attempt (by `attempt` desc), null when none.
  syncAttempt: RunSyncAttemptDTO | null;
  // B6: why a Failed | Crashed | Abandoned run ended; null otherwise.
  terminalCause: TerminalCause | null;
  // ADR-255 (P8 / DAC-10): predecessor lineage for linked successor attempts.
  returnLineage?: RunReturnLineageDTO | null;
  // ADR-257 (P9 / XRB-05): cross-run existing-branch continuation summary.
  branchContinuation?: RunBranchContinuationDTO | null;
};

export function budgetRestartSourceRunId(
  triggerPayload: Record<string, unknown> | null | undefined,
): string | null {
  if (
    triggerPayload === null ||
    triggerPayload === undefined ||
    triggerPayload.kind !== "budget_restart"
  ) {
    return null;
  }
  if (typeof triggerPayload.oldRunId !== "string") {
    throw new MaisterError(
      "PRECONDITION",
      "budget restart trigger payload is missing oldRunId",
    );
  }

  return triggerPayload.oldRunId;
}

export function membershipSourceForLaunch(input: LaunchRunInput): {
  sourceRunId: string;
  launchReason: "manual_relaunch" | "budget_restart";
} | null {
  if (input.relaunchOfRunId) {
    return {
      sourceRunId: input.relaunchOfRunId,
      launchReason: "manual_relaunch",
    };
  }

  const budgetSourceRunId = budgetRestartSourceRunId(input.triggerPayload);

  if (budgetSourceRunId === null) return null;

  return {
    sourceRunId: budgetSourceRunId,
    launchReason: "budget_restart",
  };
}
