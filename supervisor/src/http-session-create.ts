import type { FastifyInstance } from "fastify";
import type { Logger } from "pino";
import type { AcpConnection } from "./acp-connection";
import type { CommandReceipts } from "./command-receipts";
import type { HostState } from "./host-state";
import type {
  CommandRunner,
  RegisterRoutesOptions,
} from "./http-route-helpers";
import type {
  PendingProtectedCreate,
  QualifiedProtectedCreateLaunch,
} from "./protected-create-admission";
import type { SessionRegistry } from "./registry";
import type { SupervisorRelease } from "./release-manifest";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type {
  WorkspaceRegistry,
  WorkspaceResolution,
} from "./workspace-registry";

import { randomUUID } from "node:crypto";

import { WORKLOAD_WEB_ORIGIN_HEADER } from "../../runtime/execution-host-address";
import { parseIsolationRetirement } from "../../runtime/execution-isolation";
import { safeErrorCauseChain } from "../../runtime/safe-error-cause";
import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import {
  MAX_RUNTIME_OBJECT_BYTES,
  type RuntimeObjectRegistry,
} from "./runtime-objects";
import { createAcpConnection } from "./acp-client";
import { addressedClaudeSettings } from "./claude-tool-arbitration";
import { commandReceiptPayloadV2 } from "./command-event";
import { commandRequestDigest, REPLAYED_HEADER } from "./command-receipts";
import { attachCost } from "./cost";
import { applyFence, terminateSessionProcess } from "./execution-fence";
import { HostRuntimeEventError } from "./host-runtime-errors";
import { parseCommandBody } from "./http-route-helpers";
import { workspaceIsolationKey } from "./isolation-store";
import { workloadMcpServer } from "./mcp-workload";
import {
  assertOfflineReady,
  offlineApplication,
  offlineSessionOptions,
} from "./offline-session-launch";
import {
  MAX_TURN_WORKSPACE_VIEW_BYTES,
  readConfinedWorkspaceFile,
} from "./prompt-confinement";
import {
  executeQualifiedProtectedCreate,
  readOfflineIntent,
} from "./protected-create-admission";
import {
  UnsettledSessionCreateError,
  UnstartedSessionProcessError,
} from "./session-create-outcome";
import { spawnSession } from "./spawn";
import {
  errorBody,
  httpStatusForCode,
  isSupervisorError,
  legacySessionPathField,
  type RuntimeObjectOutputBinding,
  StartSessionRequestSchema,
  SupervisorError,
} from "./types";
import { currentIsolationCapability } from "./workload-profile";
import { invalidFileRefError } from "./workspace-file-root";
import { verifyWorkspaceSessionInputs } from "./workspace-input-materialization";
import { workspaceSessionMcpServers } from "./workspace-session-inputs";

export function registerSessionCreateRoute(deps: {
  app: FastifyInstance;
  opts: RegisterRoutesOptions;
  hostState: HostState;
  registry: SessionRegistry;
  workspaces: WorkspaceRegistry;
  receipts: CommandReceipts;
  runtimeObjects: RuntimeObjectRegistry;
  runtimeEvents: RuntimeEventPublisher;
  pendingProtectedCreates: Map<string, PendingProtectedCreate>;
  hostLifetime: AbortController;
  installedRelease: SupervisorRelease | null;
  killGraceMs: number;
  producerPauseMaxMs: number;
  parkPausedProducer: (sessionId: string, pausedMs: number) => void;
  runner: CommandRunner;
  fenceLog: Logger;
  logger: Logger;
}): void {
  const {
    app,
    opts,
    hostState,
    registry,
    workspaces,
    receipts,
    runtimeObjects,
    runtimeEvents,
    pendingProtectedCreates,
    hostLifetime,
    installedRelease,
    killGraceMs,
    producerPauseMaxMs,
    parkPausedProducer,
    runner,
    fenceLog,
    logger,
  } = deps;

  app.post("/sessions", async (req, reply) => {
    const parsed = parseCommandBody(
      req.body,
      "session.create",
      StartSessionRequestSchema,
      {
        route: "POST /sessions",
        offlineIsolation: opts.offlineIsolation,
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
    const workloadOrigin = req.headers[WORKLOAD_WEB_ORIGIN_HEADER];
    const handle = workspaces.get(request.executionWorkspaceId);
    const driver = opts.offlineIsolation;

    const initialize = async (admission?: QualifiedProtectedCreateLaunch) => {
      let createProcess: "not_started" | "unknown" | "terminated" =
        "not_started";

      try {
        const resolvedWorkspace = workspaces.resolveForSession(
          request.executionWorkspaceId,
          { stepId: request.stepId },
        );
        const workspaceInputs = await verifyWorkspaceSessionInputs(
          hostState,
          request.executionWorkspaceId,
          opts.runtimeRoot,
          request.stepId,
          request.addressedPackageSkills,
        );
        const workspace: WorkspaceResolution =
          workspaceInputs === undefined
            ? resolvedWorkspace
            : { ...resolvedWorkspace, ...workspaceInputs };

        if (
          !admission &&
          hostState.isolation.hasWorkspaceHold(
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
        const adapter = request.runner?.adapter ?? request.executor.agent;
        const addressedClaude =
          workspace.ownershipKind === "host_owned" && adapter === "claude";

        if (
          (request.claudePermissions || workspace.claudeSubagent) &&
          !addressedClaude
        )
          throw new SupervisorError(
            "PRECONDITION",
            "Native Claude permissions require an addressed Claude workspace",
            {
              details: { reason: "command_invariant_conflict" },
            },
          );
        const claudeSettings = addressedClaude
          ? addressedClaudeSettings({
              permissions: request.claudePermissions,
              allowedPaths: request.hooksConfig?.pathGuard?.allowedPaths,
              skipsPermissions:
                request.runner?.permissionPolicy ===
                "dangerously_skip_permissions",
              mustArbitrate: Boolean(
                request.enforcementProfile ||
                request.readOnlySession ||
                workspace.readOnlyCheckout ||
                workspace.contextMounts?.length ||
                request.hooksConfig?.pathGuard,
              ),
            })
          : undefined;
        const workspaceMcpServers = admission
          ? undefined
          : workspaceSessionMcpServers(
              hostState,
              request.executionWorkspaceId,
              request.mcpServers,
              opts.workspaceSources
                ? typeof workloadOrigin === "string"
                  ? workloadOrigin
                  : ""
                : undefined,
            );
        const sessionId = admission?.hostSessionId ?? randomUUID();
        const outputPaths: Partial<
          Record<RuntimeObjectOutputBinding["envName"], string>
        > = {};
        const outputObjectIds = new Set<string>();
        const outputEnvironmentNames = new Set<string>();

        for (const binding of request.outputObjects ?? []) {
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
        const mcpServers = await Promise.all(
          (workspaceMcpServers ?? []).map((server) =>
            workloadMcpServer(server, opts.runtimeRoot, () => {
              applyFence({
                state: hostState,
                fence: parsed.envelope.fence,
                logger: fenceLog,
              });
            }),
          ),
        );
        let spawned: Awaited<ReturnType<typeof spawnSession>>;
        let protectedOptions:
          Awaited<ReturnType<typeof offlineSessionOptions>> | undefined;

        try {
          for (const binding of request.outputObjects ?? []) {
            const allocated = await runtimeObjects.allocateOutput({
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
              ? await runtimeObjects.resolvePromptReference({
                  objectId: request.capabilityProfileObjectId,
                  runId: parsed.envelope.fence.runId,
                  assignmentId: parsed.envelope.fence.assignmentId,
                  assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
                  expectedKind: "capability_profile",
                })
              : null;
          const capabilityInstructions =
            !admission && request.capabilityInstructionsObjectId
              ? await runtimeObjects.resolvePromptReference({
                  objectId: request.capabilityInstructionsObjectId,
                  runId: parsed.envelope.fence.runId,
                  assignmentId: parsed.envelope.fence.assignmentId,
                  assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
                  expectedKind: "capability_instructions",
                })
              : null;

          protectedOptions =
            admission && driver
              ? await offlineSessionOptions({
                  state: hostState,
                  runtimeRoot: opts.runtimeRoot,
                  objects: runtimeObjects,
                  driver,
                  request,
                  admission,
                  connectorOrigin: workloadOrigin,
                })
              : undefined;

          if (admission && !protectedOptions)
            throw new SupervisorError(
              "PRECONDITION",
              "The offline driver is unavailable",
              {
                details: { reason: "isolation_unavailable" },
              },
            );
          createProcess = "unknown";
          spawned = await spawnSession({
            sessionId,
            hostState,
            registry,
            killGraceMs,
            runtimeEventPublisher: runtimeEvents,
            request,
            workspace,
            createdBy: {
              commandId: parsed.envelope.command.id,
              assignmentId: parsed.envelope.fence.assignmentId,
              assignmentEpoch: parsed.envelope.fence.assignmentEpoch,
            },
            logger,
            producerPauseBound: {
              maxMs: producerPauseMaxMs,
              onExceeded: (pausedMs) => parkPausedProducer(sessionId, pausedMs),
            },
            ...(protectedOptions ?? {
              binaryOverride: opts.spawnOverrides?.binary,
              preArgs: opts.spawnOverrides?.preArgs,
            }),
            runtimeObjectEnv: {
              capabilityProfilePath: capabilityProfile?.path,
              capabilityInstructionsPath: capabilityInstructions?.path,
              outputPaths,
              outputObjectIds: [...outputObjectIds],
            },
          });
        } catch (error) {
          try {
            await protectedOptions?.closeMcp();
          } catch (cleanup) {
            throw new AggregateError(
              [error, cleanup],
              "Protected ACP startup and MCP cleanup failed",
            );
          } finally {
            await runtimeObjects.discardPendingOutputs({
              objectIds: [...outputObjectIds],
              hostSessionId: sessionId,
            });
          }
          throw error;
        }
        const { child, emitter, record, acpStdoutTap } = spawned;

        record.reapOnEndTurn = request.reapOnEndTurn === true;
        const wsExec = hostState.getWorkspaceExecutionState(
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
            const latest = registry.get(sessionId)?.record;

            return {
              stepId: latest?.stepId,
              nodeAttemptId: latest?.nodeAttemptId,
            };
          },
          emitter,
          logger,
          resumed: Boolean(request.resumeSessionId),
          onRecorded: (cost) => {
            const latest = registry.get(sessionId)?.record;

            if (!latest) {
              throw new Error(
                `cannot publish canonical usage for removed session ${sessionId}`,
              );
            }
            runtimeEvents.publishUsage(latest, cost);
          },
        });

        if (!child.stdin) {
          throw new SupervisorError("SPAWN", "child has no stdin for ACP");
        }

        let connection: AcpConnection;
        let acpSessionId: string;
        let capabilities: Awaited<
          ReturnType<typeof createAcpConnection>
        >["capabilities"];

        try {
          const result = await createAcpConnection({
            stdin: child.stdin,
            stdoutSource: acpStdoutTap,
            publishTextFrames(frames) {
              runtimeEvents.publishTextFrames(record, frames);
              for (const events of frames) {
                for (const event of events) {
                  if (!registry.emitCanonicallyPersisted(sessionId, event))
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
            logger,
            adapter,
            claudeSettings,
            claudeSubagent: workspace.claudeSubagent,
            model: request.runner?.model ?? request.executor.model,
            mcpServers: protectedOptions
              ? protectedOptions.mcpServersForAcp()
              : mcpServers,
            resumeSessionId: request.resumeSessionId,
            runner: request.runner,
          });

          connection = result.connection;
          acpSessionId = result.acpSessionId;
          capabilities = result.capabilities;
        } catch (err) {
          const entry = registry.get(sessionId);
          const message = err instanceof Error ? err.message : String(err);

          logger.warn({ sessionId, err: message }, "acp handshake failed");
          registry.markIntentionalShutdown(sessionId, "intentional");
          const termination = entry
            ? await terminateSessionProcess(entry, killGraceMs, logger)
            : "process_exit";

          if (termination !== "confirmed") {
            logger.error(
              {
                sessionId,
                runId: workspace.runId,
                stage: termination,
                killGraceMs,
              },
              "session-create-exit-unconfirmed",
            );
            throw new UnsettledSessionCreateError({
              runId: workspace.runId,
              sessionId,
              stage: termination,
              killGraceMs,
              cause: err,
              retainedSession: entry ?? null,
            });
          }
          createProcess = "terminated";
          const obligation = hostState
            .sessionProcessesForRun(record.runId)
            .find(
              (candidate) => candidate.commandId === record.createdByCommandId,
            );

          if (!admission && obligation?.phase === "registered")
            hostState.releaseSessionProcess(
              obligation.commandId,
              new Date().toISOString(),
            );
          registry.remove(sessionId, "acp-handshake-failed");
          if (!admission && !isSupervisorError(err)) throw err;
          const handshake = isSupervisorError(err)
            ? err
            : new SupervisorError(
                "ACP_PROTOCOL",
                "The protected ACP handshake failed",
              );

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

        registry.attachAcp(sessionId, connection, acpSessionId, capabilities);
        if (admission) return { application: offlineApplication(admission) };
        runtimeEvents.publishSessionCreated(record);

        logger.info(
          {
            sessionId,
            runId: workspace.runId,
            executionWorkspaceId: workspace.executionWorkspaceId,
            assignmentId: record.assignmentId,
            assignmentEpoch: record.assignmentEpoch,
            commandId: record.createdByCommandId,
            pid: record.pid,
            acpSessionId,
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
            acpSessionId,
            steeringSupported: capabilities.steering.supported,
          },
        };
      } catch (error) {
        if (admission && createProcess === "not_started")
          throw new UnstartedSessionProcessError(error);
        if (createProcess === "unknown" || !isSupervisorError(error))
          throw error;
        throw new SupervisorError(error.code, error.message, {
          cause: error,
          details: {
            ...error.details,
            sessionCreateQuiescence: { version: 1, process: createProcess },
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
        await runner.requirePriorEpochRetirement(envelope);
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
              {
                commandId: envelope.command.id,
                err:
                  receiptError instanceof Error
                    ? receiptError.message
                    : String(receiptError),
              },
              "protected-create-prelaunch-receipt-write-skipped",
            );
          }
        }
        throw error;
      }
    }

    await runner.runCommand({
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
  });
}
