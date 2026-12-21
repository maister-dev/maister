import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import {
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import * as acp from "@agentclientprotocol/sdk/unstable";
import { z } from "zod";

import { processGroupAbsent } from "../../../runtime/process-group";
import { connectAcpClient } from "../../src/acp-connection";
import { clientCapabilitiesForAdapter } from "../../src/adapter-registry";
import { prepareSeatbeltProfile } from "../../src/seatbelt-profile";

const execute = promisify(execFile);
const require = createRequire(import.meta.url);
const source = (path: string): string =>
  fileURLToPath(new URL(path, import.meta.url));

const offlineConfig = `model_provider = "offline_fixture"
[model_providers.offline_fixture]
name = "MAIster offline qualification"
base_url = "http://127.0.0.1:1/v1"
wire_api = "responses"
requires_openai_auth = false
request_max_retries = 0
stream_max_retries = 0
`;

const sqliteProbe = `
const assert = require("node:assert/strict");
const { DatabaseSync } = require("node:sqlite");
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

function fixtureBoundary(profile: string, home: string): string {
  const boundary = [
    "(allow default)",
    "(deny file-read* file-write* file-map-executable file-test-existence)",
    "(deny process-exec process-info* signal)",
    "(deny mach-lookup mach-register ipc* network*)",
  ].join("\n");
  return `${profile.replace("(deny default)", boundary)}\n(allow file-write* (subpath ${JSON.stringify(home)}))`;
}

const comparisons = [
  {
    title: "offline Codex ACP and stdio MCP with temporary fixture containment only",
    policy: fixtureBoundary,
    configWriteDenied: false,
  },
  {
    title: "developer compatibility for offline Codex ACP and stdio MCP under the Darwin gate",
    policy: (profile: string): string => profile,
    configWriteDenied: true,
  },
] as const;

for (const comparison of comparisons) test(
  comparison.title,
  { timeout: 25_000 },
  async (t) => {
    assert.equal(process.platform, "darwin", "Run this native lane on macOS");
    assert.ok(process.arch === "arm64" || process.arch === "x64");
    const root = await realpath(
      await mkdtemp("/private/tmp/maister-codex-darwin-"),
    );

    let cleanupVerified = true;

    t.after(async () => {
      if (cleanupVerified) await rm(root, { recursive: true });
    });

    const home = join(root, "home");
    const cwd = join(root, "workspace");
    const tmp = join(root, "tmp");
    const sqliteHome = join(home, "state");
    const config = join(home, "config.toml");
    const witnessFile = join(tmp, "mcp.json");
    const gate = join(root, "maister-seatbelt-exec");
    const adapterFile = join(root, "codex-acp.mjs");
    const node = await realpath(process.execPath);
    const mcp = await realpath(
      source("../fixtures/seatbelt-mcp-initialize.mjs"),
    );
    const { adapter, binary } = await pinnedCodex();

    await Promise.all(
      [home, cwd, tmp].map((path) => mkdir(path, { mode: 0o700 })),
    );
    await mkdir(sqliteHome, { mode: 0o700 });
    await copyFile(adapter, adapterFile);
    await writeFile(config, offlineConfig, { mode: 0o600, flag: "wx" });
    const profile = await prepareSeatbeltProfile({
      executables: [node, binary],
      readFiles: [adapterFile, config, mcp],
      readOnlyRoots: [],
      writableRoots: [home, cwd, tmp],
    });

    await execute(
      "/usr/bin/xcrun",
      [
        "clang",
        "-std=c11",
        "-O2",
        "-Wall",
        "-Wextra",
        "-Werror",
        source("../../native/maister-seatbelt-exec.c"),
        "-o",
        gate,
      ],
      { timeout: 8_000 },
    );

    const locks = `(allow file-lock (subpath ${JSON.stringify(home)}))`;
    const sandbox = comparison.policy(`${profile.source}\n${codexRules}\n${locks}`, home);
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
    child.stdin.end();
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
  },
);
