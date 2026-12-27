import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { compileDarwinBinary } from "./darwin-test-binaries.ts";

const execute = promisify(execFile);

test(
  "Darwin peer corroboration requires the pinned live launchd job",
  { timeout: 15_000 },
  async () => {
    const root = await mkdtemp("/tmp/ms-peer.");
    const verifier = join(root, "verify");
    const client = join(root, "client");
    const labels: string[] = [];
    const sockets: Socket[] = [];
    const server = createServer(
      { allowHalfOpen: true, pauseOnConnect: true },
      (socket) => sockets.push(socket),
    );

    try {
      await Promise.all(
        [
          ["../../native/maister-darwin-egress-peer.c", verifier],
          ["../fixtures/darwin-egress-peer-client.c", client],
        ].map(([source, output]) =>
          compileDarwinBinary({
            source: new URL(source, import.meta.url),
            output,
            flags: [
              "-Wall",
              "-Wextra",
              "-Werror",
              "-Wno-unused-function",
              "-lbsm",
            ],
          }),
        ),
      );
      server.listen(0, "127.0.0.1");
      await once(server, "listening");
      const address = server.address();
      assert.ok(address && typeof address !== "string");

      async function launch(
        port: number,
      ): Promise<{ socket: Socket; identity: string[] }> {
        const label = `org.maister.test.peer.${randomUUID()}`;
        const identityPath = join(root, label);
        const connection = once(server, "connection", {
          signal: AbortSignal.timeout(4000),
        });
        await execute("/bin/launchctl", [
          "submit",
          "-l",
          label,
          "--",
          client,
          identityPath,
          String(port),
        ]);
        labels.push(label);
        const [socket] = (await connection) as [Socket];
        const identity = (await readFile(identityPath, "utf8"))
          .trim()
          .split(" ");
        assert.equal(identity.length, 3);
        const { stdout } = await execute(verifier, ["monitor", identity[0]]);
        assert.equal(stdout.trim(), identity.slice(1).join(" "));
        return { socket, identity };
      }

      async function verify(
        socket: Socket,
        monitor: string[],
      ): Promise<number | null> {
        const fd = (socket as Socket & { _handle?: { fd: number } })._handle
          ?.fd;
        assert.ok(fd !== undefined && fd >= 0);
        const child = spawn(verifier, monitor, {
          stdio: ["ignore", "ignore", "inherit", fd],
        });
        const [code] = (await once(child, "exit")) as [number | null];
        return code;
      }

      const original = await launch(address.port);
      const sibling = await launch(address.port);
      assert.equal(await verify(original.socket, original.identity), 0);
      const [monitorPid, version, coalition] = original.identity;
      assert.equal(
        await verify(original.socket, [
          monitorPid,
          String(Number(version) + 1),
          coalition,
        ]),
        1,
      );
      assert.equal(await verify(sibling.socket, original.identity), 1);
      assert.equal(await verify(sibling.socket, sibling.identity), 0);
      const retired = once(original.socket, "end", {
        signal: AbortSignal.timeout(4000),
      });
      original.socket.resume();
      await execute("/bin/launchctl", ["remove", labels[0]]);
      labels.shift();
      await retired;
      assert.equal(await verify(original.socket, original.identity), 1);
    } finally {
      await Promise.all(
        labels.map((label) => execute("/bin/launchctl", ["remove", label])),
      );
      sockets.forEach((socket) => socket.destroy());
      server.close();
      await rm(root, { recursive: true, force: true });
    }
  },
);
