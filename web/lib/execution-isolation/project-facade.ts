import "server-only";

import type { CreateSessionPayload } from "@/lib/execution-host/contracts";
import type { Db } from "@/lib/execution-host/db";

import { TokenAuthError, verifyToken } from "@/lib/tokens/verify";

/** Reuse the same revocation, expiry and grant checks as a request at the Web endpoint. */
export async function ownsProjectFacadeToken(
  db: Db,
  owner: Readonly<{ runId: string; projectId: string; agentId: string }>,
  token: string,
): Promise<boolean> {
  try {
    const actor = await verifyToken(token, db);
    return actor.tokenKind === "agent" && actor.originKind === "agent_run" &&
      actor.agentId === owner.agentId && actor.projectId === owner.projectId &&
      actor.boundRunId === owner.runId;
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
  return url.protocol === "https:" && url.origin === configured ? configured : undefined;
}

export function matchesProjectRunFacade(
  servers: CreateSessionPayload["mcpServers"],
  origin: string | undefined,
): boolean {
  if (!origin || servers?.length !== 1) return false;
  const [server] = servers;
  const { env } = server;
  return server.name === "maister" && server.platformOrigin === "maister_facade" &&
    server.transport === "stdio" &&
    Object.keys(server).every(key => ["name", "platformOrigin", "transport", "env"].includes(key)) &&
    env?.MAISTER_API_BASE_URL === origin && env.MAISTER_MCP_TOOLSET === "project-run" &&
    typeof env.MAISTER_PROJECT_TOKEN === "string" && env.MAISTER_PROJECT_TOKEN.length > 0 &&
    Object.keys(env).length === 3;
}
