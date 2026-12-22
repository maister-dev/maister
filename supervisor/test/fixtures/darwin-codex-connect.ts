import type { Server } from "node:net";
import type { HostEgressLeaseInput } from "../../src/host-egress-lease";
import type { DarwinPeerProof } from "../../src/darwin-peer-proof";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { createServer as createOrigin } from "node:https";
import { Socket } from "node:net";
import { join } from "node:path";
import { TLSSocket } from "node:tls";
import { promisify } from "node:util";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare";
import {
  type HostEgressListener,
  openHostEgressListener,
} from "../../src/host-egress-listener";

const execute = promisify(execFile);
const host = "codex-probe.maister.invalid";
const loopback = "127.0.0.1";
const serviceId = "codex-probe";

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

function responseEvents(
  text: string,
): Readonly<{ partial: string; completion: string }> {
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

  const records = events.map(
    (event, sequence_number) =>
      `event: ${event.type}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
  );

  return {
    partial: records.slice(0, 3).join(""),
    completion: records.slice(3).join(""),
  };
}

function reviewInputEvents(nonce: string): string {
  const name = "review_input";
  const item = {
    type: "function_call",
    id: "fc_probe_review",
    call_id: "call_probe_review",
    namespace: "mcp__review",
    name,
  };
  const args = JSON.stringify({ nonce });
  const response = {
    id: "resp_probe_tool",
    object: "response",
    model: "gpt-5.4",
  };
  const events = [
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, arguments: "", status: "in_progress" },
    },
    {
      type: "response.function_call_arguments.delta",
      output_index: 0,
      item_id: item.id,
      delta: args,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...item, arguments: args, status: "completed" },
    },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [{ ...item, arguments: args, status: "completed" }],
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
  openRoute: (prove: DarwinPeerProof) => Promise<HostEgressListener>;
  originPort: number;
  prompt: string;
  answer: string;
  cancelPrompt: string;
  partialAnswer: string;
  combinedPrompt: string;
  combinedNonce: string;
  combinedAnswer: string;
  combinedRefusal: string;
  combinedEvidence: () => Readonly<{
    advertised: number;
    reviewRefusals: number;
    blockedCalls: number;
  }>;
  evidence: () => Readonly<{
    tunnels: number;
    requests: number;
    completedResponses: number;
    refused: number;
    tlsErrors: number;
  }>;
  assertTurnSocketsOpen: () => void;
  waitForTurnSocketsClosed: () => Promise<void>;
  close: () => Promise<void>;
}>;

function issueTestLease(
  authority: string,
  signal: AbortSignal,
): HostEgressLeaseInput {
  const catalogue = {
    services: [{ id: serviceId, authority, address: loopback }],
    destinations: [],
    protectedEndpoints: [{ address: loopback, port: 1 }],
    protectedAuthorities: [],
    reservedLocalPorts: [1],
  } as const;
  const policy = parseEffectiveIsolationPolicy({
    version: 1,
    workspace: "worktree",
    network: "allowlist",
    destinationIds: [],
    serviceIds: [serviceId],
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    hardLimits: [],
    limits: {
      timeoutMs: 30_000,
      memoryBytes: 1_073_741_824,
      processes: 16,
      cpuMillicores: 1_000,
    },
  });
  const target = {
    hostKey: "eh_" + randomUUID().replaceAll("-", ""),
    storeId: randomUUID(),
    bootId: randomUUID(),
    workspace: { id: "ws_" + randomUUID().replaceAll("-", ""), generation: 1 },
  };
  const owner = Object.freeze({
    executionId: randomUUID(),
    intent: parseIsolationIntent({
      version: 1,
      owner: {
        kind: "acp_session",
        commandId: randomUUID(),
        runId: randomUUID(),
        assignmentId: randomUUID(),
        assignmentEpoch: 1,
        slot: "default",
      },
      target: { ...target, capabilityDigest: workspaceEvidenceDigest(target) },
      policy,
      policyDigest: isolationPolicyDigest(policy),
      authorityDigest: workspaceEvidenceDigest(catalogue),
      expiresAt: new Date(Date.now() + policy.limits.timeoutMs).toISOString(),
    }),
  });

  return {
    owner,
    ownerSignal: signal,
    isCurrent: (candidate) => candidate.executionId === owner.executionId,
    catalogue,
    async resolve() {
      throw new Error("The test-only local service must never resolve DNS");
    },
  };
}

/** A private test origin. No DNS lookup and no connection to a caller-supplied address. */
export async function openCodexConnectProbe(
  root: string,
): Promise<CodexConnectProbe> {
  const { caPath, key, cert } = await testCertificates(root);
  const prompt = "Local probe " + randomUUID();
  const answer = "Local reply " + randomUUID();
  const cancelPrompt = "Local cancellation probe " + randomUUID();
  const partialAnswer = "Local unfinished reply " + randomUUID();
  const combinedPrompt = "Local combined probe " + randomUUID();
  const combinedNonce = randomUUID();
  const combinedAnswer = "Human approved answer " + randomUUID();
  const combinedRefusal = "Local review did not approve the fixture tool";
  let advertised = 0;
  let reviewRefusals = 0;
  let blockedCalls = 0;
  const promptLength = Math.max(
    prompt.length,
    cancelPrompt.length,
    combinedPrompt.length,
  );
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  let tunnels = 0;
  let requests = 0;
  let completedResponses = 0;
  let refused = 0;
  let tlsErrors = 0;
  let tunnelSocket: Socket | undefined;
  let originSocket: TLSSocket | undefined;
  const origin = createOrigin({ key, cert }, (request, response) => {
    if (
      !(request.socket instanceof TLSSocket) ||
      request.socket.servername !== host ||
      request.method !== "POST" ||
      request.url !== "/v1/responses" ||
      request.headers.host !== `${host}:${request.socket.localPort}` ||
      request.headers.authorization !== undefined ||
      request.headers["proxy-authorization"] !== undefined
    ) {
      refused++;
      response.writeHead(403).end();

      return;
    }
    const socket = request.socket;
    let size = 0;
    let matched = false;
    let cancelMatched = false;
    let combinedMatched = false;
    let tail = "";
    let body = "";

    request.setEncoding("utf8");
    request.on("data", (chunk: string) => {
      size += chunk.length;
      if (size > 1024 * 1024) {
        refused++;
        request.destroy();

        return;
      }
      body += chunk;
      matched ||= (tail + chunk).includes(prompt);
      cancelMatched ||= (tail + chunk).includes(cancelPrompt);
      combinedMatched ||= (tail + chunk).includes(combinedPrompt);
      tail = (tail + chunk).slice(-promptLength);
    });
    request.on("end", () => {
      if (combinedMatched && !matched && !cancelMatched) {
        let parsed: {
          tools?: Array<{ name?: string; tools?: Array<{ name?: string }> }>;
          input?: Array<{ type?: string; call_id?: string; output?: unknown }>;
        };

        try {
          parsed = JSON.parse(body);
        } catch {
          refused++;
          response.writeHead(400).end();

          return;
        }
        const toolAvailable = parsed.tools?.some(
          ({ name, tools }) =>
            name === "mcp__review" &&
            tools?.some((tool) => tool.name === "review_input"),
        );
        const toolOutput = parsed.input?.find(
          ({ type, call_id }) =>
            type === "function_call_output" && call_id === "call_probe_review",
        );

        if (!toolAvailable) {
          refused++;
          reviewRefusals++;
          response.writeHead(400, { Connection: "close" }).end();

          return;
        }
        if (
          toolOutput &&
          !JSON.stringify(toolOutput.output)?.includes(
            "Automatic approval review failed:",
          )
        ) {
          refused++;
          response.writeHead(400, { Connection: "close" }).end();

          return;
        }
        requests++;
        completedResponses++;
        originSocket = socket;
        response.writeHead(200, {
          "Content-Type": "text/event-stream",
          Connection: "close",
        });
        if (toolOutput) {
          blockedCalls++;
          const { partial, completion } = responseEvents(combinedRefusal);

          response.end(partial + completion);
        } else {
          advertised++;
          response.end(reviewInputEvents(combinedNonce));
        }

        return;
      }
      if (
        Number(matched) + Number(cancelMatched) + Number(combinedMatched) !==
        1
      ) {
        refused++;
        response.writeHead(400).end();

        return;
      }
      requests++;
      originSocket = socket;
      response.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store",
      });
      if (cancelMatched) {
        response.write(responseEvents(partialAnswer).partial);

        return;
      }
      const { partial, completion } = responseEvents(answer);

      response.end(partial + completion);
      completedResponses++;
    });
  });

  origin.keepAliveTimeout = 10_000;
  origin.on("tlsClientError", () => {
    tlsErrors++;
  });
  origin.on("secureConnection", () => {
    tunnels++;
  });
  const routes = new Set<HostEgressListener>();
  const ownerSignal = new AbortController();

  origin.on("connection", track);
  const close = async (): Promise<void> => {
    ownerSignal.abort();
    await Promise.all([...routes].map((route) => route.close()));
    if (!origin.listening) return;
    const stopped = new Promise<void>((resolve, reject) => {
      origin.close((error) => (error ? reject(error) : resolve()));
    });

    for (const socket of sockets) socket.destroy();
    await stopped;
  };

  try {
    const originPort = await listen(origin);
    const authority = `${host}:${originPort}`;

    return {
      baseUrl: `https://${authority}/v1`,
      originPort,
      async openRoute(prove) {
        const listener = await openHostEgressListener({
          ...issueTestLease(authority, ownerSignal.signal),
          async provePeer(socket, _owner, signal) {
            const allowed = await prove(socket, signal);

            if (allowed) tunnelSocket = socket;

            return allowed;
          },
        });

        routes.add(listener);

        return listener;
      },
      caPath,
      prompt,
      answer,
      cancelPrompt,
      partialAnswer,
      combinedPrompt,
      combinedNonce,
      combinedAnswer,
      combinedRefusal,
      combinedEvidence: () => ({ advertised, reviewRefusals, blockedCalls }),
      evidence: () => ({
        tunnels,
        requests,
        completedResponses,
        refused: [...routes].reduce(
          (count, route) => count + route.refusals(),
          refused,
        ),
        tlsErrors,
      }),
      assertTurnSocketsOpen() {
        assert.ok(tunnelSocket && originSocket);
        assert.equal(tunnelSocket.destroyed, false);
        assert.equal(originSocket.destroyed, false);
      },
      async waitForTurnSocketsClosed() {
        assert.ok(
          tunnelSocket && originSocket,
          "The approved tunnel must reach the TLS origin",
        );
        const signal = AbortSignal.timeout(2_000);

        await Promise.all(
          [tunnelSocket, originSocket]
            .filter((socket) => !socket.closed)
            .map((socket) => once(socket, "close", { signal })),
        );
        assert.equal(tunnelSocket.closed, true);
        assert.equal(originSocket.closed, true);
        assert.equal(sockets.size, 0);
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
