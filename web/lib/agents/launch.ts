import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { requireLocalProjectPath } from "@/lib/project-source";
import "server-only";

import type {
  ContextMountSnapshot,
  ContextRepoDecl,
} from "@/lib/context-mounts/types";
import type {
  OperationalIntegrityBaseline,
  OperationalResourceKind,
} from "@/lib/run-results/operational-types";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { AgentTurn, ExecutionAssignment } from "@/lib/db/schema";
import type { TaskQualificationLaunchSnapshot } from "@/lib/tasks/qualification-types";
import type { OperationalProbeContext } from "./operational-diagnostics";
import type { AcceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import type { ConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import type { TasklessAgentFlowCarrierAdmission } from "./carrier-launch-authority";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";

import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { and, asc, eq, inArray, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { installationEnforcementProfile } from "../../../runtime/installation-agent-tools";

import {
  captureProjectAgentProfile,
  connectedAgentMcpRefs,
  retainedProjectAgentProfile,
} from "./project-instance-profile";
import {
  admitAgentTurnPrompt,
  findInitialAgentPrompt,
  waitForAgentPrompt,
  waitForHistoricalAgentPrompt,
  AgentPromptContinuationPending,
  AgentPromptQuarantined,
  supersedeAgentMessage,
  type AdmittedAgentRef,
} from "./prompt-owner";
import {
  loadCompanyAgentSessionContext,
  buildCompanyAgentPrompt,
} from "./company-session-context";
import {
  lockAgentEventClaim,
  linkInitialEventRun,
  withEventAllocation,
  type AgentEventClaim,
} from "./event-claims";
import { createTasklessAgentFlowCarrier } from "./carrier-launch-authority";
import { claimAgentMessage } from "./turn-claim";
import { OWNED_TURN_VARIANTS } from "./turn-variants";
import {
  admitAgentGenerationTurn,
  agentPromptDispatchKey,
  resumeVariantFor,
} from "./generation-turn";
import {
  parkClaimedAgentTurnForHostPressure,
  settleAgentCreateFailure,
  settleUndispatchedAgentFailure,
  settleAgentPreparationFailure,
} from "./create-failure";
import {
  assertAgentResumeTurn,
  findAgentPermissionResult,
} from "./permission-resume";
import { OperationalIntegrityVerifyPendingError } from "@/lib/execution-host/operational-integrity";
import {
  finalizeAgentRun as finalizeAgentRunPrepared,
  prepareAgentRunFinalization,
  type AgentFinalizeOptions,
  type AgentTerminalOutcome,
} from "./finalization";
import {
  agentReadOnlyWorkdirPath,
  agentWorkdirPath,
  agentWorktreeBranchName,
  sharedAgentWorktreeBranchName,
  sharedAgentWorktreePath,
  sharedAgentWorktreesDirectory,
  operationalAgentRuntimePath,
} from "./workspace-paths";

import {
  activateInitialSpecialistAssignmentRunInTransaction,
  linkSpecialistAssignmentRunInTransaction,
} from "@/lib/specialist-assignments/store";
import {
  bindDelegatedWorkRunInTransaction,
  retainDelegatedWorkInTransaction,
} from "@/lib/specialist-assignments/delegated-intake";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  assertProjectAutomationSourceAvailable,
  lockProjectAutomationSource,
  scratchAutomationTriggerRunId,
} from "@/lib/domain-events/project-automation";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import {
  materializeSpecialistInputAttachments,
} from "@/lib/specialist-assignments/attachments";
import {
  assertAgentQuestionMedia,
  prepareAgentQuestionMedia,
} from "@/lib/services/agent-question-media";
import { appendSpecialistAssignmentContextPrompt } from "@/lib/specialist-assignments/projection";
import { withSpecialistExecutor } from "@/lib/specialist-assignments/executor-lease";
import {
  prepareProjectAssignmentAdmission,
} from "@/lib/specialist-assignments/project-admission";
import { resolveScheduledRequestFlowRevision } from "@/lib/agents/scheduled-request-flow";
import { loadAgentBudgetRestartRequest } from "@/lib/agents/scheduled-request-lineage";
import { assertScheduledRequestMatches } from "@/lib/agents/scheduled-request-store";
import {
  loadCronLaunchEvidence,
  liveAgentScheduleId,
} from "@/lib/agents/scheduled-request-store";
import {
  parseScheduledRequestSnapshot,
} from "@/lib/agents/scheduled-request";
import {
  assertAgentRetryClaim,
  recordAgentRetrySuccessor,
  frozenRetryRecipe,
} from "@/lib/agents/retry-ownership";
import { allocateAgentRetryWorktree } from "@/lib/agents/retry-allocation";
import { retryRecipeStrategy } from "@/lib/agents/retry-types";
import {
  concurrentQualificationReason,
  retryRefusal,
} from "@/lib/agents/retry-guards";
import {
  prepareTaskDeliveryAdmission,
  assertTaskAdmissionForDispatch,
} from "@/lib/tasks/qualification-admission";
import {
  loadTaskQualificationInput,
} from "@/lib/tasks/qualification";
import {
  buildAgentActivitySnapshot,
  withAgentComparisonScopes,
} from "@/lib/agents/activity-snapshot";
import { isHostPressuredError } from "@/lib/execution-host/host-pressure";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import {
  assertOperationalDispatchIntegrity,
  operationalWorkspace,
  operationalResourceKind,
  captureOperationalContextMounts,
  inspectOperationalRun,
  inspectOperationalContexts,
} from "@/lib/agents/operational-context";
import {
  claimAgentContinuation,
  assertAgentCreateNotRefused,
  recordAgentDispatchIntegrityFailure,
  recordAgentContinuationFailure,
  recoverAgentContinuationSettlement,
  requireOperationalContinuationWitness,
  settleAgentContinuation,
} from "@/lib/agents/continuation-episode";
import {
  captureOperationalBaseline,
  captureOperationalGeneration,
} from "@/lib/agents/operational-integrity";
import { operationalFailureDiagnostic } from "@/lib/agents/operational-diagnostics";
import {
  openAgentPreparation,
  recordAgentPreparationFailure,
  releaseAgentPreparationAfterFailure,
} from "@/lib/agents/preparation-workspace";
import {
  assertAcceptedTaskAgentLaunchExecution,
  assertTaskAgentPreparationSource,
  taskAgentPreparationWorkspace,
} from "@/lib/tasks/launch-agent-execution";
import {
  frozenTaskAgentDefinition,
  captureTaskAgentPackage,
  captureTaskAgentDefinition,
  releaseTaskAgentCaptureAfterFailure,
} from "@/lib/tasks/launch-agent-definition";
import {
  commitAddressedTaskAgentLaunchFirstDispatch,
  commitTaskAgentLaunchFirstDispatch,
} from "@/lib/tasks/launch-first-dispatch";
import { isTaskLaunchContention } from "@/lib/tasks/launch-contention";
import {
  assertPreparedConsensusDraftAdmission,
  assertConsensusDraftAdmission,
} from "@/lib/flows/graph/consensus/admission";
import { nodeAttempts } from "@/lib/db/schema";
import { assertPreparationCommit } from "@/lib/agents/preparation-ownership";
import { isPreparationIdentityRefusal } from "@/lib/agents/preparation-resource";
import {
  executeRepositoryGit,
  withoutGitOwnership,
} from "@/lib/project-config-persistence/git-process";
import {
  buildOperationalContract,
  frozenOperationalDefinition,
  operationalCompletionPrompt,
} from "@/lib/agents/launch-contract";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import { evaluateAssignmentCapability } from "@/lib/execution-host/capability-decision";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
import {
  PromptIncarnationPending,
  waitForPromptIncarnation,
} from "@/lib/execution-host/prompt-incarnation";
import { latestOwnedCreate } from "@/lib/execution-host/create-intent";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import {
  defaultRunSessionValues,
  type RunnerResolution,
  type RunnerSnapshot,
} from "@/lib/acp-runners/resolve";
import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import {
  type AdapterId,
  getAdapterSupportById,
} from "@/lib/acp-runners/adapter-support";
import { resolveAgentConfig } from "@/lib/agents/config";
import { materializeAgentReadOnlySettings } from "@/lib/agents/dirty-watchdog";
import {
  resolveEffectiveAgentDefinition,
  resolveCapturedProjectAgentDefinition,
  type EffectiveAgentDefinition,
} from "@/lib/agents/effective";
import { lockVaultCutover } from "@/lib/agent-memory-vault/cutover";
import {
  assertMemorySessionSources,
  stageInstallationAgentMemory,
  stageProjectAgentMemory,
} from "@/lib/agent-memory-vault/injection";
import {
  withAgentMaterializationLock,
  agentMaterializationWitnessPathsForRun,
} from "@/lib/agents/materialization-manifest";
import {
  prepareContextMounts,
  prepareOperationalContextMounts,
} from "@/lib/context-mounts/launch";
import { hookEnvDefaults, resolveHooksConfig } from "@/lib/flows/hooks-config";
import { assertReadOnlySessionEvidence } from "@/lib/agents/runner-readonly-evidence";
export { runnerCatalogEntry } from "@/lib/agents/runner-catalog";
import {
  issueAgentRunToken,
  retainCompanyAgentSessionCredential,
} from "@/lib/agents/tokens";
import { nativeFindingsCompletionPrompt } from "@/lib/run-results/findings-prompt";
import { nativeKnowledgeCaptureAtLaunch } from "@/lib/brain/knowledge-launch-capture";
import {
  assertLegacySharedWorkspace,
  assertNativeWorkspaceMode,
} from "@/lib/brain/knowledge-workspace-policy";
import {
  assertNativeAgentInputBinding,
} from "@/lib/orchestrator/native-input";
import {
  flowDelegationSnapshot,
  resolveDelegatableFlow,
} from "@/lib/flows/delegatable-flow";
import {
  resolveLaunchBrainContext,
} from "@/lib/brain/ambient-config";
import { bindAmbientSnapshotToDispatch } from "@/lib/brain/snapshot-dispatch";
import {
  assertNativeRunKnowledgeInputs,
  assertNativeRunKnowledgeInputsInTransaction,
} from "@/lib/brain/knowledge-execution-access";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import {
  retainRunMemoryAuthoring,
  recordRunMemoryAuthoringDelivery,
} from "@/lib/memory-authoring/run-context";
import { formatMemoryAuthoringContext } from "@/lib/memory-authoring/settings";
import { OPERATIONAL_EVIDENCE_CONTRACT } from "@/lib/agents/kind";
import { type AgentMcpServer } from "@/lib/capabilities/agent-map";
import {
  materializeAdapterCapabilityHome,
  materializeOperationalAdapterCapabilityHome,
} from "@/lib/capabilities/adapter-home";
import { workspacePackageSkillsPrompt } from "@/lib/capabilities/package-skills";
import { getDb } from "@/lib/db/client";
import { startAllocatedRun } from "@/lib/scheduler/start-allocated-run";
import * as schemaModule from "@/lib/db/schema";
import {
  type AgentExecutionPolicyRecommendation,
  type DelegationSnapshot,
  agentTurns,
  executionAssignments,
  executionCommands,
  operationalWorkspaceResources,
  specialistRunLinks,
  runSessionIncarnations,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { cancelOpenAgentQuestionsForTaskInTransaction } from "@/lib/services/agent-question";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";
import {
  resolveAgentChainDepth,
  resolveProjectEventChainDepth,
} from "@/lib/agents/chain-depth";
import { maxAgentChainDepth } from "@/lib/instance-config";
import { draftRoundIdentity } from "@/lib/execution-host/consensus-command-admission";
import {
  admitDelegatedChild,
  lockDelegationParent,
} from "@/lib/orchestrator/admission";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { permissionsFromSnapshot } from "@/lib/runs/execution-policy";
import { assertRunKindInvariant } from "@/lib/runs/run-kind-invariants";
import {
  findSharedTreeWorkspace,
} from "@/lib/runs/shared-tree";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { takeSchedulerLock } from "@/lib/scheduler";
import {
  createExecutionHosts,
  isFencedError,
  localHost,
  mintPlacement,
  type ExecutionHosts,
} from "@/lib/execution-host";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import {
  configuredSelectedExecutionEndpoint,
  selectedEndpointAllowsProject,
} from "@/lib/execution-host/selected-endpoint";
import { captureAddressedAgentPackages } from "@/lib/execution-host/workspace-input-capture";
import { taskAgentPackageContentDigest } from "@/lib/tasks/launch-agent-resolution";
import { assertLocalContextSources } from "@/lib/context-mounts/service";
import {
  captureAddressedAgentContexts,
  parseWorkspaceContextInputFiles,
} from "@/lib/context-mounts/addressed-capture";
import {
  observeSelectedWorkspaceRevision,
  readAddressedSharedRoot,
  reserveHostWorkspace,
  usesHostWorkspacePreparation,
} from "@/lib/execution-host/workspace-preparation";
import {
  lockDraftSource,
  readDraftSource,
} from "@/lib/execution-host/consensus-draft-workspace";
import { assertBoundTaskLaunchHost } from "@/lib/execution-host/project-preference";
import {
  hostForSelection,
  resolveRunPlacementHost,
} from "@/lib/execution-host/resolver";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import {
  assertChildPlacement,
  assertInteractiveProjectPlacement,
  effectiveTaskLaunchHostId,
  interactiveProjectPlacementPolicy,
  prepareInteractiveProjectPlacement,
} from "@/lib/execution-host/project-placement";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { assertOperationalWorkloadReadiness } from "@/lib/execution-host/project-run-readiness";
import {
  launchSourceHostIds,
  readLaunchSourceHost,
} from "@/lib/tasks/launch-source-authority";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import {
  assertAddressedPackageSkillsSupported,
  assertOperationalAdapterResumeSupported,
  assertRemoteOperationalHostCapable,
  assertRemoteOperationalProfileSupported,
  allowsOperationalAutoPlacement,
  compileOperationalPlacementDemand,
  operationalLaunchLog,
  operationalRequiresSessionResume,
  operationalResourceKindForWorkspace,
  resolveHostStoreIdInTx,
} from "@/lib/agents/operational-remote-launch";
import { qualificationSource } from "@/lib/tasks/qualification-source";
import {
  asLocalOperationalBaseline,
  isOperationalHostBaselineV3,
  readOperationalBaselineGeneration,
} from "@/lib/agents/operational-baseline";
import {
  listVisibleProjectBranches,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import {
  addDetachedWorktree,
  addWorktree,
  listWorktrees,
  removeWorktree,
  resolveBaseCommit,
  statusPorcelain,
} from "@/lib/worktree";
import {
  ensureWorktreeProvenance,
  readWorktreeProvenanceMetadata,
} from "@/lib/worktree-provenance";
import {
  admitConsensusDraftPrompt,
  waitForConsensusDraftPrompt,
} from "@/lib/flows/graph/consensus/draft-prompt-owner";
import {
  pgErrorOf,
  queryErrorDiagnostics,
  redactQueryError,
} from "@/lib/db/pg-error";

import {
  loadAgentContext,
  resolveRunnerForAgent,
  resolveAgentContextExecutionPolicy,
} from "./launch-runtime";
import { agentFacadeMcpServerForRun } from "./facade-mcp";
import { resolveWorkspaceRefCommittish as resolveWorkspaceRefCommittishBase } from "./workspace-ref";
import { bindAgentExecution } from "./execution-binding";
import {
  applyAgentMemoryForLaunch,
  buildAgentPrompt,
  consensusAgentDraftPrompt,
  consensusDraftPayload,
  consensusDraftPromptBlock,
  resolveStandaloneAgentAmbientBlock,
  type ConsensusDraftPayload,
} from "./prompt-builder";
import {
  packageSkillMaterializationRoots,
  resolveAgentProfileMcpServers,
} from "./profile-mcp";
import { observeOwnedAgentSession } from "./session-consumer";
import {
  executeReworkChildRun,
  executeSendAgentMessage,
  type ReworkChildRunOptions,
  type SendAgentMessageOptions,
} from "./interactive-turns";
import {
  AgentLaunchError,
  isRecord,
  type AgentTriggerSource,
  type LaunchAgentRunInput,
  type AllocatedAgentRunResult,
  type LaunchAgentRunResult,
  type LoadedAgentContext,
  type AgentExecution,
  type SendAgentMessageResult,
  type ReworkChildRunResult,
  type AgentSessionStartOptions,
} from "./launch-types";

export {
  agentReadOnlyWorkdirPath,
  agentWorkdirPath,
  agentWorktreeBranchName,
  sharedAgentWorktreePath,
} from "./workspace-paths";
export {
  AgentLaunchError,
  isAgentLaunchError,
  hidesAgentExistenceForLaunch,
  publicAgentLaunchMessage,
  type AgentTriggerSource,
  type LaunchAgentRunInput,
  type AllocatedAgentRunResult,
  type LaunchAgentRunResult,
  type AgentLaunchErrorKind,
  type LoadedAgentContext,
  type AgentLaunchRuntime,
  type AgentExecution,
  type SendAgentMessageResult,
  type ReworkChildRunResult,
  type AgentSessionConsumerState,
} from "./launch-types";
export {
  loadAgentContext,
  resolveRunnerForAgent,
  resolveAgentContextExecutionPolicy,
  resolveAgentLaunchRuntime,
} from "./launch-runtime";
export {
  agentFacadeMcpServer,
  agentFacadeMcpServerForRun,
} from "./facade-mcp";
export { parkPersistentAgent } from "./persistent-park";
export {
  applyAgentMemoryForLaunch,
  buildAgentPrompt,
  resolveAgentMemoryForLaunch,
  type AgentPromptDb,
  type AgentPromptRunInput,
  type AgentPromptSelectDb,
} from "./prompt-builder";
export {
  packageSkillMaterializationRoots,
  resolveAgentProfileMcpServers,
} from "./profile-mcp";
export {
  AGENT_CONSUMER_MAX_ATTEMPTS,
  consumeAgentSession,
  newAgentSessionConsumerState,
  observeAgentSession,
  reobserveAgentSession,
  superviseAgentSession,
} from "./session-consumer";
export { sendDelegatedAgentSteer } from "./interactive-turns";

export async function resolveWorkspaceRefCommittish(
  db: Parameters<typeof resolveWorkspaceRefCommittishBase>[0],
  args: Parameters<typeof resolveWorkspaceRefCommittishBase>[1],
): Promise<string> {
  return resolveWorkspaceRefCommittishBase(db, {
    ...args,
    ...(!args.observeRevision && !args.resolveLocalBase
      ? {
          resolveLocalBase: (ref: string) =>
            resolveVisibleProjectBase(
              {
                db: db as ExecutionDb,
                projectId: args.projectId,
                repoPath: requireLocalProjectPath(
                  args.repoPath,
                  "agents/resolve-workspace-ref",
                ),
                viewerUserId: null,
              },
              ref,
            ),
        }
      : {}),
  });
}

// FIXME(any): dual drizzle-orm peer-dep variants.
const {
  agents,
  agentProjectLinks,
  flows,
  projects,
  runs,
  runSessions,
  tasks,
  workspaces,
} = schemaModule as unknown as Record<string, any>;

type Db = any;

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

function eventWinner(claim: AgentEventClaim): {
  deduped: true;
  triggerEventId: number;
  runId: string;
} {
  if (!claim.runId)
    throw new MaisterError("CONFLICT", "Event allocation has no receipt");

  return {
    deduped: true,
    triggerEventId: claim.externalEventId,
    runId: claim.runId,
  };
}

// A taskless Flow owns one fresh carrier. Start the scheduler only after commit.

async function launchAgentDrivenFlowRun(
  _db: Db,
  ctx: LoadedAgentContext,
  input: LaunchAgentRunInput,
  eventClaimId?: string,
): Promise<
  Extract<AllocatedAgentRunResult, { status: string }> & {
    startAfterCommit?: true;
  }
> {
  const flowRef = ctx.effective.parsed.flow as string;

  // flows.flow_ref_id IS the manifest flow id, and a package install enables its
  // member flows — so the attached+trusted agent's flow resolves to the
  // project's enabled flow row of the same ref.
  const flowRows = await _db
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
    ? await resolveScheduledRequestFlowRevision(_db, flow)
    : undefined;
  const nativeFlow = input.nativeInput
    ? await resolveDelegatableFlow(
        { projectId: input.projectId, flowId: flow.id },
        _db,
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
      const hostDb = _db as unknown as ExecutionDb;
      const placement = await interactiveProjectPlacementPolicy(
        hostDb,
        ctx.project,
      );

      if (placement?.kind === "pinned") {
        await readLaunchSourceHost(
          hostDb,
          ctx.project.id,
          placement.executionHostId,
        );
      } else if (
        placement &&
        (await launchSourceHostIds(hostDb, ctx.project.id, placement))
          .length === 0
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
      _db,
      ctx,
      input,
      flow.id as string,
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
  const instancePolicy = ctx.link
    .executionPolicyOverride as AgentExecutionPolicyRecommendation | null;
  const recommendedPolicy =
    ctx.effective.parsed.recommended?.executionPolicy ?? null;
  const autoApply = instancePolicy?.autoApply ?? recommendedPolicy?.autoApply;
  const onBudgetBreach =
    instancePolicy?.onBudgetBreach ?? recommendedPolicy?.onBudgetBreach;
  const agentPolicyOverlay: AgentExecutionPolicyRecommendation | null =
    autoApply || onBudgetBreach ? { autoApply, onBudgetBreach } : null;

  // ADR-106: the flow run forks from the agent's branch base (instance override →
  // recommended → the flow's own task/project default when the agent declares
  // none). launchRun validates a declared base against the project's branches.
  const declaredBranchBase =
    ctx.link.branchBase ??
    ctx.effective.parsed.recommended?.branch_base ??
    null;

  if (!carrierAdmission)
    throw new MaisterError(
      "PRECONDITION",
      "Task-bound Flow agent requires its canonical accepted launch intent",
      { details: { reason: "launch_source_authority_required" } },
    );
  const { launchTasklessAgentCarrierRun } = await import("@/lib/services/runs");
  const flowInput: import("@/lib/services/runs").LaunchRunInput = {
    taskId,
    flowId: flow.id as string,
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
    _db,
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

/**
 * The provenance owner of a shared tree THIS launch did not allocate.
 *
 * `ensureWorktreeProvenance` verifies the tree against an EXPECTED runId, so a
 * non-allocator must expect the owner's id, not its own. Both non-allocating
 * shared-tree paths — the orphan claim and the TOCTOU catch — used to keep
 * their own `runId` and were refused PRECONDITION "managed worktree provenance
 * conflicts with the delivery owner": a benign concurrent allocation reported
 * as an ownership violation. (The `treeRow` reuse branch is NOT routed here on
 * purpose — it has a better expectation, the allocator's row, and keeping it
 * preserves a real mismatch check.)
 *
 * Shared launches hold the worktree allocation mutex while adopting an
 * orphan. Missing provenance can therefore be installed for `fallbackRunId`
 * without racing another live shared allocator's installation.
 */
async function adoptExistingTreeOwner(
  worktreePath: string,
  fallbackRunId: string,
): Promise<string> {
  const existing = await readWorktreeProvenanceMetadata(worktreePath).catch(
    () => null,
  );

  return existing?.runId ?? fallbackRunId;
}

/** Validate retained private intent before accepting a new task launch decision. */
async function nativeAgentLaunchInput(
  db: Db,
  input: LaunchAgentRunInput,
): Promise<NativeDelegationInput | null> {
  const [task] = input.taskId
    ? await db
        .select({ delegationSpec: tasks.delegationSpec })
        .from(tasks)
        .where(
          and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
        )
    : [];

  return assertNativeAgentInputBinding({
    taskId: input.taskId ?? null,
    taskInput: task?.delegationSpec?.nativeInput,
    launchInput: input.nativeInput,
    parentRunId: input.parentRunId ?? null,
    agentId: input.agentId,
  });
}

export function launchAgentRun(
  input: LaunchAgentRunInput & Readonly<{ taskId?: null | undefined }>,
): Promise<AllocatedAgentRunResult>;
export function launchAgentRun(
  input: LaunchAgentRunInput,
): Promise<LaunchAgentRunResult>;
export async function launchAgentRun(
  input: LaunchAgentRunInput,
): Promise<LaunchAgentRunResult> {
  const db: Db = input.db ?? getDb();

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
      const {
        createAgentFlowTaskLaunchSource,
        createStandaloneAgentTaskLaunchSource,
      } = await import("./flow-launch-authority");
      const { serverTaskLaunchRequest, acceptServerTaskLaunch } =
        await import("@/lib/tasks/launch-intent");
      const { findServerTaskLaunch } =
        await import("@/lib/tasks/launch-server-source");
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
  db: Db,
): Promise<void> {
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
  childDispatchDb: Db,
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
  const db: Db = input.db ?? getDb();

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

async function launchAgentRunWithAdmission(
  input: LaunchAgentRunInput &
    Readonly<{
      acceptedExecution?: AcceptedTaskAgentLaunchExecution;
      consensusAdmission?: ConsensusDraftAdmission;
      consensusDispatchDb?: Db;
    }>,
): Promise<AllocatedAgentRunResult> {
  const acceptedExecution = input.acceptedExecution;

  if (acceptedExecution)
    assertAcceptedTaskAgentLaunchExecution(acceptedExecution);
  if (input.consensusAdmission)
    assertPreparedConsensusDraftAdmission(input.consensusAdmission);
  // D9 step 2: refuse before the trigger claims a run row or a worktree.
  assertUpgradeMaintenanceAllows("run_admission");

  const _db: Db = input.db ?? getDb();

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
    ? await loadCronLaunchEvidence(_db, {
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
  if (cronEvidence?.receipt) return cronEvidence.receipt;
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
    const originalRequest = await loadAgentBudgetRestartRequest(_db, {
      sourceRunId,
      projectId: input.projectId,
      taskId: input.taskId ?? null,
      agentId: input.agentId,
    });

    assertScheduledRequestMatches(originalRequest, scheduledRequestSnapshot);
  }
  const launchInput = { ...input, scheduledRequestSnapshot };
  const currentContext =
    acceptedExecution?.runtime ?? (await loadAgentContext(_db, input));
  const nativeInput = await nativeAgentLaunchInput(_db, input);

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
    await assertLegacySharedWorkspace(_db, {
      projectId: input.projectId,
      parentRunId: input.parentRunId ?? input.rootRunId ?? null,
      resultContract: input.resultContract ?? null,
      nativeInput,
    });
  const retryIntent = input.retryClaim
    ? await _db.transaction((tx: ExecutionDb) =>
        assertAgentRetryClaim(tx, input.retryClaim!),
      )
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
      _db,
      input.projectId,
      input.trigger.eventId,
      scratchAutomationTriggerRunId(input.trigger.payload),
    );

  if (input.userId && !specialistAssignment) {
    await assertTaskLaunchUserAuthority(_db, input.projectId, input.userId, [
      "launchRun",
    ]);
  }

  const eventClaim: AgentEventClaim | null =
    input.trigger.eventId == null
      ? null
      : await _db.transaction((tx: ExecutionDb) =>
          lockAgentEventClaim(tx, input),
        );

  if (eventClaim?.runId && !replacementEvent) return eventWinner(eventClaim);

  // M39 (ADR-106): branch on the flow_ref discriminant BEFORE the standalone
  // routing — an agent that declares a same-package flow drives that flow
  // (run_kind='flow', persona on every ai_coding node), not a standalone session.
  if (ctx.effective.parsed.flow) {
    if (input.consensusDispatchDb)
      throw new MaisterError(
        "PRECONDITION",
        "Consensus drafts require a standalone agent participant",
        { details: { reason: "consensus_participant_changed" } },
      );

    if (input.externalAdmission)
      throw new MaisterError("PRECONDITION", "A Flow requires a task launch");
    if (!eventClaim) return launchAgentDrivenFlowRun(_db, ctx, launchInput);
    const allocated = await withEventAllocation(
      _db,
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

      return startAllocatedFlow(_db, allocated.runId);
    }

    return allocated;
  }

  const hostDb = _db as unknown as ExecutionDb;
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
    ? await readDraftSource(hostDb, draftIdentity)
    : null;
  const isShared =
    input.workspaceMode === "shared" &&
    input.rootRunId != null &&
    (input.workspace ?? ctx.effective.parsed.workspace) === "worktree";
  const sharedRoot =
    isShared && input.rootRunId
      ? await readAddressedSharedRoot(hostDb, input.rootRunId)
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
        (await interactiveProjectPlacementPolicy(hostDb, {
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
      _db,
      ctx,
      input.launchOverrideRunnerId,
      input.workspace ?? ctx.effective.parsed.workspace,
      placementPolicy || draftSource?.host.kind === "outbound"
        ? await loadAddressedRunnerCatalog(hostDb)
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
  const consensusAdmission = input.consensusAdmission;
  const taskAdmission =
    acceptedExecution?.admission ??
    (consensusAdmission
      ? {
          snapshot: consensusAdmission.snapshot,
          apply: async (tx: Db) => {
            await tx
              .select({ id: runs.id })
              .from(runs)
              .where(
                eq(runs.id, consensusAdmission.snapshot.parent.parentRunId),
              )
              .for("update");
            await tx
              .select({ id: nodeAttempts.id })
              .from(nodeAttempts)
              .where(
                eq(
                  nodeAttempts.id,
                  consensusAdmission.snapshot.parent.nodeAttemptId,
                ),
              )
              .for("update");
            await assertConsensusDraftAdmission(
              tx,
              consensusAdmission.snapshot,
              {
                projectId: input.projectId,
                taskId: input.taskId ?? null,
                parentRunId: input.parentRunId ?? null,
                rootRunId: input.rootRunId ?? null,
                agentId: input.agentId,
                triggerPayload: input.trigger.payload ?? null,
              },
            );

            return consensusAdmission.snapshot;
          },
        }
      : null) ??
    (input.taskId && ctx.effective.parsed.kind !== "operational"
      ? await prepareTaskDeliveryAdmission(_db, {
          projectId: input.projectId,
          taskId: input.taskId,
        })
      : null);
  const localRepoPath = () =>
    requireLocalProjectPath(ctx.project.repoPath, "agents/launch");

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
  // M37 (ADR-100): an explicit delegation `workspace` overrides the agent-def
  // axis; absent ⇒ the agent's declared default.
  const workspace = input.workspace ?? ctx.effective.parsed.workspace;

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

  // M37 follow-up (ADR-102): the shared WRITABLE-worktree review/promote model is
  // now specified — per-tree Review + an orchestrator-driven tree-promote that
  // resolves the tree workspace by (root_run_id, workspace_mode='shared'), merges
  // once, and settles ALL shared siblings Review→Done. The former launch gate is
  // therefore removed: the shared-allocation block below allocates (or reuses) the
  // tree, finalizeAgentRun lands every shared writable child in Review, and promote
  // settles the tree. The `!input.rootRunId` gate above still stands (a top-level
  // run has no tree to share). `workspaceMode=own` (default) is unaffected.

  // M37 Phase 8 (ADR-099): the addressable_key must be free within the
  // orchestrator tree. The child's tree root is rootRunId (always set for a
  // delegated persistent child) else its own id. This pre-check is the common
  // path; the partial unique index is the race backstop (23505 → CONFLICT).
  if (input.persistent && input.addressableKey) {
    const treeRoot = input.rootRunId ?? runId;
    const keyClash = await _db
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
  const inheritedPlacement = sharedRoot && !acceptedExecution;
  const interactivePlacement =
    placementPolicy && !inheritedPlacement
      ? await prepareInteractiveProjectPlacement(
          hostDb,
          ctx.project,
          runnerIds,
          placementPolicy,
          workspaceDemand,
        )
      : null;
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
    ? await hostForSelection(hostDb, selectedHostId)
    : configuredSelectedExecutionEndpoint() &&
        selectedEndpointAllowsProject(input.projectId)
      ? await localHost({ db: hostDb, force: true })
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

  if (!hostPreparesWorkspace) {
    localRepoPath();
    await assertLocalContextSources(hostDb, ctx.link.contextRepos);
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
      assertOperationalAdapterResumeSupported(resolution.runnerSnapshot.adapter);
    }
    if (selectedHost && selectedHost.kind === "local_direct") {
      assertRemoteOperationalHostCapable(selectedHost, null, {
        requireWorktreeBranch: workspace === "worktree",
      });
    }
  }

  // ADR-156 D7: snapshotted at launch and NEVER re-derived — the enforcement
  // path must read what this run actually spent, not a projection that can
  // drift. The consumer checks `atCap` before calling; this refusal is the
  // backstop for a caller that did not.
  //
  // Resolved HERE, beside the other cheap preconditions, because it is a pure DB
  // read that GATES an irreversible side-effect: the worktree + branch allocation
  // below. Refusing after `addWorktree` left a directory and a branch ref behind
  // with no `runs`/`workspaces` row for GC to key on, so every repeated refusal
  // leaked disk and pre-claimed the next launch's path.
  const chain =
    specialistAssignment?.source?.kind === "event"
      ? await resolveProjectEventChainDepth(
          _db,
          input.projectId,
          specialistAssignment.source.eventId,
        )
      : await resolveAgentChainDepth({ trigger: input.trigger, db: _db });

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
  const placementHost =
    selectedHost ?? (await localHost({ db: _db as unknown as ExecutionDb }));

  assertBoundTaskLaunchHost(
    acceptedExecution
      ? effectiveTaskLaunchHostId(acceptedExecution.intent)
      : null,
    placementHost,
  );
  const executionDataPlaneMode = executionDataPlaneModeForHost(placementHost);
  const placementTransport = transportForExecutionHost(placementHost);

  await assertReadOnlySessionEvidence({
    checkDiagnostics: () => placementTransport.diagnostics({ refresh: true }),
    adapterId: resolution.runnerSnapshot.adapter,
    runnerId: resolution.runnerId,
    workspace,
  });

  if (hostPreparesWorkspace && ctx.effective.parsed.kind === "operational") {
    await assertOperationalWorkloadReadiness({
      db: hostDb,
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
    });
  }

  // Resolve task qualification source AFTER host selection so host-prepared
  // operational qualifiers observe task_target via the selected supervisor
  // with zero Web Git/FS calls (ROE-07).
  let taskQualificationSnapshot: TaskQualificationLaunchSnapshot | null = null;
  let verifyQualificationSourceInTx: ((tx: ExecutionDb) => Promise<void>) | undefined;

  if (ctx.effective.parsed.taskQualification) {
    if (ctx.effective.parsed.taskQualification.role === "qualifier") {
      const qualificationInput = await loadTaskQualificationInput(
        _db,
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
        const proof = await qualificationSource(hostDb, {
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
        currentSha = await resolveBaseCommit({
          projectRepoPath: localRepoPath(),
          baseRef: qualificationInput.target,
        });
        if (frozenSha && currentSha !== frozenSha) {
          throw retryRefusal("retry_context_changed");
        }
      }

      taskQualificationSnapshot = {
        version: 1,
        role: "qualifier",
        taskId: input.taskId!,
        target: qualificationInput.target,
        sha: frozenSha ?? currentSha,
        inputRevision: qualificationInput.inputRevision,
        inputDigest: qualificationInput.inputDigest,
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
    if (ctx.effective.parsed.workspaceRef) {
      if (replacement?.readOnly)
        await resolveBaseCommit({
          projectRepoPath: localRepoPath(),
          baseRef: replacement.readOnly.commit,
        });
      else
        await resolveWorkspaceRefCommittish(_db, {
          agentId: input.agentId,
          projectId: input.projectId,
          workspaceRef: ctx.effective.parsed.workspaceRef,
          taskQualificationSnapshot,
          repoPath: localRepoPath(),
          trigger: input.trigger,
        });
    } else {
      const porcelain = await statusPorcelain({
        worktreePath: localRepoPath(),
      });

      if (porcelain.trim() !== "") {
        throw new MaisterError(
          "PRECONDITION",
          `repo_read agent launch refused: parent checkout ${localRepoPath()} is dirty — commit or stash first`,
        );
      }
    }
  }

  // Hold the shared worktree directory's mutex through provenance, row commit
  // and failure compensation. Keep its files outside the project checkout;
  // Git still runs before the PostgreSQL transaction.
  let initialAssignmentId: string | null = null;
  const allocateAndPersist = async (_db: Db): Promise<boolean> => {
    const captureInputs = async () => {
      const definition = ctx.effective;
      const snapshot = acceptedExecution?.settings.agentSnapshot;
      const capture = definition.manifest?.spec?.capabilities?.length
        ? await captureTaskAgentDefinition({
            runId,
            agentId: input.agentId,
            definition,
            definitionSha256:
              snapshot?.definitionSha256 ??
              buildAgentActivitySnapshot(input.agentId, definition)
                .definitionSha256,
            packageContentDigest:
              snapshot?.packageContentDigest ??
              (await taskAgentPackageContentDigest(definition.installedPath)),
          })
        : null;

      try {
        const packageInputs = await captureAddressedAgentPackages(
          capture
            ? await packageSkillMaterializationRoots(
                capture.definition,
                _db,
                input.projectId,
              )
            : [],
          definition.parsed.capabilityProfile?.skills,
        );

        return {
          files: [
            ...(await captureAddressedAgentContexts(
              _db as ExecutionDb,
              input.projectId,
              input.agentId,
              placementTransport,
            )),
            ...packageInputs.files,
          ],
          skills: packageInputs.skills,
        };
      } finally {
        await capture?.release();
      }
    };
    const addressedInputs = hostPreparesWorkspace
      ? await captureInputs()
      : undefined;
    if (hostPreparesWorkspace) {
      assertAddressedPackageSkillsSupported(
        resolution.runnerSnapshot.adapter,
        Boolean(addressedInputs?.skills.length),
      );
      if (
        ctx.effective.parsed.taskQualification?.role === "qualifier" &&
        !addressedInputs?.skills.some((s) => s.slug === "task-qualification")
      ) {
        operationalLaunchLog.warn(
          {
            runId,
            agentId: input.agentId,
            projectId: input.projectId,
            reason: "package_skill_view_integrity",
          },
          "remote qualifier launch refused: required task-qualification skill missing",
        );
        throw new MaisterError(
          "PRECONDITION",
          "Remote task qualification requires the packaged task-qualification skill",
          { details: { reason: "package_skill_view_integrity" } },
        );
      }
    }
    const workspaceInputs = addressedInputs?.files ?? [];
    let worktreePath: string | null = null;
    let branch: string | null = null;
    let baseCommit: string | null = null;
    // ADR-106: the resolved worktree base (instance → recommended → project main);
    // forks the worktree and is the promote target on the workspaces row. Stays
    // project main for non-worktree modes (unused there).
    let resolvedBranchBase = ctx.project.mainBranch;
    const gitSource = () => ({
      db: _db as ExecutionDb,
      projectId: input.projectId,
      repoPath: localRepoPath(),
      viewerUserId: null,
    });
    // M37 Phase 10 (ADR-099): a shared-mode child whose tree a sibling already
    // allocated reuses that tree — it gets NO workspaces row of its own (the
    // worktree_path column is UNIQUE; the allocating sibling owns the record).
    // startAgentSession recomputes the shared cwd from workspace_mode + rootRunId.
    let reuseSharedTree = false;
    // F3 (ADR-102): true ONLY when THIS launch actually ran addWorktree (an
    // allocator). The teardown on a deduped/failed insert must remove only a dir we
    // created — never a reused tree (sibling-owned) NOR an orphan dir we merely
    // claimed (a crashed prior launch's work).
    let allocatedWorktree = false;

    if (hostPreparesWorkspace) {
      resolvedBranchBase =
        draftSource?.branch ??
        acceptedExecution?.settings.baseBranch ??
        replacement?.worktree?.baseBranch ??
        (taskQualificationSnapshot?.role === "qualifier"
          ? taskQualificationSnapshot.target
          : null) ??
        ctx.link.branchBase ??
        ctx.effective.parsed.recommended?.branch_base ??
        ctx.project.mainBranch;
      if (workspace !== "none" && !isShared) {
        const observeRevision = (ref: string) =>
          observeSelectedWorkspaceRevision(
            input.projectId,
            ref,
            placementTransport,
          );

        baseCommit =
          draftSource?.commit ??
          acceptedExecution?.settings.baseCommit ??
          replacement?.worktree?.baseCommit ??
          replacement?.readOnly?.commit ??
          (ctx.effective.parsed.workspaceRef
            ? await resolveWorkspaceRefCommittish(_db, {
                agentId: input.agentId,
                projectId: input.projectId,
                workspaceRef: ctx.effective.parsed.workspaceRef,
                taskQualificationSnapshot,
                repoPath: ctx.project.repoPath,
                observeRevision,
                trigger: input.trigger,
              })
            : await observeRevision(resolvedBranchBase));
      }
      branch =
        workspace === "worktree"
          ? ctx.effective.parsed.kind === "operational"
            ? `maister-op/${runId}`
            : (acceptedExecution?.claim.identity.branch ??
              agentWorktreeBranchName({
                prefix: ctx.project.branchPrefix ?? "maister/",
                agentId: input.agentId,
                runId,
              }))
          : resolvedBranchBase;
    } else if (workspace === "worktree") {
      // ADR-106: resolve the worktree base — instance link override → agent
      // recommended → project main — and validate a DECLARED (non-fallback) base
      // against the project's branches BEFORE any git side-effect, so an unknown
      // ref is a clean PRECONDITION rather than a raw git failure.
      const declaredBranchBase =
        ctx.link.branchBase ??
        ctx.effective.parsed.recommended?.branch_base ??
        null;

      resolvedBranchBase = declaredBranchBase ?? ctx.project.mainBranch;
      if (replacement?.worktree)
        resolvedBranchBase = replacement.worktree.baseBranch;

      if (declaredBranchBase && !acceptedExecution && !replacement?.worktree) {
        const knownBranches = new Set(
          await listVisibleProjectBranches(gitSource()),
        );

        if (!knownBranches.has(declaredBranchBase)) {
          throw new MaisterError(
            "PRECONDITION",
            `branch base "${declaredBranchBase}" does not exist in ${ctx.project.slug}`,
          );
        }
      }

      if (acceptedExecution && !isShared) {
        const identity = acceptedExecution.claim.identity;

        if (!identity.branch || !acceptedExecution.settings.baseCommit)
          throw new MaisterError(
            "PRECONDITION",
            "Accepted agent checkout identity is incomplete",
            { details: { reason: "launch_agent_snapshot_incomplete" } },
          );
        branch = identity.branch;
        worktreePath = identity.worktreePath;
        baseCommit = acceptedExecution.settings.baseCommit;
        resolvedBranchBase = acceptedExecution.settings.baseBranch;
      } else if (isShared) {
        const rootRunId = input.rootRunId as string;
        let provenanceRunId: string = runId;

        branch = sharedAgentWorktreeBranchName({
          prefix: ctx.project.branchPrefix,
          rootRunId,
        });
        worktreePath = sharedAgentWorktreePath(ctx.project.slug, rootRunId);

        // F3 (ADR-102): the allocator-vs-reuser decision is DB-truth, NOT a bare
        // filesystem observation. A crash between addWorktree (git, outside the tx)
        // and the workspaces insert leaves an ORPHAN path on disk with no row;
        // trusting listWorktrees there made every later sibling "reuse" the path and
        // skip the insert, so the tree NEVER got a row (unresolvable for promote/diff/
        // GC). The `workspaces` row is the source of truth.
        const treeRow = await findSharedTreeWorkspace(_db, rootRunId);

        if (treeRow) {
          // A row exists ⇒ a sibling genuinely allocated the tree. Reuse the dir,
          // own no row.
          reuseSharedTree = true;
          provenanceRunId = treeRow.runId;
          if (acceptedExecution) {
            const [sharedWorkspace] = await _db
              .select()
              .from(workspaces)
              .where(eq(workspaces.id, treeRow.id));

            if (
              !sharedWorkspace ||
              sharedWorkspace.baseCommit !==
                acceptedExecution.settings.agentSnapshot?.sharedRoot?.baseCommit
            )
              throw new MaisterError(
                "PRECONDITION",
                "Shared agent checkout seed differs from its accepted root",
                { details: { reason: "launch_workspace_changed" } },
              );
            baseCommit = sharedWorkspace.baseCommit;
            branch = sharedWorkspace.branch;
            resolvedBranchBase = sharedWorkspace.targetBranch;
          }
        } else {
          // No row ⇒ THIS child owns the tree's row. Branch on whether the dir is
          // already present.
          const existing = await listWorktrees(localRepoPath());

          if (existing.some((w) => w.path === worktreePath)) {
            // ORPHAN-CLAIM: the path exists from a crashed prior allocation with no
            // surviving row. Reuse the dir (do NOT addWorktree — it would fail on the
            // existing path/branch) and claim the row below. The true base is lost;
            // promote/diff tolerate base_commit=null.
            baseCommit = null;
            provenanceRunId = await adoptExistingTreeOwner(
              worktreePath,
              provenanceRunId,
            );
            log.warn(
              { rootRunId, worktreePath },
              "shared tree orphan path claimed — no prior workspaces row",
            );
          } else {
            // ALLOCATOR: create the worktree.
            baseCommit =
              acceptedExecution?.settings.agentSnapshot?.sharedRoot
                ?.baseCommit ??
              (await resolveVisibleProjectBase(
                gitSource(),
                resolvedBranchBase,
              ));

            try {
              await addWorktree({
                projectRepoPath: localRepoPath(),
                worktreePath,
                branch,
                startPoint: baseCommit,
                provenance: {
                  version: 2,
                  runId,
                  parentRepoPath: localRepoPath(),
                  projectId: ctx.project.id,
                  branch,
                  workspaceKind: "agent",
                  createdAt: new Date().toISOString(),
                },
              });
              allocatedWorktree = true;
            } catch (err) {
              // M37 (ADR-100): a concurrent shared-mode sibling can allocate the tree
              // between the listWorktrees check and this add (TOCTOU). Re-check the
              // registry: if the path now exists, the sibling won the race — reuse the
              // dir and claim-as-orphan (base lost), letting the insert's
              // onConflictDoNothing arbitrate the single row. Otherwise it is a genuine
              // git failure → surface as a typed CONFLICT, never a raw 500.
              const after = await listWorktrees(localRepoPath());

              if (after.some((w) => w.path === worktreePath)) {
                baseCommit = null;
                provenanceRunId = await adoptExistingTreeOwner(
                  worktreePath,
                  provenanceRunId,
                );
              } else {
                throw new MaisterError(
                  "CONFLICT",
                  `shared worktree allocation failed for tree ${rootRunId}: ${
                    err instanceof Error ? err.message : String(err)
                  }`,
                );
              }
            }
          }
        }

        // Same leak class as the chain-depth gate above, and the ONE step here
        // that cannot be hoisted before the allocation — it verifies provenance ON
        // the created tree. Its PRECONDITION/CONFLICT throws sit before the
        // insert's compensating cleanup, so an allocator that fails here would
        // strand a tree with no `runs`/`workspaces` row. The `allocatedWorktree`
        // guard keeps F3 intact: a reused (sibling-owned) or orphan-claimed dir is
        // never removed.
        try {
          await ensureWorktreeProvenance({
            worktreePath,
            metadata: { runId: provenanceRunId },
          });
        } catch (err) {
          if (allocatedWorktree) {
            await removeWorktree({
              projectRepoPath: localRepoPath(),
              worktreePath,
            }).catch(() => undefined);
          }
          throw err;
        }

        // M37 (ADR-102): record the allocator-vs-reuser decision for the shared
        // tree. The allocator/claimer owns the single `workspaces` row (UNIQUE
        // worktree_path, inserted with onConflictDoNothing); a reuser child gets none
        // and the tree is resolved by root_run_id at promote.
        log.info(
          {
            rootRunId: input.rootRunId,
            worktreePath,
            branch,
            decision: reuseSharedTree ? "reuse" : "allocate",
          },
          reuseSharedTree
            ? "shared worktree tree reused by sibling (no workspaces row of its own)"
            : "shared worktree tree allocated (this child owns the workspaces row)",
        );
      } else {
        branch = agentWorktreeBranchName({
          prefix: ctx.project.branchPrefix ?? "maister/",
          agentId: input.agentId,
          runId,
        });
        worktreePath = agentWorkdirPath(ctx.project.slug, runId);
        const pinnedBaseCommit: string =
          replacement?.worktree?.baseCommit ??
          (await resolveVisibleProjectBase(gitSource(), resolvedBranchBase));

        baseCommit = pinnedBaseCommit;
        if (input.retryClaim) {
          await allocateAgentRetryWorktree(_db, input.retryClaim, {
            runId,
            projectId: input.projectId,
            repositoryPath: localRepoPath(),
            path: worktreePath,
            branch,
            baseCommit: pinnedBaseCommit,
          });
        } else
          await addWorktree({
            projectRepoPath: localRepoPath(),
            worktreePath,
            branch,
            startPoint: pinnedBaseCommit,
            provenance: {
              version: 2,
              runId,
              parentRepoPath: localRepoPath(),
              projectId: ctx.project.id,
              branch,
              workspaceKind: "agent",
              createdAt: new Date().toISOString(),
            },
          });
        allocatedWorktree = true;
      }
    }

    // M39 Phase 5 (ADR-106): resolve the effective runner policy (autoApply →
    // B1/B2 axes, onBudgetBreach → the budget-terminal axis) in the Q3 order
    // instance-override → agent recommended → project execution-policy default
    // (then the supervised floor), and snapshot it onto the run so the budget
    // watchdog + HITL boundary read the snapshot (never a post-launch projection).
    // The project base is load-bearing: it carries the budget axis the agent
    // recommendation never declares, so a project token ceiling actually binds an
    // agent run.
    const executionPolicy =
      acceptedExecution?.settings.executionPolicy ??
      retryIntent?.recipe.policy ??
      resolveAgentContextExecutionPolicy(ctx);

    // ADR-111 (D5): resolve the effective agent config ONCE here and snapshot it
    // onto the run row. buildAgentPrompt reads THIS snapshot at spawn — never
    // re-resolving from the (mutable) definition/link. null when the agent
    // declares no config (the column stays null).
    const resolvedConfig =
      acceptedExecution?.configuration ??
      retryIntent?.recipe.configuration ??
      resolveAgentConfig(
        ctx.effective.parsed.config,
        input.externalAdmission
          ? { ...ctx.link.config, ...input.externalAdmission.configuration }
          : ((ctx.link.config as Record<string, unknown> | null) ?? null),
      );
    const agentConfig =
      Object.keys(resolvedConfig).length > 0 ? resolvedConfig : null;

    log.debug(
      {
        runId,
        agentId: input.agentId,
        configKeys: agentConfig ? Object.keys(agentConfig) : [],
      },
      "[ADR-111] resolved agent config snapshot",
    );

    const resolvedBrainContext = await resolveLaunchBrainContext(_db, {
      projectId: input.projectId,
      flowOrAgentDefault: ctx.effective.parsed.ambientMemoryEnabled,
      runOverride: input.brainContext ?? null,
    });
    const runRow = {
      id: runId,
      runKind: "agent" as const,
      agentKind: ctx.effective.parsed.kind,
      sourceAgentId: input.agentId,
      launchedAt: sql`CURRENT_TIMESTAMP`,
      activitySortAt: sql`CURRENT_TIMESTAMP`,
      activityTimestampProvenance: "launch" as const,
      agentActivitySnapshot: withAgentComparisonScopes(
        {
          ...buildAgentActivitySnapshot(input.agentId, ctx.effective),
          ...(retryIntent
            ? {
                retryOrigin: {
                  sourceRunId: retryIntent.sourceRunId,
                  intentId: retryIntent.id,
                  originalEventId: retryIntent.recipe.trigger.eventId,
                  strategy: retryRecipeStrategy(retryIntent.recipe),
                },
              }
            : {}),
        },
        {
          configuration: agentConfig,
          operationalContract: ctx.effective.parsed.completion?.contract,
          trigger: input.trigger,
          taskId: input.taskId ?? null,
          runner: resolution.runnerSnapshot,
          workspace,
          hostId: placementHost.id,
        },
      ),
      executionDataPlaneMode,
      agentChainDepth: chain.depth,
      agentId: input.agentId,
      retryOfRunId: retryIntent?.sourceRunId ?? null,
      executionPolicy,
      agentConfig,
      triggerSource: input.trigger.source,
      triggerEventId: input.trigger.eventId ?? null,
      agentEventClaimId: eventClaim?.id ?? null,
      triggerPayload: input.trigger.payload ?? null,
      scheduledRequestSnapshot,
      agentScheduleId: input.agentScheduleId ?? null,
      agentWorkspace: workspace,
      taskId: input.taskId ?? null,
      taskAdmissionSnapshot: taskAdmission?.snapshot ?? null,
      taskLaunchIntentId: acceptedExecution?.intent.id ?? null,
      ...(acceptedExecution
        ? { deliveryPolicySnapshot: acceptedExecution.settings.deliveryPolicy }
        : {}),
      ...(acceptedExecution
        ? {
            promotionHold: acceptedExecution.settings.autoPromote
              ? null
              : {
                  source: "launch" as const,
                  reason:
                    "Automatic promotion was disabled for this accepted launch",
                  createdAt: new Date().toISOString(),
                },
          }
        : {}),
      taskQualificationSnapshot,
      projectId: input.projectId,
      ...(draftSource ? { createdByUserId: draftSource.createdByUserId } : {}),
      ...(specialistAssignment
        ? { createdByUserId: specialistAssignment.userId }
        : input.userId
          ? { createdByUserId: input.userId }
          : {}),
      flowId: null,
      // M42 (ADR-114): runner identity lives on `run_sessions` (inserted below).
      status: "Pending" as const,
      currentStepId: "agent",
      flowVersion: "agent",
      flowRevision: "manual",
      // M37 (ADR-098): run-tree linkage. delegation_snapshot records the CHILD's
      // launch-time effective agent-def (skill-context rule 207 — id + pinned
      // revision only; the resolved runner stays in runner_snapshot above). Set
      // only for a delegated child (parentRunId present).
      parentRunId: input.parentRunId ?? null,
      rootRunId: input.rootRunId ?? null,
      launchMode: input.launchMode ?? null,
      delegationSnapshot: input.parentRunId
        ? {
            agentDefinitionId: input.agentId,
            revisionId: ctx.effective.packageInstallId,
            ...(nativeInput ? { nativeInput } : {}),
          }
        : null,
      // ADR-165: the launch-time public-result contract, written in the SAME
      // insert as the run it binds. NULL when the delegation named no profile.
      resultContract:
        ctx.effective.parsed.kind === "operational"
          ? buildOperationalContract(ctx.effective)
          : (input.resultContract ?? null),
      // M37 Phase 8 (ADR-099): persistent swarm-member flags.
      persistent: input.persistent ?? false,
      addressableKey: input.addressableKey ?? null,
      // M37 Phase 10 (ADR-099): worktree allocation mode — read by the scheduler
      // serialization guard and by startAgentSession's shared-cwd resolution.
      workspaceMode: input.workspaceMode ?? null,
      // ADR-234: resolve & snapshot launch-time ambient-brain decision.
      brainContext: resolvedBrainContext,
    };

    assertRunKindInvariant({
      id: runId,
      runKind: "agent",
      taskId: runRow.taskId,
      flowId: null,
      flowRevisionId: null,
      flowVersion: runRow.flowVersion,
      flowRevision: runRow.flowRevision,
      agentId: input.agentId,
    });

    try {
      const inserted = await _db.transaction(async (tx: Db) => {
        if (eventClaim || input.trigger.issuer) {
          const current = await lockAgentEventClaim(tx, input);

          if (current?.id !== eventClaim?.id)
            throw new MaisterError("CONFLICT", "Event identity changed");
          if (current?.runId && !replacementEvent) return false;
        }
        if (acceptedExecution) await acceptedExecution.beginBinding(tx);
        if (inheritedPlacement) {
          await takeSchedulerLock(tx);
          await assertChildPlacement(tx, placementHost, {
            ...workspaceDemand,
            projectId: input.projectId,
            policyKind: "pinned",
            runnerIds,
            runnerConfigs: {
              [resolution.runnerId]: workspaceEvidenceDigest(
                resolution.runnerSnapshot,
              ),
            },
          });
        }
        if (input.externalAdmission)
          await input.externalAdmission.bind(tx, runId, ctx, resolution);
        if (interactivePlacement && placementPolicy) {
          await takeSchedulerLock(tx);
          await assertInteractiveProjectPlacement(
            tx,
            ctx.project,
            runnerIds,
            interactivePlacement,
            placementPolicy,
            workspaceDemand,
          );
        } else if (
          hostPreparesWorkspace &&
          ctx.effective.parsed.kind === "operational" &&
          !inheritedPlacement
        ) {
          await takeSchedulerLock(tx);
        }
        if (input.userId && !specialistAssignment && !acceptedExecution) {
          await assertTaskLaunchUserAuthority(
            tx as ExecutionDb,
            input.projectId,
            input.userId,
            ["launchRun"],
          );
        }
        const work = input.delegatedWork
          ? (await retainDelegatedWorkInTransaction(tx, input.delegatedWork))
              .work
          : null;

        if (work) {
          const target = work.definition.target;
          const expected = work.definition.objectiveInput.expectedResult;
          const contract = runRow.resultContract;
          const pinned = runRow.agentActivitySnapshot;

          if (
            work.reservedRunId !== runId ||
            work.definition.parent.runId !== input.parentRunId ||
            work.definition.parent.rootRunId !== input.rootRunId ||
            target.kind !== "project_agent" ||
            target.projectId !== input.projectId ||
            target.attachmentId !== ctx.link.id ||
            target.role.agentId !== input.agentId ||
            target.role.packageInstallId !== pinned.packageInstallId ||
            target.role.packageRevision !== pinned.packageRevision ||
            target.role.definitionSha256 !== pinned.definitionSha256 ||
            target.configurationSha256 !== contentDigest(agentConfig) ||
            nativeInput?.prompt !== work.definition.objectiveInput.input ||
            contract?.schemaRef !== expected.schemaRef ||
            contract?.schemaVersion !== expected.schemaVersion ||
            contract?.sha256 !== expected.sha256 ||
            contract?.required !== true
          )
            throw new MaisterError(
              "CONFLICT",
              "Child launch does not match the retained delegated work",
              {
                details: { reason: "delegated_work_binding_changed" },
              },
            );
          if (work.childRunId !== null) return false;
        }
        if (input.retryClaim) await assertAgentRetryClaim(tx, input.retryClaim);
        const assignmentCapture = specialistAssignment
          ? await prepareProjectAssignmentAdmission(
              tx,
              specialistAssignment,
              {
                projectId: input.projectId,
                runId,
                triggerSource: input.trigger.source,
                triggerEventId: input.trigger.eventId ?? null,
                agentScheduleId: input.agentScheduleId ?? null,
                bindingId: ctx.link.id,
                effective: ctx.effective,
                configuration: agentConfig,
                executionPolicy,
                resultContract: runRow.resultContract,
                scheduledRequestSnapshot: runRow.scheduledRequestSnapshot,
                agentChainDepth: chain.depth,
              },
              replacement,
            )
          : null;

        if (taskQualificationSnapshot?.role === "qualifier" && input.taskId) {
          await tx
            .select({ id: tasks.id })
            .from(tasks)
            .where(
              and(
                eq(tasks.id, input.taskId),
                eq(tasks.projectId, input.projectId),
              ),
            )
            .for("update");
          await verifyQualificationSourceInTx?.(tx as ExecutionDb);
          const currentQualInput = await loadTaskQualificationInput(
            tx,
            input.projectId,
            input.taskId,
          );
          if (
            currentQualInput.inputRevision !==
              taskQualificationSnapshot.inputRevision ||
            currentQualInput.inputDigest !==
              taskQualificationSnapshot.inputDigest ||
            currentQualInput.target !== taskQualificationSnapshot.target
          ) {
            throw retryIntent
              ? retryRefusal("retry_context_changed")
              : new MaisterError(
                  "CONFLICT",
                  "Task qualification input changed before launch",
                  { details: { reason: "qualification_stale" } },
                );
          }
          const qualificationReason = await concurrentQualificationReason(tx, {
            projectId: input.projectId,
            taskId: input.taskId,
            excludeIntentId: retryIntent?.id,
          });

          if (qualificationReason) throw retryRefusal(qualificationReason);
        }
        if (taskAdmission) await taskAdmission.apply(tx);
        // ADR-163: a DELEGATED child's depth + shared fan-out bound is decided
        // here, in the same transaction as the run INSERT and under the
        // per-orchestrator advisory lock, so the count includes every committed
        // sibling of BOTH kinds and two concurrent delegations cannot both land.
        // This one call guards every edge that reaches this launcher — the ext
        // delegate route, run_plan's source launch, and the as-plan auto-launcher
        // — because all of them arrive through this single insert. No-op for a
        // top-level run (no parentRunId).
        if (input.parentRunId) {
          if (participant) {
            await lockDelegationParent(tx, input.parentRunId);
            const [existing] = await tx
              .select({ id: runs.id })
              .from(runs)
              .where(
                draftRoundIdentity(
                  input.parentRunId,
                  participant.nodeAttemptId,
                  participant.round,
                  participant.participantId,
                ),
              );

            if (existing) return false;
          }
          await admitDelegatedChild(tx, {
            parentRunId: input.parentRunId,
            expectedRootRunId: input.rootRunId ?? undefined,
            ...(work && {
              assignmentBounds: work.bounds,
              reservedRunId: work.reservedRunId,
            }),
            ...(acceptedExecution
              ? { launchIntentId: acceptedExecution.intent.id }
              : {}),
          });
        }

        if (draftSource && draftIdentity)
          await lockDraftSource(
            tx,
            draftIdentity,
            draftSource,
            resolution.runnerSnapshot,
            input.agentId,
          );

        // Claim-first: the INSERT itself is the at-least-once dedup claim. The
        // persistent addressable_key uniqueness is enforced by the pre-insert
        // check above (the deterministic path); the partial index is the
        // last-line backstop against a duplicate ROW (a true insert race just
        // dedups here — no duplicate is ever written).
        const agentScheduleId = await liveAgentScheduleId(tx, {
          scheduleId: cronEvidence?.scheduleId ?? input.agentScheduleId ?? null,
          agentId: input.agentId,
          projectId: input.projectId,
        });

        if (input.agentTriggerReservation)
          await loadCronLaunchEvidence(tx, {
            agentId: input.agentId,
            projectId: input.projectId,
            reservation: input.agentTriggerReservation,
          });
        const projectAgentProfile = retryIntent
          ? retryIntent.recipe.version === 2
            ? (retryIntent.recipe.projectAgentProfile ?? null)
            : null
          : await captureProjectAgentProfile(tx, {
              projectId: input.projectId,
              agentId: input.agentId,
              packageName: ctx.effective.packageName,
              packageInstallId: ctx.effective.packageInstallId,
              definition: ctx.effective.parsed,
            });

        if (
          projectAgentProfile?.addressedPackageSkills &&
          addressedInputs &&
          !isDeepStrictEqual(
            projectAgentProfile.addressedPackageSkills,
            addressedInputs.skills,
          )
        )
          throw new MaisterError(
            "PRECONDITION",
            "Addressed package skill selection changed since the admitted Run",
            { details: { reason: "package_skill_view_integrity", runId } },
          );
        if (
          input.trigger.source === "domain_event" &&
          input.trigger.eventId != null
        )
          await lockProjectAutomationSource(
            tx,
            input.projectId,
            input.trigger.eventId,
            scratchAutomationTriggerRunId(input.trigger.payload),
          );

        const rows = await tx
          .insert(runs)
          .values({
            ...runRow,
            projectAgentProfile:
              projectAgentProfile && addressedInputs
                ? {
                    ...projectAgentProfile,
                    addressedPackageSkills: addressedInputs.skills,
                  }
                : projectAgentProfile,
            agentScheduleId,
            knowledgeAccess:
              assignmentCapture ??
              (await nativeKnowledgeCaptureAtLaunch(tx, runRow.resultContract, {
                parentRunId: input.parentRunId ?? null,
                sourceRestrictions: [
                  { kind: "project_context", projectId: input.projectId },
                ],
              })),
          })
          .onConflictDoNothing()
          .returning({ id: runs.id });

        if (rows.length === 0) return false;
        if (eventClaim && !retryIntent)
          await linkInitialEventRun(tx, eventClaim.id, runId);
        if (work) await bindDelegatedWorkRunInTransaction(tx, work);

        // M42 (ADR-114): a standalone agent run is a single-`default`-session run.
        await tx.insert(runSessions).values({
          id: randomUUID(),
          ...defaultRunSessionValues(runId, resolution),
        });
        // ADR-166 D3: every new run is placed on the local host at launch (epoch
        // 1, `launch`); the driver binds to this assignment when it spawns.
        const placement = await mintPlacement(tx as unknown as ExecutionDb, {
          runId,
          reason: "launch",
          host: placementHost,
        });
        if (
          interactivePlacement ||
          (hostPreparesWorkspace &&
            ctx.effective.parsed.kind === "operational" &&
            !inheritedPlacement &&
            !acceptedExecution)
        ) {
          const reason = await reserveRunHostCapacity(tx, runId);

          if (reason)
            throw new MaisterError(
              "EXECUTOR_UNAVAILABLE",
              "A supervisor slot is unavailable for this Agent Run",
              {
                details: { reason },
              },
            );
        }

        initialAssignmentId = placement.id;

        // A reused shared tree already has a workspaces row owned by its allocator
        // (worktree_path is UNIQUE), so a reusing sibling inserts none. F3
        // (ADR-102): the allocator/orphan-claimer insert is onConflictDoNothing on
        // worktree_path so two concurrent allocators/claimers don't 23505 — one
        // inserts, the other no-ops (its run still launches; the tree keeps exactly
        // one row).
        if (hostPreparesWorkspace && branch) {
          const inputDigest =
            acceptedExecution?.intent.inputDigest ??
            contentDigest({
              runId,
              workspace,
              agentConfig,
              baseCommit,
              runnerId: resolution.runnerId,
            });
          const metadata = {
            projectId: input.projectId,
            branch,
            baseBranch: resolvedBranchBase,
            baseCommit,
            targetBranch:
              acceptedExecution?.settings.targetBranch ?? resolvedBranchBase,
            promotionMode: acceptedExecution?.settings.promotionMode,
          };
          const owner = { host: placementHost, assignment: placement };

          const ownedBranchRef =
            ctx.effective.parsed.kind === "operational" &&
            workspace === "worktree"
              ? `refs/heads/maister-op/${runId}`
              : null;

          let reservedWorkspaceId: string;
          if (isShared) {
            const [root] = await (tx as ExecutionDb)
              .select()
              .from(workspaces)
              .where(
                and(
                  eq(workspaces.runId, input.rootRunId!),
                  eq(workspaces.projectId, input.projectId),
                  eq(workspaces.executionHostId, placementHost.id),
                  eq(workspaces.ownershipKind, "host_owned"),
                  isNull(workspaces.removedAt),
                ),
              )
              .for("share");

            if (
              !root?.executionWorkspaceId ||
              !root.workspaceGeneration ||
              !sharedRoot ||
              root.id !== sharedRoot.id ||
              root.executionWorkspaceId !== sharedRoot.executionWorkspaceId ||
              root.workspaceGeneration !== sharedRoot.workspaceGeneration ||
              !root.workspaceMaterializationGeneration ||
              root.workspaceMaterializationGeneration !==
                sharedRoot.workspaceMaterializationGeneration ||
              root.gitRecoveryClaim
            )
              throw new MaisterError(
                "PRECONDITION",
                "Shared work requires a ready workspace on its original supervisor",
                { details: { reason: "shared_root_host_unavailable" } },
              );
            reservedWorkspaceId = await reserveHostWorkspace(
              tx as ExecutionDb,
              owner,
              {
                ...metadata,
                branch: root.branch,
                baseCommit: root.baseCommit,
                rootWorkspaceId: root.id,
              },
              {
                mode: "sharedWorktree",
                parentHandle: root.executionWorkspaceId,
                parentGeneration: root.workspaceGeneration,
                inputDigest,
              },
              workspaceInputs,
            );
          } else if (workspace === "none") {
            reservedWorkspaceId = await reserveHostWorkspace(
              tx as ExecutionDb,
              owner,
              metadata,
              {
                mode: "emptyDirectory",
                inputDigest,
              },
              workspaceInputs,
            );
          } else {
            if (!baseCommit)
              throw new MaisterError(
                "PRECONDITION",
                "Selected supervisor preparation requires a frozen source revision",
                { details: { reason: "source_revision_required" } },
              );
            reservedWorkspaceId = await reserveHostWorkspace(
              tx as ExecutionDb,
              owner,
              metadata,
              workspace === "repo_read"
                ? {
                    mode: "readOnlyCheckout",
                    repositoryId: input.projectId,
                    commit: baseCommit,
                    inputDigest,
                  }
                : {
                    mode: "ownWorktree",
                    repositoryId: input.projectId,
                    commit: baseCommit,
                    inputDigest,
                    ...(ownedBranchRef
                      ? {
                          branch: {
                            ref: ownedBranchRef,
                            exclusive: true as const,
                          },
                        }
                      : {}),
                  },
              workspaceInputs,
            );
          }
          if (ctx.effective.parsed.kind === "operational") {
            const hostStoreId = await resolveHostStoreIdInTx(
              tx as ExecutionDb,
              placementHost,
            );
            await tx.insert(operationalWorkspaceResources).values({
              id: randomUUID(),
              runId,
              ownerKind: "project",
              projectId: input.projectId,
              companyId: null,
              role: "primary",
              ordinal: 0,
              workspaceId: reservedWorkspaceId,
              executionHostId: placementHost.id,
              hostStoreId,
              executionWorkspaceId: null,
              workspaceGeneration: 1,
              resourceKind: operationalResourceKindForWorkspace(workspace),
              contextProjectId: null,
              contextSlug: null,
              ownedBranchRef,
              pinnedCommit: baseCommit,
              contextVectorDigest: null,
            });
            const capturedContexts =
              parseWorkspaceContextInputFiles(workspaceInputs);
            for (const [ordinal, ctxMount] of capturedContexts.entries()) {
              await tx.insert(operationalWorkspaceResources).values({
                id: randomUUID(),
                runId,
                ownerKind: "project",
                projectId: input.projectId,
                companyId: null,
                role: "context",
                ordinal,
                workspaceId: reservedWorkspaceId,
                executionHostId: placementHost.id,
                hostStoreId,
                executionWorkspaceId: null,
                workspaceGeneration: 1,
                resourceKind: "ephemeral_checkout",
                contextProjectId: ctxMount.repositoryId,
                contextSlug: ctxMount.slug,
                ownedBranchRef: null,
                pinnedCommit: ctxMount.commit,
                contextVectorDigest: null,
              });
            }
            operationalLaunchLog.info(
              {
                runId,
                workspaceId: reservedWorkspaceId,
                hostId: placementHost.id,
                mode:
                  workspace === "none"
                    ? "emptyDirectory"
                    : workspace === "repo_read"
                      ? "readOnlyCheckout"
                      : "ownWorktree",
                ownedBranchRef,
                contextCount: capturedContexts.length,
              },
              "reserved pending host-owned operational workspace",
            );
          }
        } else if (
          workspace === "worktree" &&
          worktreePath &&
          branch &&
          !reuseSharedTree
        ) {
          await tx
            .insert(workspaces)
            .values({
              id: randomUUID(),
              runId,
              projectId: input.projectId,
              branch,
              worktreePath,
              parentRepoPath: localRepoPath(),
              baseBranch: resolvedBranchBase,
              baseCommit,
              targetBranch:
                acceptedExecution?.settings.targetBranch ?? resolvedBranchBase,
              ...(acceptedExecution
                ? { promotionMode: acceptedExecution.settings.promotionMode }
                : {}),
            })
            .onConflictDoNothing({ target: workspaces.worktreePath });
        }

        if (specialistAssignment) {
          const appointment = {
            runId,
            inputRevision: specialistAssignment.inputRevision,
            expectedRevision: specialistAssignment.expectedRevision,
          };

          if (replacement)
            await linkSpecialistAssignmentRunInTransaction(
              tx,
              specialistAssignment.userId,
              specialistAssignment.assignmentId,
              { ...appointment, role: "continuation", work: null },
            );
          else
            await activateInitialSpecialistAssignmentRunInTransaction(
              tx,
              specialistAssignment.userId,
              specialistAssignment.assignmentId,
              { ...appointment, role: "specialist" },
            );
          await assertNativeRunKnowledgeInputsInTransaction(tx, runId);
        }
        if (input.retryClaim)
          await recordAgentRetrySuccessor(tx, input.retryClaim, runId);
        if (input.taskId) {
          await cancelOpenAgentQuestionsForTaskInTransaction(tx, {
            taskId: input.taskId,
            supersedingRunId: runId,
          });
        }
        if (acceptedExecution) await acceptedExecution.bindRun(tx);

        return true;
      });

      if (!inserted) {
        // Only tear down a worktree THIS launch created — never a shared tree a
        // sibling owns, nor an orphan dir we merely claimed (F3).
        if (
          worktreePath &&
          allocatedWorktree &&
          !input.retryClaim &&
          !acceptedExecution
        ) {
          await removeWorktree({
            projectRepoPath: localRepoPath(),
            worktreePath,
          }).catch(() => undefined);
        }

        return false;
      }
    } catch (err) {
      if (acceptedExecution)
        log.error(
          {
            runId,
            intentId: acceptedExecution.intent.id,
            stage: "agent_run_binding",
            ...queryErrorDiagnostics(err),
          },
          "accepted agent run binding failed",
        );
      if (
        worktreePath &&
        allocatedWorktree &&
        !input.retryClaim &&
        !acceptedExecution
      ) {
        await removeWorktree({
          projectRepoPath: localRepoPath(),
          worktreePath,
        }).catch(() => undefined);
      }
      throw redactQueryError(err);
    }

    return true;
  };
  const allocate = async (): Promise<boolean> => {
    if (!eventClaim) return allocateAndPersist(_db);

    return withEventAllocation(
      _db,
      input,
      eventClaim.id,
      async (connection, locked) => {
        if (locked.runId && !replacementEvent) return false;

        return allocateAndPersist(connection);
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

  if (!inserted) {
    if (eventClaim) {
      const winner = await (_db as ExecutionDb).transaction((tx) =>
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
    startResult = await startAllocatedRun(_db, runId);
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
      _db,
      runId,
      "agent_workspace_prepare_failed",
      { expectedAssignmentId: initialAssignmentId },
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
          _db,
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

function runnerDelegationSnapshot(
  value: unknown,
): Extract<DelegationSnapshot, { kind: "runner" }> | null {
  if (!isRecord(value) || value.kind !== "runner") return null;

  if (
    typeof value.runnerId !== "string" ||
    typeof value.participantId !== "string" ||
    typeof value.nodeId !== "string" ||
    typeof value.nodeAttemptId !== "string" ||
    typeof value.round !== "number" ||
    value.workspaceMode !== "repo_read"
  ) {
    return null;
  }

  return value as Extract<DelegationSnapshot, { kind: "runner" }>;
}

async function startConsensusRunnerDraftSession(args: {
  db: Db;
  hosts: ExecutionHosts;
  run: Record<string, any>;
  project: Record<string, any>;
  payload: ConsensusDraftPayload;
  snapshot: RunnerSnapshot;
  assignmentId: string | null;
}): Promise<void> {
  const runId = args.run.id as string;
  const addressed = await readAddressedSharedRoot(args.db, runId);

  try {
    if (!addressed) {
      const cwd = requireLocalProjectPath(
        args.project.repoPath,
        "agents/launch",
      );

      await materializeAgentReadOnlySettings(
        cwd,
        args.snapshot.adapter,
        runId,
      ).catch((err: unknown) => {
        log.warn(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "L2 materialization failed — L1 carries consensus runner draft read-only contract",
        );
      });
    }
    const execution = await bindAgentExecution(
      args.hosts,
      runId,
      args.assignmentId,
    );
    // S2.7: the draft's accepted input, create and prompt belong to one durable
    // turn, so a dead consumer stack can never lose the participant's answer.
    const turn = await args.db.transaction((tx: ExecutionDb) =>
      admitAgentGenerationTurn(tx, {
        runId,
        assignmentId: execution.client.assignment.id,
        variant: "consensus_draft",
        prompt: consensusDraftPromptBlock(args.payload),
      }),
    );

    await assertTaskAdmissionForDispatch(args.db, runId);
    const session = await execution.client.createOwnedSession(
      { variant: "agent", turnId: turn.id, promptOrdinal: turn.ordinal },
      async () => ({
        stepId: "agent",
        executor: runnerExecutorInput(args.snapshot),
        runner: runnerSupervisorInput({ snapshot: args.snapshot }),
        adapterLaunch: mergeRunnerAdapterLaunch(args.snapshot),
        readOnlySession: true,
        ...(args.run.acpSessionId
          ? { resumeSessionId: args.run.acpSessionId }
          : {}),
      }),
    );

    const draft = {
      runId,
      participantId: args.payload.participantId,
      nodeId: args.payload.nodeId,
      nodeAttemptId: args.payload.nodeAttemptId,
      round: args.payload.round,
      runnerId: args.run.runnerId ?? null,
    };

    // The dispatch below AWAITS the whole turn's application, so this marker
    // has to be emitted first: logged after it, "session started" timestamps
    // the settle and reads as a session that began after its own run ended.
    log.info(draft, "consensus runner draft session started");
    await dispatchStoredAgentTurn(args.db, execution, turn, session.sessionId);
    log.info(draft, "consensus runner draft turn settled");
  } catch (err) {
    if (err instanceof AgentPromptQuarantined) throw err;
    if (isFencedError(err)) {
      // ADR-166: a newer driver generation owns the run — yield untouched.
      log.warn({ runId }, "consensus runner draft session fenced — yielding");

      return;
    }
    // The claimed draft turn stays claimed; the agent continuation worker
    // re-drives it once its session incarnation is durable.
    if (err instanceof PromptIncarnationPending) {
      log.warn(
        { runId, hostSessionId: err.details?.hostSessionId },
        "agent-prompt-admission-yielded",
      );

      return;
    }
    // Another caller — the agent continuation worker re-driving this claimed
    // turn — owns the in-flight create; it finishes the turn, not this one.
    if (err instanceof SessionCreatePending) {
      log.warn(
        { runId, commandId: err.details?.commandId },
        "consensus-draft-create-pending-yielded",
      );

      return;
    }
    log.error(
      { runId, ...queryErrorDiagnostics(err) },
      "consensus runner draft session spawn/prompt failed",
    );
    await finalizeAgentRun(runId, "Failed", {
      db: args.db,
      reason: "consensus_draft_spawn_failed",
      expectedAssignmentId: args.assignmentId,
    });
  }
}

/** Preserve the launch module's legacy DB seam; terminal work lives in the typed adapter. */
export async function finalizeAgentRun(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: Omit<AgentFinalizeOptions, "db"> & { db?: Db } = {},
): ReturnType<typeof finalizeAgentRunPrepared> {
  return finalizeAgentRunPrepared(runId, outcome, opts);
}

/** Acceptance persists before any capacity or host operation. */
export async function sendAgentMessage(
  childRunId: string,
  prompt: string,
  opts: SendAgentMessageOptions = {},
): Promise<SendAgentMessageResult> {
  return executeSendAgentMessage(childRunId, prompt, opts, startAgentSession);
}

export async function reworkChildRun(
  childRunId: string,
  prompt: string,
  opts: ReworkChildRunOptions = {},
): Promise<ReworkChildRunResult> {
  return executeReworkChildRun(childRunId, prompt, opts, startAgentSession);
}

export async function prepareAgentSpecialistInputMedia(
  db: ExecutionDb,
  input: {
    turn: Pick<AgentTurn, "id" | "runId" | "variant" | "ordinal">;
    client: AgentExecution["client"];
    existingBlockCount: number;
    signal?: AbortSignal;
  },
) {
  if (input.turn.variant !== "initial" || input.turn.ordinal !== 0) {
    return { contentBlocks: [], objectIds: [] };
  }

  return materializeSpecialistInputAttachments(db, {
    client: input.client,
    runId: input.turn.runId,
    scopeKey: `agent-initial:${input.turn.runId}:${input.turn.id}`,
    existingBlockCount: input.existingBlockCount,
    signal: input.signal,
  });
}

async function dispatchStoredAgentTurn(
  db: ExecutionDb,
  execution: AgentExecution,
  turn: AgentTurn,
  sessionId: string,
  signal?: AbortSignal,
  specialistPlacementId?: string,
  transport?: ExecutionHosts["transport"],
  yieldOnPendingIntegrity?: boolean,
): Promise<void> {
  signal?.throwIfAborted();
  const draft = turn.variant === "consensus_draft";

  observeOwnedAgentSession(
    db,
    execution,
    turn,
    sessionId,
    signal,
    specialistPlacementId,
  );
  await waitForPromptIncarnation(db, execution.client, sessionId, signal);
  try {
    await assertOperationalDispatchIntegrity(db, turn.runId, {
      verifyPhase: "pre_prompt",
      assignmentId: execution.client.assignment.id,
      dispatchKey: `pre_prompt:${execution.client.assignment.id}:${turn.id}`,
      yieldWhenPending: yieldOnPendingIntegrity,
      ...(transport ? { transport } : {}),
      signal,
    });
  } catch (error) {
    if (error instanceof OperationalIntegrityVerifyPendingError) throw error;
    if (
      await recordAgentDispatchIntegrityFailure(
        db,
        {
          runId: turn.runId,
          assignmentId: execution.client.assignment.id,
          turnId: turn.id,
          hostSessionId: sessionId,
        },
        error,
      )
    )
      return;
    throw error;
  }
  const recipient = { turn, client: execution.client };
  const resources = await prepareAgentQuestionMedia(db, recipient, signal);
  const specialistMedia = await prepareAgentSpecialistInputMedia(db, {
    turn,
    client: execution.client,
    existingBlockCount: 1 + (resources?.length ?? 0),
    signal,
  });
  const allMediaBlocks = [
    ...(resources ?? []).map(({ objectId, name, mimeType }) => ({
      type: "runtime_object" as const,
      objectId,
      name,
      mimeType,
    })),
    ...specialistMedia.contentBlocks,
  ];
  const handle = await execution.client.prompt(
    sessionId,
    {
      stepId: "agent",
      prompt: turn.prompt,
      ...(allMediaBlocks.length > 0 && {
        contentBlocks: [
          { type: "text" as const, text: turn.prompt },
          ...allMediaBlocks,
        ],
      }),
    },
    {
      admitOwner: async (tx) => {
        if (resources) await assertAgentQuestionMedia(tx, recipient, resources);
        if (specialistMedia.objectIds.length > 0) {
          await assertRuntimeObjectsReferenceable(
            tx,
            specialistMedia.objectIds,
          );
        }

        return draft
          ? admitConsensusDraftPrompt(tx, execution.client, sessionId, turn.id)
          : admitAgentTurnPrompt(tx, execution.client, sessionId, turn.id);
      },
    },
  );

  if (turn.prompt.includes("## MAIster memory-authoring ("))
    await recordRunMemoryAuthoringDelivery(
      db,
      turn.runId,
      handle.commandId,
      turn.prompt,
    );
  await (draft ? waitForConsensusDraftPrompt : waitForAgentPrompt)(
    db,
    execution.client,
    handle.commandId,
    signal,
  );
}

// Drives one standalone agent session end-to-end: spawn (resume-aware),
// prompt, then consume supervisor events until a terminal transition.
export async function startAgentSession(
  runId: string,
  opts: AgentSessionStartOptions = {},
): Promise<void> {
  const db: Db = opts.db ?? getDb();
  const executionHosts = opts.executionHosts ?? createExecutionHosts({ db });
  const [source] = await db
    .select({
      assignmentId: runs.executionAssignmentId,
      resultContract: runs.resultContract,
      knowledgeAccess: runs.knowledgeAccess,
      companyId: runs.companyId,
      agentKind: runs.agentKind,
      projectId: runs.projectId,
      status: runs.status,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const expectedAssignmentId =
    opts.assignmentId === undefined
      ? (source?.assignmentId ?? null)
      : opts.assignmentId;

  if (
    source?.agentKind === "operational" &&
    source.projectId &&
    expectedAssignmentId &&
    source.status === "Running" &&
    (await recoverAgentContinuationSettlement(
      db,
      executionHosts,
      runId,
      expectedAssignmentId,
    ))
  )
    return;

  try {
    if (source?.projectId && source.status === "Running") {
      const { assertExternalAgentDispatch } = await import("./external-launch");

      await assertExternalAgentDispatch(db, runId);
    }
    const drive = (signal?: AbortSignal) =>
      driveAgentSession(runId, {
        ...opts,
        signal,
        assignmentId: expectedAssignmentId,
        db,
        executionHosts,
      });

    if (
      source &&
      (source.status === "Running" || source.status === "NeedsInput") &&
      expectedAssignmentId &&
      (source.companyId !== null || usesStructuredKnowledgeContext(source))
    )
      await withSpecialistExecutor(
        db,
        runId,
        expectedAssignmentId,
        drive,
        opts.signal,
      );
    else await drive(opts.signal);
  } catch (err) {
    if (isPreparationIdentityRefusal(err)) {
      log.error(
        { runId, reason: "operational_preparation_identity_changed" },
        "[FIX:preparation-identity] preserve the historical workspace and start a fresh attempt after diagnosis",
      );
      throw err;
    }
    if (err instanceof AgentPromptQuarantined) {
      await endQuarantinedAgentRun(db, executionHosts, err.commandId);

      return;
    }
    if (
      isMaisterError(err) &&
      err.details?.reason === "agent_continuation_settlement_pending"
    )
      return;
    if (isTaskLaunchContention(err)) {
      log.info(
        {
          runId,
          reason: err.details?.reason,
        },
        "agent-preparation-deferred",
      );

      return;
    }
    if (
      opts.signal?.aborted ||
      isFencedError(err) ||
      err instanceof SessionCreatePending ||
      err instanceof AgentPromptContinuationPending ||
      err instanceof PromptIncarnationPending ||
      err instanceof OperationalIntegrityVerifyPendingError
    )
      throw err;
    if (
      await settleUndispatchedAgentFailure(db, runId, "agent_dispatch_failed", {
        expectedAssignmentId,
      })
    )
      return;
    throw err;
  }
}

/** ADR-184 amendment 2026-09-28: a prompt quarantined with no terminal
 * evidence has no writer left — no feed will settle it and its owner never
 * applies — so the driver that meets it ends the run. The session is stopped
 * first: nothing reaps a live session under a `Crashed` agent run. A stop the
 * host cannot confirm, or one a newer generation fences, leaves the run to
 * the next driver; any other refusal means the session is already gone. */
async function endQuarantinedAgentRun(
  db: Db,
  hosts: ExecutionHosts,
  commandId: string,
): Promise<void> {
  const [command] = await db
    .select()
    .from(executionCommands)
    .where(eq(executionCommands.id, commandId));

  if (!command) return;
  const logContext = {
    runId: command.runId,
    commandId,
    causeCode: command.applicationError?.causeCode ?? null,
  };

  if (command.targetSessionId) {
    try {
      const client = await hosts.forAssignment({
        id: command.executionAssignmentId,
      });

      await client.deleteSession(command.targetSessionId);
    } catch (err) {
      if (
        isFencedError(err) ||
        (isMaisterError(err) && err.code === "EXECUTOR_UNAVAILABLE")
      ) {
        log.warn(logContext, "agent-prompt-quarantine-stop-unconfirmed");

        return;
      }
    }
  }
  const prepared = await prepareAgentRunFinalization(command.runId, "Crashed", {
    db,
    reason: "owner_poisoned",
    closeOpenHitl: true,
  });
  const application = await db.transaction(async (tx: ExecutionDb) => {
    const applied = await prepared.apply(tx);

    if (applied.finalized)
      await supersedeAgentMessage(
        tx,
        command.ownerRef as AdmittedAgentRef,
        command.id,
      );

    return applied;
  });

  await prepared.afterCommit(application);
  log.error(
    { ...logContext, finalized: application.finalized },
    "agent-prompt-quarantined",
  );
}

async function driveAgentSession(
  runId: string,
  opts: AgentSessionStartOptions,
): Promise<void> {
  opts.signal?.throwIfAborted();
  const _db: Db = opts.db ?? getDb();
  const hosts = opts.executionHosts ?? createExecutionHosts({ db: _db });

  const runRows = await _db.select().from(runs).where(eq(runs.id, runId));
  const baseRun = runRows[0];

  if (!baseRun || baseRun.runKind !== "agent") {
    throw new MaisterError("PRECONDITION", `run ${runId} is not an agent run`);
  }
  if (usesStructuredKnowledgeContext(baseRun))
    assertNativeWorkspaceMode(baseRun.workspaceMode);

  const assignmentId =
    opts.assignmentId === undefined
      ? (baseRun.executionAssignmentId ?? null)
      : opts.assignmentId;
  const specialistPlacementId =
    assignmentId &&
    (baseRun.companyId !== null || usesStructuredKnowledgeContext(baseRun))
      ? assignmentId
      : undefined;

  if (assignmentId !== baseRun.executionAssignmentId)
    throw new MaisterError(
      "CONFLICT",
      "The agent driver assignment was superseded",
      {
        details: { reason: "assignment_fenced", runId, assignmentId },
      },
    );

  // M42 (ADR-114): runner snapshot + resume handle come from the run's ACTIVE
  // session (run_sessions), not the dropped runs columns. Merge once so every
  // downstream `run.*` read (incl. the consensus-draft child) sees live values.
  const activeSession = await loadActiveRunSession(_db, runId);
  let run = {
    ...baseRun,
    acpSessionId: activeSession?.acpSessionId ?? null,
    runnerSnapshot: activeSession?.runnerSnapshot ?? null,
    runnerId: activeSession?.runnerId ?? null,
    capabilityAgent: activeSession?.capabilityAgent ?? null,
    runnerResolutionTier: activeSession?.runnerResolutionTier ?? null,
  };

  if (!["Running", "NeedsInput"].includes(run.status)) {
    log.warn(
      { runId, status: run.status },
      "startAgentSession skipped — run is not awaiting live agent work",
    );

    return;
  }

  let agentTurn: AgentTurn | undefined;

  if (assignmentId) {
    const historical = await findAgentPermissionResult(
      _db,
      runId,
      assignmentId,
    );

    if (historical) {
      await waitForHistoricalAgentPrompt(
        _db,
        hosts.transport,
        historical,
        opts.signal,
      );

      return;
    }
  }
  if (opts.agentTurnId) {
    [agentTurn] = await _db
      .select()
      .from(agentTurns)
      .where(
        and(eq(agentTurns.id, opts.agentTurnId), eq(agentTurns.runId, runId)),
      );
    if (!agentTurn || agentTurn.executionAssignmentId !== assignmentId)
      throw new MaisterError(
        "CONFLICT",
        "agent message no longer owns the launch assignment",
        { details: { runId, turnId: opts.agentTurnId } },
      );
  } else if (assignmentId) {
    [agentTurn] = await _db
      .select()
      .from(agentTurns)
      .where(
        and(
          eq(agentTurns.runId, runId),
          eq(agentTurns.executionAssignmentId, assignmentId),
          inArray(agentTurns.state, ["claimed", "dispatched"]),
          inArray(agentTurns.variant, [...OWNED_TURN_VARIANTS]),
        ),
      )
      .limit(1);
    if (
      !agentTurn &&
      activeSession?.executionAssignmentId &&
      activeSession.executionAssignmentId !== assignmentId
    ) {
      const [previous]: ExecutionAssignment[] = await _db
        .select()
        .from(executionAssignments)
        .where(
          eq(executionAssignments.id, activeSession.executionAssignmentId),
        );

      if (previous?.releasedReason === "parked") {
        const [pending]: AgentTurn[] = await _db
          .select()
          .from(agentTurns)
          .where(
            and(eq(agentTurns.runId, runId), eq(agentTurns.state, "queued")),
          )
          .orderBy(asc(agentTurns.ordinal))
          .limit(1);

        if (pending) {
          const placement = await resolveRunPlacementHost(_db, runId, {
            transport: hosts.transport,
          });
          const claim = await claimAgentMessage(_db, pending.id, placement);

          if (claim.kind !== "claimed") return;
          agentTurn = claim.turn;
        }
      }
    }
  }
  const overridePrompt = agentTurn?.prompt ?? opts.overridePrompt;

  if (agentTurn) {
    const execution = await bindAgentExecution(hosts, runId, assignmentId);

    try {
      await assertAgentResumeTurn(_db, agentTurn, execution.client.assignment);
    } catch (error) {
      if (
        run.agentKind !== "operational" ||
        !run.projectId ||
        agentTurn.variant !== "resume" ||
        agentTurn.commandId ||
        !isMaisterError(error) ||
        error.details?.reason !== "prompt_owner_invariant"
      )
        throw error;
      const claim = await claimAgentContinuation(_db, {
        runId,
        assignmentId: execution.client.assignment.id,
        logicalKey: agentTurn.logicalKey,
      });

      if (!claim) return;
      if (claim.state === "settlement") {
        await settleAgentContinuation(_db, hosts, claim);
      } else {
        await recordAgentContinuationFailure(_db, claim, error, null, {
          runId,
          stage: "resume_source",
        });
      }

      return;
    }
    if (!agentTurn.commandId && !run.companyId)
      await _db.transaction(async (tx: ExecutionDb) => {
        if ((await lockVaultCutover(tx)) !== null)
          await assertMemorySessionSources(tx, runId);
      });
    if (agentTurn.commandId) {
      const [command] = await _db
        .select()
        .from(executionCommands)
        .where(eq(executionCommands.id, agentTurn.commandId));

      if (command?.targetSessionId)
        observeOwnedAgentSession(
          _db,
          execution,
          agentTurn,
          command.targetSessionId,
          opts.signal,
          specialistPlacementId,
        );
      // A re-driven consensus draft must apply through the draft registry;
      // the ordinary agent owner refuses the variant and poisons the turn.
      await (
        agentTurn.variant === "consensus_draft"
          ? waitForConsensusDraftPrompt
          : waitForAgentPrompt
      )(_db, execution.client, agentTurn.commandId, opts.signal);

      return;
    }
    if (run.status !== "Running") return;
    const createOwner = {
      variant: "agent" as const,
      turnId: agentTurn.id,
      promptOrdinal: agentTurn.ordinal,
    };
    const originalCreate = await latestOwnedCreate(_db, {
      runId,
      assignmentId: execution.client.assignment.id,
      owner: createOwner,
    });

    if (originalCreate) {
      try {
        const session = await execution.client.createOwnedSession(
          createOwner,
          async () => {
            throw new MaisterError(
              "CONFLICT",
              "retained agent creation lost its original request",
              {
                details: {
                  runId,
                  turnId: createOwner.turnId,
                  commandId: originalCreate.id,
                },
              },
            );
          },
          run.agentKind === "operational" && run.projectId
            ? {
                assertCommit: (tx) =>
                  assertAgentCreateNotRefused(
                    tx,
                    runId,
                    execution.client.assignment.id,
                  ),
              }
            : undefined,
        );

        await dispatchStoredAgentTurn(
          _db,
          execution,
          agentTurn,
          session.sessionId,
          opts.signal,
          specialistPlacementId,
          hosts.transport,
          opts.yieldOnPendingIntegrity,
        );
      } catch (error) {
        if (error instanceof AgentPromptQuarantined) throw error;
        if (
          isFencedError(error) ||
          error instanceof SessionCreatePending ||
          error instanceof AgentPromptContinuationPending ||
          error instanceof PromptIncarnationPending ||
          error instanceof OperationalIntegrityVerifyPendingError
        ) {
          log.warn(
            { runId, turnId: agentTurn.id, commandId: originalCreate.id },
            "agent create continuation retained for recovery",
          );

          return;
        }
        if (await settleAgentCreateFailure(_db, execution.client, agentTurn))
          return;
        throw error;
      }

      return;
    }
    const [live]: Array<{ hostSessionId: string }> = await _db
      .select({ hostSessionId: runSessionIncarnations.hostSessionId })
      .from(runSessionIncarnations)
      .where(
        and(
          eq(runSessionIncarnations.runSessionId, agentTurn.runSessionId ?? ""),
          eq(runSessionIncarnations.executionAssignmentId, assignmentId ?? ""),
          inArray(runSessionIncarnations.state, [
            ...ADMISSIBLE_PROMPT_INCARNATION_STATES,
          ]),
        ),
      )
      .limit(1);

    if (live) {
      await dispatchStoredAgentTurn(
        _db,
        execution,
        agentTurn,
        live.hostSessionId,
        opts.signal,
        specialistPlacementId,
        hosts.transport,
        opts.yieldOnPendingIntegrity,
      );

      return;
    }
  }

  if (run.status !== "Running") return;
  if (assignmentId && overridePrompt === undefined) {
    const existingPrompt = await findInitialAgentPrompt(
      _db,
      runId,
      assignmentId,
    );

    if (existingPrompt) {
      const execution = await bindAgentExecution(hosts, runId, assignmentId);

      await waitForAgentPrompt(
        _db,
        execution.client,
        existingPrompt,
        opts.signal,
      );

      return;
    }
  }
  const projectEventSource =
    !agentTurn &&
    overridePrompt === undefined &&
    !run.acpSessionId &&
    run.companyId === null &&
    run.projectId !== null &&
    run.triggerSource === "domain_event" &&
    run.triggerEventId !== null
      ? {
          projectId: run.projectId,
          eventId: run.triggerEventId,
          scratchRunId: scratchAutomationTriggerRunId(run.triggerPayload),
        }
      : null;

  if (projectEventSource)
    await assertProjectAutomationSourceAvailable(
      _db,
      projectEventSource.projectId,
      projectEventSource.eventId,
      projectEventSource.scratchRunId,
    );

  const companyContext =
    run.companyId != null
      ? await _db.transaction((tx: ExecutionDb) =>
          loadCompanyAgentSessionContext(tx, runId),
        )
      : null;
  const draftPayload = consensusDraftPayload(run);
  const projectRows = companyContext
    ? []
    : await _db.select().from(projects).where(eq(projects.id, run.projectId));
  const project = projectRows[0];

  if (!project && !companyContext) {
    await finalizeAgentRun(runId, "Failed", {
      db: _db,
      expectedAssignmentId: assignmentId,
      reason: "project row vanished before spawn",
    });

    return;
  }

  if (!run.agentId) {
    const delegation = runnerDelegationSnapshot(run.delegationSnapshot);
    const snapshot = run.runnerSnapshot;

    if (draftPayload?.participantKind === "runner" && delegation && snapshot) {
      await startConsensusRunnerDraftSession({
        db: _db,
        hosts,
        run,
        project,
        payload: draftPayload,
        assignmentId,
        snapshot,
      });

      return;
    }

    await finalizeAgentRun(runId, "Failed", {
      db: _db,
      expectedAssignmentId: assignmentId,
      reason:
        "agent run has no catalog agent and is not a valid consensus runner draft",
    });

    return;
  }

  const agentRows = await _db
    .select()
    .from(agents)
    .where(eq(agents.id, run.agentId));
  const agent = agentRows[0];

  if (!agent) {
    await finalizeAgentRun(runId, "Failed", {
      db: _db,
      expectedAssignmentId: assignmentId,
      reason: "agent row vanished before spawn",
    });

    return;
  }

  try {
    await assertTaskAdmissionForDispatch(_db, runId);
  } catch (error) {
    if (
      !isMaisterError(error) ||
      !String(error.details?.reason).startsWith("qualification_")
    )
      throw error;
    await finalizeAgentRun(runId, "Failed", {
      db: _db,
      expectedAssignmentId: assignmentId,
      reason: "qualification_stale",
    });

    return;
  }

  // RD4: the effective definition resolves AGAIN at spawn — the project's
  // pin is the source of truth for the prompt body and the workspace axis.
  let effective: EffectiveAgentDefinition;
  let retryRecipe: Awaited<ReturnType<typeof frozenRetryRecipe>> = null;

  try {
    if (!companyContext && run.retryOfRunId)
      retryRecipe = await frozenRetryRecipe(_db, run.id);
    effective =
      companyContext?.effective ??
      retryRecipe?.definition ??
      (await frozenTaskAgentDefinition(_db, run)) ??
      frozenOperationalDefinition(run) ??
      (run.projectAgentProfile
        ? await resolveCapturedProjectAgentDefinition(_db, {
            agentId: run.agentId,
            projectId: run.projectId,
            packageInstallId: run.projectAgentProfile.packageInstallId,
          })
        : await resolveEffectiveAgentDefinition(
            {
              agentId: run.agentId as string,
              projectId: run.projectId as string,
            },
            _db,
          ));
  } catch (err) {
    log.error(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "agent effective definition unresolved",
    );
    await finalizeAgentRun(runId, "Failed", {
      db: _db,
      expectedAssignmentId: assignmentId,
      reason: "effective_definition_unresolved",
    });

    return;
  }

  const replacementReadOnly =
    retryRecipe?.version === 2 ? retryRecipe.replacement?.readOnly : undefined;

  // M37 (ADR-100): use the workspace axis the run ACTUALLY launched with
  // (persisted at insert — a delegation override OR the agent-def default), not a
  // re-derivation from the agent def, which would diverge from an overriding
  // delegation (wrong cwd / readOnlySession). Falls back to the def for rows that
  // predate agent_workspace.
  const workspace = (run.agentWorkspace ?? effective.parsed.workspace) as
    "none" | "repo_read" | "worktree";

  if (
    (run.agentKind === "operational" || run.taskLaunchIntentId) &&
    !assignmentId
  )
    throw new MaisterError(
      "CONFLICT",
      "Operational preparation requires a current assignment",
      { details: { reason: "assignment_fenced", runId } },
    );
  const [addressedWorkspace] =
    run.projectId || run.companyId
      ? await _db
          .select({ id: workspaces.id })
          .from(workspaces)
          .where(
            and(
              eq(workspaces.runId, runId),
              eq(workspaces.ownershipKind, "host_owned"),
              isNull(workspaces.removedAt),
            ),
          )
      : [];
  const companyWorkspace =
    companyContext && !addressedWorkspace
      ? await operationalWorkspace(_db, run)
      : null;
  if (addressedWorkspace && companyContext?.installation) {
    throw new MaisterError(
      "PRECONDITION",
      "Installation-scoped company specialists cannot run on remote execution hosts",
      {
        details: {
          reason: "installation_toolset_remote_unsupported",
          runId,
        },
      },
    );
  }

  if (run.projectId && !addressedWorkspace) {
    requireLocalProjectPath(project.repoPath, "agents/launch:dispatch");
  }
  if (addressedWorkspace && run.agentKind === "operational") {
    assertRemoteOperationalProfileSupported({
      agentId: run.agentId,
      workspace,
      definition: effective.parsed,
      persistent: run.persistent,
      workspaceMode: run.workspaceMode,
    });
    if (
      !isOperationalHostBaselineV3(run.operationalIntegrityBaseline) ||
      run.operationalIntegrityBaseline.generation < 1
    ) {
      throw new MaisterError(
        "PRECONDITION",
        "Remote operational dispatch requires a committed clean V3 integrity baseline",
        {
          details: { reason: "operational_integrity_refused", runId },
        },
      );
    }
  }
  let preparation: Awaited<ReturnType<typeof openAgentPreparation>> | null =
    null;
  let continuation: Awaited<ReturnType<typeof claimAgentContinuation>> = null;
  let handedOff = false;
  let preparationCommit: string | null = null;
  const packageCapture: {
    current: Awaited<ReturnType<typeof captureTaskAgentPackage>> | null;
  } = { current: null };
  let preparationWorkspace: Readonly<{
    cwd: string;
    repoPath: string | null;
    resourceKind: OperationalResourceKind;
  }> | null = null;
  let operationalSpawnStage = "workspace_acquisition";
  let preparationContext: OperationalProbeContext = {
    runId,
    ...(assignmentId ? { assignmentId } : {}),
  };

  try {
    if (
      !addressedWorkspace &&
      (run.agentKind === "operational" || run.taskLaunchIntentId) &&
      assignmentId
    ) {
      const [assignment] = await _db
        .select({
          epoch: executionAssignments.epoch,
          placementReason: executionAssignments.placementReason,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, assignmentId));

      preparationContext = {
        ...preparationContext,
        ...(assignment ? { assignmentEpoch: assignment.epoch } : {}),
      };
      if (
        run.agentKind === "operational" &&
        run.projectId &&
        (assignment?.placementReason !== "launch" ||
          (agentTurn !== undefined && agentTurn !== null))
      ) {
        continuation = await claimAgentContinuation(_db, {
          runId,
          assignmentId,
          logicalKey: agentTurn?.logicalKey ?? `prepare:${assignmentId}`,
        });
        if (!continuation) return;
        if (continuation.state === "settlement") {
          const settlement = continuation;

          continuation = null;

          return await settleAgentContinuation(_db, hosts, settlement);
        }
        requireOperationalContinuationWitness(run.operationalIntegrityBaseline);
      }
      const ownedWorkspace = run.taskLaunchIntentId
        ? await taskAgentPreparationWorkspace(_db, run)
        : await operationalWorkspace(_db, run);

      preparationWorkspace = {
        ...ownedWorkspace,
        repoPath:
          "ownerKind" in ownedWorkspace &&
          ownedWorkspace.ownerKind === "company"
            ? null
            : ownedWorkspace.repoPath,
      };
      preparation = await openAgentPreparation(_db, {
        runId,
        assignmentId,
        ...preparationWorkspace,
        turnId: agentTurn?.id,
      });
      run = { ...run, ...preparation.run };
      preparationCommit = preparation.operation.resolvedCommit;
      preparationContext = {
        ...preparationContext,
        assignmentEpoch: preparation.operation.assignmentEpoch,
        preparationId: preparation.operation.id,
      };
    }
    operationalSpawnStage = "checkout";
    await (preparation
      ? preparation.runEffect(prepareAndDispatch)
      : prepareAndDispatch());
  } catch (originalError) {
    const error = packageCapture.current
      ? await releaseTaskAgentCaptureAfterFailure(
          packageCapture.current,
          originalError,
          { ...preparationContext, stage: operationalSpawnStage },
        )
      : originalError;

    packageCapture.current = null;
    if (continuation && !handedOff) {
      if (isFencedError(error)) throw error;
      await recordAgentContinuationFailure(
        _db,
        continuation,
        error,
        preparation,
        { ...preparationContext, stage: operationalSpawnStage },
      );

      return;
    }
    if (
      (run.agentKind !== "operational" && !run.taskLaunchIntentId) ||
      isFencedError(error) ||
      isPreparationIdentityRefusal(error) ||
      isTaskLaunchContention(error)
    ) {
      await releaseAgentPreparationAfterFailure(preparation, error, {
        ...preparationContext,
        stage: operationalSpawnStage,
      });
      throw error;
    }
    if (preparation && !preparation.isHeld()) throw error;
    const infrastructureFailure = operationalFailureDiagnostic(error, {
      ...preparationContext,
      stage: operationalSpawnStage,
    });

    await recordAgentPreparationFailure(preparation, error, {
      ...preparationContext,
      stage: operationalSpawnStage,
    });
    const ownedPreparation = preparation;
    const settled = await withoutGitOwnership(() =>
      ownedPreparation
        ? settleAgentPreparationFailure(_db, runId, ownedPreparation, error, {
            ...preparationContext,
            stage: operationalSpawnStage,
          })
        : settleUndispatchedAgentFailure(
            _db,
            runId,
            "agent_workspace_prepare_failed",
            {
              ...(assignmentId ? { expectedAssignmentId: assignmentId } : {}),
              causeReason:
                isMaisterError(error) &&
                typeof error.details?.reason === "string"
                  ? error.details.reason
                  : "operational_preparation_failed",
              infrastructureFailure,
            },
          ),
    );

    if (!settled) throw error;
  } finally {
    await packageCapture.current?.release();
    await preparation?.release();
  }

  async function prepareAndDispatch(): Promise<void> {
    if (run.taskLaunchIntentId) {
      packageCapture.current = await captureTaskAgentPackage(_db, run);
      effective = packageCapture.current.definition;
    }
    let cwd: string | null;

    if (
      replacementReadOnly &&
      [project.repoPath, preparationWorkspace?.repoPath].some(
        (repoPath) =>
          contentDigest(repoPath) !== replacementReadOnly.repositorySha256,
      )
    )
      throw new MaisterError(
        "PRECONDITION",
        "The read-only replacement repository changed after admission",
        {
          details: { reason: "launch_workspace_changed" },
        },
      );

    if (addressedWorkspace) {
      cwd = null;
    } else if (companyWorkspace) {
      cwd = companyWorkspace.cwd;
      await mkdir(cwd, { recursive: true });
    } else if (workspace === "repo_read" && effective.parsed.workspaceRef) {
      // ADR-090 rework: ephemeral detached checkout at the trigger-derived ref
      // — the user's checkout is never switched; removed at the terminal choke.
      cwd =
        preparationWorkspace?.cwd ??
        agentReadOnlyWorkdirPath(project.slug, runId);
      if (replacementReadOnly) preparationCommit = replacementReadOnly.commit;

      try {
        if (!(
          (run.agentKind === "operational" || run.taskLaunchIntentId) &&
          run.operationalIntegrityBaseline
        )) {
          const committish =
            replacementReadOnly?.commit ??
            preparation?.operation.resolvedCommit ??
            (await resolveWorkspaceRefCommittish(_db, {
              agentId: run.agentId as string,
              projectId: project.id,
              workspaceRef: effective.parsed.workspaceRef,
              taskQualificationSnapshot: run.taskQualificationSnapshot,
              repoPath: requireLocalProjectPath(
                project.repoPath,
                "agents/launch",
              ),
              trigger: {
                source: run.triggerSource as AgentTriggerSource,
                eventId: run.triggerEventId as number | bigint | null,
                payload: run.triggerPayload as Record<string, unknown> | null,
              },
            }));

          if (preparation) {
            preparationCommit = committish;
            let existing = false;

            try {
              await lstat(cwd);
              existing = true;
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            }
            if (existing && !preparation.previous?.resolvedCommit)
              throw new MaisterError(
                "PRECONDITION",
                "Preserve the unowned checkout and inspect its preparation history before retrying",
                {
                  details: {
                    reason: "operational_preparation_inventory_required",
                  },
                },
              );
            if (existing) {
              const options = {
                timeout: 30_000,
                maxBuffer: 1024 * 1024,
                env: { ...process.env, LC_ALL: "C", GIT_OPTIONAL_LOCKS: "0" },
              };
              const head = await executeRepositoryGit(
                cwd,
                ["rev-parse", "--verify", "HEAD"],
                options,
              );
              const status = await executeRepositoryGit(
                cwd,
                [
                  "status",
                  "--porcelain=v1",
                  "--untracked-files=all",
                  "--ignored",
                ],
                options,
              );

              if (head.stdout.trim() !== committish || status.stdout.length > 0)
                throw new MaisterError(
                  "PRECONDITION",
                  "Preserve the checkout; its pristine preparation identity cannot be verified",
                  {
                    details: {
                      reason: "operational_preparation_inventory_required",
                    },
                  },
                );
            }
            await preparation.advance({
              phase: "claimed",
              resolvedCommit: committish,
            });
            if (!existing)
              await addDetachedWorktree({
                projectRepoPath: requireLocalProjectPath(
                  project.repoPath,
                  "agents/launch",
                ),
                worktreePath: cwd,
                committish,
              });
            await preparation.advance({
              phase: "checkout_ready",
              resolvedCommit: committish,
            });
          } else {
            await removeWorktree({
              projectRepoPath: requireLocalProjectPath(
                project.repoPath,
                "agents/launch",
              ),
              worktreePath: cwd,
              force: true,
            });
            await addDetachedWorktree({
              projectRepoPath: requireLocalProjectPath(
                project.repoPath,
                "agents/launch",
              ),
              worktreePath: cwd,
              committish,
            });
          }
        }
      } catch (err) {
        if (preparation) throw err;
        log.error(
          { runId, err: err instanceof Error ? err.message : String(err) },
          "agent read-only checkout failed",
        );
        await finalizeAgentRun(runId, "Failed", {
          db: _db,
          expectedAssignmentId: assignmentId,
          reason: "repo_read_checkout_failed",
        });

        return;
      }
    } else if (workspace === "repo_read") {
      cwd =
        preparationWorkspace?.cwd ??
        requireLocalProjectPath(project.repoPath, "agents/launch");
      if (replacementReadOnly) {
        if (!cwd)
          throw new MaisterError(
            "PRECONDITION",
            "The replacement checkout has no local owner",
            {
              details: { reason: "launch_workspace_changed" },
            },
          );
        preparationCommit = replacementReadOnly.commit;
        assertPreparationCommit(
          preparationCommit,
          await resolveBaseCommit({ projectRepoPath: cwd, baseRef: "HEAD" }),
        );
        if ((await statusPorcelain({ worktreePath: cwd })).trim())
          throw new MaisterError(
            "PRECONDITION",
            "The read-only replacement checkout must remain clean",
            {
              details: { reason: "launch_workspace_changed" },
            },
          );
      }
    } else if (workspace === "worktree") {
      // M37 Phase 10 (ADR-099): a shared-mode child resolves the tree from its
      // root_run_id (a reusing sibling has NO workspaces row of its own — the
      // allocator owns it under the UNIQUE worktree_path), so the shared path is
      // computed deterministically rather than read back.
      if (run.workspaceMode === "shared" && run.rootRunId) {
        cwd =
          preparationWorkspace?.cwd ??
          sharedAgentWorktreePath(project.slug, run.rootRunId as string);
      } else {
        const wsRows = await _db
          .select({ worktreePath: workspaces.worktreePath })
          .from(workspaces)
          .where(eq(workspaces.runId, runId));

        cwd =
          preparationWorkspace?.cwd ??
          wsRows[0]?.worktreePath ??
          agentWorkdirPath(project.slug, runId);
      }
    } else {
      cwd = preparationWorkspace?.cwd ?? agentWorkdirPath(project.slug, runId);
      await mkdir(cwd, { recursive: true });
    }

    const replacementWorktree =
      retryRecipe?.version === 2
        ? retryRecipe.replacement?.worktree
        : undefined;

    if (
      cwd !== null &&
      (run.taskLaunchIntentId || replacementWorktree) &&
      workspace === "worktree"
    ) {
      const sharedOwner =
        run.workspaceMode === "shared" && run.rootRunId
          ? await findSharedTreeWorkspace(_db, run.rootRunId)
          : null;
      const [ownedWorkspace] = await _db
        .select()
        .from(workspaces)
        .where(
          sharedOwner
            ? eq(workspaces.id, sharedOwner.id)
            : eq(workspaces.runId, runId),
        );

      if (
        !ownedWorkspace ||
        ownedWorkspace.removedAt ||
        !ownedWorkspace.baseCommit ||
        ownedWorkspace.worktreePath !== cwd
      )
        throw new MaisterError(
          "PRECONDITION",
          "Accepted agent workspace identity is incomplete",
          { details: { reason: "launch_workspace_changed" } },
        );
      if (replacementWorktree) {
        const [sameRepository] = (
          await _db.execute(sql`
          SELECT task_launch_admission_digest(to_jsonb(${project.repoPath}::text))=${replacementWorktree.repositorySha256} AS matches
        `)
        ).rows;

        if (
          sameRepository?.matches !== true ||
          ownedWorkspace.parentRepoPath !== project.repoPath ||
          ownedWorkspace.baseCommit !== replacementWorktree.baseCommit ||
          ownedWorkspace.baseBranch !== replacementWorktree.baseBranch
        )
          throw new MaisterError(
            "PRECONDITION",
            "The replacement worktree no longer matches its admitted source",
            {
              details: { reason: "launch_workspace_changed" },
            },
          );
      }
      const existing = (
        await listWorktrees(ownedWorkspace.parentRepoPath)
      ).find((tree) => tree.path === cwd);

      if (!existing && run.workspaceMode === "shared")
        throw new MaisterError(
          "PRECONDITION",
          "Preserve the missing shared agent checkout for root-owner recovery",
          { details: { reason: "launch_workspace_changed" } },
        );
      if (!existing) {
        await preparation?.advance({
          phase: "claimed",
          resolvedCommit: ownedWorkspace.baseCommit,
        });
        await addWorktree({
          projectRepoPath: ownedWorkspace.parentRepoPath,
          worktreePath: cwd,
          branch: ownedWorkspace.branch,
          startPoint: ownedWorkspace.baseCommit,
          provenance: {
            version: 2,
            runId,
            parentRepoPath: ownedWorkspace.parentRepoPath,
            projectId: project.id,
            branch: ownedWorkspace.branch,
            workspaceKind: "agent",
            createdAt: new Date().toISOString(),
          },
        });
      }
      await ensureWorktreeProvenance({
        worktreePath: cwd,
        metadata: { runId: sharedOwner?.runId ?? runId },
      });
      if (
        run.workspaceMode !== "shared" &&
        !run.operationalIntegrityBaseline &&
        ((await resolveBaseCommit({
          projectRepoPath: cwd,
          baseRef: "HEAD",
        })) !== ownedWorkspace.baseCommit ||
          (await statusPorcelain({ worktreePath: cwd })).trim())
      )
        throw new MaisterError(
          "PRECONDITION",
          "Preserve the accepted agent checkout; its pristine identity changed",
          { details: { reason: "launch_workspace_changed" } },
        );
      const currentCommit = sharedOwner
        ? await resolveBaseCommit({ projectRepoPath: cwd, baseRef: "HEAD" })
        : ownedWorkspace.baseCommit;

      await preparation?.advance({
        phase: "checkout_ready",
        resolvedCommit: currentCommit,
      });
      preparationCommit = currentCommit;
    }

    const snapshot = run.runnerSnapshot;

    if (!snapshot) {
      await finalizeAgentRun(runId, "Failed", {
        db: _db,
        expectedAssignmentId: assignmentId,
        reason: "run has no runner snapshot",
      });

      return;
    }

    operationalSpawnStage = "baseline";

    try {
      let integrityBaseline: OperationalIntegrityBaseline | null =
        asLocalOperationalBaseline(run.operationalIntegrityBaseline);

      const prepareAttachedContextMounts = async (): Promise<
        ContextMountSnapshot[]
      > => {
        if (companyContext) return [];
        // ADR-157 (T30): read-only sibling-repo mounts for a platform-agent run. The
        // declaration is the PROJECT ATTACHMENT's `context_repos` — the definition's
        // `recommended` bindings are prefill for the attach dialog only and can never
        // name a real project by themselves (package slugs are not portable).
        // D11: no launching user exists here, so consent was the attach-time admin
        // action (`authorizeContextRepos` on the attach route) — not re-checked.
        // FLAT single-table read (V14): a multi-table select mis-maps same-named
        // columns in the app runtime.
        const contextRepoLinks = await _db
          .select({ contextRepos: agentProjectLinks.contextRepos })
          .from(agentProjectLinks)
          .where(
            and(
              eq(agentProjectLinks.agentId, agent.id),
              eq(agentProjectLinks.projectId, project.id),
            ),
          );

        const prepare =
          run.agentKind === "operational"
            ? prepareOperationalContextMounts
            : prepareContextMounts;

        return prepare({
          db: _db,
          runId,
          consumingProjectSlug: project.slug as string,
          decls: contextRepoLinks[0]?.contextRepos as ContextRepoDecl[] | null,
          consent: { kind: "attach-time" },
        });
      };
      let contextMounts = run.contextMounts ?? [];

      if (cwd && run.agentKind === "operational" && !integrityBaseline) {
        if (contextMounts.length > 0)
          throw new MaisterError(
            "PRECONDITION",
            "Operational context mounts have no frozen baseline; preserve them for diagnosis before retrying",
            { details: { reason: "operational_context_baseline_missing" } },
          );
        contextMounts = await prepareAttachedContextMounts();
      }

      if (
        cwd &&
        (run.agentKind === "operational" ||
          (run.taskLaunchIntentId && !integrityBaseline))
      ) {
        if (integrityBaseline) {
          assertPreparationCommit(preparationCommit, integrityBaseline.head);
          const verdict =
            integrityBaseline.generation > 0
              ? await inspectOperationalRun(
                  _db,
                  { ...run, contextMounts },
                  "dispatch",
                )
              : await inspectOperationalContexts(
                  _db,
                  {
                    ...run,
                    contextMounts,
                  },
                  "dispatch",
                );

          if (verdict.verdict !== "clean")
            throw new MaisterError(
              "PRECONDITION",
              "operational workspace changed before continuation",
              {
                details: {
                  reason: "operational_integrity_refused",
                  reasons: verdict.reasonCodes,
                  integrityLimit: verdict.integrityLimit,
                },
              },
            );
        } else if (!integrityBaseline) {
          if (run.taskLaunchIntentId)
            await assertTaskAgentPreparationSource(_db, run);
          integrityBaseline = await captureOperationalBaseline(
            _db,
            cwd,
            preparationWorkspace?.resourceKind ?? operationalResourceKind(run),
            {
              legacyEphemeral: run.agentKind !== "operational",
              context: {
                ...preparationContext,
                stage: "baseline",
              },
            },
          );
          assertPreparationCommit(preparationCommit, integrityBaseline.head);
          integrityBaseline = {
            ...integrityBaseline,
            owner:
              companyWorkspace?.ownerKind === "company"
                ? {
                    kind: "company",
                    companyId: companyWorkspace.companyId,
                    runId,
                    cwd,
                    runtimePath: companyWorkspace.runtimePath,
                  }
                : {
                    cwd,
                    repoPath:
                      preparationWorkspace?.repoPath ?? project.repoPath,
                    projectSlug: project.slug,
                  },
            contextMounts: await captureOperationalContextMounts(
              _db,
              contextMounts,
            ),
          };
          await preparation?.publishBaseline(integrityBaseline);
        }
        if (run.operationalIntegrityBaseline)
          await preparation?.advance({
            phase: "baseline_ready",
            generation: integrityBaseline!.generation,
          });
      }
      // ADR-090 L2 (materialize-only): instructed deny rules in the session
      // cwd; manifest-tracked and restored at the terminal choke point.
      if (cwd && workspace !== "worktree") {
        await materializeAgentReadOnlySettings(
          cwd,
          snapshot.adapter,
          runId,
          companyWorkspace ? snapshot.model : undefined,
        ).catch((err: unknown) => {
          if (run.agentKind === "operational") throw err;
          log.warn(
            { runId, err: err instanceof Error ? err.message : String(err) },
            "L2 materialization failed — L1/L3 carry the contract",
          );
        });
      }

      operationalSpawnStage = "prompt";
      if (usesStructuredKnowledgeContext(run))
        await assertNativeRunKnowledgeInputs(_db, runId);
      const installationMemory =
        companyContext?.installation && assignmentId && !agentTurn
          ? await _db.transaction((tx: ExecutionDb) =>
              stageInstallationAgentMemory(
                tx,
                assignmentId,
                runId,
                Boolean(run.acpSessionId),
              ),
            )
          : null;
      const memory = companyContext
        ? { legacy: null, vault: installationMemory }
        : await _db.transaction(async (tx: ExecutionDb) => {
            if ((await lockVaultCutover(tx)) === null)
              return {
                legacy: await applyAgentMemoryForLaunch(
                  tx,
                  run,
                  project.slug as string,
                  overridePrompt != null,
                ),
                vault: null,
              };
            if (agentTurn) return { legacy: null, vault: null };
            if (!assignmentId)
              throw new MaisterError(
                "PRECONDITION",
                "Agent memory requires an owned session",
              );
            const prepared = await stageProjectAgentMemory(
              tx,
              {
                runId,
                projectId: run.projectId as string,
                agentId: run.agentId as string,
                sessionKey: assignmentId,
              },
              Boolean(run.acpSessionId),
            );

            return {
              legacy: null,
              vault: prepared.mode === "vault" ? prepared.text : null,
            };
          });
      const projectProfile =
        !companyContext && run.projectAgentProfile
          ? retainedProjectAgentProfile(run.projectAgentProfile, {
              projectId: run.projectId,
              agentId: run.agentId,
              packageInstallId: effective.packageInstallId,
            })
          : null;

      if (projectProfile)
        log.info(
          {
            runId,
            agentId: projectProfile.agentId,
            packageInstallId: projectProfile.packageInstallId,
            linkRevision: projectProfile.linkRevision,
            promptOrigin: projectProfile.promptOrigin,
            personaSha256: projectProfile.promptSha256,
          },
          "project agent persona resolved",
        );
      const ambient =
        overridePrompt === undefined && !run.acpSessionId && !agentTurn
          ? await resolveStandaloneAgentAmbientBlock({
              db: _db,
              runId,
              run,
              projectSlug: project?.slug ?? null,
              companyContext,
            })
          : null;
      const basePrompt = companyContext
        ? [
            buildCompanyAgentPrompt(companyContext),
            installationMemory,
            ambient?.promptBlock,
          ]
            .filter(Boolean)
            .join("\n\n")
        : await buildAgentPrompt(
            _db,
            effective.parsed,
            run,
            memory?.legacy,
            memory?.vault,
            ambient?.promptBlock,
          );
      const selectedPrompt =
        overridePrompt === undefined
          ? draftPayload
            ? consensusAgentDraftPrompt(basePrompt, draftPayload)
            : basePrompt
          : memory?.vault && !agentTurn
            ? [memory.vault, overridePrompt].join("\n\n")
            : overridePrompt;
      const completionPrompt = nativeFindingsCompletionPrompt(
        run.resultContract,
        operationalCompletionPrompt(run, selectedPrompt),
      );

      // RD7: the agent's capability_profile.mcps resolve through the existing
      // platform/project catalog (precedence + exec-trust stdio gate) and ride
      // createSession alongside the facade.
      const contextPrompt = usesStructuredKnowledgeContext(run)
        ? await appendSpecialistAssignmentContextPrompt(
            _db,
            runId,
            null,
            completionPrompt,
          )
        : completionPrompt;
      const connected = projectProfile?.additionalMcpRefs.length
        ? new Set(await connectedAgentMcpRefs(_db, project.id))
        : new Set<string>();
      const profileMcpServers = companyContext
        ? []
        : await resolveAgentProfileMcpServers({
            db: _db,
            projectId: project.id as string,
            frozenTargets: projectProfile?.mcpTargets,
            requiredMcpRefs:
              projectProfile?.packageMcpRefs ??
              effective.parsed.capabilityProfile?.mcps ??
              [],
            capabilityProfile: projectProfile
              ? {
                  ...effective.parsed.capabilityProfile,
                  mcps: [
                    ...new Set([
                      ...projectProfile.packageMcpRefs,
                      ...projectProfile.sharedMcps.map((item) => item.refId),
                      ...projectProfile.additionalMcpRefs.filter((ref) =>
                        connected.has(ref),
                      ),
                    ]),
                  ],
                }
              : (effective.parsed.capabilityProfile ?? undefined),
            capabilityAgent: snapshot.capabilityAgent as string,
            execTrust: effective.execTrust,
            runId,
          });

      // ADR-108 (M40): explicit agent guardrail hooks. Agent runs carry no
      // execution-policy preset, so there is no `unattended` auto-arm — only what
      // the agent definition declares (undefined when it declares none). Resolved
      // once so it can be both logged and threaded; resolver stays pure. NOTE:
      // resolved-and-sent ≠ enforced — the supervisor interceptor lands in Phase 2;
      // until then the session body is accept-and-ignore.
      const hooksConfig = resolveHooksConfig({
        hooks: effective.parsed.hooks ?? undefined,
        preset: undefined,
        defaults: hookEnvDefaults(),
      });

      if (hooksConfig) {
        log.debug(
          { runId, rules: Object.keys(hooksConfig) },
          "guardrail hooks resolved (enforcement: Phase 2)",
        );
      }

      operationalSpawnStage = "capability_materialization";
      await packageCapture.current?.assertCurrentPath();
      const packageSkillRoots = cwd
        ? await packageSkillMaterializationRoots(effective, _db, run.projectId)
        : [];

      log.debug(
        {
          runId,
          agentId: agent.id,
          projectId: project?.id ?? null,
          companyId: run.companyId ?? null,
          packageInstallId: effective.packageInstallId,
          installedPath: effective.installedPath,
          skillRoots: packageSkillRoots,
          skillRootCount: packageSkillRoots.length,
          adapterId: snapshot.adapter,
          workspace,
        },
        "standalone agent package capability inventory resolved",
      );
      const redirectsHome =
        run.agentKind === "operational" &&
        getAdapterSupportById(snapshot.adapter as AdapterId)?.materialization
          ?.mode === "home-redirect";
      const capabilityRoot =
        cwd && redirectsHome
          ? (companyWorkspace?.runtimePath ??
            (project ? operationalAgentRuntimePath(project.slug, runId) : null))
          : cwd;

      if (capabilityRoot && packageSkillRoots.length > 0 && redirectsHome)
        await mkdir(capabilityRoot, { recursive: true });
      const capabilityHomeInput = {
        agent: snapshot.adapter as AdapterId,
        worktreePath: cwd,
        runId,
        installedPaths: packageSkillRoots,
        ...(!companyContext &&
        effective.parsed.capabilityProfile?.skills !== undefined
          ? { selectedSkills: effective.parsed.capabilityProfile.skills }
          : {}),
      };
      const packageSkillHome =
        !cwd || !capabilityRoot || packageSkillRoots.length === 0
          ? null
          : run.agentKind === "operational"
            ? await materializeOperationalAdapterCapabilityHome({
                ...capabilityHomeInput,
                worktreePath: cwd,
                runtimePath: capabilityRoot,
              })
            : await materializeAdapterCapabilityHome({
                ...capabilityHomeInput,
                worktreePath: cwd,
              });
      const skillPrompt =
        packageSkillHome && cwd
          ? await workspacePackageSkillsPrompt(cwd, runId)
          : "";
      const promptWithSkills =
        skillPrompt && !contextPrompt.startsWith(`${skillPrompt}\n\n`)
          ? `${skillPrompt}\n\n${contextPrompt}`
          : contextPrompt;
      const [knowledgeGrant] =
        !companyContext && effective.parsed.platformMcp && project?.brainEnabled
          ? await _db
              .select({
                read: agentProjectLinks.canReadBrain,
                write: agentProjectLinks.canWriteBrain,
              })
              .from(agentProjectLinks)
              .where(
                and(
                  eq(agentProjectLinks.projectId, project.id),
                  eq(agentProjectLinks.agentId, run.agentId),
                  eq(agentProjectLinks.enabled, true),
                ),
              )
              .limit(1)
          : [];
      const entitled =
        ambient?.promptBlock ||
        knowledgeGrant?.read ||
        knowledgeGrant?.write ||
        (effective.parsed.platformMcp &&
          companyContext?.installation?.scopes.includes("knowledge:read"));
      const prompt = entitled
        ? `${formatMemoryAuthoringContext(await retainRunMemoryAuthoring(_db, runId))}\n\n${promptWithSkills}`
        : promptWithSkills;

      if (packageCapture.current) {
        await packageCapture.current.release();
        packageCapture.current = null;
      }

      // ADR-166: the bound client selects the facade and adopts the workspace.
      operationalSpawnStage = "execution_binding";
      const execution = await bindAgentExecution(hosts, runId, assignmentId);

      // ADR-089 D9 + platform_mcp gate: the MAIster facade is the agent's
      // sanctioned domain-write channel. Inject it only when the agent declares
      // `platform_mcp` (default true). If it is required but not runnable in this
      // deployment, fail loud rather than silently launch a tool-less agent that
      // burns tokens and a concurrency slot only to give up (the stand bug).
      const appendFacade = async (
        secret: string,
        queryDb: ExecutionDb = _db as ExecutionDb,
      ): Promise<AgentMcpServer[]> => {
        if (!effective.parsed.platformMcp) return [];
        const facadeServer = await agentFacadeMcpServerForRun(
          queryDb,
          runId,
          secret,
          companyContext
            ? addressedWorkspace
              ? "company"
              : undefined
            : "project-run",
        );

        if (!facadeServer)
          throw new MaisterError(
            "PRECONDITION",
            `Agent Run ${runId} requires the MAIster MCP facade. Build it with pnpm --filter @maister/mcp build or set MAISTER_MCP_FACADE_COMMAND.`,
          );

        if (!companyContext?.installation) {
          let mediaOwner: "task" | "specialist" | undefined;

          if (
            run.projectId &&
            run.taskId &&
            process.env.MAISTER_R3_TASK_FILE_QUESTIONS === "1"
          )
            mediaOwner = "task";
          if (
            (run.projectId || run.companyId) &&
            !run.taskId &&
            run.agentKind === "operational" &&
            process.env.MAISTER_R3_SPECIALIST_FILE_QUESTIONS === "1"
          ) {
            const [appointment] = await queryDb
              .select({ runId: specialistRunLinks.runId })
              .from(specialistRunLinks)
              .where(
                and(
                  eq(specialistRunLinks.runId, runId),
                  isNull(specialistRunLinks.workId),
                ),
              )
              .limit(1);

            if (appointment) mediaOwner = "specialist";
          }
          if (
            mediaOwner &&
            (await readMediaQuestionVersion(
              queryDb,
              execution.client.assignment.id,
              snapshot,
              { domain: mediaOwner },
            ))
          )
            return [
              {
                ...facadeServer,
                env: {
                  ...facadeServer.env,
                  MAISTER_NATIVE_MEDIA_ASK_OWNER: mediaOwner,
                },
              },
            ];
          return [facadeServer];
        }

        return [
          {
            ...facadeServer,
            env: {
              ...facadeServer.env,
              MAISTER_MCP_TOOLSET: "installation",
              MAISTER_INSTALLATION_SCOPES:
                companyContext.installation.scopes.join(","),
            },
          },
        ];
      };
      const projectFacade =
        companyContext || !effective.parsed.platformMcp
          ? []
          : await appendFacade(
              (
                await issueAgentRunToken({
                  agentId: agent.id,
                  projectId: project.id,
                  runId,
                  db: _db,
                })
              ).secret,
            );

      if (cwd && run.agentKind !== "operational")
        await prepareAttachedContextMounts();
      if (usesStructuredKnowledgeContext(run))
        await assertNativeRunKnowledgeInputs(_db, runId);

      operationalSpawnStage = "materialization_witness";
      if (
        cwd &&
        (run.agentKind === "operational" || run.taskLaunchIntentId) &&
        integrityBaseline
      ) {
        const next = await captureOperationalGeneration(
          _db,
          cwd,
          integrityBaseline,
          await agentMaterializationWitnessPathsForRun(cwd, runId),
        );

        await preparation?.publishGeneration(
          next,
          integrityBaseline.generation,
        );
      }

      if (addressedWorkspace && run.taskLaunchIntentId && assignmentId) {
        operationalSpawnStage = "addressed_dispatch_commit";
        await commitAddressedTaskAgentLaunchFirstDispatch(_db as ExecutionDb, {
          runId,
          assignmentId,
          intentId: run.taskLaunchIntentId,
        });
      } else if (run.taskLaunchIntentId) {
        if (!assignmentId || !preparation)
          throw new MaisterError(
            "CONFLICT",
            "Accepted agent preparation has no current assignment owner",
            { details: { reason: "assignment_fenced" } },
          );
        await commitTaskAgentLaunchFirstDispatch(_db, {
          runId,
          assignmentId,
          preparationId: preparation.operation.id,
        });
      }

      // S2.12: a resume that reaches here resolved NO turn above, so its
      // generation is named by the placement its claim minted. A turn resolved
      // earlier keeps its identity — minting a second one here would strand the
      // original queued and consume another pool slot.
      operationalSpawnStage = "turn_admission";
      if (!agentTurn) {
        const ownedVariant =
          overridePrompt === undefined && !run.acpSessionId
            ? draftPayload
              ? ("consensus_draft" as const)
              : ("initial" as const)
            : resumeVariantFor(execution.client.assignment.placementReason);

        if (!ownedVariant)
          throw new MaisterError(
            "CONFLICT",
            "agent prompt requires an owned generation",
            {
              details: {
                runId,
                reason: "unowned_agent_generation",
                placementReason: execution.client.assignment.placementReason,
              },
            },
          );
        agentTurn = await _db.transaction(async (tx: ExecutionDb) => {
          if (projectEventSource)
            await lockProjectAutomationSource(
              tx,
              projectEventSource.projectId,
              projectEventSource.eventId,
              projectEventSource.scratchRunId,
            );

          const admitted = await admitAgentGenerationTurn(tx, {
            runId,
            assignmentId: execution.client.assignment.id,
            variant: ownedVariant,
            prompt,
          });

          if (ambient?.snapshotId)
            await bindAmbientSnapshotToDispatch(
              tx,
              runId,
              ambient.snapshotId,
              agentPromptDispatchKey(admitted),
            );

          return admitted;
        });
      }
      const ownedTurn = agentTurn;

      if (!ownedTurn)
        throw new MaisterError(
          "CONFLICT",
          "Agent generation admission did not retain its owner",
          { details: { runId, reason: "unowned_agent_generation" } },
        );
      if (preparation) {
        await preparation.advance({
          phase: "handed_off",
          turnId: ownedTurn.id,
        });
        handedOff = true;
      }

      return await withoutGitOwnership(async () => {
        operationalSpawnStage = "dispatch_admission";
        if (run.taskAdmissionSnapshot?.version === 3)
          await assertTaskAdmissionForDispatch(_db, runId);
        const createPayload = {
          stepId: "agent",
          executor: runnerExecutorInput(snapshot),
          runner: runnerSupervisorInput({ snapshot }),
          addressedPackageSkills: addressedWorkspace
            ? projectProfile?.addressedPackageSkills
            : undefined,
          adapterLaunch: mergeRunnerAdapterLaunch(
            snapshot,
            packageSkillHome ?? undefined,
          ),
          // ADR-089 D9: the facade (gated by platform_mcp above) carries the
          // ephemeral token to the agent.
          mcpServers: [...profileMcpServers, ...projectFacade],
          // ADR-090 L1: none/repo_read agents run the whole session read-only.
          readOnlySession:
            workspace !== "worktree" && !companyContext?.installation,
          ...(companyContext?.installation && {
            enforcementProfile: installationEnforcementProfile(
              effective.parsed.platformMcp
                ? companyContext.installation.scopes
                : [],
            ),
          }),
          agentKind: baseRun.agentKind ?? "code_delivery",
          // M34 lifecycle: a one-shot (non-persistent) agent has no driver that acts
          // on a bare end_turn — let the supervisor reap the session so the run
          // finalizes instead of leaking a slot. Persistent agents park + re-message.
          reapOnEndTurn: baseRun.persistent !== true,
          hooksConfig,
          // M39 Phase 5 (ADR-106): autoApply='permissions'/'full' maps to B1
          // permissions=auto_approve — the supervisor's requestPermission handler
          // auto-selects the allow option inline (L3, below the read-only layers),
          // so a standalone agent never pauses to a permission HITL. Read from the
          // run's immutable execution_policy snapshot (fail-closed to `ask`).
          autoApprovePermissions:
            permissionsFromSnapshot(run.executionPolicy ?? null) ===
            "auto_approve",
          ...(run.acpSessionId ? { resumeSessionId: run.acpSessionId } : {}),
        };

        if (addressedWorkspace) {
          assertAddressedPackageSkillsSupported(
            snapshot.adapter,
            Boolean(createPayload.addressedPackageSkills?.length),
          );
        }
        if (addressedWorkspace && run.agentKind === "operational") {
          const isOperationalResume =
            execution.client.assignment.placementReason !== "launch" ||
            Boolean(run.acpSessionId);
          if (isOperationalResume) {
            operationalSpawnStage = "pre_resume_authority";
            assertOperationalAdapterResumeSupported(snapshot.adapter);
            const capDecision = await evaluateAssignmentCapability(
              _db as ExecutionDb,
              execution.client.assignment.id,
              { kind: "session_checkpoint" },
            );
            if (!capDecision.allowed) {
              throw new MaisterError(
                "EXECUTOR_UNAVAILABLE",
                "The execution host no longer supports operational checkpoint and resume",
                {
                  details: {
                    reason: capDecision.reason ?? "checkpoint_unsupported",
                    hostId: execution.client.host.id,
                  },
                },
              );
            }
            await assertAddressedWorkspaceSessionAuthority(
              _db as ExecutionDb,
              runId,
            );
          }
          const verifyPhase = isOperationalResume
            ? ("pre_resume" as const)
            : ("pre_create" as const);
          operationalSpawnStage = isOperationalResume
            ? "pre_resume_integrity_verify"
            : "pre_create_integrity_verify";
          await assertOperationalDispatchIntegrity(_db as ExecutionDb, runId, {
            verifyPhase,
            assignmentId: execution.client.assignment.id,
            dispatchKey: `${verifyPhase}:${execution.client.assignment.id}:${ownedTurn.id}`,
            yieldWhenPending: opts.yieldOnPendingIntegrity,
            transport: hosts.transport,
            signal: opts.signal,
          });
          log.info(
            {
              runId,
              turnId: ownedTurn.id,
              hostId: execution.client.host.id,
              epoch: execution.client.assignment.epoch,
              baselineGeneration: readOperationalBaselineGeneration(
                run.operationalIntegrityBaseline,
              ),
              verifyPhase,
            },
            isOperationalResume
              ? "remote operational pre_resume integrity verified before session resume"
              : "remote operational pre_create integrity verified before session create",
          );
        }

        operationalSpawnStage = "session_create";

        const session = await execution.client.createOwnedSession(
          {
            variant: "agent",
            turnId: ownedTurn.id,
            promptOrdinal: ownedTurn.ordinal,
          },
          async () => createPayload,
          {
            onAdmitted: preparation?.release,
            ...(run.agentKind === "operational" && run.projectId
              ? {
                  assertCommit: (tx) =>
                    assertAgentCreateNotRefused(
                      tx,
                      runId,
                      execution.client.assignment.id,
                    ),
                }
              : companyContext && effective.parsed.platformMcp
                ? {
                    bindCredentials: async (tx) =>
                      appendFacade(
                        (await retainCompanyAgentSessionCredential(tx, runId))
                          .secret,
                        tx,
                      ),
                  }
                : {}),
          },
        );

        operationalSpawnStage = "prompt_dispatch";
        await dispatchStoredAgentTurn(
          _db,
          execution,
          ownedTurn,
          session.sessionId,
          opts.signal,
          specialistPlacementId,
          hosts.transport,
          opts.yieldOnPendingIntegrity,
        );
      });
    } catch (originalError) {
      if (handedOff)
        await releaseAgentPreparationAfterFailure(preparation, originalError, {
          ...preparationContext,
          stage: operationalSpawnStage,
        });
      if (continuation && !handedOff) throw originalError;
      const err = packageCapture.current
        ? await releaseTaskAgentCaptureAfterFailure(
            packageCapture.current,
            originalError,
            { ...preparationContext, stage: operationalSpawnStage },
          )
        : originalError;

      packageCapture.current = null;
      if (isTaskLaunchContention(err)) {
        await releaseAgentPreparationAfterFailure(preparation, err, {
          ...preparationContext,
          stage: operationalSpawnStage,
        });
        log.info(
          {
            runId,
            reason: err.details?.reason,
          },
          "[FIX:delegation-contention] agent preparation yielded before model dispatch",
        );
        throw err;
      }
      if (
        !opts.signal?.aborted &&
        !isFencedError(err) &&
        !(err instanceof OperationalIntegrityVerifyPendingError)
      )
        await recordAgentPreparationFailure(preparation, err, {
          ...preparationContext,
          stage: operationalSpawnStage,
        });
      else
        await releaseAgentPreparationAfterFailure(preparation, err, {
          ...preparationContext,
          stage: operationalSpawnStage,
        });

      return await withoutGitOwnership(async () => {
        if (opts.signal?.aborted) {
          log.info({ runId }, "agent session spawn/prompt aborted by caller signal — yielding");

          return;
        }
        if (isFencedError(err)) {
          // ADR-166: a newer driver generation owns the run — yield without
          // touching run state.
          log.warn({ runId }, "agent session spawn/prompt fenced — yielding");

          return;
        }
        if (err instanceof AgentPromptQuarantined) throw err;
        if (err instanceof OperationalIntegrityVerifyPendingError) {
          log.info(
            {
              runId,
              commandId: err.commandId,
              verifyPhase: err.verifyPhase,
            },
            "agent session yielded awaiting asynchronous remote operational integrity verification",
          );

          return;
        }
        if (
          err instanceof AgentPromptContinuationPending ||
          err instanceof SessionCreatePending ||
          err instanceof PromptIncarnationPending
        ) {
          log.warn(
            {
              runId,
              commandId: err.details?.commandId,
              hostSessionId: err.details?.hostSessionId,
            },
            err instanceof PromptIncarnationPending
              ? "agent-prompt-admission-yielded"
              : "agent prompt retained for owner recovery",
          );

          return;
        }
        log.error(
          {
            runId,
            ...(addressedWorkspace
              ? {
                  stage: operationalSpawnStage,
                  sqlState: pgErrorOf(err)?.code,
                  constraint: pgErrorOf(err)?.constraint,
                }
              : {}),
            ...(run.agentKind === "operational"
              ? {
                  operationalSpawnStage,
                  sqlState: pgErrorOf(err)?.code,
                  constraint: pgErrorOf(err)?.constraint,
                  systemCode:
                    err &&
                    typeof err === "object" &&
                    "code" in err &&
                    typeof err.code === "string"
                      ? err.code
                      : undefined,
                  ...operationalFailureDiagnostic(err, {
                    runId,
                    ...(assignmentId ? { assignmentId } : {}),
                    stage: operationalSpawnStage,
                  }),
                }
              : {}),
            errorType: err instanceof Error ? err.name : "unknown",
            code: err instanceof MaisterError ? err.code : undefined,
            reason:
              err instanceof MaisterError ? err.details?.reason : undefined,
            causeCode:
              err instanceof MaisterError ? err.details?.causeCode : undefined,
          },
          "agent session spawn/prompt failed",
        );
        if (agentTurn) {
          const execution = await bindAgentExecution(
            hosts,
            runId,
            assignmentId,
          );

          if (
            isHostPressuredError(err) &&
            (await parkClaimedAgentTurnForHostPressure(
              _db,
              execution.client,
              agentTurn,
            ))
          )
            return;
          const preCreateFailureReason =
            addressedWorkspace &&
            run.agentKind === "operational" &&
            [
              "pre_create_integrity_verify",
              "pre_resume_authority",
              "pre_resume_integrity_verify",
            ].includes(operationalSpawnStage)
              ? isMaisterError(err) && typeof err.details?.reason === "string"
                ? err.details.reason
                : "operational_integrity_refused"
              : undefined;
          if (
            await settleAgentCreateFailure(_db, execution.client, agentTurn, {
              hostPressureRefusal: isHostPressuredError(err),
              executionHosts: hosts,
              ...(preCreateFailureReason ? { preCreateFailureReason } : {}),
            })
          )
            return;
          throw err;
        }
        const diagnostic =
          run.agentKind === "operational"
            ? {
                ...(assignmentId ? { expectedAssignmentId: assignmentId } : {}),
                causeReason:
                  isMaisterError(err) && typeof err.details?.reason === "string"
                    ? err.details.reason
                    : "operational_preparation_failed",
                infrastructureFailure: operationalFailureDiagnostic(err, {
                  ...preparationContext,
                  stage: operationalSpawnStage,
                }),
              }
            : {};

        if (preparation) {
          if (
            await settleAgentPreparationFailure(_db, runId, preparation, err, {
              ...preparationContext,
              stage: operationalSpawnStage,
            })
          )
            return;
          throw err;
        }
        if (
          await settleUndispatchedAgentFailure(
            _db,
            runId,
            "agent_dispatch_failed",
            diagnostic,
          )
        )
          return;
        await finalizeAgentRun(runId, "Failed", {
          db: _db,
          executionHosts: hosts,
          expectedAssignmentId: assignmentId,
          reason: "agent_session_spawn_failed",
          ...diagnostic,
        });
      });
    }
  }
}
