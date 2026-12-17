import "server-only";

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import type { Db } from "../db";
import type { ActiveDeliveryLease } from "../enrollment/session-lease";
import type {
  ObjectTransferDirection,
  ObjectTransferOffer,
  ObjectWindowOffer,
} from "../../../../runtime/execution-host-object-transfer";

import { randomUUID } from "node:crypto";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import pino from "pino";
import { createWebSocketStream, WebSocketServer } from "ws";

import { decodeMachinePublicKey } from "../../../../runtime/execution-host-enrollment";
import {
  OBJECT_DATA_CHUNK_BYTES,
  OBJECT_DATA_PROTOCOL,
  OBJECT_DATA_WINDOW_MS,
  objectDataFrames,
  readObjectDataAuthorization,
  readObjectWindowWssAuthorization,
  verifyObjectDataAuthorization,
  verifyObjectWindowWssAuthorization,
} from "../../../../runtime/execution-host-object-transfer";
import { EnrollmentProblem } from "../enrollment/problem";
import { readActiveDeliveryLease } from "../enrollment/session-lease";
import { runtimeObjectResponseIntegrityError } from "../runtime-object-response";
import { databaseRemainingMs } from "./wss-read-relay";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "execution-host-object-data",
  level: process.env.LOG_LEVEL ?? "info",
});
const maxTransfersPerHost = 2;
const maxTransfersPerReplica = 8;

type Ticket = {
  offer: ObjectTransferOffer | ObjectWindowOffer;
  lease: ActiveDeliveryLease;
  claimed: boolean;
  stop: (error: Error) => void;
  complete: () => void;
  activate: (socket: WebSocket) => void;
  controller: AbortController;
};

function transferError(reason: string, message: string): MaisterError {
  return new MaisterError("EXECUTOR_UNAVAILABLE", message, {
    details: { reason },
  });
}

export function createWssObjectDataGateway(db: Db) {
  const tickets = new Map<string, Ticket>();
  const dataSockets = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: OBJECT_DATA_CHUNK_BYTES,
    handleProtocols: (protocols) =>
      protocols.has(OBJECT_DATA_PROTOCOL) ? OBJECT_DATA_PROTOCOL : false,
  });

  async function currentLease(
    pinned: ActiveDeliveryLease,
    operation: ObjectTransferOffer["payload"]["operation"],
  ): Promise<ActiveDeliveryLease> {
    const observed = await readActiveDeliveryLease(db, pinned.hostId);
    if (
      !observed ||
      observed.sessionId !== pinned.sessionId ||
      observed.generation !== pinned.generation ||
      observed.attachmentId !== pinned.attachmentId ||
      observed.mode !== "wss" ||
      !observed.effectiveOperations.includes(operation)
    )
      throw new EnrollmentProblem(
        409,
        "stale_delivery_generation",
        "The object transfer requires its active WSS lease",
      );
    return observed;
  }

  function assertTransferCapacity(hostId: string): void {
    let hostCount = 0;
    for (const active of tickets.values()) {
      if (active.lease.hostId === hostId) hostCount += 1;
    }
    if (hostCount >= maxTransfersPerHost || tickets.size >= maxTransfersPerReplica)
      throw transferError(
        "command_in_progress",
        "Execution host object transfer capacity is busy",
      );
  }

  function registerTicket<Value>(
    lease: ActiveDeliveryLease,
    payload: ObjectTransferDirection &
      Pick<ObjectTransferOffer["payload"], "offset" | "length" | "sha256">,
    activate: (
      socket: WebSocket,
      ticket: Ticket,
      resolve: (value: Value) => void,
    ) => void,
    signal?: AbortSignal,
    nowMs: number = Date.now(),
  ) {
    assertTransferCapacity(lease.hostId);
    signal?.throwIfAborted();
    const transferId = randomUUID();
    const offer: ObjectTransferOffer = {
      kind: "transfer",
      sessionId: lease.sessionId,
      generation: lease.generation.toString(),
      correlationId: randomUUID(),
      payload: {
        ...payload,
        transferId,
        expiresAt: new Date(nowMs + OBJECT_DATA_WINDOW_MS).toISOString(),
      },
    };
    const attached = Promise.withResolvers<Value>();
    // Dispatch can fail before it starts waiting for the subordinate socket.
    void attached.promise.catch(() => undefined);
    const controller = new AbortController();
    const stop = (error: Error): void => {
      controller.abort(error);
      attached.reject(error);
      complete();
    };
    const cancel = (): void =>
      stop(transferError("aborted", "The object transfer was cancelled"));
    const complete = (): void => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      tickets.delete(transferId);
    };
    const deadline = setTimeout(
      () =>
        stop(
          transferError(
            "object_transfer_timeout",
            "The object transfer timed out",
          ),
        ),
      OBJECT_DATA_WINDOW_MS,
    );
    deadline.unref();
    signal?.addEventListener("abort", cancel, { once: true });
    const ticket: Ticket = {
      offer,
      lease,
      claimed: false,
      stop,
      complete,
      activate: (socket) => activate(socket, ticket, attached.resolve),
      controller,
    };
    tickets.set(transferId, ticket);
    return { offer, attached: attached.promise, cancel };
  }

  function offerRead(
    lease: ActiveDeliveryLease,
    input: {
      start: number;
      length: number;
      sha256: string;
      signal?: AbortSignal;
      nowMs?: number;
    },
  ) {
    const { offer, attached, cancel } = registerTicket<
      ReadableStream<Uint8Array>
    >(
      lease,
      {
        operation: "openRuntimeObjectContent",
        direction: "toWeb",
        offset: String(input.start),
        length: input.length,
        sha256: input.sha256,
      },
      receive,
      input.signal,
      input.nowMs,
    );
    return { offer, body: attached, cancel };
  }

  function offerUpload(
    lease: ActiveDeliveryLease,
    sha256: string,
    bytes: Uint8Array,
    nowMs?: number,
  ) {
    return registerTicket<void>(
      lease,
      {
        operation: "uploadRuntimeObject",
        direction: "toHost",
        offset: "0",
        length: bytes.byteLength,
        sha256,
      },
      (socket, ticket, resolve) => {
        const stream = createWebSocketStream(socket, {
          highWaterMark: OBJECT_DATA_CHUNK_BYTES,
        });
        socket.on("message", () =>
          stream.destroy(new Error("The upload socket does not receive data")),
        );
        void pipeline(
          Readable.from(objectDataFrames(bytes), { objectMode: false }),
          stream,
          {
            signal: ticket.controller.signal,
          },
        )
          .then(async () => {
            await currentLease(ticket.lease, ticket.offer.payload.operation);
            resolve();
            ticket.complete();
          })
          .catch((error: Error) => ticket.stop(error));
      },
      undefined,
      nowMs,
    );
  }

  function offerUploadWindow(
    lease: ActiveDeliveryLease,
    windowOffer: ObjectWindowOffer,
    bytes: Uint8Array,
    ticketTimeoutMs: number,
    signal?: AbortSignal,
  ) {
    assertTransferCapacity(lease.hostId);
    signal?.throwIfAborted();
    if (!Number.isFinite(ticketTimeoutMs) || ticketTimeoutMs <= 0)
      throw transferError(
        "object_transfer_timeout",
        "The object transfer window expired",
      );
    const effectiveTimeoutMs = Math.max(
      1,
      Math.floor(Math.min(ticketTimeoutMs, OBJECT_DATA_WINDOW_MS)),
    );
    const transferId = windowOffer.payload.transferId;
    const attached = Promise.withResolvers<void>();
    void attached.promise.catch(() => undefined);
    const controller = new AbortController();
    const stop = (error: Error): void => {
      controller.abort(error);
      attached.reject(error);
      complete();
    };
    const cancel = (): void =>
      stop(transferError("aborted", "The object transfer was cancelled"));
    const complete = (): void => {
      clearTimeout(deadline);
      signal?.removeEventListener("abort", cancel);
      tickets.delete(transferId);
    };
    const deadline = setTimeout(
      () =>
        stop(
          transferError(
            "object_transfer_timeout",
            "The object transfer window timed out",
          ),
        ),
      effectiveTimeoutMs,
    );
    deadline.unref();
    signal?.addEventListener("abort", cancel, { once: true });
    const ticket: Ticket = {
      offer: windowOffer,
      lease,
      claimed: false,
      stop,
      complete,
      activate: (socket) => {
        const stream = createWebSocketStream(socket, {
          highWaterMark: OBJECT_DATA_CHUNK_BYTES,
        });
        socket.on("message", () =>
          stream.destroy(new Error("The upload socket does not receive data")),
        );
        void pipeline(
          Readable.from(objectDataFrames(bytes), { objectMode: false }),
          stream,
          { signal: ticket.controller.signal },
        )
          .then(async () => {
            await currentLease(ticket.lease, ticket.offer.payload.operation);
            attached.resolve();
            ticket.complete();
          })
          .catch((error: Error) => ticket.stop(error));
      },
      controller,
    };
    tickets.set(transferId, ticket);
    return { offer: windowOffer, attached: attached.promise, cancel };
  }

  function receive(
    socket: WebSocket,
    ticket: Ticket,
    resolve: (body: ReadableStream<Uint8Array>) => void,
  ): void {
    let received = 0;
    const source = createWebSocketStream(socket, {
      highWaterMark: OBJECT_DATA_CHUNK_BYTES,
    });
    socket.on("message", (_data, binary) => {
      if (!binary) source.destroy(runtimeObjectResponseIntegrityError());
    });
    const checked = new Transform({
      highWaterMark: OBJECT_DATA_CHUNK_BYTES,
      transform(chunk: Buffer, _encoding, callback) {
        received += chunk.length;
        if (received > ticket.offer.payload.length)
          callback(runtimeObjectResponseIntegrityError());
        else callback(null, chunk);
      },
      flush(callback) {
        if (received !== ticket.offer.payload.length) {
          callback(runtimeObjectResponseIntegrityError());
          return;
        }
        void currentLease(ticket.lease, ticket.offer.payload.operation).then(
          () => callback(),
          (error: Error) => callback(error),
        );
      },
    });
    const receive = pipeline(source, checked, {
      signal: ticket.controller.signal,
    });
    resolve(
      Readable.toWeb(checked, {
        strategy: {
          highWaterMark: OBJECT_DATA_CHUNK_BYTES,
          size: (chunk: Uint8Array) => chunk.byteLength,
        },
      }) as ReadableStream<Uint8Array>,
    );
    void receive.then(
      () => {
        log.debug(
          { hostId: ticket.lease.hostId, received },
          "runtime object transfer received",
        );
        ticket.complete();
      },
      (error: unknown) => {
        log.debug(
          {
            hostId: ticket.lease.hostId,
            received,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "runtime object transfer interrupted",
        );
        ticket.complete();
      },
    );
  }

  async function upgrade(
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
  ): Promise<void> {
    const v2Proof = readObjectWindowWssAuthorization(
      request.headers.authorization,
    );
    const v1Proof = v2Proof
      ? undefined
      : readObjectDataAuthorization(request.headers.authorization);
    const proof = v2Proof ?? v1Proof;
    if (!proof)
      throw new EnrollmentProblem(
        401,
        "invalid_delivery_proof",
        "Sign the active object ticket",
      );
    const ticket = tickets.get(proof.id);
    if (!ticket || ticket.claimed)
      throw new EnrollmentProblem(
        409,
        "object_ticket_unavailable",
        "The object transfer ticket is expired or in use",
      );
    const lease = await currentLease(
      ticket.lease,
      ticket.offer.payload.operation,
    );
    const key = decodeMachinePublicKey(lease.successorPublicKey);
    const verified =
      !!key &&
      (ticket.offer.kind === "window_offer"
        ? !!v2Proof &&
          verifyObjectWindowWssAuthorization(ticket.offer, v2Proof.signature, key.key)
        : !!v1Proof &&
          verifyObjectDataAuthorization(ticket.offer, v1Proof.signature, key.key));
    if (!verified)
      throw new EnrollmentProblem(
        401,
        "invalid_delivery_proof",
        "Sign the active object ticket",
      );
    const offerExpiresAt = Date.parse(ticket.offer.payload.expiresAt);
    const remainingMs = Number.isFinite(offerExpiresAt)
      ? await databaseRemainingMs(db, new Date(offerExpiresAt))
      : 0;
    if (
      remainingMs <= 0 &&
      !ticket.claimed &&
      !ticket.controller.signal.aborted
    ) {
      ticket.stop(
        transferError(
          "object_transfer_timeout",
          "The object transfer ticket expired",
        ),
      );
    }
    if (
      remainingMs <= 0 ||
      ticket.controller.signal.aborted ||
      ticket.claimed ||
      socket.destroyed
    )
      throw new EnrollmentProblem(
        409,
        "object_ticket_unavailable",
        "The object transfer ticket is expired or in use",
      );
    ticket.claimed = true;
    dataSockets.handleUpgrade(request, socket, head, ticket.activate);
  }

  function cancelAttachment(attachmentId: string): void {
    for (const ticket of tickets.values())
      if (ticket.lease.attachmentId === attachmentId)
        ticket.stop(
          transferError(
            "execution_host_disconnected",
            "The object transfer owner disconnected",
          ),
        );
  }

  function close(): Promise<void> {
    for (const ticket of tickets.values())
      ticket.stop(
        transferError(
          "gateway_draining",
          "The execution host gateway is restarting",
        ),
      );
    for (const socket of dataSockets.clients) socket.terminate();
    return new Promise<void>((resolve, reject) =>
      dataSockets.close((error) => (error ? reject(error) : resolve())),
    );
  }

  return {
    offerRead,
    offerUpload,
    offerUploadWindow,
    upgrade,
    cancelAttachment,
    close,
  };
}
