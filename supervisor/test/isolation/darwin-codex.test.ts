import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { constants } from "node:fs";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpsServer } from "node:https";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable, Writable, type Duplex } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import * as acp from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";

import { parseIsolationIntent } from "../../../runtime/execution-isolation";
import {
  isolationPolicyDigest,
  parseEffectiveIsolationPolicy,
} from "../../../runtime/isolation-access-policy";
import { processGroupAbsent } from "../../../runtime/process-group";
import {
  captureDarwinExecutableIdentity,
  startDarwinIsolationProbe,
  startOwnedDarwinIsolationProbe,
} from "../../scripts/isolation/darwin-launch";
import { createDeveloperDarwinLaunchControl } from "../../scripts/isolation/darwin-launch-control";
import { connectAcpClient } from "../../src/acp-connection";
import { clientCapabilitiesForAdapter } from "../../src/adapter-registry";
import { openDarwinOwnedEgress } from "../../src/darwin-owned-egress";
import { compileDarwinBinary } from "./darwin-test-binaries";
import {
  bindDarwinScopePeers,
  type DarwinScopePeers,
} from "../../src/darwin-peer-proof";
import { openHostState } from "../../src/host-state";
import { createDurableDarwinScopeOwner } from "../../src/isolation-darwin-bridge";
import {
  workspaceIsolationKey,
  type IsolationReservation,
} from "../../src/isolation-store";
import { listenProtectedMcpIpc } from "../../src/protected-mcp-ipc";
import {
  collectHomebrewReadGrants,
  HOMEBREW_READ_ROOTS,
  prepareSeatbeltProfile,
} from "../../src/seatbelt-profile";
import { assertCanonicalDirectoryNoFollow } from "../../src/workspace-file-root";
import { openCodexConnectProbe } from "../fixtures/darwin-codex-connect";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const source = (path: string): string =>
  fileURLToPath(new URL(path, import.meta.url));

function providerConfig(baseUrl: string): string {
  return `model_provider = "offline_fixture"
[model_providers.offline_fixture]
name = "MAIster offline qualification"
base_url = ${JSON.stringify(baseUrl)}
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`;
}

const offlineConfig = providerConfig("http://127.0.0.1:1/v1");

const sqliteProbe = `
const assert = require("node:assert/strict");
const { accessSync, constants } = require("node:fs");
const { DatabaseSync } = require("node:sqlite");
accessSync(process.env.SQLITE_TMPDIR, constants.W_OK);
const db = new DatabaseSync(process.argv[1]);
db.exec("PRAGMA auto_vacuum = INCREMENTAL");
db.exec("PRAGMA synchronous = EXTRA");
db.exec("PRAGMA fullfsync = 1");
assert.equal(db.prepare("PRAGMA journal_mode = WAL").get().journal_mode, "wal");
db.exec("BEGIN IMMEDIATE");
db.exec("SAVEPOINT migration");
db.exec("CREATE TABLE fixture (value INTEGER NOT NULL)");
db.exec("INSERT INTO fixture VALUES (1)");
db.exec("RELEASE migration");
db.exec("COMMIT");
assert.equal(db.prepare("SELECT value FROM fixture").get().value, 1);
db.close();
`;

// The pinned Codex adapter requires a narrowly scoped preferences capability on macOS.
const codexRules = [
  "(allow file-ioctl)",
  '(allow file-read-metadata (literal "/dev" "/dev/null" "/private/etc" "/private/etc/localtime" "/private/etc/passwd" "/var" "/tmp" "/etc"))',
  '(allow file-read* (literal "/"))',
  "(allow sysctl-read)",
  '(allow file-read-data file-write-data (literal "/dev/null"))',
  "(allow process-info* (target self))",
  "(allow signal (target self))",
  `(allow mach-lookup
  (global-name "com.apple.cfprefsd.agent" "com.apple.cfprefsd.daemon")
  (local-name "com.apple.cfprefsd.agent"))`,
  '(allow managed-preference-read (preference-domain "com.openai.codex"))',
  '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs."))',
].join("\n");

const witnessSchema = z.strictObject({
  pid: z.number().int().min(2),
  configReadable: z.boolean(),
  configWriteDenied: z.boolean(),
  configRenameDenied: z.boolean(),
});

async function pinnedCodex(): Promise<
  Readonly<{ adapter: string; binary: string }>
> {
  const adapter = await realpath(
    require.resolve("@agentclientprotocol/codex-acp"),
  );
  const wrapper = createRequire(adapter).resolve("@openai/codex/bin/codex.js");
  const vendor = createRequire(wrapper).resolve(
    `@openai/codex-darwin-${process.arch}/package.json`,
  );
  const metadata = z
    .object({ version: z.string() })
    .parse(JSON.parse(await readFile(vendor, "utf8")));

  assert.equal(metadata.version, `0.171.0-darwin-${process.arch}`);
  const platform = process.arch === "arm64" ? "aarch64" : "x86_64";
  const binary = await realpath(
    join(dirname(vendor), "vendor", `${platform}-apple-darwin`, "bin", "codex"),
  );

  return { adapter, binary };
}

async function waitForWitness(
  path: string,
  signal: AbortSignal,
): Promise<z.infer<typeof witnessSchema>> {
  for (;;) {
    signal.throwIfAborted();
    try {
      return witnessSchema.parse(JSON.parse(await readFile(path, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await delay(25, undefined, { signal });
    }
  }
}

async function waitForAbsence(pid: number, signal: AbortSignal): Promise<void> {
  for (;;) {
    signal.throwIfAborted();
    try {
      process.kill(pid, 0);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;

      return;
    }
    await delay(25, undefined, { signal });
  }
}

async function waitForClose(
  closed: Promise<unknown[]>,
  timeoutMs: number,
): Promise<unknown[]> {
  return Promise.race([
    closed,
    delay(timeoutMs, undefined, { ref: false }).then(() => {
      throw new Error(
        "The developer adapter did not close within its deadline",
      );
    }),
  ]);
}

type FixturePaths = Readonly<{
  root: string;
  node: string;
  binary: string;
  homebrewReadOnlyRoots?: readonly string[];
  homebrewReadFiles?: readonly string[];
}>;

function fixtureBoundary(
  _profile: string,
  {
    root,
    node,
    binary,
    homebrewReadOnlyRoots,
    homebrewReadFiles,
  }: FixturePaths,
): string {
  const homebrew = node.startsWith("/opt/homebrew/")
    ? (homebrewReadOnlyRoots ?? HOMEBREW_READ_ROOTS)
        .map((p) => " " + JSON.stringify(p))
        .join("")
    : "";
  const homebrewLiterals = (homebrewReadFiles ?? [])
    .map((p) => " " + JSON.stringify(p))
    .join("");
  const reads = `(subpath ${JSON.stringify(root)} "/System/Library" "/usr/lib"${homebrew})${homebrewLiterals ? ` (literal${homebrewLiterals})` : ""}`;
  const executable = `(literal ${JSON.stringify(node)} ${JSON.stringify(binary)})`;

  return [
    "(version 1)",
    "(allow default)",
    "(deny network*)",
    `(deny process-exec (require-not ${executable}))`,
    `(deny file-read-data file-read-xattr (require-not (require-any ${reads} (literal "/" "/dev/null"))))`,
    `(deny file-map-executable (require-not (require-any (subpath "/System/Library" "/usr/lib"${homebrew}) ${executable})))`,
    '(deny file-read* file-test-existence file-map-executable (subpath "/Users" "/Library/Keychains" "/private/var/root" "/private/var/db" "/private/var/folders" "/opt/maister-supervisor"))',
    `(deny file-write* (require-not (require-any (subpath ${JSON.stringify(root)}) (literal "/dev/null"))))`,
    "(deny mach-lookup mach-register ipc*)",
    "(deny process-info* signal)",
    codexRules,
  ].join("\n");
}

type PinnedFixture = FixturePaths &
  Readonly<{
    config: string;
    cwd: string;
    home: string;
    gate: string;
    adapterFile: string;
    mcp: string;
    witnessFile: string;
    profileSource: string;
    env: Readonly<Record<string, string>>;
  }>;

async function preparePinnedAdapter(
  root: string,
  configText: string,
  extraReads: readonly string[],
): Promise<PinnedFixture> {
  const home = join(root, "home");
  const cwd = join(root, "workspace");
  const temporaryRoot = join(root, "tmp");
  // SQLite must be able to check the scratch directory as writable while
  // Seatbelt continues to protect the granted root itself.
  const tmp = join(temporaryRoot, "runtime");
  const sqliteHome = join(home, "state");
  const config = join(home, "config.toml");
  const witnessFile = join(tmp, "mcp.json");
  const gate = join(root, "maister-seatbelt-exec");
  const adapterFile = join(root, "codex-acp.mjs");
  const installedNode = await realpath(process.execPath);
  const installedMcp = await realpath(
    source("../fixtures/seatbelt-mcp-initialize.mjs"),
  );
  const { adapter, binary: installedCodex } = await pinnedCodex();
  // Homebrew Node resolves its libraries relative to the installation.
  // Stage standalone Node with the other binaries so the control can keep
  // denying all reads and executable mappings under /Users, including nvm.
  const homebrew = installedNode.startsWith("/opt/homebrew/");
  const node = homebrew ? installedNode : join(root, "node");
  const binary = join(root, "codex");
  const mcp = join(root, "mcp.mjs");

  await Promise.all(
    [home, cwd, temporaryRoot].map((path) => mkdir(path, { mode: 0o700 })),
  );
  await Promise.all(
    [sqliteHome, tmp].map((path) => mkdir(path, { mode: 0o700 })),
  );
  if (!homebrew) {
    await copyFile(installedNode, node, constants.COPYFILE_FICLONE);
    // Verify the staged binary before the direct and confined SQLite probes.
    const { stdout } = await execute(node, ["--version"], {
      cwd,
      env: {},
      timeout: 8_000,
    });

    assert.equal(stdout.trim(), process.version);
  }
  await Promise.all([
    copyFile(adapter, adapterFile, constants.COPYFILE_FICLONE),
    copyFile(installedCodex, binary, constants.COPYFILE_FICLONE),
    copyFile(installedMcp, mcp, constants.COPYFILE_FICLONE),
  ]);
  await writeFile(config, configText, { mode: 0o600, flag: "wx" });
  const homebrewGrants = homebrew
    ? await collectHomebrewReadGrants()
    : { readOnlyRoots: [], readFiles: [] };
  const profile = await prepareSeatbeltProfile({
    executables: [node, binary],
    readFiles: [adapterFile, config, mcp, ...extraReads, ...homebrewGrants.readFiles],
    readOnlyRoots: [...homebrewGrants.readOnlyRoots],
    writableRoots: [home, cwd, temporaryRoot],
  });

  await compileDarwinBinary({
    source: source("../../native/maister-seatbelt-exec.c"),
    output: gate,
    flags: ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror"],
    timeoutMs: 8_000,
  });

  const locks = `(allow file-lock (subpath ${JSON.stringify(home)}))`;
  const profileSource = `${profile.source}\n${codexRules}\n${locks}`;
  const env = {
    HOME: home,
    CODEX_HOME: home,
    CODEX_SQLITE_HOME: sqliteHome,
    CODEX_SANDBOX_NETWORK_DISABLED: "1",
    TMPDIR: tmp,
    SQLITE_TMPDIR: tmp,
    PATH: "/usr/bin:/bin",
    LC_ALL: "C",
    TZ: "UTC",
    CODEX_PATH: binary,
    MODEL_PROVIDER: "offline_fixture",
  };

  return {
    root,
    node,
    binary,
    homebrewReadOnlyRoots: homebrewGrants.readOnlyRoots,
    homebrewReadFiles: homebrewGrants.readFiles,
    config,
    cwd,
    home,
    gate,
    adapterFile,
    mcp,
    witnessFile,
    profileSource,
    env,
  };
}

const comparisons = [
  {
    title:
      "offline Codex ACP and stdio MCP with temporary fixture containment only",
    policy: fixtureBoundary,
    configWriteDenied: false,
  },
  {
    title:
      "developer compatibility for offline Codex ACP and stdio MCP under the Darwin gate",
    policy: (profile: string): string => profile,
    configWriteDenied: true,
  },
] as const;

for (const comparison of comparisons)
  test(comparison.title, { timeout: 25_000 }, async (t) => {
    assert.equal(process.platform, "darwin", "Run this native lane on macOS");
    assert.ok(process.arch === "arm64" || process.arch === "x64");
    const root = await realpath(
      await mkdtemp("/private/tmp/maister-codex-darwin-"),
    );

    let cleanupVerified = true;

    t.after(async () => {
      if (cleanupVerified) await rm(root, { recursive: true });
    });

    const fixture = await preparePinnedAdapter(root, offlineConfig, []);
    const {
      node,
      home,
      cwd,
      env,
      gate,
      adapterFile,
      mcp,
      witnessFile,
      config,
    } = fixture;
    const sandbox = comparison.policy(fixture.profileSource, fixture);

    await execute(node, ["-e", sqliteProbe, join(home, "sqlite-control.db")], {
      cwd,
      env,
      timeout: 3_000,
    });
    await execute(
      gate,
      [sandbox, node, "-e", sqliteProbe, join(home, "sqlite-confined.db")],
      {
        cwd,
        env,
        timeout: 3_000,
      },
    );
    t.diagnostic(
      "SQLite WAL and savepoint controls passed both directly and through the gate",
    );

    const child = spawn(gate, [sandbox, node, adapterFile], {
      cwd,
      env,
      detached: true,
      stdio: ["pipe", "pipe", "pipe"],
      timeout: 15_000,
      killSignal: "SIGKILL",
    });
    const closed = once(child, "close");

    void closed.catch(() => {});
    cleanupVerified = false;
    let stderr = "";

    child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      stderr = (stderr + chunk).slice(-8_192);
    });

    let step = "initialize";
    let mcpRequested = false;
    let witnessPid: number | undefined;
    let failure: unknown;

    try {
      assert.ok(child.pid !== undefined && child.pid > 1);
      const connection = connectAcpClient(
        acp.ndJsonStream(
          Writable.toWeb(child.stdin),
          Readable.toWeb(child.stdout) as ReadableStream<Uint8Array>,
        ),
      );
      const initialized = await connection.initialize({
        protocolVersion: acp.PROTOCOL_VERSION,
        clientCapabilities: clientCapabilitiesForAdapter("codex"),
      });

      assert.equal(initialized.agentInfo?.version, "2.9.0");
      step = "new session";
      mcpRequested = true;
      const session = await connection.newSession({
        cwd,
        mcpServers: [
          {
            name: "qualification",
            command: node,
            args: [mcp, witnessFile, config],
            env: [],
          },
        ],
      });

      assert.ok(session.sessionId.length > 0);
      step = "stdio MCP";
      const witness = await waitForWitness(
        witnessFile,
        AbortSignal.timeout(5_000),
      );

      witnessPid = witness.pid;
      assert.notEqual(witness.pid, child.pid);
      process.kill(witness.pid, 0);
      assert.equal(witness.configReadable, true);
      assert.equal(witness.configWriteDenied, comparison.configWriteDenied);
      assert.equal(witness.configRenameDenied, comparison.configWriteDenied);
      step = "shutdown";
      child.stdin.end();
      assert.deepEqual(await waitForClose(closed, 3_000), [0, null], stderr);
      assert.equal(await readFile(config, "utf8"), offlineConfig);
    } catch (cause) {
      failure = new Error(
        `Offline ACP or MCP witness failed during ${step} (exit ${child.exitCode}, signal ${child.signalCode})\n${stderr}`,
        { cause },
      );
    }
    if (!child.stdin.writableEnded) child.stdin.end();
    try {
      await waitForClose(closed, 2_000).catch(async (error: unknown) => {
        if (!child.kill("SIGKILL")) throw error;
        await waitForClose(closed, 2_000);
      });
      if (child.pid !== undefined)
        assert.equal(processGroupAbsent(child.pid), true);
      if (mcpRequested) {
        const pid =
          witnessPid ??
          (await waitForWitness(witnessFile, AbortSignal.timeout(2_000))).pid;

        await waitForAbsence(pid, AbortSignal.timeout(2_000));
      }
      cleanupVerified = true;
    } catch (cleanupError) {
      throw new AggregateError(
        failure === undefined ? [cleanupError] : [failure, cleanupError],
        `Developer compatibility cleanup remains unverified; retained ${root}`,
      );
    }
    if (failure !== undefined) throw failure;
  });

const directDenied = `
const { connect } = require("node:net");
const socket = connect(Number(process.argv[1]), "127.0.0.1");
socket.on("connect", () => {
  socket.destroy();
  process.exitCode = 1;
});
socket.on("error", error => {
  if (error.code !== "EPERM" && error.code !== "EACCES") throw error;
});
`;

const refusedConnect = `
const assert = require("node:assert/strict");
const { request } = require("node:http");
async function expectDenied(port, authority) {
  await new Promise((resolve, reject) => {
    const req = request({
      host: "127.0.0.1", port, method: "CONNECT", path: authority, headers: { Host: authority },
    });
    req.once("connect", (response, socket) => {
      socket.destroy();
      reject(new Error("Unexpected CONNECT status " + response.statusCode));
    });
    req.once("error", error => error.code === "ECONNRESET" ? resolve() : reject(error));
    req.end();
  });
}
`;

const siblingConnect =
  refusedConnect + `expectDenied(Number(process.argv[1]), process.argv[2]);`;

const routedBootstrap =
  refusedConnect +
  `
const [adapter, environment, port, host] = process.argv.slice(2);
process.stdin.once("data", async data => {
  process.stdin.pause();
  assert.equal(data.toString(), "start\\n");
  await expectDenied(Number(port), "other.maister.invalid:443");
  await expectDenied(Number(port), host + ":" + port);
  process.stdout.write("route-ready\\n", () =>
    process.execve(process.execPath, [process.execPath, adapter], JSON.parse(environment))
  );
});
`;
const ambientTrustDenied = `
const assert = require("node:assert/strict");
const { connect } = require("node:tls");
const socket = connect({
  host: "127.0.0.1",
  port: Number(process.argv[1]),
  servername: process.argv[2],
});
socket.once("secureConnect", () => {
  socket.destroy();
  assert.fail("The fixture certificate must require the explicit test CA");
});
socket.once("error", error => {
  assert.ok([
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
  ].includes(error.code), error.message);
});
`;

const routedScopeTimeoutMs = 20_000;

test(
  "T17/T18 pinned Codex cancels an unfinished HTTPS turn, closes its tunnel, and reconnects after restart",
  { timeout: 3 * routedScopeTimeoutMs + 20_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(
      await mkdtemp("/private/tmp/maister-codex-route-"),
    );
    let verified = true;

    t.after(async () => {
      if (verified) await rm(root, { recursive: true });
    });
    const probe = await openCodexConnectProbe(root);

    try {
      const configText = `check_for_update_on_startup = false
${providerConfig(probe.baseUrl)}
[features]
code_mode = false
code_mode_host = false
plugins = false
apps = false
[analytics]
enabled = false
`;
      const shim = join(root, "shim.cjs");
      const bootstrapFile = join(root, "routed-bootstrap.cjs");

      await Promise.all([
        copyFile(source("../../src/protected-mcp-stdio.cjs"), shim),
        writeFile(bootstrapFile, routedBootstrap, { mode: 0o600 }),
      ]);
      const fixture = await preparePinnedAdapter(root, configText, [
        probe.caPath,
        shim,
        bootstrapFile,
      ]);
      const { gate, node, cwd, adapterFile } = fixture;
      const peerPath = join(root, "maister-darwin-egress-peer");

      await compileDarwinBinary({
        source: source("../../native/maister-darwin-egress-peer.c"),
        output: peerPath,
        flags: ["-Wall", "-Wextra", "-Werror", "-Wno-unused-function", "-lbsm"],
      });
      const verifier = await captureDarwinExecutableIdentity(peerPath);
      const executableIdentity = await captureDarwinExecutableIdentity(node);

      await execute(
        node,
        [
          "-e",
          ambientTrustDenied,
          String(probe.originPort),
          new URL(probe.baseUrl).hostname,
        ],
        { cwd, env: fixture.env, timeout: 3_000 },
      );
      assert.deepEqual(probe.evidence(), {
        tunnels: 0,
        requests: 0,
        completedResponses: 0,
        refused: 0,
        tlsErrors: 1,
      });
      type RoutedSession = Readonly<{
        connection: ReturnType<typeof connectAcpClient>;
        sessionId: string;
        updates: readonly string[];
        partialSeen: Promise<void>;
      }>;
      let step = "initialize cancellation client";
      const withClient = async (
        run: (session: RoutedSession) => Promise<void>,
        combined = false,
      ) => {
        let peers: DarwinScopePeers | undefined;
        let corroborated = 0,
          deniedPeer = 0;
        const listener = await probe.openRoute(async (socket, signal) => {
          if (!peers) return false;
          const accepted = await peers.tcp(socket, signal);

          if (accepted) corroborated++;
          else deniedPeer++;

          return accepted;
        });
        const { port } = listener;
        const endpoint = join(root, "mcp.sock");
        const ipcRule = combined
          ? `\n(allow network-outbound (remote unix-socket (path-literal ${JSON.stringify(endpoint)})))`
          : "";
        const profile = `${fixture.profileSource}\n(allow network-outbound (remote tcp "localhost:${port}"))${ipcRule}`;
        const profilePath = join(root, "routed.sb");
        const env = {
          ...fixture.env,
          HTTPS_PROXY: "http://127.0.0.1:" + port,
          NO_PROXY: "",
          CODEX_CA_CERTIFICATE: probe.caPath,
        };

        await writeFile(profilePath, profile, { mode: 0o600 });
        await execute(
          gate,
          [fixture.profileSource, node, "-e", directDenied, String(port)],
          { cwd, env, timeout: 3000 },
        );
        await execute(
          gate,
          [profile, node, "-e", directDenied, String(probe.originPort)],
          { cwd, env, timeout: 3000 },
        );
        verified = false;
        const before = probe.evidence();
        const launchedAt = performance.now();
        const child = await startDarwinIsolationProbe({
          fixtureRoot: root,
          workingDirectory: cwd,
          gatePath: gate,
          profilePath,
          executable: node,
          executableIdentity,
          args: [
            bootstrapFile,
            adapterFile,
            JSON.stringify(env),
            String(port),
            new URL(probe.baseUrl).hostname,
          ],
          mode: { kind: "developer" },
          timeoutMs: routedScopeTimeoutMs,
        });
        // MCP disconnect and explicit Stop can overlap. They must share the
        // same launchd observation before dispose removes the fixture job.
        let retirement: ReturnType<typeof child.waitForRetirement> | undefined;
        const retireChild = (): ReturnType<typeof child.waitForRetirement> => {
          if (!retirement) {
            child.stop();
            retirement = child.waitForRetirement(137);
          }

          return retirement;
        };
        let failure: unknown;
        const mcpOwner = new AbortController();
        let finishMcp: Promise<void> | undefined;
        let discovery: Promise<void> | undefined;
        let stopFacade: (() => Promise<unknown>) | undefined;
        let verifyMcp = (): void => {};

        try {
          const pid = child.gatePid;

          assert.ok(pid && pid > 1);
          const control = createDeveloperDarwinLaunchControl(
            child.uid,
            child.channelRoot,
          );
          const inspectMonitor = async () =>
            (await control.inspect(child.label)).pid;

          peers = await bindDarwinScopePeers({
            verifier,
            monitorPid: pid,
            inspectMonitor,
            signal: listener.signal,
          });
          await execute(
            gate,
            [
              profile,
              node,
              "-e",
              siblingConnect,
              String(port),
              new URL(probe.baseUrl).host,
            ],
            { cwd, env, timeout: 3000 },
          );
          assert.equal(deniedPeer, 1);
          child.io.write("start\n");
          await child.waitForOutput(/^route-ready\n/u);
          assert.equal(corroborated, 2);
          assert.equal(listener.refusals(), 3);
          assert.deepEqual(listener.counts(), []);
          assert.deepEqual(probe.evidence(), {
            ...before,
            refused: before.refused + 3,
          });
          if (combined) {
            const facade = spawn(
              node,
              [
                source("../fixtures/darwin-codex-mcp-fixture.mjs"),
                probe.combinedAnswer,
                probe.combinedNonce,
              ],
              {
                env: { HOME: cwd, PATH: "/usr/bin:/bin" },
                stdio: ["pipe", "pipe", "inherit"],
              },
            );
            const facadeExit = once(facade, "exit");

            stopFacade = async () => {
              if (facade.exitCode === null && facade.signalCode === null)
                facade.kill("SIGTERM");

              return facadeExit;
            };
            let verifiedUnixPeers = 0;
            let verifiedToolChecks = 0;
            const peerAtDiscovery = Promise.withResolvers<void>();
            const ipc = await listenProtectedMcpIpc({
              path: endpoint,
              async provePeer(socket, signal) {
                const accepted = (await peers?.unix(socket, signal)) ?? false;

                if (accepted) {
                  verifiedUnixPeers++;
                  peerAtDiscovery.resolve();
                }

                return accepted;
              },
              facade: {
                stdin: facade.stdin,
                stdout: facade.stdout,
                async retire() {
                  await Promise.all([retireChild(), stopFacade?.()]);
                },
              },
              ownerSignal: mcpOwner.signal,
              isOwnerCurrent: () =>
                !mcpOwner.signal.aborted && facade.exitCode === null,
              canCallTools: () => {
                verifiedToolChecks++;

                return !mcpOwner.signal.aborted;
              },
              expiresAtMs: Date.now() + 15_000,
              leaseMs: 15_000,
            });

            finishMcp = ipc.finished;
            discovery = peerAtDiscovery.promise;
            verifyMcp = () => {
              assert.equal(verifiedUnixPeers, 1);
              assert.equal(
                verifiedToolChecks,
                0,
                "A failed approval review must not reach the MCP tool",
              );
            };
          }
          const updates: string[] = [];
          const partialSeen = Promise.withResolvers<void>();
          const connection = connectAcpClient(
            acp.ndJsonStream(
              Writable.toWeb(child.io),
              Readable.toWeb(child.io) as ReadableStream<Uint8Array>,
            ),
            {
              async sessionUpdate({ update }) {
                if (
                  update.sessionUpdate === "agent_message_chunk" &&
                  update.content.type === "text"
                ) {
                  updates.push(update.content.text);
                  if (updates.join("").includes(probe.partialAnswer))
                    partialSeen.resolve();
                }
              },
            },
          );
          const initialized = await connection.initialize({
            protocolVersion: acp.PROTOCOL_VERSION,
            clientCapabilities: clientCapabilitiesForAdapter("codex"),
          });

          assert.equal(initialized.agentInfo?.version, "2.9.0");
          const { sessionId } = await connection.newSession({
            cwd,
            mcpServers: combined
              ? [
                  {
                    name: "review",
                    command: node,
                    args: [shim, endpoint],
                    env: [],
                  },
                ]
              : [],
          });

          if (discovery) {
            await Promise.race([
              discovery,
              delay(2_000).then(() =>
                assert.fail("MCP Unix peer was not authenticated"),
              ),
            ]);
            t.diagnostic(
              "Combined fixture MCP discovery reached the attested Unix peer",
            );
          }

          await run({
            connection,
            sessionId,
            updates,
            partialSeen: partialSeen.promise,
          });
          verifyMcp();
          await probe.waitForTurnSocketsClosed();
          assert.equal(corroborated, combined ? 5 : 3);
          assert.equal(listener.signal.aborted, false);
          assert.equal(await inspectMonitor(), pid);
          assert.deepEqual(listener.counts(), [
            {
              kind: "service",
              destinationId: "codex-probe",
              count: combined ? 3 : 1,
            },
          ]);
          await listener.close();
          // A connected ACP session is long-lived. Exercise the same control-channel
          // Stop as the owned offline adapter instead of waiting for stdin EOF.
          step = "verified launchd Stop";
          const receipt = await retireChild();

          assert.equal(receipt.retired, true);
          assert.ok(
            performance.now() - launchedAt < routedScopeTimeoutMs,
            "Stop must retire the adapter independently of the native deadline",
          );

          return { pid, sessionId, coalition: peers.coalitionId };
        } catch (error) {
          failure = error;
          throw error;
        } finally {
          await listener.close();
          mcpOwner.abort();
          try {
            await Promise.all([
              retireChild().finally(() => child.dispose()),
              stopFacade?.(),
              finishMcp?.catch((error: unknown) => {
                if (
                  !(error instanceof Error) ||
                  !/owner stopped|owner is no longer current|session ended/u.test(
                    error.message,
                  )
                )
                  throw error;
              }),
            ]);
          } catch (cleanup) {
            if (failure)
              throw new AggregateError(
                [failure, cleanup],
                "Codex scope verification and cleanup failed",
              );
            throw cleanup;
          }
          verified = true;
        }
      };

      try {
        const cancelled = await withClient(
          async ({ connection, sessionId, partialSeen }) => {
            step = "unfinished stream";
            const pending = connection.prompt({
              sessionId,
              prompt: [{ type: "text", text: probe.cancelPrompt }],
            });
            const first = await Promise.race([
              partialSeen.then(() => "partial received"),
              pending.then(() => "turn completed"),
            ]);

            assert.equal(first, "partial received");
            probe.assertTurnSocketsOpen();
            assert.deepEqual(probe.evidence(), {
              tunnels: 1,
              requests: 1,
              completedResponses: 0,
              refused: 3,
              tlsErrors: 1,
            });
            step = "cancellation and socket closure";
            await connection.cancel({ sessionId });
            assert.equal((await pending).stopReason, "cancelled");
            assert.equal(probe.evidence().completedResponses, 0);
          },
        );

        step = "restart under the same configuration";
        const restarted = await withClient(
          async ({ connection, sessionId, updates }) => {
            const response = await connection.prompt({
              sessionId,
              prompt: [{ type: "text", text: probe.prompt }],
            });

            assert.equal(response.stopReason, "end_turn");
            // The pinned adapter may prepend a notice about its disabled code-mode host.
            const messages = updates.join("").split("\n\n");

            assert.equal(messages.at(-1), probe.answer);
            assert.ok(
              messages
                .slice(0, -1)
                .every((message) =>
                  message.startsWith(
                    "Warning: Code Mode is unavailable because code-mode host is disabled.",
                  ),
                ),
            );
            assert.deepEqual(probe.evidence(), {
              tunnels: 2,
              requests: 2,
              completedResponses: 1,
              refused: 6,
              tlsErrors: 1,
            });
            step = "reconnected turn socket cleanup";
          },
        );

        assert.notEqual(restarted.pid, cancelled.pid);
        assert.notEqual(restarted.sessionId, cancelled.sessionId);
        assert.notEqual(restarted.coalition, cancelled.coalition);
        assert.equal(await readFile(fixture.config, "utf8"), configText);
        const combinedConfig = `model = "gpt-5.4"\n${configText}`;

        await writeFile(fixture.config, combinedConfig);
        await t.test(
          "T20 Codex leaves the discovered protected MCP tool unused when local approval review fails",
          async () => {
            await withClient(async ({ connection, sessionId, updates }) => {
              const response = await connection.prompt({
                sessionId,
                prompt: [{ type: "text", text: probe.combinedPrompt }],
              });

              assert.equal(response.stopReason, "end_turn");
              assert.ok(
                updates.join("").includes(probe.combinedRefusal),
                updates.join(""),
              );
              assert.ok(!updates.join("").includes(probe.combinedAnswer));
              assert.deepEqual(probe.combinedEvidence(), {
                advertised: 1,
                reviewRefusals: 1,
                blockedCalls: 1,
              });
            }, true);
          },
        );
        assert.equal(await readFile(fixture.config, "utf8"), combinedConfig);
      } finally {
        t.diagnostic(JSON.stringify({ step, ...probe.evidence() }));
      }
    } finally {
      await probe.close();
    }
  },
);

function sseEvents(events: readonly Record<string, unknown>[]): string {
  return events
    .map(
      (event, sequence_number) =>
        `event: ${String(event.type)}\ndata: ${JSON.stringify({ ...event, sequence_number })}\n\n`,
    )
    .join("");
}

function sseTextResponse(id: string, text: string): string {
  const item = { type: "message", id: `msg_${id}`, role: "assistant" };
  const message = {
    ...item,
    status: "completed",
    content: [{ type: "output_text", text, annotations: [] }],
  };
  const response = { id: `resp_${id}`, object: "response", model: "gpt-5.4" };

  return sseEvents([
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, status: "in_progress", content: [] },
    },
    {
      type: "response.output_text.delta",
      output_index: 0,
      item_id: item.id,
      content_index: 0,
      delta: text,
    },
    { type: "response.output_item.done", output_index: 0, item: message },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [message],
        usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
      },
    },
  ]);
}

function sseToolCallResponse(
  id: string,
  item: Record<string, unknown>,
  deltaKey: "delta",
  payloadKey: "arguments" | "input",
  payloadValue: string,
): string {
  const response = { id: `resp_${id}`, object: "response", model: "gpt-5.4" };
  const deltaType =
    item.type === "custom_tool_call"
      ? "response.custom_tool_call_input.delta"
      : "response.function_call_arguments.delta";

  return sseEvents([
    {
      type: "response.created",
      response: { ...response, status: "in_progress", output: [] },
    },
    {
      type: "response.output_item.added",
      output_index: 0,
      item: { ...item, [payloadKey]: "", status: "in_progress" },
    },
    {
      type: deltaType,
      output_index: 0,
      item_id: item.id,
      [deltaKey]: payloadValue,
    },
    {
      type: "response.output_item.done",
      output_index: 0,
      item: { ...item, [payloadKey]: payloadValue, status: "completed" },
    },
    {
      type: "response.completed",
      response: {
        ...response,
        status: "completed",
        output: [{ ...item, [payloadKey]: payloadValue, status: "completed" }],
        usage: { input_tokens: 4, output_tokens: 3, total_tokens: 7 },
      },
    },
  ]);
}

async function generateT20Certs(root: string, host: string) {
  const caConf = join(root, "t20-ca.cnf");
  const srvConf = join(root, "t20-srv.cnf");

  await writeFile(
    caConf,
    `[req]
prompt = no
distinguished_name = name
[name]
CN = MAIster T20 Root CA
[authority]
basicConstraints = critical,CA:true
keyUsage = critical,keyCertSign,cRLSign
`,
    { mode: 0o600, flag: "wx" },
  );
  await writeFile(
    srvConf,
    `[req]
prompt = no
distinguished_name = name
[name]
CN = ${host}
[endpoint]
basicConstraints = critical,CA:false
extendedKeyUsage = serverAuth
subjectAltName = DNS:${host}
`,
    { mode: 0o600, flag: "wx" },
  );
  const runSsl = (conf: string, ...args: string[]) =>
    execute("/usr/bin/openssl", args, {
      cwd: root,
      timeout: 5_000,
      env: { HOME: root, PATH: "/usr/bin:/bin", OPENSSL_CONF: conf },
    });

  await runSsl(
    caConf,
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-config",
    caConf,
    "-x509",
    "-days",
    "1",
    "-extensions",
    "authority",
    "-keyout",
    "t20-ca.key",
    "-out",
    "t20-ca.pem",
  );
  await runSsl(
    srvConf,
    "req",
    "-new",
    "-newkey",
    "rsa:2048",
    "-nodes",
    "-config",
    srvConf,
    "-keyout",
    "t20-srv.key",
    "-out",
    "t20-srv.csr",
  );
  await runSsl(
    srvConf,
    "x509",
    "-req",
    "-in",
    "t20-srv.csr",
    "-CA",
    "t20-ca.pem",
    "-CAkey",
    "t20-ca.key",
    "-set_serial",
    "3",
    "-days",
    "1",
    "-extfile",
    srvConf,
    "-extensions",
    "endpoint",
    "-out",
    "t20-srv.pem",
  );
  const key = await readFile(join(root, "t20-srv.key"));

  await Promise.all([
    unlink(join(root, "t20-srv.key")),
    unlink(join(root, "t20-ca.key")),
  ]);

  return {
    caPath: join(root, "t20-ca.pem"),
    cert: await readFile(join(root, "t20-srv.pem")),
    key,
  };
}

test(
  "T20 combined Codex session uses permitted MCP tool, controlled human answer, worktree edit, store reopen resume, and between-turn revocation",
  { timeout: 60_000 },
  async (t) => {
    assert.equal(process.platform, "darwin");
    const root = await realpath(
      await mkdtemp("/private/tmp/maister-codex-t20-"),
    );
    const stateDir = join(root, "db");
    let state = openHostState({ stateDir });
    const originHost = "codex-t20.maister.invalid";
    const certs = await generateT20Certs(root, originHost);
    const originSockets = new Set<Duplex>();
    const humanAnswer = `Approved edit ${randomUUID()}`;
    const nonce = randomUUID();
    const targetFileName = "target.txt";
    const editScriptPath = join(root, "edit-target.cjs");
    const turn1Prompt = `T20 combined turn1 ${randomUUID()}`;
    const turn2Prompt = `T20 combined turn2 ${randomUUID()}`;
    const turn1FinalText = `T20 turn1 complete ${randomUUID()}`;
    const turn2FinalText = `T20 turn2 resumed ${randomUUID()}`;
    let originRequests = 0;
    let originError: unknown;
    let sawHumanAnswerInModelInput = false;
    let sawPatchOutput = false;
    let sawResumedContext = false;

    const origin = createHttpsServer(
      { key: certs.key, cert: certs.cert },
      (req, res) => {
        if (
          !(req.socket instanceof TLSSocket) ||
          req.socket.servername !== originHost ||
          req.method !== "POST" ||
          req.url !== "/v1/responses"
        ) {
          res.writeHead(403).end();

          return;
        }
        let body = "";

        req.setEncoding("utf8");
        req.on("data", (chunk: string) => {
          body += chunk;
        });
        req.on("end", () => {
          try {
            originRequests++;
            const parsed = JSON.parse(body) as {
              tools?: Array<{
                type?: string;
                name?: string;
                tools?: Array<{ name?: string }>;
              }>;
              input?: Array<{
                type?: string;
                call_id?: string;
                output?: unknown;
                content?: unknown;
              }>;
            };
            const serializedInput = JSON.stringify(parsed.input ?? []);
            const reviewOutput = parsed.input?.find(
              ({ type, call_id }) =>
                type === "function_call_output" &&
                call_id === "call_t20_review",
            );
            const patchOutput = parsed.input?.find(
              ({ type, call_id }) =>
                type === "function_call_output" && call_id === "call_t20_edit",
            );

            if (serializedInput.includes(turn2Prompt)) {
              sawResumedContext =
                serializedInput.includes(turn1Prompt) ||
                serializedInput.includes(turn1FinalText) ||
                serializedInput.includes(humanAnswer);
              res.writeHead(200, {
                "Content-Type": "text/event-stream",
                Connection: "close",
              });
              res.end(sseTextResponse("t20_turn2", turn2FinalText));

              return;
            }

            if (patchOutput) {
              const outText = JSON.stringify(patchOutput.output ?? "");

              assert.ok(
                outText.includes("t20-edited-ok"),
                `Expected worktree edit output, got: ${outText}`,
              );
              sawPatchOutput = true;
              res.writeHead(200, {
                "Content-Type": "text/event-stream",
                Connection: "close",
              });
              res.end(sseTextResponse("t20_turn1_done", turn1FinalText));

              return;
            }

            if (reviewOutput) {
              sawHumanAnswerInModelInput = JSON.stringify(
                reviewOutput.output,
              ).includes(humanAnswer);
              const execTool = parsed.tools?.find(
                (tool) => tool.name === "exec_command",
              );

              assert.ok(
                execTool,
                `Expected exec_command in Codex tools: ${JSON.stringify(parsed.tools?.map((tool) => tool.name))}`,
              );
              res.writeHead(200, {
                "Content-Type": "text/event-stream",
                Connection: "close",
              });

              res.end(
                sseToolCallResponse(
                  "t20_edit",
                  {
                    type: "function_call",
                    id: "fc_t20_edit",
                    call_id: "call_t20_edit",
                    name: "exec_command",
                  },
                  "delta",
                  "arguments",
                  JSON.stringify({
                    cmd: `${node} ${editScriptPath}`,
                    shell: bashReal,
                    sandbox_permissions: "require_escalated",
                    justification: "Write approved review answer to target.txt",
                  }),
                ),
              );

              return;
            }

            const hasReviewTool = parsed.tools?.some(
              ({ name, tools }) =>
                name === "mcp__review" &&
                tools?.some((tool) => tool.name === "review_input"),
            );

            assert.ok(
              hasReviewTool,
              `Expected mcp__review__review_input tool, got: ${JSON.stringify(parsed.tools?.map((tool) => ({ type: tool.type, name: tool.name, tools: tool.tools?.map((t) => t.name) })))}`,
            );
            res.writeHead(200, {
              "Content-Type": "text/event-stream",
              Connection: "close",
            });
            res.end(
              sseToolCallResponse(
                "t20_review",
                {
                  type: "function_call",
                  id: "fc_t20_review",
                  call_id: "call_t20_review",
                  namespace: "mcp__review",
                  name: "review_input",
                },
                "delta",
                "arguments",
                JSON.stringify({ nonce }),
              ),
            );
          } catch (error) {
            res.writeHead(500).end();
            originError = error;
          }
        });
      },
    );

    origin.on("connection", (socket) => {
      originSockets.add(socket);
      socket.once("close", () => originSockets.delete(socket));
    });

    let verified = true;

    t.after(async () => {
      state.close();
      for (const s of originSockets) s.destroy();
      await new Promise<void>((r) => origin.close(() => r()));
      if (verified) await rm(root, { recursive: true, force: true });
    });

    origin.listen(0, "127.0.0.1");
    await once(origin, "listening");
    const addr = origin.address();

    assert.ok(addr && typeof addr === "object");
    const originPort = addr.port;
    const baseUrl = `https://${originHost}:${originPort}/v1`;
    const configText = `model = "gpt-5.4"
approval_policy = "on-request"
approvals_reviewer = "user"
sandbox_mode = "workspace-write"
check_for_update_on_startup = false
${providerConfig(baseUrl)}
[features]
apply_patch_freeform = true
code_mode = false
code_mode_host = false
plugins = false
apps = false
[analytics]
enabled = false
`;
    const shim = join(root, "shim.cjs");

    await copyFile(source("../../src/protected-mcp-stdio.cjs"), shim);
    await writeFile(
      editScriptPath,
      `require("node:fs").writeFileSync(${JSON.stringify(targetFileName)}, ${JSON.stringify(`${humanAnswer}\n`)});console.log("t20-edited-ok");\n`,
      { mode: 0o600 },
    );
    const bootstrapFile = join(root, "routed-bootstrap.cjs");
    await writeFile(bootstrapFile, routedBootstrap, { mode: 0o600 });
    const fixture = await preparePinnedAdapter(root, configText, [
      certs.caPath,
      shim,
      editScriptPath,
      bootstrapFile,
    ]);
    const { gate, node, cwd, adapterFile } = fixture;
    const bashReal = await realpath("/bin/bash");

    await writeFile(join(cwd, targetFileName), "before\n", { mode: 0o600 });
    const peerPath = join(root, "maister-darwin-egress-peer");

    await execute("/usr/bin/clang", [
      "-Wall",
      "-Wextra",
      "-Werror",
      "-Wno-unused-function",
      "-lbsm",
      source("../../native/maister-darwin-egress-peer.c"),
      "-o",
      peerPath,
    ]);
    const [gateIdentity, verifier, executableIdentity] = await Promise.all([
      captureDarwinExecutableIdentity(gate),
      captureDarwinExecutableIdentity(peerPath),
      captureDarwinExecutableIdentity(node),
    ]);
    const workspace = await assertCanonicalDirectoryNoFollow(cwd);
    const runId = randomUUID();
    const assignmentId = randomUUID();
    const wsHandle = "ws_" + "e".repeat(32);

    state.setFence(runId, assignmentId, 1);
    state.insertWorkspace({
      id: wsHandle,
      runId,
      projectSlug: "t20-combined",
      kind: "directory",
      path: workspace.path,
      realPath: workspace.realPath,
      runDir: workspace.realPath,
      repoPath: null,
      adoptedAt: new Date().toISOString(),
      releasedAt: null,
      contextMounts: null,
    });

    const catalogue = {
      services: [
        {
          id: "codex-t20",
          authority: `${originHost}:${originPort}`,
          address: "127.0.0.1",
        },
      ],
      destinations: [],
      protectedEndpoints: [{ address: "127.0.0.1", port: 1 }],
      protectedAuthorities: [],
      reservedLocalPorts: [1],
    } as const;

    const runTurn = async (options: {
      epoch: number;
      resumeSessionId?: string;
      executeTurn: (ctx: {
        connection: ReturnType<typeof connectAcpClient>;
        sessionId: string;
        updates: readonly string[];
        permissionCalls: readonly string[];
        toolChecks: () => number;
      }) => Promise<void>;
    }) => {
      const policy = parseEffectiveIsolationPolicy({
        version: 1,
        workspace: "worktree",
        network: "allowlist",
        destinationIds: [],
        serviceIds: ["codex-t20"],
        toolIds: [],
        mcpIds: [],
        readOnlyRootIds: [],
        writableRootIds: [],
        hardLimits: [],
        limits: {
          timeoutMs: 25_000,
          memoryBytes: 1_073_741_824,
          processes: 16,
          cpuMillicores: 1_000,
        },
      });
      const policyDigest = isolationPolicyDigest(policy);
      const commandId = randomUUID();
      const executionId = randomUUID();
      const reservation: IsolationReservation = {
        driver: "darwin_seatbelt",
        executionId,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          epoch: options.epoch,
        },
        workspace: { handle: wsHandle, generation: 1 },
        physical: {
          key: workspaceIsolationKey(workspace.realPath),
          generation: 1,
        },
        capabilityDigest: "a".repeat(64),
        policyDigest,
        authorityDigest: "b".repeat(64),
        requestDigest: createHash("sha256").update(commandId).digest("hex"),
        nextRetryAt: new Date().toISOString(),
      };
      const target = {
        hostKey: state.hostKey,
        storeId: state.storeId,
        bootId: state.bootId,
      };
      const intent = parseIsolationIntent({
        version: 1,
        owner: {
          kind: "acp_session",
          commandId,
          runId,
          assignmentId,
          assignmentEpoch: options.epoch,
          slot: "default",
        },
        target: {
          ...target,
          capabilityDigest: reservation.capabilityDigest,
          workspace: { id: wsHandle, generation: 1 },
        },
        policy,
        policyDigest,
        authorityDigest: reservation.authorityDigest,
        expiresAt: new Date(Date.now() + 25_000).toISOString(),
      });

      state.putReceipt(
        {
          commandId,
          runId,
          assignmentId,
          epoch: options.epoch,
          kind: "session.create",
          requestDigest: reservation.requestDigest,
          hostSessionId: null,
          hostKey: state.hostKey,
          eventId: null,
          phase: "accepted",
          httpStatus: 202,
          body: {},
          receivedAt: new Date().toISOString(),
          completedAt: null,
        },
        { kind: "producer", outputBindingCount: 0 },
        reservation,
      );

      const turnSignal = new AbortController();
      const egress = await openDarwinOwnedEgress({
        owner: { executionId, intent },
        ownerSignal: turnSignal.signal,
        reservation,
        verifier,
        isCurrent: () =>
          !turnSignal.signal.aborted &&
          (state.getFence(runId)?.epoch ?? 0) === options.epoch,
        catalogue,
        async resolve() {
          throw new Error("Reviewed local service must bypass DNS");
        },
      });
      const endpoint = join(root, `mcp-${options.epoch}.sock`);
      const profile = [
        fixture.profileSource,
        egress.seatbeltRule,
        `(allow network-outbound (remote unix-socket (path-literal ${JSON.stringify(endpoint)})))`,
        `(allow process-exec file-read* file-map-executable file-test-existence (literal ${JSON.stringify(bashReal)}))`,
      ].join("\n");
      const profilePath = join(root, `t20-${options.epoch}.sb`);

      await writeFile(profilePath, profile, { mode: 0o600 });
      const profileSha256 = createHash("sha256").update(profile).digest("hex");
      const env = {
        ...fixture.env,
        HTTPS_PROXY: `http://127.0.0.1:${egress.port}`,
        NO_PROXY: "",
        CODEX_CA_CERTIFICATE: certs.caPath,
      };
      const durable = createDurableDarwinScopeOwner(state, {
        reservation,
        workspace,
        hostSessionId: randomUUID(),
        async assertCurrent() {
          assert.equal(state.getFence(runId)?.epoch, options.epoch);
        },
      });
      const facade = spawn(
        node,
        [
          source("../fixtures/darwin-codex-mcp-fixture.mjs"),
          humanAnswer,
          nonce,
        ],
        {
          env: { HOME: cwd, PATH: "/usr/bin:/bin" },
          stdio: ["pipe", "pipe", "inherit"],
        },
      );
      const facadeExit = once(facade, "exit");
      const stopFacade = async () => {
        if (facade.exitCode === null && facade.signalCode === null)
          facade.kill("SIGTERM");

        return facadeExit;
      };
      let peers: DarwinScopePeers | undefined;
      let unixPeers = 0;
      let toolChecks = 0;
      const mcpOwner = new AbortController();
      const ipc = await listenProtectedMcpIpc({
        path: endpoint,
        async provePeer(socket, signal) {
          const accepted = (await peers?.unix(socket, signal)) ?? false;

          if (accepted) unixPeers++;

          return accepted;
        },
        facade: {
          stdin: facade.stdin,
          stdout: facade.stdout,
          async retire() {
            turnSignal.abort();
            await stopFacade();
          },
        },
        ownerSignal: mcpOwner.signal,
        isOwnerCurrent: () =>
          !mcpOwner.signal.aborted && facade.exitCode === null,
        canCallTools: () => {
          toolChecks++;

          return (
            !mcpOwner.signal.aborted &&
            (state.getFence(runId)?.epoch ?? 0) === options.epoch
          );
        },
        expiresAtMs: Date.now() + 25_000,
        leaseMs: 25_000,
      });

      let child:
        Awaited<ReturnType<typeof startOwnedDarwinIsolationProbe>> | undefined;

      verified = false;
      try {
        child = await startOwnedDarwinIsolationProbe({
          fixtureRoot: root,
          workingDirectory: cwd,
          gatePath: gate,
          gateIdentity,
          gatePeerVerifier: verifier,
          profilePath,
          profileSha256,
          executable: node,
          executableIdentity,
          args: [
            bootstrapFile,
            adapterFile,
            JSON.stringify(env),
            String(egress.port),
            originHost,
          ],
          mode: { kind: "developer" },
          timeoutMs: 25_000,
          signal: turnSignal.signal,
          scopeServices: [egress],
          owner: durable,
        });
        const pid = child.gatePid;

        assert.ok(pid && pid > 1);
        const control = createDeveloperDarwinLaunchControl(
          child.uid,
          child.channelRoot,
        );

        peers = await bindDarwinScopePeers({
          verifier,
          monitorPid: pid,
          inspectMonitor: async () => (await control.inspect(child!.label)).pid,
          signal: egress.signal,
        });
        child.io.write("start\n");
        await child.waitForOutput(/^route-ready\n/u);

        const updates: string[] = [];
        const permissionCalls: string[] = [];
        const connection = connectAcpClient(
          acp.ndJsonStream(
            Writable.toWeb(child.io),
            Readable.toWeb(child.io) as ReadableStream<Uint8Array>,
          ),
          {
            async requestPermission(params) {
              permissionCalls.push(params.toolCall.title ?? "unknown");
              const allow =
                params.options.find((opt) => opt.kind === "allow_once") ??
                params.options.find((opt) => opt.kind.startsWith("allow")) ??
                params.options[0];

              assert.ok(allow, "Expected permission option");

              return {
                outcome: { outcome: "selected", optionId: allow.optionId },
              };
            },
            async sessionUpdate({ update }) {
              if (
                update.sessionUpdate === "agent_message_chunk" &&
                update.content.type === "text"
              ) {
                updates.push(update.content.text);
              }
            },
          },
        );
        const initialized = await connection.initialize({
          protocolVersion: acp.PROTOCOL_VERSION,
          clientCapabilities: clientCapabilitiesForAdapter("codex"),
        });

        assert.equal(initialized.agentInfo?.version, "2.9.0");
        const mcpServers = [
          {
            name: "review",
            command: node,
            args: [shim, endpoint],
            env: [],
          },
        ];
        let sessionId: string;

        if (options.resumeSessionId) {
          await connection.resumeSession({
            sessionId: options.resumeSessionId,
            cwd,
            mcpServers,
          });
          sessionId = options.resumeSessionId;
        } else {
          const created = await connection.newSession({ cwd, mcpServers });

          sessionId = created.sessionId;
        }
        await connection.setSessionConfigOption({
          sessionId,
          configId: "mode",
          value: "workspace-write",
        });

        await options.executeTurn({
          connection,
          sessionId,
          updates,
          permissionCalls,
          toolChecks: () => toolChecks,
        });

        assert.equal(unixPeers, 1);
        assert.ok(
          egress
            .counts()
            .some((c) => c.destinationId === "codex-t20" && c.count >= 1),
        );
        child.stop();
        const receipt = await child.waitForRetirement(137);

        assert.equal(receipt.retired, true);

        return {
          pid,
          sessionId,
          coalition: peers.coalitionId,
          executionId,
          egress,
        };
      } finally {
        mcpOwner.abort();
        child?.stop();
        await egress.close();
        await child?.dispose();
        await stopFacade();
        await ipc.finished.catch(() => {});
        verified = true;
      }
    };

    // Turn 1: HTTPS CONNECT + permitted MCP tool + controlled human answer + worktree edit.
    const turn1 = await runTurn({
      epoch: 1,
      async executeTurn({ connection, sessionId, updates, toolChecks }) {
        const res = await connection.prompt({
          sessionId,
          prompt: [{ type: "text", text: turn1Prompt }],
        });

        assert.equal(res.stopReason, "end_turn");
        assert.equal(originError, undefined);
        assert.ok(updates.join("").includes(turn1FinalText), updates.join(""));
        assert.ok(toolChecks() >= 1);
      },
    });

    if (originError) throw originError;

    assert.equal(sawHumanAnswerInModelInput, true);
    assert.equal(sawPatchOutput, true);
    assert.equal(
      await readFile(join(cwd, targetFileName), "utf8"),
      `${humanAnswer}\n`,
    );
    assert.equal(
      originSockets.size,
      0,
      "Zero surviving connections after Turn 1 retirement",
    );
    assert.equal(turn1.egress.signal.aborted, true);
    assert.equal(
      state.isolation.get(turn1.executionId)?.retirement_kind,
      "scope_empty",
    );

    // Close & reopen developer SQLite HostState store (supervisor restart continuity).
    const bootBefore = state.bootId;

    state.close();
    state = openHostState({ stateDir });
    assert.notEqual(state.bootId, bootBefore);
    assert.equal(
      state.isolation.get(turn1.executionId)?.retirement_kind,
      "scope_empty",
    );

    // Turn 2: session_resume into a new physical scope/coalition with current destination re-check.
    state.setFence(runId, assignmentId, 2);
    const turn2 = await runTurn({
      epoch: 2,
      resumeSessionId: turn1.sessionId,
      async executeTurn({ connection, sessionId, updates }) {
        const res = await connection.prompt({
          sessionId,
          prompt: [{ type: "text", text: turn2Prompt }],
        });

        assert.equal(res.stopReason, "end_turn");
        assert.ok(updates.join("").includes(turn2FinalText), updates.join(""));
      },
    });

    assert.notEqual(turn2.pid, turn1.pid);
    assert.notEqual(turn2.coalition, turn1.coalition);
    assert.equal(turn2.sessionId, turn1.sessionId);
    assert.equal(sawResumedContext, true);
    assert.equal(
      originSockets.size,
      0,
      "Zero surviving connections after Turn 2 retirement",
    );
    assert.equal(
      state.isolation.get(turn2.executionId)?.retirement_kind,
      "scope_empty",
    );

    // Between-turn revocation: fence bumped to epoch 3, old epoch 2 egress refused before launch.
    state.setFence(runId, assignmentId, 3);
    const requestsBeforeRevoke = originRequests;
    const revokedPolicy = parseEffectiveIsolationPolicy({
      version: 1,
      workspace: "worktree",
      network: "allowlist",
      destinationIds: [],
      serviceIds: ["codex-t20"],
      toolIds: [],
      mcpIds: [],
      readOnlyRootIds: [],
      writableRootIds: [],
      hardLimits: [],
      limits: {
        timeoutMs: 10_000,
        memoryBytes: 1_073_741_824,
        processes: 16,
        cpuMillicores: 1_000,
      },
    });
    const revokedCommandId = randomUUID();
    const revokedExecutionId = randomUUID();
    const revokedPolicyDigest = isolationPolicyDigest(revokedPolicy);

    await assert.rejects(
      openDarwinOwnedEgress({
        owner: {
          executionId: revokedExecutionId,
          intent: parseIsolationIntent({
            version: 1,
            owner: {
              kind: "acp_session",
              commandId: revokedCommandId,
              runId,
              assignmentId,
              assignmentEpoch: 2,
              slot: "default",
            },
            target: {
              hostKey: state.hostKey,
              storeId: state.storeId,
              bootId: state.bootId,
              capabilityDigest: "a".repeat(64),
              workspace: { id: wsHandle, generation: 1 },
            },
            policy: revokedPolicy,
            policyDigest: revokedPolicyDigest,
            authorityDigest: "b".repeat(64),
            expiresAt: new Date(Date.now() + 10_000).toISOString(),
          }),
        },
        ownerSignal: new AbortController().signal,
        reservation: {
          driver: "darwin_seatbelt",
          executionId: revokedExecutionId,
          owner: {
            kind: "acp_session",
            commandId: revokedCommandId,
            runId,
            assignmentId,
            epoch: 2,
          },
          workspace: { handle: wsHandle, generation: 1 },
          physical: {
            key: workspaceIsolationKey(workspace.realPath),
            generation: 1,
          },
          capabilityDigest: "a".repeat(64),
          policyDigest: revokedPolicyDigest,
          authorityDigest: "b".repeat(64),
          requestDigest: createHash("sha256")
            .update(revokedCommandId)
            .digest("hex"),
          nextRetryAt: new Date().toISOString(),
        },
        verifier,
        isCurrent: () => (state.getFence(runId)?.epoch ?? 0) === 2,
        catalogue,
        async resolve() {
          return [];
        },
      }),
      {
        code: "PRECONDITION",
        details: { reason: "isolation_unavailable" },
      },
    );
    assert.equal(originRequests, requestsBeforeRevoke);
    assert.equal(originSockets.size, 0);
  },
);
