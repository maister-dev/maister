import type {
  IsolationApplied,
  IsolationIntent,
} from "../../runtime/execution-isolation";
import type { DarwinOwnedScopeOwner } from "./darwin-owned-scope";
import type { DarwinOwnedMcp } from "./darwin-owned-mcp";
import type { OfflineMcpDriver } from "./protected-session-mcp";
import type { HostState } from "./host-state";
import type { QualifiedProtectedCreateLaunch } from "./protected-create-admission";
import type { RuntimeObjectRegistry } from "./runtime-objects";
import type { DarwinOwnedSessionTransport } from "./session-process-transport";
import type {
  ProtectedCodexLaunchContext,
  ProtectedCodexSessionLaunch,
} from "./spawn";
import type { McpServerInput, StartSessionRequest } from "./types";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import { assertDarwinOwnedProtectedEnvironment } from "./darwin-owned-scope";
import { createDurableDarwinScopeOwner } from "./isolation-darwin-bridge";
import {
  recheckProtectedCapabilityCompanions,
  resolveProtectedCapabilityCompanions,
} from "./protected-capability-companions";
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
import { SupervisorError } from "./types";
import { verifyWorkspaceSessionInputs } from "./workspace-input-materialization";

/** Host composition only. Never select a driver, executable or home from an HTTP field. */
export type OfflineIsolationDriver = Readonly<{
  homeParent: WorkspaceFileRoot;
  mcp?: OfflineMcpDriver;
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
    }>,
  ) => Promise<DarwinOwnedSessionTransport>;
}>;

function unavailable(): never {
  throw new SupervisorError(
    "PRECONDITION",
    "The requested offline session is unavailable",
    {
      details: { reason: "isolation_unavailable" },
    },
  );
}

export function assertOfflineReady(
  driver: OfflineIsolationDriver,
  request: StartSessionRequest,
  intent: IsolationIntent,
  connectorOrigin?: unknown,
): void {
  if (
    process.platform !== "darwin" ||
    !request.runner ||
    request.runner.model !== request.executor.model ||
    Object.keys(request.runner.provider).length !== 1 ||
    (request.sessionName ?? "default") !== "default" ||
    (intent.policy.workspace !== "worktree" && intent.policy.workspace !== "none") ||
    intent.policy.serviceIds.length ||
    intent.policy.destinationIds.length ||
    request.enforcementProfile ||
    request.hooksConfig ||
    request.autoApprovePermissions ||
    (request.readOnlySession === true) !==
      (intent.policy.workspace === "none" && request.agentKind === "operational") ||
    request.packageSkillView ||
    request.addressedPackageSkills?.length ||
    (request.capabilityInstructionsObjectId !== undefined) !==
      (request.capabilityProfileObjectId !== undefined) ||
    request.outputObjects?.length ||
    request.claudePermissions
  )
    unavailable();
  requireProtectedMcpSelection(driver.mcp, request, intent, connectorOrigin);
  const { mcpServers: _mcpServers, ...unprivileged } = request;
  driver.assertRunnerReady(provisionProtectedCodexRequest(unprivileged, {}), intent);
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
  Readonly<{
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
  assertCurrent();
  const facade = requireProtectedMcpSelection(driver.mcp, request, intent, input.connectorOrigin);
  const mcpDriver = driver.mcp;
  if (Boolean(facade) !== Boolean(admission.mcpFacade))
    throw protectedMcpUnavailable();
  const authority = facade && mcpDriver
    ? protectedSessionMcpAuthority({ state, request, admission, driver: mcpDriver, facade })
    : undefined;
  const revoke = new AbortController();
  let mcp: DarwinOwnedMcp | undefined;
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
      if (authority && !authority.isOwnerCurrent()) throw protectedMcpUnavailable();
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
      if (!authority) return [];
      if (!mcp) throw protectedMcpUnavailable();
      return [mcp.descriptorForAcp()];
    },
    async closeMcp() {
      await mcp?.close();
    },
    async verifyProtectedLaunch(launch) {
      assertDarwinOwnedProtectedEnvironment(owner, { intent, launch });
      assertCurrent();
      await retainProtectedSessionHome(state, {
        intent,
        launch,
        selection: home,
      });
      assertCurrent();
      if (authority && mcpDriver)
        mcp = await openProtectedSessionMcp({
          state, admission, owner, authority, driver: mcpDriver,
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

  return {
    version: 1,
    executionId: reservation.executionId,
    hostSessionId,
    driver: "darwin_seatbelt",
    class: "isolated",
    appliedAt: new Date().toISOString(),
    authorityDigest: intent.authorityDigest,
    policyDigest: intent.policyDigest,
    owner: intent.owner,
    target: intent.target,
  };
}
