import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { glob, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { browserFailure } from "../web/e2e/browser-failure.ts";
import { defaultBrowserOwners } from "../web/e2e/browser-fixture-profiles.ts";
import { caseInventory } from "./vitest-case-inventory.mjs";
import { assertCurrentReport, laneSuites, webRemainderFiles, webShardFiles } from "./run-stage-ab-tests.mjs";
import { assertExternalCollection, externalIntegrationFiles } from "./validate-external-collection.mjs";

function counter(value) {
  if (value == null) return null;
  assert(Number.isSafeInteger(value) && value >= 0, "Invalid diagnostic counter");
  return value;
}

const authed = (...names) => names.map(name => "authed/" + name + ".spec.ts");
const browserGroups = new Map([
  ["node26-compatibility", {
    transport: [
      "execution-ab/execution-ab-agent-conversations.spec.ts",
      "execution-ab/execution-ab-agent-reflection.spec.ts",
      "execution-ab/execution-ab-content.spec.ts",
      "execution-ab/execution-ab-workspace-integrity.spec.ts",
    ],
  }],
  ["external-browser-acceptance", { main: authed("m16-external-operations", "r1-structured-ask", "run-schedules", "scratch-detail") }],
  ["browser-acceptance", { main: defaultBrowserOwners() }],
  ["librarian-acceptance", { main: ["librarian/librarian-acceptance.spec.ts"] }],
  ["company-brain-specialist-acceptance", { main: authed("company-brain", "specialist-assignments") }],
  ["remote-project-browser-acceptance", {
    ProjectUI: authed("project-registration", "project-onboarding", "product-workspace", "admin-execution-host",
      "task-launch-gating", "project-automations", "package-management", "mcps", "scratch-launch", "scratch-detail"),
    ReviewUI: [
      ...authed("execution-host-contract", "gate-chat", "review-diff-scopes", "m11b-takeover", "flow-waits",
        "workbench-git", "consensus-resolution", "platform-agents-launch", "platform-agents-remote-operational"),
      "authed-isolation-inspector/protected-run-inspector.spec.ts",
    ],
  }],
  ["studio-catalog-acceptance", {
    catalog: authed("studio-local-edit", "platform-agents-operational", "librarian-panel"),
    delivery: ["studio-delivery/studio-catalog-delivery.spec.ts", "studio-delivery/flow-node-question.spec.ts"],
  }],
  ["structured-ask-artifact-acceptance", {
    ask: authed("r1-structured-ask"),
    artifact: [...authed("product-artifact-review"), "product-firefox/product-artifact-review.spec.ts"],
  }],
]);

const unitJobs = new Set(["node26-web-unit", "lint-typecheck-unit"]);

function trackedWebFiles(pattern) {
  return execFileSync("git", ["ls-files", "-z", "--", pattern], {
    cwd: new URL("../web/", import.meta.url), encoding: "utf8",
  }).split("\0").filter(Boolean);
}

function webUnitLane(sample, report) {
  assertCurrentReport(report, sample.startedAt);
  const inventory = caseInventory(report, fileURLToPath(new URL("../web/", import.meta.url)), "unit");
  return {
    observation: sample.observation, phase: "complete", files: Object.keys(inventory),
    digest: createHash("sha256").update(JSON.stringify(inventory)).digest("hex"),
    passed: report.numPassedTests,
  };
}

function browserAttempt(job, group) {
  return browserGroups.has(job) && !(job === "node26-compatibility" && group === "runtime");
}

function selection(job, shard, group) {
  if (unitJobs.has(job)) {
    assert.equal(group, "webUnit");
    assert.equal(shard, undefined);
    return trackedWebFiles("*.test.ts").filter(file => !/\.(integration|qualification)\.test\.ts$/.test(file)).sort();
  }
  if (job === "node26-compatibility" && group === "runtime") {
    assert.equal(shard, undefined);
    return [
      "lib/execution-host/__tests__/registrar.integration.test.ts",
      "lib/execution-host/events/__tests__/consumer-batching.integration.test.ts",
      "lib/scheduler/__tests__/clock-boot.integration.test.ts",
      "test-support/__tests__/real-supervisor.integration.test.ts",
    ];
  }
  const groups = browserGroups.get(job);
  if (groups) {
    assert.equal(shard, undefined);
    const key = group ?? "main";
    assert(typeof key === "string" && Object.hasOwn(groups, key), "Unexpected browser group");
    return [...groups[key], "setup/auth.setup.ts"].sort();
  }
  assert.equal(group, undefined);
  if (job === "execution-data-plane") return webShardFiles(laneSuites.web, shard, 3);
  assert.equal(shard, undefined);
  if (job === "external-api-integration") return externalIntegrationFiles();
  if (job === "integration") {
    // Compare the runner's filesystem discovery with tracked sources independently.
    const files = webRemainderFiles(trackedWebFiles("*.integration.test.ts"));
    assert(files.length > 0, "Empty tracked Web remainder");
    return files;
  }
  assert.equal(job, "execution-runtime-supervisor");
  return laneSuites.supervisor;
}

// This owner has no repeatEach. Rebuild the private reporter's digest from
// Playwright's independent JSON, using the collecting file even for shared tests.
function browserPasses(lane, report) {
  assert(Array.isArray(report.errors) && report.errors.length === 0, "Browser report contains errors");
  const entries = new Set();
  const owners = new Set();
  function visit(suites, file) {
    for (const suite of suites) {
      const path = file ?? suite.file;
      for (const spec of suite.specs ?? []) {
        for (const run of spec.tests) {
          const owner = run.projectName + "/" + path;
          assert(run.expectedStatus === "passed" && run.status === "expected" && run.results.length === 1 &&
            run.results[0].retry === 0 && run.results[0].status === "passed", "Expected one first-attempt browser pass");
          assert(typeof spec.id === "string" && spec.id.length > 0);
          const entry = JSON.stringify([owner, spec.id, 0]);
          assert(!entries.has(entry), "Repeated browser result");
          entries.add(entry);
          owners.add(owner);
        }
      }
      visit(suite.suites ?? [], path);
    }
  }
  visit(report.suites);
  assert.deepEqual([...owners].sort(), lane.files, "Unexpected browser owner");
  assert.equal(entries.size, lane.selected, "Browser count mismatch");
  assert.equal(createHash("sha256").update(JSON.stringify([...entries].sort())).digest("hex"),
    lane.digest, "Browser digest mismatch");
  return entries.size;
}

// Build the public diagnostic from scalars only. Never export a runner object,
// invocation record, error text, title, command, path or environment.
export function ciTestReceipt(context, sample, recordedLane, build, report) {
  const { job, revision, run, attempt, node, shard } = context;
  const { group } = context;
  const files = selection(job, shard, group);

  assert(sample, "Missing observation for this attempt");
  assert.equal(sample.schema, 4);
  for (const key of ["job", "revision", "run", "attempt", "node", "group"])
    assert(sample[key] === context[key], "Observation mismatch: " + key);
  assert(/^[0-9a-f]{40}$/u.test(revision) && /^\d+$/u.test(run) && /^\d+$/u.test(attempt));
  assert(/^\d+\.\d+\.\d+$/u.test(node));
  assert.match(sample.observation, /^[a-f0-9-]{36}$/u);
  assert.equal(typeof sample.complete, "boolean");
  const exitCode = counter(sample.exitCode);
  const unit = unitJobs.has(job);
  const lane = unit && exitCode === 0 ? webUnitLane(sample, report) : recordedLane;
  const phase = lane?.phase ?? "incomplete";
  const cleanupErrors = counter(lane?.cleanupErrors);
  const browser = browserAttempt(job, group);
  const passed = browser ? (exitCode === 0 ? browserPasses(lane, report) : null) : counter(lane?.passed);
  const digest = lane?.digest ?? null;

  if (lane) {
    assert(lane.observation === sample.observation, "Lane mismatch");
    if (!(browser && exitCode !== 0 && lane.files === null))
      assert.deepEqual(lane.files, files, "Lane selection mismatch");
    const phases = browser ? ["setup", "build", "playwright", "collection", "cleanup", "complete"]
      : ["setup", "build", "reaper", "vitest", "collection", "cleanup", "complete"];
    assert(phases.includes(phase));
    if (digest !== null) assert(typeof digest === "string" && /^[a-f0-9]{64}$/u.test(digest));
  }
  if (sample.complete) {
    assert.notEqual(exitCode, null);
    if (exitCode === 0) {
      assert.equal(phase, "complete");
      // Unit fixtures run cleanup as Vitest hooks. They have no outer ledger sweep.
      assert.equal(cleanupErrors, unit ? null : 0);
      assert(passed >= files.length && digest !== null);
    }
  } else assert.equal(exitCode, null);

  let phaseMs = null;
  if (browser && lane) {
    phaseMs = {};
    for (const key of ["setup", "collection", "build", "playwright", "cleanup"]) {
      const duration = counter(lane.phaseMs?.[key]);
      if (exitCode === 0) assert.notEqual(duration, null, "Missing browser timing: " + key);
      if (duration !== null) phaseMs[key] = duration;
    }
  }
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
  if ((browser || job === "external-api-integration") && exitCode === 0) {
    if (browser) assert.equal(lane.invocation, build?.invocationId, "Browser build owner mismatch");
    assert(build && build.revision === revision, "External production build revision mismatch");
    assert(typeof build.buildId === "string" && build.buildId.length > 0 && build.buildId === build.actual,
      "External production build artifact mismatch");
    assert(sample.ledgers?.some(ledger => ledger.invocation === build.invocationId && ledger.roles.runner === 1),
      "External production build owner mismatch");
    buildDigest = createHash("sha256").update(build.buildId).digest("hex");
  }

  let firstBrowserFailure;
  if (browser && exitCode !== 0 && lane?.browserFailure) {
    assert.match(lane.invocation, /^[a-f0-9-]{36}$/u, "Missing browser failure owner");
    assert(lane.browserFailure.invocation === lane.invocation, "Browser failure owner mismatch");
    firstBrowserFailure = browserFailure.parse(lane.browserFailure);
  }

  const metrics = {};
  for (const key of ["samples", "failedSamples", "missedTicks", "elapsedMs", "peakTreeKiB", "peakProcesses",
    "dockerSamples", "dockerFailures", "dockerStatsFailures", "dockerDeparturesOnFailure", "dockerRecheckFailures",
    "peakContainers", "peakEvidenceKiB", "storageFailures", "storageSamples",
    "peakTemporaryKiB", "temporaryFailures", "temporarySamples", "peakContainerBytes", "missedDockerTicks"])
    metrics[key] = counter(sample[key]);

  return {
    schema: 1, job, group, revision, run, attempt, node, shard, observation: sample.observation,
    expectedSuites: files.length, passed, digest, buildDigest, phase, phaseMs, cleanupErrors, exitCode, moduleMs, timingProfile,
    ...(firstBrowserFailure && { firstBrowserFailure }),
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
  const group = env.MAISTER_TEST_GROUP;
  if (group !== undefined) selection(env.GITHUB_JOB, undefined, group);
  const suffix = group === undefined ? "" : "-" + group;
  const root = join(env.RUNNER_TEMP, "maister-observation" + suffix);
  const sample = await readOne(root, "test-resources-*/resources.json");
  const browser = browserAttempt(env.GITHUB_JOB, group);
  const lane = await readOne(root, browser ? "test-resources-*/maister-e2e/processes/*/browser.json"
    : "test-resources-*/maister-ab-*/lane.json");
  if (browser && lane && sample?.exitCode !== 0)
    lane.browserFailure = await readOne(root, "test-resources-*/maister-e2e/processes/*/browser-failure.json");
  const unit = unitJobs.has(env.GITHUB_JOB);
  const reportFile = unit ? join(root, "vitest.json") : join(env.RUNNER_TEMP, "external-browser" + suffix + ".json");
  const report = (unit || browser) && sample?.exitCode === 0
    ? JSON.parse(await readFile(reportFile, "utf8")) : undefined;
  if (report && ["external-browser-acceptance", "browser-acceptance"].includes(env.GITHUB_JOB))
    assertExternalCollection("browser", report);
  let build;
  if ((browser || env.GITHUB_JOB === "external-api-integration") && sample?.exitCode === 0) {
    const directory = new URL("../web/.next/", import.meta.url);
    const handle = JSON.parse(await readFile(new URL(".maister-lane-build", directory), "utf8"));
    const actual = (await readFile(new URL("BUILD_ID", directory), "utf8")).trim();

    build = { ...handle, actual };
  }
  const receipt = ciTestReceipt({
    job: env.GITHUB_JOB, group, revision: env.GITHUB_SHA, run: env.GITHUB_RUN_ID,
    attempt: env.GITHUB_RUN_ATTEMPT, node: process.versions.node,
    shard: process.argv[2] === undefined ? undefined : Number(process.argv[2]),
  }, sample, lane, build, report);

  await writeFile(join(env.RUNNER_TEMP, "maister-diagnostic" + suffix + ".json"), JSON.stringify(receipt), { flag: "wx", mode: 0o600 });
}
