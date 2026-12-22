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

const execute = promisify(execFile);

const client = `
const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
writeFileSync(process.argv[1], String(process.pid));
spawn(process.execPath, ["-e", 
  'require("node:net").createConnection(process.argv[1]).once("data", () => process.exit(0)).resume();',
  process.argv[2]], { stdio: "ignore" });
setInterval(() => {}, 1000);
`;

test(
  "Darwin Unix peer token requires a live peer in the attested launchd scope",
  { timeout: 15_000 },
  async () => {
    const root = await mkdtemp("/tmp/ms-unix-peer.");
    const verifier = join(root, "verify");
    const socketPath = join(root, "local.sock");
    const labels: string[] = [];
    const sockets: Socket[] = [];
    const server = createServer(
      { allowHalfOpen: true, pauseOnConnect: true },
      (socket) => sockets.push(socket),
    );

    try {
      await execute("/usr/bin/clang", [
        "-Wall",
        "-Wextra",
        "-Werror",
        "-Wno-unused-function",
        "-lbsm",
        fileURLToPath(
          new URL("../../native/maister-darwin-egress-peer.c", import.meta.url),
        ),
        "-o",
        verifier,
      ]);
      server.listen(socketPath);
      await once(server, "listening");

      async function launch(): Promise<{ socket: Socket; identity: string[] }> {
        const label = `org.maister.test.unix-peer.${randomUUID()}`;
        const identityPath = join(root, label);
        const connection = once(server, "connection", {
          signal: AbortSignal.timeout(4000),
        });
        await execute("/bin/launchctl", [
          "submit",
          "-l",
          label,
          "--",
          process.execPath,
          "-e",
          client,
          identityPath,
          socketPath,
        ]);
        labels.push(label);
        const [socket] = (await connection) as [Socket];
        const pid = await readFile(identityPath, "utf8");
        const { stdout } = await execute(verifier, ["monitor", pid]);
        return { socket, identity: [pid, ...stdout.trim().split(" ")] };
      }

      async function verify(
        socket: Socket,
        monitor: string[],
      ): Promise<number | null> {
        const fd = (socket as Socket & { _handle?: { fd: number } })._handle
          ?.fd;
        assert.ok(fd !== undefined && fd >= 0);
        const child = spawn(verifier, ["unix", ...monitor], {
          stdio: ["ignore", "ignore", "inherit", fd],
        });
        const [code] = (await once(child, "exit")) as [number | null];
        return code;
      }

      const original = await launch();
      const sibling = await launch();
      assert.equal(await verify(original.socket, original.identity), 0);
      assert.equal(await verify(sibling.socket, original.identity), 1);
      assert.equal(await verify(sibling.socket, sibling.identity), 0);
      const retired = once(original.socket, "end", {
        signal: AbortSignal.timeout(4000),
      });
      original.socket.resume();
      original.socket.write("retire");
      await retired;
      await execute(verifier, ["monitor", original.identity[0]]);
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
