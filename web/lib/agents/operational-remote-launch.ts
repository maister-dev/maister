import "server-only";

import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";

import type { ParsedAgentDefinition } from "./definition";
import type { ActiveDeliveryLease } from "@/lib/execution-host/enrollment/session-lease";
import type { Db } from "@/lib/execution-host/db";
import type {
  AgentWorkspace,
  ExecutionHost,
  Run,
} from "@/lib/db/schema";
import type { ExecutionPolicy } from "@/lib/runs/execution-policy";
import type {
  OperationalCleanup,
  OperationalResourceKind,
  OperationalTerminal,
} from "@/lib/run-results/operational-types";
import type {
  OperationalFailureDiagnostic,
  WorkspaceIntegrityLimit,
} from "./operational-diagnostics";

import { and, eq, isNull } from "drizzle-orm";
import pino from "pino";

import {
  WORKSPACE_INTEGRITY,
  WORKSPACE_PREPARE_BRANCH,
} from "../../../runtime/execution-host-profile";
import { OperationalWorkspaceCapabilitySchema } from "../../../runtime/operational-workspace";
import { parseCapabilityEvidenceEnvelope } from "../../../runtime/structured-ask-capability";
import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import { systemCloseActiveAssignmentsForRun } from "@/lib/assignments/service";
import {
  executionCommands,
  executionHostEnrollments,
  operationalWorkspaceResources,
  runs,
  workspaces,
} from "@/lib/db/schema";
import { emitDomainEvent, runDomainEventScope } from "@/lib/domain-events/outbox";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { releaseAssignmentForRun } from "@/lib/execution-host/assignments";
import { emitWebhookEvent } from "@/lib/webhooks/outbox";
import { operationalTerminalDecision } from "./operational-completion";
import { isAllowlistedOperationalReason } from "./operational-reason-presenter";
import { revokeAgentRunTokensForRun } from "./tokens";

export const operationalLaunchLog = pino({
  name: "agents.operational-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

/**
 * Independently releasable remote operational execution slices.
 * Each profile is flipped only after its owning phase tasks and gates pass.
 */
export const REMOTE_OPERATIONAL_PROFILES = {
  /** Slice S1 (Phase 2, T13–T20): repository-free `workspace: none`. */
  workspaceNone: true,
  /** Slice S2 (Phase 3, T21–T26): explicit-ref pinned `workspace: repo_read`. */
  repoReadPinned: true,
  /** Slice S3 (Phase 4, T27–T31): dedicated `workspace: worktree` + context repos. */
  worktree: true,
  /** Slice S2 (Phase 3, T23–T24): checkpointable `ask_human` HITL resume. */
  interactiveHitl: true,
} as const;

export function operationalWorkspaceRequiresRepositorySource(
  workspace: "none" | "repo_read" | "worktree",
): boolean {
  return workspace !== "none";
}

/**
 * Shared origin-demand policy for automatic execution-host placement.
 * Zero agent-name conditionals: routing derives purely from agent kind,
 * workspace ownership mode, and consensus constraints.
 */
export function allowsOperationalAutoPlacement(args: Readonly<{
  readonly kind: ParsedAgentDefinition["kind"];
  readonly triggerSource: string;
  readonly taskId?: string | null;
  readonly parentRunId?: string | null;
  readonly workspaceMode?: "own" | "shared" | null;
  readonly hasConsensusAdmission?: boolean;
}>): boolean {
  if (args.workspaceMode === "shared" || args.hasConsensusAdmission) {
    return false;
  }
  if (args.kind === "operational") {
    return true;
  }
  return !args.parentRunId && args.triggerSource === "manual" && !args.taskId;
}

const EXECUTION_HOST_TRIGGER_REASON_CODES = new Set<string>([
  "host_ineligible",
  "host_pressured",
  "host_channel_unavailable",
  "host_transport_operations_unavailable",
  "launch_execution_host_unavailable",
  "launch_execution_host_draining",
  "launch_execution_host_capacity",
  "launch_execution_host_limit_required",
  "launch_runner_readiness_required",
  "launch_policy_requires_v2",
  "launch_workspace_changed",
  "shared_root_host_conflict",
  "workspace_context_authority_required",
  "workspace_ref_cross_project",
  "workspace_ref_missing_branch",
  "workspace_ref_invalid",
  "workspace_ref_unsupported",
  "mcp_capability_required",
  "workload_probe_failed",
  "gh_cli_missing",
  "gh_auth_missing",
  "gh_probe_timeout",
  "mcp_distribution_untrusted",
  "mcp_prepare_unsupported",
  "mcp_probe_failed",
  "agent_mcp_target_unavailable",
  "required_mcp_binding_missing",
  "platform-untrusted",
  "exec-untrusted-stdio",
  "agent-unsupported-transport",
]);

/**
 * Extract a sanitized, non-secret refusal reason safe for trigger attempt
 * persistence and external webhook responses. Never echoes host paths,
 * tokens, or raw webhook payloads.
 */
export function extractSanitizedAgentTriggerReason(
  err: unknown,
  extraAllowed?: readonly string[],
): string | null {
  if (!isMaisterError(err)) return null;
  const reason = err.details?.reason;
  if (typeof reason !== "string" || reason.length === 0 || reason.length > 64) {
    return null;
  }
  if (extraAllowed?.includes(reason)) return reason;
  if (isAllowlistedOperationalReason(reason)) return reason;
  if (EXECUTION_HOST_TRIGGER_REASON_CODES.has(reason)) return reason;
  return null;
}

export function operationalRequiresSessionResume(args: {
  readonly definition: ParsedAgentDefinition;
  readonly resolvedConfig?: Readonly<Record<string, unknown>> | null;
  readonly executionPolicy?: ExecutionPolicy | null;
}): boolean {
  if (
    args.definition.taskQualification?.role === "qualifier" &&
    args.resolvedConfig?.intake_mode !== "triage_only"
  ) {
    return true;
  }
  if (
    args.executionPolicy?.overrides?.onBudgetBreach === "terminate_restorable"
  ) {
    return true;
  }
  return false;
}

export function assertOperationalAdapterResumeSupported(adapter: string): void {
  const support = getAdapterSupportById(adapter);
  if (support?.resumeStrategy === "session_resume") {
    return;
  }
  operationalLaunchLog.warn(
    {
      adapter,
      resumeStrategy: support?.resumeStrategy ?? "unknown",
      reason: "adapter_resume_unsupported",
    },
    "interactive operational run refused: adapter lacks verified session_resume support",
  );
  throw new MaisterError(
    "PRECONDITION",
    `Adapter "${adapter}" does not support checkpoint and session resume required for interactive operational runs`,
    {
      details: {
        reason: "adapter_resume_unsupported",
        adapter,
      },
    },
  );
}

export function compileOperationalPlacementDemand(args: {
  readonly agentId: string;
  readonly workspace: "none" | "repo_read" | "worktree";
  readonly requireSessionResume?: boolean;
  readonly isolation?: StoredIsolationCapture | null;
}) {
  return {
    agentId: args.agentId,
    readOnlyCheckout: args.workspace === "repo_read",
    requiresRepositorySource: operationalWorkspaceRequiresRepositorySource(
      args.workspace,
    ),
    operationalIntegrity: true as const,
    ...(args.isolation ? { isolation: args.isolation } : {}),
    ...(args.workspace === "worktree"
      ? { operationalWorktreeBranch: true as const }
      : {}),
    ...(args.requireSessionResume ? { requireSessionResume: true as const } : {}),
  };
}

export function hostSupportsOperationalIntegrity(
  host: Pick<ExecutionHost, "kind" | "capabilities">,
  lease?: Pick<ActiveDeliveryLease, "effectiveOperations"> | null,
): boolean {
  const parsedOp = OperationalWorkspaceCapabilitySchema.safeParse(
    host.capabilities.operationalWorkspace,
  );
  if (!parsedOp.success || parsedOp.data.version !== 1) {
    return false;
  }
  if (host.kind === "outbound" || lease) {
    return Boolean(
      lease?.effectiveOperations.includes("sendWorkspaceIntegrityCommand") &&
        lease.effectiveOperations.includes(WORKSPACE_INTEGRITY),
    );
  }
  return true;
}

export function hostSupportsOperationalWorktreeBranch(
  host: Pick<ExecutionHost, "kind" | "capabilities">,
  lease?: Pick<ActiveDeliveryLease, "effectiveOperations"> | null,
): boolean {
  const parsedOp = OperationalWorkspaceCapabilitySchema.safeParse(
    host.capabilities.operationalWorkspace,
  );
  if (!parsedOp.success || parsedOp.data.version !== 1 || !parsedOp.data.worktreeBranch) {
    return false;
  }
  if (host.kind === "outbound" || lease) {
    return Boolean(lease?.effectiveOperations.includes(WORKSPACE_PREPARE_BRANCH));
  }
  return true;
}

export function assertRemoteOperationalHostCapable(
  host: Pick<ExecutionHost, "id" | "kind" | "capabilities">,
  lease?: Pick<ActiveDeliveryLease, "effectiveOperations"> | null,
  options?: Readonly<{ requireWorktreeBranch?: boolean }>,
): void {
  if (!hostSupportsOperationalIntegrity(host, lease)) {
    operationalLaunchLog.warn(
      {
        hostId: host.id,
        hostKind: host.kind,
        reason: "operational_integrity_unsupported",
      },
      "selected supervisor lacks operational workspace integrity capability",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected supervisor does not support operational workspace integrity",
      {
        details: {
          reason: "operational_integrity_unsupported",
          hostId: host.id,
        },
      },
    );
  }
  if (
    options?.requireWorktreeBranch &&
    !hostSupportsOperationalWorktreeBranch(host, lease)
  ) {
    operationalLaunchLog.warn(
      {
        hostId: host.id,
        hostKind: host.kind,
        reason: "workspace_protocol_unsupported",
      },
      "selected supervisor lacks operational worktree branch capability",
    );
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected supervisor does not support dedicated operational worktree branches",
      {
        details: {
          reason: "workspace_protocol_unsupported",
          hostId: host.id,
        },
      },
    );
  }
}

export function isOperationalOrCompanyFlowRun(
  run: Pick<Run, "agentKind" | "runKind" | "companyId"> | null | undefined,
): boolean {
  if (!run) return false;
  return (
    run.agentKind === "operational" ||
    (run.runKind === "flow" && run.companyId !== null)
  );
}

export function assertRemoteOperationalProfileSupported(args: {
  readonly agentId: string;
  readonly workspace: "none" | "repo_read" | "worktree";
  readonly definition: ParsedAgentDefinition;
  readonly persistent?: boolean;
  readonly workspaceMode?: "own" | "shared" | null;
}): void {
  if (args.persistent) {
    operationalLaunchLog.warn(
      { agentId: args.agentId, reason: "operational_combination_unsupported" },
      "remote operational agent launch refused: persistent mode unsupported",
    );
    throw new MaisterError(
      "CONFIG",
      "Remote operational agents do not support persistent sessions",
      { details: { reason: "operational_combination_unsupported" } },
    );
  }

  if (args.workspaceMode === "shared") {
    operationalLaunchLog.warn(
      { agentId: args.agentId, reason: "operational_combination_unsupported" },
      "remote operational agent launch refused: shared worktree unsupported",
    );
    throw new MaisterError(
      "CONFIG",
      "Remote operational agents do not support shared worktrees",
      { details: { reason: "operational_combination_unsupported" } },
    );
  }

  if (
    args.definition.taskQualification?.role === "qualifier" &&
    !REMOTE_OPERATIONAL_PROFILES.repoReadPinned
  ) {
    operationalLaunchLog.warn(
      {
        agentId: args.agentId,
        workspace: args.workspace,
        reason: "workspace_protocol_unsupported",
      },
      "remote operational qualifier profile is not yet enabled",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Remote task qualification requires the pinned read-only profile",
      { details: { reason: "workspace_protocol_unsupported" } },
    );
  }

  if (args.workspace === "none" && !REMOTE_OPERATIONAL_PROFILES.workspaceNone) {
    throw new MaisterError(
      "PRECONDITION",
      "Remote repository-free operational execution is disabled",
      { details: { reason: "workspace_protocol_unsupported" } },
    );
  }

  if (args.workspace === "repo_read") {
    if (!REMOTE_OPERATIONAL_PROFILES.repoReadPinned) {
      operationalLaunchLog.warn(
        {
          agentId: args.agentId,
          workspace: args.workspace,
          reason: "workspace_protocol_unsupported",
        },
        "remote operational repo_read profile is not yet enabled",
      );
      throw new MaisterError(
        "PRECONDITION",
        "The selected supervisor does not yet enable remote read-only operational checkouts",
        { details: { reason: "workspace_protocol_unsupported" } },
      );
    }
    if (!args.definition.workspaceRef) {
      operationalLaunchLog.warn(
        {
          agentId: args.agentId,
          workspace: args.workspace,
          reason: "operational_workspace_ref_required",
        },
        "remote operational repo_read launch requires an explicit workspace_ref",
      );
      throw new MaisterError(
        "PRECONDITION",
        "Remote read-only operational agents require an explicit workspace_ref",
        { details: { reason: "operational_workspace_ref_required" } },
      );
    }
  }

  if (args.workspace === "worktree" && !REMOTE_OPERATIONAL_PROFILES.worktree) {
    operationalLaunchLog.warn(
      {
        agentId: args.agentId,
        workspace: args.workspace,
        reason: "workspace_protocol_unsupported",
      },
      "remote operational worktree profile is not yet enabled",
    );
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor does not yet enable remote operational worktrees",
      { details: { reason: "workspace_protocol_unsupported" } },
    );
  }
}

/**
 * Adapters supported by supervisor `package-skill-home.ts` for remote addressed
 * package skill discovery (`agy` is excluded until qualified).
 */
export const ADDRESSED_PACKAGE_SKILL_ADAPTERS: ReadonlySet<string> = new Set([
  "claude",
  "codex",
  "gemini",
  "opencode",
  "mimo",
]);

export function assertAddressedPackageSkillsSupported(
  adapter: string,
  hasPackageSkills: boolean,
): void {
  if (!hasPackageSkills || ADDRESSED_PACKAGE_SKILL_ADAPTERS.has(adapter)) {
    return;
  }
  operationalLaunchLog.warn(
    { adapter, reason: "unsupported_adapter_skill_discovery" },
    "remote addressed package skill discovery unsupported for adapter",
  );
  throw new MaisterError(
    "PRECONDITION",
    `Adapter "${adapter}" does not support remote package skill discovery`,
    {
      details: {
        reason: "unsupported_adapter_skill_discovery",
        adapter,
      },
    },
  );
}

export function operationalResourceKindForWorkspace(
  workspace: AgentWorkspace,
): Exclude<OperationalResourceKind, "shared_repository"> {
  switch (workspace) {
    case "none":
      return "plain_directory";
    case "repo_read":
      return "ephemeral_checkout";
    case "worktree":
      return "worktree";
  }
}

export async function resolveHostStoreIdInTx(
  db: Pick<Db, "select">,
  host: Pick<ExecutionHost, "id" | "kind" | "capabilities">,
): Promise<string> {
  if (host.kind === "outbound") {
    const [enrollment] = await db
      .select({ storeId: executionHostEnrollments.storeId })
      .from(executionHostEnrollments)
      .where(eq(executionHostEnrollments.hostId, host.id));
    if (enrollment?.storeId) return enrollment.storeId;
  } else {
    const envelope = parseCapabilityEvidenceEnvelope(
      host.capabilities.capabilityEvidence,
    );
    if (envelope?.storeId) return envelope.storeId;
  }
  operationalLaunchLog.warn(
    { hostId: host.id, hostKind: host.kind, reason: "operational_integrity_unsupported" },
    "selected supervisor lacks verified host storeId for operational resource ownership",
  );
  throw new MaisterError(
    "EXECUTOR_UNAVAILABLE",
    "The selected supervisor has no verified store identity for operational integrity",
    {
      details: {
        reason: "operational_integrity_unsupported",
        hostId: host.id,
      },
    },
  );
}

export type SettlePendingOperationalFailureInput = Readonly<{
  runId: string;
  status: "Failed" | "Abandoned";
  reason: string;
  cause?: string;
  integrityVerdict?: "unchecked" | "changed" | "indeterminate";
  integrityReasonCodes?: readonly string[];
  integrityLimit?: WorkspaceIntegrityLimit;
  infrastructureFailure?: OperationalFailureDiagnostic;
  occurredAt?: Date;
  domainEventSource?: "reconcile" | "operator";
  closeAssignments?: boolean;
}>;

export type SettlePendingOperationalFailureResult = Readonly<{
  settled: boolean;
  cleanupArmed: boolean;
  status?: "Failed" | "Abandoned";
}>;

/**
 * Atomically settles a `Pending` host-owned operational agent Run to `Failed`
 * or `Abandoned`, writing `operational_terminal`, arming `operational_cleanup`
 * whenever a supervisor workspace handle has been bound, revoking run tokens,
 * releasing the assignment & slot, and emitting terminal webhook/domain events.
 */
export async function settlePendingOperationalFailureInTx(
  tx: Db,
  input: SettlePendingOperationalFailureInput,
): Promise<SettlePendingOperationalFailureResult> {
  const [run] = await tx
    .select()
    .from(runs)
    .where(eq(runs.id, input.runId))
    .for("update");
  const isCompanyFlow = run?.runKind === "flow" && run.companyId !== null;
  if (!run || run.status !== "Pending" || !isOperationalOrCompanyFlowRun(run)) {
    return { settled: false, cleanupArmed: false };
  }

  const occurredAt = input.occurredAt ?? new Date();
  const [ws] = await tx
    .select({
      id: workspaces.id,
      executionWorkspaceId: workspaces.executionWorkspaceId,
      executionHostId: workspaces.executionHostId,
      preparationAssignmentId: workspaces.preparationAssignmentId,
    })
    .from(workspaces)
    .where(
      and(
        eq(workspaces.runId, run.id),
        eq(workspaces.ownershipKind, "host_owned"),
        isNull(workspaces.removedAt),
      ),
    );

  const integrityVerdict = input.integrityVerdict ?? "unchecked";
  const integrityReasonCodes = [
    ...(input.integrityReasonCodes ?? []),
    input.reason,
  ];
  const decision = operationalTerminalDecision({
    requested: input.status,
    result: { kind: "none" },
    integrity:
      integrityVerdict === "unchecked"
        ? {
            verdict: "unchecked",
            reasonCodes: integrityReasonCodes,
          }
        : {
            verdict: integrityVerdict,
            reasonCodes: integrityReasonCodes,
            changedPaths: [],
          },
  });
  const baselineGeneration =
    run.operationalIntegrityBaseline &&
    typeof run.operationalIntegrityBaseline === "object" &&
    "generation" in run.operationalIntegrityBaseline &&
    typeof run.operationalIntegrityBaseline.generation === "number"
      ? run.operationalIntegrityBaseline.generation
      : null;

  const operationalTerminal: OperationalTerminal = {
    ...decision,
    ...(input.cause ? { cause: input.cause } : {}),
    ...(input.integrityLimit ? { integrityLimit: input.integrityLimit } : {}),
    ...(input.infrastructureFailure
      ? { infrastructureFailure: input.infrastructureFailure }
      : {}),
    baselineGeneration,
    resultRevision: null,
    evidenceIds: [],
  };

  const agentWorkspace = (run.agentWorkspace ?? "none") as AgentWorkspace;
  const operationalCleanup: OperationalCleanup | null =
    ws?.executionWorkspaceId
      ? {
          version: 1,
          resourceKind: operationalResourceKindForWorkspace(agentWorkspace),
          workspace: agentWorkspace,
          state: "armed",
          revision: 1,
          armedAt: occurredAt.toISOString(),
          attempts: 0,
          dueAt: occurredAt.toISOString(),
          errorCode: null,
          evidenceIds: [],
          removedAt: null,
          releasedAt: null,
          lease: null,
          rearmReceipt: null,
        }
      : null;

  const updated = await tx
    .update(runs)
    .set({
      status: input.status,
      endedAt: occurredAt,
      ...(run.agentKind === "operational" ? { operationalTerminal } : {}),
      ...(operationalCleanup ? { operationalCleanup } : {}),
    })
    .where(and(eq(runs.id, run.id), eq(runs.status, "Pending")))
    .returning({ id: runs.id });

  if (updated.length === 0) {
    return { settled: false, cleanupArmed: false };
  }

  await revokeAgentRunTokensForRun(run.id, tx);
  await releaseAssignmentForRun(tx, run.id, input.reason);
  if (input.closeAssignments !== false) {
    await systemCloseActiveAssignmentsForRun({
      db: tx,
      runId: run.id,
      reason: input.reason,
    });
  }
  if (
    ws &&
    !ws.executionWorkspaceId &&
    ws.executionHostId &&
    ws.preparationAssignmentId
  ) {
    const prepCommands = await tx
      .select({ state: executionCommands.state })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.runId, run.id),
          eq(executionCommands.executionHostId, ws.executionHostId),
          eq(executionCommands.executionAssignmentId, ws.preparationAssignmentId),
          eq(executionCommands.targetSessionId, ws.id),
          eq(executionCommands.kind, "workspace.prepare"),
        ),
      );
    const hasFailedPrep = prepCommands.some((c) => c.state === "failed");
    const hasSucceededPrep = prepCommands.some((c) => c.state === "succeeded");
    if (hasFailedPrep && !hasSucceededPrep) {
      await tx
        .update(workspaces)
        .set({
          removedAt: occurredAt,
          removalKind: "retention_gc",
          preservationOutcome: "not_needed",
          archivedCommit: null,
        })
        .where(and(eq(workspaces.id, ws.id), isNull(workspaces.removedAt)));
      await tx
        .update(operationalWorkspaceResources)
        .set({ removedAt: occurredAt, updatedAt: occurredAt })
        .where(
          and(
            eq(operationalWorkspaceResources.runId, run.id),
            isNull(operationalWorkspaceResources.removedAt),
          ),
        );
    }
  }

  const eventKind =
    input.status === "Abandoned" ? "run.abandoned" : "run.failed";
  if (run.projectId) {
    await emitWebhookEvent({
      db: tx,
      type: eventKind,
      projectId: run.projectId,
      runId: run.id,
      data: {
        kind: "agent",
        agentId: run.agentId,
        reason: input.reason,
      },
    });
  }
  if (run.projectId || run.companyId) {
    await emitDomainEvent({
      db: tx,
      kind: eventKind,
      ...runDomainEventScope(run),
      runId: run.id,
      taskId: run.taskId,
      actor: { type: "system", id: null },
      parentRunId: run.parentRunId,
      cause: {
        code: input.status === "Abandoned" ? null : "PRECONDITION",
        reason: input.reason,
        source:
          input.domainEventSource ??
          (input.status === "Failed"
            ? isCompanyFlow
              ? "graph"
              : "agent"
            : "reconcile"),
      },
      payload: {
        runId: run.id,
        taskId: run.taskId,
        flowId: run.flowId,
        runKind: run.runKind,
        reason: input.reason,
        ...(input.status === "Failed"
          ? { failurePhase: "before_dispatch" }
          : {}),
      },
    });
  }

  operationalLaunchLog.info(
    {
      runId: run.id,
      status: input.status,
      reason: input.reason,
      cleanupArmed: operationalCleanup !== null,
    },
    "settled pending operational agent run failure",
  );

  return {
    settled: true,
    cleanupArmed: operationalCleanup !== null,
    status: input.status,
  };
}
