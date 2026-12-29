import "server-only";

import type { ExecutionHosts } from "@/lib/execution-host";
import type { ScratchCreateOwner } from "@/lib/execution-host/create-owner-contract";
import type {
  LaunchPersistState,
  ReadyPreflight,
} from "./project-launch-persist";

import { randomUUID } from "node:crypto";
import path from "node:path";

import { and, eq, sql } from "drizzle-orm";

import { assembleScratchAmbientContext } from "./ambient-service";
import { publishScratchBranchHistory } from "./branch-publish";
import {
  markScratchCrashed,
  markScratchPromptRetryable,
  noteScratchAdmissionYield,
} from "./crash-and-retry";
import { issueScratchKnowledgeFacade } from "./knowledge-credential";
import { releaseLocalLaunchPreCreate } from "./project-launch-helpers";
import { persistScratchRunWithReplayCatch } from "./project-launch-persist";
import { scratchQuestionFacade } from "./question-facade";
import {
  buildScratchLaunchResponse,
  log,
  type ScratchRunResponse,
} from "./service-types";

import {
  mergeRunnerAdapterLaunch,
  runnerExecutorInput,
  runnerSupervisorInput,
} from "@/lib/acp-runners/spawn-intent";
import { authorizeRunsKnowledgeDisclosure } from "@/lib/brain/knowledge-run-disclosure";
import { materializeAdapterCapabilityHome } from "@/lib/capabilities/adapter-home";
import {
  materializeCapabilityProfile,
  prepareAddressedCapabilityProfile,
} from "@/lib/capabilities/materialize";
import { resolvePackageSkillTokens } from "@/lib/capabilities/package-skill-tokens";
import { runs, scratchRuns, scratchTurnInputCaptures } from "@/lib/db/schema";
import { isMaisterError, MaisterError } from "@/lib/errors";
import { contentDigest } from "@/lib/evaluations/digest";
import { publishCapabilityBundle } from "@/lib/execution-host";
import { isHostPressureFailure } from "@/lib/execution-host/host-pressure";
import { SessionCreatePending } from "@/lib/execution-host/owned-session-create";
import { gateAndOverlayMcpServers } from "@/lib/mcp/materialization-gate";
import { productScratchFacade } from "@/lib/product-workspace/scratch-publication-capability";
import { productScratchPrompt } from "@/lib/product-workspace/scratch-source";
import {
  launchProgress,
  type LaunchProgressEvent,
} from "@/lib/runs/launch-progress";
import {
  metadataAttachmentRow,
  scratchPromptContentBlocks,
} from "@/lib/scratch-runs/attachments";
import {
  assertScratchBranchFiles,
  materializeScratchBranchContext,
} from "@/lib/scratch-runs/branch-history";
import { applyScratchCheckpointTree } from "@/lib/scratch-runs/checkpoint-worktree";
import {
  assertScratchCreateContinuation,
  completeOwnedScratchCreate,
  ScratchCreateHandoffPending,
} from "@/lib/scratch-runs/create-continuation";
import { sendScratchPromptAndProjectEvents } from "@/lib/scratch-runs/events";
import { publishScratchTurnInputCaptureById } from "@/lib/scratch-runs/input-publication";
import { scratchStepId } from "@/lib/scratch-runs/launch";
import {
  buildScratchPreCreateIntent,
  computeScratchSetupDigest,
} from "@/lib/scratch-runs/launch-commit";
import {
  claimLocalScratchCreate,
  prepareOwnedScratchCreate,
} from "@/lib/scratch-runs/owned-create-dispatch";
import { scratchSkillImports } from "@/lib/scratch-runs/package-skills";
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
import { addWorktree, removeBranch, removeWorktree } from "@/lib/worktree";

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
    db,
    projectId: project.id,
    runId,
    supported: profile.supported,
    mcpServers: materialized.mcpServers,
    execTrust: "trusted",
    adapter: executor.agent,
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
    rawPrompt: resolvePackageSkillTokens(prompt, ctx.selectedSkills),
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
      ctx.selectedSkills,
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

  await markScratchCrashed({ db, runId, executionHosts: hosts, err }).catch(
    (markErr) =>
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
  const installedImports = await scratchSkillImports(db, project.id);
  const adapterHome = await materializeAdapterCapabilityHome({
    agent: executor.agent,
    worktreePath,
    runId,
    installedPaths: installedImports.map((imp) => imp.installedPath),
    skillPackages: new Map(
      installedImports.flatMap(({ installedPath, packageName }) =>
        packageName ? [[installedPath, packageName] as const] : [],
      ),
    ),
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
          ctx.selectedSkills,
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

export async function* launchLocalScratchAndStartSession(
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
