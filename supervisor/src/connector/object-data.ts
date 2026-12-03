import type { KeyObject } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type {
  ObjectDataCommand,
  ObjectTransferOffer,
} from "../../../runtime/execution-host-object-transfer";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";

import { request as httpRequest } from "node:http";
import { Agent } from "node:https";
import { once } from "node:events";
import { pipeline } from "node:stream/promises";

import pino from "pino";
import { createWebSocketStream, WebSocket } from "ws";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  OBJECT_DATA_CHUNK_BYTES,
  OBJECT_DATA_PROTOCOL,
  OBJECT_DATA_WINDOW_MS,
  objectDataAuthorization,
} from "../../../runtime/execution-host-object-transfer";
import {
  parseObjectContentLength,
  parseObjectContentRange,
  parseObjectDigest,
  parseObjectEtag,
} from "../../../runtime/object-integrity";

const log = pino({
  name: "execution-host-object-data",
  level: process.env.LOG_LEVEL ?? "info",
});

export type ObjectDataConnector = Readonly<{
  origin: string;
  privateKey: KeyObject;
}>;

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
  const { command, offer, connector, hostKey, connection } = input;
  const [, range] = command.arguments;
  const abort = new AbortController();
  const signal = AbortSignal.any([
    connection,
    abort.signal,
    AbortSignal.timeout(OBJECT_DATA_WINDOW_MS),
  ]);
  if (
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
      !parseObjectDigest(contentDigest) ||
      (range && parseObjectContentRange(contentRange)?.start !== range.start) ||
      ![null, "identity"].includes(header("content-encoding"))
    )
      throw new Error("The workload object does not match its range ticket");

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
    await once(socket, "open", { signal });
    return {
      result: {
        status,
        body: { contentLength, contentRange, contentDigest, reprDigest, etag },
      },
      async pump() {
        try {
          const stream = createWebSocketStream(socket);
          await pipeline(
            response,
            async function* (source: AsyncIterable<Buffer>) {
              for await (const chunk of source) {
                for (
                  let offset = 0;
                  offset < chunk.length;
                  offset += OBJECT_DATA_CHUNK_BYTES
                )
                  yield chunk.subarray(
                    offset,
                    offset + OBJECT_DATA_CHUNK_BYTES,
                  );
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
