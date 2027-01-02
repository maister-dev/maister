import type { ChildProcess } from "node:child_process";
import type { HostState, SessionProcessObligation } from "./host-state";
import type { IsolationProcessScope } from "./isolation-store";
import type { RegistryEntry, SessionRegistry } from "./registry";
import type { SessionRecord } from "./types";
import type { Logger } from "pino";

import { fileURLToPath } from "node:url";

import { z } from "zod";

import {
  inspectProcessGroup,
  processGroupAbsent,
} from "./workload-process-group";

import { DEFAULT_ACP_HANDSHAKE_TIMEOUT_MS } from "./acp-client";
import { waitForChildExit } from "./execution-fence";
import {
  readHostProcessContext,
  type HostProcessContext,
} from "./session-process-context";
import {
  isOwnedDarwinSessionProcess,
  ownsDarwinSession,
} from "./session-process";
import { SupervisorError } from "./types";

export const SESSION_PROCESS_GATE_PATH = fileURLToPath(
  new URL("./session-process-gate.mjs", import.meta.url),
);
const SAFE_CAUSE_TOKEN = /^[A-Za-z_][A-Za-z0-9_]{0,63}$/;
const gateFailureSchema = z
  .object({
    version: z.literal(1),
    stage: z.literal("spawn"),
    causeChain: z
      .array(
        z
          .object({
            name: z.string().regex(SAFE_CAUSE_TOKEN),
            code: z
              .union([
                z.number().int().safe(),
                z
                  .string()
                  .regex(/^(?:[A-Za-z_][A-Za-z0-9_]{0,63}|[0-9A-Z]{5})$/),
              ])
              .optional(),
            syscall: z.string().regex(SAFE_CAUSE_TOKEN).optional(),
            signal: z.string().regex(SAFE_CAUSE_TOKEN).optional(),
          })
          .strict(),
      )
      .max(4),
  })
  .strict();

/** Trusted bootstrap cannot execute adapter-supplied Node preload hooks before registration. */
export function sessionGateEnvironment(): Record<string, string> {
  return Object.fromEntries(
    [
      "PATH",
      "HOME",
      "USERPROFILE",
      "APPDATA",
      "LOCALAPPDATA",
      "PATHEXT",
      "SYSTEMROOT",
      "SystemRoot",
      "WINDIR",
      "TEMP",
      "TMP",
      "MAISTER_WINDOWS_NATIVE",
      "TMPDIR",
      "LANG",
      "LC_ALL",
      "TZ",
      "MAISTER_TEST_WORKTREE_INVOCATION_ID",
      "MAISTER_TEST_PROCESS_LEDGER",
      "MAISTER_TEST_PROCESS_OWNER",
      "MAISTER_TEST_PROCESS_PARENT",
    ].flatMap((key) =>
      typeof process.env[key] === "string" ? [[key, process.env[key]]] : [],
    ),
  );
}

/** Register the exact native group durably before the gate may become an adapter. */
export function startGatedSessionProcess(
  input: Readonly<{
    child: ChildProcess;
    record: SessionRecord;
    state: HostState;
    registry: SessionRegistry;
    binary: string;
    arguments: readonly string[];
    environment: NodeJS.ProcessEnv;
    logger: Logger;
  }>,
): Promise<void> {
  const { child, record, state, registry } = input;

  if (
    record.isolationExpiresAt !== undefined ||
    state.isolation.getCommand(record.createdByCommandId)
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Protected sessions require their native isolation gate",
      { details: { reason: "isolation_unavailable" } },
    );
  if (!child.pid || record.processGroup !== child.pid)
    throw new SupervisorError(
      "SPAWN",
      "The session gate has no registered native process group",
    );
  const pid = child.pid;
  const register = (processOwnerToken?: string): void => state.registerSessionProcess({
    commandId: record.createdByCommandId,
    runId: record.runId,
    assignmentId: record.assignmentId,
    epoch: record.assignmentEpoch,
    hostSessionId: record.sessionId,
    processGroup: pid,
    processOwnerToken,
  });
  if (process.platform !== "win32") register();

  return new Promise<void>((resolve, reject) => {
    let authorized = false;
    const finish = (error?: unknown): void => {
      clearTimeout(timer);
      child.off("message", onMessage);
      child.off("disconnect", onDisconnect);
      child.off("exit", onExit);
      // Before ready, no execute message could have authorized a Windows adapter.
      // Only the gate child needs to exit. A missing token after authorization is never sufficient.
      if (error && process.platform === "win32" && !authorized && !record.processOwnerToken)
        delete record.processGroup;
      if (error) reject(error);
      else resolve();
    };
    const onDisconnect = (): void =>
      finish(
        new SupervisorError(
          "SPAWN",
          "Session gate disconnected before confirmed adapter startup",
        ),
      );
    const onExit = (): void =>
      finish(
        new SupervisorError(
          "SPAWN",
          "Session gate exited before adapter startup",
        ),
      );
    const onMessage = (message: unknown): void => {
      if (!message || typeof message !== "object" || !("kind" in message))
        return;
      if (message.kind === "execution_failed") {
        const parsed = gateFailureSchema.safeParse(
          "failure" in message ? message.failure : null,
        );

        return finish(
          new SupervisorError(
            "SPAWN",
            "Adapter executable failed before its ACP handshake; inspect safe spawn diagnostics",
            {
              details: parsed.success
                ? { sessionCreateFailure: parsed.data }
                : undefined,
            },
          ),
        );
      }
      if (
        message.kind === "execution_started" &&
        authorized &&
        "adapterPid" in message &&
        Number.isSafeInteger(message.adapterPid) &&
        Number(message.adapterPid) > 0
      ) {
        record.adapterPid = Number(message.adapterPid);

        return finish();
      }
      if (message.kind !== "ready" || authorized) return;
      if (process.platform === "win32") {
        const token = "processOwnerToken" in message ? message.processOwnerToken : undefined;
        if (typeof token !== "string" || !/^[a-f0-9]{32}$/u.test(token)) {
          finish(new SupervisorError("SPAWN", "The Windows session gate did not prove Job Object ownership"));
          return;
        }
        // Cleanup needs the witness even if the fence changed or registration fails.
        record.processOwnerToken = token;
      }
      const current = state.getFence(record.runId);
      const owner = registry.get(record.sessionId);

      if (
        current?.epoch !== record.assignmentEpoch ||
        current.assignmentId !== record.assignmentId ||
        owner?.child !== child ||
        owner.intentionalShutdown ||
        record.outputTeardownStarted
      ) {
        return finish(
          new SupervisorError(
            "FENCED",
            "Session gate belongs to a superseded or released owner",
            {
              details: {
                reason: "assignment_fenced",
                runId: record.runId,
                commandEpoch: record.assignmentEpoch,
              },
            },
          ),
        );
      }
      if (process.platform === "win32") {
        try {
          register(record.processOwnerToken);
        } catch (error) {
          finish(error);
          return;
        }
      }
      authorized = true;
      child.send(
        {
          kind: "execute",
          binary: input.binary,
          arguments: input.arguments,
          environment: Object.fromEntries(
            Object.entries(input.environment).filter(
              (entry): entry is [string, string] =>
                typeof entry[1] === "string",
            ),
          ),
        },
        (error) => {
          if (error) finish(error);
        },
      );
    };
    const timeoutMs = DEFAULT_ACP_HANDSHAKE_TIMEOUT_MS;
    const timer = setTimeout(() => {
      input.logger.warn(
        {
          runId: record.runId,
          commandId: record.createdByCommandId,
          waitingFor: authorized ? "adapter_spawn" : "gate_ready",
          timeoutMs,
        },
        "session-gate-handoff-timed-out",
      );
      finish(
        new SupervisorError(
          "EXECUTOR_UNAVAILABLE",
          "Session gate did not complete its bounded startup handoff",
        ),
      );
    }, timeoutMs);

    child.on("message", onMessage);
    child.once("disconnect", onDisconnect);
    child.once("exit", onExit);
  });
}

function processOwnershipRefusal(
  obligation: SessionProcessObligation,
  context: HostProcessContext,
): SupervisorError {
  return new SupervisorError(
    "EXECUTOR_UNAVAILABLE",
    obligation.processGroup === null
      ? "This Run has pre-upgrade or interrupted unproven process ownership; reboot the host OS after upgrade, then retry reconciliation"
      : obligation.pidNamespace !== context.pidNamespace
        ? "This Run belongs to another PID namespace; restore the original namespace for reconciliation or reboot the host OS before retrying"
        : "This Run still has an unconfirmed process group from its original owner; wait for that group to retire before retrying",
    {
      details: {
        reason: "session_process_owner_unconfirmed",
        runId: obligation.runId,
        ...(obligation.hostSessionId
          ? { sessionId: obligation.hostSessionId }
          : {}),
        commandEpoch: obligation.epoch,
        stage: "process_exit",
      },
    },
  );
}

export function matchesNativeOwner(
  state: HostState,
  scope: IsolationProcessScope,
  obligation: SessionProcessObligation,
  entry: RegistryEntry,
): boolean {
  const { child, record } = entry;

  return (
    isOwnedDarwinSessionProcess(child) &&
    ownsDarwinSession(child, record) &&
    child.owner.executionId === scope.execution_id &&
    child.owner.nativeScopeKey === scope.native_scope_key &&
    child.owner.nativeWitnessJson === scope.native_witness_json &&
    child.owner.hostSessionId === obligation.hostSessionId &&
    child.owner.commandId === obligation.commandId &&
    child.owner.runId === obligation.runId &&
    child.owner.assignmentId === obligation.assignmentId &&
    child.owner.epoch === obligation.epoch &&
    scope.owner_kind === "acp_session" &&
    scope.driver ===
      (record.purpose === "project_agent_conversation"
        ? "linux_bwrap"
        : "darwin_seatbelt") &&
    scope.command_id === obligation.commandId &&
    scope.session_process_command_id === obligation.commandId &&
    scope.run_id === obligation.runId &&
    scope.assignment_id === obligation.assignmentId &&
    scope.epoch === obligation.epoch &&
    scope.os_boot_identity === obligation.osBootIdentity &&
    scope.pid_namespace === obligation.pidNamespace &&
    scope.workspace_handle === child.owner.workspaceId &&
    scope.workspace_generation === child.owner.workspaceGeneration &&
    scope.physical_key === child.owner.physicalKey &&
    scope.physical_generation === child.owner.physicalGeneration &&
    scope.request_digest === child.owner.requestDigest &&
    scope.capability_digest === child.owner.capabilityDigest &&
    scope.policy_digest === child.owner.policyDigest &&
    scope.authority_digest === child.owner.authorityDigest &&
    scope.host_key === state.hostKey &&
    scope.store_id === state.storeId &&
    scope.supervisor_boot_id === state.bootId
  );
}

/** Protected exit observes durable native retirement. Legacy exit still proves whole-group absence. */
export function retireExitedSessionProcess(
  state: HostState,
  entry: RegistryEntry,
): boolean {
  const { child, record } = entry;
  const scope = state.isolation.getCommand(record.createdByCommandId);
  const obligation = state
    .sessionProcessesForRun(record.runId)
    .find((candidate) => candidate.commandId === record.createdByCommandId);

  if (scope)
    return (
      scope.phase === "retired" &&
      obligation?.phase === "released" &&
      matchesNativeOwner(state, scope, obligation, entry) &&
      child.exitCode !== null
    );
  if (
    isOwnedDarwinSessionProcess(child) ||
    record.isolationExpiresAt !== undefined
  )
    return false;
  const context = readHostProcessContext();

  if (
    !obligation ||
    obligation.phase !== "registered" ||
    (child.exitCode === null && child.signalCode === null) ||
    !record.processGroup ||
    child.pid !== record.processGroup ||
    obligation.hostSessionId !== record.sessionId ||
    obligation.assignmentId !== record.assignmentId ||
    obligation.epoch !== record.assignmentEpoch ||
    obligation.processGroup !== record.processGroup ||
    obligation.osBootIdentity !== context.osBootIdentity ||
    obligation.pidNamespace !== context.pidNamespace ||
    record.processContext?.osBootIdentity !== context.osBootIdentity ||
    record.processContext?.pidNamespace !== context.pidNamespace ||
    obligation.processOwnerToken !== (record.processOwnerToken ?? null) ||
    processGroupAbsent(record.processGroup, record.processOwnerToken) !== true
  )
    return false;

  state.releaseSessionProcess(obligation.commandId, new Date().toISOString());

  return true;
}

/** A protected obligation always needs its retained native owner or a durable retirement proof. */
export async function reconcileRunSessionProcesses(
  state: HostState,
  registry: SessionRegistry,
  runId: string,
): Promise<void> {
  state.retireIsolationScopesFromPriorOsBoot();
  state.releaseSessionProcessesFromPriorBoot();
  const context = readHostProcessContext();

  for (const obligation of state.sessionProcessesForRun(runId)) {
    const scope = state.isolation.getCommand(obligation.commandId);

    if (
      obligation.phase === "released" &&
      (!scope || scope.phase === "retired")
    ) {
      state.recoverReleasedSessionProcess(obligation.commandId);
      continue;
    }
    const entry = obligation.hostSessionId
      ? registry.get(obligation.hostSessionId)
      : undefined;

    if (scope) {
      if (
        obligation.phase === "registered" &&
        (scope.phase === "registered" || scope.phase === "applied") &&
        entry && matchesNativeOwner(state, scope, obligation, entry) &&
        entry.child.exitCode === null
      )
        continue;
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "The original native isolation scope still holds this session",
        {
          details: {
            reason: "session_process_owner_unconfirmed",
            runId,
            ...(obligation.hostSessionId
              ? { sessionId: obligation.hostSessionId }
              : {}),
            commandEpoch: obligation.epoch,
            stage: "process_exit",
          },
        },
      );
    }
    if (
      obligation.processGroup === null ||
      obligation.osBootIdentity !== context.osBootIdentity ||
      obligation.pidNamespace !== context.pidNamespace
    )
      throw processOwnershipRefusal(obligation, context);
    if (
      entry &&
      (isOwnedDarwinSessionProcess(entry.child) ||
        entry.record.isolationExpiresAt !== undefined)
    )
      throw processOwnershipRefusal(obligation, context);
    const exact =
      entry &&
      entry.record.createdByCommandId === obligation.commandId &&
      entry.record.runId === runId &&
      entry.record.assignmentId === obligation.assignmentId &&
      entry.record.assignmentEpoch === obligation.epoch &&
      entry.record.processGroup === obligation.processGroup &&
      (entry.record.processOwnerToken ?? null) === obligation.processOwnerToken;

    if (
      exact &&
      entry.child.exitCode === null &&
      entry.child.signalCode === null
    )
      continue;
    if (exact && !(await waitForChildExit(entry, 0)))
      throw processOwnershipRefusal(obligation, context);
    const observed = await inspectProcessGroup(obligation.processGroup, 5_000, obligation.processOwnerToken ?? undefined);

    if (observed.state !== "retired")
      throw processOwnershipRefusal(obligation, context);
    state.releaseSessionProcess(obligation.commandId, new Date().toISOString());
    state.recoverReleasedSessionProcess(obligation.commandId);
  }

  // Unregistered (session_process_command_id IS NULL) non-retired acp_session
  // scopes from a prior supervisor boot or already placed in held must still
  // block replacement admission and inventory until physically retired.
  for (const scope of state.unretiredAcpScopesForRun(runId)) {
    if (
      scope.session_process_command_id === null &&
      (scope.phase === "held" || scope.supervisor_boot_id !== state.bootId)
    ) {
      throw new SupervisorError(
        "EXECUTOR_UNAVAILABLE",
        "The original native isolation scope still holds this session",
        {
          details: {
            reason: "session_process_owner_unconfirmed",
            runId,
            ...(scope.epoch !== null ? { commandEpoch: scope.epoch } : {}),
            stage: "process_exit",
          },
        },
      );
    }
  }
}

/** Startup observations are bounded; unproven owners remain scoped obligations, not global admission failures. */
export async function recoverSessionProcessesOnBoot(
  state: HostState,
  registry: SessionRegistry,
): Promise<void> {
  state.retireIsolationScopesFromPriorOsBoot();
  state.releaseSessionProcessesFromPriorBoot();
  const runs = [
    ...new Set(
      state
        .pendingSessionProcesses()
        .slice(0, 32)
        .map((obligation) => obligation.runId),
    ),
  ];

  for (let index = 0; index < runs.length; index += 4) {
    const results = await Promise.allSettled(
      runs
        .slice(index, index + 4)
        .map((runId) => reconcileRunSessionProcesses(state, registry, runId)),
    );

    for (const result of results) {
      if (
        result.status === "rejected" &&
        !(
          result.reason instanceof SupervisorError &&
          result.reason.details?.reason === "session_process_owner_unconfirmed"
        )
      )
        throw result.reason;
    }
  }
}
