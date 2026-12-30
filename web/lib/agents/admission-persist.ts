import "server-only";

import type { StoredIsolationCapture } from "@/lib/db/isolation-storage-types";
import type { ProtectedAgentCompanions } from "@/lib/execution-isolation/preflight";
import type { Db as ExecutionDb, ExecutionDbTransaction } from "@/lib/execution-host/db";
import type { ConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import type { NativeDelegationInput } from "@/lib/orchestrator/native-input-types";
import type {
  AdmissionLaunchInput,
  AdmissionPreflightContext,
  AdmissionTaskAdmission,
  BuiltAdmittedRun,
  WorktreeAllocationResult,
} from "./admission-types";
import type { AgentEventClaim } from "./event-claims";
import type { LaunchAgentRunInput, LoadedAgentContext } from "./launch-types";

import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { and, eq, isNull, sql } from "drizzle-orm";
import pino from "pino";

import { isRetainedArchiveRef, workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { rebindBranchContinuationWitnessLocal } from "@/lib/workbench-git/branch-continuation";

import { lockAdmissionIsolation } from "./admission-isolation";
import { resolveAgentContextExecutionPolicy } from "./launch-runtime";
import { linkInitialEventRun, lockAgentEventClaim } from "./event-claims";
import { captureProjectAgentProfile, retainedAgentExternalMcps } from "./project-instance-profile";
import { refuseUnqualifiedCompanion } from "@/lib/execution-isolation/preflight";
import { capturedQualificationSkill } from "@/lib/capabilities/inline-skill";

import { defaultRunSessionValues } from "@/lib/acp-runners/resolve";
import {
  buildAgentActivitySnapshot,
  withAgentComparisonScopes,
} from "@/lib/agents/activity-snapshot";
import { resolveAgentConfig } from "@/lib/agents/config";
import { buildOperationalContract } from "@/lib/agents/launch-contract";
import { buildAgentTaskContract } from "@/lib/run-results/agent-task-schema";
import {
  operationalLaunchLog,
  operationalResourceKindForWorkspace,
  resolveHostStoreIdInTx,
} from "@/lib/agents/operational-remote-launch";
import {
  concurrentQualificationReason,
  retryRefusal,
} from "@/lib/agents/retry-guards";
import {
  assertAgentRetryClaim,
  recordAgentRetrySuccessor,
} from "@/lib/agents/retry-ownership";
import { retryRecipeStrategy } from "@/lib/agents/retry-types";
import {
  liveAgentScheduleId,
  loadCronLaunchEvidence,
} from "@/lib/agents/scheduled-request-store";
import { resolveLaunchBrainContext } from "@/lib/brain/ambient-config";
import { assertNativeRunKnowledgeInputsInTransaction } from "@/lib/brain/knowledge-execution-access";
import { nativeKnowledgeCaptureAtLaunch } from "@/lib/brain/knowledge-launch-capture";
import { parseWorkspaceContextInputFiles } from "@/lib/context-mounts/addressed-capture";
import {
  agentTriggerAttempts,
  nodeAttempts,
  operationalWorkspaceResources,
  runs,
  runSessions,
  tasks,
  workspaces,
} from "@/lib/db/schema";
import { queryErrorDiagnostics, redactQueryError } from "@/lib/db/pg-error";
import {
  lockProjectAutomationSource,
  scratchAutomationTriggerRunId,
} from "@/lib/domain-events/project-automation";
import { MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { mintPlacement } from "@/lib/execution-host";
import { draftRoundIdentity } from "@/lib/execution-host/consensus-command-admission";
import { lockDraftSource } from "@/lib/execution-host/consensus-draft-workspace";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import {
  assertChildPlacement,
  assertInteractiveProjectPlacement,
} from "@/lib/execution-host/project-placement";
import { reserveHostWorkspace } from "@/lib/execution-host/workspace-preparation";
import { captureOptionalRunIsolation } from "@/lib/execution-isolation/optional-capture";
import { assertConsensusDraftAdmission } from "@/lib/flows/graph/consensus/admission";
import {
  admitDelegatedChild,
  lockDelegationParent,
} from "@/lib/orchestrator/admission";
import { assertNativeAgentInputBinding } from "@/lib/orchestrator/native-input";
import { requireLocalProjectPath } from "@/lib/project-source";
import { assertRunKindInvariant } from "@/lib/runs/run-kind-invariants";
import { checkAttachmentCapacityForLinkId } from "@/lib/scheduler/attachment-capacity";
import { countLiveRuns, effectivePoolCap } from "@/lib/scheduler/capacity";
import { takeSchedulerLock } from "@/lib/scheduler/lock";
import { cancelOpenAgentQuestionsForTaskInTransaction } from "@/lib/services/agent-question";
import {
  bindDelegatedWorkRunInTransaction,
  retainDelegatedWorkInTransaction,
} from "@/lib/specialist-assignments/delegated-intake";
import { prepareProjectAssignmentAdmission } from "@/lib/specialist-assignments/project-admission";
import {
  activateInitialSpecialistAssignmentRunInTransaction,
  linkSpecialistAssignmentRunInTransaction,
} from "@/lib/specialist-assignments/store";
import { assertTaskLaunchUserAuthority } from "@/lib/tasks/launch-authority";
import { canonicalSelectedSkillPins } from "@/lib/tasks/agent-attachment-digest";
import { isAutomaticTaskLaunchDrain } from "@/lib/tasks/launch-capacity";
import { loadTaskQualificationInput } from "@/lib/tasks/qualification";
import { prepareTaskDeliveryAdmission } from "@/lib/tasks/qualification-admission";
import {
  runExecutionBindingFromIntent,
  transitionTaskInFlightForPrimaryBind,
} from "@/lib/tasks/primary-bind";
import { removeWorktree } from "@/lib/worktree";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

type AdmissionLocksResult =
  | Readonly<{ abort: true }>
  | Readonly<{
      abort: false;
      work:
        | Awaited<ReturnType<typeof retainDelegatedWorkInTransaction>>["work"]
        | null;
      isolationCapture: StoredIsolationCapture | null;
      assignmentCapture: Awaited<
        ReturnType<typeof prepareProjectAssignmentAdmission>
      > | null;
    }>;

export function eventWinner(claim: AgentEventClaim): {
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

/** Validate retained private intent before accepting a new task launch decision. */
export async function nativeAgentLaunchInput(
  db: ExecutionDb,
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

export function buildConsensusTaskAdmission(
  consensusAdmission: ConsensusDraftAdmission,
  input: AdmissionLaunchInput,
): AdmissionTaskAdmission {
  return {
    snapshot: consensusAdmission.snapshot,
    apply: async (tx: ExecutionDb) => {
      await tx
        .select({ id: runs.id })
        .from(runs)
        .where(eq(runs.id, consensusAdmission.snapshot.parent.parentRunId))
        .for("update");
      await tx
        .select({ id: nodeAttempts.id })
        .from(nodeAttempts)
        .where(
          eq(nodeAttempts.id, consensusAdmission.snapshot.parent.nodeAttemptId),
        )
        .for("update");
      await assertConsensusDraftAdmission(tx, consensusAdmission.snapshot, {
        projectId: input.projectId,
        taskId: input.taskId ?? null,
        parentRunId: input.parentRunId ?? null,
        rootRunId: input.rootRunId ?? null,
        agentId: input.agentId,
        triggerPayload: input.trigger.payload ?? null,
      });

      return consensusAdmission.snapshot;
    },
  };
}

export async function loadDefaultTaskAdmission(
  db: ExecutionDb,
  input: AdmissionLaunchInput,
  ctx: LoadedAgentContext,
): Promise<AdmissionTaskAdmission | null> {
  if (!input.taskId || ctx.effective.parsed.kind === "operational") return null;

  return prepareTaskDeliveryAdmission(db, {
    projectId: input.projectId,
    taskId: input.taskId,
  });
}

export async function buildAdmittedRunRow(
  db: ExecutionDb,
  preflight: AdmissionPreflightContext,
): Promise<BuiltAdmittedRun> {
  const {
    input,
    acceptedExecution,
    ctx,
    nativeInput,
    retryIntent,
    specialistAssignment,
    eventClaim,
    scheduledRequestSnapshot,
    draftSource,
    resolution,
    taskAdmission,
    runId,
    workspace,
    chainDepth,
    placementHost,
    executionDataPlaneMode,
    taskQualificationSnapshot,
  } = preflight;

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

  const resolvedBrainContext = await resolveLaunchBrainContext(db, {
    projectId: input.projectId,
    flowOrAgentDefault: ctx.effective.parsed.ambientMemoryEnabled,
    runOverride: input.brainContext ?? null,
  });
  const executionBinding = runExecutionBindingFromIntent(
    acceptedExecution?.intent ?? null,
    acceptedExecution?.claim.identity ?? null,
    Boolean(input.taskId),
  );
  // Only an accepted session actor can grant unattended publication on a
  // primary task. Never attribute a bearer or scheduler launch to a user.
  const primaryIntent =
    executionBinding.executionRole === "primary" ? acceptedExecution?.intent : null;
  const createdByUserId = primaryIntent
    ? primaryIntent.principalKind === "session_user" ? primaryIntent.actorUserId : null
    : specialistAssignment?.userId ?? input.userId ?? draftSource?.createdByUserId ?? null;
  const runRow: BuiltAdmittedRun["runRow"] = {
    id: runId,
    runKind: "agent" as const,
    // Only the private turn store can bind a conversation and its paired session.
    agentConversationId: null,
    agentKind: ctx.effective.parsed.kind,
    executionRole: executionBinding.executionRole,
    primaryAttemptNumber: executionBinding.primaryAttemptNumber,
    executionWitness: executionBinding.executionWitness,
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
    agentChainDepth: chainDepth,
    agentId: input.agentId,
    agentLinkId: acceptedExecution?.intent.agentLinkId ?? ctx.link.id ?? null,
    retryOfRunId: retryIntent?.sourceRunId ?? null,
    executionPolicy,
    agentConfig,
    triggerSource: input.trigger.source,
    triggerEventId: input.trigger.eventId ?? null,
    agentEventClaimId: eventClaim?.id ?? null,
    triggerPayload: input.trigger.payload ?? null,
    scheduledRequestSnapshot,
    agentWorkspace: workspace,
    taskId: input.taskId ?? null,
    taskAdmissionSnapshot:
      (taskAdmission?.snapshot as (typeof runs.$inferInsert)["taskAdmissionSnapshot"]) ??
      null,
    taskLaunchIntentId: acceptedExecution?.intent.id ?? null,
    isolationCaptureVersion: acceptedExecution?.intent.isolationCaptureVersion ?? null,
    ...(acceptedExecution
      ? {
          deliveryPolicySnapshot: acceptedExecution.settings
            .deliveryPolicy as (typeof runs.$inferInsert)["deliveryPolicySnapshot"],
        }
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
    createdByUserId,
    flowId: null,
    // M42 (ADR-114): runner identity lives on `run_sessions` (inserted below).
    status: "Pending" as const,
    currentStepId: "agent",
    flowVersion: "agent",
    flowRevision: "manual",
    // M37 (ADR-098) / ADR-255 (P5/DAR-08): never copy task auto-arm to
    // `runs.launch_mode='auto'`, which is reserved for one-shot DAG children by
    // `runs_auto_task_uq`. Stamp `queueAdmittedAt` for qualified automatic
    // direct-agent drain so shared `maxInFlightAuto` accounts for it cleanly.
    parentRunId: input.parentRunId ?? null,
    rootRunId: input.rootRunId ?? null,
    launchMode: input.launchMode ?? null,
    queueAdmittedAt:
      acceptedExecution && isAutomaticTaskLaunchDrain(acceptedExecution.intent)
        ? new Date()
        : null,
    delegationSnapshot: input.parentRunId
      ? {
          agentDefinitionId: input.agentId,
          revisionId: ctx.effective.packageInstallId,
          ...(nativeInput ? { nativeInput } : {}),
        }
      : null,
    // ADR-165 / ADR-255: the launch-time public-result contract, written in the
    // SAME insert as the run it binds. Standalone primary code_delivery task
    // attempts receive the server-owned `agent_task` contract pinned in their
    // witness; delegated children keep their profile contract.
    resultContract: (() => {
      if (ctx.effective.parsed.kind === "operational") {
        return buildOperationalContract(ctx.effective);
      }
      if (
        executionBinding.executionRole === "primary" &&
        ctx.effective.parsed.kind === "code_delivery"
      ) {
        const taskContract = buildAgentTaskContract();
        const pinnedSha = executionBinding.executionWitness?.resultContractSha256;

        if (pinnedSha && pinnedSha !== taskContract.sha256) {
          throw new MaisterError(
            "CONFLICT",
            "Accepted task launch contract digest does not match the current agent_task contract",
            { details: { reason: "agent_task_contract_changed" } },
          );
        }

        return taskContract;
      }

      return input.resultContract ?? null;
    })(),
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
    taskId: runRow.taskId ?? null,
    flowId: null,
    flowRevisionId: null,
    flowVersion: runRow.flowVersion,
    flowRevision: runRow.flowRevision,
    agentId: input.agentId,
  });

  return { executionPolicy, agentConfig, runRow };
}

async function acquireAdmissionLocksAndChecksTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
  built: BuiltAdmittedRun,
): Promise<AdmissionLocksResult> {
  const {
    input,
    acceptedExecution,
    ctx,
    nativeInput,
    retryIntent,
    replacement,
    replacementEvent,
    specialistAssignment,
    eventClaim,
    participant,
    draftIdentity,
    draftSource,
    resolution,
    taskAdmission,
    runId,
    runnerIds,
    workspaceDemand,
    inheritedPlacement,
    interactivePlacement,
    placementPolicy,
    hostPreparesWorkspace,
    chainDepth,
    placementHost,
    taskQualificationSnapshot,
    verifyQualificationSourceInTx,
  } = preflight;
  const { executionPolicy, agentConfig, runRow } = built;

  // Step 1: lockAgentEventClaim
  if (eventClaim || input.trigger.issuer) {
    const current = await lockAgentEventClaim(tx, input);

    if (current?.id !== eventClaim?.id)
      throw new MaisterError("CONFLICT", "Event identity changed");
    if (current?.runId && !replacementEvent) return { abort: true };
  }
  // Step 2: acceptedExecution.beginBinding
  if (acceptedExecution) await acceptedExecution.beginBinding(tx);
  // Step 3: takeSchedulerLock + placement / externalAdmission
  const { standaloneCronAdmission } = preflight.isolation;

  if (
    inheritedPlacement ||
    interactivePlacement ||
    (hostPreparesWorkspace && ctx.effective.parsed.kind === "operational")
  ) {
    // Placement writers take the scheduler lock before binding locks the project.
    await takeSchedulerLock(tx);
  }
  if (standaloneCronAdmission) {
    await tx
      .select({ id: agentTriggerAttempts.id })
      .from(agentTriggerAttempts)
      .where(
        eq(
          agentTriggerAttempts.id,
          standaloneCronAdmission.reservation.attemptId,
        ),
      )
      .for("no key update");
    const current = await loadCronLaunchEvidence(
      tx,
      standaloneCronAdmission,
    );

    // The winner may already hold the last host slot for this reservation.
    if (current.receipt) return { abort: true };
  }
  if (inheritedPlacement) {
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
    await assertInteractiveProjectPlacement(
      tx,
      ctx.project,
      runnerIds,
      interactivePlacement,
      placementPolicy,
      workspaceDemand,
    );
  }
  // Step 4: assertTaskLaunchUserAuthority
  if (input.userId && !specialistAssignment && !acceptedExecution) {
    await assertTaskLaunchUserAuthority(tx, input.projectId, input.userId, [
      "launchRun",
    ]);
  }
  const isolationCapture = await lockAdmissionIsolation(tx, preflight.isolation);

  // Step 5: retainDelegatedWorkInTransaction
  const work = input.delegatedWork
    ? (await retainDelegatedWorkInTransaction(tx, input.delegatedWork)).work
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
    if (work.childRunId !== null) return { abort: true };
  }
  // Step 6: assertAgentRetryClaim
  if (input.retryClaim) await assertAgentRetryClaim(tx, input.retryClaim);
  // Step 7: prepareProjectAssignmentAdmission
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
          resultContract: runRow.resultContract ?? null,
          scheduledRequestSnapshot: runRow.scheduledRequestSnapshot ?? null,
          agentChainDepth: chainDepth,
        },
        replacement,
      )
    : null;

  // Step 8: tasks FOR UPDATE + qualification
  if (taskQualificationSnapshot?.role === "qualifier" && input.taskId) {
    await tx
      .select({ id: tasks.id })
      .from(tasks)
      .where(
        and(eq(tasks.id, input.taskId), eq(tasks.projectId, input.projectId)),
      )
      .for("update");
    await verifyQualificationSourceInTx?.(tx);
    const currentQualInput = await loadTaskQualificationInput(
      tx,
      input.projectId,
      input.taskId,
    );

    if (
      currentQualInput.inputRevision !==
        taskQualificationSnapshot.inputRevision ||
      currentQualInput.inputDigest !== taskQualificationSnapshot.inputDigest ||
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
  // Step 9: taskAdmission.apply
  if (taskAdmission) await taskAdmission.apply(tx);
  // Step 10: lockDelegationParent + admitDelegatedChild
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

      if (existing) return { abort: true };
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
  // Step 11: lockDraftSource
  if (draftSource && draftIdentity)
    await lockDraftSource(
      tx,
      draftIdentity,
      draftSource,
      resolution.runnerSnapshot,
      input.agentId,
    );

  return { abort: false, work, assignmentCapture, isolationCapture };
}

async function insertAdmittedRunAndPlacementTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
  alloc: WorktreeAllocationResult,
  built: BuiltAdmittedRun,
  locks: Extract<AdmissionLocksResult, { abort: false }>,
): Promise<
  | Readonly<{ inserted: false }>
  | Readonly<{
      inserted: true;
      placement: Awaited<ReturnType<typeof mintPlacement>>;
      agentCompanions: ProtectedAgentCompanions;
    }>
> {
  const {
    input,
    acceptedExecution,
    ctx,
    retryIntent,
    eventClaim,
    cronEvidence,
    resolution,
    runId,
    inheritedPlacement,
    interactivePlacement,
    hostPreparesWorkspace,
    placementHost,
  } = preflight;
  const { addressedInputs } = alloc;
  const { runRow } = built;
  const { work, assignmentCapture } = locks;

  // Step 12: liveAgentScheduleId / loadCronLaunchEvidence / captureProjectAgentProfile / lockProjectAutomationSource
  const agentScheduleId = await liveAgentScheduleId(tx, {
    scheduleId: cronEvidence?.scheduleId ?? input.agentScheduleId ?? null,
    agentId: input.agentId,
    projectId: input.projectId,
  });

  if (input.agentTriggerReservation && !preflight.isolation.standaloneCronAdmission)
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

  // Files were read before the transaction. A new capture must match the
  // locked selection, while retry must reproduce the exact admitted files.
  if (addressedInputs && projectAgentProfile && (
    (!retryIntent && !isDeepStrictEqual(
      canonicalSelectedSkillPins(ctx.link.selectedSkillPins),
      projectAgentProfile.selectedSkillPins ?? null,
    )) ||
    (projectAgentProfile.addressedPackageSkills && !isDeepStrictEqual(
      projectAgentProfile.addressedPackageSkills, addressedInputs.skills,
    ))
  )) {
    log.warn({ runId, projectId: input.projectId, agentId: input.agentId },
      "[FIX:V09] Addressed skill selection changed before admission");
    throw new MaisterError(
      "PRECONDITION",
      "Addressed package skill selection changed before admission",
      { details: { reason: "package_skill_view_integrity", runId } },
    );
  }
  if (input.trigger.source === "domain_event" && input.trigger.eventId != null)
    await lockProjectAutomationSource(
      tx,
      input.projectId,
      input.trigger.eventId,
      scratchAutomationTriggerRunId(input.trigger.payload),
    );

  // Step 13: tx.insert(runs) / linkInitialEventRun / bindDelegatedWorkRunInTransaction / tx.insert(runSessions) / mintPlacement / reserveRunHostCapacity
  const isolationFields = locks.isolationCapture
    ? {
        isolationCaptureVersion: 1,
        isolationDecisions: locks.isolationCapture,
      }
    : runRow.isolationCaptureVersion
      ? {}
      : await captureOptionalRunIsolation(tx, {
          projectId: input.projectId,
          slots: [{ slotKey: "default", runnerId: resolution.runnerSnapshot.id }],
          authoritySource: [
            "agent-run",
            input.projectId,
            input.agentId,
            input.trigger.source,
            runId,
          ],
        });
  const rows = await tx
    .insert(runs)
    .values({
      ...runRow,
      ...isolationFields,
      projectAgentProfile:
        projectAgentProfile && addressedInputs
          ? {
              ...projectAgentProfile,
              addressedPackageSkills: [...addressedInputs.skills],
              ...(preflight.taskQualificationSnapshot?.role === "qualifier" && {
                addressedQualificationSkill: capturedQualificationSkill(addressedInputs),
              }),
            }
          : projectAgentProfile,
      agentScheduleId,
      knowledgeAccess:
        assignmentCapture ??
        (await nativeKnowledgeCaptureAtLaunch(
          tx,
          runRow.resultContract ?? null,
          {
            parentRunId: input.parentRunId ?? null,
            sourceRestrictions: [
              { kind: "project_context", projectId: input.projectId },
            ],
          },
        )),
    })
    .onConflictDoNothing()
    .returning({ id: runs.id });

  if (rows.length === 0) return { inserted: false };
  if (eventClaim && !retryIntent)
    await linkInitialEventRun(tx, eventClaim.id, runId);
  if (work) await bindDelegatedWorkRunInTransaction(tx, work);

  // M42 (ADR-114): a standalone agent run is a single-`default`-session run.
  await tx.insert(runSessions).values({
    id: randomUUID(),
    ...defaultRunSessionValues(runId, resolution),
    capabilityAgent:
      resolution.capabilityAgent as (typeof runSessions.$inferInsert)["capabilityAgent"],
  });
  // ADR-166 D3: every new run is placed on the local host at launch (epoch
  // 1, `launch`); the driver binds to this assignment when it spawns.
  const placement = await mintPlacement(tx, {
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
    const poolStatus = await effectivePoolCap(tx, "agent");
    const liveAgentRuns = await countLiveRuns(tx, "agent");
    // The cap can change while preflight waits for the scheduler lock.
    const attachmentCap = await checkAttachmentCapacityForLinkId(tx, {
      linkId: ctx.link.id,
      projectId: input.projectId,
    });

    if (!attachmentCap || attachmentCap.agentId !== input.agentId) {
      throw new MaisterError("PRECONDITION", "The project agent attachment changed before placement", {
        details: { reason: "assignment_changed" },
      });
    }
    const canReserveHostSlotNow =
      !poolStatus.fence &&
      liveAgentRuns < poolStatus.cap &&
      attachmentCap.available;

    if (!canReserveHostSlotNow) {
      log.debug(
        {
          runId,
          projectId: input.projectId,
          agentId: input.agentId,
          linkId: ctx.link.id,
          liveAgentRuns,
          agentPoolCap: poolStatus.cap,
          poolFence: poolStatus.fence,
          attachmentUsed: attachmentCap.used,
          attachmentLimit: attachmentCap.limit,
        },
        "deferring host slot reservation while agent pool or attachment capacity is saturated",
      );
    } else {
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
  }

  const agentCompanions = {
    platformMcp: ctx.effective.parsed.platformMcp,
    selectedMcp: projectAgentProfile
      ? retainedAgentExternalMcps(projectAgentProfile).length > 0
      : Boolean(ctx.effective.parsed.capabilityProfile?.mcps?.length),
    packageCode: Boolean(ctx.effective.parsed.hooks || projectAgentProfile?.selectedSkillPins?.length ||
      addressedInputs?.skills.length || projectAgentProfile?.addressedPackageSkills?.length),
  };

  // A local-direct checkout has no addressed workspace preparation preflight.
  const isolation = locks.isolationCapture ?? runRow.isolationDecisions;
  if (isolation?.slots.some(({ required }) => required)) {
    if (agentCompanions.selectedMcp) refuseUnqualifiedCompanion("selected_mcp");
    if (agentCompanions.packageCode) refuseUnqualifiedCompanion("package_code");
  }

  return { inserted: true, placement, agentCompanions };
}

async function reserveAdmittedWorkspaceTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
  alloc: WorktreeAllocationResult,
  built: BuiltAdmittedRun,
  placement: Awaited<ReturnType<typeof mintPlacement>>,
  agentCompanions: ProtectedAgentCompanions,
): Promise<void> {
  const {
    input,
    acceptedExecution,
    ctx,
    sharedRoot,
    isShared,
    resolution,
    runId,
    workspace,
    hostPreparesWorkspace,
    placementHost,
  } = preflight;
  const {
    worktreePath,
    branch,
    baseCommit,
    resolvedBranchBase,
    reuseSharedTree,
    workspaceInputs,
  } = alloc;
  const { agentConfig } = built;

  const returnContext = acceptedExecution?.settings.returnContext;
  const rawContinuationWitness = returnContext?.branchContinuation ?? null;
  // Both question transfers and corrections carry preservation through the
  // admitted witness. A branch continuation owns its separate preparation ref.
  const retainedRef = rawContinuationWitness
    ? null
    : acceptedExecution?.intent.executionWitness?.predecessorHandoff?.preservedSnapshotRef ??
      returnContext?.preservedSnapshotRef;

  // Step 14: reserveHostWorkspace strictly inside tx + operationalWorkspaceResources OR local workspaces insert
  if (hostPreparesWorkspace && branch) {
    const ownedBranchRef =
      ctx.effective.parsed.kind === "operational" && workspace === "worktree"
        ? `refs/heads/maister-op/${runId}`
        : null;
    const boundContinuationWitness = rawContinuationWitness
      ? rebindBranchContinuationWitnessLocal(rawContinuationWitness, {
          localBranch: ownedBranchRef
            ? ownedBranchRef.replace(/^refs\/heads\//, "")
            : null,
          localDetached: !ownedBranchRef,
          logicalRunId: runId,
          protectedBranches: [
            ctx.project.mainBranch,
            resolvedBranchBase,
            acceptedExecution?.settings.targetBranch,
          ],
        })
      : null;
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
      ...(boundContinuationWitness
        ? {
            branchDelivery: {
              target: null,
              error: null,
              continuationWitness: boundContinuationWitness,
            },
          }
        : {}),
    };
    const owner = { host: placementHost, assignment: placement };

    let reservedWorkspaceId: string;

    if (isShared) {
      const [root] = await tx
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
        tx,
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
        { agentCompanions },
      );
    } else if (workspace === "none") {
      reservedWorkspaceId = await reserveHostWorkspace(
        tx,
        owner,
        metadata,
        {
          mode: "emptyDirectory",
          inputDigest,
        },
        workspaceInputs,
        { agentCompanions },
      );
    } else {
      if (!baseCommit)
        throw new MaisterError(
          "PRECONDITION",
          "Selected supervisor preparation requires a frozen source revision",
          { details: { reason: "source_revision_required" } },
        );
      reservedWorkspaceId = await reserveHostWorkspace(
        tx,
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
              ...(retainedRef && isRetainedArchiveRef(retainedRef) ? { retainedRef } : {}),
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
        { agentCompanions },
      );
    }
    if (ctx.effective.parsed.kind === "operational") {
      const hostStoreId = await resolveHostStoreIdInTx(tx, placementHost);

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
      const capturedContexts = parseWorkspaceContextInputFiles(workspaceInputs);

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
    const boundContinuationWitness = rawContinuationWitness
      ? rebindBranchContinuationWitnessLocal(rawContinuationWitness, {
          localBranch: branch,
          localDetached: false,
          logicalRunId: runId,
          protectedBranches: [
            ctx.project.mainBranch,
            resolvedBranchBase,
            acceptedExecution?.settings.targetBranch,
          ],
        })
      : null;

    await tx
      .insert(workspaces)
      .values({
        id: randomUUID(),
        runId,
        projectId: input.projectId,
        branch,
        worktreePath,
        parentRepoPath: requireLocalProjectPath(
          ctx.project.repoPath,
          "agents/launch",
        ),
        baseBranch: resolvedBranchBase,
        baseCommit,
        targetBranch:
          acceptedExecution?.settings.targetBranch ?? resolvedBranchBase,
        ...(acceptedExecution
          ? { promotionMode: acceptedExecution.settings.promotionMode }
          : {}),
        ...(boundContinuationWitness
          ? {
              branchDelivery: {
                target: null,
                error: null,
                continuationWitness: boundContinuationWitness,
              },
            }
          : {}),
      })
      .onConflictDoNothing({ target: workspaces.worktreePath });
  }
}

async function finalizeAdmissionPostWritesTx(
  tx: ExecutionDbTransaction,
  preflight: AdmissionPreflightContext,
  built: BuiltAdmittedRun,
): Promise<void> {
  const { input, acceptedExecution, replacement, specialistAssignment, runId } =
    preflight;
  const executionRole = built.runRow.executionRole ?? null;
  const primaryAttemptNumber = built.runRow.primaryAttemptNumber ?? null;

  // Step 15: specialist assignment + native knowledge + retry successor + cancel questions + primary task bind + acceptedExecution.bindRun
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
      supersedingExecutionRole: executionRole ?? "auxiliary",
      supersedingAgentId: input.agentId,
      supersedingPredecessorRunId:
        acceptedExecution?.intent.executionWitness?.predecessorRunId ??
        preflight.retryIntent?.sourceRunId ??
        null,
    });
  }
  if (
    acceptedExecution &&
    executionRole === "primary" &&
    primaryAttemptNumber !== null &&
    input.taskId
  ) {
    await transitionTaskInFlightForPrimaryBind(tx, {
      taskId: input.taskId,
      projectId: input.projectId,
      runId,
      attemptNumber: primaryAttemptNumber,
      actorUserId: acceptedExecution.intent.actorUserId,
      acceptedTaskStatus: acceptedExecution.settings.acceptedTaskStatus,
      isManual: acceptedExecution.intent.basis.kind === "manual",
    });
  }
  if (acceptedExecution) await acceptedExecution.bindRun(tx);
}

/**
 * Stage (d): single atomic DB transaction preserving the exact 15-step lock & write order
 * plus compensating local worktree cleanup on dedup or failure.
 */
export async function persistAdmittedAgentRunTx(
  connection: ExecutionDb,
  preflight: AdmissionPreflightContext,
  alloc: WorktreeAllocationResult,
  built: BuiltAdmittedRun,
): Promise<{ inserted: boolean; initialAssignmentId: string | null }> {
  const { input, acceptedExecution, ctx, runId } = preflight;
  const { worktreePath, allocatedWorktree } = alloc;
  let initialAssignmentId: string | null = null;
  const cleanupLocalWorktreeOnFailure = async () => {
    if (
      worktreePath &&
      allocatedWorktree &&
      !input.retryClaim &&
      !acceptedExecution
    ) {
      await removeWorktree({
        projectRepoPath: requireLocalProjectPath(
          ctx.project.repoPath,
          "agents/launch",
        ),
        worktreePath,
      }).catch(() => undefined);
    }
  };

  try {
    const inserted = await connection.transaction(async (tx) => {
      const locks = await acquireAdmissionLocksAndChecksTx(
        tx,
        preflight,
        built,
      );

      if (locks.abort) return false;
      const runInsert = await insertAdmittedRunAndPlacementTx(
        tx,
        preflight,
        alloc,
        built,
        locks,
      );

      if (!runInsert.inserted) return false;
      initialAssignmentId = runInsert.placement.id;
      await reserveAdmittedWorkspaceTx(
        tx,
        preflight,
        alloc,
        built,
        runInsert.placement,
        runInsert.agentCompanions,
      );
      await finalizeAdmissionPostWritesTx(tx, preflight, built);

      return true;
    });

    if (!inserted) {
      // Only tear down a worktree THIS launch created — never a shared tree a
      // sibling owns, nor an orphan dir we merely claimed (F3).
      await cleanupLocalWorktreeOnFailure();

      return { inserted: false, initialAssignmentId };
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
    await cleanupLocalWorktreeOnFailure();
    throw redactQueryError(err);
  }

  return { inserted: true, initialAssignmentId };
}
