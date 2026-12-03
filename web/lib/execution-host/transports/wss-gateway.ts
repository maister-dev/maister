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
import type {
  ExecutionHostRead,
  ExecutionHostReadResult,
} from "../../../../runtime/execution-host-reads";

import { createHash, randomBytes, randomUUID } from "node:crypto";
import { STATUS_CODES } from "node:http";

import { and, eq, gt, inArray, isNull } from "drizzle-orm";
import pino from "pino";
import { WebSocket, WebSocketServer } from "ws";
import { z } from "zod";

import {
  decodeControlJson,
  HOST_CONTROL_MAX_BYTES,
  HOST_WSS_MAX_BYTES,
} from "../../../../runtime/execution-host-reads";
import {
  executionHostControlTimeoutMs,
  parsePermissionInput,
  readWssCommand,
  readWssReply,
} from "../../../../runtime/execution-host-control";
import { OBJECT_DATA_PROTOCOL } from "../../../../runtime/execution-host-object-transfer";
import {
  MAX_OBJECT_RESPONSE_BYTES,
  objectDigest,
  objectEtag,
} from "../../../../runtime/object-integrity";
import { canReconcileWorkspaceCommand } from "../../../../runtime/workspace-prepare";
import { queryErrorDiagnostics } from "@/lib/db/pg-error";
import {
  executionAssignments,
  executionCommands,
  executionHosts,
  executionRuntimeObjects,
  workspaces,
} from "@/lib/db/schema";
import { readPromptRequest } from "@/lib/execution-host/command-request";
import { isAdmissible } from "@/lib/execution-host/assignments";
import { readCreateIntent } from "@/lib/execution-host/create-intent";
import { enrollmentError } from "@/lib/execution-host/enrollment/http";
import { EnrollmentProblem } from "@/lib/execution-host/enrollment/redemption";
import { startRuntimeEventConsumer } from "@/lib/execution-host/events/consumer";
import { createOutboundEventTransport } from "@/lib/execution-host/events/outbound-delivery";
import { runtimeObjectResponseIntegrityError } from "@/lib/execution-host/runtime-object-response";
import { readRuntimeObjectMetadata } from "@/lib/execution-host/runtime-object-metadata";
import { readCommandRetirementProof } from "@/lib/execution-host/retirement";
import {
  retainedWorkspaceCancellation,
  retainedWorkspaceMaterializeRequest,
  retainedWorkspacePrepareRequest,
  retainedWorkspaceWorkloadRequest,
} from "@/lib/execution-host/workspace-prepare-delivery";
import {
  WorkspaceEvidenceObjectSchema,
  WorkspacePrepareAcceptanceSchema,
  WorkspaceStatusSchema,
} from "@/lib/execution-host/workspace-prepare-schema";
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
  readScopedSessionInventory,
  UNKNOWN_OUTCOME_TRANSPORT,
} from "@/lib/supervisor-client";

import { createWssReadRelay } from "./wss-read-relay";
import { createWssObjectDataGateway } from "./wss-object-data";

const log = pino({ name: "execution-host-wss-gateway" });
const maxSockets = 256;
const maxReadsPerSocket = 16;
const controlProtocol = "maister.execution-host.v1";
const attachmentHeader = "X-Maister-Attachment-Id";
const objectResponseHeaders = z.strictObject({
  contentRange: z.string().max(128).nullable(),
  contentLength: z.int().min(0).max(MAX_OBJECT_RESPONSE_BYTES),
  contentDigest: z.string().max(128),
  reprDigest: z.string().max(128),
  etag: z.string().max(128),
});
const ledgerCommandKinds = {
  cancelPrompt: "session.cancel",
  createSession: "session.create",
  deleteSession: "session.delete",
  deliverInput: "session.input",
  startPrompt: "session.prompt",
  sendWorkspacePreparation: "workspace.prepare",
  sendWorkspaceMaterialization: "workspace.materialize",
  sendWorkspaceWorkload: "workspace.run",
  cancelWorkspaceWorkload: "workspace.cancel",
  reserveRuntimeObject: "runtime_object.reserve",
  deleteRuntimeObject: "runtime_object.delete",
  uploadRuntimeObject: "runtime_object.upload",
} as const;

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

  async function assertReadOwner(
    hostId: string,
    request: ExecutionHostRead,
  ): Promise<void> {
    if (request.operation === "listSessionsForRun") {
      const [runId] = request.arguments;
      const [owner] = await db
        .select({ id: executionAssignments.id })
        .from(executionAssignments)
        .where(
          and(
            eq(executionAssignments.executionHostId, hostId),
            eq(executionAssignments.runId, runId),
          ),
        )
        .limit(1);
      if (!owner)
        throw unavailable(
          "execution_host_run_not_owned",
          "This host has no assignment for the Run",
        );
      return;
    }
    if (
      request.operation === "getWorkspaceStatus" ||
      request.operation === "getWorkspaceDiff" ||
      request.operation === "getWorkspaceLog"
    ) {
      const handle = request.arguments[0];
      const generation =
        request.operation === "getWorkspaceStatus"
          ? request.arguments[1]
          : request.arguments[1].generation;
      const [owner] = await db
        .select({ id: workspaces.id })
        .from(workspaces)
        .where(
          and(
            eq(workspaces.executionHostId, hostId),
            eq(workspaces.executionWorkspaceId, handle),
            eq(workspaces.workspaceGeneration, generation),
            eq(workspaces.ownershipKind, "host_owned"),
            isNull(workspaces.removedAt),
          ),
        )
        .limit(1);
      if (!owner)
        throw unavailable(
          "execution_host_workspace_not_owned",
          "The host does not retain this workspace generation",
        );
      return;
    }
    if (request.operation === "streamRuntimeEvents")
      throw unavailable(
        "execution_host_event_lane_required",
        "Runtime event pages require the live delivery owner",
      );
    if (
      request.operation !== "getCommandReceipt" &&
      request.operation !== "getWorkspaceCommandReceipt"
    )
      return;
    const [owner] = await db
      .select({ id: executionCommands.id })
      .from(executionCommands)
      .where(
        and(
          eq(executionCommands.id, request.arguments[0]),
          eq(executionCommands.executionHostId, hostId),
          gt(executionCommands.attempts, 0),
        ),
      );
    if (!owner) {
      log.debug(
        { hostId, operation: request.operation },
        "execution host command receipt refused",
      );
      throw unavailable(
        "execution_host_command_not_owned",
        "The requested command has no delivery attempt on this execution host",
      );
    }
  }
  const server = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: HOST_WSS_MAX_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(controlProtocol) ? controlProtocol : false,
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
          if (status !== "active" || draining || eventsBound) return;
          const lease = await readActiveDeliveryLease(db, attachment.hostId);
          if (
            !lease ||
            lease.attachmentId !== attachment.attachmentId ||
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
        if (
          (waiting.command.payload.operation === "getCommandReceipt" ||
            waiting.command.payload.operation ===
              "getWorkspaceCommandReceipt") &&
          frame.payload.result.status === 200
        ) {
          const body = frame.payload.result.body;
          if (
            !body ||
            typeof body !== "object" ||
            !("commandId" in body) ||
            body.commandId !== waiting.command.payload.arguments[0]
          ) {
            throw new Error(
              "Execution host receipt did not match the requested command",
            );
          }
        }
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
    await assertReadOwner(lease.hostId, request);
    const result = await dispatchLocal(lease, request);
    if (request.operation === "listSessionsForRun" && result.status === 200) {
      const body = result.body;
      if (
        !body ||
        typeof body !== "object" ||
        !("version" in body) ||
        !("records" in body)
      )
        throw new MaisterError(
          "EXECUTOR_UNAVAILABLE",
          "The supervisor did not attest scoped process inventory",
          {
            details: {
              reason: "session_inventory_unproven",
              runId: request.arguments[0],
            },
          },
        );
      readScopedSessionInventory(
        request.arguments[0],
        body.version,
        body.records,
      );
      await assertReadOwner(lease.hostId, request);
    }
    if (request.operation === "getWorkspaceStatus" && result.status === 200) {
      const status = WorkspaceStatusSchema.safeParse(result.body);
      const [handle, generation] = request.arguments;
      if (
        !status.success ||
        status.data.workspace.handle !== handle ||
        status.data.workspace.generation !== generation
      )
        throw new MaisterError(
          "ACP_PROTOCOL",
          "Workspace status identifies a different retained workspace",
        );
      await assertReadOwner(lease.hostId, request);
    }
    if (
      (request.operation === "getWorkspaceDiff" ||
        request.operation === "getWorkspaceLog") &&
      result.status === 200
    ) {
      const object = WorkspaceEvidenceObjectSchema.safeParse(result.body);
      if (
        !object.success ||
        object.data.generation !== request.arguments[1].generation ||
        (request.operation === "getWorkspaceLog" &&
          request.arguments[1].base !== undefined &&
          (object.data.baseCommit !== request.arguments[1].base ||
            object.data.headCommit !== request.arguments[1].head))
      )
        throw new MaisterError(
          "ACP_PROTOCOL",
          "Workspace evidence identifies a different retained workspace generation",
        );
      await assertReadOwner(lease.hostId, request);
    }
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

  async function resolveLedgerCommand(
    hostId: string,
    request:
      | ExecutionHostLedgerRelay
      | { operation: "uploadRuntimeObject"; arguments: [commandId: string] },
  ) {
    const [commandId] = request.arguments;
    if (request.operation === "retireCommand")
      throw new Error("Receipt retirement requires a terminal command witness");
    const kind = ledgerCommandKinds[request.operation];
    const [owner] = await db
      .select({
        command: executionCommands,
        hostKey: executionHosts.hostKey,
        assignmentState: executionAssignments.state,
        workspaceId: executionAssignments.executionWorkspaceId,
      })
      .from(executionCommands)
      .innerJoin(
        executionHosts,
        eq(executionHosts.id, executionCommands.executionHostId),
      )
      .innerJoin(
        executionAssignments,
        and(
          eq(executionAssignments.id, executionCommands.executionAssignmentId),
          eq(executionAssignments.runId, executionCommands.runId),
          eq(executionAssignments.epoch, executionCommands.assignmentEpoch),
          eq(
            executionAssignments.executionHostId,
            executionCommands.executionHostId,
          ),
        ),
      )
      .where(
        and(
          eq(executionCommands.id, commandId),
          eq(executionCommands.executionHostId, hostId),
          eq(executionCommands.kind, kind),
          canReconcileWorkspaceCommand(kind)
            ? inArray(executionCommands.state, ["delivering", "accepted"])
            : eq(executionCommands.state, "delivering"),
          gt(executionCommands.attempts, 0),
        ),
      );
    const target = owner?.command.targetSessionId;
    if (
      !owner ||
      !isAdmissible(
        kind,
        owner.assignmentState,
        request.operation === "deliverInput"
          ? { inputAction: parsePermissionInput(owner.command.payload).action }
          : {},
      ) ||
      (!target &&
        request.operation !== "createSession" &&
        request.operation !== "sendWorkspacePreparation") ||
      ((request.operation === "sendWorkspaceMaterialization" ||
        request.operation === "sendWorkspaceWorkload" ||
        request.operation === "cancelWorkspaceWorkload") &&
        target !== owner.workspaceId)
    ) {
      log.debug(
        { hostId, commandId, kind },
        "execution host command has no committed owner",
      );
      throw unavailable(
        "execution_host_command_not_owned",
        "The command has no admissible assignment on this host",
      );
    }
    if (
      request.operation === "reserveRuntimeObject" ||
      request.operation === "uploadRuntimeObject" ||
      request.operation === "deleteRuntimeObject"
    ) {
      const [declaration] = target
        ? await db
            .select()
            .from(executionRuntimeObjects)
            .where(
              and(
                eq(executionRuntimeObjects.id, target),
                eq(executionRuntimeObjects.runId, owner.command.runId),
                eq(executionRuntimeObjects.executionHostId, hostId),
                eq(
                  executionRuntimeObjects.executionAssignmentId,
                  owner.command.executionAssignmentId,
                ),
                eq(
                  executionRuntimeObjects.assignmentEpoch,
                  owner.command.assignmentEpoch,
                ),
              ),
            )
        : [];
      const payload = owner.command.payload;
      if (request.operation === "deleteRuntimeObject") {
        if (
          !declaration ||
          declaration.generation !== payload.generation ||
          (declaration.state !== "deleting" && declaration.state !== "deleted")
        )
          throw unavailable(
            "execution_host_object_not_owned",
            "The object has no matching deletion claim",
          );
        return { owner, target };
      }
      const expiresAt =
        typeof payload.expiresAt === "string"
          ? Date.parse(payload.expiresAt)
          : null;
      if (
        !declaration ||
        payload.objectId !== target ||
        declaration.generation !== payload.generation ||
        declaration.declaredSha256 !== payload.sha256 ||
        Number(declaration.declaredSizeBytes ?? -1n) !== payload.sizeBytes ||
        (request.operation === "reserveRuntimeObject" &&
          (declaration.kind !== payload.kind ||
            declaration.logicalName !== payload.logicalName ||
            declaration.mimeType !== payload.mimeType ||
            declaration.retentionClass !== payload.retentionClass ||
            (declaration.expiresAt?.getTime() ?? null) !== expiresAt)) ||
        (declaration.state !== "pending" && declaration.state !== "available")
      )
        throw unavailable(
          "execution_host_object_not_owned",
          "The object command has no matching catalogue declaration",
        );
    }
    return { owner, target };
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
    const hostId = lease.hostId;
    if (request.operation === "retireCommand") {
      const [commandId] = request.arguments;
      const proof = await readCommandRetirementProof(db, hostId, commandId);
      return dispatchLocal(await revalidateLedgerLease(lease), {
        operation: request.operation,
        arguments: [commandId, proof],
      });
    }
    const { owner, target } = await resolveLedgerCommand(hostId, request);
    const current = await revalidateLedgerLease(lease);
    const { command, hostKey } = owner;
    log.debug(
      {
        hostId,
        commandId: command.id,
        operation: request.operation,
        assignmentId: command.executionAssignmentId,
        generation: lease.generation.toString(),
      },
      "sending fenced execution host command",
    );
    if (request.operation === "sendWorkspacePreparation") {
      return dispatchLocal(current, {
        operation: request.operation,
        arguments: [retainedWorkspacePrepareRequest(command, hostKey)],
      });
    }
    if (request.operation === "createSession") {
      const { envelope } = readCreateIntent(command, hostKey);
      return dispatchLocal(current, {
        operation: "createSession",
        arguments: [
          {
            ...envelope,
            command: { ...envelope.command, kind: "session.create" },
          },
        ],
      });
    }
    if (!target)
      throw unavailable(
        "execution_host_command_not_owned",
        "The command has no recorded session",
      );
    if (request.operation === "sendWorkspaceMaterialization")
      return dispatchLocal(current, {
        operation: request.operation,
        arguments: [
          target,
          retainedWorkspaceMaterializeRequest(command, hostKey),
        ],
      });
    if (request.operation === "sendWorkspaceWorkload")
      return dispatchLocal(current, {
        operation: request.operation,
        arguments: [target, retainedWorkspaceWorkloadRequest(command, hostKey)],
      });
    if (request.operation === "cancelWorkspaceWorkload") {
      const cancel = retainedWorkspaceCancellation(command, hostKey);
      return dispatchLocal(current, {
        operation: request.operation,
        arguments: [target, cancel.targetCommandId, cancel.request],
      });
    }
    if (request.operation === "startPrompt") {
      const {
        command: identity,
        fence,
        payload,
      } = readPromptRequest(command, hostKey);
      return dispatchLocal(current, {
        operation: "startPrompt",
        arguments: [target, { command: identity, fence, payload }],
      });
    }
    const fence = {
      hostKey,
      assignmentId: command.executionAssignmentId,
      assignmentEpoch: command.assignmentEpoch,
      runId: command.runId,
    };
    const identity = {
      id: command.id,
      issuedAt: command.createdAt.toISOString(),
    };
    if (request.operation === "reserveRuntimeObject")
      return dispatchLocal(current, {
        operation: request.operation,
        arguments: [
          {
            command: { ...identity, kind: "runtime_object.reserve" },
            fence,
            payload: command.payload,
          },
        ],
      });
    if (request.operation === "deleteRuntimeObject") {
      const generation = command.payload.generation;
      if (
        typeof generation !== "number" ||
        !Number.isSafeInteger(generation) ||
        generation < 1
      )
        throw new MaisterError(
          "CONFLICT",
          "The recorded runtime object generation is invalid",
          {
            details: { reason: "runtime_object_integrity_mismatch" },
          },
        );
      return dispatchLocal(current, {
        operation: request.operation,
        arguments: [
          target,
          {
            command: { ...identity, kind: "runtime_object.delete" },
            fence,
            payload: { generation },
          },
        ],
      });
    }
    if (request.operation === "deliverInput") {
      return dispatchLocal(current, {
        operation: "deliverInput",
        arguments: [
          target,
          {
            command: { ...identity, kind: "session.input" },
            fence,
            payload: parsePermissionInput(command.payload),
          },
        ],
      });
    }
    if (request.operation === "deleteSession") {
      return dispatchLocal(current, {
        operation: "deleteSession",
        arguments: [
          target,
          {
            command: { ...identity, kind: "session.delete" },
            fence,
            payload: {},
          },
        ],
      });
    }

    return dispatchLocal(current, {
      operation: "cancelPrompt",
      arguments: [
        target,
        {
          command: { ...identity, kind: "session.cancel" },
          fence,
          payload: {},
        },
      ],
    });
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
    if (
      !lease ||
      lease.mode !== "wss" ||
      !lease.effectiveOperations.includes(request.operation)
    ) {
      throw unavailable(
        "execution_host_operation_unavailable",
        "The active transport cannot deliver this command",
      );
    }
    const delivery =
      lease.gatewayId === gatewayId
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
    const { target, owner } = await resolveLedgerCommand(hostId, request);
    // Validate the stored snapshot before asking a peer to deliver it.
    if (request.operation === "startPrompt")
      readPromptRequest(owner.command, owner.hostKey);
    if (request.operation === "createSession")
      readCreateIntent(owner.command, owner.hostKey);
    if (request.operation === "deliverInput")
      parsePermissionInput(owner.command.payload);
    if (request.operation === "sendWorkspacePreparation")
      retainedWorkspacePrepareRequest(owner.command, owner.hostKey);
    if (request.operation === "sendWorkspaceMaterialization")
      retainedWorkspaceMaterializeRequest(owner.command, owner.hostKey);
    if (request.operation === "sendWorkspaceWorkload")
      retainedWorkspaceWorkloadRequest(owner.command, owner.hostKey);
    if (request.operation === "cancelWorkspaceWorkload")
      retainedWorkspaceCancellation(owner.command, owner.hostKey);
    const result = await deliverLedgerCommand(hostId, request);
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

  async function uploadRuntimeObject(
    hostId: string,
    commandId: string,
    bytes: Uint8Array,
  ): Promise<RuntimeObjectMetadata> {
    const { owner, target } = await resolveLedgerCommand(hostId, {
      operation: "uploadRuntimeObject",
      arguments: [commandId],
    });
    const { command, hostKey } = owner;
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
        "Runtime object upload exceeds the WSS transfer window",
        {
          details: { reason: "runtime_object_too_large" },
        },
      );
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      !lease ||
      lease.mode !== "wss" ||
      lease.gatewayId !== gatewayId ||
      !lease.effectiveOperations.includes("uploadRuntimeObject")
    )
      throw unavailable(
        "execution_host_operation_unavailable",
        "The Web socket owner cannot upload this runtime object",
      );
    const ticket = objectData.offerUpload(lease, sha256, bytes);
    let result: ExecutionHostReadResult;
    try {
      [result] = await Promise.all([
        dispatchLocal(
          lease,
          {
            operation: "uploadRuntimeObject",
            arguments: [
              {
                command: {
                  id: commandId,
                  kind: "runtime_object.upload",
                  issuedAt: command.createdAt.toISOString(),
                },
                fence: {
                  hostKey,
                  assignmentId: command.executionAssignmentId,
                  assignmentEpoch: command.assignmentEpoch,
                  runId: command.runId,
                },
                payload: { objectId: target, generation, sizeBytes, sha256 },
              },
            ],
          },
          ticket.offer,
        ),
        ticket.attached,
      ]);
    } catch (error) {
      throw unknownCommandOutcome("uploadRuntimeObject", "network", error);
    } finally {
      ticket.cancel();
    }
    if (result.status >= 400)
      throw supervisorErrorToMaister(
        result.status,
        result.body,
        "ACP_PROTOCOL",
      );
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

  const relay = createWssReadRelay({
    db,
    gatewayId,
    readLocal,
    dispatchLedgerCommandLocal,
    createListener,
  });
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
    if (lease.gatewayId !== gatewayId) await assertReadOwner(hostId, request);
    return lease.gatewayId === gatewayId
      ? readLocal(lease, request)
      : relay.request(hostId, lease, request);
  }

  async function openObject(
    hostId: string,
    objectId: string,
    opts: { range?: { start: number; end?: number }; signal?: AbortSignal },
  ): Promise<RuntimeObjectContentStream> {
    const lease = await readActiveDeliveryLease(db, hostId);
    if (
      !lease ||
      lease.mode !== "wss" ||
      lease.gatewayId !== gatewayId ||
      !lease.effectiveOperations.includes("openRuntimeObjectContent")
    )
      throw unavailable(
        "execution_host_operation_unavailable",
        "The Web socket owner cannot serve this object transfer",
      );
    const [object] = await db
      .select({
        generation: executionRuntimeObjects.generation,
        sizeBytes: executionRuntimeObjects.sizeBytes,
        sha256: executionRuntimeObjects.sha256,
      })
      .from(executionRuntimeObjects)
      .where(
        and(
          eq(executionRuntimeObjects.id, objectId),
          eq(executionRuntimeObjects.executionHostId, hostId),
          eq(executionRuntimeObjects.state, "available"),
        ),
      );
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
    const ticket = objectData.offerRead(lease, {
      start,
      length,
      sha256: object.sha256,
      signal: opts.signal,
    });
    try {
      const result = await dispatchLocal(
        lease,
        {
          operation: "openRuntimeObjectContent",
          arguments: [objectId, opts.range ? { start, end } : null],
        },
        ticket.offer,
      );
      if (result.status !== (opts.range ? 206 : 200))
        throw supervisorErrorToMaister(
          result.status,
          result.body,
          "ACP_PROTOCOL",
        );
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
      const body = await ticket.body;
      return { body, ...parsed.data };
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
      if (request.headers["sec-websocket-protocol"] !== controlProtocol)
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
    openObject,
    cancelPrompt,
    deleteSession,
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
  };
}
