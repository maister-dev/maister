import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import test from "node:test";

import {
  COVERAGE_GROUPS,
  assignmentCaseFailures,
  checkGroupCoverage,
  declaredIds,
  evaluateCoverage,
  evaluateRemoteOperationalCoverage,
  evaluateRemoteProjectCoverage,
  evaluateUiComplianceCoverage,
  matrixRows,
  planTaskIds,
  planTaskStates,
  repoRoot,
  runnableTestIds,
  testIdsInSource,
} from "./validate-requirement-coverage.mjs";

test("assignment coverage needs a runnable case, not disabled or descriptive titles", () => {
  const ts = createRequire(new URL("../web/package.json", import.meta.url))("typescript");
  const ids = runnableTestIds(ts, "test.ts", `
    describe("IT-DTA-01", () => { it("unlabelled", () => {}); });
    describe.skip("disabled", () => { it("IT-DTA-02", () => {}); });
    test.skip("E2E-DTA-03", () => {});
    test.fixme("E2E-DTA-04", () => {});
    it.todo("IT-DTA-05");
    it("IT-DTA-06", () => {});
  `, ["DTA"]);

  assert.deepEqual([...ids], ["IT-DTA-06"]);
});

test("assignment case identity is unique across collected titles and bound to its suite", () => {
  const ts = createRequire(new URL("../web/package.json", import.meta.url))("typescript");
  const file = "web/lib/agent.integration.test.ts";
  const cases = [];

  runnableTestIds(ts, file, `
    it("IT-DTA-01", () => {});
    it("IT-DTA-01 repeated", () => {});
    it("E2E-DTA-08", () => {});
  `, ["DTA"], (id) => cases.push({ file, id }));
  cases.push({ file: "web/lib/agent.test.ts", id: "IT-DTA-02" });
  assert.deepEqual(assignmentCaseFailures(cases), [
    `IT-DTA-01: duplicate case in ${file} and ${file}`,
    `E2E-DTA-08: wrong test tier in ${file}`,
    "IT-DTA-02: wrong test tier in web/lib/agent.test.ts",
  ]);
});

test("conversation coverage accepts localized loop cases and enforces each registered tier", () => {
  const ts = createRequire(new URL("../web/package.json", import.meta.url))("typescript");
  const group = COVERAGE_GROUPS["project-agent-conversations"];
  const cases = [];
  const file = "web/e2e/conversation.spec.ts";
  const ids = runnableTestIds(ts, file, [
    'for (const lang of ["en", "ru"]) {',
    '  test(`E2E-PAC-09 (${lang})`, async () => {});',
    '  test.skip(`E2E-PAC-10 (${lang})`, async () => {});',
    '}',
    'for (let i = 0; i < 2; i++) test(`${i} E2E-PAC-09`, async () => {});',
    'describe.skip("hidden", () => { for (const n of [1]) it("IT-PAC-02", () => {}); });',
    'test("IT-PAC-03", async () => {});',
  ].join("\n"), group.prefixes, (id) => cases.push({ file, id }));

  assert.deepEqual([...ids], ["E2E-PAC-09", "IT-PAC-03"]);
  assert.equal(cases.length, 3);
  assert.equal(group.requireRunnableCases, true);
  assert.deepEqual(assignmentCaseFailures(cases, group), [`IT-PAC-03: wrong test tier in ${file}`]);
});

test("direct task assignment group covers all 66 contracts and 54 implementation tasks and rejects invalid mutations", () => {
  const group = COVERAGE_GROUPS["direct-task-assignment"];
  assert.ok(group, "direct-task-assignment must be registered");
  const inventory = checkGroupCoverage(group);
  const { ids, rows, tasks } = inventory;
  assert.deepEqual(inventory.failures, []);
  assert.equal(ids.length, 66);
  assert.equal(rows.size, 66);
  assert.equal(tasks.filter((id) => group.implementationPhases.test(id)).length, 54);
  assert.equal(group.implementationPhases.test("T01a"), false);
  assert.equal(group.implementationPhases.test("T01b"), false);
  assert.equal(group.implementationPhases.test("T01c"), false);
  assert.equal(group.implementationPhases.test("T09a"), true);
  assert.equal(group.implementationPhases.test("T18a"), true);
  assert.equal(group.implementationPhases.test("T45a"), true);

  const failures = (change) => evaluateCoverage({ ...group, ...inventory, ...change }).join("\n");
  const missing = new Map(rows);

  missing.delete("DTA-01");
  assert.match(failures({ ids: ids.filter((id) => id !== "DTA-01"), rows: missing }), /DTA-01: missing declaration/);
  const changeFirst = (change) => new Map(rows).set("DTA-01", { ...rows.get("DTA-01"), ...change });

  for (const primaryTest of ["`IT-DTA-02`", "`E2E-DTA-01`", "`IT-DTA-01` `IT-DTA-02`"]) {
    assert.match(failures({ rows: changeFirst({ primaryTest }) }), /DTA-01: wrong primary test, expected IT-DTA-01/);
  }

  // Missing task referenced by a row & orphaned implementation task
  assert.match(failures({ rows: changeFirst({ tasks: ["T99"] }) }), /DTA-01: names task T99/);
  const dropT09a = new Map(rows);
  dropT09a.set("EDGE-DTA-01", { ...rows.get("EDGE-DTA-01"), tasks: ["T09"] });
  assert.match(failures({ rows: dropT09a }), /T09a: implementation task named by no requirement row/);

  // Duplicate row rejected by matrixRows
  assert.throws(
    () =>
      matrixRows(
        "| DTA-01 | a | T02 | `IT-DTA-01` | Planned |\n| DTA-01 | b | T02 | `IT-DTA-01` | Planned |",
        group.prefixes,
      ),
    /duplicate matrix row DTA-01/,
  );

  // Invalid status rejected
  assert.match(
    failures({ rows: changeFirst({ status: "Ready" }) }),
    /DTA-01: unsupported status Ready/,
  );

  // Missing title & unchecked task rejected on Implemented row
  const implemented = changeFirst({ status: "Implemented" });
  const checkedT02 = new Map(inventory.taskStates).set("T02", true);
  const withoutTitle = new Set(inventory.suiteIds);
  withoutTitle.delete("IT-DTA-01");
  assert.match(
    failures({ rows: implemented, taskStates: checkedT02, suiteIds: withoutTitle }),
    /DTA-01: primary test IT-DTA-01 resolves to no test/,
  );
  const uncheckedT02 = new Map(inventory.taskStates).set("T02", false);
  const withTitle = new Set(inventory.suiteIds).add("IT-DTA-01");
  assert.match(
    failures({ rows: implemented, taskStates: uncheckedT02, suiteIds: withTitle }),
    /DTA-01: Implemented row references unchecked task T02/,
  );
});

test("project agent conversations retain each requirement, enforcing task and primary tier across promotions", () => {
  const group = COVERAGE_GROUPS["project-agent-conversations"];
  assert.ok(group, "project-agent-conversations must be registered");
  const inventory = checkGroupCoverage(group);
  const { ids, rows, tasks, taskStates, suiteIds } = inventory;
  assert.deepEqual(inventory.failures, []);
  assert.equal(ids.length, 40);
  assert.equal(tasks.filter((id) => group.implementationPhases.test(id)).length, 41);
  const failures = (change) => evaluateCoverage({ ...group, ...inventory, ...change }).join("\n");
  const changeRow = (id, change) => new Map(rows).set(id, { ...rows.get(id), ...change });

  const removed = new Map(rows);
  removed.delete("EDGE-PAI-03");
  const missing = failures({
    ids: ids.filter((id) => id !== "EDGE-PAI-03"),
    rows: removed,
    tasks: tasks.filter((id) => id !== "T29a"),
  });
  assert.match(missing, /EDGE-PAI-03: missing declaration/);
  assert.match(missing, /T29a: missing plan task/);
  assert.match(failures({ ids: [...ids, "PAC-01"] }), /duplicate requirement PAC-01/);
  assert.throws(() => matrixRows(
    [row("PAE-01", "T10", "IT-PAE-01"), row("PAE-01", "T11", "IT-PAE-01")].join("\n"),
    group.prefixes,
  ), /duplicate matrix row PAE-01/);
  assert.match(failures({ ids: ids.filter((id) => id !== "PAR-03") }), /PAR-03: matrix row for an id/);
  assert.match(failures({ rows: changeRow("PAC-10", { tasks: ["T99"] }) }), /PAC-10: names task T99/);
  const swapped = changeRow("PAC-01", { tasks: rows.get("PAC-02").tasks });
  swapped.set("PAC-02", { ...rows.get("PAC-02"), tasks: rows.get("PAC-01").tasks });
  assert.match(failures({ rows: swapped }), /PAC-01: wrong enforcing tasks/);
  assert.match(failures({ rows: changeRow("EDGE-PAC-02", { tasks: ["T13"] }) }),
    /EDGE-PAC-02: wrong enforcing tasks/);
  for (const primaryTest of ["IT-AWH-04", "E2E-PAC-05", "E2E-AWH-04 IT-AWH-01", "E2E-AWH-040"]) {
    assert.match(failures({ rows: changeRow("AWH-04", { primaryTest }) }), /AWH-04: wrong primary test/);
  }
  assert.match(failures({ rows: changeRow("AWH-04", { status: "Implemented for Claude; Codex ineligible" }) }),
    /AWH-04: unsupported status/);

  const promoted = changeRow("EDGE-PAC-02", { status: "Implemented" });
  const checked = new Map(taskStates).set("T13", true).set("T13a", true);
  const titles = new Set(suiteIds);
  titles.delete("IT-EDGE-PAC-02");
  assert.match(failures({ rows: promoted, taskStates: checked, suiteIds: titles }),
    /EDGE-PAC-02: primary test IT-EDGE-PAC-02 resolves to no test/);
  titles.add("IT-EDGE-PAC-02");
  assert.match(failures({ rows: promoted, taskStates: new Map(checked).set("T13a", false), suiteIds: titles }),
    /EDGE-PAC-02: Implemented row references unchecked task T13a/);
  assert.equal(failures({ rows: promoted, taskStates: checked, suiteIds: titles }), "");
});

test("execution isolation keeps 24 fixed requirements and 44 owners even if both sides lose an ID", () => {
  const group = COVERAGE_GROUPS["execution-isolation"];
  assert.ok(group, "execution-isolation must be registered");
  const inventory = checkGroupCoverage(group);
  const { ids, rows, tasks } = inventory;
  assert.deepEqual(inventory.failures, []);
  assert.equal(ids.length, 24);
  assert.equal(rows.size, 24);
  assert.equal(tasks.filter((id) => group.implementationPhases.test(id)).length, 44);
  const failures = (change) => evaluateCoverage({ ...group, ...inventory, ...change }).join("\n");
  const remaining = new Map(rows);
  remaining.delete("EDGE-ISO-24");
  assert.match(failures({ rows: remaining, ids: ids.slice(0, -1) }), /EDGE-ISO-24: missing declaration/);
  for (const task of ["T02a", "T03a", "T12a", "T14a"]) {
    const stripped = new Map([...rows].map(([id, row]) => [
      id, { ...row, tasks: row.tasks.filter((owner) => owner !== task) },
    ]));
    assert.match(failures({ rows: stripped }), new RegExp(task + ": implementation task named by no requirement row"));
    assert.match(failures({ rows: stripped, tasks: tasks.filter((id) => id !== task) }),
      new RegExp(task + ": missing plan task"));
  }
  const changeFirst = (change) => new Map(rows).set("ISO-01", { ...rows.get("ISO-01"), ...change });
  assert.match(failures({ rows: changeFirst({ tasks: ["T99"] }) }), /ISO-01: names task T99/);
  assert.match(failures({ rows: changeFirst({ primaryTest: "IT-ISO-02" }) }), /ISO-01: wrong primary test/);
  assert.match(failures({ rows: changeFirst({ status: "Implemented for Claude; Codex ineligible" }) }),
    /ISO-01: unsupported status/);
  const implemented = changeFirst({ status: "Implemented" });
  const titles = new Set(inventory.suiteIds);
  assert.match(failures({ rows: implemented, suiteIds: titles }),
    /ISO-01: Implemented row references unchecked task T13/);
  const checkedT13 = new Map(inventory.taskStates).set("T13", true);
  titles.delete("IT-ISO-01");
  assert.match(failures({ rows: implemented, suiteIds: titles, taskStates: checkedT13 }),
    /ISO-01: primary test IT-ISO-01 resolves to no test/);
  titles.add("IT-ISO-01");
  assert.equal(failures({ rows: implemented, suiteIds: titles, taskStates: checkedT13 }), "");
});

test("rejects Implemented rows with unchecked plan tasks and accepts when all owning tasks are checked", () => {
  const uncheckedPlan = "- [x] **T1. Done**\n- [ ] **T2. Open**\n";
  const checkedPlan = "- [x] **T1. Done**\n- [x] **T2. Closed**\n";
  const ids = ["LCV-01"];
  const rows = matrixRows(row("LCV-01", "T1, T2", "IT-LCV-01", "Implemented"), PREFIXES);
  const suiteIds = new Set(["IT-LCV-01"]);

  assert.deepEqual([...planTaskStates(uncheckedPlan)], [["T1", true], ["T2", false]]);
  assert.deepEqual(
    evaluateCoverage({
      ids,
      rows,
      tasks: planTaskIds(uncheckedPlan),
      taskStates: planTaskStates(uncheckedPlan),
      suiteIds,
      prefixes: PREFIXES,
      implementationPhases: /^T\d+$/,
    }),
    ["LCV-01: Implemented row references unchecked task T2"],
  );
  assert.deepEqual(
    evaluateCoverage({
      ids,
      rows,
      tasks: planTaskIds(checkedPlan),
      taskStates: planTaskStates(checkedPlan),
      suiteIds,
      prefixes: PREFIXES,
      implementationPhases: /^T\d+$/,
    }),
    [],
  );
});

test("remote operational agents coverage discovers all 56 requirements and all 41 implementation tasks", () => {
  const group = COVERAGE_GROUPS["remote-operational-agents"];
  assert.ok(group, "remote-operational-agents must be registered");
  const { ids, rows, tasks, failures } = checkGroupCoverage(group);
  assert.deepEqual(failures, []);
  assert.equal(ids.length, 56);
  assert.equal(rows.size, 56);
  assert.equal(tasks.filter((id) => group.implementationPhases.test(id)).length, 41);
  assert.equal(group.implementationPhases.test("T04"), false);
  assert.equal(group.implementationPhases.test("T05"), true);
  assert.equal(group.implementationPhases.test("T45"), true);
  const changed = new Map(rows);
  changed.delete("EDGE-ROC-06");
  changed.set("ROI-01", { ...rows.get("ROI-01"), primaryTest: "UT-ROI-01 UT-ROI-02" });
  assert.deepEqual(
    evaluateRemoteOperationalCoverage(ids.filter((id) => id !== "EDGE-ROC-06"), changed),
    ["EDGE-ROC-06: missing declaration", "ROI-01: wrong primary test UT-ROI-02"],
  );
});

test("remote project coverage requires every ID and its own test even before promotion", () => {
  const group = COVERAGE_GROUPS["remote-project-execution"];
  const { ids, rows, tasks, failures, suiteIds } = checkGroupCoverage(group);
  assert.deepEqual(failures, []);
  assert.equal(ids.length, 60);
  assert.ok(["T05", "T06b", "T20b", "T53"].every((id) =>
    tasks.includes(id) && group.implementationPhases.test(id)));
  assert.equal(group.implementationPhases.test("T02b"), false);
  const missing = new Set(suiteIds);
  assert.ok(missing.delete("QL-RPW-12"));
  assert.match(evaluateCoverage({ ...group, ids, rows, tasks, suiteIds: missing }).join("\n"),
    /RPW-12: primary test QL-RPW-12 resolves to no test/u);
  const changed = new Map(rows);
  changed.delete("EDGE-RPS-08");
  changed.set("RPC-03", { ...rows.get("RPC-03"), primaryTest: "IT-RPC-03 IT-RPC-02" });
  assert.deepEqual(
    evaluateRemoteProjectCoverage(ids.filter((id) => id !== "EDGE-RPS-08"), changed),
    ["EDGE-RPS-08: missing declaration", "RPC-03: wrong primary test IT-RPC-02"],
  );
});

test("the R3 specification maps all four media domains and their implementation tasks", () => {
  const group = COVERAGE_GROUPS["r3-files-media"];
  assert.ok(group, "R3 must be registered in the coverage command");
  const result = checkGroupCoverage(group);
  assert.deepEqual(result.failures, []);
});

test("the Knowledge workspace maps all local implementation tasks and requirement ids to runnable test titles", () => {
  const result = checkGroupCoverage(COVERAGE_GROUPS["knowledge-workspace"]);
  assert.equal(result.ids.length, 11);
  assert.deepEqual(result.failures, []);
});

test("CT-CBX-05 qualification migration units resolve to their actual journal tags", () => {
  const manifest = readFileSync(
    join(
      repoRoot,
      "docs/system-analytics/company-brain-specialists-qualification.md",
    ),
    "utf8",
  );
  const units = [
    ...manifest.matchAll(/^\| (Main|Brain) (\d{4}) ([a-z_]+)(?:\s|\|)/gm),
  ];

  assert.ok(
    units.length > 0,
    "qualification must name concrete migration units",
  );
  for (const [, lineage, number, name] of units) {
    const directory = lineage === "Main" ? "migrations" : "brain-migrations";
    const journal = JSON.parse(
      readFileSync(
        join(repoRoot, "web/lib/db", directory, "meta/_journal.json"),
        "utf8",
      ),
    );
    const tag = `${number}_${name}`;

    assert.ok(
      journal.entries.some((entry) => entry.tag === tag),
      `${lineage} ${tag} must match the actual journal`,
    );
  }
});

test("CT-CBX-05 the release manifest identifies unchanged specifications and recorded qualification outcomes", () => {
  const qualificationRoot = join(
    repoRoot,
    ".ai-factory/qa/company-brain-specialist-assignments",
  );
  const manifest = JSON.parse(
    readFileSync(join(qualificationRoot, "T43/release-candidate.json"), "utf8"),
  );
  const digest = (data) => createHash("sha256").update(data).digest("hex");
  const standReceipts = [
    "CB1_combined",
    "CB1_coordinator",
    "CB1_diagnostic",
    "CB1_successor",
  ];

  assert.ok(Object.keys(manifest.specs).length > 0);
  for (const role of ["CB0", ...standReceipts]) {
    assert.equal(manifest.receipts[role]?.exitCode, 0, role);
  }
  if (manifest.currentMaster.fullWeb === "passed") {
    assert.equal(manifest.receipts.current_master_web?.exitCode, 0);
  }
  // A specification edited after qualification must be declared: the qualified
  // digest stays as recorded and the amendment names the current one, so the
  // manifest never claims coverage of text it did not qualify.
  const amendments = new Map(
    (manifest.postQualificationAmendments ?? []).map((amendment) => [
      amendment.path,
      amendment,
    ]),
  );

  for (const amendment of amendments.values()) {
    assert.equal(amendment.qualifiedSha256, manifest.specs[amendment.path], amendment.path);
    assert.ok(amendment.reason?.trim(), amendment.path);
  }
  for (const [path, sha256] of Object.entries(manifest.specs)) {
    assert.equal(
      digest(readFileSync(join(repoRoot, path))),
      amendments.get(path)?.currentSha256 ?? sha256,
      path,
    );
  }
  for (const [role, { path, sha256, exitCode }] of Object.entries(manifest.receipts)) {
    const data = readFileSync(join(qualificationRoot, path));
    const receipt = JSON.parse(data.toString("utf8"));

    assert.equal(digest(data), sha256, path);
    assert.equal(receipt.exitCode ?? receipt.outcome?.code, exitCode, path);
    if (standReceipts.includes(role)) {
      assert.equal(receipt.packageCommit, manifest.implementation.companionCommit, path);
      assert.equal(receipt.packageTag, manifest.implementation.companionTag, path);
    }
    if (role === "current_master_web") {
      assert.equal(receipt.master, manifest.currentMaster.commit, path);
      assert.equal(receipt.revision, manifest.currentMaster.testedRevision, path);
      assert.equal(receipt.committedCandidate, manifest.currentMaster.candidate, path);
      assert.equal(receipt.patchSha256, manifest.currentMaster.candidatePatchSha256, path);
      assert.ok(receipt.tests.passed > 0, path);
      assert.equal(receipt.tests.failed, 0, path);
      assert.equal(receipt.candidateUnchanged, true, path);
      assert.deepEqual(receipt.cleanup, { processLeaks: 0, errors: [] }, path);
    }
  }
});

const PREFIXES = ["LCV", "LAU"];
const PHASES = /^T[1-6]\./;

function doc(requirement, edge) {
  return `# D\n\n## Expectations\n\n- **${requirement}:** Contract.\n\n## Edge cases\n\n- **${edge}:** Case.\n\n## Linked artifacts\n`;
}

function row(id, tasks, primary, status = "Planned") {
  return `| ${id} | contract | ${tasks} | ${primary} | ${status} |`;
}

function evaluate({ matrix, plan, suite = new Set() }) {
  return evaluateCoverage({
    ids: declaredIds([doc("LCV-01", "EDGE-LCV-01"), doc("LAU-01", "EDGE-LAU-01")], PREFIXES),
    rows: matrixRows(matrix, PREFIXES),
    tasks: planTaskIds(plan),
    suiteIds: suite,
    prefixes: PREFIXES,
    implementationPhases: PHASES,
  });
}

const PLAN = "**T0.1 [x] — Spec.**\n**T1.1 [ ] — Build.**\n**T2.1 [ ] — Build more.**\n**T7.1 [ ] — Qualify.**\n";
const FULL_MATRIX = [
  row("LCV-01", "T1.1", "IT-LCV-01"),
  row("EDGE-LCV-01", "T1.1", "IT-EDGE-LCV-01"),
  row("LAU-01", "T2.1", "IT-LAU-01"),
  row("EDGE-LAU-01", "T2.1, T7.1", "IT-EDGE-LAU-01"),
].join("\n");

test("holds when every id and every implementation task is covered", () => {
  assert.deepEqual(evaluate({ matrix: FULL_MATRIX, plan: PLAN }), []);
});

test("a Planned row's primary test need not exist yet; an Implemented one must", () => {
  const implemented = FULL_MATRIX.replace(
    row("LCV-01", "T1.1", "IT-LCV-01"),
    row("LCV-01", "T1.1", "IT-LCV-01", "Implemented"),
  );
  assert.deepEqual(evaluate({ matrix: FULL_MATRIX, plan: PLAN }), []);
  assert.match(
    evaluate({ matrix: implemented, plan: PLAN }).join("\n"),
    /LCV-01: primary test IT-LCV-01 resolves to no test in the suite/,
  );
  assert.deepEqual(
    evaluate({ matrix: implemented, plan: PLAN, suite: new Set(["IT-LCV-01"]) }),
    [],
  );
});

test("rejects an implementation task no row names, and a row naming an undefined task", () => {
  const orphaned = FULL_MATRIX.replace(
    row("LAU-01", "T2.1", "IT-LAU-01"),
    row("LAU-01", "T3.9", "IT-LAU-01"),
  ).replace(row("EDGE-LAU-01", "T2.1, T7.1", "IT-EDGE-LAU-01"), row("EDGE-LAU-01", "T7.1", "IT-EDGE-LAU-01"));
  const failures = evaluate({ matrix: orphaned, plan: PLAN }).join("\n");
  assert.match(failures, /T2\.1: implementation task named by no requirement row/);
  assert.match(failures, /LAU-01: names task T3\.9, which the plan does not define/);
  assert.doesNotMatch(failures, /T0\.1|T7\.1: implementation task/);
});

test("rejects a declared id absent from the matrix and a matrix row no document declares", () => {
  const matrix = FULL_MATRIX.replace(row("LCV-01", "T1.1", "IT-LCV-01"), row("LCV-02", "T1.1", "IT-LCV-02"));
  const failures = evaluate({ matrix, plan: PLAN }).join("\n");
  assert.match(failures, /LCV-01: declared in a requirement document but absent from the matrix/);
  assert.match(failures, /LCV-02: matrix row for an id no requirement document declares/);
});

test("only describe/it/test titles count as resolvable test ids", () => {
  const ids = testIdsInSource(
    `// it("IT-LCV-09 in a comment", check)
     const example = 'test("IT-LCV-08 in a string", check)';
     test.skipIf("IT-LCV-07")("no identifier", check);
     test(\`case \${type === "IT-LCV-06" ? "IT-LCV-02" : type}\`, check);
     describe("IT-LCV-01 conversation", () => { it("IT-EDGE-LCV-01 two tabs", () => {}); });`,
    PREFIXES,
  );
  assert.deepEqual([...ids].sort(), ["IT-EDGE-LCV-01", "IT-LCV-01", "IT-LCV-02"]);
});

test("resolves literal table-driven test titles without counting data as tests", () => {
  const ids = testIdsInSource(
    `it.each([0, 1])("IT-OPR-01 completes %i items", () => {});\n` +
    `test.each([{ note: "IT-OPR-09", values: [1, 2] }])(\n"IT-OPR-02 validates a result", () => {});\n` +
    `it.for(["memory", "IT-OPR-08"] as const)("IT-OPR-03 checks the backend", async () => {});`,
    ["OPR"],
  );
  assert.deepEqual([...ids].sort(), ["IT-OPR-01", "IT-OPR-02", "IT-OPR-03"]);
});

// Regression pin: every M51 requirement must name an enforcing plan task.
test("M51 group has complete task and test coverage", () => {
  const { failures, ids, rows } = checkGroupCoverage(COVERAGE_GROUPS.m51);
  assert.deepEqual(failures, []);
  assert.equal(ids.length, rows.size);
});

test("flat task headers are non-vacuous and missing enforcement fails", () => {
  const plan = "- [ ] **T1. Specify**\n- [x] **T4. Build**\n- [ ] **T18 — Qualify**\nProse refers to **T9**.\n";
  assert.deepEqual(planTaskIds(plan), ["T1", "T4", "T18"]);
  const rows = matrixRows(row("LCV-01", "T4", "IT-LCV-01", "Implemented"), PREFIXES);
  assert.deepEqual(rows.get("LCV-01").tasks, ["T4"]);
  const failures = evaluateCoverage({
    ids: ["LCV-01"], rows, tasks: planTaskIds(plan), suiteIds: new Set(),
    prefixes: PREFIXES, implementationPhases: /^T(?:[4-9]|1[0-8])$/,
  }).join("\n");
  assert.match(failures, /T18: implementation task named by no requirement row/);
  assert.match(failures, /IT-LCV-01 resolves to no test/);
});

test("operational group covers all 34 contracts and all 15 implementation tasks", () => {
  const group = COVERAGE_GROUPS["operational-agents"];
  assert.ok(group);
  const { failures, ids, rows, tasks } = checkGroupCoverage(group);
  assert.deepEqual(failures, []);
  assert.equal(ids.length, 34);
  assert.equal(rows.size, 34);
  assert.equal(tasks.filter((task) => group.implementationPhases.test(task)).length, 15);
});

test("agent activity task namespace is non-vacuous and rejects an orphan", () => {
  const plan = "- [x] **UX-T01. Baseline**\n- [ ] **UX-T05. Build**\n- [ ] **UX-T30. Publish**\n";
  assert.deepEqual(planTaskIds(plan), ["UX-T01", "UX-T05", "UX-T30"]);
  const rows = matrixRows(row("UX-01", "UX-T05", "IT-UX-01"), ["UX"]);
  assert.deepEqual(rows.get("UX-01").tasks, ["UX-T05"]);
  const failures = evaluateCoverage({
    ids: ["UX-01"], rows, tasks: planTaskIds(plan), suiteIds: new Set(),
    prefixes: ["UX"], implementationPhases: /^UX-T(?:0[5-9]|[12]\d|30)$/,
  });
  assert.match(failures.join("\n"), /UX-T30: implementation task named by no requirement row/);
});


test("agent activity group names all planned obligations and implementation tasks", () => {
  const result = checkGroupCoverage(COVERAGE_GROUPS["agent-activity"]);
  assert.deepEqual(result.failures, []);
  assert.equal(result.ids.length, 39);
  assert.equal(result.rows.size, 39);
  assert.equal(result.tasks.filter((id) => id.startsWith("UX-T")).length, 33);
});

test("const-asserted parameter tables do not swallow following requirement-bearing tests", () => {
  const source = 'it.each(["live"] as const)("owner %s", () => {});\nit("IT-UX-11 permissions", () => {});\nit("IT-UX-17 continuation", () => {});\nit.each([true])("other %s", () => {});';
  assert.deepEqual([...testIdsInSource(source, ["UX"])], ["IT-UX-11", "IT-UX-17"]);
});

test("CT-CBX-05 refuses empty discovery, duplicate identities and unresolvable status claims", () => {
  const input = {
    ids: ["LCV-01"],
    rows: matrixRows(row("LCV-01", "T1.1", "IT-LCV-01"), PREFIXES),
    tasks: ["T1.1"], suiteIds: new Set(), prefixes: PREFIXES,
    implementationPhases: PHASES,
  };
  for (const [change, expected] of [
    [{ ids: [] }, /no requirement ids/],
    [{ tasks: [] }, /no plan tasks/],
    [{ ids: ["LCV-01", "LCV-01"] }, /duplicate requirement LCV-01/],
    [{ tasks: ["T1.1", "T1.1"] }, /duplicate task T1.1/],
    [{ rows: matrixRows(row("LCV-01", "T1.1", "prose only", "Implemented"), PREFIXES) }, /no recognizable primary test id/],
    [{ rows: matrixRows(row("LCV-01", "T1.1", "IT-LCV-01", "Ready"), PREFIXES) }, /unsupported status Ready/],
  ]) {
    assert.match(evaluateCoverage({ ...input, ...change }).join("\n"), expected);
  }
  assert.throws(
    () => matrixRows(row("LCV-01", "T1.1", "IT-LCV-01") + "\n" + row("LCV-01", "T2.1", "IT-LCV-02"), PREFIXES),
    /duplicate matrix row LCV-01/,
  );
});

test("CT-CBX-05 company group discovers all 86 contracts and 45 enforcing tasks", () => {
  const group = COVERAGE_GROUPS["company-brain-specialists"];
  assert.ok(group, "company group must be registered");
  const result = checkGroupCoverage(group);
  assert.deepEqual(result.failures, []);
  assert.equal(result.ids.length, 86);
  assert.equal(result.rows.size, 86);
  assert.equal(result.tasks.filter((id) => group.implementationPhases.test(id)).length, 45);
  assert.ok(result.tasks.includes("T04.1"));
  assert.ok(result.tasks.includes("T20.1"));
  assert.ok(group.implementationPhases.test("T08.1"));
});

test("B-scope coverage resolves the primary evidence for all 22 requirements", () => {
  const group = COVERAGE_GROUPS["ui-compliance"];
  const report = checkGroupCoverage(group);

  assert.deepEqual(report.failures, []);
  assert.equal(report.rows.size, 22);
});

test("B-scope coverage rejects stale evidence paths and mismatched task ownership", () => {
  const group = COVERAGE_GROUPS["ui-compliance"];
  const readSource = (path) => readFileSync(join(repoRoot, path), "utf8");
  const matrix = readSource(group.matrixPath)
    .replace("web/e2e/admin-users.spec.ts", "web/e2e/missing-primary.spec.ts")
    .replace("| Task 0e |", "| Task 0d |");
  const report = evaluateUiComplianceCoverage(matrix, readSource(group.planPath), (path) =>
    path.includes("missing-primary") ? undefined : readSource(path),
  );

  assert.ok(report.failures.some((failure) => failure.includes("unresolved primary test evidence")));
  assert.ok(report.failures.some((failure) => failure.includes("Task 0d must be completed and cite")));
  assert.ok(report.failures.some((failure) => failure.includes("Task 0e: UIB-04")));
});

test("B-scope coverage rejects an existing test for an unrelated requirement", () => {
  const { matrixPath, planPath } = COVERAGE_GROUPS["ui-compliance"];
  const readSource = (path) => readFileSync(join(repoRoot, path), "utf8");
  const unrelated = "web/components/ui/__tests__/modal.dom.test.ts";
  const matrix = readSource(matrixPath)
    .replace("web/e2e/admin-users.spec.ts", unrelated);
  const report = evaluateUiComplianceCoverage(matrix, readSource(planPath), readSource);

  assert.deepEqual(report.failures, [
    `UIB-04: ${unrelated} has no runnable test with a matching requirement ID`,
  ]);
});

test("B-scope coverage requires an enabled test declaration as evidence", () => {
  const { matrixPath, planPath } = COVERAGE_GROUPS["ui-compliance"];
  const readSource = (path) => readFileSync(join(repoRoot, path), "utf8");
  const evidence = "web/e2e/admin-users.spec.ts";
  const failure = `UIB-04: ${evidence} has no runnable test with a matching requirement ID`;
  const original = readSource(evidence);
  const inactiveEvidence = original.replace("E2E-UIB-04", "inactive");
  assert.notEqual(inactiveEvidence, original);

  for (const fixture of [
    '// test("E2E-UIB-04 commented out", () => {});',
    'test.skip("E2E-UIB-04 skipped", () => {});',
    'test("E2E-UIB-04 disabled at runtime", () => { test.fixme(); });',
    'describe.skip("disabled group", () => { it("UT-UIB-04 nested", () => {}); });',
    'test.describe.skip("disabled group", () => { test("E2E-UIB-04 nested", () => {}); });',
    'test.describe("E2E-UIB-04 group title", () => { test("unlabelled", () => {}); });',
    'function neverCalled() { test("E2E-UIB-04 unreachable", () => {}); }',
    'test.describe("disabled group", () => { test.skip(); test("E2E-UIB-04 nested", () => {}); });',
  ]) {
    const report = evaluateUiComplianceCoverage(readSource(matrixPath), readSource(planPath), (path) =>
      path === evidence ? `${inactiveEvidence}\n${fixture}` : readSource(path),
    );

    assert.deepEqual(report.failures, [failure], fixture);
  }
});
