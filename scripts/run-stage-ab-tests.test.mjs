import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { globSync, readFileSync } from "node:fs";
import { test } from "node:test";
import YAML from "yaml";
import { fileURLToPath } from "node:url";

import { validateStandaloneReceipt, assertCurrentReport, laneFailure, isolationCaseTitles, laneConcurrency, lanePackages, laneSuites, vitestArgs, validateLaneReport, requiredIsolationCases, webShardFiles, webRemainderFiles, parseLaneInvocation } from "./run-stage-ab-tests.mjs";
import { compareWebShards } from "./compare-web-shards.mjs";
import { ciTestReceipt } from "./ci-test-receipt.mjs";
import { databaseRetention, databaseSites, databaseWrapperCalls, fixtureWriterImports, fixtureWrites, fixtureWriteLinks } from "./test-database-sites.mjs";
import { compareTestCases, compareVitestList } from "./compare-test-cases.mjs";
import { COVERAGE_GROUPS } from "./validate-requirement-coverage.mjs";
import { externalIntegrationFiles } from "./validate-external-collection.mjs";
import { buildMaxWorkers, testMaxWorkers } from "./validation-resources.mjs";

test("custom reporter receipts cannot pass empty, drifted, stale or retried standalone selections", () => {
  const file = "/web/app/[id]/sample.integration.test.ts";
  const digest = "a".repeat(64);
  const receipt = {
    invocationId: "current", projects: ["integration"], requested: [file], files: [file],
    selected: 1, filtered: 3, passed: 1, retries: 0, digest, executed: digest, fullLane: false,
  };
  const verify = row => validateStandaloneReceipt(row, "current", "integration", [file]);

  verify(receipt);
  for (const change of [
    { invocationId: "other" }, { selected: 0, passed: 0 }, { projects: ["qualification"] },
    { requested: [file, "missing"] }, { files: [], requested: [] }, { passed: 0 },
    { executed: "b".repeat(64) }, { files: [file, file], requested: [file, file] }, { retries: 1 },
  ]) assert.throws(() => verify({ ...receipt, ...change }), assert.AssertionError);
});

test("External browser diagnostics match the exact built invocation, selection and first results", () => {
  const context = { job: "external-browser-acceptance", revision: "a".repeat(40), run: "123", attempt: "1", node: process.versions.node };
  const observation = "11111111-2222-3333-4444-555555555555";
  const invocation = "aaaaaaaa-2222-3333-4444-555555555555";
  const sample = {
    ...context, observation, schema: 4, exitCode: 0, complete: true,
    ledgers: [{ invocation, roles: { runner: 1, build: 2 } }],
  };
  const files = ["authed/m16-external-operations.spec.ts","authed/r1-structured-ask.spec.ts","authed/run-schedules.spec.ts","authed/scratch-detail.spec.ts","setup/auth.setup.ts"];
  const lane = {
    observation, invocation, files, phase: "complete", cleanupErrors: 0, selected: 5,
    phaseMs: { setup: 1400, collection: 120, build: 8100, playwright: 3000, cleanup: 169 },
    digest: "a0b9c645b8547137b71e1daf7a17706f0bacd157f961bc71331a700ff015d1e2",
  };
  const build = { invocationId: invocation, revision: context.revision, buildId: "private", actual: "private" };
  const suites = files.map((owner, i) => ({
    file: owner.split("/")[1],
    specs: [{ id: "id-" + i, tests: [{
      projectName: owner.split("/")[0], status: "expected", expectedStatus: "passed",
      results: [{ status: "passed", retry: 0 }],
    }] }],
  }));
  const report = { errors: [], suites };
  const receipt = ciTestReceipt(context, sample, lane, build, report);

  assert.deepEqual(receipt.phaseMs, lane.phaseMs);
  for (const elapsed of [-1, null, "1", 1.2]) {
    const invalid = { ...lane, phaseMs: { ...lane.phaseMs, build: elapsed } };
    assert.throws(() => ciTestReceipt(context, sample, invalid, build, report), /timing|counter/);
  }

  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const job = workflow.jobs[context.job];
  const measured = job.steps.find(step => step.id === "measured_browser");
  const publish = job.steps.find(step => step.with?.name?.startsWith("test-diagnostics-"));

  assert.equal(job.if, undefined);
  assert.equal(measured.env.MAISTER_TEST_CI_RECEIPT, "1");
  assert.equal(measured.env.MAISTER_TEST_EVIDENCE_DIR, "${{ runner.temp }}/maister-observation");
  assert.equal(measured.env.PLAYWRIGHT_JSON_OUTPUT_FILE, "${{ runner.temp }}/external-browser.json");
  assert.match(measured.run, /observe-tests\.mjs cold pnpm --filter maister-web test:e2e --project=authed/u);
  assert(measured.run.trim().endsWith('node scripts/validate-external-collection.mjs browser "$PLAYWRIGHT_JSON_OUTPUT_FILE"'));
  assert(job.steps.some(step => step.run === "node scripts/ci-test-receipt.mjs" &&
    step.if === "always() && steps.measured_browser.outcome != 'skipped'"));
  assert.equal(publish.if, "always()");
  assert.match(publish.with.name, /github\.run_attempt/u);
  assert.equal(publish.with.path, "${{ runner.temp }}/maister-diagnostic.json");
  assert.throws(() => ciTestReceipt(context, sample, lane, build, { ...report, errors: ["private"] }),
    error => error.message === "Browser report contains errors");
  assert.equal(receipt.passed, 5);
  assert.equal(receipt.digest, lane.digest);
  assert.doesNotMatch(JSON.stringify(receipt), /private|auth.setup|m16-external/);
  for (const change of [{ files: files.slice(1) }, { invocation: observation }, { digest: "a".repeat(64) }, { selected: 4 }])
    assert.throws(() => ciTestReceipt(context, sample, { ...lane, ...change }, build, report));

  for (const change of [{ projectName: "other" }, { results: [] }, { results: [{ status: "passed", retry: 1 }] },
    { results: [{ status: "skipped", retry: 0 }] }]) {
    const altered = structuredClone(report);
    Object.assign(altered.suites[0].specs[0].tests[0], change);
    assert.throws(() => ciTestReceipt(context, sample, lane, build, altered));
  }
  for (const [job, group, expected] of [
    ["node26-compatibility", "transport", [
      "execution-ab/execution-ab-agent-conversations.spec.ts",
      "execution-ab/execution-ab-agent-reflection.spec.ts",
      "execution-ab/execution-ab-content.spec.ts",
      "execution-ab/execution-ab-workspace-integrity.spec.ts",
    ]],
    ["librarian-acceptance", undefined, ["librarian/librarian-acceptance.spec.ts"]],
    ["company-brain-specialist-acceptance", undefined, ["authed/company-brain.spec.ts", "authed/specialist-assignments.spec.ts"]],
    ["structured-ask-artifact-acceptance", "ask", ["authed/r1-structured-ask.spec.ts"]],
    ["structured-ask-artifact-acceptance", "artifact", ["authed/product-artifact-review.spec.ts", "product-firefox/product-artifact-review.spec.ts"]],
  ]) {
    const owners = [...expected, "setup/auth.setup.ts"].sort();
    const data = owners.map((owner, i) => {
      const spec = structuredClone(suites[i].specs[0]);
      spec.tests[0].projectName = owner.split("/")[0];
      return { file: owner.split("/")[1], specs: [spec] };
    });
    const digest = createHash("sha256").update(JSON.stringify(owners.map((owner, i) =>
      JSON.stringify([owner, "id-" + i, 0])).sort())).digest("hex");
    const record = { ...lane, files: owners, digest, selected: owners.length };
    const verify = key => ciTestReceipt({ ...context, job, group: key }, { ...sample, job, group },
      record, build, { errors: [], suites: data });
    assert.equal(verify(group).passed, owners.length);
    assert.throws(() => verify("wrong"));
  }
  const failed = ciTestReceipt(context, { ...sample, exitCode: 7 }, { ...lane, phase: "playwright", cleanupErrors: 1 });
  assert.equal(failed.phase, "playwright");
  assert.equal(failed.passed, null);
  assert.equal(failed.exitCode, 7);

  const request = { method: "POST", operation: "take-over", startMs: 412, durationMs: null, status: null, failure: null };
  const serverError = { atMs: 370, source: "api-run-abandon", level: 50, status: 500, sqlState: "40P01" };
  const server = { log: "read", omitted: 0, errors: [serverError] };
  const diagnostic = { steps: [], declaration: 211, durationMs: 30000, status: "timedOut", trace: "read", omitted: 0, requests: [request], server };
  const record = { ...diagnostic, invocation, url: "private", requests: [{ ...request, headers: "secret" }],
    server: { ...server, errors: [{ ...serverError, err: "private", query: "private" }] } };
  const failure = browserFailure => ciTestReceipt(context, { ...sample, exitCode: 1 },
    { ...lane, phase: "playwright", browserFailure });
  assert.deepEqual(failure(record).firstBrowserFailure, diagnostic);
  assert.throws(() => failure({ ...record, invocation: "other" }), /owner mismatch/);
  assert.throws(() => failure({ ...record, requests: Array(13).fill(request) }));
  assert.throws(() => failure({ ...record, requests: [{ ...request, failure: "secret" }] }));
  assert.throws(() => failure({ ...record, server: { ...server, errors: Array(7).fill(serverError) } }));
  assert.throws(() => failure({ ...record, server: { ...server, errors: [{ ...serverError, source: "secret" }] } }));
});

test("browser lanes retain only their own bounded diagnostics across sequential builds", () => {
  const { jobs } = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  for (const [name, groups] of Object.entries({
    "browser-acceptance": [""], "librarian-acceptance": [""], "company-brain-specialist-acceptance": [""],
    "studio-catalog-acceptance": ["catalog", "delivery"], "structured-ask-artifact-acceptance": ["ask", "artifact"],
    "remote-project-browser-acceptance": ["${{ matrix.suite }}"],
  })) {
    const job = jobs[name];
    const measured = job.steps.filter(step => step.run?.includes("bash scripts/observe-browser.sh pnpm --filter maister-web test:e2e"));
    assert.deepEqual([...new Set(measured.map(step => step.env?.MAISTER_TEST_GROUP ?? job.env?.MAISTER_TEST_GROUP ?? ""))], groups);
    const upload = job.steps.find(step => step.with?.name?.startsWith("test-diagnostics-"));
    assert.equal(upload.if, "always()");
    assert.deepEqual(upload.with.path.trim().split("\n"),
      groups.map(group => "${{ runner.temp }}/maister-diagnostic" + (group ? "-" + group : "") + ".json"));
  }
});

test("fixture writes keep case and shared setup separate without logging SQL or values", () => {
  const writes = fixtureWrites("case.ts", [
    'import { runs as history } from "@/lib/db/schema";',
    '// db.insert(runs); INSERT INTO tasks',
    'function shared() { return db.insert(history).values(secret); }',
    'beforeAll(() => tx.insert(schema.projectMembers as any).values(secret));',
    'it.each([1, 2])("IT-DB-01 secret %s", async () => {',
    '  await tx.execute(sql`INSERT INTO',
    '    "public"."runs" (id) VALUES (${secret}); INSERT INTO users (id) VALUES (${secret})`);',
    '  await db.insert(schema.nodeAttempts).values(secret);',
    '  await db.insert(schema.runs as unknown as Table).values(secret);',
    '});',
  ].join("\n"), /IT-DB-\d+/g);
  assert.deepEqual(writes.map(({ table, syntax, line, scope, ids }) => [table, syntax, line, scope, ids]), [
    ["runs", "drizzle", 3, "shared", []],
    ["project_members", "drizzle", 4, "beforeAll", []],
    ["runs", "sql", 6, "case", ["IT-DB-01"]],
    ["users", "sql", 7, "case", ["IT-DB-01"]],
    ["node_attempts", "drizzle", 8, "case", ["IT-DB-01"]],
    ["runs", "drizzle", 9, "case", ["IT-DB-01"]],
  ]);
  assert(!JSON.stringify(writes).includes("secret"));
});

test("fixture consumers resolve only exported writers through named imports and local aliases", () => {
  const owner = "web/test-support/run.ts";
  const pattern = /IT-DB-\d+/g;
  const writes = fixtureWrites(owner, [
    'function persist() { return db.insert(schema.runs).values(secret); }',
    'export function seed() { return persist(); }',
    'export const second = () => seed();',
    'function local() { return persist(); }',
  ].join("\n"), pattern);
  assert.deepEqual(writes[0].exports, ["second", "seed"]);
  const readers = fixtureWriterImports("web/lib/case.ts", [
    'import { seed as insert, unused } from "@/test-support/run";',
    'import { second } from "../test-support/run.ts";',
    'import { seed } from "@/unrelated";',
    'function prepare() { insert(); }',
    'beforeEach(prepare);',
    'it("IT-DB-01 private", () => second());',
    'it("IT-DB-02", (insert) => { insert(); seed(); });',
  ].join("\n"), pattern, new Map([[owner, new Set(writes[0].exports)]]));
  assert.deepEqual(readers, [
    { owner, helper: "seed", callers: [{ line: 5, scope: "beforeEach", ids: [] }] },
    { owner, helper: "second", callers: [{ line: 6, scope: "case", ids: ["IT-DB-01"] }] },
  ]);
  const runner = { path: "web/lib/case.ts", fixtureImports: readers, ids: ["IT-DB-02"] };
  const requirements = new Map([["IT-DB-01", [{ group: "storage", id: "DB-01" }]]]);
  const link = fixtureWriteLinks([runner], requirements);
  assert.deepEqual(link(owner, writes[0]), {
    consumers: ["web/lib/case.ts"],
    testIds: ["IT-DB-01"],
    primaryFor: [{ group: "storage", id: "DB-01" }],
    unnumbered: true,
  });
  assert.deepEqual(link("other.ts", writes[0]), {
    consumers: [], testIds: [], primaryFor: [], unnumbered: false,
  });
  assert.deepEqual(link(runner.path, { scope: "shared", ids: [], callers: [
    { scope: "case", ids: ["IT-DB-02"] }, { scope: "case", ids: ["IT-DB-02"] },
  ] }), {
    consumers: ["web/lib/case.ts"], testIds: ["IT-DB-02"], primaryFor: [], unnumbered: false,
  });
});

test("Darwin inventory links native test writes and database acquisition to their separate modules", () => {
  const suite = "web/test-support/darwin-isolation/operational.native.mts";
  const owner = "web/test-support/darwin-isolation/operational-agent.mts";
  const source = [
    'import { withNativeBoardHost as setup } from "./board-host.mts";',
    'import { installNativeOperationalAgent as install } from "./operational-agent.mts";',
    'import { installNativeOperationalAgent as unrelated } from "./operational-agent";',
    'it("IT-ISO-11", () => setup(() => install()));',
    'it("IT-ISO-12", () => unrelated());',
  ].join("\n");
  const helper = "installNativeOperationalAgent";
  assert.deepEqual(databaseWrapperCalls(suite, source), [
    { line: 4, helper: "withNativeBoardHost", owner: "web/test-support/darwin-isolation/board-host.mts" },
  ]);
  assert.deepEqual(fixtureWriterImports(suite, source, /IT-ISO-\d+/gu, new Map([[owner, new Set([helper])]])), [
    { owner, helper, callers: [{ line: 4, scope: "case", ids: ["IT-ISO-11"] }] },
  ]);
});

test("shared fixture writes resolve only bound local callers through recursion and shadowing", () => {
  const writes = fixtureWrites("case.ts", [
    'function write() { return db.insert(schema.runs).values(secret); }',
    'const prepare = () => write();',
    'function again() { return ready ? prepare() : again(); }',
    'it("IT-DB-02", () => again());',
    'it("IT-DB-03", () => { const write = () => {}; write(); });',
    'beforeEach(() => prepare());',
    'it.each([1])("IT-DB-04", () => Promise.all([write(), write()]));',
    'function unused() { return db.insert(schema.tasks).values(secret); }',
    'it.each(cases)(`IT-DB-05 ${secret} should survive`, prepare);',
    'afterEach(write);',
    'describe("IT-DB-07", () => {',
    '  beforeAll(write);',
    '  test.beforeEach(() => db.insert(schema.projects).values(secret));',
    '  it("IT-DB-08", () => prepare());',
    '});',
  ].join("\n"), /IT-DB-\d+/g);

  assert.deepEqual(writes[0].callers, [
    { line: 4, scope: "case", ids: ["IT-DB-02"] },
    { line: 6, scope: "beforeEach", ids: [] },
    { line: 7, scope: "case", ids: ["IT-DB-04"] },
    { line: 9, scope: "case", ids: ["IT-DB-05"] },
    { line: 10, scope: "afterEach", ids: [] },
    { line: 12, scope: "beforeAll", ids: ["IT-DB-07"] },
    { line: 14, scope: "case", ids: ["IT-DB-07", "IT-DB-08"] },
  ]);
  assert.deepEqual(writes[2], {
    table: "projects", syntax: "drizzle", line: 13, scope: "beforeEach", ids: ["IT-DB-07"],
  });
  assert.deepEqual(writes[1].callers, []);
  assert(!JSON.stringify(writes).includes("secret"));
});

test("local Playwright fixtures and returned writers trace only their bound consumers", () => {
  const writes = fixtureWrites("web/e2e/example.spec.ts", [
    'function persist() { return db.insert(schema.runs).values(secret); }',
    'const test = base.extend({ history: async ({}, use) => use(persist()) });',
    'test("IT-DB-01", async ({ history: value }) => check(value));',
    'test("IT-DB-02", async ({ page }) => check(page));',
    'function other(test) { test("IT-DB-03", async ({ history }) => check(history)); }',
    'function makeSpawn() {',
    '  const spawn = () => db.insert(schema.tasks).values(secret);',
    '  return { spawn };',
    '}',
    'it("IT-DB-04", () => submit(makeSpawn()));',
    'function unused() { const spawn = () => {}; return { spawn }; }',
    'it("IT-DB-05", () => submit(unused()));',
  ].join("\n"), /IT-DB-\d+/g);
  assert.deepEqual(writes[0].callers, [{ line: 3, scope: "case", ids: ["IT-DB-01"] }]);
  assert.deepEqual(writes[1].callers, [{ line: 10, scope: "case", ids: ["IT-DB-04"] }]);
});

test("fixture inventory distinguishes historical, template and dynamic ownership without copying database arguments", () => {
  const sites = databaseSites("suite.ts", [
    'import { startMainPostgresTestDbUpTo as old } from "../pg-container";',
    'await old({ databaseName: "private", poolMax: 2 }, "0360_workspace_integrity_limits");',
    'await startMainAndBrainPostgresTestDbTemplate({ ...options, storage: "volume" });',
    'await startBarePostgresTestDb(options);',
    '// await startBarePostgresTestDb({});',
  ].join("\n"));
  assert.deepEqual(sites.map(row => [row.line, row.lineage, row.template, row.storage, row.poolMax]), [
    [2, "historical", false, "tmpfs", 2], [3, "main+brain", true, "volume", "dynamic"],
    [4, "bare", false, "dynamic", "dynamic"],
  ]);
  assert.equal(sites[0].cutoff, "0360_workspace_integrity_limits");
  const row = { databaseSites: [], sites: { serverDdl: [], restart: [], pool: [], transaction: [], process: [] } };
  assert.equal(databaseRetention(row), undefined);
  assert.deepEqual(databaseRetention({ ...row, databaseSites: sites }), [
    "caller-managed-schema", "connection-policy", "existing-template", "migration-cutoff", "storage-policy",
  ]);
  assert.deepEqual(databaseRetention({ ...row, databaseChild: "worker", owners: ["isolation"],
    sites: { ...row.sites, process: [5] } }), ["child-owned", "physical-isolation", "process"]);
  assert.deepEqual(databaseRetention({ ...row, databaseSites: databaseSites("suite.ts", "startMainPostgresTestDb({})") }),
    ["no-qualified-clone-gain"]);
  assert(!JSON.stringify(sites).includes("private"));
});

test("database wrapper calls follow the imported binding without attributing shadowed calls or diagnostic readers", () => {
  const calls = databaseWrapperCalls("web/lib/brain/__tests__/owner.integration.test.ts", [
    'import { startBrainTestDb as start } from "./helpers";',
    'import { postgresDiagnostics } from "@/test-support/production-fault-fixture";',
    'await start("sensitive");',
    'function another(start) { return start(); }',
    'await postgresDiagnostics(database);',
    'import { startBrainTestDb } from "./unrelated";',
    'await startBrainTestDb();',
    'import { startIsolationDatabaseCase as clone } from "@/test-support/isolation-case";',
    'await clone(template);',
  ].join("\n"));
  assert.deepEqual(calls, [{
    line: 3, helper: "startBrainTestDb", owner: "web/lib/brain/__tests__/helpers.ts",
  }, {
    line: 9, helper: "startIsolationDatabaseCase", owner: "web/test-support/isolation-case.ts",
  }]);
});

test("historical fixture discovery respects lexical shadowing, table parameters and nullable cutoffs", () => {
  const calls = databaseSites("suite.ts", [
    'const tag = "0360_workspace_integrity_limits";',
    'function local() { const tag = "0361_flow_waits"; startMainPostgresTestDbUpTo({}, tag); }',
    'startMainPostgresTestDbUpTo({}, tag);',
    'it.each(["0360_workspace_integrity_limits", "0361_flow_waits"])("from %s", tag => startMainPostgresTestDbUpTo({}, tag));',
    'const legacy = enabled ? "0398_stage-c-addressed-drop" : null;',
    'if (legacy) startMainPostgresTestDbUpTo({}, legacy);',
    'function unknown(tag) { startMainPostgresTestDbUpTo({}, tag); }',
    'startMainPostgresTestDbUpTo({}, "0000_private_value");',
  ].join("\n"));
  assert.deepEqual(calls.map(row => row.cutoff), [
    "0361_flow_waits", "0360_workspace_integrity_limits", "parameterized",
    "conditional", "dynamic", "dynamic",
  ]);
  assert.deepEqual(calls[2].cutoffCandidates, ["0360_workspace_integrity_limits", "0361_flow_waits"]);
  assert.deepEqual(calls[3].cutoffCandidates, ["0398_stage-c-addressed-drop"]);
  assert(!JSON.stringify(calls).includes("private"));
});

test("receipt comparison retains duplicate parameters and rejects lost siblings, changed owners and diagnostic reruns", () => {
  const first = { file: "a", project: "integration", title: ["ancestor", "case 1"], status: "passed" };
  const second = { ...first, title: ["ancestor", "case 2"] };
  const expected = [first, first, second];

  assert.deepEqual(compareTestCases(expected, [second, first, first]), { declared: 3, collected: 3, passed: 3 });
  assert.throws(() => compareTestCases(expected, [first, second]), /count/);
  for (const change of [first, { project: "unit" }, { file: "b" }, { title: ["renamed", "case 2"] }])
    assert.throws(() => compareTestCases(expected, [first, first, { ...second, ...change }]), /Changed suite/);
  assert.throws(() => compareTestCases([first], [{ ...first, status: "skipped" }]), /did not pass/);
  const browser = { ...first, project: "chromium", status: "expected", expectedStatus: "passed", attempts: ["passed"] };
  assert.equal(compareTestCases([browser], [browser]).passed, 1);
  for (const attempts of [[], ["skipped"], ["failed", "passed"], ["failed"]])
    assert.throws(() => compareTestCases([browser], [{ ...browser, attempts }]), /did not pass/);
});

test("Vitest discovery includes generated titles and refuses ambiguous flattened names", () => {
  const row = { file: "web/a.test.ts", project: "unit", name: "suite > row 42" };
  const run = { file: row.file, project: row.project, title: ["suite", "row 42"], status: "passed" };

  assert.equal(compareVitestList([row, row], [run, run]).passed, 2);
  assert.throws(() => compareVitestList([row], [run, run]), /count/);
  assert.throws(() => compareVitestList([{ ...row, name: "suite > row %i" }], [run]), /Changed suite/);
  assert.throws(() => compareVitestList([row], [{ ...run, status: "skipped" }]), /did not pass/);
  assert.throws(() => compareVitestList([row, row], [run, { ...run, title: [row.name] }]), /Ambiguous/);
});

test("CI keeps both validation surfaces and executes registered requirement groups once", () => {
  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const validation = workflow.jobs["lint-typecheck-unit"].steps.flatMap(step => step.run?.split("\n") ?? []);
  const { scripts } = JSON.parse(readFileSync(new URL("../package.json", import.meta.url)));

  for (const [entry, shared] of [
    ["validate:docs:all", "validate:docs:structure"],
    ["validate:contracts", "validate:contracts:schemas"],
  ]) {
    assert.equal(validation.filter(command => command === "pnpm " + shared).length, 1);
    assert(!validation.includes("pnpm " + entry));
    const [first, ...coverage] = scripts[entry].split(" && ");

    assert.equal(first, "pnpm " + shared);
    assert(coverage.length);
    for (const call of coverage) {
      const group = /^node scripts\/validate-requirement-coverage\.mjs --group (\S+)$/.exec(scripts[call.slice(5)]);

      assert.ok(group && Object.hasOwn(COVERAGE_GROUPS, group[1]), "Lost validator " + call);
    }
  }
  assert.equal(validation.filter(command => command === "pnpm validate:requirements").length, 1);
  assert.equal(scripts["validate:requirements"], "node scripts/validate-requirement-coverage.mjs --all");
});

test("project registration, Scratch and review keep their integration and authenticated browser lanes", () => {
  assert.ok(laneSuites.web.includes("lib/execution-host/__tests__/remote-registration.integration.test.ts"));
  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const job = workflow.jobs["remote-project-browser-acceptance"];
  assert.deepEqual(job.strategy.matrix.suite, ["ProjectUI", "ReviewUI"]);
  for (const [suite, expected] of Object.entries({
    ProjectUI: ["project-registration","project-onboarding","product-workspace","admin-execution-host","task-launch-gating","project-automations","package-management","mcps","scratch-launch","scratch-detail"],
    ReviewUI: ["execution-host-contract","protected-run-inspector","gate-chat","review-diff-scopes","m11b-takeover","flow-waits","workbench-git","consensus-resolution","platform-agents-launch","platform-agents-remote-operational"]
  })) {
    const steps = job.steps.filter(step => step.if === `matrix.suite == '${suite}'`);
    assert.equal(steps.length, 1);
    assert.equal(job.env.MAISTER_TEST_GROUP, "${{ matrix.suite }}");
    const projects = suite === "ReviewUI" ? "--project=authed --project=authed-isolation-inspector" : "--project=authed";
    assert.equal(steps[0].run, "bash scripts/observe-browser.sh pnpm --filter maister-web test:e2e " + projects + " " + expected.map(name => `e2e/${name}.spec.ts`).join(" "));
  }
});

test("Darwin isolation executes both native suites against the candidate with a real database", () => {
  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const job = workflow.jobs["execution-darwin-isolation"];
  assert.equal(job?.["runs-on"], "macos-15-intel");
  assert.ok(!job.if && !job["continue-on-error"]);
  assert.match(job.env?.NODE_OPTIONS ?? "", /--dns-result-order=ipv4first/u);
  assert.match(job.env?.NODE_OPTIONS ?? "", /--no-network-family-autoselection/u);
  const required = job.steps.filter(step => !step.if && !step["continue-on-error"]);
  assert.ok(required.some(step => step.uses?.startsWith("actions/setup-node@") && /^24\./u.test(step.with["node-version"])));
  const commands = required.map(step => step.run);
  const setup = commands.indexOf("bash scripts/setup-isolation-ci-runtime.sh");
  assert.ok(setup > commands.indexOf("pnpm install --frozen-lockfile") && commands.includes("pnpm install --frozen-lockfile"));
  const pull = commands.indexOf("node scripts/pull-isolation-images.mjs");

  assert.ok(pull > setup);
  assert.equal(job["timeout-minutes"], 90);
  for (const [group, pkg] of [["supervisor", "@maister/supervisor"], ["web", "maister-web"]]) {
    assert.ok(commands.indexOf(`node scripts/observe-tests.mjs cold --qualification darwin-${group} pnpm --filter ${pkg} test:isolation:darwin`) > pull);
  }
});

test("qualification observations have unique groups and stay outside mandatory artifacts", () => {
  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const native = YAML.parse(readFileSync(new URL("../.github/workflows/supervisor-native-install.yml", import.meta.url), "utf8"));
  const jobs = { ...workflow.jobs, ...native.jobs };
  const owners = new Map([
    ["lint-typecheck-unit", [
      "dependencies", "onboarding", "web-lint", "web-check", "host-lint", "host-check", "host-unit", "host-integration",
      "mcp-check", "mcp-build", "mcp-stdio", "mcp-unit", "mcp-wire", "stand-check", "stand-integration",
    ]],
    ["execution-runtime-supervisor", ["dependencies", "runtime", "lane-contracts", "linux-peer"]],
    ["execution-isolation", ["preflight-1", "part-1"]],
    ["execution-darwin-isolation", ["darwin-supervisor", "darwin-web"]],
    ["execution-isolation-complete", ["combined"]],
    ["execution-image", ["image-build", "image-mcp", "image-binary", "image-http", "image-users", "image-addressed", "image-assigned"]],
    ["execution-stage-d-replicas", ["replica-host", "replica-web", "replica-build", "replicas"]],
    ["execution-supervisor-native-install", ["native-dependencies", "native-service", "native-platform", "native-onboarding", "darwin-isolation-package", "native-handoff", "native-linux-x64"]],
    ["execution-stage-d-artifacts", ["predecessor-install", "predecessor-build", "enrollment", "candidate-build", "evidence", "scratch", "proxy"]],
  ]);
  for (const [job, groups] of owners) {
    const { steps } = jobs[job];
    const commands = steps.flatMap(step => Array.from((step.run ?? "")
      .replaceAll("${{ matrix.part }}", "1").replaceAll("${{ matrix.target }}", "linux-x64")
      .matchAll(/node (?:\.\.\/)*scripts\/observe-tests\.mjs cold --qualification ([\w-]+) /gu), match => match[1]));
    assert.deepEqual(commands, groups, job);
    const uploads = steps.filter(step => step.with?.path === "${{ runner.temp }}/maister-qualification/*.json");
    assert.equal(uploads.length, 1, job);
    assert.equal(uploads[0].if, "always()");
    const suffix = job === "execution-isolation" ? "-${{ matrix.part }}" :
      job === "execution-supervisor-native-install" ? "-${{ matrix.target }}" :
      job === "execution-runtime-supervisor" ? "-${{ matrix.node }}" : "";
    assert.equal(uploads[0].with.name, "resources-" + job + suffix + "-attempt-${{ github.run_attempt }}");
  }
});

test("Stage D runs Scratch inputs separately against the installed candidate after the Web build", () => {
  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const { steps } = workflow.jobs["execution-stage-d-artifacts"];
  const predecessor = steps.findIndex(step => step.run?.includes('node scripts/observe-tests.mjs cold --qualification predecessor-build pnpm --dir "$predecessor" --filter maister-web build') &&
    step.env?.MAISTER_STAGE_D_BUILD === "1" && step.env?.MAISTER_BUILD_PROFILE === "cold");
  const build = steps.findIndex(step => step.run === "node scripts/observe-tests.mjs cold --qualification candidate-build pnpm --filter maister-web build" && step.env?.MAISTER_STAGE_D_BUILD === "1");
  const scratch = steps.findIndex(step => step.run?.includes("--scratch-inputs"));
  assert.ok(predecessor >= 0 && build > predecessor && scratch > build, "the installed Scratch smoke needs the production Web build");
  assert.equal(steps[scratch]["working-directory"], "web");
  assert.equal(steps[scratch]["continue-on-error"], undefined);
  assert.match(steps[scratch].run, /smoke-stage-d-web-replicas\.ts --release-dir \/opt\/maister-supervisor\/current --scratch-inputs\b/u);
  assert.match(steps[scratch].run, /\|\s*tee stage-d-production-proxy\/scratch-inputs\.log\b/u);
  assert.match(steps[scratch].run, /observed\.artifactBuild,\s*manifest\.buildId/u);
  assert.match(steps[scratch].run, /observed\.webBuildId,\s*webBuildId/u);
});

test("a host worker ceiling is opt-in and rejects ambiguous limits", () => {
  assert.equal(testMaxWorkers({}), undefined);
  assert.equal(testMaxWorkers({ MAISTER_TEST_MAX_WORKERS: "1" }), 1);
  assert.equal(testMaxWorkers({ MAISTER_TEST_MAX_WORKERS: "2" }), 2);
  assert.equal(buildMaxWorkers({}), undefined);
  assert.equal(buildMaxWorkers({ MAISTER_BUILD_MAX_WORKERS: "2" }), 2);
  assert.equal(testMaxWorkers({ MAISTER_BUILD_MAX_WORKERS: "2" }), undefined);
  assert.equal(buildMaxWorkers({ MAISTER_TEST_MAX_WORKERS: "2" }), undefined);
  for (const value of ["", "0", "-1", "1.5", "2workers", "Infinity", " 2 ", "9007199254740992"]) {
    assert.throws(() => testMaxWorkers({ MAISTER_TEST_MAX_WORKERS: value }), RangeError);
    assert.throws(() => buildMaxWorkers({ MAISTER_BUILD_MAX_WORKERS: value }), RangeError);
  }
});

test("the ordinary integration remainder and dedicated lanes cover every routine web suite exactly once", () => {
  const root = fileURLToPath(new URL("../web/", import.meta.url));
  const all = globSync("{lib,app,scripts,test-support,e2e}/**/*.integration.test.ts", { cwd: root });
  const dedicated = [...externalIntegrationFiles(), ...laneSuites.web, ...parseLaneInvocation(["isolation"], "linux").files,
    "test-support/__tests__/execution-ab-preflight.integration.test.ts"];
  const remainder = webRemainderFiles(all);

  assert.deepEqual([...remainder, ...dedicated].sort(), all.sort());
  assert.deepEqual(webRemainderFiles(["lib/new.integration.test.ts", ...dedicated]), ["lib/new.integration.test.ts"]);
  assert.throws(() => webRemainderFiles([all[0], all[0]]), /duplicate/u);
});

test("all split agent-question suites stay in mandatory External coverage", () => {
  const selected = externalIntegrationFiles();
  const questions = [
    "agent-question",
    "agent-question-assigned-checkpoint",
    "agent-question-assigned-response",
    "agent-question-writable-resume",
  ].map(name => `lib/services/__tests__/${name}.integration.test.ts`);

  assert.deepEqual(questions.filter(file => !selected.includes(file)), []);
  assert.deepEqual(webRemainderFiles(questions), []);
});

test("External owns literal route paths and rejects files outside the Web tree", () => {
  const selected = externalIntegrationFiles();
  assert(selected.includes("app/api/agents/[agentId]/event/__tests__/route.integration.test.ts"));
  assert.throws(() => externalIntegrationFiles({ "web/lib/../escaped.integration.test.ts": {} }), /Invalid External/);
  assert.throws(() => externalIntegrationFiles({ "web/app/../../other.integration.test.ts": {} }), /Invalid External/);
  const reviewed = JSON.parse(readFileSync(new URL("./external-integration-titles.json", import.meta.url)));
  assert.deepEqual(selected, Object.keys(reviewed).sort());
  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const owner = workflow.jobs["external-api-integration"];
  assert.equal(owner.if, undefined);
  for (const [job, cmd] of [
    ["external-api-integration", "pnpm --filter maister-web test:integration:external"],
    ["execution-data-plane", "pnpm --filter maister-web test:integration:ab --shard ${{ matrix.shard }}/3"],
    ["execution-runtime-supervisor", "pnpm --filter @maister/supervisor test:integration:ab"],
  ]) {
    const { steps } = workflow.jobs[job];
    const measured = steps.filter(step => step.run?.trim().endsWith("node scripts/observe-tests.mjs cold " + cmd));

    assert.equal(measured.length, 1);
    assert.equal(measured[0].env.MAISTER_TEST_CI_RECEIPT, "1");
    assert.equal(measured[0].env.MAISTER_TEST_EVIDENCE_DIR, "${{ runner.temp }}/maister-observation");
    const publish = steps.find(step => step.with?.name?.startsWith("test-diagnostics-"));

    assert.equal(publish.if, "always()");
    assert.match(publish.with.name, /github\.run_attempt/u);
    assert.equal(publish.with.path, "${{ runner.temp }}/maister-diagnostic.json");
    assert(steps.some(step => step.with?.path?.includes("maister-observation/test-resources-*/maister-ab-") &&
      step.with.path.includes("vitest.json")));
  }
});

test("a fresh owner rejects stale or partial receipts, interrupted prebuild and failed outer cleanup", () => {
  const report = {
    startTime: 100, numTotalTests: 1, numPassedTests: 1,
    testResults: [{ assertionResults: [{ status: "passed" }] }],
  };

  assertCurrentReport(report, 100);
  assert.throws(() => assertCurrentReport(report, 101), /stale/);
  assert.throws(() => assertCurrentReport({ ...report, testResults: [] }, 100), /partial/);
  assert.throws(() => assertCurrentReport({ ...report, numTotalTests: 2 }, 100), /partial/);
  const prebuild = new Error("interrupted cold prebuild");
  const release = new Error("failed release");

  assert.equal(laneFailure(undefined, [], undefined), undefined);
  assert.equal(laneFailure(undefined, [release], undefined), release);
  assert.match(laneFailure(undefined, [], "SIGTERM").message, /SIGTERM/);
  assert.deepEqual(laneFailure(prebuild, [release], "SIGTERM").errors, [prebuild, release]);
});

test("missing routine and mandatory paths fail independently", () => {
  const external = externalIntegrationFiles();
  const routine = webRemainderFiles(globSync("{lib,app,scripts,test-support,e2e}/**/*.integration.test.ts", {
    cwd: fileURLToPath(new URL("../web/", import.meta.url)),
  }));

  const context = { job: "integration", revision: "a".repeat(40), run: "123", attempt: "2", node: process.versions.node };
  const sample = { ...context, observation: "11111111-2222-3333-4444-555555555555", schema: 4, complete: true, exitCode: 0 };
  const lane = { observation: sample.observation, phase: "complete", files: routine, passed: routine.length,
    cleanupErrors: 0, digest: "d".repeat(64) };

  assert.equal(ciTestReceipt(context, sample, lane).expectedSuites, routine.length);
  for (const files of [routine.slice(1), [...routine, external[0]], [...routine, routine[0]]])
    assert.throws(() => ciTestReceipt(context, sample, { ...lane, files }), /Lane selection mismatch/);

  const workflow = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const job = workflow.jobs.integration;
  assert.match(job.if, /contains\(github.event.pull_request.labels\.\*\.name, 'integration'\)/u);
  const measured = job.steps.filter(step => step.run?.includes("test:integration:remainder"));

  assert.equal(measured.length, 1);
  assert.equal(measured[0].env.MAISTER_TEST_CI_RECEIPT, "1");
  // The remainder builds the full Web app for the scheduler clock fixture.
  assert.equal(measured[0].env.MAISTER_BUILD_PROFILE, "cold-no-maps");
  assert.equal(measured[0].env.TURBO_TASKS_AVAILABLE_PARALLELISM, "2");
  assert(measured[0].run.trim().endsWith("node scripts/observe-tests.mjs cold pnpm --filter maister-web test:integration:remainder"));
  assert(job.steps.some(step => step.run === "node scripts/ci-test-receipt.mjs" && step.if.includes("always()")));
  const uploads = job.steps.filter(step => step.uses?.startsWith("actions/upload-artifact@"));

  assert.equal(uploads.length, 1);
  assert.equal(uploads[0].if, "always()");
  assert.match(uploads[0].with.name, /github\.run_attempt/u);
  assert.equal(uploads[0].with.path, "${{ runner.temp }}/maister-diagnostic.json");

  for (const files of [routine, external]) {
    const incomplete = { testResults: files.slice(1).map(file => ({ name: "/web/" + file })) };

    assert.throws(() => validateLaneReport(incomplete, files), /suite count/);
  }
});

test("web shards are deterministic, disjoint, complete and retain manifest order", () => {
  const first = webShardFiles(laneSuites.web, 1, 2);
  const second = webShardFiles(laneSuites.web, 2, 2);

  assert.deepEqual(first, laneSuites.web.filter((_, index) => index % 2 === 0));
  assert.deepEqual(second, laneSuites.web.filter((_, index) => index % 2 === 1));
  assert.deepEqual([...first, ...second].sort(), [...laneSuites.web].sort());
});

test("hosted Web shards separate the two long prompt-owner suites", () => {
  const shards = [1, 2, 3].map(i => parseLaneInvocation(["web", "--shard", `${i}/3`]).files);

  assert.deepEqual(shards.flat().sort(), laneSuites.web.toSorted());
  const agent = "lib/agents/__tests__/prompt-owners.integration.test.ts";
  const flow = "lib/flows/graph/__tests__/prompt-owners.integration.test.ts";
  assert.ok(shards[0].includes(flow), "Flow prompt owners belong to shard 1/3");
  assert.ok(shards[1].includes(agent), "Agent prompt owners belong to shard 2/3");
});

test("CLI accepts only valid web shards and preserves unsharded slices", () => {
  assert.deepEqual(parseLaneInvocation(["web", "--shard", "2/2"]),
    { slice: "web", files: webShardFiles(laneSuites.web, 2, 2) });
  assert.deepEqual(parseLaneInvocation(["supervisor"]), { slice: "supervisor", files: laneSuites.supervisor });
  for (const args of [[], ["web", "--shard"], ["web", "--shard", "0/2"],
    ["web", "--shard", "3/2"], ["web", "--shard", "1/0"],
    ["web", "--shard", `1/${laneSuites.web.length + 1}`], ["web", "--shard", "1/2", "--shard", "2/2"],
    ["web", "--unknown"], ["isolation", "--shard", "1/2"],
    ["supervisor", "--shard", "1/2"]]) {
    assert.throws(() => parseLaneInvocation(args), /usage|shard/u, args.join(" "));
  }
});

test("isolation CI parts retain the complete disjoint whole-suite inventory", () => {
  const parts = [1, 2, 3, 4, 5, 6].map((part) => parseLaneInvocation(["isolation", "--part", `${part}/6`], "darwin"));

  assert.deepEqual(parts[0].files, [
    "test-support/__tests__/execution-ab-process-cleanup.integration.test.ts",
  ], "nested production cleanup controls need their own budget");
  assert.deepEqual(parts[1].files, [
    "test-support/__tests__/execution-ab-process-death.integration.test.ts",
  ], "the measured long-running process death suite needs its own budget");
  assert.ok(parts[2].files.includes(
    "test-support/__tests__/execution-ab-condition-wait.integration.test.ts",
  ), "Flow wait recovery shares the server-only build with durable workers");
  assert.deepEqual(parts[3].files, [
    "lib/scratch-runs/__tests__/dispatch-window.integration.test.ts",
  ], "scratch dispatch and its cold build need their own budget");
  assert.deepEqual(parts[4].files, [
    "test-support/__tests__/execution-ab-partitions.integration.test.ts",
  ], "partition controls need their own budget");
  assert.deepEqual(parts[5].files, [
    "test-support/__tests__/execution-ab-isolation.integration.test.ts",
    "test-support/__tests__/execution-ab-checkpoint-fencing.integration.test.ts",
  ], "AT-16 and P4 use a separate budget from the receipt and replay partitions");
  assert.deepEqual(parts.flatMap(({ files }) => files).sort(), [...laneSuites.isolation].sort());
  assert.deepEqual(parts.map(({ files }) => files.flatMap((file) => isolationCaseTitles(file, "darwin")).length), [15, 6, 16, 10, 5, 5]);
  assert.deepEqual(parseLaneInvocation(["isolation"], "darwin"), { slice: "isolation", files: laneSuites.isolation });
  for (const args of [["isolation", "--part", "0/6"], ["isolation", "--part", "7/6"],
    ["isolation", "--part", "1/5"], ["web", "--part", "1/6"], ["supervisor", "--part", "1/6"]])
    assert.throws(() => parseLaneInvocation(args), /part|usage/u);
});

// Each lane suite owns a stack of host processes (vitest worker, PostgreSQL
// container, real supervisor, one forked driver child), so the pool is derived
// from that budget rather than from vitest's default worker count.
test("lane concurrency is a bounded pool derived from host parallelism", () => {
  assert.equal(laneConcurrency(16), 4);
  assert.equal(laneConcurrency(12), 3);
  assert.equal(laneConcurrency(8), 2);
  assert.equal(laneConcurrency(4), 1);
  assert.equal(laneConcurrency(1), 1);
});

test("lane concurrency never degenerates below one worker", () => {
  for (const parallelism of [0, -3, Number.NaN, undefined]) assert.equal(laneConcurrency(parallelism), 1);
});

test("lane concurrency is capped so a large host cannot restore saturation", () => {
  for (const parallelism of [32, 64, 256, Number.POSITIVE_INFINITY]) assert.equal(laneConcurrency(parallelism), 4);
});

test("the runner passes the pool bound to vitest with the existing lane flags", () => {
  const args = vitestArgs({ files: ["a.integration.test.ts"], reportPath: "/tmp/r.json", concurrency: 3 });

  assert.deepEqual(args, [
    "node_modules/vitest/vitest.mjs", "run", "a.integration.test.ts", "--project=integration",
    "--reporter=json", "--outputFile=/tmp/r.json", "--reporter=default", "--maxWorkers=3",
  ]);
});

test("every lane still declares its owning suites and package", () => {
  assert.ok(laneSuites.web.length > 0 && laneSuites.supervisor.length > 0 && laneSuites.isolation.length > 0);
  for (const [slice, files] of Object.entries(laneSuites)) {
    assert.ok(Object.hasOwn(lanePackages, slice), `${slice} names its package`);
    for (const file of files) assert.match(file, /\.integration\.test\.ts$/u);
  }
  for (const file of [
    "lib/__tests__/permission-crash-boundary.integration.test.ts",
    "lib/__tests__/reconcile-sweep.integration.test.ts",
    "lib/db/__tests__/migration-0192-scratch-prompt-intent.integration.test.ts",
    "lib/flows/graph/__tests__/cli-driver-reconcile.integration.test.ts",
    "lib/scratch-runs/__tests__/incarnation-terminal.integration.test.ts",
    "lib/scratch-runs/__tests__/permission-terminal.integration.test.ts",
    "lib/scheduler/__tests__/system-sweep-admission.integration.test.ts",
  ]) assert.ok(laneSuites.web.includes(file), `R9 owning suite is mandatory: ${file}`);
  for (const name of ["wss-workload-control", "workspace-preparation", "operational-integrity", "operational-integrity-upgrade"])
    assert.ok(laneSuites.supervisor.includes(`src/__tests__/${name}.integration.test.ts`), name);
  for (const name of ["workspace-policy", "retry-policy", "gates-exec"])
    assert.ok(laneSuites.web.includes(`lib/flows/graph/__tests__/${name}.integration.test.ts`), name);
  for (const file of [
    "lib/agents/__tests__/remote-operational.integration.test.ts",
    "lib/agents/__tests__/remote-triager.integration.test.ts",
    "lib/agents/__tests__/remote-intake.integration.test.ts",
    "lib/specialist-assignments/__tests__/remote-company.integration.test.ts",
    "lib/execution-host/__tests__/operational-profiles.integration.test.ts",
    "lib/db/__tests__/remote-operational-upgrade.integration.test.ts",
  ]) {
    assert.ok(laneSuites.web.includes(file), `ADR-251 remote operational suite is mandatory: ${file}`);
  }
  for (const file of [
    "lib/db/__tests__/isolation-upgrade.integration.test.ts",
    "lib/acp-runners/__tests__/isolation-settings.integration.test.ts",
    "app/api/admin/execution-isolation/__tests__/settings.integration.test.ts",
    "app/api/__tests__/task-launch-admission.integration.test.ts",
    "lib/execution-host/__tests__/isolation-create-ack.integration.test.ts",
    "lib/execution-host/__tests__/isolation-create-race.integration.test.ts",
    "lib/execution-host/__tests__/isolation-follow-up.integration.test.ts",
    "lib/execution-host/__tests__/isolation-interruption-matrix.integration.test.ts",
    "lib/execution-host/__tests__/isolation-mcp-postgres.integration.test.ts",
    "lib/execution-host/transports/__tests__/isolation-delivery-matrix.integration.test.ts",
    "lib/execution-host/transports/__tests__/local-direct-isolation.integration.test.ts",
    "lib/execution-isolation/__tests__/activation-and-compaction.integration.test.ts",
    "lib/execution-isolation/__tests__/agent-authority.integration.test.ts",
    "lib/execution-isolation/__tests__/flow-authority.integration.test.ts",
    "lib/execution-isolation/__tests__/preflight.integration.test.ts",
    "lib/execution-isolation/__tests__/run-projection.integration.test.ts",
    "lib/execution-isolation/__tests__/retry-verification.integration.test.ts",
    "lib/execution-isolation/__tests__/settings.integration.test.ts",
  ]) assert.ok(laneSuites.web.includes(file), `Isolation owner is mandatory: ${file}`);
  for (const owner of [
    "isolation-upgrade", "isolation-upgrade-retained", "command-isolation-retirement",
    "phase2-http-and-recovery", "protected-create-admission", "protected-session-created",
    "session-isolation-authority", "session-process-isolation",
  ]) assert.ok(laneSuites.supervisor.includes(`src/__tests__/${owner}.integration.test.ts`));
  assert.equal(laneSuites.web.length, 102);
  assert.equal(laneSuites.supervisor.length, 29);
  assert.deepEqual(
    [1, 2, 3].map((i) => webShardFiles(laneSuites.web, i, 3).length),
    [34, 34, 34],
  );
  const restartControl = "lib/scratch-runs/__tests__/dispatch-window.integration.test.ts";
  assert.ok(laneSuites.isolation.includes(restartControl));
  assert.ok(!laneSuites.web.includes(restartControl), "production restarts own the serial host");
});

test("the web lane runs the batched-ingest controls and never the opt-in load harness", () => {
  for (const name of ["ingest-batch", "ingest-batch-walk", "ingest-batch-locks", "consumer-batching"])
    assert.ok(laneSuites.web.includes(`lib/execution-host/events/__tests__/${name}.integration.test.ts`), name);
  for (const files of Object.values(laneSuites))
    assert.ok(!files.some((file) => file.includes("event-plane-load")), "the R20 harness is opt-in");
});

// The isolation suite builds the production web and owns two process trees,
// so it never shares the host with a sibling worker.
test("the isolation slice runs serially on any host", () => {
  for (const parallelism of [1, 4, 16, 64]) assert.equal(laneConcurrency(parallelism, "isolation"), 1);
  assert.equal(laneConcurrency(16, "web"), 4);
});

// A surviving test in a suite is not evidence that all required fault windows ran.
test("the isolation report refuses a missing required case in a nonempty passing suite", () => {
  for (const [file, title] of [
    ["test-support/__tests__/execution-ab-isolation.integration.test.ts",
      "I1: the web identity is denied the host's private root while the harness and the host keep it"],
    ["test-support/__tests__/linux-isolation-driver.integration.test.ts",
      "LI-boundary: exact mounts deny private reads and escape paths while descendants retain authorized access"],
  ]) {
  const report = {
    testResults: [{ name: `/repo/web/${file}`, assertionResults: [
      { title, status: "passed" },
    ] }],
    numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    numRuntimeErrorTestSuites: 0, success: true,
  };

  assert.throws(() => validateLaneReport(report, [file]), /required case/);
  }
});

test("the complete isolation manifest passes and rejects duplicate or skipped required cases", () => {
  const files = Object.keys(requiredIsolationCases);
  const report = {
    testResults: files.map((file) => ({ name: `/repo/web/${file}`, assertionResults:
      isolationCaseTitles(file, "linux").map((title) => ({ title, status: "passed" })) })),
    numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    numRuntimeErrorTestSuites: 0, success: true,
  };

  validateLaneReport(report, files, "linux");
  const duplicated = structuredClone(report);
  duplicated.testResults[0].assertionResults.push(duplicated.testResults[0].assertionResults[0]);
  assert.throws(() => validateLaneReport(duplicated, files, "linux"), /required case/);
  const skipped = structuredClone(report);
  skipped.testResults[0].assertionResults[0].status = "pending";
  assert.throws(() => validateLaneReport(skipped, files, "linux"), /case failed or was skipped/);
});

test("the native boot reporter accepts exactly the ten declared production worker controls", () => {
  const file = "test-support/__tests__/durable-workers-boot.integration.test.ts";
  const source = readFileSync(new URL(`../web/${file}`, import.meta.url), "utf8");
  const titles = [
    ...Array.from(source.matchAll(/ownerKind: "([^"]+)"/gu), ([, kind]) =>
      `applies the ${kind} owner after the production web restarts`),
    ...Array.from(source.matchAll(/\bit\("([^"]+)"/gu), ([, title]) => title),
  ];
  const report = {
    testResults: [{ name: `/repo/web/${file}`, assertionResults:
      titles.map((title) => ({ title, status: "passed" })) }],
    numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
    numRuntimeErrorTestSuites: 0, success: true,
  };

  assert.equal(titles.length, 10);
  validateLaneReport(report, [file]);
  for (const missing of titles) {
    const incomplete = structuredClone(report);

    incomplete.testResults[0].assertionResults = incomplete.testResults[0].assertionResults.filter(({ title }) => title !== missing);
    assert.throws(() => validateLaneReport(incomplete, [file]), /required case/u, missing);
  }
});

test("the report rejects a duplicated selection and a name that only shares a suffix", () => {
  const file = laneSuites.web[0];
  const result = (name) => ({ name, assertionResults: [{ title: "control", status: "passed" }] });
  const report = { testResults: [result(`/repo/web/${file}`), result(`/repo/web/${file}`)], numFailedTests: 0,
    numPendingTests: 0, numTodoTests: 0, numRuntimeErrorTestSuites: 0, success: true };

  assert.throws(() => validateLaneReport(report, [file, file]), /duplicate/u);
  assert.throws(() => validateLaneReport({ ...report, testResults: [] }, [file]), /suite count/u);
  assert.throws(() => validateLaneReport(report, [file, laneSuites.web[1]]), /missing or duplicated/u);
  report.testResults = [result(`/repo/web/prefix${file}`)];
  assert.throws(() => validateLaneReport(report, [file]), /A\/B unexpected or ambiguous owning suite/u);
});

const linuxOwner = "test-support/__tests__/linux-isolation-driver.integration.test.ts";
const linuxTitles = [
  "LI-boundary: exact mounts deny private reads and escape paths while descendants retain authorized access",
  "LI-refusal: unavailable capabilities and invalid policies refuse launch and probes release on every failure",
  "LI-term: verified graceful forwarding preserves production drain and exact application code or signal",
  "LI-kill: namespace and outer death terminate detached resistant descendants without touching siblings",
  "LI-parent: startup ready and active-probe parent death close the namespace before exit-sweep containment",
];

test("platform selection requires the complete Linux and Darwin inventories", () => {
  const linux = parseLaneInvocation(["isolation"], "linux");
  const darwin = parseLaneInvocation(["isolation"], "darwin");

  assert.deepEqual(linux.files, [...laneSuites.isolation, linuxOwner]);
  assert.equal(linux.files.flatMap((file) => isolationCaseTitles(file, "linux")).length, 61);
  assert.deepEqual(isolationCaseTitles(linuxOwner, "linux"), linuxTitles);
  assert.deepEqual(darwin.files, laneSuites.isolation);
  assert.equal(darwin.files.flatMap((file) => isolationCaseTitles(file, "darwin")).length, 57);
});

test("the native retiring-helper case is required on macOS only", () => {
  const file = "test-support/__tests__/execution-ab-process-cleanup.integration.test.ts";
  const title = "O-signal: rereads a retiring native helper without signalling an unverified member";
  const result = { name: `/repo/web/${file}`, assertionResults:
    requiredIsolationCases[file].map((caseTitle) => ({ title: caseTitle, status: "passed" })) };
  const report = {
    testResults: [result], numFailedTests: 0, numPendingTests: 0, success: true,
  };

  validateLaneReport(report, [file], "linux");
  assert.throws(() => validateLaneReport(report, [file], "darwin"), /required case missing.*retiring native helper/u);
  result.assertionResults.push({ title, status: "passed" });
  validateLaneReport(report, [file], "darwin");
  assert.throws(() => validateLaneReport(report, [file], "linux"), /unexpected isolation case/u);
});

test("Linux isolation refuses parts and unknown platforms refuse selection", () => {
  for (const part of ["1/6", "2/6", "3/6", "4/6", "5/6", "6/6"])
    assert.throws(() => parseLaneInvocation(["isolation", "--part", part], "linux"), /part/u);
  for (const platform of ["freebsd", "win32", "unknown"])
    assert.throws(() => parseLaneInvocation(["isolation"], platform), /platform/u);
});

test("every completed Linux control is mandatory in a passing reporter", () => {
  for (const missing of linuxTitles) {
    const report = {
      testResults: [{ name: `/repo/web/${linuxOwner}`, assertionResults:
        linuxTitles.filter((title) => title !== missing).map((title) => ({ title, status: "passed" })) }],
      numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
      numRuntimeErrorTestSuites: 0, success: true,
    };

    assert.throws(() => validateLaneReport(report, [linuxOwner]), /required case/u, missing);
  }
});

test("isolation reporters reject an unexpected passing case as inventory drift", () => {
  for (const file of [linuxOwner, ...laneSuites.isolation]) {
    const titles = file === linuxOwner ? linuxTitles : isolationCaseTitles(file);
    const report = {
      testResults: [{ name: `/repo/web/${file}`, assertionResults:
        [...titles, "unexpected passing case"].map((title) => ({ title, status: "passed" })) }],
      numFailedTests: 0, numPendingTests: 0, numTodoTests: 0,
      numRuntimeErrorTestSuites: 0, success: true,
    };

    assert.throws(() => validateLaneReport(report, [file]), /case/u, file);
  }
});

test("both Web unit lanes require a fresh Docker-free report for every tracked unit owner", () => {
  const { jobs } = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"));
  const name = fileURLToPath(new URL("../web/lib/a.test.ts", import.meta.url));
  const row = { ancestorTitles: ["private"], title: "private", status: "passed" };
  const report = {
    success: true, startTime: 123, numTotalTests: 1, numPassedTests: 1,
    testResults: [{ name, assertionResults: [row] }],
  };
  for (const job of ["lint-typecheck-unit", "node26-web-unit"]) {
    const { steps } = jobs[job];
    const units = steps.find(step => step.id === "measured_web_units");
    assert.equal(units.env.MAISTER_TEST_GROUP, "webUnit");
    assert.match(units.run, /observe-tests.mjs cold pnpm --filter maister-web test:unit --reporter=json --reporter=default/);
    assert.equal(steps.find(step => step.run === "node scripts/ci-test-receipt.mjs").env.MAISTER_TEST_GROUP, "webUnit");
    assert.equal(steps.find(step => step.with?.name?.startsWith("test-diagnostics-")).with.path,
      "${{ runner.temp }}/maister-diagnostic-webUnit.json");
    const context = { job, revision: "a".repeat(40), run: "123", attempt: "2", node: process.versions.node, group: "webUnit" };
    const sample = {
      ...context, schema: 4, observation: "11111111-2222-3333-4444-555555555555", startedAt: 122, complete: true, exitCode: 0,
    };
    const verify = data => ciTestReceipt(context, sample, null, undefined, data);
    assert.throws(() => verify(report), /Lane selection mismatch/);
    assert.throws(() => verify({ ...report, startTime: 121 }), /stale/);
    assert.throws(() => verify({ ...report, numTotalTests: 2 }), /partial/);
    assert.throws(() => verify({ ...report, testResults: [{ name: name.replace("a.test.ts", "a.integration.test.ts"), assertionResults: [row] }] }), /Unexpected Vitest/);
    const interrupted = ciTestReceipt(context, { ...sample, exitCode: 143 }, null);
    assert(interrupted.expectedSuites > 0);
    assert.equal(interrupted.passed, null);
    assert.equal(interrupted.cleanupErrors, null);
  }
});

test("CI diagnostics bind the whole attempt, reject partial success and discard private fields", () => {
  const context = { job: "execution-runtime-supervisor", revision: "a".repeat(40), run: "123", attempt: "2", node: process.versions.node };
  const observation = "11111111-2222-3333-4444-555555555555";
  const sample = {
    ...context, observation, schema: 4, phase: "Bearer private-value", exitCode: 0,
    complete: true, samples: 2, dockerFailures: 2, dockerStatsFailures: 1, dockerDeparturesOnFailure: 1, dockerRecheckFailures: 0, elapsedMs: 2234, peakTreeKiB: 500, processes: ["private"],
  };
  const lane = { observation, cleanupErrors: 0, phase: "complete", files: laneSuites.supervisor, passed: 70, digest: "b".repeat(64) };
  const receipt = ciTestReceipt(context, sample, lane);

  const job = "node26-compatibility";
  const runtime = { ...context, job, group: "runtime" };
  const observedRuntime = { ...sample, job, group: "runtime" };
  const files = [
    "lib/execution-host/__tests__/registrar.integration.test.ts",
    "lib/execution-host/events/__tests__/consumer-batching.integration.test.ts",
    "lib/scheduler/__tests__/clock-boot.integration.test.ts",
    "test-support/__tests__/real-supervisor.integration.test.ts",
  ];
  assert.equal(ciTestReceipt(runtime, observedRuntime, { ...lane, files }).expectedSuites, 4);
  assert.throws(() => ciTestReceipt(runtime, observedRuntime, { ...lane, files: files.slice(1) }), /selection mismatch/);
  assert.throws(() => ciTestReceipt(runtime, { ...observedRuntime, group: "transport" }, lane), /mismatch/);
  const { steps } = YAML.parse(readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8")).jobs[job];
  const native = steps.find(step => step.id === "runtime_compatibility");
  assert.equal(native.env.MAISTER_TEST_GROUP, "runtime");
  assert.match(native.run, /observe-tests.mjs cold pnpm test:runtime:compatibility/);
  assert.equal(steps.find(step => step.run?.includes("test:e2e:execution-ab")).env.MAISTER_TEST_GROUP, "transport");
  assert.deepEqual(steps.find(step => step.with?.name === "node-26-web-compatibility").with.path.trim().split("\n"),
    ["${{ runner.temp }}/maister-observation-runtime/test-resources-*/maister-ab-web-*/vitest.json", "web/test-results"]);
  assert.equal(receipt.passed, 70);
  assert.equal(receipt.metrics.dockerDeparturesOnFailure, 1);
  assert.throws(() => ciTestReceipt(context, { ...sample, dockerRecheckFailures: -1 }, lane), /counter/);
  assert.doesNotMatch(JSON.stringify(receipt), /Bearer|private/u);
  for (const change of [{ revision: "b".repeat(40) }, { run: "321" }, { attempt: "3" }, { job: "another" }, { node: "11.0.0" }])
    assert.throws(() => ciTestReceipt(context, { ...sample, ...change }, lane), /mismatch/u);
  for (const change of [{ passed: 0 }, { files: laneSuites.supervisor.slice(1) }, { digest: "private" }, { cleanupErrors: 1 }, { phase: "vitest" }, { observation: "other" }])
    assert.throws(() => ciTestReceipt(context, sample, { ...lane, ...change }));
  assert.throws(() => ciTestReceipt(context, sample, null));
  assert.throws(() => ciTestReceipt(context, { ...sample, peakTreeKiB: "private" }, lane));
  const partial = ciTestReceipt(context, { ...sample, complete: false, exitCode: undefined }, null);

  assert.equal(partial.phase, "incomplete");
  assert.equal(partial.cleanupErrors, null);
  assert.equal(partial.passed, null);
  const failed = ciTestReceipt(context, { ...sample, exitCode: 143 }, { ...lane, phase: "vitest", cleanupErrors: 1, passed: null, digest: null });

  assert.equal(failed.phase, "vitest");
  assert.equal(failed.cleanupErrors, 1);
  assert.equal(failed.exitCode, 143);

  const web = { ...context, job: "execution-data-plane", shard: 1 };
  const partition = { ...lane, files: webShardFiles(laneSuites.web, 2, 3) };

  assert.throws(() => ciTestReceipt(web, { ...sample, job: web.job }, partition), /selection mismatch/u);
  const selected = webShardFiles(laneSuites.web, 1, 3);
  const moduleMs = selected.map((_, index) => 100 + index);
  const observed = { ...sample, job: web.job, profile: "cold", platform: "linux", arch: "x64" };
  const timed = { ...lane, files: selected, moduleMs, concurrency: 1 };
  const { timingProfile } = ciTestReceipt(web, observed, timed);

  assert.deepEqual(timingProfile, { profile: "cold", platform: "linux", arch: "x64", concurrency: 1 });
  assert.throws(() => ciTestReceipt(web, { ...observed, arch: "private" }, timed));

  assert.deepEqual(ciTestReceipt(web, observed, timed).moduleMs, moduleMs);
  for (const invalid of [null, [], moduleMs.slice(1), [...moduleMs, 1],
    moduleMs.with(0, -2), moduleMs.with(0, "private"), moduleMs.with(0, null)])
    assert.throws(() => ciTestReceipt(web, observed, { ...timed, moduleMs: invalid }));
  assert.equal(ciTestReceipt(web, { ...observed, exitCode: 1 },
    { ...timed, phase: "cleanup", cleanupErrors: 1 }).moduleMs, null);

  const external = { ...context, job: "external-api-integration" };
  const recorded = { ...sample, job: external.job, ledgers: [{ invocation: observation, roles: { runner: 1 } }] };
  const build = { invocationId: observation, revision: context.revision, buildId: "private", actual: "private" };
  const api = { ...lane, files: externalIntegrationFiles() };
  const receiptWithBuild = ciTestReceipt(external, recorded, api, build);

  assert.match(receiptWithBuild.buildDigest, /^[0-9a-f]{64}$/u);
  assert.doesNotMatch(JSON.stringify(receiptWithBuild), /private/u);
  for (const change of [{ actual: "other" }, { invocationId: "peer" }, { revision: "0".repeat(40) }])
    assert.throws(() => ciTestReceipt(external, recorded, api, { ...build, ...change }), /mismatch/u);
});

test("Web shard projection joins comparable full attempts without changing the runner", () => {
  const revision = "a".repeat(40);
  const receipts = ["11", "12", "13"].flatMap(run => [1, 2, 3].map(shard => {
    const files = webShardFiles(laneSuites.web, shard, 3);
    const observation = `11111111-2222-3333-4444-555555555${run}${shard}`;
    const context = { revision, job: "execution-data-plane", run, attempt: "1", shard, node: process.versions.node };
    const sample = {
      ...context, schema: 4, observation, profile: "cold", platform: "linux", arch: "x64", complete: true, exitCode: 0,
    };
    const moduleMs = files.map(() => shard === 1 ? (run === "12" ? 200 : 20) : 1);

    return ciTestReceipt(context, sample, {
      files, passed: files.length, digest: String(shard).repeat(64), phase: "complete", cleanupErrors: 0,
      observation, moduleMs, concurrency: 1,
    });
  }));
  const result = compareWebShards(receipts, revision);

  assert.equal(result.medianCosts[laneSuites.web[0]], 20);
  assert.deepEqual(result, compareWebShards(receipts.toReversed(), revision));
  assert.equal(result.replay.length, 3);
  assert(result.projected.worst < result.current.worst);
  assert.equal(result.projected.total, result.current.total);
  assert.deepEqual(result.proposed.flat().sort(), laneSuites.web.toSorted());
  for (const [i, group] of result.proposed.entries()) {
    assert.deepEqual(group, laneSuites.web.filter(path => group.includes(path)));
    for (const file of webShardFiles(laneSuites.web, i + 1, 3).slice(-2)) assert(group.includes(file));
  }
  assert.throws(() => compareWebShards(receipts.slice(1), revision), /Missing shard/);
  assert.throws(() => compareWebShards([...receipts, receipts[0]], revision), /repeated observation/);
  const first = receipts[0];
  for (const change of [
    { attempt: "2" }, { revision: "c".repeat(40) }, { digest: "f".repeat(64) },
    { phase: "cleanup" }, { cleanupErrors: 1 }, { truncated: true }, { complete: false },
    { moduleMs: first.moduleMs.slice(1) }, { moduleMs: first.moduleMs.with(0, 0) },
    { timingProfile: { ...first.timingProfile, profile: "warm" } },
    { timingProfile: { ...first.timingProfile, concurrency: 2 } },
  ]) assert.throws(() => compareWebShards(receipts.with(0, { ...first, ...change }), revision));
});
