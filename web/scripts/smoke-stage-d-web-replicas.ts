import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer, request as upstreamRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as httpsServer } from "node:https";
import { connect, type Server } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { Duplex } from "node:stream";
import { parseArgs, promisify } from "node:util";
import { chromium, expect, type Browser, type Page } from "@playwright/test";

import { readWssReply } from "../../runtime/execution-host-control";
import { deliveryRequestPaths } from "../../runtime/execution-host-http-proof";
import { HOST_CONTROL_MAX_BYTES } from "../../runtime/execution-host-reads";
import { seedAdmin, WORKER_ADMIN } from "../test-support/durable-workers-seed";
import { startMainAndBrainPostgresTestDb } from "../test-support/pg-container";
import {
  activateWorkload, approveInstalledHost, pollingTaskTitle, prepareInstalledHost, prepareInstalledRun, questionTaskTitle, readInstalledHostArtifact, refuseInstalledRunnerAccess, restoreInstalledRunnerAccess, seedBusyHostTasks, seedQuestionTask, seedUngrantedProjectTask,
  startQueuedInstalledRun, submitInstalledRun, taskTitle, verifyInstalledRun, verifyInstalledRunDiff, waitForOccupiedSlot, waitingPinnedTitle,
} from "./stage-d-installed-run";
import { TASK_LAUNCH_V2_MEDIA_TYPE, taskLaunchV2ReceiptSchema } from "@/lib/tasks/launch-v2-receipt";

const exec = promisify(execFile);
const hostname = "maister-stage-d.example.test";
const origin = `https://${hostname}`;
const hostKey = `eh_${randomUUID().replaceAll("-", "")}`;
const bootId = randomUUID();
const storeId = randomUUID();
const { values } = parseArgs({ options: {
  "release-dir": { type: "string" }, "third-host": { type: "boolean" }, "previous-release-dir": { type: "string" },
  "lose-https-acceptance": { type: "boolean" },
  "runner-access-transition": { type: "boolean" },
  "workload-question": { type: "boolean" },
  "direct-coexistence-release": { type: "string" },
} });
assert(!values["third-host"] || values["release-dir"], "The third-supervisor case requires an installed release");
assert(!values["previous-release-dir"] || values["third-host"], "An in-place upgrade requires the three-supervisor case");
assert(!values["lose-https-acceptance"] || values["release-dir"], "An acceptance fault requires an installed release");
assert(!values["runner-access-transition"] || values["release-dir"] && !values["third-host"], "A runner access transition requires one installed supervisor");
assert(!values["workload-question"] || values["release-dir"] && !values["third-host"], "A workflow question requires one installed supervisor");
assert(!values["direct-coexistence-release"] || values["third-host"] && !values["previous-release-dir"],
  "Mixed direct and outbound qualification needs the HTTPS partition-recovery case");

async function readFaultProxyBody(request: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    assert(Buffer.isBuffer(chunk));
    size += chunk.length;
    assert(size <= HOST_CONTROL_MAX_BYTES, "HTTPS proxy reply exceeds the fixture limit");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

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

function launch(args: readonly string[], env: NodeJS.ProcessEnv, executable = process.execPath): ChildProcessWithoutNullStreams {
  const child = spawn(executable, args, { env, stdio: "pipe" });
  child.stderr.pipe(process.stderr, { end: false });
  return child;
}

async function startWeb(port: number, env: NodeJS.ProcessEnv): Promise<ChildProcess> {
  const child = launch(["--import", "tsx", "server.ts"], { ...env, PORT: String(port) });
  const ready = Promise.withResolvers<void>();
  child.stdout.on("data", (chunk: Buffer) => {
    if (chunk.toString().includes("web-listening")) ready.resolve();
    for (const line of chunk.toString().split("\n")) {
      if (/"msg":"[^"]*(?:launch|reservation|workspace|flow-driver|queued resume|node attempt|run-state transition|(?:node|action) failed|auto_retry|prompt-owner-poisoned)[^"]*"/u.test(line))
        process.stdout.write(line + "\n");
    }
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
  const installed = values["release-dir"] ? await prepareInstalledRun(database, root, resolve(values["release-dir"]), hostKey) : null;
  const version = installed?.manifest.release ?? "stage-d-replica-fixture";
  const cert = join(root, "certificate.pem");
  const key = join(root, "key.pem");
  await exec("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", `/CN=${hostname}`, "-addext", `subjectAltName=DNS:${hostname}`,
    "-keyout", key, "-out", cert,
  ]);
  const [firstPort, secondPort, unusedDirectPort] = await Promise.all([freePort(), freePort(), freePort()]);
  const directOrigin = `http://127.0.0.1:${unusedDirectPort}`;
  const directTaskTitle = "Run on the retained direct supervisor";
  let directProject: { id: string; hostKey: string; buildId: string } | undefined;
  if (installed && values["direct-coexistence-release"]) {
    const directTaskId = await seedUngrantedProjectTask(database, installed.fixture);
    const { rows: [scope] } = await database.pool.query<{ project_id: string }>(
      "UPDATE tasks SET title=$2 WHERE id=$1 RETURNING project_id", [directTaskId, directTaskTitle],
    );
    const id = scope.project_id;
    await database.pool.query(
      "UPDATE projects SET task_key='DIRECT',repo_path=$2,execution_host_auto_placement=true WHERE id=$1",
      [id, installed.fixture.repo],
    );
    const directHostKey = `eh_${randomUUID().replaceAll("-", "")}`;
    const artifact = await prepareInstalledHost(join(root, "direct"), resolve(values["direct-coexistence-release"]),
      directHostKey, installed.fixture);
    const direct = launch([artifact.main], {
      ...artifact.env,
      MAISTER_SUPERVISOR_BIND_ADDRESS: "127.0.0.1",
      MAISTER_SUPERVISOR_PORT: String(unusedDirectPort),
      MAISTER_WORKSPACE_REPOSITORIES: JSON.stringify({ [id]: installed.fixture.repo }),
    });
    direct.stdout.resume();
    children.push(direct);
    await expect.poll(async () => {
      try {
        const reply = await fetch(`${directOrigin}/health`);
        return reply.ok ? await reply.json() : null;
      } catch {
        return null;
      }
    }, { timeout: 10_000 }).toMatchObject({ host: { hostKey: directHostKey }, version: artifact.manifest.release });
    directProject = { id, hostKey: directHostKey, buildId: artifact.manifest.buildId };
  }
  const webEnvironment: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: "production", AUTH_URL: origin, AUTH_TRUST_HOST: "true",
    AUTH_SECRET: randomBytes(32).toString("base64url"), DB_URL: database.databaseUrl,
    MAISTER_WEB_BIND_ADDRESS: "127.0.0.1", MAISTER_RUNTIME_ROOT: join(root, "web"),
    MAISTER_WORKTREES_ROOT: join(root, "web-worktrees"), MAISTER_REPOS_ROOT: join(root, "web-repos"),
    MAISTER_LOCAL_PACKAGES_ROOT: join(root, "web-local-packages"),
    MAISTER_EVALUATION_EVIDENCE_ROOT: join(root, "web-evaluation-evidence"),
    MAISTER_SUPERVISOR_URL: directOrigin,
    ...(directProject ? {
      MAISTER_SELECTED_EXECUTION_HOST_KEY: directProject.hostKey,
      MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS: JSON.stringify([directProject.id]),
      MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS: "1",
    } : {}),
    MAISTER_DEFAULT_PACKAGE_SOURCES: "", NEXT_TELEMETRY_DISABLED: "1",
  };
  const first = await startWeb(firstPort, webEnvironment);
  children.push(first);
  const second = await startWeb(secondPort, webEnvironment);
  children.push(second);

  let upgradePort = firstPort;
  let apiPort = secondPort;
  let denyUpgrade = false;
  let loseAcceptanceSession: { session_id: string; generation: string } | undefined;
  const lostAcceptances: { correlationId: string; sessionId: string; generation: string }[] = [];
  const requested = { otherReplica: 0, upgrade: 0 };
  const headers = { host: hostname, "x-forwarded-host": hostname, "x-forwarded-proto": "https" };
  const forward = (incoming: IncomingMessage, response: ServerResponse, body?: Buffer): void => {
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
    if (body) upstream.end(body);
    else incoming.pipe(upstream);
    response.once("close", () => upstream.destroy());
  };
  const tls = httpsServer({ cert: await readFile(cert), key: await readFile(key) }, (incoming, response) => {
    const target = loseAcceptanceSession;
    if (!target || incoming.url !== deliveryRequestPaths.send) {
      forward(incoming, response);
      return;
    }
    void readFaultProxyBody(incoming).then((body) => {
      const { frames } = JSON.parse(body.toString("utf8")) as { frames: unknown[] };
      const acceptance = frames.map(readWssReply).find((reply) => reply.sessionId === target.session_id &&
        reply.generation === target.generation &&
        reply.payload.operation === "sendWorkspaceWorkload" && reply.payload.result.status === 202);
      if (!acceptance) {
        forward(incoming, response, body);
        return;
      }
      lostAcceptances.push({
        correlationId: acceptance.correlationId, sessionId: acceptance.sessionId, generation: acceptance.generation,
      });
      response.destroy();
    }).catch((error: unknown) => {
      console.error("Fault proxy failed to read a bounded HTTPS reply", error);
      response.destroy();
    });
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
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: origin });
  const page = await context.newPage();
  await page.goto("/login");
  await page.locator('input[name="email"]').fill(WORKER_ADMIN.email);
  await page.locator('input[name="password"]').fill(WORKER_ADMIN.password);
  await page.locator('form button[type="submit"]').click();
  await page.waitForURL((url) => url.pathname !== "/login");
  const projectId = installed?.fixture.projectId;
  const settingsContext = await browser.newContext({
    ignoreHTTPSErrors: true, baseURL: origin, storageState: await context.storageState(),
  });
  const settings = await settingsContext.newPage();
  type InstalledHost = Awaited<ReturnType<typeof prepareInstalledHost>>;
  async function startArchivedWorkload(artifact: InstalledHost): Promise<ChildProcess> {
    const args = [activateWorkload, artifact.socketPath, process.execPath, artifact.main, "--workload-socket"];
    if (values["workload-question"]) {
      // The fixture adapter trusts only the private CA and CONNECT route for this test origin.
      await writeFile(artifact.fixtureNetwork, JSON.stringify({
        NODE_OPTIONS: "--use-env-proxy", HTTPS_PROXY: proxyUrl, NO_PROXY: "", NODE_EXTRA_CA_CERTS: cert,
      }), { mode: 0o600 });
    }
    const child = launch(args, artifact.env, "python3");
    children.push(child);
    const ready = Promise.withResolvers<void>();
    child.stdout.on("data", (chunk: Buffer) => {
      if (chunk.toString().includes("supervisor-workload-listening")) ready.resolve();
    });
    child.once("exit", (code) => ready.reject(new Error(`Archived workload exited (${code})`)));
    const timer = setTimeout(() => ready.reject(new Error("Archived workload did not become ready")), 10_000);
    try {
      await ready.promise;
      return child;
    } finally {
      clearTimeout(timer);
    }
  }

  function startConnector(args: readonly string[], env: NodeJS.ProcessEnv): ChildProcess {
    const connector = launch([...args, "--connector"], env);
    connector.stdout.resume();
    children.push(connector);
    return connector;
  }

  async function startEnrolledHost(label: string, artifact: InstalledHost | null) {
    await settings.goto("/settings");
    await settings.getByRole("link", { name: /^Execution hosts/u }).click();
    await settings.getByLabel("Host name").fill(label);
    const invitationResponse = settings.waitForResponse((response) => response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/admin/execution-hosts/invitations", { timeout: 25_000 });
    await settings.getByRole("button", { name: "Generate one-time invitation" }).click();
    assert.equal((await invitationResponse).status(), 201, "Production Web must issue an administrator invitation");
    const invitation = settings.getByLabel("Invitation token");
    await expect(invitation).toBeVisible({ timeout: 15_000 });

    const socketPath = artifact?.socketPath ?? join(root, "workload.sock");
    let workloadProcess: ChildProcess | undefined;
    if (artifact) {
      workloadProcess = await startArchivedWorkload(artifact);
    } else {
      const workload = httpServer((request, response) => {
        response.setHeader("content-type", "application/json");
        if (request.url === "/_workload/identity") response.end(JSON.stringify({ hostKey, bootId, storeId }));
        else if (request.url === "/diagnostics?refresh=1")
          response.end(JSON.stringify({ status: "ready", version, checkedAt: new Date().toISOString(), adapters: [], envRefs: [] }));
        else response.writeHead(404).end("{}");
      });
      await listen(workload, socketPath);
      servers.push(workload);
    }
    const connectorDir = join(artifact?.root ?? root, "connector");
    await mkdir(connectorDir, { mode: 0o700 });
    const connectorEnvironment = {
      ...process.env, MAISTER_CONNECTOR_STATE_DIRECTORY: connectorDir, MAISTER_WORKLOAD_SOCKET: socketPath,
      NODE_EXTRA_CA_CERTS: cert, HTTPS_PROXY: proxyUrl, NO_PROXY: "",
    };
    const supervisorEntry = join(process.cwd(), "../supervisor/src/main.ts");
    const connectorArgs = artifact ? ["--use-env-proxy", artifact.main] : ["--use-env-proxy", "--import", "tsx", supervisorEntry];
    const enrollment = launch([...connectorArgs, "--connector-cli", "enroll", "--instance", origin, "--invitation-stdin", "--slots", "1"], connectorEnvironment);
    enrollment.stdout.resume();
    enrollment.stdin.end((await invitation.inputValue()) + "\n");
    assert.equal((await once(enrollment, "exit"))[0], 0, "The actual connector must redeem its invitation through the TLS proxy");
    const connector = startConnector(connectorArgs, connectorEnvironment);
    return { connectorEnvironment, connectorArgs, connector, workloadProcess };
  }

  const readHostLease = async (key: string) => (await database.pool.query<{ host_id: string; session_id: string; generation: string; gateway_id: string; mode: string; boot_id: string; store_id: string }>(
    `SELECT lease.host_id, lease.session_id, lease.generation::text, lease.gateway_id, lease.mode, lease.boot_id, enrollment.store_id
       FROM execution_host_delivery lease JOIN execution_hosts host ON host.id=lease.host_id
       JOIN execution_host_enrollments enrollment ON enrollment.host_id=host.id
       WHERE host.host_key=$1 AND lease.closed_at IS NULL AND lease.expires_at > statement_timestamp()`,
    [key],
  )).rows[0];

  const busyRuns: string[] = [];
  let firstPeerHost: { artifact: InstalledHost; label: string; connection: Awaited<ReturnType<typeof startEnrolledHost>> } | undefined;
  let pinnedWait: { page: Page; requestId: string; hostId: string } | undefined;
  const launchStatus = async (viewer: Page, requestId: string): Promise<unknown> => {
    const response = await viewer.request.get(`/api/task-launch-intents/${requestId}`, {
      headers: { accept: TASK_LAUNCH_V2_MEDIA_TYPE },
    });
    assert.equal(response.status(), 200, await response.text());
    return response.json();
  };
  if (values["third-host"] && installed && projectId) {
    const titles = await seedBusyHostTasks(database, installed.fixture);
    const peers = await Promise.all(titles.map(async (_, index) => prepareInstalledHost(
      join(root, String(index)), resolve((index === 0 ? values["previous-release-dir"] : undefined) ?? values["release-dir"]!),
      `eh_${randomUUID().replaceAll("-", "")}`, installed.fixture,
    )));
    const assigned: { label: string; hostId: string }[] = [];
    for (const [index, peer] of peers.entries()) {
      const label = `Slot supervisor ${index + 1}`;
      const connection = await startEnrolledHost(label, peer);
      await expect.poll(() => readHostLease(peer.hostKey), { timeout: 15_000 }).toBeDefined();
      const peerLease = await readHostLease(peer.hostKey);
      assert(peerLease);
      await approveInstalledHost(page, projectId, peerLease.host_id, origin);
      assigned.push({ label, hostId: peerLease.host_id });
      if (index === 0) firstPeerHost = { artifact: peer, label, connection };
    }
    const ungranted = await seedUngrantedProjectTask(database, installed.fixture);
    for (const peer of assigned) {
      const refused = await page.request.get(`/api/task-launch-intents/options?taskId=${ungranted}&placement=pinned&executionHostId=${peer.hostId}`, {
        headers: { accept: TASK_LAUNCH_V2_MEDIA_TYPE },
      });
      assert.equal(refused.status(), 409, await refused.text());
      expect(await refused.json()).toMatchObject({ details: { reason: "host_ineligible" } });
    }
    for (const [index, peer] of assigned.entries()) {
      const receipt = await submitInstalledRun(page, projectId, titles[index], peer.label);
      busyRuns.push(await waitForOccupiedSlot(database, receipt.requestId, peer.hostId));
      await expect(settings.getByRole("row").filter({ hasText: peer.label }).getByText("Slots: 1 / 1", { exact: true })).toBeVisible();
    }
    const waitingContext = await browser.newContext({
      ignoreHTTPSErrors: true, baseURL: origin, storageState: await context.storageState(),
    });
    const waitingPage = await waitingContext.newPage();
    const [firstPeer] = assigned;
    const receipt = await submitInstalledRun(waitingPage, projectId, waitingPinnedTitle, firstPeer.label);
    pinnedWait = { page: waitingPage, requestId: receipt.requestId, hostId: firstPeer.hostId };
    await expect.poll(() => launchStatus(waitingPage, receipt.requestId), { timeout: 15_000 }).toMatchObject({
      kind: "accepted", placement: { kind: "pinned", executionHostId: firstPeer.hostId }, actualExecutionHostId: null,
      queueReason: "launch_execution_host_capacity",
    });
  }

  let pending: string | null = null;
  if (projectId) {
    if (busyRuns.length === 0) pending = await startQueuedInstalledRun(page, projectId);
    else {
      const receipt = await submitInstalledRun(page, projectId, taskTitle);
      pending = receipt.requestId;
      await expect.poll(() => launchStatus(page, receipt.requestId), { timeout: 15_000 }).toMatchObject({
        kind: "accepted", placement: { kind: "anyEligible" }, actualExecutionHostId: null,
        queueReason: "launch_execution_host_capacity",
      });
    }
  }
  const runningCommand = async (runId: string) => (await database.pool.query<{
    id: string; execution_assignment_id: string; assignment_epoch: number; state: string;
    process_outcome: string | null; quiescence: string | null;
  }>(
    `SELECT id, execution_assignment_id, assignment_epoch, state,
       result->>'processOutcome' AS process_outcome, result->>'quiescence' AS quiescence
     FROM execution_commands WHERE run_id=$1 AND kind='workspace.run'`, [runId],
  )).rows;
  const partitionedRun = firstPeerHost ? busyRuns[0] : undefined;
  const beforePartition = firstPeerHost ? await readHostLease(firstPeerHost.artifact.hostKey) : undefined;
  const acceptedBeforePartition = partitionedRun ? await runningCommand(partitionedRun) : [];
  if (firstPeerHost && beforePartition) {
    assert.equal(acceptedBeforePartition.length, 1);
    assert.equal(acceptedBeforePartition[0].state, "accepted");
    await stop(firstPeerHost.connection.connector);
    const key = firstPeerHost.artifact.hostKey;
    await expect.poll(() => readHostLease(key), { timeout: 15_000 }).toBeUndefined();
    const offlineRow = settings.getByRole("row").filter({ hasText: firstPeerHost.label });
    await expect(offlineRow.getByText("Offline", { exact: true })).toBeVisible();
    await expect(offlineRow.getByText("Slots: 1 / 1", { exact: true })).toBeVisible();
  }
  const { connectorEnvironment, connectorArgs, connector } = await startEnrolledHost("Replica-owned supervisor", installed);
  const readLease = () => readHostLease(hostKey);
  await expect.poll(readLease, { timeout: 15_000 }).toBeDefined();
  const lease = await readLease();
  assert(lease);
  assert.equal(lease?.mode, "wss");
  const row = settings.getByRole("row").filter({ hasText: "Replica-owned supervisor" });
  await expect(row).toContainText(lease.host_id);
  if (installed) {
    await expect(row).toContainText(installed.manifest.buildId);
    await expect(row).toContainText("host-process 1");
    await expect(row).toContainText(process.arch);
  }
  const diagnostics = async (id: string) => page.request.get(`/api/admin/execution-hosts/${id}/diagnostics?refresh=1`);
  const result = await diagnostics(lease.host_id);
  assert.equal(result.status(), 200);
  assert.equal((await result.json()).version, version);
  assert.ok(requested.otherReplica > 0 && requested.upgrade > 0);
  let runnerAccessRestored: boolean | undefined;
  if (installed && values["runner-access-transition"]) await refuseInstalledRunnerAccess(installed);
  if (projectId) await approveInstalledHost(page, projectId, lease.host_id, origin);
  if (installed && projectId && pending && values["runner-access-transition"]) {
    const queuedRequestId = pending;
    const currentRunnerReadiness = async () => {
      const settings = await page.request.get(`/api/projects/${projectId}/settings/execution-host/v2`);
      assert.equal(settings.status(), 200, await settings.text());
      const body: { bindings: { hostId: string; defaultRunnerReadiness: string }[] } = await settings.json();
      return body.bindings.find(({ hostId }) => hostId === lease.host_id)?.defaultRunnerReadiness;
    };
    await expect.poll(currentRunnerReadiness, { timeout: 20_000 }).toMatch(/^runner_(configuration_unavailable|smoke_required)$/u);
    await expect.poll(() => launchStatus(page, queuedRequestId), { timeout: 20_000 }).toMatchObject({
      kind: "accepted", actualExecutionHostId: null, runId: null,
    });
    await restoreInstalledRunnerAccess(installed);
    await expect.poll(currentRunnerReadiness, { timeout: 80_000 }).toBe("ready");
    assert.deepEqual(await readLease(), lease, "The same supervisor and lease must regain readiness without restart");
    runnerAccessRestored = true;
  }
  const runId = pending ? await verifyInstalledRun(page, database, pending, lease.host_id) : null;
  const runDiff = runId ? await verifyInstalledRunDiff(page, runId) : null;
  const busyOwners = busyRuns.length === 0 ? [] : (await database.pool.query<{ id: string; execution_host_id: string }>(
    `SELECT run.id, assignment.execution_host_id FROM runs run
      JOIN execution_assignments assignment ON assignment.id=run.execution_assignment_id
      WHERE run.id=ANY($1) AND run.status='Running' AND assignment.state='active'`, [busyRuns],
  )).rows;
  assert.equal(busyOwners.length, busyRuns.length, "Both original hosts must remain busy when the third host finishes");
  assert(busyOwners.every((owner) => owner.execution_host_id !== lease.host_id));
  let partitionRecoveryMode: "wss" | "httpsPoll" | undefined;
  let directCoexistence: { hostId: string; buildId: string; runId: string; diffSha256: string } | undefined;
  if (firstPeerHost && beforePartition && partitionedRun) {
    const { artifact, connection } = firstPeerHost;
    partitionRecoveryMode = values["previous-release-dir"] ? "wss" : "httpsPoll";
    denyUpgrade = partitionRecoveryMode === "httpsPoll";
    connection.connector = startConnector(connection.connectorArgs, connection.connectorEnvironment);
    await expect.poll(() => readHostLease(artifact.hostKey), { timeout: 15_000 }).toMatchObject({
      host_id: beforePartition.host_id, generation: String(BigInt(beforePartition.generation) + 1n),
      boot_id: beforePartition.boot_id, store_id: beforePartition.store_id, mode: partitionRecoveryMode,
    });
    denyUpgrade = false;
    assert.deepEqual(await runningCommand(partitionedRun), acceptedBeforePartition);
    if (directProject) {
      const { rows: [registered] } = await database.pool.query<{ id: string }>(
        "SELECT id FROM execution_hosts WHERE host_key=$1 AND kind='local_direct' AND retired_at IS NULL",
        [directProject.hostKey],
      );
      assert(registered);
      assert.equal((await readLease())?.mode, "wss");
      assert.equal((await readHostLease(artifact.hostKey))?.mode, "httpsPoll");
      const directRequest = await submitInstalledRun(page, directProject.id, directTaskTitle);
      const directRunId = await verifyInstalledRun(page, database, directRequest.requestId, registered.id);
      const directDiff = await verifyInstalledRunDiff(page, directRunId);
      directCoexistence = {
        hostId: registered.id, buildId: directProject.buildId, runId: directRunId,
        diffSha256: createHash("sha256").update(directDiff).digest("hex"),
      };
    }
  }
  const stopBusyRun = async (id: string): Promise<void> => {
    const stopped = await page.request.post(`/api/runs/${id}/stop`, { headers: { origin } });
    assert.equal(stopped.status(), 200, await stopped.text());
  };
  let releasedSlotRunId: string | undefined;
  if (pinnedWait) {
    const matching = busyOwners.find((owner) => owner.execution_host_id === pinnedWait?.hostId);
    assert(matching);
    await stopBusyRun(matching.id);
    releasedSlotRunId = await verifyInstalledRun(pinnedWait.page, database, pinnedWait.requestId, pinnedWait.hostId);
    await expect.poll(() => runningCommand(matching.id)).toEqual([
      expect.objectContaining({ id: acceptedBeforePartition[0].id, state: "succeeded", process_outcome: "cancelled", quiescence: "proved" }),
    ]);
    await pinnedWait.page.context().close();
  }
  let upgradedHost: Record<string, string> | undefined;
  if (values["previous-release-dir"] && firstPeerHost && installed && projectId && releasedSlotRunId) {
    const { artifact, label, connection } = firstPeerHost;
    const before = await readHostLease(artifact.hostKey);
    assert(before && connection.workloadProcess);
    assert.notEqual(artifact.manifest.buildId, installed.manifest.buildId);
    const oldDiff = await verifyInstalledRunDiff(page, releasedSlotRunId);
    await stop(connection.connector);
    await expect.poll(() => readHostLease(artifact.hostKey), { timeout: 15_000 }).toBeUndefined();
    const upgradedRow = settings.getByRole("row").filter({ hasText: label });
    await expect(upgradedRow).toContainText(artifact.manifest.buildId);
    await stop(connection.workloadProcess);
    await rm(artifact.socketPath, { force: true });
    const replacement = await readInstalledHostArtifact(resolve(values["release-dir"]!));
    await startArchivedWorkload({ ...artifact, ...replacement });
    startConnector(["--use-env-proxy", replacement.main], connection.connectorEnvironment);
    await expect.poll(() => readHostLease(artifact.hostKey), { timeout: 15_000 }).toMatchObject({
      host_id: before.host_id, generation: String(BigInt(before.generation) + 1n),
    });
    const after = await readHostLease(artifact.hostKey);
    assert(after && after.boot_id !== before.boot_id);
    assert.equal(after.store_id, before.store_id);
    await expect(upgradedRow).toContainText(replacement.manifest.buildId);
    await expect.poll(async () => (await database.pool.query(
      `SELECT host_id FROM execution_host_project_grants
       WHERE host_id=$1 AND project_id=$2 AND binding_ack_generation=$3
         AND binding_ack_action='install' AND revoked_at IS NULL`, [after.host_id, projectId, after.generation],
    )).rowCount, { timeout: 15_000 }).toBe(1);
    assert.equal(await verifyInstalledRunDiff(page, releasedSlotRunId), oldDiff);
    upgradedHost = { id: after.host_id, beforeBuild: artifact.manifest.buildId, afterBuild: replacement.manifest.buildId };
  }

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
  const polledLease = await readLease();
  assert(polledLease);
  const polledGeneration = polledLease.generation;
  await expect(row.getByText(/Active: HTTPS long polling/u)).toBeVisible({ timeout: 15_000 });
  if (runId) assert.equal(await verifyInstalledRunDiff(page, runId), runDiff);
  if (directCoexistence) {
    const retained = await verifyInstalledRunDiff(page, directCoexistence.runId);
    assert.equal(createHash("sha256").update(retained).digest("hex"), directCoexistence.diffSha256);
  }
  let polledRunId: string | undefined;
  if (projectId) {
    if (values["lose-https-acceptance"]) loseAcceptanceSession = polledLease;
    const receipt = await submitInstalledRun(page, projectId, pollingTaskTitle, busyRuns.length > 0 ? "Replica-owned supervisor" : undefined);
    polledRunId = await verifyInstalledRun(page, database, receipt.requestId, lease.host_id);
    assert.notEqual(polledRunId, runId);
    await verifyInstalledRunDiff(page, polledRunId);
    if (values["lose-https-acceptance"]) {
      assert.equal(lostAcceptances.length, 2, "Expected both reply attempts to be lost before Web receives acceptance");
      assert.deepEqual(lostAcceptances[0], lostAcceptances[1], "The retry must carry the same command correlation");
      await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({
        host_id: lease.host_id, generation: String(BigInt(polledGeneration) + 1n), mode: "httpsPoll",
      });
      loseAcceptanceSession = undefined;
    } else assert.equal((await readLease())?.generation, polledGeneration);
  }
  let answeredQuestion: { runId: string; questionId: string } | undefined;
  if (values["workload-question"] && projectId && installed) {
    await seedQuestionTask(database, root, installed.fixture);
    const receipt = await submitInstalledRun(page, projectId, questionTaskTitle);
    const accepted = async () => taskLaunchV2ReceiptSchema.parse(await launchStatus(page, receipt.requestId));
    await expect.poll(accepted, { timeout: 45_000 }).toMatchObject({
      kind: "bound", actualExecutionHostId: lease.host_id, runId: expect.any(String),
    });
    const bound = await accepted();
    assert(bound.kind === "bound" && bound.runId);
    const { runId: questionRunId } = bound;
    const readQuestion = async () => (await database.pool.query<{ id: string; prompt: string }>(
      `SELECT id,prompt FROM hitl_requests WHERE run_id=$1 AND kind='agent_question'
        AND activation_state='active' AND responded_at IS NULL AND superseded_at IS NULL`, [questionRunId],
    )).rows[0];
    try {
      await expect.poll(readQuestion, { timeout: 45_000 }).toMatchObject({
        id: expect.any(String), prompt: "What marker should the enrolled supervisor append?",
      });
    } catch (error) {
      const { rows } = await database.pool.query(
        `SELECT run.status, command.kind, command.state, command.last_error->>'code' AS error_code,
           coalesce(command.last_error->'details'->>'reason', command.last_error->>'reason') AS error_reason
         FROM runs run LEFT JOIN execution_commands command ON command.run_id=run.id WHERE run.id=$1`, [questionRunId],
      );
      console.log(JSON.stringify({ questionRunId, questionRunState: rows }));
      throw error;
    }
    const question = await readQuestion();
    const beforeQuestionReconnect = await readLease();
    assert(question && beforeQuestionReconnect);
    await stop(connector);
    await expect.poll(readLease, { timeout: 15_000 }).toBeUndefined();
    startConnector(connectorArgs, connectorEnvironment);
    await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({
      host_id: lease.host_id, mode: "httpsPoll", boot_id: beforeQuestionReconnect.boot_id,
      generation: String(BigInt(beforeQuestionReconnect.generation) + 1n),
    });
    await page.goto(`/runs/${questionRunId}`);
    const form = page.getByTestId("pending-input-card").filter({ hasText: question.prompt })
      .getByTestId("agent-question-response");
    const marker = `Stage D marker ${randomUUID()}`;
    await form.getByRole("textbox", { name: "Marker" }).fill(marker);
    const delivered = page.waitForResponse((reply) => reply.request().method() === "POST" && reply.url().endsWith(`/hitl/${question.id}/respond`));
    await form.getByRole("button", { name: "Answer clarification" }).click();
    assert.equal((await delivered).status(), 202);
    const readQuestionRun = async () => (await database.pool.query<{
      status: string;
      current_step_id: string;
      resume_started_at: Date | null;
      attempts: Array<{ attempt: number; status: string; ordinal: number; resume_kind: string | null }>;
    }>(`SELECT run.status, run.current_step_id, run.resume_started_at,
      (SELECT json_agg(json_build_object('attempt', node.attempt, 'status', node.status,
        'ordinal', node.action_prompt_ordinal, 'resume_kind', node.action_resume->>'kind',
        'error_code', node.error_code, 'error_reason', node.error_reason, 'auto_retry', node.auto_retry) ORDER BY node.attempt)
       FROM node_attempts node WHERE node.run_id=run.id) AS attempts
      FROM runs run WHERE run.id=$1`, [questionRunId])).rows[0];
    try {
      await expect.poll(readQuestionRun, { timeout: 45_000 }).toMatchObject({
        status: "Review", attempts: [{ attempt: 1, status: "Succeeded" }],
      });
    } catch (error) {
      const { rows } = await database.pool.query(
        `SELECT kind,state,application_state,application_error->>'causeReason' AS reason,
          application_error->'causeDetails'->>'causeCode' AS detail
          FROM execution_commands WHERE run_id=$1 AND kind IN ('session.create','session.prompt','session.checkpoint')
          ORDER BY created_at`, [questionRunId],
      );
      console.log(JSON.stringify({ questionRunId, state: await readQuestionRun(), commands: rows }));
      throw error;
    }
    const diff = await page.request.get(`/api/runs/${questionRunId}/diff?scope=run&raw=1`);
    assert.equal(diff.status(), 200, await diff.text());
    const content: { diff: string } = await diff.json();
    assert.equal(content.diff.split("\n").filter((line) => line === `+${marker}`).length, 1);
    const { rows: ownership } = await database.pool.query<{ host: string; epoch: number; released_reason: string | null }>(
      `SELECT execution_host_id AS host, epoch, released_reason FROM execution_assignments WHERE run_id=$1 ORDER BY epoch`,
      [questionRunId],
    );
    expect(ownership).toEqual([
      { host: lease.host_id, epoch: 1, released_reason: "checkpointed" },
      expect.objectContaining({ host: lease.host_id, epoch: 2 }),
    ]);
    const { rows: answered } = await database.pool.query<{ delivered: boolean }>(
      `SELECT responded_at IS NOT NULL AND flow_answer_accepted_at IS NOT NULL AS delivered FROM hitl_requests WHERE run_id=$1`,
      [questionRunId],
    );
    assert.deepEqual(answered, [{ delivered: true }]);
    answeredQuestion = { runId: questionRunId, questionId: question.id };
  }
  let capacityGeneration: string | undefined;
  if (installed) {
    const activeGeneration = (await readLease())?.generation;
    assert(activeGeneration);
    await exec(process.execPath, [...connectorArgs, "--connector-cli", "set-slots", "2"], { env: connectorEnvironment });
    capacityGeneration = String(BigInt(activeGeneration) + 1n);
    await expect.poll(readLease, { timeout: 10_000 }).toMatchObject({
      host_id: lease.host_id, generation: capacityGeneration, mode: "httpsPoll",
    });
    await expect(row.getByText("Slots: 0 / 2", { exact: true })).toBeVisible({ timeout: 10_000 });
  }
  await row.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(row.getByRole("status")).toContainText(hostKey);
  await row.getByRole("button", { name: "Confirm revocation" }).click();
  await expect(row.getByText("Host credential revoked.")).toBeVisible({ timeout: 15_000 });
  await expect.poll(readLease, { timeout: 5_000 }).toBeUndefined();
  for (const busyRun of busyOwners.filter((owner) => owner.execution_host_id !== pinnedWait?.hostId))
    await stopBusyRun(busyRun.id);
  console.log(JSON.stringify({
    evidence: "stage-d-production-web-two-replicas", webPids: [first.pid, second.pid, replacement.pid],
    webBuildId: (await readFile(join(process.cwd(), ".next/BUILD_ID"), "utf8")).trim(),
    hostId: lease.host_id, previousGeneration: lease.generation, recoveredGeneration: successor?.generation,
    polledGeneration, capacityGeneration,
    tls: true, crossReplicaDiagnostics: true, proxyRejectedUpgrade: true,
    controlledWorkloadSocket: installed === null, artifactBuild: installed?.manifest.buildId, runId, polledRunId,
    ...(busyOwners.length ? { occupiedPeers: busyOwners, releasedSlotRunId } : {}),
    ...(partitionedRun ? { partitionedRun, retainedCommandId: acceptedBeforePartition[0].id, partitionRecoveryMode } : {}),
    ...(lostAcceptances.length ? { lostAcceptances } : {}),
    ...(runnerAccessRestored ? { runnerAccessRestored } : {}),
    ...(answeredQuestion ? { answeredQuestion } : {}),
    ...(upgradedHost ? { upgradedHost } : {}),
    ...(directCoexistence ? { directCoexistence } : {}),
    ...(runDiff ? { runDiffSha256: createHash("sha256").update(runDiff).digest("hex") } : {}),
  }));
} finally {
  await browser?.close();
  await Promise.all(children.map(stop));
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await database.stop();
  await rm(root, { recursive: true, force: true });
}
