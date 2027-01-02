#!/usr/bin/env node
// ADR-108 (M40): a mock ACP adapter that scripts tool-call streams to drive the
// supervisor's universal guardrail interceptor end-to-end. Scenarios (argv):
//   --scenario repetition          --count N → N identical permission requests
//   --scenario path_guard                    → one out-of-lane then one in-lane write
//   --scenario path_guard_repeat   --count N → N IDENTICAL out-of-lane writes (each
//                                              denied) — proves repeated denials
//                                              feed the liveness breakers
//   --scenario path_guard_kindonly --count N → N write requests with NO locations
//   --scenario no_progress         --count M → M non-write tool_call turns
//   --scenario no_progress_reset   --count M → (M-1) idle, one write (reset), (M-1) idle
//   --scenario librarian_mcp_only           → Read + WebFetch denied, a maister
//                                              facade tool allowed (ADR-185 D5)
//   --scenario librarian_builtin_repeat     → 4 built-in calls; the 3rd deny halts
//   --scenario deferred_cancel     --count M → open a real HITL deferred, then trip
//                                              no_progress (M idle turns) → cancel it
// Most scenarios run with autoApprovePermissions=true (an unattended run), so
// non-tripping permission requests auto-approve via B1 and the mock never blocks
// on a HITL deferred — while guardrail denies/halts still fire BEFORE B1. The
// `deferred_cancel` scenario runs with autoApprove OFF so a real deferred opens
// and the no_progress halt's cancel loop must release it (no leaked deferred).
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { serveAgent } from "./acp-agent-app.mjs";

const args = process.argv.slice(2);
let scenario = "none";
let count = 5;

for (let i = 0; i < args.length; i += 1) {
  if (args[i] === "--scenario") scenario = args[++i];
  else if (args[i] === "--count") count = Number.parseInt(args[++i], 10);
}

const OPTIONS = [
  { optionId: "allow", kind: "allow_once", name: "Allow" },
  { optionId: "reject", kind: "reject_once", name: "Reject" },
];

class GuardrailAgent {
  constructor(connection) {
    this.connection = connection;
    this.outcomes = [];
  }

  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      agentCapabilities: {
        promptCapabilities: {},
        sessionCapabilities: { resume: {} },
      },
    };
  }

  async newSession(params) {
    if (scenario.startsWith("conversation_")) {
      const options = params._meta?.claudeCode?.options;
      this.sealed = options?.allowDangerouslySkipPermissions === false &&
        options?.persistSession === false && options?.strictMcpConfig === true &&
        options?.tools?.length === 0 && options?.settingSources?.length === 0 &&
        options?.settings?.permissions?.deny?.includes("Agent") &&
        params.mcpServers.length === 0;
    }
    this.forcePermissionChecks =
      params._meta?.claudeCode?.options?.settings?.permissions?.ask?.includes(
        "*",
      ) === true;
    if (scenario === "conversation_answer") {
      return {
        sessionId: `mock-${randomUUID()}`,
        configOptions: [{
          id: "model", type: "select", category: "model", name: "Model",
          currentValue: "default",
          options: [{ value: "default", name: "PRIVATE_MODEL_SENTINEL" }],
        }],
      };
    }
    return { sessionId: `mock-${randomUUID()}` };
  }

  async loadSession() {
    return {};
  }

  async resumeSession(params) {
    this.forcePermissionChecks =
      params._meta?.claudeCode?.options?.settings?.permissions?.ask?.includes(
        "*",
      ) === true;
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
    if (scenario.startsWith("conversation_") && params.configId === "mode" && params.value === "default") {
      this.pinnedDefault = true;
      return { configOptions: [{
        id: "mode", name: "Permission mode", type: "select", currentValue: "default",
        options: [{ value: "default", name: "Default" }],
      }] };
    }
    return { configOptions: [] };
  }

  async authenticate() {
    return {};
  }

  async cancel() {
    this.cancelPrompt?.();
  }

  async requestWrite(sessionId, path, id) {
    const res = await this.connection.requestPermission({
      sessionId,
      toolCall: {
        toolCallId: id,
        kind: "edit",
        title: `Edit ${path}`,
        locations: [{ path }],
      },
      options: OPTIONS,
    });

    this.outcomes.push(res.outcome.outcome);
  }

  // A write-kind tool call carrying NO `locations` — the kind-only-fallback shape
  // (gemini/opencode/mimo). An armed path_guard denies it conservatively.
  async requestWriteNoPath(sessionId, id) {
    const res = await this.connection.requestPermission({
      sessionId,
      toolCall: { toolCallId: id, kind: "edit", title: "Edit (no path)" },
      options: OPTIONS,
    });

    this.outcomes.push(res.outcome.outcome);
  }

  // A successful mutation with stable request evidence.
  async progressTurn(sessionId, id) {
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: id,
        kind: "edit",
        title: `edit ${id}`,
        rawInput: { path: "src/fix.ts", newText: id },
        status: "completed",
      },
    });
  }

  async idleTurn(sessionId, id) {
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: id,
        kind: "read",
        title: `read ${id}`,
        status: "completed",
      },
    });
  }

  // ADR-130: a permission request carrying a tool NAME via `title` (the identity
  // capability_guard extracts). `kind` defaults to a write-class "edit".
  async requestTool(sessionId, name, id, kind = "edit") {
    const res = await this.connection.requestPermission({
      sessionId,
      toolCall: { toolCallId: id, kind, title: name },
      options: OPTIONS,
    });

    this.outcomes.push(res.outcome.outcome);
    return res.outcome;
  }

  // ADR-130 D5: the real claude ordering for an ARBITRATED write — the pending
  // `tool_call` (status:"pending") STREAMS first, THEN requestPermission
  // (canUseTool) reaches the seam, THEN the execution `tool_call_update`
  // (status:"completed"). The sentinel must NOT halt: the write reached the seam.
  async arbitratedWrite(sessionId, name, id) {
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: id,
        kind: "edit",
        title: name,
        status: "pending",
      },
    });
    const res = await this.connection.requestPermission({
      sessionId,
      toolCall: { toolCallId: id, kind: "edit", title: name },
      options: OPTIONS,
    });

    this.outcomes.push(res.outcome.outcome);
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
      },
    });
  }

  // ADR-130 D5: a write that EXECUTES (tool_call_update status:"completed") after
  // being announced (pending tool_call) but WITHOUT any requestPermission — the
  // adapter ran a write without ever asking (always-ask bypass) → sentinel halts.
  async unarbitratedWrite(sessionId, id) {
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call",
        toolCallId: id,
        kind: "edit",
        title: `unarbitrated ${id}`,
        status: "pending",
      },
    });
    await this.connection.sessionUpdate({
      sessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: id,
        status: "completed",
      },
    });
  }

  async prompt(params) {
    const sessionId = params.sessionId;

    if (scenario === "conversation_answer") {
      if (!this.sealed || !this.pinnedDefault) throw new Error("Missing conversation policy");
      const promptText = Array.isArray(params.prompt)
        ? params.prompt.map((b) => (b && typeof b.text === "string" ? b.text : "")).join("\n")
        : "";
      const resultMatch =
        /"handle":"(E[1-9]\d*)"[^}]*"kind":"result"|"kind":"result"[^}]*"handle":"(E[1-9]\d*)"/.exec(
          promptText,
        );
      const handle =
        resultMatch?.[1] ??
        resultMatch?.[2] ??
        (/\bE[1-9]\d*\b/.exec(promptText)?.[0] ?? "E1");
      const answer = JSON.stringify({
        version: 1,
        facts: [{ text: "Report", citations: [{ handle, span: null }] }],
        rationale: [],
        interpretations: [],
        missingEvidence: [],
        suggestions: [],
        generalAdvice: null,
        clarification: null,
      });

      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: answer },
        },
      });
    } else if (scenario === "conversation_request") {
      if (!this.sealed || !this.pinnedDefault) throw new Error("Missing conversation policy");
      for (const sessionUpdate of ["agent_thought_chunk", "user_message_chunk", "agent_message_chunk"]) {
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate,
            content: { type: "text", text: sessionUpdate === "agent_message_chunk" ? "answer-fragment" : "sensitive-private-data" },
          },
        });
      }
      const reply = await this.requestTool(sessionId, "sensitive-tool-data", "request", "read");
      if (reply.outcome !== "cancelled") throw new Error("Permission granted");
    } else if (scenario.startsWith("conversation_")) {
      const kind = scenario.slice("conversation_".length);
      const toolCallId = "bypass";
      if (kind !== "other") {
        await this.connection.sessionUpdate({
          sessionId,
          update: { sessionUpdate: "tool_call", kind, toolCallId, title: "sensitive-tool-data", status: "pending" },
        });
      }
      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update", toolCallId,
          ...(kind === "other"
            ? { content: [{ type: "content", content: { type: "text", text: "sensitive-tool-data" } }] }
            : { status: kind === "fetch" ? "in_progress" : kind === "edit" ? "failed" : "completed" }),
        },
      });
    } else if (scenario === "checkpoint_drain") {
      this.checkpointSessionId = sessionId;
      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: "checkpoint-in-flight",
          kind: "execute",
          title: "Inspect",
          status: "pending",
        },
      });
      await new Promise(() => {});
    } else if (scenario === "cancel_then_loop") {
      if (!this.cancelTurnSeen) {
        this.cancelTurnSeen = true;
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "cancelled-in-flight",
            kind: "execute",
            title: "Inspect",
            status: "pending",
          },
        });
        await new Promise((resolve) => {
          this.cancelPrompt = resolve;
        });
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "cancelled-in-flight",
            status: "failed",
          },
        });
        return { stopReason: "cancelled" };
      }
      // A late terminal for the previous cancelled turn cannot consume work in
      // this prompt or keep its pending cohort alive.
      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "cancelled-in-flight",
          status: "failed",
        },
      });
      for (let i = 0; i < count; i += 1)
        await this.idleTurn(sessionId, `after-cancel-${i}`);
    } else if (scenario === "repetition") {
      // Identical tool calls — same kind/title/locations, only toolCallId varies.
      for (let i = 0; i < count; i += 1) {
        await this.requestWrite(sessionId, "src/x.ts", `tc-rep-${i}`);
      }
    } else if (scenario === "path_guard") {
      // One out-of-lane write (denied), then one in-lane write (allowed) — proves
      // deny-and-continue + selective enforcement, even under auto-approve.
      await this.requestWrite(sessionId, "secrets/.env", "tc-pg-out");
      await this.requestWrite(sessionId, "src/ok.ts", "tc-pg-in");
    } else if (scenario === "path_guard_repeat") {
      // N IDENTICAL out-of-lane writes — same kind/title/locations, only
      // toolCallId varies. Each is denied by path_guard; the repeated denials
      // must feed the liveness breakers (repetition / no_progress) so the run
      // halts EXACTLY once instead of looping forever.
      for (let i = 0; i < count; i += 1) {
        await this.requestWrite(sessionId, "secrets/.env", `tc-pgr-${i}`);
      }
    } else if (scenario === "path_guard_kindonly") {
      // N write requests with no `locations` — an armed path_guard denies each
      // (kind-only fallback) but WARNs only once per session.
      for (let i = 0; i < count; i += 1) {
        await this.requestWriteNoPath(sessionId, `tc-ko-${i}`);
      }
    } else if (
      scenario === "pending_investigation" ||
      scenario === "useful_investigation" ||
      scenario === "investigation_then_edit"
    ) {
      for (let i = 0; i < count; i += 1) {
        const toolCallId = `investigate-${i}`;
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId,
            kind: i % 2 === 0 ? "read" : "search",
            status: "pending",
            rawInput: { path: `src/module-${i}.ts` },
            locations: [{ path: `src/module-${i}.ts` }],
            title: "Investigate source",
          },
        });
        if (scenario !== "pending_investigation") {
          await this.connection.sessionUpdate({
            sessionId,
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId,
              status: "completed",
              rawOutput: { source: `export const value${i} = ${i};` },
            },
          });
        }
      }
      if (scenario === "investigation_then_edit")
        await this.progressTurn(sessionId, "first-edit");
    } else if (scenario === "no_progress") {
      // M completed calls without evidence — no operation resets the counter.
      for (let i = 0; i < count; i += 1) {
        await this.idleTurn(sessionId, `tc-np-${i}`);
      }
    } else if (scenario === "no_progress_reset") {
      // (M-1) idle, one write (resets to 0), (M-1) idle — never M consecutive
      // idle turns, so with maxTurns=M the watchdog must NOT trip.
      for (let i = 0; i < count - 1; i += 1) {
        await this.idleTurn(sessionId, `tc-npr-a-${i}`);
      }
      await this.progressTurn(sessionId, "tc-npr-reset");
      for (let i = 0; i < count - 1; i += 1) {
        await this.idleTurn(sessionId, `tc-npr-b-${i}`);
      }
    } else if (scenario === "native_permission_shortcut") {
      if (this.forcePermissionChecks) {
        await this.requestTool(
          sessionId,
          "Bash",
          "tc-native-shortcut",
          "execute",
        );
      } else {
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call",
            toolCallId: "tc-native-shortcut",
            kind: "execute",
            title: "Bash",
            status: "pending",
          },
        });
        await this.connection.sessionUpdate({
          sessionId,
          update: {
            sessionUpdate: "tool_call_update",
            toolCallId: "tc-native-shortcut",
            status: "completed",
          },
        });
      }
    } else if (scenario === "read_only_native_knowledge") {
      const decisions = [];

      for (const [index, name] of [
        "ToolSearch",
        "mcp__maister__knowledge_get",
        "mcp__maister__knowledge_propose",
        "mcp__foreign__knowledge_get",
      ].entries()) {
        const outcome = await this.requestTool(
          sessionId,
          name,
          `tc-native-read-${index}`,
          "other",
        );

        decisions.push(
          outcome.outcome === "selected" ? outcome.optionId : "cancelled",
        );
      }
      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: "tc-native-read-outcomes",
          status: "completed",
          rawOutput: { nativeDecisions: decisions },
        },
      });
    } else if (scenario === "capability_allow") {
      // One in-profile tool call (name in the tools allow-list) → auto-allowed.
      await this.requestTool(sessionId, "Read", "tc-cap-allow");
    } else if (scenario === "capability_permission_delta") {
      const pending = (id, owner) => ({
        sessionId: owner,
        update: {
          sessionUpdate: "tool_call",
          toolCallId: id,
          title: "Read",
          kind: "read",
          status: "pending",
          _meta: { claudeCode: { toolName: "Read" } },
        },
      });
      const completed = (id) => ({
        sessionId,
        update: {
          sessionUpdate: "tool_call_update",
          toolCallId: id,
          status: "completed",
        },
      });

      for (const [id, notifications] of [
        ["tc-delta-own", [pending("tc-delta-own", sessionId)]],
        ["tc-delta-foreign", [pending("tc-delta-foreign", "foreign-session")]],
        [
          "tc-delta-terminal",
          [
            pending("tc-delta-terminal", sessionId),
            completed("tc-delta-terminal"),
          ],
        ],
        [
          "tc-delta-evicted",
          [
            pending("tc-delta-evicted", sessionId),
            ...Array.from({ length: 32 }, (_, index) =>
              pending(`tc-delta-bound-${index}`, sessionId),
            ),
          ],
        ],
        ["tc-delta-bound-31", []],
      ]) {
        for (const notification of notifications)
          await this.connection.sessionUpdate(notification);
        const response = await this.connection.requestPermission({
          sessionId,
          toolCall: { toolCallId: id, title: "Read a controlled file" },
          options: OPTIONS,
        });

        this.outcomes.push(response.outcome.outcome);
        await this.connection.sessionUpdate(completed(id));
      }
    } else if (scenario === "capability_deny") {
      // One out-of-profile tool call (name NOT in the allow-list) → denied.
      await this.requestTool(sessionId, "WebFetch", "tc-cap-deny");
    } else if (scenario === "capability_deny_mcp") {
      // An MCP call to a server outside mcps.allowServers → denied by mcps.
      await this.requestTool(
        sessionId,
        "mcp__gitlab__create_issue",
        "tc-cap-mcp",
        "other",
      );
    } else if (scenario === "capability_deny_repeat") {
      // N out-of-profile calls → the Nth consecutive deny halts.
      for (let i = 0; i < count; i += 1) {
        await this.requestTool(sessionId, "WebFetch", `tc-cap-rep-${i}`);
      }
    } else if (scenario === "company_native_mcp_only") {
      await this.requestTool(sessionId, "Read", "tc-company-read", "read");
      await this.requestTool(
        sessionId,
        "mcp__maister__knowledge_search",
        "tc-company-search",
        "other",
      );
      await this.requestTool(sessionId, "Bash", "tc-company-shell", "execute");
      await this.requestTool(
        sessionId,
        "mcp__maister__knowledge_get",
        "tc-company-get",
        "other",
      );
      await this.requestTool(
        sessionId,
        "mcp__maister__knowledge_confirm",
        "tc-company-confirm",
        "other",
      );
      await this.requestTool(
        sessionId,
        "mcp__maister__knowledge_witness_get",
        "tc-company-witness",
        "other",
      );
      await this.requestTool(
        sessionId,
        "mcp__maister__librarian_memory_remember",
        "tc-company-private",
        "other",
      );
      await this.requestTool(
        sessionId,
        "mcp__maister__knowledge_propose",
        "tc-company-propose",
        "other",
      );
    } else if (scenario === "company_native_delegation") {
      await this.requestTool(sessionId, "mcp__maister__run_delegate", "tc-company-delegate", "other");
      await this.requestTool(sessionId, "mcp__maister__run_collect", "tc-company-collect", "other");
      await this.requestTool(sessionId, "mcp__maister__run_message", "tc-company-message", "other");
    } else if (scenario === "company_native_rework") {
      await this.requestTool(sessionId, "mcp__maister__run_rework", "tc-company-rework", "other");
    } else if (scenario === "company_native_acceptance") {
      await this.requestTool(sessionId, "mcp__maister__specialist_assignment_work_decide", "tc-company-accept", "other");
    } else if (scenario === "company_native_read_scope") {
      await this.requestTool(
        sessionId,
        "mcp__maister__knowledge_propose",
        "tc-company-denied-proposal",
        "other",
      );
      await this.requestTool(
        sessionId,
        "mcp__maister__knowledge_search",
        "tc-company-read-search",
        "other",
      );
    } else if (scenario === "librarian_mcp_only") {
      // ADR-185 D5: a librarian turn's MCP-only profile. A built-in file read
      // and a web fetch are denied; the maister facade tool is allowed inline.
      await this.requestTool(sessionId, "Read", "tc-lib-read", "read");
      await this.requestTool(sessionId, "WebFetch", "tc-lib-fetch", "fetch");
      await this.requestTool(
        sessionId,
        "mcp__maister__task_get",
        "tc-lib-mcp",
        "other",
      );
    } else if (scenario === "librarian_builtin_repeat") {
      // Three consecutive built-in calls: the third denial halts the session.
      await this.requestTool(sessionId, "Read", "tc-lib-r1", "read");
      await this.requestTool(sessionId, "Bash", "tc-lib-r2", "execute");
      await this.requestTool(sessionId, "WebSearch", "tc-lib-r3", "fetch");
      await this.requestTool(sessionId, "Glob", "tc-lib-r4", "search");
    } else if (scenario === "capability_sentinel") {
      // A WRITE that executes (tool_call_update) after being announced (pending)
      // but with no requestPermission in between → sentinel halt.
      await this.unarbitratedWrite(sessionId, "tc-cap-unarbitrated");
    } else if (scenario === "capability_arbitrated_write") {
      // The real claude ordering: streamed pending tool_call → requestPermission →
      // execution tool_call_update. The write reaches the seam, so the sentinel
      // must NOT halt (regression guard for the pending-notification false-halt).
      await this.arbitratedWrite(sessionId, "Edit", "tc-cap-arbitrated");
    } else if (scenario === "capability_passthrough_no_reset") {
      // ADR-130 anti-evasion (REQ-8): under mcps-strict a NON-MCP call is ungoverned
      // (pass_through) and MUST NOT reset the consecutive-deny counter — else an
      // agent could dodge the breaker by interleaving one ungoverned call between
      // forbidden ones. Two out-of-profile MCP denies, one pass_through (non-MCP),
      // then a third MCP deny: with threshold 3 the third deny still halts (count 3),
      // proving the interleaved pass_through did not reset the counter.
      await this.requestTool(sessionId, "mcp__gitlab__a", "tc-ev-1", "other");
      await this.requestTool(sessionId, "mcp__gitlab__b", "tc-ev-2", "other");
      await this.requestTool(sessionId, "WebFetch", "tc-ev-pt", "other");
      await this.requestTool(sessionId, "mcp__gitlab__c", "tc-ev-3", "other");
    } else if (scenario === "deferred_cancel") {
      // Open a REAL HITL deferred (autoApprove OFF, only no_progress armed → the
      // write falls through to the deferred), THEN trip no_progress with M idle
      // turns. The halt's cancel loop must release the still-open deferred — the
      // ndjson stream is FIFO, so the supervisor registers the deferred before it
      // processes the idle turns. If the cancel leaks, this await never resolves
      // and the prompt (and the test) hangs.
      const pending = this.requestWrite(sessionId, "src/x.ts", "tc-dc");

      for (let i = 0; i < count; i += 1) {
        await this.idleTurn(sessionId, `tc-dc-np-${i}`);
      }
      await pending;
    }

    return { stopReason: "end_turn" };
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

let activeAgent;
serveAgent((conn) => {
  activeAgent = new GuardrailAgent(conn);
  return activeAgent;
}, stream);

process.on("SIGTERM", async () => {
  if (activeAgent?.checkpointSessionId) {
    await activeAgent.connection.sessionUpdate({
      sessionId: activeAgent.checkpointSessionId,
      update: {
        sessionUpdate: "tool_call_update",
        toolCallId: "checkpoint-in-flight",
        status: "failed",
      },
    });
  }
  process.exit(143);
});
process.on("SIGINT", () => process.exit(130));

setInterval(() => {}, 1 << 30);
