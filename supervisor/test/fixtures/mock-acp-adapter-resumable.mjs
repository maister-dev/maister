#!/usr/bin/env node
// M8 fixture: cross-process session persistence modelling claude-agent-acp /
// codex-acp resume via the ACP `session/resume` protocol call:
//
//   1. On a cancelled requestPermission whose outcome marker is
//      `reason="checkpoint"`, the adapter records the pending toolCall in
//      its on-disk session journal so a future resumed instance can replay it.
//   2. A fresh process resumes through `resumeSession({ sessionId })` (NOT a
//      `--resume` CLI flag — the real adapters ignore that on argv). It loads
//      the journal for that id and replays the recorded permission request on
//      the FIRST `prompt()` call. Per the ACP spec, session/resume MUST NOT
//      replay conversation history.
//
// Why this fixture exists:
//   The real claude-agent-acp records cancelled-with-reason events in its
//   own JSONL session store (`~/.claude/projects/<cwd>/<uuid>.jsonl`,
//   verified in docs/kaa-maister-m0-spike-findings-20260525.md). M8 locks
//   mock-only validation, so this fixture is the contract for the rest of M8
//   (T4 graceful checkpoint, T11 runner-agent auto-deliver).
//
// Env vars:
//   MOCK_ACP_STATE_DIR        directory where session journals are stored
//                             (per-session file `<acpSessionId>.json`).
//                             Required for resume behaviour to work.
//   MOCK_ACP_STOP_REASON      stopReason returned from prompt(). Default "end_turn".
//   MOCK_ACP_INITIAL_PERMISSION_CANCEL_STOP_REASON  stopReason when the initial permission is cancelled.
//   MOCK_ACP_REQUEST_PERMISSION  "1" → call requestPermission on first prompt.
//   MOCK_ACP_HOLD_AFTER_PERMISSION  "1" → retain the selected turn until teardown.
//   MOCK_ACP_FAIL_AFTER_PERMISSION  ACP request error after a selected permission.
//   MOCK_ACP_COMPLETE_ON_CHECKPOINT "1" → finish the held turn during teardown.
//   MOCK_ACP_JOURNAL_SELECTION_BARRIER  control receipt path; stop the selected
//                             journal publisher after opening its output file.
//   MOCK_ACP_PERMISSION_MALFORMED "1" → emit a session/request_permission frame
//                             the supervisor's schema REFUSES, bypassing the
//                             SDK (which would never produce one). Pins the
//                             producer-fault boundary: that path must still
//                             abort the output and SIGKILL.
//   MOCK_ACP_FLOOD_FRAMES / MOCK_ACP_FLOOD_BYTES  (ADR-183) the first,
//                             non-resumed prompt emits this many text chunks of
//                             this many bytes, enough to fill the stdout pipe
//                             under a tiny outbox budget.
//   MOCK_ACP_FLOOD_PROMPT    when set, only prompts containing this text flood.
//   MOCK_ACP_HOLD_AFTER_FLOOD "1" → after the flood, keep the turn open until
//                             teardown.
//   MOCK_ACP_PERMISSION_THEN_FLOOD "1" → request a permission, flood while it
//                             is pending, then await it.
//   MOCK_ACP_REMEMBER        "1" → journal the first prompt's text; a resumed
//                             session's prompt answers `recall: <text>` — the
//                             prior-context witness (the M0 ALBATROSS check).

import { randomUUID } from "node:crypto";
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { Readable, Writable } from "node:stream";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { serveAgent } from "./acp-agent-app.mjs";

const STOP_REASON = process.env.MOCK_ACP_STOP_REASON ?? "end_turn";
const INITIAL_PERMISSION_CANCEL_STOP_REASON =
  process.env.MOCK_ACP_INITIAL_PERMISSION_CANCEL_STOP_REASON ?? STOP_REASON;
const REQUEST_PERMISSION = process.env.MOCK_ACP_REQUEST_PERMISSION === "1";
const HOLD_AFTER_PERMISSION =
  process.env.MOCK_ACP_HOLD_AFTER_PERMISSION === "1";
const FAIL_AFTER_PERMISSION = process.env.MOCK_ACP_FAIL_AFTER_PERMISSION;
const COMPLETE_ON_CHECKPOINT =
  process.env.MOCK_ACP_COMPLETE_ON_CHECKPOINT === "1";
const JOURNAL_SELECTION_BARRIER =
  process.env.MOCK_ACP_JOURNAL_SELECTION_BARRIER;
const PERMISSION_MALFORMED = process.env.MOCK_ACP_PERMISSION_MALFORMED === "1";
const STATE_DIR = process.env.MOCK_ACP_STATE_DIR ?? null;
const FLOOD_FRAMES = Number(process.env.MOCK_ACP_FLOOD_FRAMES ?? "0");
const FLOOD_BYTES = Number(process.env.MOCK_ACP_FLOOD_BYTES ?? "0");
const FLOOD_PROMPT = process.env.MOCK_ACP_FLOOD_PROMPT ?? "";
const HOLD_AFTER_FLOOD = process.env.MOCK_ACP_HOLD_AFTER_FLOOD === "1";
const PERMISSION_THEN_FLOOD =
  process.env.MOCK_ACP_PERMISSION_THEN_FLOOD === "1";
const REMEMBER = process.env.MOCK_ACP_REMEMBER === "1";

function log(level, payload) {
  // stderr-only — the supervisor's stdio config is `pipe/pipe/inherit`,
  // so stderr appears in the test runner output without polluting the
  // ACP wire on stdout.
  process.stderr.write(
    `[mock-resumable] ${level} ${JSON.stringify(payload)}\n`,
  );
}

function statePathFor(acpSessionId) {
  if (!STATE_DIR) return null;

  return join(STATE_DIR, `${acpSessionId}.json`);
}

function journalErrorDetails(error) {
  return {
    name: error instanceof Error ? error.name : "UnknownError",
    message: error instanceof Error ? error.message : String(error),
    code:
      typeof error?.code === "string" || typeof error?.code === "number"
        ? error.code
        : null,
  };
}

function readJournal(acpSessionId) {
  const p = statePathFor(acpSessionId);

  if (!p) return null;

  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch (err) {
    if (err?.code === "ENOENT") return null;
    log("error", {
      msg: "journal-read-failed",
      acpSessionId,
      journalPath: p,
      error: journalErrorDetails(err),
    });
    throw new Error(`Cannot read adapter journal ${p} for ${acpSessionId}`, {
      cause: err,
    });
  }
}

function writeJournal(acpSessionId, journal) {
  const p = statePathFor(acpSessionId);

  if (!p) return;
  const temporary = `${p}.${randomUUID()}.tmp`;

  try {
    mkdirSync(STATE_DIR, { recursive: true });
    const output = openSync(temporary, "wx");

    try {
      if (
        JOURNAL_SELECTION_BARRIER &&
        journal.permissionSelected === true &&
        journal.heldAfterPermission !== true
      ) {
        const receipt = `${JOURNAL_SELECTION_BARRIER}.${randomUUID()}.tmp`;

        writeFileSync(
          receipt,
          JSON.stringify({ acpSessionId, pid: process.pid, journalPath: p }),
        );
        renameSync(receipt, JOURNAL_SELECTION_BARRIER);
        // Self-stop cannot target a reused PID. The owner revalidates the
        // captured kernel identity before resuming this exact publisher.
        process.kill(process.pid, "SIGSTOP");
      }
      writeFileSync(output, JSON.stringify(journal));
    } finally {
      closeSync(output);
    }
    renameSync(temporary, p);
  } catch (err) {
    log("error", {
      msg: "journal-publish-failed",
      acpSessionId,
      journalPath: p,
      error: journalErrorDetails(err),
    });
    try {
      unlinkSync(temporary);
    } catch (cleanupError) {
      if (cleanupError?.code !== "ENOENT") {
        log("error", {
          msg: "journal-cleanup-failed",
          acpSessionId,
          journalPath: p,
          temporaryPath: temporary,
          error: journalErrorDetails(cleanupError),
        });
        throw new AggregateError(
          [err, cleanupError],
          `Cannot publish or clean adapter journal ${p} for ${acpSessionId}`,
        );
      }
    }
    throw new Error(`Cannot publish adapter journal ${p} for ${acpSessionId}`, {
      cause: err,
    });
  }
}

function extractText(blocks) {
  if (!Array.isArray(blocks)) return "";

  return blocks
    .map((b) =>
      b && b.type === "text" && typeof b.text === "string" ? b.text : "",
    )
    .filter(Boolean)
    .join(" ");
}

// pendingReplay is hydrated from the journal inside resumeSession(); gets
// cleared after the replay round-trip completes (selected) or is re-issued
// (cancelled-again).
let pendingReplay = null;
let finishHeldPrompt = null;

class MockAgent {
  constructor(connection) {
    this.connection = connection;
    this.sessions = new Map();
  }

  async initialize() {
    return {
      protocolVersion: acp.PROTOCOL_VERSION,
      // Advertise session/resume so the supervisor resumes via that protocol
      // call (restores context WITHOUT replaying history) — mirroring
      // claude-agent-acp/codex-acp, which both expose sessionCapabilities.resume.
      agentCapabilities: {
        promptCapabilities: {},
        sessionCapabilities: { resume: {} },
      },
    };
  }

  async newSession() {
    const acpSessionId = `mock-${randomUUID()}`;

    this.sessions.set(acpSessionId, { prompts: 0 });
    writeJournal(acpSessionId, { acpSessionId });
    log("info", { msg: "new-session", acpSessionId });

    return { sessionId: acpSessionId };
  }

  async loadSession() {
    return {};
  }

  // session/resume: restore the prior session by id from the on-disk journal
  // (no `--resume` CLI flag — the real adapters ignore that) and arm any
  // recorded pending-permission for replay on the next prompt. MUST NOT replay
  // conversation history, per the ACP spec.
  async resumeSession(params) {
    this.sessions.set(params.sessionId, {
      prompts: 0,
      resumed: true,
      cwd: params.cwd,
    });
    const journal = readJournal(params.sessionId);

    // Integration tests can revoke this exact persisted resume handle.
    if (journal?.rejectResume)
      throw new acp.RequestError(-32001, "session resume handle not found");
    if (journal && journal.pendingPermission) {
      pendingReplay = journal.pendingPermission;
    }
    log("info", {
      msg: "resume-session",
      acpSessionId: params.sessionId,
      hasPending: Boolean(pendingReplay),
    });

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

  async setSessionConfigOption() {
    return { configOptions: [] };
  }

  async authenticate() {
    return {};
  }

  async cancel() {
    /* no-op ack */
  }

  async flood(sessionId) {
    for (let index = 0; index < FLOOD_FRAMES; index += 1) {
      await this.connection.sessionUpdate({
        sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "f".repeat(FLOOD_BYTES) },
        },
      });
    }
  }

  async prompt(params) {
    const text = extractText(params.prompt);
    const session = this.sessions.get(params.sessionId);
    let completionText = readJournal(params.sessionId)?.completionText;
    let permissionSelected = HOLD_AFTER_PERMISSION && session?.resumed === true;

    if (session) session.prompts += 1;
    if (session?.resumed && process.argv.includes("--gate-chat-edit")) {
      writeFileSync(join(session.cwd, "README.md"), "gate chat edit\n");
      writeFileSync(join(session.cwd, "gate-chat.tmp"), "new file\n");
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: "Reviewer reply" },
        },
      });
      return { stopReason: STOP_REASON };
    }
    if (REMEMBER) {
      const journal = readJournal(params.sessionId) ?? {};

      if (session?.resumed && journal.rememberedText) {
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `recall: ${journal.rememberedText}`,
            },
          },
        });

        return { stopReason: STOP_REASON };
      }
      writeJournal(params.sessionId, {
        ...journal,
        acpSessionId: params.sessionId,
        rememberedText: text,
      });
    }
    if (FLOOD_FRAMES > 0 && !session?.resumed && text.includes(FLOOD_PROMPT)) {
      if (PERMISSION_THEN_FLOOD) {
        const pending = this.connection.requestPermission({
          sessionId: params.sessionId,
          toolCall: {
            toolCallId: "tc-flood",
            title: "Mock tool",
            kind: "execute",
          },
          options: [
            { optionId: "allow", kind: "allow_always", name: "Allow" },
            { optionId: "deny", kind: "reject_once", name: "Deny" },
          ],
        });

        await this.flood(params.sessionId);
        await pending;
      } else {
        await this.flood(params.sessionId);
      }
      if (HOLD_AFTER_FLOOD) await new Promise(() => {});

      return { stopReason: STOP_REASON };
    }

    await this.connection.sessionUpdate({
      sessionId: params.sessionId,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: `echo: ${text}` },
      },
    });

    // A journal-controlled replay can keep the answered continuation in flight.
    const holdSelectedReplay = pendingReplay?.holdAfterSelected === true;
    if (pendingReplay) {
      const toolCall = pendingReplay.toolCall;
      const options = pendingReplay.options;
      const nextPermission = pendingReplay.nextPermission;
      // Clear in-memory marker BEFORE the await so a second prompt
      // doesn't double-replay if the first cancels again.
      pendingReplay = null;
      log("info", {
        msg: "replaying-permission",
        acpSessionId: params.sessionId,
        toolCallId: toolCall?.toolCallId,
      });
      const result = await this.connection.requestPermission({
        sessionId: params.sessionId,
        toolCall,
        options,
      });
      const outcome = result?.outcome;

      permissionSelected = outcome?.outcome === "selected";

      if (outcome?.outcome === "selected") {
        writeJournal(params.sessionId, {
          acpSessionId: params.sessionId,
          permissionSelected: true,
        });
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `replayed permission outcome: selected ${outcome.optionId}`,
            },
          },
        });
        // A test may chain a distinct permission in this exact session journal.
        // It must remain unanswered until the new HITL receives its own choice.
        if (nextPermission) {
          writeJournal(params.sessionId, {
            acpSessionId: params.sessionId,
            pendingPermission: nextPermission,
          });
          const nextResult = await this.connection.requestPermission({
            sessionId: params.sessionId,
            ...nextPermission,
          });

          permissionSelected = nextResult?.outcome?.outcome === "selected";
          if (permissionSelected)
            writeJournal(params.sessionId, {
              acpSessionId: params.sessionId,
              permissionSelected: true,
            });
          await this.connection.sessionUpdate({
            sessionId: params.sessionId,
            update: {
              sessionUpdate: "agent_message_chunk",
              content: {
                type: "text",
                text: `second permission outcome: ${nextResult?.outcome?.outcome}`,
              },
            },
          });
        }
      } else {
        writeJournal(params.sessionId, {
          acpSessionId: params.sessionId,
          pendingPermission: {
            toolCall,
            options,
            ...(nextPermission ? { nextPermission } : {}),
          },
        });
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: "replayed permission outcome: cancelled",
            },
          },
        });
      }
    } else if (
      REQUEST_PERMISSION &&
      (!(HOLD_AFTER_PERMISSION && session?.resumed) ||
        readJournal(params.sessionId)?.requestFreshPermission)
    ) {
      const toolCall = {
        toolCallId: "tc-1",
        title: "Mock tool",
        kind: "execute",
      };
      const options = [
        { optionId: "allow", kind: "allow_always", name: "Allow" },
        { optionId: "deny", kind: "reject_once", name: "Deny" },
      ];

      // Persist BEFORE the await so a checkpoint-cancel arriving while
      // we're awaiting still leaves a recoverable replay marker. This
      // models claude-agent-acp's session JSONL append-on-emit.
      writeJournal(params.sessionId, {
        acpSessionId: params.sessionId,
        pendingPermission: { toolCall, options },
      });

      if (PERMISSION_MALFORMED) {
        process.stdout.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 9001,
            method: "session/request_permission",
            params: { notASessionId: true },
          })}\n`,
        );

        return new Promise(() => {});
      }

      const result = await this.connection.requestPermission({
        sessionId: params.sessionId,
        toolCall,
        options,
      });
      const outcome = result?.outcome;

      permissionSelected = outcome?.outcome === "selected";

      if (outcome?.outcome === "selected") {
        writeJournal(params.sessionId, {
          acpSessionId: params.sessionId,
          permissionSelected: true,
        });
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: {
              type: "text",
              text: `permission outcome: selected ${outcome.optionId}`,
            },
          },
        });
      } else {
        // Cancelled-with-reason: keep the pendingPermission marker so a
        // future --resume process replays it. This is the M8 contract
        // the spike locks.
        await this.connection.sessionUpdate({
          sessionId: params.sessionId,
          update: {
            sessionUpdate: "agent_message_chunk",
            content: { type: "text", text: "permission outcome: cancelled" },
          },
        });

        return { stopReason: INITIAL_PERMISSION_CANCEL_STOP_REASON };
      }
    }

    if (
      permissionSelected &&
      ((HOLD_AFTER_PERMISSION && !session?.resumed) || holdSelectedReplay)
    ) {
      await new Promise((resolve) => {
        finishHeldPrompt = resolve;
        writeJournal(params.sessionId, {
          ...readJournal(params.sessionId),
          acpSessionId: params.sessionId,
          permissionSelected: true,
          heldAfterPermission: true,
        });
      });
      finishHeldPrompt = null;
      completionText = readJournal(params.sessionId)?.completionText;
    }

    if (permissionSelected && typeof completionText === "string") {
      await this.connection.sessionUpdate({
        sessionId: params.sessionId,
        update: {
          sessionUpdate: "agent_message_chunk",
          content: { type: "text", text: completionText },
        },
      });
    }

    if (permissionSelected && FAIL_AFTER_PERMISSION) {
      throw new acp.RequestError(-32001, FAIL_AFTER_PERMISSION);
    }

    return { stopReason: STOP_REASON };
  }
}

const stream = acp.ndJsonStream(
  Writable.toWeb(process.stdout),
  Readable.toWeb(process.stdin),
);

serveAgent(
  (connToAgent) => new MockAgent(connToAgent),
  stream,
);

process.on("SIGTERM", () => {
  if (!COMPLETE_ON_CHECKPOINT || !finishHeldPrompt) process.exit(0);
  finishHeldPrompt();
  setTimeout(() => process.exit(0), 100);
});
process.on("SIGINT", () => process.exit(0));

setInterval(() => {}, 1 << 30);
