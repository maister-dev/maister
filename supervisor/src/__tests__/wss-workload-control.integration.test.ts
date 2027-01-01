import { execFile, execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer as createHttpsServer } from "node:https";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { promisify } from "node:util";

import { expect, it, vi } from "vitest";
import { WebSocket, WebSocketServer } from "ws";

import {
  createProjectChecks,
  verifyProjectObservation,
} from "../../../runtime/project-checks";
import * as prAdapters from "../../../runtime/pull-request";
import { deliveryRequestPaths } from "../../../runtime/execution-host-http-proof";
import { runHttpsControlChannel } from "../connector/poll-channel";
import {
  permitsExecutionHostControl,
  readWssReply,
  type ExecutionHostControl,
} from "../../../runtime/execution-host-control";
import {
  CAPABILITY_PROFILE_HEADER,
  CAPABILITY_PROFILE_V2,
  EXECUTION_HOST_KEY_HEADER,
  WORKSPACE_BRANCH_UPDATE_HEADER,
} from "../../../runtime/execution-host-address";
import {
  EXECUTION_ISOLATION,
  intersectOperations,
  WORKSPACE_RETAINED_BRANCH_UPDATE,
  workloadVariants,
} from "../../../runtime/execution-host-profile";
import { parseExecutionHostCapabilities } from "../../../runtime/structured-ask-capability";
import { artifactExecutionProfile } from "../artifact-execution-profile";
import { HOST_STATE_SCHEMA_VERSION } from "../host-state";
import {
  MAX_LOGICAL_OBJECT_BYTES,
  MAX_OBJECT_RESPONSE_BYTES,
  MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
  OBJECT_DATA_PROTOCOL,
  objectDataFrames,
  planObjectUploadWindows,
  readObjectWindowAck,
  readObjectWindowWssAuthorization,
  verifyObjectWindowWssAuthorization,
  type ObjectWindowAck,
  type ObjectWindowOffer,
} from "../../../runtime/execution-host-object-transfer";
import { decodeControlJson } from "../../../runtime/execution-host-reads";
import {
  objectDigest,
  STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
} from "../../../runtime/object-integrity";
import {
  isWorkspaceRetainedRequest,
  WORKSPACE_WORKLOAD_FILE,
  workspaceEvidenceDigest,
  type WorkspacePublishRequest,
  type WorkspaceRestartState,
} from "../../../runtime/workspace-prepare";
import { reviewedArchive } from "./_fixtures/mcp-distribution";
import { prepareMcpDistribution } from "../mcp-distribution";
import {
  bindWorkloadControl,
  executeWorkloadControl,
} from "../connector/read-dispatch";
import { assertConnectorPreparationCapacity, saveConnectorState } from "../connector/state";
import { WORKSPACE_PR_WRITE_TIMEOUT_MS } from "../workspace-publication";

import {
  bootHost,
  cleanupRuntimeRoot,
  createEnvelope,
  envelope,
  fixtureIsolationCapability,
  fixtureSupervisorRelease,
  waitFor,
} from "./_fixtures/boot-host";

const exec = promisify(execFile);

async function tlsGitSource(
  root: string,
  repo: string,
  home: string,
  cert: string,
  key: string,
  writes: { receivePacks: number },
) {
  const remote = "team/registration-wss.git";
  await mkdir(join(root, "team"), { recursive: true });
  execFileSync("git", ["clone", "--bare", "--quiet", repo, join(root, remote)]);
  execFileSync("git", [
    "-C",
    join(root, remote),
    "config",
    "http.receivepack",
    "true",
  ]);
  const head = execFileSync("git", ["-C", repo, "rev-parse", "HEAD"], {
    encoding: "utf8",
  }).trim();
  const server = createHttpsServer(
    { cert: await readFile(cert), key: await readFile(key) },
    async (req, res) => {
      try {
        const url = new URL(req.url ?? "/", "https://127.0.0.1");
        const receiving = url.pathname === `/${remote}/git-receive-pack`;
        if (
          !(
            (req.method === "GET" &&
              url.pathname === `/${remote}/info/refs` &&
              (url.search === "?service=git-upload-pack" ||
                url.search === "?service=git-receive-pack")) ||
            (req.method === "POST" &&
              (url.pathname === `/${remote}/git-upload-pack` || receiving))
          )
        ) {
          res.writeHead(404).end();
          return;
        }
        if (receiving) writes.receivePacks++;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(Buffer.from(chunk));
        const body = Buffer.concat(chunks);
        const response = execFileSync("git", ["http-backend"], {
          input: body,
          maxBuffer: 64 * 1024 * 1024,
          env: {
            ...process.env,
            GIT_HTTP_EXPORT_ALL: "1",
            GIT_PROJECT_ROOT: root,
            PATH_INFO: url.pathname,
            REQUEST_METHOD: req.method,
            QUERY_STRING: url.search.slice(1),
            CONTENT_TYPE: req.headers["content-type"],
            CONTENT_LENGTH: String(body.byteLength),
          },
        });
        const end = response.indexOf("\r\n\r\n");
        if (end < 0) throw new Error("Missing git http-backend CGI header boundary");
        for (const line of response.subarray(0, end).toString().split("\r\n")) {
          const i = line.indexOf(":");
          if (i <= 0) throw new Error("Invalid git http-backend CGI header");
          const name = line.slice(0, i);
          const value = line.slice(i + 1).trim();
          if (name.toLowerCase() === "status") {
            const status = /^([1-5]\d{2})(?: |$)/u.exec(value);
            if (!status) throw new Error("Invalid git http-backend status");
            res.statusCode = Number(status[1]);
          } else {
            res.setHeader(name, value);
          }
        }
        res.end(response.subarray(end + 4));
      } catch (error) {
        if (res.headersSent) {
          res.destroy(error instanceof Error ? error : new Error("Git backend failed"));
          return;
        }
        res.writeHead(500).end("Git fixture backend failed");
      }
    },
  );
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string")
    throw new Error("Expected loopback HTTPS git server");
  const locator = "https://127.0.0.1:" + address.port + "/" + remote;
  execFileSync("git", [
    "config",
    "--file",
    join(home, ".gitconfig"),
    "http." + locator + ".sslCAInfo",
    cert,
  ]);
  return { locator, head, server };
}

async function pollWorkloadOnce(
  root: string,
  hostKey: string,
  effectiveOperations: readonly string[],
  payload: unknown,
  admitLocalSlot: () => Promise<void> = async () => {},
) {
  const trust = getCACertificates("default");
  const cert = await readFile(join(root, "loopback.crt"), "utf8");
  const key = await readFile(join(root, "loopback.key"));
  const scope = { sessionId: randomUUID(), generation: "4" };
  const stop = new AbortController();
  const correlationId = randomUUID();
  const replies: ReturnType<typeof readWssReply>[] = [];
  let sent = false;
  const endpoint = createHttpsServer({ key, cert }, async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk);
    const { pollNonce, frames } = JSON.parse(Buffer.concat(chunks).toString());
    if (req.url === deliveryRequestPaths.receive && !sent) {
      sent = true;
      res.end(
        JSON.stringify({
          pollNonce,
          frames: [{ ...scope, kind: "command", correlationId, payload }],
        }),
      );
      return;
    }
    if (req.url === deliveryRequestPaths.send && frames.length) {
      replies.push(...frames.map((frame: unknown) => readWssReply(frame)));
      res.once("finish", () => stop.abort());
    }
    res.writeHead(204).end();
  });
  try {
    setDefaultCACertificates([...trust, cert]);
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const address = endpoint.address();
    if (!address || typeof address === "string")
      throw new Error("Expected HTTPS fixture");
    await runHttpsControlChannel({
      origin: `https://127.0.0.1:${address.port}`,
      hostKey,
      scope,
      privateKey: generateKeyPairSync("ed25519").privateKey,
      serverTime: new Date().toISOString(),
      heartbeatInterval: 10_000,
      effectiveOperations,
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8_000)]),
      admitLocalSlot,
    });
    expect(replies).toMatchObject([{ correlationId }]);
    return replies[0].payload.result;
  } finally {
    setDefaultCACertificates(trust);
    endpoint.closeAllConnections();
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
  }
}

async function verifyPollFaultRecovery(
  root: string,
  hostKey: string,
  commandId: string,
  payload: unknown,
  held: { drop?: () => void },
): Promise<void> {
  const key = join(root, "loopback.key");
  const cert = join(root, "loopback.crt");
  await exec("openssl", [
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-keyout", key,
    "-out", cert, "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1",
  ]);
  const trust = getCACertificates("default");
  const identity = { key: await readFile(key), cert: await readFile(cert, "utf8") };
  const stop = new AbortController();
  const scope = { sessionId: randomUUID(), generation: "3" };
  const requests = [payload, { operation: "health", arguments: [] }, { operation: "getWorkspaceCommandReceipt", arguments: [commandId] }];
  const replies: ReturnType<typeof readWssReply>[] = [];
  let servedWhileHeld = false;
  const endpoint = createHttpsServer(identity, async (incoming, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of incoming) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString()) as { pollNonce: string; frames: unknown[] };
    // Do not send health until the SQLite write is durable. Only its reply can release the blocked IPC call.
    const ready = requests.length === 3 || (requests.length === 2 && held.drop) ||
      (requests.length === 1 && replies.length === 2);
    if (incoming.url === deliveryRequestPaths.receive && ready) {
      response.end(JSON.stringify({
        pollNonce: body.pollNonce,
        frames: [{ ...scope, kind: "command", correlationId: randomUUID(), payload: requests.shift() }],
      }));
      return;
    }
    if (incoming.url === deliveryRequestPaths.send && body.frames.length) {
      replies.push(readWssReply(body.frames[0]));
      if (replies.length === 1) {
        servedWhileHeld = Boolean(held.drop) && replies[0].payload.operation === "health";
        held.drop?.();
      }
      if (replies.length === 3) response.once("finish", () => stop.abort());
    }
    response.writeHead(204).end();
  });
  try {
    setDefaultCACertificates([...trust, identity.cert]);
    endpoint.listen(0, "127.0.0.1");
    await once(endpoint, "listening");
    const address = endpoint.address();
    if (!address || typeof address === "string") throw new Error("Expected test poll server");
    await runHttpsControlChannel({
      origin: `https://127.0.0.1:${address.port}`,
      hostKey, scope, privateKey: generateKeyPairSync("ed25519").privateKey,
      serverTime: new Date().toISOString(), heartbeatInterval: 10_000,
      effectiveOperations: ["health", "sendWorkspacePreparation", "getWorkspaceCommandReceipt", "delivery.command-outcome.v1"],
      signal: AbortSignal.any([stop.signal, AbortSignal.timeout(8_000)]),
      admitLocalSlot: async () => assertConnectorPreparationCapacity(join(root, "connector"), 1),
    });
    expect(servedWhileHeld).toBe(true);
    expect(replies).toHaveLength(3);
    expect(replies[0].payload).toMatchObject({ operation: "health", result: { status: 200 } });
    expect(replies[1].payload.result).toEqual({ status: 503,
      body: { commandId, correlationId: replies[1].correlationId, outcome: "unknown", reason: "effect_unconfirmed" } });
    expect(replies[2].payload.result).toMatchObject({ status: 200, body: { commandId } });
  } finally {
    setDefaultCACertificates(trust);
    endpoint.closeAllConnections();
    await new Promise<void>((resolve) => endpoint.close(() => resolve()));
  }
}

it("IT-RPW-10 IT-EDGE-RPW-07 IT-RPW-06 IT-EDGE-RPW-04 IT-RPW-03 IT-EDGE-RPW-02 IT-RPC-03 IT-EDGE-RPC-02 recovers a discarded WSS acceptance on reconnect and emits one completion", async () => {
  const root = await mkdtemp(join(tmpdir(), "eh-wss-"));
  type HeldReply = { drop?: () => void };
  const wssReply: HeldReply = {};
  const pollReply: HeldReply = {};
  let manager: WebSocket | undefined;
  let connector: WebSocket | undefined;
  let hostRef: Awaited<ReturnType<typeof bootHost>> | undefined;
  let serverRef: WebSocketServer | undefined;
  let ipcRef: ReturnType<typeof createServer> | undefined;
  try {
    const repository = join(root, "fixture-repository");
    await exec("git", ["init", "-b", "main", repository]);
    await writeFile(join(repository, "tracked.txt"), "original text\n", "utf8");
    await exec("git", ["add", "tracked.txt"], { cwd: repository });
    await exec(
      "git",
      [
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=fixture@example.test",
        "commit",
        "-m",
        "fixture",
      ],
      { cwd: repository },
    );
    const commit = (
      await exec("git", ["rev-parse", "HEAD"], { cwd: repository })
    ).stdout.trim();
    vi.stubEnv(
      "MAISTER_WORKSPACE_REPOSITORIES",
      JSON.stringify({ fixture: repository }),
    );
    const host = await bootHost({
      runtimeRoot: root,
      installedRelease: await fixtureSupervisorRelease(root),
      verifiedIsolation: () => hostRef ? fixtureIsolationCapability(hostRef.hostState) : null,
      fixtureArgs: [
        "--hang",
        "--hang-permission",
        "--lines",
        "1",
        "--steering",
        "--invocation-log",
        join(root, "steers.log"),
      ],
    });
    hostRef = host;
    const privateSocket = join(root, "workload.sock");
    const connectorState = join(root, "connector");
    await mkdir(connectorState, { mode: 0o700 });
    await saveConnectorState(connectorState, { version: 1, slots: 1, paused: false });
    let nextReply: HeldReply | undefined;
    const ipc = createServer((socket) => {
      socket.on("error", () => {});
      if (nextReply) {
        const held = nextReply;
        nextReply = undefined;
        const target = new URL(host.url);
        const upstream = createConnection({ host: target.hostname, port: Number(target.port) });
        upstream.on("error", () => {});
        socket.pipe(upstream);
        upstream.once("data", () => {
          upstream.destroy();
          held.drop = () => socket.destroy();
        });
        return;
      }
      host.app.server.emit("connection", socket);
    });
    ipcRef = ipc;
    const server = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    serverRef = server;
    const lease = {
      sessionId: randomUUID(),
      generation: "1",
      effectiveOperations: [
        "prepareMcp",
        "mcp.prepare.v1",
        "capabilities",
        "createSession",
        "startPrompt",
        "steer",
        "session.steer.v1",
        "deliverInput",
        "deleteSession",
        "listSessionsForRun",
        "retireCommand",
        "cancelPrompt",
        "getCommandReceipt",
        "sendWorkspacePreparation",
        "sendWorkspaceMaterialization",
        "sendWorkspaceWorkload",
        "workspace.workload.answer-files.v1",
        "cancelWorkspaceWorkload",
        "reserveRuntimeObject",
        "deleteRuntimeObject",
        "getWorkspaceCommandReceipt",
        "getWorkspaceStatus",
        "getWorkspacePublicationTarget",
        "getWorkspacePullRequest",
        "getWorkspaceDiff",
        "getWorkspaceLog",
        "streamRuntimeEvents",
        "acknowledgeRuntimeEvents",
      ],
    };
    vi.stubEnv("MAISTER_WORKLOAD_SOCKET", privateSocket);
    ipc.listen(privateSocket);
    await once(ipc, "listening");
    if (!server.address()) await once(server, "listening");
    const endpoint = server.address();
    if (!endpoint || typeof endpoint === "string")
      throw new Error("Expected loopback WebSocket server");
    const url = `ws://127.0.0.1:${endpoint.port}`;
    async function connect(currentLease: typeof lease) {
      const peer = once(server, "connection");
      connector = new WebSocket(url);
      bindWorkloadControl(
        connector,
        Promise.resolve(currentLease),
        host.hostState.hostKey,
        undefined,
        () => assertConnectorPreparationCapacity(connectorState, 1),
      );
      [manager] = (await peer) as [WebSocket];
      return manager;
    }
    function exchange(
      socket: WebSocket,
      currentLease: typeof lease,
      payload: unknown,
    ) {
      const pending = once(socket, "message", {
        signal: AbortSignal.timeout(3_000),
      });
      socket.send(
        JSON.stringify({
          kind: "command",
          sessionId: currentLease.sessionId,
          generation: currentLease.generation,
          correlationId: randomUUID(),
          payload,
        }),
      );
      return pending;
    }
    let original = await connect(lease);
    const capabilityRead = { operation: "capabilities", arguments: [] };
    const [legacy] = await exchange(original, lease, capabilityRead);

    expect(readWssReply(decodeControlJson(legacy)).payload.result.body).not.toHaveProperty("hostKey");

    const preparedRunId = randomUUID();
    const prepareId = randomUUID();
    const prepare = {
      operation: "sendWorkspacePreparation",
      arguments: [
        {
          workspaceProtocol: 1,
          command: {
            id: prepareId,
            kind: "workspace.prepare",
            issuedAt: new Date().toISOString(),
          },
          owner: {
            kind: "assignment",
            hostKey: host.hostState.hostKey,
            runId: preparedRunId,
            assignmentId: randomUUID(),
            assignmentEpoch: 1,
          },
          payload: {
            mode: "ownWorktree",
            repositoryId: "fixture",
            commit,
            inputDigest: "e".repeat(64),
          },
        },
      ],
    };
    await saveConnectorState(connectorState, { version: 1, slots: 1, paused: true });
    const closed = once(original, "close", { signal: AbortSignal.timeout(3_000) });
    original.send(JSON.stringify({
      kind: "command", sessionId: lease.sessionId, generation: lease.generation,
      correlationId: randomUUID(), payload: prepare,
    }));
    await closed;
    expect(host.hostState.getReceipt(prepareId)).toBeNull();
    await saveConnectorState(connectorState, { version: 1, slots: 1, paused: false });
    const qualified = {
      ...lease,
      effectiveOperations: [...lease.effectiveOperations, "health", "delivery.command-outcome.v1", "capabilities.profile.v2", EXECUTION_ISOLATION],
    };
    original = await connect(qualified);
    const [extended] = await exchange(original, lease, capabilityRead);

    expect(readWssReply(decodeControlJson(extended)).payload.result.body).toMatchObject({
      hostKey: host.hostState.hostKey,
      bootId: host.hostState.bootId,
      workspaceFileRefV1: true,
      multiWindowUploadV2: true,
      isolation: fixtureIsolationCapability(host.hostState),
    });

    const fault = async () => {
      const [reply] = await Promise.race([
        exchange(original, qualified, prepare),
        once(original, "close").then(([code]) => { throw new Error(`Single command fault closed WSS ${code}`); }),
      ]);
      return readWssReply(decodeControlJson(reply));
    };
    await saveConnectorState(connectorState, { version: 1, slots: 1, paused: true });
    const declined = await fault();
    expect(declined.payload.result).toEqual({
      status: 503, body: { commandId: prepareId, correlationId: declined.correlationId,
        outcome: "not_sent", reason: "workload_admission_refused" },
    });
    expect(host.hostState.getReceipt(prepareId)).toBeNull();
    await saveConnectorState(connectorState, { version: 1, slots: 1, paused: false });
    nextReply = wssReply;
    const correlationId = randomUUID();
    original.send(JSON.stringify({
      kind: "command", sessionId: qualified.sessionId, generation: qualified.generation,
      correlationId, payload: prepare,
    }));
    await waitFor(() => Boolean(wssReply.drop));
    expect(host.hostState.getReceipt(prepareId)?.commandId).toBe(prepareId);
    const [health] = await exchange(original, qualified, { operation: "health", arguments: [] });
    expect(readWssReply(decodeControlJson(health)).payload).toMatchObject({ operation: "health", result: { status: 200 } });
    const pending = once(original, "message", { signal: AbortSignal.timeout(3_000) });
    wssReply.drop?.();
    const [frame] = await pending;
    const lost = readWssReply(decodeControlJson(frame));
    expect(lost.correlationId).toBe(correlationId);
    expect(lost.payload.result).toEqual({
      status: 503,
      body: { commandId: prepareId, correlationId: lost.correlationId, outcome: "unknown", reason: "effect_unconfirmed" },
    });
    expect(host.hostState.getReceipt(prepareId)?.commandId).toBe(prepareId);
    const [lookup] = await exchange(original, qualified, {
      operation: "getWorkspaceCommandReceipt", arguments: [prepareId],
    });
    expect(readWssReply(decodeControlJson(lookup)).payload.result).toMatchObject({
      status: 200, body: { commandId: prepareId },
    });
    nextReply = pollReply;
    await verifyPollFaultRecovery(root, host.hostState.hostKey, prepareId, prepare, pollReply);
    const [prepareFrame] = await exchange(original, lease, prepare);
    expect(
      readWssReply(decodeControlJson(prepareFrame)).payload.result,
    ).toEqual({
      status: 202,
      body: { commandId: prepareId, state: "accepted" },
    });

    const runId = randomUUID();
    const archiveRoot = await mkdtemp(join(root, "archive-"));
    const { distribution, bytes: archiveBytes } =
      await reviewedArchive(archiveRoot);
    const cacheRoot = join(archiveRoot, "cache");
    const seed = {
      cacheRoot,
      allowedDigests: [distribution.artifactDigest],
      fetchArchive: async () => Uint8Array.from(archiveBytes),
      assertCurrent: () => {},
    };
    const installed = await prepareMcpDistribution(distribution, seed);
    const other = await prepareMcpDistribution(distribution, {
      ...seed,
      cacheRoot: join(archiveRoot, "other-host"),
    });
    expect(other.entry).not.toBe(installed.entry);
    expect(other.cacheHit).toBe(false);
    vi.stubEnv("MAISTER_MCP_CACHE_DIR", cacheRoot);
    vi.stubEnv("MAISTER_MCP_ALLOWED_DIGESTS", distribution.artifactDigest);
    const prepareServer = envelope(
      "mcp.prepare",
      { runId, hostKey: host.hostState.hostKey },
      { ...distribution, refId: "test-mcp" },
    );
    const initialize = async (input: typeof prepareServer) => {
      const [message] = await exchange(original, lease, {
        operation: "prepareMcp",
        arguments: [input],
      });
      return readWssReply(decodeControlJson(message)).payload.result;
    };
    const poll = (payload: unknown) =>
      pollWorkloadOnce(
        root,
        host.hostState.hostKey,
        qualified.effectiveOperations,
        payload,
        () => assertConnectorPreparationCapacity(connectorState, 1),
      );
    expect((await poll(capabilityRead)).body).toMatchObject({ isolation: fixtureIsolationCapability(host.hostState) });
    const prior = await pollWorkloadOnce(root, host.hostState.hostKey,
      qualified.effectiveOperations.filter(method => method !== EXECUTION_ISOLATION), capabilityRead);
    expect(prior.body).not.toHaveProperty("isolation");
    const pollMcp = () =>
      poll({
        operation: "prepareMcp",
        arguments: [
          {
            ...prepareServer,
            command: { ...prepareServer.command, id: randomUUID() },
          },
        ],
      });
    const receipt = await initialize(prepareServer);
    expect(receipt).toMatchObject({
      status: 200,
      body: {
        commandId: prepareServer.command.id,
        hostId: host.hostState.hostKey,
        assignmentEpoch: 1,
        cacheHit: true,
        artifactDigest: distribution.artifactDigest,
      },
    });
    expect(await initialize(prepareServer)).toEqual(receipt);
    expect(await pollMcp()).toMatchObject({
      status: 200,
      body: { cacheHit: true, artifactDigest: distribution.artifactDigest },
    });
    expect(
      await initialize({
        ...prepareServer,
        payload: { ...prepareServer.payload, artifactDigest: "0".repeat(64) },
      }),
    ).toMatchObject({
      status: 409,
      body: {
        code: "PRECONDITION",
        details: { reason: "command_invariant_conflict" },
      },
    });
    vi.stubEnv("MAISTER_MCP_ALLOWED_DIGESTS", "");
    expect(await pollMcp()).toMatchObject({
      status: 409,
      body: { code: "PRECONDITION", details: { reason: "mcp_distribution_untrusted" } },
    });
    expect(
      await initialize({
        ...prepareServer,
        command: { ...prepareServer.command, id: randomUUID() },
      }),
    ).toMatchObject({
      status: 409,
      body: { code: "PRECONDITION", details: { reason: "mcp_distribution_untrusted" } },
    });
    const [revoked] = await exchange(original, lease, {
      operation: "createSession",
      arguments: [
        await createEnvelope(
          host,
          { runId },
          {
            mcpServers: [
              { name: "test-mcp", transport: "stdio", distribution },
            ],
          },
        ),
      ],
    });
    expect(readWssReply(decodeControlJson(revoked)).payload.result).toMatchObject({
      status: 409,
      body: { code: "PRECONDITION", details: { reason: "mcp_distribution_untrusted" } },
    });
    const create = {
      operation: "createSession",
      arguments: [await createEnvelope(host, { runId })],
    };
    const [createdFrame] = await exchange(original, lease, create);
    const created = readWssReply(decodeControlJson(createdFrame)).payload
      .result;
    expect(created.status).toBe(201);
    const body = created.body;
    if (
      !body ||
      typeof body !== "object" ||
      !("sessionId" in body) ||
      typeof body.sessionId !== "string"
    )
      throw new Error("Expected a newly created ACP session");
    const sessionId = body.sessionId;
    const prompt = envelope(
      "session.prompt",
      { runId, hostKey: host.hostState.hostKey },
      { stepId: "wss-prompt", prompt: "start one ACP turn" },
    );
    const start = {
      operation: "startPrompt",
      arguments: [sessionId, prompt],
    };
    const accepted = {
      status: 202,
      body: { state: "accepted", commandId: prompt.command.id },
    };
    await exchange(original, lease, start);
    const disconnected = once(original, "close");
    original.terminate();
    await disconnected;

    const nextLease = { ...lease, sessionId: randomUUID(), generation: "2" };
    const recovered = await connect(nextLease);
    const invoke = async (payload: unknown) => {
      const [message] = await exchange(recovered, nextLease, payload);
      return readWssReply(decodeControlJson(message)).payload.result;
    };
    const readPrepared = () =>
      invoke({
        operation: "getWorkspaceCommandReceipt",
        arguments: [prepareId],
      });
    await vi.waitFor(async () => {
      expect(await readPrepared()).toMatchObject({
        status: 200,
        body: {
          commandId: prepareId,
          phase: "completed",
          result: {
            workspace: { mode: "ownWorktree", observedCommit: commit },
          },
        },
      });
    });
    const prepared = (await readPrepared()).body as {
      result: { workspace: { handle: string; generation: number } };
    };
    const { handle, generation } = prepared.result.workspace;
    const branch = {
      generation,
      remoteId: "fixture",
      targetRef: "refs/heads/main",
    };
    for (const read of [invoke, poll]) {
      const observed = await read({
        operation: "getWorkspacePublicationTarget",
        arguments: [handle, branch],
      });
      expect(observed).toMatchObject({
        status: 200,
        body: {
          ...branch,
          workspaceHead: commit,
          priorTarget: commit,
          reviewDigest: expect.stringMatching(/^[a-f0-9]{64}$/),
          observationRevision: expect.stringMatching(/^[a-f0-9]{64}$/),
        },
      });
      const foreign = {
        generation,
        remoteId: "fixture",
        number: 35,
        baseRef: branch.targetRef,
        url: "https://github.com/other/repo/pull/35",
      };
      expect(
        await read({
          operation: "getWorkspacePullRequest",
          arguments: [handle, foreign],
        }),
      ).toMatchObject({
        status: 409,
        body: { details: { reason: "source_ref_unapproved" } },
      });
    }
    const [preparation] = prepare.arguments;
    async function sealInput(
      content: string,
      kind: "capability_profile" | "capability_instructions" | "attachment",
      logicalName: string,
    ) {
      const objectId = randomUUID();
      const sha256 = createHash("sha256").update(content).digest("hex");
      const reserve = envelope("runtime_object.reserve", preparation.owner, {
        objectId,
        sha256,
        kind,
        logicalName,
        mimeType: "application/json",
        sizeBytes: Buffer.byteLength(content),
        generation: 1,
        retentionClass: "run",
      });
      const reserveInput = {
        operation: "reserveRuntimeObject",
        arguments: [reserve],
      };
      const reserved = await invoke(reserveInput);
      expect(reserved).toMatchObject({
        status: 201,
        body: { objectId, state: "pending" },
      });
      const upload = await fetch(
        `${host.url}/runtime-objects/${objectId}/content`,
        {
          method: "PUT",
          headers: {
            "content-type": "application/octet-stream",
            "content-digest": objectDigest(sha256),
            "x-maister-command-id": randomUUID(),
            "x-maister-command-issued-at": new Date().toISOString(),
            "x-maister-assignment-id": preparation.owner.assignmentId,
            "x-maister-assignment-epoch": "1",
            "x-maister-object-generation": "1",
            "x-maister-sha256": sha256,
          },
          body: content,
        },
      );
      expect(upload.status).toBe(200);
      await upload.body?.cancel();
      return { object: { objectId, sha256 }, reserveInput, reserved };
    }
    const declaration = await sealInput(
      JSON.stringify([
        {
          id: "read-answer",
          workload: "check",
          command: 'test "$(cat "$MAISTER_ANSWER_LAYOUT")" = "sealed correction" && ! (printf bad > "$MAISTER_ANSWER_LAYOUT")',
          answerAliases: ["LAYOUT"],
          timeoutMs: 10_000,
        },
        {
          id: "bounded-workload",
          workload: "check",
          command: "sleep 15",
          timeoutMs: 20_000,
        },
      ]),
      "capability_instructions",
      WORKSPACE_WORKLOAD_FILE,
    );
    const {
      object: { objectId, sha256 },
      reserveInput,
      reserved,
    } = await sealInput(
      JSON.stringify({
        version: 1,
        workspaceInputDigest: preparation.payload.inputDigest,
        files: [{ path: WORKSPACE_WORKLOAD_FILE, ...declaration.object }],
      }),
      "capability_profile",
      "workspace-inputs.json",
    );
    expect(await invoke(reserveInput)).toEqual(reserved);
    const materializationId = randomUUID();
    const materialization = {
      operation: "sendWorkspaceMaterialization",
      arguments: [
        handle,
        {
          workspaceProtocol: 1,
          command: {
            id: materializationId,
            kind: "workspace.materialize",
            issuedAt: new Date().toISOString(),
          },
          owner: preparation.owner,
          payload: {
            generation,
            manifestDigest: sha256,
            objects: [{ objectId, sha256 }, declaration.object],
          },
        },
      ],
    };
    expect(await invoke(materialization)).toEqual({
      status: 202,
      body: { commandId: materializationId, state: "accepted" },
    });
    await vi.waitFor(async () => {
      expect(
        await invoke({
          operation: "getWorkspaceCommandReceipt",
          arguments: [materializationId],
        }),
      ).toMatchObject({
        status: 200,
        body: {
          phase: "completed",
          result: { generation, manifestDigest: sha256 },
        },
      });
    });
    const attachment = await sealInput(
      "sealed correction",
      "attachment",
      STRUCTURED_ASK_UPLOAD_OBJECT_NAME,
    );
    for (const submit of [invoke, poll])
      for (const alias of ["OTHER", "LAYOUT"]) {
        const id = randomUUID();
        const request = {
          operation: "sendWorkspaceWorkload",
          arguments: [
            handle,
            {
              workspaceProtocol: 1,
              command: {
                id,
                kind: "workspace.run",
                issuedAt: new Date().toISOString(),
              },
              owner: preparation.owner,
              payload: {
                generation,
                workload: "check",
                declarationId: "read-answer",
                inputGeneration: 1,
                inputDigest: sha256,
                answerFiles: [{ ...attachment.object, alias }],
              },
            },
          ],
        };
        expect(await submit(request)).toMatchObject({
          status: 202,
          body: { commandId: id },
        });
        await vi.waitFor(
          async () => {
            const receipt = await invoke({
              operation: "getWorkspaceCommandReceipt",
              arguments: [id],
            });
            expect(receipt.body).toMatchObject(
              alias === "LAYOUT"
                ? {
                    phase: "completed",
                    result: { exitCode: 0, quiescence: "proved" },
                  }
                : {
                    phase: "rejected",
                    refusal: { details: { reason: "tool_not_declared" } },
                  },
            );
          },
          { timeout: 10_000 },
        );
      }
    const workloadId = randomUUID();
    const workload = {
      operation: "sendWorkspaceWorkload",
      arguments: [
        handle,
        {
          workspaceProtocol: 1,
          command: {
            id: workloadId,
            kind: "workspace.run",
            issuedAt: new Date().toISOString(),
          },
          owner: preparation.owner,
          payload: {
            generation,
            workload: "check",
            declarationId: "bounded-workload",
            inputGeneration: 1,
            inputDigest: sha256,
          },
        },
      ],
    };
    expect(await invoke(workload)).toMatchObject({
      status: 202,
      body: { commandId: workloadId },
    });
    await vi.waitFor(() =>
      expect(host.hostState.getReceipt(workloadId)?.body).toMatchObject({
        workspaceProcess: { group: expect.any(Number) },
      }),
    );
    const workloadCancelId = randomUUID();
    expect(
      await invoke({
        operation: "cancelWorkspaceWorkload",
        arguments: [
          handle,
          workloadId,
          {
            workspaceProtocol: 1,
            command: {
              id: workloadCancelId,
              kind: "workspace.cancel",
              issuedAt: new Date().toISOString(),
            },
            owner: preparation.owner,
            payload: { generation },
          },
        ],
      }),
    ).toMatchObject({ status: 202, body: { commandId: workloadCancelId } });
    await vi.waitFor(async () => {
      const result = await invoke({
        operation: "getWorkspaceCommandReceipt",
        arguments: [workloadCancelId],
      });
      expect(result).toMatchObject({
        status: 200,
        body: {
          phase: "completed",
          result: { targetCommandId: workloadId, quiescence: "proved" },
        },
      });
    });
    expect(
      await invoke({
        operation: "getWorkspaceStatus",
        arguments: [handle, generation],
      }),
    ).toMatchObject({
      status: 200,
      body: { workspace: { handle, generation } },
    });
    const worktree = host.hostState.getWorkspace(handle);
    if (!worktree) throw new Error("Expected the prepared Git worktree");
    await writeFile(
      join(worktree.realPath, "tracked.txt"),
      "changed text\n",
      "utf8",
    );
    const diff = await invoke({
      operation: "getWorkspaceDiff",
      arguments: [handle, { generation, base: commit }],
    });
    expect(diff).toMatchObject({
      status: 200,
      body: {
        generation,
        object: {
          objectId: expect.any(String),
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      },
    });
    const diffObject = (diff.body as { object: { objectId: string } }).object;
    const bytes = await fetch(
      `${host.url}/runtime-objects/${diffObject.objectId}/content`,
    );
    expect(bytes.status).toBe(200);
    expect(await bytes.text()).toContain("+changed text");
    const log = await invoke({
      operation: "getWorkspaceLog",
      arguments: [handle, { generation, limit: 1 }],
    });
    expect(log).toMatchObject({
      status: 200,
      body: {
        generation,
        object: {
          objectId: expect.any(String),
          sha256: expect.stringMatching(/^[a-f0-9]{64}$/u),
        },
      },
    });
    const logObject = (log.body as { object: { objectId: string } }).object;
    const history = await fetch(
      `${host.url}/runtime-objects/${logObject.objectId}/content`,
    );
    expect(await history.json()).toMatchObject({
      head: commit,
      commits: [{ commit, subject: "fixture" }],
      nextCursor: null,
    });
    const cleanup = envelope("runtime_object.delete", preparation.owner, {
      generation: 1,
    });
    const deleteObject = {
      operation: "deleteRuntimeObject",
      arguments: [objectId, cleanup],
    };
    expect(await invoke(deleteObject)).toEqual({ status: 204, body: null });
    expect(await invoke(deleteObject)).toEqual({ status: 204, body: null });
    expect(host.hostState.getRuntimeObject(objectId)).toMatchObject({
      state: "deleted",
    });
    expect(await invoke(create)).toMatchObject({
      status: 201,
      body: { sessionId },
    });
    expect(
      await invoke({
        operation: "getCommandReceipt",
        arguments: [prompt.command.id],
      }),
    ).toMatchObject({
      status: 200,
      body: {
        phase: expect.stringMatching(/^(accepted|completed)$/u),
        commandId: prompt.command.id,
        runId,
      },
    });
    expect(await invoke(start)).toMatchObject(accepted);
    const pendingPermission = () =>
      host.registry
        .snapshotEvents(sessionId)
        .find((event) => event.type === "session.permission_request");
    await waitFor(() => Boolean(pendingPermission()));
    const permission = pendingPermission();
    const option = permission?.options[0];
    if (!permission || !option)
      throw new Error("Expected selectable permission from the ACP child");
    const answer = envelope(
      "session.input",
      { runId, hostKey: host.hostState.hostKey },
      {
        kind: "permission",
        action: "select",
        requestId: permission.requestId,
        optionId: option.optionId,
      },
    );
    const deliverInput = {
      operation: "deliverInput",
      arguments: [sessionId, answer],
    };
    expect(await invoke(deliverInput)).toMatchObject({
      status: 200,
      body: { ok: true, replayed: false },
    });
    expect(await invoke(deliverInput)).toMatchObject({
      status: 200,
      body: { ok: true, replayed: true },
    });
    // Each lost acknowledgment must replay from the other transport without
    // injecting into a later turn, even on a single-slot supervisor.
    for (const [send, replay] of [
      [invoke, poll],
      [poll, invoke],
    ] as const) {
      const request = envelope("session.steer", prompt.fence, {
        parentCommandId: prompt.command.id,
        contentBlocks: [
          { type: "text", text: "Check the scope." },
          { type: "text", text: "Keep the current branch." },
        ],
      });
      const steer = { operation: "steer", arguments: [sessionId, request] };
      expect(await send(steer)).toMatchObject({
        status: 200,
        body: {
          outcome: "injected",
          parentCommandId: prompt.command.id,
          replayed: false,
        },
      });
      expect(await replay(steer)).toMatchObject({
        status: 200,
        body: {
          outcome: "injected",
          parentCommandId: prompt.command.id,
          replayed: true,
        },
      });
    }
    const wrong = envelope("session.steer", prompt.fence, {
      parentCommandId: randomUUID(),
      contentBlocks: [{ type: "text", text: "Refuse this stale steer." }],
    });
    expect(
      await invoke({ operation: "steer", arguments: [sessionId, wrong] }),
    ).toMatchObject({
      status: 409,
      body: { details: { reason: "steer_no_active_turn" } },
    });
    expect(
      (await readFile(join(root, "steers.log"), "utf8"))
        .split("\n")
        .filter((line) => line.includes("_session/steering/received")),
    ).toHaveLength(2);
    const streamId = host.hostState.getRuntimeEventStreamId();
    const firstPage = await invoke({
      operation: "streamRuntimeEvents",
      arguments: [{ streamId, afterSequence: null }],
    });
    expect(firstPage).toMatchObject({
      status: 200,
      body: {
        streamId,
        events: expect.arrayContaining([
          expect.objectContaining({ streamId, runId }),
        ]),
      },
    });
    const throughSequence = host.hostState.runtimeEventsAfter(streamId, null)[0]
      ?.sequence;
    if (throughSequence === undefined)
      throw new Error("Expected durable runtime events");
    const acknowledge = {
      operation: "acknowledgeRuntimeEvents",
      arguments: [{ streamId, throughSequence }],
    };
    const confirmation = {
      status: 200,
      body: { streamId, acknowledgedThrough: throughSequence },
    };
    expect(await invoke(acknowledge)).toEqual(confirmation);
    expect(await invoke(acknowledge)).toEqual(confirmation);
    expect(
      await invoke({
        operation: "acknowledgeRuntimeEvents",
        arguments: [{ streamId, throughSequence: "9223372036854775807" }],
      }),
    ).toMatchObject({ body: { details: { reason: "ack_beyond_emitted" } } });
    const command = envelope("session.cancel", {
      runId,
      hostKey: host.hostState.hostKey,
    });
    const input = {
      operation: "cancelPrompt",
      arguments: [sessionId, command],
    };
    expect(await invoke(input)).toMatchObject({
      status: 200,
      body: { cancelled: true, sessionId },
    });
    expect(await invoke(input)).toMatchObject({
      status: 200,
      body: { cancelled: true, sessionId },
    });
    expect(
      await invoke({
        operation: "getCommandReceipt",
        arguments: [command.command.id],
      }),
    ).toMatchObject({
      status: 200,
      body: { phase: "completed", commandId: command.command.id, runId },
    });
    expect(
      host.registry
        .snapshotEvents(sessionId)
        .filter(
          (event) =>
            event.type === "session.command" &&
            event.commandId === command.command.id &&
            event.phase === "completed",
        ),
    ).toHaveLength(1);
    const remove = envelope("session.delete", {
      runId,
      hostKey: host.hostState.hostKey,
    });
    const deletion = {
      operation: "deleteSession",
      arguments: [sessionId, remove],
    };
    expect(await invoke(deletion)).toEqual({ status: 204, body: null });
    expect(await invoke(deletion)).toEqual({ status: 204, body: null });
    expect(
      await invoke({
        operation: "getCommandReceipt",
        arguments: [remove.command.id],
      }),
    ).toMatchObject({
      status: 200,
      body: { phase: "completed", commandId: remove.command.id, runId },
    });
    expect(
      await invoke({
        operation: "listSessionsForRun",
        arguments: [runId],
      }),
    ).toMatchObject({
      status: 200,
      body: { version: "1", records: [{ runId, sessionId, status: "exited" }] },
    });
    const terminal = host.hostState.getReceipt(remove.command.id);
    if (!terminal) throw new Error("The completed teardown has no receipt");
    const proof = {
      expectedRequestSha256: terminal.requestDigest,
      expectedPhase: "completed",
      assignmentEpoch: 1,
    };
    expect(
      await invoke({
        operation: "retireCommand",
        arguments: [remove.command.id, { ...proof, assignmentEpoch: 2 }],
      }),
    ).toMatchObject({ status: 409 });
    const retirement = {
      operation: "retireCommand",
      arguments: [remove.command.id, proof],
    };
    expect(await invoke(retirement)).toMatchObject({
      status: 200,
      body: {
        commandId: remove.command.id,
        phase: "completed",
        compacted: true,
      },
    });
    expect(await invoke(retirement)).toMatchObject({
      status: 200,
      body: {
        commandId: remove.command.id,
        phase: "completed",
        compacted: false,
      },
    });
    expect(host.hostState.getReceipt(remove.command.id)?.body).toEqual({
      retired: true,
    });
    expect(
      host.registry
        .snapshotEvents(sessionId)
        .filter(
          (event) =>
            event.type === "session.command" &&
            event.commandId === prompt.command.id &&
            event.phase === "accepted",
        ),
    ).toHaveLength(1);
  } finally {
    vi.unstubAllEnvs();
    wssReply.drop?.();
    pollReply.drop?.();
    manager?.terminate();
    connector?.terminate();
    if (serverRef) await new Promise<void>((resolve) => serverRef!.close(() => resolve()));
    if (ipcRef) await new Promise<void>((resolve) => ipcRef!.close(() => resolve()));
    await hostRef?.stop();
    await cleanupRuntimeRoot(root);
  }
}, 20_000);

it("IT-RPW-08 IT-EDGE-RPW-05 IT-RPW-06 IT-RPW-07 IT-EDGE-RPW-04 reconciles one enrolled Git push and replays the legacy retained receipt over WSS and HTTPS", async () => {
  const root = await mkdtemp(join(tmpdir(), "eh-publish-"));
  let sourceRef: Awaited<ReturnType<typeof tlsGitSource>> | undefined;
  let hostRef: Awaited<ReturnType<typeof bootHost>> | undefined;
  let ipcRef: ReturnType<typeof createServer> | undefined;
  let channelRef: WebSocketServer | undefined;
  let socket: WebSocket | undefined;
  let peer: WebSocket | undefined;
  try {
    const repo = join(root, "seed");
    const key = join(root, "loopback.key");
    const cert = join(root, "loopback.crt");
    await exec("git", ["init", "-q", "-b", "main", repo]);
    await exec("git", [
      "-C",
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=fixture@example.test",
      "commit",
      "--allow-empty",
      "-qm",
      "base",
    ]);
    await exec("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-keyout",
      key,
      "-out",
      cert,
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
    ]);
    const writes = { receivePacks: 0 };
    const source = await tlsGitSource(
      root,
      repo,
      root,
      cert,
      key,
      writes,
    );
    sourceRef = source;
    vi.stubEnv("HOME", root);
    const host = await bootHost({ runtimeRoot: root, enrolledWorkload: true });
    hostRef = host;
    const hostKey = host.hostState.hostKey;
    const ipc = createServer((sock) =>
      host.app.server.emit("connection", sock),
    );
    ipcRef = ipc;
    const channel = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    channelRef = channel;
    const path = join(root, "workload.sock");
    ipc.listen(path);
    await once(ipc, "listening");
    vi.stubEnv("MAISTER_WORKLOAD_SOCKET", path);
    const address = channel.address();
    if (!address || typeof address === "string")
      throw new Error("Expected a loopback channel");
    const effectiveOperations = [
      "sendWorkspaceGitCommand",
      "workspace.git.v1",
      "workspace.git.recovery.v1",
      "getWorkspaceChangeSummary",
      "observeProjectChecks",
      "sendRetainedWorkspaceCommand",
      "workspace.retained.v1",
      "getWorkspacePublicationTarget",
      "applyProjectBinding",
      "sendWorkspacePreparation",
      "getWorkspaceCommandReceipt",
      "workspacePublication",
      "workspace.publication.v1",
      "observeWaitWorkspaceHead",
      "workspace.wait-head.v1",
      "getCommandReceipt",
    ];
    const lease = {
      sessionId: randomUUID(),
      generation: "1",
      effectiveOperations,
    };
    const manager = once(channel, "connection");
    socket = new WebSocket("ws://127.0.0.1:" + address.port);
    bindWorkloadControl(socket, Promise.resolve(lease), hostKey);
    [peer] = (await manager) as [WebSocket];
    const wss = async (payload: unknown) => {
      if (!peer) throw new Error("Missing connector");
      const reply = once(peer, "message", {
        signal: AbortSignal.timeout(5_000),
      });
      peer.send(
        JSON.stringify({
          kind: "command",
          sessionId: lease.sessionId,
          generation: "1",
          correlationId: randomUUID(),
          payload,
        }),
      );
      const [message] = await reply;
      return readWssReply(decodeControlJson(message)).payload.result;
    };
    const poll = (payload: unknown) =>
      pollWorkloadOnce(root, hostKey, effectiveOperations, payload);
    const scope = {
      projectId: "project",
      repositoryId: "project",
      revision: "1",
      digest: "a".repeat(64),
    };
    const binding = {
      kind: "install",
      ...scope,
      sourceRevision: "0",
      locator: source.locator,
      ref: "refs/heads/main",
    };
    expect(
      await wss({ operation: "applyProjectBinding", arguments: [binding] }),
    ).toMatchObject({ status: 200 });
    const owner = {
      kind: "assignment",
      hostKey,
      runId: randomUUID(),
      assignmentId: randomUUID(),
      assignmentEpoch: 1,
    };
    const command = {
      id: randomUUID(),
      kind: "workspace.prepare",
      issuedAt: new Date().toISOString(),
    };
    expect(
      await wss({
        operation: "sendWorkspacePreparation",
        arguments: [
          {
            workspaceProtocol: 1,
            command,
            owner,
            payload: {
              mode: "ownWorktree",
              repositoryId: "project",
              commit: source.head,
              inputDigest: "e".repeat(64),
            },
          },
        ],
      }),
    ).toMatchObject({ status: 202 });
    const read = () =>
      wss({ operation: "getWorkspaceCommandReceipt", arguments: [command.id] });
    await vi.waitFor(
      async () =>
        expect(await read()).toMatchObject({ body: { phase: "completed" } }),
      { timeout: 5000 },
    );
    const { handle, generation } = (
      (await read()).body as {
        result: { workspace: { handle: string; generation: number } };
      }
    ).result.workspace;
    const target = { remote: "origin", headRef: "refs/heads/reviewed" };
    const inspect = {
      operation: "workspacePublication",
      arguments: [
        handle,
        envelope("workspace.publication", owner, {
          action: "inspect",
          ...target,
        }),
      ],
    };
    const repoIdentity = source.locator.slice("https://".length, -4);
    expect(await wss(inspect)).toMatchObject({
      status: 200,
      body: { headSha: source.head, remoteHeadSha: null, repoIdentity },
    });
    const push = envelope("workspace.publication", owner, {
      action: "push",
      ...target,
      expectedRemoteHead: null,
      expectedHead: source.head,
      repoIdentity,
    });
    const effect = {
      operation: "workspacePublication",
      arguments: [handle, push],
    };
    expect(await wss(effect)).toMatchObject({
      status: 200,
      body: { remoteHeadSha: source.head },
    });
    expect(
      await poll({
        operation: "getCommandReceipt",
        arguments: [push.command.id],
      }),
    ).toMatchObject({
      status: 200,
      body: { phase: "completed", commandId: push.command.id },
    });
    expect(await poll(effect)).toMatchObject({
      status: 200,
      body: { remoteHeadSha: source.head },
    });
    expect(
      await wss({
        ...effect,
        arguments: [
          handle,
          envelope("workspace.publication", owner, push.payload),
        ],
      }),
    ).toMatchObject({ status: 200, body: { remoteHeadSha: source.head } });
    expect(writes.receivePacks).toBe(1);
    let created = 0;
    const write = new AbortController();
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    let intercepted = false;
    const budget = vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      if (!intercepted && ms === WORKSPACE_PR_WRITE_TIMEOUT_MS) {
        intercepted = true;
        return write.signal;
      }
      return timeout(ms);
    });
    const pr = {
      url: "https://" + repoIdentity + "/pull/19",
      number: 19,
      reused: true,
    };
    const adapter = vi.spyOn(prAdapters, "selectPrAdapter").mockReturnValue({
      preflight: async () => undefined,
      createOrUpdatePr: async (input) => {
        expect(input).toMatchObject({
          expectedHead: source.head,
          sourceBranch: "reviewed",
          targetBranch: "main",
          draft: true,
        });
        if (created) {
          expect(input.signal?.aborted).toBe(false);
          return pr;
        }
        if (!input.beforeWrite) throw new Error("Expected publication fence");
        await input.beforeWrite();
        created++;
        if (!input.signal) throw new Error("Expected a bounded PR write");
        expect(input.signal).toBe(write.signal);
        const expired = once(input.signal, "abort");
        write.abort(
          new DOMException("lost provider create response", "TimeoutError"),
        );
        await expired;
        input.signal.throwIfAborted();
        throw new Error("Expected write timeout");
      },
    });
    try {
      const open = envelope("workspace.publication", owner, {
        action: "open_pr",
        ...target,
        repoIdentity,
        expectedHead: source.head,
        baseRef: "refs/heads/main",
        title: "Review",
        body: "Ready",
        draft: true,
      });
      const operation = {
        operation: "workspacePublication",
        arguments: [handle, open],
      };
      const reply = await wss(operation);
      expect(write.signal.aborted).toBe(true);
      expect(reply).toMatchObject({ status: 200, body: { pullRequest: pr } });
      expect(await poll(operation)).toEqual(reply);
      expect(
        await poll({
          operation: "getCommandReceipt",
          arguments: [open.command.id],
        }),
      ).toMatchObject({ body: { phase: "completed" } });
      expect(created).toBe(1);
      expect(adapter).toHaveBeenCalledOnce();
    } finally {
      budget.mockRestore();
      adapter.mockRestore();
    }
    const wait = { waitId: "c".repeat(64), workspaceGeneration: generation };
    const observe = (payload: Record<string, unknown>) => ({
      operation: "observeWaitWorkspaceHead",
      arguments: [handle, envelope("workspace.observe_head", owner, payload)],
    });
    expect(await poll(observe({ ...wait, register: true }))).toMatchObject({
      status: 200,
      body: { headSha: source.head },
    });
    expect(await wss(observe(wait))).toMatchObject({
      status: 200,
      body: { headSha: source.head },
    });
    expect(
      await poll(observe({ ...wait, workspaceGeneration: generation + 1 })),
    ).toMatchObject({
      status: 409,
      body: { code: "FENCED", details: { reason: "assignment_fenced" } },
    });
    const checksBinding = {
      ...binding,
      projectId: "checks",
      repositoryId: "checks",
      locator: "https://github.com/org/repo.git",
    };
    expect(
      await wss({
        operation: "applyProjectBinding",
        arguments: [checksBinding],
      }),
    ).toMatchObject({ status: 200 });
    const nativeFetch = globalThis.fetch;
    const token = randomUUID();
    vi.stubEnv("GH_TOKEN", token);
    let revision = source.head;
    let startedAt = "2026-01-01T00:00:00.000Z";
    const provider: typeof fetch = async (request, options) => {
      const url = new URL(request instanceof Request ? request.url : request);
      if (url.hostname === "127.0.0.1") return nativeFetch(request, options);
      expect(url.origin).toBe("https://api.github.com");
      expect(new Headers(options?.headers).get("authorization")).toBe(
        "Bearer " + token,
      );
      if (url.pathname.endsWith("/statuses")) return Response.json([]);
      if (url.pathname.includes("/branches/"))
        return Response.json({ commit: { sha: revision } });
      expect(url.pathname).toBe(
        "/repos/org/repo/commits/" + source.head + "/check-runs",
      );
      return Response.json({
        check_runs: [
          {
            id: 123,
            started_at: startedAt,
            name: "build",
            head_sha: source.head,
            status: "completed",
            conclusion: "success",
            app: { slug: "github-actions" },
          },
        ],
      });
    };
    vi.stubGlobal("fetch", provider);
    const checks = createProjectChecks({
      operationId: randomUUID(),
      hostId: "machine-b",
      storeId: host.hostState.storeId,
      authorityDigest: checksBinding.digest,
      deadline: new Date(Date.now() + 20_000).toISOString(),
      projectId: "checks",
      grantRevision: "1",
      sourceRevision: "0",
      commit: source.head,
      ref: target.headRef,
      claimedAt: "2026-01-02T00:00:00.000Z",
      publicationGeneration: 2,
      repoIdentity: "github.com/org/repo",
      publicationId: "b".repeat(64),
      waitId: "c".repeat(64),
      baseRef: "refs/heads/main",
      prNumber: null,
      query: "ci",
      issuer: "github-actions",
      checks: ["build"],
    });
    const checkCommand = {
      operation: "observeProjectChecks",
      arguments: [checks],
    };
    for (const read of [wss, poll]) {
      revision = source.head;
      startedAt = "2026-01-01T00:00:00.000Z";
      expect(
        verifyProjectObservation(checks, (await read(checkCommand)).body)
          .outcome,
      ).toBe("pending");
      startedAt = "2026-01-03T00:00:00.000Z";
      const reply = await read(checkCommand);
      expect(reply).toMatchObject({ status: 200 });
      expect(JSON.stringify([checkCommand, reply])).not.toContain(token);
      expect(verifyProjectObservation(checks, reply.body).outcome).toBe(
        "success",
      );
      revision = "f".repeat(40);
      expect(
        verifyProjectObservation(checks, (await read(checkCommand)).body),
      ).toMatchObject({
        headSha: revision,
        outcome: "pending",
      });
    }
    vi.unstubAllGlobals();
    const targetRef = "refs/heads/manual";
    const observed = await poll({
      operation: "getWorkspacePublicationTarget",
      arguments: [handle, { generation, remoteId: scope.projectId, targetRef }],
    });
    expect(observed).toMatchObject({
      status: 200,
      body: { workspaceHead: source.head, priorTarget: null },
    });
    const { reviewDigest } = observed.body as { reviewDigest: string };
    const publication = (digest: string, fence: number) => ({
      workspaceProtocol: 1,
      command: {
        id: randomUUID(),
        kind: "workspace.publish",
        issuedAt: new Date().toISOString(),
      },
      owner: {
        kind: "workspaceOperation",
        hostKey,
        workspaceHandle: handle,
        workspaceGeneration: generation,
        claimId: randomUUID(),
        fence,
      },
      payload: {
        generation,
        publication: "promote",
        reviewDigest: digest,
        grantRevision: scope.revision,
        expected: {
          head: source.head,
          remoteId: scope.projectId,
          targetRef,
          priorTarget: null,
        },
      },
    });
    const stale = publication("0".repeat(64), 1);
    const submit = (command: ReturnType<typeof publication>) => ({
      operation: "sendRetainedWorkspaceCommand",
      arguments: [command],
    });
    const receipt = (id: string) => ({
      operation: "getWorkspaceCommandReceipt",
      arguments: [id],
    });
    expect(await poll(submit(stale))).toMatchObject({ status: 202 });
    await vi.waitFor(
      async () =>
        expect(await wss(receipt(stale.command.id))).toMatchObject({
          body: {
            phase: "rejected",
            refusal: { details: { reason: "head_changed" } },
          },
        }),
      { timeout: 5000 },
    );
    expect(writes.receivePacks).toBe(1);
    const approved = publication(reviewDigest, 2);
    expect(await wss(submit(approved))).toMatchObject({ status: 202 });
    await vi.waitFor(
      async () =>
        expect(await poll(receipt(approved.command.id))).toMatchObject({
          body: {
            phase: "completed",
            result: { git: { observedTarget: source.head } },
          },
        }),
      { timeout: 5000 },
    );
    // IT-EDGE-XRB-01: the pre-branch-update lease must preserve the durable
    // v1 receipt across transports, including a replay after capability upgrade.
    expect(effectiveOperations).not.toContain(WORKSPACE_RETAINED_BRANCH_UPDATE);
    const persisted = host.hostState.getReceipt(approved.command.id);
    expect(persisted).toMatchObject({ phase: "completed" });
    const legacyReceipt = await wss(receipt(approved.command.id));
    expect(legacyReceipt).toMatchObject({ body: { phase: "completed" } });
    await pollWorkloadOnce(root, hostKey, [
      ...effectiveOperations, WORKSPACE_RETAINED_BRANCH_UPDATE,
    ], submit(approved));
    expect(await wss(receipt(approved.command.id))).toEqual(legacyReceipt);
    expect(host.hostState.getReceipt(approved.command.id)).toEqual(persisted);
    expect(writes.receivePacks).toBe(2);
    const resumed = {
      ...owner,
      assignmentId: randomUUID(),
      assignmentEpoch: 2,
    };
    const inspectAs = (assignment: typeof owner) => ({
      ...inspect,
      arguments: [
        handle,
        envelope("workspace.publication", assignment, {
          action: "inspect",
          ...target,
        }),
      ],
    });
    expect(await wss(inspectAs(resumed))).toMatchObject({
      status: 200,
      body: { headSha: source.head },
    });
    expect(await poll(inspectAs(owner))).toMatchObject({
      status: 409,
      body: { code: "FENCED", details: { reason: "assignment_fenced" } },
    });
    const checkout = host.hostState.getWorkspace(handle);
    if (!checkout) throw new Error("Missing retained checkout on B");
    const note = join(checkout.realPath, "recovery-note.txt");
    const checkpointId = randomUUID();
    const checkpoint = {
      operation: "sendWorkspaceGitCommand",
      arguments: [handle, {
        workspaceProtocol: 1, owner: resumed, payload: { generation },
        command: { id: checkpointId, kind: "workspace.checkpoint", issuedAt: new Date().toISOString() },
      }],
    };
    expect(await wss(checkpoint)).toMatchObject({ status: 202 });
    await vi.waitFor(async () => {
      expect(await poll(receipt(checkpointId))).toMatchObject({ body: { phase: "completed" } });
    }, { timeout: 5000 });
    await writeFile(note, "failed attempt");
    const preview = await wss({
      operation: "getWorkspaceChangeSummary",
      arguments: [handle, { generation, checkpointId, fingerprint: "restart" }],
    });
    expect(preview).toMatchObject({ status: 200, body: { restart: { tree: expect.any(String) } } });
    const { restart } = preview.body as { restart: { tree: string } };
    const restoreId = randomUUID();
    const restartCommand = {
      operation: "sendWorkspaceGitCommand",
      arguments: [handle, {
        workspaceProtocol: 1,
        command: { id: restoreId, kind: "workspace.restore", issuedAt: new Date().toISOString() },
        owner: resumed,
        payload: {
          generation, checkpointId,
          recovery: {
            variant: "workspace.git.recovery.v1", action: "restart", actorId: randomUUID(),
            claimId: workspaceEvidenceDigest([resumed.runId, checkpointId, restart]), fence: 3,
            runId: resumed.runId, assignmentId: resumed.assignmentId, assignmentEpoch: resumed.assignmentEpoch,
            hostId: randomUUID(), storeId: host.hostState.storeId, checkpointId, expectedTree: restart.tree,
          },
        },
      }],
    };
    expect(await poll(restartCommand)).toMatchObject({ status: 202 });
    await vi.waitFor(async () => {
      expect(await wss(receipt(restoreId))).toMatchObject({ body: { phase: "completed" } });
    }, { timeout: 5000 });
    await expect(readFile(note)).rejects.toMatchObject({ code: "ENOENT" });
    const rescue = "refs/maister/recovery-rescues/" + handle + "/" + generation + "/" + restoreId;
    expect((await exec("git", ["-C", checkout.realPath, "show", rescue + ":recovery-note.txt"])).stdout).toBe("failed attempt");
    await writeFile(note, "next attempt");
    expect(await wss(restartCommand)).toMatchObject({ status: 202 });
    expect(await poll(receipt(restoreId))).toMatchObject({ body: { phase: "completed" } });
    expect(await readFile(note, "utf8")).toBe("next attempt");

    const pauseId = randomUUID();
    const baselineId = randomUUID();
    const index = join(checkout.realPath, "staged.txt");
    await writeFile(index, "staged\n");
    await exec("git", ["-C", checkout.realPath, "add", "--", "staged.txt"]);
    await writeFile(index, "unstaged\n");
    const current = await poll({
      operation: "getWorkspaceChangeSummary",
      arguments: [handle, { generation, fingerprint: "current" }],
    });
    const originalRef = (await exec("git", ["-C", checkout.realPath, "rev-parse", "--symbolic-full-name", "HEAD"])).stdout.trim();
    expect(current.body).toMatchObject({ writableFingerprintVersion: 1, restart: { headRef: originalRef } });
    const writable = await wss({
      operation: "getWorkspaceChangeSummary",
      arguments: [handle, { generation, fingerprint: "writable" }],
    });
    expect(writable).toMatchObject({ status: 200, body: { restart: {
      ...(current.body as { restart: WorkspaceRestartState }).restart,
      writableDigest: expect.stringMatching(/^[a-f0-9]{64}$/u),
    } } });
    await exec("git", ["-C", checkout.realPath, "switch", "-c", "same-commit-switch"]);
    const switched = await poll({
      operation: "getWorkspaceChangeSummary",
      arguments: [handle, { generation, fingerprint: "current" }],
    });
    expect(switched.body).toMatchObject({ restart: {
      ...(current.body as { restart: WorkspaceRestartState }).restart,
      headRef: "refs/heads/same-commit-switch",
    } });
    await exec("git", ["-C", checkout.realPath, "switch",
      ...(originalRef === "HEAD" ? ["--detach"] : [originalRef.slice("refs/heads/".length)])]);
    const {
      tree,
      head: expectedHead,
      indexDigest,
    } = (current.body as { restart: WorkspaceRestartState }).restart;
    const chatClaim = {
      variant: "workspace.git.recovery.v1",
      actorId: randomUUID(),
      claimId: pauseId,
      runId: resumed.runId,
      assignmentId: resumed.assignmentId,
      assignmentEpoch: resumed.assignmentEpoch,
      hostId: randomUUID(),
      storeId: host.hostState.storeId,
      checkpointId: baselineId,
      expectedTree: tree,
    };
    const baseline = {
      operation: "sendWorkspaceGitCommand",
      arguments: [
        handle,
        {
          workspaceProtocol: 1,
          owner: resumed,
          command: {
            id: baselineId,
            kind: "workspace.checkpoint",
            issuedAt: new Date().toISOString(),
          },
          payload: {
            generation,
            recovery: {
              ...chatClaim,
              action: "gate_chat_baseline",
              fence: 4,
              expectedHead,
              indexDigest,
            },
          },
        },
      ],
    };
    expect(await wss(baseline)).toMatchObject({ status: 202 });
    await vi.waitFor(
      async () => {
        expect(await poll(receipt(baselineId))).toMatchObject({
          body: { phase: "completed", result: { tree } },
        });
      },
      { timeout: 5000 },
    );
    const stray = join(checkout.realPath, "stray.txt");
    await writeFile(stray, "chat only");
    await writeFile(note, "chat edit");
    const rollback = (id: string, claimId: string, fence: number) => ({
      operation: "sendWorkspaceGitCommand",
      arguments: [
        handle,
        {
          workspaceProtocol: 1,
          owner: resumed,
          command: {
            id,
            kind: "workspace.restore",
            issuedAt: new Date().toISOString(),
          },
          payload: {
            generation,
            checkpointId: baselineId,
            recovery: {
              ...chatClaim,
              claimId,
              action: "gate_chat_rollback",
              fence,
            },
          },
        },
      ],
    });
    const wrong = randomUUID();
    expect(await poll(rollback(wrong, randomUUID(), 5))).toMatchObject({
      status: 202,
    });
    await vi.waitFor(
      async () => {
        expect(await wss(receipt(wrong))).toMatchObject({
          body: {
            phase: "rejected",
            refusal: { details: { reason: "workspace_checkpoint_unknown" } },
          },
        });
      },
      { timeout: 5000 },
    );
    expect(await readFile(note, "utf8")).toBe("chat edit");
    const rolledBack = randomUUID();
    const effectRollback = rollback(rolledBack, pauseId, 6);
    expect(await poll(effectRollback)).toMatchObject({ status: 202 });
    await vi.waitFor(
      async () => {
        expect(await wss(receipt(rolledBack))).toMatchObject({
          body: { phase: "completed", result: { tree } },
        });
      },
      { timeout: 5000 },
    );
    expect(await readFile(note, "utf8")).toBe("next attempt");
    expect(await readFile(index, "utf8")).toBe("unstaged\n");
    expect(
      (await exec("git", ["-C", checkout.realPath, "show", ":staged.txt"]))
        .stdout,
    ).toBe("staged\n");
    await expect(readFile(stray)).rejects.toMatchObject({ code: "ENOENT" });
    await writeFile(note, "following turn");
    expect(await wss(effectRollback)).toMatchObject({ status: 202 });
    expect(await readFile(note, "utf8")).toBe("following turn");

    expect(host.hostState.getWorkspaceExecutionState(handle)?.generation).toBe(
      generation,
    );
    expect(
      await wss({
        operation: "applyProjectBinding",
        arguments: [{ ...scope, kind: "remove", revision: "2" }],
      }),
    ).toMatchObject({ status: 200 });
    expect(
      await poll({
        ...effect,
        arguments: [
          handle,
          envelope("workspace.publication", resumed, push.payload),
        ],
      }),
    ).toMatchObject({
      status: 409,
      body: { code: "PRECONDITION", details: { reason: "source_ref_unapproved" } },
    });
    expect(writes.receivePacks).toBe(2);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    socket?.terminate();
    peer?.terminate();
    if (channelRef) await new Promise<void>((resolve) => channelRef!.close(() => resolve()));
    if (ipcRef) await new Promise<void>((resolve) => ipcRef!.close(() => resolve()));
    await hostRef?.stop();
    if (sourceRef) {
      sourceRef.server.closeAllConnections();
      await new Promise<void>((resolve) => sourceRef!.server.close(() => resolve()));
    }
    await cleanupRuntimeRoot(root);
  }
}, 25_000);

it("IT-SID-05(a): WSS multi-window uploads stream 0B, 8MiB+1, and 25MiB into one workload PUT and survive mid-transfer window failure without closing control WSS", async () => {
  const root = await mkdtemp(join(tmpdir(), "eh-wss-mw-"));
  const previousCas = getCACertificates("default");
  let hostRef: Awaited<ReturnType<typeof bootHost>> | undefined;
  let ipcRef: ReturnType<typeof createServer> | undefined;
  let httpsServerRef: ReturnType<typeof createHttpsServer> | undefined;
  let manager: WebSocket | undefined;
  let connector: WebSocket | undefined;
  try {
    const host = await bootHost({ runtimeRoot: root });
    hostRef = host;
    const privateSocket = join(root, "workload.sock");
    const ipc = createServer((socket) => {
      host.app.server.emit("connection", socket);
    });
    ipcRef = ipc;
    const { privateKey, publicKey } = generateKeyPairSync("ed25519");
    const certFile = join(root, "cert.pem");
    const keyFile = join(root, "key.pem");
    await exec("openssl", [
      "req",
      "-x509",
      "-newkey",
      "rsa:2048",
      "-nodes",
      "-days",
      "1",
      "-subj",
      "/CN=127.0.0.1",
      "-addext",
      "subjectAltName=IP:127.0.0.1",
      "-keyout",
      keyFile,
      "-out",
      certFile,
    ]);
    const [cert, key] = await Promise.all([readFile(certFile), readFile(keyFile)]);
    setDefaultCACertificates([...previousCas, cert]);
    const httpsServer = createHttpsServer({ cert, key });
    httpsServerRef = httpsServer;
    const controlWss = new WebSocketServer({ noServer: true });
    const dataWss = new WebSocketServer({
      noServer: true,
      handleProtocols: (protocols) =>
        protocols.has(OBJECT_DATA_PROTOCOL) ? OBJECT_DATA_PROTOCOL : false,
    });

    const activeDataTickets = new Map<
      string,
      { offer: ObjectWindowOffer; bytes: Uint8Array; corruptByte?: boolean }
    >();
    httpsServer.on("upgrade", (req, socket, head) => {
      const auth = readObjectWindowWssAuthorization(req.headers.authorization);
      if (auth) {
        const ticket = activeDataTickets.get(auth.id);
        if (
          !ticket ||
          !verifyObjectWindowWssAuthorization(ticket.offer, auth.signature, publicKey)
        ) {
          socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
          socket.destroy();
          return;
        }
        activeDataTickets.delete(auth.id);
        dataWss.handleUpgrade(req, socket, head, (ws) => {
          const toSend = ticket.corruptByte
            ? Buffer.from(ticket.bytes.map((b, i) => (i === 0 ? b ^ 0xff : b)))
            : ticket.bytes;
          for (const chunk of objectDataFrames(toSend)) {
            ws.send(chunk);
          }
          ws.close(1000);
        });
        return;
      }
      controlWss.handleUpgrade(req, socket, head, (ws) => {
        controlWss.emit("connection", ws, req);
      });
    });

    const lease = {
      sessionId: randomUUID(),
      generation: "1",
      effectiveOperations: [
        "health",
        "reserveRuntimeObject",
        "uploadRuntimeObject",
        MULTI_WINDOW_OBJECT_UPLOAD_CAPABILITY,
      ],
    };

    vi.stubEnv("MAISTER_WORKLOAD_SOCKET", privateSocket);
    ipc.listen(privateSocket);
    await once(ipc, "listening");
    httpsServer.listen(0, "127.0.0.1");
    await once(httpsServer, "listening");
    const addr = httpsServer.address();
    if (!addr || typeof addr === "string") throw new Error("Expected port");
    const origin = `https://127.0.0.1:${addr.port}`;
    const wsUrl = `wss://127.0.0.1:${addr.port}/api/execution-host/v1/channel`;

    const peerPromise = once(controlWss, "connection");
    connector = new WebSocket(wsUrl);
    bindWorkloadControl(
      connector,
      Promise.resolve(lease),
      host.hostState.hostKey,
      { origin, privateKey },
    );
    [manager] = (await peerPromise) as [WebSocket];
    if (connector.readyState !== WebSocket.OPEN) await once(connector, "open");

    const incomingReplies = new Map<string, { resolve: (reply: ReturnType<typeof readWssReply>) => void; reject: (err: Error) => void }>();
    const incomingAcks = new Map<string, Array<{ resolve: (ack: ObjectWindowAck) => void; reject: (err: Error) => void }>>();
    const bufferedAcks = new Map<string, ObjectWindowAck[]>();
    let closedError: Error | null = null;

    manager.once("close", (code, reason) => {
      closedError = new Error(`Control socket closed unexpectedly (${code}: ${reason.toString("utf8")})`);
      for (const entry of incomingReplies.values()) entry.reject(closedError);
      incomingReplies.clear();
      for (const list of incomingAcks.values()) for (const w of list) w.reject(closedError);
      incomingAcks.clear();
    });

    manager.on("message", (raw) => {
      const parsed = decodeControlJson(raw);
      if (parsed && typeof parsed === "object" && "kind" in parsed && parsed.kind === "window_ack") {
        const ack = readObjectWindowAck(parsed);
        const key = `${ack.correlationId}:${ack.payload.windowIndex}`;
        const waiters = incomingAcks.get(key);
        if (waiters && waiters.length > 0) {
          waiters.shift()!.resolve(ack);
        } else {
          const list = bufferedAcks.get(key) ?? [];
          list.push(ack);
          bufferedAcks.set(key, list);
        }
        return;
      }
      const reply = readWssReply(parsed);
      const entry = incomingReplies.get(reply.correlationId);
      if (entry) {
        incomingReplies.delete(reply.correlationId);
        entry.resolve(reply);
      }
    });

    function waitAck(correlationId: string, windowIndex: number): Promise<ObjectWindowAck> {
      if (closedError) return Promise.reject(closedError);
      const key = `${correlationId}:${windowIndex}`;
      const buffered = bufferedAcks.get(key);
      if (buffered && buffered.length > 0) return Promise.resolve(buffered.shift()!);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          reject(new Error(`Timed out waiting for window_ack ${key}`));
        }, 15_000);
        const list = incomingAcks.get(key) ?? [];
        list.push({
          resolve: (ack) => {
            clearTimeout(timer);
            resolve(ack);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
        incomingAcks.set(key, list);
      });
    }

    async function sendCommand(payload: Record<string, unknown>, correlationId = randomUUID()) {
      if (closedError) throw closedError;
      const replyPromise = new Promise<ReturnType<typeof readWssReply>>((resolve, reject) => {
        const timer = setTimeout(() => {
          incomingReplies.delete(correlationId);
          reject(new Error(`Timed out waiting for WSS reply ${correlationId} (${String(payload.operation)})`));
        }, 15_000);
        incomingReplies.set(correlationId, {
          resolve: (reply) => {
            clearTimeout(timer);
            resolve(reply);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        });
      });
      manager!.send(
        JSON.stringify({
          kind: "command",
          sessionId: lease.sessionId,
          generation: lease.generation,
          correlationId,
          payload,
        }),
      );
      return replyPromise;
    }

    async function runMultiWindowUpload(sizeBytes: number, corruptWindowIndex?: number) {
      const bytes = Buffer.alloc(sizeBytes, (sizeBytes % 251) + 1);
      const objectSha = createHash("sha256").update(bytes).digest("hex");
      const objectId = randomUUID();
      const assignmentId = randomUUID();
      const runId = randomUUID();

      // Reserve on workload first
      const reserveReply = await sendCommand({
        operation: "reserveRuntimeObject",
        arguments: [
          envelope(
            "runtime_object.reserve",
            {
              hostKey: host.hostState.hostKey,
              assignmentId,
              assignmentEpoch: 1,
              runId,
            },
            {
              objectId,
              generation: 1,
              kind: "attachment",
              logicalName: `test-${sizeBytes}.bin`,
              mimeType: "application/octet-stream",
              retentionClass: "run",
              sizeBytes,
              sha256: objectSha,
            },
          ),
        ],
      });
      expect(reserveReply.payload.result.status).toBe(201);

      const correlationId = randomUUID();
      const attemptId = randomUUID();
      const windows = planObjectUploadWindows(sizeBytes);
      const replyPromise = new Promise<ReturnType<typeof readWssReply>>((resolve, reject) => {
        incomingReplies.set(correlationId, { resolve, reject });
      });

      const makeOffer = (idx: number): { offer: ObjectWindowOffer; slice: Uint8Array } => {
        const w = windows[idx]!;
        const slice = bytes.subarray(w.offset, w.offset + w.length);
        const wSha = createHash("sha256").update(slice).digest("hex");
        const offer: ObjectWindowOffer = {
          kind: "window_offer",
          sessionId: lease.sessionId,
          generation: lease.generation,
          correlationId,
          payload: {
            attemptId,
            transferId: randomUUID(),
            operation: "uploadRuntimeObject",
            direction: "toHost",
            windowIndex: w.windowIndex,
            offset: String(w.offset),
            length: w.length,
            windowSha256: wSha,
            totalLength: sizeBytes,
            objectSha256: objectSha,
            expiresAt: new Date(Date.now() + 15_000).toISOString(),
            nonce: randomBytes(18).toString("base64url"),
          },
        };
        activeDataTickets.set(offer.payload.transferId, {
          offer,
          bytes: slice,
          corruptByte: corruptWindowIndex === idx,
        });
        return { offer, slice };
      };

      const first = makeOffer(0);
      manager!.send(JSON.stringify(first.offer));
      manager!.send(
        JSON.stringify({
          kind: "command",
          sessionId: lease.sessionId,
          generation: lease.generation,
          correlationId,
          payload: {
            operation: "uploadRuntimeObject",
            arguments: [
              envelope(
                "runtime_object.upload",
                {
                  hostKey: host.hostState.hostKey,
                  assignmentId,
                  assignmentEpoch: 1,
                  runId,
                },
                {
                  objectId,
                  generation: 1,
                  sizeBytes,
                  sha256: objectSha,
                },
              ),
            ],
          },
        }),
      );

      void replyPromise.catch(() => undefined);
      for (let i = 0; i < windows.length; i++) {
        const ack = await waitAck(correlationId, i);
        if (corruptWindowIndex === i) {
          expect(ack.payload).toMatchObject({
            status: "failed",
            reason: "window_integrity_mismatch",
          });
          break;
        }
        expect(ack.payload.status).toBe("accepted");
        if (i + 1 < windows.length) {
          const next = makeOffer(i + 1);
          manager!.send(JSON.stringify(next.offer));
        }
      }
      const reply = await replyPromise;
      return { reply, objectId, objectSha, sizeBytes };
    }

    // 1. 0 B upload
    const zero = await runMultiWindowUpload(0);
    expect(zero.reply.payload.result.status).toBe(200);
    expect(zero.reply.payload.result.body).toMatchObject({
      objectId: zero.objectId,
      state: "available",
      sizeBytes: 0,
      sha256: zero.objectSha,
    });

    // 2. 8 MiB + 1 upload (2 windows)
    const eightPlusOne = await runMultiWindowUpload(MAX_OBJECT_RESPONSE_BYTES + 1);
    expect(eightPlusOne.reply.payload.result.status).toBe(200);
    expect(eightPlusOne.reply.payload.result.body).toMatchObject({
      objectId: eightPlusOne.objectId,
      state: "available",
      sizeBytes: MAX_OBJECT_RESPONSE_BYTES + 1,
      sha256: eightPlusOne.objectSha,
    });

    // 3. 25 MiB upload (4 windows)
    const full25 = await runMultiWindowUpload(MAX_LOGICAL_OBJECT_BYTES);
    expect(full25.reply.payload.result.status).toBe(200);
    expect(full25.reply.payload.result.body).toMatchObject({
      objectId: full25.objectId,
      state: "available",
      sizeBytes: MAX_LOGICAL_OBJECT_BYTES,
      sha256: full25.objectSha,
    });

    // 4. Mid-transfer window error on window 1 MUST NOT close control WSS socket (1011)!
    const corrupted = await runMultiWindowUpload(MAX_OBJECT_RESPONSE_BYTES + 1024, 1);
    expect(corrupted.reply.payload.result).toMatchObject({
      status: 502,
      body: { details: { reason: "runtime_object_upload_interrupted" } },
    });
    expect(manager.readyState).toBe(WebSocket.OPEN);
    expect(connector.readyState).toBe(WebSocket.OPEN);

    // Control traffic immediately succeeds on the SAME WSS socket!
    const health = await sendCommand({ operation: "health", arguments: [] });
    expect(health.payload.result.status).toBe(200);
  } finally {
    setDefaultCACertificates(previousCas);
    vi.unstubAllEnvs();
    manager?.terminate();
    connector?.terminate();
    if (httpsServerRef) {
      httpsServerRef.closeAllConnections();
      await new Promise<void>((resolve) => httpsServerRef!.close(() => resolve()));
    }
    if (ipcRef) await new Promise<void>((resolve) => ipcRef!.close(() => resolve()));
    await hostRef?.stop();
    await cleanupRuntimeRoot(root);
  }
}, 45_000);

it("IT-XRB-02: negotiates optional workspace.retained.branch-update.v1 across direct, addressed, and outbound transports while preserving v34 and protocol v1", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-xrb02-"));
  const repo = join(root, "repo");
  const privateSocket = join(root, "workload.sock");
  let hostRef: Awaited<ReturnType<typeof bootHost>> | null = null;
  let ipcRef: ReturnType<typeof createServer> | null = null;

  try {
    await mkdir(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@maister.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "MAIster Test"]);
    await writeFile(join(repo, "README.md"), "# XRB-02\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "initial"]);

    vi.stubEnv("MAISTER_WORKSPACE_DIRECTORIES", JSON.stringify({ "proj-xrb": repo }));
    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [repo],
    });
    hostRef = host;

    // 1. Optional workload token is advertised in the artifact profile.
    expect(artifactExecutionProfile.operations).toContain(WORKSPACE_RETAINED_BRANCH_UPDATE);

    // 2. Direct /capabilities varies on x-maister-workspace-branch-update and
    // omits workspaceBranchUpdate for legacy callers without the opt-in header.
    const legacyRes = await fetch(`${host.url}/capabilities`, {
      headers: {
        [CAPABILITY_PROFILE_HEADER]: "2",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
      },
    });
    expect(legacyRes.status).toBe(200);
    expect(legacyRes.headers.get("vary")?.toLowerCase()).toContain(
      WORKSPACE_BRANCH_UPDATE_HEADER,
    );
    const legacyParsed = parseExecutionHostCapabilities(await legacyRes.json());
    expect(legacyParsed.ok).toBe(true);
    if (legacyParsed.ok) {
      expect(legacyParsed.value.workspaceProtocol).toEqual([1]);
      expect(legacyParsed.value.workspaceBranchUpdate).toBeUndefined();
    }

    // 3. Direct addressed profile-2 opt-in returns workspaceBranchUpdate: 1.
    const directRes = await fetch(`${host.url}/capabilities`, {
      headers: {
        [CAPABILITY_PROFILE_HEADER]: "2",
        [EXECUTION_HOST_KEY_HEADER]: host.hostState.hostKey,
        [WORKSPACE_BRANCH_UPDATE_HEADER]: "1",
      },
    });
    expect(directRes.status).toBe(200);
    const directParsed = parseExecutionHostCapabilities(await directRes.json());
    expect(directParsed.ok).toBe(true);
    if (directParsed.ok) {
      expect(directParsed.value.workspaceProtocol).toEqual([1]);
      expect(directParsed.value.workspaceBranchUpdate).toBe(1);
    }

    // 4. Outbound read-dispatch (shared by WSS and HTTPS-polling transports)
    // forwards the opt-in header only when negotiated on the lease.
    const url = new URL(host.url);
    const ipc = createServer((client) => {
      const upstream = createConnection({ host: url.hostname, port: Number(url.port) });
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    ipcRef = ipc;
    vi.stubEnv("MAISTER_WORKLOAD_SOCKET", privateSocket);
    ipc.listen(privateSocket);
    await once(ipc, "listening");

    const negotiatedOps = [
      "capabilities",
      CAPABILITY_PROFILE_V2,
      "sendRetainedWorkspaceCommand",
      workloadVariants.sendRetainedWorkspaceCommand.token,
      WORKSPACE_RETAINED_BRANCH_UPDATE,
    ];
    const outboundCap = await executeWorkloadControl(
      { operation: "capabilities", arguments: [] },
      new AbortController().signal,
      host.hostState.hostKey,
      undefined,
      undefined,
      undefined,
      negotiatedOps,
    );
    expect(outboundCap.status).toBe(200);
    const outboundParsed = parseExecutionHostCapabilities(outboundCap.body);
    expect(outboundParsed.ok).toBe(true);
    if (outboundParsed.ok) {
      expect(outboundParsed.value.workspaceBranchUpdate).toBe(1);
    }

    // 5. Strict wire validation for workspaceProtocol: 1 updateExisting payload.
    const shaA = "a".repeat(40);
    const shaC = "c".repeat(40);
    const validUpdatePublish: WorkspacePublishRequest = {
      workspaceProtocol: 1,
      command: {
        id: randomUUID(),
        kind: "workspace.publish",
        issuedAt: new Date().toISOString(),
      },
      owner: {
        kind: "workspaceOperation",
        hostKey: host.hostState.hostKey,
        workspaceHandle: `ws_${"1".repeat(32)}`,
        workspaceGeneration: 1,
        claimId: randomUUID(),
        fence: 1,
      },
      payload: {
        generation: 1,
        expected: {
          head: shaC,
          remoteId: "origin",
          targetRef: "refs/heads/feature/cart",
          priorTarget: shaA,
        },
        publication: "push",
        updateExisting: {
          mode: "existing_only",
          predecessorRunId: "run-pred-1",
          expectedPriorHead: shaA,
          pullRequest: {
            number: 42,
            url: "https://github.com/acme/repo/pull/42",
            baseRef: "refs/heads/main",
          },
        },
      },
    };
    expect(isWorkspaceRetainedRequest(validUpdatePublish)).toBe(true);
    expect(
      permitsExecutionHostControl(
        negotiatedOps,
        {
          operation: "sendRetainedWorkspaceCommand",
          arguments: [validUpdatePublish],
        } as ExecutionHostControl,
      ),
    ).toBe(true);

    // Reject missing priorTarget, mismatched expectedPriorHead, integration, or openPullRequest.
    expect(
      isWorkspaceRetainedRequest({
        ...validUpdatePublish,
        payload: {
          ...validUpdatePublish.payload,
          expected: { ...validUpdatePublish.payload.expected, priorTarget: null },
        },
      }),
    ).toBe(false);
    expect(
      isWorkspaceRetainedRequest({
        ...validUpdatePublish,
        payload: {
          ...validUpdatePublish.payload,
          integration: "rebase",
        },
      }),
    ).toBe(false);
    expect(
      isWorkspaceRetainedRequest({
        ...validUpdatePublish,
        payload: {
          ...validUpdatePublish.payload,
          updateExisting: {
            ...validUpdatePublish.payload.updateExisting!,
            expectedPriorHead: "b".repeat(40),
          },
        },
      }),
    ).toBe(false);

    // 6. SQLite schema version remains v34 (no migration).
    expect(HOST_STATE_SCHEMA_VERSION).toBe(34);
  } finally {
    vi.unstubAllEnvs();
    if (ipcRef) await new Promise<void>((resolve) => ipcRef!.close(() => resolve()));
    await hostRef?.stop();
    await cleanupRuntimeRoot(root);
  }
}, 30_000);

it("IT-EDGE-XRB-01: a downgraded lease refuses branch-update commands and permits legacy publications", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-edge-xrb01-"));
  const repo = join(root, "repo");
  const privateSocket = join(root, "workload.sock");
  let hostRef: Awaited<ReturnType<typeof bootHost>> | null = null;
  let ipcRef: ReturnType<typeof createServer> | null = null;

  try {
    await mkdir(repo, { recursive: true });
    execFileSync("git", ["init", "-q", "-b", "main", repo]);
    execFileSync("git", ["-C", repo, "config", "user.email", "test@maister.invalid"]);
    execFileSync("git", ["-C", repo, "config", "user.name", "MAIster Test"]);
    await writeFile(join(repo, "README.md"), "# EDGE-XRB-01\n", "utf8");
    execFileSync("git", ["-C", repo, "add", "."]);
    execFileSync("git", ["-C", repo, "commit", "-q", "-m", "initial"]);

    vi.stubEnv("MAISTER_WORKSPACE_DIRECTORIES", JSON.stringify({ "proj-xrb": repo }));
    const host = await bootHost({
      runtimeRoot: join(root, "runtime"),
      workspaceRoots: [repo],
    });
    hostRef = host;

    const url = new URL(host.url);
    const ipc = createServer((client) => {
      const upstream = createConnection({ host: url.hostname, port: Number(url.port) });
      client.pipe(upstream);
      upstream.pipe(client);
      client.on("error", () => upstream.destroy());
      upstream.on("error", () => client.destroy());
    });
    ipcRef = ipc;
    vi.stubEnv("MAISTER_WORKLOAD_SOCKET", privateSocket);
    ipc.listen(privateSocket);
    await once(ipc, "listening");

    // Older host advertises sendRetainedWorkspaceCommand + workspace.retained.v1
    // WITHOUT workspace.retained.branch-update.v1.
    const olderAdvertised = [
      "capabilities",
      CAPABILITY_PROFILE_V2,
      "sendRetainedWorkspaceCommand",
      workloadVariants.sendRetainedWorkspaceCommand.token,
    ];
    const intersected = intersectOperations(
      artifactExecutionProfile.operations,
      olderAdvertised,
    );
    expect(intersected).toContain("sendRetainedWorkspaceCommand");
    expect(intersected).not.toContain(WORKSPACE_RETAINED_BRANCH_UPDATE);

    // Outbound capability read over the downgraded lease omits workspaceBranchUpdate.
    const capRes = await executeWorkloadControl(
      { operation: "capabilities", arguments: [] },
      new AbortController().signal,
      host.hostState.hostKey,
      undefined,
      undefined,
      undefined,
      intersected,
    );
    expect(capRes.status).toBe(200);
    const parsed = parseExecutionHostCapabilities(capRes.body);
    expect(parsed.ok).toBe(true);
    if (parsed.ok) {
      expect(parsed.value.workspaceBranchUpdate).toBeUndefined();
    }

    const shaA = "a".repeat(40);
    const shaC = "c".repeat(40);
    const basePublish: WorkspacePublishRequest = {
      workspaceProtocol: 1,
      command: {
        id: randomUUID(),
        kind: "workspace.publish",
        issuedAt: new Date().toISOString(),
      },
      owner: {
        kind: "workspaceOperation",
        hostKey: host.hostState.hostKey,
        workspaceHandle: `ws_${"2".repeat(32)}`,
        workspaceGeneration: 1,
        claimId: randomUUID(),
        fence: 1,
      },
      payload: {
        generation: 1,
        expected: {
          head: shaC,
          remoteId: "origin",
          targetRef: "refs/heads/feature/cart",
          priorTarget: shaA,
        },
        publication: "push",
      },
    };
    const extendedPublish: WorkspacePublishRequest = {
      ...basePublish,
      payload: {
        ...basePublish.payload,
        updateExisting: {
          mode: "existing_only",
          predecessorRunId: "run-pred-legacy",
          expectedPriorHead: shaA,
        },
      },
    };

    // Extended existing-branch update is refused; older ordinary publish still works!
    expect(
      permitsExecutionHostControl(
        intersected,
        {
          operation: "sendRetainedWorkspaceCommand",
          arguments: [extendedPublish],
        } as ExecutionHostControl,
      ),
    ).toBe(false);
    expect(
      permitsExecutionHostControl(
        intersected,
        {
          operation: "sendRetainedWorkspaceCommand",
          arguments: [basePublish],
        } as ExecutionHostControl,
      ),
    ).toBe(true);
    expect(isWorkspaceRetainedRequest(basePublish)).toBe(true);
  } finally {
    vi.unstubAllEnvs();
    if (ipcRef) await new Promise<void>((resolve) => ipcRef!.close(() => resolve()));
    await hostRef?.stop();
    await cleanupRuntimeRoot(root);
  }
}, 30_000);
