import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import {
  closeSync,
  copyFileSync,
  mkdtempSync,
  openSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";

const timeout = 5_000;
const cpuSeconds = "15";
const addressSpace = String(512 * 1024 ** 3);
const compilerArguments = ["clang", "-std=c11", "-O2", "-Wall", "-Wextra", "-Werror"];
const source = (path) => fileURLToPath(new URL(path, import.meta.url));

let root;
let probe;
let gate;
let descriptorFile;
let privateFile;

before(() => {
  assert.equal(process.platform, "darwin", "Run this native lane on macOS");
  assert.ok(process.getuid() > 0, "Run as an unprivileged developer");
  root = realpathSync(mkdtempSync(join(tmpdir(), "maister-gate-")));
  probe = join(root, "probe");
  gate = join(root, "maister-seatbelt-exec");
  descriptorFile = join(root, "descriptor");
  privateFile = join(root, "private");
  writeFileSync(descriptorFile, "open descriptor", { mode: 0o600 });
  writeFileSync(privateFile, "ungranted file", { mode: 0o600 });
  compile(source("./darwin-gate-probe.c"), probe);
  compile(source("../../native/maister-seatbelt-exec.c"), gate);
});

after(() => {
  if (root !== undefined) rmSync(root, { recursive: true });
});

test("the shared native cache recompiles when only a transitive header changes", () => {
  const entry = join(root, "cache-test.c");
  const header = join(root, "value.h");
  const helper = source("./darwin-test-binaries.ts");
  const cache = join(root, "cache");
  writeFileSync(entry, '#include "wrapper.h"\nint main(void) { return VALUE; }\n');
  writeFileSync(join(root, "wrapper.h"), '#include "value.h"\n');

  function build() {
    const script = `
      const { compileDarwinBinary } = require(process.argv[1]);
      compileDarwinBinary({ source: process.argv[2] }).then(path => process.stdout.write(path));
    `;
    const result = spawnSync(process.execPath, ["--import", "tsx", "-e", script, helper, entry], {
      env: { ...process.env, MAISTER_DARWIN_TEST_BINARY_CACHE_DIR: cache },
      encoding: "utf8", timeout: 20_000,
    });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  }

  writeFileSync(header, "#define VALUE 1\n");
  const first = build();
  assert.equal(spawnSync(first).status, 1);
  assert.equal(build(), first);
  writeFileSync(header, "#define VALUE 2\n");
  const changed = build();
  assert.equal(spawnSync(changed).status, 2);
  assert.notEqual(changed, first);
});

function compile(input, output) {
  const result = spawnSync(
    "/usr/bin/xcrun",
    [...compilerArguments, input, "-o", output],
    { encoding: "utf8", timeout: 20_000 },
  );
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
}

function environment() {
  return { HOME: root, PATH: "/usr/bin:/bin", LC_ALL: "C" };
}

function literalProfile() {
  return [
    "(version 1)",
    "(deny default)",
    "(deny process-info*)",
    "(deny process-fork)",
    "(allow file-ioctl)",
    "(allow file-read-metadata)",
    "(allow sysctl-read)",
    `(allow process-exec (literal ${JSON.stringify(probe)}))`,
    `(allow file-read* file-test-existence file-map-executable
      (literal "/" ${JSON.stringify(probe)}) (subpath "/usr/lib" "/System/Library"))`,
  ].join("\n");
}

function invoke(binary, args, descriptor = "ignore") {
  const result = spawnSync(binary, args, {
    env: environment(),
    cwd: root,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe", descriptor],
    timeout,
  });
  assert.ifError(result.error);
  return result;
}

function capture(stream) {
  stream.setEncoding("utf8");
  const chunks = [];
  stream.on("data", (chunk) => chunks.push(chunk));
  return () => chunks.join("");
}

test("applies the Darwin gate profile and strips an inherited descriptor", () => {
  const descriptor = openSync(descriptorFile, "r");
  const args = [descriptorFile, privateFile, "0"];
  try {
    const baseline = invoke(probe, args, descriptor);
    assert.equal(baseline.status, 0, baseline.stderr);
    const control = JSON.parse(baseline.stdout);
    assert.equal(control.inherited, 1);
    assert.equal(control.readError, 0);

    const confined = invoke(gate, [literalProfile(), probe, ...args], descriptor);
    assert.equal(confined.status, 0, confined.stderr || `signal: ${confined.signal}`);
    const observed = JSON.parse(confined.stdout);
    assert.ok(
      [constants.errno.EACCES, constants.errno.EPERM].includes(observed.readError),
      `Expected the ungranted open to be denied, observed errno ${observed.readError}`,
    );
    assert.equal(observed.inherited, 0);
    assert.equal(observed.core, "0");
  } finally {
    closeSync(descriptor);
  }
});

test("refuses a malformed profile, an ungranted executable and a shared coalition", () => {
  const other = join(root, "other");
  copyFileSync(probe, other);
  const args = [descriptorFile, privateFile, "0"];
  const control = invoke(other, args);
  assert.equal(control.status, 0, control.stderr);

  const malformed = invoke(gate, ["(version 1) (invalid-rule)", probe, ...args]);
  assert.equal(malformed.status, 125);
  assert.match(malformed.stderr, /refused at profile/u);
  assert.equal(malformed.stdout, "");

  const ungranted = invoke(gate, [literalProfile(), other, ...args]);
  assert.equal(ungranted.status, 125);
  assert.match(ungranted.stderr, /refused at exec errno [1-9][0-9]*/u);
  assert.equal(ungranted.stdout, "");

  const shared = invoke(gate, ["supervise-coalition", "1000", root, root, literalProfile(), probe, ...args]);
  assert.equal(shared.status, 125);
  assert.match(shared.stderr, /refused at dedicated launchd coalition/u);
  assert.equal(shared.stdout, "");
});

test("applies per-process limits and retires a monitored workload on deadline", async () => {
  const child = spawn(gate, [
    "supervise", "1000", "--limits", cpuSeconds, addressSpace,
    literalProfile(), probe, descriptorFile, privateFile, "5",
  ], {
    cwd: root,
    env: environment(),
    stdio: ["ignore", "pipe", "pipe", "pipe", "pipe", "pipe"],
    timeout,
    killSignal: "SIGKILL",
  });
  const stdout = capture(child.stdout);
  const stderr = capture(child.stderr);
  const applied = capture(child.stdio[4]);
  const retired = capture(child.stdio[5]);
  try {
    const exit = await once(child, "close");
    assert.deepEqual(exit, [137, null], stderr());
    assert.equal(applied(), "1");
    assert.equal(retired(), "T");
    const observed = JSON.parse(stdout());
    assert.equal(observed.core, "0");
    assert.equal(observed.cpu, cpuSeconds);
    assert.equal(observed.addressSpace, addressSpace);
    assert.ok(Number.isSafeInteger(observed.pid) && observed.pid > 1);
    assert.throws(() => process.kill(observed.pid, 0), { code: "ESRCH" });
  } finally {
    child.stdio[3].destroy();
  }
});
