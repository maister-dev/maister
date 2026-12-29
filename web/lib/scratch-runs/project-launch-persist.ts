import { captureOptionalRunIsolation } from "@/lib/execution-isolation/optional-capture";
import "server-only";

import type { CapabilityAgent } from "@/lib/config.schema";
import type { ExecutionHosts } from "@/lib/execution-host";
import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type {
  ScratchLaunchInput,
  ScratchUploadedFileInput,
} from "@/lib/scratch-runs/types";
import type { ScratchVisibility } from "@/lib/scratch-runs/visibility-contract";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { eq, sql } from "drizzle-orm";

import {
  loadAddressedRunnerCatalog,
  loadRunnerCatalog,
} from "@/lib/acp-runners/catalog";
import { projectRunnerRevision } from "@/lib/acp-runners/readiness";
import { defaultRunSessionValues } from "@/lib/acp-runners/resolve";
import { requireProjectAction, requireProjectActionForUser } from "@/lib/authz";
import { resolveLaunchBrainContext } from "@/lib/brain/ambient-config";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { resolvePackageSkillTokens } from "@/lib/capabilities/package-skill-tokens";
import { resolveCapabilityProfile } from "@/lib/capabilities/resolver";
import { loadScratchCapabilityCatalog } from "@/lib/capabilities/scratch-catalog";
import { pgErrorOf } from "@/lib/db/pg-error";
import {
  platformAcpRunners,
  runs,
  runSessions,
  scratchAttachments,
  scratchCapabilityProfiles,
  scratchRuns,
  workspaces,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import {
  createExecutionHosts,
  localHost,
  mintPlacement,
} from "@/lib/execution-host";
import { evaluateHostCapability } from "@/lib/execution-host/capability-decision";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import { transportForExecutionHost } from "@/lib/execution-host/default-transport";
import { reserveRunHostCapacity } from "@/lib/execution-host/host-capacity";
import {
  assertDirectHostScratchAdmission,
  assertInteractiveProjectPlacement,
  prepareInteractiveProjectPlacement,
} from "@/lib/execution-host/project-placement";
import {
  assertPinnedHostInProjectScope,
  assertProjectExecutionHost,
} from "@/lib/execution-host/project-preference";
import { hostForSelection } from "@/lib/execution-host/resolver";
import { configuredSelectedExecutionEndpoint } from "@/lib/execution-host/selected-endpoint";
import {
  observeSelectedWorkspaceRevision,
  reserveHostWorkspace,
} from "@/lib/execution-host/workspace-preparation";
import { usesHostWorkspacePreparation } from "@/lib/execution-host/workspace-prep-predicates";
import { worktreesRoot } from "@/lib/instance-config";
import { readProductArtifactTarget } from "@/lib/product-workspace/artifact-target";
import { lockProjectWriteGrant } from "@/lib/project-action-authority";
import { requireLocalProjectPath } from "@/lib/project-source";
import {
  assertScratchCapacityAvailable,
  assertScratchCapacityAvailableInTransaction,
} from "@/lib/scheduler";
import {
  metadataAttachmentRow,
  validateScratchAttachments,
} from "@/lib/scratch-runs/attachments";
import { assertScratchBranchAdmission } from "@/lib/scratch-runs/branch-authorization";
import {
  loadScratchBranchHistory,
  persistScratchBranchHistory,
  type ScratchCheckpointBranch,
} from "@/lib/scratch-runs/branch-history";
import {
  computeScratchTurnManifestDigest,
  normalizeScratchTurnInputs,
} from "@/lib/scratch-runs/canonical-input";
import { resolveScratchCheckpointParent } from "@/lib/scratch-runs/checkpoint-worktree";
import {
  decoratePromptForPlanMode,
  scratchNameFallback,
  scratchStepId,
} from "@/lib/scratch-runs/launch";
import {
  buildScratchPreCreateIntent,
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
import { scratchProfileSkills } from "@/lib/scratch-runs/package-skills";
import { resolveScratchEffectivePlacement } from "@/lib/scratch-runs/placement";
import {
  assertAddressedScratchBaseVisible,
  PRIVATE_SCRATCH_BRANCH_PREFIX,
  resolveVisibleProjectBase,
} from "@/lib/scratch-runs/project-git-visibility";
import { requireScratchFileSupport } from "@/lib/scratch-runs/workspace-files";
import { branchExists } from "@/lib/worktree";

import {
  downgradeNotes,
  launchResponse,
  log,
  QUEUED_DISPATCH_LOCK_SEED,
  scratchPolicy,
  storedAttachmentValues,
  type ScratchRunResponse,
} from "./service-types";
import {
  loadProject,
  resolveScratchBranch,
  resolveScratchRunner,
  SCRATCH_LAUNCH_REQUEST_LOCK_SEED,
  validateLinkedTask,
} from "./project-launch-helpers";

export type StagedLaunchArgs = {
  onAllocation?: (tx: ExecutionDb, runId: string) => Promise<void>;
  body: ScratchLaunchInput;
  uploadedFiles?: readonly ScratchUploadedFileInput[];
  checkpointBranch?: ScratchCheckpointBranch;
  userId: string;
};

export type StagedLaunchOpts = {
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

async function validateLaunchInputs(args: {
  db: ExecutionDb;
  project: Awaited<ReturnType<typeof loadProject>>;
  body: ScratchLaunchInput;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  branchSource: ScratchCheckpointBranch | undefined;
  productSource: Awaited<ReturnType<typeof readProductArtifactTarget>> | null;
}) {
  const { db, project, body, uploadedFiles, branchSource, productSource } =
    args;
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

  await validateLinkedTask(db, body.linkedTaskId, project.id);
  const { catalog, mcpBindings } = await loadScratchCapabilityCatalog(
    project.id,
    db,
  );
  const policy = scratchPolicy(body);
  const broadSkillIds = catalog
    .filter((record) => record.kind === "skill")
    .map((record) => record.capabilityRefId);
  const profile = resolveCapabilityProfile({
    projectId: project.id,
    executorAgent: executor.agent,
    mcpBindings,
    selectedMcpIds: body.capabilities?.mcpIds,
    selectedSkillIds: broadSkillIds,
    selectedRuleIds: body.capabilities?.ruleIds,
    selectedAgentDefinitionIds: body.capabilities?.agentDefinitionIds,
    selectedRestrictionIds: body.capabilities?.restrictionIds,
    planMode: policy.planMode,
    workMode: policy.workMode,
    reasoningEffort: policy.reasoningEffort,
    catalog,
  });
  const rawPrompt = branchSource ? body.prompt : body.prompt.trim();
  const packageSkillRefs = [...profile.supported, ...profile.unsupported]
    .filter(
      (entry) =>
        entry.kind === "skill" &&
        entry.material.origin === "package-attachment",
    )
    .map((entry) => entry.capabilityRefId);
  const selectedSkills = scratchProfileSkills(
    profile.selectedSkillIds,
    packageSkillRefs,
  );

  // Reject unavailable and ambiguous references before creating a Run, a
  // workspace or any credentials. Keep canonical text for history and replay.
  resolvePackageSkillTokens(rawPrompt, selectedSkills);
  const hasInitialPrompt =
    rawPrompt.length > 0 || Boolean(branchSource?.attachmentIds.length);

  if (uploadedFiles.length > 0 && !hasInitialPrompt) {
    throw new MaisterError(
      "CONFIG",
      "An initial prompt is required when attaching files at launch",
      { details: { reason: "validation_error" } },
    );
  }
  if (productSource && !hasInitialPrompt)
    throw new MaisterError(
      "CONFIG",
      "Describe what to change in the pinned preview",
    );

  log.debug(
    {
      projectId: project.id,
      runnerId: runnerResolution.runnerId,
      hasInitialPrompt,
    },
    "[FIX] Scratch launch inputs validated before placement",
  );

  return {
    placementPolicy,
    pinnedLocalHostId,
    executor,
    runnerResolution,
    expectedRunnerRevisions,
    policy,
    profile,
    packageSkillRefs,
    selectedSkills,
    rawPrompt,
    hasInitialPrompt,
  };
}

async function resolveLaunchPlacement(args: {
  db: ExecutionDb;
  project: Awaited<ReturnType<typeof loadProject>>;
  body: ScratchLaunchInput;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  hosts: ExecutionHosts;
  validated: Awaited<ReturnType<typeof validateLaunchInputs>>;
}) {
  const { db, project, body, uploadedFiles, hosts, validated } = args;
  const {
    placementPolicy,
    pinnedLocalHostId,
    runnerResolution,
    expectedRunnerRevisions,
  } = validated;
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
  const candidate = placementPolicy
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
  const placementHost = selectedHostId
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
    ...validated,
    runnerIds,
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
  const { policy, profile, rawPrompt, hasInitialPrompt } = placementInfo;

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

export async function preflightScratchLaunch(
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
  const inputs = { db, project, body: args.body, uploadedFiles };
  const validated = await validateLaunchInputs({
    ...inputs,
    branchSource,
    productSource,
  });
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const placementInfo = await resolveLaunchPlacement({
    ...inputs,
    validated,
    hosts,
  });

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

export type ReadyPreflight = Extract<
  Awaited<ReturnType<typeof preflightScratchLaunch>>,
  { kind: "ready" }
>;

export type LaunchPersistState = {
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

  const isolationCapture = await captureOptionalRunIsolation(tx, {
    projectId: project.id,
    slots: [{ slotKey: "default", runnerId: defaultSession.runnerId }],
    authoritySource: ["scratch-project", project.id, launchArgs.userId, launchDigest],
  });

  await tx.insert(runs).values({
    ...isolationCapture,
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
      packageSkillRefs: ctx.packageSkillRefs,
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

export async function persistScratchRunWithReplayCatch(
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
