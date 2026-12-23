import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { requireLocalProjectPath } from "@/lib/project-source";
import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { TaskQualificationLaunchSnapshot } from "@/lib/tasks/qualification-types";
import type { AcceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import type { ConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";

import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import {
  captureProjectAgentProfile,
} from "./project-instance-profile";
import {
  lockAgentEventClaim,
  linkInitialEventRun,
  withEventAllocation,
  type AgentEventClaim,
} from "./event-claims";
import {
  settleUndispatchedAgentFailure,
} from "./create-failure";
import {
  finalizeAgentRun as finalizeAgentRunPrepared,
  type AgentFinalizeOptions,
  type AgentTerminalOutcome,
} from "./finalization";
import {
  agentWorkdirPath,
  agentWorktreeBranchName,
  sharedAgentWorktreeBranchName,
  sharedAgentWorktreePath,
  sharedAgentWorktreesDirectory,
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
import {
  prepareProjectAssignmentAdmission,
} from "@/lib/specialist-assignments/project-admission";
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
} from "@/lib/agents/retry-ownership";
import { allocateAgentRetryWorktree } from "@/lib/agents/retry-allocation";
import { retryRecipeStrategy } from "@/lib/agents/retry-types";
import {
  concurrentQualificationReason,
  retryRefusal,
} from "@/lib/agents/retry-guards";
import {
  prepareTaskDeliveryAdmission,
} from "@/lib/tasks/qualification-admission";
import {
  loadTaskQualificationInput,
} from "@/lib/tasks/qualification";
import {
  buildAgentActivitySnapshot,
  withAgentComparisonScopes,
} from "@/lib/agents/activity-snapshot";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { assertAcceptedTaskAgentLaunchExecution } from "@/lib/tasks/launch-agent-execution";
import {
  taskAgentPackageContentDigest,
} from "@/lib/tasks/launch-agent-resolution";
import {
  captureTaskAgentDefinition,
} from "@/lib/tasks/launch-agent-definition";
import {
  assertPreparedConsensusDraftAdmission,
  assertConsensusDraftAdmission,
} from "@/lib/flows/graph/consensus/admission";
import { nodeAttempts } from "@/lib/db/schema";
import {
  buildOperationalContract,
} from "@/lib/agents/launch-contract";
import {
  defaultRunSessionValues,
  type RunnerResolution,
} from "@/lib/acp-runners/resolve";
import { loadAddressedRunnerCatalog } from "@/lib/acp-runners/catalog";
import { type AdapterId } from "@/lib/acp-runners/adapter-support";
import { resolveAgentConfig } from "@/lib/agents/config";
import {
  withAgentMaterializationLock,
} from "@/lib/agents/materialization-manifest";
import { assertReadOnlySessionEvidence } from "@/lib/agents/runner-readonly-evidence";
export { runnerCatalogEntry } from "@/lib/agents/runner-catalog";
import { nativeKnowledgeCaptureAtLaunch } from "@/lib/brain/knowledge-launch-capture";
import {
  assertLegacySharedWorkspace,
  assertNativeWorkspaceMode,
} from "@/lib/brain/knowledge-workspace-policy";
import {
  assertNativeAgentInputBinding,
} from "@/lib/orchestrator/native-input";
import {
  resolveLaunchBrainContext,
} from "@/lib/brain/ambient-config";
import {
  assertNativeRunKnowledgeInputsInTransaction,
} from "@/lib/brain/knowledge-execution-access";
import { OPERATIONAL_EVIDENCE_CONTRACT } from "@/lib/agents/kind";
import { getDb } from "@/lib/db/client";
import { startAllocatedRun } from "@/lib/scheduler/start-allocated-run";
import * as schemaModule from "@/lib/db/schema";
import {
  operationalWorkspaceResources,
} from "@/lib/db/schema";
import { MaisterError } from "@/lib/errors";
import { cancelOpenAgentQuestionsForTaskInTransaction } from "@/lib/services/agent-question";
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
import { assertRunKindInvariant } from "@/lib/runs/run-kind-invariants";
import {
  findSharedTreeWorkspace,
} from "@/lib/runs/shared-tree";
import { assertUpgradeMaintenanceAllows } from "@/lib/maintenance/upgrade-fence";
import { takeSchedulerLock } from "@/lib/scheduler";
import {
  localHost,
  mintPlacement,
} from "@/lib/execution-host";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import {
  configuredSelectedExecutionEndpoint,
  selectedEndpointAllowsProject,
} from "@/lib/execution-host/selected-endpoint";
import { captureAddressedAgentPackages } from "@/lib/execution-host/workspace-input-capture";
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
  listVisibleProjectBranches,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import {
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
  queryErrorDiagnostics,
  redactQueryError,
} from "@/lib/db/pg-error";

import {
  loadAgentContext,
  resolveRunnerForAgent,
  resolveAgentContextExecutionPolicy,
} from "./launch-runtime";
import { resolveWorkspaceRefCommittish as resolveWorkspaceRefCommittishBase } from "./workspace-ref";
import { consensusDraftPayload } from "./prompt-builder";
import { packageSkillMaterializationRoots } from "./profile-mcp";
import { launchAgentDrivenFlowRun } from "./flow-agent-launch";
import { startAgentSession } from "./session-driver";
import {
  type AgentTriggerSource,
  type LaunchAgentRunInput,
  type AllocatedAgentRunResult,
  type LaunchAgentRunResult,
  type LoadedAgentContext,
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
export {
  reworkChildRun,
  sendAgentMessage,
  sendDelegatedAgentSteer,
} from "./interactive-turns";
export {
  prepareAgentSpecialistInputMedia,
  startAgentSession,
} from "./session-driver";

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

/** Preserve the launch module's legacy DB seam; terminal work lives in the typed adapter. */
export async function finalizeAgentRun(
  runId: string,
  outcome: AgentTerminalOutcome,
  opts: Omit<AgentFinalizeOptions, "db"> & { db?: Db } = {},
): ReturnType<typeof finalizeAgentRunPrepared> {
  return finalizeAgentRunPrepared(runId, outcome, opts);
}
