import "server-only";

import type { CapabilityAgent } from "@/lib/config.schema";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type {
  ScratchLaunchInput,
  ScratchUploadedFileInput,
} from "@/lib/scratch-runs/types";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";

import { issueScratchKnowledgeFacade } from "./knowledge-credential";
import { scratchQuestionFacade } from "./question-facade";
import { assembleScratchAmbientContext } from "./ambient-service";
import { publishScratchBranchHistory } from "./branch-publish";
import {
  markScratchCrashed,
  markScratchPromptRetryable,
  noteScratchAdmissionYield,
} from "./crash-and-retry";
import {
  loadProject,
  releaseLocalLaunchPreCreate,
  resolveScratchBranch,
  resolveScratchRunner,
  SCRATCH_LAUNCH_REQUEST_LOCK_SEED,
  scratchPlacementRefusals,
  validateLinkedTask,
} from "./project-launch-helpers";
import {
  buildScratchLaunchResponse,
  downgradeNotes,
  launchResponse,
  log,
  QUEUED_DISPATCH_LOCK_SEED,
  scratchPolicy,
  storedAttachmentValues,
  type ScratchRunResponse,
} from "./service-types";

import {
  loadAddressedRunnerCatalog,
  loadRunnerCatalog,
} from "@/lib/acp-runners/catalog";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { defaultRunSessionValues } from "@/lib/acp-runners/resolve";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { requireProjectAction, requireProjectActionForUser } from "@/lib/authz";
import { resolveLaunchBrainContext } from "@/lib/brain/ambient-config";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { materializeAdapterCapabilityHome } from "@/lib/capabilities/adapter-home";
import {
  materializeCapabilityProfile,
  prepareAddressedCapabilityProfile,
} from "@/lib/capabilities/materialize";
import { resolveCapabilityProfile } from "@/lib/capabilities/resolver";
import { loadScratchCapabilityCatalog } from "@/lib/capabilities/scratch-catalog";
import { getDb } from "@/lib/db/client";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  capabilityImports,
  platformAcpRunners,
  runs,
  runSessions,
  scratchAttachments,
  scratchCapabilityProfiles,
  scratchRuns,
  scratchTurnInputCaptures,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  createExecutionHosts,
  localHost,
  mintPlacement,
  publishCapabilityBundle,
} from "@/lib/execution-host";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import { runEventWakeBus } from "@/lib/execution-host/events/run-wake";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import { isHostPressureFailure } from "@/lib/execution-host/host-pressure";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import {
  assertDirectHostScratchAdmission,
  assertInteractiveProjectPlacement,
  prepareInteractiveProjectPlacement,
  selectInteractiveProjectHost,
} from "@/lib/execution-host/project-placement";
import {
  assertPinnedHostInProjectScope,
  assertProjectExecutionHost,
} from "@/lib/execution-host/project-preference";
import { hostForSelection } from "@/lib/execution-host/resolver";
import { configuredSelectedExecutionEndpoint } from "@/lib/execution-host/selected-endpoint";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import {
  observeSelectedWorkspaceRevision,
  reserveHostWorkspace,
  usesHostWorkspacePreparation,
} from "@/lib/execution-host/workspace-preparation";
import { worktreesRoot } from "@/lib/instance-config";
import { gateAndOverlayMcpServers } from "@/lib/mcp/materialization-gate";
import { readProductArtifactTarget } from "@/lib/product-workspace/artifact-target";
import { productScratchFacade } from "@/lib/product-workspace/scratch-publication-capability";
import { productScratchPrompt } from "@/lib/product-workspace/scratch-source";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { eligibleProjectImport } from "@/lib/project-dependencies/eligible-imports";
import { requireLocalProjectPath } from "@/lib/project-source";
import {
  launchProgress,
  type LaunchProgressEvent,
} from "@/lib/runs/launch-progress";
import {
  assertScratchCapacityAvailable,
  assertScratchCapacityAvailableInTransaction,
} from "@/lib/scheduler";
import {
  metadataAttachmentRow,
  scratchPromptContentBlocks,
  validateScratchAttachments,
} from "@/lib/scratch-runs/attachments";
import { assertScratchBranchAdmission } from "@/lib/scratch-runs/branch-authorization";
import {
  assertScratchBranchFiles,
  loadScratchBranchHistory,
  materializeScratchBranchContext,
  persistScratchBranchHistory,
  type ScratchCheckpointBranch,
} from "@/lib/scratch-runs/branch-history";
import {
  computeScratchTurnManifestDigest,
  normalizeScratchTurnInputs,
} from "@/lib/scratch-runs/canonical-input";
import {
  applyScratchCheckpointTree,
  resolveScratchCheckpointParent,
} from "@/lib/scratch-runs/checkpoint-worktree";
import {
  assertScratchCreateContinuation,
  completeOwnedScratchCreate,
  ScratchCreateHandoffPending,
} from "@/lib/scratch-runs/create-continuation";
import { sendScratchPromptAndProjectEvents } from "@/lib/scratch-runs/events";
import { publishScratchTurnInputCaptureById } from "@/lib/scratch-runs/input-publication";
import {
  decoratePromptForPlanMode,
  scratchNameFallback,
  scratchStepId,
} from "@/lib/scratch-runs/launch";
import {
  buildScratchPreCreateIntent,
  computeScratchSetupDigest,
  persistScratchTurnInputCaptureInTx,
  prepareHostOwnedScratchSetup,
  SCRATCH_PRE_CREATE_DEADLINE_MS,
  SCRATCH_PRE_CREATE_LEASE_MS,
} from "@/lib/scratch-runs/launch-commit";
import {
  findScratchLaunchReplay,
  scratchLaunchIdentity,
} from "@/lib/scratch-runs/launch-replay";
import {
  appendScratchMessage,
  userScratchMessageDraft,
} from "@/lib/scratch-runs/messages";
import {
  claimLocalScratchCreate,
  prepareOwnedScratchCreate,
} from "@/lib/scratch-runs/owned-create-dispatch";
import { resolveScratchEffectivePlacement } from "@/lib/scratch-runs/placement";
import {
  assertAddressedScratchBaseVisible,
  PRIVATE_SCRATCH_BRANCH_PREFIX,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import {
  assembleScratchTurnPrompt,
  resolveScratchWorkspaceSkillsPrompt,
} from "@/lib/scratch-runs/prompt-assembly";
import {
  isYieldedScratchTurn,
  ScratchPromptContinuationPending,
} from "@/lib/scratch-runs/prompt-owner";
import { runStatusForDialogStatus } from "@/lib/scratch-runs/state";
import { readScratchDialogStatus } from "@/lib/scratch-runs/turn-completion";
import { unavailableScratchRun } from "@/lib/scratch-runs/visibility";
import { requireScratchFileSupport } from "@/lib/scratch-runs/workspace-files";
import {
  addWorktree,
  branchExists,
  removeBranch,
  removeWorktree,
} from "@/lib/worktree";

type StagedLaunchArgs = {
  onAllocation?: (tx: ExecutionDb, runId: string) => Promise<void>;
  body: ScratchLaunchInput;
  uploadedFiles?: readonly ScratchUploadedFileInput[];
  checkpointBranch?: ScratchCheckpointBranch;
  userId: string;
};

type StagedLaunchOpts = {
  signal?: AbortSignal;
  executionHosts?: ExecutionHosts;
};

async function replayScratchLaunch(
  tx: ExecutionDb,
  projectId: string,
  userId: string,
  identity: ReturnType<typeof scratchLaunchIdentity>,
): Promise<ScratchRunResponse | null> {
  const match = await findScratchLaunchReplay(tx, projectId, userId, identity);

  if (!match) return null;
  const { receipt, keyKind, matchKind } = match;

  log.debug(
    {
      runId: receipt.runId,
      projectId,
      actorId: userId,
      visibility: receipt.visibility,
      keyKind,
      legacyReceipt: matchKind === "legacy_match",
    },
    "scratch launch replay",
  );

  return launchResponse({
    ...receipt,
    projectId,
    branchName: receipt.branch ?? receipt.baseBranch,
    visibility: receipt.visibility as ScratchVisibility,
  });
}

async function resolveLaunchPlacement(args: {
  db: ExecutionDb;
  project: Awaited<ReturnType<typeof loadProject>>;
  body: ScratchLaunchInput;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  hosts: ExecutionHosts;
}) {
  const { db, project, body, uploadedFiles, hosts } = args;
  const effectivePlacement = await resolveScratchEffectivePlacement(
    db,
    project,
    body.placement,
  );
  const { policy: placementPolicy, pinnedLocalHostId } = effectivePlacement;
  const { executor, resolution: runnerResolution } = await resolveScratchRunner(
    db,
    body,
    project,
    await (effectivePlacement.addressed
      ? loadAddressedRunnerCatalog(db)
      : loadRunnerCatalog(db)),
  );
  const [selectedRunnerRow] = await db
    .select()
    .from(platformAcpRunners)
    .where(eq(platformAcpRunners.id, runnerResolution.runnerId))
    .limit(1);
  const expectedRunnerRevisions: Readonly<Record<string, string>> | undefined =
    selectedRunnerRow
      ? { [selectedRunnerRow.id]: projectRunnerRevision(selectedRunnerRow) }
      : undefined;

  const maxUploadBytes =
    uploadedFiles.length > 0
      ? Math.max(...uploadedFiles.map((file) => file.bytes.byteLength))
      : undefined;
  const hasFilePathAttachment = body.attachments.some(
    (attachment) => attachment.kind === "file_path",
  );
  const workspaceDemand = {
    readOnlyCheckout: false as const,
    ...(maxUploadBytes !== undefined ? { maxUploadBytes } : {}),
    ...(hasFilePathAttachment ? { requireWorkspaceFileRef: true } : {}),
  };
  const runnerIds = [runnerResolution.runnerId];
  let candidate = placementPolicy
    ? await prepareInteractiveProjectPlacement(
        db,
        project,
        runnerIds,
        placementPolicy,
        workspaceDemand,
      )
    : null;
  const selectedHostId =
    candidate?.hostId ?? pinnedLocalHostId ?? project.defaultExecutionHostId;
  let placementHost = selectedHostId
    ? await hostForSelection(db, selectedHostId, { transport: hosts.transport })
    : await localHost({
        db,
        transport: hosts.transport,
        force: configuredSelectedExecutionEndpoint() !== null,
      }).catch((err: unknown) => {
        if (
          isMaisterError(err) &&
          err.details?.reason === "workspace_protocol_unsupported"
        ) {
          throw new MaisterError(
            "PRECONDITION",
            "The selected execution host does not support workspace preparation",
            {
              cause: err,
              details: { reason: "workspace_protocol_unsupported" },
            },
          );
        }
        throw err;
      });

  if (!candidate) assertProjectExecutionHost(project, placementHost);
  const hostPreparesWorkspace = usesHostWorkspacePreparation(placementHost);

  if (hostPreparesWorkspace && !candidate) {
    await assertDirectHostScratchAdmission(
      db,
      project,
      placementHost.id,
      runnerIds,
      workspaceDemand,
      expectedRunnerRevisions,
    );
  }

  return {
    placementPolicy,
    pinnedLocalHostId,
    executor,
    runnerResolution,
    runnerIds,
    expectedRunnerRevisions,
    workspaceDemand,
    hasFilePathAttachment,
    candidate,
    placementHost,
    hostPreparesWorkspace,
  };
}

async function buildScratchLaunchDraft(args: {
  db: ExecutionDb;
  launchArgs: StagedLaunchArgs;
  project: Awaited<ReturnType<typeof loadProject>>;
  localRepoPath: () => string;
  effectiveVisibility: ScratchVisibility;
  branchSource: ScratchCheckpointBranch | undefined;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  productSource: Awaited<ReturnType<typeof readProductArtifactTarget>> | null;
  hosts: ExecutionHosts;
  placementInfo: Awaited<ReturnType<typeof resolveLaunchPlacement>>;
}) {
  const {
    db,
    launchArgs,
    project,
    localRepoPath,
    effectiveVisibility,
    branchSource,
    uploadedFiles,
    productSource,
    hosts,
    placementInfo,
  } = args;
  const { catalog, mcpBindings } = await loadScratchCapabilityCatalog(
    project.id,
    db,
  );
  const policy = scratchPolicy(launchArgs.body);
  const broadSkillIds = catalog
    .filter((record) => record.kind === "skill")
    .map((record) => record.capabilityRefId);
  const profile = resolveCapabilityProfile({
    projectId: project.id,
    executorAgent: placementInfo.executor.agent,
    mcpBindings,
    selectedMcpIds: launchArgs.body.capabilities?.mcpIds,
    selectedSkillIds: broadSkillIds,
    selectedRuleIds: launchArgs.body.capabilities?.ruleIds,
    selectedAgentDefinitionIds:
      launchArgs.body.capabilities?.agentDefinitionIds,
    selectedRestrictionIds: launchArgs.body.capabilities?.restrictionIds,
    planMode: policy.planMode,
    workMode: policy.workMode,
    reasoningEffort: policy.reasoningEffort,
    catalog,
  });
  const rawPrompt = branchSource
    ? launchArgs.body.prompt
    : launchArgs.body.prompt.trim();
  const hasInitialPrompt =
    rawPrompt.length > 0 || Boolean(branchSource?.attachmentIds.length);

  if (uploadedFiles.length > 0 && !hasInitialPrompt) {
    throw new MaisterError(
      "CONFIG",
      "An initial prompt is required when attaching files at launch",
      { details: { reason: "validation_error" } },
    );
  }
  if (branchSource && placementInfo.hostPreparesWorkspace)
    throw new MaisterError(
      "PRECONDITION",
      "This supervisor cannot start a checkpoint branch",
      { details: { reason: "scratch_checkpoint_unavailable" } },
    );
  await assertScratchCapacityAvailable({ db });
  const branchAdmission = branchSource && {
    projectId: project.id,
    sourceRunId: branchSource.sourceRunId,
    userId: launchArgs.userId,
  };

  if (branchAdmission)
    await db.transaction((tx) =>
      assertScratchBranchAdmission(tx, branchAdmission),
    );
  const checkpoint = branchSource
    ? await loadScratchBranchHistory(db, branchSource, project.id)
    : null;
  const runId = randomUUID();
  const branch = checkpoint
    ? `${PRIVATE_SCRATCH_BRANCH_PREFIX}${runId}`
    : resolveScratchBranch({
        body: launchArgs.body,
        project,
        runId,
        visibility: effectiveVisibility,
      });
  const sourceViewerUserId =
    effectiveVisibility === "private" ? launchArgs.userId : null;
  const observeBase = async (host: typeof placementInfo.placementHost) => {
    const authorizedBranch = await assertAddressedScratchBaseVisible({
      db,
      projectId: project.id,
      baseBranch: launchArgs.body.baseBranch,
      viewerUserId: sourceViewerUserId,
    });

    return observeSelectedWorkspaceRevision(
      project.id,
      authorizedBranch,
      transportForExecutionHost(host, hosts.transport),
    );
  };
  const baseCommit = checkpoint
    ? await resolveScratchCheckpointParent(localRepoPath(), checkpoint.commit)
    : placementInfo.hostPreparesWorkspace
      ? await observeBase(placementInfo.placementHost)
      : await resolveVisibleProjectBase(
          {
            db,
            projectId: project.id,
            repoPath: localRepoPath(),
            viewerUserId: sourceViewerUserId,
          },
          launchArgs.body.baseBranch,
        );

  if (
    !placementInfo.hostPreparesWorkspace &&
    (await branchExists({ projectRepoPath: localRepoPath(), branch }))
  ) {
    throw new MaisterError(
      "PRECONDITION",
      `scratch branch already exists: ${branch}`,
    );
  }

  const worktreePath = path.join(worktreesRoot(), project.slug, runId);

  if (productSource && !hasInitialPrompt)
    throw new MaisterError(
      "CONFIG",
      "Describe what to change in the pinned preview",
    );
  if (productSource && placementInfo.hostPreparesWorkspace)
    throw new MaisterError(
      "PRECONDITION",
      "The selected supervisor cannot start a conversation from a pinned preview",
      { details: { reason: "workspace_protocol_unsupported" } },
    );

  const prompt = hasInitialPrompt
    ? decoratePromptForPlanMode({
        planMode: policy.planMode,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        prompt: rawPrompt,
      })
    : "";
  const now = new Date();
  const name =
    launchArgs.body.name?.trim() || scratchNameFallback(launchArgs.body.prompt);
  const messageId = hasInitialPrompt ? randomUUID() : null;
  const initialMessage = hasInitialPrompt
    ? userScratchMessageDraft({ content: rawPrompt })
    : null;
  const useRelativeFiles =
    placementInfo.hostPreparesWorkspace ||
    (hasInitialPrompt &&
      placementInfo.hasFilePathAttachment &&
      launchArgs.body.attachments.every(
        (attachment) =>
          attachment.kind !== "file_path" || !path.isAbsolute(attachment.value),
      ) &&
      evaluateHostCapability(placementInfo.placementHost, null, {
        kind: "data_plane_media",
        requireWorkspaceFileRef: true,
      }).allowed);
  const validatedAttachments = validateScratchAttachments(
    launchArgs.body.attachments,
    {
      projectRepoPath: placementInfo.hostPreparesWorkspace
        ? null
        : localRepoPath(),
      worktreePath: placementInfo.hostPreparesWorkspace ? null : worktreePath,
    },
    { allowWorkspaceFileRef: useRelativeFiles },
  );

  if (useRelativeFiles)
    await requireScratchFileSupport(
      db,
      placementInfo.placementHost.id,
      validatedAttachments,
    );
  const canonicalTurnItems = normalizeScratchTurnInputs({
    attachments: validatedAttachments,
    uploadedFiles,
  });
  const turnInputManifestDigest =
    canonicalTurnItems.length > 0
      ? computeScratchTurnManifestDigest(canonicalTurnItems)
      : null;
  const localLeaseToken =
    !placementInfo.hostPreparesWorkspace && uploadedFiles.length > 0
      ? randomUUID()
      : null;
  const hostOwnedSetup = placementInfo.hostPreparesWorkspace
    ? await prepareHostOwnedScratchSetup(db, {
        projectId: project.id,
        runId,
        executor: {
          agent: placementInfo.executor.agent,
          model: placementInfo.executor.model,
          executorRefId: placementInfo.executor.executorRefId,
        },
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        profile,
      })
    : null;
  const defaultSession = defaultRunSessionValues(
    runId,
    placementInfo.runnerResolution,
  );
  const launchSource = {
    branchSourceRunId: branchSource?.sourceRunId ?? null,
    branchSourceMessageId: branchSource?.sourceMessageId ?? null,
    productSource: productSource
      ? {
          runId: productSource.revision.runId,
          revisionId: productSource.revision.id,
          digest: productSource.revision.contentDigest,
          targetId: productSource.target.id,
          targetLabel: productSource.target.label,
        }
      : null,
  };
  const intentInput = {
    runId,
    projectId: project.id,
    createdByUserId: launchArgs.userId,
    hasInitialPrompt,
    messageId,
    rawPrompt,
    prompt,
    policy,
    runnerId: placementInfo.runnerResolution.runnerId,
    runnerSnapshot: defaultSession.runnerSnapshot,
    baseCommit,
    profileDigest: profile.profileDigest,
    ...(turnInputManifestDigest !== null ? { turnInputManifestDigest } : {}),
  };
  const preCreateIntent = hostOwnedSetup
    ? buildScratchPreCreateIntent({ ...intentInput, setup: hostOwnedSetup })
    : null;

  return {
    policy,
    profile,
    rawPrompt,
    hasInitialPrompt,
    branchAdmission,
    checkpoint,
    runId,
    branch,
    sourceViewerUserId,
    observeBase,
    baseCommit,
    worktreePath,
    prompt,
    now,
    name,
    messageId,
    initialMessage,
    useRelativeFiles,
    validatedAttachments,
    canonicalTurnItems,
    localLeaseToken,
    hostOwnedSetup,
    defaultSession,
    launchSource,
    intentInput,
    preCreateIntent,
  };
}

async function preflightScratchLaunch(
  db: ExecutionDb,
  args: StagedLaunchArgs,
  opts: StagedLaunchOpts,
) {
  const project = await loadProject(db, args.body.projectId);
  const localRepoPath = () =>
    requireLocalProjectPath(project.repoPath, "scratch-runs/service");

  if (args.checkpointBranch || args.onAllocation)
    await requireProjectActionForUser(args.userId, project.id, "launchRun");
  else await requireProjectAction(project.id, "launchRun");

  if (args.body.visibility === "private" && args.body.linkedTaskId) {
    log.warn(
      {
        projectId: project.id,
        userId: args.userId,
        code: "PRECONDITION",
        reason: "linked_task_requires_project_visibility",
        linkedTaskId: args.body.linkedTaskId,
      },
      "scratch_run.launch.rejected",
    );
    throw new MaisterError(
      "PRECONDITION",
      "Scratch runs linked to a task must use project visibility",
      { details: { reason: "linked_task_requires_project_visibility" } },
    );
  }

  const effectiveVisibility: ScratchVisibility =
    args.body.visibility ?? (args.body.linkedTaskId ? "project" : "private");
  const branchSource = args.checkpointBranch;
  const uploadedFiles = args.uploadedFiles ?? [];
  const identity = scratchLaunchIdentity(
    args.body,
    effectiveVisibility,
    uploadedFiles,
    branchSource,
  );
  const replay = (tx: ExecutionDb) =>
    replayScratchLaunch(tx, project.id, args.userId, identity);

  const retained = await replay(db);

  if (retained) return { kind: "replayed" as const, response: retained };

  const productSource = args.body.productSource
    ? await readProductArtifactTarget({
        ...args.body.productSource,
        actorId: args.userId,
        projectId: project.id,
      })
    : null;
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const placementInfo = await resolveLaunchPlacement({
    db,
    project,
    body: args.body,
    uploadedFiles,
    hosts,
  });

  await validateLinkedTask(db, args.body.linkedTaskId, project.id);

  const draft = await buildScratchLaunchDraft({
    db,
    launchArgs: args,
    project,
    localRepoPath,
    effectiveVisibility,
    branchSource,
    uploadedFiles,
    productSource,
    hosts,
    placementInfo,
  });

  return {
    kind: "ready" as const,
    db,
    args,
    opts,
    project,
    localRepoPath,
    effectiveVisibility,
    branchSource,
    uploadedFiles,
    identity,
    replay,
    productSource,
    hosts,
    ...placementInfo,
    ...draft,
  };
}

type ReadyPreflight = Extract<
  Awaited<ReturnType<typeof preflightScratchLaunch>>,
  { kind: "ready" }
>;

type LaunchPersistState = {
  placementHost: ReadyPreflight["placementHost"];
  candidate: ReadyPreflight["candidate"];
  preCreateIntent: ReadyPreflight["preCreateIntent"];
  resolvedBrainContext: boolean;
  launchCaptureId: string | null;
};

async function insertScratchRunRecordsInTx(args: {
  tx: ExecutionDb;
  ctx: ReadyPreflight;
  state: LaunchPersistState;
  localMaterialization: Pick<
    typeof scratchCapabilityProfiles.$inferInsert,
    "materializedPath" | "adapterLaunch"
  > | null;
}): Promise<string> {
  const { tx, ctx, state, localMaterialization } = args;
  const {
    args: launchArgs,
    opts,
    project,
    localRepoPath,
    effectiveVisibility,
    branchSource,
    uploadedFiles,
    identity: { launchKey, launchRequestId, launchDigest, launchRequestDigest },
    productSource,
    runnerResolution,
    policy,
    profile,
    rawPrompt,
    hasInitialPrompt,
    checkpoint,
    runId,
    branch,
    baseCommit,
    worktreePath,
    now,
    name,
    messageId,
    initialMessage,
    validatedAttachments,
    canonicalTurnItems,
    localLeaseToken,
    hostOwnedSetup,
    defaultSession,
    launchSource,
  } = ctx;

  state.resolvedBrainContext = await resolveLaunchBrainContext(tx, {
    projectId: project.id,
  });

  const localHasPendingUploads =
    Boolean(localMaterialization) && uploadedFiles.length > 0;
  const initialPreCreateStage = !localMaterialization
    ? "pending_workspace"
    : localHasPendingUploads
      ? "pending_inputs"
      : null;

  await tx.insert(runs).values({
    id: runId,
    runKind: "scratch",
    executionDataPlaneMode: executionDataPlaneModeForHost(state.placementHost),
    taskId: null,
    projectId: project.id,
    brainContext: state.resolvedBrainContext,
    flowId: null,
    status: localMaterialization ? "Running" : "Pending",
    currentStepId: scratchStepId(),
    flowVersion: "scratch",
    flowRevision: "manual",
    flowRevisionId: null,
    createdByUserId: launchArgs.userId,
    startedAt: now,
    resumeStartedAt: localMaterialization ? now : null,
  });
  await tx.insert(runSessions).values({
    id: randomUUID(),
    ...defaultSession,
    capabilityAgent: defaultSession.capabilityAgent as CapabilityAgent,
  });
  await tx.insert(scratchRuns).values({
    runId,
    lessonSourcesFromLaunch: true,
    projectId: project.id,
    name,
    initialPrompt: launchArgs.body.prompt,
    launchKey: launchKey ?? null,
    launchDigest,
    launchRequestId: launchRequestId ?? null,
    launchRequestDigest,
    preCreateStage: initialPreCreateStage,
    preCreateNextAttemptAt: initialPreCreateStage ? now : null,
    preCreateDeadlineAt: initialPreCreateStage
      ? new Date(now.getTime() + SCRATCH_PRE_CREATE_DEADLINE_MS)
      : null,
    preCreateLeaseToken: localLeaseToken,
    preCreateLeaseExpiresAt: localLeaseToken
      ? sql`clock_timestamp() + ${SCRATCH_PRE_CREATE_LEASE_MS} * interval '1 millisecond'`
      : null,
    preCreateIntent: state.preCreateIntent,
    ...launchSource,
    workMode: policy.workMode,
    reasoningEffort: policy.reasoningEffort,
    planMode: policy.planMode,
    linkedTaskId: launchArgs.body.linkedTaskId ?? null,
    linkedIssueUrl: launchArgs.body.linkedIssueUrl ?? null,
    baseBranch: launchArgs.body.baseBranch,
    baseCommit,
    targetBranch: launchArgs.body.baseBranch,
    dialogStatus: "Starting",
    createdByUserId: launchArgs.userId,
    visibility: effectiveVisibility,
    lastUserMessageAt: hasInitialPrompt ? now : null,
    updatedAt: now,
  });
  if (productSource || branchSource)
    await authorizeRunsKnowledgeDisclosure(
      tx,
      { kind: "user", userId: launchArgs.userId },
      [runId],
    );
  const placement = await mintPlacement(tx, {
    runId,
    reason: "launch",
    host: state.placementHost,
  });

  if (state.candidate || !localMaterialization) {
    const reason = await reserveRunHostCapacity(tx, runId);

    if (reason)
      throw new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "A supervisor slot is unavailable for this scratch Run",
        { details: { reason } },
      );
  }

  let workspaceRowId: string;

  if (localMaterialization) {
    workspaceRowId = randomUUID();
    await tx.insert(workspaces).values({
      id: workspaceRowId,
      runId,
      projectId: project.id,
      branch,
      worktreePath,
      parentRepoPath: localRepoPath(),
      baseCommit,
    });
  } else {
    workspaceRowId = await reserveHostWorkspace(
      tx,
      { host: state.placementHost, assignment: placement },
      {
        projectId: project.id,
        branch,
        baseBranch: launchArgs.body.baseBranch,
        baseCommit,
        targetBranch: launchArgs.body.baseBranch,
      },
      {
        mode: "ownWorktree",
        repositoryId: project.id,
        commit: baseCommit,
        inputDigest:
          state.preCreateIntent?.workspaceInputDigest ??
          contentDigest({
            runId,
            baseCommit,
            profileDigest: profile.profileDigest,
            setupDigest: hostOwnedSetup?.setupDigest ?? null,
            prompt: rawPrompt,
            runnerId: runnerResolution.runnerId,
          }),
      },
      hostOwnedSetup?.bundleFiles ?? [],
    );
  }

  if (checkpoint)
    await persistScratchBranchHistory(tx, runId, checkpoint.history);
  if (initialMessage && messageId) {
    await appendScratchMessage(tx, {
      id: messageId,
      senderUserId: launchArgs.userId,
      runId,
      role: "user",
      content: initialMessage.content,
    });
  }
  const persistedCapture = await persistScratchTurnInputCaptureInTx(tx, {
    runId,
    messageId,
    turnScopeKey: "launch",
    actorUserId: launchArgs.userId,
    executionAssignmentId: placement.id,
    assignmentEpoch: placement.epoch,
    workspaceId: workspaceRowId,
    workspaceGeneration: localMaterialization ? null : 1,
    items: canonicalTurnItems,
    now,
  });

  state.launchCaptureId = persistedCapture.captureId;

  const metadataAttachments = validatedAttachments.map(metadataAttachmentRow);
  const storedAttachments = storedAttachmentValues({
    metadataAttachments,
    uploadedAttachments: [],
    runId,
    messageId,
    ordinalOffset: 0,
  });

  if (storedAttachments.length > 0) {
    await tx.insert(scratchAttachments).values(storedAttachments);
  }
  await tx.insert(scratchCapabilityProfiles).values({
    id: randomUUID(),
    runId,
    profileDigest: profile.profileDigest,
    materializedPath: localMaterialization?.materializedPath ?? null,
    selectedMcpIds: profile.selectedMcpIds,
    selectedSkillIds: profile.selectedSkillIds,
    selectedRuleIds: profile.selectedRuleIds,
    restrictions: {
      selectedRestrictionIds: profile.selectedRestrictionIds,
      selectedAgentDefinitionIds: profile.selectedAgentDefinitionIds,
    },
    adapterLaunch: localMaterialization?.adapterLaunch ?? {},
    downgradeNotes: downgradeNotes(profile),
  });

  opts.signal?.throwIfAborted();

  return placement.id;
}

async function persistScratchRunTx(
  ctx: ReadyPreflight,
  state: LaunchPersistState,
  localMaterialization: Pick<
    typeof scratchCapabilityProfiles.$inferInsert,
    "materializedPath" | "adapterLaunch"
  > | null,
): Promise<string | ScratchRunResponse> {
  const {
    db,
    args,
    opts,
    project,
    identity: { launchKey, launchRequestId },
    replay,
    productSource,
    placementPolicy,
    pinnedLocalHostId,
    runnerIds,
    expectedRunnerRevisions,
    workspaceDemand,
    branchAdmission,
    runId,
    sourceViewerUserId,
  } = ctx;

  return db.transaction(async (tx) => {
    if (launchKey) {
      const key = JSON.stringify([
        project.id,
        args.userId,
        launchKey.toLowerCase(),
      ]);

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${QUEUED_DISPATCH_LOCK_SEED}))`,
      );
      const existing = await replay(tx);

      if (existing) return existing;
    } else if (launchRequestId) {
      const key = JSON.stringify([
        project.id,
        args.userId,
        launchRequestId.toLowerCase(),
      ]);

      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, ${SCRATCH_LAUNCH_REQUEST_LOCK_SEED}))`,
      );
      const existing = await replay(tx);

      if (existing) return existing;
    }
    opts.signal?.throwIfAborted();
    await args.onAllocation?.(tx, runId);
    if (branchAdmission)
      await assertScratchBranchAdmission(tx, branchAdmission);
    if (productSource) {
      if (
        !(await lockProjectWriteGrant(tx, project.id, args.userId, [
          "launchRun",
          "readRepoFiles",
        ]))
      )
        throw new MaisterError(
          "UNAUTHORIZED",
          "Follow-up source access changed",
        );
    } else if (
      !(await lockProjectWriteGrant(tx, project.id, args.userId, ["launchRun"]))
    ) {
      throw new MaisterError(
        "UNAUTHORIZED",
        "Project launch authority changed",
      );
    }
    await assertScratchCapacityAvailableInTransaction(tx);
    if (!localMaterialization) {
      await assertAddressedScratchBaseVisible({
        db: tx,
        projectId: project.id,
        baseBranch: args.body.baseBranch,
        viewerUserId: sourceViewerUserId,
      });
      const pinnedHostId =
        placementPolicy?.kind === "pinned"
          ? placementPolicy.executionHostId
          : (pinnedLocalHostId ??
            (args.body.placement?.kind === "pinned"
              ? args.body.placement.executionHostId
              : null));

      if (pinnedHostId) {
        await assertPinnedHostInProjectScope(tx, project.id, pinnedHostId);
      }
      if (state.candidate && placementPolicy) {
        await assertInteractiveProjectPlacement(
          tx,
          project,
          runnerIds,
          state.candidate,
          placementPolicy,
          workspaceDemand,
        );
      } else {
        await assertDirectHostScratchAdmission(
          tx,
          project,
          state.placementHost.id,
          runnerIds,
          workspaceDemand,
          expectedRunnerRevisions,
          { lockRows: true },
        );
      }
    }

    return insertScratchRunRecordsInTx({
      tx,
      ctx,
      state,
      localMaterialization,
    });
  });
}

async function persistScratchRunWithReplayCatch(
  ctx: ReadyPreflight,
  state: LaunchPersistState,
  localMaterialization: Pick<
    typeof scratchCapabilityProfiles.$inferInsert,
    "materializedPath" | "adapterLaunch"
  > | null,
): Promise<string | ScratchRunResponse> {
  try {
    return await persistScratchRunTx(ctx, state, localMaterialization);
  } catch (err) {
    const pg = pgErrorOf(err);
    const { launchKey, launchRequestId } = ctx.identity;

    if (
      (launchKey || launchRequestId) &&
      pg?.code === "23505" &&
      (!pg.constraint ||
        pg.constraint === "scratch_runs_launch_request_id_uq" ||
        pg.constraint === "scratch_runs_launch_key_unique")
    ) {
      const existing = await ctx.replay(ctx.db);

      if (existing) return existing;
    }
    throw err;
  }
}

async function* launchAddressedScratch(
  ctx: ReadyPreflight,
  state: LaunchPersistState,
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const {
    db,
    args,
    opts,
    project,
    effectiveVisibility,
    hosts,
    placementPolicy,
    runnerIds,
    workspaceDemand,
    policy,
    runId,
    branch,
    observeBase,
    baseCommit,
    name,
  } = ctx;

  for (let attempt = 1; ; attempt++) {
    opts.signal?.throwIfAborted();
    try {
      const reservation = await persistScratchRunWithReplayCatch(
        ctx,
        state,
        null,
      );

      if (typeof reservation !== "string") return reservation;
      break;
    } catch (error) {
      if (
        placementPolicy?.kind !== "anyEligible" ||
        attempt === 3 ||
        !isMaisterError(error) ||
        error.code !== "EXECUTOR_UNAVAILABLE" ||
        !scratchPlacementRefusals.has(String(error.details?.reason))
      )
        throw error;
    }
    state.candidate = await selectInteractiveProjectHost(
      db,
      project.id,
      runnerIds,
      placementPolicy,
      workspaceDemand,
    );
    state.placementHost = await hostForSelection(db, state.candidate.hostId, {
      transport: hosts.transport,
    });
    if ((await observeBase(state.placementHost)) !== baseCommit)
      throw new MaisterError(
        "CONFLICT",
        "The other supervisor observed a different Scratch base commit",
        { details: { reason: "launch_workspace_changed" } },
      );
  }

  yield launchProgress("precondition");
  yield launchProgress("workspace_preparing", undefined, {
    runId,
    dialogUrl: `/scratch-runs/${runId}`,
  });
  runEventWakeBus.wakeProjection();

  return buildScratchLaunchResponse({
    runId,
    projectId: project.id,
    name,
    runStatus: "Pending",
    dialogStatus: "Starting",
    branchName: branch,
    baseBranch: args.body.baseBranch,
    baseCommit,
    policy,
    visibility: effectiveVisibility,
  });
}

async function startLeasedLocalScratchSession(args: {
  ctx: ReadyPreflight;
  state: LaunchPersistState;
  execution: Awaited<ReturnType<ExecutionHosts["executionFor"]>>;
  localLeaseToken: string;
  captureLeaseToken: string | null;
  setLocalCreateLeaseToken: (token: string) => void;
}) {
  const {
    ctx,
    state,
    execution: { client, admin },
    localLeaseToken,
    captureLeaseToken,
    setLocalCreateLeaseToken,
  } = args;
  const { db, hosts, runId } = ctx;

  if (!state.launchCaptureId)
    throw new MaisterError(
      "CONFLICT",
      "Local Scratch launch capture is missing",
      {
        details: { reason: "unsafe_to_retry" },
      },
    );
  const published = await publishScratchTurnInputCaptureById(
    db,
    state.launchCaptureId,
    {
      client,
      leaseToken: captureLeaseToken ?? undefined,
      foregroundLeaseToken: localLeaseToken,
    },
  ).catch(async (error: unknown) => {
    const [retained] = await db
      .update(scratchRuns)
      .set({ preCreateLeaseToken: null, preCreateLeaseExpiresAt: null })
      .where(
        and(
          eq(scratchRuns.runId, runId),
          eq(scratchRuns.preCreateLeaseToken, localLeaseToken),
          eq(scratchRuns.preCreateStage, "ready_for_create"),
          sql`EXISTS (SELECT 1 FROM ${scratchTurnInputCaptures} c
            WHERE c.id = ${state.launchCaptureId} AND c.run_id = ${runId}
            AND c.turn_scope_key = 'launch' AND c.state = 'published')`,
        ),
      )
      .returning({ runId: scratchRuns.runId });

    if (!retained) throw error;
    log.warn(
      { runId, code: isMaisterError(error) ? error.code : "CRASH" },
      "published scratch launch handed to recovery after a lost response",
    );

    return null;
  });

  if (published?.outcome !== "published") return null;

  const token = await claimLocalScratchCreate(db, runId, localLeaseToken);

  if (!token) return null;
  setLocalCreateLeaseToken(token);

  const result = await prepareOwnedScratchCreate(runId, {
    db,
    executionHosts: hosts,
    leaseToken: token,
  });

  if (result.outcome === "blocked")
    throw new MaisterError(
      "CONFLICT",
      "Accepted Scratch launch inputs are no longer available",
      { details: { reason: "unsafe_to_retry" } },
    );
  if (result.outcome !== "prepared") return null;

  return {
    client,
    admin,
    session: { sessionId: result.sessionId },
    completedCreate: result.continuation,
  };
}

async function startLocalScratchSession(args: {
  ctx: ReadyPreflight;
  state: LaunchPersistState;
  launchAssignmentId: string;
  captureLeaseToken: string | null;
  setLocalCreateLeaseToken: (token: string) => void;
  materialized: Awaited<ReturnType<typeof materializeCapabilityProfile>>;
  adapterLaunch: Awaited<
    ReturnType<typeof materializeCapabilityProfile>
  >["adapterLaunch"];
  branchContext: Awaited<
    ReturnType<typeof materializeScratchBranchContext>
  > | null;
}) {
  const {
    ctx,
    state,
    launchAssignmentId,
    captureLeaseToken,
    setLocalCreateLeaseToken,
    materialized,
    adapterLaunch,
    branchContext,
  } = args;
  const {
    db,
    args: launchArgs,
    project,
    localRepoPath,
    branchSource,
    identity: { launchKey },
    productSource,
    hosts,
    executor,
    runnerResolution,
    hasFilePathAttachment,
    profile,
    hasInitialPrompt,
    checkpoint,
    runId,
    worktreePath,
    prompt,
    rawPrompt,
    messageId,
    useRelativeFiles,
    validatedAttachments,
    localLeaseToken,
  } = ctx;

  const execution = await hosts.executionFor(runId, {
    assignmentId: launchAssignmentId,
  });

  if (localLeaseToken) {
    return startLeasedLocalScratchSession({
      ctx,
      state,
      execution,
      localLeaseToken,
      captureLeaseToken,
      setLocalCreateLeaseToken,
    });
  }

  const { client, admin } = execution;

  if (branchContext)
    await publishScratchBranchHistory({
      db,
      client,
      runId,
      branchContext,
      worktreePath,
      projectRepoPath: localRepoPath(),
    });

  const gated = await gateAndOverlayMcpServers({
    db: db as never,
    projectId: project.id,
    runId,
    supported: profile.supported,
    mcpServers: materialized.mcpServers,
    execTrust: "trusted",
    adapter: executor.agent as never,
  });

  if (gated.withheld.length > 0) {
    log.warn(
      {
        runId,
        withheld: gated.withheld.map((w) => `${w.refId}:${w.reason}`),
      },
      "scratch MCP servers withheld (trust/transport) — persisted",
    );
  }

  const capabilityBundle = await publishCapabilityBundle({
    client,
    runId,
    sourceId: "scratch-session",
    profileLogicalName: "scratch-capability-profile.json",
    profilePath: materialized.profilePath,
    instructionsLogicalName: "scratch-capability-instructions.md",
    instructionsPath: materialized.instructionsPath,
  });
  const initialAmbient =
    hasInitialPrompt && messageId
      ? await assembleScratchAmbientContext({
          db,
          runId,
          projectId: project.id,
          projectSlug: project.slug,
          brainContext: state.resolvedBrainContext,
          userId: launchArgs.userId,
          queryText: rawPrompt,
          scratchMessageId: messageId,
          scratchTurnSeq: (checkpoint?.history.length ?? 0) + 1,
          persistSnapshot: true,
        })
      : null;
  const policyPrompt = assembleScratchTurnPrompt({
    rawPrompt: prompt,
    capabilityAgent: executor.agent,
    runId,
    skillsPrompt: await resolveScratchWorkspaceSkillsPrompt(
      {
        ownershipKind: "local",
        worktreePath,
        parentRepoPath: localRepoPath(),
        removedAt: null,
      },
      runId,
    ),
  });
  const branchNotes = checkpoint
    ? validatedAttachments
        .filter(({ kind }) => kind === "text_note" || kind === "issue_url")
        .map(({ kind, label, value }) => JSON.stringify({ kind, label, value }))
    : [];
  const baseLaunchPrompt = [policyPrompt, ...branchNotes, branchContext?.prompt]
    .filter(Boolean)
    .join("\n\n");
  const launchPrompt =
    initialAmbient && initialAmbient.promptBlock.length > 0
      ? `${baseLaunchPrompt}\n\n${initialAmbient.promptBlock}`
      : baseLaunchPrompt;
  const launchBlocks = scratchPromptContentBlocks(launchPrompt, [
    ...validatedAttachments.map(metadataAttachmentRow),
  ]);
  const launchPayload = {
    stepId: scratchStepId(),
    ...productScratchPrompt(launchPrompt, launchBlocks, productSource),
  };

  const createOwner: ScratchCreateOwner = {
    variant: "scratch",
    scratchRunId: runId,
    turnId: client.assignment.id,
    promptOrdinal: 0,
  };
  const createContinuation = {
    version: 1 as const,
    kind: "initial" as const,
    sourceMessageId: messageId,
    payload: hasInitialPrompt ? launchPayload : null,
  };
  const session = await client.createOwnedSession(
    createOwner,
    async () => {
      const facade = launchKey ? await productScratchFacade(db, client) : null;
      const questions = await scratchQuestionFacade(
        db,
        client,
        runnerResolution.runnerSnapshot,
      );
      const knowledge = await issueScratchKnowledgeFacade(db, client);

      return {
        stepId: scratchStepId(),
        executor: runnerExecutorInput(runnerResolution.runnerSnapshot),
        runner: runnerSupervisorInput({
          snapshot: runnerResolution.runnerSnapshot,
        }),
        capabilityProfileObjectId: capabilityBundle.profileObjectId,
        capabilityInstructionsObjectId: capabilityBundle.instructionsObjectId,
        adapterLaunch: mergeRunnerAdapterLaunch(
          runnerResolution.runnerSnapshot,
          adapterLaunch,
        ),
        ...(!hasInitialPrompt && hasFilePathAttachment
          ? {
              validateWorkspaceFiles: validatedAttachments
                .filter((attachment) => attachment.kind === "file_path")
                .map((attachment) => {
                  const relativePath = path.relative(
                    worktreePath,
                    attachment.value,
                  );

                  return relativePath === ".." ||
                    relativePath.startsWith(`..${path.sep}`) ||
                    path.isAbsolute(relativePath)
                    ? {
                        root: "repo" as const,
                        relativePath: path
                          .relative(localRepoPath(), attachment.value)
                          .split(path.sep)
                          .join("/"),
                      }
                    : relativePath.split(path.sep).join("/");
                }),
            }
          : {}),
        mcpServers: [
          ...gated.mcpServers,
          ...(facade ? [facade] : []),
          ...(questions ? [questions] : []),
          ...(knowledge ? [knowledge] : []),
        ],
      };
    },
    {
      prepareContinuation: async () => createContinuation,
      assertCommit: async (tx) => {
        if (useRelativeFiles)
          await requireScratchFileSupport(
            tx,
            client.host.id,
            validatedAttachments,
          );
        await assertScratchCreateContinuation(
          tx,
          client,
          createOwner,
          createContinuation,
        );
        if (productSource || branchSource)
          await authorizeRunsKnowledgeDisclosure(
            tx,
            { kind: "user", userId: launchArgs.userId },
            [runId],
          );
      },
    },
  );
  const completedCreate = await completeOwnedScratchCreate(
    db,
    { client, admin },
    createOwner,
    session,
  );

  return { client, admin, session, completedCreate };
}

async function handleLocalScratchLaunchError(args: {
  ctx: ReadyPreflight;
  state: LaunchPersistState;
  err: unknown;
  initialPromptStarted: boolean;
  launchAssignmentId: string | null;
  captureLeaseToken: string | null;
  localCreateLeaseToken: string | null;
}): Promise<ScratchRunResponse> {
  const {
    ctx,
    state,
    err,
    initialPromptStarted,
    launchAssignmentId,
    captureLeaseToken,
    localCreateLeaseToken,
  } = args;
  const {
    db,
    args: launchArgs,
    project,
    effectiveVisibility,
    hosts,
    policy,
    runId,
    branch,
    baseCommit,
    name,
    messageId,
    localLeaseToken,
  } = ctx;

  if (
    (isMaisterError(err) && err.details?.reason === "pending_recovery") ||
    err instanceof SessionCreatePending ||
    err instanceof ScratchCreateHandoffPending ||
    err instanceof ScratchPromptContinuationPending
  ) {
    const dialogStatus =
      err instanceof ScratchPromptContinuationPending
        ? await readScratchDialogStatus(db, runId)
        : "Starting";

    log.warn(
      {
        runId,
        commandId: err.details?.commandId,
        reason: err.details?.reason,
      },
      err instanceof ScratchPromptContinuationPending
        ? "scratch-prompt-continuation-retained"
        : "scratch-create-continuation-retained",
    );

    return buildScratchLaunchResponse({
      runId,
      projectId: project.id,
      name,
      runStatus: runStatusForDialogStatus(dialogStatus),
      dialogStatus,
      branchName: branch,
      baseBranch: launchArgs.body.baseBranch,
      baseCommit,
      policy,
      visibility: effectiveVisibility,
    });
  }
  if (isYieldedScratchTurn(err)) {
    if (
      localLeaseToken &&
      !initialPromptStarted &&
      state.launchCaptureId &&
      captureLeaseToken
    ) {
      await db
        .update(scratchTurnInputCaptures)
        .set({ leaseExpiresAt: sql`clock_timestamp()` })
        .where(
          and(
            eq(scratchTurnInputCaptures.id, state.launchCaptureId),
            eq(scratchTurnInputCaptures.state, "publishing"),
            eq(scratchTurnInputCaptures.leaseToken, captureLeaseToken),
          ),
        )
        .catch(() => undefined);
    }
    log.warn(
      { runId, reason: isMaisterError(err) ? err.details?.reason : undefined },
      "driver-yielded",
    );
    throw err;
  }
  if (
    initialPromptStarted &&
    isMaisterError(err) &&
    (err.code === "EXECUTOR_UNAVAILABLE" || isHostPressureFailure(err))
  ) {
    noteScratchAdmissionYield(runId, err);
    const { requeued } = await markScratchPromptRetryable({
      db,
      runId,
      err,
      messageId,
    }).catch((markErr) => {
      log.error(
        {
          runId,
          markErr: markErr instanceof Error ? markErr.message : String(markErr),
        },
        "failed to mark scratch launch prompt retryable",
      );

      return { requeued: false };
    });

    if (requeued) {
      log.info({ runId }, "scratch launch prompt queued after a yield");

      return buildScratchLaunchResponse({
        runId,
        projectId: project.id,
        name,
        dialogStatus: "WaitingForUser",
        branchName: branch,
        baseBranch: launchArgs.body.baseBranch,
        baseCommit,
        policy,
        visibility: effectiveVisibility,
      });
    }
    throw err;
  }

  if (localLeaseToken && !initialPromptStarted) {
    const releaseOutcome = await releaseLocalLaunchPreCreate({
      db,
      hosts,
      runId,
      assignmentId: launchAssignmentId,
      captureId: state.launchCaptureId,
      captureLeaseToken,
      localLeaseToken,
      createLeaseToken: localCreateLeaseToken,
      err,
    }).catch((releaseErr: unknown) => {
      log.warn(
        {
          runId,
          code: isMaisterError(releaseErr) ? releaseErr.code : "CRASH",
        },
        "failed to release local scratch pre-create lease",
      );

      return "unowned" as const;
    });

    if (releaseOutcome === "retained") {
      log.warn(
        { runId, code: isMaisterError(err) ? err.code : "CRASH" },
        "local scratch launch retained for fenced recovery",
      );
      const [current] = await db
        .select({
          runStatus: runs.status,
          dialogStatus: scratchRuns.dialogStatus,
        })
        .from(runs)
        .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
        .where(eq(runs.id, runId))
        .limit(1);

      return buildScratchLaunchResponse({
        runId,
        projectId: project.id,
        name,
        runStatus: current?.runStatus ?? "Running",
        dialogStatus: current?.dialogStatus ?? "Starting",
        branchName: branch,
        baseBranch: launchArgs.body.baseBranch,
        baseCommit,
        policy,
        visibility: effectiveVisibility,
      });
    }
    if (releaseOutcome === "create_issued") {
      log.warn(
        { runId, code: isMaisterError(err) ? err.code : "CRASH" },
        "local scratch launch failed after session.create admission",
      );
      await markScratchCrashed({
        db,
        runId,
        expectedAssignmentId: launchAssignmentId ?? undefined,
        executionHosts: hosts,
        preCreateFence: { mode: "create_failed", leaseToken: null },
        err,
      }).catch((markErr) =>
        log.error(
          {
            runId,
            markErr:
              markErr instanceof Error ? markErr.message : String(markErr),
          },
          "failed to mark post-admission local scratch run crashed",
        ),
      );
      throw err;
    }
    log.warn(
      {
        runId,
        code: isMaisterError(err) ? err.code : "CRASH",
        outcome: releaseOutcome,
      },
      releaseOutcome === "terminated"
        ? "local scratch launch refused before session creation"
        : "local scratch launch lost pre-create ownership",
    );
    throw err;
  }

  await markScratchCrashed({ db, runId, err }).catch((markErr) =>
    log.error(
      {
        runId,
        markErr: markErr instanceof Error ? markErr.message : String(markErr),
      },
      "failed to mark scratch run crashed",
    ),
  );
  throw err;
}

async function prepareAndPersistLocalScratch(
  ctx: ReadyPreflight,
  state: LaunchPersistState,
) {
  const {
    db,
    args,
    opts,
    project,
    localRepoPath,
    branchSource,
    executor,
    policy,
    profile,
    checkpoint,
    runId,
    baseCommit,
    worktreePath,
    localLeaseToken,
    intentInput,
    launchSource,
  } = ctx;

  const materialized = await materializeCapabilityProfile({
    runId,
    worktreePath,
    executor: {
      agent: executor.agent,
      model: executor.model,
      executorRefId: executor.executorRefId,
    },
    workMode: policy.workMode,
    reasoningEffort: policy.reasoningEffort,
    profile,
  });
  const installedImports: Array<{ installedPath: string }> = await db
    .select({ installedPath: capabilityImports.installedPath })
    .from(capabilityImports)
    .where(eligibleProjectImport(project.id));
  const adapterHome = await materializeAdapterCapabilityHome({
    agent: executor.agent,
    worktreePath,
    runId,
    installedPaths: installedImports.map((imp) => imp.installedPath),
  });
  const adapterLaunch = {
    ...materialized.adapterLaunch,
    env: { ...materialized.adapterLaunch.env, ...adapterHome.env },
  };
  const branchContext =
    checkpoint && branchSource
      ? await materializeScratchBranchContext(db, {
          worktreePath,
          materializationRoot: materialized.rootPath,
          checkpoint,
          sourceRunId: branchSource.sourceRunId,
          userId: args.userId,
          repoPath: localRepoPath(),
        })
      : null;

  opts.signal?.throwIfAborted();
  if (localLeaseToken) {
    const { capabilityContent } = prepareAddressedCapabilityProfile({
      runId,
      executor: {
        agent: executor.agent,
        model: executor.model,
        executorRefId: executor.executorRefId,
      },
      workMode: policy.workMode,
      reasoningEffort: policy.reasoningEffort,
      profile,
    });
    const setup = {
      profileDigest: profile.profileDigest,
      bundleContentDigest: contentDigest([]),
      capabilityContent,
      mcpServers: materialized.mcpServers,
      supportedMcps: profile.supported
        .filter((entry) => entry.kind === "mcp")
        .map(({ capabilityRefId, source }) => ({ capabilityRefId, source })),
    };

    state.preCreateIntent = buildScratchPreCreateIntent({
      ...intentInput,
      setup: {
        ...setup,
        bundleFiles: [],
        setupDigest: computeScratchSetupDigest(setup),
      },
      local: {
        workspaceDigest: contentDigest({
          baseCommit,
          worktreePath,
          parentRepoPath: localRepoPath(),
          materializedPath: materialized.rootPath,
          adapterLaunch,
        }),
        sourceDigest: contentDigest(launchSource),
        turnSeq: (checkpoint?.history.length ?? 0) + 1,
        skillsPrompt: await resolveScratchWorkspaceSkillsPrompt(
          {
            ownershipKind: "local",
            worktreePath,
            parentRepoPath: localRepoPath(),
            removedAt: null,
          },
          runId,
        ),
        branchContext,
      },
    });
  }

  const reservation = await persistScratchRunWithReplayCatch(ctx, state, {
    materializedPath: materialized.rootPath,
    adapterLaunch,
  });

  return {
    materialized,
    adapterLaunch,
    branchContext,
    reservation,
  };
}

async function* launchLocalScratchAndStartSession(
  ctx: ReadyPreflight,
  state: LaunchPersistState,
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const {
    db,
    args,
    opts,
    project,
    localRepoPath,
    effectiveVisibility,
    uploadedFiles,
    executor,
    runnerResolution,
    policy,
    hasInitialPrompt,
    checkpoint,
    runId,
    branch,
    baseCommit,
    worktreePath,
    name,
    validatedAttachments,
    localLeaseToken,
  } = ctx;

  opts.signal?.throwIfAborted();
  yield launchProgress("precondition");
  await addWorktree({
    projectRepoPath: localRepoPath(),
    branch,
    worktreePath,
    startPoint: baseCommit,
    provenance: {
      version: 2,
      runId,
      parentRepoPath: localRepoPath(),
      projectId: project.id,
      branch,
      workspaceKind: "scratch",
      createdAt: new Date().toISOString(),
    },
  });
  yield launchProgress("worktree_created");

  let materialized: Awaited<ReturnType<typeof materializeCapabilityProfile>>;
  let adapterLaunch: typeof materialized.adapterLaunch;
  let branchContext: Awaited<
    ReturnType<typeof materializeScratchBranchContext>
  > | null = null;
  let launchAssignmentId: string | null = null;
  let replayedAfterPreparation: ScratchRunResponse | null = null;

  try {
    opts.signal?.throwIfAborted();
    if (checkpoint) {
      await applyScratchCheckpointTree(worktreePath, checkpoint.commit);
      await assertScratchBranchFiles(worktreePath, validatedAttachments);
    }
    yield launchProgress("materializing", executor.agent);
    const prepared = await prepareAndPersistLocalScratch(ctx, state);

    materialized = prepared.materialized;
    adapterLaunch = prepared.adapterLaunch;
    branchContext = prepared.branchContext;
    if (typeof prepared.reservation !== "string") {
      replayedAfterPreparation = prepared.reservation;
      throw new MaisterError(
        "CONFLICT",
        "Another request reserved this scratch launch",
      );
    }
    launchAssignmentId = prepared.reservation;
  } catch (err) {
    log.warn(
      { runId, err: err instanceof Error ? err.message : String(err) },
      "scratch launch artifact/DB step failed after addWorktree; removing worktree",
    );
    await removeWorktree({
      projectRepoPath: localRepoPath(),
      worktreePath,
      force: true,
    }).catch((rmErr) =>
      log.error(
        {
          worktreePath,
          rmErr: rmErr instanceof Error ? rmErr.message : String(rmErr),
        },
        "scratch compensating removeWorktree failed",
      ),
    );
    await removeBranch({ projectRepoPath: localRepoPath(), branch }).catch(
      (branchErr) =>
        log.error(
          {
            branch,
            branchErr:
              branchErr instanceof Error
                ? branchErr.message
                : String(branchErr),
          },
          "scratch compensating removeBranch failed",
        ),
    );
    if (replayedAfterPreparation) return replayedAfterPreparation;
    throw err;
  }

  let initialPromptStarted = false;
  const captureLeaseToken = localLeaseToken ? randomUUID() : null;
  let localCreateLeaseToken: string | null = null;

  try {
    yield launchProgress("spawning", undefined, {
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });
    const started = await startLocalScratchSession({
      ctx,
      state,
      launchAssignmentId,
      captureLeaseToken,
      setLocalCreateLeaseToken: (token) => {
        localCreateLeaseToken = token;
      },
      materialized,
      adapterLaunch,
      branchContext,
    });

    if (!started) {
      log.info(
        { runId },
        "local scratch launch retained by durable dispatch owner",
      );
      const [current] = await db
        .select({
          runStatus: runs.status,
          dialogStatus: scratchRuns.dialogStatus,
        })
        .from(runs)
        .innerJoin(scratchRuns, eq(scratchRuns.runId, runs.id))
        .where(eq(runs.id, runId));

      if (!current) throw unavailableScratchRun();

      return buildScratchLaunchResponse({
        runId,
        projectId: project.id,
        name,
        runStatus: current.runStatus,
        dialogStatus: current.dialogStatus,
        branchName: branch,
        baseBranch: args.body.baseBranch,
        baseCommit,
        policy,
        visibility: effectiveVisibility,
      });
    }

    const { client, admin, session, completedCreate } = started;

    yield launchProgress("session_ready", undefined, {
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });

    if (!hasInitialPrompt || !completedCreate?.payload) {
      log.info(
        {
          runId,
          projectId: project.id,
          visibility: effectiveVisibility,
          runnerId: runnerResolution.runnerId,
          runnerResolutionTier: runnerResolution.runnerResolutionTier,
          createdByUserId: args.userId,
          workMode: policy.workMode,
          reasoningEffort: policy.reasoningEffort,
          dialogStatus: "WaitingForUser",
          uploadCount: uploadedFiles.length,
          uploadBytes: uploadedFiles.reduce(
            (sum, file) => sum + file.byteSize,
            0,
          ),
        },
        "scratch_run.launch.requested",
      );

      return buildScratchLaunchResponse({
        runId,
        projectId: project.id,
        name,
        dialogStatus: "WaitingForUser",
        branchName: branch,
        baseBranch: args.body.baseBranch,
        baseCommit,
        policy,
        visibility: effectiveVisibility,
      });
    }

    initialPromptStarted = true;
    const promptResult = await sendScratchPromptAndProjectEvents({
      runId,
      sessionId: session.sessionId,
      ...completedCreate.payload,
      execution: { client, admin },
      owner: { variant: "initial" },
    });
    const dialogStatus = await readScratchDialogStatus(db, runId);

    log.info(
      {
        runId,
        projectId: project.id,
        visibility: effectiveVisibility,
        runnerId: runnerResolution.runnerId,
        runnerResolutionTier: runnerResolution.runnerResolutionTier,
        createdByUserId: args.userId,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        dialogStatus,
        stopReason: promptResult.stopReason,
        uploadCount: uploadedFiles.length,
        uploadBytes: uploadedFiles.reduce(
          (sum, file) => sum + file.byteSize,
          0,
        ),
      },
      "scratch_run.launch.requested",
    );

    return buildScratchLaunchResponse({
      runId,
      projectId: project.id,
      name,
      runStatus: runStatusForDialogStatus(dialogStatus),
      dialogStatus,
      branchName: branch,
      baseBranch: args.body.baseBranch,
      baseCommit,
      policy,
      visibility: effectiveVisibility,
    });
  } catch (err) {
    return handleLocalScratchLaunchError({
      ctx,
      state,
      err,
      initialPromptStarted,
      launchAssignmentId,
      captureLeaseToken,
      localCreateLeaseToken,
    });
  }
}

// Phase 6 (FR-F1/F2): the staged launch. Runs every precondition up to the
// first `yield "precondition"`, so the route can drive ONE `.next()` and turn
// a head-check failure into a JSON error (status preserved) BEFORE committing
// to a `text/event-stream` response. Once past `precondition`, each side-effect
// boundary yields a progress event and the final `return` is the result frame.
export async function* launchScratchRunStaged(
  args: StagedLaunchArgs,
  opts: StagedLaunchOpts = {},
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const db = getDb();
  const preflight = await preflightScratchLaunch(db, args, opts);

  if (preflight.kind === "replayed") return preflight.response;

  const state: LaunchPersistState = {
    placementHost: preflight.placementHost,
    candidate: preflight.candidate,
    preCreateIntent: preflight.preCreateIntent,
    resolvedBrainContext: true,
    launchCaptureId: null,
  };

  if (preflight.hostPreparesWorkspace) {
    return yield* launchAddressedScratch(preflight, state);
  }

  return yield* launchLocalScratchAndStartSession(preflight, state);
}

/** The first prompt is frozen by session_ready; a process restart redrives it through the continuation worker. */
export async function launchScratchUntilReady(
  args: Parameters<typeof launchScratchRunStaged>[0],
  opts: { executionHosts?: ExecutionHosts } = {},
): Promise<{ runId: string }> {
  const launch = launchScratchRunStaged(args, opts);
  let step = await launch.next();

  while (!step.done) {
    const { stage, runId } = step.value;

    if (stage === "session_ready" && runId) {
      void completeScratchLaunch(launch).catch((error: unknown) => {
        log.warn(
          { runId, code: isMaisterError(error) ? error.code : "CRASH" },
          "scratch-branch-dispatch-failed",
        );
      });

      return { runId };
    }
    step = await launch.next();
  }

  return { runId: step.value.runId };
}

export const launchCheckpointBranchUntilReady = launchScratchUntilReady;

export async function completeScratchLaunch(
  launch: ReturnType<typeof launchScratchRunStaged>,
  onProgress?: (event: LaunchProgressEvent) => void,
): Promise<ScratchRunResponse> {
  let step = await launch.next();

  while (!step.done) {
    onProgress?.(step.value);
    step = await launch.next();
  }

  return step.value;
}

// Back-compat drain: non-route callers get a Promise<ScratchRunResponse>;
// `onProgress` observes stages without driving the generator directly.
export async function launchScratchRun(
  args: {
    body: ScratchLaunchInput;
    uploadedFiles?: readonly ScratchUploadedFileInput[];
    userId: string;
  },
  opts: {
    onProgress?: (ev: LaunchProgressEvent) => void;
    signal?: AbortSignal;
    executionHosts?: ExecutionHosts;
  } = {},
): Promise<ScratchRunResponse> {
  const gen = launchScratchRunStaged(args, {
    signal: opts.signal,
    executionHosts: opts.executionHosts,
  });

  return completeScratchLaunch(gen, opts.onProgress);
}
