import type { Duplex, Readable, Writable } from "node:stream";

import {
  CallToolRequestSchema,
  isJSONRPCError,
  isJSONRPCNotification,
  isJSONRPCRequest,
  isJSONRPCResultResponse,
  JSONRPCMessageSchema,
} from "@modelcontextprotocol/sdk/types.js";

const maxFrameBytes = 4 * 1024 * 1024;
const maxPendingRequests = 16;

export type ProtectedMcpBridgeInput = Readonly<{
  /** Connected IPC whose peer has already been verified against the session. */
  peer: Duplex;
  /** Dedicated trusted façade in its own supervisor-owned scope. */
  facade: Readonly<{
    stdin: Writable;
    stdout: Readable;
    /** Resolve only after both scopes are retired and their retirement is verified. */
    retire: () => Promise<void>;
  }>;
  /** Aborts on Stop, assignment change or loss of either scope. */
  ownerSignal: AbortSignal;
  /** Recheck the exact verified peer, session and façade ownership. */
  isOwnerCurrent: () => boolean;
  /** Recheck the applied session, current grant and exact Run or node attempt. */
  canCallTools: () => boolean;
  expiresAtMs: number;
  leaseMs: number;
}>;

class ProtectedMcpBridgeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtectedMcpBridgeError";
  }
}

async function* readFrames(stream: Readable): AsyncGenerator<Buffer> {
  const buffer = Buffer.allocUnsafe(maxFrameBytes);
  let bytes = 0;

  for await (const chunk of stream as AsyncIterable<Buffer>) {
    for (let offset = 0; offset < chunk.length;) {
      const newline = chunk.indexOf(10, offset);
      const end = newline < 0 ? chunk.length : newline + 1;
      const length = end - offset;

      if (bytes + length > maxFrameBytes)
        throw new ProtectedMcpBridgeError(
          "Protected MCP frame exceeds its size limit",
        );
      chunk.copy(buffer, bytes, offset, end);
      bytes += length;
      offset = end;
      if (newline >= 0) {
        yield Buffer.from(buffer.subarray(0, bytes));
        bytes = 0;
      }
    }
  }
  if (bytes !== 0)
    throw new ProtectedMcpBridgeError("Truncated protected MCP message");
}

function decodeFrame(frame: Buffer) {
  try {
    const json: unknown = JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(frame),
    );

    return JSONRPCMessageSchema.parse(json);
  } catch {
    throw new ProtectedMcpBridgeError("Invalid protected MCP message");
  }
}

function encodeFrame(message: ReturnType<typeof decodeFrame>): Buffer {
  const encoded = Buffer.from(`${JSON.stringify(message)}\n`, "utf8");

  if (encoded.byteLength > maxFrameBytes)
    throw new ProtectedMcpBridgeError(
      "Protected MCP frame exceeds its size limit",
    );

  return encoded;
}

function writeFrame(stream: Writable, frame: Buffer): Promise<void> {
  return new Promise((resolve, reject) => {
    stream.write(frame, (error) => (error ? reject(error) : resolve()));
  });
}

/** Bridge only the existing stdio tool surface for the lifetime of one verified session. */
export async function runProtectedMcpBridge(
  input: ProtectedMcpBridgeInput,
): Promise<void> {
  const { peer, facade, ownerSignal } = input;
  const deadline = performance.now() + input.leaseMs;
  const pending = new Map<string | number, string>();
  const discoveryMethods = new Set(["initialize", "tools/list", "ping"]);
  const closed = new AbortController();
  const stop = () =>
    closed.abort(new ProtectedMcpBridgeError("Protected MCP session ended"));
  let initializeSent = false;
  let writingToolResponse = false;

  function assertOwner(): void {
    if (closed.signal.aborted) throw closed.signal.reason;
    if (ownerSignal.aborted || !input.isOwnerCurrent())
      throw new ProtectedMcpBridgeError(
        "Protected MCP owner is no longer current",
      );
    if (Date.now() >= input.expiresAtMs || performance.now() >= deadline)
      throw new ProtectedMcpBridgeError("Protected MCP lease expired");
  }

  function assertToolGrant(): void {
    if (!input.canCallTools())
      throw new ProtectedMcpBridgeError(
        "Protected MCP tool authority is unavailable",
      );
    assertOwner();
  }

  async function forwardRequests(): Promise<void> {
    for await (const frame of readFrames(peer)) {
      assertOwner();
      const message = decodeFrame(frame);

      if (isJSONRPCRequest(message)) {
        if (message.method === "tools/call") {
          if (!CallToolRequestSchema.safeParse(message).success)
            throw new ProtectedMcpBridgeError(
              "Invalid protected MCP tool request",
            );
        } else if (!discoveryMethods.has(message.method)) {
          throw new ProtectedMcpBridgeError(
            "Unsupported protected MCP request",
          );
        }
        if (message.method === "initialize") {
          if (initializeSent)
            throw new ProtectedMcpBridgeError(
              "Protected MCP session already initialized",
            );
          initializeSent = true;
        }
        if (pending.has(message.id) || pending.size >= maxPendingRequests)
          throw new ProtectedMcpBridgeError(
            "Protected MCP request limit exceeded",
          );
        pending.set(message.id, message.method);
      } else if (
        !isJSONRPCNotification(message) ||
        message.method !== "notifications/initialized"
      ) {
        throw new ProtectedMcpBridgeError("Unsupported protected MCP message");
      }
      assertOwner();
      if (isJSONRPCRequest(message) && message.method === "tools/call")
        assertToolGrant();
      await writeFrame(facade.stdin, encodeFrame(message));
    }
  }

  async function forwardResponses(): Promise<void> {
    for await (const frame of readFrames(facade.stdout)) {
      assertOwner();
      const message = decodeFrame(frame);

      if (!isJSONRPCResultResponse(message) && !isJSONRPCError(message))
        throw new ProtectedMcpBridgeError(
          "Unsupported protected MCP façade response",
        );
      if (message.id === undefined)
        throw new ProtectedMcpBridgeError("Missing protected MCP response ID");
      const method = pending.get(message.id);

      if (method === undefined)
        throw new ProtectedMcpBridgeError(
          "Unexpected protected MCP response ID",
        );
      writingToolResponse = method === "tools/call";
      pending.delete(message.id);
      assertOwner();
      if (writingToolResponse) assertToolGrant();
      try {
        await writeFrame(peer, encodeFrame(message));
      } finally {
        writingToolResponse = false;
      }
    }
  }

  ownerSignal.addEventListener("abort", stop, { once: true });
  const streams = [peer, facade.stdin, facade.stdout];
  const streamFailure = () =>
    closed.abort(new ProtectedMcpBridgeError("Protected MCP IPC failed"));

  for (const stream of streams) {
    stream.on("error", streamFailure);
    stream.once("close", stop);
  }
  const cancelled = new Promise<never>((_resolve, reject) => {
    closed.signal.addEventListener(
      "abort",
      () => reject(closed.signal.reason),
      { once: true },
    );
  });
  const expiry = setInterval(() => {
    try {
      assertOwner();
      if (writingToolResponse || [...pending.values()].includes("tools/call"))
        assertToolGrant();
    } catch (error) {
      closed.abort(error);
    }
  }, 100);
  const leaseExpiry = setTimeout(
    () => {
      closed.abort(new ProtectedMcpBridgeError("Protected MCP lease expired"));
    },
    Math.max(
      1,
      Math.min(input.expiresAtMs - Date.now(), input.leaseMs, 2 ** 31 - 1),
    ),
  );

  async function exchange(): Promise<void> {
    if (
      !Number.isSafeInteger(input.expiresAtMs) ||
      !Number.isSafeInteger(input.leaseMs) ||
      input.leaseMs <= 0
    )
      throw new ProtectedMcpBridgeError("Invalid protected MCP lease");
    assertOwner();
    await Promise.race([forwardRequests(), forwardResponses()]);
  }

  try {
    await Promise.race([exchange(), cancelled]);
  } finally {
    stop();
    clearTimeout(leaseExpiry);
    clearInterval(expiry);
    ownerSignal.removeEventListener("abort", stop);
    for (const stream of streams) {
      stream.removeListener("close", stop);
      stream.destroy();
    }
    await facade.retire();
  }
}
