import type { KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type {
  ObjectDataCommand,
  ObjectTransferHeaders,
  ObjectTransferOffer,
} from "../../../runtime/execution-host-object-transfer";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import type { UploadRuntimeObjectControl } from "../../../runtime/execution-host-control";

import { request as httpRequest } from "node:http";
import { Agent } from "node:https";
import { once } from "node:events";
import { Readable, Transform } from "node:stream";
import { pipeline } from "node:stream/promises";

import pino from "pino";
import { createWebSocketStream, WebSocket } from "ws";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  OBJECT_DATA_CHUNK_BYTES,
  OBJECT_DATA_PROTOCOL,
  OBJECT_DATA_WINDOW_MS,
  objectDataAuthorization,
  objectDataFrames,
  objectHttpsTransferPath,
  objectHttpsUploadAuthorization,
} from "../../../runtime/execution-host-object-transfer";
import {
  objectDigest,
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

export type ObjectDataConnector = Readonly<{
  origin: string;
  privateKey: KeyObject;
}>;

function attachObjectSocket(
  connector: ObjectDataConnector,
  offer: ObjectTransferOffer,
  signal: AbortSignal,
): WebSocket {
  const url = new URL("/api/execution-host/v1/channel", connector.origin);
  url.protocol = "wss:";
  signal.throwIfAborted();
  const agent = new Agent({ proxyEnv: process.env });
  const socket = new WebSocket(url, OBJECT_DATA_PROTOCOL, {
    agent,
    maxPayload: OBJECT_DATA_CHUNK_BYTES,
    handshakeTimeout: 4_500,
    perMessageDeflate: false,
    followRedirects: false,
    headers: {
      authorization: objectDataAuthorization(offer, connector.privateKey),
    },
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

export async function receiveObjectUpload(input: {
  command: UploadRuntimeObjectControl;
  offer: ObjectTransferOffer;
  connector: ObjectDataConnector;
  hostKey: string;
  connection: AbortSignal;
}): Promise<ExecutionHostReadResult> {
  const { command, offer, connector, hostKey, connection } = input;
  const [envelope] = command.arguments;
  const { objectId, generation, sha256, sizeBytes } = envelope.payload;
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  if (!socketPath)
    throw new Error("The private workload socket is not configured");
  if (
    offer.payload.direction !== "toHost" ||
    offer.payload.offset !== "0" ||
    offer.payload.length !== sizeBytes ||
    offer.payload.sha256 !== sha256 ||
    envelope.fence.hostKey !== hostKey
  )
    throw new Error("The runtime object upload does not match its ticket");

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
  let received = 0;
  const checked = new Transform({
    highWaterMark: OBJECT_DATA_CHUNK_BYTES,
    transform(chunk: Buffer, _encoding, callback) {
      received += chunk.length;
      if (received > sizeBytes)
        callback(new Error("Upload exceeds its declared length"));
      else callback(null, chunk);
    },
    flush(callback) {
      if (received !== sizeBytes)
        callback(new Error("Upload ended before its declared length"));
      else callback();
    },
  });

  try {
    await once(socket, "open", { signal });
    return await new Promise<ExecutionHostReadResult>((resolve, reject) => {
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
            "x-maister-assignment-epoch": String(
              envelope.fence.assignmentEpoch,
            ),
            "x-maister-object-generation": String(generation),
            "x-maister-sha256": sha256,
          },
        },
        (response) => {
          const chunks: Buffer[] = [];
          let replyLength = 0;
          response.on("data", (chunk: Buffer) => {
            replyLength += chunk.length;
            if (replyLength > OBJECT_DATA_CHUNK_BYTES)
              response.destroy(new Error("Workload upload reply is too large"));
            else chunks.push(chunk);
          });
          response.once("error", reject);
          response.once("end", () => {
            try {
              const status = response.statusCode;
              if (!status || status < 200 || status > 599)
                throw new Error("Workload upload returned an invalid status");
              const body: unknown = JSON.parse(
                new TextDecoder("utf8", { fatal: true }).decode(
                  Buffer.concat(chunks),
                ),
              );
              void delivered.then(() => resolve({ status, body }), reject);
            } catch (error) {
              reject(error);
            }
          });
        },
      );
      request.once("error", reject);
      const delivered = pipeline(source, checked, request, { signal });
      void delivered.catch(reject);
    });
  } finally {
    abort.abort();
    source.destroy();
  }
}
