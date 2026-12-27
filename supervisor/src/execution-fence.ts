import type { Logger } from "pino";
import type { HostState } from "./host-state";
import type { PendingPermissionRegistry } from "./pending-permissions";
import type { RegistryEntry, SessionRegistry } from "./registry";
import type { CommandFence, SupervisorErrorDetails } from "./types";
import type { SessionRecord } from "./types";
import type { ProcessGroupObservation } from "./workload-process-group";
import type { SessionProcess } from "./session-process";

import { setTimeout as delay } from "node:timers/promises";

import { signalWindowsJob } from "./windows-process-job";
import { inspectProcessGroup } from "./workload-process-group";
import { safeErrorCauseChain } from "../../runtime/safe-error-cause";

import { pendingPermissions as defaultPendingPermissions } from "./pending-permissions";
import { isSupervisorError, SupervisorError } from "./types";
import { readHostProcessContext } from "./session-process-context";
import {
  isOwnedDarwinSessionProcess,
  ownsDarwinSession,
} from "./session-process";

// ADR-166 D3: fence enforcement at the execution boundary. Rules run in order —
// host key, run binding, epoch high-water, assignment identity — and the
// high-water is persisted BEFORE the command executes, so it survives a
// restart.

export type FenceOutcome = {
  advanced: boolean;
  previousEpoch: number | null;
};

export function applyFence(args: {
  state: HostState;
  fence: CommandFence;
  expectedRunId?: string;
  logger: Logger;
}): FenceOutcome {
  const { state, fence, logger } = args;

  if (fence.hostKey !== state.hostKey) {
    throw new SupervisorError(
      "PRECONDITION",
      "command fence names a different execution host",
      { details: { reason: "host_mismatch", runId: fence.runId } },
    );
  }

  if (args.expectedRunId !== undefined && fence.runId !== args.expectedRunId) {
    throw new SupervisorError(
      "PRECONDITION",
      "command fence names a different run than the target",
      { details: { reason: "run_mismatch", runId: fence.runId } },
    );
  }

  const stored = state.getFence(fence.runId);

  logger.debug(
    {
      runId: fence.runId,
      commandEpoch: fence.assignmentEpoch,
      hostEpoch: stored?.epoch ?? null,
      assignmentId: fence.assignmentId,
    },
    "fence-compare",
  );

  if (stored && fence.assignmentEpoch < stored.epoch) {
    throw new SupervisorError(
      "FENCED",
      `command epoch ${fence.assignmentEpoch} is below the host high-water ${stored.epoch} for run ${fence.runId}`,
      {
        details: {
          reason: "assignment_fenced",
          runId: fence.runId,
          commandEpoch: fence.assignmentEpoch,
          hostEpoch: stored.epoch,
        },
      },
    );
  }

  if (
    stored &&
    fence.assignmentEpoch === stored.epoch &&
    fence.assignmentId !== stored.assignmentId
  ) {
    throw new SupervisorError(
      "PRECONDITION",
      `command names assignment ${fence.assignmentId} but the host high-water epoch ${stored.epoch} belongs to ${stored.assignmentId}`,
      {
        details: {
          reason: "assignment_mismatch",
          runId: fence.runId,
          commandEpoch: fence.assignmentEpoch,
          hostEpoch: stored.epoch,
        },
      },
    );
  }

  if (!stored || fence.assignmentEpoch > stored.epoch) {
    state.setFence(fence.runId, fence.assignmentId, fence.assignmentEpoch);

    return { advanced: true, previousEpoch: stored?.epoch ?? null };
  }

  return { advanced: false, previousEpoch: stored.epoch };
}

export interface PendingProtectedCreateTarget {
  readonly hostSessionId: string;
  readonly commandId: string;
  readonly fence: Readonly<{ runId: string; assignmentEpoch: number }>;
  stop(opts: { fencedByEpoch: number }): Promise<boolean>;
}

// ADR-166 D3 / E-EH-04: when a higher epoch arrives, every live session of
// that run under a LOWER epoch is evicted before the command executes.
export async function evictLowerEpochSessions(args: {
  registry: SessionRegistry;
  runId: string;
  epoch: number;
  killGraceMs: number;
  logger: Logger;
  pendingPermissions?: PendingPermissionRegistry;
  pendingCreates?: Iterable<PendingProtectedCreateTarget>;
}): Promise<string[]> {
  const pending = args.pendingPermissions ?? defaultPendingPermissions;
  const evictedIds: string[] = [];

  for (const create of Array.from(args.pendingCreates ?? [])) {
    if (
      create.fence.runId !== args.runId ||
      create.fence.assignmentEpoch >= args.epoch
    )
      continue;

    args.logger.info(
      {
        sessionId: create.hostSessionId,
        commandId: create.commandId,
        runId: args.runId,
        sessionEpoch: create.fence.assignmentEpoch,
        commandEpoch: args.epoch,
      },
      "pending-protected-create-fence-eviction-started",
    );
    const stopped = await create.stop({ fencedByEpoch: args.epoch });

    if (stopped) {
      evictedIds.push(create.hostSessionId);
      args.logger.info(
        {
          sessionId: create.hostSessionId,
          commandId: create.commandId,
          runId: args.runId,
          commandEpoch: args.epoch,
        },
        "pending-protected-create-evicted-by-fence",
      );
      continue;
    }
    const registered = args.registry.get(create.hostSessionId);

    if (!registered || registered.record.createdByCommandId !== create.commandId) {
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "The previous assignment still has an unconfirmed pending protected create; reconcile before dispatching the current epoch",
        {
          details: {
            reason: "session_eviction_exit_unconfirmed",
            runId: args.runId,
            sessionId: create.hostSessionId,
            commandEpoch: args.epoch,
            stage: "process_exit",
            killGraceMs: args.killGraceMs,
          },
        },
      );
    }
  }

  const victims: RegistryEntry[] = [];

  args.registry.forEach((entry) => {
    if (entry.record.runId !== args.runId) return;
    if (
      entry.record.status !== "live" &&
      (entry.child.exitCode !== null || entry.child.signalCode !== null) &&
      entry.record.terminalPublished
    )
      return;
    if (entry.record.assignmentEpoch >= args.epoch) return;

    victims.push(entry);
  });

  for (const entry of victims) {
    const sessionId = entry.record.sessionId;

    args.logger.info(
      {
        sessionId,
        runId: args.runId,
        sessionEpoch: entry.record.assignmentEpoch,
        commandEpoch: args.epoch,
      },
      "session-fence-eviction-started",
    );

    entry.record.fencedByEpoch = args.epoch;

    for (const requestId of pending.requestIds(sessionId)) {
      pending.cancel(sessionId, requestId, "fenced");
    }

    args.registry.markIntentionalShutdown(sessionId, "fenced");
    const termination = await terminateSessionProcess(
      entry,
      args.killGraceMs,
      args.logger,
    );

    if (termination !== "confirmed") {
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "The previous assignment still has unconfirmed process retirement; reconcile its host session before dispatching the current epoch",
        {
          details: {
            reason: "session_eviction_exit_unconfirmed",
            runId: args.runId,
            sessionId,
            commandEpoch: args.epoch,
            stage: termination,
            killGraceMs: args.killGraceMs,
          },
        },
      );
    }
    args.logger.info(
      { sessionId, runId: args.runId, commandEpoch: args.epoch },
      "session-evicted-by-fence",
    );
    evictedIds.push(sessionId);
  }

  return evictedIds;
}

export function waitForChildExit(
  entry: RegistryEntry,
  timeoutMs: number,
): Promise<boolean> {
  return new Promise<boolean>((resolveP) => {
    const finish = (exited: boolean): void => {
      clearTimeout(timer);
      entry.child.off("exit", onExit);
      resolveP(exited);
    };
    const onExit = (): void => {
      if (
        isOwnedDarwinSessionProcess(entry.child) &&
        entry.child.exitCode === null &&
        entry.child.signalCode === null
      ) {
        finish(false);
        return;
      }
      void Promise.resolve(entry.record.outputTerminal).then(
        () => finish(true),
        () => finish(false),
      );
    };
    const timer = setTimeout(() => finish(false), timeoutMs);

    if (entry.child.exitCode !== null || entry.child.signalCode !== null)
      onExit();
    else entry.child.once("exit", onExit);
  });
}

type SessionProcessOwner = Readonly<{
  child: SessionProcess;
  record: SessionRecord;
}>;

function unconfirmedNativeSession(
  record: SessionRecord,
  cause?: unknown,
): SupervisorError {
  return new SupervisorError(
    "EXECUTOR_UNAVAILABLE",
    "The original native isolation scope must confirm session retirement",
    {
      cause,
      details: {
        reason: "session_process_owner_unconfirmed",
        runId: record.runId,
        sessionId: record.sessionId,
      },
    },
  );
}

/** Only an exact live owner can request termination. Recovered group IDs grant no authority. */
export function signalOwnedSessionProcess(
  owner: SessionProcessOwner,
  signal: "SIGTERM" | "SIGKILL",
): void {
  const { child, record } = owner;

  if (isOwnedDarwinSessionProcess(child)) {
    if (!ownsDarwinSession(child, record))
      throw unconfirmedNativeSession(record);
    try {
      child.requestStop();
    } catch (cause) {
      throw unconfirmedNativeSession(record, cause);
    }

    return;
  }
  if (record.isolationExpiresAt !== undefined)
    throw unconfirmedNativeSession(record);
  if (child.exitCode !== null || child.signalCode !== null) return;
  const group = record.processGroup;

  if (!group) {
    child.kill(signal);

    return;
  }
  const context = readHostProcessContext();

  if (
    child.pid !== group ||
    !record.processContext ||
    record.processContext.osBootIdentity !== context.osBootIdentity ||
    record.processContext.pidNamespace !== context.pidNamespace
  ) {
    throw new SupervisorError(
      "EXECUTOR_UNAVAILABLE",
      "The live session's physical owner cannot be verified; no process group was signalled",
      {
        details: {
          reason: "process_identity_unavailable",
          runId: record.runId,
          sessionId: record.sessionId,
        },
      },
    );
  }
  try {
    if (process.platform === "win32") {
      if (record.processOwnerToken) signalWindowsJob(record.processOwnerToken);
      else child.kill(signal);
    } else process.kill(-group, signal);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== "ESRCH")
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "The owned session group could not be signalled; retain its workspace for reconciliation",
        {
          cause,
          details: {
            reason: "session_process_owner_unconfirmed",
            runId: record.runId,
            sessionId: record.sessionId,
            processGroup: group,
          },
        },
      );
  }
}

/** Signal delivery is not retirement: confirm both process exit and its terminal output. */
export async function terminateSessionProcess(
  entry: RegistryEntry,
  killGraceMs: number,
  logger: Logger,
): Promise<"confirmed" | NonNullable<SupervisorErrorDetails["stage"]>> {
  const termDeadline = performance.now() + killGraceMs;
  const { child, record } = entry;

  if (isOwnedDarwinSessionProcess(child)) {
    if (!ownsDarwinSession(child, record)) return "process_exit";
    record.stopOutputForTeardown?.();
    requestOwnedSessionTermination(entry, "SIGTERM", logger);
    if (
      await waitForChildExit(entry, Math.max(0, termDeadline - performance.now()))
    ) return "confirmed";

    return child.exitCode !== null ? "terminal_output" : "process_exit";
  }
  if (record.isolationExpiresAt !== undefined) return "process_exit";

  if (child.exitCode === null && child.signalCode === null)
    record.stopOutputForTeardown?.();
  else record.drainSessionOutput?.();
  requestOwnedSessionTermination(entry, "SIGTERM", logger);
  if (
    await waitForChildExit(entry, Math.max(0, termDeadline - performance.now()))
  )
    return waitForOwnedSessionProcessGroup(entry, termDeadline, logger);
  logger.warn(
    { sessionId: entry.record.sessionId, killGraceMs },
    "sigterm-grace-expired-sigkill",
  );
  requestOwnedSessionTermination(entry, "SIGKILL", logger);
  const killDeadline = performance.now() + killGraceMs;

  if (await waitForChildExit(entry, killGraceMs)) {
    return waitForOwnedSessionProcessGroup(entry, killDeadline, logger);
  }

  return entry.child.exitCode !== null || entry.child.signalCode !== null
    ? "terminal_output"
    : "process_exit";
}

/** Use the native handle's verified exit for protected sessions and current OS group proof for legacy. */
export async function ownedSessionProcessGroupRetired(
  owner: SessionProcessOwner,
): Promise<boolean> {
  if (owner.child.exitCode === null && owner.child.signalCode === null)
    return false;
  if (isOwnedDarwinSessionProcess(owner.child))
    return ownsDarwinSession(owner.child, owner.record);
  if (owner.record.isolationExpiresAt !== undefined) return false;

  return (
    (await observeOwnedSessionProcessGroup(owner, 5_000)).state === "retired"
  );
}

async function observeOwnedSessionProcessGroup(
  owner: Readonly<{ record: SessionRecord }>,
  timeoutMs: number,
): Promise<ProcessGroupObservation> {
  if (!owner.record.processGroup) return { state: "retired" };
  const context = readHostProcessContext();

  if (
    !owner.record.processContext ||
    owner.record.processContext.osBootIdentity !== context.osBootIdentity ||
    owner.record.processContext.pidNamespace !== context.pidNamespace
  )
    return { state: "unavailable" };

  return inspectProcessGroup(owner.record.processGroup, timeoutMs, owner.record.processOwnerToken);
}

/** The leader's exit is only the start of descendant retirement. Retry the
 * OS proof within the remaining grace, without signalling a now-unowned PGID. */
async function waitForOwnedSessionProcessGroup(
  entry: RegistryEntry,
  deadline: number,
  logger: Logger,
): Promise<"confirmed" | "process_group_active" | "process_group_unavailable"> {
  let observation: ProcessGroupObservation = { state: "unavailable" };

  while (performance.now() < deadline) {
    observation = await observeOwnedSessionProcessGroup(
      entry,
      Math.max(1, Math.ceil(deadline - performance.now())),
    );

    if (observation.state === "retired") return "confirmed";
    const remainingMs = deadline - performance.now();

    if (remainingMs <= 25) {
      if (remainingMs > 0) await delay(Math.ceil(remainingMs));
      break;
    }
    await delay(25);
  }
  // The group can disappear during the final delay or while a probe uses
  // the remaining budget. Recheck absence without launching another process.
  if ((await observeOwnedSessionProcessGroup(entry, 0)).state === "retired")
    return "confirmed";
  logger.warn(
    {
      runId: entry.record.runId,
      sessionId: entry.record.sessionId,
      processGroup: entry.record.processGroup,
      observation,
      exitCode: entry.child.exitCode,
      signalCode: entry.child.signalCode,
    },
    "session-process-group-retirement-unconfirmed",
  );

  return observation.state === "active"
    ? "process_group_active"
    : "process_group_unavailable";
}

/** Darwin may refuse signals to an already-exiting owned group; only the subsequent positive lifetime proof can settle it. */
export function requestOwnedSessionTermination(
  entry: SessionProcessOwner,
  signal: "SIGTERM" | "SIGKILL",
  logger: Logger,
): SupervisorError | null {
  try {
    signalOwnedSessionProcess(entry, signal);

    return null;
  } catch (error) {
    if (
      !isSupervisorError(error) ||
      error.code !== "EXECUTOR_UNAVAILABLE" ||
      ![
        "session_process_owner_unconfirmed",
        "process_identity_unavailable",
      ].includes(error.details?.reason ?? "")
    )
      throw error;
    logger.warn(
      {
        runId: entry.record.runId,
        assignmentId: entry.record.assignmentId,
        assignmentEpoch: entry.record.assignmentEpoch,
        sessionId: entry.record.sessionId,
        processGroup: entry.record.processGroup,
        signal,
        causeChain: safeErrorCauseChain(error),
      },
      "owned-session-signal-unconfirmed-awaiting-lifetime-proof",
    );

    return error;
  }
}
