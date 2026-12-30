import "server-only";

import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { RunnerResolution } from "@/lib/acp-runners/resolve";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import type { AcceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import type { TaskQualificationLaunchSnapshot } from "@/lib/tasks/qualification-types";
import type {
  AdmissionLaunchInput,
  AdmissionPreflightContext,
  AdmissionSpecialistAssignment,
  AgentRetryIntent,
} from "./admission-types";
import type { AgentEventClaim } from "./event-claims";
import type {
  AgentTriggerSource,
  AllocatedAgentRunResult,
  LaunchAgentRunInput,
  LaunchAgentRunResult,
  LoadedAgentContext,
} from "./launch-types";

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";

import { and, eq } from "drizzle-orm";
import pino from "pino";

import {
  buildAdmittedRunRow,
  buildConsensusTaskAdmission,
  eventWinner,
  loadDefaultTaskAdmission,
  nativeAgentLaunchInput,
  persistAdmittedAgentRunTx,
} from "./admission-persist";
import { acceptedAgentIsolation, preflightAgentIsolation } from "./admission-isolation";
import { allocateLocalWorktreeIfNeeded } from "./admission-worktree";
import { settleUndispatchedAgentFailure } from "./create-failure";
import { lockAgentEventClaim, withEventAllocation } from "./event-claims";
import { launchAgentDrivenFlowRun } from "./flow-agent-launch";
import {
  createAgentFlowTaskLaunchSource,
  createStandaloneAgentTaskLaunchSource,
} from "./flow-launch-authority";
import {
  loadAgentContext,
  resolveAgentContextExecutionPolicy,
  resolveRunnerForAgent,
} from "./launch-runtime";
import { consensusDraftPayload } from "./prompt-builder";
import { startAgentSession } from "./session-driver";
import {
  agentWorkdirPath,
  sharedAgentWorktreesDirectory,
} from "./workspace-paths";
import { resolveWorkspaceRefCommittish } from "./workspace-ref-local";

import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { maxAgentChainDepth } from "@/lib/instance-config";
import {
  resolveAgentChainDepth,
  resolveProjectEventChainDepth,
} from "@/lib/agents/chain-depth";
import { resolveAgentConfig } from "@/lib/agents/config";
import { OPERATIONAL_EVIDENCE_CONTRACT } from "@/lib/agents/kind";
import { withAgentMaterializationLock } from "@/lib/agents/materialization-manifest";
import {
  allowsOperationalAutoPlacement,
  assertOperationalAdapterResumeSupported,
  assertRemoteOperationalHostCapable,
  assertRemoteOperationalProfileSupported,
  compileOperationalPlacementDemand,
  operationalLaunchLog,
  operationalRequiresSessionResume,
} from "@/lib/agents/operational-remote-launch";
import { retryDigest } from "@/lib/agents/retry-digest";
import { retryRefusal } from "@/lib/agents/retry-guards";
import { assertAgentRetryClaim } from "@/lib/agents/retry-ownership";
import { assertNativeSubagentPolicySupported } from "@/lib/agents/execution-policy";
import {
  resolveAgentMcpAuthorityView,
  resolveAgentToolEnforcementProfile,
} from "@/lib/agents/tool-authority";
import { connectedAgentMcpRefs } from "@/lib/agents/project-instance-profile";
import { readPackageMcpScopes } from "@/lib/packages/mcp-scope";
import { loadTaskAgentAttachmentAdditionalMcpRefs } from "@/lib/tasks/agent-attachment-digest";
import { assertReadOnlySessionEvidence } from "@/lib/agents/runner-readonly-evidence";
import { parseScheduledRequestSnapshot } from "@/lib/agents/scheduled-request";
import { loadAgentBudgetRestartRequest } from "@/lib/agents/scheduled-request-lineage";
import {
  assertScheduledRequestMatches,
  loadCronLaunchEvidence,
} from "@/lib/agents/scheduled-request-store";
import {
  assertNativeWorkspaceMode,
  assertLegacySharedWorkspace,
} from "@/lib/brain/knowledge-workspace-policy";
import { assertLocalContextSources } from "@/lib/context-mounts/service";
import { getDb } from "@/lib/db/client";
import { runs } from "@/lib/db/schema";
import {
  assertProjectAutomationSourceAvailable,
  scratchAutomationTriggerRunId,
} from "@/lib/domain-events/project-automation";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { localHost } from "@/lib/execution-host";
import { readDraftSource } from "@/lib/execution-host/consensus-draft-workspace";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  acceptServerTaskLaunch,
  serverTaskLaunchRequest,
} from "@/lib/tasks/launch-intent";
import { findServerTaskLaunch } from "@/lib/tasks/launch-server-source";
import {
  effectiveTaskLaunchHostId,
  interactiveProjectPlacementPolicy,
  prepareInteractiveProjectPlacement,
} from "@/lib/execution-host/project-placement";
import { assertBoundTaskLaunchHost } from "@/lib/execution-host/project-preference";
import { assertOperationalWorkloadReadiness } from "@/lib/execution-host/project-run-readiness";
import { hostForSelection } from "@/lib/execution-host/resolver";
import {
  configuredSelectedExecutionEndpoint,
  selectedEndpointAllowsProject,
} from "@/lib/execution-host/selected-endpoint";
import { readAddressedSharedRoot } from "@/lib/execution-host/workspace-preparation";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
import {
  assertLaunchIsolationBeforePreparation,
  requireProtectedRunnerReadiness,
  refuseUnqualifiedCompanion,
} from "@/lib/execution-isolation/preflight";
import {
  assertConsensusDraftAdmission,
  assertPreparedConsensusDraftAdmission,
} from "@/lib/flows/graph/consensus/admission";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { requireLocalProjectPath } from "@/lib/project-source";
import { startAllocatedRun } from "@/lib/scheduler/start-allocated-run";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { assertAcceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import { qualificationSource } from "@/lib/tasks/qualification-source";
import { resolveBaseCommit, statusPorcelain } from "@/lib/worktree";

export { resolveWorkspaceRefCommittish };

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

type ValidatedProvenance =
  | Readonly<{ earlyResult: AllocatedAgentRunResult }>
  | Readonly<{
      earlyResult?: undefined;
      input: AdmissionLaunchInput;
      launchInput: AdmissionLaunchInput;
      acceptedExecution?: AcceptedTaskAgentLaunchExecution;
      ctx: LoadedAgentContext;
      nativeInput: Awaited<ReturnType<typeof nativeAgentLaunchInput>>;
      retryIntent: AgentRetryIntent | null;
      replacement: AdmissionPreflightContext["replacement"];
      replacementEvent: AdmissionPreflightContext["replacementEvent"];
      specialistAssignment: AdmissionSpecialistAssignment | undefined;
      eventClaim: AgentEventClaim | null;
      scheduledRequestSnapshot: AdmissionPreflightContext["scheduledRequestSnapshot"];
      cronEvidence: AdmissionPreflightContext["cronEvidence"];
    }>;

export function launchAgentRun(
  input: LaunchAgentRunInput & Readonly<{ taskId?: null | undefined }>,
): Promise<AllocatedAgentRunResult>;
export function launchAgentRun(
  input: LaunchAgentRunInput,
): Promise<LaunchAgentRunResult>;
export async function launchAgentRun(
  input: LaunchAgentRunInput,
): Promise<LaunchAgentRunResult> {
  const db = (input.db ?? getDb()) as ExecutionDb;

  if (
    input.externalAdmission &&
    (input.taskId ||
      !input.runId ||
      input.trigger.source !== "manual" ||
      input.retryClaim ||
      input.specialistAssignment)
  )
    throw new MaisterError("CONFIG", "Invalid external standalone admission");
  if (input.taskId) {
    await nativeAgentLaunchInput(db, input);
    const context = await loadAgentContext(db, input);

    if (context.effective.parsed.kind === "code_delivery") {
      if (input.retryClaim)
        throw new MaisterError(
          "PRECONDITION",
          "Task-bound retry requires a fresh current task launch decision",
          { details: { reason: "retry_launch_upgrade_required" } },
        );
      const sourceInput = { ...input, taskId: input.taskId };
      const source = context.effective.parsed.flow
        ? await createAgentFlowTaskLaunchSource(db, sourceInput)
        : await createStandaloneAgentTaskLaunchSource(db, sourceInput);
      const key = `agent_trigger:${source.snapshot.id}`;
      const existing = await findServerTaskLaunch(db, source.snapshot, key);
      const receipt =
        existing ??
        (await acceptServerTaskLaunch(
          db,
          source,
          await serverTaskLaunchRequest(db, source, {
            taskId: input.taskId,
            agentId: input.agentId,
            ...(source.snapshot.agentWorkspace
              ? { workspace: source.snapshot.agentWorkspace }
              : {}),
            ...(input.launchOverrideRunnerId
              ? { runnerId: input.launchOverrideRunnerId }
              : {}),
            ...(input.brainContext !== undefined
              ? { brainContext: input.brainContext }
              : {}),
          }),
          key,
          input.taskLaunchAudit,
        ));

      if (existing && input.taskLaunchAudit) {
        const audit = input.taskLaunchAudit;

        await db.transaction(async (tx: ExecutionDb) => {
          const replay = await findServerTaskLaunch(tx, source.snapshot, key);

          if (!replay)
            throw new MaisterError(
              "CONFLICT",
              "Accepted agent launch changed before its replay audit",
              { details: { reason: "launch_state_changed" } },
            );
          await audit.recordSuccessAudit(tx, replay);
        });
      }

      return { queued: true, receipt };
    }
  }

  return launchAgentRunWithAdmission(input);
}

/** Only the durable accepted execution constructor can enter this allocation seam. */
export async function launchAcceptedTaskAgentRun(
  execution: AcceptedTaskAgentLaunchExecution,
  dbHandle: ExecutionDb | NodePgDatabase,
): Promise<void> {
  const db = dbHandle as ExecutionDb;

  assertAcceptedTaskAgentLaunchExecution(execution);
  await execution.assertCurrent(db);
  const provenance = execution.settings.serverExecution?.execution;
  const parentRunId =
    execution.intent.basis.kind === "execution_child"
      ? execution.intent.basis.parent.parentRunId
      : (provenance?.parentRunId ?? null);

  if (provenance?.parentRunId && provenance.parentRunId !== parentRunId)
    throw new MaisterError(
      "PRECONDITION",
      "Accepted agent parent differs from its admitted execution scope",
      { details: { reason: "launch_source_changed" } },
    );
  const [parent] = parentRunId
    ? await db
        .select()
        .from(runs)
        .where(
          and(
            eq(runs.id, parentRunId),
            eq(runs.projectId, execution.intent.projectId),
          ),
        )
    : [];

  if (parentRunId && !parent)
    throw new MaisterError(
      "PRECONDITION",
      "Accepted agent parent is unavailable",
      { details: { reason: "qualification_parent_unavailable" } },
    );
  const rootRunId = parent ? (parent.rootRunId ?? parent.id) : null;

  if (provenance?.rootRunId && provenance.rootRunId !== rootRunId)
    throw new MaisterError(
      "PRECONDITION",
      "Accepted agent root differs from its admitted execution scope",
      { details: { reason: "launch_source_changed" } },
    );
  const source = provenance?.triggerSource ?? "manual";

  if (!["manual", "cron", "domain_event", "webhook", "flow"].includes(source))
    throw new MaisterError(
      "PRECONDITION",
      "Accepted agent trigger provenance is unsupported",
      { details: { reason: "launch_source_snapshot_incomplete" } },
    );
  const result = await launchAgentRunWithAdmission({
    agentId: execution.settings.agentId,
    projectId: execution.intent.projectId,
    taskId: execution.intent.taskId,
    workspace: execution.settings.workspace,
    launchOverrideRunnerId: execution.settings.sessions[0].runnerId,
    runId: execution.claim.identity.runId,
    brainContext: execution.settings.brainContext,
    parentRunId,
    rootRunId,
    launchMode: provenance?.launchMode,
    resultContract: provenance?.resultContract,
    persistent: provenance?.persistent,
    addressableKey: provenance?.addressableKey,
    workspaceMode: provenance?.workspaceMode,
    ...(provenance?.nativeInput ? { nativeInput: provenance.nativeInput } : {}),
    ...(provenance?.specialistAssignment
      ? { specialistAssignment: provenance.specialistAssignment }
      : {}),
    trigger: {
      source: source as AgentTriggerSource,
      eventId: provenance?.triggerEventId ?? null,
      payload: provenance?.triggerPayload ?? null,
    },
    scheduledRequestSnapshot:
      provenance?.scheduledRequestSnapshot ??
      execution.settings.relaunchSource?.scheduledRequestSnapshot ??
      null,
    agentScheduleId: provenance?.agentScheduleId ?? null,
    db,
    acceptedExecution: execution,
  });

  if ("deduped" in result)
    throw new MaisterError(
      "CONFLICT",
      "Accepted agent allocation did not bind its run",
      { details: { reason: "launch_worker_fenced" } },
    );
}

/** A consensus node lends one immutable participant turn, never authority for a new root task launch. */
export async function launchConsensusDraftAgentRun(
  input: LaunchAgentRunInput,
  admission: ConsensusDraftAdmission | null,
  childDispatchDb: ExecutionDb | NodePgDatabase,
): Promise<AllocatedAgentRunResult> {
  if (admission) assertPreparedConsensusDraftAdmission(admission);
  if (
    (input.taskId != null) !== (admission !== null) ||
    !input.parentRunId ||
    !input.rootRunId ||
    input.trigger.source !== "flow" ||
    input.workspace !== "repo_read" ||
    input.persistent ||
    input.workspaceMode === "shared" ||
    input.retryClaim ||
    input.agentTriggerReservation ||
    input.resultContract
  )
    throw new MaisterError(
      "PRECONDITION",
      "Consensus draft launch differs from its admitted participant",
      { details: { reason: "consensus_child_scope_changed" } },
    );
  const db = (input.db ?? getDb()) as ExecutionDb;

  if (admission)
    await assertConsensusDraftAdmission(db, admission.snapshot, {
      projectId: input.projectId,
      taskId: input.taskId ?? null,
      parentRunId: input.parentRunId ?? null,
      rootRunId: input.rootRunId ?? null,
      agentId: input.agentId,
      triggerPayload: input.trigger.payload ?? null,
    });

  return launchAgentRunWithAdmission({
    ...input,
    db,
    consensusAdmission: admission ?? undefined,
    consensusDispatchDb: childDispatchDb,
  });
}

/**
 * Stage (a): verify upgrade fence, scheduled/cron/budget-restart provenance,
 * delegated/shared/retry invariants, event claim dedup, and flow-agent diversion.
 */
async function validateAdmissionProvenance(
  db: ExecutionDb,
  input: AdmissionLaunchInput,
): Promise<ValidatedProvenance> {
  const acceptedExecution = input.acceptedExecution;

  if (acceptedExecution)
    assertAcceptedTaskAgentLaunchExecution(acceptedExecution);
  if (input.consensusAdmission)
    assertPreparedConsensusDraftAdmission(input.consensusAdmission);
  // D9 step 2: refuse before the trigger claims a run row or a worktree.
  assertUpgradeMaintenanceAllows("run_admission");

  if (
    input.agentTriggerReservation &&
    (input.trigger.source !== "cron" ||
      (input.runId != null &&
        input.runId !== input.agentTriggerReservation.runId))
  ) {
    throw new MaisterError(
      "CONFLICT",
      "Cron reservation cannot be used by this launch",
    );
  }
  const cronEvidence = input.agentTriggerReservation
    ? await loadCronLaunchEvidence(db, {
        agentId: input.agentId,
        projectId: input.projectId,
        reservation: input.agentTriggerReservation,
      })
    : null;

  if (cronEvidence && input.scheduledRequestSnapshot !== undefined) {
    assertScheduledRequestMatches(
      cronEvidence.snapshot,
      parseScheduledRequestSnapshot(input.scheduledRequestSnapshot),
    );
  }
  if (cronEvidence?.receipt) return { earlyResult: cronEvidence.receipt };
  const scheduledRequestSnapshot = cronEvidence
    ? cronEvidence.snapshot
    : parseScheduledRequestSnapshot(input.scheduledRequestSnapshot);

  const budgetRestart =
    input.trigger.source === "manual" &&
    input.trigger.payload?.kind === "budget_restart";

  if (
    scheduledRequestSnapshot &&
    !cronEvidence &&
    !input.retryClaim &&
    input.trigger.source !== "cron" &&
    !budgetRestart
  ) {
    throw new MaisterError(
      "CONFIG",
      "Scheduled request requires an authorized invocation source",
    );
  }
  if (scheduledRequestSnapshot && budgetRestart) {
    const sourceRunId = input.trigger.payload?.oldRunId;

    if (typeof sourceRunId !== "string")
      throw new MaisterError(
        "PRECONDITION",
        "Budget restart source is missing",
      );
    const originalRequest = await loadAgentBudgetRestartRequest(db, {
      sourceRunId,
      projectId: input.projectId,
      taskId: input.taskId ?? null,
      agentId: input.agentId,
    });

    assertScheduledRequestMatches(originalRequest, scheduledRequestSnapshot);
  }
  const launchInput = { ...input, scheduledRequestSnapshot };
  const currentContext =
    acceptedExecution?.runtime ?? (await loadAgentContext(db, input));
  const nativeInput = await nativeAgentLaunchInput(db, input);

  if (
    input.delegatedWork &&
    (!input.runId ||
      !input.parentRunId ||
      !input.rootRunId ||
      !nativeInput ||
      input.workspace !== "none" ||
      input.workspaceMode === "shared" ||
      input.taskId ||
      input.persistent ||
      input.addressableKey ||
      input.retryClaim ||
      input.agentTriggerReservation ||
      input.specialistAssignment ||
      acceptedExecution ||
      input.trigger.source !== "manual" ||
      input.trigger.eventId != null)
  )
    throw new MaisterError(
      "CONFIG",
      "Project delegated work requires an exact repository-free child reservation",
    );

  if (input.specialistAssignment && (input.parentRunId || nativeInput))
    throw new MaisterError(
      "CONFIG",
      "Project assignment admission requires its explicit standalone entry; delegation and coordinator Flows use their own bounded admission",
    );

  if (input.workspaceMode === "shared")
    await assertLegacySharedWorkspace(db, {
      projectId: input.projectId,
      parentRunId: input.parentRunId ?? input.rootRunId ?? null,
      resultContract: input.resultContract ?? null,
      nativeInput,
    });
  const retryIntent = input.retryClaim
    ? await db.transaction((tx) => assertAgentRetryClaim(tx, input.retryClaim!))
    : null;
  const replacement =
    retryIntent?.recipe.version === 2
      ? retryIntent.recipe.replacement
      : undefined;
  const replacementEvent = replacement?.event ?? replacement?.comment;
  const replacementSource = replacement?.cron ?? replacementEvent;
  const specialistAssignment =
    replacement && retryIntent?.actorUserId
      ? {
          assignmentId: replacement.assignmentId,
          inputRevision: replacement.inputRevision,
          expectedRevision: replacement.assignmentRevision,
          userId: retryIntent.actorUserId,
          ...(replacementSource ? { source: replacementSource } : {}),
        }
      : input.specialistAssignment;
  const ctx: LoadedAgentContext = retryIntent
    ? {
        ...currentContext,
        effective: retryIntent.recipe.definition,
        project: {
          ...currentContext.project,
          mainBranch: retryIntent.recipe.project.mainBranch,
          branchPrefix: retryIntent.recipe.project.branchPrefix,
        },
        link: {
          ...currentContext.link,
          branchBase: retryIntent.recipe.project.branchBase,
        },
      }
    : currentContext;

  if (
    ctx.effective.parsed.completion?.contract === OPERATIONAL_EVIDENCE_CONTRACT
  )
    assertNativeWorkspaceMode(input.workspaceMode);

  if (retryIntent)
    assertScheduledRequestMatches(
      scheduledRequestSnapshot,
      parseScheduledRequestSnapshot(
        retryIntent.recipe.scheduledRequestSnapshot,
      ),
    );

  if (input.trigger.source === "domain_event" && input.trigger.eventId != null)
    await assertProjectAutomationSourceAvailable(
      db,
      input.projectId,
      input.trigger.eventId,
      scratchAutomationTriggerRunId(input.trigger.payload),
    );

  if (input.userId && !specialistAssignment) {
    await assertTaskLaunchUserAuthority(db, input.projectId, input.userId, [
      "launchRun",
    ]);
  }

  const eventClaim: AgentEventClaim | null =
    input.trigger.eventId == null
      ? null
      : await db.transaction((tx) => lockAgentEventClaim(tx, input));

  if (eventClaim?.runId && !replacementEvent)
    return { earlyResult: eventWinner(eventClaim) };

  // M39 (ADR-106): branch on the flow_ref discriminant BEFORE the standalone
  // routing — an agent that declares a same-package flow drives that flow
  // (run_kind='flow', persona on every ai_coding node), not a standalone session.
  if (ctx.effective.parsed.flow) {
    await assertLaunchIsolationBeforePreparation(db, {
      projectId: input.projectId,
      capture: acceptedAgentIsolation(acceptedExecution),
      allowOptionalCapture: !acceptedExecution,
    });
    if (input.consensusDispatchDb)
      throw new MaisterError(
        "PRECONDITION",
        "Consensus drafts require a standalone agent participant",
        { details: { reason: "consensus_participant_changed" } },
      );

    if (input.externalAdmission)
      throw new MaisterError("PRECONDITION", "A Flow requires a task launch");
    if (!eventClaim)
      return {
        earlyResult: await launchAgentDrivenFlowRun(db, ctx, launchInput),
      };
    const allocated = await withEventAllocation(
      db,
      input,
      eventClaim.id,
      async (connection, locked) => {
        if (locked.runId) return eventWinner(locked);

        return launchAgentDrivenFlowRun(
          connection,
          ctx,
          launchInput,
          locked.id,
        );
      },
    );

    if ("startAfterCommit" in allocated && allocated.startAfterCommit) {
      const { startAllocatedFlow } = await import("@/lib/services/runs");

      return { earlyResult: await startAllocatedFlow(db, allocated.runId) };
    }

    return { earlyResult: allocated };
  }

  return {
    input,
    launchInput,
    acceptedExecution,
    ctx,
    nativeInput,
    retryIntent,
    replacement,
    replacementEvent,
    specialistAssignment,
    eventClaim,
    scheduledRequestSnapshot,
    cronEvidence,
  };
}

type RunnerAndTaskResolution = Pick<
  AdmissionPreflightContext,
  | "participant"
  | "draftIdentity"
  | "draftSource"
  | "isShared"
  | "sharedRoot"
  | "placementPolicy"
  | "resolution"
  | "taskAdmission"
  | "runId"
  | "workspace"
  | "isolation"
>;

type PlacementResolution = RunnerAndTaskResolution &
  Pick<
    AdmissionPreflightContext,
    | "runnerIds"
    | "previewConfig"
    | "workspaceDemand"
    | "inheritedPlacement"
    | "interactivePlacement"
    | "hostPreparesWorkspace"
  > &
  Readonly<{
    selectedHost: Awaited<ReturnType<typeof hostForSelection>> | null;
  }>;

/**
 * Stage (b1a): resolve draft/shared root, runner, task admission, workspace mode,
 * and persistent/shared invariants.
 */
async function resolveRunnerAndTaskAdmission(
  db: ExecutionDb,
  provenance: Extract<ValidatedProvenance, { earlyResult?: undefined }>,
): Promise<RunnerAndTaskResolution> {
  const { input, acceptedExecution, ctx, retryIntent } = provenance;
  const participant = input.consensusDispatchDb
    ? consensusDraftPayload({ triggerPayload: input.trigger.payload })
    : null;

  if (input.consensusDispatchDb && participant?.participantKind !== "agent")
    throw new MaisterError(
      "PRECONDITION",
      "Consensus agent participant identity is required",
    );
  const draftIdentity =
    participant && input.parentRunId && input.rootRunId
      ? {
          projectId: input.projectId,
          parentRunId: input.parentRunId,
          rootRunId: input.rootRunId,
          taskId: input.taskId ?? null,
          nodeId: participant.nodeId,
          participantId: participant.participantId,
          nodeAttemptId: participant.nodeAttemptId,
        }
      : null;
  const draftSource = draftIdentity
    ? await readDraftSource(db, draftIdentity)
    : null;
  const isShared =
    input.workspaceMode === "shared" &&
    input.rootRunId != null &&
    (input.workspace ?? ctx.effective.parsed.workspace) === "worktree";
  const sharedRoot =
    isShared && input.rootRunId
      ? await readAddressedSharedRoot(db, input.rootRunId)
      : null;
  // Standalone manual launches and all authorized operational launch origins
  // (manual, cron, domain_event, webhook, flow, task-triggered, specialist
  // assignment, independent delegated children) opt into automatic placement
  // unless bound to a shared worktree or consensus parent.
  const allowAutoPlacement = allowsOperationalAutoPlacement({
    kind: ctx.effective.parsed.kind,
    triggerSource: input.trigger.source,
    taskId: input.taskId,
    parentRunId: input.parentRunId,
    workspaceMode: input.workspaceMode,
    hasConsensusAdmission: Boolean(input.consensusAdmission),
  });
  const placementPolicy =
    !draftSource &&
    !acceptedExecution &&
    (ctx.effective.parsed.kind === "code_delivery" ||
      ctx.effective.parsed.kind === "operational")
      ? (input.placement ??
        (await interactiveProjectPlacementPolicy(db, {
          ...ctx.project,
          defaultExecutionHostId:
            sharedRoot?.executionHostId ?? ctx.project.defaultExecutionHostId,
          executionHostAutoPlacement:
            allowAutoPlacement && ctx.project.executionHostAutoPlacement,
        })))
      : null;
  const currentResolution =
    acceptedExecution?.runtime.resolution ??
    (await resolveRunnerForAgent(
      db,
      ctx,
      input.launchOverrideRunnerId,
      input.workspace ?? ctx.effective.parsed.workspace,
      placementPolicy || draftSource?.host.kind === "outbound"
        ? await loadAddressedRunnerCatalog(db)
        : undefined,
    ));

  const resolution: RunnerResolution = retryIntent
    ? {
        runnerId: retryIntent.recipe.runner.id,
        runnerResolutionTier: "launchOverride",
        capabilityAgent: retryIntent.recipe.runner.capabilityAgent,
        runnerSnapshot: retryIntent.recipe.runner,
      }
    : currentResolution;

  if (
    input.consensusAdmission &&
    (ctx.effective.parsed.flow ||
      resolution.runnerId !== input.consensusAdmission.snapshot.parent.runnerId)
  )
    throw new MaisterError(
      "PRECONDITION",
      "Consensus participant runner or target changed",
      { details: { reason: "consensus_participant_changed" } },
    );
  // M37 (ADR-100): a delegated workspace override wins over the definition.
  const workspace = input.workspace ?? ctx.effective.parsed.workspace;
  const isolation = await preflightAgentIsolation(db, provenance, {
    resolution,
    draftSource,
    workspace,
  });
  const consensusAdmission = input.consensusAdmission;
  const taskAdmission =
    acceptedExecution?.admission ??
    (consensusAdmission
      ? buildConsensusTaskAdmission(consensusAdmission, input)
      : null) ??
    (await loadDefaultTaskAdmission(db, input, ctx));

  if (
    ctx.effective.parsed.taskQualification?.role === "qualifier" &&
    !input.taskId
  ) {
    throw new MaisterError(
      "PRECONDITION",
      "A qualifier must bind a project task",
      { details: { reason: "qualification_task_required" } },
    );
  }
  const runId =
    input.agentTriggerReservation?.runId ?? input.runId ?? randomUUID();

  // M37 Phase 8 (ADR-099): a persistent child must carry an addressable_key —
  // it is the re-message handle. Uniqueness within the tree is enforced by the
  // partial index (mapped to CONFLICT below); this guards the NOT-NULL contract
  // before any side effect.
  if (input.persistent && !input.addressableKey) {
    throw new MaisterError(
      "CONFIG",
      "a persistent child requires an addressableKey",
    );
  }

  // M37 Phase 10 (ADR-099): a shared worktree is keyed by the tree root, so a
  // top-level run (no rootRunId) has no tree to share. Refuse before any side
  // effect.
  if (input.workspaceMode === "shared" && !input.rootRunId) {
    throw new MaisterError(
      "CONFIG",
      "workspaceMode=shared requires a delegated child with a rootRunId — a top-level run cannot share a tree",
    );
  }

  // M37 Phase 8 (ADR-099): the addressable_key must be free within the
  // orchestrator tree. The child's tree root is rootRunId (always set for a
  // delegated persistent child) else its own id. This pre-check is the common
  // path; the partial unique index is the race backstop (23505 → CONFLICT).
  if (input.persistent && input.addressableKey) {
    const treeRoot = input.rootRunId ?? runId;
    const keyClash = await db
      .select({ id: runs.id })
      .from(runs)
      .where(
        and(
          eq(runs.rootRunId, treeRoot),
          eq(runs.addressableKey, input.addressableKey),
          eq(runs.persistent, true),
        ),
      );

    if (keyClash[0]) {
      throw new MaisterError(
        "CONFLICT",
        `a persistent child with addressableKey "${input.addressableKey}" already exists in this orchestrator tree`,
      );
    }
  }

  return {
    participant,
    draftIdentity,
    draftSource,
    isShared,
    sharedRoot,
    placementPolicy,
    resolution,
    isolation,
    taskAdmission,
    runId,
    workspace,
  };
}

/**
 * Stage (b1b): compute operational demand, prepare interactive placement, and
 * validate selected execution host & local repository prerequisites.
 */
async function resolveExecutionHostAndPolicy(
  db: ExecutionDb,
  provenance: Extract<ValidatedProvenance, { earlyResult?: undefined }>,
  runnerAndTask: RunnerAndTaskResolution,
): Promise<PlacementResolution | { earlyResult: AllocatedAgentRunResult }> {
  const { input, acceptedExecution, ctx, retryIntent } = provenance;
  const { draftSource, sharedRoot, placementPolicy, resolution, workspace } =
    runnerAndTask;

  const { acceptedIsolation, hostObservation, operationalIsolation, standaloneCronAdmission } =
    runnerAndTask.isolation;
  const runnerIds = [resolution.runnerId];
  const previewExecutionPolicy =
    acceptedExecution?.settings.executionPolicy ??
    retryIntent?.recipe.policy ??
    resolveAgentContextExecutionPolicy(ctx);
  const previewConfig =
    acceptedExecution?.configuration ??
    retryIntent?.recipe.configuration ??
    resolveAgentConfig(
      ctx.effective.parsed.config,
      (ctx.link.config as Record<string, unknown> | null) ?? null,
    );
  const requireOperationalSessionResume =
    ctx.effective.parsed.kind === "operational" &&
    operationalRequiresSessionResume({
      definition: ctx.effective.parsed,
      resolvedConfig: previewConfig,
      executionPolicy: previewExecutionPolicy,
    });
  const workspaceDemand =
    ctx.effective.parsed.kind === "operational"
      ? compileOperationalPlacementDemand({
          agentId: input.agentId,
          workspace,
          requireSessionResume: requireOperationalSessionResume,
          isolation: acceptedIsolation,
        })
      : { agentId: input.agentId, readOnlyCheckout: workspace === "repo_read" };

  if (
    ctx.effective.parsed.kind === "operational" &&
    (placementPolicy !== null || ctx.project.sourceKind === "remote")
  ) {
    operationalLaunchLog.debug(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        workspace,
        policyKind: placementPolicy?.kind ?? null,
        requiresRepositorySource: workspace !== "none",
      },
      "compiled remote operational placement demand",
    );
    assertRemoteOperationalProfileSupported({
      agentId: input.agentId,
      workspace,
      definition: ctx.effective.parsed,
      persistent: input.persistent,
      workspaceMode: input.workspaceMode,
    });
  }
  // A delegated writer queues on the root owner. Charging it before the
  // parent can park would deadlock a one-slot supervisor.
  const inheritedPlacement = Boolean(sharedRoot && !acceptedExecution);
  let interactivePlacement: Awaited<
    ReturnType<typeof prepareInteractiveProjectPlacement>
  > | null = null;

  if (placementPolicy && !inheritedPlacement) {
    try {
      interactivePlacement = await prepareInteractiveProjectPlacement(
        db,
        ctx.project,
        runnerIds,
        placementPolicy,
        workspaceDemand,
      );
    } catch (error) {
      if (
        standaloneCronAdmission &&
        isMaisterError(error) &&
        error.details?.reason === "launch_execution_host_capacity"
      ) {
        const [original] = await db
          .select({ id: runs.id })
          .from(runs)
          .where(eq(runs.id, standaloneCronAdmission.reservation.runId));

        if (original) {
          const { receipt } = await loadCronLaunchEvidence(
            db,
            standaloneCronAdmission,
          );

          if (receipt) return { earlyResult: receipt };
        }
      }
      throw error;
    }
  }
  const selectedHostId =
    draftSource?.host.id ??
    sharedRoot?.executionHostId ??
    (acceptedExecution
      ? effectiveTaskLaunchHostId(acceptedExecution.intent)
      : (interactivePlacement?.hostId ?? ctx.project.defaultExecutionHostId));

  if (ctx.project.sourceKind === "remote" && !selectedHostId)
    throw new MaisterError(
      "PRECONDITION",
      "The project has no selected supervisor",
      {
        details: { reason: "project_binding_required" },
      },
    );
  const selectedHost = selectedHostId
    ? await hostForSelection(db, selectedHostId, hostObservation)
    : configuredSelectedExecutionEndpoint() &&
        selectedEndpointAllowsProject(input.projectId)
      ? await localHost({ db, force: true, ...hostObservation })
      : null;

  if (
    selectedHost?.kind === "local_direct" &&
    ctx.project.sourceKind === "remote"
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The remote project requires a bound outbound supervisor",
      {
        details: { reason: "project_binding_required" },
      },
    );
  if (
    selectedHost?.kind === "local_direct" &&
    !selectedEndpointAllowsProject(input.projectId, selectedHost.hostKey)
  )
    throw new MaisterError(
      "PRECONDITION",
      "The selected execution host is not eligible for this project",
      {
        details: { reason: "host_ineligible" },
      },
    );
  if (
    selectedHost?.kind === "outbound" &&
    !acceptedExecution &&
    draftSource?.host.id !== selectedHost.id &&
    sharedRoot?.executionHostId !== selectedHost.id &&
    interactivePlacement?.hostId !== selectedHost.id
  )
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The selected host needs a project placement",
      {
        details: { reason: "project_binding_required" },
      },
    );
  const hostPreparesWorkspace =
    selectedHost !== null && usesHostWorkspacePreparation(selectedHost);

  if (operationalIsolation && (!hostPreparesWorkspace || selectedHost?.kind !== "local_direct"))
    refuseUnqualifiedCompanion("runner_smoke");
  if (!hostPreparesWorkspace) {
    requireLocalProjectPath(ctx.project.repoPath, "agents/launch");
    await assertLocalContextSources(db, ctx.link.contextRepos);
  }
  if (
    input.externalAdmission &&
    workspace === "worktree" &&
    !hostPreparesWorkspace
  )
    throw new MaisterError(
      "PRECONDITION",
      "Review local workspace creation in Web",
      { details: { reason: "external_workspace_review_required" } },
    );
  if (hostPreparesWorkspace && ctx.effective.parsed.kind === "operational") {
    assertRemoteOperationalProfileSupported({
      agentId: input.agentId,
      workspace,
      definition: ctx.effective.parsed,
      persistent: input.persistent,
      workspaceMode: input.workspaceMode,
    });
    if (requireOperationalSessionResume) {
      assertOperationalAdapterResumeSupported(
        resolution.runnerSnapshot.adapter,
      );
    }
    if (selectedHost && selectedHost.kind === "local_direct") {
      assertRemoteOperationalHostCapable(selectedHost, null, {
        requireWorktreeBranch: workspace === "worktree",
      });
    }
  }

  return {
    ...runnerAndTask,
    runnerIds,
    previewConfig,
    workspaceDemand,
    inheritedPlacement,
    interactivePlacement,
    hostPreparesWorkspace,
    selectedHost,
  };
}

/**
 * Stage (b2): verify chain-depth cap, host readiness & fresh diagnostics,
 * qualification source snapshot, and repo_read baseline cleanliness/ref.
 */
async function preflightHostReadinessAndSource(
  db: ExecutionDb,
  provenance: Extract<ValidatedProvenance, { earlyResult?: undefined }>,
  placement: PlacementResolution,
): Promise<AdmissionPreflightContext> {
  const {
    input,
    acceptedExecution,
    ctx,
    retryIntent,
    replacement,
    specialistAssignment,
  } = provenance;
  const {
    resolution,
    runId,
    workspace,
    previewConfig,
    hostPreparesWorkspace,
    selectedHost,
  } = placement;
  const { protectedLaunch, hostObservation, acceptedIsolation } = placement.isolation;

  // ADR-156 D7: snapshotted at launch and NEVER re-derived — the enforcement
  // path must read what this run actually spent, not a projection that can
  // drift. Resolved BEFORE worktree allocation so repeated refusals never leak.
  const chain =
    specialistAssignment?.source?.kind === "event"
      ? await resolveProjectEventChainDepth(
          db,
          input.projectId,
          specialistAssignment.source.eventId,
        )
      : await resolveAgentChainDepth({ trigger: input.trigger, db });

  if (chain.atCap) {
    log.warn(
      {
        agentId: input.agentId,
        projectId: input.projectId,
        depth: chain.depth,
        cap: maxAgentChainDepth(),
        triggerEventId: input.trigger.eventId ?? null,
      },
      "agent launch refused: agent chain depth exhausted",
    );
    throw new MaisterError(
      "PRECONDITION",
      `agent "${input.agentId}": agent chain depth exhausted (${chain.depth} > ${maxAgentChainDepth()})`,
    );
  }

  // ADR-166 D1: the registered local execution host is the readiness gate —
  // unreachable/refused surfaces as EXECUTOR_UNAVAILABLE before any worktree
  // or row exists. The host row is what the launch tx places the run on.
  const placementHost = selectedHost ?? (await localHost({ db, ...hostObservation }));

  assertBoundTaskLaunchHost(
    acceptedExecution
      ? effectiveTaskLaunchHostId(acceptedExecution.intent)
      : null,
    placementHost,
  );
  const executionDataPlaneMode = executionDataPlaneModeForHost(placementHost);
  const placementTransport = transportForExecutionHost(placementHost);

  if (protectedLaunch) {
    await requireProtectedRunnerReadiness(db, placementHost, {
      runnerIds: [resolution.runnerId],
      isolation: acceptedIsolation,
    });
  } else {
    await assertReadOnlySessionEvidence({
      checkDiagnostics: () => placementTransport.diagnostics({ refresh: true }),
      adapterId: resolution.runnerSnapshot.adapter,
      runnerId: resolution.runnerId,
      workspace,
    });
  }

  // ADR-255 (P6/DAD-06 + EDGE-DAD-01): enforce native-subagent prohibition and
  // strict tool/MCP authority evidence BEFORE session allocation/worktree creation.
  const nativeSubagentPolicy = ctx.link.nativeSubagentPolicy ?? "inherited";
  const policyDigest = retryDigest({
    toolAuthorityOverride: ctx.link.toolAuthorityOverride ?? null,
    nativeSubagentPolicy,
  });

  await assertNativeSubagentPolicySupported({
    policy: nativeSubagentPolicy,
    hostId: placementHost.id,
    adapter: resolution.runnerSnapshot.adapter,
    permissionPolicy: resolution.runnerSnapshot.permissionPolicy,
    mode: protectedLaunch ? "isolated" : "native",
    policyDigest,
    isResume: false,
    checkDiagnostics: () => placementTransport.diagnostics({ refresh: true }),
  });

  if (
    ctx.link.toolAuthorityOverride !== null ||
    nativeSubagentPolicy === "forbidden"
  ) {
    // F19: compute effective external MCP candidates from the single shared
    // projection (declared + sharedWithAgents + connected additionalMcpRefs
    // minus withheldOptionalMcps) so admission agrees with runtime assembly.
    const [scopes, additionalRefs, connectedList] = await Promise.all([
      readPackageMcpScopes(db, input.projectId),
      loadTaskAgentAttachmentAdditionalMcpRefs(db, ctx.link.id),
      connectedAgentMcpRefs(db, input.projectId),
    ]);
    const connectedSet = new Set(connectedList);
    const sharedWithAgents = scopes
      .filter((entry) => entry.sharedWithAgents)
      .map((entry) => entry.refId);
    const declaredRequired = [
      ...new Set(ctx.effective.parsed.capabilityProfile?.mcps ?? []),
    ];
    const withheldSet = new Set(
      ctx.link.toolAuthorityOverride?.withheldOptionalMcps ?? [],
    );
    const forbiddenWithheld = declaredRequired.find((ref) =>
      withheldSet.has(ref),
    );

    if (forbiddenWithheld) {
      throw new MaisterError(
        "CONFIG",
        `Cannot withhold required declared MCP "${forbiddenWithheld}"`,
        {
          details: {
            reason: "cannot_withhold_required_mcp",
            refId: forbiddenWithheld,
          },
        },
      );
    }
    const candidateExternal = resolveAgentMcpAuthorityView({
      declaredRequired,
      sharedWithAgents,
      additionalRefs: additionalRefs.filter((ref) => connectedSet.has(ref)),
      toolAuthorityOverride: ctx.link.toolAuthorityOverride
        ? {
            withheldOptionalMcps:
              ctx.link.toolAuthorityOverride.withheldOptionalMcps,
          }
        : null,
      platformFacade: {
        enabled: ctx.effective.parsed.platformMcp,
        scopes: [],
      },
      connectedRefs: connectedSet,
      mode: "inspect",
    }).effectiveExternalMcps;

    await resolveAgentToolEnforcementProfile({
      projectId: input.projectId,
      agentId: input.agentId,
      adapter: resolution.runnerSnapshot.capabilityAgent as AdapterId,
      permissionPolicy: resolution.runnerSnapshot.permissionPolicy,
      effectiveExternalMcps: candidateExternal,
      platformFacadeEnabled: ctx.effective.parsed.platformMcp,
      toolAuthorityOverride: ctx.link.toolAuthorityOverride,
      forbidNativeSubagents: nativeSubagentPolicy === "forbidden",
      checkDiagnostics: () => placementTransport.diagnostics({ refresh: true }),
    });
  }

  if (hostPreparesWorkspace && ctx.effective.parsed.kind === "operational") {
    await assertOperationalWorkloadReadiness({
      db,
      host: placementHost,
      projectId: input.projectId,
      runnerId: resolution.runnerId,
      adapter: resolution.runnerSnapshot.adapter as AdapterId,
      execTrust: ctx.effective.execTrust,
      definition: ctx.effective.parsed,
      resolvedConfig: previewConfig,
      packageDigest: ctx.effective.resolvedRevision ?? "unpinned",
      transport: placementTransport,
      readDiagnostics: () => placementTransport.diagnostics({ refresh: true }),
      isolation: acceptedIsolation,
    });
  }

  // Resolve task qualification source AFTER host selection so host-prepared
  // operational qualifiers observe task_target via the selected supervisor
  // with zero Web Git/FS calls (ROE-07).
  let taskQualificationSnapshot: TaskQualificationLaunchSnapshot | null = null;
  let verifyQualificationSourceInTx:
    ((tx: ExecutionDb) => Promise<void>) | undefined;

  if (ctx.effective.parsed.taskQualification) {
    if (ctx.effective.parsed.taskQualification.role === "qualifier") {
      const qualificationInput = await loadTaskQualificationInput(
        db,
        input.projectId,
        input.taskId!,
      );
      const frozenSha =
        retryIntent?.recipe.version === 2 &&
        retryIntent.recipe.strategy === "fresh_qualification"
          ? retryIntent.recipe.qualificationSha
          : null;

      let currentSha: string;

      if (hostPreparesWorkspace) {
        const proof = await qualificationSource(db, {
          projectId: input.projectId,
          repoPath: ctx.project.repoPath,
          branch: qualificationInput.target,
          hostId: placementHost.id,
          pinnedCommit: frozenSha,
          transport: placementTransport,
        });

        currentSha = proof.tipCommit ?? proof.commit;
        verifyQualificationSourceInTx = proof.verify;
        if (frozenSha && currentSha !== frozenSha) {
          throw retryRefusal("retry_context_changed");
        }
        operationalLaunchLog.info(
          {
            runId,
            taskId: input.taskId,
            hostId: placementHost.id,
            sourceRevision: frozenSha ?? currentSha,
            target: qualificationInput.target,
          },
          "frozen qualification source evidence observed on selected supervisor",
        );
      } else {
        const localRepoPath = requireLocalProjectPath(
          ctx.project.repoPath,
          "agents/launch",
        );

        currentSha = await resolveBaseCommit({
          projectRepoPath: localRepoPath,
          baseRef: qualificationInput.target,
        });
        if (frozenSha && currentSha !== frozenSha) {
          throw retryRefusal("retry_context_changed");
        }
      }

      const triggerEnvelope =
        input.trigger.payload && typeof input.trigger.payload === "object"
          ? (input.trigger.payload as Record<string, unknown>)
          : null;
      const nestedTriggerPayload =
        triggerEnvelope?.kind === "task.triage_requeued" &&
        triggerEnvelope.payload &&
        typeof triggerEnvelope.payload === "object"
          ? (triggerEnvelope.payload as Record<string, unknown>)
          : triggerEnvelope;
      const rawTriageRound = nestedTriggerPayload?.triageRound;
      const frozenTriageRound =
        typeof rawTriageRound === "string" &&
        /^[0-9a-f-]{36}$/i.test(rawTriageRound)
          ? rawTriageRound
          : null;

      taskQualificationSnapshot = {
        version: 1,
        role: "qualifier",
        taskId: input.taskId!,
        target: qualificationInput.target,
        sha: frozenSha ?? currentSha,
        inputRevision: qualificationInput.inputRevision,
        inputDigest: qualificationInput.inputDigest,
        triageRound: frozenTriageRound,
      };
    } else {
      taskQualificationSnapshot = {
        version: 1,
        role: "intake",
        taskId: input.taskId ?? null,
        target: null,
        sha: null,
      };
    }
  }

  // ADR-090: a repo_read run against the PARENT checkout is only verifiable
  // from a clean baseline. With workspace_ref the run gets an EPHEMERAL
  // detached checkout instead — clean by construction, so the baseline check
  // is skipped and the ref must resolve NOW (launch-surface PRECONDITION).
  if (workspace === "repo_read" && !hostPreparesWorkspace) {
    const localRepoPath = requireLocalProjectPath(
      ctx.project.repoPath,
      "agents/launch",
    );

    if (ctx.effective.parsed.workspaceRef) {
      if (replacement?.readOnly)
        await resolveBaseCommit({
          projectRepoPath: localRepoPath,
          baseRef: replacement.readOnly.commit,
        });
      else
        await resolveWorkspaceRefCommittish(db, {
          agentId: input.agentId,
          projectId: input.projectId,
          workspaceRef: ctx.effective.parsed.workspaceRef,
          taskQualificationSnapshot,
          repoPath: localRepoPath,
          trigger: input.trigger,
        });
    } else {
      const porcelain = await statusPorcelain({
        worktreePath: localRepoPath,
      });

      if (porcelain.trim() !== "") {
        throw new MaisterError(
          "PRECONDITION",
          `repo_read agent launch refused: parent checkout ${localRepoPath} is dirty — commit or stash first`,
        );
      }
    }
  }

  return {
    ...provenance,
    ...placement,
    chainDepth: chain.depth,
    placementHost,
    executionDataPlaneMode,
    placementTransport,
    taskQualificationSnapshot,
    verifyQualificationSourceInTx,
  };
}

export async function allocateAndPersistAdmittedRun(
  connection: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<{ inserted: boolean; initialAssignmentId: string | null }> {
  const built = await buildAdmittedRunRow(connection, preflight);
  const alloc = await allocateLocalWorktreeIfNeeded(connection, preflight);

  return persistAdmittedAgentRunTx(connection, preflight, alloc, built);
}

/**
 * Coordinate stages (c) worktree allocation and (d) atomic persistence under
 * event/materialization locks when required.
 */
async function runAdmissionAllocation(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<{ inserted: boolean; initialAssignmentId: string | null }> {
  const {
    input,
    ctx,
    replacementEvent,
    eventClaim,
    isShared,
    runId,
    workspace,
    hostPreparesWorkspace,
  } = preflight;
  let initialAssignmentId: string | null = null;

  const allocateAndPersist = async (connection: ExecutionDb) => {
    const result = await allocateAndPersistAdmittedRun(connection, preflight);

    initialAssignmentId = result.initialAssignmentId;

    return result.inserted;
  };

  const allocate = async (): Promise<boolean> => {
    if (!eventClaim) return allocateAndPersist(db);

    return withEventAllocation(
      db,
      input,
      eventClaim.id,
      async (connection, locked) => {
        if (locked.runId && !replacementEvent) return false;

        return allocateAndPersist(connection as ExecutionDb);
      },
    );
  };

  let inserted: boolean;

  if (!hostPreparesWorkspace && workspace === "worktree" && isShared) {
    const allocationDirectory = sharedAgentWorktreesDirectory(ctx.project.slug);

    await mkdir(allocationDirectory, { recursive: true });
    inserted = await withAgentMaterializationLock(
      allocationDirectory,
      allocate,
    );
  } else if (!hostPreparesWorkspace && input.retryClaim) {
    const allocationDirectory = path.dirname(
      agentWorkdirPath(ctx.project.slug, runId),
    );

    await mkdir(allocationDirectory, { recursive: true });
    inserted = await withAgentMaterializationLock(
      allocationDirectory,
      allocate,
    );
  } else {
    inserted = await allocate();
  }

  return { inserted, initialAssignmentId };
}

/**
 * Stage (e): settle dedup winners, wake addressed projection or start local run
 * via scheduler, and dispatch `startAgentSession` in a background microtask.
 */
async function activateOrWakeAdmittedRun(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
  allocation: { inserted: boolean; initialAssignmentId: string | null },
): Promise<AllocatedAgentRunResult> {
  const {
    input,
    acceptedExecution,
    ctx,
    replacementEvent,
    eventClaim,
    resolution,
    runId,
    workspace,
    hostPreparesWorkspace,
  } = preflight;

  if (!allocation.inserted) {
    const { standaloneCronAdmission } = preflight.isolation;
    if (standaloneCronAdmission) {
      const { receipt } = await loadCronLaunchEvidence(
        db,
        standaloneCronAdmission,
      );

      if (receipt) return receipt;
    }
    if (eventClaim) {
      const winner = await db.transaction((tx) =>
        lockAgentEventClaim(tx, input),
      );

      if (winner?.runId && !replacementEvent) return eventWinner(winner);
      throw new MaisterError(
        "CONFLICT",
        "Event allocation did not bind its initial Run",
      );
    }

    return {
      deduped: true,
      triggerEventId: input.trigger.eventId ?? -1,
    };
  }

  if (acceptedExecution || hostPreparesWorkspace) {
    if (hostPreparesWorkspace && !acceptedExecution) {
      runEventWakeBus.wakeProjection();
    }

    return { runId, status: "Pending" };
  }

  let startResult: Awaited<ReturnType<typeof startAllocatedRun>>;

  try {
    if (workspace === "none") {
      await mkdir(agentWorkdirPath(ctx.project.slug, runId), {
        recursive: true,
      });
    }
    startResult = await startAllocatedRun(db, runId);
  } catch (error) {
    log.error(
      {
        runId,
        stage: "launch_preparation",
        errorType: error instanceof Error ? error.name : "unknown",
      },
      "agent-launch-preparation-failed",
    );
    await settleUndispatchedAgentFailure(
      db,
      runId,
      "agent_workspace_prepare_failed",
      { expectedAssignmentId: allocation.initialAssignmentId },
    );
    throw error;
  }

  if (startResult === "already_started") return { runId, status: "Running" };

  log.info(
    {
      runId,
      agentId: input.agentId,
      projectId: input.projectId,
      trigger: input.trigger.source,
      workspace,
      runnerId: resolution.runnerId,
      tier: resolution.runnerResolutionTier,
      started: startResult.started,
    },
    "agent run launched",
  );

  if (startResult.started) {
    queueMicrotask(() => {
      void startAgentSession(runId, {
        db:
          input.externalAdmission?.dispatchDb ??
          input.consensusDispatchDb ??
          db,
      }).catch((err: unknown) => {
        log.error(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "startAgentSession dispatch threw",
        );
      });
    });

    return { runId, status: "Running" };
  }

  return {
    runId,
    status: "Pending",
    queuePosition: startResult.queuePosition,
    ...(startResult.queueReason
      ? { queueReason: startResult.queueReason }
      : {}),
  };
}

async function launchAgentRunWithAdmission(
  input: AdmissionLaunchInput,
): Promise<AllocatedAgentRunResult> {
  const db = (input.db ?? getDb()) as ExecutionDb;
  const provenance = await validateAdmissionProvenance(db, input);

  if (provenance.earlyResult) return provenance.earlyResult;

  const runnerAndTask = await resolveRunnerAndTaskAdmission(db, provenance);
  const placement = await resolveExecutionHostAndPolicy(
    db,
    provenance,
    runnerAndTask,
  );

  if ("earlyResult" in placement) return placement.earlyResult;
  const preflight = await preflightHostReadinessAndSource(
    db,
    provenance,
    placement,
  );
  const allocation = await runAdmissionAllocation(db, preflight);

  return activateOrWakeAdmittedRun(db, preflight, allocation);
}
