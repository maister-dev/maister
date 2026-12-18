import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

import { resolveMcpHeaderRecord, resolveMcpMap } from "./mcp-values.js";

// ADR-129 (W-F) + ADR-179: a real MCP `initialize` handshake against a target
// server. The web tier sends `env`/`headers` VALUE maps; a `literal` is used as
// written and an `env:NAME` reference is resolved HERE from `process.env` — the
// value behind a reference never crosses the wire or a log.
// Deferred-release: `transport.close()` (SDK: SIGTERM → grace → SIGKILL) runs on
// EVERY path (success, handshake error, timeout, spawn error) in `finally`.

export const MCP_PROBE_TIMEOUT_MS = Number(
  process.env.MAISTER_MCP_PROBE_TIMEOUT_MS ?? 8_000,
);

export type McpProbeRequest = {
  transport: "stdio" | "sse" | "http";
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  url?: string;
  headers?: Record<string, string>;
  bearerTokenEnv?: string;
};

export type McpProbeResult = {
  ok: boolean;
  latencyMs?: number;
  serverInfo?: { name: string; version: string } | null;
  reason?: string;
};

export type ProbeOptions = {
  timeoutMs?: number;
  requiredTools?: readonly string[];
  projectFacadeProof?: Readonly<{ proof: Record<string, unknown>; authorization: string; challenge: string }>;
  requireChildExit?: boolean;
  // Test seam: inject a transport (e.g. to spy on close for the deferred-release
  // regression) instead of building the real SDK transport from the request.
  createTransport?: (req: McpProbeRequest) => Transport;
};

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// Build the transport-appropriate SDK client transport. Exported so the "three
// transports shaped correctly" contract is unit-testable.
export function buildMcpTransport(req: McpProbeRequest): Transport {
  if (req.transport === "stdio") {
    return new StdioClientTransport({
      command: req.command ?? "",
      args: req.args ?? [],
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        ...resolveMcpMap(req.env),
      },
      stderr: "ignore",
    });
  }

  const url = new URL(req.url ?? "");
  const headers = resolveMcpHeaderRecord(req.headers, req.bearerTokenEnv);
  const requestInit = { headers };

  return req.transport === "sse"
    ? new SSEClientTransport(url, { requestInit })
    : new StreamableHTTPClientTransport(url, { requestInit });
}

function withTimeout<T>(ms: number, p: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`mcp probe timed out after ${ms}ms`)),
      ms,
    );

    p.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        clearTimeout(timer);
        reject(err);
      },
    );
  });
}

export async function probeMcpServer(
  req: McpProbeRequest,
  opts: ProbeOptions = {},
): Promise<McpProbeResult> {
  const timeoutMs = opts.timeoutMs ?? MCP_PROBE_TIMEOUT_MS;
  const transport = (opts.createTransport ?? buildMcpTransport)(req);
  const client = new Client(
    { name: "maister-mcp-probe", version: "1.0.0" },
    { capabilities: {} },
  );
  const startedAt = Date.now();
  let stdioChildObserved = false;
  let stdioClosed = false;
  let resolveStdioClosed: (() => void) | undefined;
  const stdioClosedPromise = new Promise<void>((resolve) => {
    resolveStdioClosed = resolve;
  });
  if (transport instanceof StdioClientTransport) {
    const existingOnClose = transport.onclose;
    transport.onclose = () => {
      stdioClosed = true;
      resolveStdioClosed?.();
      existingOnClose?.();
    };
    const origStart = transport.start.bind(transport);
    transport.start = async () => {
      await origStart();
      if (transport.pid !== null) stdioChildObserved = true;
    };
  }

  let result: McpProbeResult;
  try {
    const connect = client.connect(transport);

    // On timeout the connect promise loses the race but keeps running; closing
    // the transport rejects it. Swallow that late rejection.
    connect.catch(() => {});
    await withTimeout(timeoutMs, (async () => {
      await connect;
      if (!opts.requiredTools?.length) return;
      const { tools } = await client.listTools();
      const exposed = new Set(tools.map(({ name }) => name));
      if (opts.requiredTools.some((name) => !exposed.has(name)))
        throw new Error("The MCP process did not advertise its required tools");
      if (opts.projectFacadeProof) {
        const { proof, authorization, challenge } = opts.projectFacadeProof;
        const witness = await client.callTool({ name: "maister_internal_facade_probe", arguments: { proof, authorization } });
        if (witness.isError || !witness.structuredContent ||
            typeof witness.structuredContent !== "object" ||
            !("challenge" in witness.structuredContent) || witness.structuredContent.challenge !== challenge)
          throw new Error("The installed MCP process could not verify the project binding with Web");
      }
    })());

    const info = client.getServerVersion();

    result = {
      ok: true,
      latencyMs: Date.now() - startedAt,
      serverInfo: info ? { name: info.name, version: info.version } : null,
    };
  } catch (err) {
    result = { ok: false, reason: errorMessage(err) };
  }

  // The SDK may return from close immediately after sending SIGKILL, or clear
  // `_process` early when malformed stdout triggers an internal close.
  let closeError: unknown;
  try {
    if (
      transport instanceof StdioClientTransport &&
      (stdioChildObserved || transport.pid !== null)
    ) {
      await transport.close();
      if (!stdioClosed) {
        await withTimeout(2_000, stdioClosedPromise);
      }
    } else {
      await transport.close();
    }
  } catch (err) {
    closeError = err;
  }
  if (closeError !== undefined) {
    if (opts.requireChildExit) throw closeError;
    return { ok: false, reason: errorMessage(closeError) };
  }
  return result;
}
