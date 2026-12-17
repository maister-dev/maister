#!/usr/bin/env node
// Real ACP child fixture for T24 (SID-10 / EDGE-SID-08):
// - Logs every prompt invocation to MAISTER_ACP_INVOCATION_LOG (if set) so tests
//   can assert ZERO ACP invocations when confinement or integrity fails.
// - Opens every `resource_link` `file://` URI from disk, computes SHA-256 and
//   byte length, verifies PNG IHDR header/dimensions for image/png resources,
//   checks whether the file is read-only, and returns the exact ordered report
//   as an `agent_message_chunk`.

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { serveAgent } from "./acp-agent-app.mjs";

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

function decodePngMetadata(bytes) {
  if (bytes.length < 24 || !bytes.subarray(0, 8).equals(PNG_MAGIC)) {
    return null;
  }
  const chunkType = bytes.subarray(12, 16).toString("ascii");
  if (chunkType !== "IHDR") return null;
  return {
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bitDepth: bytes.readUInt8(24),
    colorType: bytes.readUInt8(25),
  };
}

class ResourceReaderAgent {
  constructor(connection) {
    this.connection = connection;
    this.nextSessionId = 1;
  }

  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: { loadSession: false, promptCapabilities: { image: true } },
    };
  }

  async authenticate() {
    return {};
  }

  async newSession() {
    return { sessionId: `reader-session-${this.nextSessionId++}` };
  }

  async prompt(params) {
    const logPath = process.env.MAISTER_ACP_INVOCATION_LOG;
    const inspectedBlocks = [];

    for (const block of params.prompt ?? []) {
      if (block.type === "text") {
        inspectedBlocks.push({ type: "text", text: block.text });
      } else if (block.type === "image") {
        const bytes = Buffer.from(block.data, "base64");
        inspectedBlocks.push({
          type: "image",
          mimeType: block.mimeType,
          byteSize: bytes.byteLength,
          sha256: createHash("sha256").update(bytes).digest("hex"),
          png: decodePngMetadata(bytes),
        });
      } else if (block.type === "resource_link") {
        const fsPath = fileURLToPath(block.uri);
        const bytes = readFileSync(fsPath);
        const st = statSync(fsPath);
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const png =
          block.mimeType === "image/png" || bytes.subarray(0, 8).equals(PNG_MAGIC)
            ? decodePngMetadata(bytes)
            : null;
        inspectedBlocks.push({
          type: "resource_link",
          name: block.name,
          mimeType: block.mimeType ?? null,
          fsPath,
          byteSize: bytes.byteLength,
          sha256,
          readOnly: (st.mode & 0o222) === 0,
          ...(png ? { png } : {}),
        });
      } else {
        inspectedBlocks.push({ type: block.type });
      }
    }

    const report = {
      sessionId: params.sessionId,
      blockCount: inspectedBlocks.length,
      blocks: inspectedBlocks,
    };

    if (logPath) {
      appendFileSync(logPath, `${JSON.stringify(report)}\n`, "utf8");
    }

    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: JSON.stringify(report),
        },
      },
    });

    return { stopReason: "end_turn" };
  }

  async cancel() {}
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
serveAgent((connection) => new ResourceReaderAgent(connection), stream);
