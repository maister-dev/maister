"use strict";

// This entry point is mounted read-only as PID 1. It never runs on the host.
const { strict: assert } = require("node:assert");
const fs = require("node:fs");
const { networkInterfaces } = require("node:os");
const { startConversationProxy } = require("./maister-conversation-proxy.cjs");

const home = "/tmp/home";
const config = home + "/.claude";

function verifyIsolation({ namespaces, uid, gid }) {
  assert.equal(process.platform, "linux");
  assert.equal(process.pid, 1);
  assert.equal(process.getuid(), uid);
  assert.equal(process.getgid(), gid);
  assert.equal(process.cwd(), "/workspace");
  assert.deepEqual(fs.readdirSync("."), []);
  assert.throws(() => fs.accessSync(".", fs.constants.W_OK), { code: "EROFS" });
  assert.equal(fs.statSync(home).mode & 0o777, 0o700);
  assert.deepEqual(fs.readdirSync(home), []);
  assert.equal(fs.statfsSync(home).type, 0x01021994); // tmpfs
  if (process.env.PWD === "/workspace") delete process.env.PWD;
  assert.deepEqual(Object.keys(process.env), []);
  for (const name of ["user", "mnt", "pid", "net", "uts", "ipc", "cgroup"]) {
    assert.ok(namespaces[name]);
    assert.notEqual(fs.readlinkSync("/proc/self/ns/" + name), namespaces[name]);
  }
  const status = fs.readFileSync("/proc/self/status", "utf8");
  assert.match(status, /^NoNewPrivs:\s+1$/m);
  for (const field of ["CapInh", "CapEff", "CapPrm", "CapBnd", "CapAmb"])
    assert.match(status, new RegExp("^" + field + ":\\s+0+$", "m"));
  for (const path of ["/home", "/etc", "/root", "/sys", "/usr/bin/bwrap", "/var", "/bin/sh"])
    assert.equal(fs.existsSync(path), false);
  assert.deepEqual(fs.readdirSync("/run/maister-egress"), ["egress.sock"]);
  assert.deepEqual(Object.keys(networkInterfaces()), ["lo"]);
  assert.equal(fs.readFileSync("/proc/net/route", "utf8").trim().split("\n").length, 1);
}

async function receiveAuthorization() {
  let buffer = "";
  // Keep stdin for ACP after the gate. Stream errors and premature close
  // reject iteration, while a clean EOF is never an authorization frame.
  for await (const chunk of process.stdin.iterator({ destroyOnReturn: false })) {
    buffer += chunk.toString("utf8");
    assert.ok(buffer.length <= 16384);
    if (buffer.endsWith("\n")) {
      process.stdin.pause();
      return JSON.parse(buffer);
    }
  }
  throw new Error("Missing conversation authorization");
}

// ACP v1 overlaps its single SDK session with a coalesced auth-status read.
// The latter may repeat the exact session settings, never a different policy.
function guardChildren(executable, settings, procFs = fs) {
  let session = false;
  let probe = false;
  for (const pid of procFs.readdirSync("/proc")) {
    if (pid === "1" || !/^\d+$/.test(pid)) continue;
    const root = "/proc/" + pid;
    try {
      assert.ok(procFs.realpathSync(root + "/exe") === executable);
      assert.ok(/^PPid:\s+1$/m.test(procFs.readFileSync(root + "/status", "utf8")));
      const args = procFs.readFileSync(root + "/cmdline", "utf8").split("\0").slice(1);
      const tail = args.join("\0");
      const status = "auth\0status\0--json\0";
      if (tail === status || tail === "--settings\0" + JSON.stringify(settings) + "\0" + status) {
        assert.ok(!probe);
        probe = true;
      } else {
        assert.ok(!session && ["--input-format", "--output-format"].every((flag) => {
          const index = args.indexOf(flag);
          return index >= 0 && args[index + 1] === "stream-json";
        }));
        session = true;
      }
    } catch (error) {
      // A short-lived probe may have exited between listing and observation.
      if (error.code !== "ENOENT" && error.code !== "ESRCH") throw error;
    }
  }
}

async function main() {
  const header = JSON.parse(process.argv[2]);
  verifyIsolation(header);
  const pidNamespace = fs.statSync("/proc/self/ns/pid", { bigint: true }).ino;
  process.stdout.write(String(pidNamespace) + "\n");
  const { env, settings } = await receiveAuthorization();
  assert.deepEqual(Object.keys(env).sort(), [
    "ANTHROPIC_API_KEY",
    "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC",
    "CLAUDE_CONFIG_DIR",
    "HOME",
    "LANG",
    "PATH",
    "TMPDIR",
  ]);
  assert.equal(env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, "1");
  assert.equal(env.HOME, home);
  assert.equal(env.CLAUDE_CONFIG_DIR, config);
  assert.equal(settings.permissions.defaultMode, "default");
  assert.equal(settings.permissions.disableBypassPermissionsMode, "disable");
  assert.equal(settings.permissions.disableAutoMode, "disable");
  assert.deepEqual(settings.permissions.allow, []);
  fs.mkdirSync(config, { mode: 0o700 });
  const path = config + "/settings.json";
  fs.writeFileSync(path, JSON.stringify(settings), { mode: 0o600, flag: "wx" });
  const applied = JSON.parse(fs.readFileSync(path, "utf8"));
  assert.deepEqual(applied, settings);
  const proxy = await startConversationProxy("/run/maister-egress/egress.sock");
  const monitor = setInterval(() => {
    try {
      guardChildren(header.executable, settings);
    } catch {
      process.exit(125);
    }
  }, 50);
  try {
    Object.assign(process.env, env, { HTTPS_PROXY: proxy.url });
    // FD 3 (process.stdout) carries strictly ACP NDJSON frames; suppress all
    // console.* and adapter logger output before importing dist/lib.js.
    const silent = () => {};
    console.log = silent;
    console.info = silent;
    console.warn = silent;
    console.debug = silent;
    console.error = silent;
    console.trace = silent;
    const silentLogger = { log: silent, error: silent, warn: silent };
    const { serveAcp } = await import(header.adapter);
    const service = serveAcp(silentLogger, { protocols: "v1" });
    try {
      process.stdout.write(JSON.stringify(applied) + "\n");
      process.stdin.resume();
      await service.closed;
    } finally {
      await service.dispose();
    }
  } finally {
    clearInterval(monitor);
    await proxy.close();
  }
}

module.exports = { receiveAuthorization, guardChildren };

if (require.main === module) main().catch(() => {
  // No stderr or provider exception text crosses the private control boundary.
  process.exit(125);
});
