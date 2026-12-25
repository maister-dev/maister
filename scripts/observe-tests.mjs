import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { glob, mkdir, mkdtemp, readFile, readlink, realpath, rename, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join, sep } from "node:path";
import { promisify } from "node:util";

import { invocationRecords, invocationRootPresent } from "../web/test-support/process-invocation.ts";

const run = promisify(execFile);
const [profile, option, name] = process.argv.slice(2);
const qualification = option === "--qualification";
const [command, ...args] = process.argv.slice(qualification ? 5 : 3);
assert(["cold", "warm"].includes(profile) && command, "Usage: node scripts/observe-tests.mjs cold|warm [--qualification <group>] <command> [args...]");
// Strict owners write their own reports. Never relocate their ledger or add
// measurement files to a directory consumed by a qualification gate.
async function observationDirectory() {
  if (!qualification) return mkdtemp(join(process.env.MAISTER_TEST_EVIDENCE_DIR ?? tmpdir(), "test-resources-"));

  assert.match(name, /^[a-z][a-z0-9-]{0,47}$/u);
  assert(process.env.RUNNER_TEMP && process.env.GITHUB_JOB);
  assert.match(process.env.GITHUB_RUN_ID, /^[1-9]\d*$/u);
  assert.match(process.env.GITHUB_RUN_ATTEMPT, /^[1-9]\d*$/u);
  const root = join(process.env.RUNNER_TEMP, "maister-qualification");
  await mkdir(root, { recursive: true, mode: 0o700 });
  await writeFile(join(root, name + ".json"), JSON.stringify({ complete: false }), { flag: "wx", mode: 0o600 });
  return root;
}
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (qualification) assert.equal(revision, process.env.GITHUB_SHA, "Qualification checkout differs from GITHUB_SHA");
const directory = await observationDirectory();
const identity = {
  schema: 4, observation: randomUUID(), startedAt: Date.now(), profile, revision, platform: process.platform, arch: process.arch,
  node: process.versions.node, run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT,
  job: process.env.GITHUB_JOB, group: qualification ? name : process.env.MAISTER_TEST_GROUP, workers: process.env.MAISTER_TEST_MAX_WORKERS,
};
const started = performance.now();
const observed = new Map();
const containers = new Map();
const maxRecords = 4096;
let truncated = false;
let missedTicks = 0;
let missedDockerTicks = 0;
let dockerSamples = 0;
let dockerFailures = 0;
let dockerStatsFailures = 0;
let dockerDeparturesOnFailure = 0;
let dockerRecheckFailures = 0;
let peakContainers = 0;
let samples = 0;
let cancellation = null;
let storageSamples = 0;
let storageFailures = 0;
let peakEvidenceKiB = null;
let peakTemporaryKiB = null;
let temporarySamples = 0;
let temporaryFailures = 0;
let peakContainerBytes = null;

async function sampleTemporaryRoots() {
  const temporary = await realpath(tmpdir());
  const evidence = await realpath(directory);
  const roots = [];
  let inspected = 0;
  // Read only root records. Re-reading every process and allocation on each
  // tick would scale with the lifetime of a large integration lane.
  for await (const file of glob("maister-*/processes/*/root-*.json", { cwd: directory, withFileTypes: true })) {
    if (++inspected > maxRecords) {
      truncated = true;
      throw new Error("Root sample exceeded its record limit");
    }
    assert(file.isFile());
    const owner = { directory: file.parentPath, id: file.parentPath.split(sep).at(-1) };
    assert.match(owner.id, /^[a-f0-9-]{36}$/u);
    const record = JSON.parse(await readFile(join(file.parentPath, file.name), "utf8"));
    assert(record.kind === "root" && record.root.startsWith(temporary + sep));
    if (!(await invocationRootPresent(owner, record))) continue;
    assert.equal(await realpath(record.root), record.root);
    assert(!evidence.startsWith(record.root + sep) && evidence !== record.root);
    if (!record.root.startsWith(evidence + sep)) roots.push(record.root);
  }
  const selected = [];
  for (const root of roots.sort()) {
    if (!selected.some(parent => root === parent || root.startsWith(parent + sep))) selected.push(root);
  }
  if (!selected.length) return;
  const { stdout } = await run("du", ["-skc", ...selected], {
    env: { ...process.env, LC_ALL: "C" }, timeout: 2000, maxBuffer: 512 * 1024,
  });
  const total = Number(/^(\d+)\s+total$/u.exec(stdout.trimEnd().split("\n").at(-1))?.[1]);
  assert(Number.isSafeInteger(total) && total >= 0);
  peakTemporaryKiB = Math.max(peakTemporaryKiB ?? 0, total);
  temporarySamples++;
}

// This boundary owns the evidence directory only. Never traverse system
// temporary roots, follow symlinks or retain file names from failed probes.
async function sampleEvidence() {
  try {
    const { stdout } = await run("du", ["-sk", directory], { timeout: 2000, maxBuffer: 16 * 1024 });
    const size = Number(/^(\d+)\s/.exec(stdout)?.[1]);
    assert(Number.isSafeInteger(size) && size >= 0, "Invalid evidence size");
    peakEvidenceKiB = Math.max(peakEvidenceKiB ?? 0, size);
    storageSamples++;
  } catch (error) {
    storageFailures++;
    if (storageFailures === 1) console.error(JSON.stringify({ event: "storage-sample-failed", code: error.code }));
  }
  try {
    await sampleTemporaryRoots();
  } catch (error) {
    temporaryFailures++;
    if (temporaryFailures === 1) console.error(JSON.stringify({ event: "temporary-sample-failed", code: error.code }));
  }
}

async function runningContainers() {
  const { stdout } = await run("docker", [
    "ps", "--filter", "label=maister.test.observation=" + identity.observation, "--format", "{{.ID}}",
  ], { timeout: 3000 });
  const ids = stdout.trim().split("\n").filter(Boolean);
  assert(new Set(ids).size === ids.length && ids.every(id => /^[0-9a-f]{12}$/u.test(id)));
  return ids;
}

async function sampleMemory(ids) {
  const remaining = new Set(ids);
  const stats = await run("docker", [
    "stats", "--no-stream", "--format", "{{.ID}} {{.MemUsage}}", ...ids,
  ], { timeout: 5000 });
  const current = new Map();
  for (const line of stats.stdout.trim().split("\n")) {
    const match = /^(\w+) (\d+(?:\.\d+)?)(B|KiB|MiB|GiB)\s*\//.exec(line);
    assert.ok(match && remaining.delete(match[1]), "Incomplete Docker stats");
    const [, id, value, unit] = match;
    const bytes = Number(value) * 1024 ** ["B", "KiB", "MiB", "GiB"].indexOf(unit);
    assert(Number.isSafeInteger(Math.round(bytes)));
    current.set(id, Math.round(bytes));
  }
  assert.equal(remaining.size, 0, "Missing Docker stats");
  const total = [...current.values()].reduce((sum, value) => sum + value, 0);
  assert(Number.isSafeInteger(total));
  peakContainerBytes = Math.max(peakContainerBytes ?? 0, total);
  for (const [id, bytes] of current) {
    if (!containers.has(id) && containers.size >= maxRecords) {
      truncated = true;
      continue;
    }
    containers.set(id, Math.max(containers.get(id) ?? 0, bytes));
  }
}

async function sampleContainers() {
  const ids = await runningContainers();
  peakContainers = Math.max(peakContainers, ids.length);
  if (ids.length) {
    try {
      await sampleMemory(ids);
    } catch (error) {
      dockerStatsFailures++;
      // Record churn without accepting a partial reading or repeating stats.
      try {
        const live = new Set(await runningContainers());
        if (ids.some(id => !live.has(id))) dockerDeparturesOnFailure++;
      } catch (recheckError) {
        dockerRecheckFailures++;
        if (dockerRecheckFailures === 1)
          console.error(JSON.stringify({ event: "docker-recheck-failed", code: recheckError.code }));
      }
      throw error;
    }
  }
  dockerSamples++;
}
let failedSamples = 0;
let peakTreeKiB = 0;
let peakProcesses = 0;
let treePeak = null;
const peakRoleKiB = new Map();

// Never persist command lines, credentials or unrelated process identities.
const rolePattern = /playwright|chromium|firefox|chrome|vitest|next-server|next-build|supervisor|node|git|postgres|docker/i;

async function processRole(pid, root, commandName) {
  const named = rolePattern.exec(basename(commandName))?.[0].toLowerCase();
  if (named) return named;
  // Linux comm can change after startup (including a Node thread title).
  // Keep specific worker titles, then identify the executable without reading argv.
  if (pid === root && command === process.execPath) return "node";
  if (process.platform !== "linux") return "other";
  try {
    const executable = await readlink(`/proc/${pid}/exe`);
    return rolePattern.exec(basename(executable))?.[0].toLowerCase() ?? "other";
  } catch (error) {
    // A sampled child can exit or run under an isolated identity.
    if (["ENOENT", "ESRCH", "EACCES", "EPERM"].includes(error.code)) return "other";
    throw error;
  }
}

async function sample(root) {
  const { stdout } = await run("ps", ["-axwwo", "pid=,ppid=,pgid=,rss=,time=,lstart=,comm="], {
    env: { ...process.env, LC_ALL: "C" }, timeout: 2000, maxBuffer: 8 * 1024 * 1024,
  });
  const children = new Map();
  let first;
  for (const line of stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\d+\s+\S+\s+\d+)\s+(.+)$/.exec(line);
    if (!row) continue;
    if (Number(row[1]) === root) first = row;
    const parent = Number(row[2]);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(row);
  }
  if (!first) {
    missedTicks++;
    return;
  }
  const now = Math.round(performance.now() - started);
  const queue = [first];
  let rss = 0;
  const byRole = new Map();
  for (const [, id, parent, group, kib, cpu, start, commandName] of queue) {
    const pid = Number(id);
    const role = await processRole(pid, root, commandName);
    const key = id + "/" + start;
    const previous = observed.get(key);
    if (!previous && observed.size >= maxRecords) truncated = true;
    else observed.set(key, {
      pid, parent: Number(parent), group: Number(group), start, role, firstMs: previous?.firstMs ?? now, lastMs: now, cpu,
      peakKiB: Math.max(previous?.peakKiB ?? 0, Number(kib)),
    });
    rss += Number(kib);
    byRole.set(role, (byRole.get(role) ?? 0) + Number(kib));
    queue.push(...children.get(pid) ?? []);
  }
  // Record a simultaneous attribution, even if the per-process ledger
  // has reached its cap. Per-role maxima need not coincide with this tick.
  if (!treePeak || rss > peakTreeKiB) {
    peakTreeKiB = rss;
    treePeak = { atMs: now, processes: queue.length, rssKiB: Object.fromEntries(byRole) };
  }
  for (const [role, kib] of byRole)
    peakRoleKiB.set(role, Math.max(peakRoleKiB.get(role) ?? 0, kib));
  peakProcesses = Math.max(peakProcesses, queue.length);
  samples++;
  // A hosted runner shutdown can skip both the final summary and artifact upload.
  if (identity.job === "integration" && (samples === 1 || samples % 60 === 0)) {
    console.error(JSON.stringify({
      event: "integration-resource-sample", observation: identity.observation,
      elapsedMs: now, samples, processes: queue.length, treeKiB: rss,
      rssKiB: Object.fromEntries(byRole), peakTreeKiB, peakContainerBytes,
    }));
  }
}

// Registrations include short-lived clients that sampling can miss. Never
// infer an exit or the absence of a leak from these acquisition counts.
async function registeredResources() {
  const ledgers = [];
  const roles = new Set(["runner", "vitest", "playwright", "supervisor", "web", "build", "fixture"]);
  for await (const path of glob("maister-*/processes/*", { cwd: directory, withFileTypes: true })) {
    if (!path.isDirectory()) continue;
    if (ledgers.length >= 64) {
      truncated = true;
      break;
    }
    assert(/^[a-f0-9-]{36}$/u.test(path.name), "Invalid invocation ID");
    const records = await invocationRecords({ id: path.name, directory: join(path.parentPath, path.name) });
    const counts = {};
    let containers = 0;
    let roots = 0;
    for (const record of records) {
      if (record.kind === "process") {
        assert(roles.has(record.role), "Unknown process role");
        counts[record.role] = (counts[record.role] ?? 0) + 1;
      }
      if (record.kind === "container" && record.id !== null) containers++;
      if (record.kind === "root") roots++;
    }
    ledgers.push({ invocation: path.name, roles: counts, roots, containers });
  }
  return ledgers;
}

function snapshot() {
  return {
    ...identity, cancellation, storageSamples, storageFailures, peakEvidenceKiB, samples, failedSamples, missedTicks, missedDockerTicks, truncated,
    peakTemporaryKiB, temporaryFailures, temporarySamples, peakContainerBytes,
    treePeak, peakRoleKiB: samples ? Object.fromEntries(peakRoleKiB) : null,
    peakTreeKiB: samples ? peakTreeKiB : null, peakProcesses: samples ? peakProcesses : null,
    // An empty label query cannot distinguish an older checkout from a short-lived allocation.
    dockerSamples, dockerFailures, dockerStatsFailures, dockerDeparturesOnFailure, dockerRecheckFailures,
    peakContainers: peakContainers || null,
    observedProcesses: observed.size, elapsedMs: Math.round(performance.now() - started),
  };
}

async function persist(summary) {
  if (qualification) {
    // Keep only aggregate counters, even if a strict lane emits sensitive logs.
    const staging = join(directory, name + ".tmp");
    const { ledgers, ...metrics } = summary;
    await writeFile(staging, JSON.stringify(metrics), { mode: 0o600 });
    await rename(staging, join(directory, name + ".json"));
    return;
  }
  const staging = join(directory, "resources.tmp");
  await writeFile(staging, JSON.stringify({
    ...summary, containerPeaksBytes: [...containers.values()], processes: [...observed.values()],
  }), { mode: 0o600 });
  await rename(staging, join(directory, "resources.json"));
}

await persist({ ...snapshot(), complete: false });
console.error(JSON.stringify({ event: "test-observation-start", directory, ...identity }));
const child = spawn(command, args, {
  stdio: "inherit",
  env: { ...process.env, ...(!qualification && { MAISTER_TEST_EVIDENCE_DIR: directory }), MAISTER_TEST_RESOURCE_METRICS: "1", MAISTER_TEST_OBSERVATION_ID: identity.observation },
});
const completed = once(child, "exit");
function cancel(signal) {
  cancellation ??= signal;
  child.kill(signal);
}
const terminate = () => cancel("SIGTERM");
const interrupt = () => cancel("SIGINT");
process.on("SIGTERM", terminate);
process.on("SIGINT", interrupt);
let pending;
let dockerPending;
// The entire Docker-free job must work even without the Docker CLI.
const dockerFree = identity.job === "lint-typecheck-unit" || identity.group === "webUnit" ||
  (qualification && (name.startsWith("native-") || name === "combined"));
const dockerInterval = dockerFree ? undefined : setInterval(() => {
  if (dockerPending) {
    missedDockerTicks++;
    return;
  }
  dockerPending = sampleContainers().catch(error => {
    dockerFailures++;
    if (dockerFailures === 1) console.error(JSON.stringify({ event: "docker-sample-failed", code: error.code }));
  }).finally(() => { dockerPending = undefined; });
}, 3000);
function tick() {
  if (qualification && process.platform === "win32") return; // No POSIX ps or du. Report elapsed time only.
  if (pending || !child.pid) {
    missedTicks++;
    return;
  }
  pending = sample(child.pid).then(async () => {
    if (samples === 1 || samples % 10 === 0) {
      if (!qualification) await sampleEvidence();
      await persist({ ...snapshot(), complete: false });
    }
  }).catch(error => {
    failedSamples++;
    if (failedSamples === 1) console.error(JSON.stringify({ event: "test-sample-failed", code: error.code }));
  }).finally(() => { pending = undefined; });
}
tick();
const interval = setInterval(tick, 1000);
let status;
let launchError;
try {
  status = await completed;
} catch (error) {
  launchError = error.code ?? "UNKNOWN";
  status = [null, null];
} finally {
  clearInterval(interval);
  clearInterval(dockerInterval);
  process.off("SIGTERM", terminate);
  process.off("SIGINT", interrupt);
}
const [code, signal] = status;
const elapsedMs = Math.round(performance.now() - started);
await Promise.all([pending, dockerPending]);
if (!qualification) await sampleEvidence();
const ledgers = qualification ? null : await registeredResources().catch(() => {
  console.error(JSON.stringify({ event: "test-ledger-sample-failed", observation: identity.observation }));
  return null;
});
const interruption = cancellation ?? signal;
const exitCode = code || (interruption === "SIGINT" ? 130 : interruption === "SIGTERM" ? 143 : code ?? 1);
const summary = { ...snapshot(), complete: true, code, signal, exitCode, launchError, elapsedMs, ledgers };
console.error(JSON.stringify({ event: "test-observation-end", ...summary }));
await persist(summary);
process.exitCode = exitCode;
