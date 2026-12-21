import type { ProjectOperationRelay } from "../../../../runtime/execution-host-project-operation";
import { projectWorkloadControl, checkedProjectRelayReply } from "../project-operations";
import type { ProjectRunnerCheckRelay } from "../../../../runtime/execution-host-runner-check";
import type {
  CompanyBindingRelay,
  CompanyBindingRequest,
  CompanyFacadeProbeRelay,
  CompanyFacadeProbeRequest,
  CompanyRunnerCheckRelay,
  CompanyRunnerCheckRequest,
} from "../../../../runtime/execution-host-company-binding";
import { COMPANY_EXECUTION_CAPABILITY } from "../../../../runtime/execution-host-company-binding";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { ExecutionCommand } from "@/lib/db/schema";
import type { Db } from "@/lib/execution-host/db";
import type {
  ActiveDeliveryLease,
  WssAttachment,
} from "@/lib/execution-host/enrollment/session-lease";
import type { Client } from "pg";
import type {
  CommandRetirementAck,
  CommandRetirementRequest,
  DeleteSessionOutcome,
  InputDeliveryResult,
  RuntimeObjectContentStream,
  RuntimeObjectMetadata,
  RuntimeObjectReadOptions,
} from "@/lib/execution-host/contracts";
import type {
  ObjectTransferOffer,
  ObjectWindowAck,
  ObjectWindowOffer,
} from "../../../../runtime/execution-host-object-transfer";
import type {
  CreateSessionResult,
  PromptAccepted,
} from "@/lib/supervisor-client";
import type {
  ExecutionHostControl,
  ExecutionHostControlCommand,
  ExecutionHostLedgerOperation,
  ExecutionHostLedgerRelay,
  WorkspaceCaptureControl,
  WorkspaceCaptureRelay,
  WorkspaceOutputVerificationControl,
  WorkspaceOutputVerificationRelay,
} from "../../../../runtime/execution-host-control";
import {
  acknowledgeBinding,
  bindingControl,
  pendingBindings,
} from "../project-binding-delivery";
import {
  acknowledgeCompanyBinding,
  companyBindingControl,
  companyFacadeProbeControl,
  companyRunnerCheckControl,
  pendingCompanyBindings,
  pendingCompanyRunnerReadiness,
  refreshCompanyRunnerReadiness,
} from "../company-bindings";
import { workspaceCaptureControl } from "../workspace-capture-control";
import { workspaceOutputVerificationControl } from "../workspace-output-verification-control";
import { GIT_OBJECT_ID } from "../../../../runtime/wait-head";
import {
  matchesPublicationPullRequest,
  PUBLICATION_REPO_IDENTITY,
} from "../../../../runtime/workspace-publication";
import { workspaceEvidenceDigest } from "../../../../runtime/workspace-prepare";
import { createOutboundCapabilityRefresher } from "../capability-refresh";
import {
  pendingProjectRunnerReadiness,
  refreshProjectRunnerReadiness,
} from "../project-run-readiness";
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../runtime/execution-host-reads";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";

import { eq } from "drizzle-orm";
import pino from "pino";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";

import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
  HOST_WSS_MAX_BYTES,
} from "../../../../runtime/execution-host-reads";
import {
  EXECUTION_HOST_CONTROL_PROTOCOL,
  executionHostControlTimeoutMs,
  permitsExecutionHostControl,
  readWssCommand,
  ledgerCommandId,
  readLedgerFault,
  readWssReply,
} from "../../../../runtime/execution-host-control";
import {
  connectorCapabilities,
  workloadVariants,
} from "../../../../runtime/execution-host-profile";
import {
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  OBJECT_DATA_PROTOCOL,
  readObjectWindowAck,
} from "../../../../runtime/execution-host-object-transfer";
import {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../../../runtime/object-integrity";

import {
  readLedgerControl,
  readLedgerCommand,
  readLedgerCommandIdentity,
  renderLedgerControl,
  reservationFenceRelayResult,
  runtimeObjectReservationFence,
} from "./ledger-control";
import {
  assertExecutionHostReadOwner,
  validateExecutionHostReadResult,
} from "./read-authority";
import { readProjectRunnerCheckResult, runnerCheckWorkloadControl, supportsProjectRunnerCheck } from "../project-runner-check";
import {
  createWssReadRelay,
  databaseNowMs,
  databaseRemainingMs,
  type MultiWindowRelayConsumerHelpers,
  type MultiWindowUploadSource,
} from "./wss-read-relay";
import { createWssObjectDataGateway } from "./wss-object-data";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { executionHosts } from "@/lib/db/schema";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { requiresOrdinaryReceipt } from "@/lib/execution-host/command-authority";
import {
  assertCommandReceipt,
  readTransportCommandReceipt,
} from "@/lib/execution-host/command-receipt";
import { startRuntimeEventConsumer } from "@/lib/execution-host/events/consumer";
import { createOutboundEventTransport } from "@/lib/execution-host/events/outbound-delivery";
import { runtimeObjectResponseIntegrityError } from "@/lib/execution-host/runtime-object-response";
import {
  findAvailableRuntimeObjectSeal,
  readRuntimeObjectMetadata,
} from "@/lib/execution-host/runtime-object-metadata";
import { readCommandRetirementProof } from "@/lib/execution-host/retirement";
import {
  OUTBOUND_RECEIPT_UNPROVEN,
  recordOutboundPreflightRefusal,
} from "@/lib/execution-host/outbound-command-continuity";
import { WorkspacePrepareAcceptanceSchema } from "@/lib/execution-host/workspace-prepare-schema";
import {
  attachWssOffer,
  closeWssAttachment,
  readActiveDeliveryLease,
  renewWssAttachment,
  wssAttachmentStatus,
} from "@/lib/execution-host/enrollment/session-lease";
import { MaisterError } from "@/lib/errors";
import { EXECUTION_HOST_WSS_PATH } from "@/lib/server-lifecycle";
import {
  supervisorErrorToMaister,
  UNKNOWN_OUTCOME_TRANSPORT,
} from "@/lib/supervisor-client";

const log = pino({ name: "execution-host-wss-gateway" });
const maxSockets = 256;
const maxReadsPerSocket = 16;
const attachmentHeader = "X-Maister-Attachment-Id";
const objectResponseHeaders = z.strictObject({
  contentRange: z.string().max(128).nullable(),
  contentLength: z.int().min(0).max(MAX_OBJECT_RESPONSE_BYTES),
  contentDigest: z.string().max(128),
  reprDigest: z.string().max(128),
  etag: z.string().max(128),
});

type PendingRead = {
  command: ExecutionHostControlCommand;
  resolve: (result: ExecutionHostReadResult) => void;
  reject: (error: Error) => void;
  deadline: NodeJS.Timeout;
  onWindowAck?: (ack: ObjectWindowAck) => void;
};

function unavailable(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

async function rejectUpgrade(socket: Duplex, error: unknown): Promise<void> {
  const response = enrollmentError(error, "session");
  const body = await response.text();

  if (socket.destroyed) return;
  const status = `${response.status} ${STATUS_CODES[response.status] ?? "Error"}`;

  socket.end(
    `HTTP/1.1 ${status}\r\nConnection: close\r\nCache-Control: private, no-store\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`,
  );
}

export function createExecutionHostWssGateway(
  db: Db,
  createListener?: () => Client,
) {
  const gatewayId = randomUUID();
  const reconcilingBindings = new Set<string>();
  const objectData = createWssObjectDataGateway(db);
  const handshakes = new WeakMap<IncomingMessage, WssAttachment>();
  const connections = new Set<Duplex>();
  const readers = new Map<
    string,
    { socket: WebSocket; pending: Map<string, PendingRead> }
  >();
  const cleanups = new Set<Promise<void>>();
  let draining = false;
  let shutdownPromise: Promise<void> | undefined;

  const server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: HOST_WSS_MAX_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(EXECUTION_HOST_CONTROL_PROTOCOL) ? EXECUTION_HOST_CONTROL_PROTOCOL : false,
  });

  server.on("headers", (headers, request) => {
    const attachment = handshakes.get(request);

    if (attachment)
      headers.push(`${attachmentHeader}: ${attachment.attachmentId}`);
  });

  function release(attachment: WssAttachment): void {
    capabilityRefresher.forget(attachment.hostId);
    const cleanup = closeWssAttachment(db, attachment).catch(
      (error: unknown) => {
        log.error(
          {
            attachmentId: attachment.attachmentId,
            ...queryErrorDiagnostics(error),
          },
          "execution host attachment cleanup failed",
        );
      },
    );

    cleanups.add(cleanup);
    void cleanup.finally(() => cleanups.delete(cleanup));
  }

  function monitor(socket: WebSocket, attachment: WssAttachment): void {
    const pending = new Map<string, PendingRead>();

    readers.set(attachment.attachmentId, { socket, pending });
    let checking = false;
    let renewing = false;
    let eventsBound = false;
    let stopEvents: (() => void) | undefined;
    let expectedPong: Buffer | undefined;
    const observe = setInterval(() => {
      if (checking || socket.readyState !== WebSocket.OPEN) return;
      checking = true;
      void wssAttachmentStatus(db, attachment)
        .then(async (status) => {
          if (status === "closed") {
            socket.close(1008, "Session authority expired");

            return;
          }
          if (status !== "active" || draining) return;
          const lease = await readActiveDeliveryLease(db, attachment.hostId);

          if (!lease || lease.attachmentId !== attachment.attachmentId) return;
          capabilityRefresher.trigger(lease);
          reconcileBindings(lease);
          if (
            eventsBound ||
            !lease.effectiveOperations.includes("streamRuntimeEvents") ||
            !lease.effectiveOperations.includes("acknowledgeRuntimeEvents")
          )
            return;
          const [host] = await db
            .select({ hostKey: executionHosts.hostKey })
            .from(executionHosts)
            .where(eq(executionHosts.id, attachment.hostId));

          if (!host || draining || socket.readyState !== WebSocket.OPEN) return;
          stopEvents = startRuntimeEventConsumer({
            db,
            executionHostId: attachment.hostId,
            transport: createOutboundEventTransport({
              db,
              lease,
              hostKey: host.hostKey,
              request: (operation) => dispatchLocal(lease, operation),
            }),
            delivery: lease,
          });
          eventsBound = true;
        })
        .catch((error: unknown) => {
          log.error(
            {
              attachmentId: attachment.attachmentId,
              ...queryErrorDiagnostics(error),
            },
            "execution host socket authority check failed",
          );
          socket.close(1011, "Session check unavailable");
        })
        .finally(() => {
          checking = false;
        });
    }, 1000);
    const ping = setInterval(() => {
      if (socket.readyState === WebSocket.OPEN) {
        expectedPong = randomBytes(16);
        socket.ping(expectedPong);
      }
    }, 5000);

    socket.on("pong", (payload: Buffer) => {
      if (!expectedPong?.equals(payload) || renewing) return;
      expectedPong = undefined;
      renewing = true;
      void renewWssAttachment(db, attachment)
        .catch((error: unknown) => {
          log.error(
            {
              attachmentId: attachment.attachmentId,
              ...queryErrorDiagnostics(error),
            },
            "execution host lease renewal failed",
          );
          socket.close(1011, "Lease renewal unavailable");
        })
        .finally(() => {
          renewing = false;
        });
    });
    socket.on("message", (data, binary) => {
      void (async () => {
        if (binary)
          throw new Error("The execution control lane requires JSON text");
        const decoded = decodeControlJson(data, HOST_WSS_MAX_BYTES);
        if (
          decoded &&
          typeof decoded === "object" &&
          "kind" in decoded &&
          decoded.kind === "window_ack"
        ) {
          const ack = readObjectWindowAck(decoded);
          const waiting = pending.get(ack.correlationId);
          if (!waiting) {
            log.debug(
              { correlationId: ack.correlationId },
              "ignored late execution host window ack",
            );
            return;
          }
          if (
            ack.sessionId !== waiting.command.sessionId ||
            ack.generation !== waiting.command.generation ||
            waiting.command.payload.operation !== "uploadRuntimeObject"
          ) {
            throw new Error(
              "Execution host window ack did not match the dispatched upload",
            );
          }
          // Do NOT delete pending entry before final reply arrives!
          waiting.onWindowAck?.(ack);
          return;
        }
        const frame = readWssReply(decoded);
        const bytes = Array.isArray(data)
          ? data.reduce((total, chunk) => total + chunk.length, 0)
          : data.byteLength;

        if (
          frame.payload.operation !== "streamRuntimeEvents" &&
          bytes > HOST_CONTROL_MAX_BYTES
        )
          throw new Error("Execution host control reply exceeds its limit");
        const waiting = pending.get(frame.correlationId);

        if (!waiting) {
          log.debug(
            { correlationId: frame.correlationId },
            "ignored late execution host reply",
          );

          return;
        }
        if (
          frame.sessionId !== waiting.command.sessionId ||
          frame.generation !== waiting.command.generation ||
          frame.payload.operation !== waiting.command.payload.operation
        )
          throw new Error(
            "Execution host reply did not match the dispatched operation",
          );
        const authority = await readActiveDeliveryLease(db, attachment.hostId);

        if (pending.get(frame.correlationId) !== waiting) return;
        if (authority)
          readLedgerFault(frame.payload.result, authority.effectiveOperations,
            frame.correlationId, ledgerCommandId(waiting.command.payload));
        pending.delete(frame.correlationId);
        clearTimeout(waiting.deadline);
        if (
          !authority ||
          authority.gatewayId !== gatewayId ||
          authority.sessionId !== frame.sessionId ||
          authority.generation.toString() !== frame.generation
        )
          waiting.reject(
            unavailable(
              "execution_host_lease_changed",
              "Execution host authority changed during the request",
            ),
          );
        else waiting.resolve(frame.payload.result);
      })().catch((error: unknown) => {
        log.warn(
          {
            attachmentId: attachment.attachmentId,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "execution host read reply rejected",
        );
        socket.close(1008, "Execution reply rejected");
      });
    });
    socket.on("error", (error: unknown) => {
      log.warn(
        {
          attachmentId: attachment.attachmentId,
          errorType: error instanceof Error ? error.name : "unknown",
        },
        "execution host socket failed",
      );
    });
    socket.once("close", () => {
      objectData.cancelAttachment(attachment.attachmentId);
      stopEvents?.();
      readers.delete(attachment.attachmentId);
      for (const read of pending.values()) {
        clearTimeout(read.deadline);
        read.reject(
          unavailable(
            "execution_host_disconnected",
            "Execution host disconnected before replying",
          ),
        );
      }
      pending.clear();
      clearInterval(observe);
      clearInterval(ping);
    });
  }

  async function readLocal(
    lease: ActiveDeliveryLease,
    request: ExecutionHostRead,
  ): Promise<ExecutionHostReadResult> {
    await assertExecutionHostReadOwner(db, lease.hostId, request);
    const result = await dispatchLocal(lease, request);

    await validateExecutionHostReadResult(db, lease.hostId, request, result);

    return result;
  }

  async function dispatchLocal(
    lease: ActiveDeliveryLease,
    request: ExecutionHostControl,
    transfer?: ObjectTransferOffer | ObjectWindowOffer,
    onWindowAck?: (ack: ObjectWindowAck) => void,
    timeoutMsOverride?: number,
  ): Promise<ExecutionHostReadResult> {
    if (draining)
      throw unavailable(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const reader = lease.attachmentId
      ? readers.get(lease.attachmentId)
      : undefined;

    if (
      lease.gatewayId !== gatewayId ||
      !reader ||
      reader.socket.readyState !== WebSocket.OPEN
    )
      throw unavailable(
        "execution_host_gateway_unavailable",
        "The host has no live read channel on this Web instance",
      );
    if (!permitsExecutionHostControl(lease.effectiveOperations, request))
      throw unavailable(
        "execution_host_operation_unavailable",
        "The host did not negotiate this read operation",
      );
    if (
      reader.pending.size >= maxReadsPerSocket ||
      reader.socket.bufferedAmount > HOST_CONTROL_MAX_BYTES
    )
      throw unavailable(
        "execution_host_read_pressure",
        "The host has too many pending reads",
      );
    const correlationId = request.operation === "transferProjectWindow"
      ? request.arguments[0].correlationId
      : transfer?.correlationId ?? randomUUID();
    const command = readWssCommand({
      kind: "command",
      sessionId: lease.sessionId,
      generation: lease.generation.toString(),
      correlationId,
      payload: request,
    });
    const encoded = JSON.stringify(command);

    if (Buffer.byteLength(encoded) > HOST_CONTROL_MAX_BYTES) {
      throw new MaisterError(
        "PRECONDITION",
        "Execution host control frame exceeds its limit",
      );
    }

    return new Promise((resolve, reject) => {
      const deadline = setTimeout(() => {
        reader.pending.delete(correlationId);
        reject(
          unavailable(
            "execution_host_read_timeout",
            "Execution host read timed out",
          ),
        );
      }, timeoutMsOverride ?? executionHostControlTimeoutMs(request.operation, { multiWindowV2: transfer?.kind === "window_offer" }));

      reader.pending.set(correlationId, {
        command,
        resolve,
        reject,
        deadline,
        ...(onWindowAck ? { onWindowAck } : {}),
      });
      const sendError = (error?: Error): void => {
        if (!error || !reader.pending.delete(correlationId)) return;
        clearTimeout(deadline);
        reject(
          unavailable(
            "execution_host_read_send_failed",
            "Execution host read could not be delivered",
          ),
        );
      };

      if (transfer) reader.socket.send(JSON.stringify(transfer), sendError);
      reader.socket.send(encoded, sendError);
    });
  }

  async function revalidateLedgerLease(
    lease: ActiveDeliveryLease,
  ): Promise<ActiveDeliveryLease> {
    const current = await readActiveDeliveryLease(db, lease.hostId);

    if (
      !current ||
      current.sessionId !== lease.sessionId ||
      current.generation !== lease.generation ||
      current.gatewayId !== gatewayId
    ) {
      throw unavailable(
        "execution_host_lease_changed",
        "Execution host authority changed before command delivery",
      );
    }

    return current;
  }

  async function dispatchLedgerCommandLocal(
    lease: ActiveDeliveryLease,
    request: ExecutionHostLedgerRelay,
  ): Promise<ExecutionHostReadResult> {
    const command = await readLedgerControl(db, lease.hostId, request).catch(
      (error: unknown) => {
        const result = request.operation === "reserveRuntimeObject"
          ? reservationFenceRelayResult(error, request.arguments[0]) : null;
        if (result) return result;
        throw error;
      },
    );
    if ("unsentReservationId" in command) return command;

    return dispatchLocal(await revalidateLedgerLease(lease), command);
  }

  function unknownCommandOutcome(
    operation: ExecutionHostLedgerOperation | "uploadRuntimeObject",
    reason: string,
    cause?: unknown,
  ): MaisterError {
    return new MaisterError(
      "EXECUTOR_UNAVAILABLE",
      "The execution host command outcome requires reconciliation",
      {
        cause: cause instanceof Error ? cause : undefined,
        details: { transport: UNKNOWN_OUTCOME_TRANSPORT, reason, operation },
      },
    );
  }

  async function handleLedgerFaultReply(
    result: ExecutionHostReadResult,
    effectiveOperations: readonly string[],
    operation: ExecutionHostLedgerOperation,
    commandId: string,
    attempt?: ExecutionCommand,
  ): Promise<void> {
    // Both relay owners have already bound the disposition to their exact frame.
    if (
      result.status !== 503 ||
      !result.body ||
      typeof result.body !== "object" ||
      !("correlationId" in result.body) ||
      typeof result.body.correlationId !== "string"
    )
      return;
    const fault = readLedgerFault(
      result,
      effectiveOperations,
      result.body.correlationId,
      commandId,
    );
    if (fault?.outcome === "unknown")
      throw unknownCommandOutcome(operation, fault.reason);
    if (fault?.outcome === "not_sent") {
      const refusal = new MaisterError(
        "EXECUTOR_UNAVAILABLE",
        "The connector refused local admission before dispatch",
        {
          details: {
            reason: fault.reason,
            operation,
            transport: "not_sent",
          },
        },
      );
      await recordOutboundPreflightRefusal(db, attempt, refusal);
      throw refusal;
    }
  }

  function permitsProjectRelayOperation(
    effective: readonly string[],
    operation: ProjectOperationRelay["operation"],
  ): boolean {
    if (!effective.includes(operation)) return false;
    if (operation === "transferProjectWindow")
      return effective.includes(workloadVariants.transferProjectWindow.token);
    if (operation === "inspectRegistrationSource")
      return (
        effective.includes(workloadVariants.inspectRegistrationSource.token) &&
        effective.includes(connectorCapabilities.slots)
      );
    if (operation === "probeProjectMcp")
      return effective.includes(connectorCapabilities.slots);
    if (operation === "runProjectSetup")
      return (
        effective.includes(workloadVariants.runProjectSetup.token) &&
        effective.includes(connectorCapabilities.slots)
      );
    if (
      operation === "manageProjectRemotes" ||
      operation === "disposeProjectCheckout" ||
      operation === "persistProjectConfig" ||
      operation === "pushProjectConfig"
    )
      return (
        effective.includes(workloadVariants.manageProjectRemotes.token) &&
        effective.includes(connectorCapabilities.slots)
      );
    return true;
  }

  async function deliverLedgerCommand(
    hostId: string,
    request: ExecutionHostLedgerRelay,
    attempt?: ExecutionCommand,
    control?: ExecutionHostControl,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease) {
      const refusal = new MaisterError("EXECUTOR_UNAVAILABLE", "The original execution host has no active delivery lease", {
        details: { reason: "execution_host_lease_unavailable", transport: "not_sent" },
      });
      await recordOutboundPreflightRefusal(db, attempt, refusal);
      throw refusal;
    }
    const permitted = control
      ? permitsExecutionHostControl(lease.effectiveOperations, control)
      : lease.effectiveOperations.includes(request.operation);
    if (!permitted) {
      const refusal = new MaisterError("EXECUTOR_UNAVAILABLE", "The original execution host is waiting for a capable transport", {
        details: { reason: "waiting_for_transport_capability", transport: "not_sent", hostId, operation: request.operation, mode: lease.mode },
      });
      await recordOutboundPreflightRefusal(db, attempt, refusal);
      throw refusal;
    }
    const delivery =
      lease.mode === "wss" && lease.gatewayId === gatewayId
        ? dispatchLedgerCommandLocal(lease, request)
        : relay.request(hostId, lease, request);

    const result = await delivery.catch((cause: unknown) => {
      throw unknownCommandOutcome(request.operation, "network", cause);
    });
    if (
      request.operation === "reserveRuntimeObject" && "unsentReservationId" in result &&
      result.unsentReservationId === request.arguments[0]
    )
      throw runtimeObjectReservationFence(request.arguments[0]);
    await handleLedgerFaultReply(
      result,
      lease.effectiveOperations,
      request.operation,
      request.arguments[0],
      attempt,
    );
    return result;
  }

  async function sendLedgerCommand(
    hostId: string,
    request: ExecutionHostLedgerRelay,
  ) {
    const identity = await readLedgerCommandIdentity(db, hostId, request);
    const recovered =
      identity.owner && requiresOrdinaryReceipt(identity.owner.command)
        ? await recoverLedgerReply(hostId, request, identity)
        : undefined;
    let witness = identity;
    let control: ExecutionHostControl;
    let result: ExecutionHostReadResult;

    if (recovered) {
      control = renderLedgerControl(request, identity);
      result = recovered;
    } else {
      witness = await readLedgerCommand(db, hostId, request);
      control = renderLedgerControl(request, witness);
      result = await deliverLedgerCommand(
        hostId,
        request,
        witness.owner?.command,
        control,
      );
    }
    const { target } = witness;

    if (request.operation === "deleteSession" && result.status === 404)
      return { result, target };
    if (result.status >= 400) {
      const refusal = supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );

      if (request.operation === "deliverInput") {
        if (
          (result.status === 404 || result.status === 410) &&
          refusal.details?.reason !== "assignment_fenced"
        )
          throw new MaisterError("HITL_TIMEOUT", refusal.message, {
            details: refusal.details,
          });
        if (result.status >= 500)
          throw new MaisterError("EXECUTOR_UNAVAILABLE", refusal.message, {
            details: refusal.details,
          });
      }
      throw refusal;
    }

    return { result, target, control };
  }

  async function recoverLedgerReply(
    hostId: string,
    request: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
  ): Promise<ExecutionHostReadResult | undefined> {
    if (!witness.owner) return;
    const { command, hostKey } = witness.owner;

    if (!requiresOrdinaryReceipt(command)) return;
    let result: ExecutionHostReadResult;
    try {
      result = await read(hostId, {
        operation: "getCommandReceipt",
        arguments: [command.id],
      });
    } catch (error) {
      throw unknownCommandOutcome(
        request.operation,
        "command_receipt_unavailable",
        error,
      );
    }
    if (result.status === 404) {
      // This call has already checked the immutable catalogue binding and the exact
      // size and digest of the bytes. The host's restartable writer fences the same ID.
      if (request.operation === "uploadRuntimeObject") return;
      throw unknownCommandOutcome(request.operation, OUTBOUND_RECEIPT_UNPROVEN);
    }
    if (result.status !== 200)
      throw unknownCommandOutcome(
        request.operation,
        "command_receipt_unavailable",
      );

    try {
      const receipt = readTransportCommandReceipt(result.body);

      assertCommandReceipt(command, hostKey, receipt);
      if (request.operation === "startPrompt" && receipt.phase !== "rejected")
        return {
          status: 202,
          body: { state: "accepted", commandId: receipt.commandId },
        };
      if (receipt.phase === "accepted" && request.operation === "uploadRuntimeObject") return;
      if (receipt.phase === "accepted")
        throw unknownCommandOutcome(
          request.operation,
          "command_receipt_pending",
        );
      if (
        request.operation === "steer" &&
        receipt.httpStatus === 200 &&
        receipt.body &&
        typeof receipt.body === "object"
      )
        return { status: 200, body: { ...receipt.body, replayed: true } };
      return {
        status: receipt.httpStatus,
        body: receipt.httpStatus === 204 ? null : receipt.body,
      };
    } catch (error) {
      if (error instanceof MaisterError) throw error;
      throw unknownCommandOutcome(
        request.operation,
        "command_receipt_untrusted",
        error,
      );
    }
  }

  async function cancelPrompt(
    hostId: string,
    commandId: string,
  ): Promise<{ cancelled: boolean }> {
    const { result, target } = await sendLedgerCommand(hostId, {
      operation: "cancelPrompt",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 200 ||
      !body ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      body.sessionId !== target ||
      !("cancelled" in body) ||
      typeof body.cancelled !== "boolean"
    ) {
      throw unknownCommandOutcome("cancelPrompt", "invalid_cancellation_reply");
    }

    return { cancelled: body.cancelled };
  }

  async function deleteSession(
    hostId: string,
    commandId: string,
  ): Promise<{ outcome: DeleteSessionOutcome }> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "deleteSession",
      arguments: [commandId],
    });

    if (result.status === 204 && result.body === null)
      return { outcome: "terminated" };
    if (
      result.status === 404 &&
      result.body &&
      typeof result.body === "object" &&
      "code" in result.body &&
      result.body.code === "PRECONDITION"
    )
      return { outcome: "gone" };
    throw unknownCommandOutcome(
      "deleteSession",
      "invalid_session_delete_reply",
    );
  }

  async function observeWaitWorkspaceHead(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "observeWaitWorkspaceHead",
      arguments: [commandId],
    });
    const receipt = z
      .strictObject({ headSha: z.string().regex(GIT_OBJECT_ID) })
      .safeParse(result.body);
    if (
      control?.operation !== "observeWaitWorkspaceHead" ||
      result.status !== 200 ||
      !receipt.success
    )
      throw unknownCommandOutcome(
        "observeWaitWorkspaceHead",
        "invalid_wait_head_receipt",
      );
    return receipt.data;
  }

  async function workspacePublication(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "workspacePublication",
      arguments: [commandId],
    });
    if (control?.operation !== "workspacePublication" || result.status !== 200)
      throw unknownCommandOutcome(
        "workspacePublication",
        "invalid_publication_receipt",
      );
    const input = control.arguments[1].payload;
    const sha = z.string().regex(GIT_OBJECT_ID);
    const path = z
      .string()
      .min(1)
      .max(4096)
      .regex(/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))[^\0]+$/u);
    const receipt = z
      .strictObject({
        headSha: sha,
        remoteHeadSha: sha.nullable(),
        repoIdentity: z.string().max(512).regex(PUBLICATION_REPO_IDENTITY),
        pullRequest: z
          .strictObject({
            number: z.int().positive(),
            url: z.string().max(2048),
            reused: z.boolean(),
          })
          .optional(),
        evidence: z
          .strictObject({
            baseSha: sha,
            clean: z.boolean(),
            files: z
              .array(
                z.strictObject({
                  path,
                  oldPath: path.optional(),
                  status: z.enum(["M", "R"]),
                  binary: z.boolean(),
                  additions: z.int().nonnegative(),
                  deletions: z.int().nonnegative(),
                }),
              )
              .max(4096),
          })
          .optional(),
      })
      .safeParse(result.body);
    if (!receipt.success)
      throw unknownCommandOutcome(
        "workspacePublication",
        "invalid_publication_receipt",
      );
    const observed = receipt.data;
    const pr = observed.pullRequest;
    if (
      (input.action === "open_pr") !== !!pr ||
      (input.action === "evidence") !== !!observed.evidence ||
      ("expectedHead" in input &&
        (observed.headSha !== input.expectedHead ||
          observed.remoteHeadSha !== input.expectedHead ||
          observed.repoIdentity !== input.repoIdentity)) ||
      (pr &&
        !matchesPublicationPullRequest(
          observed.repoIdentity,
          pr.url,
          pr.number,
        ))
    )
      throw unknownCommandOutcome(
        "workspacePublication",
        "mismatched_publication_receipt",
      );
    return observed;
  }

  async function prepareMcp(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "prepareMcp",
      arguments: [commandId],
    });
    if (control?.operation !== "prepareMcp" || result.status !== 200)
      throw unknownCommandOutcome("prepareMcp", "invalid_mcp_receipt");
    const [input] = control.arguments;
    const receipt = z
      .strictObject({
        commandId: z.literal(commandId),
        hostId: z.literal(input.fence.hostKey),
        assignmentEpoch: z.literal(input.fence.assignmentEpoch),
        artifactDigest: z.literal(input.payload.artifactDigest),
        runtime: z
          .string()
          .regex(/^v\d+\.\d+\.\d+(?:[-+].*)?$/u)
          .max(128),
        cacheHit: z.boolean(),
      })
      .safeParse(result.body);
    if (!receipt.success)
      throw unknownCommandOutcome("prepareMcp", "invalid_mcp_receipt");
    return receipt.data;
  }

  async function steer(hostId: string, commandId: string) {
    const { result, control } = await sendLedgerCommand(hostId, {
      operation: "steer",
      arguments: [commandId],
    });
    if (control?.operation !== "steer" || result.status !== 200)
      throw unknownCommandOutcome("steer", "invalid_steer_receipt");
    const reply = z
      .strictObject({
        outcome: z.literal("injected"),
        parentCommandId: z.literal(
          control.arguments[1].payload.parentCommandId,
        ),
        latencyMs: z.int().nonnegative(),
        replayed: z.boolean(),
      })
      .safeParse(result.body);
    if (!reply.success)
      throw unknownCommandOutcome("steer", "invalid_steer_receipt");
    return reply.data;
  }

  async function checkpointSession(hostId: string, commandId: string) {
    const { result, target } = await sendLedgerCommand(hostId, {
      operation: "checkpointSession", arguments: [commandId],
    });
    const body = z.strictObject({
      sessionId: z.string(), alreadyCheckpointed: z.boolean(), monotonicId: z.int().nonnegative(),
    }).safeParse(result.body);
    if (result.status !== 200 || !body.success || body.data.sessionId !== target)
      throw unknownCommandOutcome("checkpointSession", "invalid_checkpoint_reply");
    return body.data;
  }

  async function retireCommand(
    hostId: string,
    commandId: string,
    proof: CommandRetirementRequest,
  ): Promise<CommandRetirementAck> {
    const expected = await readCommandRetirementProof(db, hostId, commandId);

    if (
      expected.assignmentEpoch !== proof.assignmentEpoch ||
      expected.expectedPhase !== proof.expectedPhase ||
      expected.expectedRequestSha256 !== proof.expectedRequestSha256
    )
      throw new MaisterError(
        "CONFLICT",
        "The proposed retirement proof differs from the recorded command witness",
        {
          details: { reason: "invalid_retirement_proof", commandId },
        },
      );
    const result = await deliverLedgerCommand(hostId, {
      operation: "retireCommand",
      arguments: [commandId],
    });

    if (result.status >= 400)
      throw supervisorErrorToMaister(
        result.status,
        result.body,
        "PRECONDITION",
      );
    const ack = z
      .strictObject({
        commandId: z.literal(commandId),
        requestSha256: z.literal(expected.expectedRequestSha256),
        phase: z.literal(expected.expectedPhase),
        retiredAt: z.iso.datetime({ offset: true }),
        compacted: z.boolean(),
      })
      .safeParse(result.body);

    if (result.status !== 200 || !ack.success)
      throw unknownCommandOutcome("retireCommand", "invalid_retirement_reply");

    return ack.data;
  }

  async function reserveRuntimeObject(
    hostId: string,
    commandId: string,
  ): Promise<RuntimeObjectMetadata> {
    const { result, target } = await sendLedgerCommand(hostId, {
      operation: "reserveRuntimeObject",
      arguments: [commandId],
    });
    let metadata: RuntimeObjectMetadata;

    try {
      metadata = readRuntimeObjectMetadata(result.body);
    } catch (error) {
      throw unknownCommandOutcome(
        "reserveRuntimeObject",
        "invalid_object_reservation_reply",
        error,
      );
    }
    if (
      result.status !== 201 ||
      metadata.objectId !== target ||
      (metadata.state !== "pending" && metadata.state !== "available")
    )
      throw unknownCommandOutcome(
        "reserveRuntimeObject",
        "invalid_object_reservation_reply",
      );

    return metadata;
  }

  async function deleteRuntimeObject(
    hostId: string,
    commandId: string,
  ): Promise<void> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "deleteRuntimeObject",
      arguments: [commandId],
    });

    if (result.status !== 204 || result.body !== null)
      throw unknownCommandOutcome(
        "deleteRuntimeObject",
        "invalid_object_delete_reply",
      );
  }

  function checkedUpload(
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
    bytes: Uint8Array,
    opts?: { multiWindowV2?: boolean },
  ) {
    const { owner, target } = witness;
    if (!owner)
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command has no committed owner",
      );
    const { command } = owner;
    const { generation, sizeBytes, sha256 } = command.payload;

    if (
      !target ||
      typeof generation !== "number" ||
      !Number.isSafeInteger(generation) ||
      generation < 1 ||
      typeof sha256 !== "string" ||
      sizeBytes !== bytes.byteLength ||
      createHash("sha256").update(bytes).digest("hex") !== sha256
    )
      throw new MaisterError(
        "CONFLICT",
        "Runtime object upload differs from its committed declaration",
        {
          details: { reason: "runtime_object_integrity_mismatch" },
        },
      );
    const maxBytes = opts?.multiWindowV2
      ? MAX_LOGICAL_OBJECT_BYTES
      : MAX_OBJECT_RESPONSE_BYTES;
    if (bytes.byteLength > maxBytes)
      throw new MaisterError(
        "PRECONDITION",
        "Runtime object upload exceeds the transfer window",
        {
          details: { reason: "runtime_object_too_large" },
        },
      );
    return { target, generation, sizeBytes, sha256 };
  }

  async function assertUploadWitnessCurrent(
    hostId: string,
    upload: ExecutionHostLedgerRelay,
    expected: Awaited<ReturnType<typeof readLedgerCommand>>,
  ): Promise<void> {
    const observed = await readLedgerCommand(db, hostId, upload);
    if (
      !observed.owner ||
      !expected.owner ||
      observed.owner.command.attempts !== expected.owner.command.attempts ||
      observed.owner.command.executionAssignmentId !==
        expected.owner.command.executionAssignmentId ||
      observed.owner.command.assignmentEpoch !==
        expected.owner.command.assignmentEpoch
    ) {
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command attempt or assignment changed before the next window",
      );
    }
  }

  async function sendWssObjectUpload(
    lease: ActiveDeliveryLease,
    upload: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
    sha256: string,
    bytes: Uint8Array,
  ): Promise<ExecutionHostReadResult> {
    const current = await revalidateLedgerLease(lease);
    const ticket = objectData.offerUpload(
      current,
      sha256,
      bytes,
      await databaseNowMs(db),
    );
    try {
      const [result] = await Promise.all([
        dispatchLocal(
          current,
          renderLedgerControl(upload, witness),
          ticket.offer,
        ),
        ticket.attached,
      ]);
      return result;
    } finally {
      ticket.cancel();
    }
  }

  async function sendWssMultiWindowUpload(
    lease: ActiveDeliveryLease,
    upload: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
    relayConsumer: {
      correlationId: string;
      attemptId: string;
      attemptExpiresAtMs: number;
      helpers: MultiWindowRelayConsumerHelpers;
    },
  ): Promise<ExecutionHostReadResult> {
    const current = await revalidateLedgerLease(lease);
    if (!current.effectiveOperations.includes(MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY)) {
      throw unavailable(
        "execution_host_operation_unavailable",
        "The execution host did not negotiate multi-window runtime object upload",
      );
    }
    const reader = current.attachmentId
      ? readers.get(current.attachmentId)
      : undefined;
    if (
      current.gatewayId !== gatewayId ||
      !reader ||
      reader.socket.readyState !== WebSocket.OPEN
    ) {
      throw unavailable(
        "execution_host_gateway_unavailable",
        "The host has no live WSS channel on this Web instance",
      );
    }

    const { attemptId, correlationId, attemptExpiresAtMs, helpers } =
      relayConsumer;
    let onAck: ((ack: ObjectWindowAck) => void) | undefined;
    let finalReply: Promise<ExecutionHostReadResult> | undefined;
    const earlyError = Promise.withResolvers<ExecutionHostReadResult>();
    const abort = new AbortController();
    try {
      for (let index = 0; ; index++) {
        const claimed =
          index === 0
            ? await helpers.claimWindow(0)
            : await Promise.race([
                helpers.waitAndClaimWindow(index, abort.signal),
                earlyError.promise,
              ]);
        if ("status" in claimed) return claimed;
        const claimedAt = performance.now();
        if (index > 0) {
          const liveLease = await revalidateLedgerLease(current);
          if (liveLease.attachmentId !== current.attachmentId) {
            throw unavailable(
              "execution_host_lease_changed",
              "Execution host attachment changed before the next window",
            );
          }
          await assertUploadWitnessCurrent(current.hostId, upload, witness);
        }
        const elapsedSinceClaimMs = performance.now() - claimedAt;
        const payload = claimed.windowOffer;
        const offer: ObjectWindowOffer = {
          kind: "window_offer",
          sessionId: current.sessionId,
          generation: current.generation.toString(),
          correlationId,
          payload,
        };
        const remaining =
          (claimed.windowRemainingMs ?? 0) - elapsedSinceClaimMs;
        const ticketMs =
          Date.parse(payload.expiresAt) -
          claimed.dbNowMs -
          elapsedSinceClaimMs;
        const attemptRemaining =
          claimed.attemptRemainingMs - elapsedSinceClaimMs;
        if (
          !Number.isFinite(remaining) ||
          !Number.isFinite(ticketMs) ||
          !Number.isFinite(attemptRemaining) ||
          remaining <= 0 ||
          ticketMs <= 0 ||
          attemptRemaining <= 0
        )
          throw unavailable(
            "execution_host_read_timeout",
            "Upload window expired before dispatch",
          );

        const ticket = objectData.offerUploadWindow(
          current,
          offer,
          claimed.bytes,
          ticketMs,
        );
        const ack = Promise.withResolvers<void>();
        onAck = ({ payload: incoming }) => {
          if (
            incoming.attemptId !== attemptId ||
            incoming.windowIndex !== index ||
            incoming.transferId !== payload.transferId ||
            incoming.offset !== payload.offset ||
            incoming.length !== payload.length ||
            incoming.windowSha256 !== payload.windowSha256
          )
            return;
          if (incoming.status === "accepted") ack.resolve();
          else
            ack.reject(
              unavailable(
                "object_transfer_window_failed",
                "Execution host rejected upload window",
              ),
            );
        };
        const timer = setTimeout(
          () =>
            ack.reject(
              unavailable(
                "execution_host_read_timeout",
                "Execution host window ack timed out",
              ),
            ),
          Math.max(1, Math.floor(remaining)),
        );
        timer.unref();
        try {
          let sending: Promise<void> | undefined;
          if (!finalReply) {
            finalReply = dispatchLocal(
              current,
              renderLedgerControl(upload, witness),
              offer,
              (frame) => onAck?.(frame),
              Math.max(1, Math.floor(attemptRemaining)),
            );
            // A refusal may arrive before the data socket attaches. A success
            // can race the last ACK transaction and must wait for that proof.
            void finalReply.then((result) => {
              if (result.status >= 400) {
                earlyError.resolve(result);
              }
            }, earlyError.reject);
          } else {
            sending = new Promise<void>((resolve, reject) =>
              reader.socket.send(JSON.stringify(offer), (error) =>
                error ? reject(error) : resolve(),
              ),
            );
          }
          const refusal = await Promise.race([
            Promise.all([ticket.attached, ack.promise, sending]).then(
              () => undefined,
            ),
            earlyError.promise,
          ]);
          if (refusal) return refusal;
          const advanced = await helpers.acknowledgeWindow({
            windowIndex: index,
            nextOffset: claimed.offset + payload.length,
            isFinal: claimed.isFinal,
            lease: {
              mode: "wss",
              sessionId: current.sessionId,
              generation: current.generation,
              gatewayId: current.gatewayId,
              attachmentId: current.attachmentId,
            },
          });
          if (!advanced)
            throw unavailable(
              "execution_host_read_timeout",
              "Upload window expired before acknowledgement",
            );
        } finally {
          onAck = undefined;
          clearTimeout(timer);
          ticket.cancel();
        }
        if (claimed.isFinal) break;
      }

      const finalAttemptRemainingMs = await databaseRemainingMs(
        db,
        new Date(attemptExpiresAtMs),
      );
      const finalReplyBudgetMs = Math.floor(
        Math.min(MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS, finalAttemptRemainingMs),
      );
      if (finalReplyBudgetMs <= 0)
        throw unavailable(
          "execution_host_read_timeout",
          "Execution host final upload reply timed out",
        );
      const timeout = Promise.withResolvers<never>();
      const timer = setTimeout(
        () =>
          timeout.reject(
            unavailable(
              "execution_host_read_timeout",
              "Execution host final upload reply timed out",
            ),
          ),
        finalReplyBudgetMs,
      );
      timer.unref();
      try {
        return await Promise.race([finalReply!, timeout.promise]);
      } finally {
        clearTimeout(timer);
      }
    } finally {
      abort.abort();
      const pendingEntry = reader.pending.get(correlationId);
      if (pendingEntry) {
        clearTimeout(pendingEntry.deadline);
        reader.pending.delete(correlationId);
      }
    }
  }

  async function uploadRuntimeObject(
    hostId: string,
    commandId: string,
    bytes?: Uint8Array,
    readWindow?: (offset: number, length: number) => Promise<Uint8Array>,
  ): Promise<RuntimeObjectMetadata> {
    const upload = {
      operation: "uploadRuntimeObject",
      arguments: [commandId],
    } satisfies ExecutionHostLedgerRelay;
    const identity = await readLedgerCommandIdentity(db, hostId, upload);
    if (!identity.owner)
      throw unavailable(
        "execution_host_command_not_owned",
        "The upload command has no committed owner",
      );
    const recovered = requiresOrdinaryReceipt(identity.owner.command)
      ? await (async () => {
          try {
            return await recoverLedgerReply(hostId, upload, identity);
          } catch (error) {
            if (
              error instanceof MaisterError &&
              (error.details?.reason === OUTBOUND_RECEIPT_UNPROVEN ||
                error.details?.reason === "runtime_object_integrity_mismatch" ||
                error.details?.reason === "runtime_object_upload_interrupted")
            )
              throw error;
            throw unknownCommandOutcome("uploadRuntimeObject", "network", error);
          }
        })()
      : undefined;

    let target: string;
    let generation: number;
    let sizeBytes: number;
    let sha256: string;
    let result: ExecutionHostReadResult;

    if (recovered) {
      const declaredSize = identity.owner.command.payload.sizeBytes;
      const declaredGen = identity.owner.command.payload.generation;
      const declaredSha = identity.owner.command.payload.sha256;
      if (
        !identity.target ||
        typeof declaredGen !== "number" ||
        !Number.isSafeInteger(declaredGen) ||
        declaredGen < 1 ||
        typeof declaredSize !== "number" ||
        !Number.isSafeInteger(declaredSize) ||
        declaredSize < 0 ||
        typeof declaredSha !== "string"
      ) {
        throw new MaisterError(
          "CONFLICT",
          "Runtime object upload differs from its committed declaration",
          { details: { reason: "runtime_object_integrity_mismatch" } },
        );
      }
      target = identity.target;
      generation = declaredGen;
      sizeBytes = declaredSize;
      sha256 = declaredSha;
      result = recovered;
    } else {
      const witness = await readLedgerCommand(db, hostId, upload);
      if (!witness.owner)
        throw unavailable(
          "execution_host_command_not_owned",
          "The upload command has no committed owner",
        );
      const lease = await readActiveDeliveryLease(db, hostId);

      if (!lease || !lease.effectiveOperations.includes("uploadRuntimeObject")) {
        if (requiresOrdinaryReceipt(witness.owner.command))
          throw unknownCommandOutcome(
            "uploadRuntimeObject",
            "runtime_object_upload_interrupted",
          );
        const refusal = new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The Web socket owner cannot upload this runtime object",
          {
            details: {
              reason: !lease
                ? "execution_host_lease_unavailable"
                : "execution_host_operation_unavailable",
              transport: "not_sent",
            },
          },
        );
        await recordOutboundPreflightRefusal(db, witness.owner.command, refusal);
        throw refusal;
      }
      const supportsMultiWindow = lease.effectiveOperations.includes(
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      );
      const declaredSize = witness.owner.command.payload.sizeBytes;
      const declaredGen = witness.owner.command.payload.generation;
      const declaredSha = witness.owner.command.payload.sha256;

      let singleWindowBytes: Uint8Array | undefined = bytes;

      if (bytes !== undefined) {
        ({ target, generation, sizeBytes, sha256 } = checkedUpload(
          witness,
          bytes,
          { multiWindowV2: supportsMultiWindow },
        ));
      } else {
        if (
          !readWindow ||
          !witness.target ||
          typeof declaredGen !== "number" ||
          !Number.isSafeInteger(declaredGen) ||
          declaredGen < 1 ||
          typeof declaredSize !== "number" ||
          !Number.isSafeInteger(declaredSize) ||
          declaredSize < 0 ||
          typeof declaredSha !== "string"
        ) {
          throw new MaisterError(
            "CONFLICT",
            "Runtime object upload differs from its committed declaration",
            { details: { reason: "runtime_object_integrity_mismatch" } },
          );
        }
        const maxBytes = supportsMultiWindow
          ? MAX_LOGICAL_OBJECT_BYTES
          : MAX_OBJECT_RESPONSE_BYTES;

        if (declaredSize > maxBytes) {
          throw new MaisterError(
            "PRECONDITION",
            "Runtime object upload exceeds the transfer window",
            { details: { reason: "runtime_object_too_large" } },
          );
        }
        target = witness.target;
        generation = declaredGen;
        sizeBytes = declaredSize;
        sha256 = declaredSha;
      }

      const useMultiWindow =
        supportsMultiWindow &&
        (sizeBytes > MAX_OBJECT_RESPONSE_BYTES || sizeBytes === 0);
      const baseReadWindow =
        readWindow ??
        (async (offset: number, length: number) =>
          bytes!.subarray(offset, offset + length));
      let preSendReadError: MaisterError | null = null;
      const source: MultiWindowUploadSource = {
        totalLength: sizeBytes,
        objectSha256: sha256,
        generation,
        assignmentId: witness.owner.command.executionAssignmentId,
        commandAttempts: witness.owner.command.attempts,
        readWindow: async (offset, length) => {
          if (offset > 0) {
            await assertUploadWitnessCurrent(hostId, upload, witness);
          }
          try {
            return await baseReadWindow(offset, length);
          } catch (error) {
            if (offset === 0 && error instanceof MaisterError) {
              preSendReadError = error;
            }
            throw error;
          }
        },
      };
      const runUploadTransport = async <T>(
        step: () => Promise<T>,
      ): Promise<T> => {
        try {
          return await step();
        } catch (error) {
          if (
            error instanceof MaisterError &&
            (error.details?.reason === OUTBOUND_RECEIPT_UNPROVEN ||
              error.details?.reason === "runtime_object_integrity_mismatch" ||
              error.details?.reason === "runtime_object_upload_interrupted" ||
              error === preSendReadError)
          )
            throw error;
          throw unknownCommandOutcome("uploadRuntimeObject", "network", error);
        }
      };

      if (useMultiWindow) {
        result = await runUploadTransport(() =>
          relay.requestMultiWindowUpload(hostId, lease, upload, source),
        );
      } else {
        if (singleWindowBytes === undefined) {
          singleWindowBytes = await readWindow!(0, sizeBytes);
          checkedUpload(witness, singleWindowBytes, {
            multiWindowV2: supportsMultiWindow,
          });
        }
        const uploadBytes = singleWindowBytes;
        result = await runUploadTransport(() =>
          relay.requestObjectUpload(hostId, lease, upload, sha256, uploadBytes),
        );
      }
      await handleLedgerFaultReply(
        result,
        lease.effectiveOperations,
        "uploadRuntimeObject",
        commandId,
        witness.owner.command,
      );
    }
    if (result.status >= 400) {
      const error = supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );

      // Older connectors put their synthetic 502 reason at the top level.
      // Preserve the command ID for an interruption on either wire version.
      if (
        error.details?.reason === "runtime_object_upload_interrupted" ||
        (result.status === 502 &&
          result.body &&
          typeof result.body === "object" &&
          !("code" in result.body) &&
          "reason" in result.body &&
          typeof result.body.reason === "string" &&
          /^[a-z][a-z0-9_]{0,63}$/u.test(result.body.reason))
      )
        throw unknownCommandOutcome(
          "uploadRuntimeObject",
          "runtime_object_upload_interrupted",
          error,
        );
      if (error.details?.reason === "command_in_progress")
        throw unknownCommandOutcome(
          "uploadRuntimeObject",
          "command_receipt_pending",
          error,
        );
      throw error;
    }
    try {
      const metadata = readRuntimeObjectMetadata(result.body);

      if (
        result.status !== 200 ||
        metadata.state !== "available" ||
        metadata.objectId !== target ||
        metadata.generation !== generation ||
        metadata.sizeBytes !== sizeBytes ||
        metadata.sha256 !== sha256
      )
        throw runtimeObjectResponseIntegrityError();

      return metadata;
    } catch (error) {
      throw unknownCommandOutcome(
        "uploadRuntimeObject",
        "invalid_object_upload_reply",
        error,
      );
    }
  }

  async function startPrompt(
    hostId: string,
    commandId: string,
  ): Promise<PromptAccepted> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "startPrompt",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 202 ||
      !body ||
      typeof body !== "object" ||
      !("commandId" in body) ||
      body.commandId !== commandId ||
      !("state" in body) ||
      body.state !== "accepted"
    ) {
      throw unknownCommandOutcome("startPrompt", "invalid_prompt_reply");
    }

    return { commandId, state: "accepted" };
  }

  async function createSession(
    hostId: string,
    commandId: string,
  ): Promise<CreateSessionResult> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "createSession",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 201 ||
      !body ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      typeof body.sessionId !== "string" ||
      !/^[A-Za-z0-9_-]{1,128}$/u.test(body.sessionId) ||
      !("pid" in body) ||
      typeof body.pid !== "number" ||
      !Number.isSafeInteger(body.pid) ||
      body.pid < 1 ||
      !("acpSessionId" in body) ||
      typeof body.acpSessionId !== "string" ||
      body.acpSessionId.length === 0 ||
      ("steeringSupported" in body &&
        typeof body.steeringSupported !== "boolean")
    )
      throw unknownCommandOutcome(
        "createSession",
        "invalid_session_create_reply",
      );

    return {
      sessionId: body.sessionId,
      pid: body.pid,
      acpSessionId: body.acpSessionId,
      ...("steeringSupported" in body &&
      typeof body.steeringSupported === "boolean"
        ? { steeringSupported: body.steeringSupported }
        : {}),
    };
  }

  async function deliverInput(
    hostId: string,
    commandId: string,
  ): Promise<InputDeliveryResult> {
    const { result } = await sendLedgerCommand(hostId, {
      operation: "deliverInput",
      arguments: [commandId],
    });
    const body = result.body;

    if (
      result.status !== 200 ||
      !body ||
      typeof body !== "object" ||
      !("ok" in body) ||
      body.ok !== true ||
      !("replayed" in body) ||
      typeof body.replayed !== "boolean"
    )
      throw unknownCommandOutcome("deliverInput", "invalid_input_reply");

    return { ok: true, replayed: body.replayed };
  }

  async function sendAddressedWorkspaceCommand(
    hostId: string,
    commandId: string,
    operation:
      | "stopWorkspacePreparation"
      | "sendWorkspacePreparation"
      | "sendWorkspaceMaterialization"
      | "sendRetainedWorkspaceCommand"
      | "sendWorkspaceIntegrityCommand"
      | "sendWorkspaceGitCommand"
      | "sendWorkspaceWorkload"
      | "cancelWorkspaceWorkload",
  ): Promise<void> {
    const { result } = await sendLedgerCommand(hostId, {
      operation,
      arguments: [commandId],
    });
    const accepted = WorkspacePrepareAcceptanceSchema.safeParse(result.body);

    if (
      result.status !== 202 ||
      !accepted.success ||
      accepted.data.commandId !== commandId
    )
      throw unknownCommandOutcome(operation, "invalid_workspace_acceptance");
  }

  async function dispatchProjectLocal(lease: ActiveDeliveryLease, request: ProjectOperationRelay) {
    const current = await revalidateLedgerLease(lease);
    const control = await projectWorkloadControl(db, current, request);
    const result = await dispatchLocal(current, control);
    return checkedProjectRelayReply(lease, request, result);
  }

  async function projectOperation(
    hostId: string,
    request: ProjectOperationRelay,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      !lease ||
      !permitsProjectRelayOperation(lease.effectiveOperations, request.operation)
    )
      throw unavailable(
        "execution_host_operation_unavailable",
        "Project operation unavailable on this host",
      );
    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchProjectLocal(lease, request)
      : relay.request(hostId, lease, request);
  }

  async function dispatchRunnerCheckLocal(lease: ActiveDeliveryLease, request: ProjectRunnerCheckRelay) {
    const control = await runnerCheckWorkloadControl(db, lease, request);
    return readProjectRunnerCheckResult(request, await dispatchLocal(lease, control));
  }

  async function checkProjectRunner(hostId: string, request: ProjectRunnerCheckRelay): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease || !supportsProjectRunnerCheck(lease))
      throw unavailable("runner_check_unsupported", "Upgrade the enrolled connector to run a named check");
    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchRunnerCheckLocal(lease, request)
      : relay.request(hostId, lease, request);
  }

  async function dispatchCompanyBindingLocal(
    lease: ActiveDeliveryLease,
    request: CompanyBindingRelay,
  ): Promise<ExecutionHostReadResult> {
    return dispatchLocal(
      lease,
      await companyBindingControl(db, lease.hostId, request),
    );
  }

  async function dispatchCompanyFacadeLocal(
    lease: ActiveDeliveryLease,
    request: CompanyFacadeProbeRelay,
  ): Promise<ExecutionHostReadResult> {
    return dispatchLocal(
      lease,
      await companyFacadeProbeControl(db, lease.hostId, request),
    );
  }

  async function dispatchCompanyRunnerCheckLocal(
    lease: ActiveDeliveryLease,
    request: CompanyRunnerCheckRelay,
  ): Promise<ExecutionHostReadResult> {
    return dispatchLocal(
      lease,
      await companyRunnerCheckControl(db, lease.hostId, request),
    );
  }

  async function applyCompanyBinding(
    hostId: string,
    request: CompanyBindingRequest,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      !lease ||
      !lease.effectiveOperations.includes("applyCompanyBinding") ||
      !lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY)
    ) {
      throw unavailable(
        "workspace_protocol_unsupported",
        "The execution host does not support company bindings",
      );
    }
    const relayReq: CompanyBindingRelay = {
      operation: "applyCompanyBinding",
      arguments: [request.companyId, request.grantRevision],
    };
    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCompanyBindingLocal(lease, relayReq)
      : relay.request(hostId, lease, relayReq);
  }

  async function probeCompanyFacade(
    hostId: string,
    request: CompanyFacadeProbeRequest,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      !lease ||
      !lease.effectiveOperations.includes("probeCompanyFacade") ||
      !lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY)
    ) {
      throw unavailable(
        "workspace_protocol_unsupported",
        "The execution host does not support company facade probes",
      );
    }
    const relayReq: CompanyFacadeProbeRelay = {
      operation: "probeCompanyFacade",
      arguments: [request],
    };
    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCompanyFacadeLocal(lease, relayReq)
      : relay.request(hostId, lease, relayReq);
  }

  async function checkCompanyRunner(
    hostId: string,
    request: CompanyRunnerCheckRequest,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      !lease ||
      !lease.effectiveOperations.includes("checkCompanyRunner") ||
      !lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY)
    ) {
      throw unavailable(
        "workspace_protocol_unsupported",
        "The execution host does not support company runner checks",
      );
    }
    const relayReq: CompanyRunnerCheckRelay = {
      operation: "checkCompanyRunner",
      arguments: [request],
    };
    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCompanyRunnerCheckLocal(lease, relayReq)
      : relay.request(hostId, lease, relayReq);
  }

  async function dispatchCaptureLocal(lease: ActiveDeliveryLease, request: WorkspaceCaptureRelay) {
    const current = await revalidateLedgerLease(lease);
    const control = await workspaceCaptureControl(db, current.hostId, request);
    return dispatchLocal(current, control);
  }

  async function captureWorkspaceAttachment(hostId: string, input: WorkspaceCaptureControl) {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease || !permitsExecutionHostControl(lease.effectiveOperations, input))
      throw unavailable("execution_host_operation_unavailable", "The assigned host cannot capture workspace attachments");
    const request: WorkspaceCaptureRelay = { operation: input.operation, arguments: [input.arguments[1].commandId] };
    const expected = await workspaceCaptureControl(db, hostId, request);
    if (workspaceEvidenceDigest(expected) !== workspaceEvidenceDigest(input))
      throw new MaisterError("CONFLICT", "Workspace attachment request differs from its publication", {
        details: { reason: "stale_witness" },
      });
    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchCaptureLocal(lease, request)
      : relay.request(hostId, lease, request);
  }

  async function dispatchOutputVerificationLocal(
    lease: ActiveDeliveryLease,
    request: WorkspaceOutputVerificationRelay,
  ) {
    const current = await revalidateLedgerLease(lease);
    const control = await workspaceOutputVerificationControl(
      db,
      current.hostId,
      request,
    );
    return dispatchLocal(current, control);
  }

  async function verifyWorkspaceOutputs(
    hostId: string,
    input: WorkspaceOutputVerificationControl,
  ) {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (!lease || !permitsExecutionHostControl(lease.effectiveOperations, input)) {
      throw unavailable(
        "execution_host_operation_unavailable",
        "The assigned host cannot verify workspace outputs",
      );
    }
    const request: WorkspaceOutputVerificationRelay = {
      operation: input.operation,
      arguments: [input.arguments[1].commandId],
    };
    const expected = await workspaceOutputVerificationControl(db, hostId, request);
    if (workspaceEvidenceDigest(expected) !== workspaceEvidenceDigest(input)) {
      throw new MaisterError(
        "CONFLICT",
        "Output verification request differs from pinned revision state",
        { details: { reason: "command_digest_mismatch" } },
      );
    }
    return lease.mode === "wss" && lease.gatewayId === gatewayId
      ? dispatchOutputVerificationLocal(lease, request)
      : relay.request(hostId, lease, request);
  }

  const relay = createWssReadRelay({
    dispatchCaptureLocal,
    dispatchOutputVerificationLocal,
    db,
    gatewayId,
    readLocal,
    dispatchLedgerCommandLocal,
    dispatchProjectLocal,
    dispatchRunnerCheckLocal,
    dispatchCompanyBindingLocal,
    dispatchCompanyFacadeLocal,
    dispatchCompanyRunnerCheckLocal,
    dispatchBindingLocal: async (lease, request) =>
      dispatchLocal(lease, await bindingControl(db, lease.hostId, request)),
    dispatchObjectReadLocal: async (lease, request, expectedReference) => {
      const current = await revalidateLedgerLease(lease);

      return openWssObject(current, request.arguments[0], {
        range: request.arguments[1] ?? undefined,
        expectedReference,
      });
    },
    dispatchObjectUploadLocal: async (lease, request, bytes) => {
      const witness = await readLedgerCommand(db, lease.hostId, request);
      const { sha256 } = checkedUpload(witness, bytes);
      return sendWssObjectUpload(lease, request, witness, sha256, bytes);
    },
    dispatchMultiWindowUploadLocal: async (lease, row, helpers) => {
      const upload: ExecutionHostLedgerRelay = {
        operation: "uploadRuntimeObject",
        arguments: row.request.arguments,
      };
      const witness = await readLedgerCommand(db, lease.hostId, upload);
      if (!witness.owner)
        throw unavailable(
          "execution_host_command_not_owned",
          "The upload command has no committed owner",
        );
      const { attemptId, assignmentId, commandAttempts } =
        row.request.multiWindow;
      if (
        (commandAttempts !== undefined &&
          witness.owner.command.attempts !== commandAttempts) ||
        (assignmentId !== undefined &&
          witness.owner.command.executionAssignmentId !== assignmentId)
      ) {
        throw unavailable(
          "execution_host_command_not_owned",
          "The upload command attempt or assignment changed before delivery",
        );
      }
      return sendWssMultiWindowUpload(lease, upload, witness, {
        correlationId: row.id,
        attemptId,
        attemptExpiresAtMs: row.expiresAt.getTime(),
        helpers,
      });
    },
    createListener,
  });

  const capabilityRefresher = createOutboundCapabilityRefresher({
    db,
    readCapabilities: (lease) =>
      lease.mode === "wss" && lease.gatewayId === gatewayId
        ? readLocal(lease, { operation: "capabilities", arguments: [] })
        : relay.request(lease.hostId, lease, {
            operation: "capabilities",
            arguments: [],
          }),
    isDraining: () => draining,
    logger: log,
  });

  function reconcileBindings(lease: ActiveDeliveryLease): void {
    const supportsProjectBindings =
      lease.effectiveOperations.includes("applyProjectBinding");
    const supportsCompanyBindings =
      lease.effectiveOperations.includes("applyCompanyBinding") &&
      lease.effectiveOperations.includes(COMPANY_EXECUTION_CAPABILITY);
    if (
      draining ||
      (!supportsProjectBindings && !supportsCompanyBindings) ||
      reconcilingBindings.has(lease.hostId) ||
      reconcilingBindings.size >= 8
    ) return;
    reconcilingBindings.add(lease.hostId);
    void (async () => {
      if (supportsProjectBindings) {
        for (const request of await pendingBindings(db, lease)) {
          if (draining) return;
          const result = lease.mode === "wss"
            ? await dispatchLocal(lease, await bindingControl(db, lease.hostId, request))
            : await relay.request(lease.hostId, lease, request);
          await acknowledgeBinding(db, lease, request, result);
        }
      }
      if (supportsCompanyBindings) {
        for (const request of await pendingCompanyBindings(db, lease)) {
          if (draining) return;
          const result = lease.mode === "wss"
            ? await dispatchCompanyBindingLocal(lease, request)
            : await relay.request(lease.hostId, lease, request);
          await acknowledgeCompanyBinding(db, lease, request, result);
        }
      }
      if (draining) return;
      if (supportsProjectBindings) {
        const candidate = await pendingProjectRunnerReadiness(db, lease);
        if (candidate)
          await refreshProjectRunnerReadiness(db, lease, candidate, (request) => read(lease.hostId, request));
      }
      if (draining) return;
      if (
        supportsCompanyBindings &&
        lease.effectiveOperations.includes("checkCompanyRunner")
      ) {
        for (const candidate of await pendingCompanyRunnerReadiness(db, lease)) {
          if (draining) return;
          await refreshCompanyRunnerReadiness(db, lease, candidate, (request) =>
            checkCompanyRunner(lease.hostId, request),
          );
        }
      }
    })().catch((error: unknown) => {
      log.warn(
        { hostId: lease.hostId, ...queryErrorDiagnostics(error) },
        "execution host binding reconciliation deferred",
      );
    }).finally(() => reconcilingBindings.delete(lease.hostId));
  }

  async function reconcileHttpsBindings(hostId: string, sessionId: string): Promise<void> {
    if (draining) return;
    const lease = await readActiveDeliveryLease(db, hostId);
    if (lease?.mode === "httpsPoll" && lease.sessionId === sessionId) {
      capabilityRefresher.trigger(lease);
      reconcileBindings(lease);
    }
  }

  async function ensureHttpsEventConsumer(
    hostId: string,
    sessionId: string,
  ): Promise<void> {
    if (draining) return;
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      !lease ||
      lease.mode !== "httpsPoll" ||
      lease.sessionId !== sessionId ||
      !lease.effectiveOperations.includes("streamRuntimeEvents") ||
      !lease.effectiveOperations.includes("acknowledgeRuntimeEvents")
    )
      return;
    const [host] = await db
      .select({ hostKey: executionHosts.hostKey })
      .from(executionHosts)
      .where(eq(executionHosts.id, hostId));
    if (!host || draining) return;
    startRuntimeEventConsumer({
      db,
      executionHostId: hostId,
      delivery: lease,
      transport: createOutboundEventTransport({
        db,
        lease,
        hostKey: host.hostKey,
        request: (operation, claimOwner) => {
          if (operation.operation === "streamRuntimeEvents")
            return relay.request(hostId, lease, operation);
          if (!claimOwner)
            throw unavailable(
              "event_ack_authority",
              "The runtime event ACK requires the current consumer",
            );
          return relay.request(hostId, lease, { ...operation, claimOwner });
        },
      }),
    });
  }

  async function read(
    hostId: string,
    request: ExecutionHostRead,
  ): Promise<ExecutionHostReadResult> {
    if (request.operation === "streamRuntimeEvents")
      throw unavailable(
        "execution_host_event_lane_required",
        "Runtime event pages require the live delivery owner",
      );
    if (draining)
      throw unavailable(
        "execution_host_gateway_draining",
        "Execution host gateway is shutting down",
      );
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease)
      throw unavailable(
        "execution_host_gateway_unavailable",
        "The host has no live read channel",
      );
    if (!permitsExecutionHostControl(lease.effectiveOperations, request))
      throw unavailable(
        "execution_host_operation_unavailable",
        "The host did not negotiate this read operation",
      );
    if (lease.gatewayId !== gatewayId)
      await assertExecutionHostReadOwner(db, hostId, request);

    return lease.gatewayId === gatewayId
      ? readLocal(lease, request)
      : relay.request(hostId, lease, request);
  }

  async function openObject(
    hostId: string,
    objectId: string,
    opts: RuntimeObjectReadOptions,
  ): Promise<RuntimeObjectContentStream> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (
      !lease ||
      !lease.effectiveOperations.includes("openRuntimeObjectContent")
    )
      throw unavailable(
        "execution_host_operation_unavailable",
        "The Web socket owner cannot serve this object transfer",
      );

    const { operation, range, verifyTransfer } = await describeObjectTransfer(
      lease,
      objectId,
      opts,
    );
    const { reply, transferBytes } = await relay.requestObjectRead(
      hostId,
      lease,
      operation,
      range,
      opts.signal,
    );
    const headers = verifyTransfer(reply);

    if (!transferBytes || transferBytes.byteLength !== range.length)
      throw runtimeObjectResponseIntegrityError();

    return {
      ...headers,
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          if (transferBytes.byteLength > 0) controller.enqueue(transferBytes);
          controller.close();
        },
      }),
    };
  }

  async function describeObjectTransfer(
    lease: ActiveDeliveryLease,
    objectId: string,
    opts: RuntimeObjectReadOptions,
  ) {
    const hostId = lease.hostId;
    const reference = opts.expectedReference;

    if (reference && reference.objectId !== objectId)
      throw runtimeObjectResponseIntegrityError();
    const object =
      reference ?? (await findAvailableRuntimeObjectSeal(db, hostId, objectId));

    if (!object || object.sizeBytes === null || !object.sha256)
      throw new MaisterError(
        "PRECONDITION",
        "The host has no available runtime object",
        {
          details: { reason: "runtime_object_missing", objectId },
        },
      );
    const size = Number(object.sizeBytes);
    const start = opts.range?.start ?? 0;
    const end = opts.range?.end ?? size - 1;
    const length = end - start + 1;

    if (
      !Number.isSafeInteger(size) ||
      start < 0 ||
      end >= size ||
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      length < 0 ||
      length > MAX_OBJECT_RESPONSE_BYTES ||
      (opts.range && length === 0)
    )
      throw new MaisterError(
        "PRECONDITION",
        "The runtime object range exceeds the transfer window",
        {
          details: { reason: "runtime_object_range_invalid" },
        },
      );
    const reprDigest = objectDigest(object.sha256);
    const etag = objectEtag(object.generation, object.sha256);
    const operation = {
      operation: "openRuntimeObjectContent",
      arguments: [objectId, opts.range ? { start, end } : null],
    } satisfies Extract<
      ExecutionHostControl,
      { operation: "openRuntimeObjectContent" }
    >;
    const verifyTransfer = (result: ExecutionHostReadResult) => {
      if (result.status !== (opts.range ? 206 : 200)) {
        if (
          result.body &&
          typeof result.body === "object" &&
          "reason" in result.body &&
          result.body.reason === "runtime_object_integrity_mismatch"
        )
          throw runtimeObjectResponseIntegrityError();
        throw supervisorErrorToMaister(
          result.status,
          result.body,
          "ACP_PROTOCOL",
        );
      }
      const parsed = objectResponseHeaders.safeParse(result.body);
      if (
        !parsed.success ||
        parsed.data.contentLength !== length ||
        parsed.data.reprDigest !== reprDigest ||
        parsed.data.etag !== etag ||
        parsed.data.contentRange !==
          (opts.range ? `bytes ${start}-${end}/${size}` : null)
      )
        throw runtimeObjectResponseIntegrityError();
      return parsed.data;
    };

    return {
      operation,
      range: {
        start,
        length,
        sha256: object.sha256,
        expectedReference: reference,
      },
      verifyTransfer,
    };
  }

  async function openWssObject(
    lease: ActiveDeliveryLease,
    objectId: string,
    opts: RuntimeObjectReadOptions,
  ): Promise<RuntimeObjectContentStream> {
    const { operation, range, verifyTransfer } = await describeObjectTransfer(
      lease,
      objectId,
      opts,
    );
    const ticket = objectData.offerRead(lease, {
      ...range,
      signal: opts.signal,
      nowMs: await databaseNowMs(db),
    });

    try {
      const headers = verifyTransfer(
        await dispatchLocal(lease, operation, ticket.offer),
      );
      const body = await ticket.body;

      return { body, ...headers };
    } catch (error) {
      ticket.cancel();
      throw error;
    }
  }

  async function upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    if (draining || connections.size >= maxSockets) {
      socket.end(
        "HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\nRetry-After: 2\r\nContent-Length: 0\r\n\r\n",
      );

      return;
    }
    connections.add(socket);
    socket.on("error", (error: Error) => {
      log.debug(
        { errorType: error.name },
        "execution host upgrade socket failed",
      );
    });
    socket.once("close", () => connections.delete(socket));
    try {
      if (request.method !== "GET" || request.url !== EXECUTION_HOST_WSS_PATH) {
        throw new EnrollmentProblem(
          400,
          "invalid_upgrade",
          "Request the execution-host v1 control subprotocol",
        );
      }
      if (request.headers["sec-websocket-protocol"] === OBJECT_DATA_PROTOCOL) {
        await objectData.upgrade(request, socket, head);

        return;
      }
      if (request.headers["sec-websocket-protocol"] !== EXECUTION_HOST_CONTROL_PROTOCOL)
        throw new EnrollmentProblem(
          400,
          "invalid_upgrade",
          "Request an execution-host v1 subprotocol",
        );
      const match = /^Bearer eho1\.([a-f0-9-]{36})$/u.exec(
        request.headers.authorization ?? "",
      );

      if (!match)
        throw new EnrollmentProblem(
          401,
          "missing_session_offer",
          "Attach with a signed session offer",
        );
      const attachment = await attachWssOffer(db, match[1], gatewayId);

      if (draining || socket.destroyed) {
        release(attachment);
        socket.destroy();

        return;
      }
      socket.once("close", () => release(attachment));
      handshakes.set(request, attachment);
      server.handleUpgrade(request, socket, head, (connected) =>
        monitor(connected, attachment),
      );
    } catch (error) {
      await rejectUpgrade(socket, error);
    }
  }

  async function closeGateway(): Promise<void> {
    draining = true;
    const dataClosed = objectData.close();
    const closed = new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });

    for (const socket of server.clients)
      socket.close(1012, "Gateway restarting");
    const deadline = setTimeout(() => {
      for (const socket of connections) socket.destroy();
    }, 1000);

    try {
      await Promise.all([closed, dataClosed]);
      await Promise.all(cleanups);
      await relay.shutdown();
    } finally {
      clearTimeout(deadline);
      for (const socket of connections) socket.destroy();
    }
  }

  return {
    upgrade,
    shutdown: () => (shutdownPromise ??= closeGateway()),
    read,
    projectOperation,
    checkProjectRunner,
    applyCompanyBinding,
    probeCompanyFacade,
    checkCompanyRunner,
    captureWorkspaceAttachment,
    verifyWorkspaceOutputs,
    openObject,
    cancelPrompt,
    deleteSession,
    prepareMcp,
    workspacePublication,
    observeWaitWorkspaceHead,
    steer,
    checkpointSession,
    retireCommand,
    reserveRuntimeObject,
    deleteRuntimeObject,
    uploadRuntimeObject,
    createSession,
    deliverInput,
    stopWorkspacePreparation: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(hostId, commandId, "stopWorkspacePreparation"),
    sendWorkspacePreparation: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendWorkspacePreparation",
      ),
    sendWorkspaceMaterialization: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "sendWorkspaceMaterialization",
      ),
    sendRetainedWorkspaceCommand: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(hostId, commandId, "sendRetainedWorkspaceCommand"),
    sendWorkspaceIntegrityCommand: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(hostId, commandId, "sendWorkspaceIntegrityCommand"),
    sendWorkspaceGitCommand: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(hostId, commandId, "sendWorkspaceGitCommand"),
    sendWorkspaceWorkload: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(hostId, commandId, "sendWorkspaceWorkload"),
    cancelWorkspaceWorkload: (hostId: string, commandId: string) =>
      sendAddressedWorkspaceCommand(
        hostId,
        commandId,
        "cancelWorkspaceWorkload",
      ),
    startPrompt,
    subscribeReceive: relay.subscribeReceive,
    ensureHttpsEventConsumer,
    reconcileHttpsBindings,
  };
}
