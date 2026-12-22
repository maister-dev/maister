import assert from "node:assert/strict";
import { execFile, execFileSync, spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const [profile, command, ...args] = process.argv.slice(2);
assert(["cold", "warm"].includes(profile) && command, "Usage: node scripts/observe-tests.mjs cold|warm <command> [args...]");
const directory = await mkdtemp(join(process.env.MAISTER_TEST_EVIDENCE_DIR ?? tmpdir(), "test-resources-"));
const revision = execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
const identity = {
  schema: 1, observation: randomUUID(), profile, revision, platform: process.platform, arch: process.arch,
  node: process.versions.node, run: process.env.GITHUB_RUN_ID, attempt: process.env.GITHUB_RUN_ATTEMPT,
  job: process.env.GITHUB_JOB, workers: process.env.MAISTER_TEST_MAX_WORKERS,
};
const started = performance.now();
const observed = new Map();
const containers = new Map();
let dockerSamples = 0;
let dockerFailures = 0;
let peakContainers = 0;
let samples = 0;

async function sampleContainers() {
  const { stdout } = await run("docker", [
    "ps", "--filter", "label=maister.test.observation=" + identity.observation, "--format", "{{.ID}}",
  ], { timeout: 3000 });
  const ids = stdout.trim().split("\n").filter(Boolean);
  peakContainers = Math.max(peakContainers, ids.length);
  if (ids.length) {
    const stats = await run("docker", [
      "stats", "--no-stream", "--format", "{{.ID}} {{.MemUsage}}", ...ids,
    ], { timeout: 5000 });
    for (const line of stats.stdout.trim().split("\n")) {
      const match = /^(\w+) ([\d.]+)(B|KiB|MiB|GiB)\s*\//.exec(line);
      assert.ok(match && ids.includes(match[1]), "Incomplete Docker stats");
      const [, id, value, unit] = match;
      const bytes = Number(value) * 1024 ** ["B", "KiB", "MiB", "GiB"].indexOf(unit);
      containers.set(id, Math.max(containers.get(id) ?? 0, Math.round(bytes)));
    }
  }
  dockerSamples++;
}
let failedSamples = 0;
let peakTreeKiB = 0;
let peakProcesses = 0;

// Never persist command lines, credentials or unrelated process identities.
async function sample(root) {
  const { stdout } = await run("ps", ["-axo", "pid=,ppid=,rss=,time=,comm="], {
    timeout: 2000, maxBuffer: 8 * 1024 * 1024,
  });
  const children = new Map();
  let first;
  for (const line of stdout.split("\n")) {
    const row = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (!row) continue;
    if (Number(row[1]) === root) first = row;
    const parent = Number(row[2]);
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(row);
  }
  if (!first) return;
  const now = Math.round(performance.now() - started);
  const queue = [first];
  let rss = 0;
  for (const [, id, , kib, cpu, commandName] of queue) {
    const pid = Number(id);
    const role = /playwright|chromium|firefox|chrome|vitest|next-server|node|git|postgres|docker/i.exec(commandName.split("/").at(-1))?.[0].toLowerCase() ?? "other";
    const previous = observed.get(pid);
    observed.set(pid, {
      pid, role, firstMs: previous?.firstMs ?? now, lastMs: now, cpu,
      peakKiB: Math.max(previous?.peakKiB ?? 0, Number(kib)),
    });
    rss += Number(kib);
    queue.push(...children.get(pid) ?? []);
  }
  peakTreeKiB = Math.max(peakTreeKiB, rss);
  peakProcesses = Math.max(peakProcesses, queue.length);
  samples++;
}

console.error(JSON.stringify({ event: "test-observation-start", directory, ...identity }));
const child = spawn(command, args, {
  stdio: "inherit",
  env: { ...process.env, MAISTER_TEST_EVIDENCE_DIR: directory, MAISTER_TEST_RESOURCE_METRICS: "1", MAISTER_TEST_OBSERVATION_ID: identity.observation },
});
const completed = once(child, "exit");
const terminate = () => child.kill("SIGTERM");
const interrupt = () => child.kill("SIGINT");
process.on("SIGTERM", terminate);
process.on("SIGINT", interrupt);
let pending;
let dockerPending;
const dockerInterval = setInterval(() => {
  if (dockerPending) return;
  dockerPending = sampleContainers().catch(error => {
    dockerFailures++;
    if (dockerFailures === 1) console.error(JSON.stringify({ event: "docker-sample-failed", code: error.code }));
  }).finally(() => { dockerPending = undefined; });
}, 3000);
function tick() {
  if (pending || !child.pid) return;
  pending = sample(child.pid).catch(error => {
    failedSamples++;
    if (failedSamples === 1) console.error(JSON.stringify({ event: "test-sample-failed", code: error.code }));
  }).finally(() => { pending = undefined; });
}
tick();
const interval = setInterval(tick, 1000);
let status;
try {
  status = await completed;
} finally {
  clearInterval(interval);
  clearInterval(dockerInterval);
  process.off("SIGTERM", terminate);
  process.off("SIGINT", interrupt);
}
const [code, signal] = status;
const elapsedMs = Math.round(performance.now() - started);
await Promise.all([pending, dockerPending]);
const summary = {
  ...identity, code, signal, elapsedMs, samples, failedSamples,
  peakTreeKiB: samples ? peakTreeKiB : null, peakProcesses: samples ? peakProcesses : null,
  dockerSamples, dockerFailures, peakContainers: dockerSamples ? peakContainers : null,
  observedProcesses: observed.size, truncated: observed.size > 4096,
};
console.error(JSON.stringify({ event: "test-observation-end", ...summary }));
await writeFile(join(directory, "resources.json"), JSON.stringify({
  ...summary, containerPeaksBytes: [...containers.values()].slice(0, 4096), processes: [...observed.values()].slice(0, 4096),
}), { flag: "wx", mode: 0o600 });
process.exitCode = code ?? (signal === "SIGINT" ? 130 : signal === "SIGTERM" ? 143 : 1);
