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
  interruptedUploadReply,
  receiveMultiWindowUpload,
  receiveObjectUploadOverHttps,
  uploadObjectRangeOverHttps,
} from "./object-data";
import { WindowUploadCoordinator } from "./window-uploads";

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

async function readBodyWithinLimit(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of response) {
    assertBuffer(chunk);
    bytes += chunk.length;
    if (bytes > maxBatchBytes)
      throw new Error("HTTPS delivery batch exceeded its byte limit");
    chunks.push(chunk);
  }
  if (!response.complete) {
    throw new PollNetworkError("HTTPS delivery response was truncated");
  }
  return new TextDecoder("utf8", { fatal: true }).decode(Buffer.concat(chunks));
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
  if (!Number.isFinite(serverEpoch))
    throw new Error("HTTPS control channel received an invalid serverTime");
  const serverClock = (): number => Math.trunc(serverEpoch + performance.now() - started);
  const windowScope = { ...scope, effectiveOperations: input.effectiveOperations };
  const windowUploads = new WindowUploadCoordinator();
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
      serverClock(),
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
      const status = response.statusCode ?? 502;
      const raw = await readBodyWithinLimit(response);
      if (raw.length === 0) {
        log.warn(
          { request, status, sessionId: scope.sessionId },
          "HTTPS delivery returned an empty non-204 response",
        );
        throw new PollNetworkError(
          `HTTPS delivery ${request} returned an empty response (HTTP ${status})`,
        );
      }
      if (status >= 200 && status < 300) {
        try {
          return JSON.parse(raw);
        } catch {
          log.warn(
            { request, status, sessionId: scope.sessionId },
            "HTTPS delivery returned invalid JSON",
          );
          throw new PollNetworkError(
            `HTTPS delivery ${request} returned invalid JSON`,
          );
        }
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = undefined;
      }
      const problem = errorSchema.safeParse(parsed);
      if (status >= 500 && !problem.success) {
        log.warn(
          { request, status, sessionId: scope.sessionId },
          "HTTPS delivery received transient gateway response",
        );
        throw new PollNetworkError(
          `HTTPS delivery ${request} received transient gateway status ${status}`,
        );
      }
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
    windowUploads.abortAll("poll_channel_aborted");
  }

  const heartbeat = (async () => {
    while (!signal.aborted) {
      await setTimeout(input.heartbeatInterval, undefined, { signal });
      await send([]);
      await input.observe?.();
    }
  })().catch(streamFailure);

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
    if (offer && windowOffer)
      throw new Error("HTTPS command received conflicting transfer offers");
    const isObjectCommand =
      command.payload.operation === "openRuntimeObjectContent" ||
      command.payload.operation === "uploadRuntimeObject";
    if (!isObjectCommand && (offer || windowOffer))
      throw new Error("HTTPS command has an unexpected transfer offer");
    if (
      windowOffer &&
      (command.payload.operation !== "uploadRuntimeObject" ||
        windowOffer.correlationId !== command.correlationId ||
        windowOffer.payload.windowIndex !== 0)
    )
      throw new Error("HTTPS window offer does not match its command");
    if (isObjectCommand && !windowOffer) {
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
    }
    const activeWindowUpload = windowOffer
      ? windowUploads.begin(windowOffer, windowScope)
      : undefined;
    let result: ExecutionHostReadResult;
    try {
      if (
        command.payload.operation === "uploadRuntimeObject" &&
        windowOffer &&
        activeWindowUpload
      ) {
        result = await receiveMultiWindowUpload({
          command: command.payload,
          firstOffer: windowOffer,
          connector: { origin, privateKey },
          hostKey: input.hostKey,
          connection: signal,
          mode: "https",
          serverClock,
          nextWindowOffer: activeWindowUpload.nextWindowOffer,
          sendWindowAck: async (ack: ObjectWindowAck) => {
            if (signal.aborted) throw new Error("poll_channel_aborted");
            await send([ack]);
          },
        });
      } else if (
        (command.payload.operation === "openRuntimeObjectContent" ||
          command.payload.operation === "uploadRuntimeObject") &&
        offer
      ) {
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
      } else {
        if (isObjectCommand)
          throw new Error("HTTPS object command has no matching transfer offer");
        result = await executeWorkloadControl(
          command.payload,
          signal,
          input.hostKey,
          origin,
          input.admitLocalSlot,
          { scope, connector: { origin, privateKey }, serverClock },
          input.effectiveOperations,
        );
      }
    } catch (error) {
      if (command.payload.operation === "uploadRuntimeObject") {
        result = interruptedUploadReply(error);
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
    } finally {
      activeWindowUpload?.close("upload_terminated");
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
          if (windowUploads.deliver(offer, windowScope)) {
            continue;
          }
          if (offer.payload.windowIndex !== 0) continue;
          if (pendingWindowOffer || transfer)
            throw new Error("HTTPS window offer has no paired command");
          pendingWindowOffer = offer;
          continue;
        }
        if (
          frame &&
          typeof frame === "object" &&
          "kind" in frame &&
          frame.kind === "transfer"
        ) {
          if (transfer || pendingWindowOffer)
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
      if (pendingWindowOffer)
        throw new Error("HTTPS window offer has no paired command");
    }
  } catch (error) {
    if (!signal.aborted && !failure) failure = error;
  } finally {
    close.abort();
    windowUploads.abortAll("poll_channel_aborted");
    receiveAgent.destroy();
    replyAgent.destroy();
    await heartbeat;
    await Promise.all(running);
  }
  if (failure) throw failure;
}
