import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { isAbsolute, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

import YAML from "yaml";

import { browserFixtureProfile } from "../web/e2e/browser-fixture-profiles.ts";
import { selectBrowserSeed } from "../web/e2e/browser-selection.ts";
import { databaseRetention, databaseSites, databaseWrapperCalls, fixtureWriterImports, fixtureWrites, fixtureWriteLinks } from "./test-database-sites.mjs";
import { compareTestCases, compareVitestList } from "./compare-test-cases.mjs";
import { isolationFiles, laneSuites, webRemainderFiles, webShardFiles } from "./run-stage-ab-tests.mjs";
import { COVERAGE_GROUPS, matrixRows, testIdPattern, testIdsInSource } from "./validate-requirement-coverage.mjs";
import { externalIntegrationFiles } from "./validate-external-collection.mjs";
import { isolationPreflightFiles } from "./isolation-ci-evidence.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const prefixes = Object.values(COVERAGE_GROUPS).flatMap(group => group.prefixes ?? []);
const read = file => readFileSync(resolve(root, file), "utf8");
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 16_777_216 });

function vitestFiles(pkg, options = []) {
  const output = execFileSync(process.execPath, [
    "node_modules/vitest/vitest.mjs", "list", "--filesOnly", "--json", ...options,
  ], { cwd: resolve(root, pkg), encoding: "utf8", maxBuffer: 16_777_216 });
  return JSON.parse(output).map(({ file, projectName }) => ({
    path: relative(root, file).replaceAll("\\", "/"), project: projectName,
  }));
}

const requirements = new Map();
for (const [group, config] of Object.entries(COVERAGE_GROUPS)) {
  // UI compliance has its own evidence table and validator.
  if (group === "ui-compliance") continue;
  for (const [id, row] of matrixRows(read(config.matrixPath), config.prefixes)) {
    for (const test of new Set(row.primaryTest.match(testIdPattern(config.prefixes)))) {
      const references = requirements.get(test) ?? [];

      references.push({ group, id, status: row.status });
      requirements.set(test, references);
    }
  }
}

// Static leads for review. A call site can execute many times or never.
function locations(source, pattern) {
  return source.split("\n").flatMap((line, i) => pattern.test(line) ? [i + 1] : []);
}

function fixtureSites(source) {
  return {
    allocation: locations(source, /\b(?:start\w*PostgresTestDb\w*|createDatabase)\s*\(/),
    migration: locations(source, /\b(?:migrate\w*|start\w*PostgresTestDbUpTo)\s*\(/),
    pool: locations(source, /\b(?:new (?:Pool|Client)|createTestPool|createPostgresPool|pool\.connect)\s*\(/),
    transaction: locations(source, /\.transaction\s*\(|["'`]BEGIN\b/i),
    serverDdl: locations(source, /\b(?:CREATE|ALTER|DROP)\s+(?:DATABASE|ROLE|TABLESPACE|EXTENSION|SYSTEM)\b/i),
    process: locations(source, /\b(?:spawn|fork|startRealWeb|startRealSupervisor|startProductionFaultSuite|startLinuxLifecycleFixture)\s*\(/),
    restart: locations(source, /\b(?:restart\w*|kill|crash\w*)\s*\(/),
    rawRun: locations(source, /insert\s+into\s+(?:"?public"?\.)?"?runs"?\b/i),
    typedRun: locations(source, /\.insert\(\s*(?:schema\.)?runs\b/),
    parentInsert: locations(source, /insert\s+into\s+"?(?:users|projects|runners|execution_assignments|tasks)\b/i),
    timer: locations(source, /\b(?:setTimeout|setInterval|delay|sleep|waitForTimeout)\s*\(/),
    deadline: locations(source, /\b(?:AbortSignal\.timeout|(?:vi|test)\.setTimeout)\(|\b(?:hookTimeout|testTimeout|timeoutMs|timeout)\s*:/),
    fixedWait: locations(source, /\b(?:waitForTimeout|sleep|delay)\(\s*\d|setTimeout\(\s*(?:resolve|res|r)\s*,\s*\d/),
    race: locations(source, /\bPromise\.(?:race|any)\(/),
    waitPredicate: locations(source, /\b(?:poll|waitFor\w*|await\w*(?:Receipt|Ready|Exit))\(/),
    cancelledWait: locations(source, /\b(?:clearTimeout|clearInterval|removeEventListener|off|abort)\(/),
    environment: locations(source, /\b(?:delete process\.env|process\.env(?:\.\w+|\[[^\]]+\])\s*=(?!=)|vi\.stubEnv\(|Object\.assign\(process\.env)/),
    reset: locations(source, /\b(?:reset\w*ForTests|vi\.(?:unstubAllEnvs|restoreAllMocks|resetModules|useRealTimers))\(/),
    sharedState: locations(source, /\b(?:globalThis\.\w+\s*=(?!=)|beforeAll\(|test\.describe\.serial\(|vi\.useFakeTimers\()/),
    pageBoundary: locations(source, /\b(?:nextCursor|hasNextPage|pageSize)\b|\.limit\(\s*1\s*\)|\bLIMIT\s+1\b/i),
    ordering: locations(source, /\border\s+by\b|\.orderBy\(/i),
    ignoredRejection: locations(source, /\.catch\(\s*\(\s*\)\s*=>\s*(?:\{\s*\}|undefined|null)\s*\)/),
    skip: locations(source, /\b(?:it|test|describe)\.(?:skip|only|todo|skipIf|runIf|fixme)\b/),
  };
}

const tracked = git("ls-files", "-z").split("\0").filter(file => /\.(?:test|spec)\.m?[jt]sx?$|\.native\.mts$/.test(file));

// The native Supervisor runs node:test against explicit file lists. Every
// tracked test must occur once, and every declared file must still exist.
const nativePlatforms = new Map([
  ["test:isolation:darwin", "darwin"],
  ["test:isolation:darwin:codex", "darwin"],
  ["test:isolation:linux:peer", "linux"],
  ["test:isolation:preview", "posix"],
  ["test:isolation:upgrade", "all"],
]);
const supervisorNative = new Map();
const supervisorScripts = JSON.parse(read("supervisor/package.json")).scripts;
assert.deepEqual(Object.keys(supervisorScripts).filter(script => script.startsWith("test:isolation:")).sort(),
  [...nativePlatforms.keys()].sort(), "Review native Supervisor script platforms");
for (const [script, platform] of nativePlatforms) {
  const args = supervisorScripts[script]?.match(/(?:^| && )node --import tsx --test (?:--test-concurrency=\d+ )?(.+)$/u);
  assert(args, "Review native Node test invocation: " + script);
  for (const file of args[1].split(/\s+/)) {
    const path = "supervisor/" + file;
    assert(!supervisorNative.has(path), "Duplicate native Supervisor owner: " + path);
    supervisorNative.set(path, { script, platform });
  }
}
assert.deepEqual([...supervisorNative.keys()].sort(),
  tracked.filter(path => path.startsWith("supervisor/test/isolation/")).sort(),
  "Native Supervisor script files differ from tracked tests");

// --filesOnly discovers the separate Darwin config even on a non-Darwin
// inventory host. It neither starts the native fixture nor qualifies a host.
const darwinConfig = "test-support/darwin-isolation/vitest.config.mts";
const webDarwin = JSON.parse(read("web/package.json")).scripts["test:isolation:darwin"];
assert(webDarwin?.endsWith("vitest run --config " + darwinConfig), "Review native Web test invocation");
const collected = [
  ...["web", "supervisor", "mcp"].flatMap(pkg => vitestFiles(pkg)),
  ...vitestFiles("web", ["--config", darwinConfig]),
];
const linuxOnly = isolationFiles("linux").filter(file => !isolationFiles("darwin").includes(file));
const webFiles = tracked.filter(file => file.startsWith("web/") && file.endsWith(".integration.test.ts")).map(file => file.slice(4));
const sources = JSON.parse(read("package.json")).scripts;
const partitions = {
  external: externalIntegrationFiles(), ab: laneSuites.web, isolation: isolationFiles("linux"), preflight: isolationPreflightFiles,
  remainder: webRemainderFiles(webFiles),
};

function owners(path, project) {
  if (supervisorNative.has(path)) return ["supervisor:" + supervisorNative.get(path).script];
  if (project === "darwin-isolation") return ["web:test:isolation:darwin"];
  if (path.startsWith("web/") && project === "integration") {
    const primary = Object.keys(partitions).filter(key => partitions[key].includes(path.slice(4)));
    assert.equal(primary.length, 1, "Ambiguous Web ownership: " + path);
    return primary;
  }
  if (path.startsWith("supervisor/") && laneSuites.supervisor.includes(path.slice(11)))
    return ["supervisor:integration", "supervisor:ab"];
  if (path.startsWith("scripts/") || path.startsWith("runtime/"))
    return Object.keys(sources).filter(key => sources[key].split(/\s+/).includes(path));
  if (path.startsWith("stand-connector/")) return ["stand-connector:integration"];
  if (project === "browser") return ["playwright"];
  return [path.split("/")[0] + ":" + project];
}

// These are provisioned profiles. Never set a gate, contact a provider or
// launch a load profile as a side effect of inventory discovery.
const profiles = new Map([
  ["agents/workspace-integrity", ["WI-08 pinned local Git checkout", "cd9e37f071f7d29e6fbc03d36e1e83c8a0ffdb5f"]],
  ["attention/stream-load", ["Cross-process attention SSE load", "viewerCount"]],
  ["execution-host/assigned-host-mcp", ["Assigned hosts B/C and packaged MCP", "E2E-HST-01"]],
  ["execution-host/event-plane-load", ["Ingest and catch-up load", "MAISTER_EVENT_PLANE_LOAD"]],
  ["execution-host/host-span-load", ["Host span load", "MAISTER_HOST_SPAN_LOAD"]],
  ["execution-host/recording-mp4", ["Bounded AVC playback and seeking", "MAISTER_R3_MP4_RECORDING"]],
  ["execution-host/chunked-recording", ["Finalized WebM, S3 for shared storage", "MAISTER_R3_LARGE_RECORDING", "MAISTER_R3_S3_QUALIFICATION_URL"]],
  ["execution-host/shared-media", ["Shared S3 migration and failover", "MAISTER_R3_S3_QUALIFICATION_URL"]],
  ["local-packages/catalog-sources", ["External catalog, Git and registry access", "skills.sh"]],
  ["media-review/pdf-page", ["Linux PDF isolation", "MAISTER_QUALIFY_PDF_REVIEW"]],
  ["packages/flow-waits-reference", ["Remote CI reference package checkout", "MAISTER_FLOW_WAIT_REFERENCE_REPO"]],
  ["packages/native-stand-package", ["Pinned stand package", "STAND_PACKAGE_CANDIDATE", "STAND_PACKAGE_REVISION"]],
  ["product-workspace/live-preview", ["Provisioned live preview", "MAISTER_R3_LIVE_TEST_NETWORK", "MAISTER_R3_LIVE_TEST_IMAGE", "MAISTER_R3_LIVE_DEPLOYED"]],
  ["scratch-runs/context-provider", ["Authenticated Claude and Codex adapters", "MAISTER_CONTEXT_PROVIDER_FIXTURE"]],
  ["spaces/spaces-compatibility", ["Two exact platform SHAs, dependency trees and peeled package tags", "MAISTER_SPACE_PLATFORM_BASELINE", "MAISTER_SPACE_PLATFORM_CANDIDATE", "MAISTER_SPACE_PACKAGE_REPO", "MAISTER_SPACE_QUALIFICATION_REPORT"]],
]);

function qualification(path, source) {
  const key = path.slice("web/lib/".length, -".qualification.test.ts".length).replace("/__tests__/", "/");
  assert(profiles.has(key), "Unclassified qualification profile: " + path);
  const [purpose, ...anchors] = profiles.get(key);
  for (const anchor of anchors) assert(source.includes(anchor), "Review changed qualification prerequisite in " + path);
  return {
    key, purpose, anchors,
    gate: key === "execution-host/assigned-host-mcp" ? "execution-image" : "specialized",
    command: "pnpm --filter maister-web test:qualification " + path.slice(4),
  };
}

// Spawned workers are separate process boundaries. Keep their call sites
// separate from the modules which only read a diagnostic or start a child.
const databaseChildren = new Map([
  ["web/test-support/__tests__/execution-ab-reaper.integration.test.ts", "web/test-support/fixtures/reaper-database-worker.mjs"],
  ["web/test-support/__tests__/execution-ab-process-cleanup.integration.test.ts", "web/test-support/fixtures/process-cleanup-stack.ts"],
  ["web/test-support/__tests__/pg-container.test.ts", "web/test-support/__tests__/fixtures/docker-probe-child.ts"],
  ["web/test-support/__tests__/pg-container.integration.test.ts", "web/test-support/__tests__/fixtures/docker-probe-child.ts"],
]);
const suiteFiles = new Set(tracked);
const databaseOwners = git("grep", "-lz", "-e", "pg-container", "-e", "PostgresTestDb", "-e", "new PostgreSqlContainer",
  "--", "web/*.ts", "web/*.tsx", "web/*.mts", "web/*.mjs", "scripts/*.mjs").split("\0")
  .filter(path => path && !suiteFiles.has(path) && path !== "web/test-support/pg-container.ts")
  .flatMap(path => {
    const source = read(path);
    const databaseCalls = databaseSites(path, source);
    const independentContainers = locations(source, /\bnew PostgreSqlContainer\s*\(/);
    // Some wrappers borrow their template from a suite. The clone belongs to
    // the wrapper without attributing another container or migration to it.
    const templateClones = locations(source, /\.createDatabase\s*\(/);
    if (!databaseCalls.length && !independentContainers.length && !templateClones.length) return [];
    const owner = { path, databaseSites: databaseCalls, independentContainers, templateClones, sites: fixtureSites(source) };
    return [{ ...owner, databaseRetention: databaseRetention(owner) }];
  });

const fixtureOwners = git("ls-files", "-z", "--", "web/test-support/", "web/e2e/_seed/", "web/**/__tests__/*")
  .split("\0").filter(path => /\.m?[jt]sx?$/.test(path) && !suiteFiles.has(path))
  .flatMap(path => {
    const writes = fixtureWrites(path, read(path), testIdPattern(prefixes));
    return writes.length ? [{ path, writes }] : [];
  });

const writers = new Map(fixtureOwners.map(({ path, writes }) =>
  [path, new Set(writes.flatMap(write => write.exports ?? []))]).filter(([, names]) => names.size));
const rows = tracked.map(path => {
  const source = read(path);
  const native = supervisorNative.get(path);
  const project = native ? native.script.slice("test:".length)
    : path.endsWith(".native.mts") ? "darwin-isolation"
    : path.endsWith(".spec.ts") ? "browser"
    : path.endsWith(".integration.test.ts") ? "integration"
    : path.endsWith(".qualification.test.ts") ? "qualification" : "unit";
  const platform = native ? native.platform
    : project === "darwin-isolation" || path === "scripts/qualify-supervisor-darwin-release.test.mjs" ? "darwin"
    : linuxOnly.includes(path.slice(4)) && path.startsWith("web/") ? "linux" : "all";
  const selected = owners(path, project);
  const ids = [...testIdsInSource(source, prefixes, path)].sort();
  assert.ok(selected.length, "No package script owns " + path);
  const row = {
    path, project, platform, owners: selected, ids, primaryFor: ids.flatMap(id => requirements.get(id) ?? []),
    qualification: project === "qualification" ? qualification(path, source) : undefined,
    writes: fixtureWrites(path, source, testIdPattern(prefixes)),
    fixtureImports: fixtureWriterImports(path, source, testIdPattern(prefixes), writers),
    sites: fixtureSites(source), databaseSites: databaseSites(path, source),
    databaseWrappers: databaseWrapperCalls(path, source), databaseChild: databaseChildren.get(path),
    setup: [...new Set(source.match(/\b(?:start\w*PostgresTestDb\w*|startProductionFaultSuite|startRealSupervisor|startRealWeb|buildProductionWeb)(?=\s*\()/g) ?? [])],
    directRunInsert: /insert\s+into\s+"?runs"?\b/i.test(source),
  };
  return { ...row, databaseRetention: databaseRetention(row) };
});
for (const [caller, child] of databaseChildren) {
  assert(suiteFiles.has(caller) && databaseOwners.some(entry => entry.path === child),
    "Missing database child or caller: " + caller);
}
for (const row of rows) {
  for (const { owner } of row.databaseWrappers)
    assert(databaseOwners.some(entry => entry.path === owner), "Missing database wrapper owner: " + owner);
}
assert.deepEqual(rows.flatMap(row => row.qualification ? [row.qualification.key] : []).sort(),
  [...profiles.keys()].sort(), "Stale or duplicated qualification owner");
function nodeOwner(path) {
  return /^(scripts|runtime|stand-connector)\//.test(path) || supervisorNative.has(path);
}
const expected = rows.filter(row => !nodeOwner(row.path) && row.project !== "browser" &&
  (row.project === "darwin-isolation" || row.platform === "all" || row.platform === process.platform));
const keys = list => list.map(row => row.project + ":" + row.path).sort();
assert.deepEqual(keys(collected), keys(expected), "Vitest project discovery differs from tracked test files");
const byPath = new Map(rows.map(row => [row.path, row]));
// Enumerate the pinned workflow's jobs, including repetitions that own a
// platform, installation or transport boundary. Fail closed on new conditions.
function jobVariants(matrix) {
  if (!matrix) return [{}];
  if (matrix.include) {
    assert.deepEqual(Object.keys(matrix), ["include"]);
    return matrix.include;
  }
  assert(!matrix.exclude, "Review excluded matrix entries");
  return Object.entries(matrix).reduce((rows, [axis, options]) =>
    rows.flatMap(row => options.map(value => ({ ...row, [axis]: value }))), [{}]);
}

function workflowInventory() {
  const { jobs: { "native-install": caller, ...ciJobs } } = YAML.parse(read(".github/workflows/ci.yml"));
  assert.deepEqual(caller, { uses: "./.github/workflows/supervisor-native-install.yml" });
  const { jobs: nativeJobs } = YAML.parse(read(caller.uses));
  const jobs = { ...ciJobs, ...nativeJobs };
  const labels = "contains(github.event.pull_request.labels.*.name, 'integration')";
  const modes = ["master", "pull-request", "integration-labelled"];
  const nativeModes = ["master", "release", "manual"];
  const nativeConditions = {
    "execution-supervisor-native-install": "github.event_name == 'pull_request' || (github.event_name == 'push' && github.ref == 'refs/heads/master')",
    "execution-supervisor-macos-native-install": "github.event_name != 'pull_request' && (github.event_name != 'release' || !startsWith(github.ref, 'refs/tags/supervisor-v'))",
  };
  assert.deepEqual(Object.keys(nativeJobs).sort(), Object.keys(nativeConditions).sort());
  const instances = [];

  for (const row of rows) {
    const gate = row.qualification?.gate;
    if (gate && gate !== "specialized") assert(Object.hasOwn(jobs, gate), "Missing qualification job: " + gate);
  }
  for (const [job, config] of Object.entries(jobs)) {
    if (Object.hasOwn(nativeJobs, job)) {
      assert.equal(config.if, nativeConditions[job], "Unclassified native install condition: " + job);
    } else {
      assert([undefined, labels, "${{ !cancelled() }}"].includes(config.if), "Unclassified job condition: " + job);
    }
    const matrix = config.strategy?.matrix;
    for (const variant of jobVariants(matrix)) {
      const selected = config.steps.filter(step =>
        !step.if?.startsWith("matrix.suite ==") || step.if === "matrix.suite == '" + variant.suite + "'");
      const commands = selected.map(step => step.run ?? "").join("\n");
      const literalPaths = [...new Set(commands.match(/[\w./[\]()-]+\.(?:integration\.test|spec)\.ts\b/g) ?? [])];
      const explicit = literalPaths.map(file => {
        const path = (file.startsWith("src/") ? "supervisor/" : "web/") + file;
        assert(byPath.has(path), "Unowned workflow test " + path);
        return { path, owners: byPath.get(path).owners };
      });
      const entry = {
        job, variant, runner: variant.runner ?? config["runs-on"],
        modes: job === "execution-supervisor-macos-native-install" ? nativeModes :
          config.if === labels ? ["integration-labelled"] : modes,
        explicit,
      };

      if (job === "execution-data-plane")
        entry.paths = webShardFiles(laneSuites.web, variant.shard, matrix.shard.length);
      if (job === "external-api-integration") entry.paths = partitions.external;
      const profilesInJob = rows.filter(row => row.qualification?.gate === job);
      for (const row of profilesInJob)
        assert(commands.includes(row.qualification.command), "Missing mandatory qualification command in " + job);
      if (profilesInJob.length) entry.qualification = profilesInJob.map(row => row.path);
      if (job === "integration") entry.paths = partitions.remainder;
      if (job === "execution-runtime-supervisor") entry.paths = laneSuites.supervisor;
      instances.push(entry);
    }
  }
  return {
    definitions: Object.keys(jobs).length,
    expected: Object.fromEntries([...new Set([...modes, ...nativeModes])].map(mode =>
      [mode, instances.filter(row => row.modes.includes(mode)).length])),
    instances,
  };
}

const { values } = parseArgs({ options: {
  report: { type: "string", multiple: true }, reference: { type: "string", multiple: true },
  "reference-root": { type: "string" }, "report-root": { type: "string" },
} });

// A retained report may name a detached worktree that no longer exists.
// Require an explicit root for that side. Never match by path suffix.
function vitestOwner(checkout, filename) {
  assert(isAbsolute(checkout) && isAbsolute(filename), "Vitest requires absolute checkout and file paths");
  const file = relative(checkout, filename).replaceAll("\\", "/");
  const row = byPath.get(file);
  assert(/^(web|supervisor|mcp)\//.test(file) && !nodeOwner(file) && row && row.project !== "browser",
    "Wrong Vitest owner: " + file);
  return row;
}

function reportCases(report, execution, checkout) {
  if (execution) {
    if (report.testResults || report.nodeTests) assert.equal(report.success, true, "Failed test execution");
    else assert.equal(report.errors.length, 0, "Playwright reported errors");
  }
  const cases = [];
  function record(file, project, title, status, durationMs, browserDetails) {
    const row = byPath.get(file);
    assert(row, "Report contains an untracked suite: " + file);
    const ids = [...new Set(title.join(" ").match(testIdPattern(prefixes)))].sort();
    cases.push({ file, project, title, status, durationMs, ids, ...browserDetails,
      primaryFor: ids.flatMap(id => requirements.get(id) ?? []) });
  }

  function browser(suites, ancestors, collectingFile) {
    for (const suite of suites) {
      const owner = collectingFile ?? suite.file;
      const parents = [...ancestors, suite.title];
      for (const spec of suite.specs) {
        for (const run of spec.tests) {
          const file = "web/e2e/" + owner;
          assert(byPath.get(file)?.project === "browser" || file === "web/e2e/auth.setup.ts", "Wrong browser owner: " + file);
          const title = [...parents, spec.title];
          const details = {
            declaration: "web/e2e/" + spec.file,
            attempts: run.results.map(result => result.status), expectedStatus: run.expectedStatus,
          };
          if (file === "web/e2e/auth.setup.ts") {
            cases.push({ file, project: run.projectName, title, status: run.status, setup: true, ...details });
          } else {
            record(file, run.projectName, title, run.status, run.results.reduce((sum, result) => sum + result.duration, 0), details);
          }
        }
      }
      browser(suite.suites ?? [], parents, owner);
    }
  }

  if (report.nodeTests) {
    assert.equal(report.nodeTests.length, report.counts.tests, "Partial Node test inventory");
    for (const item of report.nodeTests) {
      const row = byPath.get(item.file);
      assert(row && nodeOwner(item.file), "Wrong Node test owner: " + item.file);
      record(item.file, "node:" + row.project, item.title, item.status, item.durationMs);
    }
    assert.equal(cases.filter(item => item.status === "passed").length, report.counts.passed,
      "Node pass count differs from runner summary");
  } else if (report.testResults) {
    for (const suite of report.testResults) {
      const row = vitestOwner(checkout, suite.name);
      const file = row.path;
      for (const item of suite.assertionResults)
        record(file, row.project, [...item.ancestorTitles, item.title], item.status, item.duration);
    }
    assert.equal(cases.length, report.numTotalTests, "Partial Vitest case inventory");
  } else browser(report.suites, []);
  assert(cases.length, "No recorded cases");
  return cases;
}

const referenceRoot = values["reference-root"] ?? root;
const reportRoot = values["report-root"] ?? root;
const references = values.reference ?? [];
const paths = values.report ?? [];
if (references.length) assert.equal(references.length, paths.length, "Provide one reference per report");
const reports = paths.map(file => reportCases(JSON.parse(readFileSync(file, "utf8")), references.length > 0, reportRoot));
// Use the setup and project names actually selected by Playwright. A whole
// live configuration can contain mutually exclusive native specialists.
// Describe the per-owner provisioning for a focused selection here.
const browserProfiles = reports.flatMap((cases, index) => {
  const selected = cases.filter(item => item.declaration);
  if (!selected.length) return [];
  const setup = selected.filter(item => item.setup).map(item => item.project + "/auth.setup.ts");
  const owners = new Map();

  for (const item of selected) {
    if (item.setup) continue;
    const owner = item.project + "/" + item.file.slice("web/e2e/".length);
    const entry = owners.get(owner) ?? {
      owner, count: 0,
      reads: owner === "chromium/host-browser-authorization.spec.ts" ? [] : browserFixtureProfile(owner).reads,
      // Stage D starts its own TLS endpoint outside the browser wrapper.
      focusedSeed: owner === "chromium/host-browser-authorization.spec.ts"
        ? "stage-d" : selectBrowserSeed([...setup, owner]),
    };
    entry.count++;
    owners.set(owner, entry);
  }
  return [{ index, setup, owners: [...owners.values()] }];
});
const comparisons = references.map((file, i) => {
  const reference = JSON.parse(readFileSync(file, "utf8"));
  if (!Array.isArray(reference)) return compareTestCases(reportCases(reference, false, referenceRoot), reports[i]);
  const discovery = reference.map(item => {
    const row = vitestOwner(referenceRoot, item.file);
    assert(row.project === item.projectName, "Wrong Vitest project: " + row.path);
    return { file: row.path, project: row.project, name: item.name };
  });
  return compareVitestList(discovery, reports[i]);
});
// Keep source discovery separate from the optional report selection. Indices
// preserve repeated parameters and allow callers to inspect every outcome.
const primaryWitnesses = new Map([...requirements.keys()].map(id => [id, { files: [], cases: [] }]));
for (const row of rows) {
  for (const id of row.ids) primaryWitnesses.get(id)?.files.push(row.path);
}
for (const [id, references] of requirements) {
  if (references.some(ref => ref.status === "Implemented" || COVERAGE_GROUPS[ref.group].requireAllTitles)) {
    assert(primaryWitnesses.get(id).files.length, "Missing primary test in tracked suites: " + id);
  }
}
for (const [reportIndex, cases] of reports.entries()) {
  for (const [caseIndex, item] of cases.entries()) {
    for (const id of item.ids ?? []) primaryWitnesses.get(id)?.cases.push([reportIndex, caseIndex]);
  }
}
const linkWrite = fixtureWriteLinks(rows, requirements);
function withFixtureLinks(row) {
  if (!row.writes.length) return row;
  const writes = row.writes.map(write => ({ ...write, evidence: linkWrite(row.path, write) }));
  return { ...row, writes };
}
console.log(JSON.stringify({
  revision: git("rev-parse", "HEAD").trim(), platform: process.platform, node: process.version,
  primaryByTestId: Object.fromEntries(requirements), primaryWitnesses: Object.fromEntries(primaryWitnesses),
  files: rows.length, vitestFiles: collected.length, groups: Object.keys(COVERAGE_GROUPS), workflow: workflowInventory(), databaseOwners,
  fixtureOwners: fixtureOwners.map(withFixtureLinks), rows: rows.map(withFixtureLinks), reports, browserProfiles, comparisons,
}));
