import type { Socket } from "node:net";
import type { HostEgressLeaseInput } from "../../src/host-egress-lease";

import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { openHostState } from "../../src/host-state";
import { openHostUnixEgressListener } from "../../src/host-egress-listener";
import { workspaceIsolationKey } from "../../src/isolation-store";
import { captureLinuxPeerVerifier } from "../../src/linux-egress-peer";
import { openLinuxOwnedEgress } from "../../src/linux-owned-egress";

const execute = promisify(execFile);
const linux = process.platform === "linux";

function leaseInput(
  port: number,
  ownerSignal: AbortSignal,
  overrides: Readonly<{
    expiresInMs?: number;
    isCurrent?: HostEgressLeaseInput["isCurrent"];
  }> = {},
): HostEgressLeaseInput {
  const policy = parseEffectiveIsolationPolicy({
    version: 1,
    workspace: "worktree",
    network: "allowlist",
    destinationIds: [],
    serviceIds: ["fixture"],
    toolIds: [],
    mcpIds: [],
    readOnlyRootIds: [],
    writableRootIds: [],
    hardLimits: [],
    limits: {
      timeoutMs: 60_000,
      memoryBytes: 1_073_741_824,
      processes: 16,
      cpuMillicores: 1000,
    },
  });

  return {
    owner: {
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
        target: {
          hostKey: "eh_" + "a".repeat(32),
          storeId: randomUUID(),
          bootId: randomUUID(),
          capabilityDigest: "b".repeat(64),
          workspace: { id: "ws_" + "c".repeat(32), generation: 1 },
        },
        policy,
        policyDigest: isolationPolicyDigest(policy),
        authorityDigest: "d".repeat(64),
        expiresAt: new Date(
          Date.now() + (overrides.expiresInMs ?? 15_000),
        ).toISOString(),
      }),
    },
    ownerSignal,
    isCurrent: overrides.isCurrent ?? (() => true),
    catalogue: {
      destinations: [],
      services: [
        {
          id: "fixture",
          authority: `fixture.linux.test:${port}`,
          address: "127.0.0.1",
        },
      ],
      protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
      protectedAuthorities: ["manager.linux.test:443"],
      reservedLocalPorts: [1],
    },
    async resolve() {
      assert.fail("A pinned fixture service must not resolve DNS");
    },
  };
}

async function openUnixClient(path: string): Promise<Socket> {
  const client = createConnection({ path });

  // Refusal may destroy the socket before the writer completes.
  client.on("error", () => {});
  client.setTimeout(5_000, () => client.destroy());
  await once(client, "connect");

  return client;
}

async function returnedBytes(client: Socket): Promise<string> {
  const response: Buffer[] = [];

  client.on("data", (data: Buffer) => response.push(data));
  await new Promise<void>((resolve) => client.once("close", resolve));

  return Buffer.concat(response).toString("utf8");
}

function connect(authority: string): string {
  return `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n\r\n`;
}

test(
  "Linux Unix CONNECT uses kernel credentials and the exact open cgroup only",
  { skip: !linux },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/mai-egress."));
    const helper = join(root, "peer");
    const source = new URL(
      "../../native/maister-linux-egress-peer.c",
      import.meta.url,
    );
    const owner = new AbortController();
    const originStreams = new Set<Socket>();
    const origin = createServer((connection) => {
      originStreams.add(connection);
      connection.once("close", () => originStreams.delete(connection));
      connection.on("data", (data: Buffer) => connection.write(data));
    });

    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    const address = origin.address();

    assert.ok(address && typeof address !== "string");
    const approved = `fixture.linux.test:${address.port}`;

    try {
      await execute("cc", [
        "-std=c11",
        "-Wall",
        "-Wextra",
        "-Werror",
        source.pathname,
        "-o",
        helper,
      ]);
      const cgroup = /^0::(\/.*)\n$/u.exec(
        await readFile("/proc/self/cgroup", "ascii"),
      );

      assert.ok(cgroup, "A unified cgroup v2 hierarchy is required");
      const scope = await open(
        join("/sys/fs/cgroup", cgroup[1]!),
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      const verifiedBinary = await open(
        helper,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      const unrelated = await open(
        root,
        constants.O_RDONLY | constants.O_DIRECTORY,
      );
      const uid = process.getuid?.();

      assert.ok(
        uid && uid > 0,
        "Run this developer fixture as an unprivileged user",
      );
      const input = leaseInput(address.port, owner.signal);
      // UTF-8 byte length matters even when the JS string fits in sun_path.
      const longName = join(root, "λ".repeat(48));

      assert.ok(longName.length < 108 && Buffer.byteLength(longName) >= 108);
      await assert.rejects(
        openHostUnixEgressListener(
          { ...input, provePeer: async () => false },
          longName,
        ).then(async (unexpected) => unexpected.close()),
        { code: "PRECONDITION" },
      );
      let expected = unrelated.fd;
      let targetUid = uid;
      const decisions: (number | null)[] = [];
      const listener = await openHostUnixEgressListener(
        {
          ...input,
          async provePeer(socket) {
            const proof = spawn("/proc/self/fd/5", [String(targetUid)], {
              stdio: [
                "ignore",
                "ignore",
                "ignore",
                socket,
                expected,
                verifiedBinary.fd,
              ],
              env: {},
            });
            const [code] = await once(proof, "close");

            decisions.push(code);

            return code === 0;
          },
        },
        join(root, "route.sock"),
      );

      try {
        const wrongHierarchy = await openUnixClient(listener.socketPath);
        const wrongHierarchyReply = returnedBytes(wrongHierarchy);

        wrongHierarchy.write(connect(approved));
        assert.equal(await wrongHierarchyReply, "");
        assert.equal(decisions.at(-1), 2);
        assert.equal(originStreams.size, 0);

        expected = scope.fd;
        targetUid++;
        const wrongUid = await openUnixClient(listener.socketPath);
        const wrongUidReply = returnedBytes(wrongUid);

        wrongUid.write(connect(approved));
        assert.equal(await wrongUidReply, "");
        assert.equal(decisions.at(-1), 1);
        assert.equal(originStreams.size, 0);

        targetUid = uid;
        const unapprovedTarget = await openUnixClient(listener.socketPath);
        const unapprovedReply = returnedBytes(unapprovedTarget);

        unapprovedTarget.write(connect("manager.linux.test:443"));
        assert.equal(await unapprovedReply, "");
        assert.equal(decisions.at(-1), 0);
        assert.equal(originStreams.size, 0);

        const granted = await openUnixClient(listener.socketPath);
        const grantedReply = returnedBytes(granted);

        granted.write(connect(approved) + "linux-protected");
        let transcript = "";

        await new Promise<void>((resolve, reject) => {
          granted.once("close", () =>
            reject(new Error("Approved Unix route closed before forwarding")),
          );
          granted.on("data", (data: Buffer) => {
            transcript += data.toString("utf8");
            if (transcript.endsWith("linux-protected")) resolve();
          });
        });
        assert.equal(decisions.at(-1), 0);
        assert.match(
          transcript,
          /^HTTP\/1\.1 200 Connection Established\r\n\r\nlinux-protected$/u,
        );
        assert.equal(originStreams.size, 1);

        owner.abort();
        await grantedReply;
        await listener.close();
        await assert.rejects(openUnixClient(listener.socketPath));
        assert.deepEqual(listener.counts(), [
          { kind: "service", destinationId: "fixture", count: 1 },
        ]);
      } finally {
        await listener.close();
        await unrelated.close();
        await scope.close();
        await verifiedBinary.close();
      }

      // The real workload adapter cannot elevate the test cgroup into an owned
      // leaf. A missing native witness must fail before destination admission.
      const verifier = await captureLinuxPeerVerifier(helper);
      const bootId = (
        await readFile("/proc/sys/kernel/random/boot_id", "ascii")
      ).trim();
      const missing = leaseInput(address.port, new AbortController().signal);
      const guarded = await openLinuxOwnedEgress({
        ...missing,
        socketDirectory: root,
        cgroupParent: "/sys/fs/cgroup/unregistered/workloads",
        scope: {
          execution_id: missing.owner.executionId,
          boot_id: bootId,
          parent: { device: 1n, inode: 2n },
          scope: { device: 1n, inode: 3n },
        },
        verifier,
        workloadUid: uid,
      });

      try {
        const client = await openUnixClient(guarded.socketPath);
        const reply = returnedBytes(client);

        client.write(connect(approved));
        assert.equal(await reply, "");
        assert.deepEqual(guarded.counts(), []);
      } finally {
        await guarded.close();
      }
    } finally {
      for (const connection of originStreams) connection.destroy();
      await new Promise<void>((resolve, reject) =>
        origin.close((error) => (error ? reject(error) : resolve())),
      );
      await rm(root, { recursive: true });
    }
  },
);

async function setupLinuxPeerFixture(root: string) {
  const helper = join(root, "peer");
  const source = new URL(
    "../../native/maister-linux-egress-peer.c",
    import.meta.url,
  );

  await execute("cc", [
    "-std=c11",
    "-Wall",
    "-Wextra",
    "-Werror",
    source.pathname,
    "-o",
    helper,
  ]);
  const cgroup = /^0::(\/.*)\n$/u.exec(
    await readFile("/proc/self/cgroup", "ascii"),
  );

  assert.ok(cgroup, "A unified cgroup v2 hierarchy is required");
  const cgroupDir = join("/sys/fs/cgroup", cgroup[1]!);
  const scope = await open(
    cgroupDir,
    constants.O_RDONLY | constants.O_DIRECTORY,
  );
  const verifiedBinary = await open(
    helper,
    constants.O_RDONLY | constants.O_NOFOLLOW,
  );
  const uid = process.getuid?.();

  assert.ok(
    uid && uid > 0,
    "Run this developer fixture as an unprivileged user",
  );
  const originStreams = new Set<Socket>();
  const origin = createServer((connection) => {
    originStreams.add(connection);
    connection.once("close", () => originStreams.delete(connection));
    connection.on("data", (data: Buffer) => connection.write(data));
  });

  origin.listen(0, "127.0.0.1");
  await once(origin, "listening");
  const address = origin.address();

  assert.ok(address && typeof address !== "string");

  return {
    helper,
    cgroupDir,
    scope,
    verifiedBinary,
    uid,
    origin,
    originStreams,
    port: address.port,
    approved: `fixture.linux.test:${address.port}`,
    proveWithKernelPeer(socket: Socket): Promise<boolean> {
      return new Promise<boolean>((resolve, reject) => {
        const proof = spawn("/proc/self/fd/5", [String(uid)], {
          stdio: [
            "ignore",
            "ignore",
            "ignore",
            socket,
            scope.fd,
            verifiedBinary.fd,
          ],
          env: {},
        });

        proof.once("error", reject);
        proof.once("close", (code) => resolve(code === 0));
      });
    },
    async close() {
      for (const connection of originStreams) connection.destroy();
      await new Promise<void>((resolve, reject) =>
        origin.close((error) => (error ? reject(error) : resolve())),
      );
      await scope.close();
      await verifiedBinary.close();
    },
  };
}

function waitForChildLine(
  child: ChildProcess,
  pattern: RegExp,
  timeoutMs = 5_000,
): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for ${pattern}; got ${JSON.stringify(buffer)}`,
        ),
      );
    }, timeoutMs);

    function onData(chunk: Buffer) {
      buffer += chunk.toString("utf8");
      if (pattern.test(buffer)) {
        cleanup();
        resolve(buffer);
      }
    }
    function onExit(code: number | null, signal: NodeJS.Signals | null) {
      cleanup();
      reject(
        new Error(
          `Peer child exited unexpectedly (${code ?? signal}) before ${pattern}; output=${JSON.stringify(buffer)}`,
        ),
      );
    }
    function cleanup() {
      clearTimeout(timer);
      child.stdout?.off("data", onData);
      child.off("exit", onExit);
    }
    child.stdout?.on("data", onData);
    child.once("exit", onExit);
  });
}

test(
  "IT-ISO-07 Linux Unix egress closes an active forwarded stream on lease expiry while the peer child lives",
  { skip: !linux, timeout: 15_000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/mai-egress-expiry."));
    const fixture = await setupLinuxPeerFixture(root);
    const owner = new AbortController();
    const input = leaseInput(fixture.port, owner.signal, { expiresInMs: 400 });
    const listener = await openHostUnixEgressListener(
      {
        ...input,
        provePeer: (socket) => fixture.proveWithKernelPeer(socket),
      },
      join(root, "expiry.sock"),
    );

    const peerScript = `
      const net = require("node:net");
      const [sockPath, authority] = process.argv.slice(1);
      const client = net.createConnection({ path: sockPath });
      let transcript = "";
      let opened = false;
      client.once("connect", () => {
        client.write("CONNECT " + authority + " HTTP/1.1\\r\\nHost: " + authority + "\\r\\n\\r\\nping-live");
      });
      client.on("data", (chunk) => {
        transcript += chunk.toString("utf8");
        if (!opened && transcript.endsWith("ping-live")) {
          opened = true;
          process.stdout.write("stream-open\\n");
        }
      });
      client.once("close", () => {
        process.stdout.write("stream-closed\\n");
      });
      client.on("error", () => {});
      setInterval(() => {}, 1000);
    `;
    const child = spawn(
      process.execPath,
      ["-e", peerScript, listener.socketPath, fixture.approved],
      { stdio: ["ignore", "pipe", "pipe"] },
    );

    try {
      await waitForChildLine(child, /stream-open\n/u);
      assert.equal(fixture.originStreams.size, 1);
      assert.equal(child.exitCode, null);

      // Wait for lease expiry without aborting owner or killing the peer child.
      await waitForChildLine(child, /stream-closed\n/u);
      assert.equal(listener.signal.aborted, true);
      assert.match(
        String(
          (listener.signal.reason as { details?: { field?: string } })?.details
            ?.field,
        ),
        /^expired$/u,
      );
      assert.equal(fixture.originStreams.size, 0);

      // The peer child process is still alive inside the cgroup after lease expiry.
      assert.ok(child.pid && child.exitCode === null);
      process.kill(child.pid, 0);

      // New connection attempts while the peer child lives are denied.
      await assert.rejects(openUnixClient(listener.socketPath));
      assert.deepEqual(listener.counts(), [
        { kind: "service", destinationId: "fixture", count: 1 },
      ]);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
        await once(child, "exit");
      }
      await listener.close();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "IT-ISO-07 Linux Unix egress denies new connects and tears down active streams on owner loss",
  { skip: !linux, timeout: 15_000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/mai-egress-owner."));
    const fixture = await setupLinuxPeerFixture(root);

    try {
      // Case A: ownerSignal abort closes active stream and refuses new connects.
      const ownerA = new AbortController();
      const listenerA = await openHostUnixEgressListener(
        {
          ...leaseInput(fixture.port, ownerA.signal),
          provePeer: (socket) => fixture.proveWithKernelPeer(socket),
        },
        join(root, "owner-abort.sock"),
      );

      try {
        const active = await openUnixClient(listenerA.socketPath);
        const closed = returnedBytes(active);

        active.write(connect(fixture.approved) + "owner-check");
        await new Promise<void>((resolve, reject) => {
          let buf = "";

          active.once("close", () =>
            reject(new Error("Stream closed before echo")),
          );
          active.on("data", (d: Buffer) => {
            buf += d.toString("utf8");
            if (buf.endsWith("owner-check")) resolve();
          });
        });
        assert.equal(fixture.originStreams.size, 1);

        ownerA.abort("assignment lost");
        await closed;
        assert.equal(fixture.originStreams.size, 0);
        assert.equal(
          (listenerA.signal.reason as { details?: { field?: string } })?.details
            ?.field,
          "owner_lost",
        );
        await assert.rejects(openUnixClient(listenerA.socketPath));
      } finally {
        await listenerA.close();
      }

      // Case B: isCurrent revocation denies a new connect and tears down active streams.
      let current = true;
      const ownerB = new AbortController();
      const listenerB = await openHostUnixEgressListener(
        {
          ...leaseInput(fixture.port, ownerB.signal, {
            isCurrent: () => current,
          }),
          provePeer: (socket) => fixture.proveWithKernelPeer(socket),
        },
        join(root, "owner-revoked.sock"),
      );

      try {
        const stream = await openUnixClient(listenerB.socketPath);
        const streamClosed = returnedBytes(stream);

        stream.write(connect(fixture.approved) + "revocation-check");
        await new Promise<void>((resolve, reject) => {
          let buf = "";

          stream.once("close", () =>
            reject(new Error("Stream closed before echo")),
          );
          stream.on("data", (d: Buffer) => {
            buf += d.toString("utf8");
            if (buf.endsWith("revocation-check")) resolve();
          });
        });
        assert.equal(fixture.originStreams.size, 1);

        current = false;
        const denied = await openUnixClient(listenerB.socketPath);
        const deniedReply = returnedBytes(denied);

        denied.write(connect(fixture.approved));
        assert.equal(await deniedReply, "");
        await streamClosed;
        assert.equal(fixture.originStreams.size, 0);
        assert.equal(
          (listenerB.signal.reason as { details?: { field?: string } })?.details
            ?.field,
          "owner_lost",
        );
      } finally {
        await listenerB.close();
      }
    } finally {
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "IT-EDGE-ISO-13 non-empty cgroup or unretired scope prevents releasing the egress peer registration",
  { skip: !linux, timeout: 15_000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/mai-egress-unretired."));
    const fixture = await setupLinuxPeerFixture(root);
    const stateDir = join(root, "state");
    const workspaceDir = join(root, "workspace");

    await mkdir(workspaceDir, { mode: 0o700 });
    const hostState = openHostState({ stateDir });

    const runId = randomUUID();
    const assignmentId = randomUUID();
    const commandId = randomUUID();
    const executionId = randomUUID();
    const hostSessionId = randomUUID();
    const policy = parseEffectiveIsolationPolicy({
      version: 1,
      workspace: "worktree",
      network: "allowlist",
      destinationIds: [],
      serviceIds: ["fixture"],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 60_000,
        memoryBytes: 1_073_741_824,
        processes: 16,
        cpuMillicores: 1000,
      },
    });
    const policyDigest = isolationPolicyDigest(policy);
    const digest = (label: string) =>
      createHash("sha256").update(label).digest("hex");
    const capabilityDigest = digest("linux-capability");
    const authorityDigest = digest("linux-authority");
    const requestDigest = digest("linux-request");

    // Live peer child holds the cgroup populated.
    const peerChild = spawn(
      process.execPath,
      ["-e", "process.stdout.write('alive\\n'); setInterval(() => {}, 1000);"],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    try {
      await waitForChildLine(peerChild, /alive\n/u);
      const eventsText = await readFile(
        join(fixture.cgroupDir, "cgroup.events"),
        "ascii",
      );

      assert.match(eventsText, /\bpopulated 1\b/u);

      const now = new Date().toISOString();
      const workspaceId = `ws_${randomUUID().replaceAll("-", "")}`;

      hostState.insertWorkspace({
        id: workspaceId,
        runId,
        projectSlug: "linux-egress",
        kind: "directory",
        path: workspaceDir,
        realPath: workspaceDir,
        repoPath: null,
        runDir: root,
        contextMounts: null,
        adoptedAt: now,
        releasedAt: null,
        companyId: null,
      });
      hostState.setFence(runId, assignmentId, 1);
      const physicalKey = workspaceIsolationKey(workspaceDir);

      hostState.putReceipt(
        {
          commandId,
          runId,
          kind: "session.create",
          assignmentId,
          epoch: 1,
          hostSessionId,
          requestDigest,
          hostKey: hostState.hostKey,
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: now,
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        {
          driver: "linux_bwrap",
          executionId,
          owner: {
            kind: "acp_session",
            commandId,
            runId,
            assignmentId,
            epoch: 1,
            slot: "default",
          },
          workspace: { handle: workspaceId, generation: 1 },
          physical: { key: physicalKey, generation: 1 },
          capabilityDigest,
          policyDigest,
          authorityDigest,
          requestDigest,
          nextRetryAt: now,
        },
      );
      hostState.registerSessionProcess({
        commandId,
        runId,
        assignmentId,
        epoch: 1,
        hostSessionId,
        processGroup: peerChild.pid!,
        isolation: {
          executionId,
          capabilityDigest,
          policyDigest,
          requestDigest,
          witness: {
            driver: "linux_bwrap",
            scopeKey: executionId,
            namespaceId: "cgroup2",
          },
        },
      });

      const owner = new AbortController();
      const listener = await openHostUnixEgressListener(
        {
          owner: {
            executionId,
            intent: parseIsolationIntent({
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
                hostKey: hostState.hostKey,
                storeId: hostState.storeId,
                bootId: hostState.bootId,
                capabilityDigest,
                workspace: { id: workspaceId, generation: 1 },
              },
              policy,
              policyDigest,
              authorityDigest,
              expiresAt: new Date(Date.now() + 15_000).toISOString(),
            }),
          },
          ownerSignal: owner.signal,
          isCurrent: () => hostState.isolation.hasCommandHold(commandId),
          catalogue: {
            destinations: [],
            services: [
              {
                id: "fixture",
                authority: fixture.approved,
                address: "127.0.0.1",
              },
            ],
            protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
            protectedAuthorities: ["manager.linux.test:443"],
            reservedLocalPorts: [1],
          },
          async resolve() {
            assert.fail("A pinned fixture service must not resolve DNS");
          },
          provePeer: (socket) => fixture.proveWithKernelPeer(socket),
        },
        join(root, "held.sock"),
      );

      try {
        // Peer connection succeeds while the cgroup is populated and registration is held.
        const client = await openUnixClient(listener.socketPath);
        const closed = returnedBytes(client);

        client.write(connect(fixture.approved) + "held-peer");
        let transcript = "";

        await new Promise<void>((resolve, reject) => {
          client.once("close", () =>
            reject(new Error("Held peer closed early")),
          );
          client.on("data", (d: Buffer) => {
            transcript += d.toString("utf8");
            if (transcript.endsWith("held-peer")) resolve();
          });
        });
        assert.match(transcript, /held-peer$/u);

        // Even after closing the egress listener, non-empty cgroup / unretired scope
        // prevents releasing the egress peer registration or its workspace/process holds.
        await listener.close();
        await closed;

        hostState.isolation.hold({
          executionId,
          capabilityDigest,
          policyDigest,
          requestDigest,
          reason: "scope_unverified",
          nextRetryAt: new Date(Date.now() + 5_000).toISOString(),
        });
        assert.equal(hostState.isolation.get(executionId)?.phase, "held");
        assert.equal(hostState.isolation.hasCommandHold(commandId), true);
        assert.equal(hostState.isolation.hasWorkspaceHold(physicalKey), true);

        assert.throws(
          () =>
            hostState.releaseSessionProcess(
              commandId,
              new Date().toISOString(),
            ),
          /Protected ACP retirement requires its native isolation proof/u,
        );
        assert.equal(
          hostState.releaseWorkspace(workspaceId, new Date().toISOString()),
          false,
        );
        assert.throws(
          () =>
            hostState.isolation.retire({
              executionId,
              capabilityDigest,
              policyDigest,
              requestDigest,
              kind: "no_start",
              retirementDigest: digest("invalid-no-start"),
            }),
          /registration cannot retire as no-start/u,
        );

        // Once the peer child exits and positive scope_empty retirement is recorded, release succeeds.
        peerChild.kill("SIGKILL");
        await once(peerChild, "exit");
        hostState.isolation.retire({
          executionId,
          capabilityDigest,
          policyDigest,
          requestDigest,
          kind: "scope_empty",
          retirementDigest: digest("scope-empty"),
          nativeScopeKey: executionId,
        });
        assert.equal(hostState.isolation.hasCommandHold(commandId), false);
        assert.equal(hostState.isolation.hasWorkspaceHold(physicalKey), false);
        assert.equal(
          hostState.releaseWorkspace(workspaceId, new Date().toISOString()),
          true,
        );
      } finally {
        await listener.close();
      }
    } finally {
      if (peerChild.exitCode === null && peerChild.signalCode === null) {
        peerChild.kill("SIGKILL");
        await once(peerChild, "exit");
      }
      hostState.close();
      await fixture.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
