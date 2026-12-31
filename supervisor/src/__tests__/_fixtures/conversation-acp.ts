import type { SessionEvent, SessionRecord, SupervisorError } from "../../types";

import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import pino from "pino";

import { conversationEnforcementProfile } from "../../../../runtime/conversation-session";
import { createAcpConnection, sendPromptOnConnection } from "../../acp-client";
import { captureAcpFrames } from "../../bounded-acp-stream";
import { createPendingPermissions } from "../../pending-permissions";
import { SESSION_EVENT_CHANNEL } from "../../registry";

import { deferred } from "./host-egress";

/** Exercise the real ACP handshake and interceptor separately from OS qualification. */
export async function exerciseConversationAcp(scenario: string) {
  return exerciseScript(
    "mock-acp-guardrail.mjs",
    ["--scenario", scenario],
    "test",
  );
}

export async function exerciseConversationAnswer(prompt: string) {
  return exerciseScript("mock-acp-lifecycle.mjs", [], prompt);
}

async function exerciseScript(fixture: string, args: string[], prompt: string) {
  const root = await mkdtemp(join(tmpdir(), "conversation-acp-"));
  const logs: string[] = [];
  const logger = pino({ level: "debug" }, { write: (line) => logs.push(line) });
  const script = fileURLToPath(
    new URL("../../../test/fixtures/" + fixture, import.meta.url),
  );
  const child = spawn(process.execPath, [script, ...args], {
    cwd: root,
    stdio: ["pipe", "pipe", "ignore"],
  });
  const exited = once(child, "exit");
  const failures: SupervisorError[] = [];
  const aborts: SupervisorError[] = [];
  const events: SessionEvent[] = [];
  const emitter = new EventEmitter();
  const permissions = createPendingPermissions({ timeoutMs: 1_000 });
  const drained = deferred<void>();
  const sessionId = randomUUID();
  const record: SessionRecord = {
    sessionId,
    adapter: "claude",
    runId: "run-conversation",
    projectSlug: "test",
    stepId: "step-1",
    sessionName: "default",
    status: "live",
    pid: child.pid!,
    startedAt: new Date().toISOString(),
    worktreePath: root,
    logPath: join(root, "stdout.log"),
    executionWorkspaceId: "ws_5f3a8a2b7e344f6d9d2c1d4e5f6a7b8c",
    assignmentId: randomUUID(),
    assignmentEpoch: 1,
    createdByCommandId: randomUUID(),
    monotonicId: 0,
    purpose: "project_agent_conversation",
    enforcementProfile: conversationEnforcementProfile(),
    abortOutput: (error) => aborts.push(error),
  };

  emitter.on(SESSION_EVENT_CHANNEL, (event: SessionEvent) =>
    events.push(event),
  );
  const stdoutSource = captureAcpFrames({
    source: child.stdout,
    directory: root,
    log: createWriteStream(record.logPath),
    onFailure: (error) => failures.push(error),
    onDrained: drained.resolve,
  });

  try {
    const { connection, acpSessionId } = await createAcpConnection({
      stdin: child.stdin,
      stdoutSource,
      sessionId,
      record,
      emitter,
      logger,
      adapter: "claude",
      worktreePath: root,
      pendingPermissions: permissions,
      runner: {
        version: 1,
        runnerId: "claude",
        adapter: "claude",
        capabilityAgent: "claude",
        provider: { kind: "anthropic" },
        permissionPolicy: "default",
        model: "default",
      },
    });

    await sendPromptOnConnection(
      connection,
      {
        adapter: "claude",
        acpSessionId,
        purpose: record.purpose,
        stepId: record.stepId,
        prompt,
      },
      logger,
    );

    return {
      events,
      aborts,
      pending: permissions.size(sessionId),
      logs: logs.join(""),
      sessionId,
      acpSessionId,
      root,
    };
  } finally {
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exited;
    await drained.promise;
    await rm(root, { recursive: true, force: true });
    if (failures.length)
      throw new AggregateError(failures, "ACP fixture failed");
  }
}
