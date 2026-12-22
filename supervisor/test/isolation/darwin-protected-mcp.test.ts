import type { DarwinIsolationProbe } from "../../scripts/isolation/darwin-launch.ts";

import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFile, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createConnection } from "node:net";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  captureDarwinExecutableIdentity,
  startDarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch.ts";
import { bindDarwinScopePeers } from "../../src/darwin-peer-proof.ts";
import { listenProtectedMcpIpc } from "../../src/protected-mcp-ipc.ts";
import { resolveInstalledWorkspaceFacade } from "../../src/workspace-session-inputs.ts";
import { createDarwinOfflineWorktree } from "../fixtures/darwin-offline-acp.ts";

const execute = promisify(execFile);

async function inspectFixtureMonitor(
  probe: DarwinIsolationProbe,
): Promise<number | null> {
  const target = `${probe.launchDomain}/${probe.label}`;
  const { stdout } = await execute("/bin/launchctl", ["print", target], {
    env: { LC_ALL: "C" },
    timeout: 2000,
  });

  if (
    !stdout.startsWith(`${target} = {\n`) ||
    /^\tpath = (.+)$/mu.exec(stdout)?.[1] !==
      join(probe.channelRoot, "fixture.plist") ||
    /^\truns = ([0-9]+)$/mu.exec(stdout)?.[1] !== "1"
  )
    return null;
  const pid = /^\tpid = ([0-9]+)$/mu.exec(stdout)?.[1];

  return pid ? Number(pid) : null;
}

test(
  "Darwin protected MCP admits only the verified workload scope via local stdio IPC",
  { timeout: 30_000 },
  async () => {
    const root = await realpath(await mkdtemp("/tmp/ms-mcp."));
    const worktree = await createDarwinOfflineWorktree(root);
    const workspace = worktree.checkout;
    const gatePath = join(root, "gate");
    const verifier = join(root, "peer");
    const endpoint = join(root, "s");
    const start = join(workspace, "start");
    const shim = join(workspace, "shim.cjs");
    const script = join(workspace, "adapter.mjs");
    const profilePath = join(root, "profile.sb");
    const owner = new AbortController();
    const lifetime = AbortSignal.any([
      owner.signal,
      AbortSignal.timeout(20_000),
    ]);
    const calls: string[] = [];
    const web = createServer((request, response) => {
      calls.push(`${request.url}: ${request.headers.authorization}`);
      response.setHeader("Content-Type", "application/json");
      response.end('{"tasks":[]}');
    });
    let probe: DarwinIsolationProbe | undefined;
    let retirement: Promise<unknown> | undefined;
    let stopFacade: (() => Promise<void>) | undefined;

    try {
      const node = await realpath(process.execPath);

      await Promise.all([
        copyFile(
          new URL("../../src/protected-mcp-stdio.cjs", import.meta.url),
          shim,
        ),
        copyFile(
          new URL("./darwin-protected-mcp-probe.mjs", import.meta.url),
          script,
        ),
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          fileURLToPath(
            new URL("../../native/maister-seatbelt-exec.c", import.meta.url),
          ),
          "-o",
          gatePath,
        ]),
        execute("/usr/bin/clang", [
          "-Wall",
          "-Wextra",
          "-Werror",
          "-Wno-unused-function",
          "-lbsm",
          fileURLToPath(
            new URL(
              "../../native/maister-darwin-egress-peer.c",
              import.meta.url,
            ),
          ),
          "-o",
          verifier,
        ]),
      ]);
      await writeFile(
        profilePath,
        [
          "(version 1)",
          "(allow default)",
          "(deny network*)",
          `(allow network-outbound (remote unix-socket (path-literal ${JSON.stringify(endpoint)})))`,
        ].join("\n"),
        { mode: 0o600 },
      );
      web.listen(0, "127.0.0.1");
      await once(web, "listening", { signal: lifetime });
      const address = web.address();

      assert.ok(address && typeof address !== "string");

      const scope = await startDarwinIsolationProbe({
        gatePath,
        fixtureRoot: root,
        workingDirectory: workspace,
        profilePath,
        executable: node,
        executableIdentity: await captureDarwinExecutableIdentity(node),
        args: [script, shim, endpoint, String(address.port), start],
        env: { HOME: workspace, PATH: "/usr/bin:/bin" },
        mode: { kind: "developer" },
        timeoutMs: 15_000,
      });

      probe = scope;
      assert.ok(scope.gatePid);
      const peers = await bindDarwinScopePeers({
        verifier: await captureDarwinExecutableIdentity(verifier),
        monitorPid: scope.gatePid,
        inspectMonitor: () => inspectFixtureMonitor(scope),
        signal: lifetime,
      });

      assert.equal(
        process.env.MAISTER_MCP_FACADE_COMMAND,
        undefined,
        "Ambient facade overrides are excluded from the native fixture",
      );
      const installed = resolveInstalledWorkspaceFacade();

      assert.ok(
        installed,
        "The trusted workspace façade entry point is unavailable",
      );
      const facade = spawn(installed.command, installed.args, {
        env: {
          NODE_ENV: "production",
          MAISTER_API_BASE_URL: `http://127.0.0.1:${address.port}`,
          MAISTER_PROJECT_TOKEN: "darwin-fixture-token",
          MAISTER_MCP_TOOLSET: "project-run",
        },
        stdio: ["pipe", "pipe", "ignore"],
        detached: true,
      });
      const facadeExit = once(facade, "exit");
      const retireFacade = async () => {
        facade.kill("SIGTERM");
        await facadeExit;
      };

      stopFacade = retireFacade;

      const proofResults: boolean[] = [];
      const ipc = await listenProtectedMcpIpc({
        path: endpoint,
        async provePeer(socket, signal) {
          const verified = await peers.unix(socket, signal);

          proofResults.push(verified);

          return verified;
        },
        facade: {
          stdin: facade.stdin,
          stdout: facade.stdout,
          retire: async () => {
            scope.stop();
            await Promise.all([scope.waitForRetirement(137), retireFacade()]);
          },
        },
        ownerSignal: lifetime,
        isOwnerCurrent: () =>
          !lifetime.aborted &&
          facade.exitCode === null &&
          facade.signalCode === null,
        canCallTools: () => true,
        expiresAtMs: Date.now() + 10_000,
        leaseMs: 10_000,
      });

      retirement = ipc.finished.catch((error: unknown) => error);
      const outsider = createConnection({ path: endpoint });
      let outsiderBytes = 0;

      outsider.on("data", (data: Buffer) => {
        outsiderBytes += data.length;
      });
      await once(outsider, "close", { signal: lifetime });
      assert.equal(outsiderBytes, 0);
      assert.deepEqual(proofResults, [false]);
      assert.deepEqual(calls, []);
      await writeFile(start, "", { mode: 0o600 });
      await scope.waitForOutput(/MCP_EXCHANGE_COMPLETE/u);
      assert.deepEqual(proofResults, [false, true]);
      assert.deepEqual(calls, [
        "/api/v1/ext/projects/fixture/tasks: Bearer darwin-fixture-token",
      ]);
      owner.abort();
      assert.match(String(await retirement), /Protected MCP session ended/);
    } finally {
      owner.abort();
      try {
        if (retirement) await retirement;
        else if (stopFacade) await stopFacade();
        await probe?.dispose();
        await rm(root, { recursive: true, force: true });
      } finally {
        web.closeAllConnections();
        if (web.listening)
          await new Promise<void>((resolve) => web.close(() => resolve()));
      }
    }
  },
);
