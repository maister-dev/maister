import type { EventEmitter } from "node:events";
import type {
  Readable as NodeReadable,
  Writable as NodeWritable,
} from "node:stream";
import type { Logger } from "pino";
import type { AcpContextFailureReason } from "../../runtime/acp-context-failure";
import type { WorkspaceClaudeSubagent } from "../../runtime/workspace-flow-persona";

import { randomUUID } from "node:crypto";

import * as acp from "@agentclientprotocol/sdk/unstable";

import { ConversationSessionSchema } from "../../runtime/conversation-session";
import { isNativeKnowledgeReadTool } from "../../runtime/knowledge-tool-effects";

import { connectAcpClient, type AcpConnection } from "./acp-connection";
import { readSessionModels, type SessionModelView } from "./session-models";
import {
  type addressedClaudeSettings,
  claudeModelOptions,
  claudeModeToPin,
  claudeToolArbitrationOptions,
  conversationClaudeSettings,
  reportedSessionMode,
} from "./claude-tool-arbitration";
import {
  boundedAcpStream,
  isOrdinaryTextNotification,
  type BoundedAcpClient,
} from "./bounded-acp-stream";
import {
  clientCapabilitiesForAdapter,
  conversationClientCapabilities,
  getAdapterRuntime,
  resolveResumeAction,
} from "./adapter-registry";
import { resolveContextMountDecision } from "./context-mounts";
import {
  conversationToolExecuted,
  denyConversationPermission,
  extractToolIdentity,
  HOOK_RULE_META,
  repetitionTick,
  resolveCapabilityGuardDecision,
  resolvePathGuardDecision,
  toolCallSignature,
  WRITE_KINDS,
} from "./guardrail-hooks";
import {
  accountProgress,
  initialProgressState,
  progressDiagnostics,
} from "./guardrail-progress";
import { resolveMcpEnvVariables, resolveMcpHeaders } from "./mcp-values";
import { modelCatalogCache } from "./model-catalog/cache";
import { conversationLogger, isPrivateConversation } from "./private-log-fields";
import { harvestSessionModels } from "./model-catalog/harvest";
import {
  pendingPermissions as defaultPendingPermissions,
  type AcpPermissionOutcome,
  type PendingPermissionRegistry,
} from "./pending-permissions";
import { extractCost } from "./cost";
import { SESSION_EVENT_CHANNEL } from "./registry";
import {
  isSupervisorError,
  SupervisorError,
  type ExecutorAgent,
  type HookDisposition,
  type HookRule,
  type NoProgressDiagnostics,
  type McpServerInput,
  type PermissionOptionDescriptor,
  type RunnerLaunch,
  type SessionCapabilities,
  type SessionEvent,
  type SessionRecord,
  type SessionTextFrameEvents,
  type SteerAdapterOutcome,
} from "./types";

export type CreateAcpConnectionArgs = {
  stdin: NodeWritable;
  /** Object-mode captureAcpFrames output: one complete ACP frame per value. */
  stdoutSource: NodeReadable;
  sessionId: string;
  worktreePath: string;
  record: SessionRecord;
  emitter: EventEmitter;
  publishTextFrame?: (events: SessionTextFrameEvents) => void;
  publishTextFrames?: (frames: readonly SessionTextFrameEvents[]) => void;
  logger: Logger;
  adapter: ExecutorAgent;
  /** Effective declared model, also supplied for executor-only legacy requests. */
  model?: string;
  claudeSettings?: ReturnType<typeof addressedClaudeSettings>;
  claudeSubagent?: WorkspaceClaudeSubagent;
  pendingPermissions?: PendingPermissionRegistry;
  mcpServers?: McpServerInput[];
  // When set, resume the prior ACP session via the `session/resume` call
  // (restores context, no history replay) instead of creating a `session/new`.
  resumeSessionId?: string;
  // The launched runner. Threaded for the ADR-076 passive harvest (the model
  // state on the session/new + session/resume response is fed into the shared
  // model-catalog cache) and reused by the model-application path (Phase 3).
  runner?: RunnerLaunch;
};

export type CreateAcpConnectionResult = {
  connection: AcpConnection;
  acpSessionId: string;
  capabilities: SessionCapabilities;
};

// ADR-182: the host records the advertisement and interprets nothing else in
// `_meta`; no adapter id is consulted.
export function readSessionCapabilities(initResp: {
  _meta?: unknown;
}): SessionCapabilities {
  const meta = initResp._meta as
    { steering?: { supported?: unknown } | null } | null | undefined;

  return { steering: { supported: meta?.steering?.supported === true } };
}

type ToolCallLike = {
  toolCallId?: string;
  title?: string;
  kind?: string;
  // ADR-108 (M40): the standardized ACP write-path field — path_guard reads
  // locations[0].path; absent for kind-only-fallback adapters.
  locations?: Array<{ path?: string; line?: number }>;
};

// M30 (ADR-078 L2): decide whether a permission request raised during a
// read-only gate-chat turn is auto-rejected. Returns the reject option to
// deliver, or null to pass the request through to the normal HITL flow.
// Best-effort by design: no reject option / unknown kind / non-read-only
// turn → null (L3 guards). Exported for the supervisor test suite.
export function resolveReadOnlyAutoReject(
  readOnlyTurn: boolean | undefined,
  toolCall: ToolCallLike,
  options: ReadonlyArray<PermissionOptionDescriptor>,
): PermissionOptionDescriptor | null {
  if (readOnlyTurn !== true) return null;
  // The mutating-kind set is the ADR-108 WRITE_KINDS SSOT (`execute`/bash passes:
  // read-only commands must work; the web-side L3 sensor backstops what slips).
  if (!toolCall.kind || !WRITE_KINDS.has(toolCall.kind)) {
    return null;
  }

  return (
    options.find((o) => o.kind === "reject_once") ??
    options.find((o) => (o.kind ?? "").startsWith("reject")) ??
    null
  );
}

// M34 (ADR-090 L1): read-safe ACP toolCall kinds auto-approved on a
// read-only SESSION. Everything outside this allow-list — including
// `execute` (bash can mutate) and unknown kinds — is denied: the session is
// headless, so every request MUST be decided inline (there is no HITL inbox
// to fall through to).
const READ_ONLY_SESSION_ALLOWED_KINDS = new Set([
  "read",
  "search",
  "fetch",
  "think",
]);

export type ReadOnlySessionDecision =
  | { decision: "allow"; option: PermissionOptionDescriptor }
  | { decision: "deny"; option: PermissionOptionDescriptor | null }
  | null;

// Total arbitration for read-only sessions: allow read-safe kinds, deny the
// rest. A null return means the session is not read-only (normal HITL flow).
// A deny with a null option is answered with the `cancelled` outcome.
// Exported for the supervisor test suite.
export function resolveReadOnlySessionDecision(
  readOnlySession: boolean | undefined,
  toolCall: ToolCallLike,
  options: ReadonlyArray<PermissionOptionDescriptor>,
): ReadOnlySessionDecision {
  if (readOnlySession !== true) return null;

  const allow =
    toolCall.kind !== undefined &&
    READ_ONLY_SESSION_ALLOWED_KINDS.has(toolCall.kind);

  if (allow) {
    const option =
      options.find((o) => o.kind === "allow_once") ??
      options.find((o) => (o.kind ?? "").startsWith("allow")) ??
      null;

    // No allow-shaped option → fail closed.
    if (option) return { decision: "allow", option };
  }

  return {
    decision: "deny",
    option:
      options.find((o) => o.kind === "reject_once") ??
      options.find((o) => (o.kind ?? "").startsWith("reject")) ??
      null,
  };
}

// B1 (execution-policy permissions=auto_approve): pick the allow/proceed option
// for inline auto-approval (L3, below the read-only layers). Mirrors the L1
// allow-kind match; never selects a reject* option. Null when no allow-shaped
// option exists — the caller then falls through to HITL rather than
// blind-approve or cancel. Exported for the supervisor test suite.
export function resolveAutoApproveOption(
  options: ReadonlyArray<PermissionOptionDescriptor>,
): PermissionOptionDescriptor | null {
  return (
    options.find((o) => o.kind === "allow_once") ??
    options.find((o) => (o.kind ?? "").startsWith("allow")) ??
    null
  );
}

type AcpMethod = "initialize" | "newSession" | "resumeSession" | "setSessionConfigOption" | "prompt";

const ACP_HANDSHAKE_TIMEOUT_ENV = "MAISTER_ACP_HANDSHAKE_TIMEOUT_MS";

export const DEFAULT_ACP_HANDSHAKE_TIMEOUT_MS = 30_000;
const MAX_ACP_HANDSHAKE_TIMEOUT_MS = 2_147_483_647;

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

export function resolveAcpHandshakeTimeoutMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[ACP_HANDSHAKE_TIMEOUT_ENV];

  if (raw === undefined || raw.trim() === "") {
    return DEFAULT_ACP_HANDSHAKE_TIMEOUT_MS;
  }

  const parsed = Number.parseInt(raw, 10);

  if (
    !Number.isFinite(parsed) ||
    parsed <= 0 ||
    parsed > MAX_ACP_HANDSHAKE_TIMEOUT_MS ||
    String(parsed) !== raw.trim()
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      `${ACP_HANDSHAKE_TIMEOUT_ENV} must be a positive integer number of milliseconds (<= ${MAX_ACP_HANDSHAKE_TIMEOUT_MS})`,
    );
  }

  return parsed;
}

function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  message: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`${message} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    timer.unref();
  });

  return Promise.race([promise, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function contextLimitReason(
  adapter: ExecutorAgent,
  error: unknown,
): AcpContextFailureReason | undefined {
  if (!(error instanceof acp.RequestError) || error.code !== -32603)
    return undefined;
  const data = error.data;
  const kind =
    data && typeof data === "object" && "errorKind" in data
      ? data.errorKind
      : undefined;

  if (
    adapter === "codex" &&
    data &&
    typeof data === "object" &&
    "codexErrorInfo" in data &&
    data.codexErrorInfo === "contextWindowExceeded"
  )
    return "context_exhausted";
  if (adapter !== "claude") return undefined;
  if (kind === "max_output_tokens") return "max_output_tokens";

  // Claude ACP 0.95 shares invalid_request across unrelated provider errors.
  if (
    (kind === "invalid_request" || kind === undefined) &&
    error.message.trim() === "Internal error: Prompt is too long"
  )
    return "context_exhausted";

  return undefined;
}

export function classifyAcpMethodError(args: {
  adapter: ExecutorAgent;
  method: AcpMethod;
  err: unknown;
  sessionId?: string;
}): SupervisorError {
  if (isSupervisorError(args.err)) return args.err;

  const reason =
    args.method === "prompt"
      ? contextLimitReason(args.adapter, args.err)
      : undefined;

  if (reason) {
    const message =
      reason === "context_exhausted"
        ? "Agent context window exhausted"
        : "Agent reached its output token limit";

    return new SupervisorError("ACP_PROTOCOL", message, {
      details: { reason },
    });
  }

  const rawMessage = errorText(args.err);
  const lower = rawMessage.toLowerCase();
  const context = `adapter=${args.adapter}, method=${args.method}${
    args.sessionId ? `, sessionId=${args.sessionId}` : ""
  }`;

  if (lower.includes("timed out") || lower.includes("timeout")) {
    return new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      `ACP ${args.method} timed out while opening adapter session (${context}): ${rawMessage}`,
    );
  }

  if (
    lower.includes("auth") ||
    lower.includes("credential") ||
    lower.includes("login") ||
    lower.includes("api key") ||
    lower.includes("permission denied")
  ) {
    return new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      `ACP ${args.method} failed because adapter authentication is unavailable (${context}): ${rawMessage}`,
    );
  }

  if (
    args.method === "resumeSession" &&
    (lower.includes("unsupported") ||
      lower.includes("not implemented") ||
      lower.includes("method not found") ||
      lower.includes("not found"))
  ) {
    return new SupervisorError(
      "CHECKPOINT",
      `ACP resume is unsupported (${context}): ${rawMessage}`,
    );
  }

  return new SupervisorError(
    "ACP_PROTOCOL",
    `ACP ${args.method} failed (${context}): ${rawMessage}`,
    { cause: args.err },
  );
}

async function callAcpMethod<T>(args: {
  adapter: ExecutorAgent;
  method: AcpMethod;
  sessionId?: string;
  logger: Logger;
  timeoutMs?: number;
  run: () => Promise<T>;
}): Promise<T> {
  try {
    const promise = args.run();

    return await (args.timeoutMs
      ? withTimeout(
          promise,
          args.timeoutMs,
          `ACP ${args.method} (${args.adapter})`,
        )
      : promise);
  } catch (err) {
    const classified = classifyAcpMethodError({
      adapter: args.adapter,
      method: args.method,
      err,
      sessionId: args.sessionId,
    });

    if (
      classified.code === "CHECKPOINT" &&
      classified.details?.reason === "session_checkpointed"
    ) {
      args.logger.info(
        {
          adapter: args.adapter,
          method: args.method,
          sessionId: args.sessionId,
          stopReason: classified.details.stopReason,
        },
        "[FIX] ACP prompt checkpointed",
      );
      throw classified;
    }

    args.logger.warn(
      {
        adapter: args.adapter,
        method: args.method,
        sessionId: args.sessionId,
        code: classified.code,
        err: classified.message,
      },
      "acp method failed",
    );

    throw classified;
  }
}

export async function createAcpConnection(
  args: CreateAcpConnectionArgs,
): Promise<CreateAcpConnectionResult> {
  const {
    stdin,
    stdoutSource,
    sessionId,
    worktreePath,
    record,
    emitter,
  } = args;
  const logger = conversationLogger(args.logger, record.purpose);
  const pendingPermissions =
    args.pendingPermissions ?? defaultPendingPermissions;
  const handshakeTimeoutMs = resolveAcpHandshakeTimeoutMs();
  const conversation = isPrivateConversation(record.purpose);
  const conversationProfile = conversation
    ? record.enforcementProfile
    : undefined;

  if (
    conversation &&
    (args.adapter !== "claude" ||
      !ConversationSessionSchema.shape.runner.safeParse(args.runner).success ||
      !ConversationSessionSchema.shape.enforcementProfile.safeParse(
        conversationProfile,
      ).success ||
      args.resumeSessionId !== undefined ||
      args.claudeSubagent !== undefined ||
      args.mcpServers?.length ||
      record.autoApprovePermissions ||
      record.contextMounts?.length)
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      "Invalid isolated conversation adapter",
      {
        details: { reason: "isolation_unavailable" },
      },
    );
  }

  // ADR-108 (M40): emit a session.hook_trip stamped with the rule's frozen
  // lifecycle/disposition. The web tier escalates on `halt`; `deny` is
  // record-only there. `toolCall` is the pre_tool_call call (null for no_progress).
  // ADR-130: `capability_guard` is dual-disposition (per-call `deny`, Nth-deny
  // `halt`), so the caller may override the frozen `HOOK_RULE_META` disposition.
  const emitHookTrip = (
    rule: HookRule,
    toolCall: unknown,
    dispositionOverride?: HookDisposition,
    diagnostics?: NoProgressDiagnostics,
  ): void => {
    record.monotonicId += 1;
    const meta = HOOK_RULE_META[rule];
    const event: SessionEvent = {
      type: "session.hook_trip",
      sessionId,
      monotonicId: record.monotonicId,
      rule,
      lifecycle: meta.lifecycle,
      disposition: dispositionOverride ?? meta.disposition,
      toolCall,
      ...(diagnostics ? { diagnostics } : {}),
    };

    emitter.emit(SESSION_EVENT_CHANNEL, event);
  };

  const haltConversation = (
    message = "Conversation tool permission refused",
  ): void => {
    if (record.hookHalted) return;
    record.hookHalted = true;
    emitHookTrip("capability_guard", null, "halt");
    record.abortOutput?.(
      new SupervisorError("ACP_PROTOCOL", message, {
        details: {
          reason: "required_output_incomplete",
          outputFailure: "producer_update_invalid",
        },
      }),
    );
    logger.warn(
      { purpose: record.purpose, rule: "capability_guard" },
      "Conversation tool refused",
    );
  };

  record.noProgressState = initialProgressState();
  const observeProgress = (update: unknown): void => {
    const config = record.hooksConfig?.noProgress;

    if (
      !config ||
      record.hookHalted ||
      record.cancelRequested ||
      record.intentionalStopRequested
    )
      return;
    const progressState = record.noProgressState ?? initialProgressState();
    const tick = accountProgress(progressState, update, config.maxTurns);

    if (
      tick.state.ignoredUpdates > progressState.ignoredUpdates &&
      progressState.ignoredUpdates === 0
    ) {
      logger.debug(
        { sessionId, ignoredUpdates: tick.state.ignoredUpdates },
        "[FIX:guardrail] duplicate or unidentifiable tool update ignored",
      );
    }
    record.noProgressState = tick.state;
    record.turnsSinceProgress = tick.state.turnsSinceProgress;
    if (!tick.tripped) return;
    record.hookHalted = true;
    const diagnostics = progressDiagnostics(
      tick.state,
      config.maxTurns,
      record.readOnlySession || record.readOnlyTurn
        ? "read_only"
        : "investigation",
    );

    emitHookTrip("no_progress", null, undefined, diagnostics);
    for (const requestId of pendingPermissions.requestIds(sessionId)) {
      pendingPermissions.cancel(sessionId, requestId, "hook_trip:no_progress");
    }
    logger.info(
      { sessionId, ...diagnostics },
      "[FIX:guardrail] no_progress halt",
    );
  };

  const lineEvent = (
    line: string,
    contextUsageOnly?: true,
  ): Extract<SessionEvent, { type: "session.line" }> => {
    record.monotonicId += 1;
    logger.debug(
      {
        sessionId,
        monotonicId: record.monotonicId,
        bytes: Buffer.byteLength(line),
      },
      "stdout-frame-captured",
    );

    return {
      type: "session.line",
      sessionId,
      monotonicId: record.monotonicId,
      line,
      ...(contextUsageOnly ? { contextUsageOnly } : {}),
    };
  };
  const emitLine = (line: string): void => {
    emitter.emit(SESSION_EVENT_CHANNEL, lineEvent(line));
  };
  const updateEvent = (
    params: acp.SessionNotification,
  ): Extract<SessionEvent, { type: "session.update" }> => {
    record.monotonicId += 1;

    return {
      type: "session.update",
      sessionId,
      monotonicId: record.monotonicId,
      update: params.update,
      ...(args.resumeSessionId &&
      !record.acpSessionId &&
      (params.update.sessionUpdate === "usage_update" ||
        params.update.sessionUpdate === "compaction_update" ||
        params.update.sessionUpdate === "compaction_summary_chunk")
        ? { contextReplay: true as const }
        : {}),
    };
  };

  const clientImpl: BoundedAcpClient = {
    async sessionUpdate(params) {
      const event = updateEvent(params);

      emitter.emit(SESSION_EVENT_CHANNEL, event);
      logger.debug(
        {
          sessionId,
          monotonicId: record.monotonicId,
          updateType:
            (params.update as { sessionUpdate?: string } | null)
              ?.sessionUpdate ?? null,
        },
        "session-update",
      );

      observeProgress(params.update);

      // ADR-130 D5: always-ask sentinel. A WRITE that EXECUTES without ever
      // reaching the always-ask seam (requestPermission) means the adapter stopped
      // honoring always-ask → fail-closed halt. The claude adapter STREAMS the
      // pending `tool_call` BEFORE it calls requestPermission (canUseTool runs
      // after the assistant message completes), so a write's id is announced here
      // first, removed from the pending set when it reaches requestPermission
      // (arbitration), and only halts if it is STILL pending when its execution
      // `tool_call_update` (status completed|failed) arrives. Keying off the
      // pending notification instead would false-halt every legitimate write.
      if (record.enforcementProfile && !record.hookHalted) {
        const u = params.update as {
          sessionUpdate?: string;
          kind?: string;
          status?: string;
          toolCallId?: string;
        } | null;
        const id = typeof u?.toolCallId === "string" ? u.toolCallId : null;

        if (
          u?.sessionUpdate === "tool_call" &&
          typeof u.kind === "string" &&
          WRITE_KINDS.has(u.kind) &&
          id
        ) {
          // Streaming announcement of a write — track until it reaches the seam
          // (requestPermission removes it) or executes (below). WRITE_KINDS-only by
          // design: `execute`/bash is NOT tracked here (it can be read-only, like
          // path_guard) — a mid-session bash bypass is not caught by this sentinel.
          // Bash is covered by the primary path instead: the capabilityEnforcement
          // smoke proves it reaches requestPermission before an adapter is admitted
          // (ADR-130, M3).
          record.capabilityPendingWriteIds?.add(id);
        } else if (
          u?.sessionUpdate === "tool_call_update" &&
          (u.status === "completed" || u.status === "failed") &&
          id &&
          record.capabilityPendingWriteIds?.delete(id)
        ) {
          // A tracked write executed while still un-arbitrated → never reached the
          // seam. Fail-closed halt.
          record.hookHalted = true;
          emitHookTrip("capability_guard", params.update, "halt");

          for (const requestId of pendingPermissions.requestIds(sessionId)) {
            pendingPermissions.cancel(
              sessionId,
              requestId,
              "hook_trip:capability_guard",
            );
          }

          logger.warn(
            { sessionId, toolCallId: id },
            "[guardrail] capability_guard always-ask sentinel halt (write executed without reaching the seam)",
          );
        }
      }
    },

    async requestPermission(params, onPrepared?: () => void) {
      try {
        const tc = (params.toolCall ?? {}) as ToolCallLike;

        if (conversationProfile)
          return denyConversationPermission(
            tc,
            conversationProfile,
            haltConversation,
          );

        const requestId = randomUUID();
        const options: ReadonlyArray<PermissionOptionDescriptor> =
          params.options.map((o) => ({
            optionId: o.optionId,
            kind: o.kind,
            name: o.name,
          }));

        // Read-only sessions arbitrate file and shell access inline. An operational
        // run's registered MAIster MCP instead reaches ordinary governance and HITL;
        // agent kind never grants a tool or approves a permission request.
        const maisterServers =
          args.mcpServers?.filter((server) => server.name === "maister") ?? [];
        const facade =
          maisterServers.length === 1 ? maisterServers[0] : undefined;
        const identity = extractToolIdentity(tc);
        const nativeRead =
          facade?.platformOrigin === "maister_facade" &&
          facade.transport === "stdio" &&
          Boolean(
            facade.env?.MAISTER_PROJECT_TOKEN &&
            facade.env?.MAISTER_API_BASE_URL,
          ) &&
          identity.mcpServer === "maister" &&
          identity.name !== null &&
          isNativeKnowledgeReadTool(
            identity.name.slice("mcp__maister__".length),
          );
        const discovery =
          identity.name === "ToolSearch" && identity.mcpServer === null;
        const readOnlyCall =
          tc.kind === "other" &&
          !tc.locations?.length &&
          (nativeRead || discovery)
            ? { ...tc, kind: "read" }
            : tc;
        const controlPlaneDecision =
          record.agentKind === "operational" &&
          facade?.transport === "stdio" &&
          Boolean(
            facade.env?.MAISTER_PROJECT_TOKEN &&
            facade.env?.MAISTER_API_BASE_URL,
          ) &&
          extractToolIdentity(tc).mcpServer === "maister" &&
          tc.kind !== "execute" &&
          !tc.locations?.length;
        const sessionDecision = controlPlaneDecision
          ? null
          : resolveReadOnlySessionDecision(
              record.readOnlySession,
              readOnlyCall,
              options,
            );

        if (record.hookHalted) return { outcome: { outcome: "cancelled" } };

        if (sessionDecision) {
          if (sessionDecision.decision === "deny") {
            observeProgress({
              ...params.toolCall,
              sessionUpdate: "tool_call_update",
              status: "failed",
            });
          }
          logger.info(
            {
              sessionId,
              toolKind: tc.kind,
              toolName: identity.name,
              nativeFacadeRead: nativeRead,
              toolDiscovery: discovery,
              decision: sessionDecision.decision,
              optionId: sessionDecision.option?.optionId ?? null,
            },
            "[read-only-session] permission decision prepared (L1)",
          );

          if (sessionDecision.decision === "deny" && sessionDecision.option) {
            return {
              outcome: {
                outcome: "selected",
                optionId: sessionDecision.option.optionId,
              },
            };
          }

          if (sessionDecision.decision === "deny")
            return { outcome: { outcome: "cancelled" } };
        }

        // M30 (ADR-078 L2): a mutating tool on a read-only gate-chat turn is
        // auto-rejected BEFORE the SSE emit and the pending-permission
        // registration — no session.permission_request event fires and no web
        // hitl row is created. No-op under permissive runner policies
        // (--dangerously-skip-permissions never calls this) — hence L3.
        const autoReject = resolveReadOnlyAutoReject(
          record.readOnlyTurn,
          readOnlyCall,
          options,
        );

        if (autoReject) {
          observeProgress({
            ...params.toolCall,
            sessionUpdate: "tool_call_update",
            status: "failed",
          });
          logger.info(
            {
              sessionId,
              toolKind: tc.kind,
              optionId: autoReject.optionId,
            },
            "[neutrality] read-only turn — mutating tool auto-rejected (L2)",
          );

          return {
            outcome: { outcome: "selected", optionId: autoReject.optionId },
          };
        }

        // ADR-108 (M40): the universal guardrail interceptor — runs after the
        // read-only layers (L1/L2) and BEFORE B1 auto-approve, so a deny/halt
        // resolves before the tool runs AND cannot be bypassed by auto-approve.
        // (Every `unattended` run is permissions=auto_approve — the exact runs the
        // two-tier default arms guardrails for; placing this after B1 would silently
        // no-op path_guard + repetition on them. See ADR-108 / SDD §5.) No-op when
        // the session carries no hooksConfig (byte-identical to a pre-hook run).
        if (record.hooksConfig) {
          // A prior repetition/no_progress halt fired → cancel every further tool
          // call until the web tier checkpoints (the supervisor never self-kills).
          if (record.hookHalted) {
            return { outcome: { outcome: "cancelled" } };
          }

          // Rule 1 — repetition (halt): N consecutive identical tool-call
          // signatures. Runs BEFORE path_guard so a denied (out-of-lane) write
          // still feeds the breaker — path_guard is deny-and-continue and makes no
          // progress on its own, so a repeated denied write would otherwise loop
          // forever (the original interceptor returned cancelled before this tick).
          if (record.hooksConfig.repetition) {
            const sig = toolCallSignature(params.toolCall);
            const tick = repetitionTick(
              {
                lastToolCallSig: record.lastToolCallSig,
                repeatCount: record.repeatCount ?? 0,
              },
              sig,
              record.hooksConfig.repetition.max,
            );

            record.lastToolCallSig = tick.lastToolCallSig;
            record.repeatCount = tick.repeatCount;

            if (tick.tripped) {
              record.hookHalted = true;
              emitHookTrip("repetition", params.toolCall);
              logger.info(
                {
                  sessionId,
                  toolKind: tc.kind,
                  repeatCount: tick.repeatCount,
                  max: record.hooksConfig.repetition.max,
                },
                "[guardrail] repetition halt",
              );

              return { outcome: { outcome: "cancelled" } };
            }
          }

          // Rule 2 — path_guard (deny-and-continue): a write outside the lane is
          // denied inline; the run continues. Repeated denials are caught by the
          // liveness breakers — repetition (above) for identical writes, no_progress
          // (below, in this branch) for varied ones.
          const pathDecision = resolvePathGuardDecision({
            pathGuard: record.hooksConfig.pathGuard,
            toolCall: tc,
            worktreePath,
          });

          if (pathDecision?.decision === "deny") {
            if (
              pathDecision.reason === "kind_only_fallback" &&
              !record.hookFallbackWarned
            ) {
              record.hookFallbackWarned = true;
              logger.warn(
                { sessionId, toolKind: tc.kind, adapter: args.adapter },
                "[guardrail] path_guard kind-only fallback — adapter omits toolCall.locations; write-kind calls denied",
              );
            }

            // Settle the same tool ID at the denial seam: the adapter may emit
            // a failed completion later, which must not count a second time.
            observeProgress({
              ...params.toolCall,
              sessionUpdate: "tool_call_update",
              status: "failed",
            });
            if (record.hookHalted) return { outcome: { outcome: "cancelled" } };

            emitHookTrip("path_guard", params.toolCall);
            logger.info(
              { sessionId, toolKind: tc.kind, reason: pathDecision.reason },
              "[guardrail] path_guard deny (run continues)",
            );

            return { outcome: { outcome: "cancelled" } };
          }
        }

        // ADR-157 (L2): read-only sibling-repo context mounts. UNCONDITIONAL
        // whenever the session declares mounts — deliberately NOT opt-in through
        // settings.hooks, because the read-only contract is the mount's whole
        // point. Placed AFTER the M40 interceptor so a denied write still feeds the
        // repetition / no_progress liveness breakers, and BEFORE capability_guard +
        // B1 so auto-approve can never bypass it. Deny shape mirrors path_guard:
        // the tool call is cancelled and the run continues.
        if (record.contextMounts && record.contextMounts.length > 0) {
          const mountDecision = await resolveContextMountDecision({
            mounts: record.contextMounts,
            toolCall: tc,
          });

          if (mountDecision.decision === "deny") {
            observeProgress({
              ...params.toolCall,
              sessionUpdate: "tool_call_update",
              status: "failed",
            });
            logger.warn(
              {
                sessionId,
                toolKind: tc.kind,
                mountSlug: mountDecision.mount.slug,
                mountPath: mountDecision.mount.path,
                path: mountDecision.path,
              },
              "[context-mount] write denied — sibling-repo mount is read-only (L2)",
            );

            return { outcome: { outcome: "cancelled" } };
          }

          if (
            mountDecision.decision === "unverifiable" &&
            !record.contextMountFallbackWarned
          ) {
            record.contextMountFallbackWarned = true;
            logger.warn(
              { sessionId, toolKind: tc.kind, adapter: args.adapter },
              "[context-mount] adapter omits toolCall.locations — write-class calls cannot be matched against mount roots (L3 dirty check backstops)",
            );
          }
        }

        // ADR-130: capability_guard — enforce strict tools/mcps by tool identity.
        // Runs AFTER path_guard and BEFORE B1 so an out-of-profile call is denied even
        // on unattended/auto-approve sessions. Armed only when the session carries a
        // derived enforcementProfile. Explicit native approval policy preserves
        // execution-policy arbitration; legacy profiles auto-allow in-profile.
        // Out-of-profile calls deny-and-continue; Nth consecutive deny halts.
        if (record.enforcementProfile) {
          // A prior halt (capability_guard or M40) fired → cancel every further call
          // (mirrors the M40 hooksConfig hookHalted short-circuit, for a session that
          // carries an enforcementProfile but no hooksConfig).
          if (record.hookHalted) {
            return { outcome: { outcome: "cancelled" } };
          }

          // D5 sentinel bookkeeping: this call reached the always-ask seam, so it
          // is no longer an un-arbitrated pending write (clears any streamed id).
          if (tc.toolCallId) {
            record.capabilityPendingWriteIds?.delete(tc.toolCallId);
          }

          let decision;

          try {
            decision = resolveCapabilityGuardDecision(
              record.enforcementProfile,
              tc,
            );
          } catch (err) {
            // Deferred-release invariant: a throw in evaluation falls through to a
            // logged deny (never an unresolved RPC).
            logger.warn(
              {
                sessionId,
                err: err instanceof Error ? err.message : String(err),
              },
              "[guardrail] capability_guard evaluation threw — deny (fail-closed)",
            );
            decision = {
              decision: "deny" as const,
              reason: "capability_guard: evaluation error (fail-closed)",
              governedClass: "tools" as const,
            };
          }

          if (decision.decision === "deny") {
            const identity = extractToolIdentity(tc);

            record.capabilityDenyCount = (record.capabilityDenyCount ?? 0) + 1;

            // Nth consecutive out-of-profile deny → halt (mirror no_progress): cancel
            // every pending deferred, reset the counter, emit an explicit `halt`.
            if (
              record.capabilityDenyCount >=
              record.enforcementProfile.escalationThreshold
            ) {
              record.hookHalted = true;
              record.capabilityDenyCount = 0;
              emitHookTrip("capability_guard", params.toolCall, "halt");

              for (const requestId of pendingPermissions.requestIds(
                sessionId,
              )) {
                pendingPermissions.cancel(
                  sessionId,
                  requestId,
                  "hook_trip:capability_guard",
                );
              }

              logger.info(
                {
                  sessionId,
                  toolIdentity: identity.name,
                  governedClass: decision.governedClass,
                  threshold: record.enforcementProfile.escalationThreshold,
                },
                "[guardrail] capability_guard halt (Nth consecutive deny)",
              );

              return { outcome: { outcome: "cancelled" } };
            }

            emitHookTrip("capability_guard", params.toolCall, "deny");
            logger.debug(
              {
                sessionId,
                toolIdentity: identity.name,
                kind: tc.kind,
                governedClass: decision.governedClass,
                decision: "deny",
                reason: decision.reason,
                denyCount: record.capabilityDenyCount,
              },
              "[guardrail] capability_guard deny (run continues)",
            );

            return { outcome: { outcome: "cancelled" } };
          }

          if (decision.decision === "allow") {
            // Admission resets the denial breaker. An explicit native policy
            // leaves approval to the execution policy; legacy profiles allow inline.
            record.capabilityDenyCount = 0;

            const allowOption = resolveAutoApproveOption(options);

            if (
              allowOption &&
              record.enforcementProfile.allowedToolApproval !==
                "execution_policy"
            ) {
              logger.debug(
                { sessionId, toolIdentity: extractToolIdentity(tc).name },
                "[guardrail] capability_guard allow (in-profile)",
              );

              return {
                outcome: {
                  outcome: "selected",
                  optionId: allowOption.optionId,
                },
              };
            }
            // Native policy or no allow-shaped option continues to approval arbitration.
          }
          // pass_through (no strict class governs this call) → fall through unchanged.
        }

        if (sessionDecision?.decision === "allow") {
          logger.debug(
            { sessionId, toolName: identity.name },
            "read-only permission allowed after capability guards",
          );

          return {
            outcome: {
              outcome: "selected",
              optionId: sessionDecision.option.optionId,
            },
          };
        }

        // B1 (execution-policy permissions=auto_approve, L3): a session launched
        // with autoApprovePermissions auto-selects the allow option inline — BELOW
        // the read-only layers AND the guardrail interceptor (L1 / L2 / guardrails
        // always win above). No allow-shaped option → fall through to the HITL
        // deferred (never blind-approve or cancel).
        if (record.autoApprovePermissions === true) {
          const autoApprove = resolveAutoApproveOption(options);

          if (autoApprove) {
            logger.info(
              { sessionId, toolKind: tc.kind, optionId: autoApprove.optionId },
              "[perm.auto] permission auto-approved (L3)",
            );

            return {
              outcome: { outcome: "selected", optionId: autoApprove.optionId },
            };
          }
        }

        record.monotonicId += 1;
        const event: SessionEvent = {
          type: "session.permission_request",
          sessionId,
          monotonicId: record.monotonicId,
          requestId,
          options,
          toolCall: params.toolCall,
        };

        emitter.emit(SESSION_EVENT_CHANNEL, event);
        logger.info(
          {
            sessionId,
            requestId,
            optionsCount: options.length,
            toolCallSummary: {
              id: tc.toolCallId,
              kind: tc.kind,
              title: tc.title,
            },
          },
          "permission-request emitted",
        );

        return new Promise<AcpPermissionOutcome>((resolve, reject) => {
          pendingPermissions.register(sessionId, requestId, {
            resolve,
            reject,
          });
        }).then((outcome) => ({ outcome }));
      } finally {
        onPrepared?.();
      }
    },
  };

  const publishBatch =
    args.publishTextFrames ??
    (args.publishTextFrame
      ? (frames: readonly SessionTextFrameEvents[]) => {
          for (const pair of frames) args.publishTextFrame!(pair);
        }
      : undefined);

  const stream = boundedAcpStream({
    source: stdoutSource,
    stdin,
    client: clientImpl,
    adapter: args.adapter,
    // Non-update wire frames can contain permission requests and raw tool input.
    onLine: conversation ? undefined : emitLine,
    ...(publishBatch
      ? {
          isBatchableTextFrame: (params, line) =>
            (!conversation ||
              params.update.sessionUpdate === "agent_message_chunk") &&
            isOrdinaryTextNotification(params) &&
            extractCost(line, sessionId) === null,
          onTextFrameBatch(frames) {
            publishBatch(
              frames.map(({ params, line }) => [
                lineEvent(line),
                updateEvent(params),
              ]),
            );
          },
        }
      : {}),
    async onUpdateFrame(params, line) {
      if (
        conversation &&
        (params.update.sessionUpdate === "tool_call" ||
          params.update.sessionUpdate === "tool_call_update")
      ) {
        if (conversationToolExecuted(params.update)) {
          haltConversation("Conversation tool execution detected");
        }

        return;
      }
      // Keep the private projection free of adapter thoughts and prompt echoes.
      if (
        conversation &&
        params.update.sessionUpdate !== "usage_update" &&
        (params.update.sessionUpdate !== "agent_message_chunk" ||
          params.update.content.type !== "text")
      )
        return;
      if (params.update.sessionUpdate === "usage_update")
        emitter.emit(SESSION_EVENT_CHANNEL, lineEvent(line, true));
      else emitLine(line);
      await clientImpl.sessionUpdate(params);
    },
    onFailure(error) {
      record.abortOutput?.(error);
      record.outputFailure = {
        code: error.code,
        message: error.message,
        details: error.details,
      };
      logger.error(
        {
          sessionId,
          commandId: record.activePromptCommandId,
          reason: error.details?.reason,
        },
        "producer-acp-failed",
      );
      stdoutSource.destroy(error);
      stdin.destroy();
    },
  });

  record.settlePermissionCallbacks = stream.settlePermissionCallbacks;
  const connection = connectAcpClient(stream);

  logger.info({ sessionId }, "acp connection-init");

  const initResp = await callAcpMethod({
    adapter: args.adapter,
    method: "initialize",
    sessionId,
    logger,
    timeoutMs: handshakeTimeoutMs,
    run: () =>
      connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: conversation
          ? conversationClientCapabilities()
          : clientCapabilitiesForAdapter(args.adapter),
      }),
  });

  logger.info(
    {
      sessionId,
      adapter: args.adapter,
      protocolVersion: initResp.protocolVersion,
    },
    "acp initialized",
  );

  const capabilities = conversation
    ? { steering: { supported: false } }
    : readSessionCapabilities(initResp);

  record.promptImageSupported =
    initResp.agentCapabilities?.promptCapabilities?.image === true;

  logger.info(
    {
      sessionId,
      adapter: args.adapter,
      steering: capabilities.steering.supported,
    },
    "acp-capabilities-recorded",
  );

  // M27/T-C4 + ADR-179: build the transport-appropriate ACP McpServer. A value
  // is `literal | env:NAME`; the VALUE behind a reference is resolved HERE,
  // host-side, from process.env — never received from the web tier. stdio
  // entries stay UNTAGGED: claude-agent-acp silently DROPS a server carrying an
  // explicit `type:"stdio"` (the ACP v2 shape) and the supervisor imports v1.
  const acpMcpServers: acp.McpServer[] = (args.mcpServers ?? []).map((s) => {
    if (s.transport === "sse" || s.transport === "http") {
      return {
        type: s.transport,
        name: s.name,
        url: s.url ?? "",
        headers: resolveMcpHeaders(s.headers, s.bearerTokenEnv),
      };
    }

    return {
      name: s.name,
      command: s.command ?? "",
      args: s.args ?? [],
      env: resolveMcpEnvVariables(s.env),
    };
  });

  const subagent = args.claudeSubagent;
  const claudeOptions =
    conversation && args.runner
      ? conversationClaudeSettings(args.runner.model)
      : {
          ...claudeModelOptions(args.runner?.model ?? args.model),
          ...(record.enforcementProfile || record.readOnlySession
            ? claudeToolArbitrationOptions()
            : {}),
          ...(args.claudeSettings?.settings
            ? { settings: args.claudeSettings.settings }
            : {}),
          ...(subagent
            ? {
                agents: {
                  [subagent.stem]: {
                    description: subagent.description,
                    prompt: subagent.prompt,
                  },
                },
              }
            : {}),
        };
  const sessionMeta =
    args.adapter === "claude" && Object.keys(claudeOptions).length > 0
      ? { _meta: { claudeCode: { options: claudeOptions } } }
      : {};
  const applyClaudeMode = async (
    acpSessionId: string,
    startedIn: string | undefined,
  ): Promise<void> => {
    const mode = claudeModeToPin(
      conversation
        ? { mode: "default", fallbackMode: undefined }
        : args.claudeSettings,
      startedIn,
    );

    if (!mode) return;
    const acknowledgement = await callAcpMethod({
      adapter: args.adapter,
      method: "setSessionConfigOption",
      sessionId,
      logger,
      timeoutMs: handshakeTimeoutMs,
      run: () => connection.setSessionConfigOption({
        sessionId: acpSessionId,
        configId: "mode",
        value: mode,
      }),
    });
    if (!acknowledgement.configOptions.some((option) =>
      option.id === "mode" && option.currentValue === mode))
      throw new SupervisorError("ACP_PROTOCOL", "Claude did not acknowledge the addressed session's native permission mode");
  };

  // Resume uses the ACP `session/resume` call: it restores the prior
  // conversation into the agent's context WITHOUT replaying history (ACP spec:
  // "the Agent MUST NOT replay the conversation history") — which is exactly
  // what we want, the transcript is already persisted. The session id is
  // REUSED, never minted anew, so runs.acp_session_id keeps pointing at the
  // real conversation. (Resume is a protocol call, NOT a CLI flag: both
  // adapters ignore `--resume` on argv.)
  if (args.resumeSessionId) {
    const resumeSessionId = args.resumeSessionId;
    const agentCaps = (initResp.agentCapabilities ?? {}) as {
      sessionCapabilities?: { load?: unknown; resume?: unknown };
    };
    const resumeAction = resolveResumeAction(args.adapter, agentCaps);

    if (resumeAction.kind === "resume_session") {
      const resumeResp = await callAcpMethod({
        adapter: args.adapter,
        method: "resumeSession",
        sessionId,
        logger,
        timeoutMs: handshakeTimeoutMs,
        run: () =>
          connection.resumeSession({
            ...sessionMeta,
            sessionId: resumeSessionId,
            cwd: worktreePath,
            mcpServers: acpMcpServers as acp.McpServer[],
          }),
      });

      logger.info(
        { sessionId, acpSessionId: resumeSessionId },
        "acp resume-session",
      );
      record.acpSessionId = resumeSessionId;
      await applyClaudeMode(resumeSessionId, reportedSessionMode(resumeResp));
      const resumedModels = readSessionModels(resumeResp);

      if (!conversation) harvestSessionModels(
        args.runner,
        resumedModels,
        modelCatalogCache,
        logger,
      );
      await applyAndVerifyModel({
        connection,
        runner: args.runner,
        models: resumedModels,
        acpSessionId: resumeSessionId,
        sessionId,
        record,
        emitter,
        logger,
        timeoutMs: handshakeTimeoutMs,
      });

      return { connection, acpSessionId: resumeSessionId, capabilities };
    }
    // Unreachable for the bundled claude/codex adapters (both advertise
    // sessionCapabilities.resume). FAIL LOUD rather than silently falling
    // through to newSession — an empty session would orphan the conversation
    // (the original resume bug). Surfaces as the documented terminal CHECKPOINT.
    throw new SupervisorError(
      "CHECKPOINT",
      `${resumeAction.reason} (acpSessionId=${resumeSessionId})`,
    );
  }

  const newSessionResp = await callAcpMethod({
    adapter: args.adapter,
    method: "newSession",
    sessionId,
    logger,
    timeoutMs: handshakeTimeoutMs,
    run: () =>
      connection.newSession({
        ...sessionMeta,
        cwd: conversation ? "/workspace" : worktreePath,
        mcpServers: acpMcpServers as acp.McpServer[],
      }),
  });

  logger.info(
    { sessionId, acpSessionId: newSessionResp.sessionId },
    "acp new-session",
  );

  record.acpSessionId = newSessionResp.sessionId;
  await applyClaudeMode(
    newSessionResp.sessionId,
    reportedSessionMode(newSessionResp),
  );
  const sessionModels = readSessionModels(newSessionResp);

  if (!conversation) harvestSessionModels(args.runner, sessionModels, modelCatalogCache, logger);
  await applyAndVerifyModel({
    connection,
    runner: args.runner,
    models: sessionModels,
    acpSessionId: newSessionResp.sessionId,
    sessionId,
    record,
    emitter,
    logger,
    timeoutMs: handshakeTimeoutMs,
  });

  return {
    connection,
    acpSessionId: newSessionResp.sessionId,
    capabilities,
  };
}

type ApplyModelArgs = {
  connection: AcpConnection;
  runner: RunnerLaunch | undefined;
  models: SessionModelView;
  acpSessionId: string;
  sessionId: string;
  record: SessionRecord;
  emitter: EventEmitter;
  logger: Logger;
  timeoutMs?: number;
};

// ADR-076 model application + verification (T3.2/T3.3). claude is pinned ahead
// of session/new via the settings.local.json channel (web tier), so here we
// only verify it. codex is pinned via the ACP `session/set_config_option` call
// on the adapter's "model" select (ACP 1.x; the pre-1.0 setSessionModel is gone).
// A residual mismatch is emitted as an ADVISORY `session.update` (a synthetic
// payload variant, NOT a new event kind) and NEVER fails the run — env-router
// slot-mapping legitimately reports a remapped name, and canonical
// `usage.recorded` events stay the billed-model ground truth. Runs on both new
// and resumed sessions.
export async function applyAndVerifyModel(args: ApplyModelArgs): Promise<void> {
  const {
    connection,
    runner,
    models,
    acpSessionId,
    sessionId,
    record,
    emitter,
    logger,
  } = args;
  let observed = models.currentModelId ?? undefined;

  // `!runner` narrows `runner` to non-undefined for the accesses below;
  // `!runner.model` is defensive (the schema enforces min(1)).
  if (!runner || !runner.model) return;

  const configured = runner.model;
  const channel = getAdapterRuntime(runner.adapter).modelChannel;

  // Already on the configured model → nothing to apply or verify (only decidable
  // when the adapter actually reported a current model).
  if (observed === configured) return;

  // claude pins via settings.local.json before session/new, so this path only
  // VERIFIES. With no observed model there is nothing to verify — return rather
  // than emit an advisory we cannot substantiate. codex pins HERE via
  // setSessionModel, so it must NOT bail on absent observed: a version-skewed
  // adapter that omits currentModelId still needs the configured model applied
  // (ADR-076 apply-gap).
  if (channel === "settings_local" && !observed) return;

  if (channel === "set_session_model") {
    if (models.configId) {
      const configId = models.configId;
      const timeoutMs = args.timeoutMs ?? resolveAcpHandshakeTimeoutMs();

      try {
        const ack = await callAcpMethod({
          adapter: runner.adapter,
          method: "setSessionConfigOption",
          sessionId,
          logger,
          timeoutMs,
          run: () =>
            connection.setSessionConfigOption({
              sessionId: acpSessionId,
              configId,
              value: configured,
            }),
        });
        const appliedModelId = readSessionModels(ack).currentModelId;

        if (appliedModelId === null || appliedModelId === configured) {
          logger.info(
            {
              sessionId,
              adapter: runner.adapter,
              configuredModel: configured,
              observedModelId: appliedModelId ?? observed,
            },
            "model applied via setSessionConfigOption",
          );

          return;
        }
        observed = appliedModelId;
        logger.warn(
          {
            sessionId,
            adapter: runner.adapter,
            configuredModel: configured,
            observedModelId: appliedModelId,
          },
          "setSessionConfigOption returned different model; emitting advisory",
        );
      } catch (err) {
        logger.warn(
          {
            sessionId,
            adapter: runner.adapter,
            configuredModel: configured,
            err: err instanceof Error ? err.message : String(err),
          },
          "setSessionConfigOption failed; emitting advisory",
        );
      }
    } else {
      logger.warn(
        { sessionId, adapter: runner.adapter, configuredModel: configured },
        "adapter exposes no model config option; emitting advisory",
      );
    }
  }

  record.monotonicId += 1;
  emitter.emit(SESSION_EVENT_CHANNEL, {
    type: "session.update",
    sessionId,
    monotonicId: record.monotonicId,
    update: {
      sessionUpdate: "model_advisory",
      configuredModel: configured,
      // "" when the adapter reported no current model (codex apply failed with
      // no observable state); the asyncapi contract requires the field present.
      observedModelId: observed ?? "",
      channel,
    },
  } satisfies SessionEvent);
  logger.info(
    {
      sessionId,
      adapter: runner.adapter,
      configuredModel: configured,
      observedModelId: observed,
      channel,
    },
    "model mismatch advisory",
  );
}

export async function sendPromptOnConnection(
  conn: AcpConnection,
  args: {
    purpose?: SessionRecord["purpose"];
    adapter: ExecutorAgent;
    acpSessionId: string;
    stepId: string;
    prompt: string;
    contentBlocks?: acp.ContentBlock[];
    // ADR-157: rendered read-only context-mount preamble, PREPENDED as its own
    // text block (the caller decides when — once per session). Absent → the
    // prompt is byte-identical to a mount-less run.
    preamble?: string;
    // Interrupt: when the turn ends with the `cancelled` stop reason and this
    // returns true, the cancel was operator-requested (session/cancel) — the
    // response is returned verbatim instead of throwing. A `cancelled` reason
    // WITHOUT this (hook halt, unexpected abort) still throws ACP_PROTOCOL so
    // the flow/agent path marks the run crashed as before.
    isUserCancel?: () => boolean;
    // Positive supervisor-owned checkpoint intent. Raw adapter errors are
    // never reclassified merely because this marker exists.
    checkpointStopReason?: () => HookRule | "checkpoint" | undefined;
  },
  rootLogger: Logger,
): Promise<acp.PromptResponse> {
  const logger = conversationLogger(rootLogger, args.purpose);
  // T5.4 / ADR-245: forward structured content blocks verbatim while
  // guaranteeing full authored text is included once when nonempty (never
  // silently overwritten by nonempty attachment-only contentBlocks).
  let body: acp.ContentBlock[];
  if (args.contentBlocks && args.contentBlocks.length > 0) {
    const hasAuthoredText =
      args.prompt.length === 0 ||
      args.contentBlocks.some(
        (block) => block.type === "text" && block.text === args.prompt,
      );
    body = hasAuthoredText
      ? args.contentBlocks
      : [{ type: "text", text: args.prompt }, ...args.contentBlocks];
  } else {
    body = [{ type: "text", text: args.prompt }];
  }
  // ADR-157: the mount preamble is a PREPENDED block of its own — the caller's
  // blocks are still forwarded verbatim, never rewritten.
  const prompt: acp.ContentBlock[] = args.preamble
    ? [{ type: "text", text: args.preamble }, ...body]
    : body;

  logger.info(
    {
      acpSessionId: args.acpSessionId,
      stepId: args.stepId,
      len: args.prompt.length,
      blocks: prompt.length,
      images: prompt.filter((block) => block.type === "image").length,
    },
    "acp prompt-sent",
  );

  const resp = await callAcpMethod({
    adapter: args.adapter,
    method: "prompt",
    sessionId: args.acpSessionId,
    logger,
    run: async () => {
      try {
        return await conn.prompt({ sessionId: args.acpSessionId, prompt });
      } catch (error) {
        // SDK 2 rejects pending requests with the exact abort reason. An
        // unrelated adapter rejection must retain its own error, even if a
        // checkpoint happens to race its continuation.
        if (conn.signal?.aborted && error === conn.signal.reason)
          throwIfCheckpointed();
        throw error;
      }
    },
  });

  // A real ACP completion remains evidence even when teardown races it.
  // Only a cancelled response describes a resolved checkpoint interruption.
  if (resp.stopReason === "cancelled") throwIfCheckpointed();

  logger.info(
    {
      acpSessionId: args.acpSessionId,
      stepId: args.stepId,
      stopReason: resp.stopReason,
    },
    "acp prompt-end",
  );

  if (resp.stopReason === "cancelled" && !args.isUserCancel?.()) {
    throw new SupervisorError(
      "ACP_PROTOCOL",
      `prompt cancelled (sessionId=${args.acpSessionId}, stepId=${args.stepId})`,
    );
  }

  return resp;

  function throwIfCheckpointed(): void {
    const stopReason = args.checkpointStopReason?.();

    if (!stopReason) return;
    throw new SupervisorError(
      "CHECKPOINT",
      "the session was intentionally checkpointed during the prompt",
      { details: { reason: "session_checkpointed", stopReason } },
    );
  }
}

// ADR-182: the host's own bound on one steer, waiting on an earlier steer
// included. The manager's transport timeout for the kind is longer, so a live
// host answers first; a dead host or network leaves an unknown outcome the
// command receipt decides.
export const STEER_ACP_TIMEOUT_MS = 30_000;

export const STEER_METHOD = "_session/steering";

export type SteerAttempt =
  | { kind: "injected" }
  | { kind: "refused"; adapterOutcome: SteerAdapterOutcome }
  | { kind: "timeout" };

type SteerResponse = { outcome?: unknown };

const REFUSING_OUTCOMES: ReadonlySet<string> = new Set([
  "promptRequired",
  "startedNewTurn",
  "failed",
]);

// Every answer other than `injected` is a refusal the caller turns into a
// typed 409; an ACP error is the `error` outcome, a missed deadline `timeout`.
// A late answer after the deadline is dropped (its promise is kept handled).
export async function steerOnConnection(
  conn: AcpConnection,
  args: {
    purpose?: SessionRecord["purpose"];
    adapter: ExecutorAgent;
    acpSessionId: string;
    contentBlocks: acp.ContentBlock[];
    timeoutMs?: number;
  },
  rootLogger: Logger,
): Promise<SteerAttempt> {
  const logger = conversationLogger(rootLogger, args.purpose);
  const timeoutMs = args.timeoutMs ?? STEER_ACP_TIMEOUT_MS;
  const request = conn.request<SteerResponse>(STEER_METHOD, {
    sessionId: args.acpSessionId,
    prompt: args.contentBlocks,
    _meta: { steering: { idleBehavior: "promptRequired" } },
  });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), timeoutMs);
    timer.unref();
  });

  request.catch(() => undefined);

  try {
    const answer = await Promise.race([request, deadline]);

    if (answer === "timeout") return { kind: "timeout" };
    const outcome =
      typeof answer?.outcome === "string" ? answer.outcome : "unknown";

    if (outcome === "injected") return { kind: "injected" };

    return {
      kind: "refused",
      adapterOutcome: REFUSING_OUTCOMES.has(outcome)
        ? (outcome as SteerAdapterOutcome)
        : "error",
    };
  } catch (err) {
    logger.warn(
      {
        adapter: args.adapter,
        acpSessionId: args.acpSessionId,
        err: err instanceof Error ? err.message : String(err),
      },
      "acp steer failed",
    );

    return { kind: "refused", adapterOutcome: "error" };
  } finally {
    if (timer) clearTimeout(timer);
  }
}
