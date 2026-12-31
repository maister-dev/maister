import type { IsolationTarget } from "../../runtime/execution-isolation";
import type { HostState } from "./host-state";
import type { IsolationProcessScope } from "./isolation-store";
import type { RegistryEntry } from "./registry";
import type { DarwinOwnedSessionTransport } from "./session-process-transport";

import { canonicalCommandJson } from "../../runtime/command-json";

import { workspaceIsolationKey } from "./isolation-store";
import {
  UnsettledSessionCreateError,
  UnstartedSessionProcessError,
} from "./session-create-outcome";
import { isSupervisorError, SupervisorError } from "./types";

type ProtectedSpawnAddress = Readonly<{
  driver?: IsolationProcessScope["driver"];
  state: HostState;
  target: IsolationTarget;
  sessionId: string;
  commandId: string;
  runId: string;
  assignmentId: string;
  epoch: number;
  cwd: string;
  policyDigest: string;
  authorityDigest: string;
  expiresAt: string;
}>;

function unavailable(message: string): never {
  throw new SupervisorError("PRECONDITION", message, {
    details: { reason: "isolation_unavailable" },
  });
}

/** Require the accepted owner immediately before entering the native launch hook. */
export function assertProtectedSpawnOwner(
  address: ProtectedSpawnAddress,
  phase: "pending" | "registered",
): IsolationProcessScope {
  const { state, target, commandId, runId, assignmentId, epoch } = address;
  const scope = state.isolation.getCommand(commandId);
  const fence = state.getFence(runId);
  const receipt = state.getReceipt(commandId);
  const workspace = target.workspace && state.getWorkspace(target.workspace.id);
  const execution =
    target.workspace && state.getWorkspaceExecutionState(target.workspace.id);
  const expiresAt = Date.parse(address.expiresAt);

  if (fence?.assignmentId !== assignmentId || fence.epoch !== epoch)
    throw new SupervisorError(
      "FENCED",
      "The protected session assignment was superseded",
      {
        details: { reason: "assignment_fenced", runId, commandEpoch: epoch },
      },
    );

  if (
    !Number.isFinite(expiresAt) ||
    expiresAt <= Date.now() ||
    !scope ||
    scope.phase !== phase ||
    scope.owner_kind !== "acp_session" ||
    scope.driver !== (address.driver ?? "darwin_seatbelt") ||
    scope.run_id !== runId ||
    scope.assignment_id !== assignmentId ||
    scope.epoch !== epoch ||
    scope.host_key !== target.hostKey ||
    state.hostKey !== target.hostKey ||
    scope.store_id !== target.storeId ||
    state.storeId !== target.storeId ||
    scope.supervisor_boot_id !== target.bootId ||
    state.bootId !== target.bootId ||
    scope.capability_digest !== target.capabilityDigest ||
    scope.policy_digest !== address.policyDigest ||
    scope.authority_digest !== address.authorityDigest ||
    receipt?.phase !== "accepted" ||
    receipt.kind !== "session.create" ||
    receipt.runId !== runId ||
    receipt.assignmentId !== assignmentId ||
    receipt.epoch !== epoch ||
    receipt.hostKey !== state.hostKey ||
    receipt.requestDigest !== scope.request_digest ||
    (receipt.hostSessionId !== null &&
      receipt.hostSessionId !== address.sessionId) ||
    !state.producerWalletOpen(commandId) ||
    !workspace ||
    workspace.runId !== runId ||
    workspace.releasedAt !== null ||
    workspace.realPath !== address.cwd ||
    scope.workspace_handle !== target.workspace?.id ||
    scope.workspace_generation !== target.workspace?.generation ||
    scope.physical_key !== workspaceIsolationKey(workspace.realPath) ||
    scope.physical_generation !== target.workspace?.generation ||
    state.isolation.hasOtherWorkspaceHold(
      scope.physical_key,
      scope.execution_id,
    ) ||
    state.hasActiveWorkspaceWorkload(scope.physical_key, {
      realPath: workspace.realPath,
    }) ||
    state.hasActiveSessionProcessForWorkspace(workspace.realPath, commandId) ||
    execution?.generation !== target.workspace?.generation ||
    execution?.operationClaimId !== null
  )
    return unavailable(
      "The accepted protected session owner or workspace is unavailable",
    );

  return scope;
}

/** A foreign scope is never consumed, stopped or disposed by this create. */
export function ownsProtectedTransport(
  scope: IsolationProcessScope,
  transport: DarwinOwnedSessionTransport,
): boolean {
  const { reservation } = transport.registration;
  const { owner } = reservation;

  return (
    owner.kind === "acp_session" &&
    owner.commandId === scope.command_id &&
    owner.runId === scope.run_id &&
    owner.assignmentId === scope.assignment_id &&
    owner.epoch === scope.epoch &&
    reservation.executionId === scope.execution_id &&
    reservation.driver === scope.driver &&
    reservation.capabilityDigest === scope.capability_digest &&
    reservation.policyDigest === scope.policy_digest &&
    reservation.authorityDigest === scope.authority_digest &&
    reservation.requestDigest === scope.request_digest &&
    reservation.workspace?.handle === scope.workspace_handle &&
    reservation.workspace?.generation === scope.workspace_generation &&
    reservation.physical?.key === scope.physical_key &&
    reservation.physical?.generation === scope.physical_generation
  );
}

export function assertProtectedSpawnRegistration(
  address: ProtectedSpawnAddress,
  transport: DarwinOwnedSessionTransport,
): void {
  const scope = assertProtectedSpawnOwner(address, "registered");
  const { state, runId, sessionId, commandId } = address;
  const { registration, workerPid } = transport.registration;
  const process = state
    .sessionProcessesForRun(runId)
    .find((row) => row.commandId === commandId);

  if (
    !ownsProtectedTransport(scope, transport) ||
    registration.executionId !== scope.execution_id ||
    registration.capabilityDigest !== scope.capability_digest ||
    registration.policyDigest !== scope.policy_digest ||
    registration.requestDigest !== scope.request_digest ||
    scope.session_process_command_id !== commandId ||
    scope.native_scope_key !== registration.witness.scopeKey ||
    scope.native_witness_json !== canonicalCommandJson(registration.witness) ||
    process?.phase !== "registered" ||
    process.hostSessionId !== sessionId ||
    process.processGroup !== workerPid ||
    process.osBootIdentity !== scope.os_boot_identity ||
    process.pidNamespace !== scope.pid_namespace ||
    transport.io.destroyed ||
    transport.io.readableEnded ||
    transport.io.writableEnded ||
    transport.stderr.destroyed
  )
    return unavailable(
      "Native registration or streams do not match the accepted protected session",
    );
}

/** Preserve the original durable owner until the native scope proves retirement. */
export async function rejectProtectedSpawn(input: {
  state: HostState;
  scope: IsolationProcessScope;
  sessionId: string;
  runId: string;
  killGraceMs: number;
  transport: DarwinOwnedSessionTransport | undefined;
  retainedSession: RegistryEntry | null;
  cause: unknown;
}): Promise<never> {
  const { state, scope, transport } = input;
  const failures = [input.cause];

  if (transport) {
    try {
      transport.stop();
    } catch (error) {
      failures.push(error);
    }
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        transport.waitForRetirement(),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(new Error("Protected spawn retirement timed out")),
            Math.max(1, input.killGraceMs),
          );
        }),
      ]);
    } catch (error) {
      failures.push(error);
    } finally {
      clearTimeout(timer);
    }
    let disposeTimer: ReturnType<typeof setTimeout> | undefined;

    try {
      await Promise.race([
        transport.dispose(),
        new Promise<never>((_resolve, reject) => {
          disposeTimer = setTimeout(
            () => reject(new Error("Protected spawn dispose timed out")),
            Math.max(1, input.killGraceMs),
          );
          disposeTimer.unref();
        }),
      ]);
    } catch (error) {
      failures.push(error);
    } finally {
      clearTimeout(disposeTimer);
    }
  }
  let current: IsolationProcessScope | null = null;

  try {
    current = state.isolation.get(scope.execution_id);
  } catch (error) {
    failures.push(error);
  }
  const cause =
    failures.length === 1
      ? input.cause
      : new AggregateError(
          failures,
          "Protected session startup and cleanup failed",
          { cause: input.cause },
        );

  if (current?.phase === "retired") {
    if (current.retirement_kind === "no_start")
      throw new UnstartedSessionProcessError(cause);
    throw new SupervisorError(
      isSupervisorError(input.cause) ? input.cause.code : "SPAWN",
      "The protected launcher failed before the ACP handshake and confirmed retirement",
      {
        cause,
        details: {
          ...(isSupervisorError(input.cause) ? input.cause.details : {}),
          sessionCreateQuiescence: { version: 1, process: "terminated" },
        },
      },
    );
  }
  try {
    state.isolation.hold({
      executionId: scope.execution_id,
      capabilityDigest: scope.capability_digest,
      policyDigest: scope.policy_digest,
      requestDigest: scope.request_digest,
      reason: "scope_unverified",
      nextRetryAt: new Date().toISOString(),
    });
  } catch (error) {
    failures.push(error);
  }
  throw new UnsettledSessionCreateError({
    runId: input.runId,
    sessionId: input.sessionId,
    stage: "process_exit",
    failureStage: "spawn",
    killGraceMs: input.killGraceMs,
    retainedSession: input.retainedSession,
    cause:
      failures.length === 1
        ? input.cause
        : new AggregateError(
            failures,
            "Protected session startup or hold failed",
            { cause: input.cause },
          ),
  });
}
