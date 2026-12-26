import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Socket } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import { captureDarwinExecutableIdentity } from "../../src/darwin-executable-identity";
import { bindDarwinPrivateGate, bindDarwinScopePeers } from "../../src/darwin-peer-proof";
import { compileDarwinBinary } from "./darwin-test-binaries";

const execute = promisify(execFile);

const client = `
const { writeFileSync } = require("node:fs");
const { spawn } = require("node:child_process");
writeFileSync(process.argv[1], String(process.pid));
const connect = 'require("node:net").createConnection(process.argv[1]).once("data", () => process.exit(0)).resume();';
if (process.argv[3] === "monitor") {
  const connectMonitor = () => new Promise(resolve => {
    require("node:net").createConnection(process.argv[2]).once("connect", resolve).resume();
  });
  Promise.all(Array.from({ length: 3 }, connectMonitor)).then(() => {
    spawn(process.execPath, ["-e", connect, process.argv[2]], { stdio: "ignore" });
  });
} else {
  spawn(process.execPath, ["-e", connect, process.argv[2]], { stdio: "ignore" });
}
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
      await compileDarwinBinary({
        source: new URL(
          "../../native/maister-darwin-egress-peer.c",
          import.meta.url,
        ),
        output: verifier,
        flags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-lbsm"],
      });
      server.listen(socketPath);
      await once(server, "listening");

      async function launch(
        peer: "monitor" | "descendant" = "descendant",
      ): Promise<{
        socket: Socket;
        accepted: Socket[];
        identity: [string, string, string];
      }> {
        const label = `org.maister.test.unix-peer.${randomUUID()}`;
        const identityPath = join(root, label);
        const accepted: Socket[] = [];
        const expected = peer === "monitor" ? 4 : 1;

        function collect(socket: Socket): void {
          accepted.push(socket);
        }

        server.on("connection", collect);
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
          peer,
        ]);
        labels.push(label);
        try {
          const signal = AbortSignal.timeout(4000);

          while (accepted.length < expected)
            await once(server, "connection", { signal });
        } finally {
          server.off("connection", collect);
        }
        const pid = await readFile(identityPath, "utf8");
        const { stdout } = await execute(verifier, ["monitor", pid]);
        const [generation, coalition] = stdout.trim().split(" ");

        return {
          socket: accepted[0]!,
          accepted,
          identity: [pid, generation!, coalition!],
        };
      }

      async function verify(
        socket: Socket,
        monitor: string[],
        mode: "unix" | "unix-monitor" = "unix",
      ): Promise<number | null> {
        const fd = (socket as Socket & { _handle?: { fd: number } })._handle
          ?.fd;

        assert.ok(fd !== undefined && fd >= 0);
        const child = spawn(verifier, [mode, ...monitor], {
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
      const gate = await launch("monitor");

      const [control, io, errors, descendant] = gate.accepted;

      assert.ok(control && io && errors && descendant);
      assert.equal(await verify(control, gate.identity, "unix-monitor"), 0);
      assert.equal(
        await verify(original.socket, original.identity, "unix-monitor"),
        1,
      );
      assert.equal(
        await verify(sibling.socket, gate.identity, "unix-monitor"),
        1,
      );
      assert.equal(await verify(descendant, gate.identity), 0);
      assert.equal(await verify(descendant, gate.identity, "unix-monitor"), 1);
      const [monitorPid, generation, coalition] = gate.identity;

      assert.equal(
        await verify(
          control,
          [monitorPid, String(Number(generation) + 1), coalition],
          "unix-monitor",
        ),
        1,
      );
      assert.equal(
        await verify(
          control,
          [monitorPid, generation, (BigInt(coalition) + 1n).toString()],
          "unix-monitor",
        ),
        1,
      );
      const lifetime = new AbortController();
      const binding = {
        verifier: await captureDarwinExecutableIdentity(verifier),
        monitorPid: Number(monitorPid),
        inspectMonitor: async () => Number(monitorPid),
        signal: lifetime.signal,
        channels: { control, io, errors },
      };
      const startup = AbortSignal.any([lifetime.signal, AbortSignal.timeout(8000)]);
      // Both gate and service registration can encounter the same slow launchd inspection.
      const initialInspection = delay(1700, binding.monitorPid);
      const slowBinding = {
        ...binding,
        signal: startup,
        inspectMonitor: () => initialInspection,
      };
      let stallRequests = false;
      const [pinned, services] = await Promise.all([
        bindDarwinPrivateGate(slowBinding),
        bindDarwinScopePeers({
          ...slowBinding,
          inspectMonitor: () => stallRequests ? delay(1700, binding.monitorPid) : initialInspection,
        }),
      ]);

      assert.equal(pinned.coalitionId, coalition);
      await pinned.confirm();
      assert.equal(services.coalitionId, coalition);
      assert.equal(await services.unix(descendant, lifetime.signal), true);
      stallRequests = true;
      await Promise.all([services.tcp, services.unix].map((prove) =>
        assert.rejects(prove(descendant, lifetime.signal), /Cannot confirm the native workload scope/u),
      ));
      assert.equal(startup.aborted, false);
      const cancelled = new AbortController();
      const pendingBind = bindDarwinScopePeers({
        ...binding,
        signal: cancelled.signal,
        inspectMonitor: () => new Promise(() => {}),
      });
      cancelled.abort();
      await assert.rejects(pendingBind, /Cannot confirm the native workload scope/u);
      for (const channel of ["control", "io", "errors"] as const) {
        await assert.rejects(
          bindDarwinPrivateGate({
            ...binding,
            channels: { ...binding.channels, [channel]: descendant },
          }),
          /Cannot confirm the native workload scope/u,
        );
      }
      assert.ok(gate.accepted.every((socket) => socket.bytesWritten === 0));
      lifetime.abort();
      await assert.rejects(pinned.confirm(), { name: "AbortError" });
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
