import type { KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type {
  ObjectDataCommand,
  ObjectTransferHeaders,
  ObjectTransferOffer,
  ObjectWindowAck,
  ObjectWindowOffer,
} from "../../../runtime/execution-host-object-transfer";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { UploadRuntimeObjectControl } from "../../../runtime/execution-host-control";

import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
import { Agent } from "node:https";
import { once } from "node:events";
import { PassThrough, Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import pino from "pino";
import { createWebSocketStream, WebSocket } from "ws";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  MULTI_WINDOW_ATTEMPT_DEADLINE_MS,
  MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
  MULTI_WINDOW_TICKET_TTL_MS,
  MULTI_WINDOW_WINDOW_DEADLINE_MS,
  OBJECT_DATA_CHUNK_BYTES,
  OBJECT_DATA_PROTOCOL,
  OBJECT_DATA_WINDOW_MS,
  WindowProgressionTracker,
  buildWindowDownloadHeaders,
  objectDataAuthorization,
  objectDataFrames,
  objectHttpsDownloadAuthorization,
  objectHttpsTransferPath,
  objectHttpsUploadAuthorization,
  objectWindowDownloadAuthorization,
  objectWindowWssAuthorization,
  verifyWindowDownloadHeaders,
} from "../../../runtime/execution-host-object-transfer";
import {
  objectDigest,
  objectEtag,
  parseObjectContentLength,
  parseObjectContentRange,
  parseObjectDigest,
  parseObjectEtag,
} from "../../../runtime/object-integrity";
import { readConnectorReply } from "./enrollment";

const log = pino({
  name: "execution-host-object-data",
  level: process.env.LOG_LEVEL ?? "info",
});

// A lost local PUT reply may follow a committed receipt. Keep both control
// channels alive and leave the original command available for reconciliation.
export function interruptedUploadReply(
  error: unknown,
): ExecutionHostReadResult {
  log.warn(
    {
      operation: "uploadRuntimeObject",
      errorType: error instanceof Error ? error.name : typeof error,
    },
    "workload upload reply unavailable",
  );
  return {
    status: 502,
    body: {
      code: "EXECUTOR_UNAVAILABLE",
      details: { reason: "runtime_object_upload_interrupted" },
      message: "The runtime object upload transfer was interrupted",
    },
  };
}

export type ObjectDataConnector = Readonly<{
  origin: string;
  privateKey: KeyObject;
}>;

function attachObjectSocket(
  connector: ObjectDataConnector,
  offer: ObjectTransferOffer | ObjectWindowOffer,
  signal: AbortSignal,
): WebSocket {
  const url = new URL("/api/execution-host/v1/channel", connector.origin);
  url.protocol = "wss:";
  signal.throwIfAborted();
  const agent = new Agent({ proxyEnv: process.env });
  const authorization =
    offer.kind === "window_offer"
      ? objectWindowWssAuthorization(offer, connector.privateKey)
      : objectDataAuthorization(offer, connector.privateKey);
  const socket = new WebSocket(url, OBJECT_DATA_PROTOCOL, {
    agent,
    maxPayload: OBJECT_DATA_CHUNK_BYTES,
    handshakeTimeout: 4_500,
    perMessageDeflate: false,
    followRedirects: false,
    headers: { authorization },
  });
  const destroy = (): void => socket.terminate();
  socket.on("error", (error: Error) => {
    log.debug({ errorType: error.name }, "object data socket failed");
  });
  socket.once("close", () => {
    signal.removeEventListener("abort", destroy);
    agent.destroy();
  });
  signal.addEventListener("abort", destroy, { once: true });
  return socket;
}

function readWorkloadObject(
  input: ObjectDataCommand["arguments"],
  hostKey: string,
  signal: AbortSignal,
): Promise<IncomingMessage> {
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  if (!socketPath)
    throw new Error("The private workload socket is not configured");
  const [objectId, range] = input;
  return new Promise((resolve, reject) => {
    const request = httpRequest(
      {
        socketPath,
        path: `/runtime-objects/${encodeURIComponent(objectId)}/content`,
        method: "GET",
        agent: false,
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: hostKey,
          "accept-encoding": "identity",
          ...(range ? { range: `bytes=${range.start}-${range.end}` } : {}),
        },
        signal,
      },
      resolve,
    );
    request.once("error", reject);
    request.end();
  });
}

async function openWorkloadRange(input: {
  command: ObjectDataCommand;
  offer: ObjectTransferOffer;
  hostKey: string;
  signal: AbortSignal;
}): Promise<{
  response: IncomingMessage;
  status: number;
  headers: ObjectTransferHeaders;
}> {
  const { command, offer, hostKey, signal } = input;
  const [, range] = command.arguments;
  if (
    offer.payload.direction !== "toWeb" ||
    String(range?.start ?? 0) !== offer.payload.offset ||
    (range && range.end - range.start + 1 !== offer.payload.length)
  )
    throw new Error("The object request does not match its range ticket");
  const response = await readWorkloadObject(command.arguments, hostKey, signal);
  try {
    const header = (name: string): string | null => {
      const value = response.headers[name];
      return typeof value === "string" ? value : null;
    };
    const status = response.statusCode ?? 502;
    const contentLength = parseObjectContentLength(header("content-length"));
    const contentRange = header("content-range");
    const contentDigest = header("content-digest");
    const reprDigest = header("repr-digest");
    const etag = header("etag");
    if (
      status !== (range ? 206 : 200) ||
      contentLength !== offer.payload.length ||
      parseObjectDigest(reprDigest) !== offer.payload.sha256 ||
      parseObjectEtag(etag)?.sha256 !== offer.payload.sha256 ||
      !contentDigest ||
      !reprDigest ||
      !etag ||
      !parseObjectDigest(contentDigest) ||
      (range && parseObjectContentRange(contentRange)?.start !== range.start) ||
      ![null, "identity"].includes(header("content-encoding"))
    )
      throw new Error("The workload object does not match its range ticket");

    return {
      response,
      status,
      headers: { contentLength, contentRange, contentDigest, reprDigest, etag },
    };
  } catch (error) {
    response.destroy();
    throw error;
  }
}

/** Attach the byte socket and return metadata before pumping the retained body. */
export async function prepareObjectSend(input: {
  command: ObjectDataCommand;
  offer: ObjectTransferOffer;
  connector: ObjectDataConnector;
  hostKey: string;
  connection: AbortSignal;
}): Promise<{
  result: ExecutionHostReadResult;
  pump: () => Promise<void>;
  abort: () => void;
}> {
  const { offer, connector, connection } = input;
  const abort = new AbortController();
  const signal = AbortSignal.any([
    connection,
    abort.signal,
    AbortSignal.timeout(OBJECT_DATA_WINDOW_MS),
  ]);
  const { response, status, headers } = await openWorkloadRange({
    ...input,
    signal,
  });
  try {
    const socket = attachObjectSocket(connector, offer, signal);
    await once(socket, "open", { signal });
    return {
      result: {
        status,
        body: headers,
      },
      async pump() {
        try {
          const stream = createWebSocketStream(socket);
          await pipeline(
            response,
            async function* (source: AsyncIterable<Buffer>) {
              for await (const chunk of source) {
                yield* objectDataFrames(chunk);
              }
            },
            stream,
            { signal },
          );
        } finally {
          response.destroy();
        }
      },
      abort: () => abort.abort(),
    };
  } catch (error) {
    abort.abort();
    response.destroy();
    throw error;
  }
}

export async function uploadObjectRangeOverHttps(input: {
  command: ObjectDataCommand;
  offer: ObjectTransferOffer;
  connector: ObjectDataConnector;
  hostKey: string;
  connection: AbortSignal;
}): Promise<ExecutionHostReadResult> {
  const { offer, connector } = input;
  const signal = AbortSignal.any([
    input.connection,
    AbortSignal.timeout(OBJECT_DATA_WINDOW_MS),
  ]);
  const { response, status, headers } = await openWorkloadRange({
    ...input,
    signal,
  });
  try {
    const options: RequestInit & { duplex: "half" } = {
      method: "PUT",
      redirect: "manual",
      signal,
      duplex: "half",
      body: headers.contentLength > 0 ? Readable.toWeb(response) : undefined,
      headers: {
        authorization: objectHttpsUploadAuthorization(
          offer,
          headers,
          connector.privateKey,
        ),
        "content-type": "application/octet-stream",
        "content-length": String(headers.contentLength),
        "content-digest": headers.contentDigest,
        "repr-digest": headers.reprDigest,
        etag: headers.etag,
        "if-match": headers.etag,
        ...(headers.contentRange
          ? { "content-range": headers.contentRange }
          : {}),
      },
    };
    const forwarded = await fetch(
      new URL(
        objectHttpsTransferPath(offer.payload.transferId),
        connector.origin,
      ),
      options,
    );
    if (forwarded.status !== 204) {
      let reason = "object_transfer_refused";
      if (
        forwarded.status === 400 &&
        forwarded.headers.get("content-type")?.startsWith("application/json")
      ) {
        const problem = await readConnectorReply(forwarded);
        if (
          problem &&
          typeof problem === "object" &&
          "reason" in problem &&
          problem.reason === "runtime_object_integrity_mismatch"
        )
          reason = problem.reason;
      } else await forwarded.body?.cancel();
      return {
        status: forwarded.status,
        body: {
          reason,
          message: "The gateway refused the signed object range",
        },
      };
    }
    return { status, body: headers };
  } finally {
    response.destroy();
  }
}

type IncomingObjectUpload = Readonly<{
  command: UploadRuntimeObjectControl;
  offer: ObjectTransferOffer;
  connector: ObjectDataConnector;
  hostKey: string;
  connection: AbortSignal;
}>;

function requireUploadOffer({
  command,
  offer,
  hostKey,
}: IncomingObjectUpload): void {
  const [envelope] = command.arguments;
  const { sha256, sizeBytes } = envelope.payload;
  if (
    offer.payload.direction !== "toHost" ||
    offer.payload.offset !== "0" ||
    offer.payload.length !== sizeBytes ||
    offer.payload.sha256 !== sha256 ||
    envelope.fence.hostKey !== hostKey
  )
    throw new Error("The runtime object upload does not match its ticket");
}

export async function receiveObjectUpload(
  input: IncomingObjectUpload,
): Promise<ExecutionHostReadResult> {
  requireUploadOffer(input);
  const { offer, connector, connection } = input;

  const abort = new AbortController();
  const signal = AbortSignal.any([
    connection,
    abort.signal,
    AbortSignal.timeout(OBJECT_DATA_WINDOW_MS),
  ]);
  const socket = attachObjectSocket(connector, offer, signal);
  const source = createWebSocketStream(socket, {
    highWaterMark: OBJECT_DATA_CHUNK_BYTES,
  });
  source.on("error", (error: Error) =>
    log.debug({ errorType: error.name }, "upload data stream interrupted"),
  );
  socket.on("message", (_data, binary) => {
    if (!binary)
      source.destroy(new Error("Upload data must use binary frames"));
  });
  try {
    await once(socket, "open", { signal });
    return await writeWorkloadUpload(input, source, signal);
  } finally {
    abort.abort();
    source.destroy();
  }
}

export async function receiveObjectUploadOverHttps(
  input: IncomingObjectUpload,
): Promise<ExecutionHostReadResult> {
  requireUploadOffer(input);
  const { command, offer, connector, connection } = input;
  const { generation, sha256, sizeBytes } = command.arguments[0].payload;
  const etag = objectEtag(generation, sha256);
  const range = sizeBytes ? `bytes=0-${sizeBytes - 1}` : null;
  const signal = AbortSignal.any([
    connection,
    AbortSignal.timeout(OBJECT_DATA_WINDOW_MS),
  ]);
  const response = await fetch(
    new URL(
      objectHttpsTransferPath(offer.payload.transferId),
      connector.origin,
    ),
    {
      method: "GET",
      redirect: "manual",
      signal,
      headers: {
        authorization: objectHttpsDownloadAuthorization(
          offer,
          range,
          etag,
          connector.privateKey,
        ),
        "accept-encoding": "identity",
        "if-match": etag,
        ...(range ? { range } : {}),
      },
    },
  );
  const contentLength = response.headers.get("content-length");
  if (
    response.status !== (range ? 206 : 200) ||
    response.headers.get("etag") !== etag ||
    (contentLength !== null && parseObjectContentLength(contentLength) !== sizeBytes) ||
    response.headers.get("content-range") !==
      (range ? `bytes 0-${sizeBytes - 1}/${sizeBytes}` : null) ||
    parseObjectDigest(response.headers.get("content-digest")) !== sha256 ||
    parseObjectDigest(response.headers.get("repr-digest")) !== sha256 ||
    ![null, "identity"].includes(response.headers.get("content-encoding")) ||
    (sizeBytes > 0 && !response.body)
  ) {
    await response.body?.cancel();
    throw new Error(
      `The HTTPS input range did not match its ticket (status ${response.status})`,
    );
  }
  const source = response.body
    ? Readable.fromWeb(response.body)
    : Readable.from([]);
  try {
    return await writeWorkloadUpload(input, source, signal);
  } finally {
    source.destroy();
  }
}

export type MultiWindowUploadInput = Readonly<{
  command: UploadRuntimeObjectControl;
  firstOffer: ObjectWindowOffer;
  connector: ObjectDataConnector;
  hostKey: string;
  connection: AbortSignal;
  mode: "wss" | "https";
  serverClock: () => number;
  nextWindowOffer: (
    windowIndex: number,
    signal: AbortSignal,
  ) => Promise<ObjectWindowOffer>;
  sendWindowAck: (ack: ObjectWindowAck) => Promise<void>;
}>;

async function streamWindowToFeed(input: {
  source: AsyncIterable<Buffer>;
  expectedLength: number;
  expectedSha256: string;
  feed: PassThrough;
  signal: AbortSignal;
}): Promise<void> {
  const { source, expectedLength, expectedSha256, feed, signal } = input;
  const hash = createHash("sha256");
  let received = 0;

  for await (const rawChunk of source) {
    signal.throwIfAborted();
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    received += chunk.byteLength;
    if (received > expectedLength) {
      throw new Error("window_overflow");
    }
    hash.update(chunk);
    if (chunk.byteLength > 0) {
      if (feed.destroyed || feed.writableEnded) {
        throw new Error("window_feed_closed");
      }
      if (!feed.write(chunk)) {
        await once(feed, "drain", { signal });
      }
    }
  }
  if (received !== expectedLength || hash.digest("hex") !== expectedSha256) {
    throw new Error("window_integrity_mismatch");
  }
}

export async function receiveMultiWindowUpload(
  input: MultiWindowUploadInput,
): Promise<ExecutionHostReadResult> {
  const {
    command,
    firstOffer,
    connector,
    hostKey,
    connection,
    mode,
    serverClock,
    nextWindowOffer,
    sendWindowAck,
  } = input;
  const [envelope] = command.arguments;
  const { generation, sha256, sizeBytes } = envelope.payload;
  if (
    firstOffer.payload.operation !== "uploadRuntimeObject" ||
    firstOffer.payload.direction !== "toHost" ||
    firstOffer.payload.windowIndex !== 0 ||
    firstOffer.payload.totalLength !== sizeBytes ||
    firstOffer.payload.objectSha256 !== sha256 ||
    envelope.fence.hostKey !== hostKey
  ) {
    throw new Error("The multi-window runtime object upload does not match its ticket");
  }
  const startServerMs = serverClock();
  if (!Number.isFinite(startServerMs)) {
    throw new Error("window_ticket_expired");
  }

  const tracker = new WindowProgressionTracker({
    attemptId: firstOffer.payload.attemptId,
    totalLength: sizeBytes,
    objectSha256: sha256,
  });
  const attemptAbort = new AbortController();
  const attemptDeadlineMs = startServerMs + MULTI_WINDOW_ATTEMPT_DEADLINE_MS;
  const attemptSignal = AbortSignal.any([
    connection,
    attemptAbort.signal,
    AbortSignal.timeout(MULTI_WINDOW_ATTEMPT_DEADLINE_MS),
  ]);
  const feed = new PassThrough({ highWaterMark: OBJECT_DATA_CHUNK_BYTES });
  feed.on("error", (err: Error) =>
    log.debug({ errorType: err.name }, "multi-window upload feed interrupted"),
  );
  const putPromise = writeWorkloadUpload({ command, hostKey }, feed, attemptSignal);
  let earlyResult: ExecutionHostReadResult | undefined;
  const readEarlyResult = (): ExecutionHostReadResult | undefined => earlyResult;
  let finalAckSent = false;
  let finalized = false;
  // Abort in-flight window work when the local PUT settles early or fails.
  void putPromise.then(
    (result) => {
      if (!finalized) {
        earlyResult = result;
        if (!attemptAbort.signal.aborted) {
          attemptAbort.abort(new Error("upload_early_reply"));
        }
      }
    },
    (error: unknown) => {
      if (!attemptAbort.signal.aborted) {
        attemptAbort.abort(
          error instanceof Error ? error : new Error("window_transfer_failed"),
        );
      }
    },
  );

  const seenTransferIds = new Set<string>();
  let currentOffer: ObjectWindowOffer = firstOffer;
  let offerAccepted = false;
  let ackedAccepted = false;
  let acceptedOffer: ObjectWindowOffer | undefined;
  let acceptedWindowIndex = -1;
  let acceptedTransferId = "";
  try {
    for (;;) {
      offerAccepted = false;
      ackedAccepted = false;
      acceptedOffer = undefined;
      acceptedWindowIndex = -1;
      acceptedTransferId = "";
      const earlyBeforeWindow = readEarlyResult();
      if (earlyBeforeWindow !== undefined) {
        feed.destroy();
        if (earlyBeforeWindow.status >= 400) return earlyBeforeWindow;
        // Strict { status, body } reply frames omit x-maister-command-replayed;
        // recover a pre-final-ACK replayed 2xx via the retained receipt instead
        // of sending a premature 2xx before awaiting_final_reply.
        throw new Error("upload_early_replayed_reply");
      }
      attemptSignal.throwIfAborted();
      if (
        currentOffer.sessionId !== firstOffer.sessionId ||
        currentOffer.generation !== firstOffer.generation ||
        currentOffer.correlationId !== firstOffer.correlationId ||
        currentOffer.payload.operation !== "uploadRuntimeObject" ||
        currentOffer.payload.direction !== "toHost"
      ) {
        throw new Error("The multi-window runtime object offer escaped its upload scope");
      }
      const expectedWindowIndex = tracker.expectedWindowIndex();
      const offsetNum = Number(currentOffer.payload.offset);
      if (
        !Number.isSafeInteger(offsetNum) ||
        currentOffer.payload.windowIndex !== expectedWindowIndex ||
        seenTransferIds.has(currentOffer.payload.transferId)
      ) {
        throw new Error("The multi-window runtime object offer is invalid");
      }
      const { isFinal } = tracker.acceptOffer({
        attemptId: currentOffer.payload.attemptId,
        windowIndex: currentOffer.payload.windowIndex,
        offset: offsetNum,
        length: currentOffer.payload.length,
        totalLength: currentOffer.payload.totalLength,
        objectSha256: currentOffer.payload.objectSha256,
        nonce: currentOffer.payload.nonce,
      });
      seenTransferIds.add(currentOffer.payload.transferId);
      offerAccepted = true;
      acceptedOffer = currentOffer;
      acceptedWindowIndex = expectedWindowIndex;
      acceptedTransferId = currentOffer.payload.transferId;

      const nowMs = serverClock();
      const offerRemainingMs = Date.parse(currentOffer.payload.expiresAt) - nowMs;
      const attemptRemainingMs = attemptDeadlineMs - nowMs;
      const ticketBudgetMs = Math.min(
        MULTI_WINDOW_TICKET_TTL_MS,
        offerRemainingMs,
        attemptRemainingMs,
      );
      if (
        !Number.isFinite(offerRemainingMs) ||
        !Number.isFinite(ticketBudgetMs) ||
        ticketBudgetMs <= 0
      ) {
        throw new Error("window_ticket_expired");
      }
      const ticketSignal = AbortSignal.any([
        attemptSignal,
        AbortSignal.timeout(Math.max(1, Math.floor(ticketBudgetMs))),
      ]);

      if (mode === "wss") {
        const ws = attachObjectSocket(connector, currentOffer, ticketSignal);
        const wsSource = createWebSocketStream(ws, {
          highWaterMark: OBJECT_DATA_CHUNK_BYTES,
        });
        wsSource.on("error", (err: Error) =>
          log.debug({ errorType: err.name }, "window wss stream interrupted"),
        );
        ws.on("message", (_data, binary) => {
          if (!binary) wsSource.destroy(new Error("window_non_binary_frame"));
        });
        try {
          await once(ws, "open", { signal: ticketSignal });
          await streamWindowToFeed({
            source: wsSource,
            expectedLength: currentOffer.payload.length,
            expectedSha256: currentOffer.payload.windowSha256,
            feed,
            signal: ticketSignal,
          });
        } finally {
          wsSource.destroy();
          ws.terminate();
        }
      } else {
        const expectedHeaders = buildWindowDownloadHeaders({
          offset: offsetNum,
          length: currentOffer.payload.length,
          totalLength: sizeBytes,
          generation,
          windowSha256: currentOffer.payload.windowSha256,
          objectSha256: sha256,
        });
        const response = await fetch(
          new URL(
            objectHttpsTransferPath(currentOffer.payload.transferId),
            connector.origin,
          ),
          {
            method: "GET",
            redirect: "manual",
            signal: ticketSignal,
            headers: {
              authorization: objectWindowDownloadAuthorization(
                currentOffer,
                expectedHeaders.range,
                expectedHeaders.etag,
                connector.privateKey,
              ),
              "accept-encoding": "identity",
              "if-match": expectedHeaders.etag,
              ...(expectedHeaders.range ? { range: expectedHeaders.range } : {}),
            },
          },
        );
        const rawContentLength = response.headers.get("content-length");
        const parsedLength =
          rawContentLength !== null
            ? parseObjectContentLength(rawContentLength)
            : currentOffer.payload.length;
        const headersValid =
          response.status === (sizeBytes === 0 ? 200 : 206) &&
          response.headers.get("etag") === expectedHeaders.etag &&
          parsedLength !== null &&
          [null, "identity"].includes(response.headers.get("content-encoding")) &&
          verifyWindowDownloadHeaders(
            {
              contentLength: parsedLength,
              contentRange: response.headers.get("content-range"),
              contentDigest: response.headers.get("content-digest") ?? "",
              reprDigest: response.headers.get("repr-digest") ?? "",
            },
            {
              offset: offsetNum,
              length: currentOffer.payload.length,
              totalLength: sizeBytes,
              windowSha256: currentOffer.payload.windowSha256,
              objectSha256: sha256,
            },
          ) &&
          (currentOffer.payload.length === 0 || response.body !== null);
        if (!headersValid) {
          await response.body?.cancel();
          throw new Error("window_headers_invalid");
        }
        const httpSource = response.body
          ? Readable.fromWeb(response.body)
          : Readable.from([]);
        try {
          await streamWindowToFeed({
            source: httpSource,
            expectedLength: currentOffer.payload.length,
            expectedSha256: currentOffer.payload.windowSha256,
            feed,
            signal: ticketSignal,
          });
        } finally {
          httpSource.destroy();
        }
      }

      const earlyBeforeAck = readEarlyResult();
      if (earlyBeforeAck !== undefined) {
        feed.destroy();
        if (earlyBeforeAck.status >= 400) return earlyBeforeAck;
        throw new Error("upload_early_replayed_reply");
      }
      ackedAccepted = true;
      await sendWindowAck({
        sessionId: currentOffer.sessionId,
        generation: currentOffer.generation,
        correlationId: currentOffer.correlationId,
        kind: "window_ack",
        payload: {
          attemptId: currentOffer.payload.attemptId,
          transferId: currentOffer.payload.transferId,
          windowIndex: currentOffer.payload.windowIndex,
          offset: currentOffer.payload.offset,
          length: currentOffer.payload.length,
          windowSha256: currentOffer.payload.windowSha256,
          status: "accepted",
        },
      });

      if (isFinal) {
        finalAckSent = true;
        const earlyAfterFinalAck = readEarlyResult();
        if (earlyAfterFinalAck !== undefined) {
          feed.destroy();
          return earlyAfterFinalAck;
        }
        finalized = true;
        feed.end();
        const finalReplyBudgetMs = Math.min(
          MULTI_WINDOW_FINAL_REPLY_DEADLINE_MS,
          attemptDeadlineMs - serverClock(),
        );
        if (!Number.isFinite(finalReplyBudgetMs) || finalReplyBudgetMs <= 0) {
          throw new Error("window_attempt_expired");
        }
        return await new Promise<ExecutionHostReadResult>((resolve, reject) => {
          const timer = setTimeout(() => {
            const timeoutError = new Error("window_final_reply_timeout");
            attemptAbort.abort(timeoutError);
            reject(timeoutError);
          }, Math.max(1, Math.floor(finalReplyBudgetMs)));
          timer.unref();
          putPromise.then(
            (value) => {
              clearTimeout(timer);
              resolve(value);
            },
            (err: unknown) => {
              clearTimeout(timer);
              reject(err);
            },
          );
        });
      }

      offerAccepted = false;
      ackedAccepted = false;
      acceptedOffer = undefined;
      acceptedWindowIndex = -1;
      acceptedTransferId = "";
      const nextWindowBudget = Math.min(
        MULTI_WINDOW_WINDOW_DEADLINE_MS,
        attemptDeadlineMs - serverClock(),
      );
      if (!Number.isFinite(nextWindowBudget) || nextWindowBudget <= 0) {
        throw new Error("window_attempt_expired");
      }
      const nextSignal = AbortSignal.any([
        attemptSignal,
        AbortSignal.timeout(Math.max(1, Math.floor(nextWindowBudget))),
      ]);
      currentOffer = await nextWindowOffer(
        currentOffer.payload.windowIndex + 1,
        nextSignal,
      );
    }
  } catch (error) {
    const earlyOnError = readEarlyResult();
    if (earlyOnError !== undefined) {
      feed.destroy();
      if (finalAckSent || earlyOnError.status >= 400) return earlyOnError;
      const replayErr = new Error("upload_early_replayed_reply");
      attemptAbort.abort(replayErr);
      throw replayErr;
    }
    const err = error instanceof Error ? error : new Error("window_transfer_failed");
    const safeReason =
      err.message === "window_integrity_mismatch" ||
      err.message === "window_overflow" ||
      err.message === "window_headers_invalid" ||
      err.message === "window_ticket_expired" ||
      err.message === "window_attempt_expired"
        ? err.message
        : "window_transfer_failed";
    feed.destroy(err);
    attemptAbort.abort(err);
    if (
      offerAccepted &&
      !ackedAccepted &&
      acceptedOffer &&
      acceptedOffer.correlationId === firstOffer.correlationId &&
      acceptedOffer.payload.windowIndex === acceptedWindowIndex &&
      acceptedOffer.payload.transferId === acceptedTransferId
    ) {
      await sendWindowAck({
        sessionId: acceptedOffer.sessionId,
        generation: acceptedOffer.generation,
        correlationId: acceptedOffer.correlationId,
        kind: "window_ack",
        payload: {
          attemptId: acceptedOffer.payload.attemptId,
          transferId: acceptedOffer.payload.transferId,
          windowIndex: acceptedOffer.payload.windowIndex,
          offset: acceptedOffer.payload.offset,
          length: acceptedOffer.payload.length,
          windowSha256: acceptedOffer.payload.windowSha256,
          status: "failed",
          reason: safeReason,
        },
      }).catch(() => undefined);
    }
    throw err;
  } finally {
    if (!attemptAbort.signal.aborted) {
      attemptAbort.abort();
    }
    if (!finalized && !feed.destroyed) {
      feed.destroy();
    }
  }
}

async function writeWorkloadUpload(
  { command, hostKey }: Pick<IncomingObjectUpload, "command" | "hostKey">,
  source: Readable,
  signal: AbortSignal,
): Promise<ExecutionHostReadResult> {
  const [envelope] = command.arguments;
  const { objectId, generation, sha256, sizeBytes } = envelope.payload;
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  if (!socketPath)
    throw new Error("The private workload socket is not configured");
  let received = 0;
  let finalByte: Buffer | undefined;
  const hash = createHash("sha256");
  const checked = new Transform({
    highWaterMark: OBJECT_DATA_CHUNK_BYTES,
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > sizeBytes)
        callback(new Error("Upload exceeds its declared length"));
      else {
        hash.update(chunk);
        if (received === sizeBytes && chunk.length > 0) {
          // Keep the HTTP body incomplete until the data stream ends and its digest is verified.
          finalByte = chunk.subarray(-1);
          callback(null, chunk.subarray(0, -1));
        } else callback(null, chunk);
      }
    },
    flush(callback) {
      if (received !== sizeBytes)
        callback(new Error("Upload ended before its declared length"));
      else if (hash.digest("hex") !== sha256)
        callback(new Error("Upload bytes do not match the committed digest"));
      else callback(null, finalByte);
    },
  });

  return new Promise<ExecutionHostReadResult>((resolve, reject) => {
    let settled = false;
    let responseStarted = false;
    let deferredWriteTimer: ReturnType<typeof setTimeout> | undefined;
    let resolveDelivered!: () => void;
    let rejectDelivered!: (error: unknown) => void;
    let deliveredSettled = false;
    const delivered = new Promise<void>((res, rej) => {
      resolveDelivered = () => {
        if (deliveredSettled) return;
        deliveredSettled = true;
        res();
      };
      rejectDelivered = (error: unknown) => {
        if (deliveredSettled) return;
        deliveredSettled = true;
        rej(error);
      };
    });
    void delivered.catch(() => undefined);
    const cleanup = (): void => {
      if (deferredWriteTimer !== undefined) {
        clearTimeout(deferredWriteTimer);
        deferredWriteTimer = undefined;
      }
      signal.removeEventListener("abort", onAbort);
    };
    const settle = (
      outcome:
        | Readonly<{ ok: true; value: ExecutionHostReadResult }>
        | Readonly<{ ok: false; error: unknown }>,
    ): void => {
      if (settled) return;
      settled = true;
      cleanup();
      if (outcome.ok) resolve(outcome.value);
      else reject(outcome.error);
    };
    const isEarlyWriteClose = (error: unknown): boolean => {
      const code = (error as NodeJS.ErrnoException | null | undefined)?.code;
      return (
        code === "EPIPE" ||
        code === "ECONNRESET" ||
        code === "ERR_STREAM_PREMATURE_CLOSE"
      );
    };
    const request = httpRequest(
      {
        socketPath,
        path: `/runtime-objects/${encodeURIComponent(objectId)}/content`,
        method: "PUT",
        agent: false,
        signal,
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: hostKey,
          "content-type": "application/octet-stream",
          "content-length": String(sizeBytes),
          "content-digest": objectDigest(sha256),
          "x-maister-command-id": envelope.command.id,
          "x-maister-command-issued-at": envelope.command.issuedAt,
          "x-maister-assignment-id": envelope.fence.assignmentId,
          "x-maister-assignment-epoch": String(envelope.fence.assignmentEpoch),
          "x-maister-object-generation": String(generation),
          "x-maister-sha256": sha256,
        },
      },
      (response) => {
        responseStarted = true;
        if (deferredWriteTimer !== undefined) {
          clearTimeout(deferredWriteTimer);
          deferredWriteTimer = undefined;
        }
        const chunks: Buffer[] = [];
        let replyLength = 0;
        let responseComplete = false;
        response.on("data", (chunk: Buffer) => {
          if (settled) return;
          replyLength += chunk.length;
          if (replyLength > OBJECT_DATA_CHUNK_BYTES) {
            const error = new Error("Workload upload reply is too large");
            response.destroy(error);
            request.destroy(error);
            settle({ ok: false, error });
          } else chunks.push(chunk);
        });
        response.once("error", (error) => settle({ ok: false, error }));
        response.once("close", () => {
          if (!responseComplete) {
            settle({
              ok: false,
              error: new Error("Workload upload reply closed prematurely"),
            });
          }
        });
        response.once("end", () => {
          responseComplete = true;
          try {
            const status = response.statusCode;
            if (!status || status < 200 || status > 599)
              throw new Error("Workload upload returned an invalid status");
            const body: unknown = JSON.parse(
              new TextDecoder("utf8", { fatal: true }).decode(
                Buffer.concat(chunks),
              ),
            );
            const result: ExecutionHostReadResult = { status, body };
            if (
              status >= 400 ||
              response.headers["x-maister-command-replayed"] === "true"
            ) {
              settle({ ok: true, value: result });
              request.destroy();
              return;
            }
            void delivered.then(
              () => settle({ ok: true, value: result }),
              (error: unknown) => settle({ ok: false, error }),
            );
          } catch (error) {
            request.destroy();
            settle({ ok: false, error });
          }
        });
      },
    );
    const onAbort = (): void => {
      const error = signal.reason ?? new Error("Upload aborted");
      rejectDelivered(error);
      checked.unpipe(request);
      checked.destroy();
      request.destroy(error instanceof Error ? error : new Error("Upload aborted"));
      settle({ ok: false, error });
    };
    const onWriteError = (error: unknown): void => {
      rejectDelivered(error);
      if (settled) return;
      checked.unpipe(request);
      checked.destroy();
      // When the workload closes early after writing a 409 or replayed 200 and
      // the request body exceeds SO_SNDBUF, EPIPE can beat the "response" event.
      if (isEarlyWriteClose(error) && !signal.aborted) {
        if (responseStarted) return;
        if (deferredWriteTimer === undefined) {
          deferredWriteTimer = setTimeout(() => {
            if (settled || responseStarted) return;
            const err = error instanceof Error ? error : new Error("Upload stream failed");
            request.destroy(err);
            settle({ ok: false, error: err });
          }, 50);
          deferredWriteTimer.unref();
        }
        return;
      }
      const err = error instanceof Error ? error : new Error("Upload stream failed");
      request.destroy(err);
      settle({ ok: false, error: err });
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener("abort", onAbort, { once: true });
    request.on("error", onWriteError);
    request.once("finish", resolveDelivered);
    source.once("error", onWriteError);
    checked.once("error", onWriteError);
    // Flush headers immediately for non-empty uploads so early 409 / replayed 200
    // responses arrive before a 64 KiB body chunk fills the UDS send buffer.
    // For 0-byte uploads, defer sending PUT until the verified empty window ends `checked`.
    if (sizeBytes > 0) request.flushHeaders();
    source.pipe(checked).pipe(request);
  });
}
