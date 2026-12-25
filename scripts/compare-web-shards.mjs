import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { laneSuites, remoteOperationalControls, webShardFiles } from "./run-stage-ab-tests.mjs";

const files = laneSuites.web;
const original = [1, 2, 3].map(shard => webShardFiles(files, shard, 3));

function median(values) {
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

function summarize(groups, costs) {
  const totals = groups.map(group => group.reduce((sum, file) => sum + costs.get(file), 0));
  const total = totals.reduce((a, b) => a + b, 0);
  const mean = total / totals.length;
  const variance = totals.reduce((sum, value) => sum + (value - mean) ** 2, 0) / totals.length;
  return { totals, total, worst: Math.max(...totals), standardDeviation: Math.sqrt(variance) };
}

// Offline estimate only. Never feed projected membership back into the runner.
export function compareWebShards(receipts, revision) {
  assert(/^[a-f0-9]{40}$/.test(revision) && receipts.length, "Expected a revision and complete Web attempts");
  const { node, timingProfile } = receipts[0];
  assert(/^\d+\.\d+\.\d+$/.test(node) && timingProfile?.concurrency === 1,
    "Additive module timings require a single worker");
  const { profile, platform, arch } = timingProfile;
  assert(["warm", "cold"].includes(profile) && ["darwin", "linux"].includes(platform) &&
    ["arm64", "x64"].includes(arch), "Invalid measurement profile");
  const attempts = new Map();
  const inventories = new Map();
  const observations = new Set();

  for (const receipt of receipts) {
    const { shard, run, attempt, observation, digest, moduleMs } = receipt;
    assert(receipt.schema === 1 && receipt.job === "execution-data-plane" && receipt.revision === revision &&
      receipt.node === node, "Wrong measurement source");
    assert.deepEqual(receipt.timingProfile, timingProfile, "Incomparable measurement profiles");
    assert(receipt.complete === true && receipt.truncated === false && receipt.phase === "complete" &&
      receipt.exitCode === 0 && receipt.cleanupErrors === 0, "Incomplete or failed measurement");
    assert(Number.isInteger(shard) && original[shard - 1] && /^\d+$/.test(run) && /^\d+$/.test(attempt) &&
      /^[a-f0-9-]{36}$/.test(observation) && !observations.has(observation), "Invalid or repeated observation");
    observations.add(observation);
    const group = original[shard - 1];
    assert(receipt.expectedSuites === group.length && Number.isSafeInteger(receipt.passed) &&
      receipt.passed >= group.length && /^[a-f0-9]{64}$/.test(digest), "Invalid shard inventory");
    const inventory = { digest, passed: receipt.passed };
    if (inventories.has(shard)) assert.deepEqual(inventories.get(shard), inventory, "Test inventory drift");
    inventories.set(shard, inventory);
    const key = run + "/" + attempt;
    const sample = attempts.get(key) ?? new Map();
    assert(!sample.has(group[0]), "Repeated shard in one attempt");
    assert(Array.isArray(moduleMs) && moduleMs.length === group.length, "Incomplete timing vector");
    group.forEach((file, i) => {
      assert(Number.isSafeInteger(moduleMs[i]) && moduleMs[i] > 0, "Invalid module duration");
      sample.set(file, moduleMs[i]);
    });
    attempts.set(key, sample);
  }

  const samples = [...attempts.values()];
  assert(samples.every(sample => sample.size === files.length), "Missing shard in an attempt");
  const costs = new Map(files.map(file => [file, median(samples.map(sample => sample.get(file)))]));
  const pinned = new Set(remoteOperationalControls);
  const assigned = new Map();
  const loads = original.map((group, index) => {
    const fixed = group.filter(file => pinned.has(file));
    assert.equal(fixed.length, 2, "Remote operational control ownership changed");
    for (const file of fixed) assigned.set(file, index);
    return fixed.reduce((sum, file) => sum + costs.get(file), 0);
  });
  const pending = files.filter(file => !pinned.has(file)).sort((a, b) =>
    costs.get(b) - costs.get(a) || (a < b ? -1 : a > b ? 1 : 0));
  for (const file of pending) {
    const index = loads.indexOf(Math.min(...loads));
    loads[index] += costs.get(file);
    assigned.set(file, index);
  }
  const proposed = original.map((_, i) => files.filter(file => assigned.get(file) === i));
  assert.deepEqual(proposed.flat().sort(), files.toSorted());
  const compare = sample => ({ current: summarize(original, sample), projected: summarize(proposed, sample) });

  return {
    revision, node, profile, platform, arch, concurrency: 1, unit: "module-ms",
    medianCosts: Object.fromEntries(costs), proposed, ...compare(costs),
    replay: [...attempts.keys()].sort().map(attempt => ({ attempt, ...compare(attempts.get(attempt)) })),
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const cwd = new URL("../", import.meta.url);
  execFileSync("git", ["diff", "--quiet", "HEAD", "--", "scripts/run-stage-ab-tests.mjs"], { cwd });
  const revision = execFileSync("git", ["rev-parse", "HEAD"], { cwd, encoding: "utf8" }).trim();
  const receipts = process.argv.slice(2).map(path => JSON.parse(readFileSync(path, "utf8")));

  console.log(JSON.stringify(compareWebShards(receipts, revision)));
}
