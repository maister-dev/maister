import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer } from "node:https";
import { createServer as createIpc } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { getCACertificates, setDefaultCACertificates } from "node:tls";
import { WebSocket, WebSocketServer } from "ws";
import { expect, it, vi } from "vitest";

import {
  setupResourceKey,
  setupOperationDigest,
  setupMaterialKey,
  configDestinationDigest,
  configOperationDigest,
  disposalDigest,
  projectOperationDigest,
  readProjectMutation,
  projectLookup,
  readProjectReceipt,
  type ProjectControl,
  projectReceiptDigest,
  projectRemoteTargetDigest,
  type ProjectFetch,
} from "../../../runtime/execution-host-project-operation";
import {
  repositoryReadOperations,
  readRepositoryRange,
  readRepositoryPage,
  type RepositoryRead,
  type RepositoryBlob,
} from "../../../runtime/repository-read";
import {
  managedRemoteDigest,
  type RemoteChange,
} from "../../../runtime/managed-remote";
import { discoveryDigest } from "../../../runtime/execution-host-registration";
import { objectDigest } from "../../../runtime/object-integrity";
import { deliveryRequestPaths } from "../../../runtime/execution-host-http-proof";
import type { ExecutionHostReadResult } from "../../../runtime/execution-host-reads";
import {
  projectTransferPath,
  validProjectTransferAuthorization,
  type TransferWindow,
} from "../../../runtime/project-transfer";
import { createLocalSlotAdmission } from "../connector/slot-admission";
import { saveConnectorState } from "../connector/state";
import { runHttpsControlChannel } from "../connector/poll-channel";
import {
  readWssReply,
  type ExecutionHostControlCommand,
  readWssCommand,
  permitsExecutionHostControl,
} from "../../../runtime/execution-host-control";
import {
  executeWorkloadControl,
  bindWorkloadControl,
} from "../connector/read-dispatch";
import { bootHost, cleanupRuntimeRoot } from "./_fixtures/boot-host";
import { HOST_STATE_FILE, HOST_STATE_SCHEMA_VERSION, openHostState } from "../host-state";
import { readProjectInput, stageProjectInput } from "../managed-project-input";
import { applyProjectSetup } from "../project-dependency-setup";
import { acquireManagedCheckout } from "../managed-project-checkout";
import { removeIsolationStoreSchema } from "./_fixtures/legacy-host-state";

const binding = {
  kind: "install",
  projectId: "project-a",
  repositoryId: "project-a",
  sourceRevision: "2",
  revision: "1",
  digest: "a".repeat(64),
  locator: "https://git.example.test/team/main.git",
  ref: "refs/heads/main",
} as const;

it.each([
  { label: "v27 (missing receipts and file_roots)", version: 27, dropReceipts: true, dropFileRoots: true },
  { label: "v28 lineage A (missing file_roots)", version: 28, dropReceipts: false, dropFileRoots: true },
  { label: "v28 lineage B (missing receipts)", version: 28, dropReceipts: true, dropFileRoots: false },
])("IT-RPS-07 installs independent receipts and file_roots on populated $label without changing the binding or Run fence", async ({ version, dropReceipts, dropFileRoots }) => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-project-upgrade-"));
  try {
    const original = openHostState({ stateDir });
    const storeId = original.storeId;
    original.setFence("retained", "assignment", 7);
    original.applyProjectBinding(binding);
    original.insertWorkspace({
      id: "ws-pre-upgrade",
      runId: "retained",
      projectSlug: "project-a",
      kind: "directory",
      path: join(stateDir, "pre-upgrade-ws"),
      realPath: join(stateDir, "pre-upgrade-ws"),
      repoPath: null,
      runDir: join(stateDir, "runs", "retained"),
      contextMounts: null,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
    });
    original.close();
    using db = new DatabaseSync(join(stateDir, HOST_STATE_FILE));
    const inventory = () =>
      db
        .prepare(
          "SELECT name FROM sqlite_schema WHERE name IN ('managed_project_checkouts','non_run_command_receipts') ORDER BY name",
        )
        .all();
    const expected = [
      { name: "managed_project_checkouts" },
      { name: "non_run_command_receipts" },
    ];
    expect(inventory()).toEqual(expected);
    removeIsolationStoreSchema(db);
    if (dropReceipts) {
      db.exec(
        "DROP TABLE IF EXISTS managed_project_checkouts; DROP TABLE IF EXISTS non_run_command_receipts;",
      );
    }
    if (dropFileRoots) {
      db.exec("ALTER TABLE workspaces DROP COLUMN file_roots;");
    }
    db.exec(`PRAGMA user_version=${version}`);
    const current = openHostState({ stateDir });
    try {
      expect(current.storeId).toBe(storeId);
      expect(current.getProjectRepository("project-a")).toBe(binding.locator);
      expect(current.getFence("retained")).toMatchObject({ epoch: 7 });
      expect(inventory()).toEqual(expected);
      expect(
        db
          .prepare("SELECT 1 FROM pragma_table_info('workspaces') WHERE name='file_roots'")
          .get(),
      ).toBeTruthy();
      expect(
        db
          .prepare("SELECT file_roots FROM workspaces WHERE id=?")
          .get("ws-pre-upgrade"),
      ).toEqual({ file_roots: null });
      expect(current.getWorkspace("ws-pre-upgrade")?.fileRoots).toBeUndefined();
      expect(db.prepare("PRAGMA user_version").get()).toMatchObject({
        user_version: HOST_STATE_SCHEMA_VERSION,
      });
    } finally {
      current.close();
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

function fetchClaim(storeId: string): ProjectFetch {
  const claim = {
    operationId: randomUUID(),
    hostId: "machine-b",
    storeId,
    projectId: binding.projectId,
    authorityDigest: "f".repeat(64),
    deadline: new Date(Date.now() + 60_000).toISOString(),
    decisionId: randomUUID(),
    action: "fetch",
    remoteId: "origin",
    branch: binding.ref,
    targetDigest: projectRemoteTargetDigest(binding.locator, binding.ref),
    expectedHead: "b".repeat(40),
    checkoutGeneration: 1,
    fence: 1,
    grantRevision: binding.revision,
    sourceRevision: binding.sourceRevision,
  } as const;
  return { ...claim, requestDigest: projectOperationDigest(claim) };
}

it("IT-EDGE-RPS-07 retains a single acceptance across workload restart, grant withdrawal, lost replies and retirement", async () => {
  const stateDir = await mkdtemp(join(tmpdir(), "maister-non-run-"));
  try {
    const host = openHostState({ stateDir });
    const claim = fetchClaim(host.storeId);
    const lookup = {
      operationId: claim.operationId,
      hostId: claim.hostId,
      storeId: claim.storeId,
      requestDigest: claim.requestDigest,
    };
    try {
      const unbound = { ...claim, operationId: randomUUID() };
      const rejected = {
        receipt: {
          phase: "rejected",
          error: { reason: "project_binding_required" },
        },
      };
      const refused = {
        ...unbound,
        requestDigest: projectOperationDigest(unbound),
      };
      expect(host.projectOperations.acceptFetch(refused)).toMatchObject(
        rejected,
      );
      host.applyProjectBinding(binding);
      expect(host.projectOperations.acceptFetch(refused)).toMatchObject(
        rejected,
      );
      const expired = {
        ...claim,
        operationId: randomUUID(),
        deadline: new Date(Date.now() - 10_000).toISOString(),
      };
      expect(
        host.projectOperations.acceptFetch({
          ...expired,
          requestDigest: projectOperationDigest(expired),
        }),
      ).toMatchObject(rejected);
      expect(host.projectOperations.acceptFetch(claim).kind).toBe("execute");
      const newer = { ...claim, operationId: randomUUID(), fence: 2 };
      expect(
        host.projectOperations.acceptFetch({
          ...newer,
          requestDigest: projectOperationDigest(newer),
        }),
      ).toMatchObject({
        receipt: { phase: "rejected", error: { code: "CONFLICT" } },
      });
      expect(host.projectOperations.requireWriter(claim).locator).toBe(
        binding.locator,
      );
      expect(host.getReceipt(claim.operationId)).toBeNull();
      expect(host.projectOperations.acceptFetch(claim)).toMatchObject({
        kind: "replay",
        receipt: { ...lookup, phase: "accepted" },
      });
      expect(() =>
        host.projectOperations.acceptFetch({ ...claim, checkoutGeneration: 2 }),
      ).toThrow(/digest/);
      const other = { ...claim, projectId: "other" };
      expect(() =>
        host.projectOperations.acceptFetch({
          ...other,
          requestDigest: projectOperationDigest(other),
        }),
      ).toThrow(/conflict/);
      expect(() =>
        host.projectOperations.lookup({ ...lookup, storeId: randomUUID() }),
      ).toThrow(/store/);
      expect(() =>
        host.projectOperations.lookup({
          ...lookup,
          requestDigest: "e".repeat(64),
        }),
      ).toThrow(/conflict/);
    } finally {
      host.close();
    }
    const resumed = openHostState({ stateDir });
    try {
      expect(resumed.projectOperations.acceptFetch(claim).kind).toBe("replay");
      const result = {
        objectId: randomUUID(),
        sha256: "a".repeat(64),
        byteLength: 42,
      };
      const receipt = resumed.projectOperations.complete(lookup, result);
      expect(receipt).toEqual({ ...lookup, phase: "completed", result });
      expect(() =>
        resumed.projectOperations.complete(lookup, {
          ...result,
          byteLength: 43,
        }),
      ).toThrow(/conflict/);
      resumed.applyProjectBinding({
        kind: "remove",
        projectId: binding.projectId,
        repositoryId: binding.repositoryId,
        revision: "2",
        digest: "b".repeat(64),
      });
      expect(
        resumed.projectOperations.acceptFetch(fetchClaim(resumed.storeId)),
      ).toMatchObject({
        receipt: {
          phase: "rejected",
          error: { reason: "project_binding_required" },
        },
      });
      expect(resumed.projectOperations.lookup(lookup)).toEqual(receipt);
      expect(() =>
        resumed.projectOperations.retire({
          ...lookup,
          appliedDigest: "c".repeat(64),
        }),
      ).toThrow(/acknowledgement/);
      const ack = { ...lookup, appliedDigest: projectReceiptDigest(receipt) };
      expect(resumed.projectOperations.retire(ack)).toEqual({
        ...lookup,
        phase: "retired",
      });
      expect(resumed.projectOperations.retire(ack)).toEqual({
        ...lookup,
        phase: "retired",
      });
      expect(resumed.projectOperations.acceptFetch(claim)).toEqual({
        kind: "replay",
        receipt: { ...lookup, phase: "retired" },
      });
    } finally {
      resumed.close();
    }
    const replaced = openHostState({ inMemory: true });
    try {
      expect(() => replaced.projectOperations.acceptFetch(claim)).toThrow(
        /store/,
      );
    } finally {
      replaced.close();
    }
  } finally {
    await rm(stateDir, { recursive: true, force: true });
  }
});

it.each(["wss", "httpsPoll"] as const)(
  "IT-RPW-02 IT-RPS-07 IT-RPS-06 IT-EDGE-RPS-06 IT-RPS-08 IT-EDGE-RPS-07 %s reads pinned history without a Run, acquires a pinned checkout once, recovers the result after restart and refuses changed destinations",
  async (mode) => {
    const root = await mkdtemp(join(tmpdir(), "maister-acquire-"));
    const key = join(root, "tls.key");
    const cert = join(root, "tls.crt");
    const git = (...args: string[]): string =>
      execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    const scope = { sessionId: randomUUID(), generation: "1" };
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const stop = new AbortController();
    const trust = getCACertificates("default");
    const stateDir = join(root, "host");
    const boot = () =>
      bootHost({ stateDir, runtimeRoot: root, enrolledWorkload: true });
    let workload = await boot();
    const hostKey = workload.hostState.hostKey;
    const socketPath = join(root, "ipc.sock");
    const ipc = createIpc((socket) =>
      workload.app.server.emit("connection", socket),
    );
    const directory = join(root, "connector");
    const effectiveOperations = [
      ...repositoryReadOperations,
      "manageProjectRemotes",
      "disposeProjectCheckout",
      "runProjectSetup",
      "project.dependency-setup.v1",
      "persistProjectConfig",
      "pushProjectConfig",
      "inspectRegistrationSource",
      "transferProjectWindow",
      "getProjectOperationReceipt",
      "settleProjectOperation",
      "retireProjectOperation",
      "project.managed-git.v1",
      "project.remote-source.v1",
      "capacity.local-claims.v1",
      "delivery.https-poll.ledger.v1",
    ];
    const serverTime = new Date().toISOString();
    const queued: ExecutionHostControlCommand[] = [];
    const replies = new Map<
      string,
      (result: ExecutionHostReadResult) => void
    >();
    let window: TransferWindow | undefined;
    let body: Buffer | undefined;
    let configBytes: Buffer | undefined;
    let poll: Promise<void> | undefined;
    let connector: WebSocket | undefined;
    let manager: WebSocket | undefined;
    let ws: WebSocketServer | undefined;
    function accept(value: unknown) {
      const reply = readWssReply(value);
      replies.get(reply.correlationId)?.(reply.payload.result);
      replies.delete(reply.correlationId);
    }
    async function exchange(
      payload: ProjectControl | RepositoryRead,
    ): Promise<ExecutionHostReadResult> {
      const correlationId =
        payload.operation === "transferProjectWindow"
          ? payload.arguments[0].correlationId
          : randomUUID();
      const frame = {
        ...scope,
        correlationId,
        kind: "command" as const,
        payload,
      };
      return new Promise<ExecutionHostReadResult>((resolve, reject) => {
        const timeout = setTimeout(() => {
          replies.delete(correlationId);
          reject(new Error("Missing " + payload.operation + " reply"));
        }, 5500);
        replies.set(correlationId, (response) => {
          clearTimeout(timeout);
          resolve(response);
        });
        if (manager) manager.send(JSON.stringify(frame));
        else queued.push(frame);
      });
    }

    const repo = join(root, "source.git");
    git("init", "-q", "-b", "main", repo);
    await writeFile(join(repo, "manifest"), "verified");
    await writeFile(join(repo, "empty"), "");
    git("-C", repo, "add", "manifest", "empty");
    git(
      "-C",
      repo,
      "-c",
      "user.name=Fixture",
      "-c",
      "user.email=test@example.test",
      "commit",
      "-qm",
      "fixture",
    );
    const expectedHead = git("-C", repo, "rev-parse", "HEAD");
    execFileSync(
      "openssl",
      [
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
      ],
      { stdio: "ignore" },
    );
    let posts = 0;
    let fetches = 0;
    const server = createServer(
      { key: await readFile(key), cert: await readFile(cert) },
      async (req, res) => {
        const url = new URL(req.url ?? "/", "https://127.0.0.1");

        if (url.pathname.endsWith("/info/refs")) fetches++;
        const chunks: Buffer[] = [];
        for await (const chunk of req) chunks.push(chunk);
        if (url.pathname === deliveryRequestPaths.receive) {
          const { pollNonce } = JSON.parse(Buffer.concat(chunks).toString());
          if (queued.length)
            res.end(JSON.stringify({ pollNonce, frames: queued.splice(0) }));
          else setTimeout(() => res.writeHead(204).end(), 20);
          return;
        }
        if (url.pathname === deliveryRequestPaths.send) {
          const { frames } = JSON.parse(Buffer.concat(chunks).toString());
          for (const frame of frames) accept(frame);
          res.writeHead(204).end();
          return;
        }
        if (window && url.pathname === projectTransferPath(window.ticketId)) {
          if (
            window.direction === "toHost" &&
            configBytes &&
            req.method === "GET" &&
            validProjectTransferAuthorization(
              window,
              publicKey,
              req.headers.authorization ?? null,
            )
          ) {
            res
              .writeHead(200, {
                "content-digest": objectDigest(window.sha256),
                "content-length": configBytes.length,
                "content-type": "application/octet-stream",
              })
              .end(configBytes);
            return;
          }
          if (
            !validProjectTransferAuthorization(
              window,
              publicKey,
              req.headers.authorization ?? null,
            ) ||
            req.headers["content-digest"] !== objectDigest(window.sha256) ||
            req.method !== "PUT"
          ) {
            res.writeHead(403).end();
            return;
          }
          body = Buffer.concat(chunks);
          res.writeHead(204).end();
          return;
        }
        if (req.method === "POST") posts++;
        const response = execFileSync("git", ["http-backend"], {
          input: Buffer.concat(chunks),
          env: {
            ...process.env,
            GIT_HTTP_EXPORT_ALL: "1",
            GIT_PROJECT_ROOT: root,
            PATH_INFO: url.pathname,
            REQUEST_METHOD: req.method,
            QUERY_STRING: url.search.slice(1),
            CONTENT_TYPE: req.headers["content-type"],
            CONTENT_LENGTH: req.headers["content-length"],
          },
        });
        const end = response.indexOf("\r\n\r\n");
        for (const line of response.subarray(0, end).toString().split("\r\n")) {
          const i = line.indexOf(":");
          res.setHeader(line.slice(0, i), line.slice(i + 1).trim());
        }
        res.end(response.subarray(end + 4));
      },
    );
    try {
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      if (!address || typeof address === "string")
        throw new Error("Expected local TLS listener");
      const origin = "https://127.0.0.1:" + address.port;
      const locator = origin + "/source.git";
      const hostId = "machine-b";
      const instanceId = randomUUID();
      const storeId = workload.hostState.storeId;
      await mkdir(directory, { mode: 0o700 });
      await saveConnectorState(directory, {
        version: 1,
        slots: 1,
        paused: false,
        enrollment: {
          origin,
          instanceId,
          attemptId: randomUUID(),
          invitationDigest: "a".repeat(64),
          hostKey,
          storeId,
          publicKey: "a".repeat(59),
          privateKey: "a".repeat(64),
          credential: {
            instanceId,
            hostId,
            credentialId: randomUUID(),
            credentialGeneration: "1",
          },
        },
      });
      ipc.listen(socketPath);
      await once(ipc, "listening");
      vi.stubEnv("MAISTER_WORKLOAD_SOCKET", socketPath);
      const ca = await readFile(cert, "utf8");
      setDefaultCACertificates([...trust, ca]);
      const active = { ...scope, effectiveOperations, serverTime };
      const admitLocalSlot = createLocalSlotAdmission({
        directory,
        hostId,
        origin,
        active,
        advertisedSlots: 1,
        privateKey,
      });
      if (mode === "wss") {
        ws = new WebSocketServer({ server });
        const connected = once(ws, "connection");
        connector = new WebSocket(origin.replace("https:", "wss:"), { ca });
        bindWorkloadControl(
          connector,
          Promise.resolve(active),
          hostKey,
          { origin, privateKey },
          admitLocalSlot,
        );
        [manager] = (await connected) as [WebSocket];
        manager.on("message", (value) => accept(JSON.parse(value.toString())));
      } else {
        poll = runHttpsControlChannel({
          origin,
          hostKey,
          scope,
          privateKey,
          serverTime,
          heartbeatInterval: 10000,
          effectiveOperations,
          signal: stop.signal,
          admitLocalSlot,
        });
        void poll.catch((error) => {
          stop.abort(error);
        });
      }

      vi.stubEnv("HOME", root);
      git("config", "--file", join(root, ".gitconfig"), "http.sslCAInfo", cert);
      workload.hostState.applyProjectBinding({ ...binding, locator });
      const input = {
        ...fetchClaim(storeId),
        expectedHead,
        targetDigest: projectRemoteTargetDigest(locator, binding.ref),
      };
      const claim = { ...input, requestDigest: projectOperationDigest(input) };
      const command = {
        operation: "manageProjectRemotes",
        arguments: [claim],
      } satisfies ProjectControl;
      const stale = {
        ...input,
        operationId: randomUUID(),
        grantRevision: "999",
      };
      const refused = {
        operation: "manageProjectRemotes",
        arguments: [{ ...stale, requestDigest: projectOperationDigest(stale) }],
      } satisfies ProjectControl;
      const rejected = await exchange(refused);
      expect(rejected).toMatchObject({
        status: 202,
        body: {
          phase: "rejected",
          error: { reason: "project_binding_required" },
        },
      });
      expect(await exchange(refused)).toEqual(rejected);
      expect(fetches).toBe(0);
      // A worker can disappear after claiming delivery, before the command arrives.
      const missing = { ...claim, operationId: randomUUID() };
      missing.requestDigest = projectOperationDigest(missing);
      const lost = projectLookup(missing);
      expect(
        await exchange({
          operation: "getProjectOperationReceipt",
          arguments: [lost],
        }),
      ).toMatchObject({ status: 404 });
      const close = {
        operation: "settleProjectOperation",
        arguments: [
          {
            ...lost,
            purpose: "remote_mutation",
            ownerId: claim.projectId,
            authorityDigest: claim.authorityDigest,
          },
        ],
      } satisfies ProjectControl;
      const absent = await exchange(close);
      expect(absent).toMatchObject({
        status: 200,
        body: {
          phase: "rejected",
          error: {
            status: 503,
            code: "EXECUTOR_UNAVAILABLE",
            reason: "source_unavailable",
          },
        },
      });
      await workload.stop();
      workload = await boot();
      expect(await exchange(close)).toEqual(absent);
      expect(
        await exchange({
          operation: "manageProjectRemotes",
          arguments: [missing],
        }),
      ).toEqual({ status: 202, body: absent.body });
      expect(fetches).toBe(0);
      // Simulate a workload loss after the writer reservation, before mkdir.
      const accepted = workload.hostState.projectOperations.acceptFetch(claim);
      if (accepted.kind !== "execute") throw new Error("Expected a new writer");
      await workload.stop();
      workload = await boot();
      expect(
        await exchange({
          operation: "getProjectOperationReceipt",
          arguments: [projectLookup(claim)],
        }),
      ).toMatchObject({ status: 200, body: { phase: "accepted" } });
      const first = await exchange(command);
      expect(first).toMatchObject({
        status: 202,
        body: { phase: "completed" },
      });
      const reply = readProjectReceipt(first.body);
      if (reply.phase !== "completed")
        throw new Error("Missing completed result");
      expect(fetches).toBe(1);
      expect(posts).toBeGreaterThan(0);
      const roundTrips = posts;
      const pending = {
        intentId: randomUUID(),
        actorId: "admin",
        hostId,
        storeId,
        operationId: randomUUID(),
        authorityDigest: "f".repeat(64),
        previewRevision: 1,
        consentEpoch: 1,
        deadline: new Date(Date.now() + 60_000).toISOString(),
        locator,
        step: "preview" as const,
      };
      const inspection = {
        ...pending,
        requestDigest: discoveryDigest(pending),
      };
      expect(
        workload.hostState.projectOperations.acceptInspection(inspection),
      ).toBeNull();
      await workload.stop();
      workload = await boot();
      expect(
        await exchange({
          operation: "getProjectOperationReceipt",
          arguments: [projectLookup(inspection)],
        }),
      ).toMatchObject({
        status: 200,
        body: { phase: "rejected", error: { reason: "source_unavailable" } },
      });
      const key = projectLookup(claim);
      expect(
        await exchange({
          operation: "getProjectOperationReceipt",
          arguments: [key],
        }),
      ).toEqual({ status: 200, body: reply });
      expect(await exchange(command)).toEqual(first);
      window = {
        ...scope,
        ticketId: randomUUID(),
        objectId: reply.result.objectId,
        hostId,
        storeId,
        correlationId: randomUUID(),
        direction: "fromHost",
        offset: 0,
        length: reply.result.byteLength,
        sha256: reply.result.sha256,
        expiresAt: new Date(Date.now() + 25000).toISOString(),
      };
      expect(
        await exchange({
          operation: "transferProjectWindow",
          arguments: [window],
        }),
      ).toEqual({ status: 204, body: null });
      expect(JSON.parse(Buffer.from(body ?? []).toString())).toMatchObject({
        head: expectedHead,
        observed: expectedHead,
      });
      expect(
        await exchange({
          operation: "retireProjectOperation",
          arguments: [{ ...key, appliedDigest: projectReceiptDigest(reply) }],
        }),
      ).toMatchObject({ status: 200, body: { phase: "retired" } });
      await expect(
        readFile(join(stateDir, "project-results", reply.result.objectId)),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(fetches).toBe(1);
      expect(posts).toBe(roundTrips);
      using db = new DatabaseSync(join(root, "host", HOST_STATE_FILE));
      const path = db
        .prepare("SELECT real_path FROM managed_project_checkouts")
        .get()?.real_path;
      if (typeof path !== "string") throw new Error("Missing checkout");
      expect(await readFile(join(path, "manifest"), "utf8")).toBe("verified");
      expect(git("-C", path, "rev-parse", "HEAD")).toBe(expectedHead);
      const inspect = async (intentId: string) => {
        const scope = {
          intentId,
          actorId: "admin",
          hostId,
          storeId,
          operationId: randomUUID(),
          authorityDigest: "a".repeat(64),
          previewRevision: 1,
          consentEpoch: 1,
          deadline: new Date(Date.now() + 60_000).toISOString(),
          locator,
          step: "preview" as const,
        };
        const request = { ...scope, requestDigest: discoveryDigest(scope) };
        const control = {
          operation: "inspectRegistrationSource",
          arguments: [request],
        } satisfies ProjectControl;
        const first = await exchange(control);
        const settled = fetches;
        expect(await exchange(control)).toEqual(first);
        expect(fetches).toBe(settled);
        return first;
      };
      // ls-remote's HEAD pattern also matches additional refs ending in /HEAD.
      git("-C", repo, "update-ref", "refs/heads/test/HEAD", expectedHead);
      expect(await inspect(randomUUID())).toMatchObject({
        status: 200,
        body: {
          commit: expectedHead,
          ref: "refs/heads/main",
          manifestState: "absent",
        },
      });
      const commitManifest = () => {
        git("-C", repo, "add", "maister.yaml");
        git(
          "-C",
          repo,
          "-c",
          "user.name=Fixture",
          "-c",
          "user.email=test@example.test",
          "commit",
          "-qm",
          "manifest",
        );
      };
      const yaml = "schemaVersion: 2\nproject:\n  name: Fixture\n";
      await writeFile(join(repo, "maister.yaml"), yaml);
      commitManifest();
      expect(await inspect(randomUUID())).toMatchObject({
        status: 200,
        body: {
          manifestState: "present",
          manifest: { byteLength: Buffer.byteLength(yaml) },
        },
      });
      await rm(join(repo, "maister.yaml"));
      await symlink("manifest", join(repo, "maister.yaml"));
      commitManifest();
      expect(await inspect(randomUUID())).toMatchObject({
        status: 422,
        body: { reason: "source_manifest_invalid" },
      });
      await rm(join(repo, "maister.yaml"));
      await writeFile(join(repo, "maister.yaml"), Buffer.alloc(1_048_577));
      commitManifest();
      expect(await inspect(randomUUID())).toMatchObject({
        status: 413,
        body: { reason: "source_limit_exceeded" },
      });
      const selection = {
        projectId: binding.projectId,
        hostId,
        storeId,
        grantRevision: binding.revision,
        sourceRevision: binding.sourceRevision,
        ref: binding.ref,
        commit: expectedHead,
      };
      const browse = async (request: RepositoryRead) => {
        const response = await exchange(request);

        expect(response.status).toBe(200);

        return response.body;
      };
      const download = async (piece: {
        objectId: string;
        sha256: string;
        ticketId?: string;
        offset?: number;
        length?: number;
        byteLength: number;
      }) => {
        window = {
          ...scope,
          ticketId: piece.ticketId ?? randomUUID(),
          objectId: piece.objectId,
          hostId,
          storeId,
          correlationId: randomUUID(),
          direction: "fromHost",
          offset: piece.offset ?? 0,
          length: piece.length ?? piece.byteLength,
          sha256: piece.sha256,
          expiresAt: new Date(Date.now() + 25000).toISOString(),
        };
        body = undefined;
        expect(
          await exchange({
            operation: "transferProjectWindow",
            arguments: [window],
          }),
        ).toEqual({ status: 204, body: null });
        if (!body) throw new Error("Missing repository bytes");

        return Buffer.from(body);
      };
      const page = async (read: RepositoryRead) => {
        const parsed = readRepositoryPage(await browse(read));

        expect(parsed.commit).toBe(expectedHead);

        return JSON.parse((await download(parsed.entries)).toString());
      };

      git("-C", repo, "tag", "release", expectedHead);
      expect(
        await page({
          operation: "listRepositoryTree",
          arguments: ["admin", selection],
        }),
      ).toContainEqual(
        expect.objectContaining({ name: "manifest", kind: "blob" }),
      );
      expect(
        await page({
          operation: "listRepositoryTree",
          arguments: ["admin", { ...selection, view: "tags" }],
        }),
      ).toContainEqual({ name: "release", commit: expectedHead });
      expect(
        await page({
          operation: "readRepositoryHistory",
          arguments: ["admin", selection],
        }),
      ).toContainEqual(expect.objectContaining({ commit: expectedHead }));
      expect(
        await page({
          operation: "readRepositoryDiff",
          arguments: ["admin", { ...selection, base: expectedHead }],
        }),
      ).toEqual([]);
      // T12-4: colon-containing filenames and non-UTF-8 commit subjects/patches must not 403.
      const latin1Blob = execFileSync("git", ["-C", repo, "hash-object", "-w", "--stdin"], {
        input: Buffer.from([0x63, 0x61, 0x66, 0xe9, 0x0a]),
        encoding: "utf8",
      }).trim();
      const latin1Tree = execFileSync("git", ["-C", repo, "mktree"], {
        input: `100644 blob ${latin1Blob}\ttime:01.txt\n`,
        encoding: "utf8",
      }).trim();
      const latin1Commit = execFileSync(
        "git",
        ["-C", repo, "commit-tree", latin1Tree, "-p", expectedHead],
        {
          input: Buffer.from([0x72, 0x65, 0x6c, 0x65, 0x61, 0x73, 0x65, 0x20, 0xff, 0xfe, 0x0a]),
          encoding: "utf8",
          env: {
            ...process.env,
            GIT_AUTHOR_NAME: "Test",
            GIT_AUTHOR_EMAIL: "test@example.com",
            GIT_COMMITTER_NAME: "Test",
            GIT_COMMITTER_EMAIL: "test@example.com",
          },
        },
      ).trim();
      git("-C", repo, "update-ref", "refs/heads/colon-latin1", latin1Commit);
      const latin1Selection = {
        ...selection,
        ref: "refs/heads/colon-latin1",
        commit: latin1Commit,
      };
      const latin1Page = async (read: RepositoryRead) => {
        const parsed = readRepositoryPage(await browse(read));
        expect(parsed.commit).toBe(latin1Commit);
        return JSON.parse((await download(parsed.entries)).toString());
      };
      expect(
        await latin1Page({
          operation: "listRepositoryTree",
          arguments: ["admin", latin1Selection],
        }),
      ).toContainEqual(
        expect.objectContaining({ name: "time:01.txt", kind: "blob" }),
      );
      expect(
        await latin1Page({
          operation: "readRepositoryHistory",
          arguments: ["admin", latin1Selection],
        }),
      ).toContainEqual(
        expect.objectContaining({
          commit: latin1Commit,
          subject: expect.stringContaining("release"),
        }),
      );
      expect(
        await latin1Page({
          operation: "readRepositoryDiff",
          arguments: ["admin", { ...latin1Selection, base: expectedHead }],
        }),
      ).toContainEqual(
        expect.objectContaining({ path: "time:01.txt" }),
      );
      const file = { ...selection, path: "manifest", offset: 0, size: 3 };
      const blob = (query: RepositoryBlob) =>
        exchange({
          operation: "readRepositoryBlob",
          arguments: ["admin", query],
        });
      const empty = readRepositoryRange(
        (await blob({ ...file, path: "empty" })).body,
      );
      expect(empty.byteLength).toBe(0);
      expect(empty.ticketId).toBeUndefined();
      const firstPart = readRepositoryRange((await blob(file)).body);

      expect((await download(firstPart)).toString()).toBe("ver");
      const { representation, etag, generation, objectId, byteLength } =
        firstPart;
      const rest = {
        ...file,
        representation,
        etag,
        generation,
        objectId,
        byteLength,
        offset: 3,
        size: 8,
      };

      const accessRevoked = {
        status: 403,
        body: {
          status: 403,
          code: "UNAUTHORIZED",
          reason: "source_access_revoked",
        },
      };
      expect(
        await blob({ ...rest, projectId: "another-project" }),
      ).toEqual(accessRevoked);
      expect(await blob({ ...rest, etag: "other" })).toEqual(accessRevoked);
      expect(await blob({ ...rest, offset: 4 })).toEqual(accessRevoked);
      expect(
        (
          await download(readRepositoryRange((await blob(rest)).body))
        ).toString(),
      ).toBe("ified");
      const linked = {
        ...file,
        path: "maister.yaml",
        commit: git("-C", repo, "rev-parse", "HEAD~"),
      };

      expect(await blob(linked)).toEqual(accessRevoked);
      expect(
        await blob({ ...file, commit: "f".repeat(40) }),
      ).toEqual(accessRevoked);
      expect(
        await blob({ ...file, grantRevision: "7" }),
      ).toEqual(accessRevoked);
      expect(
        await exchange({
          operation: "listRepositoryTree",
          arguments: ["admin", { ...selection, cursor: "foreign" }],
        }),
      ).toEqual(accessRevoked);
      let writerFence = 1;
      const manage = async (change: RemoteChange) => {
        const payload = {
          ...input,
          operationId: randomUUID(),
          decisionId: randomUUID(),
          fence: ++writerFence,
          action: change.action,
          remoteId: change.remoteId,
          expectedHead: change.expectedHead,
          ...("locator" in change ? { locator: change.locator } : {}),
          ...("upstream" in change ? { upstream: change.upstream } : {}),
          ...("snapshot" in change ? { snapshot: change.snapshot } : {}),
          targetDigest: managedRemoteDigest(locator, binding.ref, change),
        };
        const request = readProjectMutation({
          ...payload,
          requestDigest: projectOperationDigest(payload),
        });
        const envelope = {
          operation: "manageProjectRemotes",
          arguments: [request],
        } satisfies ProjectControl;
        if (
          change.action === "push" &&
          git("-C", repo, "rev-parse", "HEAD") === local
        ) {
          const receipts = workload.hostState.projectOperations;
          expect(receipts.acceptFetch(request).kind).toBe("execute");
          // The peer has the commit but the workload lost its local completion.
          receipts.markIndeterminate(request);
        }
        let result = await exchange(envelope);
        if (
          ["add", "replace", "remove", "upstream", "pull"].includes(
            change.action,
          ) &&
          readProjectReceipt(result.body).phase === "completed"
        ) {
          await workload.stop();
          db.prepare(
            "UPDATE non_run_command_receipts SET phase='indeterminate',result_json=NULL WHERE operation_id=?",
          ).run(request.operationId);
          db.prepare(
            "UPDATE managed_project_checkouts SET writer_claim_id=? WHERE real_path=?",
          ).run(request.operationId, path);
          workload = await boot();
          const traffic = [fetches, posts];
          result = await exchange(envelope);
          expect(result).toMatchObject({
            status: 202,
            body: { phase: "completed" },
          });
          expect([fetches, posts]).toEqual(traffic);
        }
        expect(await exchange(envelope)).toEqual(result);
        expect(result.status).toBe(202);
        const receipt = readProjectReceipt(result.body);
        if (receipt.phase !== "completed") return receipt;
        const bytes = await download(receipt.result);
        if (change.action === "inspect")
          await exchange({
            operation: "retireProjectOperation",
            arguments: [
              {
                ...projectLookup(request),
                appliedDigest: projectReceiptDigest(receipt),
              },
            ],
          });
        return JSON.parse(bytes.toString("utf8"));
      };
      const preview = await manage({
        action: "inspect",
        remoteId: "origin",
        expectedHead,
      });
      expect(preview).toMatchObject({
        head: expectedHead,
        remotes: [{ name: "origin" }],
      });
      expect(JSON.stringify(preview)).not.toContain(locator);
      const mirror = origin + "/mirror.git";
      const added = await manage({
        action: "add",
        remoteId: "mirror",
        expectedHead: null,
        snapshot: preview.snapshot,
        locator: mirror,
      });
      expect(added.remotes.map(({ name }: { name: string }) => name)).toEqual([
        "mirror",
        "origin",
      ]);
      expect(
        await manage({
          action: "remove",
          remoteId: "mirror",
          expectedHead,
          snapshot: preview.snapshot,
        }),
      ).toMatchObject({
        phase: "rejected",
        error: {
          status: 409,
          code: "CONFLICT",
          reason: "non_run_operation_conflict",
        },
      });
      const replaced = await manage({
        action: "replace",
        remoteId: "mirror",
        expectedHead,
        snapshot: added.snapshot,
        locator,
      });
      expect(git("-C", path, "remote", "get-url", "mirror")).toBe(locator);
      const removed = await manage({
        action: "remove",
        remoteId: "mirror",
        expectedHead,
        snapshot: replaced.snapshot,
      });
      expect(git("-C", path, "remote")).toBe("origin");
      git("-C", path, "branch", "-m", "elsewhere");
      expect(
        await manage({
          action: "add",
          remoteId: "mirror",
          expectedHead: null,
          snapshot: removed.snapshot,
          locator: mirror,
        }),
      ).toMatchObject({
        phase: "rejected",
        error: {
          status: 409,
          code: "CONFLICT",
          reason: "non_run_operation_conflict",
        },
      });
      git("-C", path, "branch", "-m", "main");
      const observed = git("-C", repo, "rev-parse", "HEAD");
      const refreshed = await manage({
        action: "fetch",
        remoteId: "origin",
        expectedHead: observed,
        snapshot: removed.snapshot,
      });
      expect(refreshed.head).toBe(expectedHead);
      const tracking = await manage({
        action: "upstream",
        remoteId: "origin",
        upstream: binding.ref,
        expectedHead: observed,
        snapshot: refreshed.snapshot,
      });
      expect(tracking.upstream).toBe("refs/remotes/origin/main");
      const pulled = await manage({
        action: "pull",
        remoteId: "origin",
        expectedHead: observed,
        snapshot: tracking.snapshot,
      });
      expect(pulled.head).toBe(observed);
      expect(git("-C", path, "rev-parse", "HEAD")).toBe(observed);
      git("-C", repo, "config", "http.receivepack", "true");
      git("-C", repo, "config", "receive.denyCurrentBranch", "updateInstead");
      git(
        "-C",
        path,
        "-c",
        "user.name=Fixture",
        "-c",
        "user.email=test@example.test",
        "commit",
        "--allow-empty",
        "-qm",
        "outbound",
      );
      let local = git("-C", path, "rev-parse", "HEAD");
      const beforePush = await manage({
        action: "inspect",
        remoteId: "origin",
        expectedHead: local,
      });
      const pushed = await manage({
        action: "push",
        remoteId: "origin",
        expectedHead: observed,
        snapshot: beforePush.snapshot,
      });
      expect(pushed.observed).toBe(local);
      expect(git("-C", repo, "rev-parse", "HEAD")).toBe(local);
      const confirmedPosts = posts;
      expect(
        await manage({
          action: "push",
          remoteId: "origin",
          expectedHead: observed,
          snapshot: beforePush.snapshot,
        }),
      ).toMatchObject({ observed: local });
      expect(posts).toBe(confirmedPosts);
      const configReview = await manage({
        action: "inspect",
        remoteId: "origin",
        expectedHead: local,
      });
      const proposed = Buffer.from(
        "schemaVersion: 2\nproject: {name: Reviewed}\n",
      );
      const projection = {
        sha256: createHash("sha256").update(proposed).digest("hex"),
        byteLength: proposed.length,
      };
      const configScope = () => ({
        operationId: randomUUID(),
        hostId,
        storeId,
        projectId: claim.projectId,
        authorityDigest: claim.authorityDigest,
        deadline: claim.deadline,
        grantRevision: claim.grantRevision,
        sourceRevision: claim.sourceRevision,
        checkoutGeneration: claim.checkoutGeneration,
        fence: ++writerFence,
      });
      const upload = async (operationId: string, input = proposed) => {
        configBytes = input;
        window = {
          ...scope,
          ticketId: randomUUID(),
          objectId: operationId,
          hostId,
          storeId,
          correlationId: randomUUID(),
          direction: "toHost",
          offset: 0,
          length: input.length,
          sha256: createHash("sha256").update(input).digest("hex"),
          expiresAt: new Date(Date.now() + 25000).toISOString(),
        };
        expect(
          await exchange({
            operation: "transferProjectWindow",
            arguments: [window],
          }),
        ).toEqual({ status: 204, body: null });
      };
      const witness = join(root, "setup-witness");
      const script = Buffer.from("cat peer.txt >> '" + witness + "'\n");
      const setup = async (program: Buffer) => {
        const content = Buffer.from(
          JSON.stringify([
            {
              path: "setup.sh",
              bytes: program.toString("base64"),
              executable: false,
            },
            {
              path: "peer.txt",
              bytes: Buffer.from("prepared").toString("base64"),
              executable: false,
            },
          ]),
        );
        const operationId = randomUUID();
        const scope = {
          operationId,
          projectId: claim.projectId,
          authorityDigest: claim.authorityDigest,
          storeId,
          hostId,
          grantRevision: claim.grantRevision,
          sourceRevision: claim.sourceRevision,
          trustRevision: 1,
          installGeneration: 1,
          deadline: claim.deadline,
          packageId: "package",
          memberId: "member",
          memberRef: "cap",
          physicalKey: setupResourceKey(claim.projectId, "cap"),
          runnerDigest: "c".repeat(64),
          projection: {
            objectId: operationId,
            byteLength: content.length,
            sha256: createHash("sha256").update(content).digest("hex"),
          },
          scriptDigest: createHash("sha256").update(program).digest("hex"),
        };
        const request = { ...scope, materialKey: setupMaterialKey(scope) };
        await upload(operationId, content);
        return {
          operation: "runProjectSetup",
          arguments: [
            { ...request, requestDigest: setupOperationDigest(request) },
          ],
        } satisfies ProjectControl;
      };
      const initialSetup = await setup(script);
      expect(
        permitsExecutionHostControl(
          effectiveOperations.filter(
            (method) => method !== "project.dependency-setup.v1",
          ),
          initialSetup,
        ),
      ).toBe(false);
      expect(
        permitsExecutionHostControl(
          effectiveOperations.filter(
            (method) => method !== "project.managed-git.v1",
          ),
          initialSetup,
        ),
      ).toBe(true);
      const original = initialSetup.arguments[0];
      const prepareOnFreshStore = async (hostId: string) => {
        const dir = await mkdtemp(join(root, "setup-store-"));
        const fresh = openHostState({ stateDir: dir });
        try {
          fresh.applyProjectBinding({ ...binding, locator });
          const operationId = randomUUID();
          const target = {
            ...original,
            operationId,
            projection: { ...original.projection, objectId: operationId },
            hostId,
            storeId: fresh.storeId,
          };
          const command = { ...target, materialKey: setupMaterialKey(target) };
          expect(command.materialKey).not.toBe(original.materialKey);
          await stageProjectInput(
            fresh.stateDirReal!,
            command.projection,
            await readProjectInput(
              workload.hostState.stateDirReal!,
              original.projection,
            ),
          );
          const result = await applyProjectSetup(fresh, {
            ...command,
            requestDigest: setupOperationDigest(command),
          });
          expect(result.phase).toBe("completed");
        } finally {
          fresh.close();
        }
      };
      const [setupReply] = await Promise.all([
        exchange(initialSetup),
        prepareOnFreshStore("machine-c"),
      ]);
      expect(await readFile(witness, "utf8")).toBe("preparedprepared");
      await prepareOnFreshStore(original.hostId);
      expect(setupReply).toMatchObject({
        status: 202,
        body: { phase: "completed" },
      });
      expect(await exchange(initialSetup)).toEqual(setupReply);
      // Crash after persisting success, before clearing the physical writer.
      const writer = join(
        workload.hostState.stateDirReal!,
        "dependency-setups",
        original.physicalKey,
        "running",
      );
      await writeFile(writer, JSON.stringify(original), {
        flag: "wx",
        mode: 0o600,
      });
      await workload.stop();
      workload = await boot();
      expect(await exchange(await setup(script))).toMatchObject({
        status: 202,
        body: { phase: "completed" },
      });
      const prepared = "prepared".repeat(3);
      expect(await readFile(witness, "utf8")).toBe(prepared);
      const replacement = { ...original, storeId: randomUUID() };
      expect(setupMaterialKey(replacement)).not.toBe(original.materialKey);
      expect(setupMaterialKey({ ...original, hostId: randomUUID() })).not.toBe(
        original.materialKey,
      );
      expect(() =>
        workload.hostState.projectOperations.lookup(replacement),
      ).toThrow("Different project operation store");

      const crashed = await setup(
        Buffer.from("echo crash >> '" + witness + "'\nkill -KILL $$\n"),
      );
      const failed = await exchange(crashed);
      expect(failed).toMatchObject({
        status: 202,
        body: {
          phase: "rejected",
          error: {
            status: 409,
            code: "PRECONDITION",
            reason: "host_setup_unverified",
          },
        },
      });
      expect(await exchange(crashed)).toEqual(failed);
      expect(await readFile(witness, "utf8")).toBe(prepared + "crash\n");

      // Lose the SQLite commit after the changed script durably wrote its marker.
      const interrupted = await setup(
        Buffer.from("echo changed >> '" + witness + "'\n"),
      );
      const lostCommit = vi
        .spyOn(workload.hostState.projectOperations, "complete")
        .mockImplementationOnce(() => {
          throw new Error("interrupted setup commit");
        });
      await expect(
        applyProjectSetup(workload.hostState, interrupted.arguments[0]),
      ).rejects.toThrow("interrupted setup commit");
      lostCommit.mockRestore();
      await workload.stop();
      workload = await boot();
      expect(
        await applyProjectSetup(workload.hostState, interrupted.arguments[0]),
      ).toMatchObject({ phase: "indeterminate" });
      const staleSetup = await setup(script);
      await expect(
        applyProjectSetup(workload.hostState, staleSetup.arguments[0]),
      ).rejects.toThrow("Unresolved dependency setup");
      expect(await readFile(witness, "utf8")).toBe(
        prepared + "crash\nchanged\n",
      );
      const configEnvelope = () => {
        const writer = configScope();
        const payload = {
          ...writer,
          expectedHead: local,
          configRevision: 2,
          indexDigest: configReview.indexDigest,
          projection: { ...projection, objectId: writer.operationId },
        };
        return {
          operation: "persistProjectConfig",
          arguments: [
            { ...payload, requestDigest: configOperationDigest(payload) },
          ],
        } satisfies ProjectControl;
      };
      await writeFile(join(path, "another"), "other");
      git("-C", path, "add", "another");
      const outdated = configEnvelope();
      await upload(outdated.arguments[0].operationId);
      expect(await exchange(outdated)).toMatchObject({
        status: 202,
        body: {
          phase: "rejected",
          error: {
            status: 409,
            code: "CONFLICT",
            reason: "non_run_operation_conflict",
          },
        },
      });
      expect(git("-C", path, "rev-parse", "HEAD")).toBe(local);
      git("-C", path, "restore", "--staged", "another");
      await rm(join(path, "another"));
      const commit = configEnvelope();
      const writeId = commit.arguments[0].operationId;
      await upload(writeId);
      await upload(writeId);
      const commitReply = await exchange(commit);
      expect(commitReply).toMatchObject({
        status: 202,
        body: { phase: "completed" },
      });
      const configSha = git("-C", path, "rev-parse", "HEAD");
      expect(git("-C", path, "rev-parse", "HEAD^")).toBe(local);
      expect(await readFile(join(path, "maister.yaml"))).toEqual(proposed);
      expect(git("-C", path, "status", "--porcelain")).toBe("");
      expect(git("-C", repo, "rev-parse", "HEAD")).toBe(local);
      await workload.stop();
      // Restore the durable state immediately after update-ref, before receipt settlement.
      db.prepare(
        "UPDATE non_run_command_receipts SET phase='indeterminate',result_json=NULL WHERE operation_id=?",
      ).run(writeId);
      db.prepare(
        "UPDATE managed_project_checkouts SET writer_claim_id=? WHERE real_path=?",
      ).run(writeId, path);
      workload = await boot();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(
        new Date(Date.parse(commit.arguments[0].deadline) + 5000),
      );
      const resumed = await exchange({
        operation: "settleProjectOperation",
        arguments: [
          {
            ...projectLookup(commit.arguments[0]),
            purpose: "config_commit",
            ownerId: claim.projectId,
            authorityDigest: claim.authorityDigest,
          },
        ],
      });
      vi.useRealTimers();
      expect(resumed.status).toBe(200);
      expect((await exchange(commit)).body).toEqual(resumed.body);
      const recovered = readProjectReceipt(resumed.body);
      if (recovered.phase !== "completed")
        throw new Error("Missing recovered config commit");
      expect(
        JSON.parse((await download(recovered.result)).toString()),
      ).toMatchObject({ commit: configSha });
      const inputFile = join(stateDir, "project-inputs", writeId);
      expect(await readFile(inputFile)).toEqual(proposed);
      const ack = {
        ...projectLookup(commit.arguments[0]),
        appliedDigest: projectReceiptDigest(recovered),
      };
      for (let retry = 0; retry < 2; retry++) {
        expect(
          await exchange({
            operation: "retireProjectOperation",
            arguments: [ack],
          }),
        ).toMatchObject({ status: 200, body: { phase: "retired" } });
        await expect(readFile(inputFile)).rejects.toMatchObject({
          code: "ENOENT",
        });
      }
      expect(git("-C", path, "rev-parse", "HEAD")).toBe(configSha);
      const publishConfig = {
        ...configScope(),
        commit: configSha,
        expectedRemote: local,
        ref: binding.ref,
        destinationDigest: configDestinationDigest(locator, binding.ref),
        decisionId: randomUUID(),
      };
      const pushConfig = {
        operation: "pushProjectConfig",
        arguments: [
          {
            ...publishConfig,
            requestDigest: configOperationDigest(publishConfig),
          },
        ],
      } satisfies ProjectControl;
      const publishedConfig = await exchange(pushConfig);
      expect(publishedConfig).toMatchObject({
        status: 202,
        body: { phase: "completed" },
      });
      expect(await exchange(pushConfig)).toEqual(publishedConfig);
      const publishedPosts = posts;
      await workload.stop();
      db.prepare(
        "UPDATE non_run_command_receipts SET phase='accepted',result_json=NULL WHERE operation_id=?",
      ).run(publishConfig.operationId);
      db.prepare(
        "UPDATE managed_project_checkouts SET writer_claim_id=? WHERE real_path=?",
      ).run(publishConfig.operationId, path);
      workload = await boot();
      vi.useFakeTimers({ toFake: ["Date"] });
      vi.setSystemTime(new Date(Date.parse(publishConfig.deadline) + 5000));
      const recoveredPush = await exchange({
        operation: "settleProjectOperation",
        arguments: [
          {
            ...projectLookup(pushConfig.arguments[0]),
            purpose: "config_push",
            ownerId: claim.projectId,
            authorityDigest: claim.authorityDigest,
          },
        ],
      });
      vi.useRealTimers();
      expect(recoveredPush).toMatchObject({
        status: 200,
        body: { phase: "completed" },
      });
      expect(posts).toBe(publishedPosts);
      expect(git("-C", repo, "rev-parse", "HEAD")).toBe(configSha);
      local = configSha;
      const finalFetches = fetches,
        finalPosts = posts;
      git(
        "config",
        "--file",
        join(root, ".gitconfig"),
        "url.file:///unapproved/.insteadOf",
        locator,
      );
      const next = {
        ...claim,
        operationId: randomUUID(),
        fence: ++writerFence,
      };
      const changed = await acquireManagedCheckout(workload.hostState, {
        ...next,
        requestDigest: projectOperationDigest(next),
      });
      expect(changed).toMatchObject({
        phase: "rejected",
        error: { reason: "source_locator_unapproved" },
      });
      expect(await inspect(randomUUID())).toMatchObject({
        status: 422,
        body: { reason: "source_locator_unapproved" },
      });
      expect(fetches).toBe(finalFetches);
      expect(posts).toBe(finalPosts);
      git(
        "config",
        "--file",
        join(root, ".gitconfig"),
        "--unset",
        "url.file:///unapproved/.insteadOf",
      );
      const inspectOrigin = () =>
        manage({ action: "inspect", remoteId: "origin", expectedHead: local });
      const disposal = (proof: { operationId: string; snapshot: string }) => {
        const payload = {
          operationId: randomUUID(),
          hostId,
          storeId,
          projectId: claim.projectId,
          authorityDigest: claim.authorityDigest,
          deadline: claim.deadline,
          grantRevision: claim.grantRevision,
          sourceRevision: claim.sourceRevision,
          checkoutGeneration: claim.checkoutGeneration,
          fence: ++writerFence,
          quiescenceId: proof.operationId,
          preservationDigest: proof.snapshot,
        };
        return {
          operation: "disposeProjectCheckout",
          arguments: [{ ...payload, requestDigest: disposalDigest(payload) }],
        } satisfies ProjectControl;
      };
      const staleRemoval = disposal(await inspectOrigin());
      await writeFile(join(path, "new-file"), "preserve");
      expect(await exchange(staleRemoval)).toMatchObject({
        status: 202,
        body: {
          phase: "rejected",
          error: {
            status: 409,
            code: "CONFLICT",
            reason: "non_run_operation_conflict",
          },
        },
      });
      expect(await readFile(join(path, "new-file"), "utf8")).toBe("preserve");
      await rm(join(path, "new-file"));
      const removal = disposal(await inspectOrigin());
      const receipts = workload.hostState.projectOperations;
      expect(receipts.acceptDisposal(removal.arguments[0]).kind).toBe(
        "execute",
      );
      // Restart after the exclusive rename, before the physical deletion.
      await rename(
        path,
        path + ".retiring-" + removal.arguments[0].operationId,
      );
      receipts.markIndeterminate(removal.arguments[0]);
      await workload.stop();
      workload = await boot();
      const removedCheckout = await exchange(removal);
      expect(removedCheckout).toMatchObject({
        status: 202,
        body: { phase: "completed", result: { byteLength: 0 } },
      });
      expect(await exchange(removal)).toEqual(removedCheckout);
      await expect(readFile(join(path, "manifest"))).rejects.toMatchObject({
        code: "ENOENT",
      });
      expect(
        db
          .prepare(
            "SELECT removed_at, writer_claim_id FROM managed_project_checkouts",
          )
          .get(),
      ).toMatchObject({
        removed_at: expect.any(String),
        writer_claim_id: null,
      });
      expect(git("-C", repo, "rev-parse", "HEAD")).toBe(local);
    } finally {
      stop.abort();
      connector?.terminate();
      manager?.terminate();
      ws?.close();
      server.closeAllConnections();
      server.close();
      await poll?.catch(() => undefined);
      ipc.close();
      await workload.stop();
      vi.useRealTimers();
      vi.unstubAllEnvs();
      setDefaultCACertificates(trust);
      await rm(root, { recursive: true, force: true });
    }
  },
  40000,
);

it("IT-EDGE-RPS-04 refuses unapproved discovery and limits a private receipt lookup to the accepted digest and host", async () => {
  const root = await mkdtemp(join(tmpdir(), "maister-ipc-"));
  const host = await bootHost({ runtimeRoot: root, enrolledWorkload: true });
  const ipc = createIpc((socket) => host.app.server.emit("connection", socket));
  const path = join(root, "ipc.sock");
  ipc.listen(path);
  await once(ipc, "listening");
  vi.stubEnv("MAISTER_WORKLOAD_SOCKET", path);
  try {
    const state = host.hostState;
    const claim = fetchClaim(state.storeId);
    const frame = (operation: string, input: unknown) =>
      readWssCommand({
        kind: "command",
        sessionId: randomUUID(),
        generation: "1",
        correlationId: randomUUID(),
        payload: { operation, arguments: [input] },
      });
    const baseDiscovery = {
      operationId: randomUUID(),
      hostId: claim.hostId,
      storeId: state.storeId,
      intentId: "intent-1",
      actorId: "actor-1",
      previewRevision: 1,
      consentEpoch: 0,
      step: "preview" as const,
      authorityDigest: "f".repeat(64),
      deadline: claim.deadline,
    };
    const discoveryWith = (locator: string) => ({
      ...baseDiscovery,
      locator,
      requestDigest: discoveryDigest({ ...baseDiscovery, locator }),
    });
    expect(() =>
      frame("inspectRegistrationSource", discoveryWith("/private")),
    ).toThrow("Invalid project inspection scope");
    expect(() =>
      frame("inspectRegistrationSource", discoveryWith("file:///tmp/repo.git")),
    ).toThrow("Invalid project inspection scope");
    expect(() =>
      frame(
        "inspectRegistrationSource",
        discoveryWith("https://git.example.test/team/main.git"),
      ),
    ).not.toThrow();
    const unapprovedRemote = {
      ...claim,
      action: "replace" as const,
      remoteId: "mirror",
      expectedHead: claim.expectedHead,
      snapshot: "d".repeat(64),
      locator: "/private",
    };
    expect(() =>
      frame("manageProjectRemotes", {
        ...unapprovedRemote,
        requestDigest: projectOperationDigest(unapprovedRemote),
      }),
    ).toThrow("Invalid managed remote change");
    expect(() =>
      frame("manageProjectRemotes", { ...claim, intentId: "unapproved" }),
    ).toThrow("Invalid project acquisition claim");
    const command = frame("manageProjectRemotes", claim);
    expect(
      permitsExecutionHostControl(["manageProjectRemotes"], command.payload),
    ).toBe(false);
    state.applyProjectBinding(binding);
    state.projectOperations.acceptFetch(claim);
    const lookup = {
      operationId: claim.operationId,
      requestDigest: claim.requestDigest,
      hostId: claim.hostId,
      storeId: claim.storeId,
    };
    const read = async (body: unknown, key: string) => {
      const request = frame("getProjectOperationReceipt", body).payload;
      if (request.operation !== "getProjectOperationReceipt")
        throw new Error("Missing project control");
      return executeWorkloadControl(request, AbortSignal.timeout(3000), key);
    };
    expect(await read(lookup, state.hostKey)).toEqual({
      status: 200,
      body: { ...lookup, phase: "accepted" },
    });
    expect(await read(lookup, "other-host")).toMatchObject({
      status: 409,
      body: { details: { reason: "host_identity_mismatch" } },
    });
    expect(
      await read({ ...lookup, requestDigest: "e".repeat(64) }, state.hostKey),
    ).toEqual({
      status: 409,
      body: {
        status: 409,
        code: "CONFLICT",
        reason: "non_run_operation_conflict",
      },
    });
  } finally {
    const closed = once(ipc, "close");
    ipc.close();
    await closed;
    await host.stop();
    vi.unstubAllEnvs();
    await cleanupRuntimeRoot(root);
  }
});
