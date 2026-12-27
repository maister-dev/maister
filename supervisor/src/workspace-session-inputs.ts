import type { HostState } from "./host-state";
import type { McpServerInput } from "./types";

import { existsSync } from "node:fs";

import { resolveFacadeLaunch } from "../../runtime/facade-launch";

import { installedReleaseManifest } from "./release-manifest";
import { SupervisorError } from "./types";

const installedFacadeEntry = existsSync(installedReleaseManifest)
  ? new URL("../mcp/dist/main.js", installedReleaseManifest)
  : undefined;

export function trustedWebOrigin(value: string | undefined): string | null {
  const parsed = value ? URL.parse(value) : null;
  if (
    !parsed ||
    (parsed.protocol !== "https:" && parsed.protocol !== "http:") ||
    parsed.username ||
    parsed.password ||
    parsed.pathname !== "/" ||
    parsed.search ||
    parsed.hash
  )
    return null;

  return parsed.origin;
}

const addressedToolsets = new Set([
  "project-run",
  "company",
  "vault",
  "flow-node",
  "product-artifact",
  "product-flow",
  "scratch-ask",
  "scratch-knowledge",
  "scratch-private-knowledge",
  "scratch-personal-memory",
]);

export function resolveInstalledWorkspaceFacade(): ReturnType<typeof resolveFacadeLaunch> {
  return resolveFacadeLaunch(installedFacadeEntry);
}

export function resolveNativeFacade(
  server: McpServerInput,
  connectorOrigin: string | undefined,
  resolveLaunch: typeof resolveInstalledWorkspaceFacade = resolveInstalledWorkspaceFacade,
): McpServerInput {
  const configured = trustedWebOrigin(connectorOrigin ?? process.env.MAISTER_API_BASE_URL);
  const webOrigin = connectorOrigin !== undefined && !configured?.startsWith("https://")
    ? null
    : configured;
  const declaredOrigin = trustedWebOrigin(server.env?.MAISTER_API_BASE_URL);
  const token = server.env?.MAISTER_PROJECT_TOKEN;
  const toolset = server.env?.MAISTER_MCP_TOOLSET;
  const askHumanOrigin = server.env?.MAISTER_ASK_HUMAN_ORIGIN;
  const askHumanVersion = server.env?.MAISTER_SCOPED_ASK_VERSION;
  const nativeAskOwner = server.env?.MAISTER_NATIVE_MEDIA_ASK_OWNER;
  const mediaPublisher = server.env?.MAISTER_RUN_ATTACHMENT_PUBLISH;
  if (
    server.transport !== "stdio" ||
    !webOrigin ||
    declaredOrigin !== webOrigin ||
    !token ||
    !/^mai_[A-Za-z0-9_-]{43}$/.test(token) ||
    (toolset && !addressedToolsets.has(toolset)) ||
    (askHumanOrigin !== undefined &&
      (askHumanOrigin !== "flow-node" || (toolset !== "flow-node" && toolset !== "vault"))) ||
    (askHumanVersion !== undefined &&
      !(
        askHumanVersion === "2" &&
        ((askHumanOrigin === "flow-node" &&
          (toolset === "flow-node" || toolset === "vault")) ||
          (askHumanOrigin === undefined && toolset === "scratch-ask"))
      )) ||
    (nativeAskOwner !== undefined && !(
      (nativeAskOwner === "task" && toolset === "project-run") ||
      (nativeAskOwner === "specialist" &&
        (toolset === "project-run" || toolset === "flow-node" || toolset === "company"))
    )) ||
    (mediaPublisher !== undefined && (mediaPublisher !== "1" || !["product-flow", "product-artifact"].includes(toolset ?? "")))
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Workspace facade requires the configured Web origin and a scoped token",
      {
        details: { reason: "workspace_rejected" },
      },
    );
  const executable = resolveLaunch();
  if (!executable)
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "MAIster MCP facade is unavailable on the workspace supervisor",
      {
        details: { reason: "workspace_protocol_unsupported" },
      },
    );

  return {
    name: server.name,
    platformOrigin: "maister_facade",
    transport: "stdio",
    ...executable,
    env: {
      MAISTER_API_BASE_URL: webOrigin,
      MAISTER_PROJECT_TOKEN: token,
      ...(toolset ? { MAISTER_MCP_TOOLSET: toolset } : {}),
      ...(askHumanOrigin ? { MAISTER_ASK_HUMAN_ORIGIN: askHumanOrigin } : {}),
      ...(askHumanVersion ? { MAISTER_SCOPED_ASK_VERSION: askHumanVersion } : {}),
      ...(nativeAskOwner ? { MAISTER_NATIVE_MEDIA_ASK_OWNER: nativeAskOwner } : {}),
      ...(mediaPublisher ? { MAISTER_RUN_ATTACHMENT_PUBLISH: mediaPublisher } : {}),
    },
  };
}

export function workspaceSessionMcpServers(
  state: HostState,
  workspaceId: string,
  servers: McpServerInput[] | undefined,
  connectorOrigin?: string,
): McpServerInput[] | undefined {
  const owned = state.getWorkspaceExecutionState(workspaceId);
  if (!owned?.inputDigest) {
    if (
      servers?.some(
        ({ transport, command, distribution }) =>
          transport === "stdio" && !command && !distribution,
      )
    )
      throw new SupervisorError(
        "PRECONDITION",
        "A legacy workspace cannot resolve a host-owned facade",
      );
    return servers;
  }
  return servers?.map((server) =>
    server.platformOrigin === "maister_facade"
      ? resolveNativeFacade(server, connectorOrigin)
      : server,
  );
}
