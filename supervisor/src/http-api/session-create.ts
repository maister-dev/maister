import type { FastifyReply, FastifyRequest } from "fastify";
import type { QualifiedProtectedCreateLaunch } from "../protected-create-admission";
import type { AcpConnection } from "../acp-connection";
import type { SpawnSessionOptions } from "../spawn";
import type {
  CommandEnvelope,
  ExecutorAgent,
  RuntimeObjectOutputBinding,
  StartSessionRequest,
} from "../types";
import type { WorkspaceResolution } from "../workspace-registry";
import type { HttpApiContext } from "./context";
import type { ParsedCommand } from "./types";

import { conversationSafeLogFields } from "../private-log-fields";
import { randomUUID } from "node:crypto";

import { WORKLOAD_WEB_ORIGIN_HEADER } from "../../../runtime/execution-host-address";
import { parseIsolationRetirement } from "../../../runtime/execution-isolation";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import { safeErrorCauseChain } from "../../../runtime/safe-error-cause";
import { createAcpConnection } from "../acp-client";
import { addressedClaudeSettings } from "../claude-tool-arbitration";
import { commandReceiptPayloadV2 } from "../command-event";
import { commandRequestDigest, REPLAYED_HEADER } from "../command-receipts";
import { attachCost } from "../cost";
import { applyFence, terminateSessionProcess } from "../execution-fence";
import { HostRuntimeEventError } from "../host-runtime-errors";
import { workspaceIsolationKey } from "../isolation-store";
import {
  assertOfflineReady,
  offlineApplication,
  offlineSessionOptions,
} from "../offline-session-launch";
import { workloadMcpServer } from "../mcp-workload";
import {
  MAX_TURN_WORKSPACE_VIEW_BYTES,
  readConfinedWorkspaceFile,
} from "../prompt-confinement";
import { MAX_RUNTIME_OBJECT_BYTES } from "../runtime-objects";
import {
  executeQualifiedProtectedCreate,
  readOfflineIntent,
} from "../protected-create-admission";
import {
  UnsettledSessionCreateError,
  UnstartedSessionProcessError,
} from "../session-create-outcome";
import { spawnSession } from "../spawn";
import {
  errorBody,
  httpStatusForCode,
  isSupervisorError,
  legacySessionPathField,
  StartSessionRequestSchema,
  SupervisorError,
} from "../types";
import { currentIsolationCapability } from "../workload-profile";
import { invalidFileRefError } from "../workspace-file-root";
import { verifyWorkspaceSessionInputs } from "../workspace-input-materialization";
import { workspaceSessionMcpServers } from "../workspace-session-inputs";

import {
  parseCommandBody,
  requirePriorEpochRetirement,
  runCommand,
} from "./command-runner";
import { assertConversationSmokeReady } from "./diagnostics-probe";

async function resolveValidatedSessionWorkspace(
  ctx: HttpApiContext,
  request: StartSessionRequest,
  handle: ReturnType<HttpApiContext["workspaces"]["get"]>,
  admission?: QualifiedProtectedCreateLaunch,
): Promise<WorkspaceResolution> {
  // ADR-166 D7: cwd, confinement roots, run dir, and mounts all derive
  // from the adopted handle (server state) — the single path-derivation site.
  const resolvedWorkspace = ctx.workspaces.resolveForSession(
    request.executionWorkspaceId,
    { stepId: request.stepId },
  );
  const workspaceInputs = await verifyWorkspaceSessionInputs(
    ctx.hostState,
    request.executionWorkspaceId,
    ctx.runtimeRoot,
    request.stepId,
    request.addressedPackageSkills,
  );
  const workspace: WorkspaceResolution =
    workspaceInputs === undefined
      ? resolvedWorkspace
      : { ...resolvedWorkspace, ...workspaceInputs };

  if (
    !admission &&
    ctx.hostState.isolation.hasWorkspaceHold(
      workspaceIsolationKey(handle?.realPath ?? workspace.cwd),
    )
  )
    throw new SupervisorError(
      "CONFLICT",
      "An isolated scope still owns the workspace",
      { details: { reason: "workspace_in_use" } },
    );

  let validatedWorkspaceBytes = 0;

  for (const file of [
    ...(request.validateWorkspaceFiles ?? []),
    ...(request.workspaceFileChecks ?? []),
  ]) {
    const root =
      typeof file === "string"
        ? handle?.fileRoots?.workspace
        : workspace.ownershipKind !== "host_owned"
          ? handle?.fileRoots?.repo
          : undefined;

    if (!root) throw invalidFileRefError();
    const checked = await readConfinedWorkspaceFile({
      root,
      relativePath: typeof file === "string" ? file : file.relativePath,
      maxBytes: Math.min(
        MAX_RUNTIME_OBJECT_BYTES,
        MAX_TURN_WORKSPACE_VIEW_BYTES - validatedWorkspaceBytes,
      ),
      computeSha256: false,
      discardBytes: true,
    });

    validatedWorkspaceBytes += checked.byteSize;
  }

  return workspace;
}

function resolveSessionClaudeSettings(
  request: StartSessionRequest,
  workspace: WorkspaceResolution,
  adapter: ExecutorAgent,
) {
  const addressedClaude =
    workspace.ownershipKind === "host_owned" && adapter === "claude";

  if (request.purpose === "project_agent_conversation") {
    if (
      !addressedClaude ||
      workspace.contextMounts?.length ||
      workspace.addressedPackageSkills?.length ||
      workspace.packageInstructions !== undefined ||
      workspace.claudeSubagent ||
      workspace.readOnlyCheckout
    )
      throw new SupervisorError(
        "PRECONDITION",
        "Conversation requires an isolated empty host workspace",
        { details: { reason: "isolation_unavailable" } },
      );

    // The dedicated zero-tool settings are applied by the protected adapter.
    return undefined;
  }

  if (
    (request.claudePermissions || workspace.claudeSubagent) &&
    !addressedClaude
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Native Claude permissions require an addressed Claude workspace",
      { details: { reason: "command_invariant_conflict" } },
    );

  return addressedClaude
    ? addressedClaudeSettings({
        permissions: request.claudePermissions,
        allowedPaths: request.hooksConfig?.pathGuard?.allowedPaths,
        skipsPermissions:
          request.runner?.permissionPolicy === "dangerously_skip_permissions",
        mustArbitrate: Boolean(
          request.enforcementProfile ||
          request.readOnlySession ||
          workspace.readOnlyCheckout ||
          workspace.contextMounts?.length ||
          request.hooksConfig?.pathGuard,
        ),
      })
    : undefined;
}

function collectOutputBindings(
  outputObjects: StartSessionRequest["outputObjects"],
) {
  const outputObjectIds = new Set<string>();
  const outputEnvironmentNames = new Set<string>();

  for (const binding of outputObjects ?? []) {
    if (
      outputObjectIds.has(binding.objectId) ||
      outputEnvironmentNames.has(binding.envName)
    ) {
      throw new SupervisorError(
        "PRECONDITION",
        "runtime output bindings must use unique object IDs and environment names",
        { details: { reason: "command_invariant_conflict" } },
      );
    }
    outputObjectIds.add(binding.objectId);
    outputEnvironmentNames.add(binding.envName);
  }

  return outputObjectIds;
}

async function prepareSessionSpawn(
  ctx: HttpApiContext,
  args: {
    sessionId: string;
    parsed: ParsedCommand<StartSessionRequest>;
    workspace: WorkspaceResolution;
    admission?: QualifiedProtectedCreateLaunch;
    workloadOrigin: string | string[] | undefined;
    outputObjectIds: ReadonlySet<string>;
  },
): Promise<{
  spawnOptions: SpawnSessionOptions;
  protectedOptions: Awaited<ReturnType<typeof offlineSessionOptions>> | undefined;
}> {
  const { sessionId, parsed, workspace, admission, outputObjectIds } = args;
  const driver = ctx.opts.offlineIsolation;
  const request = parsed.payload;
  const outputPaths: Partial<
    Record<RuntimeObjectOutputBinding["envName"], string>
  > = {};

  for (const binding of request.outputObjects ?? []) {
    const allocated = await ctx.runtimeObjects.allocateOutput({
      runId: parsed.envelope.fence.runId,
      assignmentId: parsed.envelope.fence.assignmentId,
      assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
      hostSessionId: sessionId,
      walletId: parsed.envelope.command.id,
      binding,
    });

    outputPaths[binding.envName] = allocated.path;
  }
  const capabilityProfile =
    !admission && request.capabilityProfileObjectId
      ? await ctx.runtimeObjects.resolvePromptReference({
          objectId: request.capabilityProfileObjectId,
          runId: parsed.envelope.fence.runId,
          assignmentId: parsed.envelope.fence.assignmentId,
          assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
          expectedKind: "capability_profile",
        })
      : null;
  const capabilityInstructions =
    !admission && request.capabilityInstructionsObjectId
      ? await ctx.runtimeObjects.resolvePromptReference({
          objectId: request.capabilityInstructionsObjectId,
          runId: parsed.envelope.fence.runId,
          assignmentId: parsed.envelope.fence.assignmentId,
          assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
          expectedKind: "capability_instructions",
        })
      : null;

  const protectedOptions =
    admission && driver
      ? await offlineSessionOptions({
          state: ctx.hostState,
          runtimeRoot: ctx.runtimeRoot,
          objects: ctx.runtimeObjects,
          driver,
          request,
          admission,
          connectorOrigin: args.workloadOrigin,
        })
      : undefined;

  if (admission && !protectedOptions)
    throw new SupervisorError(
      "PRECONDITION",
      "The offline driver is unavailable",
      { details: { reason: "isolation_unavailable" } },
    );

  return {
    protectedOptions,
    spawnOptions: {
      sessionId,
      hostState: ctx.hostState,
      registry: ctx.registry,
      killGraceMs: ctx.killGraceMs,
      runtimeEventPublisher: ctx.runtimeEvents,
      request,
      workspace,
      createdBy: {
        commandId: parsed.envelope.command.id,
        assignmentId: parsed.envelope.fence.assignmentId,
        assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
      },
      logger: ctx.logger,
      producerPauseBound: {
        maxMs: ctx.producerPauseMaxMs,
        onExceeded: (pausedMs) => ctx.parkPausedProducer(sessionId, pausedMs),
      },
      ...(protectedOptions ?? {
        binaryOverride: ctx.opts.spawnOverrides?.binary,
        preArgs: ctx.opts.spawnOverrides?.preArgs,
      }),
      runtimeObjectEnv:
        request.purpose === "project_agent_conversation"
          ? undefined
          : {
              capabilityProfilePath: capabilityProfile?.path,
              capabilityInstructionsPath: capabilityInstructions?.path,
              outputPaths,
              outputObjectIds: [...outputObjectIds],
            },
    },
  };
}

async function cleanupFailedAcpHandshake(
  ctx: HttpApiContext,
  args: {
    sessionId: string;
    runId: string;
    purpose: StartSessionRequest["purpose"];
    createdByCommandId: string;
    err: unknown;
    onTerminated: () => void;
    admission?: QualifiedProtectedCreateLaunch;
  },
): Promise<never> {
  const { sessionId, runId, createdByCommandId, err, onTerminated } = args;
  const entry = ctx.registry.get(sessionId);
  const message = err instanceof Error ? err.message : String(err);

  ctx.logger.warn(conversationSafeLogFields(args.purpose, { sessionId, err: message }), "acp handshake failed");
  ctx.registry.markIntentionalShutdown(sessionId, "intentional");
  const termination = entry
    ? await terminateSessionProcess(entry, ctx.killGraceMs, ctx.logger)
    : "process_exit";

  if (termination !== "confirmed") {
    ctx.logger.error(
      conversationSafeLogFields(args.purpose, {
        sessionId,
        runId,
        stage: termination,
        killGraceMs: ctx.killGraceMs,
      }),
      "session-create-exit-unconfirmed",
    );
    throw new UnsettledSessionCreateError({
      runId,
      sessionId,
      stage: termination,
      killGraceMs: ctx.killGraceMs,
      cause: err,
      retainedSession: entry ?? null,
    });
  }
  onTerminated();
  const obligation = ctx.hostState
    .sessionProcessesForRun(runId)
    .find((candidate) => candidate.commandId === createdByCommandId);

  if (!args.admission && obligation?.phase === "registered")
    ctx.hostState.releaseSessionProcess(
      obligation.commandId,
      new Date().toISOString(),
    );
  ctx.registry.remove(sessionId, "acp-handshake-failed");
  if (!args.admission && !isSupervisorError(err)) throw err;
  const handshake = isSupervisorError(err)
    ? err
    : new SupervisorError("ACP_PROTOCOL", "The protected ACP handshake failed");

  throw new SupervisorError(handshake.code, handshake.message, {
    cause: err,
    details: {
      ...handshake.details,
      sessionCreateFailure: {
        version: 1,
        stage: "acp_handshake",
        causeChain: safeErrorCauseChain(err),
      },
    },
  });
}

async function attachCostAndHandshake(
  ctx: HttpApiContext,
  args: {
    sessionId: string;
    request: StartSessionRequest;
    workspace: WorkspaceResolution;
    adapter: ExecutorAgent;
    claudeSettings: ReturnType<typeof resolveSessionClaudeSettings>;
    mcpServers: Awaited<ReturnType<typeof workloadMcpServer>>[];
    spawned: Awaited<ReturnType<typeof spawnSession>>;
    protectedOptions?: Awaited<ReturnType<typeof offlineSessionOptions>>;
  },
): Promise<{
  connection: AcpConnection;
  acpSessionId: string;
  capabilities: Awaited<ReturnType<typeof createAcpConnection>>["capabilities"];
}> {
  const {
    sessionId,
    request,
    workspace,
    adapter,
    claudeSettings,
    mcpServers,
    spawned,
  } = args;
  const { child, emitter, record, acpStdoutTap } = spawned;

  if (record.purpose !== request.purpose)
    throw new SupervisorError(
      "PRECONDITION",
      "Spawned session purpose differs from its admission",
      { details: { reason: "isolation_unavailable" } },
    );

  // M34 lifecycle: propagate the reap-on-end-turn flag onto the record so
  // the prompt handler can reap a one-shot agent session when its turn ends.
  record.reapOnEndTurn = request.reapOnEndTurn === true;
  const wsExec = ctx.hostState.getWorkspaceExecutionState(
    workspace.executionWorkspaceId,
  );

  if (wsExec) {
    record.workspaceGeneration = wsExec.generation;
  }
  if (workspace.ownershipKind) {
    record.workspaceOwnershipKind = workspace.ownershipKind;
  }
  const costHandle = await attachCost({
    purpose: request.purpose,
    sessionId,
    sessionName: record.sessionName,
    projectSlug: workspace.projectSlug,
    runId: workspace.runId,
    stepId: request.stepId,
    nodeAttemptId: request.nodeAttemptId,
    getContext: () => {
      const latest = ctx.registry.get(sessionId)?.record;

      return {
        stepId: latest?.stepId,
        nodeAttemptId: latest?.nodeAttemptId,
      };
    },
    emitter,
    logger: ctx.logger,
    resumed: Boolean(request.resumeSessionId),
    onRecorded: (cost) => {
      const latest = ctx.registry.get(sessionId)?.record;

      if (!latest) {
        throw new Error(
          `cannot publish canonical usage for removed session ${sessionId}`,
        );
      }
      ctx.runtimeEvents.publishUsage(latest, cost);
    },
  });

  record.recordPromptUsage = costHandle.recordResultUsage;

  if (!child.stdin) {
    throw new SupervisorError("SPAWN", "child has no stdin for ACP");
  }

  return createAcpConnection({
    stdin: child.stdin,
    stdoutSource: acpStdoutTap,
    publishTextFrames(frames) {
      ctx.runtimeEvents.publishTextFrames(record, frames);
      for (const events of frames) {
        for (const event of events) {
          if (!ctx.registry.emitCanonicallyPersisted(sessionId, event))
            throw new SupervisorError(
              "ACP_PROTOCOL",
              "committed text frame lost its registered session",
            );
        }
      }
    },
    sessionId,
    worktreePath: workspace.cwd,
    record,
    emitter,
    logger: ctx.logger,
    adapter,
    claudeSettings,
    claudeSubagent: workspace.claudeSubagent,
    model: request.runner?.model ?? request.executor.model,
    mcpServers: args.protectedOptions
      ? args.protectedOptions.mcpServersForAcp()
      : mcpServers,
    resumeSessionId: request.resumeSessionId,
    runner: request.runner,
  });
}

function recordProtectedPrelaunchRefusal(
  ctx: HttpApiContext,
  envelope: CommandEnvelope,
  intent: ReturnType<typeof readOfflineIntent>,
  error: unknown,
): void {
  const { hostState, logger } = ctx;
  const pressureError =
    error instanceof HostRuntimeEventError
      ? error.reason === "runtime_storage_pressure" ||
        error.reason.startsWith("event_outbox_")
        ? new SupervisorError("EXECUTOR_UNAVAILABLE", error.message, {
            details: {
              reason:
                error.reason === "runtime_storage_pressure"
                  ? "runtime_storage_pressure"
                  : "event_outbox_backpressure",
            },
          })
        : null
      : null;
  const refusalError =
    pressureError ??
    (isSupervisorError(error) &&
    (error.code === "FENCED" ||
      error.code === "PRECONDITION" ||
      (error.code === "CONFLICT" &&
        error.details?.reason !== "command_digest_mismatch" &&
        error.details?.reason !== "command_invariant_conflict") ||
      (error.code === "EXECUTOR_UNAVAILABLE" &&
        (error.details?.reason === "event_outbox_backpressure" ||
          error.details?.reason === "runtime_storage_pressure")))
      ? error
      : null);

  if (
    refusalError &&
    envelope.target === undefined &&
    envelope.requestVersion === undefined &&
    hostState.runtimeStorageAvailable() &&
    hostState.getReceipt(envelope.command.id) === null &&
    hostState.isolation.getCommand(envelope.command.id) === null &&
    intent.owner.kind === "acp_session" &&
    intent.owner.commandId === envelope.command.id &&
    intent.owner.runId === envelope.fence.runId &&
    intent.owner.assignmentId === envelope.fence.assignmentId &&
    intent.owner.assignmentEpoch === envelope.fence.assignmentEpoch &&
    intent.target.hostKey === hostState.hostKey &&
    intent.target.storeId === hostState.storeId
  ) {
    const observedAt = new Date().toISOString();
    const requestDigest = commandRequestDigest(envelope, null);
    const proof = parseIsolationRetirement({
      version: 1,
      owner: intent.owner,
      target: intent.target,
      policyDigest: intent.policyDigest,
      reason: "no_start",
      observedAt,
      evidenceDigest: workspaceEvidenceDigest({
        protocol: "session-create-prelaunch-no-start.v1",
        commandId: envelope.command.id,
        requestDigest,
        code: refusalError.code,
        reason: refusalError.details?.reason ?? null,
        observedAt,
      }),
    });

    try {
      const rejectedRow = {
        commandId: envelope.command.id,
        runId: envelope.fence.runId,
        assignmentId: envelope.fence.assignmentId,
        epoch: envelope.fence.assignmentEpoch,
        kind: "session.create" as const,
        hostKey: hostState.hostKey,
        hostSessionId: null,
        requestVersion: 2 as const,
        requestSchema: "maister.command.request.v2" as const,
        requestDigest,
        eventId: null,
        phase: "rejected" as const,
        httpStatus: httpStatusForCode(refusalError.code),
        body: {
          ...errorBody(refusalError),
          _preLaunchNoStartRetirement: proof,
        },
        receivedAt: observedAt,
        completedAt: observedAt,
      };

      hostState.putReceiptWithRuntimeEvent(rejectedRow, {
        terminal: true,
        draft: {
          runId: rejectedRow.runId,
          assignmentId: rejectedRow.assignmentId,
          assignmentEpoch: rejectedRow.epoch,
          hostSessionId: null,
          eventType: "session.command",
          occurredAt: observedAt,
          payload: commandReceiptPayloadV2(rejectedRow, hostState),
        },
      });
    } catch (receiptError) {
      logger.warn(
        conversationSafeLogFields(envelope.payload.purpose, {
          commandId: envelope.command.id,
          err:
            receiptError instanceof Error
              ? receiptError.message
              : String(receiptError),
        }),
        "protected-create-prelaunch-receipt-write-skipped",
      );
    }
  }
}

export async function handleCreateSession(
  ctx: HttpApiContext,
  req: FastifyRequest,
  reply: FastifyReply,
): Promise<void> {
  const parsed = parseCommandBody(
    req.body,
    "session.create",
    StartSessionRequestSchema,
    {
      route: "POST /sessions",
      offlineIsolation: ctx.opts.offlineIsolation,
      guard: (payload) => {
        const field = legacySessionPathField(payload);

        if (field) {
          throw new SupervisorError(
            "PRECONDITION",
            `${field} is a legacy path field; adopt the workspace and send executionWorkspaceId`,
            { details: { reason: "legacy_field", field } },
          );
        }
      },
    },
  );
  const request = parsed.payload;

  if (
    request.purpose === "project_agent_conversation" &&
    (!ctx.opts.offlineIsolation ||
      !Object.hasOwn(parsed.envelope.payload, "isolationIntent"))
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Conversation requires protected session admission",
      { details: { reason: "isolation_unavailable" } },
    );

  // The handle's run binds the fence (`run_mismatch`) before execution; its
  // validity (`unknown_workspace` / `workspace_released`) is judged inside
  // the receipt-guarded execution, so a duplicate id replays its stored
  // outcome even after the handle was released.
  const handle = ctx.workspaces.get(request.executionWorkspaceId);

  const workloadOrigin = req.headers[WORKLOAD_WEB_ORIGIN_HEADER];
  const {
    opts,
    hostState,
    receipts,
    registry,
    killGraceMs,
    hostLifetime,
    logger,
    pendingProtectedCreates,
    installedRelease,
    fenceLog,
  } = ctx;
  const driver = opts.offlineIsolation;

  const initialize = async (admission?: QualifiedProtectedCreateLaunch) => {
    const processState: { phase: "not_started" | "unknown" | "terminated" } = {
      phase: "not_started",
    };

    try {
      if (request.purpose === "project_agent_conversation") {
        if (!admission || !request.runner || !installedRelease)
          throw new SupervisorError(
            "PRECONDITION",
            "Conversation requires a qualified runner",
            { details: { reason: "isolation_unavailable" } },
          );
        await assertConversationSmokeReady({
          runner: request.runner,
          hostKey: hostState.hostKey,
          storeId: hostState.storeId,
          buildId: installedRelease.buildId,
          runtimeRoot: ctx.runtimeRoot,
          isolationPolicyDigest: admission.intent.policyDigest,
        });
        admission.assertCurrent();
      }
      const workspace = await resolveValidatedSessionWorkspace(
        ctx,
        request,
        handle,
        admission,
      );
      const adapter = request.runner?.adapter ?? request.executor.agent;
      const claudeSettings = resolveSessionClaudeSettings(
        request,
        workspace,
        adapter,
      );
      const workspaceMcpServers = admission
        ? undefined
        : workspaceSessionMcpServers(
            ctx.hostState,
            request.executionWorkspaceId,
            request.mcpServers,
            ctx.opts.workspaceSources
              ? typeof workloadOrigin === "string"
                ? workloadOrigin
                : ""
              : undefined,
          );
      const sessionId = admission?.hostSessionId ?? randomUUID();
      const outputObjectIds = collectOutputBindings(request.outputObjects);
      const mcpServers = await Promise.all(
        (workspaceMcpServers ?? []).map((server) =>
          workloadMcpServer(server, ctx.runtimeRoot, () => {
            applyFence({
              state: ctx.hostState,
              fence: parsed.envelope.fence,
              logger: ctx.fenceLog,
            });
          }),
        ),
      );
      let launch: Awaited<ReturnType<typeof prepareSessionSpawn>> | undefined;
      let spawned: Awaited<ReturnType<typeof spawnSession>>;

      try {
        launch = await prepareSessionSpawn(ctx, {
          sessionId,
          parsed,
          workspace,
          admission,
          workloadOrigin,
          outputObjectIds,
        });

        // Only the spawn itself can invalidate proof that no child started.
        processState.phase = "unknown";
        spawned = await spawnSession(launch.spawnOptions);
      } catch (error) {
        try {
          await launch?.protectedOptions?.closeMcp();
        } catch (cleanup) {
          throw new AggregateError(
            [error, cleanup],
            "Protected ACP startup and MCP cleanup failed",
          );
        } finally {
          await ctx.runtimeObjects.discardPendingOutputs({
            objectIds: [...outputObjectIds],
            hostSessionId: sessionId,
          });
        }
        throw error;
      }

      const { protectedOptions } = launch;
      let handshake: Awaited<ReturnType<typeof attachCostAndHandshake>>;

      try {
        handshake = await attachCostAndHandshake(ctx, {
          sessionId,
          request,
          workspace,
          adapter,
          claudeSettings,
          mcpServers,
          spawned,
          protectedOptions,
        });
      } catch (err) {
        await cleanupFailedAcpHandshake(ctx, {
          sessionId,
          runId: workspace.runId,
          purpose: request.purpose,
          createdByCommandId: spawned.record.createdByCommandId,
          err,
          admission,
          onTerminated: () => {
            processState.phase = "terminated";
          },
        });
        throw err;
      }

      const { record } = spawned;

      ctx.registry.attachAcp(
        sessionId,
        handshake.connection,
        handshake.acpSessionId,
        handshake.capabilities,
      );
      if (admission) return { application: offlineApplication(admission) };
      ctx.runtimeEvents.publishSessionCreated(record);

      ctx.logger.info(
        conversationSafeLogFields(record.purpose, {
          sessionId,
          runId: workspace.runId,
          executionWorkspaceId: workspace.executionWorkspaceId,
          assignmentId: record.assignmentId,
          assignmentEpoch: record.assignmentEpoch,
          commandId: record.createdByCommandId,
          pid: record.pid,
          acpSessionId: handshake.acpSessionId,
          mcpServerCount: request.mcpServers?.length ?? 0,
          status: 201,
        }),
        "http POST /sessions",
      );

      return {
        status: 201,
        body: {
          sessionId,
          pid: record.pid,
          acpSessionId: handshake.acpSessionId,
          steeringSupported: handshake.capabilities.steering.supported,
        },
      };
    } catch (error) {
      if (admission && processState.phase === "not_started")
        throw new UnstartedSessionProcessError(error);
      if (processState.phase === "unknown" || !isSupervisorError(error))
        throw error;
      ctx.logger.debug(
        conversationSafeLogFields(request.purpose, {
          commandId: parsed.envelope.command.id,
          code: error.code,
          process: processState.phase,
        }),
        "[FIX] session create rejection has quiescence evidence",
      );
      throw new SupervisorError(error.code, error.message, {
        cause: error,
        details: {
          ...error.details,
          sessionCreateQuiescence: { version: 1, process: processState.phase },
        },
      });
    }
  };

  const { envelope } = parsed;

  if (driver && Object.hasOwn(envelope.payload, "isolationIntent")) {
    const intent = readOfflineIntent(envelope.payload.isolationIntent);

    receipts.isTerminalReplay(envelope, undefined, 2);
    try {
      applyFence({
        state: hostState,
        fence: envelope.fence,
        expectedRunId: handle?.runId,
        logger: fenceLog,
      });
      await requirePriorEpochRetirement(ctx, envelope);
      const outcome = await executeQualifiedProtectedCreate({
        state: hostState,
        receipts,
        registry,
        envelope,
        killGraceMs,
        signal: hostLifetime.signal,
        logger,
        trackPending(pending) {
          pendingProtectedCreates.set(pending.hostSessionId, pending);

          return () => {
            if (pendingProtectedCreates.get(pending.hostSessionId) === pending)
              pendingProtectedCreates.delete(pending.hostSessionId);
          };
        },
        qualification: {
          intent,
          ...(driver.mcp &&
          intent.policy.mcpIds.includes("maister") &&
          request.mcpServers?.length
            ? { scopedMcp: true }
            : {}),
          readCurrentCapability() {
            const capability = currentIsolationCapability(
              hostState,
              installedRelease,
              opts.verifiedIsolation,
            );

            if (!capability) return null;
            assertOfflineReady(driver, request, intent, workloadOrigin);

            return capability;
          },
        },
        async launch(admission) {
          const result = await initialize(admission);

          if (!result.application)
            throw new SupervisorError(
              "PRECONDITION",
              "Missing protected session evidence",
            );

          return result.application;
        },
      });

      if (outcome.replayed) reply.header(REPLAYED_HEADER, "true");
      reply.status(outcome.status).send(outcome.body);

      return;
    } catch (error) {
      recordProtectedPrelaunchRefusal(ctx, envelope, intent, error);
      throw error;
    }
  }

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "session.create",
    expectedRunId: handle?.runId,
    async execute() {
      const result = await initialize();

      if (result.application)
        throw new SupervisorError(
          "PRECONDITION",
          "Unexpected protected session evidence",
        );

      return result;
    },
  });
}
