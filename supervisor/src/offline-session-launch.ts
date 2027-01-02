import type {
  IsolationApplied,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { DarwinOwnedScopeOwner } from "./darwin-owned-scope";
import type { DarwinOwnedEgress } from "./darwin-owned-egress";
import type { DarwinOwnedMcp } from "./darwin-owned-mcp";
import type {
  OfflineMcpDriver,
  ProtectedMcpSelectionOptions,
} from "./protected-session-mcp";
import type { HostState } from "./host-state";
import type { QualifiedProtectedCreateLaunch } from "./protected-create-admission";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type { DarwinOwnedSessionTransport } from "./session-process-transport";
import type {
  ProtectedCodexLaunchContext,
  ProtectedCodexSessionLaunch,
  SpawnSessionOptions,
} from "./spawn";
import type { McpServerInput, StartSessionRequest } from "./types";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { readdir } from "node:fs/promises";
import os from "node:os";

import {
  ConversationSessionSchema,
  isConversationIsolation,
} from "../../runtime/conversation-session";

import { startConversationScope } from "./conversation-scope";
import { assertDarwinOwnedProtectedEnvironment } from "./darwin-owned-scope";
import { createDurableDarwinScopeOwner } from "./isolation-darwin-bridge";
import {
  recheckProtectedCapabilityCompanions,
  resolveProtectedCapabilityCompanions,
} from "./protected-capability-companions";
import {
  buildIsolatedAppliedEvidence,
  isolationUnavailable,
} from "./protected-isolation-pipeline";
import {
  resolveProtectedSessionHome,
  retainProtectedSessionHome,
} from "./protected-session-home";
import { provisionProtectedCodexRequest } from "./runner-provisioner";
import { protectedMcpUnavailable } from "./protected-mcp-authority";
import {
  openProtectedSessionMcp,
  protectedSessionMcpAuthority,
  requireProtectedMcpSelection,
} from "./protected-session-mcp";
import { verifyWorkspaceSessionInputs } from "./workspace-input-materialization";
import { verifyWorkspaceFileRoot } from "./workspace-file-root";
import { executeWorkspaceGit, repositoryGitPolicy } from "./workspace-source";

export type OfflineEgressDriver = Readonly<{
  serviceIds?: readonly string[];
  destinationIds?: readonly string[];
  allowedHttpMcpOrigins?: readonly string[];
  open: (
    input: Readonly<{
      owner: DarwinOwnedScopeOwner;
      intent: IsolationIntent;
      signal: AbortSignal;
    }>,
  ) => Promise<DarwinOwnedEgress>;
}>;

/** Host composition only. Never select a driver, executable or home from an HTTP field. */
export type OfflineIsolationDriver = Readonly<{
  homeParent: WorkspaceFileRoot;
  conversation?: typeof startConversationScope;
  mcp?: OfflineMcpDriver;
  egress?: OfflineEgressDriver;
  assertRunnerReady: (
    request: StartSessionRequest,
    intent: IsolationIntent,
  ) => void;
  start: (
    input: Readonly<{
      owner: DarwinOwnedScopeOwner;
      intent: IsolationIntent;
      launch: ProtectedCodexSessionLaunch;
      signal: AbortSignal;
      mcp?: Readonly<{ seatbeltRule: string; service: DarwinOwnedMcp }>;
      egress?: Readonly<{ seatbeltRule: string; service: DarwinOwnedEgress }>;
    }>,
  ) => Promise<DarwinOwnedSessionTransport>;
}>;

function unavailable(): never {
  return isolationUnavailable("The requested offline session is unavailable");
}

function egressMcpOptions(
  egress: OfflineEgressDriver | undefined,
): ProtectedMcpSelectionOptions | undefined {
  if (!egress?.allowedHttpMcpOrigins?.length) return undefined;

  return {
    allowHttpMcp: true,
    allowedHttpMcpOrigins: egress.allowedHttpMcpOrigins,
  };
}

function assertApprovedOfflineEgress(
  driver: OfflineIsolationDriver,
  intent: IsolationIntent,
): void {
  const { network, serviceIds, destinationIds } = intent.policy;

  if (network === "none") {
    if (serviceIds.length > 0 || destinationIds.length > 0) unavailable();

    return;
  }
  if (network !== "allowlist" || !driver.egress) unavailable();
  if (serviceIds.length === 0 && destinationIds.length === 0) unavailable();
  const allowedServices = new Set(driver.egress.serviceIds ?? []);
  const allowedDestinations = new Set(driver.egress.destinationIds ?? []);

  if (
    serviceIds.some((id) => !allowedServices.has(id)) ||
    destinationIds.some((id) => !allowedDestinations.has(id))
  )
    unavailable();
}

export function assertOfflineReady(
  driver: OfflineIsolationDriver,
  request: StartSessionRequest,
  intent: IsolationIntent,
  connectorOrigin?: unknown,
): void {
  if (request.purpose === "project_agent_conversation") {
    if (
      os.platform() !== "linux" ||
      driver.conversation !== startConversationScope ||
      connectorOrigin != null ||
      !ConversationSessionSchema.safeParse(request).success ||
      !isConversationIsolation(intent) ||
      intent.target.workspace?.id !== request.executionWorkspaceId
    )
      unavailable();
    driver.assertRunnerReady(request, intent);

    return;
  }
  const { workspace } = intent.policy;
  const readOnlyOperational =
    request.agentKind === "operational" &&
    (workspace === "none" || workspace === "repo_read");

  const requestedSessionName = request.sessionName ?? "default";
  const allowedOfflineSlot =
    requestedSessionName === "default" ||
    /^bound-[a-f0-9]{32}$/u.test(requestedSessionName);

  if (
    process.platform !== "darwin" ||
    !request.runner ||
    request.runner.model !== request.executor.model ||
    Object.keys(request.runner.provider).length !== 1 ||
    !allowedOfflineSlot ||
    (intent.owner.kind === "acp_session" &&
      requestedSessionName !== intent.owner.slot) ||
    (workspace !== "worktree" &&
      workspace !== "none" &&
      workspace !== "repo_read") ||
    ((workspace === "repo_read" || workspace === "none") &&
      !readOnlyOperational) ||
    request.enforcementProfile ||
    request.hooksConfig ||
    request.autoApprovePermissions ||
    (request.readOnlySession === true) !== readOnlyOperational ||
    request.packageSkillView ||
    request.addressedPackageSkills?.length ||
    (request.capabilityInstructionsObjectId !== undefined) !==
      (request.capabilityProfileObjectId !== undefined) ||
    request.outputObjects?.length ||
    request.claudePermissions
  )
    unavailable();
  assertApprovedOfflineEgress(driver, intent);
  requireProtectedMcpSelection(
    driver.mcp,
    request,
    intent,
    connectorOrigin,
    egressMcpOptions(driver.egress),
  );
  const unprivileged = { ...request };

  delete unprivileged.mcpServers;
  driver.assertRunnerReady(
    provisionProtectedCodexRequest(unprivileged, {}),
    intent,
  );
}

async function assertPlainOperationalWorkspace(
  input: Readonly<{
    state: HostState;
    workspaceId: string;
    generation: number;
    root: WorkspaceFileRoot;
    materializationDigest: string;
  }>,
): Promise<void> {
  const { state, workspaceId, generation, root, materializationDigest } = input;
  const execution = state.getWorkspaceExecutionState(workspaceId);

  if (execution?.preparationMode !== "emptyDirectory") unavailable();
  await verifyWorkspaceFileRoot(root);
  const [baseline, entries] = await Promise.all([
    state.operationalIntegrity.loadLatestSnapshot(
      workspaceId,
      generation,
      "primary",
      0,
    ),
    readdir(root.realPath),
  ]);

  if (
    !baseline.ok ||
    baseline.snapshot.generation !== 1 ||
    baseline.snapshot.materializationDigest !== materializationDigest ||
    baseline.baseline.version !== 3 ||
    baseline.baseline.resourceKind !== "plain_directory" ||
    baseline.baseline.source.length > 0 ||
    entries.length > 0
  )
    unavailable();
}

async function assertPinnedOperationalRepository(
  input: Readonly<{
    state: HostState;
    workspaceId: string;
    generation: number;
    root: WorkspaceFileRoot;
    materializationDigest: string;
    runId: string;
    mode: "repo_read" | "worktree";
  }>,
): Promise<void> {
  const {
    state,
    workspaceId,
    generation,
    root,
    materializationDigest,
    runId,
    mode,
  } = input;
  const worktree = mode === "worktree";
  const branchName = worktree ? `maister-op/${runId}` : "HEAD";
  const branchRef = `refs/heads/${branchName}`;
  const pinnedCommit = state.workspacePreparationBaseline(
    workspaceId,
    generation,
  );
  const execution = state.getWorkspaceExecutionState(workspaceId);

  if (
    !pinnedCommit ||
    execution?.preparationMode !==
      (worktree ? "ownWorktree" : "readOnlyCheckout")
  )
    unavailable();

  if (worktree) {
    const branch = state.operationalIntegrity.getWorktreeBranch(workspaceId);

    if (
      !branch ||
      branch.deletedAt ||
      branch.branchRef !== branchRef ||
      branch.baseCommit !== pinnedCommit
    )
      unavailable();
  }
  await verifyWorkspaceFileRoot(root);
  const git = (...args: string[]) =>
    executeWorkspaceGit([
      ...repositoryGitPolicy(),
      "-C",
      root.realPath,
      ...args,
    ]);
  const symbolicHead = async (...options: string[]): Promise<string | null> => {
    try {
      return await git("symbolic-ref", "--quiet", ...options, "HEAD");
    } catch (error) {
      if (error instanceof Error && "code" in error && error.code === 1)
        return null;
      throw error;
    }
  };
  const [baseline, head, liveBranch, resolvedBranch] = await Promise.all([
    state.operationalIntegrity.loadLatestSnapshot(
      workspaceId,
      generation,
      "primary",
      0,
    ),
    git("rev-parse", "--verify", "HEAD^{commit}"),
    worktree
      ? symbolicHead("--no-recurse")
      : git("rev-parse", "--abbrev-ref", "HEAD"),
    worktree ? symbolicHead() : Promise.resolve("HEAD"),
  ]);

  if (
    !baseline.ok ||
    (worktree
      ? baseline.snapshot.generation !== 1
      : baseline.snapshot.generation < 1) ||
    baseline.snapshot.materializationDigest !== materializationDigest ||
    baseline.baseline.version !== 3 ||
    baseline.baseline.resourceKind !==
      (worktree ? "worktree" : "ephemeral_checkout") ||
    baseline.baseline.branch !== branchName ||
    baseline.baseline.head !== pinnedCommit ||
    head !== pinnedCommit ||
    liveBranch !== (worktree ? branchRef : "HEAD") ||
    resolvedBranch !== liveBranch ||
    (worktree &&
      !baseline.baseline.refs.some(
        ({ ref, sha }) => ref === branchRef && sha === pinnedCommit,
      ))
  )
    unavailable();
}

export async function offlineSessionOptions(
  input: Readonly<{
    state: HostState;
    runtimeRoot: string;
    objects: RuntimeObjectRegistry;
    driver: OfflineIsolationDriver;
    request: StartSessionRequest;
    admission: QualifiedProtectedCreateLaunch;
    connectorOrigin?: unknown;
  }>,
): Promise<
  | Readonly<{
      conversationLaunch: NonNullable<
        SpawnSessionOptions["conversationLaunch"]
      >;
      mcpServersForAcp: () => McpServerInput[];
      closeMcp: () => Promise<void>;
    }>
  | Readonly<{
      protectedLaunch: ProtectedCodexLaunchContext;
      mcpServersForAcp: () => McpServerInput[];
      closeMcp: () => Promise<void>;
      verifyProtectedLaunch: (
        launch: ProtectedCodexSessionLaunch,
      ) => Promise<void>;
      startProtected: (
        launch: ProtectedCodexSessionLaunch,
      ) => Promise<DarwinOwnedSessionTransport>;
    }>
> {
  const { state, runtimeRoot, objects, driver, request, admission } = input;
  const { intent, reservation, hostSessionId, signal, assertCurrent } =
    admission;
  const address = intent.target.workspace;
  const workspace = address && state.getWorkspace(address.id);
  const root = workspace?.fileRoots?.workspace;
  const retained = address && state.getWorkspaceExecutionState(address.id);

  if (
    !address ||
    !workspace ||
    !root ||
    root.realPath !== workspace.realPath ||
    workspace.path !== root.realPath ||
    (intent.policy.workspace === "none"
      ? workspace.kind !== "directory" ||
        workspace.repoPath !== null ||
        retained?.preparationMode !== "emptyDirectory"
      : workspace.kind !== "git_worktree") ||
    intent.owner.kind !== "acp_session" ||
    reservation.owner.kind !== "acp_session" ||
    !("commandId" in reservation.owner)
  )
    return unavailable();
  if (!retained?.inputDigest || !retained.materializationDigest)
    return unavailable();
  if (request.purpose === "project_agent_conversation") {
    assertOfflineReady(driver, request, intent, input.connectorOrigin);
    const conversation = ConversationSessionSchema.parse(request);
    const start = driver.conversation;

    if (!start || reservation.driver !== "linux_bwrap" || admission.mcpFacade)
      return unavailable();

    const verify = async () => {
      await verifyWorkspaceFileRoot(root);
      const inputs = await verifyWorkspaceSessionInputs(
        state,
        address.id,
        runtimeRoot,
        request.stepId,
      );

      if (
        !inputs ||
        inputs.readOnlyCheckout ||
        inputs.packageInstructions ||
        inputs.contextMounts.length ||
        inputs.claudeSubagent ||
        (await readdir(root.realPath)).length
      )
        unavailable();
      assertCurrent();
    };

    await verify();
    const owner = createDurableDarwinScopeOwner(state, {
      reservation,
      hostSessionId,
      workspace: root,
      assertAdmission() {
        const current = state.getWorkspaceExecutionState(address.id);

        if (
          current?.preparationMode !== "emptyDirectory" ||
          current.materializationGeneration !==
            retained.materializationGeneration ||
          current.materializationDigest !== retained.materializationDigest ||
          current.inputDigest !== retained.inputDigest
        )
          unavailable();
        assertCurrent();
      },
      assertCurrent: verify,
    });

    return {
      conversationLaunch: {
        intent,
        workspaceGeneration: address.generation,
        verify,
        start: () =>
          start({
            owner,
            request: conversation,
            signal,
            intent,
            isCurrent: () => {
              const fence = state.getFence(workspace.runId);
              const scope = state.isolation.get(reservation.executionId);

              return (
                (scope?.phase === "registered" || scope?.phase === "applied") &&
                scope.assignment_id === fence?.assignmentId &&
                scope.epoch === fence?.epoch &&
                scope.supervisor_boot_id === state.bootId &&
                admission.isCapabilityCurrent()
              );
            },
          }),
      },
      mcpServersForAcp: () => [],
      closeMcp: async () => {},
    };
  }
  const ownerCommandId = reservation.owner.commandId;
  const ownerRunId = intent.owner.runId;
  const operationalResume =
    request.agentKind === "operational" &&
    request.resumeSessionId !== undefined;

  if (operationalResume) {
    if (request.stepId !== "agent") return unavailable();
    if (
      state
        .sessionProcessesForRun(ownerRunId)
        .some((record) => record.phase !== "released")
    )
      return unavailable();
  }
  assertCurrent();
  const mode = intent.policy.workspace;
  const operationalRepository =
    mode === "repo_read" ||
    (mode === "worktree" && request.agentKind === "operational")
      ? ({
          state,
          workspaceId: address.id,
          generation: address.generation,
          root,
          materializationDigest: retained.materializationDigest,
          runId: intent.owner.runId,
          mode,
        } as const)
      : undefined;
  const operationalPlainWorkspace =
    mode === "none" && operationalResume
      ? ({
          state,
          workspaceId: address.id,
          generation: address.generation,
          root,
          materializationDigest: retained.materializationDigest,
        } as const)
      : undefined;

  if (operationalRepository)
    await assertPinnedOperationalRepository(operationalRepository);
  if (operationalPlainWorkspace)
    await assertPlainOperationalWorkspace(operationalPlainWorkspace);
  assertApprovedOfflineEgress(driver, intent);
  const facade = requireProtectedMcpSelection(
    driver.mcp,
    request,
    intent,
    input.connectorOrigin,
    egressMcpOptions(driver.egress),
  );
  const approvedHttpMcps = (request.mcpServers ?? []).filter(
    (server) => server.transport === "http",
  );
  const mcpDriver = driver.mcp;
  const egressDriver =
    intent.policy.network === "allowlist" ? driver.egress : undefined;

  if (Boolean(facade) !== Boolean(admission.mcpFacade))
    throw protectedMcpUnavailable();
  const authority =
    facade && mcpDriver
      ? protectedSessionMcpAuthority({
          state,
          request,
          admission,
          driver: mcpDriver,
          facade,
        })
      : undefined;
  const revoke = new AbortController();
  let mcp: DarwinOwnedMcp | undefined;
  let egress: DarwinOwnedEgress | undefined;
  let transport: DarwinOwnedSessionTransport | undefined;
  const companionInput = { state, objects, owner: intent.owner, request };
  const companions = await resolveProtectedCapabilityCompanions(companionInput);

  assertCurrent();
  const approvedAdapterEnvironment = Object.freeze({});
  const home = await resolveProtectedSessionHome(state, {
    intent,
    request,
    homeParent: driver.homeParent,
    approvedAdapterEnvironment,
  });

  assertCurrent();
  const durable = createDurableDarwinScopeOwner(state, {
    reservation,
    hostSessionId,
    workspace: root,
    assertAdmission() {
      const current = state.getWorkspaceExecutionState(address.id);

      if (
        current?.materializationGeneration !==
          retained.materializationGeneration ||
        current.materializationDigest !== retained.materializationDigest ||
        current.inputDigest !== retained.inputDigest
      )
        unavailable();
      assertCurrent();
      if (authority && !authority.isOwnerCurrent())
        throw protectedMcpUnavailable();
    },
    async assertCurrent() {
      const inputs = await verifyWorkspaceSessionInputs(
        state,
        address.id,
        runtimeRoot,
        request.stepId,
        request.addressedPackageSkills,
      );

      if (!inputs || inputs.contextMounts?.length || inputs.claudeSubagent)
        unavailable();
      if (operationalRepository) {
        if (
          (inputs.readOnlyCheckout === true) !==
          (operationalRepository.mode === "repo_read")
        )
          unavailable();
        await assertPinnedOperationalRepository(operationalRepository);
      }
      if (operationalPlainWorkspace) {
        await assertPlainOperationalWorkspace(operationalPlainWorkspace);
      }
      if (
        operationalResume &&
        state
          .sessionProcessesForRun(ownerRunId)
          .some(
            (record) =>
              record.phase !== "released" &&
              record.commandId !== ownerCommandId,
          )
      )
        unavailable();
      if (companions)
        await recheckProtectedCapabilityCompanions(companionInput, companions);
    },
  });
  const owner: DarwinOwnedScopeOwner =
    home.kind === "resume" ? { ...durable, resume: home } : durable;

  return {
    protectedLaunch: {
      intent,
      approvedAdapterEnvironment,
      workspaceGeneration: address.generation,
      home,
      companions,
      ...(authority && { mcp: authority }),
    },
    mcpServersForAcp() {
      if (authority && !mcp) throw protectedMcpUnavailable();
      if (approvedHttpMcps.length > 0 && !egress) unavailable();

      return [...(mcp ? [mcp.descriptorForAcp()] : []), ...approvedHttpMcps];
    },
    async closeMcp() {
      await Promise.all([mcp?.close(), egress?.close()]);
    },
    async verifyProtectedLaunch(launch) {
      assertDarwinOwnedProtectedEnvironment(owner, {
        intent,
        launch,
        ...(egressDriver && {
          allowedEgress: {
            serviceIds: egressDriver.serviceIds ?? [],
            destinationIds: egressDriver.destinationIds ?? [],
            ...(approvedHttpMcps.length > 0 ? { allowedHttpMcp: true } : {}),
          },
        }),
      });
      assertCurrent();
      await retainProtectedSessionHome(state, {
        intent,
        launch,
        selection: home,
      });
      assertCurrent();
      if (egressDriver) {
        egress = await egressDriver.open({
          owner,
          intent,
          signal: AbortSignal.any([signal, revoke.signal]),
        });
      }
      if (authority && mcpDriver)
        mcp = await openProtectedSessionMcp({
          state,
          admission,
          owner,
          authority,
          driver: mcpDriver,
          requestWorkloadRetirement(cause) {
            revoke.abort(cause);
            transport?.stop();
          },
        });
    },
    async startProtected(launch) {
      transport = await driver.start({
        owner,
        intent,
        launch,
        signal: AbortSignal.any([signal, revoke.signal]),
        ...(mcp && { mcp: { seatbeltRule: mcp.seatbeltRule, service: mcp } }),
        ...(egress && {
          egress: { seatbeltRule: egress.seatbeltRule, service: egress },
        }),
      });
      if (revoke.signal.aborted) transport.stop();

      return transport;
    },
  };
}

export function offlineApplication(
  admission: QualifiedProtectedCreateLaunch,
): IsolationApplied {
  const { intent, hostSessionId, reservation } = admission;

  admission.assertCurrent();

  return buildIsolatedAppliedEvidence({
    driver: reservation.driver,
    executionId: reservation.executionId,
    hostSessionId,
    authorityDigest: intent.authorityDigest,
    policyDigest: intent.policyDigest,
    owner: intent.owner,
    target: intent.target,
  });
}
