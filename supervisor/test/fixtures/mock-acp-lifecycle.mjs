#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  appendFile,
  mkdir,
  open,
  readFile,
  readdir,
  realpath,
  rename,
  writeFile,
} from "node:fs/promises";
import path, { join } from "node:path";
import { Readable, Writable } from "node:stream";
import { fileURLToPath } from "node:url";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { serveAgent } from "./acp-agent-app.mjs";

const args = process.argv.slice(2);
let lines = 3;
// Load-control pacing for the `--lines` loop (R20): both default to 0, which
// keeps the loop's original back-to-back `line ${i}` output byte for byte.
let lineIntervalMs = 0;
let lineBytes = 0;
let exitCode = 0;
let hang = false;
let controlledExit = false;
let hangInitialize = false;
let hangNewSession = false;
let hangPrompt = false;
let hangPermission = false;
let exitDelayMs = 0;
let emitUsage = false;
let contextUsage;
let supportsResume = false;
let sessionStateDir;
let invocationLog;
let inspectPackageSkills = false;
let verifyScratchMcp = false;
let verifyVaultMcp = false;
let controlledPrompt = false;
let completionOnCheckpoint;
let controlledTerminal = false;
let releasePrompt;
// ADR-182 steering fixture: advertise `_meta.steering.supported`, register the
// `_session/steering` extension request and script its answer. `auto` behaves
// like a host-honouring adapter: `injected` while a prompt runs, otherwise
// `promptRequired`. Without --steering the method is not registered at all.
let steering = false;
let steerOutcome = "auto";
let steerDelayMs = 0;
let steerEcho = false;
// --steer-hold-file <path>: a steer is answered only once the file exists, so
// a test controls exactly how long the host waits on it. Steers being held are
// counted so a prompt or a second steer that arrives meanwhile is flagged.
let steerHoldFile;
let steersHeld = 0;
// Text the controlled prompt emits BEFORE it holds, so a steer lands between
// assistant output the operator already saw and the reply to the steer.
let preHoldText;
let promptInFlight = false;
const steerQueue = [];
let unownedTurn;
let expectedNativeModel;
let expectClaudeNative = false;
const outputWrites = [];
const sizedOutputWrites = [];

function writeUnsupportedNotification() {
  const frame = {
    jsonrpc: "2.0",
    method: "fixture/unsupported_notification",
    params: { content: "private-acp-fixture-content" },
  };

  return new Promise((resolve, reject) => {
    process.stdout.write(`${JSON.stringify(frame)}\n`, (error) =>
      error ? reject(error) : resolve(),
    );
  });
}

for (let i = 0; i < args.length; i += 1) {
  const arg = args[i];

  if (arg === "--lines") {
    lines = Number.parseInt(args[++i], 10);
  } else if (arg === "--line-interval-ms") {
    lineIntervalMs = Number.parseInt(args[++i], 10);
  } else if (arg === "--line-bytes") {
    lineBytes = Number.parseInt(args[++i], 10);
  } else if (arg === "--exit-code") {
    exitCode = Number.parseInt(args[++i], 10);
  } else if (arg === "--hang") {
    hang = true;
  } else if (arg === "--controlled-exit") {
    controlledExit = true;
    hang = true;
  } else if (arg === "--hang-initialize") {
    hangInitialize = true;
  } else if (arg === "--hang-new-session") {
    hangNewSession = true;
  } else if (arg === "--hang-prompt") {
    hangPrompt = true;
  } else if (arg === "--expect-native-model") {
    expectedNativeModel = args[++i];
  } else if (arg === "--expect-claude-native") {
    expectClaudeNative = true;
  } else if (arg === "--hang-permission") {
    hangPermission = true;
  } else if (arg === "--exit-delay-ms") {
    exitDelayMs = Number.parseInt(args[++i], 10);
  } else if (arg === "--emit-usage") {
    emitUsage = true;
  } else if (arg === "--context-usage") {
    contextUsage = JSON.parse(args[++i]);
  } else if (arg === "--supports-resume") {
    supportsResume = true;
  } else if (arg === "--verify-vault-mcp") {
    verifyVaultMcp = true;
  } else if (arg === "--verify-scratch-mcp") {
    verifyScratchMcp = true;
  } else if (arg === "--inspect-package-skills") {
    inspectPackageSkills = true;
  } else if (arg === "--session-state-dir") {
    sessionStateDir = args[++i];
    if (!sessionStateDir)
      throw new Error("--session-state-dir requires a path");
  } else if (arg === "--invocation-log") {
    invocationLog = args[++i];
    if (!invocationLog) throw new Error("--invocation-log requires a path");
  } else if (arg === "--complete-on-checkpoint") {
    completionOnCheckpoint = args[++i];
    if (
      ![
        "end_turn",
        "max_tokens",
        "max_turn_requests",
        "refusal",
        "cancelled",
      ].includes(completionOnCheckpoint)
    )
      throw new Error(
        "--complete-on-checkpoint requires an ACP response stop reason",
      );
    controlledPrompt = true;
    hang = true;
  } else if (arg === "--controlled-prompt") {
    controlledPrompt = true;
  } else if (arg === "--controlled-terminal") {
    controlledTerminal = true;
  } else if (arg === "--write-env") {
    outputWrites.push({ envName: args[++i], content: args[++i] });
  } else if (arg === "--write-env-bytes") {
    sizedOutputWrites.push({
      envName: args[++i],
      sizeBytes: Number(args[++i]),
    });
  } else if (arg === "--steering") {
    steering = true;
  } else if (arg === "--steer-outcome") {
    steerOutcome = args[++i];
    if (
      ![
        "auto",
        "injected",
        "promptRequired",
        "startedNewTurn",
        "failed",
        "error",
        "hang",
      ].includes(steerOutcome)
    )
      throw new Error(`unknown --steer-outcome ${steerOutcome}`);
  } else if (arg === "--steer-delay-ms") {
    steerDelayMs = Number.parseInt(args[++i], 10);
  } else if (arg === "--steer-echo") {
    steerEcho = true;
  } else if (arg === "--steer-hold-file") {
    steerHoldFile = args[++i];
  } else if (arg === "--pre-hold-text") {
    preHoldText = args[++i];
    if (preHoldText === undefined)
      throw new Error("--pre-hold-text requires a value");
  }
}

if (controlledPrompt && controlledTerminal)
  throw new Error(
    "controlled prompt and controlled terminal require separate adapters",
  );
if (controlledTerminal && !invocationLog)
  throw new Error("--controlled-terminal requires --invocation-log");

async function checkScratchMcp(request, phase) {
  const target = request.mcpServers.find((entry) => entry.name === "scratch-recovery");
  if (!target) return;
  const fixture = fileURLToPath(new URL("./scratch-recovery-mcp.mjs", import.meta.url));
  if (target.args?.length !== 1 || target.args[0] !== fixture ||
      await realpath(target.command) !== await realpath(process.execPath))
    throw new Error("Only the local Scratch recovery fixture is allowed");
  const [{ Client }, { StdioClientTransport }] = await Promise.all([
    import("@modelcontextprotocol/sdk/client/index.js"),
    import("@modelcontextprotocol/sdk/client/stdio.js"),
  ]);
  const client = new Client({ name: "scratch-recovery-child", version: "1.0.0" });
  try {
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [fixture],
        env: { ...process.env },
      }),
    );
    const result = await client.callTool({ name: "check_recovery", arguments: {} });
    if (result.isError || result.content[0]?.text !== "available")
      throw new Error("The Scratch MCP tool was unavailable");
    await logInvocation({ method: "scratch-mcp/" + phase });
  } finally {
    await client.close();
  }
}

async function logInvocation(entry) {
  if (!invocationLog) return;
  await appendFile(
    invocationLog,
    `${JSON.stringify({ pid: process.pid, ...entry })}\n`,
  );
}

function steerText(prompt) {
  return (prompt ?? [])
    .filter((block) => block?.type === "text")
    .map((block) => block.text)
    .join("");
}

function never() {
  return new Promise(() => {});
}

async function fixtureOutputLine(params) {
  const line = params.prompt
    .filter((block) => block?.type === "text" && typeof block.text === "string")
    .flatMap((block) => block.text.split("\n"))
    .find((entry) => entry.startsWith("fixture-output:"));

  if (!sessionStateDir) return line;
  // A resumed ACP conversation retains its scenario even when the continuation
  // prompt contains no original assignment text. Persist before permission awaits.
  const identity = createHash("sha256").update(params.sessionId).digest("hex");
  const target = join(sessionStateDir, `${identity}.json`);

  if (line) {
    await mkdir(sessionStateDir, { recursive: true });
    const temporary = `${target}.${randomUUID()}.tmp`;

    await writeFile(temporary, line, { encoding: "utf8", mode: 0o600 });
    await rename(temporary, target);

    return line;
  }

  return readFile(target, "utf8");
}

async function consensusSynthesisSpec(params, declaredSpec) {
  if (
    declaredSpec.consensusSynthesisResponseFile === undefined ||
    !steerText(params.prompt)
      .split("\n")
      .includes("Synthesize the final consensus answer.")
  )
    return declaredSpec;
  const fixtureRoot = process.env.MAISTER_RUNTIME_ROOT;

  if (
    !fixtureRoot ||
    typeof declaredSpec.consensusSynthesisResponseFile !== "string"
  )
    throw new Error(
      "Consensus synthesis fixture requires an owned response file",
    );
  const root = await realpath(fixtureRoot);
  const file = await realpath(declaredSpec.consensusSynthesisResponseFile);
  const relative = path.relative(root, file);

  if (
    !relative ||
    relative === ".." ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  )
    throw new Error(
      "Consensus synthesis response must belong to the fixture root",
    );
  const bytes = await readFile(file);

  if (bytes.length > 4096)
    throw new Error("Consensus synthesis response exceeds 4 KiB");
  const response = JSON.parse(bytes.toString("utf8"));

  if (
    !response ||
    typeof response !== "object" ||
    Array.isArray(response) ||
    Object.keys(response).sort().join(",") !== "stopReason,text" ||
    typeof response.text !== "string" ||
    !["end_turn", "max_tokens"].includes(response.stopReason)
  )
    throw new Error(
      "Consensus synthesis response requires only text and a supported stopReason",
    );

  return {
    ...declaredSpec,
    text: response.text,
    stopReason: response.stopReason,
  };
}

function reportClaims(packet) {
  const report = packet.sources.find((source) => source.kind === "result");
  const summary = report?.excerpt && JSON.parse(report.excerpt).summary;
  return {
    facts: summary ? [{ text: summary, citations: [{ handle: report.handle, span: null }] }] : [],
    interpretations: [],
    missingEvidence: summary ? [] : ["No retained report was provided."],
  };
}

function comparisonClaims(packet) {
  const reviews = packet.sources
    .filter((source) => source.kind === "review" && source.excerpt)
    .sort((a, b) => a.selectedTask.localeCompare(b.selectedTask));
  const facts = reviews.map(({ excerpt, handle }) => ({
    text: excerpt,
    citations: [{ handle, span: null }],
  }));
  const reviewed = reviews[2];
  const report = packet.sources.find(
    (source) =>
      source.kind === "result" &&
      source.provenance === "accepted_revision" &&
      source.selectedTask === reviewed?.selectedTask &&
      source.selectedRun === reviewed?.selectedRun &&
      !source.truncated &&
      source.excerpt &&
      Date.parse(source.recordedAt) > Date.parse(reviewed?.recordedAt),
  );
  const work = report && JSON.parse(report.excerpt).work;
  const supported =
    reviews.length === 3 &&
    new Set(reviews.map((r) => r.selectedTask)).size === 3 &&
    reviews[0].finding === reviews[1].finding &&
    reviews[0].finding !== reviewed.finding &&
    reviews[0].excerpt === "Deployment verification missing." &&
    reviewed.excerpt === "Include deployment verification in the next report revision." &&
    work === "Added deployment verification.";
  if (!supported)
    return { facts, interpretations: [], missingEvidence: ["No demonstrated recurrence."] };

  facts.push({ text: work, citations: [{ handle: report.handle, span: null }] });
  const citations = facts.flatMap((fact) => fact.citations);
  const russian = /[а-яё]/iu.test(packet.question);
  const text = russian
    ? "После отзыва в принятый отчёт добавили сведения о проверке развёртывания. Это контрпример к утверждению, что проверку всегда пропускали."
    : "The accepted report included deployment verification after review. It is a counterexample to the claim that verification was always missing.";
  return {
    facts,
    interpretations: [{ text, citations }],
    missingEvidence: [
      russian
        ? "Независимое подтверждение проверки развёртывания не сохранилось."
        : "No independent deployment check was retained.",
    ],
  };
}

class LifecycleAgent {
  constructor(connection) {
    this.connection = connection;
    this.resumed = false;
    // Registered only when advertised: the SDK wires an extension handler iff
    // the agent object defines `extMethod`.
    if (steering)
      this.extMethod = (method, params) => this.steer(method, params);
  }

  async steer(method, params) {
    if (method !== "_session/steering")
      throw acp.RequestError.methodNotFound(method);
    const idleBehavior = params?._meta?.steering?.idleBehavior ?? null;
    const text = steerText(params?.prompt);

    await logInvocation({
      sessionId: params.sessionId,
      method: "_session/steering/received",
      text,
      overlapping: steersHeld > 0,
    });
    if (steerHoldFile) {
      steersHeld += 1;
      while (!existsSync(steerHoldFile))
        await new Promise((resolve) => setTimeout(resolve, 20));
      steersHeld -= 1;
    }
    if (steerDelayMs > 0)
      await new Promise((resolve) => setTimeout(resolve, steerDelayMs));
    if (steerOutcome === "hang") return never();
    if (steerOutcome === "error")
      throw acp.RequestError.internalError({ reason: "scripted" });
    if (steerEcho) {
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "user_message_chunk",
          content: { type: "text", text },
        },
      });
    }
    const outcome =
      steerOutcome === "auto"
        ? promptInFlight
          ? "injected"
          : "promptRequired"
        : steerOutcome;

    if (outcome === "injected") steerQueue.push({ text, prompt: params.prompt });
    if (outcome === "startedNewTurn") this.startUnownedTurn(params.sessionId);
    await logInvocation({
      sessionId: params.sessionId,
      method: "_session/steering",
      requestSha256: createHash("sha256")
        .update(JSON.stringify(params))
        .digest("hex"),
      idleBehavior,
      outcome,
    });
    if (outcome === "failed") return { outcome: "failed" };

    return outcome === "promptRequired"
      ? { outcome, reason: "noRunningTurn" }
      : { outcome };
  }

  // A turn nobody owns: chunks every 50 ms until `session/cancel` arrives, and
  // (with --hang-permission) a permission request the host must release.
  startUnownedTurn(sessionId) {
    let stopped = false;
    let count = 0;
    const timer = setInterval(() => {
      if (stopped) return;
      count += 1;
      void this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `unowned:${count}` },
        },
      });
    }, 50);

    unownedTurn = () => {
      stopped = true;
      clearInterval(timer);
      unownedTurn = undefined;
      // How many chunks the turn produced: none follows this row.
      void logInvocation({ sessionId, method: "unowned/stopped", count });
    };
    if (hangPermission) {
      void this.connection
        .requestPermission({
          sessionId,
          toolCall: {
            toolCallId: "unowned-permission",
            title: "unowned write",
            kind: "edit",
            status: "pending",
          },
          options: [
            { optionId: "allow", kind: "allow_once", name: "Allow" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
        })
        .then((decision) =>
          logInvocation({
            sessionId,
            method: "unowned/permission",
            outcome: decision.outcome.outcome,
          }),
        )
        .catch(() => undefined);
    }
  }

  async initialize() {
    if (hangInitialize) return never();

    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        promptCapabilities: {},
        ...(supportsResume ? { sessionCapabilities: { resume: {} } } : {}),
      },
      ...(steering ? { _meta: { steering: { supported: true } } } : {}),
    };
  }

  async newSession(request) {
    if (verifyVaultMcp)
      this.vaultFacade = request.mcpServers.find((server) => server.name === "maister");
    const options = request._meta?.claudeCode?.options;
    this.conversation = options?.tools?.length === 0 &&
      options.persistSession === false && options.strictMcpConfig === true &&
      options.settings?.permissions?.deny?.includes("Agent") &&
      options.settings?.permissions?.deny?.includes("Read") &&
      request.mcpServers.length === 0;
    if (verifyScratchMcp) await checkScratchMcp(request, "new");
    if (inspectPackageSkills) {
      const home = process.env.CLAUDE_CONFIG_DIR;
      const directory = join(home, "skills");
      const skills = await Promise.all(
        (await readdir(directory)).sort().map(async (slug) => ({
          slug,
          companion: await readFile(
            join(directory, slug, "companion.md"),
            "utf8",
          ),
        })),
      );
      const [{ Client }, { StreamableHTTPClientTransport }] = await Promise.all(
        [
          import("@modelcontextprotocol/sdk/client/index.js"),
          import("@modelcontextprotocol/sdk/client/streamableHttp.js"),
        ],
      );
      for (const target of request.mcpServers) {
        const url = new URL(target.url);
        if (url.hostname !== "127.0.0.1")
          throw new Error("Discovery witness requires a local test MCP");
        const client = new Client({
          name: "skill-discovery-fixture",
          version: "1",
        });
        await client.connect(new StreamableHTTPClientTransport(url));
        try {
          const listed = await client.listTools();
          if (!listed.tools.some((tool) => tool.name === "read_companion"))
            throw new Error("Expected native MCP tool");
          await client.callTool({
            name: "read_companion",
            arguments: { value: skills[0].companion },
          });
        } finally {
          await client.close();
        }
      }
      await logInvocation({
        method: "native-discovery",
        home,
        skills,
        mcps: request.mcpServers.map((s) => s.name),
      });
    }
    await logInvocation({ method: "session/new", at: Date.now() });
    if (hangNewSession) return never();
    if (expectedNativeModel !== undefined && (
      request._meta?.claudeCode?.options?.model !== expectedNativeModel ||
      process.env.ANTHROPIC_MODEL !== expectedNativeModel
    )) throw new Error("The addressed Claude session did not receive its explicit model pin");
    if (expectClaudeNative) {
      const options = request._meta?.claudeCode?.options;
      const settings = options?.settings;
      if (options?.agents?.facade?.prompt !== "Use the pinned role bytes.")
        throw new Error("Addressed Claude did not receive the pinned repository role");
      const hook = settings?.hooks?.PreToolUse?.[0]?.hooks?.[0];
      if (!settings?.permissions?.allow?.includes("Read") || typeof hook?.command !== "string")
        throw new Error("Addressed Claude permissions or native path guard are missing");
      const invoke = (filePath) => execFileSync("bash", ["-c", hook.command], {
        cwd: request.cwd,
        encoding: "utf8",
        input: JSON.stringify({ tool_input: { file_path: filePath } }),
      });
      if (invoke("src/allowed.ts") !== "" ||
        JSON.parse(invoke("prohibited.ts")).hookSpecificOutput.permissionDecision !== "deny")
        throw new Error("Addressed Claude native path guard did not observe the declared lane");
    }

    return { sessionId: `mock-${randomUUID()}` };
  }

  async loadSession() {
    this.resumed = true;
    return {};
  }

  async resumeSession(request) {
    if (verifyScratchMcp) await checkScratchMcp(request, "resume");
    if (request.sessionId === "fixture-missing-session")
      throw new acp.RequestError(
        -32000,
        "session not found: fixture-missing-session",
      );
    if (request.sessionId === "fixture-unsupported-acp-notification")
      await writeUnsupportedNotification();
    this.resumed = true;
    return {};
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
    if (this.conversation && params.configId === "mode") {
      if (params.value !== "default") throw new Error("Expected default conversation mode");
      this.nativeModeApplied = true;
      return { configOptions: [{
        id: "mode", name: "Permission mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default" }],
      }] };
    }
    if (expectClaudeNative && params.configId === "mode") {
      if (params.value !== "plan") throw new Error("Addressed Claude did not apply its declared native mode");
      this.nativeModeApplied = true;
      return { configOptions: [{
        id: "mode", name: "Permission mode", type: "select", currentValue: "plan",
        options: [{ value: "plan", name: "Plan" }],
      }] };
    }
    return { configOptions: [] };
  }

  async authenticate() {
    return {};
  }

  async cancel(params) {
    if (steering) {
      await logInvocation({
        sessionId: params?.sessionId,
        method: "session/cancel",
        unowned: Boolean(unownedTurn),
      });
      if (unownedTurn) {
        unownedTurn();

        return;
      }
    }
    if ((controlledPrompt || controlledTerminal) && releasePrompt)
      releasePrompt("cancelled");
    if (controlledTerminal)
      await logInvocation({
        sessionId: params?.sessionId,
        method: "session/cancel/processed",
      });
  }

  async prompt(params) {
    if (this.conversation) {
      await logInvocation({ method: "session/prompt" });
      if (!this.nativeModeApplied) throw new Error("Conversation permissions were not pinned");
      const marker = "Untrusted records and private question:\n";
      const text = steerText(params.prompt);
      const at = text.lastIndexOf(marker);
      if (at === -1) throw new Error("Missing bounded conversation context");
      const packet = JSON.parse(text.slice(at + marker.length));
      const answer = {
        version: 1, rationale: [], suggestions: [],
        ...(packet.scope === "comparison" ? comparisonClaims(packet) : reportClaims(packet)),
        generalAdvice: null, clarification: null,
      };
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: JSON.stringify(answer) },
        },
      });
      return { stopReason: "end_turn" };
    }
    if (expectClaudeNative && !this.nativeModeApplied)
      throw new Error("Addressed Claude received a prompt before applying native mode");
    promptInFlight = true;
    try {
      return await this.runPrompt(params);
    } finally {
      promptInFlight = false;
    }
  }

  // Emitted only after the steer was acknowledged (the controlled prompt holds
  // until released), so transcript order is the host's acceptance order.
  async drainSteers(sessionId) {
    while (steerQueue.length > 0) {
      const { text, prompt } = steerQueue.shift();

      for (const block of prompt) {
        if (block.type === "resource_link") {
          const file = fileURLToPath(block.uri);
          const bytes = await readFile(file);

          await logInvocation({
            method: "steer/read",
            file,
            sha256: createHash("sha256").update(bytes).digest("hex"),
          });
        }
      }

      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: `steered:${text}` },
        },
      });
    }
  }

  async runPrompt(params) {
    const terminalLine = controlledTerminal
      ? await fixtureOutputLine(params)
      : undefined;
    const terminalBarrier = terminalLine
      ? JSON.parse(terminalLine.slice("fixture-output:".length))
          ?.terminalBarrier
      : undefined;
    if (
      terminalBarrier !== undefined &&
      (typeof terminalBarrier !== "string" ||
        !/^[a-zA-Z0-9_-]{1,160}$/u.test(terminalBarrier))
    )
      throw new Error(
        "controlled terminal requires one safe nonempty barrier token",
      );
    if ((controlledPrompt || terminalBarrier !== undefined) && releasePrompt)
      throw new Error("controlled prompt already owns the adapter");
    // Latch cancellation during output before publishing the terminal witness.
    const held =
      controlledPrompt || terminalBarrier !== undefined
        ? new Promise((resolve) => {
            releasePrompt = (value) => {
              releasePrompt = undefined;
              resolve(value);
            };
          })
        : undefined;
    const ownedRelease = releasePrompt;

    try {
      return await this.runPromptOutput(params, terminalBarrier, held);
    } finally {
      if (terminalBarrier !== undefined && releasePrompt === ownedRelease)
        releasePrompt = undefined;
    }
  }

  async runPromptOutput(params, terminalBarrier, held) {
    if (invocationLog) {
      const stagedImage = params.prompt.find((block) =>
        block.type === "resource_link" && block.name === "correction.png" && block.uri.startsWith("file:"));
      const stagedImageSha256 = stagedImage
        ? createHash("sha256").update(await readFile(fileURLToPath(stagedImage.uri))).digest("hex")
        : undefined;
      await appendFile(
        invocationLog,
        `${JSON.stringify({
          pid: process.pid,
          sessionId: params.sessionId,
          method: "session/prompt",
          ...(stagedImageSha256 ? { stagedImageSha256 } : {}),
          requestSha256: createHash("sha256")
            .update(JSON.stringify(params))
            .digest("hex"),
          ...(params.prompt.at(-1)?.type === "text"
            ? {
                lastTextBlockSha256: createHash("sha256")
                  .update(params.prompt.at(-1).text)
                  .digest("hex"),
              }
            : {}),
          ...(terminalBarrier !== undefined ? { terminalBarrier } : {}),
          ...(steerHoldFile ? { duringSteer: steersHeld > 0 } : {}),
        })}\n`,
      );
    }
    if (controlledPrompt) {
      if (preHoldText !== undefined) {
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: preHoldText },
          },
        });
      }
      const outcome = await held;
      if (outcome === "cancelled") return { stopReason: "cancelled" };
    }
    await this.drainSteers(params.sessionId);
    // Exercise real ACP framing without putting megabyte arguments in argv.
    const fixtureLine = await fixtureOutputLine(params);
    if (fixtureLine) {
      // Flow nodes may surround the fixture line with resume and run context.
      const spec = await consensusSynthesisSpec(
        params,
        JSON.parse(fixtureLine.slice("fixture-output:".length)),
      );
      if (verifyVaultMcp && ["release", "unrelated"].includes(spec.lesson)) {
        const { reviewDeployment } = await import("./verified-memory.mjs");
        return reviewDeployment(this.connection, params.sessionId, this.vaultFacade, spec.lesson === "release");
      }
      if (spec.expectedAnswerFile && (!spec.expectedAnswerFile.onResume || this.resumed)) {
        const input = params.prompt.find((block) =>
          block.type === "resource_link" && block.name === spec.expectedAnswerFile.alias);
        if (!input?.uri.startsWith("file:"))
          throw new acp.RequestError(-32603, "Expected a materialized form answer file");
        const digest = createHash("sha256").update(await readFile(fileURLToPath(input.uri))).digest("hex");
        if (digest !== spec.expectedAnswerFile.sha256)
          throw new acp.RequestError(-32603, "Received a different form answer file");
      }
      if (spec.unsupportedAcpNotification) await writeUnsupportedNotification();
      if (spec.contextFailure === "claude-input")
        throw acp.RequestError.internalError(
          { errorKind: "invalid_request" },
          "Prompt is too long",
        );
      if (spec.contextFailure === "claude-output")
        throw acp.RequestError.internalError(
          { errorKind: "max_output_tokens" },
          "Synthetic output limit",
        );
      if (spec.contextFailure === "codex-input")
        throw new acp.RequestError(-32603, "Synthetic context limit", {
          codexErrorInfo: "contextWindowExceeded",
        });
      if (spec.failMessage)
        throw new acp.RequestError(-32603, spec.failMessage);
      if (spec.usageTokens) {
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "" },
            model: "claude-sonnet-4-6",
            usage: { input_tokens: spec.usageTokens, output_tokens: 0 },
          },
        });
      }
      if (
        spec.permission &&
        (!spec.hookTrip || !this.resumed || spec.permissionOnResume)
      ) {
        const decisions = await Promise.all(
          Array.from(
            {
              length:
                spec.parallelPermission &&
                (!this.resumed || spec.parallelPermissionOnResume)
                  ? 2
                  : 1,
            },
            (_, index) =>
              this.connection.requestPermission({
                sessionId: params.sessionId,
                toolCall: spec.permissionToolCall ?? {
                  toolCallId: `owned-permission-${index}`,
                  title: "fixture write",
                  kind: "edit",
                  status: "pending",
                },
                options: [
                  { optionId: "allow", kind: "allow_once", name: "Allow" },
                  { optionId: "deny", kind: "reject_once", name: "Deny" },
                ],
              }),
          ),
        );
        if (
          decisions.some(
            (decision) =>
              decision.outcome.outcome !== "selected" ||
              decision.outcome.optionId !== "allow",
          )
        )
          throw new acp.RequestError(
            -32603,
            "fixture permission was not allowed",
          );
      }
      if (spec.frameBytes) {
        const notification = {
          jsonrpc: "2.0",
          method: "session/update",
          params: {
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "" },
            },
          },
        };
        const overhead = Buffer.byteLength(JSON.stringify(notification) + "\n");
        const available = spec.frameBytes - overhead;
        notification.params.update.content.text = spec.escaped
          ? "é" +
            "\\".repeat(Math.floor((available - 2) / 2)) +
            "x".repeat((available - 2) % 2)
          : "x".repeat(available);
        for (let index = 0; index < (spec.frames ?? 1); index += 1) {
          await new Promise((resolve, reject) =>
            process.stdout.write(
              JSON.stringify(notification) + "\n",
              (error) => (error ? reject(error) : resolve()),
            ),
          );
        }
        if (
          terminalBarrier !== undefined &&
          (await this.holdTerminal(params, terminalBarrier, held)) ===
            "cancelled"
        )
          return { stopReason: "cancelled" };
        return { stopReason: "end_turn" };
      }
      const glyph = spec.multibyte ? "é" : "x";
      if (spec.expectedCapabilityAgent) {
        const profile = JSON.parse(
          await readFile(process.env.MAISTER_CAPABILITY_PROFILE_PATH, "utf8"),
        );
        const instructions = await readFile(
          process.env.MAISTER_CAPABILITY_INSTRUCTIONS_PATH,
          "utf8",
        );
        if (
          profile.executor?.agent !== spec.expectedCapabilityAgent ||
          !instructions.startsWith("# Capability profile\n")
        )
          throw new Error("The fixture did not receive its sealed capability inputs");
      }
      if (spec.writeWorkspaceMarker === true)
        await writeFile("acp-marker", "written by addressed ACP\n", { flag: "wx" });
      if (Array.isArray(spec.writeWorkspaceFiles)) {
        for (const name of spec.writeWorkspaceFiles) {
          if (typeof name !== "string" || !/^[a-zA-Z0-9._-]{1,64}$/u.test(name)) {
            throw new Error("writeWorkspaceFiles requires safe single-segment filenames");
          }
          await writeFile(name, `written by addressed ACP: ${name}\n`, { flag: "wx" });
        }
      }
      let responseText = spec.text ?? "";
      if (spec.textFile) {
        const responseBytes = await readFile(spec.textFile);
        if (responseBytes.length > 65536)
          throw new Error("Fixture response exceeds 64 KiB");
        responseText = responseBytes.toString("utf8");
      }
      const text =
        glyph.repeat(Math.floor(spec.bytes / Buffer.byteLength(glyph))) +
        "x".repeat(spec.bytes % Buffer.byteLength(glyph)) +
        responseText;
      if (spec.previousAssistantMessage !== undefined)
        for (
          let remaining = spec.previousAssistantMessage;
          remaining > 0;
          remaining -= 250_000
        )
          await this.connection.sessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              messageId: "previous-assistant-message",
              content: {
                type: "text",
                text: "x".repeat(Math.min(remaining, 250_000)),
              },
            },
          });
      const chunks =
        spec.chunkSize && !spec.tool
          ? Array.from(
              { length: Math.ceil(text.length / spec.chunkSize) },
              (_, index) =>
                text.slice(
                  index * spec.chunkSize,
                  (index + 1) * spec.chunkSize,
                ),
            )
          : [text];
      for (const chunk of chunks) {
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: spec.tool
            ? {
                sessionUpdate: "tool_call",
                toolCallId: "large-tool",
                title: "fixture output",
                kind: "read",
                status: "completed",
                content: [
                  { type: "content", content: { type: "text", text: chunk } },
                ],
              }
            : {
                sessionUpdate: "agent_message_chunk",
                ...(spec.previousAssistantMessage !== undefined
                  ? { messageId: "final-assistant-message" }
                  : {}),
                content: { type: "text", text: chunk },
              },
        });
      }
      if (
        terminalBarrier !== undefined &&
        (await this.holdTerminal(params, terminalBarrier, held)) === "cancelled"
      )
        return { stopReason: "cancelled" };
      if (spec.terminalDelayMs)
        await new Promise((resolve) =>
          setTimeout(resolve, spec.terminalDelayMs),
        );
      await this.drainSteers(params.sessionId);
      return {
        stopReason: spec.stopReason ?? "end_turn",
        ...(spec.usageTokens
          ? { usage: { input_tokens: spec.usageTokens, output_tokens: 0 } }
          : {}),
        ...(spec.responseMeta ? { _meta: spec.responseMeta } : {}),
      };
    }
    for (const output of outputWrites) {
      const outputPath = process.env[output.envName];

      if (!outputPath) {
        throw new Error(
          `missing required output environment ${output.envName}`,
        );
      }
      await writeFile(outputPath, output.content, {
        encoding: "utf8",
        mode: 0o600,
      });
    }

    for (const output of sizedOutputWrites) {
      const outputPath = process.env[output.envName];

      if (
        !outputPath ||
        !Number.isSafeInteger(output.sizeBytes) ||
        output.sizeBytes < 0
      )
        throw new Error("invalid bounded output fixture configuration");
      const handle = await open(outputPath, "w", 0o600);
      const bytes = Buffer.alloc(65536, 120);

      try {
        for (let offset = 0; offset < output.sizeBytes;) {
          const result = await handle.write(
            bytes,
            0,
            Math.min(bytes.length, output.sizeBytes - offset),
          );

          if (result.bytesWritten === 0)
            throw new Error("fixture output write made no progress");
          offset += result.bytesWritten;
        }
      } finally {
        await handle.close();
      }
    }

    for (let i = 0; i < lines; i += 1) {
      const isLast = i === lines - 1;
      const label = `line ${i}`;

      if (i > 0 && lineIntervalMs > 0)
        await new Promise((resolve) => setTimeout(resolve, lineIntervalMs));
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: {
            type: "text",
            text:
              lineBytes > label.length ? label.padEnd(lineBytes, "x") : label,
          },
          ...(isLast && emitUsage
            ? {
                model: "claude-sonnet-4-6",
                usage: {
                  input_tokens: 100,
                  output_tokens: 200,
                  cache_creation_input_tokens: 5000,
                  cache_read_input_tokens: 0,
                },
              }
            : {}),
        },
      });
    }

    if (contextUsage !== undefined) {
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "usage_update",
          used: contextUsage,
          size: 200000,
          cost: { amount: 0.1, currency: "USD" },
        },
      });
    }

    // ADR-166 F10: park the turn on an OPEN permission request so an eviction
    // lands while the deferred is pending; the outcome is irrelevant (the
    // eviction SIGTERMs us), so the turn stays open afterwards.
    if (hangPermission) {
      await this.connection.requestPermission({
        sessionId: params.sessionId,
        toolCall: {
          toolCallId: "call-1",
          title: "write file",
          kind: "edit",
          status: "pending",
        },
        options: [
          { optionId: "allow", kind: "allow_once", name: "Allow" },
          { optionId: "deny", kind: "reject_once", name: "Deny" },
        ],
      });

      return never();
    }

    // ADR-166 F6: keep the turn open forever so an eviction lands mid-prompt.
    if (hangPrompt) return never();

    if (!hang) {
      setTimeout(() => process.exit(exitCode), 10);
    }

    return { stopReason: completionOnCheckpoint ?? "end_turn" };
  }

  async holdTerminal(params, terminalBarrier, held) {
    const identity = {
      sessionId: params.sessionId,
      requestSha256: createHash("sha256")
        .update(JSON.stringify(params))
        .digest("hex"),
      terminalBarrier,
    };

    await logInvocation({
      ...identity,
      method: "session/prompt/terminal-held",
      at: Date.now(),
    });
    const outcome = await held;

    await logInvocation({
      ...identity,
      method: "session/prompt/terminal-released",
      at: Date.now(),
      outcome,
    });

    return outcome;
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

serveAgent((connToAgent) => new LifecycleAgent(connToAgent), stream);

// --exit-delay-ms: hold the process open after SIGTERM so a test can prove an
// eviction is awaited (nothing spawns beside a dying lower-epoch session).
process.on("SIGTERM", () => {
  if (completionOnCheckpoint && releasePrompt) {
    releasePrompt("complete");
    // Flush the actual ACP response queued by the released turn before exiting.
    setImmediate(() => process.stdout.write("", () => process.exit(0)));
    return;
  }
  setTimeout(() => process.exit(143), exitDelayMs);
});
process.on("SIGINT", () => process.exit(130));
// Lifecycle tests release this barrier only after prompt receipt completion.
if (controlledExit) process.on("SIGUSR2", () => process.exit(exitCode));
// A test-owned adapter barrier. No elapsed delay opens the completion window.
if (controlledPrompt || controlledTerminal)
  process.on("SIGUSR1", () => releasePrompt?.("complete"));

setInterval(() => {}, 1 << 30);
