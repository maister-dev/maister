import type { KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type {
  DeliveryRequest,
  ExecutionDeliveryScope,
} from "../../../runtime/execution-host-http-proof";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { ExecutionHostControlReply } from "../../../runtime/execution-host-control";
import type {
  ObjectTransferOffer,
  ObjectWindowAck,
  ObjectWindowOffer,
} from "../../../runtime/execution-host-object-transfer";
import type { SlotAdmission } from "./slot-admission";

import { randomUUID } from "node:crypto";
import { Agent, request as httpsRequest } from "node:https";
import { setTimeout } from "node:timers/promises";

import pino from "pino";
import { z } from "zod";

import {
  deliveryAuthorization,
  deliveryRequestPaths,
} from "../../../runtime/execution-host-http-proof";
import {
  executionHostLedgerOperations,
  permitsExecutionHostControl,
  readWssCommand,
} from "../../../runtime/execution-host-control";
import {
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  readObjectTransferOffer,
  readObjectWindowOffer,
} from "../../../runtime/execution-host-object-transfer";

import {
  ConnectorRequestError,
  ConnectorTlsError,
  isConnectorCertificateError,
} from "./enrollment";
import { executeWorkloadControl, ledgerIpcFailure } from "./read-dispatch";
import {
  receiveMultiWindowUpload,
  receiveObjectUploadOverHttps,
  uploadObjectRangeOverHttps,
} from "./object-data";

const log = pino({ name: "execution-host-https-poll" });
const maxBatchBytes = 2 * 1024 * 1024;
const emptyReceive = Symbol("empty HTTPS receive");
const receiveSchema = z.strictObject({
  pollNonce: z.uuid(),
  frames: z.array(z.unknown()).max(32),
});
const errorSchema = z.object({
  reason: z.string().regex(/^[a-z0-9_]{1,128}$/u),
});

class PollNetworkError extends Error {}

async function bodyWithinLimit(response: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    assertBuffer(chunk);
    bytes += chunk.length;
    if (bytes > maxBatchBytes)
      throw new Error("HTTPS delivery batch exceeded its byte limit");
    chunks.push(chunk);
  }
  return JSON.parse(new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks)));
}

function assertBuffer(chunk: unknown): asserts chunk is Buffer {
  if (!Buffer.isBuffer(chunk)) throw new Error("HTTPS delivery did not return bytes");
}

export async function runHttpsControlChannel(
  input: Readonly<{
    origin: string;
    hostKey: string;
    scope: ExecutionDeliveryScope;
    privateKey: KeyObject;
    serverTime: string;
    heartbeatInterval: number;
    observe?: () => Promise<void>;
    effectiveOperations: readonly string[];
    signal: AbortSignal;
    admitLocalSlot: SlotAdmission;
  }>,
): Promise<void> {
  const { origin, scope, privateKey } = input;
  const started = performance.now();
  const serverEpoch = Date.parse(input.serverTime);
  const close = new AbortController();
  const signal = AbortSignal.any([input.signal, close.signal]);
  const receiveAgent = new Agent({ proxyEnv: process.env, keepAlive: true, maxSockets: 1 });
  const replyAgent = new Agent({ proxyEnv: process.env, keepAlive: true, maxSockets: 16 });
  const running = new Set<Promise<void>>();
  let previousPollNonce: string | undefined;
  let failure: unknown;

  async function post(
    request: DeliveryRequest,
    body: unknown,
  ): Promise<unknown> {
    const authorization = deliveryAuthorization(
      scope,
      request,
      serverEpoch + performance.now() - started,
      body,
      privateKey,
    );
    const bytes = Buffer.from(JSON.stringify(body));
    const deadline = AbortSignal.timeout(request === "receive" ? 32_000 : 5000);
    try {
      const response = await new Promise<IncomingMessage>((resolve, reject) => {
        const outbound = httpsRequest(new URL(deliveryRequestPaths[request], origin), {
          method: "POST",
          agent: request === "receive" ? receiveAgent : replyAgent,
          headers: { authorization, "content-type": "application/json", "content-length": bytes.length },
          signal: AbortSignal.any([signal, deadline]),
        }, resolve);
        outbound.once("error", reject);
        outbound.end(bytes);
      });
      if (response.statusCode === 204) {
        response.resume();
        return request === "receive" ? emptyReceive : null;
      }
      const result = await bodyWithinLimit(response);
      const status = response.statusCode ?? 502;
      if (status >= 200 && status < 300) return result;
      const problem = errorSchema.safeParse(result);
      throw new ConnectorRequestError(
        status,
        problem.success ? problem.data.reason : undefined,
        request,
      );
    } catch (error) {
      if (signal.aborted) throw error;
      if (isConnectorCertificateError(error))
        throw new ConnectorTlsError(
          `HTTPS delivery TLS certificate validation failed for ${origin}`,
        );
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      if (deadline.aborted || code === "ECONNRESET" || code === "EPIPE" || code === "ETIMEDOUT" || code === "ECONNREFUSED" || code === "ERR_STREAM_PREMATURE_CLOSE")
        throw new PollNetworkError(
          `HTTPS delivery ${request} timed out or disconnected`,
        );
      throw error;
    }
  }

  async function send(
    frames: readonly (ExecutionHostControlReply | ObjectWindowAck)[],
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await post("send", { ...scope, frames });
        return;
      } catch (error) {
        if (
          !(error instanceof PollNetworkError) ||
          attempt >= 2 ||
          signal.aborted
        )
          throw error;
        log.warn(
          { attempt, sessionId: scope.sessionId },
          "retrying HTTPS delivery reply",
        );
        await setTimeout(250, undefined, { signal });
      }
    }
  }

  function streamFailure(error: unknown): void {
    if (!failure && !signal.aborted) failure = error;
    close.abort();
  }

  const heartbeat = (async () => {
    while (!signal.aborted) {
      await setTimeout(input.heartbeatInterval, undefined, { signal });
      await send([]);
      await input.observe?.();
    }
  })().catch(streamFailure);

  const activeWindowUploads = new Map<
    string,
    {
      attemptId: string;
      deliver: (offer: ObjectWindowOffer) => void;
      queued: Map<number, ObjectWindowOffer>;
      waiters: Map<
        number,
        { resolve: (offer: ObjectWindowOffer) => void; reject: (err: Error) => void }
      >;
    }
  >();

  async function execute(
    frame: unknown,
    offer: ObjectTransferOffer | undefined,
    windowOffer: ObjectWindowOffer | undefined,
  ): Promise<void> {
    const command = readWssCommand(frame);
    if (
      command.sessionId !== scope.sessionId ||
      command.generation !== scope.generation ||
      !permitsExecutionHostControl(input.effectiveOperations, command.payload)
    )
      throw new Error("HTTPS command escaped the negotiated session");
    let result: ExecutionHostReadResult;
    try {
      if (
        command.payload.operation === "openRuntimeObjectContent" ||
        command.payload.operation === "uploadRuntimeObject"
      ) {
        if (
          command.payload.operation === "uploadRuntimeObject" &&
          windowOffer
        ) {
          if (
            !input.effectiveOperations.includes(MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY) ||
            windowOffer.sessionId !== scope.sessionId ||
            windowOffer.generation !== scope.generation ||
            windowOffer.correlationId !== command.correlationId
          )
            throw new Error("HTTPS window offer escaped the negotiated session");
          const queued = new Map<number, ObjectWindowOffer>();
          const waiters = new Map<
            number,
            { resolve: (o: ObjectWindowOffer) => void; reject: (err: Error) => void }
          >();
          activeWindowUploads.set(command.correlationId, {
            attemptId: windowOffer.payload.attemptId,
            queued,
            waiters,
            deliver(nextOffer: ObjectWindowOffer) {
              const idx = nextOffer.payload.windowIndex;
              const waiter = waiters.get(idx);
              if (waiter) {
                waiters.delete(idx);
                waiter.resolve(nextOffer);
              } else {
                queued.set(idx, nextOffer);
              }
            },
          });
          try {
            result = await receiveMultiWindowUpload({
              command: command.payload,
              firstOffer: windowOffer,
              connector: { origin, privateKey },
              hostKey: input.hostKey,
              connection: signal,
              mode: "https",
              nextWindowOffer: (windowIndex, waitSignal) => {
                const existing = queued.get(windowIndex);
                if (existing) {
                  queued.delete(windowIndex);
                  return Promise.resolve(existing);
                }
                return new Promise<ObjectWindowOffer>((resolve, reject) => {
                  const onAbort = () => {
                    waiters.delete(windowIndex);
                    reject(new Error("window_wait_timeout"));
                  };
                  waitSignal.addEventListener("abort", onAbort, { once: true });
                  waiters.set(windowIndex, {
                    resolve: (next) => {
                      waitSignal.removeEventListener("abort", onAbort);
                      resolve(next);
                    },
                    reject: (err) => {
                      waitSignal.removeEventListener("abort", onAbort);
                      reject(err);
                    },
                  });
                });
              },
              sendWindowAck: async (ack: ObjectWindowAck) => {
                if (signal.aborted) throw new Error("poll_channel_aborted");
                await send([ack]);
              },
            });
          } finally {
            for (const waiter of waiters.values()) {
              waiter.reject(new Error("upload_terminated"));
            }
            waiters.clear();
            activeWindowUploads.delete(command.correlationId);
          }
        } else {
          if (
            !offer ||
            offer.sessionId !== scope.sessionId ||
            offer.generation !== scope.generation ||
            offer.correlationId !== command.correlationId ||
            offer.payload.operation !== command.payload.operation
          )
            throw new Error(
              "HTTPS object command has no matching transfer offer",
            );
          const base = {
            offer,
            connector: { origin, privateKey },
            hostKey: input.hostKey,
            connection: signal,
          };
          result =
            command.payload.operation === "openRuntimeObjectContent"
              ? await uploadObjectRangeOverHttps({
                  ...base,
                  command: command.payload,
                })
              : await receiveObjectUploadOverHttps({
                  ...base,
                  command: command.payload,
                });
        }
      } else
        result = await executeWorkloadControl(
          command.payload,
          signal,
          input.hostKey,
          origin,
          input.admitLocalSlot,
          { scope, connector: { origin, privateKey }, serverClock: () => serverEpoch + performance.now() - started },
        );
    } catch (error) {
      if (command.payload.operation === "uploadRuntimeObject") {
        // Per-transfer upload failure must never abort the HTTPS poll channel (ADR-245).
        const reason =
          error instanceof Error &&
          /^[a-z][a-z0-9_]{0,63}$/u.test(error.message)
            ? error.message
            : "upload_transfer_failed";
        log.warn(
          {
            operation: command.payload.operation,
            reason,
            errorType: error instanceof Error ? error.name : typeof error,
          },
          "HTTPS workload upload failed without aborting poll loop",
        );
        result = {
          status: 502,
          body: {
            reason,
            message: "The runtime object upload transfer failed",
          },
        };
      } else if (
        executionHostLedgerOperations.some(
          (operation) => operation === command.payload.operation,
        )
      ) {
        const fault = ledgerIpcFailure(command, input.effectiveOperations, error);
        if (!fault) throw error;
        result = fault;
      } else {
        log.warn(
          {
            operation: command.payload.operation,
            errorType: error instanceof Error ? error.name : "unknown",
          },
          "HTTPS workload read failed",
        );
        result = {
          status: 502,
          body: {
            reason: "workload_read_failed",
            message: "The private workload read failed",
          },
        };
      }
    }
    if (signal.aborted) return;
    await send([
      {
        kind: "reply",
        ...scope,
        correlationId: command.correlationId,
        payload: { operation: command.payload.operation, result },
      },
    ]);
  }

  try {
    if (input.observe) {
      await send([]);
      await input.observe();
    }
    let failedReceives = 0;
    while (!signal.aborted) {
      const pollNonce = randomUUID();
      const request = {
        ...scope,
        pollNonce,
        ...(previousPollNonce ? { previousPollNonce } : {}),
      };
      previousPollNonce = pollNonce;
      let batch: unknown;
      try {
        batch = await post("receive", request);
      } catch (error) {
        if (
          !(error instanceof PollNetworkError) ||
          signal.aborted ||
          ++failedReceives > 2
        )
          throw error;
        log.warn(
          { failedReceives, sessionId: scope.sessionId },
          "rearming HTTPS receive after a network interruption",
        );
        await setTimeout(250, undefined, { signal });
        continue;
      }
      if (batch === emptyReceive) {
        previousPollNonce = undefined;
        failedReceives = 0;
        continue;
      }
      const response = receiveSchema.safeParse(batch);
      if (!response.success || response.data.pollNonce !== pollNonce)
        throw new Error("HTTPS receive returned a different poll identity");
      previousPollNonce = undefined;
      failedReceives = 0;
      if (running.size + response.data.frames.length > 32)
        throw new Error("HTTPS read capacity exceeded");
      let transfer: ObjectTransferOffer | undefined;
      let pendingWindowOffer: ObjectWindowOffer | undefined;
      for (const frame of response.data.frames) {
        if (
          frame &&
          typeof frame === "object" &&
          "kind" in frame &&
          frame.kind === "window_offer"
        ) {
          const offer = readObjectWindowOffer(frame);
          const active = activeWindowUploads.get(offer.correlationId);
          if (active) {
            if (active.attemptId === offer.payload.attemptId) {
              active.deliver(offer);
            }
            continue;
          }
          if (offer.payload.windowIndex === 0) {
            pendingWindowOffer = offer;
          }
          continue;
        }
        if (
          frame &&
          typeof frame === "object" &&
          "kind" in frame &&
          frame.kind === "transfer"
        ) {
          if (transfer)
            throw new Error("HTTPS transfer offer has no paired command");
          transfer = readObjectTransferOffer(frame);
          continue;
        }
        const matchedWindowOffer = pendingWindowOffer;
        pendingWindowOffer = undefined;
        const work = execute(frame, transfer, matchedWindowOffer)
          .catch(streamFailure)
          .finally(() => running.delete(work));
        transfer = undefined;
        running.add(work);
      }
      if (transfer)
        throw new Error("HTTPS transfer offer has no paired command");
    }
  } catch (error) {
    if (!signal.aborted && !failure) failure = error;
  } finally {
    close.abort();
    receiveAgent.destroy();
    replyAgent.destroy();
    await heartbeat;
    await Promise.all(running);
  }
  if (failure) throw failure;
}
