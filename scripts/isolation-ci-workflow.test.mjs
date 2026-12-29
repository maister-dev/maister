import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  readdirSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import YAML from "yaml";

import { pullPreflightImage } from "./pull-isolation-images.mjs";

const workflowPath = fileURLToPath(
  new URL("../.github/workflows/ci.yml", import.meta.url),
);
const workflow = YAML.parse(readFileSync(workflowPath, "utf8"));
const setupPath = fileURLToPath(
  new URL("./setup-isolation-ci-runtime.sh", import.meta.url),
);
const cleanup = workflow.jobs["execution-isolation"].steps.find(
  (step) => step.name === "Stop the job-owned container runtime",
);

assert(cleanup, "isolation workflow must retain its cleanup step");

test("isolation CI uses six independent serial VM parts and a failure-closed combined gate", () => {
  const job = workflow.jobs["execution-isolation"];
  const gate = workflow.jobs["execution-isolation-complete"];

  assert.deepEqual(workflow.on.push.branches, ["master"]);
  assert.deepEqual(workflow.on.pull_request.branches, ["master"]);
  assert.equal(workflow.concurrency["cancel-in-progress"], true);
  assert.match(workflow.concurrency.group, /github.event.pull_request.number/u);
  assert.equal(job["runs-on"], "macos-15-intel");
  assert.equal(job["timeout-minutes"], 60);
  assert.equal(job.env.MAISTER_PROJECTION_CONCURRENCY, "1");
  assert.match(job.env.NODE_OPTIONS ?? "", /--dns-result-order=ipv4first/u);
  assert.match(job.env.NODE_OPTIONS ?? "", /--no-network-family-autoselection/u);
  assert.deepEqual(job.strategy, {
    "fail-fast": false,
    "max-parallel": 2,
    matrix: { part: [1, 2, 3, 4, 5, 6] },
  });
  const macOsSlots = jobs => Object.values(jobs).reduce((total, def) => {
    if (typeof def["runs-on"] === "string" && def["runs-on"].startsWith("macos-")) {
      const variants = def.strategy?.matrix?.part?.length ?? 1;
      return total + Math.min(variants, def.strategy?.["max-parallel"] ?? variants);
    }
    const macIncludes = (def.strategy?.matrix?.include ?? []).filter(
      ({ runner }) => typeof runner === "string" && runner.startsWith("macos-"),
    );
    return total + Math.min(macIncludes.length, def.strategy?.["max-parallel"] ?? macIncludes.length);
  }, 0);
  const native = YAML.parse(readFileSync(new URL("../.github/workflows/supervisor-native-install.yml", import.meta.url), "utf8"));
  const prSlots = macOsSlots(workflow.jobs) + macOsSlots([native.jobs["execution-supervisor-native-install"]]);
  assert.equal(prSlots, 3, "PRs reserve two isolation parts and the Darwin job");
  const masterSlots = macOsSlots(workflow.jobs) + macOsSlots(native.jobs);
  assert.equal(masterSlots, 5, "master also qualifies both native macOS targets");
  assert.match(job.name, /matrix\.part\s*\}\}\/6/u);
  assert(job.steps.some((step) => step.run?.includes("run-isolation-ci-stage.mjs preflight ${{ matrix.part }}")));
  assert(job.steps.some((step) => step.run?.includes("run-isolation-ci-stage.mjs part ${{ matrix.part }}")));
  const production = job.steps.find((step) => step.run?.includes("run-isolation-ci-stage.mjs part"));

  assert.equal(production["timeout-minutes"], 40);
  assert.equal(production.env.MAISTER_BUILD_PROFILE, "cold-no-maps");
  assert.equal(production.env.TURBO_TASKS_AVAILABLE_PARALLELISM, "2");
  assert.equal(production.env.MAISTER_TEST_WEB_ON_DEMAND_ROUTES, "1");
  assert.equal(production.env.MAISTER_TEST_ISOLATION_SERVER_ROUTES, "1");
  assert.equal(production.env.MAISTER_TEST_PRODUCTION_DB_STORAGE, "${{ (matrix.part == 2 || matrix.part == 4 || matrix.part == 6) && 'tmpfs' || 'volume' }}");
  const coreCapture = job.steps.find((step) => step.run?.includes("kernel.core_pattern=postgres.core.%p"));
  const symbolize = job.steps.find((step) => step.run?.includes("capture-postgres-backtrace.sh"));

  assert.equal(coreCapture.if, undefined);
  assert.equal(coreCapture.id, "postgres_crash_capture");
  assert.equal(symbolize.if, "failure() && steps.postgres_crash_capture.outcome == 'success'");
  assert(job.steps.indexOf(coreCapture) < job.steps.indexOf(production));
  assert(job.steps.indexOf(production) < job.steps.indexOf(symbolize));
  assert(job.steps.indexOf(symbolize) < job.steps.indexOf(cleanup));
  assert.match(production.run, /remaining=\$\(\( 3240 - elapsed \)\)/u);
  assert.match(production.run, /remaining" -gt 2340; then remaining=2340/u);
  assert.match(production.run, /gtimeout --signal=TERM --kill-after=30s/u);
  assert.equal(job.steps.find((step) => step.name === "Prove filesystem driver and Testcontainers before production build")["timeout-minutes"], 10);
  const runtime = job.steps.find((step) => step.name === "Provision pinned isolated container runtime");
  assert.equal(runtime["timeout-minutes"], 15);
  assert.equal(runtime.id, "isolation_runtime");
  const reports = job.steps.find((step) => step.id === "isolation_reports");

  assert.equal(reports.with.name, "execution-isolation-part-${{ matrix.part }}-of-6-reports");
  assert.equal(reports.with.path, "${{ runner.temp }}/maister-isolation-evidence/ci-reports/");
  assert.equal(reports.with["if-no-files-found"], "error");
  assert.equal(reports.if, "always() && steps.isolation_runtime.outcome == 'success'");
  assert(job.steps.indexOf(reports) < job.steps.indexOf(cleanup));
  const rawReports = job.steps.find((step) => step.name === "Preserve failed outer reports before runtime cleanup");

  assert(rawReports, "failed outer reporters must survive runtime teardown");
  assert.equal(rawReports.if, reports.if);
  assert.equal(cleanup.if, "always()");
  assert.equal(rawReports.with.name, "execution-isolation-part-${{ matrix.part }}-of-6-raw-reports");
  assert.equal(rawReports.with.path, "${{ runner.temp }}/maister-isolation-evidence/maister-ab-isolation-*/vitest.json");
  assert.equal(rawReports.with["if-no-files-found"], "error");
  assert(job.steps.indexOf(rawReports) < job.steps.indexOf(cleanup));
  const diagnostics = job.steps.find((step) => step.name === "Preserve isolation diagnostics");

  assert.equal(diagnostics.if, "always()");
  assert.equal(diagnostics.with.name, "execution-isolation-part-${{ matrix.part }}-of-6-diagnostics");
  assert(job.steps.indexOf(cleanup) < job.steps.indexOf(diagnostics));
  assert.deepEqual(gate.needs, ["execution-isolation"]);
  assert.equal(gate.if, "${{ !cancelled() }}");
  assert.equal(gate.env.MAISTER_ISOLATION_JOB_RESULT, "${{ needs.execution-isolation.result }}");
  const downloads = gate.steps.filter((step) => step.uses?.startsWith("actions/download-artifact@"));

  assert.deepEqual(downloads.map((step) => [step.with.name, step.with.path]),
    [1, 2, 3, 4, 5, 6].map((part) => [
      `execution-isolation-part-${part}-of-6-reports`,
      `\${{ runner.temp }}/maister-isolation-combined/part-${part}`,
    ]));
  assert(gate.steps.some((step) => step.run?.includes("isolation-ci-evidence.mjs")));
  assert.deepEqual(workflow.jobs["execution-data-plane"].strategy.matrix, { node: ["24.22.3"], shard: [1, 2, 3] });
  assert.deepEqual(workflow.jobs["execution-runtime-supervisor"].strategy.matrix, { node: ["24.22.3", "26.13.1"] });
  for (const [name, suiteMatch] of [
    ["external-api-integration", "test:integration:external"],
    ["integration", "test:integration:remainder"],
    ["execution-data-plane", "test:integration:ab"],
    ["node26-compatibility", "test:runtime:compatibility"],
  ]) {
    const steps = workflow.jobs[name].steps;
    const installIndex = steps.findIndex((step) => step.run?.includes("pnpm install --frozen-lockfile"));
    const pullIndex = steps.findIndex((step) => step.run === "node scripts/pull-isolation-images.mjs");
    const suiteIndex = steps.findIndex((step) => step.run?.includes(suiteMatch));

    assert(installIndex >= 0 && pullIndex > installIndex && suiteIndex > pullIndex,
      `${name} must pull database and reaper images before ${suiteMatch}`);
  }
});

test("isolation evidence uploads retry once after cleanup and keep a failed retry fatal", () => {
  const { steps } = workflow.jobs["execution-isolation"];
  const uploadIds = ["isolation_reports", "isolation_raw_reports", "isolation_diagnostics"];
  const delay = steps.find((step) => step.id === "isolation_upload_backoff");

  assert(delay, "artifact recovery must give the service time to recover");
  assert(steps.indexOf(cleanup) < steps.indexOf(delay));
  assert.equal(delay.run, "sleep 45");
  assert.equal(delay["timeout-minutes"], 1);
  assert.match(delay.if, /!cancelled\(\)/u);

  for (const id of uploadIds) {
    const first = steps.find((step) => step.id === id);
    const retry = steps.find((step) => step.id === `${id}_retry`);

    assert(first && retry, `missing artifact upload attempts for ${id}`);
    const failed = `steps.${id}.outcome == 'failure'`;

    assert.equal(first["continue-on-error"], true);
    assert.equal(first.with["if-no-files-found"], "error");
    assert(delay.if.includes(failed));
    assert(steps.indexOf(first) < steps.indexOf(delay));
    assert(steps.indexOf(delay) < steps.indexOf(retry));
    assert.equal(retry.if, "${{ !cancelled() && " + failed + " }}");
    assert.equal(retry["continue-on-error"] ?? false, false);
    assert.equal(retry["timeout-minutes"], 1);
    assert.equal(retry.uses, first.uses);
    assert.deepEqual(retry.with, { ...first.with, overwrite: true });
  }
});

test("isolation compile cache proves real inherited compilation before publishing a fresh private path and refuses disabled or missing capabilities", (context) => {
  const steps = workflow.jobs["execution-isolation"].steps;
  const index = steps.findIndex(
    (step) => step.name === "Prepare private Node compile cache",
  );
  const cacheSetup = fileURLToPath(
    new URL("./setup-isolation-ci-compile-cache.mjs", import.meta.url),
  );
  const runtimeModule = new URL("../runtime/node-version.ts", import.meta.url)
    .href;
  const root = mkdtempSync(join(tmpdir(), "maister-ci-cache-"));
  const runnerTemp = join(root, "job-temp");
  const linkedTemp = join(root, "linked-temp");
  const githubEnv = join(root, "github.env");
  const evidence = join(runnerTemp, "maister-isolation-evidence");
  const baseEnv = {
    ...process.env,
    RUNNER_TEMP: linkedTemp,
    GITHUB_ENV: githubEnv,
    NODE_COMPILE_CACHE: join(root, "foreign-cache"),
    MAISTER_TEST_EVIDENCE_DIR: evidence,
  };

  delete baseEnv.NODE_DISABLE_COMPILE_CACHE;
  function run(env) {
    const result = spawnSync(process.execPath, [cacheSetup], {
      encoding: "utf8",
      timeout: 15_000,
      env,
    });

    assert.equal(result.error, undefined, result.stderr);

    return result;
  }
  function persistedFiles(directory) {
    return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
      const item = join(directory, entry.name);

      return entry.isDirectory() ? persistedFiles(item) : [item];
    });
  }

  try {
    assert(index > 0);
    assert.equal(
      steps[index].run,
      "node scripts/setup-isolation-ci-compile-cache.mjs",
    );
    assert.equal(steps[index - 1].run, "pnpm runtime:check");
    assert.equal(
      steps[index + 1].name,
      "Provision pinned isolated container runtime",
    );
    mkdirSync(runnerTemp);
    mkdirSync(evidence);
    symlinkSync(runnerTemp, linkedTemp);
    const ready = [];

    for (let attempt = 0; attempt < 2; attempt += 1) {
      writeFileSync(githubEnv, "");
      const result = run(baseEnv);

      assert.equal(result.status, 0, result.stderr);
      const receipt = JSON.parse(result.stdout);

      assert.equal(receipt.event, "isolation-node-compile-cache-ready");
      assert.equal(receipt.node, process.versions.node);
      assert.equal(receipt.cacheStatus, "ALREADY_ENABLED");
      assert.equal(receipt.runtimeModule, runtimeModule);
      assert.equal(dirname(receipt.cacheRoot), realpathSync(runnerTemp));
      assert.equal(realpathSync(receipt.cacheRoot), receipt.cacheRoot);
      assert.equal(statSync(receipt.cacheRoot).mode & 0o777, 0o700);
      assert(receipt.cacheDirectory.startsWith(`${receipt.cacheRoot}/`));
      assert(!receipt.cacheRoot.startsWith(`${realpathSync(evidence)}/`));
      const files = persistedFiles(receipt.cacheDirectory);

      assert(files.length > 0);
      assert.equal(receipt.cacheFiles, files.length);
      assert.equal(
        receipt.cacheBytes,
        files.reduce((total, file) => total + statSync(file).size, 0),
      );
      assert(receipt.cacheBytes > 0);
      assert.equal(
        readFileSync(githubEnv, "utf8"),
        `NODE_COMPILE_CACHE=${receipt.cacheRoot}\n`,
      );
      ready.push(receipt);
    }
    assert.notEqual(ready[0].cacheRoot, ready[1].cacheRoot);
    const refusals = [];
    const unpublished = "OWNER_ENTRY=untouched\n";

    for (const disabled of ["1", "0"]) {
      writeFileSync(githubEnv, unpublished);
      const result = run({ ...baseEnv, NODE_DISABLE_COMPILE_CACHE: disabled });

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /compile cache witness failed/u);
      assert.match(
        result.stderr,
        /initial compile cache directory is unavailable/u,
      );
      assert.equal(readFileSync(githubEnv, "utf8"), unpublished);
      refusals.push({ disabled, status: result.status, stderr: result.stderr });
    }
    for (const missing of ["RUNNER_TEMP", "GITHUB_ENV"]) {
      writeFileSync(githubEnv, unpublished);
      const env = { ...baseEnv };

      delete env[missing];
      const result = run(env);

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, new RegExp(`${missing} is required`, "u"));
      assert.equal(readFileSync(githubEnv, "utf8"), unpublished);
    }
    for (const key of ["RUNNER_TEMP", "GITHUB_ENV"]) {
      writeFileSync(githubEnv, unpublished);
      const result = run({
        ...baseEnv,
        [key]: `${baseEnv[key]}\nforeign-export`,
      });

      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /must not contain CR or LF/u);
      assert.equal(readFileSync(githubEnv, "utf8"), unpublished);
    }
    context.diagnostic(
      JSON.stringify({
        event: "compile-cache-real-control",
        node: process.versions.node,
        ready,
        refusals,
      }),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function installCommand(binDir, name, body) {
  const path = join(binDir, name);

  writeFileSync(path, body);
  chmodSync(path, 0o755);
}

async function runSetup(reportedSocket, maxSocketBytes, { corruptArchive, startup = "ready" } = {}) {
  // The owning Unix socket fixture must fit Lima's path bound on both Darwin
  // and Linux; RUNNER_TEMP is padded below to exercise its exact byte limit.
  const root = mkdtempSync("/tmp/ci-");
  const shortestSocket = join(
    realpathSync(root),
    "maister-isolation-runtime",
    "lima",
    "colima-maister-s52",
    "ssh.sock.1234567890123456",
  );
  const paddingBytes = maxSocketBytes - Buffer.byteLength(shortestSocket) - 1;

  assert(paddingBytes >= 3, "fixture root must fit the Lima socket boundary");
  const runnerTemp = join(root, `界${"p".repeat(paddingBytes - 3)}`);
  const binDir = join(root, "commands");
  const eventsPath = join(root, "events.jsonl");
  const sourceSocket = join(root, "fixture.sock");
  const githubEnv = join(root, "github.env");
  const colimaFixture = join(root, "colima-fixture");
  const archives = join(root, "archives");
  const server = createServer();

  try {
    mkdirSync(binDir);
    mkdirSync(runnerTemp);
    writeFileSync(githubEnv, "");
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(sourceSocket, resolve);
    });
    installCommand(
      binDir,
      "uname",
      '#!/bin/sh\ncase "$1" in -s) printf "Darwin\\n";; -m) printf "x86_64\\n";; *) exit 1;; esac\n',
    );
    installCommand(binDir, "brew", "#!/bin/sh\nexit 91\n");
    installCommand(binDir, "curl", `#!/bin/sh
set -eu
printf '{"command":"curl"}\\n' >> "$EVENTS_PATH"
while test "$#" -gt 0; do
  case "$1" in
    https://*) asset=\${1##*/} ;;
    --output) cp "$ARCHIVES/$asset" "$2"; exit ;;
  esac
  shift
done
exit 1
`);
    installCommand(binDir, "shasum", `#!/bin/sh
read -r digest archive
test -z "$CORRUPT_ARCHIVE" || test "\${archive##*/}" != "$CORRUPT_ARCHIVE"
`);
    // These commands model the pinned CLI's home-selection contract. The real
    // setup shell, Node URI/path validation and Unix socket checks still run.
    writeFileSync(
      colimaFixture,
      `#!${process.execPath}\n` +
        String.raw`
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
const args = process.argv.slice(2);
const home = process.env.COLIMA_HOME;
appendFileSync(process.env.EVENTS_PATH, JSON.stringify({ command: "colima", args, home, homeExists: existsSync(home), limaHome: process.env.LIMA_HOME }) + "\n");
if (args.includes("start")) {
  const longestSocket = join(realpathSync(process.env.LIMA_HOME), "colima-maister-s52", "ssh.sock.1234567890123456");
  if (Buffer.byteLength(longestSocket) >= 104) throw new Error("Pinned Lima rejects an overlong SSH socket: " + longestSocket);
  const scenario = process.env.STARTUP;
  if (scenario === "image-reset" || scenario === "image-timeout" || scenario === "image-invalid") {
    if (scenario === "image-invalid" || !existsSync(process.env.STOPPED)) {
      writeFileSync(process.env.STOPPED, "");
      const detail =
        scenario === "image-reset"
          ? "connection reset by peer"
          : scenario === "image-timeout"
            ? "connection timed out"
            : "checksum mismatch";
      console.error("error during image download: " + detail);
      process.exit(1);
    }
  } else if (scenario.startsWith("dhcp-exit-")) {
    if (!existsSync(process.env.STOPPED) || scenario === "dhcp-exit-repeat") {
      writeFileSync(process.env.STOPPED, "exited");
      console.error('[hostagent] Failed to wait for the guest SSH server to become available, falling back to usernet forwarder error="Get http://lima/services/dhcp/leases: context deadline exceeded"');
      const cause = scenario === "dhcp-exit-other" ? "disk unavailable" : "Get http://lima/services/dhcp/leases: context deadline exceeded";
      console.error("[hostagent] Driver stopped due to error: " + cause);
      if (scenario !== "dhcp-exit-unknown") console.error('level=fatal msg="exiting, status={Running:false Degraded:false Exiting:true Errors:[] SSHLocalPort:0}"');
      if (scenario === "dhcp-exit-ready") console.error("READY. Run limactl shell colima-maister-s52 to open the shell.");
      process.exit(1);
    }
  } else if (scenario.startsWith("docker-restart-")) {
    if (!existsSync(process.env.STOPPED)) {
      const ready = "READY. Run limactl shell colima-maister-s52 to open the shell.";
      console.error(ready);
      if (scenario !== "docker-restart-unrelated") console.error('level=info msg="starting ..." context=docker');
      console.error('time="2026-12-21T13:15:09Z" level=info msg="Sending SIGINT to hostagent process 6666"');
      console.error('time="2026-12-21T13:15:17Z" level=info msg="Using the existing instance colima-maister-s52"');
      console.error('time="2026-12-21T13:17:15Z" level=info msg="( 5/5) Boot scripts to be finished"');
      if (scenario === "docker-restart-later-timeout") console.error(ready);
      process.exit(124);
    }
    // A new profile would need another cold boot and Docker group restart.
    if (readFileSync(process.env.STOPPED, "utf8") !== "stopped") process.exit(124);
  } else if (scenario !== "ready" && !existsSync(process.env.STOPPED)) {
    const ready = "READY. Run limactl shell colima-maister-s52 to open the shell.";
    console.error(ready);
    console.error('[hostagent] Failed to wait for the guest SSH server to become available, falling back to usernet forwarder error="Get http://lima/services/dhcp/leases: context deadline exceeded"');
    if (scenario === "later-timeout") console.error(ready);
    process.exit(124);
  }
  if (scenario === "retry-failed") process.exit(29);
  const selectedHome = existsSync(home) ? home : process.env.FIXTURE_DEFAULT_HOME;
  mkdirSync(selectedHome, { recursive: true });
  const profileDir = join(selectedHome, "maister-s52");
  const foreignDir = join(process.env.RUNNER_TEMP, "foreign");
  const owned = process.env.REPORTED_SOCKET === "owned";
  const linked = process.env.REPORTED_SOCKET === "linked-foreign";
  const socket = join(owned ? profileDir : foreignDir, "docker.sock");
  mkdirSync(dirname(socket), { recursive: true });
  renameSync(process.env.SOURCE_SOCKET, socket);
  if (linked) symlinkSync(foreignDir, profileDir);
  writeFileSync(process.env.STATUS_SOCKET, linked ? join(profileDir, "docker.sock") : socket);
} else if (args.includes("stop")) {
  if (process.env.STARTUP === "stop-failed" || process.env.STARTUP === "docker-restart-stop-failed") process.exit(28);
  writeFileSync(process.env.STOPPED, "stopped");
} else if (args.includes("delete")) {
  writeFileSync(process.env.STOPPED, "deleted");
} else if (args.includes("status")) {
  process.stdout.write(JSON.stringify({ docker_socket: "unix://" + readFileSync(process.env.STATUS_SOCKET, "utf8") }));
} else if (args.includes("ssh")) {
  const command = args.at(-1);
  if (command === "/etc/resolv.conf") process.stdout.write("nameserver 192.168.5.1\n");
  else if (command === "/etc/dnsmasq.d/01-colima.conf") process.stdout.write("server=1.1.1.1\n");
  else if (args.includes("uname")) process.stdout.write("Linux colima 6.8.0-generic x86_64 GNU/Linux\n");
  else throw new Error("Unexpected Colima ssh command: " + JSON.stringify(args));
} else if (!args.includes("version")) {
  throw new Error("Unexpected Colima command: " + JSON.stringify(args));
}
`,
    );
    const tools = join(root, "tool-fixtures");
    mkdirSync(join(tools, "bin"), { recursive: true });
    mkdirSync(join(tools, "coreutils/9.11/bin"), { recursive: true });
    installCommand(join(tools, "bin"), "limactl", "#!/bin/sh\nexit 0\n");
    installCommand(join(tools, "coreutils/9.11/bin"), "gtimeout", `#!/bin/sh
set -eu
if test "$1" = --version; then exit 0; fi
test "$1" = --signal=TERM
test "$2" = --kill-after=10s
printf '{"command":"gtimeout","deadline":"%s"}\\n' "$3" >> "$EVENTS_PATH"
shift 3
exec "$@"
`);
    installCommand(
      join(tools, "bin"),
      "docker",
      `#!${process.execPath}\n` +
        String.raw`
import { appendFileSync } from "node:fs";
appendFileSync(process.env.EVENTS_PATH, JSON.stringify({ command: "docker", args: process.argv.slice(2), host: process.env.DOCKER_HOST }) + "\n");
`,
    );
    mkdirSync(archives);
    writeFileSync(join(archives, "colima-Darwin-x86_64"), readFileSync(colimaFixture));
    for (const [asset, member] of [
      ["lima-2.3.1-Darwin-x86_64.tar.gz", "bin/limactl"],
      ["docker-cli_29.10.1.tgz", "bin/docker"],
      ["sha256:8b7880f72dbbcebbeb2205dcd89c1b080c37348f4b88c0bae97ba27d7cd8ff9f", "coreutils/9.11/bin/gtimeout"],
    ]) {
      const packed = spawnSync("tar", ["-czf", join(archives, asset), "-C", tools, member]);
      assert.equal(packed.status, 0, packed.stderr.toString());
    }
    const started = performance.now();
    const result = spawnSync("bash", [setupPath], {
      encoding: "utf8",
      timeout: 15_000,
      env: {
        ...process.env,
        FIXTURE_DEFAULT_HOME: join(root, "fixture-home", ".colima"),
        PATH: `${binDir}:${dirname(process.execPath)}:${process.env.PATH}`,
        RUNNER_TEMP: runnerTemp,
        GITHUB_ENV: githubEnv,
        GITHUB_PATH: join(root, "github.path"),
        LIMA_HOME: join(root, "foreign-lima"),
        EVENTS_PATH: eventsPath,
        ARCHIVES: archives,
        CORRUPT_ARCHIVE: corruptArchive ?? "",
        STARTUP: startup,
        STOPPED: join(root, "stopped"),
        SOURCE_SOCKET: sourceSocket,
        STATUS_SOCKET: join(root, "status.socket"),
        REPORTED_SOCKET: reportedSocket,
      },
    });

    if (result.error) {
      // Capture only recognized fixture phases before the private root is removed.
      // A killed writer may have left an incomplete last line.
      const events = existsSync(eventsPath) ? readFileSync(eventsPath, "utf8") : "";
      const commands = [...events.matchAll(/"command":"(curl|gtimeout|colima|docker)"/gu)];
      const diagnostic = {
        event: "isolation-setup-child-error",
        reportedSocket,
        startup,
        code: result.error.code,
        signal: result.signal,
        durationMs: Math.round(performance.now() - started),
        commandCount: commands.length,
        recentCommands: commands.slice(-8).map(match => match[1]),
        publishedSocket: /^DOCKER_HOST=/mu.test(readFileSync(githubEnv, "utf8")),
      };
      throw new Error(JSON.stringify(diagnostic), { cause: result.error });
    }

    return {
      status: result.status,
      stderr: result.stderr,
      stdout: result.stdout,
      home: join(runnerTemp, "maister-isolation-runtime", "colima"),
      limaHome: join(runnerTemp, "maister-isolation-runtime", "lima"),
      ownedSocket: join(
        realpathSync(runnerTemp),
        "maister-isolation-runtime",
        "colima",
        "maister-s52",
        "docker.sock",
      ),
      events: existsSync(eventsPath)
        ? readFileSync(eventsPath, "utf8").trim().split("\n").map(JSON.parse)
        : [],
      githubEnv: readFileSync(githubEnv, "utf8"),
    };
  } finally {
    if (server.listening) {
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    }
    rmSync(root, { recursive: true, force: true });
  }
}

test("isolation setup creates its job home before Colima and declares the guest DNS boundary", async () => {
  const result = await runSetup("owned", 103);
  const colima = result.events.filter((event) => event.command === "colima");
  const start = colima.filter((event) => event.args.includes("start"));

  assert.equal(result.status, 0, result.stderr);
  assert.equal(colima[0].homeExists, true);
  assert.equal(colima[0].home, result.home);
  assert.equal(colima[0].limaHome, result.limaHome);
  assert.equal(start.length, 1);
  assert.deepEqual(start[0].args, [
    "--profile",
    "maister-s52",
    "start",
    "--runtime",
    "docker",
    "--vm-type",
    "vz",
    "--mount-type",
    "virtiofs",
    "--cpu",
    "2",
    "--memory",
    "6",
    "--disk",
    "20",
    "--dns",
    "1.1.1.1",
  ]);
  assert.deepEqual(
    colima
      .filter((event) => event.args.includes("ssh"))
      .map((event) => event.args),
    [
      ["--profile", "maister-s52", "ssh", "--", "uname", "-a"],
      ["--profile", "maister-s52", "ssh", "--", "cat", "/etc/resolv.conf"],
      [
        "--profile",
        "maister-s52",
        "ssh",
        "--",
        "cat",
        "/etc/dnsmasq.d/01-colima.conf",
      ],
    ],
  );
  assert.match(result.stdout, /Linux colima 6\.8\.0-generic x86_64/u);
  assert.match(result.stdout, /nameserver 192\.168\.5\.1/u);
  assert.match(result.stdout, /server=1\.1\.1\.1/u);
  assert(
    result.githubEnv.includes(`DOCKER_HOST=unix://${result.ownedSocket}\n`),
  );
  assert(result.githubEnv.includes(`LIMA_HOME=${result.limaHome}\n`));
  assert(
    result.events
      .filter(
        (event) => event.command === "docker" && event.args[0] !== "--version",
      )
      .every((event) => event.host === `unix://${result.ownedSocket}`),
  );
  assert.deepEqual(
    result.events
      .filter((event) => event.command === "docker")
      .map((event) => event.args),
    [
      ["--version"],
      ["version"],
      ["info", "--format", "{{json .DriverStatus}}"],
    ],
  );
});

test("an Intel guest stuck waiting for DHCP gets one bounded recovery before socket publication", async () => {
  const result = await runSetup("owned", 103, { startup: "dhcp-timeout" });
  assert.equal(result.status, 0, result.stderr);
  const commands = result.events.filter((event) => event.command === "colima").map((event) => event.args);
  const start = commands.findIndex((args) => args.includes("start"));

  assert.deepEqual(commands[start + 1], ["--profile", "maister-s52", "stop", "--force"]);
  assert.deepEqual(commands[start + 2], commands[start]);
  assert.deepEqual(commands[start + 3], ["--profile", "maister-s52", "status", "--json"]);
  assert.deepEqual(result.events.filter((event) => event.command === "gtimeout").map((event) => event.deadline),
    ["540s", "45s", "240s"]);
  assert(result.githubEnv.includes(`DOCKER_HOST=unix://${result.ownedSocket}\n`));
});

test("a confirmed Lima DHCP exit resumes the stopped profile without another stop", async () => {
  const result = await runSetup("owned", 103, { startup: "dhcp-exit-stopped" });
  assert.equal(result.status, 0, result.stderr);
  const commands = result.events.filter((event) => event.command === "colima").map((event) => event.args);
  const start = commands.findIndex((args) => args.includes("start"));

  assert.deepEqual(commands[start + 1], commands[start]);
  assert.deepEqual(commands[start + 2], ["--profile", "maister-s52", "status", "--json"]);
  assert.deepEqual(result.events.filter((event) => event.command === "gtimeout").map((event) => event.deadline),
    ["540s", "540s"]);
  assert(result.githubEnv.includes(`DOCKER_HOST=unix://${result.ownedSocket}\n`));
});

test("a timed-out Docker restart resumes the provisioned Intel guest once within the stop and restart budget", async () => {
  const result = await runSetup("owned", 103, { startup: "docker-restart-timeout" });
  assert.equal(result.status, 0, result.stderr);
  const commands = result.events.filter((event) => event.command === "colima").map((event) => event.args);
  const start = commands.findIndex((args) => args.includes("start"));

  assert.deepEqual(commands[start + 1], ["--profile", "maister-s52", "stop", "--force"]);
  assert.deepEqual(commands[start + 2], commands[start]);
  assert.deepEqual(commands[start + 3], ["--profile", "maister-s52", "status", "--json"]);
  assert.deepEqual(result.events.filter((event) => event.command === "gtimeout").map((event) => event.deadline),
    ["540s", "285s", "45s"]);
  assert(result.githubEnv.includes(`DOCKER_HOST=unix://${result.ownedSocket}\n`));
});

test("isolation setup preserves later timeouts and failed recovery without publishing Docker", async () => {
  for (const [startup, status, starts] of [
    ["later-timeout", 124, 1],
    ["dhcp-exit-unknown", 1, 1],
    ["dhcp-exit-other", 1, 1],
    ["dhcp-exit-ready", 1, 1],
    ["dhcp-exit-repeat", 1, 2],
    ["docker-restart-later-timeout", 124, 1],
    ["docker-restart-unrelated", 124, 1],
    ["stop-failed", 28, 1],
    ["docker-restart-stop-failed", 28, 1],
    ["retry-failed", 29, 2],
  ]) {
    const result = await runSetup("owned", 103, { startup });
    assert.equal(result.status, status, startup);
    assert.equal(result.events.filter((event) => event.command === "colima" && event.args.includes("start")).length, starts);
    assert.doesNotMatch(result.githubEnv, /DOCKER_HOST=|TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/u);
  }
});

test("retries an interrupted Colima image transfer once and preserves a checksum failure", async () => {
  for (const startup of ["image-reset", "image-timeout"]) {
    const recovered = await runSetup("owned", 103, { startup });
    assert.equal(recovered.status, 0, `${startup}: ${recovered.stderr}`);
    assert.deepEqual(recovered.events.filter((event) => event.command === "gtimeout").map((event) => event.deadline),
      ["540s", "240s"], startup);
    assert.match(recovered.githubEnv, /DOCKER_HOST=/u, startup);
  }

  const invalid = await runSetup("owned", 103, { startup: "image-invalid" });
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.equal(invalid.events.filter((event) => event.command === "gtimeout").length, 1);
  assert.doesNotMatch(invalid.githubEnv, /DOCKER_HOST=/u);
});

test("isolation setup rejects a corrupt CLI archive before starting Colima", async (context) => {
  for (const archive of ["docker-cli.tgz", "coreutils.tar.gz"]) {
    await context.test(archive, async () => {
      const result = await runSetup("owned", 103, { corruptArchive: archive });
      assert.notEqual(result.status, 0);
      assert.equal(result.events.some((event) => event.command === "colima"), false);
    });
  }
});

test("isolation setup refuses foreign Docker sockets before daemon contact or export", async (context) => {
  for (const socket of ["foreign", "linked-foreign"]) {
    await context.test(socket, async () => {
      const result = await runSetup(socket, 103);

      assert.notEqual(result.status, 0);
      assert.match(
        result.stderr,
        /docker_socket must resolve to the job-owned profile socket/u,
      );
      assert.doesNotMatch(
        result.githubEnv,
        /DOCKER_HOST=|TESTCONTAINERS_DOCKER_SOCKET_OVERRIDE=/u,
      );
      assert.deepEqual(
        result.events
          .filter((event) => event.command === "docker")
          .map((event) => event.args),
        [["--version"]],
      );
    });
  }
});

test("isolation setup rejects Lima's 104-byte socket path before downloading or contacting a runtime", async () => {
  const result = await runSetup("owned", 104);

  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Lima 2\.3\.1 SSH socket path must be shorter than 104 bytes: received 104 bytes/u,
  );
  assert.deepEqual(result.events, []);
  assert.equal(result.githubEnv, "");
});

function runCleanup({ timingWritable, deleteStatus }) {
  const root = mkdtempSync(join(tmpdir(), "maister-ci-cleanup-"));
  const evidenceDir = join(root, "evidence");
  const runtimeDir = join(root, "maister-isolation-runtime");
  const binDir = join(runtimeDir, "bin");
  const deleteLog = join(root, "delete.log");

  try {
    mkdirSync(evidenceDir);
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(runtimeDir, "maister-s52.start-attempted"), "1\n");
    const colima = join(binDir, "colima");

    writeFileSync(
      colima,
      '#!/bin/sh\nprintf \'deleted\\n\' >> "$DELETE_LOG"\nexit "$DELETE_STATUS"\n',
    );
    chmodSync(colima, 0o755);
    if (!timingWritable) mkdirSync(join(evidenceDir, "timing.txt"));
    const script = cleanup.run.replaceAll(
      "${{ steps.isolation_reports.outcome }}",
      "success",
    );
    const result = spawnSync("bash", ["-c", script], {
      encoding: "utf8",
      env: {
        ...process.env,
        RUNNER_TEMP: root,
        MAISTER_TEST_EVIDENCE_DIR: evidenceDir,
        S52_JOB_STARTED_AT: String(Math.floor(Date.now() / 1000)),
        DELETE_LOG: deleteLog,
        DELETE_STATUS: String(deleteStatus),
      },
    });

    return {
      status: result.status,
      stderr: result.stderr,
      deleted: existsSync(deleteLog) ? readFileSync(deleteLog, "utf8") : null,
      timing: timingWritable
        ? readFileSync(join(evidenceDir, "timing.txt"), "utf8")
        : null,
    };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

test("isolation cleanup deletes the owned profile even when timing cannot be written", () => {
  const result = runCleanup({ timingWritable: false, deleteStatus: 0 });

  assert.equal(result.deleted, "deleted\n");
  assert.notEqual(result.status, 0);
  assert.match(
    result.stderr,
    /Failed to record container runtime cleanup outcome/u,
  );
});

test("isolation cleanup preserves a Colima deletion failure in its timing and exit code", () => {
  const result = runCleanup({ timingWritable: true, deleteStatus: 42 });

  assert.equal(result.deleted, "deleted\n");
  assert.equal(result.status, 42);
  assert.match(result.timing, /reports_upload_outcome=success/u);
  assert.match(result.timing, /runtime_cleanup_exit_code=42/u);
});

test("isolation image preflight retries transient guest DNS timeouts and fails immediately on permanent errors", () => {
  const sleeps = [];
  let attempts = 0;

  pullPreflightImage("pgvector/pgvector:pg16", {
    maxAttempts: 4,
    baseDelayMs: 2_000,
    sleep: (ms) => sleeps.push(ms),
    runPull: () => {
      attempts += 1;
      if (attempts < 3) {
        return {
          status: 1,
          stdout: "",
          stderr:
            'Error response from daemon: Head "https://registry-1.docker.io/v2/pgvector/pgvector/manifests/pg16": dial tcp: lookup registry-1.docker.io on 192.168.5.1:53: read udp 192.168.5.1:48977->192.168.5.1:53: i/o timeout\n',
        };
      }
      return { status: 0, stdout: "pgvector/pgvector:pg16\n", stderr: "" };
    },
  });
  assert.equal(attempts, 3);
  assert.deepEqual(sleeps, [2_000, 4_000]);

  let permanentAttempts = 0;
  assert.throws(
    () =>
      pullPreflightImage("pgvector/pgvector:nonexistent", {
        maxAttempts: 4,
        baseDelayMs: 2_000,
        sleep: () => {
          throw new Error("permanent pull failure must not sleep");
        },
        runPull: () => {
          permanentAttempts += 1;
          return {
            status: 1,
            stdout: "",
            stderr: "Error response from daemon: manifest for pgvector/pgvector:nonexistent not found: manifest unknown\n",
          };
        },
      }),
    /Command failed: docker pull --quiet pgvector\/pgvector:nonexistent/u,
  );
  assert.equal(permanentAttempts, 1);
});
