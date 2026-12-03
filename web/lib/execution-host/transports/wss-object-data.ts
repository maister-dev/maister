import "server-only";

import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import type { WebSocket } from "ws";
import type { Db } from "../db";
import type { ActiveDeliveryLease } from "../enrollment/session-lease";
import type { ObjectTransferOffer } from "../../../../runtime/execution-host-object-transfer";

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
  readObjectDataAuthorization,
  verifyObjectDataAuthorization,
} from "../../../../runtime/execution-host-object-transfer";
import { EnrollmentProblem } from "../enrollment/redemption";
import { readActiveDeliveryLease } from "../enrollment/session-lease";
import { runtimeObjectResponseIntegrityError } from "../runtime-object-response";
import { MaisterError } from "@/lib/errors";

const log = pino({
  name: "execution-host-object-data",
  level: process.env.LOG_LEVEL ?? "info",
});
const maxTransfers = 2;

type Ticket = {
  offer: ObjectTransferOffer;
  lease: ActiveDeliveryLease;
  claimed: boolean;
  stop: (error: Error) => void;
  complete: () => void;
  receive: (body: ReadableStream<Uint8Array>) => void;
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
  ): Promise<ActiveDeliveryLease> {
    const observed = await readActiveDeliveryLease(db, pinned.hostId);
    if (
      !observed ||
      observed.sessionId !== pinned.sessionId ||
      observed.generation !== pinned.generation ||
      observed.attachmentId !== pinned.attachmentId ||
      observed.mode !== "wss" ||
      !observed.effectiveOperations.includes("openRuntimeObjectContent")
    )
      throw new EnrollmentProblem(
        409,
        "stale_delivery_generation",
        "The object transfer requires its active WSS lease",
      );
    return observed;
  }

  function offerRead(
    lease: ActiveDeliveryLease,
    input: {
      start: number;
      length: number;
      sha256: string;
      signal?: AbortSignal;
    },
  ) {
    if (tickets.size >= maxTransfers)
      throw transferError(
        "command_in_progress",
        "Execution host object transfer capacity is busy",
      );
    input.signal?.throwIfAborted();
    const transferId = randomUUID();
    const offer: ObjectTransferOffer = {
      kind: "transfer",
      sessionId: lease.sessionId,
      generation: lease.generation.toString(),
      correlationId: randomUUID(),
      payload: {
        transferId,
        operation: "openRuntimeObjectContent",
        direction: "toWeb",
        offset: String(input.start),
        length: input.length,
        sha256: input.sha256,
        expiresAt: new Date(Date.now() + OBJECT_DATA_WINDOW_MS).toISOString(),
      },
    };
    const body = Promise.withResolvers<ReadableStream<Uint8Array>>();
    // Dispatch can fail before it starts waiting for the subordinate socket.
    void body.promise.catch(() => undefined);
    const controller = new AbortController();
    const stop = (error: Error): void => {
      controller.abort(error);
      body.reject(error);
      complete();
    };
    const cancel = (): void =>
      stop(transferError("aborted", "The object transfer was cancelled"));
    const complete = (): void => {
      clearTimeout(deadline);
      input.signal?.removeEventListener("abort", cancel);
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
    input.signal?.addEventListener("abort", cancel, { once: true });
    tickets.set(transferId, {
      offer,
      lease,
      claimed: false,
      stop,
      complete,
      receive: body.resolve,
      controller,
    });
    return { offer, body: body.promise, cancel };
  }

  function receive(socket: WebSocket, ticket: Ticket): void {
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
        void currentLease(ticket.lease).then(
          () => callback(),
          (error: Error) => callback(error),
        );
      },
    });
    const receive = pipeline(source, checked, {
      signal: ticket.controller.signal,
    });
    ticket.receive(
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
    const proof = readObjectDataAuthorization(request.headers.authorization);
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
    const lease = await currentLease(ticket.lease);
    const key = decodeMachinePublicKey(lease.successorPublicKey);
    if (
      !key ||
      !verifyObjectDataAuthorization(ticket.offer, proof.signature, key.key)
    )
      throw new EnrollmentProblem(
        401,
        "invalid_delivery_proof",
        "Sign the active object ticket",
      );
    if (ticket.controller.signal.aborted || ticket.claimed || socket.destroyed)
      throw new EnrollmentProblem(
        409,
        "object_ticket_unavailable",
        "The object transfer ticket is expired or in use",
      );
    ticket.claimed = true;
    dataSockets.handleUpgrade(request, socket, head, (dataSocket) =>
      receive(dataSocket, ticket),
    );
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

  return { offerRead, upgrade, cancelAttachment, close };
}
