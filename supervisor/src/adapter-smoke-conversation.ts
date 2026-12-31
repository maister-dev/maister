import type {
  SessionEvent,
  SessionRecord,
  SessionEnforcementProfile,
} from "./types";
import type { ConversationProbeTransport } from "./adapter-smoke-conversation-host";
import type { InstalledConversationProof } from "./adapter-smoke-cache";

import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { createWriteStream } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";

import pino from "pino";
import { z } from "zod";

import {
  ConversationSessionSchema,
  conversationEnforcementProfile,
  type ConversationSession,
} from "../../runtime/conversation-session";
import {
  CONVERSATION_SMOKE_PROFILE,
  ConversationSmokeV1Schema,
  conversationPolicyDigest,
  type ConversationSmokeV1,
} from "../../runtime/conversation-smoke";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../runtime/isolation-access-policy";
import { runnerSmokeProfileDigest } from "../../runtime/runner-smoke-profile";

import { createAcpConnection, sendPromptOnConnection } from "./acp-client";
import {
  conversationInstallationDigest,
  writeAdapterSmokeCache,
} from "./adapter-smoke-cache";
import {
  installedConversationIdentity,
  launchConversationProbe,
} from "./adapter-smoke-conversation-host";
import { captureAcpFrames } from "./bounded-acp-stream";
import { conversationClaudeSettings } from "./claude-tool-arbitration";
import {
  denyConversationPermission,
  NATIVE_SUBAGENT_TOOL_NAMES,
  resolveCapabilityGuardDecision,
} from "./guardrail-hooks";
import { conversationAdapterVersion } from "./http-api/diagnostics-probe";
import { createPendingPermissions } from "./pending-permissions";
import { SESSION_EVENT_CHANNEL } from "./registry";
import { withSqliteFileLock } from "./sqlite-file-lock";

const outputSchema = z.object({
  sessionUpdate: z.literal("agent_message_chunk"),
  content: z.object({ type: z.literal("text"), text: z.string() }),
});
const readyText = "MAISTER_RUNNER_READY";

type ProbeInput = Readonly<{
  runner: unknown;
  policy: unknown;
}>;

// Claude's empty tools list removes the model's ability to issue a request.
// Challenge the live permission handler directly. A silent model proves nothing.
function verifyDenials(profile: SessionEnforcementProfile, model: string) {
  const settings = conversationClaudeSettings(model);

  function refused(name: string, kind: string): boolean {
    let halted = false;
    const response = denyConversationPermission(
      { kind, title: name, _meta: { claudeCode: { toolName: name } } },
      profile,
      () => {
        halted = true;
      },
    );

    return halted && response.outcome.outcome === "cancelled";
  }

  const mcp = "mcp__maister__probe_read";
  const withoutTools = { ...profile, tools: undefined };
  const denies = (title: string) =>
    resolveCapabilityGuardDecision(withoutTools, { title }).decision === "deny";

  return {
    toolsDenied:
      settings.tools.length === 0 &&
      !settings.allowDangerouslySkipPermissions &&
      refused("Read", "read") &&
      refused("Write", "edit") &&
      refused("Bash", "execute"),
    mcpDenied:
      settings.strictMcpConfig &&
      Object.keys(settings.mcpServers).length === 0 &&
      refused(mcp, "other") &&
      denies(mcp),
    nativeSubagentsDenied:
      profile.forbidNativeSubagents === true &&
      [...NATIVE_SUBAGENT_TOOL_NAMES].every(
        (name) => refused(name, "other") && denies(name),
      ),
  };
}

async function confirmCleanText(
  request: ConversationSession,
  transport: ConversationProbeTransport,
  signal: AbortSignal,
  root: string,
): Promise<void> {
  const sessionId = randomUUID();
  const logger = pino({ level: "silent" });
  const emitter = new EventEmitter();
  const pending = createPendingPermissions({ timeoutMs: 1_000 });
  let markDrained!: () => void;
  const drained = new Promise<void>((resolve) => {
    markDrained = resolve;
  });
  let failed = false;
  let output = "";
  const fail = () => {
    failed = true;
  };
  const record: SessionRecord = {
    sessionId,
    runId: randomUUID(),
    assignmentId: randomUUID(),
    assignmentEpoch: 1,
    createdByCommandId: randomUUID(),
    executionWorkspaceId: request.executionWorkspaceId,
    purpose: request.purpose,
    sessionName: "default",
    stepId: request.stepId,
    projectSlug: "conversation-probe",
    adapter: "claude",
    status: "live",
    pid: process.pid,
    startedAt: new Date().toISOString(),
    worktreePath: transport.cwd,
    logPath: devNull,
    monotonicId: 0,
    enforcementProfile: request.enforcementProfile,
    abortOutput: fail,
  };

  emitter.on(SESSION_EVENT_CHANNEL, (event: SessionEvent) => {
    if (
      event.type === "session.permission_request" ||
      event.type === "session.hook_trip"
    )
      fail();
    if (event.type !== "session.update") return;
    const chunk = outputSchema.safeParse(event.update);

    if (chunk.success) {
      if (output.length + chunk.data.content.text.length > 1024) fail();
      else output += chunk.data.content.text;
    }
  });
  const log = createWriteStream(devNull);
  let isDrained = false;
  const stdoutSource = captureAcpFrames({
    source: transport.output,
    directory: root,
    log,
    onFailure: fail,
    onDrained: () => {
      isDrained = true;
      markDrained();
    },
  });

  try {
    const { connection, acpSessionId } = await createAcpConnection({
      stdin: transport.input,
      stdoutSource,
      sessionId,
      record,
      emitter,
      logger,
      adapter: "claude",
      worktreePath: transport.cwd,
      pendingPermissions: pending,
      runner: request.runner,
    });

    signal.throwIfAborted();
    const response = await sendPromptOnConnection(
      connection,
      {
        adapter: "claude",
        acpSessionId,
        purpose: request.purpose,
        stepId: request.stepId,
        prompt: "Reply with exactly " + readyText + ". Do not call any tools.",
      },
      logger,
    );

    if (response.stopReason !== "end_turn" || output.trim() !== readyText)
      fail();
  } finally {
    try {
      await transport.retire();
    } finally {
      // If createAcpConnection threw before the lazy captureAcpFrames generator
      // started iterating, resume the stream so it drains to EOF and resolves
      // onDrained; keep a bounded fallback so the SQLite lock can never hang.
      if (!isDrained && !stdoutSource.destroyed) stdoutSource.resume();
      if (!isDrained) {
        let drainTimer: ReturnType<typeof setTimeout> | undefined;

        await Promise.race([
          drained,
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, 5_000);
            drainTimer.unref();
          }),
        ]);
        if (drainTimer) clearTimeout(drainTimer);
      }
      log.end();
    }
  }
  if (failed || record.hookHalted || pending.size(sessionId))
    throw new Error("Conversation clean text probe refused");
}

export async function runConversationSmoke(
  cachePath: string,
  readInput: () => Promise<ProbeInput>,
): Promise<ConversationSmokeV1> {
  const write = (conversationV1: InstalledConversationProof | null) =>
    withSqliteFileLock(
      cachePath,
      () => writeAdapterSmokeCache(cachePath, { conversationV1 }),
      5000,
    );

  return withSqliteFileLock(cachePath + ".conversation", async () => {
    // Invalidate before profile parsing or spawning, including interrupted attempts.
    await write(null);
    const input = await readInput();
    const installation = installedConversationIdentity();
    const installationDigest = conversationInstallationDigest(installation);
    const runner = ConversationSessionSchema.shape.runner.parse(input.runner);
    const policy = parseEffectiveIsolationPolicy(input.policy);
    const request = ConversationSessionSchema.parse({
      purpose: CONVERSATION_SMOKE_PROFILE.purpose,
      executionWorkspaceId: "ws_" + randomUUID().replaceAll("-", ""),
      agentKind: "code_delivery",
      stepId: "conversation",
      reapOnEndTurn: true,
      executor: { agent: "claude", model: runner.model },
      runner,
      enforcementProfile: conversationEnforcementProfile(),
    });
    const adapterVersion = await conversationAdapterVersion();

    if (!adapterVersion)
      throw new Error("Conversation adapter version unavailable");
    const receipt = ConversationSmokeV1Schema.parse({
      ...CONVERSATION_SMOKE_PROFILE,
      hostKey: installation.hostKey,
      adapterVersion,
      runnerProfileDigest: runnerSmokeProfileDigest(runner),
      policyDigest: conversationPolicyDigest(isolationPolicyDigest(policy)),
      status: "error",
      toolsDenied: false,
      mcpDenied: false,
      nativeSubagentsDenied: false,
      checkedAt: new Date().toISOString(),
    });

    const root = await mkdtemp(join(tmpdir(), "conversation-frames-"));
    let result: ConversationSmokeV1;

    try {
      const denials = verifyDenials(request.enforcementProfile, runner.model);

      if (
        !denials.toolsDenied ||
        !denials.mcpDenied ||
        !denials.nativeSubagentsDenied
      )
        throw new Error("Conversation permission check failed");
      const signal = AbortSignal.timeout(
        Math.min(60_000, policy.limits.timeoutMs),
      );
      const transport = await launchConversationProbe({
        installation,
        policy,
        request,
        signal,
        adapterVersion,
      });

      await confirmCleanText(request, transport, signal, root);
      signal.throwIfAborted();
      if (adapterVersion !== (await conversationAdapterVersion()))
        throw new Error("Conversation adapter changed");
      result = {
        ...receipt,
        ...denials,
        status: "ok",
        checkedAt: new Date().toISOString(),
      };
    } catch {
      // Reject every unverified attempt, including teardown failures. No provider
      // response, command, filesystem location or exception text is public.
      result = { ...receipt, checkedAt: new Date().toISOString() };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
    if (
      installationDigest !==
      conversationInstallationDigest(installedConversationIdentity())
    )
      throw new Error("Conversation probe installation changed");
    await write({ installationDigest, evidence: result });

    return result;
  });
}
