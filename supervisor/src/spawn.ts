import type { HostState } from "./host-state";
import type { RuntimeEventPublisher } from "./runtime-event-publisher";
import type { Logger } from "pino";
import type { WorkspaceResolution } from "./workspace-registry";
import type { Readable } from "node:stream";
import type { SessionRegistry } from "./registry";
import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { PackageSkillTreeWitness } from "../../runtime/package-skill-tree";
import type { ProtectedSessionHome } from "./protected-session-home";
import type { ProtectedMcpAuthority } from "./protected-mcp-authority";
import type { ProtectedCapabilityCompanions } from "./protected-capability-companions";
import type { IsolationProcessScope } from "./isolation-store";
import type {
  OwnedDarwinSessionProcess,
  SessionProcess,
} from "./session-process";
import type { DarwinOwnedSessionTransport } from "./session-process-transport";

import { conversationLogger } from "./private-log-fields";
import { spawn, type ChildProcess } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import os from "node:os";
import { dirname, join } from "node:path";

import { safeErrorCauseChain } from "../../runtime/safe-error-cause";
import { claudeContextWindow } from "../../runtime/acp-context";
import { canonicalCommandJson } from "../../runtime/command-json";
import {
  ConversationSessionSchema,
  isConversationIsolation,
} from "../../runtime/conversation-session";
import { parseIsolationIntent } from "../../runtime/execution-isolation";

import { protectWorkspaceProcess } from "./workspace-read-only-process";
import {
  nativeEnvironment,
  prepareProtectedCodexEnvironment,
  protectedCodexChildEnvironment,
  validateProtectedCodexEnvironment,
  workspaceAdapterEnvironment,
  type PreparedProtectedCodexEnvironment,
} from "./workspace-adapter-environment";
import { assertProtectedCapabilityCompanions } from "./protected-capability-companions";
import { nativeAdapterLaunch } from "./native-adapter-launch";
import { workloadAnthropicCredential } from "./workload-provider-credential";
import { captureWorkspaceFileRoot } from "./workspace-file-root";
import {
  packageSessionInstructions,
  preparePackageSkillHome,
  prepareProtectedCodexSkills,
} from "./package-skill-home";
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
import {
  effectiveStartSessionRequest,
  provisionProtectedCodexRequest,
} from "./runner-provisioner";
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
import {
  createOwnedDarwinSessionProcess,
  isOwnedDarwinSessionProcess,
} from "./session-process";
import {
  assertProtectedSpawnOwner,
  assertProtectedSpawnRegistration,
  ownsProtectedTransport,
  rejectProtectedSpawn,
} from "./protected-session-spawn";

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
  conversationLaunch?: Readonly<{
    intent: IsolationIntent;
    workspaceGeneration: number;
    verify: () => Promise<void>;
    start: () => Promise<DarwinOwnedSessionTransport>;
  }>;
  protectedLaunch?: ProtectedCodexLaunchContext;
  verifyProtectedLaunch?: (
    launch: ProtectedCodexSessionLaunch,
  ) => void | Promise<void>;
  startProtected?: (
    launch: ProtectedCodexSessionLaunch,
  ) => Promise<DarwinOwnedSessionTransport>;
  runtimeObjectEnv?: {
    capabilityProfilePath?: string;
    capabilityInstructionsPath?: string;
    outputPaths?: RuntimeObjectEnvPaths;
    outputObjectIds?: string[];
  };
};

export type SpawnSessionResult<Child extends SessionProcess = SessionProcess> =
  {
    child: Child;
    emitter: EventEmitter;
    record: SessionRecord;
    logPath: string;
    logStream: WriteStream;
    acpStdoutTap: Readable;
  };

export type ProtectedCodexLaunchContext = Readonly<{
  intent: IsolationIntent;
  workspaceGeneration: number;
  approvedAdapterEnvironment: Readonly<Record<string, string>>;
  home: ProtectedSessionHome;
  companions?: ProtectedCapabilityCompanions;
  mcp?: ProtectedMcpAuthority;
}>;

export type ProtectedCodexSessionLaunch = Readonly<{
  request: StartSessionRequest;
  projectedPackageSkills?: readonly PackageSkillTreeWitness[];
  childEnv: Readonly<Record<string, string>>;
  home: PreparedProtectedCodexEnvironment;
  companions?: ProtectedCapabilityCompanions;
  scopedMcp?: true;
}>;

type ProtectedPreparationOptions = Pick<
  SpawnSessionOptions,
  | "request"
  | "workspace"
  | "createdBy"
  | "runtimeObjectEnv"
  | "binaryOverride"
  | "preArgs"
  | "logger"
>;

function protectedLaunchUnavailable(
  message: string,
  cause?: unknown,
): SupervisorError {
  return new SupervisorError("PRECONDITION", message, {
    cause,
    details: { reason: "isolation_unavailable" },
  });
}

function approvedSessionIntent(value: IsolationIntent): IsolationIntent {
  try {
    return parseIsolationIntent(value);
  } catch (cause) {
    throw protectedLaunchUnavailable(
      "Protected session intent could not be verified",
      cause,
    );
  }
}

function assertProtectedCodexTarget(
  opts: ProtectedPreparationOptions,
  context: ProtectedCodexLaunchContext,
  intent: IsolationIntent,
): void {
  const { owner, target, policy } = intent;
  const workspace = opts.workspace;

  if (
    owner.kind !== "acp_session" ||
    owner.commandId !== opts.createdBy.commandId ||
    owner.runId !== workspace.runId ||
    owner.assignmentId !== opts.createdBy.assignmentId ||
    owner.assignmentEpoch !== opts.createdBy.assignmentEpoch ||
    owner.slot !== (opts.request.sessionName ?? "default") ||
    workspace.ownershipKind !== "host_owned" ||
    target.workspace?.id !== workspace.executionWorkspaceId ||
    target.workspace.generation !== context.workspaceGeneration ||
    opts.request.executionWorkspaceId !== workspace.executionWorkspaceId ||
    Date.parse(intent.expiresAt) <= Date.now()
  )
    throw protectedLaunchUnavailable(
      "Protected session belongs to another workspace or assignment",
    );

  const servers = opts.request.mcpServers ?? [];
  const facadeServers = servers.filter(
    (server) => server.platformOrigin === "maister_facade",
  );
  const httpServers = servers.filter(
    (server) => server.platformOrigin !== "maister_facade",
  );
  const validHttpServers =
    httpServers.length === 0 ||
    (policy.network === "allowlist" &&
      httpServers.every((server) => {
        if (
          server.transport !== "http" ||
          server.platformOrigin !== undefined ||
          server.command !== undefined ||
          server.args !== undefined ||
          server.distribution !== undefined ||
          server.headers !== undefined ||
          server.env !== undefined ||
          server.bearerTokenEnv !== undefined ||
          typeof server.url !== "string" ||
          !URL.canParse(server.url)
        )
          return false;
        const parsed = new URL(server.url);
        return (
          parsed.protocol === "https:" &&
          parsed.username === "" &&
          parsed.password === "" &&
          parsed.hash === ""
        );
      }));
  const validNetwork =
    (policy.network === "none" &&
      policy.serviceIds.length === 0 &&
      policy.destinationIds.length === 0) ||
    (policy.network === "allowlist" &&
      (policy.serviceIds.length > 0 || policy.destinationIds.length > 0));

  if (
    !validNetwork ||
    [
      policy.toolIds,
      policy.readOnlyRootIds,
      policy.writableRootIds,
      policy.hardLimits,
    ].some((grants) => grants.length > 0) ||
    (workspace.readOnlyCheckout === true) !==
      (policy.workspace === "repo_read") ||
    (workspace.repoPath !== undefined) !== (policy.workspace !== "none") ||
    !validHttpServers ||
    (context.mcp
      ? !context.mcp.isOwnerCurrent() ||
        canonicalCommandJson(context.mcp.intent) !== canonicalCommandJson(intent) ||
        facadeServers.length !== 1 ||
        policy.mcpIds.length !== 1 || policy.mcpIds[0] !== "maister"
      : Boolean(facadeServers.length || policy.mcpIds.length)) ||
    opts.request.packageSkillView !== undefined ||
    workspace.contextMounts?.length ||
    opts.request.autoApprovePermissions === true ||
    opts.request.outputObjects?.length ||
    opts.runtimeObjectEnv?.capabilityInstructionsPath ||
    opts.runtimeObjectEnv?.capabilityProfilePath ||
    opts.runtimeObjectEnv?.outputObjectIds?.length ||
    Object.keys(opts.runtimeObjectEnv?.outputPaths ?? {}).length ||
    opts.binaryOverride !== undefined ||
    opts.preArgs?.length
  )
    throw protectedLaunchUnavailable(
      "Protected offline Codex does not support the requested companion grants",
    );
}

async function protectedCodexHome(
  context: ProtectedCodexLaunchContext,
  intent: IsolationIntent,
  request: StartSessionRequest,
): Promise<PreparedProtectedCodexEnvironment> {
  const { home } = context;
  const owner = intent.owner;

  if (owner.kind !== "acp_session")
    throw protectedLaunchUnavailable(
      "Protected Codex requires an ACP session owner",
    );
  if (home.kind === "fresh") {
    if (
      request.resumeSessionId !== undefined ||
      home.owner.originCommandId !== owner.commandId
    )
      throw protectedLaunchUnavailable(
        "Protected Codex requires the accepted fresh home owner",
      );

    return prepareProtectedCodexEnvironment(
      home.owner,
      context.approvedAdapterEnvironment,
    );
  }

  const { original } = home;

  if (
    !request.resumeSessionId ||
    home.acpSessionId !== request.resumeSessionId ||
    original.owner.kind !== "acp_session" ||
    original.owner.commandId !== home.prepared.owner.originCommandId ||
    original.owner.commandId === owner.commandId ||
    home.checkpointCommandId === owner.commandId ||
    original.owner.runId !== owner.runId ||
    !(
      (original.owner.assignmentId === owner.assignmentId &&
        original.owner.assignmentEpoch === owner.assignmentEpoch) ||
      (original.owner.assignmentId !== owner.assignmentId &&
        original.owner.assignmentEpoch < owner.assignmentEpoch)
    ) ||
    original.owner.slot !== owner.slot ||
    original.target.hostKey !== intent.target.hostKey ||
    original.target.storeId !== intent.target.storeId ||
    original.target.workspace?.id !== intent.target.workspace?.id ||
    original.target.workspace?.generation !==
      intent.target.workspace?.generation ||
    original.policyDigest !== intent.policyDigest ||
    original.authorityDigest !== intent.authorityDigest ||
    canonicalCommandJson(home.prepared.approvedVariables) !==
      canonicalCommandJson(context.approvedAdapterEnvironment)
  )
    throw protectedLaunchUnavailable(
      "Protected Codex resume does not match its retained home evidence",
    );

  return home.prepared;
}

/** Prepare protected state without starting an adapter or opening the legacy launcher. */
export async function prepareProtectedCodexSessionLaunch(
  opts: ProtectedPreparationOptions,
  context: ProtectedCodexLaunchContext,
): Promise<ProtectedCodexSessionLaunch> {
  const intent = approvedSessionIntent(context.intent);
  const approved = Object.freeze({ ...context.approvedAdapterEnvironment });
  const { companions } = context;

  assertProtectedCodexTarget(opts, context, intent);
  assertProtectedCapabilityCompanions(opts.request, companions);
  const { mcpServers: _mcpServers, ...adapterRequest } = opts.request;
  const request = provisionProtectedCodexRequest(adapterRequest, approved);
  const home = await protectedCodexHome(
    { ...context, approvedAdapterEnvironment: approved },
    intent,
    request,
  );

  await validateProtectedCodexEnvironment(home, home.environment);
  const configRoot = home.directories.find(
    ({ path }) => path === home.environment.CODEX_HOME,
  );

  if (!configRoot)
    throw protectedLaunchUnavailable(
      "Protected Codex configuration home is unavailable",
    );

  await prepareProtectedCodexSkills(request, opts.workspace, configRoot);
  const skills = opts.workspace.addressedPackageSkills;
  const projectedPackageSkills = skills?.some((skill) => skill.source)
    ? Object.freeze(
        skills.map(({ slug, treeDigest }) =>
          Object.freeze({ slug, treeDigest }),
        ),
      )
    : undefined;
  const assembled = buildChildEnv(request, {
    hostEnvironment: home.environment,
    capabilityProfilePath: companions?.profile.path,
    capabilityInstructionsPath: companions?.instructions.path,
  });

  await validateProtectedCodexEnvironment(home, assembled, companions);
  opts.logger.debug(
    {
      commandId: opts.createdBy.commandId,
      runId: opts.workspace.runId,
      resume: context.home.kind === "resume",
    },
    "protected-codex-environment-prepared",
  );

  return Object.freeze({
    request,
    ...(projectedPackageSkills && { projectedPackageSkills }),
    childEnv: protectedCodexChildEnvironment(home, companions),
    home,
    companions,
    ...(context.mcp && { scopedMcp: true }),
  });
}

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

  const layers = [
    opts.hostEnvironment ?? process.env,
    request.executor.env ?? {},
    request.adapterLaunch?.env ?? {},
  ];
  const environment = Object.fromEntries(
    layers.flatMap((layer) =>
      Object.entries(nativeEnvironment(layer)).filter(
        ([name]) =>
          !/^MAISTER_(?:WORKLOAD_CREDENTIAL_ROOT$|MCP_SECRET_|PROJECT_TOKEN$|ACCESS_TOKEN$)/iu.test(
            name,
          ),
      ),
    ),
  );
  const credentialRoot = process.env.MAISTER_WORKLOAD_CREDENTIAL_ROOT;
  const anthropicKey =
    request.executor.agent === "claude" &&
    credentialRoot &&
    !Object.keys(environment).some((key) =>
      /^ANTHROPIC_(?:API_KEY|AUTH_TOKEN|BASE_URL)$/iu.test(key),
    )
      ? workloadAnthropicCredential(credentialRoot)
      : undefined;

  return {
    ...environment,
    ...(anthropicKey ? { ANTHROPIC_API_KEY: anthropicKey } : {}),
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

async function prepareOrdinarySessionLaunch(
  opts: SpawnSessionOptions,
  request: StartSessionRequest,
  adapterRuntime: ReturnType<typeof getAdapterRuntime>,
  binaryResolution: ReturnType<typeof resolveAdapterBinary>,
): Promise<{
  nativeLaunch: Awaited<ReturnType<typeof protectWorkspaceProcess>>;
  childEnv: NodeJS.ProcessEnv;
}> {
  const { workspace, logger, sessionId } = opts;
  const binary = binaryResolution.binary;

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
  const nativeLaunch = await protectWorkspaceProcess(
    workspace,
    nativeAdapterLaunch(binary, args),
  );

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

  return { nativeLaunch, childEnv };
}

export function spawnSession(
  opts: SpawnSessionOptions & {
    protectedLaunch: ProtectedCodexLaunchContext;
    startProtected: NonNullable<SpawnSessionOptions["startProtected"]>;
    hostState: HostState;
    registry: SessionRegistry;
  },
): Promise<SpawnSessionResult<OwnedDarwinSessionProcess>>;
export function spawnSession(
  opts: SpawnSessionOptions & {
    startProtected?: undefined;
    conversationLaunch?: undefined;
  },
): Promise<SpawnSessionResult<ChildProcess>>;
export function spawnSession(
  opts: SpawnSessionOptions,
): Promise<SpawnSessionResult>;
export async function spawnSession(
  opts: SpawnSessionOptions,
): Promise<SpawnSessionResult> {
  let nativeChild: ChildProcess | undefined;
  let nativeScope: IsolationProcessScope | undefined;
  let ownedTransport: DarwinOwnedSessionTransport | undefined;
  let abandonCapture: (() => void) | undefined;

  try {
    const {
      hostState,
      registry,
      protectedLaunch,
      startProtected,
      conversationLaunch,
    } = opts;
    const nativeLaunch = protectedLaunch ?? conversationLaunch;
    const privateSession =
      opts.request.purpose === "project_agent_conversation";

    if (
      privateSession !== Boolean(conversationLaunch) ||
      (conversationLaunch &&
        (os.platform() !== "linux" ||
          !hostState ||
          !registry ||
          protectedLaunch ||
          startProtected ||
          opts.verifyProtectedLaunch ||
          opts.binaryOverride ||
          opts.preArgs ||
          opts.runtimeObjectEnv ||
          !ConversationSessionSchema.safeParse(opts.request).success ||
          !isConversationIsolation(
            approvedSessionIntent(conversationLaunch.intent),
          ) ||
          opts.workspace.executionWorkspaceId !==
            opts.request.executionWorkspaceId ||
          conversationLaunch.intent.target.workspace?.id !==
            opts.workspace.executionWorkspaceId ||
          conversationLaunch.intent.target.workspace?.generation !==
            conversationLaunch.workspaceGeneration ||
          opts.workspace.contextMounts?.length))
    )
      throw protectedLaunchUnavailable(
        "Conversation requires its qualified private launcher",
      );

    if (
      (protectedLaunch || startProtected) &&
      (!protectedLaunch || !startProtected || !hostState || !registry)
    )
      throw protectedLaunchUnavailable(
        "The protected native launcher is unavailable",
      );
    const { sessionId } = opts;
    const logger = conversationLogger(opts.logger, opts.request.purpose);
    const workspace = opts.workspace;

    if (nativeLaunch && hostState) {
      const retained = hostState.isolation.getCommand(opts.createdBy.commandId);

      if (retained && retained.phase !== "pending") {
        const entry = registry?.get(sessionId);
        const retainedSession =
          entry?.record.createdByCommandId === opts.createdBy.commandId
            ? entry
            : null;
        const cause = protectedLaunchUnavailable(
          "The original protected launch already has native lifecycle evidence",
        );

        if (retained.phase === "retired")
          return rejectProtectedSpawn({
            state: hostState,
            scope: retained,
            sessionId,
            runId: workspace.runId,
            killGraceMs: opts.killGraceMs,
            transport: undefined,
            retainedSession,
            cause,
          });
        throw new UnsettledSessionCreateError({
          runId: workspace.runId,
          sessionId,
          stage: "process_exit",
          failureStage: "spawn",
          killGraceMs: opts.killGraceMs,
          cause,
          retainedSession,
        });
      }
    }
    const protectedPreparation = protectedLaunch
      ? await prepareProtectedCodexSessionLaunch(opts, protectedLaunch)
      : null;
    const request = conversationLaunch
      ? opts.request
      : (protectedPreparation?.request ??
        effectiveStartSessionRequest(opts.request, {
          readOnlyCheckout: workspace.readOnlyCheckout,
          hasContextMounts: Boolean(workspace.contextMounts?.length),
        }));
    const adapterRuntime = getAdapterRuntime(request.executor.agent);
    const binaryResolution = nativeLaunch
      ? null
      : resolveAdapterBinary({
          adapter: request.executor.agent,
          testOverride: opts.binaryOverride,
        });
    // Each incarnation owns an exclusive raw log. Reusing a step's append file
    // would interleave producers and invalidate captured segment byte offsets.
    const logPath = join(dirname(workspace.logPath), `${sessionId}.log`);

    await mkdir(dirname(logPath), { recursive: true });
    const runFileRoot = await captureWorkspaceFileRoot(dirname(logPath));
    const ordinary = binaryResolution
      ? await prepareOrdinarySessionLaunch(
          opts,
          request,
          adapterRuntime,
          binaryResolution,
        )
      : null;
    const workspacePackageInstructions = packageSessionInstructions(
      workspace,
      request.runner?.adapter ?? request.executor.agent,
      protectedPreparation?.childEnv ?? ordinary?.childEnv ?? {},
    );
    const seedMonotonicId = 0;
    // M42 (ADR-114): a single-session run omits sessionName → "default".
    const sessionName = request.sessionName ?? "default";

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
    abandonCapture = () => {
      logStream.destroy();
      try {
        producerFiles?.finish();
      } finally {
        releaseOutputProducer();
      }
    };
    // Every asynchronous preparation precedes this durable fence read. Native
    // spawn and registry publication below share this uninterrupted call stack.
    const current = opts.hostState?.getFence(workspace.runId);

    if (
      opts.hostState &&
      (current?.epoch !== opts.createdBy.assignmentEpoch ||
        current.assignmentId !== opts.createdBy.assignmentId)
    ) {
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
    const processContext =
      opts.hostState && ordinary ? readHostProcessContext() : undefined;
    let child: SessionProcess;

    const start =
      conversationLaunch?.start ??
      (startProtected && protectedPreparation
        ? () => startProtected(protectedPreparation)
        : undefined);

    if (nativeLaunch && start && hostState && registry) {
      if (registry.get(sessionId))
        throw protectedLaunchUnavailable(
          "The protected session is already registered",
        );
      hostState.bindProducerSession(opts.createdBy.commandId, sessionId);
      const { intent } = nativeLaunch;
      const address = {
        state: hostState,
        driver: conversationLaunch
          ? ("linux_bwrap" as const)
          : ("darwin_seatbelt" as const),
        target: intent.target,
        sessionId,
        commandId: opts.createdBy.commandId,
        runId: workspace.runId,
        assignmentId: opts.createdBy.assignmentId,
        epoch: opts.createdBy.assignmentEpoch,
        cwd: workspace.cwd,
        policyDigest: intent.policyDigest,
        authorityDigest: intent.authorityDigest,
        expiresAt: intent.expiresAt,
      };

      // Until the native owner is handed to the driver, a refusal is a proven
      // no-start. Once the driver is entered, an uncertain outcome must hold.
      if (protectedPreparation)
        await opts.verifyProtectedLaunch?.(protectedPreparation);
      if (conversationLaunch) await conversationLaunch.verify();
      nativeScope = assertProtectedSpawnOwner(address, "pending");
      let logFailure: Error | undefined;
      const rememberLogFailure = (error: Error) => {
        logFailure = error;
      };

      logStream.on("error", rememberLogFailure);
      try {
        const opened = await start();

        if (!ownsProtectedTransport(nativeScope, opened))
          throw protectedLaunchUnavailable(
            "The native launcher returned a different session owner",
          );
        ownedTransport = opened;
        assertProtectedSpawnRegistration(address, opened);
        if (logFailure) throw logFailure;
        child = createOwnedDarwinSessionProcess(
          opened,
          sessionId,
          logger,
          address.driver,
        );
      } finally {
        logStream.off("error", rememberLogFailure);
      }
    } else if (ordinary) {
      const { nativeLaunch, childEnv } = ordinary;

      nativeChild = opts.hostState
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
      child = nativeChild;
    } else {
      throw protectedLaunchUnavailable(
        "The protected native launcher is unavailable",
      );
    }

    if (nativeChild && nativeChild.pid === undefined) {
      const starting = nativeChild;

      await new Promise<void>((resolveP, rejectP) => {
        const onError = (err: Error) => {
          starting.off("spawn", onSpawn);
          logger.warn(
            {
              sessionId,
              agent: request.executor.agent,
              errno: (err as NodeJS.ErrnoException).code,
            },
            "spawn-failed",
          );
          rejectP(
            starting.pid === undefined
              ? new UnstartedSessionProcessError(err)
              : new SupervisorError(
                  "SPAWN",
                  "Agent process startup failed without confirmed retirement",
                  { cause: err },
                ),
          );
        };
        const onSpawn = () => {
          starting.off("error", onError);
          resolveP();
        };

        starting.once("error", onError);
        starting.once("spawn", onSpawn);
      });
    }

    const pid = child.pid;

    if (pid === undefined) {
      throw new SupervisorError("SPAWN", "child has no pid after spawn");
    }

    const record: SessionRecord = {
      sessionId,
      ...(opts.hostState && ordinary
        ? { processGroup: pid, processContext }
        : {}),
      ...(request.purpose ? { purpose: request.purpose } : {}),
      ...(nativeLaunch
        ? ({
            workspaceGeneration: nativeLaunch.workspaceGeneration,
            workspaceOwnershipKind: "host_owned",
            isolationExpiresAt: nativeLaunch.intent.expiresAt,
          } as const)
        : {}),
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
      runFileRoot,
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
      ...(request.sealMode ? { sealMode: request.sealMode } : {}),
      workspacePackageInstructions,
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
      if (!nativeLaunch)
        opts.hostState?.bindProducerSession(
          record.createdByCommandId,
          sessionId,
        );
    } catch (error) {
      signalOwnedSessionProcess({ child, record }, "SIGKILL");
      throw error;
    }
    if (!child.stdout) {
      signalOwnedSessionProcess({ child, record }, "SIGKILL");
      throw new SupervisorError("SPAWN", "child has no stdout for ACP");
    }
    let drained: () => void = () => {};

    const outputDrained = new Promise<void>((resolve) => {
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
          ...(privateSession
            ? { purpose: request.purpose }
            : {
                sessionId,
                runId: record.runId,
                commandId:
                  record.activePromptCommandId ?? record.createdByCommandId,
              }),
          adapter: adapterRuntime.id,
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
    record.outputDrained = outputDrained;
    record.drainSessionOutput = () => acpStdoutTap.resume();
    abandonCapture = () => {
      record.stopOutputForTeardown?.();
      acpStdoutTap.resume();
    };
    acpStdoutTap.on("error", (error: unknown) => {
      // The capture owner already records the structured output failure and
      // terminates its producer. A pre-handshake failure still needs an event
      // receiver before an ACP reader has been installed.
      logger.warn(
        {
          ...(privateSession ? { purpose: request.purpose } : { sessionId }),
          error: error instanceof Error ? error.name : typeof error,
        },
        "session-bootstrap-output-failed",
      );
    });

    if (isOwnedDarwinSessionProcess(child)) {
      child.stderr.on("error", () => {
        record.abortOutput?.(
          new SupervisorError(
            "SPAWN",
            "The protected stderr stream was interrupted",
            {
              details: {
                reason: "required_output_incomplete",
                outputFailure: "producer_output_incomplete",
              },
            },
          ),
        );
      });
      child.stderr.resume();
    }

    if (opts.hostState && ordinary && !isOwnedDarwinSessionProcess(child)) {
      const { nativeLaunch, childEnv } = ordinary;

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
    let cause = error;

    try {
      abandonCapture?.();
    } catch (cleanup) {
      cause = new AggregateError(
        [error, cleanup],
        "Session preparation and output cleanup failed",
        { cause: error },
      );
    }
    if (nativeScope && opts.hostState) {
      const entry = opts.registry.get(opts.sessionId) ?? null;

      if (entry && entry.record.createdByCommandId === opts.createdBy.commandId)
        opts.registry.markIntentionalShutdown(opts.sessionId, "intentional");

      return rejectProtectedSpawn({
        state: opts.hostState,
        scope: nativeScope,
        sessionId: opts.sessionId,
        runId: opts.workspace.runId,
        killGraceMs: opts.killGraceMs,
        transport: ownedTransport,
        retainedSession:
          entry?.record.createdByCommandId === opts.createdBy.commandId
            ? entry
            : null,
        cause,
      });
    }
    if (nativeChild || error instanceof UnsettledSessionCreateError)
      throw cause;
    throw new UnstartedSessionProcessError(cause);
  }
}
