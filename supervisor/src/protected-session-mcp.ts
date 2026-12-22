import type { IsolationIntent } from "../../runtime/execution-isolation";
import type { DarwinExecutableIdentity } from "./darwin-executable-identity";
import type { NativeProtectedFacadeStart } from "./darwin-durable-mcp-facade";
import type { DarwinOwnedMcp } from "./darwin-owned-mcp";
import type { DarwinOwnedScopeOwner } from "./darwin-owned-scope";
import type { HostState } from "./host-state";
import type { QualifiedProtectedCreateLaunch } from "./protected-create-admission";
import type { ProtectedMcpGrant } from "./protected-mcp-authority";
import type { McpServerInput, StartSessionRequest } from "./types";
import type { WorkspaceFileRoot } from "./workspace-file-root";

import {
  durableDarwinFacadeLauncher,
  retireUnstartedProtectedMcpFacade,
} from "./darwin-durable-mcp-facade";
import { openDarwinOwnedMcp } from "./darwin-owned-mcp";
import { workspaceProjectBindingDigest } from "./host-state";
import {
  protectedMcpUnavailable,
  resolveProtectedMcpAuthority,
} from "./protected-mcp-authority";
import { resolveNativeFacade, trustedWebOrigin } from "./workspace-session-inputs";

export type OfflineMcpDriver = Readonly<{
  webOrigin: string;
  privateRoot: WorkspaceFileRoot;
  shim: DarwinExecutableIdentity;
  node: DarwinExecutableIdentity;
  verifier: DarwinExecutableIdentity;
  installedFacade: Readonly<{ command: string; entry: string }>;
  startFacade: (owner: DarwinOwnedScopeOwner) => NativeProtectedFacadeStart;
}>;

export function requireProtectedMcpSelection(
  driver: OfflineMcpDriver | undefined,
  request: StartSessionRequest,
  intent: IsolationIntent,
  connectorOrigin: unknown,
): McpServerInput | undefined {
  if (!request.mcpServers?.length && !intent.policy.mcpIds.length) return undefined;
  const facade = request.mcpServers?.[0];
  if (
    !driver ||
    !facade ||
    request.agentKind !== "code_delivery" ||
    request.stepId !== "agent" ||
    request.nodeAttemptId !== undefined ||
    intent.policy.mcpIds.length !== 1 || intent.policy.mcpIds[0] !== "maister" ||
    request.mcpServers?.length !== 1 ||
    facade.name !== "maister" || facade.platformOrigin !== "maister_facade" ||
    facade.transport !== "stdio" ||
    intent.policy.workspace !== "worktree" ||
    facade.env?.MAISTER_MCP_TOOLSET !== "project-run" ||
    facade.env.MAISTER_ASK_HUMAN_ORIGIN !== undefined ||
    facade.env.MAISTER_SCOPED_ASK_VERSION !== undefined ||
    facade.env.MAISTER_NATIVE_MEDIA_ASK_OWNER !== undefined ||
    facade.env.MAISTER_RUN_ATTACHMENT_PUBLISH !== undefined ||
    facade.command !== undefined || facade.args !== undefined ||
    facade.distribution !== undefined || facade.url !== undefined ||
    facade.headers !== undefined || facade.bearerTokenEnv !== undefined ||
    driver.installedFacade.command !== driver.node.path ||
    connectorOrigin !== driver.webOrigin ||
    trustedWebOrigin(driver.webOrigin) !== driver.webOrigin ||
    !driver.webOrigin.startsWith("https://")
  )
    throw protectedMcpUnavailable();

  // Validate the issued environment without starting a legacy MCP launch.
  const resolved = resolveNativeFacade(facade, driver.webOrigin, () => ({
    command: driver.installedFacade.command,
    args: [driver.installedFacade.entry, "--stdio"],
  }));
  if (
    !facade.env || !resolved.env ||
    Object.keys(facade.env).some((name) => facade.env?.[name] !== resolved.env?.[name])
  )
    throw protectedMcpUnavailable();
  return facade;
}

function currentBinding(
  state: HostState,
  workspaceId: string,
  generation: number,
): ProtectedMcpGrant["binding"] {
  const workspace = state.getWorkspace(workspaceId);
  if (!workspace || workspace.companyId != null || workspace.projectSlug === "_company")
    throw protectedMcpUnavailable();
  const binding = state.getActiveProjectBinding(workspace.projectSlug);
  if (
    !binding ||
    state.workspacePreparationProjectBindingDigest(workspaceId, generation) !==
      workspaceProjectBindingDigest(workspace.projectSlug, binding)
  )
    throw protectedMcpUnavailable();
  return {
    kind: "project",
    repositoryId: workspace.projectSlug,
    grantRevision: binding.grantRevision,
    sourceRevision: binding.sourceRevision,
  };
}

export function protectedSessionMcpAuthority(input: Readonly<{
  state: HostState;
  request: StartSessionRequest;
  admission: QualifiedProtectedCreateLaunch;
  driver: Pick<OfflineMcpDriver, "webOrigin" | "installedFacade">;
  facade: McpServerInput;
}>) {
  const { state, request, admission, driver, facade } = input;
  const { intent, reservation, hostSessionId, signal } = admission;
  const workspace = intent.target.workspace;
  if (!workspace || workspace.id !== request.executionWorkspaceId)
    throw protectedMcpUnavailable();

  return resolveProtectedMcpAuthority({
    state,
    request,
    intent,
    reservation,
    hostSessionId,
    installedFacade: driver.installedFacade,
    grant: {
      executionId: reservation.executionId,
      hostSessionId,
      authorityDigest: intent.authorityDigest,
      mcpId: "maister",
      binding: currentBinding(state, workspace.id, workspace.generation),
      webOrigin: driver.webOrigin,
      facade,
      stepId: request.stepId,
      nodeAttemptId: request.nodeAttemptId,
      isCurrent: () => !signal.aborted && admission.isCapabilityCurrent(),
    },
  });
}

export async function openProtectedSessionMcp(input: Readonly<{
  state: HostState;
  authority: ReturnType<typeof protectedSessionMcpAuthority>;
  owner: DarwinOwnedScopeOwner;
  admission: QualifiedProtectedCreateLaunch;
  driver: OfflineMcpDriver;
  requestWorkloadRetirement: (cause: unknown) => void;
}>): Promise<DarwinOwnedMcp> {
  const { state, authority, owner, admission, driver } = input;
  const child = admission.mcpFacade;
  if (!child) throw protectedMcpUnavailable();
  let entered = false;
  const start = driver.startFacade(owner);
  const launch = durableDarwinFacadeLauncher(state, (callbacks) => {
    entered = true;
    return start(callbacks);
  });
  const mcp = await openDarwinOwnedMcp({
    authority,
    privateRoot: driver.privateRoot,
    shim: driver.shim,
    node: driver.node,
    verifier: driver.verifier,
    ownerSignal: admission.signal,
    requestWorkloadRetirement: input.requestWorkloadRetirement,
    launchRegisteredFacade: launch,
  });
  let closing: Promise<void> | undefined;

  return Object.freeze({
    ...mcp,
    close() {
      closing ??= (async () => {
        await mcp.close();
        if (!entered) retireUnstartedProtectedMcpFacade(state, child);
      })();
      return closing;
    },
  });
}
