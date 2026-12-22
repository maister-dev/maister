import type { Socket } from "node:net";
import type { HostEgressLeaseInput } from "../../src/host-egress-lease";

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import { mkdtemp, open, readFile, realpath, rm } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { openHostUnixEgressListener } from "../../src/host-egress-listener";
import { captureLinuxPeerVerifier } from "../../src/linux-egress-peer";
import { openLinuxOwnedEgress } from "../../src/linux-owned-egress";

const execute = promisify(execFile);
const linux = process.platform === "linux";

function leaseInput(
  port: number,
  ownerSignal: AbortSignal,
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
        expiresAt: new Date(Date.now() + 15_000).toISOString(),
      }),
    },
    ownerSignal,
    isCurrent: () => true,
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
