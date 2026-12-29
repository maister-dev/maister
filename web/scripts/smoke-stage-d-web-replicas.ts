import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { cp, mkdtemp, mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { createServer as httpServer, request as upstreamRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { Agent, createServer as httpsServer, request as httpsRequest } from "node:https";
import { connect, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { backup, DatabaseSync } from "node:sqlite";
import type { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs, promisify } from "node:util";
import { chromium, expect, type Browser, type Page, type Response as BrowserResponse } from "@playwright/test";
import { Client, type Pool } from "pg";
import { WebSocket, WebSocketServer } from "ws";

import { verifyPosixBrowserPeer } from "../../deploy/supervisor-browser-parent.mjs";
import { EXECUTION_HOST_CONTROL_PROTOCOL, readWssReply } from "../../runtime/execution-host-control";
import type { ExecutionHostDescriptor } from "../../runtime/execution-host-descriptor";
import { deliveryRequestPaths } from "../../runtime/execution-host-http-proof";
import { OBJECT_DATA_PROTOCOL } from "../../runtime/execution-host-object-transfer";
import { HOST_CONTROL_MAX_BYTES } from "../../runtime/execution-host-reads";
import { readDirectHostConversion } from "../../runtime/execution-host-conversion";
import { MAX_OBJECT_RESPONSE_BYTES } from "../../runtime/object-integrity";
import { createSupervisorBrowserHandoff } from "../../runtime/supervisor-browser-handoff.mjs";
import { startMockOidcIdp, type StartedMockOidcIdp } from "../e2e/_fixtures/mock-oidc-idp";
import { seedAdmin, seedMember, WORKER_ADMIN, WORKER_MEMBER } from "../test-support/durable-workers-seed";
import { startMainAndBrainPostgresTestDb } from "../test-support/pg-container";
import {
  activateWorkload, approveInstalledHost, observeEntryCheckpoint, observeMutationGates, bulkAssetTaskTitle, checkpointGateTaskTitle, pollingTaskTitle, prepareInstalledHost, prepareInstalledRun, questionTaskTitle, readInstalledHostArtifact, refuseInstalledRunnerAccess, restoreInstalledRunnerAccess, seedInstalledSkill, seedBusyHostTasks, seedCheckpointGateTask, seedControlQualificationTasks, seedQuestionTask, seedUngrantedProjectTask,
  startQueuedInstalledRun, submitInstalledRun, taskTitle, verifyInstalledRun, verifyInstalledRunDiff, waitForOccupiedSlot, waitingPinnedTitle,
  type InstalledRunFixture,
} from "./stage-d-installed-run";
import {
  registrationSource,
  verifyRegistration,
} from "./stage-d-project-registration";
import {
  createQualificationBulkGate,
  measureInstalledControl,
  type ControlSample,
} from "./stage-d-control-qualification";
import {
  assertProjectEffect,
  requireInvitationRedemption,
} from "../test-support/retained-outbound-host";
import {
  observeInstalledCheckpoint,
  observeInstalledRun,
  type StageDRunProof,
} from "./stage-d-run-proof";
import {
  TASK_LAUNCH_V2_MEDIA_TYPE,
  taskLaunchV2ReceiptSchema,
} from "@/lib/tasks/launch-v2-receipt";
import { qualifyInstalledScratch } from "./stage-d-scratch";
import {
  qualifyInstalledRemoteOperational,
  seedInstalledRemoteOperationalFixtures,
} from "./stage-d-remote-operational";
import { LOCALE_COOKIE } from "@/lib/i18n";
import type { Db } from "@/lib/execution-host/db";
import { createExecutionHosts } from "@/lib/execution-host/client";
import { DELIVERING_IN_FLIGHT_GRACE_MS } from "@/lib/execution-host/types";
import { createOutboundExecutionHostTransport } from "@/lib/execution-host/transports/outbound";
import { createExecutionHostWssGateway } from "@/lib/execution-host/transports/wss-gateway";
import { openVerifiedMultiRangeStream } from "@/lib/execution-host/runtime-object-multi-range";
import { applicationLifecycle, registerApplicationLifecycle } from "@/lib/server-lifecycle";
import { declareStageDHostRegistryWriter } from "@/lib/db/stage-d-writer-capability";
import { executionAssignments, executionEvents, executionHosts, executionRuntimeObjects, projects, runs } from "@/lib/db/schema";
import { MAX_LOGICAL_OBJECT_BYTES } from "../../runtime/execution-host-object-transfer";
import { eq } from "drizzle-orm";

const exec = promisify(execFile);
const hostname = "maister-stage-d.example.test";
const origin = `https://${hostname}`;
const hostKey = `eh_${randomUUID().replaceAll("-", "")}`;
const bootId = randomUUID();
const storeId = randomUUID();
const { values } = parseArgs({ options: {
  "rpe-rewind": { type: "boolean" },
  "rpe-registration": { type: "boolean" },
  "release-dir": { type: "string" }, "third-host": { type: "boolean" }, "previous-release-dir": { type: "string" },
  "previous-web-directory": { type: "string" },
  "lose-https-acceptance": { type: "boolean" },
  "recover-https-acceptance-over-wss": { type: "boolean" },
  "runner-access-transition": { type: "boolean" },
  "workload-question": { type: "boolean" },
  "direct-coexistence-release": { type: "string" },
  "convert-direct": { type: "boolean" },
  "verify-checkpoint-placement": { type: "boolean" },
  "narrow-profile-release-dir": { type: "string" },
  "control-samples": { type: "string" },
  "control-mode": { type: "string" },
  "blackhole-wss": { type: "boolean" },
  "restore-workload-store": { type: "boolean" },
  "facade-probe-transition": { type: "boolean" },
  "third-host-https-only": { type: "boolean" },
  "concurrent-host-admission": { type: "boolean" },
  "lost-question-reply": { type: "string" },
  "incompatible-release-dir": { type: "string" },
  "browser-authorization-only": { type: "boolean" },
  "multi-window-transfers": { type: "boolean" },
  "scratch-inputs": { type: "boolean" },
  "remote-operational": { type: "boolean" },
} });
if (values["scratch-inputs"]) {
  assert(values["release-dir"] && Object.keys(values).length === 2,
    "Run --scratch-inputs with --release-dir as a separate installed qualification");
}
const verifyMultiWindowTransfers = values["multi-window-transfers"] === true;
const browserAuthorizationOnly = values["browser-authorization-only"] === true;
const browserOutputLimit = 4 * 1024 * 1024;
const browserDiagnostics: Buffer[] = [];
const browserUrls: string[] = [];
const proxyPaths: string[] = [];
const sensitiveValues = new Set<string>();

function observeBrowserPage(page: Page): void {
  page.on("request", (request) => {
    browserUrls.push(request.url());
    if (request.method() !== "POST") return;
    const path = new URL(request.url()).pathname;
    const sessionTag = request.headers()["x-maister-review-session"];
    if (sessionTag) sensitiveValues.add(sessionTag);
    if (path === "/settle" || path === "/api/me/host-authorization/decision") {
      const body = request.postDataJSON();
      const nonce = path === "/settle" ? body.nonce : body.decisionNonce;
      if (typeof nonce === "string" && nonce) sensitiveValues.add(nonce);
    }
  });
}

async function captureBrowserHistory(page: Page): Promise<void> {
  const session = await page.context().newCDPSession(page);
  try {
    const { entries } = await session.send("Page.getNavigationHistory");
    assert(entries.length > 0);
    for (const entry of entries) browserUrls.push(entry.url, entry.userTypedURL, entry.title);
    for (const cookie of await page.context().cookies()) {
      if (/^__Host-maister-host-(review|auth)-/u.test(cookie.name) && cookie.value)
        sensitiveValues.add(cookie.value);
    }
  } finally {
    await session.detach();
  }
}

function auditBrowserTransports(): void {
  assert(browserDiagnosticBytes <= browserOutputLimit, "The authorization diagnostic audit was truncated");
  assert(proxyPaths.some((path) => path === "/api/me/host-authorization/decision"));
  const outputs = [...browserUrls, ...proxyPaths, ...browserProcessArgs, Buffer.concat(browserDiagnostics).toString("utf8")];
  for (const value of sensitiveValues) {
    assert(value && !outputs.some((entry) => entry.includes(value) || entry.includes(encodeURIComponent(value))),
      "A protected value reached a captured browser, proxy or child process surface");
  }
}

const browserProcessArgs: string[] = [];
let browserDiagnosticBytes = 0;
const browserOwner = {
  sub: "browser-authorization-owner",
  email: "browser-authorization-owner@example.test",
  name: "Browser Authorization Owner",
  roles: ["member"],
  groups: [],
};
let browserIdp: StartedMockOidcIdp | undefined;
let browserCheckpoint = "fixture startup";
const questionRecovery = values["lost-question-reply"];
assert(!questionRecovery || values["workload-question"] && !values["narrow-profile-release-dir"] &&
  (questionRecovery === "wssToHttps" || questionRecovery === "httpsToWss"),
"Lost-acceptance recovery needs a question and a transport direction");
const thirdHostHttps = values["third-host-https-only"] === true;
const concurrentAdmission = values["concurrent-host-admission"] === true;
assert(!thirdHostHttps || values["third-host"], "The HTTPS-only case requires two prior occupied hosts");
assert(!concurrentAdmission || values["third-host"], "Concurrent admission requires the two one-slot peers");
const samplesPerMode = values["control-samples"] ? Number(values["control-samples"]) : 0;
const controlMode = values["control-mode"];
assert(!controlMode || samplesPerMode && (controlMode === "wss" || controlMode === "httpsPoll"),
  "Control mode requires a sample count and must be wss or httpsPoll");
assert(!values["control-samples"] || values["release-dir"] && !values["third-host"] &&
  Number.isSafeInteger(samplesPerMode) && samplesPerMode > 0 && samplesPerMode <= 50,
  "Control sampling requires an installed supervisor and 1 through 50 samples per mode");
assert(!values["rpe-rewind"] || (values["release-dir"] && !values["third-host"] && !browserAuthorizationOnly && !values["blackhole-wss"]),
  "The RPE entry checkpoint requires a single installed workload without --blackhole-wss");
assert(!values["third-host"] || values["release-dir"], "The third-supervisor case requires an installed release");
assert(
  !values["previous-release-dir"] ||
    values["third-host"] ||
    values["remote-operational"] ||
    browserAuthorizationOnly,
  "An in-place upgrade or predecessor check requires --third-host, --remote-operational, or browser authorization mode",
);
assert(!values["previous-web-directory"] || browserAuthorizationOnly, "The predecessor Web fixture requires browser authorization mode");
assert(!values["verify-checkpoint-placement"] || values["previous-release-dir"], "The checkpoint transition requires a previous release without checkpoints");
assert(!values["lose-https-acceptance"] || values["release-dir"], "An acceptance fault requires an installed release");
assert(!values["recover-https-acceptance-over-wss"] || values["lose-https-acceptance"] && !samplesPerMode,
  "WSS recovery needs the HTTPS acceptance fault outside the timing test");
assert(!values["runner-access-transition"] || values["release-dir"] && !values["third-host"], "A runner access transition requires one installed supervisor");
assert(!values["workload-question"] || values["release-dir"], "A workflow question requires an installed supervisor");
assert(!values["narrow-profile-release-dir"] || values["workload-question"], "A narrower profile requires a live workflow question");
assert(!values["direct-coexistence-release"] || values["third-host"] && !values["previous-release-dir"],
  "Mixed direct and outbound qualification needs the HTTPS partition-recovery case");
assert(!values["convert-direct"] || values["direct-coexistence-release"],
  "Direct conversion needs a populated direct predecessor");
assert(!values["blackhole-wss"] || values["release-dir"] && !values["third-host"],
  "The half-open WSS topology needs one installed supervisor");
assert(!values["restore-workload-store"] || values["release-dir"] && !values["third-host"],
  "The SQLite rewind scenario needs one installed supervisor");
assert(!values["facade-probe-transition"] || values["release-dir"] && !values["third-host"],
  "The façade egress scenario needs one installed supervisor");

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

async function proveWorkloadSocketOnly(path: string): Promise<void> {
  const socket = connect(path);
  try {
    await once(socket, "connect");
    assert.equal(socket.remoteAddress, undefined, "The installed workload listens on a private Unix socket");
  } finally {
    socket.destroy();
  }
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

function launch(args: readonly string[], env: NodeJS.ProcessEnv, executable = process.execPath, cwd?: string): ChildProcessWithoutNullStreams {
  const child = spawn(executable, args, { env, cwd, stdio: "pipe" });
  if (browserAuthorizationOnly) {
    captureBrowserProcess(child);
    child.stdout.on("data", captureBrowserDiagnostic);
  } else child.stderr.pipe(process.stderr, { end: false });
  return child;
}

function captureBrowserDiagnostic(chunk: Buffer): void {
  browserDiagnosticBytes += chunk.length;
  if (browserDiagnosticBytes <= browserOutputLimit) browserDiagnostics.push(chunk);
}

function captureBrowserProcess(child: ChildProcessWithoutNullStreams): void {
  browserProcessArgs.push(...child.spawnargs);
  child.stderr.on("data", captureBrowserDiagnostic);
}

async function startWeb(port: number, env: NodeJS.ProcessEnv, cwd?: string): Promise<ChildProcess> {
  const child = launch(["--import", "tsx", "server.ts"], { ...env, PORT: String(port) }, process.execPath, cwd);
  const ready = Promise.withResolvers<void>();
  const lines = createInterface({ input: child.stdout });
  lines.on("line", (line) => {
    if (line.includes("web-listening")) ready.resolve();
    if (browserAuthorizationOnly) return;
    if (
      /"msg":"[^"]*(?:launch|reservation|workspace|flow-driver|driver-yielded|Flow driver failed|runGraph top-level error|node action threw|workload output verification|flow-continuation-worker|HTTPS delivery refused|queued resume|node attempt|run-state transition|(?:node|action) failed|auto_retry|prompt-owner-poisoned|execution host relay|execution host lease renewal|execution host socket|execution host read reply rejected|runtime object content refused|runtime-object-content-read-busy|runtime object response refused|idle db connection lost)[^"]*"/u.test(line)
    )
      process.stdout.write(line + "\n");
  });
  child.once("exit", (code) => {
    lines.close();
    ready.reject(new Error(`Production Web exited before becoming ready (${code})`));
  });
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

const root = await mkdtemp(join(tmpdir(), "stage-d-"));
// A new delivery lease can be visible before the host acknowledges its project bindings.
async function waitForAppliedProjectGrant(
  db: Pool | Client,
  hostId: string,
  projectId: string,
  generation: string,
): Promise<void> {
  await expect.poll(async () => (await db.query(
    `SELECT g.binding_ack_generation::text AS generation
       FROM execution_host_project_grants g
       JOIN execution_host_delivery d ON d.host_id=g.host_id AND d.generation=g.binding_ack_generation
      WHERE g.host_id=$1 AND g.project_id=$2 AND g.revoked_at IS NULL
        AND g.binding_ack_action='install' AND g.applied_at IS NOT NULL
        AND d.closed_at IS NULL AND d.expires_at > statement_timestamp()`,
    [hostId, projectId],
  )).rows, { timeout: 15_000 }).toEqual([{ generation }]);
}

const database = await startMainAndBrainPostgresTestDb({ databaseName: "stage_d_replicas" });
let previousDatabase: typeof database | undefined;
const servers: Server[] = [];
const children: ChildProcess[] = [];
const sockets = new Set<Duplex>();
let browser: Browser | undefined;
async function qualifyBetweenReplicas(): Promise<string> {
  await seedAdmin(database.db);
  const installed = values["release-dir"] ? await prepareInstalledRun(database, root, resolve(values["release-dir"]), hostKey) : null;
  const probeTasks = installed && samplesPerMode ? await seedControlQualificationTasks(database, root, installed.fixture, samplesPerMode) : [];
  const controlBulk = createQualificationBulkGate();
  const controlSamples: ControlSample[] = [];
  const supervisorPackageVersion = verifyMultiWindowTransfers && !installed
    ? (JSON.parse(await readFile(join(process.cwd(), "../supervisor/package.json"), "utf8")) as { version: string }).version
    : null;
  const version = installed?.manifest.release ?? supervisorPackageVersion ?? "stage-d-replica-fixture";
  const cronToken = values["narrow-profile-release-dir"] || values["scratch-inputs"] || values["rpe-registration"] || values["third-host"] || samplesPerMode
    ? randomBytes(32).toString("base64url")
    : undefined;
  const cert = join(root, "certificate.pem");
  const key = join(root, "key.pem");
  await exec("openssl", [
    "req",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-days",
    "1",
    "-subj",
    `/CN=${hostname}`,
    "-addext",
    `subjectAltName=DNS:${hostname},IP:127.0.0.1`,
    "-keyout",
    key,
    "-out",
    cert,
  ]);
  const registration =
    values["rpe-registration"] && installed && installed.env.HOME
      ? await registrationSource(
          root,
          installed.fixture.repo,
          installed.env.HOME,
          cert,
          key,
          "wss",
        )
      : null;
  if (values["rpe-registration"])
    assert(registration, "Project registration needs an installed release");
  if (registration) servers.push(registration.server);
  const pollSource = registration && installed && installed.env.HOME
    ? await registrationSource(root, installed.fixture.repo, installed.env.HOME, cert, key, "httpsPoll")
    : null;
  if (pollSource) servers.push(pollSource.server);
  const [firstPort, secondPort, unusedDirectPort] = await Promise.all([
    freePort(),
    freePort(),
    freePort(),
  ]);
  const directOrigin = `http://127.0.0.1:${unusedDirectPort}`;
  const directTaskTitle = "Run on the retained direct supervisor";
  let directProject: { id: string; hostKey: string; buildId: string; artifact: InstalledHost; process: ChildProcess } | undefined;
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
    directProject = { id, hostKey: directHostKey, buildId: artifact.manifest.buildId, artifact, process: direct };
  }
  if (browserAuthorizationOnly) browserIdp = await startMockOidcIdp(browserOwner);
  const webEnvironment: NodeJS.ProcessEnv = {
    ...process.env, NODE_ENV: "production", AUTH_URL: origin, AUTH_TRUST_HOST: "true",
    AUTH_SECRET: randomBytes(32).toString("base64url"), DB_URL: database.databaseUrl,
    MAISTER_WEB_BIND_ADDRESS: "127.0.0.1", MAISTER_RUNTIME_ROOT: join(root, "web"),
    MAISTER_WORKTREES_ROOT: join(root, "web-worktrees"), MAISTER_REPOS_ROOT: join(root, "web-repos"),
    MAISTER_LOCAL_PACKAGES_ROOT: join(root, "web-local-packages"),
    MAISTER_EVALUATION_EVIDENCE_ROOT: join(root, "web-evaluation-evidence"),
    MAISTER_SUPERVISOR_URL: directOrigin,
    // A cron token alone selects external ticks. Placement and Scratch rely
    // on periodic receipt recovery. Compatibility drives its own fault windows.
    ...(cronToken ? { MAISTER_CRON_TOKEN: cronToken } : {}),
    ...(values["narrow-profile-release-dir"]
      ? { MAISTER_SCHEDULER_TIMER_ENABLED: "false" }
      : values["scratch-inputs"] || concurrentAdmission
        ? { MAISTER_SCHEDULER_TIMER_ENABLED: "true" }
        : {}),
    ...(directProject ? {
      MAISTER_SELECTED_EXECUTION_HOST_KEY: directProject.hostKey,
      MAISTER_SELECTED_EXECUTION_HOST_PROJECT_IDS: JSON.stringify([directProject.id]),
      MAISTER_SELECTED_EXECUTION_HOST_MAX_CONCURRENT_RUNS: "1",
    } : {}),
    ...(browserIdp ? {
      MAISTER_AUTH_PROVIDERS: JSON.stringify([{
        id: "browser-fixture", kind: "oidc", name: "Fixture Identity Provider",
        issuer: browserIdp.issuer, clientId: browserIdp.clientId, clientSecret: browserIdp.clientSecret,
        allowInsecureHttp: true, provisioningMode: "auto_active", linkByEmail: "verified_only",
        roleSyncMode: "sync_on_login", roleClaims: ["realm_access.roles"],
        roleMap: { member: ["member"] }, requireMappedRole: true, defaultRole: "viewer",
      }]),
    } : {}),
    MAISTER_DEFAULT_PACKAGE_SOURCES: "", NEXT_TELEMETRY_DISABLED: "1",
  };
  const first = await startWeb(firstPort, webEnvironment);
  children.push(first);
  const second = await startWeb(secondPort, webEnvironment);
  children.push(second);

  let upgradePort = firstPort;
  let apiPort = secondPort;
  let browserCompletionDropped = false;
  let dropBrowserRecovery = false;
  let completingConnector: ChildProcess | undefined;
  let denyUpgrade = false;
  let interruptedScratchWindow = false;
  let denyFacadeProbe = Boolean(values["facade-probe-transition"]);
  let firstUpgradeRefusalAt: number | undefined;
  const controlTunnels = new Set<() => void>();
  let blackholeUpgradeAttempts = 0;
  let halfOpenSince: number | undefined;
  const pollCounts = { batches: 0, empty: 0, refused: 0, outstanding: 0 };
  let loseAcceptanceSession: { session_id: string; generation: string } | undefined;
  const lostAcceptances: { correlationId: string; sessionId: string; generation: string }[] = [];
  const acceptanceDropped = Promise.withResolvers<void>();
  let questionAcceptanceTarget: { host_id: string; session_id: string; generation: string; gateway_id: string;
    mode: string; boot_id: string; store_id: string } | undefined;
  const questionAcceptanceDropped = Promise.withResolvers<string>();
  let droppedQuestionCommandId: string | undefined;
  const sessionRefusals: number[] = [];
  const lostGitReplies: { mode: string; id: string; correlationId: string }[] = [];
  const dropGitAcceptance = (value: unknown, mode: "wss" | "httpsPoll"): boolean => {
    if (!values["rpe-rewind"] || !value || typeof value !== "object" || !("payload" in value) ||
      !value.payload || typeof value.payload !== "object" || !("operation" in value.payload) ||
      value.payload.operation !== "sendWorkspaceGitCommand") return false;
    const reply = readWssReply(value);
    if (reply.payload.result.status !== 202) return false;
    const body = reply.payload.result.body;
    assert(body && typeof body === "object" && "commandId" in body && typeof body.commandId === "string");
    const prior = lostGitReplies.find((item) => item.mode === mode);
    if (prior && prior.correlationId !== reply.correlationId) return false;
    lostGitReplies.push({ mode, id: body.commandId, correlationId: reply.correlationId });
    return true;
  };
  let relayQuestionConnection = false;
  const relay = new WebSocketServer({ noServer: true, maxPayload: HOST_CONTROL_MAX_BYTES, autoPong: false });
  const attachments = new WeakMap<IncomingMessage, string>();
  relay.on("headers", (reply, request) => {
    const attachment = attachments.get(request);
    assert(attachment, "Web must attest the upstream WSS attachment before the proxy switches protocols");
    reply.push(`X-Maister-Attachment-Id: ${attachment}`);
  });
  const questionAcceptance = (value: unknown): string | undefined => {
    if (!questionAcceptanceTarget || value === null || typeof value !== "object" || !("payload" in value) ||
      value.payload === null || typeof value.payload !== "object" || !("operation" in value.payload) ||
      value.payload.operation !== "sendWorkspacePreparation") return undefined;
    const reply = readWssReply(value);
    if (reply.payload.result.status !== 202) return undefined;
    const originalLease = reply.sessionId === questionAcceptanceTarget.session_id &&
      reply.generation === questionAcceptanceTarget.generation;
    if (!originalLease && !droppedQuestionCommandId) return undefined;
    const body = reply.payload.result.body;
    assert(body && typeof body === "object" && "commandId" in body && typeof body.commandId === "string");
    // The connector may renew its lease before teardown. Hold the same reply until the transport switch.
    return !droppedQuestionCommandId || body.commandId === droppedQuestionCommandId ? body.commandId : undefined;
  };
  const dropQuestionAcceptance = (commandId: string): void => {
    droppedQuestionCommandId = commandId;
    questionAcceptanceDropped.resolve(commandId);
  };
  const requested = { otherReplica: 0, upgrade: 0 };
  const headers = { host: hostname, "x-forwarded-host": hostname, "x-forwarded-proto": "https" };
  const forward = (incoming: IncomingMessage, response: ServerResponse, body?: Buffer): void => {
    requested.otherReplica += 1;
    if (incoming.url === deliveryRequestPaths.receive) {
      pollCounts.outstanding++;
      response.once("close", () => { pollCounts.outstanding--; });
    }
    const upstream = upstreamRequest({
      hostname: "127.0.0.1", port: apiPort, method: incoming.method, path: incoming.url,
      headers: { ...incoming.headers, ...headers },
    });
    upstream.on("response", (reply) => {
      if (browserAuthorizationOnly && !browserCompletionDropped &&
          incoming.url === "/api/execution-host/v1/browser/complete" && reply.statusCode === 201) {
        browserCompletionDropped = true;
        completingConnector?.kill("SIGKILL");
        reply.resume();
        response.destroy();
        return;
      }
      if (dropBrowserRecovery && incoming.url === "/api/execution-host/v1/browser/status" && reply.statusCode === 200) {
        dropBrowserRecovery = false;
        reply.resume();
        response.destroy();
        return;
      }
      if (incoming.url === deliveryRequestPaths.receive) {
        if (reply.statusCode === 204) pollCounts.empty++;
        else if (reply.statusCode === 200) pollCounts.batches++;
        else pollCounts.refused++;
      }
      if (incoming.url === "/api/execution-host/v1/sessions" && (reply.statusCode === 403 || reply.statusCode === 426))
        sessionRefusals.push(reply.statusCode);
      response.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(response);
    });
    upstream.on("error", () => response.destroy());
    if (body) upstream.end(body);
    else incoming.pipe(upstream);
    response.once("close", () => upstream.destroy());
  };
  const tls = httpsServer({ cert: await readFile(cert), key: await readFile(key) }, (incoming, response) => {
    if (browserAuthorizationOnly && incoming.url) proxyPaths.push(incoming.url);
    if (denyFacadeProbe && incoming.url === deliveryRequestPaths.facadeProbe) {
      incoming.resume();
      response.writeHead(502).end();
      return;
    }
    if (samplesPerMode && incoming.method === "HEAD" && incoming.url === "/__stage_d_rtt") {
      response.writeHead(204).end();
      return;
    }
    if (incoming.method === "PUT" && incoming.url?.startsWith("/api/execution-host/v1/transfers/") &&
      incoming.headers["content-length"] === String(MAX_OBJECT_RESPONSE_BYTES))
      controlBulk.observe(incoming);
    const target = loseAcceptanceSession;
    if ((!target && !values["rpe-rewind"] && !(questionRecovery === "httpsToWss" && questionAcceptanceTarget)) || incoming.url !== deliveryRequestPaths.send) {
      forward(incoming, response);
      return;
    }
    void readFaultProxyBody(incoming).then((body) => {
      const { frames, sessionId, generation } = JSON.parse(body.toString("utf8")) as {
        frames: unknown[]; sessionId: string; generation: string;
      };
      if (frames.some((frame) => dropGitAcceptance(frame, "httpsPoll"))) {
        response.destroy();
        return;
      }
      const questionCommand = questionRecovery === "httpsToWss" ? frames.map(questionAcceptance).find(Boolean) : undefined;
      if (questionCommand) {
        response.destroy();
        dropQuestionAcceptance(questionCommand);
        return;
      }
      if (!target) {
        forward(incoming, response, body);
        return;
      }
      const acceptance = frames.map(readWssReply).find((reply) => reply.sessionId === target.session_id &&
        reply.generation === target.generation &&
        reply.payload.operation === "sendWorkspaceWorkload" && reply.payload.result.status === 202);
      if (!acceptance) {
        if (values["recover-https-acceptance-over-wss"] && lostAcceptances.length > 0 &&
          sessionId === target.session_id && generation === target.generation) {
          response.destroy();
          return;
        }
        forward(incoming, response, body);
        return;
      }
      lostAcceptances.push({
        correlationId: acceptance.correlationId, sessionId: acceptance.sessionId, generation: acceptance.generation,
      });
      response.destroy();
      if (lostAcceptances.length === 2) acceptanceDropped.resolve();
    }).catch((error: unknown) => {
      console.error("Fault proxy failed to read a bounded HTTPS reply", error);
      response.destroy();
    });
  });
  tls.on("upgrade", (incoming, socket, head) => {
    requested.upgrade += 1;
    const control = incoming.headers["sec-websocket-protocol"] === EXECUTION_HOST_CONTROL_PROTOCOL;
    // Only the new control connection needs a refusal when another enrolled
    // peer is still opening WSS data sockets on this proxy.
    if (
      denyUpgrade &&
      (control ||
        (!questionRecovery &&
          !values["scratch-inputs"] &&
          !values["remote-operational"]))
    ) {
      firstUpgradeRefusalAt ??= performance.now();
      if (halfOpenSince !== undefined) {
        blackholeUpgradeAttempts += 1;
        if (blackholeUpgradeAttempts === 2) {
          socket.destroy();
          return;
        }
        if (blackholeUpgradeAttempts >= 3) {
          socket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
          return;
        }
      }
      const body = "<html><body>Upgrade refused by policy</body></html>";
      socket.end(`HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Type: text/html\r\nContent-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
      return;
    }
    if (relayQuestionConnection && control) {
      const forwarded = Object.fromEntries(Object.entries({ ...incoming.headers, ...headers }).filter(([name]) =>
        !name.startsWith("sec-websocket-") && name !== "connection" && name !== "upgrade"));
      const backend = new WebSocket(`ws://127.0.0.1:${upgradePort}${incoming.url}`, EXECUTION_HOST_CONTROL_PROTOCOL,
        { headers: forwarded, maxPayload: HOST_CONTROL_MAX_BYTES, autoPong: false });
      socket.once("close", () => backend.terminate());
      backend.once("error", () => socket.destroy());
      backend.once("close", () => socket.destroy());
      backend.once("upgrade", (reply) => {
        const attachment = reply.headers["x-maister-attachment-id"];
        if (typeof attachment !== "string") {
          socket.destroy(new Error("Missing upstream WSS attachment ID"));
          return;
        }
        attachments.set(incoming, attachment);
      });
      backend.once("open", () => relay.handleUpgrade(incoming, socket, head, (device) => {
        device.once("error", () => backend.terminate());
        backend.on("ping", (data) => device.ping(data));
        device.on("pong", (data) => backend.pong(data));
        backend.on("message", (bytes, binary) => device.send(bytes, { binary }));
        device.on("message", (bytes, binary) => {
          const frame = !binary ? JSON.parse(bytes.toString()) : undefined;
          if (dropGitAcceptance(frame, "wss")) return;
          const commandId = questionAcceptance(frame);
          if (commandId) {
            denyUpgrade = true;
            device.terminate();
            backend.terminate();
            dropQuestionAcceptance(commandId);
            return;
          }
          if (backend.readyState === WebSocket.OPEN) backend.send(bytes, { binary });
        });
      }));
      return;
    }
    let blackholed = false;
    const backend = connect(upgradePort, "127.0.0.1", () => {
      const forwarded = { ...incoming.headers, ...headers };
      backend.write([
        `${incoming.method} ${incoming.url} HTTP/1.1`,
        ...Object.entries(forwarded).flatMap(([name, value]) => value === undefined ? [] : [`${name}: ${value}`]),
        "", "",
      ].join("\r\n"));
      backend.write(head);
      backend.pipe(socket);
      if (incoming.headers["sec-websocket-protocol"] === OBJECT_DATA_PROTOCOL) {
        controlBulk.observe(socket);
        // Interrupt the first large upload after the workload has received
        // part of the window. Leave its control lease and the HTTPS peer up.
        if (values["scratch-inputs"] && !interruptedScratchWindow) {
          backend.on("data", () => {
            if (interruptedScratchWindow || backend.bytesRead < 1024 * 1024) return;
            interruptedScratchWindow = true;
            backend.destroy();
            socket.destroy();
          });
        }
      }
      socket.pipe(backend);
    });
    const blackhole = (): void => {
      blackholed = true;
      backend.unpipe(socket).resume();
      socket.unpipe(backend).resume();
    };
    if (control) controlTunnels.add(blackhole);
    backend.on("error", () => { if (!blackholed) socket.destroy(); });
    socket.on("error", () => backend.destroy());
    socket.once("close", () => {
      controlTunnels.delete(blackhole);
      backend.destroy();
    });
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
  const timingAgent = new Agent({ ca: await readFile(cert), keepAlive: true,
    proxyEnv: { ...process.env, HTTPS_PROXY: proxyUrl, NO_PROXY: "" } });
  tls.once("close", () => timingAgent.destroy());
  async function sampleRtt(): Promise<number> {
    const started = performance.now();
    await new Promise<void>((resolve, reject) => {
      const request = httpsRequest(new URL("/__stage_d_rtt", origin), {
        method: "HEAD", agent: timingAgent, signal: AbortSignal.timeout(2000),
      }, (response) => {
        response.resume();
        if (response.statusCode === 204) resolve();
        else reject(new Error(`The qualification RTT probe returned ${response.statusCode}`));
      });
      request.once("error", reject);
      request.end();
    });
    return performance.now() - started;
  }

  browser = await chromium.launch({ proxy: {
    server: proxyUrl,
    ...(browserAuthorizationOnly ? { bypass: "127.0.0.1,localhost" } : {}),
  } });
  async function signIn(page: Page, account = WORKER_ADMIN): Promise<void> {
    await page.goto("/login");
    await page.locator('input[name="email"]').fill(account.email);
    await page.locator('input[name="password"]').fill(account.password);
    await page.locator('form button[type="submit"]').click();
    await page.waitForURL((url) => url.pathname !== "/login");
  }
  const context = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: origin });
  const page = await context.newPage();
  const requestRecovery = async (): Promise<void> => {
    assert(cronToken);
    const sweep = await page.request.post("/api/cron/gc", { headers: { "X-Maister-Cron-Token": cronToken } });
    assert([200, 202].includes(sweep.status()), await sweep.text());
  };
  if (browserAuthorizationOnly) observeBrowserPage(page);
  await signIn(page);
  if (browserAuthorizationOnly) {
    browserCheckpoint = "policy and connector discovery";
    await page.goto("/connect-computer");
    await page.getByText("Personal registration is unavailable. Ask an instance administrator or use an invitation.", { exact: true }).waitFor();
    const enabled = await page.request.put("/api/admin/execution-hosts/personal-registration", {
      headers: { origin, "if-match": '"1"', "sec-fetch-site": "same-origin" }, data: { enabled: true },
    });
    assert.equal(enabled.status(), 200, "Fixture administrator enables browser registration once");
    const connectorDirectory = join(root, "browser-connector");
    const socketPath = join(root, "browser-workload.sock");
    await mkdir(connectorDirectory, { mode: 0o700 });
    const workload = httpServer((request, response) => {
      response.setHeader("content-type", "application/json");
      if (request.url === "/_workload/identity") response.end(JSON.stringify({ hostKey, bootId, storeId }));
      else if (request.url === "/diagnostics?refresh=1")
        response.end(JSON.stringify({ status: "ready", version, checkedAt: new Date().toISOString(), adapters: [], envRefs: [] }));
      else response.writeHead(404).end("{}");
    });
    await listen(workload, socketPath);
    servers.push(workload);
    const connectorEnvironment = {
      ...process.env, NODE_EXTRA_CA_CERTS: cert, HTTPS_PROXY: proxyUrl, NO_PROXY: "",
      MAISTER_CONNECTOR_STATE_DIRECTORY: connectorDirectory, MAISTER_WORKLOAD_SOCKET: socketPath,
    };
    const connectorArgs = installed
      ? ["--use-env-proxy", installed.main]
      : ["--use-env-proxy", "--import", "tsx", resolve("../supervisor/src/main.ts")];
    async function invokeBrowser(command: "browser-begin" | "browser-bind" | "browser-cancel" | "browser-step" | "prepare-start",
      options: { input?: unknown; refusal?: string; crashOnCompletion?: true } = {}) {
      const { input, refusal, crashOnCompletion } = options;
      const args = command === "prepare-start" ? [] : ["initial"];
      if (command === "browser-begin" && input !== undefined) args.push("desktop");
      const child = spawn(process.execPath, [
        ...connectorArgs, "--connector-cli", command, origin, ...args,
      ], { env: connectorEnvironment, stdio: ["pipe", "pipe", "pipe"] });
      captureBrowserProcess(child);
      children.push(child);
      if (crashOnCompletion) completingConnector = child;
      const exited = once(child, "exit");
      let diagnostic = "";
      child.stderr.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-4096); });
      child.stdin.end(input !== undefined ? JSON.stringify(input) : undefined);
      const chunks: Buffer[] = [];
      let bytes = 0;
      for await (const chunk of child.stdout) {
        bytes += chunk.length;
        assert(bytes <= 4096, "The private connector response is bounded");
        chunks.push(chunk);
      }
      const [exit, signal] = await exited;
      if (crashOnCompletion) {
        completingConnector = undefined;
        assert.equal(signal, "SIGKILL", "The connector stopped before receiving the successful reply");
        return;
      }
      if (refusal) {
        assert(exit !== 0 && diagnostic.includes(refusal) && diagnostic.includes("--invitation-stdin"), "The connector explained the compatible enrollment alternative");
        return;
      }
      assert.equal(exit, 0, `${command} succeeded against the disposable Web origin`);
      return JSON.parse(Buffer.concat(chunks).toString("utf8"));
    }
    const previousWebDirectory = values["previous-web-directory"];
    const previousRelease = values["previous-release-dir"];
    const mixedVersionEvidence: { oldWebBuild?: string; previousArtifactRevision?: string; newCliInvitationOnOldWeb?: boolean;
      previousReaderPreservedBrowserIdentity?: boolean } = {};
    async function enrollWithInvitation(
      adminPage: Page, target: typeof database, cli: string[], witness: string,
    ): Promise<void> {
      browserCheckpoint = `${witness} invitation fixture startup`;
      const witnessStore = randomUUID();
      const witnessHost = `eh_${randomUUID().replaceAll("-", "")}`;
      const witnessSocket = join(root, `${witness}.sock`);
      const witnessDirectory = join(root, witness);
      await mkdir(witnessDirectory, { mode: 0o700 });
      const witnessWorkload = httpServer((request, response) => {
        response.setHeader("content-type", "application/json");
        if (request.url === "/_workload/identity") response.end(JSON.stringify({ hostKey: witnessHost, bootId, storeId: witnessStore }));
        else response.writeHead(404).end("{}");
      });
      await listen(witnessWorkload, witnessSocket);
      servers.push(witnessWorkload);
      browserCheckpoint = `${witness} invitation issuance`;
      const issue = await adminPage.request.post("/api/admin/execution-hosts/invitations", {
        headers: { origin }, data: { label: "Mixed-version fixture", owner: { kind: "instance" } },
      });
      assert.equal(issue.status(), 201);
      const { invitation } = await issue.json();
      browserCheckpoint = `${witness} invitation redemption`;
      const connector = launch([...cli, "--connector-cli", "enroll",
        "--instance", origin, "--invitation-stdin", "--slots", "1"], {
        ...connectorEnvironment, MAISTER_CONNECTOR_STATE_DIRECTORY: witnessDirectory, MAISTER_WORKLOAD_SOCKET: witnessSocket,
      });
      children.push(connector);
      connector.stdout.resume();
      const exit = once(connector, "exit");
      connector.stdin.end(invitation + "\n");
      assert.equal((await exit)[0], 0, "The mixed-version pairing retained the standard-input invitation flow");
      const enrolled = await target.pool.query("SELECT 1 FROM execution_host_enrollments WHERE store_id=$1", [witnessStore]);
      assert.equal(enrolled.rowCount, 1);
    }
    if (previousWebDirectory) {
      browserCheckpoint = "predecessor Web startup";
      // The production journal fence rejects older binaries over a newer schema.
      // Apply the exact predecessor's journal to its own disposable database.
      previousDatabase = await startMainAndBrainPostgresTestDb(
        { databaseName: "stage_d_browser_predecessor" }, resolve(previousWebDirectory, "lib/db"),
      );
      const legacyPort = await freePort();
      const legacyWeb = await startWeb(legacyPort, {
        ...webEnvironment, DB_URL: previousDatabase.databaseUrl,
        AUTH_SECRET: randomBytes(32).toString("base64url"),
        MAISTER_RUNTIME_ROOT: join(root, "previous-web"),
        MAISTER_WORKTREES_ROOT: join(root, "previous-worktrees"),
        MAISTER_REPOS_ROOT: join(root, "previous-repos"),
        MAISTER_LOCAL_PACKAGES_ROOT: join(root, "previous-local-packages"),
        MAISTER_EVALUATION_EVIDENCE_ROOT: join(root, "previous-evaluation-evidence"),
      }, resolve(previousWebDirectory));
      children.push(legacyWeb);
      apiPort = legacyPort;
      browserCheckpoint = "unsupported browser discovery on predecessor Web";
      await invokeBrowser("browser-begin", { refusal: "This Web version does not support browser authorization." });
      browserCheckpoint = "state after unsupported browser discovery";
      assert.equal((await invokeBrowser("prepare-start")).enrollment, "unenrolled");
      browserCheckpoint = "predecessor Web administrator sign-in";
      await seedAdmin(previousDatabase.db);
      const legacyContext = await browser.newContext({ ignoreHTTPSErrors: true, baseURL: origin });
      const legacyPage = await legacyContext.newPage();
      observeBrowserPage(legacyPage);
      await signIn(legacyPage);
      await enrollWithInvitation(legacyPage, previousDatabase, connectorArgs, "new-cli");
      await captureBrowserHistory(legacyPage);
      await legacyContext.close();
      apiPort = secondPort;
      mixedVersionEvidence.newCliInvitationOnOldWeb = true;
      mixedVersionEvidence.oldWebBuild = (await readFile(join(previousWebDirectory, ".next/BUILD_ID"), "utf8")).trim();
    }
    const predecessor = previousRelease ? await readInstalledHostArtifact(resolve(previousRelease)) : undefined;
    if (predecessor) {
      browserCheckpoint = "previous CLI invitation on the current Web";
      await enrollWithInvitation(page, database, ["--use-env-proxy", predecessor.main], "old-cli");
      mixedVersionEvidence.previousArtifactRevision = predecessor.manifest.revision;
    }
    const rejectedPresentation = await invokeBrowser("browser-begin");
    assert.equal(rejectedPresentation.state, "present");
    browserCheckpoint = "E2E-HBA-09 credentials sign-in continuation with enforced password change";
    const member = await seedMember(database.db);
    await database.pool.query("UPDATE users SET must_change_password=true WHERE id=$1", [member]);
    const credentialsContext = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
    const credentialsPage = await credentialsContext.newPage();
    observeBrowserPage(credentialsPage);
    await credentialsPage.goto("/connect-computer");
    await credentialsPage.waitForURL((url) => url.pathname === "/login");
    await credentialsPage.locator('input[name="email"]').fill(WORKER_MEMBER.email);
    await credentialsPage.locator('input[name="password"]').fill(WORKER_MEMBER.password);
    await credentialsPage.locator('form button[type="submit"]').click();
    await credentialsPage.waitForURL((url) => url.pathname === "/change-password");
    const replacementPassword = randomBytes(24).toString("base64url");
    await credentialsPage.locator('input[name="password"]').fill(replacementPassword);
    await credentialsPage.locator('input[name="confirm"]').fill(replacementPassword);
    await credentialsPage.locator('form button[type="submit"]').click();
    await credentialsPage.waitForURL((url) => url.pathname === "/connect-computer");
    browserCheckpoint = "OIDC sign-in continuation";
    const ownerContext = await browser.newContext({ baseURL: origin, ignoreHTTPSErrors: true });
    const signInPage = await ownerContext.newPage();
    observeBrowserPage(signInPage);
    const flow = randomBytes(32).toString("base64url");
    await signInPage.goto(`/connect-computer?flow=${flow}`);
    await signInPage.waitForURL((url) => url.pathname === "/login");
    assert(browserIdp);
    browserIdp.setPersona({ ...browserOwner, roles: [] });
    await signInPage.locator('button[data-provider-id="browser-fixture"]').click();
    await signInPage.waitForURL((url) => url.pathname === "/login" && url.searchParams.has("error"));
    browserIdp.setPersona(browserOwner);
    await signInPage.locator('button[data-provider-id="browser-fixture"]').click();
    await signInPage.waitForURL((url) => url.pathname === "/connect-computer" && url.searchParams.get("flow") === flow);
    async function enterCode(reviewPage: Page, code: string): Promise<void> {
      await reviewPage.goto("/connect-computer");
      await reviewPage.getByLabel("Confirmation code", { exact: true }).fill(code);
      await reviewPage.getByRole("button", { name: "Continue", exact: true }).click();
      await reviewPage.getByRole("button", { name: "Connect computer", exact: true }).waitFor();
    }
    async function verifyStaleTab(staleTab: Page, code: string): Promise<void> {
      browserCheckpoint = "sign in as another account in a second tab";
      const input = staleTab.getByLabel("Confirmation code", { exact: true });
      await input.waitFor();
      const switchTab = await staleTab.context().newPage();
      observeBrowserPage(switchTab);
      await switchTab.goto("/api/auth/session-invalidated?reason=none");
      await signIn(switchTab);
      await captureBrowserHistory(switchTab);
      await switchTab.close();

      browserCheckpoint = "shared browser session changed before first claim";
      await staleTab.bringToFront();
      assert.equal(new URL(staleTab.url()).pathname, "/connect-computer");
      await input.fill(code);
      const [response] = await Promise.all([
        staleTab.waitForResponse((reply) => new URL(reply.url()).pathname === "/api/me/host-authorization/review"),
        staleTab.getByRole("button", { name: "Continue", exact: true }).click(),
      ]);
      assert.equal(response.status(), 403);
      await expect(staleTab.getByRole("button", { name: "Connect computer", exact: true })).toHaveCount(0);
      await captureBrowserHistory(staleTab);
    }
    await verifyStaleTab(credentialsPage, rejectedPresentation.userCode);
    await credentialsPage.reload();
    browserCheckpoint = "E2E-EDGE-HBA-06 wrong account cannot take a claimed request";
    await enterCode(signInPage, rejectedPresentation.userCode);
    await credentialsPage.getByLabel("Confirmation code", { exact: true }).fill(rejectedPresentation.userCode);
    await credentialsPage.getByRole("button", { name: "Continue", exact: true }).click();
    await credentialsPage.getByText("This authorization is unavailable. Check the code and account, or start again.", { exact: true }).waitFor();
    await signInPage.getByRole("button", { name: "Cancel", exact: true }).click();
    await signInPage.getByText("Authorization was rejected.", { exact: true }).waitFor();
    assert.deepEqual(await invokeBrowser("browser-step"), { state: "terminal", reason: "authorization_rejected" });
    const rejectedEnrollments = await database.pool.query(
      "SELECT 1 FROM execution_host_enrollments WHERE store_id=$1", [storeId],
    );
    assert.equal(rejectedEnrollments.rowCount, 0);
    browserCheckpoint = "wrong account sign-out and restart";
    const switchPresentation = await invokeBrowser("browser-begin");
    assert.equal(switchPresentation.state, "present");
    await enterCode(credentialsPage, switchPresentation.userCode);
    await credentialsPage.getByRole("button", { name: "Wrong account?", exact: true }).click();
    await credentialsPage.getByText("Cancel this request, sign out, and restart authorization with the account that should own the computer.", { exact: true }).waitFor();
    await credentialsPage.getByRole("button", { name: "Cancel", exact: true }).click();
    await credentialsPage.locator("main").getByRole("button", { name: "Sign out", exact: true }).click();
    await credentialsPage.waitForURL((target) => target.pathname === "/login");
    assert(!(await credentialsPage.locator("body").innerText()).includes(switchPresentation.userCode));
    assert.deepEqual(await invokeBrowser("browser-step"), { state: "terminal", reason: "authorization_rejected" });
    await captureBrowserHistory(credentialsPage);
    await credentialsContext.close();
    await captureBrowserHistory(signInPage);
    await signInPage.close();
    browserCheckpoint = "backchannel logout before desktop review";
    const sid = browserIdp.getLastSid();
    assert(sid);
    const logout = await browserIdp.sendBackchannelLogout(
      "http://127.0.0.1:" + firstPort + "/api/auth/oidc/backchannel-logout/browser-fixture",
      { sub: browserOwner.sub, sid },
    );
    assert.equal(logout.status, 200);
    browserCheckpoint = "E2E-HBA-10 default browser handoff";
    assert(process.platform === "darwin" || process.platform === "linux", "The disposable browser fixture requires a POSIX socket verifier");
    const peer = installed ? join(resolve(values["release-dir"]!), "runtime", "maister-browser-peer") : join(root, "browser-peer");
    if (!installed) await exec("cc", ["-Wall", "-Wextra", "-Werror", resolve(`../deploy/maister-browser-peer-${process.platform}.c`), "-o", peer]);
    let peerVerified: boolean | undefined;
    const desktop = await createSupervisorBrowserHandoff(origin, async (socket: Socket) => {
      peerVerified = await verifyPosixBrowserPeer(peer, socket);
      return peerVerified;
    }, AbortSignal.timeout(30_000));
    for (const value of [rejectedPresentation.userCode, switchPresentation.userCode, replacementPassword]) sensitiveValues.add(value);
    let approvalCode: string;
    const ownerPage = await ownerContext.newPage();
    observeBrowserPage(ownerPage);
    const handoffStages = new Map([
      ["/start", "desktop launch"],
      ["/host-authorization", "Web bootstrap"],
      ["/api/host-authorization/candidate", "browser candidate"],
      ["/return", "desktop callback"],
      ["/settle", "desktop binding"],
    ]);
    const reportHandoff = (response: BrowserResponse): void => {
      const stage = handoffStages.get(new URL(response.url()).pathname);
      if (stage) browserCheckpoint = `E2E-HBA-10 ${stage} HTTP ${response.status()}`;
      if (stage === "desktop launch" && response.status() === 403) browserCheckpoint += ` peer ${peerVerified ?? "unchecked"}`;
    };
    const boundReview = ownerPage.waitForResponse((response) =>
      response.url() === `${origin}/api/me/host-authorization/review`).catch(() => null);
    ownerPage.on("response", reportHandoff);
    try {
      const presentation = await invokeBrowser("browser-begin", { input: desktop.attachment });
      assert.equal(presentation.state, "present");
      approvalCode = presentation.userCode;
      sensitiveValues.add(approvalCode);
      const attached = await desktop.present(presentation.publicLaunchRef,
        async (url: string) => {
          const launch = await ownerPage.goto(url, { waitUntil: "commit" });
          assert(launch?.ok(), "The browser opened the desktop entry");
        },
        async (candidate: string) => { assert.deepEqual(await invokeBrowser("browser-bind", { input: candidate }), { state: "bound" }); });
      assert(attached, "Disposable browser completed the accepted loopback handoff");
    } finally {
      ownerPage.off("response", reportHandoff);
      desktop.close();
    }
    browserCheckpoint = "bound desktop review through revoked OIDC sign in";
    await ownerPage.waitForURL((url) => url.pathname === "/login" &&
      Boolean(url.searchParams.get("callbackUrl")?.startsWith("/connect-computer?flow=")));
    await captureBrowserHistory(ownerPage);
    await ownerPage.locator('button[data-provider-id="browser-fixture"]').click();
    browserCheckpoint = "automatic browser review request";
    const boundResponse = await boundReview;
    assert(boundResponse, "The attached browser requests the bound review");
    browserCheckpoint = `automatic browser review HTTP ${boundResponse.status()}`;
    assert(boundResponse.ok());
    browserCheckpoint = "explicit browser approval";
    const connectButton = ownerPage.getByRole("button", { name: "Connect computer", exact: true });
    await connectButton.waitFor();
    await expect(connectButton).not.toBeFocused();
    await expect(connectButton).toBeEnabled();
    assert(approvalCode && (await ownerPage.locator("main").innerText()).includes(approvalCode), "The reviewed code matches the initiating terminal");
    assert((await ownerPage.locator("main").innerText()).includes(browserOwner.email), "The browser displays the authenticated owner");
    const review = await boundResponse.json();
    assert(typeof review.decisionNonce === "string" && review.decisionNonce.length === 43);
    sensitiveValues.add(review.decisionNonce);
    const reviewCookie = (await ownerContext.cookies()).find((cookie) => cookie.name.startsWith("__Host-maister-host-review-"));
    assert(reviewCookie?.value);
    sensitiveValues.add(reviewCookie.value);
    await connectButton.focus();
    await connectButton.press("Enter");
    await ownerPage.getByText("Approved. Waiting for the supervisor to connect.", { exact: true }).waitFor();
    async function reloadOutcome(message: string): Promise<void> {
      assert.equal(new URL(ownerPage.url()).hash, "#review=" + review.reviewId);
      const start = proxyPaths.length;
      const [snapshot] = await Promise.all([
        ownerPage.waitForResponse((response) => {
          const target = new URL(response.url());
          return target.pathname === "/api/me/host-authorization/stream" && target.searchParams.get("review") === review.reviewId;
        }),
        ownerPage.reload(),
      ]);
      assert.equal(snapshot.status(), 200);
      await ownerPage.getByText(message, { exact: true }).waitFor();
      assert(!proxyPaths.slice(start).some((path) =>
        path === "/api/me/host-authorization/review" || path === "/api/me/host-authorization/decision"),
        "Reload must only observe the original decision");
    }
    browserCheckpoint = "reload approved review";
    await reloadOutcome("Approved. Waiting for the supervisor to connect.");
    browserCheckpoint = "cross-replica receipt recovery";
    await invokeBrowser("browser-step", { crashOnCompletion: true });
    assert(browserCompletionDropped, "The proxy dropped a committed browser receipt");
    const [before] = (await database.pool.query<{host_id: string}>(
      "SELECT host_id FROM execution_host_enrollments WHERE store_id=$1", [storeId],
    )).rows;
    assert(before, "The first replica committed the host before the reply was dropped");
    apiPort = firstPort;
    dropBrowserRecovery = true;
    const repeated = await invokeBrowser("browser-step");
    assert.equal(repeated.state, "retry", "Losing a recovery reply leaves the same protected attempt recoverable");
    assert(!dropBrowserRecovery, "The proxy dropped a recovery reply from the other replica");
    const recovered = await invokeBrowser("browser-step");
    assert.equal(recovered.state, "enrolled");
    assert.equal(recovered.credential.hostId, before.host_id);
    browserCheckpoint = "authenticated reconnect and owner inventory";
    const readBrowserLease = async () => (await database.pool.query<{ session_id: string; mode: string }>(
      `SELECT session_id, mode FROM execution_host_delivery
       WHERE host_id=$1 AND closed_at IS NULL AND expires_at > statement_timestamp()`, [before.host_id],
    )).rows[0];
    const connector = startConnector(connectorArgs, connectorEnvironment);
    await expect.poll(readBrowserLease, { timeout: 15_000 }).toMatchObject({ mode: "wss" });
    const firstLease = await readBrowserLease();
    assert(firstLease, "The recovered connector authenticated and opened a delivery lease");
    await stop(connector);
    const same = await invokeBrowser("prepare-start");
    assert.equal(same.enrollment, "enrolled", "Repeat start reuses the protected credential");
    const restarted = startConnector(connectorArgs, connectorEnvironment);
    await expect.poll(async () => {
      const lease = await readBrowserLease();
      return lease?.mode === "wss" && lease.session_id !== firstLease.session_id;
    }, { timeout: 15_000 }).toBe(true);
    const inventory = await database.pool.query<{ count: number; offers: number; grants: number }>(
      `SELECT count(*)::int AS count,
        (SELECT count(*)::int FROM execution_host_project_offers WHERE host_id=$1) AS offers,
        (SELECT count(*)::int FROM execution_host_project_grants WHERE host_id=$1) AS grants
       FROM execution_host_enrollments WHERE store_id=$2 AND owner_user_id IS NOT NULL`,
      [before.host_id, storeId],
    );
    assert.deepEqual(inventory.rows, [{ count: 1, offers: 0, grants: 0 }]);
    await ownerPage.getByText("Computer connected.", { exact: true }).waitFor({ timeout: 15_000 });
    browserCheckpoint = "reload committed review";
    await reloadOutcome("This computer is already registered.");
    await ownerPage.getByRole("link", { name: "Offer to a project", exact: true }).click({ timeout: 15_000 });
    await ownerPage.waitForURL((target) => target.pathname === "/settings" && target.searchParams.get("host") === before.host_id);
    await ownerContext.addCookies([{ name: LOCALE_COOKIE, value: "ru", url: origin }]);
    await ownerPage.goto("/connect-computer");
    await ownerPage.getByRole("heading", { name: "Подключить компьютер", exact: true }).waitFor();
    await captureBrowserHistory(ownerPage);
    await captureBrowserHistory(page);
    await stop(restarted);
    browserCheckpoint = "suspended owner delivery refusal";
    const suspended = await database.pool.query(
      `UPDATE users SET account_status='disabled' WHERE id=(
         SELECT owner_user_id FROM execution_host_enrollments WHERE host_id=$1
       )`, [before.host_id],
    );
    assert.equal(suspended.rowCount, 1);
    const priorRefusals = sessionRefusals.length;
    const refusedConnector = startConnector(connectorArgs, connectorEnvironment);
    await once(refusedConnector, "close", { signal: AbortSignal.timeout(15_000) });
    const refusal = JSON.parse(await readFile(join(connectorDirectory, "lease-status.json"), "utf8"));
    assert(refusal.pid === refusedConnector.pid && refusal.connection === "refused" && refusal.reason === "host_owner_inactive",
      "A fresh connection for the suspended owner must retain its typed authority refusal");
    assert(sessionRefusals.slice(priorRefusals).includes(403), "The signed session endpoint must refuse a suspended owner");
    browserCheckpoint = "E2E-EDGE-HBA-10 protected content outside private transports";
    const stateBytes = await readFile(join(connectorDirectory, "state.json"));
    const savedState = JSON.parse(stateBytes.toString("utf8"));
    assert(typeof savedState.enrollment?.privateKey === "string" && savedState.enrollment.privateKey.length === 64);
    sensitiveValues.add(savedState.enrollment.privateKey);
    if (predecessor) {
      browserCheckpoint = "strict predecessor reader preserves browser identity";
      assert(savedState.enrollment.kind === "browser");
      const oldReaderDirectory = join(root, "old-reader");
      await mkdir(oldReaderDirectory, { mode: 0o700 });
      const oldReaderState = join(oldReaderDirectory, "state.json");
      await writeFile(oldReaderState, stateBytes, { flag: "wx", mode: 0o600 });
      const oldReader = launch([predecessor.main, "--connector-cli", "prepare-start", origin], {
        ...connectorEnvironment, MAISTER_CONNECTOR_STATE_DIRECTORY: oldReaderDirectory,
      });
      children.push(oldReader);
      let diagnostic = "";
      oldReader.stderr.on("data", (chunk: Buffer) => { diagnostic = (diagnostic + chunk.toString()).slice(-1024); });
      oldReader.stdin.end();
      const [exit] = await once(oldReader, "close", { signal: AbortSignal.timeout(15_000) });
      assert(exit === 1 && diagnostic.includes("Connector state is invalid. Preserve it for recovery."),
        "The real predecessor must refuse the browser record with its preserve-state diagnostic");
      assert(stateBytes.equals(await readFile(oldReaderState)), "The predecessor must leave every protected state byte intact");
      mixedVersionEvidence.previousReaderPreservedBrowserIdentity = true;
    }
    browserCheckpoint = "E2E-EDGE-HBA-10 protected diagnostic audit";
    return JSON.stringify({ evidence: "production-web-browser-host-authorization", webPids: [first.pid,second.pid],
      webBuildId: (await readFile(join(process.cwd(), ".next/BUILD_ID"), "utf8")).trim(),
      ...(installed ? { artifactBuild: installed.manifest.buildId, artifactRevision: installed.manifest.revision } : {}),
      browserSignIn: true, forcedPasswordContinuation: true, oidcContinuation: true, oidcDenialRetry: true, rejectionCreatesNoEnrollment: true,
      acceptedSocketBrowserHandoff: true, keyboardApproval: true, wrongAccountRefused: true, restartedAfterAccountSignOut: true,
      russianScreen: true, projectOfferNavigation: true, protectedValuesRedacted: true,
      staleTabRefused: true, boundOidcReauthentication: true, approvedAndCommittedReload: true,
      ...mixedVersionEvidence,
      explicitApproval: true, committedReplyDropped: true, connectorCrashBeforeReceipt: true, recoveryReplyDropped: true,
      recoveredThroughSecondReplica: true, freshAuthenticatedLeaseOnRestart: true, ownerAccountSuspensionRefused: true,
      hostId: before.host_id, ownedHosts: 1, offers: 0, grants: 0 });
  }
  const projectId = installed?.fixture.projectId;
  const settingsContext = await browser.newContext({
    ignoreHTTPSErrors: true, baseURL: origin, storageState: await context.storageState(),
  });
  const settings = await settingsContext.newPage();
  const narrowRelease = values["narrow-profile-release-dir"]
    ? await readInstalledHostArtifact(resolve(values["narrow-profile-release-dir"])) : undefined;
  const questionBarrier = narrowRelease ? join(root, "question-barrier") : undefined;
  if (questionBarrier) await writeFile(questionBarrier, "hold", { mode: 0o600 });
  type InstalledHost = Awaited<ReturnType<typeof prepareInstalledHost>>;
  async function startArchivedWorkload(artifact: InstalledHost): Promise<ChildProcess> {
    const args = [activateWorkload, artifact.socketPath, process.execPath, artifact.main, "--workload-socket"];
    if (values["workload-question"]) {
      // The fixture adapter trusts only the private CA and CONNECT route for this test origin.
      await writeFile(artifact.fixtureNetwork, JSON.stringify({
        NODE_OPTIONS: "--use-env-proxy", HTTPS_PROXY: proxyUrl, NO_PROXY: "", NODE_EXTRA_CA_CERTS: cert,
        ...(questionBarrier ? { MAISTER_FIXTURE_STAGE_D_QUESTION_BARRIER: questionBarrier } : {}),
      }), { mode: 0o600 });
    }
    const child = launch(args, {
      ...artifact.env, NODE_EXTRA_CA_CERTS: cert, HTTPS_PROXY: proxyUrl, NO_PROXY: "",
    }, "python3");
    children.push(child);
    const ready = Promise.withResolvers<void>();
    const output = createInterface({ input: child.stdout });
    output.on("line", (line: string) => {
      if (line.includes("supervisor-workload-listening")) ready.resolve();
      if (/"msg":"(?:workspace-preparation-unsettled|workspace operation awaiting same-command reconciliation)"/u.test(line))
        process.stdout.write(line + "\n");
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
    const lines = createInterface({ input: connector.stdout });
    lines.on("line", (line) => {
      if (browserAuthorizationOnly) return;
      if (/"level":(?:40|50|60),/u.test(line))
        process.stdout.write(line + "\n");
    });
    connector.once("exit", () => lines.close());
    children.push(connector);
    return connector;
  }

  async function startEnrolledHost(label: string, artifact: InstalledHost | null) {
    await settings.goto("/admin/execution-host");
    // Scope to visible <main> and role locators so React's hidden SSR streaming
    // copy never triggers strict-mode collisions while the page reveals.
    const main = settings.getByRole("main");
    const hostNameInput = main.getByRole("textbox", { name: "Host name" });
    const owner = main.getByRole("button", { name: /Host owner$/u });
    const generateButton = main.getByRole("button", { name: "Generate one-time invitation" });
    await expect(owner).toBeEnabled({ timeout: 25_000 });
    await owner.click();
    await settings.getByRole("option", { name: "Instance (shared host)", exact: true }).click();
    await hostNameInput.fill(label);
    await expect(generateButton).toBeEnabled();
    const invitationResponse = settings.waitForResponse((response) => response.request().method() === "POST" &&
      new URL(response.url()).pathname === "/api/admin/execution-hosts/invitations", { timeout: 25_000 });
    void invitationResponse.catch(() => {});
    await generateButton.click();
    assert.equal((await invitationResponse).status(), 201, "Production Web must issue an administrator invitation");
    const invitation = main.getByRole("textbox", { name: "Invitation token" });
    await expect(invitation).toBeVisible({ timeout: 15_000 });
    await expect(main.getByText(`maister-supervisor start --web ${origin} --invitation`, { exact: true })).toBeVisible();

    const socketPath = artifact?.socketPath ?? join(root, "workload.sock");
    let workloadProcess: ChildProcess | undefined;
    if (artifact) {
      workloadProcess = await startArchivedWorkload(artifact);
    } else if (verifyMultiWindowTransfers) {
      const workloadRoot = join(root, "local-workload");
      const runtimeRoot = join(workloadRoot, "runtime");
      await mkdir(runtimeRoot, { recursive: true, mode: 0o700 });
      const supervisorEntry = join(process.cwd(), "../supervisor/src/main.ts");
      const child = launch(
        [activateWorkload, socketPath, process.execPath, "--import", "tsx", supervisorEntry, "--workload-socket"],
        {
          ...process.env,
          NODE_ENV: "production",
          HOME: workloadRoot,
          MAISTER_RUNTIME_ROOT: runtimeRoot,
          MAISTER_EXECUTION_HOST_KEY: hostKey,
          NODE_EXTRA_CA_CERTS: cert,
          HTTPS_PROXY: proxyUrl,
          NO_PROXY: "",
        },
        "python3",
      );
      children.push(child);
      const ready = Promise.withResolvers<void>();
      child.stdout.on("data", (chunk: Buffer) => {
        if (chunk.toString().includes("supervisor-workload-listening")) ready.resolve();
      });
      child.once("exit", (code) => ready.reject(new Error(`Local supervisor workload exited (${code})`)));
      const timer = setTimeout(() => ready.reject(new Error("Local supervisor workload did not become ready")), 15_000);
      try {
        await ready.promise;
      } finally {
        clearTimeout(timer);
      }
      workloadProcess = child;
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

  if (values["scratch-inputs"] && installed && projectId) {
    const peer = await prepareInstalledHost(join(root, "peer"), resolve(values["release-dir"]!),
      `eh_${randomUUID().replaceAll("-", "")}`, installed.fixture);
    const connectScratchHost = async (host: InstalledHost, mode: "wss" | "httpsPoll") => {
      const imageBarrier = join(host.root, "scratch-image-barrier");
      await writeFile(imageBarrier, "hold", { mode: 0o600 });
      await writeFile(host.fixtureNetwork, JSON.stringify({ MAISTER_FIXTURE_STAGE_D_IMAGE_BARRIER: imageBarrier }),
        { mode: 0o600 });
      denyUpgrade = mode === "httpsPoll";
      await startEnrolledHost(`Scratch ${mode}`, host);
      await expect.poll(() => readHostLease(host.hostKey), { timeout: 20_000 }).toMatchObject({ mode });
      const lease = await readHostLease(host.hostKey);
      assert(lease);
      await approveInstalledHost(page, projectId, lease.host_id, origin);
      return { hostId: lease.host_id, storeId: lease.store_id, bootId: lease.boot_id, mode, imageBarrier };
    };
    const hosts = [await connectScratchHost(installed, "wss"), await connectScratchHost(peer, "httpsPoll")];
    for (const key of ["hostId", "storeId", "bootId"] as const)
      assert.equal(new Set(hosts.map((h) => h[key])).size, 2, `Expected separate ${key} values`);
    const memberId = await seedMember(database.db);
    await database.pool.query(
      "INSERT INTO project_members(id,project_id,user_id,role) VALUES ($1,$2,$3,'member')",
      [randomUUID(), projectId, memberId],
    );
    const member = await browser.newPage({ ignoreHTTPSErrors: true, baseURL: origin });
    await signIn(member, WORKER_MEMBER);
    const results = await qualifyInstalledScratch(database, page, member, origin, installed.fixture, hosts, requestRecovery);
    assert(interruptedScratchWindow, "The Scratch WSS transfer never reached the interruption point");
    return JSON.stringify({
      evidence: "installed-scratch-inputs", topology: "same-machine", interruptedScratchWindow, artifactBuild: installed.manifest.buildId,
      webBuildId: (await readFile(".next/BUILD_ID", "utf8")).trim(), results,
    });
  }

  if (values["remote-operational"] && installed && projectId) {
    const peer = await prepareInstalledHost(join(root, "op-peer"), resolve(values["release-dir"]!),
      `eh_${randomUUID().replaceAll("-", "")}`, installed.fixture);
    const connectOpHost = async (
      host: InstalledHost,
      mode: "wss" | "httpsPoll",
      opts?: { runReadOnlySmoke?: boolean },
    ) => {
      if (opts?.runReadOnlySmoke !== false) {
        await exec(
          process.execPath,
          [
            join(dirname(host.main), "smoke-acp-adapter.mjs"),
            "--read-only-session",
            "--cache",
            join(host.env.MAISTER_RUNTIME_ROOT!, "adapter-smoke-cache.json"),
            "opencode",
          ],
          { env: host.env },
        );
      }
      denyUpgrade = mode === "httpsPoll";
      await startEnrolledHost(`Operational ${mode}`, host);
      await expect.poll(() => readHostLease(host.hostKey), { timeout: 20_000 }).toMatchObject({ mode });
      const lease = await readHostLease(host.hostKey);
      assert(lease);
      await approveInstalledHost(page, projectId, lease.host_id, origin);
      return { hostId: lease.host_id, storeId: lease.store_id, bootId: lease.boot_id, mode, artifact: host };
    };
    const wssPeer = await connectOpHost(installed, "wss");
    const [projectRow] = await database.db
      .select({ slug: projects.slug })
      .from(projects)
      .where(eq(projects.id, installed.fixture.projectId));
    assert(projectRow?.slug, "Expected project slug for remote operational fixture");
    const adminRow = await database.pool.query<{ id: string }>(
      `SELECT id FROM users WHERE email = $1 LIMIT 1`,
      [WORKER_ADMIN.email],
    );
    assert(adminRow.rows[0]?.id, "Expected seeded admin user for remote operational fixture");
    const seeded = await seedInstalledRemoteOperationalFixtures(database, root, {
      projectId: installed.fixture.projectId,
      projectSlug: projectRow.slug,
      runnerId: installed.fixture.runnerId,
      adminUserId: adminRow.rows[0].id,
    });
    let predecessor:
      | {
          predecessorHostId: string;
          predecessorBuildId: string;
          projectId: string;
          agentId: string;
          predecessorArtifact: InstalledHost;
        }
      | undefined;
    if (values["previous-release-dir"]) {
      const prevHost = await prepareInstalledHost(
        join(root, "op-predecessor"),
        resolve(values["previous-release-dir"]),
        `eh_${randomUUID().replaceAll("-", "")}`,
        installed.fixture,
      );
      const prevPeer = await connectOpHost(prevHost, "wss", {
        runReadOnlySmoke: false,
      });
      predecessor = {
        predecessorHostId: prevPeer.hostId,
        predecessorBuildId: prevHost.manifest.buildId,
        projectId: installed.fixture.projectId,
        agentId: seeded.projectAgentNoneId,
        predecessorArtifact: prevHost,
      };
    }
    try {
      // Connect HTTPS-only peer last and keep denyUpgrade=true throughout repo_read execution
      // so the HTTPS-only peer cannot silently upgrade to WSS mid-run.
      const httpsPeer = await connectOpHost(peer, "httpsPoll");
      const peers = [wssPeer, httpsPeer];
      const opProof = await qualifyInstalledRemoteOperational({
        database,
        page,
        origin,
        candidateSha: installed.manifest.revision,
        webBuildId: (await readFile(".next/BUILD_ID", "utf8")).trim(),
        artifactBuild: installed.manifest.buildId,
        projectSlug: projectRow.slug,
        projectAgentNoneId: process.env.MAISTER_STAGE_D_OP_AGENT_NONE_ID ?? seeded.projectAgentNoneId,
        projectAgentRepoReadId: process.env.MAISTER_STAGE_D_OP_AGENT_READ_ID ?? seeded.projectAgentRepoReadId,
        repoReadTaskId: seeded.repoReadTaskId,
        companyId: process.env.MAISTER_STAGE_D_COMPANY_ID ?? seeded.companyId,
        companySpecialistBindingId:
          process.env.MAISTER_STAGE_D_COMPANY_BINDING_ID ?? seeded.companySpecialistBindingId,
        peers,
        ...(predecessor ? { predecessor } : {}),
      });
      return JSON.stringify(opProof);
    } finally {
      denyUpgrade = false;
    }
  }

  const busyRuns: string[] = [];
  const peersByHost = new Map<string, InstalledHost>();
  const artifactObservations: { hostId: string; storeId: string; buildId: string }[] = [];
  const observeArtifact = (lease: NonNullable<Awaited<ReturnType<typeof readHostLease>>>, host: InstalledHost): void => {
    artifactObservations.push({ hostId: lease.host_id, storeId: lease.store_id, buildId: host.manifest.buildId });
    peersByHost.set(lease.host_id, host);
  };
  const qualificationObservations: Record<string, { runs: StageDRunProof[]; facts: object }> = {};
  let questionPeer: { artifact: InstalledHost; hostId: string; projectId: string } | undefined;
  const questionPeerLabel = "Independent supervisor";
  let httpsEnrollment: { hostId: string; requestId: string; runId: string; mode: "httpsPoll" } | undefined;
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
      const queued = index === 1 && !concurrentAdmission && !thirdHostHttps ? await submitInstalledRun(page, projectId, titles[index]) : undefined;
      if (queued) {
        await expect.poll(() => launchStatus(page, queued.requestId)).toMatchObject({
          kind: "accepted", runId: null, queueReason: "launch_execution_host_capacity",
        });
        denyUpgrade = true;
      }
      const connection = await startEnrolledHost(label, peer);
      const mode = queued ? "httpsPoll" : "wss";
      await expect.poll(() => readHostLease(peer.hostKey), { timeout: 15_000 }).toMatchObject({ mode });
      denyUpgrade = false;
      const peerLease = await readHostLease(peer.hostKey);
      assert(peerLease);
      observeArtifact(peerLease, peer);
      await approveInstalledHost(page, projectId, peerLease.host_id, origin);
      assigned.push({ label, hostId: peerLease.host_id });
      if (index === 0) firstPeerHost = { artifact: peer, label, connection };
      if (concurrentAdmission) continue;
      const request = queued ?? await submitInstalledRun(page, projectId, titles[index], label);
      const runId = await waitForOccupiedSlot(database, request.requestId, peerLease.host_id);
      busyRuns.push(runId);
      const inventory = settings.getByRole("row").filter({ hasText: label });
      await expect(inventory.getByText("Slots: 1 / 1", { exact: true })).toBeVisible();
      if (queued) {
        await expect(inventory.getByText(/Active: HTTPS long polling/u)).toBeVisible();
        await expect(inventory.getByText("WebSocket upgrade returned HTTP 403.")).toBeVisible();
        httpsEnrollment = { hostId: peerLease.host_id, requestId: request.requestId, runId, mode: "httpsPoll" };
      }
    }
    if (concurrentAdmission) {
      const secondPage = await context.newPage();
      const initial = await Promise.all([page, secondPage].map((viewer, index) => submitInstalledRun(viewer, projectId, titles[index])));
      const readOwners = async () => (await database.pool.query<{ id: string; execution_host_id: string }>(
        `SELECT run.id, assignment.execution_host_id FROM runs run
          JOIN execution_assignments assignment ON assignment.id=run.execution_assignment_id AND assignment.state='active'
          JOIN execution_commands command ON command.execution_assignment_id=assignment.id AND command.kind='workspace.run' AND command.state='accepted'
          WHERE run.task_launch_intent_id=ANY($1::text[]) AND run.status='Running'`, [initial.map((receipt) => receipt.requestId)],
      )).rows;
      await expect.poll(async () => new Set((await readOwners()).map((owner) => owner.execution_host_id)).size, { timeout: 45_000 }).toBe(2);
      const owners = await readOwners();
      for (const peer of assigned) {
        const matching = owners.find((owner) => owner.execution_host_id === peer.hostId);
        assert(matching);
        busyRuns.push(matching.id);
        await expect(settings.getByRole("row").filter({ hasText: peer.label }).getByText("Slots: 1 / 1", { exact: true })).toBeVisible();
      }
      await secondPage.close();
    }
    const ungranted = await seedUngrantedProjectTask(database, installed.fixture);
    for (const peer of assigned) {
      const refused = await page.request.get(`/api/task-launch-intents/options?taskId=${ungranted}&placement=pinned&executionHostId=${peer.hostId}`, {
        headers: { accept: TASK_LAUNCH_V2_MEDIA_TYPE },
      });
      assert.equal(refused.status(), 409, await refused.text());
      expect(await refused.json()).toMatchObject({ details: { reason: "host_ineligible" } });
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
  if (questionRecovery && installed && projectId) {
    const taskId = await seedUngrantedProjectTask(database, installed.fixture);
    const { rows: [scope] } = await database.pool.query<{ project_id: string }>(
      "UPDATE tasks SET title=$2 WHERE id=$1 RETURNING project_id", [taskId, pollingTaskTitle]);
    assert(scope);
    await database.pool.query("UPDATE projects SET execution_host_auto_placement=true WHERE id=$1", [scope.project_id]);
    const artifact = await prepareInstalledHost(join(root, "independent"), resolve(values["release-dir"]!),
      `eh_${randomUUID().replaceAll("-", "")}`, installed.fixture);
    await startEnrolledHost(questionPeerLabel, artifact);
    await expect.poll(() => readHostLease(artifact.hostKey), { timeout: 15_000 }).toBeDefined();
    const peer = await readHostLease(artifact.hostKey);
    assert(peer);
    observeArtifact(peer, artifact);
    await approveInstalledHost(page, scope.project_id, peer.host_id, origin);
    questionPeer = { artifact, hostId: peer.host_id, projectId: scope.project_id };
  }

  let pending: string | null = null;
  if (projectId && !questionRecovery) {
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
  const stopBusyRun = async (id: string): Promise<void> => {
    const stopped = await page.request.post(`/api/runs/${id}/stop`, { headers: { origin } });
    const body = await stopped.text();
    if (stopped.status() !== 503) {
      assert.equal(stopped.status(), 200, body);
      return;
    }

    const reason: string | undefined = JSON.parse(body).details?.reason;
    assert(reason === "agent_execution_quiescence_unproven" || reason === "addressed_stop_pending", body);
    const readStop = async () => (await database.pool.query<{
      run_status: string; assignment_state: string; released_reason: string | null; requested: boolean;
    }>(`SELECT r.status AS run_status, a.state AS assignment_state, a.released_reason,
          a.addressed_stop_requested_at IS NOT NULL AS requested
        FROM runs r JOIN execution_assignments a ON a.id=r.execution_assignment_id
        WHERE r.id=$1`, [id])).rows[0];

    assert.equal((await readStop())?.requested, true, `Stop did not persist its intent for ${id}`);
    await expect.poll(async () => {
      const state = await readStop();
      if (state?.assignment_state !== "released") await requestRecovery();
      return state;
    }, { timeout: DELIVERING_IN_FLIGHT_GRACE_MS + 30_000, intervals: [1_000, 2_500, 5_000] }).toMatchObject({
      run_status: "Review", assignment_state: "released", released_reason: "stopped",
    });
  };
  if (concurrentAdmission) {
    assert(pinnedWait && pending && installed && busyRuns.length === 2);
    const [a, b] = artifactObservations;
    const firstHost = peersByHost.get(a.hostId);
    const secondHost = peersByHost.get(b.hostId);
    assert(firstHost && secondHost && pinnedWait.hostId === a.hostId);
    await stopBusyRun(busyRuns[0]);
    const pinnedRunId = await verifyInstalledRun(pinnedWait.page, database, pinnedWait.requestId, a.hostId);
    const excessRunId = await verifyInstalledRun(page, database, pending, a.hostId);
    assert.equal((await runningCommand(busyRuns[1]))[0].state, "accepted", "The second supervisor must still occupy its only slot");
    await stopBusyRun(busyRuns[1]);
    const runs = await Promise.all([
      observeInstalledRun(database, firstHost, busyRuns[0]), observeInstalledRun(database, secondHost, busyRuns[1]),
      observeInstalledRun(database, firstHost, pinnedRunId), observeInstalledRun(database, firstHost, excessRunId),
    ]);
    qualificationObservations["D-B/mixed"] = { runs, facts: {
      initialRuns: [{ runId: busyRuns[0], hostId: a.hostId }, { runId: busyRuns[1], hostId: b.hostId }],
      concurrencyOverlap: true, excessQueued: true, unauthorizedProjectRefused: true,
      excessRunId, excessRequestId: pending, releasedSlotRunId: pinnedRunId, pinnedHostId: a.hostId,
    } };
    return JSON.stringify({ evidence: "stage-d-production-web-two-replicas",
      webBuildId: (await readFile(".next/BUILD_ID", "utf8")).trim(), artifactBuild: installed.manifest.buildId,
      qualification: qualificationObservations, artifacts: artifactObservations });
  }
  const partitionedRun = firstPeerHost ? busyRuns[0] : undefined;
  const beforePartition = firstPeerHost ? await readHostLease(firstPeerHost.artifact.hostKey) : undefined;
  const acceptedBeforePartition = partitionedRun ? await runningCommand(partitionedRun) : [];
  if (firstPeerHost && beforePartition && !thirdHostHttps) {
    assert.equal(acceptedBeforePartition.length, 1);
    assert.equal(acceptedBeforePartition[0].state, "accepted");
    await stop(firstPeerHost.connection.connector);
    const key = firstPeerHost.artifact.hostKey;
    await expect.poll(() => readHostLease(key), { timeout: 25_000 }).toBeUndefined();
    // Read the inventory snapshot after the lease is gone so it reflects the retained slot on the offline host.
    await settings.reload();
    const offlineRow = settings.getByRole("row").filter({ hasText: firstPeerHost.label });
    await expect(offlineRow.getByText("Offline", { exact: true })).toBeVisible();
    await expect(offlineRow.getByText("Slots: 1 / 1", { exact: true })).toBeVisible();
  }
  const startsOverHttps = thirdHostHttps || questionRecovery === "httpsToWss";
  if (startsOverHttps) denyUpgrade = true;
  relayQuestionConnection = questionRecovery === "wssToHttps" || !!values["rpe-rewind"];
  const connection = await startEnrolledHost("Replica-owned supervisor", installed);
  const { connectorEnvironment, connectorArgs } = connection;
  let { connector } = connection;
  const readLease = () => readHostLease(hostKey);
  await expect.poll(readLease, { timeout: 15_000 }).toMatchObject({ mode: startsOverHttps ? "httpsPoll" : "wss" });
  const lease = await readLease();
  assert(lease);
  if (installed) observeArtifact(lease, installed);
  const storedState = values["restore-workload-store"] && installed
    ? { path: join(installed.env.MAISTER_RUNTIME_ROOT!, ".maister", "execution-host", "state.sqlite"), snapshot: join(root, "prior-state.sqlite") }
    : undefined;
  if (storedState) {
    const native = new DatabaseSync(storedState.path, { readOnly: true });
    try {
      await backup(native, storedState.snapshot);
    } finally {
      native.close();
    }
  }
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

  type MultiWindowTransferEvidence = Readonly<{
    mode: "wss" | "httpsPoll";
    deliveryGeneration: string;
    sizesBytes: number[];
    uploadMs: number[];
    readbackMs: number;
    controlResponsiveMs: number;
    verifiedSha256Match: boolean;
    activeRelaysAfter: number;
    verdict: "pass";
  }>;
  const multiWindowTransfers: MultiWindowTransferEvidence[] = [];

  async function runCrossReplicaMultiWindowCheck(expectedMode: "wss" | "httpsPoll"): Promise<void> {
    const active = await readLease();
    assert(active && active.mode === expectedMode, `Expected active ${expectedMode} lease for multi-window check`);
    const db = database.db as unknown as Db;

    // Wait for live-lease capability refresh to populate multiWindowUploadV2 on execution_hosts.capabilities
    await expect.poll(async () => {
      const [h] = await db.select({ capabilities: executionHosts.capabilities })
        .from(executionHosts)
        .where(eq(executionHosts.id, active.host_id));
      const caps = (h?.capabilities ?? {}) as Record<string, unknown>;
      return caps.multiWindowUploadV2 === true && caps.workspaceFileRefV1 === true;
    }, { timeout: 20_000 }).toBe(true);

    const nonOwnerGateway = createExecutionHostWssGateway(
      db,
      () => new Client({ connectionString: database.databaseUrl }),
    );
    const priorLifecycle = applicationLifecycle();
    registerApplicationLifecycle({
      quiesce: () => {},
      drain: async () => {},
      outboundExecutionHostTransport: (hostId) =>
        createOutboundExecutionHostTransport(hostId, nonOwnerGateway),
      openExecutionHostObject: (hostId, objectId, options) =>
        nonOwnerGateway.openObject(hostId, objectId, options),
    });
    try {
      const hosts = createExecutionHosts({ db });
      const transferProjectId = projectId ?? randomUUID();
      const transferRunId = randomUUID();
      const transferAssignmentId = randomUUID();
      const now = new Date();

      await db.transaction(async (tx) => {
        await declareStageDHostRegistryWriter(tx as never);
        if (!projectId) {
          await tx.insert(projects).values({
            id: transferProjectId,
            slug: `stage-d-mw-${transferProjectId.slice(0, 8)}`,
            name: "Stage D Multi-Window Project",
            repoPath: join(root, `mw-repo-${expectedMode}`),
            mainBranch: "main",
            taskKey: expectedMode === "wss" ? "MWW" : "MWH",
          }).onConflictDoNothing();
        }
        await tx.insert(runs).values({
          id: transferRunId,
          projectId: transferProjectId,
          runKind: "scratch",
          status: "Running",
          flowVersion: "scratch",
        });
        await tx.insert(executionAssignments).values({
          id: transferAssignmentId,
          runId: transferRunId,
          executionHostId: active.host_id,
          epoch: 1,
          state: "active",
          placementReason: "launch",
          createdAt: now,
        });
        await tx.update(runs).set({ executionAssignmentId: transferAssignmentId }).where(eq(runs.id, transferRunId));
      });

      const client = await hosts.forRun(transferRunId, { assignmentId: transferAssignmentId });
      const sizes = [9 * 1024 * 1024, MAX_LOGICAL_OBJECT_BYTES]; // 9 MiB (>8 MiB) & 25 MiB exact cap
      const uploadMs: number[] = [];
      let largestObjectId = "";
      let largestSha = "";
      let controlResponsiveMs = 0;

      for (const sizeBytes of sizes) {
        const bytes = Buffer.alloc(sizeBytes);
        // Deterministic synthetic pattern without sensitive content
        for (let off = 0; off < sizeBytes; off += 4096) {
          bytes.writeUInt32BE((off ^ sizeBytes) >>> 0, off);
        }
        const sha256 = createHash("sha256").update(bytes).digest("hex");
        const objectId = randomUUID();
        const tStart = performance.now();

        await client.reserveRuntimeObject({
          objectId,
          kind: "attachment",
          logicalName: `mw-${expectedMode}-${sizeBytes}.bin`,
          mimeType: "application/octet-stream",
          sizeBytes,
          sha256,
          generation: 1,
          retentionClass: "run",
        });

        let probed = false;
        const sealed = await client.uploadRuntimeObject({
          objectId,
          generation: 1,
          sha256,
          sizeBytes,
          readWindow: async (offset, length) => {
            // The second window cannot start until the first ACK. Hold the
            // producer here so the diagnostic must complete during transfer.
            if (sizeBytes === MAX_LOGICAL_OBJECT_BYTES && offset > 0 && !probed) {
              probed = true;
              const ctrlStart = performance.now();
              const diagResp = await diagnostics(active.host_id);
              controlResponsiveMs = Math.round(performance.now() - ctrlStart);
              assert.equal(diagResp.status(), 200, "Control diagnostics during multi-window upload");
              assert(controlResponsiveMs < 20_000, "Diagnostics exceeded the producer window deadline");
            }
            return bytes.subarray(offset, offset + length);
          },
        });

        if (sizeBytes === MAX_LOGICAL_OBJECT_BYTES) {
          assert(probed, "The 25 MiB upload did not reach its second window");
          largestObjectId = objectId;
          largestSha = sha256;
        }
        uploadMs.push(Math.round(performance.now() - tStart));
        assert.equal(sealed.sizeBytes, sizeBytes);
        assert.equal(sealed.sha256, sha256);
      }

      // Verify the durable host event independently of the upload ACK.
      await expect.poll(async () => {
        const [row] = await db
          .select({
            event: executionEvents.eventType,
            hostId: executionEvents.executionHostId,
            state: executionRuntimeObjects.state,
            sizeBytes: executionRuntimeObjects.sizeBytes,
            sha256: executionRuntimeObjects.sha256,
          })
          .from(executionRuntimeObjects)
          .innerJoin(executionEvents, eq(executionEvents.id, executionRuntimeObjects.sourceEventId))
          .where(eq(executionRuntimeObjects.id, largestObjectId));
        return row?.state === "available"
          && row.event === "runtime_object.available"
          && row.hostId === active.host_id
          && Number(row.sizeBytes) === MAX_LOGICAL_OBJECT_BYTES
          && row.sha256 === largestSha;
      }, { timeout: 20_000 }).toBe(true);

      // Verified streamed multi-window full readback of the 25 MiB object from the non-owner replica
      const readStart = performance.now();
      const verified = await openVerifiedMultiRangeStream({
        runId: transferRunId,
        totalSize: MAX_LOGICAL_OBJECT_BYTES,
        generation: 1,
        sha256: largestSha,
        openWindow: (range) =>
          nonOwnerGateway.openObject(active.host_id, largestObjectId, { range }),
      });
      const reader = verified.body.getReader();
      const readHasher = createHash("sha256");
      let totalRead = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        totalRead += value.byteLength;
        readHasher.update(value);
      }
      const readbackMs = Math.round(performance.now() - readStart);
      assert.equal(totalRead, MAX_LOGICAL_OBJECT_BYTES);
      assert.equal(readHasher.digest("hex"), largestSha);

      const { rows: [remainingRelays] } = await database.pool.query<{ count: string }>(
        `SELECT count(*)::text AS count
         FROM execution_host_read_relays
         WHERE host_id=$1
           AND (
             (state IN ('queued','running') AND request->>'operation' IN ('uploadRuntimeObject','openRuntimeObjectContent'))
             OR (request->>'operation' = 'uploadRuntimeObject' AND transfer_bytes IS NOT NULL)
           )`,
        [active.host_id],
      );
      const activeRelaysAfter = Number(remainingRelays?.count ?? "0");
      assert.equal(activeRelaysAfter, 0, "Multi-window transfer must release all active transfer relays and clear staged bytes upon completion");

      multiWindowTransfers.push({
        mode: expectedMode,
        deliveryGeneration: active.generation,
        sizesBytes: sizes,
        uploadMs,
        readbackMs,
        controlResponsiveMs,
        verifiedSha256Match: true,
        activeRelaysAfter,
        verdict: "pass",
      });
    } finally {
      if (priorLifecycle) registerApplicationLifecycle(priorLifecycle);
      await nonOwnerGateway.shutdown();
    }
  }

  if (verifyMultiWindowTransfers && !startsOverHttps) {
    await runCrossReplicaMultiWindowCheck("wss");
  }
  let runnerAccessRestored: boolean | undefined;
  if (installed && values["runner-access-transition"]) await refuseInstalledRunnerAccess(installed);
  if (projectId) await approveInstalledHost(page, projectId, lease.host_id, origin);
  if (installed && projectId && pending && (values["runner-access-transition"] || values["facade-probe-transition"])) {
    const queuedRequestId = pending;
    const currentRunnerReadiness = async () => {
      const settings = await page.request.get(`/api/projects/${projectId}/settings/execution-host/v2`);
      assert.equal(settings.status(), 200, await settings.text());
      const body: { bindings: { hostId: string; defaultRunnerReadiness: string }[] } = await settings.json();
      return body.bindings.find(({ hostId }) => hostId === lease.host_id)?.defaultRunnerReadiness;
    };
    if (values["runner-access-transition"]) {
      await expect.poll(currentRunnerReadiness, { timeout: 20_000 }).toMatch(/^runner_(configuration_unavailable|smoke_required)$/u);
      await restoreInstalledRunnerAccess(installed);
      runnerAccessRestored = true;
    }
    if (values["facade-probe-transition"])
      await expect.poll(currentRunnerReadiness, { timeout: 80_000 }).toBe("facade_web_unreachable");
    await expect.poll(() => launchStatus(page, queuedRequestId), { timeout: 20_000 }).toMatchObject({
      kind: "accepted", actualExecutionHostId: null, runId: null,
    });
    assert.equal((await diagnostics(lease.host_id)).status(), 200);
    denyFacadeProbe = false;
    await expect.poll(currentRunnerReadiness, { timeout: 80_000 }).toBe("ready");
    assert.deepEqual(await readLease(), lease, "The same supervisor and lease must regain readiness without restart");
  }
  const runId = pending ? await verifyInstalledRun(page, database, pending, lease.host_id) : null;
  const runDiff = runId ? await verifyInstalledRunDiff(page, runId) : null;
  const projectEffects: { mode: string; generation: string; proof: StageDRunProof; effects: number }[] = [];
  async function verifyProjectEffect(id: string, delivery: NonNullable<typeof lease>): Promise<void> {
    assert(installed && projectId);
    await requireInvitationRedemption(database.pool, delivery.host_id);
    assert.equal(delivery.store_id, lease?.store_id, "Workload store changed across replicas");
    const proof = await observeInstalledRun(database, installed, id);
    const { rows } = await database.pool.query<{
      hostId: string; sourceRevision: string; currentRevision: string;
    }>(`SELECT g.host_id AS "hostId", g.source_revision AS "sourceRevision",
               p.execution_host_source_revision::text AS "currentRevision"
          FROM execution_host_project_grants g JOIN projects p ON p.id=g.project_id
          JOIN execution_commands c ON c.execution_host_id=g.host_id
          JOIN runs r ON r.id=c.run_id AND r.project_id=p.id
         WHERE c.id=$1 AND r.id=$2 AND p.id=$3 AND g.revoked_at IS NULL
           AND g.binding_ack_action='install' AND g.applied_at IS NOT NULL`, [proof.commandId, id, projectId]);
    assert.equal(rows.length, 1, "No single live applied project grant for the command");
    const [grant] = rows;
    const commands = await runningCommand(id);
    const effect = { ...grant, proof, effects: commands.length };
    const verify = (candidate: Parameters<typeof assertProjectEffect>[2]) =>
      assertProjectEffect(delivery.host_id, grant.currentRevision, candidate);
    verify(effect);
    assert.equal(commands[0].id, proof.commandId);
    assert.throws(() => verify({ ...effect, hostId: randomUUID() }), /Wrong execution host/);
    assert.throws(() => verify({ ...effect, proof: null }), /Missing workspace receipt/);
    assert.throws(() => verify({ ...effect, sourceRevision: "stale" }), /Stale source revision/);
    assert.throws(() => verify({ ...effect, effects: 2 }), /Expected one workspace effect/);
    projectEffects.push({ mode: delivery.mode, generation: delivery.generation, proof, effects: effect.effects });
  }
  if (installed && runId && !busyRuns.length && !questionRecovery)
    await verifyProjectEffect(runId, lease);
  if (questionRecovery) {
    assert(installed && projectId && questionPeer);
    await runInstalledQuestion(installed, projectId, lease.host_id);
    return JSON.stringify({ evidence: "stage-d-production-web-two-replicas",
      webBuildId: (await readFile(".next/BUILD_ID", "utf8")).trim(), artifactBuild: installed.manifest.buildId,
      qualification: qualificationObservations, artifacts: artifactObservations });
  }
  if (busyRuns.length === 2 && installed && runId) {
    const witnessedRun = await observeInstalledRun(database, installed, runId);
    assert.equal(artifactObservations.length, 3);
    const { rows: occupied } = await database.pool.query<{ host: string }>(`SELECT assignment.execution_host_id AS host
      FROM execution_host_slot_reservations reservation JOIN execution_assignments assignment ON assignment.id=reservation.assignment_id
      WHERE assignment.run_id=ANY($1::text[]) AND assignment.state='active'`, [busyRuns]);
    assert.deepEqual(occupied.map(({ host }) => host).sort(), artifactObservations.slice(0, 2).map(({ hostId: id }) => id).sort());
    await proveWorkloadSocketOnly(installed.socketPath);
    const { rows: [observation] } = await database.pool.query<{ descriptor: ExecutionHostDescriptor }>(
      "SELECT descriptor FROM execution_host_observations WHERE host_id=$1", [lease.host_id]);
    const { supervisor, backend, daemonEnvironment, executionEnvironment } = observation.descriptor;
    assert(supervisor && backend && daemonEnvironment && executionEnvironment);
    assert.equal(supervisor.buildId, installed.manifest.buildId);
    assert.deepEqual(backend, installed.manifest.backend);
    for (const environment of [daemonEnvironment, executionEnvironment]) {
      assert.equal(environment.os, process.platform);
      assert.equal(environment.arch, process.arch);
      assert(environment.version.length > 0);
    }
    qualificationObservations[`D-A/${lease.mode}`] = { runs: [witnessedRun], facts: {
      dispatchedRunId: runId, newHostId: lease.host_id, queuedRequestId: pending,
      priorOccupiedHostIds: artifactObservations.slice(0, 2).map((artifact) => artifact.hostId),
      deliveryMode: lease.mode, inboundBlocked: true,
      inventory: { supervisor, backend, daemonEnvironment, executionEnvironment },
    } };
    if (thirdHostHttps && projectId) {
      await expect(row.getByText("WebSocket upgrade returned HTTP 403.")).toBeVisible();
      await expect.poll(() => pollCounts.outstanding).toBeGreaterThan(0);
      const fallbackRequest = await submitInstalledRun(page, projectId, pollingTaskTitle, "Replica-owned supervisor");
      const fallbackRunId = await verifyInstalledRun(page, database, fallbackRequest.requestId, lease.host_id);
      const fallbackProof = await observeInstalledRun(database, installed, fallbackRunId);
      qualificationObservations["D-E/httpsPoll"] = { runs: [fallbackProof], facts: {
        fallbackRunId, fallbackHostId: lease.host_id, upgradeStatus: 403, mode: lease.mode, outstandingReceive: true,
      } };
      return JSON.stringify({ evidence: "stage-d-production-web-two-replicas",
        webBuildId: (await readFile(".next/BUILD_ID", "utf8")).trim(), artifactBuild: installed.manifest.buildId,
        qualification: qualificationObservations, artifacts: artifactObservations });
    }
  }
  let bulkObject: { runId: string; objectId: string; sha256: string } | undefined;
  const sampleControl = async (mode: "wss" | "httpsPoll", taskIds: readonly string[]): Promise<void> => {
    assert(installed && bulkObject);
    const active = await readLease();
    assert(active && active.mode === mode);
    await sampleRtt();
    controlSamples.push(...await measureInstalledControl({
      page, database, mode, origin, object: bulkObject, hostId: active.host_id, taskIds, bulk: controlBulk,
      nativeStatePath: join(installed.env.MAISTER_RUNTIME_ROOT!, ".maister", "execution-host", "state.sqlite"),
      rtt: sampleRtt, requestRecovery,
    }));
  };
  if (probeTasks.length && projectId) {
    const request = await submitInstalledRun(page, projectId, bulkAssetTaskTitle);
    const bulkRunId = await verifyInstalledRun(page, database, request.requestId, lease.host_id);
    const { rows: [object] } = await database.pool.query<{ id: string; sha256: string }>(
      `SELECT id,sha256 FROM execution_runtime_objects WHERE run_id=$1 AND size_bytes=$2 AND state='available'`,
      [bulkRunId, MAX_OBJECT_RESPONSE_BYTES],
    );
    assert(object, "The packaged supervisor must seal the real Flow input bytes");
    bulkObject = { runId: bulkRunId, objectId: object.id, sha256: object.sha256 };
    if (controlMode !== "httpsPoll") await sampleControl("wss", probeTasks.slice(0, samplesPerMode));
  }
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
      assert(installed);
      const { runnerId } = installed.fixture;
      const { rows: [registered] } = await database.pool.query<{ id: string }>(
        "SELECT id FROM execution_hosts WHERE host_key=$1 AND kind='local_direct' AND retired_at IS NULL",
        [directProject.hostKey],
      );
      assert(registered);
      assert.equal((await readLease())?.mode, "wss");
      assert.equal((await readHostLease(artifact.hostKey))?.mode, "httpsPoll");
      // Earlier placement and failover checks can outlive the direct runner evidence.
      await expect.poll(async () => {
        const { rows: [readiness] } = await database.pool.query<{ fresh: boolean | null }>(
          `SELECT (capabilities->'directProjectRunners'->>'checkedAt')::timestamptz
              >= clock_timestamp() - interval '30 seconds'
              AND (capabilities->'directProjectRunners'->'revisions') ? $2 AS fresh
            FROM execution_hosts WHERE id=$1`, [registered.id, runnerId],
        );
        if (!readiness?.fresh) await requestRecovery();
        return readiness?.fresh;
      }, { timeout: 30_000, intervals: [1_000, 2_500, 5_000] }).toBe(true);
      const directRequest = await submitInstalledRun(page, directProject.id, directTaskTitle);
      const directRunId = await verifyInstalledRun(page, database, directRequest.requestId, registered.id);
      const directDiff = await verifyInstalledRunDiff(page, directRunId);
      directCoexistence = {
        hostId: registered.id, buildId: directProject.buildId, runId: directRunId,
        diffSha256: createHash("sha256").update(directDiff).digest("hex"),
      };
    }
  }
  let releasedSlotRunId: string | undefined;
  let retainedCancellation: { commandId: string; targetCommandId: string; terminalEventId: string } | undefined;
  if (pinnedWait) {
    const matching = busyOwners.find((owner) => owner.execution_host_id === pinnedWait?.hostId);
    assert(matching);
    await stopBusyRun(matching.id);
    const { rows: [cancelled] } = await database.pool.query<NonNullable<typeof retainedCancellation>>(`SELECT id AS "commandId",
      result->>'targetCommandId' AS "targetCommandId", result->>'eventId' AS "terminalEventId"
      FROM execution_commands WHERE run_id=$1 AND kind='workspace.cancel' AND state='succeeded'
        AND result->>'quiescence'='proved' AND result->>'targetCommandId'=$2`, [matching.id, acceptedBeforePartition[0].id]);
    assert(cancelled?.terminalEventId, "The same accepted workload must have a canonical cancellation result before a successor may use its slot");
    retainedCancellation = cancelled;
    releasedSlotRunId = await verifyInstalledRun(pinnedWait.page, database, pinnedWait.requestId, pinnedWait.hostId);
    await pinnedWait.page.context().close();
  }
  // Slot pressure has been proven. Stop the remaining CLI before rolling its Web driver.
  for (const busyRun of busyOwners.filter((owner) => owner.execution_host_id !== pinnedWait?.hostId))
    await stopBusyRun(busyRun.id);
  let upgradedHost: { hostId: string; storeId: string; beforeBuild: string; afterBuild: string } | undefined;
  let checkpointRunRefused = false;
  let preUpgradeRun: StageDRunProof | undefined;
  if (values["previous-release-dir"] && firstPeerHost && installed && projectId && releasedSlotRunId) {
    const { artifact, label, connection } = firstPeerHost;
    const before = await readHostLease(artifact.hostKey);
    assert(before && connection.workloadProcess);
    assert.notEqual(artifact.manifest.buildId, installed.manifest.buildId);
    const oldDiff = await verifyInstalledRunDiff(page, releasedSlotRunId);
    preUpgradeRun = await observeInstalledRun(database, artifact, releasedSlotRunId);
    const readCheckpointSupport = async () => (await database.pool.query<{ supported: boolean }>(
      "SELECT effective_operations ? 'checkpointSession' AS supported FROM execution_host_delivery WHERE host_id=$1 AND closed_at IS NULL",
      [before.host_id],
    )).rows[0]?.supported;
    let gatedRequest: string | undefined;
    if (values["verify-checkpoint-placement"]) {
      assert.equal(await readCheckpointSupport(), false, "The older release must negotiate a profile without session checkpoints");
      await seedCheckpointGateTask(database, installed.fixture);
      const gated = await submitInstalledRun(page, projectId, checkpointGateTaskTitle, label);
      gatedRequest = gated.requestId;
      await expect.poll(() => launchStatus(page, gated.requestId), { timeout: 10_000 }).toMatchObject({
        kind: "accepted", actualExecutionHostId: null, runId: null, queueReason: "host_transport_operations_unavailable",
      });
      const debits = await database.pool.query("SELECT 1 FROM task_launch_host_reservations WHERE intent_id=$1", [gated.requestId]);
      assert.equal(debits.rowCount, 0, "An incompatible host must not receive a provisional debit");
      checkpointRunRefused = true;
    }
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
    observeArtifact(after, { ...artifact, ...replacement });
    await expect(upgradedRow).toContainText(replacement.manifest.buildId);
    await waitForAppliedProjectGrant(database.pool, after.host_id, projectId, after.generation);
    assert.equal(await verifyInstalledRunDiff(page, releasedSlotRunId), oldDiff);
    if (gatedRequest) {
      assert.equal(await readCheckpointSupport(), true, "The same supervisor must negotiate the upgraded profile");
      const requestId = gatedRequest;
      await expect.poll(() => launchStatus(page, requestId), { timeout: 25_000 }).toMatchObject({
        kind: "bound", actualExecutionHostId: after.host_id, runId: expect.any(String),
      });
      const gated = taskLaunchV2ReceiptSchema.parse(await launchStatus(page, requestId));
      assert(gated.kind === "bound" && gated.runId);
      const stopped = await page.request.post(`/api/runs/${gated.runId}/stop`, { headers: { origin } });
      const stopBody = await stopped.text();
      if (stopped.status() === 503) {
        assert.equal(JSON.parse(stopBody).details?.reason, "addressed_stop_pending", stopBody);
        const readStop = async () => (await database.pool.query<{
          run_status: string; assignment_state: string; requested: boolean;
        }>(`SELECT r.status AS run_status, a.state AS assignment_state,
            a.addressed_stop_requested_at IS NOT NULL AS requested
          FROM runs r JOIN execution_assignments a ON a.run_id=r.id
          WHERE r.id=$1 ORDER BY a.epoch DESC LIMIT 1`, [gated.runId])).rows[0];
        assert.equal((await readStop())?.requested, true, "Stop must persist its intent while setup is in flight");
        await expect.poll(async () => {
          await requestRecovery();
          return readStop();
        }, { timeout: DELIVERING_IN_FLIGHT_GRACE_MS + 30_000, intervals: [1_000, 2_500, 5_000] }).toMatchObject({
          run_status: "Abandoned", assignment_state: "released",
        });
      } else assert.equal(stopped.status(), 200, stopBody);
    }
    upgradedHost = { hostId: after.host_id, storeId: after.store_id,
      beforeBuild: artifact.manifest.buildId, afterBuild: replacement.manifest.buildId };
  }

  const verifiedRegistration = registration
    ? await verifyRegistration(
        page,
        database,
        lease.host_id,
        origin,
        registration,
        requestRecovery,
      )
    : null;
  if (values["rpe-rewind"] && installed) await seedInstalledSkill(database, root, installed.fixture.projectId);
  const wssEntry =
    values["rpe-rewind"] && installed
      ? await observeEntryCheckpoint(
          page,
          database,
          installed,
          lease.host_id,
          "wss",
        )
      : undefined;
  const wssGates =
    wssEntry && installed
      ? await observeMutationGates(
          page,
          database,
          installed,
          lease.host_id,
          "wss",
        )
      : undefined;
  if (wssEntry)
    assert.deepEqual(
      lostGitReplies.map(({ id }) => id),
      [wssEntry.checkpoint.commandId],
    );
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
  const replacementPort = await freePort();
  const replacement = await startWeb(replacementPort, webEnvironment);
  children.push(replacement);
  const { rows: [replacementInstance] } = await database.pool.query<{ instance_id: string }>(
    "SELECT instance_id FROM execution_host_instances WHERE id='singleton'",
  );
  assert(replacementInstance);
  // Establish application readiness while the existing replica still serves connector traffic.
  const challenge = await fetch(`http://127.0.0.1:${replacementPort}/api/execution-host/v1/challenge`, {
    method: "POST",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ instanceId: replacementInstance.instance_id, action: "enroll", attemptId: randomUUID() }),
    signal: AbortSignal.timeout(30_000),
  });
  await challenge.body?.cancel();
  assert.equal(challenge.status, 200, "Replacement Web must answer enrollment before the proxy sends it connector traffic");
  firstUpgradeRefusalAt = undefined;
  denyUpgrade = true;
  apiPort = replacementPort;
  if (values["blackhole-wss"]) {
    assert.equal(controlTunnels.size, 1, "Expected one live control tunnel before partition");
    const [blackhole] = controlTunnels;
    halfOpenSince = performance.now();
    blackhole();
  } else await stop(second);
  await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({
    host_id: lease.host_id, generation: String(BigInt(successor.generation) + 1n), mode: "httpsPoll",
  });
  const polled = await diagnostics(lease.host_id);
  assert.equal(polled.status(), 200);
  assert.equal((await polled.json()).version, version);
  const polledLease = await readLease();
  assert(polledLease);
  if (verifyMultiWindowTransfers) {
    await runCrossReplicaMultiWindowCheck("httpsPoll");
  }
  assert(firstUpgradeRefusalAt !== undefined);
  const fallbackAvailabilityMs = performance.now() - firstUpgradeRefusalAt;
  const halfOpenRecovery = halfOpenSince === undefined ? undefined : {
    elapsedMs: performance.now() - halfOpenSince,
    upgradeAttempts: blackholeUpgradeAttempts,
  };
  if (halfOpenRecovery) {
    assert(halfOpenRecovery.elapsedMs <= 20_000, "The daemon must recover a half-open WSS tunnel within 20 seconds");
    assert.equal(halfOpenRecovery.upgradeAttempts, 3, "HTML, reset and 502 must share the bounded Upgrade budget");
    assert.equal(polledLease.boot_id, successor.boot_id);
    assert.equal(polledLease.store_id, successor.store_id);
  }
  if (samplesPerMode) assert(fallbackAvailabilityMs <= 20_000, "HTTPS delivery must become available within 20 seconds of Upgrade refusal");
  const polledGeneration = polledLease.generation;
  await expect(row.getByText(/Active: HTTPS long polling/u)).toBeVisible({ timeout: 15_000 });
  if (runId) {
    assert(projectId);
    await waitForAppliedProjectGrant(database.pool, polledLease.host_id, projectId, polledGeneration);
    assert.equal(await verifyInstalledRunDiff(page, runId), runDiff);
  }
  if (directCoexistence) {
    const retained = await verifyInstalledRunDiff(page, directCoexistence.runId);
    assert.equal(createHash("sha256").update(retained).digest("hex"), directCoexistence.diffSha256);
  }
  let polledRunId: string | undefined;
  const verifiedPollRegistration = pollSource
    ? await verifyRegistration(page, database, polledLease.host_id, origin, pollSource, requestRecovery)
    : null;
  let lostAcceptanceRecoveryMode: "httpsPoll" | "wss" | undefined;
  if (projectId && !values["incompatible-release-dir"]) {
    if (values["lose-https-acceptance"]) loseAcceptanceSession = polledLease;
    const receipt = await submitInstalledRun(page, projectId, pollingTaskTitle, busyRuns.length > 0 ? "Replica-owned supervisor" : undefined);
    if (values["recover-https-acceptance-over-wss"]) {
      await Promise.race([acceptanceDropped.promise, delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error("The proxy did not observe both original HTTPS acceptance replies");
      })]);
      await stop(connector);
      await expect.poll(readLease, { timeout: 20_000 }).toBeUndefined();
      const directory = connectorEnvironment.MAISTER_CONNECTOR_STATE_DIRECTORY;
      const saved: { fallback?: { probeAfter?: number } } = JSON.parse(await readFile(join(directory, "transport.json"), "utf8"));
      const remaining = (saved.fallback?.probeAfter ?? 0) - Date.now();
      assert(remaining > 0 && remaining <= 5 * 60_000, "Wait for the supervisor's recorded fallback cooldown");
      await delay(remaining + 100);
      denyUpgrade = false;
      upgradePort = apiPort;
      connector = startConnector(connectorArgs, connectorEnvironment);
    }
    polledRunId = await verifyInstalledRun(page, database, receipt.requestId, lease.host_id);
    assert.notEqual(polledRunId, runId);
    await verifyInstalledRunDiff(page, polledRunId);
    if (installed && !busyRuns.length) await verifyProjectEffect(polledRunId, polledLease);
    if (values["lose-https-acceptance"]) {
      assert.equal(lostAcceptances.length, 2, "Expected both reply attempts to be lost before Web receives acceptance");
      assert.deepEqual(lostAcceptances[0], lostAcceptances[1], "The retry must carry the same command correlation");
      lostAcceptanceRecoveryMode = values["recover-https-acceptance-over-wss"] ? "wss" : "httpsPoll";
      await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({
        host_id: lease.host_id, generation: String(BigInt(polledGeneration) + 1n),
        mode: lostAcceptanceRecoveryMode, store_id: polledLease.store_id, boot_id: polledLease.boot_id,
      });
      loseAcceptanceSession = undefined;
    } else assert.equal((await readLease())?.generation, polledGeneration);
  }
  if (bulkObject && controlMode !== "wss") await sampleControl("httpsPoll", probeTasks.slice(samplesPerMode));
  async function runInstalledQuestion(installed: InstalledRunFixture, projectId: string, hostId: string) {
    await seedQuestionTask(database, root, installed.fixture);
    let recovery: { before: NonNullable<Awaited<ReturnType<typeof readLease>>>;
      after: NonNullable<Awaited<ReturnType<typeof readLease>>>; commandId: string; independent: StageDRunProof } | undefined;
    if (questionRecovery) {
      const current = await readLease();
      assert(current);
      questionAcceptanceTarget = current;
    }
    const receipt = await submitInstalledRun(page, projectId, questionTaskTitle,
      questionRecovery || busyRuns.length ? "Replica-owned supervisor" : undefined);
    const accepted = async () => taskLaunchV2ReceiptSchema.parse(await launchStatus(page, receipt.requestId));
    await expect.poll(accepted, { timeout: 45_000 }).toMatchObject({
      kind: "bound", actualExecutionHostId: hostId, runId: expect.any(String),
    });
    const bound = await accepted();
    assert(bound.kind === "bound" && bound.runId);
    const { runId: questionRunId } = bound;
    if (questionRecovery) {
      assert(questionPeer);
      const original = questionAcceptanceTarget;
      assert(original);
      const commandId = await Promise.race([questionAcceptanceDropped.promise, delay(30_000, undefined, { ref: false }).then(() => {
        throw new Error("The proxy did not observe the accepted preparation for the original Run");
      })]);
      await stop(connector);
      await expect.poll(readLease, { timeout: 25_000 }).toBeUndefined();
      questionAcceptanceTarget = undefined;
      const independentRequest = await submitInstalledRun(page, questionPeer.projectId, pollingTaskTitle, questionPeerLabel);
      const independentId = await verifyInstalledRun(page, database, independentRequest.requestId, questionPeer.hostId);
      const independent = await observeInstalledRun(database, questionPeer.artifact, independentId);
      await verifyInstalledRunDiff(page, independentId);
      assert.equal(await readLease(), undefined, "The independent Run must complete before the original supervisor returns");
      if (questionRecovery === "httpsToWss") {
        const { fallback }: { fallback?: { probeAfter?: number } } = JSON.parse(await readFile(join(
          connectorEnvironment.MAISTER_CONNECTOR_STATE_DIRECTORY, "transport.json"), "utf8"));
        const remaining = (fallback?.probeAfter ?? 0) - Date.now();
        assert(remaining > 0 && remaining <= 5 * 60_000, "Respect the installed supervisor's persisted fallback cooldown");
        await delay(remaining + 100);
      }
      denyUpgrade = questionRecovery === "wssToHttps";
      connector = startConnector(connectorArgs, connectorEnvironment);
      await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({ host_id: hostId, store_id: original.store_id,
        boot_id: original.boot_id, mode: questionRecovery === "wssToHttps" ? "httpsPoll" : "wss" });
      const after = await readLease();
      assert(after && BigInt(after.generation) > BigInt(original.generation), "Recovery must advance the delivery generation");
      recovery = { before: original, after, commandId, independent };
    }
    type CheckpointObservation = { commandId: string; runId: string; assignmentId: string; epoch: number;
      hostId: string; state: string; reason: string | null };
    let retainedCheckpoint: { storeId: string; operations: string[]; buildId: string; waiting: CheckpointObservation;
      recovered: CheckpointObservation & { receipt: Awaited<ReturnType<typeof observeInstalledCheckpoint>> } } | undefined;
    const readCheckpoint = async () => (await database.pool.query<{
      id: string; run_id: string; assignment_id: string; epoch: number; assignment_state: string; host_id: string; state: string; reason: string | null;
    }>(`SELECT command.id, command.run_id, command.execution_assignment_id AS assignment_id,
        command.assignment_epoch AS epoch, command.execution_host_id AS host_id,
        assignment.state AS assignment_state, command.state, command.last_error->'details'->>'reason' AS reason
        FROM execution_commands command JOIN execution_assignments assignment ON assignment.id=command.execution_assignment_id
        WHERE command.run_id=$1 AND command.kind='session.checkpoint'`, [questionRunId])).rows[0];
    const checkpointObservation = (row: NonNullable<Awaited<ReturnType<typeof readCheckpoint>>>): CheckpointObservation => ({
      commandId: row.id, runId: row.run_id, hostId: row.host_id, assignmentId: row.assignment_id,
      epoch: row.epoch, state: row.state, reason: row.reason,
    });
    if (narrowRelease && questionBarrier) {
      const readPrompt = async () => (await database.pool.query<{ assignment_id: string; state: string }>(
        `SELECT execution_assignment_id AS assignment_id,state FROM execution_commands
         WHERE run_id=$1 AND kind='session.prompt'`, [questionRunId],
      )).rows[0];
      try {
        await expect.poll(readPrompt, { timeout: 75_000, message: `Wait for the original prompt receipt on ${questionRunId}` })
          .toMatchObject({ state: "accepted" });
      } catch (error) {
        const { rows } = await database.pool.query(
          `SELECT run.status, node.error_code, node.error_reason, command.kind, command.state,
             coalesce(command.last_error->'details'->>'reason', command.last_error->>'reason') AS command_reason
           FROM runs run LEFT JOIN execution_commands command ON command.run_id=run.id
           LEFT JOIN node_attempts node ON node.run_id=run.id WHERE run.id=$1`, [questionRunId],
        );
        console.log(JSON.stringify({ questionRunId, promptAdmission: rows }));
        throw error;
      }
      const original = await readPrompt();
      const fullLease = await readLease();
      assert(original && fullLease);
      await stop(connector);
      await expect.poll(readLease, { timeout: 25_000 }).toBeUndefined();
      const limited = startConnector(["--use-env-proxy", narrowRelease.main], connectorEnvironment);
      await expect.poll(readLease, { timeout: 25_000, message: "Attach the compatible narrower signed build" }).toMatchObject({
        host_id: fullLease.host_id, mode: "httpsPoll", store_id: fullLease.store_id, boot_id: fullLease.boot_id,
        generation: String(BigInt(fullLease.generation) + 1n),
      });
      const readCapability = async () => (await database.pool.query<{ operations: string[] }>(
        "SELECT effective_operations AS operations FROM execution_host_delivery WHERE host_id=$1 AND closed_at IS NULL", [fullLease.host_id],
      )).rows[0];
      const capability = await readCapability();
      assert(capability && !capability.operations.includes("checkpointSession"), "The signed older connector must negotiate without checkpoints");
      await writeFile(questionBarrier, "release");
      await expect.poll(readCheckpoint, { timeout: 20_000, message: `Retain the checkpoint for ${questionRunId} on the narrow profile` }).toMatchObject({
        assignment_id: original.assignment_id, assignment_state: "active", host_id: fullLease.host_id,
        state: "queued", reason: "waiting_for_transport_capability",
      });
      const waiting = await readCheckpoint();
      const narrowed = await readLease();
      assert(waiting && narrowed);
      artifactObservations.push({ hostId, storeId: narrowed.store_id, buildId: narrowRelease.manifest.buildId });
      await expect(row.getByText("Slots: 1 / 1", { exact: true })).toBeVisible();
      await stop(limited);
      await expect.poll(readLease, { timeout: 25_000 }).toBeUndefined();
      connector = startConnector(connectorArgs, connectorEnvironment);
      const generation = String(BigInt(narrowed.generation) + 1n);
      await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({
        host_id: fullLease.host_id, mode: "httpsPoll", store_id: fullLease.store_id, generation,
      });
      assert((await readCapability())?.operations.includes("checkpointSession"), "The restored lease must support checkpoints");
      // Use the production scheduler entry point instead of depending on the phase of its periodic sweep.
      await expect.poll(async () => {
        const checkpoint = await readCheckpoint();
        if (checkpoint?.state !== "queued") return checkpoint;
        await requestRecovery();
        return readCheckpoint();
      }, { timeout: 25_000, intervals: [5_000], message: `Reconcile the original checkpoint on generation ${generation}` }).toMatchObject({
        id: waiting.id, assignment_id: original.assignment_id, state: "succeeded",
      });
      const recovered = await readCheckpoint();
      assert(recovered);
      const observedRecovery = checkpointObservation(recovered);
      retainedCheckpoint = { storeId: narrowed.store_id, operations: capability.operations, buildId: narrowRelease.manifest.buildId,
        waiting: checkpointObservation(waiting),
        recovered: { ...observedRecovery, receipt: await observeInstalledCheckpoint(database, installed, observedRecovery) } };
    }
    type ActiveQuestion = { id: string; prompt: string };
    const readQuestion = async (): Promise<ActiveQuestion | undefined> => (await database.pool.query<ActiveQuestion>(
      `SELECT id,prompt FROM hitl_requests WHERE run_id=$1 AND kind='agent_question'
        AND activation_state='active' AND responded_at IS NULL AND superseded_at IS NULL`, [questionRunId],
    )).rows[0];
    const recoverQuestion = async (): Promise<ActiveQuestion | undefined> => {
      const active = await readQuestion();
      if (active) return active;
      // Terminal prompt evidence and the closed incarnation can project after
      // the checkpoint receipt. Drive recovery until Web can see them.
      await requestRecovery();
      return readQuestion();
    };
    try {
      await expect.poll(retainedCheckpoint ? recoverQuestion : readQuestion, {
        timeout: 75_000, ...(retainedCheckpoint ? { intervals: [5_000] } : {}),
      }).toMatchObject({
        id: expect.any(String), prompt: "What marker should the enrolled supervisor append?",
      });
    } catch (error) {
      const { rows } = await database.pool.query(
        `SELECT run.status, command.kind, command.state, command.terminal_event_id,
           command.last_error->>'code' AS error_code,
           coalesce(command.last_error->'details'->>'reason', command.last_error->>'reason') AS error_reason
         FROM runs run LEFT JOIN execution_commands command ON command.run_id=run.id WHERE run.id=$1`, [questionRunId],
      );
      const { rows: pendingQuestions } = await database.pool.query(
        `SELECT question.id,question.activation_state,question.superseded_at,question.flow_reconciled_at,
           incarnation.state AS incarnation_state
         FROM hitl_requests question LEFT JOIN run_session_incarnations incarnation
           ON incarnation.id::text=question.schema->'flowQuestion'->>'incarnationId'
         WHERE question.run_id=$1`, [questionRunId],
      );
      console.log(JSON.stringify({ questionRunId, questionRunState: rows, pendingQuestions }));
      throw error;
    }
    const question = await readQuestion();
    const beforeQuestionReconnect = await readLease();
    assert(question && beforeQuestionReconnect);
    if (!retainedCheckpoint && !recovery) {
      await stop(connector);
      await expect.poll(readLease, { timeout: 25_000 }).toBeUndefined();
      connector = startConnector(connectorArgs, connectorEnvironment);
      await expect.poll(readLease, { timeout: 25_000 }).toMatchObject({
        host_id: lease.host_id, mode: beforeQuestionReconnect.mode, boot_id: beforeQuestionReconnect.boot_id,
        generation: String(BigInt(beforeQuestionReconnect.generation) + 1n),
      });
    }
    await page.goto(`/runs/${questionRunId}`);
    const form = page.getByTestId("pending-input-card").filter({ hasText: question.prompt })
      .getByTestId("agent-question-response");
    const marker = `Stage D marker ${randomUUID()}`;
    await form.getByRole("textbox", { name: "Marker" }).fill(marker);
    const delivered = page.waitForResponse((reply) => reply.request().method() === "POST" && reply.url().endsWith(`/hitl/${question.id}/respond`));
    void delivered.catch(() => {});
    await form.getByRole("button", { name: "Answer clarification" }).click();
    assert.equal((await delivered).status(), 202);
    const readQuestionRun = async () => (await database.pool.query<{
      status: string;
      current_step_id: string;
      resume_started_at: Date | null;
      resume_requested_at: Date | null;
      attempts: Array<{ attempt: number; status: string; ordinal: number; resume_kind: string | null }>;
    }>(`SELECT run.status, run.current_step_id, run.resume_started_at, run.resume_requested_at,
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
      const { rows: owners } = await database.pool.query(
        `SELECT a.id,a.state,a.released_reason,host.readiness,host.readiness_reason,
           slot.assignment_id IS NOT NULL AS has_reservation,
           lease.generation,lease.closed_at IS NULL AND lease.expires_at > statement_timestamp() AS lease_active,
           lease.effective_operations ?& ARRAY['createSession','startPrompt','checkpointSession'] AS can_resume
         FROM execution_assignments a JOIN execution_hosts host ON host.id=a.execution_host_id
         LEFT JOIN execution_host_slot_reservations slot ON slot.assignment_id=a.id
         LEFT JOIN execution_host_delivery lease ON lease.host_id=host.id WHERE a.run_id=$1 ORDER BY a.epoch`, [questionRunId],
      );
      const { rows: answers } = await database.pool.query(
        `SELECT activation_state,flow_answer_accepted_at IS NOT NULL AS accepted,responded_at IS NOT NULL AS delivered
         FROM hitl_requests WHERE run_id=$1 AND kind='agent_question'`, [questionRunId],
      );
      console.log(JSON.stringify({ questionRunId, state: await readQuestionRun(), commands: rows, owners, answers }));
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
    const readAnswered = async () => (await database.pool.query<{ delivered: boolean }>(
      `SELECT responded_at IS NOT NULL AND flow_answer_accepted_at IS NOT NULL AS delivered FROM hitl_requests WHERE run_id=$1`,
      [questionRunId],
    )).rows;
    await expect.poll(readAnswered, { timeout: 10_000 }).toEqual([{ delivered: true }]);
    const answered = await readAnswered();
    const originalGrant = await database.pool.query(
      `SELECT t.revoked_at IS NOT NULL AS revoked,t.scopes ? 'hitl:request' AS scoped
       FROM hitl_requests h JOIN project_tokens t ON t.id=h.schema->>'tokenId'
       WHERE h.run_id=$1 AND h.kind='agent_question'`,
      [questionRunId],
    );
    assert.deepEqual(originalGrant.rows, [{ revoked: true, scoped: true }]);
    console.log(
      JSON.stringify({
        event: "IT-RPW-05",
        hostId,
        runId: questionRunId,
        allowed: "ask_human",
        denied: "hitl_list",
        revoked: true,
      }),
    );
    if (recovery && questionRecovery) {
      const recovered = await observeInstalledRun(database, installed, questionRunId, "workspace.prepare");
      assert.equal(recovery.commandId, recovered.commandId);
      const observations = await readQuestionRun();
      assert(observations);
      const identity = (value: typeof recovery.before) => ({ hostId: value.host_id, storeId: value.store_id,
        mode: value.mode, generation: value.generation });
      qualificationObservations[`D-C/${questionRecovery}`] = { runs: [recovered, recovery.independent], facts: {
        recoveredRunId: questionRunId, independentRunId: recovery.independent.runId,
        before: identity(recovery.before), after: identity(recovery.after), lostAcceptanceCommandId: recovery.commandId,
        matchedReceiptCommandId: recovered.commandId, executionCount: observations.attempts.length,
        resultCount: content.diff.split("\n").filter((line) => line === `+${marker}`).length,
        humanInput: { runId: questionRunId, id: question.id, delivered: answered[0].delivered },
        diffSha256: createHash("sha256").update(content.diff).digest("hex"),
      } };
    }
    const answeredQuestion = { runId: questionRunId, questionId: question.id };
    return { answeredQuestion, retainedCheckpoint };
  }
  const { answeredQuestion, retainedCheckpoint } = values["workload-question"] && projectId && installed
    ? await runInstalledQuestion(installed, projectId, lease.host_id) : {};
  let capacityGeneration: string | undefined;
  if (installed) {
    const active = await readLease();
    assert(active);
    await exec(process.execPath, [...connectorArgs, "--connector-cli", "set-slots", "2"], { env: connectorEnvironment });
    capacityGeneration = String(BigInt(active.generation) + 1n);
    await expect.poll(readLease, { timeout: 10_000 }).toMatchObject({
      host_id: lease.host_id, generation: capacityGeneration, mode: active.mode,
    });
    await expect(row.getByText("Slots: 0 / 2", { exact: true })).toBeVisible({ timeout: 10_000 });
  }
  const polledEntry = values["rpe-rewind"] && installed
    ? await observeEntryCheckpoint(page, database, installed, lease.host_id, "httpsPoll") : undefined;
  const polledGates = polledEntry && installed ? await observeMutationGates(page, database, installed, lease.host_id, "httpsPoll") : undefined;
  if (polledEntry) {
    const dropped = lostGitReplies.filter(({ mode }) => mode === "httpsPoll");
    assert.deepEqual(dropped.map(({ id }) => id), [polledEntry.checkpoint.commandId, polledEntry.checkpoint.commandId]);
    assert.equal(dropped[0].correlationId, dropped[1].correlationId);
  }
  let rewoundStore: { hostId: string; beforeBootId: string; afterBootId: string; generation: string } | undefined;
  if (storedState && installed) {
    const before = await readLease();
    assert(before && connection.workloadProcess && runId && projectId);
    const readFrontier = async () => (await database.pool.query<{ last_ack_confirmed_sequence: string }>(
      `SELECT last_ack_confirmed_sequence FROM execution_event_streams
       WHERE execution_host_id=$1 AND state='active'`, [before.host_id],
    )).rows[0]?.last_ack_confirmed_sequence;
    await expect.poll(readFrontier, { timeout: 15_000 }).toMatch(/^\d+$/u);
    const [busyTitle] = await seedBusyHostTasks(database, installed.fixture);
    const request = await submitInstalledRun(page, projectId, busyTitle);
    const unsettledRun = await waitForOccupiedSlot(database, request.requestId, before.host_id);
    const acknowledged = await readFrontier();
    const accepted = await runningCommand(unsettledRun);
    expect(accepted).toEqual([expect.objectContaining({ state: "accepted" })]);
    await stop(connector);
    await stop(connection.workloadProcess);
    await expect.poll(readLease, { timeout: 15_000 }).toBeUndefined();
    for (const extension of ["-wal", "-shm"]) await rm(storedState.path + extension, { force: true });
    await cp(storedState.snapshot, storedState.path, { force: true });
    await rm(installed.socketPath, { force: true });
    connection.workloadProcess = await startArchivedWorkload(installed);
    connector = startConnector(connectorArgs, connectorEnvironment);
    const generation = String(BigInt(before.generation) + 1n);
    await expect.poll(readLease, { timeout: 20_000 }).toMatchObject({
      host_id: before.host_id, store_id: before.store_id, generation,
    });
    const after = await readLease();
    assert(after);
    assert.notEqual(after.boot_id, before.boot_id);
    await expect(row.getByText(/workload store is behind MAIster/u)).toBeVisible();
    await expect(row.getByText("Slots: 1 / 2", { exact: true })).toBeVisible();
    const { rows } = await database.pool.query<{ effective_operations: string[] }>(
      "SELECT effective_operations FROM execution_host_delivery WHERE host_id=$1", [before.host_id],
    );
    assert(rows[0].effective_operations.includes("getCommandReceipt"));
    assert(!rows[0].effective_operations.includes("sendWorkspaceWorkload"));
    assert.equal(await readFrontier(), acknowledged);
    assert.deepEqual(await runningCommand(unsettledRun), accepted);
    rewoundStore = { hostId: before.host_id, beforeBootId: before.boot_id, afterBootId: after.boot_id, generation };
  }
  await row.getByRole("button", { name: "Revoke", exact: true }).click();
  await expect(row.getByRole("status")).toContainText(hostKey);
  await row.getByRole("button", { name: "Confirm revocation" }).click();
  await expect(row.getByText("Host credential revoked.")).toBeVisible({ timeout: 15_000 });
  await expect.poll(readLease, { timeout: 5_000 }).toBeUndefined();
  if (values["incompatible-release-dir"]) {
    assert(installed && upgradedHost && retainedCheckpoint && answeredQuestion && preUpgradeRun && checkpointRunRefused);
    const revokedBefore = sessionRefusals.filter((status) => status === 403).length;
    await stop(connector);
    const revokedConnector = startConnector(connectorArgs, connectorEnvironment);
    await expect.poll(() => sessionRefusals.filter((status) => status === 403).length).toBeGreaterThan(revokedBefore);
    await stop(revokedConnector);
    assert.equal(await readLease(), undefined);

    const incompatible = await prepareInstalledHost(join(root, "incompatible"), resolve(values["incompatible-release-dir"]),
      `eh_${randomUUID().replaceAll("-", "")}`, installed.fixture);
    const incompatibleBefore = sessionRefusals.filter((status) => status === 426).length;
    const rejected = await startEnrolledHost("Incompatible wire supervisor", incompatible);
    await expect.poll(() => sessionRefusals.filter((status) => status === 426).length).toBeGreaterThan(incompatibleBefore);
    await expect(settings.getByRole("row").filter({ hasText: "Incompatible wire supervisor" }))
      .toContainText("Upgrade the supervisor or MAIster to a shared wire protocol version.");
    assert.equal(await readHostLease(incompatible.hostKey), undefined);
    const { rows: [identity] } = await database.pool.query<{ host_id: string; store_id: string }>(`SELECT enrollment.host_id,enrollment.store_id
      FROM execution_host_enrollments enrollment JOIN execution_hosts host ON host.id=enrollment.host_id WHERE host.host_key=$1`,
    [incompatible.hostKey]);
    assert(identity);
    artifactObservations.push({ hostId: identity.host_id, storeId: identity.store_id, buildId: incompatible.manifest.buildId });
    await stop(rejected.connector);
    qualificationObservations["D-D/mixed"] = {
      runs: [preUpgradeRun, await observeInstalledRun(database, installed, answeredQuestion.runId, "workspace.prepare")], facts: {
        upgrade: { ...upgradedHost, compatibleRun: { runId: preUpgradeRun.runId, buildId: upgradedHost.beforeBuild } },
        narrow: { ...retainedCheckpoint, checkpointRunRefused },
        incompatible: { hostId: identity.host_id, buildId: incompatible.manifest.buildId, status: 426, noDelivery: true },
        revoked: { hostId: lease.host_id, status: 403, noDelivery: true },
      },
    };
  }
  let directConversion: { hostId: string; storeId: string; streamId: string; frontier: string; diffSha256: string; rollbackFence: true; restored: true } | undefined;
  if (values["convert-direct"]) {
    assert(directProject && directCoexistence && installed);
    const { hostId: retainedHostId, runId: retainedRunId, diffSha256 } = directCoexistence;
    const frontier = async () => (await database.pool.query<{
      stream_id: string; last_ack_confirmed_sequence: string | null; last_contiguous_sequence: string | null;
    }>(`SELECT stream_id,last_ack_confirmed_sequence::text,last_contiguous_sequence::text FROM execution_event_streams
          WHERE execution_host_id=$1 AND state='active'`, [retainedHostId])).rows[0];
    await expect.poll(async () => {
      const stream = await frontier();
      return Boolean(stream?.last_ack_confirmed_sequence && stream.last_ack_confirmed_sequence === stream.last_contiguous_sequence);
    }, { timeout: 15_000 }).toBe(true);
    const before = await frontier();
    await stop(replacement);
    const drainedEnv = { ...webEnvironment, MAISTER_SELECTED_EXECUTION_HOST_DRAIN: "1" };
    const drained = await startWeb(secondPort, drainedEnv);
    children.push(drained);
    apiPort = secondPort;
    upgradePort = secondPort;
    await stop(directProject.process);
    await assert.rejects(fetch(directOrigin + "/health"), "The predecessor must close its direct listener");
    const converted = { ...directProject.artifact, main: installed.main };
    await startArchivedWorkload(converted);
    const connectorDir = join(converted.root, "connector");
    await mkdir(connectorDir, { mode: 0o700 });
    const connectorEnvironment = { ...process.env, MAISTER_CONNECTOR_STATE_DIRECTORY: connectorDir,
      MAISTER_WORKLOAD_SOCKET: converted.socketPath, NODE_EXTRA_CA_CERTS: cert, HTTPS_PROXY: proxyUrl, NO_PROXY: "" };
    const connectorArgs = ["--use-env-proxy", converted.main];
    const { stdout } = await exec(process.execPath, [...connectorArgs, "--connector-cli", "prepare-conversion", "--instance", origin],
      { env: connectorEnvironment });
    const witness = readDirectHostConversion(JSON.parse(stdout));
    assert(witness && witness.streamId === before.stream_id && witness.acknowledgedThrough === before.last_ack_confirmed_sequence);
    const invitePath = "/api/admin/execution-hosts/invitations";
    const label = "Converted direct supervisor";
    const invite = { label, owner: { kind: "instance" }, directConversion: witness };
    const invalid = await page.request.post(invitePath, { headers: { origin }, data: {
      ...invite, directConversion: { ...witness, acknowledgedThrough: String(BigInt(witness.acknowledgedThrough) + 1n) },
    } });
    assert.equal(invalid.status(), 409);
    assert.equal((await invalid.json()).details?.reason, "direct_host_frontier_mismatch");
    const offer = await page.request.post(invitePath, { headers: { origin }, data: invite });
    assert.equal(offer.status(), 201, offer.ok() ? undefined : await offer.text());
    const { invitation }: { invitation: string } = await offer.json();
    const enrollment = launch([...connectorArgs, "--connector-cli", "enroll", "--instance", origin, "--invitation-stdin", "--slots", "1"], connectorEnvironment);
    enrollment.stdout.resume();
    enrollment.stdin.end(invitation + "\n");
    assert.equal((await once(enrollment, "exit"))[0], 0, "Redeem the converted store using its protected key");
    denyUpgrade = false;
    startConnector(connectorArgs, connectorEnvironment);
    await expect.poll(() => readHostLease(converted.hostKey), { timeout: 15_000 }).toMatchObject({
      host_id: retainedHostId, store_id: witness.storeId, mode: "wss", generation: "1",
    });
    await approveInstalledHost(page, directProject.id, retainedHostId, origin);
    await waitForAppliedProjectGrant(database.pool, retainedHostId, directProject.id, "1");
    const retained = await verifyInstalledRunDiff(page, retainedRunId);
    assert.equal(createHash("sha256").update(retained).digest("hex"), diffSha256);
    await Promise.all(children.map(stop));
    const backupFrontier = await frontier();
    assert(backupFrontier && backupFrontier.stream_id === witness.streamId && backupFrontier.last_contiguous_sequence);
    const restoreName = "stage_d_restored";
    const checkedPostgres = async (command: readonly string[]): Promise<void> => {
      const result = await database.container.exec([...command]);
      assert.equal(result.exitCode, 0, `Disposable database backup or restore failed: ${command[0]}`);
    };
    await checkedPostgres(["pg_dump", "-U", "test", "-d", "stage_d_replicas", "--no-owner", "--no-privileges", "-Fc", "-f", "/tmp/stage-d-restore.dump"]);
    await checkedPostgres(["createdb", "-U", "test", restoreName]);
    await checkedPostgres(["pg_restore", "-U", "test", "-d", restoreName, "--exit-on-error", "/tmp/stage-d-restore.dump"]);
    const restoreUrl = new URL(database.databaseUrl);
    restoreUrl.pathname = `/${restoreName}`;
    const restored = new Client({ connectionString: restoreUrl.href });
    await restored.connect();
    try {
      const { rows: [restoredFrontier] } = await restored.query(
        `SELECT stream_id,last_ack_confirmed_sequence::text,last_contiguous_sequence::text FROM execution_event_streams
         WHERE execution_host_id=$1 AND state='active'`, [retainedHostId],
      );
      assert.deepEqual(restoredFrontier, backupFrontier, "Restore preserves the exact quiescent stream frontier");
    } finally {
      await restored.end();
    }
    const workloadDirectory = join(converted.root, "workload");
    const snapshot = join(root, "supervisor-backup");
    await mkdir(snapshot, { mode: 0o700 });
    for (const [name, location] of [["workload", workloadDirectory], ["connector", connectorDir]]) {
      await cp(location, join(snapshot, name), { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
      await rename(location, join(root, `pre-restore-${name}`));
      await cp(join(snapshot, name), location, { recursive: true, verbatimSymlinks: true, preserveTimestamps: true });
    }
    const maintenance = await startWeb(firstPort, { ...drainedEnv, DB_URL: restoreUrl.href, MAISTER_UPGRADE_MAINTENANCE: "1" });
    children.push(maintenance);
    apiPort = firstPort;
    upgradePort = firstPort;
    await rm(converted.socketPath, { force: true });
    await startArchivedWorkload(converted);
    startConnector(connectorArgs, connectorEnvironment);
    const maintenanceDb = new Client({ connectionString: restoreUrl.href });
    await maintenanceDb.connect();
    try {
      await expect.poll(async () => (await maintenanceDb.query(
        `SELECT lease.host_id, lease.generation::text, enrollment.store_id,
           stream.stream_id, stream.last_contiguous_sequence >= $2::bigint AS frontier_preserved
           FROM execution_host_delivery lease JOIN execution_host_enrollments enrollment USING (host_id)
           JOIN execution_event_streams stream ON stream.execution_host_id=lease.host_id AND stream.state='active'
           WHERE lease.host_id=$1 AND lease.closed_at IS NULL`, [retainedHostId, backupFrontier.last_contiguous_sequence],
      )).rows[0], { timeout: 30_000 }).toMatchObject({
        host_id: retainedHostId, store_id: witness.storeId, generation: "2",
        stream_id: witness.streamId, frontier_preserved: true,
      });
      await waitForAppliedProjectGrant(maintenanceDb, retainedHostId, directProject.id, "2");
    } finally {
      await maintenanceDb.end();
    }
    const blocked = await page.request.post(invitePath, { headers: { origin }, data: { label: "Paused intake", owner: { kind: "instance" } } });
    assert.equal(blocked.status(), 409);
    assert.equal((await blocked.json()).details?.reason, "upgrade_maintenance_fence");
    assert.equal(await verifyInstalledRunDiff(page, retainedRunId), retained);
    directConversion = { hostId: retainedHostId, storeId: witness.storeId, streamId: witness.streamId,
      frontier: witness.acknowledgedThrough, diffSha256, rollbackFence: true, restored: true };
  }
  return JSON.stringify({
    evidence: "stage-d-production-web-two-replicas", webPids: [first.pid, second.pid, replacement.pid],
    ...(wssEntry && polledEntry ? { wssEntry, polledEntry, wssGates, polledGates, lostGitReplies } : {}),
    webBuildId: (await readFile(join(process.cwd(), ".next/BUILD_ID"), "utf8")).trim(),
    hostId: lease.host_id, previousGeneration: lease.generation, recoveredGeneration: successor?.generation,
    polledGeneration, capacityGeneration,
    ...(projectEffects.length ? { projectEffects } : {}),
    ...(verifiedRegistration ? { verifiedRegistration, verifiedPollRegistration } : {}),
    tls: true,
    crossReplicaDiagnostics: true,
    proxyRejectedUpgrade: true,
    controlledWorkloadSocket: installed === null,
    artifactBuild: installed?.manifest.buildId,
    runId,
    polledRunId,
    qualification: qualificationObservations,
    artifacts: values["rpe-rewind"] && values["rpe-registration"]
      ? await Promise.all(artifactObservations.map(async (observation) => {
          const host = peersByHost.get(observation.hostId);
          assert(host && host.manifest.buildId === observation.buildId, "Missing remote project probe installation");
          const sha256 = (await readFile(resolve(host.main, "../../../archive.sha256"), "utf8")).trim();
          return { ...observation, sha256 };
        }))
      : artifactObservations,
    ...(busyOwners.length
      ? { occupiedPeers: busyOwners, releasedSlotRunId }
      : {}),
    ...(httpsEnrollment ? { httpsEnrollment } : {}),
    ...(partitionedRun ? { partitionedRun, retainedCommandId: acceptedBeforePartition[0].id, partitionRecoveryMode } : {}),
    ...(retainedCancellation ? { retainedCancellation } : {}),
    ...(lostAcceptances.length ? { lostAcceptances, lostAcceptanceRecoveryMode } : {}),
    ...(runnerAccessRestored ? { runnerAccessRestored } : {}),
    ...(answeredQuestion ? { answeredQuestion } : {}),
    ...(retainedCheckpoint ? { retainedCheckpoint } : {}),
    ...(controlSamples.length ? { controlSamples, controlLoad: { fallbackAvailabilityMs, pollCounts, ...controlBulk.observation() } } : {}),
    ...(halfOpenRecovery ? { halfOpenRecovery } : {}),
    ...(rewoundStore ? { rewoundStore } : {}),
    ...(upgradedHost ? { upgradedHost } : {}),
    ...(directCoexistence ? { directCoexistence } : {}),
    ...(directConversion ? { directConversion } : {}),
    ...(multiWindowTransfers.length ? { multiWindowTransfers } : {}),
    ...(runDiff ? { runDiffSha256: createHash("sha256").update(runDiff).digest("hex") } : {}),
  });
}

let completedReport: string;
try {
  completedReport = await qualifyBetweenReplicas();
} catch (error) {
  if (browserAuthorizationOnly) {
    // Playwright navigation and form diagnostics can contain authorization material.
    throw new Error(`Browser authorization qualification failed during ${browserCheckpoint}`);
  }
  throw error;
} finally {
  await browser?.close();
  await Promise.all(children.map(stop));
  await browserIdp?.stop();
  for (const socket of sockets) socket.destroy();
  await Promise.all(servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))));
  await Promise.all([database.stop(), previousDatabase?.stop()]);
  await rm(root, { recursive: true, force: true, maxRetries: 4, retryDelay: 100 });
}
if (browserAuthorizationOnly) auditBrowserTransports();
console.log(completedReport);
