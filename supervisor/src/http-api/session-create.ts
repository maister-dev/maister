import type { FastifyReply, FastifyRequest } from "fastify";
import type { AcpConnection } from "../acp-connection";
import type { SpawnSessionOptions } from "../spawn";
import type {
  ExecutorAgent,
  RuntimeObjectOutputBinding,
  StartSessionRequest,
} from "../types";
import type { WorkspaceResolution } from "../workspace-registry";
import type { HttpApiContext } from "./context";
import type { ParsedCommand } from "./types";

import { randomUUID } from "node:crypto";

import { WORKLOAD_WEB_ORIGIN_HEADER } from "../../../runtime/execution-host-address";
import { safeErrorCauseChain } from "../../../runtime/safe-error-cause";
import { createAcpConnection } from "../acp-client";
import { addressedClaudeSettings } from "../claude-tool-arbitration";
import { attachCost } from "../cost";
import { applyFence, terminateSessionProcess } from "../execution-fence";
import { workloadMcpServer } from "../mcp-workload";
import {
  MAX_TURN_WORKSPACE_VIEW_BYTES,
  readConfinedWorkspaceFile,
} from "../prompt-confinement";
import { MAX_RUNTIME_OBJECT_BYTES } from "../runtime-objects";
import { UnsettledSessionCreateError } from "../session-create-outcome";
import { spawnSession } from "../spawn";
import {
  isSupervisorError,
  legacySessionPathField,
  StartSessionRequestSchema,
  SupervisorError,
} from "../types";
import { invalidFileRefError } from "../workspace-file-root";
import { verifyWorkspaceSessionInputs } from "../workspace-input-materialization";
import { workspaceSessionMcpServers } from "../workspace-session-inputs";

import { parseCommandBody, runCommand } from "./command-runner";

async function resolveValidatedSessionWorkspace(
  ctx: HttpApiContext,
  request: StartSessionRequest,
  handle: ReturnType<HttpApiContext["workspaces"]["get"]>,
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
    outputObjectIds: ReadonlySet<string>;
  },
): Promise<SpawnSessionOptions> {
  const { sessionId, parsed, workspace, outputObjectIds } = args;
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
  const capabilityProfile = request.capabilityProfileObjectId
    ? await ctx.runtimeObjects.resolvePromptReference({
        objectId: request.capabilityProfileObjectId,
        runId: parsed.envelope.fence.runId,
        assignmentId: parsed.envelope.fence.assignmentId,
        assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
        expectedKind: "capability_profile",
      })
    : null;
  const capabilityInstructions = request.capabilityInstructionsObjectId
    ? await ctx.runtimeObjects.resolvePromptReference({
        objectId: request.capabilityInstructionsObjectId,
        runId: parsed.envelope.fence.runId,
        assignmentId: parsed.envelope.fence.assignmentId,
        assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
        expectedKind: "capability_instructions",
      })
    : null;

  return {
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
    binaryOverride: ctx.opts.spawnOverrides?.binary,
    preArgs: ctx.opts.spawnOverrides?.preArgs,
    runtimeObjectEnv: {
      capabilityProfilePath: capabilityProfile?.path,
      capabilityInstructionsPath: capabilityInstructions?.path,
      outputPaths,
      outputObjectIds: [...outputObjectIds],
    },
  };
}

async function cleanupFailedAcpHandshake(
  ctx: HttpApiContext,
  args: {
    sessionId: string;
    runId: string;
    createdByCommandId: string;
    err: unknown;
    onTerminated: () => void;
  },
): Promise<never> {
  const { sessionId, runId, createdByCommandId, err, onTerminated } = args;
  const entry = ctx.registry.get(sessionId);
  const message = err instanceof Error ? err.message : String(err);

  ctx.logger.warn({ sessionId, err: message }, "acp handshake failed");
  ctx.registry.markIntentionalShutdown(sessionId, "intentional");
  const termination = entry
    ? await terminateSessionProcess(entry, ctx.killGraceMs, ctx.logger)
    : "process_exit";

  if (termination !== "confirmed") {
    ctx.logger.error(
      {
        sessionId,
        runId,
        stage: termination,
        killGraceMs: ctx.killGraceMs,
      },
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

  if (obligation?.phase === "registered")
    ctx.hostState.releaseSessionProcess(
      obligation.commandId,
      new Date().toISOString(),
    );
  ctx.registry.remove(sessionId, "acp-handshake-failed");
  if (isSupervisorError(err)) {
    throw new SupervisorError(err.code, err.message, {
      cause: err,
      details: {
        ...err.details,
        sessionCreateFailure: {
          version: 1,
          stage: "acp_handshake",
          causeChain: safeErrorCauseChain(err),
        },
      },
    });
  }
  throw err;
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
  await attachCost({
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
    mcpServers,
    resumeSessionId: request.resumeSessionId,
    runner: request.runner,
  });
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
  // The handle's run binds the fence (`run_mismatch`) before execution; its
  // validity (`unknown_workspace` / `workspace_released`) is judged inside
  // the receipt-guarded execution, so a duplicate id replays its stored
  // outcome even after the handle was released.
  const handle = ctx.workspaces.get(request.executionWorkspaceId);

  await runCommand(ctx, {
    reply,
    parsed,
    kind: "session.create",
    expectedRunId: handle?.runId,
    execute: async () => {
      let createProcess: "not_started" | "unknown" | "terminated" =
        "not_started";

      try {
        const workspace = await resolveValidatedSessionWorkspace(
          ctx,
          request,
          handle,
        );
        const adapter = request.runner?.adapter ?? request.executor.agent;
        const claudeSettings = resolveSessionClaudeSettings(
          request,
          workspace,
          adapter,
        );
        const workloadOrigin = req.headers[WORKLOAD_WEB_ORIGIN_HEADER];
        const workspaceMcpServers = workspaceSessionMcpServers(
          ctx.hostState,
          request.executionWorkspaceId,
          request.mcpServers,
          ctx.opts.workspaceSources
            ? typeof workloadOrigin === "string"
              ? workloadOrigin
              : ""
            : undefined,
        );
        const sessionId = randomUUID();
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
        let spawned: Awaited<ReturnType<typeof spawnSession>>;

        try {
          const spawnOptions = await prepareSessionSpawn(ctx, {
            sessionId,
            parsed,
            workspace,
            outputObjectIds,
          });

          // Only the spawn itself can invalidate proof that no child started.
          createProcess = "unknown";
          spawned = await spawnSession(spawnOptions);
        } catch (error) {
          await ctx.runtimeObjects.discardPendingOutputs({
            objectIds: [...outputObjectIds],
            hostSessionId: sessionId,
          });
          throw error;
        }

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
          });
        } catch (err) {
          await cleanupFailedAcpHandshake(ctx, {
            sessionId,
            runId: workspace.runId,
            createdByCommandId: spawned.record.createdByCommandId,
            err,
            onTerminated: () => {
              createProcess = "terminated";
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
        ctx.runtimeEvents.publishSessionCreated(record);

        ctx.logger.info(
          {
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
          },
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
        if (createProcess === "unknown" || !isSupervisorError(error))
          throw error;
        ctx.logger.debug(
          {
            commandId: parsed.envelope.command.id,
            code: error.code,
            process: createProcess,
          },
          "[FIX] session create rejection has quiescence evidence",
        );
        throw new SupervisorError(error.code, error.message, {
          cause: error,
          details: {
            ...error.details,
            sessionCreateQuiescence: { version: 1, process: createProcess },
          },
        });
      }
    },
  });
}
