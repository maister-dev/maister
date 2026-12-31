import type { ChildProcess } from "node:child_process";
import type { Socket } from "node:net";
import type { Logger } from "pino";
import type { DarwinOwnedSessionTransport } from "./session-process-transport";
import type { SessionRecord } from "./types";

import { conversationSafeLogFields, PRIVATE_CONVERSATION_PURPOSE } from "./private-log-fields";
import { EventEmitter } from "node:events";
import { Writable } from "node:stream";

import { canonicalCommandJson } from "../../runtime/command-json";
import { safeErrorCauseChain } from "../../runtime/safe-error-cause";

import { SupervisorError } from "./types";

type ExitListener = (
  code: number | null,
  signal: NodeJS.Signals | null,
) => void;
type DarwinSessionOwner = Readonly<{
  hostSessionId: string;
  commandId: string;
  runId: string;
  assignmentId: string;
  epoch: number;
  workspaceId: string;
  workspaceGeneration: number;
  executionId: string;
  nativeScopeKey: string;
  nativeWitnessJson: string;
  physicalKey: string;
  physicalGeneration: number;
  requestDigest: string;
  capabilityDigest: string;
  policyDigest: string;
  authorityDigest: string;
}>;

export type OwnedDarwinSessionProcess = Readonly<{
  kind: "darwin_owned";
  owner: DarwinSessionOwner;
  stdin: Writable;
  stdout: Socket;
  stderr: Socket;
  pid: number;
  exitCode: number | null;
  signalCode: null;
  killed: boolean;
  once(event: "exit", listener: ExitListener): void;
  off(event: "exit", listener: ExitListener): void;
  requestStop(): void;
}>;

export type SessionProcess = ChildProcess | OwnedDarwinSessionProcess;

export function isOwnedDarwinSessionProcess(
  child: SessionProcess,
): child is OwnedDarwinSessionProcess {
  return "kind" in child && child.kind === "darwin_owned";
}

export function ownsDarwinSession(
  child: OwnedDarwinSessionProcess,
  record: SessionRecord,
): boolean {
  const { owner } = child;

  return (
    owner.hostSessionId === record.sessionId &&
    owner.commandId === record.createdByCommandId &&
    owner.runId === record.runId &&
    owner.assignmentId === record.assignmentId &&
    owner.epoch === record.assignmentEpoch &&
    owner.workspaceId === record.executionWorkspaceId &&
    owner.workspaceGeneration === record.workspaceGeneration
  );
}

/** An isolated session's stdio is live before its only authoritative exit witness. */
export function createOwnedDarwinSessionProcess(
  transport: DarwinOwnedSessionTransport,
  hostSessionId: string,
  logger: Logger,
  driver: "darwin_seatbelt" | "linux_bwrap" = "darwin_seatbelt",
): OwnedDarwinSessionProcess {
  const { reservation, registration, workerPid } = transport.registration;
  const { owner: accepted, workspace, physical } = reservation;

  if (
    accepted.kind !== "acp_session" ||
    reservation.driver !== driver ||
    registration.witness.driver !== driver ||
    !workspace ||
    !physical ||
    reservation.executionId !== registration.executionId ||
    reservation.capabilityDigest !== registration.capabilityDigest ||
    reservation.policyDigest !== registration.policyDigest ||
    reservation.requestDigest !== registration.requestDigest
  )
    throw new SupervisorError(
      "PRECONDITION",
      "Darwin process lacks its original owned scope registration",
    );

  const owner: DarwinSessionOwner = Object.freeze({
    hostSessionId,
    commandId: accepted.commandId,
    runId: accepted.runId,
    assignmentId: accepted.assignmentId,
    epoch: accepted.epoch,
    workspaceId: workspace.handle,
    workspaceGeneration: workspace.generation,
    executionId: registration.executionId,
    nativeScopeKey: registration.witness.scopeKey,
    nativeWitnessJson: canonicalCommandJson(registration.witness),
    physicalKey: physical.key,
    physicalGeneration: physical.generation,
    requestDigest: registration.requestDigest,
    capabilityDigest: registration.capabilityDigest,
    policyDigest: registration.policyDigest,
    authorityDigest: reservation.authorityDigest,
  });
  const events = new EventEmitter<{ exit: Parameters<ExitListener> }>();
  let exitCode: number | null = null;
  let stopRequested = false;

  void transport
    .waitForRetirement()
    .then(
      (terminal) => {
        exitCode = terminal.exitCode;
        events.emit("exit", terminal.exitCode, terminal.signal);
      },
      (error: unknown) => {
        logger.warn(
          conversationSafeLogFields(driver === "linux_bwrap" ? PRIVATE_CONVERSATION_PURPOSE : undefined, {
            commandId: owner.commandId,
            sessionId: hostSessionId,
            causeChain: safeErrorCauseChain(error),
          }),
          "owned-darwin-session-retirement-unconfirmed",
        );
        events.emit("exit", null, null);
      },
    )
    .finally(() => transport.dispose())
    .catch((error: unknown) => {
      logger.error(
        conversationSafeLogFields(driver === "linux_bwrap" ? PRIVATE_CONVERSATION_PURPOSE : undefined, {
          commandId: owner.commandId,
          sessionId: hostSessionId,
          causeChain: safeErrorCauseChain(error),
        }),
        "owned-darwin-session-cleanup-failed",
      );
    });

  // ACP owns this write endpoint. Destroying it must leave the shared socket
  // readable until the native retirement observer has seen stdout EOF.
  const stdin = new Writable({
    write(chunk: Buffer, _encoding: BufferEncoding, callback): void {
      transport.io.write(chunk, callback);
    },
    final(callback): void {
      transport.io.end(callback);
    },
  });

  return {
    kind: "darwin_owned",
    owner,
    pid: workerPid,
    stdin,
    stdout: transport.io,
    stderr: transport.stderr,
    get exitCode() {
      return exitCode;
    },
    signalCode: null,
    get killed() {
      return stopRequested;
    },
    once(event, listener) {
      events.once(event, listener);
    },
    off(event, listener) {
      events.off(event, listener);
    },
    requestStop() {
      if (stopRequested || exitCode !== null) return;
      stopRequested = true;
      transport.stop();
    },
  };
}
