#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { appendFile, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import * as acp from "@agentclientprotocol/sdk/unstable";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

import { serveAgent } from "./acp-agent-app.mjs";

const useConfigOptionsModel = process.argv.includes("--config-options-model");
const clampModelIdx = process.argv.indexOf("--clamp-model");
const clampModelId =
  clampModelIdx >= 0 ? process.argv[clampModelIdx + 1] : null;
const emitStderrAndFail = process.argv.includes("--emit-stderr-and-fail");
const noResume = process.argv.includes("--no-resume");
const recordWireIdx = process.argv.indexOf("--record-wire");
const recordWirePath =
  recordWireIdx >= 0 ? process.argv[recordWireIdx + 1] : null;
const wireTrace = {
  initializeClientCapabilities: null,
  newSessionMcpServers: null,
};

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

function configOptionsModelState(currentValue = "observed-model") {
  return [
    {
      id: "model",
      name: "Model",
      category: "model",
      type: "select",
      currentValue,
      options: [
        { value: "observed-model", name: "Observed Model" },
        { value: "configured-model", name: "Configured Model" },
      ],
    },
  ];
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

const imageBarrier = process.env.MAISTER_FIXTURE_STAGE_D_IMAGE_BARRIER;

async function waitForRelease(barrier) {
  const until = performance.now() + 90_000;
  while ((await readFile(barrier, "utf8")).trim() !== "release") {
    if (performance.now() >= until) throw new Error("Timed out waiting for the qualification barrier");
    await delay(50);
  }
}

class CompatibilityAgent {
  constructor(connection) {
    this.connection = connection;
    this.workspaces = new Map();
    this.pendingQuestion = new Map();
  }

  async initialize(params) {
    wireTrace.initializeClientCapabilities = params?.clientCapabilities ?? null;
    if (recordWirePath) {
      await writeFile(recordWirePath, JSON.stringify(wireTrace), "utf8");
    }

    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        promptCapabilities: imageBarrier ? { image: true } : {},
        sessionCapabilities: noResume
          ? {}
          : mode === "gemini-load-only"
            ? { load: true }
            : { resume: true },
      },
    };
  }

  async newSession(params) {
    if (emitStderrAndFail) {
      process.stderr.write(
        `${"x".repeat(900)} fatal auth error Authorization: Bearer sk-smoke-secret-value\n`,
      );
      throw new Error("simulated newSession failure");
    }
    wireTrace.newSessionMcpServers = params?.mcpServers ?? null;
    if (recordWirePath) {
      await writeFile(recordWirePath, JSON.stringify(wireTrace), "utf8");
    }
    if (process.argv.includes("--require-capability-server") &&
        !params.mcpServers.some(server => server.name === "maister" && server.command && server.args.some(arg => arg.endsWith("smoke-capability-server.ts")))) {
      throw new Error("Capability probe requires its isolated MCP server");
    }
    if (mode === "gemini-load-only") {
      throw new Error("newSession fallback must not run for Gemini resume");
    }

    const sessionId = `compat-${randomUUID()}`;
    this.workspaces.set(sessionId, params);
    return useConfigOptionsModel
      ? { sessionId, configOptions: configOptionsModelState() }
      : { sessionId, models: modelState() };
  }

  async loadSession() {
    return {
      models: modelState(),
    };
  }

  async resumeSession(params) {
    if (mode !== "opencode-resume") {
      throw new Error(
        "resumeSession is not supported in gemini-load-only mode",
      );
    }

    this.workspaces.set(params.sessionId, params);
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

  async setSessionConfigOption(params) {
    if (useConfigOptionsModel && params?.configId === "model" && typeof params?.value === "string") {
      return {
        configOptions: configOptionsModelState(clampModelId ?? params.value),
      };
    }
    return { configOptions: [] };
  }

  async authenticate() {
    if (mode === "gemini-reject-authenticate") {
      throw new Error("Gemini CLI-native auth must not use ACP authenticate");
    }

    return {};
  }

  async cancel(params) {
    this.pendingQuestion.get(params.sessionId)?.();
    return {};
  }

  async requestStageDAnswer(sessionId, session) {
    const facade = session.mcpServers.find(({ name }) => name === "maister");
    const env = Object.fromEntries(facade.env.map(({ name, value }) => [name, value]));
    if (env.MAISTER_MCP_TOOLSET !== "flow-node" || !/^mai_[A-Za-z0-9_-]{43}$/.test(env.MAISTER_PROJECT_TOKEN) ||
      !env.MAISTER_API_BASE_URL?.startsWith("https://") || process.env.MAISTER_CONNECTOR_STATE_DIRECTORY)
      throw new Error("Expected the installed facade with one scoped project Run credential");

    const client = new Client({ name: "stage-d-installed-run", version: "1" });
    const stopped = Promise.withResolvers();
    this.pendingQuestion.set(sessionId, stopped.resolve);
    try {
      await client.connect(new StdioClientTransport({
        command: facade.command, args: facade.args, env: { ...process.env, ...env }, stderr: "inherit",
      }));
      const { tools } = await client.listTools();
      if (tools.length !== 1 || tools[0].name !== "ask_human") throw new Error("Unexpected Flow question toolset");
      const forbidden = await client.callTool({ name: "hitl_list", arguments: {} });
      if (!forbidden.isError || !forbidden.content.some(item => item.type === "text" && item.text === "Tool hitl_list not found"))
        throw new Error("The Flow-node facade did not refuse a tool outside this session's scope");
      const result = await client.callTool({ name: "ask_human", arguments: {
        requestKey: "stage-d-qualified-answer",
        question: "What marker should the enrolled supervisor append?",
        schema: { schemaVersion: 1, fields: [{ name: "marker", type: "string", required: true, label: "Marker" }] },
      } });
      if (result.isError) throw new Error(`The scoped Flow facade refused the question: ${result.content.map(({ text }) => text).join(" ")}`);
      await stopped.promise;
      return { stopReason: "cancelled" };
    } catch (error) {
      process.stderr.write(`stage-d question fixture failed: ${error.message}\n`);
      throw error;
    } finally {
      this.pendingQuestion.delete(sessionId);
      await client.close();
    }
  }

  async prompt(params) {
    const text = promptText(params);
    if (text.includes("RPE fixture changes tracked input then fails once")) {
      const { cwd } = this.workspaces.get(params.sessionId);
      const proof = path.join(cwd, "stage-d-proof.txt");
      const root = text.match(/verified input root ("[^"\n]+")\. Resolve companion/u)?.[1];
      const location = text.match(/- reentry-proof-s-reentry-proof: `(skills\/reentry-proof-s-reentry-proof\/SKILL\.md)`/u)?.[1];
      if (!root || !location) throw new Error("Packaged skill was not delivered");
      const file = path.join(JSON.parse(root), location);
      if (await readFile(file, "utf8") !== "Use references/marker.txt\n")
        throw new Error("Unexpected skill instructions");
      const marker = await readFile(path.join(path.dirname(file), "references", "marker.txt"), "utf8");
      await appendFile(path.join(cwd, "rpe-skill-use.txt"), marker + "\n");
      const attempts = path.join(cwd, "rpe-attempts.txt");
      await appendFile(attempts, "attempt\n");
      const history = await readFile(attempts, "utf8");
      if (history === "attempt\n") {
        await writeFile(proof, "failed mutation\n");
        throw new Error("Fixture requests an ACP retry after mutation");
      }
      if (history !== "attempt\nattempt\n" || await readFile(proof, "utf8") !== "Before the Run\n")
        throw new Error("Retry executed on the wrong tree or more than once");
      await appendFile(proof, "Rewound on the enrolled supervisor\n");
      return { stopReason: "end_turn" };
    }
    const image = imageBarrier && params.prompt.find((block) => block.type === "image");
    if (image || text.includes("Stage D qualification: verify Scratch resources")) {
      const { cwd } = this.workspaces.get(params.sessionId);
      const status = execFileSync("git", ["status", "--porcelain", "--untracked-files=all"], { cwd });
      if (status.length) throw new Error("Scratch resources changed the host checkout");
      const hashes = [];
      if (image) {
        if (image.mimeType !== "image/png") throw new Error("Expected the Scratch PNG image");
        await waitForRelease(imageBarrier);
        hashes.push(createHash("sha256").update(Buffer.from(image.data, "base64")).digest("hex"));
      }
      for (const block of params.prompt) {
        if (block.type !== "resource_link") continue;
        const bytes = await readFile(fileURLToPath(block.uri));
        hashes.push(createHash("sha256").update(bytes).digest("hex"));
      }
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Scratch resources " + hashes.join(" ") },
        },
      });
      return { stopReason: "end_turn" };
    }
    if (text.includes("Stage D qualification: exercise permission and cancellation")) {
      const stopped = Promise.withResolvers();
      this.pendingQuestion.set(params.sessionId, stopped.resolve);
      try {
        const result = await this.connection.requestPermission({
          sessionId: params.sessionId,
          toolCall: { toolCallId: "stage-d-control", kind: "edit", title: "Stage D control latency probe" },
          options: [{ optionId: "allow_once", kind: "allow_once", name: "Allow once" }],
        });
        if (result.outcome.outcome !== "selected" || result.outcome.optionId !== "allow_once")
          throw new Error("Expected the operator's recorded permission answer");
        await appendFile(path.join(this.workspaces.get(params.sessionId).cwd, "stage-d-proof.txt"), "Control permission applied\n");
        await stopped.promise;
        return { stopReason: "cancelled" };
      } finally {
        this.pendingQuestion.delete(params.sessionId);
      }
    }
    if (text.includes("Stage D qualification: ask for a marker")) {
      const session = this.workspaces.get(params.sessionId);
      const answer = text.match(/Stage D marker [a-f0-9-]{36}/u)?.[0];
      if (!answer) {
        const barrier = process.env.MAISTER_FIXTURE_STAGE_D_QUESTION_BARRIER;
        if (barrier) await waitForRelease(barrier);
        return this.requestStageDAnswer(params.sessionId, session);
      }
      await appendFile(path.join(session.cwd, "stage-d-proof.txt"), `${answer}\n`);
      return { stopReason: "end_turn" };
    }
    if (process.argv.includes("--named-runner-access") && !text.includes("permission-kind:")) {
      const replyText = process.argv.includes("--reject-model-access")
        ? "Sign in to continue"
        : text.includes("operational_v1") || text.includes("maister:output")
          ? "```json maister:output\n" +
            JSON.stringify({
              schemaVersion: 1,
              outcome: "success",
              summary: "Stage D remote operational execution succeeded.",
              coverage: { state: "complete", remainingKnown: 0 },
              counts: {
                scanned: 1,
                attempted: 1,
                completed: 1,
                failed: 0,
                skipped: 0,
                created: 0,
              },
              references: [],
              diagnostics: [],
            }) +
            "\n```"
          : "MAISTER_RUNNER_READY";
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: { sessionUpdate: "agent_message_chunk", content: {
          type: "text", text: replyText,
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
