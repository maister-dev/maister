import "server-only";

import type { AdapterId } from "@/lib/acp-runners/adapter-support";
import type { RunnerSnapshot } from "@/lib/acp-runners/resolve";
import type { EffectiveAgentDefinition } from "@/lib/agents/effective";
import type { CompanyAgentSessionContext } from "@/lib/agents/company-session-context";
import type { OperationalProbeContext } from "@/lib/agents/operational-diagnostics";
import type { AgentPreparationOwner } from "@/lib/agents/preparation-workspace";
import type { AgentRetryRecipe } from "@/lib/agents/retry-types";
import type { AgentMcpServer } from "@/lib/capabilities/agent-map";
import type {
  AgentTurn,
  DelegationSnapshot,
  ExecutionAssignment,
  Project,
  Run,
} from "@/lib/db/schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ConsensusDraftPayload } from "@/lib/flows/graph/consensus/drafts";
import type { OperationalIntegrityBaseline } from "@/lib/run-results/operational-types";
import type { AgentExecution, AgentSessionStartOptions } from "./launch-types";
import type {
  SessionCompanyWorkspace,
  SessionDriverRun,
  SessionPreparationWorkspace,
} from "./session-workspace-prep";

import { mkdir } from "node:fs/promises";

import { and, asc, eq, inArray, isNull } from "drizzle-orm";
import pino from "pino";

import { installationEnforcementProfile } from "../../../runtime/installation-agent-tools";

import { getAdapterSupportById } from "@/lib/acp-runners/adapter-support";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { lockVaultCutover } from "@/lib/agent-memory-vault/cutover";
import {
  assertMemorySessionSources,
  stageInstallationAgentMemory,
  stageProjectAgentMemory,
} from "@/lib/agent-memory-vault/injection";
import {
  buildCompanyAgentPrompt,
  loadCompanyAgentSessionContext,
} from "@/lib/agents/company-session-context";
import {
  claimAgentContinuation,
  assertAgentCreateNotRefused,
  recordAgentContinuationFailure,
  recordAgentDispatchIntegrityFailure,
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
import { materializeAgentReadOnlySettings } from "@/lib/agents/dirty-watchdog";
import {
  resolveCapturedProjectAgentDefinition,
  resolveEffectiveAgentDefinition,
} from "@/lib/agents/effective";
import { bindAgentExecution } from "@/lib/agents/execution-binding";
import { assertExternalAgentDispatch } from "@/lib/agents/external-dispatch-guard";
import { agentFacadeMcpServerForRun } from "@/lib/agents/facade-mcp";
import {
  finalizeAgentRun,
  prepareAgentRunFinalization,
} from "@/lib/agents/finalization";
import {
  admitAgentGenerationTurn,
  agentPromptDispatchKey,
  resumeVariantFor,
} from "@/lib/agents/generation-turn";
import {
  frozenOperationalDefinition,
  operationalCompletionPrompt,
} from "@/lib/agents/launch-contract";
import { isRecord } from "@/lib/agents/launch-types";
import { agentMaterializationWitnessPathsForRun } from "@/lib/agents/materialization-manifest";
import {
  isOperationalHostBaselineV3,
  asLocalOperationalBaseline,
  readOperationalBaselineGeneration,
} from "@/lib/agents/operational-baseline";
import {
  assertOperationalDispatchIntegrity,
  operationalWorkspace,
} from "@/lib/agents/operational-context";
import { operationalFailureDiagnostic } from "@/lib/agents/operational-diagnostics";
import { captureOperationalGeneration } from "@/lib/agents/operational-integrity";
import {
  assertOperationalAdapterResumeSupported,
  assertRemoteOperationalProfileSupported,
  assertAddressedPackageSkillsSupported,
} from "@/lib/agents/operational-remote-launch";
import {
  assertAgentResumeTurn,
  findAgentPermissionResult,
} from "@/lib/agents/permission-resume";
import { isPreparationIdentityRefusal } from "@/lib/agents/preparation-resource";
import {
  openAgentPreparation,
  recordAgentPreparationFailure,
  releaseAgentPreparationAfterFailure,
} from "@/lib/agents/preparation-workspace";
import {
  packageSkillMaterializationRoots,
  resolveAgentProfileMcpServers,
} from "@/lib/agents/profile-mcp";
import {
  connectedAgentMcpRefs,
  retainedProjectAgentProfile,
} from "@/lib/agents/project-instance-profile";
import {
  AgentPromptContinuationPending,
  AgentPromptQuarantined,
  admitAgentTurnPrompt,
  findInitialAgentPrompt,
  supersedeAgentMessage,
  waitForAgentPrompt,
  waitForHistoricalAgentPrompt,
  type AdmittedAgentRef,
} from "@/lib/agents/prompt-owner";
import {
  applyAgentMemoryForLaunch,
  buildAgentPrompt,
  consensusAgentDraftPrompt,
  consensusDraftPayload,
  consensusDraftPromptBlock,
  resolveStandaloneAgentAmbientBlock,
} from "@/lib/agents/prompt-builder";
import { frozenRetryRecipe } from "@/lib/agents/retry-ownership";
import { observeOwnedAgentSession } from "@/lib/agents/session-consumer";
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
import { operationalAgentRuntimePath } from "@/lib/agents/workspace-paths";
import { assertNativeRunKnowledgeInputs } from "@/lib/brain/knowledge-execution-access";
import { assertNativeWorkspaceMode } from "@/lib/brain/knowledge-workspace-policy";
import { bindAmbientSnapshotToDispatch } from "@/lib/brain/snapshot-dispatch";
import {
  materializeAdapterCapabilityHome,
  materializeOperationalAdapterCapabilityHome,
} from "@/lib/capabilities/adapter-home";
import { workspacePackageSkillsPrompt } from "@/lib/capabilities/package-skills";
import { getDb } from "@/lib/db/client";
import { pgErrorOf, queryErrorDiagnostics } from "@/lib/db/pg-error";
import {
  agentProjectLinks,
  agents,
  agentTurns,
  executionAssignments,
  executionCommands,
  projects,
  runs,
  runSessionIncarnations,
  specialistRunLinks,
  workspaces,
} from "@/lib/db/schema";
import {
  assertProjectAutomationSourceAvailable,
  lockProjectAutomationSource,
  scratchAutomationTriggerRunId,
} from "@/lib/domain-events/project-automation";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { createExecutionHosts, isFencedError } from "@/lib/execution-host";
import { evaluateAssignmentCapability } from "@/lib/execution-host/capability-decision";
import { latestOwnedCreate } from "@/lib/execution-host/create-intent";
import { readAddressedSharedRoot } from "@/lib/execution-host/workspace-preparation";
import { isHostPressuredError } from "@/lib/execution-host/host-pressure";
import { OperationalIntegrityVerifyPendingError } from "@/lib/execution-host/operational-integrity";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import {
  PromptIncarnationPending,
  waitForPromptIncarnation,
} from "@/lib/execution-host/prompt-incarnation";
import { resolveRunPlacementHost } from "@/lib/execution-host/resolver";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { ADMISSIBLE_PROMPT_INCARNATION_STATES } from "@/lib/execution-host/session-binding";
import { assertAddressedWorkspaceSessionAuthority } from "@/lib/execution-host/workspace-input-authority";
import {
  admitConsensusDraftPrompt,
  waitForConsensusDraftPrompt,
} from "@/lib/flows/graph/consensus/draft-prompt-owner";
import { hookEnvDefaults, resolveHooksConfig } from "@/lib/flows/hooks-config";
import {
  recordRunMemoryAuthoringDelivery,
  retainRunMemoryAuthoring,
} from "@/lib/memory-authoring/run-context";
import { formatMemoryAuthoringContext } from "@/lib/memory-authoring/settings";
import { withoutGitOwnership } from "@/lib/project-config-persistence/git-process";
import { requireLocalProjectPath } from "@/lib/project-source";
import { loadActiveRunSession } from "@/lib/runs/active-run-session";
import { permissionsFromSnapshot } from "@/lib/runs/execution-policy";
import { usesStructuredKnowledgeContext } from "@/lib/run-results/contract";
import { nativeFindingsCompletionPrompt } from "@/lib/run-results/findings-prompt";
import {
  assertAgentQuestionMedia,
  prepareAgentQuestionMedia,
} from "@/lib/services/agent-question-media";
import { readMediaQuestionVersion } from "@/lib/services/structured-ask-media";
import { materializeSpecialistInputAttachments } from "@/lib/specialist-assignments/attachments";
import { withSpecialistExecutor } from "@/lib/specialist-assignments/executor-lease";
import { appendSpecialistAssignmentContextPrompt } from "@/lib/specialist-assignments/projection";
import {
  frozenTaskAgentDefinition,
  captureTaskAgentPackage,
  releaseTaskAgentCaptureAfterFailure,
} from "@/lib/tasks/launch-agent-definition";
import { taskAgentPreparationWorkspace } from "@/lib/tasks/launch-agent-execution";
import { isTaskLaunchContention } from "@/lib/tasks/launch-contention";
import {
  commitAddressedTaskAgentLaunchFirstDispatch,
  commitTaskAgentLaunchFirstDispatch,
} from "@/lib/tasks/launch-first-dispatch";
import { assertTaskAdmissionForDispatch } from "@/lib/tasks/qualification-admission";

const log = pino({
  name: "agents-launch",
  level: process.env.LOG_LEVEL ?? "info",
});

type Agent = typeof agents.$inferSelect;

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

type PromptAndCapabilitiesResult = Readonly<{
  prompt: string;
  ambientSnapshotId: string | null;
  profileMcpServers: AgentMcpServer[];
  hooksConfig: ReturnType<typeof resolveHooksConfig>;
  packageSkillHome: Awaited<
    ReturnType<typeof materializeAdapterCapabilityHome>
  > | null;
  projectProfile: ReturnType<typeof retainedProjectAgentProfile> | null;
}>;

type DispatchMutableState = {
  run: SessionDriverRun;
  effective: EffectiveAgentDefinition;
  agentTurn: AgentTurn | undefined;
  handedOff: boolean;
  preparationCommit: string | null;
  operationalSpawnStage: string;
  packageCapture: {
    current: Awaited<ReturnType<typeof captureTaskAgentPackage>> | null;
  };
};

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
  db: ExecutionDb;
  hosts: ExecutionHosts;
  run: SessionDriverRun;
  project: Project | undefined;
  payload: ConsensusDraftPayload;
  snapshot: RunnerSnapshot;
  assignmentId: string | null;
}): Promise<void> {
  const runId = args.run.id;
  const addressed = await readAddressedSharedRoot(args.db, runId);

  try {
    if (!addressed) {
      if (!args.project)
        throw new MaisterError("PRECONDITION", "Project context missing");
      const cwd = requireLocalProjectPath(
        args.project.repoPath,
        "agents/launch",
      );

      await materializeAgentReadOnlySettings(
        cwd,
        args.snapshot.adapter as AdapterId,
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

/** ADR-184 amendment 2026-09-28: a prompt quarantined with no terminal
 * evidence has no writer left — no feed will settle it and its owner never
 * applies — so the driver that meets it ends the run. The session is stopped
 * first: nothing reaps a live session under a `Crashed` agent run. A stop the
 * host cannot confirm, or one a newer generation fences, leaves the run to
 * the next driver; any other refusal means the session is already gone. */
async function endQuarantinedAgentRun(
  db: ExecutionDb,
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

async function driveRetainedAgentTurn(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  run: SessionDriverRun;
  runId: string;
  agentTurn: AgentTurn;
  assignmentId: string | null;
  specialistPlacementId: string | undefined;
  opts: AgentSessionStartOptions;
}): Promise<boolean> {
  const {
    db,
    hosts,
    run,
    runId,
    agentTurn,
    assignmentId,
    specialistPlacementId,
    opts,
  } = args;
  const execution = await bindAgentExecution(hosts, runId, assignmentId);

  try {
    await assertAgentResumeTurn(db, agentTurn, execution.client.assignment);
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
    const claim = await claimAgentContinuation(db, {
      runId,
      assignmentId: execution.client.assignment.id,
      logicalKey: agentTurn.logicalKey,
    });

    if (!claim) return true;
    if (claim.state === "settlement") {
      await settleAgentContinuation(db, hosts, claim);
    } else {
      await recordAgentContinuationFailure(db, claim, error, null, {
        runId,
        stage: "resume_source",
      });
    }

    return true;
  }
  if (!agentTurn.commandId && !run.companyId)
    await db.transaction(async (tx: ExecutionDb) => {
      if ((await lockVaultCutover(tx)) !== null)
        await assertMemorySessionSources(tx, runId);
    });
  if (agentTurn.commandId) {
    const [command] = await db
      .select()
      .from(executionCommands)
      .where(eq(executionCommands.id, agentTurn.commandId));

    if (command?.targetSessionId)
      observeOwnedAgentSession(
        db,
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
    )(db, execution.client, agentTurn.commandId, opts.signal);

    return true;
  }
  if (run.status !== "Running") return true;
  const createOwner = {
    variant: "agent" as const,
    turnId: agentTurn.id,
    promptOrdinal: agentTurn.ordinal,
  };
  const originalCreate = await latestOwnedCreate(db, {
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
        db,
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

        return true;
      }
      if (await settleAgentCreateFailure(db, execution.client, agentTurn))
        return true;
      throw error;
    }

    return true;
  }
  const [live]: Array<{ hostSessionId: string }> = await db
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
      db,
      execution,
      agentTurn,
      live.hostSessionId,
      opts.signal,
      specialistPlacementId,
      hosts.transport,
      opts.yieldOnPendingIntegrity,
    );

    return true;
  }

  return false;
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

  if (run.projectId && !addressedWorkspace) {
    requireLocalProjectPath(project!.repoPath, "agents/launch:dispatch");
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

async function loadAgentPromptMemory(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  assignmentId: string | null;
  agent: Agent;
  project: Project | undefined;
  companyContext: CompanyAgentSessionContext | null;
  agentTurn: AgentTurn | undefined;
  overridePrompt: string | undefined;
}): Promise<{
  installationMemory: string | null;
  memory: { legacy: string | null; vault: string | null };
}> {
  const {
    db,
    run,
    runId,
    assignmentId,
    agent,
    project,
    companyContext,
    agentTurn,
    overridePrompt,
  } = args;
  const installationMemory =
    companyContext?.installation && assignmentId && !agentTurn
      ? await db.transaction((tx: ExecutionDb) =>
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
    : await db.transaction(async (tx: ExecutionDb) => {
        if ((await lockVaultCutover(tx)) === null)
          return {
            legacy: await applyAgentMemoryForLaunch(
              tx,
              run,
              project!.slug,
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
            projectId: project!.id,
            agentId: agent.id,
            sessionKey: assignmentId,
          },
          Boolean(run.acpSessionId),
        );

        return {
          legacy: null,
          vault: prepared.mode === "vault" ? prepared.text : null,
        };
      });

  return { installationMemory, memory };
}

async function resolveSessionProfileMcpServers(args: {
  db: ExecutionDb;
  runId: string;
  project: Project | undefined;
  effective: EffectiveAgentDefinition;
  snapshot: RunnerSnapshot;
  companyContext: CompanyAgentSessionContext | null;
  projectProfile: ReturnType<typeof retainedProjectAgentProfile> | null;
}): Promise<AgentMcpServer[]> {
  const {
    db,
    runId,
    project,
    effective,
    snapshot,
    companyContext,
    projectProfile,
  } = args;
  const connected =
    project && projectProfile?.additionalMcpRefs.length
      ? new Set(await connectedAgentMcpRefs(db, project.id))
      : new Set<string>();

  return companyContext
    ? []
    : resolveAgentProfileMcpServers({
        db,
        projectId: project!.id,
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
        capabilityAgent: snapshot.capabilityAgent,
        execTrust: effective.execTrust,
        runId,
      });
}

async function assemblePromptAndCapabilities(args: {
  db: ExecutionDb;
  run: SessionDriverRun;
  runId: string;
  assignmentId: string | null;
  agent: Agent;
  project: Project | undefined;
  effective: EffectiveAgentDefinition;
  snapshot: RunnerSnapshot;
  workspace: "none" | "repo_read" | "worktree";
  cwd: string | null;
  companyContext: CompanyAgentSessionContext | null;
  companyWorkspace: SessionCompanyWorkspace;
  draftPayload: ConsensusDraftPayload | null;
  agentTurn: AgentTurn | undefined;
  overridePrompt: string | undefined;
  packageCapture: DispatchMutableState["packageCapture"];
  onStageChange: (stage: string) => void;
}): Promise<PromptAndCapabilitiesResult> {
  const {
    db,
    run,
    runId,
    assignmentId,
    agent,
    project,
    effective,
    snapshot,
    workspace,
    cwd,
    companyContext,
    companyWorkspace,
    draftPayload,
    agentTurn,
    overridePrompt,
    packageCapture,
    onStageChange,
  } = args;

  onStageChange("prompt");
  if (usesStructuredKnowledgeContext(run))
    await assertNativeRunKnowledgeInputs(db, runId);
  const { installationMemory, memory } = await loadAgentPromptMemory({
    db,
    run,
    runId,
    assignmentId,
    agent,
    project,
    companyContext,
    agentTurn,
    overridePrompt,
  });
  const projectProfile =
    !companyContext && run.projectAgentProfile
      ? retainedProjectAgentProfile(run.projectAgentProfile, {
          projectId: project!.id,
          agentId: agent.id,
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
          db,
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
        db,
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
        db,
        runId,
        null,
        completionPrompt,
      )
    : completionPrompt;
  const profileMcpServers = await resolveSessionProfileMcpServers({
    db,
    runId,
    project,
    effective,
    snapshot,
    companyContext,
    projectProfile,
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

  onStageChange("capability_materialization");
  await packageCapture.current?.assertCurrentPath();
  const packageSkillRoots = cwd
    ? await packageSkillMaterializationRoots(effective, db, run.projectId)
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
      ? await db
          .select({
            read: agentProjectLinks.canReadBrain,
            write: agentProjectLinks.canWriteBrain,
          })
          .from(agentProjectLinks)
          .where(
            and(
              eq(agentProjectLinks.projectId, project.id),
              eq(agentProjectLinks.agentId, agent.id),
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
    ? `${formatMemoryAuthoringContext(await retainRunMemoryAuthoring(db, runId))}\n\n${promptWithSkills}`
    : promptWithSkills;

  if (packageCapture.current) {
    await packageCapture.current.release();
    packageCapture.current = null;
  }

  return {
    prompt,
    ambientSnapshotId: ambient?.snapshotId ?? null,
    profileMcpServers,
    hooksConfig,
    packageSkillHome,
    projectProfile,
  };
}

async function buildAgentFacadeMcpServers(args: {
  run: SessionDriverRun;
  runId: string;
  effective: EffectiveAgentDefinition;
  snapshot: RunnerSnapshot;
  assignmentId: string;
  addressedWorkspace: { id: string } | undefined;
  companyContext: CompanyAgentSessionContext | null;
  secret: string;
  queryDb: ExecutionDb;
}): Promise<AgentMcpServer[]> {
  const {
    run,
    runId,
    effective,
    snapshot,
    assignmentId,
    addressedWorkspace,
    companyContext,
    secret,
    queryDb,
  } = args;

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
      (await readMediaQuestionVersion(queryDb, assignmentId, snapshot, {
        domain: mediaOwner,
      }))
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
  run: SessionDriverRun;
  runId: string;
  assignmentId: string | null;
  specialistPlacementId: string | undefined;
  agent: Agent;
  project: Project | undefined;
  effective: EffectiveAgentDefinition;
  snapshot: RunnerSnapshot;
  workspace: "none" | "repo_read" | "worktree";
  cwd: string | null;
  addressedWorkspace: { id: string } | undefined;
  companyContext: CompanyAgentSessionContext | null;
  draftPayload: ConsensusDraftPayload | null;
  overridePrompt: string | undefined;
  projectEventSource: ProjectEventSource | null;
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
    run,
    runId,
    assignmentId,
    specialistPlacementId,
    agent,
    project,
    effective,
    snapshot,
    workspace,
    cwd,
    addressedWorkspace,
    companyContext,
    draftPayload,
    overridePrompt,
    projectEventSource,
    integrityBaseline,
    preparation,
    assembled,
    dispatchState,
    opts,
  } = args;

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
      addressedWorkspace,
      companyContext,
      secret,
      queryDb,
    });
  const projectFacade =
    companyContext || !effective.parsed.platformMcp
      ? []
      : await appendFacade(
          (
            await issueAgentRunToken({
              agentId: agent.id,
              projectId: project!.id,
              runId,
              db,
            })
          ).secret,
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
    (run.agentKind === "operational" || run.taskLaunchIntentId) &&
    integrityBaseline
  ) {
    const next = await captureOperationalGeneration(
      db,
      cwd,
      integrityBaseline,
      await agentMaterializationWitnessPathsForRun(cwd, runId),
    );

    await preparation?.publishGeneration(next, integrityBaseline.generation);
  }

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
      mcpServers: [...assembled.profileMcpServers, ...projectFacade],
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

    dispatchState.operationalSpawnStage = "prompt_dispatch";
    await dispatchStoredAgentTurn(
      db,
      execution,
      ownedTurn,
      session.sessionId,
      opts.signal,
      specialistPlacementId,
      hosts.transport,
      opts.yieldOnPendingIntegrity,
    );
  });
}

async function handleDispatchFailure(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  run: SessionDriverRun;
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
    run,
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

  if (dispatchState.handedOff)
    await releaseAgentPreparationAfterFailure(preparation, originalError, {
      ...preparationContext,
      stage: dispatchState.operationalSpawnStage,
    });
  if (continuation && !dispatchState.handedOff) throw originalError;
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
            causeReason:
              isMaisterError(err) && typeof err.details?.reason === "string"
                ? err.details.reason
                : "operational_preparation_failed",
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
  run: SessionDriverRun;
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
    run,
    runId,
    assignmentId,
    preparation,
    preparationContext,
    continuation,
    dispatchState,
    originalError,
  } = args;
  const error = dispatchState.packageCapture.current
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
            causeReason:
              isMaisterError(error) && typeof error.details?.reason === "string"
                ? error.details.reason
                : "operational_preparation_failed",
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
  const domain = await resolveDispatchDomainContext({
    db,
    hosts,
    run: fenceStage.run,
    runId,
    assignmentId,
    agentTurn: fenceStage.agentTurn,
    overridePrompt,
  });

  if (!domain) return;

  const dispatchState: DispatchMutableState = {
    run: fenceStage.run,
    effective: domain.effective,
    agentTurn: fenceStage.agentTurn,
    handedOff: false,
    preparationCommit: null,
    operationalSpawnStage: "workspace_acquisition",
    packageCapture: { current: null },
  };
  let preparation: AgentPreparationOwner | null = null;
  let continuation: Awaited<ReturnType<typeof claimAgentContinuation>> = null;
  let preparationWorkspace: SessionPreparationWorkspace | null = null;
  let preparationContext: OperationalProbeContext = {
    runId,
    ...(assignmentId ? { assignmentId } : {}),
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
      agentId: domain!.agent.id,
      assignmentId,
      project: domain!.project,
      effective: dispatchState.effective,
      workspace: domain!.workspace,
      addressedWorkspace: domain!.addressedWorkspace,
      companyWorkspace: domain!.companyWorkspace,
      retryRecipe: domain!.retryRecipe,
      preparation,
      preparationWorkspace,
      preparationCommit: dispatchState.preparationCommit,
    });

    if (prepResult.finalized) return;
    dispatchState.preparationCommit = prepResult.preparationCommit;

    try {
      dispatchState.operationalSpawnStage = "baseline";
      const integrityBaseline = await prepareOperationalBaselineAndReadOnly({
        db,
        run: dispatchState.run,
        runId,
        agentId: domain!.agent.id,
        cwd: prepResult.cwd,
        project: domain!.project,
        snapshot: prepResult.snapshot,
        workspace: domain!.workspace,
        companyContext: domain!.companyContext,
        companyWorkspace: domain!.companyWorkspace,
        preparation,
        preparationWorkspace,
        preparationCommit: dispatchState.preparationCommit,
        preparationContext,
        existingBaseline: asLocalOperationalBaseline(
          dispatchState.run.operationalIntegrityBaseline,
        ),
      });

      const assembled = await assemblePromptAndCapabilities({
        db,
        run: dispatchState.run,
        runId,
        assignmentId,
        agent: domain!.agent,
        project: domain!.project,
        effective: dispatchState.effective,
        snapshot: prepResult.snapshot,
        workspace: domain!.workspace,
        cwd: prepResult.cwd,
        companyContext: domain!.companyContext,
        companyWorkspace: domain!.companyWorkspace,
        draftPayload: domain!.draftPayload,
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
        run: dispatchState.run,
        runId,
        assignmentId,
        specialistPlacementId,
        agent: domain!.agent,
        project: domain!.project,
        effective: dispatchState.effective,
        snapshot: prepResult.snapshot,
        workspace: domain!.workspace,
        cwd: prepResult.cwd,
        addressedWorkspace: domain!.addressedWorkspace,
        companyContext: domain!.companyContext,
        draftPayload: domain!.draftPayload,
        overridePrompt,
        projectEventSource: domain!.projectEventSource,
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
        run: dispatchState.run,
        runId,
        assignmentId,
        addressedWorkspace: domain!.addressedWorkspace,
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
      !domain.addressedWorkspace &&
      (dispatchState.run.agentKind === "operational" ||
        dispatchState.run.taskLaunchIntentId) &&
      assignmentId
    ) {
      const [assignment] = await db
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
      dispatchState.preparationCommit = preparation.operation.resolvedCommit;
      preparationContext = {
        ...preparationContext,
        assignmentEpoch: preparation.operation.assignmentEpoch,
        preparationId: preparation.operation.id,
      };
    }
    dispatchState.operationalSpawnStage = "checkout";
    await (preparation
      ? preparation.runEffect(prepareAndDispatch)
      : prepareAndDispatch());
  } catch (originalError) {
    await handlePreparationLeaseError({
      db,
      run: dispatchState.run,
      runId,
      assignmentId,
      preparation,
      preparationContext,
      continuation,
      dispatchState,
      originalError,
    });
  } finally {
    await dispatchState.packageCapture.current?.release();
    await preparation?.release();
  }
}
