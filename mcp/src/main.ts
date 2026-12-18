// MCP facade entry point.
// Transport selection:
//   --stdio  or  MCP_TRANSPORT=stdio  → StdioServerTransport (local, env token)
//   default                            → StreamableHTTPServerTransport on :3001 (remote, per-request bearer)
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import pino from "pino";

import { deliveryRequestPaths } from "../../runtime/execution-host-http-proof";
import { facadeProbeHeader } from "../../runtime/execution-host-facade-probe";

import { httpAuthContext, type AuthContext } from "./auth";
import { resolveToolset } from "./toolsets";
import {
  dispatchTool,
  isToolInToolset,
  toolNamesForToolset,
  toolSpecForToolset,
} from "./tools";

const output = process.env.NODE_ENV === "production"
  ? pino.destination(2)
  : pino.transport({ target: "pino-pretty", options: { colorize: true, destination: 2 } });
const log = pino({ level: process.env.LOG_LEVEL ?? "info" }, output)
  .child({ service: "maister-mcp" });

const BASE_URL = process.env.MAISTER_API_BASE_URL ?? "http://localhost:3000";
// Named company/librarian processes expose only their declared tool subset.
// Current token, owner and action authority are still enforced by the routes.
const TOOLSET = resolveToolset(process.env.MAISTER_MCP_TOOLSET);
const ASK_HUMAN_VERSION = process.env.MAISTER_SCOPED_ASK_VERSION;
const NATIVE_ASK_OWNER = process.env.MAISTER_NATIVE_MEDIA_ASK_OWNER;
const MEDIA_PUBLISHER = process.env.MAISTER_RUN_ATTACHMENT_PUBLISH;
const ASK_HUMAN_ORIGIN = process.env.MAISTER_ASK_HUMAN_ORIGIN;
const INSTALLATION_SCOPES = (
  process.env.MAISTER_INSTALLATION_SCOPES ?? ""
).split(",");

// --- publish the canonical JSON Schemas and dispatch external facade tools ---

function buildServer(ctx: AuthContext): Server {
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

    if (ctx.transport === "stdio" && process.env.MAISTER_MCP_FACADE_PROBE === "1" &&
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
    log.info({ transport: ctx.transport, tool: toolName }, "tool-invoke");

    let httpStatus: number | undefined;
    let operationId: string | undefined;
    const result = await dispatchTool({
      onResponse: (status, id) => { httpStatus = status; operationId = id; },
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
    }

    const payload = result.isError
      ? result.publicBody ?? { code: result.code ?? "CONFIG", message: result.message }
      : result;
    return {
      ...(result.isError ? { isError: true } : {}),
      ...(httpStatus !== undefined ? { _meta: { httpStatus, ...(operationId && { operationId }) } } : {}),
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  });

  return server;
}

async function handleHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const pathname = URL.parse(req.url ?? "", "http://localhost")?.pathname;
  if (pathname === "/health" && req.method === "GET") {
    res.writeHead(200, { "Content-Type": "application/json" }).end('{"status":"ok"}');
    return;
  }
  if (pathname !== "/mcp") {
    res.writeHead(404).end();
    return;
  }
  if (req.method !== "POST") {
    res.writeHead(405, { Allow: "POST" }).end();
    return;
  }
  const ctx = httpAuthContext(req.headersDistinct.authorization);
  if (!ctx.inboundAuthorization) {
    res.writeHead(401, { "WWW-Authenticate": "Bearer" }).end();
    return;
  }

  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
  const server = buildServer(ctx);
  const close = () => {
    res.off("finish", close);
    res.off("error", close);
    res.off("close", close);
    const reason = res.writableFinished ? "finished" : "disconnected";
    log.info({ transport: "http", status: res.statusCode, reason }, "mcp-request-closed");
    // The SDK closes the attached transport and aborts each in-flight handler.
    void server.close().catch(() => log.error("mcp-transport-close-failed"));
  };
  res.once("finish", close);
  res.once("close", close);
  res.once("error", close);
  try {
    await server.connect(transport);
    if (!res.destroyed) await transport.handleRequest(req, res);
  } catch {
    log.error({ transport: "http", stage: "handle" }, "mcp-request-failed");
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
}

// --- transport selection ---

const useStdio =
  process.argv.includes("--stdio") || process.env.MCP_TRANSPORT === "stdio";

if (useStdio) {
  const server = buildServer({ transport: "stdio", env: process.env });
  const transport = new StdioServerTransport();

  await server.connect(transport);
  log.info("mcp-stdio-ready");
} else {
  const MCP_PORT = parseInt(process.env.MCP_PORT ?? "3001", 10);

  const httpServer = createServer(handleHttp);
  httpServer.listen(MCP_PORT, "0.0.0.0", () => {
    log.info({ port: MCP_PORT }, "mcp-http-ready");
  });
}
