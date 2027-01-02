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
    let maisterMemoryReceipt: string | undefined;
    const result = await dispatchTool({
      onResponse: (status, id, receipt) => {
        httpStatus = status;
        operationId = id;
        maisterMemoryReceipt = receipt;
      },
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
      ...(httpStatus !== undefined ? { _meta: {
        httpStatus,
        ...(operationId && { operationId }),
        ...(!result.isError && maisterMemoryReceipt && { maisterMemoryReceipt }),
      } } : {}),
      content: [{ type: "text" as const, text: JSON.stringify(payload) }],
    };
  });

  return server;
}

function parseHostPortList(raw: string | undefined): Set<string> | null {
  if (!raw?.trim()) return null;
  const values = raw
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
  return values.length > 0 ? new Set(values) : null;
}

function isLoopbackBindHost(host: string): boolean {
  const normalized = host.trim().toLowerCase();
  return (
    normalized === "127.0.0.1" ||
    normalized === "localhost" ||
    normalized === "::1"
  );
}

function parseValidHostHeader(
  hostHeader: string,
): { normalized: string; bare: string } | null {
  const lower = hostHeader.trim().toLowerCase();
  if (!lower) return null;

  if (lower.startsWith("[")) {
    const closeIdx = lower.indexOf("]");
    if (closeIdx < 2) return null;
    const bare = lower.slice(0, closeIdx + 1);
    const rest = lower.slice(closeIdx + 1);
    if (rest.length > 0) {
      if (!/^:[0-9]{1,5}$/.test(rest)) return null;
      const port = Number(rest.slice(1));
      if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    }
    return { normalized: lower, bare };
  }

  const colonIdx = lower.indexOf(":");
  if (colonIdx === -1) {
    return { normalized: lower, bare: lower };
  }
  if (lower.indexOf(":", colonIdx + 1) !== -1) {
    return null;
  }
  const bare = lower.slice(0, colonIdx);
  const portRaw = lower.slice(colonIdx + 1);
  if (!bare || !/^[0-9]{1,5}$/.test(portRaw)) return null;
  const port = Number(portRaw);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { normalized: lower, bare };
}

function hostMatchesAllowlist(hostHeader: string, allowed: Set<string>): boolean {
  const parsed = parseValidHostHeader(hostHeader);
  if (!parsed) return false;
  return allowed.has(parsed.normalized) || allowed.has(parsed.bare);
}

function makeDnsRebindingGuard(port: number, bindHost: string) {
  const configuredHosts = parseHostPortList(process.env.MCP_ALLOWED_HOSTS);
  const wildcardHosts = configuredHosts?.has("*") ?? false;
  const defaultHosts = new Set(["localhost", "127.0.0.1", "[::1]"]);
  const normalizedBind = bindHost.trim().toLowerCase();
  if (
    normalizedBind &&
    normalizedBind !== "0.0.0.0" &&
    normalizedBind !== "::" &&
    !isLoopbackBindHost(normalizedBind)
  ) {
    defaultHosts.add(
      normalizedBind.includes(":") && !normalizedBind.startsWith("[")
        ? `[${normalizedBind}]`
        : normalizedBind,
    );
  }
  const allowedHosts = wildcardHosts ? null : (configuredHosts ?? defaultHosts);
  const configuredOrigins = parseHostPortList(process.env.MCP_ALLOWED_ORIGINS);
  const wildcardOrigins = configuredOrigins?.has("*") ?? false;
  const defaultOrigins = new Set([
    `http://localhost:${port}`,
    `http://127.0.0.1:${port}`,
    `http://[::1]:${port}`,
    `https://localhost:${port}`,
    `https://127.0.0.1:${port}`,
    `https://[::1]:${port}`,
    "http://localhost",
    "http://127.0.0.1",
    "http://[::1]",
    "https://localhost",
    "https://127.0.0.1",
    "https://[::1]",
  ]);
  const allowedOrigins = wildcardOrigins
    ? null
    : (configuredOrigins ?? defaultOrigins);

  return (req: IncomingMessage): string | null => {
    const hosts = req.headersDistinct.host;
    if (!hosts || hosts.length !== 1 || !hosts[0]?.trim()) {
      return "missing_or_invalid_host";
    }
    const host = hosts[0].trim();
    if (/[\s/@?#\\]/.test(host) || !parseValidHostHeader(host)) {
      return "invalid_host_header";
    }
    if (allowedHosts && !hostMatchesAllowlist(host, allowedHosts)) {
      return "disallowed_host";
    }
    const origins = req.headersDistinct.origin;
    if (origins && origins.length > 0) {
      if (origins.length !== 1) return "disallowed_origin";
      const origin = origins[0]!.trim().toLowerCase();
      if (allowedOrigins && !allowedOrigins.has(origin))
        return "disallowed_origin";
    }
    return null;
  };
}

let checkDnsRebinding: ((req: IncomingMessage) => string | null) | undefined;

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
  const rebindingReason = checkDnsRebinding?.(req);
  if (rebindingReason) {
    log.warn({ transport: "http", reason: rebindingReason }, "mcp-request-refused");
    res.writeHead(403, { "Content-Type": "application/json" }).end(
      JSON.stringify({ code: "UNAUTHORIZED", message: "Forbidden host or origin" }),
    );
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

  const shutdown = (signal: string) => {
    log.info({ signal }, "mcp-stdio-shutdown");
    void server.close().finally(() => process.exit(0));
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
} else {
  const rawPort = process.env.MCP_PORT ?? "3001";
  const MCP_PORT = Number(rawPort);
  if (!/^[0-9]{1,5}$/.test(rawPort) || !Number.isInteger(MCP_PORT) || MCP_PORT < 1 || MCP_PORT > 65535) {
    log.error({ port: rawPort }, "invalid MCP_PORT");
    process.exit(1);
  }
  const MCP_HOST = process.env.MCP_HOST?.trim() || "0.0.0.0";
  checkDnsRebinding = makeDnsRebindingGuard(MCP_PORT, MCP_HOST);

  const httpServer = createServer(handleHttp);
  httpServer.on("error", (err) => {
    log.error(
      {
        host: MCP_HOST,
        port: MCP_PORT,
        err: err instanceof Error ? err.message : String(err),
      },
      "mcp-http-listen-failed",
    );
    process.exit(1);
  });
  httpServer.listen(MCP_PORT, MCP_HOST, () => {
    log.info({ host: MCP_HOST, port: MCP_PORT }, "mcp-http-ready");
  });

  const shutdown = (signal: string) => {
    log.info({ signal }, "mcp-http-shutdown");
    httpServer.close(() => process.exit(0));
    httpServer.closeIdleConnections?.();
    setTimeout(() => process.exit(0), 5_000).unref();
  };
  process.once("SIGTERM", () => shutdown("SIGTERM"));
  process.once("SIGINT", () => shutdown("SIGINT"));
}
