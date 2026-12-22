import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { glob, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { laneSuites, webRemainderFiles, webShardFiles } from "./run-stage-ab-tests.mjs";
import { externalIntegrationFiles } from "./validate-external-collection.mjs";

function counter(value) {
  if (value == null) return null;
  assert(Number.isSafeInteger(value) && value >= 0, "Invalid diagnostic counter");
  return value;
}

function selection(job, shard) {
  if (job === "execution-data-plane") return webShardFiles(laneSuites.web, shard, 3);
  assert.equal(shard, undefined);
  if (job === "external-api-integration") return externalIntegrationFiles();
  if (job === "integration") {
    // Compare the runner's filesystem discovery with tracked sources independently.
    const tracked = execFileSync("git", ["ls-files", "-z", "--", "*.integration.test.ts"], {
      cwd: new URL("../web/", import.meta.url), encoding: "utf8",
    });
    const files = webRemainderFiles(tracked.split("\0").filter(Boolean));
    assert(files.length > 0, "Empty tracked Web remainder");
    return files;
  }
  assert.equal(job, "execution-runtime-supervisor");
  return laneSuites.supervisor;
}

// Build the public diagnostic from scalars only. Never export a runner object,
// invocation record, error text, title, command, path or environment.
export function ciTestReceipt(context, sample, lane, build) {
  const { job, revision, run, attempt, node, shard } = context;
  const files = selection(job, shard);

  assert(sample, "Missing observation for this attempt");
  assert.equal(sample.schema, 4);
  for (const key of ["job", "revision", "run", "attempt", "node"])
    assert(sample[key] === context[key], "Observation mismatch: " + key);
  assert(/^[0-9a-f]{40}$/u.test(revision) && /^\d+$/u.test(run) && /^\d+$/u.test(attempt));
  assert(/^\d+\.\d+\.\d+$/u.test(node));
  assert.match(sample.observation, /^[a-f0-9-]{36}$/u);
  assert.equal(typeof sample.complete, "boolean");
  const exitCode = counter(sample.exitCode);
  const phase = lane?.phase ?? "incomplete";
  const cleanupErrors = counter(lane?.cleanupErrors);
  const passed = counter(lane?.passed);
  const digest = lane?.digest ?? null;

  if (lane) {
    assert(lane.observation === sample.observation, "Lane mismatch");
    assert.deepEqual(lane.files, files, "Lane selection mismatch");
    assert(["setup", "build", "reaper", "vitest", "collection", "cleanup", "complete"].includes(phase));
    if (digest !== null) assert(typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest));
  }
  if (sample.complete) {
    assert.notEqual(exitCode, null);
    if (exitCode === 0) {
      assert.equal(phase, "complete");
      assert.equal(cleanupErrors, 0);
      assert(passed >= files.length && digest !== null);
    }
  } else assert.equal(exitCode, null);

  let moduleMs = null;
  let timingProfile = null;
  if (job === "execution-data-plane" && sample.complete && exitCode === 0) {
    const { profile, platform, arch } = sample;
    const { concurrency } = lane;

    assert(["cold", "warm"].includes(profile) && ["darwin", "linux"].includes(platform) &&
      ["arm64", "x64"].includes(arch), "Invalid Web A/B timing profile");
    assert(Number.isSafeInteger(concurrency) && concurrency > 0, "Invalid Web A/B concurrency");
    timingProfile = { profile, platform, arch, concurrency };
    assert(Array.isArray(lane.moduleMs) && lane.moduleMs.length === files.length, "Missing Web A/B timings");
    moduleMs = Array.from(lane.moduleMs, value => {
      assert(Number.isSafeInteger(value) && value > 0, "Invalid Web A/B timing");
      return value;
    });
  }
  let buildDigest = null;
  if (job === "external-api-integration" && exitCode === 0) {
    assert(build && build.revision === revision, "External production build revision mismatch");
    assert(typeof build.buildId === "string" && build.buildId.length > 0 && build.buildId === build.actual,
      "External production build artifact mismatch");
    assert(sample.ledgers?.some(ledger => ledger.invocation === build.invocationId && ledger.roles.runner === 1),
      "External production build owner mismatch");
    buildDigest = createHash("sha256").update(build.buildId).digest("hex");
  }

  const metrics = {};
  for (const key of ["samples", "failedSamples", "missedTicks", "elapsedMs", "peakTreeKiB", "peakProcesses",
    "dockerSamples", "dockerFailures", "dockerStatsFailures", "dockerDeparturesOnFailure", "dockerRecheckFailures",
    "peakContainers", "peakEvidenceKiB", "storageFailures", "storageSamples",
    "peakTemporaryKiB", "temporaryFailures", "temporarySamples", "peakContainerBytes", "missedDockerTicks"])
    metrics[key] = counter(sample[key]);

  return {
    schema: 1, job, revision, run, attempt, node, shard, observation: sample.observation,
    expectedSuites: files.length, passed, digest, buildDigest, phase, cleanupErrors, exitCode, moduleMs, timingProfile,
    complete: sample.complete, truncated: sample.truncated === true, metrics,
  };
}

async function readOne(directory, pattern) {
  const paths = await Array.fromAsync(glob(pattern, { cwd: directory }));
  assert(paths.length <= 1, "Multiple observations for a single job attempt");
  return paths.length ? JSON.parse(await readFile(join(directory, paths[0]), "utf8")) : null;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const env = process.env;
  const root = join(env.RUNNER_TEMP, "maister-observation");
  const sample = await readOne(root, "test-resources-*/resources.json");
  const lane = await readOne(root, "test-resources-*/maister-ab-*/lane.json");
  let build;
  if (env.GITHUB_JOB === "external-api-integration" && sample?.exitCode === 0) {
    const directory = new URL("../web/.next/", import.meta.url);
    const handle = JSON.parse(await readFile(new URL(".maister-lane-build", directory), "utf8"));
    const actual = (await readFile(new URL("BUILD_ID", directory), "utf8")).trim();

    build = { ...handle, actual };
  }
  const receipt = ciTestReceipt({
    job: env.GITHUB_JOB, revision: env.GITHUB_SHA, run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT, node: process.versions.node,
    shard: process.argv[2] === undefined ? undefined : Number(process.argv[2]),
  }, sample, lane, build);

  await writeFile(join(env.RUNNER_TEMP, "maister-diagnostic.json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
}
