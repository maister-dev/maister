import type { HostState } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { Logger } from "pino";
import type { WorkspaceResolution } from "./workspace-registry";
import { nativeAdapterLaunch } from "./native-adapter-launch";
import { workspaceAdapterEnvironment } from "./workspace-adapter-environment";
import { protectWorkspaceProcess } from "./workspace-read-only-process";
import type { Readable } from "node:stream";
import type { SessionRegistry } from "./registry";

import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";

import { safeErrorCauseChain } from "../../runtime/safe-error-cause";
import { claudeContextWindow } from "../../runtime/acp-context";

import { workloadAnthropicCredential } from "./workload-provider-credential";
import { preparePackageSkillHome } from "./package-skill-home";
import { prepareProducerFiles, type ProducerFiles } from "./producer-files";
import { HostRuntimeEventError } from "./host-runtime-errors";
import { producerPressure, type ProducerPauseBound } from "./producer-pressure";
import { captureAcpFrames, reserveOutputProducer } from "./bounded-acp-stream";
import {
  type ContextMount,
  SupervisorError,
  type SessionRecord,
  type StartSessionRequest,
} from "./types";
import { getAdapterRuntime, resolveAdapterBinary } from "./adapter-registry";
import { effectiveStartSessionRequest } from "./runner-provisioner";
import { claudeModelOptions } from "./claude-tool-arbitration";
import { UnstartedSessionProcessError } from "./session-create-outcome";
import { UnsettledSessionCreateError } from "./session-create-outcome";
import { attachHeartbeat } from "./heartbeat";
import {
  signalOwnedSessionProcess,
  requestOwnedSessionTermination,
  terminateSessionProcess,
} from "./execution-fence";
import { readHostProcessContext } from "./session-process-context";
import {
  SESSION_PROCESS_GATE_PATH,
  sessionGateEnvironment,
  startGatedSessionProcess,
} from "./session-process-ownership";
import { isSupervisorError } from "./types";

type RuntimeObjectEnvName =
  | "MAISTER_OUTPUT_FILE"
  | "MAISTER_PLAN_DOCUMENT_FILE"
  | "MAISTER_PLAN_REVIEW_FILE";
type RuntimeObjectEnvPaths = Partial<Record<RuntimeObjectEnvName, string>>;

export type SpawnSessionOptions = (
  | { hostState: HostState; registry: SessionRegistry; killGraceMs: number }
  | { hostState?: undefined; registry?: undefined; killGraceMs?: undefined }
) & {
  sessionId: string;
  runtimeEventPublisher?: RuntimeEventPublisher;
  request: StartSessionRequest;
  // ADR-166: every run-dir path and the cwd come from the resolved workspace
  // (the adopted handle) — the single path-derivation site.
  workspace: WorkspaceResolution;
  // ADR-166: the `session.create` command (and its fence) this session is
  // spawned by — stamped on the record for the `GET /sessions` projection and
  // the lower-epoch eviction.
  createdBy: {
    commandId: string;
    assignmentId: string;
    assignmentEpoch: number;
  };
  logger: Logger;
  // ADR-183: parks a producer whose frames stay paused by outbox pressure.
  producerPauseBound?: ProducerPauseBound;
  binaryOverride?: string;
  preArgs?: string[];
  runtimeObjectEnv?: {
    capabilityProfilePath?: string;
    capabilityInstructionsPath?: string;
    outputPaths?: RuntimeObjectEnvPaths;
    outputObjectIds?: string[];
  };
};

export type SpawnSessionResult = {
  child: ChildProcess;
  emitter: EventEmitter;
  record: SessionRecord;
  logPath: string;
  logStream: WriteStream;
  acpStdoutTap: Readable;
};

// The request fields the child environment is layered from. The model-catalog
// the subset rather than a full StartSessionRequest.
export type ChildEnvRequest = Pick<
  StartSessionRequest,
  "executor" | "adapterLaunch" | "enforcementProfile"
>;

export function buildChildEnv(
  request: ChildEnvRequest,
  opts: {
    hostEnvironment?: NodeJS.ProcessEnv;
    contextMounts?: ContextMount[];
    capabilityProfilePath?: string;
    capabilityInstructionsPath?: string;
    outputPaths?: RuntimeObjectEnvPaths;
  } = {},
): NodeJS.ProcessEnv {
  // ADR-166: mounts come from the resolved workspace (the adopted handle) —
  // the request body never carries a path.
  const contextMounts = opts.contextMounts;
  const toolPolicy = request.enforcementProfile;
  const directClaudeTools =
    request.executor.agent === "claude" &&
    toolPolicy?.enforcedClasses.includes("tools") &&
    toolPolicy.tools &&
    !toolPolicy.tools.allow.includes("ToolSearch");
  const modelOptions =
    request.executor.agent === "claude"
      ? claudeModelOptions(request.executor.model)
      : {};

  const hostEnv = opts.hostEnvironment ?? process.env;
  const credentialRoot = process.env.MAISTER_WORKLOAD_CREDENTIAL_ROOT;
  const anthropicKey =
    request.executor.agent === "claude" &&
    credentialRoot &&
    !hostEnv.ANTHROPIC_API_KEY &&
    !hostEnv.ANTHROPIC_AUTH_TOKEN &&
    !request.executor.env?.ANTHROPIC_API_KEY &&
    !request.executor.env?.ANTHROPIC_AUTH_TOKEN &&
    !request.adapterLaunch?.env?.ANTHROPIC_API_KEY &&
    !request.adapterLaunch?.env?.ANTHROPIC_AUTH_TOKEN &&
    !hostEnv.ANTHROPIC_BASE_URL &&
    !request.executor.env?.ANTHROPIC_BASE_URL &&
    !request.adapterLaunch?.env?.ANTHROPIC_BASE_URL
      ? workloadAnthropicCredential(credentialRoot)
      : undefined;

  return {
    ...Object.fromEntries(
      Object.entries(hostEnv).filter(
        ([name]) =>
          name !== "MAISTER_WORKLOAD_CREDENTIAL_ROOT" &&
          !name.startsWith("MAISTER_MCP_SECRET_") &&
          name !== "MAISTER_PROJECT_TOKEN" &&
          name !== "MAISTER_ACCESS_TOKEN",
      ),
    ),
    ...(anthropicKey ? { ANTHROPIC_API_KEY: anthropicKey } : {}),
    ...(request.executor.env ?? {}),
    ...(request.adapterLaunch?.env ?? {}),
    ...(opts.capabilityProfilePath
      ? { MAISTER_CAPABILITY_PROFILE_PATH: opts.capabilityProfilePath }
      : {}),
    ...(opts.capabilityInstructionsPath
      ? {
          MAISTER_CAPABILITY_INSTRUCTIONS_PATH: opts.capabilityInstructionsPath,
        }
      : {}),
    // ADR-157 (D8b): self-describing JSON array of the request's mounts — a
    // `:`-joined path list would drop the slug and the resolved commit, the two
    // fields a consumer wants. Request-derived like MAISTER_CAPABILITY_PROFILE_PATH
    // above, never an executor.env overload. Omitted entirely when the session has
    // no mounts (never an empty array). Reaches the ACP child ONLY — cli/check
    // children run under the ADR-153 allow-list, which excludes this var.
    ...(contextMounts && contextMounts.length > 0
      ? { MAISTER_CONTEXT_REPOS: JSON.stringify(contextMounts) }
      : {}),
    ...(opts.outputPaths ?? {}),
    // Deferred MCP tools require ToolSearch, which the strict profile can deny.
    ...(directClaudeTools ? { ENABLE_TOOL_SEARCH: "false" } : {}),
    // The declared model wins over inherited, runner and adapter environment.
    ...(modelOptions.model ? { ANTHROPIC_MODEL: modelOptions.model } : {}),
  };
}

export async function spawnSession(
  opts: SpawnSessionOptions,
): Promise<SpawnSessionResult> {
  let nativeChild: ChildProcess | undefined;

  try {
    const { sessionId, logger } = opts;
    const workspace = opts.workspace;
    const request = effectiveStartSessionRequest(opts.request, {
      readOnlyCheckout: workspace.readOnlyCheckout,
      hasContextMounts: Boolean(workspace.contextMounts?.length),
    });
    const adapterRuntime = getAdapterRuntime(request.executor.agent);
    const binaryResolution = resolveAdapterBinary({
      adapter: request.executor.agent,
      testOverride: opts.binaryOverride,
    });
    const binary = binaryResolution.binary;

    // Each incarnation owns an exclusive raw log. Reusing a step's append file
    // would interleave producers and invalidate captured segment byte offsets.
    const logPath = join(dirname(workspace.logPath), `${sessionId}.log`);

    await mkdir(dirname(logPath), { recursive: true });
    const seedMonotonicId = 0;
    // M42 (ADR-114): a single-session run omits sessionName → "default".
    const sessionName = request.sessionName ?? "default";

    const args: string[] = [
      ...adapterRuntime.defaultArgs,
      ...(opts.preArgs ?? []),
    ];

    if (request.adapterLaunch?.preArgs) {
      args.push(...request.adapterLaunch.preArgs);
    }

    // Resume is performed at the ACP protocol level via session/resume (see
    // createAcpConnection), NOT a CLI flag: both claude-agent-acp and codex-acp
    // ignore `--resume` on argv. request.resumeSessionId still drives the cost
    // `resumed` marker below and is forwarded to createAcpConnection.

    if (request.adapterLaunch?.postArgs) {
      args.push(...request.adapterLaunch.postArgs);
    }

    const childEnv = buildChildEnv(request, {
      hostEnvironment:
        workspace.ownershipKind === "host_owned"
          ? workspaceAdapterEnvironment(adapterRuntime.id, process.env)
          : undefined,
      contextMounts: workspace.contextMounts,
      capabilityProfilePath: opts.runtimeObjectEnv?.capabilityProfilePath,
      capabilityInstructionsPath:
        opts.runtimeObjectEnv?.capabilityInstructionsPath,
      outputPaths: opts.runtimeObjectEnv?.outputPaths,
    });
    Object.assign(childEnv, await preparePackageSkillHome(request, workspace));
    const nativeLaunch = await protectWorkspaceProcess(workspace, nativeAdapterLaunch(binary, args));

    logger.info(
      {
        sessionId,
        agent: request.executor.agent,
        adapter: adapterRuntime.id,
        addressedPackageSkillCount: request.addressedPackageSkills?.length,
        binary,
        binarySource: binaryResolution.source,
        binaryOverrideEnv: binaryResolution.overrideEnv ?? null,
        model: request.executor.model,
        cwd: workspace.cwd,
        executionWorkspaceId: workspace.executionWorkspaceId,
        resume: Boolean(request.resumeSessionId),
        runnerId: opts.request.runner?.runnerId ?? null,
        runnerProvider: opts.request.runner?.provider.kind ?? null,
        permissionPolicy: opts.request.runner?.permissionPolicy ?? null,
        hasEnv: Boolean(
          request.executor.env && Object.keys(request.executor.env).length > 0,
        ),
        envKeys: Object.keys(request.executor.env ?? {}).sort(),
        hasAdapterEnv: Boolean(
          request.adapterLaunch?.env &&
          Object.keys(request.adapterLaunch.env).length > 0,
        ),
        adapterEnvKeys: Object.keys(request.adapterLaunch?.env ?? {}).sort(),
        hasCapabilityProfile: Boolean(
          opts.runtimeObjectEnv?.capabilityProfilePath,
        ),
        hasCapabilityInstructions: Boolean(
          opts.runtimeObjectEnv?.capabilityInstructionsPath,
        ),
        runtimeOutputEnvNames: Object.keys(
          opts.runtimeObjectEnv?.outputPaths ?? {},
        ).sort(),
      },
      "spawn",
    );

    const releaseOutputProducer = reserveOutputProducer();
    let logStream: WriteStream;
    let producerFiles: ProducerFiles | undefined;

    try {
      if (opts.hostState)
        producerFiles = prepareProducerFiles({
          state: opts.hostState,
          walletId: opts.createdBy.commandId,
          sessionId,
          logPath,
        });
      logStream = createWriteStream(logPath, { flags: "wx", mode: 0o600 });
      await once(logStream, "open");
    } catch (error) {
      producerFiles?.abandonUnstarted();
      releaseOutputProducer();
      if (error instanceof HostRuntimeEventError) throw error;
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "session output log could not be opened",
        {
          cause: error,
          details: {
            reason: "required_output_incomplete",
            outputFailure: "producer_output_storage",
          },
        },
      );
    }
    // Every asynchronous preparation precedes this durable fence read. Native
    // spawn and registry publication below share this uninterrupted call stack.
    const current = opts.hostState?.getFence(workspace.runId);

    if (
      opts.hostState &&
      (current?.epoch !== opts.createdBy.assignmentEpoch ||
        current.assignmentId !== opts.createdBy.assignmentId)
    ) {
      logStream.end();
      producerFiles?.abandonUnstarted();
      releaseOutputProducer();
      throw new SupervisorError(
        "FENCED",
        "Session creation belongs to a superseded assignment",
        {
          details: {
            reason: "assignment_fenced",
            runId: workspace.runId,
            commandEpoch: opts.createdBy.assignmentEpoch,
            ...(current ? { hostEpoch: current.epoch } : {}),
          },
        },
      );
    }
    const processContext = opts.hostState
      ? readHostProcessContext()
      : undefined;
    let child: ChildProcess;

    try {
      child = opts.hostState
        ? spawn(process.execPath, [SESSION_PROCESS_GATE_PATH], {
            cwd: workspace.cwd,
            env: sessionGateEnvironment(),
            detached: process.platform !== "win32",
            stdio: ["pipe", "pipe", "inherit", "ipc"],
          })
        : spawn(nativeLaunch.binary, nativeLaunch.arguments, {
            cwd: workspace.cwd,
            env: childEnv,
            stdio: ["pipe", "pipe", "inherit"],
          });
    } catch (error) {
      logStream.end();
      producerFiles?.abandonUnstarted();
      releaseOutputProducer();
      throw error;
    }
    nativeChild = child;

    if (child.pid === undefined)
      await new Promise<void>((resolveP, rejectP) => {
        const onError = (err: Error) => {
          child.off("spawn", onSpawn);
          logStream.end();
          producerFiles?.abandonUnstarted();
          releaseOutputProducer();
          logger.warn(
            {
              sessionId,
              agent: request.executor.agent,
              errno: (err as NodeJS.ErrnoException).code,
            },
            "spawn-failed",
          );
          rejectP(
            child.pid === undefined
              ? new UnstartedSessionProcessError(err)
              : new SupervisorError(
                  "SPAWN",
                  "Agent process startup failed without confirmed retirement",
                  { cause: err },
                ),
          );
        };
        const onSpawn = () => {
          child.off("error", onError);
          resolveP();
        };

        child.once("error", onError);
        child.once("spawn", onSpawn);
      });

    const pid = child.pid;

    if (pid === undefined) {
      logStream.end();
      producerFiles?.abandonUnstarted();
      releaseOutputProducer();
      throw new SupervisorError("SPAWN", "child has no pid after spawn");
    }

    const record: SessionRecord = {
      sessionId,
      ...(opts.hostState ? { processGroup: pid, processContext } : {}),
      adapter: adapterRuntime.id,
      contextWindowAdvisory:
        claudeContextWindow({
          adapter: adapterRuntime.id,
          providerKind: request.runner?.provider.kind ?? null,
          configured: request.runner?.env?.CLAUDE_CODE_MAX_CONTEXT_TOKENS,
        }).windowAdvisory ?? undefined,
      runId: workspace.runId,
      projectSlug: workspace.projectSlug,
      stepId: request.stepId,
      nodeAttemptId: request.nodeAttemptId,
      sessionName,
      status: "live",
      pid,
      startedAt: new Date().toISOString(),
      logPath,
      worktreePath: workspace.cwd,
      repoPath: workspace.repoPath,
      confineRoot: workspace.confineRoot,
      executionWorkspaceId: workspace.executionWorkspaceId,
      assignmentId: opts.createdBy.assignmentId,
      assignmentEpoch: opts.createdBy.assignmentEpoch,
      createdByCommandId: opts.createdBy.commandId,
      monotonicId: seedMonotonicId,
      // M34 (ADR-090 L1): session-scoped read-only permission arbitration.
      readOnlySession: request.readOnlySession === true,
      agentKind: request.agentKind ?? "code_delivery",
      // B1 (execution-policy permissions=auto_approve): inline L3 auto-approve.
      autoApprovePermissions: request.autoApprovePermissions === true,
      // ADR-108 (M40): arm the universal guardrail interceptor with the web tier's
      // resolved rule set. Counters start fresh (in-memory only; a resume rebuilds
      // this record, so a resumed run counts from zero).
      hooksConfig: request.hooksConfig,
      // ADR-130: arm the capability_guard interceptor with the web-derived profile.
      // Counters start fresh (in-memory; a resume rebuilds this record from zero).
      enforcementProfile: request.enforcementProfile,
      // ADR-157: arm the unconditional read-only mount guard + the prompt preamble
      // with the mounts the web tier materialized for this session.
      contextMounts: workspace.contextMounts,
      runtimeOutputObjectIds: opts.runtimeObjectEnv?.outputObjectIds,
      workspacePackageInstructions: workspace.packageInstructions,
      capabilityDenyCount: 0,
      capabilityPendingWriteIds: new Set<string>(),
      repeatCount: 0,
      turnsSinceProgress: 0,
      // Failed synchronous setup can still be retired through its provisional
      // registry entry; full frame capture replaces this before the next yield.
      outputDrained: Promise.resolve(),
    };
    const emitter = new EventEmitter();

    emitter.setMaxListeners(0);
    if (opts.registry) {
      opts.registry.register(record, child, emitter, {
        runtimeEventPublisher: opts.runtimeEventPublisher,
      });
      attachHeartbeat({
        sessionId,
        child,
        registry: opts.registry,
        logger,
        hostState: opts.hostState,
      });
    }

    try {
      opts.hostState?.bindProducerSession(record.createdByCommandId, sessionId);
    } catch (error) {
      signalOwnedSessionProcess({ child, record }, "SIGKILL");
      logStream.end();
      releaseOutputProducer();
      throw error;
    }
    if (!child.stdout) {
      releaseOutputProducer();
      signalOwnedSessionProcess({ child, record }, "SIGKILL");
      throw new SupervisorError("SPAWN", "child has no stdout for ACP");
    }
    let drained: () => void = () => {};

    record.outputDrained = new Promise<void>((resolve) => {
      drained = resolve;
    });
    const pressure = opts.hostState
      ? producerPressure(
          opts.hostState,
          record,
          producerFiles,
          opts.producerPauseBound,
          logger,
        )
      : undefined;
    let outputTap: Readable | null = null;

    record.stopOutputForTeardown = () => {
      record.outputTeardownStarted = true;
      pressure?.beginTeardown();
      outputTap?.resume();
    };
    child.once("exit", () => record.stopOutputForTeardown?.());
    record.abortOutput = (error) => {
      if (record.outputFailure) return;
      record.outputFailure = {
        code: error.code,
        message: error.message,
        details: error.details,
      };
      logger.error(
        {
          sessionId,
          runId: record.runId,
          adapter: adapterRuntime.id,
          commandId: record.activePromptCommandId ?? record.createdByCommandId,
          reason: error.details?.reason,
          outputFailure: error.details?.outputFailure,
          acpMethod: error.details?.acpMethod,
          acpMessageKind: error.details?.acpMessageKind,
        },
        "producer-output-incomplete",
      );
      pressure?.beginTeardown();
      requestOwnedSessionTermination({ child, record }, "SIGKILL", logger);
      child.stdout?.destroy();
    };
    const acpStdoutTap = captureAcpFrames({
      source: child.stdout,
      onStorageFailure: opts.hostState?.reportRuntimeStorageFailure,
      storageAvailable: opts.hostState?.runtimeStorageAvailable,
      beforeFrame: pressure?.beforeFrame,
      maxSliceFrames: pressure?.maxSliceFrames,
      beforeWrite: pressure?.beforeWrite,
      spoolPath: producerFiles?.spoolPath,
      onSpoolBytes: producerFiles?.recordSpoolBytes,
      onLogBytes: producerFiles?.recordLogBytes,
      shouldDrain: pressure?.shouldDrain,
      onSegment: opts.runtimeEventPublisher
        ? (segment) =>
            opts.runtimeEventPublisher?.publishStdoutSegment(record, segment)
        : undefined,
      directory: dirname(logPath),
      log: logStream,
      onFailure(error) {
        record.abortOutput?.(error);
      },
      onDrained() {
        try {
          producerFiles?.finish();
        } finally {
          releaseOutputProducer();
          drained();
        }
      },
    });

    outputTap = acpStdoutTap;
    record.drainSessionOutput = () => acpStdoutTap.resume();
    acpStdoutTap.on("error", (error: unknown) => {
      // The capture owner already records the structured output failure and
      // terminates its producer. A pre-handshake failure still needs an event
      // receiver before an ACP reader has been installed.
      logger.warn(
        {
          sessionId,
          error: error instanceof Error ? error.name : typeof error,
        },
        "session-bootstrap-output-failed",
      );
    });

    if (opts.hostState) {
      try {
        await startGatedSessionProcess({
          child,
          record,
          state: opts.hostState,
          registry: opts.registry,
          binary: nativeLaunch.binary,
          arguments: nativeLaunch.arguments,
          environment: childEnv,
          logger,
        });
      } catch (cause) {
        logger.error(
          {
            runId: record.runId,
            sessionId,
            commandId: record.createdByCommandId,
            stage: "gate_start",
            causeChain: safeErrorCauseChain(cause),
          },
          "session-bootstrap-gate-failed",
        );
        const entry = opts.registry.get(sessionId);

        opts.registry.markIntentionalShutdown(sessionId, "intentional");
        const termination = entry
          ? await terminateSessionProcess(entry, opts.killGraceMs, logger)
          : "process_exit";

        if (termination !== "confirmed")
          throw new UnsettledSessionCreateError({
            runId: record.runId,
            sessionId,
            stage: termination,
            killGraceMs: opts.killGraceMs,
            cause,
            retainedSession: entry ?? null,
          });
        const obligation = opts.hostState
          .sessionProcessesForRun(record.runId)
          .find(
            (candidate) => candidate.commandId === record.createdByCommandId,
          );

        if (obligation?.phase === "registered")
          opts.hostState.releaseSessionProcess(
            record.createdByCommandId,
            new Date().toISOString(),
          );
        throw new SupervisorError(
          isSupervisorError(cause) ? cause.code : "SPAWN",
          isSupervisorError(cause)
            ? cause.message
            : "The session gate failed before its ACP handshake",
          {
            cause,
            details: {
              ...(isSupervisorError(cause) ? cause.details : {}),
              sessionCreateQuiescence: { version: 1, process: "terminated" },
            },
          },
        );
      }
    }

    return {
      child,
      emitter,
      record,
      logPath,
      logStream,
      acpStdoutTap,
    };
  } catch (error) {
    if (nativeChild) throw error;
    throw new UnstartedSessionProcessError(error);
  }
}
