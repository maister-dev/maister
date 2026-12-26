import type { Readable, Writable } from "node:stream";
import type { FacadeLauncher } from "./darwin-owned-mcp";
import type { HostState } from "./host-state";
import type {
  IsolationMcpFacadeRegistration,
  IsolationMcpFacadeReservation,
} from "./isolation-mcp-facade-store";
import type { ProtectedMcpAuthority } from "./protected-mcp-authority";

import { randomUUID } from "node:crypto";

import { workspaceEvidenceDigest } from "../../runtime/workspace-prepare";

import { protectedMcpUnavailable } from "./protected-mcp-authority";

type NativeWitness = IsolationMcpFacadeRegistration["witness"];

export type NativeProtectedFacadeStart = (
  input: Readonly<{
    executionId: string;
    authority: ProtectedMcpAuthority;
    signal: AbortSignal;
    /** The trusted native gate must call register before releasing the worker. */
    register: (witness: NativeWitness, workerPid: number) => void;
    recordRetirement: (
      proof: Readonly<
        | {
            kind: "scope_empty";
            nativeScopeKey: string;
            retirementDigest: string;
          }
        | { kind: "no_start"; retirementDigest: string }
      >,
    ) => void;
    /** Only when the trusted starter proves bootstrap was never attempted. */
    recordPreflightNoStart: () => void;
    hold: () => void;
    assertReleaseAuthority: () => void;
  }>,
) => Promise<
  Readonly<{
    witness: NativeWitness;
    stdin: Writable;
    stdout: Readable;
    signal: AbortSignal;
    /** Confirm native scope retirement independently from stdout and process exit. */
    retire: () => Promise<void>;
  }>
>;

/** Pass this reservation to the same accepted-receipt transaction as the parent. */
export function protectedMcpFacadeReservation(
  input: Readonly<{
    parentExecutionId: string;
    authorityDigest: string;
    hostSessionId: string;
    expiresAt: string;
  }>,
): IsolationMcpFacadeReservation {
  return { ...input, executionId: randomUUID() };
}

/** The caller has proved that it never entered the native companion launcher. */
export function retireUnstartedProtectedMcpFacade(
  state: HostState,
  reservation: IsolationMcpFacadeReservation,
): void {
  const child = state.isolationMcpFacades.get(reservation.parentExecutionId);
  if (
    !child || child.execution_id !== reservation.executionId ||
    child.authority_digest !== reservation.authorityDigest ||
    child.host_session_id !== reservation.hostSessionId
  )
    throw protectedMcpUnavailable();
  if (child.phase === "retired" && child.retirement_kind === "no_start") return;
  if (child.phase !== "pending") throw protectedMcpUnavailable();
  state.isolationMcpFacades.retire({
    parentExecutionId: reservation.parentExecutionId,
    executionId: reservation.executionId,
    authorityDigest: reservation.authorityDigest,
    kind: "no_start",
    retirementDigest: workspaceEvidenceDigest({
      protocol: "protected-mcp-facade-before-native.v1",
      ...reservation,
    }),
  });
}

function exactCompanion(state: HostState, authority: ProtectedMcpAuthority) {
  const child = state.isolationMcpFacades.get(
    authority.reservation.executionId,
  );
  const target = authority.intent.target;

  if (
    !child ||
    child.authority_digest !== authority.intent.authorityDigest ||
    child.host_session_id !== authority.hostSessionId ||
    child.expires_at !== authority.intent.expiresAt ||
    child.host_key !== target.hostKey ||
    child.store_id !== target.storeId ||
    child.supervisor_boot_id !== target.bootId ||
    child.driver !== "darwin_seatbelt"
  )
    throw protectedMcpUnavailable();

  return child;
}

/** Durable wrapper for a trusted native gate. It never starts a process from a request field. */
export function durableDarwinFacadeLauncher(
  state: HostState,
  startNative: NativeProtectedFacadeStart,
): FacadeLauncher {
  return async ({ authority, workloadScopeKey, signal }) => {
    const child = exactCompanion(state, authority);

    if (
      child.phase !== "pending" ||
      !authority.isRegisteredScope(workloadScopeKey)
    )
      throw protectedMcpUnavailable();

    const proof = {
      parentExecutionId: child.parent_execution_id,
      executionId: child.execution_id,
      authorityDigest: child.authority_digest,
    };
    let registered: NativeWitness | undefined;

    function assertReleaseAuthority(): void {
      signal.throwIfAborted();
      const current = exactCompanion(state, authority);

      if (
        !authority.isRegisteredScope(workloadScopeKey) ||
        !registered ||
        current.phase !== "registered" ||
        current.native_scope_key !== registered.scopeKey
      )
        throw protectedMcpUnavailable();
    }

    function hold(cause: unknown): never {
      try {
        if (exactCompanion(state, authority).phase !== "retired")
          state.isolationMcpFacades.hold(proof);
      } catch (error) {
        throw new AggregateError(
          [cause, error],
          "Protected MCP launch and durable hold failed",
        );
      }
      throw cause;
    }

    function recordNoStart(
      reason: "launch-not-called" | "native-preflight-refused",
    ): void {
      if (registered || exactCompanion(state, authority).phase !== "pending")
        throw protectedMcpUnavailable();
      state.isolationMcpFacades.retire({
        ...proof,
        kind: "no_start",
        retirementDigest: workspaceEvidenceDigest({
          protocol: "darwin-native-mcp-facade-preflight.v1",
          ...proof,
          target: authority.intent.target,
          reason,
        }),
      });
    }

    try {
      if (signal.aborted) {
        recordNoStart("launch-not-called");
        signal.throwIfAborted();
      }
      const native = await startNative({
        executionId: child.execution_id,
        authority,
        signal,
        register(witness, workerPid) {
          signal.throwIfAborted();
          if (
            registered ||
            witness.scopeKey === workloadScopeKey ||
            !authority.isRegisteredScope(workloadScopeKey)
          )
            throw protectedMcpUnavailable();
          state.isolationMcpFacades.register({ ...proof, witness, workerPid });
          registered = Object.freeze({ ...witness });
        },
        assertReleaseAuthority,
        recordPreflightNoStart: () => recordNoStart("native-preflight-refused"),
        recordRetirement(evidence) {
          state.isolationMcpFacades.retire({ ...proof, ...evidence });
        },
        hold() {
          if (exactCompanion(state, authority).phase !== "retired")
            state.isolationMcpFacades.hold(proof);
        },
      });
      const scopeKey = registered?.scopeKey;

      if (
        !scopeKey ||
        native.witness.scopeKey !== scopeKey ||
        native.witness.monitorPid !== registered?.monitorPid
      )
        throw protectedMcpUnavailable();

      return Object.freeze({
        scopeKey,
        parentExecutionId: proof.parentExecutionId,
        stdin: native.stdin,
        stdout: native.stdout,
        signal: native.signal,
        async retire() {
          try {
            await native.retire();
            const settled = exactCompanion(state, authority);

            if (
              settled.phase !== "retired" ||
              settled.retirement_kind !== "scope_empty" ||
              settled.native_scope_key !== scopeKey
            )
              throw protectedMcpUnavailable();

            return { scopeKey, reason: "scope_empty" as const };
          } catch (cause) {
            return hold(cause);
          }
        },
      });
    } catch (cause) {
      return hold(cause);
    }
  };
}
