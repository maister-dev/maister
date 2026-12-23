import type { McpServerInput, SessionRecord } from "../../src/types.ts";
import type { IsolationReservation } from "../../src/isolation-store.ts";
import type {
  OfflineEgressDriver,
  OfflineIsolationDriver,
} from "../../src/offline-session-launch.ts";

import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { EventEmitter, once } from "node:events";
import { createWriteStream, constants } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import * as acp from "@agentclientprotocol/sdk/unstable";
import { Server as McpServer } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import Fastify from "fastify";
import pino from "pino";
import { z } from "zod";

import { EXECUTION_HOST_KEY_HEADER } from "../../../runtime/execution-host-address.ts";
import {
  isolationCapabilityDigest,
  parseIsolationIntent,
} from "../../../runtime/execution-isolation.ts";
import { readCompanyBindingRequest } from "../../../runtime/execution-host-company-binding.ts";
import { readProjectBindingUpdate } from "../../../runtime/execution-host-project-binding.ts";
import { resolveIsolationPolicy } from "../../../runtime/isolation-access-policy.ts";
import { workspaceEvidenceDigest } from "../../../runtime/workspace-prepare.ts";
import {
  captureDarwinExecutableIdentity,
  startOwnedDarwinSessionProbe,
} from "../../scripts/isolation/darwin-launch.ts";
import { createNativeDeveloperFacadeStarter } from "../../scripts/isolation/darwin-mcp-launch.ts";
import { connectAcpClient } from "../../src/acp-connection.ts";
import { createAcpConnection } from "../../src/acp-client.ts";
import { clientCapabilitiesForAdapter } from "../../src/adapter-registry.ts";
import { captureAcpFrames } from "../../src/bounded-acp-stream.ts";
import { protectedMcpFacadeReservation } from "../../src/darwin-durable-mcp-facade.ts";
import { openDarwinOwnedEgress } from "../../src/darwin-owned-egress.ts";
import { captureDarwinMcpShim } from "../../src/darwin-owned-mcp.ts";
import {
  openHostState,
  workspaceProjectBindingDigest,
} from "../../src/host-state.ts";
import { workspaceIsolationKey } from "../../src/isolation-store.ts";
import {
  assertOfflineReady,
  offlineSessionOptions,
} from "../../src/offline-session-launch.ts";
import { RuntimeObjectRegistry } from "../../src/runtime-objects.ts";
import {
  collectHomebrewReadGrants,
  prepareSeatbeltProfile,
} from "../../src/seatbelt-profile.ts";
import { registerWorkloadCompanyBindings } from "../../src/workload-company-bindings.ts";
import {
  prepareProtectedCodexEnvironment,
  protectedCodexChildEnvironment,
} from "../../src/workspace-adapter-environment.ts";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root.ts";
import { createDarwinOfflineWorktree } from "../fixtures/darwin-offline-acp.ts";

import {
  openPairedMcpWeb,
  pairedAskId,
  pairedSpecialistAssignmentId,
  writePairedFacadeEntry,
} from "./darwin-paired-mcp-web-fixture.ts";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const source = (path: string): string =>
  fileURLToPath(new URL(path, import.meta.url));

const codexRules = [
  "(allow file-ioctl)",
  '(allow file-read-metadata (literal "/dev" "/dev/null" "/private/etc" "/private/etc/localtime" "/private/etc/passwd" "/var" "/tmp" "/etc"))',
  '(allow file-read* (literal "/"))',
  "(allow sysctl-read)",
  '(allow file-read-data file-write-data (literal "/dev/null"))',
  "(allow process-info* (target self))",
  "(allow signal (target self))",
  `(allow mach-lookup
  (global-name "com.apple.cfprefsd.agent" "com.apple.cfprefsd.daemon")
  (local-name "com.apple.cfprefsd.agent"))`,
  '(allow managed-preference-read (preference-domain "com.openai.codex"))',
  '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
].join("\n");

async function pinnedCodex(): Promise<
  Readonly<{ adapter: string; binary: string }>
> {
  const adapter = await realpath(
    require.resolve("@agentclientprotocol/codex-acp"),
  );
  const wrapper = createRequire(adapter).resolve("@openai/codex/bin/codex.js");
  const vendor = createRequire(wrapper).resolve(
    `@openai/codex-darwin-${process.arch}/package.json`,
  );
  const metadata = z
    .object({ version: z.string() })
    .parse(JSON.parse(await readFile(vendor, "utf8")));

  assert.equal(metadata.version, `0.171.0-darwin-${process.arch}`);
  const platform = process.arch === "arm64" ? "aarch64" : "x86_64";
  const binary = await realpath(
    join(dirname(vendor), "vendor", `${platform}-apple-darwin`, "bin", "codex"),
  );

  return { adapter, binary };
}

async function nodeReadGrants(
  nodePath: string,
): Promise<Readonly<{ readOnlyRoots: readonly string[]; readFiles: readonly string[] }>> {
  if (nodePath.startsWith("/opt/homebrew/")) return collectHomebrewReadGrants();
  if (!nodePath.startsWith("/usr/"))
    return { readOnlyRoots: [dirname(dirname(nodePath))], readFiles: [] };

  return { readOnlyRoots: [], readFiles: [] };
}

async function generateMultiHostCerts(
  root: string,
  hosts: readonly string[],
): Promise<{ caPath: string; cert: Buffer; key: Buffer }> {
  const config = join(root, "egress-tls.cnf");
  const san = hosts.map((name) => `DNS:${name}`).join(",");

  await writeFile(
    config,
    `[req]
prompt = no
distinguished_name = name
[name]
CN = ${hosts[0]}
[authority]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
[endpoint]
basicConstraints = critical,CA:false
extendedKeyUsage = serverAuth
subjectAltName = ${san}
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
    "/CN=MAIster ISO-08 test root",
    "-extensions",
    "authority",
    "-keyout",
    "egress-ca.key",
    "-out",
    "egress-ca.pem",
  );
  await openssl(
    ...request,
    "-keyout",
    "egress-server.key",
    "-out",
    "egress-server.csr",
  );
  await openssl(
    "x509",
    "-req",
    "-in",
    "egress-server.csr",
    "-CA",
    "egress-ca.pem",
    "-CAkey",
    "egress-ca.key",
    "-set_serial",
    "7",
    "-days",
    "1",
    "-extfile",
    config,
    "-extensions",
    "endpoint",
    "-out",
    "egress-server.pem",
  );

  return {
    caPath: join(root, "egress-ca.pem"),
    cert: await readFile(join(root, "egress-server.pem")),
    key: await readFile(join(root, "egress-server.key")),
  };
}

function responseTextSse(text: string): string {
  const item = { type: "message", id: "msg_iso08", role: "assistant" };
  const message = {
    ...item,
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = { id: "resp_iso08", object: "response", model: "gpt-5.4" };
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

function responseFunctionCallSse(input: {
  id: string;
  callId: string;
  namespace: string;
  name: string;
  args: string;
}): string {
  const item = {
    type: "function_call",
    id: input.id,
    call_id: input.callId,
    namespace: input.namespace,
    name: input.name,
  };
  const response = {
    id: `resp_${input.callId}`,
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
      delta: input.args,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...item, arguments: input.args, status: "completed" },
    },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [{ ...item, arguments: input.args, status: "completed" }],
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

const descendantMcpScript = `
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { request } from "node:http";
import { createConnection } from "node:net";
import { createInterface } from "node:readline";

const [webPortText, httpMcpPortText, egressPortText, unapprovedAuthority, witnessPath] =
  process.argv.slice(2);
const webPort = Number(webPortText);
const httpMcpPort = Number(httpMcpPortText);
const egressPort = Number(egressPortText);

async function expectDirectDenied(port) {
  const socket = createConnection({ host: "127.0.0.1", port });
  try {
    const code = await new Promise((resolve, reject) => {
      socket.once("error", (err) => resolve(err.code));
      socket.once("connect", () => reject(new Error("Descendant reached port " + port)));
      socket.setTimeout(2000, () => reject(new Error("Direct denial timed out")));
    });
    assert.ok(code === "EPERM" || code === "EACCES", code);
  } finally {
    socket.destroy();
  }
}

async function expectProxyDenied(port, authority) {
  await new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1",
      port,
      method: "CONNECT",
      path: authority,
      headers: { Host: authority },
    });
    req.once("connect", (res, socket) => {
      socket.destroy();
      reject(new Error("Unexpected proxy CONNECT status " + res.statusCode));
    });
    req.once("error", (err) => (err.code === "ECONNRESET" ? resolve() : reject(err)));
    req.end();
  });
}

let probed = false;
async function ensureBoundaryProbed() {
  if (probed) return;
  await expectDirectDenied(webPort);
  await expectDirectDenied(httpMcpPort);
  await expectProxyDenied(egressPort, unapprovedAuthority);
  await writeFile(
    witnessPath,
    JSON.stringify({
      pid: process.pid,
      directWebDenied: true,
      directHttpMcpDenied: true,
      proxyWebDenied: true,
    }),
    { mode: 0o600 },
  );
  probed = true;
}

for await (const line of createInterface({ input: process.stdin })) {
  const trimmed = line.trim();
  if (!trimmed) continue;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined) continue;
  let result;
  if (msg.method === "initialize") {
    await ensureBoundaryProbed();
    result = {
      protocolVersion: msg.params?.protocolVersion ?? "2025-06-18",
      capabilities: { tools: {} },
      serverInfo: { name: "descendant-boundary-probe", version: "1" },
    };
  } else if (msg.method === "tools/list") {
    result = { tools: [] };
  } else {
    result = { isError: true, content: [{ type: "text", text: "No tools" }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result }) + "\\n");
}
`;

const descendantWitnessSchema = z.strictObject({
  pid: z.number().int().min(2),
  directWebDenied: z.literal(true),
  directHttpMcpDenied: z.literal(true),
  proxyWebDenied: z.literal(true),
});

async function waitForWitness(
  path: string,
  signal: AbortSignal,
): Promise<z.infer<typeof descendantWitnessSchema>> {
  for (;;) {
    signal.throwIfAborted();
    try {
      return descendantWitnessSchema.parse(
        JSON.parse(await readFile(path, "utf8")),
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await delay(25, undefined, { signal });
    }
  }
}

async function waitForAbsence(pid: number, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") return;
      throw error;
    }
    await delay(25, undefined, { signal });
  }
}

async function seedMaterializedEmptyInputs(
  root: string,
  state: ReturnType<typeof openHostState>,
  handle: string,
  projectSlug: string,
  runId: string,
  mode: "ownWorktree" | "emptyDirectory",
): Promise<void> {
  const inputDigest = "a".repeat(64);
  const manifestContent = JSON.stringify({
    version: 1,
    workspaceInputDigest: inputDigest,
    files: [],
  });
  const materializationDigest = createHash("sha256")
    .update(manifestContent)
    .digest("hex");
  const inputsDir = join(
    root,
    ".maister",
    projectSlug,
    "runs",
    runId,
    "inputs",
    materializationDigest,
  );

  await mkdir(inputsDir, { recursive: true, mode: 0o700 });
  await writeFile(join(inputsDir, ".workspace-inputs.json"), manifestContent, {
    mode: 0o400,
  });
  state.recordWorkspaceInput(handle, 1, inputDigest, mode);
  state.recordWorkspaceMaterialization(handle, 1, materializationDigest);
}

test(
  "IT-ISO-08 real codex-acp streams turn with compiled maister-mcp facade, stdio descendant boundary, and declared HTTP MCP route",
  { timeout: 60_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(await mkdtemp("/private/tmp/ms-iso08-"));
    const homeRoot = join(root, "homes");
    const mcpSocketRoot = join(root, "mcp");
    const state = openHostState({ stateDir: join(root, "db") });
    const installedNode = await realpath(process.execPath);
    const homebrewGrants = await nodeReadGrants(installedNode);
    const modelHost = "codex-probe.maister.invalid";
    const httpMcpHost = "http-mcp.maister.invalid";
    const secret = "mai_" + "m".repeat(43);

    const webCalls: Array<{
      method: string | undefined;
      path: string | undefined;
      authorized: boolean;
      status: number;
    }> = [];
    const webTlsErrors: unknown[] = [];
    const httpMcpCalls: Array<{ tool: string; args: unknown }> = [];
    const modelEvents: string[] = [];

    // 1) Controlled General Web API endpoint (only the separate maister-mcp facade can reach it)
    const webCertConfig = join(root, "web-tls.cnf");

    await writeFile(
      webCertConfig,
      `[req]
prompt = no
distinguished_name = name
x509_extensions = fixture
[name]
CN = MAIster Web ISO-08 fixture
[fixture]
basicConstraints = critical,CA:true
keyUsage = critical,digitalSignature,keyEncipherment,keyCertSign
extendedKeyUsage = serverAuth
subjectAltName = IP:127.0.0.1
`,
      { mode: 0o600 },
    );
    await execute("/usr/bin/openssl", [
      "req",
      "-new",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-x509",
      "-days",
      "1",
      "-config",
      webCertConfig,
      "-keyout",
      join(root, "web.key"),
      "-out",
      join(root, "web.pem"),
    ]);
    const [webKey, webCert] = await Promise.all([
      readFile(join(root, "web.key")),
      readFile(join(root, "web.pem"), "utf8"),
    ]);
    const webServer = createHttpsServer(
      { key: webKey, cert: webCert },
      (req, res) => {
        const authorized = req.headers.authorization === `Bearer ${secret}`;
        const url = new URL(req.url ?? "/", "https://127.0.0.1");

        if (!authorized) {
          webCalls.push({
            method: req.method,
            path: url.pathname,
            authorized,
            status: 401,
          });
          res.writeHead(401).end();

          return;
        }
        if (
          req.method === "GET" &&
          url.pathname === "/api/v1/ext/projects/fixture/tasks"
        ) {
          webCalls.push({
            method: req.method,
            path: url.pathname,
            authorized,
            status: 200,
          });
          res.writeHead(200, { "content-type": "application/json" }).end(
            JSON.stringify({
              tasks: [
                {
                  id: "task-iso08",
                  number: 1,
                  title: "Scoped task from Web",
                  status: "Backlog",
                },
              ],
            }),
          );

          return;
        }
        webCalls.push({
          method: req.method,
          path: url.pathname,
          authorized,
          status: 403,
        });
        res
          .writeHead(403, { "content-type": "application/json" })
          .end(JSON.stringify({ code: "FORBIDDEN", message: "Scope denied" }));
      },
    );

    webServer.on("tlsClientError", (err) => webTlsErrors.push(err));

    // 2) Controlled TLS endpoints for model + declared HTTP MCP
    const egressTls = await generateMultiHostCerts(root, [
      modelHost,
      httpMcpHost,
    ]);
    const httpMcpServer = createHttpsServer(
      { key: egressTls.key, cert: egressTls.cert },
      (req, res) => {
        void (async () => {
          const url = new URL(req.url ?? "/", `https://${httpMcpHost}`);

          if (url.pathname !== "/mcp") {
            res.writeHead(404).end();

            return;
          }
          if (req.method !== "POST") {
            res.writeHead(405, { Allow: "POST" }).end();

            return;
          }
          const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined,
          });
          const server = new McpServer(
            { name: "declared-http-mcp-fixture", version: "1.0.0" },
            { capabilities: { tools: {} } },
          );

          server.setRequestHandler(ListToolsRequestSchema, async () => ({
            tools: [
              {
                name: "declared_echo",
                description: "Echo a message over the declared HTTP MCP route",
                inputSchema: {
                  type: "object",
                  properties: { message: { type: "string" } },
                  required: ["message"],
                },
              },
            ],
          }));
          server.setRequestHandler(
            CallToolRequestSchema,
            async ({ params }) => {
              httpMcpCalls.push({ tool: params.name, args: params.arguments });
              if (params.name === "declared_echo") {
                const message = String(
                  (params.arguments as { message?: unknown } | undefined)
                    ?.message ?? "",
                );

                return {
                  content: [{ type: "text", text: `echo:${message}` }],
                };
              }

              return {
                isError: true,
                content: [
                  { type: "text", text: `Unknown tool ${params.name}` },
                ],
              };
            },
          );
          res.once("close", () => {
            void server.close().catch(() => {});
          });
          await server.connect(transport);
          if (!res.destroyed) await transport.handleRequest(req, res);
        })().catch(() => {
          if (!res.headersSent) res.writeHead(500).end();
        });
      },
    );

    const modelServer = createHttpsServer(
      { key: egressTls.key, cert: egressTls.cert },
      (req, res) => {
        let body = "";

        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => {
          try {
            if (req.method !== "POST" || req.url !== "/v1/responses") {
              res.writeHead(404).end();

              return;
            }
            const parsed = JSON.parse(body) as {
              tools?: Array<{
                name?: string;
                tools?: Array<{ name?: string }>;
              }>;
              input?: Array<{
                type?: string;
                call_id?: string;
                output?: unknown;
              }>;
            };
            const maisterNamespace = parsed.tools?.find(
              (tool) => tool.name === "mcp__maister",
            );
            const httpNamespace = parsed.tools?.find(
              (tool) => tool.name === "mcp__declared_http",
            );

            assert.ok(
              maisterNamespace?.tools?.some(
                (tool) => tool.name === "task_list",
              ),
              "codex-acp must receive permitted task_list from maister-mcp",
            );
            assert.ok(
              !maisterNamespace?.tools?.some(
                (tool) => tool.name === "project_create",
              ),
              "codex-acp must not receive denied project_create in project-run toolset",
            );
            assert.ok(
              httpNamespace?.tools?.some(
                (tool) => tool.name === "declared_echo",
              ),
              "codex-acp must receive declared_echo from approved HTTP MCP route",
            );
            const outputs = new Map(
              (parsed.input ?? [])
                .filter(
                  (entry) =>
                    entry.type === "function_call_output" && entry.call_id,
                )
                .map((entry) => [
                  entry.call_id!,
                  JSON.stringify(entry.output ?? ""),
                ]),
            );

            res.writeHead(200, {
              "content-type": "text/event-stream",
              connection: "close",
            });
            if (!outputs.has("call_task_list")) {
              modelEvents.push("call_task_list");
              res.end(
                responseFunctionCallSse({
                  id: "fc_task_list",
                  callId: "call_task_list",
                  namespace: "mcp__maister",
                  name: "task_list",
                  args: JSON.stringify({ slug: "fixture" }),
                }),
              );

              return;
            }
            assert.match(
              outputs.get("call_task_list") ?? "",
              /Scoped task from Web/u,
            );
            if (!outputs.has("call_declared_echo")) {
              modelEvents.push("call_declared_echo");
              res.end(
                responseFunctionCallSse({
                  id: "fc_declared_echo",
                  callId: "call_declared_echo",
                  namespace: "mcp__declared_http",
                  name: "declared_echo",
                  args: JSON.stringify({ message: "hello-http-mcp" }),
                }),
              );

              return;
            }
            assert.match(
              outputs.get("call_declared_echo") ?? "",
              /echo:hello-http-mcp/u,
            );
            modelEvents.push("completed");
            res.end(responseTextSse("ISO-08 turn verified"));
          } catch (err) {
            if (!res.headersSent) res.writeHead(500).end(String(err));
          }
        });
      },
    );

    let closeMcp: (() => Promise<void>) | undefined;
    let codexProbe:
      Awaited<ReturnType<typeof startOwnedDarwinSessionProbe>> | undefined;

    try {
      await Promise.all([
        mkdir(homeRoot, { mode: 0o700 }),
        mkdir(mcpSocketRoot, { mode: 0o700 }),
      ]);
      for (const srv of [webServer, httpMcpServer, modelServer]) {
        srv.listen(0, "127.0.0.1");
        await once(srv, "listening");
      }
      const webAddr = webServer.address();
      const httpMcpAddr = httpMcpServer.address();
      const modelAddr = modelServer.address();

      assert.ok(webAddr && typeof webAddr !== "string");
      assert.ok(httpMcpAddr && typeof httpMcpAddr !== "string");
      assert.ok(modelAddr && typeof modelAddr !== "string");

      const webOrigin = `https://127.0.0.1:${webAddr.port}`;
      const httpMcpOrigin = `https://${httpMcpHost}:${httpMcpAddr.port}`;
      const httpMcpUrl = `${httpMcpOrigin}/mcp`;
      const modelBaseUrl = `https://${modelHost}:${modelAddr.port}/v1`;

      const [worktree, homeParent, privateRoot] = await Promise.all([
        createDarwinOfflineWorktree(root),
        assertCanonicalDirectoryNoFollow(homeRoot),
        assertCanonicalDirectoryNoFollow(mcpSocketRoot),
      ]);
      const workspace = await assertCanonicalDirectoryNoFollow(
        worktree.checkout,
      );

      const gatePath = join(root, "maister-seatbelt-exec");
      const verifierPath = join(root, "maister-darwin-egress-peer");
      const shimPath = join(root, "facade-shim.cjs");
      const facadeEntryPath = join(root, "facade-entry.mjs");
      const facadeProfilePath = join(root, "facade.sb");
      const descendantPath = join(root, "descendant-mcp.mjs");
      const codexWork = join(root, "codex-runtime");
      const codexHome = join(codexWork, "home");
      const codexTmpRoot = join(codexWork, "tmp");
      const codexTmp = join(codexTmpRoot, "runtime");
      const descendantWitnessPath = join(codexTmp, "descendant-witness.json");
      const bootstrapPath = join(root, "codex-bootstrap.mjs");
      const adapterFile = join(root, "codex-acp.mjs");
      const binary = join(root, "codex");
      const { adapter, binary: installedCodex } = await pinnedCodex();

      const facadeProfile = [
        "(version 1)",
        "(allow default)",
        "(deny network*)",
        `(allow network-outbound (remote tcp "localhost:${webAddr.port}"))`,
      ].join("\n");

      await Promise.all([
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          source("../../native/maister-seatbelt-exec.c"),
          "-o",
          gatePath,
        ]),
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          "-Wno-unused-function",
          "-lbsm",
          source("../../native/maister-darwin-egress-peer.c"),
          "-o",
          verifierPath,
        ]),
        copyFile(source("../../src/protected-mcp-stdio.cjs"), shimPath),
        copyFile(adapter, adapterFile, constants.COPYFILE_FICLONE),
        copyFile(installedCodex, binary, constants.COPYFILE_FICLONE),
        writePairedFacadeEntry(facadeEntryPath, webCert),
        writeFile(facadeProfilePath, facadeProfile, { mode: 0o600 }),
        writeFile(descendantPath, descendantMcpScript, { mode: 0o600 }),
        writeFile(
          bootstrapPath,
          `const [nodePath, adapterPath, envJson] = process.argv.slice(2);\nprocess.execve(nodePath, [nodePath, adapterPath], JSON.parse(envJson));\n`,
          { mode: 0o600 },
        ),
      ]);

      const [gate, node, verifier, shim, facadeEntry] = await Promise.all([
        captureDarwinExecutableIdentity(gatePath),
        captureDarwinExecutableIdentity(installedNode),
        captureDarwinExecutableIdentity(verifierPath),
        captureDarwinMcpShim(shimPath),
        captureDarwinMcpShim(facadeEntryPath),
      ]);

      const commandId = randomUUID();
      const runId = randomUUID();
      const assignmentId = randomUUID();
      const handle = `ws_${randomUUID().replaceAll("-", "")}`;
      const hostSessionId = randomUUID();

      assert.equal(
        state.applyProjectBinding(
          readProjectBindingUpdate({
            kind: "install",
            projectId: "fixture",
            repositoryId: "fixture",
            revision: "1",
            sourceRevision: "0",
            ref: "refs/heads/main",
            locator: "https://repository.example.invalid/fixture.git",
            digest: "b".repeat(64),
          }),
        ),
        "applied",
      );
      const preparedProjectBinding = state.getActiveProjectBinding("fixture");

      assert.ok(preparedProjectBinding);
      state.setFence(runId, assignmentId, 1);
      state.insertWorkspace({
        id: handle,
        runId,
        projectSlug: "fixture",
        kind: "git_worktree",
        path: worktree.checkout,
        realPath: workspace.realPath,
        fileRoots: { workspace },
        repoPath: worktree.repo,
        runDir: root,
        adoptedAt: new Date().toISOString(),
        releasedAt: null,
        contextMounts: null,
      });
      await seedMaterializedEmptyInputs(
        root,
        state,
        handle,
        "fixture",
        runId,
        "ownWorktree",
      );
      state.putReceipt({
        commandId: randomUUID(),
        runId,
        assignmentId,
        epoch: 1,
        kind: "workspace.prepare",
        requestDigest: "d".repeat(64),
        hostSessionId: null,
        hostKey: state.hostKey,
        eventId: null,
        phase: "completed",
        httpStatus: 200,
        body: {
          projectBindingDigest: workspaceProjectBindingDigest(
            "fixture",
            preparedProjectBinding,
          ),
          result: {
            workspace: { handle, mode: "ownWorktree", generation: 1 },
            inputDigest: "a".repeat(64),
          },
        },
        receivedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      });

      const policyResolution = resolveIsolationPolicy({
        platform: {
          required: true,
          workspace: "worktree",
          network: "allowlist",
          mcpIds: ["maister"],
          serviceIds: ["codex-probe", "http-mcp"],
        },
        restrictions: [
          {
            layer: "project",
            restriction: {
              network: "allowlist",
              mcpIds: ["maister"],
              serviceIds: ["codex-probe", "http-mcp"],
            },
          },
        ],
        assignedGrants: {
          mcpIds: ["maister"],
          serviceIds: ["codex-probe", "http-mcp"],
        },
        demand: {
          required: true,
          workspace: "worktree",
          network: "allowlist",
          requiredGrants: {
            mcpIds: ["maister"],
            serviceIds: ["codex-probe", "http-mcp"],
          },
        },
      });

      assert.ok(policyResolution.allowed);

      const capability = {
        version: 1 as const,
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
        build: "test-build",
        os: "darwin" as const,
        osVersion: "25.6.0",
        arch: process.arch as "arm64" | "x64",
        driver: "darwin_seatbelt" as const,
        driverVersion: "1",
        profiles: [
          {
            workloadClass: "acp_session" as const,
            workspace: "worktree" as const,
            network: "allowlist" as const,
            hardLimits: [] as const,
          },
        ],
      };
      const capabilityDigest = isolationCapabilityDigest(capability);
      const intent = parseIsolationIntent({
        version: 1,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          assignmentEpoch: 1,
          slot: "default",
        },
        target: {
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          workspace: { id: handle, generation: 1 },
          capabilityDigest,
        },
        policy: policyResolution.policy,
        policyDigest: policyResolution.policyDigest,
        authorityDigest: "b".repeat(64),
        expiresAt: new Date(Date.now() + 45_000).toISOString(),
      });

      const reservation: IsolationReservation = {
        executionId: randomUUID(),
        owner: {
          kind: "acp_session",
          commandId,
          slot: "default",
          runId,
          assignmentId,
          epoch: 1,
        },
        driver: "darwin_seatbelt",
        capabilityDigest,
        policyDigest: intent.policyDigest,
        authorityDigest: intent.authorityDigest,
        requestDigest: "c".repeat(64),
        workspace: { handle, generation: 1 },
        physical: {
          key: workspaceIsolationKey(workspace.realPath),
          generation: 1,
        },
        nextRetryAt: intent.expiresAt,
      };
      const mcpFacade = protectedMcpFacadeReservation({
        parentExecutionId: reservation.executionId,
        authorityDigest: reservation.authorityDigest,
        hostSessionId,
        expiresAt: intent.expiresAt,
      });

      const accepted = {
        commandId,
        runId,
        assignmentId,
        epoch: 1,
        kind: "session.create" as const,
        requestDigest: reservation.requestDigest,
        hostSessionId: null,
        hostKey: state.hostKey,
        eventId: null,
        phase: "accepted" as const,
        httpStatus: 202,
        body: {},
        receivedAt: new Date().toISOString(),
        completedAt: null,
      };

      state.putReceipt(
        accepted,
        { kind: "producer", outputBindingCount: 0 },
        reservation,
        mcpFacade,
      );

      const facadeDescriptor = {
        name: "maister",
        platformOrigin: "maister_facade" as const,
        transport: "stdio" as const,
        env: {
          MAISTER_API_BASE_URL: webOrigin,
          MAISTER_PROJECT_TOKEN: secret,
          MAISTER_MCP_TOOLSET: "project-run",
        },
      };
      const declaredHttpDescriptor = {
        name: "declared_http",
        transport: "http" as const,
        url: httpMcpUrl,
      };
      const request = {
        executionWorkspaceId: handle,
        sessionName: "default",
        stepId: "agent",
        agentKind: "code_delivery" as const,
        executor: { agent: "codex" as const, model: "gpt-5.4" },
        runner: {
          version: 1 as const,
          runnerId: "codex-default",
          adapter: "codex" as const,
          capabilityAgent: "codex" as const,
          model: "gpt-5.4",
          provider: { kind: "openai" as const },
          permissionPolicy: "default" as const,
        },
        mcpServers: [facadeDescriptor, declaredHttpDescriptor],
      };

      const catalogue = {
        services: [
          {
            id: "codex-probe",
            authority: `${modelHost}:${modelAddr.port}`,
            address: "127.0.0.1" as const,
          },
          {
            id: "http-mcp",
            authority: `${httpMcpHost}:${httpMcpAddr.port}`,
            address: "127.0.0.1" as const,
          },
        ],
        destinations: [],
        protectedEndpoints: [{ address: "127.0.0.1", port: webAddr.port }],
        protectedAuthorities: [],
        reservedLocalPorts: [1],
      } as const;

      let activeEgressPort = 0;
      let activeEgressRefusals: () => number = () => 0;

      const egressDriver: OfflineEgressDriver = {
        serviceIds: ["codex-probe", "http-mcp"],
        destinationIds: [],
        allowedHttpMcpOrigins: [httpMcpOrigin],
        async open({ owner, intent: openIntent, signal }) {
          const egress = await openDarwinOwnedEgress({
            owner: {
              executionId: owner.reservation.executionId,
              intent: openIntent,
            },
            ownerSignal: signal,
            reservation: owner.reservation,
            verifier,
            catalogue,
            isCurrent: (candidate) =>
              candidate.executionId === owner.reservation.executionId &&
              !signal.aborted,
            async resolve() {
              throw new Error("Local services must not use DNS");
            },
          });

          activeEgressPort = egress.port;
          activeEgressRefusals = () => egress.refusals();

          return egress;
        },
      };

      const driver: OfflineIsolationDriver = {
        homeParent,
        mcp: {
          webOrigin,
          privateRoot,
          shim,
          node,
          verifier,
          installedFacade: { command: node.path, entry: facadeEntry.path },
          startFacade: (owner) =>
            createNativeDeveloperFacadeStarter({
              parent: owner,
              gate,
              node,
              entry: facadeEntry,
              verifier,
              fixtureRoot: root,
              profilePath: facadeProfilePath,
              profileSha256: createHash("sha256")
                .update(facadeProfile)
                .digest("hex"),
            }),
        },
        egress: egressDriver,
        assertRunnerReady() {},
        async start({ owner, signal, mcp, egress }) {
          assert.ok(mcp && egress);
          const sqliteHome = join(codexHome, "state");
          const configPath = join(codexHome, "config.toml");

          await mkdir(codexWork, { mode: 0o700 });
          await Promise.all([
            mkdir(codexHome, { mode: 0o700 }),
            mkdir(codexTmpRoot, { mode: 0o700 }),
          ]);
          await Promise.all([
            mkdir(sqliteHome, { mode: 0o700 }),
            mkdir(codexTmp, { mode: 0o700 }),
          ]);
          const configText = `check_for_update_on_startup = false
model = "gpt-5.4"
approval_policy = "on-request"
approvals_reviewer = "user"
sandbox_mode = "workspace-write"
model_provider = "offline_fixture"
[model_providers.offline_fixture]
name = "MAIster ISO-08 fixture"
base_url = ${JSON.stringify(modelBaseUrl)}
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
[features]
code_mode = false
code_mode_host = false
plugins = false
apps = false
[analytics]
enabled = false
`;

          await writeFile(configPath, configText, { mode: 0o600, flag: "wx" });
          const baseSeatbelt = await prepareSeatbeltProfile({
            executables: [node.path, binary],
            readFiles: [
              bootstrapPath,
              adapterFile,
              configPath,
              egressTls.caPath,
              shimPath,
              descendantPath,
              ...homebrewGrants.readFiles,
            ],
            readOnlyRoots: [...homebrewGrants.readOnlyRoots],
            writableRoots: [codexHome, workspace.realPath, codexTmpRoot],
          });
          const locks = `(allow file-lock (subpath ${JSON.stringify(codexHome)}))`;
          const fullProfile = [
            baseSeatbelt.source,
            codexRules,
            locks,
            egress.seatbeltRule,
            mcp.seatbeltRule,
          ].join("\n");
          const profilePath = join(root, "codex-iso08.sb");

          await writeFile(profilePath, fullProfile, { mode: 0o600 });

          const codexEnv = {
            HOME: codexHome,
            CODEX_HOME: codexHome,
            CODEX_SQLITE_HOME: sqliteHome,
            TMPDIR: codexTmp,
            SQLITE_TMPDIR: codexTmp,
            PATH: "/usr/bin:/bin",
            LC_ALL: "C",
            TZ: "UTC",
            CODEX_PATH: binary,
            MODEL_PROVIDER: "offline_fixture",
            HTTPS_PROXY: `http://127.0.0.1:${activeEgressPort}`,
            NO_PROXY: "",
            CODEX_CA_CERTIFICATE: egressTls.caPath,
          };

          codexProbe = await startOwnedDarwinSessionProbe({
            gatePath,
            gateIdentity: gate,
            gatePeerVerifier: verifier,
            fixtureRoot: root,
            workingDirectory: workspace.realPath,
            profilePath,
            profileSha256: createHash("sha256")
              .update(fullProfile)
              .digest("hex"),
            executable: node.path,
            executableIdentity: node,
            args: [
              bootstrapPath,
              node.path,
              adapterFile,
              JSON.stringify(codexEnv),
            ],
            owner,
            signal,
            mode: { kind: "developer" },
            timeoutMs: 15_000,
            scopeServices: [egress.service, mcp.service],
          });

          return codexProbe;
        },
      };

      // (c.i) Declared HTTP MCP route is refused when offline or unapproved
      assert.throws(
        () =>
          assertOfflineReady(
            { ...driver, egress: undefined },
            request,
            intent,
            webOrigin,
          ),
        (err: unknown) =>
          err instanceof Error &&
          "code" in err &&
          err.code === "PRECONDITION" &&
          "details" in err &&
          (err.details as { reason?: string })?.reason ===
            "isolation_unavailable",
      );
      assert.throws(
        () =>
          assertOfflineReady(
            {
              ...driver,
              egress: {
                ...egressDriver,
                allowedHttpMcpOrigins: ["https://other.maister.invalid:9443"],
              },
            },
            request,
            intent,
            webOrigin,
          ),
        (err: unknown) =>
          err instanceof Error &&
          "code" in err &&
          err.code === "PRECONDITION" &&
          "details" in err &&
          (err.details as { reason?: string })?.reason ===
            "isolation_unavailable",
      );

      // P0 HTTP MCP boundary hardening: headers, env, userinfo credentials, and #fragment are refused
      const approvedHost = new URL(httpMcpOrigin).host;
      const badHttpServers: readonly McpServerInput[] = [
        {
          name: "declared_http",
          transport: "http",
          url: httpMcpUrl,
          headers: { Authorization: "Bearer secret" },
        },
        {
          name: "declared_http",
          transport: "http",
          url: httpMcpUrl,
          headers: { "X-Api-Key": "env:HOST_SECRET" },
        },
        {
          name: "declared_http",
          transport: "http",
          url: httpMcpUrl,
          env: { FOO: "bar" },
        },
        {
          name: "declared_http",
          transport: "http",
          url: `https://user:pass@${approvedHost}/mcp`,
        },
        {
          name: "declared_http",
          transport: "http",
          url: `${httpMcpUrl}#fragment`,
        },
      ];

      for (const badHttpServer of badHttpServers) {
        assert.throws(
          () =>
            assertOfflineReady(
              driver,
              {
                ...request,
                mcpServers: [facadeDescriptor, badHttpServer],
              },
              intent,
              webOrigin,
            ),
          (err: unknown) =>
            err instanceof Error &&
            "code" in err &&
            err.code === "PRECONDITION" &&
            "details" in err &&
            (err.details as { reason?: string })?.reason ===
              "isolation_unavailable",
        );
      }

      // (c.ii) Approved network: "allowlist" + serviceIds passes assertOfflineReady & offlineSessionOptions
      assertOfflineReady(driver, request, intent, webOrigin);

      const signal = AbortSignal.timeout(45_000);
      const objects = new RuntimeObjectRegistry(state, join(root, "objects"));
      const options = await offlineSessionOptions({
        state,
        runtimeRoot: root,
        objects,
        driver,
        request,
        admission: {
          intent,
          reservation,
          mcpFacade,
          hostSessionId,
          signal,
          assertCurrent() {},
          isCapabilityCurrent: () => true,
        },
        connectorOrigin: webOrigin,
      });

      closeMcp = options.closeMcp;
      const unprivileged1: Omit<typeof request, "mcpServers"> & {
        mcpServers?: (typeof request)["mcpServers"];
      } = { ...request };

      delete unprivileged1.mcpServers;
      const home1 =
        options.protectedLaunch.home.kind === "fresh"
          ? await prepareProtectedCodexEnvironment(
              options.protectedLaunch.home.owner,
              options.protectedLaunch.approvedAdapterEnvironment,
            )
          : options.protectedLaunch.home.prepared;
      const sessionLaunch1 = {
        request: unprivileged1,
        childEnv: protectedCodexChildEnvironment(
          home1,
          options.protectedLaunch.companions,
        ),
        home: home1,
        scopedMcp: true as const,
      };

      await options.verifyProtectedLaunch(sessionLaunch1);
      await options.startProtected(sessionLaunch1);
      assert.ok(codexProbe);

      let codexStderr = "";

      codexProbe.stderr.setEncoding("utf8");
      codexProbe.stderr.on("data", (chunk: string) => {
        if (codexStderr.length < 16_384) codexStderr += chunk;
      });
      codexProbe.stderr.on("error", () => {});

      const acpServers = options.mcpServersForAcp();

      assert.equal(acpServers.length, 2);
      assert.equal(acpServers[0]?.name, "maister");
      assert.equal(acpServers[1]?.name, "declared_http");
      assert.equal(acpServers[1]?.transport, "http");
      assert.equal(acpServers[1]?.url, httpMcpUrl);

      const logPath = join(root, "codex-acp.log");
      const updates: string[] = [];
      const record: SessionRecord = {
        sessionId: hostSessionId,
        adapter: "codex",
        runId,
        projectSlug: "fixture",
        stepId: "agent",
        sessionName: "default",
        status: "live",
        pid: codexProbe.registration.workerPid,
        startedAt: accepted.receivedAt,
        logPath,
        worktreePath: workspace.realPath,
        executionWorkspaceId: handle,
        assignmentId,
        assignmentEpoch: 1,
        createdByCommandId: commandId,
        monotonicId: 0,
      };
      const connection = connectAcpClient(
        acp.ndJsonStream(
          Writable.toWeb(codexProbe.io),
          Readable.toWeb(codexProbe.io) as ReadableStream<Uint8Array>,
        ),
        {
          async requestPermission(params) {
            const allow =
              params.options.find((opt) => opt.kind === "allow_once") ??
              params.options.find((opt) => opt.kind === "allow_always") ??
              params.options[0];

            assert.ok(allow);

            return {
              outcome: { outcome: "selected", optionId: allow.optionId },
            };
          },
          async sessionUpdate({ update }) {
            if (
              update.sessionUpdate === "agent_message_chunk" &&
              update.content.type === "text"
            )
              updates.push(update.content.text);
          },
        },
      );

      let descendantWitnessPid = 0;

      try {
        const initialized = await connection.initialize({
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: clientCapabilitiesForAdapter("codex"),
        });

        assert.equal(initialized.agentInfo?.version, "2.9.0");

        const applied = {
          version: 1,
          executionId: reservation.executionId,
          hostSessionId,
          driver: "darwin_seatbelt",
          class: "isolated",
          appliedAt: new Date().toISOString(),
          authorityDigest: intent.authorityDigest,
          policyDigest: intent.policyDigest,
          owner: intent.owner,
          target: intent.target,
        } as const;

        state.putReceiptWithRuntimeEvent(
          {
            ...accepted,
            phase: "completed",
            httpStatus: 201,
            completedAt: applied.appliedAt,
            body: {
              sessionId: hostSessionId,
              acpSessionId: "codex-pending",
              steeringSupported: false,
              isolationApplied: applied,
            },
          },
          {
            draft: {
              runId,
              assignmentId,
              assignmentEpoch: 1,
              hostSessionId,
              occurredAt: applied.appliedAt,
              eventType: "session.created",
              payload: {
                createdByCommandId: commandId,
                adapter: "codex",
                sessionName: "default",
                acpSessionId: "codex-pending",
                steeringSupported: false,
                isolationApplied: applied,
              },
            },
          },
          undefined,
          {
            executionId: reservation.executionId,
            capabilityDigest: reservation.capabilityDigest,
            policyDigest: reservation.policyDigest,
            requestDigest: reservation.requestDigest,
            appliedDigest: workspaceEvidenceDigest(applied),
          },
        );

        const stdioAcpServers: acp.McpServer[] = [
          {
            name: acpServers[0]!.name,
            command: acpServers[0]!.command!,
            args: acpServers[0]!.args!,
            env: [],
          },
          {
            name: "descendant",
            command: node.path,
            args: [
              descendantPath,
              String(webAddr.port),
              String(httpMcpAddr.port),
              String(activeEgressPort),
              `web.maister.invalid:${webAddr.port}`,
              descendantWitnessPath,
            ],
            env: [],
          },
          {
            type: "http",
            name: acpServers[1]!.name,
            url: acpServers[1]!.url!,
            headers: [],
          },
        ];

        const { sessionId } = await connection.newSession({
          cwd: workspace.realPath,
          mcpServers: stdioAcpServers,
        });

        await connection.setSessionConfigOption({
          sessionId,
          configId: "mode",
          value: "workspace-write",
        });
        assert.ok(sessionId.length > 0);

        // Verify stdio descendant spawned by codex-acp inherited the Seatbelt network boundary.
        const descendantWitness = await waitForWitness(
          descendantWitnessPath,
          AbortSignal.timeout(5_000),
        );

        assert.notEqual(
          descendantWitness.pid,
          codexProbe.registration.workerPid,
        );
        descendantWitnessPid = descendantWitness.pid;
        assert.ok(activeEgressRefusals() >= 1);

        const promptResult = await connection.prompt({
          sessionId,
          prompt: [
            { type: "text", text: "List tasks and call declared HTTP echo." },
          ],
        });

        assert.equal(promptResult.stopReason, "end_turn");
        assert.deepEqual(modelEvents, [
          "call_task_list",
          "call_declared_echo",
          "completed",
        ]);
        assert.ok(
          updates.join("").includes("ISO-08 turn verified"),
          updates.join(""),
        );
      } catch (err) {
        await new Promise((resolve) => setTimeout(resolve, 50));
        const detail = [
          err instanceof Error ? err.message : String(err),
          `modelEvents=${JSON.stringify(modelEvents)}`,
          `webCalls=${JSON.stringify(webCalls)}`,
          `httpMcpCalls=${JSON.stringify(httpMcpCalls)}`,
          `codexStderr=${codexStderr || "<empty>"}`,
        ].join(" | ");

        throw new Error(detail, { cause: err });
      }

      // Verify only the separate maister-mcp facade reached Web API, and only permitted calls ran.
      assert.deepEqual(webCalls, [
        {
          method: "GET",
          path: "/api/v1/ext/projects/fixture/tasks",
          authorized: true,
          status: 200,
        },
      ]);
      assert.deepEqual(webTlsErrors, []);
      assert.deepEqual(httpMcpCalls, [
        { tool: "declared_echo", args: { message: "hello-http-mcp" } },
      ]);
      assert.equal(record.sessionId, hostSessionId);
      t.diagnostic(
        "IT-ISO-08 real codex-acp + compiled maister-mcp + stdio descendant + HTTP MCP passed",
      );

      codexProbe.stop();
      codexProbe.io.resume();
      codexProbe.stderr.resume();
      await codexProbe.waitForRetirement();
      await waitForAbsence(descendantWitnessPid, AbortSignal.timeout(3_000));
      await closeMcp();
      closeMcp = undefined;
      await codexProbe.dispose();
      codexProbe = undefined;
      assert.equal(
        state.isolationMcpFacades.get(reservation.executionId)?.retirement_kind,
        "scope_empty",
      );
    } finally {
      codexProbe?.stop();
      await closeMcp?.().catch(() => {});
      await codexProbe?.dispose().catch(() => {});
      state.close();
      await Promise.all(
        [webServer, httpMcpServer, modelServer].map(async (srv) => {
          if (!srv.listening) return;
          const closed = new Promise<void>((resolve) =>
            srv.close(() => resolve()),
          );

          srv.closeAllConnections();
          await closed;
        }),
      );
      if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
        await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "IT-ISO-08 offlineSessionOptions enforces flow-node Ask v2, company specialist bindings, and HTTP MCP boundary",
  { timeout: 30_000 },
  async () => {
    assert.equal(process.platform, "darwin");
    for (const mode of ["flow-node", "company"] as const) {
      const root = await realpath(await mkdtemp(`/tmp/ms-iso08-${mode}.`));
      const homeRoot = join(root, "homes");
      const mcpSocketRoot = join(root, "mcp");
      const state = openHostState({ stateDir: join(root, "db") });
      const secret = "mai_" + "k".repeat(43);
      let web: Awaited<ReturnType<typeof openPairedMcpWeb>> | undefined;
      let closeMcp: (() => Promise<void>) | undefined;
      let workload:
        Awaited<ReturnType<typeof startOwnedDarwinSessionProbe>> | undefined;
      const app = Fastify();

      try {
        await Promise.all([
          mkdir(homeRoot, { mode: 0o700 }),
          mkdir(mcpSocketRoot, { mode: 0o700 }),
        ]);
        const companyId = "company-iso08";
        const runId = randomUUID();
        const assignmentId = randomUUID();
        const commandId = randomUUID();
        const hostSessionId = randomUUID();
        const handle = `ws_${randomUUID().replaceAll("-", "")}`;
        const isCompany = mode === "company";

        const liveWeb = await openPairedMcpWeb(
          root,
          secret,
          isCompany ? { sourceRunId: runId } : "flow-node",
        );

        web = liveWeb;

        const gatePath = join(root, "gate");
        const verifierPath = join(root, "verifier");
        const shimPath = join(root, "shim.cjs");
        const facadeEntryPath = join(root, "facade.mjs");
        const facadeProfilePath = join(root, "facade.sb");
        const workloadEntry = join(root, "workload.mjs");
        const workloadProfilePath = join(root, "workload.sb");
        const facadeProfile = [
          "(version 1)",
          "(allow default)",
          "(deny network*)",
          `(allow network-outbound (remote tcp "localhost:${web.port}"))`,
        ].join("\n");

        await Promise.all([
          execute("/usr/bin/clang", [
            "-Wall",
            "-Wextra",
            "-Werror",
            source("../../native/maister-seatbelt-exec.c"),
            "-o",
            gatePath,
          ]),
          execute("/usr/bin/clang", [
            "-Wall",
            "-Wextra",
            "-Werror",
            "-Wno-unused-function",
            "-lbsm",
            source("../../native/maister-darwin-egress-peer.c"),
            "-o",
            verifierPath,
          ]),
          copyFile(source("../../src/protected-mcp-stdio.cjs"), shimPath),
          copyFile(
            new URL("./darwin-paired-mcp-acp-probe.mjs", import.meta.url),
            workloadEntry,
          ),
          writePairedFacadeEntry(facadeEntryPath, web.cert),
          writeFile(facadeProfilePath, facadeProfile, { mode: 0o600 }),
        ]);

        const [
          gate,
          node,
          verifier,
          shim,
          facadeEntry,
          homeParent,
          privateRoot,
          worktree,
        ] = await Promise.all([
          captureDarwinExecutableIdentity(gatePath),
          captureDarwinExecutableIdentity(process.execPath),
          captureDarwinExecutableIdentity(verifierPath),
          captureDarwinMcpShim(shimPath),
          captureDarwinMcpShim(facadeEntryPath),
          assertCanonicalDirectoryNoFollow(homeRoot),
          assertCanonicalDirectoryNoFollow(mcpSocketRoot),
          isCompany
            ? Promise.resolve(undefined)
            : createDarwinOfflineWorktree(root),
        ]);

        const workspacePath =
          worktree?.checkout ?? (await mkdtemp(join(root, "company.")));
        const workspace = await assertCanonicalDirectoryNoFollow(workspacePath);
        const projectSlug = isCompany ? "_company" : "fixture";

        if (isCompany) {
          registerWorkloadCompanyBindings(
            app,
            state,
            {
              async runCompanyRunnerCheck() {
                throw new Error("Unused");
              },
            },
            pino({ enabled: false }),
          );
          const companyBinding = readCompanyBindingRequest({
            companyId,
            grantRevision: 1,
            bindingDigest: "d".repeat(64),
            action: "install",
          });
          const applied = await app.inject({
            method: "POST",
            url: "/_workload/company-bindings",
            headers: { [EXECUTION_HOST_KEY_HEADER]: state.hostKey },
            payload: companyBinding,
          });

          assert.equal(applied.statusCode, 200);
          assert.equal(applied.json().applied, true);
        } else {
          assert.equal(
            state.applyProjectBinding(
              readProjectBindingUpdate({
                kind: "install",
                projectId: projectSlug,
                repositoryId: projectSlug,
                revision: "1",
                sourceRevision: "0",
                ref: "refs/heads/main",
                locator: "https://repository.example.invalid/fixture.git",
                digest: "b".repeat(64),
              }),
            ),
            "applied",
          );
        }

        state.setFence(runId, assignmentId, 1);
        state.insertWorkspace({
          id: handle,
          runId,
          projectSlug,
          ...(isCompany ? { companyId } : {}),
          kind: isCompany ? "directory" : "git_worktree",
          path: workspacePath,
          realPath: workspace.realPath,
          fileRoots: { workspace },
          repoPath: worktree?.repo ?? null,
          runDir: root,
          adoptedAt: new Date().toISOString(),
          releasedAt: null,
          contextMounts: null,
        });
        await seedMaterializedEmptyInputs(
          root,
          state,
          handle,
          projectSlug,
          runId,
          isCompany ? "emptyDirectory" : "ownWorktree",
        );
        if (!isCompany) {
          const preparedProjectBinding =
            state.getActiveProjectBinding(projectSlug);

          assert.ok(preparedProjectBinding);
          state.putReceipt({
            commandId: randomUUID(),
            runId,
            assignmentId,
            epoch: 1,
            kind: "workspace.prepare",
            requestDigest: "d".repeat(64),
            hostSessionId: null,
            hostKey: state.hostKey,
            eventId: null,
            phase: "completed",
            httpStatus: 200,
            body: {
              projectBindingDigest: workspaceProjectBindingDigest(
                projectSlug,
                preparedProjectBinding,
              ),
              result: {
                workspace: { handle, mode: "ownWorktree", generation: 1 },
                inputDigest: "a".repeat(64),
              },
            },
            receivedAt: new Date().toISOString(),
            completedAt: new Date().toISOString(),
          });
        }

        const resolved = resolveIsolationPolicy({
          platform: {
            required: true,
            workspace: isCompany ? "none" : "worktree",
            network: "none",
            mcpIds: ["maister"],
          },
          restrictions: [],
          assignedGrants: { mcpIds: ["maister"] },
          demand: {
            required: true,
            workspace: isCompany ? "none" : "worktree",
            network: "none",
            requiredGrants: { mcpIds: ["maister"] },
          },
        });

        assert.ok(resolved.allowed);
        const capability = {
          version: 1,
          hostKey: state.hostKey,
          storeId: state.storeId,
          bootId: state.bootId,
          build: "test-build",
          os: "darwin",
          osVersion: "25.6.0",
          arch: process.arch as "arm64" | "x64",
          driver: "darwin_seatbelt",
          driverVersion: "1",
          profiles: [
            {
              workloadClass: "acp_session",
              workspace: isCompany ? "none" : "worktree",
              network: "none",
              hardLimits: [],
            },
          ],
        } as const;
        const capabilityDigest = isolationCapabilityDigest(capability!);
        const intent = parseIsolationIntent({
          version: 1,
          owner: {
            kind: "acp_session",
            commandId,
            runId,
            assignmentId,
            assignmentEpoch: 1,
            slot: "default",
          },
          target: {
            hostKey: state.hostKey,
            storeId: state.storeId,
            bootId: state.bootId,
            workspace: { id: handle, generation: 1 },
            capabilityDigest,
          },
          policy: resolved.policy,
          policyDigest: resolved.policyDigest,
          authorityDigest: "b".repeat(64),
          expiresAt: new Date(Date.now() + 25_000).toISOString(),
        });
        const reservation: IsolationReservation = {
          executionId: randomUUID(),
          owner: {
            kind: "acp_session",
            commandId,
            slot: "default",
            runId,
            assignmentId,
            epoch: 1,
          },
          driver: "darwin_seatbelt",
          capabilityDigest,
          policyDigest: intent.policyDigest,
          authorityDigest: intent.authorityDigest,
          requestDigest: "c".repeat(64),
          workspace: { handle, generation: 1 },
          physical: {
            key: workspaceIsolationKey(workspace.realPath),
            generation: 1,
          },
          nextRetryAt: intent.expiresAt,
        };
        const mcpFacade = protectedMcpFacadeReservation({
          parentExecutionId: reservation.executionId,
          authorityDigest: reservation.authorityDigest,
          hostSessionId,
          expiresAt: intent.expiresAt,
        });
        const accepted = {
          commandId,
          runId,
          assignmentId,
          epoch: 1,
          kind: "session.create" as const,
          requestDigest: reservation.requestDigest,
          hostSessionId: null,
          hostKey: state.hostKey,
          eventId: null,
          phase: "accepted" as const,
          httpStatus: 202,
          body: {},
          receivedAt: new Date().toISOString(),
          completedAt: null,
        };

        state.putReceipt(
          accepted,
          { kind: "producer", outputBindingCount: 0 },
          reservation,
          mcpFacade,
        );

        const facade = {
          name: "maister",
          platformOrigin: "maister_facade" as const,
          transport: "stdio" as const,
          env: {
            MAISTER_API_BASE_URL: web.origin,
            MAISTER_PROJECT_TOKEN: secret,
            MAISTER_MCP_TOOLSET: mode,
            ...(isCompany
              ? { MAISTER_NATIVE_MEDIA_ASK_OWNER: "specialist" }
              : {
                  MAISTER_ASK_HUMAN_ORIGIN: "flow-node",
                  MAISTER_SCOPED_ASK_VERSION: "2",
                }),
          },
        };
        const request = {
          executionWorkspaceId: handle,
          sessionName: "default",
          stepId: isCompany ? "agent" : "author",
          ...(isCompany
            ? { agentKind: "operational" as const, readOnlySession: true }
            : {
                agentKind: "code_delivery" as const,
                nodeAttemptId: "attempt-1",
                readOnlySession: false,
              }),
          executor: { agent: "codex" as const, model: "fixture" },
          runner: {
            version: 1 as const,
            runnerId: "codex-default",
            adapter: "codex" as const,
            capabilityAgent: "codex" as const,
            model: "fixture",
            provider: { kind: "openai" as const },
            permissionPolicy: "default" as const,
          },
          mcpServers: [facade],
        };

        const driver: OfflineIsolationDriver = {
          homeParent,
          mcp: {
            webOrigin: web.origin,
            privateRoot,
            shim,
            node,
            verifier,
            installedFacade: { command: node.path, entry: facadeEntry.path },
            startFacade: (owner) =>
              createNativeDeveloperFacadeStarter({
                parent: owner,
                gate,
                node,
                entry: facadeEntry,
                verifier,
                fixtureRoot: root,
                profilePath: facadeProfilePath,
                profileSha256: createHash("sha256")
                  .update(facadeProfile)
                  .digest("hex"),
              }),
          },
          assertRunnerReady() {},
          async start({ owner, signal, mcp }) {
            assert.ok(mcp);
            const workloadProfile = [
              "(version 1)",
              "(allow default)",
              "(deny network*)",
              "(deny file-write*)",
              ...(isCompany
                ? []
                : [
                    `(allow file-write* (subpath ${JSON.stringify(workspace.realPath)}))`,
                  ]),
              mcp.seatbeltRule,
            ].join("\n");

            await writeFile(workloadProfilePath, workloadProfile, {
              mode: 0o600,
            });
            const controlPath = join(
              root,
              `owned.${owner.reservation.executionId}`,
              "ctrl",
            );
            const facadeControlPath = join(
              root,
              `owned.${mcpFacade.executionId}`,
              "ctrl",
            );

            workload = await startOwnedDarwinSessionProbe({
              gatePath,
              gateIdentity: gate,
              gatePeerVerifier: verifier,
              fixtureRoot: root,
              workingDirectory: workspace.realPath,
              profilePath: workloadProfilePath,
              profileSha256: createHash("sha256")
                .update(workloadProfile)
                .digest("hex"),
              executable: node.path,
              executableIdentity: node,
              args: [
                workloadEntry,
                String(liveWeb.port),
                join(root, "unapproved-edit.txt"),
                controlPath,
                facadeControlPath,
                ...(isCompany ? [pairedSpecialistAssignmentId] : []),
              ],
              owner,
              signal,
              mode: { kind: "developer" },
              timeoutMs: 15_000,
              scopeServices: [mcp.service],
            });

            return workload;
          },
        };

        // Flow node trying to pass project-run must be refused.
        if (!isCompany) {
          assert.throws(
            () =>
              assertOfflineReady(
                driver,
                {
                  ...request,
                  mcpServers: [
                    {
                      ...facade,
                      env: {
                        MAISTER_API_BASE_URL: liveWeb.origin,
                        MAISTER_PROJECT_TOKEN: secret,
                        MAISTER_MCP_TOOLSET: "project-run",
                      },
                    },
                  ],
                },
                intent,
                liveWeb.origin,
              ),
            (err: unknown) =>
              err instanceof Error &&
              "code" in err &&
              err.code === "PRECONDITION" &&
              "details" in err &&
              (err.details as { reason?: string })?.reason ===
                "isolation_unavailable",
          );
        }

        // Declared HTTP MCP under network: "none" must be refused.
        assert.throws(
          () =>
            assertOfflineReady(
              driver,
              {
                ...request,
                mcpServers: [
                  facade,
                  {
                    name: "declared_http",
                    transport: "http",
                    url: "https://http-mcp.maister.invalid/mcp",
                  },
                ],
              },
              intent,
              liveWeb.origin,
            ),
          (err: unknown) =>
            err instanceof Error &&
            "code" in err &&
            err.code === "PRECONDITION" &&
            "details" in err &&
            (err.details as { reason?: string })?.reason ===
              "isolation_unavailable",
        );

        assertOfflineReady(driver, request, intent, liveWeb.origin);
        const signal = AbortSignal.timeout(20_000);
        const objects = new RuntimeObjectRegistry(state, join(root, "objects"));
        const options = await offlineSessionOptions({
          state,
          runtimeRoot: root,
          objects,
          driver,
          request,
          admission: {
            intent,
            reservation,
            mcpFacade,
            hostSessionId,
            signal,
            assertCurrent() {},
            isCapabilityCurrent: () => true,
          },
          connectorOrigin: liveWeb.origin,
        });

        closeMcp = options.closeMcp;
        const unprivileged2: Omit<typeof request, "mcpServers"> & {
          mcpServers?: (typeof request)["mcpServers"];
        } = { ...request };

        delete unprivileged2.mcpServers;
        const home2 =
          options.protectedLaunch.home.kind === "fresh"
            ? await prepareProtectedCodexEnvironment(
                options.protectedLaunch.home.owner,
                options.protectedLaunch.approvedAdapterEnvironment,
              )
            : options.protectedLaunch.home.prepared;
        const sessionLaunch2 = {
          request: unprivileged2,
          childEnv: protectedCodexChildEnvironment(
            home2,
            options.protectedLaunch.companions,
          ),
          home: home2,
          scopedMcp: true as const,
        };

        await options.verifyProtectedLaunch(sessionLaunch2);
        await options.startProtected(sessionLaunch2);
        assert.ok(workload);
        workload.stderr.resume();

        const logPath = join(root, "acp.log");
        const acpConn = await createAcpConnection({
          stdin: workload.io,
          sessionId: hostSessionId,
          worktreePath: workspace.realPath,
          record: {
            sessionId: hostSessionId,
            adapter: "codex",
            runId,
            projectSlug,
            stepId: request.stepId,
            sessionName: "default",
            status: "live",
            pid: workload.registration.workerPid,
            startedAt: accepted.receivedAt,
            logPath,
            worktreePath: workspace.realPath,
            executionWorkspaceId: handle,
            assignmentId,
            assignmentEpoch: 1,
            createdByCommandId: commandId,
            monotonicId: 0,
          },
          emitter: new EventEmitter(),
          logger: pino({ enabled: false }),
          adapter: "codex",
          mcpServers: options.mcpServersForAcp(),
          stdoutSource: captureAcpFrames({
            source: workload.io,
            directory: root,
            log: createWriteStream(logPath),
            onLine() {},
            onFailure: () => workload?.stop(),
            onDrained() {},
          }),
        });

        const applied = {
          version: 1,
          executionId: reservation.executionId,
          hostSessionId,
          driver: "darwin_seatbelt",
          class: "isolated",
          appliedAt: new Date().toISOString(),
          authorityDigest: intent.authorityDigest,
          policyDigest: intent.policyDigest,
          owner: intent.owner,
          target: intent.target,
        } as const;

        state.putReceiptWithRuntimeEvent(
          {
            ...accepted,
            phase: "completed",
            httpStatus: 201,
            completedAt: applied.appliedAt,
            body: {
              sessionId: hostSessionId,
              acpSessionId: acpConn.acpSessionId,
              steeringSupported: false,
              isolationApplied: applied,
            },
          },
          {
            draft: {
              runId,
              assignmentId,
              assignmentEpoch: 1,
              hostSessionId,
              occurredAt: applied.appliedAt,
              eventType: "session.created",
              payload: {
                createdByCommandId: commandId,
                adapter: "codex",
                sessionName: "default",
                acpSessionId: acpConn.acpSessionId,
                steeringSupported: false,
                isolationApplied: applied,
              },
            },
          },
          undefined,
          {
            executionId: reservation.executionId,
            capabilityDigest: reservation.capabilityDigest,
            policyDigest: reservation.policyDigest,
            requestDigest: reservation.requestDigest,
            appliedDigest: workspaceEvidenceDigest(applied),
          },
        );

        const reply = await acpConn.connection.prompt({
          sessionId: acpConn.acpSessionId,
          prompt: [{ type: "text", text: "Execute scoped Ask tool" }],
        });

        assert.equal(reply.stopReason, "end_turn");
        assert.equal(web.calls.length, 1);
        assert.equal(web.calls[0]?.authorized, true);
        if (isCompany) {
          assert.equal(
            web.calls[0]?.path,
            `/api/v1/ext/specialist-assignments/${pairedSpecialistAssignmentId}/questions`,
          );
        } else {
          assert.equal(web.calls[0]?.path, "/api/v1/ext/flow-node/human-asks");
          const humanAnswer = {
            requestId: pairedAskId,
            answers: { approve: true },
          };
          const resumed = await acpConn.connection.prompt({
            sessionId: acpConn.acpSessionId,
            prompt: [{ type: "text", text: JSON.stringify(humanAnswer) }],
          });

          assert.equal(resumed.stopReason, "end_turn");
        }

        workload.stop();
        await workload.waitForRetirement();
        await closeMcp();
        closeMcp = undefined;
        await workload.dispose();
        workload = undefined;
        assert.equal(
          state.isolationMcpFacades.get(reservation.executionId)
            ?.retirement_kind,
          "scope_empty",
        );
      } finally {
        await closeMcp?.().catch(() => {});
        if (workload) {
          workload.stop();
          await workload.dispose().catch(() => {});
        }
        await app.close().catch(() => {});
        state.close();
        await web?.close().catch(() => {});
        if (!(await readdir(root)).some((name) => name.startsWith("owned.")))
          await rm(root, { recursive: true, force: true });
      }
    }
  },
);
