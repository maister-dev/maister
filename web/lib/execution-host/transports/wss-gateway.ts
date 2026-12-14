import type { ProjectRunnerCheckRelay } from "../../../../runtime/execution-host-runner-check";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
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
import type { ObjectTransferOffer } from "../../../../runtime/execution-host-object-transfer";
import type {
  CreateSessionResult,
  PromptAccepted,
} from "@/lib/supervisor-client";
import type {
  ExecutionHostControl,
  ExecutionHostControlCommand,
  ExecutionHostLedgerOperation,
  ExecutionHostLedgerRelay,
} from "../../../../runtime/execution-host-control";
import {
  acknowledgeBinding,
  bindingControl,
  pendingBindings,
} from "../project-binding-delivery";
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

import { and, eq } from "drizzle-orm";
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
  readWssCommand,
  readWssReply,
} from "../../../../runtime/execution-host-control";
import { OBJECT_DATA_PROTOCOL } from "../../../../runtime/execution-host-object-transfer";
import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../../../runtime/object-integrity";

import {
  readLedgerControl,
  readLedgerCommand,
  renderLedgerControl,
} from "./ledger-control";
import {
  assertExecutionHostReadOwner,
  validateExecutionHostReadResult,
} from "./read-authority";
import { readProjectRunnerCheckResult, runnerCheckWorkloadControl, supportsProjectRunnerCheck } from "../project-runner-check";
import { createWssReadRelay } from "./wss-read-relay";
import { createWssObjectDataGateway } from "./wss-object-data";

import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import { executionHosts } from "@/lib/db/schema";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/problem";
import { readTransportCommandReceipt } from "@/lib/execution-host/command-receipt";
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
  wasProvenUnsent,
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
        const frame = readWssReply(decodeControlJson(data, HOST_WSS_MAX_BYTES));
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
    transfer?: ObjectTransferOffer,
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
    if (!lease.effectiveOperations.includes(request.operation))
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
    const correlationId = transfer?.correlationId ?? randomUUID();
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
      }, executionHostControlTimeoutMs(request.operation));

      reader.pending.set(correlationId, { command, resolve, reject, deadline });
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
    const command = await readLedgerControl(db, lease.hostId, request);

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

  async function deliverLedgerCommand(
    hostId: string,
    request: ExecutionHostLedgerRelay,
  ): Promise<ExecutionHostReadResult> {
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease) {
      const refusal = new MaisterError("EXECUTOR_UNAVAILABLE", "The original execution host has no active delivery lease", {
        details: { reason: "execution_host_lease_unavailable", transport: "not_sent" },
      });
      await recordOutboundPreflightRefusal(db, request.arguments[0], refusal);
      throw refusal;
    }
    if (!lease.effectiveOperations.includes(request.operation)) {
      const refusal = new MaisterError("EXECUTOR_UNAVAILABLE", "The original execution host is waiting for a capable transport", {
        details: { reason: "waiting_for_transport_capability", transport: "not_sent", hostId, operation: request.operation, mode: lease.mode },
      });
      await recordOutboundPreflightRefusal(db, request.arguments[0], refusal);
      throw refusal;
    }
    const delivery =
      lease.mode === "wss" && lease.gatewayId === gatewayId
        ? dispatchLedgerCommandLocal(lease, request)
        : relay.request(hostId, lease, request);

    return delivery.catch((cause: unknown) => {
      throw unknownCommandOutcome(request.operation, "network", cause);
    });
  }

  async function sendLedgerCommand(
    hostId: string,
    request: ExecutionHostLedgerRelay,
  ) {
    const witness = await readLedgerCommand(db, hostId, request);

    renderLedgerControl(request, witness);
    const { target } = witness;
    const result =
      (await recoverLedgerReply(hostId, request, witness)) ??
      (await deliverLedgerCommand(hostId, request));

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

    return { result, target };
  }

  async function recoverLedgerReply(
    hostId: string,
    request: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
  ): Promise<ExecutionHostReadResult | undefined> {
    const { command, hostKey } = witness.owner;
    // Addressed workspace commands use their separate Stage C receipt and
    // reconciler before entering this transport with an existing command.
    if (
      command.kind.startsWith("workspace.") ||
      wasProvenUnsent(command) ||
      (command.attempts < 2 &&
        command.transportState !== "unknown" &&
        command.transportState !== "reconciliation_required")
    )
      return;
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
      const evidence = receipt.evidenceV2;
      const expectedDigest =
        command.requestSha256 ?? command.createIntent?.requestSha256;
      if (
        receipt.commandId !== command.id ||
        receipt.runId !== command.runId ||
        receipt.kind !== command.kind ||
        receipt.assignmentEpoch !== command.assignmentEpoch ||
        (expectedDigest && evidence?.requestSha256 !== expectedDigest) ||
        (evidence &&
          (evidence.hostKey !== hostKey ||
            evidence.assignmentId !== command.executionAssignmentId)) ||
        (command.kind === "session.prompt" &&
          evidence?.hostSessionId !== witness.target)
      )
        throw new Error(
          "The retained command receipt identifies a different request or owner",
        );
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
  ) {
    const { owner, target } = witness;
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
    if (bytes.byteLength > MAX_OBJECT_RESPONSE_BYTES)
      throw new MaisterError(
        "PRECONDITION",
        "Runtime object upload exceeds the transfer window",
        {
          details: { reason: "runtime_object_too_large" },
        },
      );
    return { target, generation, sizeBytes, sha256 };
  }

  async function sendWssObjectUpload(
    lease: ActiveDeliveryLease,
    upload: ExecutionHostLedgerRelay,
    witness: Awaited<ReturnType<typeof readLedgerCommand>>,
    sha256: string,
    bytes: Uint8Array,
  ): Promise<ExecutionHostReadResult> {
    const current = await revalidateLedgerLease(lease);
    const ticket = objectData.offerUpload(current, sha256, bytes);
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

  async function uploadRuntimeObject(
    hostId: string,
    commandId: string,
    bytes: Uint8Array,
  ): Promise<RuntimeObjectMetadata> {
    const upload = {
      operation: "uploadRuntimeObject",
      arguments: [commandId],
    } satisfies ExecutionHostLedgerRelay;
    const witness = await readLedgerCommand(db, hostId, upload);
    const { target, generation, sizeBytes, sha256 } = checkedUpload(
      witness,
      bytes,
    );
    const lease = await readActiveDeliveryLease(db, hostId);

    if (!lease || !lease.effectiveOperations.includes("uploadRuntimeObject"))
      throw unavailable(
        "execution_host_operation_unavailable",
        "The Web socket owner cannot upload this runtime object",
      );
    let result: ExecutionHostReadResult;

    try {
      const retained = await recoverLedgerReply(hostId, upload, witness);
      if (retained) result = retained;
      else if (lease.mode === "httpsPoll" || lease.gatewayId !== gatewayId)
        result = await relay.requestObjectUpload(
          hostId,
          lease,
          upload,
          sha256,
          bytes,
        );
      else
        result = await sendWssObjectUpload(
          lease,
          upload,
          witness,
          sha256,
          bytes,
        );
    } catch (error) {
      if (error instanceof MaisterError && error.details?.reason === OUTBOUND_RECEIPT_UNPROVEN)
        throw error;
      throw unknownCommandOutcome("uploadRuntimeObject", "network", error);
    }
    if (result.status >= 400) {
      const error = supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );
      if (error.details?.reason === "command_in_progress")
        throw unknownCommandOutcome("uploadRuntimeObject", "command_receipt_pending", error);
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
      | "sendWorkspacePreparation"
      | "sendWorkspaceMaterialization"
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

  const relay = createWssReadRelay({
    db,
    gatewayId,
    readLocal,
    dispatchLedgerCommandLocal,
    dispatchRunnerCheckLocal,
    dispatchBindingLocal: async (lease, request) =>
      dispatchLocal(lease, await bindingControl(db, lease.hostId, request)),
    dispatchObjectReadLocal: async (lease, request, expectedReference) => {
      const current = await revalidateLedgerLease(lease);
      return openObjectOnLease(current, request.arguments[0], {
        range: request.arguments[1] ?? undefined,
        expectedReference,
      });
    },
    dispatchObjectUploadLocal: async (lease, request, bytes) => {
      const witness = await readLedgerCommand(db, lease.hostId, request);
      const { sha256 } = checkedUpload(witness, bytes);
      return sendWssObjectUpload(lease, request, witness, sha256, bytes);
    },
    createListener,
  });

  function reconcileBindings(lease: ActiveDeliveryLease): void {
    if (
      draining ||
      !lease.effectiveOperations.includes("applyProjectBinding") ||
      reconcilingBindings.has(lease.hostId) ||
      reconcilingBindings.size >= 8
    ) return;
    reconcilingBindings.add(lease.hostId);
    void (async () => {
      for (const request of await pendingBindings(db, lease)) {
        if (draining) return;
        const result = lease.mode === "wss"
          ? await dispatchLocal(lease, await bindingControl(db, lease.hostId, request))
          : await relay.request(lease.hostId, lease, request);
        await acknowledgeBinding(db, lease, request, result);
      }
      if (draining) return;
      const candidate = await pendingProjectRunnerReadiness(db, lease);
      if (candidate)
        await refreshProjectRunnerReadiness(db, lease, candidate, (request) => read(lease.hostId, request));
    })().catch((error: unknown) => {
      log.warn(
        { hostId: lease.hostId, ...queryErrorDiagnostics(error) },
        "execution host project binding reconciliation deferred",
      );
    }).finally(() => reconcilingBindings.delete(lease.hostId));
  }

  async function reconcileHttpsBindings(hostId: string, sessionId: string): Promise<void> {
    if (draining) return;
    const lease = await readActiveDeliveryLease(db, hostId);
    if (lease?.mode === "httpsPoll" && lease.sessionId === sessionId)
      reconcileBindings(lease);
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
    if (!lease.effectiveOperations.includes(request.operation))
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
    return openObjectOnLease(lease, objectId, opts);
  }

  async function openObjectOnLease(
    lease: ActiveDeliveryLease,
    objectId: string,
    opts: RuntimeObjectReadOptions,
  ): Promise<RuntimeObjectContentStream> {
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
          details: { reason: "invalid_runtime_object_range" },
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

    if (lease.mode === "httpsPoll" || lease.gatewayId !== gatewayId) {
      const { reply, transferBytes } = await relay.requestObjectRead(
        hostId,
        lease,
        operation,
        { start, length, sha256: object.sha256, expectedReference: reference },
        opts.signal,
      );
      const headers = verifyTransfer(reply);
      if (!transferBytes || transferBytes.byteLength !== length)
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
    const ticket = objectData.offerRead(lease, {
      start,
      length,
      sha256: object.sha256,
      signal: opts.signal,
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
    checkProjectRunner,
    openObject,
    cancelPrompt,
    deleteSession,
    checkpointSession,
    retireCommand,
    reserveRuntimeObject,
    deleteRuntimeObject,
    uploadRuntimeObject,
    createSession,
    deliverInput,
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
