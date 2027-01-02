import { execFile, spawn, spawnSync } from "node:child_process";
import { EventEmitter, once } from "node:events";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import vm from "node:vm";

import { describe, expect, it } from "vitest";

const exec = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const NATIVE_DIR = path.resolve(__dirname, "../../native");
const LAUNCHER_PATH = path.join(NATIVE_DIR, "maister-conversation-launcher.py");
const ADAPTER_PATH = path.join(NATIVE_DIR, "maister-conversation-adapter.cjs");
const PROXY_PATH = path.join(NATIVE_DIR, "maister-conversation-proxy.cjs");

async function createTempUnixSocket(
  dir: string,
  name: string,
  mode = 0o600,
): Promise<{ socketPath: string; close: () => Promise<void> }> {
  const socketPath = path.join(dir, name);
  const server = createNetServer();

  server.listen(socketPath);
  await once(server, "listening");
  await chmod(socketPath, mode);

  return {
    socketPath,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

function resolvePython3Binary(): string {
  const candidates = [
    ...(process.env.PYTHON3 ? [process.env.PYTHON3] : []),
    "/opt/homebrew/bin/python3",
    "/usr/local/bin/python3",
    "/usr/bin/python3",
    "python3",
  ];

  for (const bin of candidates) {
    const probe = spawnSync(
      bin,
      ["-c", "import sys; assert sys.version_info >= (3, 9)"],
      { encoding: "utf8", timeout: 5_000 },
    );

    if (!probe.error && probe.status === 0) return bin;
  }

  throw new Error("No executable python3 >= 3.9 found for native helper tests");
}

const PYTHON3 = resolvePython3Binary();

async function runPythonDriver(
  script: string,
  args: string[] = [],
): Promise<{ stdout: string; stderr: string }> {
  return exec(PYTHON3, ["-B", "-c", script, ...args], { timeout: 10_000 });
}

describe("maister-conversation-launcher.py cross-platform unit tests", () => {
  it("constructs hardened bwrap argv and validates JSON header, socket, node, and modules", async () => {
    const dir = await realpath(
      await mkdtemp(path.join(tmpdir(), "maister-launcher-test-")),
    );
    const sock = await createTempUnixSocket(dir, "egress.sock", 0o600);
    const permissiveSock = await createTempUnixSocket(dir, "wide.sock", 0o644);

    try {
      const fakeNode = path.join(dir, "node");
      const modulesDir = path.join(dir, "node_modules");
      const wrongModulesDir = path.join(dir, "not_node_modules");
      const regularFile = path.join(dir, "not-a-socket");
      const symlinkSocket = path.join(dir, "link.sock");

      await writeFile(fakeNode, "#!/bin/sh\n", { mode: 0o755 });
      await mkdir(modulesDir, { mode: 0o700 });
      await mkdir(wrongModulesDir, { mode: 0o700 });
      await writeFile(regularFile, "plain", { mode: 0o600 });
      await symlink(sock.socketPath, symlinkSocket);

      const pyScript = `
import importlib.util, json, os, sys
from unittest import mock

spec = importlib.util.spec_from_file_location("launcher", sys.argv[1])
mod = importlib.util.module_from_spec(spec)
spec.loader.exec_module(mod)

cfg = json.loads(sys.argv[2])

def fake_readlink(p):
    assert p.startswith("/proc/self/ns/"), p
    key = p.rsplit("/", 1)[-1]
    return f"{key}:[4026531836]"

with mock.patch.object(os, "readlink", side_effect=fake_readlink):
    argv = mod.sandbox(cfg["valid"])
    bad_results = {}
    for name, bad_cfg in cfg["invalid"].items():
        try:
            mod.sandbox(bad_cfg)
            bad_results[name] = "unexpected_success"
        except Exception as exc:
            bad_results[name] = type(exc).__name__ + ":" + str(exc)

# Verify run() refuses mismatched supervisor parent PID.
try:
    mod.run({
        "supervisor": os.getppid() + 999999,
        "limits": {"timeoutMs": 1000, "memoryBytes": 1024*1024, "processes": 4, "cpuMillicores": 100},
        "parent": "/nonexistent",
        "executionId": "00000000-0000-4000-8000-000000000001",
    })
    parent_err = "unexpected_success"
except Exception as exc:
    parent_err = str(exc)

print(json.dumps({"argv": argv, "bad": bad_results, "parentErr": parent_err}))
`;

      const baseConfig = {
        node: fakeNode,
        modules: modulesDir,
        socket: sock.socketPath,
        adapter: "/run/maister/node_modules/@agentclientprotocol/claude-agent-acp/dist/lib.js",
        executable: "/usr/bin/node",
      };
      const payload = {
        valid: baseConfig,
        invalid: {
          regularFileSocket: { ...baseConfig, socket: regularFile },
          symlinkSocket: { ...baseConfig, socket: symlinkSocket },
          permissiveSocket: { ...baseConfig, socket: permissiveSock.socketPath },
          missingSocket: { ...baseConfig, socket: path.join(dir, "missing.sock") },
          wrongModulesName: { ...baseConfig, modules: wrongModulesDir },
          missingNode: { ...baseConfig, node: path.join(dir, "no-such-node") },
        },
      };

      const { stdout } = await runPythonDriver(pyScript, [
        LAUNCHER_PATH,
        JSON.stringify(payload),
      ]);
      const result = JSON.parse(stdout) as {
        argv: string[];
        bad: Record<string, string>;
        parentErr: string;
      };

      expect(result.argv[0]).toBe("/usr/bin/bwrap");
      for (const flag of [
        "--unshare-user",
        "--unshare-pid",
        "--unshare-uts",
        "--unshare-ipc",
        "--unshare-net",
        "--unshare-cgroup",
        "--disable-userns",
        "--assert-userns-disabled",
        "--new-session",
        "--die-with-parent",
        "--as-pid-1",
        "--clearenv",
        "--remount-ro",
      ]) {
        expect(result.argv).toContain(flag);
      }
      expect(result.argv).toContain("/run/maister/maister-conversation-adapter.cjs");
      expect(result.argv).toContain("/run/maister/maister-conversation-proxy.cjs");
      expect(result.argv).toContain("/run/maister-egress/egress.sock");

      const header = JSON.parse(result.argv.at(-1)!) as {
        uid: number;
        gid: number;
        namespaces: Record<string, string>;
        adapter: string;
        executable: string;
      };

      expect(header.adapter).toBe(baseConfig.adapter);
      expect(header.executable).toBe(baseConfig.executable);
      expect(Object.keys(header.namespaces).sort()).toEqual([
        "cgroup",
        "ipc",
        "mnt",
        "net",
        "pid",
        "user",
        "uts",
      ]);

      for (const [name, outcome] of Object.entries(result.bad)) {
        expect(outcome, `case ${name}`).not.toBe("unexpected_success");
      }
      expect(result.parentErr).toBe("Conversation owner lost");
    } finally {
      await sock.close();
      await permissiveSock.close();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("rejects malformed JSON CLI payloads with a non-zero exit status", async () => {
    await expect(
      exec(PYTHON3, [LAUNCHER_PATH, "{invalid-json"], { timeout: 10_000 }),
    ).rejects.toMatchObject({
      code: expect.any(Number),
    });
  });
});

describe("maister-conversation-adapter.cjs and proxy cross-platform unit tests", () => {
  async function runReceiveAuthorization(
    chunks: readonly string[],
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const child = spawn(
      process.execPath,
      [
        "-e",
        `const { receiveAuthorization } = require(${JSON.stringify(ADAPTER_PATH)});
         receiveAuthorization().then(
           (auth) => { process.stdout.write(JSON.stringify(auth) + "\\n"); process.exit(0); },
           (err) => { process.stderr.write(String(err.name) + ":" + String(err.message)); process.exit(1); }
         );`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] },
    );
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    for (const chunk of chunks) {
      child.stdin.write(chunk);
    }
    child.stdin.end();
    const [code] = (await once(child, "exit")) as [number | null];

    return { code, stdout, stderr };
  }

  it("validates authorization framing, chunked delivery, EOF, size cap, and malformed JSON", async () => {
    const ok = await runReceiveAuthorization([
      '{"env":{"HOME":"/tmp/home"},',
      '"settings":{"permissions":{}}}\n',
    ]);

    expect(ok.code).toBe(0);
    expect(JSON.parse(ok.stdout)).toEqual({
      env: { HOME: "/tmp/home" },
      settings: { permissions: {} },
    });

    const eof = await runReceiveAuthorization(['{"incomplete":true}']);

    expect(eof.code).toBe(1);
    expect(eof.stderr).toContain("Missing conversation authorization");

    const oversized = await runReceiveAuthorization([
      `${JSON.stringify({ pad: "x".repeat(17_000) })}\n`,
    ]);

    expect(oversized.code).toBe(1);
    expect(oversized.stderr).toContain("AssertionError");

    const badJson = await runReceiveAuthorization(["{not-json}\n"]);

    expect(badJson.code).toBe(1);
    expect(badJson.stderr).toContain("SyntaxError");
  });

  it("exits 125 silently with zero stdout/stderr leakage on invalid startup", async () => {
    const child = spawn(process.execPath, [ADAPTER_PATH, "{bad-header"], {
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";

    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString("utf8");
    });
    const [code] = (await once(child, "exit")) as [number | null];

    expect(code).toBe(125);
    expect(stdout).toBe("");
    expect(stderr).toBe("");
  });

  it("enforces isolation invariants, env allowlist, settings policy, proxy wiring, and fail-closed exec errors", async () => {
    const source = await readFile(ADAPTER_PATH, "utf8");

    async function runAdapterInSandbox(opts: {
      authPayload: unknown;
      initialEnv?: Record<string, string>;
      serveThrows?: boolean;
      extraHostPath?: string;
      children?: Array<{ args: string[]; parent?: number; executable?: string }>;
      childReadError?: string;
    }) {
      const files = new Map<string, string>();
      const stdin = new PassThrough();
      const stdoutChunks: string[] = [];
      let exitCode: number | null = null;
      let disposed = false;
      let proxyClosed = false;
      let capturedServeLogger: unknown;
      const envObj: Record<string, string | undefined> = {
        ...(opts.initialEnv ?? {}),
      };
      const header = {
        uid: 1000,
        gid: 1000,
        namespaces: {
          user: "user:[1]",
          mnt: "mnt:[1]",
          pid: "pid:[1]",
          net: "net:[1]",
          uts: "uts:[1]",
          ipc: "ipc:[1]",
          cgroup: "cgroup:[1]",
        },
        adapter: "virtual-adapter",
        executable: "/usr/bin/node",
      };

      const fakeFs = {
        constants: { W_OK: 2 },
        readdirSync: (p: string) => {
          if (p === "." || p === "/tmp/home") return [];
          if (p === "/run/maister-egress") return ["egress.sock"];
          if (p === "/proc")
            return ["1", ...(opts.children ?? []).map((_, i) => String(i + 2))];

          return [];
        },
        accessSync: () => {
          throw Object.assign(new Error("EROFS"), { code: "EROFS" });
        },
        statSync: (p: string) => {
          if (p === "/tmp/home") return { mode: 0o40700 };
          if (p === "/proc/self/ns/pid") return { ino: 99999n };

          return { mode: 0o100600 };
        },
        statfsSync: () => ({ type: 0x01021994 }),
        readlinkSync: (p: string) => {
          const ns = p.split("/").at(-1);

          return `${ns}:[2]`;
        },
        readFileSync: (p: string) => {
          if (p === "/proc/self/status") {
            return [
              "NoNewPrivs:\t1",
              "CapInh:\t0000000000000000",
              "CapEff:\t0000000000000000",
              "CapPrm:\t0000000000000000",
              "CapBnd:\t0000000000000000",
              "CapAmb:\t0000000000000000",
            ].join("\n");
          }
          const child = opts.children?.[Number(p.split("/")[2]) - 2];

          if (child && opts.childReadError && p.endsWith("/status")) {
            throw Object.assign(new Error(opts.childReadError), {
              code: opts.childReadError,
            });
          }
          if (child && p.endsWith("/status")) return "PPid:\t" + (child.parent ?? 1);
          if (child && p.endsWith("/cmdline"))
            return [header.executable, ...child.args, ""].join("\0");
          if (p === "/proc/net/route") {
            return "Iface\tDestination\tGateway";
          }

          return files.get(p) ?? "";
        },
        existsSync: (p: string) => p === opts.extraHostPath,
        mkdirSync: () => {},
        writeFileSync: (p: string, data: string) => {
          files.set(p, data);
        },
        realpathSync: (p: string) =>
          opts.children?.[Number(p.split("/")[2]) - 2]?.executable ?? header.executable,
      };

      const fakeConsole = {
        log: () => {
          throw new Error("console.log should be silenced");
        },
        info: () => {},
        warn: () => {},
        debug: () => {},
        error: () => {},
        trace: () => {},
      };

      const done = new Promise<void>((resolve) => {
        const fakeProcess = {
          platform: "linux",
          pid: 1,
          getuid: () => 1000,
          getgid: () => 1000,
          cwd: () => "/workspace",
          env: envObj,
          argv: ["/usr/bin/node", ADAPTER_PATH, JSON.stringify(header)],
          stdin,
          stdout: {
            write: (chunk: string) => {
              stdoutChunks.push(chunk);

              return true;
            },
          },
          exit: (code: number) => {
            exitCode = code;
            resolve();
          },
        };
        const fakeModule = { exports: {} };
        const fakeRequire = Object.assign(
          (id: string) => {
            if (id === "node:assert") return require("node:assert");
            if (id === "node:fs") return fakeFs;
            if (id === "node:os") return { networkInterfaces: () => ({ lo: [] }) };
            if (id === "./maister-conversation-proxy.cjs") {
              return {
                startConversationProxy: async () => ({
                  url: "http://127.0.0.1:44123",
                  close: async () => {
                    proxyClosed = true;
                  },
                }),
              };
            }
            throw new Error(`Unexpected require: ${id}`);
          },
          { main: fakeModule },
        );

        const patchedSource = source.replace(
          "await import(header.adapter)",
          "await __mockImport(header.adapter)",
        );

        const fn = vm.runInThisContext(
          `(function(require, module, exports, process, console, setInterval, clearInterval, __mockImport) {\n${patchedSource}\n})`,
        ) as (
          req: unknown,
          mod: unknown,
          exp: unknown,
          proc: unknown,
          con: unknown,
          si: typeof setInterval,
          ci: typeof clearInterval,
          imp: (spec: string) => Promise<unknown>,
        ) => void;

        fn(
          fakeRequire,
          fakeModule,
          fakeModule.exports,
          fakeProcess,
          fakeConsole,
          ((check: () => void) => {
            check();
            return undefined;
          }) as unknown as typeof setInterval,
          clearInterval,
          async () => ({
            serveAcp: (loggerArg: unknown) => {
              capturedServeLogger = loggerArg;
              if (opts.serveThrows) {
                throw new Error("adapter-exec-failure");
              }

              return {
                closed: Promise.resolve().then(() => {
                  resolve();
                }),
                dispose: async () => {
                  disposed = true;
                },
              };
            },
          }),
        );

        stdin.end(`${JSON.stringify(opts.authPayload)}\n`);
      });

      await done;
      // Flush trailing finally handlers on the happy path.
      await new Promise((r) => setImmediate(r));

      return {
        exitCode,
        stdout: stdoutChunks.join(""),
        envObj,
        files,
        disposed,
        proxyClosed,
        capturedServeLogger,
        fakeConsole,
      };
    }

    const validAuth = {
      env: {
        ANTHROPIC_API_KEY: "sk-ant-test",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        CLAUDE_CONFIG_DIR: "/tmp/home/.claude",
        HOME: "/tmp/home",
        LANG: "C.UTF-8",
        PATH: "/usr/bin",
        TMPDIR: "/tmp",
      },
      settings: {
        permissions: {
          defaultMode: "default",
          disableBypassPermissionsMode: "disable",
          disableAutoMode: "disable",
          allow: [],
        },
      },
    };

    // 1. Happy path: writes settings.json, wires HTTPS_PROXY, silences console, disposes cleanly.
    const ok = await runAdapterInSandbox({
      authPayload: validAuth,
      initialEnv: { PWD: "/workspace" },
    });

    expect(ok.exitCode).toBeNull();
    expect(ok.stdout).toContain("99999\n");
    expect(ok.stdout).toContain('"disableAutoMode":"disable"');
    expect(ok.envObj.HTTPS_PROXY).toBe("http://127.0.0.1:44123");
    expect(ok.envObj.ANTHROPIC_API_KEY).toBe("sk-ant-test");
    expect(ok.files.get("/tmp/home/.claude/settings.json")).toBe(
      JSON.stringify(validAuth.settings),
    );
    expect(ok.disposed).toBe(true);
    expect(ok.proxyClosed).toBe(true);
    expect(ok.capturedServeLogger).toBeTruthy();
    expect(() => ok.fakeConsole.log()).not.toThrow();

    // The pinned v1 adapter probes at initialize and again with the session settings.
    const sdk = { args: ["--output-format", "stream-json", "--input-format", "stream-json"] };
    const auth = { args: ["auth", "status", "--json"] };
    const scoped = { args: ["--settings", JSON.stringify(validAuth.settings), ...auth.args] };
    for (const children of [[sdk, auth], [scoped, sdk]]) {
      const monitored = await runAdapterInSandbox({ authPayload: validAuth, children });

      expect(monitored.exitCode).toBeNull();
    }
    // Race where a child exits between readdir(/proc) and reading /proc/<pid> raises ESRCH on Linux.
    const exitedChild = await runAdapterInSandbox({
      authPayload: validAuth,
      children: [sdk],
      childReadError: "ESRCH",
    });

    expect(exitedChild.exitCode).toBeNull();
    const deniedRead = await runAdapterInSandbox({
      authPayload: validAuth,
      children: [sdk],
      childReadError: "EACCES",
    });

    expect(deniedRead.exitCode).toBe(125);
    for (const children of [
      [sdk, sdk], [auth, scoped], [sdk, auth, scoped], [{ args: ["auth", "status"] }],
      [sdk, { ...auth, parent: 2 }],
      [sdk, { ...auth, executable: "/bin/sh" }],
      [sdk, { args: [...auth.args, "unexpected"] }],
      [sdk, { args: ["--settings", "{}", ...auth.args] }],
    ]) {
      const denied = await runAdapterInSandbox({ authPayload: validAuth, children });

      expect(denied.exitCode).toBe(125);
    }

    // 2. Extra ambient environment variable fails closed with exit 125.
    const leakedEnv = await runAdapterInSandbox({
      authPayload: validAuth,
      initialEnv: { OPENAI_API_KEY: "should-not-exist" },
    });

    expect(leakedEnv.exitCode).toBe(125);

    // 3. Unauthorized env key in authorization payload fails closed with exit 125.
    const extraAuthEnv = await runAdapterInSandbox({
      authPayload: {
        ...validAuth,
        env: { ...validAuth.env, NODE_OPTIONS: "--require=evil" },
      },
    });

    expect(extraAuthEnv.exitCode).toBe(125);

    // 4. Non-empty permissions.allow fails closed with exit 125.
    const badSettings = await runAdapterInSandbox({
      authPayload: {
        ...validAuth,
        settings: {
          permissions: { ...validAuth.settings.permissions, allow: ["Bash"] },
        },
      },
    });

    expect(badSettings.exitCode).toBe(125);

    // 5. Exposed host path (/bin/sh) fails isolation verification with exit 125.
    const exposedShell = await runAdapterInSandbox({
      authPayload: validAuth,
      extraHostPath: "/bin/sh",
    });

    expect(exposedShell.exitCode).toBe(125);

    // 6. Adapter serve/exec error exits 125 and still closes the egress proxy.
    const execErr = await runAdapterInSandbox({
      authPayload: validAuth,
      serveThrows: true,
    });

    expect(execErr.exitCode).toBe(125);
    expect(execErr.proxyClosed).toBe(true);
  });

  it("maister-conversation-proxy.cjs validates socket permissions and allowlists CONNECT authority", async () => {
    const dir = await realpath(
      await mkdtemp(path.join(tmpdir(), "maister-proxy-test-")),
    );
    const { startConversationProxy } = require(PROXY_PATH) as {
      startConversationProxy: (
        socketPath: string,
      ) => Promise<{ url: string; close: () => Promise<void> }>;
    };
    const wide = await createTempUnixSocket(dir, "wide.sock", 0o644);
    const valid = await createTempUnixSocket(dir, "egress.sock", 0o600);
    const regularFile = path.join(dir, "file.txt");
    const linkSock = path.join(dir, "link.sock");

    await writeFile(regularFile, "x", { mode: 0o600 });
    await symlink(valid.socketPath, linkSock);

    try {
      // Real filesystem validation against regular file, permissive socket, and symlink.
      await expect(startConversationProxy(regularFile)).rejects.toThrow(
        "Invalid protected provider socket",
      );
      await expect(startConversationProxy(wide.socketPath)).rejects.toThrow(
        "Invalid protected provider socket",
      );
      await expect(startConversationProxy(linkSock)).rejects.toThrow(
        "Invalid protected provider socket",
      );

      // Valid private Unix socket starts and shuts down cleanly on 127.0.0.1.
      const realProxy = await startConversationProxy(valid.socketPath);

      try {
        expect(realProxy.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/u);
      } finally {
        await realProxy.close();
      }

      // Exercise HTTP request rejection and CONNECT authority/header filtering directly.
      const proxySource = await readFile(PROXY_PATH, "utf8");
      let capturedServer: EventEmitter | undefined;
      const upstreamWrites: string[] = [];
      let upstreamConnectCount = 0;

      const fakeHttp = {
        createServer: () => {
          const srv = Object.assign(new EventEmitter(), {
            maxConnections: 0,
            listen: (_port: number, _host: string) => {
              queueMicrotask(() => srv.emit("listening"));
            },
            address: () => ({ address: "127.0.0.1", port: 44123 }),
            close: (cb?: (err?: Error) => void) => cb?.(),
          });

          capturedServer = srv;

          return srv;
        },
      };
      const fakeNet = {
        createConnection: () => {
          upstreamConnectCount += 1;
          const sock = new PassThrough();

          sock.on("data", (d: Buffer) => {
            upstreamWrites.push(d.toString("utf8"));
          });

          return sock;
        },
      };
      const fakeExports: {
        startConversationProxy?: (
          p: string,
        ) => Promise<{ url: string; close: () => Promise<void> }>;
      } = {};
      const fakeRequire = (id: string) => {
        if (id === "node:events") return require("node:events");
        if (id === "node:fs/promises") return require("node:fs/promises");
        if (id === "node:http") return fakeHttp;
        if (id === "node:net") return fakeNet;
        throw new Error(`Unexpected require: ${id}`);
      };

      const loadProxy = vm.runInThisContext(
        `(function(require, exports) {\n${proxySource}\n})`,
      ) as (req: (id: string) => unknown, exp: typeof fakeExports) => void;

      loadProxy(fakeRequire, fakeExports);
      const mocked = await fakeExports.startConversationProxy!(valid.socketPath);

      try {
        expect(mocked.url).toBe("http://127.0.0.1:44123");
        expect(capturedServer).toBeDefined();

        // Plain HTTP request is destroyed without touching upstream.
        let plainDestroyed = false;

        capturedServer!.emit("request", {
          socket: {
            destroy: () => {
              plainDestroyed = true;
            },
          },
        });
        expect(plainDestroyed).toBe(true);

        // Disallowed hosts and forbidden proxy/framing headers are destroyed.
        const badConnects = [
          {
            url: "evil.example:443",
            headersDistinct: { host: ["evil.example:443"] },
            headers: {},
          },
          {
            url: "api.anthropic.com:443",
            headersDistinct: { host: ["api.anthropic.com:443"] },
            headers: { "proxy-authorization": "Basic abc" },
          },
          {
            url: "api.anthropic.com:443",
            headersDistinct: { host: ["api.anthropic.com:443"] },
            headers: { "content-length": "10" },
          },
          {
            url: "api.anthropic.com:443",
            headersDistinct: { host: ["api.anthropic.com:443"] },
            headers: { "transfer-encoding": "chunked" },
          },
          {
            url: "api.anthropic.com:443",
            headersDistinct: {
              host: ["api.anthropic.com:443", "api.anthropic.com:443"],
            },
            headers: {},
          },
        ];

        for (const req of badConnects) {
          let destroyed = false;

          capturedServer!.emit(
            "connect",
            req,
            {
              destroy: () => {
                destroyed = true;
              },
            },
            Buffer.alloc(0),
          );
          expect(destroyed).toBe(true);
        }
        expect(upstreamConnectCount).toBe(0);

        // Allowed CONNECT api.anthropic.com:443 dials the Unix socket and forwards CONNECT + head.
        const client = new PassThrough();

        capturedServer!.emit(
          "connect",
          {
            url: "api.anthropic.com:443",
            headersDistinct: { host: ["api.anthropic.com:443"] },
            headers: {},
          },
          client,
          Buffer.from("HELLO"),
        );
        await new Promise((r) => setImmediate(r));
        expect(upstreamConnectCount).toBe(1);
        expect(upstreamWrites.join("")).toBe(
          "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\n\r\nHELLO",
        );
        client.destroy();
      } finally {
        await mocked.close();
      }
    } finally {
      await wide.close();
      await valid.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});
