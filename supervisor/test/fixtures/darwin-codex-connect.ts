import type { Server, Socket } from "node:net";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createServer as createProxy } from "node:http";
import { createServer as createOrigin } from "node:https";
import { connect } from "node:net";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { promisify } from "node:util";

const execute = promisify(execFile);
const host = "codex-probe.maister.invalid";
const loopback = "127.0.0.1";

/** Ephemeral test-only trust root. Only the public CA is granted to the adapter. */
async function testCertificates(root: string): Promise<{
  caPath: string;
  cert: Buffer;
  key: Buffer;
}> {
  const config = join(root, "tls.cnf");

  await writeFile(
    config,
    `[req]
prompt = no
distinguished_name = name
[name]
CN = ${host}
[authority]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
[endpoint]
basicConstraints = critical,CA:false
extendedKeyUsage = serverAuth
subjectAltName = DNS:${host}
`,
    { mode: 0o600, flag: "wx" },
  );
  const openssl = (...args: string[]) =>
    execute("/usr/bin/openssl", args, {
      cwd: root,
      timeout: 5_000,
      env: { HOME: root, PATH: "/usr/bin:/bin", OPENSSL_CONF: config },
    });
  const request = [
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-config",
    config,
  ];

  await openssl(
    ...request,
    "-x509",
    "-days",
    "1",
    "-subj",
    "/CN=MAIster test root",
    "-extensions",
    "authority",
    "-keyout",
    "ca.key",
    "-out",
    "ca.pem",
  );
  await openssl(...request, "-keyout", "server.key", "-out", "server.csr");
  await openssl(
    "x509",
    "-req",
    "-in",
    "server.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca.key",
    "-set_serial",
    "2",
    "-days",
    "1",
    "-extfile",
    config,
    "-extensions",
    "endpoint",
    "-out",
    "server.pem",
  );

  const key = await readFile(join(root, "server.key"));

  await Promise.all([
    unlink(join(root, "server.key")),
    unlink(join(root, "ca.key")),
  ]);

  return {
    caPath: join(root, "ca.pem"),
    cert: await readFile(join(root, "server.pem")),
    key,
  };
}

function responseEvents(text: string): string {
  const item = { type: "message", id: "msg_probe", role: "assistant" };
  const message = {
    ...item,
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = { id: "resp_probe", object: "response", model: "gpt-5.4" };
  const events = [
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: text,
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [message],
        usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
      },
    },
  ];

  return events
    .map(
      (event, sequence_number) =>
        `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
    )
    .join("");
}

async function listen(server: Server): Promise<number> {
  server.listen(0, loopback);
  await once(server, "listening");
  const address = server.address();

  assert.ok(
    address && typeof address === "object" && address.address === loopback,
  );

  return address.port;
}

export type CodexConnectProbe = Readonly<{
  baseUrl: string;
  caPath: string;
  proxyPort: number;
  originPort: number;
  prompt: string;
  answer: string;
  evidence: () => Readonly<{
    tunnels: number;
    requests: number;
    refused: number;
    tlsErrors: number;
  }>;
  close: () => Promise<void>;
}>;

/** A private test origin. No DNS lookup and no connection to a caller-supplied address. */
export async function openCodexConnectProbe(
  root: string,
): Promise<CodexConnectProbe> {
  const { caPath, key, cert } = await testCertificates(root);
  const prompt = "Local probe " + randomUUID();
  const answer = "Local reply " + randomUUID();
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  let tunnels = 0;
  let requests = 0;
  let refused = 0;
  let tlsErrors = 0;
  const origin = createOrigin({ key, cert }, (request, response) => {
    if (
      !(request.socket instanceof TLSSocket) ||
      request.socket.servername !== host ||
      request.method !== "POST" ||
      request.url !== "/v1/responses" ||
      request.headers.host !== host ||
      request.headers.authorization !== undefined ||
      request.headers["proxy-authorization"] !== undefined
    ) {
      refused++;
      response.writeHead(403).end();

      return;
    }
    let size = 0;
    let matched = false;
    let tail = "";

    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        refused++;
        request.destroy();

        return;
      }
      matched ||= (tail + chunk).includes(prompt);
      tail = (tail + chunk).slice(-prompt.length);
    });
    request.on("end", () => {
      if (!matched) {
        refused++;
        response.writeHead(400).end();

        return;
      }
      requests++;
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      });
      response.end(responseEvents(answer));
    });
  });

  origin.on("tlsClientError", () => {
    tlsErrors++;
  });
  const proxy = createProxy((_request, response) => {
    refused++;
    response.writeHead(405).end();
  });
  const servers = [origin, proxy];

  for (const server of servers) server.on("connection", track);
  const close = async (): Promise<void> => {
    const closing = servers
      .filter((server) => server.listening)
      .map(
        (server) =>
          new Promise<void>((resolve, reject) => {
            server.close((error) => (error ? reject(error) : resolve()));
          }),
      );

    for (const socket of sockets) {
      closing.push(
        new Promise<void>((resolve) => {
          socket.once("close", () => resolve());
          socket.destroy();
        }),
      );
    }
    await Promise.all(closing);
    assert.equal(sockets.size, 0);
    assert.ok(servers.every((server) => !server.listening));
  };

  try {
    const originPort = await listen(origin);

    proxy.on("connect", (request, inbound, head) => {
      if (
        request.url !== host + ":443" ||
        request.headers.host !== request.url ||
        request.headers.authorization !== undefined ||
        request.headers["proxy-authorization"] !== undefined
      ) {
        refused++;
        inbound.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");

        return;
      }
      const outbound = connect(originPort, loopback, () => {
        tunnels++;
        inbound.write("HTTP/1.1 200 Connection Established\r\n\r\n");
        outbound.write(head);
        inbound.pipe(outbound).pipe(inbound);
      });

      track(outbound);
      inbound.once("error", () => outbound.destroy());
      outbound.once("error", () => inbound.destroy());
      inbound.once("close", () => outbound.destroy());
      outbound.once("close", () => inbound.destroy());
    });

    return {
      baseUrl: "https://" + host + "/v1",
      proxyPort: await listen(proxy),
      originPort,
      caPath,
      prompt,
      answer,
      evidence: () => ({ tunnels, requests, refused, tlsErrors }),
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
