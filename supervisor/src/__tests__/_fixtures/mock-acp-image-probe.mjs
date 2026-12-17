#!/usr/bin/env node
// Minimal ACP fixture for supervisor integration tests covering:
// - `--no-image`: advertises `promptCapabilities: {}` (non-image-capable child).
// - `--steering`: advertises `_meta.steering.supported` and logs `_session/steering` blocks.
// - `--controlled-prompt`: holds `prompt()` open until SIGUSR1 or `session/cancel`.

import { createHash } from "node:crypto";
import { appendFileSync, readFileSync, statSync } from "node:fs";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { serveAgent } from "../../../test/fixtures/acp-agent-app.mjs";

const args = new Set(process.argv.slice(2));
const imageSupported = !args.has("--no-image");
const steering = args.has("--steering");
const controlledPrompt = args.has("--controlled-prompt");

let releasePrompt;

process.on("SIGUSR1", () => {
  releasePrompt?.("end_turn");
});

function inspectBlocks(blocks) {
  return (blocks ?? []).map((block) => {
    if (block.type === "text") {
      return { type: "text", text: block.text };
    }
    if (block.type === "image") {
      const bytes = Buffer.from(block.data, "base64");
      return {
        type: "image",
        mimeType: block.mimeType,
        byteSize: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
      };
    }
    if (block.type === "resource_link") {
      const fsPath = fileURLToPath(block.uri);
      const bytes = readFileSync(fsPath);
      const st = statSync(fsPath);
      return {
        type: "resource_link",
        name: block.name,
        mimeType: block.mimeType ?? null,
        fsPath,
        byteSize: bytes.byteLength,
        sha256: createHash("sha256").update(bytes).digest("hex"),
        readOnly: (st.mode & 0o222) === 0,
      };
    }
    return { type: block.type };
  });
}

function logRow(row) {
  const logPath = process.env.MAISTER_ACP_INVOCATION_LOG;
  if (logPath) {
    appendFileSync(logPath, `${JSON.stringify(row)}\n`, "utf8");
  }
}

class ImageProbeAgent {
  constructor() {
    this.nextSessionId = 1;
    if (steering) {
      this.extMethod = async (method, params) => {
        if (method !== "_session/steering") {
          throw acp.RequestError.methodNotFound(method);
        }
        logRow({
          method,
          sessionId: params?.sessionId,
          blocks: inspectBlocks(params?.prompt),
        });
        return { outcome: "injected" };
      };
    }
  }

  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: false,
        promptCapabilities: imageSupported ? { image: true } : {},
      },
      ...(steering ? { _meta: { steering: { supported: true } } } : {}),
    };
  }

  async authenticate() {
    return {};
  }

  async newSession() {
    return { sessionId: `probe-session-${this.nextSessionId++}` };
  }

  async prompt(params) {
    logRow({
      method: "session/prompt",
      sessionId: params?.sessionId,
      blocks: inspectBlocks(params?.prompt),
    });
    if (controlledPrompt) {
      const stopReason = await new Promise((resolve) => {
        releasePrompt = (reason) => {
          releasePrompt = undefined;
          resolve(reason);
        };
      });
      return { stopReason };
    }
    return { stopReason: "end_turn" };
  }

  async cancel() {
    releasePrompt?.("cancelled");
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);
serveAgent(() => new ImageProbeAgent(), stream);
