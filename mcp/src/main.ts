// MCP facade entry point.
// Transport selection:
//   --stdio  or  MCP_TRANSPORT=stdio  → StdioServerTransport (local, env token)
//   default                            → StreamableHTTPServerTransport on :3001 (remote, per-request bearer)
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import pino from "pino";

import { isSpaceRepositoryTool } from "../../runtime/space-repository-tools";
import { deliveryRequestPaths } from "../../runtime/execution-host-http-proof";
import { facadeProbeHeader } from "../../runtime/execution-host-facade-probe";

import { isKnowledgeTool } from "./knowledge-tools";
import { httpAuthContext, type AuthContext } from "./auth";
import { isLaunchAdmissionTool } from "./task-launch-tools";
import {
  dispatchTool,
  isDelegationAdmissionTool,
  isToolInToolset,
  toolNamesForToolset,
  toolSpecForToolset,
} from "./tools";

const log = pino({
  level: process.env.LOG_LEVEL ?? "info",
  transport:
    process.env.NODE_ENV !== "production"
      ? { target: "pino-pretty", options: { colorize: true } }
      : undefined,
}).child({ service: "maister-mcp" });

const BASE_URL = process.env.MAISTER_API_BASE_URL ?? "http://localhost:3000";
// Named company/librarian processes expose only their declared tool subset.
// Current token, owner and action authority are still enforced by the routes.
const TOOLSET = process.env.MAISTER_MCP_TOOLSET;
const ASK_HUMAN_VERSION = process.env.MAISTER_SCOPED_ASK_VERSION;
const NATIVE_ASK_OWNER = process.env.MAISTER_NATIVE_MEDIA_ASK_OWNER;
const MEDIA_PUBLISHER = process.env.MAISTER_RUN_ATTACHMENT_PUBLISH;
const ASK_HUMAN_ORIGIN = process.env.MAISTER_ASK_HUMAN_ORIGIN;
const INSTALLATION_SCOPES = (
  process.env.MAISTER_INSTALLATION_SCOPES ?? ""
).split(",");

// --- publish the canonical JSON Schemas and dispatch external facade tools ---

function buildServer(transportType: "stdio" | "http"): Server {
  const server = new Server(
    { name: "maister-mcp", version: "0.0.1" },
    { capabilities: { tools: {} } },
  );

  // A generic Zod record serializes to an empty object schema in the SDK.
  // Publish the JSON Schemas directly; the ext routes own input validation.
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: toolNamesForToolset(
      TOOLSET,
      INSTALLATION_SCOPES,
      ASK_HUMAN_ORIGIN,
      MEDIA_PUBLISHER,
    ).map((name) => ({
      name,
      ...toolSpecForToolset(name, TOOLSET, ASK_HUMAN_ORIGIN, ASK_HUMAN_VERSION, NATIVE_ASK_OWNER),
      execution: { taskSupport: "forbidden" as const },
    })),
  }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    const toolName = params.name;

    if (transportType === "stdio" && process.env.MAISTER_MCP_FACADE_PROBE === "1" &&
      toolName === "maister_internal_facade_probe") {
      const args = params.arguments;
      const refusal = { isError: true, content: [{ type: "text" as const, text: "Project façade verification failed" }] };
      if (!BASE_URL.startsWith("https://") || typeof args?.authorization !== "string" ||
          !args.proof || typeof args.proof !== "object" || JSON.stringify(args.proof).length > 4096)
        return refusal;
      try {
        const reply = await fetch(new URL(deliveryRequestPaths.facadeProbe, BASE_URL), {
          method: "POST", headers: { authorization: args.authorization, "content-type": "application/json" },
          body: JSON.stringify(args.proof), redirect: "error",
          signal: AbortSignal.any([extra.signal, AbortSignal.timeout(6_000)]),
        });
        if (reply.status !== 204) {
          await reply.body?.cancel();
          return refusal;
        }
        return { content: [], structuredContent: { challenge: reply.headers.get(facadeProbeHeader) } };
      } catch {
        return refusal;
      }
    }

    if (
      !isToolInToolset(toolName, TOOLSET, INSTALLATION_SCOPES, ASK_HUMAN_ORIGIN, MEDIA_PUBLISHER)
    ) {
      return {
        isError: true,
        content: [
          { type: "text" as const, text: `Tool ${toolName} not found` },
        ],
      };
    }
    let ctx: AuthContext;

    if (transportType === "stdio") {
      ctx = {
        transport: "stdio",
        env: process.env as {
          MAISTER_PROJECT_TOKEN?: string;
          MAISTER_ACCESS_TOKEN?: string;
        },
      };
    } else {
      // Under Streamable-HTTP, headers are lowercased in the RequestInfo.
      // extra.requestInfo?.headers is IsomorphicHeaders = Record<string, string | string[] | undefined>
      const httpCtx = httpAuthContext(
        extra.requestInfo?.headers["authorization"],
      );

      if (!httpCtx.inboundAuthorization) {
        log.warn({ tool: toolName }, "rejected-no-bearer");
      }

      ctx = httpCtx;
    }

    log.info({ tool: toolName }, "tool-invoke");

    const result = await dispatchTool({
      name: toolName,
      args: params.arguments ?? {},
      ctx,
      baseUrl: BASE_URL,
      signal: extra.signal,
      toolset: TOOLSET,
      askHumanOrigin: ASK_HUMAN_ORIGIN,
      askHumanVersion: ASK_HUMAN_VERSION,
      nativeAskOwner: NATIVE_ASK_OWNER,
    });

    if (result.isError) {
      log.error(
        {
          tool: toolName,
          status: result.status,
          reason:
            result.publicBody?.details &&
            typeof result.publicBody.details === "object"
              ? (result.publicBody.details as { reason?: unknown }).reason
              : undefined,
        },
        "tool-error",
      );

      return {
        isError: true,
        content: [
          {
            type: "text" as const,
            text:
              (toolName === "hitl_respond" ||
                toolName === "ask_human" ||
                isLaunchAdmissionTool(toolName) ||
                isDelegationAdmissionTool(toolName) ||
                isKnowledgeTool(toolName) ||
                isSpaceRepositoryTool(toolName)) &&
              result.publicBody
                ? JSON.stringify(result.publicBody)
                : (result.message ?? `Error ${result.status}`),
          },
        ],
      };
    }

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result),
        },
      ],
    };
  });

  return server;
}

// --- transport selection ---

const useStdio =
  process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";

if (useStdio) {
  const server = buildServer("stdio");
  const transport = new StdioServerTransport();

  await server.connect(transport);
  log.info("mcp-stdio-ready");
} else {
  const MCP_PORT = parseInt(process.env.MCP_PORT ?? "3001", 10);

  // Stateless Streamable-HTTP: every POST /mcp is self-contained.
  // ADR-047: NEVER fall back to an env token under HTTP — if the bearer
  // is missing the tool itself returns 401, the server never consults env.
  const httpServer = createServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/mcp") {
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: () => randomUUID(),
      });
      const server = buildServer("http");

      await server.connect(transport);
      await transport.handleRequest(req, res);
    } else if (req.method === "GET" && req.url === "/health") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
    } else {
      res.writeHead(404);
      res.end();
    }
  });

  httpServer.listen(MCP_PORT, "0.0.0.0", () => {
    log.info({ port: MCP_PORT }, "mcp-http-ready");
  });
}
