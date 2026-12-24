import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { lstat } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { dirname } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

import {
  LIVE_PREVIEW_LABEL,
  LIVE_PREVIEW_MAX_DURATION_MS,
} from "../../../runtime/live-preview-profile";
import {
  openLivePreviewRelay,
  stopLivePreviewContainer,
} from "../../src/live-preview-container";

const docker = promisify(execFile);
const port = 3181;
const loopback = [
  'require("node:net").createServer(s => s.pipe(s))',
  '.listen(process.argv[1] * 1, "127.0.0.1", () => console.log("READY"));',
].join("");

async function echo(socketPath: string): Promise<Socket> {
  const socket = connect(socketPath);

  try {
    const reply = once(socket, "data", { signal: AbortSignal.timeout(3_000) });

    socket.write("preview");
    const [bytes] = await reply;

    assert.equal(bytes.toString(), "preview");

    return socket;
  } catch (error) {
    socket.destroy();
    throw error;
  }
}

async function assertNoProcessTcpListeners(): Promise<void> {
  try {
    const { stdout } = await docker("lsof", [
      "-nP",
      "-a",
      "-p",
      String(process.pid),
      "-iTCP",
      "-sTCP:LISTEN",
    ]);

    assert.equal(stdout.trim(), "", `Unexpected listening TCP sockets:\n${stdout}`);
  } catch (error) {
    // lsof exits 1 when no matching files/sockets exist.
    if (error && typeof error === "object" && "code" in error && error.code === 1)
      return;
  }
}

async function assertNoDockerExecForContainer(containerId: string): Promise<void> {
  try {
    const { stdout } = await docker("ps", ["-ww", "-o", "pid=,command="]);
    const matches = stdout
      .split("\n")
      .filter((line) => line.includes("docker") && line.includes(containerId));

    assert.deepEqual(matches, [], `Expected SIGKILL cleanup of docker exec:\n${matches.join("\n")}`);
  } catch {
    // Ignore if ps is unavailable
  }
}

test(
  "a private preview relay ends on abort or lease expiry even before Docker cleanup",
  { timeout: 30_000 },
  async (t) => {
    const image = process.env.MAISTER_R3_LIVE_TEST_IMAGE;

    assert.ok(
      image,
      "Set MAISTER_R3_LIVE_TEST_IMAGE to a local image containing /usr/bin/node",
    );
    const lease = randomUUID();
    const expires = Date.now() + 8_000;
    const { stdout } = await docker("docker", [
      "run",
      "--pull=never",
      "--rm",
      "-d",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "65532:65532",
      "--name",
      `maister-preview-${lease}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}=${lease}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}.port=${port}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}.expires=${expires}`,
      "--entrypoint",
      "/usr/bin/node",
      image,
      "-e",
      loopback,
      String(port),
    ]);
    const id = stdout.trim();

    assert.match(id, /^[a-f0-9]{64}$/u);
    t.after(async () => {
      await docker("docker", ["container", "stop", "--time", "1", id]);
    });
    while (!(await docker("docker", ["logs", id])).stdout.includes("READY")) {
      assert.ok(
        Date.now() < expires,
        "Echo server must be ready within the lease",
      );
      await delay(50);
    }
    await assert.rejects(
      openLivePreviewRelay(randomUUID(), id, port),
      /registration/,
    );
    await assert.rejects(
      openLivePreviewRelay(lease, id, port + 1),
      /registration/,
    );
    const controller = new AbortController();
    const abortable = await openLivePreviewRelay(
      lease,
      id,
      port,
      controller.signal,
    );

    t.after(abortable.close);
    assert.equal("port" in abortable, false);
    assert.equal((await lstat(dirname(abortable.socketPath))).mode & 0o777, 0o700);
    assert.equal((await lstat(abortable.socketPath)).mode & 0o777, 0o600);
    await assertNoProcessTcpListeners();
    const first = await echo(abortable.socketPath);
    const aborted = once(first, "close", {
      signal: AbortSignal.timeout(2_000),
    });

    controller.abort();
    await aborted;

    const active = await openLivePreviewRelay(lease, id, port);

    t.after(active.close);
    const second = await echo(active.socketPath);
    const idle = await openLivePreviewRelay(lease, id, port);

    t.after(idle.close);
    assert.ok(Date.now() < expires && !second.destroyed);
    if (!second.destroyed) {
      await once(second, "close", {
        signal: AbortSignal.timeout(Math.max(2_000, expires - Date.now() + 2_000)),
      });
    }
    assert.ok(second.destroyed, "An established relay must close at expiry");
    await assertNoDockerExecForContainer(id);
    await assert.rejects(once(connect(idle.socketPath), "connect"), (err: NodeJS.ErrnoException) =>
      err.code === "ENOENT" || err.code === "ECONNREFUSED",
    );
    await assert.rejects(openLivePreviewRelay(lease, id, port), /expired/);
  },
);

test(
  "preview relay refuses pre-aborted signals, overlong leases, sibling leases, and retired containers",
  { timeout: 30_000 },
  async (t) => {
    const image = process.env.MAISTER_R3_LIVE_TEST_IMAGE;

    assert.ok(
      image,
      "Set MAISTER_R3_LIVE_TEST_IMAGE to a local image containing /usr/bin/node",
    );

    // 1. Pre-aborted signal refuses immediately before Docker inspection.
    await assert.rejects(
      openLivePreviewRelay(
        randomUUID(),
        "a".repeat(64),
        port,
        AbortSignal.abort(),
      ),
      { name: "AbortError" },
    );

    // 2. Lease exceeding LIVE_PREVIEW_MAX_DURATION_MS is refused.
    const overlongLease = randomUUID();
    const overlongExpires = Date.now() + LIVE_PREVIEW_MAX_DURATION_MS + 60_000;
    const overlongOut = await docker("docker", [
      "run",
      "--pull=never",
      "--rm",
      "-d",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "65532:65532",
      "--name",
      `maister-preview-${overlongLease}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}=${overlongLease}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}.port=${port}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}.expires=${overlongExpires}`,
      "--entrypoint",
      "/usr/bin/node",
      image,
      "-e",
      loopback,
      String(port),
    ]);
    const overlongId = overlongOut.stdout.trim();

    assert.match(overlongId, /^[a-f0-9]{64}$/u);
    t.after(async () => {
      await docker("docker", ["container", "rm", "--force", overlongId]).catch(
        () => {},
      );
    });
    await assert.rejects(
      openLivePreviewRelay(overlongLease, overlongId, port),
      /expired or invalid/,
    );
    await stopLivePreviewContainer(overlongLease, overlongId);

    // 3. Valid container rejects sibling lease and refuses relays after stopLivePreviewContainer retirement.
    const lease = randomUUID();
    const expires = Date.now() + 10_000;
    const { stdout } = await docker("docker", [
      "run",
      "--pull=never",
      "--rm",
      "-d",
      "--network",
      "none",
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--user",
      "65532:65532",
      "--name",
      `maister-preview-${lease}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}=${lease}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}.port=${port}`,
      "--label",
      `${LIVE_PREVIEW_LABEL}.expires=${expires}`,
      "--entrypoint",
      "/usr/bin/node",
      image,
      "-e",
      loopback,
      String(port),
    ]);
    const id = stdout.trim();

    assert.match(id, /^[a-f0-9]{64}$/u);
    t.after(async () => {
      await docker("docker", ["container", "rm", "--force", id]).catch(
        () => {},
      );
    });
    while (!(await docker("docker", ["logs", id])).stdout.includes("READY")) {
      assert.ok(
        Date.now() < expires,
        "Echo server must be ready within the lease",
      );
      await delay(50);
    }
    await assert.rejects(
      openLivePreviewRelay(randomUUID(), id, port),
      /registration/,
    );
    const relay = await openLivePreviewRelay(lease, id, port);

    t.after(relay.close);
    const sock = await echo(relay.socketPath);

    sock.destroy();
    relay.close();

    const retired = await stopLivePreviewContainer(lease, id);

    assert.deepEqual(retired, {
      leaseId: lease,
      containerId: id,
      state: "stopped",
    });
    const idempotent = await stopLivePreviewContainer(lease, id);

    assert.deepEqual(idempotent, {
      leaseId: lease,
      containerId: id,
      state: "stopped",
    });
    await assert.rejects(openLivePreviewRelay(lease, id, port), /registration/);
  },
);
