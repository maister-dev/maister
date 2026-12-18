import type { ObjectDataConnector } from "./object-data";
import type { ExecutionDeliveryScope } from "../../../runtime/execution-host-http-proof";
import type { TransferWindow } from "../../../runtime/project-transfer";

import { createHash } from "node:crypto";
import { request } from "node:http";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address";
import {
  projectTransferAuthorization,
  projectTransferPath,
} from "../../../runtime/project-transfer";
import { objectDigest, parseObjectContentLength, parseObjectDigest } from "../../../runtime/object-integrity";

function checked(bytes: Buffer, w: TransferWindow): Buffer {
  if (
    bytes.length !== w.length ||
    createHash("sha256").update(bytes).digest("hex") !== w.sha256
  )
    throw new Error("Project window integrity failure");
  return bytes;
}

async function readProjectBytes(
  source: AsyncIterable<Uint8Array>,
  w: TransferWindow,
): Promise<Buffer> {
  const bytes = Buffer.alloc(w.length);
  let offset = 0;
  for await (const part of source) {
    if (offset + part.length > w.length)
      throw new Error("Project window exceeds authorization");
    bytes.set(part, offset);
    offset += part.length;
  }
  if (offset !== w.length) throw new Error("Incomplete project window");
  return checked(bytes, w);
}

function privateObject(
  socketPath: string,
  hostKey: string,
  window: TransferWindow,
  signal: AbortSignal,
  body?: Buffer,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const query = request(
      {
        socketPath,
        agent: false,
        signal,
        path:
          "/_workload/project-objects/" + encodeURIComponent(window.objectId),
        method: body ? "PUT" : "GET",
        headers: {
          [EXECUTION_HOST_KEY_HEADER]: hostKey,
          "x-maister-project-window": Buffer.from(
            JSON.stringify(window),
          ).toString("base64url"),
          ...(body
            ? {
                "content-length": body.length,
                "content-type": "application/octet-stream",
              }
            : {}),
        },
      },
      (response) => {
        if (response.statusCode !== (body ? 204 : 200)) {
          response.resume();
          reject(new Error("The private project object is unavailable"));
          return;
        }
        if (body) {
          response.resume();
          resolve(body);
          return;
        }
        readProjectBytes(response, window).then(resolve, reject);
      },
    );
    query.once("error", reject);
    query.end(body);
  });
}

export async function transferProjectWindow(
  window: TransferWindow,
  connection: AbortSignal,
  hostKey: string,
  delivery: Readonly<{
    scope: ExecutionDeliveryScope;
    connector: ObjectDataConnector;
    serverClock: () => number;
  }>,
): Promise<{ status: 204; body: null }> {
  const socketPath = process.env.MAISTER_WORKLOAD_SOCKET;
  const { scope, connector } = delivery;
  const remaining = Date.parse(window.expiresAt) - delivery.serverClock();
  const url = new URL(projectTransferPath(window.ticketId), connector.origin);
  if (
    !socketPath ||
    url.protocol !== "https:" ||
    window.sessionId !== scope.sessionId ||
    window.generation !== scope.generation ||
    !Number.isFinite(remaining) ||
    remaining <= 0
  )
    throw new Error("Project transfer is outside the active delivery session");
  const signal = AbortSignal.any([
    connection,
    AbortSignal.timeout(Math.min(25_000, Math.ceil(remaining))),
  ]);
  const authorization = projectTransferAuthorization(
    window,
    connector.privateKey,
  );
  const digest = objectDigest(window.sha256);
  const common = { signal, redirect: "error", cache: "no-store" } as const;
  if (window.direction === "fromHost") {
    const body = await privateObject(socketPath, hostKey, window, signal);
    const response = await fetch(url, {
      ...common,
      method: "PUT",
      body: new Uint8Array(body),
      headers: {
        authorization,
        "content-type": "application/octet-stream",
        "content-length": String(window.length),
        "content-digest": digest,
      },
    });
    if (response.status !== 204) {
      await response.body?.cancel();
      throw new Error("Project result transfer refused");
    }
  } else {
    const response = await fetch(url, {
      ...common,
      headers: { authorization, "accept-encoding": "identity" },
    });
    if (
      response.status !== 200 ||
      parseObjectContentLength(response.headers.get("content-length")) !== window.length ||
      parseObjectDigest(response.headers.get("content-digest")) !== window.sha256 ||
      ![null, "identity"].includes(response.headers.get("content-encoding")) ||
      !response.body
    ) {
      await response.body?.cancel();
      throw new Error("Invalid project input window");
    }
    const bytes = await readProjectBytes(response.body, window);
    await privateObject(socketPath, hostKey, window, signal, bytes);
  }
  return { status: 204, body: null };
}
