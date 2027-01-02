import "server-only";

import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { CompanyAgentSessionContext } from "@/lib/agents/company-session-context";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { OperationalProbeContext } from "@/lib/agents/operational-diagnostics";
import type { AgentPreparationOwner } from "@/lib/agents/preparation-workspace";
import type { AgentRetryRecipe } from "@/lib/agents/retry-types";
import type {
  AgentTurn,
  ExecutionAssignment,
  Project,
  Run,
  agents as agentsTable,
} from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { OperationalIntegrityBaseline } from "@/lib/run-results/operational-types";
import type {
  AgentExecution,
  AgentSessionStartOptions,
  ConsensusDraftPayload,
} from "./launch-types";
import type { PromptAndCapabilitiesResult } from "./session-prompt-assembly";
import type {
  SessionCompanyWorkspace,
  SessionDriverRun,
  SessionPreparationWorkspace,
} from "./session-workspace-prep";

import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import pino from "pino";

import { expectedOperationalEntries } from "../../../runtime/operational-integrity";
import { installationEnforcementProfile } from "../../../runtime/installation-agent-tools";

import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { startConversationTurn } from "@/lib/agent-conversations/dispatch";
import { loadCompanyAgentSessionContext } from "@/lib/agents/company-session-context";
import {
  assertAgentCreateNotRefused,
  claimAgentContinuation,
  recordAgentContinuationFailure,
  recoverAgentContinuationSettlement,
  requireOperationalContinuationWitness,
  settleAgentContinuation,
} from "@/lib/agents/continuation-episode";
import {
  parkClaimedAgentTurnForHostPressure,
  settleAgentCreateFailure,
  settleAgentPreparationFailure,
  settleUndispatchedAgentFailure,
} from "@/lib/agents/create-failure";
import {
  resolveCapturedProjectAgentDefinition,
  resolveEffectiveAgentDefinition,
} from "@/lib/agents/effective";
import { resolveAgentSessionGuard } from "@/lib/agents/tool-authority";
import { bindAgentExecution } from "@/lib/agents/execution-binding";
import { assertExternalAgentDispatch } from "@/lib/agents/external-dispatch-guard";
import { finalizeAgentRun } from "@/lib/agents/finalization";
import {
  admitAgentGenerationTurn,
  agentPromptDispatchKey,
  resumeVariantFor,
} from "@/lib/agents/generation-turn";
import { frozenOperationalDefinition } from "@/lib/agents/launch-contract";
import { agentMaterializationWitnessPathsForRun } from "@/lib/agents/materialization-manifest";
import {
  asLocalOperationalBaseline,
  isOperationalHostBaselineV3,
  readOperationalBaselineGeneration,
} from "@/lib/agents/operational-baseline";
import {
  assertOperationalDispatchIntegrity,
  operationalWorkspace,
} from "@/lib/agents/operational-context";
import { operationalFailureDiagnostic } from "@/lib/agents/operational-diagnostics";
import { captureOperationalGeneration } from "@/lib/agents/operational-integrity";
import {
  assertAddressedPackageSkillsSupported,
  assertOperationalAdapterResumeSupported,
  assertRemoteOperationalProfileSupported,
} from "@/lib/agents/operational-remote-launch";
import { findAgentPermissionResult } from "@/lib/agents/permission-resume";
import { isPreparationIdentityRefusal } from "@/lib/agents/preparation-resource";
import {
  openAgentPreparation,
  recordAgentPreparationFailure,
  releaseAgentPreparationAfterFailure,
} from "@/lib/agents/preparation-workspace";
import { consensusDraftPayload } from "@/lib/agents/prompt-builder";
import {
  AgentPromptContinuationPending,
  AgentPromptQuarantined,
  findInitialAgentPrompt,
  waitForAgentPrompt,
  waitForHistoricalAgentPrompt,
} from "@/lib/agents/prompt-owner";
import { frozenRetryRecipe } from "@/lib/agents/retry-ownership";
import {
  runnerDelegationSnapshot,
  startConsensusRunnerDraftSession,
} from "@/lib/agents/session-consensus-draft";
import {
  assemblePromptAndCapabilities,
  buildAgentFacadeMcpServers,
} from "@/lib/agents/session-prompt-assembly";
import {
  dispatchStoredAgentTurn,
  driveRetainedAgentTurn,
  endQuarantinedAgentRun,
  prepareAgentSpecialistInputMedia,
} from "@/lib/agents/session-retained-turn";
import {
  prepareAttachedContextMounts,
  prepareLocalWorkspaceCheckout,
  prepareOperationalBaselineAndReadOnly,
} from "@/lib/agents/session-workspace-prep";
import {
  issueAgentRunToken,
  retainCompanyAgentSessionCredential,
} from "@/lib/agents/tokens";
import { claimAgentMessage } from "@/lib/agents/turn-claim";
import { OWNED_TURN_VARIANTS } from "@/lib/agents/turn-variants";
import { parkRecoverableWritableResumeFailure } from "@/lib/agents/writable-resume-park";
import {
  isRecoverableWritableResumeRefusal,
  verifyAssignedPrimaryResumePreconditions,
} from "@/lib/agents/writable-resume-verify";
import { assertNativeRunKnowledgeInputs } from "@/lib/brain/knowledge-execution-access";
import { assertNativeWorkspaceMode } from "@/lib/brain/knowledge-workspace-policy";
import { bindAmbientSnapshotToDispatch } from "@/lib/brain/snapshot-dispatch";
import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  agents,
  agentTurns,
  executionAssignments,
  projects,
  runs,
  workspaces,
} from "@/lib/db/schema";
import {
  assertProjectAutomationSourceAvailable,
  lockProjectAutomationSource,
  scratchAutomationTriggerRunId,
} from "@/lib/domain-events/project-automation";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { evaluateAssignmentCapability } from "@/lib/execution-host/capability-decision";
import { isHostPressuredError } from "@/lib/execution-host/host-pressure";
import { OperationalIntegrityVerifyPendingError } from "@/lib/execution-host/operational-integrity";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
import { withoutGitOwnership } from "@/lib/project-config-persistence/git-process";
import { requireLocalProjectPath } from "@/lib/project-source";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { permissionsFromSnapshot } from "@/lib/runs/execution-policy";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { withSpecialistExecutor } from "@/lib/specialist-assignments/executor-lease";
import {
  captureTaskAgentPackage,
  frozenTaskAgentDefinition,
  releaseTaskAgentCaptureAfterFailure,
} from "@/lib/tasks/launch-agent-definition";
import { taskAgentPreparationWorkspace } from "@/lib/tasks/launch-agent-execution";
import { isTaskLaunchContention } from "@/lib/tasks/launch-contention";
import {
  commitAddressedTaskAgentLaunchFirstDispatch,
  commitTaskAgentLaunchFirstDispatch,
} from "@/lib/tasks/launch-first-dispatch";
import { assertTaskAdmissionForDispatch } from "@/lib/tasks/qualification-admission";

export { prepareAgentSpecialistInputMedia };

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

type Agent = typeof agentsTable.$inferSelect;

type ProjectEventSource = Readonly<{
  projectId: string;
  eventId: number;
  scratchRunId: string | null;
}>;

type ResolvedTurnAndFence =
  | Readonly<{ done: true }>
  | Readonly<{
      done: false;
      baseRun: Run;
      run: SessionDriverRun;
      assignmentId: string | null;
      specialistPlacementId: string | undefined;
      agentTurn: AgentTurn | undefined;
      overridePrompt: string | undefined;
    }>;

type ResolvedDispatchDomainContext = Readonly<{
  projectEventSource: ProjectEventSource | null;
  companyContext: CompanyAgentSessionContext | null;
  draftPayload: ConsensusDraftPayload | null;
  project: Project | undefined;
  agent: Agent;
  effective: EffectiveAgentDefinition;
  retryRecipe: AgentRetryRecipe | null;
  workspace: "none" | "repo_read" | "worktree";
  addressedWorkspace: { id: string } | undefined;
  companyWorkspace: SessionCompanyWorkspace;
}>;

type DispatchMutableState = {
  run: SessionDriverRun;
  effective: EffectiveAgentDefinition;
  agentTurn: AgentTurn | undefined;
  handedOff: boolean;
  preparationCommit: string | null;
  verifiedWritableResumeHead: string | null;
  isAssignedPrimaryResume: boolean;
  operationalSpawnStage: string;
  packageCapture: {
    current: Awaited<ReturnType<typeof captureTaskAgentPackage>> | null;
  };
};

async function releaseCapturedPackagesAfterFailure(
  dispatchState: DispatchMutableState,
  originalError: unknown,
  preparationContext: OperationalProbeContext,
): Promise<unknown> {
  const err = dispatchState.packageCapture.current
    ? await releaseTaskAgentCaptureAfterFailure(
        dispatchState.packageCapture.current,
        originalError,
        {
          ...preparationContext,
          stage: dispatchState.operationalSpawnStage,
        },
      )
    : originalError;

  dispatchState.packageCapture.current = null;

  return err;
}

function operationalFailureCauseReason(err: unknown): string {
  return isMaisterError(err) && typeof err.details?.reason === "string"
    ? err.details.reason
    : "operational_preparation_failed";
}

// Drives one standalone agent session end-to-end: spawn (resume-aware),
// prompt, then consume supervisor events until a terminal transition.
export async function startAgentSession(
  runId: string,
  opts: AgentSessionStartOptions = {},
): Promise<void> {
  const db = (opts.db ?? getDb()) as ExecutionDb;
  const executionHosts = opts.executionHosts ?? createExecutionHosts({ db });
  const [source] = await db
    .select({
      assignmentId: runs.executionAssignmentId,
      conversationId: runs.agentConversationId,
      resultContract: runs.resultContract,
      knowledgeAccess: runs.knowledgeAccess,
      companyId: runs.companyId,
      agentKind: runs.agentKind,
      executionRole: runs.executionRole,
      projectId: runs.projectId,
      status: runs.status,
    })
    .from(runs)
    .where(eq(runs.id, runId));
  const expectedAssignmentId =
    opts.assignmentId === undefined
      ? (source?.assignmentId ?? null)
      : opts.assignmentId;

  if (source?.conversationId) {
    if (
      source.status !== "Running" ||
      expectedAssignmentId !== source.assignmentId
    )
      return;
    return startConversationTurn(db, runId);
  }

  if (
    (source?.agentKind === "operational" ||
      (source?.agentKind === "code_delivery" && source.executionRole === "primary")) &&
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

async function resolveTurnAndFence(
  db: ExecutionDb,
  hosts: ExecutionHosts,
  runId: string,
  opts: AgentSessionStartOptions,
): Promise<ResolvedTurnAndFence> {
  const runRows = await db.select().from(runs).where(eq(runs.id, runId));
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
  const activeSession = await loadActiveRunSession(db, runId);
  const run: SessionDriverRun = {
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

    return { done: true };
  }

  let agentTurn: AgentTurn | undefined;

  if (assignmentId) {
    const historical = await findAgentPermissionResult(db, runId, assignmentId);

    if (historical) {
      await waitForHistoricalAgentPrompt(
        db,
        hosts.transport,
        historical,
        opts.signal,
      );

      return { done: true };
    }
  }
  if (opts.agentTurnId) {
    [agentTurn] = await db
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
    [agentTurn] = await db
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
      const [previous]: ExecutionAssignment[] = await db
        .select()
        .from(executionAssignments)
        .where(
          eq(executionAssignments.id, activeSession.executionAssignmentId),
        );

      if (previous?.releasedReason === "parked") {
        const [pending]: AgentTurn[] = await db
          .select()
          .from(agentTurns)
          .where(
            and(eq(agentTurns.runId, runId), eq(agentTurns.state, "queued")),
          )
          .orderBy(asc(agentTurns.ordinal))
          .limit(1);

        if (pending) {
          const placement = await resolveRunPlacementHost(db, runId, {
            transport: hosts.transport,
          });
          const claim = await claimAgentMessage(db, pending.id, placement);

          if (claim.kind !== "claimed") return { done: true };
          agentTurn = claim.turn;
        }
      }
    }
  }
  const overridePrompt = agentTurn?.prompt ?? opts.overridePrompt;

  if (
    agentTurn &&
    (await driveRetainedAgentTurn({
      db,
      hosts,
      run,
      runId,
      agentTurn,
      assignmentId,
      specialistPlacementId,
      opts,
    }))
  ) {
    return { done: true };
  }

  if (run.status !== "Running") return { done: true };
  if (assignmentId && overridePrompt === undefined) {
    const existingPrompt = await findInitialAgentPrompt(
      db,
      runId,
      assignmentId,
    );

    if (existingPrompt) {
      const execution = await bindAgentExecution(hosts, runId, assignmentId);

      await waitForAgentPrompt(
        db,
        execution.client,
        existingPrompt,
        opts.signal,
      );

      return { done: true };
    }
  }

  return {
    done: false,
    baseRun,
    run,
    assignmentId,
    specialistPlacementId,
    agentTurn,
    overridePrompt,
  };
}

async function resolveDispatchDomainContext(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  run: SessionDriverRun;
  runId: string;
  assignmentId: string | null;
  isAssignedPrimaryResume: boolean;
  agentTurn: AgentTurn | undefined;
  overridePrompt: string | undefined;
}): Promise<ResolvedDispatchDomainContext | null> {
  const { db, hosts, run, runId, assignmentId, agentTurn, overridePrompt } =
    args;
  const projectEventSource: ProjectEventSource | null =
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
      db,
      projectEventSource.projectId,
      projectEventSource.eventId,
      projectEventSource.scratchRunId,
    );

  const companyContext =
    run.companyId != null
      ? await db.transaction((tx: ExecutionDb) =>
          loadCompanyAgentSessionContext(tx, runId),
        )
      : null;
  const draftPayload = consensusDraftPayload(run);
  const projectRows =
    companyContext || !run.projectId
      ? []
      : await db.select().from(projects).where(eq(projects.id, run.projectId));
  const project = projectRows[0];

  if (!project && !companyContext) {
    await finalizeAgentRun(runId, "Failed", {
      db,
      expectedAssignmentId: assignmentId,
      reason: "project row vanished before spawn",
    });

    return null;
  }

  if (!run.agentId) {
    const delegation = runnerDelegationSnapshot(run.delegationSnapshot);
    const snapshot = run.runnerSnapshot;

    if (draftPayload?.participantKind === "runner" && delegation && snapshot) {
      await startConsensusRunnerDraftSession({
        db,
        hosts,
        run,
        project,
        payload: draftPayload,
        assignmentId,
        snapshot,
      });

      return null;
    }

    await finalizeAgentRun(runId, "Failed", {
      db,
      expectedAssignmentId: assignmentId,
      reason:
        "agent run has no catalog agent and is not a valid consensus runner draft",
    });

    return null;
  }

  const agentRows = await db
    .select()
    .from(agents)
    .where(eq(agents.id, run.agentId));
  const agent = agentRows[0];

  if (!agent) {
    await finalizeAgentRun(runId, "Failed", {
      db,
      expectedAssignmentId: assignmentId,
      reason: "agent row vanished before spawn",
    });

    return null;
  }

  try {
    await assertTaskAdmissionForDispatch(db, runId);
  } catch (error) {
    if (
      !isMaisterError(error) ||
      !String(error.details?.reason).startsWith("qualification_")
    )
      throw error;
    await finalizeAgentRun(runId, "Failed", {
      db,
      expectedAssignmentId: assignmentId,
      reason: "qualification_stale",
    });

    return null;
  }

  // RD4: the effective definition resolves AGAIN at spawn — the project's
  // pin is the source of truth for the prompt body and the workspace axis.
  let effective: EffectiveAgentDefinition;
  let retryRecipe: AgentRetryRecipe | null = null;

  try {
    if (!companyContext && run.retryOfRunId)
      retryRecipe = await frozenRetryRecipe(db, run.id);
    effective =
      companyContext?.effective ??
      retryRecipe?.definition ??
      (await frozenTaskAgentDefinition(db, run)) ??
      frozenOperationalDefinition(run) ??
      (run.projectAgentProfile
        ? await resolveCapturedProjectAgentDefinition(db, {
            agentId: run.agentId,
            projectId: project!.id,
            packageInstallId: run.projectAgentProfile.packageInstallId,
          })
        : await resolveEffectiveAgentDefinition(
            {
              agentId: run.agentId,
              projectId: project!.id,
            },
            db,
          ));
  } catch (err) {
    const reason = args.isAssignedPrimaryResume ? isRecoverableWritableResumeRefusal(err) : null;

    if (reason && assignmentId && await parkRecoverableWritableResumeFailure(db, {
      runId, assignmentId, turnId: agentTurn?.id, reason,
    })) {
      log.debug(
        { runId, assignmentId, reason, cause: operationalFailureCauseReason(err) },
        "Retained package refused before agent preparation",
      );

      return null;
    }
    log.error(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "agent effective definition unresolved",
    );
    await finalizeAgentRun(runId, "Failed", {
      db,
      expectedAssignmentId: assignmentId,
      reason: "effective_definition_unresolved",
    });

    return null;
  }

  // M37 (ADR-100): use the workspace axis the run ACTUALLY launched with
  // (persisted at insert — a delegation override OR the agent-def default), not a
  // re-derivation from the agent def, which would diverge from an overriding
  // delegation (wrong cwd / readOnlySession). Falls back to the def for rows that
  // predate agent_workspace.
  const workspace = (run.agentWorkspace ?? effective.parsed.workspace) as
    | "none"
    | "repo_read"
    | "worktree";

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
      ? await db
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
  const companyWorkspace: SessionCompanyWorkspace =
    companyContext && !addressedWorkspace
      ? await operationalWorkspace(db, run)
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

  if (run.projectId && !addressedWorkspace && project) {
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

  return {
    projectEventSource,
    companyContext,
    draftPayload,
    project,
    agent,
    effective,
    retryRecipe,
    workspace,
    addressedWorkspace,
    companyWorkspace,
  };
}

async function admitUnownedAgentTurn(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  execution: AgentExecution;
  draftPayload: ConsensusDraftPayload | null;
  overridePrompt: string | undefined;
  projectEventSource: ProjectEventSource | null;
  assembled: PromptAndCapabilitiesResult;
}): Promise<AgentTurn> {
  const {
    db,
    run,
    runId,
    execution,
    draftPayload,
    overridePrompt,
    projectEventSource,
    assembled,
  } = args;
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

  return db.transaction(async (tx: ExecutionDb) => {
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
      prompt: assembled.prompt,
    });

    if (assembled.ambientSnapshotId)
      await bindAmbientSnapshotToDispatch(
        tx,
        runId,
        assembled.ambientSnapshotId,
        agentPromptDispatchKey(admitted),
      );

    return admitted;
  });
}

async function verifyAddressedOperationalIntegrity(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  run: SessionDriverRun;
  runId: string;
  execution: AgentExecution;
  snapshot: RunnerSnapshot;
  ownedTurn: AgentTurn;
  dispatchState: DispatchMutableState;
  opts: AgentSessionStartOptions;
}): Promise<void> {
  const {
    db,
    hosts,
    run,
    runId,
    execution,
    snapshot,
    ownedTurn,
    dispatchState,
    opts,
  } = args;
  const isOperationalResume =
    execution.client.assignment.placementReason !== "launch" ||
    Boolean(run.acpSessionId);

  if (isOperationalResume) {
    dispatchState.operationalSpawnStage = "pre_resume_authority";
    assertOperationalAdapterResumeSupported(snapshot.adapter);
    const capDecision = await evaluateAssignmentCapability(
      db,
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
    await assertAddressedWorkspaceSessionAuthority(db, runId);
  }
  const verifyPhase = isOperationalResume
    ? ("pre_resume" as const)
    : ("pre_create" as const);

  dispatchState.operationalSpawnStage = isOperationalResume
    ? "pre_resume_integrity_verify"
    : "pre_create_integrity_verify";
  await assertOperationalDispatchIntegrity(db, runId, {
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

async function bindCreateAndDispatchTurn(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  baseRun: Run;
  runId: string;
  assignmentId: string | null;
  specialistPlacementId: string | undefined;
  domain: ResolvedDispatchDomainContext;
  snapshot: RunnerSnapshot;
  cwd: string | null;
  overridePrompt: string | undefined;
  integrityBaseline: OperationalIntegrityBaseline | null;
  preparation: AgentPreparationOwner | null;
  assembled: PromptAndCapabilitiesResult;
  dispatchState: DispatchMutableState;
  opts: AgentSessionStartOptions;
}): Promise<void> {
  const {
    db,
    hosts,
    baseRun,
    runId,
    assignmentId,
    specialistPlacementId,
    domain,
    snapshot,
    cwd,
    overridePrompt,
    integrityBaseline,
    preparation,
    assembled,
    dispatchState,
    opts,
  } = args;
  const { run, effective } = dispatchState;
  const {
    agent,
    project,
    workspace,
    addressedWorkspace,
    companyContext,
    draftPayload,
    projectEventSource,
  } = domain;

  // ADR-166: the bound client selects the facade and adopts the workspace.
  dispatchState.operationalSpawnStage = "execution_binding";
  const execution = await bindAgentExecution(hosts, runId, assignmentId);

  // ADR-089 D9 + platform_mcp gate: the MAIster facade is the agent's
  // sanctioned domain-write channel. Inject it only when the agent declares
  // `platform_mcp` (default true). If it is required but not runnable in this
  // deployment, fail loud rather than silently launch a tool-less agent that
  // burns tokens and a concurrency slot only to give up (the stand bug).
  const appendFacade = (secret: string, queryDb: ExecutionDb = db) =>
    buildAgentFacadeMcpServers({
      run,
      runId,
      effective,
      snapshot,
      assignmentId: execution.client.assignment.id,
      companyContext,
      secret,
      queryDb,
    });
  const projectFacadeNeedsBinding = Boolean(
    !companyContext && effective.parsed.platformMcp,
  );

  if (cwd && run.agentKind !== "operational")
    await prepareAttachedContextMounts({
      db,
      run,
      runId,
      agentId: agent.id,
      project,
      companyContext,
    });
  if (usesStructuredKnowledgeContext(run))
    await assertNativeRunKnowledgeInputs(db, runId);

  dispatchState.operationalSpawnStage = "materialization_witness";
  if (
    cwd &&
    !dispatchState.verifiedWritableResumeHead &&
    (run.agentKind === "operational" || run.taskLaunchIntentId) &&
    integrityBaseline
  ) {
    const next = await captureOperationalGeneration(
      db,
      cwd,
      integrityBaseline,
      await agentMaterializationWitnessPathsForRun(cwd, runId),
      { gitignoreWrite: assembled.packageSkillHome?.gitignoreWrite },
    );

    await preparation?.publishGeneration(next, integrityBaseline.generation);
  }

  dispatchState.operationalSpawnStage = "capability_authority";
  // ADR-255 (P6/DAD-06 + EDGE-DAD-01): enforce native subagent prohibition
  // and sparse tool/MCP allowlist on BOTH initial session creation AND resume!
  const requiredIsolationSlot =
    run.isolationCaptureVersion === 1
      ? run.isolationDecisions?.slots.find((slot) => slot.required)
      : undefined;
  const projectEnforcementProfile =
    !companyContext?.installation && project && assembled.projectProfile
      ? await resolveAgentSessionGuard({
          projectId: project.id,
          agentId: agent.id,
          hostId: execution.client.host.id,
          runner: snapshot,
          mode: requiredIsolationSlot ? "isolated" : "native",
          isolationPolicyCeiling: requiredIsolationSlot
            ? {
                toolIds: requiredIsolationSlot.policy.toolIds,
                mcpIds: requiredIsolationSlot.policy.mcpIds,
              }
            : null,
          isResume: Boolean(run.acpSessionId),
          nativeSubagentPolicy: assembled.projectProfile.nativeSubagentPolicy ?? "inherited",
          toolAuthorityOverride: assembled.projectProfile.toolAuthorityOverride ?? null,
          effectiveExternalMcps: assembled.profileMcpServers.map((server) => server.name),
          platformFacadeEnabled: effective.parsed.platformMcp,
          checkDiagnostics: () =>
            transportForExecutionHost(execution.client.host, hosts.transport)
              .diagnostics({ refresh: true }),
        })
      : undefined;

  if (addressedWorkspace && run.taskLaunchIntentId && assignmentId) {
    dispatchState.operationalSpawnStage = "addressed_dispatch_commit";
    await commitAddressedTaskAgentLaunchFirstDispatch(db, {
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
    await commitTaskAgentLaunchFirstDispatch(db, {
      runId,
      assignmentId,
      preparationId: preparation.operation.id,
    });
  }

  // S2.12: a resume that reaches here resolved NO turn above, so its
  // generation is named by the placement its claim minted. A turn resolved
  // earlier keeps its identity — minting a second one here would strand the
  // original queued and consume another pool slot.
  dispatchState.operationalSpawnStage = "turn_admission";
  if (!dispatchState.agentTurn) {
    dispatchState.agentTurn = await admitUnownedAgentTurn({
      db,
      run,
      runId,
      execution,
      draftPayload,
      overridePrompt,
      projectEventSource,
      assembled,
    });
  }
  const ownedTurn = dispatchState.agentTurn;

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
      ...(dispatchState.verifiedWritableResumeHead && integrityBaseline
        ? { generation: integrityBaseline.generation }
        : {}),
    });
    dispatchState.handedOff = true;
  }

  return await withoutGitOwnership(async () => {
    dispatchState.operationalSpawnStage = "dispatch_admission";
    if (run.taskAdmissionSnapshot?.version === 3)
      await assertTaskAdmissionForDispatch(db, runId);

    const createPayload = {
      stepId: "agent",
      executor: runnerExecutorInput(snapshot),
      runner: runnerSupervisorInput({ snapshot }),
      addressedPackageSkills: addressedWorkspace
        ? assembled.projectProfile?.addressedPackageSkills
        : undefined,
      adapterLaunch: mergeRunnerAdapterLaunch(
        snapshot,
        assembled.packageSkillHome ?? undefined,
      ),
      // ADR-089 D9: the facade (gated by platform_mcp above) carries the
      // ephemeral token to the agent.
      mcpServers: [...assembled.profileMcpServers],
      // ADR-090 L1: none/repo_read agents run the whole session read-only.
      readOnlySession:
        workspace !== "worktree" && !companyContext?.installation,
      ...(companyContext?.installation
        ? {
            enforcementProfile: installationEnforcementProfile(
              effective.parsed.platformMcp
                ? companyContext.installation.scopes
                : [],
            ),
          }
        : projectEnforcementProfile
          ? { enforcementProfile: projectEnforcementProfile }
          : {}),
      agentKind: baseRun.agentKind ?? "code_delivery",
      // M34 lifecycle: a one-shot (non-persistent) agent has no driver that acts
      // on a bare end_turn — let the supervisor reap the session so the run
      // finalizes instead of leaking a slot. Persistent agents park + re-message.
      reapOnEndTurn: baseRun.persistent !== true,
      hooksConfig: assembled.hooksConfig,
      // M39 Phase 5 (ADR-106): autoApply='permissions'/'full' maps to B1
      // permissions=auto_approve — the supervisor's requestPermission handler
      // auto-selects the allow option inline (L3, below the read-only layers),
      // so a standalone agent never pauses to a permission HITL. Read from the
      // run's immutable execution_policy snapshot (fail-closed to `ask`).
      autoApprovePermissions:
        permissionsFromSnapshot(run.executionPolicy ?? null) === "auto_approve",
      ...(run.acpSessionId ? { resumeSessionId: run.acpSessionId } : {}),
    };

    if (addressedWorkspace) {
      assertAddressedPackageSkillsSupported(
        snapshot.adapter,
        Boolean(createPayload.addressedPackageSkills?.length),
      );
    }
    if (addressedWorkspace && run.agentKind === "operational") {
      await verifyAddressedOperationalIntegrity({
        db,
        hosts,
        run,
        runId,
        execution,
        snapshot,
        ownedTurn,
        dispatchState,
        opts,
      });
    }

    dispatchState.operationalSpawnStage = "session_create";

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
          : {}),
        ...(companyContext && effective.parsed.platformMcp
          ? {
              bindCredentials: async (tx) =>
                appendFacade(
                  (await retainCompanyAgentSessionCredential(tx, runId))
                    .secret,
                  tx,
                ),
            }
          : projectFacadeNeedsBinding && project
            ? {
                bindCredentials: async (tx) =>
                  appendFacade(
                    (
                      await issueAgentRunToken({
                        agentId: agent.id,
                        projectId: project.id,
                        runId,
                        db: tx,
                      })
                    ).secret,
                    tx,
                  ),
              }
            : {}),
      },
    );

    dispatchState.operationalSpawnStage = "prompt_dispatch";
    await dispatchStoredAgentTurn({
      db,
      execution,
      turn: ownedTurn,
      sessionId: session.sessionId,
      signal: opts.signal,
      specialistPlacementId,
      transport: hosts.transport,
      yieldOnPendingIntegrity: opts.yieldOnPendingIntegrity,
    });
  });
}

async function handleDispatchFailure(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  runId: string;
  assignmentId: string | null;
  addressedWorkspace: { id: string } | undefined;
  preparation: AgentPreparationOwner | null;
  preparationContext: OperationalProbeContext;
  continuation: Awaited<ReturnType<typeof claimAgentContinuation>>;
  dispatchState: DispatchMutableState;
  opts: AgentSessionStartOptions;
  originalError: unknown;
}): Promise<void> {
  const {
    db,
    hosts,
    runId,
    assignmentId,
    addressedWorkspace,
    preparation,
    preparationContext,
    continuation,
    dispatchState,
    opts,
    originalError,
  } = args;
  const { run } = dispatchState;

  if (dispatchState.handedOff)
    await releaseAgentPreparationAfterFailure(preparation, originalError, {
      ...preparationContext,
      stage: dispatchState.operationalSpawnStage,
    });
  const recoverableReason =
    dispatchState.isAssignedPrimaryResume && assignmentId
      ? isRecoverableWritableResumeRefusal(originalError)
      : null;

  if (recoverableReason && assignmentId) {
    await releaseCapturedPackagesAfterFailure(
      dispatchState,
      originalError,
      preparationContext,
    );
    await releaseAgentPreparationAfterFailure(preparation, originalError, {
      ...preparationContext,
      stage: dispatchState.operationalSpawnStage,
    });
    if (
      await parkRecoverableWritableResumeFailure(db, {
        runId,
        assignmentId,
        turnId: dispatchState.agentTurn?.id,
        reason: recoverableReason,
      })
    ) {
      return;
    }
  }
  if (continuation && !dispatchState.handedOff) throw originalError;
  const err = await releaseCapturedPackagesAfterFailure(
    dispatchState,
    originalError,
    preparationContext,
  );

  if (isTaskLaunchContention(err)) {
    await releaseAgentPreparationAfterFailure(preparation, err, {
      ...preparationContext,
      stage: dispatchState.operationalSpawnStage,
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
      stage: dispatchState.operationalSpawnStage,
    });
  else
    await releaseAgentPreparationAfterFailure(preparation, err, {
      ...preparationContext,
      stage: dispatchState.operationalSpawnStage,
    });

  return await withoutGitOwnership(async () => {
    if (opts.signal?.aborted) {
      log.info(
        { runId },
        "agent session spawn/prompt aborted by caller signal — yielding",
      );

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
              stage: dispatchState.operationalSpawnStage,
              sqlState: pgErrorOf(err)?.code,
              constraint: pgErrorOf(err)?.constraint,
            }
          : {}),
        ...(run.agentKind === "operational"
          ? {
              operationalSpawnStage: dispatchState.operationalSpawnStage,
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
                stage: dispatchState.operationalSpawnStage,
              }),
            }
          : {}),
        errorType: err instanceof Error ? err.name : "unknown",
        code: err instanceof MaisterError ? err.code : undefined,
        reason: err instanceof MaisterError ? err.details?.reason : undefined,
        causeCode:
          err instanceof MaisterError ? err.details?.causeCode : undefined,
      },
      "agent session spawn/prompt failed",
    );
    if (dispatchState.agentTurn) {
      const execution = await bindAgentExecution(hosts, runId, assignmentId);

      if (
        isHostPressuredError(err) &&
        (await parkClaimedAgentTurnForHostPressure(
          db,
          execution.client,
          dispatchState.agentTurn,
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
        ].includes(dispatchState.operationalSpawnStage)
          ? isMaisterError(err) && typeof err.details?.reason === "string"
            ? err.details.reason
            : "operational_integrity_refused"
          : undefined;

      if (
        await settleAgentCreateFailure(
          db,
          execution.client,
          dispatchState.agentTurn,
          {
            hostPressureRefusal: isHostPressuredError(err),
            executionHosts: hosts,
            ...(preCreateFailureReason ? { preCreateFailureReason } : {}),
          },
        )
      )
        return;
      throw err;
    }
    const diagnostic =
      run.agentKind === "operational"
        ? {
            ...(assignmentId ? { expectedAssignmentId: assignmentId } : {}),
            causeReason: operationalFailureCauseReason(err),
            infrastructureFailure: operationalFailureDiagnostic(err, {
              ...preparationContext,
              stage: dispatchState.operationalSpawnStage,
            }),
          }
        : {};

    if (preparation) {
      if (
        await settleAgentPreparationFailure(db, runId, preparation, err, {
          ...preparationContext,
          stage: dispatchState.operationalSpawnStage,
        })
      )
        return;
      throw err;
    }
    if (
      await settleUndispatchedAgentFailure(
        db,
        runId,
        "agent_dispatch_failed",
        diagnostic,
      )
    )
      return;
    await finalizeAgentRun(runId, "Failed", {
      db,
      executionHosts: hosts,
      expectedAssignmentId: assignmentId,
      reason: "agent_session_spawn_failed",
      ...diagnostic,
    });
  });
}

async function handlePreparationLeaseError(args: {
  db: ExecutionDb;
  runId: string;
  assignmentId: string | null;
  preparation: AgentPreparationOwner | null;
  preparationContext: OperationalProbeContext;
  continuation: Awaited<ReturnType<typeof claimAgentContinuation>>;
  dispatchState: DispatchMutableState;
  originalError: unknown;
}): Promise<void> {
  const {
    db,
    runId,
    assignmentId,
    preparation,
    preparationContext,
    continuation,
    dispatchState,
    originalError,
  } = args;
  const { run } = dispatchState;
  const error = await releaseCapturedPackagesAfterFailure(
    dispatchState,
    originalError,
    preparationContext,
  );
  const recoverableReason =
    dispatchState.isAssignedPrimaryResume && assignmentId
      ? isRecoverableWritableResumeRefusal(error)
      : null;

  if (recoverableReason && assignmentId) {
    await releaseAgentPreparationAfterFailure(preparation, error, {
      ...preparationContext,
      stage: dispatchState.operationalSpawnStage,
    });
    if (
      await parkRecoverableWritableResumeFailure(db, {
        runId,
        assignmentId,
        turnId: dispatchState.agentTurn?.id,
        reason: recoverableReason,
      })
    ) {
      return;
    }
  }

  if (continuation && !dispatchState.handedOff) {
    if (isFencedError(error)) throw error;
    await recordAgentContinuationFailure(db, continuation, error, preparation, {
      ...preparationContext,
      stage: dispatchState.operationalSpawnStage,
    });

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
      stage: dispatchState.operationalSpawnStage,
    });
    throw error;
  }
  if (preparation && !preparation.isHeld()) throw error;
  const infrastructureFailure = operationalFailureDiagnostic(error, {
    ...preparationContext,
    stage: dispatchState.operationalSpawnStage,
  });

  await recordAgentPreparationFailure(preparation, error, {
    ...preparationContext,
    stage: dispatchState.operationalSpawnStage,
  });
  const ownedPreparation = preparation;
  const settled = await withoutGitOwnership(() =>
    ownedPreparation
      ? settleAgentPreparationFailure(db, runId, ownedPreparation, error, {
          ...preparationContext,
          stage: dispatchState.operationalSpawnStage,
        })
      : settleUndispatchedAgentFailure(
          db,
          runId,
          "agent_workspace_prepare_failed",
          {
            ...(assignmentId ? { expectedAssignmentId: assignmentId } : {}),
            causeReason: operationalFailureCauseReason(error),
            infrastructureFailure,
          },
        ),
  );

  if (!settled) throw error;
}

async function driveAgentSession(
  runId: string,
  opts: AgentSessionStartOptions,
): Promise<void> {
  opts.signal?.throwIfAborted();
  const db = (opts.db ?? getDb()) as ExecutionDb;
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });

  const fenceStage = await resolveTurnAndFence(db, hosts, runId, opts);

  if (fenceStage.done) return;

  const { baseRun, assignmentId, specialistPlacementId, overridePrompt } =
    fenceStage;
  // Resolve the assignment before touching frozen dependencies. A provider
  // refusal during definition loading can already require re-parking.
  const [assignment] = assignmentId && (baseRun.agentKind === "operational" || baseRun.taskLaunchIntentId)
    ? await db
        .select({
          epoch: executionAssignments.epoch,
          placementReason: executionAssignments.placementReason,
        })
        .from(executionAssignments)
        .where(eq(executionAssignments.id, assignmentId))
    : [];
  const isAssignedPrimaryResume =
    assignmentId !== null &&
    baseRun.executionRole === "primary" &&
    baseRun.taskLaunchIntentId !== null &&
    (assignment?.placementReason === "resume" || fenceStage.agentTurn?.variant === "resume");
  const domainLookup = await resolveDispatchDomainContext({
    db,
    hosts,
    run: fenceStage.run,
    runId,
    assignmentId,
    isAssignedPrimaryResume,
    agentTurn: fenceStage.agentTurn,
    overridePrompt,
  });

  if (!domainLookup) return;
  const resolvedDomain: ResolvedDispatchDomainContext = domainLookup;

  const dispatchState: DispatchMutableState = {
    run: fenceStage.run,
    effective: resolvedDomain.effective,
    agentTurn: fenceStage.agentTurn,
    handedOff: false,
    preparationCommit: null,
    verifiedWritableResumeHead: null,
    isAssignedPrimaryResume,
    operationalSpawnStage: "workspace_acquisition",
    packageCapture: { current: null },
  };
  let preparation: AgentPreparationOwner | null = null;
  let continuation: Awaited<ReturnType<typeof claimAgentContinuation>> = null;
  let preparationWorkspace: SessionPreparationWorkspace | null = null;
  let preparationContext: OperationalProbeContext = {
    runId,
    ...(assignmentId ? { assignmentId } : {}),
    ...(assignment ? { assignmentEpoch: assignment.epoch } : {}),
  };

  async function prepareAndDispatch(): Promise<void> {
    if (dispatchState.run.taskLaunchIntentId) {
      dispatchState.packageCapture.current = await captureTaskAgentPackage(
        db,
        dispatchState.run,
      );
      dispatchState.effective = dispatchState.packageCapture.current.definition;
    }

    const prepResult = await prepareLocalWorkspaceCheckout({
      db,
      run: dispatchState.run,
      runId,
      agentId: resolvedDomain.agent.id,
      assignmentId,
      project: resolvedDomain.project,
      effective: dispatchState.effective,
      workspace: resolvedDomain.workspace,
      addressedWorkspace: resolvedDomain.addressedWorkspace,
      companyWorkspace: resolvedDomain.companyWorkspace,
      retryRecipe: resolvedDomain.retryRecipe,
      preparation,
      preparationWorkspace,
      preparationCommit: dispatchState.preparationCommit,
      verifiedWritableResumeHead: dispatchState.verifiedWritableResumeHead,
    });

    if (prepResult.finalized) return;
    dispatchState.preparationCommit = prepResult.preparationCommit;

    try {
      dispatchState.operationalSpawnStage = "baseline";
      const integrityBaseline = await prepareOperationalBaselineAndReadOnly({
        db,
        run: dispatchState.run,
        runId,
        agentId: resolvedDomain.agent.id,
        cwd: prepResult.cwd,
        project: resolvedDomain.project,
        snapshot: prepResult.snapshot,
        workspace: resolvedDomain.workspace,
        companyContext: resolvedDomain.companyContext,
        companyWorkspace: resolvedDomain.companyWorkspace,
        preparation,
        preparationWorkspace,
        preparationCommit: dispatchState.preparationCommit,
        preparationContext,
        existingBaseline: asLocalOperationalBaseline(
          dispatchState.run.operationalIntegrityBaseline,
        ),
        verifiedWritableResumeHead: dispatchState.verifiedWritableResumeHead,
      });

      const assembled = await assemblePromptAndCapabilities({
        expectedGitignore:
          integrityBaseline && !dispatchState.verifiedWritableResumeHead
            ? (expectedOperationalEntries(integrityBaseline).get(
                ".gitignore",
              ) ?? null)
            : undefined,
        db,
        run: dispatchState.run,
        runId,
        assignmentId,
        agent: resolvedDomain.agent,
        project: resolvedDomain.project,
        effective: dispatchState.effective,
        snapshot: prepResult.snapshot,
        workspace: resolvedDomain.workspace,
        cwd: prepResult.cwd,
        companyContext: resolvedDomain.companyContext,
        companyWorkspace: resolvedDomain.companyWorkspace,
        draftPayload: resolvedDomain.draftPayload,
        agentTurn: dispatchState.agentTurn,
        overridePrompt,
        packageCapture: dispatchState.packageCapture,
        onStageChange: (stage) => {
          dispatchState.operationalSpawnStage = stage;
        },
      });

      await bindCreateAndDispatchTurn({
        db,
        hosts,
        baseRun,
        runId,
        assignmentId,
        specialistPlacementId,
        domain: resolvedDomain,
        snapshot: prepResult.snapshot,
        cwd: prepResult.cwd,
        overridePrompt,
        integrityBaseline,
        preparation,
        assembled,
        dispatchState,
        opts,
      });
    } catch (originalError) {
      await handleDispatchFailure({
        db,
        hosts,
        runId,
        assignmentId,
        addressedWorkspace: resolvedDomain.addressedWorkspace,
        preparation,
        preparationContext,
        continuation,
        dispatchState,
        opts,
        originalError,
      });
    }
  }

  try {
    if (
      (dispatchState.run.agentKind === "operational" ||
        dispatchState.run.taskLaunchIntentId) &&
      assignmentId
    ) {
      if (isAssignedPrimaryResume) {
        continuation = await claimAgentContinuation(db, {
          runId,
          assignmentId,
          logicalKey:
            dispatchState.agentTurn?.logicalKey ?? `resume:${assignmentId}`,
        });
        if (!continuation) return;
        if (continuation.state === "settlement") {
          const settlement = continuation;

          continuation = null;

          return await settleAgentContinuation(db, hosts, settlement);
        }
        dispatchState.operationalSpawnStage = "writable_resume_verify";
        const verified = await verifyAssignedPrimaryResumePreconditions(db, {
          run: dispatchState.run,
          assignmentId,
          addressedWorkspace: resolvedDomain.addressedWorkspace,
        });

        dispatchState.verifiedWritableResumeHead = verified.verifiedHeadSha;
      }

      if (!resolvedDomain.addressedWorkspace) {
        if (
          !isAssignedPrimaryResume &&
          dispatchState.run.agentKind === "operational" &&
          dispatchState.run.projectId &&
          (assignment?.placementReason !== "launch" ||
            dispatchState.agentTurn !== undefined)
        ) {
          continuation = await claimAgentContinuation(db, {
            runId,
            assignmentId,
            logicalKey:
              dispatchState.agentTurn?.logicalKey ?? `prepare:${assignmentId}`,
          });
          if (!continuation) return;
          if (continuation.state === "settlement") {
            const settlement = continuation;

            continuation = null;

            return await settleAgentContinuation(db, hosts, settlement);
          }
          requireOperationalContinuationWitness(
            dispatchState.run.operationalIntegrityBaseline,
          );
        }
        const ownedWorkspace = dispatchState.run.taskLaunchIntentId
          ? await taskAgentPreparationWorkspace(db, dispatchState.run)
          : await operationalWorkspace(db, dispatchState.run);

        preparationWorkspace = {
          ...ownedWorkspace,
          repoPath:
            "ownerKind" in ownedWorkspace &&
            ownedWorkspace.ownerKind === "company"
              ? null
              : ownedWorkspace.repoPath,
        };
        preparation = await openAgentPreparation(db, {
          runId,
          assignmentId,
          ...preparationWorkspace,
          turnId: dispatchState.agentTurn?.id,
        });
        dispatchState.run = { ...dispatchState.run, ...preparation.run };
        dispatchState.preparationCommit =
          dispatchState.verifiedWritableResumeHead ??
          preparation.operation.resolvedCommit;
        preparationContext = {
          ...preparationContext,
          assignmentEpoch: preparation.operation.assignmentEpoch,
          preparationId: preparation.operation.id,
        };
      }
    }
    dispatchState.operationalSpawnStage = "checkout";
    await (preparation
      ? preparation.runEffect(prepareAndDispatch)
      : prepareAndDispatch());
  } catch (originalError) {
    await handlePreparationLeaseError({
      db,
      runId,
      assignmentId,
      preparation,
      preparationContext,
      continuation,
      dispatchState,
      originalError,
    });
  } finally {
    await releaseDriverSessionResources(
      dispatchState.packageCapture.current,
      preparation,
    );
  }
}

export async function releaseDriverSessionResources(
  packageCapture: { release: () => Promise<void> } | null,
  preparation: { release: () => Promise<void> } | null,
): Promise<void> {
  try {
    await packageCapture?.release();
  } finally {
    await preparation?.release();
  }
}
