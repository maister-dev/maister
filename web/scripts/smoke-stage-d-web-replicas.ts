import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm } from "node:fs/promises";
import { createServer as httpServer, request as upstreamRequest } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { promisify } from "node:util";
import { chromium, expect, type Browser } from "@playwright/test";

import { seedAdmin, WORKER_ADMIN } from "../test-support/durable-workers-seed";
import { startMainAndBrainPostgresTestDb } from "../test-support/pg-container";

const exec = promisify(execFile);
const hostname = "maister-stage-d.example.test";
const origin = `https://${hostname}`;
const hostKey = `eh_${randomUUID().replaceAll("-", "")}`;
const bootId = randomUUID();
const storeId = randomUUID();
const version = "stage-d-replica-fixture";

async function listen(server: Server, address: string | 0): Promise<void> {
  if (address === 0) server.listen(0, "127.0.0.1");
  else server.listen(address);
  await once(server, "listening");
}

function portOf(server: Server): number {
  const address = server.address();
  assert(address && typeof address !== "string");
  return address.port;
}

async function freePort(): Promise<number> {
  const socket = httpServer();
  await listen(socket, 0);
  const port = portOf(socket);
  await new Promise<void>((resolve, reject) => socket.close((error) => error ? reject(error) : resolve()));
  return port;
}

async function stop(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  child.kill("SIGTERM");
  const forced = setTimeout(() => child.kill("SIGKILL"), 25_000);
  try {
    await exited;
  } finally {
    clearTimeout(forced);
  }
}

function launch(args: readonly string[], env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const child = spawn(process.execPath, args, { env, stdio: "pipe" });
  child.stderr.pipe(process.stderr, { end: false });
  return child;
}

async function startWeb(port: number, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const child = launch(["--import", "tsx", "server.ts"], { ...env, PORT: String(port) });
  const ready = Promise.withResolvers<void>();
  child.stdout.on("data", (chunk: Buffer) => {
    if (chunk.toString().includes("web-listening")) ready.resolve();
  });
  child.once("exit", (code) => ready.reject(new Error(`Production Web exited before becoming ready (${code})`)));
  const timer = setTimeout(() => ready.reject(new Error("Production Web did not become ready")), 120_000);
  try {
    await ready.promise;
    return child;
  } catch (error) {
    await stop(child);
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

const root = await mkdtemp(join(tmpdir(), "maister-stage-d-replicas-"));
const database = await startMainAndBrainPostgresTestDb({ databaseName: "stage_d_replicas" });
const servers: Server[] = [];
const children: ChildProcess[] = [];
const sockets = new Set<Duplex>();
let browser: Browser | undefined;
try {
  await seedAdmin(database.db);
  const cert = join(root, "certificate.pem");
  const key = join(root, "key.pem");
  await exec("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", `/CN=${hostname}`, "-addext", `subjectAltName=DNS:${hostname}`,
    "-keyout", key, "-out", cert,
  ]);
  const [firstPort, secondPort, unusedDirectPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const webEnvironment: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: "production", AUTH_URL: origin, AUTH_TRUST_HOST: "true",
    AUTH_SECRET: randomBytes(32).toString("base64url"), DB_URL: database.databaseUrl,
    MAISTER_WEB_BIND_ADDRESS: "127.0.0.1", MAISTER_DATA_DIR: join(root, "web"),
    MAISTER_SUPERVISOR_URL: `http://127.0.0.1:${unusedDirectPort}`,
    MAISTER_DEFAULT_PACKAGE_SOURCES: "", NEXT_TELEMETRY_DISABLED: "1",
  };
  const first = await startWeb(firstPort, webEnvironment);
  children.push(first);
  const second = await startWeb(secondPort, webEnvironment);
  children.push(second);

  let upgradePort = firstPort;
  let apiPort = secondPort;
  let denyUpgrade = false;
  const requested = { otherReplica: 0, upgrade: 0 };
  const headers = { host: hostname, "x-forwarded-host": hostname, "x-forwarded-proto": "https" };
  const tls = httpsServer({ cert: await readFile(cert), key: await readFile(key) }, (incoming, response) => {
    requested.otherReplica += 1;
    const upstream = upstreamRequest({
      hostname: "127.0.0.1", port: apiPort, method: incoming.method, path: incoming.url,
      headers: { ...incoming.headers, ...headers },
    });
    upstream.on("response", (reply) => {
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    incoming.pipe(upstream);
    response.once("close", () => upstream.destroy());
  });
  tls.on("upgrade", (incoming, socket, head) => {
    requested.upgrade += 1;
    if (denyUpgrade) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const backend = connect(upgradePort, "127.0.0.1", () => {
      const forwarded = { ...incoming.headers, ...headers };
      backend.write([
        `${incoming.method} ${incoming.url} HTTP/1.1`,
        ...Object.entries(forwarded).flatMap(([name, value]) => value === undefined ? [] : [`${name}: ${value}`]),
        "", "",
      ].join("\r\n"));
      backend.write(head);
      backend.pipe(socket);
      socket.pipe(backend);
    });
    backend.on("error", () => socket.destroy());
    socket.on("error", () => backend.destroy());
    socket.once("close", () => backend.destroy());
  });
  await listen(tls, 0);
  servers.push(tls);
  const proxy = httpServer((_request, response) => { response.writeHead(405).end(); });
  proxy.on("connect", (request, inbound, head) => {
    if (request.url !== hostname + ":443") {
      inbound.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      return;
    }
    const backend = connect(portOf(tls), "127.0.0.1", () => {
      inbound.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      backend.write(head);
      backend.pipe(inbound);
      inbound.pipe(backend);
    });
    sockets.add(inbound);
    backend.on("error", () => inbound.destroy());
    inbound.on("error", () => backend.destroy());
    inbound.once("close", () => { sockets.delete(inbound); backend.destroy(); });
  });
  await listen(proxy, 0);
  servers.push(proxy);
  const proxyUrl = `http://127.0.0.1:${portOf(proxy)}`;

  browser = await chromium.launch({ proxy: { server: proxyUrl } });
  const page = await browser.newPage({ ignoreHTTPSErrors: true, baseURL: origin });
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(WORKER_ADMIN.email);
  await page.locator('input[name="password"]').fill(WORKER_ADMIN.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname !== "/login");
  const invitation = await page.request.post("/api/admin/execution-hosts/invitations", {
    headers: { origin },
    data: { label: "Replica-owned supervisor", owner: { kind: "instance" }, ttlSeconds: 300 },
  });
  assert.equal(invitation.status(), 201, "Production Web must issue an administrator invitation");

  const socketPath = join(root, "workload.sock");
  const workload = httpServer((request, response) => {
    response.setHeader("content-type", "application/json");
    if (request.url === "/_workload/identity") response.end(JSON.stringify({ hostKey, bootId, storeId }));
    else if (request.url === "/diagnostics?refresh=1")
      response.end(JSON.stringify({ status: "ready", version, checkedAt: new Date().toISOString(), adapters: [], envRefs: [] }));
    else response.writeHead(404).end("{}");
  });
  await listen(workload, socketPath);
  servers.push(workload);
  const connectorDir = join(root, "connector");
  await mkdir(connectorDir, { mode: 0o700 });
  const connectorEnvironment = {
    ...process.env, MAISTER_CONNECTOR_STATE_DIRECTORY: connectorDir, MAISTER_WORKLOAD_SOCKET: socketPath,
    NODE_EXTRA_CA_CERTS: cert, HTTPS_PROXY: proxyUrl, NO_PROXY: "",
  };
  const supervisorEntry = join(process.cwd(), "../supervisor/src/main.ts");
  const connectorArgs = ["--use-env-proxy", "--import", "tsx", supervisorEntry];
  const enrollment = launch([...connectorArgs, "--connector-cli", "enroll", "--instance", origin, "--invitation-stdin", "--slots", "1"], connectorEnvironment);
  enrollment.stdout.resume();
  enrollment.stdin.end((await invitation.json()).invitation + "\n");
  assert.equal((await once(enrollment, "exit"))[0], 0, "The actual connector must redeem its invitation through the TLS proxy");
  const connector = launch([...connectorArgs, "--connector"], connectorEnvironment);
  connector.stdout.resume();
  children.push(connector);

  const readLease = async () => (await database.pool.query<{ host_id: string; generation: string; gateway_id: string; mode: string }>(
    `SELECT lease.host_id, lease.generation::text, lease.gateway_id, lease.mode
       FROM execution_host_delivery lease JOIN execution_hosts host ON host.id=lease.host_id
       WHERE host.host_key=$1 AND lease.closed_at IS NULL AND lease.expires_at > statement_timestamp()`,
    [hostKey],
  )).rows[0];
  await expect.poll(readLease, { timeout: 15_000 }).toBeDefined();
  const lease = await readLease();
  assert(lease);
  assert.equal(lease?.mode, "wss");
  const diagnostics = async (id: string) => page.request.get(`/api/admin/execution-hosts/${id}/diagnostics?refresh=1`);
  const result = await diagnostics(lease.host_id);
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).version, version);
  assert.ok(requested.otherReplica > 0 && requested.upgrade > 0);

  upgradePort = secondPort;
  await stop(first);
  await expect.poll(async () => (await readLease())?.generation, { timeout: 25_000 })
    .toBe(String(BigInt(lease.generation) + 1n));
  const successor = await readLease();
  assert(successor);
  assert.equal(successor?.host_id, lease.host_id);
  assert.notEqual(successor?.gateway_id, lease.gateway_id);
  assert.equal(successor?.mode, "wss");
  assert.equal((await diagnostics(lease.host_id)).status(), 200);
  const replacement = await startWeb(firstPort, webEnvironment);
  children.push(replacement);
  denyUpgrade = true;
  apiPort = firstPort;
  await stop(second);
  await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({
    host_id: lease.host_id, generation: String(BigInt(successor.generation) + 1n), mode: "httpsPoll",
  });
  const polled = await diagnostics(lease.host_id);
  assert.equal(polled.status(), 200);
  assert.equal((await polled.json()).version, version);
  console.log(JSON.stringify({
    evidence: "stage-d-production-web-two-replicas", webPids: [first.pid, second.pid, replacement.pid],
    webBuildId: (await readFile(join(process.cwd(), ".next/BUILD_ID"), "utf8")).trim(),
    hostId: lease.host_id, previousGeneration: lease.generation, recoveredGeneration: successor?.generation,
    polledGeneration: (await readLease())?.generation,
    tls: true, crossReplicaDiagnostics: true, proxyRejectedUpgrade: true, controlledWorkloadSocket: true,
  }));
} finally {
  await browser?.close();
  await Promise.all(children.map(stop));
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await database.stop();
  await rm(root, { recursive: true, force: true });
}
