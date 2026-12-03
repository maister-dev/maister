#!/usr/bin/env node
import { randomUUID } from "node:crypto";
import {readFile} from "node:fs/promises";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { serveAgent } from "./acp-agent-app.mjs";

const mode = process.argv.includes("--gemini-load-only")
  ? "gemini-load-only"
  : process.argv.includes("--gemini-reject-authenticate")
    ? "gemini-reject-authenticate"
    : "opencode-resume";

// The kind reported in the single permission request the agent emits per
// prompt. Defaults to a write-class "edit" (the existing compatibility tests
// rely on it); the readOnlySession wire tests override it to exercise both the
// auto-deny (write-class) and auto-approve (read-class) L1 paths.
const permissionKindIdx = process.argv.indexOf("--permission-kind");
const permissionKind =
  permissionKindIdx >= 0 ? process.argv[permissionKindIdx + 1] : "edit";

function promptText(params) {
  if (!Array.isArray(params.prompt)) return "";

  return params.prompt
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .map((block) => block.text)
    .join("\n");
}

function permissionKindForPrompt(params) {
  const match = promptText(params).match(/permission-kind:([A-Za-z0-9_-]+)/);

  return match?.[1] ?? permissionKind;
}

// ADR-130: the capability-enforcement probe drives specific tool identities via a
// `tool-name:X` prompt hint (mirroring `permission-kind:X`) so the smoke can prove
// the seam surfaces a stable tool name (+ MCP server namespace).
function toolNameForPrompt(params) {
  const match = promptText(params).match(/tool-name:([A-Za-z0-9_-]+)/);

  return match?.[1] ?? "compat permission";
}

function modelState(currentModelId = "observed-model") {
  return {
    availableModels: [
      { modelId: "observed-model", name: "Observed Model" },
      { modelId: "configured-model", name: "Configured Model" },
    ],
    currentModelId,
  };
}

class CompatibilityAgent {
  constructor(connection) {
    this.connection = connection;
  }

  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        promptCapabilities: {},
        sessionCapabilities:
          mode === "gemini-load-only" ? { load: true } : { resume: true },
      },
    };
  }

  async newSession(params) {
    if (process.argv.includes("--require-capability-server") &&
        !params.mcpServers.some(server => server.name === "maister" && server.command && server.args.some(arg => arg.endsWith("smoke-capability-server.ts")))) {
      throw new Error("Capability probe requires its isolated MCP server");
    }
    if (mode === "gemini-load-only") {
      throw new Error("newSession fallback must not run for Gemini resume");
    }

    return {
      sessionId: `compat-${randomUUID()}`,
      models: modelState(),
    };
  }

  async loadSession() {
    return {
      models: modelState(),
    };
  }

  async resumeSession() {
    if (mode !== "opencode-resume") {
      throw new Error(
        "resumeSession is not supported in gemini-load-only mode",
      );
    }

    return {
      models: modelState(),
    };
  }

  async closeSession() {
    return {};
  }

  async listSessions() {
    return { sessions: [] };
  }

  async setSessionMode() {
    return {};
  }

  async setSessionConfigOption() {
    return { configOptions: [] };
  }

  async authenticate() {
    if (mode === "gemini-reject-authenticate") {
      throw new Error("Gemini CLI-native auth must not use ACP authenticate");
    }

    return {};
  }

  async cancel() {
    return {};
  }

  async prompt(params) {
    if (process.argv.includes("--named-runner-access")) {
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: {
          type: "text", text: process.argv.includes("--reject-model-access") ? "Sign in to continue" : "MAISTER_RUNNER_READY",
        } },
      });
      return { stopReason: "end_turn" };
    }
    if (process.argv.includes("--duplicate-first-capability-probe")) {
      if (toolNameForPrompt(params).startsWith("mcp__")) return { stopReason: "end_turn" };
      await this.connection.requestPermission({
        sessionId: params.sessionId,
        toolCall: { toolCallId: "extra-first-probe-call", kind: "other", title: "mcp__maister__hitl_list" },
        options: [{ optionId: "deny", kind: "reject_once", name: "Deny" }],
      });
    }
    const effectivePermissionKind = permissionKindForPrompt(params);
    const result = await this.connection.requestPermission({
      sessionId: params.sessionId,
      toolCall: {
        toolCallId: "compat-tool-call",
        kind: effectivePermissionKind,
        title: toolNameForPrompt(params),
        ...(promptText(params).includes("native-path") ? {locations:[{path:"/tmp/source.ts"}]} : {}),
      },
      options: [
        { optionId: "allow", kind: "allow_always", name: "Allow" },
        { optionId: "deny", kind: "reject_once", name: "Deny" },
      ],
    });

    const fileReference=process.argv.includes("--native-read-file") ? promptText(params).match(/native-file:(\S+)/)?.[1] : null;
    const nativeText=fileReference && result.outcome.outcome === "selected" && result.outcome.optionId === "allow"
      ? await readFile(decodeURIComponent(fileReference),"utf8") : null;
    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: {
          type: "text",
          text: nativeText ?? (
            result.outcome.outcome === "selected"
              ? `permission selected:${result.outcome.optionId}`
              : "permission cancelled"),
        },
      },
    });

    return { stopReason: "end_turn" };
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

const connection = serveAgent(
  (connToAgent) => new CompatibilityAgent(connToAgent),
  stream,
);

globalThis.__maisterCompatibilityConnection = connection;

process.on("SIGTERM", () => process.exit(143));
process.on("SIGINT", () => process.exit(130));

setInterval(() => {}, 1 << 30);
