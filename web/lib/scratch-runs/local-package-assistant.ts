import "server-only";

import type { Db as ExecutionDb } from "@/lib/execution-host/db";
import type { CapabilityAgent } from "@/lib/config.schema";
import type { RunStatus, ScratchDialogStatus } from "@/lib/db/schema";
import type { BoundClient, ExecutionHosts } from "@/lib/execution-host";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type { ScratchUploadedFileInput } from "@/lib/scratch-runs/types";
import type { FlowActionResultPayload } from "@/lib/studio/flow-assistant/protocol";

import { randomUUID } from "node:crypto";

import { eq } from "drizzle-orm";

import { assembleScratchAmbientContext } from "./ambient-service";
import {
  failScratchMessageTurn,
  markScratchCrashed,
  markScratchPromptRetryable,
  noteScratchAdmissionYield,
} from "./crash-and-retry";
import { issueScratchKnowledgeFacade } from "./knowledge-credential";
import { appendScratchUserMessage } from "./message-append";
import {
  asExecutionDb,
  buildScratchLaunchResponse,
  deleteScratchSupervisorSessionIfLive,
  downgradeNotes,
  log,
  messageResponse,
  scratchPolicy,
  storeUploadedFiles,
  type LocalPackageAssistantLaunchInput,
  type LocalPackageAssistantMessageInput,
  type LocalPackageAssistantRunnerOption,
  type ScratchDb,
  type ScratchMessageResponse,
  type ScratchResolvedRunner,
  type ScratchRunResponse,
} from "./service-types";

import { runnerCatalogEntry } from "@/lib/acp-runners/catalog";
import {
  defaultRunSessionValues,
  resolveRunner,
} from "@/lib/acp-runners/resolve";
import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { requireActiveSession } from "@/lib/authz";
import { resolveLaunchBrainContext } from "@/lib/brain/ambient-config";
import { materializeFlowAuthoringSkill } from "@/lib/capabilities/adapter-home";
import { materializeCapabilityProfile } from "@/lib/capabilities/materialize";
import {
  appendPackageSkillsPrompt,
  workspacePackageSkillsPrompt,
} from "@/lib/capabilities/package-skills";
import { resolveCapabilityProfile } from "@/lib/capabilities/resolver";
import { getDb } from "@/lib/db/client";
import {
  localPackages,
  platformAcpRunners,
  platformRuntimeSettings,
  runs,
  runSessions,
  scratchAttachments,
  scratchCapabilityProfiles,
  scratchRuns,
} from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import {
  createExecutionHosts,
  localHost,
  mintPlacement,
  publishCapabilityBundle,
} from "@/lib/execution-host";
import { executionDataPlaneModeForHost } from "@/lib/execution-host/data-plane-capabilities";
import { isHostPressureFailure } from "@/lib/execution-host/host-pressure";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { PromptIncarnationPending } from "@/lib/execution-host/prompt-incarnation";
import { assertRuntimeObjectsReferenceable } from "@/lib/execution-host/runtime-object-holds";
import { ensureLocalPackageGitExclude } from "@/lib/local-packages/git";
import { assertHoldsLock } from "@/lib/local-packages/lock";
import {
  launchProgress,
  type LaunchProgressEvent,
} from "@/lib/runs/launch-progress";
import {
  assertAssistantCapacityAvailable,
  assertAssistantCapacityAvailableInTransaction,
} from "@/lib/scheduler";
import { assertLocalPackageAssistantActor } from "@/lib/scratch-runs/authorization";
import {
  scratchPromptContentBlocks,
  type uploadedFileMetadata,
} from "@/lib/scratch-runs/attachments";
import {
  assertScratchCreateContinuation,
  completeOwnedScratchCreate,
  ScratchCreateHandoffPending,
} from "@/lib/scratch-runs/create-continuation";
import {
  normalizeScratchPrompt,
  sendScratchPromptAndProjectEvents,
} from "@/lib/scratch-runs/events";
import {
  decoratePromptForPlanMode,
  scratchNameFallback,
  scratchStepId,
} from "@/lib/scratch-runs/launch";
import { cleanupLocalPackageAssistantMaterialization } from "@/lib/scratch-runs/local-package-materialization";
import {
  appendScratchMessage,
  userScratchMessageDraft,
} from "@/lib/scratch-runs/messages";
import { scratchOwnerFromIntent } from "@/lib/scratch-runs/prompt-intent";
import {
  isYieldedScratchTurn,
  ScratchPromptContinuationPending,
} from "@/lib/scratch-runs/prompt-owner";
import { runStatusForDialogStatus } from "@/lib/scratch-runs/state";
import { readScratchDialogStatus } from "@/lib/scratch-runs/turn-completion";
import {
  buildFlowAssistantContext,
  buildFlowAssistantFollowUpContext,
} from "@/lib/studio/flow-assistant/context";
import { normalizeFlowAssistantIntent } from "@/lib/studio/flow-assistant/protocol";
import {
  applyJournalledFlowAssistantTurnAction,
  postProcessFlowAssistantTurn,
} from "@/lib/studio/flow-assistant/turn";
import { currentBranchName, headCommit } from "@/lib/worktree";

type ReadyLocalPackageAssistantRunnerOption =
  LocalPackageAssistantRunnerOption & {
    ready: boolean;
  };

function localPackageAssistantRunnerLabel(args: {
  id: string;
  model: string | null;
}): string {
  return args.model ? `${args.id} · ${args.model}` : args.id;
}

// Resolve the runner for a project-less assistant launch. There is no project
// (so no project default tier); the chain is launch-override → platform default.
export async function resolveLocalPackageAssistantRunner(
  db: ExecutionDb,
  body: LocalPackageAssistantLaunchInput,
): Promise<ScratchResolvedRunner> {
  const runtimeRows = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const platformRuntime = runtimeRows[0];

  if (!platformRuntime) {
    throw new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "platform default ACP runner is not configured",
    );
  }

  const runnerRows = await db.select().from(platformAcpRunners);
  const resolution = resolveRunner({
    launchOverrideRunnerId: body.runnerId,
    step: { runnerId: null },
    projectFlow: { defaultRunnerId: null },
    platformFlow: { defaultRunnerId: null },
    project: { defaultRunnerId: null },
    platform: { defaultRunnerId: platformRuntime.defaultRunnerId ?? "" },
    runners: runnerRows.map(runnerCatalogEntry),
  });

  return {
    resolution,
    executor: {
      id: resolution.runnerId,
      agent: resolution.capabilityAgent as CapabilityAgent,
      model: resolution.runnerSnapshot.model,
      executorRefId: resolution.runnerId,
      env: null,
    },
  };
}

export async function listLocalPackageAssistantRunners(
  dbInput?: ScratchDb,
): Promise<{
  runners: LocalPackageAssistantRunnerOption[];
  defaultRunnerId: string | null;
}> {
  const db = asExecutionDb(dbInput);
  const runtimeRows = await db
    .select()
    .from(platformRuntimeSettings)
    .where(eq(platformRuntimeSettings.id, "singleton"));
  const platformRuntime = runtimeRows[0] ?? null;
  const runnerRows = await db.select().from(platformAcpRunners);
  const runners = runnerRows
    .map((row): ReadyLocalPackageAssistantRunnerOption => {
      const ready = row.enabled === true && row.readinessStatus === "Ready";
      const model = typeof row.model === "string" ? row.model : null;

      return {
        id: row.id,
        label: localPackageAssistantRunnerLabel({ id: row.id, model }),
        adapter: row.capabilityAgent as CapabilityAgent,
        model,
        ready,
        isDefault: row.id === platformRuntime?.defaultRunnerId,
      };
    })
    .filter(
      (
        runner,
      ): runner is ReadyLocalPackageAssistantRunnerOption & { ready: true } =>
        runner.ready,
    )
    .map((runner): LocalPackageAssistantRunnerOption => ({
      id: runner.id,
      label: runner.label,
      adapter: runner.adapter,
      model: runner.model,
      isDefault: runner.isDefault,
    }))
    .sort(
      (a, b) =>
        Number(b.isDefault) - Number(a.isDefault) ||
        a.label.localeCompare(b.label),
    );

  log.debug(
    {
      runnerCount: runners.length,
      defaultRunnerId: platformRuntime?.defaultRunnerId ?? null,
    },
    "local-package assistant runners listed",
  );

  return {
    runners,
    defaultRunnerId: platformRuntime?.defaultRunnerId ?? null,
  };
}

export async function loadActiveLocalPackage(
  db: ExecutionDb,
  localPackageId: string,
) {
  const rows = await db
    .select()
    .from(localPackages)
    .where(eq(localPackages.id, localPackageId));
  const pkg = rows[0];

  if (!pkg || pkg.status !== "active") {
    throw new MaisterError(
      "PRECONDITION",
      `local package not found or not active: ${localPackageId}`,
    );
  }

  return pkg;
}

export async function postProcessRecoveredPackageTurn(
  dbInput: ScratchDb,
  runId: string,
  owner: Readonly<{
    localPackageId: string;
    postprocessActionId: string;
    lockGeneration: string;
  }>,
): Promise<void> {
  const db = asExecutionDb(dbInput);
  const pkg = await loadActiveLocalPackage(db, owner.localPackageId);

  await postProcessFlowAssistantTurn({
    db,
    runId,
    localPackage: pkg,
    actionId: owner.postprocessActionId,
    lockGeneration: owner.lockGeneration,
    assertCanApply: () => assertHoldsLock(pkg.id, owner.lockGeneration, db),
  });
}

export async function applyRecordedPackageTurn(
  dbInput: ScratchDb,
  runId: string,
  owner: Readonly<{
    localPackageId: string;
    postprocessActionId: string;
    lockGeneration: string;
  }>,
): Promise<void> {
  const db = asExecutionDb(dbInput);
  const pkg = await loadActiveLocalPackage(db, owner.localPackageId);

  await applyJournalledFlowAssistantTurnAction({
    db,
    runId,
    localPackage: pkg,
    actionId: owner.postprocessActionId,
    lockGeneration: owner.lockGeneration,
    assertCanApply: () => assertHoldsLock(pkg.id, owner.lockGeneration, db),
  });
}

export function localPackageAssistantResponse(args: {
  runId: string;
  name: string | null;
  runStatus: RunStatus;
  dialogStatus: ScratchDialogStatus;
  baseBranch: string;
  baseCommit: string;
  policy: ReturnType<typeof scratchPolicy>;
  actionResult?: FlowActionResultPayload | null;
}): ScratchRunResponse {
  return buildScratchLaunchResponse({
    runId: args.runId,
    // Project-less: the DTO projectId field is empty for a local-package run.
    projectId: "",
    name: args.name,
    runStatus: args.runStatus,
    dialogStatus: args.dialogStatus,
    branchName: args.baseBranch,
    baseBranch: args.baseBranch,
    baseCommit: args.baseCommit,
    policy: args.policy,
    visibility: "private",
    actionResult: args.actionResult,
  });
}

export function formatFlowAssistantPrompt(args: {
  context: string;
  prompt: string;
}): string {
  if (!args.context.trim()) return args.prompt;

  return `${args.context}\n\n# User request\n${args.prompt}`;
}

async function preflightLocalPackageAssistant(
  db: ExecutionDb,
  args: {
    body: LocalPackageAssistantLaunchInput;
    uploadedFiles?: readonly ScratchUploadedFileInput[];
    userId: string;
  },
  opts: { signal?: AbortSignal; executionHosts?: ExecutionHosts },
) {
  await requireActiveSession();
  const pkg = await loadActiveLocalPackage(db, args.body.localPackageId);

  await assertHoldsLock(pkg.id, args.body.sessionId, db);

  const { executor, resolution: runnerResolution } =
    await resolveLocalPackageAssistantRunner(db, args.body);
  const policy = scratchPolicy(args.body);
  const intent = normalizeFlowAssistantIntent(args.body.intent);
  const profile = resolveCapabilityProfile({
    projectId: pkg.id,
    executorAgent: executor.agent,
    planMode: policy.planMode,
    workMode: policy.workMode,
    reasoningEffort: policy.reasoningEffort,
    catalog: [],
  });
  const hosts = opts.executionHosts ?? createExecutionHosts({ db });
  const placementHost = await localHost({ db, transport: hosts.transport });
  const executionDataPlaneMode = executionDataPlaneModeForHost(placementHost);
  const rawPrompt = args.body.prompt.trim();
  const hasInitialPrompt = rawPrompt.length > 0;

  if ((args.uploadedFiles?.length ?? 0) > 0 && !hasInitialPrompt) {
    throw new MaisterError(
      "CONFIG",
      "An initial prompt is required when attaching files at launch",
    );
  }
  await assertAssistantCapacityAvailable({ db });

  return {
    pkg,
    executor,
    runnerResolution,
    policy,
    intent,
    profile,
    hosts,
    placementHost,
    executionDataPlaneMode,
    rawPrompt,
    hasInitialPrompt,
  };
}

async function persistLocalPackageAssistantTx(args: {
  db: ExecutionDb;
  pkg: Awaited<ReturnType<typeof loadActiveLocalPackage>>;
  runId: string;
  workingDir: string;
  userId: string;
  body: LocalPackageAssistantLaunchInput;
  executor: ScratchResolvedRunner["executor"];
  runnerResolution: ScratchResolvedRunner["resolution"];
  policy: ReturnType<typeof scratchPolicy>;
  profile: ReturnType<typeof resolveCapabilityProfile>;
  placementHost: Awaited<ReturnType<typeof localHost>>;
  executionDataPlaneMode: ReturnType<typeof executionDataPlaneModeForHost>;
  baseBranch: string;
  baseCommit: string;
  name: string;
  hasInitialPrompt: boolean;
  messageId: string | null;
  initialMessage: ReturnType<typeof userScratchMessageDraft> | null;
  now: Date;
}) {
  const {
    db,
    pkg,
    runId,
    workingDir,
    userId,
    body,
    executor,
    runnerResolution,
    policy,
    profile,
    placementHost,
    executionDataPlaneMode,
    baseBranch,
    baseCommit,
    name,
    hasInitialPrompt,
    messageId,
    initialMessage,
    now,
  } = args;

  let resolvedBrainContext = true;

  try {
    const materialized = await materializeCapabilityProfile({
      runId,
      worktreePath: workingDir,
      executor: {
        agent: executor.agent,
        model: executor.model,
        executorRefId: executor.executorRefId,
      },
      workMode: policy.workMode,
      reasoningEffort: policy.reasoningEffort,
      profile,
    });
    // T5.3: seed the flow-authoring skill into the session's per-adapter target
    // (the assistant has no project catalog, so this is its only skill). The
    // returned env (codex CODEX_HOME redirect; empty for cwd adapters) is merged
    // into the session adapterLaunch below.
    const authoringSkill = await materializeFlowAuthoringSkill({
      agent: executor.agent,
      worktreePath: workingDir,
      runId,
    });
    const adapterLaunch = {
      ...materialized.adapterLaunch,
      env: { ...materialized.adapterLaunch.env, ...authoringSkill.env },
    };

    const launchAssignmentId = await db.transaction(async (tx) => {
      await assertAssistantCapacityAvailableInTransaction(tx);
      resolvedBrainContext = await resolveLaunchBrainContext(tx, {
        projectId: null,
      });

      await tx.insert(runs).values({
        id: runId,
        runKind: "scratch",
        executionDataPlaneMode,
        taskId: null,
        projectId: null,
        localPackageId: pkg.id,
        brainContext: resolvedBrainContext,
        flowId: null,
        status: "Running",
        currentStepId: scratchStepId(),
        flowVersion: "scratch",
        flowRevision: "manual",
        flowRevisionId: null,
        createdByUserId: userId,
        startedAt: now,
        resumeStartedAt: now,
      });
      const defaultSession = defaultRunSessionValues(runId, runnerResolution);

      await tx.insert(runSessions).values({
        id: randomUUID(),
        ...defaultSession,
        capabilityAgent: defaultSession.capabilityAgent as CapabilityAgent,
      });
      await tx.insert(scratchRuns).values({
        runId,
        lessonSourcesFromLaunch: true,
        projectId: null,
        localPackageId: pkg.id,
        name,
        initialPrompt: body.prompt,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        planMode: policy.planMode,
        linkedTaskId: null,
        linkedIssueUrl: null,
        baseBranch,
        baseCommit,
        targetBranch: baseBranch,
        dialogStatus: "Starting",
        createdByUserId: userId,
        lastUserMessageAt: hasInitialPrompt ? now : null,
        updatedAt: now,
      });
      const placement = await mintPlacement(tx, {
        runId,
        reason: "launch",
        host: placementHost,
      });

      if (initialMessage && messageId) {
        await appendScratchMessage(tx, {
          id: messageId,
          senderUserId: userId,
          runId,
          role: "user",
          content: initialMessage.content,
        });
      }
      await tx.insert(scratchCapabilityProfiles).values({
        id: randomUUID(),
        runId,
        profileDigest: profile.profileDigest,
        materializedPath: materialized.rootPath,
        selectedMcpIds: profile.selectedMcpIds,
        selectedSkillIds: profile.selectedSkillIds,
        selectedRuleIds: profile.selectedRuleIds,
        restrictions: {
          selectedRestrictionIds: profile.selectedRestrictionIds,
          selectedAgentDefinitionIds: profile.selectedAgentDefinitionIds,
        },
        adapterLaunch,
        downgradeNotes: downgradeNotes(profile),
      });

      return placement.id;
    });

    return {
      materialized,
      adapterLaunch,
      launchAssignmentId,
      resolvedBrainContext,
    };
  } catch (err) {
    await cleanupLocalPackageAssistantMaterialization({ workingDir, runId });
    throw err;
  }
}

async function publishLocalPackageAssistantAttachments(args: {
  db: ExecutionDb;
  client: BoundClient;
  localPackageId: string;
  runId: string;
  messageId: string | null;
  uploadedFiles: readonly ScratchUploadedFileInput[];
}): Promise<ReturnType<typeof uploadedFileMetadata>[]> {
  const { db, client, localPackageId, runId, messageId, uploadedFiles } = args;

  if (uploadedFiles.length === 0) return [];
  log.debug(
    {
      localPackageId,
      runId,
      uploadedFileCount: uploadedFiles.length,
      totalBytes: uploadedFiles.reduce((sum, f) => sum + f.byteSize, 0),
    },
    "publishing studio assistant launch attachments",
  );
  const uploadedAttachments = await storeUploadedFiles({
    client,
    runId,
    messageId,
    scope: "launch",
    files: uploadedFiles,
  });

  try {
    await db.transaction(async (tx) => {
      await assertRuntimeObjectsReferenceable(
        tx,
        uploadedAttachments.map((a) => a.value),
      );
      await tx.insert(scratchAttachments).values(
        uploadedAttachments.map((attachment) => ({
          id: randomUUID(),
          runId,
          messageId,
          kind: attachment.kind,
          label: attachment.label,
          value: attachment.value,
          fileName: attachment.fileName,
          mimeType: attachment.mimeType,
          byteSize: attachment.byteSize,
          sha256: attachment.sha256,
          storagePath: attachment.storagePath,
        })),
      );
    });
    log.info(
      { runId, attachmentCount: uploadedAttachments.length },
      "studio assistant launch attachments committed",
    );

    return uploadedAttachments;
  } catch (err) {
    await Promise.allSettled(
      uploadedAttachments.map((attachment) =>
        client.deleteRuntimeObject({
          objectId: attachment.value,
          generation: 1,
        }),
      ),
    );
    log.error(
      {
        runId,
        attachmentCount: uploadedAttachments.length,
        err: err instanceof Error ? err.message : String(err),
      },
      "studio assistant launch attachment commit failed; compensated host objects",
    );
    throw err;
  }
}

async function createLocalPackageAssistantSession(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  launchAssignmentId: string;
  pkg: Awaited<ReturnType<typeof loadActiveLocalPackage>>;
  runId: string;
  workingDir: string;
  userId: string;
  body: LocalPackageAssistantLaunchInput;
  uploadedFiles: readonly ScratchUploadedFileInput[];
  executor: ScratchResolvedRunner["executor"];
  runnerResolution: ScratchResolvedRunner["resolution"];
  materialized: Awaited<ReturnType<typeof materializeCapabilityProfile>>;
  adapterLaunch: Awaited<
    ReturnType<typeof materializeCapabilityProfile>
  >["adapterLaunch"];
  resolvedBrainContext: boolean;
  hasInitialPrompt: boolean;
  rawPrompt: string;
  prompt: string;
  flowContextPrompt: string;
  messageId: string | null;
  setCreatedSessionId: (sessionId: string) => void;
}) {
  const {
    db,
    hosts,
    launchAssignmentId,
    pkg,
    runId,
    workingDir,
    userId,
    body,
    uploadedFiles,
    executor,
    runnerResolution,
    materialized,
    adapterLaunch,
    resolvedBrainContext,
    hasInitialPrompt,
    rawPrompt,
    prompt,
    flowContextPrompt,
    messageId,
    setCreatedSessionId,
  } = args;

  const { client, admin } = await hosts.executionFor(runId, {
    assignmentId: launchAssignmentId,
  });
  const uploadedAttachments = await publishLocalPackageAssistantAttachments({
    db,
    client,
    localPackageId: pkg.id,
    runId,
    messageId,
    uploadedFiles,
  });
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
          projectId: null,
          brainContext: resolvedBrainContext,
          userId,
          queryText: rawPrompt,
          scratchMessageId: messageId,
          scratchTurnSeq: 1,
          persistSnapshot: true,
        })
      : null;
  const baseLaunchPrompt = appendPackageSkillsPrompt(
    normalizeScratchPrompt(
      formatFlowAssistantPrompt({ context: flowContextPrompt, prompt }),
      executor.agent,
      { runId },
    ),
    await workspacePackageSkillsPrompt(workingDir, runId),
  );
  const launchPrompt =
    initialAmbient && initialAmbient.promptBlock.length > 0
      ? `${baseLaunchPrompt}\n\n${initialAmbient.promptBlock}`
      : baseLaunchPrompt;
  const postprocessActionId = randomUUID();
  const launchOwner = {
    variant: "package_initial" as const,
    localPackageId: pkg.id,
    postprocessActionId,
    lockGeneration: body.sessionId,
  };
  const launchContentBlocks = scratchPromptContentBlocks(
    launchPrompt,
    uploadedAttachments,
  );
  const launchPayload = {
    stepId: scratchStepId(),
    prompt: launchPrompt,
    ...(launchContentBlocks ? { contentBlocks: launchContentBlocks } : {}),
  };

  const createOwner: ScratchCreateOwner = {
    variant: "package_scratch",
    scratchRunId: runId,
    turnId: client.assignment.id,
    promptOrdinal: 0,
    localPackageId: pkg.id,
    postprocessActionId,
    lockGeneration: body.sessionId,
  };
  const createContinuation = {
    version: 1 as const,
    kind: "package_initial" as const,
    sourceMessageId: messageId,
    payload: hasInitialPrompt ? launchPayload : null,
  };
  const session = await client.createOwnedSession(
    createOwner,
    async () => {
      const knowledge = await issueScratchKnowledgeFacade(db, client);

      return {
        readOnlySession: true,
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
        mcpServers: [
          ...materialized.mcpServers,
          ...(knowledge ? [knowledge] : []),
        ],
      };
    },
    {
      prepareContinuation: async () => createContinuation,
      assertCommit: (tx) =>
        assertScratchCreateContinuation(
          tx,
          client,
          createOwner,
          createContinuation,
        ),
    },
  );

  setCreatedSessionId(session.sessionId);
  const completedCreate = await completeOwnedScratchCreate(
    db,
    { client, admin },
    createOwner,
    session,
  );

  return {
    client,
    admin,
    session,
    completedCreate,
    launchOwner,
    postprocessActionId,
  };
}

async function handleLocalPackageAssistantError(args: {
  db: ExecutionDb;
  hosts: ExecutionHosts;
  runId: string;
  name: string;
  baseBranch: string;
  baseCommit: string;
  policy: ReturnType<typeof scratchPolicy>;
  createdSessionId: string | null;
  err: unknown;
}): Promise<ScratchRunResponse> {
  const {
    db,
    hosts,
    runId,
    name,
    baseBranch,
    baseCommit,
    policy,
    createdSessionId,
    err,
  } = args;

  if (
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
        ? "package-scratch-prompt-continuation-retained"
        : "package-scratch-create-continuation-retained",
    );

    return localPackageAssistantResponse({
      runId,
      name,
      runStatus: runStatusForDialogStatus(dialogStatus),
      dialogStatus,
      baseBranch,
      baseCommit,
      policy,
    });
  }
  if (isYieldedScratchTurn(err)) {
    log.warn(
      { runId, reason: isMaisterError(err) ? err.details?.reason : undefined },
      "driver-yielded",
    );
    throw err;
  }
  if (err instanceof PromptIncarnationPending || isHostPressureFailure(err)) {
    noteScratchAdmissionYield(runId, err);
    await markScratchPromptRetryable({ db, runId, err }).catch((markErr) =>
      log.error(
        {
          runId,
          markErr: markErr instanceof Error ? markErr.message : String(markErr),
        },
        "failed to mark local-package assistant prompt retryable",
      ),
    );
    throw err;
  }
  if (createdSessionId) {
    await deleteScratchSupervisorSessionIfLive(
      createdSessionId,
      runId,
      hosts,
      db,
    ).catch((delErr) =>
      log.error(
        {
          runId,
          delErr: delErr instanceof Error ? delErr.message : String(delErr),
        },
        "failed to release supervisor session on assistant launch failure",
      ),
    );
  }
  await markScratchCrashed({ db, runId, executionHosts: hosts, err }).catch(
    (markErr) =>
    log.error(
      {
        runId,
        markErr: markErr instanceof Error ? markErr.message : String(markErr),
      },
      "failed to mark local-package assistant run crashed",
    ),
  );
  throw err;
}

// Launch a docked AI authoring assistant session against a local-package
// working dir. Project-less; runs IN the existing git-backed working dir.
export async function* launchLocalPackageAssistantStaged(
  args: {
    body: LocalPackageAssistantLaunchInput;
    uploadedFiles?: readonly ScratchUploadedFileInput[];
    userId: string;
  },
  opts: { signal?: AbortSignal; executionHosts?: ExecutionHosts } = {},
): AsyncGenerator<LaunchProgressEvent, ScratchRunResponse, void> {
  const db = getDb();
  const {
    pkg,
    executor,
    runnerResolution,
    policy,
    intent,
    profile,
    hosts,
    placementHost,
    executionDataPlaneMode,
    rawPrompt,
    hasInitialPrompt,
  } = await preflightLocalPackageAssistant(db, args, opts);

  yield launchProgress("precondition");

  const workingDir = pkg.workingDir;

  await ensureLocalPackageGitExclude(workingDir);
  const baseBranch =
    (await currentBranchName(workingDir)) ?? pkg.branchName ?? "main";
  const baseCommit = await headCommit({ worktreePath: workingDir });
  const runId = randomUUID();
  const prompt = hasInitialPrompt
    ? decoratePromptForPlanMode({
        planMode: policy.planMode,
        workMode: policy.workMode,
        reasoningEffort: policy.reasoningEffort,
        prompt: rawPrompt,
      })
    : "";
  const flowContext = hasInitialPrompt
    ? await buildFlowAssistantContext({
        localPackage: pkg,
        intent,
        focus: args.body.focus,
        runnerLabel: `${runnerResolution.runnerId} (${executor.agent})`,
      })
    : null;
  const now = new Date();
  const name = pkg.name ? `${pkg.name} assistant` : scratchNameFallback(prompt);
  const messageId = hasInitialPrompt ? randomUUID() : null;
  const initialMessage = hasInitialPrompt
    ? userScratchMessageDraft({ content: rawPrompt })
    : null;

  opts.signal?.throwIfAborted();
  yield launchProgress("materializing", executor.agent);

  const {
    materialized,
    adapterLaunch,
    launchAssignmentId,
    resolvedBrainContext,
  } = await persistLocalPackageAssistantTx({
    db,
    pkg,
    runId,
    workingDir,
    userId: args.userId,
    body: args.body,
    executor,
    runnerResolution,
    policy,
    profile,
    placementHost,
    executionDataPlaneMode,
    baseBranch,
    baseCommit,
    name,
    hasInitialPrompt,
    messageId,
    initialMessage,
    now,
  });

  let createdSessionId: string | null = null;

  try {
    opts.signal?.throwIfAborted();
    yield launchProgress("spawning");

    const {
      client,
      admin,
      session,
      completedCreate,
      launchOwner,
      postprocessActionId,
    } = await createLocalPackageAssistantSession({
      db,
      hosts,
      launchAssignmentId,
      pkg,
      runId,
      workingDir,
      userId: args.userId,
      body: args.body,
      uploadedFiles: args.uploadedFiles ?? [],
      executor,
      runnerResolution,
      materialized,
      adapterLaunch,
      resolvedBrainContext,
      hasInitialPrompt,
      rawPrompt,
      prompt,
      flowContextPrompt: flowContext?.prompt ?? "",
      messageId,
      setCreatedSessionId: (sessionId) => {
        createdSessionId = sessionId;
      },
    });

    yield launchProgress("session_ready", undefined, {
      runId,
      dialogUrl: `/scratch-runs/${runId}`,
    });

    if (!hasInitialPrompt || !completedCreate?.payload) {
      return localPackageAssistantResponse({
        runId,
        name,
        runStatus: runStatusForDialogStatus("WaitingForUser"),
        dialogStatus: "WaitingForUser",
        baseBranch,
        baseCommit,
        policy,
      });
    }

    const promptResult = await sendScratchPromptAndProjectEvents({
      runId,
      sessionId: session.sessionId,
      ...completedCreate.payload,
      execution: { client, admin },
      owner: launchOwner,
    });
    const dialogStatus = await readScratchDialogStatus(db, runId);
    const actionResult =
      promptResult.stopReason === "end_turn"
        ? await postProcessFlowAssistantTurn({
            db,
            localPackage: pkg,
            runId,
            actionId: postprocessActionId,
            lockGeneration: args.body.sessionId,
            assertCanApply: () =>
              assertHoldsLock(pkg.id, args.body.sessionId, db),
          })
        : undefined;

    log.info(
      {
        runId,
        localPackageId: pkg.id,
        runnerId: runnerResolution.runnerId,
        createdByUserId: args.userId,
        intent,
        readOnlySession: true,
        dialogStatus,
        stopReason: promptResult.stopReason,
        actionStatus: actionResult?.status ?? null,
      },
      "local-package assistant run launched",
    );

    return localPackageAssistantResponse({
      runId,
      name,
      runStatus: runStatusForDialogStatus(dialogStatus),
      dialogStatus,
      baseBranch,
      baseCommit,
      policy,
      actionResult,
    });
  } catch (err) {
    return handleLocalPackageAssistantError({
      db,
      hosts,
      runId,
      name,
      baseBranch,
      baseCommit,
      policy,
      createdSessionId,
      err,
    });
  }
}

// Back-compat drain: non-route callers get a Promise<ScratchRunResponse>,
// running the staged generator to completion.
export async function launchLocalPackageAssistant(args: {
  body: LocalPackageAssistantLaunchInput;
  userId: string;
}): Promise<ScratchRunResponse> {
  const gen = launchLocalPackageAssistantStaged(args);
  let step = await gen.next();

  while (!step.done) step = await gen.next();

  return step.value;
}

export async function sendLocalPackageAssistantMessage(args: {
  runId: string;
  body: LocalPackageAssistantMessageInput;
  uploadedFiles?: readonly ScratchUploadedFileInput[];
  executionHosts?: ExecutionHosts;
}): Promise<ScratchMessageResponse> {
  const ambientUserId = (await requireActiveSession()).id;
  const db = getDb();
  const runRows = await db.select().from(runs).where(eq(runs.id, args.runId));
  const run = runRows[0];

  if (!run || run.runKind !== "scratch") {
    throw new MaisterError("PRECONDITION", `run not found: ${args.runId}`);
  }
  await assertLocalPackageAssistantActor(
    run,
    ambientUserId,
    { requireLock: false },
    db,
  );
  const pkg = await loadActiveLocalPackage(db, args.body.localPackageId);

  if (run.localPackageId !== pkg.id) {
    throw new MaisterError(
      "PRECONDITION",
      "assistant run does not belong to this local package",
    );
  }
  await assertHoldsLock(pkg.id, args.body.sessionId, db);

  const intent = normalizeFlowAssistantIntent(args.body.intent);
  const flowContext = await buildFlowAssistantFollowUpContext({
    localPackage: pkg,
    intent,
    focus: args.body.focus,
  });
  const postprocessActionId = randomUUID();
  const messageId = randomUUID();
  const ambientBundle = await assembleScratchAmbientContext({
    db,
    runId: args.runId,
    projectId: null,
    brainContext: run.brainContext ?? null,
    userId: ambientUserId,
    queryText: args.body.content,
    scratchMessageId: messageId,
    scratchTurnSeq: 0,
    persistSnapshot: false,
  });
  const appended = await appendScratchUserMessage({
    messageId,
    ambientContext: { userId: ambientUserId, bundle: ambientBundle },
    executionHosts: args.executionHosts,
    preparePrompt: ({
      messageId: resolvedMessageId,
      sequence,
      capabilityAgent,
      skillsPrompt,
      ambientPromptBlock,
      attachments,
    }) => {
      const basePrompt = appendPackageSkillsPrompt(
        normalizeScratchPrompt(
          formatFlowAssistantPrompt({
            context: flowContext.prompt,
            prompt: args.body.content,
          }),
          capabilityAgent,
          { runId: args.runId },
        ),
        skillsPrompt,
      );
      const prompt = ambientPromptBlock
        ? `${basePrompt}\n\n${ambientPromptBlock}`
        : basePrompt;
      const contentBlocks = scratchPromptContentBlocks(prompt, attachments);

      return {
        owner: {
          variant: "package_message",
          messageId: resolvedMessageId,
          sequence,
          localPackageId: pkg.id,
          postprocessActionId,
          lockGeneration: args.body.sessionId,
        },
        payload: {
          stepId: scratchStepId(),
          prompt,
          ...(contentBlocks ? { contentBlocks } : {}),
        },
      };
    },
    db,
    runId: args.runId,
    body: { content: args.body.content, attachments: [] },
    uploadedFiles: args.uploadedFiles ?? [],
  });

  if (appended.replayed) {
    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus: await readScratchDialogStatus(db, args.runId),
      delivery: appended.delivery,
    });
  }
  try {
    if (!appended.promptIntent)
      throw new MaisterError(
        "CONFLICT",
        "package message has no frozen intent",
      );
    const promptResult = await sendScratchPromptAndProjectEvents({
      runId: args.runId,
      sessionId: appended.hostSessionId,
      ...appended.promptIntent.payload,
      execution: appended.execution,
      owner: scratchOwnerFromIntent(appended.promptIntent),
    });
    const dialogStatus = await readScratchDialogStatus(db, args.runId);
    const actionResult =
      promptResult.stopReason === "end_turn"
        ? await postProcessFlowAssistantTurn({
            db,
            localPackage: pkg,
            runId: args.runId,
            actionId: postprocessActionId,
            lockGeneration: args.body.sessionId,
            assertCanApply: () =>
              assertHoldsLock(pkg.id, args.body.sessionId, db),
          })
        : undefined;

    log.info(
      {
        localPackageId: pkg.id,
        runId: args.runId,
        intent,
        focusPath: args.body.focus?.path ?? null,
        selectedNodeId: args.body.focus?.selectedNodeId ?? null,
        actionStatus: actionResult?.status ?? null,
      },
      "local-package assistant message sent",
    );

    return messageResponse({
      messageId: appended.messageId,
      sequence: appended.sequence,
      dialogStatus,
      stopReason: promptResult.stopReason,
      actionResult,
    });
  } catch (err) {
    await failScratchMessageTurn({
      db,
      runId: args.runId,
      messageId: null,
      hostSessionId: appended.hostSessionId,
      isLocalPackageAssistant: true,
      executionHosts: args.executionHosts,
      err,
    });
    throw err;
  }
}
