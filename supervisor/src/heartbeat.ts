import type { Logger } from "pino";
import type { SessionRegistry } from "./registry";
import type { HostState } from "./host-state";
import type { SessionProcess } from "./session-process";

import { conversationSafeLogFields } from "./private-log-fields";
import { SupervisorError, type SessionEvent } from "./types";
import { retireExitedSessionProcess } from "./session-process-ownership";
import { isOwnedDarwinSessionProcess } from "./session-process";

const DEFAULT_REMOVE_GRACE_MS = 30_000;

export type AttachHeartbeatOptions = {
  sessionId: string;
  child: SessionProcess;
  registry: SessionRegistry;
  logger: Logger;
  hostState?: HostState;
  removeGraceMs?: number;
};

export function attachHeartbeat(opts: AttachHeartbeatOptions): void {
  const { sessionId, child, registry, logger } = opts;
  const sessionPurpose = registry.get(sessionId)?.record.purpose;
  const removeGraceMs = opts.removeGraceMs ?? DEFAULT_REMOVE_GRACE_MS;

  const emitTerminal = (event: SessionEvent) => {
    registry.emit(sessionId, event);
    const entry = registry.get(sessionId);

    if (entry) entry.record.terminalPublished = true;
    setTimeout(
      () => registry.remove(sessionId, "terminal-grace"),
      removeGraceMs,
    ).unref();
  };

  const finish = async (
    code: number | null,
    signal: NodeJS.Signals | null,
  ): Promise<void> => {
    const entry = registry.get(sessionId);

    if (!entry) return;

    // Exit may arrive while the byte framer is awaiting a disk write. All
    // captured lines and their semantic updates precede this terminal event.
    await entry.record.outputDrained;
    if (entry.record.terminalPublished) return;
    if (opts.hostState && retireExitedSessionProcess(opts.hostState, entry))
      logger.debug(
        conversationSafeLogFields(entry.record.purpose, {
          sessionId,
          runId: entry.record.runId,
          commandId: entry.record.createdByCommandId,
        }),
        "session-process-natural-retirement-confirmed",
      );
    const intentional = entry.intentionalShutdown;
    const cleanExit = code === 0 && signal === null;
    const treatAsExited = cleanExit || intentional;

    entry.record.exitedAt = new Date().toISOString();
    entry.record.exitCode = code;
    entry.record.signal = signal;

    entry.record.monotonicId += 1;

    if (treatAsExited) {
      logger.info(
        conversationSafeLogFields(entry.record.purpose, {
          sessionId,
          code,
          signal,
          intentional,
          reason: entry.intentionalReason,
          stopReason: entry.record.hookHaltRule,
        }),
        "session-exited",
      );
      emitTerminal({
        type: "session.exited",
        sessionId,
        monotonicId: entry.record.monotonicId,
        exitCode: code ?? 0,
        ...(entry.intentionalReason ? { reason: entry.intentionalReason } : {}),
        ...(entry.intentionalCause ? { cause: entry.intentionalCause } : {}),
        ...(entry.intentionalReason === "checkpoint"
          ? { stopReason: entry.record.hookHaltRule ?? "checkpoint" }
          : {}),
      });
    } else {
      logger.warn(conversationSafeLogFields(entry.record.purpose, { sessionId, code, signal }), "session-crashed");
      emitTerminal({
        type: "session.crashed",
        sessionId,
        monotonicId: entry.record.monotonicId,
        exitCode: code,
        signal,
      });
    }
    entry.record.status = treatAsExited ? "exited" : "crashed";
    // Emitting the terminal synchronously purges registered permissions. Their
    // bounded stream continuations must classify producer failure before this
    // terminal barrier releases a pending command's failed receipt.
    await entry.record.settlePermissionCallbacks?.();
  };

  const settle = (code: number | null, signal: NodeJS.Signals | null): void => {
    const entry = registry.get(sessionId);

    if (!entry || entry.record.outputTerminal) return;
    entry.record.outputTerminal = finish(code, signal);
    void entry.record.outputTerminal.catch((error: unknown) => {
      const failure =
        error instanceof SupervisorError
          ? error
          : new SupervisorError(
              "EXECUTOR_UNAVAILABLE",
              "session terminal evidence could not be committed",
              { details: { reason: "required_output_incomplete" } },
            );

      entry.record.abortOutput?.(failure);
      logger.error(
        conversationSafeLogFields(entry.record.purpose, { sessionId, code: failure.code, reason: failure.details?.reason }),
        "session-terminal-unavailable",
      );
    });
  };

  child.once("exit", settle);
  if (child.exitCode !== null || child.signalCode !== null)
    settle(child.exitCode, child.signalCode);
  if (!isOwnedDarwinSessionProcess(child))
    child.once("error", (error: NodeJS.ErrnoException) => {
      logger.warn(conversationSafeLogFields(sessionPurpose, { sessionId, errno: error.code }), "session-error");
      settle(null, null);
    });
}

export type HeartbeatWatcherOptions = {
  registry: SessionRegistry;
  logger: Logger;
  intervalMs?: number;
};

const DEFAULT_HEARTBEAT_INTERVAL_MS = 5_000;

export function startHeartbeatWatcher(
  opts: HeartbeatWatcherOptions,
): () => void {
  const intervalMs = opts.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
  const { registry, logger } = opts;

  const tick = () => {
    const live = registry.size();

    // An idle supervisor has nothing to report; logging every interval buries
    // the operator's own output without adding a diagnostic.
    if (live > 0) logger.debug({ liveSessions: live }, "heartbeat-tick");

    registry.forEach((entry) => {
      if (entry.record.status !== "live") return;
      if (
        isOwnedDarwinSessionProcess(entry.child) ||
        entry.record.isolationExpiresAt !== undefined
      )
        return;
      if (entry.child.killed || entry.record.outputTerminal) return;

      try {
        process.kill(entry.record.pid, 0);
      } catch (err) {
        const errno = (err as NodeJS.ErrnoException).code;

        if (errno === "ESRCH") {
          entry.record.status = "crashed";
          entry.record.exitedAt = new Date().toISOString();
          entry.record.exitCode = null;
          entry.record.signal = null;
          entry.record.monotonicId += 1;
          logger.warn(
            conversationSafeLogFields(entry.record.purpose, { sessionId: entry.record.sessionId, pid: entry.record.pid }),
            "session-orphaned",
          );
          registry.emit(entry.record.sessionId, {
            type: "session.crashed",
            sessionId: entry.record.sessionId,
            monotonicId: entry.record.monotonicId,
            exitCode: null,
            signal: null,
          });
          registry.remove(entry.record.sessionId, "orphan-detected");
        }
      }
    });
  };

  const handle = setInterval(tick, intervalMs);

  handle.unref();

  return () => clearInterval(handle);
}
