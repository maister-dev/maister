import "server-only";

import type { CreateSessionPayload } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";

import { eq } from "drizzle-orm";

import { flowQuestionTokenPrefix } from "@/lib/agents/tokens";
import { projectTokens } from "@/lib/db/schema";
import { TokenAuthError, verifyToken } from "@/lib/tokens/verify";

/** Reuse the same revocation, expiry and grant checks as a request at the Web endpoint. */
export async function ownsProjectFacadeToken(
  db: Db,
  owner: Readonly<{ runId: string; projectId: string; agentId: string }>,
  token: string,
): Promise<boolean> {
  try {
    const actor = await verifyToken(token, db);

    return (
      actor.tokenKind === "agent" &&
      actor.originKind === "agent_run" &&
      actor.agentId === owner.agentId &&
      actor.projectId === owner.projectId &&
      actor.boundRunId === owner.runId
    );
  } catch (error) {
    if (error instanceof TokenAuthError) return false;
    throw error;
  }
}

export async function ownsFlowNodeFacadeToken(
  db: Db,
  owner: Readonly<{
    runId: string;
    projectId: string;
    nodeAttemptId: string;
    assignmentId: string;
    promptOrdinal: number;
  }>,
  token: string,
): Promise<boolean> {
  try {
    const actor = await verifyToken(token, db);

    if (
      actor.tokenKind !== "project" ||
      actor.originKind !== "orchestrator_run" ||
      actor.projectId !== owner.projectId ||
      actor.boundRunId !== owner.runId ||
      actor.agentId !== null ||
      !actor.scopes.includes("hitl:request")
    )
      return false;
    const [row] = await db
      .select({
        name: projectTokens.name,
        nodeAttemptId: projectTokens.knowledge_node_attempt_id,
      })
      .from(projectTokens)
      .where(eq(projectTokens.id, actor.tokenId))
      .limit(1);

    return (
      row?.nodeAttemptId === owner.nodeAttemptId &&
      typeof row.name === "string" &&
      row.name.startsWith(
        flowQuestionTokenPrefix(
          owner.runId,
          owner.assignmentId,
          owner.promptOrdinal,
        ),
      )
    );
  } catch (error) {
    if (error instanceof TokenAuthError) return false;
    throw error;
  }
}

export async function ownsCompanyFacadeToken(
  db: Db,
  owner: Readonly<{
    runId: string;
    companyId: string;
    agentId?: string;
    nodeAttemptId?: string;
  }>,
  token: string,
): Promise<boolean> {
  try {
    const actor = await verifyToken(token, db);

    if (
      actor.tokenKind !== "agent" ||
      actor.companyId !== owner.companyId ||
      actor.projectId !== null ||
      actor.installationScope ||
      (owner.agentId !== undefined && actor.agentId !== owner.agentId)
    )
      return false;
    const [row] = await db
      .select({
        companyRunId: projectTokens.company_run_id,
        nodeAttemptId: projectTokens.knowledge_node_attempt_id,
      })
      .from(projectTokens)
      .where(eq(projectTokens.id, actor.tokenId))
      .limit(1);

    return (
      row?.companyRunId === owner.runId &&
      row.nodeAttemptId === (owner.nodeAttemptId ?? null)
    );
  } catch (error) {
    if (error instanceof TokenAuthError) return false;
    throw error;
  }
}

/** Only the configured canonical Web origin may be forwarded by a direct supervisor. */
export function protectedFacadeOrigin(): string | undefined {
  const configured = process.env.MAISTER_API_BASE_URL;

  if (!configured || !URL.canParse(configured)) return undefined;
  const url = new URL(configured);

  return url.protocol === "https:" && url.origin === configured
    ? configured
    : undefined;
}

function isBaseFacadeServer(
  server: NonNullable<CreateSessionPayload["mcpServers"]>[number] | undefined,
): server is NonNullable<CreateSessionPayload["mcpServers"]>[number] {
  return Boolean(
    server &&
    server.name === "maister" &&
    server.platformOrigin === "maister_facade" &&
    server.transport === "stdio" &&
    Object.keys(server).every((key) =>
      ["name", "platformOrigin", "transport", "env"].includes(key),
    ),
  );
}

export function matchesProjectRunFacade(
  servers: CreateSessionPayload["mcpServers"],
  origin: string | undefined,
): boolean {
  if (!origin || servers?.length !== 1) return false;
  const [server] = servers;
  const { env } = server;

  return (
    isBaseFacadeServer(server) &&
    env?.MAISTER_API_BASE_URL === origin &&
    env.MAISTER_MCP_TOOLSET === "project-run" &&
    typeof env.MAISTER_PROJECT_TOKEN === "string" &&
    env.MAISTER_PROJECT_TOKEN.length > 0 &&
    Object.keys(env).length === 3
  );
}

export function matchesFlowNodeAskFacade(
  servers: CreateSessionPayload["mcpServers"],
  origin: string | undefined,
): boolean {
  if (!origin || servers?.length !== 1) return false;
  const [server] = servers;
  const { env } = server;

  if (!isBaseFacadeServer(server) || !env) return false;
  const allowedKeys = new Set([
    "MAISTER_API_BASE_URL",
    "MAISTER_MCP_TOOLSET",
    "MAISTER_PROJECT_TOKEN",
    "MAISTER_ASK_HUMAN_ORIGIN",
    "MAISTER_SCOPED_ASK_VERSION",
    "MAISTER_NATIVE_MEDIA_ASK_OWNER",
  ]);

  return (
    env.MAISTER_API_BASE_URL === origin &&
    env.MAISTER_MCP_TOOLSET === "flow-node" &&
    env.MAISTER_ASK_HUMAN_ORIGIN === "flow-node" &&
    env.MAISTER_SCOPED_ASK_VERSION === "2" &&
    typeof env.MAISTER_PROJECT_TOKEN === "string" &&
    env.MAISTER_PROJECT_TOKEN.length > 0 &&
    (env.MAISTER_NATIVE_MEDIA_ASK_OWNER === undefined ||
      env.MAISTER_NATIVE_MEDIA_ASK_OWNER === "specialist") &&
    Object.keys(env).every((key) => allowedKeys.has(key))
  );
}

export function matchesCompanyFacade(
  servers: CreateSessionPayload["mcpServers"],
  origin: string | undefined,
): boolean {
  if (!origin || servers?.length !== 1) return false;
  const [server] = servers;
  const { env } = server;

  if (!isBaseFacadeServer(server) || !env) return false;
  const allowedKeys = new Set([
    "MAISTER_API_BASE_URL",
    "MAISTER_MCP_TOOLSET",
    "MAISTER_PROJECT_TOKEN",
    "MAISTER_NATIVE_MEDIA_ASK_OWNER",
  ]);

  return (
    env.MAISTER_API_BASE_URL === origin &&
    env.MAISTER_MCP_TOOLSET === "company" &&
    typeof env.MAISTER_PROJECT_TOKEN === "string" &&
    env.MAISTER_PROJECT_TOKEN.length > 0 &&
    (env.MAISTER_NATIVE_MEDIA_ASK_OWNER === undefined ||
      env.MAISTER_NATIVE_MEDIA_ASK_OWNER === "specialist") &&
    Object.keys(env).every((key) => allowedKeys.has(key))
  );
}

export function matchesDeclaredHttpMcpServer(
  server: NonNullable<CreateSessionPayload["mcpServers"]>[number],
  allowedOrigins: readonly string[],
): boolean {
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
  const url = new URL(server.url);

  return (
    url.protocol === "https:" &&
    url.username === "" &&
    url.password === "" &&
    url.hash === "" &&
    allowedOrigins.includes(url.origin)
  );
}
