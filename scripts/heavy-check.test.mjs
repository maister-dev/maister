import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("./heavy-check.sh", import.meta.url));

// Keeping stdin open models the whole lifetime of a validation invocation.
const check = 'process.stdin.resume(); process.stdout.write("started");';

for (const limit of [1, 2]) {
  test(
    `shares ${limit} slots across worktrees and releases on death`,
    { timeout: 15000 },
    async (t) => {
      const directory = await mkdtemp(
        path.join(tmpdir(), "maister-check-test-"),
      );
      const env = {
        ...process.env,
        MAISTER_MAX_CONCURRENT_HEAVY_CHECKS: String(limit),
        MAISTER_HEAVY_CHECK_DIR: path.join(directory, "slots"),
      };
      const children = [];
      t.after(async () => {
        for (const { child } of children) child.kill("SIGKILL");
        await Promise.all(children.map(({ exited }) => exited));
        await rm(directory, { recursive: true, force: true });
      });

      async function start(index) {
        const cwd = path.join(directory, String(index));
        await mkdir(cwd);
        const child = spawn("sh", [launcher, process.execPath, "-e", check], {
          cwd,
          env,
        });
        const stderr = [];
        child.stderr.on("data", data => stderr.push(data));
        const handle = {
          stderr,
          child,
          started: once(child.stdout, "data"),
          waiting: once(child.stderr, "data"),
          exited: once(child, "close"),
        };
        children.push(handle);
        return handle;
      }

      for (let index = 0; index < limit; index++) {
        const active = await start(index);
        assert.equal(String((await active.started)[0]), "started");
      }
      const queued = await start(limit);
      await queued.waiting;
      // Free the last slot, while any earlier slot remains occupied.
      children[limit - 1].child.kill("SIGKILL");
      assert.equal(String((await queued.started)[0]), "started");
      queued.child.stdin.end();
      assert.deepEqual(await queued.exited, [0, null]);
      const records = Buffer.concat(queued.stderr).toString().trim().split("\n").map(line => JSON.parse(line));
      assert.deepEqual(records.map(record => record.event), ["heavy_check_waiting", "heavy_check_acquired"]);
      const [waiting, acquired] = records;
      assert.equal(waiting.directory, env.MAISTER_HEAVY_CHECK_DIR);
      for (const record of records) {
        assert.equal(record.limit, limit);
        assert.equal(record.pid, queued.child.pid);
        assert.ok(Number.isSafeInteger(record.waitMs) && record.waitMs >= 0);
      }
      assert.equal(acquired.slot, limit - 1);
      assert.ok(acquired.waitMs > waiting.waitMs);
    },
  );
}

test("unset bypasses coordination, invalid budgets refuse to execute", () => {
  const env = {
    ...process.env,
    MAISTER_HEAVY_CHECK_DIR: "deliberately-relative",
  };
  delete env.MAISTER_MAX_CONCURRENT_HEAVY_CHECKS;
  const args = [
    launcher,
    process.execPath,
    "-e",
    "process.exit(process.argv[1] === 'two words' ? 17 : 18)",
    "two words",
  ];
  assert.equal(spawnSync("sh", args, { env }).status, 17);
  for (const invalid of ["", "0", "1.5"]) {
    const result = spawnSync("sh", args, {
      env: { ...env, MAISTER_MAX_CONCURRENT_HEAVY_CHECKS: invalid },
      encoding: "utf8",
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /must be a positive integer/);
  }
});

test("resource observer records cancellation even if a draining child exits successfully", { timeout: 15_000 }, async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "maister-cancel-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const observer = fileURLToPath(new URL("./observe-tests.mjs", import.meta.url));
  const child = `
    const fs = require("node:fs");
    fs.writeFileSync(process.env.MAISTER_TEST_EVIDENCE_DIR + "/private-argument", Buffer.alloc(65536, 1));
    process.on("SIGTERM", () => process.exit(0));
    setInterval(() => {}, 1000);
    console.log("ready");
  `;
  const runner = spawn(process.execPath, [observer, "warm", process.execPath, "-e", child], {
    env: { ...process.env, MAISTER_TEST_EVIDENCE_DIR: directory },
  });
  const closed = once(runner, "close");
  let log = "";
  runner.stderr.setEncoding("utf8").on("data", chunk => { log += chunk; });
  const ready = await Promise.race([once(runner.stdout, "data"), closed.then(() => [])]);
  assert.equal(ready[0]?.toString().trim(), "ready", log);
  assert(runner.kill("SIGTERM"));
  assert.deepEqual(await closed, [143, null], log);
  const { directory: root } = JSON.parse(log.split("\n")[0]);
  const data = await readFile(path.join(root, "resources.json"), "utf8");
  assert.doesNotMatch(data, /private-argument/);
  const receipt = JSON.parse(data);
  assert.equal(receipt.complete, true);
  assert.equal(receipt.cancellation, "SIGTERM");
  assert.equal(receipt.code, 0);
  assert.equal(receipt.exitCode, 143);
  assert(receipt.peakEvidenceKiB >= 64);
  assert(receipt.storageSamples > 0);
});

test("qualification retains its own evidence path and exit while sampling outside strict reports", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "maister-qualification-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const strict = path.join(directory, "strict");
  await mkdir(strict);
  const observer = fileURLToPath(new URL("./observe-tests.mjs", import.meta.url));
  const child = `
    const fs = require("node:fs");
    const out = process.env.MAISTER_TEST_EVIDENCE_DIR;
    fs.writeFileSync(out + "/receipt.json", JSON.stringify(fs.readdirSync(out)));
    process.exitCode = 42;
  `;
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  const observe = sha => spawnSync(process.execPath, [observer, "cold", "--qualification", "proxy", process.execPath, "-e", child, "private-argument"], {
    env: { ...process.env, RUNNER_TEMP: directory, MAISTER_TEST_EVIDENCE_DIR: strict,
      GITHUB_JOB: "execution-stage-d-artifacts", GITHUB_SHA: sha, GITHUB_RUN_ID: "924", GITHUB_RUN_ATTEMPT: "3" },
    encoding: "utf8",
  });

  const foreign = observe("0".repeat(40));
  assert.match(foreign.stderr, /checkout differs/);
  const result = observe(revision);
  assert.equal(result.status, 42, result.stderr);
  assert.equal(await readFile(path.join(strict, "receipt.json"), "utf8"), "[]");
  const raw = await readFile(path.join(directory, "maister-qualification", "proxy.json"), "utf8");
  assert.doesNotMatch(raw, /private-argument|receipt\.json|processes":\[|ledgers|strict|pid"|directory"/u);
  const data = JSON.parse(raw);
  assert.equal(data.complete, true);
  assert.equal(data.group, "proxy");
  assert.equal(data.attempt, "3");
  assert.equal(data.run, "924");
  assert.equal(data.job, "execution-stage-d-artifacts");
  assert.equal(data.exitCode, 42);
  assert.equal(data.revision, revision);
  assert.match(observe(revision).stderr, /EEXIST/);
  assert.equal(await readFile(path.join(directory, "maister-qualification", "proxy.json"), "utf8"), raw);
});

test("short-lived registered resources remain countable without publishing paths or failure payloads", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "maister-observe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const observer = fileURLToPath(new URL("./observe-tests.mjs", import.meta.url));
  const ledger = new URL("../web/test-support/process-invocation.ts", import.meta.url);
  const child = `
    import { createInvocation, registerContainerAllocation, registerContainer, registerProcess, registerRoot } from "${ledger}";
    const owner = await createInvocation(process.env.MAISTER_TEST_EVIDENCE_DIR + "/maister-e2e");
    await registerProcess(owner, {
      role: "runner", caseName: "Bearer private-value", rootRole: "invocation",
      root: null, logFile: null, bootId: "private-value",
    }, process.pid);
    import { mkdir, writeFile, symlink } from "node:fs/promises";
    const root = process.env.MAISTER_TEST_EVIDENCE_DIR + "/../private-value";
    await mkdir(root + "/nested", { recursive: true });
    await registerRoot(owner, root, "fixture");
    await registerRoot(owner, root + "/nested", "fixture");
    await writeFile(root + "/nested/data", Buffer.alloc(128 * 1024, 1));
    await writeFile(root + "/../other", Buffer.alloc(512 * 1024, 2));
    await symlink(root + "/../other", root + "/foreign");
    await registerContainerAllocation(owner);
    await registerContainer(owner, "b".repeat(64));
  `;
  const result = spawnSync(process.execPath, [observer, "warm", process.execPath, "--input-type=module", "-e", child], {
    encoding: "utf8",
    env: { ...process.env, MAISTER_TEST_EVIDENCE_DIR: directory },
  });
  assert.equal(result.status, 0, result.stderr);
  const start = JSON.parse(result.stderr.split("\n")[0]);
  const contents = await readFile(path.join(start.directory, "resources.json"), "utf8");
  assert.doesNotMatch(contents, /private-value|b{64}/);
  const report = JSON.parse(contents);
  assert.equal(report.ledgers.length, 1);
  assert.deepEqual(report.ledgers[0].roles, { runner: 1 });
  assert.equal(report.ledgers[0].containers, 1);
  assert.equal(report.ledgers[0].roots, 2);
  assert(report.peakTemporaryKiB >= 128 && report.peakTemporaryKiB < 256);
  assert.equal(report.temporaryFailures, 0);
});

test("a missing Docker stats row invalidates the whole sample", { timeout: 15000 }, async t => {
  const directory = await mkdtemp(path.join(tmpdir(), "maister-stats-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  await writeFile(path.join(directory, "docker"), `#!/bin/sh
case "$1" in
  ps)
    printf '111111111111\\n'
    if ! test -e "$DONE"; then printf '222222222222\\n'; fi
    ;;
  stats) echo '111111111111 2MiB / 4GiB'; touch "$DONE" ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
  const observer = fileURLToPath(new URL("./observe-tests.mjs", import.meta.url));
  const child = 'process.title = "r1-rss-probe"; const fs = require("node:fs"); setTimeout(() => process.exit(1), 9500); setInterval(() => { if (fs.existsSync(process.env.DONE)) process.exit(0) }, 25)';
  const result = spawnSync(process.execPath, [observer, "cold", process.execPath, "-e", child], {
    encoding: "utf8", timeout: 12000,
    env: { ...process.env, PATH: directory + path.delimiter + process.env.PATH,
      DONE: path.join(directory, "done"), MAISTER_TEST_EVIDENCE_DIR: directory },
  });
  assert.equal(result.status, 0, result.stderr);
  const start = JSON.parse(result.stderr.split("\n")[0]);
  const report = JSON.parse(await readFile(path.join(start.directory, "resources.json"), "utf8"));
  assert(report.treePeak?.atMs >= 0);
  const { rssKiB, processes } = report.treePeak;
  assert.equal(Object.values(rssKiB).reduce((sum, kib) => sum + kib, 0), report.peakTreeKiB);
  assert(processes > 0 && processes <= report.peakProcesses);
  assert(rssKiB.node > 0);
  for (const [role, kib] of Object.entries(rssKiB))
    assert(report.peakRoleKiB[role] >= kib);
  assert.equal(report.peakContainers, 2);
  assert.equal(report.dockerSamples, 0);
  assert.equal(report.dockerFailures, 1);
  assert.equal(report.dockerStatsFailures, 1);
  assert.equal(report.dockerDeparturesOnFailure, 1);
  assert.equal(report.dockerRecheckFailures, 0);
  assert.doesNotMatch(JSON.stringify(report), /111111111111|222222222222/);
  assert.deepEqual(report.containerPeaksBytes, []);
});

test("resource observations preserve the failed launch without leaking command arguments", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "maister-observe-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const observer = fileURLToPath(new URL("./observe-tests.mjs", import.meta.url));
  const result = spawnSync(process.execPath, [
    observer, "cold", path.join(directory, "missing"), "Bearer private-argument",
  ], {
    encoding: "utf8",
    env: { ...process.env, MAISTER_TEST_EVIDENCE_DIR: directory },
  });

  assert.equal(result.status, 1);
  assert.doesNotMatch(result.stderr, /private-argument/);
  const start = JSON.parse(result.stderr.split("\n")[0]);
  const report = JSON.parse(await readFile(path.join(start.directory, "resources.json"), "utf8"));
  assert.equal(report.launchError, "ENOENT");
  assert.equal(report.peakTreeKiB, null);
  assert.equal(report.treePeak, null);
  assert.equal(report.peakRoleKiB, null);
  assert.equal(report.code, null);
  assert.equal(report.complete, true);
});
